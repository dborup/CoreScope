/* #1834 — Tools › Fun › Badges, the pure parts of public/badges-page.js,
 * run with the real public/node-badges.js in vm.createContext: the merge
 * of the badge answer with the bulk node list, the counts, the filter by
 * kind, the search (name and every area name, case-insensitive, æ ø å),
 * the order (most badges first without "depends", then the name), the
 * state in the address (#/tools/badges?kind=…&q=…), and one card built in
 * tests/fake-dom.js (textContent only, a name without direction marks).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function load(win) {
  const ctx = { window: Object.assign({}, win || {}), Promise, Map, Set, Math, Number, String, Array, Object, Date, JSON, encodeURIComponent, decodeURIComponent, URLSearchParams };
  vm.createContext(ctx);
  ['node-badges.js', 'badges-page.js'].forEach((f) => {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: 'public/' + f });
  });
  return ctx.window;
}

const area = (layer, param, code, name) => ({ layer, param, code, name });
const SYD = area('region', 'dkregion', '1083', 'Region Syddanmark');
const MID = { code: '1082', name: 'Region Midtjylland' };
const VEJLE = area('kommune', 'kommune', '0630', 'Vejle');
const AABENRAA = area('kommune', 'kommune', '0580', 'Aabenraa');
const AERO = area('kommune', 'kommune', '0492', 'Ærø');
const links = { kind: 'links', area: SYD, other: MID, share: 0.85, packets: 900, hours: 168,
  also: [{ area: area('landsdel', 'landsdel', '218549', 'Landsdel Sydjylland'), other: { code: '218550', name: 'Landsdel Østjylland' }, share: 0.4, packets: 300 }] };
const hub = (a) => ({ kind: 'hub', area: a, score: 0.2 });
const busiest = (a, n) => ({ kind: 'busiest', area: a, passedOn: n });
const depends = (a, n) => ({ kind: 'depends', area: a, cutOff: n });

const K = (c) => c.repeat(64);
const answer = {
  rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
  nodes: [
    { pubkey: K('a'), badges: [links, busiest(VEJLE, 3838)] },
    { pubkey: K('b'), badges: [hub(AABENRAA), depends(AABENRAA, 5)] },
    { pubkey: K('c'), badges: [busiest(AERO, 70), depends(AERO, 4), hub(AERO)] },
    { pubkey: K('d'), badges: [depends(VEJLE, 3)] },
    { pubkey: K('e'), badges: [busiest(AABENRAA, 120)] },
    { pubkey: K('f'), badges: [hub(VEJLE)] }, // no visible node: hidden, never shown or counted
  ],
};
const nodes = [
  { public_key: K('A'), name: 'Øster Hub', role: 'repeater' }, // upper-case key in the node list
  { public_key: K('b'), name: 'Alpha', role: 'repeater' },
  { public_key: K('c'), name: 'Ærø Relay', role: 'repeater' },
  { public_key: K('d'), name: 'Beta', role: 'repeater' },
  { public_key: K('e'), name: 'Zulu', role: 'repeater' },
  { public_key: K('9'), name: 'No badge', role: 'repeater' },
];

console.log('── badges-page.js (#1834) ──');
const W = load();
const P = W.BadgesPage;
const B = W.NodeBadges;
const map = B.index(answer);
const cards = P.merge(map, nodes);

t('the module is there with its pure parts', () => {
  assert.ok(P, 'window.BadgesPage');
  ['merge', 'counts', 'matches', 'filter', 'order', 'parse', 'hashFor', 'linksHours'].forEach((k) => assert.strictEqual(typeof P[k], 'function', k));
});

t('merge: one card per repeater with a visible node, the name from the node list', () => {
  assert.strictEqual(cards.length, 5);
  const byKey = new Map(cards.map((c) => [c.pubkey, c]));
  assert.strictEqual(byKey.get(K('a')).name, 'Øster Hub', 'keys compared in lower case');
  assert.strictEqual(byKey.get(K('a')).badges.length, 2);
  assert.ok(!byKey.has(K('f')), 'a pubkey without a visible node gets no card');
  assert.ok(!byKey.has(K('9')), 'a node without a badge gets no card');
});

t('merge: nothing to merge is no card; a nameless node shows its key prefix', () => {
  assert.deepStrictEqual([...P.merge(new Map(), nodes)], []);
  assert.deepStrictEqual([...P.merge(map, null)], []);
  assert.deepStrictEqual([...P.merge(null, nodes)], []);
  const c = P.merge(B.index({ nodes: [{ pubkey: K('1'), badges: [hub(VEJLE)] }] }), [{ public_key: K('1'), name: '' }]);
  assert.strictEqual(c.length, 1);
  assert.strictEqual(c[0].name, K('1').slice(0, 8));
});

t('counts are for every card, per kind', () => {
  assert.deepStrictEqual(Object.assign({}, P.counts(cards)), { all: 5, links: 1, hub: 2, busiest: 3, depends: 3 });
  assert.deepStrictEqual(Object.assign({}, P.counts([])), { all: 0, links: 0, hub: 0, busiest: 0, depends: 0 });
});

t('order: most badges first, "depends" not counted, then the name (Danish order)', () => {
  const names = [...P.order(cards).map((c) => c.name)];
  // Ærø Relay 2 (hub, busiest; depends not counted), Øster Hub 2 (links,
  // busiest): Æ before Ø. Then the ones with 1: Alpha, Zulu. Beta 0 last.
  assert.deepStrictEqual(names, ['Ærø Relay', 'Øster Hub', 'Alpha', 'Zulu', 'Beta']);
  assert.notStrictEqual(P.order(cards), cards, 'a copy');
});

t('filter by kind', () => {
  const names = (kind) => [...P.filter(P.order(cards), kind, '').map((c) => c.name)];
  assert.deepStrictEqual(names('all'), ['Ærø Relay', 'Øster Hub', 'Alpha', 'Zulu', 'Beta']);
  assert.deepStrictEqual(names('links'), ['Øster Hub']);
  assert.deepStrictEqual(names('hub'), ['Ærø Relay', 'Alpha']);
  assert.deepStrictEqual(names('busiest'), ['Ærø Relay', 'Øster Hub', 'Zulu']);
  assert.deepStrictEqual(names('depends'), ['Ærø Relay', 'Alpha', 'Beta']);
  assert.deepStrictEqual(names('nonsense'), names('all'), 'an unknown kind is All');
});

t('search: the name and every area name, case-insensitive, æ ø å', () => {
  const names = (q, kind) => [...P.filter(P.order(cards), kind || 'all', q).map((c) => c.name)];
  assert.deepStrictEqual(names('vejle'), ['Øster Hub', 'Beta'], 'a kommune');
  assert.deepStrictEqual(names('  VEJLE '), ['Øster Hub', 'Beta'], 'trimmed, upper case');
  assert.deepStrictEqual(names('ærø'), ['Ærø Relay']);
  assert.deepStrictEqual(names('ÆRØ'), ['Ærø Relay']);
  assert.deepStrictEqual(names('øster'), ['Øster Hub']);
  assert.deepStrictEqual(names('midtjylland'), ['Øster Hub'], 'the far side of a links pair');
  assert.deepStrictEqual(names('østjylland'), ['Øster Hub'], 'a pair in also');
  assert.deepStrictEqual(names('Landsdel Sydjylland'), ['Øster Hub'], 'the near side of a pair in also');
  assert.deepStrictEqual(names('alp'), ['Alpha'], 'a name');
  assert.deepStrictEqual(names('aabenraa', 'busiest'), ['Zulu'], 'search and kind together');
  assert.deepStrictEqual(names('nowhere'), []);
  assert.strictEqual(P.matches(cards[0], ''), true, 'no search text matches every card');
});

t('the address: parse and build, unknown kinds dropped, text encoded', () => {
  assert.deepStrictEqual(Object.assign({}, P.parse('#/tools/badges')), { kind: 'all', q: '' });
  assert.deepStrictEqual(Object.assign({}, P.parse('#/tools/badges?kind=busiest&q=Vejle')), { kind: 'busiest', q: 'Vejle' });
  assert.deepStrictEqual(Object.assign({}, P.parse('#/tools/badges?kind=evil&q=%C3%86r%C3%B8')), { kind: 'all', q: 'Ærø' });
  assert.deepStrictEqual(Object.assign({}, P.parse('#/tools/badges?q=a+b')), { kind: 'all', q: 'a b' });
  assert.strictEqual(P.hashFor({ kind: 'all', q: '' }), '#/tools/badges');
  assert.strictEqual(P.hashFor({ kind: 'hub', q: '' }), '#/tools/badges?kind=hub');
  assert.strictEqual(P.hashFor({ kind: 'all', q: 'Ærø' }), '#/tools/badges?q=%C3%86r%C3%B8');
  assert.strictEqual(P.hashFor({ kind: 'depends', q: 'a&kind=x' }), '#/tools/badges?kind=depends&q=a%26kind%3Dx');
  ['all', 'links', 'hub', 'busiest', 'depends'].forEach((kind) => {
    ['', 'Vejle', 'Ærø Relay', 'a&b=c'].forEach((q) => {
      assert.deepStrictEqual(Object.assign({}, P.parse(P.hashFor({ kind, q }))), { kind, q }, kind + ' ' + q);
    });
  });
});

t('the links period comes from a links badge in the answer; none without one', () => {
  assert.strictEqual(P.linksHours(map), 168);
  assert.strictEqual(P.linksHours(B.index({ nodes: [{ pubkey: K('1'), badges: [Object.assign({}, links, { hours: undefined })] }] })), 0, 'unlimited');
  assert.strictEqual(P.linksHours(B.index({ nodes: [{ pubkey: K('1'), badges: [hub(VEJLE)] }] })), null);
  assert.strictEqual(P.linksHours(new Map()), null);
});

t('a card: the name as text without direction marks (#1751), a link to the node page, every badge with its sentence', () => {
  const { makeDoc } = require('./tests/fake-dom');
  const RLO = '\u202e';
  const W2 = load({ stripDirectionMarks: (x) => String(x).replace(/[\u202a-\u202e\u2066-\u2069]/g, '') });
  const doc = makeDoc();
  const card = W2.BadgesPage.merge(W2.NodeBadges.index(answer), [{ public_key: K('a'), name: 'Ali' + RLO + 'ce <b>x</b>' }])[0];
  assert.ok(card.text.indexOf(RLO) > 0, 'the search keeps the stored name');
  const li = W2.BadgesPage.cardEl(doc, card);
  const a = li.all().find((e) => e.tagName === 'A' && e.getAttribute('href') === '#/nodes/' + K('a'));
  assert.ok(a, 'the name links to the node page');
  assert.strictEqual(a.textContent, 'Alice <b>x</b>');
  assert.ok(!li.all().some((e) => e.tagName === 'B'), 'no markup from the name');
  assert.strictEqual(li.getAttribute('data-pubkey'), K('a'));
  // Compact: per badge one row with the icon, the label in bold and one
  // short line with its number; no pill (#1834 review).
  assert.strictEqual(li.find('node-badge').length, 0, 'no pill around a label that is not a control');
  const rows = li.find('badges-row');
  assert.deepStrictEqual(rows.map((r) => r.getAttribute('data-kind')), ['links', 'busiest']);
  assert.ok(rows.every((r) => r.children[0].tagName === 'SVG'), 'each row starts with its icon');
  assert.deepStrictEqual(li.find('badges-row-label').map((e) => [e.tagName, e.textContent]),
    [['STRONG', 'Links Syddanmark and Midtjylland'], ['STRONG', 'Key relay in Vejle']]);
  assert.deepStrictEqual(li.find('badges-row-num').map((e) => e.textContent),
    ['Carries 85% of the traffic between them (+1 more pair)', '3,838 packets passed on by others in 24 hours']);
  // The full sentences stay one tap away: a closed native fold per card.
  const why = li.find('badges-why')[0];
  assert.strictEqual(why.tagName, 'DETAILS');
  assert.ok(!why.open, 'closed');
  assert.strictEqual(why.children[0].tagName, 'SUMMARY');
  assert.strictEqual(why.children[0].textContent, 'Why?');
  assert.deepStrictEqual(why.find('node-badge-why').map((e) => e.textContent), card.badges.map((b) => W2.NodeBadges.sentence(b)), 'the existing sentences');
  assert.match(why.find('node-badge-why')[0].textContent, /Also carries the most traffic between Landsdel Sydjylland and Landsdel Østjylland \(40%\)/, 'the also pairs on the same card');
});

t('a depends row: the kind name in bold, its number below (no line twice)', () => {
  const { makeDoc } = require('./tests/fake-dom');
  const card = P.merge(B.index({ nodes: [{ pubkey: K('d'), badges: [depends(VEJLE, 4)] }] }), [{ public_key: K('d'), name: 'Beta' }])[0];
  const li = P.cardEl(makeDoc(), card);
  assert.strictEqual(li.find('badges-row-label')[0].textContent, 'Depend on it');
  assert.strictEqual(li.find('badges-row-num')[0].textContent, '4 repeaters depend on it');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
