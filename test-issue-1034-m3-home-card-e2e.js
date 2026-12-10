#!/usr/bin/env node
/* Issue #1034 M3 — the Home page recruiting card (public/home-gap-card.js).
 *
 * Against the real Go server: its real GET /api/config/client (dagi true;
 * dagiGapLinks added by a route where a step needs them, as the server
 * sends them when dagi.gapLinks is set; the fixture server has none) and
 * its real GET /api/analytics/dagi-areas?layer=kommune. Home never asks
 * for the 29 KB GET /api/config/dagi for the card (#1039 M1 fetches it
 * only once the postnummer field is touched): every step checks that. The fixture has no node
 * inside Denmark, so every real kommune is empty; where a step needs a mix,
 * the real rows (real codes and names) get synthetic numbers and gaps in
 * the server's shape (one definition, #1117), as the M2 suite does.
 *
 *  1. Phone 375x560 (touch), light and dark, cold start on #/home: the card
 *     shows "We are missing observers in N kommuner" (N = the observer
 *     gaps), the top 3 by active repeaters (ties in Danish name order), the
 *     repeater line and the configured links, from ONE comparison request.
 *     Its colours are the theme's tokens; nothing scrolls sideways. A real
 *     tap on "See all gaps" opens Analytics › Areas (DAGI) with the No
 *     observer gap list; Back to Home draws the card again with no new
 *     request (the client TTL).
 *  2. Desktop 1440x900, light and dark: the same card; the recruiting
 *     links (a site path in this tab, an absolute URL in a new tab with
 *     noopener); a javascript: link is dropped. A click on "See them"
 *     opens the No repeater gap list.
 *  3. Hidden, 375x560 light and 1440x900 dark: the real config (no
 *     dagiGapLinks) and a DAGI-off client config (dagi: false, with
 *     dagiGapLinks) leave the card hidden and send no comparison request.
 *  4. The real rows, unrouted (every fixture kommune is empty): the card
 *     counts all of them as observer gaps and lists the first 3 in Danish
 *     name order.
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1034-m3-home-card-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const LINKS = { observerGuideUrl: '/observer/', hardwareUrl: 'https://example.org/hardware/' };
const COLLATOR = new Intl.Collator('da');

// Deterministic synthetic numbers and gaps on the real rows, in the
// server's one definition: no-repeater = no repeater with a position (a
// stale one counts), no-observer = no listed observer, an empty area has
// all three. Several rows tie on active repeaters, so the name order shows.
function populate(resp) {
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n;
    r.repeaters = n % 5 === 0 ? 0 : Math.floor(n * 0.8);
    r.activeRepeaters = i % 7 === 3 ? 0 : r.repeaters;
    r.observersListed = n % 4;
    r.observers = Math.min(r.observersListed, n % 3);
    const gaps = [];
    if (!n) gaps.push('no-nodes', 'no-repeater', 'no-observer');
    else {
      if (!r.repeaters) gaps.push('no-repeater');
      if (!r.observersListed) gaps.push('no-observer');
    }
    if (gaps.length) r.gaps = gaps; else delete r.gaps;
  });
  return resp;
}

// The expected card, computed here from the rows (not by the page's code).
function expected(rows) {
  const has = (r, f) => Array.isArray(r.gaps) && r.gaps.includes(f);
  const obs = rows.filter((r) => has(r, 'no-observer'));
  const top = obs.slice().sort((a, b) => (b.activeRepeaters || 0) - (a.activeRepeaters || 0) || COLLATOR.compare(a.name, b.name) || (a.code < b.code ? -1 : 1))
    .slice(0, 3).map((r) => `${r.name} · ${r.activeRepeaters} active repeater${r.activeRepeaters === 1 ? '' : 's'}`);
  return { obs: obs.length, rep: rows.filter((r) => has(r, 'no-repeater')).length, top };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1034 M3 Home recruiting card against ${BASE} ===\n`);
  const errors = [];

  const realGet = async (u) => {
    const ctx = await browser.newContext();
    const r = await ctx.request.get(BASE + u);
    const j = await r.json();
    await ctx.close();
    return j;
  };
  const realKommune = await realGet('/api/analytics/dagi-areas?layer=kommune');
  const realConfig = await realGet('/api/config/client');
  assert(realConfig.dagi === true, 'the test server has DAGI off');
  assert(!realConfig.dagiGapLinks, 'the test server has dagi.gapLinks: the hidden step needs none');
  const synth = expected(populate(JSON.parse(JSON.stringify(realKommune))).rows);
  assert(synth.obs > 3 && synth.rep > 0, 'the synthetic rows have too few gaps');

  // o.links: dagiGapLinks routed into the real client config; o.dagiOff:
  // dagi false (the links left in, so the card's own DAGI check is tested);
  // o.real: the real comparison rows.
  async function cold(viewport, touch, theme, o) {
    o = o || {};
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        localStorage.setItem('meshcore-user-level', 'experienced');
        localStorage.removeItem('meshcore-dagi-filter');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, theme);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const cmpReqs = [];
    let configDone = false;
    const dagiCfgReqs = []; // GET /api/config/dagi: Home must send none (#1039)
    page.on('request', (r) => { if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) cmpReqs.push(r.url()); });
    page.on('request', (r) => { if (/\/api\/config\/dagi(\?|$)/.test(r.url())) dagiCfgReqs.push(r.url()); });
    page.on('requestfinished', (r) => { if (/\/api\/config\/client$/.test(r.url())) configDone = true; });
    if (!o.real) {
      await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
        try {
          const real = await (await route.fetch()).json();
          await route.fulfill({ json: populate(real) });
        } catch (_) { /* the context closed while this was in flight */ }
      });
    }
    if (o.links || o.dagiOff) {
      await ctx.route(/\/api\/config\/client$/, async (route) => {
        try {
          const real = await (await route.fetch()).json();
          if (o.links) real.dagiGapLinks = o.links;
          if (o.dagiOff) real.dagi = false;
          await route.fulfill({ json: real });
        } catch (_) { /* the context closed while this was in flight */ }
      });
    }
    return { ctx, page, cmpReqs, dagiCfgReqs, configDone: () => configDone };
  }
  // A route still in flight when the context closes is dropped quietly.
  async function done(ctx) { await ctx.unrouteAll({ behavior: 'ignoreErrors' }); await ctx.close(); }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); }
  const card = (page) => page.evaluate(() => {
    const c = document.getElementById('homeGapCard');
    if (!c) return null;
    return {
      hidden: c.hidden,
      display: getComputedStyle(c).display,
      title: (c.querySelector('.home-gap-title') || {}).textContent || '',
      items: Array.from(c.querySelectorAll('.home-gap-item')).map((li) => li.textContent),
      rep: (c.querySelector('.home-gap-repeaters') || {}).textContent || '',
      links: Array.from(c.querySelectorAll('a')).map((a) => ({ text: a.textContent, href: a.getAttribute('href'), target: a.target, rel: a.rel })),
    };
  });
  const shown = (page) => page.waitForFunction(() => {
    const c = document.getElementById('homeGapCard');
    return c && !c.hidden && c.querySelector('.home-gap-title');
  });
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  const token = (page, n) => page.evaluate((x) => {
    const p = document.createElement('div');
    p.style.color = 'var(' + x + ')';
    document.body.appendChild(p);
    const c = getComputedStyle(p).color;
    p.remove();
    return c;
  }, n);

  function checkCard(c, links) {
    assert(c && !c.hidden && c.display !== 'none', 'the card is hidden');
    assert(c.title === `We are missing observers in ${synth.obs} kommuner`, c.title);
    assert(JSON.stringify(c.items) === JSON.stringify(synth.top), 'top 3: ' + c.items.join(' | ') + ' vs ' + synth.top.join(' | '));
    assert(c.rep === `${synth.rep} kommuner have no repeater. See them`, c.rep);
    const want = [
      ['See them', '#/analytics?tab=dagi-areas&layer=kommune&gap=repeater'],
      ['See all gaps', '#/analytics?tab=dagi-areas&layer=kommune&gap=observer'],
    ];
    if (/^(\/|https?:)/.test(links.observerGuideUrl)) want.push(['Set up an observer', links.observerGuideUrl]);
    if (/^(\/|https?:)/.test(links.hardwareUrl)) want.push(['Recommended hardware', links.hardwareUrl]);
    const got = c.links.map((l) => [l.text, l.href]);
    assert(JSON.stringify(got) === JSON.stringify(want), 'links ' + JSON.stringify(got));
    c.links.forEach((l) => {
      if (/^https?:/.test(l.href)) assert(l.target === '_blank' && /noopener/.test(l.rel), 'an outside link without _blank/noopener: ' + l.href);
      else assert(!l.target, 'a site link opens a new tab: ' + l.href);
    });
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}, cold start, real tap: the card, one request, its tokens; See all gaps opens the No observer list; Back sends nothing`, async () => {
      const { ctx, page, cmpReqs, dagiCfgReqs } = await cold({ width: 375, height: 560 }, true, theme, { links: LINKS });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await shown(page);
      assert(dagiCfgReqs.length === 0, 'Home fetched /api/config/dagi for the card');
      checkCard(await card(page), LINKS);
      assert(cmpReqs.length === 1, 'comparison requests from Home: ' + cmpReqs.length);
      assert(/layer=kommune$/.test(cmpReqs[0]), cmpReqs[0]);
      assert(await noSideways(page, 375), 'sideways scroll with the card');
      // The theme's tokens, not fixed colours.
      const colours = await page.evaluate(() => {
        const s = getComputedStyle(document.getElementById('homeGapCard'));
        return { bg: s.backgroundColor, edge: s.borderLeftColor, fg: s.color };
      });
      assert(colours.bg === await token(page, '--surface-1'), 'background ' + colours.bg);
      assert(colours.edge === await token(page, '--dagi-gap'), 'edge ' + colours.edge);
      assert(colours.fg === await token(page, '--text'), 'text ' + colours.fg);
      assert(colours.bg !== colours.fg, 'text on its own colour');
      await shot(page, `m3-phone-${theme}-card`);

      await tapWhenSettled(page, '.home-gap-links a.home-gap-view', { minHeight: 44 });
      await page.waitForFunction(() => /^#\/analytics\?tab=dagi-areas&layer=kommune&gap=observer$/.test(location.hash));
      await page.waitForFunction(() => {
        const s = document.querySelector('.analytics-dagi-gap-select select');
        return s && s.value === 'observer' && document.querySelectorAll('.analytics-dagi-row').length > 0;
      });
      const count = await page.evaluate(() => (document.querySelector('.analytics-dagi-gap-count') || {}).textContent);
      assert(count === `${synth.obs} of ${realKommune.rows.length} kommuner have no observer.`, 'the Gaps view: ' + count);
      const before = cmpReqs.length; // the Areas tab's own request
      await page.goBack();
      await page.waitForFunction(() => location.hash === '#/home');
      await shown(page);
      checkCard(await card(page), LINKS);
      assert(cmpReqs.length === before, 'Home sent the comparison again within the TTL: ' + (cmpReqs.length - before));
      await done(ctx);
    });
  }

  for (const theme of ['light', 'dark']) {
    const links = theme === 'light' ? LINKS : { observerGuideUrl: 'javascript:alert(1)', hardwareUrl: '/hardware/' };
    await step(`1440x900 ${theme}: the card and its recruiting links${theme === 'dark' ? ' (a javascript: link dropped)' : ''}; See them opens the No repeater list`, async () => {
      const { ctx, page, cmpReqs, dagiCfgReqs } = await cold({ width: 1440, height: 900 }, false, theme, { links });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await shown(page);
      assert(dagiCfgReqs.length === 0, 'Home fetched /api/config/dagi for the card');
      const c = await card(page);
      checkCard(c, links);
      assert(!c.links.some((l) => /javascript:/i.test(l.href)), 'a javascript: link');
      assert(cmpReqs.length === 1, 'comparison requests ' + cmpReqs.length);
      assert(await noSideways(page, 1440), 'sideways scroll');
      await shot(page, `m3-desktop-${theme}-card`);
      await page.click('.home-gap-repeaters a');
      await page.waitForFunction(() => /^#\/analytics\?tab=dagi-areas&layer=kommune&gap=repeater$/.test(location.hash));
      await page.waitForFunction(() => {
        const s = document.querySelector('.analytics-dagi-gap-select select');
        return s && s.value === 'repeater';
      });
      await done(ctx);
    });
  }

  const hiddenCases = [
    ['375x560 light, the real config (no gapLinks)', { width: 375, height: 560 }, true, 'light', {}],
    ['1440x900 dark, the real config (no gapLinks)', { width: 1440, height: 900 }, false, 'dark', {}],
    ['375x560 light, DAGI off (with gapLinks)', { width: 375, height: 560 }, true, 'light', { links: LINKS, dagiOff: true }],
    ['1440x900 dark, DAGI off (with gapLinks)', { width: 1440, height: 900 }, false, 'dark', { links: LINKS, dagiOff: true }],
  ];
  for (const [name, vp, touch, theme, o] of hiddenCases) {
    await step(`${name}: the card stays hidden and no comparison is requested`, async () => {
      const { ctx, page, cmpReqs, dagiCfgReqs, configDone } = await cold(vp, touch, theme, o);
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#homeGapCard', { state: 'attached' });
      await page.waitForFunction(() => document.querySelector('#homeStats .home-stat'));
      const t0 = Date.now();
      while (!configDone() && Date.now() - t0 < 10000) await page.waitForTimeout(50);
      assert(configDone(), 'the client config was never fetched');
      await page.waitForTimeout(500); // room for a request the card should not send
      const c = await card(page);
      assert(c && c.hidden && c.display === 'none', 'the card shows: ' + JSON.stringify(c));
      assert(cmpReqs.length === 0, 'comparison requests ' + cmpReqs.length);
      assert(dagiCfgReqs.length === 0, 'Home fetched /api/config/dagi: ' + dagiCfgReqs.length);
      await shot(page, `m3-hidden-${theme}-${vp.width}`);
      await done(ctx);
    });
  }

  await step('the real rows, unrouted: every empty kommune is an observer gap; the first 3 in Danish name order', async () => {
    const real = expected(realKommune.rows);
    const { ctx, page, cmpReqs, dagiCfgReqs } = await cold({ width: 1440, height: 900 }, false, 'light', { links: LINKS, real: true });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await shown(page);
    assert(dagiCfgReqs.length === 0, 'Home fetched /api/config/dagi for the card');
    const c = await card(page);
    assert(c.title === `We are missing observers in ${real.obs} kommuner`, c.title);
    assert(JSON.stringify(c.items) === JSON.stringify(real.top), c.items.join(' | ') + ' vs ' + real.top.join(' | '));
    assert(cmpReqs.length === 1, 'comparison requests ' + cmpReqs.length);
    await done(ctx);
  });

  await step('no page errors', async () => {
    assert(!errors.length, errors.slice(0, 5).join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
