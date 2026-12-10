/**
 * E2E (#1232 M3): the Packets page's "My packets" filter, the shared
 * picker (own-packets-picker.js) that Live uses too.
 *
 * "me" is a real fixture node with a name no other node has, put in My Mesh
 * by an init script. The real /api/packets answer gets one synthetic row of
 * each kind the matcher knows, newest first: my advert, an advert from
 * another key with my first byte, my ANON_REQ (sender key), a decrypted
 * channel message under my name and one under another name, an undecrypted
 * GRP_TXT, DMs whose 1-byte hash is and is not mine, and an ACK.
 *
 * Covered:
 *   - desktop 1280x800, light, real clicks from a cold start: pick from My
 *     Mesh; only advert / ANON_REQ / channel message stay, none marked;
 *     "Include possible direct messages" adds my-byte DMs with the "maybe"
 *     marker (theme colour), never the other byte; the hash holds
 *     mine=<pubkey>&possible=1; a reload of that link restores it all; it
 *     is ANDed with the filter expression; picking, toggling and clearing
 *     make no per-packet request; × clears the filter and the hash;
 *   - a cold deep link with mine=&possible=1, then Clear filters resets the
 *     node, the option and the hash;
 *   - the flat view (Group by Hash off) from that deep link: the REST rows,
 *     then packets through the real WebSocket listeners (my advert, a DM
 *     with my byte, a DM with another byte) are filtered the same way, and
 *     turning the option off drops the WebSocket "maybe" row;
 *   - phone 375x560, dark, touch, real taps from a cold start (Home →
 *     Packets → the navbar's Filters → pick → toggle): the note on screen, no sideways
 *     scroll, the marker, the hash.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1232-packets-my-packets-e2e.js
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

// "me": a named fixture node whose name no other node holds.
async function pickMe() {
  const r = await fetch(BASE + '/api/nodes?limit=2000');
  const nodes = ((await r.json()).nodes || []).filter((n) => isKey(n.public_key));
  const count = new Map();
  for (const n of nodes) if (n.name) count.set(n.name, (count.get(n.name) || 0) + 1);
  const me = nodes.find((n) => n.name && count.get(n.name) === 1 && /^[\w .-]{4,}$/.test(n.name));
  assert(me, 'fixture needs a uniquely named node');
  return { key: me.public_key.toLowerCase(), name: me.name };
}

// One synthetic row per kind; `off`/`on` is the expected match with the
// possible option off / on. Hashes are 16 hex, unique per run.
function kinds(me) {
  const H = me.key.slice(0, 2);
  const X = H === '5c' ? '6d' : '5c';
  const sameByte = H + 'e1232' + '0'.repeat(57);
  const run = Date.now().toString(16).slice(-6);
  let n = 0;
  const k = (tag, ptype, decoded, off, on) => ({ tag, ptype, decoded, off, on,
    hash: 'e1232' + run + String(++n).padStart(5, '0') });
  return [
    k('advert-me', 4, { type: 'ADVERT', pubKey: me.key, name: me.name }, 'exact', 'exact'),
    k('advert-same-byte', 4, { type: 'ADVERT', pubKey: sameByte, name: 'E2E twin' }, null, null),
    k('anon-me', 7, { type: 'ANON_REQ', destHash: X, srcPubKey: me.key }, 'exact', 'exact'),
    k('chan-me', 5, { type: 'CHAN', sender: me.name, text: me.name + ': hi', channel: 'public', decryptionStatus: 'decrypted' }, 'name', 'name'),
    k('chan-other', 5, { type: 'CHAN', sender: 'E2E someone', text: 'E2E someone: hi', channel: 'public', decryptionStatus: 'decrypted' }, null, null),
    k('grp-undecrypted', 5, { type: 'GRP_TXT', channelHashHex: H.toUpperCase(), decryptionStatus: 'decryption_failed' }, null, null),
    k('dm-mine', 2, { type: 'TXT_MSG', destHash: X, srcHash: H }, null, 'possible'),
    k('dm-to-me', 0, { type: 'REQ', destHash: H, srcHash: X }, null, 'possible'),
    k('dm-not', 2, { type: 'TXT_MSG', destHash: X, srcHash: X }, null, null),
    k('ack', 3, { type: 'ACK', extraHash: me.key.slice(0, 8) }, null, null),
  ];
}

// Adds the synthetic rows to every list answer of /api/packets (grouped or
// not), shaped like the real first row.
async function injectRows(ctx, list) {
  await ctx.route(/\/api\/packets\?/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('hash')) return route.continue();
    const resp = await route.fetch();
    const body = await resp.json();
    const tpl = (body.packets && body.packets[0]) || {};
    const now = new Date().toISOString();
    const rows = list.map((k, i) => {
      const r = Object.assign({}, tpl, {
        hash: k.hash, payload_type: k.ptype, route_type: 1, decoded_json: JSON.stringify(k.decoded),
        path_json: '[]', raw_hex: '1100', first_seen: now, latest: now, timestamp: now,
        count: 1, observation_count: 1,
      });
      delete r.observations; delete r._parsedPath; delete r.resolved_path;
      if ('id' in tpl) r.id = 912320000 + i;
      return r;
    });
    body.packets = rows.concat(body.packets || []);
    if (typeof body.total === 'number') body.total += rows.length;
    return route.fulfill({ response: resp, json: body });
  });
}

// Per tag: 'hidden', 'shown' or 'maybe' (a row with the marker).
const report = (page, list) => page.evaluate((ks) => {
  const out = {};
  for (const k of ks) {
    const tr = document.querySelector('#pktBody tr[data-hash="' + k.hash + '"]');
    out[k.tag] = !tr ? 'hidden' : (tr.querySelector('.mine-maybe') ? 'maybe' : 'shown');
  }
  return out;
}, list.map((k) => ({ tag: k.tag, hash: k.hash })));
const expectFor = (list, mode) => Object.fromEntries(list.map((k) => [k.tag,
  !k[mode] ? 'hidden' : (k[mode] === 'possible' ? 'maybe' : 'shown')]));
function sameReport(got, want, msg) {
  const bad = Object.keys(want).filter((k) => got[k] !== want[k]).map((k) => k + ': ' + got[k] + ' (want ' + want[k] + ')');
  assert(!bad.length, msg + ': ' + bad.join(', '));
}
async function waitReport(page, list, mode, msg) {
  const want = expectFor(list, mode);
  let got = null;
  for (let i = 0; i < 50; i++) {
    got = await report(page, list);
    if (Object.keys(want).every((k) => got[k] === want[k])) return got;
    await page.waitForTimeout(100);
  }
  sameReport(got, want, msg);
  return got;
}

const waitLoaded = (page) => page.waitForSelector('#pktLeft[data-loaded="true"]', { timeout: 20000 });
// The namesake lookup has answered (until then a name match is "possible").
const namesakesChecked = (page) => page.waitForFunction(() => {
  const m = window._packetsTestAPI && window._packetsTestAPI._getMine();
  return !!m && m.namesakesChecked;
}, null, { timeout: 10000 });
const hashParams = (page) => page.evaluate(() => {
  const p = new URLSearchParams(location.hash.split('?')[1] || '');
  return { mine: p.get('mine'), possible: p.get('possible'), filter: p.get('filter') };
});
const mutedColor = (page) => page.evaluate(() => {
  const probe = document.createElement('span');
  probe.style.color = 'var(--text-muted)';
  document.body.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  const m = document.querySelector('#pktBody .mine-maybe');
  return { want: c, got: m ? getComputedStyle(m).color : null, border: m ? getComputedStyle(m).borderTopStyle : null };
});

let browser;
async function newPage(opts, theme, myMesh, list) {
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript((a) => {
    try {
      if (sessionStorage.getItem('e2e-1232-m3-init')) return; // a reload keeps what the page saved
      sessionStorage.setItem('e2e-1232-m3-init', '1');
      localStorage.setItem('meshcore-theme', a.theme);
      localStorage.setItem('meshcore-my-nodes', JSON.stringify(a.myMesh));
      // A pinned window (test-packets-window-pinned.js): the synthetic rows
      // are injected anyway, the fixture's own rows then do not depend on
      // the time since the freshen.
      localStorage.setItem('meshcore-time-window', '180');
    } catch (_) {}
  }, { theme, myMesh });
  await injectRows(ctx, list);
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(e.message));
  // Requests that would be per packet: /api/packets/<hash> and /api/nodes/<key>.
  page.__perItem = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (/^\/api\/packets\/[0-9a-f]+/i.test(u.pathname) || /^\/api\/nodes\/[0-9a-f]{64}/i.test(u.pathname)) page.__perItem.push(u.pathname);
  });
  return page;
}

(async () => {
  const launch = { headless: true };
  if (process.env.CHROMIUM_PATH) launch.executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch(launch);
  console.log('\n=== #1232 M3 Packets "My packets" E2E against ' + BASE + ' ===');
  const me = await pickMe();
  const myMesh = [{ pubkey: me.key, name: me.name, addedAt: Date.now() }];
  const list = kinds(me);

  await test('desktop 1280x800 light: pick, exact/name only, possible with "maybe", deep link reload, AND, no per-packet request, clear', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh, list);
    await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
    await waitLoaded(page);
    await waitReport(page, list.map((k) => Object.assign({}, k, { all: 'exact' })), 'all', 'every synthetic row before a pick');
    assert(await page.isVisible('#fMine'), 'My packets field visible');
    assert(!(await page.isVisible('#fMinePossible')), 'the option waits for a node');

    // Pick from My Mesh with real clicks.
    await page.click('#fMine');
    const opt = await page.waitForSelector('#fMineDropdown .node-filter-option[data-key="' + me.key + '"]', { state: 'visible', timeout: 5000 });
    assert(await page.textContent('#fMineDropdown .mine-filter-group') === 'My Mesh', 'list headed My Mesh');
    await opt.click();
    let hp = await hashParams(page);
    assert(hp.mine === me.key && hp.possible === null, 'hash after pick ' + JSON.stringify(hp));
    assert(await page.inputValue('#fMine') === me.name, 'the field shows the name');
    await namesakesChecked(page);
    await waitReport(page, list, 'off', 'possible off');
    assert(await page.isVisible('#fMinePossible'), 'the option shows after a pick');
    assert(await page.isVisible('#fMineNote'), 'its note shows');

    // The option: my-byte DMs with "maybe", nothing else changes; the
    // re-filter makes no request.
    const before = page.__perItem.length;
    await page.click('#fMinePossible');
    await waitReport(page, list, 'on', 'possible on');
    hp = await hashParams(page);
    assert(hp.mine === me.key && hp.possible === '1', 'hash with possible ' + JSON.stringify(hp));
    const col = await mutedColor(page);
    assert(col.got === col.want && col.border === 'dashed', 'marker colour/border ' + JSON.stringify(col));
    assert(page.__perItem.length === before, 'per-packet requests: ' + page.__perItem.slice(before).join(', '));

    // The deep link: a cold reload restores the node, the option and rows.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLoaded(page);
    await namesakesChecked(page);
    assert(await page.inputValue('#fMine') === me.name, 'restored field');
    assert(await page.isChecked('#fMinePossible'), 'restored option');
    await waitReport(page, list, 'on', 'after reload');

    // ANDed with the filter expression.
    await page.fill('#packetFilterInput', 'type == ADVERT');
    await page.press('#packetFilterInput', 'Enter');
    const advertOnly = list.map((k) => Object.assign({}, k, { and: k.ptype === 4 ? k.on : null }));
    await waitReport(page, advertOnly, 'and', 'mine AND type == ADVERT');
    hp = await hashParams(page);
    assert(hp.mine === me.key && hp.possible === '1' && hp.filter, 'hash keeps both ' + JSON.stringify(hp));
    await page.fill('#packetFilterInput', '');
    await page.press('#packetFilterInput', 'Enter');
    await page.press('#packetFilterInput', 'Escape'); // closes its suggestions
    await waitReport(page, list, 'on', 'expression cleared');

    // × clears the filter and the hash.
    await page.click('#fMineClear');
    await waitReport(page, list.map((k) => Object.assign({}, k, { all: 'exact' })), 'all', 'after ×');
    hp = await hashParams(page);
    assert(hp.mine === null && hp.possible === null, 'hash cleared ' + JSON.stringify(hp));
    assert(!(await page.isVisible('#fMinePossible')), 'option hidden again');
    assert(page.__perItem.length === 0, 'per-packet requests: ' + page.__perItem.join(', '));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('Clear filters resets "My packets" and its option', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh, list);
    await page.goto(BASE + '/#/packets?mine=' + me.key + '&possible=1', { waitUntil: 'domcontentloaded' });
    await waitLoaded(page);
    await namesakesChecked(page);
    await waitReport(page, list, 'on', 'deep link cold start');
    await page.click('#clearFiltersBtn');
    await waitLoaded(page);
    await waitReport(page, list.map((k) => Object.assign({}, k, { all: 'exact' })), 'all', 'after Clear');
    const hp = await hashParams(page);
    assert(hp.mine === null && hp.possible === null, 'hash after Clear ' + JSON.stringify(hp));
    assert(await page.inputValue('#fMine') === '', 'field empty');
    assert(!(await page.isChecked('#fMinePossible')), 'option off');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('flat view: WebSocket rows are filtered too, the "maybe" one only with possible on', async () => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } }, 'light', myMesh, list);
    await page.goto(BASE + '/#/packets?mine=' + me.key + '&possible=1', { waitUntil: 'domcontentloaded' });
    await waitLoaded(page);
    await namesakesChecked(page);
    await page.click('#fGroup');
    await page.waitForSelector('#fGroup:not(.active)', { timeout: 5000 });
    await waitLoaded(page);
    await waitReport(page, list, 'on', 'flat view, REST rows');

    // Frames through the real WS listeners, as app.js hands them on.
    const run = Date.now().toString(16).slice(-6);
    const H = me.key.slice(0, 2);
    const X = H === '5c' ? '6d' : '5c';
    const ws = [
      { tag: 'ws-advert-me', ptype: 4, decoded: { type: 'ADVERT', pubKey: me.key, name: me.name }, on: 'exact', off: 'exact' },
      { tag: 'ws-dm-mine', ptype: 2, decoded: { type: 'TXT_MSG', destHash: X, srcHash: H }, on: 'possible', off: null },
      { tag: 'ws-dm-not', ptype: 2, decoded: { type: 'TXT_MSG', destHash: X, srcHash: X }, on: null, off: null },
    ].map((k, i) => Object.assign(k, { hash: 'e1232f' + run + String(i + 1).padStart(4, '0'), id: 912329000 + i }));
    await page.evaluate((frames) => {
      const now = new Date().toISOString();
      for (const f of frames) {
        const packet = { id: f.id, hash: f.hash, payload_type: f.ptype, route_type: 1, decoded_json: JSON.stringify(f.decoded),
          path_json: '[]', raw_hex: '1100', timestamp: now, first_seen: now, latest: now };
        wsListeners.forEach((fn) => fn({ type: 'packet', data: { packet } }));
      }
    }, ws);
    await waitReport(page, ws, 'on', 'flat WS rows, possible on');
    await page.click('#fMinePossible');
    await waitReport(page, ws, 'off', 'flat WS rows, possible off');
    await waitReport(page, list, 'off', 'flat REST rows, possible off');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('phone 375x560 dark, touch, cold start: Home → Packets → Filters → pick → toggle; note on screen, no sideways scroll', async () => {
    const page = await newPage({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, 'dark', myMesh, list);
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
    await tapSel('.bottom-nav [data-route="packets"]');
    await waitLoaded(page);
    page.__perItem = []; // Home's My Mesh card asks per node; count from Packets on
    // Phones mirror the Filters button into the navbar (#1461).
    await tapSel('.filter-toggle-btn-mirror');
    const inBox = await tapSel('#fMine');
    assert(inBox.height >= 34 && inBox.x >= 0 && inBox.x + inBox.width <= 375, 'field box ' + JSON.stringify(inBox));
    const optBox = await tapSel('#fMineDropdown .node-filter-option[data-key="' + me.key + '"]');
    assert(optBox.height >= 44, 'option tap target ' + optBox.height);
    let hp = await hashParams(page);
    assert(hp.mine === me.key, 'picked by tap ' + JSON.stringify(hp));
    await namesakesChecked(page);
    await waitReport(page, list, 'off', 'phone possible off');
    const lab = await tapSel('label:has(#fMinePossible)');
    assert(lab.height >= 44, 'option label tap target ' + lab.height);
    await waitReport(page, list, 'on', 'phone possible on');
    hp = await hashParams(page);
    assert(hp.possible === '1', 'hash possible ' + JSON.stringify(hp));
    const geo = await page.evaluate(() => {
      const n = document.getElementById('fMineNote').getBoundingClientRect();
      return { left: n.left, right: n.right, h: n.height, sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth, iw: innerWidth };
    });
    assert(geo.h > 0 && geo.left >= 0 && geo.right <= 375, 'note inside the screen ' + JSON.stringify(geo));
    assert(geo.sw <= 375 && geo.bw <= 375, 'no sideways scroll ' + JSON.stringify(geo));
    const col = await mutedColor(page);
    assert(col.got === col.want, 'marker colour ' + JSON.stringify(col));
    assert(page.__perItem.length === 0, 'per-packet requests: ' + page.__perItem.join(', '));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
