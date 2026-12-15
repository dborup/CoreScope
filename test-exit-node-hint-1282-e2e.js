/**
 * #1282 M1b — the "behaves like an exit node" hint on the Observers list and
 * the observer detail page, on its own Go server through the #1055 harness
 * (tests/e2e-1055-live.js) seeded with test-fixtures/seed-1247-observer-role.sql
 * (a device exit, a rule exit, a withdrawn device role, a plain observer).
 *
 * The fixture has no qualifying traffic and the server side is M1a's, so
 * /api/observers and /api/observers/{id} are intercepted with page.route:
 * the real response plus role_hint / role_hint_basis in the M1a shape.
 *   PLAIN      flagged, role_hint "exitnode"                  -> hint badge
 *   DEVICE     flagged, but role_hint forced to "exitnode"     -> Exit node only
 *   RULE       the same                                         -> Exit node only
 *   WITHDRAWN  flagged, role_source "device", role_hint forced  -> no badge at all
 *   OTHER      a fixture observer, candidate but not flagged    -> no badge
 * (DEVICE/RULE/WITHDRAWN carry a role_hint the server never sends, so the
 * precedence is the client's too, not only the server's.)
 *
 * At 1280x800 and 375x560 touch, light and dark:
 *   1. the muted hint badge only on PLAIN, in the Name cell, visible, with
 *      its tooltip counts and AA text; DEVICE and RULE keep the Exit node
 *      badge and get no hint badge;
 *   2. "N exit nodes" counts 2 and ?role=exitnode lists DEVICE and RULE
 *      only: the hint is not the role;
 *   3. #/observers/PLAIN?section=exit-hint opens the detail with the
 *      "Exit-node hint" table (Pass/Fail/Off as text) scrolled into view;
 *   4. RULE's detail says the rule comes first; an observer with no basis
 *      says "node role unknown";
 *   5. no sideways scroll, no page errors.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-exit-node-hint-1282-e2e.js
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

const TOOLTIP = 'Behaves like an exit node: 254.1 session requests a day in 24 of 24 hours, 1,783 logins heard by other observers, over 4.0 days present (96 h counted). A hint from its traffic, not its role (#1282).';

function basis(over) {
  return Object.assign({
    nodeRole: 'companion', sessionReqPerDay: 254.1, activeHours: 24, anonReqPerDay: 441.2,
    loginsHeardByOthers: 1783, sessionDestinations: 12, medianAnonGapSec: 42, daysPresent: 4,
    coverageHours: 96,
    checks: { loginsHeardByOthers: true, sessionReqPerDay: true, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null },
    flagged: true, suppressedBy: null,
  }, over || {});
}

// The M1a fields for one observer; `other` is the not-flagged candidate.
function withHint(o, other) {
  const id = o.id;
  if (id === PLAIN) return Object.assign(o, { role_hint: 'exitnode', role_hint_basis: basis() });
  if (id === DEVICE || id === RULE || id === WITHDRAWN) {
    return Object.assign(o, { role_hint: 'exitnode', role_hint_basis: basis({ suppressedBy: o.role_source }) });
  }
  if (id === other) {
    return Object.assign(o, {
      role_hint: null,
      role_hint_basis: basis({ sessionReqPerDay: 135.6, checks: { loginsHeardByOthers: true, sessionReqPerDay: false, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null }, flagged: false }),
    });
  }
  return Object.assign(o, { role_hint: null }); // not a candidate: no basis
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, other) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  // The list and the detail; not /analytics, /neighbors or other sub-paths.
  await context.route(/\/api\/observers(\/[^/?]+)?(\?.*)?$/, async route => {
    const res = await route.fetch();
    let body = await res.json();
    if (Array.isArray(body.observers)) body.observers = body.observers.map(o => withHint(o, other));
    else if (body && body.id) body = withHint(body, other);
    await route.fulfill({ response: res, json: body });
  });
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function press(page, sel, touch) {
  const el = page.locator(sel);
  await el.scrollIntoViewIfNeeded();
  if (touch) await el.tap(); else await el.click();
}

// The rows, both badges and the summary, once the table shows `mustShow`.
async function listSnapshot(page, mustShow) {
  await page.waitForSelector('#obsTable tbody tr[data-observer-id="' + mustShow + '"]', { timeout: 20000 });
  return page.evaluate(() => {
    const rgb = c => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(c); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null; };
    const lum = c => [c.r, c.g, c.b].map(x => x / 255).map(s => (s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)))
      .reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
    // The first opaque background behind an element (the badge is muted:
    // no fill of its own).
    const behind = el => {
      for (let e = el; e; e = e.parentElement) {
        const c = rgb(getComputedStyle(e).backgroundColor);
        if (c && c.a > 0.5) return c;
      }
      return rgb(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255 };
    };
    const hints = [...document.querySelectorAll('#obsTable .badge-exitnode-hint')].map(b => {
      const cell = b.closest('td');
      b.closest('tr').scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect(), td = cell.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const fg = rgb(getComputedStyle(b).color), bg = behind(b);
      const l1 = lum(fg), l2 = lum(bg);
      return {
        id: b.closest('tr').getAttribute('data-observer-id'),
        cell: cell.getAttribute('data-testid'),
        text: b.textContent,
        title: b.getAttribute('title'),
        shown: r.width > 0 && r.height > 0 && r.left >= td.left - 0.5 && r.right <= td.right + 0.5 &&
          b.scrollWidth <= b.clientWidth + 1 && !!hit && b.contains(hit),
        rect: [Math.round(r.left), Math.round(r.right), Math.round(td.left), Math.round(td.right), b.scrollWidth, b.clientWidth],
        border: getComputedStyle(b).borderTopStyle,
        fill: getComputedStyle(b).backgroundColor,
        ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
        colors: getComputedStyle(b).color + ' on ' + JSON.stringify(bg),
      };
    });
    const stat = document.querySelector('[data-testid="obs-role-stat"]');
    return {
      ids: [...document.querySelectorAll('#obsTable tbody tr[data-observer-id]')].map(r => r.getAttribute('data-observer-id')),
      exits: [...document.querySelectorAll('#obsTable .badge-exitnode')].map(b => b.closest('tr').getAttribute('data-observer-id')),
      hints,
      stat: stat && stat.textContent.trim(),
      sideways: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
}

async function listCase(page, base, other, tag, touch) {
  await page.goto(base + '/#/observers');
  let s = await listSnapshot(page, PLAIN);
  assert.ok(s.ids.includes(other), 'the not-flagged candidate is listed');
  assert.deepEqual(s.hints.map(h => h.id), [PLAIN], 'the hint badge only on the flagged observer without a role');
  const h = s.hints[0];
  assert.equal(h.text, 'Behaves like an exit node');
  assert.equal(h.cell, 'obs-cell-name');
  assert.equal(h.title, TOOLTIP, 'the tooltip gives the counts');
  assert.ok(h.shown, 'the hint badge is visible and not cut off: ' + JSON.stringify(h.rect));
  assert.equal(h.border, 'dashed', 'muted: a dashed outline');
  assert.equal(h.fill, 'rgba(0, 0, 0, 0)', 'muted: no fill, unlike the Exit node badge');
  assert.ok(h.ratio >= 4.5, 'hint text contrast ' + h.ratio.toFixed(2) + ' (' + h.colors + ')');
  assert.deepEqual(s.exits.slice().sort(), [DEVICE, RULE].sort(), 'precedence: the device and rule roles keep the Exit node badge');
  assert.equal(s.stat, '2 exit nodes', 'the hint is not counted as an exit node');
  assert.ok(!s.sideways, 'sideways scroll');
  if (SHOTS) {
    await page.locator('#obsTable tr[data-observer-id="' + PLAIN + '"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, '1282-m1b-list-' + tag + '.png') });
  }

  // The role filter: the hint is not the role.
  await press(page, '[data-testid="obs-role-stat"]', touch);
  await page.waitForFunction(() => /[?&]role=exitnode\b/.test(location.hash), null, { timeout: 5000 });
  s = await listSnapshot(page, DEVICE);
  assert.deepEqual(s.ids.slice().sort(), [DEVICE, RULE].sort(), '?role=exitnode does not match the hint');
  assert.deepEqual(s.hints, []);
}

// A full load: a hash change inside the SPA would leave the previous
// observer's section on the page until the new one renders.
async function openDetail(page, base, id, query) {
  await page.goto(base + '/#/observers/' + encodeURIComponent(id) + (query || ''));
  await page.reload();
}

async function detailSnapshot(page) {
  await page.waitForSelector('[data-testid="obs-exit-hint"]', { timeout: 20000 });
  return page.evaluate(() => {
    const sec = document.querySelector('[data-testid="obs-exit-hint"]');
    const summary = sec.querySelector('[data-testid="obs-exit-hint-summary"]');
    const rows = [...sec.querySelectorAll('tr[data-hint-row]')].map(tr => ({
      key: tr.getAttribute('data-hint-row'),
      cells: [...tr.children].map(c => c.textContent.trim()),
    }));
    const h = document.getElementById('obsExitHintHeading').getBoundingClientRect();
    const t = sec.getBoundingClientRect();
    return {
      summary: summary && summary.textContent,
      note: (sec.querySelector('.obs-exit-hint-note') || {}).textContent || '',
      rows,
      headingInView: h.top >= 0 && h.top < innerHeight / 2,
      focused: document.activeElement && document.activeElement.id,
      fits: t.right <= document.documentElement.clientWidth + 1 && t.left >= -1,
      sideways: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
}

async function detailCase(page, base, tag) {
  await openDetail(page, base, PLAIN, '?section=exit-hint');
  let d = await detailSnapshot(page);
  assert.equal(d.summary, 'Behaves like an exit node: every enabled check passes.');
  const by = Object.fromEntries(d.rows.map(r => [r.key, r.cells]));
  assert.deepEqual(by.loginsHeardByOthers, ['Logins heard by other observers', '1,783', '≥ 1', 'Pass']);
  assert.deepEqual(by.sessionReqPerDay, ['Session requests a day', '254.1', '≥ 160', 'Pass']);
  assert.deepEqual(by.activeHours, ['Hours of the day with session requests', '24 of 24', '≥ 20', 'Pass']);
  assert.deepEqual(by.anonReqPerDay, ['Logins a day', '441.2', 'off', 'Off']);
  assert.deepEqual(by.medianAnonGapSec, ['Median gap between logins', '42 s', 'off', 'Off']);
  assert.deepEqual(by.coverageHours, ['Hours counted', '96 of 168', '', '']);
  await page.waitForFunction(() => {
    const h = document.getElementById('obsExitHintHeading');
    if (!h) return false;
    const r = h.getBoundingClientRect();
    // Settled in the upper half, not still smooth-scrolling at the bottom edge.
    const ok = r.top >= 0 && r.top < innerHeight / 2 && document.activeElement === h && window.__hintTop === r.top;
    window.__hintTop = r.top;
    return ok;
  }, null, { timeout: 10000, polling: 200 });
  d = await detailSnapshot(page);
  assert.ok(d.headingInView, '?section=exit-hint scrolls the heading into view');
  assert.equal(d.focused, 'obsExitHintHeading', 'and focuses it');
  assert.ok(d.fits, 'the section fits the width');
  assert.ok(!d.sideways, 'sideways scroll (detail)');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1282-m1b-detail-' + tag + '.png') });

  // Precedence on the detail: the rule role comes first.
  await openDetail(page, base, RULE);
  d = await detailSnapshot(page);
  assert.match(d.summary, /no hint is shown: a firmware rule gives it the Exit node role/);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1282-m1b-'));
  console.log('\n=== #1282 M1b exit-node hint: list badge and detail table E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const list = (await (await fetch(srv.base + '/api/observers')).json()).observers;
    const seeded = new Set([DEVICE, RULE, WITHDRAWN, PLAIN]);
    // A non-seeded observer in the same region, so the region filter
    // default cannot hide it.
    const other = (list.find(o => !seeded.has(o.id) && o.iata === 'CPH') || list.find(o => !seeded.has(o.id)) || {}).id;
    const none = list.find(o => !seeded.has(o.id) && o.id !== other);
    await step('API: the seed and a not-flagged candidate are there', async () => {
      for (const id of seeded) assert.ok(list.some(o => o.id === id), id + ' listed');
      assert.ok(other, 'a fixture observer for the not-flagged candidate');
      assert.ok(none, 'a fixture observer with no basis');
    });
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        const tag = theme + (phoneView ? '-375' : '-1280');
        await step(size + theme + ': hint badge on the flagged observer only; Exit node badges and the role filter unchanged', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView, other);
          try {
            await listCase(page, srv.base, other, tag, phoneView);
            assert.deepEqual(page._errors, []);
          } finally { await page.context().close(); }
        });
        await step(size + theme + ': ?section=exit-hint shows the table in view; the rule exit says the rule comes first', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView, other);
          try {
            await detailCase(page, srv.base, tag);
            assert.deepEqual(page._errors, []);
          } finally { await page.context().close(); }
        });
      }
    }
    await step('1280x800 light: an observer with no basis says "node role unknown"; the not-flagged candidate says what fails', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, other);
      try {
        await openDetail(page, srv.base, none.id);
        let d = await detailSnapshot(page);
        assert.match(d.note, /^Not a candidate: node role unknown/);
        assert.equal(d.rows.length, 0);
        await openDetail(page, srv.base, other);
        d = await detailSnapshot(page);
        assert.equal(d.summary, 'Not flagged: 1 of 3 enabled checks fail.');
        assert.deepEqual(d.rows.find(r => r.key === 'sessionReqPerDay').cells, ['Session requests a day', '135.6', '≥ 160', 'Fail']);
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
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
