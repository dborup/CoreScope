/* === CoreScope — analytics-message-hash-scope.js (#1045) ===
 * Analytics → Scopes → Hygiene: "Messages Sent With a 1-Byte Hash or
 * Without a Scope", from GET /api/analytics/message-hash-scope.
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
  var MARKS = [
    { key: 'oneByte', label: 'Sent with 1-byte hash' },
    { key: 'noScope', label: 'No scope' },
    { key: 'both', label: 'Both' },
    { key: 'unknownHashSize', label: 'Hash size unknown', optional: true },
    { key: 'unknownScope', label: 'Scope unknown', optional: true },
  ];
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
      var totals = windows.map(function (w) { return num(w[kind.key] && w[kind.key].total); });
      var rows = [{ key: 'total', label: 'Total', total: true, cells: totals.map(function (t) { return { count: t, share: null }; }) }];
      MARKS.forEach(function (mark) {
        var counts = windows.map(function (w) { return num(w[kind.key] && w[kind.key][mark.key]); });
        if (mark.optional && counts.every(function (c) { return c === 0; })) return;
        rows.push({
          key: mark.key,
          label: mark.label,
          cells: counts.map(function (c, i) { return { count: c, share: share(c, totals[i]) }; }),
        });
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
    frag.appendChild(el('h4', 'mhs-title', 'Messages Sent With a 1-Byte Hash or Without a Scope'));
    frag.appendChild(el('p', 'text-muted mhs-intro',
      'Channel and direct messages sent as flood, counted once per transmission. ' +
      'Share is of all counted messages in the window. The marks are the same as on the Channels page: ' +
      '"Sent with: 1-byte" and "no scope". Channel messages this server cannot read are counted too.'));
    return frag;
  }

  function renderTable(model) {
    var wrap = el('div', 'mhs-table-wrap');
    var table = el('table', 'data-table analytics-table mhs-table');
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
        var tr = el('tr', r.total ? 'mhs-total' : null);
        tr.setAttribute('data-row', r.key);
        var label = el('th', null, r.label);
        label.setAttribute('scope', 'row');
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
