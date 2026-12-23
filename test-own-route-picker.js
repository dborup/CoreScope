/* test-own-route-picker.js — unit tests for public/own-route-picker.js
 * the picker of the owner's own route, drawn into a small
 * fake DOM: loading and its failures, the observer it starts at, the
 * route's steps and the mark on a link without evidence, the choices and
 * the search, a typed prefix, taking a hop away, the end at maxHops, the
 * line saying whether the server takes the route, and what it tells the
 * page. The node page's E2E (test-node-telemetry-e2e.js, 13c) taps it in a
 * browser.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}

// A document of plain elements: children, attributes, listeners run by
// fire(type), textContent that clears the children when set.
function makeDoc() {
  const doc = { activeElement: null };
  doc.createElement = function (tag) {
    const n = {
      tagName: String(tag).toUpperCase(), children: [], attrs: {}, listeners: {}, className: '', hidden: false, disabled: false,
      value: '', type: '', selected: false, placeholder: '', autocomplete: '', spellcheck: true, _text: '',
      appendChild(c) { n.children.push(c); return c; },
      setAttribute(k, v) { n.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(n.attrs, k) ? n.attrs[k] : null; },
      addEventListener(t, f) { (n.listeners[t] = n.listeners[t] || []).push(f); },
      fire(t) { (n.listeners[t] || []).forEach((f) => f({ target: n })); },
      focus() { doc.activeElement = n; },
    };
    Object.defineProperty(n, 'textContent', {
      get() { return n.children.length ? n.children.map((c) => c.textContent).join('') : n._text; },
      set(v) { n.children = []; n._text = String(v); },
    });
    return n;
  };
  return doc;
}
function all(root, id) {
  const out = [];
  (function walk(n) {
    if (n.attrs && n.attrs['data-testid'] === id) out.push(n);
    (n.children || []).forEach(walk);
  })(root);
  return out;
}
const one = (root, id) => all(root, id)[0] || null;
const tick = () => new Promise((r) => setImmediate(r));

const doc = makeDoc();
const ctx = { window: {}, console: console };
vm.createContext(ctx);
for (const f of ['public/own-route.js', 'public/own-route-picker.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const P = ctx.window.OwnRoutePicker;

const key = (c) => c.repeat(64);
const BENCH = 'B0B0' + 'B'.repeat(60);
const OTHER = 'C1C1' + 'C'.repeat(60);
function answer(over) {
  const fill = [];
  for (let i = 0; i < 14; i++) {
    const prefix = 'a0' + (16 + i).toString(16);
    fill.push({ prefix: prefix, pubkey: prefix + '0'.repeat(60), name: 'Filler ' + String(i).padStart(2, '0'), hearsTarget: null });
  }
  return Object.assign({
    target: key('1'), maxHops: 2, needsEvidence: false,
    observers: [
      { observer: BENCH, observerName: 'Bench', iata: 'CPH', heardTarget: true, snr: 4, hears: [{ prefix: '3333', snr: 5 }] },
      { observer: OTHER, observerName: 'Other', iata: '', heardTarget: false, snr: null, hears: [] },
    ],
    repeaters: [
      { prefix: '3333', pubkey: key('3'), name: 'First', hearsTarget: null },
      { prefix: '4444', pubkey: key('4'), name: 'Second', hearsTarget: { evidence: 'neighbour_list', snr: 7 } },
    ].concat(fill),
    links: [{ a: '3333', b: '4444', evidence: 'neighbour_graph', snr: 6 }],
  }, over || {});
}
async function picker(opts) {
  const changes = [];
  const p = P.create(Object.assign({ doc: doc, load: () => Promise.resolve({ status: 200, body: answer() }), onChange: (s) => changes.push(JSON.parse(JSON.stringify(s))) }, opts || {}));
  await tick();
  await tick();
  return { p, el: p.el, changes };
}
const texts = (root, id) => all(root, id).map((n) => n.textContent);
const steps = (root) => one(root, 'own-route-steps').children.map((n) => n.textContent);
const prefixes = (root) => all(root, 'own-route-choice').map((n) => n.getAttribute('data-prefix'));
const choice = (root, prefix) => all(root, 'own-route-choice').filter((n) => n.getAttribute('data-prefix') === prefix)[0];
const type = (root, text) => { const s = one(root, 'own-route-search'); s.value = text; s.fire('input'); };

(async function main() {
  console.log('\n=== own-route-picker.js ===\n');

  console.log('-- loading --');
  {
    let resolve;
    const p = P.create({ doc: doc, load: () => new Promise((r) => { resolve = r; }) });
    assert(p.el.textContent === 'Loading the repeaters MeshView can send through…' && p.el.getAttribute('data-testid') === 'own-route', 'loading first');
    await tick();
    resolve({ status: 200, body: answer() });
    await tick(); await tick();
    assert(one(p.el, 'own-route-search'), 'drawn once loaded');
  }
  for (const [r, want] of [[{ status: 401 }, 'You are signed out. Sign in again.'], [{ status: 404 }, 'Own routes are off on this site.'],
    [{ status: 500 }, 'Could not load the repeaters MeshView can send through. Reload the page to try again.'],
    [{ status: 200, body: { target: 'x' } }, 'Could not load the repeaters MeshView can send through. Reload the page to try again.']]) {
    const { el, changes } = await picker({ load: () => Promise.resolve(r) });
    eq(texts(el, 'own-route-error'), [want], 'answer ' + JSON.stringify(r));
    assert(changes.length === 1 && changes[0].usable.reason === 'no_index', 'told the page it has no route');
  }
  {
    const { el } = await picker({ load: () => Promise.reject(new Error('down')) });
    eq(texts(el, 'own-route-error'), ['Could not reach CoreScope. Reload the page to try again.'], 'no answer at all');
  }
  {
    const { el } = await picker({ load: () => Promise.resolve({ status: 200, body: answer({ observers: [] }) }) });
    eq(texts(el, 'own-route-none'), ['No observer offers remote access now, so no route can start anywhere.'], 'no observer');
  }

  console.log('-- the start --');
  {
    const { el, changes, p } = await picker();
    const sel = one(el, 'own-route-observer');
    eq(sel.children.map((o) => [o.value, o.textContent, o.selected]), [[BENCH, 'Bench (CPH) · hears this repeater', true], [OTHER, 'Other', false]],
      'the observers, the first picked');
    eq(steps(el), ['Bench (CPH)', 'This repeaterheard directly by Bench (CPH), SNR 4.0 dB'], 'direct, heard');
    eq(changes, [{ observer: BENCH, chain: [], usable: { ok: true, unproven: 0 } }], 'the page is told once it is loaded');
    sel.value = OTHER;
    sel.fire('change');
    eq(steps(el), ['Other', 'This repeaterno evidence they hear each other'], 'another observer, with no evidence: a mark');
    eq(texts(el, 'own-route-unproven'), ['no evidence they hear each other'], 'the mark has its test id');
    eq(texts(el, 'own-route-state'), ['MeshView has no evidence for one link of this route. It can still send along it, but the packets may not get through.'],
      'the state line says so');
    eq(p.selection(), { observer: OTHER, chain: [], usable: { ok: true, unproven: 1 } }, 'the selection follows');
    assert(changes.length === 2, 'the page is told of the change');
  }
  {
    const { el } = await picker({ observer: OTHER.toLowerCase(), label: 'Hill' });
    assert(one(el, 'own-route-observer').children[1].selected, 'opts.observer is picked, any case');
    eq(steps(el)[1], 'Hill (this repeater)no evidence they hear each other', "the node's name");
  }
  {
    // A saved link names an observer that no longer offers remote access.
    // It stays, picked and unavailable, with the reason; nothing is usable
    // until the owner picks another, and the page is told the same route
    // (so its link is not rewritten to another observer).
    const GONE = 'D2D2' + 'D'.repeat(60);
    const { el, changes, p } = await picker({ observer: GONE.toLowerCase(), chain: ['3333'] });
    const sel = one(el, 'own-route-observer');
    eq(sel.children.map((o) => [o.value, o.textContent, o.selected, o.disabled]),
      [[GONE, 'D2D2DDDD · does not offer remote access now', true, true], [BENCH, 'Bench (CPH) · hears this repeater', false, false], [OTHER, 'Other', false, false]],
      'the missing observer stays, picked and unavailable');
    eq(texts(el, 'own-route-state'), ['That observer does not offer remote access now. Pick another.'], 'the state line says why');
    eq(changes.map((c) => [c.observer, c.chain, c.usable.ok, c.usable.reason]), [[GONE, ['3333'], false, 'no_observer']],
      'the page is told the route of the link, not usable');
    sel.value = BENCH;
    sel.fire('change');
    eq([p.selection().observer, p.selection().usable.ok], [BENCH, true], 'the owner picks another, and it is usable');
    eq(one(el, 'own-route-observer').children.map((o) => o.value), [BENCH, OTHER], 'the missing one is gone once another is picked');
  }

  console.log('-- choices and the search --');
  {
    const { el, changes } = await picker();
    eq(prefixes(el).slice(0, 3), ['3333', 'a010', 'a011'], 'the heard one first, then by name');
    assert(prefixes(el).length === P.SHOWN, 'at most ' + P.SHOWN + ' drawn');
    eq(texts(el, 'own-route-more'), ['4 more. Type a name or prefix to narrow the list.'], 'the rest counted');
    eq(choice(el, '3333').textContent, 'First (3333)heard directly by Bench (CPH), SNR 5.0 dB', 'a choice with evidence');
    assert(!choice(el, '3333').className.split(' ').includes('or-unproven'), 'not in the warning colour');
    eq(choice(el, '4444') && choice(el, '4444').textContent, undefined, 'past the first 12: not drawn');
    type(el, 'sec');
    eq(prefixes(el), ['4444'], 'by name');
    eq(choice(el, '4444').textContent, 'Second (4444)no evidence they hear each other · hears this repeater', 'no evidence, but it hears the node');
    assert(choice(el, '4444').className.split(' ').includes('or-unproven'), 'a choice without evidence in the warning colour');
    assert(one(el, 'own-route-typed').hidden && !one(el, 'own-route-more'), 'no typed line, no more line');
    type(el, 'ABCD');
    eq(texts(el, 'own-route-typed'), ['MeshView cannot send through a repeater with the prefix abcd.'], 'an unknown prefix: no name');
    assert(!one(el, 'own-route-typed').hidden && !prefixes(el).length, 'shown, and no choice');
    type(el, 'zz');
    eq(texts(el, 'own-route-typed'), ['A prefix is 4 hex digits, 0–9 and a–f.'], 'not hex, nothing matches');
    type(el, 'b0b0');
    eq(texts(el, 'own-route-typed'), ['b0b0 is the observer’s own prefix.'], "the observer's prefix");
    type(el, 'qqqqqq');
    assert(one(el, 'own-route-choices').textContent === '' && !one(el, 'own-route-typed').hidden, 'nothing but the typed line');
    type(el, 'ab1');
    eq(one(el, 'own-route-choices').textContent, 'No repeater matches.', 'no match and no typed line');
    assert(one(el, 'own-route-typed').hidden, 'a prefix still being typed says nothing yet');
    type(el, '33');
    choice(el, '3333').fire('click');
    eq(steps(el), ['Bench (CPH)', 'First (3333)heard directly by Bench (CPH), SNR 5.0 dB', 'This repeaterno evidence they hear each other'], 'a hop taken');
    assert(one(el, 'own-route-search').value === '' && doc.activeElement === one(el, 'own-route-search'), 'the search is empty again, and has the focus');
    eq(changes[changes.length - 1], { observer: BENCH, chain: ['3333'], usable: { ok: true, unproven: 1 } }, 'the page is told');
    eq(prefixes(el).slice(0, 2), ['4444', 'a010'], 'next: the link from the hop first');
    type(el, '3333');
    eq(texts(el, 'own-route-typed'), ['3333 is in the route already.'], 'one already in the route');
    type(el, '');
    choice(el, '4444').fire('click');
    eq(texts(el, 'own-route-full'), ['The route has the most repeaters in between this site allows (2).'], 'full at maxHops');
    assert(!one(el, 'own-route-search') && !one(el, 'own-route-unproven'), 'no search when full; every link proven');
    eq(steps(el)[3], 'This repeaterin a neighbour list, SNR 7.0 dB', 'the last link by the list');
    eq(texts(el, 'own-route-state'), [''], 'nothing to say on a proven route');
    one(el, 'own-route-remove').fire('click');
    eq(changes[changes.length - 1].chain, ['3333'], 'taken away again');
    one(el, 'own-route-remove').fire('click');
    assert(!one(el, 'own-route-remove'), 'no Remove on a direct route');
  }
  {
    const { el } = await picker({ load: () => Promise.resolve({ status: 200, body: answer({ maxHops: 0 }) }) });
    eq(texts(el, 'own-route-full'), ['This site sends only directly, through no repeater in between.'], 'maxHops 0');
  }
  {
    const { el } = await picker({ load: () => Promise.resolve({ status: 200, body: answer({ repeaters: [] }) }) });
    eq(one(el, 'own-route-choices').textContent, 'No repeater MeshView can send through is known.', 'none known');
  }

  console.log('-- needsEvidence --');
  {
    const { el, p } = await picker({ load: () => Promise.resolve({ status: 200, body: answer({ needsEvidence: true }) }), chain: ['4444'] });
    eq(p.selection().usable, { ok: false, reason: 'needs_evidence', unproven: 1 }, 'a route from the link without evidence');
    eq(texts(el, 'own-route-state'), ['This site takes an own route only when every link has evidence. Pick repeaters with evidence.'], 'says why');
    assert(one(el, 'own-route-state').getAttribute('data-ok') === 'false', 'marked as not taken');
    one(el, 'own-route-remove').fire('click');
    assert(!choice(el, '3333').disabled && choice(el, 'a010').disabled, 'only a step with evidence can be picked');
    eq(choice(el, 'a010').textContent, 'Filler 00 (a010)no evidence they hear each other · not allowed here', 'and says why');
  }
  {
    const { el } = await picker({ chain: ['abcd'] });
    eq(texts(el, 'own-route-state'), ['MeshView cannot send through one of the repeaters in the route.'], 'a hop the answer does not have');
    eq(steps(el)[1], 'abcdno evidence they hear each other', 'shown by its prefix');
  }

  console.log('-- disabled while the page is busy --');
  {
    const { el, p } = await picker({ chain: ['3333'] });
    p.setDisabled(true);
    assert(one(el, 'own-route-observer').disabled && one(el, 'own-route-search').disabled && one(el, 'own-route-remove').disabled &&
      all(el, 'own-route-choice').every((b) => b.disabled), 'every control off');
    p.setDisabled(false);
    assert(!one(el, 'own-route-observer').disabled && !choice(el, '4444').disabled, 'and on again');
  }

  console.log('-- the map --');
  // A map factory that records what the picker asks of it.
  function fakeMap() {
    const m = { made: [], views: [], removed: 0 };
    m.factory = (el, pick) => {
      m.made.push({ el, pick });
      return { draw: (v) => m.views.push(JSON.parse(JSON.stringify(v))), remove: () => { m.removed++; } };
    };
    return m;
  }
  const placed = (over) => answer(Object.assign({ repeaters: [
    { prefix: '3333', pubkey: key('3'), name: 'First', lat: 55.6, lon: 12.5, hearsTarget: null },
    { prefix: '4444', pubkey: key('4'), name: 'Second', lat: 55.7, lon: 12.6, hearsTarget: { evidence: 'neighbour_list', snr: 7 } },
    { prefix: '5555', pubkey: key('5'), name: 'Third', lat: 0, lon: 0, hearsTarget: null },
  ] }, over || {}));
  const mapBox = (el) => one(el, 'own-route-map');
  const shown = (el) => { const m = mapBox(el); return !!m && !findParent(el, m).hidden; };
  function findParent(root, node) {
    let hit = null;
    (function walk(n) { (n.children || []).forEach((c) => { if (c === node) hit = n; walk(c); }); })(root);
    return hit;
  }
  {
    const { el } = await picker({ load: () => Promise.resolve({ status: 200, body: placed() }) });
    eq(mapBox(el), null, 'without opts.map: no map (the admin console)');
  }
  {
    const m = fakeMap();
    let resolve;
    const p = P.create({ doc, map: m.factory, load: () => new Promise((r) => { resolve = r; }) });
    assert(mapBox(p.el) && !shown(p.el) && m.made.length === 0, 'with it: its element, hidden and not made while loading');
    await tick();
    resolve({ status: 200, body: placed() });
    await tick(); await tick();
    assert(shown(p.el) && m.made.length === 1 && m.made[0].el === mapBox(p.el), 'shown once loaded, made once, into that element');
    eq(mapBox(p.el).getAttribute('aria-label'), 'Map of the repeaters the route can go through next. Tap one to add it; the list below has the same choices.',
      'says the list has the same choices');
    const v = m.views[m.views.length - 1];
    eq([v.chain, v.links, v.choices.map((c) => [c.prefix, c.evidence, c.allowed]), v.disabled],
      [[], [true], [['3333', true, true], ['4444', false, true]], false], 'the choices with a position, by their evidence; 0,0 is none');
    const box = mapBox(p.el);
    const kids = p.el.children.slice();
    assert(m.made[0].pick('3333') === true, 'a tap picks');
    eq(steps(p.el), ['Bench (CPH)', 'First (3333)heard directly by Bench (CPH), SNR 5.0 dB', 'This repeaterno evidence they hear each other'], 'as a hop');
    assert(mapBox(p.el) === box && p.el.children[1] === kids[1] && m.made.length === 1, 'the map stays where it was, not made again');
    const w = m.views[m.views.length - 1];
    eq([w.chain, w.links, w.choices.map((c) => c.prefix)], [[{ prefix: '3333', name: 'First', lat: 55.6, lon: 12.5 }], [true, false], ['4444']],
      'redrawn with the chain and the links');
    assert(m.made[0].pick('3333') === false && m.made[0].pick('abcd') === false, 'not one in the route already, nor one not offered');
    assert(m.made[0].pick('4444') === true, 'the next');
    eq(texts(p.el, 'own-route-full'), ['The route has the most repeaters in between this site allows (2).'], 'until maxHops');
    eq(m.views[m.views.length - 1].choices, [], 'then nothing to tap');
    assert(m.made[0].pick('a010') === false, 'and a tap does nothing');
    one(p.el, 'own-route-remove').fire('click');
    p.setDisabled(true);
    eq(m.views[m.views.length - 1].disabled, true, 'told when busy');
    assert(m.made[0].pick('4444') === false && steps(p.el).length === 3, 'and a tap then does nothing');
    p.setDisabled(false);
    p.destroy();
    eq(m.removed, 1, 'destroy removes the map');
    assert(m.made[0].pick('4444') === false, 'and a late tap does nothing');
    p.setDisabled(true);
    eq(m.made.length, 1, 'nor is it made again');
  }
  {
    const m = fakeMap();
    const { el } = await picker({ map: m.factory, load: () => Promise.resolve({ status: 200, body: placed({ needsEvidence: true }) }) });
    eq(m.views[0].choices.map((c) => [c.prefix, c.allowed]), [['3333', true], ['4444', false]], 'with needsEvidence: one without evidence is not allowed');
    assert(m.made[0].pick('4444') === false && steps(el).length === 2, 'and a tap on it does nothing');
  }
  for (const [what, body] of [['maxHops 0', placed({ maxHops: 0 })], ['no repeater with a position', answer()],
    ['no observer', placed({ observers: [] })]]) {
    const m = fakeMap();
    const { el } = await picker({ map: m.factory, load: () => Promise.resolve({ status: 200, body }) });
    assert(!shown(el) && m.made.length === 0, 'no map with ' + what);
  }
  {
    const m = fakeMap();
    const { el } = await picker({ map: m.factory, load: () => Promise.resolve({ status: 500 }) });
    assert(!shown(el) && m.made.length === 0, 'nor after an error');
  }
  {
    const m = fakeMap();
    let resolve;
    const p = P.create({ doc, map: m.factory, load: () => new Promise((r) => { resolve = r; }), onChange: () => { throw new Error('told after destroy'); } });
    await tick();
    p.destroy();
    resolve({ status: 200, body: placed() });
    await tick(); await tick();
    assert(m.made.length === 0 && one(p.el, 'own-route-search') === null, 'an answer after destroy draws nothing and tells nothing');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
