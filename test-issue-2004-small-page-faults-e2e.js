/**
 * E2E (#2004): small page faults left over from reviews. One step per point:
 *   1. node side pane: the Telemetry chip carries no inline left margin (the
 *      row's gap spaces it, 4 px, like its neighbours);
 *   2. Home: an add the account refuses brings the heading back as it was;
 *   3. a tablet: once the edge swipe has opened the drawer, the
 *      edge-swipe tip is marked seen and does not come back;
 *   4. MeshView Wire: printing (print media) leaves the page's text visible;
 *   5. Prefix Tool: the "NB hash" text has 4.5:1 contrast in light and dark.
 * (Point 6, the Airtime "at least" rounding, waits for the open airtime PR.)
 *
 * Usage: BASE_URL=http://localhost:17004 node test-issue-2004-small-page-faults-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const lum = (rgb) => {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
};
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2004 small page faults, against ${BASE} ===\n`);
  const probe = await browser.newContext();
  const list = await (await probe.request.get(BASE + '/api/nodes?limit=500&sortBy=lastSeen')).json();
  await probe.close();
  const nodes = list.nodes || list;
  const rep = nodes.find((n) => n.role === 'repeater' && /^[0-9a-f]{64}$/i.test(n.public_key) && n.lat && n.lon && n.hash_size);
  const named = nodes.filter((n) => n.name && /^[0-9a-f]{64}$/i.test(n.public_key));
  assert(rep && named.length, 'the fixture needs a positioned repeater and named nodes');
  const B = named[0];

  async function newCtx(opts) {
    const ctx = await browser.newContext(Object.assign({}, opts.ctx));
    await ctx.addInitScript(([theme, seen]) => {
      try {
        if (!localStorage.getItem('e2e-init')) {
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'pull-refresh'].concat(seen)) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.setItem('meshcore-my-nodes', '[]');
        }
      } catch (_) {}
    }, [opts.theme || 'light', opts.seen || ['edge-drawer']]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors };
  }

  // ── 1. the Telemetry chip in the side pane ──────────────────────────────
  for (const w of [1280]) {
    await step(`1. side pane at ${w}: the Telemetry chip has no inline margin and sits one row gap after its neighbour`, async () => {
      const { ctx, page } = await newCtx({ ctx: { viewport: { width: w, height: 800 } } });
      await ctx.route((u) => pathOf(u.toString()) === '/api/nodes/' + rep.public_key, async (r) => {
        const resp = await r.fetch();
        const b = await resp.json();
        b.telemetry = true;
        r.fulfill({ response: resp, body: JSON.stringify(b) });
      });
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.click(`[data-key="${rep.public_key}"]`, { timeout: 20000 });
      await page.waitForSelector('.node-detail-role [data-testid="node-telemetry-btn"]', { timeout: 15000 });
      const m = await page.evaluate(() => {
        const a = document.querySelector('.node-detail-role [data-testid="node-telemetry-btn"]');
        const prev = a.previousElementSibling.getBoundingClientRect();
        const r = a.getBoundingClientRect();
        return { inline: a.style.marginLeft, gap: r.y === prev.y ? r.x - prev.right : null };
      });
      assert(m.inline === '', 'inline margin-left is ' + JSON.stringify(m.inline));
      assert(m.gap === null || Math.abs(m.gap - 4) < 1, 'gap to the neighbour is ' + m.gap);
      await ctx.close();
    });
  }

  // ── 2. Home: a refused add ──────────────────────────────────────────────
  await step('2. Home: an add the account refuses brings the heading back', async () => {
    const { ctx, page, errors } = await newCtx({ ctx: { viewport: { width: 1280, height: 800 } } });
    const json = (r, status, b) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    await ctx.route((u) => pathOf(u.toString()).startsWith('/api/account'), async (r) => {
      const req = r.request(); const p = pathOf(req.url()); const m = req.method();
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') {
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Owner', signedInAt: Date.now(), showNamePublic: false,
          identities: [{ id: 'e2e-identity-1', prefix: PK.slice(0, 8), addedAt: 1, current: true }],
          myNodes: [], sync: { favorites: false }, favorites: [], links: [], notices: [], unreadNotices: 0,
          limits: { maxMyNodes: 200, maxFavorites: 200, maxOwnersPerNode: 5, maxNodesPerCode: 10, maxLinkedNodes: 50, objectionDays: 14, maxIdentities: 5 } });
      }
      if (p === '/api/account/my-nodes' && m === 'POST') return json(r, 500, { error: 'internal error' });
      return json(r, 404, { error: 'Not found' });
    });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#homeSearch');
    const hero = () => page.evaluate(() => {
      const h = document.querySelector('.home-hero > h1');
      const p = document.querySelector('.home-hero > p');
      return { h1: h && h.textContent, cls: h && h.className, sub: p && p.textContent,
        onboarding: !!document.querySelector('.onboarding-prompt') && getComputedStyle(document.querySelector('.onboarding-prompt')).display !== 'none' };
    });
    await page.waitForFunction(() => window.MyNodes && MyNodes.signedIn(), null, { timeout: 10000 });
    await page.waitForTimeout(2500); // the boot refresh settles the config text first
    const before = await hero();
    await page.fill('#homeSearch', '');
    await page.keyboard.type(B.name);
    const main = `#homeSuggest .suggest-item[data-key="${B.public_key}"] .suggest-main`;
    await page.waitForSelector(main, { timeout: 10000 });
    await page.click(main);
    await page.waitForSelector('#homeHealth .health-claim', { timeout: 15000 });
    await page.click('#homeHealth .health-claim');
    await page.waitForFunction(() => { const n = document.getElementById('favNotice'); return n && !n.hidden && /Not saved/.test(n.textContent); }, null, { timeout: 15000 });
    await page.waitForFunction((pk) => !MyNodes.has(pk), B.public_key, { timeout: 5000 });
    await page.waitForTimeout(800);
    const after = await hero();
    assert(JSON.stringify(after) === JSON.stringify(before), 'heading before ' + JSON.stringify(before) + ', after ' + JSON.stringify(after));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  });

  // ── 3. the edge-swipe tip ───────────────────────────────────────────────
  await step('3. tablet: after the edge swipe opened the drawer, the tip is seen and does not come back', async () => {
    const { ctx, page } = await newCtx({ ctx: { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true }, seen: [] });
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.gesture-hint-dock', { state: 'attached', timeout: 15000 });
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', 30, 400);
    for (let x = 40; x <= 420; x += 40) await touch('touchMove', x, 400);
    await touch('touchEnd', 420, 400);
    await page.waitForFunction(() => window.__navDrawer && __navDrawer.isOpen(), null, { timeout: 5000 });
    const seen = await page.evaluate(() => localStorage.getItem('meshcore-gesture-hints-edge-drawer'));
    assert(seen === 'seen', 'edge-drawer hint after the drawer opened: ' + seen);
    await page.evaluate(() => __navDrawer.close());
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1800);
    assert((await page.locator('.gesture-hint-dock').count()) === 0, 'the tip came back');
    await ctx.close();
  });

  // ── 4. printing Wire ────────────────────────────────────────────────────
  await step('4. Wire: in print media the page text is visible', async () => {
    const { ctx, page } = await newCtx({ ctx: { viewport: { width: 1280, height: 800 } } });
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.wire-page h2', { timeout: 15000 });
    await page.emulateMedia({ media: 'print' });
    const vis = await page.evaluate(() => getComputedStyle(document.querySelector('.wire-page h2')).visibility);
    assert(vis === 'visible', 'the Wire heading is ' + vis + ' in print');
    await ctx.close();
  });

  // ── 5. the "NB hash" text ───────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step(`5. Prefix Tool, ${theme}: the "NB hash" text has 4.5:1 contrast`, async () => {
      const { ctx, page } = await newCtx({ ctx: { viewport: { width: 1280, height: 900 } }, theme });
      await page.goto(BASE + `/#/analytics?tab=prefix-tool&near=${rep.public_key}&reach=2000`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptPlaceStatus p', { timeout: 20000 });
      await page.fill('#ptPrefixInput', rep.public_key.slice(0, 2));
      await page.click('#ptCheckBtn');
      await page.waitForFunction(() => [...document.querySelectorAll('span.text-muted')].some((e) => /B hash$/.test(e.textContent)), null, { timeout: 15000 });
      await page.waitForTimeout(1500); // the tab's fade-in ends
      const r = await page.evaluate(() => {
        const s = [...document.querySelectorAll('span.text-muted')].find((e) => /B hash$/.test(e.textContent));
        const num = (c) => c.match(/[\d.]+/g).map(Number);
        let op = 1; for (let e = s; e; e = e.parentElement) op *= Number(getComputedStyle(e).opacity);
        let bg = s, c;
        while (bg) { c = getComputedStyle(bg).backgroundColor; if (num(c).length < 4 || num(c)[3] > 0) break; bg = bg.parentElement; }
        return { fg: num(getComputedStyle(s).color).slice(0, 3), bg: num(c).slice(0, 3), op };
      });
      const eff = r.fg.map((v, i) => v * r.op + r.bg[i] * (1 - r.op));
      const cr = contrast(eff, r.bg);
      assert(cr >= 4.5, `contrast ${cr.toFixed(2)}:1 (opacity ${r.op})`);
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
