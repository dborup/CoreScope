/* Unit tests for public/recommended-adverts.js (#1076 M1): does a repeater
 * follow the recommended advert settings (config.json
 * nodes.recommendedAdverts, e.g. meshguide.dk)? Loads the real file in a vm
 * context; the verdict is a pure function of the advertIntervals estimate the
 * card already has.
 * Run: node test-recommended-adverts.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = { window: {}, console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'recommended-adverts.js'), 'utf8'), ctx, { filename: 'recommended-adverts.js' });
const RA = ctx.window.RecommendedAdverts;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// The /api/config/client block as the server resolves it (today's meshguide.dk values).
const CFG = { enabled: true, zeroHopIntervalMinutes: 0, floodIntervalHours: 66, minObservations: 3, tolerancePercent: 10, sourceName: 'meshguide.dk', sourceUrl: 'https://meshguide.dk/#/defaults' };
const cfg = extra => RA.config(Object.assign({}, CFG, extra || {}));
const H = 3600;
const est = (interval_s, samples) => ({ status: 'estimated', interval_s, samples, confidence: 'high' });
const NONE = { status: 'none_observed', interval_s: null, samples: 0 };
const iv = (flood, zero_hop) => ({ window: 20, flood, zero_hop });
// The route-mask backfill is done: the flood / zero-hop split is final.
const DONE = { status: 'complete' };
const line = (v, key) => v.lines.find(l => l.key === key);
// Plain JSON copies: vm-context objects fail deepStrictEqual's prototype check.
const plain = v => JSON.parse(JSON.stringify(v));

console.log('\n=== recommended-adverts.js: config ===');

test('config: null for absent, off or malformed blocks', () => {
  for (const raw of [undefined, null, {}, { enabled: false }, { enabled: 'true' }, { enabled: 1 }, 'x', []]) {
    assert.strictEqual(RA.config(raw), null, JSON.stringify(raw));
  }
});

test('config: only the JSON true switches it on, even with every value present', () => {
  for (const enabled of [1, 'true', 'yes', {}]) assert.strictEqual(RA.config(Object.assign({}, CFG, { enabled })), null, JSON.stringify(enabled));
  assert.ok(RA.config(CFG));
});

test('config: casts the server values at the boundary', () => {
  assert.deepStrictEqual(plain(RA.config({ enabled: true, zeroHopIntervalMinutes: '120', floodIntervalHours: 48, minObservations: 5, tolerancePercent: 15, sourceName: 'Guide', sourceUrl: 'https://guide.example/x' })),
    { zeroHopIntervalMinutes: 120, floodIntervalHours: 48, floodIntervalMinHours: 48, floodIntervalMaxHours: 48, minObservations: 5, tolerancePercent: 15, sourceName: 'Guide', sourceUrl: 'https://guide.example/x',
      zeroHopAllowOff: false, zeroHopSourceName: 'Guide', zeroHopSourceUrl: 'https://guide.example/x' });
});

test('config: missing or unusable numbers mean no check, never a guessed default', () => {
  assert.strictEqual(RA.config({ enabled: true, floodIntervalHours: 66 }), null);
  assert.strictEqual(RA.config(Object.assign({}, CFG, { floodIntervalHours: 'x' })), null);
  assert.strictEqual(RA.config(Object.assign({}, CFG, { zeroHopIntervalMinutes: -1 })), null);
  assert.strictEqual(RA.config(Object.assign({}, CFG, { minObservations: 0 })), null);
  assert.strictEqual(RA.config(Object.assign({}, CFG, { tolerancePercent: -1 })), null);
});

test('config: a non-http(s) source URL is dropped, the name is kept', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '//meshguide.dk', ' https://x.dk', 7]) {
    const c = RA.config(Object.assign({}, CFG, { sourceUrl: url }));
    assert.strictEqual(c.sourceUrl, '', String(url));
    assert.strictEqual(c.sourceName, 'meshguide.dk');
  }
  assert.strictEqual(RA.config(Object.assign({}, CFG, { sourceUrl: 'HTTP://x.dk/' })).sourceUrl, 'HTTP://x.dk/');
});

test('config: an empty or missing source name is a broken block (the server always sends one)', () => {
  for (const sourceName of ['', '   ', undefined, 7]) assert.strictEqual(RA.config(Object.assign({}, CFG, { sourceName })), null, String(sourceName));
});

console.log('\n=== recommended-adverts.js: who is checked ===');

test('verdict: null with the config off, for non-advertising roles, or without an estimate', () => {
  const ok = iv(est(66 * H, 5), NONE);
  assert.strictEqual(RA.verdict(ok, null, 'repeater', DONE), null);
  assert.strictEqual(RA.verdict(ok, RA.config({ enabled: false }), 'repeater', DONE), null);
  for (const role of ['companion', 'sensor', 'client', '', undefined, null]) assert.strictEqual(RA.verdict(ok, cfg(), role, DONE), null, String(role));
  assert.strictEqual(RA.verdict(undefined, cfg(), 'repeater', DONE), null);
  assert.strictEqual(RA.verdict(null, cfg(), 'repeater', DONE), null);
});

test('appliesTo: repeaters and room servers only, any case', () => {
  for (const role of ['repeater', 'Repeater', 'room', 'ROOM']) assert.strictEqual(RA.appliesTo(role), true, role);
  for (const role of ['companion', 'sensor', 'client', 'roomserver', '', undefined, null]) assert.strictEqual(RA.appliesTo(role), false, String(role));
});

test('verdict: repeaters and room servers, any case', () => {
  const ok = iv(est(66 * H, 5), NONE);
  for (const role of ['repeater', 'Repeater', 'room', 'ROOM']) assert.ok(RA.verdict(ok, cfg(), role, DONE), role);
});

console.log('\n=== recommended-adverts.js: rule 1, zero-hop recommended off ===');

test('zero-hop: a regular zero-hop interval is a certain deviation, with the fix', () => {
  const v = RA.verdict(iv(est(66 * H, 5), est(2 * H, 6)), cfg(), 'repeater', DONE);
  const z = line(v, 'zero_hop');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(z.level, 'warn');
  assert.match(z.text, /^Zero-hop adverts are on — heard about every 2 h \(6 heard\)$/);
  assert.strictEqual(z.recommended, 'off');
  assert.strictEqual(z.command, 'set advert.interval 0');
});

test('zero-hop: heard but no regular interval is not a certain deviation (boot or manual advert.zerohop)', () => {
  for (const zh of [{ status: 'too_few', samples: 1 }, { status: 'too_few', samples: 2 }, { status: 'irregular', samples: 7 }]) {
    const v = RA.verdict(iv(est(66 * H, 5), zh), cfg(), 'repeater', DONE);
    const z = line(v, 'zero_hop');
    assert.strictEqual(z.level, 'unknown', JSON.stringify(zh));
    assert.match(z.text, new RegExp('^' + zh.samples + ' zero-hop adverts? heard, no regular interval'));
    assert.match(z.text, /boot or a manual advert/);
    assert.strictEqual(v.status, 'insufficient');
  }
});

test('zero-hop: a regular interval below minObservations is not enough data', () => {
  const v = RA.verdict(iv(est(66 * H, 8), est(2 * H, 4)), cfg({ minObservations: 5 }), 'repeater', DONE);
  assert.strictEqual(line(v, 'zero_hop').level, 'unknown');
  assert.strictEqual(v.status, 'insufficient');
  // exactly the minimum is enough
  assert.strictEqual(line(RA.verdict(iv(est(66 * H, 8), est(2 * H, 5)), cfg({ minObservations: 5 }), 'repeater', DONE), 'zero_hop').level, 'warn');
});

test('zero-hop: none heard is only "not in conflict"', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater', DONE);
  const z = line(v, 'zero_hop');
  assert.strictEqual(z.level, 'ok');
  assert.strictEqual(z.text, 'No zero-hop adverts heard — not in conflict with the recommendation');
  assert.ok(!/match|correct|verified|is off/i.test(z.text));
});

test('zero-hop: a missing class object reads as none heard', () => {
  assert.strictEqual(line(RA.verdict(iv(est(66 * H, 5), undefined), cfg(), 'repeater', DONE), 'zero_hop').level, 'ok');
});

console.log('\n=== recommended-adverts.js: rule 2, flood shorter than recommended ===');

test('flood: clearly shorter than recommended is a certain deviation, with the fix', () => {
  const v = RA.verdict(iv(est(23 * H, 20), NONE), cfg(), 'repeater', DONE);
  const f = line(v, 'flood');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(f.level, 'warn');
  assert.strictEqual(f.text, 'Flood advert about every 23 h (observed) — more often than recommended');
  assert.strictEqual(f.recommended, 'every 66 h');
  assert.strictEqual(f.command, 'set flood.advert.interval 66');
});

test('flood: equal to the recommendation is "not in conflict"', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.strictEqual(line(v, 'flood').text, 'Flood advert about every 66 h (observed) — not in conflict with the recommendation');
  assert.strictEqual(v.status, 'ok');
});

test('flood: longer than recommended is only "not in conflict" (missed receptions)', () => {
  const v = RA.verdict(iv(est(168 * H, 5), NONE), cfg(), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.match(line(v, 'flood').text, /about every 168 h \(observed\) — not in conflict/);
});

test('flood: tolerance edges (10 % of 66 h = 59.4 h)', () => {
  const at = s => line(RA.verdict(iv(est(s, 5), NONE), cfg(), 'repeater', DONE), 'flood').level;
  assert.strictEqual(at(59.4 * H), 'ok', 'exactly at the edge is within tolerance');
  assert.strictEqual(at(59.4 * H - 1), 'warn', 'one second inside the edge');
  assert.strictEqual(at(60 * H), 'ok');
  assert.strictEqual(at(59 * H), 'warn');
});

test('flood: tolerance 0 and 50 %', () => {
  const at = (s, t) => line(RA.verdict(iv(est(s, 5), NONE), cfg({ tolerancePercent: t }), 'repeater', DONE), 'flood').level;
  assert.strictEqual(at(66 * H - 1, 0), 'warn');
  assert.strictEqual(at(66 * H, 0), 'ok');
  assert.strictEqual(at(33 * H, 50), 'ok');
  assert.strictEqual(at(33 * H - 1, 50), 'warn');
});

test('flood: the recommendation from the config, not a fixed 66', () => {
  const v = RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 48 }), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.strictEqual(line(v, 'flood').command, 'set flood.advert.interval 48');
  assert.strictEqual(line(RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 168 }), 'repeater', DONE), 'flood').level, 'warn');
});

test('flood: minutes below one hour', () => {
  const f = line(RA.verdict(iv(est(30 * 60, 5), NONE), cfg(), 'repeater', DONE), 'flood');
  assert.match(f.text, /about every 30 min/);
});

test('flood recommended off: a regular flood interval is a deviation', () => {
  const v = RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 0 }), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'warn');
  assert.match(line(v, 'flood').text, /^Flood adverts are on — heard about every 47 h \(5 heard\)$/);
  assert.strictEqual(line(v, 'flood').command, 'set flood.advert.interval 0');
});

test('zero-hop recommended on (e.g. 120 min): shorter is a deviation, none heard is unknown', () => {
  const c = cfg({ zeroHopIntervalMinutes: 120 });
  const at = zh => line(RA.verdict(iv(est(66 * H, 5), zh), c, 'repeater', DONE), 'zero_hop');
  assert.strictEqual(at(est(60 * 60, 5)).level, 'warn');
  assert.strictEqual(at(est(60 * 60, 5)).recommended, 'every 120 min');
  assert.strictEqual(at(est(60 * 60, 5)).command, 'set advert.interval 120');
  assert.strictEqual(at(est(120 * 60, 5)).level, 'ok');
  assert.strictEqual(at(NONE).level, 'unknown');
});

console.log('\n=== recommended-adverts.js: rule 3, not enough data ===');

test('flood: too few, irregular, none observed or below minObservations is not enough data', () => {
  for (const fl of [{ status: 'too_few', samples: 2 }, { status: 'irregular', samples: 9 }, NONE, est(23 * H, 2), { status: 'estimated', interval_s: null, samples: 9 }, undefined]) {
    const v = RA.verdict(iv(fl, NONE), cfg(), 'repeater', DONE);
    assert.strictEqual(line(v, 'flood').level, 'unknown', JSON.stringify(fl));
    assert.strictEqual(v.status, 'insufficient', JSON.stringify(fl));
    assert.match(line(v, 'flood').text, /^Flood: not enough data/);
  }
});

test('only status "estimated" counts as a regular interval, whatever interval_s says', () => {
  for (const status of ['too_few', 'irregular', 'none_observed']) {
    const v = RA.verdict(iv({ status, interval_s: 12 * H, samples: 9 }, { status, interval_s: 2 * H, samples: 9 }), cfg(), 'repeater', DONE);
    assert.deepStrictEqual(plain(v.lines.map(l => l.level)), ['unknown', 'unknown'], status);
  }
});

test('flood: a short interval below minObservations is NOT reported as a deviation', () => {
  const v = RA.verdict(iv(est(23 * H, 4), NONE), cfg({ minObservations: 5 }), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'unknown');
  assert.strictEqual(line(v, 'flood').text, 'Flood: not enough data (4 adverts heard, 5 needed)');
});

console.log('\n=== recommended-adverts.js: summary ===');

test('summary: a deviation wins over missing data, with its count', () => {
  const v = RA.verdict(iv({ status: 'too_few', samples: 1 }, est(2 * H, 6)), cfg(), 'repeater', DONE);
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(v.summary, 'Advert settings: 1 differs from recommended');
  assert.strictEqual(RA.verdict(iv(est(23 * H, 20), est(2 * H, 6)), cfg(), 'repeater', DONE).summary, 'Advert settings: 2 differ from recommended');
});

test('summary: wording never overclaims', () => {
  assert.strictEqual(RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater', DONE).summary, 'Advert settings: no deviation observed');
  assert.strictEqual(RA.verdict(iv(NONE, NONE), cfg(), 'repeater', DONE).summary, 'Advert settings: not enough data');
  for (const v of [RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater', DONE), RA.verdict(iv(NONE, NONE), cfg(), 'repeater', DONE)]) {
    assert.ok(!/match|correct|verified|follows/i.test(v.summary), v.summary);
  }
});

console.log('\n=== recommended-adverts.js: provisional route classes (advertRouteBackfill) ===');

test('provisional: a deviation is only possible while the backfill is not complete (or unknown)', () => {
  const ivs = iv(est(23 * H, 20), est(2 * H, 6));
  for (const bf of [{ status: 'pending' }, { status: 'backfilling' }, undefined, null, {}, { status: 'COMPLETE' }]) {
    const v = RA.verdict(ivs, cfg(), 'repeater', bf);
    assert.strictEqual(v.status, 'provisional', JSON.stringify(bf));
    assert.deepStrictEqual(plain(v.lines.map(l => l.level)), ['maybe', 'maybe'], JSON.stringify(bf));
    assert.strictEqual(v.summary, 'Advert settings: 2 may differ (provisional)');
    assert.strictEqual(line(v, 'zero_hop').text, 'Zero-hop adverts are on — heard about every 2 h (6 heard) — not certain: route classes are provisional');
    assert.match(line(v, 'flood').text, /more often than recommended — not certain: route classes are provisional$/);
    assert.ok(!/^Differ|differs? from/.test(v.summary));
  }
  assert.strictEqual(RA.verdict(ivs, cfg(), 'repeater', DONE).status, 'deviation');
});

test('provisional: one possible deviation is counted, and wins over missing data', () => {
  const v = RA.verdict(iv({ status: 'too_few', samples: 1 }, est(2 * H, 6)), cfg(), 'repeater', { status: 'pending' });
  assert.strictEqual(v.status, 'provisional');
  assert.strictEqual(v.summary, 'Advert settings: 1 may differ (provisional)');
  assert.deepStrictEqual(plain(v.lines.map(l => l.level)), ['maybe', 'unknown']);
});

test('provisional: "not in conflict" and "not enough data" lines are unchanged', () => {
  const ok = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater', { status: 'pending' });
  assert.strictEqual(ok.status, 'ok');
  assert.ok(ok.lines.every(l => !/provisional/.test(l.text)));
  assert.strictEqual(RA.verdict(iv(NONE, NONE), cfg(), 'repeater', { status: 'pending' }).status, 'insufficient');
});

test('a low-confidence estimate at minObservations may still give a deviation (decided, #1076 F3)', () => {
  // estimateAdvertInterval reports confidence "low" for the minimum 3
  // adverts. A shorter interval is still certain in direction (missed
  // receptions only lengthen it); minObservations is the operator's knob.
  const v = RA.verdict(iv(Object.assign(est(23 * H, 3), { confidence: 'low' }), NONE), cfg(), 'repeater', DONE);
  assert.strictEqual(line(v, 'flood').level, 'warn');
});

test('verdict: lines in a fixed order, the source carried along', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'room', DONE);
  assert.deepStrictEqual(plain(v.lines.map(l => l.key)), ['zero_hop', 'flood']);
  assert.deepStrictEqual(plain(v.source), { name: 'meshguide.dk', url: 'https://meshguide.dk/#/defaults' });
});

console.log('\n=== recommended-adverts.js: html ===');

test('html: empty for no verdict', () => {
  assert.strictEqual(RA.html(null), '');
});

test('html: one closed disclosure, the summary line, one line per class with icon, text, command and source link', () => {
  const h = RA.html(RA.verdict(iv(est(23 * H, 20), est(2 * H, 6)), cfg(), 'repeater', DONE));
  assert.match(h, /^<details class="rec-adverts" data-status="deviation">/);
  assert.ok(h.endsWith('</details>'));
  assert.ok(!/<details[^>]* open/.test(h), 'closed by default: the card shows only the summary');
  assert.strictEqual((h.match(/<summary/g) || []).length, 1);
  assert.strictEqual((h.match(/class="rec-adverts-line /g) || []).length, 2);
  assert.strictEqual((h.match(/data-level="warn"/g) || []).length, 2);
  assert.ok(h.includes('<code>set advert.interval 0</code>'));
  assert.ok(h.includes('<code>set flood.advert.interval 66</code>'));
  assert.strictEqual((h.match(/<a href="https:\/\/meshguide.dk\/#\/defaults" target="_blank" rel="noopener noreferrer">meshguide.dk<\/a>/g) || []).length, 2);
  assert.ok(h.includes('#ph-warning'));
  assert.ok(h.includes('<span class="sr-only">Deviation: </span>'));
  assert.strictEqual((h.match(/class="sr-only"/g) || []).length, 2, 'one label per line, none on the summary');
  assert.match(h, /<summary class="rec-adverts-summary"><span class="status-warn">.*?<\/span><span>Advert settings: 2 differ from recommended<\/span><svg class="ph-icon rec-adverts-caret" aria-hidden="true"><use href="\/icons\/phosphor-sprite.svg#ph-caret-right"\/><\/svg><\/summary>/);
});

test('html: a provisional summary and lines use the muted warning, labelled "Possible deviation"', () => {
  const h = RA.html(RA.verdict(iv(est(23 * H, 20), NONE), cfg(), 'repeater', { status: 'pending' }));
  assert.match(h, /^<details class="rec-adverts" data-status="provisional">/);
  assert.match(h, /<summary class="rec-adverts-summary"><span class="status-muted">.*?#ph-warning.*?<\/span><span>Advert settings: 1 may differ \(provisional\)<\/span>/);
  assert.ok(h.includes('data-level="maybe"') && h.includes('<span class="sr-only">Possible deviation: </span>'));
  assert.ok(!h.includes('status-warn'));
});

test('html: ok and unknown lines carry their own icons and labels', () => {
  const h = RA.html(RA.verdict(iv({ status: 'too_few', samples: 1 }, NONE), cfg(), 'repeater', DONE));
  assert.ok(h.includes('data-level="ok"') && h.includes('#ph-check-circle') && h.includes('Not in conflict: '));
  assert.ok(h.includes('data-level="unknown"') && h.includes('#ph-question') && h.includes('Unknown: '));
});

test('html: operator text is escaped, a bad URL gives no link', () => {
  const h = RA.html(RA.verdict(iv(est(66 * H, 5), NONE), cfg({ sourceName: '<img src=x onerror=alert(1)>"', sourceUrl: 'javascript:alert(1)' }), 'repeater', DONE));
  assert.ok(!h.includes('<img') && !h.includes('javascript:') && !h.includes('<a '));
  assert.ok(h.includes('&lt;img src=x onerror=alert(1)&gt;&quot;'));
  const q = RA.html(RA.verdict(iv(est(66 * H, 5), NONE), cfg({ sourceUrl: 'https://x.dk/?a="b"&c' }), 'repeater', DONE));
  assert.ok(q.includes('href="https://x.dk/?a=&quot;b&quot;&amp;c"'));
});

test('fmtInterval: hours with one decimal, minutes below an hour', () => {
  assert.strictEqual(RA.fmtInterval(7200), '2 h');
  assert.strictEqual(RA.fmtInterval(5400), '1.5 h');
  assert.strictEqual(RA.fmtInterval(3599), '60 min');
  assert.strictEqual(RA.fmtInterval(120), '2 min');
});

// ── #1076 M2: this deployment's recommendation, the new server defaults ──
// advert.interval 240 min (zero-hop ON), flood.advert.interval 47 h
// (cmd/server/recommended_adverts_config.go). Firmware facts used
// (MeshCore 75b04ef): a new repeater runs advert.interval 2 min
// (examples/simple_repeater/MyMesh.cpp: advert_interval = 1, timer
// advert_interval * 2 minutes) and flood 47 h; a zero-hop advert is sent
// with path_len 0 (Mesh::sendZeroHop) and never relayed (Mesh.cpp only
// forwards a direct packet with a path), so only observers in direct
// radio range hear one.
console.log('\n=== recommended-adverts.js: the 240 min / 47 h defaults (M2) ===');
const OWNER = { enabled: true, zeroHopIntervalMinutes: 240, floodIntervalHours: 47, minObservations: 3, tolerancePercent: 10, sourceName: "this server's admin", sourceUrl: '' };
const owner = () => RA.config(OWNER);
const M = 60;

test('240/47: the commands and recommendations name the new values', () => {
  const v = RA.verdict(iv(est(47 * H, 5), est(240 * M, 5)), owner(), 'repeater', DONE);
  assert.strictEqual(v.status, 'ok');
  assert.deepStrictEqual(plain(v.lines.map(l => [l.key, l.recommended, l.command])),
    [['zero_hop', 'every 240 min', 'set advert.interval 240'], ['flood', 'every 47 h', 'set flood.advert.interval 47']]);
  assert.strictEqual(v.summary, 'Advert settings: no deviation observed');
});

test('240/47: a new repeater\'s 2 min zero-hop timer is "more often than recommended"', () => {
  const v = RA.verdict(iv(est(47 * H, 5), est(2 * M, 20)), owner(), 'repeater', DONE);
  const z = line(v, 'zero_hop');
  assert.strictEqual(z.level, 'warn');
  assert.strictEqual(z.text, 'Zero-hop advert about every 2 min (observed) — more often than recommended');
  assert.strictEqual(v.summary, 'Advert settings: 1 differs from recommended');
});

test('240/47: zero-hop every 2 h is a deviation; at 4 h, or seen less often, it is not in conflict', () => {
  assert.strictEqual(line(RA.verdict(iv(NONE, est(120 * M, 6)), owner(), 'repeater', DONE), 'zero_hop').level, 'warn');
  // 240 × (1 − 10 %) = 216 min is the edge: exactly there is not a deviation.
  assert.strictEqual(line(RA.verdict(iv(NONE, est(216 * M, 6)), owner(), 'repeater', DONE), 'zero_hop').level, 'ok');
  assert.strictEqual(line(RA.verdict(iv(NONE, est(214 * M, 6)), owner(), 'repeater', DONE), 'zero_hop').level, 'warn');
  const z8 = line(RA.verdict(iv(NONE, est(8 * H, 6)), owner(), 'repeater', DONE), 'zero_hop');
  assert.strictEqual(z8.level, 'ok', 'missed receptions make it look longer');
  assert.strictEqual(z8.text, 'Zero-hop advert about every 8 h (observed) — not in conflict with the recommendation');
});

test('240/47: no zero-hop advert heard is "not enough data", saying why (never relayed), not a deviation', () => {
  const v = RA.verdict(iv(est(47 * H, 5), NONE), owner(), 'repeater', DONE);
  const z = line(v, 'zero_hop');
  assert.strictEqual(z.level, 'unknown');
  assert.strictEqual(z.text, 'Zero-hop: not enough data (no adverts heard; zero-hop adverts are not relayed, so only observers in direct radio range hear them)');
  assert.strictEqual(v.status, 'insufficient');
  assert.strictEqual(v.summary, 'Advert settings: not enough data');
});

test('240/47: no flood advert heard keeps the plain wording (flood adverts are relayed)', () => {
  const f = line(RA.verdict(iv(NONE, est(240 * M, 5)), owner(), 'repeater', DONE), 'flood');
  assert.strictEqual(f.text, 'Flood: not enough data (no adverts heard)');
});

test('240/47: flood edges (47 h × 0.9 = 42.3 h), longer is only not in conflict', () => {
  const lvl = h => line(RA.verdict(iv(est(h * H, 5), NONE), owner(), 'repeater', DONE), 'flood').level;
  assert.deepStrictEqual([lvl(12), lvl(42), lvl(42.3), lvl(47), lvl(66), lvl(94)], ['warn', 'warn', 'ok', 'ok', 'ok', 'ok']);
});

test('240/47: zero-hop heard, but irregular or too few, is "not enough data" (no guess)', () => {
  assert.strictEqual(line(RA.verdict(iv(NONE, { status: 'too_few', samples: 1 }), owner(), 'repeater', DONE), 'zero_hop').text,
    'Zero-hop: not enough data (no regular interval in 1 advert)');
  assert.strictEqual(line(RA.verdict(iv(NONE, est(120 * M, 2)), owner(), 'repeater', DONE), 'zero_hop').text,
    'Zero-hop: not enough data (2 adverts heard, 3 needed)');
});

test('240/47: provisional route classes turn both deviations into "may differ"', () => {
  const v = RA.verdict(iv(est(12 * H, 5), est(2 * M, 20)), owner(), 'room', { status: 'pending' });
  assert.strictEqual(v.status, 'provisional');
  assert.ok(v.lines.every(l => l.level === 'maybe'));
});

test('240/47: the default source credits the admin, with no link', () => {
  const h = RA.html(RA.verdict(iv(est(12 * H, 5), NONE), owner(), 'repeater', DONE));
  assert.ok(h.includes('Recommended by this server&#39;s admin: every 47 h'), h);
  assert.ok(!h.includes('<a '));
});

// ── #1130: the recommended flood interval may be a range (e.g. 47–84 h) ──
// /api/config/client ships floodIntervalMinHours / floodIntervalMaxHours
// (min = max = floodIntervalHours in the single-value form). Missed
// receptions only lengthen an observed interval, so only "clearly shorter
// than min" is a deviation; the fix sets min, the smallest change into the
// range; above max is only "not in conflict".
console.log('\n=== recommended-adverts.js: flood range (#1130) ===');
const RANGE = Object.assign({}, OWNER, { floodIntervalMinHours: 47, floodIntervalMaxHours: 84 });
const range = extra => RA.config(Object.assign({}, RANGE, extra || {}));
const floodAt = (h, c, samples) => line(RA.verdict(iv(est(h * H, samples || 5), est(240 * M, 5)), c || range(), 'repeater', DONE), 'flood');

test('range config: min and max are cast; floodIntervalHours is not used when they are present', () => {
  const c = range({ floodIntervalMinHours: '47', floodIntervalHours: 99 });
  assert.strictEqual(c.floodIntervalMinHours, 47);
  assert.strictEqual(c.floodIntervalMaxHours, 84);
  assert.strictEqual(floodAt(23, c).command, 'set flood.advert.interval 47');
});

test('range config: a block without min/max (an older server) means min = max = floodIntervalHours', () => {
  const c = RA.config(OWNER);
  assert.strictEqual(c.floodIntervalMinHours, 47);
  assert.strictEqual(c.floodIntervalMaxHours, 47);
  const off = RA.config(Object.assign({}, OWNER, { floodIntervalHours: 0 }));
  assert.strictEqual(off.floodIntervalMinHours, 0);
  assert.strictEqual(off.floodIntervalMaxHours, 0);
});

test('range config: min above max, 0 on one side only, or a bad bound is a broken block', () => {
  for (const extra of [{ floodIntervalMinHours: 84, floodIntervalMaxHours: 47 }, { floodIntervalMinHours: 0, floodIntervalMaxHours: 84 },
    { floodIntervalMinHours: 47, floodIntervalMaxHours: 0 }, { floodIntervalMaxHours: 'x' }, { floodIntervalMinHours: -1 }]) {
    assert.strictEqual(range(extra), null, JSON.stringify(extra));
  }
});

test('range: clearly shorter than min is a deviation; the fix names the range and sets min', () => {
  const v = RA.verdict(iv(est(23 * H, 20), est(240 * M, 5)), range(), 'repeater', DONE);
  const f = line(v, 'flood');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(f.level, 'warn');
  assert.strictEqual(f.text, 'Flood advert about every 23 h (observed) — more often than recommended');
  assert.strictEqual(f.recommended, 'every 47–84 h');
  assert.strictEqual(f.command, 'set flood.advert.interval 47');
  const h = RA.html(v);
  assert.ok(h.includes('Recommended by this server&#39;s admin: every 47–84 h · <code>set flood.advert.interval 47</code>'), h);
});

test('range: the tolerance applies to min (47 h × 0.9 = 42.3 h)', () => {
  assert.strictEqual(floodAt(42).level, 'warn');
  assert.strictEqual(floodAt(42.3).level, 'ok');
});

test('range: at min, inside, at max and above max are "not in conflict", never a warning', () => {
  for (const h of [47, 66, 84, 85, 120, 168]) {
    const f = floodAt(h);
    assert.strictEqual(f.level, 'ok', h + ' h');
    assert.strictEqual(f.text, 'Flood advert about every ' + h + ' h (observed) — not in conflict with the recommendation', h + ' h');
    assert.strictEqual(f.command, 'set flood.advert.interval 47');
  }
  assert.strictEqual(RA.verdict(iv(est(120 * H, 5), est(240 * M, 5)), range(), 'repeater', DONE).status, 'ok');
});

test('range: below min with too few observations is not enough data, not a deviation', () => {
  const f = floodAt(23, range(), 2);
  assert.strictEqual(f.level, 'unknown');
  assert.strictEqual(f.text, 'Flood: not enough data (2 adverts heard, 3 needed)');
});

test('range: provisional route classes still downgrade a deviation to "may differ"', () => {
  const v = RA.verdict(iv(est(23 * H, 20), est(240 * M, 5)), range(), 'repeater', { status: 'pending' });
  assert.strictEqual(line(v, 'flood').level, 'maybe');
});

test('range: min = max keeps the single-value wording exactly', () => {
  const ivs = iv(est(23 * H, 20), est(240 * M, 5));
  const single = RA.verdict(ivs, owner(), 'repeater', DONE);
  const same = RA.verdict(ivs, range({ floodIntervalMinHours: 47, floodIntervalMaxHours: 47 }), 'repeater', DONE);
  assert.deepStrictEqual(plain(same), plain(single));
  assert.strictEqual(line(same, 'flood').recommended, 'every 47 h');
  assert.strictEqual(RA.html(same), RA.html(single));
  assert.ok(RA.html(same).includes('every 47 h · <code>set flood.advert.interval 47</code>'));
});

test('range: zero-hop keeps one value', () => {
  const z = line(RA.verdict(iv(est(66 * H, 5), est(2 * M, 20)), range(), 'repeater', DONE), 'zero_hop');
  assert.strictEqual(z.recommended, 'every 240 min');
  assert.strictEqual(z.command, 'set advert.interval 240');
});

// ── #1773: zero-hop "off or every N min", with its own source ──
// zeroHopAllowOff: with an interval set, zero-hop adverts off are fine too.
// zeroHopSourceName / zeroHopSourceUrl: who the zero-hop line credits; an
// older server (or a config without them) sends neither: the shared source.
console.log('\n=== recommended-adverts.js: zero-hop off or an interval (#1773) ===');
const zcfg = (zh, allowOff, extra) => RA.config(Object.assign({}, OWNER, { zeroHopIntervalMinutes: zh }, allowOff ? { zeroHopAllowOff: true } : {}, extra || {}));
const FLOOD_OK = est(47 * H, 5);
const zline = (zh, allowOff, obs) => line(RA.verdict(iv(FLOOD_OK, obs), zcfg(zh, allowOff), 'repeater', DONE), 'zero_hop');

test('config: a block without the #1773 keys (an older server) is today\'s', () => {
  const c = RA.config(CFG);
  assert.strictEqual(c.zeroHopAllowOff, false);
  assert.strictEqual(c.zeroHopSourceName, 'meshguide.dk');
  assert.strictEqual(c.zeroHopSourceUrl, 'https://meshguide.dk/#/defaults');
  const v = RA.verdict(iv(est(66 * H, 5), NONE), c, 'repeater', DONE);
  assert.deepStrictEqual(plain(line(v, 'zero_hop').source), plain(v.source));
});

test('config: only the JSON true allows off; with zero-hop off it adds nothing', () => {
  for (const zeroHopAllowOff of ['true', 1, 'yes', {}, null, false]) {
    assert.strictEqual(zcfg(240, false, { zeroHopAllowOff }).zeroHopAllowOff, false, JSON.stringify(zeroHopAllowOff));
  }
  assert.strictEqual(zcfg(240, true).zeroHopAllowOff, true);
  assert.strictEqual(zcfg(0, true).zeroHopAllowOff, false);
});

test('config: the zero-hop source is its own name and link, or the shared pair', () => {
  const both = RA.config(Object.assign({}, CFG, { zeroHopSourceName: ' Zero guide ', zeroHopSourceUrl: 'https://zero.example/x' }));
  assert.strictEqual(both.zeroHopSourceName, 'Zero guide');
  assert.strictEqual(both.zeroHopSourceUrl, 'https://zero.example/x');
  // A name without a URL is text only: never the shared URL.
  const nameOnly = RA.config(Object.assign({}, CFG, { zeroHopSourceName: 'Zero guide' }));
  assert.strictEqual(nameOnly.zeroHopSourceName, 'Zero guide');
  assert.strictEqual(nameOnly.zeroHopSourceUrl, '');
  // The shared URL rule: absolute http(s) or no link.
  for (const url of ['javascript:alert(1)', '//zero.example', ' https://x.dk', 7]) {
    assert.strictEqual(RA.config(Object.assign({}, CFG, { zeroHopSourceName: 'Zero', zeroHopSourceUrl: url })).zeroHopSourceUrl, '', String(url));
  }
  // No usable name: the shared pair, whatever URL came with it.
  for (const zeroHopSourceName of ['', '   ', 7, null]) {
    const c = RA.config(Object.assign({}, CFG, { zeroHopSourceName, zeroHopSourceUrl: 'https://zero.example/' }));
    assert.strictEqual(c.zeroHopSourceName, 'meshguide.dk', String(zeroHopSourceName));
    assert.strictEqual(c.zeroHopSourceUrl, 'https://meshguide.dk/#/defaults');
  }
});

// Each interval with the switch off and on: off, 240, 120 and 60 minutes.
for (const zh of [0, 240, 120, 60]) {
  for (const allowOff of [false, true]) {
    const name = 'zero-hop ' + (zh || 'off') + (allowOff ? ', off allowed' : '') + ': ';
    const either = allowOff && zh > 0;
    test(name + 'the recommendation and the fix', () => {
      const z = zline(zh, allowOff, NONE);
      assert.strictEqual(z.recommended, zh === 0 ? 'off' : (either ? 'off or every ' : 'every ') + zh + ' min');
      assert.strictEqual(z.command, 'set advert.interval ' + zh);
    });
    test(name + 'no adverts heard', () => {
      const z = zline(zh, allowOff, NONE);
      if (zh === 0 || either) {
        assert.strictEqual(z.level, 'ok');
        assert.strictEqual(z.text, 'No zero-hop adverts heard — not in conflict with the recommendation');
      } else {
        assert.strictEqual(z.level, 'unknown');
        assert.ok(z.text.startsWith('Zero-hop: not enough data (no adverts heard'), z.text);
      }
    });
    test(name + 'a regular interval at the recommendation, and clearly shorter', () => {
      if (zh === 0) {
        assert.strictEqual(zline(zh, allowOff, est(240 * M, 5)).level, 'warn');
        return;
      }
      const at = zline(zh, allowOff, est(zh * M, 5));
      assert.strictEqual(at.level, 'ok');
      assert.strictEqual(at.text, 'Zero-hop advert about every ' + RA.fmtInterval(zh * M) + ' (observed) — not in conflict with the recommendation');
      const shorter = zline(zh, allowOff, est(2 * M, 20));
      assert.strictEqual(shorter.level, 'warn');
      assert.strictEqual(shorter.text, 'Zero-hop advert about every 2 min (observed) — more often than recommended');
      assert.strictEqual(shorter.command, 'set advert.interval ' + zh);
    });
    test(name + 'irregular or too few adverts stay unknown', () => {
      for (const obs of [{ status: 'irregular', interval_s: null, samples: 6 }, { status: 'too_few', samples: 1 }]) {
        assert.strictEqual(zline(zh, allowOff, obs).level, 'unknown', JSON.stringify(obs));
      }
      // Regular, but below minObservations.
      const few = zline(zh, allowOff, est(2 * M, 2));
      assert.strictEqual(few.level, 'unknown');
      if (zh > 0) {
        // With off allowed too: the interval rule's own reasons.
        assert.strictEqual(few.text, 'Zero-hop: not enough data (2 adverts heard, 3 needed)');
        assert.strictEqual(zline(zh, allowOff, { status: 'irregular', interval_s: null, samples: 6 }).text, 'Zero-hop: not enough data (no regular interval in 6 adverts)');
      }
    });
  }
}

test('zero-hop off allowed: off with flood in order says "no deviation observed"', () => {
  const v = RA.verdict(iv(FLOOD_OK, NONE), zcfg(240, true), 'repeater', DONE);
  assert.strictEqual(v.status, 'ok');
  assert.strictEqual(v.summary, 'Advert settings: no deviation observed');
  // Without the switch the same node is "not enough data", as before.
  assert.strictEqual(RA.verdict(iv(FLOOD_OK, NONE), zcfg(240, false), 'repeater', DONE).summary, 'Advert settings: not enough data');
});

test('zero-hop off allowed: clearly shorter still differs, and is only "may differ" while provisional', () => {
  const v = RA.verdict(iv(FLOOD_OK, est(2 * M, 20)), zcfg(240, true), 'repeater', DONE);
  assert.strictEqual(v.summary, 'Advert settings: 1 differs from recommended');
  const p = RA.verdict(iv(FLOOD_OK, est(2 * M, 20)), zcfg(240, true), 'repeater', { status: 'pending' });
  assert.strictEqual(line(p, 'zero_hop').level, 'maybe');
});

test('html: the zero-hop line credits its own source, the flood line the shared one', () => {
  const h = RA.html(RA.verdict(iv(FLOOD_OK, NONE), RA.config(Object.assign({}, CFG, { zeroHopIntervalMinutes: 240, zeroHopAllowOff: true, zeroHopSourceName: 'Zero guide', zeroHopSourceUrl: 'https://zero.example/x' })), 'repeater', DONE));
  assert.ok(h.includes('data-class="zero_hop"') && h.includes('Recommended by <a href="https://zero.example/x" target="_blank" rel="noopener noreferrer">Zero guide</a>: off or every 240 min · <code>set advert.interval 240</code>'), h);
  assert.ok(h.includes('Recommended by <a href="https://meshguide.dk/#/defaults" target="_blank" rel="noopener noreferrer">meshguide.dk</a>: every 66 h'), h);
});

test('html: a zero-hop name without a URL is text only, never the shared link; markup is escaped', () => {
  const h = RA.html(RA.verdict(iv(FLOOD_OK, NONE), RA.config(Object.assign({}, CFG, { zeroHopSourceName: '<img src=x onerror=alert(1)>"' })), 'repeater', DONE));
  assert.ok(!h.includes('<img'));
  assert.ok(h.includes('Recommended by &lt;img src=x onerror=alert(1)&gt;&quot;: off'), h);
  assert.strictEqual((h.match(/<a href="https:\/\/meshguide.dk/g) || []).length, 1, 'only the flood line links the shared source');
  const q = RA.html(RA.verdict(iv(FLOOD_OK, NONE), RA.config(Object.assign({}, CFG, { zeroHopSourceName: 'Z', zeroHopSourceUrl: 'https://z.dk/?a="b"&c' })), 'repeater', DONE));
  assert.ok(q.includes('href="https://z.dk/?a=&quot;b&quot;&amp;c"'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
