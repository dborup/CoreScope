/**
 * E2E (phone polish D3): the rc18/rc19 smoke's phone tap targets under 44 px.
 *
 * At 375x560 with touch, light and dark, every visible element of the list
 * below owns a 44x44 square centred on it: a finger at its centre and at
 * ±21 px across and down (nine points) lands on the element itself or
 * inside it (elementFromPoint), so a hit area grown by a pseudo-element
 * counts and a neighbour on top of it does not. And no other control
 * within that reach loses its own centre to the grown element.
 *
 *   Every page   the header brand        .top-nav .nav-brand
 *   Home         "Show new user tips"    #toggleLevel
 *   Nodes        role tabs               .node-tab
 *                Export JSON             #nodesExportBtn
 *                Last heard select       #nodeLastHeard
 *   Node page    sort-help ⓘ buttons     #nodeFullBody .sort-help
 *                adverts' "Analyze →"    #node-packets .ch-analyze-link
 *   Map          map-controls toggle     #mapControlsToggle
 *   Analytics    RF range buttons        .rf-range-btn
 *                DAGI sort buttons       .analytics-dagi-sort
 *
 * Not on the list, on purpose: map attribution links (third-party credit
 * text) and links inside running text.
 *
 * A real tap 3 px outside the map toggle's 36 px box (its hit area grows,
 * its look does not) opens and closes the map controls.
 *
 * Desktop 1280x800 is unchanged: each element's box is measured, every
 * style rule that uses --tap-target-min is deleted through the CSSOM, and
 * the box is measured again; the two must match. The phone run prints the
 * same before/after for the record.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-phone-polish-d3-tap-targets-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const MIN = 44;
const REACH = 21; // half of MIN, less a pixel of rounding
const CORNER_PX = 3;
// How far from an element's box its neighbours are checked: farther than
// a grown hit area reaches (half of MIN past a box that may be 0 px tall).
const NEAR_PX = 48;
const TAPPABLE = 'a[href], button, select, input, [role="button"], th[data-sort-key]';
const PHONE = { width: 375, height: 560 };
const DESKTOP = { width: 1280, height: 800 };

const CASES = [
  { name: 'Home', hash: '#/home', sels: ['.top-nav .nav-brand', '#toggleLevel'] },
  { name: 'Nodes', hash: '#/nodes', sels: ['.node-tab', '#nodesExportBtn', '#nodeLastHeard'], ready: '#nodesTable tbody tr[data-key]' },
  // guardSels: not on the list, but must not take a neighbour's taps
  // ("View example packet →" sits 2 px under a line of hop links).
  { name: 'Node page', hash: '#/nodes/{pk}', sels: ['#nodeFullBody .sort-help', '#node-packets .ch-analyze-link'], guardSels: ['#fullPathsContent .ch-analyze-link'], ready: '#fullPathsContent .ch-analyze-link' },
  { name: 'Map', hash: '#/map', sels: ['#mapControlsToggle'], ready: '#mapControlsToggle' },
  { name: 'Analytics RF', hash: '#/analytics?tab=rf-health', sels: ['.rf-range-btn'], ready: '.rf-range-btn' },
  // Up to 600 px wide the DAGI table's header is clipped away and a sort
  // <select> stands in for its buttons; the buttons show from 601 px.
  { name: 'Analytics DAGI', hash: '#/analytics?tab=dagi-areas', sels: ['.analytics-dagi-sort-select select'], ready: '.analytics-dagi-sort', desktopSels: ['.analytics-dagi-sort'] },
  { name: 'Analytics DAGI 700', hash: '#/analytics?tab=dagi-areas', sels: ['.analytics-dagi-sort'], ready: '.analytics-dagi-sort', viewport: { width: 700, height: 560 }, phoneOnly: true },
];

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + err.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

let browser, nodeKey;

async function open(ctx, c, theme) {
  const page = await ctx.newPage();
  await page.addInitScript((t) => {
    try {
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-theme', t);
    } catch (_) {}
  }, theme);
  await page.goto(`${BASE}/${c.hash.replace('{pk}', nodeKey)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(c.ready || c.sels[0], { state: 'attached', timeout: 20000 });
  for (const s of c.sels) await page.waitForSelector(s, { state: 'visible', timeout: 20000 });
  await page.waitForTimeout(800); // late re-renders (theme-refresh) and tips
  // A gesture tip floating over the page is not what is measured.
  for (let i = 0; i < 6; i++) {
    const tip = await page.$('[data-gesture-hint-dismiss]:visible');
    if (!tip) break;
    await tip.click().catch(() => {});
    await page.waitForTimeout(200);
  }
  return page;
}

// Measures every visible element of `sels`: its box and the points of the
// centred MIN x MIN square that do not land on it.
function audit(page, sels) {
  return page.evaluate(async ({ sels, reach, corner, near: nearPx, TAPPABLE }) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const out = [];
    for (const sel of sels) {
      const els = [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
      for (const el of els.slice(0, 12)) {
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        await frame();
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const misses = [];
        // The corners come in by CORNER_PX: a rounded control (4-6 px
        // radius) does not take a touch on its corner pixel.
        const c = reach - corner;
        const points = [[0, 0], [-reach, 0], [reach, 0], [0, -reach], [0, reach], [-c, -c], [c, -c], [-c, c], [c, c]];
        for (const [dx, dy] of points) {
          const hit = document.elementFromPoint(cx + dx, cy + dy);
          if (!hit || !(hit === el || el.contains(hit))) {
            misses.push(`(${dx},${dy})→${hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (typeof hit.className === 'string' && hit.className ? '.' + hit.className.trim().split(/\s+/)[0] : '') : 'nothing'}`);
          }
        }
        // A grown hit area must not take a neighbour's taps: no point of
        // another control within reach (a grid over its box, 2 px in)
        // lands on this element instead.
        const near = nearPx;
        const neighbours = [...document.querySelectorAll(TAPPABLE)].filter((o) => {
          if (o === el || o.contains(el) || el.contains(o) || !o.getClientRects().length) return false;
          // A link inside a closed <details> still reports a box (Chromium
          // keeps one for the skipped content, at a spot that can lie on top of
          // a visible control) but is not rendered and takes no tap: not a neighbour (#2020).
          if (!o.checkVisibility()) return false;
          const q = o.getBoundingClientRect();
          return q.bottom > r.top - near && q.top < r.bottom + near && q.right > r.left - near && q.left < r.right + near
            && q.top >= 0 && q.bottom <= innerHeight;
        });
        for (const o of neighbours) {
          let stolen = false;
          for (const q of o.getClientRects()) {
            for (let i = 0; i <= 4 && !stolen; i++) {
              for (let j = 0; j <= 2 && !stolen; j++) {
                const x = q.left + 2 + (q.width - 4) * i / 4, y = q.top + 2 + (q.height - 4) * j / 2;
                const hit = document.elementFromPoint(x, y);
                stolen = !!(hit && el.contains(hit) && !o.contains(hit));
              }
            }
          }
          if (stolen) misses.push(`takes the taps of ${o.tagName.toLowerCase()} "${(o.textContent || '').trim().slice(0, 16)}"`);
        }
        out.push({
          sel, text: (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 18),
          w: Math.round(r.width), h: Math.round(r.height), misses,
        });
      }
    }
    return out;
  }, { sels, reach: REACH, corner: CORNER_PX, near: NEAR_PX, TAPPABLE });
}

// Deletes every style rule that uses --tap-target-min (the D3 rules).
function dropTapRules(page) {
  return page.evaluate(() => {
    let n = 0;
    const walk = (list, owner) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const rule = list[i];
        // A style rule has a cssRules list too (CSS nesting): only the
        // grouping rules (@media, @supports) are walked into.
        if (rule.selectorText === undefined && rule.cssRules) walk(rule.cssRules, rule);
        else if (rule.cssText.indexOf('--tap-target-min') >= 0) { owner.deleteRule(i); n++; }
      }
    };
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch (_) { continue; }
      walk(rules, sheet);
    }
    return n;
  });
}

const fmt = (m) => `${m.sel} "${m.text}" ${m.w}x${m.h}`;

async function phoneRun(theme) {
  const ctxs = new Map();
  const ctxFor = async (vp) => {
    const key = vp.width + 'x' + vp.height;
    if (!ctxs.has(key)) ctxs.set(key, await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true }));
    return ctxs.get(key);
  };
  const problems = [], rows = [];
  try {
    for (const c of CASES) {
      const page = await open(await ctxFor(c.viewport || PHONE), c, theme);
      const after = await audit(page, c.sels);
      assert(after.length >= c.sels.length, `${c.name}: found ${after.length} elements for ${c.sels.length} selectors`);
      after.filter((m) => m.misses.length).forEach((m) => problems.push(`${c.name}: ${fmt(m)} misses ${m.misses.join(' ')}`));
      if (c.guardSels) {
        const guard = await audit(page, c.guardSels);
        assert(guard.length, `${c.name}: nothing matched ${c.guardSels.join(', ')}`);
        guard.forEach((m) => m.misses.filter((x) => x.startsWith('takes'))
          .forEach((x) => problems.push(`${c.name}: ${fmt(m)} ${x}`)));
      }
      if (theme === 'light') {
        await dropTapRules(page);
        const before = await audit(page, c.sels);
        before.forEach((b, i) => rows.push(`${c.name.padEnd(15)} ${fmt(b).padEnd(52)} hit ${b.misses.length ? 'short' : '44+  '} → ${after[i].w}x${after[i].h} hit ${after[i].misses.length ? 'short' : '44+'}`));
      }
      await page.close();
    }
  } finally {
    for (const ctx of ctxs.values()) await ctx.close();
  }
  if (rows.length && process.env.D3_REPORT) console.log('    before → after (phone, light):\n    ' + rows.join('\n    '));
  assert(problems.length === 0, `${problems.length} tap targets short of ${MIN} px or taking a neighbour's taps:\n      ${problems.join('\n      ')}`);
}

async function mapToggleEdgeTap() {
  const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const page = await open(ctx, CASES.find((c) => c.name === 'Map'), 'light');
    const state = () => page.$eval('#mapControlsToggle', (e) => e.getAttribute('aria-expanded'));
    const box = await page.locator('#mapControlsToggle').boundingBox();
    const x = Math.round(box.x - 3), y = Math.round(box.y + box.height / 2);
    const s0 = await state();
    await page.touchscreen.tap(x, y);
    await page.waitForFunction((s) => document.getElementById('mapControlsToggle').getAttribute('aria-expanded') !== s, s0, { timeout: 4000 })
      .catch(() => { throw new Error(`a tap 3 px left of the ${Math.round(box.width)} px toggle did not toggle it (aria-expanded stayed ${s0})`); });
    await page.waitForTimeout(600); // a second tap this close would be a double tap
    await page.touchscreen.tap(x, y);
    await page.waitForFunction((s) => document.getElementById('mapControlsToggle').getAttribute('aria-expanded') === s, s0, { timeout: 4000 })
      .catch(() => { throw new Error('the second edge tap did not toggle it back'); });
  } finally {
    await ctx.close();
  }
}

async function desktopUnchanged(theme) {
  const ctx = await browser.newContext({ viewport: DESKTOP });
  const diffs = [];
  try {
    for (const c of CASES.filter((x) => !x.phoneOnly)) {
      const sels = c.desktopSels || c.sels;
      const page = await open(ctx, Object.assign({}, c, { sels }), theme);
      const now = await audit(page, sels);
      await dropTapRules(page);
      const without = await audit(page, sels);
      assert(now.length === without.length, `${c.name}: ${now.length} elements, ${without.length} without the tap rules`);
      now.forEach((m, i) => {
        if (m.w !== without[i].w || m.h !== without[i].h) diffs.push(`${c.name}: ${fmt(m)}, ${without[i].w}x${without[i].h} without the tap rules`);
      });
      await page.close();
    }
  } finally {
    await ctx.close();
  }
  assert(diffs.length === 0, `desktop sizes changed:\n      ${diffs.join('\n      ')}`);
}

(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Phone polish D3: 44 px tap targets, against ${BASE} ===`);
  const res = await fetch(`${BASE}/api/nodes?limit=20`);
  nodeKey = ((await res.json()).nodes || [])[0].public_key;

  await test('375x560 light: every listed target owns a 44x44 square', () => phoneRun('light'));
  await test('375x560 dark: every listed target owns a 44x44 square', () => phoneRun('dark'));
  await test('375x560: a real tap 3 px outside the 36 px map toggle toggles the controls', mapToggleEdgeTap);
  await test('1280x800 light: the same elements keep their desktop size', () => desktopUnchanged('light'));
  await test('1280x800 dark: the same elements keep their desktop size', () => desktopUnchanged('dark'));

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
