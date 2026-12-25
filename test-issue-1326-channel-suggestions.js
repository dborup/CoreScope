#!/usr/bin/env node
/* #1326 M4: the Channels page's suggestions (public/channel-suggestions.js).
 *
 * Loads the REAL file into a vm context with the fake DOM of
 * tests/fake-dom.js and checks the pure helpers and the row builder:
 *   - only meshguide rows with a valid name are suggestions; the catalogue
 *     stays apart;
 *   - ?suggest= and ?add= accept only what they should;
 *   - the usage text and the plain-words "how it was counted" line;
 *   - rows are built with textContent (a hostile place or name is text,
 *     never markup) and show "Added" instead of "+ Add" for a saved channel;
 *   - the block's title, open state, row cap and "Show all N".
 */
'use strict';

const assert = require('assert');
const { makeDoc, loadPublic } = require('./tests/fake-dom');

const win = loadPublic('channel-suggestions.js');
const CS = win.ChannelSuggestions;
assert(CS, 'window.ChannelSuggestions is defined');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}

// vm arrays have another realm's prototype: compare their JSON.
function same(a, b, msg) { assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, msg); }

const ago = (iso) => 'AGO(' + iso + ')';
const fyn = { channel: '#dk-fyn', source: 'meshguide', region: 'dk', place: 'Fyn', scope: 'dk-fyn',
  usage: { messages: 212, decoded: 200, macVerified: 12, days: 7, lastHeard: '2026-12-24T10:00:00Z', method: 'decoded+mac' } };
const dk = { channel: '#dk', source: 'meshguide', region: 'dk', place: 'Danmark', scope: 'dk', national: true,
  usage: { messages: 0, decoded: 0, macVerified: 0, days: 7, method: 'none' } };
const cat = { channel: '#antwerpen', region: 'be', description: 'Antwerp' };

console.log('#1326 M4 channel suggestions');

test('split: meshguide rows with a valid name are suggestions, the rest is catalogue', () => {
  const bad = [
    { channel: 'oresund', source: 'meshguide' },
    { channel: '#DK-Fyn', source: 'meshguide' },
    { channel: '#a<b', source: 'meshguide' },
    { channel: '#' + 'x'.repeat(32), source: 'meshguide' },
    null,
  ];
  const s = CS.split([fyn, cat, dk].concat(bad));
  same(s.suggestions.map((e) => e.channel), ['#dk-fyn', '#dk']);
  same(s.catalogue.map((e) => e.channel), ['#antwerpen']);
  same(CS.split(undefined), { suggestions: [], catalogue: [] });
});

test('parseSuggest: one of four area kinds and a short code, else empty', () => {
  assert.strictEqual(CS.parseSuggest('kommune:0265'), 'kommune:0265');
  assert.strictEqual(CS.parseSuggest('postnr:4000'), 'postnr:4000');
  assert.strictEqual(CS.parseSuggest('landsdel:218540'), 'landsdel:218540');
  assert.strictEqual(CS.parseSuggest('dkregion:1085'), 'dkregion:1085');
  for (const v of [null, '', 'kommune:', 'kommune', 'city:0265', 'kommune:02 65', 'kommune:<b>', 'postnr:' + '1'.repeat(11), 'kommune:0265&x=1']) {
    assert.strictEqual(CS.parseSuggest(v), '', JSON.stringify(v));
  }
});

test('pickAdd: only a name in the current suggestion list, exactly', () => {
  const list = [fyn, dk];
  assert.strictEqual(CS.pickAdd('#dk-fyn', list), '#dk-fyn');
  assert.strictEqual(CS.pickAdd('#dk', list), '#dk');
  for (const v of ['#DK-FYN', 'dk-fyn', '#dk-fyn ', '#secret', '', null, undefined]) {
    assert.strictEqual(CS.pickAdd(v, list), '', JSON.stringify(v));
  }
  assert.strictEqual(CS.pickAdd('#dk-fyn', []), '');
});

test('order: the area\'s rows first, then the others, each once', () => {
  const sjl = { channel: '#dk-sjaelland', source: 'meshguide' };
  const o = CS.order([fyn, sjl, dk], [sjl, dk, { channel: '#unlisted', source: 'meshguide' }]);
  same(o.area.map((e) => e.channel), ['#dk-sjaelland', '#dk']);
  same(o.rest.map((e) => e.channel), ['#dk-fyn']);
  const none = CS.order([fyn, dk], null);
  same(none.area, []);
  same(none.rest.map((e) => e.channel), ['#dk-fyn', '#dk']);
});

test('usageText: messages, window and last heard', () => {
  assert.strictEqual(CS.usageText(fyn.usage, ago), '212 messages in 7 days · last heard AGO(2026-12-24T10:00:00Z)');
  assert.strictEqual(CS.usageText({ messages: 1, days: 7, method: 'decoded' }, ago), '1 message in 7 days');
  assert.strictEqual(CS.usageText({ messages: 3, days: 2, method: 'mac' }, ago), '3 messages in the last 2 days');
  assert.strictEqual(CS.usageText({ messages: 3, days: 1, method: 'mac' }, ago), '3 messages in the last day');
  assert.strictEqual(CS.usageText(dk.usage, ago), 'No messages heard here in 7 days');
  assert.strictEqual(CS.usageText({ messages: 0, days: 3, method: 'none' }, ago), 'No messages heard here in the last 3 days');
  assert.strictEqual(CS.usageText({ messages: 0, days: 0, method: 'none' }, ago), 'No messages heard here yet');
  assert.strictEqual(CS.usageText(undefined, ago), 'Not counted yet');
  assert.strictEqual(CS.usageText({ messages: '5', days: '7', method: 'decoded' }, ago), '5 messages in 7 days', 'cast at the boundary');
});

test('methodText: how the number was found, in plain words', () => {
  assert.strictEqual(CS.methodText({ method: 'decoded' }), 'Counted from decoded messages');
  assert.strictEqual(CS.methodText({ method: 'mac' }), 'Counted by check value');
  assert.strictEqual(CS.methodText({ method: 'decoded+mac' }), 'Counted from decoded messages and by check value');
  assert.strictEqual(CS.methodText({ method: 'none' }), '');
  assert.strictEqual(CS.methodText({ method: 'enc_7B' }), '', 'an unknown method is never explained as a count');
  assert.strictEqual(CS.methodText(undefined), '');
});

test('placeText: national rows read "Whole country"', () => {
  assert.strictEqual(CS.placeText(dk), 'Whole country');
  assert.strictEqual(CS.placeText(fyn), 'Fyn');
  assert.strictEqual(CS.placeText({ channel: '#x' }), '');
});

function texts(el) { return el.all().map((e) => e._text).filter(Boolean); }

test('buildRow: name, place · scope, usage, method and + Add, as text', () => {
  const doc = makeDoc();
  const row = CS.buildRow(doc, fyn, { added: false, formatAgo: ago });
  assert.strictEqual(row.getAttribute('data-suggest-channel'), '#dk-fyn');
  same(texts(row), ['#dk-fyn', 'Fyn · dk-fyn', '212 messages in 7 days · last heard AGO(2026-12-24T10:00:00Z)',
    'Counted from decoded messages and by check value', '+ Add']);
  const btn = row.find('ch-known-add-btn')[0];
  assert.strictEqual(btn.tagName, 'BUTTON');
  assert.strictEqual(btn.type, 'button');
  assert.strictEqual(btn.getAttribute('data-action'), 'ch-known-add');
  assert.strictEqual(btn.getAttribute('data-channel'), '#dk-fyn');
  assert.strictEqual(btn.getAttribute('aria-label'), 'Add #dk-fyn to my channels');
  const method = row.find('ch-suggest-method')[0];
  assert(/check value/.test(method.getAttribute('title')), 'the check value is explained in the tooltip');
});

test('buildRow: a saved channel shows "Added", no button', () => {
  const row = CS.buildRow(makeDoc(), dk, { added: true, formatAgo: ago });
  assert.strictEqual(row.find('ch-known-add-btn').length, 0);
  assert.strictEqual(row.find('ch-suggest-added')[0]._text, 'Added');
  same(texts(row).slice(0, 3), ['#dk', 'Whole country · dk', 'No messages heard here in 7 days']);
  assert.strictEqual(row.find('ch-suggest-method').length, 0, 'no method line without a count');
});

test('buildRow: hostile fields stay text (no innerHTML anywhere)', () => {
  const doc = makeDoc();
  let html = 0;
  const orig = doc.createElement;
  doc.createElement = (t) => { const e = orig(t); Object.defineProperty(e, 'innerHTML', { set() { html++; }, get() { return ''; } }); return e; };
  const evil = { channel: '#dk-fyn', source: 'meshguide', place: '<img src=x onerror=alert(1)>', scope: '"><svg>', usage: { messages: 1, days: 7, method: 'decoded', lastHeard: '<b>' } };
  const row = CS.buildRow(doc, evil, { added: false, formatAgo: (s) => s });
  assert.strictEqual(html, 0, 'innerHTML was written');
  assert(texts(row).includes('<img src=x onerror=alert(1)> · "><svg>'));
});

test('buildBlock: title, open state, row cap and Show all', () => {
  const doc = makeDoc();
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push({ channel: '#c' + i, source: 'meshguide', place: 'P' + i, scope: '' });
  const added = new Set(['#c1']);
  let b = CS.buildBlock(doc, { title: 'Suggested channels', rows, added, open: true, limit: 3, formatAgo: ago });
  const toggle = b.find('ch-suggest-toggle')[0];
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'true');
  assert(toggle.textContent.indexOf('Suggested channels (5)') !== -1, toggle.textContent);
  assert.strictEqual(b.find('ch-suggest-row').length, 3);
  assert.strictEqual(b.find('ch-suggest-added').length, 1);
  const more = b.find('ch-suggest-more')[0];
  assert.strictEqual(more._text, 'Show all 5');
  let showAll = 0;
  b = CS.buildBlock(doc, { title: 'Suggested channels', rows, added, open: true, limit: 3, formatAgo: ago, onShowAll: () => { showAll++; } });
  b.find('ch-suggest-more')[0].click();
  assert.strictEqual(showAll, 1);
  assert.strictEqual(b.find('ch-suggest-row').length, 5, 'Show all adds the rest in place');
  assert.strictEqual(b.find('ch-suggest-more').length, 0);

  // Collapsed: no rows are built.
  b = CS.buildBlock(doc, { title: 'Suggested for Roskilde', rows, added, open: false, limit: 0, formatAgo: ago });
  assert.strictEqual(b.find('ch-suggest-toggle')[0].getAttribute('aria-expanded'), 'false');
  assert.strictEqual(b.find('ch-suggest-body')[0].hidden, true);
  assert.strictEqual(b.find('ch-suggest-row').length, 0);
  // Opening by the toggle builds them and reports the new state.
  let state = null;
  b = CS.buildBlock(doc, { title: 'Suggested for Roskilde', rows, added, open: false, limit: 0, formatAgo: ago, onToggle: (open) => { state = open; } });
  b.find('ch-suggest-toggle')[0].click();
  assert.strictEqual(state, true);
  assert.strictEqual(b.find('ch-suggest-body')[0].hidden, false);
  assert.strictEqual(b.find('ch-suggest-row').length, 5);
  b.find('ch-suggest-toggle')[0].click();
  assert.strictEqual(state, false);
  assert.strictEqual(b.find('ch-suggest-body')[0].hidden, true);
});

// A fake document whose elements record focus() in doc.activeElement.
function focusDoc() {
  const doc = makeDoc();
  doc.activeElement = doc.body;
  const orig = doc.createElement;
  doc.createElement = (t) => { const e = orig(t); e.focus = () => { doc.activeElement = e; }; return e; };
  return doc;
}

test('buildBlock: Show all moves focus to the first newly shown row\'s button (review N1)', () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ channel: '#c' + i, source: 'meshguide', place: 'P' + i, scope: '' });
  let doc = focusDoc();
  let b = CS.buildBlock(doc, { title: 'Suggested channels', rows, added: new Set(), open: true, limit: 3, formatAgo: ago });
  b.find('ch-suggest-more')[0].click();
  let f = doc.activeElement;
  assert.strictEqual(f.tagName, 'BUTTON', 'focus left on ' + f.tagName);
  assert.strictEqual(f.getAttribute('data-channel'), '#c3');
  // The first new row is already saved ("Added", no button): the next one.
  doc = focusDoc();
  b = CS.buildBlock(doc, { title: 'Suggested channels', rows, added: new Set(['#c3']), open: true, limit: 3, formatAgo: ago });
  b.find('ch-suggest-more')[0].click();
  assert.strictEqual(doc.activeElement.getAttribute('data-channel'), '#c4');
  // Every new row saved: the block's header keeps the focus.
  doc = focusDoc();
  b = CS.buildBlock(doc, { title: 'Suggested channels', rows, added: new Set(['#c3', '#c4', '#c5']), open: true, limit: 3, formatAgo: ago });
  b.find('ch-suggest-more')[0].click();
  assert.strictEqual(doc.activeElement, b.find('ch-suggest-toggle')[0]);
});

test('buildBlock: a check-value count gets a visible explanation under the rows (review N3)', () => {
  const mac = { channel: '#dk-sjaelland', source: 'meshguide', place: 'Sjælland', scope: 'dk-sjaelland',
    usage: { messages: 1, decoded: 0, macVerified: 1, days: 7, method: 'mac' } };
  const rows = [dk, { channel: '#c1', source: 'meshguide' }, { channel: '#c2', source: 'meshguide' }, mac];
  const b = CS.buildBlock(makeDoc(), { title: 'Suggested channels', rows, added: new Set(), open: true, limit: 3, formatAgo: ago });
  const body = b.find('ch-suggest-body')[0];
  const note = b.find('ch-suggest-note');
  assert.strictEqual(note.length, 1, 'one note');
  assert(/check value/i.test(note[0].textContent) && /nothing is decrypted/.test(note[0].textContent), note[0].textContent);
  assert.strictEqual(note[0].tagName, 'P');
  assert.strictEqual(body.children[body.children.length - 1], note[0], 'the note is the last line of the block');
  b.find('ch-suggest-more')[0].click();
  assert.strictEqual(body.children[body.children.length - 1], note[0], 'still last after Show all');
  assert.strictEqual(b.find('ch-suggest-row').length, 4);
  // No row counted by check value: no note.
  const plain = CS.buildBlock(makeDoc(), { title: 'Suggested channels', rows: [fyn, dk].map((e) => Object.assign({}, e, { usage: { messages: 3, days: 7, method: 'decoded' } })), added: new Set(), open: true, limit: 0, formatAgo: ago });
  assert.strictEqual(plain.find('ch-suggest-note').length, 0);
  // A check value that counted nothing (messages 0) shows no method line, so no note.
  const zero = CS.buildBlock(makeDoc(), { title: 'Suggested channels', rows: [Object.assign({}, mac, { usage: { messages: 0, days: 7, method: 'mac' } })], added: new Set(), open: true, limit: 0, formatAgo: ago });
  assert.strictEqual(zero.find('ch-suggest-note').length, 0);
});

test('isOpen: a visitor with no own channels gets it open; a stored choice wins', () => {
  assert.strictEqual(CS.isOpen(null, 0), true);
  assert.strictEqual(CS.isOpen(null, 2), false);
  assert.strictEqual(CS.isOpen('true', 0), false, 'stored collapsed');
  assert.strictEqual(CS.isOpen('false', 2), true, 'stored open');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
