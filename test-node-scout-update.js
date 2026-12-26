/* test-node-scout-update.js — unit tests for public/node-scout-update.js
 * (updates through MeshView): a site admin's Update the Scout block on a
 * node's full page, and public/gateway-update-text.js, the words and the
 * bounded refresh it shares with the operator's section.
 *
 *   1. one set of words: the operator's page names the shared functions;
 *      the node page's result line says the answer shows below;
 *   2. the refresher on its own: only while wanted, only while visible,
 *      never two reads at once, at most MAX_POLLS, soon() after a request,
 *      stopped by cancel() and by the section going;
 *   3. the block against scripted reads in a tiny DOM: no request at all
 *      for anyone but a site admin, no block for a node that is no Scout,
 *      with updates off or when the server says no; the Scout's facts, the
 *      two-step ask posting once, the request read back and in the link,
 *      the account's own last request with its outcome in the operator's
 *      words, the button off with its reason, refusals, the refresh only
 *      while something can change, kept across a re-render of the same
 *      node and stopped by another node or leaving the page;
 *   4. the node page mounts it for every role with its deep links,
 *      index.html loads it, and its CSS uses variables and 44 px targets.
 *
 * The page itself (taps, 375 px, dark) is tested in a browser by
 * test-node-scout-update-e2e.js.
 *
 * Usage: node test-node-scout-update.js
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

// A tiny DOM: createElement, textContent, attributes, children, hidden,
// classList, click listeners and scrollIntoView.
class Node_ {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this._text = ''; this.listeners = {};
    this.isConnected = true; this.hidden = false; this.classes = new Set(); this.scrolled = 0;
    const self = this;
    this.classList = { add: (c) => self.classes.add(c), remove: (c) => self.classes.delete(c), contains: (c) => self.classes.has(c) };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    this.children.push(c);
    c.parentNode = this;
    return c;
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { (this.listeners.click || []).forEach((f) => f({ type: 'click' })); }
  scrollIntoView() { this.scrolled++; }
  set textContent(v) { this.children = []; this._text = String(v); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  all() { return this.children.reduce((a, c) => a.concat([c], c.all()), []); }
  byTestId(id) { return this.all().filter((e) => e.attrs['data-testid'] === id); }
  one(id) { return this.byTestId(id)[0]; }
}
const document = { createElement: (t) => new Node_(t) };

const ctx = { window: {}, document: document, console: console, Date: Date, Promise: Promise };
vm.createContext(ctx);
for (const f of ['mesh-session.js', 'gateway-update-text.js', 'gateway-update-admin.js', 'node-scout-update.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx);
}
const T = ctx.window.GatewayUpdateText;
const GU = ctx.window.GatewayUpdateAdmin;
const NSU = ctx.window.NodeScoutUpdate;
const fmt = (ms) => 'DATE(' + ms + ')';
const hm = (sec) => { const d = new Date(sec * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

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

console.log('\n=== node-scout-update.js and gateway-update-text.js ===\n');

const NOW = 1800000000;

console.log('-- one set of words --');
for (const f of ['outcomeText', 'blockText', 'offText', 'requestText', 'refusalText', 'isOpen', 'notHeardSince', 'hhmm']) {
  assert(GU[f] === T[f], 'the operator’s page uses the shared ' + f);
}
eq([GU.REFRESH_MS, GU.FIRST_MS, GU.MAX_POLLS], [T.REFRESH_MS, T.FIRST_MS, T.MAX_POLLS], 'and the shared timings');
eq(T.requestText({ status: 'published' }, null, 'below').text, 'Sent to the Scout. Its answer shows below.', 'the node page: the answer shows below');
eq(T.requestText({ status: 'published' }).text, 'Sent to the Scout. Its answer shows in the log below.', 'the operator’s page: in the log below');
eq(T.stateText({ state: 'off' }), 'Off (updates only)', 'a state in words');
eq(T.capital(T.reasonText('updates_disabled')), 'Updates through MeshView are off on this server', 'updates off, in words');

(async () => {
  console.log('-- the refresher --');
  {
    const timers = fakeTimers(), doc = fakeDoc();
    let want = true, alive = true, reads = 0, limit = 0, hold = null;
    const r = T.refresher({
      read: () => { reads++; return hold ? hold.p : Promise.resolve(); }, alive: () => alive, wanted: () => want,
      onLimit: () => limit++, doc, setTimeout: timers.set, clearTimeout: timers.clear,
    });
    r.read();
    await settle();
    eq([reads, timers.list.map((t) => t.ms)], [1, [T.REFRESH_MS]], 'a read, then the next in REFRESH_MS while wanted');
    want = false;
    timers.fire();
    await settle();
    eq([reads, timers.list.length], [2, 0], 'not wanted any more: no next read');
    want = true;
    r.soon(T.FIRST_MS);
    eq(timers.list.map((t) => t.ms), [T.FIRST_MS], 'soon(): the next read comes sooner');
    r.soon(T.FIRST_MS);
    eq(timers.list.length, 1, 'never two timers');
    doc.visibilityState = 'hidden';
    timers.fire();
    await settle();
    eq([reads, timers.list.length, doc.ls.length], [2, 0, 1], 'hidden: no read, no timer, waits for visible');
    doc.show();
    await settle();
    eq([reads, doc.ls.length, timers.list.length], [3, 0, 1], 'visible again: a read at once, then on');
    // A read that has not come back: the timer does not start a second.
    let release;
    hold = { p: new Promise((res) => { release = res; }) };
    timers.fire();
    await settle();
    eq(reads, 4, 'a slow read');
    r.soon(10);
    timers.fire();
    await settle();
    eq([reads, timers.list.map((t) => t.ms)], [4, [T.REFRESH_MS]], 'still on its way: no second read, try again later');
    hold = null;
    release();
    await settle();
    timers.fire();
    await settle();
    eq(reads, 5, 'back: the reads go on');
    for (let i = 0; i < T.MAX_POLLS + 5 && timers.list.length; i++) { timers.fire(); await tick(); await tick(); }
    eq([limit, timers.list.length], [1, 0], 'at most MAX_POLLS reads, then onLimit, once');
    r.read();
    await settle();
    eq(timers.list.length, 1, 'read() starts the count over');
    alive = false;
    timers.fire();
    await settle();
    eq([timers.list.length, r.stopped()], [0, true], 'the section gone: stopped');
    alive = true;
    const r2 = T.refresher({ read: () => Promise.resolve(), alive: () => true, wanted: () => true, doc, setTimeout: timers.set, clearTimeout: timers.clear });
    r2.read();
    await settle();
    r2.cancel();
    eq([timers.list.length, r2.stopped()], [0, true], 'cancel() clears the timer');
    const r3 = T.refresher({ read: () => Promise.reject(new Error('x')), alive: () => true, wanted: () => true, doc, setTimeout: timers.set, clearTimeout: timers.clear });
    r3.read();
    await settle();
    eq(timers.list.length, 1, 'a failed read is tried again while wanted');
    r3.cancel();
    // Reads never overlap: a read() while one is out runs once it is back,
    // so the newer answer is the one that lands last.
    const out = [];
    let order = 0;
    const r4 = T.refresher({
      read: () => { const n = ++order; return new Promise((res) => out.push(() => res(n))); },
      alive: () => true, wanted: () => false, doc, setTimeout: timers.set, clearTimeout: timers.clear,
    });
    r4.read();
    r4.read();
    r4.read();
    eq(out.length, 1, 'a read() while one is out starts no second one');
    out.shift()();
    await settle();
    eq([out.length, order], [1, 2], 'the asked-for read runs once the first is back, once');
    out.shift()();
    await settle();
    eq([out.length, order], [0, 2], 'and nothing more after it');
    // cancel() drops a read() asked for while one was out.
    const out6 = [];
    let order6 = 0;
    const r6 = T.refresher({
      read: () => { order6++; return new Promise((res) => out6.push(res)); },
      alive: () => true, wanted: () => false, doc, setTimeout: timers.set, clearTimeout: timers.clear,
    });
    r6.read();
    r6.read();
    r6.cancel();
    out6.shift()();
    await settle();
    eq(order6, 1, 'cancel() drops the read asked for meanwhile');
    r6.read();
    await settle();
    eq([order6, out6.length], [2, 1], 'and a later read() is one read');
    out6.shift()();
    await settle();
    eq(order6, 2, 'with nothing queued behind it');
    // A read() for a section that is gone does nothing and stays stopped.
    let reads5 = 0;
    const r5 = T.refresher({ read: () => { reads5++; return Promise.resolve(); }, alive: () => false, wanted: () => true, doc, setTimeout: timers.set, clearTimeout: timers.clear });
    r5.cancel();
    r5.read();
    await settle();
    eq([reads5, r5.stopped(), timers.list.length], [0, true, 0], 'read() after the section went: no read, still stopped');
  }

  // --- the block ------------------------------------------------------------

  const KEY = 'ab'.repeat(32), UP = KEY.toUpperCase();
  const MINE_ID = 'a'.repeat(32);
  function scout(over) {
    return Object.assign({ id: UP, name: 'Hill <b>', state: 'on', update: true, model: 'Heltec V3', firmwareVersion: 'b120',
      at: NOW - 30, heardAt: NOW - 5, askable: true }, over || {});
  }
  function scoutData(over) {
    return Object.assign({ ready: true, enabled: true, now: NOW, perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30,
      scout: scout(), mine: null }, over || {});
  }
  // A scripted server: answers [method, url prefix, fn(url) → {status, body}].
  function server(answers) {
    const calls = [];
    const find = (m, u) => answers.find((a) => a[0] === m && u.startsWith(a[1]));
    return {
      calls,
      getJSON(u) { calls.push(['GET', u]); const a = find('GET', u); return a ? Promise.resolve(a[2](u)) : Promise.reject(new Error('unmocked ' + u)); },
      post(u) { calls.push(['POST', u]); const a = find('POST', u); return a ? Promise.resolve(a[2](u)) : Promise.reject(new Error('unmocked ' + u)); },
    };
  }
  const SITE_ADMIN = { accountId: '9a'.repeat(16), gatewaySiteAdmin: true };
  function mount(srv, opts, prev, host) {
    const section = host || new Node_('div');
    if (!host) section.hidden = true;
    const timers = fakeTimers(), doc = fakeDoc(), hashes = [];
    const o = Object.assign({ onRequest: (id) => hashes.push(id) }, opts || {});
    const acc = 'acc' in o ? o.acc : SITE_ADMIN;
    const updatesOn = 'updates' in o ? o.updates : true;
    o.deps = { account: () => Promise.resolve(acc), updatesOn: () => Promise.resolve(updatesOn), getJSON: srv.getJSON, post: srv.post, doc, setTimeout: timers.set, clearTimeout: timers.clear, fmt };
    const view = NSU.mount(section, { public_key: o.key || KEY, role: o.role || 'repeater' }, prev || null, o);
    return { section, view, timers, doc, hashes };
  }
  const gets = (s) => s.calls.filter((c) => c[0] === 'GET');
  const posts = (s) => s.calls.filter((c) => c[0] === 'POST');

  console.log('-- nobody but a site admin --');
  for (const [label, acc] of [['signed out', null], ['an owner, no site admin', { accountId: 'x', gatewaySiteAdmin: false }],
    ['no gatewaySiteAdmin', { accountId: 'x' }], ['a truthy non-true value', { accountId: 'x', gatewaySiteAdmin: 'yes' }]]) {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
    const m = mount(s, { acc });
    await settle();
    eq([s.calls.length, m.section.hidden, m.section.children.length, m.timers.list.length], [0, true, 0, 0], label + ': no request, no block');
  }
  for (const [label, updates] of [['updates off', false], ['the switch unknown', undefined]]) {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
    const m = mount(s, { updates });
    await settle();
    eq([s.calls.length, m.section.hidden, m.section.children.length, m.timers.list.length], [0, true, 0, 0], 'a site admin, ' + label + ': no request, no block');
  }
  {
    // Without an injected switch the block goes by the client config:
    // window.MC_GATEWAY_UPDATES once MeshConfigReady settles.
    const W = ctx.window;
    for (const [label, flag, want] of [['the config says off', false, 0], ['the config says on', true, 1]]) {
      W.MeshConfigReady = Promise.resolve();
      W.MC_GATEWAY_UPDATES = flag;
      const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
      const timers = fakeTimers();
      NSU.mount(new Node_('div'), { public_key: KEY, role: 'repeater' }, null,
        { deps: { account: () => Promise.resolve(SITE_ADMIN), getJSON: s.getJSON, post: s.post, doc: fakeDoc(), setTimeout: timers.set, clearTimeout: timers.clear, fmt } });
      await settle();
      eq(gets(s).length, want, 'a site admin, ' + label + ': ' + want + ' read');
    }
    delete W.MeshConfigReady;
    delete W.MC_GATEWAY_UPDATES;
  }
  {
    const s = server([]);
    const v = NSU.mount(new Node_('div'), { public_key: 'nope', role: 'repeater' }, null, { deps: { account: () => Promise.resolve(SITE_ADMIN), getJSON: s.getJSON, post: s.post } });
    await settle();
    eq([s.calls.length, typeof v.destroy], [0, 'function'], 'a node without a proper key: nothing asked, a view to destroy');
  }

  console.log('-- no block for a node that is no Scout, or when the server says no --');
  for (const [label, ans] of [
    ['no Scout', { status: 200, body: scoutData({ scout: null }) }],
    ['updates off', { status: 200, body: scoutData({ enabled: false, reason: 'updates_disabled' }) }],
    ['not ready', { status: 200, body: scoutData({ ready: false, enabled: false, reason: 'not_ready', scout: null }) }],
    ['a Scout id that is no key', { status: 200, body: scoutData({ scout: scout({ id: 'x' }) }) }],
    ['401 signed out meanwhile', { status: 401, body: { error: 'sign in' } }],
    ['403 not_site_admin', { status: 403, body: { error: 'x', reason: 'not_site_admin' } }],
    ['404 the gateway off or closed', { status: 404, body: { error: 'not found' } }],
  ]) {
    const s = server([['GET', '/api/gateway/update/', () => ans]]);
    const m = mount(s, { requestID: MINE_ID });
    await settle();
    eq([gets(s).length, m.section.hidden, m.timers.list.length], [1, true, 0], label + ': one read, no block, nothing scheduled');
  }
  {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 500, body: { error: 'x' } })]]);
    const m = mount(s);
    await settle();
    eq([m.section.hidden, m.timers.list.length], [true, 0], 'a failed first read with nothing waiting: no block, no retry loop');
  }

  console.log('-- a Scout, a site admin --');
  {
    let data = scoutData();
    let st = 'pending';
    const s = server([
      ['GET', '/api/gateway/update/' + UP + '?request=', () => ({ status: 200, body: Object.assign({}, data, { request: { id: MINE_ID, status: st } }) })],
      ['GET', '/api/gateway/update/' + UP, () => ({ status: 200, body: data })],
      ['POST', '/api/gateway/update/' + UP, () => ({ status: 202, body: { id: MINE_ID } })],
    ]);
    const m = mount(s, { key: KEY, scroll: true });
    await settle();
    eq(gets(s).map((c) => c[1]), ['/api/gateway/update/' + UP], 'one read, of the Scout by its upper-case key');
    eq([m.section.hidden, m.section.classes.has('nsu-section'), m.section.scrolled], [false, true, 1], 'shown, and scrolled to on ?section=');
    eq(m.section.getAttribute('data-testid'), 'node-scout-update', 'its test id');
    assert(m.section.textContent.includes('Update the Scout'), 'its heading');
    eq([m.section.one('node-scout-update-build').textContent, m.section.one('node-scout-update-model').textContent,
      m.section.one('node-scout-update-heard').textContent, m.section.one('node-scout-update-state').textContent],
    ['b120', 'Heltec V3', 'DATE(' + (NOW - 5) * 1000 + ')', 'On'], 'the build, model, last heard and downlink state');
    assert(/12 minutes/.test(m.section.textContent) && /every 6 hours, whoever asks/.test(m.section.textContent), 'the help says the operator’s windows');
    assert(/your own requests/.test(m.section.textContent), 'and that a site admin sees its own requests');
    const btn = m.section.one('node-scout-update-button');
    eq([btn.disabled, m.section.one('node-scout-update-why').hidden, m.section.one('node-scout-update-mine').hidden], [false, true, true],
      'Update on, no reason, no last request yet');
    eq(btn.getAttribute('aria-label'), 'Update Hill <b>', 'the button names the Scout (as text)');
    eq(m.timers.list.length, 0, 'nothing open: no refresh');
    btn.click();
    eq([btn.textContent, btn.getAttribute('data-confirm'), posts(s).length], ['Confirm update', 'yes', 0], 'the first press arms it, nothing is sent');
    btn.click();
    await settle();
    eq(posts(s).map((c) => c[1]), ['/api/gateway/update/' + UP], 'the second press posts once, for this Scout');
    eq(m.hashes, [MINE_ID], 'the request goes into the link');
    const res = m.section.one('node-scout-update-result');
    eq([res.hidden, res.textContent], [false, 'Queued. CoreScope sends it within a few seconds…'], 'the result line says queued');
    eq([btn.disabled, btn.textContent, m.section.one('node-scout-update-why').textContent], [true, 'Update', 'Wait for the request on its way'],
      'the button is off while the request is on its way, and says why');
    eq(m.timers.list.map((t) => t.ms), [T.FIRST_MS], 'the first read back comes soon');
    m.timers.fire();
    await settle();
    eq(gets(s).slice(-1)[0][1], '/api/gateway/update/' + UP + '?request=' + MINE_ID, 'the read back asks for the request');
    eq(m.timers.list.map((t) => t.ms), [T.REFRESH_MS], 'still pending: again in 5 s');
    st = 'published';
    data = scoutData({ scout: scout({ askable: false, blocked: 'update_in_progress' }),
      mine: { id: MINE_ID, createdAt: NOW, status: 'published', publishedAt: NOW, resultAt: null, startedAt: null, outcomeAt: null, heardAt: NOW - 5 } });
    m.timers.fire();
    await settle();
    eq(res.textContent, 'Sent to the Scout. Its answer shows below.', 'published: the result says so');
    const mine = m.section.one('node-scout-update-mine');
    eq([mine.hidden, m.section.one('node-scout-update-outcome').textContent, mine.getAttribute('data-open')],
      [false, 'Sent, waiting for the Scout’s answer', 'yes'], 'its last request below, in the operator’s words, open');
    assert(mine.textContent.includes('Your last request, DATE(' + NOW * 1000 + '):'), 'with when it was asked');
    eq(m.section.one('node-scout-update-why').textContent, 'An update of this Scout is under way', 'the button is off: under way');
    eq(m.timers.list.map((t) => t.ms), [T.REFRESH_MS], 'an open request keeps the refresh going');
    const n0 = gets(s).length;
    m.timers.fire();
    await settle();
    eq([gets(s).length, gets(s).slice(-1)[0][1]], [n0 + 1, '/api/gateway/update/' + UP], 'a finished request is not asked for again; one read per refresh');
    m.doc.visibilityState = 'hidden';
    m.timers.fire();
    await settle();
    eq([gets(s).length, m.timers.list.length, m.doc.ls.length], [n0 + 1, 0, 1], 'hidden: no read, waits for visible');
    data = scoutData({ scout: scout({ askable: false, blocked: 'update_in_progress' }),
      mine: { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW + 10, outcome: 'unconfirmed', outcomeAt: NOW + 60, firmwareBefore: 'b120', firmwareAfter: 'b121', heardAt: NOW + 60 } });
    m.doc.show();
    await settle();
    eq([gets(s).length, m.section.one('node-scout-update-outcome').textContent], [n0 + 2, 'Updated, not confirmed (until ' + hm(NOW + 60 + 720) + ')'],
      'visible again: read at once; unconfirmed, until the window ends');
    eq(m.section.one('node-scout-update-builds').textContent, 'b120 → b121', 'the builds before and after');
    const rowBefore = m.section.one('node-scout-update-outcome');
    data = scoutData({ scout: scout({ askable: false, blocked: 'update_limit', nextAt: NOW + 6 * 3600, firmwareVersion: 'b121' }),
      mine: { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW + 10, outcome: 'updated', outcomeAt: NOW + 900, firmwareBefore: 'b120', firmwareAfter: 'b121', heardAt: NOW + 900 } });
    m.timers.fire();
    await settle();
    eq([m.section.one('node-scout-update-outcome').textContent, m.section.one('node-scout-update-outcome').getAttribute('data-kind')], ['Updated', 'success'], 'the outcome arrives');
    assert(m.section.one('node-scout-update-outcome') === rowBefore, 'its line is kept, not rebuilt');
    eq(m.section.one('node-scout-update-build').textContent, 'b121', 'the new build');
    eq(m.section.one('node-scout-update-why').textContent, 'Can be asked again at ' + hm(NOW + 6 * 3600), 'the limit, with when');
    eq([m.timers.list.length, mine.getAttribute('data-open')], [0, null], 'nothing open: the refresh stops');
    assert(!/[<]b[>]/.test(m.section.all().map((e) => e.tagName).join(' ')), 'a markup name builds no element');
  }

  console.log('-- a request from the link, refusals --');
  {
    const s = server([['GET', '/api/gateway/update/' + UP + '?request=' + MINE_ID, () => ({ status: 200, body: scoutData({ request: { id: MINE_ID, status: 'refused', reason: 'update_in_progress' } }) })]]);
    const m = mount(s, { requestID: MINE_ID });
    await settle();
    eq(gets(s).map((c) => c[1]), ['/api/gateway/update/' + UP + '?request=' + MINE_ID], 'a request from the link is read back first');
    eq(m.section.one('node-scout-update-result').textContent, 'Not sent: an update of this Scout is under way.', 'and its result shown');
    eq(m.timers.list.length, 0, 'done: no refresh');
    const s2 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
    mount(s2, { requestID: '../x' });
    await settle();
    eq(gets(s2).map((c) => c[1]), ['/api/gateway/update/' + UP], 'an id that is no id is ignored');
    const s3 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ request: { id: MINE_ID, status: 'unknown' } }) })]]);
    const m3 = mount(s3, { requestID: MINE_ID });
    await settle();
    eq(m3.section.one('node-scout-update-result').textContent, 'CoreScope lost track of the request. Refresh to see where it stands.', 'an id that is not its own reads as unknown');
  }
  for (const [label, ans, want] of [
    ['429 the limit', { status: 429, body: { error: 'x', reason: 'update_limit' } }, 'Not requested: the Scout already started an update in the last 6 h.'],
    ['409 under way', { status: 409, body: { error: 'x', reason: 'update_in_progress' } }, 'Not requested: an update of this Scout is under way.'],
    ['403 not_site_admin', { status: 403, body: { error: 'x', reason: 'not_site_admin' } }, 'Not requested: the account is no site admin.'],
    ['503 busy', { status: 503, body: { error: 'the gateway is busy, please try again', queued: false } }, 'CoreScope is busy. Try again in a moment.'],
    ['403 the write check', { status: 403, body: { error: 'cross-site request refused' } }, 'cross-site request refused'],
  ]) {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })], ['POST', '/api/gateway/update/', () => ans]]);
    const m = mount(s);
    await settle();
    const btn = m.section.one('node-scout-update-button');
    btn.click(); btn.click();
    await settle();
    eq(m.section.one('node-scout-update-result').textContent, want, label + ': in words');
    eq([m.hashes.length, gets(s).length, btn.disabled], [0, 2, false], label + ': nothing in the link, read again, the button back on');
  }
  {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })], ['POST', '/api/gateway/update/', () => ({ status: 401, body: { error: 'sign in' } })]]);
    const m = mount(s);
    await settle();
    const btn = m.section.one('node-scout-update-button');
    btn.click(); btn.click();
    await settle();
    eq([m.section.one('node-scout-update-result').textContent, gets(s).length], ['You are signed out. Sign in again to ask.', 1], 'signed out meanwhile: said, not read again');
    const s2 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
    const m2 = mount(s2);
    await settle();
    const b2 = m2.section.one('node-scout-update-button');
    b2.click(); b2.click();
    await settle();
    eq([m2.section.one('node-scout-update-result').textContent, b2.disabled],
      ['The answer did not come back. The request may still have gone through; this shows where it stands in a moment.', true],
      'a POST that never came back: no claim that it failed, the button off while it looks');
    // The request may be queued: read again a few times, the first after
    // FIRST_MS, as the ingestor's row may come later; then stop.
    eq([gets(s2).length, m2.timers.list.length, m2.timers.list[0] && m2.timers.list[0].ms], [1, 1, 1500], 'a POST that never came back: a read is put after it');
    for (let i = 0; i < 3; i++) { m2.timers.fire(); await settle(); }
    eq([gets(s2).length, m2.timers.list.length], [4, 0], 'a POST that never came back: three reads, then no more while nothing is open');
    eq([m2.section.one('node-scout-update-result').textContent, b2.disabled],
      ['No request of yours shows up for this Scout. You can ask again.', false],
      'a POST that never came back, and none showed: the line says so, the button back on');
    // When the row turns up, the page follows it as its own request: the
    // line moves on, the id goes into the link, and it reads while open.
    let open = false;
    const queued = { id: MINE_ID, createdAt: NOW, status: 'published', publishedAt: NOW, resultAt: null, startedAt: null, outcomeAt: null, heardAt: NOW - 5 };
    const s3 = server([['GET', '/api/gateway/update/', (u) => ({ status: 200, body: open ? scoutData(u.indexOf('?request=') > 0 ? { mine: queued, request: queued } : { mine: queued }) : scoutData() })]]);
    const m3 = mount(s3);
    await settle();
    const b3 = m3.section.one('node-scout-update-button');
    b3.click(); b3.click();
    await settle();
    open = true;
    m3.timers.fire(); await settle();
    eq([m3.hashes, m3.timers.list.map((t) => t.ms)], [[MINE_ID], [0]], 'a POST that never came back: the queued request found, into the link, read back at once');
    m3.timers.fire(); await settle();
    eq([gets(s3)[2][1], m3.section.one('node-scout-update-result').textContent],
      ['/api/gateway/update/' + UP + '?request=' + MINE_ID, 'Sent to the Scout. Its answer shows below.'], 'read by its id: the line moves on');
    m3.timers.fire(); await settle();
    eq([gets(s3).length, m3.timers.list.length], [4, 1], 'and still read while open');
    // A request of the account's from before the lost POST is not it.
    const old = { id: 'b'.repeat(32), createdAt: NOW - 600, status: 'failed', publishedAt: NOW - 600, resultAt: NOW - 590, startedAt: null, outcomeAt: null, heardAt: NOW - 5 };
    const s4 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ mine: old }) })]]);
    const m4 = mount(s4);
    await settle();
    const b4 = m4.section.one('node-scout-update-button');
    b4.click(); b4.click();
    await settle();
    for (let i = 0; i < 3; i++) { m4.timers.fire(); await settle(); }
    eq([m4.hashes, m4.section.one('node-scout-update-result').textContent], [[], 'No request of yours shows up for this Scout. You can ask again.'],
      'a POST that never came back: the account\'s older request is not taken for it');
    // A 5xx that CoreScope did not mark queued: false (a proxy's 502 or
    // 504) may have come for a queued request: looked for as a lost answer.
    // CoreScope's own 503 with queued: false is a refusal.
    for (const [label, ans, lost] of [
      ['a proxy\'s 502 without a body', { status: 502, body: null }, true],
      ['a 504 with a JSON error of its own', { status: 504, body: { error: 'Gateway Timeout' } }, true],
      ['CoreScope\'s own 503, queued: false', { status: 503, body: { error: 'busy', queued: false } }, false],
    ]) {
      const s6 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })], ['POST', '/api/gateway/update/', () => ans]]);
      const m6 = mount(s6);
      await settle();
      const b6 = m6.section.one('node-scout-update-button');
      b6.click(); b6.click();
      await settle();
      const line = m6.section.one('node-scout-update-result').textContent;
      eq([line.indexOf('did not come back') >= 0, b6.disabled], [lost, lost], label + (lost ? ': looked for, the button off' : ': a refusal, the button back'));
    }
    // Every look fails: say where to check, and the button is not off for good.
    let down = false;
    const s5 = server([['GET', '/api/gateway/update/', () => (down ? { status: 500, body: null } : { status: 200, body: scoutData() })]]);
    const m5 = mount(s5);
    await settle();
    const b5 = m5.section.one('node-scout-update-button');
    b5.click(); b5.click();
    await settle();
    down = true;
    for (let i = 0; i < 3; i++) { m5.timers.fire(); await settle(); }
    eq([m5.section.one('node-scout-update-result').textContent, b5.disabled, m5.timers.list.length],
      ['Could not see whether the request went through. Reload the page before asking again.', false, 0],
      'a POST that never came back, and every look failed: says where to check, the button back on, no more reads');
  }

  console.log('-- the button off, with the reason --');
  for (const [label, sc, why] of [
    ['no update offered', scout({ askable: false, blocked: 'observer_no_update', update: false }), 'The Scout’s status does not offer updates'],
    ['the limit', scout({ askable: false, blocked: 'update_limit', nextAt: NOW + 3600 }), 'Can be asked again at ' + hm(NOW + 3600)],
    ['unavailable', scout({ askable: false, blocked: 'observer_unavailable', state: 'off' }), 'The Scout has no fresh status through a gateway source'],
  ]) {
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ scout: sc }) })]]);
    const m = mount(s);
    await settle();
    const btn = m.section.one('node-scout-update-button');
    eq([m.section.hidden, btn.disabled, m.section.one('node-scout-update-why').textContent], [false, true, why], label);
    btn.click();
    eq([btn.getAttribute('data-confirm'), posts(s).length], [null, 0], label + ': a press does nothing');
  }
  {
    // Shown, then updates go off or the Scout goes quiet: it stays, off, with why.
    let data = scoutData({ mine: { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW - 10, heardAt: NOW - 20 } });
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: data })]]);
    const m = mount(s);
    await settle();
    eq(m.section.one('node-scout-update-outcome').textContent, 'Updating since ' + hm(NOW - 10), 'under way');
    data = scoutData({ scout: null, mine: data.mine });
    m.timers.fire();
    await settle();
    eq([m.section.hidden, m.section.one('node-scout-update-button').disabled, m.section.one('node-scout-update-why').textContent],
      [false, true, 'The Scout has no fresh status through a gateway source'], 'the Scout gone quiet while it updates: kept, off, with why');
    eq(m.section.one('node-scout-update-build').textContent, 'b120', 'the last facts stay');
    data = scoutData({ enabled: false, reason: 'updates_disabled', mine: data.mine });
    m.timers.fire();
    await settle();
    eq(m.section.one('node-scout-update-why').textContent, 'Updates through MeshView are off on this server', 'updates turned off: kept, off, with why');
    m.view.destroy();
  }
  {
    let status = 200;
    const s = server([['GET', '/api/gateway/update/', () => (status === 200
      ? { status: 200, body: scoutData({ mine: { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW - 10, heardAt: NOW - 20 } }) }
      : { status, body: { error: 'x', reason: 'not_site_admin' } })]]);
    const m = mount(s);
    await settle();
    status = 403;
    m.timers.fire();
    await settle();
    eq([m.section.hidden, m.timers.list.length], [true, 0], 'no site admin any more: hidden, no more reads');
  }

  console.log('-- re-render, another node, leaving the page, the limit --');
  {
    const openMine = { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW - 10, heardAt: NOW - 20 };
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ mine: openMine }) })]]);
    const m = mount(s);
    await settle();
    const host2 = new Node_('div');
    host2.hidden = true;
    const kept = NSU.mount(host2, { public_key: KEY, role: 'repeater' }, m.view, {});
    eq([kept === m.view, host2.hidden, host2.classes.has('nsu-section'), m.section.children.length > 0], [true, false, true, false],
      'the same node re-rendered: the view moves to the new host, shown');
    assert(!!host2.one('node-scout-update-button'), 'with its button');
    const before = m.timers.list.length;
    m.section.isConnected = false;
    m.timers.fire();
    await settle();
    eq([before, m.timers.list.length, gets(s).length], [1, 1, 2], 'the new host is the one that counts: the refresh goes on');
    const s2 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData() })]]);
    const other = NSU.mount(new Node_('div'), { public_key: 'cd'.repeat(32), role: 'repeater' }, kept,
      { deps: { account: () => Promise.resolve(SITE_ADMIN), updatesOn: () => Promise.resolve(true), getJSON: s2.getJSON, post: s2.post, doc: m.doc, setTimeout: m.timers.set, clearTimeout: m.timers.clear, fmt } });
    eq([other !== kept, m.timers.list.length], [true, 0], 'another node: the old view is destroyed, its timer cleared');
    await settle();
    eq(gets(s2).map((c) => c[1]), ['/api/gateway/update/' + 'CD'.repeat(32)], 'and the new node is read');
    other.destroy();
    eq(m.timers.list.length, 0, 'destroy() leaves nothing scheduled');
  }
  {
    const openMine = { id: MINE_ID, createdAt: NOW, status: 'started', startedAt: NOW - 10, heardAt: NOW - 20 };
    const s = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ mine: openMine }) })]]);
    const m = mount(s);
    await settle();
    m.section.isConnected = false;
    m.timers.fire();
    await settle();
    eq([gets(s).length, m.timers.list.length], [1, 0], 'leaving the page: no read, nothing scheduled');
    const s2 = server([['GET', '/api/gateway/update/', () => ({ status: 200, body: scoutData({ mine: openMine }) })]]);
    const m2 = mount(s2);
    await settle();
    for (let i = 0; i < T.MAX_POLLS + 5 && m2.timers.list.length; i++) { m2.timers.fire(); await tick(); await tick(); }
    eq(gets(s2).length, T.MAX_POLLS + 1, 'at most MAX_POLLS reads after the first');
    const note = m2.section.one('node-scout-update-note');
    eq([note.hidden, note.textContent], [false, 'Stopped refreshing after an hour. Reload the page to see where it stands.'], 'then it says it stopped');
    m2.view.destroy();
  }

  console.log('-- the page --');
  {
    const nodes = fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8');
    const host = '<div class="node-full-card" id="node-scout-update" hidden></div>';
    const line = nodes.split('\n').find((l) => l.includes(host)) || '';
    assert(line.trim() === host, 'the full page has the host for every role, not only repeaters');
    assert(/NodeScoutUpdate\.mount\(document\.getElementById\('node-scout-update'\), n, nodeScoutUpdateView,/.test(nodes), 'it mounts the block, adopting the previous view');
    assert(nodes.includes("scroll: sectionParam === 'node-scout-update'"), '?section=node-scout-update scrolls to it');
    assert(nodes.includes("requestID: hashQuery.get('scout-update') || ''"), '?scout-update= is the request to read back');
    assert(nodes.includes("window.URLState.updateHashParams({ 'scout-update': id })") && /history\.replaceState/.test(nodes), 'a request made goes into the link without a re-init');
    const destroy = nodes.slice(nodes.indexOf('function destroy() {'));
    assert(destroy.slice(0, destroy.indexOf('\n  }\n')).includes('destroyNodeScoutUpdateView();'), 'leaving the page destroys it');
    const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    const t = html.indexOf('gateway-update-text.js?v=__BUST__'), b = html.indexOf('node-scout-update.js?v=__BUST__');
    assert(t > 0 && t < b, 'index.html loads the words, then the block, with the cache buster placeholder');
    const src = fs.readFileSync(path.join(__dirname, 'public/node-scout-update.js'), 'utf8');
    assert(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'the block builds no HTML strings');
    const css = fs.readFileSync(path.join(__dirname, 'public/account.css'), 'utf8');
    const a = css.indexOf('/* Gateway — a site admin\'s Update the Scout block'), z = css.indexOf('/* end Update the Scout */');
    const block = a >= 0 && z > a ? css.slice(a, z) : '';
    assert(block.length > 0, 'the block’s CSS is there');
    assert(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(block), 'it uses CSS variables only');
    assert(/\.nsu-btn \{[^}]*min-height:\s*44px/.test(block), 'the Update button is at least 44 px');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
})();
