// Network layer: hosts, keys, retries, rate limiting. Keys live in memory unless the user
// opts in to localStorage; they never appear in the page URL, logs or error messages.
import { HOSTS } from './config.js?v=202612310612';

export const keys = { om: '', ims: '' };
const cache = new Map();
let inflight = 0;
const queue = [];
const MAX_PARALLEL = 4;

export function clearCache() { cache.clear(); }

export function host(kind) {
  const h = HOSTS[kind];
  return kind !== 'ims' && keys.om ? 'customer-' + h : h;
}

export function buildUrl(kind, path, params) {
  const u = new URL('https://' + host(kind) + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    u.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  if (kind !== 'ims' && keys.om) u.searchParams.set('apikey', keys.om);
  return u.toString();
}

// Hide keys and coordinates before any URL is shown or logged.
export function redact(s) {
  let out = String(s).replace(/([?&]apikey=)[^&\s]+/gi, '$1•••');
  out = out.replace(/([?&](?:latitude|longitude)=)[^&\s]+/gi, '$1•••');
  for (const k of [keys.om, keys.ims]) if (k && k.length > 3) out = out.split(k).join('•••');
  return out;
}

function slot() {
  return new Promise(res => {
    const go = () => { inflight++; res(() => { inflight--; const n = queue.shift(); if (n) n(); }); };
    inflight < MAX_PARALLEL ? go() : queue.push(go);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Returns {ok, status, json, ms, error, fromCache}. Never throws.
export async function request(url, { headers = {}, timeout = 25000, useCache = true, retries = 3 } = {}) {
  if (useCache && cache.has(url)) return { ...cache.get(url), fromCache: true };
  const release = await slot();
  const t0 = performance.now();
  try {
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      let res;
      try {
        res = await fetch(url, { headers, signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      } catch (e) {
        clearTimeout(timer);
        // Dropped connections happen (seen live on previous-runs-api) and the browser reports them
        // as CORS failures, so retry those a couple of times before giving up.
        if (attempt < Math.min(retries, 2) && navigator.onLine !== false) { await sleep(1500 * 2 ** attempt); continue; } // offline: no point retrying
        const msg = e.name === 'AbortError' ? 'תם הזמן' : 'שגיאת רשת או CORS';
        return { ok: false, status: 0, json: null, ms: performance.now() - t0, error: msg };
      }
      clearTimeout(timer);
      if (res.status === 429 && attempt < retries) {
        const ra = parseFloat(res.headers.get('Retry-After'));
        const wait = Number.isFinite(ra) ? ra * 1000 : 2000 * 2 ** attempt;
        if (wait <= 65e3) { await sleep(wait); continue; } // per-minute limit: wait. Hourly or daily limit: report it
      }
      let json = null;
      try { json = await res.json(); } catch { /* not JSON */ }
      const cost = parseFloat(res.headers.get('x-ratelimit-cost')); // Open-Meteo counts heavy requests as several calls
      const out = { ok: res.ok && !(json && json.error), status: res.status, json, ms: performance.now() - t0, cost: Number.isFinite(cost) ? cost : null,
        error: res.ok ? (json && json.error ? redact(json.reason || 'error') : null) : redact((json && json.reason) || statusText(res.status)) };
      if (out.ok && useCache) cache.set(url, out);
      return out;
    }
  } finally { release(); }
}

export function statusText(s) {
  if (s === 401 || s === 403) return 'המפתח נדחה (' + s + ')';
  if (s === 429) return 'מגבלת קצב (429)';
  if (s === 0) return 'שגיאת רשת או CORS';
  return 'HTTP ' + s;
}

// Fetch one model. Drops variables the API rejects and retries; reports an invalid model ID.
export async function fetchModel(kind, path, model, vars, params, onAttempt) {
  let v = [...vars], spent = 0;
  const dropped = [];
  for (let i = 0; i < vars.length; i++) {
    const url = buildUrl(kind, path, { ...params, models: model, hourly: v });
    const r = await request(url);
    onAttempt?.(r);
    spent += r.fromCache ? 0 : r.cost || 0;
    if (r.ok) return { ...r, cost: spent, vars: v, dropped };
    const reason = (r.json && r.json.reason) || '';
    const bad = reason.match(/invalid String value ([\w.-]+)(?: for key (\w+))?/i);
    if (r.status === 400 && bad) {
      if (bad[2] === 'models' || bad[1] === model) return { ...r, invalidModel: true, vars: v, dropped };
      if (v.includes(bad[1])) { v = v.filter(x => x !== bad[1]); dropped.push(bad[1]); continue; }
    }
    if (r.status === 400 && /model/i.test(reason) && !bad) return { ...r, invalidModel: true, vars: v, dropped };
    return { ...r, vars: v, dropped };
  }
  return { ok: false, status: 400, error: 'כל המשתנים נדחו', vars: [], dropped };
}

export function imsHeaders() {
  return keys.ims ? { Authorization: 'ApiToken ' + keys.ims } : {};
}

// Light call to test a key. Open-Meteo: one variable, one day. IMS: station list.
export async function testKey(which) {
  if (which === 'om') {
    if (!keys.om) return { ok: false, error: 'השדה ריק. בשימוש לא מסחרי אין צורך במפתח' };
    const r = await request(buildUrl('forecast', '/v1/forecast', { latitude: 0, longitude: 0, hourly: 'temperature_2m', forecast_days: 1 }), { useCache: false, retries: 0 });
    return r.ok ? { ok: true } : { ok: false, error: r.error || statusText(r.status) };
  }
  if (!keys.ims) return { ok: false, error: 'השדה ריק' };
  const r = await request('https://' + HOSTS.ims + '/v1/envista/stations', { headers: imsHeaders(), useCache: false, retries: 0 });
  return r.ok ? { ok: true } : { ok: false, error: r.error || statusText(r.status) };
}
