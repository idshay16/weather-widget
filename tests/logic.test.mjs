import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../js/logic.js';

const fx = name => readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8');

test('JSON single model: bare column names go to the requested model', () => {
  const ds = L.parseJSONText(fx('forecast_ecmwf_ifs.json'), 'x', 'ecmwf_ifs');
  assert.equal(ds.kind, 'forecast');
  assert.equal(ds.meta.tz, 'Asia/Jerusalem');
  assert.equal(ds.times.length, 72);
  const st = { fc: new Map(), en: new Map() };
  assert.deepEqual(L.ingest(st, ds), ['ecmwf_ifs']);
  const m = st.fc.get('ecmwf_ifs');
  assert.ok(m.v.temperature_2m.every(v => typeof v === 'number'));
  assert.ok(m.v.cloud_cover_low, 'cloud_cover_low must not be read as cloud_cover + model "low"');
  assert.equal(m.v.cloud_cover, undefined);
});

test('JSON multi-model suffixes and member columns', () => {
  const o = { timezone: 'UTC', hourly: { time: ['2026-01-01T00:00', '2026-01-01T01:00'],
    temperature_2m_gfs_seamless: [1, 2], cloud_cover_low_icon_seamless: [10, 20], temperature_2m_member03_icon_seamless: [3, 4], weird_col: [0, 0] } };
  const ds = L.parseJSONObject(o, 'x');
  assert.equal(ds.kind, 'ensemble');
  assert.deepEqual(ds.ignored, ['weird_col']);
  const c = ds.cols.find(c => c.member === '03');
  assert.equal(c.model, 'icon_seamless');
  assert.equal(ds.cols.find(c => c.v === 'cloud_cover_low').model, 'icon_seamless');
});

test('JSON error and missing hourly', () => {
  assert.throws(() => L.parseJSONText('{"error":true,"reason":"bad model"}'), /bad model/);
  assert.throws(() => L.parseJSONText('{"daily":{}}'), /hourly/);
  assert.throws(() => L.parseJSONText('{oops'), /JSON/);
});

test('CSV with metadata rows and units in headers', () => {
  const ds = L.parseCSV(fx('forecast_multi.csv'), 'csv');
  assert.equal(ds.meta.tz, 'Asia/Jerusalem');
  assert.equal(ds.times[0], '2026-01-15T00:00');
  const st = { fc: new Map(), en: new Map() };
  L.ingest(st, ds);
  const m = st.fc.get('icon_seamless');
  assert.ok(m && m.v.temperature_2m.length === 24 && m.v.cloud_cover_low.length === 24);
});

test('CSV without time header fails clearly; BOM and Excel serial times', () => {
  assert.throws(() => L.parseCSV('a,b\n1,2'), /time/);
  const ds = L.parseCSV('﻿time,temperature_2m\n46037.5,10\n', 'x', 'm');
  assert.equal(ds.times[0], '2026-01-15T12:00');
});

test('ensemble statistics on fixture', () => {
  const ds = L.parseJSONText(fx('ensemble_gfs025.json'), 'e', 'gfs025');
  const st = { fc: new Map(), en: new Map() };
  L.ingest(st, ds);
  const m = st.en.get('gfs025');
  assert.equal(m.members.size, 31); // control + 30
  assert.ok(m.members.has('00'));
  assert.equal(L.stepHours(m), 3);
  const vals = L.ensValuesAt(m, 'temperature_2m', 0);
  assert.equal(vals.length, 31);
  assert.ok(vals[0] <= vals[30]);
  const rainIdx = m.times.map((t, i) => (t.startsWith('2026-01-17') ? i : -1)).filter(i => i >= 0);
  const tot = L.ensTotals(m, rainIdx, 0.1);
  assert.equal(tot.n, 31);
  assert.ok(tot.p10 <= tot.p50 && tot.p50 <= tot.p90 && tot.p90 > 0);
  assert.equal(L.windowProb(m, rainIdx, 0.1), 100);
  const dryIdx = m.times.map((t, i) => (t.startsWith('2026-01-15') ? i : -1)).filter(i => i >= 0);
  assert.equal(L.windowProb(m, dryIdx, 0.1), 0);
  // fog on day 2 early morning in the fixture
  const i5 = m.times.indexOf('2026-01-16T03:00');
  assert.ok(L.ensFogAt(m, i5) >= 50);
});

test('quantile, weighted median, consensus and agreement', () => {
  assert.equal(L.quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(L.quantile([], 0.5), null);
  assert.equal(L.weightedMedian([1, 2, 10]), 2);
  assert.equal(L.weightedMedian([1, 2, 10], [1, 1, 5]), 10);
  assert.equal(L.weightedMedian([1, 3], [1, 1]), 2);
  const c = L.consensus([{ value: 10 }, { value: 11 }, { value: 15 }, { value: null }]);
  assert.equal(c.n, 3); assert.equal(c.spread, 5); assert.equal(c.agreement, 'low'); assert.equal(c.value, 11);
  assert.equal(L.agreementLabel(1.5), 'high');
  assert.equal(L.agreementLabel(3), 'medium');
  assert.equal(L.consensus([{ value: 5 }]).agreement, null);
});

test('fog level and multi-signal index', () => {
  assert.equal(L.fogLevel(45, null, null, null, null), 2);
  assert.equal(L.fogLevel(1, 800, null, null, null), 2);
  assert.equal(L.fogLevel(1, 20000, 10, 9, 97), 1);
  assert.equal(L.fogLevel(1, 20000, 10, 9, 97, 25), 0, 'strong wind removes the weak signal');
  assert.equal(L.fogLevel(1, 20000, 10, 5, 97), 0);
  const v = { weather_code: [1], visibility: [20000], temperature_2m: [10], dew_point_2m: [9.5], relative_humidity_2m: [98], wind_speed_10m: [3], cloud_cover_low: [90] };
  const f = L.fogIndex(v, 0);
  assert.deepEqual(f.signals.sort(), ['calm', 'dew', 'lowcloud']);
  assert.equal(f.score, 70);
  assert.equal(L.fogIndex({ ...v, visibility: [500] }, 0, L.FOG_DEFAULTS, false).signals.includes('vis'), false, 'visibility ignored when disabled');
  assert.equal(L.fogIndex({}, 0), null);
});

test('step detection on 6-hour series', () => {
  const times = Array.from({ length: 24 }, (_, i) => `2026-01-01T${String(i).padStart(2, '0')}:00`);
  const vals = times.map((_, i) => (i % 6 === 0 ? 1 : null));
  assert.equal(L.stepOf(times, [vals]), 6);
  assert.equal(L.stepHours({ times, v: { temperature_2m: times.map(() => 1) } }), 1);
});

test('previous runs parsing and verification stats', () => {
  const pr = L.parsePreviousRuns(JSON.parse(fx('previous_runs_gfs_seamless.json')));
  assert.ok(pr.series.temperature_2m[0] && pr.series.temperature_2m[1] && pr.series.precipitation[1]);
  const obs = new Map(pr.times.map((t, i) => [t, pr.series.temperature_2m[0][i] - 1]));
  const s = L.errorStats(pr.times, pr.series.temperature_2m[0], obs);
  assert.equal(s.n, pr.times.length);
  assert.ok(Math.abs(s.bias - 1) < 1e-9 && Math.abs(s.mae - 1) < 1e-9);
  const r = L.rainStats(['a', 'b', 'c', 'd'], [2, 0, 2, 0], new Map([['a', 2], ['b', 2], ['c', 0], ['d', 0]]), 1);
  assert.deepEqual([r.pod, r.far, r.brier], [0.5, 0.5, 0.5]);
});

test('model weights: inverse MSE with shrinkage and minimum sample', () => {
  const w = L.modelWeights({ a: { n: 500, mse: 1 }, b: { n: 500, mse: 4 }, c: { n: 10, mse: 0.1 } });
  assert.ok(w.a.w > w.b.w, 'lower error, higher weight');
  assert.equal(w.c.enough, false);
  assert.ok(Math.abs(w.a.w + w.b.w + w.c.w - 1) < 1e-9);
  const few = L.modelWeights({ a: { n: 5, mse: 1 }, b: { n: 5, mse: 9 } });
  assert.ok(Math.abs(few.a.w - 0.5) < 1e-9, 'all under minimum: equal prior');
});

test('hourly bias correction is gated by days and improvement', () => {
  const times = [], fc = [], obs = new Map();
  for (let d = 0; d < 20; d++) for (let h = 0; h < 24; h++) {
    const t = new Date(Date.UTC(2026, 0, 1 + d, h)).toISOString().slice(0, 16);
    times.push(t); const o = 10 + h / 4; obs.set(t, o); fc.push(o + (h < 12 ? 2 : -1));
  }
  const b = L.hourlyBiasCorrection(times, fc, obs);
  assert.equal(b.enabled, true);
  assert.ok(b.maeAfter < 0.01 && b.maeBefore > 1);
  assert.ok(Math.abs(b.bias[3] - 2) < 1e-9);
  const short = L.hourlyBiasCorrection(times.slice(0, 24 * 5), fc, obs);
  assert.equal(short.enabled, false); assert.equal(short.reason, 'few-days');
});

test('IMS parsing: stations, nearest, 10-minute to hourly in UTC', () => {
  const st = L.parseImsStations(JSON.parse(fx('ims_stations.json')));
  assert.equal(st.length, 3);
  const near = L.nearestStations(st, 32.0853, 34.7818, null, 2);
  assert.deepEqual(near.map(s => s.name), ['TEL AVIV COAST', 'BET DAGAN']);
  const recs = L.parseImsData(JSON.parse(fx('ims_data.json')));
  assert.equal(recs[0].time, '2026-01-14T00:00'); // 02:00+02:00
  assert.equal(typeof recs[0].TD, 'number');
  const T = L.toHourly(recs, 'TD', 'instant');
  assert.ok(T.has('2026-01-14T10:00'));
  const P = L.toHourly([{ time: '2026-01-01T10:10', Rain: 0.2 }, { time: '2026-01-01T11:00', Rain: 0.3 }, { time: '2026-01-01T11:10', Rain: 1 }], 'Rain', 'sum');
  assert.equal(P.get('2026-01-01T11:00'), 0.5);
  assert.equal(P.get('2026-01-01T12:00'), 1);
  assert.equal(L.utcKey('2026-01-01T02:00:00+02:00'), '2026-01-01T00:00');
});

test('window keys and stale detection', () => {
  const now = new Date('2026-01-15T10:30:00Z');
  const times = Array.from({ length: 48 }, (_, i) => new Date(Date.UTC(2026, 0, 15) + i * 3600e3).toISOString().slice(0, 16));
  const w = L.windowKeys(times, 'UTC', 3, now);
  assert.deepEqual(w.keys, ['2026-01-15T10:00', '2026-01-15T11:00', '2026-01-15T12:00']);
  assert.equal(w.stale, false);
  assert.equal(L.windowKeys(times, 'UTC', 3, new Date('2026-03-01T00:00:00Z')).stale, true);
  assert.equal(L.nowKey('Asia/Jerusalem', now), '2026-01-15T12:00');
});

test('CSV export escapes', () => {
  assert.equal(L.toCSV([{ a: 1, b: 'x,y' }, { a: null, b: 'q"' }]), 'a,b\n1,"x,y"\n,"q"""');
});

test('native step from repeated precipitation values (hourly-spread ensembles)', () => {
  const gfs = [0.3, 0.3, 0.3, 0.73, 0.73, 0.73, 0.17, 0.17, 0.17, 0, 0, 0, 0.1, 0.1, 0.1, 0.5, 0.5, 0.5, 0.2, 0.2, 0.2, 0.9, 0.9, 0.9];
  assert.equal(L.estimateStep([gfs]), 3);
  const six = [].concat(...[0.08, 0.02, 0.4, 0.1, 0.3, 0.05, 0.2].map(v => Array(6).fill(v)));
  assert.equal(L.estimateStep([six]), 6);
  assert.equal(L.estimateStep([[0, 0.1, 0.2, 0.4, 0.1, 0.3, 0.2, 0.5, 0.6, 0.7]]), 1);
  assert.equal(L.estimateStep([[0, 0, 0]]), 1, 'dry series: unknown, report 1');
});

test('cumulative ensemble precipitation', () => {
  const m = { times: ['a', 'b', 'c'], members: new Map([['00', { precipitation: [1, 1, 1] }], ['01', { precipitation: [0, 2, null] }], ['02', { precipitation: [3, 0, 0] }]]) };
  const c = L.ensCumulative(m, [0, 1, 2]);
  assert.deepEqual(c.map(x => x.p50), [1, 2, 3]);
  assert.equal(c[2].p90 >= c[2].p50, true);
});

test('radar: mercator helpers', () => {
  const p = L.lonLatToPx(0, 0, 1);
  assert.deepEqual([p.x, p.y], [256, 256]);
  assert.ok(Math.abs(L.kmPerPx(0, 7) - 1.223) < 0.01);
});

function blob(w, h, cx, cy, r) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) d[(y * w + x) * 4 + 3] = 200;
  return d;
}

test('radar: echo grid, shift, motion and nearest echo', () => {
  const W = 120, H = 120;
  const a = L.echoGrid(blob(W, H, 30, 60, 12), W, H, 3), b = L.echoGrid(blob(W, H, 48, 51, 12), W, H, 3);
  assert.ok(a.n > 20);
  const s = L.bestShift(a, b, 10);
  assert.deepEqual([s.dx, s.dy], [6, -3]); // 18 px east, 9 px north at 3 px per cell
  assert.ok(s.score > 0.8);
  const m = L.motionFrom([s, s], 3, 30); // 1 km per px -> 3 km per cell
  assert.equal(L.compassHe(m.bearing), 'צפון-מזרח'); // atan2(18, 9) = 63°, nearest 8-point bin is NE
  assert.ok(Math.abs(m.kmh - Math.hypot(18, 9) * 2) < 0.5);
  assert.equal(L.bestShift(L.echoGrid(new Uint8ClampedArray(W * H * 4), W, H, 3), b, 5), null, 'no echo: no motion');
  const ne = L.nearestEcho(b, 2, 17); // point west of the blob
  assert.equal(L.compassHe(ne.bearing), 'מזרח');
  assert.equal(L.compassHe(0), 'צפון'); assert.equal(L.compassHe(225), 'דרום-מערב'); assert.equal(L.compassHe(350), 'צפון');
});

test('weighted quantile', () => {
  assert.equal(L.weightedQuantile([1, 2, 3], [1, 1, 1], 0.5), 2);
  assert.equal(L.weightedQuantile([1, 2, 3], [0, 0, 5], 0.5), 3);
  assert.ok(L.weightedQuantile([0, 10], [3, 1], 0.5) < 5, 'heavier low value pulls the median down');
  assert.equal(L.weightedQuantile([], [], 0.5), null);
});

function synthSeries(days, biasA, noiseA, biasB, noiseB, biasC, noiseC) {
  const times = [], obs = new Map(), A = [], B = [], C = [];
  let s = 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  for (let d = 0; d < days; d++) for (let h = 0; h < 24; h++) {
    const t = new Date(Date.UTC(2026, 0, 1 + d, h)).toISOString().slice(0, 16), o = 15 + 5 * Math.sin(h / 24 * 6.28);
    times.push(t); obs.set(t, o);
    A.push(o + biasA + noiseA * rnd()); B.push(o + biasB + noiseB * rnd()); C.push(o + biasC + noiseC * rnd());
  }
  return { times, obs, series: { a: A, b: B, c: C } };
}

test('blend: skill weights chosen only when they win on the test part; range covers ~80%', () => {
  const g = synthSeries(30, 0, 1, 0.5, 6, -0.5, 6); // model a is far better
  const r = L.evaluateBlend(g.times, g.series, g.obs);
  assert.equal(r.enough, true);
  assert.equal(r.useSkill, true);
  assert.ok(r.weights.a > r.weights.b && r.weights.a > r.weights.c);
  assert.ok(r.maeSkill < r.maeEqual);
  assert.ok(r.lo < 0 && r.hi > 0);
  assert.ok(r.coverage > 0.65 && r.coverage < 0.95, 'coverage ' + r.coverage);
  const eq = synthSeries(30, 0, 2, 0, 2, 0, 2); // all equal: weights must not be forced
  const r2 = L.evaluateBlend(eq.times, eq.series, eq.obs);
  assert.ok(r2.enough && (r2.useSkill === false || Math.abs(r2.maeSkill - r2.maeEqual) < 0.05));
  assert.equal(L.evaluateBlend(g.times.slice(0, 24), g.series, g.obs).enough, false, 'too few hours');
});

test('rain weights need observed rain and favour lower Brier', () => {
  const dry = L.rainWeights({ a: { n: 100, events: 2, brier: 0.01 }, b: { n: 100, events: 2, brier: 0.05 } });
  assert.equal(dry.enough, false); assert.equal(dry.w.a, 1);
  const wet = L.rainWeights({ a: { n: 100, events: 20, brier: 0.02 }, b: { n: 100, events: 20, brier: 0.08 } });
  assert.equal(wet.enough, true); assert.ok(wet.w.a > 1 && wet.w.b < 1 && wet.w.b > 0.5);
});

test('fog probability: literature-shaped cases', () => {
  const H = 6, arr = x => Array(H).fill(x);
  const base = { temperature_2m: arr(10), dew_point_2m: arr(9.7), relative_humidity_2m: arr(98), wind_speed_10m: arr(4),
    temperature_925hPa: arr(13), temperature_850hPa: arr(12), wind_speed_850hPa: arr(10), cloud_cover_mid: arr(0), cloud_cover_high: arr(10),
    is_day: arr(0), precipitation: arr(0.3), weather_code: arr(1), visibility: arr(20000) };
  const ideal = L.fogProb(L.fogFeatures(base, 5));
  assert.ok(ideal.p > 85, 'saturated calm clear night with inversion: ' + ideal.p);
  const satOnly = L.fogProb(L.fogFeatures({ temperature_2m: arr(10), dew_point_2m: arr(9.7), relative_humidity_2m: arr(98) }, 5));
  assert.ok(satOnly.p > 10 && satOnly.p < 40, 'saturation alone: ' + satOnly.p);
  const dry = L.fogProb(L.fogFeatures({ ...base, dew_point_2m: arr(2), relative_humidity_2m: arr(58), temperature_925hPa: arr(8) }, 5));
  assert.ok(dry.p < 8, 'dry night: ' + dry.p);
  const windy = L.fogProb(L.fogFeatures({ ...base, wind_speed_10m: arr(30) }, 5));
  assert.ok(windy.p < ideal.p - 20, 'strong wind lowers it');
  const direct = L.fogProb(L.fogFeatures({ ...base, weather_code: arr(45), temperature_925hPa: arr(10) }, 5));
  assert.ok(direct.p > 90);
  // FSI = 4*10 - 2*(12 + 9.7) + 10/1.852 ≈ 2.0 -> high risk
  assert.ok(Math.abs(L.fogFeatures(base, 5).fsi - 2.0) < 0.1);
  assert.equal(L.fogFeatures({}, 0), null);
});

test('fog timing widens onset and clearing', () => {
  assert.deepEqual(L.fogTiming([0, 0, 80, 0, 0]), [40, 60, 80, 60, 40]);
  assert.deepEqual(L.fogTiming([null, 50]), [37.5, 50]);
});

test('ensemble member fog rule', () => {
  const m = { temperature_2m: [10, 10], dew_point_2m: [9.5, 5], relative_humidity_2m: [97, 70], wind_speed_10m: [3, 3], weather_code: [1, 45] };
  assert.equal(L.memberFog(m, 0), 1);
  assert.equal(L.memberFog(m, 1), 1, 'fog code');
  assert.equal(L.memberFog({ temperature_2m: [10], dew_point_2m: [5], relative_humidity_2m: [70] }, 0), 0);
});

test('drizzle vs rain', () => {
  assert.equal(L.classifyPrecip(0.05, 61, 3, 80, 10), 'none');
  assert.equal(L.classifyPrecip(0.4, 53, 3, 80, 10), 'drizzle', 'model drizzle code');
  assert.equal(L.classifyPrecip(0.2, 61, 0.5, 98, 5), 'drizzle', 'light precipitation in saturated calm air (fog)');
  assert.equal(L.classifyPrecip(0.2, 61, 4, 80, 10), 'rain', 'light rain in unsaturated air');
  assert.equal(L.classifyPrecip(1.5, 63, 0.5, 98, 5), 'rain', 'heavier precipitation is rain even when saturated');
  assert.equal(L.classifyPrecip(0.2, null, 0.5, 98, 30), 'rain', 'windy: not fog drizzle');
  assert.deepEqual(L.precipClasses({ precipitation: [0, 0.2, 2], weather_code: [1, 51, 63] }), ['none', 'drizzle', 'rain']);
});

test('fog drizzle raises the fog probability and counts for ensemble members', () => {
  const H = 6, arr = x => Array(H).fill(x);
  const base = { temperature_2m: arr(10), dew_point_2m: arr(9.5), relative_humidity_2m: arr(97), wind_speed_10m: arr(5), weather_code: arr(3), precipitation: arr(0) };
  const dry = L.fogProb(L.fogFeatures(base, 5)).p, wet = L.fogProb(L.fogFeatures({ ...base, precipitation: arr(0.2), weather_code: arr(51) }, 5)).p;
  assert.ok(wet > dry + 15, `drizzle ${wet} vs none ${dry}`);
  assert.equal(L.memberFog({ ...base, dew_point_2m: arr(5), relative_humidity_2m: arr(75), precipitation: arr(0.2), weather_code: arr(51) }, 0), 1);
});

test('radar evidence: upwind sector and weight over the next hours', () => {
  const W = 120, H = 120;
  const g = L.echoGrid(blob(W, H, 30, 60, 6), W, H, 3); // echo west of the centre
  assert.ok(L.nearestEchoInSector(g, 20, 20, 270, 60), 'west sector sees it');
  assert.equal(L.nearestEchoInSector(g, 20, 20, 90, 60), null, 'east sector does not');
  const dry = { overheadKm: null, upwindKm: null, speedKmh: 30 };
  assert.equal(L.radarWeight(dry, 1), 1);
  assert.equal(L.radarWeight(dry, 4), 0.5);
  assert.equal(L.radarWeight(dry, 7), 0);
  const coming = { overheadKm: 40, upwindKm: 60, speedKmh: 30 }; // arrives in 2 h
  assert.equal(L.radarWeight(coming, 1), 1);
  assert.equal(L.radarWeight(coming, 2.5), 0, 'after the rain could arrive');
  assert.equal(L.radarWeight({ overheadKm: 3 }, 1), 0, 'raining now: radar does not overrule');
  assert.equal(L.radarWeight(null, 1), 0);
});

test('model visibility under 1 km makes light precipitation fog (NOAA UPP extinction)', () => {
  assert.equal(L.classifyPrecip(0.4, 61, 3, 85, 10, 600), 'drizzle', 'sub-km visibility with light rain is fog');
  assert.equal(L.classifyPrecip(0.4, 61, 3, 85, 10, 15000), 'rain');
  assert.equal(L.classifyPrecip(5, 63, 3, 85, 10, 600), 'rain', 'heavy rain stays rain');
  assert.deepEqual(L.precipClasses({ precipitation: [0.4], weather_code: [61], visibility: [500] }), ['drizzle']);
});

test('fog windows', () => {
  const rows = [10, 55, 70, 60, 20, 80].map((fog, i) => ({ t: 'h' + i, fog }));
  assert.deepEqual(L.fogWindows(rows, 50, 0), [{ from: 'h1', to: 'h3', peak: 70 }, { from: 'h5', to: 'h5', peak: 80 }]);
  assert.deepEqual(L.fogWindows(rows, 50), [{ from: 'h1', to: 'h5', peak: 80 }], 'a one-hour dip does not split');
  assert.deepEqual(L.fogWindows(rows), [{ from: 'h2', to: 'h2', peak: 70 }, { from: 'h5', to: 'h5', peak: 80 }], 'default 65%');
  assert.deepEqual(L.fogWindows([{ t: 'a', fog: null }]), []);
});

test('near-surface cloud picks the level above ground and raises fog', () => {
  const v = { pressure_msl: [1015], cloud_cover_1000hPa: [95], cloud_cover_975hPa: [40], cloud_cover_950hPa: [10], cloud_cover_925hPa: [0] };
  assert.deepEqual(L.nearSurfaceCloud(v, 0, 20), { level: 1000, cover: 95 });
  assert.equal(L.nearSurfaceCloud(v, 0, 700).level, 925, 'at 700 m the 1000–950 hPa levels are below ground');
  assert.ok(Math.abs(L.visFromRH(100) - 1.19) < 0.02 && L.visFromRH(90) > 5);
  const H = 6, arr = x => Array(H).fill(x);
  const base = { temperature_2m: arr(10), dew_point_2m: arr(9), relative_humidity_2m: arr(94), wind_speed_10m: arr(6), pressure_msl: arr(1015) };
  const without = L.fogProb(L.fogFeatures({ ...base, cloud_cover_1000hPa: arr(5) }, 5, true, 20)).p;
  const withCloud = L.fogProb(L.fogFeatures({ ...base, cloud_cover_1000hPa: arr(100) }, 5, true, 20)).p;
  assert.ok(withCloud > without + 20, `cloud at the surface ${withCloud} vs clear ${without}`);
});

test('near-surface cloud falls back one level when a model lacks it', () => {
  const v = { pressure_msl: [1015], cloud_cover_1000hPa: [10], cloud_cover_950hPa: [90], cloud_cover_925hPa: [60] }; // no 975 (like GEM/JMA)
  assert.deepEqual(L.nearSurfaceCloud(v, 0, 250), { level: 950, cover: 90 }, 'at 250 m: 975 missing, use 950');
  assert.equal(L.nearSurfaceCloud({ pressure_msl: [1015] }, 0, 20), null);
});
