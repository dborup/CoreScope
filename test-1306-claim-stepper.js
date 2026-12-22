#!/usr/bin/env node
/* #1306 M4 — the "Claim this node" stepper: unit tests for its pure parts
 * in the real production files (station-card.js, antenna-claims.js,
 * account-station.js, owner-badge.js, account.js), loaded into a vm context
 * with the small fake DOM (no copies of the code under test).
 *
 * Covers:
 *   - the step state machine (StationCard.claimStep): open, next, back,
 *     cancel, issued and start over, and every event a step does not take;
 *   - which route a viewer takes (StationCard.claimRoute): a signed-in
 *     viewer the account link code (open question A), a signed-out one the
 *     anonymous height claim with the sign-in hint, and with accounts off
 *     the anonymous claim with the details fields (open question C);
 *   - the step indicator's labels (StationCard.claimStepLabels);
 *   - step 1's body through buildClaimBody, the one body builder
 *     (AntennaClaims.stepOneBody): a height-only body is {heightM} with no
 *     details key; with the details fields, untouched (pre-filled) details
 *     are not sent, touched ones are, emptied ones are dropped;
 *   - the link poll in the claim's words (AntennaClaims.linkStatus);
 *   - what is stored per claim id (storedInfo): the link marker survives,
 *     an old stored claim (before #1306 M4) keeps its shape and resumes;
 *   - the line once the link is proven (AntennaClaims.linkedText) and
 *     step 2's summary (AntennaClaims.stepSummary);
 *   - the network helpers (AccountStation.issueLink, linkRequest) and
 *     Account.refresh, with a fake fetch.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUB = path.join(__dirname, 'public');
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js', 'owner-badge.js',
  'station-card.js', 'account.js', 'account-links.js', 'account-station.js'].map((f) => path.join(PUB, f));
const { fakeDom } = require('./tests/station-card-fake-dom');

function load(extra) {
  const ctx = Object.assign({ console, Promise, Math, JSON, Object, Array, String, Number, Date, Error, isFinite, encodeURIComponent,
    URLSearchParams, document: fakeDom() }, extra || {});
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx;
}

const W = load();
const SC = W.StationCard;
const AC = W.AntennaClaims;

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
// Values from the vm context are from another realm: compare as JSON.
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);

const PK = 'ab'.repeat(32);
const CODE = '7KX9QM';

// ── The step state machine ─────────────────────────────────────────────
test('claimStep: closed → height → get code → name and advert, and back', () => {
  assert.strictEqual(SC.claimStep(0, 'open'), 1);
  assert.strictEqual(SC.claimStep(1, 'next'), 2);
  assert.strictEqual(SC.claimStep(2, 'back'), 1);
  assert.strictEqual(SC.claimStep(2, 'issued'), 3);
  assert.strictEqual(SC.claimStep(3, 'startOver'), 1);
});

test('claimStep: Cancel closes from steps 1 and 2; a claim in flight (step 3) is not cancelled', () => {
  assert.strictEqual(SC.claimStep(1, 'cancel'), 0);
  assert.strictEqual(SC.claimStep(2, 'cancel'), 0);
  assert.strictEqual(SC.claimStep(3, 'cancel'), 3);
  assert.strictEqual(SC.claimStep(0, 'cancel'), 0);
});

test('claimStep: an event a step does not take leaves it where it is', () => {
  const table = {
    0: ['next', 'back', 'issued', 'startOver', 'bogus', undefined],
    1: ['open', 'back', 'issued', 'startOver', 'bogus'],
    2: ['open', 'next', 'startOver', 'bogus'],
    3: ['open', 'next', 'back', 'issued', 'bogus']
  };
  for (const [from, evs] of Object.entries(table)) {
    for (const ev of evs) assert.strictEqual(SC.claimStep(Number(from), ev), Number(from), from + ' + ' + ev);
  }
  // A step that is no step starts closed.
  assert.strictEqual(SC.claimStep(7, 'open'), 1);
  assert.strictEqual(SC.claimStep(NaN, 'next'), 0);
  assert.strictEqual(SC.claimStep(undefined, 'open'), 1);
});

// ── Which route a viewer takes (open questions A and C) ────────────────
test('claimRoute: a signed-in viewer links the node to their account (question A)', () => {
  eq(SC.claimRoute({ accountsOn: true, signedIn: true, link: null }, true),
    { via: 'link', details: false, signInHint: false, editLater: true });
});

test('claimRoute: a signed-out viewer gets the anonymous height claim, with the sign-in hint (question A)', () => {
  eq(SC.claimRoute({ accountsOn: true, signedIn: false, link: null }, true),
    { via: 'code', details: false, signInHint: true, editLater: true });
});

test('claimRoute: with accounts off, step 1 keeps the details fields where the site has them (question C)', () => {
  eq(SC.claimRoute({ accountsOn: false, signedIn: false, link: null }, true),
    { via: 'code', details: true, signInHint: false, editLater: false });
  eq(SC.claimRoute({ accountsOn: false, signedIn: false, link: null }, false),
    { via: 'code', details: false, signInHint: false, editLater: false });
  // No viewer answer (accounts unknown) is accounts off.
  eq(SC.claimRoute(null, true), { via: 'code', details: true, signInHint: false, editLater: false });
});

test('claimStepLabels: height only, or height and details; then the code and the name', () => {
  eq(SC.claimStepLabels(false), ['Antenna height', 'Get code', 'Name and advert']);
  eq(SC.claimStepLabels(true), ['Height and details', 'Get code', 'Name and advert']);
});

// ── Step 1's body: buildClaimBody, the one body builder ────────────────
test('stepOneBody: height only sends {heightM} and no details key (decision 7)', () => {
  const r = AC.stepOneBody({ heightRaw: '12,5' }, false);
  eq(r, { body: { heightM: 12.5 } });
  for (const k of ['details', 'clear', 'clearDetails', 'photo']) assert.ok(!(k in r.body), k + ' in a height-only body');
  // Details read by the page are ignored without the details fields.
  eq(AC.stepOneBody({ heightRaw: '3', details: { antennaType: 'yagi' }, detailsTouched: true }, false), { body: { heightM: 3 } });
});

test('stepOneBody: height only needs a height; a bad one is refused with the field', () => {
  const empty = AC.stepOneBody({ heightRaw: '  ' }, false);
  eq(empty, { error: 'Enter the antenna height in metres.', field: 'height' });
  eq(AC.stepOneBody({ heightRaw: '18.55' }, false), { error: 'Use steps of 0.1 m, like 18.5.', field: 'height' });
  eq(AC.stepOneBody({}, false), { error: 'Enter the antenna height in metres.', field: 'height' });
  eq(AC.stepOneBody(null, false), { error: 'Enter the antenna height in metres.', field: 'height' });
});

test('stepOneBody with the details fields: the height, the details or both', () => {
  const det = { antennaType: 'yagi', gainRaw: '6', power: { solar: true } };
  eq(AC.stepOneBody({ heightRaw: '9', details: det, detailsTouched: false }, true), { body: { heightM: 9 } });
  eq(AC.stepOneBody({ heightRaw: '', details: det, detailsTouched: true }, true),
    { body: { details: { antennaType: 'yagi', gainDbi: 6, power: ['solar'] } } });
  eq(AC.stepOneBody({ heightRaw: '9', details: Object.assign({ keepPhotos: true }, det), detailsTouched: true }, true),
    { body: { heightM: 9, details: { antennaType: 'yagi', gainDbi: 6, power: ['solar'] }, photo: 'keep' } });
});

test('stepOneBody with the details fields: untouched or emptied details are not sent; nothing at all is refused', () => {
  // Pre-filled from /station and not touched: not re-sent (a details set
  // replaces them all and waits for review again).
  eq(AC.stepOneBody({ heightRaw: '', details: { antennaType: 'omni' }, detailsTouched: false }, true),
    { error: AC.STEP_ONE_NOTHING, field: 'height' });
  // Touched, then emptied: the details part is dropped, the height goes.
  eq(AC.stepOneBody({ heightRaw: '4', details: { antennaType: '' }, detailsTouched: true }, true), { body: { heightM: 4 } });
  eq(AC.stepOneBody({ heightRaw: '', details: { antennaType: '' }, detailsTouched: true }, true),
    { error: AC.STEP_ONE_NOTHING, field: 'height' });
  // A bad detail is refused with its field, nothing sent.
  eq(AC.stepOneBody({ heightRaw: '4', details: { gainRaw: '99' }, detailsTouched: true }, true).field, 'gain');
  // A bad height is refused even with good details.
  eq(AC.stepOneBody({ heightRaw: 'x', details: { antennaType: 'omni' }, detailsTouched: true }, true).field, 'height');
  assert.ok(/height/.test(AC.STEP_ONE_NOTHING) && /detail/.test(AC.STEP_ONE_NOTHING));
});

test('buildClaimBody: an empty details set no longer points at a Keep radio (#1306 M4 removed them)', () => {
  const r = AC.buildClaimBody({ details: { op: 'set' } });
  eq(r, { error: 'Fill in at least one station detail.', field: 'details' });
});

// ── The link poll in the claim's words ─────────────────────────────────
test('linkStatus: queued and pending wait; linked is done and proven', () => {
  const q = AC.linkStatus({ status: 'queued', nodes: [] }, PK);
  assert.strictEqual(q.done, false);
  assert.strictEqual(q.linked, false);
  assert.strictEqual(q.text, 'Registering your request…');
  const p = AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'pending' }] }, PK);
  eq([p.done, p.linked, p.kind], [false, false, 'info']);
  assert.ok(/advert/.test(p.text));
  const l = AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'linked' }] }, PK);
  eq([l.done, l.linked, l.kind], [true, true, 'success']);
  // Another node's row is not this node's.
  const other = AC.linkStatus({ status: 'pending', nodes: [{ pubkey: 'cd'.repeat(32), status: 'linked' }] }, PK);
  eq([other.done, other.linked], [false, false]);
  // The pubkey is compared case-blind.
  assert.strictEqual(AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'linked' }] }, PK.toUpperCase()).linked, true);
});

test('linkStatus: expired, refused, error, gone and signed out end the poll with their reason', () => {
  const exp = AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'expired' }] }, PK);
  eq([exp.done, exp.linked, exp.kind], [true, false, 'warn']);
  assert.ok(/expired/.test(exp.text));
  const cap = AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'refused', refusal: 'cap' }] }, PK);
  eq([cap.done, cap.kind], [true, 'error']);
  assert.ok(/maximum number of owners/.test(cap.text));
  assert.ok(/too many new owners/.test(AC.linkStatus({ status: 'pending', nodes: [{ pubkey: PK, status: 'refused', refusal: 'rate' }] }, PK).text));
  const err = AC.linkStatus({ status: 'error', error: 'already an owner' }, PK);
  eq([err.done, err.kind, err.text], [true, 'error', 'already an owner']);
  assert.ok(AC.linkStatus({ status: 'error' }, PK).text.length > 0);
  const gone = AC.linkStatus({ status: 'gone' }, PK);
  eq([gone.done, gone.kind], [true, 'warn']);
  const out = AC.linkStatus({ status: 'signedout' }, PK);
  eq([out.done, out.kind], [true, 'warn']);
  assert.ok(/[Ss]ign in/.test(out.text));
  assert.strictEqual(AC.linkStatus(null, PK).done, false);
});

// ── What is kept per claim id ──────────────────────────────────────────
test('storedInfo: the link marker survives, nothing else is added', () => {
  const info = AC.storedInfo({ kind: 'link', code: CODE, suggestedName: 'Roof ' + CODE, expiresAt: 5, budget: 23, heightM: 12.5,
    parts: { height: 'set', details: '' }, originalName: 'Roof', pubkeys: [PK] });
  eq(info, { code: CODE, suggestedName: 'Roof ' + CODE, expiresAt: 5, budget: 23, heightM: 12.5, parts: { height: 'set', details: '' },
    originalName: 'Roof', kind: 'link' });
  // Only "link" is a kind; anything else is the anonymous claim (no key).
  assert.ok(!('kind' in AC.storedInfo({ kind: 'admin', code: CODE, parts: { height: 'set' }, heightM: 1 })));
});

test('recall: an old stored claim (before #1306 M4) still resumes as the anonymous claim', () => {
  const store = {};
  const ctx = load({ sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } } });
  const id = 'abcdef0123456789';
  // Written by the radio form: details set, no kind.
  store['mc-antenna-claim:' + id] = JSON.stringify({ code: CODE, suggestedName: 'Roof ' + CODE, expiresAt: 5, budget: 23, heightM: null,
    parts: { height: 'clear', details: 'set' }, originalName: 'Roof' });
  const r = ctx.AntennaClaims.recall(id);
  assert.strictEqual(r.code, CODE);
  assert.ok(!r.kind, 'an old claim became a link claim');
  assert.strictEqual(ctx.AntennaClaims.describeClaim(ctx.AntennaClaims.partsOf(r), r.heightM),
    'Removing the owner antenna height and replacing the station details of this node.');
  ctx.AntennaClaims.remember(id, { kind: 'link', code: CODE, suggestedName: 'X ' + CODE, budget: 23, heightM: 2, parts: { height: 'set', details: '' } });
  assert.strictEqual(ctx.AntennaClaims.recall(id).kind, 'link');
  ctx.AntennaClaims.forget(id);
  assert.strictEqual(ctx.AntennaClaims.recall(id), null);
});

test('claimHash/claimVia: a link code says so in ?claim= (&via=link), so another tab polls the link (review)', () => {
  const id = 'abcdef0123456789';
  assert.strictEqual(AC.claimHash(PK, id), '#/nodes/' + PK + '?section=node-antenna&claim=' + id);
  const h = AC.claimHash(PK, id, 'link');
  assert.strictEqual(h, '#/nodes/' + PK + '?section=node-antenna&claim=' + id + '&via=link');
  assert.strictEqual(AC.claimParam(h), id);
  assert.strictEqual(AC.claimVia(h), 'link');
  assert.strictEqual(AC.claimVia(AC.claimHash(PK, id)), '');
  assert.strictEqual(AC.claimVia('#/nodes/x?claim=' + id + '&via=other'), '');
  // No claim, no via.
  assert.strictEqual(AC.claimHash(PK, null, 'link'), '#/nodes/' + PK + '?section=node-antenna');
});

// ── The words around the link ──────────────────────────────────────────
test('stepSummary: what Get code will do, per route', () => {
  assert.strictEqual(AC.stepSummary({ heightM: 12.5 }, 'link'),
    'Linking this node to your account and setting its antenna height to 12.5 m.');
  assert.strictEqual(AC.stepSummary({ heightM: 12.5 }, 'code'), 'Setting the antenna height to 12.5 m of this node.');
  assert.strictEqual(AC.stepSummary({ heightM: 3, details: { antennaType: 'omni' } }, 'code'),
    'Setting the antenna height to 3 m and replacing the station details of this node.');
});

test('linkedText: what the owner reads once the link is proven, with the Edit line', () => {
  const ok = AC.linkedText({ heightM: 12.5, originalName: 'Roof' }, { saved: true, review: '' });
  eq(ok.kind, 'success');
  assert.ok(/your antenna height is saved/.test(ok.text), ok.text);
  assert.ok(/Add the station details and a photo from Edit\./.test(ok.text), ok.text);
  assert.ok(/set name Roof/.test(ok.text), 'the name back: ' + ok.text);
  const held = AC.linkedText({ heightM: 12.5 }, { saved: true, review: 'probation' });
  eq(held.kind, 'info');
  assert.ok(/waits for the administrator/.test(held.text), held.text);
  const failed = AC.linkedText({ heightM: 12.5 }, { saved: false, error: 'Station data cannot be changed on this site right now.' });
  eq(failed.kind, 'warn');
  assert.ok(/was not saved \(Station data cannot be changed/.test(failed.text), failed.text);
  assert.ok(/Add it, the station details and a photo from Edit\./.test(failed.text), failed.text);
  const lost = AC.linkedText({ heightM: null }, null);
  eq(lost.kind, 'success');
  assert.ok(/Add the antenna height, the station details and a photo from Edit\./.test(lost.text), lost.text);
  assert.ok(!/set name/.test(lost.text), 'no name to give back');
  assert.ok(/Add the station details and a photo from Edit/.test(AC.EDIT_LATER), AC.EDIT_LATER);
});

// ── Network helpers ────────────────────────────────────────────────────
function fakeFetch(answers) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined });
    const a = answers(url, init) || { status: 200, body: {} };
    return Promise.resolve({ ok: a.status >= 200 && a.status < 300, status: a.status, json: () => Promise.resolve(a.body) });
  };
  fn.calls = calls;
  return fn;
}

test('AccountStation.issueLink posts one key; linkRequest reads its status; a 401 reads as signed out', async () => {
  const f = fakeFetch((url) => {
    if (url === '/api/account/links') return { status: 202, body: { requestId: 'ab'.repeat(8), code: CODE, expiresAt: 9, nodes: [] } };
    if (/requests\/ab/.test(url)) return { status: 200, body: { status: 'pending', nodes: [{ pubkey: PK, status: 'pending' }] } };
    if (/requests\/cd/.test(url)) return { status: 401, body: { error: 'unauthorized' } };
    return { status: 404, body: { error: 'Not found' } };
  });
  const ctx = load({ fetch: f });
  const AS = ctx.AccountStation;
  const res = await AS.issueLink(PK);
  eq(res.code, CODE);
  eq(f.calls[0], { url: '/api/account/links', method: 'POST', body: { pubkeys: [PK] } });
  const st = await AS.linkRequest('ab'.repeat(8));
  eq(st.status, 'pending');
  eq(f.calls[1].url, '/api/account/links/requests/' + 'ab'.repeat(8));
  eq(await AS.linkRequest('cd'.repeat(8)), { status: 'signedout' });
  // A 404 stays an error: the poller turns it into "gone".
  await assert.rejects(AS.linkRequest('ef'.repeat(8)), (e) => e.status === 404);
});

test('Account.refresh reads the account again, so the new link is the viewer\'s at once', async () => {
  let links = [];
  const f = fakeFetch((url) => {
    if (url === '/api/account/config') return { status: 200, body: { enabled: true } };
    if (url === '/api/account') return { status: 200, body: { links: links.slice(), myNodes: [] } };
    return { status: 404, body: {} };
  });
  const ctx = load({ fetch: f, MyNodes: { setAccount() {}, setWriter() {}, clearAccount() {}, keys: () => [] } });
  const A = ctx.Account;
  await A.boot();
  assert.strictEqual(A.linkFor(PK), null);
  links = [{ pubkey: PK, tier: 'verified' }];
  assert.strictEqual(A.linkFor(PK), null, 'boot is read once');
  await A.refresh();
  eq(A.linkFor(PK).tier, 'verified');
});

(async () => {
  let passed = 0, failed = 0;
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
