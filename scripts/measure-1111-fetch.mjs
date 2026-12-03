#!/usr/bin/env node
// #1111 M0 measurement: read-only fetch of packets/nodes/observers from a
// CoreScope instance's public API. GET only, sequential, >= 500 ms between
// requests (<= 2 req/s). Writes compact NDJSON (one transmission per line)
// so measure-1111-analyze.mjs can run offline.
//
// Usage:
//   node scripts/measure-1111-fetch.mjs <baseUrl> <outDir> <fromISO> <toISO> <windowHours> <mode>
//     mode = sql   : windows older than the server's in-memory store. Uses a
//                    non-RFC3339 since/until ("2026-11-04T16:00:00", no Z), which
//                    the DB layer turns into a cheap t.first_seen compare
//                    (cmd/server/db.go buildTransmissionWhere). The DB layer
//                    returns ONE observation per transmission: the one with
//                    the longest path_json (transmissionBaseSQL).
//     mode = store : windows inside the in-memory store; adds
//                    expand=observations so every observation's path is kept.
//   node scripts/measure-1111-fetch.mjs <baseUrl> <outDir> nodes
//
// No API keys, no writes, no other hosts.
import fs from 'node:fs';
import path from 'node:path';

const [, , base, outDir, a, b, c, d] = process.argv;
if (!base || !outDir) {
  console.error('usage: see header');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const MIN_GAP_MS = 600;
let last = 0;
async function get(url) {
  const wait = last + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'corescope-measure-1111' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      console.error(`  retry ${attempt + 1} ${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  throw new Error(`failed: ${url}`);
}

function pubKeyOf(decoded) {
  if (!decoded) return '';
  try {
    const j = JSON.parse(decoded);
    return typeof j.pubKey === 'string' ? j.pubKey : '';
  } catch {
    return '';
  }
}

function compact(p) {
  const obs = Array.isArray(p.observations) && p.observations.length
    ? p.observations.map((o) => ({ o: o.observer_id || '', p: o.path_json || '[]', s: o.snr ?? null, t: o.timestamp || '' }))
    : [{ o: p.observer_id || '', p: p.path_json || '[]', s: p.snr ?? null, t: p.timestamp || p.first_seen }];
  return { h: p.hash, f: p.first_seen, r: p.route_type ?? null, y: p.payload_type ?? null, k: pubKeyOf(p.decoded_json), oc: p.observation_count ?? obs.length, obs };
}

async function fetchNodes() {
  const nodes = [];
  let offset = 0;
  for (;;) {
    const j = await get(`${base}/api/nodes?limit=2000&offset=${offset}`);
    nodes.push(...j.nodes);
    if (!j.nodes.length || nodes.length >= j.total + 10 || j.nextOffset == null || j.nextOffset <= offset) break;
    offset = j.nextOffset;
    if (j.nodes.length < 2000 && nodes.length >= j.total) break;
  }
  const observers = (await get(`${base}/api/observers`)).observers;
  fs.writeFileSync(path.join(outDir, 'nodes.json'), JSON.stringify(nodes));
  fs.writeFileSync(path.join(outDir, 'observers.json'), JSON.stringify(observers));
  console.log(`nodes=${nodes.length} observers=${observers.length}`);
}

function fmt(t, mode) {
  const s = new Date(t).toISOString().slice(0, 19);
  return mode === 'sql' ? s : s + 'Z';
}

async function fetchWindow(t0, t1, mode, out) {
  const exp = mode === 'store' ? '&expand=observations' : '';
  const url = `${base}/api/packets?limit=10000&order=asc&since=${fmt(t0, mode)}&until=${fmt(t1, mode)}${exp}`;
  const j = await get(url);
  if (j.total > j.packets.length) {
    // Window too big for one page: split it.
    const mid = t0 + Math.floor((t1 - t0) / 2);
    console.log(`  split ${fmt(t0, mode)} (${j.total} > ${j.packets.length})`);
    return (await fetchWindow(t0, mid, mode, out)) + (await fetchWindow(mid, t1, mode, out));
  }
  for (const p of j.packets) out.write(JSON.stringify(compact(p)) + '\n');
  return j.packets.length;
}

if (a === 'nodes') {
  await fetchNodes();
} else {
  const from = Date.parse(a), to = Date.parse(b), win = Number(c) * 3600e3, mode = d;
  if (!['sql', 'store'].includes(mode)) throw new Error('mode must be sql|store');
  const file = path.join(outDir, `tx-${mode}-${a.slice(0, 13)}-${b.slice(0, 13)}.ndjson`);
  const out = fs.createWriteStream(file);
  let total = 0;
  for (let t = from; t < to; t += win) {
    const n = await fetchWindow(t, Math.min(t + win, to), mode, out);
    total += n;
    console.log(`${fmt(t, mode)} +${n} (total ${total})`);
  }
  out.end();
  console.log(`wrote ${file}`);
}
