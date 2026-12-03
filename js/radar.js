// Radar tab: a feature of its own inside the same site. RainViewer past radar (free tier: 13 frames over 2 h,
// radar zoom ≤ 7, no nowcast) on a Leaflet map with a keyless basemap (OpenStreetMap, falling back to the OSM
// Humanitarian style if its tiles fail). The map and the animation work with no location at all.
// The radar has its own point, set from the map (locate button or a long press), defaulting to the forecast location
// until the user picks one. With a point: distance rings, nearest rain, motion measured from the radar frames, and the
// wind at cloud level (700 hPa) from Open-Meteo for that point, as a second estimate of where rain will move.
// What leaves the browser: map/radar tile coordinates of the area on screen; the point only to Open-Meteo for the wind.
import { lonLatToPx, kmPerPx, echoGrid, bestShift, motionFrom, nearestEcho, nearestEchoInSector, compassHe, dropPersistent } from './logic.js?v=202612030523';
import { request, buildUrl } from './api.js?v=202612030523';

const MAPS_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const POINT_Z = 7, WORLD = { center: [30, 20], z: 3 };
const AN = { z: 6, w: 512, h: 512 }; // fixed analysis window for motion, independent of the map view

const R = {
  point: null, pointSrc: null, frames: null, host: null, fetchedAt: 0, idx: 0, timer: null, err: null, loading: false,
  map: null, base: null, layers: [], cover: null, overlay: null, el: null,
  motion: null, near: null, wind: null, cellKm: 4, an: new Map(), busy: false,
};
const imgCache = new Map();
const Lf = () => window.L; // vendor/leaflet/leaflet.js (1.9.4, BSD-2-Clause)
const sameLoc = (a, b) => !!a && !!b && a.lat === b.lat && a.lon === b.lon;

// ---------- basemap with fallback ----------
function dark() { return getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toLowerCase() === '#141414'; }
// Both need no key. Drawn greyscale (inverted in dark mode) so the radar colours carry the meaning.
// The OSM tile policy asks browsers to send a Referer, so these tiles send the page origin.
const BASES = {
  osm: () => Lf().tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin', className: dark() ? 'rv-base rv-base-dark' : 'rv-base',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
  hot: () => Lf().tileLayer('https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', {
    subdomains: 'abc', maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin', className: dark() ? 'rv-base rv-base-dark' : 'rv-base',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, <a href="https://www.hotosm.org/">HOT</a>',
  }),
};
const NEXT_BASE = { osm: 'hot' };
function setBase(kind) {
  if (R.base) R.map.removeLayer(R.base);
  R.base = BASES[kind]();
  let ok = 0, bad = 0;
  R.base.on('tileload', () => { ok++; });
  R.base.on('tileerror', () => { bad++; if (NEXT_BASE[kind] && !ok && bad >= 4) setBase(NEXT_BASE[kind]); }); // blocked: next keyless style
  R.base.addTo(R.map);
}

// ---------- RainViewer ----------
async function fetchFrames(force) {
  if (!force && R.frames && Date.now() - R.fetchedAt < 5 * 60e3) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(MAPS_URL, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const o = await r.json();
      R.host = o.host; R.frames = (o.radar?.past || []).concat(o.radar?.nowcast || []); R.fetchedAt = Date.now(); R.err = null;
      R.an.clear();
      return;
    } catch (e) {
      R.err = 'לא הצלחתי לטעון את תמונות המכ״ם (' + e.message + ')';
      await new Promise(res => setTimeout(res, 1500 * 2 ** attempt));
    }
  }
}
const radarUrl = (path, z, x, y) => `${R.host}${path}/256/${z}/${x}/${y}/2/1_1.png`;

function radarLayers() {
  const L = Lf();
  for (const l of R.layers) R.map.removeLayer(l);
  if (R.cover) R.map.removeLayer(R.cover);
  R.cover = L.tileLayer(`${R.host}/v2/coverage/0/256/{z}/{x}/{y}/0/0_0.png`, { opacity: 0.15, maxNativeZoom: 7, maxZoom: 19, zIndex: 2 }).addTo(R.map);
  R.layers = R.frames.map(f => L.tileLayer(`${R.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`, {
    opacity: 0, maxNativeZoom: 7, maxZoom: 19, zIndex: 3,
    attribution: '<a href="https://www.rainviewer.com/">RainViewer</a>',
  }).addTo(R.map));
  showFrame(R.frames.length - 1);
}

function showFrame(i) {
  R.idx = i;
  R.layers.forEach((l, k) => l.setOpacity(k === i ? 0.8 : 0));
  const f = R.frames?.[i], t = R.el?.querySelector('.rv-time');
  if (t && f) {
    const d = new Date(f.time * 1000), ago = Math.max(0, Math.round((Date.now() - d) / 60000));
    t.innerHTML = `<bdi dir="ltr">${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}</bdi> · לפני ${ago} דק׳`;
  }
  const s = R.el?.querySelector('.rv-slider');
  if (s && R.frames) { s.max = R.frames.length - 1; s.value = i; }
}

// ---------- point, rings, motion arrow ----------
function destination(lat, lon, bearingDeg, km) {
  const d = km / 6371, b = bearingDeg * Math.PI / 180, p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
}

// The arrow shows motion measured on the radar; without it, the cloud-level wind (dashed), which steers the rain.
function arrowSource() {
  if (R.motion && R.motion.kmh >= 5) return { bearing: R.motion.bearing, kmh: R.motion.kmh, kind: 'radar' };
  if (R.wind && R.wind.kmh >= 10) return { bearing: R.wind.toward, kmh: R.wind.kmh, kind: 'wind' };
  return null;
}

function drawOverlay() {
  const L = Lf();
  if (!R.map) return;
  if (R.overlay) { R.map.removeLayer(R.overlay); R.overlay = null; }
  R.el?.querySelector('.rv-home-btn')?.toggleAttribute('hidden', !R.point);
  if (!R.point) return;
  const g = L.layerGroup(), ll = [R.point.lat, R.point.lon];
  const kmpp = kmPerPx(R.point.lat, R.map.getZoom());
  for (const km of [25, 50, 100, 200, 400].filter(k => k / kmpp >= 36 && k / kmpp <= 900).slice(0, 4)) { // only rings big enough to read
    L.circle(ll, { radius: km * 1000, className: 'rv-ring', weight: 1, dashArray: '3 4', fill: false, interactive: false }).addTo(g);
    L.marker(destination(R.point.lat, R.point.lon, 225, km), { interactive: false, keyboard: false,
      icon: L.divIcon({ className: 'rv-ring-label', html: `<span>${km} ק״מ</span>`, iconSize: [0, 0] }) }).addTo(g);
  }
  const a = arrowSource();
  let head = null;
  if (a) {
    const km = Math.max(15, Math.min(80, a.kmh * 0.5)); // where the rain moves in ~30 min (min length for visibility)
    const end = destination(R.point.lat, R.point.lon, a.bearing, km);
    L.polyline([ll, end], { className: 'rv-arrow-casing', weight: 7, interactive: false }).addTo(g);
    L.polyline([ll, end], { className: 'rv-arrow' + (a.kind === 'wind' ? ' rv-arrow-wind' : ''), weight: 3.5, dashArray: a.kind === 'wind' ? '6 6' : null, interactive: false }).addTo(g);
    head = L.marker(end, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'rv-arrow-head', html: '<span></span>', iconSize: [18, 18] }) }).addTo(g);
  }
  L.circleMarker(ll, { radius: 6, className: 'rv-point', weight: 3, fillOpacity: 1, interactive: false }).addTo(g);
  R.overlay = g.addTo(R.map);
  const el = head?.getElement()?.firstChild; // rotation via CSSOM: inline style attributes are blocked by the CSP
  if (el) el.style.transform = `rotate(${a.bearing}deg)`;
}

// ---------- motion analysis on a fixed window around the point ----------
function img(url) {
  let e = imgCache.get(url);
  if (!e) {
    const im = new Image();
    im.crossOrigin = 'anonymous'; im.referrerPolicy = 'no-referrer';
    e = { im, ok: false, p: null };
    e.p = new Promise(res => { im.onload = () => { e.ok = true; res(e); }; im.onerror = () => res(e); });
    im.src = url;
    imgCache.set(url, e);
  }
  return e;
}
async function analysisCanvas(path, p) {
  const key = path + '|' + p.lat + ',' + p.lon;
  if (R.an.has(key)) return R.an.get(key);
  const c = lonLatToPx(p.lat, p.lon, AN.z), ox = c.x - AN.w / 2, oy = c.y - AN.h / 2, n = 2 ** AN.z;
  const jobs = [];
  for (let ty = Math.floor(oy / 256); ty <= Math.floor((oy + AN.h) / 256); ty++) for (let tx = Math.floor(ox / 256); tx <= Math.floor((ox + AN.w) / 256); tx++) {
    if (ty >= 0 && ty < n) jobs.push(img(radarUrl(path, AN.z, ((tx % n) + n) % n, ty)).p.then(e => ({ e, tx, ty })));
  }
  const tiles = await Promise.all(jobs);
  const cv = document.createElement('canvas'); cv.width = AN.w; cv.height = AN.h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  for (const { e, tx, ty } of tiles) if (e.ok) ctx.drawImage(e.im, tx * 256 - ox, ty * 256 - oy);
  const out = { cv, ok: tiles.some(t => t.e.ok) };
  R.an.set(key, out);
  return out;
}

// Shifts over 60 minutes (frames 6 apart) on a ~4 km grid; persistent echoes (clutter) removed first.
async function computeMotion(p) {
  const kmpp = kmPerPx(p.lat, AN.z), RMAX = 30, cell = Math.max(1, Math.ceil(120 / (RMAX * kmpp)));
  const comps = await Promise.all(R.frames.map(f => analysisCanvas(f.path, p)));
  const raw = comps.map(c => (c.ok ? echoGrid(c.cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, AN.w, AN.h).data, AN.w, AN.h, cell) : null));
  const grids = dropPersistent(raw), last = grids.length - 1, shifts = [];
  for (const end of [last, last - 3, last - 6]) if (end - 6 >= 0 && grids[end] && grids[end - 6]) shifts.push(bestShift(grids[end - 6], grids[end], RMAX));
  const g = raw[last];
  return { motion: motionFrom(shifts, cell * kmpp, 60), near: g && g.n ? nearestEcho(g, g.gw / 2, g.gh / 2) : null, cellKm: cell * kmpp, ok: comps.some(c => c.ok),
    lastFiltered: grids[last] }; // persistent echoes removed: in fog and inversions they are mostly clutter
}

// Wind at 700 hPa (~3 km, the level that steers rain) for the point, now. One light Open-Meteo request.
async function fetchWind(p) {
  const url = buildUrl('forecast', '/v1/forecast', { latitude: p.lat, longitude: p.lon, hourly: 'wind_speed_700hPa,wind_direction_700hPa', forecast_days: 1, timezone: 'GMT', wind_speed_unit: 'kmh' });
  const r = await request(url, { retries: 1 });
  if (!r.ok || !r.json?.hourly) return null;
  const h = r.json.hourly, key = new Date().toISOString().slice(0, 13) + ':00', i = h.time.indexOf(key);
  const sp = h.wind_speed_700hPa?.[i], dir = h.wind_direction_700hPa?.[i];
  return sp == null || dir == null ? null : { kmh: sp, from: dir, toward: (dir + 180) % 360 };
}

function summary() {
  const out = R.el?.querySelector('.rv-summary');
  if (!out) return;
  if (!R.point) {
    out.innerHTML = `<p class="rv-hint">כדי לראות כמה רחוק הגשם ולאן הוא זז, לחץ על <span class="rv-locate-icon" aria-hidden="true"></span> במפה או לחיצה ארוכה על נקודה</p>`;
    return;
  }
  if (R.busy) { out.innerHTML = '<p class="muted">מחשב…</p>'; return; }
  const m = R.motion, n = R.near, w = R.wind, parts = [];
  if (!R.frames?.length) parts.push('<p class="muted">אין תמונות מכ״ם כרגע</p>');
  else if (!n) parts.push('<p class="rv-big">אין גשם במכ״ם עד כ-500 ק״מ מהנקודה</p>');
  else {
    const km = Math.round(n.d * R.cellKm);
    parts.push(km <= 4 ? '<p class="rv-big">יורד גשם מעל הנקודה עכשיו</p>' : `<p class="rv-big">הגשם הקרוב: <bdi dir="ltr">${km}</bdi> ק״מ, בכיוון ${compassHe(n.bearing)}</p>`);
  }
  if (m && m.kmh >= 5) parts.push(`<p>לפי המכ״ם הגשם נע לכיוון <b>${compassHe(m.bearing)}</b>, בערך <bdi dir="ltr">${Math.round(m.kmh / 5) * 5}</bdi> קמ״ש</p>`);
  else if (m && n) parts.push('<p>לפי המכ״ם הגשם כמעט לא זז</p>');
  if (w && w.kmh >= 10) {
    const agree = m && m.kmh >= 5 ? Math.abs(((m.bearing - w.toward + 540) % 360) - 180) <= 45 : null;
    parts.push(`<p class="${m && m.kmh >= 5 ? 'muted small' : ''}">הרוח בגובה העננים נושבת לכיוון ${compassHe(w.toward)}, <bdi dir="ltr">${Math.round(w.kmh)}</bdi> קמ״ש${agree === true ? ', תואם למכ״ם' : agree === false ? ', לא תואם למכ״ם: הגשם אולי מתפתח במקום' : n ? ', ולשם גשם חדש צפוי לנוע' : ''}</p>`);
  } else if (w) parts.push('<p class="muted small">הרוח בגובה העננים חלשה</p>');
  const caveat = !n || n.d * R.cellKm > 4 ? '<p class="muted small">המכ״ם עלול לפספס גשם מעננים נמוכים, במיוחד באזורים הרריים ורחוקים מהמכ״ם</p>' : '';
  out.innerHTML = parts.join('') + caveat;
}

// Everything that depends on the point: motion, nearest rain, wind. Errors never leave the radar stuck.
async function analysePoint() {
  const p = R.point;
  if (!p) { summary(); drawOverlay(); return; }
  R.busy = true; summary();
  try {
    const [res, wind] = await Promise.all([
      R.frames?.length ? computeMotion(p) : Promise.resolve(null),
      fetchWind(p).catch(() => null),
    ]);
    if (!sameLoc(p, R.point)) return; // point changed meanwhile
    R.motion = res?.motion ?? null; R.near = res?.near ?? null; R.cellKm = res?.cellKm ?? R.cellKm; R.wind = wind;
  } catch { R.motion = R.near = null; }
  finally { if (sameLoc(p, R.point)) { R.busy = false; summary(); drawOverlay(); } }
}

async function loadFrames(force) {
  if (R.loading) return;
  R.loading = true;
  const msg = R.el?.querySelector('.rv-msg');
  try {
    if (msg) { msg.hidden = false; msg.className = 'rv-msg msg'; msg.textContent = 'טוען מכ״ם…'; }
    await fetchFrames(force);
    if (!R.frames?.length) throw new Error(R.err || 'אין תמונות מכ״ם זמינות');
    radarLayers();
    if (msg) msg.hidden = true;
  } catch (e) {
    if (msg) { msg.hidden = false; msg.className = 'rv-msg msg err'; msg.textContent = e.message + '. לחץ "רענן" לנסות שוב'; }
  } finally { R.loading = false; }
  await analysePoint();
}

function setPoint(p, src) {
  if (sameLoc(p, R.point)) return;
  R.point = p ? { lat: Math.round(p.lat * 1e5) / 1e5, lon: Math.round(p.lon * 1e5) / 1e5 } : null;
  R.pointSrc = p ? src : null;
  R.motion = R.near = R.wind = null;
  if (R.point && R.map) R.map.setView([R.point.lat, R.point.lon], Math.max(R.map.getZoom(), src === 'forecast' ? POINT_Z : 6));
  analysePoint();
}

function locate() {
  const msg = R.el?.querySelector('.rv-msg');
  const say = (t, err) => { if (msg) { msg.hidden = !t; msg.className = 'rv-msg msg' + (err ? ' err' : ''); msg.textContent = t || ''; } };
  if (!navigator.geolocation) { say('הדפדפן לא תומך במיקום', true); return; }
  say('מאתר מיקום…');
  navigator.geolocation.getCurrentPosition(
    pos => { say(''); setPoint({ lat: pos.coords.latitude, lon: pos.coords.longitude }, 'user'); R.map.setView([R.point.lat, R.point.lon], POINT_Z); },
    err => say(err.code === 1 ? 'הגישה למיקום נדחתה' : 'לא הצלחתי לאתר מיקום', true),
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 120000 });
}

function stop() { clearTimeout(R.timer); R.timer = null; const b = R.el?.querySelector('.rv-play'); if (b) { b.textContent = 'נגן'; b.setAttribute('aria-pressed', 'false'); } }
function play() {
  stop();
  if (!R.frames?.length) return;
  const b = R.el.querySelector('.rv-play'); b.textContent = 'עצור'; b.setAttribute('aria-pressed', 'true');
  const step = () => {
    const i = (R.idx + 1) % R.frames.length;
    showFrame(i);
    R.timer = setTimeout(step, i === R.frames.length - 1 ? 1500 : 500); // pause on the latest frame
  };
  R.timer = setTimeout(step, 300);
}

export function radarPanelHTML(helpBtn = '') {
  return `
    <div class="sec-head"><h2>מכ״ם גשם</h2>${helpBtn}</div>
    <div class="rv-summary" aria-live="polite"></div>
    <div class="rv-plot">
      <div class="rv-map" role="region" aria-label="מפת מכ״ם"></div>
      <div class="rv-time-chip"><span class="rv-time"></span></div>
      <button type="button" class="rv-tool rv-locate-btn" aria-label="המיקום שלי"><span class="rv-locate-icon"></span></button>
      <button type="button" class="rv-tool rv-home-btn" aria-label="חזרה לנקודה" hidden><span class="rv-home"></span></button>
      <p class="rv-msg msg" hidden></p>
    </div>
    <div class="rv-controls">
      <button type="button" class="btn quiet rv-play" aria-pressed="false">נגן</button>
      <input type="range" class="rv-slider" min="0" max="12" step="1" value="12" aria-label="זמן">
      <button type="button" class="btn quiet rv-reload">רענן</button>
    </div>`;
}

// forecastLoc only seeds the radar point until the user picks one on the map; the radar never changes the forecast.
export function showRadar(panel, forecastLoc, helpBtn = '') {
  if (!Lf()) { panel.innerHTML = '<p class="msg err">ספריית המפה לא נטענה. רענן את הדף</p>'; return; }
  if (R.el !== panel || !panel.querySelector('.rv-map') || !R.map) {
    if (R.map) { R.map.remove(); R.map = null; }
    stop();
    panel.innerHTML = radarPanelHTML(helpBtn);
    R.el = panel;
    const box = panel.querySelector('.rv-map');
    box.style.height = Math.round(Math.min(Math.max(box.clientWidth * 1.15, 320), window.innerHeight * 0.65)) + 'px';
    const start = R.point || forecastLoc;
    R.map = Lf().map(box, { zoomSnap: 0.5, minZoom: 2, maxZoom: 12, worldCopyJump: true })
      .setView(start ? [start.lat, start.lon] : WORLD.center, start ? POINT_Z : WORLD.z);
    R.map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    setBase('osm');
    // long press (touch) or right click: make that spot the radar point
    R.map.on('zoomend', () => R.point && drawOverlay());
    R.map.on('contextmenu', e => setPoint({ lat: e.latlng.lat, lon: ((e.latlng.lng + 540) % 360) - 180 }, 'user'));
    panel.querySelector('.rv-play').addEventListener('click', () => (R.timer ? stop() : play()));
    panel.querySelector('.rv-slider').addEventListener('input', e => { stop(); showFrame(+e.target.value); });
    panel.querySelector('.rv-reload').addEventListener('click', () => { stop(); loadFrames(true); });
    panel.querySelector('.rv-locate-btn').addEventListener('click', locate);
    panel.querySelector('.rv-home-btn').addEventListener('click', () => R.point && R.map.setView([R.point.lat, R.point.lon], POINT_Z));
    R.layers = []; R.cover = null; R.overlay = null;
  }
  R.map.invalidateSize();
  if (forecastLoc && R.pointSrc !== 'user' && !sameLoc(forecastLoc, R.point)) { R.point = null; setPoint(forecastLoc, 'forecast'); }
  const stale = Date.now() - R.fetchedAt > 5 * 60e3;
  if (!R.layers.length || stale) loadFrames(stale);
  else { summary(); drawOverlay(); }
}

// Radar "now" at the forecast point, for the forecast's next hours: rain overhead, nearest rain in the sector it comes
// from, and how fast it moves (radar motion, else the 700 hPa wind, else a typical 30 km/h). Uses clutter-filtered echoes.
export async function radarEvidenceAt(p) {
  await fetchFrames(false);
  if (!R.frames?.length) return null;
  const [res, wind] = await Promise.all([computeMotion(p), fetchWind(p).catch(() => null)]);
  if (!res.ok || !res.lastFiltered) return null;
  const g = res.lastFiltered, cx = g.gw / 2, cy = g.gh / 2;
  const moving = res.motion && res.motion.kmh >= 5 ? { toward: res.motion.bearing, kmh: res.motion.kmh, src: 'radar' }
    : wind && wind.kmh >= 5 ? { toward: wind.toward, kmh: wind.kmh, src: 'wind' } : { toward: null, kmh: 30, src: 'typical' };
  const over = g.n ? nearestEcho(g, cx, cy) : null;
  const up = g.n ? (moving.toward != null ? nearestEchoInSector(g, cx, cy, (moving.toward + 180) % 360, 60) : over) : null;
  return { overheadKm: over ? over.d * res.cellKm : null, upwindKm: up ? up.d * res.cellKm : null, speedKmh: moving.kmh,
    toward: moving.toward, src: moving.src, frameTime: R.frames[R.frames.length - 1].time };
}

export function resetRadar() { stop(); }
export function radarState() { return R; }
