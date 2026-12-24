/**
 * E2E (#1608): the hops behind a "+N" path pill can be reached by keyboard.
 *
 * The Packets list cuts a long path off and ends it in a "+N" pill.
 *  1. Tab went to the hop links the cell clips, which scrolled it sideways;
 *     the next pill pass then drew no pill. Clipped hop links and buttons are
 *     now out of the row's tab order, and back in it as soon as their hop
 *     shows again (wider window, a column hidden or shown, a name that
 *     resolves shorter), without waiting for a scroll.
 *  2. The pill's popover (a tooltip at the end of <body>) could not be
 *     reached: Tab went on to the next row. It is now a labelled dialog and a
 *     keyboard stop: Tab from the open pill enters it, Tab past its last
 *     control goes on to what follows the pill, Shift+Tab goes back, Escape
 *     returns to the pill. A focus in it is kept through live packets and a
 *     resize.
 *  Mouse use is unchanged: hover opens, click pins, a press outside closes.
 *
 * Driven by real key presses. The app's WebSocket is replaced with
 * page.routeWebSocket and fed live packets.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1608-packets-popover-keyboard-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 300;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hashOf = (i) => i.toString(16).padStart(16, '0');

// The grouped list with `LOADED` packets, all with the fixture's longest path
// (so that every row has a "+N" pill at 1280 px), and the app's WebSocket in the
// test's hands. Options: see below.
async function openPackets(browser, w, h, { shortPath = false, pathCol = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  // Below 1280 px the column picker leaves Path out by default: `pathCol`
  // saves a choice with it, as a user who picked it has.
  if (pathCol) await ctx.addInitScript(() => localStorage.setItem('packets-visible-cols', JSON.stringify(['time', 'hash', 'size', 'type', 'observer', 'path', 'rpt', 'details'])));
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  let tmpl = null;
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    const pathLen = (p) => { try { return JSON.parse(p.path_json || '[]').length; } catch (_) { return 0; } };
    // The longest path, or with `shortPath` the shortest of 4+ hops (cut off
    // at 1280 px, shown whole in a wide window).
    const long = real.filter(p => pathLen(p) >= 4);
    assert(long.length, 'precondition: the fixture has a path of 4+ hops');
    tmpl = long.reduce((a, b) => ((shortPath ? pathLen(b) < pathLen(a) : pathLen(b) > pathLen(a)) ? b : a), long[0]);
    body.packets = Array.from({ length: LOADED }, (_, i) => ({ ...tmpl,
      hash: hashOf(i), latest: new Date(Date.now() - (i + 5) * 1000).toISOString() }));
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  // Chromium's scroll anchoring moves a scrolled list by a few px on a live
  // packet (master too); what is checked here is the focus.
  await page.addStyleTag({ content: '#pktLeft { overflow-anchor: none; }' });
  await page.waitForTimeout(1300); // the pill pass, up to 1 s after a render
  let n = 0;
  async function live() {
    assert(sockets.length, 'precondition: the app opened its WebSocket');
    const before = await count(page);
    const at = new Date().toISOString();
    const p = { ...tmpl, id: 9000000 + n, hash: 'ff' + String(n).padStart(14, '0'), timestamp: at, first_seen: at, latest: at };
    n++;
    sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: { packet: p } }));
    await page.waitForFunction((b) => {
      const m = (document.querySelector('#pktLeft .count') || {}).textContent || '';
      return Number((m.match(/\d+/) || [])[0]) > b;
    }, before, { timeout: 5000 });
    await frames(page);
  }
  return { ctx, page, errors, live };
}

function count(page) {
  return page.evaluate(() => Number(((document.querySelector('#pktLeft .count') || {}).textContent || '').replace(/\D/g, '')) || 0);
}
function frames(page) {
  return page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
}

// The focused element inside a `.path-hops` cell of the list that clips it:
// hidden past the cell's edge, or the cell scrolled sideways to show it.
function clippedFocus(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const host = el && el.closest ? el.closest('#pktBody .path-hops') : null;
    if (!host || el.classList.contains('path-overflow-pill')) return null;
    const h = host.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (host.scrollLeft > 0 || r.right > h.right + 0.5) return { text: el.textContent, scrollLeft: host.scrollLeft, over: +(r.right - h.right).toFixed(1) };
    return null;
  });
}

// Every drawn path cell: its links and buttons are out of the tab order
// exactly when the cell clips their hop. Returns the controls that break
// that, and how many hops were clipped and shown.
function clipTabMismatch(page) {
  return page.evaluate(() => {
    const bad = [];
    let clipped = 0, shown = 0;
    for (const host of document.querySelectorAll('#pktBody .path-hops')) {
      const R = host.getBoundingClientRect().right;
      if (!R) continue;
      for (const ch of host.children) {
        if (ch.matches('.arrow, .hop-path-warn, .path-overflow-pill')) continue;
        const r = ch.getBoundingClientRect();
        const isClipped = r.left >= R || r.right > R + 0.5;
        if (isClipped) clipped++; else shown++;
        const ctl = ch.matches('a[href], button') ? [ch] : Array.from(ch.querySelectorAll('a[href], button'));
        for (const a of ctl) {
          if ((a.tabIndex < 0) !== isClipped) bad.push({ tag: a.tagName, text: a.textContent, clipped: isClipped, tabIndex: a.tabIndex });
        }
      }
    }
    return { bad, clipped, shown };
  });
}

// Press Tab (Shift+Tab with `back`) until `pred` holds for the focused
// element. With `clipped`, each step is checked for a clipped hop control
// that took the focus.
async function tabUntil(page, pred, { max = 400, back = false, clipped } = {}) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
    // The filter expression's suggestions take Tab while they are open.
    if (await page.evaluate(() => document.activeElement && document.activeElement.id === 'packetFilterInput')) await page.keyboard.press('Escape');
    if (clipped) { const c = await clippedFocus(page); if (c) clipped.push(c); }
    if (await page.evaluate(pred)) return i + 1;
  }
  throw new Error('precondition: Tab never reached the target');
}
const inRow = () => { const el = document.activeElement; return !!(el && el.matches && el.matches('#pktBody tr[data-entry-idx]')); };
const onPill = () => { const el = document.activeElement; return !!(el && el.classList && el.classList.contains('path-overflow-pill')); };

// Below 1280 px the table also hides the Path column for room; its "+N
// hidden" header pill shows every column again. Clicked: Enter on it does not reveal the columns
// at 375 px, on master too (not this issue's).
async function revealColumns(page) {
  if (await page.evaluate(() => { const td = document.querySelector('#pktBody td.col-path'); return !!td && td.getClientRects().length > 0; })) return;
  await page.locator('#pktTable .col-hidden-pill').first().click();
  await page.waitForFunction(() => !!document.querySelector('#pktBody .path-overflow-pill'));
  await page.waitForTimeout(300);
}

// Where the focus is: the pill, the popover (which control, by its place and
// text), a row control, or elsewhere.
function where(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const pop = document.getElementById('pathPopover');
    const ctl = pop ? window.SlideOver.focusables(pop) : [];
    const tr = el && el.closest ? el.closest('#pktBody tr[data-entry-idx]') : null;
    let byPill = false;
    const pill = document.querySelector('#pktBody [aria-describedby="pathPopover"]');
    if (pop && pill) {
      const a = pill.getBoundingClientRect(), b = pop.getBoundingClientRect();
      byPill = Math.abs(b.top - a.bottom - 4) <= 1.5 || Math.abs(a.top - b.bottom - 4) <= 1.5;
    }
    return {
      tag: el ? el.tagName : null,
      pill: !!(el && el.classList && el.classList.contains('path-overflow-pill')),
      inPop: !!(pop && pop.contains(el)),
      popIdx: pop ? ctl.indexOf(el) : -1,
      popCount: ctl.length,
      text: el ? (el.textContent || '').trim() : '',
      href: el && el.getAttribute ? el.getAttribute('href') || '' : '',
      hash: tr ? tr.dataset.hash : null,
      open: !!pop,
      byPill,
      after: !!(el && el.hasAttribute && el.hasAttribute('data-after-pill')),
      scrollTop: document.getElementById('pktLeft').scrollTop,
    };
  });
}

// Mark the control the browser's own Tab order puts after the focused pill
// (the popover aside), so a test can tell where Tab past the popover lands.
function markAfterPill(page) {
  return page.evaluate(() => {
    const pill = document.activeElement;
    const all = window.SlideOver.focusables(document.body).filter(e => !e.closest('#pathPopover'));
    const next = all[all.indexOf(pill) + 1];
    if (next) next.setAttribute('data-after-pill', '');
    return next ? next.tagName + (next.className ? '.' + String(next.className).split(' ')[0] : '') : null;
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    await step('1280x800: forward Tab to a "+N" pill skips the clipped hop links, the cell does not scroll, the pill keeps the focus through a scroll', async () => {
      const { ctx, page, errors } = await openPackets(browser, 1280, 800);
      try {
        const clipped = [];
        await tabUntil(page, inRow);
        await tabUntil(page, onPill, { clipped });
        assert(!clipped.length, `forward Tab focused ${clipped.length} clipped hop control(s), first ${JSON.stringify(clipped[0])}`);
        const f0 = await where(page);
        const sl = await page.evaluate(() => document.activeElement.closest('.path-hops').scrollLeft);
        assert(sl === 0, `the pill's cell scrolled sideways (scrollLeft ${sl})`);
        const m = await clipTabMismatch(page);
        assert(m.clipped > 0 && !m.bad.length, `hop controls in the tab order do not match the clipping: ${JSON.stringify(m)}`);
        // Scroll the list by keyboard, on the pill, then wait for the pill pass.
        await page.keyboard.press('Escape');
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(1300);
        const f = await where(page);
        assert(f.scrollTop > f0.scrollTop, 'precondition: ArrowDown scrolled the list');
        assert(f.pill && f.hash === f0.hash, `after a scroll, the pill lost the focus to ${JSON.stringify(f)}`);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    for (const [w, h] of [[1280, 800], [768, 1024]]) {
      await step(`${w}x${h}: Tab from an open pill enters its popover, reaches a clipped hop in a few keys, goes on past it; Shift+Tab back; Escape to the pill`, async () => {
        const { ctx, page, errors } = await openPackets(browser, w, h, { pathCol: true });
        try {
          await revealColumns(page);
          await tabUntil(page, inRow);
          await tabUntil(page, onPill);
          let s = await where(page);
          assert(s.open, 'precondition: focusing the pill opens its popover');
          const after = await markAfterPill(page);
          assert(after, 'precondition: something follows the pill in the tab order');
          const clippedHop = await page.evaluate(() => {
            const host = document.activeElement.closest('.path-hops');
            const hops = [...host.children].filter(c => !c.matches('.arrow, .hop-path-warn, .path-overflow-pill'));
            const i = hops.findIndex(c => c.hasAttribute('data-clipped-chip'));
            const a = i < 0 ? null : (hops[i].matches('a[href]') ? hops[i] : hops[i].querySelector('a[href]'));
            return { i, href: a ? a.getAttribute('href') : null, hops: hops.length };
          });
          assert(clippedHop.i >= 0 && clippedHop.href, 'precondition: the pill stands for a clipped hop with a link: ' + JSON.stringify(clippedHop));
          // Tab: into the popover, its first control.
          await page.keyboard.press('Tab');
          s = await where(page);
          assert(s.inPop && s.popIdx === 0, 'Tab from the open pill did not go to the popover\'s first control: ' + JSON.stringify(s));
          // The clipped hop's link, in a few keys.
          let keys = 1;
          while (s.href !== clippedHop.href && keys < clippedHop.hops + 2) { await page.keyboard.press('Tab'); keys++; s = await where(page); }
          assert(s.inPop && s.href === clippedHop.href, `the clipped hop's link was not reached in ${keys} keys: ${JSON.stringify(s)}`);
          assert(keys <= clippedHop.hops, `${keys} keys to reach hop ${clippedHop.i + 1} of ${clippedHop.hops}`);
          // Shift+Tab back to the first control, and on to the pill.
          for (let i = 1; i < keys; i++) await page.keyboard.press('Shift+Tab');
          s = await where(page);
          assert(s.inPop && s.popIdx === 0, 'Shift+Tab did not go back through the popover: ' + JSON.stringify(s));
          await page.keyboard.press('Shift+Tab');
          s = await where(page);
          assert(s.pill && s.open, 'Shift+Tab from the popover\'s first control did not return to the pill (open): ' + JSON.stringify(s));
          // Tab through the popover and past its last control: what follows the pill.
          await page.keyboard.press('Tab');
          s = await where(page);
          const total = s.popCount;
          for (let i = 1; i < total; i++) await page.keyboard.press('Tab');
          s = await where(page);
          assert(s.inPop && s.popIdx === total - 1, 'precondition: Tab reached the popover\'s last control: ' + JSON.stringify(s));
          await page.keyboard.press('Tab');
          s = await where(page);
          assert(s.after, `Tab past the popover's last control went to ${JSON.stringify(s)}, not to ${after}`);
          await page.waitForTimeout(400);
          assert(!(await where(page)).open, 'the unpinned popover stayed open after the focus left it');
          // Back to the pill, into the popover, Escape: the pill, closed.
          await page.keyboard.press('Shift+Tab');
          s = await where(page);
          assert(s.pill && s.open, 'Shift+Tab from what follows the pill did not return to it: ' + JSON.stringify(s));
          await page.keyboard.press('Tab');
          await page.keyboard.press('Tab');
          await page.keyboard.press('Escape');
          s = await where(page);
          assert(s.pill && !s.open, 'Escape in the popover did not return to the pill and close it: ' + JSON.stringify(s));
          assert(!errors.length, 'page errors: ' + errors.join('; '));
        } finally { await ctx.close(); }
      });
    }

    await step('1280x800: the popover is a labelled dialog, not a tooltip', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800);
      try {
        await tabUntil(page, inRow);
        await tabUntil(page, onPill);
        const a = await page.evaluate(() => {
          const pop = document.getElementById('pathPopover');
          const by = pop && pop.getAttribute('aria-labelledby');
          const lab = by ? document.getElementById(by) : null;
          return { role: pop && pop.getAttribute('role'), name: lab ? lab.textContent : (pop && pop.getAttribute('aria-label')) };
        });
        assert(a.role === 'dialog', 'popover role is ' + a.role);
        assert(/^Full path \(\d+ hops?\)$/.test(a.name || ''), 'popover name is ' + JSON.stringify(a.name));
      } finally { await ctx.close(); }
    });

    await step('1280x800: a focus in the popover is kept through live packets and a resize; pinned stays pinned', async () => {
      const { ctx, page, live, errors } = await openPackets(browser, 1280, 800);
      try {
        await tabUntil(page, inRow);
        await tabUntil(page, onPill);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        const s0 = await where(page);
        assert(s0.inPop && s0.popIdx === 1, 'precondition: the popover\'s second control has the focus: ' + JSON.stringify(s0));
        for (let i = 0; i < 3; i++) {
          await live();
          const s = await where(page);
          assert(s.inPop && s.popIdx === s0.popIdx && s.href === s0.href && s.byPill, `after live packet ${i + 1}: ${JSON.stringify(s)}`);
        }
        // A narrower window, a little: the rows stay, the popover follows.
        await page.setViewportSize({ width: 1240, height: 800 });
        await page.waitForTimeout(600);
        let s = await where(page);
        assert(s.inPop && s.href === s0.href && s.byPill, 'after a resize: ' + JSON.stringify(s));
        await live();
        s = await where(page);
        assert(s.inPop && s.href === s0.href && s.byPill, 'after a resize and a live packet: ' + JSON.stringify(s));
        // Tab on from there still works.
        await page.keyboard.press('Tab');
        s = await where(page);
        assert(s.inPop && s.popIdx === s0.popIdx + 1, 'Tab after the live packets: ' + JSON.stringify(s));
        // Pinned (Enter on the pill), the focus in it, a live packet: still pinned.
        await page.keyboard.press('Escape');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        await live();
        s = await where(page);
        assert(s.inPop && s.popIdx === 0, 'pinned, after a live packet: ' + JSON.stringify(s));
        await page.keyboard.press('Escape');
        s = await where(page);
        assert(s.pill && !s.open, 'pinned: Escape did not return to the pill: ' + JSON.stringify(s));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step('1280x800: a focus in the popover goes to the same hop in the row when a wider window shows every hop', async () => {
      const { ctx, page, errors } = await openPackets(browser, 1280, 800, { shortPath: true });
      try {
        await tabUntil(page, inRow);
        await tabUntil(page, onPill);
        const row = (await where(page)).hash;
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        const s0 = await where(page);
        assert(s0.inPop && s0.href, 'precondition: a hop link in the popover has the focus: ' + JSON.stringify(s0));
        await page.setViewportSize({ width: 3000, height: 800 });
        await page.waitForTimeout(800);
        const s = await where(page);
        const gone = await page.evaluate(() => !document.querySelector('#pktBody .path-overflow-pill'));
        assert(gone, 'precondition: at 3000 px no path has a pill');
        assert(!s.inPop && s.hash === row && s.href === s0.href, `the focus did not go to ${s0.href} in row ${row}: ${JSON.stringify(s)}`);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step('1280x800: hops that show again (wider window, a column hidden, Path shown again) are back in the tab order without a scroll', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800);
      try {
        let m = await clipTabMismatch(page);
        assert(m.clipped > 0 && !m.bad.length, 'precondition, at load: ' + JSON.stringify(m));
        const top = (await where(page)).scrollTop;
        await page.setViewportSize({ width: 1700, height: 800 });
        await page.waitForTimeout(600);
        m = await clipTabMismatch(page);
        assert(!m.bad.length, 'wider window, no scroll: ' + JSON.stringify(m));
        await page.setViewportSize({ width: 1100, height: 800 });
        await page.waitForTimeout(600);
        m = await clipTabMismatch(page);
        assert(m.clipped > 0 && !m.bad.length, 'narrower window, no scroll: ' + JSON.stringify(m));
        // The column picker: hide Observer (Path gets wider), then Path and back.
        const toggle = (col) => page.evaluate((c) => {
          const cb = document.querySelector('#colToggleMenu input[data-col="' + c + '"]');
          cb.checked = !cb.checked;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }, col);
        await toggle('observer');
        await page.waitForTimeout(600);
        m = await clipTabMismatch(page);
        assert(!m.bad.length, 'Observer hidden, no scroll: ' + JSON.stringify(m));
        await toggle('path');
        await page.waitForTimeout(400);
        await page.setViewportSize({ width: 1600, height: 800 });
        await page.waitForTimeout(400);
        await toggle('path');
        await page.waitForTimeout(600);
        m = await clipTabMismatch(page);
        assert(!m.bad.length, 'Path shown again at another width, no scroll: ' + JSON.stringify(m));
        assert((await where(page)).scrollTop === top, 'precondition: the list did not scroll');
      } finally { await ctx.close(); }
    });

    await step('1280x800: a hop name that resolves shorter after the render brings its hop back into the tab order', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800, { shortPath: true });
      try {
        const r = await page.evaluate(() => {
          // A render (as the hop resolver's, once names come in) watches the
          // rows for the chip text it rewrites, and re-runs the pill pass (#1128).
          window._packetsTestAPI.renderTableRows();
          const host = [...document.querySelectorAll('#pktBody .path-hops')].find(h => h.querySelector('[data-clipped-chip]'));
          if (!host) return null;
          const hops = [...host.children].filter(c => !c.matches('.arrow, .hop-path-warn, .path-overflow-pill'));
          const first = hops.findIndex(c => c.hasAttribute('data-clipped-chip'));
          // Shorten every hop's name, as the hop resolver rewrites chip text.
          hops.forEach(c => { (c.matches('a') ? c : c.querySelector('a') || c).textContent = 'x'; });
          host.dataset.t1608 = '1';
          return { first };
        });
        assert(r && r.first >= 0, 'precondition: a drawn path clips a hop');
        await page.waitForTimeout(400);
        const s = await page.evaluate(() => {
          const host = document.querySelector('#pktBody .path-hops[data-t1608]');
          return { pill: !!host.querySelector('.path-overflow-pill'), untabbed: host.querySelectorAll('[tabindex="-1"]').length };
        });
        assert(!s.pill && s.untabbed === 0, 'after the names resolved shorter: ' + JSON.stringify(s));
      } finally { await ctx.close(); }
    });

    await step('1280x800: clipped hop-group buttons follow the links; the popover\'s copy keeps them; opening the popover does not change the row', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800);
      try {
        // The list renders no per-hop badges (#165), so wrap a clipped and a
        // shown hop in the hop-group markup HopDisplay uses elsewhere.
        const r = await page.evaluate(() => {
          const tbody = document.getElementById('pktBody');
          const host = [...tbody.querySelectorAll('.path-hops')].find(h => h.querySelector('[data-clipped-chip]'));
          if (!host) return null;
          const wrap = (chip) => {
            const g = document.createElement('span');
            g.className = 'hop-group';
            chip.replaceWith(g);
            chip.removeAttribute('data-clipped-chip');
            chip.removeAttribute('tabindex');
            chip.removeAttribute('data-clipped-tab');
            const b = document.createElement('button');
            b.className = 'hop-conflict-btn';
            b.textContent = '2';
            g.append(chip, b);
            return g;
          };
          const hops = [...host.children].filter(c => !c.matches('.arrow, .hop-path-warn, .path-overflow-pill'));
          wrap(hops[0]);
          wrap(hops[hops.length - 1]);
          host.dataset.t1608 = '1';
          host.dataset.overflowChecked = '';
          window._packetsTestAPI._finalizePathOverflow(tbody);
          const groups = host.querySelectorAll('.hop-group');
          const btn = (g) => g.querySelector('button');
          return { shown: btn(groups[0]).tabIndex, clipped: btn(groups[1]).tabIndex, clippedLink: groups[1].querySelector('a').tabIndex };
        });
        assert(r, 'precondition: a drawn path clips a hop');
        assert(r.shown === 0, 'a shown hop-group button left the tab order: ' + JSON.stringify(r));
        assert(r.clipped === -1 && r.clippedLink === -1, 'a clipped hop-group is still in the tab order: ' + JSON.stringify(r));
        // Open the popover on that row's pill, pinned, by keyboard.
        const before = await page.evaluate(() => {
          const host = document.querySelector('#pktBody .path-hops[data-t1608]');
          const pill = host.querySelector('.path-overflow-pill');
          pill.focus();
          return [...host.children].filter(c => !c.matches('.path-overflow-pill')).map(c => c.outerHTML).join('');
        });
        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        const a = await page.evaluate(() => {
          const host = document.querySelector('#pktBody .path-hops[data-t1608]');
          const pop = document.getElementById('pathPopover');
          return {
            row: [...host.children].filter(c => !c.matches('.path-overflow-pill')).map(c => c.outerHTML).join(''),
            popOut: pop ? pop.querySelectorAll('[tabindex="-1"], [data-clipped-tab], [data-clipped-chip]').length : -1,
            popButtons: pop ? pop.querySelectorAll('button').length : -1,
          };
        });
        assert(a.popOut === 0 && a.popButtons === 2, 'the popover\'s copy: ' + JSON.stringify(a));
        assert(a.row === before, 'opening the popover changed the row');
      } finally { await ctx.close(); }
    });

    await step('1280x800: mouse: hover opens the popover without taking the focus, leaving closes it, a click pins it, a press outside closes it; leaving does not close it under a keyboard focus', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800);
      try {
        const pill = page.locator('#pktBody .path-overflow-pill').first();
        await pill.hover();
        await page.waitForTimeout(300);
        let s = await where(page);
        assert(s.open && !s.inPop, 'hover: ' + JSON.stringify(s));
        await page.mouse.move(5, 790);
        await page.waitForTimeout(400);
        assert(!(await where(page)).open, 'leaving the pill did not close the popover');
        await pill.click();
        await page.mouse.move(5, 790);
        await page.waitForTimeout(400);
        s = await where(page);
        assert(s.open, 'a click did not pin the popover');
        await page.locator('#pktLeft .count').click();
        await page.waitForTimeout(100);
        assert(!(await where(page)).open, 'a press outside did not close the popover');
        // The keyboard focus in an open popover: the mouse passing over its
        // pill and away does not close it under the focus.
        await page.evaluate(() => document.querySelector('#pktBody .path-overflow-pill').focus());
        await page.keyboard.press('Tab');
        assert((await where(page)).inPop, 'precondition: Tab went into the popover');
        await pill.hover();
        await page.mouse.move(5, 790);
        await page.waitForTimeout(400);
        s = await where(page);
        assert(s.open && s.inPop, 'the mouse leaving closed the popover with the focus in it: ' + JSON.stringify(s));
      } finally { await ctx.close(); }
    });

    await step('375x560: the Path column shown again, forward Tab skips clipped hops and enters an open pill\'s popover', async () => {
      const { ctx, page, errors } = await openPackets(browser, 375, 560, { pathCol: true });
      try {
        await revealColumns(page);
        const m = await clipTabMismatch(page);
        assert(m.clipped > 0 && !m.bad.length, 'Path shown by the header pill, no scroll: ' + JSON.stringify(m));
        const shown = await page.evaluate(() => { const td = document.querySelector('#pktBody td.col-path'); return !!td && td.getClientRects().length > 0; });
        assert(shown, 'precondition: the Path column shows at 375 px');
        const clipped = [];
        await tabUntil(page, inRow);
        await tabUntil(page, onPill, { clipped, max: 60 });
        assert(!clipped.length, `forward Tab focused ${clipped.length} clipped hop control(s), first ${JSON.stringify(clipped[0])}`);
        await page.keyboard.press('Tab');
        const s = await where(page);
        assert(s.inPop && s.popIdx === 0, 'Tab from the open pill: ' + JSON.stringify(s));
        const vw = await page.evaluate(() => document.documentElement.scrollWidth);
        assert(vw <= 375, 'the page got wider: ' + vw);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
