/* test-issue-1778-reach-calculate.js — #1778: the predicted reach panel
 * (public/coverage.js) calculates a change of height, radius or model only
 * when the viewer presses Calculate or Enter, without a browser.
 *
 * The real coverage.js runs in vm.createContext with a fake DOM, a fake
 * clock (setTimeout and Date.now) and a fetch whose answers the test
 * releases one by one, so every request on the wire is counted.
 *
 * Covers:
 *   1. typing "12" slowly and changing three fields and the model sends
 *      nothing, however long one waits; the link holds the new values at
 *      once; Calculate sends one request with them;
 *   2. the button is only active when there is something to calculate,
 *      and a value set back to the calculated one (also one the server
 *      resolved) clears the mark;
 *   3. an empty or invalid field: not active, and the panel names it;
 *   4. Enter in a number field is the button, with the default prevented;
 *   5. while it runs: "Calculating…", no second request, no abort; a
 *      change made meanwhile keeps the mark, and the result is labelled
 *      with the values it was made with;
 *   6. 429 and 503 with Retry-After count down in the button once a second,
 *      with no automatic retry and the live status written once; the timer
 *      stops when the panel closes or the tool is destroyed;
 *   7. the budget sliders stay instant with no request and no mark;
 *   8. a point, a node and a link still calculate at once; a link that
 *      leaves a field to the server is asked even after one that set it;
 *   9. reopening the shown reach after a failed open brings its result
 *      back whole with no request; opening what is already on its way
 *      sends nothing more; a field being typed in keeps its text.
 *
 * Runs via: node test-issue-1778-reach-calculate.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { makeElement } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'coverage.js'), 'utf8');
const PK = 'ab'.repeat(32);

function fakeEl(tag) {
  const e = makeElement(tag);
  e.listeners = {};
  e.addEventListener = (t, fn) => { (e.listeners[t] = e.listeners[t] || []).push(fn); };
  e.removeEventListener = (t, fn) => { e.listeners[t] = (e.listeners[t] || []).filter(f => f !== fn); };
  e.removeChild = (c) => { e.children = e.children.filter(x => x !== c); return c; };
  e.classList.toggle = (c, on) => { if (on === undefined ? !e.classList.contains(c) : on) e.classList.add(c); else e.classList.remove(c); };
  e.fire = (t, extra) => {
    const ev = Object.assign({ type: t, target: e, defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; } }, extra || {});
    (e.listeners[t] || []).slice().forEach(fn => fn(ev));
    return ev;
  };
  if (String(tag).toLowerCase() === 'canvas') {
    e.getContext = () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {} });
  }
  return e;
}
function byTestid(root, id) {
  if (root && root.attrs && root.attrs['data-testid'] === id) return root;
  for (const c of (root && root.children) || []) { const f = byTestid(c, id); if (f) return f; }
  return null;
}
function fakeL() {
  const layer = () => ({ addTo() { return this; }, setBounds() {}, setOpacity() {}, setLatLng() {} });
  return {
    ImageOverlay: { extend: () => function () { return layer(); } },
    latLngBounds: () => ({}),
    circleMarker: () => layer(),
    DomUtil: { addClass() {} }, Util: { falseFn() {} },
  };
}

/* response is the server's answer for a coverage request's query: params
 * resolved from it (tx 10 m when the request leaves it out). */
function response(q) {
  const w = 20, h = 10;
  return {
    key: 'k', center: { lat: 56.1629, lon: 10.2039, kind: 'point', groundM: 40 },
    params: { radiusKm: Number(q.get('r') || 5), txHeightM: Number(q.get('ha') || 10), txAssumed: !q.get('ha'),
      rxHeightM: Number(q.get('hr') || 2), freqMHz: 869.618, k: 1.333, resolutionM: 30,
      model: q.get('model') === 'bullington' ? 'bullington-p526-v1' : 'delta-bullington-p526-v1' },
    raster: { url: '/api/terrain/coverage/raster?key=k', width: w, height: h, bounds: [[56.13, 10.15], [56.19, 10.25]],
      lossBaseDb: 60, lossStepDb: 0.5, noData: 255, coveredPct: 100 },
    sources: [], reach: { roles: ['repeater', 'room'], budgetDb: 158, counts: {}, nodes: [], omitted: 0, noTerrain: 0 },
  };
}

/* harness builds the tool on a fake page. Coverage answers wait in
 * `pending` until release(); the raster answers at once. */
function harness(o) {
  o = o || {};
  let now = 1e12;
  let timers = [];
  let seq = 0;
  const setTimeoutF = (fn, ms) => { const id = ++seq; timers.push({ id, at: now + Math.max(0, ms || 0), fn }); return id; };
  const clearTimeoutF = (id) => { timers = timers.filter(t => t.id !== id); };
  const hashes = [];
  const location = { hash: o.hash || '#/map', pathname: '/', search: '' };
  const ctx = {
    URLSearchParams, Uint8ClampedArray, Uint32Array, Uint16Array, Uint8Array, Int16Array, Float64Array, Math, Number, String, Object,
    Array, JSON, isFinite, encodeURIComponent, console, Promise, Error,
    Date: { now: () => now },
    AbortController,
    document: { createElement: fakeEl, addEventListener() {}, removeEventListener() {}, activeElement: null, documentElement: {} },
    location,
    history: { state: null, replaceState(_s, _t, url) { const h = String(url).slice(String(url).indexOf('#')); location.hash = h; hashes.push(h); } },
    setTimeout: setTimeoutF, clearTimeout: clearTimeoutF,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    addEventListener() {}, removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '#00aa00' }),
    localStorage: null,
    L: fakeL(),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const requests = [];
  const pending = [];
  const fetchFn = (u, init) => {
    if (u.indexOf('/raster') >= 0) {
      const b = new Uint8Array(20 * 10).fill(120);
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(b.buffer) });
    }
    const q = new URLSearchParams(u.split('?')[1]);
    requests.push({ url: u, q, signal: init && init.signal });
    return new Promise((resolve) => { pending.push({ q, resolve }); });
  };
  const map = { getContainer: () => fakeEl('div'), on() {}, off() {}, hasLayer: () => false, removeLayer() {}, fitBounds() {} };
  const mount = fakeEl('div');
  const cfg = Object.assign({ enabled: true, radiusKm: 5, rxHeightM: 2, maxRadiusKm: 30, model: 'delta', models: ['bullington', 'delta'] }, o.cfg || {});
  const tool = ctx.PredictedReach.create({ map, mount, cfg, fetchFn });
  const q = (id) => byTestid(mount, id);
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const h = {
    ctx, tool, q, requests, hashes, location, flush,
    timersPending: () => timers.length,
    /* advance runs the timers due within ms, in order. */
    advance(ms) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift();
        now = t.at;
        t.fn();
      }
      now = end;
    },
    /* release answers the oldest open coverage request. */
    /* failNext refuses the oldest open coverage request with status. */
    async failNext(status) { return h.release({ ok: false, status }); },
    async release(answer) {
      const p = pending.shift();
      assert.ok(p, 'no request to answer');
      if (answer && answer.notJSON) {
        p.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.reject(new SyntaxError('not JSON')) });
      } else if (!answer || answer.ok !== false) {
        const body = response(p.q);
        p.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(body) });
      } else {
        const hdr = answer.headers || {};
        p.resolve({ ok: false, status: answer.status, headers: { get: (k) => (k in hdr ? hdr[k] : null) },
          json: () => Promise.resolve(answer.body || { error: 'x' }) });
      }
      await flush();
    },
    type(id, text) { const i = q(id); i.value = String(text); i.fire('input'); },
    /* typeSlowly types text a character at a time, a second apart. */
    typeSlowly(id, text) {
      const i = q(id);
      i.value = '';
      for (const ch of String(text)) { i.value += ch; i.fire('input'); h.advance(1000); }
    },
    select(v) { const s = q('reach-model-select'); s.value = v; s.fire('change'); },
    slide(id, v) { const s = q(id); s.value = String(v); s.fire('input'); },
    press(id, key) { return q(id).fire('keydown', { key }); },
    calc() { return q('reach-calculate'); },
    note() { return q('reach-calc-note'); },
    active() { return h.calc().getAttribute('aria-disabled') !== 'true'; },
  };
  return h;
}

/* opened: a tool showing the reach of a point, its first answer in. */
async function opened(o) {
  const h = harness(o);
  h.tool.open(h.ctx.PredictedReach.parseState('reach=56.1629,10.2039' + ((o && o.link) || '')));
  assert.strictEqual(h.requests.length, 1, 'opening a point calculates at once');
  await h.release();
  h.advance(1000);
  return h;
}

// ── 1 ──
test('typing "12" slowly, three fields and the model: no request however long; Calculate sends one with them', async () => {
  const h = await opened();
  h.typeSlowly('reach-tx', '12');
  h.type('reach-rx', 5);
  h.type('reach-radius', 8);
  h.select('bullington');
  h.advance(10000);
  await h.flush();
  assert.strictEqual(h.requests.length, 1, 'a change asked the server: ' + h.requests.slice(1).map(r => r.url).join(' '));
  // The link holds the new values at once (the 250 ms address debounce).
  const p = new URLSearchParams(h.location.hash.split('?')[1]);
  assert.deepStrictEqual([p.get('rtx'), p.get('rrx'), p.get('rkm'), p.get('rmodel')], ['12', '5', '8', 'bullington'], h.location.hash);
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.note().textContent, 'Settings changed, not calculated yet.');
  assert.strictEqual(h.active(), true);
  h.calc().fire('click');
  assert.strictEqual(h.requests.length, 2);
  const q = h.requests[1].q;
  assert.deepStrictEqual([q.get('ha'), q.get('hr'), q.get('r'), q.get('model')], ['12', '5', '8', 'bullington']);
  await h.release();
  assert.strictEqual(h.note().textContent, '', 'the mark is cleared by the answer');
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.active(), false);
  assert.strictEqual(h.requests.length, 2);
});

// ── 2 ──
test('a value set back to the calculated one clears the mark, also one the server resolved', async () => {
  const h = await opened({ link: '&rkm=6' });
  h.type('reach-radius', 7);
  assert.strictEqual(h.active(), true);
  h.type('reach-radius', 6);
  assert.strictEqual(h.active(), false, 'back to the calculated radius');
  assert.strictEqual(h.note().textContent, '');
  // The antenna height was the server's (10 m, assumed): typing 10 asks the same.
  h.type('reach-tx', 11);
  assert.strictEqual(h.active(), true);
  h.type('reach-tx', 10);
  assert.strictEqual(h.active(), false, 'the server\'s own 10 m');
  h.select('bullington');
  assert.strictEqual(h.active(), true);
  h.select('delta');
  assert.strictEqual(h.active(), false, 'back to the default model');
  h.calc().fire('click');
  assert.strictEqual(h.requests.length, 1, 'an inactive button asked the server');
});

// ── 3 ──
test('an empty or invalid field: not active, and the panel names it', async () => {
  const h = await opened();
  h.type('reach-tx', 15);
  assert.strictEqual(h.active(), true);
  h.type('reach-radius', '');
  assert.strictEqual(h.active(), false, 'empty radius');
  assert.ok(/Radius/.test(h.note().textContent) && /1.*30 km/.test(h.note().textContent), h.note().textContent);
  assert.ok(h.q('reach-radius').classList.contains('is-invalid'));
  h.type('reach-radius', 31); // over the server's maxRadiusKm
  assert.strictEqual(h.active(), false, 'radius over the limit');
  assert.ok(/Radius/.test(h.note().textContent), h.note().textContent);
  h.type('reach-rx', 'abc');
  assert.ok(/Receiver height/.test(h.note().textContent) && /Radius/.test(h.note().textContent), h.note().textContent);
  assert.strictEqual(h.press('reach-rx', 'Enter').defaultPrevented, true);
  h.calc().fire('click');
  assert.strictEqual(h.requests.length, 1, 'an invalid field was sent');
  h.type('reach-rx', 3);
  h.type('reach-radius', 9);
  assert.strictEqual(h.active(), true);
  assert.ok(!h.q('reach-radius').classList.contains('is-invalid'));
  h.calc().fire('click');
  assert.strictEqual(h.requests[1].q.get('r'), '9');
});

// ── 4 ──
test('Enter in a number field calculates, with the default prevented; other keys do not', async () => {
  const h = await opened();
  h.type('reach-tx', 20);
  assert.strictEqual(h.press('reach-tx', 'a').defaultPrevented, false);
  assert.strictEqual(h.requests.length, 1);
  const ev = h.press('reach-tx', 'Enter');
  assert.strictEqual(ev.defaultPrevented, true);
  assert.strictEqual(h.requests.length, 2);
  assert.strictEqual(h.requests[1].q.get('ha'), '20');
  await h.release();
  h.press('reach-radius', 'Enter');
  assert.strictEqual(h.requests.length, 2, 'Enter with nothing to calculate asked again');
});

// ── 5 ──
test('while it runs: "Calculating…", no second request, no abort; a change meanwhile keeps the mark', async () => {
  const h = await opened();
  h.type('reach-tx', 12);
  h.calc().fire('click');
  assert.strictEqual(h.calc().textContent, 'Calculating…');
  assert.strictEqual(h.active(), false);
  h.type('reach-tx', 14);
  assert.strictEqual(h.calc().textContent, 'Calculating…');
  h.calc().fire('click');
  h.press('reach-tx', 'Enter');
  assert.strictEqual(h.requests.length, 2, 'a second calculation started while one ran');
  assert.ok(!h.requests[1].signal || !h.requests[1].signal.aborted, 'the running request was aborted');
  await h.release();
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.active(), true, 'the change made meanwhile is not calculated');
  assert.strictEqual(h.note().textContent, 'Settings changed, not calculated yet.');
  assert.ok(/antenna 12 m/.test(h.q('reach-centre').textContent), 'result labelled: ' + h.q('reach-centre').textContent);
  assert.strictEqual(h.q('reach-tx').value, '14', 'the field keeps what the viewer typed');
  h.calc().fire('click');
  assert.strictEqual(h.requests[2].q.get('ha'), '14');
});

// ── 6 ──
for (const status of [429, 503]) {
  test(`${status} with Retry-After counts down in the button once a second, then it is active; no automatic retry`, async () => {
    const h = await opened();
    h.type('reach-tx', 12);
    h.calc().fire('click');
    await h.release({ ok: false, status, headers: { 'Retry-After': '3' } });
    const status0 = h.q('reach-status').textContent;
    assert.ok(/Try again in 3 s/.test(status0), status0);
    const seen = [h.calc().textContent];
    for (let i = 0; i < 4; i++) { h.advance(1000); seen.push(h.calc().textContent + (h.active() ? ' (active)' : '')); }
    assert.deepStrictEqual(seen, ['Calculate in 3 s', 'Calculate in 2 s', 'Calculate in 1 s', 'Calculate (active)', 'Calculate (active)']);
    assert.strictEqual(h.q('reach-status').textContent, status0, 'the live status changed during the countdown');
    assert.strictEqual(h.calc().getAttribute('aria-live'), null);
    assert.strictEqual(h.calc().getAttribute('role'), null);
    assert.strictEqual(h.requests.length, 2, 'retried by itself');
    assert.strictEqual(h.timersPending(), 0, 'the countdown timer still runs');
    h.calc().fire('click');
    assert.strictEqual(h.requests.length, 3);
  });
}

test('a refusal without Retry-After, or another failure, leaves the button active at once', async () => {
  const h = await opened();
  h.type('reach-tx', 12);
  h.calc().fire('click');
  await h.release({ ok: false, status: 504 });
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.active(), true, 'the last attempt failed');
  h.calc().fire('click');
  await h.release({ ok: false, status: 429 });
  assert.strictEqual(h.active(), true);
});

test('the countdown stops when the panel closes, and when the tool is destroyed', async () => {
  for (const end of ['close', 'destroy']) {
    const h = await opened();
    h.type('reach-tx', 12);
    h.calc().fire('click');
    await h.release({ ok: false, status: 429, headers: { 'Retry-After': '30' } });
    assert.strictEqual(h.calc().textContent, 'Calculate in 30 s');
    h.tool[end]();
    h.advance(300); // the address write
    assert.strictEqual(h.timersPending(), 0, end + ' left a timer running');
  }
});

// ── 7 ──
test('the link budget sliders and the environment reset stay instant: no request, no mark', async () => {
  const h = await opened();
  h.slide('reach-power', 10);
  h.slide('reach-env', 5);
  h.q('reach-env-reset').fire('click');
  h.advance(5000);
  await h.flush();
  assert.strictEqual(h.requests.length, 1);
  assert.strictEqual(h.active(), false);
  assert.strictEqual(h.note().textContent, '');
  assert.ok(/rpwr=10/.test(h.location.hash), h.location.hash);
});

// ── 8 ──
test('a point, a node and a link still calculate at once, also with a change not calculated', async () => {
  const h = await opened();
  h.type('reach-tx', 12);
  h.tool.open(h.ctx.PredictedReach.parseState('reach=56.2,10.1'));
  assert.strictEqual(h.requests.length, 2, 'a point');
  await h.release();
  h.tool.open(h.ctx.PredictedReach.parseState('reach=' + PK + '&rtx=7'));
  assert.strictEqual(h.requests.length, 3, 'a node');
  assert.strictEqual(h.requests[2].q.get('ha'), '7');
  await h.release();
  assert.strictEqual(h.active(), false);
  // Reopening what is on the map asks nothing and clears the mark.
  h.type('reach-tx', 9);
  h.tool.open(h.ctx.PredictedReach.parseState('reach=' + PK + '&rtx=7'));
  assert.strictEqual(h.requests.length, 3, 'the shown reach was asked again');
  assert.strictEqual(h.active(), false);
  // A shared link with new values calculates with them when it opens.
  const l = harness({ hash: '#/map?reach=56.1629,10.2039&rtx=12&rkm=8&rmodel=bullington' });
  l.tool.open(l.ctx.PredictedReach.parseState(l.location.hash.split('?')[1]), { fit: true });
  assert.strictEqual(l.requests.length, 1);
  assert.deepStrictEqual([l.requests[0].q.get('ha'), l.requests[0].q.get('r'), l.requests[0].q.get('model')], ['12', '8', 'bullington']);
});

test('changedSince: the server\'s value stands in only for a field both left to it', () => {
  const PR = harness().ctx.PredictedReach;
  const at = { kind: 'point', lat: 56.1, lon: 10.2 };
  const calc = { st: { at: at }, resolved: { tx: 10, rx: 2, radius: 5 } };
  assert.strictEqual(PR.changedSince({ at: at }, calc, 'delta'), false);
  assert.strictEqual(PR.changedSince({ at: at, tx: 10 }, calc, 'delta'), false, 'the server\'s own 10 m');
  assert.strictEqual(PR.changedSince({ at: at, tx: 11 }, calc, 'delta'), true);
  assert.strictEqual(PR.changedSince({ at: at, model: 'delta' }, calc, 'delta'), false, 'the default model named');
  assert.strictEqual(PR.changedSince({ at: at, model: 'bullington' }, calc, 'delta'), true);
  assert.strictEqual(PR.changedSince({ at: { kind: 'point', lat: 56.2, lon: 10.2 } }, calc, 'delta'), true);
  // Asked with 12 m: a state that leaves the height to the server asks
  // something else, whatever the server answered for the 12.
  const asked = { st: { at: at, tx: 12 }, resolved: { tx: 12, rx: 2, radius: 5 } };
  assert.strictEqual(PR.changedSince({ at: at }, asked, 'delta'), true);
  assert.strictEqual(PR.changedSince({ at: at, tx: 12 }, asked, 'delta'), false);
  assert.strictEqual(PR.changedSince({ at: at }, null, 'delta'), true, 'no result');
  assert.strictEqual(PR.changedSince(null, calc, 'delta'), false, 'no state');
});

test('a link that leaves the height to the server is calculated after one that set it', async () => {
  const h = await opened({ link: '&rtx=12' });
  h.tool.open(h.ctx.PredictedReach.parseState('reach=56.1629,10.2039'));
  assert.strictEqual(h.requests.length, 2, 'the server\'s default height was never asked');
  assert.strictEqual(h.requests[1].q.get('ha'), null);
});

test('reopening the shown reach after a failed open restores its result, with no request', async () => {
  const h = await opened({ link: '&rtx=12' });
  h.tool.open(h.ctx.PredictedReach.parseState('reach=' + PK));
  assert.strictEqual(h.requests.length, 2);
  await h.failNext(404);
  assert.ok(/unknown/.test(h.q('reach-status').textContent), h.q('reach-status').textContent);
  h.tool.open(h.ctx.PredictedReach.parseState('reach=56.1629,10.2039&rtx=12'));
  assert.strictEqual(h.requests.length, 2, 'the shown reach was asked again');
  assert.ok(/antenna 12 m/.test(h.q('reach-centre').textContent), 'centre ' + h.q('reach-centre').textContent);
  assert.strictEqual(h.q('reach-nir').hidden, false, 'the nodes in reach stayed hidden');
  assert.ok(/869\.618/.test(h.q('reach-freq-used').textContent), 'frequency ' + h.q('reach-freq-used').textContent);
  assert.ok(!h.q('reach-status').classList.contains('is-error'), 'the other reach\'s error stayed');
  assert.strictEqual(h.active(), false);
});

test('opening what is already on its way sends nothing more; opening the shown reach meanwhile stops waiting for the other', async () => {
  const h = await opened();
  h.tool.open(h.ctx.PredictedReach.parseState('reach=' + PK));
  h.tool.open(h.ctx.PredictedReach.parseState('reach=' + PK));
  assert.strictEqual(h.requests.length, 2, 'the same reach was asked twice');
  assert.ok(!h.requests[1].signal.aborted, 'the request on its way was aborted');
  assert.strictEqual(h.calc().textContent, 'Calculating…');
  // Back to the reach on the map: no request; the late answer is dropped.
  h.tool.open(h.ctx.PredictedReach.parseState('reach=56.1629,10.2039'));
  assert.strictEqual(h.requests.length, 2, 'the shown reach was asked again');
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.active(), false);
  assert.ok(!h.q('reach-panel').classList.contains('is-busy'));
  await h.release();
  assert.ok(/From 56\.1629/.test(h.q('reach-centre').textContent), 'the late answer replaced the shown reach: ' + h.q('reach-centre').textContent);
  assert.strictEqual(h.active(), false);
});

test('a field being typed in keeps its text and its mark when an answer arrives', async () => {
  const h = await opened();
  h.type('reach-tx', 12);
  h.calc().fire('click');
  const f = h.q('reach-radius');
  h.ctx.document.activeElement = f;
  h.type('reach-radius', '');
  await h.release();
  assert.strictEqual(f.value, '', 'the focused field was refilled');
  assert.strictEqual(h.active(), false);
  assert.ok(/Radius/.test(h.note().textContent), h.note().textContent);
  h.type('reach-radius', 9);
  assert.strictEqual(h.active(), true);
});

test('a 200 answer that is not JSON fails the attempt instead of calculating for ever', async () => {
  const h = await opened();
  h.type('reach-tx', 12);
  h.calc().fire('click');
  assert.strictEqual(h.calc().textContent, 'Calculating…');
  await h.release({ notJSON: true });
  assert.strictEqual(h.q('reach-status').textContent, 'The prediction failed.');
  assert.strictEqual(h.calc().textContent, 'Calculate');
  assert.strictEqual(h.active(), true, 'the attempt failed');
});

test('on a phone the heading above the fields says it too, and the keyboard offers Go', async () => {
  const h = await opened();
  const legend = () => {
    let found = null;
    (function walk(n) { if (!n) return; if (n.tagName === 'LEGEND' && /^Geometry/.test(n.textContent)) found = n; (n.children || []).forEach(walk); })(h.q('reach-panel'));
    return found.textContent;
  };
  for (const id of ['reach-tx', 'reach-rx', 'reach-radius']) assert.strictEqual(h.q(id).getAttribute('enterkeyhint'), 'go', id);
  assert.strictEqual(legend(), 'Geometry');
  h.type('reach-tx', 12);
  assert.strictEqual(legend(), 'Geometry (not calculated yet)');
  h.type('reach-tx', '');
  assert.strictEqual(legend(), 'Geometry', 'an empty field is what the note is about');
  h.type('reach-tx', 12);
  h.press('reach-tx', 'Enter');
  assert.strictEqual(legend(), 'Geometry', 'being calculated');
  await h.release();
  assert.strictEqual(legend(), 'Geometry');
});

test('the Geometry legend no longer says it recomputes', async () => {
  const h = await opened();
  const legends = [];
  (function walk(n) { if (!n) return; if (n.tagName === 'LEGEND') legends.push(n.textContent); (n.children || []).forEach(walk); })(h.q('reach-panel'));
  assert.ok(legends.length >= 2, legends.join('|'));
  assert.ok(!legends.some(t => /recomput/i.test(t)), legends.join('|'));
});

(async () => {
  console.log('#1778 predicted reach: Calculate');
  for (const t of queue) {
    try { await t.fn(); passed++; console.log('  ✅ ' + t.name); } catch (e) { failed++; console.log('  ❌ ' + t.name + ': ' + (e && e.stack || e)); }
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
