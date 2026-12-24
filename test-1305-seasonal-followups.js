/* test-1305-seasonal-followups.js
 * #1305: review follow-ups to the Live seasonal overlay (#1299), tested
 * through the real code path a packet takes in live.js.
 *
 * The harness runs live.js's own renderPacketTree, resolveHopPositions,
 * chainOnHop, animatePath, seasonalFrameBus and startSeasonal (cut out of
 * the file by name, nothing copied) with the real public/live-seasonal.js,
 * in a vm sandbox. Hop resolution, the 1-byte hop filter, the feed, the
 * canvas line drawing and the Leaflet map are fakes. Each route entry
 * counts the reads and writes of its `seq` (the route position that only
 * Santa's longestHop reads), so the work done for Santa per packet group
 * is counted, not timed.
 *
 *   N2: while a sleigh flies or the gap runs, a packet group with a long
 *       hop costs no longest-hop pass.
 *   N3: with the master switch off (the default), and while Santa cannot
 *       fly, resolveHopPositions numbers no route entry: no extra work per
 *       packet.
 *   N5: near animatePath's concurrency cap, the sleigh only takes a packet
 *       whose long-hop path k will still get a slot after paths 0..k-1.
 *   N6: in Matrix mode each sleigh leg takes as long as live.js's own
 *       drawMatrixLine leg (run here with a fake clock), at 1x and in a
 *       2x replay; outside it, the packet dot's leg.
 *   N4: every --seasonal-* colour of style.css is in the customizer's
 *       THEME_CSS_MAP (the real customize-v2.js in tests/customizer-
 *       sandbox.js), outside preset detection, in its own Theme tab group,
 *       and an override reaches the page in light and dark.
 *
 * Runs via: node test-1305-seasonal-followups.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n    ')); }
}
function section(t) { console.log('\n' + t); }

const LIVE = fs.readFileSync(path.join(__dirname, 'public/live.js'), 'utf8');
const SEASONAL = fs.readFileSync(path.join(__dirname, 'public/live-seasonal.js'), 'utf8');

// liveFn: one top-level function of live.js's IIFE, by name (as in
// test-1055-live-dagi.js).
function liveFn(name) {
  const re = new RegExp('\\n  (?:async )?function ' + name + '\\(');
  const m = re.exec(LIVE);
  assert.ok(m, 'live.js has no function ' + name);
  const rest = LIVE.slice(m.index + 1);
  const next = /\n  (?:async )?function \w+\(|\n  \/\/ ===|\n  window\._live/.exec(rest.slice(10));
  return (next ? rest.slice(0, next.index + 10) : rest) + '\n';
}
// liveConst: a numeric `const NAME = n;` at the top of live.js's IIFE.
function liveConst(name) {
  const m = new RegExp('\\n  const ' + name + ' = (\\d+);').exec(LIVE);
  assert.ok(m, 'live.js has no const ' + name);
  return Number(m[1]);
}

// Node positions (lat, lng). A-B and B-C are short (~11 km); C-D is long
// (2 deg of longitude at lat 55, ~128 km); E-F is long and apart.
const POS = {
  AA: [55.0, 10.0], BB: [55.1, 10.0], CC: [55.2, 10.0], DD: [55.2, 12.0],
  EE: [56.0, 9.0], FF: [56.0, 11.0], GG: [56.1, 11.0],
};

function harness(opts) {
  opts = opts || {};
  const count = { seqReads: 0, seqWrites: 0 };
  let clock = 1e9, rafSeq = 0, timerSeq = 0;
  const frames = new Map(), timers = new Map();
  const legs = []; // drawAnimatedLine calls not yet completed
  // entry: a resolved hop whose `seq` counts its reads and writes.
  function entry(hop) {
    const e = { key: hop, pos: POS[hop].slice(), name: hop, known: true };
    let seq;
    Object.defineProperty(e, 'seq', {
      enumerable: true, configurable: true,
      get() { count.seqReads++; return seq; },
      set(v) { count.seqWrites++; seq = v; },
    });
    return e;
  }
  const el = () => ({ style: {}, textContent: '', className: '', children: [], attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(c) { this.children.push(c); return c; } });
  const panes = {};
  const layers = new Set();
  const ll = (x) => (Array.isArray(x) ? { lat: x[0], lng: x[1] } : x);
  const pt = (x) => (Array.isArray(x) ? { x: x[0], y: x[1] } : x);
  // 100 px per degree, y down.
  const map = {
    getZoom: () => 7,
    project(x) { x = ll(x); return { x: x.lng * 100, y: -x.lat * 100 }; },
    unproject(p) { p = pt(p); return { lat: -p.y / 100, lng: p.x / 100 }; },
    latLngToContainerPoint(x) { x = ll(x); return { x: x.lng * 100, y: (60 - x.lat) * 100 }; },
    getPane(n) { return panes[n]; },
    createPane(n) { panes[n] = { style: {} }; return panes[n]; },
    removeLayer(m) { layers.delete(m); },
  };
  const L = {
    divIcon(o) { return o; },
    marker(p, o) {
      const m = { ll: p, o, addTo() { layers.add(m); return m; }, setLatLng(q) { m.ll = q; } };
      return m;
    },
  };
  const ctx = {
    console, Object, Array, Math, Number, String, JSON, Map, Set, Date, isFinite, isNaN,
    performance: { now: () => clock },
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, at: clock + ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { const id = ++rafSeq; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { frames.delete(id); },
    document: { hidden: false, createElement: el, createElementNS: (_ns, t) => el(t), getElementById: () => el() },
    map, L,
    // renderPacketTree's filters, all passing (a replay skips the feed).
    VCR: { mode: 'LIVE', speed: 1 },
    multibyteOnly: false, showOnlyFavorites: false, nodeFilterKeys: [], followArmed: false,
    PAYLOAD_ICONS: {}, TYPE_COLORS: {}, nodeMarkers: {}, nodeData: {}, observerIataMap: {},
    isScopedHidden: () => false, mineMatchFor: () => null, mineActive: () => false,
    passesLiveMemberFilters: () => true, scopeColorFor: () => null,
    addRainDrop() {}, pulseNode() {}, drawDashedPath() {}, registerClickablePath() {},
    highlightForeign: false, foreignPathColor: () => '#000',
    getParsedPath: (p) => JSON.parse(p.path_json),
    oneByteHopsMode: () => 'show',
    applyOneByteHopsMode: (hops, rp) => ({ hops, resolvedPath: rp, hidden: 0 }),
    resolveHopEntries: (hops) => hops.map(entry),
    isUncertainSegment: () => false,
    showGhostHops: false,
    // animatePath's state; drawAnimatedLine is the canvas engine's entry.
    animLayer: {}, pathsLayer: {}, activeGhosts: [], isAnimating: false,
    activeAnims: opts.activeAnims || 0,
    MAX_CONCURRENT_ANIMS: liveConst('MAX_CONCURRENT_ANIMS'),
    drawAnimatedLine: (from, to, color, onComplete) => { legs.push(onComplete); },
    matrixMode: !!opts.matrixMode,
    seasonal: null, seasonalSnow: null, seasonalFrames: null,
  };
  Object.assign(ctx, matrixConsts());
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SEASONAL, ctx, { filename: 'public/live-seasonal.js' });
  for (const fn of ['renderPacketTree', 'resolveHopPositions', 'chainOnHop', 'animatePath', 'seasonalFrameBus', 'animSpeed', 'startSeasonal']) {
    vm.runInContext(liveFn(fn), ctx, { filename: 'public/live.js#' + fn });
  }
  const h = {
    ctx, count, legs, layers,
    S: ctx.LiveSeasonal,
    now: () => clock,
    // startSanta: live.js's startSeasonal with the operator's config.
    startSanta(cfg) { ctx.startSeasonal(ctx.LiveSeasonal.resolveConfig(Object.assign({ enabled: true }, cfg))); },
    santa: () => ctx.seasonal,
    flying: () => !!(ctx.seasonal && ctx.seasonal.santaFlying()),
    // send: one packet group, one observation per route (hop names).
    send(...routes) {
      ctx.renderPacketTree(routes.map((r, i) => ({
        hash: 'h' + i, raw: '00', path_json: JSON.stringify(r),
        decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: {}, path: { hops: r } },
      })), true);
    },
    // sendFallback: one observation whose own path resolves to one node,
    // so renderPacketTree falls back to the decoded path.
    sendFallback(obsRoute, decodedRoute) {
      ctx.renderPacketTree([{
        hash: 'hf', raw: '00', path_json: JSON.stringify(obsRoute),
        decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: {}, path: { hops: decodedRoute } },
      }], true);
    },
    // tick: one frame dt ms later, then the timers now due.
    tick(dt) {
      clock += dt;
      const due = [...frames.values()]; frames.clear(); due.forEach((fn) => fn(clock));
      for (const [id, t] of [...timers]) if (t.at <= clock) { timers.delete(id); t.fn(); }
    },
    run(ms) { for (let t = 0; t < ms; t += 16) h.tick(16); },
    // finishPackets: every packet line completes, one 700 ms leg at a time,
    // and the sleigh (if any) lands.
    finishPackets() {
      while (legs.length) { h.run(700); legs.shift()(); }
      h.run(1000);
    },
    resetCounts() { count.seqReads = 0; count.seqWrites = 0; },
  };
  return h;
}

const LONG = ['BB', 'CC', 'DD'];   // B-C short, C-D long
const SHORT = ['AA', 'BB', 'CC'];

section('#1305 N2: no longest-hop pass while Santa cannot fly');

test('a sleigh in the air: 200 more long-hop groups read no route position', () => {
  const h = harness();
  h.startSanta();
  h.send(LONG);
  assert.ok(h.flying(), 'the first long hop sends a sleigh');
  h.resetCounts();
  for (let i = 0; i < 200; i++) h.send(LONG);
  assert.strictEqual(h.count.seqReads, 0, 'longest-hop reads of seq while flying: ' + h.count.seqReads);
});

test('the gap after a flight: 200 long-hop groups read no route position; after it, Santa flies again', () => {
  const h = harness();
  h.startSanta();
  h.send(LONG);
  assert.ok(h.flying());
  h.finishPackets();
  assert.ok(!h.flying(), 'landed');
  h.resetCounts();
  for (let i = 0; i < 200; i++) h.send(LONG);
  assert.strictEqual(h.count.seqReads, 0, 'longest-hop reads of seq during the gap: ' + h.count.seqReads);
  h.finishPackets();
  h.tick(10 * 60000);
  h.resetCounts();
  h.send(LONG);
  assert.ok(h.flying(), 'the gap is over: it flies');
  assert.ok(h.count.seqReads > 0, 'and the route was read to find the long hop');
});

test('ready Santa, short hops only: the route is read and nothing flies', () => {
  const h = harness();
  h.startSanta();
  h.send(SHORT);
  assert.ok(h.count.seqReads > 0, 'the one pass Santa needs');
  assert.ok(!h.flying());
});

section('#1305 N3: no route numbering unless Santa could fly');

test('master switch off: 1000 packet groups write and read no seq', () => {
  const h = harness();
  for (let i = 0; i < 1000; i++) h.send(i % 2 ? LONG : SHORT, ['EE', 'FF', 'GG']);
  assert.strictEqual(h.santa(), null, 'no Santa');
  assert.strictEqual(h.count.seqWrites, 0, 'seq writes with seasonal off: ' + h.count.seqWrites);
  assert.strictEqual(h.count.seqReads, 0);
});

test('a sleigh in the air, then the gap: no seq written', () => {
  const h = harness();
  h.startSanta();
  h.send(LONG);
  assert.ok(h.flying());
  h.resetCounts();
  for (let i = 0; i < 200; i++) h.send(LONG);
  assert.strictEqual(h.count.seqWrites, 0, 'while flying: ' + h.count.seqWrites);
  h.finishPackets();
  h.resetCounts();
  for (let i = 0; i < 200; i++) h.send(LONG);
  assert.strictEqual(h.count.seqWrites, 0, 'during the gap: ' + h.count.seqWrites);
});

test('Santa ready: every entry of every path is numbered, once', () => {
  const h = harness();
  h.startSanta();
  h.send(SHORT, ['CC', 'BB', 'AA']);
  assert.strictEqual(h.count.seqWrites, 6, 'two paths of three entries');
  assert.ok(!h.flying(), 'short hops only');
});

test('the decoded-path fallback is numbered too: its long hop still sends Santa', () => {
  const h = harness();
  h.startSanta();
  h.sendFallback(['AA'], LONG);
  assert.strictEqual(h.count.seqWrites, 4, 'one node of the observation, three of the fallback');
  assert.ok(h.flying(), 'C-D on the fallback route flies');
});

section('#1305 N5: the animation cap and the path that holds the long hop');

const CAP = liveConst('MAX_CONCURRENT_ANIMS');

test('two slots left, long hop in path 2: paths 0 and 1 take them, so no sleigh and no gap used', () => {
  const h = harness({ activeAnims: CAP - 2 });
  h.startSanta();
  h.send(SHORT, ['CC', 'BB', 'AA'], LONG);
  assert.strictEqual(h.ctx.activeAnims, CAP, 'paths 0 and 1 animate; path 2 is past the cap');
  assert.ok(!h.flying(), 'no sleigh for a path that is not drawn');
  assert.strictEqual(h.layers.size, 0);
  h.finishPackets();
  assert.strictEqual(h.ctx.activeAnims, CAP - 2, 'the two animations ended');
  h.send(LONG);
  assert.ok(h.flying(), 'the gap was not used up: the next long hop flies at once');
});

test('two slots left, long hop in path 1: it gets the last slot and the sleigh flies with it', () => {
  const h = harness({ activeAnims: CAP - 2 });
  h.startSanta();
  h.send(SHORT, LONG);
  assert.strictEqual(h.ctx.activeAnims, CAP);
  assert.ok(h.flying());
  assert.strictEqual(h.layers.size, 1, 'shown at the packet\'s first hop');
});

// sleighAt: the sleigh marker's position as [lat, lng].
function sleighAt(h) {
  const m = [...h.layers][0];
  return Array.isArray(m.ll) ? m.ll : [m.ll.lat, m.ll.lng];
}
function assertAt(h, pos, msg) {
  const at = sleighAt(h);
  assert.ok(Math.abs(at[0] - pos[0]) < 1e-9 && Math.abs(at[1] - pos[1]) < 1e-9, msg + ' (at ' + at + ')');
}

test('the sleigh follows the path with the long hop, not path 0', () => {
  const h = harness();
  h.startSanta();
  h.send(SHORT, LONG); // path 0 A-B-C (short), path 1 B-C-D (C-D long)
  assert.ok(h.flying());
  assert.strictEqual(h.legs.length, 2, 'one leg in flight per path');
  h.run(1000);
  assertAt(h, POS.CC, 'first leg B -> C done; it waits at C');
  h.legs.shift()(); // path 0's packet reaches B: its hop 1 starts
  h.run(1000);
  assertAt(h, POS.CC, 'path 0\'s hop must not move the sleigh');
  h.legs.shift()(); // path 1's packet reaches C: C -> D starts
  h.run(1000);
  assertAt(h, POS.DD, 'path 1\'s hop flies it C -> D');
});

test('one slot left, long hop in path 0: it flies; no slot left: nothing', () => {
  const one = harness({ activeAnims: CAP - 1 });
  one.startSanta();
  one.send(LONG, SHORT);
  assert.ok(one.flying() && one.layers.size === 1);
  const none = harness({ activeAnims: CAP });
  none.startSanta();
  none.send(LONG);
  assert.ok(!none.flying());
});

section('#1305 N6: the sleigh keeps the Matrix leg time');

// The constants drawMatrixLine reads, when live.js has them.
function matrixConsts() {
  const out = {};
  const re = /\n  const (MATRIX_LEG_MS|PACKET_LEG_MS) = (\d+);/g;
  let m;
  while ((m = re.exec(LIVE))) out[m[1]] = Number(m[2]);
  return out;
}

// matrixLineMs: when live.js's drawMatrixLine calls onComplete for one leg,
// on 16 ms frames.
function matrixLineMs(vcr) {
  let clock = 0, doneAt = null;
  const frames = [];
  const layer = { addLayer() {}, removeLayer() {} };
  const stub = () => ({ addTo() { return this; }, setLatLngs() {}, setStyle() {}, getElement: () => null });
  const ctx = Object.assign({
    Math, String, performance: { now: () => clock },
    requestAnimationFrame: (fn) => { frames.push(fn); }, setTimeout: () => 0,
    VCR: vcr, animLayer: layer, pathsLayer: layer,
    L: { polyline: stub, marker: stub, divIcon: (o) => o },
  }, matrixConsts());
  vm.createContext(ctx);
  vm.runInContext(liveFn('drawMatrixLine'), ctx, { filename: 'public/live.js#drawMatrixLine' });
  ctx.drawMatrixLine([55.2, 10], [55.2, 12], '#0f0', () => { if (doneAt == null) doneAt = clock; }, '00ff');
  while (doneAt == null && clock < 10000) {
    clock += 16;
    const due = frames.splice(0);
    due.forEach((fn) => fn(clock));
  }
  return doneAt;
}

// sleighLegMs: how long after now the sleigh reaches C, the end of the
// first leg of LONG (B -> C -> D).
function sleighLegMs(h) {
  const target = POS.CC;
  const t0 = h.now();
  for (let i = 0; i < 1000; i++) {
    h.tick(16);
    const m = [...h.layers][0];
    const ll = Array.isArray(m.ll) ? m.ll : [m.ll.lat, m.ll.lng];
    if (Math.abs(ll[0] - target[0]) < 1e-9 && Math.abs(ll[1] - target[1]) < 1e-9) return h.now() - t0;
  }
  return null;
}

for (const vcr of [{ mode: 'LIVE', speed: 1 }, { mode: 'REPLAY', speed: 2 }]) {
  test('Matrix on, ' + vcr.mode + ' ' + vcr.speed + 'x: the sleigh leg ends with the matrix line\'s', () => {
    const line = matrixLineMs(Object.assign({}, vcr));
    assert.ok(line > 0, 'drawMatrixLine completes');
    const h = harness({ matrixMode: true });
    Object.assign(h.ctx.VCR, vcr);
    h.startSanta();
    h.send(LONG);
    assert.ok(h.flying());
    const leg = sleighLegMs(h);
    assert.ok(leg != null && Math.abs(leg - line) <= 32, 'sleigh ' + leg + ' ms vs matrix line ' + line + ' ms');
  });
}

test('Matrix off: the sleigh leg is the packet dot\'s (renderAnimations)', () => {
  const k = matrixConsts();
  assert.strictEqual(k.PACKET_LEG_MS, 660, 'live.js PACKET_LEG_MS');
  assert.ok(/anim\.progress \+= scaledDt \/ PACKET_LEG_MS;/.test(liveFn('renderAnimations')), 'renderAnimations steps the dot by PACKET_LEG_MS');
  const h = harness();
  h.startSanta();
  h.send(LONG);
  const leg = sleighLegMs(h);
  assert.ok(leg != null && Math.abs(leg - k.PACKET_LEG_MS) <= 32, 'sleigh ' + leg + ' ms');
});

test('Matrix switched on mid-flight: the next leg takes the Matrix time', () => {
  const h = harness();
  h.startSanta();
  h.send(LONG);
  const first = sleighLegMs(h);
  h.ctx.matrixMode = true;
  h.legs.shift()(); // the packet reaches C: hop 1 starts C -> D
  const t0 = h.now();
  let at = null;
  for (let i = 0; i < 1000 && at == null; i++) {
    h.tick(16);
    const m = [...h.layers][0];
    if (Math.abs(m.ll[1] - POS.DD[1]) < 1e-9) at = h.now() - t0;
  }
  assert.ok(Math.abs(first - 660) <= 32 && Math.abs(at - matrixLineMs({ mode: 'LIVE', speed: 1 })) <= 32, first + ' then ' + at);
});

section('#1305 N4: the seasonal colours in the customizer');

const STYLE = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
// SEASONAL_VARS: every --seasonal-* variable style.css defines, as
// { themeKey: '--seasonal-x' } with the key in camelCase.
const SEASONAL_VARS = {};
for (const m of STYLE.matchAll(/^\s*(--seasonal-[a-z-]+):/gm)) {
  const key = m[1].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  SEASONAL_VARS[key] = m[1];
}
const loadCust = (theme) => require('./tests/customizer-sandbox').loadCustomizer({ theme });

test('style.css defines the seasonal colours (the sleigh and the snow)', () => {
  assert.deepStrictEqual(Object.values(SEASONAL_VARS).sort(), [
    '--seasonal-antler', '--seasonal-deer', '--seasonal-face', '--seasonal-fur', '--seasonal-nose',
    '--seasonal-rein', '--seasonal-runner', '--seasonal-sleigh', '--seasonal-snow', '--seasonal-snow-edge',
    '--seasonal-suit']);
});

test('THEME_CSS_MAP maps every --seasonal-* variable, outside preset detection', () => {
  const { api } = loadCust();
  for (const [k, v] of Object.entries(SEASONAL_VARS)) assert.strictEqual(api.THEME_CSS_MAP[k], v, k);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(api.SEASONAL_COLOR_KEYS)).sort(), Object.keys(SEASONAL_VARS).sort());
  for (const k of Object.keys(SEASONAL_VARS)) {
    assert.ok(api.THEME_COLOR_KEYS.indexOf(k) === -1, k + ' is in preset detection (no preset defines it)');
  }
});

test('Theme tab: a "Live seasonal" group with a labelled, hinted row per colour', () => {
  const html = loadCust().api.renderTheme();
  const m = html.match(/<details class="cust-seasonal-colors"[\s\S]*?<\/details>/);
  assert.ok(m, 'no cust-seasonal-colors group');
  const n = Object.keys(SEASONAL_VARS).length;
  assert.ok(m[0].includes('(' + n + ' options)'), 'summary counts ' + n);
  for (const k of Object.keys(SEASONAL_VARS)) {
    const row = m[0].split('<div class="cust-color-row">').find((r) => r.includes('data-cv2-field="theme.' + k + '"'));
    assert.ok(row, k + ' row');
    const label = /<label>([^<]*)/.exec(row)[1];
    assert.ok(label && label !== k, k + ' has a label: ' + label);
    assert.ok(/<div class="cust-hint">Live seasonal/.test(row), k + ' has a hint');
  }
  assert.ok(loadCust('dark').api.renderTheme().includes('data-cv2-field="themeDark.seasonalSnow"'), 'dark mode edits themeDark');
});

test('an override reaches the page as its variable: light theme, dark themeDark', () => {
  const light = loadCust();
  light.api.init({});
  light.api.writeOverrides({ theme: { seasonalSuit: '#112233', seasonalSnow: '#223344' }, themeDark: { seasonalSnow: '#445566' } });
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  assert.strictEqual(light.rootStyle._props['--seasonal-suit'], '#112233');
  assert.strictEqual(light.rootStyle._props['--seasonal-snow'], '#223344');
  const dark = loadCust('dark');
  dark.api.init({});
  dark.api.writeOverrides({ theme: { seasonalSnow: '#223344' }, themeDark: { seasonalSnow: '#445566' } });
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  assert.strictEqual(dark.rootStyle._props['--seasonal-snow'], '#445566');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
