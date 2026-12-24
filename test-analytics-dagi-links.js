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
  return function (url) {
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

test('links not placed are counted, never hidden, in one sentence per kind (F10)', () => {
  // A shared hop prefix is counted before the role test, so its link may
  // not be a repeater link: the sentence says so.
  assert.strictEqual(T.notPlacedText(answer().totals), '6 links could not be placed: 2 with a repeater that has no position, 3 with an end known only by a hop prefix that several nodes share (it may not be a repeater), 1 with an end outside Denmark or at sea.');
  assert.strictEqual(T.notPlacedText({ unpositioned: 1, ambiguous: 0, abroad: 0 }), '1 link could not be placed: 1 with a repeater that has no position.');
  assert.strictEqual(T.notPlacedText({ unpositioned: 0, ambiguous: 0, abroad: 0 }), '');
});

test('an island says no counted link, never no radio link (F1)', () => {
  const t = T.isolatedText(answer().isolated[0], 'the last 7 days');
  assert.strictEqual(t, 'Bornholm: no counted radio link to other areas in the last 7 days (29 repeaters with counted links). ' +
    'A link may exist that we did not see or that the rules below leave out. Packets from here can still reach this site through internet-connected observers.');
  assert(!/no radio link/.test(t));
});

test('an island next to a listed unlikely link out of it still says only no counted link (F1)', async () => {
  const doc = makeDoc();
  // Rønne–København, 149 km and heard 500 times: listed as unlikely, while
  // Bornholm has no counted link out.
  const land = answer({ pairs: [], isolated: [{ area: BORNHOLM, repeaters: 2 }], doubtfulCrossing: 1,
    doubtful: [{ from: node(PK1, 'Roenne R', BORNHOLM), to: node(PK2, 'Kbh R', { code: '218532', name: 'Byen København' }), heard: 500, km: 149 }] });
  const p = L.panel({ doc: doc, fetch: fakeFetch({ landsdel: land, region: answer({ layer: 'region', pairs: [], isolated: [] }) }, []) });
  await p.load();
  const txt = textOf(p.el);
  assert(/Unlikely links \(over 120 km\), not counted \(1\)/.test(txt));
  assert(/Bornholm: no counted radio link to other areas/.test(txt));
  assert(!/no radio link/.test(txt), 'the page claims no radio link at all');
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
  assert(/Bornholm: no counted radio link/.test(txt));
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

test('only the short status is a live region, never the drawn list (F6)', async () => {
  for (const mk of [(doc, f) => L.panel({ doc: doc, fetch: f }), (doc, f) => L.areaCard({ doc: doc, fetch: f, layer: 'landsdel', code: '218540', name: 'Fyn' })]) {
    const doc = makeDoc();
    const ok = mk(doc, fakeFetch({ landsdel: answer(), region: answer({ layer: 'region' }), 'landsdel:218540': answer({ area: FYN }) }, []));
    const live = all(ok.el, (c) => c.getAttribute && (c.getAttribute('aria-live') || c.getAttribute('role') === 'status'));
    assert.strictEqual(live.length, 1, 'one live region');
    assert.strictEqual(live[0].getAttribute('role'), 'status');
    assert(/Loading/.test(textOf(live[0])));
    await ok.load();
    assert.strictEqual(textOf(live[0]), '', 'the status is empty once drawn');
    assert.strictEqual(byClass(live[0], 'analytics-dagi-links-pair').length, 0, 'the list is not inside the live region');
    assert(byClass(ok.el, 'analytics-dagi-links-pair').length >= 1);
    const bad = mk(makeDoc(), fakeFetch({}, []));
    await bad.load();
    const st = all(bad.el, (c) => c.getAttribute && c.getAttribute('role') === 'status')[0];
    assert.strictEqual(textOf(st), T.FAILED);
  }
});

test('the disclosure marker is hidden from screen readers (F6)', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
  const rule = css.split('\n').find((l) => /\.analytics-dagi-links-pair summary::before/.test(l));
  assert(rule, 'the marker rule exists');
  assert(/content:\s*"▸"\s*\/\s*""/.test(rule), 'the marker has empty alt text: ' + rule);
});

test('a repeater link is a 44 px tap target itself, not only its row (F5)', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
  const rule = css.split('\n').find((l) => /^\.analytics-dagi-links-node\s*\{/.test(l));
  assert(rule && /min-height:\s*44px/.test(rule) && /display:\s*inline-flex/.test(rule), 'rule: ' + rule);
});

test('the seed\'s comment distances match its coordinates (F11)', () => {
  const sql = require('fs').readFileSync(require('path').join(__dirname, 'test-fixtures/seed-1036-dagi-links.sql'), 'utf8');
  const pos = {};
  sql.replace(/'(e1036[0-9a-f]+)', 'DK1036 (\w+)', 'repeater', ([\d.]+), ([\d.]+)/g, (m, pk, nm, lat, lon) => { pos[nm] = [Number(lat), Number(lon)]; });
  const alias = { 'Korsør': 'Korsoer', 'Nexø': 'Nexoe', 'Rønne': 'Roenne' };
  const hav = (a, b) => {
    const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
  };
  let checked = 0;
  sql.split('\n').forEach((line) => {
    const m = /^--\s+(\S+)\s+→ heard by (\S+)\s.*~(\d+) km/.exec(line);
    if (!m) return;
    const a = pos[alias[m[1]] || m[1]], b = pos[alias[m[2]] || m[2]];
    assert(a && b, 'unknown place in: ' + line);
    const km = hav(a, b);
    assert(Math.abs(km - Number(m[3])) <= Math.max(2, km * 0.05), line.trim() + ': the coordinates give ' + km.toFixed(1) + ' km');
    checked++;
  });
  assert(checked >= 2, 'distances checked: ' + checked);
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
  assert(/no counted radio link to other areas/.test(textOf(c.el)));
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

// A drawn tab: the real analytics-dagi-areas.js with a fake DagiFilter.
function tab(opts) {
  const URLState = require('./public/url-state.js');
  const doc = makeDoc();
  const calls = [];
  const w = { doc, calls, hash: opts.hash || '#/analytics?tab=dagi-areas' };
  const dagi = opts.dagi === undefined ? {
    enabled: () => Promise.resolve(opts.on !== false),
    ready: () => Promise.resolve(),
    selectedEntry: () => null,
    queryString: () => '',
    creditElement: () => doc.createElement('div'),
    select: () => true,
  } : opts.dagi;
  const fetch = (url) => {
    calls.push(url);
    if (/dagi-links/.test(url)) {
      const layer = /layer=(\w+)/.exec(url)[1];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer({ layer: layer })) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ layer: 'kommune', param: 'kommune', generatedAt: '', windowFrom: '', windowTo: '', rows: [] }) });
  };
  const mod = loadPublic('analytics-dagi-areas.js', { document: doc, URLState, AnalyticsDagiLinks: L }).AnalyticsDagiAreas;
  w.box = doc.createElement('div');
  w.render = () => mod.render(w.box, { doc, dagi, fetch, links: L, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; } });
  w.bar = () => w.box.find('analytics-dagi-viewbar')[0];
  w.note = () => w.box.find('analytics-dagi-note')[0];
  return w;
}

test('DAGI off: no view switch to tap, and no links request (F4)', async () => {
  for (const o of [{ on: false }, { dagi: null }]) {
    const w = tab(o); // dagi null: no DagiFilter at all (window.DagiFilter is missing too)
    await w.render();
    await flush();
    const bar = w.bar();
    assert(!bar || bar.hidden, 'the view switch is shown with DAGI off: ' + JSON.stringify(o));
    assert(/off on this server/.test(w.box.textContent));
    assert.strictEqual(w.calls.filter((u) => /dagi-links/.test(u)).length, 0);
  }
  // On: the switch shows.
  const on = tab({});
  await on.render();
  await flush();
  assert(on.bar() && !on.bar().hidden, 'the view switch is hidden with DAGI on');
});

test('the links view says what its window is, not the comparison\'s 24 h (F2)', async () => {
  const w = tab({ hash: '#/analytics?tab=dagi-areas&view=links' });
  await w.render();
  await flush();
  const note = w.note().textContent;
  assert(!/numbers cover the whole network, last 24 h\./.test(note), 'the links view keeps the 24 h banner: ' + note);
  assert(/links cover the window they name/.test(note), note);
  // Back to the comparison: its banner returns.
  w.box.find('analytics-dagi-view').find((b) => b.getAttribute('data-view') === 'compare').click();
  await flush();
  assert.strictEqual(w.note().textContent, A.FILTER_NOTE);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    await flush();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
