// Interactive SVG charts drawn at the container's real pixel width, so text stays legible on a phone.
// One y-axis per chart. Crosshair + tooltip on pointer/touch drag; vertical page scroll still works.
//
// cfg: { times: ['YYYY-MM-DDTHH:MM'], height, y: {min, max, fmt, unit, floor0, refs:[{v, label}]},
//        series: [{ name, type: 'line'|'bars'|'band', cls, vals, lo, hi, width, dash, noLegend, noTip }],
//        tip: i => [{name, value, cls}] (optional override), legend: true }

const registry = new Map();
let seq = 0;
const NS = 'http://www.w3.org/2000/svg';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function chart(cfg) {
  const id = 'cf' + (++seq);
  registry.set(id, cfg);
  const legend = cfg.legend === false ? '' : cfg.series.filter(s => !s.noLegend).length >= 2
    ? `<ul class="cf-legend">${cfg.series.filter(s => !s.noLegend).map(s => `<li><span class="sw ${s.type === 'line' ? 'sw-line' : 'sw-fill'} ${esc(s.cls)}${s.dash ? ' sw-dash' : ''}"></span>${esc(s.name)}</li>`).join('')}</ul>` : '';
  return `<figure class="cf" id="${id}">${legend}<div class="cf-plot"></div><div class="cf-tip" hidden></div></figure>`;
}

export function resetCharts() { registry.clear(); }

function niceStep(range, target) {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

const DAY = new Intl.DateTimeFormat('he-IL', { weekday: 'short', timeZone: 'UTC' });

function el(name, attrs, parent) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function extent(cfg) {
  let lo = Infinity, hi = -Infinity;
  for (const s of cfg.series) for (const a of [s.vals, s.lo, s.hi]) if (a) for (const v of a) if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  for (const r of cfg.y?.refs || []) { lo = Math.min(lo, r.v); hi = Math.max(hi, r.v); }
  if (!Number.isFinite(lo)) return null;
  if (cfg.y?.floor0 || cfg.series.some(s => s.type === 'bars')) lo = Math.min(0, lo);
  if (cfg.y?.min != null) lo = cfg.y.min;
  if (cfg.y?.max != null) hi = cfg.y.max;
  if (cfg.y?.minSpan && hi - lo < cfg.y.minSpan) hi = lo + cfg.y.minSpan;
  if (hi === lo) hi = lo + 1;
  return [lo, hi];
}

function draw(fig) {
  const cfg = registry.get(fig.id);
  const plot = fig.querySelector('.cf-plot');
  const W = Math.round(plot.clientWidth);
  if (!cfg || W < 50) return false;
  plot.textContent = '';
  const n = cfg.times.length, H = cfg.height || 200;
  const ext = extent(cfg);
  if (!n || !ext) { plot.innerHTML = '<p class="cf-empty">אין נתונים לגרף</p>'; return true; }
  const fmt = cfg.y?.fmt || (v => String(v));
  const step = niceStep(ext[1] - ext[0], H < 160 ? 3 : 4);
  const y0 = Math.floor(ext[0] / step) * step, y1 = Math.ceil(ext[1] / step) * step;
  const yTicks = [];
  for (let v = y0; v <= y1 + 1e-9; v += step) yTicks.push(+v.toFixed(6));
  const labelW = Math.max(...yTicks.map(v => fmt(v).length)) * 7.5 + 12;
  const pad = { l: labelW, r: 8, t: 8, b: 26 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const slot = pw / n;
  const x = i => pad.l + slot * (i + 0.5);
  const y = v => pad.t + ph - (v - y0) / (y1 - y0) * ph;
  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'cf-svg', role: 'img', 'aria-label': cfg.label || '' }, plot);

  // grid and y labels
  for (const v of yTicks) {
    el('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 && y0 < 0 ? 'cf-zero' : 'cf-grid' }, svg);
    const t = el('text', { x: pad.l - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'cf-tick' }, svg);
    t.textContent = fmt(v);
  }
  // x: day boundaries labeled, hour ticks where there is room. Day labels are placed first; an hour label that
  // would touch any placed label is skipped. Date and weekday are separate text elements, so the bidi algorithm
  // cannot reorder them ("1/12" then "ג׳" to its right reads "ג׳ 1/12" right to left).
  const hourEvery = slot * 6 >= 28 ? 6 : slot * 12 >= 28 ? 12 : 0;
  const placed = [];
  const free = (x1, x2) => x1 >= pad.l - 2 && x2 <= W - 2 && placed.every(([a, b]) => x2 + 6 < a || x1 > b + 6);
  const dayLabelAt = (t, xi, preferRight) => {
    const date = el('text', { x: 0, y: H - 8, class: 'cf-tick cf-daylabel' }, svg);
    date.textContent = +t.slice(8, 10) + '/' + +t.slice(5, 7);
    const wd = el('text', { x: 0, y: H - 8, class: 'cf-tick cf-daylabel' }, svg);
    wd.textContent = DAY.format(new Date(t + ':00Z')).replace(/^יום\s*/, '');
    const dw = date.getComputedTextLength() || 26, ww = wd.getComputedTextLength() || 12, total = dw + 4 + ww;
    for (const x0 of preferRight ? [xi + 4, xi - 4 - total] : [xi - 4 - total, xi + 4]) {
      if (free(x0, x0 + total)) {
        date.setAttribute('x', x0); wd.setAttribute('x', x0 + dw + 4);
        placed.push([x0, x0 + total]);
        return true;
      }
    }
    date.remove(); wd.remove();
    return false;
  };
  let anyDay = false;
  cfg.times.forEach((t, i) => {
    if (+t.slice(11, 13) !== 0) return;
    const xi = pad.l + slot * i;
    el('line', { x1: xi, x2: xi, y1: pad.t, y2: pad.t + ph, class: 'cf-day' }, svg);
    anyDay = dayLabelAt(t, xi, true) || anyDay;
  });
  if (!anyDay && n) dayLabelAt(cfg.times[0], pad.l - 2, true);
  if (hourEvery) cfg.times.forEach((t, i) => {
    const h = +t.slice(11, 13);
    if (h === 0 || h % hourEvery) return;
    const xi = pad.l + slot * i;
    if (!free(xi - 9, xi + 9)) return;
    placed.push([xi - 9, xi + 9]);
    const tx = el('text', { x: xi, y: H - 8, 'text-anchor': 'middle', class: 'cf-tick cf-muted' }, svg);
    tx.textContent = String(h).padStart(2, '0');
  });

  for (const r of cfg.y?.refs || []) {
    el('line', { x1: pad.l, x2: W - pad.r, y1: y(r.v), y2: y(r.v), class: 'cf-ref' }, svg);
    if (r.label) { const t = el('text', { x: W - pad.r - 2, y: y(r.v) - 4, 'text-anchor': 'end', class: 'cf-tick cf-muted' }, svg); t.textContent = r.label; }
  }

  // series
  for (const s of cfg.series) {
    if (s.type === 'band') {
      let d = '', seg = [];
      const flush = () => {
        if (seg.length > 1) d += 'M' + seg.map(i => `${x(i).toFixed(1)} ${y(s.hi[i]).toFixed(1)}`).join('L') + 'L' + seg.slice().reverse().map(i => `${x(i).toFixed(1)} ${y(s.lo[i]).toFixed(1)}`).join('L') + 'Z';
        seg = [];
      };
      let gap = 0; // bridge gaps of up to 3 hours (coarse-step series), break on longer ones
      for (let i = 0; i < n; i++) { if (s.lo[i] != null && s.hi[i] != null) { seg.push(i); gap = 0; } else if (++gap > 3) flush(); }
      flush();
      if (d) el('path', { d, class: 'cf-band ' + (s.cls || '') }, svg);
    } else if (s.type === 'bars') {
      const bw = Math.max(1, slot - (slot > 4 ? 2 : slot > 2 ? 1 : 0));
      const base = y(Math.max(0, y0));
      s.vals.forEach((v, i) => {
        if (v == null || v <= 0) return;
        const top = y(v), h = Math.max(1, base - top);
        el('rect', { x: (x(i) - bw / 2).toFixed(1), y: (base - h).toFixed(1), width: bw.toFixed(1), height: h.toFixed(1), rx: bw >= 6 ? 2 : 0, class: 'cf-bar ' + (s.cls || '') }, svg);
      });
    } else {
      let d = '', pen = false, gap = 0;
      s.vals.forEach((v, i) => { if (v == null) { if (++gap > 3) pen = false; return; } gap = 0; d += (pen ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1); pen = true; });
      if (d) el('path', { d, class: 'cf-line ' + (s.cls || '') + (s.dash ? ' cf-dash' : ''), 'stroke-width': s.width || null }, svg);
    }
  }

  // crosshair
  const cross = el('line', { x1: 0, x2: 0, y1: pad.t, y2: pad.t + ph, class: 'cf-cross', visibility: 'hidden' }, svg);
  const dots = cfg.series.filter(s => s.type === 'line' && !s.noTip && !s.thin).map(s => ({ s, c: el('circle', { r: 4, class: 'cf-dot ' + (s.cls || ''), visibility: 'hidden' }, svg) }));
  const tip = fig.querySelector('.cf-tip');
  const show = clientX => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.floor((clientX - r.left - pad.l) / slot)));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    for (const { s, c } of dots) {
      const v = s.vals[i];
      if (v == null) { c.setAttribute('visibility', 'hidden'); continue; }
      c.setAttribute('cx', x(i)); c.setAttribute('cy', y(v)); c.setAttribute('visibility', 'visible');
    }
    const rows = cfg.tip ? cfg.tip(i) : cfg.series.filter(s => !s.noTip).map(s => ({ name: s.name, cls: s.cls, type: s.type,
      value: s.type === 'band' ? (s.lo[i] == null ? null : fmt(s.lo[i]) + '–' + fmt(s.hi[i])) : s.vals[i] == null ? null : (s.tipFmt || fmt)(s.vals[i]) }));
    const t = cfg.times[i];
    tip.innerHTML = `<div class="cf-tip-time">${esc(DAY.format(new Date(t + ':00Z')))} ${esc(t.slice(11, 16))}</div>` + rows.map(rw =>
      `<div class="cf-tip-row"><span class="sw ${rw.type === 'line' ? 'sw-line' : 'sw-fill'} ${esc(rw.cls || '')}"></span><span class="cf-tip-name">${esc(rw.name)}</span><bdi dir="ltr" class="cf-tip-val">${rw.value == null ? '–' : esc(rw.value)}</bdi></div>`).join('');
    tip.hidden = false;
    const tw = tip.offsetWidth, fx = x(i);
    tip.style.left = Math.max(0, Math.min(W - tw, fx < W / 2 ? fx + 12 : fx - tw - 12)) + 'px';
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dots.forEach(d => d.c.setAttribute('visibility', 'hidden')); tip.hidden = true; };
  svg.addEventListener('pointerdown', e => show(e.clientX));
  svg.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) show(e.clientX); });
  svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hide(); });
  fig.tabIndex = 0;
  let ki = -1;
  fig.onkeydown = e => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) { if (e.key === 'Escape') hide(); return; }
    e.preventDefault();
    ki = Math.max(0, Math.min(n - 1, (ki < 0 ? 0 : ki + d)));
    const r = svg.getBoundingClientRect();
    show(r.left + x(ki));
  };
  return true;
}

// Draw every chart in visible panels. Charts in hidden panels wait until their tab is shown.
export function drawCharts(root = document) {
  for (const fig of root.querySelectorAll('figure.cf')) {
    if (fig.offsetParent === null) continue;
    draw(fig);
  }
}

let rt;
let lastW = 0;
window.addEventListener('resize', () => {
  if (Math.abs(window.innerWidth - lastW) < 8) return; // ignore mobile URL-bar height changes
  lastW = window.innerWidth;
  clearTimeout(rt); rt = setTimeout(() => drawCharts(), 150);
});
document.addEventListener('pointerdown', e => {
  if (e.target.closest && e.target.closest('figure.cf')) return;
  for (const t of document.querySelectorAll('.cf-tip:not([hidden])')) t.hidden = true;
  for (const c of document.querySelectorAll('.cf-cross, .cf-dot')) c.setAttribute('visibility', 'hidden');
});
