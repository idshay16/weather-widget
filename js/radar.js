// Radar tab: RainViewer past radar (free tier: 13 frames over 2 h, zoom ≤ 7, no nowcast), drawn on a canvas
// around the chosen point, with distance rings, animation and an estimate of where the rain is moving.
// Only tile coordinates reach RainViewer (an area of hundreds of km), never the point itself.
import { lonLatToPx, kmPerPx, echoGrid, bestShift, motionFrom, nearestEcho, compassHe, dropPersistent } from './logic.js';

const MAPS_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const ZOOMS = [{ z: 5, name: 'רחוק' }, { z: 6, name: 'בינוני' }, { z: 7, name: 'קרוב' }];

const R = { loc: null, frames: null, host: null, fetchedAt: 0, z: 7, idx: 0, timer: null, comp: new Map(), motion: null, near: null, el: null, size: null, err: null, loading: false };
const imgCache = new Map();

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function loadImg(url) {
  if (!imgCache.has(url)) {
    imgCache.set(url, new Promise(res => {
      const im = new Image();
      im.crossOrigin = 'anonymous'; // tiles send Access-Control-Allow-Origin: *, so pixels stay readable
      im.referrerPolicy = 'no-referrer';
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = url;
    }));
  }
  return imgCache.get(url);
}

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

function view() {
  const W = R.size.w, H = R.size.h, c = lonLatToPx(R.loc.lat, R.loc.lon, R.z);
  return { W, H, ox: c.x - W / 2, oy: c.y - H / 2, km: kmPerPx(R.loc.lat, R.z) };
}

function tilesFor(v) {
  const n = 2 ** R.z, out = [];
  for (let ty = Math.floor(v.oy / 256); ty <= Math.floor((v.oy + v.H) / 256); ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = Math.floor(v.ox / 256); tx <= Math.floor((v.ox + v.W) / 256); tx++) out.push({ tx, ty, x: ((tx % n) + n) % n });
  }
  return out;
}

// One frame -> offscreen canvas at 1 CSS px per map px.
async function compose(path) {
  const key = path + '|' + R.z + '|' + R.size.w + 'x' + R.size.h + '|' + R.loc.lat + ',' + R.loc.lon;
  if (R.comp.has(key)) return R.comp.get(key);
  const v = view();
  const cv = document.createElement('canvas');
  cv.width = v.W; cv.height = v.H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const ims = await Promise.all(tilesFor(v).map(t => loadImg(`${R.host}${path}/256/${R.z}/${t.x}/${t.ty}/2/1_1.png`).then(im => ({ t, im }))));
  for (const { t, im } of ims) if (im) ctx.drawImage(im, t.tx * 256 - v.ox, t.ty * 256 - v.oy);
  const out = { cv, ok: ims.some(x => x.im) };
  R.comp.set(key, out);
  return out;
}

async function coverage() {
  const v = view();
  const cv = document.createElement('canvas');
  cv.width = v.W; cv.height = v.H;
  const ctx = cv.getContext('2d');
  const ims = await Promise.all(tilesFor(v).map(t => loadImg(`${R.host}/v2/coverage/0/256/${R.z}/${t.x}/${t.ty}/0/0_0.png`).then(im => ({ t, im }))));
  for (const { t, im } of ims) if (im) ctx.drawImage(im, t.tx * 256 - v.ox, t.ty * 256 - v.oy);
  return cv;
}

function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

let covCanvas = null;
function draw() {
  const canvas = R.el.querySelector('canvas.rv-canvas');
  if (!canvas || !R.frames?.length) return;
  const v = view(), dpr = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(v.W * dpr); canvas.height = Math.round(v.H * dpr);
  canvas.style.width = v.W + 'px'; canvas.style.height = v.H + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = css('--rv-bg'); ctx.fillRect(0, 0, v.W, v.H);
  if (covCanvas) { ctx.globalAlpha = 0.22; ctx.drawImage(covCanvas, 0, 0); ctx.globalAlpha = 1; }
  const f = R.frames[R.idx], comp = f && R.comp.get(f.path + '|' + R.z + '|' + v.W + 'x' + v.H + '|' + R.loc.lat + ',' + R.loc.lon);
  if (comp) { ctx.imageSmoothingEnabled = true; ctx.drawImage(comp.cv, 0, 0); }
  const cx = v.W / 2, cy = v.H / 2, ink = css('--text-2'), muted = css('--muted');
  // distance rings
  ctx.font = '12px ' + css('--font');
  ctx.textAlign = 'left';
  for (const km of [25, 50, 100, 200, 400]) {
    const r = km / v.km;
    if (r < 18 || r > Math.max(v.W, v.H) * 0.75) continue;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = ink; ctx.globalAlpha = 0.35; ctx.lineWidth = 1; ctx.setLineDash([3, 4]); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    ctx.fillStyle = muted; ctx.textAlign = 'right'; ctx.fillText(km + ' ק״מ', cx - r * 0.71 - 3, cy - r * 0.71 - 3); ctx.textAlign = 'left';
  }
  // motion arrow: where rain at the point would be in 30 minutes
  if (R.motion && R.motion.kmh >= 5) {
    const len = Math.max(28, Math.min(v.W / 3, R.motion.kmh * 0.5 / v.km));
    const a = R.motion.bearing * Math.PI / 180, ex = cx + Math.sin(a) * len, ey = cy - Math.cos(a) * len;
    ctx.strokeStyle = css('--accent'); ctx.fillStyle = css('--accent'); ctx.lineWidth = 3; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ex, ey);
    ctx.lineTo(ex - Math.sin(a - 0.45) * 12, ey + Math.cos(a - 0.45) * 12); ctx.lineTo(ex - Math.sin(a + 0.45) * 12, ey + Math.cos(a + 0.45) * 12); ctx.closePath(); ctx.fill();
  }
  // the point
  ctx.beginPath(); ctx.arc(cx, cy, 6, 0, Math.PI * 2); ctx.fillStyle = css('--surface'); ctx.fill();
  ctx.beginPath(); ctx.arc(cx, cy, 4, 0, Math.PI * 2); ctx.fillStyle = css('--text'); ctx.fill();
  // north
  ctx.fillStyle = ink; ctx.textAlign = 'center'; ctx.font = '500 13px ' + css('--font');
  ctx.fillText('צ', v.W - 18, 22);
  ctx.beginPath(); ctx.moveTo(v.W - 18, 28); ctx.lineTo(v.W - 22, 38); ctx.lineTo(v.W - 14, 38); ctx.closePath(); ctx.fill();
  // time
  const t = R.el.querySelector('.rv-time');
  if (t && f) {
    const d = new Date(f.time * 1000), ago = Math.round((Date.now() - d) / 60000);
    t.innerHTML = `<bdi dir="ltr">${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}</bdi> · לפני ${ago} דק׳`;
  }
  const s = R.el.querySelector('.rv-slider');
  if (s) s.value = R.idx;
}

function summary() {
  const out = R.el.querySelector('.rv-summary');
  if (!out) return;
  const m = R.motion, n = R.near, v = view();
  const parts = [];
  if (!n) parts.push('<p class="rv-big">אין גשם במכ״ם בתחום המוצג</p>');
  else {
    const km = Math.round(n.d * R.cell * v.km);
    parts.push(km <= 3 ? '<p class="rv-big">יש הד גשם מעל הנקודה עכשיו</p>' : `<p class="rv-big">הגשם הקרוב: <bdi dir="ltr">${km}</bdi> ק״מ, בכיוון ${compassHe(n.bearing)}</p>`);
  }
  if (m && m.kmh >= 5) parts.push(`<p>הגשם נע לכיוון <b>${compassHe(m.bearing)}</b>, בערך <bdi dir="ltr">${Math.round(m.kmh / 5) * 5 || Math.round(m.kmh)}</bdi> קמ״ש</p>`);
  else if (m) parts.push('<p>הגשם כמעט לא זז (פחות מ-5 קמ״ש). כנראה גשם שמתפתח ונחלש במקום</p>');
  else if (n) parts.push('<p class="muted">אין מספיק הדים כדי לחשב כיוון תנועה</p>');
  out.innerHTML = parts.join('');
}

// Shifts over 60 minutes (frames 6 apart), on a grid whose cell is ~4 km at every zoom, so a 30 km/h
// system moves ~7 cells: enough to measure, unlike 30 minutes on a coarse grid (which rounds to 0).
async function computeMotion() {
  const v = view(), key = f => f.path + '|' + R.z + '|' + v.W + 'x' + v.H + '|' + R.loc.lat + ',' + R.loc.lon;
  const RMAX = 30, cell = Math.max(1, Math.ceil(120 / (RMAX * v.km))); // up to 120 km/h
  R.cell = cell;
  const raw = R.frames.map(f => { const c = R.comp.get(key(f)); return c && c.ok ? echoGrid(c.cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, v.W, v.H).data, v.W, v.H, cell) : null; });
  const grids = dropPersistent(raw);
  const last = grids.length - 1, shifts = [];
  for (const end of [last, last - 3, last - 6]) if (end - 6 >= 0 && grids[end] && grids[end - 6]) shifts.push(bestShift(grids[end - 6], grids[end], RMAX));
  R.motion = motionFrom(shifts, cell * v.km, 60);
  const g = raw[last]; // nearest echo uses every echo, clutter included
  R.near = g && g.n ? nearestEcho(g, g.gw / 2, g.gh / 2) : null;
}

async function loadAll(force) {
  if (R.loading) return;
  R.loading = true;
  const msg = R.el.querySelector('.rv-msg');
  msg.hidden = false; msg.className = 'rv-msg msg'; msg.textContent = 'טוען מכ״ם…';
  await fetchFrames(force);
  if (!R.frames?.length) { msg.className = 'rv-msg msg err'; msg.textContent = R.err || 'אין תמונות מכ״ם זמינות'; R.loading = false; return; }
  const plot = R.el.querySelector('.rv-plot');
  const w = Math.round(plot.clientWidth);
  R.size = { w, h: Math.round(Math.min(w, 480)) };
  covCanvas = await coverage();
  const comps = await Promise.all(R.frames.map(f => compose(f.path)));
  R.idx = R.frames.length - 1;
  const slider = R.el.querySelector('.rv-slider');
  slider.max = R.frames.length - 1;
  if (!comps.some(c => c.ok)) { msg.className = 'rv-msg msg err'; msg.textContent = 'תמונות המכ״ם לא נטענו (שגיאת רשת)'; }
  else msg.hidden = true;
  await computeMotion();
  summary(); draw();
  R.loading = false;
}

function stop() { clearInterval(R.timer); R.timer = null; const b = R.el?.querySelector('.rv-play'); if (b) { b.textContent = 'נגן'; b.setAttribute('aria-pressed', 'false'); } }
function play() {
  stop();
  if (!R.frames?.length) return;
  const b = R.el.querySelector('.rv-play'); b.textContent = 'עצור'; b.setAttribute('aria-pressed', 'true');
  R.timer = setInterval(() => {
    R.idx = (R.idx + 1) % R.frames.length;
    draw();
    if (R.idx === R.frames.length - 1) { clearInterval(R.timer); R.timer = setTimeout(play, 1200); } // pause on the latest frame
  }, 450);
}

export function radarPanelHTML() {
  return `
    <div class="rv-summary" aria-live="polite"></div>
    <div class="seg rv-zoom" role="group" aria-label="טווח">${ZOOMS.map(z => `<button type="button" data-z="${z.z}" aria-pressed="${z.z === R.z}">${z.name}</button>`).join('')}</div>
    <div class="rv-plot"><canvas class="rv-canvas" role="img" aria-label="מכ״ם גשם סביב הנקודה"></canvas><p class="rv-msg msg" hidden></p></div>
    <div class="rv-controls">
      <button type="button" class="btn quiet rv-play" aria-pressed="false">נגן</button>
      <input type="range" class="rv-slider" min="0" max="12" step="1" value="12" aria-label="זמן">
      <span class="rv-time muted small"></span>
    </div>
    <button type="button" class="btn quiet rv-reload">רענן מכ״ם</button>
    <p class="muted small">השעתיים האחרונות, תמונה כל 10 דקות. זו לא תחזית: החץ מראה לאן ההדים זזו, ולשם הם כנראה ימשיכו בטווח הקצר. אזור כהה = מחוץ לכיסוי המכ״ם. מכ״ם: <a href="https://www.rainviewer.com/" rel="noopener noreferrer">RainViewer</a></p>`;
}

export function showRadar(panel, loc) {
  if (!loc) { panel.innerHTML = '<div class="empty"><p>הזן קואורדינטות כדי לראות מכ״ם</p></div>'; R.el = null; return; }
  if (R.el !== panel || !panel.querySelector('canvas')) {
    panel.innerHTML = radarPanelHTML();
    R.el = panel;
    panel.querySelector('.rv-play').addEventListener('click', () => (R.timer ? stop() : play()));
    panel.querySelector('.rv-slider').addEventListener('input', e => { stop(); R.idx = +e.target.value; draw(); });
    panel.querySelector('.rv-reload').addEventListener('click', () => { stop(); R.comp.clear(); loadAll(true); });
    panel.querySelectorAll('[data-z]').forEach(b => b.addEventListener('click', () => {
      R.z = +b.dataset.z; panel.querySelectorAll('[data-z]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      stop(); loadAll(false);
    }));
  }
  const moved = !R.loc || R.loc.lat !== loc.lat || R.loc.lon !== loc.lon;
  R.loc = loc;
  if (moved || !R.size || R.size.w !== Math.round(panel.querySelector('.rv-plot').clientWidth)) loadAll(false);
  else { summary(); draw(); }
}

export function resetRadar() { stop(); R.comp.clear(); R.motion = R.near = null; R.loc = null; }
export function radarState() { return R; }
