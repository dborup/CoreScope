#!/usr/bin/env node
/**
 * Unit (#1872): an analytics table that is drawn again after the tab's first
 * render carries its .analytics-table-scroll box in its own markup.
 *
 * renderTab (public/analytics.js) wraps every .analytics-table in that box
 * once, one frame after a tab render. A filter, sort, toggle, window switch
 * or 60 s refresh that redraws a table without renderTab lost the box, and a
 * wide table then widened the whole page on a phone (Hash Stats › Multi-Byte
 * Adopters: 480 px at 375; since #2052 Nodes by hash size).
 *
 * 1. vm on the real roles.js and analytics.js: the Nodes by hash size frame
 *    (which its filter, matrix and sort clicks keep) has #hashNodesTable and
 *    its matrix #hashNodeMatrix as direct children of a box.
 * 2. The markup of every .analytics-table in analytics.js and
 *    advert-interval-analytics.js: the table is the direct child of an
 *    .analytics-table-scroll (or .table-fluid-wrap) box, unless it is on the
 *    reviewed list below of tables that only a tab render draws, which
 *    renderTab wraps. A new table that a click or a timer redraws must bring
 *    its own box; a stale list entry fails too. This also covers the tables
 *    the E2E suite cannot reach with fixture data: Roles (60 s refresh),
 *    Areas (sort and Show all) and My Repeaters (star toggle).
 *
 * Usage: node test-issue-1872-analytics-scroll-box.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

console.log('\n=== #1872 analytics tables carry their scroll box ===');

test('Nodes by hash size (#2052, the adopters table before it): #hashNodesTable and #hashNodeMatrix are each the direct child of .analytics-table-scroll', () => {
  const ctx = {
    window: { safeCollator: () => new Intl.Collator('en') }, registerPage() {}, navigator: { languages: ['en'] }, Intl,
    document: { readyState: 'loading', addEventListener() {}, getElementById() { return null; } },
    fetch: () => new Promise(() => {}), console, URLSearchParams,
    setInterval() { return 0; }, clearInterval() {}, setTimeout() { return 0; }, clearTimeout() {},
  };
  vm.createContext(ctx);
  vm.runInContext(read('public/roles.js'), ctx);
  vm.runInContext(read('public/analytics.js'), ctx);
  const view = ctx.window._analyticsHashNodeView;
  assert.equal(typeof (view && view.sectionHtml), 'function');
  // The frame its filter, matrix and sort clicks keep: they redraw rows and
  // counts inside it, never the boxes.
  const html = view.sectionHtml({ hs: 'all', role: 'all', ev: 'all', sort: 'name', dir: 'asc' }, true);
  for (const id of ['hashNodesTable', 'hashNodeMatrix']) {
    const re = new RegExp('<div class="analytics-table-scroll"><table class="analytics-table[^"]*" id="' + id + '"');
    assert.match(html, re);
    const open = html.search(re);
    const close = html.indexOf('</table>', open);
    assert.equal(html.slice(close, close + '</table></div>'.length), '</table></div>', id + ': the box closes right after the table');
  }
});

// Tables that only a tab render draws (renderTab wraps them), keyed by
// file and their header texts (or id). Each with where it is drawn.
const TAB_RENDER_ONLY = {
  'public/analytics.js': {
    'Type|Packets|Avg SNR|Min|Max|Distribution': 'RF › SNR by payload type',
    'Node A|Node B|Co-appearances': 'Topology › pair table',
    'Node|Observers|Hop Distances': 'Topology › cross-observer',
    '#channelsTable': 'Channels: a sort rewrites only the tbody, the <table> stays in its box',
    'Hop|Node|Bytes|Appearances': 'Hash Stats › Top Path Hops',
    'Node|Role|Current Hash|Sizes Seen': 'Hash Issues › inconsistent hash sizes',
    '#|Route|Occurrences|% of paths|Frequency': 'Route Patterns (×4, one builder); the self-loop toggle only hides rows',
    'Node|Role|Packets|Direct SNR|Direct observers|Via relay|Last Heard': 'Nodes › My Claimed Nodes',
    '#|Node|Role|Total Packets|Packets Today|Analytics': 'Nodes › Most Active',
    '#|Node|Role|Direct SNR|Direct observers|Analytics': 'Nodes › Best Signal',
    '#|Node|Role|Direct observers|Via relay|Direct SNR|Analytics': 'Nodes › Most Observed',
    'Node|Role|Last Heard|Packets Today|Analytics': 'Nodes › Recently Active',
    'Region|Messages|% of Scoped': 'Scopes › Region Breakdown, part of the static frame; only its tbody is redrawn',
    'Time|Path (path[0] first)|Heard By (SNR / RSSI)|Shared Position': 'Wardriving sender drill-down: inside a cell of the Sessions table, which has its own box',
  },
  'public/advert-interval-analytics.js': {
    "' + keyLabel + '|Nodes|Flood intervals|Zero-hop intervals|Zero-hop not observed": 'Advert Intervals by role / region; Refresh goes through renderTab',
    'Node|Role|Class|Median gap|Why|Regions': 'Advert Intervals outliers; Refresh goes through renderTab',
  },
};

// Every .analytics-table opening tag in a file: whether its own markup puts
// it directly inside a scroll box, and its key.
function inventory(src) {
  const out = [];
  const re = /<table\b[^>]*class="[^"]*\banalytics-table\b[^"]*"[^>]*>/g;
  let m;
  while ((m = re.exec(src))) {
    const before = src.slice(Math.max(0, m.index - 120), m.index);
    const boxed = /<div class="(?:analytics-table-scroll|table-fluid-wrap)"[^>]*>$/.test(before);
    const end = src.indexOf('</thead>', m.index);
    const head = end > 0 ? src.slice(m.index, end) : '';
    const id = (m[0].match(/\bid="([^"]+)"/) || [])[1];
    const key = id ? '#' + id : Array.from(head.matchAll(/<th\b[^>]*>([^<]*)/g)).map((x) => x[1].trim()).join('|');
    out.push({ line: src.slice(0, m.index).split('\n').length, boxed, key });
  }
  return out;
}

for (const file of Object.keys(TAB_RENDER_ONLY)) {
  const list = TAB_RENDER_ONLY[file];
  const tables = inventory(read(file));

  test(file + ': every .analytics-table outside the tab-render-only list has its own scroll box', () => {
    const missing = tables.filter((t) => !t.boxed && !Object.prototype.hasOwnProperty.call(list, t.key))
      .map((t) => file + ':' + t.line + ' ' + JSON.stringify(t.key));
    assert.deepEqual(missing, [], 'tables without a scroll box in their markup');
  });

  test(file + ': every tab-render-only entry still names an unboxed table', () => {
    const unboxed = new Set(tables.filter((t) => !t.boxed).map((t) => t.key));
    assert.deepEqual(Object.keys(list).filter((k) => !unboxed.has(k)), [], 'stale entries');
  });
}

test('public/analytics.js: the tables redrawn after the first render are boxed (Roles, Areas, My Repeaters, Clock Health, Scopes, Foreign traffic, Wardriving, collisions, Nodes by hash size)', () => {
  const byKey = new Map();
  inventory(read('public/analytics.js')).forEach((t) => byKey.set(t.key, (byKey.get(t.key) || []).concat(t)));
  const want = [
    '#hashNodesTable', '#hashNodeMatrix', '#my-repeaters-table', 'Link|Affinity|Packets|Avg SNR', '#clock-health-table', '#rolesTable',
    'Node|Role|Last Seen', 'Channel|Messages|Scoped|Unscoped|Unknown|Regions Used',
    'Repeater|# Regions|Regions', 'Repeater|Role|Relays (24h)|Last Seen',
    'Node|Role|Lat, Lon|First Seen|Last Seen',
  ];
  const notBoxed = want.filter((k) => !(byKey.get(k) || []).length || byKey.get(k).some((t) => !t.boxed));
  assert.deepEqual(notBoxed, [], 'missing or unboxed');
  // Keys built at run time (collision risk, areas, wardriving lists) have
  // no static header text; check them by their opening markup.
  const src = read('public/analytics.js');
  [
    '<div class="analytics-table-scroll"><table class="analytics-table collision-risk-table"',
    '<div class="analytics-table-scroll"><table class="analytics-table"><thead><tr>\' + areasTheadHtml(',
    '<div class="analytics-table-scroll"><table class="data-table analytics-table" data-wd-cols="8">',
    '<div class="analytics-table-scroll"><table class="data-table analytics-table" data-wd-cols="3">',
  ].forEach((s) => assert.ok(src.includes(s), 'missing: ' + s));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
