// Pure logic: parsing, ensemble statistics, fog, consensus, verification.
// No DOM access, so it runs in the browser and under `node --test`.
// Based on Appendix B of the spec. Column-name assumptions are unverified
// against live Open-Meteo responses (see docs/api-notes.md).

export const VARS = ['precipitation_probability', 'relative_humidity_2m', 'apparent_temperature', 'dew_point_2m',
  'temperature_2m', 'precipitation', 'weather_code', 'visibility', 'wind_speed_10m', 'wind_direction_10m',
  'wind_gusts_10m', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'cloud_cover', 'pressure_msl',
  'freezing_level_height', 'shortwave_radiation', 'snowfall', 'snow_depth', 'rain', 'cape', 'is_day'];

export function num(x) {
  if (x === undefined || x === null) return null;
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  const s = String(x).trim();
  if (s === '' || /^(nan|null|none)$/i.test(s)) return null;
  const v = parseFloat(s);
  return Number.isFinite(v) ? v : null;
}

// Specific names come before generic ones in VARS (cloud_cover_low before cloud_cover),
// otherwise "low" would be read as a model name.
export function matchVar(name) {
  for (const v of VARS) {
    if (name === v) return { v, rest: '' };
    if (name.startsWith(v + '_')) return { v, rest: name.slice(v.length + 1) };
  }
  return null;
}

export function normTime(s) {
  const t = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) return t.slice(0, 10) + 'T' + t.slice(11, 16);
  if (/^\d+(\.\d+)?$/.test(t)) { // Excel serial date
    const ms = Math.round((parseFloat(t) - 25569) * 86400 / 60) * 60 * 1000;
    return new Date(ms).toISOString().slice(0, 16);
  }
  return t;
}

// raw: [{name, vals}] ; defaultModel names columns that carry no model suffix
// (single-model requests return bare variable names).
export function buildDataset(label, meta, times, raw, defaultModel = 'default') {
  const cols = [], ignored = [];
  for (const r of raw) {
    const name = r.name.replace(/\s*\([^)]*\)\s*$/, '');
    const mv = matchVar(name);
    if (!mv) { ignored.push(name); continue; }
    let rest = mv.rest, member = null;
    const m = rest.match(/(?:^|_)member(\d+)(?:_|$)/);
    if (m) { member = m[1]; rest = rest.replace(/(?:^|_)member\d+(?:_|$)/, '_').replace(/^_|_$/g, ''); }
    if (/^previous_day\d+$/.test(rest)) { ignored.push(name); continue; } // handled by parsePreviousRuns
    cols.push({ v: mv.v, model: rest || defaultModel, member, vals: r.vals });
  }
  const kind = cols.some(c => c.member !== null) ? 'ensemble' : 'forecast';
  return { label, kind, meta, times, cols, ignored };
}

export function parseJSONObject(o, label, defaultModel) {
  if (Array.isArray(o)) o = o[0];
  if (o && o.error) throw new Error('Open-Meteo החזיר שגיאה' + (o.reason ? ': ' + o.reason : ''));
  if (!o || !o.hourly || !o.hourly.time) throw new Error('בתשובה אין נתונים שעתיים (hourly)');
  const meta = { tz: o.timezone || 'UTC', utcOffset: o.utc_offset_seconds ?? null, latitude: o.latitude,
    longitude: o.longitude, elevation: o.elevation, units: o.hourly_units || {} };
  const raw = Object.keys(o.hourly).filter(k => k !== 'time').map(k => ({ name: k, vals: o.hourly[k].map(num) }));
  return buildDataset(label, meta, o.hourly.time.map(normTime), raw, defaultModel);
}

export function parseJSONText(t, label, defaultModel) {
  let o;
  try { o = JSON.parse(t); } catch { throw new Error('ה-JSON לא תקין. ודא שהעתקת את כל התוכן, מהסוגר הראשון עד האחרון'); }
  return parseJSONObject(o, label, defaultModel);
}

// Open-Meteo CSV: optional metadata lines, then a header row whose first cell is "time".
export function parseCSV(text, label, defaultModel) {
  const t = text.replace(/^﻿/, '').trim();
  if (t.startsWith('{') || t.startsWith('[')) return parseJSONText(t, label, defaultModel);
  const lines = t.split(/\r?\n/);
  const hi = lines.findIndex(l => l.split(',')[0].trim().replace(/^"|"$/g, '') === 'time');
  if (hi < 0) throw new Error('לא נמצאה שורת כותרת שמתחילה ב-time');
  const meta = { tz: 'UTC' };
  if (hi >= 2 && /latitude/.test(lines[0])) {
    const k = lines[0].split(','), v = lines[1].split(',');
    k.forEach((key, i) => { meta[key.trim()] = (v[i] || '').trim(); });
    if (meta.timezone) meta.tz = meta.timezone;
  }
  const head = lines[hi].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  const raw = head.slice(1).map(name => ({ name, vals: [] }));
  const times = [];
  for (let r = hi + 1; r < lines.length; r++) {
    if (!lines[r].trim()) continue;
    const cells = lines[r].split(',');
    times.push(normTime(cells[0]));
    raw.forEach((c, i) => c.vals.push(num(cells[i + 1])));
  }
  return buildDataset(label, meta, times, raw, defaultModel);
}

// Previous Runs API: columns like temperature_2m_previous_day1 (optionally with a model suffix).
export function parsePreviousRuns(o) {
  if (o && o.error) throw new Error('Open-Meteo החזיר שגיאה' + (o.reason ? ': ' + o.reason : ''));
  if (!o || !o.hourly || !o.hourly.time) throw new Error('בתשובה אין נתונים שעתיים (hourly)');
  const times = o.hourly.time.map(normTime);
  const series = {}; // series[var][lead] = vals ; lead 0 = the run closest to the valid time
  for (const k of Object.keys(o.hourly)) {
    if (k === 'time') continue;
    const mv = matchVar(k);
    if (!mv) continue;
    const m = mv.rest.match(/(?:^|_)previous_day(\d+)(?:_|$)/);
    const lead = m ? +m[1] : 0;
    (series[mv.v] ||= {})[lead] = o.hourly[k].map(num);
  }
  return { times, series, tz: o.timezone || 'UTC' };
}

export function ingest(state, ds) {
  const names = new Set();
  if (ds.kind === 'forecast') {
    for (const col of ds.cols) {
      let m = state.fc.get(col.model);
      if (!m || !names.has('f' + col.model)) { m = { times: ds.times, v: {}, meta: ds.meta }; state.fc.set(col.model, m); names.add('f' + col.model); }
      m.v[col.v] = col.vals;
    }
  } else {
    for (const col of ds.cols) {
      let m = state.en.get(col.model);
      if (!m || !names.has('e' + col.model)) { m = { times: ds.times, members: new Map(), meta: ds.meta }; state.en.set(col.model, m); names.add('e' + col.model); }
      const id = col.member === null ? '00' : col.member; // no memberNN suffix = control run
      if (!m.members.has(id)) m.members.set(id, {});
      m.members.get(id)[col.v] = col.vals;
    }
  }
  return [...names].map(n => n.slice(1));
}

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function nowKey(tz, now = new Date()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':00';
}
export function addHours(key, n) { return new Date(new Date(key + ':00Z').getTime() + n * 3600e3).toISOString().slice(0, 16); }

export function windowKeys(times, tz, hours, now) {
  const start = nowKey(tz, now), end = hours === 'all' ? '9999' : addHours(start, hours);
  const inWin = times.filter(t => t >= start && t < end);
  return inWin.length ? { keys: inWin, stale: false } : { keys: times.slice(0, hours === 'all' ? undefined : hours), stale: true };
}

// ---------- fog ----------
export const FOG_DEFAULTS = { spread: 1.5, rh: 95, wind: 11, lowCloud: 80, vis: 1000 };

// 2 = strong signal (code 45/48 or visibility < vis), 1 = weak signal
// (temperature close to dew point with high humidity, and light wind when wind is known), 0 = none.
export function fogLevel(code, vis, temp, dew, rh, wind = null, th = FOG_DEFAULTS) {
  if (code === 45 || code === 48 || (vis != null && vis < th.vis)) return 2;
  if (temp != null && dew != null && rh != null && temp - dew <= th.spread && rh >= th.rh && (wind == null || wind <= th.wind)) return 1;
  return 0;
}

// Multi-signal fog index for a deterministic model at hour i, 0–100. An indication, not a calibrated probability.
export function fogIndex(v, i, th = FOG_DEFAULTS, useVis = true) {
  const g = k => (v[k] ? v[k][i] : null);
  const code = g('weather_code'), vis = useVis ? g('visibility') : null, t = g('temperature_2m'), d = g('dew_point_2m'),
    rh = g('relative_humidity_2m'), w = g('wind_speed_10m'), low = g('cloud_cover_low');
  if (code == null && vis == null && !(t != null && d != null && rh != null)) return null;
  const signals = [];
  if (code === 45 || code === 48) signals.push('code');
  if (vis != null && vis < th.vis) signals.push('vis');
  const near = t != null && d != null && t - d <= th.spread, wet = rh != null && rh >= th.rh;
  if (near && wet) signals.push('dew');
  if (w != null && w <= th.wind && (near || wet)) signals.push('calm');
  if (low != null && low >= th.lowCloud && (near || wet)) signals.push('lowcloud');
  let score = 0;
  if (signals.includes('code') || signals.includes('vis')) score = 70;
  if (signals.includes('dew')) score = Math.max(score, 40);
  score += (signals.includes('calm') ? 15 : 0) + (signals.includes('lowcloud') ? 15 : 0);
  if (!signals.includes('code') && !signals.includes('vis') && !signals.includes('dew')) score = Math.min(score, 15);
  return { score: Math.min(100, score), signals };
}

export function ensValuesAt(model, v, i) {
  const out = [];
  for (const m of model.members.values()) { const a = m[v]; if (a && a[i] != null) out.push(a[i]); }
  return out.sort((a, b) => a - b);
}
export function rainProbAt(model, i, thr) {
  const vals = ensValuesAt(model, 'precipitation', i);
  return vals.length ? 100 * vals.filter(x => x >= thr).length / vals.length : null;
}
// Strong signal counts 1, weak signal 0.5, so this is an indication, not a calibrated probability.
export function ensFogAt(model, i, th = FOG_DEFAULTS, useVis = true) {
  let n = 0, score = 0;
  for (const m of model.members.values()) {
    const g = v => (m[v] ? m[v][i] : null);
    const code = g('weather_code'), vis = useVis ? g('visibility') : null, t = g('temperature_2m'), d = g('dew_point_2m'), rh = g('relative_humidity_2m');
    if (code == null && vis == null && !(t != null && d != null && rh != null)) continue;
    n++;
    const lvl = fogLevel(code, vis, t, d, rh, g('wind_speed_10m'), th);
    score += lvl === 2 ? 1 : lvl === 1 ? 0.5 : 0;
  }
  return n ? 100 * score / n : null;
}

// Smallest gap in hours between non-null values: 1, 3 or 6 for Open-Meteo models.
export function stepOf(times, arrays) {
  for (const a of arrays) {
    if (!a) continue;
    let prev = null, best = Infinity;
    for (let i = 0; i < a.length; i++) {
      if (a[i] == null) continue;
      const t = new Date(times[i] + ':00Z').getTime();
      if (prev !== null && t > prev) best = Math.min(best, (t - prev) / 3600e3);
      prev = t;
    }
    if (Number.isFinite(best)) return best;
  }
  return null;
}
// Open-Meteo returns ensemble data on an hourly axis even for 3 h / 6 h models, spreading each step's
// precipitation evenly over its hours (verified 2026-11-30: 10-day totals match the hourly models).
// So the native step shows as runs of equal positive precipitation values. Returns the most common
// run length (ties go to the longer one), or 1 when there are too few runs to tell.
export function estimateStep(arrays) {
  const count = new Map();
  let runs = 0;
  for (const a of arrays) {
    if (!a) continue;
    let i = 0;
    while (i < a.length) {
      const v = a[i];
      let j = i + 1;
      while (j < a.length && a[j] === v) j++;
      if (v != null && v > 0) { const len = j - i; count.set(len, (count.get(len) || 0) + 1); runs++; }
      i = j;
    }
  }
  if (runs < 6) return 1;
  let best = 1, bestN = 0;
  for (const [len, c] of count) if (c > bestN || (c === bestN && len > best)) { best = len; bestN = c; }
  return [1, 2, 3, 6].includes(best) ? best : best > 3 ? 6 : 3;
}

export function stepHours(model) {
  if (model.members) {
    for (const m of model.members.values()) {
      const s = stepOf(model.times, [m.precipitation, m.temperature_2m]);
      if (s != null && s > 1) return s;
      if (s != null) return estimateStep([...model.members.values()].slice(0, 10).map(x => x.precipitation));
    }
    return null;
  }
  return stepOf(model.times, [model.v.precipitation, model.v.temperature_2m]);
}

// Cumulative precipitation per member over idxs -> quantiles at each step.
export function ensCumulative(model, idxs) {
  const cums = [];
  for (const m of model.members.values()) {
    const a = m.precipitation;
    if (!a) continue;
    let s = 0;
    cums.push(idxs.map(i => (s += a[i] ?? 0)));
  }
  return idxs.map((_, k) => {
    const col = cums.map(c => c[k]).sort((a, b) => a - b);
    return col.length ? { p10: quantile(col, .1), p50: quantile(col, .5), p90: quantile(col, .9) } : null;
  });
}

export function ensTotals(model, idxs, thr) {
  const totals = [];
  let anyRain = 0;
  for (const m of model.members.values()) {
    const a = m.precipitation;
    if (!a) continue;
    let s = 0, mx = 0, seen = false;
    for (const i of idxs) { const v = a[i]; if (v != null) { seen = true; s += v; if (v > mx) mx = v; } }
    if (!seen) continue;
    totals.push(s);
    if (mx >= thr) anyRain++;
  }
  totals.sort((a, b) => a - b);
  return { n: totals.length, pAny: totals.length ? 100 * anyRain / totals.length : null,
    p10: quantile(totals, .1), p50: quantile(totals, .5), p90: quantile(totals, .9) };
}

// Probability that the window total reaches thr (members whose summed precipitation >= thr).
export function windowProb(model, idxs, thr) {
  let n = 0, hit = 0;
  for (const m of model.members.values()) {
    const a = m.precipitation;
    if (!a) continue;
    let s = 0, seen = false;
    for (const i of idxs) if (a[i] != null) { s += a[i]; seen = true; }
    if (!seen) continue;
    n++; if (s >= thr) hit++;
  }
  return n ? 100 * hit / n : null;
}

// ---------- consensus ----------
export function weightedMedian(values, weights) {
  const pairs = values.map((v, i) => [v, weights ? weights[i] : 1]).filter(([v, w]) => v != null && w > 0).sort((a, b) => a[0] - b[0]);
  if (!pairs.length) return null;
  const total = pairs.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  for (let i = 0; i < pairs.length; i++) {
    acc += pairs[i][1];
    if (acc > total / 2 + 1e-9) return pairs[i][0];
    if (Math.abs(acc - total / 2) < 1e-9) return (pairs[i][0] + pairs[i + 1][0]) / 2;
  }
  return pairs[pairs.length - 1][0];
}

export function mean(a) { const v = a.filter(x => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; }

// Agreement rule for temperature spread between sources (max − min across model values, °C).
export const AGREEMENT_RULE = { high: 2, medium: 4 };
export function agreementLabel(spread, rule = AGREEMENT_RULE) {
  if (spread == null) return null;
  return spread <= rule.high ? 'high' : spread <= rule.medium ? 'medium' : 'low';
}

// sources: [{id, value, weight}] ; returns weighted median, spread and the agreement label.
export function consensus(sources) {
  const vals = sources.filter(s => s.value != null);
  if (!vals.length) return null;
  const sorted = vals.map(s => s.value).sort((a, b) => a - b);
  const spread = sorted[sorted.length - 1] - sorted[0];
  return { value: weightedMedian(vals.map(s => s.value), vals.map(s => s.weight ?? 1)), min: sorted[0],
    max: sorted[sorted.length - 1], spread, n: vals.length, agreement: vals.length >= 2 ? agreementLabel(spread) : null };
}

// ---------- verification ----------
// fc: array aligned to times; obs: Map(time -> value)
export function errorStats(times, fc, obs) {
  let n = 0, sae = 0, se = 0, sb = 0;
  for (let i = 0; i < times.length; i++) {
    const f = fc[i], o = obs.get(times[i]);
    if (f == null || o == null) continue;
    const e = f - o; n++; sae += Math.abs(e); se += e * e; sb += e;
  }
  return n ? { n, mae: sae / n, rmse: Math.sqrt(se / n), mse: se / n, bias: sb / n } : { n: 0, mae: null, rmse: null, mse: null, bias: null };
}

// Rain verification at a threshold: hit rate (POD), false alarm ratio and Brier score
// treating the deterministic forecast as probability 0 or 1.
export function rainStats(times, fc, obs, thr) {
  let n = 0, hits = 0, misses = 0, fa = 0, brier = 0;
  for (let i = 0; i < times.length; i++) {
    const f = fc[i], o = obs.get(times[i]);
    if (f == null || o == null) continue;
    const fy = f >= thr, oy = o >= thr;
    n++; brier += ((fy ? 1 : 0) - (oy ? 1 : 0)) ** 2;
    if (fy && oy) hits++; else if (!fy && oy) misses++; else if (fy && !oy) fa++;
  }
  return n ? { n, events: hits + misses, pod: hits + misses ? hits / (hits + misses) : null, far: hits + fa ? fa / (hits + fa) : null, brier: brier / n } : { n: 0, events: 0 };
}

// Weight per model ∝ 1/MSE, shrunk toward an equal prior: w = (n/(n+k))·w_data + (k/(n+k))·w_prior.
// Models under minN pairs keep the prior. Returns normalized weights.
export function modelWeights(stats, { k = 48, minN = 72 } = {}) {
  const ids = Object.keys(stats);
  if (!ids.length) return {};
  const prior = 1 / ids.length;
  const inv = {};
  let invSum = 0;
  for (const id of ids) { const s = stats[id]; if (s && s.n >= minN && s.mse > 0) { inv[id] = 1 / s.mse; invSum += inv[id]; } }
  const out = {};
  let total = 0;
  for (const id of ids) {
    const s = stats[id];
    if (!inv[id]) { out[id] = { w: prior, enough: false, n: s ? s.n : 0 }; total += prior; continue; }
    const wData = inv[id] / invSum * (Object.keys(inv).length / ids.length);
    const a = s.n / (s.n + k);
    out[id] = { w: a * wData + (1 - a) * prior, enough: true, n: s.n };
    total += out[id].w;
  }
  for (const id of ids) out[id].w /= total;
  return out;
}

function hourOf(t) { return +t.slice(11, 13); }

// Additive bias by hour of day, fit on the first part of the window and tested on the last part.
// Enabled only with >= minDays of paired data and only if it lowers MAE on the test part.
export function hourlyBiasCorrection(times, fc, obs, { minDays = 14, trainFrac = 2 / 3 } = {}) {
  const idx = [];
  for (let i = 0; i < times.length; i++) if (fc[i] != null && obs.get(times[i]) != null) idx.push(i);
  const days = new Set(idx.map(i => times[i].slice(0, 10))).size;
  if (days < minDays) return { enabled: false, reason: 'few-days', days };
  const cut = Math.floor(idx.length * trainFrac);
  const train = idx.slice(0, cut), test = idx.slice(cut);
  const sum = new Array(24).fill(0), cnt = new Array(24).fill(0);
  for (const i of train) { const h = hourOf(times[i]); sum[h] += fc[i] - obs.get(times[i]); cnt[h]++; }
  const bias = sum.map((s, h) => (cnt[h] ? s / cnt[h] : 0));
  let before = 0, after = 0;
  for (const i of test) { const o = obs.get(times[i]); before += Math.abs(fc[i] - o); after += Math.abs(fc[i] - bias[hourOf(times[i])] - o); }
  before /= test.length || 1; after /= test.length || 1;
  // refit on all pairs for use going forward
  const sumA = new Array(24).fill(0), cntA = new Array(24).fill(0);
  for (const i of idx) { const h = hourOf(times[i]); sumA[h] += fc[i] - obs.get(times[i]); cntA[h]++; }
  const biasAll = sumA.map((s, h) => (cntA[h] ? s / cntA[h] : 0));
  return { enabled: after < before, days, maeBefore: before, maeAfter: after, bias: biasAll, reason: after < before ? 'improves' : 'no-gain' };
}

// ---------- stations ----------
export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Rank by distance plus an elevation penalty (100 m height difference counts as 10 km).
export function nearestStations(stations, lat, lon, elev = null, n = 3) {
  return stations
    .filter(s => s.lat != null && s.lon != null)
    .map(s => {
      const km = haversineKm(lat, lon, s.lat, s.lon);
      const dz = elev != null && s.elev != null ? Math.abs(elev - s.elev) : null;
      return { ...s, km, dz, score: km + (dz != null ? dz / 10 : 0) };
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, n);
}

// IMS 10-minute records (time = end of interval, UTC key) -> hourly keys matching Open-Meteo:
// 'instant' averages records within ±30 min of the hour (Open-Meteo temperature is instantaneous);
// 'sum' adds records in the hour ending at the key (Open-Meteo precipitation is the preceding-hour sum).
export function toHourly(records, channel, how = 'instant') {
  const acc = new Map();
  for (const r of records) {
    const v = r[channel];
    if (v == null) continue;
    const t = Date.parse(r.time + ':00Z');
    if (!Number.isFinite(t)) continue;
    const h = how === 'sum' ? Math.ceil(t / 3600e3) * 3600e3 : Math.round(t / 3600e3) * 3600e3;
    const k = new Date(h).toISOString().slice(0, 16);
    const a = acc.get(k) || { s: 0, n: 0 };
    a.s += v; a.n++;
    acc.set(k, a);
  }
  const out = new Map();
  for (const [k, a] of acc) out.set(k, how === 'sum' ? a.s : a.s / a.n);
  return out;
}

// Datetime with an offset -> UTC key "YYYY-MM-DDTHH:MM". Without an offset the value is kept as is.
export function utcKey(s) {
  const str = String(s || '').trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(str)) { const t = Date.parse(str); if (Number.isFinite(t)) return new Date(t).toISOString().slice(0, 16); }
  return str.slice(0, 16);
}

// IMS Envista payload: {data:[{datetime, channels:[{name, value, valid, status}]}]} (structure unverified).
export function parseImsData(o) {
  const rows = (o && Array.isArray(o.data)) ? o.data : [];
  return rows.map(r => {
    const rec = { time: utcKey(r.datetime) };
    for (const c of r.channels || []) if (c.valid !== false && c.status !== 2) rec[c.name] = num(c.value);
    return rec;
  }).filter(r => r.time);
}

export function parseImsStations(list) {
  return (Array.isArray(list) ? list : []).filter(s => s.active !== false).map(s => ({
    id: s.stationId ?? s.id, name: s.name, lat: num(s.location?.latitude), lon: num(s.location?.longitude),
    elev: num(s.location?.altitude ?? s.altitude), channels: (s.monitors || []).map(m => m.name),
  }));
}

// ---------- export ----------
export function toCSV(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = v => (v == null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
  return [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
}

// ---------- radar motion ----------
// Web Mercator pixel coordinates at zoom z (256 px tiles).
export function lonLatToPx(lat, lon, z) {
  const n = 256 * 2 ** z;
  return { x: (lon + 180) / 360 * n, y: (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n };
}
export function kmPerPx(lat, z) { return 40075.016 * Math.cos(lat * Math.PI / 180) / (256 * 2 ** z); }

// RGBA pixels -> coarse grid of cells that contain radar echo (a cell counts when >= minFrac of its pixels are opaque).
export function echoGrid(data, w, h, cell = 3, minFrac = 0.3) {
  const gw = Math.floor(w / cell), gh = Math.floor(h / cell), grid = new Uint8Array(gw * gh);
  let n = 0;
  const need = Math.max(1, Math.round(cell * cell * minFrac));
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let c = 0;
    for (let y = gy * cell; y < gy * cell + cell; y++) for (let x = gx * cell; x < gx * cell + cell; x++) if (data[(y * w + x) * 4 + 3] > 40) c++;
    if (c >= need) { grid[gy * gw + gx] = 1; n++; }
  }
  return { grid, gw, gh, n };
}

// Shift (in cells) that best maps echoes of grid a onto grid b: b(x+dx, y+dy) ≈ a(x, y).
// Score = overlap / sqrt(nA·nB), so 1 means a perfect match.
export function bestShift(a, b, R) {
  const { gw, gh } = a;
  if (a.n < 8 || b.n < 8) return null;
  const pts = [];
  for (let i = 0; i < a.grid.length; i++) if (a.grid[i]) pts.push(i % gw, (i / gw) | 0);
  let best = { dx: 0, dy: 0, hits: -1 };
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    let hits = 0;
    for (let k = 0; k < pts.length; k += 2) {
      const x = pts[k] + dx, y = pts[k + 1] + dy;
      if (x >= 0 && y >= 0 && x < gw && y < gh && b.grid[y * gw + x]) hits++;
    }
    // prefer the smaller shift on ties, so noise does not invent motion
    if (hits > best.hits || (hits === best.hits && dx * dx + dy * dy < best.dx * best.dx + best.dy * best.dy)) best = { dx, dy, hits };
  }
  return { dx: best.dx, dy: best.dy, score: best.hits / Math.sqrt(a.n * b.n) };
}

// Combine several frame-pair shifts (each over `minutes`) into one motion vector, weighted by match score.
export function motionFrom(shifts, cellKm, minutes) {
  const ok = shifts.filter(s => s && s.score >= 0.25);
  if (!ok.length) return null;
  const wsum = ok.reduce((s, x) => s + x.score, 0);
  const dx = ok.reduce((s, x) => s + x.dx * x.score, 0) / wsum, dy = ok.reduce((s, x) => s + x.dy * x.score, 0) / wsum;
  const km = Math.hypot(dx, dy) * cellKm;
  return { dx, dy, kmh: km / (minutes / 60), bearing: (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360, score: wsum / ok.length, pairs: ok.length };
}

// Nearest echo cell to (cx, cy), in cells, with its bearing from the point (0 = north, clockwise).
export function nearestEcho(g, cx, cy) {
  let best = null;
  for (let i = 0; i < g.grid.length; i++) {
    if (!g.grid[i]) continue;
    const x = i % g.gw, y = (i / g.gw) | 0, d = Math.hypot(x - cx, y - cy);
    if (!best || d < best.d) best = { d, bearing: (Math.atan2(x - cx, -(y - cy)) * 180 / Math.PI + 360) % 360 };
  }
  return best;
}

const COMPASS = ['צפון', 'צפון-מזרח', 'מזרח', 'דרום-מזרח', 'דרום', 'דרום-מערב', 'מערב', 'צפון-מערב'];
export function compassHe(bearing) { return COMPASS[Math.round(((bearing % 360) + 360) % 360 / 45) % 8]; }

// Remove cells that show echo in nearly every frame (ground clutter, sea clutter, beam artefacts):
// they do not move and would pull the matched shift toward zero.
export function dropPersistent(grids, frac = 0.9) {
  const ok = grids.filter(Boolean);
  if (ok.length < 4) return grids;
  const cnt = new Uint16Array(ok[0].grid.length);
  for (const g of ok) for (let i = 0; i < g.grid.length; i++) cnt[i] += g.grid[i];
  const lim = Math.ceil(ok.length * frac);
  return grids.map(g => {
    if (!g) return g;
    const grid = g.grid.slice();
    let n = 0;
    for (let i = 0; i < grid.length; i++) { if (cnt[i] >= lim) grid[i] = 0; n += grid[i]; }
    return { ...g, grid, n };
  });
}


// ---------- blending ----------
// Quantile of values carrying weights (weights need not sum to 1). Linear between weighted midpoints.
export function weightedQuantile(vals, ws, q) {
  const pts = [];
  for (let i = 0; i < vals.length; i++) if (vals[i] != null && ws[i] > 0) pts.push([vals[i], ws[i]]);
  if (!pts.length) return null;
  pts.sort((a, b) => a[0] - b[0]);
  const total = pts.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  const mids = pts.map(([v, w]) => { const m = (acc + w / 2) / total; acc += w; return [m, v]; });
  if (q <= mids[0][0]) return mids[0][1];
  if (q >= mids[mids.length - 1][0]) return mids[mids.length - 1][1];
  for (let i = 1; i < mids.length; i++) if (q <= mids[i][0]) {
    const [m0, v0] = mids[i - 1], [m1, v1] = mids[i];
    return v0 + (v1 - v0) * (q - m0) / (m1 - m0 || 1);
  }
  return mids[mids.length - 1][1];
}

// Weighted median across models at each hour. series: {id: values aligned to times}, weights: {id: w}.
export function blendSeries(times, series, weights) {
  const ids = Object.keys(series);
  return times.map((_, i) => {
    const v = ids.map(id => series[id][i]), w = ids.map(id => (weights ? weights[id] ?? 0 : 1));
    return v.filter(x => x != null).length ? weightedMedian(v, w) : null;
  });
}

function maeOn(idx, times, f, obs) {
  let s = 0, n = 0;
  for (const i of idx) { const o = obs.get(times[i]); if (f[i] != null && o != null) { s += Math.abs(f[i] - o); n++; } }
  return n ? s / n : null;
}

// Split-sample check of the blend at one lead time: fit on the first part, test on the last part.
// Skill weights are used only if they beat equal weights on the test part. The range offsets come from
// the blend's own error quantiles (q10/q90), and their coverage is measured on the test part.
export function evaluateBlend(times, series, obs, { trainFrac = 2 / 3, minN = 72 } = {}) {
  const ids = Object.keys(series);
  const idx = [];
  for (let i = 0; i < times.length; i++) if (obs.get(times[i]) != null && ids.filter(id => series[id][i] != null).length >= 2) idx.push(i);
  if (idx.length < minN || ids.length < 2) return { enough: false, n: idx.length };
  const cut = Math.floor(idx.length * trainFrac), train = idx.slice(0, cut), test = idx.slice(cut);
  const statsOn = part => Object.fromEntries(ids.map(id => {
    const t = part.map(i => times[i]), f = part.map(i => series[id][i]);
    return [id, errorStats(t, f, obs)];
  }));
  const toW = st => Object.fromEntries(Object.entries(modelWeights(st, { minN: Math.min(minN, 48) })).map(([id, x]) => [id, x.w]));
  const wTrain = toW(statsOn(train));
  const eq = blendSeries(times, series, null), sk = blendSeries(times, series, wTrain);
  const maeEqual = maeOn(test, times, eq, obs), maeSkill = maeOn(test, times, sk, obs);
  let best = null;
  for (const id of ids) { const m = maeOn(test, times, series[id], obs); if (m != null && (!best || m < best.mae)) best = { id, mae: m }; }
  const useSkill = maeSkill != null && maeEqual != null && maeSkill < maeEqual;
  const chosenTrain = useSkill ? sk : eq;
  const errs = train.map(i => chosenTrain[i] - obs.get(times[i])).filter(e => Number.isFinite(e)).sort((a, b) => a - b);
  const lo = -quantile(errs, 0.9), hi = -quantile(errs, 0.1); // obs = blend - error
  let inside = 0, cnt = 0;
  for (const i of test) { const c = chosenTrain[i], o = obs.get(times[i]); if (c == null) continue; cnt++; if (o >= c + lo && o <= c + hi) inside++; }
  // final values from all hours, for use going forward
  const wAll = toW(statsOn(idx));
  const chosenAll = useSkill ? blendSeries(times, series, wAll) : eq;
  const errsAll = idx.map(i => chosenAll[i] - obs.get(times[i])).filter(e => Number.isFinite(e)).sort((a, b) => a - b);
  return { enough: true, n: idx.length, maeEqual, maeSkill, best, useSkill, weights: useSkill ? wAll : null,
    lo: -quantile(errsAll, 0.9), hi: -quantile(errsAll, 0.1), coverage: cnt ? inside / cnt : null, maeBlend: maeOn(test, times, useSkill ? sk : eq, obs) };
}

// Rain weights from Brier scores (lower is better), relative to the mean, shrunk toward 1.
// Needs at least minEvents observed rain hours; otherwise every model weighs 1.
export function rainWeights(stats, { minEvents = 5, k = 0.5 } = {}) {
  const ids = Object.keys(stats).filter(id => stats[id] && stats[id].n);
  const events = Math.max(0, ...ids.map(id => stats[id].events || 0));
  if (events < minEvents || ids.length < 2) return { enough: false, events, w: Object.fromEntries(ids.map(id => [id, 1])) };
  const inv = Object.fromEntries(ids.map(id => [id, 1 / (stats[id].brier + 0.005)]));
  const m = ids.reduce((s, id) => s + inv[id], 0) / ids.length;
  return { enough: true, events, w: Object.fromEntries(ids.map(id => [id, (1 - k) * inv[id] / m + k])) };
}

// ---------- fog probability (heuristic, from the forecasting literature; not fitted to observations) ----------
// Features for model arrays v at hour i: dew-point depression, humidity, wind, a direct model signal
// (code 45/48 or visibility < 1 km), low-level inversion (T925 − T2m), Fog Stability Index
// FSI = 4·T − 2·(T850 + Td) + W850[kt] (low = risk), clear-sky night cooling, rain in the last 24 h,
// and the depression shrinking over the last 3 h.
// Cloud cover at the pressure level just above the ground (1000/975/950/925 hPa): cloud at the surface is how the NOAA
// post-processor (UPP CLDRAD) recognises fog. Surface pressure from mean-sea-level pressure and elevation.
export function nearSurfaceCloud(v, i, elev) {
  const pmsl = v.pressure_msl?.[i];
  const psfc = pmsl != null ? pmsl * Math.exp(-(elev ?? 0) / 8434) : 1013.25 * Math.exp(-(elev ?? 0) / 8434);
  // first level above the ground; if a model lacks it (975/950 are missing in several), the next one up
  let tried = 0;
  for (const lvl of [1000, 975, 950, 925]) {
    if (lvl >= psfc - 3) continue;
    const c = v['cloud_cover_' + lvl + 'hPa']?.[i];
    if (c != null) return { level: lvl, cover: c };
    if (++tried >= 2) break;
  }
  return null;
}

// Gultepe et al. (2006, 2009) RH-based visibility fit (FRAM): Vis[km] = −41.5·ln(RH[%]) + 192.3, for RH > 30%.
// Even at 100% it gives ~1.2 km, so humidity alone marks mist, not fog: used as a graded humidity term.
export function visFromRH(rh) { return rh == null || rh <= 30 ? null : -41.5 * Math.log(rh) + 192.3; }

export function fogFeatures(v, i, useVis = true, elev = null) {
  const g = k => (v[k] ? v[k][i] ?? null : null);
  const t = g('temperature_2m'), td = g('dew_point_2m'), rh = g('relative_humidity_2m'), w = g('wind_speed_10m');
  if (t == null || (td == null && rh == null)) return null;
  const dd = td != null ? t - td : null;
  const code = g('weather_code'), vis = useVis ? g('visibility') : null;
  const t925 = g('temperature_925hPa'), t850 = g('temperature_850hPa'), w850 = g('wind_speed_850hPa');
  const mid = g('cloud_cover_mid'), high = g('cloud_cover_high'), sw = g('shortwave_radiation'), isDay = g('is_day');
  const night = isDay != null ? isDay === 0 : sw != null ? sw < 20 : null;
  let rain24 = null;
  if (v.precipitation) { rain24 = 0; for (let k = Math.max(0, i - 23); k <= i; k++) rain24 += v.precipitation[k] || 0; }
  let trend = null; // positive = depression shrinking (air cooling toward saturation)
  if (dd != null && i >= 3 && v.temperature_2m?.[i - 3] != null && v.dew_point_2m?.[i - 3] != null) trend = (v.temperature_2m[i - 3] - v.dew_point_2m[i - 3]) - dd;
  return {
    dd, rh, wind: w, direct: code === 45 || code === 48 || (vis != null && vis < 1000),
    drizzle: classifyPrecip(g('precipitation'), code, dd, rh, w, vis) === 'drizzle',
    inversion: t925 != null ? t925 - t : null,
    fsi: t850 != null && td != null ? 4 * t - 2 * (t850 + td) + (w850 != null ? w850 / 1.852 : 0) : null,
    clearNight: night && mid != null && high != null ? (mid + high) / 2 < 30 : null,
    surfCloud: nearSurfaceCloud(v, i, elev)?.cover ?? null,
    rain24, trend,
  };
}

const clamp01 = x => Math.max(0, Math.min(1, x));
// Logistic combination. Coefficients chosen so that: a saturated, calm, clear night under an inversion → ~95%;
// saturation alone → ~20%; a dry clear night (depression 8°) → ~5%. Missing inputs count as neutral (0).
export function fogProb(f) {
  if (!f) return null;
  const parts = {
    sat: f.dd != null ? clamp01((3 - f.dd) / 3) : f.rh != null ? clamp01((f.rh - 90) / 10) : 0,
    humid: f.rh != null ? clamp01((5 - visFromRH(f.rh)) / 4) : 0, // 0 at ~90% RH (5 km), ~1 at 100% (1.2 km)
    lowlevel: f.surfCloud != null ? clamp01((f.surfCloud - 50) / 45) : 0,
    calm: f.wind != null ? (f.wind <= 7 ? 1 : f.wind >= 20 ? -1 : clamp01((15 - f.wind) / 8)) : 0,
    inversion: f.inversion != null ? Math.max(-1, Math.min(1, f.inversion / 3)) : 0,
    fsi: f.fsi != null ? clamp01((55 - f.fsi) / 24) : 0,
    cooling: f.clearNight ? 1 : 0,
    wet: f.rain24 != null && f.rain24 >= 1 ? 1 : 0,
    trend: f.trend != null ? Math.max(-1, Math.min(1, f.trend / 2)) : 0,
    direct: f.direct ? 1 : 0,
    drizzle: f.drizzle ? 1 : 0,
  };
  const z = -6 + 2 * parts.lowlevel + 1.5 * parts.drizzle + 3 * parts.sat + 1.5 * parts.humid + 1.2 * parts.calm + 1 * parts.inversion + 1 * parts.fsi
    + 0.8 * parts.cooling + 0.5 * parts.wet + 0.5 * parts.trend + 4.5 * parts.direct;
  return { p: 100 / (1 + Math.exp(-z)), parts };
}

// Models tend to form fog too late and clear it too early: let each hour borrow from its neighbours.
export function fogTiming(arr) {
  return arr.map((v, i) => {
    const n = k => (arr[i + k] == null ? 0 : arr[i + k]);
    const m = Math.max(n(1) * 0.75, n(2) * 0.5, n(-1) * 0.75, n(-2) * 0.5);
    return v == null ? (m > 0 ? m : null) : Math.max(v, m);
  });
}

// One ensemble member at hour i: 1 if it saturates near the ground with light wind or the model signals fog.
export function memberFog(m, i, th = FOG_DEFAULTS) {
  const g = k => (m[k] ? m[k][i] ?? null : null);
  const code = g('weather_code'), vis = g('visibility'), t = g('temperature_2m'), td = g('dew_point_2m'), rh = g('relative_humidity_2m'), w = g('wind_speed_10m');
  if (code == null && vis == null && t == null) return null;
  if (code === 45 || code === 48 || (vis != null && vis < 1000)) return 1;
  if (classifyPrecip(g('precipitation'), code, t != null && td != null ? t - td : null, rh, w, vis) === 'drizzle') return 1;
  return t != null && td != null && rh != null && t - td <= th.spread && rh >= th.rh && (w == null || w <= th.wind) ? 1 : 0;
}


// ---------- drizzle vs rain ----------
// Models turn fog and low stratus into light, steady "precipitation". Counting it as rain gives 80–90% rain chances on
// a foggy, dry day (seen 2026-12-02). One hour of one model or member is classed as:
//   'none' (< 0.1 mm), 'drizzle' (the model's own drizzle codes 51–57, or light precipitation < 0.3 mm/h in saturated,
//   calm air: dew-point depression ≤ 1.5° and RH ≥ 95%, wind ≤ 15 km/h), otherwise 'rain'.
// A model visibility below 1 km goes with the precipitation being fog, not rain: in the NOAA post-processor (UPP
// CALVIS, Stoelinga & Warner) rain extinction is beta = 2.24·C^0.75 km⁻¹, which for 0.3–0.5 mm/h leaves 15–25 km of
// visibility; sub-km visibility comes from cloud water at the surface (beta = 144.7·C^0.88), i.e. fog.
export function classifyPrecip(p, code, dd, rh, wind, vis = null) {
  if (p == null) return null;
  if (p < 0.1) return 'none';
  if (vis != null && vis < 1000 && p < 2) return 'drizzle';
  if (code != null && code >= 51 && code <= 57) return 'drizzle';
  const saturatedCalm = dd != null && dd <= 1.5 && rh != null && rh >= 95 && (wind == null || wind <= 15);
  if (p < 0.3 && saturatedCalm) return 'drizzle';
  return 'rain';
}

// Class of every hour of a member (arrays of precipitation, weather_code, temperature, dew point, humidity, wind).
export function precipClasses(m) {
  const p = m.precipitation;
  if (!p) return null;
  return p.map((v, i) => {
    const t = m.temperature_2m?.[i], td = m.dew_point_2m?.[i];
    return classifyPrecip(v, m.weather_code?.[i] ?? null, t != null && td != null ? t - td : null, m.relative_humidity_2m?.[i] ?? null, m.wind_speed_10m?.[i] ?? null, m.visibility?.[i] ?? null);
  });
}

// ---------- radar evidence for the next hours ----------
// Nearest echo within ±halfWidth° of a bearing (the direction rain comes from), in cells.
export function nearestEchoInSector(g, cx, cy, bearing, halfWidth = 60) {
  let best = null;
  for (let i = 0; i < g.grid.length; i++) {
    if (!g.grid[i]) continue;
    const x = i % g.gw, y = (i / g.gw) | 0, d = Math.hypot(x - cx, y - cy);
    const b = (Math.atan2(x - cx, -(y - cy)) * 180 / Math.PI + 360) % 360;
    const diff = Math.abs(((b - bearing + 540) % 360) - 180);
    if (diff <= halfWidth && (!best || d < best.d)) best = { d, bearing: b };
  }
  return best;
}

// How much the radar "now" can overrule the models at a given number of hours ahead (0–1).
// Rain overhead now: 0 (do not touch). Otherwise full weight for 2 h, fading to 0 at 6 h, and 0 from the time
// rain coming from upwind could arrive (distance / speed). ev = { overheadKm, upwindKm, speedKmh } (nulls allowed).
export function radarWeight(ev, hoursAhead) {
  if (!ev || hoursAhead < 0) return 0;
  if (ev.overheadKm != null && ev.overheadKm <= 10) return 0;
  const eta = ev.upwindKm != null && ev.speedKmh > 0 ? ev.upwindKm / ev.speedKmh : Infinity;
  if (hoursAhead >= eta) return 0;
  const fade = hoursAhead <= 2 ? 1 : hoursAhead >= 6 ? 0 : (6 - hoursAhead) / 4;
  return Math.max(0, Math.min(1, fade));
}


// Hours with fog chance at or above `thr`, as windows [{ from, to, peak }] (rows with t and fog). A dip below the
// threshold of up to `maxGap` hours inside a window does not split it.
export function fogWindows(rows, thr = 65, maxGap = 1) {
  const out = [];
  let cur = null, gap = 0;
  for (const r of rows) {
    if ((r.fog ?? 0) >= thr) {
      if (!cur) cur = { from: r.t, to: r.t, peak: r.fog }; else { cur.to = r.t; cur.peak = Math.max(cur.peak, r.fog); }
      gap = 0;
    } else if (cur && ++gap > maxGap) { out.push(cur); cur = null; gap = 0; }
  }
  if (cur) out.push(cur);
  return out;
}
