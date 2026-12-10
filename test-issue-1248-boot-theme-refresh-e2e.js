#!/usr/bin/env node
/* #1248: the boot-time theme refresh must not reset what the visitor does.
 *
 * Every cold load ends with one theme-refresh: app.js fetches
 * /api/config/theme, the customizer pipeline emits theme-changed, and app.js
 * turns that into theme-refresh 300 ms later. Pages that rebuild on it threw
 * away an open card or typed text. The theme request is held back here
 * (THEME_DELAY_MS) so the visitor's action lands before the refresh every
 * time, not only on a fast machine.
 *
 *   - Home does not rebuild on theme-refresh: the boot refresh leaves its
 *     elements in place and only updates the config text that changed. With
 *     a node in My Mesh the hero stays "My Mesh" over a server heroTitle.
 *   - Home at 375x560 (touch) and 1280x800: Full health tapped before the
 *     boot refresh is still open 1 s after it; text typed into the search
 *     and a postcode typed into Find your area (within 200 ms of the field
 *     appearing; the fixture server has DAGI on) keep value, focus and caret.
 *     An unfocused postcode keeps its hint; so does an edited postcode in
 *     the first-visit chooser (#/home?postnr=).
 *   - The boot refresh still brings the server's home config to Home.
 *   - The Home recruiting card (#1034 M3) stays drawn over the boot refresh
 *     with no second comparison request, and a refresh with other gap links
 *     replaces only its recruiting links.
 *   - A real customizer theme change re-colours Home (the --accent the page
 *     reads) and keeps the open health card.
 *   - Home: the packet journey and the observer list (still modal) stay
 *     open; removing the last My Mesh node closes its health card, also for
 *     a node claimed from that card; open checklist answers follow their
 *     question, not their place.
 *   - Analytics Prefix Tool: a typed and checked prefix survives a refresh,
 *     and the result stays the one for the checked text.
 *   - Live: the open node pane re-renders without a "Loading…" flash and
 *     its scroll never moves, sampled at every swap; a slow response for a
 *     node opened earlier does not draw over the node opened after it.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1248-boot-theme-refresh-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const THEME_DELAY_MS = 2500;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true },
  { name: '1280x800', viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false },
];

// Counts theme-refresh events from the first script on. The boot refresh is
// the one after the customizer took the server config (initDone): a refresh
// before that (the data-theme set at startup runs the pipeline too) carries
// no server config yet. A step waits for it and proves its action came first.
function countRefreshes() {
  window.__refreshes1248 = 0;
  window.__bootRefreshed1248 = false;
  window.addEventListener('theme-refresh', () => {
    window.__refreshes1248++;
    if (window._customizerV2 && window._customizerV2.initDone) window.__bootRefreshed1248 = true;
  });
}

async function newPage(browser, vp, { nodes, heroTitle, level, home, siteName, gapLinks } = {}) {
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.hasTouch, isMobile: vp.isMobile });
  await ctx.addInitScript(countRefreshes);
  await ctx.addInitScript(([myNodes, lvl]) => {
    if (lvl === 'none') localStorage.removeItem('meshcore-user-level');
    else localStorage.setItem('meshcore-user-level', lvl);
    localStorage.setItem('meshcore-my-nodes', JSON.stringify(myNodes));
  }, [nodes || [], level || 'experienced']);
  await ctx.route('**/api/config/theme', async (route) => {
    const res = await route.fetch();
    const body = await res.json().catch(() => ({}));
    await new Promise(r => setTimeout(r, THEME_DELAY_MS));
    if (heroTitle) body.home = Object.assign({}, body.home, { heroTitle });
    if (home) body.home = Object.assign({}, body.home, typeof home === 'function' ? home() : home);
    if (siteName) body.branding = Object.assign({}, body.branding, { siteName });
    await route.fulfill({ response: res, json: body });
  });
  // gapLinks: dagiGapLinks routed into the real client config, which turns
  // on the Home recruiting card (#1034 M3; the fixture server has DAGI on).
  if (gapLinks) {
    await ctx.route(/\/api\/config\/client$/, async (route) => {
      try {
        const real = await (await route.fetch()).json();
        real.dagiGapLinks = gapLinks;
        await route.fulfill({ json: real });
      } catch (_) { /* the context closed while this was in flight */ }
    });
  }
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  return { ctx, page };
}

async function refreshes(page) { return page.evaluate(() => window.__refreshes1248); }
async function bootRefreshed(page) { return page.evaluate(() => window.__bootRefreshed1248); }
async function waitForBootRefresh(page) {
  await page.waitForFunction(() => window.__bootRefreshed1248, null, { timeout: THEME_DELAY_MS + 10000 });
  await page.waitForTimeout(1000);
}
async function tap(page, vp, selector) {
  if (vp.hasTouch) await page.tap(selector); else await page.click(selector);
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error('test-issue-1248-boot-theme-refresh-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1248-boot-theme-refresh-e2e.js: SKIP (Chromium unavailable)');
    process.exit(0);
  }

  console.log('\n=== #1248 boot theme refresh E2E against ' + BASE + ' ===');
  const res = await fetch(BASE + '/api/nodes?limit=1');
  const node = ((await res.json()).nodes || [])[0];
  if (!node) { console.error('no node in the fixture'); process.exit(1); }
  const myNodes = [{ pubkey: node.public_key, name: node.name || 'Node', addedAt: new Date().toISOString() }];
  const repeater = ((await (await fetch(BASE + '/api/nodes?limit=200')).json()).nodes || []).find(n => n.role === 'repeater');
  if (!repeater) { console.error('no repeater in the fixture'); process.exit(1); }
  const myRepeater = [{ pubkey: repeater.public_key, name: repeater.name || 'Repeater', addedAt: new Date().toISOString() }];

  for (const vp of VIEWPORTS) {
    await step(`Home ${vp.name}: Full health tapped on a cold load is still open 1 s after the boot refresh`, async () => {
      const { ctx, page } = await newPage(browser, vp, { nodes: myNodes });
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.mnc-btn[data-action="health"]');
        assert(!(await bootRefreshed(page)), 'the boot refresh came before the tap; the step proves nothing');
        await tap(page, vp, '.mnc-btn[data-action="health"]');
        await page.waitForSelector('#homeHealth.visible .health-banner');
        await waitForBootRefresh(page);
        const open = await page.evaluate(() => {
          const card = document.getElementById('homeHealth');
          return !!card && card.classList.contains('visible') && !!card.querySelector('.health-banner');
        });
        assert(open, 'the health card closed after the boot refresh');
      } finally { await ctx.close(); }
    });

    await step(`Home ${vp.name}: text typed into the search keeps its value, focus and caret`, async () => {
      const { ctx, page } = await newPage(browser, vp, { nodes: myNodes });
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#homeSearch');
        assert(!(await bootRefreshed(page)), 'the boot refresh came before typing');
        await tap(page, vp, '#homeSearch');
        await page.keyboard.type('zz1248');
        await page.keyboard.press('ArrowLeft');
        await waitForBootRefresh(page);
        const s = await page.evaluate(() => {
          const input = document.getElementById('homeSearch');
          return { value: input.value, focused: document.activeElement === input, caret: input.selectionStart };
        });
        assert(s.value === 'zz1248', 'search text lost: ' + JSON.stringify(s.value));
        assert(s.focused, 'search lost focus');
        assert(s.caret === 5, 'caret moved to ' + s.caret);
      } finally { await ctx.close(); }
    });

    await step(`Home ${vp.name}: a postcode typed into Find your area keeps its value, focus and caret`, async () => {
      const { ctx, page } = await newPage(browser, vp);
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#homeAreaInput');
        const t0 = Date.now();
        await tap(page, vp, '#homeAreaInput');
        await page.keyboard.type('800');
        await page.keyboard.press('ArrowLeft');
        const typedMs = Date.now() - t0;
        assert(typedMs < 200, `typing took ${typedMs} ms, not within 200 ms of the field appearing`);
        assert(!(await bootRefreshed(page)), 'the boot refresh came before typing');
        const hintBefore = await page.textContent('#homeAreaHint');
        await waitForBootRefresh(page);
        const s = await page.evaluate(() => {
          const input = document.getElementById('homeAreaInput');
          return input && { value: input.value, focused: document.activeElement === input, caret: input.selectionStart,
            hint: document.getElementById('homeAreaHint').textContent };
        });
        assert(s, 'the area block is gone after the boot refresh');
        assert(s.value === '800', 'postcode lost: ' + JSON.stringify(s.value));
        assert(s.focused, 'postcode field lost focus');
        assert(s.caret === 2, 'caret moved to ' + s.caret);
        assert(s.hint === hintBefore, `hint changed: ${JSON.stringify(hintBefore)} → ${JSON.stringify(s.hint)}`);
      } finally { await ctx.close(); }
    });
  }

  const desktop = VIEWPORTS[1];

  await step('Home: the boot refresh does not rebuild Home', async () => {
    const { ctx, page } = await newPage(browser, desktop, { nodes: myNodes, level: 'new', heroTitle: 'Boot hero 1248' });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#myNodesGrid .my-node-card');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before the elements were marked');
      const hero = () => page.evaluate(() => [document.querySelector('.home-hero > h1').textContent,
        document.querySelector('.home-hero > p').textContent]);
      const heroBefore = await hero();
      assert(heroBefore[0] === 'My Mesh', 'hero before the boot refresh: ' + heroBefore[0]);
      await page.evaluate(() => {
        window.__kept1248 = ['homeSearch', 'homeAreaSlot', 'myNodesGrid', 'homeHealth', 'homeJourney', 'homeObserversDialog', 'homeStats', 'homeGapCard']
          .map(id => document.getElementById(id));
      });
      await waitForBootRefresh(page);
      const gone = await page.evaluate(() => window.__kept1248
        .filter(el => !el || !el.isConnected || document.getElementById(el.id) !== el).map(el => el && el.id));
      assert(gone.length === 0, 'rebuilt by the boot refresh: ' + gone.join(', '));
      // With a node in My Mesh the hero stays "My Mesh": the server's
      // heroTitle (Boot hero 1248) must not replace it (review R1).
      const heroAfter = await hero();
      assert(JSON.stringify(heroAfter) === JSON.stringify(heroBefore),
        'hero changed by the boot refresh: ' + JSON.stringify(heroBefore) + ' → ' + JSON.stringify(heroAfter));
    } finally { await ctx.close(); }
  });

  await step('Home: the recruiting card stays drawn over the boot refresh, and a refresh patches its links in place', async () => {
    const { ctx, page } = await newPage(browser, desktop,
      { gapLinks: { observerGuideUrl: '/observer/', hardwareUrl: 'https://example.org/hardware/' } });
    const cmpReqs = [];
    page.on('request', (r) => { if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) cmpReqs.push(r.url()); });
    const card = () => page.evaluate(() => {
      const c = document.getElementById('homeGapCard');
      const kept = window.__gap1248.every((el) => el && el.isConnected);
      return { kept, hidden: c.hidden, links: [...c.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')]) };
    });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#homeGapCard:not([hidden]) .home-gap-title');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before the card was drawn');
      await page.evaluate(() => {
        const c = document.getElementById('homeGapCard');
        window.__gap1248 = [c, c.querySelector('.home-gap-title'), c.querySelector('.home-gap-links'), ...c.querySelectorAll('a')];
      });
      const before = await card();
      await waitForBootRefresh(page);
      const after = await card();
      assert(after.kept && !after.hidden, 'the boot refresh rebuilt or hid the card');
      assert(JSON.stringify(after.links) === JSON.stringify(before.links), 'links changed: ' + JSON.stringify(after.links));
      // A refresh with other gap links (as a changed client config would
      // bring): only the recruiting links change; the card is not redrawn.
      await page.evaluate(() => {
        const c = document.getElementById('homeGapCard');
        window.__gap1248 = [c, c.querySelector('.home-gap-title'), c.querySelector('.home-gap-links'), ...c.querySelectorAll('.home-gap-view')];
        window.MC_DAGI_GAP_LINKS = { observerGuideUrl: '/observer-1248/', hardwareUrl: '' };
        window.dispatchEvent(new CustomEvent('theme-refresh'));
      });
      const patched = await card();
      assert(patched.kept && !patched.hidden, 'the refresh rebuilt or hid the card');
      const recruit = patched.links.filter(l => !l[1].startsWith('#'));
      assert(JSON.stringify(recruit) === JSON.stringify([['Set up an observer', '/observer-1248/']]),
        'recruiting links after the refresh: ' + JSON.stringify(recruit));
      assert(cmpReqs.length === 1, 'comparison requests: ' + cmpReqs.length);
    } finally { await ctx.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close(); }
  });

  await step('Home: an unfocused postcode keeps its value and hint across the boot refresh', async () => {
    const { ctx, page } = await newPage(browser, desktop);
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#homeAreaInput');
      await page.click('#homeAreaInput');
      await page.keyboard.type('800');
      await page.evaluate(() => document.getElementById('homeAreaInput').blur());
      assert(!(await bootRefreshed(page)), 'the boot refresh came before typing');
      const hintBefore = await page.textContent('#homeAreaHint');
      assert(hintBefore.trim(), 'no hint for the typed postcode');
      await waitForBootRefresh(page);
      const s = await page.evaluate(() => {
        const input = document.getElementById('homeAreaInput');
        return input && { value: input.value, focused: document.activeElement === input,
          hint: document.getElementById('homeAreaHint').textContent };
      });
      assert(s, 'the area block is gone after the boot refresh');
      assert(s.value === '800', 'postcode lost: ' + JSON.stringify(s.value));
      assert(!s.focused, 'the field took focus');
      assert(s.hint === hintBefore, `hint changed: ${JSON.stringify(hintBefore)} → ${JSON.stringify(s.hint)}`);
    } finally { await ctx.close(); }
  });

  for (const vp of VIEWPORTS) {
    await step(`Home chooser ${vp.name}: a first-time visitor's edited postcode survives the boot refresh`, async () => {
      const { ctx, page } = await newPage(browser, vp, { level: 'none', siteName: 'Boot site 1248' });
      try {
        await page.goto(BASE + '/#/home?postnr=8000', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.home-chooser');
        await page.waitForFunction(() => document.getElementById('homeAreaInput')?.value === '8000');
        assert(!(await bootRefreshed(page)), 'the boot refresh came before editing');
        await tap(page, vp, '#homeAreaInput');
        await page.keyboard.press('End');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.type('2');
        await waitForBootRefresh(page);
        const s = await page.evaluate(() => {
          const input = document.getElementById('homeAreaInput');
          return input && { value: input.value, focused: document.activeElement === input,
            chooser: !!document.querySelector('.home-chooser'),
            title: document.querySelector('.home-chooser > h1')?.textContent };
        });
        assert(s && s.chooser, 'the chooser or its area block is gone');
        assert(s.title === 'Welcome to Boot site 1248', 'chooser title after boot: ' + s.title);
        assert(s.value === '802', 'edited postcode lost: ' + JSON.stringify(s.value));
        assert(s.focused, 'postcode field lost focus');
      } finally { await ctx.close(); }
    });
  }

  await step('Home: a packet journey opened before the boot refresh stays open', async () => {
    const { ctx, page } = await newPage(browser, desktop, { nodes: myRepeater });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.mnc-btn[data-action="health"]');
      await page.click('.mnc-btn[data-action="health"]');
      await page.waitForSelector('#homeHealth.visible .timeline-item');
      await page.click('#homeHealth .timeline-item');
      await page.waitForSelector('#homeJourney.visible');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before the journey was opened');
      const journey = await page.textContent('#homeJourney');
      await waitForBootRefresh(page);
      const s = await page.evaluate(() => {
        const el = document.getElementById('homeJourney');
        return { open: !!el && el.classList.contains('visible'), text: el && el.textContent };
      });
      assert(s.open, 'the packet journey closed on the boot refresh');
      assert(s.text === journey, 'the packet journey changed');
    } finally { await ctx.close(); }
  });

  await step('Home: removing the last node closes a health card claimed from that card', async () => {
    const { ctx, page } = await newPage(browser, desktop);
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await waitForBootRefresh(page);
      await page.click('#homeSearch');
      await page.keyboard.type(repeater.public_key.slice(0, 12));
      const item = `.suggest-item[data-key="${repeater.public_key}"] .suggest-main`;
      await page.waitForSelector(item);
      await page.click(item);
      await page.waitForSelector('#homeHealth.visible .health-claim');
      await page.click('#homeHealth .health-claim');
      await page.waitForSelector('#myNodesGrid .my-node-card .mnc-remove');
      await page.click('#myNodesGrid .mnc-remove');
      await page.waitForFunction(() => {
        const o = document.querySelector('.onboarding-prompt');
        return o && o.style.display !== 'none';
      });
      const open = await page.evaluate(() => !!document.querySelector('#homeHealth.visible'));
      assert(!open, 'the stale health card of the removed node stayed open');
    } finally { await ctx.close(); }
  });

  await step('Home: the boot refresh still brings the server home config', async () => {
    const { ctx, page } = await newPage(browser, desktop, { heroTitle: 'Boot hero 1248',
      home: { heroSubtitle: 'Boot subtitle 1248', footerLinks: [{ label: 'Boot link 1248', url: '#/packets' }] } });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.home-hero h1');
      // Not waitForBootRefresh: this step must fail on its content when the
      // boot refresh is suppressed, not on a missing event.
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: THEME_DELAY_MS + 10000 });
      await page.waitForTimeout(1300);
      const h1 = await page.textContent('.home-hero h1');
      assert(h1.trim() === 'Boot hero 1248', 'hero title after boot: ' + h1);
      const sub = await page.textContent('.home-hero > p');
      assert(sub.trim() === 'Boot subtitle 1248', 'hero subtitle after boot: ' + sub);
      const links = await page.textContent('.home-footer-links');
      assert(links.trim() === 'Boot link 1248', 'footer links after boot: ' + links.trim().replace(/\s+/g, ' '));
    } finally { await ctx.close(); }
  });

  await step('Home: a customizer theme change re-colours Home and keeps the open health card', async () => {
    const { ctx, page } = await newPage(browser, desktop, { nodes: myNodes });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.mnc-btn[data-action="health"]');
      await waitForBootRefresh(page);
      await page.click('.mnc-btn[data-action="health"]');
      await page.waitForSelector('#homeHealth.visible .health-banner');
      const before = await refreshes(page);
      await page.evaluate(() => window._customizerV2.setOverride('theme', 'accent', '#123456'));
      await page.waitForFunction((n) => window.__refreshes1248 > n, before);
      const r = await page.evaluate(() => ({
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase(),
        open: !!document.querySelector('#homeHealth.visible .health-banner'),
      }));
      assert(r.accent === '#123456', '--accent after the change: ' + r.accent);
      assert(r.open, 'the health card closed on a customizer change');
    } finally { await ctx.close(); }
  });

  await step('Home: removing the last My Mesh node closes its health card', async () => {
    const { ctx, page } = await newPage(browser, desktop, { nodes: myNodes });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.mnc-btn[data-action="health"]');
      await waitForBootRefresh(page);
      await page.click('.mnc-btn[data-action="health"]');
      await page.waitForSelector('#homeHealth.visible .health-banner');
      await page.click('.mnc-remove');
      await page.waitForSelector('.onboarding-prompt');
      const open = await page.evaluate(() => !!document.querySelector('#homeHealth.visible'));
      assert(!open, 'the health card of the removed node stayed open');
    } finally { await ctx.close(); }
  });

  await step('Home: the observer list stays open and modal over the boot refresh, and closing it returns focus to its opener', async () => {
    const { ctx, page } = await newPage(browser, desktop, { nodes: myRepeater });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      const sel = '.mnc-view-all:not([hidden])';
      await page.waitForSelector(sel);
      assert(!(await bootRefreshed(page)), 'the boot refresh came before the list was opened');
      await page.click(sel);
      await page.waitForSelector('#homeObserversDialog[open]');
      await waitForBootRefresh(page);
      const d = await page.evaluate(() => {
        const el = document.getElementById('homeObserversDialog');
        return { open: el.open, modal: el.matches(':modal') };
      });
      assert(d.open, 'the observer list closed on the refresh');
      assert(d.modal, 'the observer list is no longer modal after the refresh');
      await page.click('#homeObserversDialog .mnc-dialog-close');
      // The close event, which moves focus, fires a task after close().
      await page.waitForFunction(() => !document.getElementById('homeObserversDialog').open);
      await page.waitForTimeout(200);
      const f = await page.evaluate((key) => {
        const a = document.activeElement;
        return { ok: !!a && a.isConnected && a.matches('.mnc-view-all') && a.dataset.key === key, what: a && (a.className || a.tagName) };
      }, repeater.public_key);
      assert(f.ok, 'focus after closing is on ' + f.what);
    } finally { await ctx.close(); }
  });

  await step('Home: open checklist answers follow their question, not their place in the list', async () => {
    // The boot list has as many items as the list on screen before it, with
    // other questions: the boot refresh must not open the item at the same
    // place. The list on screen is the one after the first (pre-config)
    // refresh; the held-back theme response is built once it is counted.
    let count = 0;
    const home = () => ({
      steps: Array.from({ length: count }, (_, i) => ({ emoji: '', title: 'Server step ' + i, description: 'Answer ' + i })),
      checklist: [],
    });
    const { ctx, page } = await newPage(browser, desktop, { level: 'new', home });
    try {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__refreshes1248 >= 1);
      await page.waitForSelector('.checklist-item');
      count = await page.locator('.checklist-item').count();
      assert(count >= 3, 'checklist has only ' + count + ' items');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before opening an answer');
      await page.locator('.checklist-q').nth(2).click();
      await waitForBootRefresh(page);
      const afterBoot = await page.evaluate(() => Array.from(document.querySelectorAll('.checklist-item.open .checklist-q')).map(q => q.textContent.trim()));
      assert(afterBoot.length === 0, 'another question opened after the boot refresh: ' + afterBoot.join(' | '));
      await page.locator('.checklist-q').nth(1).click();
      const before = await refreshes(page);
      await page.evaluate(() => window._customizerV2.setOverride('theme', 'accent', '#123456'));
      await page.waitForFunction((n) => window.__refreshes1248 > n, before);
      const afterChange = await page.evaluate(() => Array.from(document.querySelectorAll('.checklist-item.open .checklist-q')).map(q => q.textContent.trim()));
      assert(afterChange.length === 1 && afterChange[0] === 'Server step 1', 'open answers after a customizer change: ' + afterChange.join(' | '));
    } finally { await ctx.close(); }
  });

  await step('Analytics Prefix Tool: a typed and checked prefix survives the boot refresh', async () => {
    const { ctx, page } = await newPage(browser, desktop);
    try {
      await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptPrefixInput');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before typing');
      await page.click('#ptPrefixInput');
      await page.keyboard.type('A3');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('ptCheckerResults')?.childElementCount > 0);
      await waitForBootRefresh(page);
      const s = await page.evaluate(() => {
        const input = document.getElementById('ptPrefixInput');
        return {
          value: input && input.value,
          focused: document.activeElement === input,
          results: document.getElementById('ptCheckerResults')?.childElementCount || 0,
        };
      });
      assert(s.value === 'A3', 'prefix lost: ' + JSON.stringify(s.value));
      assert(s.focused, 'prefix input lost focus');
      assert(s.results > 0, 'check result lost');
    } finally { await ctx.close(); }
  });

  await step('Analytics Prefix Tool: a refresh re-checks the checked prefix, not text edited since', async () => {
    const { ctx, page } = await newPage(browser, desktop);
    try {
      await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptPrefixInput');
      assert(!(await bootRefreshed(page)), 'the boot refresh came before typing');
      await page.click('#ptPrefixInput');
      await page.keyboard.type('A3');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.getElementById('ptCheckerResults')?.childElementCount > 0);
      const shown = await page.textContent('#ptCheckerResults');
      await page.keyboard.type('B'); // edited, not checked: "A3B" would be an error
      await waitForBootRefresh(page);
      const s = await page.evaluate(() => ({
        value: document.getElementById('ptPrefixInput')?.value,
        result: document.getElementById('ptCheckerResults')?.textContent,
      }));
      assert(s.value === 'A3B', 'edited text lost: ' + JSON.stringify(s.value));
      assert(s.result === shown, 'the result changed to: ' + s.result);
    } finally { await ctx.close(); }
  });

  await step('Live: the open node pane re-renders without a Loading flash and keeps its scroll', async () => {
    const { ctx, page } = await newPage(browser, { viewport: { width: 1280, height: 500 } });
    try {
      await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await waitForBootRefresh(page);
      await page.waitForSelector('#liveMap .live-node-marker');
      await page.locator('#liveMap .live-node-marker').first().dispatchEvent('click'); // a marker under another overlay
      await page.waitForFunction(() => {
        const c = document.getElementById('nodeDetailContent');
        return c && c.textContent.trim() && !/Loading…/.test(c.textContent);
      });
      await page.waitForTimeout(800); // the paths section fills in
      const scrolled = await page.evaluate(() => {
        const panel = document.getElementById('liveNodeDetail');
        const content = document.getElementById('nodeDetailContent');
        const el = content.scrollHeight > content.clientHeight ? content : panel;
        // Scrolled to the bottom: a re-render that is shorter for a moment
        // (the paths section still loading) would pull it up.
        el.scrollTop = el.scrollHeight;
        window.__sawLoading1248 = false;
        // Sampled at every swap, right after it (the observer runs before
        // the next task), so a jump to the top that a later restore puts
        // back still fails the step.
        window.__scrollSamples1248 = [];
        new MutationObserver(() => {
          if (/Loading…/.test(content.textContent)) window.__sawLoading1248 = true;
          window.__scrollSamples1248.push(el.scrollTop);
        }).observe(content, { childList: true, subtree: true, characterData: true });
        return { id: el.id, top: el.scrollTop };
      });
      assert(scrolled.top > 0, 'the node pane does not scroll at this size');
      const before = await refreshes(page);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-changed')));
      await page.waitForFunction((n) => window.__refreshes1248 > n, before);
      await page.waitForTimeout(1000);
      const after = await page.evaluate((id) => ({
        loading: window.__sawLoading1248,
        top: document.getElementById(id).scrollTop,
        samples: window.__scrollSamples1248,
      }), scrolled.id);
      assert(!after.loading, 'the pane flashed Loading… on the refresh');
      assert(after.samples.length > 0, 'the pane was not re-rendered');
      assert(after.samples.every(t => t === scrolled.top), 'scroll jumped during the re-render: ' + after.samples.join(', '));
      assert(after.top === scrolled.top, `scroll moved ${scrolled.top} → ${after.top}`);
    } finally { await ctx.close(); }
  });

  await step('Live: a slow response for the node opened first does not replace the node opened after it', async () => {
    const { ctx, page } = await newPage(browser, desktop);
    try {
      const requested = [];
      await ctx.route('**/api/nodes/*', async (route) => {
        const key = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
        requested.push(key);
        if (requested.length === 1) await new Promise(r => setTimeout(r, 1500));
        await route.continue();
      });
      await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await waitForBootRefresh(page);
      await page.waitForSelector('#liveMap .live-node-marker');
      const markers = page.locator('#liveMap .live-node-marker');
      assert(await markers.count() >= 2, 'fewer than two node markers');
      await markers.nth(0).dispatchEvent('click');
      await markers.nth(1).dispatchEvent('click');
      await page.waitForTimeout(2500);
      assert(requested.length >= 2 && requested[0] !== requested[1], 'requests: ' + requested.join(', '));
      const second = (await (await fetch(BASE + '/api/nodes/' + encodeURIComponent(requested[1]))).json()).node;
      const first = (await (await fetch(BASE + '/api/nodes/' + encodeURIComponent(requested[0]))).json()).node;
      assert((second.name || '') !== (first.name || ''), 'the two nodes share a name; the step proves nothing');
      const shown = await page.textContent('#nodeDetailContent h3');
      assert(shown.trim() === (second.name || 'Unknown'), `pane shows ${JSON.stringify(shown)}, not the node opened last (${JSON.stringify(second.name)})`);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
