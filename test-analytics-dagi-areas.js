/**
 * Unit tests for public/analytics-dagi-areas.js (#1002 M1), the Analytics
 * › Areas (DAGI) overview of one area.
 *
 * The real file runs in a vm sandbox (tests/fake-dom.js). DagiFilter and
 * fetch are fakes; the API answers are in GET /api/analytics/dagi-area's
 * shape (curled from a local server, synthetic numbers).
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function answer(over) {
  return Object.assign({
    layer: 'kommune', param: 'kommune', generatedAt: '2026-11-28T10:00:00Z', windowFrom: '2026-11-27T10:00:00Z', windowTo: '2026-11-28T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit', region: { code: '1082', name: 'Region Midtjylland' },
    row: { code: '0751', name: 'Aarhus', areaKm2: 468.9, nodes: 87, repeaters: 71, rooms: 9, companions: 5, sensors: 2, otherRoles: 0,
      active: 64, degraded: 15, silent: 8, new7d: 3, observers: 12, heard: 14233, relayed: 9001, avgHopsHeard: 4.24, avgHopsRelayed: 3.96, repeatersPer100Km2: 15.14 },
    heardPerHour: Array.from({ length: 24 }, (_, i) => i * 10), relayedPerHour: Array.from({ length: 24 }, () => 5),
    busiestRepeaters: [{ publicKey: 'ab'.repeat(32), name: 'AAR-Rptr-01', relayed: 1204, passedOn: 1100 }],
    totals: { nodes: 2500, unpositioned: 3, outsideDenmark: 2 },
  }, over || {});
}

// A world: the module, a container, a fake DagiFilter and a fetch log.
function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  const calls = [];
  let readyResolve;
  const readyP = opts.readyLater ? new Promise((r) => { readyResolve = r; }) : Promise.resolve();
  const entry = opts.entry === undefined ? { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' } : opts.entry;
  const dagi = {
    enabled: () => Promise.resolve(opts.enabled !== false),
    ready: () => readyP,
    selectedEntry: () => (opts.readyLater && !world.readyDone ? null : entry),
    queryString: () => (entry && (!opts.readyLater || world.readyDone) ? '&' + entry.param + '=' + entry.code : ''),
    creditElement: () => { const c = doc.createElement('div'); c.className = 'dagi-credit'; c.textContent = 'DAGI credit'; return c; },
    compareNames: (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  };
  const pending = [];
  const cmpCalls = [];
  const fetch = (url) => {
    // The M2 comparison under the card (test-analytics-dagi-areas-compare.js)
    // has its own request; these tests are about the overview's.
    if (/\/dagi-areas\?/.test(url)) {
      cmpCalls.push(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ layer: 'kommune', param: 'kommune', rows: [], totals: {} }) });
    }
    calls.push(url);
    return new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
  };
  // roles.js mountConfigAction in miniature: the config is settled (badges
  // on, or off with badgesOff) unless opts.lateConfig holds it until
  // world.configArrives(); a late config sets MC_NODE_BADGES then.
  const win = {};
  let settled = !opts.lateConfig, arrive;
  const ready = new Promise((r) => { arrive = r; });
  if (settled) win.MC_NODE_BADGES = !opts.badgesOff;
  win.mountConfigAction = function (row, testid, build) {
    function append() {
      if (row.children.some((c) => c.getAttribute('data-testid') === testid)) return null;
      const a = build();
      if (a) row.appendChild(a);
      return a || null;
    }
    return settled ? Promise.resolve(append()) : ready.then(append);
  };
  const w = loadPublic('analytics-dagi-areas.js', { document: doc, AbortController, window: win });
  const box = doc.createElement('div');
  world.readyDone = false;
  return {
    mod: w.AnalyticsDagiAreas, doc, box, calls, cmpCalls, pending, dagi,
    render() { return this.mod.render(box, { doc, dagi, fetch }); },
    ready() { world.readyDone = true; readyResolve(); },
    configArrives(badgesOn) { win.MC_NODE_BADGES = badgesOn; settled = true; arrive(); },
    reply(i, body, status) {
      const p = pending[i];
      p.resolve({ ok: !status || status < 400, status: status || 200, json: () => Promise.resolve(body) });
    },
    text() { return box.textContent; },
    find(cls) { return box.find(cls); },
    stat(key) {
      const card = box.all().find((e) => e.getAttribute('data-stat') === key);
      return card ? card.children.map((c) => c.textContent) : null;
    },
  };
}

async function settle() { for (let i = 0; i < 6; i++) await flush(); }

test('no request before DagiFilter.ready(); then exactly one with the checked code', async () => {
  const w = world({ readyLater: true });
  w.render();
  await settle();
  assert.deepStrictEqual(w.calls, [], 'a request before ready()');
  assert.ok(w.text().includes('Loading'), w.text());
  w.ready();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-area?kommune=0751']);
});

test('the filter note is always shown above the card', async () => {
  const w = world();
  w.render();
  await settle();
  assert.strictEqual(w.find('analytics-dagi-note')[0].textContent, w.mod._test.FILTER_NOTE);
  assert.ok(/Region and time-window filters do not apply/.test(w.mod._test.FILTER_NOTE));
});

test('no selection: a prompt, the credit, and no request', async () => {
  const w = world({ entry: null });
  w.render(); // not awaited: a wrong request would leave it pending
  await settle();
  assert.deepStrictEqual(w.calls, []);
  assert.strictEqual(w.find('analytics-dagi-prompt')[0].textContent, w.mod._test.PROMPT);
  assert.strictEqual(w.find('dagi-credit').length, 1);
});

test('DAGI off: says so and sends nothing', async () => {
  const w = world({ enabled: false });
  w.render();
  await settle();
  assert.deepStrictEqual(w.calls, []);
  assert.ok(w.text().includes('off on this server'), w.text());
});

test('the card: title, meta, every number, quiet = degraded + silent', async () => {
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, answer());
  await done;
  assert.strictEqual(w.find('analytics-dagi-title')[0].textContent, 'Aarhus');
  assert.strictEqual(w.find('analytics-dagi-meta')[0].textContent, 'Kommune 0751 · Region Midtjylland · 469 km²');
  assert.deepStrictEqual(w.stat('nodes'), ['87', 'Nodes']);
  assert.deepStrictEqual(w.stat('repeaters'), ['71', 'Repeaters']);
  assert.deepStrictEqual(w.stat('quiet'), ['23', 'Quiet', '15 degraded · 8 silent']);
  assert.deepStrictEqual(w.stat('new'), ['3', 'New (7 days)']);
  assert.deepStrictEqual(w.stat('density'), ['15.14', 'Repeaters / 100 km²'], 'two decimals (#1002 M2, owner 2026-11-30)');
  assert.deepStrictEqual(w.stat('hops-heard').slice(0, 2), ['4.2', 'Avg hops, heard']);
  assert.deepStrictEqual(w.stat('hops-relayed').slice(0, 2), ['4.0', 'Avg hops, relayed']);
  assert.deepStrictEqual(w.stat('heard'), ['14,233', 'Packets heard (24 h)', '593.0 per hour']);
  assert.strictEqual(w.stat('other'), null, 'no Other card when there are none');
  assert.strictEqual(w.find('dagi-credit').length, 1);
  const a = w.find('analytics-dagi-busiest-name')[0];
  assert.strictEqual(a.textContent, 'AAR-Rptr-01');
  assert.strictEqual(a.href, '#/nodes/' + 'ab'.repeat(32));
  const rank = w.find('analytics-dagi-busiest-rank');
  assert.strictEqual(rank.length, 1);
  assert.strictEqual(rank[0].textContent, '1.', 'a visible rank: the flex li draws no list marker');
  assert.strictEqual(rank[0].getAttribute('aria-hidden'), 'true');
  // #1782: the number is passedOn, and the heading and note say what counts.
  assert.strictEqual(w.find('analytics-dagi-busiest-count')[0].textContent, '1,100 passed on', 'labelled as on Home and in the Digest (review F5)');
  const busy = w.find('analytics-dagi-busiest')[0];
  assert.strictEqual(busy.all().find((e) => e.tagName === 'H4').textContent, 'Repeaters by packets passed on (24 h)');
  assert.strictEqual(w.find('analytics-dagi-busiest-note')[0].textContent, w.mod._test.BUSIEST_NOTE);
  assert.strictEqual(w.mod._test.BUSIEST_NOTE, 'Only packets another repeater carried on count. Only routes that reached an observer are seen.');
  assert.ok(!/15 minutes/.test(w.mod._test.BUSIEST_PENDING) && /loaded its data/.test(w.mod._test.BUSIEST_PENDING), w.mod._test.BUSIEST_PENDING);
});

test('#1782: before the first traffic count the list says so, never the old measure', async () => {
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, answer({ busiestRepeaters: [], busiestPending: true }));
  await done;
  assert.strictEqual(w.find('analytics-dagi-busiest-list').length, 0);
  assert.strictEqual(w.find('analytics-dagi-busiest-empty')[0].textContent, w.mod._test.BUSIEST_PENDING);
  assert.ok(!w.text().includes('No repeater in this area'), w.text());
});

test('nulls read as a dash: no density (Christiansø), no hops', async () => {
  const w = world();
  const done = w.render();
  await settle();
  const r = answer().row;
  w.reply(0, answer({ row: Object.assign({}, r, { repeatersPer100Km2: null, avgHopsHeard: null, avgHopsRelayed: null, outsideKommune: true }) }));
  await done;
  assert.strictEqual(w.stat('density')[0], '—');
  assert.strictEqual(w.stat('hops-heard')[0], '—');
  assert.ok(w.find('analytics-dagi-meta')[0].textContent.startsWith('Outside the kommune division'));
});

test('names are text, never markup', async () => {
  const w = world({ entry: { layer: 'kommune', param: 'kommune', code: '0751', name: '<b>x</b>', label: '<img src=x onerror=alert(1)>', title: 'Kommune' } });
  const done = w.render();
  await settle();
  w.reply(0, answer({ busiestRepeaters: [{ publicKey: 'x"><script>', name: '<script>alert(1)</script>', relayed: 1 }] }));
  await done;
  const tags = w.box.all().map((e) => e.tagName);
  assert.ok(!tags.includes('IMG') && !tags.includes('SCRIPT') && !tags.includes('B'), tags.join(','));
  assert.strictEqual(w.find('analytics-dagi-title')[0].textContent, '<img src=x onerror=alert(1)>');
  assert.strictEqual(w.find('analytics-dagi-busiest-name')[0].href, '#/nodes/x%22%3E%3Cscript%3E');
});

test('#1042 M3: the card links to the area\'s 7-day Network Digest', async () => {
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, answer());
  await done;
  const links = w.find('analytics-dagi-digest-link');
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].tagName, 'A');
  assert.strictEqual(links[0].textContent, 'Digest for this area →');
  assert.strictEqual(links[0].href, '#/tools/network-digest?window=7d&kommune=0751');
  // A street-postcode group: the entry's param and its group key, encoded.
  const g = world({ entry: { layer: 'postnummer', param: 'postnr', code: '1050&x=1', name: 'København K', label: '1050–1473 København K', title: 'Postnr' } });
  const gDone = g.render();
  await settle();
  g.reply(0, answer({ layer: 'postnummer', param: 'postnr' }));
  await gDone;
  assert.strictEqual(g.find('analytics-dagi-digest-link')[0].href, '#/tools/network-digest?window=7d&postnr=1050%26x%3D1');
});

test('#1844: the card links to the badges of exactly this area (Tools › Badges, area=<param>:<code>)', async () => {
  const w = world({ entry: { layer: 'kommune', param: 'kommune', code: '0630', name: 'Århus & Co', label: 'Århus & Co', title: 'Kommune' } });
  const done = w.render();
  await settle();
  w.reply(0, answer());
  await done;
  const links = w.find('analytics-dagi-badges-link');
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].tagName, 'A');
  assert.strictEqual(links[0].textContent, 'Badges in this area →');
  assert.strictEqual(links[0].href, '#/tools/badges?area=kommune:0630', 'the layer\'s param and code, never the name');
  // The other layers that hold badges, by their own param.
  for (const e of [{ layer: 'region', param: 'dkregion', code: '1083', name: 'Region Syddanmark' }, { layer: 'landsdel', param: 'landsdel', code: '218549', name: 'Landsdel Sydjylland' }]) {
    const x = world({ entry: Object.assign({ label: e.name, title: 'X' }, e) });
    const xDone = x.render();
    await settle();
    x.reply(0, answer({ layer: e.layer, param: e.param }));
    await xDone;
    assert.strictEqual(x.find('analytics-dagi-badges-link')[0].href, '#/tools/badges?area=' + e.param + ':' + e.code, e.layer);
  }
  // A postnummer never holds a badge: no link to an empty page (also not
  // for a street-postcode group).
  for (const e of [{ layer: 'postnummer', param: 'postnr', code: '7100', name: 'Vejle', label: '7100 Vejle', title: 'Postnr' },
    { layer: 'postnummer', param: 'postnr', code: '1050', name: 'København K', label: '1050–1473 København K', title: 'Postnr' }]) {
    const p = world({ entry: e });
    const pDone = p.render();
    await settle();
    p.reply(0, answer({ layer: 'postnummer', param: 'postnr' }));
    await pDone;
    assert.strictEqual(p.find('analytics-dagi-badges-link').length, 0, e.label);
    assert.strictEqual(p.find('analytics-dagi-digest-link').length, 1, 'the digest link stays');
  }
  // Badges off in the client config: no link to a page that says so.
  const off = world({ badgesOff: true });
  const offDone = off.render();
  await settle();
  off.reply(0, answer());
  await offDone;
  assert.strictEqual(off.find('analytics-dagi-badges-link').length, 0);
});

test('#1951: the badges link waits for the client config: never drawn while it is late, never with badges off', async () => {
  for (const on of [true, false]) {
    const w = world({ lateConfig: true });
    const done = w.render();
    await settle();
    w.reply(0, answer());
    await done;
    await settle();
    assert.strictEqual(w.find('analytics-dagi-badges-link').length, 0, 'drawn before the config has arrived');
    w.configArrives(on);
    await settle();
    assert.strictEqual(w.find('analytics-dagi-badges-link').length, on ? 1 : 0, 'config says badges ' + (on ? 'on' : 'off'));
  }
  // A config that settled without the key (could not be read): no link.
  const unknown = world({ lateConfig: true });
  const uDone = unknown.render();
  await settle();
  unknown.reply(0, answer());
  await uDone;
  unknown.configArrives(undefined);
  await settle();
  assert.strictEqual(unknown.find('analytics-dagi-badges-link').length, 0);
});

test('no busiest repeaters: says so', async () => {
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, answer({ busiestRepeaters: [] }));
  await done;
  assert.strictEqual(w.find('analytics-dagi-busiest-list').length, 0);
  assert.ok(w.text().includes('No repeater in this area had a packet passed on by another repeater'), w.text());
});

test('notices: unpositioned and outside counts, no coastal note (postnumre are land-only since #1032), partial window', () => {
  const raw = world().mod._test.notices;
  const n = (a) => JSON.parse(JSON.stringify(raw(a))); // vm-realm arrays as plain data
  assert.deepStrictEqual(n({ totals: { unpositioned: 1, outsideDenmark: 1 } }), [
    '1 node has no position, so no area includes it.', '1 node is outside Denmark (abroad or at sea) and in no area.']);
  assert.deepStrictEqual(n({ totals: { unpositioned: 1200, outsideDenmark: 0 } }), ['1,200 nodes have no position, so no area includes them.']);
  assert.strictEqual(n({ totals: {} }).length, 0, 'no note at all (no coastal note: postnummer areas are land since #1032)');
  assert.ok(/holds 6.0 h of traffic/.test(n({ totals: {}, partialWindow: true, coveredHours: 6 })[0]));
});

test('per hour divides by the covered hours (a partial window)', async () => {
  const t = world().mod._test;
  assert.strictEqual(t.perHour(120, 6), 20);
  assert.strictEqual(t.perHour(5, 0), null);
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, answer({ partialWindow: true, coveredHours: 6, row: Object.assign({}, answer().row, { heard: 120 }) }));
  await done;
  assert.strictEqual(w.stat('heard')[2], '20.0 per hour');
});

test('sparkline: oldest left, scaled to the largest hour, flat when empty', () => {
  const sp = world().mod._test.sparkPoints;
  assert.strictEqual(sp([0, 5, 10], 240, 40), '0,38 120,20 240,2');
  assert.strictEqual(sp([0, 0], 240, 40), '0,38 240,38');
});

test('meta for a street-postcode group and a postnummer', () => {
  const m = world().mod._test.areaMeta;
  assert.strictEqual(m({ layer: 'postnummer', title: 'Postnr', code: '1050' }, { row: { group: true, areaKm2: 2.15 } }), 'Postnr (street postcodes) · 2.1 km²');
  assert.strictEqual(m({ layer: 'postnummer', title: 'Postnr', code: '8000' }, { row: { code: '8000', areaKm2: 115.2 } }), 'Postnr · 115 km²');
});

test('an older answer never replaces a newer render; leave() drops the one in flight', async () => {
  const w = world();
  w.render();
  await settle();
  const second = w.render();
  await settle();
  assert.strictEqual(w.calls.length, 2);
  w.reply(1, answer({ row: Object.assign({}, answer().row, { nodes: 2 }) }));
  await second;
  w.reply(0, answer({ row: Object.assign({}, answer().row, { nodes: 1 }) }));
  await settle();
  assert.deepStrictEqual(w.stat('nodes'), ['2', 'Nodes']);
  const third = w.render();
  await settle();
  w.mod.leave();
  w.reply(2, answer());
  await third;
  assert.ok(w.text().includes('Loading'), 'an answer after leave() was drawn');
});

test('a failed request shows an error, not a card', async () => {
  const w = world();
  const done = w.render();
  await settle();
  w.reply(0, { error: 'x' }, 500);
  await done;
  assert.strictEqual(w.find('analytics-dagi-card').length, 0);
  assert.strictEqual(w.find('analytics-dagi-error').length, 1);
});

// A test awaiting a promise that never settles would end the process with
// exit code 0 and no summary: count the finished ones.
let finished = 0;
process.on('exit', (code) => {
  if (code === 0 && finished !== queue.length) {
    console.error(`only ${finished} of ${queue.length} tests finished`);
    process.exitCode = 1;
  }
});
(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    finished++;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
