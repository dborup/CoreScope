#!/usr/bin/env node
/* Unit tests for public/mesh-session.js (gateway downlink): the
 * transport the node page's Remote access and the admin console share, with
 * its key injected as {pubKey(), open(pkt)}.
 *
 * Here: which packets reach key.open, the answer and sent outcomes, close,
 * spacing, the busy retry, and that the module carries no DOM or HTML. The
 * whole phase 1 session on top of it, against a simulated repeater, is
 * test-node-remote.js.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');
const MS = require('./public/mesh-session.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const TARGET = MC.fromHex('5a'.repeat(32));
const ME = MC.fromHex('c1'.repeat(32));

// A RESPONSE packet from src hash to dest hash with a body of n bytes.
function packet(dest, src, n) {
  const payload = new Uint8Array(2 + (n || 18));
  payload[0] = dest; payload[1] = src;
  return MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, payload });
}

// A gateway that takes every POST with 202 and reports what the test says.
function rig(opts) {
  opts = opts || {};
  const r = { posts: [], listeners: [], opened: [], slept: [], clock: 1000 };
  r.emit = (msg) => r.listeners.slice().forEach((fn) => fn(msg));
  r.result = (id, status, reason) => r.emit({ type: 'downlink_result', data: { id, status, reason } });
  r.heard = (raw, hash) => r.emit({ type: 'packet', data: { hash, raw_hex: MC.toHex(raw) } });
  r.key = {
    pub: ME,
    pubKey() { return r.key.pub; },
    open(pkt) {
      r.opened.push(pkt);
      if (opts.openThrows) throw new Error('boom');
      if (opts.openRejects) return Promise.reject(new Error('boom'));
      return Promise.resolve({ response: pkt.payload.subarray(2) });
    },
  };
  r.deps = {
    target: TARGET,
    observer: () => 'OBS',
    post(body) {
      r.posts.push(body);
      const id = 'c' + r.posts.length;
      if (opts.onPost) opts.onPost(r, id, r.posts.length);
      return Promise.resolve(opts.http || { status: 202, body: { id } });
    },
    listen(fn) { r.listeners.push(fn); return () => { r.listeners = r.listeners.filter((f) => f !== fn); }; },
    now: () => r.clock,
    sleep: (ms) => { r.slept.push(ms); r.clock += ms; return Promise.resolve(); },
    setTimer: (fn, ms) => setTimeout(fn, opts.answerMs || ms),
    clearTimer: (t) => clearTimeout(t),
    spacingMs: opts.spacing || 3000,
    answerMs: opts.answerMs || 200,
    maxSeen: opts.maxSeen,
  };
  r.tr = MS.createTransport(r.deps, r.key);
  return r;
}

const tick = () => new Promise((res) => setImmediate(res));
const anyAnswer = (reply) => reply;

// own: true goes with each POST while the route is the
// owner's own, read at each send as the observer is.
test('own: the POST says own while deps.own() says so, and not otherwise', async () => {
  let own = true;
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  r.deps.own = () => own;
  await r.tr.send(new Uint8Array([1]), null, () => {});
  own = false;
  await r.tr.send(new Uint8Array([2]), null, () => {});
  own = 'yes';
  await r.tr.send(new Uint8Array([3]), null, () => {});
  delete r.deps.own;
  await r.tr.send(new Uint8Array([4]), null, () => {});
  const t = MC.toHex(TARGET);
  assert.deepStrictEqual(r.posts, [{ observer: 'OBS', target: t, tx: '01', own: true }, { observer: 'OBS', target: t, tx: '02' },
    { observer: 'OBS', target: t, tx: '03' }, { observer: 'OBS', target: t, tx: '04' }]);
});

// The owner's own route as a candidate, for the console's
// pickers beside the routes call's candidates.
test('ownCandidate: the own route as a candidate, keyed own, with its label; null for an observer that cannot be used or a refused route', () => {
  const gw = { id: 'ABCDEF0123', name: 'Far', iata: 'CPH', usable: true, left_ms: 36000, cli: true };
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const c = MS.ownCandidate(gw, ['5a17', '77aa']);
  assert.deepStrictEqual(plain(c), { id: 'ABCDEF0123', name: 'Far', iata: 'CPH', snr: null, leftMs: 36000, cli: true,
    route: { hashSize: 2, hops: ['5a17', '77aa'] }, own: true });
  assert.strictEqual(MS.candidateKey(c), MS.OWN_KEY);
  assert.strictEqual(MS.OWN_KEY, 'own');
  assert.strictEqual(MS.observerLabel(c), 'Far (CPH) · your own route via 5a17 → 77aa · 36.0 s airtime left');
  const hops = ['5a17'];
  const one = MS.ownCandidate(gw, hops);
  hops.push('77aa');
  assert.deepStrictEqual(one.route.hops, ['5a17'], 'a copy of the hops');
  const direct = MS.ownCandidate(Object.assign({}, gw, { cli: false, left_ms: -5, name: '', iata: '' }), []);
  assert.deepStrictEqual(plain(direct), { id: 'ABCDEF0123', name: '', iata: '', snr: null, leftMs: 0, cli: false, route: null, own: true });
  assert.strictEqual(MS.observerLabel(direct), 'ABCDEF01 · your own route, direct · 0.0 s airtime left');
  assert.deepStrictEqual(MS.routeWays(direct.route), { to: MR.NO_HOPS, back: MR.NO_HOPS }, 'direct: no hops either way');
  assert.deepStrictEqual(MS.routeWays(c.route).to.hops, ['5a17', '77aa'], 'the session takes the chain');
  for (const [what, o, h] of [['not usable', Object.assign({}, gw, { usable: false }), ['5a17']], ['no observer', null, ['5a17']],
    ['an id that is not a string', Object.assign({}, gw, { id: 7 }), ['5a17']], ['five hops', gw, ['1111', '2222', '3333', '4444', '5555']],
    ['a hop twice', gw, ['5a17', '5a17']], ['upper case', gw, ['5A17']], ['three hex digits', gw, ['5a1']]]) {
    assert.strictEqual(MS.ownCandidate(o, h), null, what);
  }
  assert.strictEqual(MS.ownCandidate(gw, null).route, null, 'no hops: direct');
});

test('only packets from the target to the key reach key.open, each transmission once', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  const pending = r.tr.send(new Uint8Array([1, 2, 3]), (reply) => (reply.response[0] === 7 ? 'ok' : null), () => {});
  await tick();
  const other = packet(ME[0] ^ 1, TARGET[0]);
  const notTarget = packet(ME[0], TARGET[0] ^ 1);
  r.heard(other, 'h1');
  r.heard(notTarget, 'h2');
  r.emit({ type: 'packet', data: { hash: 'h3', raw_hex: 'zz' } });
  r.emit({ type: 'packet', data: { hash: 'h4', raw_hex: 7 } });
  r.emit({ type: 'packet', data: { hash: 'h5', raw_hex: '02' } });
  r.emit({ type: 'packet' });
  r.emit(null);
  await tick();
  assert.strictEqual(r.opened.length, 0, 'none of those is opened');
  const wrong = packet(ME[0], TARGET[0]);
  r.heard(wrong, 'h6');
  r.heard(wrong, 'h6'); // another observation of the same transmission
  await tick();
  assert.strictEqual(r.opened.length, 1, 'opened once');
  const right = packet(ME[0], TARGET[0]);
  right[right.length - 18] = 7;
  r.emit({ type: 'packet', data: { raw_hex: MC.toHex(right) } }); // no hash: the raw bytes name it
  const out = await pending;
  assert.strictEqual(out.answer, 'ok');
  assert.strictEqual(r.opened.length, 2);
  assert.strictEqual(r.tr.seenSize(), 2);
  assert.deepStrictEqual(r.posts, [{ observer: 'OBS', target: MC.toHex(TARGET), tx: '010203' }]);
});

test('no key yet: nothing is opened', async () => {
  const r = rig();
  r.key.pub = null;
  const pending = r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  r.heard(packet(ME[0], TARGET[0]), 'h1');
  await tick();
  assert.strictEqual(r.opened.length, 0);
  assert.strictEqual(r.tr.seenSize(), 0, 'not even remembered');
  r.tr.close();
  assert.deepStrictEqual(await pending, { error: 'Stopped.' });
});

test('a key.open that throws or rejects counts as no answer', async () => {
  for (const o of [{ openThrows: true }, { openRejects: true }]) {
    const r = rig(Object.assign({ answerMs: 60 }, o));
    const pending = r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
    await tick();
    r.heard(packet(ME[0], TARGET[0]), 'h1');
    const out = await pending;
    assert.strictEqual(r.opened.length, 1);
    assert.strictEqual(out.timedOut, true, JSON.stringify(o));
  }
});

test('without a match: done at sent; progress for the steps before', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => {
    rr.result(id, 'published');
    rr.heard(packet(ME[0], TARGET[0]), 'h0'); // heard while the step runs
    rr.result(id, 'sent');
  }) });
  const said = [];
  const out = await r.tr.send(new Uint8Array([9]), null, (t, k) => said.push([k, t]));
  assert.deepStrictEqual(out, { sent: true, status: 'sent' });
  assert.deepStrictEqual(said, [['pending', 'Handed to the observer…']]);
  r.heard(packet(ME[0], TARGET[0]), 'h1');
  await tick();
  assert.strictEqual(r.opened.length, 0, 'no match: packets are not opened');
});

test('the hash names a transmission: other path bytes are the same one', async () => {
  const r = rig();
  const pending = r.tr.send(new Uint8Array([1]), () => null, () => {});
  await tick();
  const body = new Uint8Array(20);
  body[0] = ME[0]; body[1] = TARGET[0];
  const p = { routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, payload: body };
  r.heard(MR.encodePacket(p), 'h1');
  r.heard(MR.encodePacket(Object.assign({ path: ['aa'] }, p)), 'h1');
  await tick();
  assert.strictEqual(r.opened.length, 1);
  r.tr.close();
  await pending;
});

test('it remembers at most maxSeen transmissions and forgets the oldest first', async () => {
  const r = rig({ maxSeen: 2 });
  const pending = r.tr.send(new Uint8Array([1]), () => null, () => {});
  await tick();
  const p = packet(ME[0], TARGET[0]);
  ['h1', 'h2', 'h3'].forEach((h) => r.heard(p, h));
  await tick();
  assert.strictEqual(r.opened.length, 3);
  assert.strictEqual(r.tr.seenSize(), 2);
  r.heard(p, 'h3');
  await tick();
  assert.strictEqual(r.opened.length, 3, 'the newest is still known');
  r.heard(p, 'h1');
  await tick();
  assert.strictEqual(r.opened.length, 4, 'the oldest was forgotten');
  assert.strictEqual(r.tr.seenSize(), 2);
  r.tr.close();
  await pending;
});

test('only this command\'s results count, also those that come before the POST answers', async () => {
  const r = rig({ onPost: (rr, id) => {
    // Every browser gets every command's results, and ours may come first.
    rr.result('c99', 'dropped', 'budget');
    rr.result(id, 'published');
    setImmediate(() => { rr.result('c98', 'dropped', 'budget'); rr.result(id, 'sent'); });
  } });
  const said = [];
  const out = await r.tr.send(new Uint8Array([1]), null, (t) => said.push(t));
  assert.deepStrictEqual(out, { sent: true, status: 'sent' });
  assert.deepStrictEqual(said, ['Handed to the observer…']);
});

test('an answer comes with the time since the command went out', async () => {
  const r = rig({ onPost: (rr) => setImmediate(() => { rr.clock += 1234; rr.heard(packet(ME[0], TARGET[0]), 'h1'); }) });
  const out = await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.ok(out.answer);
  assert.strictEqual(out.ms, 1234);
});

test('a POST that is not a 202 with an id, or that fails, ends the step at once', async () => {
  // Any 4xx, or a 5xx CoreScope marks queued: false (written before it
  // queues anything): nothing was queued. Any other answer may have come
  // for a request CoreScope already queued: a proxy's 5xx, even with a JSON
  // error of its own, or a 2xx without an id.
  const lost = (code) => ({ error: MS.lostAnswerText(code), status: 'network' });
  const cases = [
    [{ status: 403, body: { error: 'no', reason: 'observer_not_owned' } }, { error: MS.refusalText(403, { reason: 'observer_not_owned' }), status: 'http_403' }],
    [{ status: 503, body: { error: 'the gateway is busy, please try again', queued: false } }, { error: 'The gateway queue is full. Try again shortly.', status: 'http_503' }],
    [{ status: 503, body: { error: 'the gateway is busy, please try again', queued: false }, retryAfter: '5' }, { error: 'The gateway queue is full. Try again shortly.', status: 'http_503', retryAfter: 5 }],
    [{ status: 500, body: { error: 'could not queue the packet', queued: false } }, { error: 'CoreScope refused the command (HTTP 500).', status: 'http_500' }],
    // A proxy in front of CoreScope can answer 500 or 503 with a JSON error
    // after CoreScope queued the command: without the marker it may have
    // gone out.
    [{ status: 503, body: { error: 'Upstream unavailable' } }, lost(503)],
    [{ status: 500, body: { error: 'could not queue the packet' } }, lost(500)],
    [{ status: 503, body: { error: 'the gateway is busy, please try again', queued: 'false' } }, lost(503)],
    [{ status: 500, body: { error: 'x', queued: true } }, lost(500)],
    [{ status: 202, body: { queued: false } }, lost(202)],
    [{ status: 413, body: null }, { error: 'CoreScope refused the command (HTTP 413).', status: 'http_413' }],
    [{ status: 504, body: null }, lost(504)],
    [{ status: 504, body: {} }, lost(504)],
    [{ status: 502, body: { message: 'bad gateway' } }, lost(502)],
    // A proxy's error of its own.
    [{ status: 502, body: { error: 'Bad Gateway' } }, lost(502)],
    [{ status: 504, body: { error: 'Gateway Timeout' } }, lost(504)],
    [{ status: 503, body: null }, lost(503)],
    [{ status: 200, body: { id: 'x' } }, lost(200)],
    [{ status: 202, body: {} }, lost(202)],
    [{ status: 202, body: null }, lost(202)],
  ];
  for (const [http, want] of cases) {
    const r = rig({ http, answerMs: 5000 });
    assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}), want, JSON.stringify(http));
  }
  assert.match(MS.lostAnswerText(504), /^CoreScope's answer did not come through \(HTTP 504\), so this page cannot tell whether it took the command\. It may have gone out\.$/);
  assert.ok(!MS.notSent('network'));
  const r = rig({ answerMs: 5000 });
  r.deps.post = () => Promise.reject(new Error('offline'));
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: 'Could not reach CoreScope.', status: 'network' });
});

test('a timeout says how far the command got', async () => {
  let r = rig({ answerMs: 40 });
  r.deps.post = () => new Promise(() => {}); // the POST never comes back
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: MS.timeoutText(false, true, null, 0), status: 'network', timedOut: true });
  r = rig({ answerMs: 40 });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: MS.timeoutText(true, true, null, 0), status: 'timeout', timedOut: true });
  r = rig({ answerMs: 40, onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: MS.timeoutText(true, true, 'sent', 0), status: 'sent', timedOut: true });
});

test('a live feed that dropped during the wait: the step does not know how far its command got', async () => {
  // A server restart (a deploy) while the step waits: the result the
  // ingestor logged meanwhile never reached this page.
  const gapped = (onPost) => rig({ answerMs: 40, onPost: (rr, id) => setImmediate(() => onPost(rr, id)) });
  let r = gapped((rr) => rr.emit({ type: MS.FEED_GAP }));
  let out = await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.deepStrictEqual(out, { error: MS.timeoutText(true, true, null, 0, true), status: 'timeout', timedOut: true });
  assert.match(out.error, /dropped while this page waited.*It may have gone out\.$/);
  assert.ok(!/did not go out/.test(out.error), 'never "did not go out" when the page may have missed it');
  r = gapped((rr, id) => { rr.result(id, 'sent'); rr.emit({ type: MS.FEED_GAP }); });
  out = await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.deepStrictEqual(out, { error: MS.timeoutText(true, true, 'sent', 0, true), status: 'sent', timedOut: true });
  assert.match(out.error, /^Sent on air, but the connection to CoreScope dropped .* may have missed the answer\.$/);
  // A gap before the POST's answer counts too; one after the step ended
  // changes nothing.
  r = rig({ answerMs: 40 });
  const post = r.deps.post;
  r.deps.post = (b) => { r.emit({ type: MS.FEED_GAP }); return post(b); };
  out = await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.strictEqual(out.error, MS.timeoutText(true, true, null, 0, true));
  r = rig({ answerMs: 40, onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  out = await r.tr.send(new Uint8Array([1]), null, () => {});
  r.emit({ type: MS.FEED_GAP });
  assert.deepStrictEqual(out, { sent: true, status: 'sent' });
  // The step after a gap starts clean.
  r = gapped((rr, id) => { if (id === 'c1') rr.emit({ type: MS.FEED_GAP }); });
  await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  out = await r.tr.send(new Uint8Array([2]), anyAnswer, () => {});
  assert.strictEqual(out.error, MS.timeoutText(true, true, null, 0), 'the next step had no gap');
});

test('notSent: only a final status or a refused POST says nothing went out; a step that ran out of time may have sent it', async () => {
  // The final statuses (resultText), busy from send's own retry, and
  // every HTTP refusal of the POST: nothing went on air.
  for (const status of ['busy', 'refused', 'dropped', 'failed', 'publish_failed', 'http_401', 'http_403', 'http_409', 'http_429']) {
    assert.strictEqual(MS.notSent(status), true, status);
  }
  // What a timeout leaves (no PUBACK, the observer took it, no status at
  // all, a feed gap, a POST whose answer never came or was lost), and the
  // statuses of a packet on air.
  for (const status of ['unconfirmed', 'published', 'timeout', 'network', 'sent', 'unknown', undefined, null, '', 'http', 'xhttp_403']) {
    assert.strictEqual(MS.notSent(status), false, String(status));
  }
  // Each kind of timeout as the transport resolves it.
  const timedOut = async (onPost, post) => {
    const r = rig({ answerMs: 40, onPost: onPost && ((rr, id) => setImmediate(() => onPost(rr, id))) });
    if (post) r.deps.post = post;
    return r.tr.send(new Uint8Array([1]), null, () => {});
  };
  const outs = [
    await timedOut((rr, id) => rr.result(id, 'published')),
    await timedOut((rr, id) => rr.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'publish_timeout' } })),
    // Any other failed publish but no connection at all (paho's "connection
    // lost before Publish completed" comes for a PUBLISH already written).
    await timedOut((rr, id) => rr.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'publish_failed' } })),
    await timedOut((rr, id) => rr.emit({ type: 'downlink_result', data: { id, status: 'publish_failed' } })),
    await timedOut((rr) => rr.emit({ type: MS.FEED_GAP })),
    await timedOut(null, () => new Promise(() => {})),
    await timedOut(null, () => Promise.reject(new Error('offline'))),
  ];
  assert.deepStrictEqual(outs.map((o) => o.status), ['published', 'unconfirmed', 'unconfirmed', 'unconfirmed', 'timeout', 'network', 'network']);
  assert.ok(outs.every((o) => !o.sent && !MS.notSent(o.status)), JSON.stringify(outs));
  const dropped = await timedOut((rr, id) => rr.emit({ type: 'downlink_result', data: { id, status: 'dropped', reason: 'budget' } }));
  assert.deepStrictEqual([dropped.status, MS.notSent(dropped.status)], ['dropped', true]);
  // No open connection to the broker: no broker got it.
  const down = await timedOut((rr, id) => rr.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'source_not_connected' } }));
  assert.deepStrictEqual([down.error, down.status, MS.notSent(down.status)], ['CoreScope could not reach the observer.', 'publish_failed', true]);
});

test('onAir: true only when the observer reported it sent; its "unknown" and a step with no final status may have sent it', async () => {
  assert.strictEqual(MS.onAir({ sent: true, status: 'sent' }), true);
  assert.strictEqual(MS.onAir({ sent: true, status: 'unknown' }), null, 'the observer could not tell');
  for (const status of ['busy', 'refused', 'dropped', 'failed', 'publish_failed', 'http_403']) assert.strictEqual(MS.onAir({ error: 'x', status }), false, status);
  for (const status of ['unconfirmed', 'published', 'timeout', 'network', undefined]) assert.strictEqual(MS.onAir({ error: 'x', status }), null, String(status));
  // As the transport resolves the observer's unknown for a step without a match.
  const r = rig({ answerMs: 400, onPost: (rr, id) => setImmediate(() => rr.result(id, 'unknown')) });
  const out = await r.tr.send(new Uint8Array([1]), null, () => {});
  assert.deepStrictEqual([out, MS.onAir(out)], [{ sent: true, status: 'unknown' }, null]);
  assert.strictEqual(MS.UNKNOWN_TEXT, 'The observer could not tell whether it went out.');
  assert.strictEqual(MS.resultText('unknown').text, MS.UNKNOWN_TEXT + ' Waiting for an answer…');
});

test('close stops a pending step and every later one, and forgets what it saw', async () => {
  const r = rig();
  const pending = r.tr.send(new Uint8Array([1]), () => null, () => {});
  await tick();
  r.heard(packet(ME[0], TARGET[0]), 'h1');
  await tick();
  r.tr.close();
  assert.deepStrictEqual(await pending, { error: 'Stopped.' });
  assert.strictEqual(r.tr.seenSize(), 0);
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([2]), anyAnswer, () => {}), { error: 'Stopped.' });
});

test('spacing: the next command waits for the observer\'s spacing plus 250 ms', async () => {
  const r = rig({ spacing: 3000, onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  await r.tr.send(new Uint8Array([1]), null, () => {});
  r.clock += 1000;
  await r.tr.send(new Uint8Array([2]), null, () => {});
  assert.deepStrictEqual(r.slept, [2250]);
});

test('busy: sent again once, then given up', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'refused', 'observer_busy')) });
  const said = [];
  const out = await r.tr.send(new Uint8Array([1]), null, (t) => said.push(t));
  assert.deepStrictEqual(out, { error: 'The observer stayed busy. Try again in a moment.', status: 'busy' });
  assert.strictEqual(r.posts.length, 2);
  assert.deepStrictEqual(said, ['The observer is busy. Trying again…', 'The observer is busy. Trying again…']);
});

// No PUBACK in time (contract §9): CoreScope cannot tell whether the
// observer got it, so it may still go out. Not final, never 'not sent': the
// step keeps waiting, and a later result or answer counts.
test('no PUBACK in time: delivery unknown; the step keeps waiting, and a timeout says it may have gone out', async () => {
  assert.deepStrictEqual(MS.resultText('publish_failed', 'publish_timeout'),
    { text: 'CoreScope could not confirm that the observer got it. It may still go out. Waiting…', kind: 'pending', final: false });
  // Only no connection at all is final; any other failed publish may have
  // gone out, as no PUBACK does.
  assert.deepStrictEqual(MS.resultText('publish_failed', 'source_not_connected'), { text: 'CoreScope could not reach the observer.', kind: 'error', final: true });
  for (const reason of ['publish_failed', undefined, 'other']) {
    assert.deepStrictEqual(MS.resultText('publish_failed', reason), MS.resultText('publish_failed', 'publish_timeout'), String(reason));
  }
  assert.strictEqual(MS.timeoutText(true, true, 'unconfirmed', 20),
    'CoreScope could not confirm that the observer got it, and no answer came within 20 s. It may have gone out.');
  assert.strictEqual(MS.timeoutText(true, false, 'unconfirmed', 20),
    'CoreScope could not confirm that the observer got it, and the observer did not report sending it within 20 s. It may have gone out.');
  let r = rig({ answerMs: 40, onPost: (rr, id) => setImmediate(() => rr.result(id, 'publish_failed', 'publish_timeout')) });
  const said = [];
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, (t, k) => said.push([k, t])),
    { error: MS.timeoutText(true, true, 'unconfirmed', 0), status: 'unconfirmed', timedOut: true });
  assert.deepStrictEqual(said, [['pending', 'CoreScope could not confirm that the observer got it. It may still go out. Waiting…']]);
  // The observer's result still comes: without a match, done at sent.
  r = rig({ onPost: (rr, id) => setImmediate(() => { rr.result(id, 'publish_failed', 'publish_timeout'); rr.result(id, 'sent'); }) });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), null, () => {}), { sent: true, status: 'sent' });
  r = rig({ onPost: (rr, id) => setImmediate(() => { rr.result(id, 'publish_failed', 'publish_failed'); rr.result(id, 'sent'); }) });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), null, () => {}), { sent: true, status: 'sent' }, 'a connection lost after the PUBLISH');
  // And with one, the answer counts.
  r = rig({ onPost: (rr, id) => setImmediate(() => { rr.result(id, 'publish_failed', 'publish_timeout'); rr.heard(packet(ME[0], TARGET[0]), 'h0'); }) });
  const out = await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.ok(out.answer, JSON.stringify(out));
});

test('a refused POST and a final status end the step with their text', async () => {
  let r = rig({ http: { status: 403, body: { reason: 'not_verified_owner' } } });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: 'Only a verified owner of this repeater can send to it.', status: 'http_403' });
  const drops = [];
  r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'dropped', 'budget')) });
  r.deps.onDrop = (reason) => drops.push(reason);
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: 'The observer dropped it: its airtime for the hour is used up.', status: 'dropped' });
  assert.deepStrictEqual(drops, ['budget']);
});

test('a refusal tells the caller its reason (onRefused), the POST\u2019s or the gateway\u2019s result; one with none does not', async () => {
  const seen = [];
  let r = rig({ http: { status: 403, body: { error: 'no', reason: 'observer_not_owned' } } });
  r.deps.onRefused = (reason) => seen.push(reason);
  assert.strictEqual((await r.tr.send(new Uint8Array([1]), anyAnswer, () => {})).status, 'http_403');
  r = rig({ http: { status: 503, body: { error: 'full' } } });
  r.deps.onRefused = (reason) => seen.push(reason);
  await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'refused', 'observer_not_owned')) });
  r.deps.onRefused = (reason) => seen.push(reason);
  await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  assert.deepStrictEqual(seen, ['observer_not_owned', 'observer_not_owned'], 'the POST\u2019s, none, the result\u2019s');
  r = rig({ http: { status: 403, body: { reason: 'observer_not_owned' } } });
  assert.strictEqual((await r.tr.send(new Uint8Array([1]), anyAnswer, () => {})).status, 'http_403', 'without onRefused');
});

test('a command the observer reports sent tells the caller (onSent), once; no other status does', async () => {
  let sent = 0;
  let r = rig({ onPost: (rr, id) => setImmediate(() => { rr.result(id, 'published'); rr.result(id, 'sent'); }) });
  r.deps.onSent = () => sent++;
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), null, () => {}), { sent: true, status: 'sent' });
  assert.strictEqual(sent, 1);
  for (const status of ['published', 'unknown', 'dropped', 'failed']) {
    r = rig({ answerMs: 40, onPost: (rr, id) => setImmediate(() => rr.result(id, status, 'budget')) });
    r.deps.onSent = () => sent++;
    await r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  }
  assert.strictEqual(sent, 1, 'only sent');
});

test('a refused POST carries its Retry-After in seconds, when it gave one', async () => {
  let r = rig({ http: { status: 429, body: { error: 'rate_limited' }, retryAfter: '7.2' } });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: 'Too many commands. Try again in 8 s.', status: 'http_429', retryAfter: 7.2 });
  for (const retryAfter of [undefined, '', '0', 'soon']) {
    r = rig({ http: { status: 429, body: { error: 'rate_limited' }, retryAfter } });
    const out = await r.tr.send(new Uint8Array([1]), null, () => {});
    assert.strictEqual(out.status, 'http_429', String(retryAfter));
    assert.ok(!('retryAfter' in out), 'none when none usable: ' + retryAfter);
  }
});

test('a refused POST carries the send limit its body names, when it names one', async () => {
  let r = rig({ http: { status: 429, body: { error: 'x', reason: 'rate_limited', window: 'instance' }, retryAfter: '40' } });
  assert.deepStrictEqual(await r.tr.send(new Uint8Array([1]), anyAnswer, () => {}),
    { error: 'Too many commands. Try again in 40 s.', status: 'http_429', retryAfter: 40, window: 'instance' });
  for (const body of [{ error: 'x', reason: 'rate_limited' }, { error: 'x', window: '' }, { error: 'x', window: 7 }, null]) {
    r = rig({ http: { status: 429, body, retryAfter: '40' } });
    const out = await r.tr.send(new Uint8Array([1]), null, () => {});
    assert.ok(!('window' in out), 'none when none named: ' + JSON.stringify(body));
  }
});

test('the texts and login checks are the ones the node page shows', () => {
  assert.strictEqual(MS.ANSWER_MS, 20000);
  assert.strictEqual(MS.refusalText(429, {}, '7.2'), 'Too many commands. Try again in 8 s.');
  assert.deepStrictEqual(MS.resultText('sent'), { text: 'Sent on air. Waiting for the answer…', kind: 'pending', final: false });
  assert.match(MS.timeoutText(true, true, 'sent', 20), /^Sent on air, but no answer was heard within 20 s\./);
  const login = MC.fromHex('01020304' + '0000' + '0103' + 'a1b2c3d4' + '02' + '000000');
  assert.strictEqual(MS.loginShape(login), true);
  assert.strictEqual(MS.loginShape(login.subarray(0, 12)), false);
});

// Every packet with no hops goes at path length 0x40.
// Path modes came in MeshCore 3e76161e, first released in 1.14.0
// (3fe2dd7f); 1.13.0 (e2571acc) reads 0x40 as 64 path bytes and drops the
// packet. The versions below are as the firmware writes them: FIRMWARE_VERSION
// is "v1.14.0" in MyMesh.h, build.sh makes it "<version>-<commit>" (an
// observer build "<version>.<build>-observer[-<channel>]-<commit>"), the
// owner info the server's telemetry reads starts with it, and `ver`
// answers "%s (Build: %s)" (CommonCLI.cpp).
test('firmwareVersion: a repeater\'s version as it reports it, in numbers; null for anything else', () => {
  const v = (s) => MS.firmwareVersion(s);
  const n = (major, minor, patch) => ({ major, minor, patch });
  assert.deepStrictEqual(v('v1.14.0'), n(1, 14, 0), 'MyMesh.h as it stands');
  assert.deepStrictEqual(v('v1.13.0-e2571ac'), n(1, 13, 0), 'a release build: version and commit');
  assert.deepStrictEqual(v('v1.14.0-3fe2dd7 (Build: 6 Mar 2026)'), n(1, 14, 0), 'the ver reply');
  assert.deepStrictEqual(v('v1.19.0-abcdef (Build: 3 Dec 2026)'), n(1, 19, 0), 'the ver reply of a newer one');
  assert.deepStrictEqual(v('v1.13.0 (Build: 15 Feb 2026)'), n(1, 13, 0), 'the ver reply of a build with no commit');
  assert.deepStrictEqual(v('v1.16.0.5-observer-abcdef'), n(1, 16, 0), 'an observer build with its build number');
  assert.deepStrictEqual(v('v1.19.0-observer-beta-a292187'), n(1, 19, 0), 'an observer build with its channel');
  assert.deepStrictEqual(v('1.12.0'), n(1, 12, 0), 'without the v');
  assert.deepStrictEqual(v('v2.0.0'), n(2, 0, 0));
  assert.deepStrictEqual(v('v1.013.0'), n(1, 13, 0), 'a leading zero is still a number');
  for (const s of [null, undefined, 7, 1.14, {}, ['v1.13.0'], '', 'v', 'v1', 'v1.14', 'v1.14.x', 'v1..13.0', 'v-1.13.0', 'V1.13.0',
    ' v1.13.0', 'v1.13.0abc', 'v1.13.0_rc1', 'custom-1.13.0', 'firmware v1.13.0', 'v1.13.0\u202e']) {
    assert.strictEqual(v(s), null, JSON.stringify(s));
  }
});

test('oldFirmwareText: one line for a repeater before 1.14.0; nothing from 1.14.0, or for a version that cannot be read', () => {
  assert.strictEqual(MS.OLD_FIRMWARE_UPDATE,
    'This firmware is older than 1.14, so the repeater cannot answer anything this site sends. Update it to 1.14 or later.');
  for (const s of ['v1.13.0', 'v1.13.0-e2571ac', 'v1.13.99', 'v1.9.1-abc (Build: 2 Oct 2025)', 'v1.0.0', 'v0.9.0', 'v0.99.0', '1.13.0']) {
    assert.strictEqual(MS.oldFirmwareText(s), MS.OLD_FIRMWARE_UPDATE, s);
  }
  for (const s of ['v1.14.0', 'v1.14.0-3fe2dd7 (Build: 6 Mar 2026)', 'v1.14.1', 'v1.15.0', 'v1.19.0-a292187', 'v2.0.0', 'v2.13.0',
    'v10.0.0', 'v1.13', 'custom', '', null, undefined, 7]) {
    assert.strictEqual(MS.oldFirmwareText(s), '', JSON.stringify(s));
  }
});

test('a step that went on air and got no answer says what may be wrong; no timeout text names firmware before 1.14', () => {
  assert.strictEqual(MS.OLD_FIRMWARE_NO_ANSWER, undefined, 'the sentence is gone, not only unused');
  assert.strictEqual(MS.timeoutText(true, true, 'sent', 20), 'Sent on air, but no answer was heard within 20 s. The repeater may not ' +
    'hear this observer, or no observer heard its answer.');
  for (const [taken, wantsAnswer, last] of [[true, true, 'sent'], [false, true, null], [true, true, null], [true, true, 'published'], [true, true, 'unknown'],
    [true, false, 'sent'], [true, false, 'unknown'], [true, false, 'published']]) {
    assert.ok(!/1\.14/.test(MS.timeoutText(taken, wantsAnswer, last, 20)), JSON.stringify([taken, wantsAnswer, last]));
  }
});

// A phase 2 key's answers (§10). A reply as MeshRemote.readReply gives it.
const LOGIN = (clock, rand) => MC.fromHex(MC.toHex(MC.u32le(clock)) + '0000' + '0103' + rand + '02' + '000000');

test('phase 2 login: as phase 1, and its random bytes are not all zero', () => {
  const sent = new Set([1796385700]);
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1796385800, 'a1b2c3d4') }, sent, 0).timestamp, 1796385800);
  ['01000000', '00010000', '00000100', '00000001'].forEach((r) => {
    assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1796385800, r) }, sent, 0).isAdmin, true, 'one non-zero byte is enough: ' + r);
  });
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1796385800, '00000000') }, sent, 0), null, 'all zero: our own blank login relabelled');
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1796385700, 'a1b2c3d4') }, sent, 0), null, 'a tag we sent');
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1796385800, 'a1b2c3d4') }, sent, 1796385800), null, 'not newer than the last login answer');
  assert.strictEqual(MS.phase2LoginMatch({ response: MC.fromHex('00'.repeat(16)) }, sent, 0), null);
  assert.strictEqual(MS.phase2LoginMatch(null, sent, 0), null);
});

// A node without a battery-backed clock that restarted answers
// with a clock behind the one stored: still refused, and onBehind hears it.
test('phase 2 login: an answer refused only for a clock behind the last one is still refused, and onBehind hears its clock', () => {
  const sent = new Set([1715731300]);
  const last = 1796385800;
  const heard = [];
  const onBehind = (clock) => heard.push(clock);
  const m = (clock, rand, tags) => MS.phase2LoginMatch({ response: LOGIN(clock, rand || 'a1b2c3d4') }, tags || sent, last, onBehind);
  assert.strictEqual(m(1715731200), null, 'a clock in 2024 after a restart: not taken');
  assert.deepStrictEqual(heard, [1715731200], 'but heard as behind');
  assert.strictEqual(m(last - 1), null);
  assert.deepStrictEqual(heard, [1715731200, last - 1], 'one second behind is behind');
  heard.length = 0;
  assert.strictEqual(m(last), null, 'the same clock as the last answer taken');
  assert.strictEqual(m(1715731300), null, 'a tag this key sent');
  assert.strictEqual(m(1715731200, '00000000'), null, 'random bytes all zero');
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1715731200, 'a1b2c3d4').subarray(0, 12) }, sent, last, onBehind), null, 'not a login answer');
  assert.strictEqual(MS.phase2LoginMatch(null, sent, last, onBehind), null);
  assert.deepStrictEqual(heard, [], 'none of those is a clock behind: each fails another check');
  assert.strictEqual(m(last + 1).timestamp, last + 1, 'a later clock is taken');
  assert.deepStrictEqual(heard, [], 'and is not behind');
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1715731200, 'a1b2c3d4') }, sent, last), null, 'without onBehind: refused all the same');
  assert.strictEqual(MS.phase2LoginMatch({ response: LOGIN(1715731200, 'a1b2c3d4') }, sent, 0, onBehind).timestamp, 1715731200, 'no clock stored: taken');
  assert.deepStrictEqual(heard, []);
  // Phase 1's check is unchanged.
  assert.strictEqual(MS.loginMatch({ response: LOGIN(1715731200, 'a1b2c3d4') }, sent, last), null);
  assert.strictEqual(MS.loginMatch({ response: LOGIN(last + 1, '00000000') }, sent, last).timestamp, last + 1);
});

test('access-list answer: its tag, its shape, this key as admin, and not a login answer', () => {
  const pad = (b) => MC.concat(b, new Uint8Array((16 - (b.length % 16)) % 16));
  const tag = 1796385900;
  const own = MC.fromHex('c1d2e3f4a5b6' + '77'.repeat(26));
  const list = (t, hex) => ({ response: pad(MC.concat(MC.u32le(t), MC.fromHex(hex))) });
  const good = list(tag, 'c1d2e3f4a5b603' + '11223344556603');
  assert.deepStrictEqual(MS.accessListMatch(good, tag, own).entries.map((e) => e.prefix), ['c1d2e3f4a5b6', '112233445566']);
  assert.strictEqual(MS.accessListMatch(good, tag + 1, own), null, 'another tag');
  assert.strictEqual(MS.accessListMatch(list(tag, 'c1d2e3f4a5b601' + '11223344556603'), tag, own), null, 'this key, but not admin');
  assert.strictEqual(MS.accessListMatch(list(tag, '11223344556603'), tag, own), null, 'without this key');
  assert.strictEqual(MS.accessListMatch(list(tag, 'c1d2e3f4a5b603aa'), tag, own), null, 'not the list\'s shape');
  // A login answer whose clock equals the tag, and which also reads as a
  // one-entry list holding this key: refused as a login answer.
  const ownLike = MC.fromHex('0000' + '0103' + 'a1b2' + '77'.repeat(26));
  const loginLike = { response: pad(MC.fromHex(MC.toHex(MC.u32le(tag)) + '0000' + '0103' + 'a1b2' + '03')) };
  assert.ok(MS.loginShape(loginLike.response) && MR.parseAccessList(loginLike.response), 'it is both');
  assert.strictEqual(MS.accessListMatch(loginLike, tag, ownLike), null);
  assert.strictEqual(MS.accessListMatch({ response: null }, tag, own), null);
  assert.strictEqual(MS.accessListMatch(null, tag, own), null);
});

test('CLI reply: typed CLI data, attempt 0, padded UTF-8, newer than the last answer, not a tag, with the pending prefix', () => {
  const pad = (b) => MC.concat(b, new Uint8Array((16 - (b.length % 16)) % 16));
  const reply = (clock, flags, text, extra) => ({ cli: MR.parseCliReply(pad(MC.concat(MC.u32le(clock), new Uint8Array([flags]), MC.utf8(text), extra || new Uint8Array(0)))) });
  const sent = new Set([1796386000]);
  const last = 1796385800;
  assert.deepStrictEqual(MS.cliMatch(reply(1796385900, 4, 'Xy|v1.19.0'), 'Xy', sent, last), { timestamp: 1796385900, text: 'v1.19.0' });
  assert.deepStrictEqual(MS.cliMatch(reply(1796385900, 4, 'Xy|'), 'Xy', sent, last), { timestamp: 1796385900, text: '' }, 'an empty reply after the prefix');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'Xz|v1.19.0'), 'Xy', sent, last), null, 'another command\'s prefix');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'xy|v1.19.0'), 'Xy', sent, last), null, 'the prefix is exact');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'Xy v1.19.0'), 'Xy', sent, last), null, 'no bar after it');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'v1.19.0'), 'Xy', sent, last), null, 'no prefix');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 12, 'Xy|ver'), 'Xy', sent, last), null, 'a command (TXT_TYPE_CLI_COMMAND) heard back');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 0, 'Xy|OK'), 'Xy', sent, last), null, 'plain text');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 5, 'Xy|OK'), 'Xy', sent, last), null, 'attempt 1');
  assert.strictEqual(MS.cliMatch(reply(1796385800, 4, 'Xy|OK'), 'Xy', sent, last), null, 'not newer than the last answer taken');
  assert.strictEqual(MS.cliMatch(reply(1796386000, 4, 'Xy|OK'), 'Xy', sent, last), null, 'a tag this key sent');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'Xy|OK', MC.fromHex('0041')), 'Xy', sent, last), null, 'text after the padding');
  assert.strictEqual(MS.cliMatch(reply(1796385900, 4, 'Xy|OK', new Uint8Array(16)), 'Xy', sent, last), null, 'a whole block of padding');
  const bad = { cli: MR.parseCliReply(pad(MC.concat(MC.u32le(1796385900), new Uint8Array([4]), MC.fromHex('58797c4fff')))) };
  assert.strictEqual(MS.cliMatch(bad, 'Xy', sent, last), null, 'not UTF-8');
  assert.strictEqual(MS.cliMatch({ cli: null }, 'Xy', sent, last), null);
  assert.strictEqual(MS.cliMatch({ response: MC.fromHex('00'.repeat(16)), cli: null }, 'Xy', sent, last), null, 'a RESPONSE');
  assert.strictEqual(MS.cliMatch(null, 'Xy', sent, last), null);
});

test('CLI reply: one refused only for a clock behind the last one is still refused, and onBehind hears its clock', () => {
  const pad = (b) => MC.concat(b, new Uint8Array((16 - (b.length % 16)) % 16));
  const reply = (clock, flags, text, extra) => ({ cli: MR.parseCliReply(pad(MC.concat(MC.u32le(clock), new Uint8Array([flags]), MC.utf8(text), extra || new Uint8Array(0)))) });
  const sent = new Set([1715731300]);
  const last = 1796385800;
  const heard = [];
  const onBehind = (clock) => heard.push(clock);
  assert.strictEqual(MS.cliMatch(reply(1715731200, 4, 'Xy|v1.19.0'), 'Xy', sent, last, onBehind), null, 'a clock in 2024 after a restart: not taken');
  assert.deepStrictEqual(heard, [1715731200], 'but heard as behind');
  heard.length = 0;
  assert.strictEqual(MS.cliMatch(reply(last, 4, 'Xy|OK'), 'Xy', sent, last, onBehind), null, 'the same clock as the last answer taken');
  assert.strictEqual(MS.cliMatch(reply(1715731200, 4, 'Xz|OK'), 'Xy', sent, last, onBehind), null, 'another command\'s prefix');
  assert.strictEqual(MS.cliMatch(reply(1715731300, 4, 'Xy|OK'), 'Xy', sent, last, onBehind), null, 'a tag this key sent');
  assert.strictEqual(MS.cliMatch(reply(1715731200, 12, 'Xy|ver'), 'Xy', sent, last, onBehind), null, 'a command heard back');
  assert.strictEqual(MS.cliMatch(reply(1715731200, 5, 'Xy|OK'), 'Xy', sent, last, onBehind), null, 'attempt 1');
  assert.strictEqual(MS.cliMatch(reply(1715731200, 4, 'Xy|OK', MC.fromHex('0041')), 'Xy', sent, last, onBehind), null, 'text after the padding');
  assert.strictEqual(MS.cliMatch(null, 'Xy', sent, last, onBehind), null);
  assert.deepStrictEqual(heard, [], 'none of those is a clock behind: each fails another check');
  assert.deepStrictEqual(MS.cliMatch(reply(last + 1, 4, 'Xy|OK'), 'Xy', sent, last, onBehind), { timestamp: last + 1, text: 'OK' });
  assert.deepStrictEqual(heard, [], 'a later clock is taken, not behind');
  assert.strictEqual(MS.cliMatch(reply(1715731200, 4, 'Xy|OK'), 'Xy', sent, last), null, 'without onBehind: refused all the same');
});

test('the CLI refusals have words, on the POST and on the WebSocket', () => {
  const words = {
    cli_console_only: 'CLI commands go only through the admin console.',
    observer_not_owned: 'MeshView sends only through an observer on a node your account owns. Pick one of your own observers.',
    observer_no_cli: 'That observer does not pass CLI replies on. Pick one that can.',
    cli_limit: 'Your account has sent as many CLI commands as it may this hour. Try again later.',
  };
  for (const [reason, text] of Object.entries(words)) {
    assert.strictEqual(MS.refusalText(403, { reason }), text, reason);
    assert.deepStrictEqual(MS.resultText('refused', reason), { text, kind: 'error', final: true }, reason);
  }
});

test('gateway_closed (gateway.allowCompanions) has words, on the WebSocket', () => {
  const text = 'This site no longer lets your account use remote access.';
  assert.deepStrictEqual(MS.resultText('refused', 'gateway_closed'), { text, kind: 'error', final: true });
});

// The ways a session's packets go, from the route picked.
test('routeWays: none or no hops is no hops both ways; one 2-byte hop is the same both ways, as copies', () => {
  for (const r of [null, undefined, { hashSize: 2, hops: [] }, { hashSize: 1, hops: [] }]) {
    const w = MS.routeWays(r);
    assert.strictEqual(w.to, MR.NO_HOPS, JSON.stringify(r));
    assert.strictEqual(w.back, MR.NO_HOPS, JSON.stringify(r));
  }
  const hop = { hashSize: 2, hops: ['5a17'] };
  const w = MS.routeWays(hop);
  assert.deepStrictEqual(w, { to: { hashSize: 2, hops: ['5a17'] }, back: { hashSize: 2, hops: ['5a17'] } });
  w.to.hops.push('ffff');
  w.back.hops.push('eeee');
  assert.deepStrictEqual(hop, { hashSize: 2, hops: ['5a17'] }, 'the route picked is not changed');
  assert.deepStrictEqual(MS.routeWays(hop).back, { hashSize: 2, hops: ['5a17'] }, 'nor the next ways');
  assert.notStrictEqual(MS.routeWays(hop).to, MS.routeWays(hop).back, 'there and back are two copies');
});

// The owner's own route, a chain of up to MAX_ROUTE_HOPS.
test('routeWays: a chain of 2-byte hops goes there in order and back the other way, as copies', () => {
  assert.strictEqual(MS.MAX_ROUTE_HOPS, 4);
  const two = { hashSize: 2, hops: ['5a17', '77aa'] };
  assert.deepStrictEqual(MS.routeWays(two), { to: { hashSize: 2, hops: ['5a17', '77aa'] }, back: { hashSize: 2, hops: ['77aa', '5a17'] } });
  const w = MS.routeWays(two);
  w.to.hops.push('ffff');
  w.back.hops.reverse();
  assert.deepStrictEqual(two, { hashSize: 2, hops: ['5a17', '77aa'] }, 'the route picked is not changed');
  const four = { hashSize: 2, hops: ['0001', '0002', '0003', '0004'] };
  assert.deepStrictEqual(MS.routeWays(four).back.hops, ['0004', '0003', '0002', '0001'], 'four, the most');
});

test('routeWays: any other route is refused (null), and the refusal has words', () => {
  for (const r of [{ hashSize: 2, hops: ['0001', '0002', '0003', '0004', '0005'] }, { hashSize: 2, hops: ['5a17', '5a17'] },
    { hashSize: 2, hops: ['5a17', '77AA'] }, { hashSize: 2, hops: ['5a17', 77] }, { hashSize: 1, hops: ['5a'] }, { hashSize: 3, hops: ['5a1700'] },
    { hashSize: 2, hops: ['5A17'] }, { hashSize: 2, hops: ['zz17'] }, { hashSize: 2, hops: ['5a1'] }, { hashSize: 2, hops: [1234] },
    { hashSize: 2, hops: '5a17' }, { hashSize: 2, hops: { length: 1, 0: '5a17' } }, { hashSize: '2', hops: ['5a17'] }, '5a17', 7, true]) {
    assert.strictEqual(MS.routeWays(r), null, JSON.stringify(r));
  }
  assert.strictEqual(MS.ROUTE_REFUSED, 'That route cannot be used. Pick another, or reload the page.');
});

test('hop_invalid (a route the server no longer offers) has words, on the POST and on the WebSocket', () => {
  const text = 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.';
  assert.strictEqual(MS.refusalText(422, { reason: 'hop_invalid' }), text);
  assert.deepStrictEqual(MS.resultText('refused', 'hop_invalid'), { text, kind: 'error', final: true });
});

// The routes call's routes through a repeater in between.
test('candidates with routes: the direct ones first, then each route through a repeater in between, with its route, hop and key', () => {
  const A = 'aa'.repeat(32), B = 'BB'.repeat(32), C = 'cc'.repeat(32);
  const gw = [
    { id: A, name: 'Alpha', iata: 'AAR', usable: true, left_ms: 30000, cli: true },
    { id: B, name: 'Beta', usable: true, left_ms: 20000 },
    { id: C, name: 'Gone', usable: false, left_ms: 30000, cli: true },
  ];
  const direct = [{ observer_id: A, avgSnr: 5 }];
  const hop = (prefix, name) => ({ prefix, pubkey: prefix + '00'.repeat(30), name, evidence: 'list', snr: 4, evidenceAt: 1 });
  // The routes call's hops are a list; a session takes one
  // hop, so a chain is left out until it takes chains, and so is the
  // old shape (hop alone).
  const routes = [
    { observer: A.toUpperCase(), observerName: 'Alpha', snr: 5, hops: [] },
    { observer: 'bb'.repeat(32), observerName: 'Beta', snr: 9, hops: [hop('5a17', 'Middle')] },
    { observer: A, observerName: 'Alpha', snr: -2, hops: [hop('77aa', '')] },
    { observer: A, snr: 1, hops: [hop('77aa', 'again')] },
    { observer: C, snr: 12, hops: [hop('5a17', 'Middle')] },
    { observer: 'ee'.repeat(32), snr: 12, hops: [hop('5a17', 'Middle')] },
    { observer: A, snr: 3, hops: [{ prefix: '5A17', name: 'Upper' }] }, { observer: A, hops: [{ prefix: '5a1', name: 'Short' }] },
    { observer: A, hops: [{ prefix: 7 }] }, { observer: 7, hops: [hop('5a17', 'x')] }, null,
    { observer: A, snr: 20, hops: [hop('5a17', 'One'), hop('77aa', 'Two')] }, { observer: A, snr: 20, hops: [null] },
    { observer: A, snr: 20, hop: hop('9c3e', 'Old shape') }, { observer: A, snr: 20, hops: hop('9c3e', 'Not a list') },
  ];
  const c = MS.candidates(gw, direct, routes);
  assert.deepStrictEqual(c.map(MS.candidateKey), [A, B + '~5a17', A + '~77aa'],
    'direct first; then by SNR; an unusable or unknown observer, a repeated route, a malformed hop and a chain are left out');
  assert.strictEqual(MS.MAX_ROUTE_HOPS, 4, 'up to four hops (gateway.MaxRouteHops)');
  assert.deepStrictEqual(c[1], { id: B, name: 'Beta', iata: '', snr: 9, leftMs: 20000, cli: false,
    route: { hashSize: 2, hops: ['5a17'] }, hop: { prefix: '5a17', name: 'Middle' } }, 'the observer\'s id, name and airtime from the gateway list');
  assert.deepStrictEqual([c[0].route, c[0].hop], [undefined, undefined], 'a direct one as before');
  assert.strictEqual(MS.observerLabel(c[1]), 'Beta · via Middle (5a17) · SNR 9.0 dB · 20.0 s airtime left');
  assert.strictEqual(MS.observerLabel(c[2]), 'Alpha (AAR) · via 77aa · SNR -2.0 dB · 30.0 s airtime left', 'a hop with no name: its prefix');
  assert.deepStrictEqual(MS.routeWays(c[1].route), { to: { hashSize: 2, hops: ['5a17'] }, back: { hashSize: 2, hops: ['5a17'] } }, 'a route the session takes');
  assert.deepStrictEqual(MS.candidates(gw, direct).map(MS.candidateKey), [A], 'no routes: as before');
  assert.deepStrictEqual(MS.candidates(gw, direct, 'x').map(MS.candidateKey), [A], 'routes that are not a list: none');
  const spent = MS.candidates([{ id: B, name: 'Beta', usable: true, left_ms: 999 }, gw[0]], [], [routes[1], routes[2]]);
  assert.deepStrictEqual(spent.map(MS.candidateKey), [A + '~77aa', B + '~5a17'], 'one with no airtime left goes last, as for the direct ones');
});

test('mesh-session.js has no DOM and no HTML sink', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/mesh-session.js'), 'utf8');
  for (const re of [/\bdocument\b/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\beval\s*\(/, /new\s+Function\b/, /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), 'matches ' + re);
  }
});


test('an answer that came by flood says so; with quietMs its copies are followed until close', async () => {
  assert.deepStrictEqual([MS.QUIET_MS, MS.SETTLE_MAX_MS], [2000, 6000], 'wait for 2 s without a copy, at most 6 s');
  assert.strictEqual(MS.FLOOD_WAIT_TEXT, 'Waiting for the repeaters nearby to stop passing on its answer…');
  const flooded = (pkt) => pkt.payload[2] === 9;
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  r.key.open = (pkt) => Promise.resolve({ response: pkt.payload.subarray(2), via: flooded(pkt) ? { hashSize: 2, hops: [] } : null });
  const answer = (b) => { const raw = packet(ME[0], TARGET[0]); raw[raw.length - 18] = b; return raw; };
  // Without quietMs: flood is marked, nothing is followed.
  let pending = r.tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  r.heard(answer(9), 'f1');
  let out = await pending;
  assert.strictEqual(out.flood, true, 'a flooded answer is marked');
  assert.strictEqual(r.listeners.length, 0, 'and not followed without quietMs');
  pending = r.tr.send(new Uint8Array([2]), anyAnswer, () => {});
  await tick();
  r.heard(answer(1), 'd1');
  out = await pending;
  assert.ok(!('flood' in out), 'a direct answer is not');
  // With quietMs: one listener follows the copies until close.
  const timers = { set: 0, cleared: 0 };
  const deps = Object.assign({}, r.deps, {
    quietMs: 5000,
    setTimer: (fn, ms) => { timers.set++; return setTimeout(fn, ms); },
    clearTimer: (t) => { timers.cleared++; clearTimeout(t); },
  });
  const tr = MS.createTransport(deps, r.key);
  pending = tr.send(new Uint8Array([3]), anyAnswer, () => {});
  await tick();
  r.heard(answer(9), 'f2');
  out = await pending;
  assert.strictEqual(out.flood, true);
  // No settleMaxMs given: SETTLE_MAX_MS holds it, not an at-once end.
  await new Promise((ok) => setTimeout(ok, 30));
  assert.strictEqual(r.listeners.length, 1, 'its copies are followed');
  tr.close();
  assert.deepStrictEqual([r.listeners.length, timers.set, timers.cleared], [0, 2, 2], 'close ends it: no listener, every timer stopped');
  const said = [];
  const after = await tr.send(new Uint8Array([4]), anyAnswer, (t) => said.push(t));
  assert.ok(!said.includes(MS.FLOOD_WAIT_TEXT), 'nothing waited for after close');
  assert.strictEqual(after.error, 'Stopped.', 'and nothing more goes out');
});

test('a DIRECT answer heard with a hop to go holds the next send until a copy with none, read from path_json as the server sends it', async () => {
  assert.strictEqual(MS.HOP_WAIT_TEXT, 'Waiting for the repeater in between to pass on its answer…');
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  const tr = MS.createTransport(Object.assign({}, r.deps, { quietMs: 5000, settleMaxMs: 60000 }), r.key);
  const payload = new Uint8Array(20);
  payload[0] = ME[0]; payload[1] = TARGET[0];
  // The target's own transmission, [the hop] still to go. Every later copy on
  // the WebSocket carries this raw_hex (the transmission's first) and its
  // own path_json.
  const raw = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, path: ['f9f5'], hashSize: 2, payload });
  const copy = (pathJson, hash) => ({ type: 'packet', data: { hash: hash || 'd1', raw_hex: MC.toHex(raw), path_json: pathJson } });
  const pending = tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  r.emit(copy('["F9F5"]'));
  const out = await pending;
  assert.ok(out.answer && !('flood' in out), 'a DIRECT answer, not a flood');
  assert.strictEqual(r.listeners.length, 1, 'heard with a hop to go: its copies are followed');
  const said = [];
  const next = tr.send(new Uint8Array([2]), anyAnswer, (t) => said.push(t));
  await tick();
  assert.deepStrictEqual(said, [MS.HOP_WAIT_TEXT], 'the next send says what it waits for');
  r.emit(copy('["F9F5"]')); // another observer heard the target too
  r.emit(copy('[]', 'someone-else'));
  r.emit(copy('not json'));
  await tick();
  assert.strictEqual(r.posts.length, 1, 'neither a copy with the hop to go, another packet, nor an unreadable path_json (its raw path has the hop) ends it');
  r.emit(copy('[]')); // the hop passed it on
  await tick(); await tick(); await tick();
  assert.strictEqual(r.posts.length, 2, 'the last hop\'s copy ends it');
  tr.close();
  assert.strictEqual((await next).error, 'Stopped.');
  assert.strictEqual(r.listeners.length, 0, 'nothing left listening');
});

test('an answer first heard as the last hop\'s copy holds nothing, though its raw_hex is the target\'s own with the hop', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  const tr = MS.createTransport(Object.assign({}, r.deps, { quietMs: 5000, settleMaxMs: 60000 }), r.key);
  const payload = new Uint8Array(20);
  payload[0] = ME[0]; payload[1] = TARGET[0];
  const raw = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, path: ['f9f5'], hashSize: 2, payload });
  const pending = tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  // The poll delivered the hop's observation first: its own path is empty.
  r.emit({ type: 'packet', data: { hash: 'd2', raw_hex: MC.toHex(raw), path_json: '[]' } });
  assert.ok((await pending).answer, 'answered');
  assert.strictEqual(r.listeners.length, 0, 'the hop already passed it on: nothing followed');
  const said = [];
  const next = tr.send(new Uint8Array([2]), anyAnswer, (t) => said.push(t));
  await tick(); await tick(); await tick();
  assert.strictEqual(r.posts.length, 2, 'the next send goes at once');
  assert.ok(!said.includes(MS.HOP_WAIT_TEXT) && !said.includes(MS.FLOOD_WAIT_TEXT), 'and says nothing of a wait');
  tr.close();
  await next;
});

test('the last hop\'s copy heard while the target\'s own is still being opened ends the wait at once', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  const tr = MS.createTransport(Object.assign({}, r.deps, { quietMs: 5000, settleMaxMs: 60000 }), r.key);
  const payload = new Uint8Array(20);
  payload[0] = ME[0]; payload[1] = TARGET[0];
  const raw = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, path: ['f9f5'], hashSize: 2, payload });
  const copy = (pathJson) => ({ type: 'packet', data: { hash: 'd3', raw_hex: MC.toHex(raw), path_json: pathJson } });
  const pending = tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  // One poll had both: the target's copy, then the hop's, before the first
  // was opened.
  r.emit(copy('["F9F5"]'));
  r.emit(copy('[]'));
  assert.ok((await pending).answer, 'answered');
  assert.strictEqual(r.listeners.length, 0, 'the hop has passed it on already: nothing followed');
  const said = [];
  const next = tr.send(new Uint8Array([2]), anyAnswer, (t) => said.push(t));
  await tick(); await tick(); await tick();
  assert.strictEqual(r.posts.length, 2, 'the next send goes at once');
  assert.ok(!said.includes(MS.HOP_WAIT_TEXT), 'and says nothing of a wait');
  tr.close();
  await next;
});

test('a second copy with the hop still to go, heard while the first is being opened, does not end the wait', async () => {
  const r = rig({ onPost: (rr, id) => setImmediate(() => rr.result(id, 'sent')) });
  const tr = MS.createTransport(Object.assign({}, r.deps, { quietMs: 5000, settleMaxMs: 60000 }), r.key);
  const payload = new Uint8Array(20);
  payload[0] = ME[0]; payload[1] = TARGET[0];
  const raw = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, path: ['f9f5'], hashSize: 2, payload });
  const copy = (pathJson) => ({ type: 'packet', data: { hash: 'd4', raw_hex: MC.toHex(raw), path_json: pathJson } });
  const pending = tr.send(new Uint8Array([1]), anyAnswer, () => {});
  await tick();
  r.emit(copy('["F9F5"]'));
  r.emit(copy('["F9F5"]')); // a second observer heard the target too
  assert.ok((await pending).answer, 'answered');
  assert.strictEqual(r.listeners.length, 1, 'the hop has not passed it on yet: its copies are followed');
  const next = tr.send(new Uint8Array([2]), anyAnswer, () => {});
  await tick(); await tick(); await tick();
  assert.strictEqual(r.posts.length, 1, 'the next send waits');
  tr.close();
  await next;
  assert.strictEqual(r.listeners.length, 0, 'nothing left listening');
});

// The gateway lists only the account's own Scouts (contract §9, Q10): an
// empty list is no Scout of its own, or one that is quiet now (own_scouts).
test('noOwnScout: a listed observer, a quiet own Scout, or none; and the two texts', () => {
  assert.strictEqual(MS.noOwnScout({ observers: [{ id: 'B0' }], own_scouts: 1 }), '');
  assert.strictEqual(MS.noOwnScout({ observers: [{ id: 'B0' }], own_scouts: 0 }), '', 'listed but not counted: still listed');
  assert.strictEqual(MS.noOwnScout({ observers: [], own_scouts: 2 }), 'quiet');
  assert.strictEqual(MS.noOwnScout({ observers: [], own_scouts: '1' }), 'quiet', 'cast at the boundary');
  assert.strictEqual(MS.noOwnScout({ observers: [], own_scouts: 0 }), 'none');
  assert.strictEqual(MS.noOwnScout({ observers: [] }), 'none', 'an older server without own_scouts');
  assert.strictEqual(MS.noOwnScout({ own_scouts: 1 }), 'quiet', 'no list at all');
  assert.strictEqual(MS.noOwnScout(null), 'none');
  assert.strictEqual(MS.NO_OWN_SCOUT, 'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access.');
  assert.strictEqual(MS.OWN_SCOUT_QUIET, 'MeshView sends only through observers on nodes your account owns, and none of yours has reported lately that it offers remote access. Check that it is on and online.');
});

test('ownOnly: a gateway list without the entries offered only as a site admin', () => {
  const own = { id: 'B0' }, other = { id: 'C1', siteAdmin: true }, odd = { id: 'D2', siteAdmin: 'yes' };
  assert.deepStrictEqual(MS.ownOnly([own, other, odd]), [own, odd], 'only siteAdmin true leaves');
  assert.deepStrictEqual(MS.ownOnly([other]), []);
  assert.deepStrictEqual(MS.ownOnly([null, own]), [own], 'a hole is dropped');
  assert.deepStrictEqual(MS.ownOnly(undefined), []);
  assert.deepStrictEqual(MS.ownOnly('B0'), [], 'not a list');
  const list = [own, other];
  MS.ownOnly(list);
  assert.strictEqual(list.length, 2, 'the list itself is left as it was');
  // With only others' Scouts, noOwnScout of what is left says none.
  assert.strictEqual(MS.noOwnScout({ observers: MS.ownOnly([other]), own_scouts: 0 }), 'none');
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
