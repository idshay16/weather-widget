// Phone-size browser test against mocked APIs. Run: node --test tests/e2e.test.mjs
// Set SHOTS=dir to save screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // pre-installed globally or via npm
import { respond, rainviewer, osmTile, NEUTRAL } from './mock.mjs';

const root = new URL('..', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
let server, base, browser, osmCalls = 0;
const calls = [];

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

async function page() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'he-IL', isMobile: true, hasTouch: true });
  await ctx.route(/open-meteo\.com|api\.ims\.gov\.il/, async route => {
    const req = route.request();
    calls.push(req.url());
    const r = respond(req.url(), { headers: req.headers() });
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(r.body) });
  });
  await ctx.route(/rainviewer\.com/, async route => {
    const r = rainviewer(route.request().url(), { lat: NEUTRAL.lat, lon: NEUTRAL.lon, kmh: 40 });
    await route.fulfill({ status: r.status, contentType: r.type, headers: { 'Access-Control-Allow-Origin': '*' }, body: r.body });
  });
  await ctx.route(/tile\.openstreetmap\.org/, async route => { osmCalls++; await route.fulfill({ status: 200, contentType: 'image/png', body: osmTile() }); });
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  // 400s from the ID-fallback mock are expected and logged by the browser as resource errors
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await p.goto(base);
  return { p, ctx, errors };
}
const shot = async (p, name) => { if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, name + '.png'), fullPage: true }); };

test('load, location, keys, refresh, fog, verification', async () => {
  const { p, ctx, errors } = await page();
  assert.match(await p.textContent('#tab-summary'), /הזן קואורדינטות/);
  assert.equal(await p.getAttribute('meta[name="robots"]', 'content'), 'noindex, nofollow');

  // invalid then valid location
  await p.fill('#loc-input', '95, 10');
  await p.click('#loc-form button[type="submit"]');
  assert.match(await p.textContent('#loc-msg'), /רוחב/);
  await p.fill('#loc-input', `https://www.google.com/maps/@${NEUTRAL.lat},${NEUTRAL.lon},14z`);
  await p.click('#loc-form button[type="submit"]');
  assert.match(await p.textContent('#loc-msg'), /32\.0853/);
  assert.ok(!p.url().includes('32.08'), 'coordinates must not enter the page URL');

  // keys (memory only by default); the IMS field is hidden while IMS_ENABLED is false
  await p.click('#tab-settings-btn');
  assert.equal(await p.isVisible('#key-ims'), false);
  await p.fill('#key-om', 'FAKE-KEY-123');
  await p.dispatchEvent('#key-om', 'change');
  assert.equal(await p.evaluate(() => localStorage.getItem('keys')), null);
  await p.fill('#key-om', '');
  await p.dispatchEvent('#key-om', 'change');

  await p.click('#refresh');
  await p.waitForFunction(() => !document.querySelector('#done-msg').hidden, null, { timeout: 30000 });
  const done = await p.textContent('#done-msg');
  assert.match(done, /עודכן/);
  const log = await p.textContent('#fetch-log');
  assert.match(log, /מזהה לא תקין, מנסה את הבא/, 'ensemble ID fallback logged');
  assert.match(log, /אין כיסוי לנקודה/, 'no-coverage model logged');
  assert.match(log, /cloud_cover_mid/, 'dropped variable shown, not hidden');
  assert.ok(!log.includes('FAKE-KEY'), 'no key in log');
  await shot(p, 'settings');

  await p.click('#tab-summary-btn');
  const sum = await p.textContent('#tab-summary');
  assert.match(sum, /הסכמה/);
  assert.match(sum, /גשם ב-24 שעות/);
  assert.ok(await p.locator("#tab-summary svg.cf-svg").count() >= 4, "summary charts drawn");
  await shot(p, 'summary');

  await p.click('[aria-controls="tab-fog"]');
  await p.click('#tab-fog [data-win="168"]');
  const fog = await p.textContent('#tab-fog');
  assert.match(fog, /שעות מסומנות/);
  assert.ok(/רוח חלשה|קוד 45\/48|טל קרוב/.test(fog), 'fog hours flagged');
  await shot(p, 'fog');

  await p.click('[aria-controls="tab-ensemble"]');
  assert.match(await p.textContent('#tab-ensemble'), /חברים/);
  await shot(p, 'ensemble');

  await p.click('[aria-controls="tab-verify"]');
  await p.click('#verify-run');
  await p.waitForFunction(() => /ייחוס: ERA5/.test(document.querySelector('#tab-verify').textContent), null, { timeout: 60000 });
  const ver = await p.textContent('#tab-verify');
  assert.ok(!calls.some(u => u.includes('api.ims.gov.il')), 'IMS is not called');
  assert.match(ver, /MAE יום 1/);
  await p.check('#use-weights');
  await shot(p, 'verify');

  // no horizontal page scroll at phone width
  const sw = await p.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(sw <= 390, 'page scroll width ' + sw);
  assert.deepEqual(errors, []);

  // changing location clears data
  await p.fill('#loc-input', '-33.8688, 151.2093');
  await p.click('#loc-form button[type="submit"]');
  await p.click('#tab-summary-btn');
  assert.match(await p.textContent('#tab-summary'), /אין עדיין נתונים/);
  await ctx.close();
});

test('import CSV by paste', async () => {
  const { p, ctx, errors } = await page();
  await p.click('#tab-settings-btn');
  const csv = await readFile(join(root, 'fixtures/forecast_multi.csv'), 'utf8');
  await p.fill('#import-text', csv);
  await p.click('#import-go');
  assert.match(await p.textContent('#import-msg'), /נטען: icon_seamless/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('radar: map overlay, moving rain detected, pan and zoom', async () => {
  const { p, ctx, errors } = await page();
  await p.fill('#loc-input', `${NEUTRAL.lat}, ${NEUTRAL.lon}`);
  await p.click('#loc-form button[type="submit"]');
  await p.click('[aria-controls="tab-radar"]');
  await p.waitForFunction(() => /נע לכיוון|כמעט לא זז|אין מספיק/.test(document.querySelector('#tab-radar .rv-summary').textContent), null, { timeout: 30000 });
  const txt = await p.textContent('#tab-radar .rv-summary');
  assert.match(txt, /נע לכיוון מזרח/, txt);
  const kmh = +txt.match(/בערך\s*(\d+)/)[1];
  assert.ok(kmh >= 30 && kmh <= 50, `speed ${kmh} (true 40)`);
  assert.ok(osmCalls > 0, 'basemap tiles requested');
  assert.match(await p.textContent('#tab-radar .rv-attr'), /OpenStreetMap/);
  await shot(p, 'radar-map');
  // zoom buttons and drag keep working, home recenters
  const box = await p.locator('#tab-radar canvas').boundingBox();
  await p.click('#tab-radar [data-act="in"]');
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.down(); await p.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 5 }); await p.mouse.up();
  const R1 = await p.evaluate(async () => { const { radarState } = await import('/js/radar.js'); const R = radarState(); return { zf: R.zf, c: R.center, loc: R.loc }; });
  assert.equal(R1.zf, 8);
  assert.ok(R1.c.lon < R1.loc.lon, 'dragging right moves the view west');
  await p.click('#tab-radar [data-act="home"]');
  const R2 = await p.evaluate(async () => { const { radarState } = await import('/js/radar.js'); const R = radarState(); return { zf: R.zf, c: R.center, loc: R.loc }; });
  assert.equal(R2.zf, 7); assert.ok(Math.abs(R2.c.lon - R2.loc.lon) < 1e-9);
  await shot(p, 'radar-map-zoomed');
  assert.deepEqual(errors, []);
  await ctx.close();
});
