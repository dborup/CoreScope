/**
 * #1340 owner M1 — unit tests for "my new node replaces my old one" on the
 * account page (public/account-successions.js), loaded with account.js and
 * account-links.js into a vm context with the small fake DOM of
 * tests/account-rows-fake-dom.js.
 *
 *   1. the rules: which record a row shows, the candidates (not the node
 *      itself, not a node with a replacement already, not one that would
 *      make a loop), and the records listed under the rows;
 *   2. the words: saved, replaced by, confirm, a side the server may not
 *      name ("an earlier node"), a hidden node ("only you see it"), a node
 *      no longer stored, the one refusal text;
 *   3. the row: "Replaces an earlier key…" opens the picker (a fieldset of
 *      radios, Next only once one is chosen), Next shows the confirmation
 *      naming both, Confirm posts {oldPubkey, newPubkey} and says it worked
 *      only once the write is applied; a 404 says the one refusal text;
 *      Cancel closes it and gives focus back;
 *   4. a saved record: the closed row says "Replaces …", the open row the
 *      line and Remove, which sends DELETE by the record's id; the old
 *      node's row says "Replaced by …"; a record without a row is listed
 *      under the rows;
 *   5. every server string reaches the page as text: no innerHTML in the
 *      module, and a name with markup stays text;
 *   6. the module is loaded by index.html after account-links.js, and the
 *      CSS uses theme variables only.
 *
 * Usage: node test-1340-account-successions.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { fakeDom, visible } = require('./tests/account-rows-fake-dom');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✓ ' + name); },
        (e) => { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }));
      return;
    }
    passed++; console.log('  ✓ ' + name);
  } catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const K = (c) => c.repeat(64);
const OLD = K('1'), NEW = K('2'), HID = K('3'), OTHER = K('4'), LATER = K('5');
const DAY = Date.UTC(2026, 11, 1);

function load() {
  const document = fakeDom();
  const store = {};
  const ctx = {
    console, Date, JSON, Math, Number, String, Array, Object, RegExp, Promise, encodeURIComponent, decodeURIComponent, isFinite, setTimeout,
    document,
    location: { hash: '#/account?tab=links' },
    navigator: {},
    sessionStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['account.js', 'account-links.js', 'account-successions.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, document, L: ctx.AccountLinks, S: ctx.AccountSuccessions };
}

const node = (pk, name, over) => Object.assign({ pubkey: pk, name, role: 'repeater', lastSeen: '2026-12-30T14:12:00Z' }, over || {});
const link = (pk, name) => ({ pubkey: pk, name, role: 'repeater', linkId: pk.slice(0, 32), tier: 'verified', method: 'manual', linkedAt: DAY, showPublic: false, coOwners: [] });

function account(over) {
  return Object.assign({
    identityPrefix: 'a1b2c3d4',
    myNodes: [],
    limits: { maxNodesPerCode: 20, objectionDays: 30, maxSuccessions: 50 },
    links: [link(OLD, 'Mast-Old'), link(NEW, 'Mast-New'), link(OTHER, 'Hill-Room')],
    successions: [],
    successionCandidates: [node(OLD, 'Mast-Old'), node(NEW, 'Mast-New'), node(OTHER, 'Hill-Room', { role: 'room' }),
      node(HID, '🚫 Mast-Older', { hidden: true })],
    notices: [], unreadNotices: 0,
  }, over || {});
}

// page draws the links section as account.js does, with recorded calls; a
// write waits until applied() (or refused()), then refresh draws again.
function page(env, acc, opts) {
  opts = opts || {};
  const calls = [];
  const p = { calls, host: null, view: {} };
  const deps = () => ({
    view: p.view,
    account: p.acc,
    myNodeKeys: [],
    flash: p.flash || null,
    call: (method, url, body) => { calls.push([method, url, body]); return opts.callResult ? opts.callResult(method, url) : Promise.resolve({ requestId: 'r' + calls.length }); },
    waitApplied: (id, onDone) => { p.applied = () => onDone({ status: 'done' }); p.refused = (e) => onDone({ status: 'error', error: e }); },
    refresh: (flash) => { p.flash = flash || null; p.draw(); },
    poll: () => {},
    stopPoll: () => {},
  });
  p.acc = acc;
  p.draw = () => {
    if (p.host) p.host.remove();
    p.host = env.document.createElement('div');
    env.document.body.appendChild(p.host);
    env.L.render(p.host, deps());
  };
  p.draw();
  p.card = (pk) => p.host.querySelectorAll('[data-testid="account-owner-card"]').find((c) => c.getAttribute('data-pubkey') === pk);
  p.in = (pk, id) => p.card(pk) && p.card(pk).querySelector('[data-testid="' + id + '"]');
  p.open = (pk) => { const t = p.in(pk, 'account-owner-toggle'); if (t.getAttribute('aria-expanded') !== 'true') t.click(); };
  p.status = () => p.host.querySelector('[data-testid="account-links-status"]').textContent;
  return p;
}
const flush = () => new Promise((r) => setImmediate(r));
const tick = () => new Promise((r) => setTimeout(r, 5));
function choose(radio) { radio.checked = true; radio.dispatch('change'); }

console.log('\n=== #1340 my new node replaces my old one (account-successions.js) ===\n');

// ── 1. The rules ───────────────────────────────────────────────────────
{
  const { S } = load();
  const rec = (id, o, n) => ({ id, old: o, new: n, createdAt: DAY });
  test('a row shows the record where it is the new node, and the one where it is the old', () => {
    const acc = account({ successions: [rec('a', node(OLD, 'Mast-Old'), node(NEW, 'Mast-New'))] });
    assert.strictEqual(S.forNew(acc, NEW.toUpperCase()).id, 'a');
    assert.strictEqual(S.forNew(acc, OLD), null);
    assert.strictEqual(S.forOld(acc, OLD).id, 'a');
    assert.strictEqual(S.forOld(acc, NEW), null);
    // A side the server may not name has no key: it matches no row.
    const blind = account({ successions: [rec('b', {}, node(NEW, 'Mast-New'))] });
    assert.strictEqual(S.forOld(blind, ''), null);
    assert.strictEqual(S.forNew(blind, NEW).id, 'b');
  });
  test('candidates: the account\'s verified nodes, not the node itself, hidden ones included', () => {
    const keys = S.candidates(account(), NEW).map((n) => n.pubkey);
    assert.deepStrictEqual(keys, [OLD, OTHER, HID]);
  });
  test('candidates leave out a node with a replacement recorded and one that would make a loop', () => {
    // OLD→NEW and NEW→LATER: for LATER, OLD and NEW already lead to it;
    // for OTHER, OLD and NEW have a replacement already.
    const acc = account({ successions: [rec('a', node(OLD, 'Mast-Old'), node(NEW, 'Mast-New')), rec('b', node(NEW, 'Mast-New'), node(LATER, 'Mast-Later'))] });
    acc.successionCandidates.push(node(LATER, 'Mast-Later'));
    assert.deepStrictEqual(S.candidates(acc, OTHER).map((n) => n.pubkey), [HID, LATER]);
    // For OLD (the head of the chain), NEW and LATER come after it: a loop.
    assert.deepStrictEqual(S.candidates(acc, OLD).map((n) => n.pubkey), [OTHER, HID]);
  });
  test('records listed under the rows: those whose new node has no row', () => {
    const acc = account({ successions: [rec('a', node(OLD, 'Mast-Old'), node(NEW, 'Mast-New')), rec('b', node(OTHER, 'Hill-Room'), {})] });
    const ids = S.others(acc, { [NEW]: true, [OLD]: true, [OTHER]: true }).map((r) => r.id);
    assert.deepStrictEqual(ids, ['b']);
  });
}

// ── 2. The words ───────────────────────────────────────────────────────
{
  const { S, ctx } = load();
  const D = ctx.Account.dateText(Date.parse('2026-12-30T14:12:00Z'));
  test('saved: "Replaces <old> (until <date>). Only you see this."', () => {
    assert.strictEqual(S.savedText({ old: node(OLD, 'Mast-Old') }), 'Replaces Mast-Old (until ' + D + '). Only you see this.');
  });
  test('a side the server may not name is "an earlier node", with no date', () => {
    assert.strictEqual(S.savedText({ old: {} }), 'Replaces an earlier node. Only you see this.');
    assert.strictEqual(S.replacedByText({ new: {} }), 'Replaced by a later node. Only you see this.');
  });
  test('a node no longer stored says so; a nameless one shows the start of its key', () => {
    assert.strictEqual(S.savedText({ old: { pubkey: OLD, gone: true } }), 'Replaces ' + OLD.slice(0, 12) + '… (no longer stored). Only you see this.');
  });
  // Review F5 (PR#2008): one full stop, and "(no longer stored)" everywhere.
  test('no double full stop after the start of a key; "(no longer stored)" in every line', () => {
    const K6 = K('6');
    assert.strictEqual(S.otherText({ old: { pubkey: K6, gone: true }, new: {} }), 'A later node replaces ' + K6.slice(0, 12) + '… (no longer stored). Only you see this.');
    assert.strictEqual(S.otherText({ old: { pubkey: K6 }, new: {} }), 'A later node replaces ' + K6.slice(0, 12) + '… Only you see this.');
    assert.strictEqual(S.otherText({ old: node(OLD, 'Mast-Old'), new: { pubkey: K6, gone: true } }), K6.slice(0, 12) + '… (no longer stored) replaces Mast-Old. Only you see this.');
    assert.strictEqual(S.replacedByText({ new: { pubkey: K6 } }), 'Replaced by ' + K6.slice(0, 12) + '… Only you see this.');
    assert.strictEqual(S.replacedByText({ new: { pubkey: K6, gone: true } }), 'Replaced by ' + K6.slice(0, 12) + '… (no longer stored). Only you see this.');
    assert.strictEqual(S.savedText({ old: { pubkey: K6 } }), 'Replaces ' + K6.slice(0, 12) + '… Only you see this.');
    assert.strictEqual(S.confirmText({ name: 'Mast-New' }, { pubkey: K6 }), 'Mast-New replaces ' + K6.slice(0, 12) + '… Only you see this.');
    for (const t of [S.otherText({ old: { pubkey: K6 }, new: {} }), S.replacedByText({ new: { pubkey: K6 } })]) assert.ok(!/…\./.test(t), t);
  });
  test('the picker line: role, last heard, and "hidden, only you see it"', () => {
    assert.strictEqual(S.nodeDetail(node(HID, 'x', { hidden: true })), 'repeater · last heard ' + D + ' · hidden, only you see it');
    assert.strictEqual(S.nodeDetail({ role: 'room' }), 'room · never heard');
  });
  test('confirm names both; the one refusal text covers every 404', () => {
    assert.strictEqual(S.confirmText({ name: 'Mast-New' }, { name: '🚫 Mast-Old' }), 'Mast-New replaces 🚫 Mast-Old. Only you see this.');
    assert.strictEqual(S.REFUSED, 'This could not be saved. Both nodes must be linked to your account as verified.');
  });
}

// ── 3. The picker in the row ───────────────────────────────────────────
{
  const env = load();
  const p = page(env, account());
  test('"Replaces an earlier key…" sits in the open row and opens a fieldset of radios', () => {
    p.open(NEW);
    const start = p.in(NEW, 'account-succession-start');
    assert.ok(start && visible(start), 'the button is shown in the open row');
    assert.strictEqual(start.tagName, 'BUTTON');
    assert.strictEqual(start.getAttribute('aria-expanded'), 'false');
    const sheet = p.in(NEW, 'account-succession-sheet');
    assert.ok(sheet.hidden);
    assert.strictEqual(start.getAttribute('aria-controls'), sheet.id);
    start.click();
    assert.ok(!sheet.hidden);
    assert.strictEqual(start.getAttribute('aria-expanded'), 'true');
    assert.match(sheet.querySelector('legend').textContent, /^Which key did Mast-New replace\?$/);
    const opts = sheet.querySelectorAll('[data-testid="account-succession-option"]');
    assert.deepStrictEqual(opts.map((o) => o.getAttribute('data-pubkey')), [OLD, OTHER, HID]);
    assert.match(opts[2].textContent, /🚫 Mast-Older/);
    assert.match(opts[2].textContent, /hidden, only you see it/);
    assert.ok(opts.every((o) => o.querySelector('input').type === 'radio'));
    assert.match(sheet.textContent, /Only verified nodes of yours can be chosen\./);
    assert.ok(p.in(NEW, 'account-succession-next').disabled, 'Next waits for a choice');
    assert.strictEqual(env.document.activeElement, opts[0].querySelector('input'), 'focus on the first choice');
  });
  test('Next shows the confirmation naming both; Back returns with the choice kept', () => {
    const sheet = p.in(NEW, 'account-succession-sheet');
    choose(sheet.querySelectorAll('input')[2]);
    const next = p.in(NEW, 'account-succession-next');
    assert.ok(!next.disabled);
    next.click();
    assert.strictEqual(p.in(NEW, 'account-succession-confirm-text').textContent, 'Mast-New replaces 🚫 Mast-Older. Only you see this.');
    p.in(NEW, 'account-succession-back').click();
    assert.ok(sheet.querySelectorAll('input')[2].checked, 'the choice is kept');
    p.in(NEW, 'account-succession-next').click();
  });
  test('Confirm posts {oldPubkey, newPubkey} and says it worked only once applied', async () => {
    p.in(NEW, 'account-succession-confirm').click();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(p.calls[p.calls.length - 1])), ['POST', '/account/successions', { oldPubkey: HID, newPubkey: NEW }]);
    // Review F1 (PR#2008): "Saving…" is in the sheet, under Confirm, and
    // only there.
    assert.strictEqual(p.in(NEW, 'account-succession-outcome').textContent, 'Saving…');
    assert.strictEqual(p.status(), '');
    await flush();
    assert.strictEqual(p.in(NEW, 'account-succession-outcome').textContent, 'Saving…', 'not done before the ingestor applied it');
    p.acc = account({ successions: [{ id: 'r1', old: node(HID, '🚫 Mast-Older', { hidden: true }), new: node(NEW, 'Mast-New'), createdAt: DAY }] });
    p.applied();
    assert.match(p.status(), /^Saved\. Replaces 🚫 Mast-Older \(until .+\)\. Only you see this\.$/);
    assert.strictEqual(p.in(NEW, 'account-succession-saved').textContent.indexOf('Replaces 🚫 Mast-Older'), 0);
  });
  test('Cancel closes the picker and gives focus back to its button', () => {
    const q = page(env, account());
    q.open(OLD);
    const start = q.in(OLD, 'account-succession-start');
    start.click();
    q.in(OLD, 'account-succession-cancel').click();
    assert.ok(q.in(OLD, 'account-succession-sheet').hidden);
    assert.strictEqual(start.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(env.document.activeElement, start);
  });
  // Review F1 and F2 (PR#2008): every refusal and failure is said once, in
  // the sheet under Confirm, never in the section's line; the sheet stays
  // open on the confirmation with the choice, also across the redraw.
  const outcomeOf = (q) => q.in(NEW, 'account-succession-outcome');
  const sayings = (q, re) => (q.host.textContent.match(new RegExp(re.source, 'gi')) || []).length;
  test('a 404 says the one refusal text in the sheet, once, and keeps the confirmation', async () => {
    const env = load();
    const q = page(env, account(), {
      callResult: (m) => m === 'POST' ? Promise.reject(Object.assign(new Error('Not found'), { status: 404 })) : Promise.resolve({ requestId: 'x' }),
    });
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    choose(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[0]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    await flush(); await flush();
    const out = outcomeOf(q);
    assert.strictEqual(out.textContent, 'This could not be saved. Both nodes must be linked to your account as verified.');
    assert.strictEqual(out.getAttribute('aria-live'), 'polite');
    assert.strictEqual(out.getAttribute('data-kind'), 'error');
    assert.strictEqual(q.status(), '', 'not in the section\'s line too');
    assert.strictEqual(sayings(q, /could not be saved/), 1);
    const ok = q.in(NEW, 'account-succession-confirm');
    assert.ok(!ok.disabled, 'Confirm can be tapped again');
    assert.ok(!q.in(NEW, 'account-succession-back').disabled);
    assert.ok(env.document.activeElement === ok, 'focus');
    const row = q.in(NEW, 'account-succession-sheet').querySelector('.acct-succession-actions');
    assert.ok(row.parentNode.children[row.parentNode.children.indexOf(row) + 1] === out, 'the line sits right under Confirm');
    assert.strictEqual(q.in(NEW, 'account-succession-confirm-text').textContent, 'Mast-New replaces Mast-Old. Only you see this.');
  });
  test('any other failure says "Try again" in the sheet', async () => {
    const env = load();
    const q = page(env, account(), {
      callResult: (m) => m === 'POST' ? Promise.reject(Object.assign(new Error('boom'), { status: 500 })) : Promise.resolve({ requestId: 'x' }),
    });
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    choose(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[0]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    await flush(); await flush();
    assert.strictEqual(outcomeOf(q).textContent, 'This could not be saved. Try again.');
    assert.strictEqual(q.status(), '');
  });
  test('an ingestor refusal says its reason once, and the sheet stays open with the choice after the redraw', async () => {
    const env = load();
    const q = page(env, account());
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    choose(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[2]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    await flush();
    const before = q.host;
    q.refused('both nodes must be linked to your account as verified');
    assert.ok(q.host !== before, 'the page was drawn again');
    const sheet = q.in(NEW, 'account-succession-sheet');
    assert.ok(sheet && !sheet.hidden, 'the sheet is open after the redraw');
    assert.strictEqual(q.in(NEW, 'account-succession-start').getAttribute('aria-expanded'), 'true');
    assert.strictEqual(q.in(NEW, 'account-succession-confirm-text').textContent, 'Mast-New replaces 🚫 Mast-Older. Only you see this.');
    assert.ok(env.document.activeElement === q.in(NEW, 'account-succession-confirm'), 'focus on Confirm', 'focus');
    assert.strictEqual(outcomeOf(q).textContent, '', 'the live line gets its text after the redraw, so it is heard once');
    await tick();
    assert.strictEqual(outcomeOf(q).textContent, 'This could not be saved: both nodes must be linked to your account as verified.');
    assert.strictEqual(q.status(), '');
    assert.strictEqual(sayings(q, /could not be saved/i), 1, 'said once');
    // Another redraw (any other write) keeps it, without a second announcement.
    q.draw();
    assert.strictEqual(outcomeOf(q).textContent, 'This could not be saved: both nodes must be linked to your account as verified.');
    // Back shows the picker with the choice kept; a second refusal of another kind.
    q.in(NEW, 'account-succession-back').click();
    assert.ok(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[2].checked, 'the choice is kept');
    assert.ok(env.document.activeElement === q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[2], 'focus');
    q.in(NEW, 'account-succession-next').click();
    assert.strictEqual(outcomeOf(q).textContent, '', 'Back and Next start afresh');
    q.in(NEW, 'account-succession-confirm').click();
    await flush();
    q.refused('you have reached the limit of 50 replacements');
    await tick();
    assert.strictEqual(outcomeOf(q).textContent, 'This could not be saved: you have reached the limit of 50 replacements.');
    // Cancel forgets it: the next draw shows the row closed.
    q.in(NEW, 'account-succession-back').click();
    q.in(NEW, 'account-succession-cancel').click();
    q.draw();
    assert.ok(q.in(NEW, 'account-succession-sheet').hidden);
  });
  test('a refusal is kept for this visit of the page only', async () => {
    const env = load();
    const q = page(env, account());
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    choose(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[0]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    await flush();
    q.refused('both nodes must be linked to your account as verified');
    assert.ok(!q.in(NEW, 'account-succession-sheet').hidden);
    q.view = {}; // a new visit
    q.draw();
    q.open(NEW);
    assert.ok(q.in(NEW, 'account-succession-sheet').hidden);
  });
  test('saved after a refusal: the saved line, and the refusal is gone', async () => {
    const env = load();
    const q = page(env, account());
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    choose(q.in(NEW, 'account-succession-sheet').querySelectorAll('input')[0]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    await flush();
    q.refused('both nodes must be linked to your account as verified');
    await tick();
    q.in(NEW, 'account-succession-confirm').click();
    await flush();
    q.acc = account({ successions: [{ id: 'r1', old: node(OLD, 'Mast-Old'), new: node(NEW, 'Mast-New'), createdAt: DAY }] });
    q.applied();
    assert.match(q.status(), /^Saved\. Replaces Mast-Old/);
    assert.ok(!q.in(NEW, 'account-succession-outcome'));
    assert.strictEqual(sayings(q, /could not be saved/i), 0);
  });
  // Review F6 (PR#2008): Escape goes one step back and gives focus back.
  test('Escape: from the confirmation to the choice, from the choice to closed; not while saving', async () => {
    const env = load();
    const q = page(env, account(), { callResult: (m) => m === 'POST' ? new Promise(() => {}) : Promise.resolve({ requestId: 'x' }) });
    q.open(NEW);
    const start = q.in(NEW, 'account-succession-start');
    start.click();
    const sheet = q.in(NEW, 'account-succession-sheet');
    choose(sheet.querySelectorAll('input')[1]);
    q.in(NEW, 'account-succession-next').click();
    let e = env.document.activeElement.dispatch('keydown', { key: 'Escape' });
    assert.ok(e.defaultPrevented);
    const radios = sheet.querySelectorAll('input');
    assert.ok(radios[1].checked, 'the choice is kept');
    assert.ok(env.document.activeElement === radios[1], 'focus on the choice');
    env.document.activeElement.dispatch('keydown', { key: 'Escape' });
    assert.ok(sheet.hidden);
    assert.strictEqual(start.getAttribute('aria-expanded'), 'false');
    assert.ok(env.document.activeElement === start, 'focus back on the button');
    // While Confirm saves, Escape does nothing.
    start.click();
    choose(sheet.querySelectorAll('input')[1]);
    q.in(NEW, 'account-succession-next').click();
    q.in(NEW, 'account-succession-confirm').click();
    e = q.in(NEW, 'account-succession-confirm').dispatch('keydown', { key: 'Escape' });
    assert.ok(!e.defaultPrevented);
    assert.ok(q.in(NEW, 'account-succession-confirm-text'), 'still on the confirmation');
    assert.strictEqual(q.in(NEW, 'account-succession-outcome').textContent, 'Saving…');
    // Other keys are left alone.
    assert.ok(!sheet.dispatch('keydown', { key: 'Enter' }).defaultPrevented);
  });
  test('with no other verified node the picker says how to get one', () => {
    const q = page(env, account({ successionCandidates: [node(NEW, 'Mast-New')] }));
    q.open(NEW);
    q.in(NEW, 'account-succession-start').click();
    assert.ok(q.in(NEW, 'account-succession-none'));
    assert.ok(!q.in(NEW, 'account-succession-next'), 'no Next without a choice to make');
  });
}

// ── 4. A saved record ──────────────────────────────────────────────────
{
  const env = load();
  const acc = account({
    successions: [
      { id: 'a1', old: node(OLD, 'Mast-Old'), new: node(NEW, 'Mast-New'), createdAt: DAY },
      { id: 'b2', old: {}, new: node(LATER, 'Mast-Later'), createdAt: DAY },
    ],
  });
  const p = page(env, acc);
  test('the closed row of the new node says "Replaces …"', () => {
    const c = p.in(NEW, 'account-succession-closed');
    assert.ok(c && visible(c));
    assert.strictEqual(c.textContent, 'Replaces Mast-Old');
    assert.ok(!p.in(OLD, 'account-succession-closed'));
  });
  test('the open row has the line and Remove, no picker; the old node\'s row says "Replaced by …"', () => {
    p.open(NEW);
    assert.match(p.in(NEW, 'account-succession-saved').textContent, /^Replaces Mast-Old \(until .+\)\. Only you see this\.$/);
    assert.ok(!p.in(NEW, 'account-succession-start'));
    p.open(OLD);
    assert.strictEqual(p.in(OLD, 'account-succession-replaced-by').textContent, 'Replaced by Mast-New. Only you see this.');
  });
  test('a record without a row is listed under the rows, its hidden side as "an earlier node"', () => {
    const others = p.host.querySelectorAll('[data-testid="account-succession-other"]');
    assert.strictEqual(others.length, 1);
    assert.match(others[0].textContent, /^Mast-Later replaces an earlier node\. Only you see this\./);
  });
  test('Remove sends DELETE by the record\'s id and says "Removed." once applied', async () => {
    p.in(NEW, 'account-succession-remove').click();
    assert.deepStrictEqual(p.calls[p.calls.length - 1].slice(0, 2), ['DELETE', '/account/successions/a1']);
    assert.strictEqual(p.status(), 'Removing…');
    await flush();
    p.acc = account();
    p.applied();
    assert.strictEqual(p.status(), 'Removed.');
    assert.ok(p.in(NEW, 'account-succession-start'), 'the picker is offered again');
  });
}

// ── 5. Text only ───────────────────────────────────────────────────────
{
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-successions.js'), 'utf8');
  test('the module never writes HTML', () => {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));
  });
  test('a name with markup stays text', () => {
    const env = load();
    const evil = '<img src=x onerror=alert(1)>';
    const p = page(env, account({ successions: [{ id: 'a1', old: node(OLD, evil), new: node(NEW, 'Mast-New'), createdAt: DAY }] }));
    p.open(NEW);
    assert.ok(p.in(NEW, 'account-succession-saved').textContent.includes(evil));
    assert.strictEqual(p.host.querySelectorAll('img').length, 0);
  });
}

// ── 6. Loaded and themed ───────────────────────────────────────────────
{
  test('index.html loads the module after account-links.js', () => {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const links = html.indexOf('src="account-links.js?v=__BUST__"');
    const mine = html.indexOf('src="account-successions.js?v=__BUST__"');
    assert.ok(links > 0 && mine > links);
  });
  test('the CSS for it uses theme variables only', () => {
    const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
    const rules = css.split('\n').filter((l) => /\.acct-succession/.test(l));
    assert.ok(rules.length > 5);
    rules.forEach((l) => assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgb\(/.test(l), l));
  });
}

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
