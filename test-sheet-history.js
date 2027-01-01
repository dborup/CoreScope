/* Unit tests for public/sheet-history.js (#2117): a view opened from a list
 * (the packet sheet, a channel) gets its own history entry, Back and
 * Forward are recognised for the page's update(), and a close from inside
 * goes Back once.
 *
 * The real file runs in a vm context with a small browser history: entries
 * with a URL and a state, pushState / replaceState / back / forward, and
 * popstate / hashchange fired later, as the browser does.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'sheet-history.js'), 'utf8');

function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }

// A browser: one document, its history, and the events a traversal fires.
function browser(startHash) {
  const listeners = {};
  const queue = [];
  const h = {
    entries: [{ url: startHash, state: null }],
    index: 0,
    backs: 0,
    get state() { return clone(h.entries[h.index].state); },
    get length() { return h.entries.length; },
    pushState(state, _t, url) {
      h.entries.splice(h.index + 1);
      h.entries.push({ url: url == null ? h.entries[h.index].url : url, state: clone(state) });
      h.index++;
    },
    replaceState(state, _t, url) {
      const e = h.entries[h.index];
      h.entries[h.index] = { url: url == null ? e.url : url, state: clone(state) };
    },
    back() { h.backs++; queue.push(-1); },
    forward() { queue.push(1); },
  };
  const win = {
    history: h,
    location: { get hash() { return h.entries[h.index].url; } },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  };
  function fire(type) { (listeners[type] || []).slice().forEach((fn) => fn({ type })); }
  // Runs the traversals queued by back()/forward(), each firing popstate
  // and, when the URL changed, hashchange (the router's update() there).
  function flush(onHash) {
    while (queue.length) {
      const d = queue.shift();
      const to = h.index + d;
      if (to < 0 || to >= h.entries.length) continue;
      const before = h.entries[h.index].url;
      h.index = to;
      fire('popstate');
      if (h.entries[h.index].url !== before) { fire('hashchange'); if (onHash) onHash(); }
    }
  }
  const ctx = vm.createContext({ window: win, Date, Math });
  vm.runInContext(SRC, ctx, { filename: 'sheet-history.js' });
  return { win, h, flush, SH: win.SheetHistory };
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

console.log('── SheetHistory (#2117) ──');

test('open() adds one entry for the view, after the list entry it marks; other state is kept', () => {
  const b = browser('#/packets?filter=x');
  b.h.replaceState({ other: 1 }, '');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc?filter=x', { packetsRowObs: '7', other: 1 });
  assert.strictEqual(b.h.length, 2);
  assert.strictEqual(b.win.location.hash, '#/packets/abc?filter=x');
  assert.strictEqual(b.h.entries[0].url, '#/packets?filter=x', 'the list entry keeps its address');
  assert.strictEqual(b.h.entries[0].state.other, 1, 'the list entry keeps its state');
  assert.strictEqual(b.h.state.packetsRowObs, '7', 'the view entry has the state given');
  assert.ok(sh.owns(), 'the view entry is the helper\'s');
});

test('a second open from the list: the view entry carries no list mark from the state it was given', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/aaa', null);
  b.h.back(); b.flush(() => sh.reached());
  sh.open('#/packets/bbb', b.h.state);
  assert.strictEqual(b.h.state.sheetList, undefined);
  assert.ok(b.h.entries[0].state.sheetList, 'the list entry has it');
});

test('Back from the view is "back", then Forward is "forward", and again', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc', null);
  const seen = [];
  b.h.back(); b.flush(() => seen.push(sh.reached()));
  b.h.forward(); b.flush(() => seen.push(sh.reached()));
  b.h.back(); b.flush(() => seen.push(sh.reached()));
  assert.deepStrictEqual(seen, ['back', 'forward', 'back']);
});

test('close() from inside goes Back once; a second close() before the browser got there does not', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc', null);
  assert.strictEqual(sh.close(), true);
  assert.strictEqual(sh.close(), true, 'still closing: no second Back');
  assert.strictEqual(b.h.backs, 1);
  let r = null;
  b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, 'back');
  assert.strictEqual(b.win.location.hash, '#/packets');
  assert.strictEqual(sh.close(), false, 'on the list entry: nothing to go back from');
});

test('close() on an entry the helper did not make (a link, a reload of another page) does not go Back', () => {
  const b = browser('#/packets/abc');
  const sh = b.SH.create('sheet', b.win);
  assert.strictEqual(sh.owns(), false);
  assert.strictEqual(sh.close(), false);
  assert.strictEqual(b.h.backs, 0);
});

test('after a reload on the view entry (a new helper): close() still goes Back, reached() is null (the page mounts again)', () => {
  const b = browser('#/packets');
  b.SH.create('sheet', b.win).open('#/packets/abc', null);
  const fresh = b.SH.create('sheet', b.win);
  assert.strictEqual(fresh.close(), true, 'no extra step left behind');
  let r = 'unset';
  b.flush(() => { r = fresh.reached(); });
  assert.strictEqual(r, null);
});

test('reset() (the page destroyed): Back onto its entries is not followed in place', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc', null);
  sh.reset();
  let r = 'unset';
  b.h.back(); b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, null);
});

test('a hashchange on the same entry (the customizer redraw) is neither back nor forward', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc', null);
  assert.strictEqual(sh.reached(), null, 'on the view entry');
  b.h.back(); b.flush(() => sh.reached());
  assert.strictEqual(sh.reached(), null, 'on the list entry');
  b.h.forward(); let r; b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, 'forward', 'the pair is still followed');
});

test('writes to the address that keep history.state (filters, ?obs=) keep the pair', () => {
  const b = browser('#/packets?f=1');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/abc?f=1', null);
  b.h.replaceState(b.h.state, '', '#/packets/abc?f=1&obs=2');
  assert.ok(sh.owns());
  let r; b.h.back(); b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, 'back');
  b.h.replaceState(b.h.state, '', '#/packets?f=2');
  b.h.forward(); b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, 'forward');
  b.h.back(); b.flush(() => { r = sh.reached(); });
  assert.strictEqual(r, 'back', 'the list entry rewritten with its state is still the list entry');
});

test('an older pair of the same page is not this one: Back onto it is not "forward"', () => {
  const b = browser('#/packets');
  const sh = b.SH.create('sheet', b.win);
  sh.open('#/packets/aaa', null);
  b.h.back(); b.flush(() => sh.reached());
  // A link inside the page to another list address, then a new open.
  b.h.pushState(null, '', '#/packets?other');
  sh.reset(); // that link mounted the page again
  sh.open('#/packets/bbb', null);
  const seen = [];
  b.h.back(); b.flush(() => seen.push(sh.reached()));   // to #/packets?other
  b.h.back(); b.flush(() => seen.push(sh.reached()));   // to #/packets (aaa's list entry)
  b.h.forward(); b.flush(() => seen.push(sh.reached())); // to #/packets?other again
  assert.deepStrictEqual(seen, ['back', null, null]);
});

test('two helpers (packets, channels) keep their own keys', () => {
  const b = browser('#/channels');
  const a = b.SH.create('packetsSheet', b.win);
  const c = b.SH.create('channelView', b.win);
  c.open('#/channels/x', null);
  assert.strictEqual(a.owns(), false);
  assert.strictEqual(c.owns(), true);
  assert.strictEqual(a.close(), false);
});

test('a Back that never lands (no popstate) does not block a later open', () => {
  const b = browser('#/channels');
  const sh = b.SH.create('channelView', b.win);
  sh.open('#/channels/x', null);
  assert.strictEqual(sh.close(), true);
  // The browser never traverses (no flush): a new open starts afresh.
  sh.open('#/channels/y', null);
  assert.strictEqual(sh.close(), true);
  assert.strictEqual(b.h.backs, 2, 'the second close goes Back too');
});

test('a Back that lands on the same address (popstate, no hashchange) lets a later close go Back', () => {
  const b = browser('#/channels');
  const sh = b.SH.create('channelView', b.win);
  sh.open('#/channels', null);   // the view entry rewritten to the list address
  sh.close();
  b.flush();
  b.h.forward(); b.flush();
  assert.strictEqual(sh.close(), true);
  assert.strictEqual(b.h.backs, 2);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
