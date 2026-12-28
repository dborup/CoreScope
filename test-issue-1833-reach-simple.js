/* test-issue-1833-reach-simple.js — the simple Predicted reach panel
 * (#1833), in public/coverage.js, without a browser.
 *
 * Covers:
 *   1. advancedChanged: which advanced values differ from the values the
 *      panel starts with (the operator's, the viewer's environment loss, or
 *      the owner's when they are used);
 *   2. HELP: a short plain-English text for every field, simple and
 *      advanced; CLASSES carry the colours in words next to the dB range;
 *   3. the real panel (create() in a fake DOM): antenna height, radius and
 *      Calculate outside Advanced, the rest inside it, closed at the start
 *      also for a link with its own values (rsens=-130) while the summary
 *      counts them; each field's "i" toggles its text by click
 *      (aria-expanded, aria-controls); the advanced reset returns to the
 *      starting values with no request; the Environment loss Reset still
 *      works; Advanced closes again when the panel closes.
 *
 * Runs via: node test-issue-1833-reach-simple.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { makeElement } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'coverage.js'), 'utf8');
const J = (v) => JSON.parse(JSON.stringify(v));
const AT = 'reach=56.1629,10.2039';
const RADIO = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -125 };
const CFG = { enabled: true, radio: RADIO, environmentLossDb: 25, rxHeightM: 2, radiusKm: 15, model: 'delta', models: ['bullington', 'delta'] };

function fakeEl(tag) {
  const e = makeElement(tag);
  e.listeners = {};
  e.addEventListener = (t, fn) => { (e.listeners[t] = e.listeners[t] || []).push(fn); };
  e.removeEventListener = (t, fn) => { e.listeners[t] = (e.listeners[t] || []).filter(f => f !== fn); };
  e.removeChild = (c) => { e.children = e.children.filter(x => x !== c); return c; };
  e.classList.toggle = (c, on) => { if (on === undefined ? !e.classList.contains(c) : on) e.classList.add(c); else e.classList.remove(c); };
  e.fire = (t) => (e.listeners[t] || []).forEach(fn => fn({ type: t, target: e }));
  return e;
}
function byTestid(root, id) {
  if (root && root.attrs && root.attrs['data-testid'] === id) return root;
  for (const c of (root && root.children) || []) { const f = byTestid(c, id); if (f) return f; }
  return null;
}
function byId(root, id) {
  if (root && root.attrs && root.attrs.id === id) return root;
  for (const c of (root && root.children) || []) { const f = byId(c, id); if (f) return f; }
  return null;
}

function load(extra) {
  const timers = new Map();
  let timerId = 0;
  const ctx = Object.assign({
    document: { createElement: fakeEl, addEventListener() {}, removeEventListener() {}, activeElement: null },
    location: { hash: '#/map', pathname: '/', search: '' },
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    addEventListener() {}, removeEventListener() {},
    URLSearchParams, Uint8ClampedArray, Uint32Array, Uint8Array, Math, Number, String, Object, Array, isFinite, encodeURIComponent, console,
  }, extra || {});
  ctx.window = ctx;
  ctx.history = { state: null, replaceState(_s, _t, url) { ctx.location.hash = url.slice(url.indexOf('#')); } };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  ctx.flush = () => { while (timers.size) { const [id, fn] = timers.entries().next().value; timers.delete(id); fn(); } };
  return ctx;
}
const PR = load().PredictedReach;

function panel(hash, o) {
  o = o || {};
  const ctx = load();
  ctx.location.hash = hash;
  const urls = [];
  const map = { getContainer: () => fakeEl('div'), on() {}, off() {}, hasLayer: () => false, removeLayer() {} };
  const mount = fakeEl('div');
  const tool = ctx.PredictedReach.create({
    map, mount, cfg: o.cfg || CFG,
    viewerSettings: () => o.viewer,
    fetchFn: (u) => { urls.push(u); return new Promise(() => {}); },
  });
  tool.open(ctx.PredictedReach.parseState(hash.split('?')[1]));
  const q = (id) => byTestid(mount, id);
  return { ctx, tool, urls, mount, q, adv: () => q('reach-advanced') };
}
function inside(root, node) {
  if (root === node) return true;
  return ((root && root.children) || []).some(c => inside(c, node));
}

console.log('\n=== #1833 Predicted reach: simple first, Advanced to fold out ===\n');

// ── 1. advancedChanged ───────────────────────────────────────────────────

const START = { rx: 2, model: 'delta', power: 22, txGain: 3, rxGain: 3, loss: 0, sens: -125, env: 25 };

test('advancedChanged lists the advanced values that differ from the start, in panel order', () => {
  assert.strictEqual(typeof PR.advancedChanged, 'function', 'advancedChanged is exported');
  assert.deepStrictEqual(J(PR.ADVANCED_FIELDS), ['rx', 'model', 'power', 'txGain', 'rxGain', 'loss', 'sens', 'env']);
  assert.deepStrictEqual(J(PR.advancedChanged({}, START)), []);
  assert.deepStrictEqual(J(PR.advancedChanged({ sens: -130 }, START)), ['sens']);
  assert.deepStrictEqual(J(PR.advancedChanged({ env: 10, rx: 5, model: 'bullington', tx: 30, radius: 40 }, START)), ['rx', 'model', 'env'],
    'antenna height and radius are not advanced');
});

test('advancedChanged: a value set back to its start is no change', () => {
  assert.deepStrictEqual(J(PR.advancedChanged({ power: 22, sens: -125, rx: 2, model: 'delta' }, START)), []);
});

test('advancedChanged: the owner\'s values are the start when they are used', () => {
  const owner = PR.withOwner(PR.defaultRadio(CFG, null), { txPowerDbm: 27, antennaGainDbi: 8 }, true);
  const start = PR.startValues({ rxHeightM: 2 }, 'delta', owner);
  assert.deepStrictEqual([start.power, start.txGain, start.env], [27, 8, 25]);
  assert.deepStrictEqual(J(PR.advancedChanged({}, start)), [], 'the owner\'s values are not a change');
  assert.deepStrictEqual(J(PR.advancedChanged({ power: 22 }, start)), ['power'], 'the operator\'s power over the owner\'s is');
  const off = PR.startValues({ rxHeightM: 2 }, 'delta', PR.defaultRadio(CFG, null));
  assert.deepStrictEqual(J(PR.advancedChanged({ power: 22 }, off)), [], 'owner off: 22 dBm is the start');
});

test('startValues: the viewer\'s environment loss is the start when set', () => {
  const s = PR.startValues({ rxHeightM: 2 }, 'delta', PR.defaultRadio(CFG, { environmentLossDb: 40 }));
  assert.strictEqual(s.env, 40);
  assert.deepStrictEqual(J(PR.advancedChanged({ env: 40 }, s)), []);
});

// ── 2. Help texts and words ──────────────────────────────────────────────

test('HELP has one or two short sentences for every field, simple and advanced', () => {
  const fields = ['tx', 'radius'].concat(J(PR.ADVANCED_FIELDS));
  fields.forEach((f) => {
    const t = PR.HELP[f];
    assert.ok(typeof t === 'string' && t.length > 10, f + ': ' + t);
    assert.ok(t.length <= 160, f + ' too long (' + t.length + ')');
    const sentences = t.split(/[.!?](\s|$)/).filter(s => s && s.trim()).length;
    assert.ok(sentences <= 3, f + ': ' + sentences + ' sentences');
    assert.ok(!/[<>]/.test(t), f + ' has markup');
  });
  assert.ok(/-125 dBm/.test(PR.HELP.sens) && /-120/.test(PR.HELP.sens), PR.HELP.sens);
  assert.ok(/houses, trees/i.test(PR.HELP.env), PR.HELP.env);
});

test('CLASSES name the colours in words and keep the dB range', () => {
  assert.deepStrictEqual(J(PR.CLASSES.map(c => [c.label, c.words, c.range])), [
    ['Good', 'should work well', '≥ 10 dB'],
    ['Marginal', 'may drop out at times', '3–10 dB'],
    ['Weak', 'may only work now and then', '0–3 dB'],
  ]);
});

// ── 3. The panel ─────────────────────────────────────────────────────────

test('panel: antenna height, radius and Calculate outside Advanced; the rest inside; owner toggle outside', () => {
  const p = panel('#/map?' + AT);
  const adv = p.adv();
  assert.ok(adv, 'reach-advanced exists');
  assert.strictEqual(adv.tagName, 'DETAILS');
  ['reach-tx', 'reach-radius', 'reach-calculate', 'reach-owner', 'reach-legend', 'reach-opacity'].forEach((id) => {
    assert.ok(p.q(id), id + ' exists');
    assert.ok(!inside(adv, p.q(id)), id + ' is outside Advanced');
  });
  ['reach-rx', 'reach-model-select', 'reach-power', 'reach-txgain', 'reach-rxgain', 'reach-loss', 'reach-sens', 'reach-env',
    'reach-env-reset', 'reach-budget', 'reach-advanced-reset'].forEach((id) => {
    assert.ok(p.q(id), id + ' exists');
    assert.ok(inside(adv, p.q(id)), id + ' is inside Advanced');
  });
});

test('panel: Advanced is closed at the start and the summary says nothing changed', () => {
  const p = panel('#/map?' + AT);
  assert.strictEqual(p.adv().open, false);
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced');
  assert.strictEqual(p.q('reach-advanced-reset').disabled, true);
});

test('panel: an old link with rsens=-130 keeps Advanced closed and the summary counts it', () => {
  const p = panel('#/map?' + AT + '&rsens=-130');
  assert.strictEqual(p.adv().open, false);
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced · 1 changed');
  assert.strictEqual(p.q('reach-sens').value, '-130');
  const p2 = panel('#/map?' + AT + '&rsens=-130&renv=10&rrx=5&rmodel=bullington&rtx=20');
  assert.strictEqual(p2.q('reach-advanced-summary').textContent, 'Advanced · 4 changed');
});

test('panel: the count follows a slider, the receiver height and the model', () => {
  const p = panel('#/map?' + AT);
  const s = p.q('reach-power');
  s.value = '27'; s.fire('input');
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced · 1 changed');
  const rx = p.q('reach-rx');
  rx.value = '6'; rx.fire('input');
  const m = p.q('reach-model-select');
  m.value = 'bullington'; m.fire('change');
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced · 3 changed');
  assert.strictEqual(p.q('reach-advanced-reset').disabled, false);
  s.value = '22'; s.fire('input');
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced · 2 changed', 'back to the start is no change');
});

test('panel: the advanced reset returns every advanced value to the start, drops them from the link, sends nothing', () => {
  const p = panel('#/map?' + AT + '&rsens=-130&renv=10&rrx=5&rmodel=bullington&rtx=20&rkm=30');
  const n = p.urls.length;
  p.q('reach-advanced-reset').fire('click');
  p.ctx.flush();
  const st = J(p.tool.getState());
  ['rx', 'model', 'power', 'txGain', 'rxGain', 'loss', 'sens', 'env'].forEach(f => assert.ok(!(f in st), f + ' kept: ' + JSON.stringify(st)));
  assert.deepStrictEqual([st.tx, st.radius], [20, 30], 'antenna height and radius stay');
  assert.strictEqual(p.urls.length, n, 'no request');
  assert.ok(!/rsens|renv|rrx|rmodel/.test(p.ctx.location.hash), p.ctx.location.hash);
  assert.ok(/rtx=20/.test(p.ctx.location.hash), p.ctx.location.hash);
  assert.deepStrictEqual([p.q('reach-sens').value, p.q('reach-env').value, p.q('reach-rx').value, p.q('reach-model-select').value],
    ['-125', '25', '2', 'delta']);
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced');
  assert.strictEqual(p.q('reach-advanced-reset').disabled, true);
  assert.strictEqual(p.q('reach-budget').textContent, 'Maximum path loss 128 dB');
});

test('panel: the Environment loss Reset still resets only the environment loss', () => {
  const p = panel('#/map?' + AT + '&rsens=-130&renv=10');
  p.q('reach-env-reset').fire('click');
  const st = J(p.tool.getState());
  assert.ok(!('env' in st) && st.sens === -130, JSON.stringify(st));
  assert.strictEqual(p.q('reach-advanced-summary').textContent, 'Advanced · 1 changed');
});

test('panel: every field has an "i" that opens and closes its text, with aria-expanded and aria-controls', () => {
  const p = panel('#/map?' + AT);
  const ids = { tx: 'reach-tx', radius: 'reach-radius', rx: 'reach-rx', model: 'reach-model-select', power: 'reach-power',
    txGain: 'reach-txgain', rxGain: 'reach-rxgain', loss: 'reach-loss', sens: 'reach-sens', env: 'reach-env' };
  Object.keys(ids).forEach((f) => {
    const b = p.q(ids[f] + '-help');
    assert.ok(b, f + ': no help button');
    assert.strictEqual(b.tagName, 'BUTTON');
    assert.strictEqual(b.type, 'button');
    assert.strictEqual(b.getAttribute('aria-expanded'), 'false', f);
    const text = byId(p.mount, b.getAttribute('aria-controls'));
    assert.ok(text, f + ': aria-controls names no element');
    assert.strictEqual(text, p.q(ids[f] + '-help-text'));
    assert.strictEqual(text.hidden, true, f + ' text shown at the start');
    assert.strictEqual(text.textContent, PR.HELP[f]);
    assert.ok(/^About /.test(b.getAttribute('aria-label')), f + ': ' + b.getAttribute('aria-label'));
    b.fire('click');
    assert.deepStrictEqual([b.getAttribute('aria-expanded'), text.hidden], ['true', false], f + ' after a click');
    b.fire('click');
    assert.deepStrictEqual([b.getAttribute('aria-expanded'), text.hidden], ['false', true], f + ' after a second click');
  });
});

test('panel: the legend names the colours in words with the dB range', () => {
  const p = panel('#/map?' + AT);
  const rows = p.q('reach-legend').children.filter(c => c.attrs['data-class']);
  assert.deepStrictEqual(rows.map(r => r.children[1].textContent), [
    'Good — should work well (≥ 10 dB)', 'Marginal — may drop out at times (3–10 dB)', 'Weak — may only work now and then (0–3 dB)']);
});

test('panel: Advanced\'s open state lasts while the panel is open, and closes with it', () => {
  const p = panel('#/map?' + AT);
  p.adv().open = true;
  p.tool.open(p.ctx.PredictedReach.parseState(AT + '&rpwr=10'));
  assert.strictEqual(p.adv().open, true, 'a new reach in the open panel keeps it open');
  p.tool.close();
  p.tool.open(p.ctx.PredictedReach.parseState(AT));
  assert.strictEqual(p.adv().open, false, 'closed again after the panel closed');
  p.ctx.flush();
  assert.ok(!/adv/i.test(p.ctx.location.hash), 'not in the link: ' + p.ctx.location.hash);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
