#!/usr/bin/env node
/**
 * E2E (#1055 M2): the Danish areas (DAGI) filter on Live, and the Area
 * filter on the Live feed (owner decision 1), on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, a copy already
 * prepared as in CI), seeded with test-fixtures/seed-1055-live-dagi-nodes.sql
 * (two nodes in Aarhus kommune 0751, one in København 0101, one in Odense;
 * the fixture has none in Denmark), and one test area AARHUS (a box around
 * the two Aarhus nodes). Nothing leaves the machine. Live packets are put
 * through window._liveBufferPacket, the entry the WebSocket handler uses.
 *
 * Asserts:
 *   1. Desktop 1440x900, a cold #/live?kommune=0751 link: the trigger reads
 *      "Kommune: Aarhus", the map's node request carries kommune=0751 and
 *      shows the 2 Aarhus nodes, the outline is drawn (not fitted), the
 *      notice says only adverts are shown, and one member request
 *      (kommune=0751&geoFilter=0) is made. A member ADVERT (pubKey, and
 *      public_key) is shown; a non-member ADVERT and a non-advert are
 *      dropped; no request per packet. Review N4: a rebuild after 30 newer
 *      non-members still shows the members. Review N1: the feed is filled
 *      to its cap before the popover check, so the check does not depend
 *      on the layout. Review N6: Live's DAGI control has no Share.
 *   2. Perf: the member check over 30,000 Live-shaped messages in the page.
 *   3. Area on the feed: ✕ clears DAGI (param, notice, outline, filter);
 *      Area AARHUS filters the feed by the same rule, with its notice and
 *      outline; Area AND DAGI (København) passes nobody, the Area outline
 *      keeps the slot; clearing Area hands the slot to the DAGI outline.
 *   4. The hash: with follow= a pick writes kommune= and a clear removes it,
 *      follow= kept; in kiosk mode a saved choice is written next to
 *      kiosk=1, and a clear and a pick keep kiosk=1.
 *   5. Leaving Live: no DAGI control is left and a later DAGI change makes
 *      Live ask for nothing (offChange, release).
 *   6. Review F1: the first member request fails (HTTP 500): the notice says
 *      the set is loading and a member ADVERT is not shown; with the
 *      controls closed, the chip under the header bar and the feed's
 *      placeholder say so (N2). A WS open asks again at once (N3), checked
 *      with the page's clock frozen so the 2 s backoff cannot (B1); the
 *      backoff retry (no reload) loads it, the notice returns, the chip
 *      goes without moving the header, and the feed fills. Phone 375x560
 *      (N2): the chip is on screen with the controls closed and the feed
 *      hidden, steps aside while the panel is open, and moves nothing.
 *   7. Review F2: replays are filtered too. A Packets -> Live replay
 *      (sessionStorage 'replay-packet') of a non-member is dropped and of a
 *      member is played; the feed card's "↻ Replay" plays a member and
 *      drops the same packet once the selection no longer holds it.
 *   8. Review F3: an Area with no positioned node (EMPTY) says it does not
 *      filter the feed, and a non-advert passes.
 *   9. Phone 375x560 with touch, cold start on Home, real taps: Live, the
 *      controls, the DAGI trigger, the bottom sheet, "aar", Aarhus: the
 *      hash and one member request; the controls close over the fitted map;
 *      no sideways scroll; the ✕ clears it.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1055-m2-live-dagi-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const A1 = 'e1055a0100000000000000000000000000000000000000000000000000000001';
const A2 = 'e1055a0200000000000000000000000000000000000000000000000000000002';
const B1 = 'e1055b0100000000000000000000000000000000000000000000000000000003';
const AREA = { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 };
const NOTICE_DAGI = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';
const NOTICE_AREA = 'Area filter: only adverts are shown, because other packets do not name their sender.';
const NOTICE_BOTH = 'Area and Danish-area filters: only adverts are shown, because other packets do not name their sender.';
const NOTICE_DAGI_LOADING = 'Danish-area filter: loading the member nodes; no packet is shown until they load.';
const NOTICE_AREA_EMPTY = 'Area filter: no node with a position lies in the selected area, so it does not filter the feed.';
// An area in the Atlantic: no node of the fixture or the seed lies in it.
const EMPTY_AREA = { label: 'Empty test area', latMin: 40.0, latMax: 40.1, lonMin: -30.1, lonMax: -30.0 };

// Every packet that got past renderPacketTree's filters is sonified
// (MeshAudio.sonifyPacket, live or replay), so a spy on it shows whether a
// replay was played or dropped. audio.js assigns window.MeshAudio once.
function spyOnPlayed() {
  let audio;
  Object.defineProperty(window, 'MeshAudio', {
    configurable: true,
    get() { return audio; },
    set(v) {
      audio = v;
      const orig = v && v.sonifyPacket;
      if (v) v.sonifyPacket = function (p) {
        (window.__e2ePlayed = window.__e2ePlayed || []).push(p && p.hash);
        return orig ? orig.apply(this, arguments) : undefined;
      };
    },
  });
}
const played = (page, hash) => page.evaluate(h => (window.__e2ePlayed || []).filter(x => x === h).length, hash);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

async function freePort() {
  const base = Number(process.env.E2E_PORT_BASE || 13900);
  for (let port = base; port < base + 200; port++) {
    const ok = await new Promise(resolve => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port from ' + base);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await ended;
  clearTimeout(timer);
}

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db],
    { input: fs.readFileSync(path.join(ROOT, 'test-fixtures/seed-1055-live-dagi-nodes.sql')), stdio: ['pipe', 'pipe', 'pipe'] });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, areas: { AARHUS: AREA, EMPTY: EMPTY_AREA } }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

// A Live-shaped WS message (store.go broadcastMap): a parsed decoded object.
let seq = 0;
function live(type, payload) {
  seq++;
  return {
    id: 1055000 + seq, hash: ('1055' + seq.toString(16)).padEnd(16, '0'),
    raw_hex: '11', path_json: '[]', observer_id: 'e2e-1055-observer', observer_name: 'e2e observer',
    timestamp: new Date().toISOString(), snr: 5, rssi: -90,
    decoded: { header: { payloadTypeName: type }, payload, path: { hops: [] } },
  };
}
const advert = (pk, lat, lon) => live('ADVERT', { pubKey: pk, name: 'n' + pk.slice(0, 8), lat, lon });
const advertPublicKey = (pk) => live('ADVERT', { public_key: pk, name: 'n' + pk.slice(0, 8) });
const grpTxt = () => live('GRP_TXT', { text: 'no sender', channel: '#test' });

function tracker(page) {
  const t = { members: [], maps: [] };
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname !== '/api/nodes') return;
    (u.searchParams.get('geoFilter') === '0' ? t.members : t.maps).push(u.searchParams);
  });
  return t;
}

async function liveReady(page) {
  await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler() &&
    window._liveMemberScopesReady && window._liveMemberScopesReady(), null, { timeout: 20000 });
}
const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
// The notice's full text: since the #1055 owner report it is the
// explanation under the one-line notice ("why?"), word for word as before.
const notice = (page) => page.evaluate(() => { const e = document.getElementById('liveScopeNotice'); return e.hidden ? '' : document.getElementById('liveScopeWhy').textContent; });
const outlines = (page) => page.evaluate(() => {
  const out = { dagi: 0, area: 0 };
  window._liveGetMap().eachLayer(l => {
    if (!l.options) return;
    if (l.options.className === 'dagi-outline') out.dagi++;
    else if (l.options.dashArray === '2 4') out.area++;
  });
  return out;
});
async function inject(page, pkts) {
  await page.evaluate(ps => ps.forEach(p => window._liveBufferPacket(p)), pkts);
}
// The sentinel is sent last: once it is in the feed, the ones before it
// have been through the same renderer.
async function expectFeed(page, dropped, sentinel) {
  await inject(page, dropped.concat([sentinel]));
  await page.waitForSelector('.live-feed-item[data-hash="' + sentinel.hash + '"]', { timeout: 8000 });
  const shown = await page.$$eval('.live-feed-item[data-hash]', els => els.map(e => e.dataset.hash));
  for (const p of dropped) assert(!shown.includes(p.hash), p.decoded.header.payloadTypeName + ' ' + p.hash + ' was shown');
}
async function expectNone(page, dropped) {
  await inject(page, dropped);
  await delay(800);
  const shown = await page.$$eval('.live-feed-item[data-hash]', els => els.map(e => e.dataset.hash));
  for (const p of dropped) assert(!shown.includes(p.hash), p.hash + ' was shown');
}
// Review N2: the header's box with the chip shown and with it hidden, in one
// task (no frame between), so only the chip can make a difference.
const chipShift = (page) => page.evaluate(() => {
  const chip = document.getElementById('liveMemberLoading');
  const box = () => { const b = document.getElementById('liveHeader').getBoundingClientRect(); return [b.top, b.left, b.width, b.height].join(','); };
  const shown = box();
  chip.hidden = true;
  const hidden = box();
  chip.hidden = false;
  return { shown, hidden };
});
// Pauses the page's clock (installed with page.clock.install) a moment
// ahead of the page's own time: pauseAt cannot go back, and the page's time
// runs on while this is sent, so a target already passed is tried again.
async function freezeClock(page) {
  for (let i = 0; ; i++) {
    const now = await page.evaluate(() => Date.now());
    try { await page.clock.pauseAt(now + 250); return; }
    catch (e) { if (i >= 20 || !/past/.test(String(e && e.message))) throw e; }
  }
}
async function openControls(page) {
  const open = await page.evaluate(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded') === 'true');
  if (!open) await page.click('#liveControlsToggle');
  await page.waitForSelector('#liveAreaFilter .region-dropdown-trigger', { state: 'visible' });
}
async function pickDagi(page, search, name) {
  await page.click('#liveDagiFilter .dagi-trigger');
  await page.fill('#liveDagiFilter .dagi-search', search);
  await page.locator('#liveDagiFilter .dagi-option', { hasText: new RegExp('^' + name + '\\b') }).first().click();
}
// A finger tap where the control is (the #998 suite's tap). tapWhenSettled
// centres the control with scrollIntoView, which on Live scrolls Leaflet's
// own container (the gear sits in it) and shifts the map pane; here the
// control must already be on screen, be the element at its centre, and be
// tall enough (the 30 px Live clear has a 48 px hit area, so minHeight).
async function tapInPlace(page, sel, minHeight) {
  const loc = page.locator(sel).first();
  await loc.waitFor({ state: 'visible', timeout: 10000 });
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  const vp = page.viewportSize();
  assert(b && b.x >= 0 && b.x + b.width <= vp.width && b.y >= 0 && b.y + b.height <= vp.height, sel + ' off screen ' + JSON.stringify(b));
  assert(b.height >= (minHeight || 44), sel + ' is ' + b.height + ' px tall');
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  const hit = await loc.evaluate((el, [x, y]) => { const t = document.elementFromPoint(x, y); return !!t && el.contains(t); }, [x, y]);
  assert(hit, sel + ' is covered at its centre');
  await page.touchscreen.tap(x, y);
  await delay(550); // two taps a finger apart (tests/e2e-tap.js)
  return b;
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1055-' + name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1055-m2-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'));
    const BASE = server.base;
    console.log('\n#1055 M2 — DAGI and Area on the Live feed (' + BASE + ')\n');

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const req = tracker(page);

    await step('a cold #/live?kommune=0751 link selects Aarhus: map nodes, outline, notice, one member request', async () => {
      await page.goto(BASE + '/#/live?kommune=0751');
      await liveReady(page);
      assert.equal((await page.locator('#liveDagiFilter .dagi-trigger').textContent()).replace(/\s*▾\s*$/, ''), 'Kommune: Aarhus');
      assert.equal((await hashParams(page)).kommune, '0751');
      assert(req.maps.length >= 1 && req.maps.every(q => q.get('kommune') === '0751'), 'a map request without kommune=0751');
      await page.waitForFunction(() => document.getElementById('liveNodeCount').textContent === '2', null, { timeout: 8000 });
      assert.equal(req.members.length, 1, 'member requests: ' + req.members.length);
      assert.equal(req.members[0].get('kommune'), '0751');
      await page.waitForFunction(() => { let n = 0; window._liveGetMap().eachLayer(l => { if (l.options && l.options.className === 'dagi-outline') n++; }); return n === 1; }, null, { timeout: 8000 });
      assert(await page.evaluate(() => !window._liveGetMap().getBounds().contains([56.1572, 10.2107])), 'a cold link moved the map');
      await page.waitForFunction(t => document.getElementById('liveScopeWhy').textContent.startsWith(t), NOTICE_DAGI);
      assert.equal(await page.evaluate(() => document.getElementById('liveScopeNotice').hidden), false);
    });

    await step('the feed: member ADVERTs in; a non-member ADVERT and a non-advert out; no request per packet', async () => {
      const before = req.members.length + req.maps.length;
      await expectFeed(page, [advert(B1, 55.6761, 12.5683), grpTxt()], advert(A1, 56.1572, 10.2107));
      const non = advert(B1, 55.6761, 12.5683);
      await expectFeed(page, [non, grpTxt()], advertPublicKey(A2));
      assert.equal(req.members.length + req.maps.length, before, 'a live packet sent a node request');
      // A rebuild from the VCR buffer (theme refresh, a feed toggle) keeps
      // the members and drops the rest. Review N4: 30 newer non-members
      // (dropped, but in the VCR buffer) must not push the members out of
      // the 25 groups a rebuild shows.
      const members = await page.$$eval('.live-feed-item[data-hash]', els => els.map(e => e.dataset.hash));
      assert(members.length >= 2, 'members shown: ' + members.length);
      const newer = [];
      for (let i = 0; i < 30; i++) newer.push(i % 3 ? advert(B1, 55.6761, 12.5683) : grpTxt());
      await expectNone(page, newer);
      await page.evaluate(() => window._liveRebuildFeedList());
      const rebuilt = await page.$$eval('.live-feed-item[data-hash]', els => els.map(e => e.dataset.hash));
      assert(!rebuilt.includes(non.hash), 'a rebuild brought back a non-member ADVERT');
      for (const p of newer) assert(!rebuilt.includes(p.hash), 'a rebuild brought back ' + p.hash);
      for (const h of members) assert(rebuilt.includes(h), 'a rebuild lost member ' + h + ' behind newer non-members');
      // Review N1: the popover check needs a feed that reaches up to the
      // popover. Its height follows its rows, so fill it with members
      // (the feed caps at 340 px) instead of trusting the layout.
      const fill = [];
      for (let i = 0; i < 16; i++) fill.push(i % 2 ? advertPublicKey(A2) : advert(A1, 56.1572, 10.2107));
      await inject(page, fill);
      // 12 rows (about 28 px each) take the feed to its cap.
      await page.waitForFunction(() => document.querySelectorAll('.live-feed-item[data-hash]').length >= 12, null, { timeout: 8000 });
      await openControls(page);
      // Review N6: #1030 M3's Share (a /p link to #/map) is left out on
      // Live; the clear button beside it is shown, so the control is.
      assert(await page.locator('#liveDagiFilter .dagi-clear').isVisible(), 'the DAGI control is not shown');
      assert.equal(await page.locator('#liveDagiFilter .dagi-share').count(), 1);
      assert.equal(await page.locator('#liveDagiFilter .dagi-share').isVisible(), false, 'Live shows a Share button');
      // The popover hangs below the header over the feed card: its last
      // rows must be the popover's, not the feed's.
      await page.click('#liveDagiFilter .dagi-trigger');
      await page.waitForSelector('#liveDagiFilter .dagi-panel:not([hidden])');
      const hits = await page.evaluate(() => {
        const panel = document.querySelector('#liveDagiFilter .dagi-panel');
        const feed = document.querySelector('.live-feed').getBoundingClientRect();
        const b = panel.getBoundingClientRect();
        const y = Math.min(b.bottom, feed.bottom) - 30;
        const x = Math.max(b.left, feed.left) + 20;
        return { overlaps: b.bottom > feed.top && b.left < feed.right, onPanel: panel.contains(document.elementFromPoint(x, y)),
          geom: { panelBottom: b.bottom, feedTop: feed.top, feedHeight: feed.height } };
      });
      assert(hits.overlaps, 'the popover no longer reaches the feed: the check proves nothing ' + JSON.stringify(hits.geom));
      assert(hits.onPanel, 'the feed covers the open popover');
      await shot(page, 'desktop-dagi');
      await page.keyboard.press('Escape');
      await page.waitForSelector('#liveDagiFilter .dagi-panel', { state: 'hidden' });
    });

    await step('perf: the member check over 30,000 Live-shaped messages', async () => {
      const r = await page.evaluate(({ A1, A2, B1 }) => {
        const keys = [A1, A2, B1];
        const msgs = [];
        for (let i = 0; i < 30000; i++) {
          const k = i % 4;
          msgs.push([{ hash: 'p' + i, decoded: k === 3 ? { header: { payloadTypeName: 'GRP_TXT' }, payload: { text: 'x' } }
            : { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey: keys[k] } } }]);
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
        return { kept, median: runs[3], max: runs[6] };
      }, { A1, A2, B1 });
      console.log('    PERF: 30,000 messages, median ' + r.median.toFixed(2) + ' ms, max ' + r.max.toFixed(2) + ' ms (7 runs)');
      assert.equal(r.kept, 15000, 'kept ' + r.kept);
      assert(r.median < 150, 'median ' + r.median.toFixed(2) + ' ms');
    });

    await step('Area on the feed (decision 1): AARHUS filters by the same rule, with its notice and outline', async () => {
      await page.click('#liveDagiFilter .dagi-clear');
      await page.waitForFunction(() => document.getElementById('liveScopeNotice').hidden);
      assert.equal((await hashParams(page)).kommune, undefined);
      await page.waitForFunction(() => { let n = 0; window._liveGetMap().eachLayer(l => { if (l.options && l.options.className === 'dagi-outline') n++; }); return n === 0; });
      await expectFeed(page, [], grpTxt());
      const members = req.members.length;
      await page.click('#liveAreaFilter .region-dropdown-trigger');
      await page.click('#liveAreaFilter [data-area="AARHUS"]');
      await liveReady(page);
      assert.equal(req.members.length, members + 1);
      assert.equal(req.members.at(-1).get('area'), 'AARHUS');
      assert.equal(await notice(page), NOTICE_AREA);
      await expectFeed(page, [advert(B1, 55.6761, 12.5683), grpTxt()], advert(A2, 56.172, 10.205));
      await page.waitForFunction(() => { let n = 0; window._liveGetMap().eachLayer(l => { if (l.options && l.options.dashArray === '2 4') n++; }); return n === 1; });
    });

    await step('Area AND DAGI: nobody in both passes; the Area outline keeps the slot; clearing Area hands it to DAGI', async () => {
      await pickDagi(page, 'køb', 'København');
      await liveReady(page);
      await page.waitForFunction(t => document.getElementById('liveScopeWhy').textContent.startsWith(t), NOTICE_BOTH);
      await expectNone(page, [advert(A1, 56.1572, 10.2107), advert(B1, 55.6761, 12.5683), grpTxt()]);
      assert.deepEqual(await outlines(page), { dagi: 0, area: 1 });
      await page.click('#liveAreaFilter .region-dropdown-trigger');
      await page.click('#liveAreaFilter [data-area="__all__"]');
      await page.waitForFunction(() => { let d = 0, a = 0; window._liveGetMap().eachLayer(l => { if (!l.options) return; if (l.options.className === 'dagi-outline') d++; else if (l.options.dashArray === '2 4') a++; }); return d === 1 && a === 0; });
      await expectFeed(page, [advert(A1, 56.1572, 10.2107)], advert(B1, 55.6761, 12.5683));
      await page.waitForFunction(t => document.getElementById('liveScopeWhy').textContent.startsWith(t), NOTICE_DAGI);
      await page.click('#liveDagiFilter .dagi-clear');
    });

    await step('leaving Live leaves no control, and a later DAGI change makes Live ask for nothing', async () => {
      await page.evaluate(() => { location.hash = '#/home'; });
      await page.waitForFunction(() => !document.getElementById('liveDagiFilter'));
      const before = req.members.length + req.maps.length;
      await page.evaluate(() => DagiFilter.syncFromUrl('#/home?kommune=0101'));
      await delay(1200);
      const after = req.members.concat(req.maps).slice(0).filter(q => q.get('kommune') === '0101').length;
      assert.equal(req.members.length + req.maps.length - before, 0, 'Live listened after it left (' + after + ' requests with 0101)');
      assert.equal(await page.locator('.dagi-filter-wrap').count(), 0, 'a DAGI control was left behind');
      assert.deepEqual(errors, []);
    });
    await ctx.close();

    await step('the hash: a pick and a clear keep follow=', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      await p.goto(BASE + '/#/live?follow=0123456789abcdef');
      await liveReady(p);
      await openControls(p);
      await pickDagi(p, 'aar', 'Aarhus');
      await p.waitForFunction(() => /[?&]kommune=0751(&|$)/.test(location.hash));
      assert.equal((await hashParams(p)).follow, '0123456789abcdef');
      await p.click('#liveDagiFilter .dagi-clear');
      await p.waitForFunction(() => !/kommune=/.test(location.hash));
      assert.equal((await hashParams(p)).follow, '0123456789abcdef');
      await c.close();
    });

    await step('kiosk: a saved choice is written next to kiosk=1; a clear and a pick keep kiosk=1', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await c.addInitScript(() => {
        if (!sessionStorage.getItem('e2e-1055-seeded')) {
          localStorage.setItem('meshcore-dagi-filter', JSON.stringify({ param: 'kommune', code: '0751' }));
          sessionStorage.setItem('e2e-1055-seeded', '1');
        }
      });
      const p = await c.newPage();
      const r = tracker(p);
      await p.goto(BASE + '/#/live?kiosk=1');
      await liveReady(p);
      let q = await hashParams(p);
      assert.equal(q.kiosk, '1');
      assert.equal(q.kommune, '0751', 'the saved choice is not in the link: ' + JSON.stringify(q));
      assert.equal(r.members.length, 1);
      await p.evaluate(() => document.querySelector('#liveDagiFilter .dagi-clear').click());
      await p.waitForFunction(() => !/kommune=/.test(location.hash));
      assert.equal((await hashParams(p)).kiosk, '1');
      await p.evaluate(() => document.querySelector('#liveDagiFilter .dagi-trigger').click());
      await p.evaluate(() => {
        const s = document.querySelector('#liveDagiFilter .dagi-search');
        s.value = 'hjør';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await p.waitForFunction(() => [...document.querySelectorAll('#liveDagiFilter .dagi-option')].some(b => !b.hidden && /^Hjørring/.test(b.textContent)));
      await p.evaluate(() => [...document.querySelectorAll('#liveDagiFilter .dagi-option')].find(b => !b.hidden && /^Hjørring/.test(b.textContent)).click());
      await p.waitForFunction(() => /[?&]kommune=0860(&|$)/.test(location.hash));
      q = await hashParams(p);
      assert.equal(q.kiosk, '1');
      assert.equal(p.url().includes('kiosk=1'), true);
      await c.close();
    });

    await step('F1: the first member request fails; the notice says so, the retry loads the set and the feed fills', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      // Review B1: the page's timers run on Playwright's clock, so the 2 s
      // backoff can be frozen while the WS-open retry is checked; until
      // then the clock follows real time.
      await p.clock.install();
      const at = [];
      let failFirst, release;
      const firstHeld = new Promise(r => { failFirst = r; });
      const gate = new Promise(r => { release = r; });
      await p.route(u => u.pathname === '/api/nodes' && u.searchParams.get('geoFilter') === '0', async route => {
        const n = at.push(Date.now());
        // The first load is held until the loading state has been checked,
        // so no backoff can start meanwhile; it and the WS-open retry fail,
        // and the backoff retry loads.
        if (n === 1) await firstHeld;
        if (n <= 2) return route.fulfill({ status: 500, contentType: 'text/plain', body: 'e2e: member load fails' });
        await gate; // hold the retry until the dropped packet has been checked
        return route.continue();
      });
      await p.goto(BASE + '/#/live?kommune=0751');
      await p.waitForFunction(() => window._liveWSHandler && window._liveWSHandler());
      // startsWith: the DAGI hidden-node count may follow the text.
      await p.waitForFunction(t => document.getElementById('liveScopeWhy').textContent.startsWith(t), NOTICE_DAGI_LOADING, { timeout: 8000 });
      assert.equal(await p.evaluate(() => window._liveMemberScopesReady()), false);
      // Review N2: the panel is closed, so its notice is not seen; the chip
      // under the header bar and the feed's placeholder say it instead.
      const loading = await p.evaluate(() => {
        const chip = document.getElementById('liveMemberLoading');
        const b = chip.getBoundingClientRect();
        return {
          expanded: document.getElementById('liveControlsToggle').getAttribute('aria-expanded'),
          visible: chip.checkVisibility(), text: chip.textContent, box: { top: b.top, bottom: b.bottom, left: b.left, right: b.right },
          placeholder: document.querySelector('#liveFeed .live-feed-empty').textContent,
          placeholderShown: document.querySelector('#liveFeed .live-feed-empty').checkVisibility(),
        };
      });
      assert.equal(loading.expanded, 'false', 'the controls panel is open');
      assert(loading.visible, 'the loading chip is not shown');
      assert(loading.text.startsWith(NOTICE_DAGI_LOADING), loading.text);
      assert(loading.box.top >= 0 && loading.box.bottom <= 900 && loading.box.left >= 0 && loading.box.right <= 1440, 'chip off screen ' + JSON.stringify(loading.box));
      assert.equal(loading.placeholder, 'Loading the area\u2019s member nodes…');
      assert(loading.placeholderShown, 'the feed placeholder is hidden');
      const shift = await chipShift(p);
      assert.equal(shift.shown, shift.hidden, 'the chip moved the header (layout shift)');
      await expectNone(p, [advert(A1, 56.1572, 10.2107)]);
      // Review N3: a WS (re)open asks again at once, before the 2 s backoff.
      // The first request is still held, so nothing else has asked.
      assert.equal(at.length, 1, 'member requests before ws-open: ' + at.length);
      // Review B1: freeze the page's clock, then fail the first request.
      // The backoff it starts cannot fire while the clock is frozen, so a
      // second request can only come from a WS open, however slow the
      // runner. A WS open while the first is still in flight joins it and
      // asks nothing, so it is sent until the failure has landed.
      await freezeClock(p);
      failFirst();
      // Longer than the backoff in real time: with the clock frozen it does
      // not fire, which is what makes the check below independent of speed.
      await delay(2500);
      assert.equal(at.length, 1, 'the backoff fired with the clock frozen');
      for (let i = 0; i < 400 && at.length < 2; i++) {
        await p.evaluate(() => window.dispatchEvent(new Event('corescope:ws-open')));
        await delay(25);
      }
      assert.equal(at.length, 2, 'a WS open did not retry the failed set');
      // The backoff retry, without a reload or a filter change.
      await p.clock.resume();
      for (let i = 0; i < 100 && at.length < 3; i++) await delay(100);
      assert.equal(at.length, 3, 'no backoff retry of the failed member request');
      release();
      await p.waitForFunction(() => window._liveMemberScopesReady(), null, { timeout: 10000 });
      await p.waitForFunction(t => document.getElementById('liveScopeWhy').textContent.startsWith(t), NOTICE_DAGI, { timeout: 8000 });
      const after = await p.evaluate(() => ({
        chip: document.getElementById('liveMemberLoading').checkVisibility(),
        placeholder: document.querySelector('#liveFeed .live-feed-empty').textContent,
      }));
      assert.equal(after.chip, false, 'the loading chip outlived the load');
      assert.equal(after.placeholder, 'Waiting for packets…');
      await expectFeed(p, [grpTxt(), advert(B1, 55.6761, 12.5683)], advert(A1, 56.1572, 10.2107));
      await delay(2500);
      assert.equal(at.length, 3, 'the retry kept asking after the set loaded');
      // A WS open on a loaded set asks for nothing.
      await p.evaluate(() => window.dispatchEvent(new Event('corescope:ws-open')));
      await delay(500);
      assert.equal(at.length, 3, 'a WS open on a loaded set asked again');
      await c.close();
    });

    await step('N2: phone 375x560, a failing member set: the loading chip is on screen with the controls closed, and nothing moves', async () => {
      const c = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
      const p = await c.newPage();
      let failing = true;
      await p.route(u => u.pathname === '/api/nodes' && u.searchParams.get('geoFilter') === '0',
        route => (failing ? route.fulfill({ status: 500, contentType: 'text/plain', body: 'e2e: member load fails' }) : route.continue()));
      await p.goto(BASE + '/#/live?kommune=0751');
      await p.waitForFunction(t => document.getElementById('liveMemberLoading').textContent.startsWith(t), NOTICE_DAGI_LOADING, { timeout: 10000 });
      const r = await p.evaluate(() => {
        const chip = document.getElementById('liveMemberLoading');
        const b = chip.getBoundingClientRect();
        return {
          visible: chip.checkVisibility(), box: { top: b.top, bottom: b.bottom, left: b.left, right: b.right },
          expanded: document.getElementById('liveControlsToggle').getAttribute('aria-expanded'),
          feedShown: document.getElementById('liveFeed').checkVisibility(),
          scrollX: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(r.feedShown, false, 'the feed is shown on a phone: this step proves nothing new');
      assert.equal(r.expanded, 'false', 'the controls panel is open');
      assert(r.visible, 'the loading chip is not shown');
      assert(r.box.top >= 0 && r.box.bottom <= 560 && r.box.left >= 0 && r.box.right <= 375, 'chip off screen ' + JSON.stringify(r.box));
      assert.equal(r.scrollX, false, 'sideways scroll');
      const shift = await chipShift(p);
      assert.equal(shift.shown, shift.hidden, 'the chip moved the header (layout shift)');
      await shot(p, 'phone-loading-chip');
      // Open the controls: the panel's own notice says it, the chip steps
      // aside; closed again, the chip is back.
      await p.click('#liveControlsToggle');
      await p.waitForFunction(() => !document.getElementById('liveMemberLoading').checkVisibility());
      assert(await p.evaluate(() => document.getElementById('liveScopeNotice').checkVisibility()), 'the panel notice is not shown');
      await p.click('#liveControlsToggle');
      await p.waitForFunction(() => document.getElementById('liveMemberLoading').checkVisibility());
      // The set loads (a WS open retries at once): the chip goes.
      failing = false;
      await p.evaluate(() => window.dispatchEvent(new Event('corescope:ws-open')));
      await p.waitForFunction(() => window._liveMemberScopesReady(), null, { timeout: 10000 });
      assert.equal(await p.evaluate(() => document.getElementById('liveMemberLoading').checkVisibility()), false, 'the chip outlived the load');
      await c.close();
    });

    await step('F2: a Packets -> Live replay (sessionStorage) of a non-member is dropped, of a member is played', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await c.addInitScript(spyOnPlayed);
      const p = await c.newPage();
      const replay = async (pkt) => {
        await p.goto(BASE + '/#/home');
        await p.waitForFunction(() => !document.getElementById('liveDagiFilter'));
        await p.evaluate(pk => sessionStorage.setItem('replay-packet', JSON.stringify([pk])), pkt);
        await p.evaluate(() => { location.hash = '#/live?kommune=0751'; });
        await liveReady(p);
      };
      const non = advert(B1, 55.6761, 12.5683);
      await replay(non);
      await delay(3500); // the replay runs 1.5 s after init
      assert.equal(await p.evaluate(() => sessionStorage.getItem('replay-packet')), null, 'the replay was not taken');
      assert.equal(await played(p, non.hash), 0, 'a non-member replay was played');
      const mem = advert(A2, 56.172, 10.205);
      await replay(mem);
      await p.waitForFunction(h => (window.__e2ePlayed || []).includes(h), mem.hash, { timeout: 8000 });
      await c.close();
    });

    await step('F2: the feed card ↻ Replay plays a member, and drops it once the selection no longer holds it', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await c.addInitScript(spyOnPlayed);
      const p = await c.newPage();
      await p.goto(BASE + '/#/live?kommune=0751');
      await liveReady(p);
      const mem = advert(A1, 56.1572, 10.2107);
      await expectFeed(p, [], mem);
      // Row, card and replay in one synchronous turn, so no feed rebuild (a
      // late startup theme-refresh) can take the row away in between. After
      // a pick the row of the old selection is put back through the real
      // addFeedItem, as F4 (M3) leaves such rows in the feed today.
      const replayCard = () => p.evaluate(pk => {
        const sel = '.live-feed-item[data-hash="' + pk.hash + '"]';
        if (!document.querySelector(sel)) window._liveAddFeedItem('', 'ADVERT', pk.decoded.payload, [], 'var(--text)', pk);
        document.querySelector(sel).click();
        document.querySelector('.feed-detail-card .fdc-replay').click();
      }, mem);
      const live = await played(p, mem.hash);
      await replayCard();
      await p.waitForFunction(([h, n]) => (window.__e2ePlayed || []).filter(x => x === h).length === n, [mem.hash, live + 1], { timeout: 5000 });
      await openControls(p);
      await pickDagi(p, 'køb', 'København');
      await liveReady(p);
      await p.waitForFunction(() => /[?&]kommune=0101(&|$)/.test(location.hash));
      // F4 (M3): the row stays in the feed after a pick, so its card still opens.
      await replayCard();
      await delay(1000);
      assert.equal(await played(p, mem.hash), live + 1, 'a replay of a packet the selection drops was played');
      await c.close();
    });

    await step('F3: an Area with no positioned node says it does not filter the feed, and a non-advert passes', async () => {
      const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await c.newPage();
      const r = tracker(p);
      await p.goto(BASE + '/#/live');
      await liveReady(p);
      await openControls(p);
      await p.click('#liveAreaFilter .region-dropdown-trigger');
      await p.click('#liveAreaFilter [data-area="EMPTY"]');
      await liveReady(p);
      assert.equal(r.members.at(-1).get('area'), 'EMPTY');
      await p.waitForFunction(t => document.getElementById('liveScopeWhy').textContent === t, NOTICE_AREA_EMPTY, { timeout: 8000 });
      await expectFeed(p, [], grpTxt());
      await c.close();
    });

    await step('phone 375x560, cold start on Home, real taps: Live, controls, DAGI sheet, Aarhus, then ✕', async () => {
      const c = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
      const p = await c.newPage();
      const perrors = [];
      p.on('pageerror', e => perrors.push(String(e)));
      const r = tracker(p);
      await p.goto(BASE + '/#/home');
      await tapWhenSettled(p, '.bottom-nav [data-route="live"]');
      await p.waitForFunction(() => location.hash.startsWith('#/live'));
      await liveReady(p);
      await tapInPlace(p, '#liveControlsToggle');
      await tapInPlace(p, '#liveDagiFilter .dagi-trigger');
      await p.waitForSelector('#liveDagiFilter .dagi-panel:not([hidden])');
      const sheet = await p.evaluate(() => {
        const panel = document.querySelector('#liveDagiFilter .dagi-panel');
        const b = panel.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + 20);
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, onTop: panel.contains(hit) };
      });
      assert(sheet.onTop, 'the sheet is covered: ' + JSON.stringify(sheet));
      assert(sheet.left >= 0 && sheet.right <= 375, 'the sheet is off screen: ' + JSON.stringify(sheet));
      await p.fill('#liveDagiFilter .dagi-search', 'aar');
      await p.evaluate(() => {
        const b = [...document.querySelectorAll('#liveDagiFilter .dagi-option')].find(x => !x.hidden && /^Aarhus\b/.test(x.textContent));
        b.setAttribute('data-e2e-pick', '1');
      });
      await shot(p, 'phone-sheet');
      await tapInPlace(p, '#liveDagiFilter [data-e2e-pick="1"]');
      await p.waitForFunction(() => /[?&]kommune=0751(&|$)/.test(location.hash));
      await liveReady(p);
      assert.equal(r.members.length, 1);
      assert.equal(r.members[0].get('kommune'), '0751');
      await p.waitForFunction(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded') === 'false');
      await p.waitForFunction(() => window._liveGetMap().getBounds().contains([56.1572, 10.2107]), null, { timeout: 8000 });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 375, 'sideways scroll');
      await shot(p, 'phone-picked');
      await tapInPlace(p, '#liveControlsToggle');
      await tapInPlace(p, '#liveDagiFilter .dagi-clear');
      await p.waitForFunction(() => !/kommune=/.test(location.hash));
      assert.equal(await notice(p), '');
      assert.deepEqual(perrors, []);
      await c.close();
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
