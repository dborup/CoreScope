#!/usr/bin/env node
'use strict';
// airtime-groups-check-1966.js — an independent count of #1966's "Where the
// airtime goes" straight from a database's rows, set beside the server's
// answer.
//
//   node scripts/airtime-groups-check-1966.js --db <sqlite db> --base <http://127.0.0.1:PORT>
//        [--window 7d] [--blacklist <pubkey,...>]
//
// It reads transmissions and observations with the sqlite3 CLI and counts in
// JavaScript, sharing no code with the server: LoRa time on air (SF 8,
// BW 62.5 kHz, CR 4/5, preamble 32, the server's default preset) times the
// distinct repeaters in the observations' resolved_path, each content hash
// once; every packet into one group by the plan's rules; pairs and nodes
// from the frame bytes. Then it asks the server for
// /api/analytics/relay-airtime-share?window=… and compares the groups, the
// pair and node counts and the total. Exit 0 when they agree, 1 otherwise.
//
// Rows with a negative id are left out, as the server's cold load leaves
// them out (cmd/server/chunked_load.go starts its id cursor at -1; fixture
// seeds use such ids to keep rows out of memory). The server must hold every
// other row: no memory cap reached, no retention cut, no packets arriving.
//
// Covers the server's default config plus nodeBlacklist (--blacklist): no
// hiddenNamePrefixes, no observer blacklist, no loraPreset. Run it against
// a database whose packets are not near the window's start: the window
// starts when each side reads the clock.
//
// countGroups(dbPath, opts) is exported for test-1966-airtime-groups-e2e.js.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'unknown', 'paths', 'other'];
const WINDOWS = { '1h': 1, '24h': 24, '3d': 72, '7d': 168, '30d': 720 };

// LoRa time on air in nanoseconds, Semtech AN1200.13 with CRC on, explicit
// header, low data rate optimisation from 16 ms symbols; truncated to whole
// nanoseconds.
function timeOnAirNs(bytes, p) {
  const tSym = Math.pow(2, p.sf) / (p.bwKHz * 1000);
  const de = tSym * 1000 >= 16 ? 1 : 0;
  const num = 8 * bytes - 4 * p.sf + 28 + 16;
  const den = 4 * (p.sf - 2 * de);
  const payload = num <= 0 ? 8 : 8 + Math.ceil(num / den) * p.cr;
  return Math.trunc((p.preamble + 4.25 + payload) * tSym * 1e9);
}
const PRESET = { sf: 8, bwKHz: 62.5, cr: 5, preamble: 32 };

function rows(db, sql) {
  const out = execFileSync('sqlite3', ['-readonly', '-json', db, sql], { maxBuffer: 1 << 30 }).toString().trim();
  return out ? JSON.parse(out) : [];
}

function byteAt(hex, i) { return /^[0-9a-f]{2}$/i.test(hex.substr(2 * i, 2)) ? parseInt(hex.substr(2 * i, 2), 16) : null; }
// Offset of the payload: header, transport codes on routes 0 and 3, path.
function payloadStart(hex) {
  const h = byteAt(hex, 0);
  if (h === null) return null;
  let off = (h & 3) === 0 || (h & 3) === 3 ? 5 : 1;
  const pb = byteAt(hex, off);
  if (pb === null) return null;
  const size = (pb >> 6) + 1, n = pb & 63;
  if (size === 4 || size * n > 64) return null;
  off += 1 + size * n;
  return 2 * off <= hex.length ? off : null;
}

function placeholder(name) { return /^ch\d+$/.test(name); }
function nameMatches(name, hash) {
  const h = Number(hash);
  if (!Number.isInteger(h)) return false;
  const n = name.startsWith('#') ? name : '#' + name;
  const h1 = crypto.createHash('sha256').update(n).digest();
  return crypto.createHash('sha256').update(h1.subarray(0, 16)).digest()[0] === h;
}
function legacyHash(v) {
  if (typeof v === 'string' && /^\d+$/.test(v) && Number(v) <= 255) return String(Number(v));
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255) return String(v);
  return '';
}
// The group of a GRP_TXT by its decoded row.
function grpGroup(decoded) {
  let d;
  try { d = JSON.parse(decoded || ''); } catch (_) { return 'unknown'; }
  if (!d || typeof d !== 'object') return 'unknown';
  const channel = typeof d.channel === 'string' ? d.channel : '';
  const status = typeof d.decryptionStatus === 'string' ? d.decryptionStatus : '';
  let hash = typeof d.channelHashHex === 'string' && /^[0-9a-f]{2}$/i.test(d.channelHashHex) ? String(parseInt(d.channelHashHex, 16)) : legacyHash(d.channelHash);
  if (!hash) hash = legacyHash(d.channel_hash);
  let readable = false;
  if (channel && status === 'decrypted') readable = true;
  else if (channel && status === '' && d.type === 'CHAN' && (d.text || d.sender) && !placeholder(channel) && nameMatches(channel, hash || '?')) readable = true;
  if (!readable) return 'unknown';
  return channel === '#wardriving' ? 'other' : 'readable';
}

function countGroups(db, opts) {
  opts = opts || {};
  const now = opts.now || Date.now();
  const hours = WINDOWS[opts.window || ''];
  const since = hours ? now - hours * 3600e3 : null;
  const hidden = new Set((opts.blacklist || []).map(k => k.toLowerCase()));
  const hiddenBytes = new Set([...hidden].map(k => parseInt(k.slice(0, 2), 16)));
  const txs = rows(db, 'SELECT id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json, ' +
    "(SELECT COUNT(*) FROM pragma_table_info('transmissions') WHERE name = 'route_mask') AS has_mask FROM transmissions " +
    'WHERE payload_type IS NOT NULL AND id > -1 ORDER BY first_seen, id');
  const masks = txs.length && txs[0].has_mask ? new Map(rows(db, 'SELECT id, route_mask FROM transmissions').map(r => [r.id, r.route_mask])) : new Map();
  const relays = new Map();
  for (const o of rows(db, 'SELECT transmission_id AS id, resolved_path AS rp FROM observations WHERE resolved_path IS NOT NULL')) {
    let list;
    try { list = JSON.parse(o.rp); } catch (_) { continue; }
    if (!Array.isArray(list)) continue;
    const set = relays.get(o.id) || new Set();
    list.forEach(k => { if (typeof k === 'string' && k) set.add(k.toLowerCase()); });
    relays.set(o.id, set);
  }
  const allTimes = rows(db, 'SELECT MIN(first_seen) AS t FROM transmissions WHERE id > -1')[0];
  const oldest = allTimes && allTimes.t ? Date.parse(allTimes.t) : null;

  const totals = Object.fromEntries(KEYS.map(k => [k, 0]));
  const pairReqs = new Map(), pairScore = new Map();
  const nodes = new Map();
  let dayCounts = new Map(), curDay = '';
  const seen = new Set();
  let first = null, last = null, totalScore = 0, totalCount = 0;
  for (const tx of txs) {
    const t = Date.parse(tx.first_seen);
    if (since !== null && !(t >= since)) continue;
    if (tx.hash) { if (seen.has(tx.hash)) continue; seen.add(tx.hash); }
    if (first === null) first = t;
    last = t;
    totalCount++;
    const hex = tx.raw_hex || '';
    const score = timeOnAirNs(Math.floor(hex.length / 2), PRESET) * ((relays.get(tx.id) || new Set()).size);
    totalScore += score;
    const day = tx.first_seen.slice(0, 10);
    if (day !== curDay) { curDay = day; dayCounts = new Map(); }
    const pt = tx.payload_type;
    let g = 'other';
    if (pt === 0 || pt === 1 || pt === 7) {
      const off = payloadStart(hex);
      const b0 = off === null ? null : byteAt(hex, off), b1 = off === null ? null : byteAt(hex, off + 1);
      if (b0 === null || b1 === null) { totals.fetch += score; continue; }
      const pair = pt === 1 ? b0 * 256 + b1 : b1 * 256 + b0; // asker, asked
      pairReqs.set(pair, (pairReqs.get(pair) || 0) + (pt === 0 ? 1 : 0));
      pairScore.set(pair, (pairScore.get(pair) || 0) + score);
      continue;
    }
    if (pt === 4) {
      const mask = masks.get(tx.id);
      let route;
      if (mask != null && (mask & 15)) route = (mask & 3) && (mask & 12) ? 'mixed' : (mask & 3) ? 'flood' : 'zero';
      else route = tx.route_type === 0 || tx.route_type === 1 ? 'flood' : tx.route_type === 2 || tx.route_type === 3 ? 'zero' : 'legacy';
      if (route === 'flood' || route === 'mixed') {
        g = 'adverts';
        let key = '';
        try { const d = JSON.parse(tx.decoded_json || '{}'); key = String(d.pubKey || d.public_key || '').toLowerCase(); } catch (_) { /* no key */ }
        const off = payloadStart(hex);
        const node = off === null ? null : hex.substr(2 * off, 16).toLowerCase();
        if (node && node.length === 16 && !hidden.has(key)) {
          const n = (dayCounts.get(node) || 0) + 1;
          dayCounts.set(node, n);
          const over = n > (opts.advertsPerDay || 2);
          if (over || !nodes.get(node)) nodes.set(node, over);
          if (over) g = 'adverts_beyond';
        }
      }
    } else if (pt === 5) g = grpGroup(tx.decoded_json);
    else if (pt === 2 || pt === 6) g = 'unknown';
    else if (pt === 8) g = 'paths';
    totals[g] += score;
  }
  let start = first;
  if (since !== null && oldest !== null && oldest <= since) start = since;
  const end = Math.max(now, last || now);
  const spanDays = first === null ? 0 : (end - start) / 86400e3;
  const short = Math.round(spanDays * 1000) / 1000 < 1; // on the span as sent, three decimals
  let pairs = 0, often = 0;
  for (const [pair, reqs] of pairScore.entries()) {
    const touches = hiddenBytes.has(pair >> 8) || hiddenBytes.has(pair & 255);
    const isOften = !touches && !short && (pairReqs.get(pair) || 0) / spanDays >= (opts.askOftenPerDay || 48);
    if (!touches) { pairs++; if (isOften) often++; }
    totals[isOften ? 'fetch_often' : 'fetch'] += reqs;
  }
  let nodesBeyond = 0;
  for (const over of nodes.values()) if (over) nodesBeyond++;
  if (short) { totals.adverts += totals.adverts_beyond; totals.adverts_beyond = 0; nodesBeyond = 0; }
  return { totals, totalScore, totalCount, spanDays, pairs, oftenPairs: often, nodes: nodes.size, nodesBeyond };
}

// The differences between a count and the server's answer; [] when they agree.
function compare(mine, answer) {
  const g = answer && answer.groups;
  if (!g) return ['the answer has no groups'];
  const out = [];
  const theirs = Object.fromEntries(g.keys.map((k, i) => [k, g.totals[i]]));
  for (const k of KEYS) if (theirs[k] !== mine.totals[k]) out.push(`${k}: server ${theirs[k]}, count ${mine.totals[k]}`);
  if (answer.total_score !== mine.totalScore) out.push(`total_score: server ${answer.total_score}, count ${mine.totalScore}`);
  if (answer.total_count !== mine.totalCount) out.push(`total_count: server ${answer.total_count}, count ${mine.totalCount}`);
  for (const [k, v] of [['pairs', g.fetch.pairs], ['oftenPairs', g.fetch.oftenPairs], ['nodes', g.adverts.nodes], ['nodesBeyond', g.adverts.nodesBeyond]]) {
    if (v !== mine[k]) out.push(`${k}: server ${v}, count ${mine[k]}`);
  }
  return out;
}

function table(mine, answer) {
  const g = answer.groups;
  const theirs = Object.fromEntries(g.keys.map((k, i) => [k, g.totals[i]]));
  const lines = ['| Group | Endpoint (ns) | Own count (ns) | Same |', '|---|---:|---:|---|'];
  for (const k of KEYS) lines.push(`| ${k} | ${theirs[k]} | ${mine.totals[k]} | ${theirs[k] === mine.totals[k] ? 'yes' : 'NO'} |`);
  lines.push(`| total_score | ${answer.total_score} | ${mine.totalScore} | ${answer.total_score === mine.totalScore ? 'yes' : 'NO'} |`);
  for (const [k, v] of [['pairs', g.fetch.pairs], ['oftenPairs', g.fetch.oftenPairs], ['nodes', g.adverts.nodes], ['nodesBeyond', g.adverts.nodesBeyond]]) {
    lines.push(`| ${k} | ${v} | ${mine[k]} | ${v === mine[k] ? 'yes' : 'NO'} |`);
  }
  return lines.join('\n');
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : ''; };
  const db = arg('db'), base = arg('base'), window = arg('window');
  if (!db || !base) { console.error('Usage: node scripts/airtime-groups-check-1966.js --db <db> --base <url> [--window 7d] [--blacklist k1,k2]'); return 2; }
  const res = await fetch(base.replace(/\/$/, '') + '/api/analytics/relay-airtime-share' + (window ? '?window=' + encodeURIComponent(window) : ''));
  if (!res.ok) { console.error('HTTP ' + res.status); return 1; }
  const answer = await res.json();
  const mine = countGroups(db, { window, blacklist: arg('blacklist') ? arg('blacklist').split(',') : [] });
  console.log(table(mine, answer));
  const diff = compare(mine, answer);
  if (diff.length) { console.error('\nDifferent:\n  ' + diff.join('\n  ')); return 1; }
  console.log('\nThe same.');
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(1); });

module.exports = { countGroups, compare, table, timeOnAirNs, KEYS };
