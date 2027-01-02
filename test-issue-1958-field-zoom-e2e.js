#!/usr/bin/env node
/**
 * #1958 — text fields under 16 px make iOS Safari zoom the page in (and it
 * stays zoomed). Chromium cannot show that zoom, so this suite measures what
 * iOS reacts to: the computed font size of every visible text, number and
 * search field and select.
 *
 *   1. Prefix Tool at 375x560 and 360x640, light and dark, cold start and a
 *      real tap on the tab: every visible field is >= 16 px, a real tap into
 *      each keeps the page without sideways scroll, and the Place card's
 *      fields stay inside the screen.
 *   2. Every other page at 375x560 touch: no visible field under 16 px, no
 *      sideways scroll, no field outside the screen.
 *   3. Panels the reader opens (Live options, each customizer tab, the Packets
 *      filter at 768x1024, one observer page, one node page): no visible field
 *      under 16 px, however a rule or an inline style sizes it.
 *   4. The viewport tag does not lock the zoom.
 *   5. A computer (1280x800, mouse): the look is unchanged - the sizes are
 *      the ones the page had before (a fixed list).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1958-field-zoom-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Every visible text-like field and select, with its computed size.
function readFields() {
  const skip = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'hidden', 'image'];
  const out = [];
  document.querySelectorAll('input,select,textarea').forEach(e => {
    const t = (e.type || '').toLowerCase();
    if (skip.includes(t)) return;
    const cs = getComputedStyle(e), r = e.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || (r.width === 0 && r.height === 0)) return;
    out.push({
      name: (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '') + ' <' + e.tagName.toLowerCase() + (t ? ' ' + t : '') + '>',
      size: parseFloat(cs.fontSize), left: r.left, right: r.right,
    });
  });
  return { fields: out, sw: document.documentElement.scrollWidth, iw: window.innerWidth };
}
function small(m) { return m.fields.filter(f => f.size < 16).map(f => f.name + ' ' + f.size + 'px'); }

// #2017: a step waits for the page to be drawn AND for at least the fixed time
// it used to wait (floorMs, counted from the call). Drawn = no image/fetch/xhr
// request pending or just finished, and the visible fields (name, size,
// position) and the page width unchanged for quietMs. A quiet window cannot
// prove that nothing is drawn later (a timer, a late module, a WebSocket
// frame: PR#2039 review F1, a field drawn 1.2 s after load), so the old
// duration stays as the floor everywhere; the wait only gets longer on a slow
// machine, never shorter than before.
const traffic = new WeakMap();
function trackPending(page) {
  const st = { pending: new Set(), last: Date.now() };
  const done = r => { if (st.pending.delete(r)) st.last = Date.now(); };
  page.on('request', r => { if (['fetch', 'xhr', 'image', 'script', 'stylesheet'].includes(r.resourceType())) { st.pending.add(r); st.last = Date.now(); } });
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  traffic.set(page, st);
}
let settleId = 0;
async function settle(page, floorMs, quietMs = 500, timeout = 20000) {
  if (!(floorMs > 0)) throw new Error('settle needs the old fixed wait as floorMs');
  const st = traffic.get(page);
  const id = ++settleId, start = Date.now();
  for (;;) {
    const left = timeout - (Date.now() - start);
    if (left <= 0) throw new Error('page not settled after ' + timeout + ' ms (' + (st ? st.pending.size : '?') + ' requests pending)');
    const h = await page.waitForFunction(({ id, quietMs, fn }) => {
      const m = (0, eval)('(' + fn + ')')();
      const sig = JSON.stringify([m.fields.map(f => [f.name, f.size, Math.round(f.left), Math.round(f.right)]), m.sw, m.iw]);
      let s = window.__e2e1958;
      if (!s || s.id !== id) s = window.__e2e1958 = { id, sig, since: performance.now() };
      if (s.sig !== sig) { s.sig = sig; s.since = performance.now(); }
      return document.readyState === 'complete' && performance.now() - s.since >= quietMs;
    }, { id, quietMs, fn: readFields.toString() }, { polling: 50, timeout: left });
    await h.dispose();
    if (!st || (!st.pending.size && Date.now() - st.last >= quietMs)) break;
    await page.waitForTimeout(50);
  }
  const rest = start + floorMs - Date.now();
  if (rest > 0) await page.waitForTimeout(rest);
}

async function newCtx(browser, w, h, phone, dark) {
  const ctx = await browser.newContext(phone
    ? { viewport: { width: w, height: h }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
    : { viewport: { width: w, height: h } });
  ctx.on('page', trackPending);
  await ctx.addInitScript(t => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, dark ? 'dark' : 'light');
  return ctx;
}

const OTHER_PAGES = [
  'home', 'packets', 'map', 'live', 'channels', 'nodes', 'observers', 'perf', 'regions', 'tools', 'audio-lab',
  'analytics?tab=overview', 'analytics?tab=collisions', 'analytics?tab=rf', 'analytics?tab=topology',
  'analytics?tab=channels', 'analytics?tab=hash-sizes', 'analytics?tab=neighbor-graph',
  'analytics?tab=distance', 'analytics?tab=nodes', 'analytics?tab=roles', 'analytics?tab=prefix-tool',
  'compare', 'path-inspector', 'reach-rank', 'traces', 'wire', 'ping-scores', 'rx-coverage', 'privacy', 'account',
  'node-owners-tool', 'antenna-claims-tool', 'badges-tool', 'gps-sanity-tool', 'network-digest-tool', 'new-nodes-tool',
  'node-changes-tool', 'observer-neighbors-tool', 'position-gaps-tool',
];

// What a computer showed before this change (computed px), keyed by selector.
const DESKTOP = {
  'analytics?tab=prefix-tool': { '#analyticsTimeWindow': 13, '#ptPrefixInput': 15.56, '#ptPlaceInput': 15.56, '#ptReachInput': 15.56 },
  'nodes': { '#nodeSearch': 13, '#nodeLastHeard': 13 },
  'reach-rank': { '#rrSearch': 14 },
  'perf': { '#wsHistoryRange': 13 },
  'audio-lab': { '#alabVoice': 12 },
  'analytics?tab=neighbor-graph': { '#ngConfidence': 12 },
};

async function prefixTool(browser, w, h, dark) {
  const tag = w + 'x' + h + (dark ? ' dark' : ' light');
  const ctx = await newCtx(browser, w, h, true, dark);
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
  const tab = page.locator('.tab-btn[data-tab="prefix-tool"]');
  await tab.waitFor({ timeout: 20000 });
  await tab.scrollIntoViewIfNeeded();
  await tab.tap();
  await page.waitForSelector('#ptPlaceInput', { timeout: 20000 });
  await settle(page, 1500); // the boot theme refresh redraws the tab once (#2017)
  await step(tag + ': Prefix Tool fields are at least 16 px, none outside the screen', async () => {
    const m = await page.evaluate(readFields);
    for (const id of ['#ptPlaceInput', '#ptReachInput', '#ptPrefixInput', '#analyticsTimeWindow']) {
      assert(m.fields.some(f => f.name.startsWith(id)), id + ' not found');
    }
    assert(small(m).length === 0, 'under 16 px: ' + small(m).join(', '));
    const out = m.fields.filter(f => f.left < -0.5 || f.right > m.iw + 0.5);
    assert(out.length === 0, 'outside the screen: ' + out.map(f => f.name).join(', '));
    assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
  });
  // At 360 px the pair already wrapped before this change (card 334 px: 200 + 12 + 98 > 334 less padding).
  if (w === 375) await step(tag + ': Node and Reach stay on one row (the 16 px floor does not wrap them)', async () => {
    const m = await page.evaluate(() => {
      const a = document.getElementById('ptPlaceInput').getBoundingClientRect(), b = document.getElementById('ptReachInput').getBoundingClientRect();
      return { dy: Math.abs(a.top - b.top), right: b.right, iw: innerWidth };
    });
    assert(m.dy < 2 && m.right <= m.iw, JSON.stringify(m));
  });
  await step(tag + ': a real tap into each field keeps the page without sideways scroll', async () => {
    for (const id of ['#ptPlaceInput', '#ptReachInput', '#ptPrefixInput']) {
      await page.tap(id); // Playwright scrolls it into view first
      const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth,
        scale: window.visualViewport ? window.visualViewport.scale : 1, focus: document.activeElement && document.activeElement.id }));
      assert(m.focus === id.slice(1), 'focus on ' + m.focus);
      assert(m.sw <= m.iw && m.scale === 1, id + ': ' + JSON.stringify(m));
    }
  });
  await ctx.close();
}

async function otherPages(browser, w, h) {
  const ctx = await newCtx(browser, w, h, true, false);
  for (const r of OTHER_PAGES) {
    const page = await ctx.newPage();
    await step(w + 'x' + h + ' touch #/' + r + ': fields >= 16 px, no sideways scroll', async () => {
      await page.goto(BASE + '/#/' + r, { waitUntil: 'domcontentloaded' });
      await settle(page, 2000);
      const m = await page.evaluate(readFields);
      assert(small(m).length === 0, 'under 16 px: ' + small(m).join(', '));
      const out = m.fields.filter(f => f.left < -0.5 || f.right > m.iw + 0.5);
      assert(out.length === 0, 'outside the screen: ' + out.map(f => f.name).join(', '));
      assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
    });
    await page.close();
  }
  await ctx.close();
}

// Panels a page hides until the reader opens them (the first sweep only sees the
// initial state, which is how the Live options, the customizer, the observer
// page and the tablet filter were missed). Each opener runs in a fresh page.
async function openedPanels(browser) {
  const ids = await (async () => {
    const ctx = await browser.newContext();
    const pg = await ctx.newPage();
    const get = async u => { try { return await (await pg.request.get(BASE + u)).json(); } catch (_) { return null; } };
    const obs = await get('/api/observers'), nodes = await get('/api/nodes?limit=1');
    await ctx.close();
    const o = obs && (obs.observers || obs)[0], n = nodes && nodes.nodes && nodes.nodes[0];
    return { obs: o && (o.id || o.observer_id), node: n && n.public_key };
  })();
  const checks = (page, mayBeEmpty) => async () => {
    const m = await page.evaluate(readFields);
    assert(mayBeEmpty || m.fields.length > 0, 'no visible field found (the panel did not open?)');
    assert(small(m).length === 0, 'under 16 px: ' + small(m).join(', '));
    const out = m.fields.filter(f => f.left < -0.5 || f.right > m.iw + 0.5);
    assert(out.length === 0, 'outside the screen: ' + out.map(f => f.name).join(', '));
    assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
  };
  for (const [w, h] of [[375, 560], [768, 1024]]) {
    const ctx = await newCtx(browser, w, h, true, false);
    const tag = w + 'x' + h + ' touch: ';
    let page = await ctx.newPage();
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveControlsToggle', { timeout: 20000 });
    await settle(page, 1500);
    await page.tap('#liveControlsToggle');
    await page.waitForSelector('#liveHeardSelect', { state: 'visible', timeout: 15000 });
    await settle(page, 400, 300);
    await step(tag + 'Live options panel opened: fields >= 16 px', async () => {
      for (const id of ['#liveHeardSelect', '#liveNodeFilterInput', '#liveMineInput']) {
        assert(await page.locator(id).isVisible(), id + ' is not visible');
      }
      await checks(page)();
    });
    await page.close();

    page = await ctx.newPage();
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#customizeToggle', { state: 'attached', timeout: 20000 });
    await settle(page, 1500);
    await page.evaluate(() => document.getElementById('customizeToggle').click());
    await page.waitForSelector('.cust-tab[data-tab]', { timeout: 10000 });
    const tabs = await page.$$eval('.cust-tab[data-tab]', els => els.map(e => e.dataset.tab));
    await step(tag + 'customizer has tabs to sweep (' + tabs.length + ')', async () => assert(tabs.length >= 4, 'tabs: ' + tabs));
    for (const t of tabs) {
      await step(tag + 'customizer tab "' + t + '": fields >= 16 px', async () => {
        await page.evaluate(id => document.querySelector('.cust-tab[data-tab="' + id + '"]').click(), t);
        await page.waitForSelector('.cust-tab.active[data-tab="' + t + '"]', { timeout: 15000 });
        await settle(page, 500, 300);
        await checks(page)();
      });
    }
    await page.close();

    if (w === 768) {
      page = await ctx.newPage();
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#packetFilterInput', { timeout: 20000 });
      await settle(page, 1500);
      await step(tag + 'Packets filter bar: #packetFilterInput visible and >= 16 px', async () => {
        assert(await page.locator('#packetFilterInput').isVisible(), '#packetFilterInput not visible');
        await checks(page)();
      });
      const tg = page.locator('#filterToggleBtn');
      if (await tg.isVisible()) {
        await tg.tap(); await settle(page, 400, 300);
        await step(tag + 'Packets filters toggled open: fields >= 16 px', checks(page));
      }
      await page.close();
    }

    for (const [label, route] of [['observer page', ids.obs && '#/observers/' + encodeURIComponent(ids.obs)], ['node page', ids.node && '#/nodes/' + ids.node]]) {
      await step(tag + label + ': fields >= 16 px', async () => {
        assert(route, 'no ' + label + ' id from the API');
        const p = await ctx.newPage();
        await p.goto(BASE + '/' + route, { waitUntil: 'domcontentloaded' });
        await settle(p, 3000);
        await checks(p, label === 'node page')(); // a node page may show no field at all
        await p.close();
      });
    }
    await ctx.close();
  }
}

async function viewportTag(browser) {
  const ctx = await newCtx(browser, 375, 560, true, false);
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await step('the viewport tag does not lock the zoom', async () => {
    const c = await page.evaluate(() => document.querySelector('meta[name="viewport"]').content);
    assert(!/maximum-scale|user-scalable/i.test(c), c);
  });
  await ctx.close();
}

async function desktop(browser) {
  const ctx = await newCtx(browser, 1280, 800, false, false);
  for (const r of Object.keys(DESKTOP)) {
    const page = await ctx.newPage();
    await step('1280x800 mouse #/' + r + ': field sizes unchanged', async () => {
      await page.goto(BASE + '/#/' + r, { waitUntil: 'domcontentloaded' });
      await settle(page, 2000);
      const m = await page.evaluate(readFields);
      for (const [id, px] of Object.entries(DESKTOP[r])) {
        const f = m.fields.find(x => x.name.startsWith(id));
        assert(f, id + ' not found');
        assert(Math.abs(f.size - px) < 0.05, id + ' is ' + f.size + 'px, was ' + px + 'px');
      }
    });
    await page.close();
  }
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const [w, h] of [[375, 560], [360, 640]]) for (const dark of [false, true]) await prefixTool(browser, w, h, dark);
  await otherPages(browser, 375, 560);
  await openedPanels(browser);
  await viewportTag(browser);
  await desktop(browser);
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
