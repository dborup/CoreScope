#!/usr/bin/env node
/* #1114 M2 — the public Analytics Owners tab and the new owner-list
 * consent: unit tests for the pure helpers of public/analytics-owners.js
 * and public/account-links.js, the real production files loaded into a vm
 * context (no copies of the code under test).
 *
 * Covers:
 *   1. the deep-link view (olayer, osort, opage): known values only,
 *      defaults left out of the URL;
 *   2. the request path: one page of the server's owner list;
 *   3. formatting: shares and percentages (never 0 % or 100 % for a part),
 *      counts, the method and tier labels (no browser method);
 *   4. the coverage view: overall rows, the per-area table ordered by the
 *      lowest share first, empty areas last, node-filter links;
 *   5. completeness (direction over directional antennas only) and
 *      activity;
 *   6. pagination: page, pages, the shown range, prev/next, clamping;
 *   7. the owner rows: anonymous owners, node links, tier and role labels;
 *   8. the account page's opt-in: the checkbox is ticked only for an
 *      opt-in under the owner-list label, an old opt-in is told apart, the
 *      body sends consent 1 on opt-in and none on opt-out, both tiers;
 *   9. no HTML built from data and no hardcoded colour in the new code.
 *
 * Usage: node test-1114-m2-owners-tab.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

function load(file) {
  const ctx = { console, Math, JSON, Object, Array, String, Number, isFinite, encodeURIComponent, decodeURIComponent, Date, location: { hash: '' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  const p = path.join(__dirname, 'public', file);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  return ctx;
}
const AO = load('analytics-owners.js').AnalyticsOwners;
const AL = load('account-links.js').AccountLinks;

const COVERAGE = {
  overall: { activeRepeaters: 40, ownedActiveRepeaters: 12, activeRooms: 4, ownedActiveRooms: 1, verifiedActive: 5, ownedNotActive: 3 },
  layers: [
    { layer: 'kommune', param: 'kommune', rows: [
      { code: '0751', name: 'Aarhus', activeRepeaters: 10, ownedActiveRepeaters: 5, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 2, ownedNotActive: 0 },
      { code: '0101', name: 'København', activeRepeaters: 8, ownedActiveRepeaters: 1, activeRooms: 2, ownedActiveRooms: 1, verifiedActive: 1, ownedNotActive: 1 },
      { code: '0147', name: 'Frederiksberg', activeRepeaters: 0, ownedActiveRepeaters: 0, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 0, ownedNotActive: 0 },
      { code: '0461', name: 'Odense', activeRepeaters: 5, ownedActiveRepeaters: 1, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 0, ownedNotActive: 0 },
    ] },
    { layer: 'landsdel', param: 'landsdel', rows: [] },
    { layer: 'region', param: 'dkregion', rows: [
      { code: '1084', name: 'Region Hovedstaden', activeRepeaters: 3, ownedActiveRepeaters: 3, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 3, ownedNotActive: 0 },
    ] },
  ],
};

console.log('\n=== #1114 M2 owners tab and owner-list consent (unit) ===');

// ── 1. The deep-link view ───────────────────────────────────────────────
test('the URL keys are olayer, osort, opage and oopen (#1188)', () => {
  eq(AO.URL_PARAMS, ['olayer', 'osort', 'opage', 'oopen']);
});

test('parseView reads known values and falls back to the defaults', () => {
  eq(AO.parseView({}), { layer: 'kommune', sort: 'nodes', page: 1, open: [] });
  eq(AO.parseView({ olayer: 'landsdel', osort: 'name', opage: '3' }), { layer: 'landsdel', sort: 'name', page: 3, open: [] });
  eq(AO.parseView({ olayer: 'dkregion' }).layer, 'dkregion');
  eq(AO.parseView({ olayer: 'postnr', osort: 'bogus', opage: '0' }), { layer: 'kommune', sort: 'nodes', page: 1, open: [] });
  eq(AO.parseView({ opage: '-2' }).page, 1);
  eq(AO.parseView({ opage: '2.5' }).page, 1, 'a fraction is not a page');
  eq(AO.parseView({ opage: '1e3' }).page, 1, 'only digits');
  eq(AO.parseView({ opage: '99999999999' }).page, 1, 'absurd pages fall back');
  eq(AO.parseView({ olayer: '"><img>' }).layer, 'kommune');
  eq(AO.parseView(null), { layer: 'kommune', sort: 'nodes', page: 1, open: [] });
});

test('viewParams leaves the defaults out', () => {
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1 }), { olayer: '', osort: '', opage: '', oopen: '' });
  eq(AO.viewParams({ layer: 'dkregion', sort: 'name', page: 4, open: ['trends'] }), { olayer: 'dkregion', osort: 'name', opage: '4', oopen: 'trends' });
});

// ── 2. The request ──────────────────────────────────────────────────────
test('requestPath asks for one page of the chosen order', () => {
  eq(AO.PAGE_SIZE, 50);
  eq(AO.requestPath({ sort: 'nodes', page: 1 }), '/analytics/owners?sort=nodes&offset=0&limit=50');
  eq(AO.requestPath({ sort: 'name', page: 3 }), '/analytics/owners?sort=name&offset=100&limit=50');
});

// ── 3. Formatting ───────────────────────────────────────────────────────
test('pct: whole percent; a part is never 0 % or 100 %; no denominator is a dash', () => {
  eq(AO.pct(0, 0), '—');
  eq(AO.pct(5, 0), '—');
  eq(AO.pct(0, 10), '0%');
  eq(AO.pct(10, 10), '100%');
  eq(AO.pct(1, 3), '33%');
  eq(AO.pct(2, 3), '67%');
  eq(AO.pct(1, 1000), '<1%');
  eq(AO.pct(999, 1000), '>99%');
  eq(AO.pct('3', 4), '75%', 'cast at the boundary');
  eq(AO.pct(-1, 4), '0%');
});

test('share: "n of d (p)"', () => {
  eq(AO.share(12, 40), '12 of 40 (30%)');
  eq(AO.share(0, 0), '0 of 0');
  eq(AO.share(null, undefined), '0 of 0');
});

test('methods: code in the name and admin login only, in that order, 0 included', () => {
  eq(AO.methodsView([{ method: 'admin_login', links: 3 }, { method: 'manual', links: 7 }, { method: 'browser', links: 9 }]),
    [{ method: 'manual', label: 'Code in the name', links: 7 }, { method: 'admin_login', label: 'Admin login', links: 3 }]);
  eq(AO.methodsView(null), [{ method: 'manual', label: 'Code in the name', links: 0 }, { method: 'admin_login', label: 'Admin login', links: 0 }]);
});

test('tier and role labels', () => {
  eq(AO.tierLabel('verified'), 'Verified');
  eq(AO.tierLabel('self_reported'), 'Self-reported');
  eq(AO.tierLabel('x'), 'Self-reported', 'never verified by default');
  eq(AO.roleLabel('repeater'), 'Repeater');
  eq(AO.roleLabel('room'), 'Room server');
  eq(AO.roleLabel('room_server'), 'Room server');
  eq(AO.roleLabel('other'), 'other');
});

test('totalsView: the More numbers rows (links and owned-not-active moved into Proof, #1188)', () => {
  const t = AO.totalsView({ totals: { owners: 7, linkedNodes: 9, links: 11, publicOwners: 2, publicLinks: 3 },
    tiers: { verifiedLinks: 4, selfReportedLinks: 7, nodesWithVerified: 3, nodesSelfReportedOnly: 6 },
    ownersPerNode: { one: 7, two: 1, threeToFive: 1 }, coverage: { overall: { ownedNotActive: 3 } } });
  eq(t.tiers.map((r) => [r.key, r.value]), [['links', 11], ['verifiedLinks', 4], ['selfReportedLinks', 7], ['nodesWithVerified', 3], ['nodesSelfReportedOnly', 6], ['notActive', 3]]);
  eq(t.ownersPerNode.map((r) => [r.key, r.value]), [['one', 7], ['two', 1], ['threeToFive', 1]]);
  eq(AO.totalsView({}).tiers.map((r) => r.value), [0, 0, 0, 0, 0, 0]);
});

// ── 4. Coverage ─────────────────────────────────────────────────────────
test('coverage overall: repeaters, rooms, verified (owned not active is in More numbers, #1188)', () => {
  const v = AO.coverageView(COVERAGE, 'kommune');
  eq(v.overall.map((r) => [r.key, r.text]), [
    ['repeaters', '12 of 40 (30%)'],
    ['rooms', '1 of 4 (25%)'],
    ['verified', '5 of 44 (11%)'],
  ]);
});

test('coverage per area: lowest share first, empty areas last, links to the node filter', () => {
  const v = AO.coverageView(COVERAGE, 'kommune');
  eq(v.layer, 'kommune');
  eq(v.layers.map((l) => [l.param, l.label]), [['kommune', 'Kommune'], ['landsdel', 'Landsdel'], ['dkregion', 'Region']]);
  eq(v.rows.map((r) => [r.code, r.active, r.owned, r.pct]), [
    ['0101', 10, 2, '20%'],
    ['0461', 5, 1, '20%'],
    ['0751', 10, 5, '50%'],
    ['0147', 0, 0, '—'],
  ]);
  eq(v.rows[0].href, '#/nodes?kommune=0101');
  eq(v.rows[0].name, 'København');
  const r = AO.coverageView(COVERAGE, 'dkregion');
  eq(r.rows.map((x) => x.href), ['#/nodes?dkregion=1084']);
  eq(AO.coverageView(COVERAGE, 'landsdel').rows, []);
});

test('coverage without DAGI has no layers; an unknown layer falls back to the first', () => {
  const v = AO.coverageView({ overall: COVERAGE.overall, layers: [] }, 'kommune');
  eq(v.layers, []);
  eq(v.rows, []);
  eq(AO.coverageView(COVERAGE, 'nope').layer, 'kommune');
  eq(AO.coverageView(null, 'kommune').overall[0].text, '0 of 0');
});

test('a code with markup is encoded in the link', () => {
  const v = AO.coverageView({ overall: {}, layers: [{ layer: 'kommune', param: 'kommune', rows: [{ code: '"><x', name: 'X', activeRepeaters: 1 }] }] }, 'kommune');
  eq(v.rows[0].href, '#/nodes?kommune=%22%3E%3Cx');
});

// ── 5. Completeness and activity ────────────────────────────────────────
test('completeness: each field of the owned nodes; direction of the directional antennas', () => {
  const c = AO.completenessView({ ownedNodes: 10, withStation: 6, hardware: 5, antenna: 4, height: 3, txPower: 2, power: 1,
    directionalAntennas: 2, direction: 1, nodesWithPhotos: 2, approvedPhotos: 5, unownedWithStation: 4 });
  eq(c.rows.map((r) => [r.key, r.text, r.ratio]), [
    ['hardware', '5 of 10 (50%)', 0.5],
    ['antenna', '4 of 10 (40%)', 0.4],
    ['height', '3 of 10 (30%)', 0.3],
    ['power', '1 of 10 (10%)', 0.1],
    ['txPower', '2 of 10 (20%)', 0.2],
    ['photos', '2 of 10 (20%)', 0.2],
  ]);
  eq([c.withStation.text, c.direction.text], ['6 of 10 (60%)', '1 of 2 (50%)'], 'any station data and direction (#1188: hint and note)');
  eq(c.hint, '6 of 10 owned nodes have some (60%)');
  eq(c.ownedNodes, 10);
  eq(c.approvedPhotos, 5);
  eq(c.unownedWithStation, 4);
});

test('activity: 7 and 30 days side by side', () => {
  const a = AO.activityView({ last7d: { newLinks: 1, linkEdits: 2, advertEdits: 3 }, last30d: { newLinks: 4, linkEdits: 5, advertEdits: 6 } });
  eq(a.map((r) => [r.key, r.d7, r.d30]), [['newLinks', 1, 4], ['linkEdits', 2, 5], ['advertEdits', 3, 6]]);
  eq(AO.activityView(undefined).map((r) => r.d30), [0, 0, 0]);
});

// ── 6. Pagination ───────────────────────────────────────────────────────
test('pageInfo: page, pages and the shown range', () => {
  eq(AO.pageInfo({ total: 120, offset: 50, limit: 50, rows: new Array(50) }),
    { page: 2, pages: 3, from: 51, to: 100, total: 120, hasPrev: true, hasNext: true });
  eq(AO.pageInfo({ total: 120, offset: 100, limit: 50, rows: new Array(20) }),
    { page: 3, pages: 3, from: 101, to: 120, total: 120, hasPrev: true, hasNext: false });
  eq(AO.pageInfo({ total: 50, offset: 0, limit: 50, rows: new Array(50) }),
    { page: 1, pages: 1, from: 1, to: 50, total: 50, hasPrev: false, hasNext: false });
  eq(AO.pageInfo({ total: 51, offset: 0, limit: 50, rows: new Array(50) }).pages, 2);
  eq(AO.pageInfo({ total: 0, offset: 0, limit: 50, rows: [] }),
    { page: 1, pages: 1, from: 0, to: 0, total: 0, hasPrev: false, hasNext: false });
  eq(AO.pageInfo(undefined).pages, 1);
});

test('lastPage: a page past the end goes to the last one', () => {
  eq(AO.lastPage(120, 50), 3);
  eq(AO.lastPage(0, 50), 1);
  eq(AO.lastPage(50, 50), 1);
});

// ── 7. Owner rows ───────────────────────────────────────────────────────
test('owner rows: the public name, anonymous owners, node links with role and tier', () => {
  const rows = AO.ownerRowsView([
    { name: 'Anna <b>', anonymous: false, nodeCount: 2, nodes: [
      { pubkey: 'AA'.repeat(32), name: 'Hilltop', role: 'repeater', tier: 'verified' },
      { pubkey: 'bb'.repeat(32), name: '', role: 'room', tier: 'self_reported' },
    ] },
    { name: '', anonymous: true, nodeCount: 1, nodes: [{ pubkey: 'cc'.repeat(32), name: 'Ridge', role: 'repeater', tier: 'self_reported' }] },
    null,
  ]);
  eq(rows.length, 2);
  eq([rows[0].label, rows[0].anonymous, rows[0].countText], ['Anna <b>', false, '2 nodes']);
  eq([rows[1].label, rows[1].anonymous, rows[1].countText], ['Anonymous owner', true, '1 node']);
  eq(rows[0].nodes.map((n) => [n.name, n.href, n.roleLabel, n.tier, n.tierLabel]), [
    ['Hilltop', '#/nodes/' + 'aa'.repeat(32), 'Repeater', 'verified', 'Verified'],
    ['bbbbbbbb', '#/nodes/' + 'bb'.repeat(32), 'Room server', 'self_reported', 'Self-reported'],
  ]);
});

test('owner rows: a node key that is not hex gets no link', () => {
  const rows = AO.ownerRowsView([{ name: 'X', nodeCount: 1, nodes: [{ pubkey: 'javascript:alert(1)', name: 'Bad', role: 'repeater', tier: 'verified' }] }]);
  eq(rows[0].nodes[0].href, '');
});

// ── 8. The account page's opt-in ────────────────────────────────────────
test('the label names the owner list and the node page count', () => {
  eq(AL.VISIBILITY_LABEL, 'Show me as an owner of this node publicly (owner list and the node page count)');
});

test('visibilityState: ticked only for an opt-in under the owner-list label; an old one is told apart', () => {
  eq(AL.visibilityState({ showPublic: true, showPublicConsent: 1 }), { checked: true, legacy: false });
  eq(AL.visibilityState({ showPublic: true, showPublicConsent: 0 }), { checked: false, legacy: true });
  eq(AL.visibilityState({ showPublic: true }), { checked: false, legacy: true }, 'an older server without the field');
  eq(AL.visibilityState({ showPublic: false, showPublicConsent: 0 }), { checked: false, legacy: false });
  eq(AL.visibilityState({ showPublic: false, showPublicConsent: 1 }), { checked: false, legacy: false });
  eq(AL.visibilityState(null), { checked: false, legacy: false });
});

test('visibilityBody: consent 1 with an opt-in, no consent with an opt-out (the server 400s consent 1 there)', () => {
  eq(AL.visibilityBody(true), { showPublic: true, consent: 1 });
  eq(AL.visibilityBody(false), { showPublic: false });
});

test('visibilityOffered: both tiers', () => {
  assert.strictEqual(AL.visibilityOffered({ tier: 'verified' }), true);
  assert.strictEqual(AL.visibilityOffered({ tier: 'self_reported' }), true);
  assert.strictEqual(AL.visibilityOffered(null), false);
});

// ── 8b. Fix round (review PR#1121 F1, F3) ────────────────────────────────
test('the owner list is never cached in the page (a withdrawn opt-in leaves at once)', () => {
  eq(AO.OWNER_LIST_TTL_MS, 0);
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-owners.js'), 'utf8');
  assert.ok(/fetchJSON\(requestPath\(state\.view\), \{ ttl: OWNER_LIST_TTL_MS \}\)/.test(src), 'fetchPage does not use OWNER_LIST_TTL_MS');
});

test('foldAreas: areas with active nodes are shown, the empty ones folded, order kept', () => {
  const v = AO.coverageView(COVERAGE, 'kommune');
  const f = AO.foldAreas(v.rows);
  eq(f.shown.map((r) => r.code), ['0101', '0461', '0751']);
  eq(f.folded.map((r) => r.code), ['0147']);
  eq(f.folded[0].pct, '—');
  eq(AO.foldAreas(null), { shown: [], folded: [] });
  eq(AO.foldAreas([null, { code: 'x', active: 0 }]).folded.map((r) => r.code), ['x']);
});

test('areasOpen: folded on every width (#1188) unless a deep link chose a layer or oopen=areas', () => {
  eq(AO.areasOpen({}), false);
  eq(AO.areasOpen({ olayer: 'landsdel' }), true);
  eq(AO.areasOpen({ olayer: 'kommune' }), true);
  eq(AO.areasOpen({ oopen: 'trends,areas' }), true);
  eq(AO.areasOpen({ oopen: 'trends' }), false);
  eq(AO.areasOpen({ olayer: 'postnr' }), false, 'an unknown layer is no choice');
  eq(AO.areasOpen(null), false);
});

test('areasSummary names the layer and counts the areas with active nodes', () => {
  eq(AO.areasSummary('kommune', 25), 'Coverage per kommune · 25 areas with active nodes');
  eq(AO.areasSummary('dkregion', 1), 'Coverage per region · 1 area with active nodes');
  eq(AO.areasSummary('bogus', 0), 'Coverage per area · 0 areas with active nodes');
});

// ── 9. No HTML from data, no hardcoded colour ───────────────────────────
test('analytics-owners.js builds no HTML from strings and has no colour literal', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-owners.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), 'an HTML sink');
  assert.ok(!/['"]#[0-9a-fA-F]{3,8}['"]/.test(src), 'a hex colour');
  assert.ok(!/rgba?\(|hsla?\(/.test(src), 'a colour function');
});

test('the owners CSS uses variables only', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const start = css.indexOf('/* #1114 M2 owners tab */');
  assert.ok(start >= 0, 'no owners block in style.css');
  const end = css.indexOf('/* #1114 M2 owners tab end */', start);
  assert.ok(end > start, 'no end marker');
  const block = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), 'a colour literal in the owners CSS');
  assert.ok(/var\(--/.test(block), 'no variables used');
});

test('analytics.js wires the tab: a hidden button, the render case, its URL keys', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
  assert.ok(/data-tab="owners" hidden>Owners</.test(src), 'no hidden Owners button');
  assert.ok(/case 'owners':[^\n]*AnalyticsOwners\.render/.test(src), 'no render case');
  assert.ok(/'owners': \['olayer', 'osort', 'opage', 'oopen'\]/.test(src), 'no URL keys');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(/<script src="analytics-owners\.js\?v=__BUST__"/.test(html), 'not loaded by index.html');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
