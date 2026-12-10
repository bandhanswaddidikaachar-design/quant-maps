// Valhalla routing contract (Valhalla MIT, pinned 3.5.1 per REPO_MANIFEST.json).
//
// The public API accepts a small, validated request shape and translates it to
// a Valhalla /route body. The Valhalla base URL is operator configuration only;
// clients can never pick the upstream host (no SSRF to private endpoints).
// Every route response carries the OSM credit because the routing graph is
// OSM-derived (ODbL).

import { OSM_ATTRIBUTION_TEXT, OSM_COPYRIGHT_URL } from './attribution.mjs';

export const COSTING_MODELS = Object.freeze(['auto', 'bicycle', 'pedestrian']);
export const MAX_LOCATIONS = 10;
export const MAX_ALTERNATES = 3;
export const DEFAULT_TIMEOUT_MS = 10_000;

export class RoutingError extends Error {
  constructor(message, { code = 'ROUTE_INVALID', status = 400 } = {}) {
    super(message);
    this.name = 'RoutingError';
    this.code = code;
    this.status = status;
  }
}

function assertPoint(p, i) {
  if (!p || typeof p !== 'object') throw new RoutingError(`locations[${i}] must be an object`);
  const { lat, lon } = p;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new RoutingError(`locations[${i}].lat out of range`);
  }
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RoutingError(`locations[${i}].lon out of range`);
  }
  return { lat, lon };
}

/**
 * Validate a QuantMaps route request.
 * @param {{locations:{lat:number,lon:number}[], costing?:string, alternates?:number, units?:string}} req
 */
export function validateRouteRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) throw new RoutingError('route request must be an object');
  const allowed = new Set(['locations', 'costing', 'alternates', 'units']);
  for (const key of Object.keys(req)) {
    if (!allowed.has(key)) throw new RoutingError(`unknown route request field: ${key}`);
  }
  if (!Array.isArray(req.locations) || req.locations.length < 2 || req.locations.length > MAX_LOCATIONS) {
    throw new RoutingError(`locations must contain 2-${MAX_LOCATIONS} points`);
  }
  const locations = req.locations.map(assertPoint);
  const costing = req.costing ?? 'auto';
  if (!COSTING_MODELS.includes(costing)) throw new RoutingError(`costing must be one of ${COSTING_MODELS.join(', ')}`);
  const alternates = req.alternates ?? 0;
  if (!Number.isInteger(alternates) || alternates < 0 || alternates > MAX_ALTERNATES) {
    throw new RoutingError(`alternates must be an integer 0-${MAX_ALTERNATES}`);
  }
  const units = req.units ?? 'kilometers';
  if (units !== 'kilometers' && units !== 'miles') throw new RoutingError('units must be kilometers or miles');
  if (alternates > 0 && locations.length !== 2) throw new RoutingError('alternates require exactly 2 locations');
  return { locations, costing, alternates, units };
}

/** Translate a validated request into a Valhalla /route JSON body. */
export function toValhallaBody(validated) {
  const body = {
    locations: validated.locations.map(({ lat, lon }, i, all) => ({
      lat,
      lon,
      type: i === 0 || i === all.length - 1 ? 'break' : 'through',
    })),
    costing: validated.costing,
    units: validated.units,
    directions_type: 'instructions',
    shape_format: 'polyline6',
  };
  if (validated.alternates > 0) body.alternates = validated.alternates;
  return body;
}

function summarizeTrip(trip) {
  if (!trip || typeof trip !== 'object' || !trip.summary || !Array.isArray(trip.legs)) {
    throw new RoutingError('malformed Valhalla trip', { code: 'UPSTREAM_INVALID', status: 502 });
  }
  const { length, time } = trip.summary;
  if (typeof length !== 'number' || typeof time !== 'number') {
    throw new RoutingError('malformed Valhalla trip summary', { code: 'UPSTREAM_INVALID', status: 502 });
  }
  return {
    distance: length,
    durationSeconds: time,
    units: trip.units ?? 'kilometers',
    legs: trip.legs.map((leg) => ({
      shape: typeof leg.shape === 'string' ? leg.shape : null,
      distance: leg.summary?.length ?? null,
      durationSeconds: leg.summary?.time ?? null,
      steps: (leg.maneuvers ?? []).map((m) => ({
        instruction: String(m.instruction ?? ''),
        distance: m.length ?? null,
        durationSeconds: m.time ?? null,
        type: m.type ?? null,
      })),
    })),
  };
}

/** Normalize a Valhalla /route response into QuantMaps route summaries. */
export function parseValhallaResponse(json) {
  if (!json || typeof json !== 'object' || !json.trip) {
    throw new RoutingError('Valhalla response missing trip', { code: 'UPSTREAM_INVALID', status: 502 });
  }
  const routes = [summarizeTrip(json.trip)];
  for (const alt of json.alternates ?? []) routes.push(summarizeTrip(alt?.trip));
  return {
    routes,
    attribution: [{ notice_text: OSM_ATTRIBUTION_TEXT, notice_url: OSM_COPYRIGHT_URL, source_id: 'valhalla-osm-graph' }],
  };
}

/**
 * Valhalla HTTP client. `baseUrl` comes from operator config (VALHALLA_URL) only.
 */
export class ValhallaClient {
  constructor({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new RoutingError('VALHALLA_URL must be an absolute URL', { code: 'CONFIG', status: 500 });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new RoutingError('VALHALLA_URL must be http(s)', { code: 'CONFIG', status: 500 });
    }
    if (parsed.username || parsed.password) {
      throw new RoutingError('VALHALLA_URL must not embed credentials', { code: 'CONFIG', status: 500 });
    }
    this.routeUrl = new URL('route', parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`).href;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async route(request) {
    const validated = validateRouteRequest(request);
    let res;
    try {
      res = await this.fetchImpl(this.routeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(toValhallaBody(validated)),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new RoutingError('routing engine unavailable', { code: 'UPSTREAM_UNAVAILABLE', status: 503 });
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new RoutingError('routing engine returned non-JSON', { code: 'UPSTREAM_INVALID', status: 502 });
    }
    if (!res.ok) {
      // Valhalla 400 = no route / bad locations; surface a generic message only.
      const status = res.status >= 400 && res.status < 500 ? 422 : 502;
      throw new RoutingError('no route found for the requested locations', { code: 'NO_ROUTE', status });
    }
    return { request: validated, ...parseValhallaResponse(json) };
  }
}
