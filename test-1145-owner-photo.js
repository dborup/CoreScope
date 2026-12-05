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
  for (const f of ['admin-key.js', 'station-photos.js', 'account-station.js', 'antenna-claims.js']) {
    vm.runInContext(fs.readFileSync(pub(f), 'utf8'), ctx, { filename: pub(f) });
  }
  return ctx;
}

const ctx = load();
const AC = ctx.AntennaClaims, SP = ctx.MCStationPhotos, AS = ctx.AccountStation;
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

// The change log's answer (GET /api/account/nodes/{pk}/history) with an
// owner's edit waiting for review; review is what the server says now.
const HELD_ID = '0123456789abcdef';
function history(review, entries) {
  const h = { pubkey: PK, entries };
  if (review) h.review = review;
  return h;
}
const mineHeld = (op, extra) => Object.assign({ at: 3, by: 'You', mine: true, via: 'link', tier: 'verified', detailsOp: op, status: 'proven', inForce: false },
  op === 'set' ? { requestId: HELD_ID, details: { antennaType: 'yagi' } } : {}, extra || {});
// A co-owner's held edit: the server never sends its id.
const coHeld = (op) => ({ at: 4, by: 'Co-owner A', via: 'link', tier: 'verified', detailsOp: op, status: 'proven', inForce: false });
const inForceEntry = { at: 1, by: 'You', mine: true, via: 'link', tier: 'verified', detailsOp: 'set', status: 'approved', inForce: true };

test('heldDetailsEdit: the owner\'s own details edit that waits for review, under probation and under an objection alike (review PR#1148 G1, N2)', () => {
  for (const review of ['probation', 'objection', undefined]) {
    eq(AS.heldDetailsEdit(history(review, [mineHeld('set'), inForceEntry])), { mine: true, requestId: HELD_ID }, String(review));
    eq(AS.heldDetailsEdit(history(review, [mineHeld('clear'), inForceEntry])), { mine: true, requestId: '' }, String(review));
  }
  // The id of the newest held details set: entries come newest first.
  eq(AS.heldDetailsEdit(history('probation', [mineHeld('clear'), mineHeld('set', { at: 2, requestId: 'fedcba9876543210' }), mineHeld('set', { at: 1 })])),
    { mine: true, requestId: 'fedcba9876543210' });
  // A details set whose answer has no id: held, with no id to upload to.
  eq(AS.heldDetailsEdit(history('probation', [Object.assign(mineHeld('set'), { requestId: undefined })])), { mine: true, requestId: '' });
});

test('heldDetailsEdit: a co-owner\'s held details edit holds the node too, with no id (owner decision 2026-12-04)', () => {
  for (const op of ['set', 'clear']) {
    eq(AS.heldDetailsEdit(history(undefined, [coHeld(op), inForceEntry])), { mine: false, requestId: '' }, op);
    // Next to the viewer's own held set: that one's id.
    eq(AS.heldDetailsEdit(history('objection', [coHeld(op), mineHeld('set')])), { mine: true, requestId: HELD_ID }, op);
  }
});

// An advert claim that sets or clears details and waits (owner decision
// 2026-12-05): the change log lists it as "Advert claim", never mine and
// never with an id.
const advertHeld = (op) => ({ at: 5, by: 'Advert claim', via: 'advert', detailsOp: op, status: 'proven', inForce: false });

test('heldDetailsEdit: a held advert claim with details holds the node too, with no id (owner decision 2026-12-05)', () => {
  for (const op of ['set', 'clear']) {
    eq(AS.heldDetailsEdit(history(undefined, [advertHeld(op), inForceEntry])), { mine: false, requestId: '' }, op);
    // An id on it is never offered: it is not the viewer's.
    eq(AS.heldDetailsEdit(history(undefined, [Object.assign(advertHeld(op), { requestId: HELD_ID })])), { mine: false, requestId: '' }, op);
    // Next to the viewer's own held set: that one's id.
    eq(AS.heldDetailsEdit(history('probation', [advertHeld(op), mineHeld('set')])), { mine: true, requestId: HELD_ID }, op);
  }
});

test('heldDetailsEdit: nothing for a decided edit or advert claim, a held height-only one, or no answer', () => {
  for (const entries of [
    [Object.assign(mineHeld('set'), { status: 'approved', inForce: true })],
    [Object.assign(mineHeld('set'), { status: 'rejected' })],
    [Object.assign(mineHeld('set'), { status: 'superseded' })],
    [Object.assign(coHeld('set'), { status: 'rejected' })],
    [{ at: 3, by: 'You', mine: true, via: 'link', heightOp: 'set', heightM: 12, status: 'proven', inForce: false }],
    [{ at: 3, by: 'Co-owner A', via: 'link', heightOp: 'set', heightM: 12, status: 'proven', inForce: false }],
    [Object.assign(advertHeld('set'), { status: 'rejected' })],
    [Object.assign(advertHeld('set'), { status: 'approved', inForce: true })],
    [{ at: 5, by: 'Advert claim', via: 'advert', heightOp: 'set', heightM: 12, status: 'proven', inForce: false }],
    [inForceEntry],
    [],
  ]) {
    assert.strictEqual(AS.heldDetailsEdit(history('objection', entries)), null, JSON.stringify(entries));
  }
  for (const h of [null, undefined, {}, { entries: null }]) assert.strictEqual(AS.heldDetailsEdit(h), null);
});

test('savedPhotoOffered: a verified owner never gets the upload under "Saved." (the Station block has the one for a held edit)', () => {
  assert.strictEqual(AC.savedPhotoOffered(verified, on), false);
  assert.strictEqual(AC.savedPhotoOffered(selfReported, on), true);
});

test('ownerPhotoState: while the owner\'s own details edit waits for review, a note and that edit\'s upload instead of the button, with or without details in force (review PR#1148 G1)', () => {
  for (const review of ['probation', 'objection']) {
    const held = AS.heldDetailsEdit(history(review, [mineHeld('set')]));
    for (const [link, st] of [[verified, details], [verified, null], [verified, { details: null }], [selfReported, details]]) {
      const s = AC.ownerPhotoState(link, st, on, held);
      const at = JSON.stringify([review, link, st]);
      assert.strictEqual(s.show, true, at);
      assert.strictEqual(s.enabled, false, at);
      assert.strictEqual(s.note, true, at);
      assert.strictEqual(s.claimId, HELD_ID, at);
      assert.ok(/administrator/i.test(s.reason) && /photo/i.test(s.reason), s.reason);
      assert.ok(!/save station details first/i.test(s.reason), at + ' ' + s.reason);
    }
  }
  // Nothing held: the permanent button as before.
  eq(AC.ownerPhotoState(verified, details, on, null), { show: true, enabled: true, reason: '' });
  eq(AC.ownerPhotoState(verified, details, on, AS.heldDetailsEdit(history('objection', [inForceEntry]))), { show: true, enabled: true, reason: '' });
  // Photos off or no link: still nothing.
  const held = { mine: true, requestId: HELD_ID };
  eq(AC.ownerPhotoState(verified, details, { photosEnabled: false }, held), { show: false, enabled: false, reason: '' });
  eq(AC.ownerPhotoState(null, details, on, held), { show: false, enabled: false, reason: '' });
});

test('ownerPhotoState: a co-owner\'s held edit, a held advert claim, or one with no id, gives the neutral note and no upload, naming nobody (owner decisions 2026-12-04, 2026-12-05)', () => {
  for (const held of [AS.heldDetailsEdit(history(undefined, [coHeld('set')])), AS.heldDetailsEdit(history(undefined, [coHeld('clear')])),
    AS.heldDetailsEdit(history(undefined, [advertHeld('set')])), AS.heldDetailsEdit(history(undefined, [advertHeld('clear')])),
    { mine: true, requestId: '' }, { mine: true, requestId: 'not-an-id' }, { mine: false, requestId: HELD_ID }]) {
    for (const st of [details, null]) {
      const s = AC.ownerPhotoState(verified, st, on, held);
      assert.ok(s.show && !s.enabled && s.note && s.claimId === '', JSON.stringify([held, s]));
      assert.strictEqual(s.reason, 'Station details for this node wait for the administrator. A photo can be added once they are decided.');
    }
  }
});

test('uploadPathOf: the claim route by default, the owner route when given', () => {
  assert.strictEqual(SP.uploadPathOf({ requestId: '0123456789abcdef' }), '/antenna-claims/requests/0123456789abcdef/photo');
  assert.strictEqual(SP.uploadPathOf({ requestId: '0123456789abcdef', uploadPath: '/account/nodes/' + PK + '/photo' }), '/account/nodes/' + PK + '/photo');
});

test('uploadErrorText: the owner route explains its own refusals', () => {
  assert.ok(/save station details first/i.test(SP.uploadErrorText({ status: 409 }, true)));
  assert.ok(/save station details first/i.test(SP.uploadErrorText({ status: 409, message: 'save station details first: a photo is added to the station details in force' }, true)));
  // Review PR#1148 G1: an owner's details edit waits for review.
  const held = SP.uploadErrorText({ status: 409, message: 'station details for this node wait for the administrator: a photo can be added once they are decided' }, true);
  assert.ok(/wait for the administrator/i.test(held) && !/save station details first/i.test(held), held);
  assert.ok(/verified owner/i.test(SP.uploadErrorText({ status: 403, message: 'only a signed-in, verified owner of this node can add a photo here' }, true)));
  assert.ok(/closed/i.test(SP.uploadErrorText({ status: 403, message: 'station photos are disabled' }, true)));
  assert.ok(/position|cannot/i.test(SP.uploadErrorText({ status: 404 }, true)));
  // The shared ones are unchanged, and the claim route keeps its texts.
  assert.ok(/too many/i.test(SP.uploadErrorText({ status: 429 }, true)));
  assert.ok(/proven or approved/i.test(SP.uploadErrorText({ status: 409 })));
  assert.ok(/no longer/i.test(SP.uploadErrorText({ status: 404 })));
});

// ── Review PR#1148 J1/J2: the owner hint under review ───────────────────
function fakeBody() {
  const hint = { textContent: '' }, line = { textContent: '', hidden: true };
  return { hint, line, querySelector(sel) { return sel === '.acst-owner-hint' ? hint : sel === '.acst-review' ? line : null; } };
}

test('J1: applyOwnerReview passes the review to ownerHint (the history callback wiring)', () => {
  const body = fakeBody(), view = { link: verified };
  AC.applyOwnerReview(body, view, 'Another owner objected.', 'objection');
  assert.ok(/waits for the administrator/i.test(body.hint.textContent), body.hint.textContent);
  assert.strictEqual(body.line.textContent, 'Another owner objected.');
  assert.strictEqual(body.line.hidden, false);
  const ok = fakeBody();
  AC.applyOwnerReview(ok, { link: verified }, '', '');
  assert.ok(/used straight away/i.test(ok.hint.textContent), ok.hint.textContent);
  assert.strictEqual(ok.line.hidden, true);
});

test('J2: before /history answers the hint never promises "used straight away"', () => {
  const pending = AC.ownerHintFor({ link: verified });
  assert.ok(!/straight away|waits for the administrator/i.test(pending), pending);
  assert.ok(/own this node/i.test(pending), pending);
  const view = { link: verified };
  AC.applyOwnerReview(fakeBody(), view, '', '');
  assert.ok(/straight away/i.test(AC.ownerHintFor(view)), 'known state survives a form redraw');
  const held = { link: verified };
  AC.applyOwnerReview(fakeBody(), held, 'x', 'probation');
  assert.ok(/waits for the administrator/i.test(AC.ownerHintFor(held)));
});

test('J2: a failed /history settles the hint to the default instead of leaving it neutral', () => {
  const body = fakeBody(), view = { link: verified };
  AC.settleOwnerHint(body, view, null);
  assert.ok(/straight away/i.test(body.hint.textContent), body.hint.textContent);
  const known = fakeBody(), v2 = { link: verified };
  AC.applyOwnerReview(known, v2, 'x', 'objection');
  AC.settleOwnerHint(known, v2, null);
  assert.ok(/waits for the administrator/i.test(known.hint.textContent), 'settle never overrides a known state');
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log('\ntest-1145-owner-photo.js: ' + passed + '/' + tests.length + ' passed');
})();
