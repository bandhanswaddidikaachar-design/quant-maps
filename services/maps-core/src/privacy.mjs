// QuantChat Map Location Privacy Engine (Snap Map presence).
//
// Rules (design §5, fail-closed):
//   - Hidden by default ("ghost mode"): a user with no active share is invisible
//     to everyone, and every unknown/invalid input resolves to "not visible".
//   - Explicit allowlist: only friend IDs named in the share can see it. There
//     is no "all friends" wildcard. The owner never needs the engine to see self.
//   - Coarse precision by default: 'neighborhood' (~1.1 km grid) or 'city'
//     (~11 km grid). 'exact' requires a separate explicit `confirmExact: true`.
//     Coarse positions are snapped to the grid cell centre so the raw fix is
//     never returned to a viewer.
//   - Automatic TTL expiry: shares last 15m, 1h or 8h; expired shares and their
//     last position are purged on read and by `sweep()`.
//   - Memory only: no durable location history is written anywhere. QuantChat
//     remains authoritative for the friend graph; this engine only evaluates
//     the share it is given.

export const PRECISION_MODES = Object.freeze(['city', 'neighborhood', 'exact']);
export const DEFAULT_PRECISION = 'neighborhood';
export const SHARE_DURATIONS = Object.freeze({ '15m': 15 * 60_000, '1h': 60 * 60_000, '8h': 8 * 60 * 60_000 });
export const MAX_ALLOWLIST = 500;

// Grid size in degrees per coarse mode.
const GRID_DEG = Object.freeze({ city: 0.1, neighborhood: 0.01 });
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
// Audience wildcards are never accepted: sharing is to named friends only.
const WILDCARDS = new Set(['*', 'all', 'everyone', 'public', 'friends', 'all_friends', 'anyone']);

export class PrivacyError extends Error {
  constructor(message, code = 'PRIVACY_INVALID') {
    super(message);
    this.name = 'PrivacyError';
    this.code = code;
  }
}

function assertId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new PrivacyError(`${field} is invalid`);
}

function assertLatLon(lat, lon) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new PrivacyError('lat out of range');
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) throw new PrivacyError('lon out of range');
}

/** Snap a coordinate to the centre of its grid cell for the given precision. */
export function coarsen(lat, lon, precision) {
  if (precision === 'exact') return { lat, lon };
  const step = GRID_DEG[precision];
  if (!step) throw new PrivacyError(`unknown precision ${precision}`);
  const snap = (v, min, max) => {
    const c = Math.floor(v / step) * step + step / 2;
    return Math.min(max, Math.max(min, Number(c.toFixed(6))));
  };
  return { lat: snap(lat, -90, 90), lon: snap(lon, -180, 180) };
}

export class LocationPrivacyEngine {
  /** @param {{now?: () => number}} [opts] injectable clock for tests */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** @type {Map<string, {allow:Set<string>, precision:string, expiresAt:number, position:null|{lat:number,lon:number,at:number}}>} */
    this.shares = new Map();
  }

  /**
   * Start (or replace) a share. Requires an explicit non-empty allowlist and a
   * fixed duration. Exact precision additionally requires confirmExact === true.
   */
  startSharing(ownerId, { allowlist, precision = DEFAULT_PRECISION, duration, confirmExact = false } = {}) {
    assertId(ownerId, 'ownerId');
    if (!Array.isArray(allowlist) || allowlist.length === 0) {
      throw new PrivacyError('allowlist must name at least one friend', 'ALLOWLIST_REQUIRED');
    }
    if (allowlist.length > MAX_ALLOWLIST) throw new PrivacyError(`allowlist exceeds ${MAX_ALLOWLIST}`);
    const allow = new Set();
    for (const id of allowlist) {
      if (typeof id === 'string' && WILDCARDS.has(id.toLowerCase())) {
        throw new PrivacyError('wildcard audiences are not allowed; name each friend', 'WILDCARD_REJECTED');
      }
      assertId(id, 'allowlist entry');
      if (id !== ownerId) allow.add(id);
    }
    if (allow.size === 0) throw new PrivacyError('allowlist must name at least one friend', 'ALLOWLIST_REQUIRED');
    if (!PRECISION_MODES.includes(precision)) throw new PrivacyError(`precision must be one of ${PRECISION_MODES.join(', ')}`);
    if (precision === 'exact' && confirmExact !== true) {
      throw new PrivacyError('exact precision requires a second explicit opt-in (confirmExact)', 'EXACT_NOT_CONFIRMED');
    }
    const ttl = SHARE_DURATIONS[duration];
    if (!ttl) throw new PrivacyError(`duration must be one of ${Object.keys(SHARE_DURATIONS).join(', ')}`);
    const expiresAt = this.now() + ttl;
    this.shares.set(ownerId, { allow, precision, expiresAt, position: null });
    return this.status(ownerId);
  }

  /** Revoke immediately; the last position is discarded. */
  stopSharing(ownerId) {
    assertId(ownerId, 'ownerId');
    return this.shares.delete(ownerId);
  }

  /** Remove one viewer from an active share. Ends the share if nobody is left. */
  revokeViewer(ownerId, viewerId) {
    assertId(ownerId, 'ownerId');
    assertId(viewerId, 'viewerId');
    const share = this.#active(ownerId);
    if (!share || !share.allow.delete(viewerId)) return false;
    if (share.allow.size === 0) this.shares.delete(ownerId);
    return true;
  }

  /** Record the owner's latest fix. Ignored (returns false) when not sharing. */
  updatePosition(ownerId, { lat, lon }) {
    assertId(ownerId, 'ownerId');
    assertLatLon(lat, lon);
    const share = this.#active(ownerId);
    if (!share) return false;
    share.position = { lat, lon, at: this.now() };
    return true;
  }

  /** Owner-facing status for the persistent sharing indicator. */
  status(ownerId) {
    assertId(ownerId, 'ownerId');
    const share = this.#active(ownerId);
    if (!share) return { sharing: false };
    return {
      sharing: true,
      precision: share.precision,
      audience: [...share.allow].sort(),
      expiresAt: new Date(share.expiresAt).toISOString(),
    };
  }

  /**
   * What `viewerId` may see of `ownerId`. Returns null unless an active share
   * explicitly allowlists the viewer and a position exists. Never throws on a
   * bad viewer/owner ID: invalid input is simply not visible (fail-closed).
   */
  viewLocation(viewerId, ownerId) {
    if (typeof viewerId !== 'string' || !ID_RE.test(viewerId)) return null;
    if (typeof ownerId !== 'string' || !ID_RE.test(ownerId)) return null;
    if (viewerId === ownerId) return null;
    const share = this.#active(ownerId);
    if (!share || !share.allow.has(viewerId) || !share.position) return null;
    const { lat, lon } = coarsen(share.position.lat, share.position.lon, share.precision);
    return {
      ownerId,
      lat,
      lon,
      precision: share.precision,
      updatedAt: new Date(share.position.at).toISOString(),
      expiresAt: new Date(share.expiresAt).toISOString(),
    };
  }

  /** Purge all expired shares. Returns the number removed. */
  sweep() {
    const t = this.now();
    let removed = 0;
    for (const [owner, share] of this.shares) {
      if (share.expiresAt <= t) {
        this.shares.delete(owner);
        removed += 1;
      }
    }
    return removed;
  }

  #active(ownerId) {
    const share = this.shares.get(ownerId);
    if (!share) return null;
    if (share.expiresAt <= this.now()) {
      this.shares.delete(ownerId);
      return null;
    }
    return share;
  }
}
