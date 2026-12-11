/**
 * #1183 M4 — the observer score's operator values, read-only in the
 * customizer, and the cold-start race on #/observers (plan §4.4). On its
 * own Go server through the #1055 harness (tests/e2e-1055-live.js): a
 * migrated copy of the fixture seeded with
 * test-fixtures/seed-1183-observer-score.sql, and a config.json whose
 * observerScore and observer thresholds differ from the built-ins.
 * /api/observers/clock-skew is stubbed with page.route (the fixture cannot
 * calibrate clocks), as in the M2 suite.
 *
 * Operator block: Reporting 40, Position 10, Packets 20, Clock 20,
 * Neighbour reports 10; packets lag after 90 min, neighbour reports stop
 * after 36 h, Offline capped at 10 %; Online up to 90 min, Stale up to
 * 48 h. Hand-calculated scores under it (the seed header has the built-in
 * ones):
 *   PERFECT 100 · STALE 70 (Stale −20, no position −10) · LAG 60 (packets
 *   lag 120 > 90 min −10, naive + 4000 s offset −20, neighbour reports 60
 *   > 36 h −10) · NEVER 60 (no position −10, never a packet −20, 400 s
 *   offset −10) · OFFLINE 10 (Offline −40, capped) · QUIET 100 (30 < 36 h).
 * Under the built-ins STALE is 65, NEVER 50 and OFFLINE 30.
 *
 *   1. The race: a cold #/observers with /api/config/client held until
 *      the list's own requests (/api/observers, its clock-skew and metrics
 *      summary) have answered, and the list has had 3 s to paint, still
 *      shows the operator's scores, not the built-ins (red before the fix:
 *      loadObservers did not wait for window.MeshConfigReady, and nothing
 *      rescored the list until the 30 s refresh). A fixed delay does not
 *      reproduce it: a cold page load takes longer than the delay.
 *   2. 1280x800 (mouse) and 375x560 (touch, real taps), light and dark,
 *      from a cold start: Customize › Display has the Observer score
 *      block; every value and unit equals /api/config/client; it holds no
 *      input, select, textarea, button or contenteditable; the guide link
 *      goes to the owner guide's #observer-score; the text uses the theme
 *      variables; no sideways scroll.
 *   3. The panel opened while /api/config/client is still held shows the
 *      built-in defaults, says so, and refills with the operator's values
 *      when the config lands, without being reopened.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1183-m4-score-readonly-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const PERFECT = '1183d10000000000000000000000000000000000000000000000000000000001';
const STALE = '1183d20000000000000000000000000000000000000000000000000000000002';
const LAG = '1183d30000000000000000000000000000000000000000000000000000000003';
const NEVER = '1183d40000000000000000000000000000000000000000000000000000000004';
const OFFLINE = '1183d50000000000000000000000000000000000000000000000000000000005';
const QUIET = '1183d60000000000000000000000000000000000000000000000000000000006';
const SEED = 'test-fixtures/seed-1183-observer-score.sql';
const SKEW = [
  { observerID: LAG, offsetSec: 4000, samples: 6 },
  { observerID: NEVER, offsetSec: 400, samples: 3 },
];
const OPERATOR = {
  observerScore: {
    weights: { reporting: 40, position: 10, packets: 20, clock: 20, neighbors: 10 },
    packetGapMinutes: 90, neighborsStaleHours: 36, offlineCap: 10,
  },
  healthThresholds: { observerOnlineMinutes: 90, observerStaleMinutes: 2880 },
};
const WANT = { [PERFECT]: 100, [STALE]: 70, [LAG]: 60, [NEVER]: 60, [OFFLINE]: 10, [QUIET]: 100 };
// What the block must read for OPERATOR: written out by hand, and checked
// against /api/config/client as well.
const WANT_TEXT = {
  'weights.reporting': '40 points', 'weights.position': '10 points', 'weights.packets': '20 points',
  'weights.clock': '20 points', 'weights.neighbors': '10 points',
  packetGapMinutes: '90 min', neighborsStaleHours: '36 h', offlineCap: '10 %',
  onlineMs: '90 min', staleMs: '48 h', clockWarningSec: '5 min', clockCriticalSec: '1 h',
};
const DEFAULT_TEXT = {
  'weights.reporting': '30 points', 'weights.position': '20 points', 'weights.packets': '20 points',
  'weights.clock': '20 points', 'weights.neighbors': '10 points',
  packetGapMinutes: '60 min', neighborsStaleHours: '48 h', offlineCap: '30 %',
};
const SECTION = '[data-cv2-observer-score-section]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

// A held /api/config/client: the real answer, sent on hold.release().
function holdConfig(context) {
  let release;
  const gate = new Promise(r => { release = r; });
  return context.route('**/api/config/client', async route => {
    const resp = await route.fetch();
    await gate;
    await route.fulfill({ response: resp });
  }).then(() => ({ release }));
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript((t) => {
    if (sessionStorage.getItem('e2e1183m4')) return;
    sessionStorage.setItem('e2e1183m4', '1');
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  await context.route('**/api/observers/clock-skew*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) }));
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.locator(SECTION).scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, '1183-m4-' + name + '.png') });
}

async function scores(page) {
  return page.$$eval('#obsTable tbody tr[data-observer-id]', trs => Object.fromEntries(trs.map(tr =>
    [tr.getAttribute('data-observer-id'), Number(tr.querySelector('[data-testid="obs-cell-score"]').getAttribute('data-value'))])));
}

async function openDisplay(page, phone) {
  if (phone) {
    await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
    await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible', timeout: 5000 });
    await tapWhenSettled(page, '[data-mpa-mirror="customizeToggle"]');
  } else {
    await page.click('#customizeToggle');
  }
  await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
  if (phone) await tapWhenSettled(page, '.cust-tab[data-tab="display"]', { minHeight: 24 });
  else await page.click('.cust-tab[data-tab="display"]');
  await page.waitForSelector('.cust-panel[data-panel="display"].active', { timeout: 4000 });
  await page.locator(SECTION).scrollIntoViewIfNeeded();
}

// The block as shown: each value by key, the note, the link and any
// control a viewer could edit.
async function readSection(page) {
  return page.$eval(SECTION, sec => {
    const vals = {};
    sec.querySelectorAll('[data-cv2-observer-score]').forEach(e => { vals[e.getAttribute('data-cv2-observer-score')] = e.textContent; });
    const link = sec.querySelector('a[data-cv2-observer-score-guide]');
    const r = sec.getBoundingClientRect();
    const probe = document.createElement('span');
    sec.appendChild(probe);
    const colourOf = v => { probe.style.color = 'var(' + v + ')'; return getComputedStyle(probe).color; };
    const out = {
      vals,
      title: (sec.querySelector('.cust-section-title') || {}).textContent,
      source: sec.querySelector('[data-cv2-observer-score-source]').textContent,
      editable: sec.querySelectorAll('input, select, textarea, button, [contenteditable]:not([contenteditable="false"])').length,
      link: link && { href: link.href, text: link.textContent, target: link.target, rel: link.rel, h: link.getBoundingClientRect().height, colour: getComputedStyle(link).color },
      visible: r.width > 0 && r.height > 0,
      box: { left: r.left, right: r.right },
      textColour: getComputedStyle(sec.querySelector('[data-cv2-observer-score="offlineCap"]')).color,
      wantText: colourOf('--text'),
      mutedColour: getComputedStyle(sec.querySelector('[data-cv2-observer-score-source]')).color,
      wantMuted: colourOf('--text-muted'),
      wantLink: colourOf('--link-color'),
      theme: document.documentElement.getAttribute('data-theme'),
      sideways: document.scrollingElement.scrollWidth - window.innerWidth,
    };
    probe.remove();
    return out;
  });
}

// The expected text of each key from a /api/config/client answer, by the
// units the block promises (points, min, h, %; ms and s as min or h).
function fromApi(cfg) {
  const dur = ms => (ms % 3600000 === 0 ? ms / 3600000 + ' h' : ms / 60000 + ' min');
  const s = cfg.observerScore, out = {};
  for (const k of Object.keys(s.weights)) out['weights.' + k] = s.weights[k] + ' points';
  out.packetGapMinutes = s.packetGapMinutes + ' min';
  out.neighborsStaleHours = s.neighborsStaleHours + ' h';
  out.offlineCap = s.offlineCap + ' %';
  out.onlineMs = dur(cfg.healthThresholds.observerOnlineMs);
  out.staleMs = dur(cfg.healthThresholds.observerStaleMs);
  return out;
}

async function sectionCase(browser, base, size, theme) {
  const page = await newPage(browser, theme, size.viewport, size.phone);
  await page.goto(base + '/#/observers');
  await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 20000 });
  await openDisplay(page, size.phone);
  const api = await page.evaluate(() => fetch('/api/config/client').then(r => r.json()));
  const s = await readSection(page);
  assert.equal(s.theme, theme);
  assert.ok(s.visible, 'the block is not visible');
  assert.equal(s.title, 'Observer score');
  assert.deepEqual(s.vals, WANT_TEXT, 'the block shows the operator values');
  const fromCfg = fromApi(api);
  for (const k of Object.keys(fromCfg)) assert.equal(s.vals[k], fromCfg[k], k + ' differs from /api/config/client');
  // #1243 N1: the server says the operator set them, and the line says so.
  assert.equal(api.observerScoreSet, true, '/api/config/client observerScoreSet');
  assert.match(s.source, /^Set by the operator in the server config/, 'says the values are the operator’s: ' + s.source);
  assert.equal(s.editable, 0, 'the block has a control a viewer could edit');
  assert.ok(s.link, 'no guide link');
  assert.match(s.link.href, /^https:\/\/.+\/docs\/user-guide\/owner-guide\.md#observer-score$/, 'guide link ' + s.link.href);
  assert.equal(s.link.target, '_blank');
  assert.match(s.link.rel, /noopener/);
  assert.ok(s.link.h >= 44, 'the guide link is ' + s.link.h + ' px high (the 44 px tap floor)');
  assert.equal(s.textColour, s.wantText, 'values use --text');
  assert.equal(s.mutedColour, s.wantMuted, 'the note uses --text-muted');
  assert.equal(s.link.colour, s.wantLink, 'the link uses --link-color');
  assert.ok(s.box.left >= 0 && s.box.right <= size.viewport.width + 1, 'the block leaves the screen ' + JSON.stringify(s.box));
  assert.ok(s.sideways <= 0, 'sideways scroll ' + s.sideways + ' px');
  await shot(page, size.name + '-' + theme);
  assert.deepEqual(page._errors, [], 'page errors');
  await page.context().close();
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-m4-'));
  const srv = await startServer(serverBin, dir, {}, SEED, OPERATOR);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1183 M4 observer score, read-only in the customizer, against ' + srv.base + ' ===\n');
  try {
    await step('the server sends the operator block (the test premise)', async () => {
      const cfg = await (await fetch(srv.base + '/api/config/client')).json();
      assert.deepEqual(cfg.observerScore, OPERATOR.observerScore);
      assert.equal(cfg.healthThresholds.observerOnlineMs, 90 * 60000);
      assert.equal(cfg.healthThresholds.observerStaleMs, 2880 * 60000);
    });

    await step('race: a cold #/observers whose /api/config/client lands after the list\u2019s requests shows the operator\u2019s scores', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      const hold = await holdConfig(page.context());
      const LIST = ['/api/observers', '/api/observers/clock-skew', '/api/observers/metrics/summary'];
      const answered = new Set();
      const listDone = new Promise(resolve => page.on('requestfinished', r => {
        const p = new URL(r.url()).pathname;
        if (LIST.includes(p)) answered.add(p);
        if (answered.size === LIST.length) resolve();
      }));
      await page.goto(srv.base + '/#/observers');
      await listDone;
      // Before the fix the list paints here, with the built-ins; after it,
      // it waits for the config, so this times out and the config goes.
      const paintedEarly = await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-score"]').length > 0, null, { timeout: 3000 })
        .then(() => true, () => false);
      assert.equal(await page.evaluate(() => window.OBSERVER_SCORE_CONFIG), undefined, 'the config was not held');
      hold.release();
      await page.waitForFunction(() => window.OBSERVER_SCORE_CONFIG != null, null, { timeout: 10000 });
      await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-score"]').length > 0, null, { timeout: 10000 });
      await delay(500); // any repaint the config would cause has had its chance
      const got = await scores(page);
      for (const id of Object.keys(WANT)) assert.equal(got[id], WANT[id], id.slice(0, 6) + ' scored ' + got[id] + ', want ' + WANT[id] + ' (painted before the config: ' + paintedEarly + '; all: ' + JSON.stringify(got) + ')');
      assert.deepEqual(page._errors, [], 'page errors');
      await page.context().close();
    });

    const sizes = [
      { name: '1280x800', viewport: { width: 1280, height: 800 }, phone: false },
      { name: '375x560', viewport: { width: 375, height: 560 }, phone: true },
    ];
    for (const size of sizes) {
      for (const theme of ['light', 'dark']) {
        await step(size.name + ' ' + theme + (size.phone ? ' touch' : '') + ': Customize › Display shows the operator values read-only', () => sectionCase(browser, srv.base, size, theme));
      }
    }

    await step('the panel opened before /api/config/client lands refills with the operator values', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      const hold = await holdConfig(page.context());
      await page.goto(srv.base + '/#/observers');
      await page.waitForSelector('#customizeToggle', { state: 'visible', timeout: 20000 });
      await openDisplay(page, false);
      const early = await readSection(page);
      assert.equal(early.editable, 0);
      for (const k of Object.keys(DEFAULT_TEXT)) assert.equal(early.vals[k], DEFAULT_TEXT[k], 'before the config: ' + k);
      assert.match(early.source, /built-in defaults/i, 'before the config: ' + early.source);
      hold.release();
      await page.waitForFunction(() => {
        const e = document.querySelector('[data-cv2-observer-score-section] [data-cv2-observer-score="offlineCap"]');
        return e && e.textContent === '10 %';
      }, null, { timeout: 10000 });
      const late = await readSection(page);
      assert.deepEqual(late.vals, WANT_TEXT, 'after the config');
      assert.match(late.source, /^Set by the operator in the server config/, 'after the config: ' + late.source);
      assert.deepEqual(page._errors, [], 'page errors');
      await page.context().close();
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
