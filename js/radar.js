// Radar tab: RainViewer past radar (free tier: 13 frames over 2 h, radar zoom ≤ 7, no nowcast) on a Leaflet map
// with a keyless basemap (OpenStreetMap, falling back to the OSM Humanitarian style if its tiles fail; CARTO was
// dropped because it now asks for an API key), distance rings around the point,
// animation, and an estimate of where the rain is moving.
// What leaves the browser: tile coordinates of the area on screen (map and radar services), never the point itself.
import { lonLatToPx, kmPerPx, echoGrid, bestShift, motionFrom, nearestEcho, compassHe, dropPersistent } from './logic.js?v=202611300756';

const MAPS_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const DEFAULT_Z = 7;
const AN = { z: 6, w: 512, h: 512 }; // fixed analysis window for motion, independent of the map view

const R = {
  loc: null, frames: null, host: null, fetchedAt: 0, idx: 0, timer: null, err: null, loading: false,
  map: null, base: null, baseKind: null, layers: [], cover: null, overlay: null, el: null,
  motion: null, near: null, cellKm: 4, an: new Map(),
};
const imgCache = new Map();
const Lf = () => window.L; // vendor/leaflet/leaflet.js (1.9.4, BSD-2-Clause)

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
  R.baseKind = kind;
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
      return;
    } catch (e) {
      R.err = 'לא הצלחתי לטעון את רשימת תמונות המכ״ם (' + e.message + ')';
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

function drawOverlay() {
  const L = Lf();
  if (R.overlay) R.map.removeLayer(R.overlay);
  const g = L.layerGroup(), ll = [R.loc.lat, R.loc.lon];
  for (const km of [25, 50, 100, 200]) {
    L.circle(ll, { radius: km * 1000, className: 'rv-ring', weight: 1, dashArray: '3 4', fill: false, interactive: false }).addTo(g);
    L.marker(destination(R.loc.lat, R.loc.lon, 225, km), { interactive: false, keyboard: false,
      icon: L.divIcon({ className: 'rv-ring-label', html: `<span>${km} ק״מ</span>`, iconSize: [0, 0] }) }).addTo(g);
  }
  let head = null;
  if (R.motion && R.motion.kmh >= 5) {
    const km = Math.max(15, Math.min(80, R.motion.kmh * 0.5)); // where the rain moves in ~30 min (min length for visibility)
    const end = destination(R.loc.lat, R.loc.lon, R.motion.bearing, km);
    L.polyline([ll, end], { className: 'rv-arrow-casing', weight: 7, interactive: false }).addTo(g);
    L.polyline([ll, end], { className: 'rv-arrow', weight: 3.5, interactive: false }).addTo(g);
    head = L.marker(end, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'rv-arrow-head', html: '<span></span>', iconSize: [18, 18] }) }).addTo(g);
  }
  L.circleMarker(ll, { radius: 6, className: 'rv-point', weight: 3, fillOpacity: 1, interactive: false }).addTo(g);
  R.overlay = g.addTo(R.map);
  const el = head?.getElement()?.firstChild; // rotation via CSSOM: inline style attributes are blocked by the CSP
  if (el) el.style.transform = `rotate(${R.motion.bearing}deg)`;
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
async function analysisCanvas(path) {
  const key = path + '|' + R.loc.lat + ',' + R.loc.lon;
  if (R.an.has(key)) return R.an.get(key);
  const c = lonLatToPx(R.loc.lat, R.loc.lon, AN.z), ox = c.x - AN.w / 2, oy = c.y - AN.h / 2, n = 2 ** AN.z;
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
async function computeMotion() {
  const kmpp = kmPerPx(R.loc.lat, AN.z), RMAX = 30, cell = Math.max(1, Math.ceil(120 / (RMAX * kmpp)));
  R.cellKm = cell * kmpp;
  const comps = await Promise.all(R.frames.map(f => analysisCanvas(f.path)));
  const raw = comps.map(c => (c.ok ? echoGrid(c.cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, AN.w, AN.h).data, AN.w, AN.h, cell) : null));
  const grids = dropPersistent(raw), last = grids.length - 1, shifts = [];
  for (const end of [last, last - 3, last - 6]) if (end - 6 >= 0 && grids[end] && grids[end - 6]) shifts.push(bestShift(grids[end - 6], grids[end], RMAX));
  R.motion = motionFrom(shifts, R.cellKm, 60);
  const g = raw[last];
  R.near = g && g.n ? nearestEcho(g, g.gw / 2, g.gh / 2) : null;
  return comps.some(c => c.ok);
}

function summary() {
  const out = R.el?.querySelector('.rv-summary');
  if (!out) return;
  if (R.loading && !R.near && !R.motion) { out.innerHTML = '<p class="muted">מחשב…</p>'; return; }
  const m = R.motion, n = R.near, parts = [];
  if (!n) parts.push('<p class="rv-big">אין גשם במכ״ם עד כ-500 ק״מ מהנקודה</p>');
  else {
    const km = Math.round(n.d * R.cellKm);
    parts.push(km <= 4 ? '<p class="rv-big">יורד גשם מעל הנקודה עכשיו</p>' : `<p class="rv-big">הגשם הקרוב: <bdi dir="ltr">${km}</bdi> ק״מ, בכיוון ${compassHe(n.bearing)}</p>`);
  }
  if (m && m.kmh >= 5) parts.push(`<p>הגשם נע לכיוון <b>${compassHe(m.bearing)}</b>, בערך <bdi dir="ltr">${Math.round(m.kmh / 5) * 5}</bdi> קמ״ש</p>`);
  else if (m) parts.push('<p>הגשם כמעט לא זז</p>');
  else if (n) parts.push('<p class="muted">אין מספיק גשם כדי לחשב כיוון תנועה</p>');
  out.innerHTML = parts.join('');
}

async function loadAll(force) {
  if (R.loading) return;
  R.loading = true;
  summary();
  const msg = R.el.querySelector('.rv-msg');
  msg.hidden = false; msg.className = 'rv-msg msg'; msg.textContent = 'טוען מכ״ם…';
  await fetchFrames(force);
  if (!R.frames?.length) { msg.className = 'rv-msg msg err'; msg.textContent = R.err || 'אין תמונות מכ״ם זמינות'; R.loading = false; return; }
  radarLayers();
  const ok = await computeMotion();
  if (!ok) { msg.className = 'rv-msg msg err'; msg.textContent = 'תמונות המכ״ם לא נטענו'; } else msg.hidden = true;
  R.loading = false;
  summary(); drawOverlay();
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
      <button type="button" class="rv-tool rv-home-btn" aria-label="חזרה לנקודה"><span class="rv-home"></span></button>
      <p class="rv-msg msg" hidden></p>
    </div>
    <div class="rv-controls">
      <button type="button" class="btn quiet rv-play" aria-pressed="false">נגן</button>
      <input type="range" class="rv-slider" min="0" max="12" step="1" value="12" aria-label="זמן">
      <button type="button" class="btn quiet rv-reload">רענן</button>
    </div>`;
}

export function showRadar(panel, loc, helpBtn = '') {
  if (!loc) { if (R.map) { R.map.remove(); R.map = null; } panel.innerHTML = '<div class="empty"><p>בחר מיקום כדי לראות מכ״ם</p></div>'; R.el = null; return; }
  if (!Lf()) { panel.innerHTML = '<p class="msg err">ספריית המפה לא נטענה</p>'; return; }
  if (R.el !== panel || !panel.querySelector('.rv-map') || !R.map) {
    if (R.map) { R.map.remove(); R.map = null; }
    panel.innerHTML = radarPanelHTML(helpBtn);
    R.el = panel;
    const box = panel.querySelector('.rv-map');
    box.style.height = Math.round(Math.min(Math.max(box.clientWidth * 1.15, 320), window.innerHeight * 0.65)) + 'px';
    R.map = Lf().map(box, { zoomSnap: 0.5, minZoom: 3, maxZoom: 12, worldCopyJump: true }).setView([loc.lat, loc.lon], DEFAULT_Z);
    R.map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a>');
    setBase('osm');
    panel.querySelector('.rv-play').addEventListener('click', () => (R.timer ? stop() : play()));
    panel.querySelector('.rv-slider').addEventListener('input', e => { stop(); showFrame(+e.target.value); });
    panel.querySelector('.rv-reload').addEventListener('click', () => { stop(); R.an.clear(); loadAll(true); });
    panel.querySelector('.rv-home-btn').addEventListener('click', () => R.map.setView([R.loc.lat, R.loc.lon], DEFAULT_Z));
    R.layers = []; R.cover = null; R.overlay = null; R.loc = null;
  }
  R.map.invalidateSize();
  const moved = !R.loc || R.loc.lat !== loc.lat || R.loc.lon !== loc.lon;
  R.loc = loc;
  const stale = Date.now() - R.fetchedAt > 5 * 60e3;
  if (moved) { R.map.setView([loc.lat, loc.lon], DEFAULT_Z); R.motion = R.near = null; }
  if (moved || !R.layers.length || stale) loadAll(stale);
  else { summary(); drawOverlay(); }
}

export function resetRadar() { stop(); R.an.clear(); R.motion = R.near = null; }
export function radarState() { return R; }
