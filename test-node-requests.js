'use strict';
/* #2063: "Requests from the mesh" on a node page shows only what is certain
 * for that node. A request names its receiver by the first byte of the key,
 * so the section says that the requests to this node cannot be counted,
 * how many known nodes start with the same two characters, and links to
 * Analytics › Requests, which counts the prefix. No count, rate, airtime,
 * comparison, sender or route guess, shared prefix or not.
 * The real public/node-requests.js in a vm context. */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-requests.js'), 'utf8');
const ctx = { Intl, console, window: {} };
vm.createContext(ctx);
vm.runInContext(SRC, ctx, { filename: 'node-requests.js' });
const NR = ctx.window.NodeRequests;

const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const self = key('88', 'f');
const peer = (suffix, name, role = 'repeater') => ({ pubkey: key('88', suffix), name, role });
const peers = n => Array.from({ length: n }, (_, i) => peer(String(i + 1), 'Peer ' + String.fromCharCode(65 + i)));
// Every field the endpoint still sends, with numbers a reader must never
// see on the node page.
const answer = over => Object.assign({
  prefix: '88', windowDays: 7, coverageHours: 168,
  requests: 5055, requestsPerDay: 722.1, logins: 217, loginsPerDay: 31,
  responses: 3000, responsesPerDay: 428.6, floodShare: 0.3, relays: 900,
  airtimeMsPerDay: 660000, percentile: 99, distinctRequesters: 12,
  ambiguous: true, sharedPrefix: peers(13), incomplete: false,
  requesters: [{ prefix: 'ab', requests: 3000, requestsPerDay: 428.6, name: 'Asker', pubkey: key('ab', '1'), matchedBy: 'login-prefix' }],
  receiver: { couldBeThisNode: 2, probablyOtherNode: 3801, unknown: 1252, incomplete: false },
}, over);
const WHY = 'We cannot count the requests to this node. A request names its receiver only by the first two characters of the key';
const ANALYTICS = '#/analytics?tab=requests&rtable=receivers&rprefix=88';

// Every text of the view in one string, the names of nodes left out (they
// come from the mesh and may hold digits of their own).
function words(v) {
  return [v.text, v.linkLead, v.linkText, v.othersHeading].join(' | ');
}
// The only digits the section may hold: the known-node count and the prefix.
function onlyCertainDigits(v, prefix, known) {
  let rest = words(v).split(prefix).join(' ');
  if (known != null) rest = rest.replace(new RegExp('\\b' + known + '\\b'), ' ');
  assert.doesNotMatch(rest, /\d/, 'a number that is not certain for this node: ' + words(v));
}

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ok ' + name); }

test('which nodes have the section', () => {
  for (const role of ['repeater', 'room', 'room_server', 'sensor']) assert(NR.applies({ role }));
  for (const role of ['companion', 'unknown', '', null]) assert(!NR.applies({ role }));
  assert(!NR.applies(null));
});

test('a shared prefix: the reason and the number of known nodes, nothing counted', () => {
  const v = NR.formatSection(self, answer());
  assert.equal(v.text, WHY + ', and 14 known nodes start with 88.');
  assert.equal(v.linkLead, 'See the requests to all of them together: ');
  assert.equal(v.linkText, 'Analytics › Requests');
  assert.equal(v.href, ANALYTICS);
  assert.equal(v.othersHeading, 'Other known nodes that start with 88');
  assert.deepEqual(v.others.map(o => [o.name, o.href]), peers(13).map(p => [p.name, '#/nodes/' + p.pubkey]));
  onlyCertainDigits(v, '88', 14);
});

test('two known nodes', () => {
  const v = NR.formatSection(self, answer({ sharedPrefix: peers(1) }));
  assert.equal(v.text, WHY + ', and 2 known nodes start with 88.');
  assert.equal(v.linkLead, 'See the requests to all of them together: ');
  onlyCertainDigits(v, '88', 2);
});

// A node hidden by its name, a blocked one, an inactive one or an
// observer-only key makes the server answer ambiguous without listing it:
// the text never depends on ambiguous, so it cannot hint at them.
test('the only known node: true even if an unknown node shares the prefix', () => {
  for (const ambiguous of [false, true]) {
    const v = NR.formatSection(self, answer({ ambiguous, sharedPrefix: [] }));
    assert.equal(v.text, WHY + ', here 88. No other known node starts with 88, but a node that is not known here can.');
    assert.equal(v.linkLead, 'See the requests to prefix 88: ');
    assert.equal(v.href, ANALYTICS);
    assert.deepEqual([...v.others], []);
    assert.equal(v.othersHeading, '');
    onlyCertainDigits(v, '88', null);
  }
  assert.equal(JSON.stringify(NR.formatSection(self, answer({ ambiguous: true, sharedPrefix: [] }))),
    JSON.stringify(NR.formatSection(self, answer({ ambiguous: false, sharedPrefix: [] }))), 'ambiguous leaves no trace');
});

test('the count is left out when it is not certain', () => {
  const uncertain = WHY + ', here 88, and other nodes can start with 88 too.';
  const bad = [
    null, undefined, {}, answer({ sharedPrefix: undefined }), answer({ sharedPrefix: 'x' }),
    answer({ sharedPrefix: [{ pubkey: 'javascript:alert(1)', name: 'X' }] }),
    answer({ sharedPrefix: [peer('1', 'A'), { pubkey: key('77', '1'), name: 'Other prefix' }] }),
    answer({ sharedPrefix: [peer('1', 'A'), peer('1', 'A again')] }),
    answer({ sharedPrefix: [{ pubkey: self, name: 'Itself' }] }),
  ];
  for (const stats of bad) {
    const v = NR.formatSection(self, stats);
    assert.equal(v.text, uncertain, JSON.stringify(stats && stats.sharedPrefix));
    assert.equal(v.linkLead, 'See the requests to prefix 88: ');
    assert.equal(v.href, ANALYTICS);
    assert.deepEqual([...v.others], []);
    onlyCertainDigits(v, '88', null);
  }
});

test('the prefix comes from the node\'s own key, also with a leading zero or letters', () => {
  assert.match(NR.formatSection(key('03', '1'), answer({ prefix: 'ff', sharedPrefix: [] })).text, /here 03\. No other known node starts with 03,/);
  const v = NR.formatSection(key('ab', '1').toUpperCase(), answer({ sharedPrefix: [{ pubkey: key('ab', '2'), name: 'B' }] }));
  assert.equal(v.text, WHY + ', and 2 known nodes start with AB.');
  assert.equal(v.href, '#/analytics?tab=requests&rtable=receivers&rprefix=ab');
});

test('a lower-case key still says its prefix in capitals, in every sentence and in the link (PR 2065 F1)', () => {
  const low = key('ab', '1');
  assert.equal(low, low.toLowerCase());
  const alone = NR.formatSection(low, answer({ sharedPrefix: [] }));
  assert.equal(alone.text, WHY + ', here AB. No other known node starts with AB, but a node that is not known here can.');
  assert.equal(alone.linkLead, 'See the requests to prefix AB: ');
  assert.equal(alone.href, '#/analytics?tab=requests&rtable=receivers&rprefix=ab');
  const unknown = NR.formatSection(low, null);
  assert.equal(unknown.text, WHY + ', here AB, and other nodes can start with AB too.');
  const several = NR.formatSection(low, answer({ sharedPrefix: [{ pubkey: key('ab', '2'), name: 'B' }, { pubkey: key('ab', '3'), name: 'C' }] }));
  assert.equal(several.text, WHY + ', and 3 known nodes start with AB.');
  assert.equal(several.othersHeading, 'Other known nodes that start with AB');
  for (const v of [alone, unknown, several]) assert.doesNotMatch(words(v), /\bab\b/, 'a lower-case prefix in the words: ' + words(v));
});

test('no count, rate, airtime, comparison, sender or route guess, whatever the answer holds', () => {
  for (const over of [{}, { ambiguous: false, sharedPrefix: [] }, { requests: 0, requestsPerDay: 0, receiver: null },
    { coverageHours: 3, incomplete: true }, { requests: 7, requestsPerDay: 1, sharedPrefix: peers(2) }]) {
    const v = NR.formatSection(self, answer(over));
    const all = words(v);
    assert.doesNotMatch(all, /a day|airtime|asked|more often|who asks|login|answers|flood|at most|probably|could have been|route|too low|counted\b/i, all);
    assert.doesNotMatch(all, /Asker/);
    const others = over.sharedPrefix || peers(13);
    onlyCertainDigits(v, '88', others.length ? others.length + 1 : null);
  }
});

test('names stay data: a link per known node, never a link from a non-key', () => {
  const v = NR.formatSection(self, answer({ sharedPrefix: [peer('1', '<img src=x onerror=alert(1)>'), peer('2', '')] }));
  assert.deepEqual(v.others.map(o => o.name), ['<img src=x onerror=alert(1)>', key('88', '2')]);
  assert.doesNotMatch(SRC, /innerHTML|insertAdjacentHTML|outerHTML/);
});

// Analytics › Requests and Airtime use these; they stay.
test('the shared number helpers stay', () => {
  assert.equal(NR.rounded(0.04), 'under 0.1');
  assert.equal(NR.rounded(722.14), '722');
  assert.equal(NR.percent(99.5), 'over 99%');
  assert.equal(NR.airtime(660000), 'about 11 min');
});

test('the code that only served the counts is gone', () => {
  for (const gone of ['formatStats', 'receiverSplit', 'formatRequester', 'formatCoverage', 'COMPARE_FROM_PER_DAY', 'ROUTE_HELP', 'Who asks', 'How is this counted?']) {
    assert(!SRC.includes(gone), gone + ' is still in node-requests.js');
  }
});

// The fold of the other known nodes, built into a minimal DOM (PR 2065 F3):
// a name with a right-to-left override stays inside <bdi>, so it cannot turn
// the words around it, and it is text, never markup.
async function foldTest() {
  const tree = tag => {
    const e = {
      tagName: tag.toUpperCase(), children: [], className: '', id: '', href: '', hidden: false, dataset: {}, attrs: {},
      append(...xs) { for (const x of xs) e.children.push(typeof x === 'string' ? { text: x } : x); },
      replaceChildren(...xs) { e.children = []; e.append(...xs); },
      setAttribute(k, v) { e.attrs[k] = String(v); },
      contains() { return false; },
      closest() { return null; },
      set textContent(t) { e.children = [{ text: String(t) }]; },
      get textContent() { return e.children.map(c => 'text' in c ? c.text : c.textContent).join(''); },
    };
    return e;
  };
  const doc = { createElement: tree, activeElement: null };
  const dom = { Intl, console, document: doc, window: {} };
  vm.createContext(dom);
  vm.runInContext(SRC, dom, { filename: 'node-requests.js' });
  const RLO = '\u202E';
  const evil = RLO + 'Hill Top';
  const section = dom.window.NodeRequests.create({ public_key: self, role: 'repeater' },
    () => Promise.resolve(answer({ sharedPrefix: [peer('1', evil), peer('2', 'Plain Peer')] })));
  await new Promise(resolve => setImmediate(resolve));
  const all = (e, pred, out = []) => { if (pred(e)) out.push(e); (e.children || []).forEach(c => all(c, pred, out)); return out; };
  const fold = all(section, e => e.tagName === 'DETAILS')[0];
  assert(fold, 'the fold is drawn');
  const items = all(fold, e => e.tagName === 'LI');
  assert.equal(items.length, 2);
  for (const li of items) {
    const a = li.children[0];
    assert.equal(a.tagName, 'A');
    assert.equal(a.children.length, 1, 'the link holds the name and nothing else');
    assert.equal(a.children[0].tagName, 'BDI');
  }
  assert.equal(items[0].children[0].children[0].textContent, evil);
  // The override is nowhere outside a <bdi>.
  const outside = (e, inBdi = false, hits = []) => {
    if ('text' in e) { if (!inBdi && e.text.includes(RLO)) hits.push(e.text); return hits; }
    (e.children || []).forEach(c => outside(c, inBdi || e.tagName === 'BDI', hits));
    return hits;
  };
  assert.deepEqual(outside(section), []);
  assert(section.textContent.includes(RLO), 'the name is shown');
}

foldTest().then(() => {
  passed++; console.log('  ok a name with a right-to-left override stays inside <bdi> in the fold');
  console.log(`\n${passed} passed`);
}, e => { console.error(e); process.exit(1); });
