/**
 * E2E for #2067: what each channel message cost on the air, at least.
 *
 * Needs test-fixtures/seed-2067-message-airtime.sql (scripts/prepare-e2e-
 * fixture.sh applies it): on #test, senders and repeaters named as in the
 * fixture,
 *   d2ee3614dfc0ac80  a picture in a 150-byte frame (145 without its path),
 *                     heard by 8 observers, 23 different hop hashes in their
 *                     paths;
 *   c6d0febed4767b52  a text in a 96-byte frame (93), heard by 6 observers,
 *                     15 hashes;
 *   e3e153007cf096f7  a text in a 74-byte frame heard once, straight from its
 *                     sender: no hash.
 *
 * At 1280x800 and 375x560 (taps, touch) in light and 360x640 and 1280x800 in
 * dark: the meta line says "airtime at least N s" (the server's
 * relayHashCount + 1 for the sender, times the time on air of minFrameBytes
 * from the page's frameAirtimeMs, each sending at the lower edge of its whole
 * millisecond, rounded down), also for the text no repeater sent on; under
 * the picture "Airtime: at least N s in all, sent on by at least 23
 * repeaters · What does it cost?" and "41 bytes (IM4) · 150 bytes on the air"
 * above it. Either is a
 * real button (44 px tall on touch, the meta line no taller for it) that
 * opens one explanation under the message, with a link to Tools › What does a
 * message cost?, closed by Escape with the focus back on the button. AA
 * contrast, no sideways scroll.
 *
 * Live, through the page's own WebSocket (played by the test with
 * routeWebSocket, the frames going into the page's real socket handler): a
 * new message starts with its first reception's count and takes the next
 * one's, lower too (#2092); receptions of shown messages update them in place, so the list is
 * not drawn again, the scroll stays, an open explanation stays open with the
 * new figure and a drawn picture stays drawn; no request per message.
 *
 * Run: BASE_URL=http://localhost:13581 node test-2067-message-airtime-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const CH = '#test';
const PIC = 'd2ee3614dfc0ac80';
const TXT = 'c6d0febed4767b52';
const ZERO = 'e3e153007cf096f7';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const msgSel = (h) => `.ch-msg-content[data-msg-hash="${h}"]`;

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
  const sockets = [];
  // opts.newest: the channel's real response with a copy of one of the seeded
  // messages (its figure and all) as the NEWEST message, so the cold start
  // ends on a message with a figure whatever else the fixture holds.
  if (opts.newest) {
    await ctx.route('**/api/channels/*/messages*', async (route) => {
      const res = await route.fetch();
      const j = await res.json();
      const src = j.messages.find((m) => m.packetHash === opts.newest.from);
      if (src) j.messages.push(Object.assign({}, src, { packetHash: opts.newest.hash, packetId: 2068900 + j.messages.length, timestamp: new Date().toISOString() }));
      await route.fulfill({ response: res, json: j });
    });
  }
  if (opts.ws) await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  const sendLive = (msgs) => { for (const m of msgs) sockets[sockets.length - 1].send(JSON.stringify(m)); };
  const page = await ctx.newPage();
  const errors = [], messageRequests = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('request', (r) => { if (/\/api\/channels\/[^/]+\/messages/.test(r.url())) messageRequests.push(r.url()); });
  await page.goto(BASE + '/?r=' + Date.now() + '#/channels/' + encodeURIComponent(CH), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(msgSel(TXT), { timeout: 20000 });
  return { ctx, page, errors, messageRequests, sendLive };
}

// Real input: a tap on a phone, a click otherwise.
async function press(page, v, sel) {
  const el = page.locator(sel).first();
  await el.scrollIntoViewIfNeeded();
  if (v.touch) await el.tap(); else await el.click();
}

// "at least" from the page's own table, independently of message-airtime.js:
// the sender and each repeater once.
function expectSeconds(page, relays, frame) {
  return page.evaluate(([r, f]) => {
    const ms = (r + 1) * (window.MC_FRAME_AIRTIME_MS[f] - 0.5);
    const s = ms / 1000;
    return s >= 10 ? Math.floor(s) + ' s' : (Math.floor(s * 10) / 10).toFixed(1) + ' s';
  }, [relays, frame]);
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
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

// A reception of a #test message as the server broadcasts it (store.go):
// relay_hash_count and min_frame_bytes on both levels (setLiveRelayFields).
function wsPacket(hash, body, obs, relays, frame) {
  const raw = '1502aabb11' + 'cd'.repeat(frame - 4);
  const pkt = { observer_name: obs, raw_hex: raw, observation_timestamp: new Date().toISOString(), relay_hash_count: relays, min_frame_bytes: frame };
  return { type: 'packet', data: {
    id: 2067900, hash, observer_id: obs, observer_name: obs, snr: 5, raw_hex: raw, first_seen: new Date().toISOString(),
    relay_hash_count: relays, min_frame_bytes: frame, packet: pkt,
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: CH, text: body, path_len: 2 }, path: { hops: [] } },
  } };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2067 message airtime — E2E against ${BASE} ===`);

  // PR 2068 F6: without the seed every step would wait 20 s for a message
  // that is not there. Say so at once.
  const seeded = await fetch(BASE + '/api/channels/' + encodeURIComponent(CH) + '/messages?limit=500')
    .then((r) => r.json()).then((j) => [PIC, TXT, ZERO].every((h) => (j.messages || []).some((m) => m.packetHash === h)))
    .catch(() => false);
  if (!seeded) {
    console.error(`\nSEED MISSING: ${BASE} has no ${CH} message ${PIC}, ${TXT} or ${ZERO}.\n` +
      'This suite needs a fixture prepared with test-fixtures/seed-2067-message-airtime.sql:\n' +
      '  bash scripts/prepare-e2e-fixture.sh <fixture.db>   (CI does this), then start the server on it.');
    await browser.close();
    process.exit(1);
  }

  for (const v of VIEWS) {
    const tag = `${v.width}x${v.height} ${v.theme}`;

    await step(`${tag}: the meta line and the picture say what each message cost, at least`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        const r = await page.evaluate(([p, t, z]) => {
          const get = (h) => document.querySelector(`.ch-msg-content[data-msg-hash="${h}"]`);
          const flat = (s) => s.replace(/\s+/g, ' ').trim();
          const btn = get(t).querySelector('.ch-msg-meta button.ch-airtime-btn');
          return {
            txt: flat(get(t).querySelector('.ch-msg-meta').textContent),
            btn: btn && { text: flat(btn.textContent), expanded: btn.getAttribute('aria-expanded'), controls: btn.getAttribute('aria-controls') },
            zero: flat(get(z).querySelector('.ch-msg-meta').textContent),
            picMeta: flat(get(p).querySelector('.ch-msg-meta').textContent),
            picSize: flat(get(p).querySelector('.ch-pic-size').innerText),
            picLine: flat(get(p).querySelector('.ch-pic-airtime').textContent),
            onAir: /On the air/.test(get(p).textContent),
          };
        }, [PIC, TXT, ZERO]);
        const t12 = await expectSeconds(page, 15, 93), p19 = await expectSeconds(page, 23, 145), z0 = await expectSeconds(page, 0, 74);
        assert(r.btn && r.btn.text === 'airtime at least ' + t12 && r.btn.expanded === 'false' && r.btn.controls === 'chAirtimeExplain', JSON.stringify(r.btn));
        assert(/6× heard · 6 observers · \d+ hops · airtime at least /.test(r.txt) || /airtime at least /.test(r.txt), r.txt);
        assert(r.zero.indexOf('airtime at least ' + z0 + ' · ') > 0, r.zero);
        assert(!/airtime/.test(r.picMeta), 'a picture says it under the picture: ' + r.picMeta);
        // The frame's bytes on the size line where they fit; on a phone they do not.
        assert(r.picSize === (v.width > 480 ? '41 bytes (IM4) · 150 bytes on the air' : '41 bytes (IM4)'), r.picSize);
        assert(r.picLine === `Airtime: at least ${p19} in all, sent on by at least 23 repeaters · What does it cost?`, r.picLine);
        assert(!r.onAir, 'the airtime line replaces "On the air"');
        for (const sel of [msgSel(TXT) + ' .ch-airtime-btn', msgSel(PIC) + ' .ch-pic-airtime', msgSel(PIC) + ' .ch-pic-airtime .ch-airtime-btn']) {
          const c = await contrastOf(page, sel);
          assert(c >= 4.5, sel + ' contrast ' + c.toFixed(2));
        }
        const overflow = await page.evaluate(() => ({ doc: document.scrollingElement.scrollWidth - window.innerWidth, list: (() => { const l = document.getElementById('chMessages'); return l.scrollWidth - l.clientWidth; })() }));
        assert(overflow.doc <= 0 && overflow.list <= 0, 'sideways scroll: ' + JSON.stringify(overflow));
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: the button is a real control; the meta line keeps its spacing`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        await page.locator(msgSel(TXT) + ' .ch-airtime-btn').scrollIntoViewIfNeeded();
        const r = await page.$eval(msgSel(TXT), (c) => {
          const meta = c.querySelector('.ch-msg-meta');
          const btn = meta.querySelector('.ch-airtime-btn');
          const link = meta.querySelector('a.ch-analyze-link');
          const box = btn.getBoundingClientRect();
          // The same line with the button as plain words: as tall.
          const twin = meta.cloneNode(true);
          const words = document.createElement('span');
          words.textContent = btn.textContent;
          twin.querySelector('.ch-airtime-btn').replaceWith(words);
          twin.style.width = meta.getBoundingClientRect().width + 'px';
          meta.parentNode.appendChild(twin);
          const plain = twin.getBoundingClientRect().height;
          twin.remove();
          const range = document.createRange();
          range.selectNodeContents(btn);
          const words2 = range.getBoundingClientRect();
          const l = link.getBoundingClientRect();
          // What a tap 20 px above and below the words' middle hits (44 px
          // target), and what a tap on View packet hits.
          const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
          // A tap there hits the button, or another control of the line,
          // which keeps its own target where it sits right next to it.
          const hits = (x, y) => {
            const e = document.elementFromPoint(x, y);
            if (!e) return 'none';
            if (e === btn || btn.contains(e)) return 'button';
            return e.closest('a, button') && meta.contains(e) ? 'control' : 'other:' + e.tagName + '.' + e.className;
          };
          const inView = cy - 21 > 0 && cy + 21 < window.innerHeight;
          return {
            above: hits(cx, cy - 20), below: hits(cx, cy + 20), inView,
            linkHit: (() => { const e = document.elementFromPoint(l.left + l.width / 2, l.top + l.height / 2); return !!e && (e === link || link.contains(e)); })(),
            metaHeight: meta.getBoundingClientRect().height, plain,
            overlap: !(words2.right <= l.left || l.right <= words2.left || words2.bottom <= l.top || l.bottom <= words2.top),
            tag: btn.tagName, type: btn.type,
          };
        });
        assert(r.tag === 'BUTTON' && r.type === 'button', JSON.stringify(r));
        if (v.touch) {
          const ok = (h) => h === 'button' || h === 'control';
          assert(!r.inView || (ok(r.above) && ok(r.below) && (r.above === 'button' || r.below === 'button')), 'a 44 px touch target: ' + JSON.stringify(r));
        }
        assert(r.linkHit, 'View packet stays on top: ' + JSON.stringify(r));
        assert(Math.abs(r.metaHeight - r.plain) <= 1, 'the button does not push the meta line apart: ' + JSON.stringify(r));
        assert(!r.overlap, 'the airtime words and View packet do not overlap: ' + JSON.stringify(r));
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // PR 2068 F2: on a phone a tap shows the WHOLE explanation, also under the
  // newest message and with the bottom nav; the list scrolls only as far as
  // needed, and keeps following the newest message.
  const NEWEST = { text: { from: TXT, hash: '2068e2e000000001', btn: ' .ch-msg-meta .ch-airtime-btn' },
    picture: { from: PIC, hash: '2068e2e000000002', btn: ' .ch-pic-airtime .ch-airtime-btn' } };
  const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 200)))));
  // The explanation against what a reader sees of the list: not below the list, not behind the bottom nav.
  const panelView = (page) => page.evaluate(() => {
    const list = document.getElementById('chMessages').getBoundingClientRect();
    const nav = document.querySelector('.bottom-nav');
    const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : Infinity;
    const p = document.getElementById('chAirtimeExplain');
    const r = p && p.getBoundingClientRect();
    const l = document.getElementById('chMessages');
    return {
      panel: r && { top: r.top, bottom: r.bottom, height: r.height },
      viewTop: list.top, viewBottom: Math.min(list.bottom, navTop, window.innerHeight),
      fromEnd: l.scrollHeight - l.scrollTop - l.clientHeight, scrollTop: l.scrollTop,
      newBtnHidden: document.getElementById('chScrollBtn').classList.contains('hidden'),
    };
  });
  const wholeInView = (m) => m.panel && m.panel.top >= m.viewTop - 1 && m.panel.bottom <= m.viewBottom + 1;

  for (const v of [VIEWS[1], VIEWS[2]]) {
    for (const kind of ['text', 'picture']) {
      const n = NEWEST[kind];
      await step(`${v.width}x${v.height}: a tap on the ${kind === 'text' ? '"airtime at least"' : 'picture\'s "What does it cost?"'} of the newest message shows the whole explanation, and the list keeps following`, async () => {
        const { ctx, page, errors, sendLive } = await open(browser, v, { newest: n, ws: true });
        try {
          await page.waitForSelector(msgSel(n.hash) + n.btn, { timeout: 10000 });
          await settle(page);
          const before = await panelView(page);
          assert(before.fromEnd < 60 && before.newBtnHidden, 'a cold start ends at the newest message: ' + JSON.stringify(before));
          await page.locator(msgSel(n.hash) + n.btn).tap(); // a real tap, no scrolling first
          await page.waitForSelector(msgSel(n.hash) + ' #chAirtimeExplain', { timeout: 5000 });
          await settle(page);
          const after = await panelView(page);
          assert(wholeInView(after), 'the whole explanation is in view: ' + JSON.stringify(after));
          assert(after.fromEnd < 60 && after.newBtnHidden, 'still at the newest message, no "New messages" button: ' + JSON.stringify(after));
          // Still following: a new live message is shown at the end.
          sendLive([wsPacket('2068e2e0000000f1', 'Volna: after the tap', 'obsLiveF', 2, 93)]);
          await page.waitForSelector(msgSel('2068e2e0000000f1'), { timeout: 5000 });
          await settle(page);
          const live = await page.evaluate(() => {
            const l = document.getElementById('chMessages').getBoundingClientRect();
            const m = document.querySelector('.ch-msg-content[data-msg-hash="2068e2e0000000f1"]').getBoundingClientRect();
            return { top: m.top, bottom: m.bottom, listTop: l.top, listBottom: l.bottom, hidden: document.getElementById('chScrollBtn').classList.contains('hidden') };
          });
          assert(live.bottom <= live.listBottom + 1 && live.top >= live.listTop - 1 && live.hidden, 'the list follows the new message: ' + JSON.stringify(live));
          assert(errors.length === 0, errors.join('; '));
        } finally { await ctx.close(); }
      });
    }

    await step(`${v.width}x${v.height}: a panel that is already in view does not scroll the list`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        const room = await page.evaluate((h) => {
          const l = document.getElementById('chMessages');
          const m = document.querySelector(`.ch-msg-content[data-msg-hash="${h}"]`);
          l.scrollTop += m.getBoundingClientRect().top - l.getBoundingClientRect().top - 8; // the message at the top
          return { msg: m.getBoundingClientRect().height, view: l.clientHeight, top: l.scrollTop };
        }, TXT);
        await settle(page);
        assert(room.view - room.msg - 8 > 200, 'the panel has room below the message: ' + JSON.stringify(room));
        const t0 = (await panelView(page)).scrollTop;
        await page.locator(msgSel(TXT) + ' .ch-msg-meta .ch-airtime-btn').tap();
        await page.waitForSelector(msgSel(TXT) + ' #chAirtimeExplain', { timeout: 5000 });
        await settle(page);
        const after = await panelView(page);
        assert(wholeInView(after) && Math.abs(after.scrollTop - t0) <= 1, 'in view, so the list stays: ' + t0 + ' → ' + JSON.stringify(after));
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  for (const v of [VIEWS[0], VIEWS[1]]) {
    const tag = `${v.width}x${v.height}`;

    await step(`${tag}: one explanation, opened by either button, closed by Escape, with a link to the cost page`, async () => {
      const { ctx, page, errors } = await open(browser, v);
      try {
        const btn = msgSel(TXT) + ' .ch-msg-meta .ch-airtime-btn';
        if (v.touch) {
          await press(page, v, btn);
        } else {
          await page.focus(btn);
          await page.keyboard.press('Enter');
        }
        await page.waitForSelector(msgSel(TXT) + ' #chAirtimeExplain', { timeout: 5000 });
        const r = await page.evaluate((b) => {
          const p = document.getElementById('chAirtimeExplain');
          return { n: document.querySelectorAll('#chAirtimeExplain').length, text: p.textContent.replace(/\s+/g, ' '), href: p.querySelector('a').getAttribute('href'),
            expanded: document.querySelector(b).getAttribute('aria-expanded') };
        }, btn);
        const t12 = await expectSeconds(page, 15, 93);
        assert(r.n === 1 && r.expanded === 'true', JSON.stringify(r));
        assert(r.text.indexOf('At least ' + t12 + ' in all. The sender and at least 15 repeaters sent this message, about ') === 0 &&
          /Repeaters that no observer heard are not counted, so the real figure is the same or higher\./.test(r.text), r.text);
        assert(r.href === '#/tools/message-cost', r.href);
        assert(await contrastOf(page, '#chAirtimeExplain p') >= 4.5, 'explanation contrast');
        if (!v.touch) {
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => !document.getElementById('chAirtimeExplain'), null, { timeout: 5000 });
          const back = await page.evaluate((b) => ({ focus: document.activeElement === document.querySelector(b), expanded: document.querySelector(b).getAttribute('aria-expanded') }), btn);
          assert(back.focus && back.expanded === 'false', 'Escape closes, focus back on the button: ' + JSON.stringify(back));
        }
        // The picture's "What does it cost?" opens the same one, under the picture's message.
        await press(page, v, msgSel(PIC) + ' .ch-pic-airtime .ch-airtime-btn');
        await page.waitForSelector(msgSel(PIC) + ' #chAirtimeExplain', { timeout: 5000 });
        const p = await page.evaluate(() => ({ n: document.querySelectorAll('#chAirtimeExplain').length, text: document.getElementById('chAirtimeExplain').textContent }));
        assert(p.n === 1 && /at least 23 repeaters/.test(p.text), 'one panel, the picture\'s figure: ' + JSON.stringify(p));
        await press(page, v, '#chAirtimeExplain a');
        await page.waitForFunction(() => location.hash === '#/tools/message-cost', null, { timeout: 5000 });
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${tag}: live: a new message's figure grows with its copies, in place, through the page's WebSocket`, async () => {
      const { ctx, page, errors, messageRequests, sendLive } = await open(browser, v, { ws: true });
      try {
        const H = '2067e2e000000001';
        const before = messageRequests.length;
        sendLive([wsPacket(H, 'Volna: copies coming in', 'obsLiveA', 3, 93)]);
        await page.waitForSelector(msgSel(H) + ' .ch-airtime-btn', { timeout: 5000 });
        const first = await page.$eval(msgSel(H) + ' .ch-airtime-btn', (b) => b.textContent);
        assert(first === 'airtime at least ' + await expectSeconds(page, 3, 93), first);
        // Open its explanation and the picture, scroll up a little, mark the nodes.
        await press(page, v, msgSel(H) + ' .ch-airtime-btn');
        await page.waitForSelector(msgSel(H) + ' #chAirtimeExplain', { timeout: 5000 });
        await press(page, v, msgSel(PIC) + ' [data-ch-pic-show]');
        await page.waitForSelector(msgSel(PIC) + ' canvas', { timeout: 10000 });
        await page.evaluate(([h, p]) => {
          const l = document.getElementById('chMessages');
          l.scrollTop = Math.max(0, l.scrollTop - 40);
          document.querySelector(`.ch-msg-content[data-msg-hash="${h}"]`).__mark = 1;
          document.querySelector(`.ch-msg-content[data-msg-hash="${p}"] canvas`).__mark = 1;
          window.__scroll = l.scrollTop;
        }, [H, PIC]);
        // Two more copies of the live message, and a later copy of the loaded picture.
        sendLive([wsPacket(H, 'Volna: copies coming in', 'obsLiveB', 7, 93), wsPacket(H, 'Volna: copies coming in', 'obsLiveC', 11, 93),
          wsPacket(PIC, 'PerMeshian😺: ' + 'im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC"~7AeVAA', 'obsLiveD', 25, 145)]);
        const want11 = 'airtime at least ' + await expectSeconds(page, 11, 93);
        await page.waitForFunction(([h, w]) => {
          const b = document.querySelector(`.ch-msg-content[data-msg-hash="${h}"] .ch-airtime-btn`);
          return b && b.textContent === w;
        }, [H, want11], { timeout: 5000 });
        const r = await page.evaluate(([h, p]) => {
          const c = document.querySelector(`.ch-msg-content[data-msg-hash="${h}"]`);
          const pc = document.querySelector(`.ch-msg-content[data-msg-hash="${p}"]`);
          return {
            sameNode: c.__mark === 1, canvasKept: !!(pc.querySelector('canvas') && pc.querySelector('canvas').__mark === 1),
            scroll: document.getElementById('chMessages').scrollTop, was: window.__scroll,
            panel: !!c.querySelector('#chAirtimeExplain'), panelText: (document.getElementById('chAirtimeExplain') || {}).textContent || '',
            expanded: c.querySelector('.ch-airtime-btn').getAttribute('aria-expanded'),
            picLine: pc.querySelector('.ch-pic-airtime').textContent.replace(/\s+/g, ' ').trim(),
            meta: c.querySelector('.ch-msg-meta').textContent.replace(/\s+/g, ' '),
          };
        }, [H, PIC]);
        assert(r.sameNode, 'the list was not drawn again');
        assert(r.canvasKept, 'the opened picture stays drawn');
        assert(Math.abs(r.scroll - r.was) <= 1, 'the scroll stays: ' + r.was + ' → ' + r.scroll);
        assert(r.panel && r.expanded === 'true' && /at least 11 repeaters/.test(r.panelText), 'the explanation stays open with the new figure: ' + JSON.stringify(r));
        assert(/3× heard/.test(r.meta), r.meta);
        assert(/sent on by at least 25 repeaters/.test(r.picLine), r.picLine);
        // #2092: a copy that carries a lower figure (the store corrected it)
        // lowers it: "at least" never keeps a number that is too high.
        const want9 = 'airtime at least ' + await expectSeconds(page, 9, 93);
        sendLive([wsPacket(H, 'Volna: copies coming in', 'obsLiveE', 9, 93)]);
        await page.waitForFunction((h) => /4× heard/.test(document.querySelector(`.ch-msg-content[data-msg-hash="${h}"] .ch-msg-meta`).textContent), H, { timeout: 5000 });
        assert(await page.$eval(msgSel(H) + ' .ch-airtime-btn', (b) => b.textContent) === want9, 'the store\'s lower figure');
        assert(messageRequests.length === before, 'no request per message');
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // PR 2068 F8: a live copy redraws the meta line and the picture line; the
  // button that had the keyboard focus keeps it.
  for (const which of ['meta line', 'picture line']) {
    await step(`1280x800: a live copy redraws the ${which}; the focus stays on its button`, async () => {
      const { ctx, page, errors, sendLive } = await open(browser, VIEWS[0], { ws: true });
      try {
        const H = which === 'meta line' ? TXT : PIC;
        const sel = msgSel(H) + (which === 'meta line' ? ' .ch-msg-meta .ch-airtime-btn' : ' .ch-pic-airtime .ch-airtime-btn');
        const body = which === 'meta line' ? 'Volna: anyone on the hill tonight? testing from the car' : 'PerMeshian😺: im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC"~7AeVAA';
        const frame = which === 'meta line' ? 93 : 145;
        await page.focus(sel);
        await page.keyboard.press('Enter'); // the explanation is open as well
        await page.waitForSelector(msgSel(H) + ' #chAirtimeExplain', { timeout: 5000 });
        await page.evaluate((s) => { document.querySelector(s).__old = 1; }, sel);
        sendLive([wsPacket(H, body, 'obsLiveF8', 40, frame)]);
        await page.waitForFunction((s) => { const b = document.querySelector(s); return b && !b.__old; }, sel, { timeout: 5000 });
        const r = await page.evaluate((s) => ({ focused: document.activeElement === document.querySelector(s), tag: document.activeElement.tagName, expanded: document.querySelector(s).getAttribute('aria-expanded') }), sel);
        assert(r.focused && r.expanded === 'true', 'the focus stays on the button: ' + JSON.stringify(r));
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('chAirtimeExplain'), null, { timeout: 5000 });
        assert(errors.length === 0, errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // PR 2068 F4: a message this browser decrypted with the reader's own key
  // shows no figure when it arrives (the server broadcasts the fields for any
  // channel message), nor does a later copy bring one; a server-read message
  // with the same fields does show it.
  await step('1280x800: a live message decrypted with the reader\'s own key shows no figure', async () => {
    const { ctx, page, errors, sendLive } = await open(browser, VIEWS[0], { ws: true });
    try {
      const OWN = '2068e2e0000000a1', SRV = '2068e2e0000000a2';
      const own = wsPacket(OWN, 'Volna: read with my own key', 'obsLiveG', 5, 93);
      own.data.decoded.payload.decryptedLocally = true; // what decryptLivePSKBatch stamps
      sendLive([own, wsPacket(SRV, 'Volna: read by the server', 'obsLiveG', 5, 93)]);
      await page.waitForSelector(msgSel(SRV) + ' .ch-airtime-btn', { timeout: 5000 });
      const copy = wsPacket(OWN, 'Volna: read with my own key', 'obsLiveH', 9, 93);
      copy.data.decoded.payload.decryptedLocally = true;
      sendLive([copy]);
      await page.waitForFunction((h) => /2× heard/.test(document.querySelector(`.ch-msg-content[data-msg-hash="${h}"] .ch-msg-meta`).textContent), OWN, { timeout: 5000 });
      const r = await page.evaluate((h) => ({ btn: !!document.querySelector(`.ch-msg-content[data-msg-hash="${h}"] .ch-airtime-btn`),
        meta: document.querySelector(`.ch-msg-content[data-msg-hash="${h}"] .ch-msg-meta`).textContent.replace(/\s+/g, ' ') }), OWN);
      assert(!r.btn && !/airtime/.test(r.meta), 'no figure on an own-key message: ' + JSON.stringify(r));
      assert(errors.length === 0, errors.join('; '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
