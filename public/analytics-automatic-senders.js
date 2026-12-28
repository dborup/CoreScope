/* === CoreScope — analytics-automatic-senders.js (#1645 M2) ===
 * Analytics › Bots (automatic senders): channel messages that arrive at a steady
 * rhythm, from one GET /api/analytics/automatic-senders (#1645 M1).
 *
 * The API lists runs: a sender that falls silent for longer than the
 * server's mergeGapHours starts a new entry, so one 59-minute sender gave
 * five entries in eight days. The page groups them: one row per channel
 * hash, first repeater (as heard, or heard directly) and route class, led
 * by its newest run (a running one first), with the earlier runs under it.
 * The route class keeps a flood and a scoped sender behind one repeater
 * apart: both can run at the same time.
 *
 * Only shown while the server says the feature is on (/api/config/client
 * automaticSenders, window.MC_AUTOMATIC_SENDERS): otherwise there is no
 * tab, and a deep link makes no request and says so.
 *
 * The tab is called Bots, but no row calls its sender a bot: a row "sends at a steady rhythm", and
 * weather and ping bots are listed too.
 *
 * Deep link: #/analytics?tab=automatic-senders&as=<entryId>&asstate=running.
 * asstate picks Running or All (the default); as opens the row holding
 * that run and selects it. Values are only compared with ===; an unknown
 * id leaves the URL (except while the server is still warming up: the
 * run may not be rebuilt yet), and a stopped selection widens Running to
 * All.
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup. Names from the network are wrapped in <bdi>.
 */
(function (root) {
  'use strict';

  var PATH = '/analytics/automatic-senders';
  var URL_PARAMS = ['as', 'asstate'];
  var STATES = ['all', 'running'];
  var MAX_NAME = 32;
  var MAX_SENDERS = 3;
  // The channel hash byte of #wardriving, left out by default: those
  // messages have a tab of their own.
  var WARDRIVING_HASH = '81';
  var INTRO = 'Automatic senders: channel messages that arrive at a steady rhythm. Weather and ping bots are listed too. A steady rhythm is not proof of anything about who sends.';

  function list(v) { return Array.isArray(v) ? v : []; }
  function num(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
  function str(v) { return v == null ? '' : String(v); }
  function plural(n, one, many) { return n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many); }
  function ms(iso) { var t = Date.parse(str(iso)); return isFinite(t) ? t : 0; }
  function isEntry(e) { return !!e && typeof e === 'object' && typeof e.id === 'string'; }
  function validId(id) { return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id); }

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

  // Pure: the API's entries as rows. O(n log n) over at most the server's
  // maxEntries (500).
  function groupEntries(entries) {
    var byKey = {};
    var order = [];
    list(entries).filter(isEntry).forEach(function (e) {
      var k = groupKey(e);
      if (!Object.prototype.hasOwnProperty.call(byKey, k)) { byKey[k] = []; order.push(k); }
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

  function findRun(groups, id) {
    for (var i = 0; i < groups.length; i++) {
      for (var j = 0; j < groups[i].runs.length; j++) {
        if (groups[i].runs[j].id === id) return { group: groups[i], run: groups[i].runs[j] };
      }
    }
    return null;
  }

  // The view from the hash's query parameters.
  function parseView(params) {
    params = params || {};
    return {
      state: params.asstate === 'running' ? 'running' : 'all',
      id: validId(params.as) ? params.as : '',
    };
  }

  // The hash parameters for a view; defaults are left out.
  function viewParams(view) {
    return { asstate: view.state === 'running' ? 'running' : '', as: view.id || '' };
  }

  // The view against the data: an id no row holds is dropped (kept while
  // keepUnknown: the server is warming up and may not have rebuilt that run
  // yet), and a selected run in a stopped row widens Running to All so it
  // can be seen.
  function resolveView(view, groups, keepUnknown) {
    var out = { state: STATES.indexOf(view.state) >= 0 ? view.state : 'all', id: view.id || '' };
    if (!out.id) return out;
    var hit = findRun(groups, out.id);
    if (!hit) out.id = keepUnknown === true ? out.id : '';
    else if (out.state === 'running' && !hit.group.running) out.state = 'all';
    return out;
  }

  function periodText(sec) {
    sec = num(sec);
    if (!sec) return '—';
    if (sec < 60) return Math.round(sec) + ' s';
    var m = Math.round(sec / 60);
    if (m < 60) return m + ' min';
    var h = Math.round(m / 6) / 10;
    return h + ' h';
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

  // The one sender name a row stands for (#1794), shown under its channel so
  // two senders behind the same repeater can be told apart; '' without a
  // name, or with more than one.
  function rowSender(e) {
    var s = senderList(e);
    return s.length === 1 ? s[0].name : '';
  }

  function sampleHashes(e) {
    return list(e.samplePackets).filter(function (h) { return typeof h === 'string' && /^[0-9a-f]{8,64}$/i.test(h); })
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

  // Pure: what the tab shows. fmt formats an RFC3339 time.
  function buildModel(d, view, fmt) {
    d = d || {};
    var all = groupEntries(d.entries);
    var running = all.filter(function (g) { return g.running; });
    var groups = view.state === 'running' ? running : all;
    // Running counts senders: a row can hold two running runs.
    var runningSenders = all.reduce(function (n, g) { return n + g.runningRuns; }, 0);
    var from = str(d.coverageFrom);
    var restart = 'The list lives in the server\'s memory: a restart rebuilds it from the packets the server holds, so it never reaches further back than those.';
    var coverage = from ? 'Seen since ' + fmt(from) + '. ' + restart : 'The server has not seen any data yet. ' + restart;
    var notes = [];
    if (d.warmingUp === true) notes.push('The server is still rebuilding this list after a restart, so it may be incomplete.');
    // A linked run kept while warming up (resolveView) opens nothing yet:
    // the page fetches once per visit, so say how to open it (#1735 R4).
    if (d.warmingUp === true && view.id && !findRun(all, view.id)) notes.push('This link names a run that is not rebuilt yet. Reload in a minute to open the linked run.');
    if (d.truncated === true) notes.push('The list is full and every entry in it is running, so new ones are not added until one stops.');
    if (d.coverageReduced === true) notes.push('A capacity limit on the server cut some evidence, so a sender may be missing or show fewer messages.');
    var empty = '';
    if (!groups.length) {
      empty = view.state === 'running' && all.length
        ? 'None is running now. Choose All to see the ones that stopped.'
        : 'No channel messages at a steady rhythm' + (from ? ' seen since ' + fmt(from) + '.' : ' seen yet.');
    }
    return { groups: groups, counts: { running: runningSenders, all: all.length }, coverage: coverage, notes: notes, empty: empty, rule: ruleText(d.rule) };
  }

  function errorText(err) {
    var status = err && err.status;
    if (status === 404) return 'The Bots tab is switched off on this server.';
    if (status === 503) return 'The list is not ready yet. Try again in a minute.';
    return 'Could not load the automatic senders.';
  }

  // ---- DOM ----
  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // A name's own direction marks (embeddings, overrides and isolates) are
  // removed: a stray U+2069 ends the isolate around the name early, <bdi>
  // included, and an override after it turns the text (#1735 R2).
  var BIDI_MARKS = /[\u202A-\u202E\u2066-\u2069]/g;
  function bdi(text) { return h('bdi', null, str(text).replace(BIDI_MARKS, '')); }

  function hopCell(td, e) {
    var m = hopModel(e);
    if (!m.node) {
      td.appendChild(h(m.text === 'heard directly' ? 'span' : 'code', m.text === 'heard directly' ? 'as-muted' : 'as-code', m.text));
      return;
    }
    var a = h('a');
    a.href = m.node.href;
    a.appendChild(bdi(m.node.name));
    td.appendChild(a);
    td.appendChild(document.createTextNode(' '));
    td.appendChild(h('code', 'as-code', '(' + m.text + ')'));
  }

  function channelCell(td, e) {
    if (e.channelName) td.appendChild(bdi(capName(e.channelName)));
    else td.appendChild(h('span', 'as-code', channelText(e)));
    if (rowSender(e)) {
      var from = h('span', 'as-sub as-from', 'from ');
      from.appendChild(bdi(rowSender(e)));
      td.appendChild(from);
    }
    if (routeText(e)) td.appendChild(h('span', 'as-sub', routeText(e)));
  }

  // The More button's name: the channel capped like the cell, isolated
  // (U+2068 ... U+2069) because an attribute cannot hold a <bdi>, and
  // without the name's own direction marks (#1735 R2).
  function toggleLabel(e, isOpen) {
    var name = capName(channelText(e).replace(BIDI_MARKS, ''));
    var from = rowSender(e).replace(BIDI_MARKS, '');
    return (isOpen ? 'Hide' : 'Show') + ' details and runs of \u2068' + name + '\u2069' + (from ? ' from \u2068' + from + '\u2069' : '') + (routeText(e) ? ', ' + routeText(e) : '');
  }

  function cell(tr, label, cls) {
    var td = h('td', cls);
    td.setAttribute('data-label', label);
    tr.appendChild(td);
    return td;
  }

  function runSummary(r, fmt) {
    return fmt(r.since) + ' – ' + (r.running === true ? 'now' : fmt(r.stoppedAt || r.lastSeen)) + ' · every ' + periodText(r.periodSec) +
      ' · ' + plural(num(r.messages), 'message', 'messages') + (num(r.breaks) ? ' · ' + breaksText(num(r.breaks)) : '');
  }

  function detail(g, selId, fmt, onPick) {
    var sel = (selId && g.runs.filter(function (r) { return r.id === selId; })[0]) || g.head;
    var box = h('div', 'as-detail-body');
    var facts = 'Every ' + periodText(sel.periodSec) + ', give or take ' + (Math.round(num(sel.jitterSec) * 10) / 10) + ' s';
    if (num(sel.typicalBytes)) facts += ' · mostly ' + num(sel.typicalBytes) + ' bytes';
    facts += ' · ' + plural(num(sel.messages), 'message', 'messages');
    box.appendChild(h('p', 'as-facts', facts));
    var senders = senderList(sel);
    var sp = h('p', 'as-senders');
    if (senders.length) {
      sp.appendChild(document.createTextNode('Sender names in messages decrypted here: '));
      senders.forEach(function (s, i) {
        if (i) sp.appendChild(document.createTextNode(', '));
        sp.appendChild(bdi(s.name));
        sp.appendChild(document.createTextNode(' (' + s.messages.toLocaleString('en-US') + ')'));
      });
    } else {
      sp.textContent = 'No message of this run was decrypted here, so no sender name is known.';
    }
    box.appendChild(sp);
    var hashes = sampleHashes(sel);
    var pp = h('p', 'as-packets');
    if (hashes.length) {
      pp.appendChild(document.createTextNode('Newest packets: '));
      hashes.forEach(function (hs, i) {
        if (i) pp.appendChild(document.createTextNode(' '));
        var a = h('a', 'as-code', hs.slice(0, 8));
        a.href = '#/packets/' + hs;
        a.title = hs;
        pp.appendChild(a);
      });
    } else {
      pp.textContent = 'None of its packets is still stored.';
    }
    box.appendChild(pp);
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

  function table(model, view, fmt, onToggle, onPick) {
    var t = h('table', 'as-table');
    t.appendChild(h('caption', 'sr-only', 'Automatic senders, ' + plural(model.groups.length, 'row', 'rows')));
    var hr = t.createTHead().insertRow();
    ['Channel', 'First repeater (as heard)', 'Every', 'Messages', 'Since', 'State', ''].forEach(function (label) {
      var th = h('th', null, label);
      th.scope = 'col';
      hr.appendChild(th);
    });
    var tbody = t.createTBody();
    var open = view.id ? findRun(model.groups, view.id) : null;
    model.groups.forEach(function (g) {
      var e = g.head;
      var tr = tbody.insertRow();
      tr.className = 'as-row' + (g.running ? ' as-running' : '');
      tr.dataset.id = e.id;
      channelCell(cell(tr, 'Channel', 'as-channel'), e);
      hopCell(cell(tr, 'First repeater', 'as-hop'), e);
      cell(tr, 'Every', 'as-num').textContent = periodText(e.periodSec);
      var m = cell(tr, 'Messages', 'as-num');
      m.textContent = g.messages.toLocaleString('en-US');
      if (g.runs.length > 1) m.appendChild(h('span', 'as-sub', 'in ' + plural(g.runs.length, 'run', 'runs')));
      cell(tr, 'Since', 'as-since').textContent = fmt(g.since);
      var st = cell(tr, 'State', 'as-state');
      st.appendChild(h('span', 'as-dot' + (g.running ? ' as-dot-on' : ''), null));
      st.appendChild(document.createTextNode(stateText(e, fmt)));
      var isOpen = !!open && open.group === g;
      var btn = h('button', 'as-toggle', isOpen ? 'Less' : 'More');
      btn.type = 'button';
      btn.dataset.id = e.id;
      btn.setAttribute('aria-expanded', String(isOpen));
      btn.setAttribute('aria-label', toggleLabel(e, isOpen));
      btn.addEventListener('click', function () { onToggle(g, isOpen); });
      cell(tr, '', 'as-more').appendChild(btn);
      if (isOpen) {
        var dr = tbody.insertRow();
        dr.className = 'as-detail';
        var td = h('td');
        td.colSpan = 7;
        td.appendChild(detail(g, view.id, fmt, onPick));
        dr.appendChild(td);
      }
    });
    return t;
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

  // Whether the server has the feature on, from /api/config/client (roles.js).
  function defaultEnabled() {
    return Promise.resolve(root.MeshConfigReady).catch(function () {}).then(function () { return root.MC_AUTOMATIC_SENDERS === true; });
  }

  // render draws the tab into el from fetchJSON(path, opts), the app's
  // cached api(). Nothing is requested while the feature is off. An answer
  // that arrives after the user left the tab (current() false) is dropped.
  // deps (tests): enabled, getHash, setHash, urlState, fmt.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var fmt = deps.fmt || defaultFmt;
    var enabled = deps.enabled || defaultEnabled;
    var live = function () { return el.isConnected && (!current || current()); };
    function say(cls, text) { el.textContent = ''; el.appendChild(h('div', 'text-center text-muted ' + cls, text)); }
    say('as-loading', 'Loading…');
    return Promise.resolve().then(enabled).then(function (on) {
      if (!live()) return;
      if (!on) { say('as-off', 'The Bots tab is not switched on for this site.'); return; }
      // retry503:false: no minute of retries; the text below says to try again.
      return Promise.resolve(fetchJSON(PATH, { ttl: 30000, retry503: false })).then(function (d) {
        if (!live()) return;
        var groups = groupEntries(d && d.entries);
        // While warming up a run may not be rebuilt yet: keep its id.
        var warming = !!d && d.warmingUp === true;
        var view = resolveView(parseView(hashParams(getHash)), groups, warming);
        function syncUrl() {
          if (!urlState || !live()) return;
          var nh = urlState.updateHashParams(viewParams(view), getHash());
          if (nh !== getHash()) setHash(nh);
        }
        syncUrl();
        el.textContent = '';
        var wrap = h('div', 'as-an');
        wrap.appendChild(h('h3', 'as-title', 'Bots'));
        wrap.appendChild(h('p', 'as-intro', INTRO));
        var how = h('details', 'as-how');
        how.appendChild(h('summary', null, 'How it is found'));
        var model0 = buildModel(d, view, fmt);
        how.appendChild(h('p', null, model0.rule));
        wrap.appendChild(how);
        wrap.appendChild(h('p', 'as-note as-coverage', model0.coverage));
        wrap.appendChild(h('p', 'as-note as-scope', 'This tab is network-wide: the Region, Area and Danish area filters and the time window above do not apply here.'));
        if (excludedHashes(d && d.rule).indexOf(WARDRIVING_HASH) >= 0) {
          var wd = h('p', 'as-note as-wardriving', 'Wardriving messages (#wardriving) are left out here. They are on the ');
          var wdLink = h('a', null, 'Wardriving tab');
          wdLink.href = '#/analytics?tab=wardriving';
          wd.appendChild(wdLink);
          wd.appendChild(document.createTextNode('.'));
          wrap.appendChild(wd);
        }
        var notes = h('div', 'as-notes');
        model0.notes.forEach(function (n) { notes.appendChild(h('p', 'as-note as-warn', n)); });
        wrap.appendChild(notes);
        var sw = h('div', 'as-filter');
        sw.setAttribute('role', 'group');
        sw.setAttribute('aria-label', 'Show');
        var buttons = {};
        [['running', 'Running'], ['all', 'All']].forEach(function (p) {
          var b = h('button', 'as-filter-btn');
          b.type = 'button';
          b.dataset.state = p[0];
          b.addEventListener('click', function () {
            if (view.state === p[0]) return;
            view.state = p[0];
            view = resolveView(view, groups, warming);
            if (view.state !== p[0]) { view.id = ''; view.state = p[0]; }
            syncUrl();
            draw();
          });
          buttons[p[0]] = { el: b, label: p[1] };
          sw.appendChild(b);
        });
        wrap.appendChild(sw);
        var slot = h('div', 'as-slot');
        wrap.appendChild(slot);
        el.appendChild(wrap);

        // focus: { cls, id } of the button to focus after the redraw;
        // reveal: scroll an opened detail into view (a closed row has none).
        function draw(focus, reveal) {
          var model = buildModel(d, view, fmt);
          Object.keys(buttons).forEach(function (k) {
            buttons[k].el.textContent = buttons[k].label + ' (' + model.counts[k] + ')';
            buttons[k].el.setAttribute('aria-pressed', String(view.state === k));
          });
          slot.textContent = '';
          if (!model.groups.length) { slot.appendChild(h('p', 'as-note as-empty', model.empty)); return; }
          slot.appendChild(table(model, view, fmt, function (g, isOpen) {
            view.id = isOpen ? '' : g.head.id;
            syncUrl();
            draw({ cls: 'as-toggle', id: g.head.id }, true);
          }, function (id) {
            view.id = id;
            syncUrl();
            draw({ cls: 'as-run-btn', id: id });
          }));
          // Keep the focus where it was: the table is redrawn. The id is
          // compared, never put in a selector (it comes from the API).
          if (focus) {
            var again = Array.prototype.filter.call(slot.querySelectorAll('.' + focus.cls), function (b) { return b.dataset.id === focus.id; })[0];
            if (again) again.focus();
          }
          // A row near the bottom opens below the fold (and the phone's
          // bottom nav): show the start of its detail.
          var det = reveal ? slot.querySelector('.as-detail') : null;
          if (det && det.scrollIntoView) det.scrollIntoView({ block: 'nearest' });
        }
        draw();
      }, function (err) {
        if (!live()) return;
        say('as-error', errorText(err));
      });
    });
  }

  root.AnalyticsAutomaticSenders = {
    PATH: PATH, URL_PARAMS: URL_PARAMS, INTRO: INTRO,
    groupEntries: groupEntries, parseView: parseView, viewParams: viewParams, resolveView: resolveView,
    periodText: periodText, channelText: channelText, routeText: routeText, hopModel: hopModel, stateText: stateText,
    senderList: senderList, ruleText: ruleText, buildModel: buildModel, errorText: errorText,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
