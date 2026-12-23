import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readToken, tokenHeader, nextLink, fromOCPI, energyPrice, applyLocation, register, pull, handle, discover } from '../lib/ocpi.mjs';

const CFG = { base: 'https://evroute.test', country: 'TH', partyId: 'EVR', name: 'EVROUTE', website: 'https://evroute.test' };

// The example Location from the OCPI 2.2.1 spec, moved to Thailand.
const LOC = () => ({
  country_code: 'TH', party_id: 'ABC', id: 'LOC1', publish: true, name: 'Gent Zuid',
  address: 'ถนนมิตรภาพ', city: 'ปากช่อง', postal_code: '30130', state: 'นครราชสีมา', country: 'THA',
  coordinates: { latitude: '14.708', longitude: '101.415' },
  operator: { name: 'Example CPO' },
  opening_times: { twentyfourseven: true },
  evses: [
    { uid: 'E1', evse_id: 'TH*ABC*E1', status: 'AVAILABLE', last_updated: '2026-12-23T03:00:00Z',
      connectors: [
        { id: '1', standard: 'IEC_62196_T2_COMBO', format: 'CABLE', power_type: 'DC', max_voltage: 920, max_amperage: 200, max_electric_power: 120000, tariff_ids: ['T1'], last_updated: '2026-12-23T03:00:00Z' },
        { id: '2', standard: 'CHADEMO', format: 'CABLE', power_type: 'DC', max_voltage: 500, max_amperage: 125, max_electric_power: 50000, last_updated: '2026-12-23T03:00:00Z' },
      ] },
    { uid: 'E2', evse_id: 'TH*ABC*E2', status: 'CHARGING', last_updated: '2026-12-23T03:05:00Z',
      connectors: [{ id: '1', standard: 'IEC_62196_T2_COMBO', format: 'CABLE', power_type: 'DC', max_voltage: 920, max_amperage: 200, max_electric_power: 120000, last_updated: '2026-12-23T03:05:00Z' }] },
    { uid: 'E3', evse_id: 'TH*ABC*E3', status: 'OUTOFORDER', last_updated: '2026-12-23T02:00:00Z',
      connectors: [{ id: '1', standard: 'IEC_62196_T2', format: 'SOCKET', power_type: 'AC_3_PHASE', max_voltage: 230, max_amperage: 32, last_updated: '2026-12-23T02:00:00Z' }] },
    { uid: 'E4', status: 'REMOVED', connectors: [{ id: '1', standard: 'IEC_62196_T2_COMBO', power_type: 'DC', max_electric_power: 60000 }] },
  ],
  last_updated: '2026-12-23T03:05:00Z',
});
const PARTY = { id: 'abc', name: 'Example', network: 'PEA VOLTA' };

test('token header is base64, and both encodings are read', () => {
  assert.equal(tokenHeader('abc-123'), 'Token ' + Buffer.from('abc-123').toString('base64'));
  assert.deepEqual(readToken(tokenHeader('abc-123'))[0], 'abc-123');
  assert.ok(readToken('Token plain_token-x').includes('plain_token-x'));
  assert.deepEqual(readToken('Bearer x'), []);
  assert.deepEqual(readToken(''), []);
});

test('next page link is found in a Link header', () => {
  assert.equal(nextLink('<https://cpo.test/locations?offset=100&limit=100>; rel="next"'), 'https://cpo.test/locations?offset=100&limit=100');
  assert.equal(nextLink('<https://a>; rel="prev", <https://b>; rel=next'), 'https://b');
  assert.equal(nextLink(null), null);
});

test('a location becomes a station with plugs, live status and price', () => {
  const tariffs = new Map([['T1', { id: 'T1', currency: 'THB', elements: [{ price_components: [{ type: 'ENERGY', price: 7, vat: 7, step_size: 1 }] }] }]]);
  const st = fromOCPI(LOC(), PARTY, tariffs);
  assert.equal(st.id, 'ocpi:abc:LOC1');
  assert.equal(st.op, 'PEA VOLTA');
  assert.equal(st.src, 'ocpi');
  assert.equal(st.lat, 14.708);
  assert.equal(st.hours, 'เปิด 24 ชั่วโมง');
  assert.deepEqual(st.plugs, [
    { type: 'CCS2', kw: 120, n: 2, dc: true },
    { type: 'CHAdeMO', kw: 50, n: 1, dc: true },
    { type: 'Type2', kw: 22.1, n: 1, dc: false },
  ]);
  assert.deepEqual(st.live, { free: 1, busy: 1, broken: 1, total: 3, at: Date.parse('2026-12-23T03:05:00Z') });
  assert.equal(st.price, 7.49);
  assert.equal(st.addr, 'ถนนมิตรภาพ ปากช่อง นครราชสีมา 30130');
});

test('hidden, removed-only and out-of-Thailand locations are left out', () => {
  assert.equal(fromOCPI({ ...LOC(), publish: false }, PARTY), null);
  assert.equal(fromOCPI({ ...LOC(), evses: [{ uid: 'x', status: 'REMOVED', connectors: [] }] }, PARTY), null);
  assert.equal(fromOCPI({ ...LOC(), coordinates: { latitude: '51.05', longitude: '3.72' } }, PARTY), null);
  const noStatus = LOC(); noStatus.evses.forEach((e) => { e.status = 'UNKNOWN'; });
  assert.equal(fromOCPI(noStatus, PARTY).live, undefined);
});

test('opening hours read in Thai', () => {
  const l = LOC(); l.opening_times = { twentyfourseven: false, regular_hours: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ weekday: d, period_begin: '06:00', period_end: '22:00' })) };
  assert.equal(fromOCPI(l, PARTY).hours, 'ทุกวัน 06:00–22:00');
});

test('energy price with VAT, and none without an ENERGY component', () => {
  assert.equal(energyPrice({ elements: [{ price_components: [{ type: 'TIME', price: 1 }] }] }), null);
  assert.equal(energyPrice({ elements: [
    { price_components: [{ type: 'ENERGY', price: 9 }], restrictions: { start_time: '09:00' } },
    { price_components: [{ type: 'ENERGY', price: 5, vat: 7 }] },
  ] }), 5.35);
});

test('PUT and PATCH at location, EVSE and connector level', () => {
  const locs = new Map();
  const at = (...a) => applyLocation(locs, ...a, 'TH', 'ABC');
  assert.equal(at('PATCH', ['LOC1'], { name: 'x' }), 2003);
  assert.equal(at('PUT', ['LOC1'], LOC()), 1000);
  assert.equal(at('PATCH', ['LOC1', 'E1'], { status: 'CHARGING', last_updated: '2026-12-23T04:00:00Z' }), 1000);
  const loc = locs.get('TH*ABC*LOC1');
  assert.equal(loc.evses[0].status, 'CHARGING');
  assert.equal(loc.last_updated, '2026-12-23T04:00:00Z');
  assert.equal(at('PATCH', ['LOC1', 'E1', '2'], { max_electric_power: 60000 }), 1000);
  assert.equal(loc.evses[0].connectors[1].max_electric_power, 60000);
  assert.equal(at('PUT', ['LOC1', 'E9'], { uid: 'E9', status: 'AVAILABLE', connectors: [] }), 1000);
  assert.equal(loc.evses.length, 5);
  assert.equal(at('PATCH', ['LOC1', 'NOPE'], { status: 'AVAILABLE' }), 2003);
  // the same location id from another operator (through a hub) is another location
  assert.equal(applyLocation(locs, 'PUT', ['LOC1'], { ...LOC(), party_id: 'XYZ' }, 'TH', 'XYZ'), 1000);
  assert.equal(locs.size, 2);
});

// A pretend operator (CPO) behind a fetch function: versions, credentials and paged locations.
function fakeCpo({ tokenA = 'token-a', pages = 3 } = {}) {
  const seen = { tokens: [], posted: null };
  const base = 'https://cpo.test/ocpi';
  const ok = (data, headers = {}) => ({ ok: true, status: 200, headers: new Headers(headers), json: async () => ({ status_code: 1000, data, timestamp: new Date().toISOString() }) });
  const valid = new Set([tokenA]);
  const fetchFn = async (url, opts) => {
    const token = readToken(opts.headers.Authorization)[0];
    seen.tokens.push(token);
    if (!valid.has(token)) return { ok: false, status: 401, headers: new Headers(), json: async () => ({ status_code: 2000, status_message: 'bad token' }) };
    const u = new URL(url);
    if (u.pathname === '/ocpi/versions') return ok([{ version: '2.1.1', url: base + '/2.1.1' }, { version: '2.2.1', url: base + '/2.2.1' }]);
    if (u.pathname === '/ocpi/2.2.1') return ok({ version: '2.2.1', endpoints: [
      { identifier: 'credentials', role: 'RECEIVER', url: base + '/2.2.1/credentials' },
      { identifier: 'locations', role: 'SENDER', url: base + '/2.2.1/locations' },
      { identifier: 'tariffs', role: 'SENDER', url: base + '/2.2.1/tariffs' },
      { identifier: 'commands', role: 'RECEIVER', url: base + '/2.2.1/commands' },
    ] });
    if (u.pathname === '/ocpi/2.2.1/credentials' && opts.method === 'POST') {
      seen.posted = JSON.parse(opts.body);
      valid.delete(tokenA); valid.add('token-c');
      return ok({ token: 'token-c', url: base + '/versions', roles: [{ role: 'CPO', country_code: 'TH', party_id: 'ABC', business_details: { name: 'Example CPO' } }] });
    }
    if (u.pathname === '/ocpi/2.2.1/locations') {
      const off = Number(u.searchParams.get('offset')) || 0;
      const n = off / 2;
      const list = n < pages ? [{ ...LOC(), id: 'L' + (2 * n) }, { ...LOC(), id: 'L' + (2 * n + 1) }] : [];
      const link = n + 1 < pages ? { Link: '<' + base + '/2.2.1/locations?offset=' + (off + 2) + '&limit=2>; rel="next"' } : {};
      return ok(list, link);
    }
    return { ok: false, status: 404, headers: new Headers(), json: async () => ({ status_code: 2000 }) };
  };
  return { fetchFn, seen, base };
}

test('we register with an operator and then pull every page of locations', async () => {
  const cpo = fakeCpo();
  const r = await register(cpo.fetchFn, CFG, { versionsUrl: cpo.base + '/versions', tokenA: 'token-a' });
  assert.equal(r.tokenTheirs, 'token-c');
  assert.equal(r.endpoints.locations, cpo.base + '/2.2.1/locations');
  assert.equal(r.endpoints.tariffs, cpo.base + '/2.2.1/tariffs');
  assert.deepEqual(r.roles, [{ role: 'CPO', country_code: 'TH', party_id: 'ABC', name: 'Example CPO' }]);
  // what we sent them: our token, our versions URL and who we are
  assert.equal(cpo.seen.posted.token, r.tokenOurs);
  assert.equal(cpo.seen.posted.url, 'https://evroute.test/ocpi/versions');
  assert.deepEqual(cpo.seen.posted.roles[0].role, 'EMSP');
  assert.equal(cpo.seen.posted.roles[0].party_id, 'EVR');
  const locs = await pull(cpo.fetchFn, r.endpoints.locations, r.tokenTheirs, { limit: 2 });
  assert.deepEqual(locs.map((l) => l.id), ['L0', 'L1', 'L2', 'L3', 'L4', 'L5']);
});

test('an operator without OCPI 2.2.1 is refused with a clear message', async () => {
  const fetchFn = async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ status_code: 1000, data: [{ version: '2.1.1', url: 'https://x/2.1.1' }] }) });
  await assert.rejects(discover(fetchFn, 'https://x/versions', 't'), /2\.2\.1/);
});

function state(parties, fetchFn) {
  const saved = [], changes = [];
  return {
    saved, changes,
    cfg: CFG, parties: new Map(parties.map((p) => [p.id, p])), locations: new Map(), tariffs: new Map(), fetchFn,
    save: async (p) => { saved.push({ ...p }); }, changed: (p, o) => { changes.push([p.id, o]); },
  };
}

test('our endpoints need a known token', async () => {
  const s = state([{ id: 'abc', name: 'x', token_ours: 'ours-1', status: 'waiting' }]);
  assert.equal((await handle(s, 'GET', '/ocpi/versions', {}, null)).status, 401);
  assert.equal((await handle(s, 'GET', '/ocpi/versions', { authorization: tokenHeader('nope') }, null)).status, 401);
  const v = await handle(s, 'GET', '/ocpi/versions', { authorization: tokenHeader('ours-1') }, null);
  assert.equal(v.status, 200);
  assert.deepEqual(v.body.data, [{ version: '2.2.1', url: 'https://evroute.test/ocpi/2.2.1' }]);
  const d = await handle(s, 'GET', '/ocpi/2.2.1', { authorization: 'Token ours-1' }, null);
  assert.deepEqual(d.body.data.endpoints.map((e) => e.identifier + ':' + e.role), ['credentials:SENDER', 'credentials:RECEIVER', 'locations:RECEIVER', 'tariffs:RECEIVER']);
  assert.equal(await handle(s, 'GET', '/api/stations', {}, null), null);
});

test('an operator registers with us using the token we gave them', async () => {
  const cpo = fakeCpo({ tokenA: 'their-token' });
  const s = state([{ id: 'abc', name: 'Example', token_ours: 'ours-1', status: 'waiting' }], cpo.fetchFn);
  const r = await handle(s, 'POST', '/ocpi/2.2.1/credentials', { authorization: tokenHeader('ours-1') },
    { token: 'their-token', url: cpo.base + '/versions', roles: [{ role: 'CPO', country_code: 'TH', party_id: 'ABC', business_details: { name: 'Example CPO' } }] });
  assert.equal(r.status, 200);
  const p = s.parties.get('abc');
  assert.equal(p.status, 'connected');
  assert.equal(p.token_theirs, 'their-token');
  assert.notEqual(p.token_ours, 'ours-1'); // the registration token no longer works
  assert.equal(r.body.data.token, p.token_ours);
  assert.equal(p.endpoints.locations, cpo.base + '/2.2.1/locations');
  assert.deepEqual(s.changes.at(-1), ['abc', { full: true }]);
  assert.equal((await handle(s, 'GET', '/ocpi/versions', { authorization: tokenHeader('ours-1') }, null)).status, 401);
});

test('pushed locations and status changes land in memory', async () => {
  const s = state([{ id: 'abc', name: 'x', token_ours: 'ours-1', status: 'connected', roles: [{ country_code: 'TH', party_id: 'ABC' }] }]);
  const h = { authorization: tokenHeader('ours-1') };
  assert.equal((await handle(s, 'PUT', '/ocpi/2.2.1/locations/TH/ABC/LOC1', h, LOC())).status, 200);
  assert.equal((await handle(s, 'PATCH', '/ocpi/2.2.1/locations/TH/ABC/LOC1/E2', h, { status: 'AVAILABLE', last_updated: '2026-12-23T05:00:00Z' })).status, 200);
  assert.equal(s.locations.get('abc').get('TH*ABC*LOC1').evses[1].status, 'AVAILABLE');
  assert.equal((await handle(s, 'GET', '/ocpi/2.2.1/locations/TH/ABC/LOC1/E2', h, null)).body.data.status, 'AVAILABLE');
  assert.equal((await handle(s, 'PUT', '/ocpi/2.2.1/locations/TH/XYZ/LOC1', h, LOC())).status, 400); // not their party id
  assert.equal((await handle(s, 'PATCH', '/ocpi/2.2.1/locations/TH/ABC/NOPE', h, { name: 'x' })).status, 404);
  assert.equal((await handle(s, 'PUT', '/ocpi/2.2.1/tariffs/TH/ABC/T1', h, { id: 'T1', elements: [] })).status, 200);
  assert.ok(s.tariffs.get('abc').has('T1'));
  assert.equal((await handle(s, 'DELETE', '/ocpi/2.2.1/credentials', h, null)).status, 200);
  assert.equal(s.parties.get('abc').status, 'off');
  assert.equal((await handle(s, 'GET', '/ocpi/versions', h, null)).status, 401);
});

test('a hub relays several operators: each location keeps its own operator and id', async () => {
  const s = state([{ id: 'hub', name: 'Roaming hub', token_ours: 'ours-h', status: 'connected', roles: [{ role: 'HUB', country_code: 'TH', party_id: 'HUB' }], networks: { PEA: 'PEA VOLTA' } }]);
  const h = { authorization: tokenHeader('ours-h') };
  assert.equal((await handle(s, 'PUT', '/ocpi/2.2.1/locations/TH/PEA/L1', h, { ...LOC(), party_id: 'PEA', id: 'L1' })).status, 200);
  assert.equal((await handle(s, 'PUT', '/ocpi/2.2.1/locations/TH/ZZZ/L1', h, { ...LOC(), party_id: 'ZZZ', id: 'L1', operator: { name: 'Other CPO' } })).status, 200);
  const party = s.parties.get('hub');
  const sts = [...s.locations.get('hub').values()].map((l) => fromOCPI(l, party));
  assert.deepEqual(sts.map((x) => x.id), ['ocpi:hub:TH*PEA*L1', 'ocpi:hub:TH*ZZZ*L1']);
  assert.deepEqual(sts.map((x) => x.op), ['PEA VOLTA', 'Other CPO']);
});
