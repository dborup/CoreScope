#!/usr/bin/env node
/**
 * Unit tests for #1326 M2: Home's "Find your area" takes a kommune or town
 * name. The real public/dagi-filter.js (findByName, the loose key, the
 * aliases, search()) and public/home-area.js run in a vm context against
 * /api/config/dagi built from the embedded asset (internal/dagi/dagi/*.json)
 * the way the server builds it (cmd/server/dagi_api.go configResponse:
 * every street postcode grouped under the lowest code of its name), so the
 * names are the real 99 kommuner and 605 postnummer entries.
 *
 * Owner answers 3 to 6 of the plan (2026-12-22): an exact kommune name
 * opens at once with its same-named postnumre as links; the loose spelling
 * and the aliases are shared with the DAGI filter's search; only
 * "Copenhagen" and "Kbh" as aliases; Home's own #/home?findKommune=.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const same = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);

/* ---------- /api/config/dagi from the embedded asset ---------- */

function asset(layer) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'internal/dagi/dagi/dagi-' + layer + '.json'), 'utf8'));
}

/** The server's configResponse for one layer: one area per key, a street
 *  postcode's name grouped under its lowest code (dagiGroupStreetPostcodes). */
function layerAreas(layer) {
  const feats = asset(layer).features;
  const lowest = new Map();
  if (layer === 'postnummer') {
    feats.filter((f) => f.street).forEach((f) => lowest.set(f.name, ''));
    feats.forEach((f) => {
      if (lowest.has(f.name) && (lowest.get(f.name) === '' || f.code < lowest.get(f.name))) lowest.set(f.name, f.code);
    });
  }
  const codes = new Map();
  const areas = [];
  feats.forEach((f) => {
    const key = lowest.has(f.name) ? lowest.get(f.name) : f.code;
    if (!codes.has(key)) codes.set(key, []);
    codes.get(key).push(f.code);
    if (key === f.code) {
      const a = { code: f.code, name: f.name };
      if (f.outsideKommune) a.outsideKommune = true;
      areas.push(a);
    }
  });
  areas.forEach((a) => { const cs = codes.get(a.code); if (cs.length > 1) a.codes = cs.slice().sort(); });
  return areas.sort((a, b) => (a.code < b.code ? -1 : 1));
}

const PARAMS = { kommune: 'kommune', landsdel: 'landsdel', region: 'dkregion', postnummer: 'postnr' };
const CONFIG = {
  enabled: true,
  credit: 'test',
  source: {},
  layers: ['kommune', 'landsdel', 'region', 'postnummer'].map((l) => ({ layer: l, param: PARAMS[l], areas: layerAreas(l) })),
};

/** url-state.js, node-share.js (AreaShare), dagi-filter.js and
 *  home-area.js in one context; fetch answers /api/config/dagi only and
 *  records every request. */
function load(opts) {
  opts = opts || {};
  const storage = Object.create(null);
  if (opts.stored) storage['meshcore-dagi-filter'] = JSON.stringify(opts.stored);
  const writes = [];
  const localStorage = {
    getItem: (k) => (k in storage ? storage[k] : null),
    setItem: (k, v) => { writes.push(k); storage[k] = String(v); },
    removeItem: (k) => { writes.push(k); delete storage[k]; },
  };
  const fetched = [];
  const fetch = (url) => {
    fetched.push(url);
    return Promise.resolve({ ok: true, json: () => Promise.resolve(CONFIG) });
  };
  const location = { hash: opts.hash || '#/home', origin: 'https://mesh.example' };
  const win = {
    location,
    history: { state: null, replaceState(_s, _t, u) { location.hash = u; } },
    navigator: {},
    matchMedia: () => ({ matches: false }),
    MC_SHARE_CFG: { nodes: false, areas: true },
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
  return { HA: win.HomeArea, DF: win.DagiFilter, win, storage, writes, fetched, location, ctx };
}

async function loaded(opts) {
  const s = load(opts);
  assert.strictEqual(await s.DF.enabled(), true);
  return s;
}

/** A dagi-area answer for any area (the 8000 capture, recoded). */
const CAPTURED = JSON.parse(fs.readFileSync('test-fixtures/dagi-area-1039-home.json', 'utf8'));
function answer(code) {
  const r = JSON.parse(JSON.stringify(CAPTURED['8000']));
  r.row.code = code;
  return r;
}

function deps(s) {
  const asked = [];
  return {
    asked,
    d: {
      ready: () => s.DF.enabled(),
      entryFor: s.DF.entryFor,
      findByName: s.DF.findByName,
      fetchArea: (code, param) => { asked.push((param || 'postnr') + '=' + code); return Promise.resolve(answer(code)); },
      links: { observerGuideUrl: '', hardwareUrl: '' },
      safeLink: (u) => u,
    },
  };
}

const KOMMUNE = (name) => CONFIG.layers[0].areas.find((a) => a.name === name).code;

/* ---------- the data the rules rely on ---------- */

test('the asset: 99 kommuner and 605 postnummer entries, as /api/config/dagi lists them', () => {
  assert.strictEqual(CONFIG.layers[0].areas.length, 99);
  assert.strictEqual(CONFIG.layers[3].areas.length, 605);
  assert.strictEqual(KOMMUNE('Roskilde'), '0265');
  assert.strictEqual(KOMMUNE('København'), '0101');
});

test('the loose key maps no two kommune names, and no two postnummer names, to one key', async () => {
  const s = await loaded();
  // findByName on every name gives that name back as the only whole match
  // of its layer, by the exact key and by the loose spelling ("o" for ø).
  for (const layer of ['kommune', 'postnummer']) {
    const names = [...new Set(CONFIG.layers.find((l) => l.layer === layer).areas.map((a) => a.name))];
    const loose = new Map();
    for (const n of names) {
      const k = s.DF.normalize(n).replace(/aa/g, 'a').replace(/oe/g, 'o');
      assert.ok(!loose.has(k) || loose.get(k) === n, layer + ': "' + n + '" and "' + loose.get(k) + '" share the loose key ' + k);
      loose.set(k, n);
    }
    assert.strictEqual(loose.size, names.length);
  }
});

test('no kommune or postnummer name ends with "kommune" (the stripped suffix)', () => {
  for (const l of CONFIG.layers) for (const a of l.areas) assert.ok(!/kommunes?$/i.test(a.name), a.name);
});

/* ---------- findByName (dagi-filter.js) ---------- */

const KOMMUNE_CASES = [
  ['Aarhus', 'Aarhus'], ['Århus', 'Aarhus'], ['Arhus', 'Aarhus'], ['AARHUS', 'Aarhus'], ['aarhus', 'Aarhus'],
  ['København', 'København'], ['Københavns', 'København'], ['Kobenhavn', 'København'], ['koebenhavn', 'København'],
  ['Københavns Kommune', 'København'], ['Roskilde Kommune', 'Roskilde'], ['Copenhagen', 'København'], ['Kbh', 'København'],
  ['KBH', 'København'], ['Helsingor', 'Helsingør'], ['Helsingør', 'Helsingør'], ['Sonderborg', 'Sønderborg'],
  ['Hoje Taastrup', 'Høje-Taastrup'], ['Høje-Taastrup', 'Høje-Taastrup'], ['Alborg', 'Aalborg'], ['Aalborg', 'Aalborg'],
  ['  roskilde  ', 'Roskilde'], ['Nordfyn', 'Nordfyns'], ['Ærø', 'Ærø'], ['aeroe', 'Ærø'],
  // An "o" for the last ø is a word start of the exact key, and still whole.
  ['Aero', 'Ærø'], ['Fano', 'Fanø'], ['Soro', 'Sorø'], ['Samso', 'Samsø'], ['Laeso', 'Læsø'],
  ['Roskilde Kommunes', 'Roskilde'],
];

test('findByName: each spelling resolves to its kommune as the one whole kommune match', async () => {
  const s = await loaded();
  for (const [q, want] of KOMMUNE_CASES) {
    const hits = s.DF.findByName(q, ['kommune', 'postnummer']);
    const kom = hits.filter((h) => h.layer === 'kommune');
    if (want === 'Nordfyns') { same(kom.map((h) => h.name), ['Nordfyns'], q); continue; }
    same(kom.filter((h) => h.whole).map((h) => h.name), [want], '"' + q + '" → ' + want);
  }
});

test('findByName: the entry shape, kommuner before postnumre, and only the asked layers', async () => {
  const s = await loaded();
  const hits = s.DF.findByName('Roskilde', ['kommune', 'postnummer']);
  same(hits.map((h) => [h.layer, h.param, h.code, h.label, h.whole]), [
    ['kommune', 'kommune', '0265', 'Roskilde', true],
    ['postnummer', 'postnr', '4000', '4000 Roskilde', true],
  ]);
  same(s.DF.findByName('Roskilde', ['postnummer']).map((h) => h.code), ['4000']);
  // "Region Midtjylland" is a region, "Østjylland" a landsdel: not asked.
  assert.ok(s.DF.search('Midtjylland').some((x) => x.layer === 'region'));
  same(s.DF.findByName('Midtjylland', ['kommune', 'postnummer']), [], 'region names are not asked');
  assert.ok(s.DF.search('Østjylland').some((x) => x.layer === 'landsdel'));
  same(s.DF.findByName('Østjylland', ['kommune', 'postnummer']), [], 'landsdel names are not asked');
});

test('findByName: "Lyngby" is two areas, the kommune and 2800 Kongens Lyngby, neither whole', async () => {
  const s = await loaded();
  same(s.DF.findByName('Lyngby', ['kommune', 'postnummer']).map((h) => [h.label, h.whole]),
    [['Lyngby-Taarbæk', false], ['2800 Kongens Lyngby', false]]);
});

test('findByName: nothing for "Xyz", an empty query, or before the config', async () => {
  const cold = load();
  same(cold.DF.findByName('Roskilde', ['kommune']), [], 'before the config');
  assert.strictEqual(cold.fetched.length, 0, 'findByName itself fetches nothing');
  const s = await loaded();
  same(s.DF.findByName('Xyz', ['kommune', 'postnummer']), []);
  same(s.DF.findByName('   ', ['kommune', 'postnummer']), []);
  same(s.DF.findByName('', ['kommune', 'postnummer']), []);
});

test('findByName: the exact key wins over the loose one ("Aarhus" does not also match a loose "Arhus")', async () => {
  const s = await loaded();
  const ex = s.DF.findByName('Aarhus', ['postnummer']).map((h) => h.label);
  assert.ok(ex.includes('8000 Aarhus C'), ex.join());
  // The genitive "s" is tried only when nothing matches with it: Horsens
  // stays Horsens, never "Horsen".
  same(s.DF.findByName('Horsens', ['kommune']).map((h) => h.name), ['Horsens']);
});

test('findByName: the selection, the storage and the URL stay untouched', async () => {
  const s = await loaded({ stored: { param: 'kommune', code: '0751' }, hash: '#/home?kommune=0751' });
  const before = { sel: plain(s.DF.getSelected()), hash: s.location.hash, writes: s.writes.length };
  s.DF.findByName('Roskilde', ['kommune', 'postnummer']);
  s.DF.findByName('Lyngby', ['kommune', 'postnummer']);
  same({ sel: plain(s.DF.getSelected()), hash: s.location.hash, writes: s.writes.length }, before);
  assert.strictEqual(s.fetched.length, 1, 'only the config');
});

/* ---------- the DAGI filter's own search shares the rules (decision 4) ---------- */

test('search(): the loose spelling, the aliases and the "kommune" suffix also work in the DAGI control', async () => {
  const s = await loaded();
  const kom = (q) => { const l = s.DF.search(q).find((x) => x.layer === 'kommune'); return l ? l.hits.map((h) => h.label) : []; };
  assert.ok(kom('Kobenhavn').includes('København'), 'loose');
  assert.ok(kom('Copenhagen').includes('København'), 'alias');
  assert.ok(kom('Kbh').includes('København'), 'alias');
  assert.ok(kom('Helsingor').includes('Helsingør'), 'loose');
  assert.ok(kom('Roskilde Kommune').includes('Roskilde'), 'suffix');
  // The genitive is dropped only when nothing matches with it: in the
  // control the landsdel "Københavns omegn" does, so it stays.
  const lds = s.DF.search('Københavns').find((x) => x.layer === 'landsdel');
  assert.ok(lds && lds.hits.some((h) => h.label === 'Københavns omegn'), 'the landsdel matches as typed');
  assert.ok(kom('Vejles').includes('Vejle'), 'genitive');
  // Unchanged: a word start, a code prefix, the landsdel and region layers.
  assert.ok(kom('Taarbæk').includes('Lyngby-Taarbæk'));
  const pn = s.DF.search('800').find((x) => x.layer === 'postnummer');
  assert.ok(pn && pn.hits.some((h) => h.code === '8000'));
  assert.ok(s.DF.search('Sjælland').some((x) => x.layer === 'region'));
});

/* ---------- HomeArea (home-area.js) ---------- */

test('parse: a name is anything with a letter; digits keep their states', async () => {
  const { HA } = load();
  same(HA.parse('Roskilde'), { state: 'name', code: 'Roskilde' });
  same(HA.parse(' Høje-Taastrup '), { state: 'name', code: 'Høje-Taastrup' });
  same(HA.parse('80a'), { state: 'name', code: '80a' });
  same(HA.parse('8000'), { state: 'ok', code: '8000' });
  same(HA.parse('80'), { state: 'short', code: '80' });
  same(HA.parse('80000'), { state: 'invalid', code: '80000' });
  same(HA.parse('--'), { state: 'invalid', code: '--' });
  assert.strictEqual(HA.parse('x'.repeat(60)).code.length, HA.MAX_LENGTH, 'cut at the field length');
  assert.strictEqual(HA.MAX_LENGTH, 40);
});

test('resolveName: a pick list has the whole name first ("Ry" before Rynkeby), then kommuner', async () => {
  const s = await loaded();
  const list = (q) => { const r = s.HA.resolveName(q, s.DF.findByName); assert.strictEqual(r.state, 'choices', q); return r.choices.map((c) => c.label); };
  assert.strictEqual(list('Ry')[0], '8680 Ry');
  for (const q of ['Rønne', 'Ronne']) assert.strictEqual(list(q)[0], '3700 Rønne', q);
  same(list('Lyngby'), ['Lyngby-Taarbæk', '2800 Kongens Lyngby'], 'no whole name: kommuner first');
});

test('resolveSel: an unknown code from the address is shown no longer than the field', async () => {
  const s = await loaded();
  const r = s.HA.resolveSel({ param: 'kommune', code: '9'.repeat(3000) }, s.DF.entryFor);
  assert.strictEqual(r.ok, false);
  assert.ok(r.message.length < 80, r.message.length + ' characters');
});

test('lookup "Roskilde": the kommune card with one kommune=0265 request and 4000 as a related link', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const r = await s.HA.lookup('Roskilde', d);
  assert.strictEqual(r.ok, true, r.message);
  same(asked, ['kommune=0265']);
  same([r.resolved.param, r.resolved.code, r.resolved.name], ['kommune', '0265', 'Roskilde']);
  assert.strictEqual(r.view.title, 'Roskilde (kommune)');
  assert.strictEqual(r.view.param, 'kommune');
  assert.strictEqual(r.view.relatedTitle, 'Postnumre named Roskilde:');
  same(r.view.related, [{ code: '4000', label: '4000 Roskilde', href: '#/home?postnr=4000' }]);
});

test('lookup: every kommune spelling opens its kommune with one request', async () => {
  const s = await loaded();
  for (const [q, want] of KOMMUNE_CASES) {
    if (want === 'Nordfyns') continue; // a word start, not the whole name: below
    const { d, asked } = deps(s);
    const r = await s.HA.lookup(q, d);
    assert.strictEqual(r.ok, true, q + ': ' + r.message);
    same(asked, ['kommune=' + KOMMUNE(want)], q);
  }
});

test('lookup "Aarhus" and "København": the same-named postnumre are the related links', async () => {
  const s = await loaded();
  const r = await s.HA.lookup('Aarhus', deps(s).d);
  const labels = r.view.related.map((c) => c.label);
  assert.ok(['8000 Aarhus C', '8200 Aarhus N', '8210 Aarhus V'].every((l) => labels.includes(l)), labels.join());
  assert.ok(labels.every((l) => /^\d{4} Aarhus /.test(l)), labels.join());
  const k = await s.HA.lookup('Kobenhavn', deps(s).d);
  assert.strictEqual(k.view.title, 'København (kommune)');
  assert.ok(k.view.related.some((c) => c.label === '1050–1473 København K'), k.view.related.map((c) => c.label).join());
});

test('lookup "Lyngby": a pick list of two, kommune first, and no request', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const r = await s.HA.lookup('Lyngby', d);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.state, 'choices');
  same(r.choices, [
    { param: 'kommune', code: '0173', label: 'Lyngby-Taarbæk', kind: 'kommune' },
    { param: 'postnr', code: '2800', label: '2800 Kongens Lyngby', kind: 'postnummer' },
  ]);
  assert.strictEqual(r.more, 0);
  assert.strictEqual(r.message, '2 matches for “Lyngby”: pick one');
  same(asked, []);
});

test('lookup: a pick list holds at most 8 rows, then "N more: type more letters"', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const r = await s.HA.lookup('Frede', d); // 5 kommuner (Frederiksberg, …) and 7 postnumre
  assert.strictEqual(r.state, 'choices');
  assert.strictEqual(r.choices.length, 8);
  assert.ok(r.more > 0);
  assert.strictEqual(r.total, 8 + r.more);
  assert.strictEqual(s.HA.moreText(r.more), r.more + ' more: type more letters');
  const kinds = r.choices.map((c) => c.kind);
  assert.ok(kinds.lastIndexOf('kommune') < kinds.indexOf('postnummer') || kinds.indexOf('postnummer') < 0, 'kommuner first');
  same(asked, []);
});

test('lookup: a single non-kommune hit opens it ("Kongens Lyngby" → 2800)', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const r = await s.HA.lookup('Kongens Lyngby', d);
  assert.strictEqual(r.ok, true);
  same(asked, ['postnr=2800']);
  assert.strictEqual(r.view.title, '2800 Kongens Lyngby');
  assert.strictEqual(r.view.param, 'postnr');
  same(r.view.related, []);
});

test('lookup "Xyz": "No kommune or postnummer named …" and no request', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const r = await s.HA.lookup('Xyz', d);
  same([r.ok, r.state, r.message], [false, 'none', 'No kommune or postnummer named “Xyz”']);
  same(asked, []);
  assert.strictEqual(s.fetched.length, 1, 'the config only');
});

test('lookupSel: a pick or a findKommune link is checked first; an unknown kommune sends nothing', async () => {
  const s = await loaded();
  const { d, asked } = deps(s);
  const k = await s.HA.lookupSel({ param: 'kommune', code: '0173' }, d);
  assert.strictEqual(k.ok, true);
  assert.strictEqual(k.view.title, 'Lyngby-Taarbæk (kommune)');
  const p = await s.HA.lookupSel({ param: 'postnr', code: '2800' }, d);
  assert.strictEqual(p.view.title, '2800 Kongens Lyngby');
  const u = await s.HA.lookupSel({ param: 'kommune', code: '9999' }, d);
  same([u.ok, u.state, u.message], [false, 'unknown', 'There is no kommune 9999']);
  const bad = await s.HA.lookupSel({ param: 'kommune', code: 'x"><img' }, d);
  assert.strictEqual(bad.state, 'unknown');
  same(asked, ['kommune=0173', 'postnr=2800']);
});

test('requestPath, links and share use kommune= for a kommune, postnr= otherwise', () => {
  const { HA } = load();
  assert.strictEqual(HA.requestPath('0265', 'kommune'), '/analytics/dagi-area?kommune=0265');
  assert.strictEqual(HA.requestPath('8000'), '/analytics/dagi-area?postnr=8000');
  same(HA.links('0265', 'kommune').map((l) => l.href), ['#/map?kommune=0265', '#/live?kommune=0265', '#/nodes?kommune=0265',
    '#/analytics?tab=dagi-areas&kommune=0265']);
  same(HA.shareSel('0265', 'kommune'), { param: 'kommune', code: '0265' });
});

test('share: a kommune card copies /p?kommune=0265', async () => {
  const s = await loaded();
  const r = await s.HA.lookup('Roskilde', deps(s).d);
  const url = s.win.AreaShare.copyURL(s.HA.shareSel(r.view.code, r.view.param));
  assert.strictEqual(url, 'https://mesh.example/p?kommune=0265');
});

test('hash: findKommune is Home\'s own param; postnr wins; one at a time', () => {
  const { HA } = load();
  same(HA.hashSel('#/home?findKommune=0265'), { param: 'kommune', code: '0265' });
  same(HA.hashSel('#/home?postnr=8000'), { param: 'postnr', code: '8000' });
  same(HA.hashSel('#/home?postnr=8000&findKommune=0265'), { param: 'postnr', code: '8000' });
  assert.strictEqual(HA.hashSel('#/home'), null);
  assert.strictEqual(HA.hashSel('#/home?kommune=0265'), null, 'the site-wide DAGI param is not a lookup');
  assert.strictEqual(HA.hashWith('#/home?postnr=8000', { param: 'kommune', code: '0265' }), '#/home?findKommune=0265');
  assert.strictEqual(HA.hashWith('#/home?findKommune=0265', '4000'), '#/home?postnr=4000');
  assert.strictEqual(HA.hashWith('#/home?findKommune=0265&kommune=0751', ''), '#/home?kommune=0751');
});

test('the DAGI filter ignores findKommune: a cold #/home?findKommune= link selects nothing', async () => {
  const s = load({ hash: '#/home?findKommune=0265' });
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  await s.DF.enabled();
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.location.hash, '#/home?findKommune=0265', 'the param stays in the address');
  same(s.writes.filter((k) => k === 'meshcore-dagi-filter'), []);
});

/* ---------- wording (owner decision 2) ---------- */

test('wording: the label and placeholder name both, English sentences with postnummer and kommune as names', () => {
  const { HA } = load();
  assert.strictEqual(HA.TEXT.label, 'Postnummer or kommune');
  assert.strictEqual(HA.TEXT.placeholder, 'e.g. 8000 or Roskilde');
  assert.strictEqual(HA.message({ state: 'empty' }), 'Enter a postnummer (4 digits) or a kommune name');
  assert.strictEqual(HA.lookingUp({ param: 'kommune', label: 'Roskilde (kommune)' }), 'Looking up Roskilde (kommune)…');
  assert.strictEqual(HA.lookingUp({ param: 'kommune', code: '0265' }), 'Looking up kommune 0265…');
  assert.strictEqual(HA.lookingUp('8000'), 'Looking up postnummer 8000…');
});

test('preview while typing: the area a name opens, or the number of matches, with no request', async () => {
  const s = await loaded();
  const p = (q) => s.HA.preview(q, s.DF.entryFor, s.DF.findByName);
  assert.strictEqual(p('Roskilde'), 'Roskilde (kommune)');
  assert.strictEqual(p('Lyngby'), '2 matches');
  assert.strictEqual(p('Xyz'), '');
  assert.strictEqual(p('8000'), '8000 Aarhus C');
  assert.strictEqual(s.HA.preview('Roskilde', s.DF.entryFor), '', 'no findByName, no name preview');
  assert.strictEqual(s.fetched.length, 1);
});

/* ---------- performance: under 2 ms per keystroke ---------- */

test('perf: the per-keystroke work (preview over the full config) stays under 2 ms (median and p95 of 200)', async () => {
  const s = await loaded();
  const words = ['R', 'Ro', 'Ros', 'Rosk', 'Roskilde', 'Kobenhavn', 'Københavns Kommune', 'Lyngby', 'Hoje Taastrup', 'Xyz'];
  for (let i = 0; i < 50; i++) words.forEach((w) => s.HA.preview(w, s.DF.entryFor, s.DF.findByName)); // warm up
  const times = [];
  for (let i = 0; i < 200; i++) {
    const w = words[i % words.length];
    const t0 = process.hrtime.bigint();
    s.HA.preview(w, s.DF.entryFor, s.DF.findByName);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const med = times[100], p95 = times[189];
  console.log(`    preview over ${CONFIG.layers[0].areas.length + CONFIG.layers[3].areas.length} names: median ${med.toFixed(3)} ms, p95 ${p95.toFixed(3)} ms, max ${times[199].toFixed(3)} ms`);
  assert.ok(med < 2, 'median ' + med);
  assert.ok(p95 < 2, 'p95 ' + p95);
});

/* ---------- run ---------- */

(async () => {
  console.log('\n=== #1326 M2: Find your area by kommune or town name ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}: ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
