/**
 * Unit tests for #1036 M3: real traffic across DAGI area borders in
 * Analytics › Areas (DAGI) › "Links between areas"
 * (public/analytics-dagi-links.js), from pairs[].traffic and traffic of
 * GET /api/analytics/dagi-links (cmd/server/dagi_traffic.go), and the pair
 * filter in the hash (pairs=) through public/analytics-dagi-areas.js. The
 * real files run in a vm sandbox (tests/fake-dom.js); the answers are in
 * the server's shape with synthetic names.
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const FYN = { code: '218540', name: 'Fyn' };
const VSJ = { code: '218538', name: 'Vest- og Sydsjælland' };
const KBH = { code: '218528', name: 'Byen København' };
const PK1 = 'aa'.repeat(32), PK2 = 'bb'.repeat(32), PK3 = 'cc'.repeat(32);

function node(pk, name, area) { return { pubkey: pk, name: name, area: area }; }

function traffic(over) {
  return Object.assign({ packets: 0, aToB: 0, bToA: 0, repeaters: 0, busiest: null, busiestWithheld: false, busiestPackets: 0,
    busiestShare: 0, busiestSoleShare: 0, top: [] }, over || {});
}

// Three pairs: links and no traffic, links and traffic, traffic and no link.
function answer(over) {
  return Object.assign({
    layer: 'landsdel', builtAt: '2026-12-25T12:00:00Z', hours: 168,
    rules: { minHeard: 5, maxKm: 120, roles: ['repeater'] },
    totals: { links: 40, placed: 20, ambiguous: 0, withheld: 0, nonRepeater: 8, belowMinHeard: 4, unpositioned: 0, abroad: 0, doubtful: 0 },
    within: 18, crossing: 3,
    pairs: [
      { a: VSJ, b: FYN, links: 2, heard: 100, repeaters: 3, busiest: node(PK1, 'Nyborg R1', FYN), topShare: 0.62,
        top: [{ from: node(PK2, 'Korsør R1', VSJ), to: node(PK1, 'Nyborg R1', FYN), heard: 62, km: 37.4 }], traffic: traffic() },
      { a: KBH, b: FYN, links: 1, heard: 9, repeaters: 2, busiest: node(PK1, 'Nyborg R1', FYN), topShare: 1,
        top: [{ from: node(PK3, 'Kbh R3', KBH), to: node(PK1, 'Nyborg R1', FYN), heard: 9, km: 110 }],
        traffic: traffic({ packets: 40, aToB: 10, bToA: 32, repeaters: 3, busiest: node(PK3, 'Kbh R3', KBH), busiestPackets: 30, busiestShare: 0.75, busiestSoleShare: 0.5 }) },
      { a: KBH, b: VSJ, links: 0, heard: 0, repeaters: 0, busiest: null, topShare: 0, top: [],
        traffic: traffic({ packets: 4, aToB: 0, bToA: 4, repeaters: 2, busiest: null, busiestWithheld: true, busiestPackets: 4, busiestShare: 1, busiestSoleShare: 1,
          top: [{ node: null, hidden: true, packets: 4, soleShare: 1 }] }) },
    ],
    isolated: [], doubtful: [], doubtfulCrossing: 0,
    traffic: { builtAt: '2026-12-25T12:00:00Z', hours: 168, packets: 500, hopPairs: 1000, placed: 856, oneByte: 110, withheld: 5,
      unresolved: 15, unplaced: 10, tooFar: 4, placedShare: 0.856, crossingPackets: 44, pairsLinksOnly: 1, pairsTrafficOnly: 1 },
  }, over || {});
}

function all(el, pred, out) {
  out = out || [];
  (el.children || []).forEach((c) => { if (pred(c)) out.push(c); all(c, pred, out); });
  return out;
}
const byClass = (el, cls) => all(el, (c) => String(c.className || '').split(/\s+/).indexOf(cls) >= 0);
const ok = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

const L = loadPublic('analytics-dagi-links.js').AnalyticsDagiLinks;
const T = L._test;
const URLState = require('./public/url-state.js');

test('a pair\'s packets: a count, "no packets seen", or nothing before the first count', () => {
  const a = answer();
  assert.strictEqual(T.packetsSummary(a.pairs[1]), '40 packets');
  assert.strictEqual(T.packetsSummary(Object.assign({}, a.pairs[1], { traffic: traffic({ packets: 1 }) })), '1 packet');
  assert.strictEqual(T.packetsSummary(a.pairs[0]), 'no packets seen');
  assert.strictEqual(T.packetsSummary({ links: 1, traffic: null }), '');
  // A pair with no counted link says so in place of links and heard.
  assert.strictEqual(T.pairSummary(a.pairs[2]), 'no counted link');
  assert.strictEqual(T.pairSummary(a.pairs[1]), '1 link · heard 9 times');
});

test('pairs sort into links only, traffic only and both; the filter keeps one kind', () => {
  const p = answer().pairs;
  assert.deepStrictEqual(p.map(T.pairKind), ['links-only', '', 'traffic-only']);
  assert.strictEqual(T.filterPairs(p, 'links-only').length, 1);
  assert.strictEqual(T.filterPairs(p, 'traffic-only')[0].a.code, KBH.code);
  assert.strictEqual(T.filterPairs(p, '').length, 3);
  assert.strictEqual(T.filterPairs(p, 'nonsense').length, 3);
  assert.strictEqual(T.pairKind({ links: 2, traffic: null }), '', 'before the first count no pair is links only');
});

test('pairs= is read from the hash; anything else is all pairs', () => {
  assert.strictEqual(T.parseFilter('#/analytics?tab=dagi-areas&view=links&pairs=traffic-only'), 'traffic-only');
  assert.strictEqual(T.parseFilter('#/analytics?tab=dagi-areas&pairs=links-only'), 'links-only');
  assert.strictEqual(T.parseFilter('#/analytics?tab=dagi-areas&pairs=x'), '');
  assert.strictEqual(T.parseFilter(''), '');
});

test('an opened row says how many went each way; none seen is never "none crossed"', () => {
  const p = answer().pairs;
  const both = Array.from(T.trafficLines(p[1], 'the last 7 days'));
  assert.deepStrictEqual(both, ['40 packets crossed in the last 7 days: Byen København → Fyn 10, Fyn → Byen København 32.']);
  const none = T.trafficLines(p[0], 'the last 7 days').join(' ');
  assert(/No packet was seen going between these areas on a hop we could place/.test(none), none);
  assert(/The links exist/.test(none) && !/no traffic crossed/i.test(none));
  const only = T.trafficLines(p[2], 'the last 7 days').join(' ');
  assert(/^4 packets crossed/.test(only) && /No link between them is counted/.test(only), only);
  assert.strictEqual(T.trafficLines({ links: 1, traffic: null }, 'x').length, 0);
});

test('a share that rounds to 0 or 100 % says under 1 % or over 99 %', () => {
  assert.strictEqual(T.pct(0.003), 'under 1 %');
  assert.strictEqual(T.pct(0), '0 %');
  assert.strictEqual(T.pct(0.996), 'over 99 %');
  assert.strictEqual(T.pct(1), '100 %');
  assert.strictEqual(T.pct(0.62), '62 %');
  assert(/^8 of the 2,498 hops on flood paths could be placed \(under 1 %\)/.test(T.placedText({ hopPairs: 2498, placed: 8, placedShare: 0.003 }, 120)));
});

test('the regioner line names linked pairs only, never a traffic-only pair as "0 links"', () => {
  const r = { pairs: answer().pairs };
  assert.strictEqual(T.regionLine(r), 'Between regioner: Vest- og Sydsjælland ↔ Fyn (2 links), Byen København ↔ Fyn (1 link).');
  assert.strictEqual(T.regionLine({ pairs: answer().pairs.slice(2) }), 'Between regioner: no counted link.');
});

test('the panel line counts the crossings and what share of the hops was placed, never guessed', () => {
  const t = answer().traffic;
  const s = T.trafficIntro(t, 'landsdel', 'the last 7 days', 120);
  assert(/^44 packets crossed a landsdel border in the last 7 days\. 856 of the 1,000 hops on flood paths could be placed \(86 %\): /.test(s), s);
  assert(/with a position in Denmark, at most 120 km apart\./.test(s), s);
  // #1036 review F1: a hop longer than the link rules allow is not placed, and the line says how many.
  assert(/4 between repeaters more than 120 km apart, which no link counts either/.test(s), s);
  assert(!/more than 120 km/.test(T.trafficIntro(Object.assign({}, t, { tooFar: 0 }), 'landsdel', 'x', 120)), 'a bucket of 0 is not listed');
  assert(/110 with a 1-byte hash, which we never place/.test(s), s);
  assert(/15 with a hash that fits no repeater or several/.test(s) && /10 with a repeater without a position/.test(s) && /5 with a hidden repeater/.test(s), s);
  assert.strictEqual(T.trafficIntro(null, 'landsdel', 'x'), T.NOT_COUNTED_YET);
  assert(/No flood packet with two or more hops/.test(T.placedText({ hopPairs: 0 })));
  assert(/each counted once however many observers heard it/.test(T.PACKETS_HELP));
});

function panel(hash, body) {
  const doc = makeDoc();
  const w = { hash: hash, calls: [] };
  w.p = L.panel({ doc: doc, fetch: (u) => { w.calls.push(u); return ok(/layer=region/.test(u) ? answer({ layer: 'region', pairs: [] }) : body || answer()); },
    getHash: () => w.hash, setHash: (h) => { w.hash = h; }, urlState: URLState });
  return w;
}

const rowNames = (el) => byClass(el, 'analytics-dagi-links-name').map((n) => n.textContent);

test('the panel lists every pair with its packets beside the links, the busiest named or withheld', async () => {
  const w = panel('#/analytics?tab=dagi-areas&view=links');
  await w.p.load();
  assert.deepStrictEqual(rowNames(w.p.el), ['Vest- og Sydsjælland ↔ Fyn', 'Byen København ↔ Fyn', 'Byen København ↔ Vest- og Sydsjælland']);
  assert.deepStrictEqual(byClass(w.p.el, 'analytics-dagi-links-packets').map((n) => n.textContent), ['no packets seen', '40 packets', '4 packets']);
  // The links summary stays apart from the packets (the M1 text is unchanged).
  assert.strictEqual(byClass(w.p.el, 'analytics-dagi-links-meta')[0].textContent, '2 links · heard 100 times · busiest: Nyborg R1 (62 %)');
  const busiest = byClass(w.p.el, 'analytics-dagi-links-busiest');
  assert.strictEqual(busiest.length, 2);
  // #1036 review F5: the repeater count says that both sides of a crossing count.
  assert.strictEqual(busiest[0].textContent, 'Most packets carried by Kbh R3: 75 % of them; it was the only way across for 50 %. 3 repeaters carried packets across, counting the repeaters on both sides of the border.');
  assert.strictEqual(byClass(busiest[0], 'analytics-dagi-links-node')[0].href, '#/nodes/' + PK3);
  assert(/^Most packets carried by a hidden repeater: 100 % of them/.test(busiest[1].textContent), busiest[1].textContent);
  assert.strictEqual(byClass(busiest[1], 'analytics-dagi-links-node').length, 0, 'a hidden repeater is linked');
  assert(/44 packets crossed a landsdel border/.test(w.p.el.textContent));
  assert(/Not the amount of traffic carried\. Packets: flood packets/.test(w.p.el.textContent));
  // The filter's buttons count each kind; all is pressed.
  const btns = byClass(w.p.el, 'analytics-dagi-view');
  // #1036 review F3: short labels, so the three fit one line on a phone.
  assert.deepStrictEqual(btns.map((b) => b.textContent), ['All (3)', 'Links only (1)', 'Traffic only (1)']);
  assert.strictEqual(byClass(w.p.el, 'analytics-dagi-links-filter')[0].getAttribute('aria-label'), 'Show pairs');
  assert.deepStrictEqual(btns.map((b) => b.getAttribute('aria-pressed')), ['true', 'false', 'false']);
});

test('a filter tap redraws from the same answer and writes pairs= to the hash; all writes none', async () => {
  const w = panel('#/analytics?tab=dagi-areas&view=links');
  await w.p.load();
  const n = w.calls.length;
  const btn = (k) => byClass(w.p.el, 'analytics-dagi-view').find((b) => b.getAttribute('data-pairs') === k);
  btn('traffic-only').click();
  assert.deepStrictEqual(rowNames(w.p.el), ['Byen København ↔ Vest- og Sydsjælland']);
  assert.strictEqual(w.hash, '#/analytics?tab=dagi-areas&view=links&pairs=traffic-only');
  assert.strictEqual(btn('traffic-only').getAttribute('aria-pressed'), 'true');
  btn('links-only').click();
  assert.deepStrictEqual(rowNames(w.p.el), ['Vest- og Sydsjælland ↔ Fyn']);
  btn('all').click();
  assert.strictEqual(rowNames(w.p.el).length, 3);
  assert.strictEqual(w.hash, '#/analytics?tab=dagi-areas&view=links');
  assert.strictEqual(w.calls.length, n, 'a filter tap fetched');
});

test('a pairs= deep link draws the filtered list; an empty kind says so', async () => {
  const w = panel('#/analytics?tab=dagi-areas&view=links&pairs=traffic-only');
  await w.p.load();
  assert.deepStrictEqual(rowNames(w.p.el), ['Byen København ↔ Vest- og Sydsjælland']);
  const a = answer();
  a.pairs = a.pairs.slice(1, 2);
  const e = panel('#/analytics?tab=dagi-areas&view=links&pairs=links-only', a);
  await e.p.load();
  assert.strictEqual(rowNames(e.p.el).length, 0);
  assert(/Every pair with counted links also had traffic\./.test(e.p.el.textContent));
});

test('a bad pairs= value is dropped from the address; a good one stays (review F6)', async () => {
  for (const bad of ['xyz', 'TRAFFIC-ONLY', '']) {
    const w = panel('#/analytics?tab=dagi-areas&view=links&pairs=' + bad);
    await w.p.load();
    assert.strictEqual(w.hash, '#/analytics?tab=dagi-areas&view=links', 'pairs=' + bad + ' stayed');
    assert.strictEqual(rowNames(w.p.el).length, 3, 'pairs=' + bad + ' is all pairs');
    assert.strictEqual(byClass(w.p.el, 'analytics-dagi-view').find((b) => b.getAttribute('data-pairs') === 'all').getAttribute('aria-pressed'), 'true');
  }
  const g = panel('#/analytics?tab=dagi-areas&view=links&pairs=links-only');
  await g.p.load();
  assert.strictEqual(g.hash, '#/analytics?tab=dagi-areas&view=links&pairs=links-only');
  const none = panel('#/analytics?tab=dagi-areas&view=links');
  await none.p.load();
  assert.strictEqual(none.hash, '#/analytics?tab=dagi-areas&view=links');
  // Before the first count there is no filter, but a bad value still goes.
  const a = answer({ traffic: null });
  a.pairs = a.pairs.slice(0, 2).map((p) => Object.assign({}, p, { traffic: null }));
  const early = panel('#/analytics?tab=dagi-areas&view=links&pairs=nope', a);
  await early.p.load();
  assert.strictEqual(early.hash, '#/analytics?tab=dagi-areas&view=links');
});

test('before the first count: no filter, no packets, and the page says traffic is not counted yet', async () => {
  const a = answer({ traffic: null });
  a.pairs = a.pairs.slice(0, 2).map((p) => Object.assign({}, p, { traffic: null }));
  const w = panel('#/analytics?tab=dagi-areas&view=links&pairs=traffic-only', a);
  await w.p.load();
  assert.strictEqual(byClass(w.p.el, 'analytics-dagi-links-filter').length, 0);
  assert.strictEqual(byClass(w.p.el, 'analytics-dagi-links-packets').length, 0);
  assert.strictEqual(rowNames(w.p.el).length, 2, 'pairs= filtered without traffic');
  assert(w.p.el.textContent.indexOf(T.NOT_COUNTED_YET) >= 0);
  assert(!/Packets: flood packets/.test(w.p.el.textContent));
});

test('the area card shows each pair\'s packets and the traffic-only neighbours', async () => {
  const a = answer({ area: FYN });
  const c = L.areaCard({ doc: makeDoc(), fetch: (u) => ok(/\/cuts\?/.test(u) ? { areas: [], rules: {}, totals: {} } : a), layer: 'landsdel', code: FYN.code, name: 'Fyn' });
  await c.load();
  assert.deepStrictEqual(byClass(c.el, 'analytics-dagi-links-packets').map((n) => n.textContent), ['no packets seen', '40 packets', '4 packets']);
  assert(/Packets: flood packets/.test(c.el.textContent));
  assert.strictEqual(byClass(c.el, 'analytics-dagi-links-filter').length, 0, 'the card has no filter');
});

test('every text from the network is set as text: a name with markup stays text', async () => {
  const a = answer();
  a.pairs[1].traffic.busiest = node(PK3, '<img src=x onerror=alert(1)>', KBH);
  const w = panel('#/analytics?tab=dagi-areas&view=links', a);
  await w.p.load();
  const b = byClass(w.p.el, 'analytics-dagi-links-busiest')[0];
  assert(b.textContent.indexOf('<img src=x onerror=alert(1)>') >= 0);
  assert.strictEqual(all(b, (n) => n.tagName === 'IMG').length, 0);
});

// --- through the tab (analytics-dagi-areas.js) ----------------------------

test('the tab hands the panel the hash: pairs= in a view=links link filters the list', async () => {
  const doc = makeDoc();
  const w = { hash: '#/analytics?tab=dagi-areas&view=links&pairs=links-only' };
  const dagi = { enabled: () => Promise.resolve(true), ready: () => Promise.resolve(), selectedEntry: () => null, queryString: () => '',
    creditElement: () => doc.createElement('div'), select: () => true };
  const fetch = (url) => ok(/layer=region/.test(url) ? answer({ layer: 'region', pairs: [] }) : answer());
  const mod = loadPublic('analytics-dagi-areas.js', { document: doc, URLState, AnalyticsDagiLinks: L }).AnalyticsDagiAreas;
  const box = doc.createElement('div');
  await mod.render(box, { doc, dagi, fetch, links: L, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; } });
  await flush();
  assert.deepStrictEqual(rowNames(box), ['Vest- og Sydsjælland ↔ Fyn']);
  byClass(box, 'analytics-dagi-view').find((b) => b.getAttribute('data-pairs') === 'traffic-only').click();
  assert.strictEqual(w.hash, '#/analytics?tab=dagi-areas&view=links&pairs=traffic-only');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    await flush();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
