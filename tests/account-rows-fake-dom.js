/* tests/account-rows-fake-dom.js — the small fake DOM of the #1617 account
 * rows unit test (test-1617-account-rows.js): createElement(NS), text,
 * attributes, bubbling events, focus, and querySelector(All) for the
 * selectors account-links.js uses (tag, #id, .class, [attr], [attr=v],
 * [attr="v"], :checked, :not([hidden]) and the descendant combinator).
 * innerHTML throws, so a builder that uses it fails loudly.
 */
'use strict';

const PROPS = { id: 'id', className: 'class', type: 'type', value: 'value', htmlFor: 'for', name: 'name' };

class Node {
  constructor(doc, tag, ns) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.parentNode = null;
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.style = {};
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) {
    if (k === 'hidden') return this.hidden ? '' : null;
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this; this.children.push(c); return c;
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = ref ? this.children.indexOf(ref) : -1;
    c.parentNode = this;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get textContent() { return this.tagName === '#TEXT' ? this._text : this.children.map((c) => c.textContent).join(''); }
  set textContent(v) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    if (v !== '' && v != null) { const t = new Node(this.ownerDocument, '#text'); t._text = String(v); t.parentNode = this; this.children.push(t); }
  }
  set innerHTML(v) { throw new Error('innerHTML used: ' + v); }
  get innerHTML() { throw new Error('innerHTML read'); }
  get isConnected() { for (let n = this; n; n = n.parentNode) if (n === this.ownerDocument.body) return true; return false; }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  closest(sel) { for (let n = this; n && n.tagName !== '#DOC'; n = n.parentNode) if (n.tagName !== '#TEXT' && matches(n, sel)) return n; return null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t, ev) {
    let stopped = false;
    const e = Object.assign({ type: t, target: this, defaultPrevented: false, stopPropagation() { stopped = true; }, preventDefault() { this.defaultPrevented = true; } }, ev || {});
    for (let n = this; n && !stopped; n = n.parentNode) (n.listeners[t] || []).slice().forEach((fn) => fn(e));
    return e;
  }
  // click: as the browser, a click on a checkbox (or its label) flips it
  // and fires change; a submit button submits its form.
  click() {
    if (this.disabled) return;
    const box = this.tagName === 'INPUT' ? this : this.tagName === 'LABEL' ? this.querySelector('input') : null;
    if (box && box.type === 'checkbox' && !box.disabled) { box.checked = !box.checked; this.dispatch('click'); box.dispatch('change'); return; }
    this.dispatch('click');
    if (this.tagName === 'BUTTON' && this.type === 'submit') { const f = this.closest('form'); if (f) f.dispatch('submit'); }
  }
  focus() {
    const doc = this.ownerDocument;
    const was = doc.activeElement;
    if (was && was !== this) { doc.activeElement = doc.body; was.dispatch('blur'); }
    doc.activeElement = this;
  }
  blur() { if (this.ownerDocument.activeElement === this) { this.ownerDocument.activeElement = this.ownerDocument.body; this.dispatch('blur'); } }
  scrollIntoView() {}
  querySelectorAll(sel) {
    const out = [];
    const root = this;
    const groups = String(sel).split(',').map((s) => s.trim());
    (function walk(n) {
      n.children.forEach((c) => {
        if (c.tagName !== '#TEXT' && groups.some((g) => matchesChain(c, g, root))) out.push(c);
        walk(c);
      });
    })(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
Object.keys(PROPS).forEach((p) => {
  Object.defineProperty(Node.prototype, p, {
    get() { return this.attrs[PROPS[p]] || ''; },
    set(v) { this.attrs[PROPS[p]] = String(v); },
  });
});

// ── Selectors ──────────────────────────────────────────────────────────
function parseCompound(s) {
  const parts = [];
  const re = /^(?:([a-zA-Z][a-zA-Z0-9]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=("[^"]*"|[^\]]*))?\]|:checked|:not\(\[([\w-]+)\]\))/;
  let rest = s;
  while (rest) {
    const m = re.exec(rest);
    if (!m) throw new Error('fake DOM: selector not supported: ' + s);
    if (m[1]) parts.push((n) => n.tagName === m[1].toUpperCase());
    else if (m[2]) parts.push((n) => n.id === m[2]);
    else if (m[3]) parts.push((n) => n.className.split(/\s+/).includes(m[3]));
    else if (m[4]) {
      const want = m[5] == null ? null : m[5].replace(/^"|"$/g, '');
      parts.push((n) => { const v = m[4] === 'type' ? n.type : n.getAttribute(m[4]); return want == null ? v !== null && v !== '' || n.hasAttribute(m[4]) : v === want; });
    } else if (m[6]) parts.push((n) => !n.hasAttribute(m[6]));
    else parts.push((n) => !!n.checked);
    rest = rest.slice(m[0].length);
  }
  return (n) => parts.every((f) => f(n));
}
function matches(n, sel) { return String(sel).split(',').some((g) => matchesChain(n, g.trim(), null)); }
// matchesChain: the last compound matches n, each earlier one an ancestor
// (below scope, when given).
function matchesChain(n, sel, scope) {
  const chain = sel.trim().split(/\s+/).map(parseCompound);
  if (!chain[chain.length - 1](n)) return false;
  let i = chain.length - 2;
  for (let p = n.parentNode; p && i >= 0 && p !== scope && p.tagName !== '#DOC'; p = p.parentNode) if (chain[i](p)) i--;
  return i < 0;
}

function fakeDom() {
  const doc = { listeners: {}, tagName: '#DOC' };
  doc.createElement = (t) => new Node(doc, t);
  doc.createElementNS = (ns, t) => new Node(doc, t, ns);
  doc.createTextNode = (t) => { const n = new Node(doc, '#text'); n._text = String(t); return n; };
  doc.body = new Node(doc, 'body');
  doc.body.parentNode = doc;
  doc.children = [doc.body];
  doc.activeElement = doc.body;
  doc.contains = (o) => doc.body.contains(o);
  doc.addEventListener = (t, fn) => { (doc.listeners[t] = doc.listeners[t] || []).push(fn); };
  doc.removeEventListener = (t, fn) => { doc.listeners[t] = (doc.listeners[t] || []).filter((f) => f !== fn); };
  return doc;
}

// visible: no ancestor (or the node) is hidden.
function visible(n) { for (let p = n; p && p.tagName !== '#DOC'; p = p.parentNode) if (p.hidden) return false; return true; }

module.exports = { fakeDom, visible };
