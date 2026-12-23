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
 *  - every row has one height, the height of the rows without an emoji today
 *    (24, 28 and 30 px);
 *  - nothing in the Details cell is cut off: the channel pill, the icon and the
 *    first line of text lie inside the clip box;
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

async function openPackets(browser, bt, w, h) {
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
  await page.goto(BASE + '/#/packets?timeWindow=0', { waitUntil: 'domcontentloaded' });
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
      let cut = 0, what = '';
      clip.querySelectorAll('.chan-tag, .ph-icon, code').forEach((e) => {
        const r = e.getBoundingClientRect();
        if (!shown(r)) return;
        const o = out(r);
        if (o > cut) { cut = o; what = e.className.baseVal != null ? 'icon' : (e.className || e.tagName); }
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
      return { idx: Number(tr.dataset.entryIdx), h: tr.getBoundingClientRect().height,
        emoji: EM.test(text), stub: text.includes(stub), text: text.trim().slice(0, 24), cut, what,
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
      for (const vp of [{ w: 768, h: 1024, row: 24 }, { w: 640, h: 900, row: 28 }, { w: 375, h: 560, row: 30 }]) {
        await step(`${bt} ${vp.w}x${vp.h}: rows with an emoji, a taller fallback font, a pill or <code> are ${vp.row} px like the rest, nothing cut off`, async () => {
          const { ctx, page, stub } = await openPackets(browser, bt, vp.w, vp.h);
          try {
            const list = await rows(page);
            await shot(page, bt, vp.w, vp.h);
            assert(list.length >= KINDS.length, `precondition: every kind of row is drawn (${list.length} rows)`);
            assert(list.some(r => r.emoji) && list.some(r => r.stub) && list.some(r => !r.emoji && !r.stub),
              'precondition: rows with an emoji, with "¤" and with neither are drawn');
            // Chromium (CI's browser) must run the stub, or the test cannot fail on Linux.
            assert(stub || bt !== 'chromium', 'precondition: Chromium has ascent-override for the stub fallback font');
            if (!stub) console.log(`    ${bt}: no ascent-override, so no stub fallback font; real emoji only`);

            // The stub proves the test can fail on a platform whose emoji font
            // is not taller: under line-height: normal its rows grow.
            const grown = !stub ? null : await page.evaluate(async (stub) => {
              const s = document.createElement('style');
              s.textContent = '#pktBody .col-details-clip { line-height: normal !important; }';
              document.head.appendChild(s);
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              const hs = Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]'))
                .map(tr => ({ stub: tr.querySelector('.col-details-clip').textContent.includes(stub), h: tr.getBoundingClientRect().height }));
              s.remove();
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              return Math.max(...hs.filter(x => x.stub).map(x => x.h)) - Math.max(...hs.filter(x => !x.stub).map(x => x.h));
            }, STUB);
            if (stub) assert(grown >= 2, `precondition: the stub fallback font grows a row under line-height: normal (by ${grown} px)`);

            const by = heights(list);
            console.log(`    ${bt} ${vp.w}x${vp.h}: row heights ${JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])))}, Details line-height ${list[0].lineHeight}`);
            assert(Object.keys(by).length === 1 && Number(Object.keys(by)[0]) === vp.row,
              `rows are not all ${vp.row} px: ${JSON.stringify(by)}`);
            const cut = list.filter(r => r.cut > 0.5);
            assert(cut.length === 0, 'cut off by the Details clip: ' + cut.map(r => `"${r.text}" ${r.what} by ${r.cut.toFixed(1)} px`).join('; '));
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
          const cut = list.filter(r => r.cut > 0.5);
          assert(cut.length === 0, 'cut off by the Details clip: ' + cut.map(r => `"${r.text}" ${r.what} by ${r.cut.toFixed(1)} px`).join('; '));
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
