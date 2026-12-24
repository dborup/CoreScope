/**
 * Docs check (#1677): the user guide describes what is new in v0.2.14.
 *
 * - "Links between areas" (#1036 M1) in area-filter.md and analytics.md:
 *   the counting rules the guide quotes (heard at least 5 times, at most
 *   120 km, both ends repeaters with a position in Denmark, top 5 links,
 *   50 unlikely links listed) are the server's constants in
 *   cmd/server/dagi_links.go, and the sentences it quotes are what the real
 *   public/analytics-dagi-links.js draws (loaded with vm.createContext).
 * - "Repeaters your traffic depends on" (#951 M1) in owner-guide.md: the
 *   rule (20 %, 50 packets, 2 sender areas), the windows (24 h, 7 d), the
 *   caps and the row limit are cmd/server/relay_graph.go's constants and
 *   public/observer-relays.js's; the headings and notes it quotes are what
 *   the real file draws for a crafted answer.
 * - Every **bold** label in the two new sections is a string in the file
 *   that draws it, so a renamed label turns this test red.
 * - The deep links the guide gives are the ones the code reads.
 *
 * What this test does NOT guard: the explanatory prose (what the numbers
 * do not say). It was checked by hand against the code and a running page.
 *
 * Usage: node test-issue-1677-guide-docs.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { brokenLinks } = require('./test-docs-links');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const AREA = 'docs/user-guide/area-filter.md';
const ANALYTICS = 'docs/user-guide/analytics.md';
const OWNER = 'docs/user-guide/owner-guide.md';

// section returns the "<hashes> <title>" section of the file f, up to the
// next heading of the same level or higher.
function section(f, title, level) {
  const h = '#'.repeat(level) + ' ';
  const md = read(f);
  const at = md.indexOf('\n' + h + title + '\n');
  assert.ok(at >= 0, f + ' has no "' + h + title + '" section');
  const rest = md.slice(at + 1);
  const next = new RegExp('\\n#{1,' + level + '} ').exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
}

// paragraph returns the paragraph of md that starts with `start`.
function paragraph(md, start) {
  const at = md.indexOf('\n' + start);
  assert.ok(at >= 0, 'no paragraph starting with "' + start + '"');
  const end = md.indexOf('\n\n', at + 1);
  return md.slice(at + 1, end < 0 ? md.length : end);
}

// goConst returns the value of `name = <number>` in a Go file.
function goConst(file, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*([0-9_.]+)').exec(read(file));
  assert.ok(m, file + ' has no constant ' + name);
  return Number(m[1].replace(/_/g, ''));
}

// load runs a real public/ file in a fresh context and returns its window.
function load(file) {
  const ctx = { window: {}, console, URLSearchParams };
  vm.createContext(ctx);
  vm.runInContext(read(file), ctx, { filename: file });
  return ctx.window;
}

// bold returns every **label** of md.
function bold(md) {
  return [...md.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]);
}

const has = (text, needle, what) => assert.ok(text.includes(needle), (what || 'the guide') + ' does not say "' + needle + '"');

console.log('\n📄 #1677 — the user guide covers v0.2.14\n');

// ── Links between areas (#1036 M1) ───────────────────────────────────────
const LINKS_GO = 'cmd/server/dagi_links.go';
const LINKS_JS = 'public/analytics-dagi-links.js';
const Links = load(LINKS_JS).AnalyticsDagiLinks;

function linksPara() { return paragraph(section(AREA, 'Analytics › Areas (DAGI)', 3), '**Links between areas**'); }

test('area-filter.md has a "Links between areas" paragraph with the view link', () => {
  const p = linksPara();
  has(p, '`#/analytics?tab=dagi-areas&view=links`');
  has(p, '**Compare areas**');
});

test('the counting rules are the server\'s constants', () => {
  const p = linksPara();
  const minHeard = goConst(LINKS_GO, 'areaLinkMinHeard');
  const maxKm = goConst(LINKS_GO, 'areaLinkMaxKm');
  const topN = goConst(LINKS_GO, 'areaLinkTopN');
  const doubtful = goConst(LINKS_GO, 'areaLinkDoubtfulMax');
  assert.deepStrictEqual([minHeard, maxKm, topN, doubtful], [5, 120, 5, 50], 'the constants moved: update the guide');
  has(p, 'at least ' + minHeard + ' times');
  has(p, 'at most ' + maxKm + ' km');
  has(p, 'up to ' + topN + ' links');
  has(p, 'the ' + doubtful + ' heard most often');
  has(p, 'Both ends must be repeaters');
  assert.ok(/areaLinkRole\s*=\s*"repeater"/.test(read(LINKS_GO)), 'links are no longer repeater-only');
});

test('the sentences the guide quotes are what the page draws', () => {
  const p = linksPara();
  const t = Links._test;
  has(p, t.rulesText({ rules: { minHeard: 5, maxKm: 120 } }), 'the rules line');
  has(p, t.HEARD_HELP.replace('Heard: ', ''), 'the heard help');
  has(p, '"' + t.windowText(0) + '"');
  has(p, '"' + t.windowText(168) + '"');
  assert.ok(t.isolatedText({ area: { name: 'Bornholm' }, repeaters: 2 }, 'x').includes('no counted radio link to other areas'));
  has(p, 'no counted radio link to other areas');
  has(p, 'internet-connected observers');
  const np = t.notPlacedText({ unpositioned: 1, ambiguous: 2, abroad: 3, withheld: 4, nonRepeater: 5, belowMinHeard: 6 });
  assert.ok(/^6 links could not be placed/.test(np), 'hidden, non-repeater and rare links joined the not-placed count: ' + np);
  has(p, 'could not be placed');
  has(read(LINKS_JS), 'Unlikely links (over \' + fmtInt(r.rules && r.rules.maxKm) + \' km), not counted (');
  has(p, '**Unlikely links (over 120 km), not counted**');
});

test('a hidden repeater and an unknown hop are described as the code handles them', () => {
  const p = linksPara();
  // Hidden ends are counted as withheld, which the page never shows.
  assert.ok(/tot\.Withheld\+\+/.test(read(LINKS_GO)));
  assert.ok(!/withheld/i.test(read(LINKS_JS).replace(/\/\*[\s\S]*?\*\//g, '')), 'the page now shows withheld links');
  has(p, 'hidden node');
  has(p, 'shares a hop prefix');
});

test('analytics.md names the links view and links to its full description', () => {
  const s = section(ANALYTICS, 'Areas (DAGI)', 2);
  has(s, '**Links between areas**');
  has(s, '**Links to neighbouring');
  has(s, '`view=links`');
  has(s, '(area-filter.md#analytics--areas-dagi)');
});

test('every bold label of the links text is a string in the files that draw it', () => {
  const src = read(LINKS_JS) + read('public/analytics-dagi-areas.js');
  const labels = bold(linksPara()).concat(bold(section(ANALYTICS, 'Areas (DAGI)', 2)).filter((l) => /link/i.test(l)));
  // Two labels are built from parts: "Unlikely links (over " + km and
  // "Links to neighbouring " + the layer's plural.
  const missing = labels.map((l) => l.replace(/ \(over 120 km\), not counted$/, ' (over ').replace(/^(Links to neighbouring ).*/, '$1'))
    .filter((l) => !src.includes(l));
  assert.ok(!missing.length, 'not in the code: ' + missing.join(', '));
});

// ── Repeaters your traffic depends on (#951 M1) ──────────────────────────
const RELAY_GO = 'cmd/server/relay_graph.go';
const RELAY_JS = 'public/observer-relays.js';
const R = load(RELAY_JS).ObserverRelays;

function relays() { return section(OWNER, 'Repeaters your traffic depends on', 2); }

test('owner-guide.md has the section, with its deep links', () => {
  const s = relays();
  has(s, '`#/observers/<id>?section=relays`');
  has(s, '`relays=7d`');
  assert.strictEqual(R.windowFromHash('#/observers/x?relays=7d'), 168);
  assert.ok(/SECTION_IDS\.relays\s*=/.test(read('public/observer-detail.js')), 'no ?section=relays on the observer page');
  assert.strictEqual(R.TITLE, 'Repeaters your traffic depends on');
});

test('the dependency rule and the limits are the server\'s constants', () => {
  const s = relays();
  const share = goConst(RELAY_GO, 'relayDepMinSoleShare');
  const packets = goConst(RELAY_GO, 'relayDepMinPackets');
  const areas = goConst(RELAY_GO, 'relayDepMinSenderAreas');
  const def = goConst(RELAY_GO, 'relayDefaultHours');
  const max = goConst(RELAY_GO, 'relayMaxHours');
  const obs = goConst(RELAY_GO, 'relayMaxObs');
  const nodes = goConst(RELAY_GO, 'relayMaxNodes');
  assert.deepStrictEqual([share, packets, areas, def, max, obs, nodes], [0.2, 50, 2, 24, 168, 250000, 200], 'the constants moved: update the guide');
  has(s, 'at least ' + Math.round(share * 100) + ' %');
  has(s, 'at least ' + packets + ' such packets');
  has(s, 'at least ' + areas + ' sender areas');
  has(s, '**24 h**');
  has(s, '**7 d**');
  has(s, (obs).toLocaleString('en-US') + ' observations');
  has(s, nodes + ' repeaters');
  has(s, 'first ' + R.VISIBLE_ROWS + ' rows');
  // The page's own fallback rule matches the server's.
  has(R.describe({ totals: { packets: 60, hops: 1 }, nodes: [] }).noDependency, 'at least 50 of them, from 2 or more sender areas');
});

test('the headings and notes the guide quotes are what the page draws', () => {
  const s = relays();
  const dep = { key: 'a', resolved: true, name: 'A', sole_share: 0.5, share: 0.5, sole_packets: 80, sender_areas: 3, dependency: true };
  const resp = { window: { hours: 24, max_hours: 168 }, rules: {}, nodes: [dep],
    totals: { packets: 100, hops: 10, unresolved_hops: 2, one_byte_packets: 10, withheld_hops: 2, withheld_dependency: true, direct_packets: 3, truncated: true } };
  const d = R.describe(resp);
  has(d.dependencyNote, 'If it goes down, other routes may or may not take over.');
  has(s, 'other routes may or may not take over');
  has(d.notes.join(' '), '2 hops withheld. At least one of them met the dependency rule.');
  has(s, '"2 hops withheld"');
  has(s, 'met the dependency rule');
  has(d.notes.join(' '), 'Traffic that never arrived is not counted.');
  has(s, 'Traffic that never arrived is not counted.');
  has(R.describe({ totals: { packets: 10, withheld_dependency: true }, nodes: [] }).noDependency, 'at least one withheld repeater did');
  has(s, 'at least one withheld repeater did');
  has(R.describe({ window: { hours: 24, max_hours: 168 }, totals: { packets: 10 }, nodes: [] }).empty, 'Not enough flood traffic');
  has(s, 'Not enough flood traffic');
  has(d.coverage, 'We could name 80% of hops.');
  has(s, 'We could name');
});

test('an unnamed hop is never a dependency, a hidden repeater only a count', () => {
  const s = relays();
  // The server judges only named repeaters.
  assert.ok(/if a\.idx >= 0 \{[\s\S]{0,400}n\.Dependency =/.test(read(RELAY_GO)), 'an unnamed hop can be a dependency now');
  const g = R.groups({ nodes: [{ key: '?AB', resolved: false, sole_share: 0.9, dependency: false }] });
  assert.strictEqual(g.unnamed.length, 1);
  has(s, '`?33`');
  has(s, '**unknown (shared prefix)**');
  has(s, 'A 1-byte hash is never named');
  has(s, 'withheld');
});

test('every bold label of the section is a string in observer-relays.js or observer-detail.js', () => {
  const src = read(RELAY_JS) + read('public/observer-detail.js');
  const missing = bold(relays()).filter((l) => !src.includes(l));
  assert.ok(!missing.length, 'not in the code: ' + missing.join(', '));
});

// ── Links between the files ──────────────────────────────────────────────
test('the links in the touched guides resolve', () => {
  const bad = [].concat(...[AREA, ANALYTICS, OWNER].map((f) => brokenLinks(f, read(f))));
  assert.ok(!bad.length, bad.join('; '));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
