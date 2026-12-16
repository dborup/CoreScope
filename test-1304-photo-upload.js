#!/usr/bin/env node
/* #1304 M3 — unit tests for the multi-photo uploader in
 * public/station-photos.js: the real production file in a vm context, with a
 * fake XMLHttpRequest. The client checks a file before it is read, queues at
 * most the node's free pending places, sends one photo at a time, shows the
 * progress of each, pauses on the server's Retry-After and sums the queue up
 * in one status line. The browser flow is test-issue-1304-photos-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'station-photos.js');

function load(globals) {
  const ctx = Object.assign({ console, Promise, Math, JSON, Object, Array, String, Number, Date, isFinite, encodeURIComponent }, globals);
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC_PATH, 'utf8'), ctx, { filename: SRC_PATH });
  return ctx.MCStationPhotos;
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }
const flush = () => new Promise((r) => setImmediate(r));

const SP = load();

// ── Caps from /api/antenna-claims/config (owner Q12) ─────────────────────
test('photoCaps reads the per-node caps, bounded like the server (1–10), else the defaults', () => {
  eq(SP.photoCaps({ maxPendingPerNode: 2, maxApprovedPerNode: 4 }), { maxPendingPerNode: 2, maxApprovedPerNode: 4 });
  eq(SP.photoCaps({ maxPendingPerNode: 10, maxApprovedPerNode: 10 }), { maxPendingPerNode: 10, maxApprovedPerNode: 10 });
  eq(SP.photoCaps(null), { maxPendingPerNode: 5, maxApprovedPerNode: 8 });
  for (const bad of [0, -1, 11, 2.5, '3', NaN, Infinity, null]) {
    eq(SP.photoCaps({ maxPendingPerNode: bad, maxApprovedPerNode: bad }), { maxPendingPerNode: 5, maxApprovedPerNode: 8 }, String(bad));
  }
});

// ── Client checks before a file is read ──────────────────────────────────
test('fileRefusal takes a JPEG, a PNG and a file with no type, and refuses any other type', () => {
  for (const type of ['image/jpeg', 'image/png', 'IMAGE/JPEG', '']) assert.strictEqual(SP.fileRefusal({ type, name: 'a' }), '', type);
  for (const type of ['image/heic', 'image/gif', 'application/pdf', 'text/plain', 'image/svg+xml']) {
    assert.ok(/JPEG or PNG/.test(SP.fileRefusal({ type, name: 'a' })), type);
  }
  assert.ok(SP.fileRefusal(null));
});

test('queuePlan queues at most the free places, in the order chosen, and counts the rest', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  eq(SP.queuePlan(files, 5), { take: ['a', 'b', 'c', 'd', 'e'], leftOut: 2 });
  eq(SP.queuePlan(files, 10), { take: files, leftOut: 0 });
  eq(SP.queuePlan(files, 0), { take: [], leftOut: 7 });
  eq(SP.queuePlan(files, -3), { take: [], leftOut: 7 });
  eq(SP.queuePlan(['a', 'b'], 1.7), { take: ['a'], leftOut: 1 });
  eq(SP.queuePlan(null, 3), { take: [], leftOut: 0 });
});

test('capText says how many more can wait for review, and why nothing is queued at the cap', () => {
  assert.strictEqual(SP.capText(0, 0, 5), '');
  assert.ok(/2 photos were left out/.test(SP.capText(3, 2, 5)), SP.capText(3, 2, 5));
  assert.ok(/1 photo was left out/.test(SP.capText(4, 1, 5)), SP.capText(4, 1, 5));
  const full = SP.capText(0, 2, 5);
  assert.ok(/already has 5 photos waiting for review/.test(full), full);
});

// ── Progress and Retry-After ─────────────────────────────────────────────
test('progressPercent is the whole percent sent, 0–100, or null when unknown', () => {
  assert.strictEqual(SP.progressPercent(50, 200), 25);
  assert.strictEqual(SP.progressPercent(199, 200), 99);
  assert.strictEqual(SP.progressPercent(200, 200), 100);
  assert.strictEqual(SP.progressPercent(300, 200), 100);
  assert.strictEqual(SP.progressPercent(0, 200), 0);
  for (const [l, t] of [[1, 0], [NaN, 10], [1, Infinity], [-1, 10], [undefined, 10]]) assert.strictEqual(SP.progressPercent(l, t), null, l + '/' + t);
});

test('retryAfterMs reads seconds or an HTTP date, bounded to 1 s – 1 h; null without one', () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  assert.strictEqual(SP.retryAfterMs('30', now), 30000);
  assert.strictEqual(SP.retryAfterMs(' 2 ', now), 2000);
  assert.strictEqual(SP.retryAfterMs('0', now), 1000);
  assert.strictEqual(SP.retryAfterMs('99999', now), 3600000);
  assert.strictEqual(SP.retryAfterMs(new Date(now + 45000).toUTCString(), now), 45000);
  for (const h of [null, undefined, '', 'soon', '-5', '1.5']) assert.strictEqual(SP.retryAfterMs(h, now), null, String(h));
});

// ── The queue: one photo at a time ───────────────────────────────────────
function recorder() {
  const log = [];
  return {
    log,
    hooks: {
      start: (it) => log.push('start ' + it),
      done: (it, res) => log.push('done ' + it + ' ' + (res && res.photoId)),
      pause: (it, ms) => log.push('pause ' + it + ' ' + ms),
      fail: (it, err) => log.push('fail ' + it + ' ' + err.status),
      skip: (it) => log.push('skip ' + it),
    },
  };
}
function refused(status, retry) { const e = new Error('no'); e.status = status; e.retryAfterMs = retry == null ? null : retry; return e; }

test('runQueue sends one photo at a time, in order, never two at once', async () => {
  let inFlight = 0, most = 0;
  const releases = [];
  const send = (it) => {
    inFlight++; most = Math.max(most, inFlight);
    return new Promise((res) => releases.push(() => { inFlight--; res({ photoId: 'p' + it }); }));
  };
  const r = recorder();
  const done = SP.runQueue(['a', 'b', 'c'], send, () => Promise.resolve(), r.hooks, () => true);
  await flush();
  eq(r.log, ['start a'], 'only the first is sent before it is answered');
  for (let i = 0; i < 3; i++) { releases[i](); await flush(); }
  await done;
  assert.strictEqual(most, 1, 'in flight at once: ' + most);
  eq(r.log, ['start a', 'done a pa', 'start b', 'done b pb', 'start c', 'done c pc']);
});

test('runQueue pauses on 429/503 with Retry-After and sends the same photo again', async () => {
  const answers = { a: [refused(429, 30000), refused(503, 2000), { photoId: 'pa' }], b: [{ photoId: 'pb' }] };
  const waits = [];
  const r = recorder();
  await SP.runQueue(['a', 'b'], (it) => { const x = answers[it].shift(); return x instanceof Error ? Promise.reject(x) : Promise.resolve(x); },
    (ms) => { waits.push(ms); return Promise.resolve(); }, r.hooks, () => true);
  eq(waits, [30000, 2000]);
  eq(r.log, ['start a', 'pause a 30000', 'start a', 'pause a 2000', 'start a', 'done a pa', 'start b', 'done b pb']);
});

test('runQueue gives a photo at most 3 retries, then stops the queue', async () => {
  const r = recorder();
  // A bound of its own: without the limit the queue would retry forever.
  let sent = 0;
  await SP.runQueue(['a', 'b'], () => ++sent > 10 ? Promise.resolve({ photoId: 'runaway' }) : Promise.reject(refused(503, 1000)),
    () => Promise.resolve(), r.hooks, () => true);
  eq(r.log, ['start a', 'pause a 1000', 'start a', 'pause a 1000', 'start a', 'pause a 1000', 'start a', 'fail a 503', 'skip b']);
});

test('runQueue goes on after a refusal of the file itself (413/415/422) and stops on any other', async () => {
  const st = { a: 413, b: 422, c: 0, d: 0 };
  let r = recorder();
  await SP.runQueue(['a', 'b', 'c'], (it) => st[it] ? Promise.reject(refused(st[it])) : Promise.resolve({ photoId: 'p' + it }),
    () => Promise.resolve(), r.hooks, () => true);
  eq(r.log, ['start a', 'fail a 413', 'start b', 'fail b 422', 'start c', 'done c pc']);
  for (const stop of [409, 403, 404, 429, 503, 0]) {
    r = recorder();
    await SP.runQueue(['a', 'b', 'c'], (it) => it === 'a' ? Promise.reject(refused(stop)) : Promise.resolve({ photoId: 'x' }),
      () => Promise.resolve(), r.hooks, () => true);
    eq(r.log, ['start a', 'fail a ' + stop, 'skip b', 'skip c'], 'status ' + stop);
  }
});

test('runQueue stops once the uploader is gone', async () => {
  let alive = true;
  const r = recorder();
  await SP.runQueue(['a', 'b'], (it) => { alive = false; return Promise.resolve({ photoId: 'p' + it }); }, () => Promise.resolve(), r.hooks, () => alive);
  eq(r.log, ['start a']);
});

// ── sendPhoto: XMLHttpRequest with upload progress ───────────────────────
function fakeXhr(answer) {
  const made = [];
  function X() {
    this.headers = {}; this.upload = {}; made.push(this);
  }
  X.prototype.open = function (m, u) { this.method = m; this.url = u; };
  X.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
  X.prototype.getResponseHeader = function (k) { return (answer.headers || {})[k.toLowerCase()] || null; };
  X.prototype.abort = function () { this.aborted = true; if (this.onabort) this.onabort(); };
  X.prototype.send = function (body) {
    this.body = body;
    // The progress listener must be there before send() (MDN).
    this.progressBeforeSend = typeof this.upload.onprogress === 'function';
    setImmediate(() => {
      if (this.upload.onprogress) {
        this.upload.onprogress({ lengthComputable: true, loaded: 40, total: 160 });
        this.upload.onprogress({ lengthComputable: true, loaded: 160, total: 160 });
        this.upload.onprogress({ lengthComputable: false, loaded: 5, total: 0 });
      }
      if (answer.network) { this.onerror(); return; }
      if (answer.stall) { this.stalled = true; return; } // no answer: only the timeout ends it
      this.status = answer.status;
      this.responseText = answer.body == null ? '' : JSON.stringify(answer.body);
      this.onload();
    });
  };
  return { X, made };
}

test('sendPhoto posts the JPEG to /api + path, reports progress, and resolves the 202 answer', async () => {
  const f = fakeXhr({ status: 202, body: { photoId: '0123456789abcdef', status: 'queued' } });
  const sp = load({ XMLHttpRequest: f.X });
  const seen = [];
  const blob = { size: 160 };
  const res = await sp.sendPhoto('/account/nodes/' + 'ab'.repeat(32) + '/photo?primary=1', blob, (p) => seen.push(p));
  eq(res, { photoId: '0123456789abcdef', status: 'queued' });
  const x = f.made[0];
  assert.strictEqual(x.method, 'POST');
  assert.strictEqual(x.url, '/api/account/nodes/' + 'ab'.repeat(32) + '/photo?primary=1');
  assert.strictEqual(x.headers['Content-Type'], 'image/jpeg');
  assert.strictEqual(x.body, blob);
  assert.ok(x.progressBeforeSend, 'the progress listener is set before send()');
  eq(seen, [25, 100, null]);
});

test('sendPhoto rejects with the server error, its status and Retry-After', async () => {
  let f = fakeXhr({ status: 429, body: { error: 'too many uploads' }, headers: { 'retry-after': '120' } });
  let sp = load({ XMLHttpRequest: f.X });
  let err = await sp.sendPhoto('/x', {}, null).then(() => null, (e) => e);
  assert.strictEqual(err.message, 'too many uploads');
  assert.strictEqual(err.status, 429);
  assert.strictEqual(err.retryAfterMs, 120000);
  f = fakeXhr({ status: 413, body: null });
  sp = load({ XMLHttpRequest: f.X });
  err = await sp.sendPhoto('/x', {}, null).then(() => null, (e) => e);
  assert.strictEqual(err.status, 413);
  assert.strictEqual(err.retryAfterMs, null);
  f = fakeXhr({ network: true });
  sp = load({ XMLHttpRequest: f.X });
  err = await sp.sendPhoto('/x', {}, null).then(() => null, (e) => e);
  assert.strictEqual(err.status, 0);
});

// #1304 M3 review F7: a stalled connection ends after the request's
// timeout, as "no answer" (status 0), which the queue already handles.
test('sendPhoto sets a timeout before send(); a stalled upload rejects as status 0 when it fires', async () => {
  const f = fakeXhr({ stall: true });
  const sp = load({ XMLHttpRequest: f.X });
  let settled = null;
  const p = sp.sendPhoto('/x', { size: 1 }, null).then((v) => { settled = { v }; }, (e) => { settled = { e }; });
  await flush(); await flush();
  const x = f.made[0];
  assert.ok(x.stalled, 'the fake answered nothing');
  assert.strictEqual(settled, null, 'still waiting before the timeout');
  assert.strictEqual(x.timeout, sp.UPLOAD_TIMEOUT_MS);
  assert.ok(sp.UPLOAD_TIMEOUT_MS >= 30000 && sp.UPLOAD_TIMEOUT_MS <= 300000, 'timeout ' + sp.UPLOAD_TIMEOUT_MS);
  assert.strictEqual(typeof x.ontimeout, 'function', 'a timeout handler');
  x.ontimeout();
  await p;
  assert.ok(settled && settled.e, 'rejected');
  assert.strictEqual(settled.e.status, 0);
  assert.strictEqual(settled.e.retryAfterMs, null);
  assert.ok(/did not reach the site/.test(sp.uploadErrorText(settled.e, true)), sp.uploadErrorText(settled.e, true));
});

test('runQueue ends on a timed-out photo (status 0): the rest are skipped, the queue resolves', async () => {
  const done = [], failed = [], skipped = [];
  await SP.runQueue(['a', 'b', 'c'], (it) => it === 'a' ? Promise.resolve({ photoId: '0123456789abcdef' })
    : Promise.reject(Object.assign(new Error('x'), { status: 0, retryAfterMs: null })), () => Promise.resolve(), {
    start() {}, done: (it) => done.push(it), pause() {}, fail: (it, e) => failed.push(it + ':' + e.status), skip: (it) => skipped.push(it),
  }, () => true);
  eq([done, failed, skipped], [['a'], ['b:0'], ['c']]);
});

// ── The owner's "Make primary when approved" ─────────────────────────────
test('uploadPathOf adds ?primary=1 for the owner route only', () => {
  const pk = 'ab'.repeat(32);
  assert.strictEqual(SP.uploadPathOf({ uploadPath: '/account/nodes/' + pk + '/photo', owner: true }, true), '/account/nodes/' + pk + '/photo?primary=1');
  assert.strictEqual(SP.uploadPathOf({ uploadPath: '/account/nodes/' + pk + '/photo', owner: true }, false), '/account/nodes/' + pk + '/photo');
  assert.strictEqual(SP.uploadPathOf({ requestId: '0123456789abcdef' }, true), '/antenna-claims/requests/0123456789abcdef/photo');
});

test('primaryFlags: at most one photo of a batch is made primary', () => {
  eq(SP.primaryFlags([false, false, false], 1, true), [false, true, false]);
  eq(SP.primaryFlags([false, true, false], 2, true), [false, false, true]);
  eq(SP.primaryFlags([false, true, false], 1, false), [false, false, false]);
  eq(SP.primaryFlags([true], 4, true), [false]);
});

// ── The summary line ─────────────────────────────────────────────────────
test('sendLabel names the number of photos', () => {
  assert.strictEqual(SP.sendLabel(1), 'Upload photo');
  assert.strictEqual(SP.sendLabel(3), 'Upload 3 photos');
});

test('queueSummary: one photo keeps its own line; several are counted per state', () => {
  eq(SP.queueSummary([{ state: 'pending', text: 'Waiting for review: x', kind: 'info' }]), { text: 'Waiting for review: x', kind: 'info' });
  eq(SP.queueSummary([{ state: 'ready' }, { state: 'ready' }]), { text: 'Check the photos, then upload them.', kind: 'info' });
  eq(SP.queueSummary([{ state: 'ready' }]), { text: 'Check the photo, then upload it.', kind: 'info' });
  const s = SP.queueSummary([{ state: 'uploading' }, { state: 'pending' }, { state: 'pending' }, { state: 'failed' }]);
  assert.strictEqual(s.text, '4 photos: 1 uploading, 2 waiting for review, 1 not sent.');
  assert.strictEqual(s.kind, 'info');
  eq(SP.queueSummary([{ state: 'approved' }, { state: 'approved' }]), { text: '2 photos: 2 approved.', kind: 'success' });
  eq(SP.queueSummary([{ state: 'error' }, { state: 'skipped' }]), { text: '2 photos: 1 not stored, 1 not sent.', kind: 'error' });
  eq(SP.queueSummary([]), { text: '', kind: 'info' });
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n    ')); process.exitCode = 1; }
  }
  console.log('\ntest-1304-photo-upload.js: ' + passed + '/' + tests.length + ' passed');
})();
