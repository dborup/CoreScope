/* test-gateway-update-admin.js — unit tests for public/gateway-update-admin.js
 * (updates through MeshView): the Scout updates section of Tools → Node
 * owners, where the operator asks a Scout to update.
 *
 *   1. what came of an update, in words, for every outcome and status, with
 *      "not heard since the update" when the Scout's last status is older
 *      than the start;
 *   2. which log rows are still open (the refresh runs only for them);
 *   3. why a Scout cannot be asked, why the door is shut, a request's
 *      state and a refusal, in words;
 *   4. the section against a scripted admin session in a tiny DOM: the two
 *      tables, the buttons off with their reasons, the two-step ask, the
 *      request's result read back, the refresh only while something is
 *      open, only while visible, at most MAX_POLLS times, stopped when the
 *      section goes, rows kept (not rebuilt) across refreshes, server
 *      strings as text, and an auth error;
 *   5. the deep link (?view=updates&request=) and the CSS uses variables.
 *
 * The page itself (tabs, taps, 375 px, dark) is tested in a browser by
 * test-gateway-update-admin-e2e.js.
 *
 * Usage: node test-gateway-update-admin.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}

// A tiny DOM: createElement, textContent, attributes, children with
// insertBefore/removeChild, hidden, click and visibilitychange listeners.
class Node_ {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this._text = ''; this.listeners = {}; this.isConnected = true; this.hidden = false; }
  appendChild(c) { return this.insertBefore(c, null); }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    c.parentNode = this;
    return c;
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { (this.listeners.click || []).forEach((f) => f({ type: 'click' })); }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  all() { return this.children.reduce((a, c) => a.concat([c], c.all()), []); }
  byTestId(id) { return this.all().filter((e) => e.attrs['data-testid'] === id); }
}
const document = { createElement: (t) => new Node_(t) };

const ctx = { window: {}, document: document, console: console, Date: Date };
vm.createContext(ctx);
// The words and the refresh are gateway-update-text.js's (shared with the
// node page's block); the page loads it first.
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/mesh-session.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/gateway-update-text.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/gateway-update-admin.js'), 'utf8'), ctx);
const GU = ctx.window.GatewayUpdateAdmin;
const fmt = (ms) => 'DATE(' + ms + ')';
const hm = (sec) => { const d = new Date(sec * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

console.log('\n=== gateway-update-admin.js ===\n');

const NOW = 1800000000;
const DATA = { now: NOW, perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30 };

console.log('-- what came of an update --');
const o = (r) => GU.outcomeText(r, DATA, fmt);
eq(GU.hhmm(NOW), hm(NOW), 'hhmm is the local HH:MM');
eq(o({ status: 'started', startedAt: NOW - 600, outcome: 'unconfirmed', outcomeAt: NOW - 60 }),
  { text: 'Updated, not confirmed (until ' + hm(NOW - 60 + 720) + ')', detail: '', kind: 'info' }, 'unconfirmed: until the confirm window ends');
eq(o({ status: 'started', outcome: 'updated' }), { text: 'Updated', detail: '', kind: 'success' }, 'updated');
eq(o({ status: 'started', outcome: 'rolled_back' }), { text: 'Back on the old build', detail: '', kind: 'warn' }, 'rolled back');
eq(o({ status: 'started', outcome: 'not_updated' }), { text: 'The update did not succeed; the Scout runs the old build', detail: '', kind: 'warn' }, 'not updated');
eq(o({ status: 'failed', reason: 'update_failed', outcome: 'failed' }), { text: 'The update failed and the Scout kept running the old build', detail: '', kind: 'error' }, 'failed: the reason in words');
eq(o({ status: 'dropped', reason: 'disabled', outcome: 'dropped' }), { text: 'Updates through MeshView are off on the Scout', detail: '', kind: 'error' }, 'dropped: the reason in words');
eq(o({ status: 'dropped', reason: 'flux_capacitor', outcome: 'dropped' }).text, 'Flux_capacitor', 'an unknown reason as given');
eq(o({ status: 'failed', outcome: 'failed' }).text, 'Failed', 'no reason at all');
eq(o({ status: 'started', startedAt: NOW - 2000, outcome: 'no_new_version', outcomeAt: NOW - 200, heardAt: NOW - 10 }),
  { text: 'No new version seen', detail: 'Last heard DATE(' + (NOW - 10) * 1000 + ')', kind: 'warn' }, 'no new version, heard since');
eq(o({ status: 'started', startedAt: NOW - 2000, outcome: 'no_new_version', outcomeAt: NOW - 200, heardAt: NOW - 2500 }).detail,
  'Last heard DATE(' + (NOW - 2500) * 1000 + ') · not heard since the update', 'no new version, not heard since the update');
eq(o({ status: 'started', startedAt: NOW - 2000, outcome: 'no_new_version', heardAt: null }).detail,
  'Last heard never · not heard since the update', 'no new version, never heard');
eq(o({ status: 'refused', reason: 'update_limit' }), { text: 'Refused: the Scout already started an update in the last 6 h', detail: '', kind: 'error' }, 'refused by the ingestor');
eq(o({ status: 'refused', reason: '<img src=x>' }).text, 'Refused: <img src=x>', 'an unknown refusal as given (as text)');
eq(o({ status: 'publish_failed', reason: 'broker' }).text, 'Could not be sent: broker', 'not published');
eq(o({ status: 'published', publishedAt: NOW - 30 }), { text: 'Sent, waiting for the Scout’s answer', detail: '', kind: 'info' }, 'waiting for the answer');
eq(o({ status: 'published', publishedAt: NOW - 600 }).text, 'No answer from the Scout', 'no answer in time');
eq(o({ status: 'started', startedAt: NOW - 100 }), { text: 'Updating since ' + hm(NOW - 100), detail: 'Waiting for its status with the new build', kind: 'info' }, 'under way');
eq(o({ status: 'started', startedAt: null }).text, 'The Scout started an update no request asked for', 'nobody’s started');
eq(o({ status: 'dropped', reason: 'up_to_date' }).text, 'Not started: the Scout is up to date', 'dropped before it started');
eq(o({ status: 'dropped', reason: 'needs_cable' }).text, 'Not started: the new build needs a cable (another partition layout)', 'needs a cable');
assert(GU.notHeardSince({ startedAt: 10, heardAt: 9 }) && !GU.notHeardSince({ startedAt: 10, heardAt: 10 }) && !GU.notHeardSince({ startedAt: null }),
  'not heard since: a last status before the start; the same second counts as heard');

console.log('-- open rows --');
const open = (r) => GU.isOpen(r, DATA);
assert(open({ status: 'published', publishedAt: NOW - 30, resultAt: null }), 'published, no answer yet');
assert(!open({ status: 'published', publishedAt: NOW - 200, resultAt: null }), 'published, past the answer window');
assert(open({ status: 'started', startedAt: NOW - 600 }), 'started, no outcome');
assert(open({ status: 'started', startedAt: NOW - 1800 - 60 }), 'started, past the deadline but before the ingestor settles it');
assert(!open({ status: 'started', startedAt: NOW - 1800 - 300 }), 'started, long past the deadline');
assert(open({ status: 'started', startedAt: NOW - 1000, outcome: 'unconfirmed', outcomeAt: NOW - 100 }), 'unconfirmed');
assert(!open({ status: 'started', startedAt: NOW - 3000, outcome: 'unconfirmed', outcomeAt: NOW - 2000 }), 'unconfirmed long past its window');
for (const out of ['updated', 'rolled_back', 'not_updated', 'no_new_version', 'failed', 'dropped']) {
  assert(!open({ status: 'started', startedAt: NOW - 60, outcome: out, outcomeAt: NOW - 30 }), out + ' is final');
}
assert(!open({ status: 'started', startedAt: null }), 'nobody’s started holds nothing');
assert(!open({ status: 'refused' }) && !open(null), 'refused, nothing');

console.log('-- words --');
eq(GU.blockText({ askable: true }, DATA), '', 'askable');
eq(GU.blockText({ askable: false, blocked: 'observer_no_update' }, DATA), 'The Scout’s status does not offer updates', 'no update');
eq(GU.blockText({ askable: false, blocked: 'update_in_progress' }, DATA), 'An update of this Scout is under way', 'held');
eq(GU.blockText({ askable: false, blocked: 'update_limit', nextAt: NOW + 3600 }, DATA), 'Can be asked again at ' + hm(NOW + 3600), 'the limit, with when');
eq(GU.blockText({ askable: false, blocked: 'observer_unavailable' }, DATA), 'The Scout has no fresh status through a gateway source', 'unavailable');
eq(GU.offText({ enabled: true }), '', 'open');
assert(/gateway\.updates\.enabled/.test(GU.offText({ enabled: false, reason: 'updates_disabled' })), 'updates off names the setting');
assert(/Restart the ingestor/.test(GU.offText({ enabled: false, reason: 'not_ready' })), 'not ready says what to do');
eq(GU.offText({ enabled: false, reason: 'gateway_disabled' }), 'The gateway is off on this server.', 'the gateway off');
eq(GU.requestText({ status: 'pending' }).done, false, 'pending is not done');
eq(GU.requestText({ status: 'published' }), { text: 'Sent to the Scout. Its answer shows in the log below.', kind: 'success', done: true }, 'published');
eq(GU.requestText({ status: 'refused', reason: 'update_in_progress' }, DATA).text, 'Not sent: an update of this Scout is under way.', 'refused by the ingestor');
eq(GU.requestText({ status: 'publish_failed', reason: 'broker_down' }, DATA).text, 'Could not be sent: broker_down.', 'not published');
eq(GU.requestText({ status: 'unknown' }).kind, 'info', 'lost track');
eq(GU.refusalText({ status: 429, reason: 'update_limit' }, DATA), 'Not requested: the Scout already started an update in the last 6 h.', '429');
eq(GU.refusalText({ status: 503, reason: 'not_ready' }, DATA), 'Not requested: the database does not have the update tables yet; restart the ingestor.', 'not ready');
eq(GU.refusalText({ status: 503, reason: '', message: 'busy' }, DATA), 'CoreScope is busy. Try again in a moment.', 'a full queue');
eq(GU.refusalText({ status: 400, reason: '', message: 'bad key' }, DATA), 'bad key', 'the server message otherwise');

// --- the section -------------------------------------------------------------

const K = (c) => c.repeat(64);
const A = K('A'), B = K('B'), C = K('C');
function listData(over) {
  return Object.assign({
    ready: true, enabled: true, now: NOW, perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30,
    scouts: [
      { id: A, name: 'Hill <b>', source: 'devauth', state: 'on', update: true, model: 'Heltec V3', firmwareVersion: 'b120', at: NOW - 30, heardAt: NOW - 5, askable: true },
      { id: B, name: 'Valley', source: 'devauth', state: 'off', update: false, model: '', firmwareVersion: '', at: NOW - 60, heardAt: null, askable: false, blocked: 'observer_no_update' },
      { id: 'nope', name: 'Bad' },
    ],
    log: [
      { id: 'f'.repeat(32), createdAt: NOW - 7000, askedBy: 'operator', observer: C, name: 'Gone', source: 'devauth', status: 'started',
        startedAt: NOW - 6990, outcome: 'rolled_back', outcomeAt: NOW - 3600, firmwareBefore: 'b119', firmwareAfter: 'b120', heardAt: NOW - 100 },
    ],
  }, over || {});
}
function fakeSession(answers) {
  const calls = [];
  return {
    calls,
    request(method, p, opts) {
      calls.push([method, p, opts && opts.admin]);
      const a = answers.find((x) => x[0] === method && p.startsWith(x[1]));
      if (!a) return Promise.reject(Object.assign(new Error('unmocked ' + p), { status: 500, reason: '' }));
      const r = a[2](p);
      return r.err ? Promise.reject(Object.assign(new Error(r.err.message || 'x'), r.err)) : Promise.resolve(r.data);
    },
  };
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 8; i++) await tick(); }

function fakeTimers() {
  const t = { list: [], next: 1 };
  t.set = (f, ms) => { const id = t.next++; t.list.push({ id, f, ms }); return id; };
  t.clear = (id) => { t.list = t.list.filter((x) => x.id !== id); };
  t.fire = () => { const x = t.list.shift(); if (x) x.f(); return x; };
  return t;
}
function fakeDoc() {
  const d = { visibilityState: 'visible', ls: [] };
  d.addEventListener = (t, f) => d.ls.push(f);
  d.removeEventListener = (t, f) => { d.ls = d.ls.filter((x) => x !== f); };
  d.show = () => { d.visibilityState = 'visible'; d.ls.slice().forEach((f) => f()); };
  return d;
}
function mount(session, extra) {
  const box = new Node_('div');
  const status = [], auth = [], hashes = [];
  const timers = fakeTimers();
  const doc = fakeDoc();
  const deps = Object.assign({
    session, isAlive: () => box.isConnected, onAuthError: (e) => auth.push(e.status), setStatus: (t, k) => status.push([t, k]),
    fmt, requestID: '', onRequest: (id) => hashes.push(id), doc, setTimeout: timers.set, clearTimeout: timers.clear,
  }, extra || {});
  const h = GU.render(box, deps);
  return { box, h, status, auth, hashes, timers, doc };
}
const gets = (s) => s.calls.filter((c) => c[0] === 'GET').length;

(async () => {
  console.log('-- the section --');
  {
    const s = fakeSession([['GET', '/admin/gateway/update', () => ({ data: listData() })]]);
    const m = mount(s);
    await settle();
    const rows = m.box.byTestId('gw-update-scout');
    eq(rows.map((r) => r.getAttribute('data-id')), [A, B], 'one row per Scout with a key; a bad id is left out');
    assert(m.box.textContent.includes('Hill <b>'), 'a name is text');
    const link = rows[0].all().find((e) => e.tagName === 'A');
    eq(link && link.getAttribute('href'), '#/observers/' + A, 'the Scout links to its observer page');
    const [btnA, btnB] = m.box.byTestId('gw-update-button');
    assert(!btnA.disabled && btnB.disabled, 'Update on for the askable Scout, off for the other');
    const whys = m.box.byTestId('gw-update-why');
    eq([whys[0].hidden, whys[1].textContent], [true, 'The Scout’s status does not offer updates'], 'the reason beside the button that is off');
    assert(rows[1].textContent.includes('Off (updates only)'), 'a state off reads as such');
    const log = m.box.byTestId('gw-update-log-row');
    eq(log.length, 1, 'the log row');
    eq(m.box.byTestId('gw-update-outcome')[0].textContent, 'Back on the old build', 'its outcome in words');
    assert(log[0].textContent.includes('b119 → b120') && log[0].textContent.includes('Operator (API key)'), 'the builds and who asked');
    eq(m.timers.list.length, 0, 'nothing open: no refresh is scheduled');
    eq(s.calls[0], ['GET', '/admin/gateway/update', true], 'one GET, with the admin key');
    m.box.isConnected = false;
  }

  console.log('-- asking --');
  {
    let st = 'pending';
    let data = listData({ log: [] });
    const s = fakeSession([
      ['GET', '/admin/gateway/update?request=', () => ({ data: Object.assign({}, data, { request: { id: 'a'.repeat(32), status: st } }) })],
      ['GET', '/admin/gateway/update', () => ({ data })],
      ['POST', '/admin/gateway/update/', () => ({ data: { id: 'a'.repeat(32) } })],
    ]);
    const m = mount(s);
    await settle();
    const btn = m.box.byTestId('gw-update-button')[0];
    btn.click();
    eq([btn.textContent, btn.getAttribute('data-confirm'), s.calls.filter((c) => c[0] === 'POST').length], ['Confirm update', 'yes', 0], 'the first press arms it, nothing is sent');
    btn.click();
    await settle();
    eq(s.calls.filter((c) => c[0] === 'POST').map((c) => c[1]), ['/admin/gateway/update/' + A], 'the second press posts once, for the Scout');
    eq(m.hashes, ['a'.repeat(32)], 'the request goes into the hash');
    const res = m.box.byTestId('gw-update-result')[0];
    assert(!res.hidden && /Queued/.test(res.textContent), 'the result line says queued');
    assert(m.box.byTestId('gw-update-button').every((b) => b.disabled), 'every button is off while the request is on its way');
    eq(m.box.byTestId('gw-update-why')[1].textContent, 'Wait for the request on its way', 'and says why');
    eq(m.timers.list.map((t) => t.ms), [GU.FIRST_MS], 'the first read back comes soon');
    const scoutRowBefore = m.box.byTestId('gw-update-scout')[0];
    m.timers.fire();
    await settle();
    eq(s.calls[s.calls.length - 1][1], '/admin/gateway/update?request=' + 'a'.repeat(32), 'the read back asks for the request');
    eq(m.timers.list.map((t) => t.ms), [GU.REFRESH_MS], 'still pending: again in 5 s');
    st = 'published';
    data = listData({ scouts: [Object.assign({}, listData().scouts[0], { askable: false, blocked: 'update_in_progress' })],
      log: [{ id: 'a'.repeat(32), createdAt: NOW, askedBy: 'operator', observer: A, name: 'Hill', status: 'published', publishedAt: NOW, resultAt: null }] });
    m.timers.fire();
    await settle();
    eq(res.textContent, 'Sent to the Scout. Its answer shows in the log below.', 'published: the result says so');
    assert(m.box.byTestId('gw-update-scout')[0] === scoutRowBefore, 'the Scout’s row is kept, not rebuilt');
    eq(m.box.byTestId('gw-update-scout').length, 1, 'a Scout gone from the list loses its row');
    eq(m.box.byTestId('gw-update-why')[0].textContent, 'An update of this Scout is under way', 'the button is off: under way');
    const mine = m.box.byTestId('gw-update-log-row')[0];
    eq([mine.getAttribute('data-mine'), mine.getAttribute('data-open')], ['yes', 'yes'], 'the request’s log row is marked mine and open');
    eq(m.timers.list.map((t) => t.ms), [GU.REFRESH_MS], 'an open row keeps the refresh going');
    const before = gets(s);
    m.timers.fire();
    await settle();
    eq(s.calls[s.calls.length - 1][1], '/admin/gateway/update', 'a finished request is not asked for again');
    eq(gets(s), before + 1, 'one GET per refresh, whatever the rows');
    // Hidden: no GET until visible again.
    m.doc.visibilityState = 'hidden';
    m.timers.fire();
    await settle();
    eq([gets(s), m.timers.list.length, m.doc.ls.length], [before + 1, 0, 1], 'hidden: no GET, no timer, waits for visible');
    m.doc.show();
    await settle();
    eq([gets(s), m.doc.ls.length], [before + 2, 0], 'visible again: one GET at once');
    // The row settles: the refresh stops.
    data = listData({ log: [{ id: 'a'.repeat(32), createdAt: NOW, askedBy: 'operator', observer: A, name: 'Hill', status: 'started',
      startedAt: NOW, outcome: 'updated', outcomeAt: NOW + 900, firmwareBefore: 'b120', firmwareAfter: 'b121' }] });
    m.timers.fire();
    await settle();
    eq(m.box.byTestId('gw-update-outcome')[0].textContent, 'Updated', 'the outcome arrives');
    eq(m.timers.list.length, 0, 'nothing open: the refresh stops');
    m.box.isConnected = false;
  }

  console.log('-- a POST whose answer never came back --');
  {
    // A network failure (no status): claim nothing, keep the buttons off,
    // look in the log a few times, and follow the request once it shows.
    let data = listData();
    let posted = false;
    const s = fakeSession([
      ['GET', '/admin/gateway/update?request=', () => ({ data: Object.assign({}, data, { request: { id: 'e'.repeat(32), status: 'published' } }) })],
      ['GET', '/admin/gateway/update', () => ({ data })],
      ['POST', '/admin/gateway/update/', () => { posted = true; return { err: { message: 'Failed to fetch' } }; }],
    ]);
    const m = mount(s);
    await settle();
    const btn = m.box.byTestId('gw-update-button')[0];
    btn.click(); btn.click();
    await settle();
    const res = m.box.byTestId('gw-update-result')[0];
    eq([posted, res.textContent, res.getAttribute('data-kind')],
      [true, 'The answer did not come back. The request may still have gone through; the log below shows it in a moment.', 'info'],
      'a lost answer: no error, no claim that nothing was sent');
    assert(m.box.byTestId('gw-update-button').every((b) => b.disabled), 'every button is off while it looks');
    eq(m.timers.list.map((t) => t.ms), [GU.FIRST_MS], 'the first look comes soon');
    data = listData({ log: [{ id: 'e'.repeat(32), createdAt: NOW, askedBy: 'operator', observer: A, name: 'Hill', status: 'published', publishedAt: NOW, resultAt: null }]
      .concat(listData().log) });
    m.timers.fire();
    await settle();
    eq([m.hashes, m.timers.list.map((t) => t.ms)], [['e'.repeat(32)], [0]], 'the new row for that Scout is the request: into the hash, read back at once');
    m.timers.fire();
    await settle();
    eq([s.calls[s.calls.length - 1][1], res.textContent], ['/admin/gateway/update?request=' + 'e'.repeat(32), 'Sent to the Scout. Its answer shows in the log below.'],
      'read by its id: the result line moves on');
    m.box.isConnected = false;
  }
  {
    // None shows in three looks: say so, and the buttons come back.
    const s = fakeSession([
      ['GET', '/admin/gateway/update', () => ({ data: listData() })],
      ['POST', '/admin/gateway/update/', () => ({ err: { message: 'Failed to fetch' } })],
    ]);
    const m = mount(s);
    await settle();
    const btn = m.box.byTestId('gw-update-button')[0];
    btn.click(); btn.click();
    await settle();
    for (let i = 0; i < 3; i++) { m.timers.fire(); await settle(); }
    eq([gets(s), m.timers.list.length, m.box.byTestId('gw-update-result')[0].textContent, btn.disabled, m.hashes],
      [4, 0, 'No new request for this Scout shows in the log. You can ask again.', false, []],
      'none in three looks: said, the button back on, no more reads');
    m.box.isConnected = false;
  }
  for (const [label, err, lost] of [
    // A 5xx that CoreScope did not mark queued: false may have come for a
    // queued request (a proxy's 502 or 504): looked for as a lost answer.
    ['a proxy\'s 502', { status: 502, message: 'Request failed (502)', body: null }, true],
    ['a 504 with a JSON error of its own', { status: 504, message: 'Gateway Timeout', body: { error: 'Gateway Timeout' } }, true],
    // CoreScope's own 503 and a 4xx refusal are refusals.
    ['CoreScope\'s own 503, queued: false', { status: 503, message: 'busy', body: { error: 'busy', queued: false } }, false],
    ['a 409 refusal', { status: 409, message: 'x', reason: 'update_in_progress', body: { error: 'x', reason: 'update_in_progress' } }, false],
  ]) {
    const s = fakeSession([
      ['GET', '/admin/gateway/update', () => ({ data: listData() })],
      ['POST', '/admin/gateway/update/', () => ({ err })],
    ]);
    const m = mount(s);
    await settle();
    const btn = m.box.byTestId('gw-update-button')[0];
    btn.click(); btn.click();
    await settle();
    const res = m.box.byTestId('gw-update-result')[0];
    eq([res.getAttribute('data-kind'), res.textContent.indexOf('did not come back') >= 0, btn.disabled],
      lost ? ['info', true, true] : ['error', false, false], label + (lost ? ': looked for, the buttons off' : ': an error, the buttons back'));
    m.box.isConnected = false;
  }

  console.log('-- the refresh is bounded and stops with the section --');
  {
    const openRow = { id: 'b'.repeat(32), createdAt: NOW, askedBy: 'operator', observer: A, status: 'started', startedAt: NOW - 10 };
    const s = fakeSession([['GET', '/admin/gateway/update', () => ({ data: listData({ log: [openRow] }) })]]);
    const m = mount(s);
    await settle();
    for (let i = 0; i < GU.MAX_POLLS + 5 && m.timers.list.length; i++) { m.timers.fire(); await tick(); await tick(); }
    eq(gets(s), GU.MAX_POLLS + 1, 'at most MAX_POLLS refreshes after the first read');
    assert(m.status.some((x) => /Stopped refreshing/.test(x[0])), 'then it says it stopped');
    m.h.load();
    await settle();
    eq([gets(s), m.timers.list.length], [GU.MAX_POLLS + 2, 1], 'Refresh reads again and starts over');
    m.box.isConnected = false;
    m.timers.fire();
    await settle();
    eq([gets(s), m.timers.list.length], [GU.MAX_POLLS + 2, 0], 'the section gone: no GET, nothing scheduled');
    const s2 = fakeSession([['GET', '/admin/gateway/update', () => ({ data: listData({ log: [openRow] }) })]]);
    const m2 = mount(s2);
    await settle();
    m2.h.cancel();
    eq(m2.timers.list.length, 0, 'cancel clears the timer');
  }

  console.log('-- refusals, a request from the hash, the door shut, auth --');
  {
    const s = fakeSession([
      ['GET', '/admin/gateway/update', () => ({ data: listData({ log: [] }) })],
      ['POST', '/admin/gateway/update/', () => ({ err: { status: 429, reason: 'update_limit', message: 'x' } })],
    ]);
    const m = mount(s);
    await settle();
    const btn = m.box.byTestId('gw-update-button')[0];
    btn.click(); btn.click();
    await settle();
    eq(m.box.byTestId('gw-update-result')[0].textContent, 'Not requested: the Scout already started an update in the last 6 h.', 'a refusal in words');
    eq([m.auth.length, m.hashes.length], [0, 0], 'a refusal with a reason keeps the key; no request in the hash');
    assert(!m.box.byTestId('gw-update-button')[0].disabled, 'the button is back on');
    m.box.isConnected = false;
  }
  {
    const id = 'c'.repeat(32);
    const s = fakeSession([['GET', '/admin/gateway/update?request=' + id, () => ({ data: listData({ log: [], request: { id, status: 'refused', reason: 'update_in_progress' } }) })]]);
    const m = mount(s, { requestID: id });
    await settle();
    eq(s.calls[0][1], '/admin/gateway/update?request=' + id, 'a request from the hash is read back first');
    eq(m.box.byTestId('gw-update-result')[0].textContent, 'Not sent: an update of this Scout is under way.', 'and its result shown');
    m.box.isConnected = false;
    const s2 = fakeSession([['GET', '/admin/gateway/update', () => ({ data: listData({ log: [] }) })]]);
    const m2 = mount(s2, { requestID: '../x' });
    await settle();
    eq(s2.calls[0][1], '/admin/gateway/update', 'a request id that is no id is ignored');
    m2.box.isConnected = false;
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/update', () => ({ data: listData({ enabled: false, reason: 'updates_disabled' }) })]]);
    const m = mount(s);
    await settle();
    const off = m.box.byTestId('gw-update-off')[0];
    assert(!off.hidden && /gateway\.updates\.enabled/.test(off.textContent), 'updates off: said, with the setting');
    assert(m.box.byTestId('gw-update-button').every((b) => b.disabled), 'every button off');
    assert(m.box.byTestId('gw-update-why').every((w) => w.hidden), 'no per-row reason: the note says it');
    eq(m.box.byTestId('gw-update-log-row').length, 1, 'the log still reads');
    m.box.isConnected = false;
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/update', () => ({ data: { ready: false, enabled: false, reason: 'not_ready', now: NOW, scouts: [], log: [] } })]]);
    const m = mount(s);
    await settle();
    assert(/Restart the ingestor/.test(m.box.byTestId('gw-update-off')[0].textContent), 'not ready: said');
    assert(m.box.byTestId('gw-update-no-scouts')[0].hidden && m.box.byTestId('gw-update-no-log')[0].hidden, 'no "nothing yet" lines while not ready');
    m.box.isConnected = false;
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/update', () => ({ err: { status: 401, reason: '', message: 'no' } })]]);
    const m = mount(s);
    await settle();
    eq([m.auth, m.timers.list.length], [[401], 0], 'a key not accepted goes to the page, and nothing is scheduled');
  }

  console.log('-- the page --');
  {
    const src = fs.readFileSync(path.join(__dirname, 'public/account-owners-admin.js'), 'utf8');
    const c2 = { console, Date, JSON, Math, encodeURIComponent, decodeURIComponent, location: { hash: '' } };
    c2.window = c2;
    vm.createContext(c2);
    vm.runInContext(src, c2);
    const AO = c2.AccountOwnersAdmin;
    eq(AO.parseView('#/tools/node-owners?view=updates'), 'updates', '?view=updates is the section');
    eq(AO.parseView('#/tools/node-owners?view=updates&request=' + 'a'.repeat(32)), 'updates', 'with a request');
    eq(AO.parseView('#/tools/node-owners?view=updatesX'), 'links', 'a near miss is the list');
    eq(AO.parseRequest('#/tools/node-owners?view=updates&request=' + 'a'.repeat(32)), 'a'.repeat(32), 'the request id from the hash');
    eq(AO.parseRequest('#/tools/node-owners?view=updates&request=zz'), '', 'an id that is no id: none');
    const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    const t = html.indexOf('gateway-update-text.js?v=__BUST__');
    const i = html.indexOf('gateway-update-admin.js?v=__BUST__'), j = html.indexOf('account-owners-admin.js?v=__BUST__');
    assert(t > 0 && t < i && i < j, 'index.html loads the words, then the module, then the page, with the cache buster placeholder');
    const css = fs.readFileSync(path.join(__dirname, 'public/account.css'), 'utf8');
    const a = css.indexOf('/* Gateway — the Scout updates section'), b = css.indexOf('/* end Scout updates */');
    const block = a >= 0 && b > a ? css.slice(a, b) : '';
    assert(block.length > 0, 'the section’s CSS block is there');
    assert(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(block), 'it uses CSS variables only');
    assert(/min-height:\s*44px/.test(block), 'the Update button is at least 44 px');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
})();
