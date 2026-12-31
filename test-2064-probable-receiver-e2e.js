#!/usr/bin/env node
/**
 * E2E (#2064): Analytics › Requests › Asked the most, the Probable node
 * column, on a real Go server of its own.
 *
 * The server (CORESCOPE_SERVER_BIN) runs on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), prepared by CI or not,
 * with every packet deleted and then seeded with
 * test-fixtures/seed-2064-probable-receiver.sql, with E2E Probable Echo on
 * nodeBlacklist. The server builds the neighbour graph and the request
 * counters itself; nothing is mocked. Nothing leaves the machine.
 *
 * Asserts, at 1280x800 (mouse), 375x560 and 360x640 (touch), each in light
 * and dark, from a cold start by real taps:
 *   1. row 88: "probably E2E Probable Alpha, E2E Probable Bravo or E2E
 *      Probable Charlie on the Old Hill Farm Road Mast Site (56 characters)
 *      · 60 of 160 (38%)": on desktop in its own column after the counted
 *      ones, the lead word muted, each name a link; on a phone (640 px and
 *      below) no fifth column but a line of its own under the row, across
 *      the table, "Probable node: ...", so that names do not break inside
 *      words; 70 requests through a hop next to the blocked node count as
 *      nothing (dropping the blocked node from the set would name Alpha
 *      alone with 100, keeping it would name it with Alpha for 70);
 *   2. rows 8a (15 requests, below 20) and 8b (25 of about 300, below 10%):
 *      "—" on desktop, nothing drawn on a phone;
 *   3. the intro says in text that most requests cannot be tied to a node
 *      and explains the column (no tooltip needed), the blocked node's
 *      name and key are nowhere on the page or in the answer;
 *   4. the guess is italic with a dashed edge, the Nodes list is not; a
 *      60-character name without a space stays inside the line;
 *   5. sorting and rprefix keep the line right after its row and share its
 *      mark; the line does not squeeze Nodes with this prefix;
 *   6. every text of the guess has a contrast of 4.5:1 (light and marked
 *      is the site's link colour on the #2063 mark, 4.24:1, and only
 *      reported);
 *   7. Who asks the most, Asks most: "88 · 160 requests to the prefix of …";
 *   8. no sideways scroll, the cell inside the viewport;
 *   9. the node page and /api/nodes/{pk}/requests carry no guess.
 *
 * Mutants this suite must catch (see the PR): the floor removed, a set
 * with a blocked key named by its visible part, the line not drawn, and its
 * colspan counting the hidden columns.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-2064-probable-receiver-e2e.js
 * Optional: E2E_PORT_BASE (default 17964) is the first port tried;
 * E2E_FIXTURE_DB the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
if (!process.env.E2E_PORT_BASE) process.env.E2E_PORT_BASE = '17964';
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');
const { openFromNav } = require('./tests/e2e-nav');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
const ALPHA = '88e2064a00000000000000000000000000000000000000000000000000000001';
const ECHO = '88e2064e0000000000000000000000000000000000000000000000000000000e';
// 56 characters: names this long must stay inside the table on a phone (F11).
const CHARLIE = 'E2E Probable Charlie on the Old Hill Farm Road Mast Site';
const GROUP = 'probably E2E Probable Alpha, E2E Probable Bravo or E2E Probable Charlie on the Old Hill Farm Road Mast Site · 60 of 160 (38%)';
const flat = s => String(s || '').replace(/\s+/g, ' ').trim();

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  // The suite's own packet state, whatever the fixture looks like: CI runs
  // prepare-e2e-fixture.sh on the file first, and its seeds add packets
  // (some with negative ids) that the server never loads, so it could not
  // prove the period counted. Nodes and observers stay; every packet goes,
  // and the seed adds the only ones this suite counts.
  const sql = (input) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input, stdio: ['pipe', 'pipe', 'pipe'] });
  sql('DELETE FROM observations; DELETE FROM transmissions;');
  sql(fs.readFileSync(path.join(ROOT, 'test-fixtures/seed-2064-probable-receiver.sql')));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, nodeBlacklist: [ECHO] }));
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

// The answer once the neighbour graph is built (the first build follows
// the load): row 88 has an entry, or 30 s have passed.
async function settledAnswer(base) {
  let last;
  for (let n = 0; n < 150; n++) {
    const r = await fetch(base + '/api/analytics/requests');
    last = await r.text();
    const row = (JSON.parse(last).receivers.rows || []).find(x => x.prefix === '88');
    if (row && row.probableReceiver) return { body: last, json: JSON.parse(last) };
    await delay(200);
  }
  return { body: last, json: JSON.parse(last) };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-2064-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  console.log('#2064 probable receiver E2E on ' + srv.base);
  try {
    const { body, json } = await settledAnswer(srv.base);
    await step('API: one entry per row, the floor and the blocked twin', async () => {
      const rows = Object.fromEntries(json.receivers.rows.map(r => [r.prefix, r]));
      assert.equal(json.coverageHours, json.windowDays * 24, 'the seeded period is counted');
      assert.equal(rows['88'].requests, 160);
      assert.deepEqual(rows['88'].probableReceiver && rows['88'].probableReceiver.nodes.map(n => n.name),
        ['E2E Probable Alpha', 'E2E Probable Bravo', CHARLIE], 'row 88: ' + JSON.stringify(rows['88'].probableReceiver));
      assert.equal(rows['88'].probableReceiver.requests, 60);
      assert.equal(rows['8a'].requests, 15);
      assert.equal(rows['8a'].probableReceiver, undefined, '15 requests are below the floor');
      // 25 requests point to one node, and 25 is below 10% of the row.
      assert(rows['8b'].requests > 250, '8b: ' + rows['8b'].requests);
      assert.equal(rows['8b'].probableReceiver, undefined, '25 of ' + rows['8b'].requests + ' is below 10%');
      assert(!body.includes(ECHO) && !body.includes('E2E Probable Echo'), 'the blocked node is in the answer');
    });
    await step('API: never on a node page', async () => {
      const r = await fetch(srv.base + '/api/nodes/' + ALPHA + '/requests');
      assert.equal(r.status, 200);
      const t = await r.text();
      assert(!t.includes('probableReceiver'), t);
    });

    for (const view of [
      { name: '1280x800 light, mouse', viewport: { width: 1280, height: 800 }, theme: 'light' },
      { name: '1280x800 dark, mouse', viewport: { width: 1280, height: 800 }, theme: 'dark' },
      { name: '375x560 light, touch', viewport: { width: 375, height: 560 }, theme: 'light', isMobile: true, hasTouch: true },
      { name: '375x560 dark, touch', viewport: { width: 375, height: 560 }, theme: 'dark', isMobile: true, hasTouch: true },
      { name: '360x640 light, touch', viewport: { width: 360, height: 640 }, theme: 'light', isMobile: true, hasTouch: true },
      { name: '360x640 dark, touch', viewport: { width: 360, height: 640 }, theme: 'dark', isMobile: true, hasTouch: true },
    ]) {
      const phone = view.viewport.width <= 640;
      const ctx = await browser.newContext({ viewport: view.viewport, isMobile: !!view.isMobile, hasTouch: !!view.hasTouch });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, r => r.abort());
      await ctx.addInitScript(theme => {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }, view.theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(15000);
      const press = sel => view.hasTouch ? page.locator(sel).first().tap() : page.locator(sel).first().click();
      const shot = async name => {
        if (!SHOTS) return;
        fs.mkdirSync(SHOTS, { recursive: true });
        const table = page.locator('.req-an-table[data-table="receivers"]');
        await table.scrollIntoViewIfNeeded();
        // The fixed bottom nav would cover the end of a tall table.
        const hidden = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => getComputedStyle(e).position === 'fixed').map(e => { const v = e.style.visibility; e.style.visibility = 'hidden'; return [e, v]; }).length);
        const box = await table.boundingBox();
        const scroll = await page.evaluate(() => window.scrollY);
        await page.screenshot({ path: path.join(SHOTS, `2064-${name}-${view.viewport.width}-${view.theme}.png`), fullPage: true,
          clip: { x: Math.max(0, box.x - 4), y: box.y + scroll - 4, width: Math.min(view.viewport.width, box.width + 8), height: box.height + 8 } });
        await page.evaluate(() => [...document.querySelectorAll('body *')].forEach(e => { if (e.style.visibility === 'hidden') e.style.visibility = ''; }));
        void hidden;
      };
      // The row and, on a phone, its guess line.
      const guessLine = () => page.locator('tr[data-prefix="88"] + tr.req-an-guess-row');
      try {
        await step(view.name + ': cold taps to Asked the most, row 88 names the group', async () => {
          await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => window.MeshConfigReady !== undefined);
          await page.evaluate(() => window.MeshConfigReady);
          if (await page.locator('[data-bottom-nav-tab="more"]').isVisible()) {
            await press('[data-bottom-nav-tab="more"]');
            await press('[data-bottom-nav-more-route="analytics"]');
          } else {
            await openFromNav(page, 'analytics');
          }
          await press('#analyticsTabs [data-tab="requests"]');
          await page.waitForSelector('.req-an-table');
          await press('.req-an-switch-btn[data-table="receivers"]');
          await page.waitForSelector('.req-an-table[data-table="receivers"]');
          const heads = await page.locator('.req-an-table thead th').evaluateAll(ths => ths.filter(t => t.getClientRects().length).map(t => t.dataset.col));
          const hrefs = ['#/nodes/' + ALPHA + '?section=node-requests'];
          if (phone) {
            // No fifth narrow column: the guess is a line of its own.
            assert(!heads.includes('probable') && heads.length === 4, 'columns on a phone: ' + heads);
            const line = guessLine();
            assert(await line.isVisible(), 'the line under row 88');
            assert.equal(flat(await line.textContent()), GROUP.replace(/^probably /, 'Probable node: '));
            assert(flat(await line.textContent()).startsWith('Probable node:'));
            assert.equal(await line.locator('a').count(), 3);
            assert.equal(await line.locator('a').first().getAttribute('href'), hrefs[0]);
            assert.equal(await line.evaluate(tr => [tr, ...tr.querySelectorAll('*')].filter(e => e.title).length), 0, 'no tooltip text');
            // The line must not add columns: Nodes with this prefix keeps its width.
            const nodesTh = await page.locator('.req-an-table[data-table="receivers"] th[data-col="nodes"]').boundingBox();
            assert(nodesTh.width >= 80, 'Nodes with this prefix is ' + nodesTh.width + ' px wide');
            // Across the whole table, so that names have its full width.
            const [cellBox, tableBox] = await Promise.all([line.locator('td').boundingBox(), page.locator('.req-an-table[data-table="receivers"]').boundingBox()]);
            assert(Math.abs(cellBox.width - tableBox.width) <= 1.5 && Math.abs(cellBox.x - tableBox.x) <= 1.5, 'line ' + JSON.stringify(cellBox) + ' table ' + JSON.stringify(tableBox));
          } else {
            assert.equal(heads[heads.length - 1], 'probable', 'its own column after the counted ones: ' + heads);
            assert(!(await guessLine().isVisible()), 'no second line on desktop');
            const cell = page.locator('tr[data-prefix="88"] td[data-col="probable"]');
            await cell.scrollIntoViewIfNeeded();
            assert(await cell.isVisible(), 'the column is shown');
            assert.equal(flat(await cell.textContent()), GROUP);
            assert.equal(await cell.locator('.req-an-guess').textContent(), 'probably ');
            assert.equal(await cell.locator('a').count(), 3);
            assert.equal(await cell.locator('a').first().getAttribute('href'), hrefs[0]);
            assert.equal(await cell.evaluate(td => [td, ...td.querySelectorAll('*')].filter(e => e.title).length), 0, 'no tooltip text');
            const box = await cell.boundingBox();
            assert(box && box.x >= 0 && box.x + box.width <= view.viewport.width + 0.5, 'cell outside the viewport ' + JSON.stringify(box));
          }
        });
        await step(view.name + ': below the floor reads "—" on desktop and draws nothing on a phone', async () => {
          for (const p of ['8a', '8b']) {
            if (phone) {
              assert.equal(await page.locator(`tr[data-prefix="${p}"] td[data-col="probable"]`).isVisible(), false, p + ': no column');
              assert.equal(await page.locator(`tr[data-prefix="${p}"] + tr.req-an-guess-row`).count(), 0, p + ': no line');
            } else {
              assert.equal(flat(await page.locator(`tr[data-prefix="${p}"] td[data-col="probable"]`).textContent()), '—', p);
            }
          }
          assert.equal(await page.locator('.req-an-guess-row').count(), 1, 'only row 88 has a line');
        });
        await step(view.name + ': the intro explains it in text; no blocked node; no sideways scroll', async () => {
          const note = page.locator('.req-an-probable-note');
          assert(await note.isVisible());
          assert.match(flat(await note.textContent()), /^Most requests cannot be tied to a node: they came by flood or were heard without their route\. Probable node/);
          const html = await page.content();
          assert(!html.includes(ECHO) && !html.includes('E2E Probable Echo'), 'the blocked node is on the page');
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.equal(over, 0, 'sideways scroll');
          await shot('rows-88-and-dash');
        });
        await step(view.name + ': the guess looks different from the Nodes list, and its names do not break inside words', async () => {
          const style = await page.evaluate(isPhone => {
            const guess = isPhone ? document.querySelector('tr[data-prefix="88"] + tr.req-an-guess-row td')
              : document.querySelector('tr[data-prefix="88"] td[data-col="probable"]');
            const nodes = document.querySelector('tr[data-prefix="88"] td[data-col="nodes"]');
            const g = getComputedStyle(guess), n = getComputedStyle(nodes);
            return { gItalic: g.fontStyle, nItalic: n.fontStyle, gBorder: g.borderLeftStyle, nBorder: n.borderLeftStyle, nodesLinks: nodes.querySelectorAll('a').length };
          }, phone);
          assert.equal(style.gItalic, 'italic'); assert.equal(style.nItalic, 'normal');
          assert.equal(style.gBorder, 'dashed'); assert.notEqual(style.nBorder, 'dashed');
          if (phone) {
            // The line wraps at spaces only: forcing no break inside words
            // (the normal rule) does not change its height. A name of 56
            // characters with spaces is in the group.
            const same = await page.evaluate(() => {
              const td = document.querySelector('tr[data-prefix="88"] + tr.req-an-guess-row td');
              const before = td.getBoundingClientRect().height;
              td.style.overflowWrap = 'normal'; td.style.wordBreak = 'normal';
              const after = td.getBoundingClientRect().height;
              td.style.overflowWrap = ''; td.style.wordBreak = '';
              return { before, after, over: td.scrollWidth - td.clientWidth };
            });
            assert.equal(same.before, same.after, 'a name broke inside a word: ' + JSON.stringify(same));
            assert(same.over <= 0, 'the line scrolls sideways: ' + JSON.stringify(same));
            // One name of 60 characters with no space at all stays inside.
            const long = await page.evaluate(() => {
              const td = document.querySelector('tr[data-prefix="88"] + tr.req-an-guess-row td');
              const bdi = td.querySelector('a bdi');
              const keep = bdi.textContent;
              bdi.textContent = 'E2E_Probable_Charlie_Old_Hill_Farm_Road_Mast_Site_0123456789ab';
              const r = { len: bdi.textContent.length, tdOver: td.scrollWidth - td.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
              bdi.textContent = keep;
              return r;
            });
            assert(long.len >= 60 && long.tdOver <= 0 && long.page <= 0, 'an unbroken name overflows: ' + JSON.stringify(long));
          } else {
            const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            assert.equal(over, 0, 'sideways scroll with the 56-character name');
          }
          // Reported, not asserted (the Nodes column is not redesigned here):
          // whether the Nodes with this prefix cell can be read.
          const nodesCell = await page.evaluate(() => {
            const td = document.querySelector('tr[data-prefix="88"] td[data-col="nodes"]');
            const before = td.getBoundingClientRect().height, w = td.getBoundingClientRect().width;
            td.style.overflowWrap = 'normal';
            const after = td.getBoundingClientRect().height;
            td.style.overflowWrap = '';
            return { width: Math.round(w), height: Math.round(before), brokenInsideWords: before !== after };
          });
          console.log('    info: Nodes with this prefix at ' + view.viewport.width + ': ' + JSON.stringify(nodesCell));
        });
        await step(view.name + ': sorting and rprefix keep the line with its row', async () => {
          const order = () => page.evaluate(() => [...document.querySelectorAll('.req-an-table[data-table="receivers"] tbody tr')].map(tr => tr.dataset.prefix || 'LINE').join(','));
          assert.equal(await order(), '8b,88,LINE,8a', 'by requests, most first');
          await press('.req-an-table th[data-col="prefix"] .req-an-sort');
          assert.equal(await order(), '88,LINE,8a,8b', 'by prefix, ascending');
          await press('.req-an-table th[data-col="prefix"] .req-an-sort');
          assert.equal(await order(), '8b,8a,88,LINE', 'by prefix, descending');
          await press('.req-an-table th[data-col="requests"] .req-an-sort');
          assert.equal(await order(), '8b,88,LINE,8a', 'by requests, most first again');
          const sibling = await page.evaluate(() => document.querySelector('tr[data-prefix="88"]').nextElementSibling.className);
          assert.equal(sibling, 'req-an-guess-row');
          // A link to row 88 marks it, and its line shares the mark.
          await page.goto(srv.base + '/#/analytics?tab=requests&rtable=receivers&rprefix=88');
          await page.waitForSelector('tr.req-an-hit[data-prefix="88"]');
          const hit = await page.evaluate(() => {
            const row = document.querySelector('tr.req-an-hit[data-prefix="88"]');
            const line = row.nextElementSibling;
            const rect = e => e.getBoundingClientRect();
            return { line: line.className, bgRow: getComputedStyle(row.querySelector('td[data-col="top"]')).backgroundColor,
              bgLine: getComputedStyle(line.querySelector('td')).backgroundColor,
              hidden: getComputedStyle(line).display === 'none', inView: rect(row).top >= 0 && rect(row).bottom <= innerHeight, hits: document.querySelectorAll('.req-an-hit').length };
          });
          assert.equal(hit.line, 'req-an-guess-row'); assert.equal(hit.hits, 1);
          assert.equal(hit.hidden, !phone, 'the line is shown on a phone only');
          if (phone) assert.equal(hit.bgLine, hit.bgRow, 'the line has the row\'s mark: ' + JSON.stringify(hit));
          assert(hit.inView, 'row 88 in view ' + JSON.stringify(hit));
          await shot('row-88-linked');
        });
        await step(view.name + ': the guess text has a contrast of at least 4.5:1, marked or not, with an incomplete line', async () => {
          const measure = () => page.evaluate(isPhone => {
            const parse = c => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) throw new Error('colour ' + c); const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
            const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
            const background = el => {
              const layers = [];
              for (let e = el; e; e = e.parentElement) layers.push(parse(getComputedStyle(e).backgroundColor));
              let base = { r: 255, g: 255, b: 255, a: 1 };
              for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
              return base;
            };
            const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
            const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
            const box = isPhone ? document.querySelector('tr[data-prefix="88"] + tr.req-an-guess-row td') : document.querySelector('tr[data-prefix="88"] td[data-col="probable"]');
            // An incomplete line too: its muted 12px text is the faintest.
            const sub = document.createElement('span'); sub.className = 'req-an-sub'; sub.textContent = 'Some routes could not be kept, so this may be too low.';
            box.appendChild(sub);
            const out = [];
            const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
            for (let t = walk.nextNode(); t; t = walk.nextNode()) {
              if (!t.textContent.trim()) continue;
              const e = t.parentElement;
              out.push({ text: t.textContent.trim().slice(0, 24), ratio: Math.round(ratio(parse(getComputedStyle(e).color), background(e)) * 100) / 100 });
            }
            sub.remove();
            return out;
          }, phone);
          for (const when of ['marked', 'unmarked']) {
            if (when === 'unmarked') {
              await page.goto(srv.base + '/#/analytics?tab=requests&rtable=receivers');
              await page.waitForFunction(() => !document.querySelector('tr.req-an-hit') && document.querySelector('tr[data-prefix="88"]'));
            }
            const r = await measure();
            assert(r.length >= 5, 'text found: ' + JSON.stringify(r));
            // Light and marked: the site's link colour on the #2063 mark is 4.24:1 for
            // every link of the row, the Nodes list's too; reported, not asserted here.
            if (!(when === 'marked' && view.theme === 'light')) {
              for (const x of r) assert(x.ratio >= 4.5, when + ': contrast ' + x.ratio + ' of "' + x.text + '" in ' + view.theme);
            }
            console.log('    info: lowest contrast of the guess, ' + when + ', ' + view.theme + ': ' + Math.min(...r.map(x => x.ratio)));
          }
        });
        await step(view.name + ': Asks most reads the count as the prefix\'s', async () => {
          await press('.req-an-switch-btn[data-table="senders"]');
          await page.waitForSelector('.req-an-table[data-table="senders"]');
          const items = await page.locator('tr[data-prefix="a2"] td[data-col="most"] li').allTextContents();
          assert(items.map(flat).some(t => /^88 · 160 requests to the prefix of .*E2E Probable Alpha.*\(shared prefix\)$/.test(t)), JSON.stringify(items));
          assert(items.map(flat).some(t => t === '8A · 15 requests to the prefix of E2E Probable Papa'), JSON.stringify(items));
        });
        await step(view.name + ': the node page shows no guess', async () => {
          await page.goto(srv.base + '/#/nodes/' + ALPHA + '?section=node-requests');
          await page.waitForSelector('#node-requests', { timeout: 15000 });
          await delay(500);
          const t = flat(await page.locator('#node-requests').textContent());
          assert(!/probably|Probable node|of 160/.test(t), t);
        });
        assert.deepEqual(errors, [], 'page errors');
      } finally { await ctx.close(); }
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
