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
const CUTS_GO = 'cmd/server/dagi_cuts.go';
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
  has(p, 'Both ends must have their own position');
  has(p, 'room servers seen relaying in a flood path');
  has(p, 'A room must appear as an unambiguous hop');
  has(read(LINKS_GO), '[]string{areaLinkRole, "room"}', 'the allowed roles');
  assert.ok(/areaLinkRole\s*=\s*"repeater"/.test(read(LINKS_GO)), 'the repeater role changed');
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

test('a hidden relay and an unknown hop are described as the code handles them', () => {
  const p = linksPara();
  assert.ok(/tot\.Withheld\+\+/.test(read(LINKS_GO)));
  // Hidden ends are counted as withheld. The links themselves never say so;
  // the caveat under "Depends on" gives their number for the whole site.
  const t = Links._test;
  assert.strictEqual(t.notPlacedText({ withheld: 4 }), '', 'the not-placed line counts hidden links');
  // #1036 M3: the traffic line counts hops through a hidden relay
  // (traffic.withheld) and a row says when the busiest is hidden
  // (busiestWithheld); neither is a link count.
  const uses = read(LINKS_JS).replace(/\/\*[\s\S]*?\*\//g, '').replace(/traffic\.withheld|busiestWithheld/g, '').match(/withheld/gi) || [];
  assert.strictEqual(uses.length, 1, 'withheld is used in one place, the caveat');
  const caveat = t.cutsCaveat({ rules: { minHeard: 5, maxKm: 120 }, totals: { withheld: 4 } }, true, {});
  assert.ok(caveat.includes('Left out on the whole site: 4 links with a hidden relay.'), caveat);
  has(p, 'how many links have a hidden relay, for the whole site and without a name');
  has(p, 'hidden node');
  has(p, 'shares a hop prefix');
});

test('the guide describes "Depends on" with the rules of the code (#1036 M2)', () => {
  const p = linksPara();
  const t = Links._test;
  const minCut = goConst(CUTS_GO, 'areaCutMinCutOff'), topN = goConst(CUTS_GO, 'areaCutMaxPerArea');
  assert.deepStrictEqual([minCut, topN], [3, 20], 'the constants moved: update the guide');
  has(p, '**Depends on**');
  has(p, 'from ' + minCut + ' or more other repeaters');
  has(p, 'Up to ' + topN + ' are listed');
  has(p, t.FEW_OBSERVERS.replace(/^A relay can look critical only because we have few observers there: /, ''));
  has(section(ANALYTICS, 'Areas (DAGI)', 2), '**Depends on**');
  has(section(ANALYTICS, 'Areas (DAGI)', 2), 'from ' + minCut + ' or more other repeaters');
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

test('an unnamed hop is never a dependency, a hidden relay only a count', () => {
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

// ── The other gaps since v0.2.13 ─────────────────────────────────────────
test('Find your area: kommune names, the pick list cap and findKommune= (#1326 M2)', () => {
  const md = read('docs/user-guide/getting-started.md');
  const js = read('public/home-area.js');
  has(js, "label: 'Postnummer or kommune'");
  has(md, '**Postnummer or kommune**');
  assert.ok(/CHOICES_CAP = 8;/.test(js), 'the pick list cap moved');
  has(md, 'at most 8 rows');
  has(js, "KOMMUNE_PARAM = 'findKommune'");
  has(md, '`#/home?findKommune=0265`');
  has(js, "'Postnumre named ' + name + ':'");
  has(md, '**Postnumre named Roskilde:**');
  has(read('public/dagi-filter.js'), "NAME_ALIASES = { copenhagen: 'koebenhavn', kbh: 'koebenhavn' }");
  has(md, '"kbh" and "copenhagen" mean København');
});

test('Probably replaced hardware: the rule\'s numbers and labels (#1340 M3)', () => {
  const md = read('docs/user-guide/nodes.md');
  const go = read('cmd/server/node_replacement.go');
  assert.ok(/replacementWindow = 24 \* time\.Hour/.test(go) && /replacementMaxDistM = 100\.0/.test(go) && /replacementOldQuietMin = 72 \* time\.Hour/.test(go), 'the rule moved');
  has(md, 'within 100 m');
  has(md, 'at least 3 days');
  has(md, 'within 24 hours');
  const js = read('public/node-replacement.js');
  has(js, "'Probably replaced by'");
  has(js, "'Probably replaced'");
  has(md, '**Probably replaced by**');
});

test('Reach: the scan limit and the Partial results note (#1411)', () => {
  assert.strictEqual(goConst('cmd/server/node_reach.go', 'reachScanRowLimit'), 200000);
  has(read('docs/user-guide/nodes.md'), 'at most 200,000 observations');
  has(read('public/node-reach.js'), '<strong>Partial results.</strong>');
  has(read('docs/user-guide/nodes.md'), '**Partial results.**');
});

test('Propagation: sort, picked nodes, the 20-node and 50-row limits (#1412)', () => {
  const s = section(ANALYTICS, 'Propagation', 2);
  const js = read('public/analytics-propagation.js');
  assert.ok(/MAX_NODES = 20;/.test(js), 'the node cap moved');
  assert.strictEqual(goConst('cmd/server/propagation.go', 'propListLimit'), 50);
  has(s, 'Up to 20 nodes');
  has(s, 'not just the 50 rows');
  ['Sort links', 'Most packets', 'Longest first', 'My nodes', 'Find a repeater or room server'].forEach((l) => { has(js, "'" + l); has(s, '**' + l + '**'); });
  has(js, "' for selected nodes'");
  has(s, '"for selected nodes"');
});

test('Live VCR: the buttons, the speeds and the replay status lines (#1502, #1518, #1533)', () => {
  const md = read('docs/user-guide/live.md');
  const live = read('public/live.js');
  assert.ok(!/Fast-forward/.test(md), 'the guide still names a fast-forward button');
  assert.ok(!/id="vcrF/.test(live), 'live.js has a fast-forward button again');
  has(live, 'const speeds = [0.25, 0.5, 1, 2, 4, 8];');
  has(md, '¼x, ½x, 1x, 2x, 4x and 8x');
  has(read('public/live-replay-pages.js'), 'RETRY_DELAYS = [1000, 2000, 4000, 8000]');
  has(md, 'after 1, 2, 4 and 8 seconds');
  assert.ok(/REPLAY_FAILED_SHOW_MS = 15000/.test(live));
  has(md, 'stays for 15 seconds');
  ["'Loading packets…'", "'Loading more packets…'", "'Some packets of this replay are gone from server memory and were skipped.'",
    "'Replay stopped: packets could not be loaded ('", "'). Playing what is loaded.'"].forEach((t) => has(live, t, 'live.js'));
  ['**Loading packets…**', '**Loading more packets…**', 'Some packets of this replay are gone from server memory and were skipped.',
    'Replay stopped: packets could not be loaded', 'Playing what is loaded.'].forEach((t) => has(md, t));
  has(read('public/live-replay-pages.js'), "'Replay the last ' + span + ' from its start'");
  has(md, '"Replay the last 1 h from its start"');
});

test('Wardriving leaves blacklisted observers out of its observer lists (#1648)', () => {
  assert.ok(/resp\.Observers = visibleOf\(s\.hiddenIdentities\(\), resp\.Observers, hidesWardrivingObserver\)/.test(read('cmd/server/routes.go')));
  has(section(ANALYTICS, 'Wardriving', 2), '`observerBlacklist` is not listed');
  has(read('docs/user-guide/configuration.md'), 'Analytics → Wardriving (**Coverage by Observer**');
});

test('Incremental vacuum batches (#1337)', () => {
  assert.strictEqual(goConst('cmd/ingestor/incremental_vacuum.go', 'incrementalVacuumBatchPages'), 256);
  has(read('docs/user-guide/configuration.md'), 'in batches of 256 pages');
  has(read('docs/user-guide/database.md'), 'in batches of 256');
});

// ── Links between the files ──────────────────────────────────────────────
test('the links in the touched guides resolve', () => {
  const bad = [].concat(...[AREA, ANALYTICS, OWNER, 'docs/user-guide/getting-started.md', 'docs/user-guide/nodes.md',
    'docs/user-guide/live.md', 'docs/user-guide/packets.md', 'docs/user-guide/configuration.md', 'docs/user-guide/database.md'].map((f) => brokenLinks(f, read(f))));
  assert.ok(!bad.length, bad.join('; '));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
