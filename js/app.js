import * as L from './logic.js?v=202612310612';
import { parseLocation } from './location.js?v=202612310612';
import { chart, drawCharts, resetCharts } from './charts.js?v=202612310612';
import { showRadar, resetRadar, radarEvidenceAt } from './radar.js?v=202612310612';
import { helpBtn, initHelp } from './help.js?v=202612310612';
import { FORECAST_MODELS, ENSEMBLE_MODELS, FORECAST_VARS, ENSEMBLE_VARS, PREV_VARS, PREV_LEADS, ICON_VIS_CUTOFF,
  HOSTS, RAIN_THRESHOLDS, VERIFY_DAYS, IMS_ENABLED } from './config.js?v=202612310612';
import { keys, request, fetchModel, buildUrl, redact, clearCache, testKey, imsHeaders, host, statusText } from './api.js?v=202612310612';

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
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; /* storage blocked or full */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } },
};

const S = {
  loc: null, label: '', saved: [], tzOverride: '', elevation: '', noDownscale: false, cell: 'land',
  forecastDays: store.get('forecastDays') || 3, pastDays: 0, again: false,
  fcSel: new Set(FORECAST_MODELS.map(m => m.id)), enSel: new Set(ENSEMBLE_MODELS.filter(m => !m.optional).map(m => m.key)),
  fc: new Map(), en: new Map(), log: [], coverage: new Map(), // per location, memory only
  invalid: new Set(store.get('invalidModels') || []), enIds: store.get('ensembleIds') || {},
  fog: { ...L.FOG_DEFAULTS }, verify: null, auto: true, verifying: false, win: 48, lastUpdate: null, busy: false,
  imported: [], open: new Set(), status: null, avail: 0, keepLast: store.get('keepLast') ?? true,
};

// ---------- location ----------
function setLocation(loc, label = '') {
  const changed = !S.loc || S.loc.lat !== loc.lat || S.loc.lon !== loc.lon;
  S.loc = loc; S.label = label;
  if (changed) { resetRadar(); clearCache(); S.fc.clear(); S.en.clear(); S.coverage.clear(); S.verify = null; S.log = []; S.lastUpdate = null; }
  $('#loc-input').value = loc.lat + ', ' + loc.lon;
  $('#loc-label').value = label;
  updateCost();
  renderAll();
  if (changed || !S.lastUpdate) refresh();
}

function setStatus(kind, html) {
  const el = $('#status');
  el.className = 'status' + (kind ? ' ' + kind : '');
  el.innerHTML = html;
  $('#refresh').hidden = !(S.loc && !S.busy);
}

function applyLocationInput() {
  const r = parseLocation($('#loc-input').value);
  if (!r.ok) { setStatus('err', esc(r.error)); return; }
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
  const spent = rows => rows.reduce((s, r) => s + (r.cost || 0), 0);
  const last = spent(S.log), ver = S.verify ? spent(S.verify.log) : 0;
  $('#cost').innerHTML = 'כל רענון: ' + bdi(c.total) + ' בקשות (' + bdi(c.fc) + ' מודלים רגילים, ' + bdi(c.en) + ' אנסמבל).'
    + (last ? ' לפי שירות התחזית, הרענון האחרון נספר כ-' + bdi(Math.round(last)) + ' קריאות' + (ver ? ', ובדיקת הדיוק כ-' + bdi(Math.round(ver)) : '') + '.' : '')
    + ' המכסה החינמית: 10,000 קריאות ביום לכל חיבור אינטרנט';
}

// ---------- refresh ----------
function logRow(row) { S.log.push(row); renderLog(); }

async function refresh() {
  if (!S.loc) { $('#loc-input').focus(); return; }
  if (S.busy) { S.again = true; return; } // settings changed or tapped again mid-fetch: run once more at the end
  S.again = false;
  if (navigator.onLine === false) { // no connection: keep what is on screen, say from when
    if (S.fc.size && S.lastUpdate) setStatus('warn', (S.label ? esc(S.label) + ' · ' : '') + 'אין חיבור · מציג נתונים מ-' + bdi(S.lastUpdate.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })));
    else setStatus('err', 'אין חיבור לאינטרנט');
    return;
  }
  S.busy = true; S.log = [];
  S.nextFc = new Map(); S.nextEn = new Map(); // new data lands here; what is on screen stays until it has arrived
  setStatus('', 'מושך תחזית…');
  renderAll();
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
  S.busy = false;
  const okRows = S.log.filter(r => r.ok).length;
  const where = (S.label ? esc(S.label) + ' · ' : '');
  const hhmm = d => bdi(d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }));
  if (okRows) {
    S.fc = S.nextFc; S.en = S.nextEn; S.lastUpdate = new Date();
    setStatus('', where + 'עודכן ב-' + hhmm(S.lastUpdate) + ' · ' + bdi(okRows) + ' מקורות');
  } else if (S.fc.size && S.lastUpdate) {
    // no connection (or the service is down): keep showing the last data, from the current hour on
    setStatus('warn', where + (navigator.onLine === false ? 'אין חיבור' : S.log.some(r => r.status === 429) ? 'נגמרה מכסת הבקשות' : 'לא התקבלו נתונים חדשים') + ' · מציג נתונים מ-' + hhmm(S.lastUpdate));
  } else if (S.log.some(r => r.status === 429)) setStatus('err', 'שירות התחזית חסם זמנית: נגמרה מכסת הבקשות. נסה מאוחר יותר, או עם פחות ימי תחזית');
  else setStatus('err', 'לא התקבלו נתונים. בדוק את החיבור לאינטרנט ונסה שוב');
  S.nextFc = S.nextEn = null;
  updateCost();
  if (S.again) { renderAll(); return refresh(); }
  if (okRows) { checkRadar(); saveLast(); }
  if (okRows && (!S.verify || S.verify.key !== locKey())) setTimeout(() => runVerification({ auto: true }), 0); // once per location per session
  updateCost();
  renderAll();
}

// Radar "now" at the forecast point: lets the next hours tell model fog-drizzle from real rain. Failures are silent.
async function checkRadar() {
  const key = locKey();
  S.radarEv = null;
  try {
    const ev = await radarEvidenceAt(S.loc);
    if (key !== locKey()) return;
    S.radarEv = ev ? { ...ev, key } : null;
    renderAll();
  } catch { /* radar unavailable: forecast stays model-only */ }
}

// ---------- last search, kept on this device ----------
// The last location and its fetched forecast, so the next visit shows it at once. On by default (asked for), can be
// turned off and wiped in settings. Lives only in this browser's localStorage, never in the URL or on a server.
const LAST_KEY = 'lastForecast', LAST_MAX_AGE = 30 * 60e3;
function saveLast() {
  if (!S.keepLast || !S.loc) return;
  const fc = [...S.fc].map(([id, m]) => [id, { times: m.times, v: m.v, meta: m.meta, label: m.label, step: m.step }]);
  const en = [...S.en].map(([k, m]) => [k, { times: m.times, members: [...m.members], meta: m.meta, label: m.label, id: m.id, step: m.step }]);
  // accuracy check summary (weights, bias, range) without the raw observation series
  const V = S.verify && S.verify.key === locKey() ? { ...S.verify, obsT: undefined, obsP: undefined, obsN: S.verify.obsT?.size ?? S.verify.obsN, log: [] } : null;
  const snap = { v: 1, at: S.lastUpdate?.getTime() || Date.now(), loc: S.loc, label: S.label, forecastDays: S.forecastDays, fc, en, verify: V };
  if (!store.set(LAST_KEY, snap)) store.set(LAST_KEY, { ...snap, en: [] }); // too big for storage: keep the models without ensembles
}
function loadLast() {
  if (!S.keepLast) return false;
  const snap = store.get(LAST_KEY);
  if (!snap || snap.v !== 1 || !snap.loc) return false;
  S.loc = snap.loc; S.label = snap.label || '';
  S.fc = new Map(snap.fc.map(([id, m]) => [id, m]));
  S.en = new Map(snap.en.map(([k, m]) => [k, { ...m, members: new Map(m.members) }]));
  S.lastUpdate = new Date(snap.at);
  S.verify = snap.verify ? { ...snap.verify, at: new Date(snap.verify.at) } : null;
  $('#loc-input').value = S.loc.lat + ', ' + S.loc.lon;
  $('#loc-label').value = S.label;
  const age = Date.now() - snap.at;
  setStatus('', (S.label ? esc(S.label) + ' · ' : '') + 'נתונים שמורים מ-' + bdi(S.lastUpdate.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })));
  renderAll();
  if (age > LAST_MAX_AGE) refresh(); // older than 30 minutes: fetch fresh data now that the page is open
  else checkRadar();                   // fresh: only the radar check (RainViewer, not the forecast quota)
  return true;
}

function missingVars(v, requested) {
  return requested.filter(k => !v[k] || v[k].every(x => x == null));
}

function takeForecast(id, label, r) {
  const row = { host: host('forecast'), model: label, status: r.status, ms: r.ms, ok: false, cost: r.cost };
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
    S.nextFc.set(id, m);
    Object.assign(row, { ok: true, rows: m.times.length, missing: [...missingVars(m.v, r.vars), ...r.dropped], step: m.step, elevation: ds.meta.elevation });
  } catch (e) { row.note = e.message; }
  logRow(row);
}

async function fetchEnsemble(key, p) {
  const def = ENSEMBLE_MODELS.find(m => m.key === key);
  const ids = S.enIds[key] ? [S.enIds[key]] : def.ids.filter(id => !S.invalid.has('e:' + id));
  for (const id of ids) {
    const r = await fetchModel('ensemble', '/v1/ensemble', id, ENSEMBLE_VARS, p);
    const row = { host: host('ensemble'), model: def.label + ' · ' + id, status: r.status, ms: r.ms, ok: false, cost: r.cost };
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
      S.nextEn.set(key, m);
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
const FAM_DET = Object.fromEntries(FORECAST_MODELS.map(m => [m.id, m.family]));
const FAM_ENS = Object.fromEntries(ENSEMBLE_MODELS.map(m => [m.key, m.family]));
const DET_OF_FAM = Object.fromEntries(FORECAST_MODELS.map(m => [m.family, m.id]));
const famDet = id => FAM_DET[id] || id, famEns = key => FAM_ENS[key] || key;
const locKey = () => S.loc ? S.loc.lat + ',' + S.loc.lon : '';

// Pool all ensemble members onto the axis, so logic functions see one virtual model. memberFam maps member -> family.
function pooled(times) {
  const members = new Map(), memberFam = new Map(), count = new Map();
  for (const [key, m] of S.en) {
    prep(m);
    for (const [mid, vals] of m.members) {
      const out = {};
      for (const v of Object.keys(vals)) out[v] = times.map(t => { const i = at(m, t); return i == null ? null : vals[v][i]; });
      if (!useVisFor(m.id)) delete out.visibility;
      members.set(key + ':' + mid, out);
      memberFam.set(key + ':' + mid, { fam: famEns(key), key });
    }
    count.set(key, m.members.size);
  }
  return { times, members, memberFam, count };
}

// Lead day (1, 2, 3+) of a local wall-clock hour key, for lead-dependent weights and ranges.
function leadOf(t, tz) {
  const h = (Date.parse(t + ':00Z') - Date.parse(L.nowKey(tz) + ':00Z')) / 3.6e6;
  return Math.max(1, Math.min(3, Math.ceil(Math.max(h, 1) / 24)));
}
const autoOn = () => S.auto && S.verify && S.verify.key === locKey();
// Temperature weight of a family at a lead: accuracy weight (mean 1) when it beat equal weights in the test, else 1.
function tempW(fam, lead) {
  const b = autoOn() ? S.verify.blend?.[lead] : null;
  if (!b || !b.useSkill || !b.weights) return 1;
  const id = DET_OF_FAM[fam], ids = Object.keys(b.weights);
  return id && b.weights[id] != null ? b.weights[id] * ids.length : 1;
}
function rainW(fam) {
  const r = autoOn() ? S.verify.rainW : null;
  const id = DET_OF_FAM[fam];
  return r && r.enough && id && r.w[id] != null ? r.w[id] : 1;
}

function hourUTC(t) {
  // bias tables are in UTC hours; convert a local wall-clock key using the model's offset
  const off = [...S.fc.values()][0]?.meta?.utcOffset || 0;
  return new Date(Date.parse(t + ':00Z') - off * 1000).getUTCHours();
}

// Fog probability per model on its own time axis (timing-corrected), cached on the model object.
function modelFog(id, m) {
  if (!m._fog) {
    const uv = useVisFor(id), p = [], parts = [];
    const elev = m.meta?.elevation ?? null;
    for (let j = 0; j < m.times.length; j++) { const f = L.fogProb(L.fogFeatures(m.v, j, uv, elev)); p.push(f ? f.p : null); parts.push(f ? f.parts : null); }
    // models that output visibility compute fog itself (cloud water at the surface), the others only give indirect signs
    m._fog = { p: L.fogTiming(p), parts, hasVis: uv && !!m.v.visibility?.some(x => x != null) };
  }
  return m._fog;
}
const FOG_SIGNALS = { direct: 'מודל מחשב ראות מתחת ל-1 ק״מ או ערפל', lowlevel: 'ענן בגובה הקרקע במודל', drizzle: 'טפטוף קל באוויר רווי', sat: 'טמפרטורה קרובה לנקודת הטל', calm: 'רוח חלשה', inversion: 'אינברסיה (אוויר חם מעל)', fsi: 'מדד יציבות FSI נמוך', cooling: 'לילה בהיר', wet: 'גשם ב-24 השעות האחרונות', trend: 'מתקרר לכיוון רוויה' };

function compute() {
  const ax = axis();
  if (!ax) return null;
  const { times, tz } = ax;
  const pool = pooled(times);
  const dets = [...S.fc.entries()].map(([id, m]) => ({ id, m: prep(m), fam: famDet(id), bc: autoOn() && S.verify.bias?.[id]?.enabled ? S.verify.bias[id].bias : null }));
  // member weights: family weight split over that model's members (so a 51-member model does not outvote a 31-member one)
  const memberW = (k, w) => { const f = pool.memberFam.get(k); return w(f.fam) / pool.count.get(f.key); };
  const rainMW = new Map([...pool.members.keys()].map(k => [k, memberW(k, rainW)]));
  pool.rainW = rainMW;
  // drizzle vs rain for every member hour (fog drizzle must not count as rain)
  pool.cls = new Map([...pool.members].map(([k, mem]) => [k, L.precipClasses(mem)]));
  const rows = times.map((t, i) => {
    const lead = leadOf(t, tz);
    const raw = dets.map(d => {
      const j = at(d.m, t);
      let v = j == null ? null : d.m.v.temperature_2m?.[j] ?? null;
      if (v != null && d.bc) v -= d.bc[hourUTC(t)];
      return { id: d.id, fam: d.fam, value: v };
    });
    for (const [key, m] of S.en) raw.push({ id: 'ens:' + key, fam: famEns(key), value: L.mean(L.ensValuesAt(prep(m), 'temperature_2m', at(m, t) ?? -1)) });
    const perFam = {};
    for (const s of raw) if (s.value != null) perFam[s.fam] = (perFam[s.fam] || 0) + 1;
    const c = L.consensus(raw.map(s => ({ ...s, weight: s.value == null ? 0 : tempW(s.fam, lead) / perFam[s.fam] })));
    // "feels like": Open-Meteo's apparent temperature (heat index / wind chill from temperature, humidity, wind, sun),
    // blended with the same family weights as the temperature
    const fl = dets.map(d => { const j = at(d.m, t); return { v: j == null ? null : d.m.v.apparent_temperature?.[j] ?? null, w: tempW(d.fam, lead) }; }).filter(x => x.v != null);
    const feels = fl.length ? L.weightedMedian(fl.map(x => x.v), fl.map(x => x.w)) : null;
    // ensemble quantiles, family-weighted
    const hoursAhead = (Date.parse(t + ':00Z') - Date.parse(L.nowKey(tz) + ':00Z')) / 3.6e6;
    const rw = S.radarEv && S.radarEv.key === locKey() ? L.radarWeight(S.radarEv, hoursAhead) : 0;
    const ev = [], ew = [], pv = [], pw = [], pc = [], ph = [];
    for (const [k, mem] of pool.members) {
      const a = mem.temperature_2m?.[i], p = mem.precipitation?.[i];
      if (a != null) { ev.push(a); ew.push(memberW(k, f => tempW(f, lead))); }
      if (p != null) { pv.push(p); pw.push(rainMW.get(k)); pc.push(pool.cls.get(k)?.[i] ?? null); ph.push(mem.relative_humidity_2m?.[i] ?? null); }
    }
    const q = x => L.weightedQuantile(ev, ew, x);
    const ens = ev.length ? { n: ev.length, p10: q(0.1), p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) } : null;
    // range: calibrated by last month's errors of the blend at this lead, never narrower than the ensemble
    let range = null;
    if (c) {
      const b = autoOn() ? S.verify.blend?.[lead] : null;
      const lo = [b?.enough ? c.value + b.lo : null, ens?.p10 ?? (b?.enough ? null : c.min)].filter(v => v != null);
      const hi = [b?.enough ? c.value + b.hi : null, ens?.p90 ?? (b?.enough ? null : c.max)].filter(v => v != null);
      range = { lo: Math.min(...lo), hi: Math.max(...hi), calibrated: !!b?.enough };
    }
    const precDet = dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.precipitation?.[j] ?? null; }).filter(v => v != null).sort((a, b) => a - b);
    const probDet = dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.precipitation_probability?.[j] ?? null; }).filter(v => v != null);
    const fogs = dets.map(d => { const j = at(d.m, t), F = modelFog(d.id, d.m); return j == null || F.p[j] == null ? null : { p: F.p[j], parts: F.parts[j], w: F.hasVis ? 2 : 1 }; }).filter(Boolean);
    let fe = null; // ensemble: weighted share of members that saturate near the ground
    if (pool.members.size) { let w = 0, h = 0; for (const [k, mem] of pool.members) { const x = L.memberFog(mem, i, S.fog); if (x == null) continue; const mw = memberW(k, () => 1); w += mw; h += x * mw; } fe = w ? 100 * h / w : null; }
    const wsum = pw.reduce((s, w) => s + w, 0);
    return {
      t, lead, c, ens, range, feels,
      pq: pv.length ? { p50: L.weightedQuantile(pv, pw, 0.5), p90: L.weightedQuantile(pv, pw, 0.9) } : null,
      // very light precipitation (< 0.5 mm/h) while the radar shows no rain on its way: mostly fog the models drew as rain
      // only in near-saturated air (RH ≥ 95%), where fog is a real explanation: the radar can miss rain from low clouds
      // (beam above the rain far from the radar or behind hills), so a dry radar alone never cancels rain
      rain: RAIN_THRESHOLDS.map(th => (pv.length ? 100 * pv.reduce((s, v, k) => s + (v >= th && pc[k] === 'rain' ? pw[k] * (v < 0.5 && (ph[k] ?? 0) >= 95 ? 1 - rw : 1) : 0), 0) / wsum : null)),
      fogRadar: pv.length && rw ? 100 * rw * pv.reduce((s, v, k) => s + (v >= 0.1 && v < 0.5 && (ph[k] ?? 0) >= 95 ? pw[k] : 0), 0) / wsum : 0,
      rw,
      drizzle: pv.length ? 100 * pv.reduce((s, v, k) => s + (pc[k] === 'drizzle' ? pw[k] : 0), 0) / wsum : null,
      gust: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.wind_gusts_10m?.[j]; })),
      dewSpread: L.mean(dets.map(d => { const j = at(d.m, t); const a = j == null ? null : d.m.v.temperature_2m?.[j], b = j == null ? null : d.m.v.dew_point_2m?.[j]; return a == null || b == null ? null : a - b; })),
      precDet: precDet.length ? L.quantile(precDet, .5) : null, probDet: probDet.length ? L.mean(probDet) : null,
      fogDet: fogs.length ? fogs.reduce((s, f) => s + f.p * f.w, 0) / fogs.reduce((s, f) => s + f.w, 0) : null, fogEns: fe,
      fogModels: fogs.filter(f => f.p >= 30).length, fogN: fogs.length,
      fogSignals: Object.keys(FOG_SIGNALS).filter(k => { const hot = fogs.filter(f => f.p >= 30); return hot.length && hot.filter(f => f.parts && f.parts[k] > 0.5).length >= hot.length / 2; }),
      wind: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.wind_speed_10m?.[j]; })),
      ...(() => {
        const vs = dets.filter(d => useVisFor(d.id)).map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.visibility?.[j] ?? null; }).filter(v => v != null).sort((a, b) => a - b);
        return { vis: vs.length ? L.quantile(vs, 0.5) : null, visMin: vs.length ? vs[0] : null, visN: vs.length };
      })(),
      rh: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.relative_humidity_2m?.[j]; })),
      low: L.mean(dets.map(d => { const j = at(d.m, t); return j == null ? null : d.m.v.cloud_cover_low?.[j]; })),
    };
  });
  const ensT = L.fogTiming(rows.map(r => r.fogEns));
  rows.forEach((r, k) => {
    r.fogEns = ensT[k];
    // mainly the ensemble (~170 runs saturating or not), the deterministic models' fog score as the smaller part
    const base = r.fogDet != null && r.fogEns != null ? FOG_W_DET * r.fogDet + FOG_W_ENS * r.fogEns : r.fogDet ?? r.fogEns;
    r.fogModel = base;
    r.fog = base == null ? (r.fogRadar ? r.fogRadar : null) : 100 * (1 - (1 - base / 100) * (1 - (r.fogRadar || 0) / 100)); // either signal
  });
  return { times, tz, rows, pool };
}

// Rain over a window, weighted per member by its family's rain weight.
function windowRain(D, idx, thr = 0.1) {
  let w = 0, hit = 0;
  const totals = [], tw = [];
  for (const [k, mem] of D.pool.members) {
    const a = mem.precipitation;
    if (!a) continue;
    let s = 0, seen = false;
    const cls = D.pool.cls.get(k);
    const rh = mem.relative_humidity_2m;
    for (const i of idx) if (a[i] != null) { seen = true; if (!cls || cls[i] === 'rain') s += a[i] * (a[i] < 0.5 && (rh?.[i] ?? 0) >= 95 ? 1 - (D.rows[i]?.rw || 0) : 1); } // drizzle, and radar-dry light rain in saturated air, are not rain
    if (!seen) continue;
    const mw = D.pool.rainW.get(k) ?? 1;
    w += mw; if (s >= thr) hit += mw;
    totals.push(s); tw.push(mw);
  }
  return w ? { p: 100 * hit / w, n: totals.length, p10: L.weightedQuantile(totals, tw, 0.1), p50: L.weightedQuantile(totals, tw, 0.5), p90: L.weightedQuantile(totals, tw, 0.9) } : null;
}

// ---------- formatting ----------
// "ביום ג׳ 06:00": the weekday label already starts with "יום", so the prefix is just ב
function atTime(t) { return 'ב' + timeLabel(t); }
function timeLabel(t, withDay = true) {
  const d = new Date(t + ':00Z');
  const hh = t.slice(11, 16);
  if (!withDay) return hh;
  // a weekday alone is ambiguous from a week ahead on, so those get the date too
  const far = d - Date.now() > 6 * 864e5 ? ` ${d.getUTCDate()}/${d.getUTCMonth() + 1}` : '';
  return new Intl.DateTimeFormat('he-IL', { weekday: 'short', timeZone: 'UTC' }).format(d) + far + ' ' + hh;
}
function tempRange(r) {
  if (!r.c) return '–';
  const lo = r.range?.lo ?? r.c.min, hi = r.range?.hi ?? r.c.max;
  return `<span class="fig">${bdi(n1(r.c.value) + '°', true)}</span> <span class="range">${bdi(n1(lo) + '–' + n1(hi), true)}</span>`;
}
function agreeTag(a) { return a ? `<span class="agree agree-${a}">${AGREE[a]}</span>` : '<span class="agree">מקור יחיד</span>'; }
function fogTag(v) {
  if (v == null) return '–';
  const lvl = v >= FOG_YES ? 'hi' : v >= FOG_MAYBE ? 'mid' : 'lo';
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
  series.push({ name: 'טווח סביר', type: 'band', cls: 's-band', lo: rows.map(r => r.range?.lo ?? null), hi: rows.map(r => r.range?.hi ?? null) });
  if (withModels) for (const [id, m] of S.fc) series.push({ name: m.label, type: 'line', cls: 's-model', thin: true, noLegend: true, noTip: true, vals: rows.map(r => { const j = at(prep(m), r.t); return j == null ? null : m.v.temperature_2m?.[j] ?? null; }) });
  series.push({ name: 'תחזית משולבת', type: 'line', cls: 's-main', vals: rows.map(r => r.c?.value ?? null) });
  const tip = withModels ? i => {
    const r = rows[i];
    const list = [...S.fc.values()].map(m => { const j = at(m, r.t); const v = j == null ? null : m.v.temperature_2m?.[j]; return { name: m.label, v }; }).filter(x => x.v != null).sort((a, b) => b.v - a.v);
    return [{ name: 'משולבת', cls: 's-main', type: 'line', value: r.c ? fT(r.c.value) : null }, ...list.map(x => ({ name: x.name, cls: 's-model', type: 'line', value: fT(x.v) }))];
  } : i => {
    const r = rows[i];
    return [{ name: 'משולבת', cls: 's-main', type: 'line', value: r.c ? fT(r.c.value) : null },
      { name: 'טווח סביר', cls: 's-band', value: r.range ? fT(r.range.lo) + '–' + fT(r.range.hi) : null },
      { name: 'מרגיש כמו', value: r.feels != null ? fT(r.feels) : null },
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
    series: [...RAIN_THRESHOLDS.map((th, k) => ({ name: 'גשם ' + th + ' מ״מ ומעלה', type: 'line', cls: RAIN_CLS[k], vals: rows.map(r => r.rain[k]) })),
      ...(rows.some(r => (r.drizzle ?? 0) >= 10) ? [{ name: 'גשם חלש מאוד במודלים', type: 'line', cls: 's-ink', dash: true, vals: rows.map(r => r.drizzle) }] : [])], label: 'סיכוי לגשם' };
}

const fVis = m => (m == null ? null : m >= 10000 ? '10+ ק״מ' : m >= 1000 ? (Math.round(m / 100) / 10) + ' ק״מ' : Math.round(m / 50) * 50 + ' מ׳');
// Visibility from the models that compute it themselves (cloud water at the surface): median line, band down to the
// worst model, line at 1 km (below it is fog). Capped at 10 km so the low end, where fog lives, stays readable.
function visCfg(rows) {
  const km = v => (v == null ? null : Math.min(10, v / 1000));
  return { times: rows.map(r => r.t), height: 150, y: { min: 0, max: 10, fmt: v => String(Math.round(v)), refs: [{ v: 1 }] },
    series: [
      { name: 'הטווח עד המודל הפסימי', type: 'band', cls: 's-band', lo: rows.map(r => km(r.visMin)), hi: rows.map(r => km(r.vis)) },
      { name: 'ראות (חציון)', type: 'line', cls: 's-fogline', vals: rows.map(r => km(r.vis)) }],
    tip: i => { const r = rows[i]; return [{ name: 'ראות (חציון)', cls: 's-fogline', type: 'line', value: fVis(r.vis) }, { name: 'המודל הפסימי', value: fVis(r.visMin) }, { name: 'מודלים', value: r.visN ? String(r.visN) : null }]; },
    label: 'ראות לפי שעה' };
}
function visBlock(rows) {
  return rows.some(r => r.vis != null) ? block('ראות', 'ק״מ, לפי המודלים שמחשבים ראות. מתחת לקו של 1 ק״מ זה ערפל', visCfg(rows)) : '';
}

function fogCfg(rows) {
  return { times: rows.map(r => r.t), height: 150, y: { min: 0, max: 100, fmt: fPct, refs: [{ v: FOG_MAYBE }, { v: FOG_YES }] },
    series: [{ name: 'סיכוי לערפל', type: 'bars', cls: 's-fog', vals: rows.map(r => r.fog ?? null) }],
    tip: i => { const r = rows[i]; return [{ name: 'סיכוי משולב', cls: 's-fog', value: r.fog == null ? null : fPct(r.fog) }, { name: 'מודלים שמסמנים', value: r.fogN ? r.fogModels + '/' + r.fogN : null }, { name: 'ריצות אנסמבל', value: r.fogEns == null ? null : fPct(r.fogEns) }, { name: 'ראות', value: fVis(r.vis) }, ...(r.fogRadar ? [{ name: 'גשם חלש בלי גשם במכ״ם', value: fPct(r.fogRadar) }] : [])]; },
    label: 'סיכוי לערפל' };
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

function staleNote(stale) { return stale ? '<p class="msg warn">הנתונים ישנים. לחץ "רענן" למעלה</p>' : ''; }
const fogOf = r => r.fog ?? null;
const FOG_YES = 65, FOG_MAYBE = 30;
const FOG_W_ENS = 0.7, FOG_W_DET = 0.3; // fog chance: mainly ensemble, user's call after a 64% reading during real fog (2026-12-03) // 65%+ = fog expected (very likely), 30–65% = possible

// "ה׳ 03:00–08:00" (HTML): times isolated left-to-right so the range does not flip in RTL text; both ends get the
// weekday only when the window crosses midnight.
// nowT = first hour of the range (fog already on: "מעכשיו"), lastT = last hour of the range (fog goes on past it).
function spanLabel(w, nowT, lastT) {
  const day = t => esc(timeLabel(t).replace(/\s\d\d:\d\d$/, '')), hh = t => t.slice(11, 16);
  const end = `${day(w.to)} ${bdi(hh(w.to), true)}`;
  const past = w.to === lastT ? ' (סוף התחזית)' : '';
  if (w.from === nowT) return `מעכשיו עד ${end}${past}`;
  if (w.from === w.to) return `${day(w.from)} ${bdi(hh(w.from), true)}${past}`;
  return (w.from.slice(0, 10) === w.to.slice(0, 10) ? `${day(w.from)} ${bdi(hh(w.from) + '–' + hh(w.to), true)}`
    : `${day(w.from)} ${bdi(hh(w.from), true)} עד ${end}`) + past;
}
// Every window in the range: the expected ones (65%+), else the possible ones (30%+), each with its peak.
function fogWindowsLine(rows) {
  const yes = L.fogWindows(rows, FOG_YES), maybe = L.fogWindows(rows, FOG_MAYBE);
  const nowT = rows[0]?.t, lastT = rows[rows.length - 1]?.t;
  const list = ws => ws.map(w => `<span class="fog-win">${spanLabel(w, nowT, lastT)} <span class="muted">· שיא ${bdi(pct(w.peak), true)}</span></span>`).join('');
  if (yes.length) return `<b>צפוי ערפל</b>${list(yes)}`;
  if (maybe.length) return `<b>ייתכן ערפל</b>${list(maybe)}`;
  return '';
}

function renderSummary(D) {
  const el = $('#tab-summary');
  if (!D) { el.innerHTML = emptyState(); return; }
  const W24 = sliceWindow(D, 24), Wn = sliceWindow(D, S.win);
  const now = W24.rows[0];
  const ens = D.pool.members.size > 0;
  const winProb = hours => (ens ? windowRain(D, sliceWindow(D, hours).idx)?.p ?? null : null);
  const tot = ens ? windowRain(D, W24.idx) : null;
  const fogMax = W24.rows.reduce((b, r) => { const v = fogOf(r) ?? -1; return v > b.v ? { v, t: r.t } : b; }, { v: -1, t: null });
  const fogInWin = Wn.rows.some(r => (fogOf(r) ?? 0) >= 30);
  const rainInWin = Wn.rows.some(r => (r.rain[0] ?? 0) >= 5 || (r.drizzle ?? 0) >= 20);
  const drizzle24 = Math.max(0, ...W24.rows.map(r => r.drizzle ?? 0));
  const lo = now?.range?.lo ?? null, hi = now?.range?.hi ?? null;
  const p3 = winProb(3), p24 = winProb(24);
  const dry24 = (p24 ?? 0) < 5 && !(tot && tot.p90 >= 0.1);
  const drizzleRow = drizzle24 >= 30 ? `<div><dt>גשם חלש מאוד במודלים</dt><dd><b>${bdi(pct(drizzle24), true)}</b><span class="dd-note">לא נספר כגשם, לרוב זה ערפל או עננות נמוכה</span></dd></div>` : '';
  const rev = S.radarEv && S.radarEv.key === locKey() ? S.radarEv : null;
  const radarNote = !rev ? '' : rev.overheadKm != null && rev.overheadKm <= 10
    ? '<p class="radar-note">המכ״ם: יש גשם מעל הנקודה עכשיו</p>'
    : rev.upwindKm != null
      ? `<p class="radar-note">המכ״ם: גשם בדרך, כ-${bdi(Math.round(rev.upwindKm))} ק״מ, יכול להגיע בעוד כ-${bdi(Math.max(1, Math.round(rev.upwindKm / rev.speedKmh)))} שעות</p>`
      : '<p class="radar-note">המכ״ם: אין גשם בדרך כרגע. בשעות הקרובות, גשם חלש מאוד שהמודלים חוזים באוויר רווי נספר כערפל</p>';
  const rainRows = dry24
    ? `<div><dt>גשם</dt><dd>לא צפוי ב-24 השעות הקרובות</dd></div>`
    : `<div><dt>גשם ב-3 השעות הקרובות</dt><dd><b>${bdi(pct(p3), true)}</b></dd></div>
       <div><dt>גשם ב-24 השעות הקרובות</dt><dd><b>${bdi(pct(p24), true)}</b>${tot && tot.n && tot.p90 >= 0.1 ? ` <span class="muted">· בערך ${bdi(n1(tot.p50))} מ״מ (${bdi(n1(tot.p10) + '–' + n1(tot.p90))})</span>` : ''}</dd></div>`;
  // fog windows over the whole fetched forecast from now, not only the range shown in the charts
  const fogLine = fogWindowsLine(sliceWindow(D, 'all').rows);
  el.innerHTML = `
    ${staleNote(W24.stale)}
    <section class="lead">
      <div class="lead-main">
        <div class="sec-head"><div class="eyebrow">${now ? esc(timeLabel(now.t)) : ''}</div>${helpBtn('summary')}</div>
        <div class="big">${now?.c ? bdi(n1(now.c.value) + '°', true) : '–'}</div>
        ${now?.feels != null ? `<div class="feels">מרגיש כמו <b>${bdi(n1(now.feels) + '°', true)}</b></div>` : ''}
        <div class="sub">${now?.c ? 'בין ' + bdi(n1(lo) + '° ל-' + n1(hi) + '°') : ''} ${now?.c ? agreeTag(now.c.agreement) : ''}</div>
      </div>
      <dl class="facts">
        ${rainRows}${drizzleRow}
        <div><dt>ערפל, עד סוף התחזית</dt><dd>${fogLine || '<b>לא צפוי ערפל</b>'}</dd></div>
      </dl>
      ${radarNote}
    </section>
    <div class="sec-head charts-head">${winControl()}${helpBtn('charts')}</div>
    ${block('טמפרטורה', '', tempChartCfg(Wn.rows, false))}
    ${rainInWin ? `${ens ? block('סיכוי לגשם', '', rainProbCfg(Wn.rows)) : ''}${block('כמות משקעים', 'מ״מ לשעה, כולל טפטוף', precipChartCfg(Wn.rows))}`
      : beyondDay() ? `<p class="quiet-line">לא צפוי גשם ${esc(winName(S.win))}</p>` : ''}
    ${fogInWin ? block('סיכוי לערפל', 'הקווים: 30% ייתכן, 65% צפוי', fogCfg(Wn.rows)) + visBlock(Wn.rows) : beyondDay() ? `<p class="quiet-line">אין סימני ערפל ${esc(winName(S.win))}</p>` : ''}
    ${asTable('הצג כטבלה', `<div class="table-wrap"><table>
      <thead><tr><th>שעה</th><th>טמפ׳</th><th>גשם</th><th>ערפל</th><th>ראות</th></tr></thead>
      <tbody>${Wn.rows.map(r => `<tr><td>${esc(timeLabel(r.t))}</td><td>${tempRange(r)}</td><td>${bdi(pct(r.rain[0] ?? r.probDet), true)}</td><td>${fogTag(fogOf(r))}</td><td>${r.vis == null ? '–' : bdi(fVis(r.vis))}</td></tr>`).join('')}</tbody>
    </table></div>`)}`;
}

function emptyState() {
  return S.loc
    ? (S.busy ? '<div class="empty"><p>מושך תחזית…</p></div>' : '<div class="empty"><p>אין עדיין נתונים</p><p class="muted">לחץ "רענן" למעלה</p></div>')
    : `<div class="empty"><p>הדבק קואורדינטות למעלה, או לחץ "המיקום שלי"</p><p class="muted">אפשר להדביק גם קישור מ-Google Maps</p><p>${helpBtn('start')}</p></div>`;
}

function winName(h) { return h === 'all' ? 'עד סוף התחזית' : h === 168 ? 'בשבוע הקרוב' : `ב${h === 24 ? '24 השעות' : h === 48 ? 'יומיים' : '3 הימים'} הקרובים`; }
function beyondDay() { return S.win === 'all' ? S.avail > 24 : S.win > 24; }
// Hours from now that actually have a forecast (the fetched days start at midnight, so less than days × 24).
function availHours(D) {
  if (!D) return 0;
  const { keys, stale } = L.windowKeys(D.times, D.tz, 'all');
  if (stale) return 0;
  const set = new Set(keys);
  return D.rows.filter(r => set.has(r.t) && r.c).length;
}
// Fixed ranges shorter than the fetched data, then the full range. A range as long as the data is the full range.
function winOptions() { return [...[24, 48, 72, 168].filter(h => h < S.avail), 'all']; }
const WIN_LABEL = { 24: 'יום', 48: 'יומיים', 72: '3 ימים', 168: 'שבוע', all: 'טווח מלא' };
function winControl() {
  return `<div class="seg" role="group" aria-label="כמה זמן קדימה">${winOptions().map(h => `<button type="button" data-win="${h}" aria-pressed="${S.win === h}">${WIN_LABEL[h]}</button>`).join('')}</div>`;
}
function lastValid(times, a) { if (!a) return null; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return times[i]; return null; }

// "מודלים" tab: each model, the ensemble, fog detail. Verification renders below it (#models-verify).
function renderModels(D) {
  const el = $('#models-main');
  if (!D) { el.innerHTML = emptyState(); return; }
  const Wn = sliceWindow(D, S.win);
  const models = [...S.en.entries()];
  const clsOf = key => CAT[Math.max(0, ENSEMBLE_MODELS.findIndex(m => m.key === key)) % CAT.length];
  const cum = L.ensCumulative(D.pool, Wn.idx);
  const fan = { times: Wn.rows.map(r => r.t), height: 220, y: { fmt: fT, minSpan: 4 }, label: 'פיזור טמפרטורה', series: [
    { name: 'p10–p90', type: 'band', cls: 's-band', lo: Wn.rows.map(r => r.ens?.p10 ?? null), hi: Wn.rows.map(r => r.ens?.p90 ?? null) },
    { name: 'p25–p75', type: 'band', cls: 's-band2', lo: Wn.rows.map(r => r.ens?.p25 ?? null), hi: Wn.rows.map(r => r.ens?.p75 ?? null) },
    { name: 'חציון', type: 'line', cls: 's-main', vals: Wn.rows.map(r => r.ens?.p50 ?? null) }] };
  const cumCfg = { times: Wn.rows.map(r => r.t), height: 190, y: { floor0: true, fmt: fMM, minSpan: 2 }, label: 'גשם מצטבר', series: [
    { name: 'p10–p90', type: 'band', cls: 's-rainband', lo: cum.map(c => c?.p10 ?? null), hi: cum.map(c => c?.p90 ?? null) },
    { name: 'חציון', type: 'line', cls: 's-rain3', vals: cum.map(c => c?.p50 ?? null) }] };
  const perModel = { times: Wn.rows.map(r => r.t), height: 190, y: { min: 0, max: 100, fmt: fPct }, label: 'סיכוי לגשם לפי מודל',
    series: models.map(([key, m]) => ({ name: m.label, type: 'line', cls: clsOf(key), vals: Wn.rows.map(r => { const j = at(prep(m), r.t); return j == null ? null : L.rainProbAt(m, j, 1); }) })) };
  const steps = models.filter(([, m]) => m.step > 1).map(([, m]) => m.step);
  const fogDefs = [...S.fc.entries()].map(([id, m]) => ({ name: m.label.replace(/^(ECMWF|DWD|NCEP|UK) /, '').replace(/ \(.*\)$/, '').slice(0, 16), cls: 'c-fog', get: r => { const j = at(prep(m), r.t); return j == null ? null : modelFog(id, m).p[j]; } }));
  if (S.en.size) fogDefs.push({ name: 'אנסמבל', cls: 'c-fog', get: r => r.fogEns });
  const fogPeak = Wn.rows.reduce((b, r) => ((r.fog ?? -1) > (b?.fog ?? -1) ? r : b), null);

  el.innerHTML = `
    <div class="sec-head charts-head">${winControl()}${helpBtn('models')}</div>
    ${staleNote(Wn.stale)}
    ${block('טמפרטורה לפי מודל', 'כל קו דק הוא מודל אחד, הקו העבה הוא התחזית המשולבת', tempChartCfg(Wn.rows, true))}
    ${models.length ? block('פיזור באנסמבל', 'כל הריצות של כל המודלים יחד', fan) : ''}
    ${models.length ? block('גשם מצטבר', 'מ״מ מתחילת הטווח', cumCfg) : ''}
    ${models.length ? block('סיכוי ל-1 מ״מ ומעלה, לפי מודל', 'קווים רחוקים זה מזה = אי-ודאות', perModel) : ''}
    ${steps.length ? `<p class="muted small">חלק ממודלי האנסמבל מחשבים כל ${[...new Set(steps)].join(' או ')} שעות, ולכן הערך לשעה בודדת פחות מדויק</p>` : ''}
    ${block('רוח', 'קמ״ש, ממוצע המודלים', windCfg(Wn.rows))}
    ${block('לחות וענן נמוך', '', moistCfg(Wn.rows))}
    ${fold('fog', 'ערפל', `
      <div class="sec-head"><span></span>${helpBtn('fog')}</div>
      ${block('סיכוי לערפל', 'הקווים: 30% ייתכן, 65% צפוי', fogCfg(Wn.rows))}
      ${visBlock(Wn.rows)}
      ${fogPeak && fogPeak.fog >= 15 ? fogBreakdown(fogPeak, fogDefs, fogWindowsLine(sliceWindow(D, 'all').rows)) : '<p class="quiet-line">אין סימני ערפל בטווח</p>'}
      ${block('פער טמפרטורה מנקודת הטל', 'ממוצע המודלים. מתחת לקו האוויר קרוב לרוויה', spreadCfg(Wn.rows))}`)}
    ${fold('table', 'טבלה לפי מודל', `<div class="table-wrap"><table>
      <thead><tr><th>מודל</th><th>עכשיו</th><th>עד</th><th>גובה</th></tr></thead>
      <tbody>${[...S.fc.entries()].map(([id, m]) => { prep(m); const j = at(m, Wn.rows[0]?.t); const last = lastValid(m.times, m.v.temperature_2m); return `<tr><td>${esc(m.label)}</td><td>${bdi(n1(j == null ? null : m.v.temperature_2m?.[j]) + '°', true)}</td><td>${last ? esc(timeLabel(last)) : '–'}</td><td>${m.meta?.elevation != null ? bdi(n0(m.meta.elevation)) + ' מ׳' : '–'}</td></tr>`; }).join('')}
      ${models.map(([key, m]) => `<tr><td><span class="sw sw-line ${clsOf(key)}"></span> ${esc(m.label)}</td><td>${bdi(m.members.size)} ריצות</td><td>${m.step > 1 ? bdi(m.step) + ' ש׳' : '–'}</td><td>–</td></tr>`).join('')}</tbody>
    </table></div>`)}`;
}

// How the fog number at its peak hour is built: models average + ensemble share, each model, and the signals.
function fogBreakdown(r, defs, windowsLine = '') {
  const row = (name, v, strong) => `<li class="fb-row${strong ? ' fb-strong' : ''}"><span class="fb-name">${esc(name)}</span><meter min="0" max="100" low="30" high="60" optimum="0" value="${Math.round(v ?? 0)}"></meter><bdi dir="ltr" class="fb-val">${v == null ? '–' : pct(v)}</bdi></li>`;
  const models = defs.filter(d => d.name !== 'אנסמבל').map(d => ({ name: d.name, v: d.get(r) })).filter(x => x.v != null).sort((a, b) => b.v - a.v);
  return `<div class="fog-break">
    ${windowsLine ? `<p class="fb-title fb-wins">${windowsLine}</p>` : ''}
    <p class="fb-title">השיא: <b>${bdi(pct(r.fog), true)}</b> ${esc(atTime(r.t))}</p>
    <ul class="fb-list">
      ${row('מודלים · ' + Math.round(FOG_W_DET * 100) + '%', r.fogDet, true)}
      ${r.fogEns != null ? row('אנסמבל · ' + Math.round(FOG_W_ENS * 100) + '%', r.fogEns, true) : ''}
      ${r.fogRadar ? row('גשם חלש במודלים, המכ״ם יבש', r.fogRadar, true) : ''}
    </ul>
    ${r.fogSignals.length ? `<p class="fb-sub">מה מוביל לזה</p><ul class="chips">${r.fogSignals.map(k => `<li>${esc(FOG_SIGNALS[k])}</li>`).join('')}</ul>` : ''}
    <details class="fb-more"><summary>לפי מודל</summary><ul class="fb-list">${models.map(m => row(m.name, m.v)).join('')}</ul></details>
  </div>`;
}

// Collapsible section that remembers whether it was open across re-renders.
function fold(id, title, html) {
  return `<details class="fold-sec" data-fold="${id}"${S.open.has(id) ? ' open' : ''}><summary><h2>${esc(title)}</h2></summary>${html}</details>`;
}

// ---------- verification ----------
function dateStr(d, sep = '-') { return d.toISOString().slice(0, 10).replaceAll('-', sep); }

async function runVerification({ auto = false } = {}) {
  if (!S.loc || S.verifying || !S.fc.size) return;
  S.verifying = true;
  const key = locKey();
  const btn = $('#verify-run');
  if (btn) { btn.disabled = true; btn.textContent = 'בודק…'; }
  if (auto) setStatus('', $('#status').innerHTML.replace(/ · בודק דיוק…$/, '') + ' · בודק דיוק…');
  const vlog = [];
  const out = { key, source: null, stations: [], obsT: new Map(), obsP: new Map(), stats: {}, rain: {}, bias: {}, blend: {}, rainW: null, log: vlog, at: new Date() };
  const start = new Date(Date.now() - VERIFY_DAYS * 864e5), e5end = new Date(Date.now() - 6 * 864e5);

  const url = buildUrl('archive', '/v1/archive', { latitude: S.loc.lat, longitude: S.loc.lon, start_date: dateStr(start), end_date: dateStr(e5end), hourly: 'temperature_2m,precipitation', timezone: 'GMT' });
  const r = await request(url, { timeout: 60000 });
  vlog.push({ host: host('archive'), model: 'ERA5', status: r.status, ms: r.ms, ok: r.ok, note: r.error, cost: r.cost });
  if (r.ok && r.json?.hourly) {
    r.json.hourly.time.map(L.normTime).forEach((k, i) => { const a = L.num(r.json.hourly.temperature_2m?.[i]), b = L.num(r.json.hourly.precipitation?.[i]); if (a != null) out.obsT.set(k, a); if (b != null) out.obsP.set(k, b); });
    out.source = 'ERA5';
  }

  // previous runs per deterministic model, UTC
  const vars = [...PREV_VARS, ...PREV_VARS.flatMap(v => PREV_LEADS.map(l => v + '_previous_day' + l))];
  const runs = {};
  await Promise.all([...S.fc.keys()].map(async id => {
    const rr = await fetchModel('previous', '/v1/forecast', id, vars, { latitude: S.loc.lat, longitude: S.loc.lon, past_days: VERIFY_DAYS, forecast_days: 1, timezone: 'GMT', cell_selection: S.cell });
    vlog.push({ host: host('previous'), model: S.fc.get(id).label, status: rr.status, ms: rr.ms, ok: rr.ok, note: rr.error, cost: rr.cost });
    if (!rr.ok) return;
    try { runs[id] = L.parsePreviousRuns(rr.json); } catch (e) { vlog[vlog.length - 1].note = e.message; }
  }));
  const ids = Object.keys(runs);
  const times = ids.length ? runs[ids[0]].times : [];
  const align = (id, v, lead) => { const pr = runs[id], a = pr.series[v]?.[lead]; if (!a) return null; const m = new Map(pr.times.map((t, i) => [t, a[i]])); return times.map(t => m.get(t) ?? null); };
  for (const id of ids) {
    out.stats[id] = {}; out.rain[id] = {};
    for (const lead of PREV_LEADS) {
      const ft = align(id, 'temperature_2m', lead), fp = align(id, 'precipitation', lead);
      if (ft) out.stats[id][lead] = L.errorStats(times, ft, out.obsT);
      if (fp) out.rain[id][lead] = L.rainStats(times, fp, out.obsP, 1);
    }
    const f1 = align(id, 'temperature_2m', 1);
    if (f1) out.bias[id] = L.hourlyBiasCorrection(times, f1, out.obsT);
  }
  if (out.obsT.size) for (const lead of PREV_LEADS) {
    const series = {};
    for (const id of ids) { const a = align(id, 'temperature_2m', lead); if (a) series[id] = a; }
    out.blend[lead] = L.evaluateBlend(times, series, out.obsT);
  }
  out.rainW = L.rainWeights(Object.fromEntries(ids.map(id => [id, out.rain[id]?.[1]])));
  S.verifying = false;
  if (locKey() !== key) return; // location changed meanwhile
  S.verify = out;
  saveLast();
  updateCost();
  if (auto && S.lastUpdate) setStatus('', $('#status').innerHTML.replace(/ · בודק דיוק…$/, ''));
  renderAll();
}

function renderVerify() {
  const el = $('#models-verify');
  const V = S.verify && S.verify.key === locKey() ? S.verify : null;
  if (!S.fc.size) { el.innerHTML = ''; return; }
  const name = id => esc(S.fc.get(id)?.label || id);
  let html = `<p class="muted">כמה כל מודל צדק בחודש האחרון במיקום הזה, מול ERA5 (שחזור מזג האוויר ברזולוציה של כ-30 ק״מ). הבדיקה רצה אוטומטית פעם אחת לכל מיקום</p>`;
  if (!V) html += `<p class="muted">${S.verifying ? 'בודק…' : ''}</p><button type="button" id="verify-run" class="btn" ${S.verifying ? 'disabled' : ''}>בדוק עכשיו</button>`;
  else if (!(V.obsT?.size ?? V.obsN)) html += `<p class="msg err">לא התקבלו נתוני ייחוס</p><button type="button" id="verify-run" class="btn">נסה שוב</button>`;
  else {
    const b1 = V.blend[1];
    html += `<p class="msg ok">ייחוס: ERA5 · ${bdi(V.obsT?.size ?? V.obsN)} שעות</p>`;
    if (b1?.enough) html += `
      <dl class="facts verify-facts">
        <div><dt>התחזית המשולבת, יום אחד מראש</dt><dd>שגיאה ממוצעת <b>${bdi(n1(b1.maeBlend) + '°')}</b> · המודל הבודד הטוב ביותר: ${name(b1.best?.id)} ${bdi(n1(b1.best?.mae) + '°')}</dd></div>
        <div><dt>שקלול</dt><dd>${PREV_LEADS.map(l => { const b = V.blend[l]; return `יום ${l}: ${!b?.enough ? 'אין מספיק נתונים' : b.useSkill ? 'לפי דיוק' : 'שווה'}`; }).join(' · ')}</dd></div>
        <div><dt>הטווח שמוצג בסיכום</dt><dd>התקיים ב-<b>${bdi(pct((b1.coverage ?? 0) * 100))}</b> מהשעות בבדיקה (היעד: 80%)</dd></div>
        <div><dt>גשם</dt><dd>${V.rainW?.enough ? 'מודלי האנסמבל משוקללים לפי הדיוק בגשם' : `שקלול שווה (רק ${bdi(V.rainW?.events ?? 0)} שעות גשם בחודש, צריך לפחות 5)`}</dd></div>
      </dl>`;
    html += `<div class="table-wrap"><table><thead><tr><th>מודל</th>${PREV_LEADS.map(l => `<th>שגיאה יום ${l}</th>`).join('')}<th>משקל יום 1</th><th>תיקון הטיה</th></tr></thead><tbody>${Object.keys(V.stats).map(id => {
      const s = V.stats[id], w = V.blend[1]?.useSkill ? V.blend[1].weights?.[id] : null, bc = V.bias[id];
      return `<tr><td>${name(id)}</td>${PREV_LEADS.map(l => `<td>${bdi(n1(s[l]?.mae) + '°', true)}</td>`).join('')}<td>${w != null ? bdi(n0(w * 100) + '%', true) : '–'}</td><td class="small">${bc?.enabled ? 'פעיל (' + bdi(n1(bc.maeBefore) + '→' + n1(bc.maeAfter), true) + ')' : bc?.reason === 'few-days' ? 'מעט נתונים' : 'לא משפר'}</td></tr>`;
    }).join('')}</tbody></table></div>
    <p class="muted small">שגיאה = ממוצע ההפרש המוחלט במעלות. המשקלים והתיקון נבדקו על השליש האחרון של החודש אחרי התאמה על השאר, ומופעלים רק אם הם משפרים</p>
    <label class="check"><input type="checkbox" id="auto-on" ${S.auto ? 'checked' : ''}> שקלול, תיקון הטיה וטווח לפי הבדיקה</label>
    <button type="button" id="verify-run" class="btn quiet">בדוק שוב</button>
    ${fold('vlog', 'פרטי הבקשות', logTable(V.log))}`;
  }
  el.innerHTML = fold('verify', 'דיוק המודלים', `<div class="sec-head"><span></span>${helpBtn('verify')}</div>` + html);
  $('#verify-run')?.addEventListener('click', () => runVerification());
  $('#auto-on')?.addEventListener('change', e => { S.auto = e.target.checked; renderAll(); });
}

function logTable(rows) {
  if (!rows.length) return '';
  return `<div class="table-wrap"><table class="log"><thead><tr><th>מקור</th><th>HTTP</th><th>שורות</th><th>קריאות</th><th>זמן</th><th>הערה</th></tr></thead><tbody>${rows.map(r => `<tr class="${r.ok ? (r.missing?.length ? 'row-warn' : 'row-ok') : 'row-err'}"><td>${esc(r.model)}<div class="muted small" dir="ltr">${esc(r.host)}</div></td><td>${bdi(r.status || '–')}</td><td>${bdi(r.rows ?? '–')}${r.members ? ' · ' + bdi(r.members) + ' חברים' : ''}</td><td>${r.cost != null ? bdi(Math.round(r.cost * 10) / 10) : '–'}</td><td>${r.ms != null ? bdi(Math.round(r.ms)) + ' ms' : '–'}</td><td class="small">${esc(r.note || '')}${r.missing?.length ? 'חסרים: ' + esc(r.missing.join(', ')) : ''}${r.step > 1 ? ' · צעד ' + r.step + ' ש׳' : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
function renderLog() { $('#fetch-log').innerHTML = logTable(S.log); }

// ---------- settings: sensitivity, diagnostics, import/export ----------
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
    const o = { time: r.t, timezone: D.tz, consensus_temp: r.c?.value ?? null, feels_like: r.feels ?? null, models_min: r.c?.min ?? null, models_max: r.c?.max ?? null,
      agreement: r.c?.agreement ?? null, ens_p10: r.ens?.p10 ?? null, ens_p50: r.ens?.p50 ?? null, ens_p90: r.ens?.p90 ?? null,
      rain_p_0_1: r.rain[0], rain_p_1: r.rain[1], rain_p_5: r.rain[2], precip_median: r.precDet, fog_prob: r.fog, fog_prob_models: r.fogDet, fog_prob_ensemble: r.fogEns };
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

// ---------- keys ----------
function loadKeys() {
  const k = store.get('keys');
  if (k) { keys.om = k.om || ''; $('#remember-keys').checked = true; }
  $('#key-om').value = keys.om;
}
function saveKeys() {
  keys.om = $('#key-om').value.trim();
  if ($('#remember-keys').checked) store.set('keys', { om: keys.om }); else store.del('keys');
  clearCache(); updateCost();
}

// ---------- wiring ----------
function renderAll() {
  const D = compute();
  S.avail = availHours(D);
  if (S.avail && !winOptions().includes(S.win)) S.win = 'all';
  resetCharts();
  renderSummary(D); renderModels(D); renderVerify(); renderLog();
  $$('details[data-fold]').forEach(d => d.addEventListener('toggle', () => { d.open ? S.open.add(d.dataset.fold) : S.open.delete(d.dataset.fold); if (d.open) drawCharts(d); }));
  $$('[data-win]').forEach(b => b.addEventListener('click', () => { S.win = b.dataset.win === 'all' ? 'all' : +b.dataset.win; renderAll(); }));
  drawCharts();
  $('#export-csv').disabled = $('#export-json').disabled = !D;
  if (!$('#tab-radar').hidden) showRadar($('#tab-radar'), S.loc, helpBtn('radar'));
}

function initTabs() {
  const tabs = $$('[role="tab"]');
  const show = btn => {
    tabs.forEach(t => { const on = t === btn; t.setAttribute('aria-selected', on); t.tabIndex = on ? 0 : -1; $('#' + t.getAttribute('aria-controls')).hidden = !on; });
    btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const panel = $('#' + btn.getAttribute('aria-controls'));
    drawCharts(panel);
    if (panel.id === 'tab-radar') showRadar(panel, S.loc, helpBtn('radar'));
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => show(t));
    t.addEventListener('keydown', e => {
      const d = e.key === 'ArrowLeft' ? 1 : e.key === 'ArrowRight' ? -1 : 0; // RTL: left = next
      if (d) { const n = tabs[(i + d + tabs.length) % tabs.length]; n.focus(); show(n); }
    });
  });
}

// Version = the cache-busting stamp this module was loaded with (set by tools/bump-version.mjs), shown as date and time.
function showVersion() {
  const v = new URL(import.meta.url).searchParams.get('v') || '';
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  $('#version').textContent = m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}` : (v || 'פיתוח');
}

function init() {
  showVersion();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) navigator.serviceWorker.register('sw.js').catch(() => {});
  // the connection coming back: refresh if the data is old
  window.addEventListener('online', () => { if (S.loc && (!S.lastUpdate || Date.now() - S.lastUpdate > LAST_MAX_AGE)) refresh(); });
  initTabs();
  initHelp();
  const saved = store.get('savedLocations');
  if (saved) { S.saved = saved; $('#remember-loc').checked = true; }
  renderSaved();
  loadKeys();

  // settings: model checkboxes
  $('#fc-models').innerHTML = FORECAST_MODELS.map(m => `<label class="check"><input type="checkbox" data-fc="${m.id}" ${S.fcSel.has(m.id) ? 'checked' : ''}> ${esc(m.label)}</label>`).join('');
  $('#en-models').innerHTML = ENSEMBLE_MODELS.map(m => `<label class="check"><input type="checkbox" data-en="${m.key}" ${S.enSel.has(m.key) ? 'checked' : ''}> ${esc(m.label)}${m.optional ? ' <span class="muted small">אופציונלי</span>' : ''}</label>`).join('');
  $('#fc-models').addEventListener('change', e => { const id = e.target.dataset.fc; e.target.checked ? S.fcSel.add(id) : S.fcSel.delete(id); updateCost(); });
  $('#en-models').addEventListener('change', e => { const k = e.target.dataset.en; e.target.checked ? S.enSel.add(k) : S.enSel.delete(k); updateCost(); });

  $('#loc-form').addEventListener('submit', e => { e.preventDefault(); applyLocationInput(); });
  $('#geo').addEventListener('click', () => {
    if (!navigator.geolocation) { setStatus('err', 'הדפדפן לא תומך במיקום'); return; }
    setStatus('', 'מבקש מיקום מהדפדפן…');
    navigator.geolocation.getCurrentPosition(
      pos => setLocation({ lat: Math.round(pos.coords.latitude * 1e5) / 1e5, lon: Math.round(pos.coords.longitude * 1e5) / 1e5 }, $('#loc-label').value.trim()),
      err => setStatus('err', err.code === 1 ? 'הגישה למיקום נדחתה' : 'לא הצלחתי לקבל מיקום'),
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
  $('#fdays').value = S.forecastDays;
  $('#fdays').addEventListener('change', e => {
    S.forecastDays = Math.max(1, Math.min(16, +e.target.value || 3)); e.target.value = S.forecastDays;
    store.set('forecastDays', S.forecastDays);
    updateCost();
    if (S.loc) refresh(); // the new range needs new data
  });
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
  $('#forget-keys').addEventListener('click', () => { keys.om = ''; $('#key-om').value = ''; $('#remember-keys').checked = false; store.del('keys'); clearCache(); });

  // import / export
  $('#export-csv').addEventListener('click', () => download('forecast.csv', L.toCSV(exportRows()), 'text/csv'));
  $('#export-json').addEventListener('click', () => download('forecast.json', JSON.stringify(exportRows(), null, 1), 'application/json'));

  // last search on this device
  $('#keep-last').checked = S.keepLast;
  $('#keep-last').addEventListener('change', e => { S.keepLast = e.target.checked; store.set('keepLast', S.keepLast); if (S.keepLast) saveLast(); else store.del(LAST_KEY); });
  $('#forget-last').addEventListener('click', () => { store.del(LAST_KEY); $('#forget-last').textContent = 'נמחק'; setTimeout(() => { $('#forget-last').textContent = 'מחק את החיפוש האחרון'; }, 1500); });

  // shared link: read once, then strip it from the address bar; otherwise show the last search
  const m = location.hash.match(/loc=([^&]+)/);
  if (m) { const r = parseLocation(decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname + location.search); if (r.ok) setLocation({ lat: r.lat, lon: r.lon }); }
  else loadLast();

  updateCost();
  renderAll();
}

init();
