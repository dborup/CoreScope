/**
 * E2E for #2057: what Channels says about a picture.
 *
 * Needs test-fixtures/seed-2057-picture-details.sql (scripts/prepare-e2e-
 * fixture.sh applies it): real pictures from the public channel #test, sent
 * as channel text on #test by "Picture Sender":
 *   346a11fcec70a053  16x16, 3 colours, 41 bytes, an 89-byte frame, heard by
 *                     three observers on 10 May and, as the very same packet,
 *                     by three more receptions on 13 May (6x by 5 observers);
 *   47388238f493696b  16x16, 2 colours, 20 bytes, a 68-byte frame, heard
 *                     twice four minutes apart;
 *   2554317db26c2038 and 8070bd70d918a21e  the same 106-byte, 8-colour
 *                     picture sent as two packets.
 *
 * At 1280x800, 375x560 and 360x640 (real taps from a cold start on the
 * phones), light and dark: before a press the block says "41 bytes (IM4) ·
 * 89 bytes on the air", "Airtime: at least N s in all, sent on by at least 2
 * repeaters · What does it cost?" (#2067: its paths hold two hop hashes; a
 * picture without the figure keeps "On the air: 89 bytes, about 0.7 s each
 * time it is sent on")
 * and "Sent more than once, first <date time>", and nothing is
 * decoded or loaded; after Show picture the bar says "16 × 16 pixels · 3
 * colours · 41 bytes (IM4)" and the canvas's label gives size and colours;
 * the meta line says "6× heard by 5 observers"; text at least 12 px with AA
 * contrast, no sideways scroll; What does it cost? explains, and its link
 * opens Tools › What does a message cost?; a live picture gets the same lines (through the page's own
 * WebSocket); a loaded picture heard again live says the plain "N× heard",
 * never a count that may be wrong, and "Sent more than once" at once once
 * the reception is more than an hour after the first; the two sendings of the
 * 106-byte picture are two messages, neither "sent more than once";
 * channelPictures off shows none of it.
 *
 * Run: BASE_URL=http://localhost:13581 node test-2057-picture-details-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const CH = '#test';
const H3 = '346a11fcec70a053';   // 3 colours, sent twice (days apart)
const H2 = '47388238f493696b';   // 2 colours, heard twice minutes apart
const H8A = '2554317db26c2038';  // 8 colours, first packet
const H8B = '8070bd70d918a21e';  // the same picture, a second packet
const TEXT3 = 'im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC"~7AeVAA';
const TEXT2 = 'im4:TaI@wXXXhH}Qt[#A5F*`4FAA';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const block = (hash) => `[data-ch-pic="${hash}"]`;
const flat = (s) => String(s).replace(/\s+/g, ' ').trim();

const VIEWS = [
  { width: 1280, height: 800, theme: 'light' },
  { width: 375, height: 560, theme: 'light', touch: true },
  { width: 360, height: 640, theme: 'dark', touch: true },
  { width: 1280, height: 800, theme: 'dark' },
];

async function open(browser, v, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(v.touch ? { viewport: { width: v.width, height: v.height }, hasTouch: true, isMobile: true } : { viewport: { width: v.width, height: v.height } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* storage off */ } }, v.theme);
  const safe = (fn) => async (route) => { try { await fn(route); } catch (e) { if (!/closed/i.test(String(e && e.message))) throw e; } };
  if (opts.off) {
    await ctx.route('**/api/config/client', safe(async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.channelPictures = false;
      delete body.frameAirtimeMs;
      await route.fulfill({ response: res, json: body });
    }));
  }
  // opts.ws: the page's WebSocket, played by the test; nothing else arrives on it.
  const sockets = [];
  if (opts.ws) await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  const sendLive = (msgs) => { for (const m of msgs) sockets[sockets.length - 1].send(JSON.stringify(m)); };
  const page = await ctx.newPage();
  const errors = [], decoder = [], messageRequests = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('request', (r) => {
    if (/mcoimg/.test(r.url())) decoder.push(r.url());
    if (/\/api\/channels\/[^/]+\/messages/.test(r.url())) messageRequests.push(r.url());
  });
  await page.goto(BASE + '/?r=' + Date.now() + '#/channels/' + encodeURIComponent(CH), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((h) => {
    const s = window._channelsGetStateForTest && window._channelsGetStateForTest();
    return s && s.messages.some((m) => m.packetHash === h);
  }, H3, { timeout: 20000 });
  return { ctx, page, errors, decoder, messageRequests, sendLive };
}

// A reception of a #test text as the server broadcasts it (store.go): the
// frame, the packet's first reception, and this reception's time.
function wsPacket(hash, text, obs, at, firstSeen, frameBytes) {
  const raw = '15' + '00' + '11' + 'ab'.repeat(frameBytes - 3);
  return { type: 'packet', data: {
    id: 2057900, hash, observer_id: obs, observer_name: obs, snr: 5, raw_hex: raw, first_seen: firstSeen,
    packet: { observer_name: obs, observation_timestamp: at, raw_hex: raw },
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: CH, text: text, path_len: 0 }, path: { hops: [] } },
  } };
}
const dateTimeIn = (page, iso) => page.evaluate((t) => { const d = new Date(t); return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }, iso);

// Real input: a tap on a phone, a click otherwise.
async function press(page, v, sel) {
  const el = page.locator(sel).first();
  await el.scrollIntoViewIfNeeded();
  if (v.touch) await el.tap(); else await el.click();
}

// WCAG contrast of an element's text against the first opaque background behind it.
async function contrastOf(page, sel) {
  return page.$eval(sel, (el) => {
    const parse = (c) => { const m = (c.match(/[\d.]+/g) || []).map(Number); return { rgb: m.slice(0, 3), a: m.length > 3 ? m[3] : 1 }; };
    const lum = (rgb) => { const [r, g, b] = rgb.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    let bg = null;
    for (let n = el; n && !bg; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c.a > 0.99) bg = c.rgb;
    }
    if (!bg) bg = parse(getComputedStyle(document.body).backgroundColor).rgb;
    const fg = parse(getComputedStyle(el).color).rgb;
    const a = lum(fg), b = lum(bg);
    return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), size: parseFloat(getComputedStyle(el).fontSize) };
  });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2057 picture details — E2E against ${BASE} ===`);

  for (const v of VIEWS) {
    const tag = `${v.width}x${v.height} ${v.theme}`;

    await step(`${tag}: before a press, bytes, format, airtime and the earlier sending; nothing decoded`, async () => {
      const { ctx, page, errors, decoder } = await open(browser, v);
      try {
        await page.waitForSelector(block(H3), { timeout: 10000 });
        const r = await page.evaluate((hs) => {
          const table = window.MC_FRAME_AIRTIME_MS;
          const out = { table89: table && table[89], table68: table && table[68], at89: window.ChannelPicture.airtimeText(table[89]), at68: window.ChannelPicture.airtimeText(table[68]) };
          // #2067: H3's paths hold 2 different hop hashes; its frame without them is 85 bytes.
          const s3 = 3 * (table[85] - 0.5) / 1000;
          out.h3 = s3 >= 10 ? Math.floor(s3) + ' s' : (Math.floor(s3 * 10) / 10).toFixed(1) + ' s';
          out.blocks = hs.map((h) => {
            const el = document.querySelector(`[data-ch-pic="${h}"]`);
            const msg = el && el.closest('.ch-msg');
            return el && {
              text: el.innerText.replace(/\s+/g, ' ').trim(),
              facts: Array.from(el.querySelectorAll('.ch-pic-facts')).map((f) => f.textContent.replace(/\s+/g, ' ').trim()),
              meta: msg.querySelector('.ch-msg-meta').textContent.replace(/\s+/g, ' ').trim(),
              button: !!el.querySelector('.ch-pic-facts button.ch-airtime-btn[aria-controls]'),
            };
          });
          const first = new Date('2026-05-10T09:00:00Z');
          out.firstText = first.toLocaleDateString() + ' ' + first.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          return out;
        }, [H3, H2, H8A, H8B]);
        const [b3, b2, b8a, b8b] = r.blocks;
        assert(r.table89 === 652 && r.at89 === '0.7 s', 'the default preset: 89 bytes take 652 ms: ' + JSON.stringify(r));
        const air = (n) => (v.width > 480 ? ` · ${n} bytes on the air` : ''); // #2067: where it fits
        assert(b3.text.indexOf('41 bytes (IM4)' + air(89)) >= 0, b3.text);
        assert(b3.facts[0] === `Airtime: at least ${r.h3} in all, sent on by at least 2 repeaters · What does it cost?`, JSON.stringify(b3.facts));
        assert(b3.button, 'What does it cost? is a button');
        assert(b3.facts[1] === 'Sent more than once, first ' + r.firstText, JSON.stringify(b3.facts));
        assert(/6× heard by 5 observers/.test(b3.meta) && !/· 5 observers/.test(b3.meta), b3.meta);
        // The phrase stays on one line, also on a 360 px phone.
        const heard = await page.$eval(block(H3), (el) => {
          const h = el.closest('.ch-msg').querySelector('.ch-meta-heard');
          return { rects: h.getClientRects().length, nowrap: getComputedStyle(h).whiteSpace };
        });
        assert(heard.rects === 1 && heard.nowrap === 'nowrap', 'heard phrase on one line: ' + JSON.stringify(heard));
        assert(b2.text.indexOf('20 bytes (IM4)' + air(68)) >= 0 && b2.facts.length === 1 && b2.facts[0].startsWith('Airtime: '), 'minutes apart is not a second sending: ' + JSON.stringify(b2));
        assert(/2× heard by 2 observers/.test(b2.meta), b2.meta);
        for (const b of [b8a, b8b]) {
          assert(b.text.indexOf('106 bytes (IM4)' + air(150)) >= 0 && b.facts.length === 1 && /^Airtime: /.test(b.facts[0]), 'each sending on its own: ' + JSON.stringify(b));
        }
        assert(!/pixels|colour/.test(b3.text + b2.text), 'pixels and colours need the decoder');
        assert(await page.locator('#chMessages canvas').count() === 0, 'nothing drawn before a press');
        assert(decoder.length === 0, 'decoder loaded before a press: ' + decoder);
        // Readable: 12 px or more and AA contrast, in this theme.
        for (const sel of [block(H3) + ' .ch-pic-facts', block(H3) + ' .ch-pic-facts .ch-airtime-btn', block(H3) + ' .ch-pic-size']) {
          const c = await contrastOf(page, sel);
          assert(c.size >= 12 && c.ratio >= 4.5, sel + ' ' + JSON.stringify(c));
        }
        const overflow = await page.evaluate(() => ({ doc: document.scrollingElement.scrollWidth - window.innerWidth, list: (() => { const l = document.getElementById('chMessages'); return l.scrollWidth - l.clientWidth; })() }));
        assert(overflow.doc <= 0 && overflow.list <= 0, 'sideways scroll: ' + JSON.stringify(overflow));
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: Show picture: "16 × 16 pixels · N colours · bytes (IM4)" under it, the cost lines below, the label for screen readers`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        for (const [h, n, bytes, frame] of [[H3, 3, 41, 89], [H2, 2, 20, 68], [H8A, 8, 106, 150]]) {
          await press(page, v, block(h) + ' [data-ch-pic-show]');
          await page.waitForSelector(block(h) + ' canvas', { timeout: 10000 });
          const r = await page.$eval(block(h), (el) => {
            const cv = el.querySelector('canvas').getBoundingClientRect();
            const bar = el.querySelector('.ch-pic-bar');
            const facts = el.querySelector('.ch-pic-facts');
            const bubble = el.closest('.ch-msg-bubble').getBoundingClientRect();
            return {
              bar: (bar.querySelector('[data-ch-pic-hide]').textContent + bar.querySelector('.ch-pic-size').innerText).replace(/\s+/g, ' ').trim(),
              label: el.querySelector('canvas').getAttribute('aria-label'),
              barTop: bar.getBoundingClientRect().top, canvasBottom: cv.bottom,
              factsTop: facts ? facts.getBoundingClientRect().top : null, barBottom: bar.getBoundingClientRect().bottom,
              inBubble: bar.getBoundingClientRect().right <= bubble.right + 0.5 && (!facts || facts.getBoundingClientRect().right <= bubble.right + 0.5),
              barSize: parseFloat(getComputedStyle(bar.querySelector('.ch-pic-size')).fontSize),
            };
          });
          assert(r.bar === `Hide16 × 16 pixels · ${n} colours · ${bytes} bytes (IM4)` + (v.width > 480 ? ` · ${frame} bytes on the air` : ''), JSON.stringify(r));
          assert(r.label === `Picture from Picture Sender, 16 × 16 pixels, ${n} colours, ${bytes} bytes`, r.label);
          assert(r.barTop >= r.canvasBottom - 0.5 && r.factsTop >= r.barBottom - 0.5, 'picture, then the bar, then the cost lines: ' + JSON.stringify(r));
          assert(r.inBubble && r.barSize >= 12, JSON.stringify(r));
        }
        const c = await contrastOf(page, block(H3) + ' .ch-pic-bar .ch-pic-size');
        assert(c.ratio >= 4.5, 'bar contrast ' + JSON.stringify(c));
        const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
        assert(overflow <= 0, 'sideways scroll after opening: ' + overflow);
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  for (const v of [VIEWS[0], VIEWS[1]]) {
    const tag = `${v.width}x${v.height}`;

    await step(`${tag}: What does it cost? explains; its link opens Tools › What does a message cost?`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        await press(page, v, block(H3) + ' .ch-pic-facts .ch-airtime-btn');
        await press(page, v, '#chAirtimeExplain a');
        await page.waitForFunction(() => location.hash === '#/tools/message-cost', null, { timeout: 5000 });
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: a live picture gets the same lines; heard again by another observer, the meta line counts both`, async () => {
      const { ctx, page, errors, messageRequests, sendLive } = await open(browser, v, { ws: true });
      try {
        const before = messageRequests.length;
        const now = new Date().toISOString();
        sendLive(['obsLiveA', 'obsLiveB'].map((o) => wsPacket('2057e2e000000001', 'Live Sender: ' + TEXT3, o, now, '2026-12-20T08:15:00Z', 89)));
        await page.waitForFunction((sel) => {
          const el = document.querySelector(sel);
          return el && /2× heard/.test(el.closest('.ch-msg').querySelector('.ch-msg-meta').textContent);
        }, block('2057e2e000000001'), { timeout: 5000 });
        const r = await page.$eval(block('2057e2e000000001'), (el) => ({
          text: el.innerText.replace(/\s+/g, ' ').trim(),
          facts: Array.from(el.querySelectorAll('.ch-pic-facts')).map((f) => f.textContent.replace(/\s+/g, ' ').trim()),
          meta: el.closest('.ch-msg').querySelector('.ch-msg-meta').textContent.replace(/\s+/g, ' ').trim(),
          at: window.ChannelPicture.airtimeText(window.MC_FRAME_AIRTIME_MS[89]),
        }));
        assert(/41 bytes \(IM4\)/.test(r.text), r.text);
        assert(r.facts[0] === `On the air: 89 bytes, about ${r.at} each time it is sent on · What does it cost?`, JSON.stringify(r.facts));
        assert(r.facts[1] === 'Sent more than once, first ' + await dateTimeIn(page, '2026-12-20T08:15:00Z'), JSON.stringify(r.facts));
        assert(/2× heard by 2 observers/.test(r.meta), r.meta);
        assert(messageRequests.length === before, 'no request per message');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    // The issue's case: a loaded picture heard again, as the very same
    // packet, while the page is open. The list knows the server's count of
    // observers but not their names, so the meta line says the plain "N×
    // heard" rather than a count that may be wrong; a reception more than
    // an hour after the first says "Sent more than once" at once.
    await step(`${tag}: a loaded picture heard again live: no observer count that may be wrong, "Sent more than once" at once`, async () => {
      const { ctx, page, errors, messageRequests, sendLive } = await open(browser, v, { ws: true });
      try {
        await page.waitForSelector(block(H2), { timeout: 10000 });
        const read = (h) => page.$eval(block(h), (el) => ({
          facts: Array.from(el.querySelectorAll('.ch-pic-facts')).map((f) => f.textContent.replace(/\s+/g, ' ').trim()),
          meta: el.closest('.ch-msg').querySelector('.ch-msg-meta').textContent.replace(/\s+/g, ' ').trim(),
        }));
        const b2 = await read(H2), b3 = await read(H3);
        assert(b2.facts.length === 1 && /2× heard by 2 observers/.test(b2.meta), 'loaded: ' + JSON.stringify(b2));
        assert(/6× heard by 5 observers/.test(b3.meta), 'loaded: ' + b3.meta);
        const before = messageRequests.length;
        const now = new Date().toISOString();
        sendLive([
          wsPacket(H2, 'Picture Sender: ' + TEXT2, 'obsLate', now, '2026-05-11T10:00:00Z', 68),
          wsPacket(H3, 'Picture Sender: ' + TEXT3, 'obsLiveX', now, '2026-05-10T09:00:00Z', 89),
        ]);
        await page.waitForFunction((sel) => document.querySelector(sel).querySelectorAll('.ch-pic-facts').length === 2, block(H2), { timeout: 5000 });
        const a2 = await read(H2), a3 = await read(H3);
        assert(a2.facts[1] === 'Sent more than once, first ' + await dateTimeIn(page, '2026-05-11T10:00:00Z'), JSON.stringify(a2.facts));
        assert(/(^| · )3× heard( · |$)/.test(a2.meta) && !/heard by|observer/.test(a2.meta), a2.meta);
        assert(/(^| · )7× heard( · |$)/.test(a3.meta) && !/heard by|observer/.test(a3.meta), a3.meta);
        const heard = await page.$$eval('.ch-meta-heard', (els) => els.map((e) => e.textContent));
        assert(!heard.some((t) => /^[37]× heard by/.test(t)), 'no count for the two: ' + heard);
        assert(messageRequests.length === before, 'no request per message');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: channelPictures off: none of the picture lines, and the meta line as before`, async () => {
      const { ctx, page, errors, decoder } = await open(browser, v, { off: true });
      try {
        await page.waitForFunction(() => /im4:HcI@/.test(document.getElementById('chMessages').textContent), null, { timeout: 5000 });
        const r = await page.evaluate(() => ({
          pic: document.querySelectorAll('[data-ch-pic]').length,
          facts: document.querySelectorAll('.ch-pic-facts').length,
          text: document.getElementById('chMessages').textContent,
        }));
        assert(r.pic === 0 && r.facts === 0 && !/On the air|Sent more than once/.test(r.text), JSON.stringify({ pic: r.pic, facts: r.facts }));
        assert(/6× heard · /.test(flat(r.text)) && !/heard by/.test(r.text), 'meta line as before');
        assert(decoder.length === 0);
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
