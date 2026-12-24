/**
 * Unit tests for #1036 M1: Analytics › Areas (DAGI) › "Links between areas"
 * (public/analytics-dagi-links.js), from GET /api/analytics/dagi-links
 * (cmd/server/dagi_links.go), and its view switch in
 * public/analytics-dagi-areas.js (view=links in the hash). The real files
 * run in a vm sandbox (tests/fake-dom.js); the answers are in the server's
 * shape with synthetic names.
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const FYN = { code: '218540', name: 'Fyn' };
const VSJ = { code: '218538', name: 'Vest- og Sydsjælland' };
const BORNHOLM = { code: '218534', name: 'Bornholm' };
const NJ = { code: '218548', name: 'Nordjylland' };
const PK1 = 'aa'.repeat(32), PK2 = 'bb'.repeat(32), PK3 = 'cc'.repeat(32);

function node(pk, name, area) { return { pubkey: pk, name: name, area: area }; }

function answer(over) {
  return Object.assign({
    layer: 'landsdel', builtAt: '2026-12-24T12:00:00Z', hours: 168,
    rules: { minHeard: 5, maxKm: 120, roles: ['repeater'] },
    totals: { links: 40, placed: 20, ambiguous: 3, withheld: 1, nonRepeater: 8, belowMinHeard: 4, unpositioned: 2, abroad: 1, doubtful: 1 },
    within: 18, crossing: 2,
    pairs: [{ a: VSJ, b: FYN, links: 2, heard: 100, repeaters: 3, busiest: node(PK1, 'Nyborg R1', FYN), topShare: 0.62,
      top: [{ from: node(PK2, 'Korsør R1', VSJ), to: node(PK1, 'Nyborg R1', FYN), heard: 62, km: 37.4 },
        { from: node(PK3, 'Slagelse R2', VSJ), to: node(PK1, 'Nyborg R1', FYN), heard: 38, km: 41 }] }],
    isolated: [{ area: BORNHOLM, repeaters: 29 }],
    doubtful: [{ from: node(PK2, 'Korsør R1', VSJ), to: node('dd'.repeat(32), 'Skagen R9', NJ), heard: 77, km: 247.3 }],
    doubtfulCrossing: 1,
  }, over || {});
}

function fakeFetch(map, log) {
  return function (url, opts) {
    log.push(url);
    const u = new URL(url, 'http://x');
    const key = u.searchParams.get('layer') + (u.searchParams.get('area') ? ':' + u.searchParams.get('area') : '');
    const body = map[key];
    if (!body) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  };
}

function textOf(el) { return el.textContent; }
function all(el, pred, out) {
  out = out || [];
  (el.children || []).forEach((c) => { if (pred(c)) out.push(c); all(c, pred, out); });
  return out;
}
const byClass = (el, cls) => all(el, (c) => String(c.className || '').split(/\s+/).indexOf(cls) >= 0);

const W = loadPublic('analytics-dagi-links.js');
const L = W.AnalyticsDagiLinks;
const T = L._test;

test('the window reads as days or hours', () => {
  assert.strictEqual(T.windowText(168), 'the last 7 days');
  assert.strictEqual(T.windowText(24), 'the last 1 day');
  assert.strictEqual(T.windowText(36), 'the last 36 h');
  assert.strictEqual(T.windowText(0), 'the packets this server holds');
});

test('a pair row says links, heard and the busiest share, never "only"', () => {
  const s = T.pairSummary(answer().pairs[0]);
  assert.strictEqual(s, '2 links · heard 100 times · busiest: Nyborg R1 (62 %)');
  assert(!/only/i.test(s));
  assert.strictEqual(T.pairSummary({ links: 1, heard: 7, busiest: null, topShare: 0 }), '1 link · heard 7 times');
  assert.strictEqual(T.pairSummary({ links: 1, heard: 7, busiest: { name: 'X' }, topShare: 1 }), '1 link · heard 7 times');
});

test('heard is explained as not traffic', () => {
  assert(/Not the amount of traffic/.test(T.HEARD_HELP));
  assert(/hear each other/.test(T.HEARD_HELP));
});

test('links not placed are counted, never hidden', () => {
  assert.strictEqual(T.notPlacedText(answer().totals), '6 links could not be placed: 2 have a repeater without a position, 3 a shared hop prefix, 1 an end outside Denmark or at sea.');
  assert.strictEqual(T.notPlacedText({ unpositioned: 0, ambiguous: 0, abroad: 0 }), '');
});

test('an island says no radio link and that observers may still carry it', () => {
  const t = T.isolatedText(answer().isolated[0], 'the last 7 days');
  assert.strictEqual(t, 'Bornholm: no radio link to other areas seen in the last 7 days (29 repeaters). Packets from here can still reach this site through internet-connected observers.');
});

test('the region line is one line', () => {
  const r = answer({ layer: 'region', pairs: [{ a: { code: '1083', name: 'Syddanmark' }, b: { code: '1085', name: 'Sjælland' }, links: 22, heard: 2390 },
    { a: { code: '1081', name: 'Nordjylland' }, b: { code: '1082', name: 'Midtjylland' }, links: 81, heard: 9000 }] });
  assert.strictEqual(T.regionLine(r), 'Between regioner: Syddanmark ↔ Sjælland (22 links), Nordjylland ↔ Midtjylland (81 links).');
  assert.strictEqual(T.regionLine(answer({ pairs: [] })), 'Between regioner: no counted link.');
});

test('the panel draws landsdel pairs, the region line, islands, notes and folded doubtful links', async () => {
  const doc = makeDoc();
  const log = [];
  const p = L.panel({ doc: doc, fetch: fakeFetch({ landsdel: answer(), region: answer({ layer: 'region', pairs: [], isolated: [] }) }, log) });
  await p.load();
  assert.deepStrictEqual(log.map((u) => u.replace(/^.*\?/, '')).sort(), ['layer=landsdel', 'layer=region']);
  const rows = byClass(p.el, 'analytics-dagi-links-pair');
  assert.strictEqual(rows.length, 1);
  assert(/Vest- og Sydsjælland ↔ Fyn/.test(textOf(rows[0])));
  // The row expands natively (<details>) to its top links, linked to the nodes.
  const det = all(rows[0], (c) => c.tagName === 'DETAILS' || c.tagName === 'details');
  assert.strictEqual(det.length, 1);
  const links = all(rows[0], (c) => (c.tagName || '').toLowerCase() === 'a');
  assert(links.some((a) => a.href === '#/nodes/' + PK1));
  assert(/37\.4 km/.test(textOf(rows[0])));
  const txt = textOf(p.el);
  assert(/Between regioner: no counted link\./.test(txt));
  assert(/Bornholm: no radio link/.test(txt));
  assert(/6 links could not be placed/.test(txt));
  assert(/Not the amount of traffic/.test(txt));
  assert(/advertised position/.test(txt));
  const dbt = byClass(p.el, 'analytics-dagi-links-doubtful')[0];
  assert(dbt && (dbt.tagName || '').toLowerCase() === 'details' && !dbt.open, 'doubtful links are folded');
  assert(/Unlikely links \(over 120 km\), not counted \(1\)/.test(textOf(dbt)));
  assert(/247\.3 km/.test(textOf(dbt)));
  // A second load fetches nothing.
  await p.load();
  assert.strictEqual(log.length, 2);
});

test('the panel says so when the answer fails', async () => {
  const doc = makeDoc();
  const p = L.panel({ doc: doc, fetch: fakeFetch({}, []) });
  await p.load();
  assert(/Could not load the links/.test(textOf(p.el)));
});

test('the area card lists the neighbours of the picked area from area=', async () => {
  const doc = makeDoc();
  const log = [];
  const fyn = answer({ area: FYN, isolated: [], within: 4, crossing: 2 });
  const c = L.areaCard({ doc: doc, fetch: fakeFetch({ 'landsdel:218540': fyn }, log), layer: 'landsdel', code: '218540', name: 'Fyn' });
  await c.load();
  assert.deepStrictEqual(log, ['/api/analytics/dagi-links?layer=landsdel&area=218540']);
  assert.strictEqual(c.el.getAttribute('aria-label'), 'Links to neighbouring areas');
  const rows = byClass(c.el, 'analytics-dagi-links-pair');
  assert.strictEqual(rows.length, 1);
  // The other area leads the row: the picked one is known.
  assert(/^Vest- og Sydsjælland/.test(textOf(byClass(rows[0], 'analytics-dagi-links-name')[0])));
});

test('the area card of an island says it, and a postnummer gets no card', async () => {
  const doc = makeDoc();
  const bh = answer({ area: BORNHOLM, pairs: [], isolated: [{ area: BORNHOLM, repeaters: 29 }], doubtful: [], doubtfulCrossing: 0 });
  const c = L.areaCard({ doc: doc, fetch: fakeFetch({ 'landsdel:218534': bh }, []), layer: 'landsdel', code: '218534', name: 'Bornholm' });
  await c.load();
  assert(/no radio link to other areas/.test(textOf(c.el)));
  assert.strictEqual(L.areaCard({ doc: doc, fetch: fakeFetch({}, []), layer: 'postnummer', code: '8000', name: 'Aarhus C' }), null);
  const none = answer({ area: FYN, pairs: [], isolated: [], doubtful: [], doubtfulCrossing: 0 });
  const c2 = L.areaCard({ doc: doc, fetch: fakeFetch({ 'landsdel:218540': none }, []), layer: 'landsdel', code: '218540', name: 'Fyn' });
  await c2.load();
  assert(/No counted link from Fyn to another landsdel in the last 7 days\./.test(textOf(c2.el)));
});

test('a stopped card draws nothing', async () => {
  const doc = makeDoc();
  let release;
  const slow = () => new Promise((r) => { release = () => r({ ok: true, json: () => Promise.resolve(answer({ area: FYN })) }); });
  const c = L.areaCard({ doc: doc, fetch: slow, layer: 'landsdel', code: '218540', name: 'Fyn' });
  const done = c.load();
  c.stop();
  release();
  await done;
  assert.strictEqual(byClass(c.el, 'analytics-dagi-links-pair').length, 0);
});

// --- the view switch in analytics-dagi-areas.js -------------------------
const A = loadPublic('analytics-dagi-areas.js', { window: { AnalyticsDagiLinks: L } }).AnalyticsDagiAreas._test;

test('view=links is read from the hash, anything else is the comparison', () => {
  assert.strictEqual(A.parseView('#/analytics?tab=dagi-areas&view=links&layer=landsdel', null).view, 'links');
  assert.strictEqual(A.parseView('#/analytics?tab=dagi-areas&view=x', null).view, '');
  assert.strictEqual(A.parseView('#/analytics?tab=dagi-areas', null).view, '');
  assert.strictEqual(JSON.stringify(A.viewSwitchParams('links')), '{"view":"links"}');
  assert.strictEqual(JSON.stringify(A.viewSwitchParams('')), '{"view":""}');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    await flush();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
