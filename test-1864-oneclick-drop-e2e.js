'use strict';
// #1864: the radio connection drops during a verified one-click link. The
// fake companion sits behind Web Serial / Web Bluetooth and drops the link
// as a pulled cable does (the USB read fails, the GATT server disconnects);
// only the account API is routed. Checked at 375x560 (touch) and 1280x800
// (mouse):
//   - a drop during the wait shows the recovery box at once, with the
//     saved name and the lines, while MeshView is still asked; the proof
//     then arrives and the result says the name still has to be restored;
//     no frame reaches the companion after the drop; Restore now over a new
//     connection puts the name back; a focus in the live box moves to
//     the same control in the result box, or to its heading;
//   - a drop before the name was changed says that nothing changed.
const assert = require('assert');
const { chromium } = require('playwright');
const { radioPage, PW, id } = require('./tests/e2e-verified-link');
const BASE = process.env.BASE_URL || 'http://localhost:13700';
const pk = '1a2b3c4d5e6f' + '77'.repeat(26);
const original = 'Hilltop west tower';
const name = 'Hilltop 7KQ2MX';
const key = 'meshcore-oneclick-restore';
const prompt = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

async function layout(page) {
  const sec = page.locator(id('oneclick'));
  assert.ok(await sec.evaluate(s => document.documentElement.scrollWidth <= innerWidth && s.scrollWidth <= s.clientWidth + 1), 'no sideways scroll');
  assert.deepStrictEqual(await sec.locator('button:visible, input:visible, select:visible').evaluateAll(nodes =>
    nodes.filter(n => n.offsetHeight < 44 || n.offsetWidth < 44).map(n => n.outerHTML)), []);
}

async function run(browser, { width, height, theme, kind, mouse, scenario }) {
  const fake = { nodeName: original, role: 'repeater', dropAfter: scenario === 'before' ? 'get name' : null };
  const { page, ctx, start, errors, leaks } = await radioPage(browser, { viewport: { width, height }, theme, nodeKey: pk, fake, mouse });
  const node = { pubkey: pk, name: 'Hilltop', role: 'repeater' };
  let proof = false, posts = 0, readsAfterDrop = 0, dropped = false;
  try {
    await ctx.route('**/api/account**', r => {
      const req = r.request(), route = new URL(req.url()).pathname.slice(12);
      const json = (body, status = 200) => r.fulfill({ json: body, status });
      if (route === '/config') return json({ enabled: true, available: true, maxMyNodes: 200, oneClickVerified: true, oneClickVerifiedWaitSeconds: 60 });
      if (route === '') return json({ identityPrefix: 'bbbbbbbb', identityName: 'Test', identities: [{ current: true, id: 'initial' }], myNodes: [node], limits: { maxMyNodes: 200 }, links: [] });
      if (route === '/links') {
        posts++;
        return json({ requestId: 'rid', code: '7KQ2MX', nodes: [{ ...node, suggestedName: name }] }, 202);
      }
      if (route === '/links/requests/rid') {
        if (dropped) readsAfterDrop++;
        return json({ status: 'pending', nodes: [{ pubkey: pk, status: proof ? 'linked' : 'pending' }] });
      }
      return json({}, 404);
    });
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(id('oneclick-password'));
    await start(kind);

    if (scenario === 'before') {
      await page.waitForSelector(id('oneclick-done'));
      const status = await page.textContent(id('oneclick-status'));
      assert.match(status, /lost before the name was changed/);
      assert.match(status, /Nothing changed on the node/);
      assert.strictEqual(posts, 0, 'no code was asked');
      assert.strictEqual(await page.locator(id('restore')).count(), 0, 'no recovery box');
      assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), key), null, 'no record left');
      assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), original);
      assert.deepStrictEqual(await page.evaluate(() => window.__radio.state.cli), ['get name']);
      await layout(page);
      assert.deepStrictEqual(errors, []);
      console.log('PASS', width, height, kind, 'drop before the change: nothing changed');
      return;
    }

    await page.waitForSelector('[data-step="wait"][data-state="active"]');
    await page.getByText(/\d+ s left/).waitFor();
    assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), name, 'the node carries the code');
    const sentBefore = await page.evaluate(() => window.__radio.state.sent.length);
    const t0 = Date.now();
    await page.evaluate(() => window.__radio.drop());
    dropped = true;

    // At once: the recovery box during the wait.
    const live = page.locator(id('restore') + '[data-live="true"]');
    await live.waitFor({ timeout: 3000 });
    const ms = Date.now() - t0;
    assert.ok(ms < 3000, 'shown ' + ms + ' ms after the drop');
    assert.match(await page.textContent(id('oneclick-status')), /connection to your companion was lost\. MeshView is still checking/);
    assert.deepStrictEqual(await page.locator(id('restore-cmd')).allTextContents(), ['set name ' + original, 'advert']);
    const liveText = await live.textContent();
    assert.ok(liveText.includes('Saved name · ' + original), liveText);
    assert.ok(liveText.includes(name), 'the code name is shown');
    assert.strictEqual(await live.locator('form, button:not(.acct-copy)').count(), 0, 'no Restore now or Dismiss while MeshView is still asked');
    assert.strictEqual(await live.locator('button.acct-copy').count(), 2, 'each line can be copied');
    assert.strictEqual(await page.getAttribute('[data-step="wait"]', 'data-state'), 'active', 'still waiting for MeshView');
    assert.ok(await page.evaluate(prompt), 'the page still guards the run');
    await layout(page);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: process.env.SCREENSHOT_DIR + '/1864-' + width + '-live.png' });

    // The focus in the live box keeps its place when the box gives way to
    // the result (review F2 on PR #1868): the same Copy button, or the
    // result's heading for an element the result does not have (the live
    // box has none of its own; one is made focusable here).
    if (width < 600) {
      // As a keyboard user gets there: Tab from the first Copy button.
      await live.locator('button.acct-copy').first().focus();
      await page.keyboard.press('Tab');
      assert.strictEqual(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Copy: advert');
    }
    else await live.locator('p.acct-note').last().evaluate(p => { p.tabIndex = -1; p.focus(); });
    assert.ok(await live.evaluate(b => b.contains(document.activeElement)), 'the focus is in the live box');

    // The proof still arrives.
    proof = true;
    await page.waitForSelector(id('oneclick-done'), { timeout: 15000 });
    assert.ok(readsAfterDrop >= 1, 'MeshView was asked after the drop');
    const status = page.locator(id('oneclick-status'));
    assert.match(await status.textContent(), /^Verified owner\..*connection to your companion was lost\..*still has to be restored/);
    assert.strictEqual(await status.getAttribute('data-kind'), 'warn');
    assert.strictEqual(await page.getAttribute('[data-step="wait"]', 'data-state'), 'done');
    assert.strictEqual(await live.count(), 0, 'the live box gave way to the result');
    assert.strictEqual(await page.locator(id('restore')).count(), 1);
    assert.strictEqual(await page.locator(id('restore-password')).count(), 1, 'Restore now is offered');
    const focus = await page.evaluate(() => {
      const a = document.activeElement, box = a && a.closest('[data-testid="account-restore"]');
      return { inResult: !!box && !box.hasAttribute('data-live'), tag: a.tagName, label: a.getAttribute('aria-label'), text: (a.textContent || '').slice(0, 60) };
    });
    if (width < 600) assert.deepStrictEqual([focus.inResult, focus.tag, focus.label], [true, 'BUTTON', 'Copy: advert'], JSON.stringify(focus));
    else assert.deepStrictEqual([focus.inResult, focus.tag, focus.text.startsWith('Check the name of ')], [true, 'STRONG', true], JSON.stringify(focus));
    assert.strictEqual(await page.evaluate(() => window.__radio.state.sent.length), sentBefore, 'no frame after the drop');
    assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), name);
    const rec = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
    assert.strictEqual(rec.length, 1);
    assert.strictEqual(rec[0].originalName, original);
    assert.strictEqual(await page.evaluate(prompt), false);
    await layout(page);
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: process.env.SCREENSHOT_DIR + '/1864-' + width + '-result.png' });

    // A new connection to the same companion: Restore now as today.
    await start(kind, 'restore');
    await page.waitForSelector(id('restore'), { state: 'detached' });
    await page.waitForSelector(id('oneclick-done'));
    assert.strictEqual(await page.evaluate(() => window.__radio.state.nodeName), original);
    assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), key), null);
    assert.match(await page.textContent(id('oneclick-status')), /confirmed its original name/);
    assert.strictEqual(posts, 1);
    assert.ok(!(await leaks()).includes(PW), 'the password is nowhere');
    assert.deepStrictEqual(errors, []);
    console.log('PASS', width, height, theme, kind, 'drop during the wait: box at once, proof said, Restore now works');
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    await run(browser, { width: 375, height: 560, theme: 'light', kind: 'serial', scenario: 'wait' });
    await run(browser, { width: 1280, height: 800, theme: 'dark', kind: 'bluetooth', mouse: true, scenario: 'wait' });
    await run(browser, { width: 375, height: 560, theme: 'dark', kind: 'serial', scenario: 'before' });
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
