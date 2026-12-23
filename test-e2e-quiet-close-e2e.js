'use strict';
/* tests/e2e-quiet-close.js (closeDropsRoutes): a route handler still
 * reading a passed-on answer when its context closes must not crash the
 * suite.
 *
 * The gateway node page suites pass some requests on to the real server and
 * read the answer (route.fetch, then response.text). A step that closed its
 * context while such a read was pending stopped the whole suite with
 * "Response has been disposed" and no pass/fail line. This suite makes that
 * moment happen on purpose, against its own small HTTP server (BASE_URL is
 * not used):
 *   1. a plain close: the read throws, and the error is unhandled. This
 *      proves the race is reproduced; without it check 2 proves nothing.
 *   2. a context from closeDropsRoutes: the same moment, nothing unhandled.
 *   3. an error in a handler while the context is open still surfaces.
 *
 * Usage: node test-e2e-quiet-close-e2e.js (CHROMIUM_PATH optional)
 */
const http = require('http');
const { chromium } = require('playwright');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.message)); }
}
function assert(c, m) { if (!c) throw new Error(m); }

// Unhandled rejections, as the suite's process would see them.
const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(String(e && e.message || e)); });
const settle = () => new Promise((r) => setTimeout(r, 300));

(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'application/json' });
    res.end(req.url === '/' ? '<!doctype html><title>quiet close</title>' : '{"ok":true}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const BASE = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== Route handlers and a context that closes (tests/e2e-quiet-close.js) ===\n');

  // A context with a pass-on route on /api/: the handler fetches the real
  // answer, says so, and reads it only once the test lets it, after the
  // close has begun: the moment the gateway suites hit by chance.
  async function racedClose(quiet) {
    const ctx = await browser.newContext();
    if (quiet) closeDropsRoutes(ctx);
    let fetched, goOn;
    const isFetched = new Promise((r) => { fetched = r; });
    const mayRead = new Promise((r) => { goOn = r; });
    await ctx.route((u) => u.pathname.startsWith('/api/'), async (r) => {
      const real = await r.fetch();
      fetched();
      await mayRead;
      const text = await real.text();
      await r.fulfill({ response: real, body: text });
    });
    const page = await ctx.newPage();
    await page.goto(BASE + '/');
    page.evaluate(() => fetch('/api/x').catch(() => null)).catch(() => null);
    await isFetched;
    const closing = ctx.close();
    goOn();
    await closing;
    await settle();
  }

  await test('a plain close while a handler reads a passed-on answer: the read throws, unhandled (the race reproduced)', async () => {
    unhandled.length = 0;
    await racedClose(false);
    assert(unhandled.length >= 1, 'no unhandled error: the race was not reproduced');
    assert(unhandled.some((m) => /disposed|closed/i.test(m)), 'an unexpected error: ' + unhandled.join(' | '));
  });

  await test('the same moment with closeDropsRoutes: nothing unhandled', async () => {
    unhandled.length = 0;
    await racedClose(true);
    assert(unhandled.length === 0, 'unhandled: ' + unhandled.join(' | '));
  });

  await test('a handler that throws while the context is open still surfaces', async () => {
    unhandled.length = 0;
    const ctx = closeDropsRoutes(await browser.newContext());
    await ctx.route((u) => u.pathname === '/api/boom', async () => { throw new Error('handler bug'); });
    const page = await ctx.newPage();
    await page.goto(BASE + '/');
    page.evaluate(() => fetch('/api/boom').catch(() => null)).catch(() => null);
    for (let i = 0; i < 30 && !unhandled.length; i++) await new Promise((r) => setTimeout(r, 100));
    await ctx.close();
    assert(unhandled.some((m) => /handler bug/.test(m)), 'the handler error was swallowed: ' + JSON.stringify(unhandled));
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
