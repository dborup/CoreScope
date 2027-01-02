/**
 * E2E (#1340 owner M1): "my new node replaces my old one" on the account
 * page, against a running server with the CI fixture.
 *
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts_successions.go; a write
 * answers 202 {requestId} and is applied only once GET
 * /api/account/requests/{id} has been asked twice, as the real ingestor
 * does it on its tick. Nothing is written anywhere. The nodes are invented.
 *
 * Asserts, at 375x560 (touch, real taps, from a cold start on Home) and at
 * 1280x800 (real clicks), in light and dark:
 *   1. the open row of the new node offers "Replaces an earlier key…"; a
 *      tap opens the picker: the account's other verified nodes, the one
 *      that hides itself by its name marked "hidden, only you see it";
 *      Next waits for a choice;
 *   2. Next shows the confirmation naming both; Confirm posts
 *      {oldPubkey, newPubkey}; "Saving…" at once, the saved line only once
 *      the write is applied; the closed row then says "Replaces …";
 *   3. Remove sends DELETE by the record's id and says "Removed." once
 *      applied; the picker is offered again;
 *   4. a 404 from the server says the one refusal text, in the sheet;
 *   5. every control of the block is at least 44 px high, nothing scrolls
 *      sideways, the chosen old key never reaches the address, no page
 *      error;
 *   6. (review F1, F2 of PR#2008) at 375x560 and 360x640 with 10 owned
 *      rows, real taps from a cold start: "Saving…", the 404, the
 *      ingestor's refusal after the 202 and a failed request each show in
 *      the open sheet, under Confirm, inside the visible area and above
 *      the bottom bar (the section's status line is off screen there),
 *      each said once; after a refusal the sheet stays open with the
 *      choice;
 *   7. (review F6) at 1280x800 Escape goes one step back and gives the
 *      focus back.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-1340-account-successions-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const K = (c) => c.repeat(64);
const OLD = K('1'), NEW = K('2'), HID = K('3'), ROOM = K('4');
// Seven more owned nodes for the 10-row case (review F1 of PR#2008).
const MORE = ['7', '8', '9', 'a', 'b', 'c', 'd'].map((c, i) => ({ pk: K(c), name: 'Extra-' + (i + 1) }));
const REFUSED = 'This could not be saved. Both nodes must be linked to your account as verified.';
const INGESTOR_REFUSED = 'This could not be saved: both nodes must be linked to your account as verified.';
const DAY = Date.UTC(2026, 11, 1);

const pathOf = (url) => new URL(url).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const node = (pk, name, over) => Object.assign({ pubkey: pk, name, role: 'repeater', lastSeen: '2026-12-30T14:12:00Z' }, over || {});
const link = (pk, name, role) => ({ pubkey: pk, name, role: role || 'repeater', linkId: pk.slice(0, 32), tier: 'verified', method: 'manual',
  linkedAt: DAY, showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [] });

function accountBody(rec) {
  return {
    identityPrefix: 'a1b2c3d4', identityName: 'Test companion', signedInAt: Date.now(),
    identities: [], myNodes: [], sync: { favorites: false }, favorites: [],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30, maxIdentities: 5, maxFavorites: 200, maxSuccessions: 50 },
    links: [link(OLD, 'Mast-Old'), link(NEW, 'Mast-New'), link(ROOM, 'Hill-Room', 'room')]
      .concat(rec.many ? MORE.map((m) => link(m.pk, m.name)) : []),
    notices: [], unreadNotices: 0,
    successions: rec.saved ? [{ id: rec.saved.id, old: rec.saved.old, new: node(NEW, 'Mast-New'), createdAt: DAY }] : [],
    successionCandidates: [node(OLD, 'Mast-Old'), node(NEW, 'Mast-New'), node(ROOM, 'Hill-Room', { role: 'room' }),
      node(HID, '🚫 Mast-Older', { hidden: true, lastSeen: '2026-12-30T13:52:00Z' })]
      .concat(rec.many ? MORE.map((m) => node(m.pk, m.name)) : []),
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1340 my new node replaces my old one against ${BASE} ===\n`);

  async function newCtx(theme, viewport, many) {
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
    }, theme);
    // hold: a promise the POST waits for (to see "Saving…"); refuse404,
    // fail500: the server's answer; ingestorError: the ingestor refuses
    // the queued add with this reason.
    const rec = { posts: [], queued: {}, saved: null, refuse404: false, fail500: false, ingestorError: '', hold: null, many: !!many, seq: 0 };
    const queue = (r, apply) => {
      const id = 'f0000000000013' + String(++rec.seq).padStart(2, '0');
      rec.queued[id] = { polls: 0, apply, applied: false, error: rec.ingestorError };
      return json(r, 202, { requestId: id });
    };
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), async (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') return json(r, 200, accountBody(rec));
      if (p === '/api/account/successions' && m === 'POST') {
        if (rec.hold) await rec.hold;
        if (rec.refuse404) return json(r, 404, { error: 'Not found' });
        if (rec.fail500) return json(r, 500, { error: 'boom' });
        return queue(r, () => {
          const old = accountBody({}).successionCandidates.find((n) => n.pubkey === body.oldPubkey);
          rec.saved = { id: '5ec00000000000000000000000001340', old };
        });
      }
      if (rec.saved && p === '/api/account/successions/' + rec.saved.id && m === 'DELETE') return queue(r, () => { rec.saved = null; });
      const st = /^\/api\/account\/requests\/([0-9a-f]{16})$/.exec(p);
      if (st && rec.queued[st[1]]) {
        const q = rec.queued[st[1]];
        q.polls++;
        if (q.polls < 2) return json(r, 200, { status: 'queued' });
        if (q.error) return json(r, 200, { status: 'error', error: q.error });
        if (!q.applied) { q.applied = true; q.apply(); }
        return json(r, 200, { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    return { ctx, rec };
  }

  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function smallControls(page) {
    return page.evaluate(() => [...document.querySelectorAll('[data-testid="account-succession"] button, [data-testid="account-succession"] label.acct-radio')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => (b.textContent || b.tagName).trim().slice(0, 40) + ' ' + Math.round(b.getBoundingClientRect().height)));
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  const card = (pk) => `[data-testid="account-owner-card"][data-pubkey="${pk}"]`;
  const status = '[data-testid="account-links-status"]';
  const outcome = `${card(NEW)} [data-testid="account-succession-outcome"]`;
  // where says where sel is against the visible area: '' when it is all
  // inside it, between the top bar and the bottom bar, else what is off.
  async function where(page, sel) {
    return page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return 'missing';
      const r = el.getBoundingClientRect();
      const nav = document.querySelector('.top-nav');
      const top = Math.max(0, nav ? nav.getBoundingClientRect().bottom : 0);
      const bar = document.querySelector('.bottom-nav');
      const shown = bar && getComputedStyle(bar).display !== 'none' && bar.getBoundingClientRect().height > 0;
      const bottom = shown ? bar.getBoundingClientRect().top : window.innerHeight;
      if (r.height > 0 && r.top >= top - 1 && r.bottom <= bottom + 1) return '';
      return `at ${Math.round(r.top)}–${Math.round(r.bottom)} px, visible ${Math.round(top)}–${Math.round(bottom)} px`;
    }, sel);
  }
  // said counts the page's visible texts matching re.
  const said = (page, re) => page.evaluate((src) => (document.body.innerText.match(new RegExp(src, 'gi')) || []).length, re.source);
  const outcomeIs = (page, text) => page.waitForFunction(([s, t]) => {
    const e = document.querySelector(s);
    return e && e.textContent.trim() === t;
  }, [outcome, text], { timeout: 10000 });

  for (const size of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
    const mobile = size.width < 600;
    const tag = `${size.width}x${size.height}`;
    for (const theme of ['light', 'dark']) {
      const { ctx, rec } = await newCtx(theme, size);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      const tap = (sel) => (mobile ? tapWhenSettled(page, sel) : page.click(sel));

      await step(`${tag} ${theme}: from Home to the new node's row, "Replaces an earlier key…" opens the picker`, async () => {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="home-account"]', { timeout: 15000 });
        await tap('[data-testid="home-account"]');
        await page.waitForSelector(card(NEW), { timeout: 10000 });
        await tap(`${card(NEW)} [data-testid="account-owner-toggle"]`);
        assert.strictEqual(await page.getAttribute(`${card(NEW)} [data-testid="account-owner-toggle"]`, 'aria-expanded'), 'true');
        const start = `${card(NEW)} [data-testid="account-succession-start"]`;
        await page.waitForSelector(start, { state: 'visible', timeout: 5000 });
        await tap(start);
        const sheet = `${card(NEW)} [data-testid="account-succession-sheet"]`;
        await page.waitForSelector(sheet, { state: 'visible', timeout: 5000 });
        assert.strictEqual((await page.textContent(`${sheet} legend`)).trim(), 'Which key did Mast-New replace?');
        const opts = await page.$$eval(`${sheet} [data-testid="account-succession-option"]`, (els) => els.map((e) => e.getAttribute('data-pubkey')));
        assert.deepStrictEqual(opts.sort(), [OLD, HID, ROOM].sort(), 'the account\'s other verified nodes');
        const hid = await page.textContent(`${sheet} [data-pubkey="${HID}"]`);
        assert(/🚫 Mast-Older/.test(hid) && /hidden, only you see it/.test(hid), 'hidden option: ' + hid);
        assert(await page.isDisabled(`${card(NEW)} [data-testid="account-succession-next"]`), 'Next waits for a choice');
        assert.deepStrictEqual(await smallControls(page), []);
        await noSideScroll(page);
        await shot(page, `succession-1-picker-${tag}-${theme}`);
      });

      await step(`${tag} ${theme}: Next, the confirmation names both; Confirm saves once applied`, async () => {
        await tap(`${card(NEW)} [data-pubkey="${HID}"]`);
        await tap(`${card(NEW)} [data-testid="account-succession-next"]`);
        const q = await page.textContent(`${card(NEW)} [data-testid="account-succession-confirm-text"]`);
        assert.strictEqual(q.trim(), 'Mast-New replaces 🚫 Mast-Older. Only you see this.');
        await shot(page, `succession-2-confirm-${tag}-${theme}`);
        await tap(`${card(NEW)} [data-testid="account-succession-confirm"]`);
        // "Saving…" is in the sheet now (review F1 of PR#2008); the saved line in the section's line.
        await page.waitForFunction(([o, s]) => /Saving…/.test((document.querySelector(o) || {}).textContent || '') ||
          /Saved/.test(document.querySelector(s).textContent), [outcome, status], { timeout: 5000 });
        const post = rec.posts.find((x) => x.p === '/api/account/successions');
        assert(post && post.body.oldPubkey === HID && post.body.newPubkey === NEW && Object.keys(post.body).length === 2, 'posted ' + JSON.stringify(post));
        await page.waitForFunction((s) => /^Saved\. Replaces 🚫 Mast-Older \(until .+\)\. Only you see this\.$/.test(document.querySelector(s).textContent.trim()), status, { timeout: 10000 });
        const saved = await page.textContent(`${card(NEW)} [data-testid="account-succession-saved"]`);
        assert(/^Replaces 🚫 Mast-Older \(until .+\)\. Only you see this\.$/.test(saved.trim()), 'saved line: ' + saved);
        assert.strictEqual((await page.textContent(`${card(NEW)} [data-testid="account-succession-closed"]`)).trim(), 'Replaces 🚫 Mast-Older');
        // The open row is in the address (#1762: &node=<its key>); the old
        // key the owner chose never is.
        assert(!page.url().includes(HID), 'the old key in the address: ' + page.url());
        assert.deepStrictEqual(await smallControls(page), []);
        await noSideScroll(page);
        await shot(page, `succession-3-saved-${tag}-${theme}`);
      });

      await step(`${tag} ${theme}: Remove sends DELETE by id and says "Removed." once applied`, async () => {
        await tap(`${card(NEW)} [data-testid="account-succession-remove"]`);
        await page.waitForFunction((s) => document.querySelector(s).textContent.trim() === 'Removed.', status, { timeout: 10000 });
        assert(rec.posts.some((x) => x.m === 'DELETE' && x.p === '/api/account/successions/5ec00000000000000000000000001340'), 'DELETE by id');
        await page.waitForSelector(`${card(NEW)} [data-testid="account-succession-start"]`, { state: 'visible', timeout: 5000 });
        assert.strictEqual(await page.locator(`${card(NEW)} [data-testid="account-succession-closed"]`).count(), 0);
      });

      await step(`${tag} ${theme}: a 404 says the one refusal text`, async () => {
        rec.refuse404 = true;
        await tap(`${card(NEW)} [data-testid="account-succession-start"]`);
        await tap(`${card(NEW)} [data-pubkey="${OLD}"]`);
        await tap(`${card(NEW)} [data-testid="account-succession-next"]`);
        await tap(`${card(NEW)} [data-testid="account-succession-confirm"]`);
        await outcomeIs(page, REFUSED);
        assert.strictEqual((await page.textContent(status)).trim(), '', 'said in the sheet only');
        await noSideScroll(page);
        await shot(page, `succession-4-refused-${tag}-${theme}`);
        assert.deepStrictEqual(errors, []);
      });
      await ctx.close();
    }
  }

  // Review F1, F2 (PR#2008): small phones, 10 owned rows, real taps from a
  // cold start. The section's status line sits under all rows, off screen;
  // the outcome of Confirm shows in the sheet, in view.
  for (const [size, theme] of [[{ width: 375, height: 560 }, 'light'], [{ width: 360, height: 640 }, 'dark']]) {
    const tag = `${size.width}x${size.height} ${theme}, 10 rows`;
    const { ctx, rec } = await newCtx(theme, size, true);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const tap = (sel) => tapWhenSettled(page, sel);
    let release = null;
    const hold = () => { rec.hold = new Promise((r) => { release = () => { rec.hold = null; r(); }; }); };

    await step(`${tag}: "Saving…" and the 404 show under Confirm, in view, said once`, async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="home-account"]', { timeout: 15000 });
      await tap('[data-testid="home-account"]');
      await page.waitForSelector(card(NEW), { timeout: 10000 });
      assert.strictEqual(await page.locator('[data-testid="account-owner-card"]').count(), 10);
      await tap(`${card(NEW)} [data-testid="account-owner-toggle"]`);
      await tap(`${card(NEW)} [data-testid="account-succession-start"]`);
      await tap(`${card(NEW)} [data-pubkey="${OLD}"]`);
      await tap(`${card(NEW)} [data-testid="account-succession-next"]`);
      rec.refuse404 = true;
      hold();
      await tap(`${card(NEW)} [data-testid="account-succession-confirm"]`);
      await outcomeIs(page, 'Saving…');
      assert.strictEqual(await where(page, outcome), '', '"Saving…"');
      assert(await where(page, status), 'the section\'s line is off screen here (the reviewer\'s case)');
      assert.strictEqual((await page.textContent(status)).trim(), '');
      release();
      await outcomeIs(page, REFUSED);
      assert.strictEqual(await where(page, outcome), '', 'the 404');
      assert.strictEqual(await said(page, /could not be saved/), 1, 'said once');
      assert.strictEqual((await page.textContent(`${card(NEW)} [data-testid="account-succession-confirm-text"]`)).trim(), 'Mast-New replaces Mast-Old. Only you see this.');
      assert(!(await page.isDisabled(`${card(NEW)} [data-testid="account-succession-confirm"]`)), 'Confirm can be tapped again');
      await noSideScroll(page);
      await shot(page, `succession-5-refused-in-sheet-${size.width}x${size.height}-${theme}`);
    });

    await step(`${tag}: the ingestor's refusal after the 202 shows under Confirm, once; the sheet stays open with the choice`, async () => {
      rec.refuse404 = false;
      rec.ingestorError = 'both nodes must be linked to your account as verified';
      hold();
      await tap(`${card(NEW)} [data-testid="account-succession-confirm"]`);
      await outcomeIs(page, 'Saving…');
      assert.strictEqual(await where(page, outcome), '', '"Saving…" again');
      release();
      await outcomeIs(page, INGESTOR_REFUSED);
      assert.strictEqual(await where(page, outcome), '', 'the ingestor\'s refusal');
      assert.strictEqual(await said(page, /could not be saved/), 1, 'said once, not twice');
      assert.strictEqual((await page.textContent(status)).trim(), '');
      assert(await page.isVisible(`${card(NEW)} [data-testid="account-succession-sheet"]`), 'the sheet is open after the redraw');
      assert.strictEqual((await page.textContent(`${card(NEW)} [data-testid="account-succession-confirm-text"]`)).trim(), 'Mast-New replaces Mast-Old. Only you see this.');
      assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')), 'account-succession-confirm');
      assert(!rec.saved, 'nothing saved');
      await shot(page, `succession-6-ingestor-refused-${size.width}x${size.height}-${theme}`);
      await tap(`${card(NEW)} [data-testid="account-succession-back"]`);
      assert(await page.isChecked(`${card(NEW)} [data-pubkey="${OLD}"] input`), 'the choice is kept');
      await tap(`${card(NEW)} [data-testid="account-succession-next"]`);
    });

    await step(`${tag}: a failed request shows under Confirm, in view`, async () => {
      rec.ingestorError = '';
      rec.fail500 = true;
      await tap(`${card(NEW)} [data-testid="account-succession-confirm"]`);
      await outcomeIs(page, 'This could not be saved. Try again.');
      assert.strictEqual(await where(page, outcome), '', 'the failure');
      assert.strictEqual(await said(page, /could not be saved/), 1);
      await noSideScroll(page);
      assert.deepStrictEqual(errors, []);
    });
    await ctx.close();
  }

  // Review F6 (PR#2008): Escape goes one step back and gives focus back.
  {
    const { ctx } = await newCtx('light', { width: 1280, height: 800 });
    const page = await ctx.newPage();
    await step('1280x800: Escape goes from the confirmation to the choice, then closes, focus back each time', async () => {
      await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(card(NEW), { timeout: 15000 });
      await page.click(`${card(NEW)} [data-testid="account-owner-toggle"]`);
      await page.click(`${card(NEW)} [data-testid="account-succession-start"]`);
      await page.click(`${card(NEW)} [data-pubkey="${ROOM}"]`);
      await page.click(`${card(NEW)} [data-testid="account-succession-next"]`);
      await page.keyboard.press('Escape');
      await page.waitForSelector(`${card(NEW)} [data-testid="account-succession-option"]`, { timeout: 5000 });
      assert(await page.isChecked(`${card(NEW)} [data-pubkey="${ROOM}"] input`), 'the choice is kept');
      assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.value), ROOM, 'focus on the choice');
      await page.keyboard.press('Escape');
      assert(await page.isHidden(`${card(NEW)} [data-testid="account-succession-sheet"]`), 'closed');
      assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')), 'account-succession-start');
      assert.strictEqual(await page.getAttribute(`${card(NEW)} [data-testid="account-owner-toggle"]`, 'aria-expanded'), 'true', 'the row stays open');
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
