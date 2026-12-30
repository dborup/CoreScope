'use strict';
/* #1726: request statistics off leave no trace. The release walk found the
 * Analytics › Requests tab on a server with repeaterRequestStats.enabled
 * false (it said "Request statistics are switched off on this server"), and
 * a 404 for /api/nodes/{pk}/requests with a console error on every
 * repeater's page.
 *
 * Two servers of its own on migrated copies of the fixture: one with
 * repeaterRequestStats.enabled false, one without the key (on, the
 * default). Cold starts with real input at 1280x800 (mouse) and 375x560
 * (touch):
 *   - off: the client config says requestStats false; Analytics opened from
 *     the nav has no Requests tab; a repeater's page has no Requests
 *     section; neither page asks a /requests endpoint and neither logs an
 *     error; the tab strip has no sideways scroll at 375 px.
 *   - on: the Requests tab is shown, and a tap opens it.
 *   - #1977 (PR#1990 review F4): off, the relay-airtime-share answer lists
 *     no first byte that asks or is asked, and the Airtime tab's Who part
 *     says why and draws no table, without a /requests request; on, the
 *     answer lists them.
 *
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1726-request-stats-off-e2e.js
 *
 * E2E_PORT_BASE (default 17910) is the first port tried; E2E_FIXTURE_DB is
 * the fixture to copy.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '17910';
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');
const { openFromNav } = require('./tests/e2e-nav');

const ROOT = __dirname;
const DESKTOP = { name: '1280x800', viewport: { width: 1280, height: 800 } };
const PHONE = { name: '375x560', viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true };

async function startServer(serverBin, dir, cfg) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(Object.assign({ mqtt: { brokers: [] } }, cfg)));
  const port = await freePort();
  // freePort binds 127.0.0.1 only, which succeeds next to a server already
  // listening on the wildcard (macOS): the next server starts above this one.
  process.env.E2E_PORT_BASE = String(port + 1);
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') }) });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/healthz', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// open starts a cold context on Home and records every /requests request
// and every console error.
async function open(browser, base, size) {
  const ctx = await browser.newContext({ viewport: size.viewport, isMobile: !!size.isMobile, hasTouch: !!size.hasTouch });
  const page = await ctx.newPage();
  const asked = [], errors = [];
  page.on('request', r => { const p = new URL(r.url()).pathname; if (/\/requests$/.test(p)) asked.push(p); });
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e.message)));
  await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.MeshConfigReady && document.querySelector('.bottom-nav, #navMoreBtn'), null, { timeout: 15000 });
  await page.evaluate(() => window.MeshConfigReady);
  return { ctx, page, asked, errors };
}

async function openAnalytics(page, size) {
  if (size.hasTouch) {
    await page.locator('.bottom-nav-tab[data-route="more"]').tap();
    await page.locator('.bottom-nav-sheet-item[data-route="analytics"]').tap();
  } else await openFromNav(page, 'analytics');
  await page.waitForSelector('.tab-btn[data-tab="overview"]', { timeout: 15000 });
  // The Overview tab has loaded: every tab button has had its chance.
  await page.waitForFunction(() => !document.querySelector('#analyticsContent .spinner'), null, { timeout: 15000 }).catch(() => {});
  await delay(500);
}

async function repeaterKey(base) {
  const body = await (await fetch(base + '/api/nodes?role=repeater&limit=1')).json();
  const n = (body.nodes || body)[0];
  assert(n && n.public_key, 'the fixture has a repeater');
  return n.public_key;
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1726-'));
  const off = await startServer(serverBin, path.join(dir, 'off'), { repeaterRequestStats: { enabled: false } });
  const on = await startServer(serverBin, path.join(dir, 'on'), {});
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1726 request statistics off E2E on ' + off.base + ' (off) and ' + on.base + ' (on)');
  try {
    await step('API: requestStats false when off, true by default', async () => {
      assert.equal((await (await fetch(off.base + '/api/config/client')).json()).requestStats, false);
      assert.equal((await (await fetch(on.base + '/api/config/client')).json()).requestStats, true);
    });
    const pk = await repeaterKey(off.base);

    await step('#1977 off: the share answer and the Airtime tab list no prefix', async () => {
      const share = path => fetch(path + '/api/analytics/relay-airtime-share').then(r => r.json());
      const [a, b] = await Promise.all([share(off.base), share(on.base)]);
      assert.deepEqual([a.groups.fetch.senders, a.groups.fetch.receivers], [[], []], 'off: no byte in the answer');
      assert(b.groups.fetch.senders.length > 0 && b.groups.fetch.senders.every(r => r.requests > 0), 'on: the bytes with requests: ' + JSON.stringify(b.groups.fetch.senders));
      const { ctx, page, asked, errors } = await open(browser, off.base, PHONE);
      try {
        await page.goto(off.base + '/#/analytics?tab=airtime', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-part="who"] .air-an-who-off', { timeout: 15000 });
        const who = await page.evaluate(() => {
          const sec = document.querySelector('[data-part="who"]');
          return { text: sec.querySelector('.air-an-who-off').textContent, rows: sec.querySelectorAll('tr').length, links: sec.querySelectorAll('a').length };
        });
        assert.equal(who.text, 'Request statistics are switched off on this server, so this part lists no prefixes, as there is no Requests tab: a prefix is the first byte of a node\'s key.');
        assert.equal(who.rows, 0, 'no table');
        assert.equal(who.links, 0, 'no link to a Requests tab');
        assert.deepEqual(asked, [], 'no /requests request');
        assert.deepEqual(errors, [], 'no console error');
      } finally { await ctx.close(); }
    });

    for (const size of [DESKTOP, PHONE]) {
      await step(size.name + ' off: no Requests tab, no Requests section, no /requests request, no console error', async () => {
        const { ctx, page, asked, errors } = await open(browser, off.base, size);
        try {
          await openAnalytics(page, size);
          const tab = await page.evaluate(() => {
            const b = document.querySelector('.tab-btn[data-tab="requests"]');
            return { exists: !!b, hidden: !!b && (b.hidden || b.getClientRects().length === 0), pageWide: document.documentElement.scrollWidth };
          });
          assert.equal(tab.hidden, true, 'the Requests tab is hidden: ' + JSON.stringify(tab));
          assert(tab.pageWide <= size.viewport.width, 'no sideways scroll: ' + tab.pageWide);
          await page.goto(off.base + '/#/nodes/' + pk, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#node-packets', { timeout: 15000 });
          await delay(1500);
          assert.equal(await page.locator('#node-requests').count(), 0, 'no Requests section on the node page');
          assert.deepEqual(asked, [], 'no /requests request');
          assert.deepEqual(errors, [], 'no console error');
        } finally { await ctx.close(); }
      });

      await step(size.name + ' on: the Requests tab is shown and opens', async () => {
        const { ctx, page } = await open(browser, on.base, size);
        try {
          await openAnalytics(page, size);
          const btn = page.locator('.tab-btn[data-tab="requests"]');
          assert(await btn.isVisible(), 'the Requests tab is shown');
          if (size.hasTouch) await btn.tap(); else await btn.click();
          await page.waitForFunction(() => /tab=requests/.test(location.hash), null, { timeout: 10000 });
        } finally { await ctx.close(); }
      });
    }
  } finally {
    await browser.close();
    await stop(off.child);
    await stop(on.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
