#!/usr/bin/env node
/* #1304 M3 — unit tests for the administrator's photo queue grouped by node
 * in public/station-photos.js: the real production file in a vm context
 * with tests/fake-dom.js. One Map pass groups the list (and does 1,000 rows
 * in under 5 ms), "Approve all for this node" waits for every photo's
 * checklist tick, the photo the next approval replaces at the cap is named
 * (owner Q3), and the rows ask the thumbnail, not the full image. The
 * browser flow is test-issue-1304-photos-e2e.js. */
'use strict';

const assert = require('assert');
const { El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

const PK1 = 'ab'.repeat(32), PK2 = 'cd'.repeat(32);
const doc = makeDoc();
const SP = loadPublic('station-photos.js', { document: doc, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} } }).MCStationPhotos;

let seq = 0;
function row(pk, status, extra) {
  seq++;
  const id = (seq.toString(16).padStart(2, '0')).repeat(8);
  return Object.assign({ id, pubkey: pk, name: 'Node ' + pk.slice(0, 2), role: 'repeater', status, servable: true,
    width: 1600, height: 1200, bytes: 300000, createdAt: 1000 + seq, reviewedAt: status === 'approved' ? 2000 + seq : undefined, position: 0 }, extra);
}

// ── Grouping ─────────────────────────────────────────────────────────────
test('groupByNode: one group per node in the order the list names them; pending first, in upload order', () => {
  const a1 = row(PK1, 'approved', { position: 1 }), a0 = row(PK1, 'approved', { position: 0, primary: true });
  const p2 = row(PK1, 'pending', { createdAt: 50 }), p1 = row(PK1, 'pending', { createdAt: 10 });
  const b = row(PK2, 'pending');
  const groups = SP.groupByNode([b, a1, p2, a0, p1]);
  eq(groups.map((g) => g.pubkey), [PK2, PK1]);
  eq(groups[1].photos.map((p) => p.id), [p1.id, p2.id, a0.id, a1.id]);
  eq([groups[1].pending, groups[1].approved, groups[1].servablePending], [2, 2, 2]);
  assert.strictEqual(groups[1].name, 'Node ab');
  eq(SP.groupByNode(null), []);
});

test('groupByNode groups 1,000 rows in under 5 ms (one Map pass)', () => {
  const rows = [];
  for (let n = 0; n < 125; n++) {
    const pk = n.toString(16).padStart(64, '0');
    for (let k = 0; k < 8; k++) rows.push({ id: (n * 8 + k).toString(16).padStart(16, '0'), pubkey: pk, name: 'n' + n, status: k < 3 ? 'pending' : 'approved',
      servable: true, createdAt: n * 8 + k, reviewedAt: k < 3 ? undefined : 5000 + k, position: k });
  }
  for (let i = 0; i < 20; i++) SP.groupByNode(rows); // warm up
  const times = [];
  for (let i = 0; i < 25; i++) { const t = process.hrtime.bigint(); SP.groupByNode(rows); times.push(Number(process.hrtime.bigint() - t) / 1e6); }
  times.sort((x, y) => x - y);
  const median = times[12];
  console.log('    groupByNode 1,000 rows: median ' + median.toFixed(3) + ' ms, max ' + times[24].toFixed(3) + ' ms');
  assert.ok(median < 5, 'median ' + median + ' ms');
  assert.strictEqual(SP.groupByNode(rows).length, 125);
});

// ── Approve all: the state of the button ─────────────────────────────────
test('nodeApproveState: hidden without pending photos; waits for the claim, then for every tick', () => {
  const p1 = row(PK1, 'pending'), p2 = row(PK1, 'pending'), a = row(PK1, 'approved');
  let g = SP.groupByNode([a])[0];
  eq(SP.nodeApproveState(g, {}), { show: false, enabled: false, why: '' });
  g = SP.groupByNode([row(PK1, 'pending', { servable: false }), a])[0];
  const blocked = SP.nodeApproveState(g, {});
  assert.ok(blocked.show && !blocked.enabled && /claim/i.test(blocked.why), JSON.stringify(blocked));
  g = SP.groupByNode([p1, p2, a])[0];
  let st = SP.nodeApproveState(g, {});
  assert.ok(st.show && !st.enabled && /checklist/i.test(st.why), JSON.stringify(st));
  st = SP.nodeApproveState(g, { [p1.id]: true });
  assert.ok(!st.enabled, 'one of two ticked');
  st = SP.nodeApproveState(g, { [p1.id]: true, [p2.id]: true });
  eq(st, { show: true, enabled: true, why: '' });
  st = SP.nodeApproveState(g, { [p1.id]: true, [p2.id]: false });
  assert.ok(!st.enabled, 'unticked again');
});

test('nodeApproveState: a photo whose claim is not approved yet needs no tick (approve-all leaves it)', () => {
  const ok = row(PK1, 'pending'), held = row(PK1, 'pending', { servable: false });
  const g = SP.groupByNode([ok, held])[0];
  eq(SP.nodeApproveState(g, { [ok.id]: true }), { show: true, enabled: true, why: '' });
});

// ── The cap (owner Q3) ───────────────────────────────────────────────────
test('evictCandidate: at the approved cap, the oldest approved photo that is not the primary', () => {
  const prim = row(PK1, 'approved', { primary: true, reviewedAt: 1 });
  const old = row(PK1, 'approved', { reviewedAt: 5 }), newer = row(PK1, 'approved', { reviewedAt: 9 });
  const p = row(PK1, 'pending');
  let g = SP.groupByNode([p, prim, newer, old])[0];
  assert.strictEqual(SP.evictCandidate(g, 3), old.id);
  assert.strictEqual(SP.evictCandidate(g, 4), '', 'room left');
  g = SP.groupByNode([prim, newer, old])[0];
  assert.strictEqual(SP.evictCandidate(g, 3), '', 'nothing waits: nothing is replaced');
  const note = SP.evictionNote(SP.groupByNode([p, prim, newer, old])[0], 3);
  assert.ok(/3 of 3 photos/.test(note) && /replaces the oldest/.test(note) && /never the primary/.test(note), note);
});

// ── The group in a fake DOM ──────────────────────────────────────────────
function byTest(root, id) { return root.all().filter((e) => e.getAttribute && e.getAttribute('data-testid') === id); }

test('renderAdminGroup: the node once, its rows, Approve all after every tick; the rows ask thumbnails', async () => {
  const p1 = row(PK1, 'pending', { name: 'Roof <b>x</b>' }), p2 = row(PK1, 'pending', { name: 'Roof <b>x</b>' });
  const prim = row(PK1, 'approved', { primary: true, reviewedAt: 1, name: 'Roof <b>x</b>' }), old = row(PK1, 'approved', { reviewedAt: 2, name: 'Roof <b>x</b>' });
  const g = SP.groupByNode([p1, p2, prim, old])[0];
  const asked = [], decided = [];
  const li = SP.renderAdminGroup(g, {
    loadImage: (id, size) => { asked.push(id + ' ' + size); return new Promise(() => {}); },
    track() {}, nodeHref: (pk) => '#/nodes/' + pk, onDecide() {},
    onDecideNode: (grp, el, ids) => decided.push([grp.pubkey, el === li, ids]), maxApproved: 2,
  });
  assert.strictEqual(li.getAttribute('data-pubkey'), PK1);
  const name = li.all().find((e) => e.className === 'ac-photo-group-name');
  assert.strictEqual(name.textContent, 'Roof <b>x</b>', 'the name is text');
  const rows = li.all().filter((e) => e.classList.contains('ac-photo-item'));
  eq(rows.map((r) => r.getAttribute('data-photo-id')), [p1.id, p2.id, prim.id, old.id]);
  eq(asked.sort(), [p1.id, p2.id, prim.id, old.id].map((id) => id + ' thumb').sort(), 'thumbnails only');
  const evict = rows.find((r) => r.getAttribute('data-evict') === 'next');
  assert.strictEqual(evict && evict.getAttribute('data-photo-id'), old.id, 'the photo the next approval replaces is marked');
  assert.ok(/replaces the oldest/.test(byTest(li, 'ac-photo-group-note')[0].textContent));
  const all = byTest(li, 'ac-photo-approve-node')[0];
  assert.strictEqual(all.disabled, true);
  const checks = li.all().filter((e) => e.getAttribute && e.getAttribute('data-testid') === 'ac-photo-checked');
  assert.strictEqual(checks.length, 2);
  checks[0].checked = true; checks[0].fire('change', { target: checks[0] });
  assert.strictEqual(all.disabled, true, 'one of two ticked');
  checks[1].checked = true; checks[1].fire('change', { target: checks[1] });
  assert.strictEqual(all.disabled, false);
  all.click();
  eq(decided, [[PK1, true, [p1.id, p2.id]]], 'Approve all names the ticked photos on the screen');
  await flush();
});

// #1304 M3 review F1: Approve all sends the ids it showed and the
// administrator ticked, so a photo that arrived later, or one that was
// blocked (claim not approved) when the list was drawn, is never in it.
test('nodeApproveIds: only the pending, servable, ticked photos on the screen, in upload order', () => {
  const late = row(PK1, 'pending', { createdAt: 9 }), early = row(PK1, 'pending', { createdAt: 1 });
  const blocked = row(PK1, 'pending', { servable: false }), done = row(PK1, 'approved', { primary: true });
  const g = SP.groupByNode([late, blocked, done, early])[0];
  const ticked = { [late.id]: true, [early.id]: true, [blocked.id]: true, [done.id]: true };
  eq(SP.nodeApproveIds(g, ticked), [early.id, late.id]);
  eq(SP.nodeApproveIds(g, { [early.id]: true, [late.id]: false }), [early.id], 'an unticked photo is not sent');
  eq(SP.nodeApproveIds(g, null), []);
  eq(SP.nodeApproveIds(null, ticked), []);
  // The list the click sends is the one drawn: a photo the server lists
  // later is in a new group, not in this one.
  const fresh = row(PK1, 'pending', { createdAt: 99 });
  eq(SP.nodeApproveIds(g, Object.assign({ [fresh.id]: true }, ticked)), [early.id, late.id]);
});

test('renderAdminGroup: Approve all leaves out a photo whose claim was blocked when the list was drawn', () => {
  const ok = row(PK2, 'pending'), held = row(PK2, 'pending', { servable: false });
  const g = SP.groupByNode([ok, held])[0];
  const decided = [];
  const li = SP.renderAdminGroup(g, { loadImage: () => new Promise(() => {}), track() {}, nodeHref: () => '', onDecide() {},
    onDecideNode: (grp, el, ids) => decided.push(ids), maxApproved: 8 });
  const checks = byTest(li, 'ac-photo-checked');
  checks.forEach((c) => { c.checked = true; c.fire('change', { target: c }); });
  const all = byTest(li, 'ac-photo-approve-node')[0];
  assert.strictEqual(all.disabled, false);
  all.click();
  eq(decided, [[ok.id]]);
});

test('renderAdminGroup: a node with only approved photos has no Approve all', () => {
  const g = SP.groupByNode([row(PK2, 'approved', { primary: true })])[0];
  const li = SP.renderAdminGroup(g, { loadImage: () => new Promise(() => {}), track() {}, nodeHref: () => '', onDecide() {}, onDecideNode() {}, maxApproved: 8 });
  assert.strictEqual(byTest(li, 'ac-photo-approve-node')[0].hidden, true);
  assert.strictEqual(byTest(li, 'ac-photo-group-note')[0].hidden, true);
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok ' + t.name); }
    catch (e) { console.error('  FAIL ' + t.name + '\n    ' + String(e && e.stack || e).split('\n').slice(0, 3).join('\n    ')); process.exitCode = 1; }
  }
  console.log('\ntest-1304-photo-admin.js: ' + passed + '/' + tests.length + ' passed');
})();
