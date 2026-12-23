'use strict';
/* Fakes for the admin console's screen tests (test-admin-console-check.js,
 * test-admin-console-cli.js): a document of elements by id, the console's
 * API by route, the live feed, and helpers to wait for promises.
 *
 * An element keeps what the screens set (hidden, textContent, value,
 * disabled, children, attributes) and runs its listeners on fire(type); the
 * event's preventDefault() sets el.prevented.
 */

function fakeElement(id) {
  const el = {
    id, hidden: true, textContent: '', value: '', disabled: false, children: [], attrs: {}, listeners: {}, prevented: false,
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    replaceChildren(...c) { el.children = c; },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    fire(type) { (el.listeners[type] || []).forEach((f) => f({ preventDefault() { el.prevented = true; } })); },
  };
  return el;
}

function fakeWin() {
  const els = new Map();
  const listeners = {};
  const doc = {
    getElementById(id) { if (!els.has(id)) els.set(id, fakeElement(id)); return els.get(id); },
    createElement(tag) { const e = fakeElement(''); e.tag = tag; return e; },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    // The document's own events (visibilitychange): fire(type) runs them.
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type) { (listeners[type] || []).forEach((f) => f({})); },
  };
  const win = { document: doc };
  win.el = (id) => doc.getElementById(id);
  return win;
}

// routes: 'METHOD /path' → an answer, or fn(body, calls) giving one; 404
// for the rest. api.calls lists every call.
function fakeApi(routes) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    const r = routes[method + ' ' + path];
    const out = typeof r === 'function' ? r(body, calls) : r;
    return out || { status: 404, data: { error: 'not found' } };
  };
  api.calls = calls;
  return api;
}

// The live feed: acquire fails while f.fail; log records the order.
function fakeFeed() {
  const f = {
    acquired: 0, released: 0, fail: false, log: [],
    async acquire() { f.log.push('acquire'); if (f.fail) throw new Error('no feed'); f.acquired++; },
    release() { f.log.push('release'); f.released++; },
    listen() { return () => {}; },
  };
  return f;
}

function deferred() {
  let resolve, reject;
  const p = new Promise((r, j) => { resolve = r; reject = j; });
  return { p, resolve, reject };
}

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

module.exports = { fakeElement, fakeWin, fakeApi, fakeFeed, deferred, settle };
