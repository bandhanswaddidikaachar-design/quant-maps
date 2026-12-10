# quant-maps

Standalone QuantOS map service (ticket QMB-01). It lives outside `quant-platform` (ADR-031) and uses only permissive upstreams: MapLibre GL (BSD-3-Clause), Valhalla (MIT), Protomaps PMTiles and basemaps (BSD-3-Clause). Map data is OpenStreetMap under ODbL; see `NOTICES.txt` for how code licenses and data attribution are kept apart.

## Layout

| Path | Purpose |
| --- | --- |
| `REPO_MANIFEST.json` | Ports, databases, boundaries, pinned upstreams |
| `db/001_maps_schema.sql` | DDL, split into `-- @db: osm` and `-- @db: tenant` sections |
| `services/maps-core/src/attribution.mjs` | Attribution registry, MapLibre style builder, OSM credit lock |
| `services/maps-core/src/store.mjs` | `node:sqlite` WAL stores: `MapDataStore` (OSM) and `TenantStore` |
| `services/maps-core/src/routing.mjs` | Valhalla request/response contract and HTTP client |
| `services/maps-core/src/privacy.mjs` | QuantChat location privacy engine (memory only) |
| `services/maps-core/src/server.mjs` | HTTP API |
| `services/maps-core/src/index.mjs` | Entry point |

## Run

```sh
node --test services/maps-core/tests/maps-core.test.mjs
MAPS_PMTILES_URL=pmtiles://https://tiles.example/basemap.pmtiles VALHALLA_URL=http://localhost:8002 npm start
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAPS_CORE_PORT` | `4340` | Listen port |
| `MAPS_DATA_DIR` | `./data` | Holds `quant_maps_osm.db` and `quant_maps_tenant.db` |
| `MAPS_PMTILES_URL` | unset | Self-hosted Protomaps basemap. The `quant-light` style is seeded only when set. |
| `VALHALLA_URL` | unset | Valhalla base URL. `/v1/route` returns 503 when unset. |
| `MAPS_ENV` | `production` | Passed to the style builder |

## API

Public: `GET /healthz`, `GET /v1/attribution`, `GET /v1/styles/:id`.

Authenticated: `POST /v1/route`, `GET|POST /v1/places`, `DELETE /v1/places/:id`, `GET|POST /v1/routes`, `GET|POST|DELETE /v1/location/share`, `DELETE /v1/location/share/:viewerId`, `PUT /v1/location/position`, `GET /v1/location/friends/:ownerId`.

Authentication is an injected `authenticate(req)` hook. No QuantID verifier is wired yet, so the default denies every authenticated request with 401. Org and user come only from the verified principal, never from request headers.

## Data separation (ODbL)

OSM-derived data (attribution registry, styles) and tenant data (saved places, saved routes) are stored in two physically separate SQLite files. The OSM database rejects an ODbL source whose credit is not `© OpenStreetMap contributors` linked to `https://www.openstreetmap.org/copyright`. Every served style and route result carries that credit, locked against removal. A style whose source lacks an attribution manifest is refused with 503.

## Location privacy

The design assigns ACL, TTL and precision ownership to QuantChat and forbids durable live-location history in QuantMaps. maps-core therefore implements the privacy engine as an in-memory library that QuantChat consumes. It never writes locations or friend lists to disk, and a restart clears all shares.

- Hidden by default. With no active share, nobody sees anything.
- Sharing requires an explicit list of friend IDs. Wildcards such as `*` or `all` are rejected.
- Precision defaults to `neighborhood` (0.01° grid, about 1.1 km). `city` uses a 0.1° grid (about 11 km). `exact` needs `confirmExact: true`. Unknown precision is rejected.
- Shares last `15m`, `1h` or `8h`. Expiry is checked on every read, and `sweep()` runs every 30 s.
- An owner can revoke the whole share or a single viewer.
- Not shared, not allowlisted, expired and unknown users all return the same 404.

## License

BSD-3-Clause. See `LICENSE` and `NOTICES.txt`.
