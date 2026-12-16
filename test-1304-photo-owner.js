#!/usr/bin/env node
/* #1304 M3 — unit tests for public/station-photo-owner.js, the verified
 * owner's photo strip on the node page: the real production file in a vm
 * context with tests/fake-dom.js. The model of GET
 * /api/account/nodes/{pk}/photos, the order sent after ★ and ◀/▶, the
 * strip's state transitions (one write at a time, one re-read after the
 * ingestor applied it), and the requests a tap sends. The browser flow is
 * test-issue-1304-photos-e2e.js. */
'use strict';

const assert = require('assert');
const { El, makeDoc, makeClock, loadPublic, flush } = require('./tests/fake-dom');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK = 'ab'.repeat(32);
const A = 'a1a1a1a1a1a1a1a1', B = 'b2b2b2b2b2b2b2b2', C = 'c3c3c3c3c3c3c3c3', D = 'd4d4d4d4d4d4d4d4', E = 'e5e5e5e5e5e5e5e5';

function load() {
  const doc = makeDoc();
  const win = loadPublic('station-photo-owner.js', { document: doc, setTimeout, clearTimeout });
  return { PO: win.MCPhotoOwner, doc };
}
const { PO } = load();

const photos = (list, caps) => Object.assign({ photos: list, maxPendingPerNode: 5, maxApprovedPerNode: 8 }, caps || {});
const ap = (id, extra) => Object.assign({ id, status: 'approved', position: 0, createdAt: 1, approvedAt: 2 }, extra);
const pe = (id, extra) => Object.assign({ id, status: 'pending', position: 0, createdAt: 3 }, extra);

// ── The model ────────────────────────────────────────────────────────────
test('ownerModel keeps the server order: approved first (the first is primary), then pending', () => {
  const m = PO.ownerModel(photos([ap(B), ap(A), pe(C, { primaryOnApprove: true }), pe(D)]));
  eq(m.approved.map((p) => p.id), [B, A]);
  eq(m.pending.map((p) => [p.id, p.primaryOnApprove]), [[C, true], [D, false]]);
  assert.strictEqual(m.primaryId, B);
  assert.strictEqual(m.pendingLeft, 3);
  assert.strictEqual(m.full, false);
});

test('ownerModel drops malformed rows, unknown states and an id twice', () => {
  const m = PO.ownerModel(photos([ap('nothex'), ap(A), ap(A), { id: B, status: 'rejected' }, null, pe(C), pe(12)]));
  eq(m.approved.map((p) => p.id), [A]);
  eq(m.pending.map((p) => p.id), [C]);
  eq(PO.ownerModel(null).approved, []);
});

test('ownerModel: the node is full at maxApprovedPerNode; no free pending place at the cap', () => {
  const m = PO.ownerModel(photos([ap(A), ap(B), pe(C), pe(D)], { maxApprovedPerNode: 2, maxPendingPerNode: 2 }));
  assert.strictEqual(m.full, true);
  assert.strictEqual(m.pendingLeft, 0);
  const note = PO.stripNote(m);
  assert.ok(/2 of 2 photos wait for review/.test(note), note);
  assert.ok(/replaces the oldest photo/.test(note) && /never the primary/.test(note), note);
  assert.strictEqual(PO.stripNote(PO.ownerModel(photos([ap(A)]))), '');
  assert.ok(/1 of 5 photos waits for review/.test(PO.stripNote(PO.ownerModel(photos([ap(A), pe(C)])))));
});

// ── The order sent after ★ and ◀/▶ ───────────────────────────────────────
test('moveOrder: ★ puts the photo first, ◀/▶ swap it with its neighbour', () => {
  const ids = [A, B, C, D];
  eq(PO.moveOrder(ids, C, 'primary'), [C, A, B, D]);
  eq(PO.moveOrder(ids, B, 'left'), [B, A, C, D]);
  eq(PO.moveOrder(ids, B, 'right'), [A, C, B, D]);
  eq(PO.moveOrder(ids, D, 'primary'), [D, A, B, C]);
  eq(ids, [A, B, C, D], 'the input is not changed');
});

test('moveOrder is null for a move that changes nothing or an unknown photo', () => {
  assert.strictEqual(PO.moveOrder([A, B], A, 'primary'), null);
  assert.strictEqual(PO.moveOrder([A, B], A, 'left'), null);
  assert.strictEqual(PO.moveOrder([A, B], B, 'right'), null);
  assert.strictEqual(PO.moveOrder([A, B], E, 'primary'), null);
  assert.strictEqual(PO.moveOrder([A, B], A, 'sideways'), null);
});

test('ownerThumbUrl is the owner route, only for a well-formed key and id', () => {
  assert.strictEqual(PO.ownerThumbUrl(PK, A), '/api/account/nodes/' + PK + '/photos/' + A + '.jpg?size=thumb');
  assert.strictEqual(PO.ownerThumbUrl(PK.toUpperCase(), A), '/api/account/nodes/' + PK + '/photos/' + A + '.jpg?size=thumb');
  assert.strictEqual(PO.ownerThumbUrl('x', A), '');
  assert.strictEqual(PO.ownerThumbUrl(PK, '../../x'), '');
});

// ── State transitions ────────────────────────────────────────────────────
test('stripState: one write at a time, a re-read after it is applied, an error keeps the list', () => {
  let s = PO.stripState(null, { type: 'load' });
  eq(s, { phase: 'loading', busyId: '', error: '' });
  s = PO.stripState(s, { type: 'loaded' });
  eq(s, { phase: 'idle', busyId: '', error: '' });
  s = PO.stripState(s, { type: 'send', id: A });
  eq(s, { phase: 'saving', busyId: A, error: '' });
  eq(PO.stripState(s, { type: 'send', id: B }), s, 'a second write waits for the first');
  eq(PO.stripState(s, { type: 'load' }), s, 'no re-read while a write is on its way');
  const applied = PO.stripState(s, { type: 'applied' });
  eq(applied, { phase: 'loading', busyId: '', error: '' });
  const refused = PO.stripState(s, { type: 'refused', error: 'nope' });
  eq(refused, { phase: 'idle', busyId: '', error: 'nope' });
  eq(PO.stripState(refused, { type: 'send', id: B }), { phase: 'saving', busyId: B, error: '' }, 'a new write clears the error');
  eq(PO.stripState({ phase: 'loading', busyId: '', error: '' }, { type: 'loadFailed', error: 'down' }), { phase: 'error', busyId: '', error: 'down' });
});

test('ownerErrorText explains the refusals of the owner routes', () => {
  assert.ok(/sign in/i.test(PO.ownerErrorText({ status: 401 })));
  assert.ok(/verified owner/i.test(PO.ownerErrorText({ status: 403, message: 'only a verified owner of this node can manage its photos' })));
  assert.ok(/no longer here/i.test(PO.ownerErrorText({ status: 404 })));
  assert.ok(/changed meanwhile/i.test(PO.ownerErrorText({ status: 409 })));
  assert.ok(/too many/i.test(PO.ownerErrorText({ status: 429 })));
  assert.strictEqual(PO.ownerErrorText({ status: 0, message: 'x' }), 'x');
});

// ── The strip in a fake DOM ──────────────────────────────────────────────
// fakeServer answers the owner routes and the request status the strip
// polls; every request is logged.
function fakeServer(initial) {
  let list = initial;
  const log = [];
  const pollers = [];
  return {
    log,
    set(l) { list = l; },
    request(method, path, opts) {
      log.push(method + ' ' + path + (opts && opts.body ? ' ' + JSON.stringify(opts.body) : ''));
      if (method === 'GET') return Promise.resolve(JSON.parse(JSON.stringify(list)));
      return Promise.resolve({ requestId: 'r' + log.length });
    },
    createStatusPoller(o) {
      const p = { o, id: null, start(id) { p.id = id; pollers.push(p); }, cancel() { p.cancelled = true; } };
      return p;
    },
    // settle answers the newest poll: gone (applied) or an error.
    settle(st) { const p = pollers[pollers.length - 1]; p.o.onUpdate(st); },
    pollers,
  };
}
function mount(srv) {
  const { PO: po, doc } = load();
  const host = doc.createElement('div');
  host.isConnected = true;
  const changes = [];
  const strip = po.mount(host, { pubkey: PK, request: srv.request, createStatusPoller: srv.createStatusPoller, onChange: (m) => changes.push(m) });
  return { host, strip, changes };
}
function byTest(root, id) { return root.all().filter((e) => e.getAttribute && e.getAttribute('data-testid') === id); }
function item(host, id) { return byTest(host, 'ac-owner-pitem').find((li) => li.getAttribute('data-photo-id') === id); }
function act(li, what) { return li.all().find((e) => e.getAttribute && e.getAttribute('data-act') === what); }

test('the strip lists every photo: thumbnails from the owner route, the primary and the pending chip', async () => {
  const srv = fakeServer(photos([ap(A), ap(B), pe(C, { primaryOnApprove: true })]));
  const { host, changes } = mount(srv);
  await flush();
  eq(srv.log, ['GET /account/nodes/' + PK + '/photos']);
  const lis = byTest(host, 'ac-owner-pitem');
  eq(lis.map((li) => [li.getAttribute('data-photo-id'), li.getAttribute('data-status')]), [[A, 'approved'], [B, 'approved'], [C, 'pending']]);
  const img = lis[0].all().find((e) => e.tagName === 'IMG');
  assert.strictEqual(img.src, '/api/account/nodes/' + PK + '/photos/' + A + '.jpg?size=thumb');
  assert.strictEqual(img.loading, 'lazy');
  assert.strictEqual(act(lis[0], 'primary').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(act(lis[0], 'primary').disabled, true);
  assert.strictEqual(act(lis[0], 'left').disabled, true);
  assert.strictEqual(act(lis[1], 'right').disabled, true);
  assert.ok(/waiting for review/i.test(lis[2].textContent));
  assert.strictEqual(act(lis[2], 'primary-on-approve').checked, true);
  assert.strictEqual(act(lis[2], 'left'), undefined, 'a pending photo has no place in the order yet');
  assert.strictEqual(changes.length, 1);
});

test('★ sends the order with that photo first, then re-reads the list once the ingestor applied it', async () => {
  const srv = fakeServer(photos([ap(A), ap(B), ap(C)]));
  const { host } = mount(srv);
  await flush();
  act(item(host, C), 'primary').click();
  await flush();
  eq(srv.log.slice(1), ['POST /account/nodes/' + PK + '/photos/order {"order":["' + C + '","' + A + '","' + B + '"]}']);
  assert.strictEqual(srv.pollers.length, 1);
  // Every control waits while the write is on its way.
  assert.ok(byTest(host, 'ac-owner-pitem').every((li) => li.all().filter((e) => e.tagName === 'BUTTON').every((b) => b.disabled)));
  act(item(host, B), 'right').click();
  await flush();
  assert.strictEqual(srv.log.length, 2, 'no second write meanwhile');
  srv.set(photos([ap(C), ap(A), ap(B)]));
  srv.settle({ status: 'gone' });
  await flush();
  eq(srv.log.slice(2), ['GET /account/nodes/' + PK + '/photos']);
  eq(byTest(host, 'ac-owner-pitem').map((li) => li.getAttribute('data-photo-id')), [C, A, B]);
});

test('◀ and ▶ send the swapped order', async () => {
  const srv = fakeServer(photos([ap(A), ap(B), ap(C)]));
  const { host } = mount(srv);
  await flush();
  act(item(host, B), 'left').click();
  await flush();
  srv.settle({ status: 'gone' });
  await flush();
  act(item(host, B), 'right').click();
  await flush();
  eq(srv.log.filter((l) => l.startsWith('POST')), [
    'POST /account/nodes/' + PK + '/photos/order {"order":["' + B + '","' + A + '","' + C + '"]}',
    'POST /account/nodes/' + PK + '/photos/order {"order":["' + A + '","' + C + '","' + B + '"]}']);
});

test('Remove asks once more, then sends DELETE; a refusal is shown and the list stays', async () => {
  const srv = fakeServer(photos([ap(A), pe(C)]));
  const { host } = mount(srv);
  await flush();
  const rm = act(item(host, C), 'remove');
  rm.click();
  await flush();
  assert.strictEqual(srv.log.length, 1, 'the first tap only asks');
  assert.ok(/confirm/i.test(rm.textContent), rm.textContent);
  rm.click();
  await flush();
  eq(srv.log.slice(1), ['DELETE /account/nodes/' + PK + '/photos/' + C]);
  srv.settle({ status: 'error', error: 'the photo is not this node’s' });
  await flush();
  const st = byTest(host, 'ac-owner-photos-status')[0];
  assert.ok(/not this node/.test(st.textContent) && st.getAttribute('data-kind') === 'error', st.textContent);
  assert.strictEqual(srv.log.length, 2, 'no re-read after a refusal');
  assert.ok(act(item(host, A), 'remove').disabled === false, 'the controls are back');
});

test('"Make primary when approved" on a pending photo sends its flag', async () => {
  const srv = fakeServer(photos([ap(A), pe(C), pe(D, { primaryOnApprove: true })]));
  const { host } = mount(srv);
  await flush();
  const box = act(item(host, C), 'primary-on-approve');
  box.checked = true;
  box.fire('change', { target: box });
  await flush();
  eq(srv.log.slice(1), ['POST /account/nodes/' + PK + '/photos/' + C + '/primary-on-approve {"on":true}']);
});

test('a write the server refuses at once (409) is explained and the list read again', async () => {
  const srv = fakeServer(photos([ap(A), ap(B)]));
  const req = srv.request;
  srv.request = (m, p, o) => {
    if (m === 'POST') { srv.log.push(m + ' ' + p); const e = new Error('the order must name each approved photo of the node exactly once'); e.status = 409; return Promise.reject(e); }
    return req(m, p, o);
  };
  const { host } = mount(srv);
  await flush();
  act(item(host, B), 'primary').click();
  await flush(); await flush();
  eq(srv.log, ['GET /account/nodes/' + PK + '/photos', 'POST /account/nodes/' + PK + '/photos/order', 'GET /account/nodes/' + PK + '/photos']);
  assert.ok(/changed meanwhile/i.test(byTest(host, 'ac-owner-photos-status')[0].textContent));
});

test('reloads asked while the list is read (uploads stored) make one more read, not one each', async () => {
  const srv = fakeServer(photos([ap(A)]));
  const { strip } = mount(srv);
  await flush();
  strip.reload();
  strip.reload();
  strip.reload();
  await flush(); await flush();
  eq(srv.log, ['GET /account/nodes/' + PK + '/photos', 'GET /account/nodes/' + PK + '/photos', 'GET /account/nodes/' + PK + '/photos']);
  assert.strictEqual(strip.pendingCount(), 0);
});

// #1304 M3 review F5: before the strip's first GET …/photos answers, its
// count is not 0 but a promise of the count; after a failed read, null.
function deferredServer(list) {
  const srv = fakeServer(list);
  const gets = [];
  const plain = srv.request;
  srv.request = (method, p, o) => {
    if (method !== 'GET') return plain(method, p, o);
    srv.log.push('GET ' + p);
    return new Promise((resolve, reject) => gets.push({ resolve: () => resolve(JSON.parse(JSON.stringify(list))), reject }));
  };
  srv.gets = gets;
  return srv;
}

test('pendingCount: a promise until the first read answers, then the number; null after a failed read', async () => {
  let srv = deferredServer(photos([ap(A), pe(B), pe(C), pe(D), pe(E)]));
  let { strip } = mount(srv);
  const early = strip.pendingCount();
  assert.ok(early && typeof early.then === 'function', 'not a stale 0 before the list is read: ' + early);
  let got;
  early.then((n) => { got = n; });
  await flush();
  assert.strictEqual(got, undefined, 'still waiting for the read');
  srv.gets[0].resolve();
  await flush(); await flush();
  assert.strictEqual(got, 4);
  assert.strictEqual(strip.pendingCount(), 4);
  // A reload (an upload was stored): a promise again until it answers.
  strip.reload();
  const again = strip.pendingCount();
  assert.ok(again && typeof again.then === 'function');
  srv.gets[1].resolve();
  assert.strictEqual(await again, 4);

  srv = deferredServer(photos([]));
  ({ strip } = mount(srv));
  const failing = strip.pendingCount();
  srv.gets[0].reject(Object.assign(new Error('boom'), { status: 500 }));
  assert.strictEqual(await failing, null, 'unknown, not 0');
  assert.strictEqual(strip.pendingCount(), null);
});

test('the uploader waits for the strip’s first read before it applies the cap', async () => {
  const doc = makeDoc();
  const po = loadPublic('station-photo-owner.js', { document: doc, setTimeout, clearTimeout }).MCPhotoOwner;
  const sp = loadPublic('station-photos.js', { document: doc, setTimeout, clearTimeout, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} } }).MCStationPhotos;
  const srv = deferredServer(photos([pe(A), pe(B), pe(C), pe(D)])); // 4 of 5 wait
  const host = doc.createElement('div');
  host.isConnected = true;
  const strip = po.mount(host, { pubkey: PK, request: srv.request, createStatusPoller: srv.createStatusPoller });
  const upHost = doc.createElement('div');
  const up = sp.mountUploader(upHost, { owner: true, uploadPath: '/account/nodes/' + PK + '/photo', request: srv.request,
    createStatusPoller: srv.createStatusPoller, caps: sp.photoCaps({ maxPendingPerNode: 5 }), pendingNow: strip.pendingCount });
  up.el.isConnected = true;
  const input = byTest(upHost, 'ac-photo-file')[0];
  // Three photos chosen at once, before the strip's list has come back.
  input.files = [1, 2, 3].map((i) => ({ name: 'p' + i + '.gif', type: 'image/gif', size: 10 }));
  input.fire('change');
  await flush();
  assert.strictEqual(byTest(upHost, 'ac-photo-item').length, 0, 'nothing queued against an unknown count');
  assert.ok(/Checking how many photos/.test(byTest(upHost, 'ac-photo-status')[0].textContent));
  assert.strictEqual(byTest(upHost, 'ac-photo-choose')[0].disabled, true);
  srv.gets[0].resolve();
  await flush(); await flush();
  assert.strictEqual(byTest(upHost, 'ac-photo-item').length, 1, 'the one free place');
  assert.ok(/2 photos were left out/.test(byTest(upHost, 'ac-photo-cap')[0].textContent), byTest(upHost, 'ac-photo-cap')[0].textContent);
  assert.strictEqual(byTest(upHost, 'ac-photo-choose')[0].disabled, false);
  up.destroy();
});

// #1354 N2 (mutant MX8): a strip taken off the page answers the uploader's
// waiting pendingCount() promises (unknown, null), so no wait hangs on it.
test('destroy() answers the waiting pendingCount() promises with null', async () => {
  const srv = deferredServer(photos([pe(A)]));
  const { strip } = mount(srv);
  const waiting = [strip.pendingCount(), strip.pendingCount()];
  assert.ok(waiting.every((w) => w && typeof w.then === 'function'));
  const got = [];
  waiting.forEach((w) => w.then((n) => got.push(n)));
  await flush();
  eq(got, [], 'the read has not answered');
  strip.destroy();
  await flush();
  eq(got, [null, null]);
  srv.gets[0].resolve(); // a late answer changes nothing
  await flush(); await flush();
  eq(got, [null, null]);
});

// uploaderRig is the uploader with a photo path that works in the fake DOM:
// createImageBitmap and a canvas that gives a JPEG blob, and an
// XMLHttpRequest that answers 202 with a new photo id. The status poller
// never answers, so a sent photo stays "queued" (sent, not stored yet).
function uploaderRig(pendingNow, timers) {
  const doc = makeDoc();
  const make = doc.createElement;
  doc.createElement = (t) => {
    const e = make(t);
    if (t === 'canvas') {
      e.getContext = () => ({ fillRect() {}, drawImage() {} });
      e.toBlob = (cb) => flush().then(() => cb({ size: 1000, type: 'image/jpeg' }));
    }
    return e;
  };
  let seq = 0;
  const xhrs = [];
  function X() { this.upload = {}; xhrs.push(this); }
  X.prototype.open = function () {};
  X.prototype.setRequestHeader = function () {};
  X.prototype.getResponseHeader = function () { return null; };
  X.prototype.abort = function () {};
  X.prototype.send = function () {
    flush().then(() => {
      this.status = 202;
      this.responseText = JSON.stringify({ photoId: String(++seq).padStart(16, 'f') });
      this.onload();
    });
  };
  const win = {
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    createImageBitmap: () => Promise.resolve({ width: 800, height: 600, close() {} }),
    XMLHttpRequest: X,
  };
  const t = timers || { setTimeout, clearTimeout };
  const sp = loadPublic('station-photos.js', { window: win, document: doc, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout }).MCStationPhotos;
  const host = doc.createElement('div');
  const up = sp.mountUploader(host, { owner: true, uploadPath: '/account/nodes/' + PK + '/photo',
    request: () => new Promise(() => {}), createStatusPoller: () => ({ start() {}, cancel() {} }),
    caps: sp.photoCaps({ maxPendingPerNode: 5 }), pendingNow });
  up.el.isConnected = true;
  const one = (id) => byTest(host, id)[0];
  const jpegs = (n) => Array.from({ length: n }, (_, i) => ({ name: 'p' + i + '.jpg', type: 'image/jpeg', size: 1000 }));
  async function choose(n) {
    one('ac-photo-file').files = jpegs(n);
    one('ac-photo-file').fire('change');
    for (let i = 0; i < 12; i++) await flush();
  }
  const states = () => byTest(host, 'ac-photo-item').map((li) => li.getAttribute('data-state'));
  return { sp, up, host, one, choose, states, xhrs };
}

// #1354 N1 (mutant MX7): the cap counts this uploader's own photos that
// were sent but are not stored yet; the page's count does not have them.
test('the cap adds the uploader’s own sent-but-not-stored photos to the page’s count', async () => {
  const rig = uploaderRig(() => 3); // the page: 3 of 5 wait for review
  await rig.choose(1);
  eq(rig.states(), ['ready']);
  rig.one('ac-photo-send').fire('click');
  for (let i = 0; i < 12; i++) await flush();
  eq(rig.states(), ['queued'], 'sent, not stored yet');
  await rig.choose(3);
  assert.strictEqual(byTest(rig.host, 'ac-photo-item').length, 1, '3 + 1 sent = 4 of 5: one free place');
  assert.ok(/2 photos were left out/.test(rig.one('ac-photo-cap').textContent), rig.one('ac-photo-cap').textContent);
  rig.up.destroy();
});

// #1354 N2: a page count that never comes does not keep "Choose" off; after
// PENDING_WAIT_MS the uploader counts what it sent itself.
test('the uploader stops waiting for the page’s count after PENDING_WAIT_MS', async () => {
  const clock = makeClock();
  const rig = uploaderRig(() => new Promise(() => {}), clock);
  await rig.choose(2);
  assert.strictEqual(rig.one('ac-photo-choose').disabled, true);
  assert.ok(/Checking how many photos/.test(rig.one('ac-photo-status').textContent));
  eq(rig.states(), []);
  clock.advance(rig.sp.PENDING_WAIT_MS - 1);
  for (let i = 0; i < 4; i++) await flush();
  assert.strictEqual(rig.one('ac-photo-choose').disabled, true, 'not yet');
  clock.advance(1);
  for (let i = 0; i < 12; i++) await flush();
  assert.strictEqual(rig.one('ac-photo-choose').disabled, false);
  eq(rig.states(), ['ready', 'ready'], 'queued against the uploader’s own count (0 sent)');
  assert.strictEqual(clock.pending(), 0);
  rig.up.destroy();
});

// #1354 N3: "Upload" tapped for the earlier photos while a new choice
// waits for the count: the new choice is not queued over the upload, and
// the owner is told so.
test('a choice that waits while an upload starts is not dropped silently', async () => {
  let next = () => 0;
  const rig = uploaderRig(() => next());
  await rig.choose(1);
  eq(rig.states(), ['ready']);
  let answer;
  next = () => new Promise((r) => { answer = r; });
  await rig.choose(2);
  assert.ok(/Checking how many photos/.test(rig.one('ac-photo-status').textContent));
  assert.strictEqual(rig.one('ac-photo-send').hidden, false, 'the earlier photo can still be sent');
  rig.one('ac-photo-send').fire('click');
  answer(0);
  for (let i = 0; i < 12; i++) await flush();
  eq(rig.states(), ['queued'], 'the earlier photo was sent');
  assert.strictEqual(rig.one('ac-photo-cap').hidden, false);
  assert.strictEqual(rig.one('ac-photo-cap').textContent, rig.sp.notAddedText(2));
  assert.ok(/The 2 photos you chose were not added/.test(rig.one('ac-photo-cap').textContent));
  assert.strictEqual(rig.one('ac-photo-choose').disabled, false, '"Choose" is back once the upload ended');
  assert.strictEqual(rig.sp.notAddedText(1), 'The photo you chose was not added, because an upload started. Choose it again when it ends.');
  rig.up.destroy();
});

test('nothing is drawn for a node with no photo, and a destroyed strip sends nothing', async () => {
  const srv = fakeServer(photos([]));
  const { host, strip } = mount(srv);
  await flush();
  assert.strictEqual(byTest(host, 'ac-owner-pitem').length, 0);
  assert.strictEqual(byTest(host, 'ac-owner-photos')[0].hidden, true);
  strip.destroy();
  strip.reload();
  await flush();
  assert.strictEqual(srv.log.length, 1);
});

// ── antenna-claims.js: who gets the strip ───────────────────────────────
function loadClaims() {
  const fs = require('fs'), path = require('path'), vm = require('vm');
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, encodeURIComponent, URLSearchParams, setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['admin-key.js', 'station-photos.js', 'station-photo-owner.js', 'account-station.js', 'antenna-claims.js']) {
    const p = path.join(__dirname, 'public', f);
    vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  }
  return ctx.AntennaClaims;
}

test('ownerStripShown: only the account’s own verified link, with photos on (owner Q6)', () => {
  const AC = loadClaims();
  const on = { photosEnabled: true }, off = { photosEnabled: false };
  assert.strictEqual(AC.ownerStripShown({ pubkey: PK, tier: 'verified' }, on), true);
  assert.strictEqual(AC.ownerStripShown({ pubkey: PK, tier: 'self_reported' }, on), false);
  assert.strictEqual(AC.ownerStripShown({ pubkey: PK, tier: 'verified' }, off), false);
  assert.strictEqual(AC.ownerStripShown(null, on), false, 'a visitor');
  assert.strictEqual(AC.ownerStripShown(undefined, null), false);
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + String(e && e.stack || e).split('\n').slice(0, 3).join('\n    ')); process.exitCode = 1; }
  }
  console.log('\ntest-1304-photo-owner.js: ' + passed + '/' + tests.length + ' passed');
})();
