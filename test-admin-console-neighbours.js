'use strict';
/* Tests for admin-console/neighbours.js (decision C3): a
 * `neighbors` reply in the command box's history as one row per neighbour,
 * named from MeshView's /api/resolve-hops with one read per reply.
 *
 * The reply is a real repeater's, from the repeater firmware's
 * formatNeighborsReply (simple_repeater/MyMesh.cpp): newest first, one
 * "PREFIX:secs_ago:snr" line per neighbour, the prefix the first 4 bytes of
 * its key in upper-case hex, secs_ago a uint32 printed with %d and the SNR
 * times 4; "-none-" with no neighbours. The names are what a live CoreScope's
 * /api/resolve-hops answered for those prefixes that day.
 *
 * Run: node test-admin-console-neighbours.js
 */
const assert = require('assert');
const NB = require('./admin-console/neighbours.js');
const D = require('./admin-console/data.js');
const { fakeWin, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const NODE = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
const REPLY = [
  'F9F5D0E9:8:55',
  '4911BB6D:10:50',
  '7E7B0251:11:48',
  'AB572ACC:12:52',
  'FB71A493:13:49',
  'E547BABF:14:46',
  '33E3FC1A:16:45',
].join('\n');
const NAMES = {
  f9f5d0e9: 'RAK4631 Repeater', '4911bb6d': 'Kunsthall 🎨', '7e7b0251': 'rabbit', ab572acc: 'XiaoS3 Repeater2',
  fb71a493: 'XiaoS3 Repeater1', e547babf: 'SenseCap_Solar Repeater', '33e3fc1a': 'XiaoS3 Repeater10',
};
const PREFIXES = Object.keys(NAMES);

// One hop of /api/resolve-hops as gw answers it.
function hop(prefix, names) {
  const candidates = names.map((n, i) => ({ name: n, pubkey: prefix + String(i).repeat(56), lat: null, lon: null, affinityScore: null }));
  if (candidates.length === 0) return { name: null, candidates: [], conflicts: [], confidence: 'no_match' };
  return { name: names[0], pubkey: candidates[0].pubkey, candidates, conflicts: [], confidence: candidates.length > 1 ? 'ambiguous' : 'unique_prefix' };
}
function resolved(map) {
  const r = {};
  for (const [p, names] of Object.entries(map)) r[p] = hop(p, names);
  return { status: 200, data: { resolved: r } };
}
const ALL = resolved(Object.fromEntries(PREFIXES.map((p) => [p, [NAMES[p]]])));

// A reader that answers by path; reads lists every path read.
function fakeReader(answer) {
  const r = { reads: [], read(p) { r.reads.push(p); return Promise.resolve(typeof answer === 'function' ? answer(p) : answer); } };
  return r;
}

function mounted(answer) {
  const win = fakeWin();
  const reader = fakeReader(answer);
  const box = { views: [], viewReply(fn) { box.views.push(fn); } };
  NB.mount(win, box, { reader, D, now: () => 0 });
  return { win, reader, box, view: (command, text) => box.views[0](command, text, NODE) };
}

// The view's parts: the note, the table rows as text, the raw fold.
function parts(el) {
  const kids = el.children;
  const note = kids[0].textContent;
  const scroll = kids.find((k) => k.className === 'console-data-scroll');
  const raw = kids[kids.length - 1];
  const rows = scroll ? scroll.children[0].children[1].children.map((tr) =>
    tr.children.map((td) => (td.children.length ? td.children[0].textContent : td.textContent))) : null;
  const head = scroll ? scroll.children[0].children[0].children[0].children.map((th) => th.textContent) : null;
  return { note, head, rows, raw: [raw.tag, raw.children[0].tag, raw.children[0].textContent, raw.children[1].tag, raw.children[1].textContent] };
}

// --- the reply ---

test('isNeighbours: only the neighbors command', () => {
  assert.strictEqual(NB.isNeighbours('neighbors'), true);
  for (const c of ['neighbours', 'neighbors x', 'NEIGHBORS', 'discover.neighbors', '', null, undefined]) {
    assert.strictEqual(NB.isNeighbours(c), false, String(c));
  }
});

test('parse: one row per line, the prefix in lower case, the SNR divided by 4', () => {
  const p = NB.parse(REPLY);
  assert.strictEqual(p.rows.length, 7);
  assert.deepStrictEqual(p.rows[0], { prefix: 'f9f5d0e9', shown: 'F9F5D0E9', secs: 8, snr: 13.75 });
  assert.deepStrictEqual(p.rows[6], { prefix: '33e3fc1a', shown: '33E3FC1A', secs: 16, snr: 11.25 });
  assert.deepStrictEqual(NB.parse('0A0B0C0D:0:-20').rows, [{ prefix: '0a0b0c0d', shown: '0A0B0C0D', secs: 0, snr: -5 }]);
  assert.deepStrictEqual(NB.parse('0A0B0C0D:5:127').rows[0].snr, 31.75);
  assert.deepStrictEqual(NB.parse('0A0B0C0D:5:-128').rows[0].snr, -32);
});

test('parse: -none- is no neighbours', () => {
  assert.deepStrictEqual(NB.parse('-none-'), { rows: [] });
});

test('parse: a negative secs_ago (a uint32 printed with %d, after a clock change) is a time unknown', () => {
  assert.strictEqual(NB.parse('F9F5D0E9:-5:55').rows[0].secs, null);
  assert.strictEqual(NB.parse('F9F5D0E9:-2147483648:55').rows[0].secs, null);
  assert.strictEqual(NB.parse('F9F5D0E9:2147483647:55').rows[0].secs, 2147483647);
  // A uint32 printed with %d lies from -2147483648 to 2147483647.
  for (const t of ['F9F5D0E9:2147483648:55', 'F9F5D0E9:-2147483649:55', 'F9F5D0E9:-99999999999:55']) {
    assert.strictEqual(NB.parse(t), null, t);
  }
});

test('parse: anything else is not a neighbours reply, so it shows as text', () => {
  for (const t of [
    '', '(an empty reply)', 'Unknown command', 'f9f5d0e9:8:55', 'F9F5D0E:8:55', 'F9F5D0E9A:8:55', 'F9F5D0E9:8', 'F9F5D0E9:8:55:1',
    'F9F5D0E9: 8:55', ' F9F5D0E9:8:55', 'F9F5D0E9:8:55 ', 'F9F5D0E9:8:55\n', 'F9F5D0E9:8:55\n\n4911BB6D:10:50', 'F9F5D0E9:8:128',
    'F9F5D0E9:8:-129', 'F9F5D0E9:8:5.5', 'F9F5D0E9:99999999999:55', '-none-\nF9F5D0E9:8:55', 'G9F5D0E9:8:55', null, undefined, 5,
  ]) {
    assert.strictEqual(NB.parse(t), null, JSON.stringify(t));
  }
  const many = Array.from({ length: NB.MAX_LINES + 1 }, (_, i) => (0x10000000 + i).toString(16).toUpperCase() + ':1:4').join('\n');
  assert.strictEqual(NB.parse(many), null, 'more lines than a reply holds');
  assert.strictEqual(NB.parse(many.split('\n').slice(0, NB.MAX_LINES).join('\n')).rows.length, NB.MAX_LINES);
  assert.strictEqual(NB.MAX_LINES, 32);
});

test('heardText: how long ago, or a time unknown', () => {
  assert.strictEqual(NB.heardText(D, 8), '8 s ago');
  assert.strictEqual(NB.heardText(D, 0), 'just now');
  assert.strictEqual(NB.heardText(D, 600), '10 min ago');
  assert.strictEqual(NB.heardText(D, 7200), '2 h ago');
  assert.strictEqual(NB.heardText(D, 3 * 86400), '3 days ago');
  assert.strictEqual(NB.heardText(D, null), 'time unknown');
});

// --- the names ---

test('lookupPath: one resolve-hops read for the prefixes', () => {
  assert.strictEqual(NB.lookupPath(['f9f5d0e9', '4911bb6d']), '/api/resolve-hops?hops=f9f5d0e9,4911bb6d');
});

test('matchesFrom: the names resolve-hops gives for a prefix, every match, a missing name as empty', () => {
  const data = resolved({ f9f5d0e9: ['RAK4631 Repeater'], '7e7b0251': ['rabbit', 'rabbit 2'], '4911bb6d': [] }).data;
  assert.deepStrictEqual(NB.matchesFrom(data, 'f9f5d0e9'), ['RAK4631 Repeater']);
  assert.deepStrictEqual(NB.matchesFrom(data, '7e7b0251'), ['rabbit', 'rabbit 2']);
  assert.deepStrictEqual(NB.matchesFrom(data, '4911bb6d'), []);
  assert.deepStrictEqual(NB.matchesFrom(data, 'ab572acc'), [], 'not in the answer');
  data.resolved.ab572acc = { candidates: [{ name: null, pubkey: 'ab'.repeat(32) }, { name: 7, pubkey: 'ac'.repeat(32) }, { name: 'x' }, null, 'y'] };
  assert.deepStrictEqual(NB.matchesFrom(data, 'ab572acc'), ['', ''], 'no name: empty; no key: left out');
  for (const bad of [null, undefined, {}, { resolved: null }, { resolved: { f9f5d0e9: null } }, { resolved: { f9f5d0e9: { candidates: 'x' } } }]) {
    assert.deepStrictEqual(NB.matchesFrom(bad, 'f9f5d0e9'), [], JSON.stringify(bad));
  }
  assert.deepStrictEqual(NB.matchesFrom({ resolved: Object.create({ f9f5d0e9: hop('f9f5d0e9', ['inherited']) }) }, 'f9f5d0e9'), [], 'own keys only');
});

test('nameText: the name, unknown, unnamed, every match of an ambiguous prefix, or why there is none', () => {
  assert.strictEqual(NB.nameText(['rabbit']), 'rabbit');
  assert.strictEqual(NB.nameText(['']), 'Unnamed node');
  assert.strictEqual(NB.nameText([]), 'Unknown node');
  assert.strictEqual(NB.nameText(['rabbit', '']), 'Ambiguous prefix: rabbit or an unnamed node');
  assert.strictEqual(NB.nameText(['A', 'B', 'C', 'D', 'E']), 'Ambiguous prefix: A or B or C or D or E');
  assert.strictEqual(NB.nameText(['A', 'B', 'C', 'D', 'E', 'F', 'G']), 'Ambiguous prefix: A or B or C or D or E, and 2 more');
  assert.strictEqual(NB.nameText(null, 'pending'), 'Looking up…');
  assert.strictEqual(NB.nameText(null, 'failed'), 'Name not read');
});

// --- the view ---

test('mount: nothing without the data reader; with it, a view on the box', () => {
  const box = { views: [], viewReply(fn) { box.views.push(fn); } };
  NB.mount(fakeWin(), box, null);
  NB.mount(fakeWin(), box, { D });
  NB.mount(fakeWin(), box, { reader: fakeReader(ALL) });
  assert.strictEqual(box.views.length, 0);
  NB.mount(fakeWin(), box, { reader: fakeReader(ALL), D });
  assert.strictEqual(box.views.length, 1);
});

test('the view takes only a neighbors reply that parses; the rest stays text', () => {
  const t = mounted(ALL);
  assert.strictEqual(t.view('ver', 'v1.19.0'), null);
  assert.strictEqual(t.view('get name', REPLY), null, 'another command\'s reply, however it reads');
  assert.strictEqual(t.view('neighbors', 'Unknown command'), null);
  assert.deepStrictEqual(t.reader.reads, []);
});

test('a neighbors reply: a row per neighbour, newest first, the prefix kept, named by one read for the whole reply', async () => {
  const t = mounted(ALL);
  const el = t.view('neighbors', REPLY);
  assert.strictEqual(el.className, 'console-neighbours');
  let p = parts(el);
  assert.strictEqual(p.note, '7 neighbours, newest heard first.');
  assert.deepStrictEqual(p.head, ['Neighbour', 'Prefix', 'Heard', 'SNR']);
  assert.deepStrictEqual(p.rows[0], ['Looking up…', 'F9F5D0E9', '8 s ago', '13.8 dB'], 'the rows at once, the names on their way');
  assert.deepStrictEqual(t.reader.reads, ['/api/resolve-hops?hops=' + PREFIXES.join(',')], 'one read, every prefix');
  await settle();
  p = parts(el);
  assert.deepStrictEqual(p.rows, [
    ['RAK4631 Repeater', 'F9F5D0E9', '8 s ago', '13.8 dB'],
    ['Kunsthall 🎨', '4911BB6D', '10 s ago', '12.5 dB'],
    ['rabbit', '7E7B0251', '11 s ago', '12.0 dB'],
    ['XiaoS3 Repeater2', 'AB572ACC', '12 s ago', '13.0 dB'],
    ['XiaoS3 Repeater1', 'FB71A493', '13 s ago', '12.3 dB'],
    ['SenseCap_Solar Repeater', 'E547BABF', '14 s ago', '11.5 dB'],
    ['XiaoS3 Repeater10', '33E3FC1A', '16 s ago', '11.3 dB'],
  ]);
  assert.deepStrictEqual(p.raw, ['details', 'summary', 'The reply as sent', 'pre', REPLY], 'the raw reply in a fold');
  assert.strictEqual(el.children[2].className, 'console-more console-neighbours-raw', 'the console\'s fold, with its marker');
  assert.strictEqual(t.reader.reads.length, 1);
});

test('names already read are kept for the page: the same reply again reads nothing; new prefixes are read alone', async () => {
  const t = mounted((path) => (path.indexOf('0a0b0c0d') >= 0 ? resolved({ '0a0b0c0d': ['New One'] }) : ALL));
  t.view('neighbors', REPLY);
  await settle();
  const again = t.view('neighbors', REPLY);
  assert.deepStrictEqual(parts(again).rows.map((r) => r[0]), PREFIXES.map((x) => NAMES[x]), 'named at once');
  assert.strictEqual(t.reader.reads.length, 1, 'nothing read again');
  const mixed = t.view('neighbors', '0A0B0C0D:3:40\nF9F5D0E9:9:55');
  assert.deepStrictEqual(parts(mixed).rows.map((r) => r[0]), ['Looking up…', 'RAK4631 Repeater']);
  assert.deepStrictEqual(t.reader.reads.slice(1), ['/api/resolve-hops?hops=0a0b0c0d'], 'only the new prefix');
  await settle();
  assert.deepStrictEqual(parts(mixed).rows.map((r) => r[0]), ['New One', 'RAK4631 Repeater']);
});

test('two neighbours with the same prefix: the prefix read once, both rows named', async () => {
  const t = mounted(ALL);
  const el = t.view('neighbors', 'F9F5D0E9:8:55\nF9F5D0E9:20:40');
  assert.deepStrictEqual(t.reader.reads, ['/api/resolve-hops?hops=f9f5d0e9']);
  await settle();
  assert.deepStrictEqual(parts(el).rows.map((r) => r[0]), ['RAK4631 Repeater', 'RAK4631 Repeater']);
});

test('a prefix MeshView does not know: unknown node, and asked again with the next reply', async () => {
  const t = mounted(resolved({ '0a0b0c0d': [] }));
  const el = t.view('neighbors', '0A0B0C0D:300:-20');
  await settle();
  assert.deepStrictEqual(parts(el).rows, [['Unknown node', '0A0B0C0D', '5 min ago', '-5.0 dB']]);
  t.view('neighbors', '0A0B0C0D:301:-20');
  assert.strictEqual(t.reader.reads.length, 2, 'not kept as unknown');
});

test('an ambiguous prefix: every match, marked', async () => {
  const t = mounted(resolved({ f9f5d0e9: ['RAK4631 Repeater', 'Other Hill'] }));
  const el = t.view('neighbors', 'F9F5D0E9:8:55');
  await settle();
  assert.strictEqual(parts(el).rows[0][0], 'Ambiguous prefix: RAK4631 Repeater or Other Hill');
});

test('names that could not be read: the rows stay with their prefixes, and the next reply asks again', async () => {
  for (const answer of [{ status: 0, data: null }, { status: 500, data: { error: 'x' } }, { status: 401, data: null },
    { status: 200, data: null }, { status: 200, data: { resolved: 'x' } }, { status: 404, data: ALL.data }]) {
    const t = mounted(answer);
    const el = t.view('neighbors', REPLY);
    await settle();
    const rows = parts(el).rows;
    assert.deepStrictEqual(rows.map((r) => r[0]), Array(7).fill('Name not read'), JSON.stringify(answer));
    assert.deepStrictEqual(rows.map((r) => r[1]), REPLY.split('\n').map((l) => l.slice(0, 8)));
    t.view('neighbors', REPLY);
    assert.strictEqual(t.reader.reads.length, 2, 'nothing kept: ' + JSON.stringify(answer));
  }
  const thrown = mounted(() => { throw new Error('no network'); });
  const el = thrown.view('neighbors', 'F9F5D0E9:8:55');
  await settle();
  assert.strictEqual(parts(el).rows[0][0], 'Name not read', 'a read that throws');
});

test('-none-: said in words, the raw reply in the fold, nothing read', () => {
  const t = mounted(ALL);
  const el = t.view('neighbors', '-none-');
  const p = parts(el);
  assert.strictEqual(p.note, 'No neighbours yet. discover.neighbors asks the neighbours to answer.');
  assert.strictEqual(p.rows, null, 'no table');
  assert.deepStrictEqual(p.raw, ['details', 'summary', 'The reply as sent', 'pre', '-none-']);
  assert.deepStrictEqual(t.reader.reads, []);
});

test('one neighbour, and a time unknown', async () => {
  const t = mounted(ALL);
  const el = t.view('neighbors', '7E7B0251:-3:48');
  await settle();
  const p = parts(el);
  assert.strictEqual(p.note, '1 neighbour.');
  assert.deepStrictEqual(p.rows, [['rabbit', '7E7B0251', 'time unknown', '12.0 dB']]);
});

test('a name is set as text, never as markup', async () => {
  const evil = '<img src=x onerror="alert(1)">';
  const t = mounted(resolved({ f9f5d0e9: [evil] }));
  const el = t.view('neighbors', 'F9F5D0E9:8:55');
  await settle();
  assert.strictEqual(parts(el).rows[0][0], evil);
  const seen = [];
  (function walk(e) { seen.push(e); (e.children || []).forEach(walk); })(el);
  assert.ok(seen.every((e) => !('innerHTML' in e)), 'no markup set anywhere');
});

test('the names kept for the page are capped: the oldest goes first', async () => {
  const t = mounted((path) => {
    const hops = path.split('hops=')[1].split(',');
    return resolved(Object.fromEntries(hops.map((h) => [h, ['N-' + h]])));
  });
  const line = (i) => (0x10000000 + i).toString(16).toUpperCase() + ':1:4';
  for (let i = 0; i <= NB.NAMES_MAX; i += 8) {
    t.view('neighbors', Array.from({ length: 8 }, (_, k) => line(i + k)).join('\n'));
    await settle();
  }
  const reads = t.reader.reads.length;
  t.view('neighbors', line(NB.NAMES_MAX + 7));
  assert.strictEqual(t.reader.reads.length, reads, 'the newest is kept');
  t.view('neighbors', line(0));
  assert.strictEqual(t.reader.reads.length, reads + 1, 'the oldest was let go');
  assert.strictEqual(NB.NAMES_MAX, 256);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})();
