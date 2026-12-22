'use strict';
// #1455: the declarations audit is built in the background. The page shows a
// clear message while the first report is built, asks again until it is
// ready, shows how old a served report is, and never presents a failed
// refresh as fresh. Runs the real public/scope-audit.js in vm.createContext.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, 'public/scope-audit.js'), 'utf8');
let timers = [];
const ctx = vm.createContext({
  console, URLSearchParams, Map, Set, Promise, Date, JSON, Math, Number, String, Array, Object, Error, isNaN,
  setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
  clearTimeout: t => { if (t) t.cleared = true; },
});
ctx.window = ctx;
vm.runInContext(src, ctx, { filename: 'public/scope-audit.js' });
const audit = ctx.ScopeAudit;
assert(audit && typeof audit.mount === 'function', 'ScopeAudit loads in a browser-like context');

// Pure helpers.
assert.strictEqual(audit.formatAge(42), '42 s');
assert.strictEqual(audit.formatAge(600), '10 min');
assert.strictEqual(audit.formatAge(3 * 3600 + 25 * 60), '3 h 25 min');
assert.strictEqual(audit.formatAge(2 * 86400 + 3600), '2 d 1 h');
assert.strictEqual(audit.formatAge(-5), '0 s');
assert.strictEqual(audit.formatAge('x'), '0 s');
const aged = audit.reportAgeText({ generatedAt: '2026-12-22T10:15:30Z', ageSeconds: 1800 });
assert(aged.includes('2026-12-22 10:15 UTC') && aged.includes('30 min old'), aged);
assert(!aged.includes('newer report'), aged);
assert(audit.reportAgeText({ generatedAt: '2026-12-22T10:15:30Z', ageSeconds: 5, refreshing: true }).includes('A newer report is being built'));
const failed = audit.reportAgeText({ generatedAt: '2026-12-22T10:15:30Z', ageSeconds: 7200, refreshError: 'context deadline exceeded' });
assert(failed.includes('2 h 0 min old') && failed.includes('last refresh failed (context deadline exceeded)') && failed.includes('last finished report'), failed);
assert.strictEqual(audit.reportAgeText({}), '', 'an older server without generatedAt shows nothing');
assert(audit.buildingText('24h', 70).includes('24h report is being built in the background (started 1 min ago)'));
assert(audit.buildingText('24h', 0).includes('1h window is faster'));
assert(!audit.buildingText('1h', 0).includes('1h window is faster'));
console.log('#1455 helpers passed');

class Element {
  constructor(tag, doc) { this.tagName = tag; this.ownerDocument = doc; this.children = []; this.dataset = {}; this.handlers = {}; this._text = ''; this.isConnected = true; this.classes = new Set(); this.classList = { toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); } }; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set innerHTML(v) { throw new Error('Unsafe HTML sink'); }
  appendChild(el) { return this.insertBefore(el, null); }
  insertBefore(el, before) { if (el.parentNode) el.remove(); const i = before ? this.children.indexOf(before) : this.children.length; this.children.splice(i, 0, el); el.parentNode = this; return el; }
  replaceChild(el, old) { const i = this.children.indexOf(old); this.children[i] = el; el.parentNode = this; old.parentNode = null; }
  remove() { if (this.parentNode) { const p = this.parentNode; p.children.splice(p.children.indexOf(this), 1); this.parentNode = null; } }
  setAttribute(k, v) { this[k] = v; }
  addEventListener(k, f) { this.handlers[k] = f; }
  querySelectorAll() { const r = []; this.children.forEach(c => { if (c.dataset.win) r.push(c); r.push(...c.querySelectorAll()); }); return r; }
}
const descendants = el => [el, ...el.children.flatMap(descendants)];
function fixture(apiFn, hash = '#/analytics?tab=scopes&sub=audit') {
  const doc = { createElement: tag => new Element(tag, doc) };
  const container = new Element('div', doc);
  const controller = audit.mount(container, { api: apiFn, hash: () => hash, onWindow() {}, onState() {} });
  return { container, controller, byId: id => descendants(container).find(e => e.id === id) };
}
const fire = t => { t.cleared = true; t.fn(); };
const pendingTimers = () => timers.filter(t => !t.cleared && t.ms === audit.pollMs);
const row = { publicKey: 'a'.repeat(64), name: 'relay', configuredScope: 'dk', declaredScopes: ['dk'], declarationAgeSeconds: 60, observedScopes: [{ name: 'dk', count: 3 }], forwarded: 4, status: 'consistent' };
const report = extra => Object.assign({ window: '24h', generatedAt: '2026-12-22T10:00:00Z', ageSeconds: 12, rows: [row], summary: { total: 1 } }, extra);

(async () => {
  // Building -> message, no rows, one poll; the poll busts and shows the report.
  let calls = [];
  let answers = [{ window: '24h', status: 'building', startedAt: '2026-12-22T10:00:00Z', elapsedSeconds: 8, retryAfterSeconds: 5 }, report()];
  const f = fixture(async (p, opts) => { calls.push({ p, opts }); return answers.shift(); });
  await f.controller.load('24h');
  const message = f.byId('scope-audit-message');
  assert(message.textContent.includes('24h report is being built in the background'), message.textContent);
  assert(message.textContent.includes('1h window is faster'));
  assert.strictEqual(f.byId('scope-audit-rows').children.length, 0);
  assert.strictEqual(f.byId('scope-audit-summary').textContent, '', 'a building answer is not an empty report');
  assert(!message.textContent.includes('unknown declaration'), 'no "no declarations" message while building');
  assert.strictEqual(pendingTimers().length, 1, 'one poll scheduled');
  fire(pendingTimers()[0]); await new Promise(r => setImmediate(r));
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].opts.bust, true, 'the poll bypasses the client cache');
  assert.strictEqual(f.byId('scope-audit-rows').children.length, 1);
  assert(f.byId('scope-audit-population').textContent.includes('Report built at 2026-12-22 10:00 UTC, 12 s old when loaded.'));
  assert.strictEqual(pendingTimers().length, 0, 'no poll once the report is finished');

  // A stale report while a refresh runs: shown at once with its age, and polled.
  timers = [];
  answers = [report({ ageSeconds: 3600, refreshing: true }), report({ generatedAt: '2026-12-22T11:00:00Z', ageSeconds: 2 })];
  const g = fixture(async () => answers.shift());
  await g.controller.load('24h');
  assert(g.byId('scope-audit-population').textContent.includes('1 h 0 min old when loaded. A newer report is being built'));
  assert.strictEqual(g.byId('scope-audit-rows').children.length, 1);
  assert.strictEqual(pendingTimers().length, 1);
  fire(pendingTimers()[0]); await new Promise(r => setImmediate(r));
  assert(g.byId('scope-audit-population').textContent.includes('11:00 UTC, 2 s old'));

  // A failed refresh keeps the old report, says so, and does not poll.
  timers = [];
  const h = fixture(async () => report({ ageSeconds: 900, refreshError: 'context deadline exceeded' }));
  await h.controller.load('24h');
  const pop = h.byId('scope-audit-population').textContent;
  assert(pop.includes('15 min old') && pop.includes('last refresh failed'), pop);
  assert.strictEqual(pendingTimers().length, 0);

  // A failed first build: the server's message and the 1h hint.
  const e = fixture(async () => { const err = new Error('API 500: /scope-audit?window=24h'); err.status = 500; err.body = { error: 'building the 24h scope audit failed: context deadline exceeded' }; throw err; });
  await e.controller.load('24h');
  const em = e.byId('scope-audit-message').textContent;
  assert(em.includes('building the 24h scope audit failed: context deadline exceeded') && em.includes('1h window is faster'), em);

  // Leaving the page, a window change or destroy cancels a pending poll.
  timers = [];
  const building = { window: '24h', status: 'building', startedAt: '2026-12-22T10:00:00Z', elapsedSeconds: 1 };
  let n = 0;
  const k = fixture(async () => { n++; return building; });
  await k.controller.load('24h');
  k.controller.setActive(false);
  assert.strictEqual(pendingTimers().length, 0, 'setActive(false) cancels the poll');
  k.controller.setActive(true);
  await k.controller.load('24h');
  await k.controller.load('1h');
  assert.strictEqual(pendingTimers().length, 1, 'a newer load replaces the pending poll');
  k.controller.destroy();
  assert.strictEqual(pendingTimers().length, 0, 'destroy cancels the poll');
  const before = n;
  timers.forEach(fire); await new Promise(r => setImmediate(r));
  assert.strictEqual(n, before, 'a cancelled poll never fetches');

  // The transport view never treats its answer as a building report.
  timers = [];
  const tv = fixture(async () => ({ rows: [], summary: {}, population: {}, coverage: { complete: true } }), '#/analytics?tab=scopes&sub=audit&sav=transport');
  await tv.controller.load('24h');
  assert.strictEqual(pendingTimers().length, 0);
  console.log('#1455 building, polling, age and failed-refresh DOM tests passed');
})().catch(err => { console.error(err); process.exit(1); });
