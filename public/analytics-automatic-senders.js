/* === CoreScope — analytics-automatic-senders.js (#1645 M2, #1804 M2) ===
 * Analytics › Bots, from one GET /api/analytics/automatic-senders: senders
 * that answer commands (#1804 M1: replyRule, totals, senders) and channel
 * messages at a steady rhythm (#1645 M1: rule, entries), in one list.
 *
 * Rows. A sender row is one exact sender name from `senders`: it answers
 * commands (`answers`), has steady entries keyed by its name
 * (`steadyEntryIds`), or both. Steady entries not claimed by a sender row
 * are grouped as before (#1645): one row per stream (groupId, or channel
 * hash, first repeater and route class on an older server), led by its
 * newest run (a running one first), with the earlier runs under it.
 *
 * Views: All, Answer commands, Steady rhythm. Steady rhythm keeps the
 * Running / All switch and the old order (running first, then newest).
 * An older server without replyRule, or one with replyBots switched off,
 * has steady rows only: the page then is the steady list as before, with
 * a note that says why.
 *
 * Only shown while the server says the feature is on (/api/config/client
 * automaticSenders, window.MC_AUTOMATIC_SENDERS): otherwise there is no
 * tab, and a deep link makes no request and says so.
 *
 * Wording: the tab is called Bots, but nothing on it calls a sender a bot.
 * A row says what was measured: "answers commands from 6 senders", "every
 * 5 min".
 *
 * Deep link: #/analytics?tab=automatic-senders&view=answers|steady
 * &bot=<sender name>&as=<entryId>&asstate=running. view picks the list
 * (All is the default), bot opens a sender row, as opens the row holding
 * that run and selects the run, asstate=running shows running steady rows
 * only (an old link with asstate and no view opens Steady rhythm). Values
 * are only compared with ===. A name or id no row holds leaves the URL
 * (kept while the server is warming up). Hidden senders are never sent by
 * the server; the page says nothing about them.
 *
 * Refresh: the list is fetched again every minute while the tab is shown.
 * Rows are kept by key and only a row whose content changed is rebuilt;
 * the list is never rebuilt whole (500 rows draw in well under 50 ms).
 * Only rows out of place are moved, and the focus stays on its control
 * (or the same control in a rebuilt row). "Updated" says when the list
 * shown was made, and a failed refresh says so.
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup. Names from the network are wrapped in <bdi>.
 */
(function (root) {
  'use strict';

  var PATH = '/analytics/automatic-senders';
  var URL_PARAMS = ['as', 'asstate', 'view', 'bot'];
  var STATES = ['all', 'running'];
  var VIEWS = ['all', 'answers', 'steady'];
  var MAX_NAME = 32;
  var MAX_NAME_PARAM = 128;
  var MAX_SENDERS = 3;
  var MAX_CHANNELS = 8;
  var MAX_STARTS = 5;
  var REFRESH_MS = 60000;
  var NUM_COLS = 7;
  // The channel hash byte of #wardriving, left out by default: those
  // messages have a tab of their own.
  var WARDRIVING_HASH = '81';
  // The global time picker's values (analytics.js #analyticsTimeWindow),
  // carried over to the Wardriving tab's link.
  var WINDOWS = ['1h', '24h', '7d', '30d'];
  // The one text for a steady entry without a sender name, in the row and
  // in its detail. It states only what the row has (PR 1846 F2).
  var NO_NAME = 'No sender name';
  var DAY_MS = 86400e3;
  var INTRO = 'Senders that answer commands, and channel messages that arrive at a steady rhythm. A row says what was measured, not who sends.';

  function list(v) { return Array.isArray(v) ? v : []; }
  function num(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
  function str(v) { return v == null ? '' : String(v); }
  function fmtNum(n) { return num(n).toLocaleString('en-US'); }
  function plural(n, one, many) { return fmtNum(n) + ' ' + (n === 1 ? one : many); }
  function ms(iso) { var t = Date.parse(str(iso)); return isFinite(t) ? t : 0; }
  function isEntry(e) { return !!e && typeof e === 'object' && typeof e.id === 'string'; }
  function validId(id) { return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id); }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  // ---- steady entries (#1645) ----

  // The grouping key: one row per server stream key. groupId names it
  // (#1794): on a channel decrypted there the key is the sender name, whose
  // runs can show different first repeaters while two senders can show the
  // same one. An older server without groupId keys every stream by channel
  // hash, first repeater and route class, so those three group it.
  function groupKey(e) {
    if (validId(e.groupId)) return 'g|' + e.groupId;
    return str(e.channelHash).toUpperCase() + '|' + (e.heardDirectly === true ? 'direct' : str(e.firstHop).toUpperCase()) + '|' + str(e.routeClass);
  }

  // "scoped" for a sender whose messages carry transport codes (route types
  // 0 and 3, firmware docs/packet_format.md: a region scope). "route
  // unclear" when the server could not tell (mixed: observers disagree on a
  // message's header; unknown), so such a row never reads as a second,
  // unscoped sender (#1735 R1). Plain flood and direct, or no class from an
  // older server: nothing.
  function routeText(e) {
    if (e.routeClass === 'tflood' || e.routeClass === 'tdirect') return 'scoped';
    return e.routeClass === 'mixed' || e.routeClass === 'unknown' ? 'route unclear' : '';
  }

  // Running first, then the newest last message.
  function byNewest(a, b) {
    if ((a.running === true) !== (b.running === true)) return a.running === true ? -1 : 1;
    var d = ms(b.lastSeen) - ms(a.lastSeen);
    if (d) return d;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  // Pure: the API's entries as groups. O(n log n) over at most the
  // server's maxEntries (500).
  function groupEntries(entries) {
    var byKey = {};
    var order = [];
    list(entries).filter(isEntry).forEach(function (e) {
      var k = groupKey(e);
      if (!has(byKey, k)) { byKey[k] = []; order.push(k); }
      byKey[k].push(e);
    });
    var groups = order.map(function (k) {
      var runs = byKey[k].slice().sort(byNewest);
      // since: when its first run began (the Messages column counts every
      // run); runningRuns: Running counts senders, and a row can hold two.
      var g = { key: k, head: runs[0], runs: runs, running: runs[0].running === true, runningRuns: 0, messages: 0, since: '' };
      var first = 0;
      runs.forEach(function (r) {
        if (r.running === true) g.runningRuns++;
        g.messages += num(r.messages);
        var t = ms(r.since);
        if (t && (!first || t < first)) { first = t; g.since = str(r.since); }
      });
      return g;
    });
    return groups.sort(function (a, b) { return byNewest(a.head, b.head); });
  }

  // ---- sender rows (#1804) ----

  function hourList(v) {
    var a = list(v);
    var out = [];
    for (var i = 0; i < 24; i++) out.push(num(a[i]));
    return out;
  }

  // A number the server sent, or null when an older server sends none
  // (#1804 M3: the airtime with repeats).
  function numOrNull(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : null; }

  function dayList(v) {
    return list(v).filter(function (d) { return d && typeof d.date === 'string'; })
      .map(function (d) {
        return { date: d.date, listed: num(d.listed), all: num(d.all),
          listedRelayAirtimeMs: numOrNull(d.listedRelayAirtimeMs), allRelayAirtimeMs: numOrNull(d.allRelayAirtimeMs) };
      });
  }

  function cleanAnswers(a) {
    if (!a || typeof a !== 'object' || typeof a.askers !== 'number') return null;
    return {
      askers: num(a.askers), askersCapped: a.askersCapped === true, commandShare: Math.min(1, num(a.commandShare)),
      medianSec: num(a.medianSec), p90Sec: num(a.p90Sec), histogram: list(a.histogram).map(num),
      starts: list(a.starts).filter(function (s) { return s && typeof s.command === 'string' && s.command; }).slice(0, MAX_STARTS)
        .map(function (s) { return { command: s.command, count: num(s.count) }; }),
    };
  }

  function cleanSender(s) {
    if (!s || typeof s !== 'object' || typeof s.name !== 'string' || !s.name) return null;
    return {
      name: s.name, answers: cleanAnswers(s.answers),
      steadyEntryIds: list(s.steadyEntryIds).filter(function (id) { return typeof id === 'string'; }),
      messages: num(s.messages), airtimeMs: num(s.airtimeMs), relayAirtimeMs: numOrNull(s.relayAirtimeMs),
      channels: list(s.channels).filter(function (c) { return c && typeof c === 'object'; }).slice(0, MAX_CHANNELS)
        .map(function (c) { return { hash: str(c.hash).toUpperCase(), name: str(c.name), messages: num(c.messages), shareOfChannel: Math.min(1, num(c.shareOfChannel)) }; }),
      perDay: dayList(s.perDay), perHour: hourList(s.perHour), lastSeen: str(s.lastSeen),
      samplePackets: list(s.samplePackets),
    };
  }

  // What the server says about the answers part: 'on'; 'off' when
  // replyBots is switched off; 'old' for a server without the fields.
  function answersState(d) {
    var r = d && d.replyRule;
    if (!r || typeof r !== 'object' || !Array.isArray(d.senders)) return 'old';
    return r.enabled === false ? 'off' : 'on';
  }

  // Pure: one list for both kinds. Sender rows first (the server's order,
  // most messages first), then the steady groups no sender row claims.
  // O(rows + entries).
  function buildRows(d) {
    d = d || {};
    var groups = groupEntries(d.entries);
    var groupOfRun = {};
    groups.forEach(function (g) { g.runs.forEach(function (r) { groupOfRun[r.id] = g; }); });
    var claimed = {};
    var seen = {};
    var rows = [];
    if (answersState(d) === 'on') {
      d.senders.forEach(function (raw) {
        var s = cleanSender(raw);
        // One row per exact name: a repeated name keeps its first row.
        if (!s || has(seen, s.name)) return;
        seen[s.name] = true;
        var gs = [];
        s.steadyEntryIds.forEach(function (id) {
          var g = has(groupOfRun, id) ? groupOfRun[id] : null;
          if (g && !has(claimed, g.key)) { claimed[g.key] = true; gs.push(g); }
        });
        // Neither part: nothing to show (the server never sends such a row).
        if (!s.answers && !gs.length) return;
        gs.sort(function (a, b) { return byNewest(a.head, b.head); });
        rows.push(makeRow('n|' + s.name, s, gs));
      });
    }
    groups.forEach(function (g) { if (!has(claimed, g.key)) rows.push(makeRow('g|' + g.key, null, [g])); });
    return rows;
  }

  // A sender listed only for its steady rhythm whose messages are no longer
  // stored (its own count 0) counts the messages of its runs, as a row
  // without a sender name does, not "0" beside "Posts every 5 min" (#2081).
  // Any other sender keeps its own count, of the messages still stored.
  function makeRow(key, sender, groups) {
    var byRuns = !sender || (!sender.answers && groups.length > 0 && sender.messages === 0);
    var row = { key: key, sender: sender, answers: sender ? sender.answers : null, groups: groups, running: false, runningRuns: 0, runs: 0,
      byRuns: byRuns, messages: byRuns ? 0 : sender.messages, lastSeen: sender ? sender.lastSeen : '' };
    groups.forEach(function (g) {
      if (g.running) row.running = true;
      row.runningRuns += g.runningRuns;
      row.runs += g.runs.length;
      if (byRuns) row.messages += g.messages;
      if (ms(g.head.lastSeen) > ms(row.lastSeen)) row.lastSeen = str(g.head.lastSeen);
    });
    // A steady sender row: the newest of its runs leads, as in a group.
    row.head = groups.length ? groups[0].head : null;
    return row;
  }

  function findRun(rows, id) {
    for (var i = 0; i < rows.length; i++) {
      for (var g = 0; g < rows[i].groups.length; g++) {
        var runs = rows[i].groups[g].runs;
        for (var j = 0; j < runs.length; j++) if (runs[j].id === id) return { row: rows[i], group: rows[i].groups[g], run: runs[j] };
      }
    }
    return null;
  }

  function findName(rows, name) {
    for (var i = 0; i < rows.length; i++) if (rows[i].sender && rows[i].sender.name === name) return rows[i];
    return null;
  }

  // ---- view and deep link ----

  // The view from the hash's query parameters.
  function parseView(params) {
    params = params || {};
    var name = typeof params.bot === 'string' && params.bot.length <= MAX_NAME_PARAM ? params.bot : '';
    var view = VIEWS.indexOf(params.view) >= 0 ? params.view : 'all';
    // An old link (#1645) names only the Running switch: Steady rhythm.
    if (params.asstate === 'running' && !has(params, 'view')) view = 'steady';
    return { view: view, name: name, state: params.asstate === 'running' ? 'running' : 'all', id: validId(params.as) ? params.as : '' };
  }

  // The hash parameters for a view; defaults are left out.
  function viewParams(view) {
    return { view: view.view === 'all' ? '' : view.view, bot: view.name || '', asstate: view.state === 'running' ? 'running' : '', as: view.id || '' };
  }

  // Whether the Running switch and the steady order apply: the Steady
  // rhythm view, or a page with steady rows only.
  function steadyMode(view, state) { return view.view === 'steady' || state !== 'on'; }

  function rowVisible(row, view, state) {
    if (state === 'on' && view.view === 'answers' && !row.answers) return false;
    if (steadyMode(view, state)) {
      if (!row.groups.length) return false;
      if (view.state === 'running' && !row.running) return false;
    }
    return true;
  }

  // The row a view opens: the named sender's, else the one holding the run.
  function openRow(rows, view) {
    if (view.name) return findName(rows, view.name);
    if (view.id) { var hit = findRun(rows, view.id); return hit ? hit.row : null; }
    return null;
  }

  // The view against the data: a name or id no row holds is dropped (kept
  // while keepUnknown: the server is warming up and may not have rebuilt it
  // yet); a run of another row than the named sender's is dropped; an open
  // row the chosen list would hide widens the list so it can be seen.
  function resolveView(view, rows, keepUnknown, state) {
    state = state || 'on';
    var out = { view: VIEWS.indexOf(view.view) >= 0 ? view.view : 'all', name: view.name || '',
      state: STATES.indexOf(view.state) >= 0 ? view.state : 'all', id: view.id || '' };
    if (state !== 'on') out.view = 'all';
    var byName = out.name ? findName(rows, out.name) : null;
    var byRun = out.id ? findRun(rows, out.id) : null;
    if (out.name && !byName && keepUnknown !== true) out.name = '';
    if (out.id && !byRun && keepUnknown !== true) out.id = '';
    if (byName && byRun && byRun.row !== byName) out.id = '';
    var row = byName || (byRun ? byRun.row : null);
    if (row) {
      if (out.view === 'answers' && !row.answers) out.view = 'all';
      if (out.view === 'steady' && !row.groups.length) out.view = 'all';
      if (out.state === 'running' && !row.running) out.state = 'all';
    }
    if (!steadyMode(out, state)) out.state = 'all';
    return out;
  }

  // ---- texts ----

  function periodText(sec) {
    sec = num(sec);
    if (!sec) return '—';
    if (sec < 60) return Math.round(sec) + ' s';
    var m = Math.round(sec / 60);
    if (m < 60) return m + ' min';
    var h = Math.round(m / 6) / 10;
    return h + ' h';
  }

  // Seconds of an answer time: one decimal below 10 s, whole above.
  function secText(sec) {
    sec = num(sec);
    return (sec < 10 ? Math.round(sec * 10) / 10 : Math.round(sec)) + ' s';
  }

  // A share in whole percent; "<1 %" for a small one that is not zero;
  // "—" when there is nothing to share.
  function pctText(part, whole) {
    part = num(part); whole = num(whole);
    if (!whole) return '—';
    var p = part / whole * 100;
    if (p > 0 && p < 1) return '<1 %';
    return Math.round(Math.min(p, 100)) + ' %';
  }

  // Airtime of one transmission each, from milliseconds: seconds below
  // 10 min, as the plan reads ("289 s airtime"). Some airtime below half a
  // second is "<1 s", never a 0 (PR 1856 N2).
  function airtimeText(msv) {
    var s = num(msv) / 1000;
    if (s > 0 && s < 0.5) return '<1 s';
    if (s < 600) return Math.round(s) + ' s';
    var m = s / 60;
    if (m < 120) return Math.round(m) + ' min';
    return Math.round(m / 6) / 10 + ' h';
  }

  // A share in percent for a bar (0 when there is no whole).
  function share(part, whole) { return whole > 0 ? Math.min(100, num(part) / whole * 100) : 0; }

  // Pure (#1804 M3): per UTC day, the share of the senders listed in the
  // readable messages and, when the server counts it, in their airtime
  // with repeats; with the words of each value for the chart's numbers.
  function shareDays(perDay) {
    return dayList(perDay).map(function (x) {
      var hasAir = x.listedRelayAirtimeMs !== null && x.allRelayAirtimeMs !== null;
      return {
        date: x.date, msg: share(x.listed, x.all), msgText: pctText(x.listed, x.all) + ' (' + fmtNum(x.listed) + ' of ' + fmtNum(x.all) + ')',
        air: hasAir ? share(x.listedRelayAirtimeMs, x.allRelayAirtimeMs) : null,
        // listed messages but no repeater in any path: not known, never "0 s"
        airText: hasAir && x.listed > 0 && x.listedRelayAirtimeMs === 0 ? '— (no repeater identified for the senders listed)'
          : hasAir ? pctText(x.listedRelayAirtimeMs, x.allRelayAirtimeMs) + ' (' + airtimeText(x.listedRelayAirtimeMs) + ' of ' + airtimeText(x.allRelayAirtimeMs) + ')' : '',
      };
    });
  }

  // Pure (PR 1856 N2): the airtime shown for a sender, in the Airtime
  // column (text, and a note under it) and in its detail (facts). With
  // repeats when the server counts them and a repeater was identified;
  // otherwise the airtime of its own transmissions, said so when the
  // column counts repeats (repeats: hasRelayAirtime of the answer); '—'
  // when no airtime is known. Never a 0 that means "not known".
  function senderAirtime(s, repeats) {
    var rel = s.relayAirtimeMs, own = s.airtimeMs > 0;
    if (rel !== null && rel > 0) {
      return { text: airtimeText(rel), note: '',
        facts: airtimeText(rel) + ' of airtime with repeats' + (own ? ' (' + airtimeText(s.airtimeMs) + ' for its own transmissions)' : '') };
    }
    if (!own) return { text: '—', note: '(no airtime known)', facts: 'airtime not known' };
    var t = airtimeText(s.airtimeMs);
    if (rel === 0) return { text: t, note: '(own transmissions: no repeater identified)', facts: t + ' of airtime for its own transmissions (no repeater identified in the paths heard)' };
    if (repeats) return { text: t, note: '(own transmissions only)', facts: t + ' of airtime for its own transmissions' };
    return { text: t, note: '', facts: t + ' of airtime' };
  }

  // The Airtime column's name: what it counts (PR 1856 N2).
  function airtimeLabel(repeats) { return repeats ? 'Airtime with repeats' : 'Airtime'; }

  // Whether the answer counts the airtime with repeats (#1804 M3).
  function hasRelayAirtime(d) {
    var t = d && d.totals;
    return !!t && numOrNull(t.readableRelayAirtimeMs) !== null && numOrNull(t.listedRelayAirtimeMs) !== null;
  }

  function askersText(a) {
    if (a.askersCapped) return fmtNum(a.askers) + '+ senders';
    return plural(a.askers, 'sender', 'senders');
  }

  function answersText(a) { return 'Answers commands from ' + askersText(a); }

  // "Answers commands from 162 senders · median 10 s · 504 messages"
  function answerSummary(row) {
    if (!row.answers) return '';
    return answersText(row.answers) + ' · median ' + secText(row.answers.medianSec) + ' · ' + plural(row.messages, 'message', 'messages');
  }

  // "@name" is the server's token for a command addressed by name.
  function startText(cmd) { return cmd === '@name' ? 'addressed by name' : str(cmd); }

  function senderChannelText(c) { return c.name || 'hash ' + c.hash; }

  // "24 % of #ping": the share of that channel's readable messages.
  function channelShareText(c) { return pctText(c.shareOfChannel, 1) + ' of ' + senderChannelText(c); }

  // The hours of a day profile as shown: UTC, or shifted by the viewer's
  // offset of today when the site shows local times and the offset is whole
  // hours (the server counts whole UTC hours). offsetMin: minutes east of
  // UTC. The label names the offset only: days before a clock change had
  // another one, so it never says "your time".
  function hourProfile(perHour, offsetMin) {
    var h = hourList(perHour);
    var off = typeof offsetMin === 'number' && isFinite(offsetMin) ? offsetMin : 0;
    if (!off || off % 60 !== 0) return { hours: h, label: 'UTC' };
    var k = off / 60;
    var out = [];
    for (var i = 0; i < 24; i++) out.push(h[((i - k) % 24 + 24) % 24]);
    var sign = k > 0 ? '+' : '−';
    return { hours: out, label: 'UTC' + sign + Math.abs(k) };
  }

  function channelText(e) {
    var name = str(e.channelName);
    return name || 'hash ' + str(e.channelHash).toUpperCase();
  }

  // The first repeater as heard. A node is named only when the server
  // named it (one known, visible repeater with that prefix); the page never
  // resolves a prefix itself.
  function hopModel(e) {
    if (e.heardDirectly === true || !e.firstHop) return { text: 'heard directly', node: null };
    var n = e.firstHopNode;
    var node = null;
    if (n && /^[0-9a-f]{64}$/i.test(str(n.publicKey)) && n.name) {
      node = { name: capName(n.name), href: '#/nodes/' + str(n.publicKey).toLowerCase() };
    }
    return { text: str(e.firstHop).toUpperCase(), node: node };
  }

  function breaksText(n) { return n > 0 ? plural(n, 'break', 'breaks') : ''; }

  function stateText(e, fmt) {
    var s = e.running === true ? 'running' : 'stopped ' + fmt(e.stoppedAt || e.lastSeen);
    var b = breaksText(num(e.breaks));
    return b ? s + ', ' + b : s;
  }

  // chars: a string's characters as a reader sees them (grapheme clusters),
  // so a joined emoji (ZWJ sequence, flag, skin tone) stays whole; code
  // points where Intl.Segmenter is missing. Never UTF-16 units. The same
  // helper as chars() in relay-graph.js (PR 1722), to be shared later.
  var segmenter = null;
  function chars(s) {
    if (segmenter === null) {
      segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : false;
    }
    if (!segmenter) return Array.from(s);
    return Array.from(segmenter.segment(s), function (x) { return x.segment; });
  }

  // A name capped at MAX_NAME characters (#1735 R3). A name of at most
  // MAX_NAME UTF-16 units has no more characters than that.
  function capName(name) {
    var s = str(name);
    if (s.length <= MAX_NAME) return s;
    var c = chars(s);
    return c.length > MAX_NAME ? c.slice(0, MAX_NAME - 1).join('') + '…' : s;
  }

  function senderList(e) {
    return list(e.senders).filter(function (s) { return s && s.name; }).slice(0, MAX_SENDERS)
      .map(function (s) { return { name: capName(s.name), messages: num(s.messages) }; });
  }

  // The one sender name a steady group stands for (#1794); '' without a
  // name, or with more than one.
  function rowSender(e) {
    var s = senderList(e);
    return s.length === 1 ? s[0].name : '';
  }

  function sampleHashes(v) {
    return list(v).filter(function (h) { return typeof h === 'string' && /^[0-9a-f]{8,64}$/i.test(h); })
      .map(function (h) { return h.toLowerCase(); });
  }

  function excludedHashes(rule) {
    return list(rule && rule.excludedHashes).map(function (h) { return str(h).toUpperCase(); });
  }

  function ruleText(rule) {
    rule = rule || {};
    var excluded = excludedHashes(rule).map(function (h) { return h === WARDRIVING_HASH ? h + ' (#wardriving)' : h; });
    return 'On a channel decrypted here, a row is one sender name on that channel, whichever repeater relays each message first; its first repeater is the one that relayed most of its messages first since it was listed. Two senders with the same name on one channel count as one and may not be found; a sender that changes its name starts a new row. On any other channel, a row is one channel, the first repeater it was heard through, as heard, and whether it was scoped: a scoped sender sends its messages with a region code, and gets its own row. It is listed after ' +
      plural(num(rule.minPulses), 'message', 'messages') + ' spaced evenly between ' + periodText(rule.minPeriodSec) + ' and ' +
      periodText(rule.maxPeriodSec) + ' apart, at a rhythm that chance alone would give with a probability of at most ' +
      num(rule.maxChance) + '. A run stops after three missed messages or an hour of quiet. When the same sender, or the same channel and first repeater, start again, the newest run leads the row and the earlier runs are listed under it. ' +
      (excluded.length
        ? 'Left out: channel hash ' + excluded.join(', ') + '. A hash byte is shared by about 1 in 256 channel names, so other channels with that byte are left out too. '
        : 'No channel is left out. ') +
      'The channel name is shown only when a message was decrypted here, otherwise its hash. A repeater is named only when exactly one known repeater has that prefix; otherwise the prefix is shown. A rhythm that drifts by more than a few seconds may not be found. On a channel not decrypted here, two senders behind the same repeater may not be found, nor may a sender that many repeaters hear first, as its first repeater then changes from message to message.';
  }

  function quoted(a) { return list(a).map(function (w) { return '"' + str(w) + '"'; }).join(', '); }

  // The answers rule in words, with the values in force (replyRule).
  // repeats: the server counts the airtime with repeats (#1804 M3); the
  // words are those of the Airtime tab for the same score.
  function replyRuleText(rule, repeats) {
    rule = rule || {};
    var days = num(rule.windowDays) || 7;
    var prefixes = list(rule.commandPrefixes);
    var words = list(rule.commandWords);
    var parts = [
      'A sender answers commands when, in the last ' + plural(days, 'day', 'days') + ' (UTC days, today included), it sent at least ' +
        plural(num(rule.minMessages), 'message', 'messages') + ', at least ' + pctText(num(rule.minCommandShare), 1) + ' of them came within ' +
        secText(num(rule.maxDelaySec)) + ' after a command from another sender in the same channel, and those commands came from at least ' +
        plural(num(rule.minAskers), 'different sender', 'different senders') + '.',
      'A command is a message that starts with ' + (prefixes.length ? quoted(prefixes) : 'a command prefix') + ' and more (such as "/ping")' +
        (words.length ? ', or whose first word is one of ' + quoted(words) + ' and which has at most 4 words' : '') + '. A command is never counted as an answer.',
      rule.addressedByName === false
        ? 'Commands addressed by name are not counted on this site.'
        : 'A message whose first word is the start of a sender\'s name, in letters and digits, is a command addressed to that sender. It is matched on the start of the name only, so two senders with one name count as one.',
      'A row is one exact sender name: messages carry no sender key, so a sender that changes its name starts a new row, and two senders with one name count as one row.',
      'Each answer is timed from the newest command before it, not from the previous message, so two senders that answer one command do not disturb each other. How fast a sender answers is shown, but it never decides.',
      'Channels this site cannot read are only counted: without the channel key there is no sender and no text, so nothing can be found there.',
      repeats
        ? 'Messages count each message once. Airtime counts its repeats: the message\'s LoRa time on air multiplied by the number of different repeaters we could identify in the paths the observers heard. The sender\'s own transmission is not counted. A sender with no repeater identified in its messages\' paths shows the airtime of its own transmissions instead, marked so, and "—" means no airtime is known. These numbers can be too high or too low: a packet no observer heard is missing, a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is, and for a packet sent along a known route the repeaters still ahead in its path count, seen or not.'
        : 'Messages and airtime count each message once (one transmission, not its repeats).',
    ];
    return parts.join(' ');
  }

  // ---- model ----

  function counts(rows, state) {
    var c = { all: rows.length, answers: 0, steady: 0, running: 0 };
    rows.forEach(function (r) {
      if (r.answers) c.answers++;
      if (r.groups.length) c.steady++;
      c.running += r.runningRuns;
    });
    if (state !== 'on') c.all = c.steady;
    return c;
  }

  function sortRows(rows, view, state) {
    if (steadyMode(view, state)) return rows.slice().sort(function (a, b) { return byNewest(a.head, b.head); });
    // The server's order for sender rows (most messages first); groups
    // after them by messages, a running one first on a tie.
    return rows.map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
      var d = b.r.messages - a.r.messages;
      if (d) return d;
      if (a.r.running !== b.r.running) return a.r.running ? -1 : 1;
      return a.i - b.i;
    }).map(function (x) { return x.r; });
  }

  function kpis(d, c) {
    var t = (d && d.totals) || {};
    var readable = num(t.readableMessages);
    var listed = num(t.listedMessages);
    return [
      { key: 'answers', value: fmtNum(c.answers), label: c.answers === 1 ? 'sender answers commands' : 'senders answer commands' },
      { key: 'share', value: pctText(listed, readable), label: 'of readable messages come from the senders listed (' + fmtNum(listed) + ' of ' + fmtNum(readable) + ')' },
      // Listed messages, but no repeater in any path: not known, never "0 s".
      hasRelayAirtime(d) && listed > 0 && t.listedRelayAirtimeMs === 0
        ? { key: 'airtime', value: '—', label: 'of the airtime of readable messages, with their repeats: no repeater identified for the senders listed' }
        : hasRelayAirtime(d)
        ? { key: 'airtime', value: pctText(t.listedRelayAirtimeMs, t.readableRelayAirtimeMs), label: 'of the airtime of readable messages, with their repeats (' + airtimeText(t.listedRelayAirtimeMs) + ' of ' + airtimeText(t.readableRelayAirtimeMs) + ')' }
        : { key: 'airtime', value: pctText(t.listedAirtimeMs, t.readableAirtimeMs), label: 'of the airtime of readable messages (' + airtimeText(t.listedAirtimeMs) + ' of ' + airtimeText(t.readableAirtimeMs) + ')' },
      { key: 'unread', value: fmtNum(t.unreadableMessages), label: 'messages on channels this site cannot read: only counted' },
    ];
  }

  // Pure: what the tab shows. fmt formats an RFC3339 time.
  function buildModel(d, view, fmt) {
    d = d || {};
    var state = answersState(d);
    var all = buildRows(d);
    var c = counts(all, state);
    var rows = sortRows(all.filter(function (r) { return rowVisible(r, view, state); }), view, state);
    var days = num(d.replyRule && d.replyRule.windowDays) || 7;
    var from = str(d.coverageFrom);
    var restart = 'The list lives in the server\'s memory: a restart rebuilds it from the packets the server holds, so it never reaches further back than those.';
    // The answers period is UTC days, today included; when the server has
    // seen less than that, it is bounded by what it has seen (F5).
    var bounded = state === 'on' && !!from && ms(from) > windowStart(d, days);
    var answersPeriod = bounded ? 'since ' + fmt(from) : 'in the last ' + plural(days, 'day', 'days');
    var coverage;
    if (bounded) coverage = 'Answers and steady rhythm: seen since ' + fmt(from) + '. ' + restart;
    else {
      coverage = (state === 'on' ? 'Answers: the last ' + plural(days, 'day', 'days') + '. Steady rhythm: ' : '') +
        (from ? 'seen since ' + fmt(from) + '. ' : 'the server has not seen any data yet. ') + restart;
      coverage = coverage.charAt(0).toUpperCase() + coverage.slice(1);
    }
    var notes = [];
    if (state === 'off') notes.push('Finding senders that answer commands is switched off on this site, so only steady rhythms are listed.');
    if (state === 'old') notes.push('This server does not report senders that answer commands yet, so only steady rhythms are listed.');
    if (d.warmingUp === true) notes.push('The server is still rebuilding this list after a restart, so it may be incomplete.');
    // A linked row kept while warming up (resolveView) opens nothing yet:
    // the page fetches once a minute, so say how to open it (#1735 R4).
    if (d.warmingUp === true && (view.id || view.name) && !openRow(all, view)) notes.push('This link names a row that is not rebuilt yet. Reload in a minute to open the linked run or sender.');
    if (d.truncated === true) notes.push('The steady list is full and every entry in it is running, so new ones are not added until one stops.');
    if (d.coverageReduced === true) notes.push('A capacity limit on the server cut some evidence, so a sender may be missing or show fewer messages.');
    var empty = '';
    if (!rows.length) {
      if (steadyMode(view, state)) {
        empty = view.state === 'running' && c.steady
          ? 'None is running now. Choose All to see the ones that stopped.'
          : 'No channel messages at a steady rhythm' + (from ? ' seen since ' + fmt(from) + '.' : ' seen yet.');
      } else if (view.view === 'answers') {
        empty = 'No sender is listed as answering commands.';
      } else {
        empty = 'No sender is listed as answering commands, and no channel messages at a steady rhythm were seen.';
      }
    }
    return { rows: rows, all: all, state: state, counts: c, coverage: coverage, notes: notes, empty: empty, days: days, answersPeriod: answersPeriod,
      kpis: state === 'on' ? kpis(d, c) : [], rule: ruleText(d.rule), replyRule: state === 'on' ? replyRuleText(d.replyRule, hasRelayAirtime(d)) : '' };
  }

  // When the answers window begins: UTC midnight, days - 1 days before the
  // day of generatedAt (the server's clock; the viewer's when it is missing).
  function windowStart(d, days) {
    var now = ms(d.generatedAt) || Date.now();
    return Math.floor(now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
  }

  function errorText(err) {
    var status = err && err.status;
    if (status === 404) return 'The Bots tab is switched off on this server.';
    if (status === 503) return 'The list is not ready yet. Try again in a minute.';
    return 'Could not load the list. Try again in a minute.';
  }

  // The Wardriving tab's link, keeping the chosen time window (window=).
  function wardrivingHref(params) {
    var w = params && params.window;
    return '#/analytics?tab=wardriving' + (WINDOWS.indexOf(w) >= 0 ? '&window=' + w : '');
  }

  // ---- DOM ----
  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function txt(t) { return document.createTextNode(t); }
  // A name's own direction marks (embeddings, overrides and isolates) are
  // removed: a stray U+2069 ends the isolate around the name early, <bdi>
  // included, and an override after it turns the text (#1735 R2).
  var BIDI_MARKS = /[‪-‮⁦-⁩]/g;
  function bdi(text) { return h('bdi', 'as-name', str(text).replace(BIDI_MARKS, '')); }
  function isolate(text) { return '⁨' + capName(str(text).replace(BIDI_MARKS, '')) + '⁩'; }

  function hopNodes(e) {
    var m = hopModel(e);
    var frag = [];
    if (!m.node) {
      frag.push(h(m.text === 'heard directly' ? 'span' : 'code', m.text === 'heard directly' ? 'as-muted' : 'as-code', m.text));
      return frag;
    }
    var a = h('a');
    a.href = m.node.href;
    a.appendChild(bdi(m.node.name));
    frag.push(a, txt(' '), h('code', 'as-code', '(' + m.text + ')'));
    return frag;
  }

  function cell(tr, label, cls) {
    var td = h('td', cls);
    td.setAttribute('data-label', label);
    tr.appendChild(td);
    return td;
  }

  // A chart of bars from CSS variables only. Each series has a fill class
  // and a legend with its words, so colour is never the only sign. The
  // highest bar's value gives the scale; the numbers open as a table under
  // the chart (Numbers), for touch, keyboard and screen readers alike (the
  // bars themselves are hidden from screen readers).
  // makeChart() keeps its elements: update(opts) redraws the bars and the
  // numbers in place, so an open Numbers table stays open and its summary
  // keeps the focus across a refresh (N1).
  // opts: { cls, title, labels, series: [{ name, cls, values, texts }], axisEvery,
  // axisName, scaleText }. A series' texts, when given, are its values in
  // words (a share with its parts); scaleText(max) words the highest value.
  function makeChart() {
    var fig = h('figure', 'as-chart');
    var cap = h('figcaption', 'as-chart-title');
    var lg = h('ul', 'as-legend');
    var scale = h('p', 'as-scale');
    var bars = h('div', 'as-bars');
    bars.setAttribute('aria-hidden', 'true');
    var axis = h('div', 'as-axis');
    axis.setAttribute('aria-hidden', 'true');
    var nums = h('details', 'as-nums');
    nums.appendChild(h('summary', null, 'Numbers'));
    var t = h('table', null);
    nums.appendChild(t);
    [cap, scale, bars, axis, nums].forEach(function (x) { fig.appendChild(x); });
    function update(opts) {
      var series = opts.series;
      fig.className = 'as-chart ' + (opts.cls || '');
      cap.textContent = opts.title;
      lg.textContent = '';
      if (series.length > 1) {
        series.forEach(function (s) {
          var li = h('li', null);
          li.appendChild(h('span', 'as-swatch ' + s.cls, null));
          li.appendChild(txt(s.name));
          lg.appendChild(li);
        });
        if (lg.parentNode !== fig) fig.insertBefore(lg, scale);
      } else if (lg.parentNode === fig) fig.removeChild(lg);
      var max = 0;
      opts.labels.forEach(function (_, i) {
        var sum = 0;
        series.forEach(function (s) { sum += num(s.values[i]); });
        if (sum > max) max = sum;
      });
      scale.textContent = 'Highest: ' + (opts.scaleText ? opts.scaleText(max) : fmtNum(max));
      bars.textContent = '';
      axis.textContent = '';
      var every = opts.axisEvery || 1;
      opts.labels.forEach(function (label, i) {
        var col = h('div', 'as-col');
        col.title = label + ': ' + series.map(function (s) { return s.name + ' ' + valueText(s, i); }).join(', ');
        // The first series sits at the bottom of the stack.
        for (var k = series.length - 1; k >= 0; k--) {
          var v = num(series[k].values[i]);
          var seg = h('div', 'as-seg ' + series[k].cls, null);
          seg.style.height = (max ? v / max * 100 : 0) + '%';
          col.appendChild(seg);
        }
        bars.appendChild(col);
        axis.appendChild(h('span', 'as-tick', i % every === 0 ? label : ''));
      });
      // The table holds no control: its rows are simply written again.
      t.textContent = '';
      var hr = h('tr');
      var corner = h('th', null, opts.axisName || '');
      corner.scope = 'col';
      hr.appendChild(corner);
      series.forEach(function (s) { hr.appendChild(h('th', null, s.name)); });
      t.appendChild(hr);
      opts.labels.forEach(function (label, i) {
        var tr = h('tr');
        var rh = h('th', null, label);
        rh.scope = 'row';
        tr.appendChild(rh);
        series.forEach(function (s) { tr.appendChild(h('td', null, valueText(s, i))); });
        t.appendChild(tr);
      });
    }
    return { el: fig, update: update };
  }

  // The element of charts[key], made on first use and updated in place.
  function chartIn(charts, key, opts) {
    var c = charts[key] || (charts[key] = makeChart());
    c.update(opts);
    return c.el;
  }

  function valueText(s, i) { return s.texts ? str(s.texts[i]) : fmtNum(num(s.values[i])); }

  function pctScale(max) { return Math.round(max) + ' %'; }

  function dayLabel(date) { return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(5) : date; }

  function hourLabels() {
    var out = [];
    for (var i = 0; i < 24; i++) out.push((i < 10 ? '0' : '') + i);
    return out;
  }

  function histogramLabels(n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(i * 5 + '–' + (i + 1) * 5 + ' s');
    return out;
  }

  // ---- the row and its detail ----

  function senderCell(td, row) {
    if (row.sender) { td.appendChild(bdi(capName(row.sender.name))); return; }
    var e = row.head;
    var name = rowSender(e);
    if (name) td.appendChild(bdi(name));
    else td.appendChild(h('span', 'as-muted', senderList(e).length > 1 ? 'more than one sender name' : NO_NAME));
    if (routeText(e)) td.appendChild(h('span', 'as-sub', routeText(e)));
  }

  function whatCell(td, row, fmt) {
    if (row.answers) {
      td.appendChild(txt(answersText(row.answers)));
      // Its steady rhythm too, and whether that still runs (F3).
      if (row.head) {
        var also = h('span', 'as-sub as-also');
        also.appendChild(h('span', 'as-dot' + (row.running ? ' as-dot-on' : ''), null));
        also.appendChild(txt((row.running ? 'also posts every ' : 'also posted every ') + periodText(row.head.periodSec) + ' · ' + stateText(row.head, fmt)));
        td.appendChild(also);
      }
      return;
    }
    var e = row.head;
    if (!e) return;
    td.appendChild(h('span', 'as-dot' + (row.running ? ' as-dot-on' : ''), null));
    td.appendChild(txt((row.sender ? 'Posts every ' : 'Every ') + periodText(e.periodSec)));
    td.appendChild(h('span', 'as-sub as-state', stateText(e, fmt)));
    if (!row.sender) {
      var since = h('span', 'as-sub', 'since ');
      since.appendChild(h('span', 'as-since', fmt(row.groups[0].since)));
      td.appendChild(since);
    }
  }

  // The channels a sender's cell names (#1964): the two with the most
  // messages (the list is in that order), except that a channel with
  // SHARE_SHOWN or more of its own channel's messages takes the second place
  // (the highest share among the channels after the first; the list order on
  // a tie), so a high share is never behind "+N more". A second place that
  // already has such a share is only given up to a higher one. Shown in list
  // order.
  var SHARE_SHOWN = 0.25;
  function channelPicks(channels) {
    var list = Array.isArray(channels) ? channels : [];
    if (list.length <= 2) return { shown: list.slice(), more: 0 };
    var second = 1, best = -1;
    for (var i = 1; i < list.length; i++) {
      var sh = num(list[i].shareOfChannel);
      if (sh >= SHARE_SHOWN && sh > best) { best = sh; second = i; }
    }
    return { shown: [list[0], list[second]], more: list.length - 2 };
  }

  function channelNameNode(c) {
    return c.name ? bdi(capName(c.name)) : h('span', 'as-code', senderChannelText(c));
  }

  function channelCell(td, row, isOpen, onToggle) {
    // A steady sender with no stored message shows its run's channel, as a
    // row without a sender name does (#2081).
    if (row.sender && !(row.byRuns && !row.sender.channels.length)) {
      var picks = channelPicks(row.sender.channels);
      if (!picks.shown.length) { td.appendChild(h('span', 'as-muted', '—')); return; }
      if (picks.shown.length === 1) {
        td.appendChild(channelNameNode(picks.shown[0]));
        td.appendChild(h('span', 'as-sub', pctText(picks.shown[0].shareOfChannel, 1) + ' of the channel'));
        return;
      }
      picks.shown.forEach(function (c, i) {
        if (i) td.appendChild(txt(', '));
        td.appendChild(channelNameNode(c));
        td.appendChild(txt(' ' + pctText(c.shareOfChannel, 1)));
      });
      if (picks.more) moreButton(td, picks.more, row, isOpen, onToggle);
      return;
    }
    // A row of runs only: the distinct channels of its groups, newest first
    // (#2099). One channel: its name and the first repeater of the newest
    // run, as before. More: up to two names and "+N more", and no first
    // repeater, as it would belong to only one of them.
    var chans = groupChannels(row.groups.length ? row.groups : [{ head: row.head }]);
    if (chans.length === 1) {
      var e = row.head;
      td.appendChild(channelHeadNode(e));
      var hop = h('span', 'as-sub as-hop', e.heardDirectly === true || !e.firstHop ? '' : 'first repeater ');
      hopNodes(e).forEach(function (n) { hop.appendChild(n); });
      td.appendChild(hop);
      return;
    }
    chans.slice(0, 2).forEach(function (c, i) {
      if (i) td.appendChild(txt(', '));
      td.appendChild(channelHeadNode(c));
    });
    if (chans.length > 2) moreButton(td, chans.length - 2, row, isOpen, onToggle);
  }

  // The newest run of each distinct channel among the groups, in group order.
  function groupChannels(groups) {
    var seen = {}, out = [];
    groups.forEach(function (g) {
      var k = str(g.head.channelHash).toUpperCase() || channelText(g.head);
      if (!has(seen, k)) { seen[k] = true; out.push(g.head); }
    });
    return out;
  }

  function channelHeadNode(e) {
    return e.channelName ? bdi(capName(e.channelName)) : h('span', 'as-code', channelText(e));
  }

  // ", +N more": opens the row, as the row's own More button does.
  function moreButton(td, n, row, isOpen, onToggle) {
    td.appendChild(txt(', '));
    var more = h('button', 'as-more-channels', '+' + n + ' more');
    more.type = 'button';
    more.setAttribute('aria-expanded', String(isOpen));
    // Its visible text first, so it is not a second button with the row's
    // own name and voice control finds it.
    more.setAttribute('aria-label', '+' + n + ' more ' + (n === 1 ? 'channel' : 'channels') + ': ' + toggleLabel(row, isOpen));
    more.addEventListener('click', function () { onToggle(row, isOpen); });
    td.appendChild(more);
  }

  // The More button's name: the name capped like the cell, isolated
  // (U+2068 ... U+2069) because an attribute cannot hold a <bdi>, and
  // without the name's own direction marks (#1735 R2).
  function toggleLabel(row, isOpen) {
    var verb = isOpen ? 'Hide' : 'Show';
    if (row.sender) return verb + ' details of ' + isolate(row.sender.name);
    var e = row.head;
    var from = rowSender(e);
    return verb + ' details and runs of ' + isolate(channelText(e)) + (from ? ' from ' + isolate(from) : '') + (routeText(e) ? ', ' + routeText(e) : '');
  }

  function rowTr(row, isOpen, fmt, onToggle, ctx) {
    var tr = h('tr', 'as-row' + (row.running ? ' as-running' : '') + (row.answers ? ' as-answers' : ''));
    tr.dataset.key = row.key;
    if (row.head) tr.dataset.id = row.head.id;
    senderCell(cell(tr, 'Sender', 'as-sender'), row);
    whatCell(cell(tr, 'Measured', 'as-what'), row, fmt);
    cell(tr, 'Median answer', 'as-num as-median' + (row.answers ? '' : ' as-na')).textContent = row.answers ? secText(row.answers.medianSec) : '—';
    var m = cell(tr, 'Messages', 'as-num as-msgs');
    m.textContent = fmtNum(row.messages);
    if (row.byRuns && row.runs > 1) m.appendChild(h('span', 'as-sub', 'in ' + plural(row.runs, 'run', 'runs')));
    channelCell(cell(tr, 'Channels', 'as-channel'), row, isOpen, onToggle);
    var ac = cell(tr, airtimeLabel(ctx.repeats), 'as-num as-air' + (row.sender ? '' : ' as-na'));
    if (row.sender) {
      var air = senderAirtime(row.sender, ctx.repeats);
      ac.textContent = air.text;
      if (air.note) ac.appendChild(h('span', 'as-sub', air.note));
    } else ac.textContent = '—';
    var btn = h('button', 'as-toggle', isOpen ? 'Less' : 'More');
    btn.type = 'button';
    btn.dataset.key = row.key;
    if (row.head) btn.dataset.id = row.head.id;
    btn.setAttribute('aria-expanded', String(isOpen));
    btn.setAttribute('aria-label', toggleLabel(row, isOpen));
    btn.addEventListener('click', function () { onToggle(row, isOpen); });
    cell(tr, '', 'as-more').appendChild(btn);
    return tr;
  }

  function runSummary(r, fmt) {
    return fmt(r.since) + ' – ' + (r.running === true ? 'now' : fmt(r.stoppedAt || r.lastSeen)) + ' · every ' + periodText(r.periodSec) +
      ' · ' + plural(num(r.messages), 'message', 'messages') + (num(r.breaks) ? ' · ' + breaksText(num(r.breaks)) : '');
  }

  function packetLinks(hashes) {
    var pp = h('p', 'as-packets');
    if (!hashes.length) { pp.textContent = 'None of its packets is still stored.'; return pp; }
    pp.appendChild(txt('Newest packets: '));
    hashes.forEach(function (hs, i) {
      if (i) pp.appendChild(txt(' '));
      var a = h('a', 'as-code', hs.slice(0, 8));
      a.href = '#/packets/' + hs;
      a.title = hs;
      pp.appendChild(a);
    });
    return pp;
  }

  // One steady group: the selected run's facts, sender names and packets,
  // and every run as a button (#1645).
  function steadyDetail(g, selId, fmt, onPick, withHop) {
    var box = h('div', 'as-steady');
    var sel = (selId && g.runs.filter(function (r) { return r.id === selId; })[0]) || g.head;
    var facts = 'Every ' + periodText(sel.periodSec) + ', give or take ' + (Math.round(num(sel.jitterSec) * 10) / 10) + ' s';
    if (num(sel.typicalBytes)) facts += ' · mostly ' + num(sel.typicalBytes) + ' bytes';
    facts += ' · ' + plural(num(sel.messages), 'message', 'messages') + ' · ' + channelText(sel);
    box.appendChild(h('p', 'as-facts', facts));
    if (withHop) {
      var hp = h('p', 'as-hop-line', 'First repeater, as heard: ');
      hopNodes(sel).forEach(function (n) { hp.appendChild(n); });
      box.appendChild(hp);
    }
    var senders = senderList(sel);
    var sp = h('p', 'as-senders');
    if (senders.length) {
      sp.appendChild(txt('Sender names in messages decrypted here: '));
      senders.forEach(function (s, i) {
        if (i) sp.appendChild(txt(', '));
        sp.appendChild(bdi(s.name));
        sp.appendChild(txt(' (' + fmtNum(s.messages) + ')'));
      });
    } else {
      sp.textContent = NO_NAME + '.';
    }
    box.appendChild(sp);
    box.appendChild(packetLinks(sampleHashes(sel.samplePackets)));
    box.appendChild(h('p', 'as-runs-title', g.runs.length > 1 ? plural(g.runs.length, 'run', 'runs') + ', newest first' : 'One run'));
    var ul = h('ul', 'as-runs');
    g.runs.forEach(function (r) {
      var li = h('li', 'as-run');
      li.dataset.id = r.id;
      if (r.id === sel.id) li.setAttribute('aria-current', 'true');
      var b = h('button', 'as-run-btn', runSummary(r, fmt));
      b.type = 'button';
      b.dataset.id = r.id;
      b.setAttribute('aria-pressed', String(r.id === sel.id));
      b.addEventListener('click', function () { onPick(r.id); });
      li.appendChild(b);
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  // The parts of a sender's detail, in order. Its charts come from charts
  // (kept by the detail row) and are updated in place (N1).
  function senderDetail(row, view, fmt, onPick, ctx, charts) {
    var s = row.sender;
    var out = [];
    function section(title) { out.push(h('h4', 'as-detail-title', title)); }
    var a = row.answers;
    if (a) {
      section('Answer commands');
      out.push(h('p', 'as-facts', answersText(a) + ': ' + pctText(a.commandShare, 1) + ' of its ' + plural(row.messages, 'message', 'messages') +
        ' came within ' + secText(ctx.maxDelaySec) + ' after a command from another sender. Median answer ' + secText(a.medianSec) +
        ', nine in ten within ' + secText(a.p90Sec) + '.'));
      if (a.starts.length) {
        var st = h('p', 'as-starts', 'What its answers follow: ');
        a.starts.forEach(function (x, i) {
          if (i) st.appendChild(txt(', '));
          st.appendChild(h(x.command === '@name' ? 'span' : 'code', x.command === '@name' ? null : 'as-code', startText(x.command)));
          st.appendChild(txt(' (' + fmtNum(x.count) + ')'));
        });
        out.push(st);
      }
      if (a.histogram.length) {
        out.push(chartIn(charts, 'hist', { cls: 'as-chart-hist', title: 'Time from command to answer', labels: histogramLabels(a.histogram.length), axisName: 'Time',
          series: [{ name: 'Answers', cls: 'as-fill-main', values: a.histogram }], axisEvery: 3 }));
      }
    }
    section('Messages');
    // The sender's own count for the period, beside its charts: a row that
    // counts its runs (#2081) still says 0 here when none is stored.
    out.push(h('p', 'as-facts', plural(row.sender.messages, 'message', 'messages') + ' ' + ctx.period +
      ' · ' + senderAirtime(s, ctx.repeats).facts + (s.lastSeen ? ' · last heard ' + fmt(s.lastSeen) : '')));
    if (s.perDay.length) {
      out.push(chartIn(charts, 'day', { cls: 'as-chart-day', title: 'Messages per day (UTC)', axisName: 'Day', labels: s.perDay.map(function (x) { return dayLabel(x.date); }),
        series: [{ name: 'Messages', cls: 'as-fill-main', values: s.perDay.map(function (x) { return x.listed; }) }] }));
    }
    var hp = hourProfile(s.perHour, ctx.offsetMin);
    out.push(chartIn(charts, 'hour', { cls: 'as-chart-hour', title: 'Messages per hour of the day (' + hp.label + ')', axisName: 'Hour', labels: hourLabels(),
      series: [{ name: 'Messages', cls: 'as-fill-main', values: hp.hours }], axisEvery: 6 }));
    if (s.channels.length) {
      section('Channels');
      var ul = h('ul', 'as-channels');
      s.channels.forEach(function (c) {
        var li = h('li', null);
        if (c.name) li.appendChild(bdi(capName(c.name))); else li.appendChild(h('span', 'as-code', senderChannelText(c)));
        li.appendChild(txt(': ' + plural(c.messages, 'message', 'messages') + ', ' + pctText(c.shareOfChannel, 1) + ' of the channel\'s readable messages'));
        ul.appendChild(li);
      });
      out.push(ul);
    }
    row.groups.forEach(function (g) {
      section('Steady rhythm');
      out.push(steadyDetail(g, view.id, fmt, onPick, true));
    });
    out.push(packetLinks(sampleHashes(s.samplePackets)));
    return out;
  }

  // A row's detail <tr>, kept while the row stays open: a change redraws
  // its parts, the charts in place, and places them with as few moves as
  // possible, so a chart that stays is never moved (N1).
  function makeDetail(key) {
    var tr = h('tr', 'as-detail');
    tr.dataset.key = key;
    var td = h('td');
    td.colSpan = NUM_COLS;
    var box = h('div', 'as-detail-body');
    td.appendChild(box);
    tr.appendChild(td);
    var charts = {};
    return {
      tr: tr,
      update: function (row, view, fmt, onPick, ctx) {
        placeChildren(box, row.sender ? senderDetail(row, view, fmt, onPick, ctx, charts) : [steadyDetail(row.groups[0], view.id, fmt, onPick, true)]);
      },
    };
  }

  // A row's signature: what its <tr> shows. A row whose signature did not
  // change keeps its element on a redraw.
  function rowSig(row, isOpen, ctx) {
    return JSON.stringify([row.sender && [row.sender.name, row.sender.messages, row.sender.airtimeMs, row.sender.relayAirtimeMs, row.sender.channels],
      row.answers && [row.answers.askers, row.answers.askersCapped, row.answers.medianSec],
      row.groups.map(function (g) { return [g.messages, g.since, g.runs.length, g.head]; }), row.running, isOpen, ctx.repeats]);
  }

  function detailSig(row, view, ctx) {
    return JSON.stringify([row.sender, row.groups.map(function (g) { return g.runs; }), view.id, ctx.period, ctx.offsetMin, ctx.repeats]);
  }

  // Which wanted positions keep their element where it is: the longest run
  // of elements already in the wanted order (longest increasing subsequence
  // of their current positions; -1 for a new element). O(n log n).
  function keptInPlace(pos) {
    var tails = []; // index in pos of the smallest tail of each length
    var prev = new Array(pos.length);
    for (var i = 0; i < pos.length; i++) {
      if (pos[i] < 0) continue;
      var lo = 0, hi = tails.length;
      while (lo < hi) { var mid = (lo + hi) >> 1; if (pos[tails[mid]] < pos[i]) lo = mid + 1; else hi = mid; }
      prev[i] = lo ? tails[lo - 1] : -1;
      tails[lo] = i;
    }
    var stay = {};
    for (var k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) stay[k] = true;
    return stay;
  }

  // Puts parent's children in the order of want with as few moves as
  // possible: elements not wanted any more are taken out first, then only
  // the elements out of place are moved (a moved element loses the focus).
  function placeChildren(parent, want) {
    var keep = new Set(want);
    var kids = parent.children;
    for (var i = kids.length - 1; i >= 0; i--) if (!keep.has(kids[i])) parent.removeChild(kids[i]);
    var at = new Map();
    for (i = 0; i < kids.length; i++) at.set(kids[i], i);
    var stay = keptInPlace(want.map(function (el) { return at.has(el) ? at.get(el) : -1; }));
    var next = null;
    for (i = want.length - 1; i >= 0; i--) {
      if (!stay[i]) parent.insertBefore(want[i], next);
      next = want[i];
    }
  }

  // The table, kept between draws: rows by key, rebuilt only when their
  // signature changed, moved only when out of place. O(rows log rows).
  function makeTable() {
    var t = h('table', 'as-table');
    var cap = h('caption', 'sr-only', '');
    t.appendChild(cap);
    var thead = h('thead');
    var hr = h('tr');
    var airTh = null;
    ['Sender', 'What was measured', 'Median answer', 'Messages', 'Channels', 'Airtime', ''].forEach(function (label) {
      var th = h('th', null, label);
      if (label === 'Airtime') airTh = th;
      th.scope = 'col';
      // The More column: named for screen readers only.
      if (!label) th.appendChild(h('span', 'sr-only', 'Details'));
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    t.appendChild(thead);
    var tbody = h('tbody');
    t.appendChild(tbody);
    var kept = {}; // key -> { tr, sig, det, dsig }
    return {
      el: t,
      body: tbody,
      update: function (rows, view, open, fmt, onToggle, onPick, ctx) {
        cap.textContent = 'Senders listed, ' + plural(rows.length, 'row', 'rows');
        airTh.textContent = airtimeLabel(ctx.repeats);
        var want = [];
        var next = {};
        rows.forEach(function (row) {
          var isOpen = open === row;
          var k = kept[row.key];
          var sig = rowSig(row, isOpen, ctx);
          var rec = k && k.sig === sig ? k : { tr: rowTr(row, isOpen, fmt, onToggle, ctx), sig: sig, det: null, dsig: '' };
          if (k && rec !== k) { rec.det = k.det; rec.dsig = k.dsig; }
          if (isOpen) {
            var ds = detailSig(row, view, ctx);
            if (!rec.det) rec.det = makeDetail(row.key);
            if (rec.dsig !== ds) { rec.det.update(row, view, fmt, onPick, ctx); rec.dsig = ds; }
          } else { rec.det = null; rec.dsig = ''; }
          next[row.key] = rec;
          want.push(rec.tr);
          if (rec.det) want.push(rec.det.tr);
        });
        kept = next;
        placeChildren(tbody, want);
      },
    };
  }

  // ---- focus across a refresh (F1) ----

  function inside(n, rootEl) {
    for (; n; n = n.parentNode) if (n === rootEl) return true;
    return false;
  }

  function sameControl(a, b) {
    return a.tagName === b.tagName && a.className === b.className && str(a.href) === str(b.href) && str(a.dataset && a.dataset.id) === str(b.dataset && b.dataset.id);
  }

  function controls(n, like, out) {
    out = out || [];
    var kids = n.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (sameControl(kids[i], like)) out.push(kids[i]);
      controls(kids[i], like, out);
    }
    return out;
  }

  // Where the focus is in the table: the row (or detail) by key, and which
  // control in it. null when the focus is elsewhere.
  function focusMark(tbody) {
    var a = typeof document !== 'undefined' ? document.activeElement : null;
    if (!a || !inside(a, tbody)) return null;
    var tr = a;
    while (tr && !(tr.tagName === 'TR' && tr.parentNode === tbody)) tr = tr.parentNode;
    if (!tr) return null;
    return { el: a, key: tr.dataset.key, cls: tr.className, n: controls(tr, a).indexOf(a), like: a };
  }

  // After a draw: the focused control was kept, or the same control in the
  // rebuilt row gets the focus, without scrolling.
  function restoreFocus(tbody, mark) {
    if (!mark || document.activeElement === mark.el) return;
    var kids = tbody.children;
    for (var i = 0; i < kids.length; i++) {
      var tr = kids[i];
      if (tr.dataset.key !== mark.key || (tr.className.indexOf('as-detail') >= 0) !== (mark.cls.indexOf('as-detail') >= 0)) continue;
      var c = controls(tr, mark.like);
      var again = c[mark.n] || c[c.length - 1];
      if (again) again.focus({ preventScroll: true });
      return;
    }
  }

  function hashParams(getHash) {
    var hs = String(getHash() || '');
    var q = hs.indexOf('?') >= 0 ? hs.slice(hs.indexOf('?') + 1) : '';
    var out = {};
    if (q && typeof URLSearchParams !== 'undefined') new URLSearchParams(q).forEach(function (v, k) { out[k] = v; });
    return out;
  }

  function defaultSetHash(hs) {
    try { root.history.replaceState(root.history.state, '', hs); } catch (e) { /* Safari throttles replaceState */ }
  }

  function defaultFmt(iso) {
    if (!iso) return '—';
    if (typeof root.formatAbsoluteTimestamp === 'function') return root.formatAbsoluteTimestamp(iso);
    var d = new Date(iso);
    return isFinite(d.getTime()) ? d.toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '—';
  }

  // Minutes east of UTC for the hour profile: 0 when the site shows UTC.
  // Shared as offsetMinutes with Analytics › Airtime's hours (#1977).
  function defaultOffset() {
    var tz = typeof root.getTimestampTimezone === 'function' ? root.getTimestampTimezone() : 'local';
    return tz === 'utc' ? 0 : -new Date().getTimezoneOffset();
  }

  // Whether this device's time zone changes to or from summer time: its
  // offset on 1 January and 1 July of this year differ. false when the
  // site shows UTC. Shared as summerTime with the hours (#1977).
  function defaultSummerTime() {
    var tz = typeof root.getTimestampTimezone === 'function' ? root.getTimestampTimezone() : 'local';
    if (tz === 'utc') return false;
    var y = new Date().getFullYear();
    return new Date(y, 0, 1).getTimezoneOffset() !== new Date(y, 6, 1).getTimezoneOffset();
  }

  // Whether the server has the feature on, from /api/config/client (roles.js).
  function defaultEnabled() {
    return Promise.resolve(root.MeshConfigReady).catch(function () {}).then(function () { return root.MC_AUTOMATIC_SENDERS === true; });
  }

  // The KPI tiles and the two charts above the list, kept between draws:
  // the tiles are written again, the charts updated in place (N1).
  function makeOverview() {
    var box = h('div', 'as-overview');
    var tiles = h('div', 'as-kpis');
    var charts = h('div', 'as-charts');
    var kept = {};
    return {
      el: box,
      update: function (d, model, ctx) {
        if (model.state !== 'on') { box.textContent = ''; return; }
        tiles.textContent = '';
        model.kpis.forEach(function (k) {
          var tile = h('div', 'as-kpi as-kpi-' + k.key);
          tile.appendChild(h('span', 'as-kpi-value', k.value));
          tile.appendChild(h('span', 'as-kpi-label', k.label));
          tiles.appendChild(tile);
        });
        var t = d.totals || {};
        var days = dayList(t.perDay);
        var want = [];
        if (days.length) {
          want.push(chartIn(kept, 'day', { cls: 'as-chart-day', title: 'Messages per day (UTC)', axisName: 'Day', labels: days.map(function (x) { return dayLabel(x.date); }),
            series: [{ name: 'From the senders listed', cls: 'as-fill-main', values: days.map(function (x) { return x.listed; }) },
              { name: 'Other readable messages', cls: 'as-fill-rest', values: days.map(function (x) { return Math.max(0, x.all - x.listed); }) }] }));
          // #1804 M3: the share over time, of messages and (when counted) of
          // the airtime with repeats
          var sd = shareDays(t.perDay);
          var labels = sd.map(function (x) { return dayLabel(x.date); });
          want.push(chartIn(kept, 'share', { cls: 'as-chart-share', title: 'Share of readable messages from the senders listed, per day (UTC)', axisName: 'Day', labels: labels,
            scaleText: pctScale, series: [{ name: 'Senders listed', cls: 'as-fill-main', values: sd.map(function (x) { return x.msg; }), texts: sd.map(function (x) { return x.msgText; }) }] }));
          if (hasRelayAirtime(d) && sd.every(function (x) { return x.air !== null; })) {
            want.push(chartIn(kept, 'airshare', { cls: 'as-chart-airshare', title: 'Share of the airtime with repeats, per day (UTC)', axisName: 'Day', labels: labels,
              scaleText: pctScale, series: [{ name: 'Senders listed', cls: 'as-fill-main', values: sd.map(function (x) { return x.air; }), texts: sd.map(function (x) { return x.airText; }) }] }));
          }
        }
        var hp = hourProfile(t.perHour, ctx.offsetMin);
        want.push(chartIn(kept, 'hour', { cls: 'as-chart-hour', title: 'Messages of the senders listed, per hour of the day (' + hp.label + ')', axisName: 'Hour', labels: hourLabels(),
          series: [{ name: 'Messages', cls: 'as-fill-main', values: hp.hours }], axisEvery: 6 }));
        placeChildren(charts, want);
        placeChildren(box, [tiles, charts]);
      },
    };
  }

  // The refresh of the newest render (tests, a pull to refresh), and the
  // render generation: an older render's timer stops.
  var activeRefresh = null;
  var renderGen = 0;

  // render draws the tab into el from fetchJSON(path, opts), the app's
  // cached api(). Nothing is requested while the feature is off. An answer
  // that arrives after the user left the tab (current() false) is dropped.
  // deps (tests): enabled, getHash, setHash, urlState, fmt, offsetMin,
  // refreshMs (0: no timer).
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var fmt = deps.fmt || defaultFmt;
    var enabled = deps.enabled || defaultEnabled;
    var refreshMs = typeof deps.refreshMs === 'number' ? deps.refreshMs : REFRESH_MS;
    var live = function () { return el.isConnected && (!current || current()); };
    var gen = ++renderGen;
    function say(cls, text) { el.textContent = ''; el.appendChild(h('div', 'text-center text-muted ' + cls, text)); }
    say('as-loading', 'Loading…');
    return Promise.resolve().then(enabled).then(function (on) {
      if (!live()) return;
      if (!on) { say('as-off', 'The Bots tab is not switched on for this site.'); return; }
      // retry503:false: no minute of retries; the text below says to try again.
      return Promise.resolve(fetchJSON(PATH, { ttl: 30000, retry503: false })).then(function (d0) {
        if (!live()) return;
        mount(d0 || {});
      }, function (err) {
        if (!live()) return;
        say('as-error', errorText(err));
      });
    });

    function mount(d) {
      var ctx = { offsetMin: typeof deps.offsetMin === 'number' ? deps.offsetMin : defaultOffset(), days: 7, maxDelaySec: 60 };
      var state, rows, warming, view, shownAt;
      function load(dn) {
        d = dn;
        state = answersState(d);
        rows = buildRows(d);
        shownAt = str(d.generatedAt) || new Date().toISOString();
        // While warming up a row may not be rebuilt yet: keep its link.
        warming = d.warmingUp === true;
        ctx.days = num(d.replyRule && d.replyRule.windowDays) || 7;
        ctx.maxDelaySec = num(d.replyRule && d.replyRule.maxDelaySec) || 60;
      }
      load(d);
      view = resolveView(parseView(hashParams(getHash)), rows, warming, state);
      function syncUrl() {
        if (!urlState || !live()) return;
        var nh = urlState.updateHashParams(viewParams(view), getHash());
        if (nh !== getHash()) setHash(nh);
      }
      syncUrl();
      el.textContent = '';
      var wrap = h('div', 'as-an');
      wrap.appendChild(h('h3', 'as-title', 'Bots'));
      var intro = h('p', 'as-intro', INTRO);
      wrap.appendChild(intro);
      var how = h('details', 'as-how');
      how.appendChild(h('summary', null, 'How it is found'));
      var howReply = h('p', 'as-how-reply', '');
      var howSteady = h('p', 'as-how-steady', '');
      how.appendChild(howReply);
      how.appendChild(howSteady);
      wrap.appendChild(how);
      var coverage = h('p', 'as-note as-coverage', '');
      wrap.appendChild(coverage);
      // When the list shown was made, and whether the last refresh failed (F8).
      var updated = h('p', 'as-note as-updated', '');
      wrap.appendChild(updated);
      // shownAt is set by load(), which runs before this line.
      function showUpdated(ok) {
        updated.className = 'as-note as-updated' + (ok ? '' : ' as-warn');
        updated.textContent = ok ? 'Updated ' + fmt(shownAt) + '.'
          : 'Could not refresh the list. It shows the list from ' + fmt(shownAt) + '; the next try is in a minute.';
      }
      wrap.appendChild(h('p', 'as-note as-scope', 'This tab is network-wide: the Region, Area and Danish area filters and the time window above do not apply here.'));
      var wdSlot = h('div', 'as-wd-slot');
      wrap.appendChild(wdSlot);
      var notes = h('div', 'as-notes');
      wrap.appendChild(notes);
      var ovSlot = h('div', 'as-ov-slot');
      wrap.appendChild(ovSlot);

      var views = h('div', 'as-filter as-views');
      views.setAttribute('role', 'group');
      views.setAttribute('aria-label', 'List');
      var viewBtns = {};
      [['all', 'All'], ['answers', 'Answer commands'], ['steady', 'Steady rhythm']].forEach(function (p) {
        var b = h('button', 'as-filter-btn as-view-btn');
        b.type = 'button';
        b.dataset.view = p[0];
        b.addEventListener('click', function () {
          if (view.view === p[0]) return;
          var o = openRow(rows, view);
          view.view = p[0];
          view.state = 'all';
          // An open row the new list hides is closed.
          if (o && !rowVisible(o, view, state)) { view.name = ''; view.id = ''; }
          view = resolveView(view, rows, warming, state);
          syncUrl();
          draw();
        });
        viewBtns[p[0]] = { el: b, label: p[1] };
        views.appendChild(b);
      });
      wrap.appendChild(views);

      var sw = h('div', 'as-filter as-states');
      sw.setAttribute('role', 'group');
      sw.setAttribute('aria-label', 'Show');
      var stateBtns = {};
      [['running', 'Running'], ['all', 'All']].forEach(function (p) {
        var b = h('button', 'as-filter-btn');
        b.type = 'button';
        b.dataset.state = p[0];
        b.addEventListener('click', function () {
          if (view.state === p[0]) return;
          var o = openRow(rows, view);
          view.state = p[0];
          if (o && !rowVisible(o, view, state)) { view.name = ''; view.id = ''; }
          view = resolveView(view, rows, warming, state);
          syncUrl();
          draw();
        });
        stateBtns[p[0]] = { el: b, label: p[1] };
        sw.appendChild(b);
      });
      wrap.appendChild(sw);
      var slot = h('div', 'as-slot');
      var empty = h('p', 'as-note as-empty', '');
      var table = makeTable();
      wrap.appendChild(slot);
      el.appendChild(wrap);

      // The Wardriving link follows the time window, which the page may
      // change after the draw (F6): set again on every draw and right
      // before it is used.
      var wdLine = null, wdLink = null;
      function setWdHref() { if (wdLink) wdLink.href = wardrivingHref(hashParams(getHash)); }
      var ov = makeOverview();
      ovSlot.appendChild(ov.el);
      var headSig = '';
      function drawHead(model) {
        var sig = JSON.stringify([d.totals, d.replyRule, d.rule, d.coverageFrom, model.notes, model.state, model.counts.answers]);
        if (sig === headSig) return;
        headSig = sig;
        howReply.textContent = model.replyRule;
        howReply.hidden = !model.replyRule;
        howSteady.textContent = (model.replyRule ? 'Steady rhythm. ' : '') + model.rule;
        coverage.textContent = model.coverage;
        // The line and its link are made once and kept, so a focused link
        // keeps the focus across a refresh (N1).
        if (excludedHashes(d.rule).indexOf(WARDRIVING_HASH) >= 0) {
          if (!wdLine) {
            wdLine = h('p', 'as-note as-wardriving', 'Wardriving messages (#wardriving) are left out here. They are on the ');
            wdLink = h('a', null, 'Wardriving tab');
            ['pointerenter', 'pointerdown', 'focus', 'click'].forEach(function (t) { wdLink.addEventListener(t, setWdHref); });
            wdLine.appendChild(wdLink);
            wdLine.appendChild(txt('.'));
          }
          if (wdLine.parentNode !== wdSlot) wdSlot.appendChild(wdLine);
        } else if (wdLine && wdLine.parentNode === wdSlot) wdSlot.removeChild(wdLine);
        notes.textContent = '';
        model.notes.forEach(function (n) { notes.appendChild(h('p', 'as-note as-warn', n)); });
        ov.update(d, model, ctx);
      }

      // focus: the key of the More button to focus after the draw (its
      // row was rebuilt), or a run id; reveal: scroll an opened detail
      // into view.
      function draw(focus, reveal) {
        var t0 = (root.performance && root.performance.now) ? root.performance.now() : Date.now();
        var model = buildModel(d, view, fmt);
        ctx.period = model.answersPeriod;
        ctx.repeats = hasRelayAirtime(d);
        drawHead(model);
        setWdHref();
        // A draw without a named focus (a refresh) keeps the focus where it is.
        var mark = focus ? null : focusMark(table.body);
        views.hidden = model.state !== 'on';
        Object.keys(viewBtns).forEach(function (k) {
          viewBtns[k].el.textContent = viewBtns[k].label + ' (' + fmtNum(model.counts[k]) + ')';
          viewBtns[k].el.setAttribute('aria-pressed', String(view.view === k));
        });
        sw.hidden = !steadyMode(view, model.state);
        Object.keys(stateBtns).forEach(function (k) {
          stateBtns[k].el.textContent = stateBtns[k].label + ' (' + fmtNum(k === 'running' ? model.counts.running : model.counts.steady) + ')';
          stateBtns[k].el.setAttribute('aria-pressed', String(view.state === k));
        });
        if (!model.rows.length) {
          empty.textContent = model.empty;
          if (empty.parentNode !== slot || slot.children.length !== 1) { slot.textContent = ''; slot.appendChild(empty); }
        } else {
          if (table.el.parentNode !== slot) { slot.textContent = ''; slot.appendChild(table.el); }
          table.update(model.rows, view, openRow(model.all, view), fmt, onToggle, onPick, ctx);
        }
        restoreFocus(table.body, mark);
        // Keep the focus where it was. The key and id are compared, never
        // put in a selector (they come from the API).
        if (focus) {
          var again = Array.prototype.filter.call(slot.querySelectorAll('.' + focus.cls), function (b) {
            return focus.key != null ? b.dataset.key === focus.key : b.dataset.id === focus.id;
          })[0];
          if (again) again.focus();
        }
        // A row near the bottom opens below the fold (and the phone's
        // bottom nav): show the start of its detail.
        var det = reveal ? slot.querySelector('.as-detail') : null;
        if (det && det.scrollIntoView) det.scrollIntoView({ block: 'nearest' });
        var t1 = (root.performance && root.performance.now) ? root.performance.now() : Date.now();
        api.lastDrawMs = t1 - t0;
      }
      function onToggle(row, isOpen) {
        if (isOpen) { view.name = ''; view.id = ''; }
        else if (row.sender) { view.name = row.sender.name; view.id = ''; }
        else { view.name = ''; view.id = row.head.id; }
        syncUrl();
        draw({ cls: 'as-toggle', key: row.key }, !isOpen);
      }
      function onPick(id) {
        view.id = id;
        syncUrl();
        draw({ cls: 'as-run-btn', id: id });
      }
      draw();
      showUpdated(true);

      // The refresh: a new answer, the same view where it still applies,
      // only the rows that changed rebuilt.
      var busy = false;
      function refresh() {
        if (busy || !live()) return Promise.resolve(false);
        busy = true;
        return Promise.resolve(fetchJSON(PATH, { ttl: 30000, retry503: false, bust: true })).then(function (dn) {
          busy = false;
          if (!live() || !dn) return false;
          load(dn);
          view = resolveView(view, rows, warming, state);
          syncUrl();
          draw();
          showUpdated(true);
          return true;
        }, function () {
          busy = false;
          if (live()) showUpdated(false);
          return false;
        });
      }
      activeRefresh = refresh;
      if (refreshMs > 0 && typeof root.setInterval === 'function') {
        var timer = root.setInterval(function () {
          if (!live() || gen !== renderGen) { root.clearInterval(timer); if (activeRefresh === refresh) activeRefresh = null; return; }
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          refresh();
        }, refreshMs);
      }
    }
  }

  var api = {
    PATH: PATH, URL_PARAMS: URL_PARAMS, INTRO: INTRO, lastDrawMs: 0,
    groupEntries: groupEntries, buildRows: buildRows, answersState: answersState,
    parseView: parseView, viewParams: viewParams, resolveView: resolveView,
    periodText: periodText, secText: secText, pctText: pctText, airtimeText: airtimeText, askersText: askersText, shareDays: shareDays,
    senderAirtime: senderAirtime, airtimeLabel: airtimeLabel,
    answersText: answersText, answerSummary: answerSummary, startText: startText, channelShareText: channelShareText, channelPicks: channelPicks,
    hourProfile: hourProfile, offsetMinutes: defaultOffset, summerTime: defaultSummerTime, channelText: channelText, routeText: routeText, hopModel: hopModel, stateText: stateText,
    senderList: senderList, ruleText: ruleText, replyRuleText: replyRuleText, buildModel: buildModel, errorText: errorText,
    wardrivingHref: wardrivingHref,
    render: render,
    refresh: function () { return activeRefresh ? activeRefresh() : Promise.resolve(false); },
  };
  root.AnalyticsAutomaticSenders = api;
})(typeof window !== 'undefined' ? window : this);
