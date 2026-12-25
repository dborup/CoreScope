/**
 * Unit tests (#1770): short node links with a card.
 *
 * Real code only: the /p handoff script is lifted out of the shipped
 * public/index.html (as test-issue-811-node-share-handoff.js does), and
 * public/node-share.js runs in a vm context.
 *
 * Covered:
 *   - /p?node=<8..64 hex> lands on #/nodes/<key> (lower-cased) with
 *     replaceState, one call, nothing else carried; 7 or 65 characters,
 *     non-hex, a SQL wildcard and markup land on the #/nodes list;
 *   - NodeShare.shortURL follows url()'s rule: the viewer's switch, a role
 *     with a card and share.nodes give /p?node=<8 lower-case characters>,
 *     anything else today's #/nodes/<8>; the new link is never longer than
 *     today's;
 *   - NodeShare.shortCopyURL reads the config and the switch at copy time,
 *     with the switch on and off; a missing role (null, as getAttribute
 *     gives it) is today's link;
 *   - both buttons call it at copy time with the node's role: the node
 *     page (nodes.js) and the My Mesh card (home.js, the role on the button
 *     from my-mesh-overview.js).
 *
 * Usage: node test-issue-1770-short-link-card.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = process.env.TEST_ROOT || __dirname;
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');

const PK = '1950dd51' + 'a3'.repeat(28);
const ORIGIN = 'https://mesh.example';

// ── The /p handoff ────────────────────────────────────────────────────────
const html = read('index.html');
const script = (html.match(/<script data-share-handoff>([\s\S]*?)<\/script>/) || [])[1];

function handoff(pathname, search) {
  const calls = { replaceState: [], replace: [] };
  const ctx = {
    URLSearchParams,
    location: { pathname, search, replace: (u) => calls.replace.push(u) },
    history: { replaceState: (s, t, u) => calls.replaceState.push(u) },
  };
  vm.createContext(ctx);
  vm.runInContext(script, ctx);
  return calls;
}

console.log('\n=== #1770: /p?node=<prefix> hands off to the node page ===');

test('8, 9, 63 and 64 characters land on #/nodes/<key>, one replaceState, no reload', () => {
  for (const n of [8, 9, 63, 64]) {
    const c = handoff('/p', '?node=' + PK.slice(0, n));
    assert.deepStrictEqual(c.replaceState, ['/#/nodes/' + PK.slice(0, n)], n + ' characters');
    assert.deepStrictEqual(c.replace, [], n + ' characters: no location.replace');
  }
});

test('an upper-case prefix is lower-cased; tracking keys and others are not carried', () => {
  const c = handoff('/p', '?node=' + PK.slice(0, 8).toUpperCase() + '&v=1&fbclid=x&utm_source=chat&evil=%3Cb%3E');
  assert.deepStrictEqual(c.replaceState, ['/#/nodes/' + PK.slice(0, 8)]);
});

test('7 or 65 characters, non-hex, a SQL wildcard, markup: the #/nodes list, nothing carried', () => {
  for (const bad of [PK.slice(0, 7), PK + 'a', '1950dd5g', '1950dd5%25', '1950dd5_', '%25%25%25%25%25%25%25%25',
    '1950dd51%3Cscript%3E', '1950dd51%0A', '1950dd51%23%2Fmap', '']) {
    assert.deepStrictEqual(handoff('/p', '?node=' + bad).replaceState, ['/#/nodes'], bad);
  }
});

test('under a sub-path, /app/p?node=<prefix> moves to /app/#/nodes/<prefix>', () => {
  assert.deepStrictEqual(handoff('/app/p', '?node=' + PK.slice(0, 8)).replaceState, ['/app/#/nodes/' + PK.slice(0, 8)]);
});

// ── NodeShare.shortURL ────────────────────────────────────────────────────
function shareCtx(extra) {
  const ctx = Object.assign({ console, location: { origin: ORIGIN } }, extra || {});
  ctx.window = ctx;
  vm.createContext(ctx);
  // TerrainProfile.themeDefaults is the switch's rule (node-share.js
  // viewerOn); stubbed with the same reading: on unless stored false.
  ctx.TerrainProfile = { themeDefaults: (t) => ({ shareLinks: !(t && t.shareLinks === false) }) };
  vm.runInContext(read('node-share.js'), ctx);
  return ctx;
}
const CFG = { nodes: true, roles: ['repeater', 'room', 'sensor'] };
const LOC = { origin: ORIGIN };
const OLD = ORIGIN + '/#/nodes/' + PK.slice(0, 8);
const NEW = ORIGIN + '/p?node=' + PK.slice(0, 8);

console.log('\n=== #1770: NodeShare.shortURL follows url()\'s rule ===');

test('a carded role, share.nodes and the switch on: /p?node=<8 lower-case characters>', () => {
  const S = shareCtx().NodeShare;
  for (const role of CFG.roles) assert.strictEqual(S.shortURL(LOC, PK, role, CFG, true), NEW, role);
  assert.strictEqual(S.shortURL(LOC, PK.toUpperCase(), 'repeater', CFG, true), NEW, 'upper-case key');
});

test('otherwise today\'s #/nodes/<8> link', () => {
  const S = shareCtx().NodeShare;
  const cases = [
    ['companion', CFG, true], ['', CFG, true], [null, CFG, true], [undefined, CFG, true],
    ['repeater', CFG, false], ['repeater', CFG, undefined], ['repeater', { nodes: false, roles: CFG.roles }, true],
    ['repeater', { nodes: true }, true], ['repeater', null, true], ['repeater', undefined, true],
  ];
  for (const [role, cfg, viewer] of cases) {
    assert.strictEqual(S.shortURL(LOC, PK, role, cfg, viewer), OLD, JSON.stringify([role, cfg, viewer]));
  }
  // The pre-#1770 call shape (loc, pk) is today's link.
  assert.strictEqual(S.shortURL(LOC, PK), OLD);
});

test('a key that is not 8 hex characters long is never a /p link', () => {
  const S = shareCtx().NodeShare;
  assert.strictEqual(S.shortURL(LOC, PK.slice(0, 7), 'repeater', CFG, true), ORIGIN + '/#/nodes/' + PK.slice(0, 7));
  assert.strictEqual(S.shortURL(LOC, '1950dd5g' + PK.slice(8), 'repeater', CFG, true), ORIGIN + '/#/nodes/1950dd5g');
  assert.strictEqual(S.shortURL(LOC, null, 'repeater', CFG, true), ORIGIN + '/#/nodes/');
});

test('the new link is not longer than today\'s (it is meant for a mesh message)', () => {
  const S = shareCtx().NodeShare;
  for (const origin of ['', 'http://localhost:18080', ORIGIN, 'https://a-very-long-mesh-host-name.example.org']) {
    const neu = S.shortURL({ origin }, PK, 'repeater', CFG, true);
    const old = S.shortURL({ origin }, PK, 'companion', CFG, true);
    assert(neu.indexOf('/p?node=') >= 0 && old.indexOf('/#/nodes/') >= 0, origin);
    assert(neu.length <= old.length, origin + ': ' + neu.length + ' > ' + old.length);
    assert.strictEqual(neu.length, old.length - 1, origin);
  }
});

test('shortCopyURL reads share.nodes and the switch at copy time, on and off', () => {
  const ctx = shareCtx();
  const S = ctx.NodeShare;
  assert.strictEqual(S.shortCopyURL(PK, 'repeater'), OLD, 'no config yet');
  ctx.MC_SHARE_CFG = CFG;
  assert.strictEqual(S.shortCopyURL(PK, 'repeater'), NEW, 'config arrived, switch on by default');
  ctx.SITE_CONFIG = { terrain: { shareLinks: false } };
  assert.strictEqual(S.shortCopyURL(PK, 'repeater'), OLD, 'switch off');
  ctx.SITE_CONFIG = { terrain: { shareLinks: true } };
  assert.strictEqual(S.shortCopyURL(PK, 'repeater'), NEW, 'switch on again');
  assert.strictEqual(S.shortCopyURL(PK, 'companion'), OLD, 'companion');
  assert.strictEqual(S.shortCopyURL(PK, null), OLD, 'a card without a role (getAttribute null)');
  ctx.location = { origin: 'http://other.example' };
  assert.strictEqual(S.shortCopyURL(PK, 'room'), 'http://other.example/p?node=' + PK.slice(0, 8), 'location read at copy time');
  delete ctx.TerrainProfile;
  assert.strictEqual(S.shortCopyURL(PK, 'room'), 'http://other.example/#/nodes/' + PK.slice(0, 8), 'no switch module: fail closed');
});

// ── The two buttons ───────────────────────────────────────────────────────
console.log('\n=== #1770: both Copy short URL buttons use it at copy time ===');

test('node page (nodes.js): the click handler calls shortCopyURL(n.public_key, n.role)', () => {
  const src = read('nodes.js');
  const at = src.indexOf("getElementById('copyShortUrlBtn')?.addEventListener('click'");
  assert(at > 0, 'no click handler on #copyShortUrlBtn');
  const handler = src.slice(at, src.indexOf('});', at));
  assert(/NodeShare\.shortCopyURL\(n\.public_key, n\.role\)/.test(handler), 'not read at copy time with the role');
  assert(!/NodeShare\.shortURL\(/.test(src), 'nodes.js builds the short link elsewhere too');
});

test('My Mesh (home.js): copyShortUrl calls shortCopyURL with the button\'s data-role', () => {
  const src = read('home.js');
  const at = src.indexOf('function copyShortUrl(key, btn)');
  assert(at > 0, 'no copyShortUrl');
  const body = src.slice(at, src.indexOf('\n  }\n', at));
  assert(/NodeShare\.shortCopyURL\(key, btn\.getAttribute\('data-role'\)\)/.test(body), body);
  assert(!/NodeShare\.shortURL\(/.test(src), 'home.js builds the short link elsewhere too');
});

test('My Mesh card (my-mesh-overview.js): the Copy short URL button carries the card\'s role, when it has one', () => {
  const src = read('my-mesh-overview.js');
  const at = src.indexOf("'short-url', c.key)");
  assert(at > 0, 'no Copy short URL button');
  const block = src.slice(at, src.indexOf('tools.appendChild(copy)', at));
  assert(/if \(c\.role\) copy\.setAttribute\('data-role', c\.role\)/.test(block), block);
  // The card is rebuilt when its role changes: role is part of cardSig.
  assert(/JSON\.stringify\(\[c\.key, c\.found, [^\]]*c\.role/.test(src), 'role is not in cardSig');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
