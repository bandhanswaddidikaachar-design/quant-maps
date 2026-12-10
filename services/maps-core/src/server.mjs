// maps-core HTTP API (zero dependencies, node:http).
//
// Public (no auth): style JSON, attribution registry, health.
// Authenticated: route planning, saved places/routes, location sharing.
//
// Authentication is injected (`authenticate(req) -> {orgId, userId} | null`).
// The QuantID OIDC verifier lives outside this module; the default denies every
// request (fail-closed). Client-supplied org/user headers are never trusted.

import { createServer as createHttpServer } from 'node:http';
import { AttributionError, buildStyle } from './attribution.mjs';
import { RoutingError, validateRouteRequest } from './routing.mjs';
import { PrivacyError } from './privacy.mjs';
import { StoreError } from './store.mjs';

export const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function send(res, status, body, extraHeaders = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(payload ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJson(req) {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(type)) throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'body is not valid JSON');
  }
}

/** Simple fixed-window per-key limiter (in-memory; process restart resets). */
export class RateLimiter {
  constructor({ limit = 60, windowMs = 60_000, now = () => Date.now() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
  }

  take(key) {
    const t = this.now();
    const b = this.buckets.get(key);
    if (!b || t - b.start >= this.windowMs) {
      this.buckets.set(key, { start: t, count: 1 });
      return true;
    }
    if (b.count >= this.limit) return false;
    b.count += 1;
    return true;
  }
}

const denyAll = () => null;

/**
 * @param {object} deps
 * @param {import('./store.mjs').MapDataStore} deps.mapData
 * @param {import('./store.mjs').TenantStore} deps.tenant
 * @param {import('./routing.mjs').ValhallaClient|null} deps.router
 * @param {import('./privacy.mjs').LocationPrivacyEngine} deps.privacy
 * @param {(req) => ({orgId:string,userId:string}|null|Promise<...>)} [deps.authenticate]
 * @param {string} [deps.env]
 * @param {RateLimiter} [deps.routeLimiter]
 */
export function createApp({ mapData, tenant, router, privacy, authenticate = denyAll, env = 'production', routeLimiter = new RateLimiter() }) {
  async function requireAuth(req) {
    let principal = null;
    try {
      principal = await authenticate(req);
    } catch {
      principal = null;
    }
    if (!principal || typeof principal.orgId !== 'string' || typeof principal.userId !== 'string') {
      throw new HttpError(401, 'UNAUTHENTICATED', 'authentication required');
    }
    return principal;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    let m;

    if (method === 'GET' && path === '/healthz') return send(res, 200, { ok: true, service: 'maps-core' });

    if (method === 'GET' && path === '/v1/attribution') {
      return send(res, 200, { sources: [...mapData.registry().values()] }, { 'cache-control': 'public, max-age=300' });
    }

    if (method === 'GET' && (m = /^\/v1\/styles\/([a-z0-9_-]{1,64})(?:\.json)?$/.exec(path))) {
      const def = mapData.getStyle(m[1]);
      if (!def) throw new HttpError(404, 'NOT_FOUND', 'style not found');
      // buildStyle fails closed when any source lacks a valid attribution manifest.
      const style = buildStyle(def, mapData.registry(), { env });
      return send(res, 200, style, { 'cache-control': 'public, max-age=60' });
    }

    if (method === 'POST' && path === '/v1/route') {
      const who = await requireAuth(req);
      if (!routeLimiter.take(`${who.orgId}:${who.userId}`)) throw new HttpError(429, 'RATE_LIMITED', 'too many route requests');
      if (!router) throw new HttpError(503, 'ROUTING_DISABLED', 'routing engine not configured');
      const body = await readJson(req);
      const result = await router.route(body);
      return send(res, 200, result);
    }

    if (path === '/v1/places') {
      const who = await requireAuth(req);
      if (method === 'GET') return send(res, 200, { places: tenant.listPlaces(who) });
      if (method === 'POST') {
        const body = await readJson(req);
        return send(res, 201, tenant.savePlace({ ...who, label: body?.label, lat: body?.lat, lon: body?.lon }));
      }
    }

    if (method === 'DELETE' && (m = /^\/v1\/places\/([0-9a-f-]{36})$/.exec(path))) {
      const who = await requireAuth(req);
      if (!tenant.deletePlace({ ...who, id: m[1] })) throw new HttpError(404, 'NOT_FOUND', 'place not found');
      return send(res, 204);
    }

    if (path === '/v1/routes') {
      const who = await requireAuth(req);
      if (method === 'GET') return send(res, 200, { routes: tenant.listRoutes(who) });
      if (method === 'POST') {
        const body = await readJson(req);
        const request = validateRouteRequest(body?.request);
        const summary = body?.summary ?? null;
        if (summary !== null && (typeof summary !== 'object' || Array.isArray(summary))) {
          throw new HttpError(400, 'INVALID', 'summary must be an object');
        }
        return send(res, 201, tenant.saveRoute({ ...who, label: body?.label, request, summary }));
      }
    }

    if (path === '/v1/location/share') {
      const who = await requireAuth(req);
      if (method === 'GET') return send(res, 200, privacy.status(who.userId));
      if (method === 'POST') {
        const body = await readJson(req);
        return send(res, 201, privacy.startSharing(who.userId, body ?? {}));
      }
      if (method === 'DELETE') {
        privacy.stopSharing(who.userId);
        return send(res, 204);
      }
    }

    if (method === 'DELETE' && (m = /^\/v1\/location\/share\/([A-Za-z0-9_.:@-]{1,128})$/.exec(path))) {
      const who = await requireAuth(req);
      privacy.revokeViewer(who.userId, m[1]);
      return send(res, 204);
    }

    if (method === 'PUT' && path === '/v1/location/position') {
      const who = await requireAuth(req);
      const body = await readJson(req);
      const accepted = privacy.updatePosition(who.userId, { lat: body?.lat, lon: body?.lon });
      return send(res, 202, { accepted });
    }

    if (method === 'GET' && (m = /^\/v1\/location\/friends\/([A-Za-z0-9_.:@-]{1,128})$/.exec(path))) {
      const who = await requireAuth(req);
      const view = privacy.viewLocation(who.userId, m[1]);
      // Not shared, not allowlisted, expired and unknown all look identical.
      if (!view) throw new HttpError(404, 'NOT_VISIBLE', 'location not available');
      return send(res, 200, view);
    }

    throw new HttpError(404, 'NOT_FOUND', 'route not found');
  }

  return async function app(req, res) {
    try {
      await handle(req, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return send(res, err.status, { error: err.code, message: err.message });
      if (err instanceof RoutingError) return send(res, err.status, { error: err.code, message: err.message });
      if (err instanceof AttributionError) {
        return send(res, 503, { error: err.code, message: 'style unavailable: attribution manifest invalid' });
      }
      if (err instanceof PrivacyError || err instanceof StoreError) {
        return send(res, 400, { error: err.code, message: err.message });
      }
      return send(res, 500, { error: 'INTERNAL', message: 'internal error' });
    }
  };
}

export function createServer(deps) {
  return createHttpServer(createApp(deps));
}
