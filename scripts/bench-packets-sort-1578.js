#!/usr/bin/env node
// #1578 benchmark: the Packets page's live re-sort of grouped rows
// (resortGroupedPackets in public/packets.js) on 30,000 rows, with the
// real file loaded in a vm sandbox. Rows have second-resolution `latest`
// values over about one hour (about 8 rows per second), so most rows tie.
//
//   node scripts/bench-packets-sort-1578.js [path/to/packets.js]
//
// Prints the median of RUNS sorts per case: the sort column the page uses
// by default (time, desc) and none, each on rows in nearly the server's
// order (one new live row put first, as the WebSocket handler does) and on
// rows in random order.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PACKETS_JS = process.argv[2] || path.join(ROOT, 'public/packets.js');
const ROWS = 30000;
const RUNS = 21;

function sandbox() {
  const el = () => ({ style: {}, classList: { add() {}, remove() {}, contains: () => false },
    appendChild() {}, setAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const ctx = {
    console, Date, Math, JSON, Map, Set, Promise, URLSearchParams,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: '' }, history: { replaceState() {} }, CustomEvent: class {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    document: { readyState: 'complete', createElement: el, head: el(), body: el(),
      getElementById: () => null, addEventListener() {}, removeEventListener() {},
      querySelectorAll: () => [], querySelector: () => null },
    registerPage() {},
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const load = f => vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  for (const f of ['payload-labels.js', 'link-margin.js', 'roles.js', 'app.js', 'packet-helpers.js', 'table-sort.js']) {
    load(path.join(ROOT, 'public', f));
  }
  load(PACKETS_JS);
  return ctx._packetsTestAPI;
}

// A deterministic PRNG, so every run sorts the same rows.
function rng(seed) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function makeRows() {
  const r = rng(1578);
  const base = Date.parse('2026-12-23T10:00:00Z');
  const rows = [];
  for (let i = 0; i < ROWS; i++) {
    // Unique (the order is read back by hash), and not in id order.
    let hash = '';
    for (let k = 0; k < 8; k++) hash += Math.floor(r() * 16).toString(16);
    hash += i.toString(16).padStart(8, '0');
    // Transmission ids follow the first reception, as the ingestor inserts
    // them; the newest reception comes 0-60 s later.
    const first = base + Math.floor(i * 3600 / ROWS) * 1000;
    const latest = new Date(first + Math.floor(r() * 61) * 1000).toISOString();
    rows.push({ id: i + 1, hash, latest, first_seen: new Date(first).toISOString() });
  }
  return rows;
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

const api = sandbox();
const rows = makeRows();
// Nearly the server's order: sorted once by the page itself, then a new
// row put first, as the WebSocket handler does before it re-sorts.
api._setSortState(null, 'desc');
api._setPackets(rows.slice());
api.resortGroupedPackets();
const settledHashes = api._packetHashes();
const byHash = new Map(rows.map(p => [p.hash, p]));
const settled = settledHashes.map(h => byHash.get(h));
const newest = { id: ROWS + 1, hash: '0000000000000000', latest: settled[0].latest, first_seen: settled[0].latest };
const nearly = () => [newest].concat(settled);
const shuffled = (() => {
  const r = rng(42);
  const a = rows.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return () => a.slice();
})();

console.log(`file: ${path.relative(ROOT, PACKETS_JS)}  rows: ${ROWS}  runs: ${RUNS}  node ${process.version}`);
for (const [column, label] of [['time', 'time desc (default)'], [null, 'no column']]) {
  for (const [input, make] of [['nearly sorted + 1 new row', nearly], ['random order', shuffled]]) {
    const times = [];
    for (let i = 0; i < RUNS; i++) {
      api._setSortState(column, 'desc');
      api._setPackets(make());
      const t0 = process.hrtime.bigint();
      api.resortGroupedPackets();
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    console.log(`${label.padEnd(20)} ${input.padEnd(26)} median ${median(times).toFixed(2)} ms`);
  }
}
