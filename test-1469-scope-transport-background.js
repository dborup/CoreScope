'use strict';
// #1469: the Transport view of Scope Audit is built in the background on the
// server, like the declarations view (#1455). The page shows the 202 answer
// the same way (building or queued), asks again until the scan is ready,
// shows how old a served scan is, and never presents a failed refresh as
// fresh. Runs the real public/scope-audit.js in vm.createContext.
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

// The queued answer (no build could start yet) in plain words.
const queuedText = audit.buildingText('24h', 0, 'queued');
assert(queuedText.includes('24h report waits for a free build slot') && queuedText.includes('1h window is faster'), queuedText);
assert(!queuedText.includes('started'), queuedText);
assert(audit.buildingText('24h', 70, 'building').includes('being built in the background (started 1 min ago)'));
console.log('#1469 helpers passed');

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
const TRANSPORT = '#/analytics?tab=scopes&sub=audit&sav=transport&scope=dk';
function fixture(apiFn, hash = TRANSPORT) {
  const doc = { createElement: tag => new Element(tag, doc) };
  const container = new Element('div', doc);
  const controller = audit.mount(container, { api: apiFn, hash: () => hash, onWindow() {}, onState() {}, region: () => 'CPH' });
  return { container, controller, byId: id => descendants(container).find(e => e.id === id) };
}
const fire = t => { t.cleared = true; t.fn(); };
const pendingTimers = () => timers.filter(t => !t.cleared && t.ms === audit.pollMs);
const settle = () => new Promise(r => setImmediate(r));
const row = { publicKey: 'a'.repeat(64), name: 'relay', role: 'repeater', declaration: null, forwarded: 6, carrier: 6, nonCarrier: 0, unscoped: 0, unknownScope: 0, observedScopes: [{ name: 'dk', count: 6 }], ambiguousHops: 0, ambiguousScopeHops: 0, legacyObservations: 0, evidence: 'carrier' };
const scan = extra => Object.assign({ window: '24h', generatedAt: '2026-12-22T10:00:00Z', since: '2026-12-21T10:00:00Z', scope: 'dk', region: ['CPH'], minForwarded: 5,
  coverage: { complete: true }, population: { transmissions: 6, observations: 6, scopeTransmissions: 6, ambiguousHops: 0, regionObservers: 1 },
  summary: { total: 1, carrier: 1, declared: 0, neverQueried: 1 }, scopes: [{ name: 'dk', count: 6 }], rows: [row], ageSeconds: 12, refreshing: false }, extra);
const BUILDING = { window: '24h', status: 'building', startedAt: '2026-12-22T10:00:00Z', elapsedSeconds: 8, retryAfterSeconds: 5 };

(async () => {
  // Building -> message, no rows, one poll; the poll asks for the same
  // transport path, bypassing the client cache, and shows the scan with its age.
  let calls = [];
  let answers = [BUILDING, scan()];
  const f = fixture(async (p, opts) => { calls.push({ p, opts }); return answers.shift(); });
  await f.controller.load('24h');
  const message = f.byId('scope-audit-message');
  assert(message.textContent.includes('24h report is being built in the background (started 8 s ago)'), message.textContent);
  assert(message.textContent.includes('1h window is faster'));
  assert.strictEqual(f.byId('scope-audit-rows').children.length, 0);
  assert.strictEqual(f.byId('scope-audit-summary').textContent, '', 'a building answer is not an empty scan');
  assert.strictEqual(f.byId('scope-audit-population').textContent, '');
  assert(!message.textContent.includes('No repeater was seen forwarding'), 'no "nobody forwarded" message while building');
  assert.strictEqual(pendingTimers().length, 1, 'one poll scheduled');
  fire(pendingTimers()[0]); await settle();
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].p, calls[0].p, 'the poll asks for the same window, region and scope');
  assert(calls[1].p.startsWith('/scope-audit/transport?window=24h') && calls[1].p.includes('region=CPH'), calls[1].p);
  assert.strictEqual(calls[1].opts.bust, true, 'the poll bypasses the client cache');
  assert.strictEqual(f.byId('scope-audit-rows').children.length, 1);
  const pop = f.byId('scope-audit-population').textContent;
  assert(pop.includes('Population: 6 flood transmissions') && pop.includes('Report built at 2026-12-22 10:00 UTC, 12 s old when loaded.'), pop);
  assert(f.byId('scope-audit-summary').textContent.includes('1 carrying dk'));
  assert.strictEqual(pendingTimers().length, 0, 'no poll once the scan is finished');

  // Queued: no build could start yet. Said plainly, and polled the same way.
  timers = [];
  answers = [{ window: '24h', status: 'queued', elapsedSeconds: 0, retryAfterSeconds: 5 }, scan()];
  const q = fixture(async () => answers.shift());
  await q.controller.load('24h');
  assert(q.byId('scope-audit-message').textContent.includes('waits for a free build slot'), q.byId('scope-audit-message').textContent);
  assert.strictEqual(q.byId('scope-audit-rows').children.length, 0);
  assert.strictEqual(pendingTimers().length, 1);
  fire(pendingTimers()[0]); await settle();
  assert.strictEqual(q.byId('scope-audit-rows').children.length, 1);

  // A stale scan while a refresh runs: shown at once with its age, and polled.
  timers = [];
  answers = [scan({ ageSeconds: 3600, refreshing: true }), scan({ generatedAt: '2026-12-22T11:00:00Z', ageSeconds: 2 })];
  const g = fixture(async () => answers.shift());
  await g.controller.load('24h');
  assert(g.byId('scope-audit-population').textContent.includes('1 h 0 min old when loaded. A newer report is being built'));
  assert.strictEqual(g.byId('scope-audit-rows').children.length, 1);
  assert.strictEqual(pendingTimers().length, 1);
  fire(pendingTimers()[0]); await settle();
  assert(g.byId('scope-audit-population').textContent.includes('11:00 UTC, 2 s old'));
  assert.strictEqual(pendingTimers().length, 0);

  // A failed refresh keeps the old scan, says so, and does not poll.
  timers = [];
  const h = fixture(async () => scan({ ageSeconds: 900, refreshError: 'context deadline exceeded' }));
  await h.controller.load('24h');
  const hp = h.byId('scope-audit-population').textContent;
  assert(hp.includes('15 min old') && hp.includes('last refresh failed') && hp.includes('Population:'), hp);
  assert.strictEqual(pendingTimers().length, 0);

  // A failed first build: the server's message and the 1h hint.
  const e = fixture(async () => { const err = new Error('API 500'); err.status = 500; err.body = { error: 'building the 24h scope transport scan failed: context deadline exceeded' }; throw err; });
  await e.controller.load('24h');
  const em = e.byId('scope-audit-message').textContent;
  assert(em.includes('building the 24h scope transport scan failed: context deadline exceeded') && em.includes('1h window is faster'), em);

  // An older server's 200 (no age fields) still renders, without an age line.
  timers = [];
  const old = scan(); delete old.ageSeconds; delete old.refreshing; delete old.generatedAt;
  const o = fixture(async () => old);
  await o.controller.load('24h');
  assert.strictEqual(o.byId('scope-audit-rows').children.length, 1);
  assert(!o.byId('scope-audit-population').textContent.includes('Report built'));
  assert.strictEqual(pendingTimers().length, 0);

  // Switching to another view cancels a pending transport poll.
  timers = [];
  let n = 0;
  const k = fixture(async () => { n++; return BUILDING; });
  await k.controller.load('24h');
  assert.strictEqual(pendingTimers().length, 1);
  k.controller.syncState('#/analytics?tab=scopes&sub=audit');
  const before = n;
  timers.forEach(t => { if (!t.cleared) fire(t); }); await settle();
  assert.strictEqual(n, before, 'a cancelled poll never fetches');
  k.controller.destroy();

  // The Location view never polls.
  timers = [];
  const lv = fixture(async () => ({ rows: [], summary: {}, source: {} }), '#/analytics?tab=scopes&sub=audit&sav=location');
  await lv.controller.load('24h');
  assert.strictEqual(pendingTimers().length, 0);
  console.log('#1469 transport building, queued, polling, age and failed-refresh DOM tests passed');
})().catch(err => { console.error(err); process.exit(1); });
