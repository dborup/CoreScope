#!/usr/bin/env node
/**
 * E2E (#1055 M3): the area rule on Live, visible and selectable: "From the
 * area" (the ADVERT sender is a member, the Packets rule and the default)
 * and "Touches the area" (the sender, a resolved_path hop or the observer
 * is a member, any packet type), on a real Go server.
 *
 * The server is the #1055 harness's (tests/e2e-1055-live.js): a migrated
 * copy of the fixture seeded with test-fixtures/seed-1055-live-dagi-nodes.sql
 * (two nodes in Aarhus kommune 0751, one in København, one in Odense) and
 * one test area AARHUS. Nothing leaves the machine. Live packets are put
 * through window._liveBufferPacket, the entry the WebSocket handler uses,
 * in the WS shape (store.go broadcastMap): decoded, resolved_path (full
 * keys, null for an unresolved hop), observer_id (upper case, as served).
 *
 * Asserts:
 *   1. Desktop 1440x900, cold #/live?kommune=0751: the selector sits next
 *      to the filters, From checked, on screen and uncovered; the notice
 *      names From; a member-hop GRP_TXT is dropped, a member ADVERT shown.
 *   2. Switching to Touches by a click, on the open feed: no reload, no
 *      member request; the hash gets areaRule=touches beside kommune=; the
 *      notice names Touches; the dropped hop packet comes back (rebuild);
 *      new hop, observer and sender packets are shown; one touching nothing
 *      (and one with only unknown hops) is dropped. Back to From: the param
 *      goes and the hop packets leave the feed.
 *   2b. Keyboard (#1087 review N3): the selector is one Tab stop, on the
 *      checked radio; the arrow keys check and focus the other one,
 *      wrapping; Space keeps the focused one checked.
 *   3. Area AARHUS under Touches: a hop in it passes, København does not;
 *      with the filter cleared the selector is hidden by its computed
 *      display, not only by its attribute (#1087 review N1).
 *   4. The hash round-trip: a cold #/live?kommune=0751&areaRule=touches
 *      selects Touches; a DAGI clear and a pick keep areaRule=; follow= is
 *      kept by a switch.
 *   5. Kiosk (#1040): #/live?kiosk=1&kommune=0751 is Touches with no param
 *      written; &areaRule=from is From; a switch to From there writes
 *      areaRule=from and keeps kiosk=1.
 *   6. No listener leak: rule switches add none on window or document, and
 *      the selector keeps its click and keydown; after leaving Live none of its own is left.
 *   7. Perf: Touches over 30,000 Live-shaped messages with 64-hop paths.
 *   8. Packets is unchanged: #/packets?kommune=0751&areaRule=touches shows
 *      the sender-rule notice word for word, has no selector, and its member
 *      check drops a member-hop row.
 *   9. Phone 375x560 with touch, cold start on Home (a saved Aarhus
 *      choice), real taps: Live, the controls, Touches (48 px, on screen,
 *      uncovered), the hash, no sideways scroll, From again.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1055-m3-area-rule-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer, tracker, liveReady, hashParams, notice, inject, openControls, tapInPlace, delay } =
  require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const A1 = 'e1055a0100000000000000000000000000000000000000000000000000000001';
const A2 = 'e1055a0200000000000000000000000000000000000000000000000000000002';
const B1 = 'e1055b0100000000000000000000000000000000000000000000000000000003';
const AREA = { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 };
const FROM_DAGI = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';
const RULE_FROM = ' Rule: From the area.';
const TOUCHES_DAGI = 'Danish-area filter: a packet is shown when its sender, a relay on its path or the observer ' +
  'that heard it is in the area. Rule: Touches the area.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// A Live-shaped WS message (store.go broadcastMap).
let seq = 0;
function live(type, payload, rp, observer) {
  seq++;
  const hops = rp || [];
  return {
    id: 1055300 + seq, hash: ('10553' + seq.toString(16)).padEnd(16, '0'),
    raw_hex: '11', path_json: JSON.stringify(hops.map(k => (k || 'ff').slice(0, 2))),
    resolved_path: rp === undefined ? null : rp,
    observer_id: observer || 'E2E1055OBSERVER', observer_name: 'e2e observer',
    timestamp: new Date().toISOString(), snr: 5, rssi: -90,
    decoded: { header: { payloadTypeName: type }, payload, path: { hops: hops.map(k => (k || 'ff').slice(0, 2)) } },
  };
}
const advert = (pk) => live('ADVERT', { pubKey: pk, name: 'n' + pk.slice(0, 8) });
const grp = (rp, observer) => live('GRP_TXT', { text: 'm3', channel: '#test' }, rp, observer);
const txt = (rp, observer) => live('TXT_MSG', { dest: 'aa', src: 'bb' }, rp, observer);

const feedHashes = (page) => page.$$eval('.live-feed-item[data-hash]', els => els.map(e => e.dataset.hash));
// The sentinel is sent last: once it is in the feed, the ones before it
// have been through the same renderer.
async function sendAndWait(page, pkts, sentinel) {
  await inject(page, pkts.concat([sentinel]));
  await page.waitForSelector('.live-feed-item[data-hash="' + sentinel.hash + '"]', { timeout: 8000 });
  return feedHashes(page);
}
const checked = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#liveAreaRule [data-rule]')].filter(b => b.getAttribute('aria-checked') === 'true').map(b => b.dataset.rule));
// The DAGI notice may go on with the count of nodes no area can hold.
async function noticeStarts(page, t) {
  const n = await notice(page);
  assert(n.startsWith(t), 'notice: ' + JSON.stringify(n));
}
const passes = (page, pkts) => page.evaluate(ps => ps.map(p => window._livePassesMemberFilters([p])), pkts);

// The selector's buttons: on screen, tall enough, and each the element at
// its own centre.
async function selectorBox(page, minHeight) {
  const r = await page.evaluate(() => [...document.querySelectorAll('#liveAreaRule [data-rule]')].map(b => {
    const r = b.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { rule: b.dataset.rule, x: r.left, y: r.top, w: r.width, h: r.height, onTop: !!hit && b.contains(hit), text: b.textContent };
  }));
  const vp = page.viewportSize();
  assert.equal(r.length, 2, JSON.stringify(r));
  for (const b of r) {
    assert(b.onTop, b.rule + ' is covered: ' + JSON.stringify(b));
    assert(b.x >= 0 && b.y >= 0 && b.x + b.w <= vp.width && b.y + b.h <= vp.height, b.rule + ' off screen: ' + JSON.stringify(b));
    assert(b.h >= minHeight, b.rule + ' is ' + b.h + ' px tall');
  }
  assert.deepEqual(r.map(b => b.text), ['From the area', 'Touches the area']);
  return r;
}

// Event listeners on window and document (CDP): their counts; on the
// selector: their types.
async function listenerCounts(page, cdp) {
  const out = {};
  for (const expr of ['window', 'document', "document.getElementById('liveAreaRule')"]) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
    if (!result.objectId) { out[expr] = null; continue; }
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    out[expr] = expr === 'window' || expr === 'document' ? listeners.length : listeners.map(l => l.type).sort().join(',');
    await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
  }
  return { win: out.window, doc: out.document, sel: out["document.getElementById('liveAreaRule')"] };
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1055-m3-' + name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1055-m3-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), { AARHUS: AREA });
    const BASE = server.base;
    console.log('\n#1055 M3 — the area rule on Live (' + BASE + ')\n');

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const req = tracker(page);
    let hopDropped = null;

    await step('desktop: a cold #/live?kommune=0751 shows the selector, From checked, and the From notice', async () => {
      await page.goto(BASE + '/#/live?kommune=0751');
      await liveReady(page);
      await openControls(page);
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'from');
      assert.deepEqual(await checked(page), ['from']);
      await selectorBox(page, 30);
      await noticeStarts(page, FROM_DAGI + RULE_FROM);
      assert(!('areaRule' in await hashParams(page)), 'From wrote a param');
      hopDropped = grp([B1, A1, null]);
      const shown = await sendAndWait(page, [hopDropped], advert(A1));
      assert(!shown.includes(hopDropped.hash), 'From showed a member-hop GRP_TXT');
      await shot(page, 'desktop-from');
    });

    await step('switching to Touches on the open feed: no reload, no request, hash, notice, feed rebuilt', async () => {
      await page.evaluate(() => { window.__e2eNoReload = 1; });
      const before = req.members.length + req.maps.length;
      await page.click('#liveAreaRule [data-rule="touches"]');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'touches');
      assert.deepEqual(await checked(page), ['touches']);
      const q = await hashParams(page);
      assert.equal(q.areaRule, 'touches');
      assert.equal(q.kommune, '0751');
      await noticeStarts(page, TOUCHES_DAGI);
      await page.waitForSelector('.live-feed-item[data-hash="' + hopDropped.hash + '"]', { timeout: 8000 });
      const hop = grp([B1, A2]);
      const observer = txt([B1], A1.toUpperCase());
      const sender = advert(A2);
      const none = grp([B1, null], 'E2E1055OTHER');
      const unknown = grp([null, null]);
      const nonMemberAdvert = advert(B1);
      const shown = await sendAndWait(page, [none, unknown, nonMemberAdvert, hop, observer], sender);
      assert(shown.includes(hop.hash), 'a member hop was dropped');
      assert(shown.includes(observer.hash), 'a member observer (upper case) was dropped');
      for (const p of [none, unknown, nonMemberAdvert]) assert(!shown.includes(p.hash), p.hash + ' touches nothing but was shown');
      assert.equal(req.members.length + req.maps.length, before, 'a rule switch sent a node request');
      assert.equal(await page.evaluate(() => window.__e2eNoReload), 1, 'the page reloaded');
      await shot(page, 'desktop-touches');
      // Back to From: the param goes and the hop packets leave the feed.
      await page.click('#liveAreaRule [data-rule="from"]');
      assert(!('areaRule' in await hashParams(page)), 'From kept the param');
      await noticeStarts(page, FROM_DAGI + RULE_FROM);
      const after = await feedHashes(page);
      assert(!after.includes(hop.hash) && !after.includes(hopDropped.hash), 'From kept the hop packets');
      assert(after.includes(sender.hash), 'From dropped a member advert');
      assert.deepEqual(await passes(page, [grp([A1])]), [false]);
      assert.equal(req.members.length + req.maps.length, before);
    });

    await step('keyboard: the selector is one Tab stop and the arrow keys switch the rule (#1087 review N3)', async () => {
      const focused = () => page.evaluate(() => {
        const a = document.activeElement;
        return a && a.closest('#liveAreaRule') ? a.dataset.rule : (a && (a.id || a.className)) || null;
      });
      await page.focus('#liveDagiFilter .dagi-clear');
      await page.keyboard.press('Tab');
      assert.equal(await focused(), 'from', 'Tab from the DAGI clear does not land on the checked radio');
      assert.deepEqual(await page.$$eval('#liveAreaRule [data-rule]', bs => bs.map(b => b.tabIndex)), [0, -1]);
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'touches');
      assert.equal(await focused(), 'touches');
      assert.deepEqual(await checked(page), ['touches']);
      assert.equal((await hashParams(page)).areaRule, 'touches');
      await noticeStarts(page, TOUCHES_DAGI);
      await page.keyboard.press('Tab');
      assert.notEqual(await focused(), 'from', 'Tab went to the unchecked radio');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await focused(), 'touches', 'Shift+Tab does not come back to the checked radio');
      await page.keyboard.press('ArrowLeft');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'from');
      assert.equal(await focused(), 'from');
      await page.keyboard.press('ArrowLeft');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'touches', 'ArrowLeft does not wrap');
      await page.keyboard.press(' ');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'touches', 'Space unchecked the radio');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => window._liveAreaRule()), 'from');
      assert(!('areaRule' in await hashParams(page)), 'From kept the param');
    });

    await step('Area AARHUS under Touches: a hop in the area passes, København does not', async () => {
      await page.click('#liveDagiFilter .dagi-clear');
      await page.waitForFunction(() => !/kommune=/.test(location.hash));
      await page.click('#liveAreaFilter .region-dropdown-trigger');
      await page.click('#liveAreaFilter [data-area="AARHUS"]');
      await page.waitForFunction(() => window._liveMemberScopesReady(), null, { timeout: 8000 });
      await page.click('#liveAreaRule [data-rule="touches"]');
      assert.equal(await notice(page), TOUCHES_DAGI.replace('Danish-area filter', 'Area filter'));
      assert.deepEqual(await passes(page, [grp([A1]), grp([B1], B1)]), [true, false]);
      await page.click('#liveAreaRule [data-rule="from"]');
      await page.click('#liveAreaFilter .region-dropdown-trigger');
      await page.click('#liveAreaFilter [data-area="__all__"]');
      await page.waitForFunction(() => document.getElementById('liveScopeNotice').hidden);
      assert.equal(await page.evaluate(() => document.getElementById('liveAreaRule').hidden), true, 'the selector outlived the filter');
      // #1087 review N1: hidden on screen too, not only by its attribute
      // (the class's display beats the UA [hidden] rule).
      assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('liveAreaRule')).display), 'none');
      assert.equal(await page.locator('#liveAreaRule').isVisible(), false, 'the selector shows with no filter');
    });

    await step('perf: Touches over 30,000 Live-shaped messages with 64-hop paths', async () => {
      await page.goto(BASE + '/#/live?kommune=0751&areaRule=touches');
      await page.reload();
      await liveReady(page);
      const r = await page.evaluate(({ A1, A2 }) => {
        const hops = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('f' + i.toString(16).padStart(63, '0')); return a; };
        const msgs = [];
        for (let i = 0; i < 30000; i++) {
          const k = i % 4;
          const rp = hops(64);
          if (k === 0) rp[63] = A1;
          msgs.push([{ hash: 'p' + i, decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { text: 'x' } },
            resolved_path: rp, observer_id: k === 1 ? A2.toUpperCase() : 'OTHER' }]);
        }
        const runs = [];
        let kept = 0;
        for (let n = 0; n < 7; n++) {
          kept = 0;
          const t0 = performance.now();
          for (let i = 0; i < msgs.length; i++) if (window._livePassesMemberFilters(msgs[i])) kept++;
          runs.push(performance.now() - t0);
        }
        runs.sort((a, b) => a - b);
        return { kept, median: runs[3], max: runs[6], rule: window._liveAreaRule() };
      }, { A1, A2 });
      console.log('    PERF: 30,000 messages x 64 hops (Touches), median ' + r.median.toFixed(2) + ' ms, max ' + r.max.toFixed(2) + ' ms (7 runs)');
      assert.equal(r.rule, 'touches');
      assert.equal(r.kept, 15000, 'kept ' + r.kept);
      assert(r.median < 300, 'median ' + r.median.toFixed(2) + ' ms');
    });

    await step('the hash: a cold areaRule=touches link, a DAGI clear and pick keep it, follow= kept by a switch', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      await p.goto(BASE + '/#/live?kommune=0751&areaRule=touches&follow=0123456789abcdef');
      await liveReady(p);
      await openControls(p);
      assert.equal(await p.evaluate(() => window._liveAreaRule()), 'touches');
      assert.deepEqual(await checked(p), ['touches']);
      await p.click('#liveDagiFilter .dagi-clear');
      await p.waitForFunction(() => !/kommune=/.test(location.hash));
      assert.equal((await hashParams(p)).areaRule, 'touches', 'a clear dropped the rule');
      await p.click('#liveDagiFilter .dagi-trigger');
      await p.fill('#liveDagiFilter .dagi-search', 'aar');
      await p.locator('#liveDagiFilter .dagi-option', { hasText: /^Aarhus\b/ }).first().click();
      await p.waitForFunction(() => /[?&]kommune=0751(&|$)/.test(location.hash));
      let q = await hashParams(p);
      assert.equal(q.areaRule, 'touches', 'a pick dropped the rule');
      assert.equal(q.follow, '0123456789abcdef');
      await liveReady(p);
      await p.click('#liveAreaRule [data-rule="from"]');
      q = await hashParams(p);
      assert(!('areaRule' in q));
      assert.equal(q.follow, '0123456789abcdef', 'a switch dropped follow=');
      assert.equal(q.kommune, '0751');
      await c.close();
    });

    await step('kiosk (#1040): Touches by default with no param written; areaRule=from wins; a switch keeps kiosk=1', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      await p.goto(BASE + '/#/live?kiosk=1&kommune=0751');
      await liveReady(p);
      assert.equal(await p.evaluate(() => window._liveAreaRule()), 'touches');
      assert(!('areaRule' in await hashParams(p)), 'the kiosk default was written');
      assert.deepEqual(await passes(p, [grp([B1, A1]), grp([B1])]), [true, false]);
      assert((await p.evaluate(() => document.getElementById('liveScopeWhy').textContent)).startsWith(TOUCHES_DAGI));
      // A switch to From in kiosk mode names it, since absent means Touches.
      await p.evaluate(() => document.querySelector('#liveAreaRule [data-rule="from"]').click());
      let q = await hashParams(p);
      assert.equal(q.areaRule, 'from');
      assert.equal(q.kiosk, '1');
      assert.deepEqual(await passes(p, [grp([B1, A1])]), [false]);
      await p.goto(BASE + '/#/live?kiosk=1&kommune=0751&areaRule=from');
      await p.reload();
      await liveReady(p);
      assert.equal(await p.evaluate(() => window._liveAreaRule()), 'from');
      q = await hashParams(p);
      assert.equal(q.areaRule, 'from');
      await c.close();
    });

    await step('no listener leak: switches add none on window or document; leaving Live leaves none', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      const cdp = await c.newCDPSession(p);
      const visit = async (switches) => {
        await p.evaluate(() => { location.hash = '#/live?kommune=0751'; });
        await liveReady(p);
        await openControls(p);
        const inLive = await listenerCounts(p, cdp);
        for (let i = 0; i < switches; i++) {
          await p.click('#liveAreaRule [data-rule="touches"]');
          await p.click('#liveAreaRule [data-rule="from"]');
        }
        const afterSwitches = await listenerCounts(p, cdp);
        await p.evaluate(() => { location.hash = '#/packets'; });
        await p.waitForFunction(() => !document.querySelector('.live-page') && !document.getElementById('liveAreaRule'));
        await delay(300);
        return { inLive, afterSwitches, left: await listenerCounts(p, cdp) };
      };
      await p.goto(BASE + '/#/packets');
      await p.waitForSelector('#pktBody, .packets-page, table', { timeout: 15000 }).catch(() => {});
      const v1 = await visit(0);
      const v2 = await visit(0);
      const v3 = await visit(6);
      assert.equal(v3.afterSwitches.win, v3.inLive.win, 'switches added window listeners: ' + JSON.stringify(v3));
      assert.equal(v3.afterSwitches.doc, v3.inLive.doc, 'switches added document listeners: ' + JSON.stringify(v3));
      // One click and one keydown (the arrow keys, #1087 review N3).
      assert.equal(v3.afterSwitches.sel, 'click,keydown', 'the selector has listeners ' + v3.afterSwitches.sel);
      // A visit with switches leaves what a visit without them leaves.
      assert.equal(v3.left.win - v2.left.win, v2.left.win - v1.left.win, 'window: ' + JSON.stringify([v1.left, v2.left, v3.left]));
      assert.equal(v3.left.doc - v2.left.doc, v2.left.doc - v1.left.doc, 'document: ' + JSON.stringify([v1.left, v2.left, v3.left]));
      assert.equal(v3.left.sel, null, 'the selector outlived the page');
      await c.close();
    });

    await step('Packets is unchanged: sender rule only, its own notice, no selector, areaRule= ignored', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      await p.goto(BASE + '/#/packets?kommune=0751&areaRule=touches');
      await p.waitForFunction(t => document.getElementById('packetsDagiNotice') &&
        document.getElementById('packetsDagiNotice').textContent.startsWith(t), FROM_DAGI, { timeout: 15000 });
      const text = await p.evaluate(() => document.getElementById('packetsDagiNotice').textContent);
      assert(!/Rule:|Touches/.test(text), 'Packets names a rule: ' + text);
      assert.equal(await p.evaluate(() => document.querySelectorAll('#liveAreaRule, [data-rule="touches"]').length), 0);
      const row = (pk, rp, obs) => ({ decoded_json: JSON.stringify(pk ? { type: 'ADVERT', public_key: pk } : { type: 'GRP_TXT', text: 'x' }),
        resolved_path: rp || null, observer_id: obs || 'OTHER' });
      await p.waitForFunction(r => window._packetsTestAPI._passesMemberFilters(r), row(A1), { timeout: 15000 });
      const r = await p.evaluate(rows => rows.map(x => window._packetsTestAPI._passesMemberFilters(x)),
        [row(A1), row(null, [A1]), row(null, [], A2.toUpperCase()), row(B1)]);
      assert.deepEqual(r, [true, false, false, false]);
      await c.close();
    });

    await step('phone 375x560, cold start on Home, real taps: Live, controls, Touches, From', async () => {
      const c = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
      await c.addInitScript(() => {
        if (!sessionStorage.getItem('e2e-1055-m3-seeded')) {
          localStorage.setItem('meshcore-dagi-filter', JSON.stringify({ param: 'kommune', code: '0751' }));
          sessionStorage.setItem('e2e-1055-m3-seeded', '1');
        }
      });
      const p = await c.newPage();
      const perrors = [];
      p.on('pageerror', e => perrors.push(String(e)));
      const r = tracker(p);
      await p.goto(BASE + '/#/home');
      await tapWhenSettled(p, '.bottom-nav [data-route="live"]');
      await p.waitForFunction(() => location.hash.startsWith('#/live'));
      await liveReady(p);
      assert.equal(await p.evaluate(() => window._liveAreaRule()), 'from');
      await tapInPlace(p, '#liveControlsToggle');
      await p.waitForSelector('#liveAreaRule:not([hidden])');
      await selectorBox(p, 44);
      await shot(p, 'phone-from');
      const before = r.members.length;
      await tapInPlace(p, '#liveAreaRule [data-rule="touches"]', 44);
      await p.waitForFunction(() => /[?&]areaRule=touches(&|$)/.test(location.hash));
      assert.equal((await hashParams(p)).kommune, '0751');
      assert.deepEqual(await checked(p), ['touches']);
      await noticeStarts(p, TOUCHES_DAGI);
      assert.deepEqual(await passes(p, [grp([B1, A1])]), [true]);
      assert.equal(r.members.length, before, 'a tap fetched the members again');
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 375, 'sideways scroll');
      await shot(p, 'phone-touches');
      await tapInPlace(p, '#liveAreaRule [data-rule="from"]', 44);
      await p.waitForFunction(() => !/areaRule=/.test(location.hash));
      assert.deepEqual(await checked(p), ['from']);
      assert.deepEqual(perrors, []);
      await c.close();
    });

    await step('no page errors on the desktop page', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
