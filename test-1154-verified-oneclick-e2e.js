'use strict';
// #1154 M4. The fake sits behind Web Serial / Web Bluetooth. Only the account API is routed.
const assert = require('assert');
const { chromium } = require('playwright');
const { radioPage, PW, id } = require('./tests/e2e-verified-link');
const BASE = process.env.BASE_URL || 'http://localhost:13700';
const pk = '1a2b3c4d5e6f' + '77'.repeat(26);
const original = 'Hilltop west tower 12345678';
const name = 'Hilltop 7KQ2MX';
const dm = '<img src=x> test message';
const key = 'meshcore-oneclick-restore';
const prompt = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
async function layout(page) {
  const parts = page.locator(id('oneclick'));
  assert.ok(await parts.evaluate(s => document.documentElement.scrollWidth <= innerWidth && s.scrollWidth <= s.clientWidth + 1));
  assert.deepStrictEqual(await parts.locator('button:visible, input:visible, select:visible').evaluateAll(nodes =>
    nodes.filter(n => n.offsetHeight < 44 || n.offsetWidth < 44).map(n => n.outerHTML)), []);
}
async function run(browser, width, height, theme, kind, scenario, mouse) {
  const role = mouse ? 'room' : 'repeater';
  const drop = scenario === 'drop' || scenario === 'retry' || scenario === 'replaced';
  const fake = { nodeName: original, role, firstDM: dm, dropAfter: drop ? 'advert' : null,
    rejectName: scenario === 'bad' ? name : null, loseReply: scenario === 'lost' ? 'get name' : null };
  const { page, ctx, start, tap, errors, leaks } = await radioPage(browser, { viewport: { width, height }, theme, nodeKey: pk, fake, mouse });
  const node = { pubkey: pk, name: 'Hilltop', role };
  let changedAccount = false;
  let reads = 0, fallback = 0, linked = false, posts = 0;
  try {
    await ctx.route('**/api/account**', r => {
      const req = r.request(), route = new URL(req.url()).pathname.slice(12);
      const json = (body, status = 200) => r.fulfill({ json: body, status });
      if (route === '/config') return json({ enabled: true, available: true, maxMyNodes: 200, oneClickVerified: scenario !== 'off', oneClickVerifiedWaitSeconds: 60 });
      if (route === '') return json({ identityPrefix: 'bbbbbbbb', identityName: changedAccount ? 'Other' : 'Test', identities: [{ current: true, id: changedAccount ? 'other' : 'initial' }], myNodes: [node], limits: { maxMyNodes: 200 },
        links: linked ? [{ ...node, nameCarriesCode: true, linkId: 'aa'.repeat(16), coOwners: [], tier: 'verified', method: 'manual' }] : [] });
      if (route === '/links') {
        posts++;
        assert.deepStrictEqual(req.postDataJSON(), { pubkeys: [pk] });
        return json({ requestId: 'rid', code: '7KQ2MX', nodes: [{ ...node, suggestedName: name }] }, 202);
      }
      if (route === '/links/requests/rid') {
        linked = ++reads >= 3 && scenario !== 'timeout';
        return json({ status: 'pending', nodes: [{ pubkey: pk, status: linked ? 'linked' : 'pending' }] });
      }
      if (route === '/admin-login-links') {
        fallback++;
        assert.deepStrictEqual(req.postDataJSON(), { pubkey: pk, perms: 3, fwLevel: 2 });
        return json({ requestId: 'fallback' }, 202);
      }
      if (route === '/requests/fallback') return json({ status: 'done' });
      return json({}, 404);
    });
    if (scenario === 'off') await ctx.addInitScript(({ key, pk, original }) => {
      localStorage.setItem(key, JSON.stringify([{ pubkey: pk, originalName: original, startedAt: 1 }]));
    }, { key, pk, original });
    if (scenario === 'timeout') await page.clock.install();
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(id('oneclick-password'));
    if (scenario === 'off') {
      assert.deepStrictEqual(await page.locator(id('restore-cmd')).allTextContents(), ['set name ' + original, 'advert']);
      assert.strictEqual(await page.locator(id('restore-password')).count(), 0);
      assert.strictEqual(await page.locator(id('restore') + ' form').count(), 0);
      assert.match(await page.textContent(id('oneclick-start-' + kind)), /^Link over/);
      await tap(id('restore') + ' > button');
      await page.waitForSelector(id('restore'), { state: 'detached' });
      assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), key), null);
      await start(kind);
      await page.waitForSelector(id('oneclick-done'));
      assert.ok(await page.evaluate(() => window.__radio.state.sent.every(s => [5, 6, 26, 29].includes(s.code))));
      assert.strictEqual(posts, 0);
      console.log('PASS disabled flag retains manual recovery only');
      return;
    }
    assert.match(await page.textContent(id('oneclick-start-' + kind)), /Link and verify/);
    await layout(page);
    await start(kind);
    if (!drop && scenario !== 'bad') {
      await page.waitForSelector('[data-step="wait"][data-state="active"]');
      assert.ok(await page.evaluate(prompt));
      assert.strictEqual(await page.evaluate(() => window.__locks), 1);
      assert.strictEqual(await page.locator(id('oneclick-steps') + ' li').count(), 6);
      await page.getByText('60 s left', { exact: true }).waitFor();
      if (scenario === 'timeout') await page.clock.fastForward(61000);
      if (scenario === 'away' || scenario === 'switch') {
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForSelector(id('oneclick'), { state: 'detached' });
        await page.waitForFunction(() => !window.AccountOneClick.busy());
        changedAccount = scenario === 'switch';
        // Never paint a previous account's collected messages, even while
        // the refreshed identity is still on its way.
        await page.evaluate(() => {
          window.__exposed = false;
          new MutationObserver(() => {
            if (document.querySelector('.acct-drained')) window.__exposed = true;
          }).observe(document.body, { childList: true, subtree: true });
          location.hash = '#/account?tab=links';
        });
        await page.waitForSelector(id('owner-card'));
        if (changedAccount) {
          assert.strictEqual(await page.evaluate(() => window.__exposed), false);
          assert.strictEqual(await page.locator('.acct-drained').count(), 0);
          console.log('PASS account switch clears local messages');
          return;
        }
        await page.waitForSelector('.acct-drained', { timeout: 3000 });
      }
    }
    await page.waitForSelector(id('oneclick-done'));
    assert.strictEqual(await page.evaluate(prompt), false);
    assert.strictEqual(await page.evaluate(() => window.__locks), 0);
    assert.strictEqual(posts, 1);
    assert.strictEqual(fallback, 0);
    assert.ok((await page.textContent('.acct-drained')).includes(dm));
    assert.strictEqual(await page.locator('.acct-drained img').count(), 0);
    assert.ok(!(await leaks()).includes(PW) && !(await leaks()).includes(dm));
    await layout(page);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: process.env.SCREENSHOT_DIR + '/' + width + '-' + theme + '-' + scenario + '.png' });
    const rec = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
    const frames = await page.evaluate(() => window.__radio.state.sent.map(s => Array.from(s.bytes)));
    assert.ok(frames.every(f => [2, 5, 6, 10, 26, 29].includes(f[0])));
    const cli = frames.filter(f => f[0] === 2).map(f => {
      assert.strictEqual(f[1], 1);
      assert.strictEqual(Buffer.from(f.slice(7, 13)).toString('hex'), pk.slice(0, 12));
      const line = Buffer.from(f.slice(13)).toString();
      assert.ok(['get name', 'set name ' + original, 'set name ' + name, 'advert'].includes(line));
      return line;
    });
    if (drop) {
      assert.strictEqual(rec[0].originalName, original);
      assert.deepStrictEqual(await page.locator(id('restore-cmd')).allTextContents(), ['set name ' + original, 'advert']);
      if (scenario === 'retry') {
        // The first channel already removed this DM. Retry on the same
        // page before acknowledging the result, with an empty radio queue.
        assert.strictEqual(await page.evaluate(() => window.__radio.state.queue.length), 0);
      } else {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(id('restore'));
        assert.ok((await page.textContent(id('restore'))).includes('Saved name · ' + original));
        await page.evaluate(n => { window.__radio.state.nodeName = n; }, name);
      }
      if (scenario === 'replaced') {
        // Another tab stores a new attempt with a different name while this
        // page still shows the old one: Restore now must send nothing.
        await page.evaluate(({ key, pk }) => localStorage.setItem(key, JSON.stringify([
          { pubkey: pk, originalName: 'Other name', startedAt: 7, attemptId: 'cd'.repeat(16) }])), { key, pk });
        await start(kind, 'restore');
        await page.waitForSelector(id('oneclick-done'));
        const sent = await page.evaluate(() => window.__radio.state.sent.filter(s => s.code === 2).length);
        assert.strictEqual(sent, 0, 'no CLI line after the record was replaced');
        assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), name);
        assert.ok((await page.locator(id('restore-cmd')).allTextContents()).includes('set name Other name'));
        console.log('PASS a replaced record is never restored under the old name');
        return;
      }
      await start(kind, 'restore');
      await page.waitForSelector(id('restore'), { state: 'detached' });
      await page.waitForSelector(id('oneclick-done'));
      assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), key), null);
      assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), original);
      assert.strictEqual(posts, 1);
      assert.ok(!(await leaks()).includes(PW) && !(await leaks()).includes(dm));
      if (scenario === 'retry') {
        assert.strictEqual(await page.evaluate(() => window.__radio.state.logins.length), 2);
        assert.strictEqual(await page.locator('.acct-drained li').count(), 1);
        assert.ok((await page.textContent('.acct-drained')).includes(dm));
        assert.strictEqual(await page.locator('.acct-drained img').count(), 0);
        await tap(id('oneclick-done'));
        await page.waitForSelector(id('oneclick-done'), { state: 'detached' });
        assert.strictEqual(await page.locator('.acct-drained').count(), 0);
      }
    } else {
      assert.strictEqual(rec, null);
      assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), original);
      if (scenario === 'timeout') {
        await tap(id('oneclick-fallback'));
        await page.getByText(/Linked. You are an owner/).waitFor();
        assert.strictEqual(fallback, 1);
        assert.strictEqual(await page.evaluate(() => window.__radio.state.logins.length), 1);
      } else if (scenario === 'bad') {
        assert.match(await page.textContent(id('oneclick-status')), /refused the temporary name/);
      } else {
        const expected = ['get name', 'set name ' + name, 'advert', 'set name ' + original, 'get name', 'advert'];
        if (scenario === 'lost') expected.unshift('get name');
        assert.deepStrictEqual(cli, expected);
        await tap(id('oneclick-done'));
        await page.waitForSelector(id('owner-card'));
        await page.waitForSelector(id('oneclick-done'), { state: 'detached' });
        assert.strictEqual(await page.locator('.acct-drained').count(), 0);
        const card = await page.textContent(id('owner-card'));
        assert.match(card, /Verified owner/);
        assert.match(card, /still carries your link code/);
      }
    }
    assert.deepStrictEqual(errors, []);
    console.log('PASS', width, height, theme, kind, role, scenario);
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    await run(browser, 375, 560, 'light', 'serial', 'retry');
    await run(browser, 1280, 800, 'dark', 'serial', 'switch', true);
    await run(browser, 1280, 800, 'dark', 'serial', 'off', true);
    await run(browser, 375, 560, 'light', 'serial', 'away');
    for (const scenario of ['success', 'timeout', 'drop', 'replaced']) await run(browser, 375, 560, 'light', 'serial', scenario);
    await run(browser, 360, 640, 'dark', 'bluetooth', 'success');
    await run(browser, 375, 560, 'dark', 'serial', 'bad');
    await run(browser, 1280, 800, 'dark', 'serial', 'success', true);
    await run(browser, 1280, 800, 'light', 'bluetooth', 'lost');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
