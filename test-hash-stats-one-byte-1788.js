/* test-hash-stats-one-byte-1788.js
 *
 * #1788: Analytics → Hash Stats lists the nodes that still send with a 1-byte
 * path hash ("Still on 1-byte"), from the server's oneByteNodes, next to the
 * Multi-Byte Hash Adopters. Contract pinned here, on the REAL analytics.js
 * (renderHashSizes) in a vm:
 * - the card comes right after the adopters and before Top Path Hops, with
 *   the columns Node, Role, Multi-byte evidence, 1-byte adverts, Last advert,
 *   rows in the server's order;
 * - 10 rows, then "Show all N" (aria-expanded) that shows and hides the rest;
 * - the adopters list's filter (All / Confirmed / Suspected / Unknown from
 *   multiByteCapability; a node without a record is Unknown), with counts,
 *   aria-pressed, deep-linked as ?obf= (default left out, unknown values are
 *   the default and never reach markup);
 * - an older server's answer without oneByteNodes shows no card; an empty
 *   list says so; names and roles are escaped;
 * - the wording repeats the node page's "2- or 3-byte" recommendation and
 *   blames no one.
 * - #1877: a redraw of the tab on the same filter keeps "Show all" open with
 *   the focus on it; a redraw that draws another filter starts folded.
 *
 * ANALYTICS_JS=<path> runs it against another analytics.js (red-first check).
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const ANALYTICS_JS = process.env.ANALYTICS_JS || 'public/analytics.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message || e)); }
}

const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60 * 1000;

// 12 nodes in the server's order (most 1-byte adverts first).
const STATUS = ['suspected', 'unknown', 'confirmed', null];
const NODES = Array.from({ length: 12 }, (_, i) => ({
  pubkey: 'pk' + String(i).padStart(2, '0'),
  name: 'Node ' + i,
  role: i % 3 === 0 ? 'companion' : 'repeater',
  oneBytePackets: 40 - i,
  lastAdvert: iso((i + 1) * MIN),
}));
NODES[11].name = '<img src=x onerror=alert(1)>';
NODES[11].role = '<b>r</b>';
const CAPS = NODES.map((n, i) => (STATUS[i % 4] ? { pubkey: n.pubkey, status: STATUS[i % 4] } : null)).filter(Boolean);
const statusOf = (pk) => { const c = CAPS.find((x) => x.pubkey === pk); return c ? c.status : 'unknown'; };

function answer(over) {
  return Object.assign({
    total: 10, distribution: { 1: 5, 2: 4, 3: 1 }, distributionByRepeaters: { 1: 8, 2: 3, 3: 0 },
    hourly: [], topHops: [], multiByteNodes: [], multiByteCapability: CAPS, oneByteNodes: NODES,
  }, over || {});
}

// A tiny stand-in for the card's DOM: elements are rebuilt from the markup
// the code wrote, so every check reads what the page would show. doc gets
// the focus (#1877).
function cardDom(el, doc) {
  const html = () => el.innerHTML;
  const wrap = { innerHTML: '' };
  {
    const h = html();
    const a = h.indexOf('<div id="oneByteTableWrap">');
    if (a >= 0) wrap.innerHTML = h.slice(a + '<div id="oneByteTableWrap">'.length, h.indexOf('<h3>Top Path Hops</h3>'));
  }
  let filterButtons = null;
  let filters = null;
  const cache = { key: null, btn: null, more: null, count: null };
  function showAllParts() {
    if (cache.key === wrap.innerHTML) return cache;
    cache.key = wrap.innerHTML;
    const m = /<button[^>]*class="[^"]*one-byte-show-all[^"]*"([^>]*)>([^<]*)<\/button>/.exec(wrap.innerHTML);
    cache.btn = m ? element({ 'aria-expanded': /aria-expanded="([^"]*)"/.exec(m[0])[1] }, m[2]) : null;
    cache.more = /<tbody id="oneByteMore" hidden>/.test(wrap.innerHTML) ? element({}, '') : null;
    if (cache.more) {
      cache.more.hidden = true;
      Object.defineProperty(cache.more, 'childElementCount', { get() { return (this.innerHTML.match(/<tr /g) || []).length; } });
    }
    const c = /<span class="text-muted" id="oneByteCount">([^<]*)<\/span>/.exec(wrap.innerHTML);
    cache.count = c ? element({}, c[1]) : null;
    return cache;
  }
  function element(attrs, text) {
    const listeners = {};
    return {
      attrs: Object.assign({}, attrs), textContent: text, innerHTML: '', hidden: false,
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
      click() { (listeners.click || []).forEach((fn) => fn({ target: this })); },
      focus() { doc.activeElement = this; },
      scrollIntoView() {}, listeners,
    };
  }
  const section = {
    querySelector(sel) {
      if (sel === '#oneByteTableWrap') return wrap;
      if (sel === '.one-byte-show-all') return showAllParts().btn;
      if (sel === '#oneByteMore') return showAllParts().more;
      if (sel === '#oneByteCount') return showAllParts().count;
      if (sel === '#oneByteFilters') {
        if (!/id="oneByteFilters"/.test(html())) return null;
        if (!filters) {
          filterButtons = [];
          const re = /<button type="button" class="([^"]*)" data-ob-filter="([^"]*)" aria-pressed="([^"]*)">([\s\S]*?)<\/button>/g;
          let m;
          while ((m = re.exec(html()))) {
            const cls = new Set(m[1].split(' '));
            const b = element({ 'aria-pressed': m[3] }, strip(m[4]));
            b.dataset = { obFilter: m[2] };
            b.classList = { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
            filterButtons.push(b);
          }
          filters = element({}, '');
          filters.querySelectorAll = () => filterButtons;
        }
        return filters;
      }
      return null;
    },
  };
  el.querySelector = (sel) => (sel === '#oneByteSection' && /id="oneByteSection"/.test(html()) ? section : null);
  return {
    wrap, section,
    showAll: () => showAllParts(),
    filterButtons: () => { section.querySelector('#oneByteFilters'); return filterButtons; },
    clickFilter(f) {
      const fl = section.querySelector('#oneByteFilters');
      const b = filterButtons.find((x) => x.dataset.obFilter === f);
      (fl.listeners.click || []).forEach((fn) => fn({ target: { closest: (s) => (s === '[data-ob-filter]' ? b : null) } }));
    },
  };
}

function env(hash) {
  const ctx = {
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: {
      readyState: 'complete', body: { appendChild() {} }, head: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
      documentElement: { style: {}, getAttribute: () => null, setAttribute() {} },
    },
    console: { log() {}, warn() {}, error() {} }, Date, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance: { now: () => 0 }, Map, Set, Promise, URLSearchParams, Infinity, NaN,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: hash || '#/analytics?tab=hashsizes' },
    history: { state: null, replaceState(st, _t, url) { ctx.history.state = st; ctx.location.hash = url; } },
    CustomEvent: class CustomEvent {}, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    registerPage() {}, fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.createContext(ctx);
  const load = (f) => { vm.runInContext(fs.readFileSync(f, 'utf8'), ctx); for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k]; };
  load('public/roles.js');
  load('public/url-state.js');
  try { load('public/app.js'); } catch (e) { /* DOM-only tail */ }
  ctx.registerPage = () => {};
  load(ANALYTICS_JS);
  const render = ctx._analyticsRenderHashSizes;
  assert.strictEqual(typeof render, 'function', '_analyticsRenderHashSizes not exposed');
  return {
    ctx,
    mount(data) {
      const el = { innerHTML: '' };
      el.querySelector = () => null;
      const dom = { el };
      // renderHashSizes writes el.innerHTML, then wires the card: give the
      // element its querySelector as soon as the markup is there.
      let markup = '';
      Object.defineProperty(el, 'innerHTML', {
        get: () => markup,
        set: (v) => { markup = v; dom.card = cardDom(el, ctx.document); },
      });
      render(el, data);
      return dom;
    },
    // #1877: renderHashSizes again on the mounted card, as a theme-refresh
    // does. Before it writes the new markup, oneByteListKeep reads the old
    // card's "Show all" and pressed filter through these two selectors.
    redraw(dom, data) {
      const old = dom.card;
      const own = dom.el.querySelector;
      dom.el.querySelector = (sel) => {
        if (sel === '#oneByteSection .one-byte-show-all') return old.showAll().btn;
        if (sel === '#oneByteFilters [aria-pressed="true"]') return old.filterButtons().find((b) => b.getAttribute('aria-pressed') === 'true') || null;
        return own(sel);
      };
      render(dom.el, data);
      return dom;
    },
    params: () => Object.fromEntries(new URLSearchParams(ctx.location.hash.split('?')[1] || '')),
  };
}

const strip = (s) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

function parseRows(html) {
  const rows = [];
  const trRe = /<tr class="clickable-row"[^>]*data-value="#\/nodes\/([^"]*)"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html))) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let c;
    // What a screen reader reads: the aria-hidden copy of the role under
    // the name (shown only on a phone) is left out.
    while ((c = tdRe.exec(m[2]))) cells.push(strip(c[1].replace(/<span[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, '')));
    rows.push({ pubkey: decodeURIComponent(m[1]), cells, raw: m[2] });
  }
  return rows;
}
function cardHtml(html) {
  const a = html.indexOf('id="oneByteSection"');
  assert.ok(a >= 0, 'no "Still on 1-byte" card');
  return html.slice(a, html.indexOf('<h3>Top Path Hops</h3>'));
}

console.log('\n=== #1788 Hash Stats "Still on 1-byte" (renderHashSizes) ===');

test('the card sits after the adopters and before Top Path Hops, with its five columns', () => {
  const e = env();
  const html = e.mount(answer()).el.innerHTML;
  const adopters = html.indexOf('Multi-Byte Hash Adopters');
  const card = html.indexOf('Still on 1-byte');
  const hops = html.indexOf('Top Path Hops');
  assert.ok(adopters >= 0 && card > adopters && hops > card, 'order adopters ' + adopters + ', card ' + card + ', hops ' + hops);
  const heads = [];
  const re = /<th scope="col"(?: class="[^"]*")?>([^<]*)<\/th>/g;
  let m;
  const c = cardHtml(html);
  while ((m = re.exec(c))) heads.push(m[1]);
  assert.deepStrictEqual(heads, ['Node', 'Role', 'Multi-byte evidence', '1-byte adverts', 'Last advert']);
});

test('ten rows in the server order, each with its own cells', () => {
  const e = env();
  const rows = parseRows(cardHtml(e.mount(answer()).el.innerHTML));
  assert.deepStrictEqual(rows.map((r) => r.pubkey), NODES.slice(0, 10).map((n) => n.pubkey));
  rows.forEach((r, i) => {
    const n = NODES[i];
    const label = { confirmed: 'Confirmed', suspected: 'Suspected', unknown: 'Unknown' }[statusOf(n.pubkey)];
    assert.deepStrictEqual(r.cells, [n.name, n.role, label, String(n.oneBytePackets), e.ctx.timeAgo(n.lastAdvert)], 'row ' + i);
  });
});

test('on a phone the role can stand under the name: an aria-hidden copy in the Node cell, the Role column marked', () => {
  const e = env();
  const html = cardHtml(e.mount(answer()).el.innerHTML);
  assert.ok(/<th scope="col" class="one-byte-role-col">Role<\/th>/.test(html), 'Role header not marked');
  parseRows(html).forEach((r, i) => {
    const td = /<td class="one-byte-name">([\s\S]*?)<\/td>/.exec(r.raw);
    assert.ok(td, 'row ' + i + ': no Node cell');
    const copy = /<span class="badge one-byte-role-inline"[^>]*aria-hidden="true">([^<]*)<\/span>/.exec(td[1]);
    assert.ok(copy && copy[1] === NODES[i].role, 'row ' + i + ': role copy ' + (copy && copy[1]));
    assert.ok(/<td class="one-byte-role-col">/.test(r.raw), 'row ' + i + ': Role cell not marked');
  });
});

test('"Show all 12" shows the other two rows and hides them again', () => {
  const e = env();
  const dom = e.mount(answer());
  const p = dom.card.showAll();
  assert.ok(p.btn && p.more && p.count, 'show-all parts missing');
  assert.strictEqual(p.btn.textContent, 'Show all 12');
  assert.strictEqual(p.btn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(p.count.textContent, '10 of 12');
  assert.ok(/aria-controls="oneByteMore"/.test(dom.el.innerHTML), 'button does not name the rows it controls');
  p.btn.click();
  assert.strictEqual(p.more.hidden, false);
  assert.deepStrictEqual(parseRows(p.more.innerHTML).map((r) => r.pubkey), ['pk10', 'pk11']);
  assert.strictEqual(p.btn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(p.btn.textContent, 'Show fewer');
  assert.strictEqual(p.count.textContent, '12 of 12');
  p.btn.click();
  assert.strictEqual(p.more.hidden, true);
  assert.strictEqual(p.btn.textContent, 'Show all 12');
});

test('ten nodes or fewer: no "Show all"', () => {
  const e = env();
  const html = e.mount(answer({ oneByteNodes: NODES.slice(0, 10) })).el.innerHTML;
  assert.ok(!/one-byte-show-all/.test(html) && !/oneByteMore/.test(html));
  assert.strictEqual(parseRows(cardHtml(html)).length, 10);
});

test('the filter buttons count the adopters list\'s evidence; a node without a record is Unknown', () => {
  const e = env();
  const dom = e.mount(answer());
  const btns = dom.card.filterButtons();
  const want = { all: 12, confirmed: 0, suspected: 0, unknown: 0 };
  NODES.forEach((n) => { want[statusOf(n.pubkey)]++; });
  assert.deepStrictEqual(btns.map((b) => b.dataset.obFilter), ['all', 'confirmed', 'suspected', 'unknown']);
  btns.forEach((b) => assert.ok(b.textContent.endsWith('(' + want[b.dataset.obFilter] + ')'), b.textContent));
  assert.strictEqual(btns[0].getAttribute('aria-pressed'), 'true');
  assert.ok(btns[0].classList.contains('active'));
});

test('a filter click shows only that evidence, presses the button and writes ?obf=', () => {
  const e = env();
  const dom = e.mount(answer());
  dom.card.clickFilter('suspected');
  const rows = parseRows(dom.card.wrap.innerHTML);
  const want = NODES.filter((n) => statusOf(n.pubkey) === 'suspected').map((n) => n.pubkey);
  assert.deepStrictEqual(rows.map((r) => r.pubkey), want);
  const btns = dom.card.filterButtons();
  assert.deepStrictEqual(btns.map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'true', 'false']);
  assert.strictEqual(e.params().obf, 'suspected');
  assert.strictEqual(e.params().tab, 'hashsizes');
  dom.card.clickFilter('all');
  assert.strictEqual(e.params().obf, undefined, 'the default is left out of the URL');
  assert.strictEqual(parseRows(dom.card.wrap.innerHTML).length, 10);
});

test('after a filter click the new list\'s "Show all" works on that list', () => {
  const e = env();
  const dom = e.mount(answer());
  dom.card.clickFilter('unknown');
  const unknown = NODES.filter((n) => statusOf(n.pubkey) === 'unknown');
  assert.ok(unknown.length <= 10, 'fixture assumption');
  assert.strictEqual(dom.card.showAll().btn, null, 'no "Show all" for ' + unknown.length + ' rows');
  dom.card.clickFilter('all');
  const p = dom.card.showAll();
  p.btn.click();
  assert.deepStrictEqual(parseRows(p.more.innerHTML).map((r) => r.pubkey), ['pk10', 'pk11']);
});

test('?obf= opens the card on that filter; an unknown value is All and never reaches markup', () => {
  let e = env('#/analytics?tab=hashsizes&obf=confirmed');
  let html = e.mount(answer()).el.innerHTML;
  const want = NODES.filter((n) => statusOf(n.pubkey) === 'confirmed').map((n) => n.pubkey);
  assert.deepStrictEqual(parseRows(cardHtml(html)).map((r) => r.pubkey), want);
  assert.ok(/data-ob-filter="confirmed" aria-pressed="true"/.test(html));
  e = env('#/analytics?tab=hashsizes&obf=%3Cscript%3E');
  html = e.mount(answer()).el.innerHTML;
  assert.ok(!/<script>/i.test(html) && !/%3Cscript/i.test(html));
  assert.ok(/data-ob-filter="all" aria-pressed="true"/.test(html));
  assert.strictEqual(e.params().obf, undefined);
});

// #1877: the tab is drawn again on theme-refresh. A redraw on the same
// filter opens the list again with the focus on its button; a redraw that
// draws another filter (?obf= changed between the two draws) is a new list
// and starts folded, as a filter click does.
test('#1877 a redraw on the same filter keeps "Show all" open, with the focus on it', () => {
  const e = env();
  const dom = e.mount(answer());
  dom.card.showAll().btn.click();
  dom.card.showAll().btn.focus();
  e.redraw(dom, answer());
  const p = dom.card.showAll();
  assert.strictEqual(p.btn.getAttribute('aria-expanded'), 'true', 'the redraw closed the list');
  assert.strictEqual(p.more.hidden, false);
  assert.strictEqual(p.count.textContent, '12 of 12');
  assert.strictEqual(e.ctx.document.activeElement, p.btn, 'the focus is not on the new button');
});

test('#1877 a redraw that draws another filter starts folded, without the focus', () => {
  // Every node Suspected, so both All and Suspected list 12 and have a "Show all".
  const allSuspected = answer({ multiByteCapability: NODES.map((n) => ({ pubkey: n.pubkey, status: 'suspected' })) });
  const e = env();
  const dom = e.mount(allSuspected);
  dom.card.showAll().btn.click();
  dom.card.showAll().btn.focus();
  e.ctx.location.hash = '#/analytics?tab=hashsizes&obf=suspected';
  e.redraw(dom, allSuspected);
  assert.strictEqual(dom.card.filterButtons().find((b) => b.getAttribute('aria-pressed') === 'true').dataset.obFilter, 'suspected');
  const p = dom.card.showAll();
  assert.ok(p.btn, 'set-up: the Suspected list has a "Show all"');
  assert.strictEqual(p.btn.getAttribute('aria-expanded'), 'false', 'All\'s open list opened the Suspected list');
  assert.strictEqual(p.more.hidden, true);
  assert.notStrictEqual(e.ctx.document.activeElement, p.btn, 'the focus moved to another list\'s button');
});

test('an older server without oneByteNodes shows no card; an empty list says so', () => {
  const e = env();
  const old = answer();
  delete old.oneByteNodes;
  assert.ok(!/oneByteSection/.test(e.mount(old).el.innerHTML));
  const html = e.mount(answer({ oneByteNodes: [] })).el.innerHTML;
  assert.ok(/No node is known to send with a 1-byte path hash\./.test(cardHtml(html)));
  assert.ok(!/oneByteFilters/.test(html));
});

test('names and roles are escaped', () => {
  const e = env();
  const dom = e.mount(answer());
  const p = dom.card.showAll();
  p.btn.click();
  assert.ok(!/<img src=x/.test(p.more.innerHTML) && /&lt;img src=x/.test(p.more.innerHTML), 'name not escaped');
  assert.ok(!/<b>r<\/b>/.test(p.more.innerHTML), 'role not escaped');
});

test('the wording follows the node page\'s recommendation and is neutral', () => {
  const e = env();
  const text = strip(cardHtml(e.mount(answer()).el.innerHTML));
  assert.ok(/2- or 3-byte path hash/.test(text), 'no "2- or 3-byte" recommendation: ' + text);
  assert.ok(/unknown is not listed/.test(text), 'unknown width not explained');
  assert.ok(!/\b(should|must|outdated|legacy|bad|wrong|offend|culprit)\b/i.test(text), 'judgemental wording: ' + text);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
