// Every info page at 320/375/390/768/1280 px: no JS error, failed or external request, local
// fonts loaded, nothing clipped or overflowing, the nav visible; the observer copy buttons work.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { pages, sampleApi, start } = require('./site-server.cjs');
const expected = 'set wifi.ssid NAVN_PÅ_WIFI\nset wifi.pwd KODE_TIL_WIFI\nset mqtt.iata DIT_IATA\nset mqtt1.preset custom\nset mqtt1.server wss://mqtt.meshview.dk:443/mqtt\nset mqtt1.audience mqtt.meshview.dk\nset mqtt1.topic meshcore/{iata}/{device}/{type}\nset mqtt.owner DIT_PUB_KEY\nreboot';
let site;
let browser;
const timeout = setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 120000);
(async () => {
  site = await start({ api: sampleApi });
  const origin = site.origin;
  browser = await chromium.launch({ headless: true });
  const out = process.env.SCREENSHOT_DIR;
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const width of [320, 375, 390, 768, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    const errors = [], external = [], failures = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => { if (r.status() >= 400) failures.push(r.url()); });
    await page.route('**/*', route => { if (!route.request().url().startsWith(origin)) { external.push(route.request().url()); return route.abort(); } return route.continue(); });
    for (const route of Object.keys(pages)) {
      await page.goto(origin + route + '/');
      await page.evaluate(() => document.fonts.ready);
      assert.deepEqual(errors, [], `${route} JS errors`);
      assert.deepEqual(failures, [], `${route} failed requests`);
      assert.deepEqual(external, [], `${route} external requests`);
      assert(await page.evaluate(() => document.fonts.check('16px Syne') && document.fonts.check('16px "Share Tech Mono"')));
      const overflow = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => {
        if (el.closest('pre, svg, .table-wrap')) return false;
        const r = el.getBoundingClientRect();
        return r.width && (r.right > innerWidth + 1 || r.left < -1);
      }).map(el => el.tagName + '.' + el.className));
      assert.deepEqual(overflow, [], `${route} width ${width}: clipped/overflowing content`);
      assert(await page.locator('.nav-links').isVisible(), 'mobile navigation visible');
      if (route === '/observer') {
        assert.equal(await page.locator('.copy-commands').count(), 2);
        assert.equal(await page.locator('pre code').first().textContent(), expected);
        for (let n = 0; n < 2; n++) {
          const b = page.locator('.copy-commands').nth(n);
          assert((await b.boundingBox()).height >= 44);
          await b.focus(); await page.keyboard.press(n ? 'Space' : 'Enter');
          await page.waitForFunction(n => document.querySelectorAll('.copy-commands')[n].textContent === 'Kopieret!', n);
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator('pre code').nth(n).textContent());
        }
      }
      if (out && width === 375) await page.screenshot({ path: path.join(out, route.slice(1) + '.png'), fullPage: true });
      console.log(`PASS ${route} ${width}px`);
    }
    await context.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (site) await site.close();
  clearTimeout(timeout);
});
