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
 *        the same 44 px box measured from a centre between two pixels),
 *        and the whole square reacts: its corners and every pixel of it
 *        land on the button (a round area fails). Each button looks as
 *        with a mouse at the same size, measured in the same run (size,
 *        border, radius, background clip), so no font metrics are pinned.
 *     P2 No area takes a tap meant for a neighbour or for the timeline:
 *        every neighbour's inner corners still land on it, and the
 *        timeline's middle and both inner ends land on the timeline.
 *     P3 Nothing is off the screen: every part of the bar (the clock
 *        included) is inside the viewport, the bar is one row, it is no
 *        taller than with a mouse (same size, same run), and the timeline
 *        keeps >= 40 px.
 *     P4 Real taps near the edge of each area do what the button does:
 *        Pause/Play, LIVE, the speed, Rewind, and the scope menu, whose
 *        items (1h, 6h, 12h, 24h: 1h and 6h moved in from the bar) are
 *        >= 44 px tall and set the scope the button then names. With the
 *        widest labels ("0.25x", "24h ▾") the areas stay 44 px and the
 *        clock stays on the screen.
 *   Scope state: after Nodes and back, the bar and the scope button show
 *     the scope Live really uses (touch 375x560 and mouse 1280x800); the
 *     button follows a change of the primary pointer; the menu closes on
 *     Escape, gives the focus back to its button after Escape and after a
 *     pick, and marks the current scope (menuitemradio, aria-checked, and a
 *     visible mark).
 *   375x560 mouse: the bar is as before (32 px buttons, 1h and 6h on it,
 *     "More ▾", no touch pad); 12h from the menu, then 1h on the bar shows
 *     "More ▾" again.
 *   1280x800 mouse: none of the touch rules apply (1 px borders, no margin,
 *     no pad, every scope on the bar, no touch menu item). What the PR
 *     promises, not pixel positions: those depend on the machine's fonts.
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
const SCOPE_MORE = '[data-vcr-scope-more]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 0.6 : tol);
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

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

// How each bar control looks: its own box and border, not its touch pad.
// The scope button's width is left out: its label differs ("More ▾" with
// a mouse, "1h ▾" on touch).
async function looks(page) {
  return page.evaluate((CONTROLS) => CONTROLS.map((s) => {
    const e = document.querySelector(s); const r = e.getBoundingClientRect(); const c = getComputedStyle(e);
    return { s, w: s === '[data-vcr-scope-more]' ? null : r.width, h: r.height, border: c.borderTopWidth + ' ' + c.borderLeftWidth, radius: c.borderTopLeftRadius, clip: c.backgroundClip };
  }), CONTROLS);
}

// The touch rules of #1565 on each bar control: margin, pad (::after) and
// border. With a mouse: 0px, none, 1px.
async function touchRules(page) {
  return page.evaluate((CONTROLS) => CONTROLS.filter((s) => document.querySelector(s).getClientRects().length).map((s) => {
    const e = document.querySelector(s); const c = getComputedStyle(e); const a = getComputedStyle(e, '::after');
    return { s, margin: c.marginTop + ' ' + c.marginLeft, pad: a.content, padBg: a.backgroundColor, border: c.borderTopWidth, clip: c.backgroundClip, minH: c.minHeight };
  }), CONTROLS);
}

// The mouse layout at the same size, measured in this run, once per size.
const mouseCache = new Map();
async function mouseLayout(browser, vp) {
  const key = vp.width + 'x' + vp.height;
  if (!mouseCache.has(key)) {
    const { ctx, page } = await openLive(browser, vp, false, 0);
    try {
      const g = await geometry(page);
      mouseCache.set(key, { looks: await looks(page), bar: g.barH - g.barPb });
    } finally { await ctx.close(); }
  }
  return mouseCache.get(key);
}

async function checkPhone(page, tag, mouse) {
  await step('P1 ⏪ ⏸ LIVE speed and scope are >= 44x44 to hit, corners too; they look as with a mouse' + tag, async () => {
    const bad = [];
    for (const sel of CONTROLS) {
      const a = await hitArea(page, sel, { coverage: true });
      if (!a || !a.hit || a.hit.w < 43 || a.hit.h < 43) bad.push(sel + ' under 44 px ' + fmtHit(a));
      else if (a.corners.length || a.coverage < 1) bad.push(sel + ' not all of the square reacts ' + fmtHit(a));
    }
    assert(!bad.length, bad.join('; '));
    // The look: as with a mouse at this size (same machine, same fonts).
    const mine = await looks(page);
    const diff = mine.filter((m, i) => {
      const w = mouse.looks[i];
      return !(m.w === null || near(m.w, w.w)) || !near(m.h, w.h) || m.border !== w.border || m.radius !== w.radius || m.clip !== w.clip;
    });
    assert(!diff.length, 'looks unlike the mouse layout: ' + JSON.stringify(diff) + ' mouse ' + JSON.stringify(mouse.looks));
    // The pad is invisible.
    const pads = (await touchRules(page)).filter((r) => r.padBg !== TRANSPARENT);
    assert(!pads.length, 'a visible pad: ' + JSON.stringify(pads));
    // The rest of Live's .vcr-btn (TV mode, Follow next, the × of the
    // filters) are not the bar's and keep their own box: no 6 px margin and
    // not this pad (-7 px around the button; the My packets × has its own, #1232).
    const others = await page.evaluate(() => Array.from(document.querySelectorAll('.vcr-btn')).filter((e) => !e.closest('#vcrBar'))
      .map((e) => { const c = getComputedStyle(e); return [e.id || e.className, c.borderTopWidth, c.backgroundClip, c.marginTop, getComputedStyle(e, '::after').top]; }));
    assert(others.length >= 3, 'other .vcr-btn on Live: ' + JSON.stringify(others));
    const changed = others.filter(([, bw, clip, m, padTop]) => bw !== '1px' || clip === 'padding-box' || m === '6px' || padTop === '-7px');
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
    assert(g.barH - g.barPb <= mouse.bar + 0.6, 'the bar grew: ' + g.barH + ' (padding-bottom ' + g.barPb + '), with a mouse ' + mouse.bar);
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
  const mouse = await mouseLayout(browser, vp);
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
    await checkPhone(page, tag, mouse);
    await tapPhone(page, tag, replaying, vp.width);
    await step('no page errors' + tag, async () => assert(!errors.length, errors.join('\n')));
  } finally { await ctx.close(); }
}

const scopeState = (page) => page.evaluate(() => {
  const more = document.querySelector('[data-vcr-scope-more]');
  return {
    label: more.textContent.trim(), aria: more.getAttribute('aria-label'),
    active: Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope].active')).map((e) => e.textContent).join(),
    checked: Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope][aria-checked="true"]')).map((e) => e.textContent).join(),
    rewind: document.getElementById('vcrRewindBtn').title,
    onBar: Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope]')).filter((e) => e.getClientRects().length).map((e) => e.textContent).join(),
  };
});
const noTouchRules = (rules) => rules.filter((r) => r.margin !== '0px 0px' || r.pad !== 'none' || r.border !== '1px' || r.clip !== 'border-box' || r.minH === '44px');

async function mouse375(browser) {
  const { ctx, page, errors } = await openLive(browser, { width: 375, height: 560 }, false, 0);
  try {
    await step('375x560 mouse: the bar is as before (32 px buttons, 1h and 6h on it, "More ▾", no touch rules)', async () => {
      const r = await page.evaluate(() => ({
        btns: Array.from(document.querySelectorAll('.vcr-controls .vcr-btn')).map((e) => { const b = e.getBoundingClientRect(); return [e.id, b.height, b.width]; }),
        pad: getComputedStyle(document.getElementById('vcrBar')).padding,
      }));
      // 32 px is the min-height and min-width of #207, not a font metric.
      for (const [id, h, w] of r.btns) assert(h === 32 && (id === 'vcrLiveBtn' || w === 32), id + ' ' + w + 'x' + h);
      const st = await scopeState(page);
      assert(st.onBar === '1h,6h', 'scopes on the bar: ' + st.onBar);
      assert(st.label === 'More ▾' && st.aria === 'More timeline scopes', 'More reads ' + JSON.stringify(st));
      assert(r.pad === '4px', 'bar padding ' + r.pad);
      const touch = noTouchRules(await touchRules(page));
      assert(!touch.length, 'touch rules with a mouse: ' + JSON.stringify(touch));
      for (const sel of CONTROLS) { const a = await hitArea(page, sel); assert(a.hit && a.hit.h <= 33, sel + ' grew with a mouse: ' + fmtHit(a)); }
    });
    // Review F4: the label follows a pick on the bar, not only in the menu.
    await step('375x560 mouse: 12h from the menu, then 1h on the bar shows "More ▾" again', async () => {
      await page.click(SCOPE_MORE);
      await page.click('.vcr-scope-more-item[data-scope="43200000"]');
      let st = await scopeState(page);
      assert(st.label === '12h ▾' && st.checked === '12h', 'after 12h: ' + JSON.stringify(st));
      await page.click('.vcr-scope-btn[data-scope="3600000"]');
      st = await scopeState(page);
      assert(st.label === 'More ▾' && st.aria === 'More timeline scopes' && st.checked === '1h', 'after 1h on the bar: ' + JSON.stringify(st));
    });
    // Review F7: the primary pointer changes (a phone gets a mouse, or loses
    // it). 1h and 6h leave or join the bar, and the button follows.
    await step('375x560: the scope button follows a change of the primary pointer', async () => {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await page.waitForFunction(() => matchMedia('(pointer: coarse)').matches, null, { timeout: 5000 });
      // The media query's change event comes with the next frame.
      const labelIs = (t) => page.waitForFunction((t) => document.querySelector('[data-vcr-scope-more]').textContent.trim() === t, t, { timeout: 3000 }).catch(() => {});
      await labelIs('1h ▾');
      let st = await scopeState(page);
      assert(st.label === '1h ▾' && st.aria === 'Timeline scope 1h, more scopes' && st.onBar === '', 'now coarse: ' + JSON.stringify(st));
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await page.waitForFunction(() => !matchMedia('(pointer: coarse)').matches, null, { timeout: 5000 });
      await labelIs('More ▾');
      st = await scopeState(page);
      assert(st.label === 'More ▾' && st.onBar === '1h,6h', 'fine again: ' + JSON.stringify(st));
    });
    await step('375x560 mouse: no page errors', async () => assert(!errors.length, errors.join('\n')));
  } finally { await ctx.close(); }
}

// Review F1: what the PR promises for a desktop, not pixel positions (those
// come from the machine's fonts): none of the touch rules apply, every
// scope is on the bar and the touch-only menu items are hidden.
async function desktop(browser) {
  const { ctx, page, errors } = await openLive(browser, { width: 1280, height: 800 }, false, 0);
  try {
    await step('1280x800 mouse: none of the touch rules apply, every scope is on the bar', async () => {
      const touch = noTouchRules(await touchRules(page));
      assert(!touch.length, 'touch rules on a desktop: ' + JSON.stringify(touch));
      for (const sel of CONTROLS.slice(0, 4)) {
        const a = await hitArea(page, sel);
        assert(a && a.hit && a.hit.h <= Math.ceil(a.box.h) + 1 && a.hit.w <= Math.ceil(a.box.w) + 1, sel + ' has a pad with a mouse ' + fmtHit(a));
      }
      const st = await scopeState(page);
      assert(st.onBar === '1h,6h,12h,24h' && st.checked === '1h', 'scopes: ' + JSON.stringify(st));
      const r = await page.evaluate(() => ({
        more: document.querySelector('[data-vcr-scope-more]').getClientRects().length,
        touchItems: Array.from(document.querySelectorAll('.vcr-scope-more-item--touch')).map((e) => getComputedStyle(e).display),
        scopes: Array.from(document.querySelectorAll('.vcr-scope-btn[data-scope]')).map((e) => getComputedStyle(e).marginTop + ' ' + getComputedStyle(e).borderTopWidth),
      }));
      assert(r.more === 0, 'the scope button shows on a desktop');
      assert(r.touchItems.length === 2 && r.touchItems.every((d) => d === 'none'), 'touch menu items: ' + r.touchItems);
      assert(r.scopes.every((x) => x === '0px 1px'), 'scope buttons: ' + r.scopes);
      assert(!errors.length, errors.join('\n'));
    });
  } finally { await ctx.close(); }
}

// Review F6: Live keeps its scope while the user is on another page; the
// bar and the scope button show that scope, not the markup's 1h.
async function roundTrip(browser, touch) {
  const vp = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const tag = ' (' + vp.width + 'x' + vp.height + ' ' + (touch ? 'touch' : 'mouse') + ')';
  const { ctx, page, errors } = await openLive(browser, vp, touch, 0);
  try {
    await step('after Nodes and back, the bar shows the scope Live uses' + tag, async () => {
      if (touch) {
        const m = await box(page, SCOPE_MORE);
        await fingerTap(page, m.cx, m.cy);
        await page.waitForSelector('#vcrScopeMoreMenu:not([hidden])', { timeout: 5000 });
        const it = await box(page, '.vcr-scope-more-item[data-scope="43200000"]');
        await fingerTap(page, it.cx, it.cy);
      } else {
        await page.click('.vcr-scope-btn[data-scope="43200000"]');
      }
      await page.waitForFunction(() => window._liveVCR().timelineScope === 43200000, null, { timeout: 5000 });
      await page.evaluate(() => { location.hash = '#/nodes'; });
      await page.waitForFunction(() => !document.getElementById('vcrBar'), null, { timeout: 10000 });
      await page.evaluate(() => { location.hash = '#/live'; });
      await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 20000 });
      await settleLive(page, '#vcrBar');
      const st = await scopeState(page);
      const scope = await page.evaluate(() => window._liveVCR().timelineScope);
      assert(scope === 43200000, 'Live forgot the scope: ' + scope);
      assert(st.active === '12h' && st.checked === '12h', 'the bar marks ' + JSON.stringify(st));
      assert(st.rewind === 'Replay the last 12 h from its start', 'Rewind: ' + st.rewind);
      if (touch) assert(st.label === '12h ▾' && st.aria === 'Timeline scope 12h, more scopes', 'scope button: ' + JSON.stringify(st));
      assert(!errors.length, errors.join('\n'));
    });
  } finally { await ctx.close(); }
}

// Review F8: the scope menu by keyboard on a phone, where 1h and 6h are
// only in it.
async function menuKeyboard(browser) {
  const { ctx, page, errors } = await openLive(browser, { width: 375, height: 560 }, true, 0);
  try {
    await step('scope menu: Escape closes it, the focus goes back, the current scope is marked (375x560 touch)', async () => {
      const items = () => page.evaluate(() => Array.from(document.querySelectorAll('#vcrScopeMoreMenu .vcr-scope-more-item')).filter((e) => e.getClientRects().length)
        .map((e) => { const c = getComputedStyle(e); return { t: e.textContent.trim(), role: e.getAttribute('role'), checked: e.getAttribute('aria-checked'), bg: c.backgroundColor, fw: Number(c.fontWeight) }; }));
      const focusOnMore = () => page.evaluate(() => document.activeElement === document.querySelector('[data-vcr-scope-more]'));
      await page.focus(SCOPE_MORE);
      await page.keyboard.press('Enter');
      await page.waitForSelector('#vcrScopeMoreMenu:not([hidden])', { timeout: 5000 });
      let it = await items();
      assert(it.map((i) => i.t).join() === '1h,6h,12h,24h' && it.every((i) => i.role === 'menuitemradio'), 'items: ' + JSON.stringify(it));
      assert(it.map((i) => i.checked).join() === 'true,false,false,false', 'aria-checked: ' + JSON.stringify(it));
      // The mark for eyes: the checked item's own background and weight.
      assert(it[0].bg !== it[1].bg && it[0].bg !== TRANSPARENT && it[0].fw >= 600 && it[1].fw < 600, 'no visible mark: ' + JSON.stringify(it));
      await page.keyboard.press('Escape');
      await page.waitForSelector('#vcrScopeMoreMenu[hidden]', { state: 'attached', timeout: 5000 });
      assert(await page.$eval(SCOPE_MORE, (e) => e.getAttribute('aria-expanded')) === 'false', 'aria-expanded after Escape');
      assert(await focusOnMore(), 'focus after Escape: ' + await page.evaluate(() => document.activeElement && document.activeElement.outerHTML.slice(0, 80)));
      assert(await page.evaluate(() => window._liveVCR().timelineScope) === 3600000, 'Escape changed the scope');
      // Open again, Tab to 6h, Enter.
      await page.keyboard.press('Enter');
      await page.waitForSelector('#vcrScopeMoreMenu:not([hidden])', { timeout: 5000 });
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      assert(await page.evaluate(() => document.activeElement.textContent.trim()) === '6h', 'Tab twice reaches 6h');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#vcrScopeMoreMenu[hidden]', { state: 'attached', timeout: 5000 });
      assert(await focusOnMore(), 'focus after a pick: ' + await page.evaluate(() => document.activeElement && document.activeElement.outerHTML.slice(0, 80)));
      const st = await scopeState(page);
      assert(st.label === '6h ▾' && st.checked === '6h', 'after 6h: ' + JSON.stringify(st));
      it = await page.evaluate(() => Array.from(document.querySelectorAll('#vcrScopeMoreMenu .vcr-scope-more-item')).map((e) => e.textContent.trim() + ':' + e.getAttribute('aria-checked')));
      assert(it.join() === '1h:false,6h:true,12h:false,24h:false', 'menu marks ' + it.join());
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
  for (const touch of [true, false]) await roundTrip(browser, touch);
  await menuKeyboard(browser);
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
