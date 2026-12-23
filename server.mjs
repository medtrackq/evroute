// Static file server plus cached proxies for the EV trip planner.
// Stations: the curated list (data/stations.json), OpenStreetMap via Overpass (refreshed daily,
// falling back to the bundled data/osm-th.json snapshot) and Open Charge Map when OCM_KEY is set.
// Routes: public FOSSGIS Valhalla. Place search: Komoot Photon.
// No dependencies: `node server.mjs` (PORT defaults to 8080).

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromOSM, fromOCM, fromCurated, fromUser, merge, areaFromPhoton, networkOf, guessPlugs } from './lib/stations.mjs';
import { floodList, LONGDO, BKK_SENSORS } from './lib/floods.mjs';
import { sweep, cells, PASSES } from './lib/sweep.mjs';
import { validate, localStore, githubStore, userStations, rateLimiter } from './lib/userstore.mjs';
import { googlePlaces, BRANDS } from './lib/google.mjs';
import { record, supabase, summarize, cleanFeedback } from './lib/stats.mjs';
import { adminEmails, summarize as adminSummary } from './lib/admin.mjs';
import { shareMeta } from './lib/share.mjs';
import { cleanCar, carsScript } from './lib/cars.mjs';
import { cleanPlace, mergePlaces, parseLatLng, followShort } from './lib/places.mjs';
import { overpassQuery, fromOSMPlace, placeIndex, amenitiesOf } from './lib/amenities.mjs';
import { cleanEmail, cleanCode, cleanTrips, cleanPrefs, mergePrefs, PREF_FIELDS, supabaseAuth, realUse, handoffs } from './lib/account.mjs';
import { liveCounter } from './lib/live.mjs';
import { photoStore, cleanPhotoKey, jpegFromDataUrl } from './lib/photos.mjs';
import * as ocpi from './lib/ocpi.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PORT = Number(process.env.PORT) || 8080;
const OCM_KEY = process.env.OCM_KEY || '';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || ''; // owner/name
// Google: Places (server-side key, never sent to browsers) and the Maps JavaScript API (a
// browser key restricted to this site's domain). Places results must be shown on a Google map,
// so the page switches to Google Maps whenever Places is on.
const GOOGLE_PLACES_KEY = process.env.GOOGLE_PLACES_KEY || '';
const GOOGLE_MAPS_KEY = process.env.GOOGLE_MAPS_KEY || '';
const GOOGLE_MAP_ID = process.env.GOOGLE_MAP_ID || 'DEMO_MAP_ID';
const GOOGLE_DAILY_LIMIT = Number(process.env.GOOGLE_DAILY_LIMIT) || 30;
const places = GOOGLE_PLACES_KEY && GOOGLE_MAPS_KEY ? googlePlaces({ key: GOOGLE_PLACES_KEY, dailyLimit: GOOGLE_DAILY_LIMIT }) : null;
const allowGoogle = rateLimiter(20, 60 * 60 * 1000);
// Anonymous usage statistics (lib/stats.mjs): off unless both are set. The key is the project's
// secret (service role) key and stays on the server.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const stats = SUPABASE_URL && SUPABASE_KEY ? supabase({ url: SUPABASE_URL, key: SUPABASE_KEY }) : null;
const allowLog = rateLimiter(300, 60 * 60 * 1000);
// Optional accounts ride on the same Supabase project (lib/account.mjs).
const accounts = stats ? supabaseAuth({ url: SUPABASE_URL, key: SUPABASE_KEY }) : null;
const photos = stats ? photoStore({ url: SUPABASE_URL, key: SUPABASE_KEY }) : null; // own car photos, with the account
// Whether car photos can be kept with accounts, checked at start (admin page → สถานะระบบ, /api/config).
let photosState = null;
function checkPhotos() {
  if (!photos) return;
  photos.check().then(() => { photosState = { ok: true, at: new Date().toISOString() }; }, (err) => {
    photosState = { ok: false, at: new Date().toISOString(), why: err.message.slice(0, 240) };
    report('photos', err.message);
  });
}
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || ''; // shown on the privacy page and the contact form
// Who may open admin.html (signed in with one of these emails), comma separated.
const ADMINS = adminEmails(process.env.ADMIN_EMAILS);
const allowFeedback = rateLimiter(10, 60 * 60 * 1000);
const STARTED = Date.now();
const HOUR = 60 * 60 * 1000;
const pending = handoffs(), allowPoll = rateLimiter(1500, HOUR);
const live = liveCounter(), allowPing = rateLimiter(1200, HOUR); // "กำลังใช้อยู่ตอนนี้" on the admin page
const allowCode = rateLimiter(6, HOUR), allowCodeTo = rateLimiter(3, HOUR), allowVerify = rateLimiter(30, HOUR), allowMe = rateLimiter(600, HOUR);
const UA = 'evroute (EV trip planner for Thailand)';

const VALHALLA = 'https://valhalla1.openstreetmap.de/route'; // FOSSGIS: volunteers, at most 1 request a second
// Our own Valhalla (routing/ in this repo, a Railway service reached on the private network), e.g.
// http://valhalla.railway.internal:8002. Tried first; FOSSGIS answers when it's down or not set.
const OWN_VALHALLA = String(process.env.VALHALLA_URL || '').replace(/\/+$/, '');
let routingState = OWN_VALHALLA ? { own: null, at: null } : null; // own: up at the last look (admin page)
function checkRouting() {
  if (!OWN_VALHALLA) return;
  fetch(OWN_VALHALLA + '/status', { signal: AbortSignal.timeout(5000) })
    .then((r) => { routingState = { own: r.ok, at: new Date().toISOString(), why: r.ok ? null : 'status ' + r.status }; })
    .catch((err) => { routingState = { own: false, at: new Date().toISOString(), why: err.message.slice(0, 160) }; });
}
const PHOTON = 'https://photon.komoot.io/api/?limit=5&bbox=97.3,5.6,105.7,20.5&q=';
const PHOTON_REVERSE = 'https://photon.komoot.io/reverse?limit=1&';
// Daily forecast for a trip's destination (Open-Meteo, free, no key; up to 16 days ahead).
const WEATHER = 'https://api.open-meteo.com/v1/forecast?timezone=Asia%2FBangkok&forecast_days=16&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&';
const WEATHER_TTL = 30 * 60 * 1000;
const FLOODS_TTL = 2 * 60 * 1000; // roadflood reads its feeds every 2 minutes too
let floodsMemo = {};
// The flood feature can be switched off on the admin page (kept in the settings table) or, whatever
// that says, with FLOODS=off in the environment. Off: Longdo isn't asked and the page gets no points.
const FLOODS_FORCED_OFF = /^(off|0|false|no)$/i.test(process.env.FLOODS || '');
let floodsOn = !FLOODS_FORCED_OFF;
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const OVERPASS_Q = '[out:json][timeout:180];area["ISO3166-1"="TH"][admin_level=2]->.th;nwr["amenity"="charging_station"](area.th);out center tags;';
const OCM_URL = 'https://api.openchargemap.io/v3/poi/?output=json&countrycode=TH&maxresults=5000&compact=true&verbose=false';

const GEO_TTL = 10 * 60 * 1000;
const AREA_TTL = 30 * 24 * 60 * 60 * 1000; // districts don't move
const STATION_TTL = 24 * 60 * 60 * 1000;
const PLACES_TTL = 7 * 24 * 60 * 60 * 1000; // restaurants and shops near stations change slowly
const PLACES_CHUNK = 300; // stations per Overpass request
const RETRY_MS = 30 * 60 * 1000; // after a failed refresh, keep serving what we have and try again later
const MAX_BODY = 64 * 1024;
const MAX_TRIPS_BODY = 512 * 1024;
const MAX_POINTS = 20; // public Valhalla accepts up to 20 locations

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const json = (res, code, obj, headers = {}) =>
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers }).end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));

// ---------- geocode cache ----------
const cache = new Map(); // url -> { at, body, pending }

function cached(url, ttl) {
  const hit = cache.get(url);
  if (hit?.body && Date.now() - hit.at < ttl) return Promise.resolve({ body: hit.body, cache: 'HIT' });
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`upstream ${r.status}`);
      const body = Buffer.from(await r.arrayBuffer());
      cache.set(url, { at: Date.now(), body });
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
      return { body, cache: 'MISS' };
    } catch (err) {
      if (hit?.body) { cache.set(url, { at: hit.at, body: hit.body }); return { body: hit.body, cache: 'STALE' }; }
      cache.delete(url);
      throw err;
    }
  })();
  cache.set(url, { ...hit, pending });
  return pending;
}

// ---------- stations ----------
const sources = {
  curated: { list: [], at: 0, note: '' },
  osm: { list: [], at: 0, note: '' },
  ocm: { list: [], at: 0, note: OCM_KEY ? '' : 'ไม่ได้ตั้ง OCM_KEY' },
};
// Food, coffee, toilets and shops around the stations (lib/amenities.mjs), as [lat, lng, kind, name].
let nearby = { list: [], at: 0, index: placeIndex([]) };
let merged = [];
let stationsBody = null; // merged JSON, rebuilt when a source changes
let refreshing = null;

async function readJSON(rel) {
  return JSON.parse(await readFile(join(ROOT, rel), 'utf8'));
}

// Re-read only when the file changes, so edits show up without a restart.
async function loadCurated() {
  try {
    const { mtimeMs } = await stat(join(ROOT, 'data/stations.json'));
    if (mtimeMs === sources.curated.mtime) return false;
    const d = await readJSON('data/stations.json');
    const list = (Array.isArray(d) ? d : d.stations || []).map(fromCurated).filter(Boolean);
    sources.curated = { list, at: mtimeMs, mtime: mtimeMs, note: '' };
  } catch (err) {
    if (sources.curated.mtime === -1) return false;
    sources.curated = { list: [], at: 0, mtime: -1, note: 'อ่าน data/stations.json ไม่ได้: ' + err.message };
  }
  return true;
}

function osmList(d) {
  return (d.elements || []).map(fromOSM).filter(Boolean);
}

async function loadOSMSnapshot() {
  try {
    const d = await readJSON('data/osm-th.json');
    sources.osm = { list: osmList(d), at: Date.parse(d.osm_base) || 0, note: 'snapshot' };
  } catch (err) {
    console.error('osm snapshot', err.message);
  }
}

async function refreshOSM() {
  for (const ep of OVERPASS) {
    try {
      const r = await fetch(ep, {
        method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(OVERPASS_Q), signal: AbortSignal.timeout(200000),
      });
      if (!r.ok) throw new Error('status ' + r.status);
      const d = await r.json();
      const list = osmList(d);
      if (list.length < 50) throw new Error('only ' + list.length + ' stations'); // a broken answer; keep the old list
      sources.osm = { list, at: Date.parse(d.osm3s?.timestamp_osm_base) || Date.now(), note: 'live', fetched: Date.now() };
      return;
    } catch (err) {
      report('overpass', ep, err.message);
    }
  }
  sources.osm.failed = Date.now();
}

async function loadPlacesSnapshot() {
  try {
    const d = await readJSON('data/places-th.json');
    nearby = { list: d.places, at: Date.parse(d.at) || 0, index: placeIndex(d.places), note: 'snapshot' };
    nearby.fetched = nearby.at; // a recent snapshot spares Overpass a request after every restart
  } catch { /* none yet: names only until the first fetch */ }
}

async function refreshPlaces() {
  const pts = merged.map((st) => ({ lat: st.lat, lng: st.lng }));
  if (!pts.length) return;
  const out = [];
  for (let i = 0; i < pts.length; i += PLACES_CHUNK) {
    const q = overpassQuery(pts.slice(i, i + PLACES_CHUNK));
    let ok = false;
    for (const ep of OVERPASS) {
      try {
        const r = await fetch(ep, {
          method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(250000),
        });
        if (!r.ok) throw new Error('status ' + r.status);
        const d = await r.json();
        for (const el of d.elements || []) { const p = fromOSMPlace(el); if (p) out.push(p); }
        ok = true;
        break;
      } catch (err) {
        report('overpass places', ep, err.message);
      }
    }
    if (!ok) { nearby.failed = Date.now(); return; }
  }
  nearby = { list: out, at: Date.now(), fetched: Date.now(), index: placeIndex(out), note: 'live' };
}

async function refreshOCM() {
  if (!OCM_KEY) return;
  try {
    const r = await fetch(OCM_URL, { headers: { 'User-Agent': UA, 'X-API-Key': OCM_KEY }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error('status ' + r.status);
    const d = await r.json();
    sources.ocm = { list: d.map(fromOCM).filter(Boolean), at: Date.now(), note: 'live', fetched: Date.now() };
  } catch (err) {
    report('ocm', err.message);
    sources.ocm.failed = Date.now();
  }
}

function due(src, ttl = STATION_TTL) {
  const last = Math.max(src.fetched || 0, src.failed ? src.failed - ttl + RETRY_MS : 0);
  return Date.now() - last > ttl;
}

function rebuild() {
  // Operators' own feeds (OCPI) come first, and a party set to replace its network drops the rows
  // other sources have for it (an old list, OpenStreetMap), which may include closed stations.
  const fromFeeds = ocpiStations();
  const replaced = new Set([...ocpiState.parties.values()].filter((p) => p.status === 'connected' && p.network && p.replace && p.locations > 0).map((p) => p.network));
  const keep = (st) => st && !(replaced.has(st.op) && st.src !== 'user');
  const stations = merge(fromFeeds, sources.curated.list.filter(keep), users.list.map(fromUser), sources.ocm.list.filter(keep), sources.osm.list.filter(keep));
  for (const st of stations) {
    const am = amenitiesOf(st, nearby.index);
    if (am) st.am = am; else delete st.am;
  }
  merged = stations;
  const info = Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, { count: s.list.length, at: s.at ? new Date(s.at).toISOString() : null, note: s.note }]));
  info.places = { count: nearby.list.length, at: nearby.at ? new Date(nearby.at).toISOString() : null, note: nearby.note || '' };
  info.user = { count: users.list.filter((s) => !s.hidden).length, at: usersAt ? new Date(usersAt).toISOString() : null, note: users.kind };
  if (ocpiState.parties.size) info.ocpi = { count: fromFeeds.length, at: ocpiLastSync ? new Date(ocpiLastSync).toISOString() : null, note: [...ocpiState.parties.values()].filter((p) => p.status === 'connected').map((p) => p.name).join(', ') };
  // Live status changes by the minute, so it goes out on /api/status, not in this cached list.
  stationsBody = Buffer.from(JSON.stringify({ updated: new Date().toISOString(), sources: info, stations }, (k, v) => (k === 'live' ? undefined : v)));
}

// Remote sources: each republishes as soon as it lands, so a slow Overpass doesn't hold up the others.
function refreshRemote() {
  if (refreshing) return refreshing;
  const jobs = [];
  if (due(sources.osm)) jobs.push(refreshOSM());
  if (OCM_KEY && due(sources.ocm)) jobs.push(refreshOCM());
  refreshing = Promise.all(jobs.map((j) => j.then(rebuild)))
    .then(() => (due(nearby, PLACES_TTL) ? refreshPlaces().then(rebuild) : null)) // around the stations just fetched
    .finally(() => { refreshing = null; });
  return refreshing;
}

// ---------- operators' own data (OCPI 2.2.1, lib/ocpi.mjs) ----------
// Connections live in the Supabase table ocpi_parties (tokens included, never sent to the page);
// stations and live status stay in memory and are pulled again after a restart.
const OCPI_CFG = {
  base: String(process.env.OCPI_BASE_URL || 'https://evroute.info').replace(/\/+$/, ''),
  country: 'TH', partyId: /^[A-Z0-9]{3}$/.test(process.env.OCPI_PARTY_ID || '') ? process.env.OCPI_PARTY_ID : 'EVR',
  name: 'EVROUTE', website: 'https://evroute.info',
};
const OCPI_INCREMENT = 5 * 60 * 1000, OCPI_FULL = 6 * HOUR, OCPI_STALE_MIN = 30;
const OCPI_FIELDS = ['id', 'name', 'network', 'networks', 'replace', 'mode', 'versions_url', 'token_ours', 'token_theirs', 'endpoints', 'roles', 'status', 'last_sync', 'full_sync', 'synced_at', 'last_error', 'locations', 'created_at'];
const ocpiState = {
  cfg: OCPI_CFG, parties: new Map(), locations: new Map(), tariffs: new Map(), fetchFn: fetch,
  save: (p) => (stats ? stats.upsert('ocpi_parties', { ...Object.fromEntries(OCPI_FIELDS.map((k) => [k, p[k] ?? null])), updated_at: new Date().toISOString() }) : Promise.resolve()),
  changed: (p, o) => { if (o && o.full) syncParty(p, true); else ocpiDirty = true; ocpiStatusMemo = null; },
};
let ocpiDirty = false, ocpiLastSync = 0, ocpiStatusMemo = null;

function ocpiStations() {
  const out = [];
  for (const p of ocpiState.parties.values()) {
    if (p.status === 'off') continue;
    const tf = ocpiState.tariffs.get(p.id);
    for (const loc of (ocpiState.locations.get(p.id) || new Map()).values()) {
      const st = ocpi.fromOCPI(loc, p, tf);
      if (st) out.push(st);
    }
  }
  return out;
}

async function loadOcpi() {
  if (!stats) return;
  try {
    const rows = await stats.select('ocpi_parties', 'select=*&order=created_at.asc&limit=200');
    for (const r of rows) ocpiState.parties.set(r.id, r);
    for (const p of ocpiState.parties.values()) if (p.status === 'connected') syncParty(p, true);
  } catch (err) {
    report('ocpi', err.message); // no ocpi_parties table yet: run db/schema.sql again
  }
}

const ocpiSyncing = new Set();
async function syncParty(p, full) {
  if (ocpiSyncing.has(p.id) || p.status !== 'connected') return;
  if (!p.endpoints || !p.endpoints.locations) { p.last_error = 'ผู้ให้บริการไม่มี endpoint locations ให้ดึงข้อมูล (รอให้เขาส่งข้อมูลมาเอง)'; return; }
  ocpiSyncing.add(p.id);
  const started = new Date().toISOString();
  try {
    const list = await ocpi.pull(ocpiState.fetchFn, p.endpoints.locations, p.token_theirs, { dateFrom: full ? null : p.synced_at });
    const locs = full ? new Map() : (ocpiState.locations.get(p.id) || new Map());
    for (const loc of list) if (loc && loc.id) locs.set(ocpi.locKey(loc.country_code, loc.party_id, loc.id), loc);
    ocpiState.locations.set(p.id, locs);
    if (p.endpoints.tariffs && full) {
      const tf = await ocpi.pull(ocpiState.fetchFn, p.endpoints.tariffs, p.token_theirs).catch((err) => { report('ocpi tariffs', p.id, err.message); return null; });
      if (tf) ocpiState.tariffs.set(p.id, new Map(tf.filter((t) => t && t.id).map((t) => [String(t.id), t])));
    }
    p.synced_at = started;
    p.last_sync = new Date().toISOString();
    if (full) p.full_sync = p.last_sync;
    p.locations = locs.size;
    p.last_error = null;
    ocpiLastSync = Date.now();
    if (full || list.length) { ocpiStatusMemo = null; rebuild(); }
  } catch (err) {
    p.last_error = String(err.message).slice(0, 300);
    report('ocpi sync', p.id, err.message);
  } finally {
    ocpiSyncing.delete(p.id);
    ocpiState.save(p).catch((err) => report('ocpi save', err.message));
  }
}

function ocpiTick() {
  for (const p of ocpiState.parties.values()) {
    if (p.status !== 'connected') continue;
    const full = !p.full_sync || Date.now() - Date.parse(p.full_sync) > OCPI_FULL;
    if (full || !p.last_sync || Date.now() - Date.parse(p.last_sync) > OCPI_INCREMENT) syncParty(p, full);
  }
  if (ocpiDirty) { ocpiDirty = false; rebuild(); }
}

// Chargers free right now, for the page: { stations: { id: [free, total, broken, minutes ago] } }.
// A station whose operator hasn't updated it for OCPI_STALE_MIN minutes is left out (no data).
function ocpiStatus() {
  if (ocpiStatusMemo && Date.now() - ocpiStatusMemo.at < 30 * 1000) return ocpiStatusMemo.body;
  const out = {};
  for (const st of ocpiStations()) {
    if (!st.live || !st.live.at) continue;
    const ago = Math.max(0, Math.round((Date.now() - st.live.at) / 60000));
    if (ago > OCPI_STALE_MIN) continue;
    out[st.id] = [st.live.free, st.live.total, st.live.broken, ago];
  }
  ocpiStatusMemo = { at: Date.now(), body: JSON.stringify({ at: new Date().toISOString(), stations: out }) };
  return ocpiStatusMemo.body;
}

async function ocpiRequest(req, res, url) {
  if (!stats) { json(res, 404, ocpi.envelope(undefined, 3001, 'OCPI is not set up on this server')); return; }
  let body = null;
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    try { body = JSON.parse(await readBody(req, 2 * 1024 * 1024) || 'null'); } catch { json(res, 400, ocpi.envelope(undefined, 2001, 'Body is not JSON')); return; }
  }
  const echo = {};
  for (const h of ['x-request-id', 'x-correlation-id']) if (/^[\w.:-]{1,80}$/.test(String(req.headers[h] || ''))) echo[h.replace(/(^|-)x/, '$1X').replace(/-(\w)/g, (m, c) => '-' + c.toUpperCase())] = req.headers[h];
  try {
    const r = await ocpi.handle(ocpiState, req.method, url.pathname, req.headers, body);
    if (!r) { res.writeHead(404).end(); return; }
    json(res, r.status, r.body, { 'Cache-Control': 'no-store', ...echo });
  } catch (err) {
    report('ocpi', err.message);
    json(res, 500, ocpi.envelope(undefined, 3000, 'Server error'), echo);
  }
}

// For the admin page: everything but the tokens we use, and our own token only while an
// operator still has to register with it.
function ocpiPublic(p) {
  const out = Object.fromEntries(OCPI_FIELDS.filter((k) => !['token_ours', 'token_theirs', 'endpoints'].includes(k)).map((k) => [k, p[k] ?? null]));
  out.endpoints = p.endpoints ? Object.keys(p.endpoints) : [];
  out.live = ocpiStations().filter((st) => st.id.startsWith('ocpi:' + p.id + ':') && st.live).length;
  if (p.status === 'waiting' && p.mode === 'they') out.invite = { versions_url: OCPI_CFG.base + '/ocpi/versions', token: p.token_ours };
  return out;
}

async function ocpiAdmin(req, res, url) {
  if (req.method === 'GET') { json(res, 200, { parties: [...ocpiState.parties.values()].map(ocpiPublic), ours: { versions_url: OCPI_CFG.base + '/ocpi/versions', country_code: OCPI_CFG.country, party_id: OCPI_CFG.partyId } }, { 'Cache-Control': 'no-store' }); return; }
  if (req.method === 'DELETE') {
    const p = ocpiState.parties.get(url.searchParams.get('id') || '');
    if (!p) { json(res, 404, { error: 'ไม่พบ' }); return; }
    await stats.remove('ocpi_parties', 'id=eq.' + encodeURIComponent(p.id));
    ocpiState.parties.delete(p.id); ocpiState.locations.delete(p.id); ocpiState.tariffs.delete(p.id);
    rebuild();
    json(res, 200, { ok: true });
    return;
  }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const b = (await bodyJSON(req)) || {};
  const id = String(b.id || '').toLowerCase();
  const network = typeof b.network === 'string' ? b.network.trim().slice(0, 40) : '';
  const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
  if (b.action === 'invite' || b.action === 'connect') {
    if (!/^[a-z0-9][a-z0-9-]{1,19}$/.test(id)) { json(res, 400, { error: 'รหัสใช้ a-z 0-9 และ - ยาว 2–20 ตัว เช่น pea-volta' }); return; }
    if (ocpiState.parties.has(id)) { json(res, 400, { error: 'มีรหัสนี้แล้ว' }); return; }
    if (!name) { json(res, 400, { error: 'ใส่ชื่อผู้ให้บริการ' }); return; }
    const p = { id, name, network, replace: b.replace === true, mode: b.action === 'invite' ? 'they' : 'we', status: 'waiting', created_at: new Date().toISOString(), locations: 0 };
    if (b.action === 'invite') {
      p.token_ours = ocpi.newToken();
    } else {
      const versionsUrl = String(b.versions_url || '').trim(), tokenA = String(b.token || '').trim();
      if (!/^https:\/\/\S+$/.test(versionsUrl) || !tokenA) { json(res, 400, { error: 'ใส่ versions URL (https://…) และ token ที่ผู้ให้บริการให้มา' }); return; }
      try {
        const r = await ocpi.register(ocpiState.fetchFn, OCPI_CFG, { versionsUrl, tokenA });
        Object.assign(p, { token_ours: r.tokenOurs, token_theirs: r.tokenTheirs, versions_url: r.versionsUrl, endpoints: r.endpoints, roles: r.roles, status: 'connected' });
      } catch (err) {
        json(res, 400, { error: 'เชื่อมต่อไม่สำเร็จ: ' + String(err.message).slice(0, 300) });
        return;
      }
    }
    ocpiState.parties.set(id, p);
    try { await ocpiState.save(p); } catch (err) { ocpiState.parties.delete(id); json(res, 502, { error: 'บันทึกไม่ได้ (ต้องรัน db/schema.sql ใหม่เพื่อสร้างตาราง ocpi_parties): ' + err.message }); return; }
    if (p.status === 'connected') syncParty(p, true);
    json(res, 200, { ok: true, party: ocpiPublic(p) });
    return;
  }
  const p = ocpiState.parties.get(id);
  if (!p) { json(res, 404, { error: 'ไม่พบ' }); return; }
  if (b.action === 'sync') { await syncParty(p, true); json(res, 200, { ok: true, party: ocpiPublic(p) }); return; }
  if (b.action === 'update') {
    if (name) p.name = name;
    p.network = network; p.replace = b.replace === true;
    if (b.status === 'off' || (b.status === 'connected' && p.token_theirs)) p.status = b.status;
    await ocpiState.save(p);
    rebuild();
    json(res, 200, { ok: true, party: ocpiPublic(p) });
    return;
  }
  json(res, 400, { error: 'bad action' });
}

// ---------- user-added stations ----------
const users = userStations(GITHUB_TOKEN && GITHUB_REPO
  ? githubStore({ token: GITHUB_TOKEN, repo: GITHUB_REPO, branch: process.env.GITHUB_DATA_BRANCH || 'user-data' })
  : localStore(join(ROOT, 'data', 'user-stations.json')));
const USERS_TTL = 10 * 60 * 1000; // re-read so stations hidden on GitHub drop out
const allowAdd = rateLimiter(10, 60 * 60 * 1000);
let usersAt = 0;

async function reloadUsers() {
  usersAt = Date.now();
  try {
    await users.load();
    if (stationsBody) rebuild();
  } catch (err) {
    report('user stations', err.message);
  }
}

async function addStation(req, res) {
  if (!allowAdd(clientIp(req))) { json(res, 429, { error: 'เพิ่มสถานีบ่อยเกินไป ลองใหม่ในอีกสักครู่' }); return; }
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'ข้อมูลไม่ถูกต้อง' }); return; }
  const v = validate(body);
  if (v.error) { json(res, 400, { error: v.error }); return; }
  try {
    const rec = await users.add(v.station);
    rebuild();
    console.log(new Date().toISOString(), 'station added', rec.id, rec.name);
    json(res, 201, { station: fromUser(rec) });
  } catch (err) {
    report('add station', err.message);
    json(res, 502, { error: 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง' });
  }
}

// ---------- Google gap filling ----------
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

async function googleStations(req, res) {
  if (!places) { json(res, 404, { error: 'google disabled' }); return; }
  if (!allowGoogle(clientIp(req))) { json(res, 429, { error: 'too many requests' }); return; }
  let q;
  try { q = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'bad request' }); return; }
  const points = (Array.isArray(q.points) ? q.points : []).slice(0, 6)
    .filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && p.lat > 5 && p.lat < 21 && p.lng > 97 && p.lng < 106);
  const radius = Math.min(30000, Math.max(5000, Number(q.radius) || 25000));
  const brand = Object.hasOwn(BRANDS, q.brand) ? q.brand : null;
  if (!points.length) { json(res, 400, { error: 'no points' }); return; }
  try {
    const r = await places.search(points, radius, brand);
    for (const st of r.stations) { const am = amenitiesOf(st, nearby.index); if (am) st.am = am; }
    console.log(new Date().toISOString(), 'google places', brand || 'nearby', r.calls, 'calls,', r.stations.length, 'stations,', r.remaining, 'left today');
    json(res, 200, r, { 'Cache-Control': 'no-store' });
  } catch (err) {
    report('google places', err.message);
    json(res, 502, { error: 'google unavailable' });
  }
}

// ---------- what broke ----------
// Server errors go to the log and, when statistics are on, to the errors table for the admin page;
// the same one at most once every 10 minutes so a source that is down doesn't fill the table.
const reported = new Map();
function report(where, ...parts) {
  const msg = parts.map((p) => (p instanceof Error ? p.message : String(p))).join(' ').slice(0, 300);
  console.error(new Date().toISOString(), where, msg);
  if (!stats) return;
  const key = where + '|' + msg, last = reported.get(key) || 0;
  if (Date.now() - last < 10 * 60 * 1000) return;
  reported.set(key, Date.now());
  if (reported.size > 500) reported.delete(reported.keys().next().value);
  stats.insert('errors', { src: 'server', msg, at: where }).catch((err) => console.error(new Date().toISOString(), 'stats', err.message));
}

// ---------- usage statistics ----------
// Answers at once and writes in the background: the page sends these with sendBeacon and never waits.
async function logStat(req, res) {
  if (!stats) { res.writeHead(204).end(); return; }
  if (!allowLog(clientIp(req))) { res.writeHead(429).end(); return; }
  let rec;
  try { rec = record(JSON.parse(await readBody(req))); } catch { rec = null; }
  if (!rec) { res.writeHead(400).end(); return; }
  // A signed-in driver's charging report joins their own history.
  if (rec[0] === 'charges' && accounts) {
    const user = await bearerUser(req).catch(() => null);
    if (user) rec[1].user_id = user.id;
  }
  res.writeHead(204).end();
  stats.insert(rec[0], rec[1])
    .then(() => { if (rec[0] === 'charges') reloadReports(); })
    .catch((err) => console.error(new Date().toISOString(), 'stats', err.message));
}

// A message from the app's contact form.
async function feedback(req, res) {
  if (!stats) { json(res, 503, { error: 'ส่งข้อความไม่ได้ในตอนนี้', contact: CONTACT_EMAIL || null }); return; }
  if (!allowFeedback(clientIp(req))) { json(res, 429, { error: 'ส่งบ่อยเกินไป รอสักครู่แล้วลองใหม่' }); return; }
  const row = cleanFeedback(await bodyJSON(req));
  if (!row) { json(res, 400, { error: 'เขียนข้อความก่อนส่ง' }); return; }
  const user = accounts ? await bearerUser(req).catch(() => null) : null;
  if (user) { row.user_id = user.id; row.email = row.email || user.email; }
  try {
    await stats.insert('feedback', row);
    json(res, 201, { ok: true });
  } catch (err) {
    report('feedback', err.message);
    json(res, 502, { error: 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง', contact: CONTACT_EMAIL || null });
  }
}

// ---------- car models added on the admin page ----------
// Served as /api/cars.js, loaded right after assets/js/cars.js (lib/cars.mjs).
const CARS_TTL = 10 * 60 * 1000;
let carRows = [], carsJs = carsScript([]), carsAt = 0, carsVer = '0';
async function reloadCars() {
  carsAt = Date.now();
  if (!stats) return;
  try {
    carRows = await stats.select('cars', 'select=id,brand,model,kwh,use,dc,ac,plugs,hidden,note,updated_at&order=brand.asc,model.asc&limit=1000');
    carsJs = carsScript(carRows);
    carsVer = createHash('sha1').update(carsJs).digest('hex').slice(0, 10);
  } catch (err) {
    report('cars', err.message);
  }
}

// ---------- places to see on the way, added on the admin page ----------
// data/trip-places.json plus the trip_places table (lib/places.mjs), served as /api/trip-places.
const TRIP_PLACES_TTL = 10 * 60 * 1000;
let bundledPlaces = [], placeRows = [], tripPlacesBody = '{"places":[]}', tripPlacesAt = 0;
async function reloadTripPlaces() {
  tripPlacesAt = Date.now();
  try {
    if (!bundledPlaces.length) bundledPlaces = (await readJSON('data/trip-places.json')).places || [];
    if (stats) placeRows = await stats.select('trip_places', 'select=*&order=updated_at.desc&limit=2000');
  } catch (err) {
    report('trip places', err.message); // no trip_places table yet (db/schema.sql not re-run): the bundled list only
  }
  tripPlacesBody = JSON.stringify({ places: mergePlaces(bundledPlaces, placeRows) });
}

// ---------- monthly sweep for PTT EV Station PluZ (lib/sweep.mjs) ----------
// Needs Google Places (the key) and Supabase (so a restart neither loses the result nor pays for a
// new sweep). Runs again after 27 days, before the 30 days Google lets us keep positions run out;
// a sweep stopped by a restart carries on where it was.
const SWEEP_EVERY = 27 * 24 * HOUR, SWEEP_KEEP = 30 * 24 * HOUR;
const SWEEP_MAX = Number(process.env.SWEEP_MAX_CALLS) || 3000; // calls per sweep, a safety cap
let swept = { count: 0, body: '{"stations":[]}' }, sweeping = null, lastSweep = null;

const sweepStore = {
  async current() { return (await stats.select('sweeps', 'select=*&status=eq.running&order=started_at.desc&limit=1'))[0] || null; },
  async start(cells, from = 0) { await stats.insert('sweeps', { cells, status: 'running', cursor: from, calls: 0, found: 0 }); return this.current(); },
  async progress(id, p) { await stats.update('sweeps', 'id=eq.' + id, { ...p, updated_at: new Date().toISOString() }); },
  async finish(id, p) {
    const now = new Date().toISOString();
    await stats.update('sweeps', 'id=eq.' + id, { ...p, updated_at: now, finished_at: now });
    return { id, ...p, finished_at: now };
  },
  async save(rows) {
    if (rows.length) await stats.upsert('swept_places', rows.map((r) => ({ ...r, fetched_at: new Date().toISOString() })));
  },
};

async function loadSwept() {
  if (!stats || !places) return;
  try {
    await stats.remove('swept_places', 'fetched_at=lt.' + new Date(Date.now() - SWEEP_KEEP).toISOString());
    const rows = await stats.select('swept_places', 'select=place_id,lat,lng,op&order=place_id.asc&limit=20000');
    const stations = rows.map((r) => guessPlugs({
      id: 'g:' + r.place_id, name: r.op || 'สถานีชาร์จ EV', op: r.op || '', lat: Number(r.lat), lng: Number(r.lng),
      plugs: [], guess: true, src: 'google', addr: '', hours: '', url: 'https://www.google.com/maps/place/?q=place_id:' + encodeURIComponent(r.place_id),
    }));
    for (const st of stations) { const am = amenitiesOf(st, nearby.index); if (am) st.am = am; }
    swept = { count: stations.length, pluz: stations.filter((x) => x.op === 'PTT EV Station PluZ').length, body: JSON.stringify({ stations }) };
  } catch (err) {
    report('sweep load', err.message);
  }
}

// A sweep done in the last few days with fewer passes (before a new pass existed) goes on with
// the new passes alone instead of asking Google the same again.
function runSweep() {
  if (sweeping) return sweeping;
  const l = lastSweep, all = PASSES.length * cells().length;
  const from = l && l.status === 'done' && l.cells < all && Date.now() - Date.parse(l.finished_at) < 3 * 24 * HOUR ? l.cells : 0;
  sweeping = sweep({ ask: places.sweepAsk, store: sweepStore, cap: SWEEP_MAX, networkOf, from, log: (m) => console.log(new Date().toISOString(), 'sweep', m) })
    .then((r) => { lastSweep = r; console.log(new Date().toISOString(), 'sweep', r.status, r.calls, 'calls', r.found, 'places'); return loadSwept(); })
    .catch((err) => report('sweep', err.message)) // stays "running": the next check carries on
    .finally(() => { sweeping = null; });
  return sweeping;
}

async function checkSweep() {
  if (!stats || !places || sweeping) return;
  try {
    lastSweep = (await stats.select('sweeps', 'select=*&order=started_at.desc&limit=1'))[0] || null;
    const l = lastSweep;
    if (!l || l.status === 'running' || Date.now() - Date.parse(l.finished_at || l.updated_at) > SWEEP_EVERY) runSweep();
  } catch (err) {
    report('sweep check', err.message);
  }
}

// ---------- admin ----------
// admin.html: who uses the app, what broke, what users wrote. Signed-in admins only.
let adminCache = null;
// Flood points from both feeds through the shared cache (a feed that is down leaves the other's
// points), as the JSON the page gets; null when both are down.
async function floodsNow() {
  const [ev, bkk] = await Promise.all([
    cached(LONGDO, FLOODS_TTL).catch((err) => { report('/api/floods longdo', err.message); return null; }),
    cached(BKK_SENSORS, FLOODS_TTL).catch(() => null),
  ]);
  if (!ev && !bkk) return null;
  if (floodsMemo.ev !== ev?.body || floodsMemo.bkk !== bkk?.body || Date.now() - floodsMemo.at > FLOODS_TTL) {
    const parse = (r) => { try { return r && JSON.parse(r.body); } catch { return null; } };
    const floods = floodList(parse(ev), parse(bkk));
    floodsMemo = {
      ev: ev?.body, bkk: bkk?.body, at: Date.now(), count: floods.length, block: floods.filter((f) => f.block).length,
      body: JSON.stringify({ at: new Date().toISOString(), floods, partial: !ev || !bkk }),
    };
  }
  return floodsMemo.body;
}

async function loadSettings() {
  if (!stats || FLOODS_FORCED_OFF) return;
  try {
    const row = (await stats.select('settings', 'select=value&key=eq.floods&limit=1'))[0];
    if (row && row.value && typeof row.value.on === 'boolean') floodsOn = row.value.on;
  } catch (err) {
    report('settings', err.message); // no settings table yet (db/schema.sql not re-run): stays on
  }
}

async function admin(req, res, url) {
  if (!stats || !accounts) { json(res, 404, { error: 'ยังไม่ได้ตั้งค่า Supabase' }); return; }
  if (!allowMe(clientIp(req))) { res.writeHead(429).end(); return; }
  const user = await bearerUser(req).catch(() => null);
  if (!user) { json(res, 401, { error: 'เข้าสู่ระบบก่อน' }); return; }
  if (!ADMINS.includes(String(user.email).toLowerCase())) { json(res, 403, { error: 'อีเมลนี้ไม่ใช่ผู้ดูแล (ตั้ง ADMIN_EMAILS ใน Railway → Variables)' }); return; }
  try {
    if (url.pathname === '/api/admin/feedback' && req.method === 'POST') {
      const b = await bodyJSON(req);
      const id = Number(b?.id), status = b?.status === 'done' ? 'done' : 'new';
      if (!Number.isInteger(id)) { json(res, 400, { error: 'bad id' }); return; }
      await stats.update('feedback', 'id=eq.' + id, { status });
      adminCache = null;
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/admin/cars') {
      if (req.method === 'GET') { await reloadCars(); json(res, 200, { cars: carRows }, { 'Cache-Control': 'no-store' }); return; }
      if (req.method === 'POST') {
        const row = cleanCar(await bodyJSON(req));
        if (row.error) { json(res, 400, row); return; }
        await stats.upsert('cars', { ...row, updated_at: new Date().toISOString() });
      } else if (req.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        if (!/^[a-z0-9-]{2,40}$/.test(id)) { json(res, 400, { error: 'bad id' }); return; }
        await stats.remove('cars', 'id=eq.' + encodeURIComponent(id));
      } else { res.writeHead(405).end(); return; }
      await reloadCars();
      json(res, 200, { ok: true, cars: carRows });
      return;
    }
    if (url.pathname === '/api/admin/floods' && req.method === 'POST') {
      if (FLOODS_FORCED_OFF) { json(res, 400, { error: 'ปิดไว้ด้วย FLOODS=off ใน Railway → Variables ต้องลบค่านั้นก่อน' }); return; }
      const on = (await bodyJSON(req))?.on === true;
      try {
        await stats.upsert('settings', { key: 'floods', value: { on }, updated_at: new Date().toISOString() });
      } catch (err) {
        json(res, 502, { error: 'บันทึกไม่ได้ (ต้องรัน db/schema.sql ใหม่เพื่อสร้างตาราง settings): ' + err.message });
        return;
      }
      floodsOn = on;
      adminCache = null;
      json(res, 200, { ok: true, on });
      return;
    }
    if (url.pathname === '/api/admin/places/locate' && req.method === 'POST') {
      // A pasted Google Maps link or "lat, lng" -> coordinates (short links are followed first).
      const t = String((await bodyJSON(req))?.text || '').slice(0, 2000);
      const found = parseLatLng(t) || parseLatLng(await followShort(t.match(/https:\/\/\S+/)?.[0] || '').catch(() => ''));
      if (!found) { json(res, 400, { error: 'หาพิกัดในลิงก์นี้ไม่เจอ ลองเปิดลิงก์ใน Google Maps บนคอม แล้วคัดลอกลิงก์จากแถบที่อยู่ หรือคลิกขวาที่หมุดแล้วคัดลอกพิกัด' }); return; }
      json(res, 200, found);
      return;
    }
    if (url.pathname === '/api/admin/places') {
      if (req.method === 'GET') { await reloadTripPlaces(); json(res, 200, { places: placeRows }, { 'Cache-Control': 'no-store' }); return; }
      if (req.method === 'POST') {
        const row = cleanPlace(await bodyJSON(req));
        if (row.error) { json(res, 400, row); return; }
        await stats.upsert('trip_places', { ...row, updated_at: new Date().toISOString() });
      } else if (req.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) { json(res, 400, { error: 'bad id' }); return; }
        await stats.remove('trip_places', 'id=eq.' + encodeURIComponent(id));
      } else { res.writeHead(405).end(); return; }
      await reloadTripPlaces();
      json(res, 200, { ok: true, places: placeRows });
      return;
    }
    if (url.pathname === '/api/admin/ocpi') { await ocpiAdmin(req, res, url); adminCache = null; return; }
    if (url.pathname === '/api/admin/sweep' && req.method === 'POST') {
      if (!places) { json(res, 400, { error: 'ยังไม่ได้เปิด Google Places' }); return; }
      if (!sweeping) lastSweep = (await stats.select('sweeps', 'select=*&order=started_at.desc&limit=1'))[0] || null;
      runSweep();
      adminCache = null;
      json(res, 202, { ok: true, running: true });
      return;
    }
    if (url.pathname !== '/api/admin/summary') { res.writeHead(404).end(); return; }
    if (!adminCache || Date.now() - adminCache.at > 60 * 1000) {
      const since = (d) => new Date(Date.now() - d * 864e5).toISOString();
      const m = since(31);
      const [opens, plans, events, errors, fb, problems, charges, users] = await Promise.all([
        stats.select('events', 'select=created_at,dev,lang&kind=eq.open&created_at=gte.' + m + '&order=id.asc&limit=100000'),
        stats.select('plans', 'select=created_at,brand,model,ok&created_at=gte.' + m + '&order=id.asc&limit=100000'),
        stats.select('events', 'select=created_at,kind,op,ref,dev,station_id&kind=neq.open&created_at=gte.' + m + '&order=id.asc&limit=100000'),
        stats.select('errors', 'select=created_at,src,msg,at,page,ua,dev&created_at=gte.' + since(14) + '&order=id.desc&limit=2000'),
        stats.select('feedback', 'select=id,created_at,kind,message,email,page,lang,car_id,ua,status&order=created_at.desc&limit=200'),
        stats.select('charges', 'select=created_at,station_name,op,problem,note&ok=is.false&created_at=gte.' + since(14) + '&order=created_at.desc&limit=50'),
        stats.select('charges', 'select=ok&created_at=gte.' + m + '&order=id.asc&limit=100000'),
        accounts.listUsers(),
      ]);
      const out = adminSummary({ opens, plans, events, errors, feedback: fb, problems, charges, users });
      if (places && !sweeping) lastSweep = (await stats.select('sweeps', 'select=*&order=started_at.desc&limit=1').catch(() => []))[0] || lastSweep;
      out.health = {
        sweep: places ? { running: !!sweeping, last: lastSweep, places: swept.count, pluz: swept.pluz || 0, cap: SWEEP_MAX, everyDays: 27 } : null,
        up: Math.round((Date.now() - STARTED) / 60000), commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || null,
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
        google: places ? { used: places.counter.used, left: places.counter.remaining } : null,
        stations: stationsBody ? JSON.parse(stationsBody).sources : null,
        reportsAt: reportsAt ? new Date(reportsAt).toISOString() : null,
      };
      adminCache = { at: Date.now(), body: JSON.stringify(out) };
    }
    // The switch and today's points, fresh on every load (the rest is cached for a minute).
    const out = JSON.parse(adminCache.body);
    if (floodsOn) await floodsNow().catch(() => null);
    out.health.floods = { on: floodsOn, forcedOff: FLOODS_FORCED_OFF, count: floodsOn ? floodsMemo.count ?? null : null, block: floodsOn ? floodsMemo.block ?? null : null };
    out.live = live.count();
    out.health.photos = photosState;
    out.health.routing = routingState; // null: FOSSGIS only
    json(res, 200, out, { 'Cache-Control': 'no-store' });
  } catch (err) {
    report('admin', err.message);
    json(res, 502, { error: 'อ่านข้อมูลจาก Supabase ไม่ได้: ' + err.message });
  }
}

// Drivers' charging reports from the last 90 days, summed up per station for the page.
const REPORTS_TTL = 10 * 60 * 1000;
let reportsBody = '{"reports":{}}', reportsAt = 0;
async function reloadReports() {
  reportsAt = Date.now();
  if (!stats) return;
  try {
    const since = new Date(Date.now() - 90 * 864e5).toISOString();
    const rows = await stats.select('charges', 'select=station_id,ok,plug,max_kw,problem,created_at&created_at=gte.' + since + '&order=id.desc&limit=5000');
    reportsBody = JSON.stringify({ reports: summarize(rows) });
  } catch (err) {
    report('reports', err.message);
  }
}

// ---------- accounts ----------
async function bodyJSON(req, max) {
  try { return JSON.parse(await readBody(req, max)); } catch { return null; }
}

function bearerUser(req, opts) {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? accounts.user(h.slice(7), opts) : Promise.resolve(null);
}

const say = (err) => report('account', err.message);

async function sendCode(req, res) {
  const email = cleanEmail((await bodyJSON(req))?.email);
  if (!email) { json(res, 400, { error: 'อีเมลไม่ถูกต้อง' }); return; }
  if (!allowCode(clientIp(req)) || !allowCodeTo(email)) { json(res, 429, { error: 'ขอรหัสบ่อยเกินไป รอสักครู่แล้วลองใหม่' }); return; }
  try {
    await accounts.sendCode(email, publicOrigin(req) + '/'); // the link comes back to the site the code was asked from
    json(res, 200, pending.open(email), { 'Cache-Control': 'no-store' }); // { id, pair } for signing in from the email's link elsewhere

  } catch (err) {
    say(err);
    json(res, err.status === 429 ? 429 : 502, { error: err.status === 429 ? 'ขอรหัสบ่อยเกินไป รอสักครู่แล้วลองใหม่' : 'ส่งอีเมลไม่สำเร็จ ลองใหม่อีกครั้ง' });
  }
}

async function verifyCode(req, res) {
  if (!allowVerify(clientIp(req))) { json(res, 429, { error: 'ลองหลายครั้งเกินไป รอสักครู่' }); return; }
  const b = await bodyJSON(req), email = cleanEmail(b?.email), code = cleanCode(b?.code);
  if (!email || !code) { json(res, 400, { error: 'รหัสไม่ถูกต้อง' }); return; }
  try {
    json(res, 200, await accounts.verify(email, code), { 'Cache-Control': 'no-store' });
  } catch (err) {
    if (err.status >= 400 && err.status < 500) { json(res, 400, { error: 'รหัสไม่ถูกต้องหรือหมดอายุ ขอรหัสใหม่ได้' }); return; }
    say(err);
    json(res, 502, { error: 'ตรวจรหัสไม่สำเร็จ ลองใหม่อีกครั้ง' });
  }
}

async function refreshSession(req, res) {
  const t = (await bodyJSON(req))?.refresh_token;
  if (typeof t !== 'string' || !t || t.length > 2000) { res.writeHead(401).end(); return; }
  try {
    json(res, 200, await accounts.refresh(t), { 'Cache-Control': 'no-store' });
  } catch (err) {
    if (!(err.status >= 400 && err.status < 500)) say(err);
    res.writeHead(err.status >= 400 && err.status < 500 ? 401 : 502).end();
  }
}

// The asking browser waits here; once another device approves, it gets its own session.
async function pollHandoff(req, res, url) {
  if (!allowPoll(clientIp(req))) { res.writeHead(429).end(); return; }
  const id = url.searchParams.get('id'), h = pending.get(id);
  if (!h) { json(res, 404, { state: 'gone' }, { 'Cache-Control': 'no-store' }); return; }
  if (!h.ok) { json(res, 200, { state: 'wait' }, { 'Cache-Control': 'no-store' }); return; }
  pending.done(id);
  try {
    json(res, 200, { state: 'ok', session: await accounts.sessionFor(h.email) }, { 'Cache-Control': 'no-store' });
  } catch (err) {
    say(err);
    json(res, 502, { state: 'error' });
  }
}

// The signed-in device: which requests wait for this email, and approving or refusing one.
async function handoffApproval(req, res, url) {
  if (!allowMe(clientIp(req))) { res.writeHead(429).end(); return; }
  let user;
  try { user = await bearerUser(req); } catch (err) { say(err); res.writeHead(502).end(); return; }
  if (!user?.email) { res.writeHead(401).end(); return; }
  if (req.method === 'GET') { json(res, 200, { waiting: pending.waiting(user.email) }, { 'Cache-Control': 'no-store' }); return; }
  const b = await bodyJSON(req);
  if (b?.approve) json(res, pending.approve(b.id, user.email) ? 200 : 404, {});
  else { pending.deny(b?.id, user.email); json(res, 200, {}); }
}

// GET: the user's trips, charging history and settings. PUT trips: replace the saved list. PUT prefs:
// the settings that follow the user. DELETE: the account.
async function me(req, res, url) {
  if (!allowMe(clientIp(req))) { res.writeHead(429).end(); return; }
  let user;
  // The account's settings as they are now: another device may have just changed them.
  const fresh = url.pathname === '/api/me/prefs' || (req.method === 'GET' && url.pathname === '/api/me');
  try { user = await bearerUser(req, { fresh }); } catch (err) { say(err); res.writeHead(502).end(); return; }
  if (!user) { json(res, 401, { error: 'เข้าสู่ระบบใหม่อีกครั้ง' }); return; }
  const uid = encodeURIComponent(user.id);
  try {
    if (req.method === 'GET' && url.pathname === '/api/me') {
      const [trips, charges] = await Promise.all([
        stats.select('trips', 'select=data&user_id=eq.' + uid + '&order=updated_at.desc&limit=50'),
        stats.select('charges', 'select=created_at,station_id,station_name,op,ok,problem,plug,soc_from,soc_to,kwh,baht,minutes,max_kw,odometer,car_id,battery_kwh&user_id=eq.' + uid + '&order=created_at.desc&limit=200'),
      ]);
      json(res, 200, { user: { id: user.id, email: user.email }, prefs: user.prefs || null, trips: trips.map((t) => t.data), charges, use: realUse(charges) }, { 'Cache-Control': 'no-store' });
    } else if (req.method === 'GET' && url.pathname === '/api/me/prefs') {
      // A tab left open asks every minute whether another device changed the settings.
      json(res, 200, { prefs: user.prefs || null }, { 'Cache-Control': 'no-store' });
    } else if (url.pathname === '/api/me/photo') {
      // The user's own car photo (lib/photos.mjs): PUT {key, data: a JPEG data URL}, GET/DELETE ?key=.
      if (req.method === 'PUT') {
        const b = await bodyJSON(req, 2200 * 1024), key = cleanPhotoKey(b?.key), buf = jpegFromDataUrl(b?.data);
        if (!key || !buf) { report('photos', 'rejected: ' + (key ? 'not a JPEG or too big, ' + String(b?.data || '').length + ' chars' : 'bad key')); json(res, 400, { error: 'รูปไม่ถูกต้องหรือใหญ่เกินไป' }); return; }
        await photos.put(user.id, key, buf);
        if (!photosState?.ok) photosState = { ok: true, at: new Date().toISOString() };
        json(res, 200, { at: (await photos.when(user.id, [key]))[key] || null }, { 'Cache-Control': 'no-store' }); // as /api/me/photos will say
      } else if (req.method === 'GET' || req.method === 'DELETE') {
        const key = cleanPhotoKey(url.searchParams.get('key'));
        if (!key) { res.writeHead(400).end(); return; }
        if (req.method === 'DELETE') { await photos.remove(user.id, [key]); json(res, 200, { ok: true }, { 'Cache-Control': 'no-store' }); return; }
        const buf = await photos.get(user.id, key);
        if (!buf) { json(res, 404, { error: 'ไม่มีรูป' }); return; }
        json(res, 200, { data: 'data:image/jpeg;base64,' + buf.toString('base64') }, { 'Cache-Control': 'no-store' });
      } else res.writeHead(405).end();
    } else if (req.method === 'GET' && url.pathname === '/api/me/photos') {
      // Which of these cars have a photo with the account, and when each was put there (?keys=a,b).
      const keys = String(url.searchParams.get('keys') || '').split(',').map(cleanPhotoKey).filter(Boolean).slice(0, 5);
      json(res, 200, { photos: keys.length ? await photos.when(user.id, keys) : {} }, { 'Cache-Control': 'no-store' });
    } else if (req.method === 'PUT' && url.pathname === '/api/me/prefs') {
      const body = await bodyJSON(req), incoming = cleanPrefs(body?.prefs);
      if (!incoming) { res.writeHead(400).end(); return; }
      // keys: what this device changed, merged onto the account's (a page from before sends them all).
      const keys = Array.isArray(body.keys) ? body.keys.filter((k) => PREF_FIELDS.includes(k)) : null;
      const at = new Date().toISOString();
      const prefs = keys ? mergePrefs(user.prefs, incoming, keys, at) : { ...incoming, at };
      // before: the account's version this came onto, so the page knows if another device changed it.
      json(res, 200, { prefs: await accounts.savePrefs(String(req.headers.authorization || '').slice(7), prefs), before: user.prefs?.at || null }, { 'Cache-Control': 'no-store' });
    } else if (req.method === 'PUT' && url.pathname === '/api/me/trips') {
      const trips = cleanTrips((await bodyJSON(req, MAX_TRIPS_BODY))?.trips); // trips ahead carry their route
      if (!trips) { res.writeHead(400).end(); return; }
      // The page sends its whole list (newest first); keep that order through updated_at.
      const t0 = Date.now();
      await stats.remove('trips', 'user_id=eq.' + uid);
      await stats.insertMany('trips', trips.map((t, i) => ({ user_id: user.id, q: t.q, data: t, updated_at: new Date(t0 - i * 1000).toISOString() })));
      json(res, 200, { trips }, { 'Cache-Control': 'no-store' });
    } else if (req.method === 'DELETE' && url.pathname === '/api/me') {
      await photos.removeAll(user.id).catch((err) => say(err)); // their car photos too
      await accounts.deleteUser(user.id); // trips go with it; charging reports stay, unlinked
      console.log(new Date().toISOString(), 'account deleted');
      res.writeHead(204).end();
    } else {
      res.writeHead(405).end();
    }
  } catch (err) {
    say(err);
    json(res, 502, { error: 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง' });
  }
}

// ---------- route ----------
function readBody(req, max = MAX_BODY) {
  return new Promise((ok, fail) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { fail(new Error('too large')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
    req.on('error', fail);
  });
}

// Forward a route request, keeping only the options the page uses.
async function proxyRoute(req, res) {
  let q;
  try { q = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'bad request' }); return; }
  const locs = Array.isArray(q.locations) ? q.locations : [];
  if (locs.length < 2 || locs.length > MAX_POINTS || !locs.every((l) => Number.isFinite(l?.lat) && Number.isFinite(l?.lon))) {
    json(res, 400, { error: 'need 2 to ' + MAX_POINTS + ' locations' });
    return;
  }
  const body = {
    locations: locs.map((l) => ({ lat: l.lat, lon: l.lon, type: 'break' })),
    costing: 'auto', units: 'kilometers', directions_type: 'maneuvers',
  };
  // Areas to stay out of (flooded roads): rings of [lon, lat], at most 10 of up to 12 points each.
  const avoid = Array.isArray(q.exclude_polygons) ? q.exclude_polygons.slice(0, 10).filter((ring) => Array.isArray(ring) && ring.length >= 4 && ring.length <= 12 &&
    ring.every((pt) => Array.isArray(pt) && pt.length === 2 && pt.every(Number.isFinite))) : [];
  if (avoid.length) body.exclude_polygons = avoid;
  const ask = (url, ms) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  try {
    let r = null;
    if (OWN_VALHALLA) {
      try {
        r = await ask(OWN_VALHALLA + '/route', 20000);
        if (r.status >= 500) throw new Error('status ' + r.status);
      } catch (err) {
        r = null;
        if (routingState?.own !== false) report('/api/route own', err.message); // once per outage
        routingState = { own: false, at: new Date().toISOString(), why: err.message.slice(0, 160) };
      }
    }
    r ||= await ask(VALHALLA, 40000);
    // Pass Valhalla's own answer through, including "no path" errors the page explains to the user.
    json(res, r.status, Buffer.from(await r.arrayBuffer()), { 'Cache-Control': 'no-store' });
  } catch (err) {
    report('/api/route', err.message);
    json(res, 502, { error: 'route service unavailable' });
  }
}

// ---------- static ----------
// Every script and style a page loads gets the build's version (?v=), so a browser takes the new ones
// at once after a deploy: Cloudflare tells browsers to keep .js and .css for 4 hours whatever this
// server says, and a phone's home-screen app would run the old code until then. api/cars.js gets the
// version of the models added on the admin page instead.
const BUILD = (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || Date.now().toString(36);
function versioned(html) {
  return html.replace(/((?:src|href)=")(assets\/[\w/.-]+\.(?:js|css)|api\/cars\.js)"/g, (m, a, path) => a + path + '?v=' + (path === 'api/cars.js' ? carsVer : BUILD) + '"');
}
// The address people reach the site at (behind Cloudflare and Railway), e.g. https://evroute.info.
function publicOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return (proto === 'https' ? 'https' : 'http') + '://' + (/^[\w.:-]+$/.test(host) ? host : 'localhost');
}

async function serveStatic(pathname, res, req, url) {
  if (pathname.endsWith('/')) pathname += 'index.html';
  if (pathname === '/index.html') {
    // Link previews need full URLs and the shared trip's name (lib/share.mjs).
    try {
      const body = versioned(shareMeta(await readFile(join(ROOT, 'index.html'), 'utf8'), publicOrigin(req), url));
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache' }).end(body);
    } catch (err) {
      report('index', err.message);
      res.writeHead(500).end();
    }
    return;
  }
  const file = normalize(join(ROOT, decodeURIComponent(pathname)));
  const rel = file.slice(ROOT.length);
  // Only the app's own files: not the code, plans, letters (docs/, *.md) or database schema.
  if (!file.startsWith(ROOT + '/') || /(^|\/)\.|^\/(lib|test|scripts|node_modules|docs|db|marketing)\/|\.md$|server\.mjs$|package\.json$/.test(rel)) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const st = await stat(file);
    if (st.isDirectory()) { res.writeHead(301, { Location: pathname + '/' }).end(); return; }
    if (!st.isFile()) throw new Error('not a file');
    const raw = await readFile(file), body = extname(file) === '.html' ? versioned(raw.toString('utf8')) : raw;
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
  if (url.pathname === '/api/route' && req.method === 'POST') {
    await proxyRoute(req, res);
    return;
  }
  if (url.pathname === '/api/stations' && req.method === 'POST') {
    await addStation(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/auth/') || url.pathname === '/api/me' || url.pathname === '/api/me/trips' || url.pathname === '/api/me/prefs' || url.pathname === '/api/me/photo' || url.pathname === '/api/me/photos') {
    if (!accounts) { json(res, 404, { error: 'accounts disabled' }); return; }
    if (req.method === 'POST' && url.pathname === '/api/auth/code') await sendCode(req, res);
    else if (req.method === 'POST' && url.pathname === '/api/auth/verify') await verifyCode(req, res);
    else if (req.method === 'POST' && url.pathname === '/api/auth/refresh') await refreshSession(req, res);
    else if (req.method === 'GET' && url.pathname === '/api/auth/handoff') await pollHandoff(req, res, url);
    else if (url.pathname === '/api/auth/approve' && (req.method === 'GET' || req.method === 'POST')) await handoffApproval(req, res, url);
    else if (url.pathname.startsWith('/api/me')) await me(req, res, url);
    else res.writeHead(404).end();
    return;
  }
  if (url.pathname === '/api/feedback' && req.method === 'POST') {
    await feedback(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/admin/')) {
    await admin(req, res, url);
    return;
  }
  if (url.pathname.startsWith('/ocpi/')) {
    await ocpiRequest(req, res, url);
    return;
  }
  // An open page saying it's still open (lib/live.mjs): nothing is stored.
  if (url.pathname === '/api/ping' && req.method === 'POST') {
    if (!allowPing(clientIp(req))) { res.writeHead(429).end(); return; }
    const b = await bodyJSON(req, 200);
    res.writeHead(live.ping(b?.dev) ? 204 : 400).end();
    return;
  }
  if (url.pathname === '/api/log' && req.method === 'POST') {
    await logStat(req, res);
    return;
  }
  if (url.pathname === '/api/google/ev' && req.method === 'POST') {
    await googleStations(req, res);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  if (url.pathname === '/api/stations') {
    if (await loadCurated() || !stationsBody) rebuild();
    refreshRemote(); // stale-while-revalidate
    if (Date.now() - usersAt > USERS_TTL) reloadUsers();
    json(res, 200, stationsBody, { 'Cache-Control': 'public, max-age=300' });
    return;
  }
  // Chargers free right now at stations whose operator shares live data (OCPI).
  if (url.pathname === '/api/status') {
    json(res, 200, ocpiStatus(), { 'Cache-Control': 'public, max-age=60' });
    return;
  }
  // The places behind the stations' amenities, to save as data/places-th.json (OpenStreetMap, ODbL).
  if (url.pathname === '/api/places') {
    json(res, 200, { at: nearby.at ? new Date(nearby.at).toISOString() : null, source: 'OpenStreetMap contributors (ODbL)', places: nearby.list }, { 'Cache-Control': 'public, max-age=3600' });
    return;
  }
  // Stations the monthly sweep found, for pages that show the Google map (Google's data stays on it).
  if (url.pathname === '/api/google/swept') {
    if (!places) { json(res, 404, { error: 'google disabled' }); return; }
    json(res, 200, swept.body, { 'Cache-Control': 'public, max-age=3600' });
    return;
  }
  if (url.pathname === '/api/trip-places') {
    if (Date.now() - tripPlacesAt > TRIP_PLACES_TTL) reloadTripPlaces(); // stale-while-revalidate
    json(res, 200, tripPlacesBody, { 'Cache-Control': 'no-cache' });
    return;
  }
  if (url.pathname === '/api/cars.js') {
    if (Date.now() - carsAt > CARS_TTL) reloadCars(); // stale-while-revalidate
    res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-cache' }).end(carsJs);
    return;
  }
  if (url.pathname === '/api/config') {
    json(res, 200, {
      maps: places ? { key: GOOGLE_MAPS_KEY, mapId: GOOGLE_MAP_ID } : null,
      places: places ? { left: places.counter.remaining } : null,
      stats: !!stats,
      accounts: !!accounts,
      photos: photosState ? photosState.ok : null, // car photos with the account
      routing: !routingState ? 'fossgis' : routingState.own ? 'own' : 'own-down', // where routes are worked out
      ...(photosState && !photosState.ok ? { photosWhy: photosState.why } : {}),
      contact: CONTACT_EMAIL || null,
    }, { 'Cache-Control': 'no-store' });
    return;
  }
  if (url.pathname === '/api/reports') {
    if (Date.now() - reportsAt > REPORTS_TTL) reloadReports(); // stale-while-revalidate
    json(res, 200, reportsBody, { 'Cache-Control': 'public, max-age=60' });
    return;
  }
  if (url.pathname === '/api/floods') {
    await settingsLoaded; // switched off on the admin page: not even once after a restart
    if (!floodsOn) { json(res, 200, { at: new Date().toISOString(), floods: [], off: true }, { 'Cache-Control': 'public, max-age=60' }); return; }
    const body = await floodsNow();
    if (!body) { json(res, 502, { error: 'flood feeds unavailable' }); return; }
    json(res, 200, body, { 'Cache-Control': 'public, max-age=60' });
    return;
  }
  if (url.pathname === '/api/weather') {
    const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
    if (!(lat > 5 && lat < 21 && lng > 97 && lng < 106)) { res.writeHead(400).end(); return; }
    try {
      const r = await cached(WEATHER + 'latitude=' + lat.toFixed(2) + '&longitude=' + lng.toFixed(2), WEATHER_TTL);
      json(res, 200, r.body, { 'Cache-Control': 'public, max-age=1800' });
    } catch (err) {
      report('/api/weather', err.message);
      json(res, 502, { error: 'weather unavailable' });
    }
    return;
  }
  if (url.pathname === '/api/area') {
    const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
    if (!(lat > 5 && lat < 21 && lng > 97 && lng < 106)) { res.writeHead(400).end(); return; }
    try {
      const r = await cached(PHOTON_REVERSE + 'lat=' + lat.toFixed(4) + '&lon=' + lng.toFixed(4), AREA_TTL);
      json(res, 200, areaFromPhoton(JSON.parse(r.body)), { 'Cache-Control': 'public, max-age=86400' });
    } catch (err) {
      report('/api/area', err.message);
      json(res, 502, { error: 'geocoder unavailable' });
    }
    return;
  }
  if (url.pathname === '/api/geocode') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    if (!q) { res.writeHead(400).end(); return; }
    try {
      const r = await cached(PHOTON + encodeURIComponent(q), GEO_TTL);
      json(res, 200, r.body, { 'Cache-Control': 'public, max-age=600', 'X-Cache': r.cache });
    } catch (err) {
      report('/api/geocode', err.message);
      json(res, 502, { error: 'geocoder unavailable' });
    }
    return;
  }
  await serveStatic(url.pathname, res, req, url);
}).listen(PORT, () => {
  console.log(`EV trip planner on http://localhost:${PORT}`);
});

// Serve the bundled snapshot at once; the live refresh replaces it when Overpass answers.
reloadReports();
reloadCars();
reloadTripPlaces();
checkPhotos();
checkRouting();
setInterval(checkRouting, 5 * 60 * 1000).unref();
const settingsLoaded = loadSettings();
loadOcpi();
setInterval(ocpiTick, 60 * 1000).unref();
if (places && stats) {
  loadSwept();
  setTimeout(checkSweep, 60 * 1000); // after start-up settles
  setInterval(checkSweep, 6 * HOUR);
}
Promise.all([loadOSMSnapshot(), loadPlacesSnapshot(), loadCurated(), reloadUsers()]).then(() => { rebuild(); return refreshRemote(); }).catch((err) => console.error('stations', err));
