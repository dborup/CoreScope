/* test-telemetry-admin.js — unit tests for public/telemetry-admin.js (gateway
 * background telemetry): the Telemetry section of Tools → Node
 * owners, where the site's admin hides a repeater's public graphs.
 *
 *   1. how a repeater's collection stands, in words;
 *   2. a finished change and a refused one, in words;
 *   3. the section against a scripted admin session in a tiny DOM: the list,
 *      the checkbox rules (hiding off → only a hidden repeater can change),
 *      one change at a time, the poll that ends it, a refusal with a reason
 *      that keeps the key, and 404 (telemetry off);
 *   4. the new CSS uses variables only.
 *
 * The page itself (tabs, deep link, taps, layouts) is tested in a browser by
 * test-node-telemetry-e2e.js.
 *
 * Usage: node test-telemetry-admin.js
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

// A tiny DOM: enough for createElement, textContent, attributes, children,
// querySelectorAll by data-testid and change events.
class Node_ {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this._text = ''; this.listeners = {}; this.isConnected = true; }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  dispatch(t) { (this.listeners[t] || []).forEach((f) => f({ type: t })); }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  all() { return this.children.reduce((a, c) => a.concat([c], c.all()), []); }
  querySelectorAll(sel) {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(sel);
    return this.all().filter((e) => m && e.attrs['data-testid'] === m[1]);
  }
  byTestId(id) { return this.all().filter((e) => e.attrs['data-testid'] === id); }
}
const document = { createElement: (t) => new Node_(t) };

const ctx = { window: {}, document: document, console: console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/telemetry-admin.js'), 'utf8'), ctx);
const TA = ctx.window.TelemetryAdmin;
const fmt = (ms) => 'DATE(' + ms + ')';

console.log('\n=== telemetry-admin.js ===\n');

console.log('-- texts --');
eq(TA.stateText({ enabled: true, lastOkAt: 1796385600 }, fmt), 'Collected · last reading DATE(1796385600000)', 'collected, with a reading');
eq(TA.stateText({ enabled: true, lastOkAt: null }, fmt), 'Collected · no reading yet', 'collected, none yet');
eq(TA.stateText({ enabled: false, hidden: true }, fmt), 'Not collected now', 'hidden earlier, not collected now');
eq(TA.stateText(null, fmt), 'Not collected now', 'nothing');
eq(TA.doneText(true, { status: 'applied' }), { text: 'Hidden: the public no longer sees its graphs.', kind: 'success' }, 'hidden');
eq(TA.doneText(false, { status: 'applied' }), { text: 'Shown again.', kind: 'success' }, 'shown again');
eq(TA.doneText(true, { status: 'refused', reason: 'hiding_off' }), { text: 'Not applied: hiding graphs is off on this server.', kind: 'error' }, 'the ingestor refused: hiding off');
eq(TA.doneText(true, { status: 'refused', reason: '<b>x</b>' }), { text: 'Not applied: <b>x</b>.', kind: 'error' }, 'an unknown reason is named (as text)');
eq(TA.doneText(true, { status: 'refused' }), { text: 'Not applied: refused.', kind: 'error' }, 'no reason');
eq(TA.doneText(true, { status: 'unknown' }).kind, 'info', 'lost track');
eq(TA.doneText(true, { status: 'gone' }).kind, 'info', 'gone (404 while polling)');
eq(TA.refusalText({ status: 403, reason: 'hiding_off', message: 'x' }), 'Not applied: hiding graphs is off on this server.', 'a 403 with a reason');
eq(TA.refusalText({ status: 503, reason: '', message: 'the gateway is busy' }), 'CoreScope is busy. Try again in a moment.', '503');
eq(TA.refusalText({ status: 400, reason: '', message: 'expected a key' }), 'expected a key', 'the server message otherwise');
eq(TA.refusalText(null), 'That did not work.', 'nothing to go on');

// A scripted admin session: answers is a list of [method, pathPrefix, fn(body) → {data} | {err}].
function fakeSession(answers) {
  const calls = [];
  return {
    calls,
    request(method, p, opts) {
      calls.push([method, p, opts && opts.body]);
      const a = answers.find((x) => x[0] === method && p.startsWith(x[1]));
      if (!a) return Promise.reject(Object.assign(new Error('unmocked ' + p), { status: 500, reason: '' }));
      const r = a[2](opts && opts.body, p);
      return r.err ? Promise.reject(Object.assign(new Error(r.err.message || 'x'), r.err)) : Promise.resolve(r.data);
    },
  };
}
const K = (c) => c.repeat(64);
const NODES = [
  { pubkey: K('a'), name: 'Hill <b>', enabled: true, lastOkAt: 1796385600, hidden: false },
  { pubkey: K('b'), name: 'Valley', enabled: false, lastOkAt: null, hidden: true },
  { pubkey: 'not-a-key', name: 'Bad', enabled: true, lastOkAt: null, hidden: false },
];
const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 6; i++) await tick(); }

function mount(session, extra) {
  const box = new Node_('div');
  const status = [];
  const auth = [];
  let pollerOpts = null;
  const deps = Object.assign({
    session,
    isAlive: () => box.isConnected,
    onAuthError: (e) => auth.push(e.status),
    setStatus: (t, k) => status.push([t, k]),
    nodeLink: (pk, name) => { const a = new Node_('a'); a.textContent = name || pk.slice(0, 12); a.setAttribute('href', '#/nodes/' + pk); return a; },
    fmt,
    createPoller: (o) => { pollerOpts = o; return { start: (id) => { o.started = id; }, cancel: () => { o.cancelled = true; } }; },
    pollSettings: {},
  }, extra || {});
  const h = TA.render(box, deps);
  return { box, h, status, auth, poller: () => pollerOpts };
}
const checks = (box) => box.byTestId('telemetry-admin-hide');

(async () => {
  console.log('-- the list --');
  {
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES } })]]);
    const m = mount(s);
    await settle();
    const rows = m.box.byTestId('telemetry-admin-row');
    eq(rows.map((r) => r.getAttribute('data-pubkey')), [K('a'), K('b')], 'one row per repeater; a malformed key is left out');
    assert(rows[0].textContent.includes('Hill <b>') && rows[0].textContent.includes('Collected · last reading'), 'name and state as text');
    eq(checks(m.box).map((c) => [c.checked, c.disabled]), [[false, false], [true, false]], 'hiding on: both can change; Valley is ticked');
    eq(m.box.byTestId('telemetry-admin-hiding-off').length, 0, 'no "hiding is off" note');
    eq(s.calls[0][0] + ' ' + s.calls[0][1], 'GET /admin/gateway/telemetry', 'one list request');
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: false, nodes: NODES } })]]);
    const m = mount(s);
    await settle();
    eq(checks(m.box).map((c) => [c.checked, c.disabled]), [[false, true], [true, false]], 'hiding off: only the hidden one can change (shown again)');
    eq(m.box.byTestId('telemetry-admin-hiding-off').length, 1, 'says hiding is off');
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: [] } })]]);
    const m = mount(s);
    await settle();
    assert(/collects no repeater/.test(m.box.textContent), 'an empty list says so');
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ err: { status: 404, reason: '', message: 'not found' } })]]);
    const m = mount(s);
    await settle();
    eq(m.box.byTestId('telemetry-admin-off').length, 1, '404: telemetry is off');
    eq(m.auth.length, 0, 'and the key is kept');
  }
  {
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ err: { status: 401, reason: '', message: 'unauthorized' } })]]);
    const m = mount(s);
    await settle();
    eq(m.auth, [401], 'a 401 asks for the key again');
  }

  console.log('-- hiding one --');
  {
    let list = NODES.slice(0, 2);
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ data: { id: 'f'.repeat(32) } })],
      ['GET', '/admin/gateway/telemetry?request=', () => ({ data: { canHide: true, nodes: list, request: { id: 'f'.repeat(32), status: 'applied' } } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: list } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    eq(checks(m.box).map((x) => x.disabled), [true, true], 'every box is off while a change is on its way');
    const second = checks(m.box)[1];
    second.checked = false;
    second.dispatch('change');
    eq(second.checked, true, 'a second change meanwhile is undone');
    await settle();
    eq(s.calls.filter((x) => x[0] === 'POST').map((x) => [x[1], x[2]]), [['/admin/gateway/telemetry/' + K('a') + '/visibility', { hidden: true }]],
      'one POST, to the repeater, {hidden: true}');
    const o = m.poller();
    eq(o.started, 'f'.repeat(32), 'polls the queued request');
    const pending = await o.fetchStatus(o.started);
    eq(pending.status, 'applied', 'fetchStatus reads the request from the list answer');
    assert(o.keepGoing({ status: 'pending' }) && !o.keepGoing({ status: 'applied' }) && !o.keepGoing(null), 'keeps going while pending only');
    o.onUpdate({ status: 'pending' });
    eq(checks(m.box).map((x) => x.disabled), [true, true], 'still off while pending');
    list = [Object.assign({}, NODES[0], { hidden: true }), NODES[1]];
    await o.fetchStatus(o.started);
    o.onUpdate({ status: 'applied' });
    eq(checks(m.box).map((x) => [x.checked, x.disabled]), [[true, false], [true, false]], 'drawn from the answer that ended it');
    eq(m.status[m.status.length - 1], ['Hidden: the public no longer sees its graphs.', 'success'], 'says it is hidden');
    eq(s.calls.filter((x) => x[1] === '/admin/gateway/telemetry').length, 1, 'no extra list request');
  }
  {
    // The poller gives up while it is still queued: the boxes come back.
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ data: { id: 'e'.repeat(32) } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES.slice(0, 2) } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    await settle();
    m.poller().onGiveUp();
    await settle();
    eq(m.status[m.status.length - 1], ['The change is still queued. Refresh in a moment.', 'info'], 'giving up says it is still queued');
    eq(checks(m.box).map((x) => [x.checked, x.disabled]), [[false, false], [true, false]], 'the list as the server has it, the boxes on again');
    const again = checks(m.box)[1];
    again.checked = false;
    again.dispatch('change');
    eq(s.calls.filter((x) => x[0] === 'POST').length, 2, 'and the next change goes out');
  }
  {
    // An answer with no request id to wait for: the list is read again.
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ data: { id: 7 } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES.slice(0, 2) } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    await settle();
    eq(m.poller(), null, 'an answer without an id string starts no polling');
    eq(s.calls.filter((x) => x[0] === 'GET').length, 2, 'the list is read again');
    eq(checks(m.box).map((x) => [x.checked, x.disabled]), [[false, false], [true, false]], 'as the server has it, and the boxes are on again');
  }

  console.log('-- refusals --');
  {
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ err: { status: 403, reason: 'hiding_off', message: 'hiding graphs is off' } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES.slice(0, 2) } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    await settle();
    eq(m.auth.length, 0, 'a 403 with a reason keeps the key');
    eq([c.checked, c.disabled], [false, false], 'the box is back as it was');
    assert(m.box.textContent.includes('Not applied: hiding graphs is off on this server.'), 'and says why on its row');
  }
  {
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ err: { status: 403, reason: '', message: 'forbidden' } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES.slice(0, 2) } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    await settle();
    eq(m.auth, [403], 'a 403 with no reason: the key was not accepted');
  }
  {
    // The page moved on before the answer came: nothing is drawn.
    const s = fakeSession([['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES } })]]);
    const m = mount(s);
    m.box.isConnected = false;
    await settle();
    eq(m.box.byTestId('telemetry-admin-row').length, 0, 'a late answer draws nothing');
  }
  {
    // Left while a change was on its way: its answer starts nothing.
    const s = fakeSession([
      ['POST', '/admin/gateway/telemetry/', () => ({ data: { id: 'd'.repeat(32) } })],
      ['GET', '/admin/gateway/telemetry', () => ({ data: { canHide: true, nodes: NODES.slice(0, 2) } })],
    ]);
    const m = mount(s);
    await settle();
    const c = checks(m.box)[0];
    c.checked = true;
    c.dispatch('change');
    m.box.isConnected = false;
    await settle();
    eq([m.poller(), s.calls.filter((x) => x[0] === 'GET').length], [null, 1], 'no polling and no list request after leaving');
  }

  console.log('-- CSS --');
  const css = fs.readFileSync(path.join(__dirname, 'public/account.css'), 'utf8');
  const block = css.slice(css.indexOf('/* Gateway — the Telemetry section'), css.indexOf('/* #1018 M2b'));
  assert(block.includes('.telemetry-admin-hide') && !/#[0-9a-fA-F]{3,8}\b/.test(block), 'the checkbox styles use theme variables only');
  assert(/min-height: 44px/.test(block), 'a 44 px target');

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
