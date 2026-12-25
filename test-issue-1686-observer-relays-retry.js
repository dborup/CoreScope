/**
 * #1686 — the relays request of the observer page, without a browser: the
 * real public/observer-detail.js and public/observer-relays.js in a vm
 * sandbox with a small fake DOM and a fake api().
 *
 *  1. A relays answer that fails before the observer answer (a busy server
 *     on a cold visit) is asked once, not twice: the prefetch's failure is
 *     what the section shows.
 *  2. Retry asks again, once; the 24 h / 7 d buttons ask once per window,
 *     also after an error.
 *  3. A days-selector reload after an error asks once more (it redraws the
 *     section), a reload after an answer asks nothing.
 *  4. Leaving the page while the request is open draws nothing on the next
 *     observer page.
 *
 * The page in a browser is test-issue-1686-observer-relays-retry-e2e.js.
 *
 * Usage: node test-issue-1686-observer-relays-retry.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const tick = () => new Promise(r => setImmediate(r));
async function settle() { for (let i = 0; i < 20; i++) await tick(); }

// ---- a small fake DOM: enough for createElement-built sections ----------
class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = []; this.parentNode = null; this.attrs = {}; this.listeners = {};
    this.style = {}; this.className = ''; this._text = ''; this._html = '';
    this.hidden = false; this.disabled = false;
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.children.forEach(c => { c.parentNode = null; }); this.children = []; this._text = String(v == null ? '' : v); this._html = ''; }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this.textContent = ''; this._html = String(v); if (this._html) this.appendChild(new El('div')); }
  get firstChild() { return this.children[0] || null; }
  get isConnected() { return true; }
  appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c) { return this.appendChild(c); }
  remove() { if (!this.parentNode) return; const p = this.parentNode; p.children = p.children.filter(x => x !== this); this.parentNode = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener() {}
  click() { (this.listeners.click || []).forEach(fn => fn({ target: this, preventDefault() {} })); }
  focus() {}
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  all() { return this.children.reduce((a, c) => a.concat([c], c.all()), []); }
  matches(sel) {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(sel);
    if (m) return this.attrs['data-testid'] === m[1];
    const c = /^\.([\w-]+)(?:\[data-hours="(\d+)"\])?$/.exec(sel);
    if (c) return (' ' + this.className + ' ').includes(' ' + c[1] + ' ') && (!c[2] || this.attrs['data-hours'] === c[2]);
    return false;
  }
  querySelector(sel) { return this.all().find(e => e.matches(sel)) || null; }
  querySelectorAll(sel) { return this.all().filter(e => e.matches(sel)); }
}

// ---- the sandbox ----------------------------------------------------------
const OBS = 'AA'.repeat(32);
const OBS2 = 'BB'.repeat(32);

function relaysAnswer(hours) {
  return {
    window: { hours, max_hours: 168 },
    totals: { packets: 400, hops: 800, unresolved_hops: 0 },
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2 },
    nodes: [], edges: [],
  };
}

function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
function busy() { const e = new Error('API 503'); e.status = 503; return e; }

function sandbox() {
  const byId = {};
  const doc = {
    createElement: tag => new El(tag),
    getElementById: id => byId[id] || (byId[id] = new El('div')),
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, documentElement: new El('html'), activeElement: null,
  };
  const pending = []; // every api() call: { url, d }
  const ctx = {
    document: doc, location: { hash: '' }, history: { state: null, replaceState(st, t, url) { ctx.location.hash = url; } },
    console: { log() {}, warn: (...a) => process.env.DEBUG && console.error('[warn]', ...a), error: (...a) => process.env.DEBUG && console.error('[err]', ...a) },
    URLSearchParams, Object, String, Number, Array, Math, Promise, Error, JSON, Date,
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, requestAnimationFrame: fn => fn(),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    Chart: { defaults: {} },
    escapeHtml: s => String(s == null ? '' : s).replace(/[&<>"']/g, ''),
    timeAgo: () => '—', registerPage(name, page) { ctx.pages[name] = page; },
    pages: {},
    ObserverAirtime: { lookup: () => null, statCards: () => '' },
    HEALTH_THRESHOLDS: {},
    ObserverDetailNaiveBanner: { render: () => '' },
    api(url) { const d = deferred(); pending.push({ url, d }); return d.p; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('public/observer-relays.js'), ctx);
  vm.runInContext(read('public/observer-detail.js'), ctx);
  const page = ctx.pages['observer-detail'];
  const relays = () => pending.filter(r => /\/relays\?/.test(r.url));
  const call = (re) => pending.filter(r => re.test(r.url));
  return {
    ctx, page, pending, relays,
    region: () => doc.getElementById('obsRelaysRegion'),
    // the page's own error view (a broken sandbox, not the relays section)
    pageError() { const c = doc.getElementById('obsDetailContent').firstChild; return c && /^Error: /.test(c.textContent) ? c.textContent : null; },
    open(id, hash) { ctx.location.hash = hash || '#/observers/' + id; page.init(new El('div'), id); },
    // the newest open request for the observer itself
    observer(id) { return call(new RegExp('/observers/' + id + '$')).pop(); },
    days(n) { const sel = doc.getElementById('obsDaysSelect'); sel.value = String(n); (sel.listeners.change || []).forEach(fn => fn({ target: sel })); },
  };
}

(async function main() {
  console.log('\n=== #1686 relays requests on the observer page ===');

  await t('a relays failure that lands before the observer answer is asked once and shown', async () => {
    const s = sandbox();
    s.open(OBS);
    assert.strictEqual(s.relays().length, 1, 'the prefetch');
    s.relays()[0].d.reject(busy());            // the busy server answers relays first
    await settle();
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    assert.strictEqual(s.pageError(), null, 'the page renders in the sandbox');
    assert.strictEqual(s.relays().length, 1, 'one relays request for one shown section, got ' + s.relays().map(r => r.url).join(', '));
    const err = s.region().querySelector('[data-testid="obs-relays-error"]');
    assert.ok(err, 'the error section is drawn');
    assert.ok(/busy \(503\)/.test(err.textContent), err.textContent);
  });

  await t('Retry asks once more and draws the answer', async () => {
    const s = sandbox();
    s.open(OBS);
    s.relays()[0].d.reject(busy());
    await settle();
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    s.region().querySelector('[data-testid="obs-relays-retry"]').click();
    assert.strictEqual(s.relays().length, 2, 'Retry asks again');
    s.relays()[1].d.resolve(relaysAnswer(24));
    await settle();
    assert.strictEqual(s.relays().length, 2, 'once');
    assert.ok(s.region().querySelector('[data-testid="obs-relays"]'), 'the section after Retry');
  });

  await t('the window buttons ask once per window after an error', async () => {
    const s = sandbox();
    s.open(OBS);
    s.relays()[0].d.reject(busy());
    await settle();
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    s.region().querySelector('.obs-relays-win[data-hours="168"]').click();
    assert.strictEqual(s.relays().length, 2);
    assert.ok(/hours=168$/.test(s.relays()[1].url), s.relays()[1].url);
    s.relays()[1].d.reject(busy());             // 7 d fails too
    await settle();
    assert.ok(s.region().querySelector('[data-testid="obs-relays-error"]'));
    s.region().querySelector('.obs-relays-win[data-hours="24"]').click();
    assert.strictEqual(s.relays().length, 3, 'back to 24 h asks again: its last answer was an error');
    assert.ok(/hours=24$/.test(s.relays()[2].url));
    s.relays()[2].d.resolve(relaysAnswer(24));
    await settle();
    assert.strictEqual(s.region().querySelector('[data-testid="obs-relays"]').getAttribute('data-hours'), '24');
    s.region().querySelector('.obs-relays-win[data-hours="168"]').click();
    assert.strictEqual(s.relays().length, 4, '7 d again: its last answer was an error');
    s.relays()[3].d.resolve(relaysAnswer(168));
    await settle();
    s.region().querySelector('.obs-relays-win[data-hours="24"]').click();
    await settle();
    assert.strictEqual(s.relays().length, 4, '24 h is answered: no new request');
    assert.strictEqual(s.region().querySelector('[data-testid="obs-relays"]').getAttribute('data-hours'), '24');
  });

  await t('a days reload asks again after an error, and not after an answer', async () => {
    const s = sandbox();
    s.open(OBS);
    s.relays()[0].d.reject(busy());
    await settle();
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    s.days(30);
    assert.strictEqual(s.relays().length, 2, 'the reload redraws the section: one request');
    s.relays()[1].d.resolve(relaysAnswer(24));
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    assert.strictEqual(s.relays().length, 2, 'once');
    assert.ok(s.region().querySelector('[data-testid="obs-relays"]'));
    s.days(1);
    s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
    await settle();
    assert.strictEqual(s.relays().length, 2, 'answered: the reload reuses it');
  });

  await t('leaving the page while relays are open draws nothing on the next observer page', async () => {
    for (const outcome of ['answer', 'error']) {
      const s = sandbox();
      s.open(OBS);
      s.observer(OBS).d.resolve({ id: OBS, name: 'Obs A' });
      await settle();
      const first = s.relays()[0];
      s.page.destroy();
      s.open(OBS2);
      assert.strictEqual(s.relays().length, 2, 'the next page asks its own');
      if (outcome === 'answer') first.d.resolve(relaysAnswer(24)); else first.d.reject(busy());
      await settle();
      assert.strictEqual(s.region().children.length, 0, outcome + ': nothing drawn before the next page has its observer');
      s.observer(OBS2).d.resolve({ id: OBS2, name: 'Obs B' });
      await settle();
      assert.strictEqual(s.region().children.length, 0, outcome + ': the old answer is not drawn on the next page');
      s.relays()[1].d.resolve(relaysAnswer(24));
      await settle();
      assert.ok(s.region().querySelector('[data-testid="obs-relays"]'), outcome + ': the next page draws its own');
      assert.strictEqual(s.relays().length, 2, outcome + ': no request after the old one settled');
    }
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
