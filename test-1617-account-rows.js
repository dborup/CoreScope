/**
 * #1617 — unit tests for the compact rows of "Nodes you own" on the account
 * page (public/account-links.js), loaded with account.js and
 * account-adminkeys.js into a vm context with a small fake DOM
 * (tests/account-rows-fake-dom.js).
 *
 *   1. the words: the short badge, the summary line, what needs attention,
 *      when and how the node was linked (an admin login is reported by the
 *      companion itself), the short opt-in label whose help text keeps the
 *      owner list and the node page count;
 *   2. one row per node: a real disclosure (a button with aria-expanded and
 *      aria-controls) holding the name, the summary and the badge, never a
 *      link; closed by default; an objection and an old-label opt-in show
 *      on the closed row; the actions (node page, Edit station data, the
 *      opt-in, Leave), how it was linked, the co-owners and the admin
 *      console's reports sit in the open row; more than one row can be
 *      open;
 *   3. an open row stays open across a redraw of the same visit, a new
 *      visit starts closed, and a node that is gone is forgotten;
 *   4. Leave asks once; closing the row, moving on (blur, a tap elsewhere)
 *      or Escape cancels the question; the second press sends DELETE;
 *   5. after the opt-in's write is applied and the page is drawn again,
 *      the row is open and focus is on the same checkbox;
 *   6. "Link a node" in the section's heading is a disclosure; it is open
 *      on arrival with no owned node, with a pending code, during a
 *      one-click run, and for
 *      #/account?tab=links&node=<a node to link>; the picker and its code
 *      still work from inside it;
 *   7. the CSS uses theme variables only, and every icon is in the sprite;
 *   8. the rest of the page (You follow, Notices, Your companions, Login
 *      methods) uses the same section heading row and rows; Display name
 *      is a settings row with the profile form.
 *
 * Usage: node test-1617-account-rows.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { fakeDom, visible } = require('./tests/account-rows-fake-dom');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const K = (c) => c.repeat(64);
const HILL = K('1'), RIDGE = K('2'), CLUB = K('3'), NEWN = K('4');
const DAY = Date.UTC(2026, 10, 1);

function load() {
  const document = fakeDom();
  const store = {};
  const ctx = {
    console, Date, JSON, Math, Number, String, Array, Object, RegExp, Promise, encodeURIComponent, decodeURIComponent, isFinite,
    document,
    location: { hash: '#/account' },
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
  return { ctx, document, store, L: ctx.AccountLinks };
}

function account(over) {
  return Object.assign({
    identityPrefix: 'a1b2c3d4',
    myNodes: [{ pubkey: NEWN, name: 'New hill', role: 'repeater' }],
    limits: { maxNodesPerCode: 20, objectionDays: 30 },
    links: [
      { pubkey: HILL, name: 'Hilltop 🏔️ with a very long name that wraps across the row', role: 'repeater', linkId: '1', tier: 'verified', method: 'manual', linkedAt: DAY, showPublic: true, showPublicConsent: 1, coOwners: [] },
      { pubkey: RIDGE, name: 'Ridge', role: 'repeater', linkId: '2', tier: 'self_reported', method: 'admin_login', linkedAt: DAY, showPublic: true, showPublicConsent: 0, objectionOpen: true,
        coOwners: [{ label: 'Co-owner A', linkId: '9', tier: 'verified', linkedAt: DAY, canObject: true }] },
      { pubkey: CLUB, name: 'Club', role: 'room', linkId: '3', tier: 'verified', method: 'manual', linkedAt: DAY, showPublic: false, showPublicConsent: 0,
        coOwners: [{ label: 'Co-owner A', linkId: '7', tier: 'verified', linkedAt: DAY }, { label: 'Co-owner B', linkId: '8', tier: 'self_reported', linkedAt: DAY }] },
    ],
    notices: [], unreadNotices: 0,
  }, over || {});
}

// page draws the links section as account.js does, with recorded calls; a
// write is applied at once, and refresh draws the page again (a fresh
// host, as account.js's innerHTML does).
function page(env, acc, opts) {
  opts = opts || {};
  const calls = [];
  const p = { calls, host: null, view: opts.view || {} };
  const deps = () => ({
    view: p.view,
    account: acc,
    adminConsole: opts.adminConsole === undefined ? { origin: 'https://console.example' } : opts.adminConsole,
    myNodeKeys: (acc.myNodes || []).map((n) => n.pubkey),
    flash: p.flash || null,
    call: (method, url, body) => { calls.push([method, url, body]); return opts.callResult ? opts.callResult(method, url) : Promise.resolve({ requestId: 'r' + calls.length }); },
    waitApplied: (id, onDone) => { p.applied = () => onDone({ status: 'done' }); },
    refresh: (flash) => { p.flash = flash || null; p.draw(); },
    poll: () => {},
    stopPoll: () => {},
  });
  p.draw = () => {
    if (p.host) p.host.remove();
    p.host = env.document.createElement('div');
    env.document.body.appendChild(p.host);
    env.L.render(p.host, deps());
  };
  p.draw();
  p.card = (pk) => p.host.querySelectorAll('[data-testid="account-owner-card"]').find((c) => c.getAttribute('data-pubkey') === pk);
  p.in = (pk, id) => p.card(pk).querySelector('[data-testid="' + id + '"]');
  return p;
}
const flush = () => new Promise((r) => setImmediate(r));

console.log('\n=== #1617 compact rows for Nodes you own (account-links.js) ===\n');

// ── 1. The words ───────────────────────────────────────────────────────
{
  const { L, ctx } = load();
  const D = ctx.Account.dateText(DAY);
  test('the badge is short; the long tier words stay for co-owners and notices', () => {
    assert.strictEqual(L.badgeLabel('self_reported'), 'Admin login');
    assert.strictEqual(L.badgeLabel('verified'), 'Verified owner');
    assert.strictEqual(L.badgeLabel(undefined), 'Verified owner');
    assert.strictEqual(L.tierLabel('self_reported'), 'Admin login (self-reported)');
  });
  test('the summary line: owners and whether shown publicly', () => {
    const s = (l) => { const r = L.rowSummary(l); return r.owners + ', ' + r.shown; };
    assert.strictEqual(s({ coOwners: [], showPublic: true, showPublicConsent: 1 }), 'Only owner, shown publicly');
    assert.strictEqual(s({ coOwners: [{}, {}], showPublic: false }), '3 owners, not shown publicly');
    assert.strictEqual(s({ showPublic: true, showPublicConsent: 0 }), 'Only owner, only the count shown');
  });
  test('what needs attention: an objection, more than one owner, an old-label opt-in', () => {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(L.rowAttention({ coOwners: [] }))), { objection: false, coOwners: false, legacy: false });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(L.rowAttention({ objectionOpen: true, coOwners: [{}], showPublic: true, showPublicConsent: 0 }))),
      { objection: true, coOwners: true, legacy: true });
  });
  test('how it was linked: the date, and that an admin login is reported by the companion itself', () => {
    const self = L.linkedHow({ tier: 'self_reported', method: 'admin_login', linkedAt: DAY });
    assert.ok(self.startsWith('Linked ' + D + ' by an admin login'), self);
    assert.match(self, /companion reported the login itself/);
    assert.match(self, /self-reported/);
    const ver = L.linkedHow({ tier: 'verified', method: 'manual', linkedAt: DAY });
    assert.ok(ver.startsWith('Linked ' + D + ' with a code in its name and an advert'), ver);
    assert.ok(!/admin login/.test(ver));
  });
  test('the opt-in label is short; its help text keeps the owner list and the node page count', () => {
    assert.strictEqual(L.VISIBILITY_LABEL, 'Show me publicly as owner');
    assert.match(L.VISIBILITY_HELP, /public owner list/);
    assert.match(L.VISIBILITY_HELP, /owner count on the node page/);
  });
}

// ── 2. One row per node ────────────────────────────────────────────────
{
  const env = load();
  const p = page(env, account());
  test('each row is a disclosure button with the name, the summary and the badge, closed by default', () => {
    const cards = p.host.querySelectorAll('[data-testid="account-owner-card"]');
    assert.strictEqual(cards.length, 3);
    cards.forEach((c) => {
      const t = c.querySelector('[data-testid="account-owner-toggle"]');
      const panel = c.querySelector('[data-testid="account-owner-panel"]');
      assert.strictEqual(t.tagName, 'BUTTON');
      assert.strictEqual(t.type, 'button');
      assert.strictEqual(t.getAttribute('aria-expanded'), 'false');
      assert.strictEqual(t.getAttribute('aria-controls'), panel.id);
      assert.ok(panel.id && panel.hidden, 'the panel is closed');
      assert.strictEqual(t.querySelectorAll('a').length, 0, 'a link inside the button');
      assert.ok(!t.contains(panel));
      assert.ok(t.querySelector('svg use').getAttribute('href').endsWith('#ph-caret-down'));
    });
    const hill = p.in(HILL, 'account-owner-toggle').textContent;
    assert.match(hill, /Hilltop 🏔️ with a very long name/);
    assert.match(hill, /Only owner, shown publicly/);
    assert.match(hill, /Verified owner/);
    assert.match(p.in(RIDGE, 'account-owner-toggle').textContent, /Admin login$/);
    assert.ok(!/self-reported/.test(p.in(RIDGE, 'account-owner-toggle').textContent), 'the closed row badge is the short one');
  });
  test('the closed row shows the objection, more than one owner and the old-label opt-in', () => {
    const warn = p.in(RIDGE, 'account-objection-against');
    assert.ok(warn && visible(warn) && !p.in(RIDGE, 'account-owner-panel').contains(warn));
    const flag = p.in(RIDGE, 'account-owner-legacy-flag');
    assert.ok(flag && visible(flag) && /old label/.test(flag.textContent));
    assert.ok(!p.in(HILL, 'account-owner-legacy-flag') && !p.in(CLUB, 'account-owner-legacy-flag'));
    const count = p.in(CLUB, 'account-owner-count');
    assert.strictEqual(count.textContent, '3 owners');
    assert.ok(count.className.includes('acct-owner-attn'));
    assert.ok(!p.in(HILL, 'account-owner-count').className.includes('acct-owner-attn'));
    // The legacy note with its button stays with the checkbox, in the open row.
    assert.ok(p.in(RIDGE, 'account-owner-panel').contains(p.in(RIDGE, 'account-show-public-legacy')));
  });
  test('the open row: one line per action in order, how it was linked, co-owners and the admin reports', () => {
    const panel = p.in(RIDGE, 'account-owner-panel');
    const items = panel.querySelector('.acct-owner-actions').children;
    assert.deepStrictEqual(items.map((li) => li.querySelector('.acct-owner-action').textContent.trim()),
      ['Open node page', 'Edit station data', 'Show me publicly as owner', 'Leave this node']);
    const open = p.in(RIDGE, 'account-open-node');
    assert.strictEqual(open.tagName, 'A');
    assert.strictEqual(open.getAttribute('href'), '#/nodes/' + RIDGE);
    assert.strictEqual(p.in(RIDGE, 'account-edit-station').getAttribute('href'), '#/nodes/' + RIDGE + '?section=node-antenna&edit=1');
    const box = p.in(RIDGE, 'account-show-public');
    const help = env.document.body.querySelector('#' + box.getAttribute('aria-describedby'));
    assert.ok(help && /owner count on the node page/.test(help.textContent), 'the checkbox has its help text');
    assert.ok(/companion reported the login itself/.test(panel.textContent));
    assert.ok(panel.contains(p.in(RIDGE, 'account-coowner')));
    // The admin console's block: a verified repeater only (account-adminkeys.js).
    assert.ok(p.in(HILL, 'account-owner-panel').contains(p.in(HILL, 'account-admin-keys')));
    assert.ok(!p.in(RIDGE, 'account-admin-keys') && !p.in(CLUB, 'account-admin-keys'));
  });
  test('a tap opens a row, more than one can be open, and a second tap closes it', () => {
    p.in(HILL, 'account-owner-toggle').click();
    p.in(CLUB, 'account-owner-toggle').click();
    assert.strictEqual(p.in(HILL, 'account-owner-toggle').getAttribute('aria-expanded'), 'true');
    assert.ok(visible(p.in(HILL, 'account-leave')) && visible(p.in(CLUB, 'account-leave')));
    assert.ok(!visible(p.in(RIDGE, 'account-leave')));
    p.in(CLUB, 'account-owner-toggle').click();
    assert.ok(!visible(p.in(CLUB, 'account-leave')));
    assert.strictEqual(p.in(CLUB, 'account-owner-toggle').getAttribute('aria-expanded'), 'false');
  });

  // ── 3. Across redraws ────────────────────────────────────────────────
  test('an open row stays open when the page is drawn again in the same visit', () => {
    p.draw();
    assert.strictEqual(p.in(HILL, 'account-owner-toggle').getAttribute('aria-expanded'), 'true');
    assert.ok(visible(p.in(HILL, 'account-leave')));
    assert.ok(!visible(p.in(CLUB, 'account-leave')));
  });
  test('a new visit starts closed; a node that is gone is forgotten', () => {
    const again = page(env, account(), { view: {} });
    assert.strictEqual(again.in(HILL, 'account-owner-toggle').getAttribute('aria-expanded'), 'false');
    again.in(HILL, 'account-owner-toggle').click();
    const acc = account();
    const hill = acc.links.shift();
    const without = page(env, acc, { view: again.view });
    assert.ok(!without.card(HILL));
    acc.links.unshift(hill);
    without.draw();
    assert.strictEqual(without.in(HILL, 'account-owner-toggle').getAttribute('aria-expanded'), 'false', 'a node that came back is closed');
  });
}

// ── 4. Leave ───────────────────────────────────────────────────────────
{
  const env = load();
  const p = page(env, account());
  const leave = () => p.in(HILL, 'account-leave');
  p.in(HILL, 'account-owner-toggle').click();
  test('the first press asks, without a request', () => {
    leave().focus();
    leave().click();
    assert.strictEqual(leave().getAttribute('data-confirm'), 'yes');
    assert.strictEqual(leave().textContent, 'Confirm leave');
    assert.match(leave().getAttribute('aria-label'), /Confirm/);
    assert.strictEqual(p.calls.length, 0);
  });
  test('closing the row cancels the question', () => {
    p.in(HILL, 'account-owner-toggle').click();
    p.in(HILL, 'account-owner-toggle').click();
    assert.strictEqual(leave().getAttribute('data-confirm'), null);
    assert.strictEqual(leave().textContent, 'Leave this node');
  });
  test('moving on cancels it: focus elsewhere, a tap elsewhere in the row, Escape', () => {
    leave().focus(); leave().click();
    p.in(HILL, 'account-show-public').focus();
    assert.strictEqual(leave().getAttribute('data-confirm'), null, 'blur');
    leave().focus(); leave().click();
    p.in(HILL, 'account-edit-station').dispatch('pointerdown');
    assert.strictEqual(leave().getAttribute('data-confirm'), null, 'a tap elsewhere');
    leave().click();
    leave().dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(leave().getAttribute('data-confirm'), null, 'Escape');
    assert.strictEqual(p.calls.length, 0);
  });
  // Safari on iPhone: the tapped button has no focus, so no blur and no key
  // event comes to it (review of PR 1619, F1).
  test('without the focus on the button: a tap in another row, on the page, or Escape cancels', () => {
    const doc = env.document;
    [() => p.in(RIDGE, 'account-owner-toggle').dispatch('pointerdown'),
      () => p.host.querySelector('h2').dispatch('pointerdown'),
      () => doc.body.dispatch('keydown', { key: 'Escape' })].forEach((away, i) => {
      doc.body.focus();
      leave().click();
      assert.strictEqual(leave().getAttribute('data-confirm'), 'yes', 'asked, ' + i);
      leave().dispatch('pointerdown');
      assert.strictEqual(leave().getAttribute('data-confirm'), 'yes', 'a press on the button itself keeps it, ' + i);
      away();
      assert.strictEqual(leave().getAttribute('data-confirm'), null, 'still asking, ' + i);
      assert.strictEqual(leave().textContent, 'Leave this node');
    });
    assert.strictEqual(p.calls.length, 0);
  });
  test('the document listens only while the question shows, and a redraw leaves no listener behind', () => {
    const n = () => ['pointerdown', 'keydown'].map((t) => (env.document.listeners[t] || []).length).join();
    const before = n();
    leave().click();
    assert.notStrictEqual(n(), before, 'listening');
    env.document.body.dispatch('pointerdown');
    assert.strictEqual(n(), before, 'after a cancel');
    leave().click();
    p.draw();
    env.document.body.dispatch('pointerdown');
    assert.strictEqual(n(), before, 'after a redraw and one tap');
  });
  test('the second press sends DELETE for that node', () => {
    leave().focus(); leave().click(); leave().click();
    assert.deepStrictEqual(p.calls.map((c) => c.slice(0, 2)), [['DELETE', '/account/links/' + HILL]]);
    assert.ok(leave().disabled);
  });
}

// ── 5. Focus after a write ─────────────────────────────────────────────
(async () => {
  {
    const env = load();
    const co = (c, over) => Object.assign({ label: 'Co-owner ' + c, linkId: 'id-' + c, tier: 'verified', linkedAt: DAY, canObject: true }, over);
    const acc = account({ links: [Object.assign({}, account().links[0], { coOwners: [co('A'), co('B', { myObjection: 'o1' })] })] });
    const p = page(env, acc);
    p.in(HILL, 'account-owner-toggle').click();
    const w = p.in(HILL, 'account-withdraw');
    w.focus();
    w.click();
    await flush();
    delete acc.links[0].coOwners[1].myObjection;
    p.applied();
    test('after Withdraw the focus is on Object of the same co-owner', () => {
      const f = env.document.activeElement;
      assert.strictEqual(f.getAttribute('data-testid'), 'account-object');
      assert.match(f.getAttribute('aria-label'), /Co-owner B/);
    });
  }
  {
    const env = load();
    const acc = account();
    const p = page(env, acc);
    p.in(CLUB, 'account-owner-toggle').click();
    const box = p.in(CLUB, 'account-show-public');
    box.focus();
    box.click();
    await flush();
    test('the opt-in posts {showPublic: true, consent: 1}', () => {
      assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls)), [['POST', '/account/links/' + CLUB + '/visibility', { showPublic: true, consent: 1 }]]);
    });
    acc.links[2].showPublic = true;
    acc.links[2].showPublicConsent = 1;
    p.applied();
    test('once applied and drawn again, the row is open and focus is on the same checkbox', () => {
      const now = p.in(CLUB, 'account-show-public');
      assert.notStrictEqual(now, box, 'the page was drawn again');
      assert.ok(now.checked && !now.disabled);
      assert.strictEqual(env.document.activeElement, now);
      assert.strictEqual(p.in(CLUB, 'account-owner-toggle').getAttribute('aria-expanded'), 'true');
      assert.match(p.host.querySelector('[data-testid="account-links-status"]').textContent, /Saved: you are shown/);
    });
    p.in(RIDGE, 'account-owner-toggle').click();
    p.in(RIDGE, 'account-show-public-stop').click();
    await flush();
    acc.links[1].showPublic = false;
    p.applied();
    test('"Stop showing the count": the note is gone, focus is on the row\'s checkbox', () => {
      assert.ok(!p.in(RIDGE, 'account-show-public-legacy') && !p.in(RIDGE, 'account-owner-legacy-flag'));
      assert.strictEqual(env.document.activeElement, p.in(RIDGE, 'account-show-public'));
    });
    p.in(HILL, 'account-owner-toggle').click();
    p.in(HILL, 'account-leave').click();
    p.in(HILL, 'account-leave').click();
    await flush();
    acc.links.shift();
    env.document.activeElement = env.document.body;
    p.applied();
    test('after Leave the row is gone and focus is left to the page (its outcome line)', () => {
      assert.ok(!p.card(HILL));
      assert.strictEqual(env.document.activeElement, env.document.body);
    });
  }

  // ── 6. "Link a node" ─────────────────────────────────────────────────
  {
    const env = load();
    const acc = account();
    const p = page(env, acc);
    const btn = () => p.host.querySelector('[data-testid="account-link-toggle"]');
    const panel = () => p.host.querySelector('[data-testid="account-link-panel"]');
    test('"Link a node" sits in the heading as a disclosure, closed with owned nodes; the explanation is inside', () => {
      const head = p.host.querySelector('.acct-section-head');
      // #1762: the heading is "You own n".
      assert.ok(head.querySelector('h2').textContent === 'You own 3' && head.contains(btn()));
      assert.strictEqual(btn().tagName, 'BUTTON');
      assert.strictEqual(btn().getAttribute('aria-controls'), panel().id);
      assert.strictEqual(btn().getAttribute('aria-expanded'), 'false');
      assert.ok(panel().hidden);
      assert.match(panel().textContent, /Prove that you control a repeater, room server or Scout/);
      assert.ok(panel().contains(p.host.querySelector('[data-testid="account-link-flow"]')));
      assert.ok(btn().querySelector('svg use').getAttribute('href').endsWith('#ph-link'));
    });
    test('a tap opens it; the picker gets one code from inside it, and it stays open across a redraw', async () => {
      btn().click();
      assert.strictEqual(btn().getAttribute('aria-expanded'), 'true');
      assert.ok(!panel().hidden);
      p.draw();
      assert.ok(!panel().hidden, 'open after a redraw');
    });
    const pick = p.host.querySelector('[data-testid="account-link-pick"]');
    pick.click();
    const opts = { callResult: () => Promise.resolve({ requestId: 'q1', code: '7KX9QM', expiresAt: Date.now() + 3600e3, nodes: [{ pubkey: NEWN, name: 'New hill', suggestedName: 'New hill 7KX9QM' }] }) };
    const q = page(env, acc, Object.assign({ view: p.view }, opts));
    q.host.querySelector('[data-testid="account-link-pick"]').click();
    q.host.querySelector('[data-testid="account-link-get-code"]').click();
    await flush();
    test('the code shows inside the open part', () => {
      assert.deepStrictEqual(q.calls[0].slice(0, 2), ['POST', '/account/links']);
      const code = q.host.querySelector('[data-testid="account-link-code-value"]');
      assert.ok(code && code.textContent === '7KX9QM' && visible(code));
    });
    test('a pending code: the part is open on arrival (a new visit)', () => {
      const r = page(env, acc, { view: {} });
      assert.strictEqual(r.host.querySelector('[data-testid="account-link-toggle"]').getAttribute('aria-expanded'), 'true');
      assert.ok(visible(r.host.querySelector('[data-testid="account-link-code-value"]')));
    });
  }
  {
    const env = load();
    test('no owned node: open on arrival, with a line that says so', () => {
      const p = page(env, account({ links: [] }));
      assert.strictEqual(p.host.querySelector('[data-testid="account-link-toggle"]').getAttribute('aria-expanded'), 'true');
      assert.match(p.host.querySelector('#acct-links').textContent, /No linked nodes yet/);
    });
    test('#/account?tab=links&node=<a node to link>: open on arrival with it ticked', () => {
      env.ctx.location.hash = '#/account?tab=links&node=' + NEWN;
      const p = page(env, account(), { view: {} });
      assert.strictEqual(p.host.querySelector('[data-testid="account-link-toggle"]').getAttribute('aria-expanded'), 'true');
      assert.ok(p.host.querySelector('[data-testid="account-link-pick"]').checked);
    });
    test('a one-click run in progress: open on arrival, with the run inside', () => {
      const run = env.document.createElement('div');
      run.setAttribute('data-testid', 'account-oneclick');
      env.ctx.AccountOneClick = { busy: () => true, render: (h) => h.appendChild(run) };
      const p = page(env, account(), { view: {} });
      assert.strictEqual(p.host.querySelector('[data-testid="account-link-toggle"]').getAttribute('aria-expanded'), 'true');
      assert.ok(p.host.querySelector('[data-testid="account-link-panel"]').contains(run) && visible(run));
      delete env.ctx.AccountOneClick;
    });
    test('#/account?tab=links&node=<an owned node>: that row is open on arrival', () => {
      env.ctx.location.hash = '#/account?tab=links&node=' + RIDGE;
      const p = page(env, account(), { view: {} });
      assert.strictEqual(p.in(RIDGE, 'account-owner-toggle').getAttribute('aria-expanded'), 'true');
      assert.strictEqual(p.in(HILL, 'account-owner-toggle').getAttribute('aria-expanded'), 'false');
      assert.strictEqual(p.host.querySelector('[data-testid="account-link-toggle"]').getAttribute('aria-expanded'), 'false');
      env.ctx.location.hash = '#/account';
    });
  }

  // ── 8. One page: the same heading row and rows in every section ─────
  {
    const env = load();
    for (const f of ['account-identities.js', 'account-passkeys.js']) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), env.ctx, { filename: f });
    }
    const acc = account({
      identities: [{ id: 'i1', prefix: 'a1b2c3d4', name: 'Pocket', current: true }, { id: 'i2', prefix: 'b0b0b0b0', name: 'Home' }],
      passkeys: [{ id: 'p1', name: 'Laptop', createdAt: DAY, lastUsedAt: DAY }],
      notices: [{ id: 'n1', kind: 'co_owner_left', nodeName: 'Ridge', createdAt: DAY, read: true }],
      limits: { maxNodesPerCode: 20, maxIdentities: 5, maxPasskeys: 10 },
    });
    const hosts = {};
    const mk = () => { const h = env.document.createElement('div'); env.document.body.appendChild(h); return h; };
    hosts.links = mk();
    env.L.render(hosts.links, { view: {}, account: acc, myNodeKeys: [], call: () => Promise.resolve({}), waitApplied: () => {}, refresh: () => {}, poll: () => {} });
    hosts.ids = mk();
    env.ctx.AccountIdentities.render(hosts.ids, { account: acc, call: () => Promise.resolve({}), refresh: () => {}, poll: () => {}, waitApplied: () => {}, confirmRemove: () => {} });
    hosts.pk = mk();
    env.ctx.AccountPasskeys.render(hosts.pk, { account: acc, supported: true, defaultName: 'Laptop', call: () => Promise.resolve({}), refresh: () => {}, waitApplied: () => {}, confirmRemove: () => {} });
    const sections = [hosts.links, hosts.ids, hosts.pk].flatMap((h) => h.querySelectorAll('section'));
    test('Nodes you own, Notices, Your companions and Login methods: a section with the shared heading row', () => {
      assert.deepStrictEqual(sections.map((s) => s.querySelector('.acct-section-head h2').textContent.replace(/\s.*$/, '')),
        ['You', 'Notices', 'Your', 'Login']); // #1762: "You own"
      sections.forEach((s) => assert.ok(s.className.split(' ').includes('acct-section'), s.className));
    });
    test('their lists are the shared rows', () => {
      const lists = ['[data-testid="account-notice"]', '[data-testid="account-companion"]', '[data-testid="account-passkey"]', '.acct-method-item', '[data-testid="account-owner-card"]'];
      lists.forEach((sel) => {
        const items = [hosts.links, hosts.ids, hosts.pk].flatMap((h) => h.querySelectorAll(sel));
        assert.ok(items.length, 'none: ' + sel);
        items.forEach((li) => {
          assert.ok(li.className.includes('acct-row-item'), sel + ': ' + li.className);
          assert.ok(li.parentNode.className.includes('acct-rows'), sel + ' list: ' + li.parentNode.className);
        });
      });
    });
    // #1762: My nodes became "You follow" (the same section, heading row
    // and rows); Display name is a settings row, whose summary names it.
    test('You follow uses the section, heading row and rows; Display name is a settings row holding the profile form (account.js)', () => {
      const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
      assert.match(src, /<section class="acct-section acct-section-mynodes" id="acct-follow" data-testid="account-follow">' \+ followHtml\(acc\)/);
      assert.match(src, /'<div class="acct-section-head"><h2 class="acct-h2">You follow /);
      assert.match(src, /<ul class="acct-nodes acct-rows" data-testid="account-nodes">/);
      assert.match(src, /<li class="acct-node acct-row-item">/);
      assert.match(src, /'<section class="acct-section acct-section-profile">' \+\s*'<form class="acct-profile"/);
      assert.match(src, /\{ key: 'name', icon: 'ph-user-check', title: 'Display name' \}/);
    });
  }

  // ── 7. CSS and icons ─────────────────────────────────────────────────
  test('the #1617 CSS uses theme variables only', () => {
    const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
    const at = css.lastIndexOf('/*', css.indexOf('#1617'));
    assert.ok(at > 0, 'no #1617 block');
    const block = css.slice(at, css.indexOf('.acct-tier, .acct-chip', at)) + css.slice(css.lastIndexOf('/*', css.indexOf('#1617 — one page')));
    assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block.replace(/\/\*[\s\S]*?\*\//g, '')), 'a hardcoded colour in the #1617 block');
  });
  test('every icon the rows use is in the sprite', () => {
    const sprite = fs.readFileSync(path.join(__dirname, 'public', 'icons', 'phosphor-sprite.svg'), 'utf8');
    const src = fs.readFileSync(path.join(__dirname, 'public', 'account-links.js'), 'utf8');
    const used = [...src.matchAll(/icon\('(ph-[a-z-]+)'/g)].map((m) => m[1]);
    assert.ok(used.length >= 4, 'icons: ' + used.join(','));
    used.forEach((id) => assert.ok(sprite.includes('<symbol id="' + id + '"'), 'not in the sprite: ' + id));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
