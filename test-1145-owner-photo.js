#!/usr/bin/env node
/* #1145 — unit tests for the signed-in owner's permanent photo upload: the
 * pure helpers of public/antenna-claims.js and public/station-photos.js,
 * the real production files loaded into a vm context. The flow in a
 * browser, with the real server and ingestor, is
 * test-issue-1145-owner-photo-e2e.js. */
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
  for (const f of ['admin-key.js', 'station-photos.js', 'antenna-claims.js']) {
    vm.runInContext(fs.readFileSync(pub(f), 'utf8'), ctx, { filename: pub(f) });
  }
  return ctx;
}

const ctx = load();
const AC = ctx.AntennaClaims, SP = ctx.MCStationPhotos;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK = 'ab'.repeat(32);
const verified = { pubkey: PK, tier: 'verified' };
const selfReported = { pubkey: PK, tier: 'self_reported' };
const on = { photosEnabled: true };
const details = { details: { antennaType: 'omni' }, approvedAt: 1 };

test('ownerPhotoState: enabled for a verified owner with station details in force', () => {
  eq(AC.ownerPhotoState(verified, details, on), { show: true, enabled: true, reason: '' });
});

test('ownerPhotoState: shown but disabled, with the reason, without station details', () => {
  for (const st of [null, { details: null }, { details: null, stale: true }, { details: { antennaType: 'omni' }, stale: true }, {}]) {
    const s = AC.ownerPhotoState(verified, st, on);
    assert.strictEqual(s.show, true, JSON.stringify(st));
    assert.strictEqual(s.enabled, false, JSON.stringify(st));
    assert.strictEqual(s.reason, 'Save station details first.', JSON.stringify(st));
  }
});

test('ownerPhotoState: a self-reported owner sees it disabled and is told why', () => {
  const s = AC.ownerPhotoState(selfReported, details, on);
  assert.strictEqual(s.show, true);
  assert.strictEqual(s.enabled, false);
  assert.ok(/verified|advert/i.test(s.reason), s.reason);
});

test('ownerPhotoState: nothing without a link or with photos off', () => {
  for (const [link, cfg] of [[null, on], [undefined, on], [verified, { photosEnabled: false }], [verified, {}], [verified, null]]) {
    eq(AC.ownerPhotoState(link, details, cfg), { show: false, enabled: false, reason: '' }, JSON.stringify([link, cfg]));
  }
});

test('ownerPhotoPath: the account route of the node, lower-cased', () => {
  assert.strictEqual(AC.ownerPhotoPath(PK.toUpperCase()), '/account/nodes/' + PK + '/photo');
});

test('savedPhotoOffered: the upload under "Saved." is for owners without the permanent one', () => {
  assert.strictEqual(AC.savedPhotoOffered(selfReported, on), true);
  assert.strictEqual(AC.savedPhotoOffered(null, on), true);
  assert.strictEqual(AC.savedPhotoOffered(verified, on), false);
  assert.strictEqual(AC.savedPhotoOffered(verified, { photosEnabled: false }), true);
});

test('savedPhotoOffered: an edit that waits for review gets the upload under its line again (review PR#1148 F1)', () => {
  const review = { photosEnabled: true, savedReview: true };
  assert.strictEqual(AC.savedPhotoOffered(verified, review), true);
  assert.strictEqual(AC.savedPhotoOffered(selfReported, review), true);
  assert.strictEqual(AC.savedPhotoOffered(verified, { photosEnabled: true, savedReview: false }), false);
});

test('ownerPhotoState: while the saved edit waits for review, a note and no button, with or without details in force (review PR#1148 F1)', () => {
  const review = { photosEnabled: true, savedReview: true };
  for (const [link, st] of [[verified, details], [verified, null], [verified, { details: null }], [selfReported, details]]) {
    const s = AC.ownerPhotoState(link, st, review);
    assert.strictEqual(s.show, true, JSON.stringify([link, st]));
    assert.strictEqual(s.enabled, false, JSON.stringify([link, st]));
    assert.strictEqual(s.note, true, JSON.stringify([link, st]));
    assert.ok(/administrator/i.test(s.reason) && /photo/i.test(s.reason), s.reason);
    assert.ok(!/save station details first/i.test(s.reason), s.reason);
  }
  // Photos off or no link: still nothing.
  eq(AC.ownerPhotoState(verified, details, { photosEnabled: false, savedReview: true }), { show: false, enabled: false, reason: '' });
  eq(AC.ownerPhotoState(null, details, review), { show: false, enabled: false, reason: '' });
});

test('uploadPathOf: the claim route by default, the owner route when given', () => {
  assert.strictEqual(SP.uploadPathOf({ requestId: '0123456789abcdef' }), '/antenna-claims/requests/0123456789abcdef/photo');
  assert.strictEqual(SP.uploadPathOf({ requestId: '0123456789abcdef', uploadPath: '/account/nodes/' + PK + '/photo' }), '/account/nodes/' + PK + '/photo');
});

test('uploadErrorText: the owner route explains its own refusals', () => {
  assert.ok(/save station details first/i.test(SP.uploadErrorText({ status: 409 }, true)));
  assert.ok(/verified owner/i.test(SP.uploadErrorText({ status: 403, message: 'only a signed-in, verified owner of this node can add a photo here' }, true)));
  assert.ok(/closed/i.test(SP.uploadErrorText({ status: 403, message: 'station photos are disabled' }, true)));
  assert.ok(/position|cannot/i.test(SP.uploadErrorText({ status: 404 }, true)));
  // The shared ones are unchanged, and the claim route keeps its texts.
  assert.ok(/too many/i.test(SP.uploadErrorText({ status: 429 }, true)));
  assert.ok(/proven or approved/i.test(SP.uploadErrorText({ status: 409 })));
  assert.ok(/no longer/i.test(SP.uploadErrorText({ status: 404 })));
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log('\ntest-1145-owner-photo.js: ' + passed + '/' + tests.length + ' passed');
})();
