/**
 * #1183 M1 — the observer score: 100 minus the deductions of five
 * components (Reporting 30, Position 20, Packets 20, Clock 20, Neighbour
 * reports 10), an Offline observer capped at 30. The real
 * public/observer-score.js runs in a vm sandbox with the real classifiers
 * it reuses: observerHealthStatus (observers.js), positionState
 * (observer-approx.js, #1182) and observerSkewSeverity (roles.js). The
 * sandbox clock is fixed, so every boundary is exact.
 *
 * Every deduction and both sides of every boundary in the #1183 plan §2/§5,
 * the boundary casts (string timestamps, numeric strings, null/undefined),
 * the hostile-name check, the config fallbacks and the 5,000-observer perf
 * assertion.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
class FixedDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
}

function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '', setAttribute() {}, appendChild() {} }),
      head: { appendChild: () => {} },
      body: { appendChild: () => {} },
      getElementById: () => ({ innerHTML: '' }),
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console,
    Date: FixedDate, Math, Array, Object, Number, String, Boolean, RegExp, JSON,
    Promise, Map, Set, Symbol, Error, TypeError,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => Date.now() },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { hash: '#/observers', search: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    navigator: { userAgent: 'node' },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    URL, URLSearchParams, encodeURIComponent, decodeURIComponent,
  };
  ctx.window.location = ctx.location;
  ctx.window.localStorage = ctx.localStorage;
  vm.createContext(ctx);
  return ctx;
}
function load(ctx, file) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

const ctx = makeSandbox();
load(ctx, 'public/roles.js');
load(ctx, 'public/app.js');
ctx.RegionFilter = { init: () => {}, onChange: () => () => {}, offChange: () => {}, getSelected: () => null };
ctx.registerPage = () => {};
ctx.debouncedOnWS = () => () => {};
ctx.offWS = () => {};
ctx.CLIENT_TTL = { observers: 120000 };
ctx.api = () => Promise.resolve({ observers: [] });
ctx.makeColumnsResizable = () => {};
ctx.TableResponsive = { register: () => {} };
ctx.SlideOver = null;
ctx.renderSkewBadge = () => '';
load(ctx, 'public/observer-approx.js');
load(ctx, 'public/observers.js');
load(ctx, 'public/observer-score.js');

const S = ctx.window.ObserverScore;
const MIN = 60000, HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const ago = (ms) => iso(NOW - ms);
const TOL = 30000; // observerHealthStatus's clock-skew tolerance

// A perfect observer: Online, own GPS, packets with the status, nothing on
// the clock, neighbour reports never sent (n/a).
function base(extra) {
  return Object.assign({
    id: 'AABBCCDD', name: 'Obs', last_seen: ago(MIN), last_packet_at: ago(2 * MIN), hasPosition: true,
  }, extra || {});
}
const approxPos = { hasPosition: false, positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxLat: 56.15, approxLon: 10.2 };
const noPos = { hasPosition: false };
const comp = (r, key) => r.components.find(c => c.key === key);
const score = (o, deps) => S.compute(o, deps || {});

console.log('\n=== #1183 M1 observer score ===');

t('ObserverScore is exposed with compute, computeAll, deductions and DEFAULTS', () => {
  assert.ok(S, 'window.ObserverScore');
  for (const f of ['compute', 'computeAll', 'deductions', 'indexCalibrations', 'resolveConfig']) assert.strictEqual(typeof S[f], 'function', f);
  const d = S.DEFAULTS;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(d)), {
    weights: { reporting: 30, position: 20, packets: 20, clock: 20, neighbors: 10 },
    packetGapMinutes: 60, neighborsStaleHours: 48, offlineCap: 30,
  });
});

t('a perfect observer scores 100, five components in a fixed order, no deductions', () => {
  const r = score(base());
  assert.strictEqual(r.score, 100);
  assert.strictEqual(r.capped, false);
  assert.deepStrictEqual([...r.components.map(c => c.key)], ['reporting', 'position', 'packets', 'clock', 'neighbors']);
  assert.deepStrictEqual([...r.components.map(c => c.max)], [30, 20, 20, 20, 10]);
  assert.strictEqual(S.deductions(r).length, 0);
  for (const c of r.components) {
    assert.ok(['ok', 'partial', 'bad', 'na'].includes(c.state), c.key + ' state');
    assert.strictEqual(typeof c.label, 'string');
    assert.strictEqual(typeof c.detail, 'string');
    assert.strictEqual(typeof c.help, 'string');
  }
  assert.strictEqual(comp(r, 'clock').state, 'na', 'no calibration, not naive');
  assert.strictEqual(comp(r, 'neighbors').state, 'na', 'never sent');
});

// ── Reporting ──
const ONLINE_MS = 60 * MIN, STALE_MS = 1440 * MIN;
t('Reporting: Online just inside threshold + tolerance costs nothing', () => {
  const r = score(base({ last_seen: ago(ONLINE_MS + TOL - 1) }));
  assert.strictEqual(comp(r, 'reporting').lost, 0);
  assert.strictEqual(r.score, 100);
});
t('Reporting: Stale at the Online threshold + tolerance costs 15 (mutant 1)', () => {
  const r = score(base({ last_seen: ago(ONLINE_MS + TOL), last_packet_at: ago(ONLINE_MS + TOL) }));
  const c = comp(r, 'reporting');
  assert.strictEqual(c.lost, 15);
  assert.strictEqual(c.state, 'partial');
  assert.strictEqual(r.score, 85);
});
t('Reporting: still Stale just inside the Stale threshold + tolerance', () => {
  const r = score(base({ last_seen: ago(STALE_MS + TOL - 1), last_packet_at: ago(STALE_MS + TOL - 1) }));
  assert.strictEqual(comp(r, 'reporting').lost, 15);
});
t('Reporting: Offline at the Stale threshold + tolerance costs 30', () => {
  const r = score(base({ last_seen: ago(STALE_MS + TOL), last_packet_at: ago(STALE_MS + TOL) }));
  const c = comp(r, 'reporting');
  assert.strictEqual(c.lost, 30);
  assert.strictEqual(c.state, 'bad');
});
t('Reporting: no last_seen (Unknown) costs 30', () => {
  for (const v of [null, undefined, '']) {
    const r = score(base({ last_seen: v }));
    const c = comp(r, 'reporting');
    assert.strictEqual(c.lost, 30, String(v));
    assert.strictEqual(c.label, 'No status received', String(v));
    assert.strictEqual(c.detail, 'Status: Unknown', String(v));
  }
});
t('Reporting follows the operator thresholds (HEALTH_THRESHOLDS), no own classifier', () => {
  const th = ctx.window.HEALTH_THRESHOLDS;
  const saved = th.observerOnlineMs;
  th.observerOnlineMs = 10 * MIN;
  try {
    assert.strictEqual(comp(score(base({ last_seen: ago(11 * MIN) })), 'reporting').lost, 15);
  } finally { th.observerOnlineMs = saved; }
  assert.strictEqual(comp(score(base({ last_seen: ago(11 * MIN) })), 'reporting').lost, 0);
});
t('Reporting: an injected classifier is used', () => {
  const r = score(base(), { classify: () => ({ label: 'Stale' }) });
  assert.strictEqual(comp(r, 'reporting').lost, 15);
});

// ── Position ──
t('Position: own GPS costs nothing', () => {
  assert.strictEqual(comp(score(base()), 'position').lost, 0);
});
t('Position: estimated postnummer costs 10 of 20 (mutant 7)', () => {
  const c = comp(score(base(approxPos)), 'position');
  assert.strictEqual(c.lost, 10);
  assert.strictEqual(c.state, 'partial');
  assert.strictEqual(c.help, 'position');
});
t('Position: none costs 20', () => {
  const c = comp(score(base(noPos)), 'position');
  assert.strictEqual(c.lost, 20);
  assert.strictEqual(c.state, 'bad');
});
t('Position: estimates switched off by the operator make an approx observer None (-20)', () => {
  const EP = ctx.window.EstimatedPositions;
  const saved = EP.observersEnabled;
  EP.observersEnabled = () => false;
  try { assert.strictEqual(comp(score(base(approxPos)), 'position').lost, 20); }
  finally { EP.observersEnabled = saved; }
});
t('Position: hasPosition must be a real true (a string is None)', () => {
  assert.strictEqual(comp(score(base({ hasPosition: 'true' })), 'position').lost, 20);
});

// ── Packets ──
t('Packets: a gap of exactly 60 min costs nothing (mutant 2)', () => {
  const r = score(base({ last_seen: ago(MIN), last_packet_at: ago(MIN + 60 * MIN) }));
  assert.strictEqual(comp(r, 'packets').lost, 0);
});
t('Packets: a gap of 60 min + 1 s costs 10', () => {
  const c = comp(score(base({ last_seen: ago(MIN), last_packet_at: ago(MIN + 60 * MIN + 1000) })), 'packets');
  assert.strictEqual(c.lost, 10);
  assert.strictEqual(c.state, 'partial');
  assert.ok(/61 min/.test(c.detail), c.detail);
});
t('Packets: a packet newer than the status costs nothing', () => {
  assert.strictEqual(comp(score(base({ last_seen: ago(5 * MIN), last_packet_at: ago(MIN) })), 'packets').lost, 0);
});
t('Packets: status reports but never a packet costs 20', () => {
  for (const v of [null, undefined, '', 'not a date']) {
    const c = comp(score(base({ last_packet_at: v })), 'packets');
    assert.strictEqual(c.lost, 20, String(v));
    assert.strictEqual(c.state, 'bad');
  }
});
t('Packets: n/a when Offline, no double deduction (mutant 3)', () => {
  const r = score(base({ last_seen: ago(2 * STALE_MS), last_packet_at: null }), { config: { offlineCap: 100 } });
  const c = comp(r, 'packets');
  assert.strictEqual(c.state, 'na');
  assert.strictEqual(c.lost, 0);
  assert.strictEqual(r.score, 70);
});
t('Packets: Unknown (no last_seen) is scored like Offline, Packets n/a (nit 1)', () => {
  const r = score(base({ last_seen: null, last_packet_at: null }), { config: { offlineCap: 100 } });
  const c = comp(r, 'packets');
  assert.strictEqual(c.state, 'na');
  assert.strictEqual(c.lost, 0);
  assert.strictEqual(r.score, 70);
});
t('Reporting follows the injected now (nit 3)', () => {
  const o = base({ last_seen: ago(0), last_packet_at: ago(0) });
  const later = NOW + 2 * HOUR; // 2 h past last_seen: Stale at the default 60 min Online threshold
  assert.strictEqual(comp(score(o, { now: NOW }), 'reporting').lost, 0);
  assert.strictEqual(comp(score(o, { now: later }), 'reporting').lost, 15);
});
t('computeAll honours an injected now (review r2 nit 1)', () => {
  const o = base({ last_seen: ago(0), last_packet_at: ago(0) });
  assert.strictEqual(comp(S.computeAll([o], { now: NOW }).get(o.id), 'reporting').lost, 0);
  assert.strictEqual(comp(S.computeAll([o], { now: NOW + 2 * HOUR }).get(o.id), 'reporting').lost, 15);
});
t('Packets: a Stale observer is still scored', () => {
  const r = score(base({ last_seen: ago(2 * HOUR), last_packet_at: null }));
  assert.strictEqual(comp(r, 'packets').lost, 20);
  assert.strictEqual(r.score, 100 - 15 - 20);
});
t('Packets: the gap follows packetGapMinutes', () => {
  const o = base({ last_seen: ago(MIN), last_packet_at: ago(MIN + 11 * MIN) });
  assert.strictEqual(comp(score(o, { config: { packetGapMinutes: 10 } }), 'packets').lost, 10);
  assert.strictEqual(comp(score(o), 'packets').lost, 0);
});

// ── Clock ──
const cal = (offsetSec, samples) => ({ observerID: 'AABBCCDD', offsetSec, samples: samples == null ? 5 : samples });
t('Clock: naive timestamps alone cost 10', () => {
  const c = comp(score(base({ clock_naive: true })), 'clock');
  assert.strictEqual(c.lost, 10);
  assert.strictEqual(c.state, 'partial');
  assert.strictEqual(c.help, 'clock');
});
t('Clock: clock_naive must be a real true', () => {
  assert.strictEqual(comp(score(base({ clock_naive: 'true' })), 'clock').state, 'na');
});
t('Clock: offset 299 s costs nothing, 300 s costs 10', () => {
  assert.strictEqual(comp(score(base(), { calibration: cal(299) }), 'clock').lost, 0);
  assert.strictEqual(comp(score(base(), { calibration: cal(299) }), 'clock').state, 'ok');
  const c = comp(score(base(), { calibration: cal(300) }), 'clock');
  assert.strictEqual(c.lost, 10);
  assert.strictEqual(c.help, 'clock-offset');
});
t('Clock: offset 3599 s costs 10, 3600 s costs 20', () => {
  assert.strictEqual(comp(score(base(), { calibration: cal(3599) }), 'clock').lost, 10);
  assert.strictEqual(comp(score(base(), { calibration: cal(3600) }), 'clock').lost, 20);
});
t('Clock: a negative offset counts by its size', () => {
  assert.strictEqual(comp(score(base(), { calibration: cal(-3600) }), 'clock').lost, 20);
  assert.strictEqual(comp(score(base(), { calibration: cal(-300) }), 'clock').lost, 10);
});
t('Clock: naive plus a critical offset is capped at 20 (mutant 5)', () => {
  const r = score(base({ clock_naive: true }), { calibration: cal(7200) });
  assert.strictEqual(comp(r, 'clock').lost, 20);
  assert.strictEqual(comp(r, 'clock').state, 'bad');
  assert.strictEqual(r.score, 80);
});
t('Clock: naive plus a warning offset costs 20', () => {
  assert.strictEqual(comp(score(base({ clock_naive: true }), { calibration: cal(400) }), 'clock').lost, 20);
});
t('Clock: offsetSec as a numeric string is cast', () => {
  assert.strictEqual(comp(score(base(), { calibration: cal('3600') }), 'clock').lost, 20);
  assert.strictEqual(comp(score(base(), { calibration: { offsetSec: '400', samples: '3' } }), 'clock').lost, 10);
});
t('Clock: zero samples, a non-number offset or null calibration is n/a', () => {
  for (const c of [cal(4000, 0), cal('abc'), cal(null), null, undefined, {}]) {
    assert.strictEqual(comp(score(base(), { calibration: c }), 'clock').state, 'na', JSON.stringify(c));
  }
});

// ── Neighbour reports ──
t('Neighbours: never sent costs nothing (n/a) (mutant 4)', () => {
  for (const v of [null, undefined, '']) {
    const c = comp(score(base({ last_neighbors_report_at: v })), 'neighbors');
    assert.strictEqual(c.state, 'na');
    assert.strictEqual(c.lost, 0);
  }
});
t('Neighbours: 47 h 59 m ago costs nothing', () => {
  const c = comp(score(base({ last_neighbors_report_at: ago(47 * HOUR + 59 * MIN) })), 'neighbors');
  assert.strictEqual(c.lost, 0);
  assert.strictEqual(c.state, 'ok');
});
t('Neighbours: exactly 48 h costs nothing, 48 h + 1 s costs 10', () => {
  assert.strictEqual(comp(score(base({ last_neighbors_report_at: ago(48 * HOUR) })), 'neighbors').lost, 0);
  const c = comp(score(base({ last_neighbors_report_at: ago(48 * HOUR + 1000) })), 'neighbors');
  assert.strictEqual(c.lost, 10);
  assert.strictEqual(c.state, 'bad');
});
t('Neighbours: an epoch-ms number or numeric string is cast', () => {
  assert.strictEqual(comp(score(base({ last_neighbors_report_at: NOW - 49 * HOUR })), 'neighbors').lost, 10);
  assert.strictEqual(comp(score(base({ last_neighbors_report_at: String(NOW - 49 * HOUR) })), 'neighbors').lost, 10);
});
t('Neighbours: uses the injected now', () => {
  const o = base({ last_neighbors_report_at: ago(HOUR) });
  assert.strictEqual(comp(score(o, { now: NOW + 50 * HOUR }), 'neighbors').lost, 10);
});

// ── Offline cap ──
t('Offline is capped at 30, the breakdown is kept (mutant 6)', () => {
  const r = score(base({ last_seen: ago(2 * STALE_MS), last_packet_at: ago(2 * STALE_MS) }));
  assert.strictEqual(r.score, 30);
  assert.strictEqual(r.capped, true);
  assert.strictEqual(comp(r, 'reporting').lost, 30);
  assert.strictEqual(r.components.length, 5);
});
t('Offline below the cap is not raised and not marked capped', () => {
  const r = score(base(Object.assign({ last_seen: null, clock_naive: true }, noPos)), { calibration: cal(4000) });
  assert.strictEqual(r.score, 100 - 30 - 20 - 20);
  assert.strictEqual(r.capped, false);
});
t('The cap follows offlineCap', () => {
  assert.strictEqual(score(base({ last_seen: null }), { config: { offlineCap: 50 } }).score, 50);
});
t('resolveConfig clamps offlineCap to 100 (nit 2)', () => {
  assert.strictEqual(S.resolveConfig({ offlineCap: 500 }).offlineCap, 100);
});
t('A Stale observer is not capped', () => {
  const r = score(base({ last_seen: ago(2 * HOUR), last_packet_at: ago(2 * HOUR) }));
  assert.strictEqual(r.score, 85);
  assert.strictEqual(r.capped, false);
});

// ── Deductions and combinations ──
t('deductions are the components with points lost, largest first', () => {
  const r = score(base(Object.assign({ last_seen: ago(2 * HOUR), last_packet_at: null, clock_naive: true }, approxPos)));
  const d = S.deductions(r);
  assert.deepStrictEqual([...d.map(c => c.key + c.lost)], ['packets20', 'reporting15', 'position10', 'clock10']);
  assert.strictEqual(r.score, 100 - 20 - 15 - 10 - 10);
});
t('every deduction at once never goes below 0', () => {
  const r = score(base(Object.assign({ last_seen: ago(2 * HOUR), last_packet_at: null, clock_naive: true, last_neighbors_report_at: ago(72 * HOUR) }, noPos)), { calibration: cal(9999) });
  assert.strictEqual(r.score, 100 - 15 - 20 - 20 - 20 - 10);
  assert.ok(r.score >= 0);
});

// ── Casts and robustness ──
t('null, undefined and an empty object never throw', () => {
  for (const o of [null, undefined, {}, { id: null }]) {
    const r = score(o);
    assert.strictEqual(typeof r.score, 'number');
    assert.strictEqual(r.components.length, 5);
  }
});
t('a hostile name never reaches a label or detail', () => {
  const HOSTILE = '<img src=x onerror=alert(1)>';
  const r = score(base(Object.assign({ name: HOSTILE, id: HOSTILE, last_packet_at: null, last_neighbors_report_at: ago(72 * HOUR) }, approxPos)), { calibration: cal(4000) });
  const text = JSON.stringify(r);
  assert.ok(!text.includes('<'), 'no markup in the result: ' + text);
  assert.ok(!text.includes('onerror'));
});

// ── Config ──
t('resolveConfig: missing → defaults; partial → the rest from the defaults', () => {
  const d = JSON.parse(JSON.stringify(S.DEFAULTS));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S.resolveConfig(null))), d);
  const p = S.resolveConfig({ packetGapMinutes: 30 });
  assert.strictEqual(p.packetGapMinutes, 30);
  assert.strictEqual(p.offlineCap, 30);
  assert.strictEqual(p.weights.reporting, 30);
});
t('resolveConfig: a bad number takes that default', () => {
  const p = S.resolveConfig({ packetGapMinutes: -1, offlineCap: 'x', weights: { reporting: NaN } });
  assert.strictEqual(p.packetGapMinutes, 60);
  assert.strictEqual(p.offlineCap, 30);
  assert.strictEqual(p.weights.reporting, 30);
});
t('the server config (window.OBSERVER_SCORE_CONFIG) is used when none is injected', () => {
  ctx.window.OBSERVER_SCORE_CONFIG = { weights: { reporting: 40, position: 10, packets: 20, clock: 20, neighbors: 10 }, packetGapMinutes: 60, neighborsStaleHours: 48, offlineCap: 30 };
  try {
    const r = score(base(Object.assign({ last_seen: ago(2 * HOUR), last_packet_at: ago(2 * HOUR) }, noPos)));
    assert.strictEqual(comp(r, 'reporting').max, 40);
    assert.strictEqual(comp(r, 'reporting').lost, 20);
    assert.strictEqual(comp(r, 'position').lost, 10);
    assert.strictEqual(r.score, 70);
  } finally { delete ctx.window.OBSERVER_SCORE_CONFIG; }
});
t('roles.js stores cfg.observerScore from /api/config/client', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/roles.js'), 'utf8');
  assert.ok(/window\.OBSERVER_SCORE_CONFIG\s*=\s*cfg\.observerScore/.test(src), 'roles.js must keep cfg.observerScore');
});
t('index.html loads observer-score.js after roles.js and observer-approx.js', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const at = (f) => html.indexOf('src="' + f + '?v=__BUST__"');
  assert.ok(at('observer-score.js') > 0, 'script tag');
  assert.ok(at('observer-score.js') > at('roles.js') && at('observer-score.js') > at('observer-approx.js'));
});

// ── computeAll and the calibration index ──
t('computeAll: one result per observer, the calibration matched by id in any case (mutant 8)', () => {
  const list = [base({ id: 'AABBCCDD' }), base({ id: 'EEFF0011' }), base({ id: 'ff001122' })];
  const cals = [{ observerID: 'aabbccdd', offsetSec: 4000, samples: 3 }, { observerID: 'EEFF0011', offsetSec: 400, samples: 3 }, { observerID: 'FF001122', offsetSec: 4000, samples: 3 }];
  const m = S.computeAll(list, { calibrations: cals });
  assert.strictEqual(m.size, 3);
  assert.strictEqual(m.get('AABBCCDD').score, 80);
  assert.strictEqual(m.get('EEFF0011').score, 90);
  assert.strictEqual(m.get('ff001122').score, 80);
});
t('computeAll: a missing or failed calibration list makes Clock n/a', () => {
  for (const cals of [null, undefined, [], {}, [null, { observerID: null }]]) {
    const m = S.computeAll([base()], { calibrations: cals });
    assert.strictEqual(comp(m.get('AABBCCDD'), 'clock').state, 'na');
  }
});
t('computeAll: a null list or rows without an id are skipped', () => {
  assert.strictEqual(S.computeAll(null, {}).size, 0);
  assert.strictEqual(S.computeAll([null, {}, base()], {}).size, 1);
});

// ── Performance ──
// #1854: computeAll must be linear. The clock check below failed on a
// loaded machine at 20 ms, and at 250 ms it lets a cheap quadratic through
// (a findIndex per observer, about 86 ms). So the work is counted. Both
// lists are Proxies that count their element reads, every calibration
// counts its property reads, and during the call the sandbox's Map counts
// its lookups. Each list element may be read at most twice (headroom for a
// second pass), each calibration's properties at most 8 times (observerID
// for the index, then Clock reads samples and offsetSec for its observer),
// and each observer's calibration is found by one or two Map lookups (the
// index indexCalibrations documents). A scan of the calibrations per
// observer (a loop, find or findIndex) reads about half the list per
// observer; a scan of a copy (say a key array and indexOf) skips the Map
// lookup. Both fail on the first run, on any machine.
function perfList() {
  const list = [], cals = [];
  for (let i = 0; i < 5000; i++) {
    const id = i.toString(16).padStart(8, '0').toUpperCase();
    const o = base({ id, last_seen: ago((i % 50) * HOUR), last_packet_at: i % 7 ? ago((i % 50) * HOUR + (i % 90) * MIN) : null, clock_naive: i % 11 === 0, last_neighbors_report_at: i % 3 ? ago((i % 80) * HOUR) : null });
    if (i % 4 === 1) Object.assign(o, approxPos);
    if (i % 4 === 2) Object.assign(o, noPos);
    list.push(o);
    if (i % 2) cals.push({ observerID: id, offsetSec: (i % 5000) - 2500, samples: 3 });
  }
  return { list, cals };
}
// A Proxy over an array that counts reads of its elements (index keys).
function countedArray(arr, counts, key) {
  return new Proxy(arr, { get(a, k) { if (typeof k === 'string' && /^\d+$/.test(k)) counts[key]++; return a[k]; } });
}
t('computeAll is linear: 5,000 observers, list elements read at most twice, a calibration\'s properties at most 8 times, 1–2 Map lookups per observer', () => {
  const { list, cals } = perfList();
  const counts = { obs: 0, cal: 0, calProps: 0, lookups: 0 };
  const calObjs = cals.map(c => new Proxy(c, { get(o, k) { counts.calProps++; return o[k]; } }));
  const SandboxMap = ctx.Map;
  ctx.Map = class CountingMap extends SandboxMap { get(k) { counts.lookups++; return super.get(k); } };
  let m;
  try {
    m = S.computeAll(countedArray(list, counts, 'obs'), { calibrations: countedArray(calObjs, counts, 'cal'), now: NOW });
  } finally {
    ctx.Map = SandboxMap;
  }
  const msg = list.length + ' observers: ' + counts.obs + ' element reads, ' + counts.lookups + ' Map lookups; ' + cals.length + ' calibrations: ' + counts.cal + ' element reads, ' + counts.calProps + ' property reads';
  console.log('    ' + msg);
  assert.strictEqual(m.size, 5000);
  // The counters see the work: every calibration is indexed, and an
  // observer with a calibration gets a Clock state from it.
  assert.ok(counts.obs >= list.length && counts.cal >= cals.length && counts.calProps >= cals.length, 'counters not reached: ' + msg);
  assert.notStrictEqual(comp(m.get(list[1].id), 'clock').state, 'na', msg);
  assert.ok(counts.obs <= 2 * list.length, msg);
  assert.ok(counts.cal <= 2 * cals.length, msg);
  assert.ok(counts.calProps <= 8 * cals.length, msg);
  assert.ok(counts.lookups >= list.length && counts.lookups <= 2 * list.length, msg);
});

// A loose clock check stays as a second guard: about 13–20 ms for 5,000
// observers on a dev machine, 25 ms on GitHub's runner, 30–60 ms on a
// loaded one. The full quadratic (a loop over the calibrations per
// observer) takes about 1,100 ms; cheaper quadratics are the count's job.
const PERF_BUDGET_MS = 250;
t('perf: 5,000 observers scored in under ' + PERF_BUDGET_MS + ' ms (median of 5, real classifiers)', () => {
  const { list, cals } = perfList();
  S.computeAll(list, { calibrations: cals }); // warm-up
  const times = [];
  for (let k = 0; k < 5; k++) {
    const t0 = process.hrtime.bigint();
    const m = S.computeAll(list, { calibrations: cals, now: NOW });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.strictEqual(m.size, 5000);
  }
  times.sort((a, b) => a - b);
  console.log('    5,000 observers: median ' + times[2].toFixed(2) + ' ms (runs ' + times.map(x => x.toFixed(2)).join(', ') + ')');
  assert.ok(times[2] < PERF_BUDGET_MS, 'median ' + times[2].toFixed(2) + ' ms, budget ' + PERF_BUDGET_MS + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
