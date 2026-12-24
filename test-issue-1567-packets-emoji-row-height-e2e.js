/**
 * E2E (#1567): at 768 px and narrower a Packets row whose Details cell holds an
 * emoji was taller than the others with Apple's emoji font in Chromium (28 px
 * instead of 24 px at 768x1024, 33 px instead of 30 px at 375x560). The Details
 * clip kept `line-height: normal` there, and with `normal` Chromium grows the
 * line box to fit the metrics of every font used on the line, so a taller
 * fallback font (the emoji font) made the row taller. The virtual list counts
 * the rows it has not drawn at one height (#1511), so such rows move the list.
 *
 * The rows come from the real renderer: the packets the page fetches are
 * replaced with a fixed mix of Details cells (plain text with g, j and Å, a node
 * name with 🗝️, a channel message with a channel pill and 🤠, a GRP_DATA row
 * with a <code> blob, a "no key" row) at 768x1024, 640x900 and 375x560:
 *  - every row has one height: the height a plain row (text and icon, no
 *    emoji) had before #1567, measured in the page under the old CSS, so the
 *    test does not depend on the machine's fonts (24, 28 and 30 px on macOS
 *    and in Linux Chromium);
 *  - nothing in the Details cell is cut off: the channel pill, the icon and the
 *    first line of text lie inside the clip box;
 *  - with a 15 px and an 18 px table font at 375x560 the line grows with the
 *    font: no text or icon is cut off and rows stay one height;
 *  - at 1280x800 the rule above 768 px (#1511, line-height 18px) is unchanged.
 *
 * Linux's emoji font (CI) is not taller than the text font, so real emoji alone
 * cannot fail there. Some rows therefore also hold "¤", drawn with a stub
 * fallback font: an @font-face whose unicode-range is that one character (so it
 * is never the first available font, the one the line height is taken from)
 * with ascent-override/descent-override that make it taller than the text
 * font. A check first proves that the stub grows a row under `line-height:
 * normal` in this browser; where it does not (a browser without
 * ascent-override), the stub rows are only checked like the others.
 *
 * WebKit is run too when Playwright has it installed (macOS locally; CI
 * installs Chromium only).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1567-packets-emoji-row-height-e2e.js
 * SHOT_DIR=<dir> also saves a screenshot of the list per browser and size.
 */
'use strict';
const path = require('path');
const pw = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const STUB = '¤';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// The Details cells, through getDetailPreview(): [payload_type, decoded].
// The first is the plain row (text and icon only), the others are compared with it.
const KINDS = [
  [4, { type: 'ADVERT', name: 'Plain gjÅ node', pubKey: 'aa'.repeat(32), flags: { repeater: true } }],
  [4, { type: 'ADVERT', name: 'Key Route H-BRK 🗝️', pubKey: 'bb'.repeat(32), flags: { room: true } }],
  [5, { type: 'CHAN', channel: '#test', text: 'plain gjÅ message' }],
  [5, { type: 'CHAN', channel: '#test', text: 'yee-haw 🤠 gjÅ' }],
  [4, { type: 'ADVERT', name: 'Stub ' + STUB + ' gjÅ', pubKey: 'cc'.repeat(32), flags: {} }],
  [5, { type: 'CHAN', channel: '#test', text: 'stub ' + STUB + ' and 🤠' }],
  [6, { type: 'GRP_DATA', channelHash: 5, decryptionStatus: 'decrypted', dataType: 1, dataLen: 2, decryptedBlob: 'abgj' }],
  [5, { type: 'GRP_TXT', channelHash: 7, decryptionStatus: 'no_key' }],
];
const ROWS = KINDS.length * 4;

async function openPackets(browser, bt, w, h, { fontPx = 0 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true,
    ...(bt === 'chromium' ? { isMobile: true } : {}) });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has packets');
    body.packets = Array.from({ length: ROWS }, (_, i) => {
      const [type, decoded] = KINDS[i % KINDS.length];
      return { ...real[i % real.length], payload_type: type, decoded_json: JSON.stringify(decoded), path_json: '[]',
        hash: (0x1567000 + i).toString(16).padStart(16, '0'), latest: new Date(Date.now() - i * 1000).toISOString() };
    });
    body.total = ROWS;
    await route.fulfill({ response: res, json: body });
  });
  // 3 hours, a window the page offers at every width: at 768 px and below
  // there is no "All time", and timeWindow=0 falls back to 15 minutes, which
  // the freshened fixture has left behind a quarter of an hour later.
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  // The stub fallback font: the app's own Aldrich webfont for "¤" only, made
  // taller than the text font. Only where ascent-override exists: WebKit has
  // none, and there a face listed first changes the line height of every row,
  // with or without "¤".
  const stub = await page.evaluate(async (ch) => {
    if (new FontFace('probe', 'url(/x)', { ascentOverride: '100%' }).ascentOverride === undefined) return false;
    const clip = document.querySelector('#pktBody .col-details-clip');
    const s = document.createElement('style');
    s.textContent = `@font-face { font-family: Stub1567; src: url(/fonts/aldrich-regular.woff2) format('woff2');
        unicode-range: U+00A4; ascent-override: 160%; descent-override: 70%; }
      #pktBody .col-details-clip { font-family: Stub1567, ${getComputedStyle(clip).fontFamily}; }`;
    document.head.appendChild(s);
    await document.fonts.load('13px Stub1567', ch);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  }, STUB);
  // A larger table font, as a browser's text-size setting or a user style
  // sheet gives without zooming the page (px line heights stay as they are).
  if (fontPx) await page.addStyleTag({ content: `.data-table { font-size: ${fontPx}px !important; }` });
  await page.waitForTimeout(300);
  return { ctx, page, stub };
}

// Each drawn row: its height, what its Details cell holds, and how far the
// pill, the icon and the first line of text reach outside the clip box.
function rows(page) {
  return page.evaluate((stub) => {
    const EM = /\p{Extended_Pictographic}/u;
    return Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]')).map((tr) => {
      const clip = tr.querySelector('.col-details-clip');
      const c = clip.getBoundingClientRect();
      const out = (r) => Math.max(c.top - r.top, r.bottom - c.bottom, 0);
      // The clip is one line: what wraps onto later lines (line-clamp at
      // 641-768 px) or runs past the ellipsis is hidden on purpose.
      const shown = (r) => r.top < c.bottom - 2 && r.left < c.right;
      // The pill's box (its background and 2 px padding) is kept apart from
      // what is drawn as text or icon.
      let cut = 0, what = '', pill = 0;
      clip.querySelectorAll('.chan-tag, .ph-icon, code').forEach((e) => {
        const r = e.getBoundingClientRect();
        if (!shown(r)) return;
        const o = out(r);
        if (e.classList.contains('chan-tag')) pill = Math.max(pill, o);
        else if (o > cut) { cut = o; what = e.className.baseVal != null ? 'icon' : e.tagName; }
      });
      const walk = document.createTreeWalker(clip, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) {
        if (!n.data.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) {
          if (!shown(r)) continue;
          const o = out(r);
          if (o > cut) { cut = o; what = 'text "' + n.data.trim().slice(0, 12) + '"'; }
        }
      }
      const text = clip.textContent;
      return { plain: text.includes('Plain gjÅ node'), idx: Number(tr.dataset.entryIdx), h: tr.getBoundingClientRect().height,
        emoji: EM.test(text), stub: text.includes(stub), text: text.trim().slice(0, 24), cut, what, pill,
        lineHeight: getComputedStyle(clip).lineHeight };
    });
  }, STUB);
}

// Rows by rounded height. The first row of the table is left out: it shares
// its top border with the header's and is 0.5 to 1 px shorter than the rows
// below it whatever its Details cell holds, before and after #1567.
function heights(list) {
  const by = {};
  for (const r of list) {
    if (r.idx === 0) continue;
    const k = Math.round(r.h);
    (by[k] = by[k] || []).push(r.text);
  }
  return by;
}

// Nothing drawn as text or icon reaches outside the clip by more than 0.5 px
// (rounding), and the channel pill's box by no more than pillPx.
function assertNotCut(list, pillPx) {
  const bad = list.filter(r => r.cut > 0.5 || r.pill > pillPx);
  assert(bad.length === 0, 'cut off by the Details clip: ' + bad.map(r => `"${r.text}" ` +
    (r.cut > 0.5 ? `${r.what} by ${r.cut.toFixed(1)} px` : `pill by ${r.pill.toFixed(1)} px`)).join('; '));
}

// #1595: My packets with "maybe" on, for a made-up key. The page shows only
// the rows the filter keeps: TXT_MSG rows whose 1-byte destination hash is
// the key's (a possible match, drawn with the "maybe" marker) and the key's
// own adverts (an exact match, no marker).
const MINE_KEY = '15951595'.repeat(8);
async function openMine(browser, bt, w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true,
    ...(bt === 'chromium' ? { isMobile: true } : {}) });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has packets');
    body.packets = Array.from({ length: 24 }, (_, i) => ({ ...real[i % real.length], path_json: '[]',
      payload_type: i % 2 ? 2 : 4,
      decoded_json: JSON.stringify(i % 2 ? { type: 'TXT_MSG', destHash: MINE_KEY.slice(0, 2), srcHash: 'ff' }
        : { type: 'ADVERT', name: 'Mine gjÅ', pubKey: MINE_KEY, flags: { repeater: true } }),
      hash: (0x1595000 + i).toString(16).padStart(16, '0'), latest: new Date(Date.now() - i * 1000).toISOString() }));
    body.total = body.packets.length;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + `/#/packets?timeWindow=180&mine=${MINE_KEY}&possible=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx] .mine-maybe');
  await page.waitForTimeout(300);
  return { ctx, page };
}

// Each drawn row but the first (see heights()): its height, whether it has
// the marker, how far the marker's box reaches outside the clip box, and how
// far the marker's middle is from the clip's.
function mineRows(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]'))
    .filter(tr => tr.dataset.entryIdx !== '0').map((tr) => {
      const c = tr.querySelector('.col-details-clip').getBoundingClientRect();
      const m = tr.querySelector('.col-details-clip > .mine-maybe');
      const r = m && m.getBoundingClientRect();
      return { h: tr.getBoundingClientRect().height, marker: !!m,
        cut: r ? Math.max(c.top - r.top, r.bottom - c.bottom, 0) : 0,
        off: r ? (r.top + r.bottom) / 2 - (c.top + c.bottom) / 2 : 0 };
    }));
}

async function shot(page, bt, w, h) {
  if (!SHOT_DIR) return;
  await page.screenshot({ path: path.join(SHOT_DIR, `1567-${bt}-${w}x${h}.png`) });
}

(async () => {
  console.log('\n=== #1567 Packets at 768 px and below: one row height with and without an emoji ===');
  for (const bt of ['chromium', 'webkit']) {
    let browser;
    try { browser = await pw[bt].launch(bt === 'chromium' ? { args: ['--no-sandbox'] } : {}); }
    catch (e) {
      if (bt === 'chromium') throw e;
      console.log(`  - ${bt}: not installed here, skipped`);
      continue;
    }
    try {
      for (const vp of [{ w: 768, h: 1024 }, { w: 640, h: 900 }, { w: 375, h: 560 }]) {
        await step(`${bt} ${vp.w}x${vp.h}: rows with an emoji, a taller fallback font, a pill or <code> are as tall as plain rows were before, nothing cut off`, async () => {
          const { ctx, page, stub } = await openPackets(browser, bt, vp.w, vp.h);
          try {
            const list = await rows(page);
            await shot(page, bt, vp.w, vp.h);
            assert(list.length >= KINDS.length, `precondition: every kind of row is drawn (${list.length} rows)`);
            assert(list.some(r => r.emoji) && list.some(r => r.stub) && list.some(r => r.plain),
              'precondition: rows with an emoji, with "¤" and plain rows are drawn');
            // Chromium (CI's browser) must run the stub, or the test cannot fail on Linux.
            assert(stub || bt !== 'chromium', 'precondition: Chromium has ascent-override for the stub fallback font');
            if (!stub) console.log(`    ${bt}: no ascent-override, so no stub fallback font; real emoji only`);

            // The reference is measured here, not hard-coded, so the test does
            // not depend on the machine's fonts: the height of a plain row
            // (text and icon only, no emoji) under the Details CSS rows had
            // before #1567 (line-height normal, the icon at -0.125em). The
            // stub also proves the test can fail on a platform whose emoji
            // font is not taller: under that CSS its rows grow.
            const before = await page.evaluate(async (stub) => {
              const s = document.createElement('style');
              s.textContent = '#pktBody .col-details-clip { line-height: normal !important; } #pktBody .col-details-clip .ph-icon { vertical-align: -0.125em !important; }';
              document.head.appendChild(s);
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              const hs = Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]'))
                .filter(tr => tr.dataset.entryIdx !== '0')
                .map(tr => { const c = tr.querySelector('.col-details-clip');
                  return { stub: c.textContent.includes(stub), plain: c.textContent.includes('Plain gjÅ node'), h: tr.getBoundingClientRect().height }; });
              s.remove();
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              const max = (a) => Math.max(...a.map(x => x.h));
              return { plain: [...new Set(hs.filter(x => x.plain).map(x => Math.round(x.h)))],
                grown: max(hs.filter(x => x.stub)) - max(hs.filter(x => !x.stub)) };
            }, STUB);
            assert(before.plain.length === 1, `precondition: plain rows have one height under the old CSS: ${before.plain}`);
            if (stub) assert(before.grown >= 2, `precondition: the stub fallback font grows a row under the old CSS (by ${before.grown} px)`);

            const by = heights(list);
            console.log(`    ${bt} ${vp.w}x${vp.h}: row heights ${JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])))}, plain rows before #1567 ${before.plain[0]} px, Details line-height ${list[0].lineHeight}`);
            assert(Object.keys(by).length === 1 && Number(Object.keys(by)[0]) === before.plain[0],
              `rows are not all ${before.plain[0]} px (a plain row before #1567): ${JSON.stringify(by)}`);
            assertNotCut(list, 0.5);
          } finally {
            await ctx.close();
          }
        });
      }

      // A fixed px line height does not grow with the font: a larger table
      // font must not be cut off by the one-line clip, and rows stay one height.
      for (const fontPx of [15, 18]) {
        await step(`${bt} 375x560 with a ${fontPx} px table font: nothing cut off, one row height`, async () => {
          const { ctx, page } = await openPackets(browser, bt, 375, 560, { fontPx });
          try {
            const list = await rows(page);
            await shot(page, bt, 375, 560 + fontPx);
            assert(list.length >= KINDS.length, `precondition: every kind of row is drawn (${list.length} rows)`);
            const by = heights(list);
            console.log(`    ${bt} 375x560 ${fontPx}px: row heights ${JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])))}, Details line-height ${list[0].lineHeight}`);
            // Text and icons must be whole. The pill's box may lose 1 px, as
            // it did at every font size before #1567 (2 px at 15 px).
            assertNotCut(list, 1.5);
            assert(Object.keys(by).length === 1, `rows are not all one height: ${JSON.stringify(by)}`);
          } finally {
            await ctx.close();
          }
        });
      }

      // #1595: the "maybe" marker of My packets, through the real filter.
      for (const vp of [{ w: 768, h: 1024 }, { w: 375, h: 560 }, { w: 1280, h: 800 }]) {
        await step(`${bt} ${vp.w}x${vp.h}: rows with the "maybe" marker are as tall as rows without it, the marker whole and centred (#1595)`, async () => {
          const { ctx, page } = await openMine(browser, bt, vp.w, vp.h);
          try {
            const list = await mineRows(page);
            await shot(page, bt + '-1595', vp.w, vp.h);
            const withM = list.filter(r => r.marker), without = list.filter(r => !r.marker);
            assert(withM.length >= 2 && without.length >= 2, `precondition: rows with and without the marker are drawn (${withM.length}/${without.length})`);
            const ref = without[0].h;
            console.log(`    ${bt} ${vp.w}x${vp.h}: row without marker ${ref} px, with marker ${[...new Set(withM.map(r => r.h))]} px, marker off centre ${Math.max(...withM.map(r => Math.abs(r.off))).toFixed(2)} px`);
            const bad = list.filter(r => Math.abs(r.h - ref) > 0.25);
            assert(bad.length === 0, `rows are not all ${ref} px: ` + bad.map(r => `${r.marker ? 'with' : 'without'} marker ${r.h} px`).join(', '));
            const cut = withM.filter(r => r.cut > 0.5);
            assert(cut.length === 0, 'marker cut off by the Details clip by ' + cut.map(r => r.cut.toFixed(1) + ' px').join(', '));
            // Centred on the line by eye: its middle within 1.5 px of the
            // clip's (above 768 px it sits 1.3 px low, as it always has).
            const off = withM.filter(r => Math.abs(r.off) > 1.5);
            assert(off.length === 0, 'marker off the line centre by ' + off.map(r => r.off.toFixed(1) + ' px').join(', '));
          } finally {
            await ctx.close();
          }
        });
      }

      await step(`${bt} 1280x800: the rule above 768 px (#1511) stays, nothing cut off`, async () => {
        const { ctx, page } = await openPackets(browser, bt, 1280, 800);
        try {
          const list = await rows(page);
          await shot(page, bt, 1280, 800);
          assert(list.every(r => r.lineHeight === '18px'), `Details line-height above 768 px: ${[...new Set(list.map(r => r.lineHeight))]}`);
          const by = heights(list);
          console.log(`    ${bt} 1280x800: row heights ${JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])))}`);
          assert(Object.keys(by).length === 1, `rows are not all one height: ${JSON.stringify(by)}`);
          assertNotCut(list, 0.5);
        } finally {
          await ctx.close();
        }
      });
    } finally {
      await browser.close();
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
