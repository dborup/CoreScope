/**
 * E2E (#995): the Packets saved-filters menu must not leak a `document` click
 * listener per visit.
 *
 * Visits Packets -> Nodes -> Packets five times in one page (SPA, no reload)
 * and counts the `click` listeners on `document` through CDP
 * DOMDebugger.getEventListeners. The count after five round trips must equal
 * the count after one, and while on Nodes the menu's listener must be gone.
 * Counting runs at 375x560 with touch; the open/close tap check runs at 601x560
 * (the Saved button is not reachable at <=600px, see the note in the test).
 *
 * Mutants (each must fail this suite):
 *   M1  filter-ux.js re-arms without removing the previous listener
 *   M2  packets.js destroy() no longer calls FilterUX.destroy()
 *   M3  FilterUX.destroy() is a no-op
 *
 * Usage: BASE_URL=http://localhost:13995 node test-issue-995-saved-menu-listener-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function docClickListeners(cdp) {
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'document' });
  const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
  return listeners.filter(l => l.type === 'click').length;
}
async function gotoPackets(page) {
  await page.evaluate(() => { location.hash = '#/packets'; });
  await page.waitForSelector('#filterSavedTrigger', { state: 'attached', timeout: 15000 });
}
// On a phone the filter bar is collapsed behind #filterToggleBtn; open it by tap.
async function openFilters(page) {
  if (await page.locator('#filterSavedTrigger').isVisible()) return;
  const t = await page.locator('#filterToggleBtn').boundingBox();
  await page.touchscreen.tap(t.x + t.width / 2, t.y + t.height / 2);
  await page.waitForSelector('#filterSavedTrigger', { state: 'visible', timeout: 5000 });
}
async function gotoNodes(page) {
  await page.evaluate(() => { location.hash = '#/nodes'; });
  await page.waitForSelector('#nodesTable, .nodes-page, #nodesBody', { timeout: 15000 });
  await page.waitForFunction(() => !document.getElementById('filterSavedTrigger'), null, { timeout: 5000 });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #995 saved-filters menu listener leak E2E against ${BASE} ===`);

  const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app', { timeout: 15000 });
  await gotoNodes(page);
  const base = await docClickListeners(cdp);

  await gotoPackets(page);
  const afterOne = await docClickListeners(cdp);

  await step('one Packets visit adds the menu listener (probe sanity: count rises)', async () => {
    assert(afterOne > base, `document click listeners ${base} -> ${afterOne}`);
  });

  for (let i = 0; i < 5; i++) { await gotoNodes(page); await gotoPackets(page); }
  const afterSix = await docClickListeners(cdp);

  await step('five more Packets -> Nodes -> Packets round trips do not grow document click listeners', async () => {
    assert(afterSix === afterOne, `listeners after 1 visit ${afterOne}, after 6 visits ${afterSix}`);
  });

  await step('leaving Packets takes the menu listener off document', async () => {
    await gotoNodes(page);
    const away = await docClickListeners(cdp);
    assert(away === base, `on Nodes: ${away} listeners, baseline ${base}`);
    await gotoPackets(page);
  });

  // Reachability note: at <=600px `#pktLeft .pkt-filter-expr { display:none !important }`
  // (style.css, pre-existing) hides the expression box and with it the Saved
  // button, so no real tap can open the menu at 375x560. The open/close tap
  // check therefore runs at 601x560 with touch, the narrowest reachable width;
  // the listener-count steps above run at 375x560.
  await step('601x560 touch: tap opens the saved menu, a tap outside closes it', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 601, height: 560 }, hasTouch: true, isMobile: true });
    const pg = await ctx2.newPage();
    await pg.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await pg.waitForSelector('#filterSavedTrigger', { state: 'attached', timeout: 15000 });
    await openFilters(pg);
    const hidden = () => pg.evaluate(() => document.getElementById('filterSavedMenu').classList.contains('hidden'));
    assert(await hidden(), 'menu should start hidden');
    const b = await pg.locator('#filterSavedTrigger').boundingBox();
    await pg.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    await pg.waitForFunction(() => !document.getElementById('filterSavedMenu').classList.contains('hidden'), null, { timeout: 3000 });
    const m = await pg.locator('#filterSavedMenu').boundingBox();
    // Blank spot on the Saved button's row, right of it and clear of the menu.
    const ox = 450, oy = b.y + b.height / 2;
    const hit = await pg.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e && (e.closest('a,button,tr,input,select') ? e.closest('a,button,tr,input,select').tagName : ''); }, [ox, oy]);
    assert(!hit, 'outside point is on an interactive element: ' + hit);
    assert(!(ox >= m.x && ox <= m.x + m.width && oy >= m.y && oy <= m.y + m.height), 'outside point lies inside the menu');
    await pg.touchscreen.tap(ox, oy);
    await pg.waitForFunction(() => document.getElementById('filterSavedMenu').classList.contains('hidden'), null, { timeout: 3000 });
    await ctx2.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
