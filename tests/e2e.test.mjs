// Phone-size browser tests against mocked APIs. Run: node --test tests/e2e.test.mjs
// Set SHOTS=dir to save screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
import { respond, rainviewer, osmTile, NEUTRAL } from './mock.mjs';
const { chromium } = createRequire(import.meta.url)('playwright'); // pre-installed globally or via npm

const root = new URL('..', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
let server, base, browser;

before(async () => {
  server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    try {
      const file = path === '/' ? 'index.html' : path;
      const body = await readFile(join(root, file));
      res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  }).listen(0);
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

async function page({ blockOsm = false, geo = null, radarDry = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'he-IL', isMobile: true, hasTouch: true,
    ...(geo ? { geolocation: geo, permissions: ['geolocation'] } : {}) });
  const calls = [];
  await ctx.route(/open-meteo\.com/, async route => {
    const req = route.request();
    calls.push(req.url());
    const r = respond(req.url(), { headers: req.headers() });
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(r.body) });
  });
  await ctx.route(/rainviewer\.com/, async route => {
    calls.push(route.request().url());
    const r = rainviewer(route.request().url(), { lat: NEUTRAL.lat, lon: NEUTRAL.lon, kmh: 40, dry: radarDry });
    await route.fulfill({ status: r.status, contentType: r.type, headers: { 'Access-Control-Allow-Origin': '*' }, body: r.body });
  });
  await ctx.route(/tile\.openstreetmap\.(org|fr)|basemaps\.cartocdn\.com/, async route => {
    calls.push(route.request().url());
    if (blockOsm && /tile\.openstreetmap\.org/.test(route.request().url())) return route.abort();
    await route.fulfill({ status: 200, contentType: 'image/png', body: osmTile() });
  });
  await ctx.route(/api\.ims\.gov\.il/, route => { calls.push(route.request().url()); return route.abort(); });
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  // 400s from the ID-fallback mock and aborted test routes are expected resource errors
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await p.goto(base);
  return { p, ctx, errors, calls };
}
const shot = async (p, name) => { if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, name + '.png'), fullPage: true }); };
const done = p => p.waitForFunction(() => /עודכן/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });

test('one field: paste a location and the forecast loads', async () => {
  const { p, ctx, errors, calls } = await page();
  assert.match(await p.textContent('#tab-summary'), /הדבק קואורדינטות/);
  assert.equal(await p.getAttribute('meta[name="robots"]', 'content'), 'noindex, nofollow');
  assert.equal(await p.locator('[role="tab"]').count(), 4);
  assert.equal(await p.title(), 'מזה מז״א');
  assert.match(await p.textContent('.top .mark'), /מזה מז״א/);
  assert.equal(await p.textContent('.top .credit a'), 'פותח על ידי צוות פיתוח פלגת מלאר 8460');
  assert.equal(await p.textContent('.top .credit .credit-not'), 'ובכלל לא על ידי צק״פ אלפא');
  assert.ok(await p.isVisible('.top .credit'), 'credit visible at the top');
  assert.equal(await p.getAttribute('.top .credit a', 'href'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.match(await p.textContent('#version'), /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/, 'version shown in the footer');

  await p.fill('#loc-input', '95, 10');
  await p.click('#loc-form button[type="submit"]');
  assert.match(await p.textContent('#status'), /רוחב/);

  await p.fill('#loc-input', `https://www.google.com/maps/@${NEUTRAL.lat},${NEUTRAL.lon},14z`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  assert.ok(!p.url().includes('32.08'), 'coordinates must not enter the page URL');
  assert.equal(await p.isVisible('#refresh'), true);

  const sum = await p.textContent('#tab-summary');
  assert.match(sum, /הסכמה/);
  assert.match(sum, /מרגיש כמו\s*\d+(\.\d)?°/, 'feels-like shown');
  assert.match(sum, /גשם חלש מאוד במודלים\s*\d+%\s*לא נספר כגשם/, 'model drizzle shown apart from rain');
  assert.match(sum, /גשם(\s*לא צפוי ב-24 השעות הקרובות| ב-24 השעות הקרובות)/, 'one rain row when dry, two when wet');
  assert.ok(!/משקל שווה|משוקלל לפי דיוק/.test(sum), 'no technical weighting line in the summary');
  assert.match(sum, /ערפל, עד סוף התחזית\s*(צפוי ערפל|ייתכן ערפל)/, 'fog windows over the whole forecast, not just the chart range');
  const wins = await p.$$eval('#tab-summary .facts .fog-win', els => els.map(e => e.textContent));
  const mornings = await p.evaluate(() => [...document.querySelectorAll('#tab-summary [data-win]')].find(b => b.getAttribute('aria-pressed') === 'true')?.dataset.win);
  assert.ok(wins.length >= 1 && wins.every(w => /\d\d:\d\d–(\S+ )?\d\d:\d\d|\d\d:\d\d/.test(w)), 'every fog window listed with its hours: ' + wins.join(' | '));
  assert.ok(wins.length >= (+mornings >= 48 ? 2 : 1) - 1, 'one window per foggy morning in range');
  assert.ok(await p.locator('#tab-summary svg.cf-svg').count() >= 2, 'summary charts drawn');
  assert.match(sum, /ראות\s*ק״מ, לפי המודלים שמחשבים ראות/, 'visibility chart under the fog chart');
  assert.match(sum, /לא צפוי גשם|סיכוי לגשם/, 'rain shown as a line when dry, as charts when wet');
  await shot(p, 'summary');

  // technical details live in settings, folded
  const log = await p.textContent('#fetch-log');
  assert.match(log, /מזהה לא תקין, מנסה את הבא/, 'ensemble ID fallback logged');
  assert.match(log, /אין כיסוי לנקודה/, 'no-coverage model logged');
  assert.match(log, /cloud_cover_mid/, 'dropped variable recorded');

  // key stays in memory only
  await p.click('#tab-settings-btn');
  await p.click('details.fold:has(#key-om) > summary');
  await p.fill('#key-om', 'FAKE-KEY-123');
  await p.dispatchEvent('#key-om', 'change');
  assert.equal(await p.evaluate(() => localStorage.getItem('keys')), null);
  await p.fill('#key-om', ''); await p.dispatchEvent('#key-om', 'change');
  assert.ok(!(await p.textContent('#fetch-log')).includes('FAKE-KEY'));
  await shot(p, 'settings');

  // models tab: charts and accuracy check
  await p.click('[aria-controls="tab-models"]');
  assert.ok(await p.locator('#models-main svg.cf-svg').count() >= 4, 'model charts drawn');
  // the accuracy check runs on its own after the forecast loads
  await p.waitForFunction(() => /ייחוס: ERA5/.test(document.querySelector('#models-verify').textContent), null, { timeout: 60000 });
  await p.click('details[data-fold="verify"] > summary');
  const ver = await p.textContent('#models-verify');
  assert.match(ver, /שגיאה יום 1/);
  assert.match(ver, /התקיים ב-\d+%/, 'range coverage reported');
  assert.match(ver, /NCEP GFS/);
  assert.ok(!/GFS Global|ICON Global|IFS 0\.25/.test(await p.textContent('#fc-models')), 'duplicate models removed from settings');
  assert.match(ver, /שקלול/, 'weighting explained in the accuracy check, not the summary');
  await p.click('#verify-run');
  assert.ok(await p.isVisible('#verify-run'), 'verify section stays open after re-render');
  await shot(p, 'models');
  assert.ok(!calls.some(u => u.includes('api.ims.gov.il')), 'IMS is not called');

  const sw = await p.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(sw <= 390, 'page scroll width ' + sw);

  // a new location fetches again
  const n = calls.length;
  await p.fill('#loc-input', '-33.8688, 151.2093');
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  assert.ok(calls.length > n);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('help: "?" opens a modal and closes', async () => {
  const { p, ctx, errors } = await page();
  await p.click('.top .help-btn');
  assert.equal(await p.isVisible('#help-dialog'), true);
  assert.match(await p.textContent('#help-dialog .help-title'), /איך מתחילים/);
  await shot(p, 'help');
  await p.click('#help-dialog .help-close');
  assert.equal(await p.isVisible('#help-dialog'), false);
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  await p.click('#tab-summary [data-help="summary"]');
  assert.match(await p.textContent('#help-dialog .help-body'), /הסכמה/);
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#help-dialog'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('radar: Leaflet map with external basemap, moving rain detected', async () => {
  const { p, ctx, errors, calls } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await p.click('[aria-controls="tab-radar"]');
  await p.waitForFunction(() => /נע לכיוון|כמעט לא זז|אין מספיק/.test(document.querySelector('#tab-radar .rv-summary').textContent), null, { timeout: 30000 });
  const txt = await p.textContent('#tab-radar .rv-summary');
  assert.match(txt, /נע לכיוון מזרח/, txt);
  const kmh = +txt.match(/בערך\s*(\d+)/)[1];
  assert.ok(kmh >= 30 && kmh <= 50, `speed ${kmh} (true 40)`);
  await p.waitForFunction(() => document.querySelectorAll('#tab-radar .leaflet-tile-loaded').length > 4, null, { timeout: 15000 });
  assert.ok(calls.some(u => /tile\.openstreetmap\.org/.test(u)), 'OpenStreetMap basemap requested');
  assert.ok(!calls.some(u => /cartocdn/.test(u)), 'no CARTO (needs a key)');
  assert.equal(await p.locator('#tab-radar .rv-arrow').count(), 1, 'motion arrow drawn');
  assert.match(await p.textContent('#tab-radar .leaflet-control-attribution'), /OpenStreetMap/);
  await shot(p, 'radar-map');
  await p.click('#tab-radar .leaflet-control-zoom-in');
  await p.click('#tab-radar .rv-home-btn');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('radar: falls back to the OSM Humanitarian style when OpenStreetMap is blocked', async () => {
  const { p, ctx, errors, calls } = await page({ blockOsm: true });
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await p.click('[aria-controls="tab-radar"]');
  await p.waitForFunction(() => [...document.querySelectorAll('#tab-radar .rv-base .leaflet-tile-loaded')].some(t => /openstreetmap\.fr/.test(t.src)), null, { timeout: 15000 });
  assert.ok(calls.some(u => /tile\.openstreetmap\.fr\/hot/.test(u)), 'HOT requested after OSM failed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('range buttons only offer what the fetched data covers', async () => {
  const { p, ctx, errors } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  const labels = await p.$$eval('#tab-summary [data-win]', bs => bs.map(b => b.dataset.win));
  const avail = await p.evaluate(() => {
    const hours = [...document.querySelectorAll('#tab-summary .table-wrap tbody tr')].length; // table shows the selected window
    return hours;
  });
  const now = new Date(), msToMidnight3 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 3) - now.getTime();
  const maxHours = msToMidnight3 / 3.6e6 + 2; // 3 fetched days end at midnight (+ timezone slack)
  assert.ok(labels.length >= 1 && labels.slice(0, -1).every(h => +h <= maxHours + 1), `offered ${labels} with ~${Math.round(maxHours)} h of data`);
  assert.ok(!labels.includes('168'), 'no week with 3 days fetched');
  assert.equal(labels.at(-1), 'all', 'full range is always offered, last');
  const rowsNow = () => p.locator('#tab-summary .table-wrap tbody tr').count();
  await p.click('#tab-summary [data-win="24"]');
  const day = await rowsNow();
  await p.click('#tab-summary [data-win="all"]');
  const full = await rowsNow();
  assert.equal(await p.getAttribute('#tab-summary [data-win="all"]', 'aria-pressed'), 'true');
  assert.ok(day === 24 && full > 48 && full <= maxHours + 1, `full range shows everything fetched: ${day} -> ${full}`);
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
  await shot(p, 'range');
  assert.ok(avail > 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('radar works on its own: no forecast location, point from a long press, forecast untouched', async () => {
  const { p, ctx, errors, calls } = await page();
  await p.click('[aria-controls="tab-radar"]');
  await p.waitForFunction(() => document.querySelectorAll('#tab-radar .leaflet-tile-loaded').length > 4, null, { timeout: 15000 });
  assert.ok(calls.some(u => /tilecache\.rainviewer\.com\/v2\/radar\/f12\//.test(u)), 'radar frames load with no location');
  assert.match(await p.textContent('#tab-radar .rv-summary'), /לחיצה ארוכה/);
  // long press = contextmenu in Leaflet; at the default world view, press where the neutral point is
  await p.evaluate(({ lat, lon }) => {
    return import('/js/radar.js?v=' + new URL(document.querySelector('script[type=module]').src).searchParams.get('v'))
      .then(m => m.radarState().map.fire('contextmenu', { latlng: { lat, lng: lon } }));
  }, { lat: NEUTRAL.lat, lon: NEUTRAL.lon });
  await p.waitForFunction(() => /נע לכיוון|כמעט לא זז|אין מספיק/.test(document.querySelector('#tab-radar .rv-summary').textContent), null, { timeout: 30000 });
  const txt = await p.textContent('#tab-radar .rv-summary');
  assert.match(txt, /לפי המכ״ם הגשם נע לכיוון מזרח/, txt);
  assert.match(txt, /הרוח בגובה העננים נושבת לכיוון מזרח, 30 קמ״ש, תואם למכ״ם/, txt);
  assert.equal(await p.inputValue('#loc-input'), '');
  assert.ok(!calls.some(u => /api\.open-meteo\.com\/v1\/forecast/.test(u) && /models=/.test(u)), 'no forecast models fetched');
  assert.ok(calls.some(u => /wind_speed_700hPa/.test(u)), 'one wind request for the radar point');
  await shot(p, 'radar-standalone');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('radar: the map locate button sets the radar point', async () => {
  const { p, ctx, errors } = await page({ geo: { latitude: NEUTRAL.lat, longitude: NEUTRAL.lon } });
  await p.click('[aria-controls="tab-radar"]');
  await p.click('#tab-radar .rv-locate-btn');
  await p.waitForFunction(() => /נע לכיוון|כמעט לא זז|אין מספיק/.test(document.querySelector('#tab-radar .rv-summary').textContent), null, { timeout: 30000 });
  assert.match(await p.textContent('#tab-radar .rv-summary'), /נע לכיוון מזרח/);
  assert.equal(await p.isVisible('#tab-radar .rv-home-btn'), true);
  assert.equal(await p.inputValue('#loc-input'), '', 'forecast untouched');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('forecast uses the radar now: rain on its way vs no rain (light model rain counts as fog)', async () => {
  for (const radarDry of [false, true]) {
    const { p, ctx, errors } = await page({ radarDry });
    await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
    await p.click('#loc-form button[type="submit"]');
    await done(p);
    await p.waitForFunction(() => document.querySelector('#tab-summary .radar-note'), null, { timeout: 30000 });
    const note = await p.textContent('#tab-summary .radar-note');
    if (radarDry) assert.match(note, /אין גשם בדרך כרגע/, note);
    else assert.match(note, /גשם בדרך|יש גשם מעל הנקודה/, note);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('last search is kept on this device: reload shows it at once without new forecast requests', async () => {
  const { p, ctx, errors, calls } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  await p.waitForFunction(() => /ייחוס: ERA5/.test(document.querySelector('#models-verify').textContent), null, { timeout: 60000 });
  const forecastCalls = () => calls.filter(u => /open-meteo/.test(u) && !/wind_speed_700hPa/.test(u)).length;
  const before = forecastCalls();
  await p.reload();
  await p.waitForFunction(() => /נתונים שמורים/.test(document.querySelector('#status').textContent), null, { timeout: 10000 });
  assert.equal(await p.inputValue('#loc-input'), `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  assert.match(await p.textContent('#tab-summary'), /הסכמה/, 'forecast shown from storage');
  assert.match(await p.textContent('#models-verify'), /ייחוס: ERA5/, 'accuracy check kept too');
  await p.waitForTimeout(500);
  assert.equal(forecastCalls() - before, 0, 'no new forecast requests while the data is fresh');
  // no connection: a refresh keeps the saved forecast on screen
  await ctx.setOffline(true);
  await p.click('#refresh');
  await p.waitForFunction(() => /מציג נתונים מ-/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
  assert.match(await p.textContent('#tab-summary'), /הסכמה/, 'saved forecast still shown offline');
  await ctx.setOffline(false);
  assert.ok(!p.url().includes('32.08'), 'nothing in the URL');
  // turning it off wipes it
  await p.click('#tab-settings-btn');
  await p.click('details.fold:has(#keep-last) > summary');
  await p.uncheck('#keep-last');
  assert.equal(await p.evaluate(() => localStorage.getItem('lastForecast')), null);
  await p.reload();
  assert.equal(await p.inputValue('#loc-input'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('offline: after one visit the site opens with no connection and shows the last forecast', async () => {
  const { p, ctx, errors } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.reload(); // second load goes through the service worker and fills its cache
  await p.waitForFunction(() => /נתונים שמורים|עודכן/.test(document.querySelector('#status').textContent));
  await ctx.setOffline(true);
  await p.reload();
  await p.waitForFunction(() => /נתונים שמורים/.test(document.querySelector('#status').textContent), null, { timeout: 10000 });
  assert.match(await p.textContent('#tab-summary'), /הסכמה/, 'forecast shown with no connection');
  await p.click('#refresh');
  assert.match(await p.textContent('#status'), /אין חיבור · מציג נתונים מ-/);
  await ctx.setOffline(false);
  assert.deepEqual(errors.filter(e => !/net::ERR_INTERNET_DISCONNECTED/.test(e)), []);
  await ctx.close();
});

test('changing the number of days fetches it at once, offers the longer ranges and is remembered', async () => {
  const { p, ctx, errors, calls } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  await p.click('#tab-settings-btn');
  await p.click('details.fold:has(#fdays) > summary');
  await p.fill('#fdays', '15');
  await p.press('#fdays', 'Tab');
  await p.waitForFunction(() => document.querySelector('#tab-summary [data-win="168"]'), null, { timeout: 30000 });
  assert.ok(calls.some(u => /\/v1\/ensemble/.test(u) && /forecast_days=15/.test(u)) && calls.some(u => /\/v1\/forecast/.test(u) && /forecast_days=15/.test(u)), '15 days requested');
  await p.click('[aria-controls="tab-summary"]');
  await p.click('#tab-summary [data-win="all"]');
  assert.ok(await p.locator('#tab-summary .table-wrap tbody tr').count() > 14 * 24 - 1, 'full range is 15 days');
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
  const wins = await p.$$eval('#tab-summary .facts .fog-win', els => els.map(e => e.textContent.replace(/·.*/, '')));
  assert.equal(new Set(wins).size, wins.length, 'every fog window is distinguishable (date added from a week ahead)');
  await shot(p, 'range15');
  await p.waitForTimeout(500);
  const size = await p.evaluate(() => { const s = JSON.parse(localStorage.getItem('lastForecast')); return [localStorage.getItem('lastForecast').length, s.forecastDays, s.en.length]; });
  assert.equal(size[1], 15);
  assert.ok(size[2] > 0, 'ensembles stored too');
  await p.reload();
  assert.equal(await p.inputValue('#fdays'), '15', 'remembered');
  assert.ok(await p.locator('#tab-summary [data-win="168"]').count(), 'long range offered from storage');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('daily quota used up: reported at once instead of waiting for hours, old data stays', async () => {
  const { p, ctx, errors } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await done(p);
  await ctx.route(/open-meteo\.com/, r => r.fulfill({ status: 429, contentType: 'application/json',
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After', 'Retry-After': '57600' }, body: '{"error":true,"reason":"Daily API request limit exceeded."}' }));
  await p.click('#tab-settings-btn');
  await p.click('details.fold:has(#fdays) > summary');
  await p.fill('#fdays', '15');
  await p.press('#fdays', 'Tab');
  await p.waitForFunction(() => /נגמרה מכסת הבקשות/.test(document.querySelector('#status').textContent), null, { timeout: 10000 });
  assert.match(await p.textContent('#tab-summary'), /הסכמה/, 'previous forecast still shown');
  assert.deepEqual(errors, []);
  await ctx.close();
});
