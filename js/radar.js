// Radar tab: RainViewer past radar (free tier: 13 frames over 2 h, radar zoom ≤ 7, no nowcast) drawn as an
// overlay on an OpenStreetMap basemap, with pan / pinch zoom, distance rings around the point, animation, and an
// estimate of where the rain is moving.
// What leaves the browser: tile coordinates only (RainViewer and OpenStreetMap), never the point itself.
import { lonLatToPx, kmPerPx, echoGrid, bestShift, motionFrom, nearestEcho, compassHe, dropPersistent } from './logic.js';

const MAPS_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const OSM = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
const RADAR_MAX_Z = 7, MIN_Z = 4, MAX_Z = 11, DEFAULT_Z = 7;
const AN = { z: 6, w: 512, h: 512 }; // fixed analysis window for motion, independent of what the map shows

const R = {
  loc: null, frames: null, host: null, fetchedAt: 0, idx: 0, timer: null, err: null, loading: false,
  zf: DEFAULT_Z, center: null, el: null, w: 0, h: 0, motion: null, near: null, cell: 1, cellKm: 4, an: new Map(),
};
const imgCache = new Map();
let raf = 0;

function redrawSoon() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); }

// Load an image once. Radar tiles are loaded with CORS so the analysis canvases stay readable.
// OSM tiles send the page origin as Referer, which the OSM tile usage policy asks browsers to send.
function img(url, { cors = false, referrer = 'no-referrer' } = {}) {
  let e = imgCache.get(url);
  if (!e) {
    const im = new Image();
    if (cors) im.crossOrigin = 'anonymous';
    im.referrerPolicy = referrer;
    e = { im, ok: false, done: false, p: null };
    e.p = new Promise(res => {
      im.onload = () => { e.ok = true; e.done = true; redrawSoon(); res(e); };
      im.onerror = () => { e.done = true; res(e); };
    });
    im.src = url;
    imgCache.set(url, e);
  }
  return e;
}
const radarUrl = (path, z, x, y) => `${R.host}${path}/256/${z}/${x}/${y}/2/1_1.png`;
const coverUrl = (z, x, y) => `${R.host}/v2/coverage/0/256/${z}/${x}/${y}/0/0_0.png`;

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

// ---------- map geometry ----------
function toScreen(lat, lon) {
  const p = lonLatToPx(lat, lon, R.zf), c = lonLatToPx(R.center.lat, R.center.lon, R.zf);
  return { x: p.x - c.x + R.w / 2, y: p.y - c.y + R.h / 2 };
}
function fromWorld(x, y, z) { // world px at zoom z -> lat/lon
  const n = 256 * 2 ** z;
  return { lon: x / n * 360 - 180, lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI };
}
function panBy(dx, dy) {
  const c = lonLatToPx(R.center.lat, R.center.lon, R.zf);
  const n = 256 * 2 ** R.zf;
  R.center = fromWorld(((c.x - dx) % n + n) % n, Math.max(0, Math.min(n, c.y - dy)), R.zf);
}
function zoomAt(newZ, sx, sy) { // keep the map point under (sx, sy) fixed
  newZ = Math.max(MIN_Z, Math.min(MAX_Z, newZ));
  const c = lonLatToPx(R.center.lat, R.center.lon, R.zf);
  const wx = c.x + sx - R.w / 2, wy = c.y + sy - R.h / 2, k = 2 ** (newZ - R.zf);
  R.center = fromWorld(wx * k - (sx - R.w / 2), wy * k - (sy - R.h / 2), newZ);
  R.zf = newZ;
}

// Draw one tile layer at integer zoom zl, scaled to the fractional map zoom.
function layer(ctx, zl, urlOf, opts, alpha = 1) {
  const s = 2 ** (R.zf - zl), n = 2 ** zl;
  const c = lonLatToPx(R.center.lat, R.center.lon, zl);
  const x0 = c.x - R.w / 2 / s, y0 = c.y - R.h / 2 / s, ts = 256 * s;
  ctx.globalAlpha = alpha;
  for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + R.h / s) / 256); ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + R.w / s) / 256); tx++) {
      const e = img(urlOf(zl, ((tx % n) + n) % n, ty), opts);
      if (e.ok) ctx.drawImage(e.im, Math.round((tx * 256 - x0) * s), Math.round((ty * 256 - y0) * s), Math.ceil(ts) + 1, Math.ceil(ts) + 1);
    }
  }
  ctx.globalAlpha = 1;
}

function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function isDark() { return css('--bg').toLowerCase() === '#141414'; }

function halo(ctx, text, x, y, align) {
  ctx.textAlign = align; ctx.lineWidth = 3; ctx.strokeStyle = css('--surface'); ctx.strokeText(text, x, y);
  ctx.fillStyle = css('--text-2'); ctx.fillText(text, x, y); ctx.textAlign = 'left';
}

function draw() {
  if (!R.el || !R.center || !R.w) return;
  const canvas = R.el.querySelector('canvas.rv-canvas');
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  if (canvas.width !== Math.round(R.w * dpr) || canvas.height !== Math.round(R.h * dpr)) {
    canvas.width = Math.round(R.w * dpr); canvas.height = Math.round(R.h * dpr);
    canvas.style.width = R.w + 'px'; canvas.style.height = R.h + 'px';
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = css('--rv-bg'); ctx.fillRect(0, 0, R.w, R.h);

  // basemap, desaturated so the radar colors carry the meaning (dark mode: inverted)
  ctx.filter = isDark() ? 'grayscale(1) invert(1) brightness(0.85) contrast(0.9)' : 'grayscale(1) brightness(1.06) contrast(0.85)';
  layer(ctx, Math.max(0, Math.min(19, Math.round(R.zf))), OSM, { referrer: 'strict-origin-when-cross-origin' });
  ctx.filter = 'none';

  if (R.frames?.length) {
    const zr = Math.min(RADAR_MAX_Z, Math.round(R.zf));
    layer(ctx, zr, coverUrl, { cors: true }, 0.18);
    const f = R.frames[R.idx];
    if (f) layer(ctx, zr, (z, x, y) => radarUrl(f.path, z, x, y), { cors: true }, 0.85);
  }

  if (R.loc) {
    const p = toScreen(R.loc.lat, R.loc.lon), kmpp = kmPerPx(R.loc.lat, R.zf), ink = css('--text-2');
    ctx.font = '12px ' + css('--font');
    for (const km of [25, 50, 100, 200, 400]) {
      const r = km / kmpp;
      if (r < 22 || r > Math.max(R.w, R.h) * 1.2) continue;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = ink; ctx.globalAlpha = 0.5; ctx.lineWidth = 1; ctx.setLineDash([3, 4]); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
      halo(ctx, km + ' ק״מ', p.x + r * 0.71 + 3, p.y + r * 0.71 + 12, 'left'); // lower-right: clear of the buttons and the time chip
    }
    if (R.motion && R.motion.kmh >= 5) {
      const len = Math.max(30, Math.min(Math.min(R.w, R.h) / 3, R.motion.kmh * 0.5 / kmpp));
      const a = R.motion.bearing * Math.PI / 180, ex = p.x + Math.sin(a) * len, ey = p.y - Math.cos(a) * len;
      ctx.lineCap = 'round';
      for (const [col, wdt] of [[css('--surface'), 6], [css('--accent'), 3]]) {
        const head = 12 + wdt - 3;
        ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = wdt;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(ex, ey); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(ex + Math.sin(a) * (wdt - 3), ey - Math.cos(a) * (wdt - 3));
        ctx.lineTo(ex - Math.sin(a - 0.45) * head, ey + Math.cos(a - 0.45) * head);
        ctx.lineTo(ex - Math.sin(a + 0.45) * head, ey + Math.cos(a + 0.45) * head); ctx.closePath(); ctx.fill();
      }
    }
    ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2); ctx.fillStyle = css('--surface'); ctx.fill();
    ctx.beginPath(); ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2); ctx.fillStyle = css('--text'); ctx.fill();
  }

  const f = R.frames?.[R.idx], t = R.el.querySelector('.rv-time');
  if (t && f) {
    const d = new Date(f.time * 1000), ago = Math.max(0, Math.round((Date.now() - d) / 60000));
    t.innerHTML = `<bdi dir="ltr">${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}</bdi> · לפני ${ago} דק׳`;
  }
  const s = R.el.querySelector('.rv-slider');
  if (s && R.frames) { s.max = R.frames.length - 1; s.value = R.idx; }
}

// ---------- motion analysis on a fixed window around the point ----------
async function analysisCanvas(path) {
  const key = path + '|' + R.loc.lat + ',' + R.loc.lon;
  if (R.an.has(key)) return R.an.get(key);
  const c = lonLatToPx(R.loc.lat, R.loc.lon, AN.z), ox = c.x - AN.w / 2, oy = c.y - AN.h / 2, n = 2 ** AN.z;
  const jobs = [];
  for (let ty = Math.floor(oy / 256); ty <= Math.floor((oy + AN.h) / 256); ty++) for (let tx = Math.floor(ox / 256); tx <= Math.floor((ox + AN.w) / 256); tx++) {
    if (ty >= 0 && ty < n) jobs.push(img(radarUrl(path, AN.z, ((tx % n) + n) % n, ty), { cors: true }).p.then(e => ({ e, tx, ty })));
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
  R.cell = cell; R.cellKm = cell * kmpp;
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
  const m = R.motion, n = R.near, parts = [];
  if (!n) parts.push('<p class="rv-big">אין גשם במכ״ם עד כ-500 ק״מ מהנקודה</p>');
  else {
    const km = Math.round(n.d * R.cellKm);
    parts.push(km <= 4 ? '<p class="rv-big">יש הד גשם מעל הנקודה עכשיו</p>' : `<p class="rv-big">הגשם הקרוב: <bdi dir="ltr">${km}</bdi> ק״מ, בכיוון ${compassHe(n.bearing)}</p>`);
  }
  if (m && m.kmh >= 5) parts.push(`<p>הגשם נע לכיוון <b>${compassHe(m.bearing)}</b>, בערך <bdi dir="ltr">${Math.round(m.kmh / 5) * 5}</bdi> קמ״ש</p>`);
  else if (m) parts.push('<p>הגשם כמעט לא זז (פחות מ-5 קמ״ש). כנראה גשם שמתפתח ונחלש במקום</p>');
  else if (n) parts.push('<p class="muted">אין מספיק הדים כדי לחשב כיוון תנועה</p>');
  out.innerHTML = parts.join('');
}

async function loadAll(force) {
  if (R.loading) return;
  R.loading = true;
  const msg = R.el.querySelector('.rv-msg');
  msg.hidden = false; msg.className = 'rv-msg msg'; msg.textContent = 'טוען מכ״ם…';
  await fetchFrames(force);
  if (!R.frames?.length) { msg.className = 'rv-msg msg err'; msg.textContent = R.err || 'אין תמונות מכ״ם זמינות'; R.loading = false; draw(); return; }
  R.idx = R.frames.length - 1;
  draw();
  const ok = await computeMotion();
  if (!ok) { msg.className = 'rv-msg msg err'; msg.textContent = 'תמונות המכ״ם לא נטענו (שגיאת רשת)'; } else msg.hidden = true;
  summary(); draw();
  R.loading = false;
}

function stop() { clearTimeout(R.timer); R.timer = null; const b = R.el?.querySelector('.rv-play'); if (b) { b.textContent = 'נגן'; b.setAttribute('aria-pressed', 'false'); } }
function play() {
  stop();
  if (!R.frames?.length) return;
  const b = R.el.querySelector('.rv-play'); b.textContent = 'עצור'; b.setAttribute('aria-pressed', 'true');
  const step = () => {
    R.idx = (R.idx + 1) % R.frames.length;
    draw();
    R.timer = setTimeout(step, R.idx === R.frames.length - 1 ? 1500 : 450); // pause on the latest frame
  };
  R.timer = setTimeout(step, 300);
}

// ---------- gestures: drag to pan, pinch / wheel / buttons to zoom ----------
function bindGestures(canvas) {
  const pts = new Map();
  let pinch = null;
  const local = e => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, local(e)); pinch = null; });
  canvas.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId), cur = local(e);
    pts.set(e.pointerId, cur);
    if (pts.size === 1) { panBy(cur.x - prev.x, cur.y - prev.y); redrawSoon(); return; }
    const [a, b] = [...pts.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if (pinch && d > 0 && pinch.d > 0) { panBy(mx - pinch.mx, my - pinch.my); zoomAt(R.zf + Math.log2(d / pinch.d), mx, my); redrawSoon(); }
    pinch = { d, mx, my };
  });
  const end = e => { pts.delete(e.pointerId); pinch = null; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', e => { e.preventDefault(); const p = local(e); zoomAt(R.zf - Math.sign(e.deltaY) * 0.5, p.x, p.y); redrawSoon(); }, { passive: false });
  canvas.addEventListener('dblclick', e => { const p = local(e); zoomAt(R.zf + 1, p.x, p.y); redrawSoon(); });
}

export function radarPanelHTML() {
  return `
    <div class="rv-summary" aria-live="polite"></div>
    <div class="rv-plot">
      <canvas class="rv-canvas" role="img" aria-label="מכ״ם גשם על מפה סביב הנקודה"></canvas>
      <div class="rv-time-chip"><span class="rv-time"></span></div>
      <div class="rv-tools">
        <button type="button" class="rv-tool" data-act="in" aria-label="התקרב">+</button>
        <button type="button" class="rv-tool" data-act="out" aria-label="התרחק">−</button>
        <button type="button" class="rv-tool" data-act="home" aria-label="חזרה לנקודה"><span class="rv-home"></span></button>
      </div>
      <div class="rv-attr">© <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap</a> · <a href="https://www.rainviewer.com/" rel="noopener noreferrer">RainViewer</a></div>
      <p class="rv-msg msg" hidden></p>
    </div>
    <div class="rv-controls">
      <button type="button" class="btn quiet rv-play" aria-pressed="false">נגן</button>
      <input type="range" class="rv-slider" min="0" max="12" step="1" value="12" aria-label="זמן">
      <button type="button" class="btn quiet rv-reload">רענן</button>
    </div>
    <p class="muted small">השעתיים האחרונות, תמונה כל 10 דקות. זו לא תחזית: החץ מראה לאן ההדים זזו בשעה האחרונה, ולשם הם כנראה ימשיכו בטווח הקצר. גרור להזזה, צבוט לזום. אזור כהה = מחוץ לכיסוי המכ״ם. מעל זום 7 המכ״ם מוגדל ולכן מטושטש</p>`;
}

function size() {
  const plot = R.el.querySelector('.rv-plot');
  R.w = Math.round(plot.clientWidth);
  R.h = Math.round(Math.min(Math.max(R.w * 1.15, 320), window.innerHeight * 0.68));
}

export function showRadar(panel, loc) {
  if (!loc) { panel.innerHTML = '<div class="empty"><p>הזן קואורדינטות כדי לראות מכ״ם</p></div>'; R.el = null; return; }
  if (R.el !== panel || !panel.querySelector('canvas')) {
    panel.innerHTML = radarPanelHTML();
    R.el = panel;
    bindGestures(panel.querySelector('canvas'));
    panel.querySelector('.rv-play').addEventListener('click', () => (R.timer ? stop() : play()));
    panel.querySelector('.rv-slider').addEventListener('input', e => { stop(); R.idx = +e.target.value; draw(); });
    panel.querySelector('.rv-reload').addEventListener('click', () => { stop(); R.an.clear(); loadAll(true); });
    panel.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.act === 'home') { R.center = { ...R.loc }; R.zf = DEFAULT_Z; }
      else zoomAt(R.zf + (b.dataset.act === 'in' ? 1 : -1), R.w / 2, R.h / 2);
      draw();
    }));
  }
  const moved = !R.loc || R.loc.lat !== loc.lat || R.loc.lon !== loc.lon;
  R.loc = loc;
  if (moved || !R.center) { R.center = { ...loc }; R.zf = DEFAULT_Z; }
  size();
  if (moved || !R.frames || Date.now() - R.fetchedAt > 5 * 60e3) loadAll(false);
  else { summary(); draw(); }
}

export function resetRadar() { stop(); R.an.clear(); R.motion = R.near = null; R.loc = null; R.center = null; }
export function radarState() { return R; }

window.addEventListener('resize', () => { if (R.el && R.el.offsetParent) { size(); draw(); } });
