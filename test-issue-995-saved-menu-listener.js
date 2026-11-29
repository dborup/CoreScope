/* #995 — the Packets saved-filters menu must not leak a `document` click
 * listener per visit. filter-ux.js is loaded in a vm sandbox with a small fake
 * DOM that keeps a real listener registry (dedupes identical fn+type like the
 * browser). Red on master (N setups -> N listeners), green on the fix.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function makeEnv() {
  function Target() { this._l = {}; }
  Target.prototype.addEventListener = function (t, fn) {
    const a = this._l[t] || (this._l[t] = []);
    if (a.indexOf(fn) < 0) a.push(fn);          // DOM: same fn+type is a no-op
  };
  Target.prototype.removeEventListener = function (t, fn) {
    const a = this._l[t]; if (!a) return;
    const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
  };
  Target.prototype.count = function (t) { return (this._l[t] || []).length; };
  // Dispatch with bubbling up the parent chain, ending at document.
  function fire(target, type) {
    const ev = { type, target, _stop: false, stopPropagation() { this._stop = true; }, preventDefault() {} };
    for (let n = target; n && !ev._stop; n = n.parentNode || (n === doc ? null : doc)) {
      (n._l[type] || []).slice().forEach(fn => fn(ev));
      if (n === doc) break;
    }
  }
  function El(tag) {
    Target.call(this);
    this.tagName = tag; this.children = []; this.parentNode = null;
    this.dataset = {}; this.style = {}; this.attrs = {}; this.id = ''; this.className = '';
    this.value = '';
    const self = this;
    this.classList = {
      add(c) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); s.add(c); self.className = [...s].join(' '); },
      remove(c) { self.className = self.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
      toggle(c) { if (self.className.split(/\s+/).includes(c)) this.remove(c); else this.add(c); },
      contains(c) { return self.className.split(/\s+/).includes(c); },
    };
  }
  El.prototype = Object.create(Target.prototype);
  El.prototype.appendChild = function (c) { c.parentNode = this; this.children.push(c); return c; };
  El.prototype.contains = function (n) { for (; n; n = n.parentNode) if (n === this) return true; return false; };
  El.prototype.setAttribute = function (k, v) { this.attrs[k] = v; };
  El.prototype.removeAttribute = function (k) { delete this.attrs[k]; };
  El.prototype.getAttribute = function (k) { return this.attrs[k] == null ? null : this.attrs[k]; };
  El.prototype.closest = function () { return null; };
  El.prototype.querySelectorAll = function () { return []; };
  El.prototype.setSelectionRange = function () {};
  El.prototype.dispatchEvent = function () {};

  const doc = new El('#document');
  doc.body = new El('body');
  doc.createElement = tag => new El(tag);
  doc.querySelectorAll = () => [];
  let byId = {};
  doc.getElementById = id => byId[id] || null;

  // One "Packets visit": a fresh filter input in a fresh wrapper, then init().
  function visit() {
    const wrap = new El('div'); doc.body.appendChild(wrap);
    const input = new El('input'); input.id = 'packetFilterInput';
    wrap.appendChild(input);
    byId = { packetFilterInput: input };
    ctx.window.FilterUX.init();
    const bar = wrap.children.find(c => c.id === 'filterUxBar');
    byId.filterUxBar = bar;
    return {
      wrap, input,
      btn: bar.children.find(c => c.id === 'filterSavedTrigger'),
      menu: bar.children.find(c => c.id === 'filterSavedMenu'),
    };
  }

  const win = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, document: doc, addEventListener() {} };
  const ctx = { window: win, document: doc, console, Event: function () {}, setTimeout, clearTimeout };
  vm.createContext(ctx);
  for (const f of ['public/payload-labels.js', 'public/packet-filter.js', 'public/filter-ux.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, doc, visit, fire };
}

console.log('\n=== #995 saved-filters menu listener leak ===');

test('5 Packets visits leave at most one document click listener', () => {
  const e = makeEnv();
  for (let i = 0; i < 5; i++) e.visit();
  assert(e.doc.count('click') <= 1, 'document click listeners after 5 visits: ' + e.doc.count('click'));
});

test('destroy() removes the document click listener entirely', () => {
  const e = makeEnv();
  e.visit(); e.visit();
  assert(typeof e.ctx.window.FilterUX.destroy === 'function', 'FilterUX.destroy missing');
  e.ctx.window.FilterUX.destroy();
  assert(e.doc.count('click') === 0, 'listeners after destroy: ' + e.doc.count('click'));
  e.ctx.window.FilterUX.destroy(); // idempotent
});

test('visit -> destroy -> visit re-arms outside-click close', () => {
  const e = makeEnv();
  e.visit(); e.ctx.window.FilterUX.destroy();
  const v = e.visit();
  e.fire(v.btn, 'click');
  assert(!v.menu.classList.contains('hidden'), 'menu should open');
  e.fire(e.doc.body, 'click');
  assert(v.menu.classList.contains('hidden'), 'outside click should close after re-visit');
});

test('menu: opens on button, closes on outside click, stays open on inside click', () => {
  const e = makeEnv();
  const v = e.visit();
  assert(v.menu.classList.contains('hidden'), 'starts hidden');
  e.fire(v.btn, 'click');
  assert(!v.menu.classList.contains('hidden'), 'button opens');
  e.fire(v.menu, 'click');
  assert(!v.menu.classList.contains('hidden'), 'inside click keeps it open');
  e.fire(e.doc.body, 'click');
  assert(v.menu.classList.contains('hidden'), 'outside click closes');
  e.fire(v.btn, 'click');
  e.fire(v.btn, 'click');
  assert(v.menu.classList.contains('hidden'), 'button toggles closed');
});

test('after several visits only the CURRENT menu reacts to outside clicks', () => {
  const e = makeEnv();
  const old = e.visit();
  e.fire(old.btn, 'click');                 // old menu open (detached later)
  const cur = e.visit();
  e.fire(cur.btn, 'click');
  assert(!cur.menu.classList.contains('hidden'), 'current open');
  e.fire(e.doc.body, 'click');
  assert(cur.menu.classList.contains('hidden'), 'current closed by outside click');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
