/**
 * #1037 M1 and M3 — unit tests for resilience per kommune, on the real
 * files in vm sandboxes:
 *
 *   1. public/analytics-dagi-power.js: "Power source known for N of M" is
 *      always there; no percentage unless the server says enough; nothing
 *      calls an area weak because data is missing; names are text;
 *   2. the block on a picked area's overview (analytics-dagi-areas.js), from
 *      the overview answer alone (no request of its own), absent with
 *      station details off;
 *   3. the power class of each repeater an area depends on
 *      (analytics-dagi-links.js), with the "known for N of M listed" line;
 *   4. the owner's hint on the account page (account-links.js), only on a
 *      link that carries powerHint.
 *
 * Usage: node test-issue-1037-dagi-power.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { makeDoc, flush } = require('./tests/fake-dom');
const { fakeDom } = require('./tests/account-rows-fake-dom');
const URLState = require('./public/url-state.js');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function load(files, extra) {
  const ctx = Object.assign({ console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise, RegExp,
    isFinite, isNaN, parseInt, encodeURIComponent, decodeURIComponent, URLSearchParams, AbortController }, extra || {});
  ctx.window = ctx;
  vm.createContext(ctx);
  files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f }));
  return ctx;
}

const W = load(['analytics-stations.js', 'analytics-dagi-power.js', 'analytics-dagi-links.js']);
const P = W.AnalyticsDagiPower;
const WEAK = /weak|poor|bad|vulnerab|fragile|at risk|fail|will be cut/i;

function power(over) {
  return Object.assign({ repeaters: 14, withPower: 2, classes: { independent: 1, ridesThrough: 0, batteryOnly: 0, daylightOnly: 0, goesDown: 1, unknown: 1 },
    stations: [{ pubkey: 'aa'.repeat(32), name: 'Nakskov R1', role: 'repeater', class: 'independent' },
      { pubkey: 'bb'.repeat(32), name: 'Maribo R2', role: 'repeater', class: 'goes-down' }],
    truncated: false, enough: false }, over || {});
}

// ── 1. the words ──────────────────────────────────────────────────────────
test('"Power source known for N of M" is always the first line, 0 included', () => {
  assert.strictEqual(P.knownText(power()), 'Power source known for 2 of 14 repeaters.');
  assert.strictEqual(P.knownText(power({ withPower: 0, repeaters: 12 })), 'Power source known for 0 of 12 repeaters.');
  assert.strictEqual(P.knownText(power({ withPower: 1, repeaters: 1 })), 'Power source known for 1 of 1 repeater.');
});

test('no percentage unless the server says enough; the classes use the Power cut tab\'s words', () => {
  const rows = P.classRows(power());
  assert.deepStrictEqual(Array.from(rows, (r) => r.text), ['Independent (solar and battery): 1', 'Goes down (mains only): 1']);
  rows.forEach((r) => assert(!/%/.test(r.text), r.text));
  const enough = P.classRows(power({ repeaters: 10, withPower: 5, enough: true, classes: { independent: 3, goesDown: 2 } }));
  assert.deepStrictEqual(Array.from(enough, (r) => r.text), ['Independent (solar and battery): 3 (30 % of the repeaters)', 'Goes down (mains only): 2 (20 % of the repeaters)']);
  // unknown (details without a power source) is no class line.
  assert(!P.classRows(power()).some((r) => r.key === 'unknown'));
});

test('the block: known line, classes, named stations, the solar caveat; never "weak"', () => {
  const doc = makeDoc();
  const el = P.powerBlock(doc, power());
  const t = el.textContent;
  assert.strictEqual(el.getAttribute('data-testid'), 'dagi-power');
  assert(t.indexOf('Power source known for 2 of 14 repeaters.') >= 0, t);
  assert(t.indexOf(P.FOOTNOTE) >= 0 && t.indexOf(P.FEW) >= 0, t);
  assert(!/%/.test(t) && !WEAK.test(t), t);
  const links = el.find('analytics-dagi-power-name');
  assert.deepStrictEqual(links.map((a) => a.textContent), ['Nakskov R1', 'Maribo R2']);
  assert.strictEqual(links[0].href, '#/nodes/' + 'aa'.repeat(32));
});

test('no data: "0 of 12" and how an owner adds it; no share, no class, no caveat about shares', () => {
  const el = P.powerBlock(makeDoc(), power({ repeaters: 12, withPower: 0, classes: {}, stations: [] }));
  const t = el.textContent;
  assert(t.indexOf('Power source known for 0 of 12 repeaters.') >= 0 && t.indexOf(P.HOW) >= 0, t);
  assert(!/%/.test(t) && !WEAK.test(t) && t.indexOf(P.FEW) < 0, t);
  assert.strictEqual(el.find('analytics-dagi-power-classes').length, 0);
});

test('enough: the shares show and the "too few" line goes', () => {
  const t = P.powerBlock(makeDoc(), power({ repeaters: 8, withPower: 5, enough: true, classes: { independent: 5 } })).textContent;
  assert(/Independent \(solar and battery\): 5 \(63 % of the repeaters\)/.test(t), t);
  assert(t.indexOf(P.FEW) < 0, t);
});

test('names from the network are text, keys are encoded; a capped list says so', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const el = P.powerBlock(makeDoc(), power({ stations: [{ pubkey: 'a"b', name: evil, class: 'independent' }], truncated: true }));
  const a = el.find('analytics-dagi-power-name')[0];
  assert.strictEqual(a.textContent, evil);
  assert.strictEqual(a.href, '#/nodes/a%22b');
  assert(/Showing the first 1, best power class first\./.test(el.textContent));
});

test('no power on the answer (station details off): no block', () => {
  assert.strictEqual(P.powerBlock(makeDoc(), undefined), null);
  assert.strictEqual(P.powerBlock(makeDoc(), null), null);
});

// ── 2. the overview ───────────────────────────────────────────────────────
function overview(over) {
  return Object.assign({
    layer: 'kommune', param: 'kommune', generatedAt: '2026-12-24T10:00:00Z', windowFrom: '2026-12-23T10:00:00Z', windowTo: '2026-12-24T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit',
    row: { code: '0360', name: 'Lolland', areaKm2: 885, nodes: 30, repeaters: 14, activeRepeaters: 12, rooms: 1, companions: 15, sensors: 0, otherRoles: 0,
      active: 20, degraded: 5, silent: 5, new7d: 1, observers: 2, heard: 3, relayed: 1, avgHopsHeard: 1, avgHopsRelayed: 2, repeatersPer100Km2: 1.4 },
    heardPerHour: Array(24).fill(0), relayedPerHour: Array(24).fill(0), busiestRepeaters: [], totals: { nodes: 2000, unpositioned: 0, outsideDenmark: 0 },
  }, over || {});
}

async function area(ov) {
  const doc = makeDoc();
  const calls = [];
  const ctx = load(['analytics-stations.js', 'analytics-dagi-power.js', 'analytics-dagi-links.js', 'analytics-dagi-areas.js'], { document: doc, URLState });
  const entry = { layer: 'kommune', param: 'kommune', code: '0360', name: 'Lolland', label: 'Lolland', title: 'Kommune' };
  const dagi = { enabled: () => Promise.resolve(true), ready: () => Promise.resolve(), selectedEntry: () => entry, queryString: () => '&kommune=0360',
    creditElement: () => null, compareNames: (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) };
  const ok = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const fetch = (url) => {
    calls.push(url);
    if (/\/dagi-areas\?/.test(url)) return ok({ layer: 'kommune', param: 'kommune', rows: [], totals: {} });
    if (/\/dagi-area\?/.test(url)) return ok(ov);
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
  };
  const box = doc.createElement('div');
  let hash = '#/analytics?tab=dagi-areas&kommune=0360';
  await ctx.AnalyticsDagiAreas.render(box, { doc, dagi, fetch, urlState: URLState, getHash: () => hash, setHash: (h) => { hash = h; }, reveal() {} });
  for (let i = 0; i < 8; i++) await flush();
  return { box, calls };
}

test('the overview shows the block from its own answer, with no request of its own', async () => {
  const w = await area(overview({ power: power() }));
  const block = w.box.find('analytics-dagi-power');
  assert.strictEqual(block.length, 1);
  assert(block[0].textContent.indexOf('Power source known for 2 of 14 repeaters.') >= 0);
  // Inside the overview card, after the busiest panel.
  const card = w.box.find('analytics-dagi-card')[0];
  assert(card.find('analytics-dagi-power').length === 1, 'not in the overview card');
  assert(!w.calls.some((u) => /power|stations/.test(u)), 'a request for power: ' + w.calls.join(', '));
});

test('the overview has no block when the answer has no power (details off)', async () => {
  const w = await area(overview());
  assert.strictEqual(w.box.find('analytics-dagi-power').length, 0);
});

// ── 3. what the area depends on ─────────────────────────────────────────────
const GULD = { code: '0376', name: 'Guldborgsund' };
function cutsAnswer(cuts) {
  return { layer: 'kommune', area: GULD, builtAt: '2026-12-24T12:00:00Z', hours: 168, rules: { minHeard: 5, maxKm: 120, minCutOff: 3 },
    totals: { links: 10, placed: 8, withheld: 0 }, repeaters: 20, mainRepeaters: 20,
    areas: [{ area: GULD, repeaters: 12, separate: 0, cuts: cuts, cutsTotal: cuts.length }], networks: [] };
}
function cut(pk, name, pw) {
  const c = { repeater: { pubkey: pk, name: name, area: GULD }, cutOff: 8, cutOffHere: 8, areas: [{ area: GULD, count: 8 }] };
  if (pw !== undefined) c.power = pw;
  return c;
}
async function depends(cuts) {
  const fetch = (url) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(/\/cuts\?/.test(url) ? cutsAnswer(cuts) : { layer: 'kommune', area: GULD, pairs: [], isolated: [], doubtful: [] }) });
  const c = W.AnalyticsDagiLinks.areaCard({ doc: makeDoc(), fetch: fetch, layer: 'kommune', code: '0376', name: 'Guldborgsund' });
  await c.load();
  return c.el.find('analytics-dagi-cuts')[0];
}

test('a listed room keeps its power class and is counted as a relay in this list only', async () => {
  const room = cut('aa'.repeat(32), 'Bridge', 'rides-through');
  room.repeater.room = true;
  const sec = await depends([room, cut('bb'.repeat(32), 'R01', 'unknown')]);
  assert(sec.textContent.includes('Bridge (room server)'));
  assert(sec.textContent.includes('Power source known for 1 of 2 relays listed.'));
});

test('each listed repeater gets its power class, and the list "known for N of M listed"', async () => {
  const sec = await depends([cut('aa'.repeat(32), 'Stubbekøbing S', 'unknown'), cut('bb'.repeat(32), 'Vordingborg R01', 'rides-through')]);
  const lines = sec.find('analytics-dagi-cuts-power').map((p) => p.textContent);
  assert.deepStrictEqual(lines, ['Power source not known.', 'Power: Rides through (mains and battery).']);
  const sum = sec.find('analytics-dagi-cuts-power-summary');
  assert.strictEqual(sum.length, 1);
  assert.strictEqual(sum[0].textContent, 'Power source known for 1 of the 2 repeaters listed.');
  assert(!WEAK.test(sec.textContent.replace(/look critical/, '')), sec.textContent);
});

test('no power on the cuts (station details off): no power lines', async () => {
  const sec = await depends([cut('aa'.repeat(32), 'Stubbekøbing S')]);
  assert.strictEqual(sec.find('analytics-dagi-cuts-power').length, 0);
  assert.strictEqual(sec.find('analytics-dagi-cuts-power-summary').length, 0);
});

// ── 4. the owner's hint ───────────────────────────────────────────────────
function accountPage(links) {
  const document = fakeDom();
  const ctx = load(['account.js', 'analytics-dagi-links.js', 'analytics-dagi-power.js', 'account-links.js'],
    { document, location: { hash: '#/account' }, navigator: {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const acc = { identityPrefix: 'a1b2c3d4', myNodes: [], limits: { maxNodesPerCode: 20, objectionDays: 30 }, links: links, notices: [], unreadNotices: 0 };
  ctx.AccountLinks.render(host, { view: {}, account: acc, adminConsole: null, myNodeKeys: [], flash: null,
    call: () => Promise.resolve({}), waitApplied() {}, refresh() {}, poll() {}, stopPoll() {} });
  return { host, card: (pk) => host.querySelectorAll('[data-testid="account-owner-card"]').find((c) => c.getAttribute('data-pubkey') === pk) };
}

test('the owner sees the hint on their own row, closed, outside the button', () => {
  const K = 'cd'.repeat(32), J = 'ef'.repeat(32);
  const base = { role: 'repeater', tier: 'verified', method: 'manual', linkedAt: Date.UTC(2026, 11, 1), showPublic: false, showPublicConsent: 0, coOwners: [] };
  const p = accountPage([Object.assign({ pubkey: K, name: 'Stubbekøbing S', linkId: '1', powerHint: { cutOff: 8, hours: 168 } }, base),
    Object.assign({ pubkey: J, name: 'Other', linkId: '2' }, base)]);
  const hint = p.card(K).querySelector('[data-testid="account-power-hint"]');
  assert(hint, 'no hint');
  assert.strictEqual(hint.textContent, 'In the last 7 days, every counted link from 8 other repeaters to the rest of the network went through this one. ' +
    'Add its power source under Edit station data, so the area page can show it.');
  assert(!p.card(K).querySelector('[data-testid="account-owner-toggle"]').querySelector('[data-testid="account-power-hint"]'), 'inside the button');
  assert.strictEqual(p.card(J).querySelector('[data-testid="account-power-hint"]'), null);
});

test('the hint text: one repeater, and an unlimited window', () => {
  assert(/^In the packets this server holds, every counted link from 1 other repeater /.test(P.ownerHintText({ cutOff: 1, hours: 0 })));
  assert.strictEqual(P.ownerHintText(null), '');
});

test('the CSS of the new pieces uses theme variables only', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8') + fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const rules = css.split('\n').filter((l) => /analytics-dagi-power|analytics-dagi-cuts-power|acct-owner-hint/.test(l));
  assert(rules.length >= 5, 'rules missing');
  rules.forEach((l) => assert(!/#[0-9a-fA-F]{3,8}\b|rgb\(/.test(l), 'hardcoded colour: ' + l));
});

(async () => {
  console.log('\n=== #1037 resilience per kommune (analytics-dagi-power.js) ===\n');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    await flush();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
