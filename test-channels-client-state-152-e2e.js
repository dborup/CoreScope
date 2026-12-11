/**
 * #152 — E2E: an open PSK conversation and My Channels survive a region
 * change on the Channels page.
 *
 * Adds a test PSK through the Add Channel modal (the real UI path), which
 * selects the new user:* channel, then switches region with the region
 * pills. Before the fix the refresh evicted the user:* selection: the
 * conversation closed ("Choose a channel from the sidebar"), the URL was
 * rewritten to #/channels and the My Channels section disappeared.
 *
 * Runs at desktop and mobile width.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-channels-client-state-152-e2e.js
 */
'use strict';

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PSK_KEY = '0152c0de0152c0de0152c0de0152c0de';
const PSK_HASH = 'user:psk:0152c0de';
const PSK_LABEL = 'Issue152 Team';
const DECRYPT_FETCH_DELAY_MS = 700;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function conversationState(page) {
  return page.evaluate((hash) => {
    const header = document.querySelector('#chHeader .ch-header-text');
    const msgs = document.getElementById('chMessages');
    const row = document.querySelector('#chList [data-hash="' + hash + '"]');
    const mine = document.querySelector('#chList .ch-section-mychannels');
    return {
      urlHash: location.hash,
      header: header ? header.textContent : '',
      messagesText: msgs ? msgs.textContent : '',
      rowPresent: !!row,
      rowSelected: !!row && (row.getAttribute('aria-selected') === 'true' || row.classList.contains('selected')),
      rowInMyChannels: !!(mine && mine.querySelector('[data-hash="' + hash + '"]')),
      myChannelsText: mine ? mine.textContent : '',
    };
  }, PSK_HASH);
}

async function switchRegion(page, code) {
  const pill = page.locator('#chRegionFilter [data-region="' + code + '"]');
  await pill.waitFor({ state: 'attached', timeout: 8000 });
  // Each step selects a region set not requested before, so api()'s TTL
  // cache cannot answer it and a real /api/channels request goes out.
  const response = page.waitForResponse((r) => {
    const u = decodeURIComponent(r.url());
    return u.indexOf('/api/channels?') !== -1 && u.indexOf('/messages') === -1 && u.indexOf(code) !== -1;
  }, { timeout: 8000 });
  // The open PSK conversation is re-decrypted for the new region (#152 F1):
  // loadChannels() resolves, then selectChannel() fetches the region-scoped
  // packets. That response is the last network step before the render.
  const decryptResponse = page.waitForResponse((r) => {
    const u = decodeURIComponent(r.url());
    return u.indexOf('/api/packets?') !== -1 && u.indexOf('payloadType=5') !== -1 && new RegExp('region=[^&]*' + code).test(u);
  }, { timeout: 8000 });
  // The mobile detail view hides or covers the sidebar's region pills; fall
  // back to a DOM click, which still goes through the real RegionFilter
  // handler.
  const click = pill.click({ timeout: 2000 }).catch(() => pill.evaluate((el) => el.click()));
  await Promise.all([response, decryptResponse, click]);
  // Rendering follows the response: wait for the pane to leave its loading
  // state instead of sleeping.
  await page.waitForFunction(() => {
    const m = document.getElementById('chMessages');
    return m && !m.querySelector('.ch-loading') && m.textContent.indexOf('Decrypting') === -1;
  });
}

async function runViewport(browser, vp) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => console.error('[pageerror ' + vp.name + ']', e.message));
  // #514: the PSK is re-decrypted after a region change, and the pane shows
  // "Decrypting messages…" until the region-scoped /api/packets fetch returns.
  // Hold that fetch back so every run takes the slow-server ordering that
  // used to depend on CI timing; the test must wait for the render, not a sleep.
  await page.route(/\/api\/packets\?[^#]*payloadType=5[^#]*region=/, async (route) => {
    await new Promise((r) => setTimeout(r, DECRYPT_FETCH_DELAY_MS));
    await route.continue();
  });

  await page.goto(BASE + '/#/channels', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#chList .ch-item, #chList .ch-row', { timeout: 10000 });

  await step(vp.name + ': adding a PSK in the UI opens its conversation', async () => {
    await page.click('#chAddChannelBtn');
    await page.fill('#chPskKey', PSK_KEY);
    await page.fill('#chPskName', PSK_LABEL);
    const initialDecrypt = page.waitForResponse((r) => r.url().indexOf('/api/packets?') !== -1 && r.url().indexOf('payloadType=5') !== -1, { timeout: 10000 });
    await page.click('#chPskAddBtn');
    await initialDecrypt;
    await page.waitForFunction((hash) => location.hash === '#/channels/' + encodeURIComponent(hash), PSK_HASH, { timeout: 10000 });
    await page.waitForFunction((label) => {
      const h = document.querySelector('#chHeader .ch-header-text');
      return h && h.textContent.indexOf(label) !== -1;
    }, PSK_LABEL, { timeout: 10000 });
    // Let the decrypt pass finish so the pane snapshot below is final.
    await page.waitForFunction(() => {
      const m = document.getElementById('chMessages');
      return m && !m.querySelector('.ch-loading') && m.textContent.indexOf('Decrypting') === -1;
    }, null, { timeout: 15000 });
    const s = await conversationState(page);
    assert(s.rowPresent && s.rowSelected, 'PSK row must be listed and selected, got ' + JSON.stringify(s));
    if (vp.mobile === false) assert(s.rowInMyChannels, 'PSK row must be in My Channels');
  });

  const before = await conversationState(page);

  for (const code of ['SJC', 'SFO']) {
    await step(vp.name + ': region change to ' + code + ' keeps the PSK conversation and My Channels', async () => {
      await switchRegion(page, code);
      const s = await conversationState(page);
      // #1033: the Channels URL carries the selection as ?region=; the route
      // (the PSK channel) must not change.
      assert(s.urlHash.split('?')[0] === before.urlHash.split('?')[0], 'URL must stay on the PSK channel, got ' + s.urlHash);
      const region = new URLSearchParams(s.urlHash.split('?')[1] || '').get('region');
      assert(region === await page.evaluate(() => RegionFilter.getRegionParam()), 'URL ?region= must be the selection, got ' + s.urlHash);
      assert(s.header.indexOf(PSK_LABEL) !== -1, 'header must still name the PSK channel, got ' + JSON.stringify(s.header));
      assert(s.messagesText.indexOf('Choose a channel') === -1, 'conversation must not close, got ' + JSON.stringify(s.messagesText.slice(0, 120)));
      assert(s.messagesText === before.messagesText, 'message pane must be unchanged: ' + JSON.stringify([before.messagesText.slice(0,120), s.messagesText.slice(0,120)]));
      assert(s.rowPresent && s.rowSelected, 'PSK row must stay listed and selected, got ' + JSON.stringify(s));
      if (vp.mobile === false) {
        assert(s.rowInMyChannels, 'My Channels must still contain the PSK row');
        assert(s.myChannelsText.indexOf(PSK_LABEL) !== -1, 'My Channels must still show the label');
      }
    });
  }

  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #152 E2E against ' + BASE + ' ===');
  await runViewport(browser, { name: 'desktop', width: 1280, height: 800, mobile: false });
  await runViewport(browser, { name: 'mobile', width: 390, height: 844, mobile: true });
  console.log('\n=== Results: ' + passed + ' passed, ' + failed + ' failed ===');
  await browser.close();
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
