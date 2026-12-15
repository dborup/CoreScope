/**
 * Docs check (#1197 M5): the owner guide's "Set your observer's position"
 * section says, in one short paragraph, how the ≈ estimate is made and why
 * the marker sits on the postnummer.
 *
 * The numbers the paragraph quotes are read from the server code (the
 * estimate query's LIMIT, EstimateMaxEdgeKm, observerPostnummerCapKm), so a
 * changed constant makes this test red until the guide follows; the Go test
 * TestObserverPlacementUsesTheGuideConstants proves the placement runs with
 * those constants. The central København grouping it describes is pinned to
 * placePostnummer. The UI labels it quotes must exist in public/, and its
 * links must resolve.
 *
 * Usage: node test-issue-1197-m5-owner-guide-docs.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { brokenLinks } = require('./test-docs-links');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const GUIDE = 'docs/user-guide/owner-guide.md';

// match returns group 1 of re in the file f, or fails.
function match(f, re) {
  const m = re.exec(read(f));
  assert.ok(m, f + ' has no ' + re);
  return m[1];
}

// The values the estimator runs with (#1122, #1197 M1).
const code = {
  limit: Number(match('cmd/server/db.go', /func \(db \*DB\) positionEstimateFor\([\s\S]*?\bLIMIT (\d+)`/)),
  maxEdgeKm: Number(match('cmd/server/db.go', /^const EstimateMaxEdgeKm = ([\d.]+)$/m)),
  capKm: Number(match('cmd/server/dagi_postnummer_place.go', /^const observerPostnummerCapKm = ([\d.]+)$/m)),
};

// positionSection is the "## Set your observer's position" section, up to
// its first "### " subsection.
function positionSection(md) {
  const at = md.indexOf("\n## Set your observer's position\n");
  assert.ok(at >= 0, 'no "## Set your observer\'s position" section');
  const rest = md.slice(at + 1);
  const next = rest.search(/\n###? /);
  return next < 0 ? rest : rest.slice(0, next);
}

// estimateParagraph is the paragraph of that section that starts with
// "The **≈** estimate", or fails.
function estimateParagraph() {
  const paras = positionSection(read(GUIDE)).split(/\n{2,}/);
  const p = paras.find((s) => s.startsWith('The **≈** estimate'));
  assert.ok(p, 'no paragraph starting "The **≈** estimate" in the position section');
  return p;
}

console.log('\n📄 #1197 M5 — the owner guide says how an observer\'s estimate is made\n');

test('the server values were read (' + JSON.stringify(code) + ')', () => {
  for (const [k, v] of Object.entries(code)) assert.ok(Number.isFinite(v) && v > 0, k + ' = ' + v);
});

test('the estimator still weights by the edge count and anchors on the strongest', () => {
  const src = read('cmd/server/db.go');
  assert.ok(/const anchor = cands\[0\]|anchor := cands\[0\]/.test(src), 'the strongest candidate is no longer the anchor');
  assert.ok(src.includes('w := estimateWeight(c.Count)'), 'the mean is no longer weighted by the edge count');
});

test('one short paragraph in the position section', () => {
  const p = estimateParagraph();
  assert.ok(!p.includes('\n- ') && !/\n#/.test(p), 'not a single paragraph');
  const words = p.split(/\s+/).filter(Boolean).length;
  // 210: the central København sentence (#1318 review N1) added about 35.
  assert.ok(words <= 210, words + ' words; keep it short');
});

test('how the estimate is made: the strongest neighbours, with the code\'s numbers, weighted', () => {
  const p = estimateParagraph();
  [
    'its ' + code.limit + ' strongest neighbours',
    'a position of their own',
    'hidden',
    code.maxEdgeKm + ' km from the strongest',
    'weighted by the packets heard',
  ].forEach((k) => assert.ok(p.includes(k), 'missing ' + JSON.stringify(k)));
});

test('why the marker sits on the postnummer: a fixed point, never the estimate itself', () => {
  const p = estimateParagraph();
  [
    'a fixed point inside the postnummer',
    'within ' + code.capKm + ' km',
    'no position',
    'never on the estimate itself',
    'pinning a house',
  ].forEach((k) => assert.ok(p.includes(k), 'missing ' + JSON.stringify(k)));
});

// #1318 review N1: "the postnummer the estimate falls in" is not the whole
// story in central København, where placePostnummer swaps a grouped street
// postcode for its group's largest member (dagi_postnummer_place.go). The
// names and codes are the asset's; TestDagiStreetGroupNames pins them.
test('central København: the grouped postnumre, as placePostnummer places them', () => {
  const p = estimateParagraph();
  [
    'named København K, København V or Frederiksberg C count as one area per name',
    'a fixed point inside the largest of them',
    'shown with their lowest code (≈ 1050 København K)',
  ].forEach((k) => assert.ok(p.includes(k), 'missing ' + JSON.stringify(k)));
  assert.ok(read('public/observer-approx.js').includes("return ('≈ ' + String(p.code || '') + ' ' + String(p.name || '')).trim();"),
    'the ≈ label is no longer "≈ <code> <name>"');
  const place = match('cmd/server/dagi_postnummer_place.go', /(func \(idx \*dagiIndex\) placePostnummer\([\s\S]*?\n\})/);
  assert.ok(/if f := &li\.features\[i\]; f\.grouped \{\s*if rep, ok := li\.groupRep\[f\.key\]; ok \{\s*i = rep\s*\}/.test(place),
    'placePostnummer no longer swaps a grouped postcode for its group\'s representative');
  const prep = match('cmd/server/dagi_postnummer_place.go', /(func dagiPreparePlacement\([\s\S]*?\n\})/);
  assert.ok(prep.includes('if li.features[m].areaM2 > li.features[rep].areaM2 {'), 'the representative is no longer the largest member');
});

test('it points to where the neighbours are listed, with labels the UI really shows', () => {
  const p = estimateParagraph();
  ['**Estimated from N neighbours**', '**Position** card', '`#/observers/<id>?section=obs-placement`',
    'km from the marker', '(map.md#estimated-observer-positions)'].forEach((k) => assert.ok(p.includes(k), 'missing ' + JSON.stringify(k)));
  const approx = read('public/observer-approx.js');
  assert.ok(approx.includes("var s = 'Estimated from ' + neighbours(o);"), 'the list summary is no longer "Estimated from N neighbours"');
  assert.ok(approx.includes("' km from the marker'"), 'the rows no longer say "km from the marker"');
  assert.ok(read('public/observer-detail.js').includes("SECTION_IDS['obs-placement'] = 'obs-placement';"), 'no ?section=obs-placement');
  assert.ok(read('public/observer-detail.js').includes("label.textContent = 'Position';"), 'the card is no longer "Position"');
});

test('every relative link in the guide resolves', () => {
  const bad = brokenLinks(GUIDE, read(GUIDE));
  assert.ok(!bad.length, bad.join('; '));
});

test('test-all.sh runs this test', () => {
  assert.ok(/^run test-issue-1197-m5-owner-guide-docs\.js$/m.test(read('test-all.sh')), 'not in test-all.sh');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
