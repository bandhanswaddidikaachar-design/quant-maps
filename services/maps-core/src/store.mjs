// Durable stores for maps-core, backed by node:sqlite in WAL mode.
//
// Two physically separate database files (design §3.4):
//   - MapDataStore   : OSM/provider-derived style + attribution registry (ODbL side)
//   - TenantStore    : private user saved places and saved routes
// Neither store holds a handle to, or a table of, the other. No tenant rows are
// ever written into the map-data database.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAttributionEntry } from './attribution.mjs';

export const SCHEMA_PATH = fileURLToPath(new URL('../../../db/001_maps_schema.sql', import.meta.url));

/** Return the DDL section tagged `-- @db: <name>` from db/001_maps_schema.sql. */
export function schemaSection(name) {
  const sql = readFileSync(SCHEMA_PATH, 'utf8');
  const parts = sql.split(/^-- @db:\s*/m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf('\n');
    if (part.slice(0, nl).trim() === name) return part.slice(nl + 1);
  }
  throw new Error(`schema section ${name} not found in ${SCHEMA_PATH}`);
}

function openWal(file) {
  const abs = resolve(file);
  mkdirSync(dirname(abs), { recursive: true });
  const db = new DatabaseSync(abs);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return { db, path: abs };
}

export function journalMode(db) {
  return db.prepare('PRAGMA journal_mode;').get().journal_mode;
}

export class StoreError extends Error {
  constructor(message, code = 'INVALID') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Map data (ODbL / provider) store                                     */
/* ------------------------------------------------------------------ */

export class MapDataStore {
  constructor(file) {
    const { db, path } = openWal(file);
    this.db = db;
    this.path = path;
    db.exec(schemaSection('osm'));
  }

  upsertSource(entry) {
    const e = validateAttributionEntry(entry);
    this.db
      .prepare(
        `INSERT INTO attribution_sources (source_id, license_id, notice_text, notice_url, layers_json, required_on_export, osm_derived, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET license_id=excluded.license_id, notice_text=excluded.notice_text,
           notice_url=excluded.notice_url, layers_json=excluded.layers_json, required_on_export=excluded.required_on_export,
           osm_derived=excluded.osm_derived, reviewed_at=excluded.reviewed_at`,
      )
      .run(
        e.source_id,
        e.license_id,
        e.notice_text,
        e.notice_url,
        JSON.stringify(e.layers),
        e.required_on_export ? 1 : 0,
        e.osm_derived ? 1 : 0,
        entry.reviewed_at ?? new Date().toISOString(),
      );
    return e;
  }

  registry() {
    const rows = this.db.prepare('SELECT * FROM attribution_sources').all();
    return new Map(
      rows.map((r) => [
        r.source_id,
        validateAttributionEntry({
          source_id: r.source_id,
          license_id: r.license_id,
          notice_text: r.notice_text,
          notice_url: r.notice_url,
          layers: JSON.parse(r.layers_json),
          required_on_export: r.required_on_export === 1,
          osm_derived: r.osm_derived === 1,
        }),
      ]),
    );
  }

  putStyle(def) {
    if (!def?.id || !/^[a-z0-9_-]{1,64}$/.test(def.id)) throw new StoreError('style id must match ^[a-z0-9_-]{1,64}$');
    if (!def.sources || !Array.isArray(def.layers)) throw new StoreError('style requires sources and layers');
    this.db
      .prepare(
        `INSERT INTO styles (style_id, name, definition, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(style_id) DO UPDATE SET name=excluded.name, definition=excluded.definition, updated_at=excluded.updated_at`,
      )
      .run(def.id, def.name ?? def.id, JSON.stringify(def), new Date().toISOString());
  }

  getStyle(styleId) {
    const row = this.db.prepare('SELECT definition FROM styles WHERE style_id = ?').get(styleId);
    return row ? JSON.parse(row.definition) : null;
  }

  close() {
    this.db.close();
  }
}

/* ------------------------------------------------------------------ */
/* Tenant (private user) store                                          */
/* ------------------------------------------------------------------ */

const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

function assertId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new StoreError(`${field} is invalid`);
}

export function assertLatLon(lat, lon) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new StoreError('lat out of range');
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) throw new StoreError('lon out of range');
}

function assertLabel(label) {
  if (typeof label !== 'string' || !label.trim() || label.length > 200) throw new StoreError('label must be 1-200 chars');
}

export class TenantStore {
  constructor(file) {
    const { db, path } = openWal(file);
    this.db = db;
    this.path = path;
    db.exec(schemaSection('tenant'));
  }

  savePlace({ orgId, userId, label, lat, lon }) {
    assertId(orgId, 'orgId');
    assertId(userId, 'userId');
    assertLabel(label);
    assertLatLon(lat, lon);
    const place = { id: randomUUID(), orgId, userId, label: label.trim(), lat, lon, createdAt: new Date().toISOString() };
    this.db
      .prepare('INSERT INTO saved_places (id, org_id, user_id, label, lat, lon, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(place.id, orgId, userId, place.label, lat, lon, place.createdAt);
    return place;
  }

  listPlaces({ orgId, userId }) {
    assertId(orgId, 'orgId');
    assertId(userId, 'userId');
    return this.db
      .prepare('SELECT id, org_id, user_id, label, lat, lon, created_at FROM saved_places WHERE org_id = ? AND user_id = ? ORDER BY created_at, id')
      .all(orgId, userId)
      .map((r) => ({ id: r.id, orgId: r.org_id, userId: r.user_id, label: r.label, lat: r.lat, lon: r.lon, createdAt: r.created_at }));
  }

  deletePlace({ orgId, userId, id }) {
    assertId(orgId, 'orgId');
    assertId(userId, 'userId');
    const res = this.db.prepare('DELETE FROM saved_places WHERE id = ? AND org_id = ? AND user_id = ?').run(String(id), orgId, userId);
    return res.changes === 1;
  }

  saveRoute({ orgId, userId, label, request, summary }) {
    assertId(orgId, 'orgId');
    assertId(userId, 'userId');
    assertLabel(label);
    const route = { id: randomUUID(), orgId, userId, label: label.trim(), request, summary, createdAt: new Date().toISOString() };
    this.db
      .prepare('INSERT INTO saved_routes (id, org_id, user_id, label, request_json, summary_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(route.id, orgId, userId, route.label, JSON.stringify(request), JSON.stringify(summary), route.createdAt);
    return route;
  }

  listRoutes({ orgId, userId }) {
    assertId(orgId, 'orgId');
    assertId(userId, 'userId');
    return this.db
      .prepare('SELECT * FROM saved_routes WHERE org_id = ? AND user_id = ? ORDER BY created_at, id')
      .all(orgId, userId)
      .map((r) => ({
        id: r.id,
        orgId: r.org_id,
        userId: r.user_id,
        label: r.label,
        request: JSON.parse(r.request_json),
        summary: JSON.parse(r.summary_json),
        createdAt: r.created_at,
      }));
  }

  close() {
    this.db.close();
  }
}
