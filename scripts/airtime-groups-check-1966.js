#!/usr/bin/env node
'use strict';
// airtime-groups-check-1966.js — an independent count of #1966's "Where the
// airtime goes" straight from a database's rows, set beside the server's
// answer.
//
//   node scripts/airtime-groups-check-1966.js --db <sqlite db> --base <http://127.0.0.1:PORT>
//        [--window 7d] [--blacklist <pubkey,...>] [--scopes <#name,...>]
//
// It reads transmissions and observations with the sqlite3 CLI and counts in
// JavaScript, sharing no code with the server: LoRa time on air (SF 8,
// BW 62.5 kHz, CR 4/5, preamble 32, the server's default preset) times the
// distinct repeaters in the observations' resolved_path, each content hash
// once; every packet into one group by the plan's rules (#wardriving
// messages a group of their own); pairs and nodes from the frame bytes;
// covered hours as the UTC hours that hold a packet, from Date, not from
// the server's string positions; averages over covered hours / 24; adverts
// counted per node and UTC day whatever the rows' order; the day list as
// the newest 31 days that hold packets. #1977: fetching by route (route_mask
// when it has route bits, else the frame's header: routes 0/1 flood, 2/3 a
// known route), with the time on air of each part's average frame; and the
// first bytes that ask and are asked with the most airtime, every byte
// listed. #1977 part 2, what one message costs: each kind's packets
// (readable channel messages sent by flood, by scope; adverts that spread;
// TXT_MSG and fetching sent by flood) with their repeaters and airtime,
// quartiles by a sort, from 50 packets; scopes from --scopes, the server's
// list (none: route 1 or transport code 0; a listed name; every other
// scoped message together). #1977 part 3: the airtime per UTC hour of the
// day (from Date) and main group, and the days that hold a packet in each
// hour, without the days apart (runs of consecutive day numbers before the
// newest run, under 1 % of the busiest day's airtime; and, #1992 review F4,
// every day that starts more than 15 minutes after now, which is left out
// of the busiest day and the runs, and of the time counted), which the day
// rows mark; and only the hours wholly inside the time counted (#1992
// review F7). Then it asks the server for
// /api/analytics/relay-airtime-share?window=… and compares the groups, the
// pair and node counts, the covered hours, the day rows and the total.
// Exit 0 when they agree, 1 otherwise.
//
// Rows with a negative id are left out, as the server's cold load leaves
// them out (cmd/server/chunked_load.go starts its id cursor at -1; fixture
// seeds use such ids to keep rows out of memory). The server must hold every
// other row: no memory cap reached, no retention cut, no packets arriving.
//
// Covers the server's default config plus nodeBlacklist (--blacklist): no
// hiddenNamePrefixes, no observer blacklist, no loraPreset. Run it against
// a database whose packets are not near the window's start: the window
// starts when each side reads the clock. For the same reason a run that
// spans the turn of an hour (the hour that holds now) or 15 minutes before
// midnight (a day ahead) can differ.
//
// countGroups(dbPath, opts) is exported for test-1966-airtime-groups-e2e.js.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'];
const MAX_DAYS = 31;
const APART_PCT = 1; // #1977: days apart, as airtimeGroupsApartPct
const AHEAD_MS = 15 * 60e3; // #1992 review F4: a day starting later than this after now is ahead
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
  const out = execFileSync('sqlite3', ['-cmd', '.timeout 5000', '-readonly', '-json', db, sql], { maxBuffer: 1 << 30 }).toString().trim();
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
  return channel === '#wardriving' ? 'wardriving' : 'readable';
}

function countGroups(db, opts) {
  opts = opts || {};
  const now = opts.now || Date.now();
  const hours = WINDOWS[opts.window || ''];
  const since = hours ? now - hours * 3600e3 : null;
  const perDayAsks = opts.askOftenPerDay || 48, perDayAdverts = opts.advertsPerDay || 2;
  const hidden = (opts.blacklist || []).map(k => k.toLowerCase());
  const hiddenNodes = new Set(hidden.filter(k => k.length >= 16).map(k => k.slice(0, 16)));
  const scopeList = new Set((opts.scopes || []).map(n => (String(n).trim().startsWith('#') ? '' : '#') + String(n).trim()).filter(n => n !== '#'));
  const hasScope = rows(db, "SELECT COUNT(*) AS n FROM pragma_table_info('transmissions') WHERE name = 'scope_name'")[0].n > 0;
  const txs = rows(db, 'SELECT id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json, ' + (hasScope ? 'scope_name, ' : '') +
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

  const zero = () => Object.fromEntries(KEYS.map(k => [k, 0]));
  const totals = zero();
  const days = new Map(); // UTC date → scores by group
  const hoursSeen = new Set(); // UTC hours that hold a packet
  const pairReqs = new Map(), pairScore = new Map(), pairDayScore = new Map();
  const nodes = new Map(); // node → beyond on some day
  const nodeDay = new Map(); // node|date → adverts
  const route = { flood: { packets: 0, score: 0, bytes: 0 }, direct: { packets: 0, score: 0, bytes: 0 } };
  const seen = new Set();
  // #1977: what one message costs, [repeaters, airtime] per packet.
  const kinds = { advert: [], private: [], fetchFlood: [] }, scopes = new Map();
  const cost = (list, n, score) => list.push([n, score]);
  const HOUR_OF = { fetch_often: 0, fetch: 0, adverts_beyond: 1, adverts: 1, readable: 2, unknown: 3, wardriving: 4, paths: 4, other: 4 };
  // #1977: airtime per UTC day and hour, so days apart leave the hours.
  const dayHourScores = new Map(); // UTC date → 24 x 5
  const hourRow = (day) => {
    if (!dayHourScores.has(day)) dayHourScores.set(day, Array.from({ length: 24 }, () => [0, 0, 0, 0, 0]));
    return dayHourScores.get(day)[hourNow];
  };
  let first = null, last = null, totalScore = 0, totalCount = 0;
  let hourNow = null; // the packet's UTC hour, or null
  const put = (g, day, score) => {
    totals[g] += score;
    if (day) days.get(day)[g] += score;
    if (hourNow !== null) hourRow(day)[HOUR_OF[g]] += score;
  };
  for (const tx of txs) {
    const t = Date.parse(tx.first_seen);
    if (since !== null && !(t >= since)) continue;
    if (tx.hash) { if (seen.has(tx.hash)) continue; seen.add(tx.hash); }
    if (first === null || t < first) first = t;
    if (last === null || t > last) last = t;
    totalCount++;
    const hex = tx.raw_hex || '';
    const nRelays = (relays.get(tx.id) || new Set()).size;
    const score = timeOnAirNs(Math.floor(hex.length / 2), PRESET) * nRelays;
    const headRoute = byteAt(hex, 0) === null ? null : byteAt(hex, 0) & 3;
    totalScore += score;
    const iso = Number.isFinite(t) ? new Date(t).toISOString() : '';
    const day = iso.slice(0, 10);
    hourNow = day ? new Date(t).getUTCHours() : null;
    if (day) {
      hoursSeen.add(iso.slice(0, 13));
      if (!days.has(day)) days.set(day, zero());
    }
    const pt = tx.payload_type;
    let g = 'other';
    if (pt === 0 || pt === 1 || pt === 7) {
      const mask = masks.get(tx.id);
      const head = byteAt(hex, 0);
      const flood = mask != null && (mask & 15) ? (mask & 3) !== 0 : head !== null ? (head & 3) < 2 : tx.route_type == null || tx.route_type < 2;
      const r = route[flood ? 'flood' : 'direct'];
      if (flood) cost(kinds.fetchFlood, nRelays, score);
      r.packets++; r.score += score; r.bytes += Math.floor(hex.length / 2);
      const off = payloadStart(hex);
      const b0 = off === null ? null : byteAt(hex, off), b1 = off === null ? null : byteAt(hex, off + 1);
      if (b0 === null || b1 === null) { put('fetch', day, score); continue; }
      if (hourNow !== null) hourRow(day)[0] += score;
      const pair = pt === 1 ? b0 * 256 + b1 : b1 * 256 + b0; // asker, asked
      pairReqs.set(pair, (pairReqs.get(pair) || 0) + (pt === 0 ? 1 : 0));
      pairScore.set(pair, (pairScore.get(pair) || 0) + score);
      if (day) pairDayScore.set(pair + '|' + day, (pairDayScore.get(pair + '|' + day) || 0) + score);
      continue;
    }
    if (pt === 4) {
      const mask = masks.get(tx.id);
      let route;
      if (mask != null && (mask & 15)) route = (mask & 3) && (mask & 12) ? 'mixed' : (mask & 3) ? 'flood' : 'zero';
      else route = tx.route_type === 0 || tx.route_type === 1 ? 'flood' : tx.route_type === 2 || tx.route_type === 3 ? 'zero' : 'legacy';
      if (route === 'flood' || route === 'mixed') {
        g = 'adverts';
        cost(kinds.advert, nRelays, score);
        const off = payloadStart(hex);
        const node = off === null ? null : hex.substr(2 * off, 16).toLowerCase();
        if (node && /^[0-9a-f]{16}$/.test(node) && !hiddenNodes.has(node)) {
          const k = node + '|' + day;
          const n = (nodeDay.get(k) || 0) + 1;
          nodeDay.set(k, n);
          const over = n > perDayAdverts;
          nodes.set(node, nodes.get(node) || over);
          if (over) g = 'adverts_beyond';
        }
      }
    } else if (pt === 5) {
      g = grpGroup(tx.decoded_json);
      if (g === 'readable' && (headRoute === 0 || headRoute === 1)) {
        let k = 'other';
        if (headRoute === 1 || /^0000$/i.test(hex.substr(2, 4))) k = 'none';
        else if (scopeList.has(tx.scope_name || '')) k = 'named:' + tx.scope_name;
        if (!scopes.has(k)) scopes.set(k, []);
        cost(scopes.get(k), nRelays, score);
      }
    } else if (pt === 2 || pt === 6) {
      g = 'unknown';
      if (pt === 2 && (headRoute === 0 || headRoute === 1)) cost(kinds.private, nRelays, score);
    }
    else if (pt === 8) g = 'paths';
    put(g, day, score);
  }
  const coveredHours = hoursSeen.size;
  const short = coveredHours < 24;
  const shortWindow = hours !== undefined && hours < 24;
  let pairs = 0, often = 0;
  const oftenPair = new Set();
  // Every pair counts, hidden bytes or not (#1977, PR#1990 review F1): a
  // pair is two bytes, and the askers below list the same pairs.
  for (const [pair, score] of pairScore.entries()) {
    // reqs a day over the covered days: reqs / (coveredHours / 24)
    const isOften = !short && (pairReqs.get(pair) || 0) * 24 >= perDayAsks * coveredHours;
    pairs++;
    if (isOften) { often++; oftenPair.add(pair); }
    totals[isOften ? 'fetch_often' : 'fetch'] += score;
  }
  for (const [k, score] of pairDayScore.entries()) {
    const [pair, day] = k.split('|');
    days.get(day)[oftenPair.has(Number(pair)) ? 'fetch_often' : 'fetch'] += score;
  }
  // #1977: days apart, counted here on their own: day numbers since the
  // epoch, runs of consecutive numbers, a run before the newest under
  // APART_PCT % of the busiest day's airtime (every group, every day).
  const dayTotal = (date) => KEYS.reduce((a, k) => a + days.get(date)[k], 0);
  const apart = new Set(), ahead = new Set();
  for (const date of days.keys()) if (Date.parse(date + 'T00:00:00Z') > now + AHEAD_MS) { ahead.add(date); apart.add(date); }
  const byNumber = [...days.keys()].filter(date => !ahead.has(date))
    .map(date => [Math.round(Date.parse(date + 'T00:00:00Z') / 86400e3), date]).sort((x, y) => x[0] - y[0]);
  const busiest = byNumber.reduce((m, [, date]) => Math.max(m, dayTotal(date)), 0);
  if (busiest > 0) {
    const runs = [];
    for (const [n, date] of byNumber) {
      const run = runs[runs.length - 1];
      if (run && n === run.last + 1) { run.dates.push(date); run.last = n; } else runs.push({ last: n, dates: [date] });
    }
    runs.slice(0, -1).forEach(run => {
      if (run.dates.reduce((a, date) => a + dayTotal(date), 0) * 100 < busiest * APART_PCT) run.dates.forEach(date => apart.add(date));
    });
  }
  let nodesBeyond = 0;
  for (const over of nodes.values()) if (over) nodesBeyond++;
  if (short) { totals.adverts += totals.adverts_beyond; totals.adverts_beyond = 0; nodesBeyond = 0; }

  // The time counted: from the window's start, or the first packet when
  // the server holds nothing that old, to the window's end (now).
  let dayList = [], daysLeftOut = 0, shortSpan = false;
  let start = first;
  if (first !== null && since !== null && oldest !== null && oldest <= since) start = since;
  // A last packet further ahead than AHEAD_MS is on a day ahead: not counted.
  const end = first === null ? null : Math.max(now, last <= now + AHEAD_MS ? last : now);
  // Short: waiting adds hours when the time counted is under a day.
  if (short && first !== null) shortSpan = end - start < 86400e3;
  // The day list: the newest 31 days that hold packets; partial when the
  // day is not wholly inside the time counted.
  if (!short && first !== null) {
    const dates = [...days.keys()].sort();
    daysLeftOut = Math.max(0, dates.length - MAX_DAYS);
    dayList = dates.slice(daysLeftOut).map(date => {
      const d0 = Date.parse(date + 'T00:00:00Z');
      const scores = days.get(date);
      return { date, partial: d0 < start || d0 + 86400e3 > end, scores, total: KEYS.reduce((a, k) => a + scores[k], 0), apart: apart.has(date), ahead: ahead.has(date) };
    });
  }
  const part = (r) => ({ packets: r.packets, score: r.score, toaNs: r.packets ? timeOnAirNs(Math.floor((r.bytes + Math.floor(r.packets / 2)) / r.packets), PRESET) : 0 });
  // The askers: every byte with requests, hidden or not, as the request
  // statistics list them (PR#1990 review F2: a byte that only logs in or
  // only answers is in no row).
  // limit: the server's ten rows; Infinity for every byte (allSenders,
  // allReceivers: what a test expects of a byte outside the ten).
  const askers = (side, limit = 10) => {
    const by = new Map();
    for (const [pair, score] of pairScore.entries()) {
      const b = side === 0 ? pair >> 8 : pair & 255;
      const a = by.get(b) || { requests: 0, score: 0 };
      a.requests += pairReqs.get(pair) || 0;
      a.score += score;
      by.set(b, a);
    }
    return [...by.entries()].map(([b, a]) => ({ prefix: b.toString(16).padStart(2, '0'), requests: a.requests, score: a.score }))
      .filter(a => a.requests > 0)
      .sort((x, y) => y.score - x.score || y.requests - x.requests || (x.prefix < y.prefix ? -1 : 1)).slice(0, limit);
  };
  // Quartiles by a sort: the (n-1)*q/4-th packet, 0-based, exact.
  const quart = (list) => {
    const at = q => Math.floor((list.length - 1) * q / 4);
    const r = list.map(x => x[0]).sort((a, b) => a - b), a = list.map(x => x[1]).sort((x, y) => x - y);
    return { messages: list.length, repeaters: { low: r[at(1)], median: r[at(2)], high: r[at(3)] }, airtimeNs: { low: a[at(1)], median: a[at(2)], high: a[at(3)] } };
  };
  const costs = { advert: null, private: null, fetchFlood: null, scopes: [], scopesUnder: 0 };
  for (const k of Object.keys(kinds)) if (kinds[k].length >= 50) costs[k] = quart(kinds[k]);
  for (const [k, list] of scopes.entries()) {
    if (list.length < 50) { costs.scopesUnder++; continue; }
    costs.scopes.push(Object.assign(k.startsWith('named:') ? { kind: 'named', name: k.slice(6) } : { kind: k }, quart(list)));
  }
  costs.scopes.sort((x, y) => (x.kind + (x.name || '')) < (y.kind + (y.name || '')) ? -1 : 1);
  // An hour counts when the time counted [start, end] holds all of it.
  const wholeHour = (date, h) => {
    if (first === null) return true;
    const h0 = Date.parse(date + 'T00:00:00Z') + h * 3600e3;
    return h0 >= start && h0 + 3600e3 <= end;
  };
  const hourScores = Array.from({ length: 24 }, () => [0, 0, 0, 0, 0]);
  for (const [date, rows] of dayHourScores.entries()) {
    if (apart.has(date)) continue;
    rows.forEach((row, h) => { if (wholeHour(date, h)) row.forEach((v, k) => { hourScores[h][k] += v; }); });
  }
  const hourDays = Array(24).fill(0);
  for (const k of hoursSeen) {
    const date = k.slice(0, 10), h = Number(k.slice(11, 13));
    if (!apart.has(date) && wholeHour(date, h)) hourDays[h]++;
  }
  const hoursOut = { keys: ['fetch', 'adverts', 'readable', 'unknown', 'rest'], scores: hourScores, days: hourDays };
  return { totals, totalScore, totalCount, coveredHours, shortWindow, shortSpan, apartPct: APART_PCT, pairs, oftenPairs: often, nodes: nodes.size, nodesBeyond, days: dayList, daysLeftOut,
    flood: part(route.flood), direct: part(route.direct), senders: askers(0), receivers: askers(1),
    allSenders: askers(0, Infinity), allReceivers: askers(1, Infinity), costs, hours: hoursOut };
}

// #1977: the server's costs beside the count's. Repeaters are exact up to
// 254 (255 and more: 255). The server gives airtime exactly when it is zero,
// else as the middle of a bucket of 31.25 ms up to 2 s, 0.25 s up to 32 s
// and 1 s up to 358 s, so it may differ from the exact value by half a
// bucket; from 358 s it gives 358 s, "or more" (PR#1991 review F1, F5). []
// when they agree.
function compareCosts(mine, server) {
  const out = [];
  if (!server) return mine ? ['costs: missing in the answer'] : [];
  const half = v => (v < 2e9 ? 15.625e6 : v < 32e9 ? 125e6 : 500e6);
  const CAP = 358e9;
  const airtimeOk = (got, e) => e === 0 ? got === 0 : e >= CAP ? got === CAP : Math.abs(got - e) <= half(e);
  const one = (name, m, s) => {
    if (!m || !s) { if (m || s) out.push(`costs.${name}: server ${JSON.stringify(s)}, count ${JSON.stringify(m)}`); return; }
    if (m.messages !== s.messages) out.push(`costs.${name}.messages: server ${s.messages}, count ${m.messages}`);
    for (const q of ['low', 'median', 'high']) {
      if (m.repeaters[q] !== s.repeaters[q] && !(m.repeaters[q] >= 255 && s.repeaters[q] === 255)) out.push(`costs.${name}.repeaters.${q}: server ${s.repeaters[q]}, count ${m.repeaters[q]}`);
      const e = m.airtimeNs[q];
      if (!airtimeOk(s.airtimeNs[q], e)) out.push(`costs.${name}.airtimeNs.${q}: server ${s.airtimeNs[q]}, count ${e}`);
    }
  };
  for (const k of ['advert', 'private', 'fetchFlood']) one(k, mine[k], server[k]);
  const key = x => x.kind + (x.name || '');
  const theirs = new Map((server.scopes || []).map(x => [key(x), x]));
  for (const m of mine.scopes) one('scope ' + key(m), m, theirs.get(key(m)) || null);
  for (const k of theirs.keys()) if (!mine.scopes.some(m => key(m) === k)) out.push(`costs: scope ${k} in the answer only`);
  if (server.scopesUnder !== mine.scopesUnder) out.push(`costs.scopesUnder: server ${server.scopesUnder}, count ${mine.scopesUnder}`);
  if ('airtimeCapNs' in server && (server.airtimeCapNs !== CAP || server.repeatersCap !== 255)) out.push(`costs caps: server ${server.repeatersCap}, ${server.airtimeCapNs}`);
  return out;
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
  for (const [k, v] of fields(g)) {
    if (v !== mine[k]) out.push(`${k}: server ${v}, count ${mine[k]}`);
  }
  for (const k of ['flood', 'direct', 'senders', 'receivers']) {
    if (JSON.stringify(g.fetch[k]) !== JSON.stringify(mine[k])) out.push(`fetch.${k}: server ${JSON.stringify(g.fetch[k])}, count ${JSON.stringify(mine[k])}`);
  }
  out.push(...compareCosts(mine.costs, g.costs));
  if (JSON.stringify(g.hours) !== JSON.stringify(mine.hours)) out.push(`hours: server ${JSON.stringify(g.hours)}, count ${JSON.stringify(mine.hours)}`);
  const days = g.days || [];
  if (days.length !== mine.days.length) out.push(`days: server ${days.length}, count ${mine.days.length}`);
  days.forEach((d, i) => {
    const m = mine.days[i];
    if (!m) return;
    if (d.date !== m.date) { out.push(`day ${i}: server ${d.date}, count ${m.date}`); return; }
    if (d.partial !== m.partial) out.push(`${d.date} partial: server ${d.partial}, count ${m.partial}`);
    if (d.apart !== m.apart) out.push(`${d.date} apart: server ${d.apart}, count ${m.apart}`);
    if (d.ahead !== m.ahead) out.push(`${d.date} ahead: server ${d.ahead}, count ${m.ahead}`);
    if (d.total !== m.total) out.push(`${d.date} total: server ${d.total}, count ${m.total}`);
    g.keys.forEach((k, j) => { if (d.scores[j] !== m.scores[k]) out.push(`${d.date} ${k}: server ${d.scores[j]}, count ${m.scores[k]}`); });
  });
  return out;
}

// The answer's single figures beside the count's names.
function fields(g) {
  return [['pairs', g.fetch.pairs], ['oftenPairs', g.fetch.oftenPairs], ['nodes', g.adverts.nodes], ['nodesBeyond', g.adverts.nodesBeyond],
    ['coveredHours', g.coveredHours], ['shortWindow', g.shortWindow], ['shortSpan', g.shortSpan], ['daysLeftOut', g.daysLeftOut], ['apartPct', g.apartPct]];
}

function table(mine, answer) {
  const g = answer.groups;
  const theirs = Object.fromEntries(g.keys.map((k, i) => [k, g.totals[i]]));
  const lines = ['| Group | Endpoint (ns) | Own count (ns) | Same |', '|---|---:|---:|---|'];
  for (const k of KEYS) lines.push(`| ${k} | ${theirs[k]} | ${mine.totals[k]} | ${theirs[k] === mine.totals[k] ? 'yes' : 'NO'} |`);
  lines.push(`| total_score | ${answer.total_score} | ${mine.totalScore} | ${answer.total_score === mine.totalScore ? 'yes' : 'NO'} |`);
  for (const [k, v] of fields(g)) {
    lines.push(`| ${k} | ${v} | ${mine[k]} | ${v === mine[k] ? 'yes' : 'NO'} |`);
  }
  for (const k of ['flood', 'direct', 'senders', 'receivers']) {
    const same = JSON.stringify(g.fetch[k]) === JSON.stringify(mine[k]);
    lines.push(`| fetch.${k} | ${k === 'senders' || k === 'receivers' ? (g.fetch[k] || []).map(a => a.prefix).join(' ') : JSON.stringify(g.fetch[k])} | ${k === 'senders' || k === 'receivers' ? mine[k].map(a => a.prefix).join(' ') : JSON.stringify(mine[k])} | ${same ? 'yes' : 'NO'} |`);
  }
  const days = g.days || [];
  const same = days.length === mine.days.length && days.every((d, i) => mine.days[i] && d.date === mine.days[i].date && d.partial === mine.days[i].partial && d.apart === mine.days[i].apart && d.ahead === mine.days[i].ahead &&
    d.total === mine.days[i].total && g.keys.every((k, j) => d.scores[j] === mine.days[i].scores[k]));
  lines.push(`| day rows | ${days.length} | ${mine.days.length} | ${same ? 'yes' : 'NO'} |`);
  const hoursSame = JSON.stringify(g.hours) === JSON.stringify(mine.hours);
  const hourSum = hs => hs ? hs.scores.map(r => r.reduce((a, v) => a + v, 0)).reduce((a, v) => a + v, 0) : 0;
  lines.push(`| hours (24 x 5, days) | ${hourSum(g.hours)} | ${hourSum(mine.hours)} | ${hoursSame ? 'yes' : 'NO'} |`);
  const c = g.costs || { scopes: [] };
  const med = x => x ? `${x.messages} msgs, ${x.repeaters.median} rep, ${(x.airtimeNs.median / 1e9).toFixed(2)} s` : '—';
  const mineScope = k => mine.costs.scopes.find(x => x.kind + (x.name || '') === k);
  for (const k of ['advert', 'private', 'fetchFlood']) lines.push(`| costs.${k} | ${med(c[k])} | ${med(mine.costs[k])} | ${compareCosts({ advert: null, private: null, fetchFlood: null, scopes: [], scopesUnder: 0, [k]: mine.costs[k] }, { scopes: [], scopesUnder: 0, [k]: c[k] }).length ? 'NO' : 'yes'} |`);
  for (const x of c.scopes || []) {
    const k = x.kind + (x.name || '');
    lines.push(`| costs scope ${k} | ${med(x)} | ${med(mineScope(k))} | ${compareCosts({ scopes: mineScope(k) ? [mineScope(k)] : [], scopesUnder: 0 }, { scopes: [x], scopesUnder: 0 }).length ? 'NO' : 'yes'} |`);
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
  const mine = countGroups(db, { window, blacklist: arg('blacklist') ? arg('blacklist').split(',') : [], scopes: arg('scopes') ? arg('scopes').split(',') : [] });
  console.log(table(mine, answer));
  const diff = compare(mine, answer);
  if (diff.length) { console.error('\nDifferent:\n  ' + diff.join('\n  ')); return 1; }
  console.log('\nThe same.');
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(1); });

module.exports = { countGroups, compare, compareCosts, table, timeOnAirNs, KEYS };
