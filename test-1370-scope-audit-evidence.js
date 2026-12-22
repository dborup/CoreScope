'use strict';
// #1370: the declaration view of Scope Audit shows "not enough data" as its
// own neutral state, apart from "not observed", in the visible label, a class
// and a tooltip; and a single unscoped packet is shown as below the minimum,
// not as a contradiction. Runs the real public/scope-audit.js in a
// vm.createContext browser global (no module object), like the page does.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, 'public/scope-audit.js'), 'utf8');
const ctx = { URLSearchParams, Set, Map, Number, String, Array, Math, JSON, setTimeout, clearTimeout };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: 'scope-audit.js' });
const audit = ctx.ScopeAudit;
assert(audit && typeof audit.mount === 'function', 'ScopeAudit global exported');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }
const JUDGING = /\b(misconfig\w*|wrong|broken|error)\b/i;

test('declaredScopeStates: observed, not observed and not enough data', () => {
  const states = audit.declaredScopeStates({
    declaredScopes: ['dk', 'eu', 'fyn'], observedScopes: [{ name: 'dk', count: 3 }],
    notObserved: ['eu'], insufficientEvidence: ['fyn'],
  }, 2);
  assert.deepStrictEqual(states.map((s) => s.state), ['observed', 'not-observed', 'insufficient']);
  assert.deepStrictEqual(states.map((s) => s.label), ['dk · observed', 'eu · not observed', 'fyn · not enough data']);
  assert(/Not enough traffic to tell: fewer than 2 different packets carried fyn/.test(states[2].title), states[2].title);
  assert(/Neither a finding nor a confirmation/.test(states[2].title));
  assert(/At least 2 different packets carried eu/.test(states[1].title), states[1].title);
  states.forEach((s) => {
    assert(/not a confirmed configuration/.test(s.title) || s.state === 'insufficient', 'observed is never confirmed configuration: ' + s.title);
    assert(!JUDGING.test(s.title + s.label), 'no judging words: ' + s.title);
  });
});

test('declaredScopeStates: the minimum comes from the server, 2 when missing', () => {
  const row = { declaredScopes: ['eu'], insufficientEvidence: ['eu'] };
  assert(/fewer than 3 different packets/.test(audit.declaredScopeStates(row, 3)[0].title));
  assert(/fewer than 2 different packets/.test(audit.declaredScopeStates(row, undefined)[0].title));
  assert(/fewer than 1 different packet carried/.test(audit.declaredScopeStates(row, 1)[0].title), 'singular');
});

test('assessment: insufficient-evidence is its own neutral wording', () => {
  assert.strictEqual(audit.assessment({ forwarded: 1, status: 'insufficient-evidence', incompleteEvidence: true }), 'Too little forwarding evidence');
  assert.strictEqual(audit.assessment({ forwarded: 0, status: 'no-evidence' }), 'No forwarding evidence');
  assert.strictEqual(audit.assessment({ forwarded: 5, status: 'consistent', insufficientEvidence: ['eu'] }), 'Consistent with observations');
});

// Minimal DOM: enough for mount() and the declared row renderer.
class El {
  constructor(tag, doc) { this.tagName = tag; this.ownerDocument = doc; this.children = []; this.dataset = {}; this._t = ''; this.isConnected = true; this.title = ''; this.className = ''; this.classList = { toggle() {} }; }
  set textContent(v) { this._t = String(v); this.children = []; }
  get textContent() { return this._t + this.children.map((c) => c.textContent).join(''); }
  set innerHTML(_v) { throw new Error('Unsafe HTML sink'); }
  appendChild(el) { return this.insertBefore(el, null); }
  insertBefore(el, before) { if (el.parentNode) el.remove(); const i = before ? this.children.indexOf(before) : this.children.length; this.children.splice(i < 0 ? this.children.length : i, 0, el); el.parentNode = this; return el; }
  replaceChild(el, old) { const i = this.children.indexOf(old); this.children[i] = el; el.parentNode = this; old.parentNode = null; }
  remove() { if (this.parentNode) { const p = this.parentNode; p.children.splice(p.children.indexOf(this), 1); this.parentNode = null; } }
  setAttribute(k, v) { this[k] = v; }
  addEventListener() {}
  querySelectorAll() { return []; }
}
const all = (el) => [el, ...el.children.flatMap(all)];

async function mounted(data) {
  const doc = { createElement: (t) => new El(t, doc) };
  const container = new El('div', doc);
  const ctl = audit.mount(container, { api: async () => data, hash: () => '#/analytics?tab=scopes&sub=audit', onWindow() {}, onState() {} });
  await ctl.load('24h');
  return container;
}

const PK = 'a'.repeat(64);
const data = {
  window: '24h', minEvidenceTransmissions: 2, ambiguousHops: 0,
  summary: { total: 2, notObserved: 1, insufficientEvidence: 1, undeclaredObserved: 0, wildcardContradiction: 0, incomplete: 1 },
  rows: [
    { publicKey: PK, name: 'busy', configuredScope: 'dk,eu,fyn', declaredScopes: ['dk', 'eu', 'fyn'], allowsUnscoped: false, declarationAgeSeconds: 60,
      observedScopes: [{ name: 'dk', count: 4 }], notObserved: ['eu'], insufficientEvidence: ['fyn'], undeclaredObserved: [], unscopedObserved: 1,
      forwarded: 5, status: 'findings', wildcardContradiction: false },
    { publicKey: 'b'.repeat(64), name: 'thin', configuredScope: 'dk', declaredScopes: ['dk'], allowsUnscoped: false, declarationAgeSeconds: 60,
      observedScopes: [], notObserved: [], insufficientEvidence: ['dk'], undeclaredObserved: [], unscopedObserved: 0,
      forwarded: 1, status: 'insufficient-evidence', incompleteEvidence: true, wildcardContradiction: false },
  ],
};

(async () => {
  const c = await mounted(data);
  const chips = all(c).filter((e) => e.dataset.scopeState);
  test('rendered chips carry the state in text, class, data attribute and tooltip', () => {
    const fyn = chips.find((e) => e.textContent === 'fyn · not enough data');
    assert(fyn, 'neutral chip rendered');
    assert.strictEqual(fyn.dataset.scopeState, 'insufficient');
    assert(/scope-audit-insufficient/.test(fyn.className) && !/scope-audit-caution/.test(fyn.className), fyn.className);
    assert(/Not enough traffic to tell/.test(fyn.title));
    const eu = chips.find((e) => e.textContent === 'eu · not observed');
    assert(/scope-audit-caution/.test(eu.className) && /not a confirmed configuration fault/.test(eu.title));
  });
  const text = c.textContent;
  test('status lines: scopes without data, thin row, one unscoped packet below the minimum', () => {
    assert(/1 declared scope\(s\) without enough data/.test(text));
    assert(/Too little forwarding evidence/.test(text));
    assert(/Fewer than 2 different packets credited to this repeater/.test(text));
    const note = all(c).find((e) => /scope-audit-insufficient-note/.test(e.className));
    assert(note && note.textContent === '1 unscoped packet: below the 2-packet minimum, not a finding', note && note.textContent);
    assert(/at least 2 different packets support it/.test(note.title));
    assert(!/Unscoped forwarding without declared \*/.test(text), 'no contradiction shown');
  });
  test('summary counts the scopes lacking data; intro states the two-packet rule', () => {
    assert(/1 with scopes lacking data/.test(all(c).find((e) => e.id === 'scope-audit-summary').textContent));
    assert(/at least two different packets support it/.test(all(c).find((e) => e.id === 'scope-audit-intro').textContent));
  });
  const d = JSON.parse(JSON.stringify(data));
  d.rows = [Object.assign(d.rows[0], { unscopedObserved: 2, wildcardContradiction: true })];
  const c2 = await mounted(d);
  test('a contradiction carries a tooltip that it is observed, not confirmed', () => {
    const line = all(c2).find((e) => e.textContent === 'Unscoped forwarding without declared *');
    assert(line && /not a confirmed configuration/.test(line.title));
    assert(!all(c2).some((e) => /scope-audit-insufficient-note/.test(e.className)));
  });
  test('CSS: the neutral chip is dashed, italic, variables only', () => {
    const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
    const rule = (css.match(/\.scope-audit-chip\.scope-audit-insufficient \{[^}]*\}/) || [''])[0];
    assert(/border-style:dashed/.test(rule) && /font-style:italic/.test(rule) && /var\(--text-muted\)/.test(rule), rule);
    assert(!/#[0-9a-fA-F]{3,8}\b/.test(rule), 'no hard-coded colour');
  });
  console.log('test-1370-scope-audit-evidence: ' + passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
