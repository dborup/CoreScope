/**
 * E2E (#1751): no page draws a direction mark from a name, on the pages that
 * kept their own copy of escapeHtml or write names with textContent.
 *
 * As in the #1740 suite, every JSON answer from /api/ and every WebSocket
 * message is rewritten so that `name` and `sender` get a U+202E
 * (right-to-left override) after their third character and `observer_name`
 * a stray U+2069 plus U+202E. At 1280x800 and 375x560 (touch), the whole
 * visible text of the page (document.body.innerText) and document.title
 * hold no mark on:
 *  - Channels: the channel list, then a selected channel's header and
 *    messages (senders);
 *  - Packets: the path hops of the list (hop-display.js);
 *  - Home: My Mesh with one saved node (cards / list rows);
 *  - the node page (header) and its analytics page (document.title);
 *  - the New Nodes tool and the Analytics channels tab (local copies).
 * Channels also checks that the selected row's data-hash still finds the
 * channel, so the exact name is what is read back.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1751-direction-marks-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window'); // packet rows at any time after the freshen

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const RLO = '\u202e', PDI = '\u2069';
const MARK_RE = /[\u202a-\u202e\u2066-\u2069]/;
function mark(v, kind) { return (typeof v !== 'string' || v.length < 4) ? v : v.slice(0, 3) + (kind === 'obs' ? PDI + RLO : RLO) + v.slice(3); }
function walk(o) {
  if (Array.isArray(o)) { o.forEach(walk); return; }
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v === 'string') {
      if (k === 'name' || k === 'sender') o[k] = mark(v, 'node');
      else if (k === 'observer_name') o[k] = mark(v, 'obs');
    } else walk(v);
  }
}
function rewrite(text) { try { const j = JSON.parse(text); walk(j); return JSON.stringify(j); } catch (_) { return text; } }

async function open(browser, size, hash, init) {
  const ctx = await browser.newContext(size.w < 500
    ? { viewport: { width: size.w, height: size.h }, isMobile: true, hasTouch: true }
    : { viewport: { width: size.w, height: size.h } });
  await pinPacketsTimeWindow(ctx);
  if (init) await ctx.addInitScript(init.fn, init.arg);
  await ctx.route(/\/api\//, async (route) => {
    const resp = await route.fetch();
    if (!(resp.headers()['content-type'] || '').includes('json')) return route.fulfill({ response: resp });
    return route.fulfill({ response: resp, body: rewrite(await resp.text()) });
  });
  await ctx.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => ws.send(typeof m === 'string' ? rewrite(m) : m));
    ws.onMessage((m) => server.send(m));
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/?r=' + Date.now() + hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors };
}

// The page's visible text and title, with the lines that still hold a mark.
async function scan(page, sel) {
  return page.evaluate(([src, s]) => {
    const re = new RegExp(src);
    const root = s ? document.querySelector(s) : document.body;
    const lines = ((root && root.innerText) || '').split('\n');
    return { text: (root && root.innerText) || '', marked: lines.filter(l => re.test(l)).slice(0, 3), title: document.title, titleMarked: re.test(document.title) };
  }, [MARK_RE.source, sel || null]);
}
async function clean(page, label, sel) {
  const r = await scan(page, sel);
  assert(r.marked.length === 0, label + ': text keeps a mark: ' + JSON.stringify(r.marked));
  assert(!r.titleMarked, label + ': document.title keeps a mark: ' + JSON.stringify(r.title));
  return r;
}

(async () => {
  // A named node of the fixture, as the server has it (not rewritten).
  const nodes = await (await fetch(BASE + '/api/nodes?limit=50')).json();
  const named = (nodes.nodes || nodes).find(n => n.name && n.name.length >= 6 && n.public_key);
  if (!named) throw new Error('no named node in the fixture');
  const channelHashes = ((await (await fetch(BASE + '/api/channels')).json()).channels || []).map(c => c.hash || c.name);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const size of [{ w: 1280, h: 800 }, { w: 375, h: 560 }]) {
    const tag = size.w + 'x' + size.h;
    const mobile = size.w < 500;

    await step(tag + ' Channels: list, header and senders hold no mark; data-hash finds the channel', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/channels');
      const rowSel = mobile ? '.ch-row' : '.ch-item';
      await page.waitForSelector(rowSel + '[data-hash]', { timeout: 20000 });
      await clean(page, 'channel list');
      // A channel with messages, chosen through its data-hash (read back by the page).
      const hash = await page.$$eval(rowSel + '[data-hash]', (els) => {
        const withMsgs = els.find(e => /:/.test((e.querySelector('.ch-item-preview, .ch-row-preview') || {}).textContent || ''));
        return (withMsgs || els[0]).getAttribute('data-hash');
      });
      await page.evaluate(([sel, h]) => {
        const el = Array.from(document.querySelectorAll(sel)).find(e => e.getAttribute('data-hash') === h);
        el.click();
      }, [rowSel + '[data-hash]', hash]);
      await page.waitForSelector('.ch-msg-sender', { timeout: 20000 });
      const r = await clean(page, 'channel messages');
      assert(/messages/.test(r.text), 'the header shows the channel');
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Packets: path hops hold no mark', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/packets');
      await page.waitForSelector('#pktBody td.col-path .hop', { state: 'attached', timeout: 20000 });
      const hops = await page.$$eval('#pktBody td.col-path', (els, src) => {
        const re = new RegExp(src);
        return { n: els.length, named: els.filter(e => e.querySelector('.hop-named')).length, marked: els.map(e => e.textContent).filter(t => re.test(t)).slice(0, 3) };
      }, MARK_RE.source);
      assert(hops.named > 0, 'rows with a named hop: ' + hops.named + ' of ' + hops.n);
      assert(hops.marked.length === 0, 'path cells keep a mark: ' + JSON.stringify(hops.marked));
      await clean(page, 'packets page');
      // The channel filter: the option text (a marked name) is clean; the
      // value, which the filter reads back, is still the server's hash.
      await page.waitForFunction(() => document.querySelectorAll('#fChannel option').length > 1, null, { timeout: 20000 });
      const opts = await page.$$eval('#fChannel option', els => els.map(e => ({ v: e.value, t: e.textContent })));
      assert(opts.every(o => !MARK_RE.test(o.t)), 'option text keeps a mark: ' + JSON.stringify(opts.slice(0, 3)));
      const hashes = new Set(channelHashes);
      assert(opts.filter(o => o.v).every(o => hashes.has(o.v)), 'option values are the channel hashes: ' + JSON.stringify(opts.slice(0, 3)));
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Home: My Mesh with a saved node holds no mark', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/home', {
        fn: (n) => {
          try {
            localStorage.setItem('meshcore-user-level', 'experienced'); // past the first-visit chooser
            localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: n.pk, name: n.name, addedAt: Date.now() }]));
          } catch (_) {}
        },
        arg: { pk: named.public_key, name: named.name },
      });
      await page.waitForSelector('.mnc-name:visible, .mm-row-name-text:visible, .mm-compact-name:visible', { timeout: 20000 });
      const r = await clean(page, 'home');
      assert(r.text.includes(named.name), 'the saved node reads unturned: ' + named.name);
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Node page: header holds no mark; its analytics page title neither', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/nodes/' + encodeURIComponent(named.public_key));
      await page.waitForFunction(() => { const t = document.querySelector('.node-full-title'); return t && t.textContent.trim().length > 0; }, null, { timeout: 20000 });
      const head = await page.$eval('.node-full-title', e => e.textContent);
      assert(!MARK_RE.test(head) && head === named.name, 'header: ' + JSON.stringify(head));
      await clean(page, 'node page');
      await page.evaluate((pk) => { location.hash = '#/nodes/' + encodeURIComponent(pk) + '/analytics'; }, named.public_key);
      await page.waitForFunction((n) => document.title.includes(n), named.name, { timeout: 20000 });
      await clean(page, 'node analytics');
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' New Nodes tool and Analytics channels tab hold no mark', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/tools/new-nodes');
      await page.waitForSelector('#app table tbody tr', { timeout: 20000 });
      await clean(page, 'new nodes');
      await page.evaluate(() => { location.hash = '#/analytics?tab=channels'; });
      await page.waitForSelector('#app table tbody tr', { timeout: 20000 });
      await page.waitForTimeout(300);
      await clean(page, 'analytics channels');
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });
  }
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
