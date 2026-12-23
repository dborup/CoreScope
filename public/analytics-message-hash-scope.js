/* === CoreScope — analytics-message-hash-scope.js (#1045, #1522) ===
 * Analytics → Scopes → Hygiene: "Messages by Hash Size and Scope", from
 * GET /api/analytics/message-hash-scope.
 *
 * #1522: the 1-, 2- and 3-byte widths side by side, each with an
 * "– of these, no scope (% of N-byte)" row under it (the 1-byte one is the
 * old "Both").
 * A width's share is of all counted messages; an "of these" share is of
 * that width's messages, which the intro says and the row's screen-reader
 * label spells out. A width with no messages shows "—" there. An answer
 * from an older server has no 2/3-byte fields: those rows are left out
 * rather than shown as zeros.
 *
 * One request per visit of the Hygiene view (and per 60 s Scopes refresh);
 * the server answers all three windows (24 h, 7 days, 30 days) from one
 * cached build. The marks are the Channels page's: "1-byte" is the sender's
 * path hash width ("Sent with: 1-byte"), "no scope" a plain FLOOD. Counted
 * once per transmission, flood only: direct-routed messages carry no scope
 * by design and are left out, which the note under the table says.
 *
 * Honest windows: a window the database does not fully hold says how many
 * days it really covers. A hash size or scope that could not be read is
 * shown as its own row, never folded into "1-byte" or "no scope".
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup. Deep link: #/analytics?tab=scopes&sub=hygiene.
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

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function heading() {
    var frag = document.createDocumentFragment();
    frag.appendChild(el('h4', 'mhs-title', 'Messages by Hash Size and Scope'));
    frag.appendChild(el('p', 'text-muted mhs-intro',
      'Channel and direct messages sent as flood, counted once per transmission. ' +
      'Share is of all counted messages in the window; on an "of these, no scope" row it is of that hash size\'s messages. ' +
      'The marks are the same as on the Channels page: "Sent with: N-byte" and "no scope". ' +
      'Channel messages this server cannot read are counted too.'));
    return frag;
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
        model.otherDays + '. "All messages" adds the two. ';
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

  function render(container, data) {
    if (!container) return;
    var model = buildModel(data);
    container.textContent = '';
    container.appendChild(heading());
    if (model.state === 'building') {
      container.appendChild(el('p', 'text-muted mhs-building', 'Counting messages… On a large database this can take a minute; the table appears when it is ready.'));
      return model;
    }
    container.appendChild(renderTable(model));
    container.appendChild(renderNotes(model));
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
  function load(container, api) {
    if (!container || typeof api !== 'function') return Promise.resolve();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    return api('/analytics/message-hash-scope', { ttl: 0 }).then(function (data) {
      var model = render(container, data);
      if (model && model.state === 'building') {
        retryTimer = setTimeout(function () {
          retryTimer = null;
          if (container.isConnected) load(container, api);
        }, BUILDING_RETRY_MS);
      }
    }, function (err) { renderError(container, err); });
  }

  function stop() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  root.MessageHashScope = { buildModel: buildModel, render: render, load: load, stop: stop };
})(typeof window !== 'undefined' ? window : this);
