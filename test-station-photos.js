#!/usr/bin/env node
/* #1017 M6 — unit tests for public/station-photos.js, the real production
 * file loaded into a vm context (no copies of the code under test). The
 * upload, review and node-page flow in a browser, with the real server and
 * ingestor, is test-issue-1017-m6-photo-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'station-photos.js');

function load(globals) {
  const ctx = Object.assign({ console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent }, globals);
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC_PATH, 'utf8'), ctx, { filename: SRC_PATH });
  return ctx.MCStationPhotos;
}

const SP = load();
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
// Values from the vm context are from another realm: compare as JSON.
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK = 'ab'.repeat(32);
const ID = '0123456789abcdef';

// ── Downscale: the long edge to at most 2048 px (M5 expects ≤ 2048) ──────
test('fitSize brings the long edge down to the limit and keeps the aspect', () => {
  eq(SP.fitSize(4608, 3456, 2048), { width: 2048, height: 1536, scaled: true });
  eq(SP.fitSize(3456, 4608, 2048), { width: 1536, height: 2048, scaled: true });
  eq(SP.fitSize(4000, 4000, 2048), { width: 2048, height: 2048, scaled: true });
  eq(SP.fitSize(2049, 1000, 2048), { width: 2048, height: 1000, scaled: true }); // 999.5 rounds up
});

test('fitSize never enlarges, and the limit itself is kept as it is', () => {
  eq(SP.fitSize(2048, 1024, 2048), { width: 2048, height: 1024, scaled: false });
  eq(SP.fitSize(640, 480, 2048), { width: 640, height: 480, scaled: false });
  eq(SP.fitSize(1, 1, 2048), { width: 1, height: 1, scaled: false });
});

test('fitSize keeps a very thin image at least 1 px wide', () => {
  eq(SP.fitSize(20000, 3, 2048), { width: 2048, height: 1, scaled: true });
});

test('fitSize refuses what is no image size', () => {
  for (const [w, h] of [[0, 10], [10, 0], [-1, 5], [NaN, 5], [Infinity, 5], ['400', '300'], [null, 3]]) {
    assert.strictEqual(SP.fitSize(w, h, 2048), null, JSON.stringify([w, h]));
  }
});

test('the client limit is 2048 px and the photo is sent as a JPEG', () => {
  assert.strictEqual(SP.MAX_EDGE, 2048);
  assert.strictEqual(SP.OUTPUT_TYPE, 'image/jpeg');
  assert.ok(SP.JPEG_QUALITY > 0.5 && SP.JPEG_QUALITY <= 0.92, String(SP.JPEG_QUALITY));
  assert.strictEqual(SP.ACCEPT, 'image/jpeg,image/png');
});

// ── URLs: built only from a hex key and a 16-hex photo id ────────────────
test('photoUrl names the public route, the thumbnail by ?size=thumb', () => {
  assert.strictEqual(SP.photoUrl(PK, ID, 'thumb'), '/api/nodes/' + PK + '/photo/' + ID + '.jpg?size=thumb');
  assert.strictEqual(SP.photoUrl(PK, ID), '/api/nodes/' + PK + '/photo/' + ID + '.jpg');
  assert.strictEqual(SP.photoUrl(PK.toUpperCase(), ID, 'thumb'), '/api/nodes/' + PK + '/photo/' + ID + '.jpg?size=thumb');
});

test('photoUrl builds nothing from a malformed key or id', () => {
  for (const [pk, id] of [[PK, '0123456789abcde'], [PK, '0123456789abcdef0'], [PK, '0123456789ABCDEF'], [PK, '../../etc/passwd'],
    [PK, '0123456789abcde/'], ['zz' + PK.slice(2), ID], [PK.slice(2), ID], [PK, null], [null, ID], [PK + '/x', ID]]) {
    assert.strictEqual(SP.photoUrl(pk, id, 'thumb'), '', JSON.stringify([pk, id]));
  }
});

// ── /station photos ──────────────────────────────────────────────────────
test('stationPhotos keeps the well-formed approved photos of shown details', () => {
  const good = { id: ID, width: 1600, height: 1200, approvedAt: 1764547200000 };
  const r = { details: { antennaType: 'omni' }, approvedAt: 1, photos: [good, { id: 'nothex', width: 1, height: 1 },
    { id: 'fedcba9876543210', width: 0, height: 5 }, { id: 'fedcba9876543211', width: 5.5, height: 5 }, null, 'x'] };
  eq(SP.stationPhotos(r), [good]);
});

test('stationPhotos shows nothing when the details are stale, gone or not given', () => {
  const photos = [{ id: ID, width: 10, height: 10, approvedAt: 1 }];
  assert.strictEqual(SP.stationPhotos({ details: { antennaType: 'omni' }, stale: true, photos }).length, 0);
  assert.strictEqual(SP.stationPhotos({ details: null, photos }).length, 0);
  assert.strictEqual(SP.stationPhotos(null).length, 0);
  assert.strictEqual(SP.stationPhotos({ details: { antennaType: 'omni' }, photos: 'x' }).length, 0);
});

test('stationPhotos lists at most the server cap (10) and no id twice', () => {
  const many = [];
  for (let i = 0; i < 14; i++) many.push({ id: ID.slice(0, 14) + String(10 + i), width: 10, height: 10 });
  many.push(Object.assign({}, many[0]));
  const got = SP.stationPhotos({ details: { installation: 'mast' }, photos: many });
  assert.strictEqual(got.length, 10);
  assert.strictEqual(new Set(got.map(p => p.id)).size, 10);
});

// ── Owner upload: errors and status ──────────────────────────────────────
test('uploadErrorText explains every refusal of the upload route', () => {
  const cases = { 403: /closed/i, 404: /no longer/i, 409: /proven or approved/i, 413: /too large/i, 415: /JPEG or PNG/,
    422: /smaller/i, 429: /too many/i, 503: /busy/i };
  for (const [st, re] of Object.entries(cases)) {
    const t = SP.uploadErrorText({ status: Number(st), message: 'server text' });
    assert.ok(re.test(t), st + ': ' + t);
  }
  assert.strictEqual(SP.uploadErrorText({ status: 500, message: 'could not store the photo' }), 'could not store the photo');
  assert.ok(SP.uploadErrorText(null).length > 0);
  // M5 N3 (review PR#1102 F3): a JPEG too heavy in its form is told to save
  // it as a baseline JPEG.
  const heavy = SP.uploadErrorText({ status: 413, message: 'the photo is too large to process in this JPEG form: save it as a baseline JPEG or smaller' });
  assert.ok(/baseline/i.test(heavy) && !/too large/i.test(heavy), heavy);
});

test('photoStatusInfo follows the photo from the queue to the node page', () => {
  assert.strictEqual(SP.photoStatusInfo({ status: 'queued' }).kind, 'info');
  assert.ok(/review/i.test(SP.photoStatusInfo({ status: 'pending' }).text));
  const ok = SP.photoStatusInfo({ status: 'approved' });
  assert.strictEqual(ok.kind, 'success');
  assert.ok(/node page/i.test(ok.text));
  const err = SP.photoStatusInfo({ status: 'error', error: 'photo storage is full' });
  assert.strictEqual(err.kind, 'error');
  assert.ok(err.text.indexOf('photo storage is full') >= 0, err.text);
  assert.ok(/rejected, replaced, or not reviewed in time/i.test(SP.photoStatusInfo({ status: "gone" }).text));
});

test('keepPolling: only while the photo waits for the ingestor or the review', () => {
  assert.strictEqual(SP.keepPolling({ status: 'queued' }), true);
  assert.strictEqual(SP.keepPolling({ status: 'pending' }), true);
  for (const s of ['approved', 'error', 'gone', '']) assert.strictEqual(SP.keepPolling({ status: s }), false, s);
  assert.strictEqual(SP.keepPolling(null), false);
});

test('sizeText says what is sent, and what it came from when reduced', () => {
  assert.strictEqual(SP.sizeText({ width: 2048, height: 1536, bytes: 421888, srcWidth: 4608, srcHeight: 3456, scaled: true }),
    '2048 × 1536 px, 412 kB (reduced from 4608 × 3456)');
  assert.strictEqual(SP.sizeText({ width: 640, height: 480, bytes: 1536000, srcWidth: 640, srcHeight: 480, scaled: false }),
    '640 × 480 px, 1.5 MB');
  assert.strictEqual(SP.sizeText({ width: 1, height: 1, bytes: 300, scaled: false }), '1 × 1 px, 1 kB');
});

// ── Admin review ─────────────────────────────────────────────────────────
test('the review checklist names people, house numbers, plates, screens and text', () => {
  const all = SP.CHECKLIST.join(' | ');
  for (const re of [/people|faces/i, /house numbers/i, /number plates/i, /screens/i, /text/i]) assert.ok(re.test(all), String(re));
});

test('photoDecisions: approve and reject a pending photo; only remove an approved one', () => {
  eq(SP.photoDecisions({ status: 'pending' }), ['approve', 'reject']);
  eq(SP.photoDecisions({ status: 'approved' }), ['reject']);
  eq(SP.photoDecisions({ status: 'other' }), []);
  eq(SP.photoDecisions(null), []);
});

test('approveBlocked: the claim must be approved, then the checklist ticked', () => {
  assert.ok(/claim/i.test(SP.approveBlocked({ status: 'pending', servable: false }, true)));
  assert.ok(/checklist/i.test(SP.approveBlocked({ status: 'pending', servable: true }, false)));
  assert.strictEqual(SP.approveBlocked({ status: 'pending', servable: true }, true), '');
  // Both blocked: the claim comes first (review PR#1102 F10, mutant R12).
  const both = SP.approveBlocked({ status: 'pending', servable: false }, false);
  assert.ok(/claim/i.test(both) && !/checklist/i.test(both), both);
});

// ── The owner's upload: two on one page (review PR#1102 F9) ──────────────
// fakeDocument is just enough DOM for mountUploader: elements keep their
// properties, attributes and children.
function fakeDocument() {
  return {
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(), id: '', children: [], isConnected: true,
        appendChild(c) { this.children.push(c); return c; },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return k in attrs ? attrs[k] : null; },
        removeAttribute(k) { delete attrs[k]; },
        addEventListener() {},
      };
    },
  };
}

test('two uploads on one page: each is labelled by its own title, no id twice', () => {
  const doc = fakeDocument();
  const sp = load({ document: doc });
  const host = doc.createElement('div');
  const opts = { requestId: ID, request: () => new Promise(() => {}), createStatusPoller: () => ({ start() {}, cancel() {} }) };
  const ups = [sp.mountUploader(host, opts), sp.mountUploader(host, opts)];
  const ids = [];
  (function walk(n) { if (n.id) ids.push(n.id); n.children.forEach(walk); })(host);
  assert.strictEqual(ids.length, 2, 'ids: ' + ids);
  assert.strictEqual(new Set(ids).size, ids.length, 'an id twice: ' + ids);
  for (const u of ups) {
    const id = u.el.getAttribute('aria-labelledby');
    const title = u.el.children.find(c => c.id === id);
    assert.ok(id && title && title.tagName === 'H5', 'labelled by ' + id);
    u.destroy();
  }
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log('\ntest-station-photos.js: ' + passed + '/' + tests.length + ' passed');
})();
