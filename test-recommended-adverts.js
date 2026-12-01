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
    { zeroHopIntervalMinutes: 120, floodIntervalHours: 48, minObservations: 5, tolerancePercent: 15, sourceName: 'Guide', sourceUrl: 'https://guide.example/x' });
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

console.log('\n=== recommended-adverts.js: who is checked ===');

test('verdict: null with the config off, for non-advertising roles, or without an estimate', () => {
  const ok = iv(est(66 * H, 5), NONE);
  assert.strictEqual(RA.verdict(ok, null, 'repeater'), null);
  assert.strictEqual(RA.verdict(ok, RA.config({ enabled: false }), 'repeater'), null);
  for (const role of ['companion', 'sensor', 'client', '', undefined, null]) assert.strictEqual(RA.verdict(ok, cfg(), role), null, String(role));
  assert.strictEqual(RA.verdict(undefined, cfg(), 'repeater'), null);
  assert.strictEqual(RA.verdict(null, cfg(), 'repeater'), null);
});

test('verdict: repeaters and room servers, any case', () => {
  const ok = iv(est(66 * H, 5), NONE);
  for (const role of ['repeater', 'Repeater', 'room', 'ROOM']) assert.ok(RA.verdict(ok, cfg(), role), role);
});

console.log('\n=== recommended-adverts.js: rule 1, zero-hop recommended off ===');

test('zero-hop: a regular zero-hop interval is a certain deviation, with the fix', () => {
  const v = RA.verdict(iv(est(66 * H, 5), est(2 * H, 6)), cfg(), 'repeater');
  const z = line(v, 'zero_hop');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(z.level, 'warn');
  assert.match(z.text, /^Zero-hop adverts are on — heard about every 2 h \(6 heard\)$/);
  assert.strictEqual(z.recommended, 'off');
  assert.strictEqual(z.command, 'set advert.interval 0');
});

test('zero-hop: heard but no regular interval is not a certain deviation (boot or manual advert.zerohop)', () => {
  for (const zh of [{ status: 'too_few', samples: 1 }, { status: 'too_few', samples: 2 }, { status: 'irregular', samples: 7 }]) {
    const v = RA.verdict(iv(est(66 * H, 5), zh), cfg(), 'repeater');
    const z = line(v, 'zero_hop');
    assert.strictEqual(z.level, 'unknown', JSON.stringify(zh));
    assert.match(z.text, new RegExp('^' + zh.samples + ' zero-hop adverts? heard, no regular interval'));
    assert.match(z.text, /boot or a manual advert/);
    assert.strictEqual(v.status, 'insufficient');
  }
});

test('zero-hop: a regular interval below minObservations is not enough data', () => {
  const v = RA.verdict(iv(est(66 * H, 8), est(2 * H, 4)), cfg({ minObservations: 5 }), 'repeater');
  assert.strictEqual(line(v, 'zero_hop').level, 'unknown');
  assert.strictEqual(v.status, 'insufficient');
  // exactly the minimum is enough
  assert.strictEqual(line(RA.verdict(iv(est(66 * H, 8), est(2 * H, 5)), cfg({ minObservations: 5 }), 'repeater'), 'zero_hop').level, 'warn');
});

test('zero-hop: none heard is only "not in conflict"', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater');
  const z = line(v, 'zero_hop');
  assert.strictEqual(z.level, 'ok');
  assert.strictEqual(z.text, 'No zero-hop adverts heard — not in conflict with the recommendation');
  assert.ok(!/match|correct|verified|is off/i.test(z.text));
});

test('zero-hop: a missing class object reads as none heard', () => {
  assert.strictEqual(line(RA.verdict(iv(est(66 * H, 5), undefined), cfg(), 'repeater'), 'zero_hop').level, 'ok');
});

console.log('\n=== recommended-adverts.js: rule 2, flood shorter than recommended ===');

test('flood: clearly shorter than recommended is a certain deviation, with the fix', () => {
  const v = RA.verdict(iv(est(23 * H, 20), NONE), cfg(), 'repeater');
  const f = line(v, 'flood');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(f.level, 'warn');
  assert.strictEqual(f.text, 'Flood advert about every 23 h (observed) — more often than recommended');
  assert.strictEqual(f.recommended, 'every 66 h');
  assert.strictEqual(f.command, 'set flood.advert.interval 66');
});

test('flood: equal to the recommendation is "not in conflict"', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater');
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.strictEqual(line(v, 'flood').text, 'Flood advert about every 66 h (observed) — not in conflict with the recommendation');
  assert.strictEqual(v.status, 'ok');
});

test('flood: longer than recommended is only "not in conflict" (missed receptions)', () => {
  const v = RA.verdict(iv(est(168 * H, 5), NONE), cfg(), 'repeater');
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.match(line(v, 'flood').text, /about every 168 h \(observed\) — not in conflict/);
});

test('flood: tolerance edges (10 % of 66 h = 59.4 h)', () => {
  const at = s => line(RA.verdict(iv(est(s, 5), NONE), cfg(), 'repeater'), 'flood').level;
  assert.strictEqual(at(59.4 * H), 'ok', 'exactly at the edge is within tolerance');
  assert.strictEqual(at(59.4 * H - 1), 'warn', 'one second inside the edge');
  assert.strictEqual(at(60 * H), 'ok');
  assert.strictEqual(at(59 * H), 'warn');
});

test('flood: tolerance 0 and 50 %', () => {
  const at = (s, t) => line(RA.verdict(iv(est(s, 5), NONE), cfg({ tolerancePercent: t }), 'repeater'), 'flood').level;
  assert.strictEqual(at(66 * H - 1, 0), 'warn');
  assert.strictEqual(at(66 * H, 0), 'ok');
  assert.strictEqual(at(33 * H, 50), 'ok');
  assert.strictEqual(at(33 * H - 1, 50), 'warn');
});

test('flood: the recommendation from the config, not a fixed 66', () => {
  const v = RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 48 }), 'repeater');
  assert.strictEqual(line(v, 'flood').level, 'ok');
  assert.strictEqual(line(v, 'flood').command, 'set flood.advert.interval 48');
  assert.strictEqual(line(RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 168 }), 'repeater'), 'flood').level, 'warn');
});

test('flood: minutes below one hour', () => {
  const f = line(RA.verdict(iv(est(30 * 60, 5), NONE), cfg(), 'repeater'), 'flood');
  assert.match(f.text, /about every 30 min/);
});

test('flood recommended off: a regular flood interval is a deviation', () => {
  const v = RA.verdict(iv(est(47 * H, 5), NONE), cfg({ floodIntervalHours: 0 }), 'repeater');
  assert.strictEqual(line(v, 'flood').level, 'warn');
  assert.match(line(v, 'flood').text, /^Flood adverts are on — heard about every 47 h \(5 heard\)$/);
  assert.strictEqual(line(v, 'flood').command, 'set flood.advert.interval 0');
});

test('zero-hop recommended on (e.g. 120 min): shorter is a deviation, none heard is unknown', () => {
  const c = cfg({ zeroHopIntervalMinutes: 120 });
  const at = zh => line(RA.verdict(iv(est(66 * H, 5), zh), c, 'repeater'), 'zero_hop');
  assert.strictEqual(at(est(60 * 60, 5)).level, 'warn');
  assert.strictEqual(at(est(60 * 60, 5)).recommended, 'every 120 min');
  assert.strictEqual(at(est(60 * 60, 5)).command, 'set advert.interval 120');
  assert.strictEqual(at(est(120 * 60, 5)).level, 'ok');
  assert.strictEqual(at(NONE).level, 'unknown');
});

console.log('\n=== recommended-adverts.js: rule 3, not enough data ===');

test('flood: too few, irregular, none observed or below minObservations is not enough data', () => {
  for (const fl of [{ status: 'too_few', samples: 2 }, { status: 'irregular', samples: 9 }, NONE, est(23 * H, 2), { status: 'estimated', interval_s: null, samples: 9 }, undefined]) {
    const v = RA.verdict(iv(fl, NONE), cfg(), 'repeater');
    assert.strictEqual(line(v, 'flood').level, 'unknown', JSON.stringify(fl));
    assert.strictEqual(v.status, 'insufficient', JSON.stringify(fl));
    assert.match(line(v, 'flood').text, /^Flood: not enough data/);
  }
});

test('only status "estimated" counts as a regular interval, whatever interval_s says', () => {
  for (const status of ['too_few', 'irregular', 'none_observed']) {
    const v = RA.verdict(iv({ status, interval_s: 12 * H, samples: 9 }, { status, interval_s: 2 * H, samples: 9 }), cfg(), 'repeater');
    assert.deepStrictEqual(plain(v.lines.map(l => l.level)), ['unknown', 'unknown'], status);
  }
});

test('flood: a short interval below minObservations is NOT reported as a deviation', () => {
  const v = RA.verdict(iv(est(23 * H, 4), NONE), cfg({ minObservations: 5 }), 'repeater');
  assert.strictEqual(line(v, 'flood').level, 'unknown');
  assert.strictEqual(line(v, 'flood').text, 'Flood: not enough data (4 adverts heard, 5 needed)');
});

console.log('\n=== recommended-adverts.js: summary ===');

test('summary: a deviation wins over missing data', () => {
  const v = RA.verdict(iv({ status: 'too_few', samples: 1 }, est(2 * H, 6)), cfg(), 'repeater');
  assert.strictEqual(v.status, 'deviation');
  assert.strictEqual(v.summary, 'Differs from the recommended advert settings');
});

test('summary: wording never overclaims', () => {
  assert.strictEqual(RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'repeater').summary, 'No deviation from the recommended advert settings observed');
  assert.strictEqual(RA.verdict(iv(NONE, NONE), cfg(), 'repeater').summary, 'Not enough data to compare with the recommended advert settings');
});

test('verdict: lines in a fixed order, the source carried along', () => {
  const v = RA.verdict(iv(est(66 * H, 5), NONE), cfg(), 'room');
  assert.deepStrictEqual(plain(v.lines.map(l => l.key)), ['zero_hop', 'flood']);
  assert.deepStrictEqual(plain(v.source), { name: 'meshguide.dk', url: 'https://meshguide.dk/#/defaults' });
});

console.log('\n=== recommended-adverts.js: html ===');

test('html: empty for no verdict', () => {
  assert.strictEqual(RA.html(null), '');
});

test('html: status, one line per class with icon, text, command and source link', () => {
  const h = RA.html(RA.verdict(iv(est(23 * H, 20), est(2 * H, 6)), cfg(), 'repeater'));
  assert.match(h, /^<div class="rec-adverts" data-status="deviation"/);
  assert.strictEqual((h.match(/class="rec-adverts-line /g) || []).length, 2);
  assert.strictEqual((h.match(/data-level="warn"/g) || []).length, 2);
  assert.ok(h.includes('<code>set advert.interval 0</code>'));
  assert.ok(h.includes('<code>set flood.advert.interval 66</code>'));
  assert.strictEqual((h.match(/<a href="https:\/\/meshguide.dk\/#\/defaults" target="_blank" rel="noopener noreferrer">meshguide.dk<\/a>/g) || []).length, 2);
  assert.ok(h.includes('#ph-warning'));
  assert.ok(h.includes('<span class="sr-only">Deviation: </span>'));
  assert.strictEqual((h.match(/class="sr-only"/g) || []).length, 2, 'one label per line, none on the summary');
  assert.match(h, /<div class="rec-adverts-summary"><span class="status-warn">.*?<\/span><span>Differs from the recommended advert settings<\/span><\/div>/);
});

test('html: ok and unknown lines carry their own icons and labels', () => {
  const h = RA.html(RA.verdict(iv({ status: 'too_few', samples: 1 }, NONE), cfg(), 'repeater'));
  assert.ok(h.includes('data-level="ok"') && h.includes('#ph-check-circle') && h.includes('Not in conflict: '));
  assert.ok(h.includes('data-level="unknown"') && h.includes('#ph-question') && h.includes('Unknown: '));
});

test('html: operator text is escaped, a bad URL gives no link', () => {
  const h = RA.html(RA.verdict(iv(est(66 * H, 5), NONE), cfg({ sourceName: '<img src=x onerror=alert(1)>"', sourceUrl: 'javascript:alert(1)' }), 'repeater'));
  assert.ok(!h.includes('<img') && !h.includes('javascript:') && !h.includes('<a '));
  assert.ok(h.includes('&lt;img src=x onerror=alert(1)&gt;&quot;'));
  const q = RA.html(RA.verdict(iv(est(66 * H, 5), NONE), cfg({ sourceUrl: 'https://x.dk/?a="b"&c' }), 'repeater'));
  assert.ok(q.includes('href="https://x.dk/?a=&quot;b&quot;&amp;c"'));
});

test('fmtInterval: hours with one decimal, minutes below an hour', () => {
  assert.strictEqual(RA.fmtInterval(7200), '2 h');
  assert.strictEqual(RA.fmtInterval(5400), '1.5 h');
  assert.strictEqual(RA.fmtInterval(3599), '60 min');
  assert.strictEqual(RA.fmtInterval(120), '2 min');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
