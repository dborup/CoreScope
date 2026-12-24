/**
 * #1547 — a packet's observations are listed first heard first, also after a
 * server restart, and a detail opened from a row shows that row's
 * observation. On its own Go server through the #1055 harness
 * (tests/e2e-1055-live.js), seeded with
 * test-fixtures/seed-1547-observation-order.sql: one packet heard first by
 * observer A (one hop); the suite adds B (two hops, the longest: the grouped
 * row's header) and then C (one hop, the earliest clock) while the server
 * runs, as the ingestor would, then restarts the server on the same database.
 *
 *   1. API, while running and after the restart: GET /api/packets/{id},
 *      POST /api/packets/observations and GET /api/packets?expand=observations
 *      list A, B, C; the grouped row's header is B both times.
 *   2. 1280x800 and 375x560 (touch, real taps), after the restart:
 *      #/packets/{hash} without obs shows A (the first heard) and lists
 *      A, B, C in the detail's observations table; obs= still wins.
 *   3. 1280x800: a click on the grouped row expands it; the detail shows the
 *      observation the row then heads with. With Group by Hash off, a click
 *      on C's flat row shows C.
 *   5. 768x1024 and 1280x800 with nothing saved: the observation sort is
 *      First heard, before and after a reload, and is not stored; expanding
 *      lists A, B, C and the row keeps showing B; folding it again too.
 *   6. A saved Observer sort is kept: expanding lists C first and heads with
 *      it, as before #1547.
 *   4. 375x560 touch: a tap on the grouped row shows B, the header the row
 *      shows, in the bottom sheet; the sheet does not scroll sideways.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1547-observation-order-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1547-observation-order.sql';
const TX_ID = 1547000;
const DESK = { width: 1280, height: 800 };
const PHONE = { width: 375, height: 560 };
const TABLET = { width: 768, height: 1024 };
// observers.rowid → observer id in the fixture.
const OBSERVER = {
  A: 'D5EF2ED77CEABCB22082F8794D5F9D89F2257E70533863E924DEBE6EBDDA312A',
  B: '1E598D0F11783A33C04D701FF3151FD8D8C0A96686D88267DF70993F59EF760C',
  C: 'EE550DE547D7B94848A952C98F585881FCF946A128E72905E95517475F83CFB1',
};
const POLL = { timeout: 15000, polling: 100 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function getJSON(base, url, init) {
  const r = await fetch(base + url, init);
  assert.equal(r.status, 200, url);
  return r.json();
}

// The two later observations, written as the ingestor writes them.
function hearLater(db) {
  const now = Math.floor(Date.now() / 1000);
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input:
    `INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp)
       VALUES (${TX_ID}, 2, 'rx', 6, -90, '["72","71"]', ${now - 280});
     INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp)
       VALUES (${TX_ID}, 3, 'rx', 2, -110, '["73"]', ${now - 299});` });
}

// Starts the server again on the database and config the harness made.
async function restart(serverBin, dir, base) {
  const port = new URL(base).port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', path.join(dir, 'fixture.db'), '-public', path.join(__dirname, 'public'), '-port', port],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') } });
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
  throw new Error('server restart timed out: ' + log);
}

// Every answer that lists the packet's observations, as observer letters.
async function answers(base) {
  const letter = id => Object.keys(OBSERVER).find(k => OBSERVER[k] === id) || id;
  const d = await getJSON(base, '/api/packets/' + TX_ID);
  const hash = d.packet.hash;
  const batch = await getJSON(base, '/api/packets/observations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes: [hash] }) });
  const list = await getJSON(base, '/api/packets?expand=observations&limit=200');
  const expanded = list.packets.find(p => p.hash === hash);
  const grouped = (await getJSON(base, '/api/packets?groupByHash=true&limit=200')).packets.find(p => p.hash === hash);
  return {
    hash,
    ids: d.observations.map(o => o.id),
    detail: d.observations.map(o => letter(o.observer_id)),
    batch: batch.results[hash].map(o => letter(o.observer_id)),
    expand: expanded ? expanded.observations.map(o => letter(o.observer_id)) : null,
    header: grouped ? letter(grouped.observer_id) : null,
  };
}

async function newPage(browser, viewport, touch, obsSort) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript((sort) => {
    if (sessionStorage.getItem('e2e1547')) return;
    sessionStorage.setItem('e2e1547', '1');
    if (sort) localStorage.setItem('meshcore-obs-sort', sort);
    localStorage.setItem('meshcore-theme', 'light');
    localStorage.setItem('meshcore-user-level', 'experienced');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, obsSort || '');
  await pinPacketsTimeWindow(context);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(300);
  try { await page.screenshot({ path: path.join(SHOTS, '1547-' + name + '.png') }); }
  catch (e) { console.log('    (screenshot ' + name + ' skipped: ' + e.message.split('\n')[0] + ')'); }
}

// The detail's observations table: its rows' ids and the current one.
async function detailObs(page, scope) {
  await page.waitForFunction(s => document.querySelector(s + ' .detail-obs-row.observation-current'), scope, POLL);
  return page.evaluate(s => ({
    ids: [...document.querySelectorAll(s + ' .detail-obs-row')].map(r => Number(r.dataset.obsId)),
    current: Number(document.querySelector(s + ' .detail-obs-row.observation-current').dataset.obsId),
  }), scope);
}

async function waitRows(page) {
  await page.waitForSelector('#pktLeft[data-loaded="true"]', { timeout: 15000 });
}

// What the grouped row shows (its observer and path cells) and its children.
async function groupRow(page, hash) {
  return page.evaluate(h => {
    const tr = document.querySelector('#pktBody tr[data-hash="' + h + '"]');
    return {
      observer: tr.querySelector('.col-observer').dataset.filterValue,
      path: tr.querySelector('.col-path').textContent.trim(),
      expanded: tr.classList.contains('expanded'),
      children: [...document.querySelectorAll('#pktBody tr.group-child')].map(c => Number(c.dataset.id)),
    };
  }, hash);
}

// Clicks the row's caret and waits until its expanded state is `open`.
// Expanding opens the detail; where it is a slide-over (768 px), Escape
// closes it first, as a user closes it to reach the list.
async function toggleRow(page, hash, open) {
  if (await page.$('.slide-over-backdrop[data-state="open"]')) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.slide-over-backdrop[data-state="open"]'), null, POLL);
  }
  await page.click('#pktBody tr[data-hash="' + hash + '"] td.col-expand');
  await page.waitForFunction(([h, o]) => {
    const tr = document.querySelector('#pktBody tr[data-hash="' + h + '"]');
    return tr && tr.classList.contains('expanded') === o &&
      (!o || document.querySelectorAll('#pktBody tr.group-child').length > 0);
  }, [hash, open], POLL);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1547-'));
  let srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  let ids = null, hash = null;
  try {
    let running = null;
    await step('API while running: the later observations are taken in live and listed A, B, C', async () => {
      hearLater(path.join(dir, 'fixture.db'));
      for (let n = 0; n < 150; n++) {
        running = await answers(srv.base);
        if (running.ids.length === 3 && running.expand && running.expand.length === 3) break;
        await delay(100);
      }
      assert.equal(running.ids.length, 3, 'live ingest took both observations: ' + JSON.stringify(running));
      assert.deepEqual([running.detail, running.batch, running.expand], [['A', 'B', 'C'], ['A', 'B', 'C'], ['A', 'B', 'C']]);
      assert.equal(running.header, 'B', 'the longest path heads the row');
      assert.ok(running.ids[0] < running.ids[1] && running.ids[1] < running.ids[2], 'ids follow arrival: ' + running.ids);
    });

    await stop(srv.child);
    srv = await restart(serverBin, dir, srv.base);

    await step('API after a restart: the same order and header as before it', async () => {
      const after = await answers(srv.base);
      assert.deepEqual(after, running, 'after the restart');
      ids = after.ids; hash = after.hash;
    });

    for (const [vp, touch, sheet] of [[DESK, false, '#pktRight'], [PHONE, true, '#mobileDetailSheet']]) {
      const label = vp.width + 'x' + vp.height + (touch ? ' touch' : '');
      await step(label + ': #/packets/{hash} without obs shows A, the first heard, and lists A, B, C', async () => {
        const page = await newPage(browser, vp, touch);
        try {
          await page.goto(srv.base + '/#/packets/' + hash);
          const got = await detailObs(page, sheet);
          assert.deepEqual(got, { ids, current: ids[0] });
          await shot(page, (touch ? 'phone' : 'desk') + '-deeplink');
          await page.goto(srv.base + '/#/packets/' + hash + '?obs=' + ids[2]);
          await page.reload();
          assert.equal((await detailObs(page, sheet)).current, ids[2], 'obs= wins');
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
    }

    await step('1280x800: a click on the grouped row shows the observation the row heads with', async () => {
      const page = await newPage(browser, DESK, false);
      try {
        await page.goto(srv.base + '/#/packets');
        await waitRows(page);
        const row = page.locator('#pktBody tr[data-hash="' + hash + '"]').first();
        await row.click();
        const got = await detailObs(page, '#pktRight');
        // First heard (the default) keeps the row on B, the longest path;
        // the detail follows the row.
        assert.equal(got.current, ids[1], 'the detail shows B, the observation the expanded row heads with');
        assert.deepEqual(got.ids, ids, 'the detail lists A, B, C');
        assert.match(page.url(), new RegExp('obs=' + ids[1]));
        await shot(page, 'desk-row');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });

    await step('1280x800: with Group by Hash off, a click on C\'s flat row shows C', async () => {
      const page = await newPage(browser, DESK, false);
      try {
        await page.goto(srv.base + '/#/packets');
        await waitRows(page);
        await page.click('#fGroup');
        await page.waitForSelector('#pktBody tr[data-id="' + ids[2] + '"]', { timeout: 15000 });
        await page.click('#pktBody tr[data-id="' + ids[2] + '"]');
        const got = await detailObs(page, '#pktRight');
        assert.equal(got.current, ids[2]);
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });

    for (const vp of [TABLET, DESK]) {
      const label = vp.width + 'x' + vp.height;
      await step(label + ': with nothing saved the sort is First heard, also after a reload; expand and fold keep the row on B', async () => {
        const page = await newPage(browser, vp, false);
        try {
          await page.goto(srv.base + '/#/packets');
          for (const run of ['first load', 'after a reload']) {
            await waitRows(page);
            assert.equal(await page.$eval('#fObsSort', e => e.value), 'first-heard', run + ': dropdown');
            assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-obs-sort')), null, run + ': nothing stored');
            const folded = await groupRow(page, hash);
            await toggleRow(page, hash, true);
            const open = await groupRow(page, hash);
            assert.deepEqual(open.children, ids, run + ': the children are listed A, B, C');
            assert.deepEqual([open.observer, open.path], [folded.observer, folded.path], run + ': expanding keeps the observation the row shows');
            if (run === 'first load') await shot(page, label + '-first-heard-open');
            await toggleRow(page, hash, false);
            const again = await groupRow(page, hash);
            assert.deepEqual([again.observer, again.path], [folded.observer, folded.path], run + ': folding keeps it too');
            // A fresh load of the list, as after a restart of the browser.
            if (run === 'first load') { await page.goto(srv.base + '/#/packets'); await page.reload(); }
          }
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
    }

    await step('1280x800: a saved Observer sort is kept and heads the expanded row with C', async () => {
      const page = await newPage(browser, DESK, false, 'observer');
      try {
        await page.goto(srv.base + '/#/packets');
        await waitRows(page);
        assert.equal(await page.$eval('#fObsSort', e => e.value), 'observer');
        await toggleRow(page, hash, true);
        const open = await groupRow(page, hash);
        assert.equal(open.children[0], ids[2], 'C, the earliest clock, first: ' + open.children);
        assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-obs-sort')), 'observer');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });

    await step('375x560 touch: a tap on the grouped row shows B, the header it shows, in the sheet', async () => {
      const page = await newPage(browser, PHONE, true);
      try {
        await page.goto(srv.base + '/#/packets');
        await waitRows(page);
        const sel = '#pktBody tr[data-hash="' + hash + '"]';
        await page.waitForSelector(sel, { timeout: 15000 });
        await tapWhenSettled(page, sel, { minHeight: 24 }); // a list row, not a control
        const got = await detailObs(page, '#mobileDetailSheet');
        assert.equal(got.current, ids[1], 'B, the longest path');
        assert.deepEqual(got.ids, ids);
        const sc = await page.$eval('#mobileDetailSheet .mobile-sheet-content', e => [e.scrollWidth, e.clientWidth]);
        assert.ok(sc[0] <= sc[1], 'the sheet does not scroll sideways: ' + sc);
        await shot(page, 'phone-row');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
  }

  console.log('\n#1547 observation order E2E: ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
