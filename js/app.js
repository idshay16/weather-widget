import * as L from './logic.js';
import { parseLocation } from './location.js';
import { chart, drawCharts, resetCharts } from './charts.js';
import { showRadar, resetRadar } from './radar.js';
import { FORECAST_MODELS, ENSEMBLE_MODELS, FORECAST_VARS, ENSEMBLE_VARS, PREV_VARS, PREV_LEADS, ICON_VIS_CUTOFF,
  HOSTS, RAIN_THRESHOLDS, VERIFY_DAYS, IMS_ENABLED } from './config.js';
import { keys, request, fetchModel, buildUrl, redact, clearCache, testKey, imsHeaders, host, statusText } from './api.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n1 = v => (v == null ? '–' : (Math.round(v * 10) / 10).toFixed(1));
const n0 = v => (v == null ? '–' : String(Math.round(v)));
const pct = v => (v == null ? '–' : Math.round(v) + '%');
const bdi = (s, ltr = false) => `<bdi${ltr ? ' dir="ltr"' : ''}>${s}</bdi>`;
const AGREE = { high: 'הסכמה גבוהה', medium: 'הסכמה בינונית', low: 'הסכמה נמוכה' };

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } },
};

const S = {
  loc: null, label: '', saved: [], tzOverride: '', elevation: '', noDownscale: false, cell: 'land',
  forecastDays: 7, pastDays: 1,
  fcSel: new Set(FORECAST_MODELS.map(m => m.id)), enSel: new Set(ENSEMBLE_MODELS.filter(m => !m.optional).map(m => m.key)),
  fc: new Map(), en: new Map(), log: [], coverage: new Map(), // per location, memory only
  invalid: new Set(store.get('invalidModels') || []), enIds: store.get('ensembleIds') || {},
  fog: { ...L.FOG_DEFAULTS }, verify: null, useWeights: false, useBias: false, win: 48, lastUpdate: null, busy: false,
  imported: [],
};

// ---------- location ----------
function setLocation(loc, label = '') {
  const changed = !S.loc || S.loc.lat !== loc.lat || S.loc.lon !== loc.lon;
  S.loc = loc; S.label = label;
  if (changed) { resetRadar(); clearCache(); S.fc.clear(); S.en.clear(); S.coverage.clear(); S.verify = null; S.log = []; S.lastUpdate = null; S.sens = null; }
  $('#loc-input').value = loc.lat + ', ' + loc.lon;
  $('#loc-label').value = label;
  $('#loc-msg').className = 'msg ok';
  $('#loc-msg').innerHTML = 'מיקום: ' + (label ? bdi(esc(label)) + ' · ' : '') + bdi(loc.lat + ', ' + loc.lon, true);
  updateCost();
  renderAll();
}

function applyLocationInput() {
  const r = parseLocation($('#loc-input').value);
  if (!r.ok) { $('#loc-msg').className = 'msg err'; $('#loc-msg').textContent = r.error; return; }
  setLocation({ lat: r.lat, lon: r.lon }, $('#loc-label').value.trim());
}

function renderSaved() {
  const sel = $('#saved');
  sel.innerHTML = '<option value="">מיקומים שמורים</option>' + S.saved.map((s, i) => `<option value="${i}">${esc(s.label || s.lat + ', ' + s.lon)}</option>`).join('');
  sel.hidden = !S.saved.length;
  $('#forget-loc').hidden = !S.saved.length;
}
function persistSaved() { if ($('#remember-loc').checked) store.set('savedLocations', S.saved); else store.del('savedLocations'); }

// ---------- request params ----------
function baseParams() {
  const p = { latitude: S.loc.lat, longitude: S.loc.lon, timezone: S.tzOverride || 'auto', wind_speed_unit: 'kmh', cell_selection: S.cell };
  if (S.noDownscale) p.elevation = 'nan';
  else if (S.elevation !== '' && Number.isFinite(+S.elevation)) p.elevation = +S.elevation;
  return p;
}

function plannedCalls() {
  const fc = [...S.fcSel].filter(id => !S.invalid.has(id) && S.coverage.get('f:' + id) !== false).length;
  let en = 0;
  for (const key of S.enSel) {
    const m = ENSEMBLE_MODELS.find(x => x.key === key);
    if (S.coverage.get('e:' + key) === false) continue;
    en += S.enIds[key] ? 1 : m.ids.filter(id => !S.invalid.has('e:' + id)).length ? 1 : 0;
  }
  return { fc, en, total: fc + en };
}
function updateCost() {
  const c = plannedCalls();
  $('#cost').innerHTML = S.loc ? 'עלות רענון: ' + bdi(c.total) + ' קריאות (' + bdi(c.fc) + ' דטרמיניסטיות, ' + bdi(c.en) + ' אנסמבל)' : 'הזן מיקום כדי למשוך תחזית';
}

// ---------- refresh ----------
function logRow(row) { S.log.push(row); renderLog(); }

async function refresh() {
  if (!S.loc) { $('#tab-settings-btn').click(); $('#loc-input').focus(); return; }
  if (S.busy) return;
  S.busy = true; S.log = []; S.fc.clear(); S.en.clear();
  $('#refresh').disabled = true; $('#refresh').textContent = 'מושך…';
  $('#done-msg').hidden = true;
  const p = { ...baseParams(), forecast_days: S.forecastDays, past_days: S.pastDays };
  const jobs = [];

  for (const id of S.fcSel) {
    if (S.invalid.has(id) || S.coverage.get('f:' + id) === false) continue;
    const label = FORECAST_MODELS.find(m => m.id === id)?.label || id;
    jobs.push(fetchModel('forecast', '/v1/forecast', id, FORECAST_VARS, p).then(r => takeForecast(id, label, r)));
  }
  const ep = { ...p, forecast_days: Math.min(S.forecastDays, 15), past_days: Math.min(S.pastDays, 3) };
  for (const key of S.enSel) {
    if (S.coverage.get('e:' + key) === false) continue;
    jobs.push(fetchEnsemble(key, ep));
  }
  await Promise.all(jobs);
  store.set('invalidModels', [...S.invalid]);
  store.set('ensembleIds', S.enIds);
  S.busy = false; S.lastUpdate = new Date();
  $('#refresh').disabled = false; $('#refresh').textContent = 'משוך עדכון';
  const okRows = S.log.filter(r => r.ok).length, missing = S.log.some(r => r.missing?.length);
  const m = $('#done-msg');
  m.hidden = false;
  m.className = 'msg ' + (okRows ? (missing ? 'warn' : 'ok') : 'err');
  m.textContent = okRows
    ? 'עודכן ב-' + S.lastUpdate.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) + ' · ' + okRows + ' מקורות' + (missing ? ' · חסרים משתנים, ראה טבלה' : '')
    : 'לא התקבלו נתונים. אם כל השורות מראות "שגיאת רשת או CORS", ייתכן שהדפדפן חוסם את Open-Meteo. אפשר לייבא קובץ בלשונית הגדרות';
  updateCost();
  renderAll();
}

function missingVars(v, requested) {
  return requested.filter(k => !v[k] || v[k].every(x => x == null));
}

function takeForecast(id, label, r) {
  const row = { host: host('forecast'), model: label, status: r.status, ms: r.ms, ok: false };
  if (r.invalidModel) { S.invalid.add(id); row.note = 'מזהה מודל לא תקין, ידולג'; logRow(row); return; }
  if (!r.ok) { row.note = r.error; logRow(row); return; }
  try {
    const ds = L.parseJSONObject(r.json, label, id);
    const tmp = { fc: new Map(), en: new Map() };
    L.ingest(tmp, ds);
    const m = tmp.fc.get(id) || [...tmp.fc.values()][0];
    if (!m || !m.v.temperature_2m || m.v.temperature_2m.every(x => x == null)) {
      S.coverage.set('f:' + id, false); row.note = 'אין כיסוי לנקודה, ידולג'; logRow(row); return;
    }
    S.coverage.set('f:' + id, true);
    m.label = label; m.step = L.stepHours(m);
    S.fc.set(id, m);
    Object.assign(row, { ok: true, rows: m.times.length, missing: [...missingVars(m.v, r.vars), ...r.dropped], step: m.step, elevation: ds.meta.elevation });
  } catch (e) { row.note = e.message; }
  logRow(row);
}

async function fetchEnsemble(key, p) {
  const def = ENSEMBLE_MODELS.find(m => m.key === key);
  const ids = S.enIds[key] ? [S.enIds[key]] : def.ids.filter(id => !S.invalid.has('e:' + id));
  for (const id of ids) {
    const r = await fetchModel('ensemble', '/v1/ensemble', id, ENSEMBLE_VARS, p);
    const row = { host: host('ensemble'), model: def.label + ' · ' + id, status: r.status, ms: r.ms, ok: false };
    if (r.invalidModel) { S.invalid.add('e:' + id); row.note = 'מזהה לא תקין, מנסה את הבא'; logRow(row); continue; }
    if (!r.ok) { row.note = r.error; logRow(row); return; }
    try {
      const ds = L.parseJSONObject(r.json, def.label, id);
      const tmp = { fc: new Map(), en: new Map() };
      L.ingest(tmp, ds);
      let m = tmp.en.get(id) || [...tmp.en.values()][0];
      if (!m && tmp.fc.size) { // single member returned: treat as control only
        const f = [...tmp.fc.values()][0];
        m = { times: f.times, members: new Map([['00', f.v]]), meta: f.meta };
      }
      const anyT = m && [...m.members.values()].some(x => x.temperature_2m && x.temperature_2m.some(v => v != null));
      if (!anyT) { S.coverage.set('e:' + key, false); row.note = 'אין כיסוי לנקודה'; logRow(row); return; }
      S.enIds[key] = id; S.coverage.set('e:' + key, true);
      m.label = def.label; m.id = id; m.step = L.stepHours(m);
      S.en.set(key, m);
      const first = [...m.members.values()][0];
      Object.assign(row, { ok: true, rows: m.times.length, members: m.members.size, missing: [...missingVars(first, r.vars), ...r.dropped], step: m.step });
    } catch (e) { row.note = e.message; }
    logRow(row);
    return;
  }
}

// ---------- derived series on a common time axis ----------
function axis() {
  const src = [...S.fc.values()][0] || [...S.en.values()][0] || S.imported[0];
  return src ? { times: src.times, tz: src.meta?.tz || 'UTC' } : null;
}
function indexer(times) { const m = new Map(); times.forEach((t, i) => m.set(t, i)); return m; }
function at(series, t) { if (!series) return null; const i = series._idx.get(t); return i == null ? null : i; }
function prep(m) { if (!m._idx) m._idx = indexer(m.times); return m; }

function useVisFor(id) { return !(String(id).startsWith('icon') || String(id).includes('icon')) || todayKey() < ICON_VIS_CUTOFF; }
function todayKey() { return new Date().toISOString().slice(0, 10); }

// Pool all ensemble members onto the axis, so logic functions see one virtual model.
function pooled(times) {
  const members = new Map();
  for (const [key, m] of S.en) {
    prep(m);
    for (const [mid, vals] of m.members) {
      const out = {};
      for (const v of Object.keys(vals)) out[v] = times.map(t => { const i = at(m, t); return i == null ? null : vals[v][i]; });
      if (!useVisFor(m.id)) delete out.visibility;
      members.set(key + ':' + mid, out);
    }
  }
  return { times, members };
}

function detSources() {
  const w = S.useWeights && S.verify?.weights ? S.verify.weights : null;
  return [...S.fc.entries()].map(([id, m]) => {
    prep(m);
    const bc = S.useBias && S.verify?.bias?.[id]?.enabled ? S.verify.bias[id].bias : null;
    return { id, m, weight: w?.[id] ? w[id].w * S.fc.size : 1, bc };
  });
}

function hourUTC(t, tz) {
  // bias tables are in UTC hours; convert a local wall-clock key using the model's offset
  const off = [...S.fc.values()][0]?.meta?.utcOffset || 0;
  return new Date(Date.parse(t + ':00Z') - off * 1000).getUTCHours();
}

function compute() {
  const ax = axis();
  if (!ax) return null;
  const { times, tz } = ax;
  const pool = pooled(times);
  const dets = detSources();
  const rows = times.map((t, i) => {
    const srcs = dets.map(d => {
      const j = at(d.m, t);
      let v = j == null ? null : d.m.v.temperature_2m?.[j] ?? null;
      if (v != null && d.bc) v -= d.bc[hourUTC(t, tz)];
      return { id: d.id, value: v, weight: d.weight };
    });
    for (const [key, m] of S.en) srcs.push({ id: 'ens:' + key, value: L.mean(L.ensValuesAt(prep(m), 'temperature_2m', at(m, t) ?? -1)), weight: 1 });
    const c = L.consensus(srcs);
    const ens = L.ensValuesAt(pool, 'temperature_2m', i);
    const precDet = dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.precipitation?.[j] ?? null; }).filter(v => v != null).sort((a, b) => a - b);
    const probDet = dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.precipitation_probability?.[j] ?? null; }).filter(v => v != null);
    const fogs = dets.map(d => { const j = at(d.m, t); return j == null ? null : L.fogIndex(d.m.v, j, S.fog, useVisFor(d.id)); }).filter(Boolean);
    return {
      t, c, ens: ens.length ? { n: ens.length, p10: L.quantile(ens, .1), p25: L.quantile(ens, .25), p50: L.quantile(ens, .5), p75: L.quantile(ens, .75), p90: L.quantile(ens, .9) } : null,
      pq: (() => { const p = L.ensValuesAt(pool, 'precipitation', i); return p.length ? { p50: L.quantile(p, .5), p90: L.quantile(p, .9) } : null; })(),
      gust: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.wind_gusts_10m?.[j]; })),
      dewSpread: L.mean(dets.map(d => { const j = at(d.m, t); const a = j == null ? null : d.m.v.temperature_2m?.[j], b = j == null ? null : d.m.v.dew_point_2m?.[j]; return a == null || b == null ? null : a - b; })),
      rain: RAIN_THRESHOLDS.map(th => (pool.members.size ? L.rainProbAt(pool, i, th) : null)),
      precDet: precDet.length ? L.quantile(precDet, .5) : null, probDet: probDet.length ? L.mean(probDet) : null,
      fogDet: fogs.length ? Math.max(...fogs.map(f => f.score)) : null, fogSignals: [...new Set(fogs.flatMap(f => f.signals))],
      fogEns: pool.members.size ? L.ensFogAt(pool, i, S.fog, true) : null,
      wind: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.wind_speed_10m?.[j]; })),
      vis: Math.min(...dets.filter(d => useVisFor(d.id)).map(d => { const j = at(d.m, t); const v = j == null ? null : d.m.v.visibility?.[j]; return v == null ? Infinity : v; })),
      rh: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.relative_humidity_2m?.[j]; })),
      low: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.cloud_cover_low?.[j]; })),
    };
  });
  for (const r of rows) if (!Number.isFinite(r.vis)) r.vis = null;
  return { times, tz, rows, pool };
}

// ---------- formatting ----------
function timeLabel(t, withDay = true) {
  const d = new Date(t + ':00Z');
  const hh = t.slice(11, 16);
  if (!withDay) return hh;
  return new Intl.DateTimeFormat('he-IL', { weekday: 'short', timeZone: 'UTC' }).format(d) + ' ' + hh;
}
function tempRange(r) {
  if (!r.c) return '–';
  const lo = r.ens ? Math.min(r.ens.p10, r.c.min) : r.c.min, hi = r.ens ? Math.max(r.ens.p90, r.c.max) : r.c.max;
  return `<span class="fig">${bdi(n1(r.c.value) + '°', true)}</span> <span class="range">${bdi(n1(lo) + '–' + n1(hi), true)}</span>`;
}
function agreeTag(a) { return a ? `<span class="agree agree-${a}">${AGREE[a]}</span>` : '<span class="agree">מקור יחיד</span>'; }
function fogTag(v) {
  if (v == null) return '–';
  const lvl = v >= 60 ? 'hi' : v >= 30 ? 'mid' : 'lo';
  return `<span class="fog fog-${lvl}">${bdi(n0(v), true)}</span>`;
}

// ---------- charts ----------
const RAIN_CLS = ['s-rain1', 's-rain2', 's-rain3'];
const CAT = ['s-c1', 's-c2', 's-c3', 's-c4', 's-c5', 's-c6', 's-c7']; // fixed order, by ensemble model position in config
const fT = v => (Math.round(v * 10) / 10) + '°';
const fMM = v => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + '';
const fPct = v => Math.round(v) + '%';

function tempChartCfg(rows, withModels) {
  const series = [];
  if (rows.some(r => r.ens)) series.push({ name: 'p10–p90 אנסמבל', type: 'band', cls: 's-band', lo: rows.map(r => r.ens?.p10 ?? null), hi: rows.map(r => r.ens?.p90 ?? null) });
  else series.push({ name: 'טווח בין המודלים', type: 'band', cls: 's-band', lo: rows.map(r => r.c?.min ?? null), hi: rows.map(r => r.c?.max ?? null) });
  if (withModels) for (const [id, m] of S.fc) series.push({ name: m.label, type: 'line', cls: 's-model', thin: true, noLegend: true, noTip: true, vals: rows.map(r => { const j = at(prep(m), r.t); return j == null ? null : m.v.temperature_2m?.[j] ?? null; }) });
  series.push({ name: 'קונצנזוס', type: 'line', cls: 's-main', vals: rows.map(r => r.c?.value ?? null) });
  const tip = withModels ? i => {
    const r = rows[i];
    const list = [...S.fc.values()].map(m => { const j = at(m, r.t); const v = j == null ? null : m.v.temperature_2m?.[j]; return { name: m.label, v }; }).filter(x => x.v != null).sort((a, b) => b.v - a.v);
    return [{ name: 'קונצנזוס', cls: 's-main', type: 'line', value: r.c ? fT(r.c.value) : null }, ...list.map(x => ({ name: x.name, cls: 's-model', type: 'line', value: fT(x.v) }))];
  } : i => {
    const r = rows[i];
    return [{ name: 'קונצנזוס', cls: 's-main', type: 'line', value: r.c ? fT(r.c.value) : null },
      { name: r.ens ? 'p10–p90' : 'טווח מודלים', cls: 's-band', value: r.ens ? fT(r.ens.p10) + '–' + fT(r.ens.p90) : r.c ? fT(r.c.min) + '–' + fT(r.c.max) : null },
      { name: 'הסכמה', value: r.c?.agreement ? AGREE[r.c.agreement].replace('הסכמה ', '') : null }];
  };
  return { times: rows.map(r => r.t), height: withModels ? 240 : 210, y: { fmt: fT, minSpan: 4 }, series, tip, label: 'טמפרטורה' };
}

function precipChartCfg(rows) {
  const ens = rows.some(r => r.pq);
  const series = ens
    ? [{ name: 'חציון אנסמבל', type: 'bars', cls: 's-rain2', vals: rows.map(r => r.pq?.p50 ?? null) }, { name: 'p90 אנסמבל', type: 'line', cls: 's-rain3', dash: true, vals: rows.map(r => r.pq?.p90 ?? null) }]
    : [{ name: 'חציון המודלים', type: 'bars', cls: 's-rain2', vals: rows.map(r => r.precDet) }];
  if (ens && rows.some(r => r.precDet != null)) series.push({ name: 'חציון דטרמיניסטי', type: 'line', cls: 's-ink', width: 1.5, vals: rows.map(r => r.precDet) });
  return { times: rows.map(r => r.t), height: 170, y: { fmt: fMM, floor0: true, minSpan: 1 }, series, label: 'משקעים במ״מ לשעה' };
}

function rainProbCfg(rows) {
  return { times: rows.map(r => r.t), height: 170, y: { min: 0, max: 100, fmt: fPct },
    series: RAIN_THRESHOLDS.map((th, k) => ({ name: th + ' מ״מ ומעלה', type: 'line', cls: RAIN_CLS[k], vals: rows.map(r => r.rain[k]) })), label: 'סיכוי לגשם' };
}

function fogCfg(rows) {
  return { times: rows.map(r => r.t), height: 150, y: { min: 0, max: 100, fmt: v => String(Math.round(v)), refs: [{ v: 30, label: 'אפשרי' }, { v: 60, label: 'סביר' }] },
    series: [{ name: 'מדד ערפל', type: 'bars', cls: 's-fog', vals: rows.map(r => (r.fogDet == null && r.fogEns == null ? null : Math.max(r.fogDet ?? 0, r.fogEns ?? 0))) }],
    tip: i => { const r = rows[i]; return [{ name: 'דטרמיניסטי', cls: 's-fog', value: r.fogDet == null ? null : String(Math.round(r.fogDet)) }, { name: 'אנסמבל', cls: 's-fog', value: r.fogEns == null ? null : String(Math.round(r.fogEns)) }, { name: 'לחות', value: r.rh == null ? null : fPct(r.rh) }]; },
    label: 'מדד ערפל' };
}

function windCfg(rows) {
  return { times: rows.map(r => r.t), height: 170, y: { floor0: true, fmt: v => String(Math.round(v)), minSpan: 10 },
    series: [{ name: 'רוח', type: 'line', cls: 's-c1', vals: rows.map(r => r.wind) }, { name: 'משבים', type: 'line', cls: 's-c2', vals: rows.map(r => r.gust) }], label: 'רוח בקמ״ש' };
}

function moistCfg(rows) {
  return { times: rows.map(r => r.t), height: 170, y: { min: 0, max: 100, fmt: fPct },
    series: [{ name: 'לחות יחסית', type: 'line', cls: 's-c1', vals: rows.map(r => r.rh) }, { name: 'ענן נמוך', type: 'line', cls: 's-c2', vals: rows.map(r => r.low) }], label: 'לחות וענן נמוך' };
}

function spreadCfg(rows) {
  return { times: rows.map(r => r.t), height: 150, y: { floor0: true, fmt: v => (Math.round(v * 10) / 10) + '°', refs: [{ v: S.fog.spread, label: 'סף' }], minSpan: 4 },
    series: [{ name: 'פער טמפ׳–נקודת טל', type: 'line', cls: 's-fogline', vals: rows.map(r => r.dewSpread) }], label: 'פער טמפרטורה מנקודת הטל' };
}

// Per-model fog strip (rows = models), kept as a compact overview.
function stripChart(rows, rowsDef, label) {
  if (!rows.length) return '';
  const W = 640, rh = 18, gap = 4, pad = { l: 104, r: 8, t: 4, b: 4 };
  const H = pad.t + rowsDef.length * (rh + gap) + pad.b;
  const cw = (W - pad.l - pad.r) / rows.length;
  let g = '';
  rowsDef.forEach((d, k) => {
    const y0 = pad.t + k * (rh + gap);
    g += `<text class="tick lbl" x="${pad.l - 6}" y="${y0 + 13}" text-anchor="start">${esc(d.name)}</text>`;
    rows.forEach((r, i) => {
      const v = d.get(r), x = pad.l + i * cw;
      if (v == null) { g += `<rect class="cell-na" x="${x}" y="${y0}" width="${Math.max(cw - 0.5, 0.5)}" height="${rh}"/>`; return; }
      g += `<rect class="${d.cls}" x="${x}" y="${y0}" width="${Math.max(cw - 0.5, 0.5)}" height="${rh}" fill-opacity="${Math.max(0.06, Math.min(1, v / 100)).toFixed(2)}"/>`;
    });
  });
  return `<svg class="chart strip" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${g}</svg>`;
}

function block(title, note, cfg) {
  return `<section class="viz"><h2>${esc(title)}</h2>${note ? `<p class="muted small">${note}</p>` : ''}${chart(cfg)}</section>`;
}
function asTable(summary, html) { return `<details class="tbl"><summary>${esc(summary)}</summary>${html}</details>`; }

// ---------- render ----------
function sliceWindow(D, hours) {
  const { keys: k, stale } = L.windowKeys(D.times, D.tz, hours);
  const set = new Set(k);
  return { rows: D.rows.filter(r => set.has(r.t)), idx: D.times.map((t, i) => (set.has(t) ? i : -1)).filter(i => i >= 0), stale };
}

function staleNote(stale) { return stale ? '<p class="msg warn">אין נתונים מהשעה הנוכחית ואילך. הנתונים ישנים, משוך עדכון</p>' : ''; }

function renderSummary(D) {
  const el = $('#tab-summary');
  if (!D) { el.innerHTML = emptyState(); return; }
  const W24 = sliceWindow(D, 24), Wn = sliceWindow(D, S.win);
  const now = W24.rows[0];
  const winProb = (hours, th) => (D.pool.members.size ? L.windowProb(D.pool, sliceWindow(D, hours).idx, th) : null);
  const tot = D.pool.members.size ? L.ensTotals(D.pool, W24.idx, 0.1) : null;
  const fogMax = W24.rows.reduce((b, r) => { const v = Math.max(r.fogDet ?? -1, r.fogEns ?? -1); return v > b.v ? { v, t: r.t } : b; }, { v: -1, t: null });
  const steps = [...S.en.values()].filter(m => m.step > 1);
  el.innerHTML = `
    ${staleNote(W24.stale)}
    <section class="lead">
      <div class="lead-main">
        <div class="eyebrow">${now ? esc(timeLabel(now.t)) : ''}</div>
        <div class="big">${now?.c ? bdi(n1(now.c.value) + '°', true) : '–'}</div>
        <div class="sub">${now ? 'טווח ' + bdi(n1(now.ens ? now.ens.p10 : now.c?.min) + '–' + n1(now.ens ? now.ens.p90 : now.c?.max), true) + '°' : ''} ${now?.c ? agreeTag(now.c.agreement) : ''}</div>
        <div class="muted small">${now?.c ? bdi(now.c.n) + ' מקורות · חציון ' + (S.useWeights && S.verify?.weights ? 'משוקלל לפי אימות' : 'במשקל שווה') : ''}</div>
      </div>
      <dl class="facts">
        <div><dt>גשם ב-3 שעות הקרובות</dt><dd>${RAIN_THRESHOLDS.map(th => `<span>${bdi('≥' + th, true)} מ״מ: <b>${bdi(pct(winProb(3, th)), true)}</b></span>`).join('')}</dd></div>
        <div><dt>גשם ב-24 שעות</dt><dd>${RAIN_THRESHOLDS.map(th => `<span>${bdi('≥' + th, true)} מ״מ: <b>${bdi(pct(winProb(24, th)), true)}</b></span>`).join('')}</dd></div>
        <div><dt>סך משקעים ב-24 שעות</dt><dd>${tot && tot.n ? `<b>${bdi(n1(tot.p50), true)}</b> מ״מ <span class="range">${bdi(n1(tot.p10) + '–' + n1(tot.p90), true)}</span> <span class="muted small">p10–p90, ${bdi(tot.n)} חברי אנסמבל</span>` : '<span class="muted">אין אנסמבל</span>'}</dd></div>
        <div><dt>ערפל ב-24 שעות</dt><dd>${fogMax.v >= 0 ? `מדד מרבי ${fogTag(fogMax.v)} ב-${esc(timeLabel(fogMax.t))}` : '–'} <span class="muted small">אינדיקציה, לא הסתברות</span></dd></div>
      </dl>
    </section>
    ${winControl()}
    ${steps.length ? `<p class="msg warn">באנסמבל יש מודלים בצעד מקורי של ${[...new Set(steps.map(m => m.step))].join(' או ')} שעות. הערך השעתי שלהם הוא חלוקה שווה של הצעד, לכן העדף את חלונות 3 ו-24 השעות</p>` : ''}
    ${block('טמפרטורה', 'גע בגרף וגרור כדי לראות ערכים לפי שעה', tempChartCfg(Wn.rows, false))}
    ${block('סיכוי לגשם', D.pool.members.size ? 'שיעור חברי האנסמבל שמגיעים לסף בכל שעה' : 'אין אנסמבל', rainProbCfg(Wn.rows))}
    ${block('משקעים', 'מ״מ לשעה', precipChartCfg(Wn.rows))}
    ${block('ערפל', 'אינדיקציה 0–100, לא הסתברות מכוילת', fogCfg(Wn.rows))}
    ${block('רוח', 'קמ״ש, ממוצע המודלים', windCfg(Wn.rows))}
    ${asTable('הצג כטבלה', `<div class="table-wrap"><table>
      <thead><tr><th>שעה</th><th>טמפ׳</th><th>הסכמה</th><th>גשם ≥0.1</th><th>ערפל</th></tr></thead>
      <tbody>${Wn.rows.map(r => `<tr><td>${esc(timeLabel(r.t))}</td><td>${tempRange(r)}</td><td>${r.c ? agreeTag(r.c.agreement) : '–'}</td><td>${bdi(pct(r.rain[0] ?? r.probDet), true)}</td><td>${fogTag(Math.max(r.fogDet ?? -1, r.fogEns ?? -1) < 0 ? null : Math.max(r.fogDet ?? 0, r.fogEns ?? 0))}</td></tr>`).join('')}</tbody>
    </table></div>`)}`;
}

function emptyState() {
  return S.loc
    ? '<div class="empty"><p>אין עדיין נתונים למיקום הזה</p><p class="muted">לחץ על "משוך עדכון"</p></div>'
    : '<div class="empty"><p>הזן קואורדינטות כדי להתחיל</p><p class="muted">אפשר להדביק מספרים, קישור מ-Google Maps או מעלות/דקות/שניות</p></div>';
}

function winControl() {
  return `<div class="seg" role="group" aria-label="חלון זמן">${[24, 48, 72, 168].map(h => `<button type="button" data-win="${h}" aria-pressed="${String(S.win) === String(h)}">${h === 168 ? '7 ימים' : h + ' ש׳'}</button>`).join('')}</div>`;
}

function renderForecast(D) {
  const el = $('#tab-forecast');
  if (!D) { el.innerHTML = emptyState(); return; }
  const Wn = sliceWindow(D, S.win);
  el.innerHTML = `
    ${winControl()}${staleNote(Wn.stale)}
    ${block('טמפרטורה לפי מודל', 'קווים דקים: ' + bdi(S.fc.size) + ' מודלים דטרמיניסטיים. קו עבה: קונצנזוס. בגרירה מופיעים כל המודלים', tempChartCfg(Wn.rows, true))}
    ${block('משקעים', 'חציון המודלים הדטרמיניסטיים, מ״מ לשעה', { ...precipChartCfg(Wn.rows.map(r => ({ ...r, pq: null }))) })}
    ${block('לחות וענן נמוך', '', moistCfg(Wn.rows))}
    ${asTable('הצג כטבלה', `<div class="table-wrap"><table>
      <thead><tr><th>שעה</th><th>טמפ׳ וטווח</th><th>משקעים</th><th>סיכוי</th><th>רוח</th><th>לחות</th><th>ראות</th></tr></thead>
      <tbody>${Wn.rows.map(r => `<tr><td>${esc(timeLabel(r.t))}</td><td>${tempRange(r)}</td><td>${bdi(n1(r.precDet), true)}</td><td>${bdi(pct(r.probDet), true)}</td><td>${bdi(n0(r.wind), true)}</td><td>${bdi(pct(r.rh), true)}</td><td>${r.vis == null ? '–' : bdi(r.vis >= 10000 ? '10+ ק״מ' : n1(r.vis / 1000) + ' ק״מ')}</td></tr>`).join('')}</tbody>
    </table></div><p class="muted small">ראות: הנמוכה בין המודלים${todayKey() >= ICON_VIS_CUTOFF ? ', ללא ICON' : ''}</p>`)}
    <h2>לפי מודל</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>מודל</th><th>עכשיו</th><th>עד</th><th>גובה תא</th><th>משתנים חסרים</th></tr></thead>
      <tbody>${[...S.fc.entries()].map(([id, m]) => { prep(m); const j = at(m, Wn.rows[0]?.t); const miss = S.log.find(x => x.model === m.label)?.missing || []; const last = lastValid(m.times, m.v.temperature_2m); return `<tr><td>${esc(m.label)}</td><td>${bdi(n1(j == null ? null : m.v.temperature_2m?.[j]) + '°', true)}</td><td>${last ? esc(timeLabel(last)) : '–'}</td><td>${m.meta?.elevation != null ? bdi(n0(m.meta.elevation)) + ' מ׳' : '–'}</td><td class="small">${miss.length ? esc(miss.join(', ')) : '–'}</td></tr>`; }).join('')}</tbody>
    </table></div>`;
}
function lastValid(times, a) { if (!a) return null; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return times[i]; return null; }

function renderEnsemble(D) {
  const el = $('#tab-ensemble');
  if (!D) { el.innerHTML = emptyState(); return; }
  if (!S.en.size) { el.innerHTML = '<div class="empty"><p>לא התקבלו נתוני אנסמבל</p><p class="muted">ראה את טבלת המשיכה בלשונית הגדרות</p></div>'; return; }
  const Wn = sliceWindow(D, S.win);
  const models = [...S.en.entries()];
  const clsOf = key => CAT[Math.max(0, ENSEMBLE_MODELS.findIndex(m => m.key === key)) % CAT.length];
  const cum = L.ensCumulative(D.pool, Wn.idx);
  const fan = { times: Wn.rows.map(r => r.t), height: 220, y: { fmt: fT, minSpan: 4 }, label: 'פיזור טמפרטורה', series: [
    { name: 'p10–p90', type: 'band', cls: 's-band', lo: Wn.rows.map(r => r.ens?.p10 ?? null), hi: Wn.rows.map(r => r.ens?.p90 ?? null) },
    { name: 'p25–p75', type: 'band', cls: 's-band2', lo: Wn.rows.map(r => r.ens?.p25 ?? null), hi: Wn.rows.map(r => r.ens?.p75 ?? null) },
    { name: 'חציון', type: 'line', cls: 's-main', vals: Wn.rows.map(r => r.ens?.p50 ?? null) }] };
  const cumCfg = { times: Wn.rows.map(r => r.t), height: 190, y: { floor0: true, fmt: fMM, minSpan: 2 }, label: 'משקעים מצטברים', series: [
    { name: 'p10–p90', type: 'band', cls: 's-rainband', lo: cum.map(c => c?.p10 ?? null), hi: cum.map(c => c?.p90 ?? null) },
    { name: 'חציון', type: 'line', cls: 's-rain3', vals: cum.map(c => c?.p50 ?? null) }] };
  const perModel = { times: Wn.rows.map(r => r.t), height: 190, y: { min: 0, max: 100, fmt: fPct }, label: 'סיכוי לגשם לפי מודל',
    series: models.map(([key, m]) => ({ name: m.label, type: 'line', cls: clsOf(key), vals: Wn.rows.map(r => { const j = at(prep(m), r.t); return j == null ? null : L.rainProbAt(m, j, 1); }) })) };
  el.innerHTML = `
    ${winControl()}${staleNote(Wn.stale)}
    <div class="table-wrap"><table>
      <thead><tr><th>מודל</th><th>חברים</th><th>צעד</th><th>גשם 24 ש׳ (≥1)</th><th>סך 24 ש׳</th></tr></thead>
      <tbody>${models.map(([key, m]) => {
        prep(m);
        const ix = sliceWindow(D, 24).idx.map(i => at(m, D.times[i])).filter(i => i != null);
        const tt = L.ensTotals(m, ix, 1), wp = L.windowProb(m, ix, 1);
        return `<tr><td><span class="sw sw-line ${clsOf(key)}"></span> ${esc(m.label)}<div class="muted small" dir="ltr">${esc(m.id)}</div></td><td>${bdi(m.members.size)}</td><td>${m.step > 1 ? `<span class="warn-text">${bdi(m.step)} ש׳</span>` : bdi(m.step ?? '–') + ' ש׳'}</td><td>${bdi(pct(wp), true)}</td><td>${tt.n ? bdi(n1(tt.p50), true) + ' <span class="range">' + bdi(n1(tt.p10) + '–' + n1(tt.p90), true) + '</span>' : '–'}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
    ${block('פיזור טמפרטורה', 'כל החברים מכל המודלים יחד', fan)}
    ${block('משקעים מצטברים', 'מתחילת החלון, מ״מ', cumCfg)}
    ${block('סיכוי לגשם, כל המודלים יחד', '', rainProbCfg(Wn.rows))}
    ${block('סיכוי ל-1 מ״מ ומעלה לפי מודל', 'פער גדול בין הקווים הוא אי-ודאות בין המודלים', perModel)}
    ${asTable('הצג כטבלה', `<div class="table-wrap"><table>
      <thead><tr><th>שעה</th><th>p10</th><th>חציון</th><th>p90</th><th>≥0.1</th><th>≥1</th><th>≥5</th></tr></thead>
      <tbody>${Wn.rows.map(r => `<tr><td>${esc(timeLabel(r.t))}</td><td>${bdi(n1(r.ens?.p10), true)}</td><td><b>${bdi(n1(r.ens?.p50), true)}</b></td><td>${bdi(n1(r.ens?.p90), true)}</td>${r.rain.map(p => `<td>${bdi(pct(p), true)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`)}`;
}

function renderFog(D) {
  const el = $('#tab-fog');
  if (!D) { el.innerHTML = emptyState(); return; }
  const Wn = sliceWindow(D, S.win);
  const defs = [...S.fc.entries()].map(([id, m]) => ({ name: m.label.replace(/^(ECMWF|DWD|NCEP|UK) /, '').replace(' Seamless', '').slice(0, 16), cls: 'c-fog', get: r => { const j = at(prep(m), r.t); const f = j == null ? null : L.fogIndex(m.v, j, S.fog, useVisFor(id)); return f ? f.score : null; } }));
  if (S.en.size) defs.push({ name: 'אנסמבל', cls: 'c-fog', get: r => r.fogEns });
  const flagged = Wn.rows.filter(r => Math.max(r.fogDet ?? 0, r.fogEns ?? 0) >= 30);
  el.innerHTML = `
    ${winControl()}${staleNote(Wn.stale)}
    <p class="msg note">ערפל הוא החלק החלש בתחזית. מודלים נוטים ליצור ערפל מאוחר מדי ולפזר אותו מוקדם מדי, וערפל הרים מיוצג פחות. המדד הוא אינדיקציה ולא הסתברות מכוילת${todayKey() >= ICON_VIS_CUTOFF ? '. ראות מ-ICON לא בשימוש (הופסקה ב-30 בנובמבר 2026)' : ''}</p>
    ${block('מדד ערפל', 'הגבוה מבין המודלים הדטרמיניסטיים והאנסמבל', fogCfg(Wn.rows))}
    ${block('פער טמפרטורה מנקודת הטל', 'ממוצע המודלים. מתחת לקו הסף האוויר קרוב לרוויה', spreadCfg(Wn.rows))}
    ${block('לחות וענן נמוך', '', moistCfg(Wn.rows))}
    <h2>לפי מודל</h2>
    <p class="muted small">כהה יותר = מדד גבוה יותר. אפור = אין נתון</p>
    ${stripChart(Wn.rows, defs, 'מדד ערפל לפי מודל')}
    <h2>שעות מסומנות</h2>
    ${flagged.length ? `<div class="table-wrap"><table><thead><tr><th>שעה</th><th>מדד</th><th>אותות</th><th>לחות</th><th>רוח</th><th>ראות</th></tr></thead><tbody>${flagged.map(r => `<tr><td>${esc(timeLabel(r.t))}</td><td>${fogTag(Math.max(r.fogDet ?? 0, r.fogEns ?? 0))}</td><td class="small">${esc(r.fogSignals.map(s => ({ code: 'קוד 45/48', vis: 'ראות נמוכה', dew: 'טל קרוב', calm: 'רוח חלשה', lowcloud: 'ענן נמוך' }[s])).join(', ') || 'אנסמבל')}</td><td>${bdi(pct(r.rh), true)}</td><td>${bdi(n0(r.wind), true)}</td><td>${r.vis == null ? '–' : bdi(n1(r.vis / 1000)) + ' ק״מ'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">אין שעות עם מדד 30 ומעלה בחלון</p>'}
    <h2>ספים</h2>
    <form class="grid-form" id="fog-form">
      <label>פער טמפ׳–נקודת טל עד (°)<input type="number" step="0.1" name="spread" value="${S.fog.spread}" dir="ltr"></label>
      <label>לחות מעל (%)<input type="number" step="1" name="rh" value="${S.fog.rh}" dir="ltr"></label>
      <label>רוח עד (קמ״ש)<input type="number" step="1" name="wind" value="${S.fog.wind}" dir="ltr"></label>
      <label>ענן נמוך מעל (%)<input type="number" step="5" name="lowCloud" value="${S.fog.lowCloud}" dir="ltr"></label>
      <label>ראות מתחת ל (מ׳)<input type="number" step="100" name="vis" value="${S.fog.vis}" dir="ltr"></label>
    </form>
    <p class="muted small">כיול הספים מול מדידות ראות דורש תחנה שמודדת ראות. לא אומת</p>`;
  $('#fog-form').addEventListener('change', e => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { S.fog[e.target.name] = v; renderAll(); } });
}

// ---------- verification ----------
function dateStr(d, sep = '-') { return d.toISOString().slice(0, 10).replaceAll('-', sep); }

async function runVerification() {
  if (!S.loc) return;
  const btn = $('#verify-run');
  btn.disabled = true; btn.textContent = 'מחשב…';
  const vlog = [];
  const out = { source: null, stations: [], obsT: new Map(), obsP: new Map(), stats: {}, rain: {}, weights: null, bias: {}, log: vlog };
  const end = new Date(), start = new Date(Date.now() - VERIFY_DAYS * 864e5);

  // observations: IMS when a token exists, else ERA5 (weak reference)
  if (IMS_ENABLED && keys.ims) {
    const r = await request('https://' + HOSTS.ims + '/v1/envista/stations', { headers: imsHeaders() });
    vlog.push({ host: HOSTS.ims, model: 'רשימת תחנות', status: r.status, ms: r.ms, ok: r.ok, note: r.error });
    if (r.ok) {
      const near = L.nearestStations(L.parseImsStations(r.json), S.loc.lat, S.loc.lon, S.elevation === '' ? null : +S.elevation, 3);
      for (const st of near) {
        const url = `https://${HOSTS.ims}/v1/envista/stations/${encodeURIComponent(st.id)}/data?from=${dateStr(start, '/')}&to=${dateStr(end, '/')}`;
        const d = await request(url, { headers: imsHeaders(), timeout: 60000 });
        const recs = d.ok ? L.parseImsData(d.json) : [];
        const T = L.toHourly(recs, 'TD', 'instant'), P = L.toHourly(recs, 'Rain', 'sum');
        vlog.push({ host: HOSTS.ims, model: 'תחנה ' + st.name, status: d.status, ms: d.ms, ok: d.ok && T.size > 0, rows: T.size, note: d.error || (d.ok && !T.size ? 'אין ערוץ TD' : '') });
        out.stations.push({ ...st, hours: T.size });
        if (!out.obsT.size && T.size) { out.obsT = T; out.obsP = P; out.source = 'IMS · ' + st.name; out.station = st; }
      }
    }
  }
  if (!out.obsT.size) {
    const e5end = new Date(Date.now() - 6 * 864e5);
    const url = buildUrl('archive', '/v1/archive', { latitude: S.loc.lat, longitude: S.loc.lon, start_date: dateStr(start), end_date: dateStr(e5end), hourly: 'temperature_2m,precipitation', timezone: 'GMT' });
    const r = await request(url, { timeout: 60000 });
    vlog.push({ host: host('archive'), model: 'ERA5 (ייחוס חלש)', status: r.status, ms: r.ms, ok: r.ok, note: r.error });
    if (r.ok && r.json?.hourly) {
      const t = r.json.hourly.time.map(L.normTime);
      t.forEach((k, i) => { const a = L.num(r.json.hourly.temperature_2m?.[i]), b = L.num(r.json.hourly.precipitation?.[i]); if (a != null) out.obsT.set(k, a); if (b != null) out.obsP.set(k, b); });
      out.source = 'ERA5 (ייחוס חלש, לא מתאים לערפל או ראות)';
    }
  }

  // previous runs per deterministic model, UTC
  const vars = [...PREV_VARS, ...PREV_VARS.flatMap(v => PREV_LEADS.map(l => v + '_previous_day' + l))];
  const ids = [...S.fc.keys()];
  await Promise.all(ids.map(async id => {
    const r = await fetchModel('previous', '/v1/forecast', id, vars, { latitude: S.loc.lat, longitude: S.loc.lon, past_days: VERIFY_DAYS, forecast_days: 1, timezone: 'GMT', cell_selection: S.cell });
    vlog.push({ host: host('previous'), model: S.fc.get(id).label, status: r.status, ms: r.ms, ok: r.ok, note: r.error });
    if (!r.ok) return;
    try {
      const pr = L.parsePreviousRuns(r.json);
      out.stats[id] = {}; out.rain[id] = {};
      for (const lead of PREV_LEADS) {
        const ft = pr.series.temperature_2m?.[lead], fp = pr.series.precipitation?.[lead];
        if (ft) out.stats[id][lead] = L.errorStats(pr.times, ft, out.obsT);
        if (fp) out.rain[id][lead] = L.rainStats(pr.times, fp, out.obsP, 1);
      }
      const f1 = pr.series.temperature_2m?.[1];
      if (f1) out.bias[id] = L.hourlyBiasCorrection(pr.times, f1, out.obsT);
    } catch (e) { vlog[vlog.length - 1].note = e.message; }
  }));
  const lead1 = Object.fromEntries(Object.entries(out.stats).map(([id, s]) => [id, s[1]]));
  out.weights = L.modelWeights(lead1);
  S.verify = out;
  btn.disabled = false; btn.textContent = 'חשב אימות מחדש';
  renderAll();
}

function renderVerify() {
  const el = $('#tab-verify');
  const V = S.verify;
  const nf = S.fc.size;
  const ims = IMS_ENABLED && keys.ims;
  const cost = nf + (ims ? 4 : 1);
  let html = `
    <p class="muted">משווה את מה שכל מודל חזה יום עד שלושה מראש (Previous Runs) מול ${ims ? 'מדידות IMS מהתחנות הקרובות' : 'ERA5 (ניתוח מחדש של ECMWF). זה ייחוס חלש: רשת של כ-30 ק״מ, לא מדידה בנקודה, ולא מתאים לערפל'}, על ${bdi(VERIFY_DAYS)} הימים האחרונים</p>
    <button type="button" id="verify-run" class="btn" ${S.fc.size ? '' : 'disabled'}>${V ? 'חשב אימות מחדש' : 'חשב אימות'}</button>
    <span class="muted small">עלות: ${bdi(cost)} קריאות${S.fc.size ? '' : ' · משוך תחזית קודם'}</span>`;
  if (V) {
    html += `<p class="msg ${V.obsT.size ? 'ok' : 'err'}">${V.obsT.size ? 'ייחוס: ' + esc(V.source) + ' · ' + bdi(V.obsT.size) + ' שעות' : 'לא התקבלו מדידות לייחוס'}</p>`;
    if (V.stations.length) html += `<div class="table-wrap"><table><thead><tr><th>תחנה</th><th>מרחק</th><th>הפרש גובה</th><th>שעות</th></tr></thead><tbody>${V.stations.map(s => `<tr><td>${esc(s.name)}</td><td>${bdi(n1(s.km))} ק״מ</td><td>${s.dz == null ? '–' : bdi(n0(s.dz)) + ' מ׳'}</td><td>${bdi(s.hours)}</td></tr>`).join('')}</tbody></table></div>`;
    html += `<h2>טמפרטורה: שגיאה לפי טווח</h2><div class="table-wrap"><table><thead><tr><th>מודל</th>${PREV_LEADS.map(l => `<th>MAE יום ${l}</th>`).join('')}<th>הטיה יום 1</th><th>n</th><th>משקל</th></tr></thead><tbody>${Object.keys(V.stats).map(id => {
      const s = V.stats[id], w = V.weights?.[id];
      return `<tr><td>${esc(S.fc.get(id)?.label || id)}</td>${PREV_LEADS.map(l => `<td>${bdi(n1(s[l]?.mae), true)}</td>`).join('')}<td>${bdi((s[1]?.bias > 0 ? '+' : '') + n1(s[1]?.bias), true)}</td><td>${bdi(s[1]?.n ?? 0)}</td><td>${w ? (w.enough ? bdi(n0(w.w * 100) + '%', true) : '<span class="muted small">אין מספיק נתונים</span>') : '–'}</td></tr>`;
    }).join('')}</tbody></table></div>
    <p class="muted small">משקל ∝ 1/MSE, עם הצרה לעבר משקל שווה (k=48) ומינימום 72 זוגות שעה</p>
    <h2>גשם ≥1 מ״מ, יום 1</h2><div class="table-wrap"><table><thead><tr><th>מודל</th><th>שיעור פגיעה</th><th>אזעקות שווא</th><th>Brier</th><th>n</th></tr></thead><tbody>${Object.keys(V.rain).map(id => { const r = V.rain[id][1] || {}; return `<tr><td>${esc(S.fc.get(id)?.label || id)}</td><td>${bdi(r.pod == null ? '–' : pct(r.pod * 100), true)}</td><td>${bdi(r.far == null ? '–' : pct(r.far * 100), true)}</td><td>${bdi(r.brier == null ? '–' : r.brier.toFixed(3), true)}</td><td>${bdi(r.n ?? 0)}</td></tr>`; }).join('')}</tbody></table></div>
    <h2>תיקון הטיה לפי שעה ביום</h2><div class="table-wrap"><table><thead><tr><th>מודל</th><th>ימים</th><th>MAE לפני</th><th>MAE אחרי</th><th>מצב</th></tr></thead><tbody>${Object.entries(V.bias).map(([id, b]) => `<tr><td>${esc(S.fc.get(id)?.label || id)}</td><td>${bdi(b.days)}</td><td>${bdi(n1(b.maeBefore), true)}</td><td>${bdi(n1(b.maeAfter), true)}</td><td>${b.enabled ? 'משפר' : b.reason === 'few-days' ? 'פחות מ-14 ימים' : 'לא משפר'}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">התיקון נבדק על השליש האחרון של החלון אחרי התאמה על השאר, ומופעל רק אם הוא מוריד את ה-MAE</p>
    <label class="check"><input type="checkbox" id="use-weights" ${S.useWeights ? 'checked' : ''}> השתמש במשקלים המכוילים בקונצנזוס</label>
    <label class="check"><input type="checkbox" id="use-bias" ${S.useBias ? 'checked' : ''}> החל תיקון הטיה במודלים שבהם הוא משפר</label>
    ${logTable(V.log)}`;
  }
  el.innerHTML = html;
  $('#verify-run')?.addEventListener('click', runVerification);
  $('#use-weights')?.addEventListener('change', e => { S.useWeights = e.target.checked; renderAll(); });
  $('#use-bias')?.addEventListener('change', e => { S.useBias = e.target.checked; renderAll(); });
}

function logTable(rows) {
  if (!rows.length) return '';
  return `<div class="table-wrap"><table class="log"><thead><tr><th>מקור</th><th>HTTP</th><th>שורות</th><th>זמן</th><th>הערה</th></tr></thead><tbody>${rows.map(r => `<tr class="${r.ok ? (r.missing?.length ? 'row-warn' : 'row-ok') : 'row-err'}"><td>${esc(r.model)}<div class="muted small" dir="ltr">${esc(r.host)}</div></td><td>${bdi(r.status || '–')}</td><td>${bdi(r.rows ?? '–')}${r.members ? ' · ' + bdi(r.members) + ' חברים' : ''}</td><td>${r.ms != null ? bdi(Math.round(r.ms)) + ' ms' : '–'}</td><td class="small">${esc(r.note || '')}${r.missing?.length ? 'חסרים: ' + esc(r.missing.join(', ')) : ''}${r.step > 1 ? ' · צעד ' + r.step + ' ש׳' : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
function renderLog() { $('#fetch-log').innerHTML = logTable(S.log); }

// ---------- settings: sensitivity, diagnostics, import/export ----------
async function runSensitivity() {
  if (!S.loc) return;
  const id = ['ecmwf_ifs', 'icon_seamless', 'gfs_seamless'].find(x => S.fc.has(x)) || [...S.fc.keys()][0];
  const out = $('#sens-out');
  if (!id) { out.innerHTML = '<p class="msg warn">משוך תחזית קודם</p>'; return; }
  out.innerHTML = '<p class="muted">מושך 3 גרסאות…</p>';
  const base = { latitude: S.loc.lat, longitude: S.loc.lon, timezone: S.tzOverride || 'auto', forecast_days: 2 };
  const variants = [
    { name: 'ברירת מחדל (land, הורדת סקאלה)', p: { ...base } },
    { name: 'בלי הורדת סקאלה (elevation=nan)', p: { ...base, elevation: 'nan' } },
    { name: 'התא הקרוב (nearest)', p: { ...base, cell_selection: 'nearest' } },
  ];
  if (S.elevation !== '') variants.push({ name: 'גובה שהוזן (' + S.elevation + ' מ׳)', p: { ...base, elevation: +S.elevation } });
  const res = await Promise.all(variants.map(v => request(buildUrl('forecast', '/v1/forecast', { ...v.p, models: id, hourly: 'temperature_2m' }))));
  const ref = res[0].ok ? res[0].json.hourly.temperature_2m.map(L.num) : null;
  out.innerHTML = `<p class="muted small">מודל: ${esc(S.fc.get(id).label)}, 48 שעות</p><div class="table-wrap"><table><thead><tr><th>גרסה</th><th>גובה תא</th><th>פער ממוצע</th><th>פער מרבי</th></tr></thead><tbody>${variants.map((v, k) => {
    const r = res[k];
    if (!r.ok) return `<tr><td>${esc(v.name)}</td><td colspan="3">${esc(r.error)}</td></tr>`;
    const a = r.json.hourly.temperature_2m.map(L.num);
    const d = ref ? a.map((x, i) => (x == null || ref[i] == null ? null : x - ref[i])).filter(x => x != null) : [];
    const mad = d.length ? L.mean(d.map(Math.abs)) : null, mx = d.length ? d.reduce((m, x) => (Math.abs(x) > Math.abs(m) ? x : m), 0) : null;
    return `<tr><td>${esc(v.name)}</td><td>${r.json.elevation != null ? bdi(n0(r.json.elevation)) + ' מ׳' : '–'}</td><td>${bdi(n1(mad), true)}°</td><td>${bdi((mx > 0 ? '+' : '') + n1(mx), true)}°</td></tr>`;
  }).join('')}</tbody></table></div>`;
}

async function runDiagnostics() {
  const out = $('#diag-out');
  out.innerHTML = '<p class="muted">בודק…</p>';
  const p = { latitude: 32.0853, longitude: 34.7818 }; // neutral point (central Tel Aviv), not the user's location
  const checks = [
    ['Forecast API', buildUrl('forecast', '/v1/forecast', { ...p, hourly: 'temperature_2m', forecast_days: 1 })],
    ['Ensemble API', buildUrl('ensemble', '/v1/ensemble', { ...p, hourly: 'temperature_2m', forecast_days: 1, models: S.enIds.icon_eps || 'dwd_icon_seamless_eps' })],
    ['Previous Runs API', buildUrl('previous', '/v1/forecast', { ...p, hourly: 'temperature_2m,temperature_2m_previous_day1', past_days: 1, forecast_days: 1 })],
    ['Archive (ERA5)', buildUrl('archive', '/v1/archive', { ...p, hourly: 'temperature_2m', start_date: dateStr(new Date(Date.now() - 10 * 864e5)), end_date: dateStr(new Date(Date.now() - 9 * 864e5)) })],
    ['IMS Envista', 'https://' + HOSTS.ims + '/v1/envista/stations'],
  ];
  const rows = [];
  for (const [name, url] of checks) {
    const r = await request(url, { useCache: false, retries: 0, headers: name.startsWith('IMS') ? imsHeaders() : {} });
    const cols = r.json?.hourly ? Object.keys(r.json.hourly).filter(k => k !== 'time') : [];
    rows.push({ name, host: new URL(url).host, status: r.status, cors: r.status > 0 ? 'מותר' : 'חסום או שגיאת רשת', ms: Math.round(r.ms), cols: cols.slice(0, 6).join(', ') + (cols.length > 6 ? ` (+${cols.length - 6})` : ''), note: r.error || '' });
  }
  const text = rows.map(r => `${r.name} | ${r.host} | HTTP ${r.status} | CORS: ${r.cors} | ${r.ms}ms | ${r.cols} ${r.note}`).join('\n');
  out.innerHTML = `<div class="table-wrap"><table><thead><tr><th>API</th><th>HTTP</th><th>CORS</th><th>עמודות</th></tr></thead><tbody>${rows.map(r => `<tr><td>${esc(r.name)}<div class="muted small" dir="ltr">${esc(r.host)}</div></td><td>${bdi(r.status)}</td><td>${esc(r.cors)}</td><td class="small" dir="ltr">${esc(r.cols || r.note)}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">הבדיקה רצה על נקודה ניטרלית (מרכז תל אביב). מזהי מודלים תקפים מתעדכנים אוטומטית בכל משיכה</p>
    <button type="button" class="btn quiet" id="diag-copy">העתק דוח</button>`;
  $('#diag-copy').addEventListener('click', () => navigator.clipboard?.writeText(redact(text + '\nמזהי אנסמבל שעבדו: ' + JSON.stringify(S.enIds) + '\nמזהים שנדחו: ' + [...S.invalid].join(', '))));
}

function exportRows() {
  const D = compute();
  if (!D) return [];
  return D.rows.map(r => {
    const o = { time: r.t, timezone: D.tz, consensus_temp: r.c?.value ?? null, models_min: r.c?.min ?? null, models_max: r.c?.max ?? null,
      agreement: r.c?.agreement ?? null, ens_p10: r.ens?.p10 ?? null, ens_p50: r.ens?.p50 ?? null, ens_p90: r.ens?.p90 ?? null,
      rain_p_0_1: r.rain[0], rain_p_1: r.rain[1], rain_p_5: r.rain[2], precip_median: r.precDet, fog_index_det: r.fogDet, fog_index_ens: r.fogEns };
    for (const [id, m] of S.fc) { const j = at(prep(m), r.t); o['t_' + id] = j == null ? null : m.v.temperature_2m?.[j] ?? null; }
    return o;
  });
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function importText(text, name) {
  const msg = $('#import-msg');
  try {
    const ds = L.parseCSV(text, name || 'ייבוא', 'import');
    const tmp = { fc: new Map(), en: new Map() };
    const models = L.ingest(tmp, ds);
    for (const [id, m] of tmp.fc) { m.label = 'ייבוא · ' + id; m.step = L.stepHours(m); S.fc.set('import:' + id, m); }
    for (const [id, m] of tmp.en) { m.label = 'ייבוא · ' + id; m.id = id; m.step = L.stepHours(m); S.en.set('import:' + id, m); }
    msg.className = 'msg ok';
    msg.innerHTML = 'נטען: ' + esc(models.join(', ')) + ' · ' + bdi(ds.times.length) + ' שורות · ' + bdi(ds.times[0] + ' – ' + ds.times[ds.times.length - 1], true) + (ds.ignored.length ? '<br>התעלמות: ' + esc(ds.ignored.join(', ')) : '');
    renderAll();
  } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
}

// ---------- keys ----------
function loadKeys() {
  const k = store.get('keys');
  if (k) { keys.om = k.om || ''; keys.ims = k.ims || ''; $('#remember-keys').checked = true; }
  $('#key-om').value = keys.om; $('#key-ims').value = keys.ims;
}
function saveKeys() {
  keys.om = $('#key-om').value.trim(); keys.ims = $('#key-ims').value.trim();
  if ($('#remember-keys').checked) store.set('keys', { om: keys.om, ims: keys.ims }); else store.del('keys');
  clearCache(); updateCost();
}

// ---------- wiring ----------
function renderAll() {
  const D = compute();
  resetCharts();
  renderSummary(D); renderForecast(D); renderEnsemble(D); renderFog(D); renderVerify(); renderLog();
  $$('[data-win]').forEach(b => b.addEventListener('click', () => { S.win = +b.dataset.win; renderAll(); }));
  drawCharts();
  $('#export-csv').disabled = $('#export-json').disabled = !D;
  if (!$('#tab-radar').hidden) showRadar($('#tab-radar'), S.loc);
}

function initTabs() {
  const tabs = $$('[role="tab"]');
  const show = btn => {
    tabs.forEach(t => { const on = t === btn; t.setAttribute('aria-selected', on); t.tabIndex = on ? 0 : -1; $('#' + t.getAttribute('aria-controls')).hidden = !on; });
    btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const panel = $('#' + btn.getAttribute('aria-controls'));
    drawCharts(panel);
    if (panel.id === 'tab-radar') showRadar(panel, S.loc);
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => show(t));
    t.addEventListener('keydown', e => {
      const d = e.key === 'ArrowLeft' ? 1 : e.key === 'ArrowRight' ? -1 : 0; // RTL: left = next
      if (d) { const n = tabs[(i + d + tabs.length) % tabs.length]; n.focus(); show(n); }
    });
  });
}

function init() {
  initTabs();
  const saved = store.get('savedLocations');
  if (saved) { S.saved = saved; $('#remember-loc').checked = true; }
  renderSaved();
  loadKeys();
  $('#ims-box').hidden = !IMS_ENABLED;

  // settings: model checkboxes
  $('#fc-models').innerHTML = FORECAST_MODELS.map(m => `<label class="check"><input type="checkbox" data-fc="${m.id}" ${S.fcSel.has(m.id) ? 'checked' : ''}> ${esc(m.label)}</label>`).join('');
  $('#en-models').innerHTML = ENSEMBLE_MODELS.map(m => `<label class="check"><input type="checkbox" data-en="${m.key}" ${S.enSel.has(m.key) ? 'checked' : ''}> ${esc(m.label)}${m.optional ? ' <span class="muted small">אופציונלי</span>' : ''}</label>`).join('');
  $('#fc-models').addEventListener('change', e => { const id = e.target.dataset.fc; e.target.checked ? S.fcSel.add(id) : S.fcSel.delete(id); updateCost(); });
  $('#en-models').addEventListener('change', e => { const k = e.target.dataset.en; e.target.checked ? S.enSel.add(k) : S.enSel.delete(k); updateCost(); });

  $('#loc-form').addEventListener('submit', e => { e.preventDefault(); applyLocationInput(); });
  $('#geo').addEventListener('click', () => {
    if (!navigator.geolocation) { $('#loc-msg').className = 'msg err'; $('#loc-msg').textContent = 'הדפדפן לא תומך במיקום'; return; }
    $('#loc-msg').className = 'msg'; $('#loc-msg').textContent = 'מבקש מיקום מהדפדפן…';
    navigator.geolocation.getCurrentPosition(
      pos => setLocation({ lat: Math.round(pos.coords.latitude * 1e5) / 1e5, lon: Math.round(pos.coords.longitude * 1e5) / 1e5 }, $('#loc-label').value.trim()),
      err => { $('#loc-msg').className = 'msg err'; $('#loc-msg').textContent = err.code === 1 ? 'הגישה למיקום נדחתה' : 'לא הצלחתי לקבל מיקום'; },
      { enableHighAccuracy: true, timeout: 15000 });
  });
  $('#save-loc').addEventListener('click', () => {
    if (!S.loc) { applyLocationInput(); if (!S.loc) return; }
    const label = $('#loc-label').value.trim();
    S.saved = S.saved.filter(s => !(s.lat === S.loc.lat && s.lon === S.loc.lon));
    S.saved.push({ ...S.loc, label });
    persistSaved(); renderSaved();
  });
  $('#saved').addEventListener('change', e => { const s = S.saved[+e.target.value]; if (s) setLocation({ lat: s.lat, lon: s.lon }, s.label); e.target.value = ''; });
  $('#forget-loc').addEventListener('click', () => { S.saved = []; store.del('savedLocations'); renderSaved(); });
  $('#remember-loc').addEventListener('change', persistSaved);
  $('#share-loc').addEventListener('click', () => {
    if (!S.loc) return;
    if (!confirm('הקישור יכלול את הקואורדינטות. כל מי שיקבל אותו יראה את המיקום. להעתיק?')) return;
    navigator.clipboard?.writeText(location.origin + location.pathname + '#loc=' + S.loc.lat + ',' + S.loc.lon);
  });

  $('#refresh').addEventListener('click', refresh);

  // settings form
  $('#tz').addEventListener('change', e => { S.tzOverride = e.target.value.trim(); clearCache(); });
  $('#elev').addEventListener('change', e => { S.elevation = e.target.value.trim(); clearCache(); });
  $('#nodown').addEventListener('change', e => { S.noDownscale = e.target.checked; clearCache(); });
  $('#cell').addEventListener('change', e => { S.cell = e.target.value; clearCache(); });
  $('#fdays').addEventListener('change', e => { S.forecastDays = Math.max(1, Math.min(16, +e.target.value || 7)); e.target.value = S.forecastDays; updateCost(); });
  $('#pdays').addEventListener('change', e => { S.pastDays = Math.max(0, Math.min(92, +e.target.value || 0)); e.target.value = S.pastDays; });
  $('#sens').addEventListener('click', runSensitivity);
  $('#diag').addEventListener('click', runDiagnostics);

  // keys
  $('#keys-form').addEventListener('change', saveKeys);
  $$('[data-reveal]').forEach(b => b.addEventListener('click', () => { const i = $('#' + b.dataset.reveal); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; b.textContent = show ? 'הסתר' : 'הצג'; b.setAttribute('aria-pressed', show); }));
  $$('[data-test]').forEach(b => b.addEventListener('click', async () => {
    saveKeys();
    const out = $('#test-' + b.dataset.test);
    out.className = 'msg'; out.textContent = 'בודק…';
    const r = await testKey(b.dataset.test);
    out.className = 'msg ' + (r.ok ? 'ok' : 'err'); out.textContent = r.ok ? 'המפתח תקין' : r.error;
  }));
  $('#remember-keys').addEventListener('change', e => { if (e.target.checked && !confirm('המפתחות יישמרו בדפדפן הזה, וכל מי שמשתמש בו יוכל לקרוא אותם. להמשיך?')) e.target.checked = false; saveKeys(); });
  $('#forget-keys').addEventListener('click', () => { keys.om = keys.ims = ''; $('#key-om').value = $('#key-ims').value = ''; $('#remember-keys').checked = false; store.del('keys'); clearCache(); });

  // import / export
  $('#import-file').addEventListener('change', async e => { const f = e.target.files[0]; if (f) importText(await f.text(), f.name); e.target.value = ''; });
  $('#import-go').addEventListener('click', () => importText($('#import-text').value, 'הדבקה'));
  $('#export-csv').addEventListener('click', () => download('forecast.csv', L.toCSV(exportRows()), 'text/csv'));
  $('#export-json').addEventListener('click', () => download('forecast.json', JSON.stringify(exportRows(), null, 1), 'application/json'));

  // shared link: read once, then strip it from the address bar
  const m = location.hash.match(/loc=([^&]+)/);
  if (m) { const r = parseLocation(decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname + location.search); if (r.ok) setLocation({ lat: r.lat, lon: r.lon }); }

  updateCost();
  renderAll();
}

init();
