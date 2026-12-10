#!/usr/bin/env node
/* #1018 M2d — unit tests for station data through owner links: the pure
 * helpers of public/account-station.js and the radio and power inputs of
 * public/antenna-claims.js (#1017 M3 values in the shared form), the real
 * production files loaded into a vm context. The owner's golden path in a
 * browser is test-1018-m2d-station-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const pub = (f) => path.join(__dirname, 'public', f);

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, encodeURIComponent, URLSearchParams };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of ['antenna-height.js', 'admin-key.js', 'hardware.js', 'antenna-claims.js', 'account-links.js', 'account-station.js']) {
    vm.runInContext(fs.readFileSync(pub(f), 'utf8'), ctx, { filename: pub(f) });
  }
  return ctx;
}

const ctx = load();
const AC = ctx.AntennaClaims, AS = ctx.AccountStation;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

// ── The radio and power inputs: the server's bounds and grids ───────────
test('parseStationFields accepts every bound on the grid, empty is not given', () => {
  eq(AC.parseStationFields({}).values, {});
  eq(AC.parseStationFields({ txPowerDbm: '', cableLossDb: ' ' }).values, {});
  const ok = [
    ['txPowerDbm', '-9', -9], ['txPowerDbm', '37', 37], ['txPowerDbm', '22,5', 22.5], ['txPowerDbm', '−2', -2],
    ['cableLossDb', '0', 0], ['cableLossDb', '20', 20], ['cableLossDb', '1.50', 1.5],
    ['azimuthDeg', '0', 0], ['azimuthDeg', '359', 359],
    ['batteryWh', '0.1', 0.1], ['batteryWh', '5000', 5000], ['solarW', '0.1', 0.1], ['solarW', '500', 500]
  ];
  for (const [k, raw, want] of ok) {
    const r = AC.parseStationFields({ [k]: raw });
    assert.strictEqual(r.error, undefined, k + ' ' + raw + ': ' + r.error);
    assert.strictEqual(r.values[k], want, k + ' ' + raw);
  }
  const both = AC.parseStationFields({ azimuthDeg: '90', beamwidthDeg: '10' });
  eq(both.values, { azimuthDeg: 90, beamwidthDeg: 10 });
  eq(AC.parseStationFields({ azimuthDeg: '90', beamwidthDeg: '180' }).values.beamwidthDeg, 180);
});

test('parseStationFields refuses past each bound and off the grid, naming the field', () => {
  const bad = [
    ['txPowerDbm', '-9.1'], ['txPowerDbm', '37.1'], ['txPowerDbm', '22.55'], ['txPowerDbm', 'x'],
    ['cableLossDb', '-0.1'], ['cableLossDb', '20.1'],
    ['azimuthDeg', '-1'], ['azimuthDeg', '360'], ['azimuthDeg', '90.5'],
    ['batteryWh', '0'], ['batteryWh', '5000.1'], ['solarW', '0'], ['solarW', '500.1']
  ];
  for (const [k, raw] of bad) {
    const r = AC.parseStationFields({ [k]: raw });
    assert.ok(r.error, k + ' ' + raw + ' accepted');
    assert.strictEqual(r.field, k, k + ' ' + raw);
  }
  for (const bw of ['9', '181']) {
    const r = AC.parseStationFields({ azimuthDeg: '90', beamwidthDeg: bw });
    assert.strictEqual(r.field, 'beamwidthDeg', 'beamwidth ' + bw);
  }
  const lone = AC.parseStationFields({ beamwidthDeg: '60' });
  assert.strictEqual(lone.field, 'beamwidthDeg', 'a beamwidth without a direction');
});

test('stationFieldsShown follows the server cross-field rules', () => {
  eq(AC.stationFieldsShown('omni', {}), { txPowerDbm: true, cableLossDb: true, azimuthDeg: false, beamwidthDeg: false, batteryWh: false, solarW: false });
  const y = AC.stationFieldsShown('yagi', { solar: true, battery: true });
  assert.ok(y.azimuthDeg && y.beamwidthDeg && y.batteryWh && y.solarW);
  assert.ok(AC.stationFieldsShown('panel', {}).azimuthDeg);
  assert.ok(!AC.stationFieldsShown('', { mains: true }).batteryWh);
});

test('buildClaimBody sends the typed radio and power values the rules allow', () => {
  const choice = (det) => ({ height: { op: 'keep' }, details: Object.assign({ op: 'set', power: {} }, det) });
  let r = AC.buildClaimBody(choice({ antennaType: 'yagi', power: { solar: true }, stationRaw: { txPowerDbm: '22', cableLossDb: '1.5', azimuthDeg: '270', beamwidthDeg: '60', solarW: '20' } }));
  eq(r.body.details, { antennaType: 'yagi', power: ['solar'], txPowerDbm: 22, cableLossDb: 1.5, azimuthDeg: 270, beamwidthDeg: 60, solarW: 20 });
  // A value whose condition does not hold is not sent (the input is hidden).
  r = AC.buildClaimBody(choice({ antennaType: 'omni', stationRaw: { azimuthDeg: '270', batteryWh: '50', txPowerDbm: '20' } }));
  eq(r.body.details, { antennaType: 'omni', txPowerDbm: 20 });
  r = AC.buildClaimBody(choice({ antennaType: 'omni', stationRaw: { txPowerDbm: '99' } }));
  assert.strictEqual(r.field, 'txPowerDbm');
  assert.ok(/-9 to 37/.test(r.error), r.error);
  // Without the inputs (an older caller), the kept values still go through.
  r = AC.buildClaimBody(choice({ antennaType: 'omni', kept: { txPowerDbm: 14 } }));
  eq(r.body.details, { antennaType: 'omni', txPowerDbm: 14 });
});

// ── Owner mode ──────────────────────────────────────────────────────────
test('ownerHint names the tier; reviewText explains probation and objections', () => {
  assert.ok(/verified owner/.test(AS.ownerHint({ tier: 'verified' })));
  assert.ok(/admin login/.test(AS.ownerHint({ tier: 'self_reported' })));
  assert.ok(/no code/.test(AS.ownerHint({ tier: 'verified' })));
  assert.strictEqual(AS.reviewText('', null), '');
  assert.ok(/already had an owner/.test(AS.reviewText('probation', Date.UTC(2026, 11, 5))));
  assert.ok(/objected/.test(AS.reviewText('objection')));
});

test('savedText: applied at once (free text included, owner decision 2026-12-03), or sent for review', () => {
  eq(AS.savedText('').kind, 'success');
  assert.ok(/shows it now/.test(AS.savedText('').text));
  // An older caller still passing the free-text flag gets the same line:
  // nothing but a photo waits for the administrator.
  eq(AS.savedText('', true), AS.savedText(''));
  assert.ok(!/administrator/.test(AS.savedText('', true).text), AS.savedText('', true).text);
  const r = AS.savedText('probation');
  assert.strictEqual(r.kind, 'info');
  assert.ok(/Sent to the administrator/.test(r.text));
  assert.ok(/Sent to the administrator/.test(AS.savedText('objection').text));
});

test('no free-text hold on the page: the owner hint does not say a contact or model text waits', () => {
  assert.strictEqual(AS.heldFreeText, undefined);
  for (const tier of ['verified', 'self_reported']) {
    const h = AS.ownerHint({ tier });
    assert.ok(!/administrator/.test(h) && !/contact/.test(h), h);
    assert.ok(/used straight away/.test(h), h);
  }
});

test('ownerHint under probation or an objection: no "used straight away", it waits for the administrator (review PR#1148 round 3, N2)', () => {
  for (const tier of ['verified', 'self_reported']) {
    for (const review of ['probation', 'objection']) {
      const h = AS.ownerHint({ tier }, review);
      assert.ok(!/straight away/.test(h), h);
      assert.ok(/waits for the administrator/.test(h), h);
      assert.ok(/no code/.test(h), h);
    }
    assert.strictEqual(AS.ownerHint({ tier }, ''), AS.ownerHint({ tier }));
  }
});

test('saveError maps every refusal to the owner’s words', () => {
  for (const [status, re] of [[404, /not an owner/], [403, /cannot be changed/], [429, /Too many/], [401, /signed out/]]) {
    assert.ok(re.test(AS.saveError({ status })), String(status));
  }
  assert.strictEqual(AS.saveError({ status: 400, message: 'heightM must be 0-100 m' }), 'heightM must be 0-100 m');
});

test('historyRows: who, when, what and status; an approved row out of force reads Replaced', () => {
  const rows = AS.historyRows([
    { at: Date.UTC(2026, 11, 2, 12), by: 'You', mine: true, via: 'link', tier: 'self_reported', heightOp: 'set', heightM: 12, status: 'approved', inForce: true },
    { at: Date.UTC(2026, 11, 2, 11), by: 'Co-owner A', via: 'link', tier: 'verified', detailsOp: 'set', details: { antennaType: 'yagi' }, status: 'proven', inForce: false },
    { at: Date.UTC(2026, 11, 2, 10), by: 'Advert claim', via: 'advert', heightOp: 'clear', detailsOp: 'clear', status: 'approved', inForce: false },
    { at: Date.UTC(2026, 11, 2, 9), by: 'A former owner', via: 'link', heightOp: 'set', heightM: 9, status: 'superseded', inForce: false }
  ], (d) => 'antenna ' + d.antennaType);
  eq(rows.map((r) => r.who), ['You (admin login)', 'Co-owner A', 'Advert claim', 'A former owner']);
  eq(rows.map((r) => r.status), ['In use', 'Waiting for the administrator', 'Replaced', 'Replaced']);
  eq(rows.map((r) => r.what), ['height 12.0 m', 'details: antenna yagi', 'height removed; details removed', 'height 9.0 m']);
  assert.ok(rows[0].inForce && rows[0].mine && !rows[1].inForce);
  eq(AS.historyRows(null), []);
});

// ownerLink: signed out, accounts off, an owner, not an owner.
test('ownerLink resolves with the account link or null', async () => {
  const pk = 'cd'.repeat(32);
  ctx.Account = undefined;
  assert.strictEqual(await AS.ownerLink(pk), null);
  const link = { pubkey: pk, tier: 'verified' };
  let enabled = false;
  ctx.Account = { boot: () => Promise.resolve(), enabled: () => enabled, linkFor: (k) => (k === pk ? link : null) };
  assert.strictEqual(await AS.ownerLink(pk), null, 'accounts off');
  enabled = true;
  assert.strictEqual(await AS.ownerLink(pk), link);
  assert.strictEqual(await AS.ownerLink('ef'.repeat(32)), null);
  ctx.Account = { boot: () => Promise.reject(new Error('x')), enabled: () => true, linkFor: () => link };
  assert.strictEqual(await AS.ownerLink(pk), null, 'boot failed');
});

// save: the POST, then the applied status; a refusal and an ingestor error.
test('save waits for the ingestor and reports its outcome', async () => {
  const pk = 'cd'.repeat(32);
  const calls = [];
  let outcome = { status: 'done' };
  ctx.Account = {
    call: (m, p, b) => { calls.push([m, p, b]); return p.indexOf('/station') > 0 && b && b.heightM === 99 ? Promise.reject(Object.assign(new Error('x'), { status: 404 })) : Promise.resolve({ requestId: 'f'.repeat(32), review: '' }); },
    waitApplied: (id, alive, done) => { assert.strictEqual(id, 'f'.repeat(32)); assert.ok(alive()); done(outcome); }
  };
  const r = await AS.save(pk, { heightM: 12 }, () => true);
  eq(r, { review: '', requestId: 'f'.repeat(32) });
  eq(calls[0], ['POST', '/account/nodes/' + pk + '/station', { heightM: 12 }]);
  outcome = { status: 'error', error: 'you are not an owner of this node' };
  await assert.rejects(AS.save(pk, { heightM: 12 }, () => true), /not an owner of this node/);
  await assert.rejects(AS.save(pk, { heightM: 99 }, () => true), /not an owner of this node any more/);
  outcome = { status: 'timeout' };
  await assert.rejects(AS.save(pk, { heightM: 12 }, () => true), /No answer yet/);
});

// #1017 M6 hook (review PR#1102 F4): a saved edit that sets details offers
// its request id, its claim row's id, to the photo upload while photos are
// on; never without details, with photos off or with a malformed id.
test('ownerPhotoClaim: the claim id of the saved edit, only with details and photos on', () => {
  const id = 'a'.repeat(32), on = { photosEnabled: true }, d = { details: { antennaType: 'omni' } };
  assert.strictEqual(AC.ownerPhotoClaim(d, id, on), id);
  assert.strictEqual(AC.ownerPhotoClaim({ heightM: 12 }, id, on), null);
  assert.strictEqual(AC.ownerPhotoClaim({ clearDetails: true }, id, on), null);
  assert.strictEqual(AC.ownerPhotoClaim(d, id, { photosEnabled: false }), null);
  assert.strictEqual(AC.ownerPhotoClaim(d, id, {}), null);
  assert.strictEqual(AC.ownerPhotoClaim(d, 'not-an-id', on), null);
  assert.strictEqual(AC.ownerPhotoClaim(d, undefined, on), null);
});

// Clear-only removal for a node without a position (review PR#1095 N4).
test('removeBody: clears the height, and the details only when the site has them', () => {
  eq(AS.removeBody(true), { clear: true, clearDetails: true });
  eq(AS.removeBody(false), { clear: true });
});
test('removedText: the line after a removal, or the review wait', () => {
  assert.strictEqual(AS.removedText('').kind, 'success');
  assert.ok(/removed/i.test(AS.removedText('').text));
  assert.strictEqual(AS.removedText('probation').kind, 'info');
  assert.ok(/administrator/.test(AS.removedText('probation').text));
});
test('removeBody is a clear-only edit: nothing in it sets a value', () => {
  for (const d of [true, false]) {
    const b = AS.removeBody(d);
    assert.ok(!('heightM' in b) && !('details' in b));
  }
});

// No HTML sink: every server string reaches the page through textContent.
test('account-station.js has no HTML sinks', () => {
  const src = fs.readFileSync(pub('account-station.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
    } catch (e) {
      console.error('FAIL ' + t.name + '\n  ' + (e && e.stack || e));
      process.exitCode = 1;
    }
  }
  console.log(`test-1018-m2d-station.js: ${passed}/${tests.length} passed`);
})();
