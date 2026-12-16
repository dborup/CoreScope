/**
 * #165 (port of upstream `Kpa-clawbot/CoreScope#2099`, upstream issue 2097) —
 * an ambiguous path hop was shown as a single certain name.
 *
 * Every node on the network shares its 1-byte path prefix with at least one
 * other: measured, 254 prefixes cover all 2043 nodes. HopResolver already marks
 * such a hop `ambiguous` with a populated `conflicts` list, and HopDisplay
 * already renders a warning badge for it. Neither was reaching the packets page,
 * because resolve() takes six parameters and packets.js passed one.
 *
 * Without the observer, `packetIata` is null, so nodeInRegion() never runs, no
 * candidate is flagged `regional`, `globalFallback` stays false, and
 * HopDisplay's badgeCount computes to 0. The whole chain is silent while the
 * data says the name is a guess.
 *
 * These tests pin the chain end to end: resolver output, then the markup
 * HopDisplay produces from it.
 */
'use strict';
const REPO_ROOT = __dirname;
const fs = require('fs');
const vm = require('vm');

function load(file, extra) {
  const sandbox = Object.assign({
    window: {}, document: { addEventListener() {}, getElementById: () => null, querySelector: () => null, createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {} }), body: { appendChild() {}, removeChild() {} } },
    console, Math, Object, Array, Number, Date, Map, Set, JSON, String, Boolean,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout,
  }, extra || {});
  vm.createContext(sandbox);
  // #1303 M4: file may be a list (hop-resolver.js needs geo-distance.js).
  [].concat(file).forEach((f) => vm.runInContext(fs.readFileSync(REPO_ROOT + '/public/' + f, 'utf8'), sandbox));
  return sandbox;
}

const rs = load(['geo-distance.js', 'hop-resolver.js']);
const HopResolver = rs.window.HopResolver;
const ds = load('hop-display.js');
const HopDisplay = ds.window.HopDisplay;

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  PASS  ' + msg); }
  else { failed++; console.log('  FAIL  ' + msg); }
}

// Three nodes share the 1-byte prefix "ef", as nine real ones do today. Two sit
// near the observer, one is 130 km away.
const near1 = { public_key: 'ef0069c0aa', name: 'NEAR-ONE', role: 'repeater', lat: 51.08, lon: 3.78 };
const near2 = { public_key: 'ef86f6a5bb', name: 'NEAR-TWO', role: 'repeater', lat: 51.15, lon: 3.70 };
const far   = { public_key: 'efbf0eeacc', name: 'FAR-AWAY', role: 'repeater', lat: 50.87, lon: 5.52 };
const other = { public_key: 'e7aaaaaadd', name: 'NEXT-HOP', role: 'repeater', lat: 51.10, lon: 3.80 };
const NODES = [near1, near2, far, other];

// The observer that heard the packet, and its IATA centre.
const OBSERVER_ID = 'A943DC76B109';
const IATA = 'OST';

console.log('\n=== #2097: the resolver marks an ambiguous hop ===');

HopResolver.init(NODES, {
  observers: [{ id: OBSERVER_ID, iata: IATA }],
  iataCoords: { [IATA]: { lat: 51.23, lon: 2.92 } },
});

{
  const r = HopResolver.resolve(['ef']);
  const e = r['ef'];
  assert(e && e.ambiguous === true, 'three candidates for "ef" are reported as ambiguous');
  assert(e && Array.isArray(e.conflicts) && e.conflicts.length === 3, 'all three candidates are listed in conflicts');
}

console.log('\n=== #2097: HopDisplay renders a badge only when the count survives ===');

{
  // This is the regression itself: resolve() without the observer produces
  // conflicts that carry no regional flag, and HopDisplay then computes
  // badgeCount = 0 and renders nothing.
  const noCtx = HopResolver.resolve(['ef'])['ef'];
  const withCtx = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];

  const flaggedNo = (noCtx.conflicts || []).filter(c => c.regional).length;
  const flaggedYes = (withCtx.conflicts || []).filter(c => c.regional).length;
  assert(flaggedYes > flaggedNo,
    `observer context flags regional candidates (${flaggedNo} without, ${flaggedYes} with)`);

  const html = HopDisplay.renderHop('ef', withCtx, {});
  assert(/hop-conflict-btn/.test(html),
    'a hop with several regional candidates renders the conflict badge');
  assert(/ph-warning/.test(html), 'the badge carries a warning icon, not colour alone');
  assert(/data-conflict=/.test(html), 'the badge carries the candidate list for the popover');
}

{
  // A hop with exactly one candidate must stay clean: the badge has to mean
  // something, and 2-byte hops are unique 98.5% of the time.
  const one = HopResolver.resolve(['e7aa'], null, null, null, null, OBSERVER_ID)['e7aa'];
  const html = HopDisplay.renderHop('e7aa', one, {});
  assert(!/hop-conflict-btn/.test(html), 'an unambiguous hop renders no badge');
  assert(/NEXT-HOP/.test(html), 'an unambiguous hop still shows its name');
}

{
  // Geography must actually narrow the field: the node 130 km outside the
  // observer's region should not be the one presented as the answer.
  const withCtx = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];
  assert(withCtx.name !== 'FAR-AWAY',
    'the candidate outside the observer region is not the one displayed (got ' + withCtx.name + ')');
}


console.log('\n=== #408: packets.js resolves only global singleton guesses without borrowed receiver context ===');

{
  // Structural guard. The resolver and the display could always report the
  // ambiguity; the regression was one caller dropping five of six arguments,
  // and nothing failed when it did.
  const src = fs.readFileSync(REPO_ROOT + '/public/packets.js', 'utf8');

  const bare = src.match(/HopResolver\.resolve\(\s*[A-Za-z_$][\w$]*\s*\)/g) || [];
  assert(bare.length === 0,
    'no HopResolver.resolve() call passes the hops alone'
    + (bare.length ? ': ' + bare.join(', ') : ''));

  assert(/const HOP_CACHE_MAX\s*=\s*50000/.test(src),
    'the shared global guess cache retains its explicit bound');
  assert(/async function resolveHopsForPackets\(/.test(src),
    'multi-packet call sites prepare the bounded heuristic job');

  // renderHop reads the per-observer key; something has to write it.
  // #165: the cache is a bounded Map written through hopCacheSet().
  assert(/hopCacheSet\(h, entry\)/.test(src),
    'resolveHops writes only global prefix keys');
}

console.log('\n=== #2097: a badge belongs to the pill on its left ===');

{
  // The badge is a sibling after the pill, so in "A [8] -> B [6]" a reader
  // cannot tell which name the 8 qualifies. Pill and badge must render as one
  // unbreakable group, with the arrow clearly outside it.
  const withCtx = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];
  const html = HopDisplay.renderHop('ef', withCtx, {});
  assert(/class="hop-group"/.test(html), 'pill and badge are wrapped in one group');
  const m = html.match(/<span class="hop-group">([\s\S]*)<\/span>$/);
  assert(m && /hop-link/.test(m[1]) && /hop-conflict-btn/.test(m[1]),
    'the group contains both the pill and its badge');
}

{
  // An unambiguous hop needs no wrapper: the group exists to tie a badge to its
  // pill, and wrapping every hop would change layout for nothing.
  const one = HopResolver.resolve(['e7aa'], null, null, null, null, OBSERVER_ID)['e7aa'];
  const html = HopDisplay.renderHop('e7aa', one, {});
  assert(!/hop-group/.test(html), 'a hop with no badge is not wrapped');
}

{
  // The packets list wants the names without a badge on every hop.
  const withCtx = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];
  const plain = HopDisplay.renderHop('ef', withCtx, { badge: false });
  assert(!/hop-conflict-btn/.test(plain), 'badge:false suppresses the badge');
  assert(/hop-ambiguous/.test(plain),
    'the hop keeps its ambiguous class, so CSS can still mark it');
  assert(/NEAR-|FAR-/.test(plain), 'the name is still rendered');
}

{
  // #165 — nodes.js marks the selected hop. It used to patch the first
  // class="" of the returned HTML, which is the .hop-group wrapper once the
  // hop has a badge, so the marker missed the pill.
  const withCtx = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];
  const html = HopDisplay.renderHop('ef', withCtx, { className: 'hop-current' });
  assert(/^<span class="hop-group"><a class="hop [^"]*\bhop-current\b[^"]*"/.test(html),
    'className is applied to the pill inside the group, not to the wrapper');
  const nodesSrc = fs.readFileSync(REPO_ROOT + '/public/nodes.js', 'utf8');
  assert(!/replace\('class="', 'class="hop-current /.test(nodesSrc),
    'nodes.js no longer patches the first class attribute of HopDisplay output');
}

console.log('\n=== #2097: the list summarises, the detail pane does not ===');

{
  const src = fs.readFileSync(REPO_ROOT + '/public/packets.js', 'utf8');
  assert(/function renderPath\(hops, observerId, opts\)/.test(src),
    'renderPath takes an options object');
  assert(/summary: true/.test(src),
    'at least one call site asks for the summarised form');
  // #598 — the detail call also carries `entries` (the inferred hops) now. It
  // still must not carry `summary`, which is what drops the per-hop badges.
  const detailCall = src.match(/renderPath\(pathHops, effectivePkt\.observer_id, \{([^}]*)\}\)/);
  assert(detailCall, 'detail passes its selected observation to renderPath');
  assert(/packet: effectivePkt/.test(detailCall[1]),
    'detail passes the selected observation as the canonical-path owner');
  assert(!/summary/.test(detailCall[1]),
    'detail passes no summary flag, preserving per-hop badges');
  assert(/hop-path-warn/.test(src),
    'the summarised form emits a single per-path indicator');
  // Upstream 2557894d: .path-hops clips at its edge. Trailing the hops, the
  // indicator was what got clipped, so it leads the path, and the +N popover
  // leaves it out of the hop list.
  assert(/return warn \+ body;/.test(src),
    'the indicator leads the path, so the edge clips hops, never the indicator');
  const seg = (src.match(/function _pathPopoverHtml\(host\) \{[\s\S]*?\n  \}/) || [''])[0];
  assert(/hop-path-warn/.test(seg),
    'the +N popover leaves the indicator out of the hop list');
}

console.log('\n=== #2097: the observer position anchors the pick ===');

{
  // Measured on the live deployment: 0 of 42 observers have their IATA code in
  // /api/iata-coords, so nodeInRegion() always returns null and the 300 km
  // filter narrows nothing. 27 of 42 do carry their own lat/lon, and resolve()
  // already accepts them as the backward anchor for pickByAffinity.
  //
  // FAR-AWAY is listed first on purpose: with no anchor the resolver has no
  // context and keeps candidate order, which is the shape of the live bug.
  const far   = { public_key: 'efbf0eeacc', name: 'FAR-AWAY', role: 'repeater', lat: 50.87, lon: 5.52 };
  const near1 = { public_key: 'ef0069c0aa', name: 'NEAR-ONE', role: 'repeater', lat: 51.08, lon: 3.78 };
  const near2 = { public_key: 'ef86f6a5bb', name: 'NEAR-TWO', role: 'repeater', lat: 51.15, lon: 3.70 };
  HopResolver.init([far, near1, near2], {
    observers: [{ id: OBSERVER_ID, iata: IATA }],
    iataCoords: {},   // deliberately empty: this is the live state
  });

  const OBS_LAT = 51.21, OBS_LON = 3.44;   // the observer that heard it

  const without = HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'];
  const withPos = HopResolver.resolve(['ef'], null, null, OBS_LAT, OBS_LON, OBSERVER_ID)['ef'];

  assert(without.name === 'FAR-AWAY',
    'without an anchor the resolver keeps candidate order (got ' + without.name + ')');
  assert(withPos.name !== 'FAR-AWAY',
    'the observer position rules out the distant candidate (got ' + withPos.name + ')');
  assert(withPos.ambiguous === true,
    'it is still reported as ambiguous: a better pick is not a certain one');
  assert((withPos.conflicts || []).length === 3,
    'every candidate is still listed for the reader');
}

{
  const src = fs.readFileSync(REPO_ROOT + '/public/packets.js', 'utf8');
  assert(/HopResolver\.resolve\(\[h\], null, null, null, null, null\)/.test(src),
    'resolveHops does not infer receiver hints from pooled API prefixes');
  const withId = src.match(/HopResolver\.resolve\([^)]*observer_id[^)]*\)/g) || [];
  assert(withId.length === 0,
    'no packet-page call treats an API observer id as route provenance: ' + withId.join(' | '));
  assert(/function observerPosition\(/.test(src),
    'the existing strict coordinate helper remains available without conferring route evidence');
}

console.log('\n=== PR #185 review F6: one badge rule for the detail and the list ===');

{
  assert(typeof HopDisplay.conflictBadgeCount === 'function', 'HopDisplay exposes conflictBadgeCount');
  const cases = [
    HopResolver.resolve(['ef'], null, null, null, null, OBSERVER_ID)['ef'],
    HopResolver.resolve(['ef'])['ef'],
    HopResolver.resolve(['e7aa'], null, null, null, null, OBSERVER_ID)['e7aa'],
    { name: 'X', ambiguous: true, conflicts: [{ regional: true }], globalFallback: false },
    { name: 'Y', ambiguous: true, conflicts: [{}, {}, {}], globalFallback: true },
    { name: 'Z', ambiguous: true, conflicts: [{}, {}], globalFallback: false },
    null,
  ];
  const agree = cases.every(e => {
    const n = typeof HopDisplay.conflictBadgeCount === 'function' ? HopDisplay.conflictBadgeCount(e) : NaN;
    return (n > 1) === /hop-conflict-btn/.test(HopDisplay.renderHop('ef', e, {}));
  });
  assert(agree, 'conflictBadgeCount(entry) > 1 exactly when renderHop draws the conflict badge');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
