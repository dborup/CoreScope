'use strict';
// assets/nav-status.js: the LIVE/OFFLINE dot in the top menu. One /api/health request at
// load, one a minute while the tab is visible, none while it is hidden.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'assets/nav-status.js'), 'utf8');

function fixture({ hidden = false, withDot = true } = {}) {
  const calls = [];        // every fetch: { url, options, resolve, reject }
  const intervals = [];    // every setInterval: { fn, ms }
  const listeners = {};
  const classes = new Set();
  const dot = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } } };
  const txt = { textContent: 'Forbinder…', style: {} };
  const document = {
    hidden,
    getElementById: id => !withDot ? null : id === 'api-dot' ? dot : id === 'api-status-text' ? txt : null,
    addEventListener: (event, fn) => { listeners[event] = fn; }
  };
  const fetch = (url, options) => new Promise((resolve, reject) => { calls.push({ url, options, resolve, reject }); });
  vm.runInContext(source, vm.createContext({ document, fetch, setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; } }));
  // Lets the then/catch of an answered request run.
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { calls, intervals, listeners, classes, txt, document, settle };
}

(async function () {
  // At load: one request, not cached. An ok answer shows LIVE.
  const page = fixture();
  assert.equal(page.calls.length, 1, 'one request at load');
  assert.equal(page.calls[0].url, '/api/health');
  assert.deepEqual({ ...page.calls[0].options }, { cache: 'no-store' });
  assert.equal(page.txt.textContent, 'Forbinder…', 'nothing shown before the answer');
  page.calls[0].resolve({ ok: true });
  await page.settle();
  assert.equal(page.txt.textContent, 'LIVE');
  assert.equal(page.txt.style.color, 'var(--accent)');
  assert.equal(page.classes.has('offline'), false);

  // One timer, once a minute. An error answer shows OFFLINE, a failed request too, and the
  // next ok answer brings LIVE back.
  assert.deepEqual(page.intervals.map(i => i.ms), [60000], 'one timer, once a minute');
  page.intervals[0].fn();
  assert.equal(page.calls.length, 2, 'the timer asks again');
  page.calls[1].resolve({ ok: false });
  await page.settle();
  assert.equal(page.txt.textContent, 'OFFLINE');
  assert.equal(page.txt.style.color, 'var(--danger)');
  assert.equal(page.classes.has('offline'), true);
  page.intervals[0].fn();
  page.calls[2].resolve({ ok: true });
  await page.settle();
  assert.equal(page.txt.textContent, 'LIVE');
  assert.equal(page.classes.has('offline'), false);
  page.intervals[0].fn();
  page.calls[3].reject(new Error('network'));
  await page.settle();
  assert.equal(page.txt.textContent, 'OFFLINE');
  assert.equal(page.classes.has('offline'), true);

  // A hidden tab asks nothing: not on the timer, and not when it becomes hidden.
  page.document.hidden = true;
  page.intervals[0].fn();
  page.listeners.visibilitychange();
  assert.equal(page.calls.length, 4, 'no request while the tab is hidden');
  // Back in view: one request at once.
  page.document.hidden = false;
  page.listeners.visibilitychange();
  assert.equal(page.calls.length, 5, 'one request when the tab is shown again');

  // Loaded in a hidden tab: no request until it is shown.
  const background = fixture({ hidden: true });
  assert.equal(background.calls.length, 0, 'no request at load in a hidden tab');
  assert.equal(background.txt.textContent, 'Forbinder…');
  background.document.hidden = false;
  background.listeners.visibilitychange();
  assert.equal(background.calls.length, 1);

  // A page without the dot: the script does nothing at all.
  const bare = fixture({ withDot: false });
  assert.equal(bare.calls.length, 0);
  assert.equal(bare.intervals.length, 0);
  assert.deepEqual(Object.keys(bare.listeners), []);

  console.log('PASS: LIVE/OFFLINE dot: one request at load, once a minute, none while hidden, error and failure show OFFLINE, recovery shows LIVE');
}()).catch(error => { console.error(error); process.exitCode = 1; });
