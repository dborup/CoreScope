/**
 * #1033 E — Nodes, node page, customizer, operator text (real browser,
 * against the CI fixture server).
 *
 *   1. A direct #/nodes/<pubkey> always opens the full node page. A row
 *      click on the Nodes list opens the side pane at #/nodes?node=<key>,
 *      so a link to #/nodes/<key> (the same node) is a real navigation and
 *      reaches the full page; a reload of the pane's URL restores the pane.
 *      On a phone a row tap opens the full page, and a shared pane URL
 *      opens the full page with replaceState so Back leaves the node.
 *   2. The owner/antenna sections follow the status table; the height line
 *      is one sentence that names its source.
 *   3. With estimated positions off, visitors read "Position unknown" (node
 *      page, Relay Path / packet path); an admin who unlocked the
 *      customizer reads the operator explanation.
 *   4. Customizer: Branding, Home and GeoFilter only after the admin key was
 *      accepted (GET /api/admin/check); a wrong key keeps them hidden, Lock
 *      hides them again; the key is never in the URL or storage.
 *
 * The CI server has no apiKey and antenna claims off, so the admin check,
 * the claims config and the node height are answered by Playwright routes;
 * the real check is covered by cmd/server/admin_check_1033_test.go and
 * test-issue-315-estimated-positions-e2e.js (real key, real server).
 * Phone 375x560 with real taps, desktop 1280x800, light and dark.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1033-e-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const CPU_THROTTLE = Number(process.env.E2E_CPU_THROTTLE) || 1;
const ADMIN_KEY = 'e2e-1033-admin-key-strong-enough';
const OPERATOR = 'Estimated positions are disabled by the instance operator.';
const VISITOR_PATH = 'Position unknown for hops that send no GPS position.';
const HEIGHT_LINE = /^This site’s height: 10 m, source: role default for this node type \(a path profile may raise it to a surface estimate\)\. default ⓘ$/;
const VISITOR_FEATURE = 'Estimated positions are not shown on this site.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const location0 = (page) => { try { return page.url().split('#')[1] || ''; } catch (_) { return ''; } };
const json = (b) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  const list = (await (await fetch(BASE + '/api/nodes?limit=2000')).json()).nodes;
  const gps = (n) => n.lat != null && n.lon != null && !(Number(n.lat) === 0 && Number(n.lon) === 0);
  const repeater = list.find(n => (n.role === 'repeater' || n.role === 'room') && gps(n));
  const noGps = list.find(n => !gps(n));
  assert(repeater && noGps, 'the fixture needs a positioned repeater and a node without GPS');
  const packets = (await (await fetch(BASE + '/api/packets?limit=200')).json()).packets || [];
  const pathPacket = packets.find(p => { try { return JSON.parse(p.path_json || '[]').length >= 2; } catch (_) { return false; } });
  assert(pathPacket, 'the fixture needs a packet with a path');

  async function newCtx(o) {
    o = o || {};
    const phone = !!o.phone;
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
      : { viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript((theme) => { try { localStorage.setItem('meshcore-theme', theme); } catch (_) {} }, o.theme || 'light');
    // B1 (review round 2): app.js fires one debounced theme-refresh ~300 ms
    // after start-up, and the node page answers a theme-refresh by rebuilding
    // its sections (loadFullNode replaces #node-antenna). Record the refresh
    // and the section it made stale, so a step can wait for the rebuilt one.
    await ctx.addInitScript(() => {
      window.__e2eThemeRefreshes = 0;
      window.addEventListener('theme-refresh', () => {
        window.__e2eThemeRefreshes++;
        window.__e2eStaleAntenna = document.getElementById('node-antenna');
      });
    });
    const rec = { checks: [] };
    await ctx.route(u => pathOf(u) === '/api/admin/check', (r) => {
      const key = r.request().headers()['x-api-key'];
      rec.checks.push(key);
      if (key !== ADMIN_KEY) return r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' });
      return r.fulfill(json({ ok: true }));
    });
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({ enabled: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json({ antennaM: 10, antennaSource: 'role-default', assumed: true, estimatePending: true })));
    if (o.estimatesOff) {
      await ctx.route(BASE + '/api/config/client', async (route) => {
        const response = await route.fetch();
        const config = await response.json();
        config.estimatedPositions = { enabled: false };
        await route.fulfill({ response, json: config });
      });
    }
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    // E2E_CPU_THROTTLE=4 slows the page's CPU (CDP) like a loaded CI runner.
    if (CPU_THROTTLE > 1) await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message + ' @ ' + location0(page) + ' ' + String(e.stack).split('\n').slice(1, 4).join(' | ')));
    return { ctx, page, rec, errors, phone };
  }
  async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '1033e-' + name + '.png') });
  }
  // waitForAntennaAfterRefresh waits until the start-up theme-refresh has
  // fired, sends one more and waits until the node page's rebuilt
  // #node-antenna shows its height line with the ⓘ: the start-up one
  // rebuilds the page only when the theme came after it was drawn (#1390).
  // Taps before that can land on a section that is about to be replaced (a
  // detached node, or a note toggled on the old copy).
  async function waitForAntennaAfterRefresh(page) {
    await page.waitForFunction(() => window.__e2eThemeRefreshes >= 1 && document.querySelector('#node-antenna [data-testid="ac-current-info"]'));
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
    await page.waitForFunction(() => {
      const a = document.getElementById('node-antenna');
      return !!a && a !== window.__e2eStaleAntenna && !!a.querySelector('[data-testid="ac-current-info"]');
    });
  }
  // N5: every point of the ⓘ's 44 px box hits the button, not a sibling
  // its negative margins reach over (the hint below, or the open note).
  async function assertInfoTapBox(page, state) {
    const r = await page.$eval('[data-testid="ac-current-info"]', (b) => {
      b.scrollIntoView({ block: 'center' });
      const box = b.getBoundingClientRect();
      const misses = [];
      for (let y = Math.ceil(box.top) + 0.5; y < box.bottom; y++) {
        for (const x of [box.left + 1, box.left + box.width / 2, box.right - 1]) {
          const hit = document.elementFromPoint(x, y);
          if (!hit || !b.contains(hit)) misses.push(Math.round(x) + ',' + y + ':' + (hit ? hit.className || hit.tagName : 'none'));
        }
      }
      return { w: box.width, h: box.height, misses };
    });
    assert(r.w >= 44 && r.h >= 44, 'ⓘ box (' + state + '): ' + JSON.stringify(r));
    assert(r.misses.length === 0, 'ⓘ box (' + state + ') covered at ' + r.misses.slice(0, 5).join(' ') + ' (' + r.misses.length + ' points)');
  }
  // A tap on a phone, a click on the desktop.
  async function press(t, sel, minHeight) {
    if (t.phone) await tapWhenSettled(t.page, sel, { minHeight: minHeight == null ? 44 : minHeight });
    else await t.page.click(sel);
  }
  async function openCustomizer(t) {
    const { page } = t;
    if (t.phone) {
      await page.tap('[data-bottom-nav-tab="more"]');
      await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible' });
      await page.tap('[data-mpa-mirror="customizeToggle"]');
    } else {
      await page.click('#customizeToggle');
    }
    await page.waitForSelector('.cust-overlay:not(.hidden) .cust-tab');
  }
  const tabIds = (page) => page.$$eval('.cust-overlay .cust-tab', els => els.map(e => e.getAttribute('data-tab')));
  async function unlockWith(t, key) {
    const { page } = t;
    if (t.phone) await page.tap('.cust-tab[data-tab="export"]');
    else await page.click('.cust-tab[data-tab="export"]');
    await page.waitForSelector('#cv2AdminKey', { state: 'visible' });
    await press(t, '#cv2AdminKey');
    await page.fill('#cv2AdminKey', key);
    await press(t, '#cv2AdminForm button[type="submit"]');
  }

  // ── 1. #/nodes/<key> is always the full page ─────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step('desktop ' + theme + ': a row click opens the pane at #/nodes?node=<key>; a link to #/nodes/<key> opens the full page', async () => {
      const t = await newCtx({ theme });
      const { page } = t;
      try {
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodesBody tr[data-key]');
        const pk = await page.$eval('#nodesBody tr[data-key]', r => r.getAttribute('data-key'));
        await page.click('#nodesBody tr[data-key="' + pk + '"]');
        await page.waitForSelector('#nodesRight .node-detail');
        const hash = await page.evaluate(() => location.hash);
        assert(hash === '#/nodes?node=' + encodeURIComponent(pk), 'pane hash ' + hash);
        await shot(page, 'pane-' + theme);
        // A link to the same node (an <a>, as in the favourites or search).
        await page.evaluate((h) => {
          const a = document.createElement('a'); a.href = h; a.id = 'e2e1033link'; a.textContent = 'node';
          document.body.appendChild(a); a.click(); a.remove();
        }, '#/nodes/' + encodeURIComponent(pk));
        await page.waitForSelector('#nodeFullBody', { timeout: 5000 });
        assert(await page.locator('#nodesRight').count() === 0, 'the pane is gone');
        assert(await page.evaluate(() => location.hash) === '#/nodes/' + encodeURIComponent(pk), 'full page hash');
        // Back on the list, the address bar's #/nodes/<key> (a hash set
        // while the pane shows that node) opens the full page too.
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodesBody tr[data-key="' + pk + '"]');
        await page.click('#nodesBody tr[data-key="' + pk + '"]');
        await page.waitForSelector('#nodesRight .node-detail');
        await page.evaluate((h) => { location.hash = h; }, '#/nodes/' + encodeURIComponent(pk));
        await page.waitForSelector('#nodeFullBody', { timeout: 5000 });
        assert(t.errors.length === 0, t.errors.join('; '));
      } finally { await t.ctx.close(); }
    });
  }

  await step('desktop: a reload of the pane URL restores the list with the pane; the list params stay beside node=', async () => {
    const t = await newCtx({});
    const { page } = t;
    try {
      await page.goto(BASE + '/#/nodes?tab=repeater&node=' + encodeURIComponent(repeater.public_key), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesRight .node-detail');
      assert(await page.locator('#nodeFullBody').count() === 0, 'the list, not the full page');
      await page.waitForSelector('#nodesBody tr.selected[data-key="' + repeater.public_key + '"], #nodesBody tr[data-key="' + repeater.public_key + '"]');
      const hash = await page.evaluate(() => location.hash);
      assert(/^#\/nodes\?tab=repeater&node=/.test(hash), 'hash ' + hash);
      // Closing the pane drops node=.
      await page.click('#nodesRight .panel-close-btn');
      await page.waitForFunction(() => !/node=/.test(location.hash));
    } finally { await t.ctx.close(); }
  });

  await step('phone 375x560 dark: a row tap opens the full node page at #/nodes/<key>', async () => {
    const t = await newCtx({ phone: true, theme: 'dark' });
    const { page } = t;
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      const pk = await page.$eval('#nodesBody tr[data-key]', r => r.getAttribute('data-key'));
      await tapWhenSettled(page, '#nodesBody tr[data-key="' + pk + '"]', { minHeight: 30 });
      await page.waitForSelector('#nodeFullBody');
      assert(await page.evaluate(() => location.hash) === '#/nodes/' + encodeURIComponent(pk));
      await shot(page, 'phone-full-dark');
    } finally { await t.ctx.close(); }
  });

  // F2: a phone has no pane; a shared pane URL must not trap Back.
  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ': a shared #/nodes?node=<key> opens the full page and Back leaves the node', async () => {
      const t = await newCtx({ phone: true, theme });
      const { page } = t;
      try {
        // Cold start of the shared URL, with one page before it.
        await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-bottom-nav-tab="more"]');
        await page.goto(BASE + '/?shared=1#/nodes?node=' + repeater.public_key, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullBody');
        await page.waitForFunction((k) => location.hash === '#/nodes/' + k, repeater.public_key);
        await shot(page, 'phone-shared-pane-' + theme);
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => /^#\/packets/.test(location.hash));
        await page.waitForSelector('#nodeFullBody', { state: 'detached' });
        // In-app: the pane URL pushed by a link, then Back.
        await page.evaluate((k) => { location.hash = '#/nodes?node=' + k; }, repeater.public_key);
        await page.waitForFunction((k) => location.hash === '#/nodes/' + k, repeater.public_key);
        await page.waitForSelector('#nodeFullBody');
        await page.goBack();
        await page.waitForFunction(() => /^#\/packets/.test(location.hash));
        await page.waitForSelector('#nodeFullBody', { state: 'detached' });
        assert(t.errors.length === 0, t.errors.join('; '));
      } finally { await t.ctx.close(); }
    });
  }

  // ── 2. Owner/antenna right after the status block, one height line ────
  for (const [label, o] of [['desktop light', {}], ['desktop dark', { theme: 'dark' }], ['phone 375x560 light', { phone: true }], ['phone 375x560 dark', { phone: true, theme: 'dark' }]]) {
    await step(label + ': the owner section follows the status table; one height line naming its source', async () => {
      const t = await newCtx(o);
      const { page } = t;
      try {
        await page.goto(BASE + '/#/nodes/' + repeater.public_key, { waitUntil: 'domcontentloaded' });
        await waitForAntennaAfterRefresh(page);
        await page.waitForSelector('[data-testid="antenna-claim"]:visible');
        const order = await page.evaluate(() => {
          const out = []; let e = document.getElementById('node-stats');
          for (let i = 0; e && i < 3; i++) { out.push(e.id || e.tagName); e = e.nextElementSibling; }
          return out;
        });
        assert(order.join(',') === 'node-stats,node-owners,node-antenna', 'order: ' + order.join(','));
        const ant = await page.locator('#node-antenna').boundingBox();
        const pk = await page.locator('#node-packets').boundingBox();
        assert(ant.y < pk.y, 'the antenna section is above Recent Adverts');
        await page.waitForSelector('[data-testid="ac-current"]:visible');
        const line = await page.evaluate(() => {
          const l = document.querySelector('[data-testid="ac-current"]');
          const r = l.getBoundingClientRect();
          return { text: l.textContent, title: l.title, viewerEls: l.querySelectorAll('.ac-current-viewer').length,
            h: r.height, w: r.width, x: r.x, lh: parseFloat(getComputedStyle(l).lineHeight) || 20 };
        });
        assert(HEIGHT_LINE.test(line.text), 'line: ' + line.text);
        assert(/Prefer owner heights/.test(line.title) && line.viewerEls === 0, 'the viewer note is the tooltip: ' + JSON.stringify(line));
        if (!t.phone) assert(line.h < 2 * line.lh, 'one line on the desktop: ' + JSON.stringify(line));
        else assert(line.x >= 0 && line.x + line.w <= 375.5, 'fits the phone: ' + JSON.stringify(line));
        // N1: the note is one tap away where there is no tooltip.
        const note = page.locator('[data-testid="ac-current-note"]');
        assert(await note.isHidden(), 'the note starts closed');
        if (t.phone) await assertInfoTapBox(page, 'closed');
        await press(t, '[data-testid="ac-current-info"]');
        await note.waitFor({ state: 'visible' });
        if (t.phone) await assertInfoTapBox(page, 'open');
        assert(/Prefer owner heights/.test(await note.textContent()), 'note text');
        assert(await page.getAttribute('[data-testid="ac-current-info"]', 'aria-expanded') === 'true');
        const nb = await note.boundingBox();
        assert(nb.x >= 0 && nb.x + nb.width <= (t.phone ? 375.5 : 1280), 'the note fits: ' + JSON.stringify(nb));
        await press(t, '[data-testid="ac-current-info"]');
        await note.waitFor({ state: 'hidden' });
        await page.locator('#node-antenna').scrollIntoViewIfNeeded();
        await shot(page, 'owner-' + label.replace(/\W+/g, '-'));
        assert(t.errors.length === 0, t.errors.join('; '));
      } finally { await t.ctx.close(); }
    });
  }

  // ── 3. Visitor text, operator text for an admin ─────────────────────────
  for (const [label, o] of [['desktop light', { estimatesOff: true }], ['phone 375x560 dark', { estimatesOff: true, phone: true, theme: 'dark' }]]) {
    await step(label + ': estimates off — visitors read "Position unknown", an unlocked admin the operator text', async () => {
      const t = await newCtx(o);
      const { page } = t;
      try {
        await page.goto(BASE + '/#/nodes/' + noGps.public_key, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#node-stats [data-estimated-positions-disabled]');
        let stats = await page.textContent('#node-stats');
        assert(/Location\s*Position unknown/.test(stats), 'visitor row: ' + stats);
        assert(!stats.includes(OPERATOR), 'a visitor read the operator text');
        await page.goto(BASE + '/#/nodes/' + repeater.public_key, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#node-stats');
        assert(await page.locator('#node-stats [data-estimated-positions-disabled]').count() === 0, 'no note for a node with a GPS fix');
        await page.goto(BASE + '/#/packets/' + pathPacket.hash + '?viewPath=1', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => { const e = document.getElementById('packetPathEstimatePolicy'); return e && e.style.display === 'block'; });
        assert(await page.textContent('#packetPathEstimatePolicy') === VISITOR_PATH, 'path policy for a visitor');
        await shot(page, 'path-visitor-' + label.replace(/\W+/g, '-'));
        // Leaflet throws if its map is removed mid zoom animation (the path
        // map's fitBounds animates on a phone): leave once it has settled.
        await page.waitForSelector('#packetPathModal path.leaflet-interactive');
        await page.waitForFunction(() => !document.querySelector('#packetPathModal .leaflet-zoom-anim'));
        // F3: the tool pages and Areas say it neutrally to a visitor too.
        for (const [hash, sel] of [['#/tools/gps-sanity', '#gps-sanity-content'], ['#/tools/position-gaps', '#position-gaps-content'], ['#/analytics?tab=areas', '#analyticsContent']]) {
          await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(([q, v]) => ((document.querySelector(q) || {}).textContent || '').includes(v), [sel, VISITOR_FEATURE]);
          assert(!(await page.textContent(sel)).includes(OPERATOR), hash + ': a visitor read the operator text');
        }
        await shot(page, 'areas-visitor-' + label.replace(/\W+/g, '-'));
        // Unlock as an admin, back on the node without GPS.
        await page.goto(BASE + '/#/nodes/' + noGps.public_key, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#node-stats [data-estimated-positions-disabled]');
        await openCustomizer(t);
        await unlockWith(t, ADMIN_KEY);
        await page.waitForSelector('.cust-tab[data-tab="branding"]');
        await page.waitForFunction((op) => (document.getElementById('node-stats') || {}).textContent.includes(op), OPERATOR);
        stats = await page.textContent('#node-stats');
        assert(/Position estimates/.test(stats) && !/Position unknown/.test(stats), 'admin row: ' + stats);
        await page.goto(BASE + '/#/tools/gps-sanity', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction((op) => ((document.querySelector('#gps-sanity-content') || {}).textContent || '').includes(op), OPERATOR);
        await page.goto(BASE + '/#/packets/' + pathPacket.hash + '?viewPath=1', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction((op) => (document.getElementById('packetPathEstimatePolicy') || {}).textContent === op, OPERATOR);
        assert(t.errors.length === 0, t.errors.join('; '));
      } finally { await t.ctx.close(); }
    });
  }

  // ── 4. Customizer admin tabs ──────────────────────────────────────────────
  for (const [label, o] of [['phone 375x560 light', { phone: true }], ['phone 375x560 dark', { phone: true, theme: 'dark' }], ['desktop light', {}], ['desktop dark', { theme: 'dark' }]]) {
    await step(label + ': visitors get Theme, Colors, Display, Export; the admin key adds Branding, Home, GeoFilter; Lock hides them', async () => {
      const t = await newCtx(o);
      const { page, rec } = t;
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.SiteAdmin);
        await openCustomizer(t);
        assert((await tabIds(page)).join(',') === 'theme,nodes,display,export', 'visitor tabs: ' + (await tabIds(page)));
        for (const p of ['branding', 'home', 'geofilter']) assert(await page.locator('.cust-panel[data-panel="' + p + '"]').count() === 0, p + ' panel rendered');
        assert(await page.locator('.cust-panel[data-panel="theme"].active').count() === 1, 'Theme is the open tab');
        await shot(page, 'cust-visitor-' + label.replace(/\W+/g, '-'));
        // A visitor's own display choice still works.
        if (t.phone) await page.tap('.cust-tab[data-tab="display"]'); else await page.click('.cust-tab[data-tab="display"]');
        await page.waitForSelector('.cust-panel[data-panel="display"].active');
        // A wrong key.
        await unlockWith(t, 'wrong-key-1033');
        await page.waitForFunction(() => /not accepted/.test(document.getElementById('cv2AdminStatus').textContent));
        assert((await tabIds(page)).join(',') === 'theme,nodes,display,export', 'tabs after a wrong key');
        // F1: the server-side helpers are not a visitor's.
        const exportText = () => page.textContent('.cust-panel[data-panel="export"]');
        let ex = await exportText();
        assert(!/GeoFilter Builder|geo_filter|config\.json/.test(ex) && await page.locator('.cust-panel a[href*="geofilter-builder"]').count() === 0, 'visitor Export: ' + ex);
        const btn = await page.locator('#cv2AdminForm button[type="submit"]').boundingBox();
        assert(btn.height >= 44 && btn.x + btn.width <= (t.phone ? 375.5 : 1280), 'Unlock button ' + JSON.stringify(btn));
        // The key.
        await page.fill('#cv2AdminKey', '');
        await press(t, '#cv2AdminKey');
        await page.fill('#cv2AdminKey', ADMIN_KEY);
        await press(t, '#cv2AdminForm button[type="submit"]');
        await page.waitForSelector('.cust-tab[data-tab="branding"]');
        assert((await tabIds(page)).join(',') === 'branding,theme,nodes,home,display,geofilter,export', 'admin tabs: ' + (await tabIds(page)));
        assert(rec.checks.length === 2 && rec.checks[1] === ADMIN_KEY, 'two checks: ' + rec.checks.length);
        const leak = await page.evaluate((k) => {
          const all = [location.href, document.cookie];
          for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) all.push(s.key(i) + '=' + s.getItem(s.key(i)));
          return all.some(v => String(v).includes(k)) || (document.getElementById('cv2AdminKey') || { value: '' }).value.includes(k);
        }, ADMIN_KEY);
        assert(!leak, 'the key is in the URL, a cookie, storage or a field');
        ex = await exportText();
        assert(/GeoFilter Builder/.test(ex) && /geo_filter/.test(ex), 'admin Export: ' + ex);
        await shot(page, 'cust-admin-' + label.replace(/\W+/g, '-'));
        if (t.phone) await page.tap('.cust-tab[data-tab="branding"]'); else await page.click('.cust-tab[data-tab="branding"]');
        await page.waitForSelector('.cust-panel[data-panel="branding"].active input[data-cv2-field="branding.siteName"]');
        // Lock: the admin tabs go, the open Branding tab falls back to Theme.
        if (t.phone) await page.tap('.cust-tab[data-tab="export"]'); else await page.click('.cust-tab[data-tab="export"]');
        await press(t, '#cv2AdminLock');
        await page.waitForFunction(() => !document.querySelector('.cust-tab[data-tab="branding"]'));
        assert((await tabIds(page)).join(',') === 'theme,nodes,display,export', 'tabs after Lock');
        assert(!/GeoFilter Builder/.test(await exportText()), 'Export after Lock');
        assert(t.errors.length === 0, t.errors.join('; '));
      } finally { await t.ctx.close(); }
    });
  }

  await step('a reload forgets the unlock', async () => {
    const t = await newCtx({});
    const { page } = t;
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.SiteAdmin);
      await openCustomizer(t);
      await unlockWith(t, ADMIN_KEY);
      await page.waitForSelector('.cust-tab[data-tab="branding"]');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.SiteAdmin);
      assert(await page.evaluate(() => window.SiteAdmin.isAdmin()) === false, 'still admin after a reload');
      await openCustomizer(t);
      assert(!(await tabIds(page)).includes('branding'), 'Branding after a reload');
    } finally { await t.ctx.close(); }
  });

  await browser.close();
  console.log('\n#1033 E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
