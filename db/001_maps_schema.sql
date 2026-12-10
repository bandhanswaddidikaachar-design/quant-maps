-- QuantMaps schema 001 (SQLite via node:sqlite, WAL journal mode).
--
-- Two PHYSICALLY SEPARATE database files (design §3.4, ADR-031):
--   @db: osm     -> quant_maps_osm.db     OSM/provider-derived style + attribution registry (ODbL side)
--   @db: tenant  -> quant_maps_tenant.db  private user saved places and saved routes
--
-- No table, view, trigger or foreign key may cross the two files. Tenant rows are
-- never imported into OSM-derived tables/graphs, and OSM-derived rows are never
-- copied into tenant tables. Live friend locations are NOT stored here at all:
-- the QuantChat location privacy engine is memory-only with TTL expiry.
--
-- services/maps-core/src/store.mjs loads each section by its "-- @db:" marker,
-- so this file is the single source of truth for the DDL.

-- @db: osm
CREATE TABLE IF NOT EXISTS attribution_sources (
  source_id          TEXT PRIMARY KEY CHECK (length(source_id) BETWEEN 1 AND 64),
  license_id         TEXT NOT NULL,
  notice_text        TEXT NOT NULL CHECK (length(trim(notice_text)) > 0),
  notice_url         TEXT NOT NULL CHECK (notice_url LIKE 'https://%'),
  layers_json        TEXT NOT NULL,
  required_on_export INTEGER NOT NULL CHECK (required_on_export IN (0,1)),
  osm_derived        INTEGER NOT NULL CHECK (osm_derived IN (0,1)),
  reviewed_at        TEXT NOT NULL,
  -- ODbL sources must carry the linked OSM credit and be required on export.
  CHECK (
    osm_derived = 0 OR (
      instr(notice_text, '© OpenStreetMap contributors') > 0
      AND notice_url = 'https://www.openstreetmap.org/copyright'
      AND required_on_export = 1
    )
  )
);

CREATE TABLE IF NOT EXISTS styles (
  style_id    TEXT PRIMARY KEY CHECK (length(style_id) BETWEEN 1 AND 64),
  name        TEXT NOT NULL,
  definition  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- @db: tenant
CREATE TABLE IF NOT EXISTS saved_places (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  label      TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  lat        REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon        REAL NOT NULL CHECK (lon BETWEEN -180 AND 180),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS saved_places_owner ON saved_places (org_id, user_id);

CREATE TABLE IF NOT EXISTS saved_routes (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  label        TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  request_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS saved_routes_owner ON saved_routes (org_id, user_id);
