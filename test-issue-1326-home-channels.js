#!/usr/bin/env node
/* #1326 M5: channels on the Home area card.
 *
 * Loads the REAL public/channel-suggestions.js and public/home-area.js into
 * one vm context with the fake DOM of tests/fake-dom.js and checks:
 *   - the ?area= request path is the one the Channels page uses;
 *   - forArea: town channels, then regional, then national; the most used
 *     first inside a group; at most 8 rows; invalid and catalogue rows
 *     never shown;
 *   - HomeArea.lookup asks deps.channels once per lookup with the card's
 *     area (kommune:, postnr: with the group key), never for a failed or
 *     unchecked lookup; without deps.channels, or when it gives nothing or
 *     fails, the card's view is exactly as before (no channels);
 *   - the card's texts: "Channels here", the empty text, "All channels for
 *     <name> →" linking to the Channels page's ?suggest=;
 *   - areaGroups: no list unless the answer says the meshguide file is
 *     loaded (review F3), the empty text only for a loaded file with no
 *     local channel;
 *   - the card waits at most CHANNELS_GRACE_MS for its list once the area
 *     answer is in; a later list is never drawn (review F2);
 *   - the DOM: rows with a "+ Add" link to #/channels?add=, "Added" for a
 *     saved channel, the "Whole country" line as a two-tap menu, built with
 *     textContent (a hostile place is text, never markup).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeDoc } = require('./tests/fake-dom');

// A fake timer queue (review F2): a test fires the card's grace timer
// itself, so nothing waits on the wall clock.
const timers = [];
function fakeSetTimeout(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; }
function fakeClearTimeout(t) { if (t) t.cleared = true; }

function load() {
  const ctx = { window: {}, console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise,
    isFinite, isNaN, parseInt, encodeURIComponent, URLSearchParams,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout };
  vm.createContext(ctx);
  for (const f of ['channel-suggestions.js', 'home-area.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: 'public/' + f });
  }
  return ctx.window;
}
const win = load();
const CS = win.ChannelSuggestions;
const HA = win.HomeArea;
assert(CS && HA, 'both modules load');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
// vm arrays have another realm's prototype: compare their JSON.
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const same = (a, b, msg) => assert.deepStrictEqual(plain(a), plain(b), msg);

const use = (n) => ({ messages: n, decoded: n, macVerified: 0, days: 7, method: n ? 'decoded' : 'none' });
const row = (channel, extra) => Object.assign({ channel, source: 'meshguide', region: 'dk' }, extra);
const sjl = row('#dk-sjaelland', { place: 'Sjaelland', scope: 'dk-sjl', kommuner: new Array(43).fill('0265'), usage: use(120) });
const kbh = row('#dk-kbh', { place: 'Kbh', scope: 'dk-kbh', kommuner: new Array(20).fill('0101'), usage: use(300) });
const odense = row('#dk-fyn-odense', { place: 'Odense', scope: 'dk-fyn-odense', kommuner: ['0461'], usage: use(5) });
const aarhus = row('#aarhus', { place: 'Aarhus', scope: 'aarhus', kommuner: ['0751'], usage: use(40) });
const dk = row('#dk', { place: 'Danmark', scope: 'dk', national: true, usage: use(0) });
const danmark = row('#danmark', { place: 'Danmark', scope: 'dk', national: true });
const cat = { channel: '#antwerpen', region: 'be', description: 'Antwerp' };

console.log('#1326 M5 channels on the Home area card');

test('areaPath: the Channels page\'s ?area= request', () => {
  assert.strictEqual(CS.areaPath('kommune:0265'), '/known-channels?area=kommune%3A0265');
  assert.strictEqual(CS.areaPath('postnr:1050'), '/known-channels?area=postnr%3A1050');
});

test('addHref: the Channels page\'s ?add= link', () => {
  assert.strictEqual(CS.addHref('#dk-fyn'), '#/channels?add=%23dk-fyn');
});

test('forArea: town, then regional, then national; most used first; server order on a tie', () => {
  const g = CS.forArea([sjl, dk, danmark, odense, kbh, aarhus, cat, row('oresund'), null]);
  same(g.rows.map((e) => e.channel), ['#aarhus', '#dk-fyn-odense', '#dk-kbh', '#dk-sjaelland']);
  same(g.national.map((e) => e.channel), ['#dk', '#danmark']);
  const tie = CS.forArea([row('#b', { kommuner: ['1', '2'] }), row('#a', { kommuner: ['1', '2'] })]);
  same(tie.rows.map((e) => e.channel), ['#b', '#a']);
  // No kommune and not national (a landsdel or region match): regional.
  same(CS.forArea([row('#x', { regions: ['1085'] }), row('#y', { kommuner: ['0265'] })]).rows.map((e) => e.channel), ['#y', '#x']);
});

test('forArea: at most 8 rows (national apart); nothing for no entries', () => {
  const many = [];
  for (let i = 0; i < 12; i++) many.push(row('#c' + i, { kommuner: ['1', '2'], usage: use(i) }));
  const g = CS.forArea(many.concat([dk]));
  assert.strictEqual(g.rows.length, CS.AREA_ROWS);
  assert.strictEqual(CS.AREA_ROWS, 8);
  same(g.rows.map((e) => e.channel), ['#c11', '#c10', '#c9', '#c8', '#c7', '#c6', '#c5', '#c4']);
  same(g.national.map((e) => e.channel), ['#dk']);
  same(CS.forArea(undefined), { rows: [], national: [] });
  same(CS.forArea([]), { rows: [], national: [] });
});

// Review F3: the answer's meshguide state, as cmd/server serves it.
const LOADED = { loadedAt: '2026-12-01T10:00:00Z', rows: 30, kept: 27 };
const MISSING = { loadedAt: '0001-01-01T00:00:00Z', rows: 0, kept: 0, refused: 1, lastRefusal: 'missing' };

test('areaGroups: no list unless the meshguide file is loaded; a loaded file with none is an empty list', () => {
  same(CS.areaGroups({ entries: [sjl, dk, odense], meshguide: LOADED }), CS.forArea([sjl, dk, odense]));
  same(CS.areaGroups({ entries: [], meshguide: LOADED }), { rows: [], national: [] });
  for (const snap of [null, undefined, 'x', {}, { entries: [] }, { entries: [sjl, dk] },
    { entries: [], meshguide: MISSING }, { entries: [], meshguide: null },
    { entries: { a: 1 }, meshguide: LOADED }, { entries: 'x', meshguide: LOADED }]) {
    assert.strictEqual(CS.areaGroups(snap), null, JSON.stringify(snap));
  }
});

/* ---------- HomeArea.lookup with deps.channels ---------- */

const ENTRIES = {
  'kommune:0265': { param: 'kommune', code: '0265', name: 'Roskilde', label: 'Roskilde' },
  'kommune:0360': { param: 'kommune', code: '0360', name: 'Lolland', label: 'Lolland' },
  'postnr:4000': { param: 'postnr', code: '4000', name: 'Roskilde', label: '4000 Roskilde' },
  'postnr:1200': { param: 'postnr', code: '1050', name: 'København K', label: '1050-1499 København K' },
};
function deps(over) {
  const calls = { area: [], channels: [] };
  const d = Object.assign({
    ready: () => Promise.resolve(true),
    entryFor: (sel) => ENTRIES[sel.param + ':' + sel.code] || null,
    findByName: () => [],
    fetchArea: (code, param) => { calls.area.push(param + ':' + code); return Promise.resolve({ row: { code, gaps: [] } }); },
    links: {},
    safeLink: () => '',
  }, over || {});
  return { d, calls };
}
function withChannels(answer) {
  const x = deps();
  x.d.channels = (area) => { x.calls.channels.push(area); return typeof answer === 'function' ? answer(area) : answer; };
  return x;
}

test('lookup: one deps.channels call per lookup, with the card\'s area', async () => {
  let x = withChannels(Promise.resolve({ rows: [sjl], national: [dk, danmark] }));
  let r = await HA.lookupSel({ param: 'kommune', code: '0265' }, x.d);
  assert(r.ok, JSON.stringify(plain(r)));
  same(x.calls.channels, ['kommune:0265']);
  same(x.calls.area, ['kommune:0265']);
  x = withChannels(null);
  await HA.lookup('4000', x.d);
  same(x.calls.channels, ['postnr:4000']);
  // A street postcode is its group on the wire, as for the area request.
  x = withChannels(null);
  await HA.lookup('1200', x.d);
  same(x.calls.channels, ['postnr:1050']);
});

test('lookup: no deps.channels call for a failed, unknown or unchecked lookup', async () => {
  const x = withChannels(null);
  for (const raw of ['', '12', '9999', 'x1']) await HA.lookup(raw, x.d);
  await HA.lookupSel({ param: 'kommune', code: '9999' }, x.d);
  same(x.calls.channels, []);
  same(x.calls.area, []);
  const y = withChannels(null);
  y.d.ready = () => Promise.resolve(false);
  await HA.lookup('4000', y.d);
  same(y.calls.channels, []);
});

test('lookup: the card\'s channels view (title, rows, national, link to all)', async () => {
  const x = withChannels(Promise.resolve({ rows: [sjl], national: [dk, danmark] }));
  const r = await HA.lookupSel({ param: 'kommune', code: '0265' }, x.d);
  const c = r.view.channels;
  assert.strictEqual(c.title, 'Channels here');
  same(c.rows.map((e) => e.channel), ['#dk-sjaelland']);
  same(c.national.map((e) => e.channel), ['#dk', '#danmark']);
  assert.strictEqual(c.empty, '');
  assert.strictEqual(c.nationalLabel, 'Whole country:');
  assert.strictEqual(c.allText, 'All channels for Roskilde →');
  assert.strictEqual(c.allHref, '#/channels?suggest=kommune%3A0265');
});

test('lookup: no local channel gives the empty text and keeps the national line', async () => {
  const x = withChannels(Promise.resolve({ rows: [], national: [dk] }));
  const r = await HA.lookupSel({ param: 'kommune', code: '0360' }, x.d);
  assert.strictEqual(r.view.channels.empty, 'No local channel listed for Lolland yet.');
  same(r.view.channels.national.map((e) => e.channel), ['#dk']);
  const p = await HA.lookup('4000', withChannels(Promise.resolve({ rows: [], national: [] })).d);
  assert.strictEqual(p.view.channels.allHref, '#/channels?suggest=postnr%3A4000');
});

test('lookup: without deps.channels, or when it gives nothing or fails, the view is as before', async () => {
  const before = await HA.lookupSel({ param: 'kommune', code: '0265' }, deps().d);
  assert(before.ok);
  assert.strictEqual(before.view.channels, null);
  for (const answer of [null, undefined, Promise.resolve(null), Promise.reject(new Error('HTTP 400')),
    () => { throw new Error('sync'); }]) {
    const x = withChannels(answer);
    const r = await HA.lookupSel({ param: 'kommune', code: '0265' }, x.d);
    assert(r.ok, 'the card still shows: ' + JSON.stringify(plain(r)));
    same(r.view, plain(before.view));
  }
  // A failed area request is still an error, channels or not.
  const y = withChannels(Promise.resolve({ rows: [sjl], national: [] }));
  y.d.fetchArea = () => Promise.reject(new Error('HTTP 500'));
  const e = await HA.lookupSel({ param: 'kommune', code: '0265' }, y.d);
  assert.strictEqual(e.state, 'error');
});

test('lookup: the card waits at most CHANNELS_GRACE_MS for a slow list, then shows without it (review F2)', async () => {
  assert.strictEqual(HA.CHANNELS_GRACE_MS, 1000);
  const before = await HA.lookupSel({ param: 'kommune', code: '0265' }, deps().d);
  let late;
  const x = withChannels(new Promise((res) => { late = res; }));
  timers.length = 0;
  const pending = HA.lookupSel({ param: 'kommune', code: '0265' }, x.d);
  let settled = null;
  pending.then((r) => { settled = r; });
  for (let i = 0; i < 20 && !timers.length; i++) await Promise.resolve();
  const grace = timers.filter((t) => t.ms === HA.CHANNELS_GRACE_MS && !t.cleared);
  assert.strictEqual(grace.length, 1, 'one grace timer once the area answer is in');
  assert.strictEqual(settled, null, 'the card waits while the grace runs');
  grace[0].fn();
  const r = await pending;
  assert(r.ok);
  same(r.view, plain(before.view));
  // The list arriving after that changes nothing: it is never drawn.
  late({ rows: [sjl], national: [dk] });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.strictEqual(r.view.channels, null);
});

test('lookup: a list in time clears the grace timer; a failed area request starts none', async () => {
  timers.length = 0;
  const r = await HA.lookupSel({ param: 'kommune', code: '0265' }, withChannels(Promise.resolve({ rows: [sjl], national: [] })).d);
  same(r.view.channels.rows.map((e) => e.channel), ['#dk-sjaelland']);
  assert(timers.every((t) => t.cleared), 'no grace timer left running');
  timers.length = 0;
  const y = withChannels(new Promise(() => {}));
  y.d.fetchArea = () => Promise.reject(new Error('HTTP 500'));
  assert.strictEqual((await HA.lookupSel({ param: 'kommune', code: '0265' }, y.d)).state, 'error');
  assert.strictEqual(timers.length, 0);
});

/* ---------- the DOM ---------- */

const ago = (iso) => 'AGO(' + iso + ')';
function block(over) {
  return CS.buildAreaList(makeDoc(), Object.assign({
    title: 'Channels here', titleId: 'homeAreaChannelsTitle', rows: [sjl, aarhus], national: [dk, danmark], empty: '',
    nationalLabel: 'Whole country:', allText: 'All channels for Roskilde →', allHref: '#/channels?suggest=kommune%3A0265',
    added: new Set(), formatAgo: ago,
  }, over || {}));
}

test('buildRow with addHref: "+ Add" is a link to #/channels?add=, not the Channels page button', () => {
  const r = CS.buildRow(makeDoc(), sjl, { addHref: CS.addHref(sjl.channel), formatAgo: ago });
  const add = r.find('ch-suggest-add')[0];
  assert.strictEqual(add.tagName, 'A');
  assert.strictEqual(add.href, '#/channels?add=%23dk-sjaelland');
  assert.strictEqual(add.textContent, '+ Add');
  assert.strictEqual(add.getAttribute('aria-label'), 'Add #dk-sjaelland to my channels');
  assert.strictEqual(add.getAttribute('data-action'), null);
  // Without addHref it is still the Channels page's button.
  const b = CS.buildRow(makeDoc(), sjl, {}).find('ch-suggest-add')[0];
  assert.strictEqual(b.tagName, 'BUTTON');
  assert.strictEqual(b.getAttribute('data-action'), 'ch-known-add');
});

test('buildAreaList: title, rows in order, national line, link to all', () => {
  const b = block();
  assert(b.classList.contains('ch-suggest-area'));
  // The heading labels the section with the id the caller gives.
  assert.strictEqual(b.find('ch-suggest-area-title')[0].id, 'homeAreaChannelsTitle');
  assert.strictEqual(b.getAttribute('aria-labelledby'), 'homeAreaChannelsTitle');
  assert.strictEqual(block({ titleId: '' }).getAttribute('aria-labelledby'), null);
  assert.strictEqual(b.find('ch-suggest-area-title')[0].textContent, 'Channels here');
  same(b.find('ch-suggest-row').map((r) => r.getAttribute('data-suggest-channel')), ['#dk-sjaelland', '#aarhus']);
  const sub = b.find('ch-suggest-row')[0];
  assert(/Sjaelland · dk-sjl/.test(sub.textContent) && /120 messages in 7 days/.test(sub.textContent), sub.textContent);
  same(b.find('ch-suggest-add').filter((a) => a.parentNode.classList.contains('ch-suggest-row')).map((a) => a.href),
    ['#/channels?add=%23dk-sjaelland', '#/channels?add=%23aarhus']);
  assert.strictEqual(b.find('ch-suggest-empty').length, 0);
  const nat = b.find('ch-suggest-national')[0];
  assert.strictEqual(nat.find('ch-suggest-national-label')[0].textContent, 'Whole country:');
  const items = nat.find('ch-suggest-national-item');
  same(items.map((d) => d.tagName), ['DETAILS', 'DETAILS']);
  same(items.map((d) => d.children[0].tagName + ' ' + d.children[0].textContent), ['SUMMARY #dk', 'SUMMARY #danmark']);
  // One tap opens the item, the second adds: the link sits inside it.
  const natAdd = items[0].find('ch-suggest-add')[0];
  assert.strictEqual(natAdd.href, '#/channels?add=%23dk');
  assert.strictEqual(natAdd.textContent, '+ Add #dk');
  assert(/No messages heard here in 7 days/.test(items[0].textContent), items[0].textContent);
  assert(/Not counted yet/.test(items[1].textContent), items[1].textContent);
  const all = b.find('ch-suggest-all')[0];
  assert.strictEqual(all.tagName, 'A');
  assert.strictEqual(all.href, '#/channels?suggest=kommune%3A0265');
  assert.strictEqual(all.textContent, 'All channels for Roskilde →');
});

test('buildAreaList: saved channels read "Added", rows and national alike', () => {
  const b = block({ added: new Set(['#dk-sjaelland', '#dk']) });
  const rows = b.find('ch-suggest-row');
  assert.strictEqual(rows[0].find('ch-suggest-add').length, 0);
  assert.strictEqual(rows[0].find('ch-suggest-added')[0].textContent, 'Added');
  assert.strictEqual(rows[1].find('ch-suggest-add').length, 1);
  const items = b.find('ch-suggest-national-item');
  assert.strictEqual(items[0].find('ch-suggest-add').length, 0);
  assert.strictEqual(items[0].find('ch-suggest-added')[0].textContent, 'Added');
  assert.strictEqual(items[1].find('ch-suggest-add').length, 1);
});

test('buildAreaList: the empty text, and no national line without national rows', () => {
  const b = block({ rows: [], national: [], empty: 'No local channel listed for Lolland yet.' });
  assert.strictEqual(b.find('ch-suggest-empty')[0].textContent, 'No local channel listed for Lolland yet.');
  assert.strictEqual(b.find('ch-suggest-row').length, 0);
  assert.strictEqual(b.find('ch-suggest-national').length, 0);
  assert.strictEqual(b.find('ch-suggest-all').length, 1);
});

test('buildAreaList: a row counted by check value gets the visible explanation (review N3), else none', () => {
  const mac = row('#m', { kommuner: ['1'], usage: { messages: 3, decoded: 0, macVerified: 3, days: 7, method: 'mac' } });
  const b = block({ rows: [sjl, mac] });
  const note = b.find('ch-suggest-note');
  assert.strictEqual(note.length, 1);
  assert(/check value/.test(note[0].textContent) && /nothing is decrypted/.test(note[0].textContent), note[0].textContent);
  // Under the rows and the national line, above the link to all.
  const kids = b.children.map((c) => c.className);
  assert(kids.indexOf('ch-suggest-note') === kids.indexOf('ch-suggest-all') - 1, JSON.stringify(kids));
  assert.strictEqual(block().find('ch-suggest-note').length, 0);
});

test('buildAreaList: a hostile place or scope is text, never markup', () => {
  const evil = row('#evil', { place: '<img src=x onerror=alert(1)>', scope: 'x', kommuner: ['1'] });
  const b = block({ rows: [evil], national: [] });
  const sub = b.find('ch-suggest-sub')[0];
  assert.strictEqual(sub.textContent, '<img src=x onerror=alert(1)> · x');
  assert.strictEqual(sub.children.length, 0);
  assert.strictEqual(b.all().filter((e) => e.tagName === 'IMG').length, 0);
});

// A test that never settles (a lookup waiting forever) empties the event
// loop and Node would exit 0 without the summary: fail instead.
let current = null;
process.on('exit', () => {
  if (current !== null) { console.error('  ✗ ' + current + '\n    never settled'); process.exitCode = 1; }
});
(async () => {
  for (const [name, fn] of queue) {
    current = name;
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  current = null;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
