// Writes static synthetic fixtures (fixed date) for unit tests. Run: node tests/make-fixtures.mjs
import { writeFileSync } from 'node:fs';
import { respond, NEUTRAL } from './mock.mjs';

const now = new Date('2026-01-15T10:00:00Z');
const base = `latitude=${NEUTRAL.lat}&longitude=${NEUTRAL.lon}&timezone=auto`;
const out = (name, r) => writeFileSync(new URL('../fixtures/' + name, import.meta.url), JSON.stringify(r.body));
const fvars = 'temperature_2m,relative_humidity_2m,dew_point_2m,precipitation,weather_code,visibility,wind_speed_10m,cloud_cover_low';
out('forecast_ecmwf_ifs.json', respond(`https://api.open-meteo.com/v1/forecast?${base}&models=ecmwf_ifs&hourly=${fvars}&forecast_days=3`, { now }));
out('ensemble_gfs025.json', respond(`https://ensemble-api.open-meteo.com/v1/ensemble?${base}&models=gfs025&hourly=temperature_2m,precipitation,relative_humidity_2m,dew_point_2m,weather_code&forecast_days=3`, { now }));
out('previous_runs_gfs_seamless.json', respond(`https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${NEUTRAL.lat}&longitude=${NEUTRAL.lon}&timezone=GMT&models=gfs_seamless&past_days=20&forecast_days=1&hourly=temperature_2m,temperature_2m_previous_day1,precipitation_previous_day1`, { now }));
out('ims_stations.json', respond('https://api.ims.gov.il/v1/envista/stations', { now, headers: { Authorization: 'ApiToken FAKE' } }));
out('ims_data.json', respond('https://api.ims.gov.il/v1/envista/stations/178/data?from=2026/01/14&to=2026/01/14', { now, headers: { Authorization: 'ApiToken FAKE' } }));
// CSV in Open-Meteo layout: metadata header, blank line, then the time header with units
const f = respond(`https://api.open-meteo.com/v1/forecast?${base}&models=icon_seamless&hourly=temperature_2m,precipitation,cloud_cover_low&forecast_days=1`, { now }).body;
const lines = ['latitude,longitude,elevation,utc_offset_seconds,timezone,timezone_abbreviation', `${f.latitude},${f.longitude},${f.elevation},7200,Asia/Jerusalem,IST`, '',
  'time,temperature_2m_icon_seamless (°C),precipitation_icon_seamless (mm),cloud_cover_low_icon_seamless (%)',
  ...f.hourly.time.map((t, i) => [t, f.hourly.temperature_2m[i], f.hourly.precipitation[i], f.hourly.cloud_cover_low[i]].join(','))];
writeFileSync(new URL('../fixtures/forecast_multi.csv', import.meta.url), lines.join('\n'));
console.log('fixtures written');
