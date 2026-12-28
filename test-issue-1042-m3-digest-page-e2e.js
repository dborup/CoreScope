#!/usr/bin/env node
/* Issue #1042 M3 — Tools › Network Digest for one Danish area.
 *
 * The suite starts its own Go server (CORESCOPE_SERVER_BIN) on a migrated
 * copy of the CI fixture with test-fixtures/seed-1042-m3-digest.sql applied:
 * the fixture has no node inside Denmark and only May 2026 timestamps, so
 * the seed puts nodes in two landsdele (Østjylland 218546, Fyn 218540) with
 * timestamps relative to the run: new nodes, a name and a role change, a
 * repeater and a room gone quiet, a phone gone quiet (counted only), a
 * repeater moved to inactive_nodes, a hidden repeater (hiddenNamePrefixes),
 * an observer missing for a day whose name has markup, and packets relayed
 * by two repeaters in the last hour. Nothing is answered by Playwright
 * except /api/config/dagi in the DAGI-off case.
 *
 * CI freshens and seeds e2e-fixture.db before the shards run (deploy.yml),
 * which changes the fixture's own numbers (new nodes, nodes without a
 * position). So no expected value comes from the fixture (#1216 F1): every
 * tile, count and list the page draws is compared with the answer the page
 * itself got from this server run, and the seed's story is checked in that
 * answer, by the seed's "E2E " names and as floors on the counts.
 *
 *  1. 375x560 with touch, light and dark, cold start on the digest, real
 *     taps only: the area trigger opens the sheet, a pick of Østjylland puts
 *     landsdel=218546 in the URL and asks once for it, the tiles change
 *     (national and scoped), the scope line, the three sections
 *     (passed on labelled "24 h"), no hidden node, the observer's name as
 *     text, 44 px rows, no sideways scroll; a tap on a gone-quiet node opens
 *     its page and Back returns to the scoped digest.
 *  2. 1280x800, light and dark, cold load of a deep link with window, origin
 *     and scope: the tabs, one request with all three, the origin note.
 *  3. 1280x800: the popover picker (Fyn), and the window tab in the URL
 *     surviving a node page and Back; forward again.
 *  4. 1280x800: Analytics › Areas (DAGI) of Østjylland links to its digest.
 *  5. A real copy of a kommune share link on each viewport and theme
 *     opens the same area, using the default window and origin; the button
 *     is named apart from the area control's Share (#1781 N3).
 *  5a. #1781 F1: at 375x560 (touch) and 1280x800, with a saved area, a
 *     kommune, landsdel, region and whole-network link each show the
 *     link's area on open and reload, never change the saved area, and the
 *     saved area applies again after leaving; an area the visitor picks on
 *     the page is saved as usual.
 *  5b. #1781 F4: on a second server with share.digest off, the link gets
 *     the site's own preview and Copy link copies the page's own link.
 *  6. An unknown code is never sent and leaves the URL; DAGI off hides the
 *     control and drops the param, and the national digest is drawn.
 *
 * Run (from the repo root):
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1042-m3-digest-page-e2e.js
 * Optional: E2E_PORT_BASE (default 13900), E2E_FIXTURE_DB, SCREENSHOT_DIR.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');
const { tapWhenSettled } = require('./tests/e2e-tap');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1042-m3-digest.sql';
const OST = '218546';
const FYN = '218540';
const QUIET_RPTR = '7410420300000000000000000000000000000000000000000000000000000004';
const OBS_NAME = 'E2E <b>Aarhus</b> Obs';
const DIGEST_API = /\/api\/analytics\/network-digest\?/;
const isSeed = (name) => /^E2E /.test(name);
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1042-m3-'));
  const srv = await startServer(serverBin, dir, undefined, SEED, { hiddenNamePrefixes: ['🚫'], share: { digest: { enabled: true } } });
  const BASE = srv.base;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1042 M3 regional Network Digest on ${BASE} ===\n`);
  const errors = [];

  // The DAGI pass publishes the busiest list in the background, after the
  // first traffic walk (#1782; it retries every 10 s until the resolver is
  // up): wait for it so every case sees the same answer.
  for (let n = 0; ; n++) {
    const r = await (await fetch(BASE + '/api/analytics/network-digest?landsdel=' + OST)).json();
    const names = r.busiestRepeaters ? r.busiestRepeaters.repeaters.map((x) => x.name) : [];
    if (names.includes('E2E Aarhus Busy One') && names.includes('E2E Aarhus Busy Two')) break;
    assert(n < 300, 'the DAGI pass never ranked the seeded repeaters: ' + JSON.stringify(r.busiestRepeaters));
    await delay(200);
  }

  async function cold(viewport, touch, theme) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, theme || 'light');
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const reqs = [];
    page.on('request', (r) => { if (DIGEST_API.test(r.url())) reqs.push(r.url()); });
    // The answers the page got, to compare what it draws with (F1).
    const answers = [];
    page.on('response', (r) => {
      if (DIGEST_API.test(r.url()) && r.ok()) answers.push({ url: r.url(), json: r.json().catch(() => null) });
    });
    return { ctx, page, reqs, answers };
  }
  // Viewport shots only: a fullPage screenshot drops Playwright's touch
  // emulation (pointer: coarse turns false), which shrinks every touch
  // target after it.
  async function shot(page, name) {
    if (!SHOTS) return;
    // Not mid-way through the page's fade-in.
    await page.evaluate(() => Promise.all(document.getAnimations()
      .filter((a) => a.effect && a.effect.getComputedTiming().endTime !== Infinity)
      .map((a) => a.finished.catch(() => {}))));
    await page.screenshot({ path: path.join(SHOTS, '1042-m3-' + name + '.png'), fullPage: false });
  }
  async function shotSections(page, name) {
    if (!SHOTS) return;
    await page.evaluate(() => document.getElementById('network-digest-sections').scrollIntoView({ block: 'start' }));
    await shot(page, name);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  const hash = (page) => page.evaluate(() => location.hash);
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  const tileValue = (page, label) => page.evaluate((l) => {
    const c = Array.from(document.querySelectorAll('#network-digest-content .stat-card')).find((e) => e.querySelector('.stat-label').textContent.trim() === l);
    return c ? c.querySelector('.stat-value').textContent : null;
  }, label);
  const sectionNames = (page, kind) => page.evaluate((k) => Array.from(document.querySelectorAll('[data-section="' + k + '"] .network-digest-name')).map((a) => a.textContent), kind);
  const scopeText = (page) => page.evaluate(() => document.getElementById('network-digest-scope').textContent);
  const drawn = (page) => page.waitForSelector('[data-section="gone-quiet"]', { state: 'visible' });
  // The newest answer to a request ending in `query` (window=…&origin=…
  // [&dagi]), once its body is in.
  async function answer(answers, query) {
    for (let n = 0; ; n++) {
      const a = answers.filter((x) => x.url.endsWith('/api/analytics/network-digest?' + query)).pop();
      const json = a && await a.json;
      if (json) return json;
      assert(n < 200, 'no answer to ' + query + ': ' + answers.map((x) => x.url).join(' '));
      await delay(50);
    }
  }
  // A tile as the page draws it from the answer: the value, "+" if capped.
  const tileOf = (a, field, capped) => String(a[field]) + (a[capped] ? '+' : '');
  async function assertTiles(page, a, fields) {
    for (const [label, field, capped] of fields) {
      assert.equal(await tileValue(page, label), tileOf(a, field, capped), label);
    }
  }
  const TILE_NEW = ['New Nodes', 'newNodes', 'newNodesCapped'];
  const TILE_ROLE = ['Role Changes', 'roleChanges', 'changesCapped'];
  const TILE_NAME = ['Name Changes', 'nameChanges', 'changesCapped'];
  // The scope line: the area's name, then the answer's unpositioned count.
  function scopeLine(name, a) {
    const n = Number(a.unpositioned) || 0;
    return 'Landsdel: ' + name + (n > 0 ? (n === 1 ? '1 node has' : n + ' nodes have') + ' no position, so no area includes ' + (n === 1 ? 'it' : 'them') + '.' : '');
  }
  async function scopedTo(page, name, answers, query) {
    const a = await answer(answers, query);
    await page.waitForFunction((t) => (document.getElementById('network-digest-scope') || {}).textContent === t, scopeLine(name, a));
    return a;
  }
  // Each section lists the answer's names in its order; the seed's names
  // among them are exactly `seed` (no other source writes "E2E " names).
  async function assertSection(page, kind, list, seed) {
    const shown = await sectionNames(page, kind);
    assert.equal(shown.length, list.length, kind + ': ' + shown);
    assert.deepEqual(shown.filter(isSeed), seed, kind);
    assert.deepEqual(list.map((x) => x.name).filter(isSeed), seed, kind + ' (answer)');
  }

  const OST_QUERY = 'window=7d&origin=all&landsdel=' + OST;
  async function assertOstjylland(page, answers, query) {
    const a = await scopedTo(page, 'Østjylland', answers, query || OST_QUERY);
    await drawn(page);
    // The seed's floor: one new node and one name change in Østjylland.
    assert(a.newNodes >= 1 && a.nameChanges >= 1, JSON.stringify(a));
    await assertTiles(page, a, [TILE_NEW, TILE_NAME]);
    const q = a.goneQuiet;
    await assertSection(page, 'gone-quiet', q.nodes, ['E2E Aarhus Quiet Room', 'E2E Aarhus Quiet Rptr', 'E2E Aarhus Moved Away']);
    assert(q.repeaters >= 2 && q.rooms >= 1 && q.companions >= 1, JSON.stringify(q));
    const quiet = await page.evaluate(() => document.querySelector('[data-section="gone-quiet"]').textContent);
    assert(quiet.includes(plural(q.repeaters, 'repeater', 'repeaters') + ' and ' + plural(q.rooms, 'room', 'rooms') + ' went silent'), quiet);
    assert(quiet.includes(plural(q.companions, 'companion', 'companions') + ' and ' + plural(q.sensors, 'sensor', 'sensors') + ' (counted, not listed'), quiet);
    assert(/no longer in the node list/.test(quiet), 'inactive marker: ' + quiet);
    await assertSection(page, 'missing-observers', a.missingObservers.observers, [OBS_NAME]);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-section="missing-observers"] b').length), 0, 'markup from a name');
    const busiest = await page.evaluate(() => {
      const s = document.querySelector('[data-section="busiest"]');
      return { title: s.querySelector('h3').textContent, rows: Array.from(s.querySelectorAll('li')).map((li) => li.textContent) };
    });
    assert.equal(busiest.title, 'Repeaters by packets passed on (24 h)');
    const rb = a.busiestRepeaters.repeaters;
    assert.deepEqual(busiest.rows, rb.map((r, i) => (i + 1) + '.' + r.name + r.passedOn + ' passed on'));
    // #1782: ranked by passed on; relayed keeps every resolved relay hop.
    assert.deepEqual(rb.filter((r) => isSeed(r.name)).map((r) => r.name + ' ' + r.passedOn + '/' + r.relayed), ['E2E Aarhus Busy One 4/4', 'E2E Aarhus Busy Two 3/4']);
    const body = await page.evaluate(() => document.getElementById('app').textContent);
    assert(!/Hidden Quiet/.test(body), 'the hidden repeater is named');
    return a;
  }

  try {
    for (const theme of ['light', 'dark']) {
      await step(`375x560 ${theme}, cold start, real taps: pick Østjylland, read the sections, a node and Back`, async () => {
        const { ctx, page, reqs, answers } = await cold({ width: 375, height: 560 }, true, theme);
        await page.goto(BASE + '/#/tools/network-digest', { waitUntil: 'domcontentloaded' });
        await drawn(page);
        const nat = await answer(answers, 'window=7d&origin=all');
        assert(nat.newNodes >= 2 && !nat.scope, 'the seed\'s two new nodes, nationally: ' + JSON.stringify(nat));
        await assertTiles(page, nat, [TILE_NEW, TILE_ROLE, TILE_NAME]);
        assert.equal(await scopeText(page), '');
        assert(await noSideways(page, 375), 'sideways scroll, national');
        await shot(page, `phone-${theme}-1-national`);

        await tapWhenSettled(page, '#network-digest-dagi .dagi-trigger');
        await page.waitForSelector('.dagi-panel', { state: 'visible' });
        await tapWhenSettled(page, '.dagi-search');
        await page.keyboard.type('østjy', { delay: 30 });
        await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some((o) => o.offsetParent && o.querySelector('.dagi-option-label').textContent === 'Østjylland'));
        await page.evaluate(() => Array.from(document.querySelectorAll('.dagi-option')).find((o) => o.offsetParent && o.querySelector('.dagi-option-label').textContent === 'Østjylland').setAttribute('data-e2e', 'ost'));
        const before = reqs.length;
        await tapWhenSettled(page, '[data-e2e="ost"]');
        await page.waitForFunction((c) => location.hash.includes('landsdel=' + c), OST);
        const ost = await assertOstjylland(page, answers);
        const after = reqs.slice(before);
        assert.equal(after.length, 1, 'requests after the pick: ' + after.join(' '));
        assert(after[0].endsWith('/api/analytics/network-digest?window=7d&origin=all&landsdel=' + OST), after[0]);
        assert.equal(await hash(page), '#/tools/network-digest?landsdel=' + OST);
        assert(await noSideways(page, 375), 'sideways scroll, scoped');
        await shot(page, `phone-${theme}-2-ostjylland`);
        await shotSections(page, `phone-${theme}-3-sections`);
        const rowH = await page.evaluate(() => Array.from(document.querySelectorAll('.network-digest-name')).map((a) => a.getBoundingClientRect().height));
        const listed = ost.goneQuiet.nodes.length + ost.missingObservers.observers.length + ost.busiestRepeaters.repeaters.length;
        assert(rowH.length === listed && rowH.every((h) => h >= 44), 'rows under 44 px: ' + rowH);
        // #1216 N1: scrolled to the end, the last row is clear of the bottom nav.
        const clear = await page.evaluate(() => {
          const sc = document.scrollingElement;
          sc.scrollTop = sc.scrollHeight;
          const app = document.getElementById('app');
          if (app) app.scrollTop = app.scrollHeight;
          const rows = document.querySelectorAll('.network-digest-list li');
          const nav = document.querySelector('.bottom-nav');
          const r = { last: rows[rows.length - 1].getBoundingClientRect().bottom, nav: nav ? nav.getBoundingClientRect().top : innerHeight };
          sc.scrollTop = 0;
          if (app) app.scrollTop = 0;
          return r;
        });
        assert(clear.last <= clear.nav, 'the last row runs under the bottom nav: ' + JSON.stringify(clear));

        const sel = '[data-section="gone-quiet"] a[href="#/nodes/' + QUIET_RPTR + '"]';
        await tapWhenSettled(page, sel);
        await page.waitForFunction((k) => location.hash === '#/nodes/' + k, QUIET_RPTR);
        await page.waitForFunction(() => /E2E Aarhus Quiet Rptr/.test(document.getElementById('app').textContent));
        await page.goBack();
        await page.waitForFunction((c) => location.hash === '#/tools/network-digest?landsdel=' + c, OST);
        await assertOstjylland(page, answers);
        await ctx.close();
      });
    }

    for (const theme of ['light', 'dark']) {
      await step(`1280x800 ${theme}, cold deep link: window, origin and area together`, async () => {
        const { ctx, page, reqs, answers } = await cold({ width: 1280, height: 800 }, false, theme);
        await page.goto(BASE + `/#/tools/network-digest?window=30d&origin=domestic&landsdel=${OST}`, { waitUntil: 'domcontentloaded' });
        const deep = await scopedTo(page, 'Østjylland', answers, 'window=30d&origin=domestic&landsdel=' + OST);
        await drawn(page);
        assert.equal(reqs.length, 1, 'requests: ' + reqs.join(' '));
        assert(reqs[0].endsWith(`/api/analytics/network-digest?window=30d&origin=domestic&landsdel=${OST}`), reqs[0]);
        const active = await page.evaluate(() => Array.from(document.querySelectorAll('.network-digest-tabs .tab-btn.active')).map((b) => b.textContent));
        assert.deepEqual(active, ['30 Days', 'Domestic']);
        assert.equal(await page.evaluate(() => document.querySelector('#network-digest-dagi .dagi-trigger-label').textContent), 'Landsdel: Østjylland');
        const note = await page.evaluate(() => document.querySelector('.network-digest-origin-note').textContent);
        assert(/applies to the counts above only/.test(note), note);
        await assertTiles(page, deep, [TILE_NEW, TILE_ROLE, TILE_NAME]);
        assert(await noSideways(page, 1280), 'sideways scroll');
        await shot(page, `desktop-${theme}-deep-link`);
        await shotSections(page, `desktop-${theme}-sections`);
        await ctx.close();
      });
    }

    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
      for (const theme of ['light', 'dark']) {
        const touch = viewport.width === 375;
        await step(`${viewport.width}x${viewport.height} ${theme}: Copy link and open the same kommune (#1781)`, async () => {
          const { ctx, page, answers } = await cold(viewport, touch, theme);
          try {
            await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
            await page.goto(BASE + '/#/tools/network-digest?window=30d&origin=domestic&kommune=0751', { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#network-digest-copy:not(:disabled)');
            const copy = page.locator('#network-digest-copy');
            assert((await copy.boundingBox()).height >= 44, 'Copy link under 44px');
            // N3: named apart from the area control's Share (the map link).
            assert.equal(await copy.getAttribute('aria-label'), 'Copy link to this Network Digest');
            assert.equal(await copy.getAttribute('title'), 'Copy link to this Network Digest');
            assert.equal(await page.locator('#network-digest-dagi .dagi-share').getAttribute('aria-label'), 'Share a link to this area on the map');
            if (touch) await tapWhenSettled(page, '#network-digest-copy');
            else await copy.click();
            await page.waitForFunction(() => document.getElementById('network-digest-copy-status').textContent === 'Link copied');
            const copied = await page.evaluate(() => navigator.clipboard.readText());
            assert.equal(copied, BASE + '/p?digest=kommune:0751');
            const res = await page.goto(copied, { waitUntil: 'domcontentloaded' });
            assert.equal(res.status(), 200);
            assert((await res.text()).includes('Aarhus: the last 7 days'));
            await page.waitForFunction(() => location.hash === '#/tools/network-digest?areaMode=link&kommune=0751');
            const d = await answer(answers, 'window=7d&origin=all&kommune=0751');
            await page.waitForSelector('#network-digest-copy:not(:disabled)');
            assert.equal(d.scope.code, '0751');
            assert.equal(await scopeText(page).then((text) => text.startsWith('Kommune: Aarhus')), true);
            await assertTiles(page, d, [TILE_NEW]);
            assert(await noSideways(page, viewport.width), 'sideways scroll on the shared digest');
            await shot(page, `digest-share-${viewport.width}-${theme}`);
          } finally {
            await ctx.close();
          }
        });
      }
    }

    // #1781 F1: no Digest share link, of any kind, reads or writes the
    // visitor's saved area. The page shows the link's area (none for dk)
    // on open and reload; leaving the Digest brings the saved area back.
    // A pick on the page is the visitor's own and is saved as always.
    const SAVED = { param: 'landsdel', code: FYN };
    const LINKS = [
      { digest: 'kommune:0751', scope: { param: 'kommune', code: '0751' } },
      { digest: 'landsdel:' + OST, scope: { param: 'landsdel', code: OST } },
      { digest: 'region:1082', scope: { param: 'dkregion', code: '1082' } },
      { digest: 'dk', scope: null },
    ];
    const savedArea = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-dagi-filter')));
    const shownScope = (json) => json.scope ? { param: json.scope.param, code: json.scope.code } : null;
    async function savedProfile(viewport, touch) {
      const c = await cold(viewport, touch, 'light');
      await c.ctx.addInitScript((area) => {
        if (!localStorage.getItem('e2e-digest-pref-seeded')) {
          localStorage.setItem('meshcore-dagi-filter', JSON.stringify(area));
          localStorage.setItem('e2e-digest-pref-seeded', 'true');
        }
      }, SAVED);
      return c;
    }
    for (const [viewport, touch] of [[{ width: 375, height: 560 }, true], [{ width: 1280, height: 800 }, false]]) {
      const size = viewport.width + 'x' + viewport.height;
      await step(`${size}: every Digest share link leaves a saved area alone (#1781 F1)`, async () => {
        const { ctx, page } = await savedProfile(viewport, touch);
        const digestResponse = () => page.waitForResponse((r) => DIGEST_API.test(r.url()) && r.ok());
        try {
          for (const link of LINKS) {
            const opened = digestResponse();
            await page.goto(BASE + '/p?digest=' + link.digest, { waitUntil: 'domcontentloaded' });
            assert.deepEqual(shownScope(await (await opened).json()), link.scope, link.digest + ': the page did not show the link\'s area');
            await page.waitForSelector('#network-digest-copy:not(:disabled)');
            assert.deepEqual(await savedArea(page), SAVED, link.digest + ' overwrote the saved area');
            const reloaded = digestResponse();
            await page.reload({ waitUntil: 'domcontentloaded' });
            assert.deepEqual(shownScope(await (await reloaded).json()), link.scope, link.digest + ': reload lost the link\'s area');
            assert.deepEqual(await savedArea(page), SAVED, link.digest + ': reload overwrote the saved area');
            assert.equal(await page.locator('body.kiosk').count(), 0);
            await page.evaluate(() => { location.hash = '#/nodes'; });
            await page.waitForFunction((area) => {
              const s = window.DagiFilter && window.DagiFilter.getSelected();
              return !!s && s.param === area.param && s.code === area.code;
            }, SAVED);
            const regular = digestResponse();
            await page.evaluate(() => { location.hash = '#/tools/network-digest'; });
            assert.deepEqual(shownScope(await (await regular).json()), SAVED, link.digest + ': the ordinary Digest did not restore the saved area');
            assert.deepEqual(await savedArea(page), SAVED, link.digest + ': leaving changed the saved area');
          }
        } finally {
          await ctx.close();
        }
      });
    }

    await step('375x560 touch: an area picked on a shared Digest is saved as usual (#1781 F1)', async () => {
      const { ctx, page, answers } = await savedProfile({ width: 375, height: 560 }, true);
      try {
        await page.goto(BASE + '/p?digest=kommune:0751', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => /areaMode=link/.test(location.hash));
        await answer(answers, 'window=7d&origin=all&kommune=0751');
        await drawn(page);
        await tapWhenSettled(page, '#network-digest-dagi .dagi-trigger');
        await page.waitForSelector('.dagi-panel', { state: 'visible' });
        await tapWhenSettled(page, '.dagi-search');
        await page.keyboard.type('østjy', { delay: 30 });
        await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some((o) => o.offsetParent && o.querySelector('.dagi-option-label').textContent === 'Østjylland'));
        await page.evaluate(() => Array.from(document.querySelectorAll('.dagi-option')).find((o) => o.offsetParent && o.querySelector('.dagi-option-label').textContent === 'Østjylland').setAttribute('data-e2e', 'ost'));
        await tapWhenSettled(page, '[data-e2e="ost"]');
        await page.waitForFunction((c) => location.hash === '#/tools/network-digest?landsdel=' + c, OST);
        await scopedTo(page, 'Østjylland', answers, OST_QUERY);
        assert.deepEqual(await savedArea(page), { param: 'landsdel', code: OST }, 'the visitor\'s own pick was not saved');
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForFunction((c) => { const s = window.DagiFilter.getSelected(); return !!s && s.code === c; }, OST);
        // The list is there: a reload must not cut off its /api/nodes request.
        await page.waitForSelector('#nodesBody tr[data-key]', { state: 'attached' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        assert.deepEqual(await savedArea(page), { param: 'landsdel', code: OST });
      } finally {
        await ctx.close();
      }
    });

    // F4: share.digest off (the default). The link opens the Digest with
    // the site's own preview, and Copy link hands out the page's own link,
    // which still leaves a saved area alone.
    await step('share.digest off: the site preview, and Copy link copies the page link (#1781 F4)', async () => {
      const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1781-off-'));
      const off = await startServer(serverBin, offDir, undefined, SEED, { hiddenNamePrefixes: ['🚫'] });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: off.base });
        await ctx.addInitScript((area) => {
          if (!localStorage.getItem('e2e-digest-pref-seeded')) {
            localStorage.setItem('meshcore-dagi-filter', JSON.stringify(area));
            localStorage.setItem('e2e-digest-pref-seeded', 'true');
          }
        }, SAVED);
        const page = await ctx.newPage();
        page.setDefaultTimeout(20000);
        const opened = page.waitForResponse((r) => DIGEST_API.test(r.url()) && r.ok());
        opened.catch(() => {}); // a failed assert below must keep its own message
        const res = await page.goto(off.base + '/p?digest=kommune:0751', { waitUntil: 'domcontentloaded' });
        const doc = await res.text();
        assert.equal(res.status(), 200);
        assert(!doc.includes('Aarhus: the last 7 days') && !doc.includes('network-digest/card.png'), 'a digest preview while share.digest is off');
        assert.deepEqual(shownScope(await (await opened).json()), { param: 'kommune', code: '0751' });
        assert.equal(await hash(page), '#/tools/network-digest?areaMode=link&kommune=0751');
        assert.equal((await fetch(off.base + '/api/analytics/network-digest/card.png?digest=kommune:0751')).status, 404);
        await page.waitForSelector('#network-digest-copy:not(:disabled)');
        assert.equal(await page.locator('#network-digest-copy-note').textContent(), 'Opens the latest 7 days, all origins.');
        await page.click('#network-digest-copy');
        await page.waitForFunction(() => document.getElementById('network-digest-copy-status').textContent === 'Link copied');
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), off.base + '/#/tools/network-digest?areaMode=link&kommune=0751');
        assert.deepEqual(await savedArea(page), SAVED);
      } finally {
        await ctx.close();
        await stop(off.child);
        fs.rmSync(offDir, { recursive: true, force: true });
      }
    });

    await step('1280x800: the popover picks Fyn; the window tab stays through a node page, Back and Forward', async () => {
      const { ctx, page, reqs, answers } = await cold({ width: 1280, height: 800 }, false, 'light');
      await page.goto(BASE + '/#/tools/network-digest', { waitUntil: 'domcontentloaded' });
      await drawn(page);
      await page.click('#network-digest-dagi .dagi-trigger');
      await page.waitForSelector('.dagi-panel', { state: 'visible' });
      // A popover under the trigger, not the phone's full-width sheet.
      const box = await page.evaluate(() => {
        const p = document.querySelector('.dagi-panel').getBoundingClientRect();
        const t = document.querySelector('#network-digest-dagi .dagi-trigger').getBoundingClientRect();
        return { width: p.width, below: p.top >= t.bottom - 1 };
      });
      assert(box.width < 640 && box.below, 'not a popover: ' + JSON.stringify(box));
      await page.fill('.dagi-search', 'fyn');
      await page.locator('.dagi-option', { has: page.locator('.dagi-option-label', { hasText: /^Fyn$/ }) }).first().click();
      await page.waitForFunction((c) => location.hash.includes('landsdel=' + c), FYN);
      const fyn = await scopedTo(page, 'Fyn', answers, 'window=7d&origin=all&landsdel=' + FYN);
      await drawn(page);
      // The seed's floor in Fyn: a new phone and a role change.
      assert(fyn.newNodes >= 1 && fyn.roleChanges >= 1, JSON.stringify(fyn));
      await assertTiles(page, fyn, [TILE_NEW, TILE_ROLE, TILE_NAME]);
      await assertSection(page, 'gone-quiet', fyn.goneQuiet.nodes, ['E2E Odense Quiet Rptr']);
      await assertSection(page, 'missing-observers', fyn.missingObservers.observers, []);
      await assertSection(page, 'busiest', fyn.busiestRepeaters.repeaters, []);
      if (!fyn.missingObservers.observers.length) {
        assert.equal(await page.evaluate(() => document.querySelector('[data-section="missing-observers"] .network-digest-empty').textContent), 'No observer went missing in this window.');
      }
      await shot(page, 'desktop-light-fyn');

      await page.click('#network-digest-window-tabs [data-window="30d"]');
      await page.waitForFunction(() => /window=30d/.test(location.hash));
      for (let n = 0; !/window=30d/.test(reqs[reqs.length - 1]); n++) { assert(n < 100, 'no 30d request: ' + reqs.join(' ')); await delay(50); }
      const h = await hash(page);
      assert.equal(h, `#/tools/network-digest?landsdel=${FYN}&window=30d`);
      const len = await page.evaluate(() => history.length);
      await page.click('[data-section="gone-quiet"] .network-digest-name');
      await page.waitForFunction(() => location.hash.startsWith('#/nodes/'));
      const reqsBefore = reqs.length;
      await page.goBack();
      await page.waitForFunction((x) => location.hash === x, h);
      await scopedTo(page, 'Fyn', answers, 'window=30d&origin=all&landsdel=' + FYN);
      const active = await page.evaluate(() => Array.from(document.querySelectorAll('.network-digest-tabs .tab-btn.active')).map((b) => b.textContent));
      assert.deepEqual(active, ['30 Days', 'All']);
      assert(reqs.slice(reqsBefore).some((u) => u.endsWith(`window=30d&origin=all&landsdel=${FYN}`)), 'Back asked for: ' + reqs.slice(reqsBefore).join(' '));
      assert.equal(await page.evaluate(() => history.length), len + 1, 'a tab tap or a pick added history entries');
      await page.goForward();
      await page.waitForFunction(() => location.hash.startsWith('#/nodes/'));
      await ctx.close();
    });

    await step('1280x800: Areas (DAGI) of Østjylland links to its 7-day digest', async () => {
      const { ctx, page, reqs, answers } = await cold({ width: 1280, height: 800 }, false, 'light');
      await page.goto(BASE + `/#/analytics?tab=dagi-areas&landsdel=${OST}`, { waitUntil: 'domcontentloaded' });
      const link = page.locator('.analytics-dagi-card .analytics-dagi-digest-link');
      await link.waitFor({ state: 'visible' });
      assert.equal(await link.textContent(), 'Digest for this area →');
      assert.equal(await link.getAttribute('href'), `#/tools/network-digest?window=7d&landsdel=${OST}`);
      assert((await link.boundingBox()).height >= 44, 'link under 44 px');
      await shot(page, 'desktop-light-areas-link');
      await link.click();
      await assertOstjylland(page, answers);
      assert.equal(await hash(page), `#/tools/network-digest?landsdel=${OST}`, 'the default window left in the URL');
      assert(reqs[reqs.length - 1].endsWith(`window=7d&origin=all&landsdel=${OST}`), reqs.join(' '));
      await ctx.close();
    });

    await step('375x560: the Areas link by a real tap', async () => {
      const { ctx, page, answers } = await cold({ width: 375, height: 560 }, true, 'light');
      await page.goto(BASE + `/#/analytics?tab=dagi-areas&landsdel=${OST}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.analytics-dagi-digest-link', { state: 'visible' });
      await tapWhenSettled(page, '.analytics-dagi-digest-link');
      await assertOstjylland(page, answers);
      assert(await noSideways(page, 375), 'sideways scroll');
      await ctx.close();
    });

    await step('an unknown code is never sent and leaves the URL', async () => {
      const { ctx, page, reqs } = await cold({ width: 1280, height: 800 }, false, 'light');
      await page.goto(BASE + '/#/tools/network-digest?window=24h&landsdel=999999', { waitUntil: 'domcontentloaded' });
      await drawn(page);
      await page.waitForFunction(() => !/landsdel/.test(location.hash));
      assert.equal(await hash(page), '#/tools/network-digest?window=24h');
      assert(reqs.length >= 1 && reqs.every((u) => !/999999/.test(u)), reqs.join(' '));
      assert.equal(await scopeText(page), '');
      await ctx.close();
    });

    await step('DAGI off: no control, the param leaves the URL, the national digest', async () => {
      const { ctx, page, reqs, answers } = await cold({ width: 1280, height: 800 }, false, 'light');
      await ctx.route('**/api/config/dagi', (route) => route.fulfill({ json: { enabled: false } }));
      await page.goto(BASE + `/#/tools/network-digest?landsdel=${OST}`, { waitUntil: 'domcontentloaded' });
      await drawn(page);
      await page.waitForFunction(() => location.hash === '#/tools/network-digest');
      assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('network-digest-dagi')).display), 'none');
      assert(reqs.every((u) => !/landsdel/.test(u)), reqs.join(' '));
      const nat = await answer(answers, 'window=7d&origin=all');
      assert(nat.newNodes >= 2 && !nat.scope, JSON.stringify(nat));
      await assertTiles(page, nat, [TILE_NEW, TILE_ROLE, TILE_NAME]);
      assert.equal(await scopeText(page), '');
      await shot(page, 'desktop-light-dagi-off');
      await ctx.close();
    });

    await step('no page errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
