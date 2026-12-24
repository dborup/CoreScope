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
 *   - layout at 1280x800 and 1024x500 (with and without 16 region groups,
 *     the #670 guard): with nothing picked the collapsed field ends the
 *     scope row, the panel is not capped, and no existing control moves
 *     (at 1024x500 with the default config the two scope toggles sit up to
 *     9px lower, as their row takes the field); the list is not covered
 *     (with 16 groups it opens upward, clear of the VCR bar) and a click
 *     on the option picks;
 *   - the namesake search answer reaches the matcher: a namesake missing
 *     from Live's node list, or a full (unsure) page, makes my channel
 *     message "maybe";
 *   - a "maybe" match draws its route dashed (live-path-uncertain, 4 6), an
 *     exact one solid;
 *   - a replayed advert (Packets-page replay) under my name is not learned:
 *     my channel messages stay a sure name match; a live one is learned
 *     although "Multibyte only" drops it;
 *   - phone 375x460, dark, touch, real taps from a cold start (Home → Live →
 *     gear): no control moves, pick, toggle, the explanation on screen, no
 *     sideways scroll, theme colours on the marker; and with My Mesh empty
 *     a pasted key + Enter, where only the reveal brings the explanation
 *     into the capped panel's view, and the × keeps its 32px look and its
 *     place with a 44px touch target that never covers the field (both
 *     cases cap the panel with 16 stubbed region groups, by 40px or more,
 *     so they do not depend on fonts, and scroll it to its end);
 *   - landscape phone 667x375, capped panel: a long search list opens
 *     below the field at its full height (no upward flip, no max-height),
 *     scrolled into view by the panel;
 *   - uncapped panel 1024x500: a long search list opens below the field,
 *     cut to its room above the VCR bar, its last option reachable.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1232-live-my-packets-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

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
// The phone cases need a capped panel. Left to the default config, whether
// it is capped at a given size depends on fonts: at 375x460 the content
// was 20px (macOS) to 28px (Linux) taller than its box, at 375x480 0px on
// macOS, and the deeper the cap, the further under the fold the field. So
// the phone cases do not rely on a size: 16 region groups (stubbed as in
// the #670 suite) wrap into several rows of quick picks on a phone, which
// caps the panel by far more than any font change (CAP_MARGIN asserts it),
// and the cases scroll the panel to its end, where the field is, as a user
// does.
const PHONE_GROUPS = 16;
const CAP_MARGIN = 40;
async function waitCappedWithMargin(page, tag) {
  const m = () => page.evaluate(() => {
    const b = document.getElementById('liveControlsBody');
    return { capped: document.getElementById('liveControls').classList.contains('is-capped'), sh: b.scrollHeight, ch: b.clientHeight };
  });
  await page.waitForFunction(() => document.getElementById('liveControls').classList.contains('is-capped'), null, { timeout: 5000 })
    .catch(async () => { throw new Error(tag + ': the panel is not capped ' + JSON.stringify(await m())); });
  await page.waitForFunction((n) => document.querySelectorAll('#liveControlsBody .region-quick-pick').length === n, PHONE_GROUPS, { timeout: 15000 })
    .catch(() => { throw new Error(tag + ': the ' + PHONE_GROUPS + ' region groups did not render'); });
  const g = await m();
  assert(g.capped && g.sh - g.ch >= CAP_MARGIN, tag + ': the panel is capped by less than ' + CAP_MARGIN + 'px, so the case could depend on fonts ' + JSON.stringify(g));
}
// Scrolls the capped panel to its end, where the "My packets" field is the
// last row, as a user scrolls to it; the field is then wholly in the box.
async function scrollPanelToEnd(page, tag) {
  const g = await page.evaluate(() => {
    const b = document.getElementById('liveControlsBody');
    b.scrollTop = b.scrollHeight;
    const box = b.getBoundingClientRect(), f = document.getElementById('liveMineInput').getBoundingClientRect();
    return { boxTop: box.top, boxBottom: box.bottom, top: f.top, bottom: f.bottom };
  });
  assert(g.top >= g.boxTop && g.bottom <= g.boxBottom, tag + ': the field is in the panel\'s box at its end ' + JSON.stringify(g));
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

// Region groups and areas as the #670 suite stubs them.
async function routeRegionGroups(ctx, n) {
  const G = Array.from({ length: n }, (_, i) => ({ name: 'Region group ' + (i + 1), codes: ['SJC'] }));
  await ctx.route((u) => u.pathname === '/api/config/regions/groups', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify(G) }));
  await ctx.route((u) => u.pathname === '/api/config/areas', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ key: 'north', label: 'North' }, { key: 'south', label: 'South' }]) }));
}
// Every visible control in the open panel outside the "My packets" row,
// where it is now and where it is with that row taken out (master's
// layout), measured in one synchronous pass.
const controlShift = (page) => page.evaluate(() => {
  const body = document.getElementById('liveControlsBody');
  const row = document.querySelector('.live-mine-row');
  const snap = () => {
    const m = new Map();
    body.querySelectorAll('input, button, select, label, .region-quick-pick').forEach((el) => {
      if (row.contains(el) || !el.getClientRects().length) return;
      const r = el.getBoundingClientRect();
      m.set(el, [Math.round(r.left), Math.round(r.top)]);
    });
    return m;
  };
  const shown = snap();
  row.style.display = 'none';
  const without = snap();
  row.style.display = '';
  const moved = [];
  for (const [el, a] of shown) {
    const b = without.get(el);
    if (!b || a[0] !== b[0] || a[1] !== b[1]) {
      moved.push({ el: el.id || (el.tagName + ':' + el.textContent.trim().slice(0, 20)), dx: b ? a[0] - b[0] : null, dy: b ? a[1] - b[1] : null,
        scope: !!el.closest('.live-scope-toggles') });
    }
  }
  const mid = (el) => { const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2; };
  return { moved, mineMid: mid(document.getElementById('liveMineInput')), scopeMid: mid(document.getElementById('liveColorScopeToggle')),
    capped: document.getElementById('liveControls').classList.contains('is-capped'),
    placeholder: document.getElementById('liveMineInput').placeholder,
    sw: document.scrollingElement.scrollWidth, iw: innerWidth };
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

  // The field comes after every existing control. Each existing control's
  // position with the row shown vs with it taken out (display: none) is
  // the layout master has. Only at 1024x500 with the default config does
  // the 13px scope row take the 30px field and grow, so its two toggles
  // sit up to 9px lower there; nothing else moves anywhere.
  const LAYOUTS = [
    { w: 1280, h: 800, groups: 0, scopeDrop: 0 },
    { w: 1024, h: 500, groups: 16, scopeDrop: 0 }, // the #670 "panel fits" guard
    { w: 1024, h: 500, groups: 0, scopeDrop: 9 },
  ];
  await test('layout: with nothing picked the collapsed field ends the scope row, the panel fits, no existing control moves, and the list is not covered (1280x800, 1024x500 with and without 16 region groups)', async () => {
    for (const L of LAYOUTS) {
      const tag = L.w + 'x' + L.h + (L.groups ? ' ' + L.groups + ' groups' : '');
      const page = await newPage({ viewport: { width: L.w, height: L.h } }, 'light', myMesh);
      if (L.groups) await routeRegionGroups(page.context(), L.groups);
      await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await waitLiveReady(page);
      await openControls(page);
      await page.waitForSelector('#liveDagiFilter .dagi-trigger', { state: 'visible', timeout: 15000 });
      if (L.groups) await page.waitForFunction((n) => document.querySelectorAll('#liveControlsBody .region-quick-pick').length === n, L.groups, { timeout: 15000 });
      await page.waitForTimeout(300);
      const g = await controlShift(page);
      assert(g.placeholder === 'My packets…', tag + ': the collapsed field names itself: ' + g.placeholder);
      assert(Math.abs(g.mineMid - g.scopeMid) < 12, tag + ': the field shares the "Color by scope" row ' + JSON.stringify(g));
      const bad = g.moved.filter((m) => !(L.scopeDrop && m.scope && m.dx === 0 && m.dy > 0 && m.dy <= L.scopeDrop));
      assert(!bad.length, tag + ': existing controls moved ' + JSON.stringify(bad));
      assert(!g.capped, tag + ': the panel fits (#670) ' + JSON.stringify(g));
      assert(g.sw <= g.iw, tag + ': no sideways scroll ' + JSON.stringify(g));
      // The list is not covered (at 1024x500 with 16 groups it would run
      // under the VCR bar, so it opens upward) and a real click picks.
      await page.click('#liveMineInput');
      const sel = '#liveMineDropdown .live-node-filter-option[data-key="' + me.key + '"]';
      await page.waitForSelector(sel, { state: 'visible', timeout: 5000 });
      const hit = await page.evaluate((sel) => {
        const o = document.querySelector(sel).getBoundingClientRect();
        const t = document.elementFromPoint(o.left + o.width / 2, o.top + o.height / 2);
        return { ok: !!t && !!t.closest(sel), top: t && (t.id || t.className), at: [o.left, o.top, o.bottom].map(Math.round) };
      }, sel);
      assert(hit.ok, tag + ': the My Mesh option is covered ' + JSON.stringify(hit));
      await page.click(sel);
      assert((await hashParams(page)).mine === me.key, tag + ': a click on the option picks');
      assert(page.__errors.length === 0, tag + ': page errors: ' + page.__errors[0]);
      await page.context().close();
    }
  });

  // The namesake answer reaches the matcher (live.js lookupNamesakes): the
  // unscoped search is stubbed so its namesakes are not in Live's node list.
  await test('the namesake search decides my channel message: a namesake outside the node list makes it "maybe", and so does a full (unsure) page', async () => {
    const twin = 'fe' + 'e1232' + '1'.repeat(57);
    const cases = [
      { tag: 'namesake', unsure: false, nodes: [{ public_key: me.key, name: me.name }, { public_key: twin, name: me.name }] },
      { tag: 'full page', unsure: true, nodes: [{ public_key: me.key, name: me.name }].concat(
        Array.from({ length: 9 }, (_, i) => ({ public_key: 'fd' + 'e1232' + String(i).repeat(57), name: me.name + ' ' + i }))) },
    ];
    for (const c of cases) {
      const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh);
      let searches = 0;
      await page.context().route((u) => u.pathname === '/api/nodes/search', (r) => {
        if (new URL(r.request().url()).searchParams.get('q') !== me.name) return r.continue();
        searches++;
        return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ nodes: c.nodes }) });
      });
      await page.goto(BASE + '/#/live?mine=' + me.key, { waitUntil: 'domcontentloaded' });
      await waitLiveReady(page);
      await namesakesChecked(page);
      const chan = () => frame('chan-me', 'CHAN', { sender: me.name, text: me.name + ': hi', channel: 'public' }, { header: 'GRP_TXT' });
      sameReport(await seed(page, [chan()]), { 'chan-me': 'hidden' }, c.tag + ', possible off');
      await openControls(page);
      await page.click('#liveMinePossibleToggle');
      sameReport(await seed(page, [chan()]), { 'chan-me': 'maybe' }, c.tag + ', possible on');
      const ms = await page.evaluate(() => window._liveGetMine());
      assert(searches === 1 && ms.nameUnsure === c.unsure, c.tag + ': one search, unsure ' + c.unsure + ' ' + JSON.stringify({ searches, ms }));
      assert(page.__errors.length === 0, c.tag + ': page errors: ' + page.__errors[0]);
      await page.context().close();
    }
  });

  await test('a "maybe" (1-byte) match draws its route dashed, an exact one solid', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh);
    await page.goto(BASE + '/#/live?mine=' + me.key + '&possible=1', { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await namesakesChecked(page);
    await page.waitForFunction(() => window._liveTestSeams.getAnimCount() === 0, null, { timeout: 30000 });
    // Record the fading core lines Live draws (as the #912 suite does).
    const hops = await page.evaluate(() => {
      window.__e2e1232Polys = [];
      const orig = L.polyline;
      L.polyline = function (latlngs, options) {
        const p = orig.apply(this, arguments);
        window.__e2e1232Polys.push({ className: (options && options.className) || '', dashArray: (options && options.dashArray) || null,
          opacity: options && options.opacity, weight: options && options.weight, n: (latlngs || []).length });
        return p;
      };
      // Two fixture nodes with distinct positions: a multi-byte hop route.
      const nd = window._liveNodeData();
      const out = [];
      for (const k of Object.keys(nd).sort()) {
        const n = nd[k];
        if (!n.lat || !n.lon || out.some((o) => Math.abs(o.lat - n.lat) < 0.01 && Math.abs(o.lon - n.lon) < 0.01)) continue;
        out.push({ key: k, lat: n.lat, lon: n.lon });
        if (out.length === 2) break;
      }
      return out;
    });
    assert(hops.length === 2, 'fixture needs two nodes with GPS');
    const H = me.key.slice(0, 2);
    const X = H === '5c' ? '6d' : '5c';
    const draw = (tag, type, payload) => page.evaluate(async ({ f, hops }) => {
      window.__e2e1232Polys.length = 0;
      f.path_json = JSON.stringify(hops.map((h) => h.key.slice(0, 6).toUpperCase()));
      f.resolved_path = JSON.stringify(hops.map((h) => h.key));
      f.decoded.path = { hops: hops.map((h) => h.key.slice(0, 6).toUpperCase()) };
      window._liveWSHandler()({ type: 'packet', data: f });
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, 100));
      while (window._liveTestSeams.getAnimCount() > 0) {
        if (Date.now() - t0 > 60000) throw new Error('animation did not finish');
        await new Promise((r) => setTimeout(r, 50));
      }
      // The core line of each segment: not its glow (weight 6), not the
      // invisible clickable route (opacity 0).
      return window.__e2e1232Polys.filter((p) => p.n === 2 && p.opacity > 0 && p.weight <= 2);
    }, { f: frame(tag, type, payload), hops });
    const dashed = (p) => /\blive-path-uncertain\b/.test(p.className) && p.dashArray === '4 6';
    const maybe = await draw('route-maybe', 'TXT_MSG', { destHash: X, srcHash: H });
    assert(maybe.length >= 1 && maybe.every(dashed), 'the maybe route is dashed: ' + JSON.stringify(maybe));
    const exact = await draw('route-exact', 'ANON_REQ', { destHash: X, srcPubKey: me.key });
    assert(exact.length >= 1 && !exact.some(dashed), 'the exact route is solid: ' + JSON.stringify(exact));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('a replayed advert under my name does not make my name ambiguous (replay guard)', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh);
    // A Packets-page replay handed to Live: an advert from another key under
    // my name. It may carry an old name, so the name index must not learn it.
    const twin = frame('replay-twin', 'ADVERT', { pubKey: me.key.slice(0, 2) + 'f1232' + 'a'.repeat(57), name: me.name });
    await page.context().addInitScript((t) => {
      try { if (!sessionStorage.getItem('e2e-1232-replay')) { sessionStorage.setItem('e2e-1232-replay', '1'); sessionStorage.setItem('replay-packet', JSON.stringify([t])); } } catch (_) {}
    }, twin);
    await page.goto(BASE + '/#/live?mine=' + me.key, { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await namesakesChecked(page);
    // The replay runs 1.5 s after init and mutes live traffic for 12 s.
    await page.waitForFunction(() => !sessionStorage.getItem('replay-packet'), null, { timeout: 10000 });
    await page.waitForTimeout(13500);
    const got = await seed(page, [frame('chan-me-after-replay', 'CHAN', { sender: me.name, text: me.name + ': hi' }, { header: 'GRP_TXT' })]);
    sameReport(got, { 'chan-me-after-replay': 'shown' }, 'after a replayed namesake advert');

    // A live advert is learned before any filter drops it, "Multibyte only"
    // included (a 0-hop advert is not multi-byte, so that filter drops it).
    await openControls(page);
    await page.check('#liveMultibyteToggle');
    sameReport(await seed(page, [frame('live-twin-mb', 'ADVERT', { pubKey: me.key.slice(0, 2) + 'f1233' + 'b'.repeat(57), name: me.name })]),
      { 'live-twin-mb': 'hidden' }, 'Multibyte only drops the 0-hop advert');
    await page.uncheck('#liveMultibyteToggle');
    sameReport(await seed(page, [frame('chan-me-after-mb', 'CHAN', { sender: me.name, text: me.name + ': hi' }, { header: 'GRP_TXT' })]),
      { 'chan-me-after-mb': 'hidden' }, 'my name is ambiguous after the dropped live advert (possible off: not shown)');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('phone 375x460 dark, touch, cold start: Home → Live → gear → pick → toggle; no control moves, note on screen in the capped panel, no sideways scroll', async () => {
    const page = await newPage({ viewport: { width: 375, height: 460 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, 'dark', myMesh);
    await routeRegionGroups(page.context(), PHONE_GROUPS);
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
    // The row is last, so nothing moves on a phone either; the panel is
    // capped, and the field is under the fold until scrolled to.
    await waitCappedWithMargin(page, 'phone 375x460');
    const g = await controlShift(page);
    assert(!g.moved.length, 'phone: existing controls moved ' + JSON.stringify(g.moved));
    assert(g.capped, 'phone: the panel is capped at 375x460 ' + JSON.stringify(g));
    await scrollPanelToEnd(page, 'phone 375x460');
    const inBox = await tapSel('#liveMineInput');
    assert(inBox.height >= 28, 'input height ' + JSON.stringify(inBox));
    await tapSel('#liveMineDropdown .live-node-filter-option[data-key="' + me.key + '"]');
    let hp = await hashParams(page);
    assert(hp.mine === me.key, 'picked by tap ' + JSON.stringify(hp));
    // The option row and its note come below every control, under the
    // fold at 460px; after the pick the note's last line is the topmost
    // element there, with no scroll by the test.
    await page.waitForFunction(() => {
      const n = document.getElementById('liveMineNote').getBoundingClientRect();
      const el = document.elementFromPoint(n.left + 10, n.bottom - 4);
      return !!el && el.id === 'liveMineNote';
    }, null, { timeout: 5000 }).catch(async () => {
      throw new Error('note not on screen after the pick ' + JSON.stringify(await page.evaluate(() => {
        const n = document.getElementById('liveMineNote').getBoundingClientRect(); return { t: n.top, b: n.bottom, vh: innerHeight };
      })));
    });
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

  // A pick from the list needs no reveal: the open list scrolled the capped
  // panel to its end, and closing it leaves the panel at its new end, the
  // option row. With My Mesh empty the list is one short line, so after a
  // pasted key + Enter only the reveal brings the note into view.
  await test('phone 375x460, My Mesh empty: a pasted key + Enter reveals the note in the capped panel', async () => {
    const page = await newPage({ viewport: { width: 375, height: 460 }, hasTouch: true, isMobile: true }, 'dark', []);
    await routeRegionGroups(page.context(), PHONE_GROUPS);
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    // A real tap at the element's centre, scrolled into view first (a
    // no-op once it is in view).
    const tap = async (sel) => {
      const el = await page.waitForSelector(sel, { state: 'visible', timeout: 10000 });
      await el.scrollIntoViewIfNeeded({ timeout: 2000 });
      const b = await el.boundingBox();
      await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    };
    await tap('#liveControlsToggle');
    await waitCappedWithMargin(page, '375x460, My Mesh empty');
    // The field is the last row, at the bottom of the panel's box once the
    // panel is scrolled to its end; the option row and its note come below
    // it, so only the reveal can bring the note into view.
    await scrollPanelToEnd(page, '375x460, My Mesh empty');
    await tap('#liveMineInput');
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'liveMineInput');
    await page.keyboard.insertText(me.key);
    await page.keyboard.press('Enter');
    assert((await hashParams(page)).mine === me.key, 'picked by key');
    await page.waitForFunction(() => {
      const n = document.getElementById('liveMineNote').getBoundingClientRect();
      const el = document.elementFromPoint(n.left + 10, n.bottom - 4);
      return !!el && el.id === 'liveMineNote';
    }, null, { timeout: 5000 }).catch(async () => {
      throw new Error('note not on screen after the pick ' + JSON.stringify(await page.evaluate(() => {
        const n = document.getElementById('liveMineNote').getBoundingClientRect();
        const b = document.getElementById('liveControlsBody');
        return { t: n.top, b: n.bottom, box: b.getBoundingClientRect().bottom, st: b.scrollTop, sh: b.scrollHeight, ch: b.clientHeight };
      })));
    });
    // The × keeps its 32px look and its place right after the field (no
    // margin on touch), but, like the list's options, takes a 44px touch
    // target centred on it. Where that square reaches over the field's
    // last 6px the field stays on top, so a tap on the field never clears
    // the filter: every point of the square hits the × or the field, the
    // field's right edge hits the field, and the points clear of the field
    // hit the ×. Nothing scrolls sideways, and a real tap just above the
    // visible button clears.
    await page.evaluate(() => document.getElementById('liveMineClear').scrollIntoView({ block: 'center' }));
    const x = await page.evaluate(() => {
      const c = document.getElementById('liveMineClear');
      const r = c.getBoundingClientRect(), ir = document.getElementById('liveMineInput').getBoundingClientRect();
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      const at = (px, py) => {
        const t = document.elementFromPoint(px, py);
        return !t ? 'none' : t.closest('#liveMineClear') ? 'x' : t.id === 'liveMineInput' ? 'field' : (t.id || t.className || t.tagName);
      };
      // Inside the field by more than 1px: 'field'; outside by more: 'x';
      // on its border either is fine.
      const inField = (px, py, d) => px > ir.left + d && px < ir.right - d && py > ir.top + d && py < ir.bottom - d;
      const wrong = [];
      for (let dx = -21; dx <= 21; dx += 3) {
        for (let dy = -21; dy <= 21; dy += 3) {
          const px = cx + dx, py = cy + dy, got = at(px, py);
          const ok = inField(px, py, 1) ? got === 'field' : !inField(px, py, -1) ? got === 'x' : (got === 'x' || got === 'field');
          if (!ok) wrong.push([dx, dy, got]);
        }
      }
      const row = document.querySelector('.live-mine-row');
      return { w: Math.round(r.width), h: Math.round(r.height), top: r.top, cx, gap: Math.round(r.left - ir.right), wrong,
        inputEdge: at(ir.right - 2, (ir.top + ir.bottom) / 2) === 'field',
        rowSW: row.scrollWidth, rowCW: row.clientWidth, sw: document.scrollingElement.scrollWidth, iw: innerWidth };
    });
    assert(x.w <= 32 && x.h <= 32, 'the × keeps its 32px look ' + JSON.stringify(x));
    assert(Math.abs(x.gap) <= 1, 'the × stays right after the field, as with a mouse (no touch margin) ' + JSON.stringify(x));
    assert(x.inputEdge, 'the field\'s right edge still hits the field ' + JSON.stringify(x));
    assert(!x.wrong.length, 'the 44px square around the × hits the × (or the field where it covers the field) ' + JSON.stringify(x));
    assert(x.rowSW <= x.rowCW && x.sw <= x.iw, 'no sideways scroll ' + JSON.stringify(x));
    await page.touchscreen.tap(x.cx, x.top - 4);
    assert((await hashParams(page)).mine === null, 'a tap just above the visible × clears ' + JSON.stringify(x));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  // placeList leaves a capped panel alone: the list opens below the field
  // at its full height inside the panel's scroll box, and the panel
  // scrolls it into view (#671). On a landscape phone the field ends a
  // capped panel near the screen's bottom, so a long list has too little
  // room below it; flipping it upward or shortening it there would be the
  // uncapped layout's fix applied to the wrong box.
  await test('landscape phone 667x375, capped panel: a long search list opens below the field at full height, scrolled into view', async () => {
    const page = await newPage({ viewport: { width: 667, height: 375 }, hasTouch: true, isMobile: true }, 'dark', myMesh);
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await openControls(page);
    await page.waitForFunction(() => document.getElementById('liveControls').classList.contains('is-capped'), null, { timeout: 5000 })
      .catch(() => { throw new Error('the panel is not capped at 667x375'); });
    const field = await page.waitForSelector('#liveMineInput', { state: 'visible', timeout: 10000 });
    await field.scrollIntoViewIfNeeded({ timeout: 2000 }); // under the capped panel's fold
    const ib = await field.boundingBox();
    // Where the field is when the list opens: below it there is less room
    // than the list needs, and more above it (the uncapped flip's trigger).
    const room = await page.evaluate(() => {
      const r = document.getElementById('liveMineInput').getBoundingClientRect();
      return { below: Math.round(innerHeight - r.bottom), above: Math.round(r.top) };
    });
    await page.touchscreen.tap(ib.x + ib.width / 2, ib.y + ib.height / 2);
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'liveMineInput');
    await page.keyboard.insertText('e');
    await page.waitForFunction(() => document.querySelectorAll('#liveMineDropdown .live-node-filter-option').length >= 6, null, { timeout: 10000 })
      .catch(() => { throw new Error('the fixture needs 6+ nodes matching "e"'); });
    await page.waitForTimeout(400); // the #671 scroll into view
    const g = await page.evaluate(() => {
      const d = document.getElementById('liveMineDropdown');
      const dr = d.getBoundingClientRect();
      const ir = document.getElementById('liveMineInput').getBoundingClientRect();
      const o = d.querySelector('.live-node-filter-option').getBoundingClientRect();
      const t = document.elementFromPoint(o.left + o.width / 2, o.top + o.height / 2);
      return { up: d.classList.contains('live-mine-up'), maxHeight: d.style.maxHeight, top: Math.round(dr.top), height: Math.round(dr.height),
        inputBottom: Math.round(ir.bottom), firstOnTop: !!t && !!t.closest('#liveMineDropdown .live-node-filter-option') };
    });
    assert(room.below < g.height && room.above > room.below, 'the case needs a list taller than the room below the field ' + JSON.stringify({ room, g }));
    assert(!g.up && g.top >= g.inputBottom - 1, 'the list opens below the field ' + JSON.stringify(g));
    assert(g.maxHeight === '', 'the list keeps its own height (no inline max-height) ' + JSON.stringify(g));
    assert(g.firstOnTop, 'the first option is scrolled into view and on top ' + JSON.stringify(g));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  // On an uncapped panel placeList keeps a long list inside its room: at
  // 1024x500 the field sits mid-screen with more room below than above,
  // so the list opens below and is cut to that room (inline max-height),
  // clear of the VCR bar, and its last option is reachable by scrolling
  // the list. Without the max-height the 240px list runs under the bar.
  await test('uncapped panel 1024x500: a long search list opens below, no taller than the room above the VCR bar, last option reachable', async () => {
    const page = await newPage({ viewport: { width: 1024, height: 500 } }, 'light', myMesh);
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);
    await openControls(page);
    await page.waitForSelector('#liveDagiFilter .dagi-trigger', { state: 'visible', timeout: 15000 });
    await page.click('#liveMineInput');
    await page.keyboard.insertText('e');
    await page.waitForFunction(() => document.querySelectorAll('#liveMineDropdown .live-node-filter-option').length >= 6, null, { timeout: 10000 })
      .catch(() => { throw new Error('the fixture needs 6+ nodes matching "e"'); });
    await page.waitForTimeout(300);
    const g = await page.evaluate(() => {
      const d = document.getElementById('liveMineDropdown');
      const dr = d.getBoundingClientRect(), ir = document.getElementById('liveMineInput').getBoundingClientRect();
      const vr = document.getElementById('vcrBar').getBoundingClientRect();
      return { capped: document.getElementById('liveControls').classList.contains('is-capped'), up: d.classList.contains('live-mine-up'),
        maxHeight: d.style.maxHeight, top: Math.round(dr.top), bottom: Math.round(dr.bottom), content: d.scrollHeight,
        inputBottom: Math.round(ir.bottom), vcrTop: Math.round(vr.top) };
    });
    assert(!g.capped && g.content > g.vcrTop - g.inputBottom, 'the case needs an uncapped panel and a list taller than the room below the field ' + JSON.stringify(g));
    assert(!g.up && g.top >= g.inputBottom - 1, 'the list opens below the field ' + JSON.stringify(g));
    assert(g.maxHeight !== '' && g.bottom <= g.vcrTop, 'the list is no taller than its room, clear of the VCR bar ' + JSON.stringify(g));
    const last = await page.evaluate(() => {
      const d = document.getElementById('liveMineDropdown');
      d.scrollTop = d.scrollHeight;
      const opts = d.querySelectorAll('.live-node-filter-option');
      const o = opts[opts.length - 1].getBoundingClientRect();
      const t = document.elementFromPoint(o.left + o.width / 2, o.top + o.height / 2);
      return { ok: !!t && t.closest('.live-node-filter-option') === opts[opts.length - 1], top: t && (t.id || t.className), at: [o.top, o.bottom].map(Math.round) };
    });
    assert(last.ok, 'the last option is on top after scrolling the list ' + JSON.stringify(last));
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
