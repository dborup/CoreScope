#!/usr/bin/env node
/**
 * #2134 points 1 to 6: the keyboard focus after a pick, the explanations
 * touch and the keyboard can read, and three tablet (820x1180) layouts.
 * Points 7 to 11 are another PR.
 *
 *  1. Packets, 1280x800: a packet opened from the list (click, Enter) puts
 *     the focus on the detail's heading, with no frame after a click, no
 *     scroll, and a few Tabs to the detail's buttons; someone who went on
 *     while it loaded keeps their place. The 820 slide-over (its close
 *     button) and the 375 sheet keep the focus they had.
 *  2. Analytics › Prefix Tool › Near a place, 1280x800: after ↓ and Enter
 *     the focus stays in the field, its list closed. A tap at 375 still lets
 *     go of the field (no keyboard left open).
 *  3. Node pane and page (1280x800 keyboard, 820x1180 and 375x560 taps):
 *     Traffic share ⓘ and Bridge score ⓘ are buttons, as Total Packets ⓘ,
 *     that show their explanation on focus and on a tap; Escape hides it.
 *  4. Packet slide-over, 820x1180: the field table scrolls sideways in its
 *     own box, so its Description column can be reached.
 *  5. Analytics › Areas (DAGI), 820x1180: kommune names stay whole and the
 *     table scrolls sideways to its Gaps column.
 *  6. Nodes, 820x1180: the empty "Select a node" pane is hidden while the
 *     slide-over is in use; it is back at 1180x820 and 1280x800.
 *
 * 375x560 (touch) shows that the phone does not change for 4 to 6.
 * Against the e2e fixture (BASE_URL). Real clicks, keys and taps.
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// No isMobile: it widens innerWidth to the content and hides overflow.
async function newPage(browser, w, h, touch) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: !!touch });
  // Packets shows the fixture's last 3 hours (freshened to now), also on a
  // tablet or phone, which cap the window at 180 minutes.
  await ctx.addInitScript(() => localStorage.setItem('meshcore-time-window', '180'));
  // Each focus() with the scroll of every box just before and after it: the
  // heading's focus must not scroll (a click itself may, as before).
  await ctx.addInitScript(() => {
    const real = HTMLElement.prototype.focus;
    const at = () => { const o = [window.scrollX, window.scrollY]; document.querySelectorAll('*').forEach(n => { if (n.scrollTop || n.scrollLeft) o.push(n.id || n.className, n.scrollTop, n.scrollLeft); }); return JSON.stringify(o); };
    window.__focusCalls = [];
    HTMLElement.prototype.focus = function (opts) {
      const before = at();
      const r = real.call(this, opts);
      window.__focusCalls.push({ cls: String(this.className), before, after: at() });
      return r;
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  return { ctx, page, errors };
}
const settle = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
const active = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a ? { tag: a.tagName, id: a.id, cls: String(a.className), visible: a.matches(':focus-visible') } : null;
});

const PKT_ROW = '#pktBody tr[data-hash]';
// The k-th list row of a real packet (the seeded #122 rows have no detail).
async function pktRow(page, k) {
  const i = await page.evaluate(([sel, k]) => {
    const rows = [...document.querySelectorAll(sel)];
    const real = rows.filter(r => /^[0-9a-f]{16}$/.test(r.dataset.hash));
    return real[k] ? rows.indexOf(real[k]) : -1;
  }, [PKT_ROW, k]);
  assert(i >= 0, 'precondition: ' + (k + 1) + ' packet rows');
  return page.locator(PKT_ROW).nth(i);
}
// A CONTROL packet of the fixture: its field table (549 px at 820) is wider
// than the 455 px the slide-over gives it.
const WIDE_PKT = 'f1ab96b694ecb82f';

async function openPackets(page) {
  await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((sel) => document.querySelectorAll(sel).length >= 20, PKT_ROW);
  // The boot's theme refresh draws the rows again.
  await page.waitForLoadState('networkidle');
  await settle(page);
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const nodes = (await (await fetch(BASE + '/api/nodes?limit=2000')).json()).nodes;
  // A repeater with a Traffic share and a Bridge score row.
  const rep = nodes.filter(n => n.role === 'repeater' && n.traffic_share_score != null && n.bridge_score != null)
    .sort((a, b) => b.traffic_share_score - a.traffic_share_score)[0];
  assert(rep, 'precondition: a repeater with traffic_share_score and bridge_score in the fixture');

  console.log('\n#2134 point 1: Packets, the focus after a packet opens');

  await step('1280x800: a click on a row puts the focus on the detail heading, no frame, no scroll', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await openPackets(page);
      // Mid-list, as a reader scrolled there would have it.
      const row = await pktRow(page, 12);
      await row.evaluate(r => r.scrollIntoView({ block: 'center' }));
      await settle(page);
      await row.click();
      await page.waitForSelector('#pktRight .detail-title');
      await settle(page);
      const a = await active(page);
      assert(a && a.cls.includes('detail-title'), 'the focus is on ' + JSON.stringify(a) + ', not the detail heading');
      assert(!a.visible, 'a mouse click shows a focus frame on the heading');
      const call = (await page.evaluate(() => window.__focusCalls)).filter(c => c.cls.includes('detail-title')).pop();
      assert(call && call.before === call.after, 'the heading\'s focus scrolled: ' + JSON.stringify(call));
      // The detail's buttons come right after, not behind every row.
      let n = 0;
      for (; n < 25; n++) {
        await page.keyboard.press('Tab');
        if (await page.evaluate(() => !!document.activeElement.closest('.detail-actions'))) break;
      }
      assert(n < 25, 'no detail button within 25 Tabs of the heading');
    } finally { await ctx.close(); }
  });

  await step('1280x800: Enter on a row puts the focus on the detail heading, with its frame', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await openPackets(page);
      await (await pktRow(page, 3)).focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#pktRight .detail-title');
      await page.waitForFunction(() => document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
      const a = await active(page);
      assert(a && a.cls.includes('detail-title'), 'the focus is on ' + JSON.stringify(a) + ', not the detail heading');
      assert(a.visible, 'a keyboard user sees no focus frame on the heading');
    } finally { await ctx.close(); }
  });

  await step('1280x800: someone who went on while the packet loaded keeps their place', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await openPackets(page);
      const row = await pktRow(page, 5);
      const hash = await row.getAttribute('data-hash');
      let release;
      const held = new Promise(r => { release = r; });
      await page.route('**/api/packets/' + hash + '*', async (route) => { await held; await route.continue(); });
      await row.focus();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(200);
      // Gone on: a filter field of the page.
      const field = page.locator('.filter-bar input:visible, .page-header input:visible').first();
      await field.focus();
      const id = await field.evaluate(el => el.id || el.className);
      release();
      await page.waitForSelector('#pktRight .detail-title');
      await settle(page);
      const a = await active(page);
      assert(a && (a.id || a.cls) === id, 'the focus moved from the field to ' + JSON.stringify(a));
    } finally { await ctx.close(); }
  });

  await step('820x1180 touch: a tap opens the slide-over with the focus on its close button, as before', async () => {
    const { ctx, page } = await newPage(browser, 820, 1180, true);
    try {
      await openPackets(page);
      await (await pktRow(page, 2)).tap();
      await page.waitForSelector('.slide-over-content .detail-title');
      await settle(page);
      const a = await active(page);
      assert(a && a.cls.includes('slide-over-close'), 'the focus is on ' + JSON.stringify(a));
    } finally { await ctx.close(); }
  });

  await step('375x560 touch: a tap opens the sheet and the focus is not moved, as before', async () => {
    const { ctx, page } = await newPage(browser, 375, 560, true);
    try {
      await openPackets(page);
      await (await pktRow(page, 2)).tap();
      await page.waitForSelector('#mobileDetailSheet.open .detail-title');
      await settle(page);
      const a = await active(page);
      assert(a && !a.cls.includes('detail-title'), 'the phone sheet moved the focus to its heading');
      assert(await page.evaluate(() => document.getElementById('mobileDetailSheet').getBoundingClientRect().top < innerHeight), 'the sheet is not on screen');
    } finally { await ctx.close(); }
  });

  console.log('\n#2134 point 2: Prefix Tool, Near a place');

  await step('1280x800: ↓ and Enter pick a node and the focus stays in the field, its list closed', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptPlaceInput');
      await page.focus('#ptPlaceInput');
      await page.keyboard.type(rep.name.slice(0, 4), { delay: 30 });
      await page.waitForSelector('#ptPlaceDropdown:not(.hidden) [role="option"]');
      await page.keyboard.press('ArrowDown');
      const picked = await page.locator('#ptPlaceDropdown [role="option"]').first().getAttribute('data-name');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400); // past the picker's blur delay
      const a = await active(page);
      assert(a && a.id === 'ptPlaceInput', 'the focus is on ' + JSON.stringify(a) + ', not the field');
      assert(await page.inputValue('#ptPlaceInput') === picked, 'the field does not show the picked node');
      assert(await page.locator('#ptPlaceDropdown').evaluate(d => d.classList.contains('hidden')), 'the list opened again');
      assert(/near=/.test(await page.evaluate(() => location.hash)), 'the pick is not in the address');
    } finally { await ctx.close(); }
  });

  await step('375x560 touch: a tap on an option picks it and lets go of the field, as before', async () => {
    const { ctx, page } = await newPage(browser, 375, 560, true);
    try {
      await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptPlaceInput');
      await page.locator('#ptPlaceInput').tap();
      await page.keyboard.type(rep.name.slice(0, 4), { delay: 30 });
      await page.waitForSelector('#ptPlaceDropdown:not(.hidden) [role="option"]');
      await page.locator('#ptPlaceDropdown [role="option"]').first().tap();
      await page.waitForTimeout(400);
      const a = await active(page);
      assert(a && a.id !== 'ptPlaceInput', 'a tap pick kept the field focused');
    } finally { await ctx.close(); }
  });

  console.log('\n#2134 point 3: Traffic share ⓘ and Bridge score ⓘ');

  // The help button, its explanation shown or not.
  const help = (page, label) => page.evaluate((label) => {
    const b = [...document.querySelectorAll('button.node-packet-count-help')].find(x => x.getAttribute('aria-label') === label + ' help' && x.offsetParent);
    if (!b) return null;
    const tip = b.querySelector('.sort-help-tip');
    const r = tip.getBoundingClientRect();
    // The box that scrolls the button's view: the tip must lie inside it, not
    // only inside the window (#2134 review N1: the slide-over cut its top).
    const box = b.closest('.slide-over-content, #nodesRight, #nodeFullBody');
    const c = box ? box.getBoundingClientRect() : null;
    const inBox = !c || (r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5);
    return { shown: tip.offsetHeight > 0, text: tip.textContent, onScreen: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, inBox, title: !!b.closest('[title]') };
  }, label);

  async function tabTo(page, label, max = 80) {
    for (let i = 0; i < max; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate((l) => document.activeElement.getAttribute('aria-label') === l + ' help', label)) return true;
    }
    return false;
  }

  await step('1280x800 side pane: Tab reaches Traffic share ⓘ and shows its explanation; Escape hides it', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await page.goto(BASE + '/#/nodes?node=' + rep.public_key, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesRight .node-detail');
      // From the pane's Copy URL button, by Tab.
      await page.locator('#panelCopyUrlBtn').focus();
      assert(await tabTo(page, 'Traffic share'), 'Tab never reaches a Traffic share help button in the pane');
      const h = await help(page, 'Traffic share');
      assert(h.shown && /non-advert mesh traffic/.test(h.text) && h.onScreen, 'the explanation is not shown: ' + JSON.stringify(h));
      assert(!h.title, 'the explanation is still a title');
      await page.keyboard.press('Escape');
      assert(!(await help(page, 'Traffic share')).shown, 'Escape did not hide it');
    } finally { await ctx.close(); }
  });

  await step('1280x800 node page: Tab reaches Traffic share ⓘ and Bridge score ⓘ, each explained', async () => {
    const { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await page.goto(BASE + '/#/nodes/' + rep.public_key, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#row-bridge-score');
      for (const [label, words] of [['Traffic share', /non-advert mesh traffic/], ['Bridge score', /betweenness centrality/]]) {
        assert(await tabTo(page, label, 200), 'Tab never reaches the ' + label + ' help button');
        const h = await help(page, label);
        assert(h.shown && words.test(h.text) && h.onScreen, label + ': ' + JSON.stringify(h));
        assert(!h.title, label + ' is still a title');
      }
    } finally { await ctx.close(); }
  });

  for (const [w, h] of [[820, 1180], [375, 560]]) {
    await step(`${w}x${h} touch node page: a tap on Traffic share ⓘ and on Bridge score ⓘ shows each explanation`, async () => {
      const { ctx, page } = await newPage(browser, w, h, true);
      try {
        await page.goto(BASE + '/#/nodes/' + rep.public_key, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#row-bridge-score');
        // The boot's theme refresh draws the page again (the button with it).
        await page.waitForLoadState('networkidle');
        for (const [label, words] of [['Traffic share', /non-advert mesh traffic/], ['Bridge score', /betweenness centrality/]]) {
          const btn = page.locator(`button.node-packet-count-help[aria-label="${label} help"]`).first();
          assert(await btn.count(), 'no ' + label + ' help button');
          for (let tries = 0; ; tries++) {
            try { await btn.scrollIntoViewIfNeeded({ timeout: 3000 }); await btn.tap({ timeout: 3000 }); break; }
            catch (e) { if (tries >= 2) throw e; await settle(page); }
          }
          await settle(page);
          const s = await help(page, label);
          assert(s.shown && words.test(s.text) && s.onScreen, label + ': ' + JSON.stringify(s));
        }
      } finally { await ctx.close(); }
    });
  }

  for (const [w, h] of [[820, 1180], [641, 700], [1023, 500]]) {
    await step(`${w}x${h} touch slide-over: a tap on Traffic share ⓘ shows its explanation, whole inside the slide-over's box`, async () => {
      const { ctx, page } = await newPage(browser, w, h, true);
      try {
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodesBody tr[data-key]');
        await page.evaluate(k => { window.location.hash = '#/nodes?node=' + k; }, rep.public_key);
        await page.waitForSelector('.slide-over-content button.node-packet-count-help[aria-label="Traffic share help"]');
        await page.locator('.slide-over-content button[aria-label="Traffic share help"]').tap();
        await settle(page);
        const s = await help(page, 'Traffic share');
        assert(s.shown && /non-advert mesh traffic/.test(s.text) && s.onScreen, JSON.stringify(s));
        assert(s.inBox, 'the explanation is cut by the slide-over: ' + JSON.stringify(s));
      } finally { await ctx.close(); }
    });
  }

  console.log('\n#2134 point 4: the packet field table');

  // The field table, its Description header and the box that scrolls it.
  const fieldTable = (page, root) => page.evaluate(([root]) => {
    const t = document.querySelector(root + ' .field-table');
    if (!t) return null;
    const desc = t.querySelector('th:nth-child(4)');
    let box = t.parentElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowX)) box = box.parentElement;
    const clip = t.closest('.slide-over-panel, #mobileDetailSheet, #pktRight');
    return { w: t.getBoundingClientRect().width, boxCls: box ? String(box.className) : null, boxIsPanel: box === clip,
      boxSW: box ? box.scrollWidth : 0, boxCW: box ? box.clientWidth : 0,
      descRight: desc.getBoundingClientRect().right, clipRight: clip ? clip.getBoundingClientRect().right : innerWidth,
      clipScroll: clip ? clip.scrollWidth - clip.clientWidth : 0 };
  }, [root]);

  await step('820x1180 touch: the slide-over field table scrolls in its own box to its Description column', async () => {
    const { ctx, page } = await newPage(browser, 820, 1180, true);
    try {
      await page.goto(BASE + '/#/packets/' + WIDE_PKT, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.slide-over-content .field-table');
      await settle(page);
      const f = await fieldTable(page, '.slide-over-content');
      assert(f.w > f.boxCW || f.descRight > f.clipRight, 'precondition: the table is wider than the panel: ' + JSON.stringify(f));
      assert(f.boxCls && !f.boxIsPanel && f.boxSW > f.boxCW, 'the table has no sideways scroll box of its own: ' + JSON.stringify(f));
      // A swipe on the table scrolls it, not the panel.
      await page.evaluate(() => { const t = document.querySelector('.slide-over-content .field-table'); let b = t.parentElement; while (!/(auto|scroll)/.test(getComputedStyle(b).overflowX)) b = b.parentElement; b.scrollLeft = b.scrollWidth; });
      await settle(page);
      const g = await fieldTable(page, '.slide-over-content');
      assert(g.descRight <= g.clipRight + 1, 'Description is still past the panel edge: ' + JSON.stringify(g));
      assert(g.clipScroll === 0, 'the panel itself scrolls sideways');
    } finally { await ctx.close(); }
  });

  await step('1280x800 and 375x560: the field table fits its pane or sheet and scrolls in no box, as before', async () => {
    for (const [w, h, touch, root] of [[1280, 800, false, '#pktRight'], [375, 560, true, '#mobileDetailSheet']]) {
      const { ctx, page } = await newPage(browser, w, h, touch);
      try {
        await openPackets(page);
        const hash = WIDE_PKT;
        await page.evaluate((h) => { location.hash = '#/packets/' + h; }, hash);
        await page.waitForSelector(root + ' .field-table', { state: 'attached' });
        await settle(page);
        const f = await fieldTable(page, root);
        assert(!f.boxCls || f.boxIsPanel || f.boxSW <= f.boxCW, `${w}: the table scrolls in a box of its own: ` + JSON.stringify(f));
      } finally { await ctx.close(); }
    }
  });

  console.log('\n#2134 point 5: Areas (DAGI)');

  // Kommune names of one word drawn on more than one line.
  const dagi = (page) => page.evaluate(() => {
    const wrap = document.querySelector('.analytics-dagi-table-wrap');
    const picks = [...document.querySelectorAll('.analytics-dagi-table td[data-k="name"] .analytics-dagi-pick')];
    // One word: no space and no hyphen (Ringkøbing-Skjern may break after it).
    const broken = picks.filter(b => !/[\s-]/.test(b.textContent.trim())).filter(b => {
      const r = document.createRange(); r.selectNodeContents(b);
      return new Set([...r.getClientRects()].map(x => Math.round(x.top))).size > 1;
    }).map(b => b.textContent.trim());
    const gaps = document.querySelector('.analytics-dagi-table th[data-k="gaps"]');
    return { words: picks.length, broken, wrapCW: wrap.clientWidth, wrapSW: wrap.scrollWidth, overflow: getComputedStyle(wrap).overflowX,
      wrapRight: wrap.getBoundingClientRect().right, gapsRight: gaps ? gaps.getBoundingClientRect().right : null,
      pickWrap: picks[0] ? getComputedStyle(picks[0]).overflowWrap : null, pageScroll: document.documentElement.scrollWidth - innerWidth };
  });
  async function openDagi(page) {
    await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.analytics-dagi-table td[data-k="name"] .analytics-dagi-pick');
    await settle(page);
  }

  await step('820x1180 touch: kommune names stay whole and the table scrolls to its Gaps column', async () => {
    const { ctx, page } = await newPage(browser, 820, 1180, true);
    try {
      await openDagi(page);
      const d = await dagi(page);
      assert(d.words > 50, 'precondition: the kommune rows: ' + d.words);
      assert(!d.broken.length, 'names broken inside a word: ' + d.broken.slice(0, 5).join(', '));
      assert(d.overflow === 'auto' && d.wrapSW > d.wrapCW, 'the table does not scroll in its box: ' + JSON.stringify(d));
      assert(d.pageScroll <= 0, 'the page scrolls sideways');
      await page.evaluate(() => { const w = document.querySelector('.analytics-dagi-table-wrap'); w.scrollLeft = w.scrollWidth; });
      await settle(page);
      const e = await dagi(page);
      assert(e.gapsRight <= e.wrapRight + 1, 'the Gaps column cannot be reached: ' + JSON.stringify(e));
    } finally { await ctx.close(); }
  });

  await step('1280x800: names whole; 375x560 touch: the list keeps breaking long names anywhere, as before', async () => {
    let { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await openDagi(page);
      const d = await dagi(page);
      assert(!d.broken.length, '1280: names broken inside a word: ' + d.broken.slice(0, 5).join(', '));
    } finally { await ctx.close(); }
    ({ ctx, page } = await newPage(browser, 375, 560, true));
    try {
      await openDagi(page);
      const d = await dagi(page);
      assert(d.pickWrap === 'anywhere', '375: the list names wrap as ' + d.pickWrap);
      assert(d.pageScroll <= 0, '375: the page scrolls sideways');
    } finally { await ctx.close(); }
  });

  console.log('\n#2134 point 6: Nodes, the empty pane');

  const pane = (page) => page.evaluate(() => {
    const r = document.getElementById('nodesRight'), l = document.getElementById('nodesLeft');
    return { shown: !!r && getComputedStyle(r).display !== 'none' && r.getBoundingClientRect().width > 0,
      paneW: r ? Math.round(r.getBoundingClientRect().width) : 0, empty: r ? r.classList.contains('empty') : null,
      listW: l ? Math.round(l.getBoundingClientRect().width) : 0, vw: innerWidth };
  });

  await step('820x1180 touch: no empty pane beside the list; a tap opens the slide-over; turned to 1180x820 the pane is back', async () => {
    const { ctx, page } = await newPage(browser, 820, 1180, true);
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      await settle(page);
      let p = await pane(page);
      assert(p.empty && !p.shown, 'the empty pane takes ' + p.paneW + ' px at 820');
      assert(p.listW >= p.vw - 60, 'the list does not take the width: ' + JSON.stringify(p));
      await page.locator('#nodesBody tr[data-key]').nth(1).tap();
      await page.waitForSelector('.slide-over-panel[data-state="open"]');
      await page.keyboard.press('Escape');
      await settle(page);
      p = await pane(page);
      assert(!p.shown, 'the pane came back after the slide-over closed: ' + JSON.stringify(p));
      await page.setViewportSize({ width: 1180, height: 820 });
      await settle(page);
      p = await pane(page);
      assert(p.shown && p.paneW >= 300, 'the pane is not back in landscape: ' + JSON.stringify(p));
    } finally { await ctx.close(); }
  });

  // The edge is SlideOver's BP: 1023 still uses the slide-over, 1024 the pane
  // (#2134 review N3).
  await step('1023 px: the empty pane is hidden and a node opens in the slide-over; 1024 px: the pane is shown', async () => {
    let { ctx, page } = await newPage(browser, 1023, 768, true);
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      await settle(page);
      const p = await pane(page);
      assert(p.empty && !p.shown, '1023: the empty pane is shown: ' + JSON.stringify(p));
      await page.locator('#nodesBody tr[data-key]').nth(1).tap();
      await page.waitForSelector('.slide-over-panel[data-state="open"]');
    } finally { await ctx.close(); }
    ({ ctx, page } = await newPage(browser, 1024, 768, false));
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      await settle(page);
      const p = await pane(page);
      assert(p.empty && p.shown && p.paneW >= 300, '1024: ' + JSON.stringify(p));
    } finally { await ctx.close(); }
  });

  await step('1280x800: the empty pane is shown; 375x560 touch: hidden, as before', async () => {
    let { ctx, page } = await newPage(browser, 1280, 800);
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      const p = await pane(page);
      assert(p.empty && p.shown && p.paneW >= 300, '1280: ' + JSON.stringify(p));
    } finally { await ctx.close(); }
    ({ ctx, page } = await newPage(browser, 375, 560, true));
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key]');
      const p = await pane(page);
      assert(!p.shown, '375: ' + JSON.stringify(p));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
