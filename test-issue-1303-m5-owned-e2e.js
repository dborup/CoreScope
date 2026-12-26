#!/usr/bin/env node
/* #1303 M5 E2E: the Owned / Watched card sections and the completeness
 * meter on My Mesh, from the ONE POST /api/my-mesh/summary.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) with
 * the summary, the observer list and the account stubbed: 3 owned nodes
 * (2 verified links, 1 self-reported) and 3 watched, in mixed My nodes
 * order. One owned node is a real positioned fixture repeater, so a chip
 * tap lands on its real node page (its /station, the claims config and its
 * change log stubbed). A cold #/home with real clicks and taps:
 *
 *   1. 1280x800 and 375x560 (touch), light and dark: "Your nodes (3)" then
 *      "Nodes you watch (3)", the cards in that order; the owner badge with
 *      its tier on owned cards only; the meter values and chips (6 of 6 has
 *      none, watched cards have none); no attention list on the overview; one
 *      summary request, no /health and no per-node request; 44 px chips; no
 *      sideways scroll; a markup-laden name kept as text; axe on the new
 *      parts. Then a tap on the Battery chip opens the owner's Edit at the
 *      Wh field (#1306 decision D): in place at 1280x800, in the bottom
 *      sheet at 375x560; no Keep/Set/Remove radios; &edit=1 kept, field=
 *      dropped; then the Height chip. Each field (and its label) is still
 *      in view more than 1 s later, after the #1106 ?section= hold has run
 *      (review PR#1347 S1, N5).
 *   2. The Photo chip opens Edit at the owner's photo upload; the Height
 *      chip at the height field.
 *   3. Warm SPA visits (review PR#1347 B1, N6): chip, Home nav link, chip;
 *      each field focused. On each Photo visit the change log is held
 *      while the node page re-renders (theme-refresh) under the open Edit,
 *      so the focus always follows Edit into the new section. The same on
 *      a cold link.
 *   3b. With the change log held, the owner goes to another field before
 *      the photo block is drawn: it keeps the focus (review PR#1348 N2,
 *      refocusEditField's guard).
 *   3c. A self-reported owner's Photo chip: the upload is off for them, so
 *      Edit focuses the photo block itself, which says why.
 *   3d. The delayed owner-section scroll must not move Edit's focused
 *      photo below the fold. A plain section link must still scroll.
 *   4. 360x640 (review PR#1347 N1): "Club room" whole beside its badge.
 *   5. Signed out: no sections, no badge and no meter.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1303-m5-owned-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { AxeBuilder } = require('@axe-core/playwright');
const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
const { summaryFor, postedKeys } = require('./tests/e2e-my-mesh-summary.js');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function eq(a, b, m) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error((m || 'not equal') + ': got ' + x + ', want ' + y);
}
const pathOf = (u) => new URL(u).pathname;

const hex = (n) => n.toString(16).padStart(2, '0');
const K = (i) => hex(0xa0 + i).repeat(32);
// A positioned repeater of test-fixtures/e2e-fixture.db: its node page is real.
const REAL = '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';
const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const XSS_NODE = '<img src=x onerror="window.__xss=1">Roof';

const NONE = { stale: false, height: false, hardware: false, antenna: false, power: false, powerSolar: false, powerBattery: false,
  batteryWh: false, solarW: false, photo: false, publicContact: false };
const FULL = Object.assign({}, NONE, { height: true, hardware: true, antenna: true, power: true, powerSolar: true, powerBattery: true,
  batteryWh: true, solarW: true, photo: true });
function entry(key, name, station) {
  const at = iso(60e3);
  return {
    key, found: true, name, role: 'repeater', hasPosition: true, lat: 56, lon: 10,
    stats: { totalTransmissions: 5, totalObservations: 9, totalPackets: 5, packetsToday: 5, avgSnr: 4.5, lastHeard: at, lastAdvert: at, lastAdvertSource: 'window' },
    activity24h: null, days7: null, heard: { directCount: 0, relayCount: 0, top: [] },
    advertIntervals: null, clockSkew: null, station, battery: null,
  };
}
// Owned: REAL (verified) on battery only with an antenna type: 2 of 6, the
// height, hardware, battery and photo missing (no solar chip: decision 5).
// K2 (verified) without a photo: 5 of 6. K3 (self-reported) complete: no
// meter. Watched: K4, K5, K6, their stations incomplete, never a meter.
const ENTRIES = {
  [REAL]: entry(REAL, XSS_NODE, Object.assign({}, NONE, { antenna: true, power: true, powerBattery: true, publicContact: true })),
  [K(2)]: entry(K(2), 'Mast', Object.assign({}, FULL, { photo: false })),
  [K(3)]: entry(K(3), 'Club room', FULL),
  [K(4)]: entry(K(4), 'Hill', NONE),
  [K(5)]: entry(K(5), 'Harbour', Object.assign({}, NONE, { height: true })),
  [K(6)]: entry(K(6), 'Pier', null),
};
const MY_NODES = [K(4), REAL, K(5), K(2), K(6), K(3)];
const LINKS = [{ pubkey: REAL, tier: 'verified' }, { pubkey: K(2), tier: 'verified' }, { pubkey: K(3), tier: 'self_reported' }];
const STATION = { details: { antennaType: 'omni', power: ['battery'], contactPublic: 'roof@example.org' }, approvedAt: NOW - 86400e3 };

async function newCtx(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme, local]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        if (local) localStorage.setItem('meshcore-my-nodes', JSON.stringify(local.map((k) => ({ pubkey: k, name: '', addedAt: '2026-01-01T00:00:00Z' }))));
      }
    } catch (_) {}
    const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
    apply();
    document.addEventListener('DOMContentLoaded', apply);
  }, [o.theme || 'light', o.account ? null : MY_NODES]);
  const rec = { summary: [], health: 0, perNode: [] };
  const json = (r, body, status) => r.fulfill({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });
  await ctx.route((u) => pathOf(u).startsWith('/api/'), async (r) => {
    const req = r.request();
    const p = pathOf(req.url());
    if (p === '/api/my-mesh/summary') {
      rec.summary.push(postedKeys(req));
      return json(r, summaryFor(postedKeys(req), ENTRIES));
    }
    if (/^\/api\/nodes\/[^/]+\/health$/.test(p)) rec.health++;
    else if (MY_NODES.some((k) => p.includes(k))) rec.perNode.push(p);
    if (p === '/api/observers') return json(r, { observers: [] });
    if (o.account && p === '/api/account/config') return json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (o.account && p === '/api/account') {
      return json(r, { identityPrefix: 'a1a1a1a1', identityName: 'Owner', signedInAt: NOW,
        myNodes: MY_NODES.map((k) => ({ pubkey: k, name: '', addedAt: 1 })), links: o.links || LINKS, limits: { maxMyNodes: 200 } });
    }
    // The node page's owner section (only after a chip tap).
    if (p === '/api/antenna-claims/config') return json(r, { enabled: true, detailsEnabled: true, photosEnabled: true });
    if (p === '/api/nodes/' + REAL + '/station') {
      if (o.stationHeld) await o.stationHeld;
      return json(r, STATION);
    }
    if (p === '/api/account/nodes/' + REAL + '/history') {
      if (o.gate && o.gate.held) await o.gate.held;
      return json(r, { pubkey: REAL, entries: [] });
    }
    // #1304 M3: a verified owner's photo strip in Edit reads the node's
    // photos (none here), as cmd/server answers with photos on.
    if (p === '/api/account/nodes/' + REAL + '/photos') return json(r, { photos: [], maxPendingPerNode: 5, maxApprovedPerNode: 8 });
    return r.continue();
  });
  return { ctx, rec };
}
async function newPage(ctx) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
  return { page, errors };
}
async function openHome(page, owned) {
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.my-node-card', { timeout: 15000 });
  // The account's links arrive after the first render: wait for the split.
  if (owned) await page.waitForSelector('[data-testid="my-nodes-section"][data-section="watched"]', { timeout: 15000 });
}
async function tap(page, loc, touch) {
  await loc.scrollIntoViewIfNeeded();
  if (touch) await loc.tap(); else await loc.click();
}
const cardSel = (k) => '.my-node-card[data-key="' + k + '"]';
// What the grid shows, in order: section titles and card keys.
const gridOrder = (page) => page.$$eval('#myNodesGrid > *', (els) => els
  .filter((e) => e.matches('[data-testid="my-nodes-section"], .my-node-card'))
  .map((e) => e.matches('.my-node-card') ? e.getAttribute('data-key').slice(0, 2) : e.textContent));
async function meterOf(page, k) {
  const m = page.locator(cardSel(k) + ' [data-testid="mnc-meter"]');
  if (!(await m.count())) return null;
  return {
    label: await m.locator('.mnc-meter-label').innerText(),
    now: await m.locator('[role="progressbar"]').getAttribute('aria-valuenow'),
    chips: await m.locator('.mnc-meter-chip').evaluateAll((as) => as.map((a) => a.getAttribute('data-field'))),
  };
}
// Taps chip `field` of REAL's card and waits for the owner's Edit (#1306
// M2) and the focus in it; Edit drops field= from the hash once used.
const EDIT = '#node-antenna [data-testid="ac-edit"]';
async function tapChip(page, field, touch) {
  if (touch) {
    const toggle = page.locator(cardSel(REAL) + ' .mm-compact-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await tap(page, toggle, true);
  }
  await tap(page, page.locator(cardSel(REAL) + ' .mnc-meter-chip[data-field="' + field + '"]'), touch);
  await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, REAL, { timeout: 15000 });
  await page.waitForFunction((sel) => !/[?&]field=/.test(location.hash) && !!document.querySelector(sel) &&
    document.activeElement && document.activeElement !== document.body, EDIT, { timeout: 15000 });
}
// Where Edit is: in place (desktop) or in the modal bottom sheet (phone).
const editState = (page) => page.evaluate((sel) => {
  const panel = document.querySelector(sel);
  const sheet = document.querySelector('#node-antenna [data-testid="station-edit-sheet"]');
  const card = document.querySelector('#node-antenna [data-testid="station-card"]');
  const shown = (e) => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
  return { open: shown(panel), inSheet: !!(sheet && sheet.open && sheet.matches(':modal') && sheet.contains(panel)), cardShown: shown(card),
    radios: document.querySelectorAll('#node-antenna input[name="acMode"], #node-antenna input[name="acDetailsMode"]').length,
    hash: location.hash, inEdit: !!panel && panel.contains(document.activeElement) };
}, EDIT);
async function assertEditOpen(page, phone) {
  const e = await editState(page);
  assert(e.open && e.inEdit, 'Edit not open with the focus in it: ' + JSON.stringify(e));
  if (phone) assert(e.inSheet, 'phone: Edit is not in the modal sheet ' + JSON.stringify(e));
  else assert(!e.inSheet && !e.cardShown, 'desktop: Edit is not in place of the card ' + JSON.stringify(e));
  eq(e.radios, 0, 'Keep/Set/Remove radios');
  assert(/[?&]section=node-antenna(&|$)/.test(e.hash) && /[?&]edit=1(&|$)/.test(e.hash) && !/[?&]field=/.test(e.hash), 'hash ' + e.hash);
}

// Review PR#1347 S1/N5: the #1106 ?section= hold aligns from 300 ms after
// the node page renders, then every 250 ms for 10 s. Wait past its first
// runs and until #nodeFullBody (and the sheet, on a phone) stands still,
// then the field and its label must be inside the scroll box (the sheet
// on a phone) and the viewport, and on top at their centre (not under the
// bottom nav or the sheet's Save row).
async function inViewAfterHold(page, sel) {
  await page.waitForTimeout(1500);
  await page.waitForFunction((s) => new Promise((res) => {
    const f = document.querySelector(s);
    const boxes = [document.getElementById('nodeFullBody'), f && f.closest('dialog[open]')].filter(Boolean);
    const t0 = boxes.map((b) => b.scrollTop);
    setTimeout(() => res(boxes.every((b, i) => b.scrollTop === t0[i])), 600);
  }), sel, { timeout: 8000 });
  const m = await page.evaluate((s) => {
    const f = document.querySelector(s);
    const b = (f && f.closest('dialog[open]')) || document.getElementById('nodeFullBody');
    const br = b ? b.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    const top = Math.max(0, br.top), bottom = Math.min(innerHeight, br.bottom);
    return [f, f && f.labels && f.labels[0]].filter(Boolean).map((e) => {
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + r.height / 2);
      return { what: e.tagName + (e.id ? '#' + e.id : ''), top: Math.round(r.top), bottom: Math.round(r.bottom),
        inside: r.top >= top - 1 && r.bottom <= bottom + 1, onTop: !!hit && (hit === e || e.contains(hit) || hit.contains(e)) };
    });
  }, sel);
  assert(m.length, sel + ' missing');
  for (const x of m) assert(x.inside && x.onTop, x.what + ' not in view after the #1106 hold: ' + JSON.stringify(x));
}

const PHOTO_BLOCK = '#node-antenna [data-testid="ac-owner-photo"]';
const photoBlock = (page) => page.evaluate(() => {
  const a = document.activeElement;
  const r = a.getBoundingClientRect();
  return { focused: a.getAttribute('data-testid') === 'ac-owner-photo',
    off: !!a.querySelector('[data-testid="ac-owner-photo-open"][disabled]'),
    reason: (a.querySelector('[data-testid="ac-owner-photo-reason"]') || {}).textContent || '', inView: r.top >= 0 && r.top < innerHeight };
});
async function assertPhotoBlock(page, message) {
  const block = await photoBlock(page);
  assert(block.focused && block.off && block.reason.length > 10 && block.inView, message + ' ' + JSON.stringify(block));
}
const ownerSectionTop = (page) => page.evaluate(() => document.getElementById('node-antenna').getBoundingClientRect().top -
  document.getElementById('nodeFullBody').getBoundingClientRect().top);

// Freeze the page's timers while its held station answer is pending. The
// answer and the owner's Edit (including the photo block) can then finish
// drawing before the 50 ms section-scroll timer is allowed to run. The
// clock is paused, so poll the DOM with Node's clock, not the page's rAF.
async function freezeClock(page) {
  for (let i = 0; ; i++) {
    const now = await page.evaluate(() => Date.now());
    try { await page.clock.pauseAt(now + 1000); return; }
    catch (e) { if (i >= 4 || !/past/.test(String(e && e.message))) throw e; }
  }
}
async function whilePaused(page, condition) {
  const deadline = Date.now() + 15000;
  do {
    if (await page.evaluate(condition)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  throw new Error('owner section did not finish drawing with its timers paused');
}
// Review PR#1347 B1/N6: holds the change log (Edit's photo block waits for
// it; /station would hold the whole owner section, #1306), re-renders the
// node page (theme-refresh) under the open Edit, then lets it go (after
// before(), if given). The photo focus then always runs after adopt()
// moved Edit into a new section, so a focus that keeps the section first
// drawn never lands.
async function rerenderUnderHeldForm(page, gate, go, before) {
  let release;
  gate.held = new Promise((res) => { release = res; });
  try {
    await go();
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, REAL, { timeout: 15000 });
    await page.waitForSelector('#node-antenna #acHeight', { state: 'attached', timeout: 15000 });
    await page.evaluate(() => { document.getElementById('node-antenna').__e2eFirst = 1; });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
    await page.waitForFunction(() => { const s = document.getElementById('node-antenna'); return s && !s.__e2eFirst && s.querySelector('#acHeight'); },
      null, { timeout: 15000 });
    if (before) await before();
  } finally { gate.held = null; release(); }
  if (before) return;
  await page.waitForFunction(() => !/[?&]field=/.test(location.hash) && document.activeElement &&
    document.activeElement.getAttribute('data-testid') === 'ac-owner-photo-open', null, { timeout: 8000 });
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const shots = process.env.SHOT_DIR || '';
    for (const vp of [{ name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, rules: RULES_DESKTOP },
      { name: '375x560', viewport: { width: 375, height: 560 }, touch: true, rules: RULES_MOBILE }]) {
      for (const theme of ['light', 'dark']) {
        await step(vp.name + ' ' + theme + ': sections, badges, meter, no attention list, chips, axe; Battery chip lands on the Wh field', async () => {
          const { ctx, rec } = await newCtx(browser, { viewport: vp.viewport, touch: vp.touch, theme, account: true });
          const { page, errors } = await newPage(ctx);
          await openHome(page, true);
          eq(await gridOrder(page), ['Your nodes (3)', REAL.slice(0, 2), K(3).slice(0, 2), K(2).slice(0, 2),
            'Nodes you watch (3)', K(5).slice(0, 2), K(4).slice(0, 2), K(6).slice(0, 2)], 'unchanged sections, default attention order within each');
          eq(await page.$$eval('.my-node-card .mnc-owner', (bs) => bs.map((b) => b.closest('.my-node-card').getAttribute('data-key').slice(0, 2) + ' ' + b.textContent)),
            [REAL.slice(0, 2) + ' Owner · verified', K(3).slice(0, 2) + ' Owner · self-reported', K(2).slice(0, 2) + ' Owner · verified'], 'owner badges');
          eq(await meterOf(page, REAL), { label: 'Station details 2 of 6', now: '2', chips: ['height', 'hardware', 'battery', 'photo'] }, 'REAL meter');
          eq(await meterOf(page, K(2)), { label: 'Station details 5 of 6', now: '5', chips: ['photo'] }, 'K2 meter');
          eq(await meterOf(page, K(3)), null, '6 of 6: no meter');
          for (const k of [K(4), K(5), K(6)]) eq(await meterOf(page, k), null, 'watched card ' + k.slice(0, 2) + ' has no meter');
          // Decision 2 (the meter is never an attention item) is pinned on
          // the model in test-issue-1303-completeness.js; the overview has no
          // attention list since the owner decision of 2026-12-16.
          eq(await page.locator('.mm-attention, .mm-att-item').count(), 0, 'no attention list on the overview');
          // Requests: one summary, no health, nothing per node.
          eq(rec.summary.length, 1, 'summary requests');
          eq(rec.health, 0, '/health requests');
          eq(rec.perNode, [], 'per-node requests');
          if (vp.touch) {
            // The new compact rows expose the existing meter after a tap.
            for (const k of [K(2), REAL]) {
              await tap(page, page.locator(cardSel(k) + ' .mm-compact-toggle'), true);
              const chips = page.locator(cardSel(k) + ' .mnc-meter-chip');
              assert(await chips.first().isVisible(), 'opened card keeps its meter chips');
              const small = await chips.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).filter((r) => r.height < 44 || r.width < 44).length);
              eq(small, 0, 'chips under 44 px');
            }
          }
          // Targets, layout, text-only names.
          if (!vp.touch) {
            const small = await page.$$eval('.mnc-meter-chip', (els) => els.map((e) => e.getBoundingClientRect()).filter((r) => r.height < 44 || r.width < 44).length);
            eq(small, 0, 'chips under 44 px');
          }
          const over = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
          assert(over <= 0, 'sideways scroll ' + over + ' px');
          eq(await page.locator(cardSel(REAL) + ' .mnc-name').innerText(), XSS_NODE, 'node name as text');
          eq(await page.locator('#myNodesGrid img').count(), 0, 'no injected element');
          eq(await page.evaluate(() => window.__xss || null), null, 'no handler ran');
          // axe reads colours as drawn: let running transitions end first.
          await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished.catch(() => null))));
          const r = await new AxeBuilder({ page }).include('[data-testid="mnc-meter"]').include('[data-testid="my-nodes-section"]')
            .include('.mnc-owner').withRules(vp.rules).analyze();
          // The colours go in the message, so a contrast failure says by how much.
          eq(r.violations.map((v) => v.id + ' ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ') + ' ' + JSON.stringify((n.any[0] || {}).data || '')).join(',')), [], 'axe');
          if (shots) {
            await page.locator(cardSel(REAL)).scrollIntoViewIfNeeded();
            await page.screenshot({ path: shots + '/m5-' + vp.name + '-' + theme + '.png', fullPage: false });
          }
          // A tap on Battery: the owner's Edit at the Wh field (#1306
          // decision D), in place on a desktop, in the sheet on a phone.
          await tapChip(page, 'battery', vp.touch);
          eq(await page.evaluate(() => document.activeElement.id), 'acBatteryWh', 'focused field');
          await assertEditOpen(page, vp.touch);
          eq(await page.locator('[data-testid="ac-power-battery"]').isChecked(), true, 'battery pre-filled from /station');
          await inViewAfterHold(page, '#acBatteryWh');
          eq(await page.evaluate(() => document.activeElement.id), 'acBatteryWh', 'still focused after the hold');
          await assertEditOpen(page, vp.touch);
          if (shots) await page.screenshot({ path: shots + '/m5-field-' + vp.name + '-' + theme + '.png', fullPage: false });
          // The Height chip, from a fresh Home: a new arrival, a new hold.
          await openHome(page, true);
          await tapChip(page, 'height', vp.touch);
          eq(await page.evaluate(() => document.activeElement.id), 'acHeight', 'height focused');
          await assertEditOpen(page, vp.touch);
          await inViewAfterHold(page, '#acHeight');
          eq(await page.evaluate(() => document.activeElement.id), 'acHeight', 'height still focused after the hold');
          eq(errors, [], 'page errors');
          await ctx.close();
        });
      }
    }

    await step('1280x800: the Photo chip opens Edit at the photo upload, the Height chip at the height field', async () => {
      const { ctx } = await newCtx(browser, { account: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page, true);
      await tapChip(page, 'photo', false);
      await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-testid') === 'ac-owner-photo-open',
        null, { timeout: 8000 });
      await assertEditOpen(page, false);
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await openHome(page, true);
      await tapChip(page, 'height', false);
      eq(await page.evaluate(() => document.activeElement.id), 'acHeight', 'height focused');
      await assertEditOpen(page, false);
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // Review PR#1347 B1: a second chip in the same page session, by the Home
    // nav link (no page.goto). The node page re-renders after the owner
    // section is drawn (adopt(), #868 N9), so the focus must follow the
    // section that is in the page, not the one first drawn. Every pair the
    // review saw fail is here.
    await step('1280x800 warm SPA visits: chip, Home nav link, chip — each field focused, Photo across a re-render', async () => {
      const gate = { held: null };
      const { ctx } = await newCtx(browser, { account: true, gate });
      const { page, errors } = await newPage(ctx);
      await openHome(page, true);
      const want = { height: ['id', 'acHeight'], photo: ['data-testid', 'ac-owner-photo-open'], battery: ['id', 'acBatteryWh'] };
      const seq = ['height', 'photo', 'height', 'photo', 'battery', 'battery'];
      for (let i = 0; i < seq.length; i++) {
        if (i) {
          await page.click('.nav-link[data-route="home"]');
          await page.waitForSelector('[data-testid="my-nodes-section"][data-section="watched"]', { timeout: 15000 });
        }
        const chip = page.locator(cardSel(REAL) + ' .mnc-meter-chip[data-field="' + seq[i] + '"]');
        if (seq[i] === 'photo') await rerenderUnderHeldForm(page, gate, () => chip.click());
        else await tapChip(page, seq[i], false);
        eq(await page.evaluate((a) => document.activeElement.getAttribute(a), want[seq[i]][0]), want[seq[i]][1], 'visit ' + (i + 1) + ' (' + seq[i] + ') focused');
      }
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // Review PR#1347 B1, without the race: the change log (which the photo
    // block, field=photo's ready, waits for) is held until the node page has
    // re-rendered (theme-refresh) under the drawn owner form, so the focus
    // always runs after adopt() moved the form to a new section. (Not
    // /station: since #1306 the whole owner section waits for it.)
    await step('1280x800: field= still focuses when the node page re-renders before the photo block is drawn', async () => {
      const gate = { held: null };
      const { ctx } = await newCtx(browser, { account: true, gate });
      const { page, errors } = await newPage(ctx);
      await rerenderUnderHeldForm(page, gate, () => page.goto(BASE + '/#/nodes/' + REAL + '?section=node-antenna&edit=1&field=photo', { waitUntil: 'domcontentloaded' }));
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // Review PR#1348 N2: refocusEditField moves the focus to the asked-for
    // field once it shows late (the photo block waits for the change log),
    // but only while the focus is still where Edit put it. Here the owner
    // clicks the gain before the change log answers: the photo block that
    // is drawn after must not take the focus back (red with the guard
    // document.activeElement !== ed.focused dropped).
    await step('1280x800: a field the owner went to keeps the focus when the photo block is drawn late', async () => {
      const gate = { held: null };
      const { ctx } = await newCtx(browser, { account: true, gate });
      const { page, errors } = await newPage(ctx);
      await openHome(page, true);
      const chip = page.locator(cardSel(REAL) + ' .mnc-meter-chip[data-field="photo"]');
      await rerenderUnderHeldForm(page, gate, () => chip.click(), async () => {
        eq(await page.evaluate(() => document.activeElement.id), 'acHeight', 'the first field while the photo block waits');
        await page.click('#node-antenna [data-testid="ac-gain"]');
        eq(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'ac-gain', 'the owner\'s click');
      });
      await page.waitForSelector('#node-antenna [data-testid="ac-owner-photo-open"]:not([disabled])', { timeout: 8000 });
      await page.waitForTimeout(500);
      eq(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'ac-gain', 'the photo block took the focus');
      await assertEditOpen(page, false);
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // A self-reported owner has no permanent photo upload (its button is
    // disabled with the reason): the Photo chip still lands on the photo
    // block, not on the first field.
    await step('1280x800: a self-reported owner\'s Photo chip opens Edit at the photo block, which says why the upload is off', async () => {
      const links = LINKS.map((l) => (l.pubkey === REAL ? { pubkey: REAL, tier: 'self_reported' } : l));
      const { ctx } = await newCtx(browser, { account: true, links });
      const { page, errors } = await newPage(ctx);
      await openHome(page, true);
      await tapChip(page, 'photo', false);
      await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-testid') === 'ac-owner-photo',
        null, { timeout: 8000 });
      await assertEditOpen(page, false);
      await inViewAfterHold(page, PHOTO_BLOCK);
      await assertPhotoBlock(page, 'photo block');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // The owner section schedules its own 50 ms scroll-to-top as it mounts.
    // On the Photo chip that used to push the already-focused photo below
    // the fold, until the #1106 holder's later smooth scroll recovered it.
    // Exercise the real ordering deterministically, without inducing any
    // scrolling ourselves. The timer must still work on a plain link, but
    // not after its section was adopted or the owner cancelled Edit.
    for (const [mode, title] of [
      ['edit', 'leaves the focused photo in view'],
      ['plain', 'lands a plain section link'],
      ['adopt', 'does not run on a replaced section'],
      ['cancel', 'does not run after Edit is cancelled'],
    ]) {
      await step('1280x800: delayed owner-section scroll ' + title, async () => {
        const edit = mode === 'edit' || mode === 'cancel';
        const links = LINKS.map((l) => (l.pubkey === REAL ? { pubkey: REAL, tier: 'self_reported' } : l));
        let release;
        const stationHeld = new Promise((res) => { release = res; });
        const { ctx } = await newCtx(browser, { account: true, links, stationHeld });
        const { page, errors } = await newPage(ctx);
        try {
          await page.clock.install();
          await openHome(page, true);
          await page.evaluate(() => {
            window.__ownerSectionScrolls = [];
            const original = Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView = function (opts) {
              // #1106's first scroll explicitly uses smooth, its corrections
              // auto. Only the owner-section mount uses the default behavior.
              if (this.id === 'node-antenna' && opts && opts.block === 'start' && !opts.behavior) {
                window.__ownerSectionScrolls.push(!!this.querySelector('[data-testid="ac-edit"]'));
              }
              return original.apply(this, arguments);
            };
          });
          await Promise.all([
            page.waitForRequest((req) => pathOf(req.url()) === '/api/nodes/' + REAL + '/station', { timeout: 15000 }),
            edit ? tap(page, page.locator(cardSel(REAL) + ' .mnc-meter-chip[data-field="photo"]'), false) :
              page.evaluate((pk) => { location.hash = '#/nodes/' + pk + '?section=node-antenna'; }, REAL),
          ]);
          await freezeClock(page);
          const paused = await page.evaluate(() => Date.now());
          release();
          await whilePaused(page, () => {
            const s = document.getElementById('node-antenna');
            const c = s && s.querySelector('[data-testid="ac-edit"], [data-testid="station-card"]');
            return !!c && !s.hidden && (/[?&]edit=1/.test(location.hash) ?
              document.activeElement.getAttribute('data-testid') === 'ac-owner-photo' : !/[?&]field=/.test(location.hash));
          });
          if (edit) {
            await assertEditOpen(page, false);
            await assertPhotoBlock(page, 'photo not in view before mount timer');
          }
          if (mode === 'adopt') {
            await page.evaluate(() => {
              window.__sectionBeforeRefresh = document.getElementById('node-antenna');
              window.dispatchEvent(new CustomEvent('theme-refresh'));
            });
            await whilePaused(page, () => {
              const s = document.getElementById('node-antenna');
              return s && s !== window.__sectionBeforeRefresh && !s.hidden && s.querySelector('[data-testid="station-card"]');
            });
          }
          if (mode === 'cancel') {
            // Playwright's actionability wait uses animation frames, which
            // are frozen. Hit the on-screen Cancel with the real mouse.
            const point = await page.evaluate(() => {
              const b = document.querySelector('#node-antenna [data-testid="ac-edit-cancel"]');
              const r = b.getBoundingClientRect();
              const x = r.left + r.width / 2, y = r.top + r.height / 2;
              return b.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
            });
            assert(point, 'Cancel not hittable before mount timer');
            await page.mouse.click(point.x, point.y);
            eq(await page.evaluate(() => ({
              open: !!document.querySelector('#node-antenna [data-testid="ac-edit"]'),
              anchor: /[?&](?:section|edit)=/.test(location.hash),
              focus: document.activeElement.getAttribute('data-testid'),
            })), { open: false, anchor: false, focus: 'station-card-edit' }, 'Cancel did not close Edit and return focus');
          }
          eq(await page.evaluate(() => Date.now()), paused, 'page clock was not paused during owner mount');
          eq(await page.evaluate(() => window.__ownerSectionScrolls), [], 'mount timer ran before advance');
          // Run the pending 50 ms callback, not the #1106 hold's entire
          // recovery window. All real native scroll calls are recorded.
          await page.clock.runFor(60);
          if (mode === 'edit') await assertPhotoBlock(page, 'photo block after mount timer');
          eq(await page.evaluate(() => window.__ownerSectionScrolls), mode === 'plain' ? [false] : [], 'owner-section mount scroll');
          if (mode === 'plain') {
            const top = await ownerSectionTop(page);
            assert(Math.abs(top) <= 3, 'plain section not aligned: ' + top);
          }
          await page.clock.resume();
          if (mode === 'edit') {
            await inViewAfterHold(page, PHOTO_BLOCK);
            await assertEditOpen(page, false);
            await assertPhotoBlock(page, 'photo block after hold');
          } else if (mode === 'adopt') {
            await inViewAfterHold(page, '#node-antenna');
            const top = await ownerSectionTop(page);
            assert(Math.abs(top) <= 3, 'adopted section not aligned after hold: ' + top);
          } else if (mode === 'cancel') {
            eq(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'station-card-edit', 'Cancel focus after mount timer');
          }
          eq(errors, [], 'page errors');
        } finally {
          release();
          await ctx.close();
        }
      });
    }

    // Review PR#1347 N1: at 360 px the owner badge must not squeeze the name.
    for (const theme of ['light', 'dark']) {
      await step('360x640 ' + theme + ': "Club room" is shown whole next to its owner badge', async () => {
        const { ctx } = await newCtx(browser, { viewport: { width: 360, height: 640 }, touch: true, theme, account: true });
        const { page, errors } = await newPage(ctx);
        await openHome(page, true);
        for (const k of [REAL, K(2), K(3)]) {
          await tap(page, page.locator(cardSel(k) + ' .mm-compact-toggle'), true);
          const m = await page.locator(cardSel(k)).evaluate((card) => {
            const n = card.querySelector('.mnc-name'), b = card.querySelector('.mnc-owner'), c = card.getBoundingClientRect();
            const nb = n.getBoundingClientRect(), bb = b.getBoundingClientRect();
            return { text: n.textContent, name: nb.width, clipped: n.scrollWidth > n.clientWidth + 1,
              badgeIn: bb.left >= c.left - 0.5 && bb.right <= c.right + 0.5, overlap: bb.left < nb.right - 0.5 && bb.top < nb.bottom - 0.5 && bb.bottom > nb.top + 0.5 };
          });
          assert(m.name >= 96, k.slice(0, 2) + ' name only ' + m.name + ' px wide');
          assert(m.badgeIn, k.slice(0, 2) + ' badge leaves the card');
          assert(!m.overlap, k.slice(0, 2) + ' badge overlaps the name');
          if (k === K(3)) assert(!m.clipped, '"' + m.text + '" truncated at ' + m.name + ' px');
        }
        const over = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
        assert(over <= 0, 'sideways scroll ' + over + ' px');
        if (process.env.SHOT_DIR) {
          await page.locator(cardSel(K(3))).scrollIntoViewIfNeeded();
          await page.screenshot({ path: process.env.SHOT_DIR + '/m5-360-' + theme + '.png' });
        }
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    for (const vp of [{ name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
      await step(vp.name + ' signed out: no sections, no owner badge, no meter (Q4)', async () => {
        const { ctx, rec } = await newCtx(browser, { viewport: vp.viewport, touch: vp.touch, account: false });
        const { page, errors } = await newPage(ctx);
        await openHome(page, false);
        await page.waitForTimeout(500); // an account answer would re-render by now
        eq(await gridOrder(page), [REAL, K(3), K(5), K(4), K(2), K(6)].map((k) => k.slice(0, 2)), 'attention order, no titles');
        eq(await page.locator('.mnc-owner, [data-testid="mnc-meter"]').count(), 0, 'no badge and no meter');
        eq(rec.summary.length, 1, 'summary requests');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
