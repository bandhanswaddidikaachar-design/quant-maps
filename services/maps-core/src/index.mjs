// maps-core entrypoint.
//
// Env:
//   MAPS_CORE_PORT      listen port (default 4341, REPO_MANIFEST.json ports.mapsCore)
//   MAPS_DATA_DIR       directory for the two SQLite WAL files (default ./data)
//   MAPS_ENV            production | development (default production)
//   MAPS_PMTILES_URL    self-hosted Protomaps basemap (pmtiles://https://...); seeds the default style
//   VALHALLA_URL        Valhalla base URL (operator-only; routing disabled when unset)
//
// Authentication: no QuantID verifier is wired in QMB-01, so every authenticated
// endpoint returns 401 (fail-closed). QMB-02/03 inject the OIDC verifier.

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OSM_ATTRIBUTION_TEXT, OSM_COPYRIGHT_URL, ODBL_LICENSE_ID } from './attribution.mjs';
import { MapDataStore, TenantStore } from './store.mjs';
import { ValhallaClient } from './routing.mjs';
import { LocationPrivacyEngine } from './privacy.mjs';
import { createServer } from './server.mjs';

export const PROTOMAPS_SOURCE = Object.freeze({
  source_id: 'protomaps',
  license_id: ODBL_LICENSE_ID,
  notice_text: `${OSM_ATTRIBUTION_TEXT}`,
  notice_url: OSM_COPYRIGHT_URL,
  layers: ['earth', 'water', 'roads'],
  required_on_export: true,
  osm_derived: true,
});

export function defaultStyle(pmtilesUrl) {
  return {
    id: 'quant-light',
    name: 'Quant Light',
    sources: { protomaps: { type: 'vector', url: pmtilesUrl } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#f6f6f4' } },
      { id: 'earth', type: 'fill', source: 'protomaps', 'source-layer': 'earth', paint: { 'fill-color': '#eceae4' } },
      { id: 'water', type: 'fill', source: 'protomaps', 'source-layer': 'water', paint: { 'fill-color': '#a9d3f2' } },
      { id: 'roads', type: 'line', source: 'protomaps', 'source-layer': 'roads', paint: { 'line-color': '#ffffff', 'line-width': 1.2 } },
    ],
  };
}

export function main(env = process.env) {
  const dataDir = env.MAPS_DATA_DIR ?? './data';
  const mapData = new MapDataStore(join(dataDir, 'quant_maps_osm.db'));
  const tenant = new TenantStore(join(dataDir, 'quant_maps_tenant.db'));
  mapData.upsertSource(PROTOMAPS_SOURCE);
  if (env.MAPS_PMTILES_URL) mapData.putStyle(defaultStyle(env.MAPS_PMTILES_URL));

  const privacy = new LocationPrivacyEngine();
  const sweeper = setInterval(() => privacy.sweep(), 30_000);
  sweeper.unref();

  const router = env.VALHALLA_URL ? new ValhallaClient({ baseUrl: env.VALHALLA_URL }) : null;
  const server = createServer({ mapData, tenant, router, privacy, env: env.MAPS_ENV ?? 'production' });
  const port = Number(env.MAPS_CORE_PORT ?? 4341);
  server.listen(port, () => console.log(`maps-core listening on :${port}`));

  const shutdown = () => {
    clearInterval(sweeper);
    server.close(() => {
      mapData.close();
      tenant.close();
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
