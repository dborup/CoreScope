/**
 * #1282 M1b — the "behaves like an exit node" hint on the Observers list and
 * the observer detail page, on its own Go server through the #1055 harness
 * (tests/e2e-1055-live.js) seeded with test-fixtures/seed-1247-observer-role.sql
 * (a device exit, a rule exit, a withdrawn device role, a plain observer).
 *
 * The fixture has no qualifying traffic and the server side is M1a's, so
 * /api/observers and /api/observers/{id} are intercepted with page.route:
 * the real response plus role_hint / role_hint_basis in the M1a shape.
 *   PLAIN      flagged, role_hint "exitnode"                    -> hint badge
 *   DEVICE     M1a's shape for a device exit: role_hint null, a
 *              flagged basis with suppressedBy "device"          -> Exit node only
 *   RULE       M1a's shape for a rule exit: role_hint null, a
 *              basis at 135.6/day (not flagged), suppressedBy
 *              "rule"                                           -> Exit node only
 *   WITHDRAWN  flagged, role_source "device", role_hint forced  -> no badge at all
 *   OTHER      a fixture observer, candidate but not flagged    -> no badge
 * (WITHDRAWN carries a role_hint the server never sends, so the precedence
 * is the client's too, not only the server's.)
 *
 * At 1280x800 and 375x560 touch, light and dark:
 *   1. the muted hint badge only on PLAIN, in the Name cell, visible, with
 *      its tooltip counts and AA text; DEVICE and RULE keep the Exit node
 *      badge and get no hint badge;
 *   2. owner request on #1329: "3 exit nodes (2 defined, 1 measured)";
 *      a tap on it (?role=exitnode) lists DEVICE, RULE and PLAIN, not
 *      WITHDRAWN; then the "Exit node" column sorts them (?sort=role):
 *      the seed's last_seen lists PLAIN, RULE, DEVICE, and the sort moves
 *      the defined exits to the top: RULE, DEVICE, PLAIN, each cell under
 *      its header and readable; the column is visible at 1280 and behind
 *      the "+N hidden" pill at 375 (#1329 review F1, N2, N3); a fresh load
 *      of that deep link gives the same order;
 *   3. #/observers/PLAIN?section=exit-hint opens the detail with the
 *      "Exit-node hint" table (Pass/Fail/Off as text) scrolled into view;
 *   4. the defined exits (owner request on #1282, 2026-12-15): RULE's and
 *      DEVICE's details show their measured exit traffic (logins heard,
 *      session requests a day, hours of the day, session destinations,
 *      days present), every value visible, under the precedence line that
 *      the rule or the device defined the role; the list shows neither of
 *      them the hint badge;
 *   5. an observer with no basis says "node role unknown";
 *   6. no sideways scroll, no page errors.
 * The #1329 review round:
 *   F1  on the real M1a + M1b stack, no page.route: a repeater observer's
 *       detail says "the node role is repeater", not "unknown";
 *   F2  a server with exitNodeHint.minSessionReqPerDay 200 and a slow
 *       /api/config/client: the detail never shows the built-in 160's
 *       verdict (a 4 s delay: it waits; a 9.5 s delay, past the 8 s wait:
 *       re-evaluated once the config lands);
 *   N1  the list badge is one line ("≈ Exit node") at 1280 and at 375;
 *   N2  at 375 touch the slide-over shows the hint with its counts and the
 *       Exit node role with its source, as text;
 *   N3  days present with two decimals; N4 a withdrawn device role reads
 *       "Measured traffic".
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

const TOOLTIP = 'Behaves like an exit node: 254.1 session requests a day in 24 of 24 hours, 1,783 logins heard by other observers, over 4.00 days present (96 h counted). A hint from its traffic, not its role (#1282).';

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
  // M1a (applyObserverRoleHint): a role source keeps role_hint null and
  // sends the basis with suppressedBy.
  if (id === DEVICE) return Object.assign(o, { role_hint: null, role_hint_basis: basis({ suppressedBy: 'device' }) });
  if (id === RULE) {
    return Object.assign(o, {
      role_hint: null,
      role_hint_basis: basis({ sessionReqPerDay: 135.6, checks: { loginsHeardByOthers: true, sessionReqPerDay: false, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null }, flagged: false, suppressedBy: 'rule' }),
    });
  }
  if (id === WITHDRAWN) {
    return Object.assign(o, { role_hint: 'exitnode', role_hint_basis: basis({ suppressedBy: 'device' }) });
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

async function newPage(browser, theme, viewport, touch, other, opts) {
  const o = opts || {};
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  if (o.configDelayMs) {
    await context.route(/\/api\/config\/client(\?.*)?$/, async route => {
      const res = await route.fetch();
      await new Promise(r => setTimeout(r, o.configDelayMs));
      await route.fulfill({ response: res });
    });
  }
  if (o.real) { // F1: the real M1a responses, untouched
    const page = await context.newPage();
    page._errors = [];
    page.on('pageerror', e => page._errors.push(String(e)));
    return page;
  }
  const hint = o.withHint || withHint;
  // The list and the detail; not /analytics, /neighbors or other sub-paths.
  await context.route(/\/api\/observers(\/[^/?]+)?(\?.*)?$/, async route => {
    const res = await route.fetch();
    let body = await res.json();
    if (Array.isArray(body.observers)) body.observers = body.observers.map(x => hint(x, other));
    else if (body && body.id) body = hint(body, other);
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
        lines: b.getClientRects().length,
        height: r.height,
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
  assert.equal(h.text, '≈ Exit node');
  // #1329 N1: one line, as tall as the Exit node badge (10 px text).
  assert.ok(h.lines === 1 && h.height < 20, 'the hint badge is one line: ' + h.lines + ' box(es), ' + h.height + ' px');
  assert.equal(h.cell, 'obs-cell-name');
  assert.equal(h.title, TOOLTIP, 'the tooltip gives the counts');
  assert.ok(h.shown, 'the hint badge is visible and not cut off: ' + JSON.stringify(h.rect));
  assert.equal(h.border, 'dashed', 'muted: a dashed outline');
  assert.equal(h.fill, 'rgba(0, 0, 0, 0)', 'muted: no fill, unlike the Exit node badge');
  assert.ok(h.ratio >= 4.5, 'hint text contrast ' + h.ratio.toFixed(2) + ' (' + h.colors + ')');
  assert.deepEqual(s.exits.slice().sort(), [DEVICE, RULE].sort(), 'precedence: the device and rule roles keep the Exit node badge');
  assert.equal(s.stat, '3 exit nodes (2 defined, 1 measured)', 'the count shows the split; WITHDRAWN is not counted');
  assert.ok(!s.sideways, 'sideways scroll');
  if (SHOTS) {
    await page.locator('#obsTable tr[data-observer-id="' + PLAIN + '"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, '1282-m1b-list-' + tag + '.png') });
  }

  // The role filter (owner request on #1329): defined and measured exits.
  await press(page, '[data-testid="obs-role-stat"]', touch);
  await page.waitForFunction(() => /[?&]role=exitnode\b/.test(location.hash), null, { timeout: 5000 });
  s = await listSnapshot(page, DEVICE);
  assert.deepEqual(s.ids.slice().sort(), [DEVICE, RULE, PLAIN].sort(), '?role=exitnode matches the defined exits and the hint');
  assert.ok(!s.ids.includes(WITHDRAWN), 'a withdrawn device role is not an exit');
  assert.deepEqual(s.hints.map(h => h.id), [PLAIN], 'the measured exit keeps its hint badge');
  assert.equal(s.stat, '3 exit nodes (2 defined, 1 measured)');
  await sortCase(page, tag, touch, s.ids);
}

// The rows' ids and Exit node cells, in table order.
// `under` is the cell in the "Exit node" header's column (by index), so a
// cell/header shift sorts and reads the wrong column (review F1, M4);
// `clipped` is true when a shown cell's word does not fit (review N3).
function roleCells(page) {
  return page.evaluate(() => {
    const ths = [...document.querySelectorAll('#obsTable thead th')];
    const col = ths.findIndex(th => th.getAttribute('data-sort-key') === 'role');
    return [...document.querySelectorAll('#obsTable tbody tr[data-observer-id]')].map(tr => {
      const td = tr.querySelector('[data-testid="obs-cell-role"]');
      const shown = !!td && td.getBoundingClientRect().width > 0;
      return {
        id: tr.getAttribute('data-observer-id'), rank: td && td.getAttribute('data-value'), text: td && td.textContent.trim(),
        under: tr.children[col] === td,
        clipped: shown && (td.scrollWidth > td.clientWidth + 1 || [...td.querySelectorAll('span')].some(x => x.scrollWidth > x.clientWidth + 1)),
      };
    });
  });
}

// #1329 owner request: sort by role, from the "Exit node" header (at 375
// behind the "+N hidden" pill), deep-linkable as ?sort=role.
async function sortCase(page, tag, touch, before) {
  const th = '#obsTable thead th[data-sort-key="role"]';
  // The seed's last_seen puts PLAIN first and RULE before DEVICE (API order
  // last_seen DESC), so the sort has to move rows (review F1).
  assert.deepEqual(before, [PLAIN, RULE, DEVICE], 'unsorted: the API order, last_seen DESC');
  const hiddenAtStart = await page.locator(th).evaluate(el => el.classList.contains('col-hidden'));
  // Priority 3: shown above 1024 px, so at 1280x800; behind the pill on
  // phones (review N2).
  assert.equal(hiddenAtStart, !!touch, 'the Exit node column is ' + (touch ? 'behind the pill on a phone' : 'visible at 1280'));
  if (hiddenAtStart) await press(page, '#obsTable .col-hidden-pill', touch);
  await press(page, th, touch);
  await page.waitForFunction(() => /[?&]sort=role\b/.test(location.hash) && /[?&]role=exitnode\b/.test(location.hash), null, { timeout: 5000 });
  const rows = await roleCells(page);
  const want = { [DEVICE]: ['2', 'Defined'], [RULE]: ['2', 'Defined'], [PLAIN]: ['1', 'Measured'] };
  for (const r of rows) {
    assert.deepEqual([r.rank, r.text], want[r.id], r.id);
    assert.ok(r.under, r.id + ': the role cell sits under the Exit node header');
    assert.ok(!r.clipped, r.id + ': "' + r.text + '" fits its cell');
  }
  const ids = rows.map(r => r.id);
  assert.deepEqual(ids, [RULE, DEVICE, PLAIN], 'defined, then measured; RULE before DEVICE as in last_seen order: ' + ids);
  assert.equal(await page.locator(th).getAttribute('aria-sort'), 'descending');
  assert.ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), 'sideways scroll');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1329-role-sort-' + tag + '.png') });
  // The deep link alone gives the same order on a fresh load (a reload of
  // the page at that hash).
  const hash = await page.evaluate(() => location.hash);
  await page.reload();
  await page.waitForFunction(() => {
    const t = document.querySelector('#obsTable thead th[data-sort-key="role"]');
    return t && t.getAttribute('aria-sort') === 'descending' && document.querySelectorAll('#obsTable tbody tr[data-observer-id]').length === 3;
  }, null, { timeout: 20000 });
  assert.deepEqual((await roleCells(page)).map(r => r.id), ids, 'the deep link ' + hash + ' sorts the same way');
}

// #1329 N2: at phone width a row tap opens the slide-over (not the detail
// page); it must show the hint with its counts and the role with its
// source as text, since a touch user never sees a title.
async function slideOverCase(page, base, tag) {
  await page.goto(base + '/#/observers');
  await listSnapshot(page, PLAIN);
  const read = () => page.evaluate(() => {
    const vis = el => {
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + Math.min(r.height / 2, 8));
      return { text: el.innerText.replace(/\s+/g, ' ').trim(), title: el.getAttribute('title'),
        dt: el.closest('dd') && el.closest('dd').previousElementSibling.textContent,
        rect: [r.left, r.right, r.top, r.bottom, innerWidth, innerHeight].map(Math.round),
        hit: hit && (hit.className || hit.tagName),
        shown: r.width > 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight && !!hit && el.contains(hit) };
    };
    return { hint: vis(document.querySelector('[data-testid="obs-hint-detail"]')), role: vis(document.querySelector('[data-testid="obs-role-detail"]')) };
  });
  const open = async id => {
    await press(page, '#obsTable tr[data-observer-id="' + id + '"] [data-testid="obs-cell-name"]', true);
    await page.waitForFunction(() => window.SlideOver && window.SlideOver.isOpen(), null, { timeout: 5000 });
    await page.waitForSelector('.slide-over-dl', { timeout: 5000 });
    // Settled: the panel slides in from the right.
    await page.waitForFunction(() => {
      const r = document.querySelector('.slide-over-dl').getBoundingClientRect();
      const key = r.left + ',' + r.right + ',' + getComputedStyle(document.querySelector('.slide-over-dl').closest('[class]').parentElement).opacity;
      const same = window.__soLast === key;
      window.__soLast = key;
      return same && r.right <= innerWidth + 0.5;
    }, null, { timeout: 5000, polling: 150 });
  };
  await open(PLAIN);
  let d = await read();
  assert.ok(d.hint, 'the slide-over has the hint row');
  assert.equal(d.hint.dt, 'Exit-node hint');
  assert.equal(d.hint.text, 'Behaves like an exit node 254.1 session requests a day in 24 of 24 hours, 1,783 logins heard by other observers, over 4.00 days present (96 h counted). A hint from its traffic, not its role.');
  assert.equal(d.hint.title, null, 'not behind a title');
  assert.ok(d.hint.shown, 'the hint row is visible: ' + JSON.stringify([d.hint.rect, d.hint.hit]));
  assert.equal(d.role, null, 'no role row without a role');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1282-m1b-slideover-hint-' + tag + '.png') });
  await page.evaluate(() => window.SlideOver.close());
  await page.waitForFunction(() => !window.SlideOver.isOpen(), null, { timeout: 5000 });
  await open(RULE);
  d = await read();
  assert.equal(d.hint, null, 'precedence: no hint row on a rule exit');
  assert.ok(d.role, 'the slide-over has the role row');
  assert.equal(d.role.dt, 'Role');
  assert.equal(d.role.text, 'Exit node by firmware rule');
  assert.ok(d.role.shown, 'the role row is visible: ' + JSON.stringify([d.role.rect, d.role.hit]));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1282-m1b-slideover-role-' + tag + '.png') });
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
    const prec = sec.querySelector('[data-testid="obs-exit-hint-precedence"]');
    return {
      heading: document.getElementById('obsExitHintHeading').textContent,
      summary: summary && summary.textContent,
      precedence: prec && prec.textContent,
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
  assert.equal(d.heading, 'Exit-node hint');
  assert.equal(d.precedence, null, 'no precedence line without a role source');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1282-m1b-detail-' + tag + '.png') });
}

// Each table row's value cell, its row scrolled into view vertically:
// inside the viewport, not clipped by the table's scroll box at its
// initial position (scrollLeft 0, what the user first sees), and on top
// at its centre.
async function rowsVisible(page) {
  return page.evaluate(() => [...document.querySelectorAll('[data-testid="obs-exit-hint"] tr[data-hint-row]')].map(tr => {
    const cell = tr.children[1];
    const wrap = tr.closest('.obs-exit-hint-wrap');
    tr.scrollIntoView({ block: 'center', inline: 'nearest' });
    wrap.scrollLeft = 0; // scrollIntoView may have scrolled the table sideways
    const r = cell.getBoundingClientRect();
    const box = wrap.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      key: tr.getAttribute('data-hint-row'),
      visible: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight &&
        r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && !!hit && cell.contains(hit),
      rect: [r.left, r.right, r.top, r.bottom, box.left, box.right].map(Math.round),
    };
  }));
}

// The owner request on #1282 (2026-12-15): a defined exit's detail shows its
// measured exit traffic, not only "no hint"; the list never shows it the
// hint badge. The server sends role_hint null and the basis with
// suppressedBy (M1a applyObserverRoleHint).
async function definedExitCase(page, base, tag) {
  await page.goto(base + '/#/observers');
  const s = await listSnapshot(page, RULE);
  assert.deepEqual(s.hints.map(h => h.id), [PLAIN], 'no hint badge on the rule or device exit');
  assert.deepEqual(s.exits.slice().sort(), [DEVICE, RULE].sort(), 'both keep the Exit node badge');

  const MEASURED = {
    loginsHeardByOthers: ['Logins heard by other observers', '1,783'],
    activeHours: ['Hours of the day with session requests', '24 of 24'],
    sessionDestinations: ['Session destinations', '12'],
    daysPresent: ['Days present', '4.00'],
  };
  for (const [id, who, sessionReq, summary] of [
    [RULE, /^Defined as an exit node by a firmware rule, which comes before the hint: no hint badge is shown\.$/,
      ['Session requests a day', '135.6', '≥ 160', 'Fail'], "Against the hint's thresholds, 1 of 3 enabled checks fail."],
    [DEVICE, /^Defined as an exit node by the device itself, which comes before the hint: no hint badge is shown\.$/,
      ['Session requests a day', '254.1', '≥ 160', 'Pass'], "Against the hint's thresholds, every enabled check passes."],
  ]) {
    await openDetail(page, base, id, '?section=exit-hint');
    const d = await detailSnapshot(page);
    assert.equal(d.heading, 'Measured exit traffic', id);
    assert.match(d.precedence || '', who, 'the precedence line');
    assert.equal(d.summary, summary);
    const by = Object.fromEntries(d.rows.map(r => [r.key, r.cells]));
    assert.deepEqual(by.sessionReqPerDay, sessionReq);
    for (const k of Object.keys(MEASURED)) assert.deepEqual(by[k].slice(0, 2), MEASURED[k], k);
    assert.ok(d.fits, 'the section fits the width');
    assert.ok(!d.sideways, 'sideways scroll (detail)');
    const vis = await rowsVisible(page);
    assert.deepEqual(vis.map(v => v.key), ['loginsHeardByOthers', 'sessionReqPerDay', 'activeHours', 'anonReqPerDay', 'medianAnonGapSec', 'sessionDestinations', 'daysPresent', 'coverageHours']);
    for (const v of vis) assert.ok(v.visible, v.key + ' value visible: ' + JSON.stringify(v.rect));
    if (SHOTS) {
      await page.locator('#obsExitHintHeading').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, '1282-m1b-defined-' + (id === RULE ? 'rule' : 'device') + '-' + tag + '.png') });
    }
  }
  // #1329 N4: the device withdrew the role (role null, role_source device).
  await openDetail(page, base, WITHDRAWN, '?section=exit-hint');
  const w = await detailSnapshot(page);
  assert.equal(w.heading, 'Measured traffic', 'not an exit: no "exit" in the heading');
  assert.match(w.precedence || '', /^The device reports its own role, which comes before the hint/);
}

// #1329 F2: the PLAIN observer at 180 session requests a day against a
// server threshold of 200: M1a says not flagged. The client's built-in
// 160 must never show "every enabled check passes".
const SLOW_SUMMARY = 'Not flagged: 1 of 3 enabled checks fail.';
function slowHint(o) {
  if (o.id !== PLAIN) return Object.assign(o, { role_hint: null });
  return Object.assign(o, {
    role_hint: null,
    role_hint_basis: basis({ sessionReqPerDay: 180, checks: { loginsHeardByOthers: true, sessionReqPerDay: false, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null }, flagged: false }),
  });
}
async function slowConfigCase(browser, base, delayMs) {
  const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, null, { configDelayMs: delayMs, withHint: slowHint });
  try {
    // Every summary the page ever shows, from the first paint on.
    await page.context().addInitScript(() => {
      window.__hintSummaries = [];
      new MutationObserver(() => {
        const s = document.querySelector('[data-testid="obs-exit-hint-summary"]');
        const t = s && s.textContent;
        if (t && window.__hintSummaries[window.__hintSummaries.length - 1] !== t) window.__hintSummaries.push(t);
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const t0 = Date.now();
    await page.goto(base + '/#/observers/' + PLAIN);
    await page.waitForFunction(s => {
      const el = document.querySelector('[data-testid="obs-exit-hint-summary"]');
      return el && el.textContent === s;
    }, SLOW_SUMMARY, { timeout: delayMs + 15000 }).catch(async e => {
      throw new Error('the summary never agreed with the server; it showed ' + JSON.stringify(await page.evaluate(() => window.__hintSummaries)) + ' (' + e.message.split('\n')[0] + ')');
    });
    assert.ok(Date.now() - t0 >= delayMs - 500, 'the config was delayed');
    const d = await detailSnapshot(page);
    assert.deepEqual(d.rows.find(r => r.key === 'sessionReqPerDay').cells, ['Session requests a day', '180.0', '≥ 200', 'Fail']);
    const seen = await page.evaluate(() => window.__hintSummaries);
    if (delayMs < 8000) assert.deepEqual(seen, [SLOW_SUMMARY], 'it waited for the config: never the built-in verdict');
    else assert.equal(seen[seen.length - 1], SLOW_SUMMARY, 're-evaluated once the config landed: ' + JSON.stringify(seen));
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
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
    // No basis and no node role: "node role unknown".
    const none = list.find(o => !seeded.has(o.id) && o.id !== other && !o.nodeRole);
    const repeater = list.find(o => !seeded.has(o.id) && o.nodeRole === 'repeater');
    await step('API: the seed and a not-flagged candidate are there', async () => {
      for (const id of seeded) assert.ok(list.some(o => o.id === id), id + ' listed');
      assert.ok(other, 'a fixture observer for the not-flagged candidate');
      assert.ok(none, 'a fixture observer with no basis');
      assert.ok(repeater, 'a fixture repeater observer');
    });
    // #1329 F1: the real M1a responses, no page.route.
    await step('real M1a stack, 1280x800 light: a repeater observer\'s detail says its node role, not "unknown"', async () => {
      const api = await (await fetch(srv.base + '/api/observers/' + encodeURIComponent(repeater.id))).json();
      assert.equal(api.nodeRole, 'repeater', 'the detail response serves nodeRole (M1a)');
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, null, { real: true });
      try {
        await openDetail(page, srv.base, repeater.id);
        const d = await detailSnapshot(page);
        assert.equal(d.note, 'Not a candidate: the node role is repeater, and the hint looks only at companion.');
        assert.ok(!/unknown/.test(d.note));
        assert.equal(d.rows.length, 0);
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        const tag = theme + (phoneView ? '-375' : '-1280');
        await step(size + theme + ': hint badge on the flagged observer only; the role filter and the role sort take the hint (#1329 owner request)', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView, other);
          try {
            await listCase(page, srv.base, other, tag, phoneView);
            assert.deepEqual(page._errors, []);
          } finally { await page.context().close(); }
        });
        if (phoneView) {
          await step(size + theme + ': the slide-over spells out the hint and the Exit node role (#1329 N2)', async () => {
            const page = await newPage(browser, theme, { width: 375, height: 560 }, true, other);
            try {
              await slideOverCase(page, srv.base, tag);
              assert.deepEqual(page._errors, []);
            } finally { await page.context().close(); }
          });
        }
        await step(size + theme + ': ?section=exit-hint shows the table in view', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView, other);
          try {
            await detailCase(page, srv.base, tag);
            assert.deepEqual(page._errors, []);
          } finally { await page.context().close(); }
        });
        await step(size + theme + ': the rule and device exits show their measured exit traffic under the precedence line; no hint badge on the list', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView, other);
          try {
            await definedExitCase(page, srv.base, tag);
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
    // #1329 F2: a server whose threshold is not the built-in one.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1282-m1b-cfg-'));
    // Above the first server's port: on macOS freePort's 127.0.0.1 probe
    // succeeds on a port the first server holds on the wildcard address.
    const portBase = process.env.E2E_PORT_BASE;
    process.env.E2E_PORT_BASE = String(Number(new URL(srv.base).port) + 1);
    let srv2;
    try { srv2 = await startServer(serverBin, dir2, {}, SEED, { exitNodeHint: { minSessionReqPerDay: 200 } }); }
    finally { if (portBase === undefined) delete process.env.E2E_PORT_BASE; else process.env.E2E_PORT_BASE = portBase; }
    try {
      await step('API: the second server serves minSessionReqPerDay 200', async () => {
        const c = await (await fetch(srv2.base + '/api/config/client')).json();
        assert.equal(c.exitNodeHint.minSessionReqPerDay, 200);
      });
      await step('slow /api/config/client (4 s): the detail waits for it and agrees with the server (#1329 F2)', async () => {
        await slowConfigCase(browser, srv2.base, 4000);
      });
      await step('hanging /api/config/client (9.5 s, past the 8 s wait): re-evaluated once it lands (#1329 F2)', async () => {
        await slowConfigCase(browser, srv2.base, 9500);
      });
    } finally {
      await stop(srv2.child);
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
