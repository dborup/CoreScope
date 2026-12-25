#!/usr/bin/env node
/**
 * Unit tests for public/home-area.js (#1039 M1): Home's "Find your area"
 * by postnummer. The real file runs in a vm context; the DAGI config side is
 * the real public/dagi-filter.js (entryFor) against a synthetic
 * /api/config/dagi, and the area answers are real GET
 * /api/analytics/dagi-area responses captured from a local server
 * (test-fixtures/dagi-area-1039-home.json).
 *
 * Covers: input validation ("", "80", "8000", "80000", "abcd", " 8000 ",
 * a street-postcode member), the lookup sending nothing for a code it has
 * not checked and exactly one request with the group key for a known one,
 * the card's view-model (8000, the 1050 group, 7620 with gaps, a partial
 * window, the busiest repeaters, the hidden count), the onward links and the
 * share link with share.areas on and off, the #/home?postnr= hash, and that
 * nothing is stored.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const same = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);

const CAPTURED = JSON.parse(fs.readFileSync('test-fixtures/dagi-area-1039-home.json', 'utf8'));
// The 1050 group was captured as ?postnr=1200 (the server answers a member
// with its group), so the group key reads that answer.
const resp = (code) => JSON.parse(JSON.stringify(CAPTURED[code === '1050' ? '1200' : code]));

function groupCodes() {
  const out = ['1050', '1051', '1052', '1200', '1473'];
  return out;
}
const DAGI_CONFIG = {
  enabled: true,
  credit: 'Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet',
  source: {},
  layers: [
    { layer: 'kommune', param: 'kommune', areas: [{ code: '0751', name: 'Aarhus' }] },
    { layer: 'postnummer', param: 'postnr', areas: [
      { code: '1050', name: 'København K', codes: groupCodes() },
      { code: '7620', name: 'Lemvig' }, { code: '8000', name: 'Aarhus C' },
    ] },
  ],
};

/** A context with url-state.js, node-share.js (AreaShare), dagi-filter.js
 *  and home-area.js loaded; fetch answers only /api/config/dagi. */
function load(opts) {
  opts = opts || {};
  const storage = Object.create(null);
  const writes = [];
  const localStorage = {
    getItem: (k) => (k in storage ? storage[k] : null),
    setItem: (k, v) => { writes.push(k); storage[k] = String(v); },
    removeItem: (k) => { delete storage[k]; },
  };
  const fetched = [];
  const fetch = (url) => {
    fetched.push(url);
    return Promise.resolve({ ok: true, json: () => Promise.resolve(DAGI_CONFIG) });
  };
  const location = { hash: opts.hash || '#/home', origin: 'https://mesh.example' };
  const win = {
    location,
    history: { state: null, replaceState(_s, _t, u) { location.hash = u; } },
    navigator: {},
    matchMedia: () => ({ matches: false }),
    MC_SHARE_CFG: opts.shareCfg === undefined ? { nodes: false, areas: true } : opts.shareCfg,
    SITE_CONFIG: null,
  };
  const ctx = {
    window: win, localStorage, fetch, console, Promise, JSON, String, Number, Array, Object, Math, Intl, isFinite,
    encodeURIComponent, decodeURIComponent, URLSearchParams, setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ['url-state.js', 'antenna-height.js', 'terrain-profile.js', 'node-share.js', 'dagi-filter.js', 'analytics-dagi-areas.js', 'home-area.js']) {
    vm.runInContext(fs.readFileSync('public/' + f, 'utf8'), ctx, { filename: 'public/' + f });
  }
  win.URLState = win.URLState || ctx.URLState;
  const safe = win.AnalyticsDagiAreas.safeLink;
  return { HA: win.HomeArea, DF: win.DagiFilter, safe, win, storage, writes, fetched, location };
}

/** The deps a lookup gets in home.js, with the area request recorded. */
function deps(s, answers) {
  const asked = [];
  return {
    asked,
    d: {
      ready: () => s.DF.enabled(),
      entryFor: s.DF.entryFor,
      fetchArea: (code) => {
        asked.push(code);
        const a = answers && answers[code];
        if (a instanceof Error) return Promise.reject(a);
        return Promise.resolve(a || resp(code));
      },
      links: { observerGuideUrl: '', hardwareUrl: '' },
      safeLink: s.safe,
    },
  };
}

/* ---------- validation ---------- */

test('parse: empty, short, invalid, ok, and trimming', () => {
  const s = load();
  same(s.HA.parse(''), { state: 'empty', code: '' });
  same(s.HA.parse('   '), { state: 'empty', code: '' });
  same(s.HA.parse('80'), { state: 'short', code: '80' });
  same(s.HA.parse('8'), { state: 'short', code: '8' });
  same(s.HA.parse('8000'), { state: 'ok', code: '8000' });
  same(s.HA.parse(' 8000 '), { state: 'ok', code: '8000' });
  same(s.HA.parse('80000'), { state: 'invalid', code: '80000' });
  // #1326 M2: text with a letter is a kommune or town name.
  same(s.HA.parse('abcd'), { state: 'name', code: 'abcd' });
  same(s.HA.parse('80a0'), { state: 'name', code: '80a0' });
  same(s.HA.parse('--'), { state: 'invalid', code: '--' });
  same(s.HA.parse('٨٠٠٠'), { state: 'invalid', code: '٨٠٠٠' }, 'non-ASCII digits are not a postnummer');
  same(s.HA.parse(null), { state: 'empty', code: '' });
});

test('messages: what each state says', () => {
  const s = load();
  assert.strictEqual(s.HA.message({ state: 'short', code: '80' }), 'Enter a postnummer (4 digits)');
  assert.strictEqual(s.HA.message({ state: 'invalid', code: '80000' }), 'A postnummer is 4 digits, like 8000');
  assert.strictEqual(s.HA.message({ state: 'unknown', code: '9999' }), 'There is no postnummer 9999');
  assert.strictEqual(s.HA.message({ state: 'empty', code: '' }), 'Enter a postnummer (4 digits) or a kommune name');
  assert.strictEqual(s.HA.message({ state: 'error', code: '8000' }), 'Could not load this area. Try again.');
});

test('resolve: a known code, a street-postcode member (its group, labelled with the member), an unknown code', async () => {
  const s = load();
  await s.DF.enabled();
  same(s.HA.resolve('8000', s.DF.entryFor), { ok: true, state: 'ok', param: 'postnr', typed: '8000', code: '8000', name: 'Aarhus C', label: '8000 Aarhus C', related: [] });
  same(s.HA.resolve('1200', s.DF.entryFor), { ok: true, state: 'ok', param: 'postnr', typed: '1200', code: '1050', name: 'København K', label: '1050–1473 København K (includes 1200)', related: [] });
  same(s.HA.resolve('1050', s.DF.entryFor), { ok: true, state: 'ok', param: 'postnr', typed: '1050', code: '1050', name: 'København K', label: '1050–1473 København K', related: [] });
  same(s.HA.resolve('9999', s.DF.entryFor), { ok: false, state: 'unknown', code: '9999', message: 'There is no postnummer 9999' });
  same(s.HA.resolve('80', s.DF.entryFor), { ok: false, state: 'short', code: '80', message: 'Enter a postnummer (4 digits)' });
  same(s.HA.resolve('80000', s.DF.entryFor), { ok: false, state: 'invalid', code: '80000', message: 'A postnummer is 4 digits, like 8000' });
  // #1326 M2: resolve() checks a postnummer code; a name is not one.
  same(s.HA.resolve('abcd', s.DF.entryFor), { ok: false, state: 'invalid', code: 'abcd', message: 'A postnummer is 4 digits, like 8000' });
  same(s.HA.resolve('8000', () => null), { ok: false, state: 'unknown', code: '8000', message: 'There is no postnummer 8000' }, 'no config: unknown, never sent');
});

test('preview: the name while typing, only for a checked 4-digit code', async () => {
  const s = load();
  assert.strictEqual(s.HA.preview('8000', s.DF.entryFor), '', 'before the config');
  await s.DF.enabled();
  assert.strictEqual(s.HA.preview('8000', s.DF.entryFor), '8000 Aarhus C');
  assert.strictEqual(s.HA.preview('1200', s.DF.entryFor), '1050–1473 København K (includes 1200)');
  assert.strictEqual(s.HA.preview('800', s.DF.entryFor), '');
  assert.strictEqual(s.HA.preview('9999', s.DF.entryFor), '');
});

/* ---------- the lookup: nothing unchecked is sent ---------- */

test('lookup: short, invalid and unknown codes send no area request', async () => {
  const s = load();
  const { d, asked } = deps(s);
  for (const raw of ['', '80', '80000', 'abcd', '9999', '0000']) {
    const r = await s.HA.lookup(raw, d);
    assert.strictEqual(r.ok, false, raw);
  }
  same(asked, []);
});

test('lookup: a known code is one request; a member asks for its group key', async () => {
  const s = load();
  const { d, asked } = deps(s);
  const a = await s.HA.lookup(' 8000 ', d);
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.resolved.code, '8000');
  const b = await s.HA.lookup('1200', d);
  assert.strictEqual(b.ok, true);
  assert.strictEqual(b.resolved.code, '1050');
  same(asked, ['8000', '1050']);
  assert.strictEqual(s.HA.requestPath('1050'), '/analytics/dagi-area?postnr=1050');
});

test('lookup: a config that did not load is an error (a reload retries), not an unknown code', async () => {
  const s = load();
  const { d, asked } = deps(s);
  d.ready = () => Promise.resolve(false); // DagiFilter.enabled() after a failed config request
  same(await s.HA.lookup('8000', d), { ok: false, state: 'error', code: '8000', message: 'Could not load this area. Try again.' });
  same(asked, []);
});

test('lookup: a failed request is an error state, with the code', async () => {
  const s = load();
  const { d } = deps(s, { 8000: new Error('API 500') });
  same(await s.HA.lookup('8000', d), { ok: false, state: 'error', code: '8000', message: 'Could not load this area. Try again.' });
});

test('lookup: an answer for another area than asked is an error, not a wrong card', async () => {
  const s = load();
  const { d } = deps(s, { 8000: resp('7620') });
  assert.strictEqual((await s.HA.lookup('8000', d)).state, 'error');
});

/* ---------- the card ---------- */

test('view 8000: header, numbers, gaps, credit; no nearest line', async () => {
  const s = load();
  await s.DF.enabled();
  const v = s.HA.view(resp('8000'), s.HA.resolve('8000', s.DF.entryFor), { observerGuideUrl: '', hardwareUrl: '' });
  assert.strictEqual(v.title, '8000 Aarhus C');
  assert.strictEqual(v.population, 'Population 81,105');
  assert.strictEqual(v.window, 'Last 24 h');
  same(v.stats, [
    { key: 'repeaters', label: 'Repeaters active', value: '1 of 1' },
    { key: 'companions', label: 'Companions', value: '1' },
    { key: 'rooms', label: 'Rooms', value: '0' },
    { key: 'observers', label: 'Observers heard', value: '0 of 0' },
    { key: 'heard', label: 'Heard, 24 h', value: '0' },
    { key: 'relayed', label: 'Relayed, 24 h', value: '0' },
  ]);
  same(v.repeaters, []);
  assert.strictEqual(v.nearest, '');
  same(v.gaps, [
    { key: 'no-observer', text: 'No observer here yet', link: null },
    { key: 'nothing-heard', text: 'Nothing heard or relayed here in the last 24 h', link: null },
  ]);
  assert.strictEqual(v.unpositioned, 18);
  assert.ok(v.credit.startsWith('Indeholder data fra Klimadatastyrelsen'), v.credit);
  assert.strictEqual(v.code, '8000');
  assert.ok(/Danmarks Statistik/.test(v.populationSource.credit), 'the population credit travels with a population');
});

test('view 1200: the København K group, with the nearest repeater outside it', async () => {
  const s = load();
  await s.DF.enabled();
  const v = s.HA.view(resp('1200'), s.HA.resolve('1200', s.DF.entryFor), { observerGuideUrl: '', hardwareUrl: '' });
  assert.strictEqual(v.title, '1050–1473 København K (includes 1200)');
  assert.strictEqual(v.code, '1050');
  assert.strictEqual(v.population, 'Population 45,289');
  assert.strictEqual(v.nearest, 'Nearest repeater: 155.5 km outside the area');
});

test('view 7620: every gap as a sentence, links only where configured and safe (javascript: and //host dropped)', async () => {
  const s = load();
  await s.DF.enabled();
  const r = s.HA.resolve('7620', s.DF.entryFor);
  const v = s.HA.view(resp('7620'), r, { observerGuideUrl: 'https://guide.example/observer', hardwareUrl: 'javascript:alert(1)' }, s.safe);
  same(v.gaps, [
    { key: 'no-nodes', text: 'No nodes here yet', link: null },
    { key: 'no-repeater', text: 'No repeater here yet', link: null },
    { key: 'no-observer', text: 'No observer here yet', link: { text: 'Set up an observer', href: 'https://guide.example/observer', external: true } },
  ]);
  assert.strictEqual(v.nearest, 'Nearest repeater: 112.0 km outside the area');
  const w = s.HA.view(resp('7620'), r, { observerGuideUrl: '//evil.example/x', hardwareUrl: '/hardware' }, s.safe);
  assert.strictEqual(w.gaps[2].link, null, 'a protocol-relative URL is dropped');
  same(w.gaps[1].link, { text: 'Recommended hardware', href: '/hardware', external: false });
  const nolink = s.HA.view(resp('7620'), r, null, s.safe);
  assert.ok(nolink.gaps.every(g => g.link === null));
  const nocheck = s.HA.view(resp('7620'), r, { observerGuideUrl: 'https://guide.example/observer', hardwareUrl: '/hardware' });
  assert.ok(nocheck.gaps.every(g => g.link === null), 'no URL check, no links');
});

test('view: a partial window says how much the server holds', async () => {
  const s = load();
  await s.DF.enabled();
  const a = resp('8000');
  a.partialWindow = true;
  a.coveredHours = 5.234;
  assert.strictEqual(s.HA.view(a, s.HA.resolve('8000', s.DF.entryFor), null).window, 'Last 24 h (partial: 5.2 h of data)');
});

test('view: busiest repeaters link to their node page; a missing population is blank', async () => {
  const s = load();
  await s.DF.enabled();
  const a = resp('8000');
  a.busiestRepeaters = [{ publicKey: 'E1039A01' + '0'.repeat(56), name: '<b>rep</b>', relayed: 30, passedOn: 1222 }, { publicKey: 'ab', name: '', relayed: 1, passedOn: 1 }];
  delete a.row.population;
  const v = s.HA.view(a, s.HA.resolve('8000', s.DF.entryFor), null);
  // #1782: the number is passedOn.
  same(v.repeaters, [
    { name: '<b>rep</b>', href: '#/nodes/' + 'E1039A01' + '0'.repeat(56), count: '1,222 passed on' },
    { name: 'ab', href: '#/nodes/ab', count: '1 passed on' },
  ]);
  assert.strictEqual(v.repeatersPending, '');
  assert.strictEqual(s.HA.TEXT.busiestTitle, 'Busiest repeaters (packets passed on, 24 h)');
  assert.strictEqual(s.HA.TEXT.busiestNote, 'Only packets another repeater carried on count. Only routes that reached an observer are seen.');
  assert.strictEqual(v.population, '');
  assert.strictEqual(v.populationSource, null, 'no population, no population credit');
});

test('#1782 view: before the first traffic count the list is empty and says why', async () => {
  const s = load();
  await s.DF.enabled();
  const a = resp('8000');
  a.busiestRepeaters = [];
  a.busiestPending = true;
  const v = s.HA.view(a, s.HA.resolve('8000', s.DF.entryFor), null);
  same(v.repeaters, []);
  assert.strictEqual(v.repeatersPending, s.HA.TEXT.busiestPending);
  assert.ok(/loaded its data/.test(v.repeatersPending) && !/15 minutes/.test(v.repeatersPending), v.repeatersPending);
});

/* ---------- links, share, hash, storage ---------- */

test('links: every onward link carries postnr= of the group key', () => {
  const s = load();
  same(s.HA.links('1050'), [
    { key: 'map', label: 'Map', href: '#/map?postnr=1050' },
    { key: 'live', label: 'Live', href: '#/live?postnr=1050' },
    { key: 'nodes', label: 'Nodes', href: '#/nodes?postnr=1050' },
    { key: 'analytics', label: 'Area analytics', href: '#/analytics?tab=dagi-areas&postnr=1050' },
  ]);
});

test('share: /p?postnr= with share.areas on, the #/map link with it off', () => {
  const on = load();
  assert.strictEqual(on.win.AreaShare.copyURL(on.HA.shareSel('1050')), 'https://mesh.example/p?postnr=1050');
  const off = load({ shareCfg: null });
  assert.strictEqual(off.win.AreaShare.copyURL(off.HA.shareSel('8000')), 'https://mesh.example/#/map?postnr=8000');
});

test('hash: #/home?postnr= is read raw and written with URLState; a clear removes it', () => {
  const s = load();
  assert.strictEqual(s.HA.hashCode('#/home?postnr=8000'), '8000');
  assert.strictEqual(s.HA.hashCode('#/home?postnr=%208000%20&x=1'), '8000');
  assert.strictEqual(s.HA.hashCode('#/home'), '');
  assert.strictEqual(s.HA.hashCode('#/home?kommune=0751'), '', 'only postnr is a Home lookup');
  assert.strictEqual(s.HA.hashWith('#/home', '8000'), '#/home?postnr=8000');
  assert.strictEqual(s.HA.hashWith('#/home?postnr=8000&x=1', ''), '#/home?x=1');
  assert.strictEqual(s.HA.hashWith('#/home?postnr=8000', null), '#/home');
});

test('nothing is stored: a lookup writes no localStorage and selects no DAGI filter', async () => {
  const s = load();
  const { d } = deps(s);
  await s.HA.lookup('8000', d);
  await s.HA.lookup('1200', d);
  same(s.writes, []);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.location.hash, '#/home', 'the lookup itself writes no URL');
});

/* ---------- run ---------- */

(async () => {
  console.log('\n=== home-area.js (#1039 M1) ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}: ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
