/* test-table-focus.js — unit tests for public/table-focus.js (#1632)
 *
 * The real file runs in a vm.createContext sandbox with a small fake DOM:
 * just the element calls TableFocus makes (closest, contains,
 * querySelectorAll of the focusable selector, cells, sectionRowIndex,
 * tabIndex, getClientRects, focus).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function eq(a, b, m) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((m || 'not equal') + `: ${sa} !== ${sb}`);
}

// ── fake DOM ────────────────────────────────────────────────────────────
class El {
  constructor(tag, attrs, kids) {
    this.tagName = tag.toUpperCase();
    this.attrs = Object.assign({}, attrs);
    this.children = [];
    this.parentNode = null;
    this.hidden = !!this.attrs.hidden; // no client rects
    delete this.attrs.hidden;
    (kids || []).forEach(k => this.append(k));
  }
  append(k) { k.parentNode = this; this.children.push(k); return this; }
  get parentElement() { return this.parentNode; }
  getAttribute(n) { return n in this.attrs ? String(this.attrs[n]) : null; }
  hasAttribute(n) { return n in this.attrs; }
  get tabIndex() {
    if (this.hasAttribute('tabindex')) return Number(this.attrs.tabindex);
    return /^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY)$/.test(this.tagName) ? 0 : -1;
  }
  get cells() { return this.children.filter(c => c.tagName === 'TD' || c.tagName === 'TH'); }
  get sectionRowIndex() { return this.parentNode.children.indexOf(this); }
  getClientRects() {
    for (let e = this; e; e = e.parentNode) if (e.hidden) return [];
    return [{}];
  }
  contains(o) { for (let e = o; e; e = e.parentNode) if (e === this) return true; return false; }
  // The selectors table-focus.js uses: "tag", "tag[attr]", "details:not([open])",
  // lists of them, "summary".
  matches(sel) {
    return sel.split(',').some(s => {
      s = s.trim();
      const m = s.match(/^([a-z]+)(?:\[([a-z-]+)\])?(?::not\(\[([a-z-]+)\]\))?$/);
      if (!m) throw new Error('fake DOM: unsupported selector ' + s);
      return this.tagName === m[1].toUpperCase() && (!m[2] || this.hasAttribute(m[2])) && (!m[3] || !this.hasAttribute(m[3]));
    });
  }
  closest(sel) { for (let e = this; e && e instanceof El; e = e.parentNode) if (e.matches(sel)) return e; return null; }
  descendants() { const out = []; const walk = (e) => e.children.forEach(c => { out.push(c); walk(c); }); walk(this); return out; }
  querySelectorAll(sel) {
    if (!sel.startsWith('a[href]')) throw new Error('fake DOM: unsupported querySelectorAll ' + sel);
    return this.descendants().filter(e => {
      const t = e.tagName;
      if (t === 'A') return e.hasAttribute('href');
      if (/^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(t)) return !e.hasAttribute('disabled');
      if (t === 'SUMMARY') return true;
      return e.hasAttribute('tabindex') && e.attrs.tabindex !== -1 && e.attrs.tabindex !== '-1';
    });
  }
  focus(opts) { ctx.document.activeElement = this; this.lastFocusOpts = opts; }
}
const h = (tag, attrs, ...kids) => new El(tag, attrs, kids);

const ctx = { document: { activeElement: null }, console };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'table-focus.js'), 'utf8'), ctx);
const T = ctx.TableFocus;

// A table: a header row (a sortable th, a th with a "+N hidden" button) and
// two observer rows (a score, a compare box, a hidden control).
function table() {
  const pill = h('button', { class: 'col-hidden-pill' });
  const head = h('tr', {}, h('th', { tabindex: 0 }), h('th', {}, pill));
  const rows = ['a', 'b'].map(id => h('tr', { tabindex: 0, 'data-id': id },
    h('td', {}),
    h('td', {}, h('span', { tabindex: 0, 'data-action': 'score' })),
    h('td', {}, h('button', { hidden: true }), h('input', { type: 'checkbox' }))));
  const t = h('table', {}, h('thead', {}, head), h('tbody', {}, ...rows));
  return { t, head, rows, pill };
}
const keyOf = tr => (tr.parentNode.tagName === 'THEAD' ? '' : tr.getAttribute('data-id'));

console.log('\n=== table-focus.js ===');

test('focus outside the table: no snapshot', () => {
  const { t } = table();
  ctx.document.activeElement = h('button', {});
  eq(T.capture(t, keyOf), null);
  ctx.document.activeElement = t;
  eq(T.capture(t, keyOf), null, 'the table itself is not a row');
});

test('a row: its key and place, no cell', () => {
  const { t, rows } = table();
  ctx.document.activeElement = rows[1];
  eq(T.capture(t, keyOf), { key: 'b', section: 'tbody', row: 1, cell: -1, control: -1 });
});

test('a control: its cell, and its place among the visible controls', () => {
  const { t, rows } = table();
  ctx.document.activeElement = rows[0].cells[2].children[1]; // the box, after a hidden button
  eq(T.capture(t, keyOf), { key: 'a', section: 'tbody', row: 0, cell: 2, control: 0 });
});

test('a sortable header and the +N button in a header cell', () => {
  const { t, head, pill } = table();
  ctx.document.activeElement = head.cells[0];
  eq(T.capture(t, keyOf), { key: '', section: 'thead', row: 0, cell: 0, control: -1 });
  ctx.document.activeElement = pill;
  eq(T.capture(t, keyOf), { key: '', section: 'thead', row: 0, cell: 1, control: 0 });
});

test('from: a control given in place of the focused element (a pill whose popover has the focus, #1608)', () => {
  const { t, rows } = table();
  ctx.document.activeElement = h('button', {}); // in the popover, outside the table
  eq(T.capture(t, keyOf, 'tr', rows[0].cells[2].children[1]), { key: 'a', section: 'tbody', row: 0, cell: 2, control: 0 });
  eq(T.capture(t, keyOf, 'tr', h('button', {})), null, 'a control outside the table is no snapshot either');
});

test('a row keyOf turns down: no snapshot', () => {
  const { t, rows } = table();
  ctx.document.activeElement = rows[0];
  eq(T.capture(t, () => null), null);
});

test('rowSelector picks the row (Packets: tr[data-hash])', () => {
  const inner = h('tr', {}, h('td', {}, h('button', {})));
  const outer = h('tr', { 'data-hash': 'x' }, h('td', {}, h('table', {}, h('tbody', {}, inner))));
  const t = h('table', {}, h('tbody', {}, outer));
  ctx.document.activeElement = inner.cells[0].children[0];
  const f = T.capture(t, tr => tr.getAttribute('data-hash'), 'tr[data-hash]');
  eq(f && f.key, 'x');
});

test('target in the redrawn table: the same control, cell or row', () => {
  const before = table();
  ctx.document.activeElement = before.rows[1].cells[1].children[0];
  const f = T.capture(before.t, keyOf);
  const after = table();
  const el = T.target(after.rows[1], f);
  if (el !== after.rows[1].cells[1].children[0]) throw new Error('not the same score');
  ctx.document.activeElement = before.head.cells[0];
  const g = T.capture(before.t, keyOf);
  if (T.target(after.head, g) !== after.head.cells[0]) throw new Error('not the same header');
  ctx.document.activeElement = before.pill;
  const p = T.capture(before.t, keyOf);
  if (T.target(after.head, p) !== after.pill) throw new Error('not the new +N button');
});

test('target falls back: a gone control gives the row; a header row with nothing gives null', () => {
  const { rows, head } = table();
  rows[0].cells[1].children[0].hidden = true;
  if (T.target(rows[0], { cell: 1, control: 0 }) !== rows[0]) throw new Error('not the row');
  head.cells[1].children = [];
  eq(T.target(head, { cell: 1, control: 0 }), null, 'a header row takes no focus');
  eq(T.target(null, { cell: -1, control: -1 }), null);
});

// #1662: closing the slide-over after a redraw that dropped its row.
test('target with rows: a gone row gives the row now in its place, else the last', () => {
  const { rows } = table();
  const third = h('tr', { tabindex: 0, 'data-id': 'c' }, h('td', {}));
  rows[1].parentNode.append(third);
  const all = rows[0].parentNode.children;
  eq(T.target(null, { row: 1, cell: -1, control: -1 }, all) === rows[1], true, 'the row in its place');
  eq(T.target(null, { row: 7, cell: -1, control: -1 }, all) === third, true, 'the last row');
  // The same control in the stand-in row, as for the row itself.
  eq(T.target(null, { row: 0, cell: 2, control: 0 }, all) === rows[0].cells[2].children[1], true, 'its compare box');
  eq(T.target(null, { row: 0, cell: -1, control: -1 }, []), null, 'no rows');
  eq(T.target(null, { row: 0, cell: -1, control: -1 }), null, 'no rows given');
  eq(T.target(rows[1], { row: 0, cell: -1, control: -1 }, all) === rows[1], true, 'a found row wins over its place');
});

test('target with rows: a row that takes no focus (a spacer) gives the nearest before it', () => {
  const { rows } = table();
  const body = rows[0].parentNode;
  body.append(h('tr', { id: 'vscroll-bottom' }, h('td', { colspan: 9 })));
  eq(T.target(null, { row: 2, cell: -1, control: -1 }, body.children) === rows[1], true, 'the row before the spacer');
  const empty = h('tbody', {}, h('tr', {}, h('td', {})));
  eq(T.target(null, { row: 0, cell: -1, control: -1 }, empty.children), null, '"No nodes found" takes no focus');
});

test('focus does not scroll', () => {
  const { rows } = table();
  T.focus(rows[0]);
  if (ctx.document.activeElement !== rows[0]) throw new Error('not focused');
  eq(rows[0].lastFocusOpts, { preventScroll: true });
  T.focus(null); // no-op
});

test('focusables: hidden and disabled controls are skipped', () => {
  const box = h('input', {});
  const td = h('td', {}, h('button', { disabled: '' }), h('a', {}), h('a', { href: '#' }), h('span', { tabindex: -1 }), box);
  eq(T.focusables(td).map(e => e.tagName), ['A', 'INPUT']);
});

// #1644: a key pressed on a control inside a clickable row belongs to the
// control. A key event's target is the element that has the focus.
test('rowKey: the row itself has the key; a control in the row keeps its key', () => {
  const { rows } = table();
  const row = rows[0];
  const score = row.cells[1].children[0];
  const box = row.cells[2].children[1];
  eq(T.rowKey({ target: row }, row), true, 'the row');
  eq(T.rowKey({ target: box }, row), false, 'the compare box');
  eq(T.rowKey({ target: score }, row), false, 'a [tabindex] span (the score)');
  eq(T.rowKey({ target: row.cells[0] }, row), true, 'a plain cell is no control');
});

test('rowKey: a link or button in the row, and a target outside the row', () => {
  const link = h('a', { href: '#/x' });
  const span = h('span', {});
  const btn = h('button', {}, span);
  const row = h('tr', { tabindex: 0 }, h('td', {}, link), h('td', {}, btn));
  eq(T.rowKey({ target: link }, row), false, 'a link');
  eq(T.rowKey({ target: span }, row), false, 'inside a button');
  eq(T.rowKey({ target: rows2()[1] }, row), false, 'another row');
  const cell = h('td', { tabindex: -1 });
  eq(T.rowKey({ target: cell }, h('tr', { tabindex: 0 }, cell)), false, 'focused by script (tabindex -1)');
  eq(T.rowKey({ target: row }, null), false, 'no row');
  eq(T.rowKey(null, row), false, 'no event');
  function rows2() { return table().rows; }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
