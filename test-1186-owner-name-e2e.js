/**
 * E2E (#1186 M2): the account page's "Show my name on the public owner
 * list" opt-in and the Analytics Owners tab, against a running server with
 * the CI fixture.
 *
 * The CI server runs with owner accounts off, so the account API and GET
 * /api/analytics/owners are answered with Playwright in the server's
 * shapes, as in test-1114-m2-owners-tab-e2e.js: POST /api/account/profile
 * is 202 queued (400 for an opt-in without a name, as the server), applied
 * on the second poll of GET /api/account/requests/{id}; the owner list
 * names the owner by the server's rule (the display name with the opt-in,
 * else the contact). The rule itself, and that a display name is never
 * served without the opt-in, are pinned on the server by
 * TestOwnerName1186_*.
 *
 * At 375x560 (touch, real taps) and 1280x800, light and dark:
 *   1. the box sits under the name with its one-line explanation, unticked,
 *      inside the screen, a 44 px target on touch, no sideways scroll;
 *   2. clearing the name disables (and unticks) the box; typing enables it;
 *   3. ticking posts {displayName, showNamePublic: true}, says it is saved
 *      only once the write is applied, and the Owners tab shows the name;
 *   4. unticking posts showNamePublic: false and the Owners tab falls back
 *      to the contact;
 *   5. an account without a name gets a disabled box; naming it and ticking
 *      saves both at once;
 *   6. a failed save puts the box back (an HTTP 500 on the POST, and the
 *      ingestor's status "error", whose reason is shown); a write the poll
 *      cannot confirm keeps the tick and says it may still be saved
 *      (review PR#1193 #1, #6);
 *   7. a save started with Space on the focused box gives focus back to
 *      the box once saved, and puts it on the status line when the save
 *      failed and the box went back (#1190 rule; PR#1193 focus fix).
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1186-owner-name-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const HILL = '11'.repeat(32);
const BOX = '[data-testid="account-show-name-public"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (url) => new URL(url).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

// owners is GET /api/analytics/owners for st, in the server's shape
// (OwnerAnalyticsResponse): one listed owner, named by the #1186 rule.
function owners(st) {
  const name = st.applied.showNamePublic && st.applied.displayName ? st.applied.displayName : st.contact;
  const zero = { activeRepeaters: 0, ownedActiveRepeaters: 0, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 0, ownedNotActive: 0 };
  const win = { newLinks: 0, linkEdits: 0, advertEdits: 0 };
  return {
    enabled: true,
    totals: { owners: 1, linkedNodes: 1, links: 1, publicOwners: 1, publicLinks: 1 },
    tiers: { verifiedLinks: 1, selfReportedLinks: 0, nodesWithVerified: 1, nodesSelfReportedOnly: 0 },
    methods: [{ method: 'manual', links: 1 }, { method: 'admin_login', links: 0 }],
    ownersPerNode: { one: 1, two: 0, threeToFive: 0 },
    coverage: { overall: zero, layers: [] },
    completeness: { ownedNodes: 1, withStation: 1, hardware: 0, antenna: 0, height: 0, txPower: 0, power: 0, directionalAntennas: 0, direction: 0, nodesWithPhotos: 0, approvedPhotos: 0, unownedWithStation: 0 },
    activity: { last7d: win, last30d: win },
    owners: { total: 1, named: name ? 1 : 0, anonymous: name ? 0 : 1, sort: 'nodes', offset: 0, limit: 50,
      rows: [{ name, anonymous: !name, nodeCount: 1, nodes: [{ pubkey: HILL, name: 'Hilltop', role: 'repeater', tier: 'verified' }] }] },
    generatedAt: '2026-12-05T00:00:00Z',
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1186 M2 owner name opt-in against ${BASE} ===\n`);

  // newCtx routes the account API and the owners endpoint over st.
  async function newCtx(o, st) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch });
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners', (r) => json(r, 200, owners(st)));
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(pathOf(u)), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: 1 });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') {
        return json(r, 200, {
          displayName: st.applied.displayName || undefined, showNamePublic: st.applied.showNamePublic,
          identityPrefix: 'a1b2c3d4', identityName: 'Anna T-Echo', signedInAt: Date.now(),
          identities: [], myNodes: [], limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30, maxIdentities: 4 },
          links: [{ pubkey: HILL, name: 'Hilltop', role: 'repeater', linkId: '1'.padStart(32, '0'), tier: 'verified', method: 'manual',
            linkedAt: Date.UTC(2026, 10, 1), showPublic: true, showPublicConsent: 1, objectionOpen: false, coOwners: [] }],
          notices: [], unreadNotices: 0,
        });
      }
      if (p === '/api/account/profile' && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        st.posts.push(body);
        if (st.failPost) return json(r, st.failPost, { error: 'internal error' });
        const name = String(body.displayName || '').trim();
        if (body.showNamePublic === true && !name) return json(r, 400, { error: 'set a display name to show it on the owner list' });
        const id = 'f0000000000011' + String(st.posts.length).padStart(2, '0');
        st.queued[id] = { polls: 0, result: st.result, apply: () => {
          st.applied.displayName = name;
          if (!name) st.applied.showNamePublic = false;
          else if (typeof body.showNamePublic === 'boolean') st.applied.showNamePublic = body.showNamePublic;
        } };
        return json(r, 202, { requestId: id });
      }
      const q = /^\/api\/account\/requests\/([0-9a-f]{16})$/.exec(p);
      if (q && st.queued[q[1]]) {
        const x = st.queued[q[1]];
        if (++x.polls < 2) return json(r, 200, { status: 'queued' });
        if (x.result === 'error') return json(r, 200, { status: 'error', error: 'account not found' });
        if (x.result === 'gone') return json(r, 404, { error: 'Not found' });
        if (!x.applied) { x.applied = true; x.apply(); }
        return json(r, 200, { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    await ctx.addInitScript((theme) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme);
    return ctx;
  }
  const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); } };
  const status = (page) => page.$eval('#acctStatus', (e) => e.textContent);
  const press = (page, touch, sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
  const ownerName = async (page) => {
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.own-an-owner .own-an-owner-name', { timeout: 15000 });
    return page.$eval('.own-an-owner .own-an-owner-name', (e) => e.textContent.trim());
  };
  const openAccount = async (page) => {
    // #1762: the name sits in the Display name row; its link opens it.
    await page.goto(BASE + '/#/account?tab=name', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(BOX, { state: 'attached', timeout: 15000 });
  };
  const savedWith = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector('#acctStatus') || {}).textContent || ''), re.source, { timeout: 20000 });

  const views = [
    { tag: '375x560', viewport: { width: 375, height: 560 }, touch: true },
    { tag: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
  ];
  for (const v of views) {
    for (const theme of ['light', 'dark']) {
      await step(v.tag + ' ' + theme + ': tick shows the name on the Owners tab, untick falls back to the contact', async () => {
        const st = { applied: { displayName: 'Anna', showNamePublic: false }, contact: 'Borup', posts: [], queued: {} };
        const ctx = await newCtx({ viewport: v.viewport, touch: v.touch, theme }, st);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));

        assert(await ownerName(page) === 'Borup', 'before: the owner is not named by the contact');
        await openAccount(page);
        // 1. Next to the name, unticked, with its explanation, inside the screen.
        assert(!(await page.isChecked(BOX)) && !(await page.isDisabled(BOX)), 'the box is ticked or disabled at the start');
        const label = await page.$eval('.acct-profile label.acct-check', (l) => l.textContent.trim());
        assert(label === 'Show my name on the public owner list', 'label: ' + label);
        const hint = await page.$eval('#acctNamePublicHint', (e) => e.textContent);
        assert(/^Off by default\./.test(hint), 'hint: ' + hint);
        assert(await page.$eval('#acctName', (e) => e.placeholder) === 'Optional', 'the placeholder still says the name is never public');
        await page.$eval('.acct-profile', (e) => e.scrollIntoView({ block: 'center' }));
        const box = await page.$eval('.acct-profile label.acct-check', (l) => { const b = l.getBoundingClientRect(); return { left: b.left, right: b.right, height: b.height }; });
        assert(box.left >= 0 && box.right <= v.viewport.width + 0.5, 'the label leaves the screen: ' + JSON.stringify(box));
        if (v.touch) assert(box.height >= 44, 'the label is a ' + box.height + ' px target');
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert(sideways <= 1, 'the page scrolls sideways by ' + sideways);
        await shot(page, '1186-account-' + v.tag + '-' + theme);

        // 2. No name, no box.
        await page.fill('#acctName', '');
        assert(await page.isDisabled(BOX), 'the box is enabled without a name');
        await page.fill('#acctName', 'Anna');
        assert(!(await page.isDisabled(BOX)), 'the box stays disabled with a name');

        // 3. Tick: saved once applied, and the Owners tab shows the name.
        await press(page, v.touch, '.acct-profile label.acct-check');
        await savedWith(page, /Saved\. Your name is shown on the public owner list\./);
        assert(await page.isChecked(BOX) && !(await page.isDisabled(BOX)), 'the box is not ticked and usable after the save');
        assert(JSON.stringify(st.posts[0]) === JSON.stringify({ displayName: 'Anna', showNamePublic: true }), 'tick body ' + JSON.stringify(st.posts[0]));
        assert(st.applied.showNamePublic === true, 'the write was not applied before "Saved"');
        await shot(page, '1186-account-ticked-' + v.tag + '-' + theme);
        assert(await ownerName(page) === 'Anna', 'the Owners tab does not show the opted-in name');
        await shot(page, '1186-owners-named-' + v.tag + '-' + theme);

        // 4. Untick: the Owners tab falls back to the contact.
        await openAccount(page);
        assert(await page.isChecked(BOX), 'the account page forgot the opt-in');
        await press(page, v.touch, '.acct-profile label.acct-check');
        await savedWith(page, /Saved\. Your name is not shown publicly\./);
        assert(!(await page.isChecked(BOX)), 'the box is still ticked');
        assert(JSON.stringify(st.posts[1]) === JSON.stringify({ displayName: 'Anna', showNamePublic: false }), 'untick body ' + JSON.stringify(st.posts[1]));
        assert(await ownerName(page) === 'Borup', 'the Owners tab still shows the name after the opt-out');
        assert(st.posts.length === 2, st.posts.length + ' profile writes');
        assert(errors.length === 0, errors.join('; '));
        await ctx.close();
      });
    }
  }

  await step('375x560 light: no name, the box is disabled; naming it and ticking saves both', async () => {
    const st = { applied: { displayName: '', showNamePublic: false }, contact: '', posts: [], queued: {} };
    const ctx = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light' }, st);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    assert(await ownerName(page) === 'Anonymous owner', 'before: not anonymous');
    await openAccount(page);
    assert(await page.isDisabled(BOX) && !(await page.isChecked(BOX)), 'the box is usable without a name');
    await page.fill('#acctName', '  Bea  ');
    await tapWhenSettled(page, '.acct-profile label.acct-check');
    await savedWith(page, /Saved\. Your name is shown on the public owner list\./);
    assert(JSON.stringify(st.posts) === JSON.stringify([{ displayName: 'Bea', showNamePublic: true }]), 'body ' + JSON.stringify(st.posts));
    assert(await ownerName(page) === 'Bea', 'the Owners tab does not show the new name');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  for (const v of [{ tag: '375x560', viewport: { width: 375, height: 560 }, touch: true, theme: 'light' },
    { tag: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, theme: 'dark' }]) {
    await step(v.tag + ' ' + v.theme + ': a failed save puts the box back; an unconfirmed one keeps it and says so', async () => {
      const st = { applied: { displayName: 'Anna', showNamePublic: false }, contact: 'Borup', posts: [], queued: {} };
      const ctx = await newCtx(v, st);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await openAccount(page);
      await page.$eval('.acct-profile', (e) => e.scrollIntoView({ block: 'center' }));
      const settled = async (what) => {
        await page.waitForFunction(() => !document.querySelector('#acctName').disabled && !/Saving/.test(document.querySelector('#acctStatus').textContent), null, { timeout: 20000 });
        assert(!(await page.isDisabled(BOX)), what + ': the box is left disabled');
      };

      // An HTTP 500 on the POST.
      st.failPost = 500;
      await press(page, v.touch, '.acct-profile label.acct-check');
      await settled('500');
      assert(!(await page.isChecked(BOX)), 'after a 500 the box stays ticked');
      assert(await status(page) === 'Could not save the name.', '500 status: ' + await status(page));

      // The ingestor refuses it: its reason, and the box goes back.
      st.failPost = 0;
      st.result = 'error';
      await press(page, v.touch, '.acct-profile label.acct-check');
      await savedWith(page, /^Could not save the name: account not found\.$/);
      await settled('error');
      assert(!(await page.isChecked(BOX)), 'after the ingestor refused it the box stays ticked');
      await shot(page, '1186-account-refused-' + v.tag + '-' + v.theme);

      // Not confirmed: the write may still be applied, so the tick stays.
      st.result = 'gone';
      await press(page, v.touch, '.acct-profile label.acct-check');
      await savedWith(page, /^Not confirmed yet: the name may still be saved\. Reload the page in a moment\.$/);
      await settled('gone');
      assert(await page.isChecked(BOX), 'an unconfirmed save took the tick back');
      assert(await page.$eval('#acctStatus', (e) => e.getAttribute('data-kind')) === 'warn', 'not a warning');
      await shot(page, '1186-account-unconfirmed-' + v.tag + '-' + v.theme);
      assert(st.posts.length === 3 && st.posts.every((b) => b.showNamePublic === true), 'bodies ' + JSON.stringify(st.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // The save disables the box, the name and Save, which drops focus to
  // <body>; once it settles focus goes back to the box that started it, or
  // onto the status line when the save failed and the box went back
  // (#1190 rule, as account-identities.js; review PR#1193 focus).
  for (const v of [{ tag: '375x560', viewport: { width: 375, height: 560 }, touch: true, theme: 'light' },
    { tag: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, theme: 'dark' }]) {
    await step(v.tag + ' ' + v.theme + ': Space on the box keeps focus on it when saved, on the status line when it fails', async () => {
      const st = { applied: { displayName: 'Anna', showNamePublic: false }, contact: 'Borup', posts: [], queued: {} };
      const ctx = await newCtx(v, st);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await openAccount(page);
      await page.$eval('.acct-profile', (e) => e.scrollIntoView({ block: 'center' }));
      // spaceAndSettle ticks or unticks the focused box with Space and
      // returns where focus is at the moment the save settled (in the
      // same task as the status change), plus the status text.
      const spaceAndSettle = async () => {
        await page.focus(BOX);
        assert(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'acctNamePublic', 'the box did not take focus');
        await page.keyboard.press('Space');
        await page.waitForFunction(() => /Saving/.test(document.querySelector('#acctStatus').textContent), null, { timeout: 5000 });
        const h = await page.waitForFunction(() => {
          const s = document.querySelector('#acctStatus');
          if (document.querySelector('#acctName').disabled || /Saving/.test(s.textContent)) return null;
          const a = document.activeElement;
          return { focus: a === document.body ? 'body' : (a && (a.id || a.tagName)) || 'none', status: s.textContent };
        }, null, { timeout: 20000 });
        return h.jsonValue();
      };

      let r = await spaceAndSettle();
      assert(/^Saved\./.test(r.status), 'tick status: ' + r.status);
      assert(r.focus === 'acctNamePublic', 'after "Saved." focus is on ' + r.focus + ', not the box');
      assert(await page.isChecked(BOX), 'Space did not tick the box');

      st.failPost = 500;
      r = await spaceAndSettle();
      assert(r.status === 'Could not save the name.', '500 status: ' + r.status);
      assert(r.focus === 'acctStatus', 'after a 500 focus is on ' + r.focus + ', not the status line');
      assert(await page.isChecked(BOX), 'the 500 did not put the box back');

      st.failPost = 0;
      st.result = 'error';
      r = await spaceAndSettle();
      assert(r.status === 'Could not save the name: account not found.', 'refused status: ' + r.status);
      assert(r.focus === 'acctStatus', 'after a refusal focus is on ' + r.focus + ', not the status line');
      assert(await page.isChecked(BOX), 'the refusal did not put the box back');
      await shot(page, '1186-account-focus-refused-' + v.tag + '-' + v.theme);
      assert(st.posts.length === 3 && st.posts[0].showNamePublic === true && st.posts[1].showNamePublic === false, 'bodies ' + JSON.stringify(st.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
