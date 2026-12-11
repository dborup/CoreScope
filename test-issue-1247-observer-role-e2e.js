/**
 * #1247 M1 — the observer's role on its detail page, on its own Go server
 * through the #1055 harness (tests/e2e-1055-live.js): a migrated copy of the
 * fixture seeded with test-fixtures/seed-1247-observer-role.sql (a device
 * that reports "exitnode", one labelled by the default firmware rule, one
 * on rule firmware that withdrew its role, and a plain observer).
 *
 *   1. API: role / role_source on the list and the detail; the device wins
 *      over the rule also when it cleared the role; the fixture's own
 *      observers are null/null with both keys present.
 *   2. 1280x800 and 375x560 touch, light and dark: the Type card ("Exit
 *      node" plus "reported by the device" / "by firmware rule") right after
 *      the Relay card, which stays; no Type card for the withdrawn and the
 *      plain observer; the source line in --text-muted; on the phone the
 *      card is inside the screen and the page has no sideways scroll.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1247-observer-role-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const DEVICE = '1247e10000000000000000000000000000000000000000000000000000000001';
const RULE = '1247e20000000000000000000000000000000000000000000000000000000002';
const WITHDRAWN = '1247e30000000000000000000000000000000000000000000000000000000003';
const PLAIN = '1247e40000000000000000000000000000000000000000000000000000000004';
const SEED = 'test-fixtures/seed-1247-observer-role.sql';
const WANT = {
  [DEVICE]: { role: 'exitnode', role_source: 'device', source: 'reported by the device' },
  [RULE]: { role: 'exitnode', role_source: 'rule', source: 'by firmware rule' },
  [WITHDRAWN]: { role: null, role_source: 'device' },
  [PLAIN]: { role: null, role_source: null },
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function detail(page, base, theme, phoneView) {
  const colours = [];
  for (const id of [DEVICE, RULE, WITHDRAWN, PLAIN]) {
    const want = WANT[id];
    await page.goto(base + '/#/observers/' + id);
    // The Relay card is the last thing the page renders that every observer has.
    await page.waitForFunction(() => [...document.querySelectorAll('.obs-info-grid .stat-label')].some(l => l.textContent === 'Relay'), null, { timeout: 20000 });
    const c = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.obs-info-grid > .stat-card')];
      const labels = cards.map(k => k.querySelector('.stat-label').textContent);
      const type = document.querySelector('.obs-info-grid [data-obs-card="type"]');
      const src = type && type.querySelector('.obs-role-source');
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-muted)';
      document.body.appendChild(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      const r = type && type.getBoundingClientRect();
      return {
        labels,
        n: document.querySelectorAll('[data-obs-card="type"]').length,
        role: type && type.querySelector('.stat-value').getAttribute('data-observer-role'),
        text: type && type.querySelector('.stat-value').innerText.trim(),
        source: src && src.textContent,
        srcColour: src && getComputedStyle(src).color,
        muted,
        inside: !r || (r.left >= 0 && r.right <= innerWidth + 0.5),
        sideways: document.documentElement.scrollWidth > innerWidth + 1,
        relay: (cards.find(k => k.querySelector('.stat-label').textContent === 'Relay') || {}).innerText,
      };
    });
    const iRelay = c.labels.indexOf('Relay');
    assert.ok(iRelay >= 0, id + ': the Relay card stays: ' + c.labels);
    assert.match(c.relay, /listener|repeater|—/, id + ': Relay value');
    if (want.role) {
      assert.equal(c.n, 1, id + ': one Type card');
      assert.equal(c.labels[iRelay + 1], 'Type', id + ': Type right after Relay: ' + c.labels);
      assert.equal(c.labels[iRelay + 2], 'Region', id + ': Region after Type: ' + c.labels);
      assert.equal(c.role, 'exitnode');
      assert.ok(c.text.startsWith('Exit node'), c.text);
      assert.equal(c.source, want.source, id);
      assert.equal(c.srcColour, c.muted, id + ': the source line uses --text-muted');
      assert.match(c.relay, /listener/, id + ': repeat:off still shows on Relay beside Type');
      colours.push(c.srcColour);
      assert.ok(c.inside, id + ': the Type card leaves the screen');
      if (SHOTS) {
        await page.evaluate(() => document.querySelector('[data-obs-card="type"]').scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(SHOTS, '1247-' + theme + (phoneView ? '-375-' : '-1280-') + id.slice(0, 6) + '.png') });
      }
    } else {
      assert.equal(c.n, 0, id + ': no Type card without a role');
      assert.equal(c.labels[iRelay + 1], 'Region', id + ': Relay then Region: ' + c.labels);
    }
    assert.ok(!c.sideways, id + ': sideways scroll');
  }
  assert.deepEqual(page._errors, []);
  return colours[0];
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1247-'));
  console.log('\n=== #1247 observer role (Exit node) E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    await step('API: role and role_source on the list and the detail; the device wins over the rule', async () => {
      const list = (await (await fetch(srv.base + '/api/observers')).json()).observers;
      const by = new Map(list.map(o => [o.id, o]));
      for (const [id, want] of Object.entries(WANT)) {
        const o = by.get(id);
        assert.ok(o, id + ' listed');
        assert.equal(o.role, want.role, 'list ' + id);
        assert.equal(o.role_source, want.role_source, 'list ' + id);
        const d = await (await fetch(srv.base + '/api/observers/' + id)).json();
        assert.equal(d.role, want.role, 'detail ' + id);
        assert.equal(d.role_source, want.role_source, 'detail ' + id);
      }
      for (const o of list.filter(o => !WANT[o.id])) {
        assert.ok('role' in o && 'role_source' in o, o.id + ': both keys always sent');
        assert.equal(o.role, null, o.id);
      }
    });
    const colours = {};
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        await step(size + theme + ': the Type card after Relay, its source line, none without a role', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
          try { colours[theme] = await detail(page, srv.base, theme, phoneView); }
          finally { await page.context().close(); }
        });
      }
    }
    await step('the source colour follows the theme (light differs from dark)', async () => {
      assert.ok(colours.light && colours.dark && colours.light !== colours.dark, JSON.stringify(colours));
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
