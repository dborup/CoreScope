/**
 * #1762 — unit tests for the account page rebuilt after the owner's sketch:
 * each node once, the settings as short rows with their state when closed,
 * and rows that can be opened from, and shared by, the address. Loads the
 * real public/account.js, account-links.js and account-adminkeys.js into a
 * vm context with the fake DOM of the #1617 tests (no copies).
 *
 *   1. followed(): the My Mesh list without the owned nodes, whatever the
 *      owned node's tier or state, so no node is in both lists;
 *   2. settingsState(): each closed row's state, and what needs an answer
 *      (a pending companion code, unread notices, starred nodes to add) as
 *      a number and a word;
 *   3. tabAddress() and TAB_ROWS: the page's own ?tab= names a row, &node=
 *      an owned node; other parameters stay; old links keep working;
 *   4. an owned row says whether the node is in My Mesh and adds or
 *      removes it there; opening or closing a row is reported (its address);
 *   5. the notices in their own row: no second heading, their own status
 *      line, a refusal's outcome shown there;
 *   6. a code proven while the page is open: onLinked once per newly linked
 *      node, and redrawRows moves the node into "You own" with the open
 *      rows kept and the link code left alone.
 *
 * Usage: node test-1762-account-page.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { fakeDom } = require('./tests/account-rows-fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const K = (c) => c.repeat(64);
const A = K('a'), B = K('b'), C = K('c'), D = K('d'), E = K('e'), F = K('f');
const DAY = Date.UTC(2026, 10, 1);

function load(hash) {
  const document = fakeDom();
  const store = {};
  const ctx = {
    console, Date, JSON, Math, Number, String, Array, Object, RegExp, Promise, encodeURIComponent, decodeURIComponent, isFinite,
    setTimeout, clearTimeout,
    document,
    location: { hash: hash || '#/account' },
    navigator: {},
    sessionStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['account.js', 'account-links.js', 'account-adminkeys.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, document, store, Acc: ctx.Account, L: ctx.AccountLinks };
}

const link = (pk, over) => Object.assign({ pubkey: pk, name: 'N' + pk[0].toUpperCase(), role: 'repeater', linkId: pk[0], tier: 'verified', method: 'manual', linkedAt: DAY, showPublic: false, showPublicConsent: 0, coOwners: [] }, over || {});

// ── 1. Each node once ───────────────────────────────────────────────────
{
  const { Acc } = load();
  test('followed: the My Mesh nodes the account does not own, in every state of the owned node', () => {
    const acc = { links: [
      link(A),                                                        // verified
      link(B.toUpperCase(), { tier: 'self_reported', method: 'admin_login' }), // admin login, other case
      link(C, { showPublic: true, showPublicConsent: 1 }),             // shown publicly
      link(D, { name: '' }),                                           // hidden name: unknown
    ] };
    const my = [
      { pubkey: A, name: 'A' }, { pubkey: B, name: 'B' }, { pubkey: C.toUpperCase(), name: 'C' }, { pubkey: D },
      { pubkey: E, name: 'pending add' }, { pubkey: F }, // followed only; F unknown (no name)
    ];
    const f = Acc.followed(my, acc).map((n) => n.pubkey);
    assert.deepStrictEqual(f, [E, F]);
    const owned = acc.links.map((l) => l.pubkey.toLowerCase());
    const all = owned.concat(f.map((k) => k.toLowerCase()));
    assert.strictEqual(new Set(all).size, all.length, 'a node stands twice');
    // Every My Mesh node stands somewhere.
    my.forEach((n) => assert.ok(all.includes(n.pubkey.toLowerCase()), 'missing ' + n.pubkey));
  });
  test('followed: no account links, no list, junk entries', () => {
    assert.deepStrictEqual(Acc.followed([{ pubkey: A }], {}).length, 1);
    assert.strictEqual(Acc.followed(null, { links: [link(A)] }).length, 0);
    assert.strictEqual(Acc.followed([null, { pubkey: A }], { links: [null, link(A)] }).length, 0);
  });
  test('followed: 60 owned and 60 followed in under 20 ms (no nested scan)', () => {
    const many = []; const links = [];
    for (let i = 0; i < 120; i++) { const pk = i.toString(16).padStart(64, '0'); many.push({ pubkey: pk }); if (i < 60) links.push(link(pk)); }
    const t = Date.now();
    for (let r = 0; r < 100; r++) Acc.followed(many, { links });
    assert.strictEqual(Acc.followed(many, { links }).length, 60);
    assert.ok((Date.now() - t) / 100 < 20);
  });
}

// ── 2. The closed rows ──────────────────────────────────────────────────
{
  const { Acc } = load();
  const base = { identities: [{ id: 'i1' }, { id: 'i2' }], passkeys: [{ id: 'p' }], displayName: 'Alice', showNamePublic: true, sync: { favorites: false }, notices: [], unreadNotices: 0 };
  test('settingsState: each row says its state', () => {
    const s = Acc.settingsState(base, { passkeys: true });
    assert.strictEqual(s.signin.text, '2 companions, 1 passkey');
    assert.strictEqual(s.name.text, 'Alice, shown publicly');
    assert.strictEqual(s.favorites.text, 'Off');
    assert.strictEqual(s.notices.text, 'None');
    assert.strictEqual(s.security.text, '');
    ['signin', 'name', 'favorites', 'notices', 'security'].forEach((k) => assert.strictEqual(s[k].attention, ''));
  });
  test('settingsState: without passkeys, one companion, no name, favorites on', () => {
    const s = Acc.settingsState(Object.assign({}, base, { identities: [{}], displayName: '', sync: { favorites: true } }), { passkeys: false, favCount: 5 });
    assert.strictEqual(s.signin.text, '1 companion');
    assert.strictEqual(s.name.text, 'Not set');
    assert.strictEqual(s.favorites.text, 'On, 5');
    assert.strictEqual(Acc.settingsState(Object.assign({}, base, { showNamePublic: false }), {}).name.text, 'Alice, not shown publicly');
  });
  test('what needs an answer shows on the closed row as a number and a word', () => {
    const s = Acc.settingsState(Object.assign({}, base, { notices: [{}, {}, {}], unreadNotices: 2 }), { companionCode: true, favOffer: 4 });
    assert.strictEqual(s.signin.attention, 'Code waiting');
    assert.strictEqual(s.notices.text, '3 notices');
    assert.strictEqual(s.notices.attention, '2 new');
    assert.strictEqual(Acc.settingsState(Object.assign({}, base, { notices: [{}], unreadNotices: 1 }), {}).notices.text, '1 notice');
    assert.strictEqual(s.favorites.attention, '4 to add');
  });
}

// ── 3. The address ──────────────────────────────────────────────────────
{
  const { Acc } = load();
  test('tabAddress: sets, replaces and drops ?tab= and &node=, keeps the rest', () => {
    assert.strictEqual(Acc.tabAddress('#/account', 'signin'), '#/account?tab=signin');
    assert.strictEqual(Acc.tabAddress('#/account?tab=notices', 'name'), '#/account?tab=name');
    assert.strictEqual(Acc.tabAddress('#/account?tab=links&node=' + A, 'security'), '#/account?tab=security');
    assert.strictEqual(Acc.tabAddress('#/account', 'links', A), '#/account?tab=links&node=' + A);
    assert.strictEqual(Acc.tabAddress('#/account?pubkey=' + B + '&tab=name', ''), '#/account?pubkey=' + B);
    assert.strictEqual(Acc.tabAddress('#/account?tab=name', ''), '#/account');
  });
  test('TAB_ROWS: the page\'s tab names open their row; links and notices keep working', () => {
    const T = Acc.TAB_ROWS;
    assert.strictEqual(T.signin, 'signin');
    assert.strictEqual(T.companions, 'signin');
    assert.strictEqual(T.passkeys, 'signin');
    assert.strictEqual(T.name, 'name');
    assert.strictEqual(T.favorites, 'favorites');
    assert.strictEqual(T.notices, 'notices');
    assert.strictEqual(T.security, 'security');
    assert.strictEqual(T.links, undefined, 'links is the owned section, not a settings row');
  });
  test('tabRow (review F2): ?tab= names from Object.prototype, junk and other case open no row', () => {
    ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'links', 'bogus', 'SIGNIN', '', undefined, null].forEach((t) => {
      assert.strictEqual(Acc.tabRow(t), '', String(t));
    });
    assert.strictEqual(Acc.tabRow('passkeys'), 'signin');
    assert.strictEqual(Acc.tabRow('security'), 'security');
  });
  test('account.js: an opened row goes in the address with replaceState (no navigation), a closed one leaves it', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
    assert.match(src, /h\.replaceState\(h\.state, '', next\)/);
    assert.match(src, /setAddress\(r\.key, '', !d\.open\)/);
    assert.match(src, /onRowToggle: function \(pubkey, on\) \{ setAddress\('links', pubkey, !on\); \}/);
    assert.ok(!/location\.hash\s*=/.test(src), 'a hash assignment would re-route the page');
  });
  test('account.js: the settings rows are <details> with a <summary>, open rows kept across redraws', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
    assert.match(src, /'<details class="acct-set" id="acct-row-' \+ r\.key/);
    assert.match(src, /'<summary class="acct-set-sum"/);
    assert.match(src, /d\.open = !!v\.openRows\[r\.key\];/);
    assert.match(src, /'<span class="acct-set-state" data-testid="account-row-' \+ r\.key \+ '-state">'/);
    // Icons from the site's sprite only.
    const icons = [...src.matchAll(/icon: '(ph-[a-z-]+)'/g)].map((m) => m[1]);
    const sprite = fs.readFileSync(path.join(__dirname, 'public', 'icons', 'phosphor-sprite.svg'), 'utf8');
    assert.strictEqual(icons.length, 5);
    icons.forEach((i) => assert.ok(sprite.includes('id="' + i + '"'), 'not in the sprite: ' + i));
  });
  test('account.js: "Delete account" still asks first, in the page\'s words (My Mesh, review N2)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
    assert.ok(src.includes("confirmStep(this, 'Delete your account and its My Mesh list? This browser keeps its own saved nodes.', 'Delete account', function () {\n          return call('DELETE', '/account');\n        }, REVOKE_TEXT.del);"));
    assert.ok(src.includes("confirmStep(this, 'End every session of this account, on all devices?', 'Sign out everywhere', function () {"));
  });
  test('account.css: the #1762 block uses theme variables only and 44 px rows', () => {
    const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
    const block = css.slice(css.indexOf('/* #1762'));
    assert.ok(block.length > 100);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block.replace(/\/\*[\s\S]*?\*\//g, '')), 'a hard-coded colour');
    assert.match(block, /\.acct-set-sum \{[^}]*min-height: 48px/);
  });
}

// ── 4–6. account-links.js in the page ───────────────────────────────────
function page(env, acc, opts) {
  opts = opts || {};
  const p = { calls: [], toggles: [], mesh: [], linked: 0, view: {}, flash: null, polls: [] };
  p.deps = () => ({
    view: p.view,
    account: acc,
    myNodeKeys: opts.keys || [A],
    noticesHost: p.nHost,
    flash: p.flash && p.flash.where !== 'notices' ? p.flash : null,
    noticesFlash: p.flash && p.flash.where === 'notices' ? p.flash : null,
    call: (m, u, b) => { p.calls.push([m, u, b]); return opts.fail ? Promise.reject(Object.assign(new Error('no'), { status: 500 })) : Promise.resolve({ requestId: 'r' + p.calls.length }); },
    waitApplied: (id, onDone) => { p.applied = (st) => onDone(st || { status: 'done' }); },
    refresh: (flash) => { p.flash = flash || null; p.draw(); },
    poll: (id, onUpdate) => { p.polls.push(onUpdate); },
    stopPoll: () => {},
    onMyMesh: (pk, name, add) => p.mesh.push([pk, name, add]),
    onRowToggle: (pk, on) => p.toggles.push([pk, on]),
    onLinked: () => { p.linked++; },
  });
  p.draw = () => {
    if (p.root) p.root.remove();
    p.root = env.document.createElement('div');
    p.host = env.document.createElement('div');
    p.nHost = env.document.createElement('div');
    p.root.appendChild(p.host);
    p.root.appendChild(p.nHost);
    env.document.body.appendChild(p.root);
    env.L.render(p.host, p.deps());
  };
  p.draw();
  p.card = (pk) => p.host.querySelectorAll('[data-testid="account-owner-card"]').find((c) => c.getAttribute('data-pubkey') === pk);
  return p;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

{
  const env = load();
  const acc = { identityPrefix: 'aaaa1111', myNodes: [{ pubkey: A, role: 'repeater' }], limits: { maxNodesPerCode: 20 }, links: [link(A), link(B)], notices: [], unreadNotices: 0 };
  const p = page(env, acc, { keys: [A] });
  test('the owned heading says "You own n"', () => {
    assert.strictEqual(p.host.querySelector('.acct-section-head h2').textContent, 'You own 2');
    assert.strictEqual(p.host.querySelector('[data-testid="account-own-count"]').textContent, '2');
  });
  test('an owned row says whether the node is in My Mesh and adds or removes it there', () => {
    const ma = p.card(A).querySelector('[data-testid="account-owner-mymesh"]');
    const mb = p.card(B).querySelector('[data-testid="account-owner-mymesh"]');
    assert.strictEqual(ma.textContent, 'Remove from My Mesh');
    assert.strictEqual(ma.getAttribute('data-in-mesh'), 'yes');
    assert.match(ma.getAttribute('aria-label'), /^In My Mesh\. Remove NA from My Mesh$/);
    assert.strictEqual(mb.textContent, 'Add to My Mesh');
    assert.match(mb.getAttribute('aria-label'), /^Not in My Mesh\. Add NB to My Mesh$/);
    assert.strictEqual(ma.tagName, 'BUTTON');
    ma.click(); mb.click();
    assert.deepStrictEqual(p.mesh, [[A, 'NA', false], [B, 'NB', true]]);
  });
  test('the My Mesh control is the row\'s last action before Leave; Leave stays last', () => {
    const items = p.card(A).querySelectorAll('.acct-owner-action-item');
    const ids = items.map((it) => (it.querySelector('[data-testid]') || {}).getAttribute && it.querySelector('[data-testid]').getAttribute('data-testid'));
    assert.deepStrictEqual(ids.slice(-2), ['account-owner-mymesh', 'account-leave']);
  });
  test('opening and closing an owned row is reported, so its address can be shared', () => {
    const t = p.card(B).querySelector('[data-testid="account-owner-toggle"]');
    t.click(); t.click();
    assert.deepStrictEqual(p.toggles, [[B, true], [B, false]]);
  });
}

{
  const env = load('#/account?tab=links&node=' + B);
  const acc = { myNodes: [], limits: {}, links: [link(A), link(B)], notices: [], unreadNotices: 0 };
  const p = page(env, acc);
  test('a link naming an owned node opens its row (the notice\'s "See the owners")', () => {
    assert.strictEqual(p.card(B).getAttribute('data-open'), 'yes');
    assert.strictEqual(p.card(A).getAttribute('data-open'), 'no');
  });
}

{
  const env = load();
  const acc = { myNodes: [], limits: {}, links: [link(A)], unreadNotices: 1,
    notices: [{ id: 'n1', kind: 'co_owner_added', nodeName: 'NA', pubkey: A, tier: 'verified', createdAt: DAY, read: false }] };
  const p = page(env, acc, { fail: false });
  test('the notices sit in their own row: no second heading, the notice, Mark all read, their own status line', () => {
    assert.ok(!p.host.querySelector('[data-testid="account-notices"]'), 'the notices are also in the owned section');
    const sec = p.nHost.querySelector('[data-testid="account-notices"]');
    assert.ok(sec);
    assert.ok(!sec.querySelector('h2'), 'a heading inside the Notices row');
    assert.strictEqual(sec.querySelectorAll('[data-testid="account-notice"]').length, 1);
    assert.ok(sec.querySelector('[data-testid="account-notices-read"]'));
    assert.ok(sec.querySelector('[data-testid="account-notices-status"]'));
  });
  test('Mark all read: waiting and a refusal are said in the Notices row', async () => {
    p.nHost.querySelector('[data-testid="account-notices-read"]').click();
    assert.strictEqual(p.nHost.querySelector('[data-testid="account-notices-status"]').textContent, 'Marking the notices read…');
    await flush();
    p.applied({ status: 'error', error: 'not now' });
    assert.match(p.nHost.querySelector('[data-testid="account-notices-status"]').textContent, /The notices were not marked read: not now\./);
    assert.strictEqual(p.host.querySelector('[data-testid="account-links-status"]').textContent, '', 'the refusal went to the owned section');
  });
}

{
  const env = load();
  const pending = { requestId: 'q1', code: 'ABC123', expiresAt: Date.now() + 3600e3, nodes: [{ pubkey: C, name: 'NC', suggestedName: 'NC ABC123' }, { pubkey: D, name: 'ND', suggestedName: 'ND ABC123' }] };
  env.store['meshcore-account-link'] = JSON.stringify(pending);
  const acc = { myNodes: [{ pubkey: C, role: 'repeater' }, { pubkey: D, role: 'repeater' }], limits: {}, links: [link(A)], notices: [], unreadNotices: 0 };
  const p = page(env, acc, { keys: [C, D] });
  test('a code proven while the page is open: onLinked once per newly linked node', () => {
    assert.ok(p.host.querySelector('[data-testid="account-link-code"]'));
    const upd = p.polls[0];
    upd({ status: 'pending', nodes: [{ pubkey: C, status: 'pending' }, { pubkey: D, status: 'pending' }] });
    assert.strictEqual(p.linked, 0);
    upd({ status: 'pending', nodes: [{ pubkey: C, status: 'linked' }, { pubkey: D, status: 'pending' }] });
    assert.strictEqual(p.linked, 1);
    upd({ status: 'pending', nodes: [{ pubkey: C, status: 'linked' }, { pubkey: D, status: 'pending' }] });
    assert.strictEqual(p.linked, 1, 'the same node again');
    upd({ status: 'pending', nodes: [{ pubkey: C, status: 'linked' }, { pubkey: D, status: 'linked' }] });
    assert.strictEqual(p.linked, 2);
  });
  test('redrawRows: the node moves into "You own", open rows stay open, the link code stays', () => {
    p.card(A).querySelector('[data-testid="account-owner-toggle"]').click();
    const code = p.host.querySelector('[data-testid="account-link-code"]');
    acc.links = [link(A), link(C)];
    const ok = env.L.redrawRows(p.root, Object.assign(p.deps(), { account: acc }));
    assert.strictEqual(ok, true);
    assert.strictEqual(p.host.querySelectorAll('[data-testid="account-owner-card"]').length, 2);
    assert.ok(p.card(C), 'the linked node is not in You own');
    assert.strictEqual(p.card(A).getAttribute('data-open'), 'yes', 'the open row closed');
    assert.strictEqual(p.host.querySelector('[data-testid="account-own-count"]').textContent, '2');
    assert.strictEqual(p.host.querySelector('[data-testid="account-link-code"]'), code, 'the link code was drawn again');
  });
  test('redrawRows: focus in an owned row goes back to the same control of the same row (review)', () => {
    const box = p.card(A).querySelector('[data-testid="account-owner-mymesh"]');
    box.focus();
    assert.strictEqual(env.document.activeElement, box);
    acc.links = [link(A), link(C), link(D)];
    env.L.redrawRows(p.root, Object.assign(p.deps(), { account: acc }));
    const now = env.document.activeElement;
    assert.notStrictEqual(now, box, 'the old control is still focused');
    assert.strictEqual(now.getAttribute('data-testid'), 'account-owner-mymesh');
    assert.strictEqual(now.closest('[data-testid="account-owner-card"]').getAttribute('data-pubkey'), A);
  });
  test('account.js: one confirm box on the whole page (review)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
    assert.match(src, /openConfirm\(page\(\) \|\| el, box,/);
  });
  test('landFocus: a status line in a closed row never takes focus; the first one that says something in an open row does (review F3b)', () => {
    const d = env.document;
    const mk = (tag, cls, text) => { const e = d.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
    const scope = mk('div');
    const closed = mk('details'); const shut = mk('p', 'acct-status', 'Saved.'); closed.appendChild(shut);
    const opened = mk('details'); opened.setAttribute('open', ''); const empty = mk('p', 'acct-status'); const said = mk('p', 'acct-status', 'Marked read.');
    opened.appendChild(empty); opened.appendChild(said);
    scope.appendChild(mk('h1', null, 'Your account')); scope.appendChild(closed); scope.appendChild(opened);
    d.body.appendChild(scope);
    try {
      d.activeElement = d.body;
      assert.strictEqual(env.ctx.Account.landFocus(scope), said, 'focus went to ' + (d.activeElement && d.activeElement.textContent));
      assert.strictEqual(d.activeElement, said);
      // With nothing said in an open row, the heading takes it, not the closed row's line.
      said.textContent = '';
      d.activeElement = d.body;
      assert.strictEqual(env.ctx.Account.landFocus(scope).tagName, 'H1');
    } finally { scope.remove(); d.activeElement = d.body; }
  });
  test('redrawRows reads My Mesh\'s keys once per draw, not once per owned row (review N3)', () => {
    const many = []; const keys = [];
    for (let i = 0; i < 200; i++) { const pk = (i + 1).toString(16).padStart(64, '0'); many.push(link(pk, { linkId: 'x' + i })); keys.push(pk); }
    let reads = 0;
    const spy = new Proxy(keys, { get(t, k) { if (typeof k === 'string' && /^\d+$/.test(k)) reads++; return t[k]; } });
    const env3 = load();
    const q = page(env3, { myNodes: [], limits: {}, links: many, notices: [], unreadNotices: 0 }, { keys: spy });
    reads = 0;
    assert.strictEqual(env3.L.redrawRows(q.root, q.deps()), true);
    const inMesh = q.host.querySelectorAll('[data-testid="account-owner-mymesh"]').filter((b) => b.getAttribute('data-in-mesh') === 'yes').length;
    assert.strictEqual(inMesh, 200, 'every owned node is in My Mesh');
    assert.ok(reads <= 2 * keys.length, reads + ' key reads for 200 owned rows and 200 keys (a scan per row reads up to 40000)');
  });
  test('account.js: a kept row body belongs to this account page only, and a redraw its own modules ask for rebuilds it', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
    assert.match(src, /b\.el\.isConnected && b\.sig && b\.sig === bodySig\(r\.key, acc, v\)/);
    assert.strictEqual((src.match(/v\.signinStale = true;/g) || []).length, 2, 'companions and passkeys both force a rebuild');
    assert.match(src, /if \(v\.idFlash \|\| v\.pkFlash \|\| v\.signinStale\) return '';/);
  });
  test('a node already linked when the page draws is not reported again', () => {
    const env2 = load();
    env2.store['meshcore-account-link'] = JSON.stringify(pending);
    const q = page(env2, { myNodes: [], limits: {}, links: [link(A), link(C)], notices: [], unreadNotices: 0 }, { keys: [] });
    q.polls[0]({ status: 'pending', nodes: [{ pubkey: C, status: 'linked' }, { pubkey: D, status: 'pending' }] });
    assert.strictEqual(q.linked, 0);
  });
}

(async () => {
  console.log('\n=== #1762 account page: each node once, settings rows, addresses ===\n');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
