// Attribution & source registry for QuantMaps styles.
//
// Code licenses (MapLibre BSD-3, Valhalla MIT, Protomaps BSD-3) do NOT license
// map data. Every OSM-derived source must carry the ODbL credit below, linked
// to the OSM copyright page. Styles without a valid manifest fail closed.

export const OSM_ATTRIBUTION_TEXT = '© OpenStreetMap contributors';
export const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright';
export const OSM_ATTRIBUTION_HTML =
  `<a href="${OSM_COPYRIGHT_URL}" target="_blank" rel="noopener">${OSM_ATTRIBUTION_TEXT}</a>`;

export const ODBL_LICENSE_ID = 'ODbL-1.0';

// Public OSM Foundation tile servers must never carry production traffic.
const FORBIDDEN_TILE_HOSTS = [/^([a-z0-9-]+\.)*tile\.openstreetmap\.org$/i];

export class AttributionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AttributionError';
    this.code = 'ATTRIBUTION_INVALID';
  }
}

const REQUIRED_FIELDS = ['source_id', 'license_id', 'notice_text', 'notice_url', 'layers', 'required_on_export'];

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate one attribution manifest entry (design §3.6).
 * @returns {object} frozen normalized entry
 */
export function validateAttributionEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new AttributionError('attribution entry must be an object');
  for (const field of REQUIRED_FIELDS) {
    if (!(field in entry)) throw new AttributionError(`attribution entry missing ${field}`);
  }
  if (typeof entry.source_id !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(entry.source_id)) {
    throw new AttributionError('source_id must match ^[a-z0-9_-]{1,64}$');
  }
  if (typeof entry.license_id !== 'string' || !entry.license_id) throw new AttributionError('license_id required');
  if (typeof entry.notice_text !== 'string' || !entry.notice_text.trim()) throw new AttributionError('notice_text required');
  if (!isHttpsUrl(entry.notice_url)) throw new AttributionError('notice_url must be an https URL');
  if (!Array.isArray(entry.layers) || entry.layers.some((l) => typeof l !== 'string')) {
    throw new AttributionError('layers must be an array of layer ids');
  }
  if (typeof entry.required_on_export !== 'boolean') throw new AttributionError('required_on_export must be boolean');

  const osmDerived = entry.osm_derived === true || entry.license_id === ODBL_LICENSE_ID;
  if (osmDerived) {
    if (!entry.notice_text.includes(OSM_ATTRIBUTION_TEXT)) {
      throw new AttributionError(`OSM-derived source ${entry.source_id} must include "${OSM_ATTRIBUTION_TEXT}"`);
    }
    if (entry.notice_url !== OSM_COPYRIGHT_URL) {
      throw new AttributionError(`OSM-derived source ${entry.source_id} must link ${OSM_COPYRIGHT_URL}`);
    }
    if (entry.required_on_export !== true) {
      throw new AttributionError(`OSM-derived source ${entry.source_id} must be required_on_export`);
    }
  }
  return Object.freeze({ ...entry, layers: [...entry.layers], osm_derived: osmDerived });
}

/** Reject tile/source URLs that violate the tile-usage policy. */
export function assertTileUrlAllowed(rawUrl, { env = 'production' } = {}) {
  // MapLibre tile templates contain {z}/{x}/{y}; they are still parseable URLs.
  let parsed;
  try {
    parsed = new URL(rawUrl.replace(/^pmtiles:\/\//, ''));
  } catch {
    throw new AttributionError(`invalid tile URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) throw new AttributionError('tile URL must not embed credentials');
  if (FORBIDDEN_TILE_HOSTS.some((re) => re.test(parsed.hostname))) {
    throw new AttributionError('tile.openstreetmap.org is forbidden for QuantMaps traffic (OSMF tile usage policy)');
  }
  if (env === 'production' && parsed.protocol !== 'https:') {
    throw new AttributionError('production tile URLs must use https');
  }
  return true;
}

function htmlAttribution(entry) {
  const escaped = entry.notice_text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<a href="${entry.notice_url}" target="_blank" rel="noopener">${escaped}</a>`;
}

/**
 * Build a MapLibre GL style JSON from a style definition and the source registry.
 * Attribution is resolved from the sources the style's layers actually use.
 *
 * @param {{id:string,name:string,sources:Record<string,object>,layers:object[],glyphs?:string,sprite?:string}} styleDef
 * @param {Map<string,object>} registry source_id -> validated attribution entry
 */
export function buildStyle(styleDef, registry, { env = 'production' } = {}) {
  if (!styleDef || typeof styleDef !== 'object') throw new AttributionError('style definition required');
  if (!registry || registry.size === 0) throw new AttributionError('attribution registry is empty; refusing to serve style');

  const usedSources = new Set(styleDef.layers.filter((l) => l.source).map((l) => l.source));
  const sources = {};
  const manifest = [];

  for (const sourceId of Object.keys(styleDef.sources)) {
    const entry = registry.get(sourceId);
    if (!entry) throw new AttributionError(`source ${sourceId} has no attribution manifest entry`);
    const src = { ...styleDef.sources[sourceId] };
    for (const url of [src.url, ...(src.tiles ?? [])].filter(Boolean)) assertTileUrlAllowed(url, { env });
    src.attribution = htmlAttribution(entry);
    sources[sourceId] = src;
    if (usedSources.has(sourceId)) {
      manifest.push({
        source_id: entry.source_id,
        license_id: entry.license_id,
        notice_text: entry.notice_text,
        notice_url: entry.notice_url,
        layers: styleDef.layers.filter((l) => l.source === sourceId).map((l) => l.id),
        required_on_export: entry.required_on_export,
        osm_derived: entry.osm_derived,
      });
    }
  }

  const style = {
    version: 8,
    name: styleDef.name,
    metadata: {
      'quant:style_id': styleDef.id,
      'quant:attribution': manifest,
      'quant:attribution_locked': true,
    },
    sources,
    layers: styleDef.layers.map((l) => ({ ...l })),
  };
  if (styleDef.glyphs) style.glyphs = styleDef.glyphs;
  if (styleDef.sprite) style.sprite = styleDef.sprite;
  assertStyleAttribution(style);
  return style;
}

/**
 * Enforce mandatory attribution on a (possibly client-modified) style.
 * The SDK calls this before rendering and before export; it throws when the
 * OSM credit has been removed, altered, or unlinked.
 */
export function assertStyleAttribution(style) {
  const manifest = style?.metadata?.['quant:attribution'];
  if (!Array.isArray(manifest) || manifest.length === 0) {
    throw new AttributionError('style lacks a quant:attribution manifest');
  }
  if (style.metadata['quant:attribution_locked'] !== true) {
    throw new AttributionError('style attribution must be locked');
  }
  const byId = new Map(manifest.map((m) => [m.source_id, validateAttributionEntry(m)]));
  for (const layer of style.layers ?? []) {
    if (!layer.source) continue;
    const entry = byId.get(layer.source);
    if (!entry) throw new AttributionError(`layer ${layer.id} uses unattributed source ${layer.source}`);
    const src = style.sources?.[layer.source];
    if (!src || typeof src.attribution !== 'string' || !src.attribution.includes(entry.notice_text.replace(/&/g, '&amp;'))) {
      throw new AttributionError(`source ${layer.source} attribution was removed or altered`);
    }
    if (entry.osm_derived) {
      if (!src.attribution.includes(OSM_ATTRIBUTION_TEXT) || !src.attribution.includes(OSM_COPYRIGHT_URL)) {
        throw new AttributionError(`source ${layer.source} must show linked "${OSM_ATTRIBUTION_TEXT}"`);
      }
    }
  }
  return true;
}

/** Attribution lines that must be burned into screenshots/static exports. */
export function exportAttributionLines(style) {
  assertStyleAttribution(style);
  const lines = new Set();
  for (const m of style.metadata['quant:attribution']) {
    if (m.required_on_export) lines.add(m.notice_text);
  }
  return [...lines];
}
