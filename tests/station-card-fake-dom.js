/* tests/station-card-fake-dom.js — the small fake DOM of the #1306 station
 * card unit tests (test-1306-station-card.js, test-1306-owner-edit.js,
 * test-1306-completeness-meter.js): enough
 * for createElement(NS), attributes, text, events and a modal <dialog>.
 * innerHTML throws, so a builder that uses it fails loudly. The document
 * itself takes listeners (an open menu's outside-click), and fire() lets an
 * event bubble to it like the browser's.
 */
'use strict';

class Node {
  constructor(tag, ns) {
    this.tagName = String(tag).toUpperCase();
    this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.hidden = false;
    this._text = '';
    this.parentNode = null;
    this.style = {};
    const self = this;
    this.classList = {
      add: (...c) => { const s = new Set(self.className.split(' ').filter(Boolean)); c.forEach((x) => s.add(x)); self.className = [...s].join(' '); },
      remove: (...c) => { self.className = self.className.split(' ').filter((x) => x && !c.includes(x)).join(' '); },
      contains: (c) => self.className.split(' ').includes(c),
      toggle: (c, on) => { if (on === undefined) on = !self.classList.contains(c); if (on) self.classList.add(c); else self.classList.remove(c); return on; },
    };
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get firstChild() { return this.children[0] || null; }
  get childNodes() { return this.children; }
  get textContent() { return this.tagName === '#TEXT' ? this._text : this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; if (v !== '' && v != null) { const t = new Node('#text'); t._text = String(v); t.parentNode = this; this.children.push(t); } }
  set innerHTML(v) { throw new Error('innerHTML used: ' + v); }
  get innerHTML() { throw new Error('innerHTML read'); }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  fire(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(Object.assign({ type: t, target: this, preventDefault() {} }, ev || {}))); }
  // dispatch is a bubbling event: this node, its ancestors, then the
  // document, until a listener calls stopPropagation.
  dispatch(t, ev) {
    let stopped = false, prevented = false;
    const e = Object.assign({ type: t, target: this, stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } }, ev || {});
    for (let n = this; n && !stopped; n = n.parentNode) (n.listeners[t] || []).slice().forEach((fn) => fn(e));
    if (!stopped && this.ownerDocument) (this.ownerDocument.listeners[t] || []).slice().forEach((fn) => fn(e));
    return { stopped, prevented };
  }
  click() { return this.dispatch('click'); }
  showModal() { this.open = true; this.attrs.open = ''; }
  close() { this.open = false; delete this.attrs.open; this.fire('close'); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
}
function fakeDom() {
  const doc = {
    listeners: {},
    activeElement: null,
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); },
    count(t) { return (this.listeners[t] || []).length; },
  };
  const make = (n) => { n.ownerDocument = doc; return n; };
  doc.createElement = (t) => make(new Node(t));
  doc.createElementNS = (ns, t) => make(new Node(t, ns));
  doc.createTextNode = (t) => { const n = make(new Node('#text')); n._text = String(t); return n; };
  return doc;
}

module.exports = { Node, fakeDom };
