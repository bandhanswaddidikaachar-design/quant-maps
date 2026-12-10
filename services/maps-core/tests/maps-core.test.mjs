import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  OSM_ATTRIBUTION_TEXT,
  OSM_COPYRIGHT_URL,
  AttributionError,
  validateAttributionEntry,
  assertTileUrlAllowed,
  buildStyle,
  assertStyleAttribution,
  exportAttributionLines,
} from '../src/attribution.mjs';
import { MapDataStore, TenantStore, journalMode, StoreError, SCHEMA_PATH } from '../src/store.mjs';
import { RoutingError, ValhallaClient, validateRouteRequest, toValhallaBody } from '../src/routing.mjs';
import { LocationPrivacyEngine, PrivacyError, coarsen } from '../src/privacy.mjs';
import { createServer, RateLimiter } from '../src/server.mjs';
import { PROTOMAPS_SOURCE, defaultStyle } from '../src/index.mjs';

const PMTILES = 'pmtiles://https://tiles.example.quantrinity.in/basemap.pmtiles';

function tmp() {
  return mkdtempSync(join(tmpdir(), 'quant-maps-'));
}

function registryWithOsm() {
  return new Map([[PROTOMAPS_SOURCE.source_id, validateAttributionEntry(PROTOMAPS_SOURCE)]]);
}

const VALHALLA_OK = {
  trip: {
    units: 'kilometers',
    summary: { length: 3.2, time: 420 },
    legs: [
      {
        shape: 'abc123',
        summary: { length: 3.2, time: 420 },
        maneuvers: [
          { instruction: 'Head north on Main St.', length: 1.2, time: 150, type: 1 },
          { instruction: 'You have arrived.', length: 0, time: 0, type: 4 },
        ],
      },
    ],
  },
};

/* ------------------------------------------------------------------ */

describe('attribution registry', () => {
  test('OSM-derived source must carry linked, export-required OSM credit', () => {
    assert.equal(validateAttributionEntry(PROTOMAPS_SOURCE).osm_derived, true);
    assert.throws(() => validateAttributionEntry({ ...PROTOMAPS_SOURCE, notice_text: 'Protomaps' }), AttributionError);
    assert.throws(() => validateAttributionEntry({ ...PROTOMAPS_SOURCE, notice_url: 'https://example.com' }), AttributionError);
    assert.throws(() => validateAttributionEntry({ ...PROTOMAPS_SOURCE, required_on_export: false }), AttributionError);
    const { layers, ...missing } = PROTOMAPS_SOURCE;
    assert.throws(() => validateAttributionEntry(missing), /missing layers/);
  });

  test('tile.openstreetmap.org and credentialed URLs are forbidden', () => {
    assert.throws(() => assertTileUrlAllowed('https://tile.openstreetmap.org/{z}/{x}/{y}.png'), /forbidden/);
    assert.throws(() => assertTileUrlAllowed('https://a.tile.openstreetmap.org/{z}/{x}/{y}.png'), /forbidden/);
    assert.throws(() => assertTileUrlAllowed('https://u:p@tiles.example.com/x.pmtiles'), /credentials/);
    assert.throws(() => assertTileUrlAllowed('http://tiles.example.com/x.pmtiles'), /https/);
    assert.equal(assertTileUrlAllowed(PMTILES), true);
  });

  test('buildStyle emits MapLibre v8 style with locked OSM attribution', () => {
    const style = buildStyle(defaultStyle(PMTILES), registryWithOsm());
    assert.equal(style.version, 8);
    assert.equal(style.metadata['quant:attribution_locked'], true);
    assert.match(style.sources.protomaps.attribution, /© OpenStreetMap contributors/);
    assert.ok(style.sources.protomaps.attribution.includes(OSM_COPYRIGHT_URL));
    assert.deepEqual(style.metadata['quant:attribution'][0].layers, ['earth', 'water', 'roads']);
    assert.deepEqual(exportAttributionLines(style), [OSM_ATTRIBUTION_TEXT]);
  });

  test('style without manifest, empty registry, or unknown source fails closed', () => {
    assert.throws(() => buildStyle(defaultStyle(PMTILES), new Map()), /registry is empty/);
    const def = defaultStyle(PMTILES);
    def.sources.other = { type: 'vector', url: PMTILES };
    assert.throws(() => buildStyle(def, registryWithOsm()), /no attribution manifest/);
  });

  test('removing or altering the OSM credit on a served style is rejected', () => {
    const base = buildStyle(defaultStyle(PMTILES), registryWithOsm());
    const stripped = structuredClone(base);
    stripped.sources.protomaps.attribution = '';
    assert.throws(() => assertStyleAttribution(stripped), /removed or altered/);

    const unlocked = structuredClone(base);
    unlocked.metadata['quant:attribution_locked'] = false;
    assert.throws(() => assertStyleAttribution(unlocked), /locked/);

    const noManifest = structuredClone(base);
    delete noManifest.metadata['quant:attribution'];
    assert.throws(() => exportAttributionLines(noManifest), /lacks/);

    const reworded = structuredClone(base);
    reworded.metadata['quant:attribution'][0].notice_text = 'Map data';
    assert.throws(() => assertStyleAttribution(reworded), AttributionError);
  });
});

/* ------------------------------------------------------------------ */

describe('durable stores (node:sqlite WAL)', () => {
  let dir;
  before(() => {
    dir = tmp();
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('both stores use WAL and separate files', () => {
    const osm = new MapDataStore(join(dir, 'osm.db'));
    const ten = new TenantStore(join(dir, 'tenant.db'));
    assert.equal(journalMode(osm.db), 'wal');
    assert.equal(journalMode(ten.db), 'wal');
    assert.notEqual(osm.path, ten.path);
    osm.close();
    ten.close();
  });

  test('OSM and tenant schemas share no tables', () => {
    const osm = new MapDataStore(join(dir, 'osm2.db'));
    const ten = new TenantStore(join(dir, 'tenant2.db'));
    const names = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name).sort();
    assert.deepEqual(names(osm.db), ['attribution_sources', 'styles']);
    assert.deepEqual(names(ten.db), ['saved_places', 'saved_routes']);
    osm.close();
    ten.close();
  });

  test('schema file is the source of truth and enforces OSM credit at the DB layer', () => {
    const sql = readFileSync(SCHEMA_PATH, 'utf8');
    assert.match(sql, /-- @db: osm/);
    assert.match(sql, /-- @db: tenant/);
    const osm = new MapDataStore(join(dir, 'osm3.db'));
    assert.throws(() =>
      osm.db
        .prepare(
          "INSERT INTO attribution_sources VALUES ('x','ODbL-1.0','Map data','https://www.openstreetmap.org/copyright','[]',1,1,'2026-12-10')",
        )
        .run(),
    );
    osm.close();
  });

  test('saved places and routes survive reopen and are scoped per org/user', () => {
    const file = join(dir, 'tenant-durable.db');
    let ten = new TenantStore(file);
    const place = ten.savePlace({ orgId: 'org1', userId: 'alice', label: ' Home ', lat: 12.97, lon: 77.59 });
    ten.saveRoute({ orgId: 'org1', userId: 'alice', label: 'Commute', request: { locations: [] }, summary: { distance: 3.2 } });
    ten.close();

    ten = new TenantStore(file);
    const places = ten.listPlaces({ orgId: 'org1', userId: 'alice' });
    assert.equal(places.length, 1);
    assert.equal(places[0].label, 'Home');
    assert.equal(ten.listRoutes({ orgId: 'org1', userId: 'alice' })[0].summary.distance, 3.2);
    assert.equal(ten.listPlaces({ orgId: 'org2', userId: 'alice' }).length, 0);
    assert.equal(ten.listPlaces({ orgId: 'org1', userId: 'bob' }).length, 0);
    assert.equal(ten.deletePlace({ orgId: 'org1', userId: 'bob', id: place.id }), false);
    assert.equal(ten.deletePlace({ orgId: 'org1', userId: 'alice', id: place.id }), true);
    assert.throws(() => ten.savePlace({ orgId: 'org1', userId: 'alice', label: 'x', lat: 91, lon: 0 }), StoreError);
    assert.throws(() => ten.savePlace({ orgId: "o'; DROP", userId: 'alice', label: 'x', lat: 0, lon: 0 }), StoreError);
    ten.close();
  });

  test('styles and attribution registry survive reopen', () => {
    const file = join(dir, 'osm-durable.db');
    let osm = new MapDataStore(file);
    osm.upsertSource(PROTOMAPS_SOURCE);
    osm.putStyle(defaultStyle(PMTILES));
    osm.close();
    osm = new MapDataStore(file);
    assert.equal(osm.registry().get('protomaps').osm_derived, true);
    assert.equal(osm.getStyle('quant-light').name, 'Quant Light');
    osm.close();
  });
});

/* ------------------------------------------------------------------ */

describe('Valhalla routing contract', () => {
  const pts = [
    { lat: 12.97, lon: 77.59 },
    { lat: 12.99, lon: 77.61 },
  ];

  test('validates request shape and translates to Valhalla body', () => {
    const v = validateRouteRequest({ locations: pts, costing: 'pedestrian', alternates: 2 });
    const body = toValhallaBody(v);
    assert.equal(body.costing, 'pedestrian');
    assert.equal(body.alternates, 2);
    assert.deepEqual(body.locations.map((l) => l.type), ['break', 'break']);
  });

  test('rejects malformed requests', () => {
    assert.throws(() => validateRouteRequest({ locations: [pts[0]] }), RoutingError);
    assert.throws(() => validateRouteRequest({ locations: [{ lat: 100, lon: 0 }, pts[1]] }), /lat/);
    assert.throws(() => validateRouteRequest({ locations: pts, costing: 'truck_unlimited' }), /costing/);
    assert.throws(() => validateRouteRequest({ locations: pts, alternates: 9 }), /alternates/);
    assert.throws(() => validateRouteRequest({ locations: pts, url: 'http://169.254.169.254/' }), /unknown/);
  });

  test('client posts only to configured endpoint and returns summary with OSM credit', async () => {
    const calls = [];
    const client = new ValhallaClient({
      baseUrl: 'http://valhalla:8002',
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body), redirect: init.redirect });
        return new Response(JSON.stringify(VALHALLA_OK), { status: 200 });
      },
    });
    const r = await client.route({ locations: pts });
    assert.equal(calls[0].url, 'http://valhalla:8002/route');
    assert.equal(calls[0].redirect, 'error');
    assert.equal(r.routes[0].durationSeconds, 420);
    assert.equal(r.routes[0].legs[0].steps[0].instruction, 'Head north on Main St.');
    assert.equal(r.attribution[0].notice_text, OSM_ATTRIBUTION_TEXT);
  });

  test('upstream errors map to safe codes', async () => {
    const noRoute = new ValhallaClient({ baseUrl: 'http://v', fetchImpl: async () => new Response('{"error":"x"}', { status: 400 }) });
    await assert.rejects(noRoute.route({ locations: pts }), (e) => e.code === 'NO_ROUTE' && e.status === 422);
    const down = new ValhallaClient({ baseUrl: 'http://v', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    await assert.rejects(down.route({ locations: pts }), (e) => e.code === 'UPSTREAM_UNAVAILABLE');
    const bad = new ValhallaClient({ baseUrl: 'http://v', fetchImpl: async () => new Response('{}', { status: 200 }) });
    await assert.rejects(bad.route({ locations: pts }), (e) => e.code === 'UPSTREAM_INVALID');
    assert.throws(() => new ValhallaClient({ baseUrl: 'http://u:p@v' }), /credentials/);
    assert.throws(() => new ValhallaClient({ baseUrl: 'file:///etc/passwd' }), /http/);
  });
});

/* ------------------------------------------------------------------ */

describe('QuantChat location privacy engine', () => {
  function engine() {
    let t = Date.parse('2026-12-10T12:00:00Z');
    const e = new LocationPrivacyEngine({ now: () => t });
    e.advance = (ms) => {
      t += ms;
    };
    return e;
  }

  test('hidden by default (ghost mode): no share means nobody sees anything', () => {
    const e = engine();
    assert.deepEqual(e.status('alice'), { sharing: false });
    assert.equal(e.updatePosition('alice', { lat: 12.97, lon: 77.59 }), false);
    assert.equal(e.viewLocation('bob', 'alice'), null);
  });

  test('requires explicit non-empty allowlist and a fixed duration', () => {
    const e = engine();
    assert.throws(() => e.startSharing('alice', { duration: '1h' }), (err) => err.code === 'ALLOWLIST_REQUIRED');
    assert.throws(() => e.startSharing('alice', { allowlist: [], duration: '1h' }), PrivacyError);
    assert.throws(() => e.startSharing('alice', { allowlist: ['alice'], duration: '1h' }), /at least one friend/);
    assert.throws(() => e.startSharing('alice', { allowlist: ['*'], duration: '1h' }), (err) => err.code === 'WILDCARD_REJECTED');
    assert.throws(() => e.startSharing('alice', { allowlist: ['bob', 'ALL'], duration: '1h' }), (err) => err.code === 'WILDCARD_REJECTED');
    assert.throws(() => e.startSharing('alice', { allowlist: ['bob'], duration: '1h', precision: 'street' }), /precision/);
    assert.throws(() => e.startSharing('alice', { allowlist: ['bob'] }), /duration/);
    assert.throws(() => e.startSharing('alice', { allowlist: ['bob'], duration: '24h' }), /duration/);
  });

  test('only allowlisted friends see the share', () => {
    const e = engine();
    e.startSharing('alice', { allowlist: ['bob'], duration: '1h' });
    e.updatePosition('alice', { lat: 12.97161, lon: 77.59456 });
    assert.ok(e.viewLocation('bob', 'alice'));
    assert.equal(e.viewLocation('carol', 'alice'), null);
    assert.equal(e.viewLocation('', 'alice'), null);
    assert.equal(e.viewLocation(undefined, 'alice'), null);
  });

  test('default precision is neighborhood and never returns the raw fix', () => {
    const e = engine();
    const s = e.startSharing('alice', { allowlist: ['bob'], duration: '15m' });
    assert.equal(s.precision, 'neighborhood');
    e.updatePosition('alice', { lat: 12.97161, lon: 77.59456 });
    const v = e.viewLocation('bob', 'alice');
    assert.deepEqual({ lat: v.lat, lon: v.lon }, { lat: 12.975, lon: 77.595 });
    assert.notEqual(v.lat, 12.97161);
    const city = coarsen(12.97161, 77.59456, 'city');
    assert.deepEqual(city, { lat: 12.95, lon: 77.55 });
  });

  test('exact precision requires a second explicit opt-in', () => {
    const e = engine();
    assert.throws(
      () => e.startSharing('alice', { allowlist: ['bob'], duration: '1h', precision: 'exact' }),
      (err) => err.code === 'EXACT_NOT_CONFIRMED',
    );
    e.startSharing('alice', { allowlist: ['bob'], duration: '1h', precision: 'exact', confirmExact: true });
    e.updatePosition('alice', { lat: 12.97161, lon: 77.59456 });
    assert.equal(e.viewLocation('bob', 'alice').lat, 12.97161);
  });

  test('share expires automatically at TTL and position is purged', () => {
    const e = engine();
    e.startSharing('alice', { allowlist: ['bob'], duration: '15m' });
    e.updatePosition('alice', { lat: 1, lon: 1 });
    e.advance(15 * 60_000 - 1);
    assert.ok(e.viewLocation('bob', 'alice'));
    e.advance(1);
    assert.equal(e.viewLocation('bob', 'alice'), null);
    assert.deepEqual(e.status('alice'), { sharing: false });
    assert.equal(e.shares.size, 0);
  });

  test('sweep removes expired shares; revoke is immediate', () => {
    const e = engine();
    e.startSharing('alice', { allowlist: ['bob'], duration: '15m' });
    e.startSharing('dave', { allowlist: ['bob'], duration: '8h' });
    e.advance(60 * 60_000);
    assert.equal(e.sweep(), 1);
    assert.equal(e.status('dave').sharing, true);
    e.stopSharing('dave');
    assert.equal(e.viewLocation('bob', 'dave'), null);
  });

  test('revoking a single viewer keeps others; last viewer ends the share', () => {
    const e = engine();
    e.startSharing('alice', { allowlist: ['bob', 'carol'], duration: '1h' });
    e.updatePosition('alice', { lat: 1, lon: 1 });
    assert.equal(e.revokeViewer('alice', 'bob'), true);
    assert.equal(e.viewLocation('bob', 'alice'), null);
    assert.ok(e.viewLocation('carol', 'alice'));
    assert.equal(e.revokeViewer('alice', 'bob'), false);
    e.revokeViewer('alice', 'carol');
    assert.deepEqual(e.status('alice'), { sharing: false });
  });
});

/* ------------------------------------------------------------------ */

describe('maps-core HTTP API', () => {
  let dir, server, base, mapData, tenant;
  const tokens = { 'tok-alice': { orgId: 'org1', userId: 'alice' }, 'tok-bob': { orgId: 'org1', userId: 'bob' } };

  before(async () => {
    dir = tmp();
    mapData = new MapDataStore(join(dir, 'osm.db'));
    tenant = new TenantStore(join(dir, 'tenant.db'));
    mapData.upsertSource(PROTOMAPS_SOURCE);
    mapData.putStyle(defaultStyle(PMTILES));
    mapData.putStyle({ id: 'broken', sources: { nope: { type: 'vector', url: PMTILES } }, layers: [{ id: 'l', type: 'fill', source: 'nope' }] });
    const router = new ValhallaClient({ baseUrl: 'http://valhalla:8002', fetchImpl: async () => new Response(JSON.stringify(VALHALLA_OK)) });
    server = createServer({
      mapData,
      tenant,
      router,
      privacy: new LocationPrivacyEngine(),
      authenticate: (req) => tokens[(req.headers.authorization ?? '').replace(/^Bearer /, '')] ?? null,
      routeLimiter: new RateLimiter({ limit: 2, windowMs: 60_000 }),
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    mapData.close();
    tenant.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (path, { token, method = 'GET', body, headers = {} } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  test('GET /v1/styles/:id serves MapLibre style with OSM attribution', async () => {
    const res = await call('/v1/styles/quant-light.json');
    assert.equal(res.status, 200);
    const style = await res.json();
    assert.equal(style.version, 8);
    assert.match(style.sources.protomaps.attribution, /© OpenStreetMap contributors/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  test('style with unattributed source fails closed with 503', async () => {
    const res = await call('/v1/styles/broken');
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'ATTRIBUTION_INVALID');
  });

  test('attribution registry endpoint lists OSM credit', async () => {
    const res = await call('/v1/attribution');
    const { sources } = await res.json();
    assert.equal(sources[0].notice_url, OSM_COPYRIGHT_URL);
  });

  test('authenticated endpoints deny anonymous and forged-header requests', async () => {
    for (const [path, method] of [['/v1/places', 'GET'], ['/v1/route', 'POST'], ['/v1/location/share', 'GET'], ['/v1/location/friends/alice', 'GET']]) {
      const res = await call(path, { method, headers: { 'x-org-id': 'org1', 'x-user-id': 'alice' } });
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  });

  test('saved places CRUD is owner scoped', async () => {
    const created = await call('/v1/places', { token: 'tok-alice', method: 'POST', body: { label: 'Cafe', lat: 12.9, lon: 77.6 } });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    assert.equal((await (await call('/v1/places', { token: 'tok-bob' })).json()).places.length, 0);
    assert.equal((await call(`/v1/places/${id}`, { token: 'tok-bob', method: 'DELETE' })).status, 404);
    assert.equal((await call(`/v1/places/${id}`, { token: 'tok-alice', method: 'DELETE' })).status, 204);
    const bad = await call('/v1/places', { token: 'tok-alice', method: 'POST', body: { label: 'x', lat: 200, lon: 0 } });
    assert.equal(bad.status, 400);
  });

  test('route planning, saved routes, and rate limit', async () => {
    const req = { locations: [{ lat: 12.97, lon: 77.59 }, { lat: 12.99, lon: 77.61 }] };
    const res = await call('/v1/route', { token: 'tok-bob', method: 'POST', body: req });
    assert.equal(res.status, 200);
    const route = await res.json();
    assert.equal(route.attribution[0].notice_text, OSM_ATTRIBUTION_TEXT);
    const saved = await call('/v1/routes', { token: 'tok-bob', method: 'POST', body: { label: 'Gym', request: req, summary: { distance: 3.2 } } });
    assert.equal(saved.status, 201);
    assert.equal((await (await call('/v1/routes', { token: 'tok-bob' })).json()).routes.length, 1);
    const malformed = await call('/v1/route', { token: 'tok-bob', method: 'POST', body: { locations: [] } });
    assert.equal(malformed.status, 400);
    const limited = await call('/v1/route', { token: 'tok-bob', method: 'POST', body: req });
    assert.equal(limited.status, 429);
  });

  test('rejects non-JSON content type and oversized body', async () => {
    const res = await fetch(`${base}/v1/places`, { method: 'POST', headers: { authorization: 'Bearer tok-alice', 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(res.status, 415);
    const big = await call('/v1/places', { token: 'tok-alice', method: 'POST', body: { label: 'x'.repeat(70_000), lat: 0, lon: 0 } });
    assert.equal(big.status, 413);
  });

  test('location sharing over HTTP: ghost by default, allowlist, coarse, revoke', async () => {
    assert.deepEqual(await (await call('/v1/location/share', { token: 'tok-alice' })).json(), { sharing: false });
    assert.equal((await call('/v1/location/friends/alice', { token: 'tok-bob' })).status, 404);
    const started = await call('/v1/location/share', { token: 'tok-alice', method: 'POST', body: { allowlist: ['bob'], duration: '1h' } });
    assert.equal(started.status, 201);
    await call('/v1/location/position', { token: 'tok-alice', method: 'PUT', body: { lat: 12.97161, lon: 77.59456 } });
    const view = await (await call('/v1/location/friends/alice', { token: 'tok-bob' })).json();
    assert.equal(view.precision, 'neighborhood');
    assert.equal(view.lat, 12.975);
    assert.equal((await call('/v1/location/friends/bob', { token: 'tok-alice' })).status, 404);
    const exact = await call('/v1/location/share', { token: 'tok-alice', method: 'POST', body: { allowlist: ['bob'], duration: '1h', precision: 'exact' } });
    assert.equal(exact.status, 400);
    assert.equal((await call('/v1/location/share', { token: 'tok-alice', method: 'DELETE' })).status, 204);
    assert.equal((await call('/v1/location/friends/alice', { token: 'tok-bob' })).status, 404);
  });

  test('no location or friend data ever lands in either database', () => {
    const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of [...tables(mapData.db), ...tables(tenant.db)]) {
      assert.doesNotMatch(t, /location|friend|share|presence/i);
    }
    const raw = new DatabaseSync(join(dir, 'osm.db'));
    assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'saved_%'").get().n, 0);
    raw.close();
  });
});
