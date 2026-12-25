#!/usr/bin/env node
/* #1565 — Live on phones: the replay buttons can be hit with a finger, on
 * the one row the bar has (#1244; the owner keeps it one row).
 *
 * Against a running server (BASE_URL, default http://localhost:13581) on the
 * CI-prepared fixture, nothing stubbed. Touch areas are measured with
 * tests/e2e-hit-area.js (elementFromPoint walked out from the centre).
 *
 *   375x560 and 360x640 touch, cold start each, with no safe-area inset and
 *   with a 34 px inset at the bottom, in live mode and while a replay runs
 *   (started by a real tap on Rewind):
 *     P1 ⏪ ⏸ LIVE speed and the scope button are >= 44x44 to hit (43 is
 *        the same 44 px box measured from a centre between two pixels).
 *        The icon buttons still look 32x32 (their background and ring).
 *     P2 No area takes a tap meant for a neighbour or for the timeline:
 *        every neighbour's inner corners still land on it, and the
 *        timeline's middle and both inner ends land on the timeline.
 *     P3 Nothing is off the screen: every part of the bar (the clock
 *        included) is inside the viewport, the bar is one row, it is no
 *        taller than with a mouse, and the timeline keeps >= 40 px.
 *     P4 Real taps near the edge of each area do what the button does:
 *        Pause/Play, LIVE, the speed, Rewind, and the scope menu, whose
 *        items (1h, 6h, 12h, 24h: 1h and 6h moved in from the bar) are
 *        >= 44 px tall and set the scope the button then names. With the
 *        widest labels ("0.25x", "24h ▾") the areas stay 44 px and the
 *        clock stays on the screen.
 *   375x560 mouse: the bar is as before (32 px buttons, 1h and 6h on it,
 *     "More ▾"), so a narrow desktop window does not change.
 *   1280x800 mouse: every bar control keeps its size and place.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1565-live-vcr-touch-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { settleLive } = require('./tests/e2e-live-settle');
const { hitArea, stolenTaps, fmtHit } = require('./tests/e2e-hit-area');
const { DOUBLE_TAP_MS } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const INSETS = [0, 34];
const CONTROLS = ['#vcrRewindBtn', '#vcrPauseBtn', '#vcrLiveBtn', '#vcrSpeedBtn', '[data-vcr-scope-more]'];
const ICONS = ['#vcrRewindBtn', '#vcrPauseBtn', '#vcrSpeedBtn'];
// The mouse layouts on master (v0.2.14 base), measured on the fixture.
const MOUSE_375 = { bar: 53.27, btn: 32, scopes: ['1h', '6h'], more: 'More ▾' };
const DESKTOP = {
  bar: 79,
  boxes: { vcrRewindBtn: [12, 47, 30], vcrPauseBtn: [63, 37, 31], vcrLiveBtn: [104, 59.08, 28], vcrSpeedBtn: [167.08, 44.8, 30] },
  scopes: [[283.95, 36.02], [321.97, 35.36], [359.33, 42.03], [403.36, 42.03]],
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 0.6 : tol);

async function openLive(browser, viewport, touch, inset) {
  const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
  if (inset) {
    // env(safe-area-inset-bottom) as on a phone with a home indicator.
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset } });
  }
  await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 20000 });
  await settleLive(page, '#vcrBar');
  return { ctx, page, errors };
}

// A finger tap at (x, y), spaced from the previous one so that Chromium
// does not make the two a double tap (tests/e2e-tap.js).
async function fingerTap(page, x, y) {
  await page.waitForTimeout(DOUBLE_TAP_MS);
  await page.touchscreen.tap(x, y);
}
const vcr = (page) => page.evaluate(() => { const V = window._liveVCR(); return { mode: V.mode, speed: V.speed }; });
const box = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; });

// tapNearEdge taps 3 px inside the area's edge on `side` (left, right, top
// or bottom), in line with its centre: a finger that is off by most of
// the area still presses the button.
async function tapNearEdge(page, sel, side) {
  const a = await hitArea(page, sel);
  assert(a && a.hit, sel + ': ' + fmtHit(a));
  const cx = (a.hit.left + a.hit.right) / 2, cy = (a.hit.top + a.hit.bottom) / 2;
  const p = { left: [a.hit.left + 3, cy], right: [a.hit.right - 3, cy], top: [cx, a.hit.top + 3], bottom: [cx, a.hit.bottom - 3] }[side];
  await fingerTap(page, p[0], p[1]);
}

async function geometry(page) {
  return page.evaluate(() => {
    const bar = document.getElementById('vcrBar');
    const kids = Array.from(bar.children).filter((el) => {
      const k = getComputedStyle(el);
      if (k.display === 'none' || k.visibility === 'hidden' || el.classList.contains('hidden')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).map((el) => { const r = el.getBoundingClientRect(); return { cls: el.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
    const parts = Array.from(bar.querySelectorAll('button, canvas')).filter((e) => e.getClientRects().length)
      .map((e) => { const r = e.getBoundingClientRect(); return { id: e.id || e.className, left: r.left, right: r.right }; });
    const tl = document.getElementById('vcrTimeline').getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    const pb = parseFloat(getComputedStyle(bar).paddingBottom);
    return { kids, parts, tlW: tl.width, barH: b.height, barPb: pb, vw: innerWidth };
  });
}

async function checkPhone(page, tag) {
  await step('P1 ⏪ ⏸ LIVE speed and scope are >= 44x44 to hit; icons still look 32x32' + tag, async () => {
    const bad = [];
    for (const sel of CONTROLS) {
      const a = await hitArea(page, sel);
      if (!a || !a.hit || a.hit.w < 43 || a.hit.h < 43) bad.push(sel + ' ' + fmtHit(a));
    }
    assert(!bad.length, 'under 44 px: ' + bad.join('; '));
    const looks = await page.evaluate((ICONS) => ICONS.map((s) => { const e = document.querySelector(s); return [s, e.clientWidth, e.clientHeight, getComputedStyle(e).backgroundClip]; }), ICONS);
    for (const [s, w, h, clip] of looks) assert(w === 32 && h === 32 && clip === 'padding-box', s + ' looks ' + w + 'x' + h + ' (' + clip + ')');
    const live = await page.$eval('#vcrLiveBtn', (e) => [e.clientWidth, e.clientHeight]);
    assert(live[0] >= 37 && live[1] === 32, 'LIVE looks ' + live.join('x') + ' (38x32 with a mouse)');
    // The rest of Live's .vcr-btn (TV mode, Follow next, the × of the
    // filters) are not the bar's and keep their own border.
    const others = await page.evaluate(() => Array.from(document.querySelectorAll('.vcr-btn')).filter((e) => !e.closest('#vcrBar'))
      .map((e) => { const c = getComputedStyle(e); return [e.id || e.className, c.borderTopWidth, c.backgroundClip]; }));
    assert(others.length >= 3, 'other .vcr-btn on Live: ' + JSON.stringify(others));
    const changed = others.filter(([, bw, clip]) => bw === '6px' || clip === 'padding-box');
    assert(!changed.length, 'changed outside the bar: ' + JSON.stringify(changed));
  });
  await step('P2 no area takes a tap meant for a neighbour or the timeline' + tag, async () => {
    for (const sel of CONTROLS) {
      const bad = await stolenTaps(page, sel, { extra: '#vcrTimeline', within: '#vcrBar' });
      assert(!bad.length, sel + ' takes taps meant for: ' + bad.join('; '));
    }
    const tl = await page.evaluate(() => {
      const t = document.getElementById('vcrTimeline'); const r = t.getBoundingClientRect(); const cy = r.top + r.height / 2;
      return [r.left + 2.5, r.left + r.width / 2, r.right - 2.5].map((x) => { const h = document.elementFromPoint(x, cy); return h === t ? null : Math.round(x) + ':' + (h && (h.id || h.className)); }).filter(Boolean);
    });
    assert(!tl.length, 'the timeline does not get these points: ' + tl.join(', '));
  });
  await step('P3 nothing is off the screen, one row, no taller than with a mouse, timeline >= 40 px' + tag, async () => {
    const g = await geometry(page);
    const out = g.kids.concat(g.parts).filter((k) => k.left < -0.5 || k.right > g.vw + 0.5);
    assert(!out.length, 'off the screen: ' + JSON.stringify(out));
    const tops = g.kids.map((k) => (k.top + k.bottom) / 2);
    assert(Math.max(...tops) - Math.min(...tops) < 4, 'not one row: ' + JSON.stringify(g.kids));
    assert(g.barH - g.barPb <= MOUSE_375.bar - 4 + 0.6, 'the bar grew: ' + g.barH + ' (padding-bottom ' + g.barPb + ')');
    assert(g.tlW >= 40, 'timeline ' + g.tlW + ' px');
  });
}

// The taps of P4. In live mode: Pause, LIVE, speed, scope 6h, Rewind. In
// a replay: Pause, Play, speed, scope 12h, LIVE.
async function tapPhone(page, tag, replaying, vw) {
  await step('P4 real taps near the edge of each area work' + tag, async () => {
    await tapNearEdge(page, '#vcrPauseBtn', 'left');
    await page.waitForFunction(() => window._liveVCR().mode === 'PAUSED', null, { timeout: 5000 });
    if (replaying) {
      await tapNearEdge(page, '#vcrPauseBtn', 'bottom');
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 5000 });
    } else {
      await tapNearEdge(page, '#vcrLiveBtn', 'top');
      await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 5000 });
    }
    const before = (await vcr(page)).speed;
    await tapNearEdge(page, '#vcrSpeedBtn', 'right');
    await page.waitForFunction((s) => window._liveVCR().speed !== s, before, { timeout: 5000 });

    // The scope menu: 1h, 6h, 12h and 24h, each 44 px tall to hit.
    await tapNearEdge(page, '[data-vcr-scope-more]', 'bottom');
    await page.waitForSelector('#vcrScopeMoreMenu:not([hidden])', { timeout: 5000 });
    const items = await page.evaluate(() => Array.from(document.querySelectorAll('#vcrScopeMoreMenu .vcr-scope-more-item')).filter((e) => e.getClientRects().length)
      .map((e) => { const r = e.getBoundingClientRect(); return { t: e.textContent.trim(), h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right }; }));
    assert(items.map((i) => i.t).join() === '1h,6h,12h,24h', 'menu items: ' + JSON.stringify(items));
    for (const i of items) assert(i.h >= 44 && i.top >= 0 && i.left >= 0 && i.right <= vw, 'menu item ' + JSON.stringify(i));
    const want = replaying ? '12h' : '6h';
    const it = items.find((i) => i.t === want);
    await fingerTap(page, it.left + 6, it.bottom - 4); // near a corner of the item
    await page.waitForSelector('#vcrScopeMoreMenu[hidden]', { state: 'attached', timeout: 5000 });
    const s = await page.evaluate(() => ({
      label: document.querySelector('[data-vcr-scope-more]').textContent.trim(),
      checked: (document.querySelector('.vcr-scope-btn[aria-checked="true"]') || {}).textContent,
      rewind: document.getElementById('vcrRewindBtn').title,
      aria: document.querySelector('[data-vcr-scope-more]').getAttribute('aria-label'),
    }));
    assert(s.label === want + ' ▾' && s.checked === want, 'after ' + want + ': ' + JSON.stringify(s));
    assert(s.aria === 'Timeline scope ' + want + ', more scopes', 'aria-label ' + s.aria);
    assert(s.rewind === 'Replay the last ' + want.replace('h', ' h') + ' from its start', 'Rewind: ' + s.rewind);

    // The widest labels the bar can show still leave every area and the
    // clock on the screen.
    await page.evaluate(() => { while (window._liveVCR().speed !== 0.25) window._liveVcrSpeedCycle(); document.querySelector('.vcr-scope-more-item[data-scope="86400000"]').click(); });
    const g = await geometry(page);
    const out = g.kids.concat(g.parts).filter((k) => k.left < -0.5 || k.right > g.vw + 0.5);
    assert(!out.length && g.tlW >= 40, 'with "0.25x" and "24h ▾": off the screen ' + JSON.stringify(out) + ', timeline ' + g.tlW);
    for (const sel of CONTROLS) { const a = await hitArea(page, sel); assert(a.hit && a.hit.w >= 43 && a.hit.w <= 45, sel + ' with the widest labels ' + fmtHit(a)); }

    if (replaying) {
      await tapNearEdge(page, '#vcrLiveBtn', 'right');
      await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 5000 });
    } else {
      await tapNearEdge(page, '#vcrRewindBtn', 'left');
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
    }
  });
}
async function phone(browser, vp, inset, replaying) {
  const tag = ' (' + vp.width + 'x' + vp.height + ', inset ' + inset + ', ' + (replaying ? 'replay' : 'live') + ')';
  const { ctx, page, errors } = await openLive(browser, vp, true, inset);
  try {
    // On a cold start the scope button names the scope, which is in the menu.
    await step('scope button names the scope on a cold start' + tag, async () => {
      const label = await page.$eval('[data-vcr-scope-more]', (e) => e.textContent.trim());
      assert(label === '1h ▾', 'scope button reads "' + label + '"');
      const aria = await page.$eval('[data-vcr-scope-more]', (e) => e.getAttribute('aria-label'));
      assert(aria === 'Timeline scope 1h, more scopes', 'aria-label ' + aria);
      const onBar = await page.evaluate(() => Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope]')).filter((e) => e.getClientRects().length).map((e) => e.textContent));
      assert(!onBar.length, 'scope buttons still on the bar: ' + onBar.join());
    });
    if (replaying) {
      const r = await box(page, '#vcrRewindBtn');
      await fingerTap(page, r.cx, r.cy);
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      await settleLive(page, '#vcrBar');
    }
    await checkPhone(page, tag);
    await tapPhone(page, tag, replaying, vp.width);
    await step('no page errors' + tag, async () => assert(!errors.length, errors.join('\n')));
  } finally { await ctx.close(); }
}

async function mouse375(browser) {
  const { ctx, page, errors } = await openLive(browser, { width: 375, height: 560 }, false, 0);
  try {
    await step('375x560 mouse: the bar is as before (32 px buttons, 1h and 6h on it, "More ▾")', async () => {
      const r = await page.evaluate(() => ({
        btns: Array.from(document.querySelectorAll('.vcr-controls .vcr-btn')).map((e) => { const b = e.getBoundingClientRect(); return [e.id, b.height, b.width]; }),
        scopes: Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope]')).filter((e) => e.getClientRects().length).map((e) => e.textContent),
        more: document.querySelector('[data-vcr-scope-more]').textContent.trim(),
        aria: document.querySelector('[data-vcr-scope-more]').getAttribute('aria-label'),
        bar: document.getElementById('vcrBar').getBoundingClientRect().height,
        pad: getComputedStyle(document.getElementById('vcrBar')).padding,
      }));
      for (const [id, h, w] of r.btns) assert(h === MOUSE_375.btn && (id === 'vcrLiveBtn' || w === MOUSE_375.btn), id + ' ' + w + 'x' + h);
      assert(r.scopes.join() === MOUSE_375.scopes.join(), 'scopes on the bar: ' + r.scopes.join());
      assert(r.more === MOUSE_375.more && r.aria === 'More timeline scopes', 'More reads ' + r.more + ' (' + r.aria + ')');
      assert(near(r.bar, MOUSE_375.bar), 'bar ' + r.bar);
      assert(r.pad === '4px', 'bar padding ' + r.pad);
      for (const sel of CONTROLS) { const a = await hitArea(page, sel); assert(a.hit && a.hit.h <= 33, sel + ' grew with a mouse: ' + fmtHit(a)); }
      assert(!errors.length, errors.join('\n'));
    });
  } finally { await ctx.close(); }
}

async function desktop(browser) {
  const { ctx, page, errors } = await openLive(browser, { width: 1280, height: 800 }, false, 0);
  try {
    await step('1280x800 mouse: every bar control keeps its size and place', async () => {
      const r = await page.evaluate(() => ({
        btns: Array.from(document.querySelectorAll('.vcr-controls .vcr-btn')).map((e) => { const b = e.getBoundingClientRect(); return [e.id, b.left, b.width, b.height]; }),
        scopes: Array.from(document.querySelectorAll('.vcr-scope-btn')).filter((e) => e.getClientRects().length).map((e) => { const b = e.getBoundingClientRect(); return [e.textContent.trim(), b.left, b.width, b.height]; }),
        bar: document.getElementById('vcrBar').getBoundingClientRect().height,
      }));
      for (const [id, l, w, h] of r.btns) {
        const want = DESKTOP.boxes[id];
        assert(near(l, want[0]) && near(w, want[1]) && near(h, want[2]), id + ' ' + [l, w, h] + ' want ' + want);
      }
      assert(r.scopes.length === 4, 'desktop scopes: ' + JSON.stringify(r.scopes));
      r.scopes.forEach(([t, l, w, h], i) => assert(near(l, DESKTOP.scopes[i][0]) && near(w, DESKTOP.scopes[i][1]) && h === 24, t + ' ' + [l, w, h]));
      assert(near(r.bar, DESKTOP.bar), 'bar ' + r.bar);
      assert(!errors.length, errors.join('\n'));
    });
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1565 Live VCR touch areas on phones against ' + BASE + ' ===');
  for (const vp of PHONES) for (const inset of INSETS) for (const replaying of [false, true]) await phone(browser, vp, inset, replaying);
  await mouse375(browser);
  await desktop(browser);
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
