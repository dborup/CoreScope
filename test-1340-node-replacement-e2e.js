/**
 * #1340 M3 — the replaced-hardware hint on the node pages, on its own Go
 * server through the #1055 harness (tests/e2e-1055-live.js) seeded with
 * test-fixtures/seed-1340-replaced-node.sql. No page.route: the real
 * server computes the hint.
 *
 *   OLD -> NEW          a swap in nodes; the name carries markup
 *   RETIRED -> NEW2     the old key only in inactive_nodes
 *   HID_OLD -> HID_NEW  the old key is blacklisted by this suite's config
 *
 * At 1280x800 and 375x560 touch, each in a fresh context (a cold start):
 *   1. OLD's full page: "Probably replaced by <NEW> on <date>"; the link
 *      (clicked at 1280, a finger tap at 375) opens NEW's page, which says
 *      "Probably replaced <OLD> on <date>"; at 375 its link is tapped back
 *      to OLD. The name is text (no <i> element), the reason names the 3
 *      days of silence, the hint is inside the viewport, no sideways
 *      scroll;
 *   2. RETIRED's inactive page links NEW2;
 *   3. HID_NEW's page shows no hint (the blacklisted key never appears);
 * At 1280x800 also the side pane (#/nodes?node=OLD), and at 900x800 the
 * slide-over, whose link closes the sheet and opens NEW's page.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-1340-node-replacement-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, tapInPlace } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const OLD = '13400a0000000000000000000000000000000000000000000000000000000001';
const NEW = '13400b0000000000000000000000000000000000000000000000000000000002';
const RETIRED = '13400c0000000000000000000000000000000000000000000000000000000003';
const NEW2 = '13400d0000000000000000000000000000000000000000000000000000000004';
const HID_OLD = '13400e0000000000000000000000000000000000000000000000000000000005';
const HID_NEW = '13400f0000000000000000000000000000000000000000000000000000000006';
const SEED = 'test-fixtures/seed-1340-replaced-node.sql';
const DATE_RE = /on \d{4}-\d{2}-\d{2}/;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  });
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

// The hint under root: its lines, links, whether it is in view, and whether
// any element (not text) came from the name.
async function hintSnapshot(page, root) {
  const sel = (root || '') + ' .node-replacement';
  await page.waitForSelector(sel, { state: 'visible', timeout: 15000 });
  return page.evaluate(s => {
    const box = document.querySelector(s);
    const r = box.getBoundingClientRect();
    return {
      lines: Array.from(box.querySelectorAll('.node-replacement-line')).map(l => ({ kind: l.dataset.kind, text: l.textContent.trim() })),
      links: Array.from(box.querySelectorAll('a')).map(a => ({ href: a.getAttribute('href'), title: a.getAttribute('title') })),
      why: box.querySelector('.node-replacement-why').textContent,
      markup: box.querySelectorAll('i, img, script').length,
      left: r.left, right: r.right, height: r.height, width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  }, sel);
}

function checkLayout(h, width, label) {
  assert.ok(h.left >= 0 && h.right <= width + 0.5, label + ': hint inside the viewport (' + h.left + '..' + h.right + ')');
  assert.ok(h.scrollWidth <= width, label + ': no sideways scroll (' + h.scrollWidth + ' > ' + width + ')');
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1340-' + name + '.png') });
}

// A click at 1280; at 375 a finger tap where the link is (tapInPlace: on
// screen, not covered; an inline link is one text line tall).
async function follow(page, sel, phone) {
  if (phone) await tapInPlace(page, sel, 14);
  else await page.click(sel);
}

async function fullPageCase(page, base, width, tag, phone) {
  await page.goto(base + '/#/nodes/' + OLD);
  let h = await hintSnapshot(page, '#nodeFullBody');
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0].kind, 'replacedBy');
  assert.match(h.lines[0].text, /^Probably replaced by 13400b00… on /);
  assert.match(h.lines[0].text, DATE_RE);
  assert.equal(h.links[0].href, '#/nodes/' + NEW);
  assert.equal(h.links[0].title, 'E2E 1340 <i>Swap</i> · ' + NEW, 'the name is text in the title');
  assert.equal(h.markup, 0, 'the name made no element');
  assert.match(h.why, /Not confirmed/);
  assert.match(h.why, /silent for at least 3 days/);
  assert.ok(h.height <= 160, 'OLD: the hint stays compact (' + h.height + ' px)');
  checkLayout(h, width, 'OLD');
  await shot(page, tag + '-old');

  await follow(page, '#nodeFullBody .node-replacement a', phone);
  await page.waitForFunction(k => location.hash === '#/nodes/' + k, NEW);
  await page.waitForFunction(k => {
    const b = document.getElementById('nodeFullBody');
    return b && b.getAttribute('data-node') === k && b.querySelector('.node-replacement');
  }, NEW, { timeout: 15000 });
  h = await hintSnapshot(page, '#nodeFullBody');
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0].kind, 'replaces');
  assert.match(h.lines[0].text, /^Probably replaced 13400a00… on \d{4}-\d{2}-\d{2}/);
  assert.equal(h.links[0].href, '#/nodes/' + OLD);
  checkLayout(h, width, 'NEW');
  await shot(page, tag + '-new');
  if (!phone) return;
  await follow(page, '#nodeFullBody .node-replacement a', phone);
  await page.waitForFunction(k => {
    const b = document.getElementById('nodeFullBody');
    return location.hash === '#/nodes/' + k && b && b.getAttribute('data-node') === k && b.querySelector('.node-replacement');
  }, OLD, { timeout: 15000 });
}

async function inactiveCase(page, base, width) {
  await page.goto(base + '/#/nodes/' + RETIRED);
  const h = await hintSnapshot(page, '#nodeFullBody');
  assert.ok(await page.evaluate(() => /Inactive node/.test(document.getElementById('nodeFullBody').textContent)), 'the inactive page');
  assert.equal(h.lines[0].kind, 'replacedBy');
  assert.equal(h.links[0].href, '#/nodes/' + NEW2);
  checkLayout(h, width, 'RETIRED');
}

async function hiddenCase(page, base) {
  await page.goto(base + '/#/nodes/' + HID_NEW);
  await page.waitForFunction(k => {
    const b = document.getElementById('nodeFullBody');
    return b && b.getAttribute('data-node') === k && b.querySelector('.node-replacement-slot');
  }, HID_NEW, { timeout: 15000 });
  assert.equal(await page.locator('.node-replacement').count(), 0, 'no hint next to a blacklisted key');
  assert.ok(!(await page.content()).includes(HID_OLD.slice(0, 8)), 'the blacklisted key is nowhere on the page');
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1340-m3-'));
  console.log('\n=== #1340 M3 replaced-hardware hint E2E ===');
  let srv = null, browser = null;
  try {
    srv = await startServer(serverBin, dir, {}, SEED, { nodeBlacklist: [HID_OLD] });
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    await step('API: the hint on both keys, the inactive 404, none next to the blacklisted key', async () => {
      const get = async pk => (await fetch(srv.base + '/api/nodes/' + pk)).json();
      assert.equal((await get(OLD)).replacement.replacedBy.publicKey, NEW);
      assert.equal((await get(NEW)).replacement.replaces.publicKey, OLD);
      assert.equal((await get(RETIRED)).replacement.replacedBy.publicKey, NEW2);
      assert.equal((await get(HID_NEW)).replacement, undefined);
    });
    for (const phone of [false, true]) {
      const vp = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
      const size = phone ? '375x560 touch' : '1280x800';
      await step(size + ': full page of the old key links the new key and back', async () => {
        const page = await newPage(browser, vp, phone);
        try {
          await fullPageCase(page, srv.base, vp.width, phone ? '375' : '1280', phone);
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
      await step(size + ': the inactive page of a retired key links its replacement', async () => {
        const page = await newPage(browser, vp, phone);
        try {
          await inactiveCase(page, srv.base, vp.width);
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
      await step(size + ': no hint next to a blacklisted key', async () => {
        const page = await newPage(browser, vp, phone);
        try {
          await hiddenCase(page, srv.base);
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
    }
    await step('1280x800: the side pane shows the hint', async () => {
      const page = await newPage(browser, { width: 1280, height: 800 }, false);
      try {
        await page.goto(srv.base + '/#/nodes?node=' + OLD);
        const h = await hintSnapshot(page, '#nodesRight');
        assert.equal(h.lines[0].kind, 'replacedBy');
        assert.equal(h.links[0].href, '#/nodes/' + NEW);
        const pane = await page.evaluate(() => { const r = document.getElementById('nodesRight').getBoundingClientRect(); return { left: r.left, right: r.right }; });
        assert.ok(h.left >= pane.left && h.right <= pane.right + 0.5, 'inside the pane');
        await shot(page, '1280-pane');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    await step('900x800: the slide-over shows the hint; its link closes the sheet and opens the new key', async () => {
      const page = await newPage(browser, { width: 900, height: 800 }, false);
      try {
        await page.goto(srv.base + '/#/nodes?node=' + OLD);
        const h = await hintSnapshot(page, '.slide-over-content');
        assert.equal(h.lines[0].kind, 'replacedBy');
        await shot(page, '900-slideover');
        await page.click('.slide-over-content .node-replacement a');
        await page.waitForFunction(k => location.hash === '#/nodes/' + k, NEW);
        await page.waitForSelector('#nodeFullBody .node-replacement', { state: 'visible', timeout: 15000 });
        assert.equal(await page.locator('.slide-over-content:visible').count(), 0, 'the sheet closed');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
  } finally {
    if (browser) await browser.close();
    if (srv) await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
