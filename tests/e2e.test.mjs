// Phone-size browser test against mocked APIs. Run: node --test tests/e2e.test.mjs
// Set SHOTS=dir to save screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // pre-installed globally or via npm
import { respond, NEUTRAL } from './mock.mjs';

const root = new URL('..', import.meta.url).pathname;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
let server, base, browser;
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

  // keys (memory only by default)
  await p.click('#tab-settings-btn');
  await p.fill('#key-ims', 'FAKE-TOKEN-123');
  await p.dispatchEvent('#key-ims', 'change');
  await p.click('[data-test="ims"]');
  await p.waitForFunction(() => /תקין/.test(document.querySelector('#test-ims').textContent));
  assert.equal(await p.evaluate(() => localStorage.getItem('keys')), null);

  await p.click('#refresh');
  await p.waitForFunction(() => !document.querySelector('#done-msg').hidden, null, { timeout: 30000 });
  const done = await p.textContent('#done-msg');
  assert.match(done, /עודכן/);
  const log = await p.textContent('#fetch-log');
  assert.match(log, /מזהה לא תקין, מנסה את הבא/, 'ensemble ID fallback logged');
  assert.match(log, /אין כיסוי לנקודה/, 'no-coverage model logged');
  assert.match(log, /cloud_cover_mid/, 'dropped variable shown, not hidden');
  assert.ok(!log.includes('FAKE-TOKEN'), 'no key in log');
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
  await p.waitForFunction(() => /ייחוס: IMS/.test(document.querySelector('#tab-verify').textContent), null, { timeout: 60000 });
  const ver = await p.textContent('#tab-verify');
  assert.match(ver, /TEL AVIV COAST/);
  assert.match(ver, /MAE יום 1/);
  await p.check('#use-weights');
  await shot(p, 'verify');

  // the IMS header was sent as documented
  assert.ok(calls.some(u => u.includes('api.ims.gov.il')));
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
