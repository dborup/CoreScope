#!/usr/bin/env node
/* #1982 — at 1280 px "More ▾" lay on top of "Analytics" until a resize.
 *
 * applyNavPriority (public/app.js) fits the top bar right whenever it runs,
 * but only a change of .nav-right's width (the ResizeObserver from the
 * first-load fix), a resize, a route change, the fonts and a stats update
 * start it. Any other part of the bar that changes width after the last run
 * leaves the strip as it was. Measured on the fixture server at 1280 px with
 * an operator logo (branding.logoUrl) whose image lands after the stats:
 *     358 ms   last run; .nav-brand is 0 px (the <img> is in, not loaded)
 *    2843 ms   .nav-brand grows to 144 px; no run follows
 * and Tools and Analytics stay under More and the counter.
 *
 * Here, on the real nav block sliced from public/app.js in a vm sandbox, with
 * a ResizeObserver shim that delivers like a browser (once per frame, for
 * every observed element whose box changed, including the changes the fit
 * makes itself):
 *  1. a part that grows late (the brand, the links, a late link) or a bar
 *     that narrows (a scrollbar) is fitted again within a frame, and the
 *     result equals a fresh measurement;
 *  2. the fit's own width changes (links leaving the strip, More showing)
 *     start no further run: the bar settles, at most one run a frame;
 *  3. a counter whose text changes but not its width costs no run;
 *  4. a removed link is no longer observed (the observed set is bounded);
 *  5. (review of PR #1988) when only the primary links and the active page
 *     are left and the bar still does not fit, the counter is hidden
 *     (.sr-only), by the same fit: only then, shown again as soon as it
 *     fits, at the same width going up and down, with no run of its own and
 *     never seen shown between frames; its text stays and it gets no live
 *     region. At 768-1100 px and on phones the CSS hides it, not the fit.
 *
 * Geometry measured in Chromium at 1280x800 on the fixture server.
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const { El } = require('./tests/fake-dom');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✅ ' + name); passed++; }
  catch (e) { console.log('  ❌ ' + name + '\n     ' + e.message); failed++; }
}

const APP = fs.readFileSync('public/app.js', 'utf8');
const a0 = APP.indexOf('// --- Hamburger Menu ---');
const b0 = APP.indexOf("document.addEventListener('keydown'", a0 + 1);
if (a0 < 0 || b0 < 0) throw new Error('could not slice the nav block from public/app.js');
const NAV_SRC = APP.slice(a0, b0);
const CLOSE_SRC = APP.match(/function closeNav\(\)[\s\S]*?\n\}\n\nfunction closeMoreMenu\(\)[\s\S]*?\n\}/);
if (!CLOSE_SRC) throw new Error('could not slice closeNav/closeMoreMenu from public/app.js');

// Chromium, 1280x800, fixture server (see the header).
const G = {
  client: 1280, pad: 25.6, topGap: 16, leftGap: 21.6, linkGap: 3.92,
  brand: 125, more: 68.8, rightEmpty: 227, rightFull: 490,
  // .nav-right with the counter hidden (.sr-only): no box, no flex gap.
  rightHidden: 215,
  w: { home: 57.78, packets: 69.27, map: 48.45, regions: 70.7, live: 63.03, channels: 77.88,
       nodes: 60.66, tools: 53.48, observers: 82.88, analytics: 75, perf: 63.02, 'audio-lab': 60.89,
       'rx-coverage': 88 },
};
const ORDER = ['home', 'packets', 'map', 'regions', 'live', 'channels', 'nodes', 'tools', 'observers', 'analytics', 'perf', 'audio-lab'];
const HIGH = ['home', 'packets', 'map', 'live', 'nodes'];

function camel(s) { return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }

// fake-dom's element plus what the nav block reads: dataset, widths, a small
// selector engine, cloneNode and innerHTML = ''.
class NavEl extends El {
  constructor(tag) { super(tag); this.dataset = {}; this.id = ''; this.w = 0; }
  setAttribute(k, v) {
    super.setAttribute(k, v);
    if (k === 'class') this.className = String(v);
    else if (k === 'id') this.id = String(v);
    else if (k.indexOf('data-') === 0) this.dataset[camel(k.slice(5))] = String(v);
  }
  // display:none for a link in More and for a hidden More button.
  get shown() { return !this.classList.contains('is-overflow') && !this.classList.contains('is-hidden'); }
  get rendered() { return this.shown ? this.w : 0; }
  getBoundingClientRect() { const w = this.rendered; return { width: w, left: 0, right: w, top: 0, bottom: 0, height: 0 }; }
  get scrollWidth() { return Math.round(this.rendered); }
  get innerHTML() { return ''; }
  set innerHTML(v) { if (v === '') { this.children.forEach(c => { c.parentNode = null; }); this.children = []; } }
  cloneNode(deep) {
    const c = new NavEl(this.tagName);
    c.className = this.className; Object.assign(c.attrs, this.attrs); Object.assign(c.dataset, this.dataset);
    c.w = this.w;
    if (deep) this.children.forEach(ch => c.appendChild(ch.cloneNode(true)));
    return c;
  }
  matches(sel) {
    return (String(sel).match(/(\[[^\]]+\]|[.#]?[\w-]+)/g) || []).every(t => {
      if (t[0] === '.') return this.classList.contains(t.slice(1));
      if (t[0] === '#') return this.id === t.slice(1);
      if (t[0] === '[') {
        const m = t.match(/^\[([^\]=]+)(?:="?([^\]"]*)"?)?\]$/);
        return m && (m[2] === undefined ? this.getAttribute(m[1]) !== null : this.getAttribute(m[1]) === m[2]);
      }
      return this.tagName === t.toUpperCase();
    });
  }
  closest(sel) { for (let n = this; n; n = n.parentNode) if (n.matches && n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { return this.all().slice(1).filter(e => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function boot(opts) {
  opts = opts || {};
  const viewport = opts.viewport || 1280;
  const byId = {};
  const mk = (tag, cls, id) => {
    const e = new NavEl(tag);
    if (cls) e.className = cls;
    if (id) { e.setAttribute('id', id); byId[id] = e; }
    return e;
  };
  const root = mk('html');
  const body = mk('body');
  const topNav = mk('nav', 'top-nav');
  const navLeft = mk('div', 'nav-left');
  const brand = mk('a', 'nav-brand'); brand.w = G.brand;
  const linksEl = mk('div', 'nav-links');
  const moreWrap = mk('div', 'nav-more-wrap'); moreWrap.w = G.more;
  const moreBtn = mk('button', 'nav-btn nav-more-btn', 'navMoreBtn');
  const moreMenu = mk('div', 'nav-more-menu', 'navMoreMenu');
  const navRight = mk('div', 'nav-right'); navRight.w = G.rightEmpty;
  const navStats = mk('div', 'nav-stats', 'navStats');
  const hamburger = mk('button', 'nav-btn hamburger', 'hamburger');
  root.appendChild(topNav); root.appendChild(body);
  topNav.appendChild(navLeft); topNav.appendChild(navRight);
  navLeft.appendChild(brand); navLeft.appendChild(linksEl); navLeft.appendChild(moreWrap);
  moreWrap.appendChild(moreBtn); moreWrap.appendChild(moreMenu);
  navRight.appendChild(navStats); navRight.appendChild(hamburger);

  const mkLink = (route) => {
    const a = mk('a', 'nav-link');
    a.setAttribute('data-route', route);
    a.setAttribute('href', '#/' + route);
    if (HIGH.indexOf(route) >= 0) a.setAttribute('data-priority', 'high');
    a.w = G.w[route] || 70;
    return a;
  };
  ORDER.forEach(r => linksEl.appendChild(mkLink(r)));
  linksEl.querySelector('[data-route="' + (opts.active || 'analytics') + '"]').classList.add('active');

  // The bar's own box (a scrollbar narrows it) and the flex line .nav-links
  // gets: whatever .nav-left has left after the brand, the gaps and More.
  let client = G.client;
  Object.defineProperty(topNav, 'clientWidth', { get: () => client });
  // .nav-right's width: navRight.w with the counter in the row, rightHidden
  // once the fit hides it (#1982: .sr-only takes it out of the row).
  const counterHidden = () => navStats.classList.contains('sr-only');
  const rightNow = () => counterHidden() ? G.rightHidden : navRight.w;
  Object.defineProperty(navRight, 'scrollWidth', { get: () => Math.round(rightNow()) });
  const inline = () => linksEl.children.filter(a => a.shown);
  const natural = () => inline().reduce((s, a) => s + a.w, 0) + Math.max(0, inline().length - 1) * G.linkGap;
  const granted = () => client - 2 * G.pad - G.topGap - rightNow() - brand.w - 2 * G.leftGap - moreWrap.rendered;
  Object.defineProperty(linksEl, 'scrollWidth', { get: () => Math.round(natural()) });
  Object.defineProperty(linksEl, 'clientWidth', { get: () => Math.round(Math.max(0, Math.min(natural(), granted()))) });

  const styleFor = el => {
    const gap = el === linksEl ? G.linkGap : el === topNav ? G.topGap : G.leftGap;
    const pad = el === topNav ? G.pad : 0;
    return { columnGap: gap + 'px', gap: gap + 'px', paddingLeft: pad + 'px', paddingRight: pad + 'px' };
  };

  // requestAnimationFrame: queued, run by frame().
  let raf = [];
  // ResizeObserver: delivers at the end of a frame, for each observed element
  // whose box differs from what it last reported (the first report included),
  // as Chromium does. A box: the content width of the bar, else the
  // rendered width (0 while display:none).
  const ros = [];
  const box = el => el === topNav ? client - 2 * G.pad : el === navRight ? rightNow() : el.rendered;
  function RO(cb) {
    const obs = new Map();
    this.cb = cb; this.obs = obs;
    this.observe = el => { if (!obs.has(el)) obs.set(el, undefined); };
    this.unobserve = el => { obs.delete(el); };
    this.disconnect = () => obs.clear();
    ros.push(this);
  }

  const doc = {
    body, documentElement: root, fonts: undefined,
    createElement: t => new NavEl(t),
    getElementById: id => byId[id] || null,
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
    addEventListener() {},
  };
  const win = {
    innerWidth: viewport, _on: {},
    addEventListener(t, f) { (this._on[t] = this._on[t] || []).push(f); },
    requestAnimationFrame(fn) { raf.push(fn); return raf.length; },
    getComputedStyle: styleFor,
  };
  const ctx = {
    window: win, document: doc, console,
    requestAnimationFrame: win.requestAnimationFrame, getComputedStyle: styleFor,
    ResizeObserver: opts.noResizeObserver ? undefined : RO,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(CLOSE_SRC[0], ctx, { filename: 'app.js#close' });
  vm.runInContext(NAV_SRC, ctx, { filename: 'app.js#nav' });

  let runs = 0;
  /** One browser frame: the rAF callbacks queued before it, then the
   * ResizeObserver deliveries (repeated while they change something, as the
   * browser repeats them before paint). Returns the runs it made. */
  function frame() {
    const batch = raf; raf = [];
    batch.forEach(fn => fn());
    runs += batch.length;
    for (let depth = 0; depth < 16; depth++) {
      let any = false;
      ros.forEach(ro => {
        const entries = [];
        ro.obs.forEach((last, el) => {
          const now = box(el);
          if (last !== now) { ro.obs.set(el, now); entries.push({ target: el, contentRect: { width: now } }); }
        });
        if (entries.length) { any = true; ro.cb(entries); }
      });
      if (!any) break;
    }
    return batch.length;
  }
  /** Frames until nothing is queued; throws if it does not settle. */
  function settle(max) {
    for (let i = 0; i < (max || 20); i++) { frame(); if (!raf.length) return i + 1; }
    throw new Error('the bar did not settle within ' + (max || 20) + ' frames (a fit loop)');
  }
  const fire = t => (win._on[t] || []).forEach(f => f({ type: t }));
  const overflowed = () => linksEl.children.filter(a => a.classList.contains('is-overflow')).map(a => a.dataset.route);

  settle();
  return {
    topNav, brand, linksEl, moreWrap, navRight, navStats, mkLink, frame, settle, overflowed, counterHidden, fire,
    runs: () => runs,
    pending: () => raf.length,
    setClient(w) { client = w; },
    observed: () => ros.reduce((s, ro) => s.concat([...ro.obs.keys()]), []),
    link: r => linksEl.querySelector('[data-route="' + r + '"]'),
    /** No visible link reaches under More or the right side. */
    clear: () => natural() <= granted() + 1,
    spare: () => granted() - natural(),
    /** What a fresh run (the resize path) decides for the same page. */
    fresh() { fire('resize'); settle(); return overflowed().join(','); },
    statsLand(w) { navRight.w = w === undefined ? G.rightFull : w; },
  };
}

const spare = n => n.spare();

// The contract after a late change: one frame later the bar is clear, it is
// what a fresh measurement makes of it, and the active link is inline.
function assertFitted(n, label) {
  n.settle();
  assert(n.clear(), label + ': links still reach under More / the counter');
  const now = n.overflowed().join(',');
  assert(!n.link('analytics').classList.contains('is-overflow'), label + ': the active link left the strip');
  assert.strictEqual(n.fresh(), now, label + ': settled [' + now + '] but a fresh fit differs');
}

console.log('test-nav-fit-late-width-1982.js');

test('the logo lands after the stats: the brand grows 0 → 144 px with no other event', () => {
  const n = boot();
  n.brand.w = 0;            // the <img> swapped in, not loaded yet
  n.statsLand(); n.settle();
  assert(n.clear(), 'precondition: clear after the stats');
  n.brand.w = 144;          // the image loads
  n.frame();                // the frame it lands in
  assertFitted(n, 'brand 144');
});

test('the links grow (a theme font): fitted again', () => {
  const n = boot();
  n.statsLand(); n.settle();
  n.linksEl.children.forEach(a => { a.w *= 1.12; });
  n.frame();
  assertFitted(n, 'links +12%');
});

test('the bar narrows with no resize event (a scrollbar appears): fitted again', () => {
  const n = boot();
  n.statsLand(); n.settle();
  // Leave the strip 8 px to spare, then let a 17 px scrollbar take its room.
  n.brand.w += spare(n) - 8;
  n.fresh();
  assert(spare(n) >= 0 && spare(n) < 17, 'precondition: less than 17 px to spare, got ' + spare(n));
  n.setClient(1280 - 17);
  n.frame();
  assertFitted(n, 'bar 1263');
});

test('a link added late and growing later is observed too', () => {
  const n = boot();
  n.statsLand(); n.settle();
  // roles.js: insert after Analytics, then dispatch resize.
  const cov = n.mkLink('rx-coverage');
  n.link('analytics').parentNode.insertBefore(cov, n.link('perf'));
  n.fresh();
  // The overflowed late link becomes visible when space frees, then grows.
  n.statsLand(150); n.frame(); n.settle();
  const visible = n.linksEl.children.filter(a => a.shown);
  assert(visible.length > 7, 'precondition: room for more links, got ' + visible.length);
  visible.forEach(a => { a.w += 30; });
  n.frame();
  assertFitted(n, 'visible links +30px');
  assert(n.observed().indexOf(cov) >= 0, 'the late link is not observed');
});

test('the fit\'s own changes start no further run: one run, then quiet', () => {
  const n = boot();
  n.statsLand(); n.settle();
  const r0 = n.runs();
  n.brand.w = 200;
  n.frame();                    // RO sees the brand → schedules one run
  const frames = n.settle();
  assert.strictEqual(n.runs() - r0, 1, 'expected exactly one run for one change, got ' + (n.runs() - r0));
  for (let i = 0; i < 5; i++) n.frame();
  assert.strictEqual(n.runs() - r0, 1, 'runs continued without a new change (a loop)');
  assert(frames <= 2, 'took ' + frames + ' frames to settle');
});

test('many parts changing in one frame cost one run', () => {
  const n = boot();
  n.statsLand(); n.settle();
  const r0 = n.runs();
  n.brand.w = 150; n.statsLand(510); n.setClient(1270);
  n.linksEl.children.forEach(a => { a.w += 1; });
  n.frame(); n.settle();
  assert.strictEqual(n.runs() - r0, 1, 'expected one run, got ' + (n.runs() - r0));
});

test('a counter tick of the same width costs no run; a digit more costs one', () => {
  const n = boot();
  n.statsLand(); n.settle();
  const r0 = n.runs();
  for (let i = 0; i < 1000; i++) { n.navStats.textContent = String(100000 + i); n.frame(); }
  assert.strictEqual(n.runs() - r0, 0, 'same-width ticks ran the fit ' + (n.runs() - r0) + ' times');
  n.statsLand(498);             // one more digit in the counter
  n.frame(); n.settle();
  assert.strictEqual(n.runs() - r0, 1, 'a wider counter must run the fit once');
});

test('a removed link is no longer observed; the observed set stays bounded', () => {
  const n = boot();
  n.statsLand(); n.settle();
  const base = n.observed().length;
  for (let i = 0; i < 50; i++) {
    const a = n.mkLink('privacy');
    n.linksEl.appendChild(a); n.fresh();
    assert(n.observed().indexOf(a) >= 0, 'the added link is not observed');
    n.linksEl.removeChild(a); n.fresh();
    assert(n.observed().indexOf(a) < 0, 'the removed link is still observed');
  }
  assert.strictEqual(n.observed().length, base, 'observed set grew from ' + base + ' to ' + n.observed().length);
});

test('768–1100 px band and phones: late growth runs once and changes nothing', () => {
  for (const vw of [1024, 375]) {
    const n = boot({ viewport: vw });
    n.statsLand(); n.settle();
    const before = n.overflowed().join(',');
    const r0 = n.runs();
    n.brand.w = 180;
    n.frame(); n.settle();
    assert.strictEqual(n.overflowed().join(','), before, vw + ' px: the band contract changed');
    assert(n.runs() - r0 <= 1, vw + ' px: ' + (n.runs() - r0) + ' runs for one change');
  }
});

// #1982 review: at 1101-1250 px only the primary links and the active page
// are left, and with a six-digit counter and a wide logo they still ran under
// More and the counter. The counter gives way then, decided by the same fit.
const droppableInline = n => n.linksEl.children.filter(a => a.shown && HIGH.indexOf(a.dataset.route) < 0 && !a.classList.contains('active')).length;
const pinnedInline = (n, active) => HIGH.concat([active]).every(r => n.link(r).shown);
// A bar with the widest logo (200 px) and the six-digit counter.
function narrowBar(active) {
  const n = boot({ active });
  n.brand.w = 200; n.statsLand(); n.settle();
  return n;
}

test('at the floor the counter is hidden and the bar is clear; the pinned links stay', () => {
  for (const active of ['analytics', 'tools']) {
    const n = narrowBar(active);
    for (let c = 1101; c <= 1270; c += 1) {
      n.setClient(c); n.frame(); n.settle();
      assert(n.clear(), active + ' at ' + c + ' px: the strip reaches under More / the counter (spare ' + n.spare().toFixed(1) + ')');
      assert(pinnedInline(n, active), active + ' at ' + c + ' px: a primary link or the active page left the strip');
      if (n.counterHidden()) assert.strictEqual(droppableInline(n), 0, active + ' at ' + c + ' px: the counter was hidden while a link could still go to More');
    }
  }
});

test('the counter is hidden only when the bar does not fit with it, and shown again at once when it does', () => {
  const n = narrowBar('analytics');
  // Room with the counter: the pinned strip + More + the full right side.
  const roomFor = () => n.spare() + (n.counterHidden() ? G.rightHidden - G.rightFull : 0);
  const seen = [];
  for (let c = 1101; c <= 1400; c++) {
    n.setClient(c); n.frame(); n.settle();
    const hidden = n.counterHidden();
    seen.push(hidden);
    // The fit keeps 1 px (FIT_EPS) and reads whole-pixel scrollWidths.
    if (hidden) assert(roomFor() < 2, c + ' px: hidden although it fits with the counter (room ' + roomFor().toFixed(1) + ')');
    else assert(n.clear(), c + ' px: shown although the bar does not fit with it');
  }
  // One switch on the way up, at the same width as on the way down.
  const up = seen.indexOf(false);
  assert(up > 0 && seen.slice(up).every(h => !h), 'growing: the counter came back and left again: ' + seen.join(''));
  for (let c = 1400; c >= 1101; c--) {
    n.setClient(c); n.frame(); n.settle();
    assert.strictEqual(n.counterHidden(), seen[c - 1101], c + ' px: shrinking gives a different answer than growing');
  }
});

test('no flicker and no loop: one run hides it, then quiet; triggers that change nothing keep it as it is', () => {
  const n = narrowBar('analytics');
  n.setClient(1300); n.frame(); n.settle();
  assert(!n.counterHidden(), 'precondition: the counter fits at 1300 px');
  const r0 = n.runs();
  n.setClient(1150);
  n.frame(); n.settle();
  assert(n.counterHidden(), 'the counter is not hidden at 1150 px');
  assert.strictEqual(n.runs() - r0, 1, 'hiding the counter took ' + (n.runs() - r0) + ' runs');
  for (let i = 0; i < 30; i++) n.frame();
  assert.strictEqual(n.runs() - r0, 1, 'the bar kept fitting itself after the counter was hidden');
  // A stats update, a route change and fonts all reach the scheduler: each
  // run shows the counter, measures and hides it again in the same task, so
  // between frames it is never seen shown.
  for (let i = 0; i < 30; i++) {
    n.fire(i % 2 ? 'resize' : 'hashchange');
    const before = n.runs();
    n.frame();
    assert.strictEqual(n.runs() - before, 1, 'frame ' + i + ': the trigger did not run the fit');
    assert(n.counterHidden(), 'frame ' + i + ': the counter showed between frames');
  }
  for (let i = 0; i < 30; i++) n.frame();
  assert.strictEqual(n.pending(), 0, 'a run is still queued after 30 quiet frames');
});

test('hiding the counter keeps its text and adds no live region', () => {
  const n = narrowBar('analytics');
  n.navStats.textContent = '234567 pkts · 2345 nodes · 45 obs';
  n.setClient(1150); n.frame(); n.settle();
  assert(n.counterHidden(), 'precondition: hidden at 1150 px');
  assert.strictEqual(n.navStats.textContent, '234567 pkts · 2345 nodes · 45 obs', 'the text changed when it was hidden');
  n.setClient(1400); n.frame(); n.settle();
  assert(!n.counterHidden(), 'precondition: shown at 1400 px');
  assert.strictEqual(n.navStats.textContent, '234567 pkts · 2345 nodes · 45 obs', 'the text changed when it returned');
  ['aria-live', 'role', 'aria-hidden'].forEach(k => assert.strictEqual(n.navStats.getAttribute(k), null, k + ' set on the counter'));
});

test('768–1100 px and phones: the fit never hides the counter itself (the CSS does)', () => {
  for (const vw of [1024, 375]) {
    const n = boot({ viewport: vw });
    n.brand.w = 200; n.statsLand(); n.settle();
    assert(!n.counterHidden(), vw + ' px: .sr-only set by the fit');
  }
});

test('without ResizeObserver the nav still boots and fits on resize', () => {
  const n = boot({ noResizeObserver: true });
  n.statsLand();
  n.fresh();
  assert(n.clear(), 'not clear after a resize');
});

console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
