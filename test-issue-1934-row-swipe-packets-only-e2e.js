#!/usr/bin/env node
/* #1934: a left swipe on a table row opens the quick actions (Trace, Filter,
 * Copy hash) only on a row of the packets table (#pktBody). touch-gestures.js
 * findRow() took any tr[data-hash] and any tr[data-id], so a row of another
 * table (an admin list) opened packet actions that mean nothing for it.
 *
 * Cold start at 375x560, 360x640 and 768x1024 with touch (the swipe works at
 * 768 px and below), against the real server:
 *   1. A table of tr[data-id] / tr[data-hash] rows in the page, outside
 *      #pktBody (put there by the test: the real server has no such admin
 *      table to reach): a left swipe opens no overlay and moves no row.
 *   2. Packets: a swipe on a group (or flat) row opens Trace|Filter|Copy
 *      hash; on a child row (tr.group-child[data-id], put into #pktBody by
 *      the test: none is reachable at phone width), too; and on a row the
 *      virtual table drew after the list was scrolled.
 *
 * The swipe is pointer events of a finger (pointerType "touch"), as the
 * other gesture suites drive touch-gestures.js: a real touch drag over a row
 * is taken by the browser for a scroll before the handler sees it.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1934-row-swipe-packets-only-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SCREENS = [{ width: 375, height: 560 }, { width: 360, height: 640 }, { width: 768, height: 1024 }];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function screen(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true });
  await pinPacketsTimeWindow(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

async function swipe(page, sel) {
  const loc = page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  assert(b && b.width > 0 && b.height > 0, 'the row is not on the screen: ' + sel);
  const cy = b.y + b.height / 2, cx = b.x + b.width / 2;
  await page.evaluate(({ fromX, toX, y }) => {
    const ev = (type, x) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1,
      pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
    const target = document.elementFromPoint(fromX, y);
    target.dispatchEvent(ev('pointerdown', fromX));
    for (let i = 1; i <= 12; i++) {
      const x = fromX + (toX - fromX) * (i / 12);
      (document.elementFromPoint(x, y) || target).dispatchEvent(ev('pointermove', x));
    }
    (document.elementFromPoint(toX, y) || target).dispatchEvent(ev('pointerup', toX));
  }, { fromX: cx + 100, toX: cx - 100, y: cy });
}

const quickActions = async (page) => {
  await page.waitForSelector('.row-action-overlay-open', { timeout: 3000 })
    .catch(() => { throw new Error('the swipe opened no quick actions'); });
  const labels = await page.$$eval('.row-action-overlay-open .row-action-btn', (b) => b.map((x) => x.textContent.trim()));
  assert(labels.join('|') === 'Trace|Filter|Copy hash', 'the actions are ' + labels.join('|'));
  await page.evaluate(() => window.TouchGestures.dismissRowAction());
};

async function packets(page) {
  await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-hash]', { timeout: 20000 });
  await page.waitForTimeout(400);
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  console.log('\n=== #1934 row swipe on the packets table only, against ' + BASE + ' ===\n');
  try {
    for (const vp of SCREENS) {
      const tag = vp.width + 'x' + vp.height;

      await step(tag + ': a left swipe on a tr[data-id] / tr[data-hash] row of another table opens nothing', async () => {
        const { ctx, page, errors } = await screen(browser, vp);
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodesTable tbody tr[data-key]', { timeout: 20000 });
        await page.evaluate(() => {
          const t = document.createElement('table');
          t.id = 'e2eAdminTable';
          t.style.cssText = 'position:fixed;top:60px;left:0;width:100%;z-index:99999;background:#fff';
          t.innerHTML = '<tbody id="e2eAdminBody"><tr data-id="7"><td>admin row, data-id</td></tr>' +
            '<tr data-hash="abc"><td>other row, data-hash</td></tr></tbody>';
          document.body.appendChild(t);
        });
        for (const sel of ['#e2eAdminBody tr[data-id]', '#e2eAdminBody tr[data-hash]']) {
          await swipe(page, sel);
          await page.waitForTimeout(150);
          const st = await page.evaluate(() => ({
            overlay: !!document.querySelector('.row-action-overlay'),
            moved: Array.from(document.querySelectorAll('#e2eAdminBody tr')).some((r) => r.style.transform || r.classList.contains('row-swiping')),
          }));
          assert(!st.overlay && !st.moved, sel + ' did something: ' + JSON.stringify(st));
        }
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(tag + ': Packets: a swipe on a group or flat row opens Trace|Filter|Copy hash', async () => {
        const { ctx, page, errors } = await screen(browser, vp);
        await packets(page);
        await swipe(page, '#pktBody tr[data-hash]');
        await quickActions(page);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(tag + ': Packets: a swipe on a child row (tr.group-child[data-id]) in #pktBody opens the quick actions', async () => {
        // The fixture has no group with several observations, and at phone
        // width a group does not expand (packets.js groupRowSelectsOnActivate),
        // so no real child row can be reached here: one is put into the body
        // the way packets.js builds it (class group-child, data-id and data-hash).
        const { ctx, page, errors } = await screen(browser, vp);
        await packets(page);
        await page.evaluate(() => {
          const src = document.querySelector('#pktBody tr[data-hash]');
          const child = src.cloneNode(true);
          child.className = 'group-child';
          child.setAttribute('data-id', '999999');
          child.setAttribute('data-e2e-child', '1');
          src.parentNode.insertBefore(child, src.nextSibling);
        });
        await swipe(page, '#pktBody tr[data-e2e-child]');
        await quickActions(page);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(tag + ': Packets: a swipe on a row the virtual table drew after a scroll opens the quick actions', async () => {
        const { ctx, page, errors } = await screen(browser, vp);
        await packets(page);
        const firstHash = await page.locator('#pktBody tr[data-hash]').first().getAttribute('data-hash');
        const scrolled = await page.evaluate(() => {
          let el = document.getElementById('pktBody');
          while (el && !(el.scrollHeight > el.clientHeight + 50 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
          if (!el) return false;
          el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.6);
          return true;
        });
        assert(scrolled, 'no scrolling list to scroll: the case cannot run');
        await page.waitForFunction((h) => {
          const r = document.querySelector('#pktBody tr[data-hash]:not([data-hash="' + h + '"])');
          return !!r;
        }, firstHash, { timeout: 10000 });
        await page.waitForTimeout(300);
        await swipe(page, '#pktBody tr[data-hash]:not([data-hash="' + firstHash + '"])');
        await quickActions(page);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });
    }
  } finally { await browser.close(); }
  console.log(`#1934 row swipe: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
