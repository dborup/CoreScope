/* #1817 — the Firewall badge, client side: public/node-badges.js and
 * public/badges-page.js run in vm.createContext (the real files). Both
 * texts with their numbers ("only up to hop N", "no unscoped flood seen;
 * neighbours passed on N"), the label "Firewall" (#2082: one name everywhere), the
 * filter name "Firewall", the rule from the answer's rules (none with the
 * pass off), the wording ("seen passing on", never "has a filter"), the
 * Badges page's order (not an award), counts and area filter, the node
 * page and My Mesh drawings (textContent only), the icon in the sprite
 * and the user guide.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeDoc } = require('./tests/fake-dom');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function load() {
  const ctx = { window: {}, Promise, Map, Set, Math, Number, String, Array, Object, Date, JSON, encodeURIComponent, decodeURIComponent, URLSearchParams };
  vm.createContext(ctx);
  ['node-badges.js', 'badges-page.js'].forEach((f) => {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: 'public/' + f });
  });
  return ctx.window;
}

const W = load();
const B = W.NodeBadges;
const P = W.BadgesPage;
const K = (c) => c.repeat(64);
const ODENSE = { layer: 'kommune', param: 'kommune', code: '0461', name: 'Odense' };
const up = { kind: 'firewall', area: ODENSE, hours: 168, variant: 'upToHop', hop: 3, offered: 4906, near: 1760, scoped: 667 };
const none = { kind: 'firewall', area: ODENSE, hours: 168, variant: 'noUnscoped', offered: 4906, scoped: 667 };
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2,
  hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3,
  firewall: { maxHop: 4, minOffered: 10, minExpect: 10, minExpectKeep: 8, minNear: 30, minScopedFar: 5, minScoped: 30, days: 7 } };

console.log('── node-badges.js: Firewall (#1817) ──');

t('the kind, its filter name and its icon', () => {
  assert.strictEqual(B.KINDS[B.KINDS.length - 1], 'firewall', 'last, after depends');
  assert.strictEqual(B.NAMES.firewall, 'Firewall');
  assert.strictEqual(B.index({ nodes: [{ pubkey: K('A'), badges: [up] }] }).get(K('a')).length, 1, 'kept by index');
  const svg = B.kindIcon(makeDoc(), 'firewall');
  assert.strictEqual(svg.children[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-funnel');
  const sprite = fs.readFileSync(path.join(__dirname, 'public/icons/phosphor-sprite.svg'), 'utf8');
  assert.ok(sprite.includes('id="ph-funnel"'), 'the icon is in the sprite');
});

t('one label for both texts, the filter\'s name (#2082)', () => {
  assert.strictEqual(B.label(up), 'Firewall');
  assert.strictEqual(B.label(none), 'Firewall');
  assert.strictEqual(B.label(up), B.NAMES.firewall);
});

t('the first text: only up to hop N, with the numbers', () => {
  assert.strictEqual(B.short(up), 'Only up to hop 3');
  // #2082: the first sentence says in plain words what was seen.
  assert.strictEqual(B.lead(up), 'Passes on messages without a region only from nearby (up to 3 hops)');
  assert.strictEqual(B.lead(Object.assign({}, up, { hop: 1 })), 'Passes on messages without a region only from nearby (up to 1 hop)');
  assert.strictEqual(B.sentence(up), 'Passes on messages without a region only from nearby (up to 3 hops). Seen in the last 7 days: 1,760 near ones, and none of 4,906 from further out that neighbours passed on near it. It still passed on 667 messages with a region from that far. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.');
  assert.match(B.sentence(Object.assign({}, up, { hours: 36 })), /Seen in the last 36 hours:/);
  // #1925: the gap lets a repeater with one near unscoped flood hold it.
  assert.match(B.sentence(Object.assign({}, up, { near: 1 })), /: 1 near one, and none of 4,906 /);
  assert.match(B.sentence(Object.assign({}, up, { near: 2 })), /: 2 near ones, and none/);
});

t('the second text: no unscoped flood seen; neighbours passed on N', () => {
  assert.strictEqual(B.short(none), 'No unscoped flood seen; neighbours passed on 4,906');
  assert.strictEqual(B.lead(none), 'No messages without a region seen passed on');
  assert.strictEqual(B.sentence(none), 'No messages without a region seen passed on. In the last 7 days neighbours passed on 4,906 near it, and it passed on 667 messages with a region. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.');
  assert.strictEqual(B.noUnscoped(none), true);
  assert.strictEqual(B.noUnscoped(up), false);
});

t('the rule comes from the answer\'s rules; none with the pass off', () => {
  const r = B.rule('firewall', RULES, null);
  assert.strictEqual(r, 'Seen passing on unscoped floods no further than hop 4, or none, in 7 days, while neighbours passed on at least 10 from further out. ' +
    'Given its share of their scoped floods from as far out, at least 10 of those would be expected (8 to keep it). ' +
    'Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.');
  assert.match(B.rule('firewall', Object.assign({}, RULES, { firewall: Object.assign({}, RULES.firewall, { maxHop: 3, minOffered: 12, minExpect: 25, days: 1 }) }), null),
    /no further than hop 3, or none, in 1 day, while neighbours passed on at least 12 .* at least 25 of those would be expected \(8 to keep it\)\. /);
  // #1925: the keep limit only when the answer has one below minExpect.
  assert.match(B.rule('firewall', Object.assign({}, RULES, { firewall: Object.assign({}, RULES.firewall, { minExpectKeep: undefined }) }), null),
    /at least 10 of those would be expected\. Whatever/);
  assert.match(B.rule('firewall', Object.assign({}, RULES, { firewall: Object.assign({}, RULES.firewall, { minExpectKeep: 10 }) }), null),
    /at least 10 of those would be expected\. Whatever/);
  // PR #1897 N4: at most 65 words, whole sentences (PR #1932 finding 2),
  // and the expectation is not stated as fact.
  const words = r.split(/\s+/).length;
  assert.ok(words <= 65, words + ' words');
  assert.doesNotMatch(r, /would have been seen/);
  assert.strictEqual(B.rule('firewall', Object.assign({}, RULES, { firewall: undefined }), null), '');
});

t('wording: "seen passing on", never "has a filter", no praise', () => {
  const texts = [B.short(up), B.short(none), B.sentence(up), B.sentence(none), B.rule('firewall', RULES, null)].join('\n');
  assert.doesNotMatch(texts, /has a filter|filtering|firewall|secure|protect|best|great/i);
  // PR #1897 F2: no claim of a deliberate setting, and "offered" (an
  // inference) is not stated as fact.
  assert.doesNotMatch(texts, /owner|choice|offered/i);
  assert.match(B.rule('firewall', RULES, null), /Whatever the reason \(a setting, the terrain, reception\), it is not a prize and not a fault\.$/);
  // #2082: the sentence still says the reason may be a setting, the
  // terrain or reception, and that it is neither a prize nor a fault.
  assert.match(B.sentence(up), /\(a setting, the terrain, reception\), it is not a prize and not a fault\.$/);
  assert.match(B.sentence(none), /\(a setting, the terrain, reception\), it is not a prize and not a fault\.$/);
  assert.doesNotMatch(B.lead(up) + B.lead(none), /unscoped|flood/i, 'plain words');
});

t('the node page and My Mesh draw it as text, linked to its kommune', () => {
  const doc = makeDoc();
  const hostile = Object.assign({}, up, { area: Object.assign({}, ODENSE, { name: '<img src=x onerror=alert(1)>' }) });
  const list = B.listEl(doc, [hostile]);
  const pill = list.find('node-badge')[0];
  assert.strictEqual(pill.getAttribute('data-kind'), 'firewall');
  assert.strictEqual(pill.getAttribute('href'), '#/analytics?tab=dagi-areas&kommune=0461');
  assert.strictEqual(list.find('node-badge-label')[0].textContent, 'Firewall');
  assert.strictEqual(list.find('node-badge-why')[0].textContent, B.sentence(hostile));
  assert.ok(!list.all().some((e) => e.tagName === 'IMG'), 'no markup from a name');
  const line = B.lineEl(doc, [{ kind: 'depends', area: ODENSE, cutOff: 4 }, none]);
  assert.deepStrictEqual(line.find('node-badge-label').map((e) => e.textContent), ['4 repeaters depend on it', 'Firewall']);
  assert.ok(line.find('node-badge-why').some((e) => e.textContent === B.sentence(none)), 'its sentence one tap away');
});

console.log('── badges-page.js: Firewall (#1817) ──');

const hub = { kind: 'hub', area: ODENSE, score: 0.2 };
const depends = { kind: 'depends', area: ODENSE, cutOff: 5 };
const answer = { nodes: [
  { pubkey: K('a'), badges: [up, depends] },        // two badges, neither an award
  { pubkey: K('b'), badges: [hub] },                 // one award
  { pubkey: K('c'), badges: [Object.assign({}, none, { area: { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus' } })] },
] };
const nodes = [{ public_key: K('a'), name: 'Alfa' }, { public_key: K('b'), name: 'Bravo' }, { public_key: K('c'), name: 'Charlie' }];

t('not counted as an award in the order, like Depend on it', () => {
  const cards = P.order(P.merge(B.index(answer), nodes));
  assert.deepStrictEqual(Array.from(cards, (c) => c.name), ['Bravo', 'Alfa', 'Charlie']);
});

t('the counts and the area filter follow its kommune', () => {
  const cards = P.merge(B.index(answer), nodes);
  assert.deepStrictEqual(Object.assign({}, P.counts(cards)), { all: 3, links: 0, hub: 1, busiest: 0, depends: 1, firewall: 2 });
  assert.deepStrictEqual(Object.assign({}, P.counts(cards, { param: 'kommune', code: '0751' })), { all: 1, links: 0, hub: 0, busiest: 0, depends: 0, firewall: 1 });
  assert.deepStrictEqual(Array.from(P.filter(cards, 'firewall', '', { param: 'kommune', code: '0461' }), (c) => c.name), ['Alfa']);
  assert.deepStrictEqual(P.parse('#/tools/badges?kind=firewall').kind, 'firewall');
  assert.strictEqual(P.hashFor({ kind: 'firewall', q: '', area: { param: 'kommune', code: '0461' } }), '#/tools/badges?area=kommune:0461&kind=firewall');
});

t('its row: the label in bold, the text\'s number below', () => {
  const card = P.merge(B.index(answer), nodes).find((c) => c.name === 'Charlie');
  const li = P.cardEl(makeDoc(), card);
  assert.strictEqual(li.find('badges-row-label')[0].textContent, 'Firewall');
  assert.strictEqual(li.find('badges-row-num')[0].textContent, 'No unscoped flood seen; neighbours passed on 4,906');
});

t('the filter shows only when the answer has the pass\'s rules', () => {
  assert.strictEqual(P.firewallOn(RULES), true);
  assert.strictEqual(P.firewallOn(Object.assign({}, RULES, { firewall: undefined })), false);
  assert.strictEqual(P.firewallOn(null), false);
});

t('the user guide names the badge, its two texts and its filter', () => {
  const guide = fs.readFileSync(path.join(__dirname, 'docs/user-guide/nodes.md'), 'utf8');
  const line = guide.split('\n').find((l) => l.startsWith('- **Firewall**'));
  assert.ok(line, 'a bullet for the badge');
  assert.match(line, /"Only up to hop 3"/);
  assert.match(line, /no unscoped flood seen/i);
  assert.doesNotMatch(line, /has a filter/);
  assert.doesNotMatch(line, /owner|choice|offered/i, 'PR #1897 F2');
  // PR #1897 N2: an estimate, and a weak neighbour is not ruled out.
  assert.match(line, /at least 10 of the unscoped ones would be expected/);
  assert.doesNotMatch(line, /would have been seen|does not get it/);
  assert.doesNotMatch(guide, /\*\*Firewall\*\* does not count either: it is the owner/);
  assert.match(guide, /\*\*Depend on it\*\* and \*\*Firewall\*\* show one kind/);
  // #2082: one name, no second one.
  assert.doesNotMatch(guide, /Keeps far floods out|far floods/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'docs/user-guide/configuration.md'), 'utf8'), /Keeps far floods out|far floods/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'config.example.json'), 'utf8'), /Keeps far floods out/);
  // The Tools page's card for the Badges page used the old description.
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8'), /far floods/i);
});

t('a tip beside each pill of a fold or line says the first sentence, as text; none in the list (#2082)', () => {
  const doc = makeDoc();
  const hostile = Object.assign({}, up, { area: Object.assign({}, ODENSE, { name: '<img src=x onerror=alert(1)>' }) });
  const five = [{ kind: 'links', area: ODENSE, other: { name: 'X' }, share: 0.5, packets: 120, hours: 168 }, { kind: 'hub', area: hostile.area, score: 0.2 },
    { kind: 'busiest', area: ODENSE, passedOn: 70 }, { kind: 'depends', area: ODENSE, cutOff: 4 }, hostile];
  // The wide node page's list shows the sentence under each badge: no tip.
  assert.strictEqual(B.listEl(doc, five).find('node-badge-tip').length, 0, 'no tip in the list');
  // My Mesh's line draws two pills and "+N"; the fold draws all five.
  [[B.foldEl(doc, five), 5], [B.lineEl(doc, five), 2]].forEach(([root, n]) => {
    const tips = root.find('node-badge-tip');
    assert.strictEqual(tips.length, n, 'a tip per drawn pill');
    tips.forEach((tip, i) => {
      assert.strictEqual(tip.getAttribute('role'), 'tooltip');
      assert.strictEqual(tip.getAttribute('aria-hidden'), 'true', 'the whole text is one tap away; no double reading');
      assert.strictEqual(tip.textContent, B.lead(five[i]));
    });
    assert.ok(!root.all().some((e) => e.tagName === 'IMG'), 'no markup from a name');
  });
  // The lead is the sentence's first part for every kind.
  five.forEach((b) => assert.ok(B.sentence(b).startsWith(B.lead(b) + '.'), b.kind));
});

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
