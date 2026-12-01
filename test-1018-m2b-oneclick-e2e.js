/**
 * E2E (#1018 M2b): one-click linking of a repeater from the account page,
 * through a fake companion (tests/fake-companion.js) that speaks the
 * companion protocol frame for frame and stands in for
 * public/companion-link.js (M1b) as window.CompanionLink.
 *
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts_links.go; nothing is
 * written anywhere and no radio is involved. Real taps (tapWhenSettled) at
 * 375x560 in light and dark, and one desktop pass at 1280x800.
 *
 * Asserts:
 *   1. the section "Link with Bluetooth or USB" sits next to the manual
 *      flow, offers the repeaters and rooms of My nodes, and warns as you
 *      type a password over 15 bytes;
 *   2. Connect and link with `password`: every step reaches Done in order,
 *      the code request is POST {pubkeys:[pk]} only, the node ends with its
 *      old name and two adverts (coded, then the old name ≥ 2 s later), only
 *      frames 2, 5, 10, 26, 29 were written; the factory-password warning
 *      links to the guide; a message drained from the companion is shown;
 *   3. the password never appears in a request (URL, body, headers), in
 *      localStorage or sessionStorage, or in the URL;
 *   4. no answer to the login says "wrong password, or … out of reach" and
 *      asks for no code;
 *   5. the link drops after the advert: the page says the code may still be
 *      in the name, Done shows a "Restore name" offer, which restores the
 *      name with a second advert and then disappears;
 *   6. a browser without Bluetooth and Serial gets one line and the manual
 *      flow; without the transport module the section is not there at all;
 *   7. controls at least 44 px, nothing scrolls sideways.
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
const BATCH = 'abcdef0123456789';
const CODE = '7KX9QM';
const FAKE_SRC = fs.readFileSync(path.join(__dirname, 'tests', 'fake-companion.js'), 'utf8');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

function accountBody(rec) {
  return {
    identityPrefix: ID_PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(),
    myNodes: [
      { pubkey: HILL, name: 'Hilltop', role: 'repeater', addedAt: 1 },
      { pubkey: CLUB, name: 'Club room', role: 'room', addedAt: 2 },
    ],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: rec.linked ? [{ pubkey: HILL, name: 'Hilltop', role: 'repeater', linkId: '0'.repeat(31) + '1', tier: 'verified', method: 'manual',
      linkedAt: Date.now(), showPublic: false, objectionOpen: false, coOwners: [] }] : [],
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
  console.log(`\n=== #1018 M2b one-click link against ${BASE} ===\n`);

  // newCtx: the account API in route handlers, the fake companion in the
  // page. cfg: { transport, browserSupport, fake: FakeCompanion options }.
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
    await ctx.addInitScript({ content: FAKE_SRC });
    await ctx.addInitScript((c) => {
      if (c.browserSupport === false) {
        for (const k of ['bluetooth', 'serial']) {
          try { delete Navigator.prototype[k]; } catch (_) {}
          try { delete navigator[k]; } catch (_) {}
        }
      } else if (!('bluetooth' in navigator) && !('serial' in navigator)) {
        Object.defineProperty(Navigator.prototype, 'serial', { value: {}, configurable: true });
      }
      if (c.transport) {
        const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
        window.__fake = window.FakeCompanion.create(Object.assign({ clock, nodeKey: c.node, name: 'Hilltop' }, c.fake || {}));
        window.CompanionLink = window.__fake.transport;
      }
    }, Object.assign({ node: HILL }, cfg));
    const rec = { posts: [], polls: 0, linked: false, requests: [] };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') return json(r, 200, accountBody(rec));
      if (p === '/api/account/links' && m === 'POST') {
        rec.polls = 0;
        return json(r, 202, { requestId: BATCH, code: CODE, expiresAt: Date.now() + 86400000,
          nodes: body.pubkeys.map((pk) => ({ pubkey: pk, name: 'Hilltop', nameBudgetBytes: 23, suggestedName: 'Hilltop ' + CODE })) });
      }
      if (p === '/api/account/links/requests/' + BATCH) {
        rec.polls++;
        if (rec.polls === 1) return json(r, 200, { status: 'queued', nodes: [] });
        rec.linked = true;
        return json(r, 200, { status: 'pending', nodes: [{ pubkey: HILL, status: 'linked' }] });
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
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function openLinks(page) {
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-links"]', { timeout: 15000 });
  }
  function statusText(page) { return page.locator('[data-testid="account-oneclick-status"]').textContent(); }
  async function waitFinished(page, ms) {
    await page.waitForSelector('[data-testid="account-oneclick-done"]', { timeout: ms || 60000 });
  }
  async function typePassword(page, sel, pw) {
    await tapWhenSettled(page, sel);
    await page.fill(sel, pw);
  }

  for (const theme of ['light', 'dark']) {
    const { ctx, rec } = await newCtx(theme, { width: 375, height: 560 }, { transport: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await step(`375x560 ${theme}: the one-click section sits next to the manual flow`, async () => {
      await openLinks(page);
      const sec = page.locator('[data-testid="account-oneclick"]');
      await sec.waitFor({ timeout: 10000 });
      assert(/Link with Bluetooth or USB/.test(await sec.textContent()), 'heading');
      assert(await page.locator('[data-testid="account-link-flow"]').count() === 1, 'the manual flow stays');
      const opts = await page.locator('[data-testid="account-oneclick-node"] option').allTextContents();
      assert(opts.length === 2 && /Hilltop \(repeater\)/.test(opts[0]) && /Club room \(room\)/.test(opts[1]), 'options: ' + opts.join(' | '));
      await typePassword(page, '[data-testid="account-oneclick-password"]', 'æøæøæøæøx');
      const warn = page.locator('[data-testid="account-oneclick-password-warn"]');
      assert(await warn.isVisible() && /15 bytes/.test(await warn.textContent()), 'the 15-byte warning');
      await page.fill('[data-testid="account-oneclick-password"]', 'password');
      assert(!(await warn.isVisible()), 'gone at 8 bytes');
      await shot(page, `oneclick-1-form-${theme}`);
      await noSideScroll(page);
      const small = await smallControls(page, '[data-testid="account-oneclick"]');
      assert(!small.length, 'controls under 44 px: ' + small.join(', '));
    });

    await step(`375x560 ${theme}: Connect and link — every step, the restore, the second advert ≥ 2 s later`, async () => {
      await tapWhenSettled(page, '[data-testid="account-oneclick-start"]');
      await page.waitForSelector('[data-testid="account-oneclick-steps"]', { timeout: 5000 });
      await page.evaluate(() => window.__fake.inject({ from: 'cc'.repeat(32), text: 'Coffee at 10?' }));
      await shot(page, `oneclick-2-progress-${theme}`);
      await waitFinished(page);
      const st = await statusText(page);
      assert(/Linked/.test(st) && /old name back/.test(st), 'status: ' + st);
      const states = await page.$$eval('[data-testid="account-oneclick-steps"] li', (ls) => ls.map((l) => l.getAttribute('data-step') + ':' + l.getAttribute('data-state')));
      assert(states.join() === ['login', 'code', 'rename', 'advert', 'proof', 'restore', 'advert2', 'logout'].map((s) => s + ':done').join(), 'steps: ' + states.join());
      const fake = await page.evaluate(() => ({ name: window.__fake.state.name, adverts: window.__fake.state.adverts,
        codes: window.__fake.state.sent.map((s) => s.code), cli: window.__fake.state.cli.map((c) => c.text) }));
      assert(fake.name === 'Hilltop', 'name back: ' + fake.name);
      assert(fake.adverts.length === 2 && fake.adverts[0].name === 'Hilltop ' + CODE && fake.adverts[1].name === 'Hilltop', 'adverts: ' + JSON.stringify(fake.adverts));
      assert(fake.adverts[1].at - fake.adverts[0].at >= 2000, 'gap ' + (fake.adverts[1].at - fake.adverts[0].at));
      assert(fake.codes.every((c) => [2, 5, 10, 26, 29].includes(c)), 'frames: ' + fake.codes.join(','));
      assert(fake.cli.join('|') === `get name|set name Hilltop ${CODE}|advert|set name Hilltop|advert`, 'cli: ' + fake.cli.join('|'));
      const post = rec.posts.filter((x) => x.p === '/api/account/links');
      assert(post.length === 1 && JSON.stringify(post[0].body) === JSON.stringify({ pubkeys: [HILL] }), 'posted: ' + JSON.stringify(post));
      const dp = page.locator('[data-testid="account-oneclick-default-pw"]');
      assert(await dp.isVisible() && /factory admin password/.test(await dp.textContent()), 'the default-password warning');
      assert(/github\.com\/meshcore-dev\/MeshCore/.test(await dp.locator('a').getAttribute('href')), 'links to the guide');
      const msgs = await page.locator('[data-testid="account-oneclick-message"]').allTextContents();
      assert(msgs.length === 1 && /Coffee at 10\?/.test(msgs[0]), 'the drained message: ' + msgs.join(' | '));
      await shot(page, `oneclick-3-linked-${theme}`);
      await noSideScroll(page);
      await tapWhenSettled(page, '[data-testid="account-oneclick-done"]');
      await page.waitForSelector('[data-testid="account-owner-card"]', { timeout: 10000 });
      assert(await page.locator('[data-testid="account-oneclick-restore"]').count() === 0, 'nothing left to restore');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });
    await ctx.close();
  }

  {
    const pw = 'Zq-91-unique!';
    const { ctx, rec } = await newCtx('light', { width: 1280, height: 800 }, { transport: true, fake: { adminPassword: pw, dieAfter: 'advert' } });
    const page = await ctx.newPage();
    await step('1280x800: the link drops after the advert → "Restore name" restores it; the password goes nowhere', async () => {
      await openLinks(page);
      await page.waitForSelector('[data-testid="account-oneclick"]', { timeout: 10000 });
      await page.fill('[data-testid="account-oneclick-password"]', pw);
      await page.click('[data-testid="account-oneclick-start"]');
      await waitFinished(page);
      const st = await statusText(page);
      assert(/may still have the code in its name/.test(st), 'status: ' + st);
      await shot(page, 'oneclick-4-dropped-desktop');
      await page.click('[data-testid="account-oneclick-done"]');
      const banner = page.locator('[data-testid="account-oneclick-restore"]');
      await banner.waitFor({ timeout: 10000 });
      assert(/Hilltop may still have the link code/.test(await banner.textContent()), 'banner: ' + await banner.textContent());
      await shot(page, 'oneclick-5-restore-offer-desktop');
      await page.fill('[data-testid="account-oneclick-restore-password"]', pw);
      await page.click('[data-testid="account-oneclick-restore-start"]');
      await waitFinished(page);
      assert(/old name back/.test(await statusText(page)), 'restored: ' + await statusText(page));
      const fake = await page.evaluate(() => ({ name: window.__fake.state.name, adverts: window.__fake.state.adverts }));
      assert(fake.name === 'Hilltop', 'name: ' + fake.name);
      const last = fake.adverts[fake.adverts.length - 1];
      assert(last.name === 'Hilltop', 'the last advert carries the old name');
      await page.click('[data-testid="account-oneclick-done"]');
      await page.waitForSelector('[data-testid="account-oneclick"]', { timeout: 10000 });
      assert(await page.locator('[data-testid="account-oneclick-restore"]').count() === 0, 'the offer is gone');
      const leak = rec.requests.filter((r) => (r.url + r.body + r.headers).includes(pw));
      assert(!leak.length, 'the password reached a request: ' + leak.map((r) => r.url).join(', '));
      const stored = await page.evaluate(() => JSON.stringify(Object.assign({}, localStorage)) + JSON.stringify(Object.assign({}, sessionStorage)) + location.href);
      assert(!stored.includes(pw), 'the password was stored or put in the URL');
    });
    await ctx.close();
  }

  {
    const { ctx, rec } = await newCtx('light', { width: 375, height: 560 }, { transport: true, fake: { adminPassword: 'other' } });
    const page = await ctx.newPage();
    await step('375x560: no answer to the login → "wrong password, or out of reach", no code asked for', async () => {
      await openLinks(page);
      await page.waitForSelector('[data-testid="account-oneclick"]', { timeout: 10000 });
      await typePassword(page, '[data-testid="account-oneclick-password"]', 'wrong');
      await tapWhenSettled(page, '[data-testid="account-oneclick-start"]');
      await waitFinished(page, 40000);
      const st = await statusText(page);
      assert(/No answer from the node: wrong password, or the node is out of reach/.test(st), 'status: ' + st);
      assert(!rec.posts.some((x) => x.p === '/api/account/links'), 'no code asked for');
      assert(await page.locator('[data-testid="account-oneclick-default-pw"]').count() === 0, 'no default-password warning');
      await shot(page, 'oneclick-6-no-answer-light');
    });
    await ctx.close();
  }

  {
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { transport: true, browserSupport: false });
    const page = await ctx.newPage();
    await step('375x560: without Bluetooth and Serial, one line and the manual flow', async () => {
      await openLinks(page);
      const sec = page.locator('[data-testid="account-oneclick"]');
      await sec.waitFor({ timeout: 10000 });
      assert(/needs Chrome, Edge or Brave with Bluetooth or USB/.test(await sec.textContent()), 'note: ' + await sec.textContent());
      assert(await page.locator('[data-testid="account-oneclick-start"]').count() === 0, 'no start button');
      assert(await page.locator('[data-testid="account-link-get-code"]').count() === 1, 'the manual flow');
    });
    await ctx.close();
  }

  {
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { transport: false });
    const page = await ctx.newPage();
    await step('375x560: without the transport module there is no one-click section', async () => {
      await openLinks(page);
      await page.waitForSelector('[data-testid="account-link-get-code"]', { timeout: 10000 });
      assert(await page.locator('[data-testid="account-oneclick"]').count() === 0, 'section shown');
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
