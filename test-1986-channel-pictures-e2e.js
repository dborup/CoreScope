/**
 * E2E for #1986 step 2: small pictures in Channels.
 *
 * Needs test-fixtures/seed-1986-channel-data.sql and
 * seed-1986-channel-pictures.sql (scripts/prepare-e2e-fixture.sh applies
 * both): on #test, an im4 and an im3 picture and an im5 picture sent as
 * channel data, and an im4 picture, a damaged im4 text and an im: text sent
 * as channel text, all dated before every other fixture row.
 *
 * At 1280x800 and 375x560: each picture is one message with a Show picture
 * button and nothing drawn before a press; the decoder loads on the first
 * press only, from this server; the drawing is sharp, at most 192 px, with
 * an aria-label naming the sender and size; Hide, Damaged picture and
 * Unsupported picture format keep the original text one press away; a
 * picture from the live feed is one message, once; a shown picture stays
 * shown when the list is drawn again; channelPictures off keeps the text.
 * Live packets are sent into the page's own WebSocket, so the page's whole
 * way from the socket to the list is tested (#2058: a test hook used to hide
 * that the socket handler skipped the picture step).
 *
 * Review of PR 1995: quick presses while a slow decoder loads give one
 * picture and one Hide button; a decoder that fails to load says so, is not
 * cached and loads on the next press; a re-render keeps the drawn canvas
 * (nothing decoded or painted again); a picture text shaped like markup
 * reaches the page as text only; another channel (and back) and leaving
 * Channels forget the opened pictures: Show picture again, nothing opens by
 * itself (real taps at 375x560).
 *
 * Run: BASE_URL=http://localhost:13581 node test-1986-channel-pictures-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const CH = '#test';
const HASH_IM4 = 'e7385e4d48b50f6c';     // channel data, im4
const HASH_IM3 = '6afd539d2b27af9c';     // channel data, im3
const HASH_IM5 = 'f74d1f7accaf3423';     // channel data, im5 (no decoder)
const HASH_TEXT = 'ed048058ec56c790';    // channel text, im4
const HASH_DAMAGED = '6d2680b0b35a2682'; // channel text, damaged im4
const HASH_OLD = '7a7002f06322923e';     // channel text, im:
const HASH_MARKUP = '1161baec6a5193c9';  // channel text, im4 shaped like markup
const MARKUP_TEXT = 'im4:<img/src=x/onerror=alert(document.domain)>';
const IM4_BLOB = '0c506978656c20546573746572144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';
const IM4_TEXT = 'im4:OaI@wX{q5#LG)bE8p|ngxF;j[RUOH0CA';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 375, height: 560 }];
const block = (hash) => `[data-ch-pic="${hash}"]`;

async function openChannel(browser, viewport, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(opts.touch ? { viewport, hasTouch: true, isMobile: true } : { viewport });
  const decoderRequests = [];
  // A route still in flight when a step closes its context must not end
  // the whole run (a TargetClosedError from a route callback is uncaught).
  const safe = (fn) => async (route) => { try { await fn(route); } catch (e) { if (!/closed/i.test(String(e && e.message))) throw e; } };
  if (opts.decoder) await ctx.route('**/vendor/mcoimg-meshmonitor-*/**', safe(opts.decoder));
  if (opts.off) {
    await ctx.route('**/api/config/client', safe(async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.channelPictures = false;
      await route.fulfill({ response: res, json: body });
    }));
  }
  // The page's WebSocket, played by the test: nothing else arrives on it.
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  const sendLive = (msgs) => { for (const m of msgs) sockets[sockets.length - 1].send(JSON.stringify(m)); };
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('dialog', (d) => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  page.on('request', (r) => { if (/mcoimg/.test(r.url())) decoderRequests.push(r.url()); });
  await page.goto(BASE + '/?r=' + Date.now() + '#/channels/' + encodeURIComponent(CH), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((h) => {
    const s = window._channelsGetStateForTest && window._channelsGetStateForTest();
    return s && s.messages.some((m) => m.packetHash === h);
  }, HASH_IM4, { timeout: 20000 });
  return { ctx, page, errors, decoderRequests, sendLive };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1986 channel pictures — E2E against ${BASE} ===`);

  for (const vp of VIEWPORTS) {
    const tag = vp.width + 'x' + vp.height;

    await step(`${tag}: each picture is a message with a button, nothing drawn and no decoder before a press`, async () => {
      const { ctx, page, errors, decoderRequests } = await openChannel(browser, vp);
      try {
        await page.waitForSelector(block(HASH_IM4), { timeout: 10000 });
        const r = await page.evaluate((hs) => hs.map((h) => {
          const el = document.querySelector(`[data-ch-pic="${h}"]`);
          return el && { show: !!el.querySelector('[data-ch-pic-show]'), text: el.innerText.replace(/\s+/g, ' ').trim() };
        }), [HASH_IM4, HASH_IM3, HASH_TEXT, HASH_DAMAGED, HASH_IM5, HASH_OLD]);
        assert(r.every(Boolean), 'a picture block is missing: ' + JSON.stringify(r));
        assert(r[0].show && r[1].show && r[2].show && r[3].show, 'Show picture on im4/im3, both ways: ' + JSON.stringify(r));
        assert(/27 bytes \(IM4\)/.test(r[0].text) && /22 bytes \(IM3\)/.test(r[1].text), JSON.stringify(r));
        assert(/Unsupported picture format/.test(r[4].text) && /Unsupported picture format/.test(r[5].text), JSON.stringify(r));
        assert(await page.locator('#chMessages canvas, #chMessages img').count() === 0, 'something drawn before a press');
        assert(decoderRequests.length === 0, 'decoder loaded before a press: ' + decoderRequests);
        // One message each: the channel data pictures are listed once.
        const counts = await page.evaluate((hs) => {
          const s = window._channelsGetStateForTest();
          return hs.map((h) => s.messages.filter((m) => m.packetHash === h).length);
        }, [HASH_IM4, HASH_IM3, HASH_IM5, HASH_TEXT]);
        assert(counts.every((n) => n === 1), 'messages per picture: ' + counts);
        // The button is a 44 px tap target on a phone.
        const btn = await page.locator(block(HASH_IM4) + ' [data-ch-pic-show]').boundingBox();
        if (vp.width < 768) assert(btn.height >= 44 && btn.width >= 44, 'tap box ' + JSON.stringify(btn));
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: Show picture draws it sharp, at most 192 px, named for screen readers; Hide takes it away`, async () => {
      const { ctx, page, errors, decoderRequests, sendLive } = await openChannel(browser, vp);
      try {
        const el = page.locator(block(HASH_IM4));
        await el.scrollIntoViewIfNeeded();
        await el.locator('[data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_IM4) + ' canvas', { timeout: 10000 });
        const c = await page.$eval(block(HASH_IM4) + ' canvas', (cv) => {
          const box = cv.getBoundingClientRect();
          const ctx2 = cv.getContext('2d');
          const px = (x, y) => Array.from(ctx2.getImageData(Math.floor(x * cv.width), Math.floor(y * cv.height), 1, 1).data);
          return {
            w: box.width, h: box.height, rendering: getComputedStyle(cv).imageRendering, label: cv.getAttribute('aria-label'),
            role: cv.getAttribute('role'), border: getComputedStyle(cv).borderTopWidth,
            corner: px(0.02, 0.02), centre: px(0.5, 0.5), focus: document.activeElement && document.activeElement.textContent,
            size: cv.closest('[data-ch-pic]').querySelector('.ch-pic-bar').textContent,
          };
        });
        assert(c.w <= 192 && c.h <= 192 && c.w >= 150, 'size ' + c.w + 'x' + c.h);
        assert(c.w <= vp.width, 'fits the screen');
        assert(c.rendering === 'pixelated', 'image-rendering ' + c.rendering);
        assert(c.role === 'img' && c.label === 'Picture from Pixel Tester, 16 × 16 pixels, 4 colours, 27 bytes', c.label);
        assert(c.border === '1px', 'border ' + c.border);
        // The test picture: a red frame around a white field.
        assert(c.corner[0] > 200 && c.corner[1] < 80 && c.corner[3] === 255, 'red frame ' + c.corner);
        assert(c.centre[0] > 200 && c.centre[1] > 200 && c.centre[2] > 200, 'white field ' + c.centre);
        assert(/Hide/.test(c.focus), 'focus on Hide: ' + c.focus);
        // #2067: the frame's bytes may follow (" · N bytes on the air").
        assert(/^Hide16 × 16 pixels · 4 colours · 27 bytes \(IM4\)( · \d+ bytes on the air)?$/.test(c.size), c.size);
        assert(decoderRequests.length === 1, 'one decoder request: ' + decoderRequests);
        assert(new URL(decoderRequests[0]).origin === new URL(BASE).origin, 'from this server: ' + decoderRequests[0]);
        assert(/\/vendor\/mcoimg-meshmonitor-46a0d4b\//.test(decoderRequests[0]), decoderRequests[0]);

        // The same picture sent as channel text shows the same way.
        await page.locator(block(HASH_TEXT) + ' [data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_TEXT) + ' canvas', { timeout: 5000 });
        assert(await page.$eval(block(HASH_TEXT) + ' canvas', (cv) => cv.getAttribute('aria-label')) === 'Picture from Text Tester, 16 × 16 pixels, 4 colours, 27 bytes');
        await page.locator(block(HASH_IM3) + ' [data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_IM3) + ' canvas', { timeout: 5000 });
        assert(decoderRequests.length === 1, 'the decoder is loaded once');

        // A re-render (a new live message) keeps them shown: the same drawn
        // canvases, put back, with nothing decoded or painted again.
        const keep = await page.evaluate((hs) => {
          hs.forEach((h, i) => { document.querySelector(`[data-ch-pic="${h}"] canvas`).__keep1995 = i + 1; });
          return window.ChannelPicture._stats.decodes;
        }, [HASH_IM4, HASH_TEXT, HASH_IM3]);
        await page.evaluate(() => window._channelsRenderMessagesForTest());
        sendLive([{ type: 'packet', data: {
          id: 1986903, hash: '1986e2e000000004', observer_id: 'obsA', observer_name: 'obsA', snr: 5,
          decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: CH, decryptionStatus: 'decrypted', sender: 'Live Tester', text: 'Live Tester: a new message' }, path: { hops: [] } },
        } }]);
        await page.waitForFunction(() => /a new message/.test(document.getElementById('chMessages').textContent), null, { timeout: 5000 });
        await page.waitForSelector(block(HASH_IM4) + ' canvas', { timeout: 5000 });
        const after = await page.evaluate((hs) => ({
          marks: hs.map((h) => { const c = document.querySelectorAll(`[data-ch-pic="${h}"] canvas`); return c.length === 1 ? c[0].__keep1995 : 'canvases: ' + c.length; }),
          decodes: window.ChannelPicture._stats.decodes,
          live: !!document.querySelector('#chMessages') && /a new message/.test(document.getElementById('chMessages').textContent),
        }), [HASH_IM4, HASH_TEXT, HASH_IM3]);
        assert(after.live, 'the live message was drawn (the list was rendered again)');
        assert(JSON.stringify(after.marks) === '[1,2,3]', 'the same canvases after the re-render: ' + JSON.stringify(after.marks));
        assert(after.decodes === keep, 'nothing decoded again: ' + keep + ' -> ' + after.decodes);

        await page.locator(block(HASH_IM4) + ' [data-ch-pic-hide]').click();
        assert(await page.locator(block(HASH_IM4) + ' canvas').count() === 0, 'Hide removes the drawing');
        assert(await page.locator(block(HASH_IM4) + ' [data-ch-pic-show]').isVisible(), 'Show picture is back');
        assert(await page.evaluate(() => document.activeElement && document.activeElement.hasAttribute('data-ch-pic-show')), 'focus back on Show picture');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: Damaged picture and Unsupported picture format keep the original text one press away`, async () => {
      const { ctx, page, errors } = await openChannel(browser, vp);
      try {
        await page.locator(block(HASH_DAMAGED) + ' [data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_DAMAGED) + '.ch-pic-damaged', { timeout: 10000 });
        const d = page.locator(block(HASH_DAMAGED));
        assert(/Damaged picture/.test(await d.innerText()), await d.innerText());
        assert(await d.locator('canvas').count() === 0);
        await d.locator('[data-ch-pic-orig]').click();
        assert((await d.locator('.ch-pic-orig').innerText()) === 'im4:zzzzzzzzzzzzzzzzzzzzzzzz');
        const old = page.locator(block(HASH_OLD));
        assert(!(await old.locator('.ch-pic-orig').isVisible()));
        await old.locator('[data-ch-pic-orig]').click();
        assert((await old.locator('.ch-pic-orig').innerText()) === 'im:ABCDEFGHIJKLmnop');
        assert((await old.locator('[data-ch-pic-orig]').getAttribute('aria-expanded')) === 'true');
        await old.locator('[data-ch-pic-orig]').click();
        assert(!(await old.locator('.ch-pic-orig').isVisible()), 'pressed again: hidden');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: quick presses while a slow decoder loads give one picture and one Hide button`, async () => {
      const slow = async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); };
      const { ctx, page, errors, decoderRequests } = await openChannel(browser, vp, { decoder: slow });
      try {
        const hs = [HASH_IM4, HASH_IM3, HASH_TEXT];
        await page.waitForSelector(block(HASH_IM4), { timeout: 10000 });
        // Four presses on each in one go, all before the decoder arrives.
        await page.evaluate((list) => list.forEach((h) => {
          const b = document.querySelector(`[data-ch-pic="${h}"] [data-ch-pic-show]`);
          for (let i = 0; i < 4; i++) b.click();
        }), hs);
        await page.waitForFunction((list) => list.every((h) => document.querySelector(`[data-ch-pic="${h}"] canvas`)), hs, { timeout: 10000 });
        // A press on a picture already shown (its button is hidden) adds nothing either.
        await page.evaluate((h) => document.querySelector(`[data-ch-pic="${h}"] [data-ch-pic-show]`).click(), HASH_IM4);
        await page.waitForTimeout(400);
        const n = await page.evaluate((list) => list.map((h) => {
          const el = document.querySelector(`[data-ch-pic="${h}"]`);
          return [el.querySelectorAll('canvas').length, el.querySelectorAll('[data-ch-pic-hide]').length, el.getAttribute('aria-busy')];
        }), hs);
        assert(JSON.stringify(n) === JSON.stringify(hs.map(() => [1, 1, null])), 'canvases, Hide buttons, aria-busy per picture: ' + JSON.stringify(n));
        assert(decoderRequests.length === 1, 'one decoder request: ' + decoderRequests.length);
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    if (vp.width === 375) await step(`${tag}: another channel, and back, forgets the opened pictures (real taps)`, async () => {
      const { ctx, page, errors } = await openChannel(browser, vp, { touch: true });
      try {
        const tap = async (sel) => { const l = page.locator(sel).first(); await l.waitFor({ state: 'visible', timeout: 10000 }); await l.tap(); };
        const pics = () => page.evaluate((h) => {
          const el = document.querySelector(`[data-ch-pic="${h}"]`);
          return { canvases: el ? el.querySelectorAll('canvas').length : -1, show: !!(el && el.querySelector('[data-ch-pic-show]') && !el.querySelector('[data-ch-pic-show]').hidden),
            drawn: window.ChannelPicture._drawn.size, shown: window.ChannelPicture._shown.size };
        }, HASH_IM4);
        await tap(`${block(HASH_IM4)} [data-ch-pic-show]`);
        await page.waitForSelector(`${block(HASH_IM4)} canvas`, { timeout: 10000 });
        let st = await pics();
        assert(st.canvases === 1 && st.drawn === 1, 'opened: ' + JSON.stringify(st));
        await tap('.ch-back');
        const other = await page.evaluate((c) => {
          const rows = Array.from(document.querySelectorAll('.ch-item[data-hash], .ch-row[data-hash]'));
          const r = rows.find((x) => x.getAttribute('data-hash') !== c && !x.hasAttribute('data-encrypted'));
          return r ? r.getAttribute('data-hash') : null;
        }, CH);
        assert(other, 'a second channel in the list');
        await tap(`[data-hash="${other}"]`);
        await page.waitForFunction((c) => window._channelsGetStateForTest().selectedHash === c, other, { timeout: 10000 });
        st = await pics();
        assert(st.drawn === 0 && st.shown === 0, 'another channel: nothing kept: ' + JSON.stringify(st));
        await tap('.ch-back');
        await tap(`[data-hash="${CH}"]`);
        await page.waitForSelector(block(HASH_IM4), { timeout: 10000 });
        st = await pics();
        assert(st.canvases === 0 && st.show && st.drawn === 0 && st.shown === 0, 'back in the channel: Show picture again, nothing opened: ' + JSON.stringify(st));
        // Leaving Channels is the same.
        await tap(`${block(HASH_IM4)} [data-ch-pic-show]`);
        await page.waitForSelector(`${block(HASH_IM4)} canvas`, { timeout: 10000 });
        await page.evaluate(() => { location.hash = '#/packets'; });
        await page.waitForFunction(() => window.ChannelPicture._drawn.size === 0 && window.ChannelPicture._shown.size === 0, null, { timeout: 10000 });
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: a decoder that fails to load says so, is not cached, and loads on the next press`, async () => {
      let n = 0;
      const failFirst = async (route) => { if (++n === 1) await route.abort('failed'); else await route.continue(); };
      const { ctx, page, errors, decoderRequests } = await openChannel(browser, vp, { decoder: failFirst });
      try {
        const el = page.locator(block(HASH_IM4));
        await el.scrollIntoViewIfNeeded();
        await el.locator('[data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_IM4) + ' .ch-pic-load-note:not([hidden])', { timeout: 10000 });
        const st = await page.evaluate((h) => {
          const b = document.querySelector(`[data-ch-pic="${h}"]`);
          const visible = (sel) => { const x = b.querySelector(sel); return !!x && !x.hidden && x.getClientRects().length > 0; };
          return { text: b.innerText, damaged: b.classList.contains('ch-pic-damaged'), show: visible('[data-ch-pic-show]'), orig: visible('[data-ch-pic-orig]'), canvas: b.querySelectorAll('canvas').length };
        }, HASH_IM4);
        assert(/did not load/.test(st.text) && !/Damaged picture/.test(st.text), 'its own words: ' + st.text);
        assert(!st.damaged && st.show && !st.orig && st.canvas === 0, JSON.stringify(st));
        // Drawn again (a live message), the picture is still offered, not damaged.
        await page.evaluate(() => window._channelsRenderMessagesForTest());
        assert(!(await page.locator(block(HASH_IM4) + '.ch-pic-damaged').count()), 'not damaged after a re-render');
        await page.locator(block(HASH_IM4) + ' [data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_IM4) + ' canvas', { timeout: 10000 });
        assert(await page.locator(block(HASH_IM4) + ' .ch-pic-load-note').isHidden(), 'the note goes once it is drawn');
        assert(decoderRequests.length === 2, 'asked again: ' + decoderRequests.length);
        // A pageerror would be the failed script itself only if it threw; the aborted request is not one.
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: a picture text shaped like markup reaches the page as text only`, async () => {
      const { ctx, page, errors } = await openChannel(browser, vp);
      try {
        const b = page.locator(block(HASH_MARKUP));
        await b.waitFor({ state: 'attached', timeout: 10000 });
        assert(await page.locator('#chMessages img').count() === 0, 'no element from the text before a press');
        await b.scrollIntoViewIfNeeded();
        await b.locator('[data-ch-pic-show]').click();
        await page.waitForSelector(block(HASH_MARKUP) + '.ch-pic-damaged', { timeout: 10000 });
        await b.locator('[data-ch-pic-orig]').click();
        const shown = await b.locator('.ch-pic-orig').innerText();
        assert(shown === MARKUP_TEXT, 'Show original text shows the text as written: ' + JSON.stringify(shown));
        assert(await page.locator('#chMessages img, #chMessages [onerror]').count() === 0, 'no element made from the text');
        await page.waitForTimeout(200);
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: a channel data picture from the live feed is one message, once`, async () => {
      const { ctx, page, errors, sendLive } = await openChannel(browser, vp);
      try {
        const before = await page.evaluate((ch) => {
          const s = window._channelsGetStateForTest();
          const c = s.channels.find((x) => x.hash === ch);
          return { n: s.messages.length, count: c && c.messageCount };
        }, CH);
        const packet = (obs) => ({ type: 'packet', data: {
          id: 1986902, hash: '1986e2e000000002', observer_id: obs, observer_name: obs, snr: 5, raw_hex: '190011198601a1',
          decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload: { type: 'GRP_DATA', channel: CH, channelHash: 17, channelHashHex: '11',
            decryptionStatus: 'decrypted', dataType: 288, dataLen: IM4_BLOB.length / 2, decryptedBlob: IM4_BLOB }, path: { hops: [] } },
        } });
        // Heard by two observers: two packets with the same hash.
        sendLive([packet('obsA'), packet('obsB')]);
        await page.waitForSelector(block('1986e2e000000002'), { timeout: 5000 });
        await page.waitForFunction(() => window._channelsGetStateForTest().messages.some((m) => m.packetHash === '1986e2e000000002' && m.repeats === 2), null, { timeout: 5000 });
        const after = await page.evaluate((ch) => {
          const s = window._channelsGetStateForTest();
          const c = s.channels.find((x) => x.hash === ch);
          const m = s.messages.filter((x) => x.packetHash === '1986e2e000000002');
          return { n: s.messages.length, count: c && c.messageCount, msgs: m.length, sender: m[0] && m[0].sender, text: m[0] && m[0].text, repeats: m[0] && m[0].repeats };
        }, CH);
        assert(after.n === before.n + 1 && after.msgs === 1, JSON.stringify({ before, after }));
        assert(after.count === before.count + 1, 'channel count +1 once: ' + JSON.stringify({ before, after }));
        assert(after.sender === 'Pixel Tester' && after.text === IM4_TEXT && after.repeats === 2, JSON.stringify(after));
        const preview = await page.$eval(`#chList [data-hash="${CH}"]`, (el) => el.textContent);
        assert(/Pixel Tester: Picture/.test(preview), 'list preview: ' + preview);
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: channelPictures off: picture texts stay text and the decoder never loads`, async () => {
      const { ctx, page, errors, decoderRequests, sendLive } = await openChannel(browser, vp, { off: true });
      try {
        // Only the page is switched off here (the server side, which then lists
        // no channel data picture, is TestChannelPictures1986_OffListsAsBefore).
        assert(await page.evaluate(() => window.MC_CHANNEL_PICTURES) === false, 'the switch reached the page');
        await page.waitForFunction(() => /im4:/.test(document.getElementById('chMessages').textContent), null, { timeout: 5000 });
        assert(await page.locator('[data-ch-pic]').count() === 0, 'no picture block');
        // A live channel data picture is not turned into a message.
        // The text sent after it has arrived, so the picture has been handled.
        sendLive([{ type: 'packet', data: { hash: '1986e2e000000003',
          decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload: { type: 'GRP_DATA', channel: CH, decryptionStatus: 'decrypted', dataType: 288, dataLen: IM4_BLOB.length / 2, decryptedBlob: IM4_BLOB } } } },
        { type: 'packet', data: { hash: '1986e2e000000005',
          decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: CH, decryptionStatus: 'decrypted', sender: 'Live Tester', text: 'Live Tester: sent after the picture' } } } }]);
        await page.waitForFunction(() => window._channelsGetStateForTest().messages.some((m) => m.packetHash === '1986e2e000000005'), null, { timeout: 5000 });
        assert(await page.evaluate(() => window._channelsGetStateForTest().messages.every((m) => m.packetHash !== '1986e2e000000003')));
        assert(decoderRequests.length === 0, 'decoder loaded while off');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
