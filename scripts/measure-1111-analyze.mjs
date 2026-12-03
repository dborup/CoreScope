#!/usr/bin/env node
// #1111 M0 measurement: offline analysis of the NDJSON written by
// measure-1111-fetch.mjs. Applies the plan's long-hop classifier and prints
// JSON with the numbers used in the M0 report.
//
// Classifier (plan, issue #1111 M1):
//   - flood only: transmission route_type 0 or 1 (firmware Packet.h
//     ROUTE_TYPE_TRANSPORT_FLOOD=0, ROUTE_TYPE_FLOOD=1);
//   - adjacent path hops only (path[i], path[i+1]); no gap bridging;
//   - each hop prefix >= 2 bytes (4 hex chars; firmware path_length bits 6-7);
//   - each hop resolves UNIQUELY: exactly one known key starts with the
//     prefix. "Known keys" = every node pubkey of any role, with or without
//     a position, plus every observer id;
//   - the unique match must be a repeater/room (canAppearInPath) with a
//     position;
//   - optional last hop -> observer edge (observer position from its node
//     row, else from the observers row).
// Variants (for the noise numbers):
//   uniq=pathcap   : uniqueness only against repeaters/rooms (the server's
//                    prefixMap scope, buildPrefixMap/canAppearInPath)
//   uniq=positioned: uniqueness only against positioned repeaters/rooms
//                    (the trawl's fake-330-km bug)
//   bridge         : skip unresolved hops and join the rest (what
//                    computeDistancesForTx does today)
//
// Usage: node scripts/measure-1111-analyze.mjs <dataDir> [variant] > out.json
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dataDir = process.argv[2];
const variant = process.argv[3] || 'plan';
const LONG_KM = 150, LONG2_KM = 300;

const nodes = JSON.parse(fs.readFileSync(path.join(dataDir, 'nodes.json')));
const observers = JSON.parse(fs.readFileSync(path.join(dataDir, 'observers.json')));

const isPathCap = (role) => {
  const r = String(role || '').toLowerCase();
  return r.includes('repeater') || r.includes('room_server') || r === 'room';
};
const hasPos = (lat, lon) => lat != null && lon != null && !(lat === 0 && lon === 0);

const byPk = new Map();
for (const n of nodes) byPk.set(n.public_key.toLowerCase(), n);

// Key universe for the uniqueness check.
let keys;
if (variant === 'pathcap') keys = nodes.filter((n) => isPathCap(n.role)).map((n) => n.public_key.toLowerCase());
else if (variant === 'positioned') keys = nodes.filter((n) => isPathCap(n.role) && hasPos(n.lat, n.lon)).map((n) => n.public_key.toLowerCase());
else {
  const s = new Set(nodes.map((n) => n.public_key.toLowerCase()));
  for (const o of observers) if (/^[0-9a-f]{64}$/i.test(o.id)) s.add(o.id.toLowerCase());
  keys = [...s];
}
// prefix (2..4 bytes = 4..8 hex) -> count / sole key
const pfx = new Map();
for (const k of keys) {
  for (let l = 4; l <= 8; l += 2) {
    const p = k.slice(0, l);
    const e = pfx.get(p);
    if (e) e.n++;
    else pfx.set(p, { n: 1, k });
  }
}

const resolveStats = { hops: 0, short: 0, none: 0, ambiguous: 0, notPathCap: 0, noPos: 0, ok: 0 };
const resCache = new Map();
function resolve(hop) {
  const h = hop.toLowerCase();
  if (resCache.has(h)) return resCache.get(h);
  let r;
  if (h.length < 4) r = { why: 'short' };
  else {
    const e = pfx.get(h.slice(0, Math.min(h.length, 8)));
    if (!e) r = { why: 'none' };
    else if (e.n > 1) r = { why: 'ambiguous' };
    else {
      const n = byPk.get(e.k);
      if (!n) r = { why: 'notPathCap' }; // observer-only key
      else if (!isPathCap(n.role)) r = { why: 'notPathCap' };
      else if (!hasPos(n.lat, n.lon)) r = { why: 'noPos' };
      else r = { why: 'ok', pk: e.k, lat: n.lat, lon: n.lon, name: n.name };
    }
  }
  resCache.set(h, r);
  return r;
}

const obsPos = new Map();
for (const o of observers) {
  const id = String(o.id).toLowerCase();
  const n = byPk.get(id);
  if (n && hasPos(n.lat, n.lon)) obsPos.set(id, { pk: id, lat: n.lat, lon: n.lon, name: n.name, obs: true });
  else if (hasPos(o.lat, o.lon)) obsPos.set(id, { pk: id, lat: o.lat, lon: o.lon, name: o.name, obs: true });
}

function hav(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Load + dedup (store rows, which carry all observations, win over sql rows).
const txs = new Map();
const files = fs.readdirSync(dataDir).filter((f) => f.startsWith('tx-') && f.endsWith('.ndjson')).sort((a, b) => (a.includes('-sql-') ? -1 : 1) - (b.includes('-sql-') ? -1 : 1));
for (const f of files) {
  const src = f.includes('-store-') ? 'store' : 'sql';
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(dataDir, f)) });
  for await (const line of rl) {
    if (!line) continue;
    const t = JSON.parse(line);
    t.src = src;
    const prev = txs.get(t.h);
    if (!prev || (src === 'store' && prev.src === 'sql')) txs.set(t.h, t);
  }
}

const edges = new Map(); // key -> edge
const hourly = new Map(); // 'YYYY-MM-DDTHH' -> {tx150:Set, tx300:Set, edges:Set}
const longTx = []; // [{t: ms, edges: [keys]}]
const counts = { tx: 0, flood: 0, floodObs: 0, edgesChecked: 0, txWithLong: 0, txWithLong300: 0, obsEdgeLong: 0, rrEdgeLong: 0, longestOnlyTx150: 0, storeTx: 0, storeTxLongAll: 0, storeTxLongLongest: 0 };
const kmHist = {};

// Position sanity: per node, distinct adjacent neighbours < 100 km and >= 150 km.
// Also per node-hour: an endpoint with long neighbours but NO short neighbour
// in that hour is "isolated" (its advertised position does not match where it
// is heard from: mobile/moved node suspect).
const nbr = new Map();
const nbrHour = new Map();
function noteNbr(a, b, km, hk) {
  for (const [x, y] of [[a, b], [b, a]]) {
    for (const [M, key] of [[nbr, x.pk], [nbrHour, x.pk + '@' + hk]]) {
      let N = M.get(key);
      if (!N) { N = { short: new Set(), long: new Set() }; M.set(key, N); }
      if (km < 100) N.short.add(y.pk); else if (km >= LONG_KM) N.long.add(y.pk);
    }
  }
}
const isolatedAt = (pk, hk) => (nbrHour.get(pk + '@' + hk)?.short.size ?? 0) === 0;
function edgeKey(a, b) { return a.pk < b.pk ? a.pk + '|' + b.pk : b.pk + '|' + a.pk; }

for (const t of txs.values()) {
  counts.tx++;
  if (!(t.r === 0 || t.r === 1)) continue;
  counts.flood++;
  const ts = Date.parse(t.f);
  const day = t.f.slice(0, 10);
  const txEdges = new Map(); // key -> {km, snr|null, obsEdge}
  let longestObsIdx = 0, longestLen = -1;
  t.obs.forEach((o, i) => { if (o.p.length > longestLen) { longestLen = o.p.length; longestObsIdx = i; } });
  const perObsLong = [];
  t.obs.forEach((o, oi) => {
    counts.floodObs++;
    let hops;
    try { hops = JSON.parse(o.p) || []; } catch { hops = []; }
    let anyLong = false;
    const res = hops.map((h) => {
      const r = resolve(h);
      resolveStats.hops++;
      resolveStats[r.why]++;
      return r.why === 'ok' ? r : null;
    });
    let chain = [];
    if (variant === 'bridge') {
      const rr = res.filter(Boolean);
      for (let i = 0; i + 1 < rr.length; i++) chain.push([rr[i], rr[i + 1], false]);
    } else {
      for (let i = 0; i + 1 < res.length; i++) if (res[i] && res[i + 1]) chain.push([res[i], res[i + 1], false]);
    }
    const op = obsPos.get(String(o.o).toLowerCase());
    if (op && res.length && res[res.length - 1]) chain.push([res[res.length - 1], op, true]);
    for (const [a, b, isObs] of chain) {
      if (a.pk === b.pk) continue;
      counts.edgesChecked++;
      const km = hav(a, b);
      if (!isObs && variant !== 'bridge') noteNbr(a, b, km, t.f.slice(0, 13));
      if (km < LONG_KM) continue;
      anyLong = true;
      const k = edgeKey(a, b);
      const prev = txEdges.get(k);
      if (!prev) txEdges.set(k, { km, a, b, snr: isObs ? o.s : null, obsEdge: isObs });
      else if (isObs && prev.snr == null) prev.snr = o.s;
    }
    perObsLong[oi] = anyLong;
  });
  if (t.src === 'store') {
    counts.storeTx++;
    if (txEdges.size) counts.storeTxLongAll++;
    if (perObsLong[longestObsIdx]) counts.storeTxLongLongest++;
  }
  if (!txEdges.size) continue;
  counts.txWithLong++;
  let max = 0;
  for (const [k, e] of txEdges) {
    max = Math.max(max, e.km);
    const b = e.km >= 700 ? '700+' : e.km >= 500 ? '500-700' : e.km >= 300 ? '300-500' : '150-300';
    kmHist[b] = (kmHist[b] || 0) + 1;
    let E = edges.get(k);
    if (!E) {
      E = { key: k, km: e.km, a: e.a, b: e.b, obsEdge: e.obsEdge, packets: 0, first: t.f, last: t.f, snr: [], days: new Set(), hours: new Set() };
      edges.set(k, E);
    }
    E.packets++;
    if (t.f < E.first) E.first = t.f;
    if (t.f > E.last) E.last = t.f;
    if (e.snr != null) E.snr.push(e.snr);
    E.days.add(day);
    E.hours.add(t.f.slice(0, 13));
    if (e.obsEdge) counts.obsEdgeLong++; else counts.rrEdgeLong++;
  }
  if (max >= LONG2_KM) counts.txWithLong300++;
  const hk = t.f.slice(0, 13);
  let H = hourly.get(hk);
  if (!H) { H = { tx150: 0, tx300: 0, edges: new Set(), maxKm: 0 }; hourly.set(hk, H); }
  H.tx150++;
  if (max >= LONG2_KM) H.tx300++;
  for (const k of txEdges.keys()) H.edges.add(k);
  H.maxKm = Math.max(H.maxKm, max);
  longTx.push({ t: ts, day, edges: [...txEdges.keys()], max });
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// ---- per-day / per-hour totals (all flood tx, for normalisation) ----
const txPerDay = {}, txPerHour = {};
for (const t of txs.values()) {
  if (!(t.r === 0 || t.r === 1)) continue;
  txPerDay[t.f.slice(0, 10)] = (txPerDay[t.f.slice(0, 10)] || 0) + 1;
  txPerHour[t.f.slice(0, 13)] = (txPerHour[t.f.slice(0, 13)] || 0) + 1;
}
const daily = {};
for (const [hk, H] of hourly) {
  const d = hk.slice(0, 10);
  daily[d] = daily[d] || { tx150: 0, tx300: 0, edges: new Set(), peakHour: '', peakTx: 0 };
  daily[d].tx150 += H.tx150;
  daily[d].tx300 += H.tx300;
  for (const e of H.edges) daily[d].edges.add(e);
  if (H.tx150 > daily[d].peakTx) { daily[d].peakTx = H.tx150; daily[d].peakHour = hk.slice(11); }
}
const allDays = Object.keys(txPerDay).sort();

// ---- persistent-edge filter ----
// persistent(edge, day d) = edge seen on >= N of the D days ending at d (inclusive).
const dayIdx = new Map(allDays.map((d, i) => [d, i]));
function persistentAt(E, dIdx, N, D) {
  let c = 0;
  for (const d of E.days) { const i = dayIdx.get(d); if (i <= dIdx && i > dIdx - D) c++; }
  return c >= N;
}
const ND = [[3, 7], [4, 7], [5, 7], [5, 14], [7, 14], [10, 30], [15, 30]];
const persist = {};
const lastIdx = allDays.length - 1;
for (const [N, D] of ND) {
  const key = `${N}/${D}`;
  const list = [...edges.values()].filter((E) => persistentAt(E, lastIdx, N, D));
  // how many edges that were seen during the known openings would have been
  // suppressed *during* the opening (evaluated at each day they were seen)
  const openingDays = allDays.filter((d) => inOpening(d));
  let suppressedOpeningEdgeDays = 0, openingEdgeDays = 0;
  for (const E of edges.values()) for (const d of E.days) if (openingDays.includes(d)) { openingEdgeDays++; if (persistentAt(E, dayIdx.get(d), N, D)) suppressedOpeningEdgeDays++; }
  // edges flagged persistent on at least one day of the range
  const ever = [...edges.values()].filter((E) => allDays.some((d, i) => E.days.has(d) && persistentAt(E, i, N, D)));
  // long-hop packets (tx) on quiet days removed by the filter
  let quietTx = 0, quietTxRemoved = 0;
  for (const lt of longTx) {
    if (inOpening(lt.day)) continue;
    quietTx++;
    if (lt.edges.every((k) => persistentAt(edges.get(k), dayIdx.get(lt.day), N, D))) quietTxRemoved++;
  }
  persist[key] = { persistentAtEnd: list.length, list: list.map((E) => E.key), ever: ever.map((E) => E.key), suppressedOpeningEdgeDays, openingEdgeDays, quietTx, quietTxRemoved };
}
function inOpening(d) { return (d >= '2026-11-03' && d <= '2026-11-06') || (d >= '2026-12-01' && d <= '2026-12-02'); }

// ---- lifted-conditions indicator (sliding 60 min, step 10 min) ----
// Uses the 5/14 persistent set as of the day of the window (configurable).
const indicator = {};
const PERSIST_FOR_IND = process.env.IND_ND || '5/14';
const [pN, pD] = PERSIST_FOR_IND.split('/').map(Number);
longTx.sort((a, b) => a.t - b.t);
const persistCache = new Map();
function isPersistent(k, day) {
  const ck = k + '@' + day;
  if (!persistCache.has(ck)) persistCache.set(ck, persistentAt(edges.get(k), dayIdx.get(day), pN, pD));
  return persistCache.get(ck);
}
const windows = [];
const floodTimes = [];
for (const t of txs.values()) if (t.r === 0 || t.r === 1) floodTimes.push(Date.parse(t.f));
floodTimes.sort((a, b) => a - b);
if (longTx.length) {
  const t0 = Date.parse(allDays[0] + 'T00:00:00Z'), t1 = Date.parse(allDays[lastIdx] + 'T23:59:59Z');
  let lo = 0, hi = 0, flo = 0, fhi = 0;
  for (let w = t0 + 3600e3; w <= t1; w += 600e3) {
    while (hi < longTx.length && longTx[hi].t < w) hi++;
    while (lo < hi && longTx[lo].t < w - 3600e3) lo++;
    let X = 0; const Y = new Set();
    for (let i = lo; i < hi; i++) {
      const ne = longTx[i].edges.filter((k) => !isPersistent(k, longTx[i].day));
      if (ne.length) { X++; for (const k of ne) Y.add(k); }
    }
    // Yh: distinct edges left after dropping every edge incident to the two
    // highest-degree nodes in the window (one mobile/misplaced hub makes a
    // star of edges; an opening has many unrelated links).
    const deg = new Map();
    for (const k of Y) for (const pk of k.split('|')) deg.set(pk, (deg.get(pk) || 0) + 1);
    const hubs = new Set([...deg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map((e) => e[0]));
    const Yh = [...Y].filter((k) => !k.split('|').some((pk) => hubs.has(pk))).length;
    while (fhi < floodTimes.length && floodTimes[fhi] < w) fhi++;
    while (flo < fhi && floodTimes[flo] < w - 3600e3) flo++;
    windows.push({ end: new Date(w).toISOString().slice(0, 16), X, Y: Y.size, Yh, flood: fhi - flo });
  }
}
const Xs = [3, 5, 10, 20, 30, 50], Ys = [2, 3, 5, 8];
const indicatorHub = {};
for (const X of Xs) for (const Y of Ys) {
  const fired = windows.filter((w) => w.X >= X && w.Yh >= Y);
  const byDay = {};
  for (const w of fired) { const d = w.end.slice(0, 10); byDay[d] = (byDay[d] || 0) + 1; }
  indicatorHub[`${X}/${Y}`] = {
    openingHours: +(fired.filter((w) => inOpening(w.end.slice(0, 10))).length / 6).toFixed(1),
    quietHours: +(fired.filter((w) => !inOpening(w.end.slice(0, 10))).length / 6).toFixed(1),
    quietDays: Object.keys(byDay).filter((d) => !inOpening(d)).sort(),
    openingDaysFired: Object.keys(byDay).filter(inOpening).sort(),
  };
}
for (const X of Xs) for (const Y of Ys) {
  const fired = windows.filter((w) => w.X >= X && w.Y >= Y);
  const byDay = {};
  for (const w of fired) { const d = w.end.slice(0, 10); byDay[d] = (byDay[d] || 0) + 1; }
  const openHrs = fired.filter((w) => inOpening(w.end.slice(0, 10))).length / 6;
  const quietHrs = fired.filter((w) => !inOpening(w.end.slice(0, 10))).length / 6;
  const quietDays = Object.keys(byDay).filter((d) => !inOpening(d)).sort();
  indicator[`${X}/${Y}`] = { openingHours: +openHrs.toFixed(1), quietHours: +quietHrs.toFixed(1), quietDaysFired: quietDays.length, quietDays, openingDaysFired: Object.keys(byDay).filter(inOpening).sort() };
}

const out = {
  variant,
  range: { firstTx: allDays[0], lastTx: allDays[lastIdx], txLoaded: counts.tx },
  counts, resolveStats, kmHist,
  daily: Object.fromEntries(allDays.map((d) => [d, { floodTx: txPerDay[d], tx150: daily[d]?.tx150 || 0, tx300: daily[d]?.tx300 || 0, edges: daily[d]?.edges.size || 0, peakHour: daily[d]?.peakHour || '', peakTx: daily[d]?.peakTx || 0 }])),
  hourly: Object.fromEntries([...hourly.entries()].sort().map(([k, H]) => [k, { floodTx: txPerHour[k], tx150: H.tx150, tx300: H.tx300, edges: H.edges.size, maxKm: Math.round(H.maxKm) }])),
  edgesTotal: edges.size,
  edges: [...edges.values()].sort((x, y) => y.packets - x.packets).map((E) => ({
    key: E.key, a: E.a.name, b: E.b.name, aPk: E.a.pk.slice(0, 8), bPk: E.b.pk.slice(0, 8), obsEdge: E.obsEdge, km: Math.round(E.km),
    packets: E.packets, first: E.first, last: E.last, days: E.days.size, hours: E.hours.size, medianSnr: median(E.snr), snrN: E.snr.length,
    daysList: [...E.days].sort(),
    aShortNbrs: nbr.get(E.a.pk)?.short.size ?? 0, bShortNbrs: nbr.get(E.b.pk)?.short.size ?? 0,
    aLongNbrs: nbr.get(E.a.pk)?.long.size ?? 0, bLongNbrs: nbr.get(E.b.pk)?.long.size ?? 0,
    // hours in which an endpoint had no short (< 100 km) neighbour at all
    isolatedHours: [...E.hours].filter((hk) => (!E.a.obs && isolatedAt(E.a.pk, hk)) || (!E.b.obs && isolatedAt(E.b.pk, hk))).length,
  })),
  persist, indicator, indicatorHub, indicatorPersist: PERSIST_FOR_IND,
  windowsByDay: Object.fromEntries(allDays.map((d) => { const ws = windows.filter((w) => w.end.startsWith(d)); return [d, { maxX: Math.max(0, ...ws.map((w) => w.X)), maxY: Math.max(0, ...ws.map((w) => w.Y)), maxYh: Math.max(0, ...ws.map((w) => w.Yh)), maxShare: Math.max(0, ...ws.map((w) => (w.flood ? w.X / w.flood : 0))) }]; })),
  windowsTop: [...windows].sort((a, b) => b.X - a.X).slice(0, 30),
  windowsMaxByDay: Object.fromEntries(allDays.map((d) => { const ws = windows.filter((w) => w.end.startsWith(d)); return [d, { maxX: Math.max(0, ...ws.map((w) => w.X)), maxY: Math.max(0, ...ws.map((w) => w.Y)) }]; })),
};
process.stdout.write(JSON.stringify(out, null, 1));
