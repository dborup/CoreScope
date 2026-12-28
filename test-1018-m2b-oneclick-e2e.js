/**
 * E2E (#1018 M2b): one-click linking of a repeater or room server from the
 * account page by an admin login (owner decision 2026-12-02: a successful
 * ADMIN login is the proof, self-reported; nothing on the node changes),
 * through #1070's REAL public/companion-link.js (M1b), which index.html
 * loads, and a fake companion (tests/fake-companion.js) that follows the
 * firmware frame for frame behind fake navigator.serial /
 * navigator.bluetooth APIs: the real module frames the bytes, opens the
 * "picker" and maps its errors.
 *
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts_links.go; nothing is
 * written anywhere and no radio is involved. Real taps (tapWhenSettled) at
 * 375x560 in light (USB) and 360x640 in dark (Bluetooth), and mouse clicks
 * at 1280x900.
 *
 * Asserts:
 *   1. the section "Link with Bluetooth or USB" sits next to the manual
 *      flow, offers the repeaters and rooms of My nodes the account does not
 *      own yet (a self-reported one is left out), and warns as you type a
 *      password over 15 bytes;
 *   2. a blank password and the factory `password` are refused before the
 *      picker opens: "Change the node's admin password first", a link to
 *      the guide, scrolled into view clear of the bottom nav, no frame, no
 *      request;
 *   3. Link over USB / Bluetooth: one picker of that kind; the companion's
 *      clock is set when it is behind; login, logout and link reach Done in
 *      order; only frames 5, 6, 26, 29 are written (no CLI line, no message
 *      sync); the link request is POST /api/account/admin-login-links
 *      {pubkey, perms: 3, fwLevel: 2} and nothing else; the page waits for
 *      GET /api/account/requests/{id} to say done; Done shows the owner row
 *      with the badge "Admin login" and, open, "(self-reported)" (#1617);
 *   4. the password never appears in a request (URL, body, headers), in
 *      localStorage or sessionStorage, or in the URL;
 *   5. the owner's second attempt: MeshView refuses the first run (409),
 *      and a second run right after, on a companion that restarts its clock
 *      at every connect, logs in and links;
 *   6. no answer to the login says "wrong password, or … out of reach" and
 *      asks MeshView nothing; a guest login logs out and asks nothing; the
 *      ingestor's refusal is shown with its reason;
 *   7. a browser without Bluetooth and Serial gets one line and the manual
 *      flow; without the transport module (companion-link.js served empty)
 *      the section is not there at all; a closed picker shows nothing and
 *      keeps the form; a busy USB port shows CompanionLink.errorText;
 *   8. controls at least 44 px, nothing scrolls sideways.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1018-m2b-oneclick-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const ID_PK = 'a1b2c3d4' + 'e5'.repeat(28);
const HILL = '1a2b3c4d5e6f' + '77'.repeat(26);
const CLUB = '22'.repeat(32);
const MINE = '33'.repeat(32);
const RID = 'abcdef0123456789';
const PW = 'Hill-top-91';
const FAKE_SRC = fs.readFileSync(path.join(__dirname, 'tests', 'fake-companion.js'), 'utf8');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

function link(pk, name, role, tier) {
  return { pubkey: pk, name, role, linkId: pk.slice(0, 32), tier, method: tier === 'verified' ? 'manual' : 'admin_login',
    linkedAt: Date.now(), showPublic: false, objectionOpen: false, coOwners: [] };
}

function accountBody(rec) {
  const links = [link(MINE, 'My mast', 'repeater', 'self_reported')];
  rec.linked.forEach((pk) => links.push(link(pk, pk === HILL ? 'Hilltop' : 'Club room', pk === HILL ? 'repeater' : 'room', 'self_reported')));
  return {
    identityPrefix: ID_PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(),
    myNodes: [
      { pubkey: HILL, name: 'Hilltop', role: 'repeater', addedAt: 1 },
      { pubkey: CLUB, name: 'Club room', role: 'room', addedAt: 2 },
      { pubkey: MINE, name: 'My mast', role: 'repeater', addedAt: 3 },
    ],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links,
    notices: [],
    unreadNotices: 0,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1018 M2b one-click link (admin login) against ${BASE} ===\n`);

  // newCtx: the account API in route handlers, the fake companion behind
  // the browser's serial/bluetooth APIs in the page. cfg: { module (false:
  // no companion-link.js), kinds (the APIs the browser has; default both),
  // pickerErrors ('cancel' | 'busy', one per picker), fake: FakeCompanion
  // options, post: [status, …] the answers to the link requests in turn
  // (default 202), applied: the write's final status (default done) }.
  async function newCtx(theme, viewport, cfg) {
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
    if (cfg.module === false) await ctx.route('**/companion-link.js*', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
    await ctx.addInitScript({ content: FAKE_SRC });
    await ctx.addInitScript((c) => {
      const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
      const o = Object.assign({ clock, nodeKey: c.node, adminPassword: c.pw }, c.fake || {});
      if (o.rtcS === 'boot') o.rtcS = window.FakeCompanion.VOLATILE_RTC_BOOT;
      window.__fake = window.FakeCompanion.create(o);
      window.__pickers = [];
      const apis = window.FakeCompanion.browserApis(window.__fake, { errors: c.pickerErrors || [], onPicker: (k) => window.__pickers.push(k) });
      for (const k of ['bluetooth', 'serial']) {
        try { delete navigator[k]; } catch (_) {}
        if (c.kinds.includes(k)) Object.defineProperty(Navigator.prototype, k, { get: () => apis[k], configurable: true });
        else { try { delete Navigator.prototype[k]; } catch (_) {} }
      }
    }, Object.assign({ node: HILL, kinds: ['bluetooth', 'serial'], pw: PW }, cfg));
    const rec = { posts: [], linked: [], requests: [], polls: 0, answers: (cfg.post || []).slice(), pending: null };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') return json(r, 200, accountBody(rec));
      if (p === '/api/account/admin-login-links' && m === 'POST') {
        const st = rec.answers.length ? rec.answers.shift() : 202;
        if (st !== 202) return json(r, st, { error: 'this node already has the maximum number of owners: an owner can leave, or ask the administrator' });
        rec.polls = 0;
        rec.pending = body.pubkey;
        return json(r, 202, { requestId: RID });
      }
      if (p === '/api/account/requests/' + RID) {
        rec.polls++;
        if (rec.polls === 1) return json(r, 200, { status: 'queued' });
        if (cfg.applied) return json(r, 200, cfg.applied);
        if (rec.pending && !rec.linked.includes(rec.pending)) rec.linked.push(rec.pending);
        return json(r, 200, { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    ctx.on('request', (req) => rec.requests.push({ url: req.url(), body: req.postData() || '', headers: JSON.stringify(req.headers()) }));
    return { ctx, rec };
  }

  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function smallControls(page, scope) {
    return page.evaluate((sel) => [...document.querySelectorAll(sel + ' button, ' + sel + ' a, ' + sel + ' input, ' + sel + ' select')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => (b.textContent || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 40)), scope);
  }
  // inView: every element of sel is the topmost element at its own
  // corners, so it is on screen and not under the fixed bars.
  async function inView(page, sels) {
    return page.evaluate((list) => list.map((sel) => {
      const e = document.querySelector(sel);
      const r = e.getBoundingClientRect();
      return [[r.left + 2, r.top + 2], [r.right - 2, r.bottom - 2]].every(([x, y]) => e.contains(document.elementFromPoint(x, y)));
    }), sels);
  }
  // tapAtTheBottom: a finger that scrolled only until the control showed:
  // the control is left just above the bottom nav (or the window's bottom
  // edge), then tapped there (review PR#1067 F3: the line under it was
  // then hidden by the nav). tapWhenSettled centres the control instead.
  async function tapAtTheBottom(page, sel, phone) {
    const pt = await page.evaluate((q) => {
      const b = document.querySelector(q);
      let sc = b.parentElement;
      while (sc && !(sc.scrollHeight > sc.clientHeight && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
      sc = sc || document.scrollingElement;
      const nav = document.querySelector('.bottom-nav');
      const navTop = nav && nav.getBoundingClientRect().height ? nav.getBoundingClientRect().top : window.innerHeight;
      sc.scrollTop += b.getBoundingClientRect().bottom - (navTop - 6);
      const r = b.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return b.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    }, sel);
    assert(pt, 'the control is not tappable at the bottom');
    if (phone) await page.touchscreen.tap(pt.x, pt.y); else await page.mouse.click(pt.x, pt.y);
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  // #1617: one-click linking sits in "Link a node", which is closed while
  // the account owns a node: open it with a real tap (a click on desktop).
  async function openLinkPanel(page) {
    const toggle = '[data-testid="account-link-toggle"]';
    await page.waitForSelector(toggle, { timeout: 15000 });
    if (await page.getAttribute(toggle, 'aria-expanded') !== 'true') {
      const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
      if (touch) await tapWhenSettled(page, toggle); else await page.click(toggle);
    }
    assert(await page.getAttribute(toggle, 'aria-expanded') === 'true', '"Link a node" did not open');
  }
  async function openLinks(page) {
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await openLinkPanel(page);
    await page.waitForSelector('[data-testid="account-oneclick"]', { timeout: 15000 });
  }
  function statusText(page) { return page.locator('[data-testid="account-oneclick-status"]').textContent(); }
  async function waitFinished(page, ms) {
    await page.waitForSelector('[data-testid="account-oneclick-done"]', { timeout: ms || 60000 });
  }
  // ui: real taps on a phone, mouse clicks on a desktop.
  function ui(page, phone) {
    return {
      tap: (sel) => (phone ? tapWhenSettled(page, sel) : page.click(sel)),
      async type(sel, text) {
        if (phone) await tapWhenSettled(page, sel); else await page.click(sel);
        await page.fill(sel, text);
      },
    };
  }
  const PWSEL = '[data-testid="account-oneclick-password"]';
  const fakeState = (page) => page.evaluate(() => ({ codes: window.__fake.state.sent.map((s) => s.code), logins: window.__fake.state.logins,
    clockSets: window.__fake.state.clockSets, pickers: window.__pickers }));

  const RUNS = [
    { theme: 'light', vp: { width: 375, height: 560 }, kind: 'serial', fake: { companionAheadS: -3600 } },
    { theme: 'dark', vp: { width: 360, height: 640 }, kind: 'bluetooth', fake: {} },
    { theme: 'light', vp: { width: 1280, height: 900 }, kind: 'bluetooth', fake: { companionAheadS: -90 } },
  ];
  for (const run of RUNS) {
    const phone = run.vp.width < 600;
    const label = `${run.vp.width}x${run.vp.height} ${run.theme}`;
    const KIND = run.kind === 'serial' ? 'USB' : 'Bluetooth';
    const START = `[data-testid="account-oneclick-start-${run.kind}"]`;
    const { ctx, rec } = await newCtx(run.theme, run.vp, { fake: run.fake });
    const page = await ctx.newPage();
    const u = ui(page, phone);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await step(`${label}: the one-click section sits next to the manual flow and offers only nodes not owned yet`, async () => {
      await openLinks(page);
      const sec = page.locator('[data-testid="account-oneclick"]');
      assert(/Link with Bluetooth or USB/.test(await sec.textContent()), 'heading');
      assert(/self-reported/.test(await sec.textContent()) && /Nothing on the node is changed/.test(await sec.textContent()), 'says what it is');
      assert(await page.locator('[data-testid="account-link-flow"]').count() === 1, 'the manual flow stays');
      const opts = await page.locator('[data-testid="account-oneclick-node"] option').allTextContents();
      assert(opts.join(' | ') === 'Hilltop (repeater) | Club room (room)', 'options: ' + opts.join(' | '));
      const buttons = await sec.locator('button[data-kind]').allTextContents();
      assert(buttons.join('|') === 'Link over Bluetooth|Link over USB', 'one button per transport: ' + buttons.join('|'));
      await u.type(PWSEL, 'æøæøæøæøx');
      const warn = page.locator('[data-testid="account-oneclick-password-warn"]');
      assert(await warn.isVisible() && /15 bytes/.test(await warn.textContent()), 'the 15-byte warning');
      await page.fill(PWSEL, 'short');
      assert(!(await warn.isVisible()), 'gone at 5 bytes');
      await noSideScroll(page);
      const small = await smallControls(page, '[data-testid="account-oneclick"]');
      assert(!small.length, 'controls under 44 px: ' + small.join(', '));
    });

    await step(`${label}: a blank password and the factory "password" are refused before the picker opens`, async () => {
      const line = page.locator(`[data-testid="account-oneclick-start-status"]`);
      for (const pw of ['', 'password']) {
        await page.fill(PWSEL, pw);
        await tapAtTheBottom(page, START, phone);
        await page.waitForFunction(() => /admin password first/.test(document.querySelector('[data-testid="account-oneclick-start-status"]').textContent), null, { timeout: 5000 });
        const t = await line.textContent();
        assert(/^Change the node’s admin password first\./.test(t), 'text: ' + t);
        assert(await line.getAttribute('data-kind') === 'error', 'shown as an error');
        assert(/github\.com\/meshcore-dev\/MeshCore/.test(await line.locator('a').getAttribute('href')), 'links to the guide');
        // Review PR#1067 F3: the refusal and its guide link are scrolled
        // into view, clear of the bottom nav, like the result panel.
        await page.waitForTimeout(300);
        const seen = await inView(page, ['[data-testid="account-oneclick-start-status"]']);
        assert(seen[0], `the refusal of "${pw}" is out of view`);
      }
      if (run.theme === 'dark') await shot(page, `oneclick-1-default-password-${run.theme}`);
      const fs0 = await fakeState(page);
      assert(!fs0.pickers.length && !fs0.codes.length, 'picker or frames: ' + JSON.stringify(fs0));
      assert(!rec.posts.length, 'requests: ' + JSON.stringify(rec.posts));
      // The new control is the guide link (the button just tapped is still
      // pressed, scaled by .btn:active, so it is measured in the first step).
      const small = await smallControls(page, '[data-testid="account-oneclick-start-status"]');
      assert(!small.length, 'controls under 44 px: ' + small.join(', '));
      await noSideScroll(page);
    });

    await step(`${label}: Link over ${KIND} — clock, admin login, logout, POST {pubkey, perms, fwLevel}, wait for done, owner card`, async () => {
      await u.type(PWSEL, PW);
      assert(await page.locator('[data-testid="account-oneclick-start-status"]').textContent() === '', 'a new password clears the refusal');
      if (!phone) await shot(page, `oneclick-2-form-desktop`);
      const pwField = await page.$(PWSEL);
      await u.tap(START);
      await page.waitForSelector('[data-testid="account-oneclick-steps"]', { timeout: 5000 });
      // Review PR#1067 N2: the field the password was typed in is cleared
      // at the tap (the form is then taken off the page).
      assert(await pwField.evaluate((e) => e.value) === '', 'the password field kept the password');
      if (run.theme === 'light' && phone) await shot(page, `oneclick-3-progress-${run.theme}`);
      await waitFinished(page);
      const st = await statusText(page);
      assert(/^Linked\. You are an owner of this node by admin login \(self-reported\)\.$/.test(st), 'status: ' + st);
      const states = await page.$$eval('[data-testid="account-oneclick-steps"] li', (ls) => ls.map((l) => l.getAttribute('data-step') + ':' + l.getAttribute('data-state')));
      assert(states.join() === 'login:done,logout:done,link:done', 'steps: ' + states.join());
      const f = await fakeState(page);
      const want = run.fake.companionAheadS < 0 ? [5, 6, 26, 29] : [5, 26, 29];
      assert(f.codes.join() === want.join(), 'frames: ' + f.codes.join());
      if (run.fake.companionAheadS < 0) assert(f.clockSets.length === 1 && f.clockSets[0].ok, 'the clock was set: ' + JSON.stringify(f.clockSets));
      assert(JSON.stringify(f.pickers) === JSON.stringify([run.kind]), 'one picker, of the tapped kind: ' + f.pickers);
      const posts = rec.posts.filter((x) => x.m === 'POST');
      assert(posts.length === 1 && posts[0].p === '/api/account/admin-login-links' &&
        JSON.stringify(posts[0].body) === JSON.stringify({ pubkey: HILL, perms: 3, fwLevel: 2 }), 'posted: ' + JSON.stringify(posts));
      assert(rec.polls >= 2, 'waited for the write: ' + rec.polls);
      // The result and Done are on screen, not under the fixed bars: each is
      // the topmost element at its own corners.
      const onScreen = await inView(page, ['[data-testid="account-oneclick-status"]', '[data-testid="account-oneclick-done"]']);
      assert(onScreen.every(Boolean), 'the result or Done is out of view: ' + onScreen);
      await shot(page, `oneclick-4-linked-${phone ? run.theme : 'desktop'}`);
      await noSideScroll(page);
      await u.tap('[data-testid="account-oneclick-done"]');
      await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="account-owner-card"]')].some((c) => /Hilltop/.test(c.textContent)), null, { timeout: 10000 });
      const card = page.locator('[data-testid="account-owner-card"]', { hasText: 'Hilltop' });
      // #1617: the closed row's badge is the short "Admin login"; the open
      // row says the companion reported the login itself (self-reported).
      assert((await card.locator('.acct-tier').textContent()) === 'Admin login', 'badge: ' + await card.locator('.acct-tier').textContent());
      assert(/companion reported the login itself.*\(self-reported\)/.test(await card.textContent()) && !/Verified owner/.test(await card.textContent()), 'card: ' + await card.textContent());
      const opts = await page.locator('[data-testid="account-oneclick-node"] option').allTextContents();
      assert(opts.join(' | ') === 'Club room (room)', 'Hilltop is no longer offered: ' + opts.join(' | '));
      const leak = rec.requests.filter((r) => (r.url + r.body + r.headers).includes(PW));
      assert(!leak.length, 'the password reached a request: ' + leak.map((r) => r.url).join(', '));
      const kept = await page.evaluate(() => JSON.stringify(Object.assign({}, localStorage)) + JSON.stringify(Object.assign({}, sessionStorage)) + location.href);
      assert(!kept.includes(PW), 'the password was stored or put in the URL');
      assert(!/oneclick-restore/.test(kept), 'a restore record');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });
    await ctx.close();
  }

  {
    // The owner's second attempt: the first run is refused by MeshView; the
    // next run right after, on a USB companion that restarts its clock at
    // every connect (VolatileRTCClock, 15 May 2024), still logs in.
    const { ctx, rec } = await newCtx('light', { width: 375, height: 560 }, { kinds: ['serial'], post: [409], fake: { rtcS: 'boot', rebootOnConnect: true } });
    const page = await ctx.newPage();
    const u = ui(page, true);
    await step('375x560: refused by MeshView (409), then a second run right after on a companion that restarts its clock — logs in and links', async () => {
      await openLinks(page);
      await u.type(PWSEL, PW);
      await u.tap('[data-testid="account-oneclick-start-serial"]');
      await waitFinished(page);
      const st1 = await statusText(page);
      assert(/^You logged in as admin, but MeshView did not link the node: this node already has the maximum number of owners/.test(st1), 'status: ' + st1);
      await shot(page, 'oneclick-5-refused-light');
      await u.tap('[data-testid="account-oneclick-done"]');
      await page.waitForSelector(PWSEL, { timeout: 10000 });
      await u.type(PWSEL, PW);
      await u.tap('[data-testid="account-oneclick-start-serial"]');
      await waitFinished(page);
      const st2 = await statusText(page);
      assert(/^Linked\./.test(st2), 'second run: ' + st2);
      const f = await fakeState(page);
      assert(f.logins.length === 2 && f.logins.every((l) => l.answered), 'logins: ' + JSON.stringify(f.logins));
      assert(f.clockSets.length === 2 && f.clockSets.every((x) => x.ok), 'the clock was set after each boot: ' + JSON.stringify(f.clockSets));
      assert(rec.posts.filter((x) => x.p === '/api/account/admin-login-links').length === 2, 'two link requests');
    });
    await ctx.close();
  }

  {
    const { ctx, rec } = await newCtx('dark', { width: 375, height: 560 }, { fake: { adminPassword: 'other', guestPassword: 'guest-pw' } });
    const page = await ctx.newPage();
    const u = ui(page, true);
    await step('375x560 dark: no answer → "wrong password, or out of reach"; a guest login logs out; MeshView is asked nothing', async () => {
      await openLinks(page);
      await u.type(PWSEL, 'wrong-one');
      await u.tap('[data-testid="account-oneclick-start-bluetooth"]');
      await waitFinished(page, 40000);
      const st = await statusText(page);
      assert(/No answer from the node: wrong password, or the node is out of reach/.test(st), 'status: ' + st);
      await shot(page, 'oneclick-6-no-answer-dark');
      await u.tap('[data-testid="account-oneclick-done"]');
      await page.waitForSelector(PWSEL, { timeout: 10000 });
      await u.type(PWSEL, 'guest-pw');
      await u.tap('[data-testid="account-oneclick-start-bluetooth"]');
      await waitFinished(page);
      assert(/Logged in as a guest/.test(await statusText(page)), 'status: ' + await statusText(page));
      const f = await fakeState(page);
      assert(f.codes[f.codes.length - 1] === 29, 'logged out: ' + f.codes.join());
      assert(!rec.posts.length, 'requests: ' + JSON.stringify(rec.posts));
      await noSideScroll(page);
    });
    await ctx.close();
  }

  {
    const { ctx } = await newCtx('light', { width: 1280, height: 900 }, { applied: { status: 'error', error: 'this node has had too many new owners today, please try again tomorrow' } });
    const page = await ctx.newPage();
    await step('1280x900: the ingestor refuses the link → its reason is shown, no owner card', async () => {
      await openLinks(page);
      await page.fill(PWSEL, PW);
      await page.click('[data-testid="account-oneclick-start-serial"]');
      await waitFinished(page);
      const st = await statusText(page);
      assert(/did not link the node: this node has had too many new owners today/.test(st), 'status: ' + st);
      assert(await page.locator('[data-testid="account-oneclick-status"]').getAttribute('data-kind') === 'error', 'an error');
      assert(await page.locator('[data-testid="account-owner-card"]', { hasText: 'Hilltop' }).count() === 0, 'no card');
    });
    await ctx.close();
  }

  {
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { kinds: [] });
    const page = await ctx.newPage();
    await step('375x560: without Bluetooth and Serial, one line and the manual flow', async () => {
      await openLinks(page);
      const sec = page.locator('[data-testid="account-oneclick"]');
      assert(/needs Chrome, Edge or Brave on a computer or an Android phone, with Bluetooth or USB\. In Safari, Firefox and on iPhone, use the steps below/.test(await sec.textContent()), 'note: ' + await sec.textContent());
      assert(await page.locator('[data-testid="account-oneclick"] button[data-kind]').count() === 0, 'no start button');
      assert(await page.locator('[data-testid="account-link-get-code"]').count() === 1, 'the manual flow');
    });
    await ctx.close();
  }

  {
    // A closed picker, then a busy USB port, then the link: #1067 review N3.
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { kinds: ['serial'], pickerErrors: ['cancel', 'busy'] });
    const page = await ctx.newPage();
    const u = ui(page, true);
    await step('375x560: a closed picker says nothing and keeps the form; a busy USB port says so; the next tap links', async () => {
      await openLinks(page);
      const GO = '[data-testid="account-oneclick-start-serial"]';
      const LINE = '[data-testid="account-oneclick-start-status"]';
      await u.type(PWSEL, PW);
      await u.tap(GO);
      await page.waitForFunction(() => window.__pickers.length === 1 && !document.querySelector('[data-testid="account-oneclick-start-serial"]').disabled, null, { timeout: 5000 });
      assert((await page.locator(LINE).textContent()) === '', 'a closed picker shows: ' + await page.locator(LINE).textContent());
      assert(await page.inputValue(PWSEL) === PW, 'the typed password stays in the form');
      assert(await page.locator('[data-testid="account-oneclick-steps"]').count() === 0, 'no run started');
      assert(await page.evaluate(() => window.__fake.state.sent.length) === 0, 'frames written');
      await tapAtTheBottom(page, GO, true);
      await page.waitForFunction(() => /USB port is busy/.test(document.querySelector('[data-testid="account-oneclick-start-status"]').textContent), null, { timeout: 5000 });
      assert(await page.locator(LINE).getAttribute('data-kind') === 'error', 'shown as an error');
      await page.waitForTimeout(300);
      assert((await inView(page, [LINE]))[0], 'the failed connect is out of view (review PR#1067 F3)');
      await shot(page, 'oneclick-7-usb-busy-light');
      await noSideScroll(page);
      await u.tap(GO);
      await waitFinished(page);
      assert(/^Linked\./.test(await statusText(page)), 'status: ' + await statusText(page));
      assert(await page.evaluate(() => window.__pickers.length) === 3, 'three pickers');
    });
    await ctx.close();
  }

  {
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { module: false });
    const page = await ctx.newPage();
    await step('375x560: without the transport module there is no one-click section', async () => {
      await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
      await openLinkPanel(page);
      await page.waitForSelector('[data-testid="account-link-get-code"]', { timeout: 15000 });
      assert(await page.locator('[data-testid="account-oneclick"]').count() === 0, 'section shown');
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
