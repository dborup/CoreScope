/* === CoreScope — analytics-message-hash-scope.js (#1045, #1522, #1764) ===
 * Analytics → Scopes → Hygiene: "How messages are sent", from
 * GET /api/analytics/message-hash-scope.
 *
 * #1764: two choices (message type All / Channel / Direct, period 24 h /
 * 7 days / 30 days), two headline numbers (sent with a 1-byte hash, sent
 * without a scope, each with the other two periods below), one bar per hash
 * size, then two closed folds: "All numbers" (the #1522 table, every type and
 * period) and "How this is counted". A bar's full width is all messages of
 * the chosen type and period, so the three sizes add up; each bar is split
 * into the part with a scope and the part without, and its text says both
 * shares in words. A size with no messages has no bar and says so.
 *
 * Deep link: #/analytics?tab=scopes&sub=hygiene&htype=channel&hwin=30d.
 * htype= and hwin= (?window= is the global time picker, ?swin= the Overview
 * window with other values); the defaults All and 7 days are left out, and a
 * value that is not one of the choices falls back and leaves the address.
 * The 60 s Scopes refresh renders again from the address and keeps the open
 * folds and the keyboard focus.
 *
 * The table (#1522): the 1-, 2- and 3-byte widths side by side, each with an
 * "– of these, no scope (% of N-byte)" row under it (the 1-byte one is the
 * old "Both"). A width's share is of all counted messages; an "of these"
 * share is of that width's messages, which the row's screen-reader label
 * spells out. A width with no messages shows "—" there. An answer from an
 * older server has no 2/3-byte fields: those rows and bars are left out
 * rather than shown as zeros.
 *
 * One request per visit of the Hygiene view (and per 60 s Scopes refresh);
 * the server answers all three windows (24 h, 7 days, 30 days) from one
 * cached build, so a choice redraws from that answer without a request. The
 * marks are the Channels page's: "1-byte" is the sender's path hash width
 * ("Sent with: 1-byte"), "no scope" a plain FLOOD. Counted once per
 * transmission, flood only: direct-routed messages carry no scope by design
 * and are left out, which the note under the bars says.
 *
 * Honest windows: a window the database does not fully hold says how many
 * days it really covers (channel messages by their own coverage, which can
 * be longer). A hash size or scope that could not be read is said in its own
 * line and its own table row, never folded into "1-byte" or "no scope".
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup.
 */
(function (root) {
  'use strict';

  var WINDOW_LABELS = { '24h': '24 h', '7d': '7 days', '30d': '30 days' };
  var KINDS = [
    { key: 'all', label: 'All messages' },
    { key: 'channel', label: 'Channel messages' },
    { key: 'direct', label: 'Direct messages' },
  ];
  // of: the "of these" row's denominator, a width row's key. sized: the row
  // exists only in an answer that carries the 2/3-byte fields (#1522).
  function width(n, key, noScopeKey, sized) {
    return [
      { key: key, label: 'Sent with ' + n + '-byte hash', sized: sized },
      { key: noScopeKey, label: '– of these, no scope (% of ' + n + '-byte)', of: key, sized: sized,
        srLabel: 'Of the ' + n + '-byte messages, no scope; share of the ' + n + '-byte messages' },
    ];
  }
  var MARKS = [].concat(
    width(1, 'oneByte', 'both', false),
    width(2, 'twoByte', 'twoByteNoScope', true),
    width(3, 'threeByte', 'threeByteNoScope', true),
    [
      { key: 'noScope', label: 'No scope' },
      { key: 'unknownHashSize', label: 'Hash size unknown', optional: true },
      { key: 'unknownScope', label: 'Scope unknown', optional: true },
    ]
  );
  var BUILDING_RETRY_MS = 10000;

  // #1764: the two choices, in the address as htype= and hwin=.
  var URL_PARAMS = ['htype', 'hwin'];
  var TYPES = [
    { key: 'all', label: 'All' },
    { key: 'channel', label: 'Channel' },
    { key: 'direct', label: 'Direct' },
  ];
  var PERIODS = [
    { key: '24h', label: '24 h' },
    { key: '7d', label: '7 days' },
    { key: '30d', label: '30 days' },
  ];
  var DEFAULT_VIEW = { type: 'all', window: '7d' };
  // The hash sizes with their "no scope" counts; sized as in MARKS.
  var SIZES = [
    { size: 1, key: 'oneByte', noScopeKey: 'both', sized: false },
    { size: 2, key: 'twoByte', noScopeKey: 'twoByteNoScope', sized: true },
    { size: 3, key: 'threeByte', noScopeKey: 'threeByteNoScope', sized: true },
  ];

  // Values are only compared with ===, never put in a selector or markup.
  function pick(list, value, dflt) {
    for (var i = 0; i < list.length; i++) if (list[i].key === value) return value;
    return dflt;
  }

  function parseView(params) {
    params = params || {};
    return { type: pick(TYPES, params.htype, DEFAULT_VIEW.type), window: pick(PERIODS, params.hwin, DEFAULT_VIEW.window) };
  }

  // The hash parameters for a view; defaults are left out.
  function viewParams(view) {
    return {
      htype: view.type === DEFAULT_VIEW.type ? '' : view.type,
      hwin: view.window === DEFAULT_VIEW.window ? '' : view.window,
    };
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function share(n, total) {
    if (!total) return '—';
    return (n / total * 100).toFixed(1) + '%';
  }

  function formatDays(d) {
    var r = Math.round(d * 10) / 10;
    if (r >= 1) return r + (r === 1 ? ' day' : ' days');
    var h = Math.round(d * 24);
    return h + (h === 1 ? ' hour' : ' hours');
  }

  function formatAge(seconds) {
    var s = num(seconds);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    return (Math.round(s / 360) / 10) + ' h ago';
  }

  // Pure: the table model from the API answer.
  function buildModel(data) {
    if (!data || data.building || !Array.isArray(data.windows) || !data.windows.length) {
      return { state: 'building' };
    }
    var windows = data.windows;
    var columns = windows.map(function (w) {
      var covered = num(w.coveredDays);
      var note = null;
      if (!w.complete) {
        note = covered > 0 ? 'only ' + formatDays(covered) + ' of data' : 'no data';
      }
      return { window: String(w.window), label: WINDOW_LABELS[w.window] || String(w.window), note: note };
    });
    var groups = KINDS.map(function (kind) {
      var countsOf = function (key) {
        return windows.map(function (w) { return num(w[kind.key] && w[kind.key][key]); });
      };
      var totals = countsOf('total');
      // An older server's answer has no 2/3-byte fields: no rows, not zeros.
      var sized = windows.every(function (w) { return w[kind.key] && w[kind.key].twoByte != null; });
      var rows = [{ key: 'total', label: 'Total', total: true, cells: totals.map(function (t) { return { count: t, share: null }; }) }];
      MARKS.forEach(function (mark) {
        if (mark.sized && !sized) return;
        var counts = countsOf(mark.key);
        if (mark.optional && counts.every(function (c) { return c === 0; })) return;
        var denominators = mark.of ? countsOf(mark.of) : totals;
        var r = {
          key: mark.key,
          label: mark.label,
          cells: counts.map(function (c, i) { return { count: c, share: share(c, denominators[i]) }; }),
        };
        if (mark.of) { r.sub = true; r.srLabel = mark.srLabel; }
        rows.push(r);
      });
      return { key: kind.key, label: kind.label, rows: rows };
    });
    var last = windows[windows.length - 1];
    var channelDays = num(last.channelCoveredDays);
    return {
      state: 'ready',
      columns: columns,
      groups: groups,
      // Channel messages can be kept longer than the rest (retention.channelDays).
      channelLonger: channelDays - num(last.coveredDays) >= 0.5 ? formatDays(channelDays) : '',
      otherDays: formatDays(num(last.coveredDays)),
      directRouted: num(last.directRouted),
      directRoutedWindow: WINDOW_LABELS[last.window] || String(last.window),
      age: formatAge(data.ageSeconds),
      refreshing: !!data.refreshing,
      lastError: data.lastError ? String(data.lastError) : '',
    };
  }

  // A window's coverage note for one kind of message, as the table's column
  // note: null when the database holds the whole window. Channel messages
  // can be kept longer (channelCoveredDays); an answer without that field
  // falls back to the common coverage.
  function coverageNote(w, kind) {
    var covered = num(w.coveredDays);
    var complete = !!w.complete;
    if (kind === 'channel' && w.channelCoveredDays != null && num(w.days) > 0) {
      covered = num(w.channelCoveredDays);
      complete = covered >= num(w.days);
    }
    if (complete) return null;
    return covered > 0 ? 'only ' + formatDays(covered) + ' of data' : 'no data';
  }

  function pct(n, total) {
    return total ? Math.round(n / total * 1000) / 10 : 0;
  }

  function messages(n) {
    return n.toLocaleString('en-US') + (n === 1 ? ' message' : ' messages');
  }

  // Pure (#1764): the headline numbers and bars for one type and period.
  function buildView(data, view) {
    if (!data || data.building || !Array.isArray(data.windows) || !data.windows.length) {
      return { state: 'building' };
    }
    view = parseView({ htype: view && view.type, hwin: view && view.window });
    var windows = data.windows;
    var countsIn = function (w) { return w[view.type] || {}; };
    var shown = windows.filter(function (w) { return w.window === view.window; })[0] || windows[0];
    var label = function (w) { return WINDOW_LABELS[w.window] || String(w.window); };
    var c = countsIn(shown);
    var total = num(c.total);
    var headline = function (key, text) {
      return {
        key: key,
        label: text,
        value: share(num(c[key]), total),
        compare: windows.filter(function (w) { return w !== shown; }).map(function (w) {
          var o = countsIn(w);
          return { label: label(w), value: share(num(o[key]), num(o.total)), note: coverageNote(w, view.type) };
        }),
      };
    };
    // An older server's answer has no 2/3-byte fields: no bars, not zeros.
    var sized = windows.every(function (w) { return countsIn(w).twoByte != null; });
    var bars = SIZES.filter(function (s) { return !s.sized || sized; }).map(function (s) {
      var count = num(c[s.key]);
      var noScope = Math.min(num(c[s.noScopeKey]), count);
      var scoped = count - noScope;
      var name = s.size + '-byte';
      if (!count) {
        return { size: s.size, count: 0, scoped: 0, noScope: 0, empty: true, scopedPct: 0, noScopePct: 0,
          left: name + ' · no messages', right: '', sr: name + ': no messages in ' + label(shown) + '.' };
      }
      return {
        size: s.size, count: count, scoped: scoped, noScope: noScope, empty: false,
        scopedPct: pct(scoped, total), noScopePct: pct(noScope, total),
        left: name + ' · ' + share(count, total) + ' of messages',
        right: share(noScope, count) + ' of them without a scope',
        sr: name + ': ' + count.toLocaleString('en-US') + ' of ' + messages(total) + ', ' + share(count, total) + '. ' +
          'With a scope: ' + scoped.toLocaleString('en-US') + '. Without a scope: ' + noScope.toLocaleString('en-US') + ', ' +
          share(noScope, count) + ' of them.',
      };
    });
    var unknownSize = num(c.unknownHashSize);
    var unknownScope = num(c.unknownScope);
    return {
      state: 'ready',
      view: view,
      count: total ? messages(total) + ' in ' + label(shown) : 'No messages in ' + label(shown),
      coverage: coverageNote(shown, view.type),
      headlines: [headline('oneByte', 'Sent with a 1-byte hash'), headline('noScope', 'Sent without a scope')],
      bars: bars,
      unknownSize: unknownSize ? messages(unknownSize) + ' (' + share(unknownSize, total) + ') ' + (unknownSize === 1 ? 'has' : 'have') +
        ' a hash size that could not be read; ' + (unknownSize === 1 ? 'it is' : 'they are') + ' in no bar.' : '',
      unknownScope: unknownScope ? messages(unknownScope) + ' ' + (unknownScope === 1 ? 'has' : 'have') +
        ' a scope that could not be read; the bars count ' + (unknownScope === 1 ? 'it' : 'them') + ' as with a scope.' : '',
      // The answer has no unknown-scope count per size, so those messages
      // are in the solid part; the legend says so (review F4).
      legend: [unknownScope ? 'With a scope (or unknown)' : 'With a scope', 'Without a scope'],
      // An older server's answer: why there is only the 1-byte bar (F7).
      sizesMissing: sized ? '' : 'This server does not report counts for hash sizes of 2 and 3 bytes.',
    };
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The one line under the title (#1764), worded as the user guide and the
  // firmware FAQ say it: a 1-byte prefix is shared by many nodes, so a path
  // hop can be ambiguous (FAQ 3.9, Channels). Not a plain order to switch
  // (review F2): repeaters older than 1.14 silently drop 2- and 3-byte
  // messages (FAQ 3.9.1, 3.9.6), and only repeaters set up for it keep a
  // scoped flood in its region (region denyf, flood.max.unscoped; Scopes).
  // Where to change the size (FAQ 3.9.3) is in the user guide.
  var LEAD = 'A 2- or 3-byte hash means fewer mix-ups between nodes in a path, once most repeaters in your area run firmware 1.14 or newer; ' +
    'older ones drop such messages. A scope lets repeaters that are set up for it keep a message in its region.';

  function heading() {
    var frag = document.createDocumentFragment();
    frag.appendChild(el('h4', 'mhs-title', 'How messages are sent'));
    frag.appendChild(el('p', 'mhs-lead', LEAD));
    return frag;
  }

  function howCounted() {
    return el('p', 'text-muted mhs-intro',
      'Channel and direct messages sent as flood, counted once per transmission. ' +
      'Share is of all counted messages in the period. "Of them without a scope", and the share on an ' +
      '"of these, no scope" row under All numbers, is of that hash size\'s messages. ' +
      'The marks are the same as on the Channels page: "Sent with: N-byte" and "no scope". ' +
      'Channel messages this server cannot read are counted too.');
  }

  function renderTable(model) {
    var wrap = el('div', 'mhs-table-wrap');
    // Not an .analytics-table (#1522 review F1): analytics.js wraps those in
    // a min-width: 480px scroll box and makes their columns resizable a frame
    // after the tab renders, so a phone's fit would depend on whether this
    // answer came first. .mhs-table carries their look in style.css.
    var table = el('table', 'data-table mhs-table');
    var thead = el('thead');
    var hr = el('tr');
    hr.appendChild(el('th', null, ''));
    model.columns.forEach(function (c) {
      var th = el('th', 'mhs-num', c.label);
      th.setAttribute('data-window', c.window);
      if (c.note) {
        th.appendChild(el('div', 'mhs-coverage', c.note));
      }
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);
    model.groups.forEach(function (g) {
      var tbody = el('tbody');
      tbody.setAttribute('data-kind', g.key);
      var gr = el('tr', 'mhs-group');
      var gth = el('th', null, g.label);
      gth.setAttribute('colspan', String(model.columns.length + 1));
      gth.setAttribute('scope', 'colgroup');
      gr.appendChild(gth);
      tbody.appendChild(gr);
      g.rows.forEach(function (r) {
        var tr = el('tr', r.total ? 'mhs-total' : (r.sub ? 'mhs-sub' : null));
        tr.setAttribute('data-row', r.key);
        var label = el('th', null, r.sub ? null : r.label);
        label.setAttribute('scope', 'row');
        if (r.sub) {
          // Sighted readers see the short label under its width; a screen
          // reader, which may land on the row alone, reads the full one.
          // "(% of N-byte)" stays on one line when the label wraps on a phone.
          var cut = r.label.indexOf(' (');
          var shown = el('span', null, cut < 0 ? r.label : r.label.slice(0, cut + 1));
          if (cut >= 0) shown.appendChild(el('span', 'mhs-of', r.label.slice(cut + 1)));
          shown.setAttribute('aria-hidden', 'true');
          label.appendChild(shown);
          label.appendChild(el('span', 'sr-only', r.srLabel));
        }
        tr.appendChild(label);
        r.cells.forEach(function (cell) {
          var td = el('td', 'mhs-num');
          td.appendChild(el('span', 'mhs-count', cell.count.toLocaleString()));
          if (cell.share != null) td.appendChild(el('span', 'mhs-share text-muted', cell.share));
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
    });
    wrap.appendChild(table);
    return wrap;
  }

  function renderNotes(model) {
    var notes = el('p', 'text-muted mhs-notes');
    var text = 'Direct-routed messages carry no scope by design and are left out';
    text += model.directRouted ? ' (' + model.directRouted.toLocaleString() + ' in ' + model.directRoutedWindow + '). ' : '. ';
    if (model.channelLonger) {
      text += 'Channel messages are kept for longer here: their counts cover up to ' + model.channelLonger + ', direct messages ' +
        model.otherDays + '. "All" adds the two. ';
    }
    text += 'Updated ' + model.age + (model.refreshing ? ', refreshing' : '') + '.';
    notes.textContent = text;
    var frag = document.createDocumentFragment();
    frag.appendChild(notes);
    if (model.lastError) {
      frag.appendChild(el('p', 'mhs-error', 'The last refresh failed, so this is the previous result: ' + model.lastError));
    }
    return frag;
  }

  // #1764: what a container keeps between renders: the last answer (a
  // choice redraws from it) and which folds are open (the 60 s refresh
  // renders again). The view itself lives in the address.
  var states = typeof WeakMap === 'function' ? new WeakMap() : null;
  function stateOf(container) {
    var st = states ? states.get(container) : container.__mhsState;
    if (!st) {
      st = { open: {}, data: null };
      if (states) states.set(container, st); else container.__mhsState = st;
    }
    return st;
  }

  function hashParams(hash) {
    var q = String(hash || '');
    q = q.indexOf('?') >= 0 ? q.slice(q.indexOf('?') + 1) : '';
    var out = {};
    if (q && typeof URLSearchParams !== 'undefined') new URLSearchParams(q).forEach(function (v, k) { out[k] = v; });
    return out;
  }

  function defaultDeps() {
    return {
      getHash: function () { return root.location ? root.location.hash : ''; },
      // Keeps history.state: analytics.js records the entry's view there (#208).
      setHash: function (h) { try { root.history.replaceState(root.history.state, '', h); } catch (e) { /* Safari throttles replaceState */ } },
    };
  }

  function renderSwitch(label, items, current, onPick) {
    var group = el('div', 'req-an-switch');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', label);
    items.forEach(function (it) {
      var b = el('button', 'req-an-switch-btn', it.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(it.key === current));
      b.setAttribute('data-mhs-focus', label + ':' + it.key);
      b.addEventListener('click', function () { if (it.key !== current) onPick(it.key); });
      group.appendChild(b);
    });
    return group;
  }

  function renderHeadlines(v) {
    var wrap = el('div', 'mhs-headlines');
    v.headlines.forEach(function (h) {
      var box = el('div', 'mhs-headline');
      box.setAttribute('data-key', h.key);
      box.appendChild(el('div', 'mhs-hl-label', h.label));
      box.appendChild(el('div', 'mhs-hl-value', h.value));
      // The chosen period's coverage, as its comparison lines carry theirs (review F3).
      if (v.coverage) box.appendChild(el('div', 'mhs-hl-coverage', v.coverage));
      var cmp = el('ul', 'mhs-hl-compare');
      h.compare.forEach(function (o) {
        cmp.appendChild(el('li', 'mhs-hl-compare-item', o.label + ': ' + o.value + (o.note ? ' (' + o.note + ')' : '')));
      });
      box.appendChild(cmp);
      wrap.appendChild(box);
    });
    return wrap;
  }

  function renderBars(v) {
    var wrap = el('div', 'mhs-bars');
    var legend = el('p', 'mhs-legend');
    [['mhs-swatch-scoped', v.legend[0]], ['mhs-swatch-unscoped', v.legend[1]]].forEach(function (l) {
      var item = el('span', 'mhs-legend-item');
      var sw = el('span', 'mhs-swatch ' + l[0]);
      sw.setAttribute('aria-hidden', 'true');
      item.appendChild(sw);
      item.appendChild(el('span', null, l[1]));
      legend.appendChild(item);
    });
    wrap.appendChild(legend);
    // The coverage is by the headline numbers just above, so it is said once in sight.
    wrap.appendChild(el('p', 'mhs-msgs', v.count));
    v.bars.forEach(function (b) {
      var row = el('div', 'mhs-bar-row' + (b.empty ? ' mhs-bar-empty' : ''));
      row.setAttribute('data-size', String(b.size));
      // The visible lines are hidden from a screen reader, which reads the
      // full sentence with the counts instead.
      var text = el('div', 'mhs-bar-text');
      text.setAttribute('aria-hidden', 'true');
      text.appendChild(el('span', 'mhs-bar-left', b.left));
      text.appendChild(el('span', 'mhs-bar-right', b.right));
      row.appendChild(text);
      row.appendChild(el('span', 'sr-only', b.sr));
      if (!b.empty) {
        var bar = el('div', 'mhs-bar');
        bar.setAttribute('aria-hidden', 'true');
        var seg1 = el('span', 'mhs-seg mhs-seg-scoped');
        seg1.style.width = b.scopedPct + '%';
        var seg2 = el('span', 'mhs-seg mhs-seg-unscoped');
        seg2.style.width = b.noScopePct + '%';
        bar.appendChild(seg1);
        bar.appendChild(seg2);
        row.appendChild(bar);
      }
      wrap.appendChild(row);
    });
    if (v.unknownSize) wrap.appendChild(el('p', 'mhs-unknown text-muted', v.unknownSize));
    if (v.unknownScope) wrap.appendChild(el('p', 'mhs-unknown text-muted', v.unknownScope));
    if (v.sizesMissing) wrap.appendChild(el('p', 'mhs-unknown mhs-sizes-missing text-muted', v.sizesMissing));
    return wrap;
  }

  function fold(st, key, title, body) {
    var d = el('details', 'mhs-fold');
    d.setAttribute('data-key', key);
    d.open = !!st.open[key];
    var sum = el('summary', null, title);
    sum.setAttribute('data-mhs-focus', 'fold:' + key);
    d.appendChild(sum);
    d.appendChild(body);
    d.addEventListener('toggle', function () { st.open[key] = !!d.open; });
    return d;
  }

  function findFocus(node, key) {
    if (node.getAttribute && node.getAttribute('data-mhs-focus') === key) return node;
    var kids = node.children || [];
    for (var i = 0; i < kids.length; i++) {
      var f = findFocus(kids[i], key);
      if (f) return f;
    }
    return null;
  }

  // On the page and laid out: a hidden panel (display: none on it or an
  // ancestor) has no client rects.
  function isShown(container) {
    if (container.isConnected === false) return false;
    return typeof container.getClientRects !== 'function' || container.getClientRects().length > 0;
  }

  // deps (tests): getHash, setHash.
  function render(container, data, deps) {
    if (!container) return;
    deps = deps || defaultDeps();
    var st = stateOf(container);
    st.data = data;
    // The keyboard focus survives the redraw when it was inside the section.
    var active = document.activeElement;
    var focusKey = active && active !== container && container.contains && container.contains(active) && active.getAttribute
      ? active.getAttribute('data-mhs-focus') : null;
    // The folds as they are now: a click's 'toggle' event comes a task
    // later, so a render in between must not lose it.
    var kids = container.children || [];
    for (var i = 0; i < kids.length; i++) {
      var key = kids[i].getAttribute && String(kids[i].tagName).toLowerCase() === 'details' ? kids[i].getAttribute('data-key') : null;
      if (key) st.open[key] = !!kids[i].open;
    }
    var model = buildModel(data);
    var hash = deps.getHash();
    var view = parseView(hashParams(hash));
    // A value that is not a choice leaves the address (other keys stay); an
    // answer that comes after the section left the page, or after another
    // Scopes view hid it (review F5), writes nothing.
    if (root.URLState && isShown(container)) {
      var canonical = root.URLState.updateHashParams(viewParams(view), hash);
      if (canonical !== hash) deps.setHash(canonical);
    }
    container.textContent = '';
    container.appendChild(heading());
    if (model.state === 'building') {
      container.appendChild(el('p', 'text-muted mhs-building', 'Counting messages… On a large database this can take a minute; the numbers appear when they are ready.'));
      return model;
    }
    var choose = function (patch) {
      var next = { type: patch.type || view.type, window: patch.window || view.window };
      if (root.URLState) deps.setHash(root.URLState.updateHashParams(viewParams(next), deps.getHash()));
      render(container, st.data, deps);
    };
    var controls = el('div', 'mhs-controls');
    controls.appendChild(renderSwitch('Message type', TYPES, view.type, function (k) { choose({ type: k }); }));
    controls.appendChild(renderSwitch('Period', PERIODS, view.window, function (k) { choose({ window: k }); }));
    container.appendChild(controls);
    var v = buildView(data, view);
    container.appendChild(renderHeadlines(v));
    container.appendChild(renderBars(v));
    container.appendChild(renderNotes(model));
    container.appendChild(fold(st, 'all-numbers', 'All numbers', renderTable(model)));
    container.appendChild(fold(st, 'how', 'How this is counted', howCounted()));
    if (focusKey) {
      var again = findFocus(container, focusKey);
      // Without a scroll: the refresh must not move a page read further down.
      if (again && typeof again.focus === 'function') again.focus({ preventScroll: true });
    }
    return model;
  }

  function renderError(container, err) {
    if (!container) return;
    container.textContent = '';
    container.appendChild(heading());
    container.appendChild(el('p', 'mhs-error', 'Could not load the message counts: ' + String(err && err.message || err)));
  }

  var retryTimer = null;

  // Fetch and render; while the server's first build runs, retry once per
  // BUILDING_RETRY_MS as long as the container is still on the page.
  function load(container, api, deps) {
    if (!container || typeof api !== 'function') return Promise.resolve();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    return api('/analytics/message-hash-scope', { ttl: 0 }).then(function (data) {
      var model = render(container, data, deps);
      if (model && model.state === 'building') {
        retryTimer = setTimeout(function () {
          retryTimer = null;
          if (container.isConnected) load(container, api, deps);
        }, BUILDING_RETRY_MS);
      }
    }, function (err) { renderError(container, err); });
  }

  function stop() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  root.MessageHashScope = {
    URL_PARAMS: URL_PARAMS, buildModel: buildModel, buildView: buildView, parseView: parseView, viewParams: viewParams,
    render: render, load: load, stop: stop,
  };
})(typeof window !== 'undefined' ? window : this);
