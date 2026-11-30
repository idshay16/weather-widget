// Tests on real Open-Meteo / IMS responses saved on 2026-11-30 at the neutral point (central Tel Aviv).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../js/logic.js';
import { fetchModel } from '../js/api.js';

const fx = name => readFileSync(new URL('../fixtures/real/' + name, import.meta.url), 'utf8');

test('real forecast: bare columns, numbers, all-null variable kept visible', () => {
  const ds = L.parseJSONText(fx('forecast_ecmwf_ifs.json'), 'x', 'ecmwf_ifs');
  assert.equal(ds.kind, 'forecast');
  assert.equal(ds.meta.tz, 'Asia/Jerusalem');
  assert.equal(ds.times.length, 48);
  const st = { fc: new Map(), en: new Map() };
  L.ingest(st, ds);
  const v = st.fc.get('ecmwf_ifs').v;
  assert.ok(v.temperature_2m.every(x => typeof x === 'number'));
  assert.ok(v.freezing_level_height.every(x => x === null), 'IFS HRES returns freezing level as nulls');
  assert.equal(L.stepHours(st.fc.get('ecmwf_ifs')), 1);
});

test('real ensemble: control + 30 members, hourly axis, 3 h native step from repeated values', () => {
  const ds = L.parseJSONText(fx('ensemble_ncep_gefs025.json'), 'e', 'ncep_gefs025');
  const st = { fc: new Map(), en: new Map() };
  L.ingest(st, ds);
  const m = st.en.get('ncep_gefs025');
  assert.equal(m.members.size, 31);
  assert.ok([...m.members.values()].every(x => x.precipitation.every(v => v !== null)), 'no nulls between native steps');
  assert.equal(L.stepHours(m), 3);
});

test('real previous runs columns', () => {
  const pr = L.parsePreviousRuns(JSON.parse(fx('previous_runs_ecmwf_ifs.json')));
  assert.ok(pr.series.temperature_2m[0] && pr.series.temperature_2m[1] && pr.series.precipitation[1]);
  assert.equal(pr.times.length, 96);
});

test('real error bodies: invalid model is skipped, invalid variable is dropped and retried', async () => {
  const badModel = fx('error_bad_model.json'), badVar = fx('error_bad_var.json'), ok = fx('forecast_ecmwf_ifs.json');
  const orig = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async url => {
    seen.push(url);
    const u = new URL(url);
    const body = u.searchParams.get('models') === 'nope_model' ? badModel : u.searchParams.get('hourly').includes('not_a_var') ? badVar : ok;
    return new Response(body, { status: body === ok ? 200 : 400, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const p = { latitude: 1, longitude: 2 };
    const a = await fetchModel('forecast', '/v1/forecast', 'nope_model', ['temperature_2m'], p);
    assert.equal(a.invalidModel, true);
    const b = await fetchModel('forecast', '/v1/forecast', 'ecmwf_ifs', ['temperature_2m', 'not_a_var'], p);
    assert.equal(b.ok, true);
    assert.deepEqual(b.dropped, ['not_a_var']);
    assert.equal(seen.length, 3);
  } finally { globalThis.fetch = orig; }
});

test('real IMS without token: 401 JSON message', () => {
  assert.match(JSON.parse(fx('ims_unauthorized.json')).Message, /denied/);
});
