/**
 * E2E for #1986 step 1: a channel data packet (GRP_DATA) is named by what
 * it holds, on Packets (row, detail, filter) and Live (feed row, card):
 * "Picture", the app's name from the firmware table, or "Channel Data".
 *
 * Needs test-fixtures/seed-1986-channel-data.sql (scripts/prepare-e2e-
 * fixture.sh applies it): an im4, an im3 and an im5 picture and 0x0150 app
 * data on #test, dated before every other fixture row.
 *
 * Run: BASE_URL=http://localhost:13581 node test-1986-channel-data-names-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const HASH_IM4 = 'e7385e4d48b50f6c';
const HASH_IM3 = '6afd539d2b27af9c';
const HASH_IM5 = 'f74d1f7accaf3423';
const HASH_APP = 'f2019f54ea5164dc';
// The im4 picture's envelope, as the seed stores it.
const IM4_BLOB = '0c506978656c20546573746572144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 375, height: 560 }];

async function openPackets(browser, viewport, query) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/#/packets?' + query, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
  return { ctx, page, errors };
}

// Type badge text by row hash, for the rows on screen.
const typeByHash = () => {
  const out = {};
  for (const tr of document.querySelectorAll('#pktBody tr[data-hash]')) {
    const b = tr.querySelector('.col-type .badge');
    if (b) out[tr.getAttribute('data-hash')] = b.textContent.trim();
  }
  return out;
};

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1986 channel data names — E2E against ${BASE} ===`);

  for (const vp of VIEWPORTS) {
    const tag = vp.width + 'x' + vp.height;

    if (vp.width < 768) {
      // The phone layout caps the time window at 3 h (normalizeTimeWindow),
      // and the seeded rows are months old: each row is reached by hash.
      await step(tag + ': each row names what it holds (Picture, Road Events)', async () => {
        for (const [hash, want] of [[HASH_IM4, 'Picture'], [HASH_IM3, 'Picture'], [HASH_IM5, 'Picture'], [HASH_APP, 'Road Events']]) {
          const h = await openPackets(browser, vp, 'timeWindow=0&hash=' + hash);
          try {
            await h.page.waitForSelector('#pktBody tr[data-hash="' + hash + '"]', { timeout: 15000 });
            const types = await h.page.evaluate(typeByHash);
            assert(types[hash] === want, hash + ': ' + JSON.stringify(types));
            assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' | '));
          } finally { await h.ctx.close(); }
        }
      });
    } else {
    await step(tag + ': the filter data == Picture lists the three pictures, each named "Picture"', async () => {
      const h = await openPackets(browser, vp, 'timeWindow=0&filter=' + encodeURIComponent('data == Picture'));
      try {
        const { page } = h;
        await page.waitForFunction((hs) => hs.every((x) => document.querySelector('#pktBody tr[data-hash="' + x + '"]')),
          [HASH_IM4, HASH_IM3, HASH_IM5], { timeout: 15000 });
        const types = await page.evaluate(typeByHash);
        for (const hash of [HASH_IM4, HASH_IM3, HASH_IM5]) assert(types[hash] === 'Picture', hash + ' ' + JSON.stringify(types));
        assert(!(HASH_APP in types), 'the app data row passed data == Picture: ' + JSON.stringify(types));
        assert(Object.values(types).every((t) => t === 'Picture'), 'a non-picture row passed: ' + JSON.stringify(types));
        assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' | '));
      } finally { await h.ctx.close(); }
    });

    await step(tag + ': app data is named by its app, and type == "Channel Data" lists it with the pictures', async () => {
      const h = await openPackets(browser, vp, 'timeWindow=0&filter=' + encodeURIComponent('type == "Channel Data" && payload.channel == "#test"'));
      try {
        const { page } = h;
        await page.waitForFunction((x) => document.querySelector('#pktBody tr[data-hash="' + x + '"]'), HASH_APP, { timeout: 15000 });
        const types = await page.evaluate(typeByHash);
        assert(types[HASH_APP] === 'Road Events', JSON.stringify(types));
        assert(types[HASH_IM4] === 'Picture', JSON.stringify(types));
      } finally { await h.ctx.close(); }
    });

    }

    await step(tag + ': the detail of a picture says Picture, its sender and size, and never shows its bytes', async () => {
      const h = await openPackets(browser, vp, 'timeWindow=0&hash=' + HASH_IM4);
      try {
        const { page } = h;
        await page.waitForSelector('#pktBody tr[data-hash="' + HASH_IM4 + '"]', { timeout: 15000 });
        const details = await page.$eval('#pktBody tr[data-hash="' + HASH_IM4 + '"] .col-details', (el) => el.textContent);
        assert(/Picture from Pixel Tester/.test(details) && /27 bytes/.test(details), details);
        await page.click('#pktBody tr[data-hash="' + HASH_IM4 + '"]');
        await page.waitForSelector('.detail-title .badge', { timeout: 10000 });
        const title = await page.$eval('.detail-title .badge', (el) => el.textContent.trim());
        assert(title === 'Picture', 'detail title badge: ' + title);
        const body = await page.evaluate(() => document.body.innerText);
        assert(body.indexOf(IM4_BLOB.slice(26)) === -1, 'the picture bytes are shown as text');
        assert(await page.$('canvas.channel-picture-canvas') === null, 'a picture is drawn on the Packets page');
      } finally { await h.ctx.close(); }
    });
  }

  for (const vp of VIEWPORTS) await step('Live ' + vp.width + 'x' + vp.height + ': a picture arriving over the WebSocket is a "Picture" row with its sender', async () => {
    const ctx = await browser.newContext({ viewport: vp });
    const sockets = [];
    await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
    const page = await ctx.newPage();
    try {
      await page.goto(BASE + '/?r=' + Date.now() + '#/live', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
      const send = (m) => sockets[sockets.length - 1].send(JSON.stringify(m));
      const payload = { type: 'GRP_DATA', channel: '#test', channelHash: 17, channelHashHex: '11', decryptionStatus: 'decrypted',
        dataType: 288, dataLen: IM4_BLOB.length / 2, decryptedBlob: IM4_BLOB };
      send({ type: 'packet', data: {
        id: 1986901, hash: '1986e2e000000001', observer_id: 'obs1986', observer_name: 'E2E-1986', snr: 5, rssi: -90,
        raw_hex: '190011198601a1', timestamp: new Date().toISOString(),
        decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload, path: { hops: [] } },
      } });
      // The phone layout keeps the feed panel closed: the row is there, hidden.
      await page.waitForSelector('#liveFeed .live-feed-item[data-hash="1986e2e000000001"]', { timeout: 10000, state: 'attached' });
      const row = await page.$eval('#liveFeed .live-feed-item[data-hash="1986e2e000000001"]', (el) => ({
        type: el.querySelector('.feed-type').textContent.trim(), text: el.querySelector('.feed-text').textContent.trim() }));
      assert(row.type === 'Picture', JSON.stringify(row));
      assert(row.text === 'Pixel Tester', JSON.stringify(row));
      if (vp.width < 768) return;
      await page.click('#liveFeed .live-feed-item[data-hash="1986e2e000000001"]');
      await page.waitForSelector('.feed-detail-card', { timeout: 5000 });
      const card = await page.$eval('.feed-detail-card .panel-header', (el) => el.textContent);
      assert(/Picture/.test(card) && /Pixel Tester/.test(card), card);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
