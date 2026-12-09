/**
 * E2E (#1232): Live "My packets" — only the packets your own node sends or
 * receives, with the optional "possible direct messages".
 *
 * The node ("me") is a real fixture node with a name no other node has, put
 * in My Mesh by an init script. Packets are seeded through Live's own buffer
 * hook (window._liveBufferPacket, the WS path), one of each kind the
 * matcher knows: my advert, an advert from another key with my first byte,
 * my ANON_REQ (sender key), a decrypted channel message under my name and
 * one under another name, an undecrypted GRP_TXT, DMs whose 1-byte hash is
 * and is not mine, and an ACK.
 *
 * Covered:
 *   - desktop 1280x800, light, real clicks from a cold start: pick from My
 *     Mesh; only advert / ANON_REQ / channel message show, none marked;
 *     "Include possible direct messages" adds my-byte DMs (already buffered
 *     and new) with a "maybe" marker, never the other byte; the legend line;
 *     the hash holds mine=<pubkey>&possible=1; a reload restores it all; the
 *     filter is ANDed with the node filter; search picks another node by
 *     keyboard; × clears the filter and the hash;
 *   - phone 375x560, dark, touch, real taps from a cold start (Home → Live →
 *     gear): pick, toggle, the explanation on screen, no sideways scroll,
 *     theme colours on the marker.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1232-live-my-packets-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const isKey = (k) => typeof k === 'string' && /^[0-9a-f]{64}$/i.test(k);

// "me": a named fixture node whose name is unique; "other": a second named
// node for the search step.
async function pickNodes() {
  const r = await fetch(BASE + '/api/nodes?limit=2000');
  const nodes = ((await r.json()).nodes || []).filter((n) => isKey(n.public_key));
  const count = new Map();
  for (const n of nodes) if (n.name) count.set(n.name, (count.get(n.name) || 0) + 1);
  const unique = nodes.filter((n) => n.name && count.get(n.name) === 1 && /^[\w .-]{4,}$/.test(n.name));
  assert(unique.length >= 2, 'fixture needs two uniquely named nodes');
  const me = unique[0];
  const other = unique.find((n) => n.public_key.slice(0, 2) !== me.public_key.slice(0, 2));
  return { me: { key: me.public_key.toLowerCase(), name: me.name }, other: { key: other.public_key.toLowerCase(), name: other.name } };
}

let seq = 0;
function frame(tag, type, payload, opts) {
  const o = opts || {};
  return {
    id: 912320000 + (++seq),
    hash: 'e1232' + tag.replace(/[^0-9a-f]/g, '').slice(0, 3).padEnd(3, '0') + String(seq).padStart(8, '0'),
    raw_hex: '1100',
    route_type: 1,
    path_json: JSON.stringify(o.hops || []),
    observer_id: 'e2e-1232-obs',
    observer_name: 'e2e-1232',
    timestamp: new Date().toISOString(),
    snr: 5, rssi: -90,
    decoded: {
      header: { payloadTypeName: o.header || type },
      payload: Object.assign({ type: type }, payload),
      path: { hops: o.hops || [] },
    },
    _tag: tag,
  };
}

// One of each kind; `want` is the expected match with possible off / on.
function kinds(me) {
  const H = me.key.slice(0, 2);
  const X = H === '5c' ? '6d' : '5c';
  const sameByte = H + 'e1232' + '0'.repeat(57);
  return [
    { f: frame('advert-me', 'ADVERT', { pubKey: me.key, name: me.name }), off: 'exact', on: 'exact' },
    { f: frame('advert-same-byte', 'ADVERT', { pubKey: sameByte, name: 'E2E twin' }), off: null, on: null },
    { f: frame('anon-me', 'ANON_REQ', { destHash: X, srcPubKey: me.key }), off: 'exact', on: 'exact' },
    { f: frame('chan-me', 'CHAN', { sender: me.name, text: me.name + ': hi', channel: 'public' }, { header: 'GRP_TXT' }), off: 'name', on: 'name' },
    { f: frame('chan-other', 'CHAN', { sender: 'E2E someone', text: 'E2E someone: hi', channel: 'public' }, { header: 'GRP_TXT' }), off: null, on: null },
    { f: frame('grp-undecrypted', 'GRP_TXT', { channelHashHex: H.toUpperCase(), decryptionStatus: 'decryption_failed' }), off: null, on: null },
    { f: frame('dm-mine', 'TXT_MSG', { destHash: X, srcHash: H }), off: null, on: 'possible' },
    { f: frame('dm-to-me', 'REQ', { destHash: H, srcHash: X }), off: null, on: 'possible' },
    { f: frame('dm-not', 'TXT_MSG', { destHash: X, srcHash: X }), off: null, on: null },
    { f: frame('ack', 'ACK', { extraHash: me.key.slice(0, 8) }), off: null, on: null },
  ];
}

// Buffers frames and reports, per hash, whether the feed lists it and
// whether it carries the "maybe" marker. Realistic is off, so the feed is
// final when bufferPacket returns.
function seed(page, frames) {
  return page.evaluate((fs) => {
    for (const f of fs) window._liveBufferPacket(f);
    const out = {};
    for (const f of fs) {
      const el = document.querySelector('.live-feed-item[data-hash="' + f.hash + '"]');
      out[f._tag] = el ? (el.querySelector('.live-mine-maybe') ? 'maybe' : 'shown') : 'hidden';
    }
    return out;
  }, frames);
}
// The same report for frames already buffered (after a feed rebuild).
function report(page, frames) {
  return page.evaluate((fs) => {
    const out = {};
    for (const f of fs) {
      const el = document.querySelector('.live-feed-item[data-hash="' + f.hash + '"]');
      out[f._tag] = el ? (el.querySelector('.live-mine-maybe') ? 'maybe' : 'shown') : 'hidden';
    }
    return out;
  }, frames);
}
const expectFor = (list, mode) => Object.fromEntries(list.map((k) => [k.f._tag,
  !k[mode] ? 'hidden' : (k[mode] === 'possible' ? 'maybe' : 'shown')]));
function sameReport(got, want, msg) {
  const bad = Object.keys(want).filter((k) => got[k] !== want[k]).map((k) => k + ': ' + got[k] + ' (want ' + want[k] + ')');
  assert(!bad.length, msg + ': ' + bad.join(', '));
}
const freshKinds = (me) => kinds(me);

async function waitLiveReady(page) {
  await page.waitForSelector('.live-page', { timeout: 15000 });
  // connectWS() sets the handler after loadNodes() (see the multibyte suite).
  await page.waitForFunction(() => typeof window._liveWSHandler === 'function' && !!window._liveWSHandler(), null, { timeout: 20000 });
}
// The panel remembers being open (live-controls-expanded); open it if not.
async function openControls(page) {
  if (!(await page.isVisible('#liveMineInput'))) await page.click('#liveControlsToggle');
}
// The picked name's unscoped namesake lookup has answered (until then a
// name match is only "possible").
const namesakesChecked = (page) => page.waitForFunction(() => {
  const m = window._liveGetMine && window._liveGetMine();
  return !!m && m.namesakesChecked;
}, null, { timeout: 10000 });
const hashParams = (page) => page.evaluate(() => {
  const q = location.hash.split('?')[1] || '';
  const p = new URLSearchParams(q);
  return { mine: p.get('mine'), possible: p.get('possible'), node: p.get('node') };
});

let browser;
async function newPage(opts, theme, myMesh) {
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript((a) => {
    try {
      if (sessionStorage.getItem('e2e-1232-init')) return; // a reload keeps what the page saved
      sessionStorage.setItem('e2e-1232-init', '1');
      localStorage.setItem('meshcore-theme', a.theme);
      localStorage.setItem('meshcore-my-nodes', JSON.stringify(a.myMesh));
    } catch (_) {}
  }, { theme, myMesh });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(e.message));
  return page;
}

(async () => {
  const launch = { headless: true };
  if (process.env.CHROMIUM_PATH) launch.executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(launch);
  console.log('\n=== #1232 Live "My packets" E2E against ' + BASE + ' ===');
  const { me, other } = await pickNodes();
  const myMesh = [{ pubkey: me.key, name: me.name, addedAt: Date.now() }];

  await test('desktop 1280x800 light: pick from My Mesh, exact/name only, possible with "maybe", reload, AND, search, clear', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh);
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await page.click('#liveControlsToggle');
    assert(await page.isVisible('#liveMineInput'), 'My packets input visible');
    assert(!(await page.isVisible('#liveMinePossibleToggle')), 'the possible toggle waits for a node');

    // Pick from My Mesh with real clicks.
    await page.click('#liveMineInput');
    const opt = await page.waitForSelector('#liveMineDropdown .live-node-filter-option[data-key="' + me.key + '"]', { state: 'visible', timeout: 5000 });
    const group = await page.textContent('#liveMineDropdown .live-mine-group');
    assert(group === 'My Mesh', 'list headed My Mesh, got ' + group);
    await opt.click();
    let hp = await hashParams(page);
    assert(hp.mine === me.key && hp.possible === null, 'hash after pick ' + JSON.stringify(hp));
    assert(await page.inputValue('#liveMineInput') === me.name, 'input shows the name');
    await namesakesChecked(page);
    const ms = await page.evaluate(() => window._liveGetMine());
    assert(ms.nameUnsure === false, 'a unique fixture name is sure ' + JSON.stringify(ms));
    assert(await page.isVisible('#liveMinePossibleToggle') && !(await page.isChecked('#liveMinePossibleToggle')), 'toggle shown, off by default');
    const note = await page.textContent('#liveMineNote');
    assert(/first byte/.test(note) && /1 in 256/.test(note) && /maybe/.test(note), 'one-sentence 1-byte note: ' + note);
    assert(!(await page.isVisible('#liveMineLegend')), 'no legend line while possible is off');

    // Possible off: exact and name only, none marked.
    const set1 = freshKinds(me);
    sameReport(await seed(page, set1.map((k) => k.f)), expectFor(set1, 'off'), 'possible off');

    // Possible on: the already-buffered my-byte DMs come back marked.
    await page.click('#liveMinePossibleToggle');
    hp = await hashParams(page);
    assert(hp.mine === me.key && hp.possible === '1', 'hash after toggle ' + JSON.stringify(hp));
    sameReport(await report(page, set1.map((k) => k.f)), expectFor(set1, 'on'), 'rebuild with possible on');
    assert(await page.isVisible('#liveMineLegend'), 'legend explains the dashed maybe');
    const set2 = freshKinds(me);
    sameReport(await seed(page, set2.map((k) => k.f)), expectFor(set2, 'on'), 'live with possible on');

    // The marker uses the theme's muted text colour.
    const col = await page.evaluate(() => {
      const m = document.querySelector('.live-feed-item .live-mine-maybe');
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-muted)';
      document.body.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { got: getComputedStyle(m).color, want, theme: document.documentElement.getAttribute('data-theme') };
    });
    assert(col.got === col.want, 'marker colour from --text-muted ' + JSON.stringify(col));

    // Reload the deep link: everything restored.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await openControls(page);
    await namesakesChecked(page);
    const st = await page.evaluate(() => window._liveGetMine());
    assert(st && st.public_key === me.key && st.possible === true && st.name === me.name, 'restored ' + JSON.stringify(st));
    assert(await page.inputValue('#liveMineInput') === me.name, 'input restored');
    assert(await page.isChecked('#liveMinePossibleToggle'), 'toggle restored');
    const set3 = freshKinds(me);
    sameReport(await seed(page, set3.map((k) => k.f)), expectFor(set3, 'on'), 'after reload');

    // A live advert from another key under my name (review: it must reach
    // the name index although the filter drops it): my channel messages are
    // only "maybe" from then on.
    const twin = await seed(page, [
      frame('twin-advert', 'ADVERT', { pubKey: me.key.slice(0, 2) + 'f1232' + '0'.repeat(57), name: me.name }),
      frame('chan-me-after-twin', 'CHAN', { sender: me.name, text: me.name + ': hi' }, { header: 'GRP_TXT' }),
    ]);
    sameReport(twin, { 'twin-advert': 'hidden', 'chan-me-after-twin': 'maybe' }, 'namesake advert');

    // AND with the node filter (path hops): both must hold.
    const hopKey = 'ab12';
    await page.goto(BASE + '/#/live?node=' + hopKey + '&mine=' + me.key, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await openControls(page);
    await namesakesChecked(page);
    const andSet = [
      frame('and-both', 'ADVERT', { pubKey: me.key, name: me.name }, { hops: ['ab'] }),
      frame('and-mine-only', 'ADVERT', { pubKey: me.key, name: me.name }),
      frame('and-node-only', 'ADVERT', { pubKey: other.key, name: other.name }, { hops: ['ab'] }),
    ];
    const andGot = await seed(page, andSet);
    sameReport(andGot, { 'and-both': 'shown', 'and-mine-only': 'hidden', 'and-node-only': 'hidden' }, 'AND with ?node=');
    hp = await hashParams(page);
    assert(hp.node === hopKey && hp.mine === me.key && hp.possible === null, 'deep link without possible ' + JSON.stringify(hp));
    await page.click('#liveNodeFilterClear');

    // Search: another node, picked with the keyboard.
    await page.click('#liveMineInput');
    await page.fill('#liveMineInput', other.name);
    await page.waitForSelector('#liveMineDropdown .live-node-filter-option[data-key="' + other.key + '"]', { timeout: 5000 });
    const groups = await page.$$eval('#liveMineDropdown .live-mine-group', (els) => els.map((e) => e.textContent));
    assert(groups.includes('Search'), 'search results headed Search: ' + groups);
    const idx = await page.$$eval('#liveMineDropdown .live-node-filter-option', (els, k) => els.findIndex((e) => e.dataset.key === k), other.key);
    for (let i = 0; i <= idx; i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    hp = await hashParams(page);
    assert(hp.mine === other.key, 'search pick in the hash ' + JSON.stringify(hp));

    // Clear: every packet again, the hash forgets it.
    await page.click('#liveMineClear');
    hp = await hashParams(page);
    assert(hp.mine === null && hp.possible === null, 'hash cleared ' + JSON.stringify(hp));
    assert(await page.evaluate(() => window._liveGetMine()) === null, 'state cleared');
    const any = await seed(page, [frame('after-clear', 'TXT_MSG', { destHash: '01', srcHash: '02' })]);
    assert(any['after-clear'] === 'shown', 'unfiltered after clear');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('phone 375x560 dark, touch, cold start: Home → Live → gear → pick → toggle; note on screen, no sideways scroll', async () => {
    const page = await newPage({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, 'dark', myMesh);
    // Home re-renders while it loads, so a handle can go stale: retry.
    const tapSel = async (sel) => {
      let b = null;
      for (let i = 0; i < 5 && !b; i++) {
        try {
          const el = await page.waitForSelector(sel, { state: 'visible', timeout: 10000 });
          await el.scrollIntoViewIfNeeded({ timeout: 2000 });
          b = await el.boundingBox();
        } catch (e) { if (!/not attached|detached/.test(e.message) || i === 4) throw e; }
      }
      assert(b && b.width > 0, 'no box for ' + sel);
      await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
      return b;
    };
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await tapSel('#chooseExp');
    await tapSel('.bottom-nav [data-route="live"]');
    await waitLiveReady(page);
    await tapSel('#liveControlsToggle');
    const inBox = await tapSel('#liveMineInput');
    assert(inBox.height >= 28, 'input height ' + JSON.stringify(inBox));
    await tapSel('#liveMineDropdown .live-node-filter-option[data-key="' + me.key + '"]');
    let hp = await hashParams(page);
    assert(hp.mine === me.key, 'picked by tap ' + JSON.stringify(hp));
    await namesakesChecked(page);
    const cb = await tapSel('#liveMinePossibleToggle');
    assert(cb, 'toggle tapped');
    hp = await hashParams(page);
    assert(hp.possible === '1' && await page.isChecked('#liveMinePossibleToggle'), 'toggle by tap ' + JSON.stringify(hp));

    const geo = await page.evaluate(() => {
      const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width }; };
      return { sw: document.scrollingElement.scrollWidth, iw: innerWidth, row: r('liveMineWrap'), opt: r('liveMinePossible'), note: r('liveMineNote'),
        theme: document.documentElement.getAttribute('data-theme') };
    });
    assert(geo.theme === 'dark', 'dark theme ' + geo.theme);
    assert(geo.sw <= geo.iw, 'no sideways page scroll ' + JSON.stringify(geo));
    assert(geo.row.l >= 0 && geo.row.r <= geo.iw && geo.opt.r <= geo.iw && geo.note.r <= geo.iw && geo.note.w > 0, 'picker, option and note inside the width ' + JSON.stringify(geo));

    // The feed is hidden on a phone (live.css), but the filter still decides
    // what is drawn: the same report from its DOM.
    const set = freshKinds(me);
    sameReport(await seed(page, set.map((k) => k.f)), expectFor(set, 'on'), 'phone, possible on');
    const col = await page.evaluate(() => {
      const m = document.querySelector('.live-feed-item .live-mine-maybe');
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-muted)';
      document.body.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { got: getComputedStyle(m).color, want };
    });
    assert(col.got === col.want, 'dark marker colour from --text-muted ' + JSON.stringify(col));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { if (browser) await browser.close(); } catch (_) {}
  process.exit(1);
});
