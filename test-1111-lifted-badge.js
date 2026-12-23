#!/usr/bin/env node
/* #1111 M3 — the "Lifted conditions now" badge (public/propagation-badge.js):
 * unit tests against the real production file in vm contexts (no copies).
 *
 * Covers:
 *   1. view(): shown only for state "lifted" with lifted true; the text,
 *      the short text and the label from hubEdges; every other answer
 *      (normal, unknown, missing or crafted fields, null) hides it;
 *   2. mount() with a fake DOM and clock: one link to the tab's last 24
 *      hours, hidden until an answer says lifted; one request per POLL_MS
 *      shared by every mounted badge; none while the page is hidden; one
 *      when it becomes visible with an old answer; a failed request or a
 *      non-OK answer hides it; lifted -> normal hides it;
 *   3. teardown: destroy() removes the element, its listener and its
 *      timer; a badge whose element left the document (Map replaces its
 *      page) stops by itself without a request;
 *   4. wiring and styles: the script tag in index.html before map.js and
 *      live.js, the eslint global, mount and destroy on Map and Live,
 *      the CSS (the [hidden] rule, 44 px, colours only through
 *      variables, --prop-lifted), the customizer's description of
 *      --prop-lifted; no HTML strings in the module.
 *
 * Usage: node test-1111-lifted-badge.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeDoc, makeClock, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const SRC = read('public/propagation-badge.js');
const B = loadPublic('propagation-badge.js').PropagationBadge;

const LIFTED = { lifted: true, state: 'lifted', windowMinutes: 60, packets: 42, hubEdges: 12,
  thresholds: { minPackets: 10, minHubEdges: 5, hubDrop: 2, slotMinutes: 10, staleMinutes: 15 }, evaluatedAt: '2026-12-22T12:00:00Z' };
const MIN = 60000;

// ---- 1. view ----

test('view: lifted shows the long links (Yh) and links to the tab', () => {
  const v = B.view(LIFTED);
  eq(v.text, 'Lifted conditions · 12 long links');
  eq(v.shortText, 'Lifted · 12 links');
  assert.ok(/^Lifted conditions now: 12 long links in the last hour\./.test(v.label), v.label);
  eq(v.count, 12);
  eq(B.HREF, '#/analytics?tab=propagation&pwin=24h');
  eq(B.URL, '/api/analytics/propagation/now');
  eq(B.POLL_MS, 10 * MIN);
  eq(B.view(Object.assign({}, LIFTED, { hubEdges: 1 })).text, 'Lifted conditions · 1 long link');
});

test('view: normal, unknown, failures and crafted answers hide it', () => {
  const bad = [null, undefined, {}, 'lifted', Object.assign({}, LIFTED, { state: 'normal', lifted: false }),
    Object.assign({}, LIFTED, { state: 'unknown', lifted: false }), Object.assign({}, LIFTED, { lifted: false }),
    Object.assign({}, LIFTED, { state: 'normal' }), Object.assign({}, LIFTED, { lifted: 'true' }),
    Object.assign({}, LIFTED, { state: 'LIFTED' }), Object.assign({}, LIFTED, { hubEdges: -1 }),
    Object.assign({}, LIFTED, { hubEdges: 'x' }), Object.assign({}, LIFTED, { hubEdges: Infinity })];
  for (const r of bad) eq(B.view(r), null, JSON.stringify(r));
  eq(B.view(Object.assign({}, LIFTED, { hubEdges: '7' })).count, 7, 'a numeric string is cast at the boundary');
  eq(B.view(Object.assign({}, LIFTED, { hubEdges: 7.9 })).count, 7);
});

// ---- 2./3. mount ----

// env is a fake page: document, clock, a fetch that counts and answers
// with env.answer (a JSON value, 'fail' to reject, or { status } for a
// non-OK response).
function env() {
  const doc = makeDoc();
  const clock = makeClock();
  const e = { doc, clock, calls: [], answer: LIFTED };
  e.opts = (o) => Object.assign({ document: doc, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
    fetch: (url, init) => {
      e.calls.push({ url, init, at: clock.now() });
      const a = e.answer;
      if (a === 'fail') return Promise.reject(new Error('offline'));
      if (a && a.status) return Promise.resolve({ ok: false, status: a.status, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve(a) });
    } }, o || {});
  e.host = () => { const h = doc.createElement('div'); doc.body.appendChild(h); return h; };
  e.run = async (ms) => { clock.advance(ms); await flush(); await flush(); };
  e.setHidden = async (x) => { doc.hidden = x; doc.fire('visibilitychange'); await flush(); await flush(); };
  return e;
}
const visible = (el) => !el.hidden;

test('mount: one link, hidden until the answer, then the text and label; class per page', async () => {
  B._reset();
  const e = env();
  const host = e.host();
  const m = B.mount(host, e.opts({ variant: 'map' }));
  eq(host.children.length, 1);
  const a = host.children[0];
  eq(a.tagName, 'A');
  eq(a.href, '#/analytics?tab=propagation&pwin=24h');
  eq(a.className, 'prop-badge prop-badge--map');
  assert.ok(a.hidden, 'hidden before the answer');
  await flush(); await flush();
  eq(e.calls.length, 1);
  eq(e.calls[0].url, '/api/analytics/propagation/now');
  eq(e.calls[0].init.cache, 'no-store');
  assert.ok(visible(a), 'shown for lifted');
  eq(a.find('prop-badge-text')[0].textContent, 'Lifted conditions · 12 long links');
  eq(a.find('prop-badge-short')[0].textContent, 'Lifted · 12 links');
  eq(a.find('prop-badge-short')[0].getAttribute('aria-hidden'), 'true');
  assert.ok(/12 long links/.test(a.getAttribute('aria-label')));
  m.destroy();
});

test('mount: one request per 10 minutes, shared by Map and Live; none while hidden; one on return', async () => {
  B._reset();
  const e = env();
  const map = B.mount(e.host(), e.opts({ variant: 'map' }));
  await flush(); await flush();
  eq(e.calls.length, 1);
  await e.run(4 * MIN);
  // Map hands over to Live within the 10 minutes: Live shows the same answer, no request
  map.destroy();
  const live = B.mount(e.host(), e.opts({ variant: 'live' }));
  await flush(); await flush();
  eq(e.calls.length, 1, 'Live reuses the answer');
  assert.ok(visible(live.el));
  await e.run(6 * MIN - 1);
  eq(e.calls.length, 1, 'not before 10 minutes');
  await e.run(1);
  eq(e.calls.length, 2, 'at 10 minutes after the first');
  eq(e.calls[1].at - e.calls[0].at, 10 * MIN);
  // two badges at once still ask once
  const other = B.mount(e.host(), e.opts({ variant: 'map' }));
  await e.run(10 * MIN);
  eq(e.calls.length, 3, 'two mounted badges ask once per poll');
  other.destroy();
  // hidden: nothing, however long
  await e.setHidden(true);
  eq(e.clock.pending(), 0, 'no timer while hidden');
  await e.run(45 * MIN);
  eq(e.calls.length, 3, 'none while hidden');
  await e.setHidden(false);
  eq(e.calls.length, 4, 'one on becoming visible with an old answer');
  // visible again soon after: the answer is fresh, no request
  await e.setHidden(true);
  await e.run(2 * MIN);
  await e.setHidden(false);
  eq(e.calls.length, 4, 'a fresh answer is reused');
  await e.run(8 * MIN);
  eq(e.calls.length, 5, 'then every 10 minutes');
  live.destroy();
});

test('mount: lifted -> normal hides; a failing or non-OK request hides; it comes back', async () => {
  B._reset();
  const e = env();
  const m = B.mount(e.host(), e.opts({ variant: 'live' }));
  await flush(); await flush();
  assert.ok(visible(m.el));
  e.answer = Object.assign({}, LIFTED, { state: 'normal', lifted: false });
  await e.run(10 * MIN);
  assert.ok(m.el.hidden, 'normal hides');
  e.answer = LIFTED;
  await e.run(10 * MIN);
  assert.ok(visible(m.el));
  e.answer = 'fail';
  await e.run(10 * MIN);
  assert.ok(m.el.hidden, 'a failed request hides');
  e.answer = LIFTED;
  await e.run(10 * MIN);
  assert.ok(visible(m.el));
  e.answer = { status: 503 };
  await e.run(10 * MIN);
  assert.ok(m.el.hidden, 'a non-OK answer hides');
  e.answer = Object.assign({}, LIFTED, { state: 'unknown', lifted: false });
  await e.run(10 * MIN);
  assert.ok(m.el.hidden, 'unknown hides');
  eq(e.calls.length, 7, 'the first and one per poll, failures included (no retry storm)');
  m.destroy();
});

test('teardown: destroy removes the element, listener and timer; a detached badge stops by itself', async () => {
  B._reset();
  const e = env();
  const host = e.host();
  const m = B.mount(host, e.opts());
  await flush(); await flush();
  eq(e.doc.count('visibilitychange'), 1);
  assert.ok(e.clock.pending() === 1, 'one timer');
  m.destroy();
  eq(host.children.length, 0);
  eq(e.doc.count('visibilitychange'), 0);
  eq(e.clock.pending(), 0);
  m.destroy(); // twice is harmless
  await e.run(60 * MIN);
  eq(e.calls.length, 1, 'nothing after destroy');

  // A page that is replaced without destroy(): the badge ends by itself
  B._reset();
  const f = env();
  const n = B.mount(f.host(), f.opts({ variant: 'map' }));
  await flush(); await flush();
  eq(f.calls.length, 1);
  n.el.isConnected = false; // the page's innerHTML was replaced
  await f.run(10 * MIN);
  eq(f.calls.length, 1, 'a detached badge does not ask');
  eq(f.doc.count('visibilitychange'), 0, 'and drops its listener');
  eq(f.clock.pending(), 0, 'and its timer');
  await f.setHidden(true);
  await f.setHidden(false);
  eq(f.calls.length, 1);
});

test('a request in flight is shared, and a badge mounted meanwhile waits for it', async () => {
  B._reset();
  const e = env();
  let release;
  const opts = e.opts({ fetch: (u) => { e.calls.push({ url: u }); return new Promise((r) => { release = () => r({ ok: true, json: () => Promise.resolve(LIFTED) }); }); } });
  const a = B.mount(e.host(), opts);
  const b = B.mount(e.host(), opts);
  await flush();
  eq(e.calls.length, 1, 'one request for two badges');
  assert.ok(a.el.hidden && b.el.hidden);
  release();
  await flush(); await flush(); await flush();
  assert.ok(visible(a.el) && visible(b.el), 'both show the answer');
  a.destroy(); b.destroy();
});

test('a request that never answers counts as failed: Map and Live hide, and polling goes on', async () => {
  B._reset();
  const e = env();
  const ok = e.opts();
  let hang = false;
  const signals = [];
  const opts = Object.assign({}, ok, { fetch: (u, init) => { const r = ok.fetch(u, init); signals.push(init.signal); return hang ? new Promise(() => {}) : r; } });
  const map = B.mount(e.host(), opts);
  await flush(); await flush();
  assert.ok(visible(map.el));
  eq(e.clock.pending(), 1, 'the time limit is gone with the answer');
  hang = true;
  await e.run(10 * MIN);
  eq(e.calls.length, 2);
  const live = B.mount(e.host(), opts);
  await e.run(B.TIMEOUT_MS - 1);
  assert.ok(visible(map.el), 'the last answer stays while the next may come');
  await e.run(1);
  assert.ok(map.el.hidden && live.el.hidden, 'both hide at the time limit');
  assert.ok(signals[1].aborted && !signals[0].aborted, 'the request is given up');
  hang = false;
  await e.run(10 * MIN - B.TIMEOUT_MS);
  eq(e.calls.length, 3, 'the next poll is 10 minutes after the hung one');
  assert.ok(visible(map.el) && visible(live.el));
  map.destroy(); live.destroy();
});

test('back after more than two polls: the old answer is hidden until the new one comes', async () => {
  for (const [away, shown] of [[19 * MIN, true], [20 * MIN, false]]) {
    B._reset();
    const e = env();
    const ok = e.opts();
    let hang = false;
    const m = B.mount(e.host(), Object.assign({}, ok, { fetch: (u, i) => { const r = ok.fetch(u, i); return hang ? new Promise(() => {}) : r; } }));
    await flush(); await flush();
    await e.setHidden(true);
    await e.run(away);
    hang = true;
    await e.setHidden(false);
    eq(visible(m.el), shown, away / MIN + ' minutes away');
    m.destroy();
  }
});

test('the computer slept, or the clock was set back: an old answer goes within a minute, with one request', async () => {
  for (const [name, jump] of [['slept 10 hours', 600 * MIN], ['clock set back 1 hour', -60 * MIN]]) {
    B._reset();
    const e = env();
    let skew = 0, hang = false;
    const ok = e.opts();
    const m = B.mount(e.host(), Object.assign({}, ok, { now: () => e.clock.now() + skew,
      fetch: (u, i) => { const r = ok.fetch(u, i); return hang ? new Promise(() => {}) : r; } }));
    await flush(); await flush();
    await e.run(2 * MIN);
    assert.ok(visible(m.el));
    skew = jump; // the time moved, the timers did not, and the page saw no event
    hang = true;
    await e.run(MIN);
    eq(e.calls.length, 2, name + ': one new request');
    assert.ok(m.el.hidden, name + ': the old answer is gone while the new one is awaited');
    hang = false;
    await e.run(B.TIMEOUT_MS);
    await e.run(10 * MIN - B.TIMEOUT_MS);
    eq(e.calls.length, 3, name + ': polling goes on every 10 minutes');
    assert.ok(visible(m.el), name + ': shown again');
    m.destroy();
  }
});

// ---- 4. wiring and styles ----

test('wiring: index.html, eslint, mount and destroy on Map and Live', () => {
  const html = read('public/index.html');
  const at = (f) => html.indexOf('<script src="' + f + '?v=__BUST__"');
  assert.ok(at('propagation-badge.js') > 0, 'script tag with __BUST__');
  assert.ok(at('propagation-badge.js') < at('map.js') && at('propagation-badge.js') < at('live.js'), 'loaded before map.js and live.js');
  eq(JSON.parse(read('.eslintrc.json')).globals.PropagationBadge, 'readonly');
  const map = read('public/map.js');
  eq((map.match(/PropagationBadge/g) || []).length, 2, 'map.js: one mount line');
  assert.ok(/if \(liftedBadge\) liftedBadge\.destroy\(\);\s+liftedBadge = null;/.test(map), 'map destroy');
  assert.ok(/if \(window\.PropagationBadge\) liftedBadge = PropagationBadge\.mount\(document\.getElementById\('map-wrap'\), \{ variant: 'map' \}\);/.test(map));
  const live = read('public/live.js');
  assert.ok(/liftedBadge = PropagationBadge\.mount\(document\.getElementById\('liveHeader'\), \{ variant: 'live' \}\)/.test(live), 'live mount');
  assert.ok(/if \(liftedBadge\) \{ liftedBadge\.destroy\(\); liftedBadge = null; \}/.test(live), 'live destroy');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(SRC), 'no HTML strings in the module');
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/WebSocket|onmessage|addEventListener\('message'/.test(code), 'nothing reacts to WebSocket traffic');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(code), 'no HTML strings (code)');
});

test('styles: [hidden] wins, 44 px, colours only through variables, placed per page', () => {
  const css = read('public/style.css'), liveCss = read('public/live.css');
  const block = (src, from) => { const i = src.indexOf(from); assert.ok(i >= 0, from); return src.slice(i, src.indexOf('\n}\n', i) + 2); };
  const base = block(css, '.prop-badge {');
  assert.ok(/min-height: var\(--tap-target-min, 44px\)/.test(base), '44 px');
  assert.ok(/var\(--prop-lifted\)/.test(base));
  assert.ok(/\.prop-badge\[hidden\] \{ display: none; \}/.test(css), '[hidden] beats display:inline-flex');
  const span = (src, from, to) => { const i = src.indexOf(from), j = src.indexOf(to, i); assert.ok(i >= 0 && j > i, from); return src.slice(i, j + to.length); };
  const all = span(css, '/* #1111 M3: "Lifted conditions now"', '.prop-badge--map .prop-badge-short { display: inline; }\n}') +
    span(liveCss, '/* #1111 M3:', '.prop-badge--live { display: none; }');
  const rules = all.replace(/\/\*[\s\S]*?\*\//g, '').replace(/#map-wrap/g, '');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(rules), 'no literal colours');
  assert.ok(/\.prop-badge--map \{[^}]*position: absolute;[^}]*z-index: 999;/.test(css), 'map: absolute, under the panels (1000)');
  assert.ok(/\.has-map-popup \.prop-badge--map/.test(css) && /map-profile-hint:not\(\[hidden\]\)\) \.prop-badge--map/.test(css), 'steps aside for a popup and the profile hint');
  assert.ok(/\.prop-badge--live \{[^}]*top: calc\(100% \+ 6px\);[^}]*pointer-events: auto;/.test(liveCss), 'live: under the header, tappable in fullscreen');
  assert.ok(/is-expanded\) \.prop-badge--live \{ display: none; \}/.test(liveCss));
});

test('customizer: --prop-lifted is described as the badge colour too', () => {
  const c = read('public/customize-v2.js');
  assert.ok(/propLifted: '[^']*lifted conditions badge on Map and Live[^']*'/.test(c), 'description');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
