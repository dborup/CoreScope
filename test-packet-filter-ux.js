/* Unit tests for filter UX helpers: PacketFilter metadata + autocomplete +
 * SavedFilters store (issue #966). Pure-logic only — DOM exercised by E2E.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');

function loadInCtx(files, ctx) {
  for (const f of files) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx);
}

// Fake DOM-less window with a localStorage shim so filter-ux.js can be loaded
// in Node without touching the document object model.
function makeCtx() {
  const store = {};
  const ls = {
    getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
  };
  // Minimal document stub — filter-ux.js init() must early-exit when DOM missing.
  const doc = { getElementById: () => null, addEventListener: () => {}, body: null };
  const win = { localStorage: ls, document: doc, addEventListener: () => {} };
  const ctx = { window: win, document: doc, localStorage: ls, console };
  vm.createContext(ctx);
  return ctx;
}

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + ' — ' + e.message); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const ctx = makeCtx();
loadInCtx(['public/payload-labels.js', 'public/packet-filter.js', 'public/filter-ux.js'], ctx);
const PF = ctx.window.PacketFilter;
const UX = ctx.window.FilterUX;

console.log('\n=== #966 filter-UX unit tests ===');

// ── Metadata exposed by PacketFilter ──────────────────────────────────────
test('PacketFilter.FIELDS exposes top-level fields', () => {
  assert(Array.isArray(PF.FIELDS), 'FIELDS is array');
  const names = PF.FIELDS.map(f => f.name);
  for (const want of ['type', 'route', 'snr', 'rssi', 'hops', 'observer', 'hash', 'size', 'age']) {
    assert(names.includes(want), 'FIELDS missing ' + want);
  }
  for (const f of PF.FIELDS) { assert(typeof f.desc === 'string' && f.desc.length, 'desc required for ' + f.name); }
});

test('PacketFilter.OPERATORS lists comparison operators with examples', () => {
  assert(Array.isArray(PF.OPERATORS), 'OPERATORS array');
  const ops = PF.OPERATORS.map(o => o.op);
  for (const want of ['==', '!=', '>', '<', '>=', '<=', 'contains', 'starts_with']) {
    assert(ops.includes(want), 'OPERATORS missing ' + want);
  }
  for (const o of PF.OPERATORS) { assert(typeof o.example === 'string' && o.example.length, 'example required for ' + o.op); }
});

test('PacketFilter.TYPE_VALUES exposes canonical type names', () => {
  assert(Array.isArray(PF.TYPE_VALUES));
  for (const want of ['ADVERT', 'GRP_TXT', 'GRP_DATA', 'TXT_MSG', 'ACK']) {
    assert(PF.TYPE_VALUES.includes(want), 'TYPE_VALUES missing ' + want);
  }
});

test('PacketFilter.ROUTE_VALUES exposes route names', () => {
  assert(Array.isArray(PF.ROUTE_VALUES));
  for (const want of ['FLOOD', 'DIRECT', 'TRANSPORT_FLOOD', 'TRANSPORT_DIRECT']) {
    assert(PF.ROUTE_VALUES.includes(want), 'ROUTE_VALUES missing ' + want);
  }
});

// ── Autocomplete suggestions ──────────────────────────────────────────────
test('suggest() on empty input returns top-level fields', () => {
  const r = PF.suggest('', 0);
  assert(r && Array.isArray(r.suggestions), 'returns object with suggestions');
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('type'), 'suggests type');
  assert(vals.includes('snr'), 'suggests snr');
});

test('suggest() prefix-matches field names', () => {
  const r = PF.suggest('pay', 3);
  const vals = r.suggestions.map(s => s.value);
  // payload.* aliases or payload_bytes/payload_hex should surface
  assert(vals.some(v => v.startsWith('payload')), 'no payload* suggestion: ' + vals.join(','));
  assert(r.replaceStart === 0 && r.replaceEnd === 3, 'replace range covers prefix');
});

test('suggest() after `type ==` lists type values', () => {
  const r = PF.suggest('type == ', 8);
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('ADVERT'), 'ADVERT in type values');
  assert(vals.includes('GRP_TXT'), 'GRP_TXT in type values');
});

test('suggest() after `type == AD` filters type values', () => {
  const r = PF.suggest('type == AD', 10);
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('ADVERT'), 'ADVERT matches AD prefix');
  assert(!vals.includes('GRP_TXT'), 'GRP_TXT filtered out');
});

test('suggest() after `route ==` lists route values', () => {
  const r = PF.suggest('route == ', 9);
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('FLOOD'), 'FLOOD route');
  assert(vals.includes('DIRECT'), 'DIRECT route');
});

test('suggest() after operator suggests operators when no field given yet (no crash)', () => {
  const r = PF.suggest('snr ', 4);
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('>') || vals.includes('==') || vals.includes('<'), 'op suggested: ' + vals.join(','));
});

test('suggest() includes payload.* keys from dynamic discovery', () => {
  const r = PF.suggest('payload.', 8, { payloadKeys: ['name', 'lat', 'channelHash'] });
  const vals = r.suggestions.map(s => s.value);
  assert(vals.includes('payload.name'), 'payload.name from dynamic keys');
  assert(vals.includes('payload.lat'), 'payload.lat from dynamic keys');
});

// ── Improved parse-error positioning ──────────────────────────────────────
test('error message cites position for unknown character', () => {
  const r = PF.parse('snr @ 5');
  assert(r.error && /position/i.test(r.error), 'error should cite position: ' + r.error);
});

// ── Saved filters store ───────────────────────────────────────────────────
test('SavedFilters.defaults() returns at least 5 starter filters', () => {
  const d = UX.SavedFilters.defaults();
  assert(Array.isArray(d) && d.length >= 5, 'defaults length ≥ 5: ' + (d && d.length));
  for (const f of d) { assert(f.name && f.expr, 'each default has name + expr'); }
});

test('SavedFilters.list() includes defaults when nothing saved', () => {
  ctx.window.localStorage.clear();
  const list = UX.SavedFilters.list();
  assert(list.length >= 5, 'list seeded with defaults');
});

test('SavedFilters.save() persists to localStorage and survives list()', () => {
  ctx.window.localStorage.clear();
  UX.SavedFilters.save('my filter', 'snr > 10');
  const list = UX.SavedFilters.list();
  const found = list.find(f => f.name === 'my filter' && f.expr === 'snr > 10');
  assert(found, 'saved filter present in list');
  // Must persist to LS, not memory
  const raw = ctx.window.localStorage.getItem('corescope_saved_filters_v1');
  assert(raw && raw.includes('snr > 10'), 'persisted to LS: ' + raw);
});

test('SavedFilters.delete() removes user filter but keeps defaults', () => {
  ctx.window.localStorage.clear();
  UX.SavedFilters.save('temp', 'hops > 0');
  UX.SavedFilters.delete('temp');
  const list = UX.SavedFilters.list();
  assert(!list.find(f => f.name === 'temp'), 'temp removed');
  assert(list.length >= 5, 'defaults still present');
});

test('SavedFilters.save() overwrites existing user filter with same name', () => {
  ctx.window.localStorage.clear();
  UX.SavedFilters.save('x', 'snr > 1');
  UX.SavedFilters.save('x', 'snr > 99');
  const list = UX.SavedFilters.list();
  const matches = list.filter(f => f.name === 'x');
  assert(matches.length === 1, 'no duplicate name');
  assert(matches[0].expr === 'snr > 99', 'overwritten to latest');
});

// ── Filter-by-cell helper (for right-click) ───────────────────────────────
test('buildCellFilterClause() emits field == "value" with quoting for strings', () => {
  assert(UX.buildCellFilterClause('observer', 'Dorrington', '==') === 'observer == "Dorrington"');
  assert(UX.buildCellFilterClause('snr', '8.5', '==') === 'snr == 8.5');
  assert(UX.buildCellFilterClause('type', 'ADVERT', '==') === 'type == ADVERT');
});

test('appendClauseToExpr() appends with && when expr present', () => {
  assert(UX.appendClauseToExpr('', 'snr > 5') === 'snr > 5');
  assert(UX.appendClauseToExpr('type == ADVERT', 'snr > 5') === 'type == ADVERT && snr > 5');
});

// ── #1625: Tab completes only what the person started, else moves on ─────
console.log('\n=== #1625 Tab rule of the filter autocomplete ===');
// The state the keydown handler passes in, after PF.suggest(value, caret).
function tabState(value, caret, extra) {
  const r = PF.suggest(value, caret);
  return Object.assign({ sel: r.suggestions.length ? 0 : -1, shiftKey: false, typed: false, navigated: false,
    caret: caret, replaceStart: r.replaceStart }, extra);
}

test('tabAcceptsSuggestion is exported', () => {
  assert(typeof UX.tabAcceptsSuggestion === 'function', 'FilterUX.tabAcceptsSuggestion missing');
});

test('Tab moves on when nothing was typed or chosen (empty box, list open on focus)', () => {
  assert(UX.tabAcceptsSuggestion(tabState('', 0)) === false);
});

test('Tab moves on in a box that already holds a value the person did not type now', () => {
  assert(UX.tabAcceptsSuggestion(tabState('type == ADV', 11)) === false, 'value from the URL or a saved filter');
});

test('Tab completes a partly typed word', () => {
  assert(UX.tabAcceptsSuggestion(tabState('typ', 3, { typed: true })) === true);
  assert(UX.tabAcceptsSuggestion(tabState('type == AD', 10, { typed: true })) === true, 'partial value');
});

test('Tab moves on after typing that ends between words (nothing to complete)', () => {
  assert(UX.tabAcceptsSuggestion(tabState('type == ', 8, { typed: true })) === false);
  assert(UX.tabAcceptsSuggestion(tabState('snr ', 4, { typed: true })) === false);
});

test('Tab takes the suggestion the person moved to with the arrow keys', () => {
  assert(UX.tabAcceptsSuggestion(tabState('', 0, { sel: 1, navigated: true })) === true);
  assert(UX.tabAcceptsSuggestion(tabState('type == ', 8, { sel: 2, navigated: true })) === true);
});

test('Shift+Tab never takes a suggestion', () => {
  assert(UX.tabAcceptsSuggestion(tabState('typ', 3, { typed: true, shiftKey: true })) === false);
  assert(UX.tabAcceptsSuggestion(tabState('', 0, { sel: 1, navigated: true, shiftKey: true })) === false);
});

test('Tab moves on when no suggestion is selected', () => {
  assert(UX.tabAcceptsSuggestion(tabState('typ', 3, { typed: true, sel: -1 })) === false);
  assert(UX.tabAcceptsSuggestion(null) === false);
});


// ── #342 M1: saved filters in the customizer Export/Import file ──────────
console.log('\n=== #342 M1 saved-filter export/import helpers ===');
const SF_KEY = 'corescope_saved_filters_v1';
function freshUX() {
  const c = makeCtx();
  loadInCtx(['public/payload-labels.js', 'public/packet-filter.js', 'public/filter-ux.js'], c);
  return { SF: c.window.FilterUX.SavedFilters, ls: c.localStorage };
}
const plain = v => JSON.parse(JSON.stringify(v));

test('exportUser() holds the user filters and never a built-in starter', () => {
  const { SF } = freshUX();
  SF.save('mine', 'snr > 10');
  const out = plain(SF.exportUser());
  assert(out.length === 1, 'one user filter, got ' + JSON.stringify(out));
  assert(out[0].name === 'mine' && out[0].expr === 'snr > 10', 'name/expr kept');
  for (const d of SF.defaults()) assert(!out.some(f => f.name === d.name), 'built-in leaked: ' + d.name);
  assert(!('builtin' in out[0]) && !('ts' in out[0]), 'only name and expr are exported');
});

test('exportUser() is empty when the user saved nothing', () => {
  const { SF } = freshUX();
  assert(SF.exportUser().length === 0, 'no user filters → empty');
});

test('exportUser() drops a stored entry flagged builtin', () => {
  const { SF, ls } = freshUX();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'x', expr: 'hops > 1', builtin: true }, { name: 'y', expr: 'hops > 2' }]));
  assert(JSON.stringify(plain(SF.exportUser())) === JSON.stringify([{ name: 'y', expr: 'hops > 2' }]));
});

test('sanitize() keeps only string name 1-64 chars and string expr 1-500 bytes', () => {
  const { SF } = freshUX();
  const ok64 = 'n'.repeat(64), ok500 = 'e'.repeat(500);
  const out = plain(SF.sanitize([
    { name: 'good', expr: 'snr > 5' },
    { name: ok64, expr: ok500 },
    { name: 'n'.repeat(65), expr: 'snr > 5' },        // name too long
    { name: '', expr: 'snr > 5' },                    // empty name
    { name: 'a', expr: '' },                          // empty expr
    { name: 'b', expr: 'e'.repeat(501) },             // expr too long
    { name: 'c', expr: 'æ'.repeat(251) },             // 502 UTF-8 bytes
    { name: 'd', expr: 'æ'.repeat(250) },             // 500 UTF-8 bytes: kept
    { name: 5, expr: 'snr > 5' },                     // not a string
    { name: 'e', expr: { x: 1 } },
    null, 'str', 7, ['a', 'b'],
    { name: '<img src=x onerror=alert(1)>', expr: 'snr > 1', extra: 'dropped' },
  ]));
  assert(JSON.stringify(out.map(f => f.name)) === JSON.stringify(['good', ok64, 'd', '<img src=x onerror=alert(1)>']),
    'kept: ' + JSON.stringify(out.map(f => f.name)));
  assert(!('extra' in out[3]), 'unknown fields are dropped');
});

test('sanitize() counts a 64-character name by characters, not UTF-16 units', () => {
  const { SF } = freshUX();
  const out = SF.sanitize([{ name: '📡'.repeat(64), expr: 'snr > 1' }, { name: '📡'.repeat(65), expr: 'snr > 1' }]);
  assert(out.length === 1, 'a 64-emoji name fits, 65 does not');
});

test('sanitize() caps the list at 200 and keeps the first of a repeated name', () => {
  const { SF } = freshUX();
  const many = [];
  for (let i = 0; i < 250; i++) many.push({ name: 'f' + i, expr: 'hops > ' + i });
  assert(SF.sanitize(many).length === 200, 'capped at 200');
  const dup = plain(SF.sanitize([{ name: 'a', expr: 'snr > 1' }, { name: 'a', expr: 'snr > 2' }]));
  assert(dup.length === 1 && dup[0].expr === 'snr > 1', 'first of a repeated name wins');
  assert(SF.sanitize('nope').length === 0 && SF.sanitize(null).length === 0, 'a non-array gives []');
});

test('importUser() replaces the user filters and the round trip restores them', () => {
  const { SF, ls } = freshUX();
  SF.save('one', 'snr > 1');
  SF.save('two', 'type == ADVERT');
  const file = JSON.parse(JSON.stringify(SF.exportUser()));
  ls.removeItem(SF_KEY);
  SF.save('other', 'hops > 3');
  assert(SF.importUser(file) === 2, 'imported count');
  const names = SF.list().filter(f => !f.builtin).map(f => f.name);
  assert(JSON.stringify(names) === JSON.stringify(['one', 'two']), 'replaced like favorites: ' + JSON.stringify(names));
  const stored = JSON.parse(ls.getItem(SF_KEY));
  assert(stored.every(f => typeof f.ts === 'number'), 'stored entries get a timestamp like save()');
});

test('importUser() with nothing valid leaves the existing filters untouched', () => {
  const { SF, ls } = freshUX();
  SF.save('keep', 'snr > 1');
  const before = ls.getItem(SF_KEY);
  assert(SF.importUser([]) === 0, 'empty list imports nothing');
  assert(SF.importUser([{ name: 'x'.repeat(99), expr: 'snr > 1' }]) === 0, 'all-invalid imports nothing');
  assert(SF.importUser('junk') === 0, 'non-array imports nothing');
  assert(ls.getItem(SF_KEY) === before, 'store unchanged');
});

test('importUser() of the unchanged list does not rewrite the store (keeps a long local filter)', () => {
  const { SF, ls } = freshUX();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'short', expr: 'snr > 1', ts: 1 }, { name: 'long', expr: 'x'.repeat(800), ts: 2 }]));
  const before = ls.getItem(SF_KEY);
  SF.importUser(JSON.parse(JSON.stringify(SF.exportUser())));
  assert(ls.getItem(SF_KEY) === before, 'a no-op round trip leaves the store byte for byte');
});


// ── #342 M1 review (F1, F2, F4, F6) ─────────────────────────────────────
console.log('\n=== #342 M1 review: losses, too-long notice, edge cases ===');

test('F4: sanitize() keeps only the first of two filters named __proto__', () => {
  const { SF } = freshUX();
  const out = plain(SF.sanitize([{ name: '__proto__', expr: 'snr > 1' }, { name: '__proto__', expr: 'snr > 2' }]));
  assert(out.length === 1 && out[0].expr === 'snr > 1', 'got ' + JSON.stringify(out));
});

test('F6: an emoji counts as 4 UTF-8 bytes (125 kept, 126 dropped)', () => {
  const { SF } = freshUX();
  const e = '\u{1F600}';
  assert(SF.sanitize([{ name: 'a', expr: e.repeat(125) }]).length === 1, '125 emoji = 500 bytes, kept');
  assert(SF.sanitize([{ name: 'a', expr: e.repeat(126) }]).length === 0, '126 emoji = 504 bytes, dropped');
});

test('importLosses() is empty when the file has no valid filter', () => {
  const { SF } = freshUX();
  SF.save('mine', 'snr > 1');
  assert(SF.importLosses([]).length === 0);
  assert(SF.importLosses([{ name: '', expr: '' }]).length === 0);
  assert(SF.importLosses('junk').length === 0);
  assert(SF.importLosses(undefined).length === 0);
});

test('importLosses() is empty when every local filter is in the file unchanged', () => {
  const { SF } = freshUX();
  SF.save('a', 'snr > 1'); SF.save('b', 'hops > 2');
  assert(SF.importLosses([{ name: 'b', expr: 'hops > 2' }, { name: 'a', expr: 'snr > 1' }, { name: 'new', expr: 'snr > 9' }]).length === 0,
    'reordered and extended: nothing lost');
});

test('importLosses() names local filters that are missing or different in the file', () => {
  const { SF } = freshUX();
  SF.save('My night filter', 'snr > 1'); SF.save('Our group', 'channel == "#g"'); SF.save('same', 'hops > 1');
  const lost = plain(SF.importLosses([{ name: 'Our group', expr: 'channel == "#other"' }, { name: 'same', expr: 'hops > 1' }]));
  assert(JSON.stringify(lost) === JSON.stringify(['My night filter', 'Our group']), 'got ' + JSON.stringify(lost));
});

test('importLosses() names a too-long local filter only when the import would delete it', () => {
  const { SF, ls } = freshUX();
  const long = 'L'.repeat(80);
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'ok', expr: 'snr > 1', ts: 1 }, { name: long, expr: 'snr > 2', ts: 2 }]));
  assert(SF.importLosses([{ name: 'ok', expr: 'snr > 1' }]).length === 0, 'own backup restore does not rewrite the store');
  const lost = plain(SF.importLosses([{ name: 'ok', expr: 'snr > 1' }, { name: 'more', expr: 'hops > 3' }]));
  assert(JSON.stringify(lost) === JSON.stringify([long]), 'got ' + JSON.stringify(lost));
});

test('importLosses() matches what importUser() then does', () => {
  const { SF, ls } = freshUX();
  ls.setItem(SF_KEY, JSON.stringify([{ name: 'x', expr: 'a'.repeat(600), ts: 1 }, { name: 'x', expr: 'snr > 1', ts: 2 }, { name: 7, expr: 'snr > 1' }, null]));
  const file = [{ name: 'y', expr: 'snr > 3' }];
  const lost = plain(SF.importLosses(file));
  assert(JSON.stringify(lost) === JSON.stringify(['x']), 'a repeated name is listed once, junk skipped: ' + JSON.stringify(lost));
  SF.importUser(file);
  assert(JSON.parse(ls.getItem(SF_KEY)).map(f => f.name).join() === 'y');
});

test('tooLong() names the saved filters that cannot go in the file', () => {
  const { SF, ls } = freshUX();
  ls.setItem(SF_KEY, JSON.stringify([
    { name: 'ok', expr: 'snr > 1' },
    { name: 'N'.repeat(65), expr: 'snr > 1' },
    { name: 'bigexpr', expr: 'e'.repeat(501) },
    { name: 'starter', expr: 'e'.repeat(900), builtin: true },
    { name: 9, expr: 'snr > 1' },
  ]));
  assert(JSON.stringify(plain(SF.tooLong())) === JSON.stringify(['N'.repeat(65), 'bigexpr']), 'got ' + JSON.stringify(SF.tooLong()));
  ls.removeItem(SF_KEY);
  assert(SF.tooLong().length === 0);
});

test('nameList() shows at most 5 names, then "and N more"', () => {
  const { SF } = freshUX();
  assert(SF.nameList(['a']) === 'a');
  assert(SF.nameList(['a', 'b', 'c', 'd', 'e']) === 'a, b, c, d, e');
  assert(SF.nameList(['a', 'b', 'c', 'd', 'e', 'f', 'g']) === 'a, b, c, d, e and 2 more', SF.nameList(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
});

test('nameList() shortens long names and flattens control characters', () => {
  const { SF } = freshUX();
  const out = SF.nameList(['x'.repeat(200)]);
  assert(out === 'x'.repeat(40) + '…', 'got ' + out.length + ' chars');
  assert(SF.nameList(['a\nb\r\tc‮d e']) === 'a b c d e', JSON.stringify(SF.nameList(['a\nb\r\tc‮d e'])));
  assert(SF.nameList(['\u{1F600}'.repeat(41)]) === '\u{1F600}'.repeat(40) + '…', 'cuts by characters, not UTF-16 units');
});

// ── #1499: import follow-ups ────────────────────────────────────────────
console.log('\n=== #1499 import follow-ups ===');

test('overLimit() counts the valid filters past the 200 the file holds', () => {
  const { SF, ls } = freshUX();
  const many = (n) => Array.from({ length: n }, (_, i) => ({ name: 'f' + i, expr: 'hops > ' + i, ts: i }));
  assert(SF.overLimit() === 0, 'none saved');
  ls.setItem(SF_KEY, JSON.stringify(many(200)));
  assert(SF.overLimit() === 0, 'exactly 200 fit');
  ls.setItem(SF_KEY, JSON.stringify(many(203)));
  assert(SF.overLimit() === 3, 'got ' + SF.overLimit());
  assert(SF.exportUser().length === 200, 'the export still holds the first 200');
  const mixed = many(201).concat([{ name: 'N'.repeat(65), expr: 'snr > 1' }, { name: 's', expr: 'snr > 1', builtin: true }]);
  ls.setItem(SF_KEY, JSON.stringify(mixed));
  assert(SF.overLimit() === 1, 'a too-long or built-in entry is not counted, got ' + SF.overLimit());
  assert(SF.maxFilters === 200, 'the limit is exposed for the notice');
});

test('nameList() flattens direction isolates (U+2066-U+2069) and U+061C', () => {
  const { SF } = freshUX();
  for (const c of ['\u2066', '\u2067', '\u2068', '\u2069', '\u061c']) {
    const out = SF.nameList(['a' + c + 'b']);
    assert(out === 'a b', 'U+' + c.charCodeAt(0).toString(16) + ' → ' + JSON.stringify(out));
  }
  assert(SF.nameList(['x\u2067\u05e9\u05dc\u05d5\u05dd\u2069y']) === 'x \u05e9\u05dc\u05d5\u05dd y', 'a run between isolates keeps its letters');
});

test('a name of exactly 64 characters goes in the file and is shortened only when shown', () => {
  const { SF, ls } = freshUX();
  const n64 = 'n'.repeat(64);
  ls.setItem(SF_KEY, JSON.stringify([{ name: n64, expr: 'snr > 1', ts: 1 }]));
  assert(JSON.stringify(plain(SF.exportUser())) === JSON.stringify([{ name: n64, expr: 'snr > 1' }]), 'exported whole');
  assert(SF.tooLong().length === 0, 'not too long');
  assert(JSON.stringify(plain(SF.importLosses([{ name: 'other', expr: 'snr > 1' }]))) === JSON.stringify([n64]), 'named whole as a loss');
  assert(SF.nameList([n64]) === 'n'.repeat(40) + '\u2026', 'shown as 40 characters and an ellipsis');
});

console.log(`\n=== Results: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
