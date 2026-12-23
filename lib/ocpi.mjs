// OCPI 2.2.1, the standard charging operators (CPOs) use to share their stations with apps. EVROUTE
// takes the eMSP role read-only: it receives Locations (stations, chargers, plugs, live status) and
// Tariffs, and never starts or stops a charge, takes payment or sends anything about its users.
//
// A connection ("party") is set up once per operator, either way round:
//   - "we": the operator gives us their versions URL and a token. register() fetches their endpoints,
//     sends them our credentials (a token for them to call us with) and keeps the token they answer.
//   - "they": we give the operator our versions URL and a token (the admin page makes one). They call
//     POST /ocpi/2.2.1/credentials with theirs; credentialsPost() fetches their endpoints and answers
//     with a fresh token for them.
// After that we pull their Locations (and Tariffs) now and then, and they may push changes to our
// Locations and Tariffs receivers. Locations stay in memory; a restart pulls them again.
//
// Spec: https://github.com/ocpi/ocpi/tree/release-2.2.1-bugfixes

import { randomBytes, timingSafeEqual } from 'node:crypto';

export const VERSION = '2.2.1';
const SUCCESS = 1000;
const CLIENT_ERROR = 2000, INVALID_PARAMS = 2001, UNKNOWN_LOCATION = 2003;
const SERVER_ERROR = 3000, UNABLE_TO_USE_API = 3001, UNSUPPORTED_VERSION = 3002;

// ---------- protocol ----------

export function envelope(data, code = SUCCESS, message) {
  const out = { status_code: code, timestamp: new Date().toISOString() };
  if (data !== undefined) out.data = data;
  if (message) out.status_message = message;
  return out;
}

export const newToken = () => randomBytes(24).toString('base64url');

// 2.2.1 sends "Token <base64 of the token>"; 2.1.1 sent the token as it is. Accept both.
export function tokenHeader(token) { return 'Token ' + Buffer.from(token, 'utf8').toString('base64'); }
export function readToken(header) {
  const m = /^Token\s+(\S+)\s*$/i.exec(String(header || ''));
  if (!m) return [];
  const raw = m[1], out = [raw];
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
    const dec = Buffer.from(raw, 'base64').toString('utf8');
    if (dec && /^[\x21-\x7e]+$/.test(dec)) out.unshift(dec);
  }
  return out;
}

// <https://cpo.example/ocpi/2.2.1/locations?offset=50&limit=50>; rel="next"
export function nextLink(header) {
  for (const part of String(header || '').split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part);
    if (m) return m[1];
  }
  return null;
}

// Our side of the handshake, in the shape OCPI calls a credentials object.
export function ourCredentials(cfg, token) {
  return {
    token, url: cfg.base + '/ocpi/versions',
    roles: [{ role: 'EMSP', country_code: cfg.country, party_id: cfg.partyId, business_details: { name: cfg.name, website: cfg.website } }],
  };
}

export function ourVersions(cfg) { return [{ version: VERSION, url: cfg.base + '/ocpi/' + VERSION }]; }

export function ourEndpoints(cfg) {
  const u = cfg.base + '/ocpi/' + VERSION;
  return {
    version: VERSION,
    endpoints: [
      { identifier: 'credentials', role: 'SENDER', url: u + '/credentials' },
      { identifier: 'credentials', role: 'RECEIVER', url: u + '/credentials' },
      { identifier: 'locations', role: 'RECEIVER', url: u + '/locations' },
      { identifier: 'tariffs', role: 'RECEIVER', url: u + '/tariffs' },
    ],
  };
}

async function call(fetchFn, url, token, opts = {}) {
  const r = await fetchFn(url, {
    method: opts.method || 'GET',
    headers: { Authorization: tokenHeader(token), 'Content-Type': 'application/json', 'X-Request-ID': newToken().slice(0, 16), 'X-Correlation-ID': newToken().slice(0, 16), ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeout || 30000),
  });
  let d = null;
  try { d = await r.json(); } catch { /* not JSON */ }
  if (!r.ok || !d || (d.status_code && (d.status_code < 1000 || d.status_code >= 2000))) {
    const why = d && (d.status_message || d.status_code) ? ' ' + (d.status_code || '') + ' ' + (d.status_message || '') : '';
    throw new Error(url.replace(/\?.*/, '') + ' → HTTP ' + r.status + why);
  }
  return { data: d.data, headers: r.headers };
}

// Their versions list -> the 2.2.1 details -> the endpoints we use (they send locations and tariffs).
export async function discover(fetchFn, versionsUrl, token) {
  const { data: versions } = await call(fetchFn, versionsUrl, token);
  const v = (Array.isArray(versions) ? versions : []).find((x) => x && x.version === VERSION);
  if (!v || !v.url) throw new Error('ระบบของผู้ให้บริการไม่มี OCPI ' + VERSION + ' (มีแค่ ' + (Array.isArray(versions) ? versions.map((x) => x.version).join(', ') : '?') + ')');
  const { data: details } = await call(fetchFn, v.url, token);
  const eps = {};
  for (const e of (details && details.endpoints) || []) {
    if (!e || !e.url) continue;
    if (e.identifier === 'credentials') eps.credentials = e.url;
    else if ((e.identifier === 'locations' || e.identifier === 'tariffs') && (e.role || 'SENDER') === 'SENDER') eps[e.identifier] = e.url;
  }
  if (!eps.credentials) throw new Error('ระบบของผู้ให้บริการไม่มี endpoint credentials');
  return { versionUrl: v.url, endpoints: eps };
}

// "we" registration: they gave us versionsUrl + tokenA. Returns what to keep for the party.
export async function register(fetchFn, cfg, { versionsUrl, tokenA }) {
  const { endpoints } = await discover(fetchFn, versionsUrl, tokenA);
  const tokenOurs = newToken(); // they call us with this
  const { data } = await call(fetchFn, endpoints.credentials, tokenA, { method: 'POST', body: ourCredentials(cfg, tokenOurs) });
  if (!data || typeof data.token !== 'string' || !data.token) throw new Error('ผู้ให้บริการไม่ได้ส่ง token กลับมา');
  // Their answer may point at another versions URL; their endpoints are read again with the new token.
  const again = await discover(fetchFn, data.url || versionsUrl, data.token);
  return { tokenOurs, tokenTheirs: data.token, versionsUrl: data.url || versionsUrl, endpoints: again.endpoints, roles: cleanRoles(data.roles) };
}

function cleanRoles(roles) {
  return (Array.isArray(roles) ? roles : []).filter((r) => r && /^[A-Z]{2}$/.test(r.country_code) && /^[A-Z0-9]{3}$/.test(r.party_id))
    .map((r) => ({ role: String(r.role || ''), country_code: r.country_code, party_id: r.party_id, name: String(r.business_details?.name || '').slice(0, 80) }));
}

// Every Location the operator has (or the ones changed since dateFrom), following their pages.
export async function pull(fetchFn, url, token, { dateFrom, limit = 100, max = 50000 } = {}) {
  const q = new URLSearchParams({ offset: '0', limit: String(limit) });
  if (dateFrom) q.set('date_from', new Date(dateFrom).toISOString());
  let next = url + (url.includes('?') ? '&' : '?') + q, pages = 0;
  const out = [];
  while (next && out.length < max && pages < 1000) {
    const { data, headers } = await call(fetchFn, next, token, { timeout: 60000 });
    if (Array.isArray(data)) out.push(...data);
    next = nextLink(headers.get('link'));
    pages++;
    if (!Array.isArray(data) || !data.length) break;
  }
  return out;
}

// A hub (such as a national roaming hub) passes on many operators' locations, whose ids are only
// unique per operator, so locations are kept under country_code*party_id*id.
export function locKey(cc, pid, id) { return cc && pid ? cc + '*' + pid + '*' + id : String(id); }
export const isHub = (party) => Array.isArray(party.roles) && party.roles.some((r) => r.role === 'HUB');

// ---------- receiving pushes ----------

// A PATCH carries only the fields that changed; arrays (evses, connectors) are replaced whole.
export function patch(obj, changes) {
  for (const [k, v] of Object.entries(changes || {})) obj[k] = v;
  return obj;
}

// Applies a PUT or PATCH to a party's locations (a Map of locKey -> Location) at any depth.
// Returns an OCPI status: 1000 on success, 2003 when the object being patched isn't known.
export function applyLocation(locations, method, ids, body, cc, pid) {
  const [id, evseUid, connId] = ids;
  if (!id || !body || typeof body !== 'object') return INVALID_PARAMS;
  const locId = locKey(cc, pid, id);
  let loc = locations.get(locId);
  if (!evseUid) {
    if (method === 'PUT') { locations.set(locId, { ...body, id: body.id || id, country_code: body.country_code || cc, party_id: body.party_id || pid }); return SUCCESS; }
    if (!loc) return UNKNOWN_LOCATION;
    patch(loc, body); return SUCCESS;
  }
  if (!loc) {
    if (method !== 'PUT') return UNKNOWN_LOCATION;
    loc = { id, country_code: cc, party_id: pid, evses: [] }; locations.set(locId, loc); // an EVSE pushed before its location
  }
  loc.evses = Array.isArray(loc.evses) ? loc.evses : [];
  let evse = loc.evses.find((e) => e.uid === evseUid);
  if (!connId) {
    if (method === 'PUT') {
      const e = { ...body, uid: body.uid || evseUid };
      if (evse) loc.evses[loc.evses.indexOf(evse)] = e; else loc.evses.push(e);
    } else { if (!evse) return UNKNOWN_LOCATION; patch(evse, body); }
    if (body.last_updated) loc.last_updated = body.last_updated;
    return SUCCESS;
  }
  if (!evse) return UNKNOWN_LOCATION;
  evse.connectors = Array.isArray(evse.connectors) ? evse.connectors : [];
  const conn = evse.connectors.find((c) => c.id === connId);
  if (method === 'PUT') {
    const c = { ...body, id: body.id || connId };
    if (conn) evse.connectors[evse.connectors.indexOf(conn)] = c; else evse.connectors.push(c);
  } else { if (!conn) return UNKNOWN_LOCATION; patch(conn, body); }
  if (body.last_updated) { evse.last_updated = body.last_updated; loc.last_updated = body.last_updated; }
  return SUCCESS;
}

// ---------- into EVROUTE's station shape ----------

const STANDARDS = {
  IEC_62196_T2_COMBO: 'CCS2', CHADEMO: 'CHAdeMO', GBT_DC: 'GBT', IEC_62196_T2: 'Type2',
  IEC_62196_T1: 'Type1', IEC_62196_T1_COMBO: 'CCS1', TESLA_S: 'Tesla', TESLA_R: 'Tesla', GBT_AC: 'GBTAC',
};
const DC_TYPES = ['CCS2', 'CHAdeMO', 'GBT', 'Tesla', 'CCS1'];
const GONE = ['REMOVED', 'PLANNED'];
const BROKEN = ['OUTOFORDER', 'INOPERATIVE', 'BLOCKED'];

function connectorKw(c) {
  if (Number(c.max_electric_power) > 0) return Math.round(Number(c.max_electric_power) / 100) / 10; // W -> kW
  const v = Number(c.max_voltage), a = Number(c.max_amperage);
  if (!(v > 0 && a > 0)) return 0;
  const phases = c.power_type === 'AC_3_PHASE' ? 3 : 1;
  // AC 3-phase is quoted line to neutral (230 V) in OCPI; the factor of 3 covers the phases.
  return Math.round(v * a * phases / 100) / 10;
}

const DAYS = ['', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.'];
function hoursText(o) {
  if (!o) return '';
  if (o.twentyfourseven) return 'เปิด 24 ชั่วโมง';
  const rows = (o.regular_hours || []).filter((h) => h && h.weekday >= 1 && h.weekday <= 7);
  if (!rows.length) return '';
  const spans = [...new Set(rows.map((h) => h.period_begin + '–' + h.period_end))];
  if (spans.length === 1 && new Set(rows.map((h) => h.weekday)).size === 7) return 'ทุกวัน ' + spans[0];
  return rows.map((h) => DAYS[h.weekday] + ' ' + h.period_begin + '–' + h.period_end).join(' · ');
}

// Price per kWh including VAT, from a tariff's ENERGY component (the first element without
// restrictions, else the first one). OCPI 2.2.1 prices exclude VAT; vat is a percentage.
export function energyPrice(tariff) {
  if (!tariff || !Array.isArray(tariff.elements)) return null;
  const els = tariff.elements.filter((e) => e && Array.isArray(e.price_components));
  const plain = els.find((e) => !e.restrictions) || els[0];
  const pc = plain && plain.price_components.find((p) => p.type === 'ENERGY');
  if (!pc || !(Number(pc.price) >= 0)) return null;
  const vat = Number(pc.vat) || 0;
  return Math.round(Number(pc.price) * (1 + vat / 100) * 100) / 100;
}

// One OCPI Location -> one station, or null when it isn't meant to be shown.
// live: chargers (EVSEs) free / in use / broken right now, and when the operator last updated them.
export function fromOCPI(loc, party, tariffs) {
  if (!loc || loc.publish === false) return null;
  const lat = parseFloat(loc.coordinates?.latitude), lng = parseFloat(loc.coordinates?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 5 || lat > 21 || lng < 97 || lng > 106) return null;
  const evses = (Array.isArray(loc.evses) ? loc.evses : []).filter((e) => e && !GONE.includes(e.status));
  if (!evses.length) return null;
  const groups = new Map();
  let free = 0, busy = 0, broken = 0, known = 0, at = 0, price = null;
  for (const e of evses) {
    const seen = new Set();
    for (const c of Array.isArray(e.connectors) ? e.connectors : []) {
      const type = STANDARDS[c.standard];
      if (!type) continue;
      const kw = connectorKw(c), key = type + '|' + kw;
      if (seen.has(key)) continue; // an EVSE charges one car at a time
      seen.add(key);
      const g = groups.get(key) || { type, kw, n: 0, dc: c.power_type === 'DC' || DC_TYPES.includes(type) };
      g.n++;
      groups.set(key, g);
      if (price == null && tariffs && Array.isArray(c.tariff_ids)) {
        for (const id of c.tariff_ids) { const p = energyPrice(tariffs.get(id)); if (p != null) { price = p; break; } }
      }
    }
    if (e.status === 'AVAILABLE') free++;
    else if (e.status === 'CHARGING' || e.status === 'RESERVED') busy++;
    else if (BROKEN.includes(e.status)) broken++;
    if (e.status && e.status !== 'UNKNOWN') known++;
    const t = Date.parse(e.last_updated || loc.last_updated || '');
    if (t > at) at = t;
  }
  const plugs = [...groups.values()].filter((g) => g.type !== 'GBTAC' && g.type !== 'CCS1')
    .map((g) => ({ type: g.type, kw: g.kw, n: g.n, dc: g.dc }));
  if (!plugs.length) return null;
  // Through a hub, each location names its own operator; straight from an operator, the network
  // chosen on the admin page wins (it ties the station to that network's app and prices).
  const op = (isHub(party) ? (party.networks && party.networks[loc.party_id]) || loc.operator?.name || loc.party_id : party.network || loc.operator?.name || party.name) || '';
  const st = {
    id: 'ocpi:' + party.id + ':' + (isHub(party) ? loc.country_code + '*' + loc.party_id + '*' : '') + String(loc.id).slice(0, 60),
    name: String(loc.name || loc.address || 'สถานีชาร์จ ' + op).slice(0, 120),
    op, lat, lng, plugs, guess: false, src: 'ocpi',
    addr: [loc.address, loc.city, loc.state, loc.postal_code].filter(Boolean).join(' ').slice(0, 200),
    hours: hoursText(loc.opening_times),
  };
  if (price != null) st.price = price; // ฿/kWh with VAT, as the operator quotes it (not yet used for trip cost)
  if (known) st.live = { free, busy, broken, total: evses.length, at: at || null };
  return st;
}

// ---------- the endpoints we serve ----------

// state: { cfg, parties: Map(id -> party), locations: Map(id -> Map), tariffs: Map(id -> Map),
//          save(party) -> Promise, changed(party), fetchFn }
// Returns { status, body } for one request to /ocpi/..., or null when the path isn't ours.
export async function handle(state, method, path, headers, body) {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean); // ['ocpi', 'versions'] ...
  if (parts[0] !== 'ocpi') return null;
  const tokens = readToken(headers.authorization).map((t) => Buffer.from(t));
  let party = null;
  for (const p of state.parties.values()) {
    if (!p.token_ours || p.status === 'off') continue;
    const mine = Buffer.from(p.token_ours);
    if (tokens.some((t) => t.length === mine.length && timingSafeEqual(t, mine))) { party = p; break; }
  }
  if (!party) return { status: 401, body: envelope(undefined, CLIENT_ERROR, 'Invalid or missing token') };
  const cfg = state.cfg;
  if (parts.length === 2 && parts[1] === 'versions' && method === 'GET') return { status: 200, body: envelope(ourVersions(cfg)) };
  if (parts[1] !== VERSION) return { status: 404, body: envelope(undefined, UNSUPPORTED_VERSION, 'Only OCPI ' + VERSION) };
  if (parts.length === 2 && method === 'GET') return { status: 200, body: envelope(ourEndpoints(cfg)) };
  const mod = parts[2];

  if (mod === 'credentials' && parts.length === 3) {
    if (method === 'GET') return { status: 200, body: envelope(ourCredentials(cfg, party.token_ours)) };
    if (method === 'DELETE') {
      party.status = 'off'; party.token_theirs = null; party.endpoints = null; party.last_error = 'ผู้ให้บริการยกเลิกการเชื่อมต่อ';
      await state.save(party);
      state.changed(party);
      return { status: 200, body: envelope(null) };
    }
    if (method === 'POST' || method === 'PUT') {
      if (method === 'POST' && party.token_theirs && party.status === 'connected') return { status: 405, body: envelope(undefined, CLIENT_ERROR, 'Already registered, use PUT') };
      if (!body || typeof body.token !== 'string' || !body.token || typeof body.url !== 'string') return { status: 400, body: envelope(undefined, INVALID_PARAMS, 'token and url are required') };
      try {
        const { endpoints } = await discover(state.fetchFn, body.url, body.token);
        party.token_theirs = body.token;
        party.versions_url = body.url;
        party.endpoints = endpoints;
        party.roles = cleanRoles(body.roles);
        party.token_ours = newToken(); // the token they used to register stops working
        party.status = 'connected';
        party.last_error = null;
        await state.save(party);
        state.changed(party, { full: true });
        return { status: 200, body: envelope(ourCredentials(cfg, party.token_ours)) };
      } catch (err) {
        party.last_error = String(err.message).slice(0, 300);
        await state.save(party).catch(() => {});
        return { status: 400, body: envelope(undefined, UNABLE_TO_USE_API, String(err.message).slice(0, 200)) };
      }
    }
    return { status: 405, body: envelope(undefined, CLIENT_ERROR, 'Method not allowed') };
  }

  if (mod === 'locations' && parts.length >= 6 && parts.length <= 8) {
    const [, , , cc, pid, ...ids] = parts;
    if (!/^[A-Z]{2}$/.test(cc) || !/^[A-Z0-9]{3}$/.test(pid)) return { status: 400, body: envelope(undefined, INVALID_PARAMS, 'Bad country_code or party_id') };
    if (party.roles && party.roles.length && !isHub(party) && !party.roles.some((r) => r.country_code === cc && r.party_id === pid)) {
      return { status: 400, body: envelope(undefined, INVALID_PARAMS, 'Not your country_code / party_id') };
    }
    const locs = state.locations.get(party.id) || new Map();
    state.locations.set(party.id, locs);
    const dec = ids.map(decodeURIComponent);
    if (method === 'GET') {
      let obj = locs.get(locKey(cc, pid, dec[0]));
      if (obj && dec[1]) obj = (obj.evses || []).find((e) => e.uid === dec[1]);
      if (obj && dec[2]) obj = (obj.connectors || []).find((c) => c.id === dec[2]);
      return obj ? { status: 200, body: envelope(obj) } : { status: 404, body: envelope(undefined, UNKNOWN_LOCATION, 'Unknown') };
    }
    if (method !== 'PUT' && method !== 'PATCH') return { status: 405, body: envelope(undefined, CLIENT_ERROR, 'Method not allowed') };
    const code = applyLocation(locs, method, dec, body, cc, pid);
    if (code !== SUCCESS) return { status: code === UNKNOWN_LOCATION ? 404 : 400, body: envelope(undefined, code, code === UNKNOWN_LOCATION ? 'Unknown object, send a PUT first' : 'Bad request') };
    party.pushed_at = new Date().toISOString();
    state.changed(party);
    return { status: 200, body: envelope(null) };
  }

  if (mod === 'tariffs' && parts.length === 6) {
    const [, , , cc, pid, id] = parts;
    if (!/^[A-Z]{2}$/.test(cc) || !/^[A-Z0-9]{3}$/.test(pid)) return { status: 400, body: envelope(undefined, INVALID_PARAMS, 'Bad country_code or party_id') };
    const tf = state.tariffs.get(party.id) || new Map();
    state.tariffs.set(party.id, tf);
    const key = decodeURIComponent(id);
    if (method === 'GET') return tf.has(key) ? { status: 200, body: envelope(tf.get(key)) } : { status: 404, body: envelope(undefined, CLIENT_ERROR, 'Unknown tariff') };
    if (method === 'PUT') { if (!body || typeof body !== 'object') return { status: 400, body: envelope(undefined, INVALID_PARAMS, 'Bad tariff') }; tf.set(key, body); }
    else if (method === 'DELETE') tf.delete(key);
    else return { status: 405, body: envelope(undefined, CLIENT_ERROR, 'Method not allowed') };
    state.changed(party);
    return { status: 200, body: envelope(null) };
  }
  return { status: 404, body: envelope(undefined, CLIENT_ERROR, 'Unknown endpoint') };
}

export { SERVER_ERROR };
