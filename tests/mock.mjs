// Synthetic Open-Meteo / IMS responses for tests. The shapes follow the documented formats and the
// assumptions in docs/api-notes.md; they are NOT copies of real responses (the build environment
// could not reach the APIs). Neutral point only: central Tel Aviv.

export const NEUTRAL = { lat: 32.0853, lon: 34.7818 };

function hours(startKey, n, step = 1) {
  const t0 = Date.parse(startKey + ':00Z');
  return Array.from({ length: n }, (_, i) => new Date(t0 + i * 3600e3).toISOString().slice(0, 16)).map((t, i) => (i % step === 0 ? t : t));
}
function dayStart(d) { return d.toISOString().slice(0, 10) + 'T00:00'; }
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

// Temperature with a daily cycle; early-morning fog hours (03–06) on day 1 get saturated air.
function synth(times, { offset = 0, seed = 1, step = 1, fog = true } = {}) {
  const r = rng(seed);
  const o = { temperature_2m: [], apparent_temperature: [], relative_humidity_2m: [], dew_point_2m: [], precipitation: [], weather_code: [], visibility: [], wind_speed_10m: [], cloud_cover_low: [] };
  times.forEach((t, i) => {
    const h = +t.slice(11, 13), day = Math.floor(i / 24);
    const on = true; // like the real API: every hour has a value; precipitation is spread evenly over the step below
    const T = 16 + 5 * Math.sin((h - 9) / 24 * 2 * Math.PI) + offset + (r() - 0.5);
    const foggy = fog && day >= 1 && h >= 3 && h <= 6;
    const rain = day === 2 && h >= 10 && h <= 14 ? 0.4 + 2 * r() : 0;
    const dew = foggy ? T - 0.5 : T - 6;
    o.temperature_2m.push(on ? +T.toFixed(1) : null);
    (o.wind_speed_700hPa ||= []).push(30); (o.wind_direction_700hPa ||= []).push(270); // from the west: rain moves east
    (o.cloud_cover_1000hPa ||= []).push(foggy ? 100 : 15); (o.pressure_msl ||= []).push(1016);
    o.apparent_temperature.push(on ? +(T - (foggy ? 1 : 2.5)).toFixed(1) : null);
    o.dew_point_2m.push(on ? +dew.toFixed(1) : null);
    o.relative_humidity_2m.push(on ? (foggy ? 98 : 65) : null);
    { const stepStart = i - (i % step), sh = +times[stepStart].slice(11, 13), sd = Math.floor(stepStart / 24);
      const stepRain = sd === 2 && sh >= 10 && sh <= 14 ? 0.4 + 2 * ((stepStart * 7919) % 100) / 100 : 0;
      o.precipitation.push(+(stepRain || (foggy ? 0.15 : 0)).toFixed(2)); }
    o.weather_code.push(on ? (foggy && h === 5 ? 45 : foggy ? 51 : rain ? 61 : 1) : null); // fog comes with model drizzle (51)
    o.visibility.push(on ? (foggy ? 600 : 24000) : null);
    o.wind_speed_10m.push(on ? (foggy ? 4 : 14) : null);
    o.cloud_cover_low.push(on ? (foggy ? 95 : 10) : null);
  });
  return o;
}

const BAD_IDS = new Set(['dwd_icon_seamless_eps', 'ncep_gefs025']); // exercise the ID fallback
const NO_COVER = new Set(['bom_access_global']);

export function respond(urlStr, { now = new Date(), headers = {} } = {}) {
  const u = new URL(urlStr);
  const q = k => u.searchParams.get(k);
  const model = q('models');
  const vars = (q('hourly') || '').split(',').filter(Boolean);
  const meta = { latitude: +q('latitude'), longitude: +q('longitude'), elevation: q('elevation') === 'nan' ? null : 21, timezone: q('timezone') === 'GMT' ? 'GMT' : 'Asia/Jerusalem', utc_offset_seconds: q('timezone') === 'GMT' ? 0 : 7200, timezone_abbreviation: 'IST' };
  const err = reason => ({ status: 400, body: { error: true, reason } });

  if (u.host.endsWith('api.ims.gov.il')) {
    const auth = headers.authorization || headers.Authorization || '';
    if (!/^ApiToken \S+/.test(auth)) return { status: 401, body: { error: true, reason: 'unauthorized' } };
    if (u.pathname.endsWith('/stations')) {
      return { status: 200, body: [
        { stationId: 178, name: 'TEL AVIV COAST', active: true, location: { latitude: 32.058, longitude: 34.759 }, monitors: [{ channelId: 7, name: 'TD' }, { channelId: 1, name: 'Rain' }] },
        { stationId: 54, name: 'BET DAGAN', active: true, location: { latitude: 32.007, longitude: 34.814 }, monitors: [{ channelId: 7, name: 'TD' }] },
        { stationId: 10, name: 'FAR AWAY', active: true, location: { latitude: 29.55, longitude: 34.95 }, monitors: [{ channelId: 7, name: 'TD' }] },
      ] };
    }
    const from = Date.parse(q('from').replaceAll('/', '-') + 'T00:00:00Z'), to = Date.parse(q('to').replaceAll('/', '-') + 'T23:50:00Z');
    const data = [];
    for (let t = from; t <= Math.min(to, now.getTime()); t += 600e3) {
      const d = new Date(t + 2 * 3600e3); // local +02:00
      const h = d.getUTCHours() + d.getUTCMinutes() / 60;
      const T = 16 + 5 * Math.sin((h - 9) / 24 * 2 * Math.PI);
      data.push({ datetime: d.toISOString().slice(0, 19) + '+02:00', channels: [{ id: 7, name: 'TD', value: +T.toFixed(1), status: 1, valid: true }, { id: 1, name: 'Rain', value: 0, status: 1, valid: true }] });
    }
    return { status: 200, body: { stationId: 178, data } };
  }

  if (u.pathname === '/v1/ensemble') {
    if (BAD_IDS.has(model)) return err(`Invalid value: Cannot initialize MultiDomains from invalid String value ${model}`);
    const step = /aifs/.test(model) ? 6 : 3;
    const days = Math.min(+q('forecast_days') || 7, 15), past = +q('past_days') || 0;
    const times = hours(dayStart(new Date(now.getTime() - past * 864e5)), (days + past) * 24);
    const hourly = { time: times };
    const members = /icon/.test(model) ? 40 : 30;
    for (let m = 0; m <= members; m++) {
      const s = synth(times, { offset: (m - members / 2) / 10, seed: m + 7, step });
      for (const v of vars) if (s[v]) hourly[m === 0 ? v : `${v}_member${String(m).padStart(2, '0')}`] = s[v];
    }
    return { status: 200, body: { ...meta, hourly_units: {}, hourly } };
  }

  if (u.host.startsWith('previous-runs') || u.host.startsWith('customer-previous-runs')) {
    const past = +q('past_days') || 0;
    const times = hours(dayStart(new Date(now.getTime() - past * 864e5)), (past + 1) * 24);
    const base = synth(times, { fog: false, seed: 3 });
    const off = model.startsWith('gfs') ? 1.2 : model.startsWith('icon') ? 0.5 : 0.2;
    const hourly = { time: times };
    for (const v of vars) {
      const m = v.match(/^(temperature_2m|precipitation)(?:_previous_day(\d))?$/);
      if (!m) continue;
      const lead = +(m[2] || 0);
      hourly[v] = base[m[1]].map((x, i) => (x == null ? null : m[1] === 'temperature_2m' ? +(x + off * (1 + lead / 2) + Math.sin(i) * 0.3 * lead).toFixed(1) : x));
    }
    return { status: 200, body: { ...meta, hourly } };
  }

  if (u.pathname === '/v1/archive') {
    const s = Date.parse(q('start_date') + 'T00:00Z'), e = Date.parse(q('end_date') + 'T23:00Z');
    const times = hours(new Date(s).toISOString().slice(0, 16), Math.round((e - s) / 3600e3) + 1);
    const b = synth(times, { fog: false });
    return { status: 200, body: { ...meta, hourly: { time: times, temperature_2m: b.temperature_2m, precipitation: b.precipitation } } };
  }

  if (u.pathname === '/v1/forecast') {
    if (model && /^nope/.test(model)) return err(`Invalid value: Cannot initialize MultiDomains from invalid String value ${model}`);
    const bad = vars.find(v => v === 'cloud_cover_mid');
    if (bad && model === 'gfs_global') return err(`Invalid value: Cannot initialize SurfacePressureAndHeightVariable from invalid String value ${bad}`);
    const days = +q('forecast_days') || 7, past = +q('past_days') || 0;
    const times = hours(dayStart(new Date(now.getTime() - past * 864e5)), (days + past) * 24);
    const offs = { ecmwf_ifs: 0, ecmwf_ifs025: 0.3, ecmwf_aifs025_single: -0.4, icon_seamless: 0.8, gfs_seamless: 1.5 };
    const s = synth(times, { offset: (offs[model] ?? 0.5) + (q('elevation') === 'nan' ? 0.7 : 0) + (q('cell_selection') === 'nearest' ? -0.3 : 0), seed: (model || 'x').length });
    const hourly = { time: times };
    for (const v of vars) hourly[v] = NO_COVER.has(model) ? times.map(() => null) : s[v] || times.map(() => null);
    return { status: 200, body: { ...meta, hourly_units: {}, hourly } };
  }
  return { status: 404, body: { error: true, reason: 'not mocked' } };
}

// ---------- RainViewer mock: a rain blob moving east at a known speed ----------
import { deflateSync } from 'node:zlib';
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function pngRGBA(w, h, px) { // px(x, y) -> [r, g, b, a]
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b, a] = px(x, y); raw.set([r, g, b, a], y * (w * 4 + 1) + 1 + x * 4); } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Blob starts 60 km west of the point and moves east at `kmh`; frame i is 10*i minutes old→new.
export function rainviewer(urlStr, { lat, lon, kmh = 40, frames = 13, dry = false } = {}) {
  const u = new URL(urlStr);
  const now = Math.floor(Date.now() / 600e3) * 600;
  if (u.host === 'api.rainviewer.com') {
    return { status: 200, type: 'application/json', body: JSON.stringify({ version: '2.0', host: 'https://tilecache.rainviewer.com',
      radar: { past: Array.from({ length: frames }, (_, i) => ({ time: now - (frames - 1 - i) * 600, path: '/v2/radar/f' + i })), nowcast: [] }, satellite: { infrared: [] } }) };
  }
  const m = u.pathname.match(/^\/v2\/(radar\/f(\d+)|coverage\/0)\/256\/(\d+)\/(\d+)\/(\d+)\//);
  if (!m) return { status: 404, type: 'text/plain', body: '' };
  const coverage = !m[2], i = +m[2], z = +m[3], tx = +m[4], ty = +m[5];
  const n = 256 * 2 ** z, kmpp = 40075.016 * Math.cos(lat * Math.PI / 180) / n;
  const cx = (lon + 180) / 360 * n, cy = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n;
  const bx = cx + (-60 + kmh * (i * 10) / 60) / kmpp, by = cy, r = 25 / kmpp;
  const png = pngRGBA(256, 256, (x, y) => {
    if (coverage) return [0, 0, 0, 0];
    const gx = tx * 256 + x, gy = ty * 256 + y;
    return !dry && (gx - bx) ** 2 + (gy - by) ** 2 <= r * r ? [40, 120, 220, 220] : [0, 0, 0, 0];
  });
  return { status: 200, type: 'image/png', body: png };
}

// Basemap stand-in: light land with a grid, so tile placement is visible in screenshots.
let osmPng = null;
export function osmTile() {
  return osmPng ||= pngRGBA(256, 256, (x, y) => (x % 64 === 0 || y % 64 === 0 ? [180, 186, 196, 255] : [236, 238, 232, 255]));
}
