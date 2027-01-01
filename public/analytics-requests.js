/* === CoreScope — analytics-requests.js (#1548) ===
 * Analytics › Requests: who asks the most, and which prefixes are asked
 * the most, from one GET /api/analytics/requests (the counters of the node
 * page's "Requests from the mesh", #1335).
 *
 * A request names its sender and its receiver by one byte each, so every
 * row is a prefix, never a proven node. Names come from the server only,
 * under the server's naming rule (#1335); the client never resolves a prefix
 * itself. Node pages show no request counts (#2063) and link here.
 * The wording stays neutral: asking often can be fine.
 *
 * Deep link: #/analytics?tab=requests&rtable=receivers&rsort=senders:asc.
 * rtable picks the table (senders by default), rsort its order (requests,
 * most first, by default). rprefix (#2063, two hex characters, receivers
 * only) marks that prefix's row, as a node page links here instead of
 * counting; a prefix that is not listed gets one line. Values are only
 * compared with ===. A value that does not apply, such as a column a phone
 * hides, falls back to the default and is taken out of the URL.
 *
 * Probable node (#2064, Asked the most only, never on a node page): the
 * server's guess from the last repeater of direct routes, worded here as
 * "probably X · n of m requests (p%)", "—" below the server's floor.
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup.
 */
(function (root) {
  'use strict';

  var PATH = '/analytics/requests';
  var URL_PARAMS = ['rtable', 'rsort', 'rprefix'];
  var TABLES = {
    senders: {
      label: 'Who asks the most',
      noun: 'sender prefixes',
      columns: [
        { key: 'prefix', label: 'Sender', sort: 'asc' },
        { key: 'requests', label: 'Requests a day', sort: 'desc', num: true },
        { key: 'receivers', label: 'Nodes asked', sort: 'desc', num: true, wide: true },
        { key: 'most', label: 'Asks most' },
        { key: 'flood', label: 'By flood', sort: 'desc', num: true, wide: true },
        { key: 'airtime', label: 'Airtime a day', sort: 'desc', num: true, wide: true },
        { key: 'name', label: 'Probable name' },
      ],
    },
    receivers: {
      label: 'Asked the most',
      noun: 'receiver prefixes',
      columns: [
        { key: 'prefix', label: 'Receiver', sort: 'asc' },
        { key: 'requests', label: 'Requests a day', sort: 'desc', num: true },
        { key: 'senders', label: 'Senders', sort: 'desc', num: true, wide: true },
        { key: 'top', label: 'Top sender' },
        { key: 'airtime', label: 'Airtime a day', sort: 'desc', num: true, wide: true },
        { key: 'nodes', label: 'Nodes with this prefix' },
        // #2064: a guess from the routes, apart from the counted columns.
        // Hidden at 640 px and below: the phone gets guessRow() instead.
        { key: 'probable', label: 'Probable node', wide: true },
      ],
    },
  };

  var NR = function () { return root.NodeRequests || {}; };
  function num(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function prefixText(p) { return String(p || '').toUpperCase(); }
  function plural(n, one, many) { return n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many); }
  function rounded(v) { return NR().rounded ? NR().rounded(v) : String(Math.round(v)); }
  function percent(v) { return NR().percent ? NR().percent(v) : Math.round(v) + '%'; }
  function airtime(ms) { return NR().airtime ? NR().airtime(ms) : Math.round(ms / 1000) + ' s'; }

  // narrow: a phone, where the wide columns are hidden (style.css 640 px).
  function sortable(table, key, narrow) {
    return list(TABLES[table].columns).some(function (c) { return c.key === key && c.sort && !(narrow && c.wide); });
  }

  // The view from the hash's query parameters.
  function parseView(params, narrow) {
    params = params || {};
    var table = params.rtable === 'receivers' ? 'receivers' : 'senders';
    var parsed = root.URLState && root.URLState.parseSort(params.rsort);
    var sort = { column: 'requests', direction: 'desc' };
    if (parsed && sortable(table, parsed.column, narrow)) sort = parsed;
    var prefix = table === 'receivers' && /^[0-9a-f]{2}$/i.test(params.rprefix || '') ? params.rprefix.toLowerCase() : '';
    return { table: table, sort: sort, prefix: prefix || undefined };
  }

  // The hash parameters for a view; defaults are left out.
  function viewParams(view) {
    var s = view.sort;
    var dflt = s.column === 'requests' && s.direction === 'desc';
    return {
      rtable: view.table === 'receivers' ? 'receivers' : '',
      rsort: dflt || !root.URLState ? '' : root.URLState.serializeSort(s.column, s.direction),
      rprefix: view.table === 'receivers' && view.prefix ? view.prefix : '',
    };
  }

  // A click on a column header: the same column turns the order round,
  // another starts in its own direction.
  function nextSort(table, sort, key) {
    if (!sortable(table, key)) return sort;
    if (sort.column === key) return { column: key, direction: sort.direction === 'asc' ? 'desc' : 'asc' };
    var col = TABLES[table].columns.filter(function (c) { return c.key === key; })[0];
    return { column: key, direction: col.sort };
  }

  var SORT_VALUE = {
    prefix: function (r) { return String(r.prefix || ''); },
    requests: function (r) { return num(r.requests); },
    receivers: function (r) { return num(r.receivers); },
    senders: function (r) { return num(r.senders); },
    flood: function (r) { return num(r.floodShare); },
    airtime: function (r) { return num(r.airtimeMsPerDay); },
  };

  // Ties fall back to most requests, then the prefix, so the order is stable.
  function sortRows(rows, sort) {
    var value = SORT_VALUE[sort.column] || SORT_VALUE.requests;
    var dir = sort.direction === 'asc' ? 1 : -1;
    return list(rows).slice().sort(function (a, b) {
      var va = value(a), vb = value(b);
      if (va !== vb) return (va < vb ? -1 : 1) * dir;
      if (num(a.requests) !== num(b.requests)) return num(b.requests) - num(a.requests);
      return String(a.prefix || '') < String(b.prefix || '') ? -1 : 1;
    });
  }

  // A link to a node's request section. A non-key never becomes a link,
  // nor does a node hidden by its name: this table names it, but its node
  // page answers 404 (#1548), so it is plain text.
  function nodeLink(n) {
    if (!n || !/^[0-9a-f]{64}$/i.test(n.pubkey || '')) return null;
    var name = String(n.name || n.pubkey);
    if (n.nameHidden === true) return { name: name, href: null };
    return { name: name, href: '#/nodes/' + n.pubkey + '?section=node-requests' };
  }

  // A probable sender identity, as the node page links it.
  function identityLink(id) {
    if (!id || !/^[0-9a-f]{64}$/i.test(id.pubkey || '') || id.matchedBy !== 'login-prefix' || !id.name) return null;
    var href = id.knownExit === true ? '#/observers/' + id.pubkey.toUpperCase() : '#/nodes/' + id.pubkey;
    return { name: String(id.name), href: id.nameHidden === true ? null : href, knownExit: id.knownExit === true };
  }

  // The sender's name at one receiver: one identity, or a shared prefix.
  function pairName(p) {
    if (!p) return null;
    if (p.sender) {
      var one = identityLink(p.sender);
      return one ? { lead: 'probably', names: [one] } : null;
    }
    var many = list(p.senderCandidates).map(identityLink).filter(Boolean);
    return many.length ? { lead: 'shared, possibly', names: many } : null;
  }

  function prefixNodes(v) {
    var nodes = list(v.nodes).map(nodeLink).filter(Boolean);
    var count = Math.max(num(v.nodeCount), nodes.length);
    return { nodes: nodes, more: count - nodes.length, shared: v.ambiguous === true };
  }

  // #2064: the row's probable receiver, a node or a group of two or three,
  // and the share of the row's requests whose route points there. The
  // server applies the rule and its floor; this only words it.
  function probableEntry(p, total) {
    if (!p) return null;
    var nodes = list(p.nodes).map(nodeLink).filter(Boolean);
    var n = num(p.requests);
    // A group with an unusable entry is not shown in part.
    if (!nodes.length || nodes.length !== list(p.nodes).length || !n || !total) return null;
    var count = n.toLocaleString('en-US') + ' of ' + total.toLocaleString('en-US') +
      (nodes.length === 1 ? ' requests' : '') + ' (' + percent(100 * n / total) + ')';
    return { nodes: nodes, count: count, incomplete: p.incomplete === true };
  }

  // receivers counts receiver prefixes, not proven nodes (N2).
  function nameScope(all, part, requests, total) {
    if (part >= all) return 'for all ' + plural(all, 'receiver prefix', 'receiver prefixes') + ' it asks';
    return 'for ' + part.toLocaleString('en-US') + ' of the ' + plural(all, 'receiver prefix', 'receiver prefixes') + ' it asks, ' +
      requests.toLocaleString('en-US') + ' of ' + plural(total, 'request', 'requests');
  }

  // Pure: what each row shows. canName is false while the period is not
  // fully counted, so no name is shown even from an older answer.
  function senderRow(r, canName) {
    var name = canName && r.name ? identityLink(r.name) : null;
    var row = {
      prefix: String(r.prefix || ''),
      code: prefixText(r.prefix),
      // More than one key is known on this byte (N4).
      shared: r.ambiguous === true,
      perDay: rounded(num(r.requestsPerDay)),
      total: plural(num(r.requests), 'request', 'requests'),
      receivers: num(r.receivers).toLocaleString('en-US'),
      flood: num(r.requests) ? percent(num(r.floodShare) * 100) : '—',
      airtime: num(r.airtimeMsPerDay) ? airtime(num(r.airtimeMsPerDay)) : '—',
      most: list(r.topReceivers).map(function (p) {
        var n = prefixNodes(p);
        return {
          code: prefixText(p.prefix),
          count: num(p.requests).toLocaleString('en-US'),
          requests: num(p.requests),
          nodes: n.nodes,
          more: n.more,
          shared: n.shared,
          // The row's own name already says it; only differing names here.
          name: canName && !name ? pairName(p) : null,
        };
      }),
      name: null,
    };
    if (name) {
      row.name = { link: name, scope: nameScope(num(r.receivers), num(r.name.receivers), num(r.name.requests), num(r.requests)) };
    }
    return row;
  }

  function receiverRow(r, canName) {
    var n = prefixNodes(r);
    var t = r.topSender;
    return {
      prefix: String(r.prefix || ''),
      code: prefixText(r.prefix),
      perDay: rounded(num(r.requestsPerDay)),
      total: plural(num(r.requests), 'request', 'requests'),
      senders: num(r.senders).toLocaleString('en-US'),
      airtime: num(r.airtimeMsPerDay) ? airtime(num(r.airtimeMsPerDay)) : '—',
      top: t ? { code: prefixText(t.prefix), count: num(t.requests).toLocaleString('en-US'), name: canName ? pairName(t) : null } : null,
      nodes: n.nodes,
      more: n.more,
      shared: n.shared,
      probable: canName ? probableEntry(r.probableReceiver, num(r.requests)) : null,
    };
  }

  function coverageNote(d) {
    var hours = num(d.windowDays) * 24;
    var period = hours === 24 ? 'the last 24 hours' : 'the last ' + num(d.windowDays) + ' days';
    if (!hours || !num(d.coverageHours)) return 'The server could not confirm how much of ' + period + ' it has counted. The numbers may be too low, and names are left out.';
    if (num(d.coverageHours) >= hours) return '';
    return 'Only ' + num(d.coverageHours) + ' of the last ' + hours + ' hours are fully counted, so these daily numbers are probably too low, and names are left out.';
  }

  // Names may be shown only when the whole period is counted (#1548).
  function canName(d) {
    d = d || {};
    var hours = num(d.windowDays) * 24;
    return hours > 0 && num(d.coverageHours) >= hours;
  }

  // Pure: the whole tab from the API answer and the view.
  function buildModel(d, view) {
    d = d || {};
    var hours = num(d.windowDays) * 24;
    // incomplete withholds names only where it happened, on the server,
    // as the node page does per receiver; a partial period withholds all.
    var canNameAll = canName(d);
    var table = d[view.table] || {};
    var rows = sortRows(table.rows, view.sort).map(function (r) {
      return view.table === 'senders' ? senderRow(r, canNameAll) : receiverRow(r, canNameAll);
    });
    var total = num(table.total);
    var prefix = view.table === 'receivers' && view.prefix ? view.prefix : '';
    var hit = !!prefix && rows.some(function (r) { return r.prefix.toLowerCase() === prefix; });
    var period = hours === 24 ? 'the last 24 hours' : 'the last ' + num(d.windowDays) + ' days';
    var prefixNote = '';
    if (prefix && !hit && rows.length) {
      prefixNote = rows.length < total
        ? 'Prefix ' + prefixText(prefix) + ' is not among the ' + rows.length + ' busiest receiver prefixes.'
        : 'No requests to prefix ' + prefixText(prefix) + ' were counted in ' + period + '.';
    }
    return {
      period: period,
      coverage: coverageNote(d),
      incomplete: d.incomplete === true ? 'Some requests or logins could not be counted pair by pair, so totals per sender may be too low and some names may be left out.' : '',
      count: rows.length < total
        ? 'The ' + rows.length + ' busiest of ' + plural(total, TABLES[view.table].noun.replace(/es$/, ''), TABLES[view.table].noun) + '. Sorting reorders these rows.'
        : plural(total, TABLES[view.table].noun.replace(/es$/, ''), TABLES[view.table].noun) + '.',
      rows: rows,
      hit: hit,
      prefixNote: prefixNote,
    };
  }

  // ---- DOM ----
  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // Names come from the mesh: <bdi> keeps a right-to-left name from
  // turning the words around it.
  function link(item) {
    if (!item.href) {
      var t = h('span', 'req-an-plain');
      t.appendChild(h('bdi', null, item.name));
      t.title = 'Hidden elsewhere on this site by its name, so it has no node page';
      return t;
    }
    var a = h('a');
    a.appendChild(h('bdi', null, item.name));
    a.href = item.href;
    return a;
  }
  function names(parent, n) {
    if (!n) return;
    parent.appendChild(document.createTextNode(n.lead + ' '));
    n.names.forEach(function (item, i) {
      if (i) parent.appendChild(document.createTextNode(' or '));
      parent.appendChild(link(item));
      if (item.knownExit) parent.appendChild(document.createTextNode(' (known exit)'));
    });
  }
  function nodeList(parent, nodes, more, shared) {
    var wrap = h('span', 'req-an-nodes');
    nodes.forEach(function (n, i) {
      if (i) wrap.appendChild(document.createTextNode(', '));
      wrap.appendChild(link(n));
    });
    if (more > 0) wrap.appendChild(document.createTextNode((nodes.length ? ' and ' : '') + plural(more, 'more', 'more')));
    if (!nodes.length && more <= 0) wrap.appendChild(h('span', 'req-an-muted', 'no listed node'));
    if (shared) wrap.appendChild(h('span', 'req-an-muted req-an-shared', ' (shared prefix)'));
    parent.appendChild(wrap);
  }

  function senderCell(key, row) {
    var td = h('td');
    switch (key) {
      case 'prefix':
        td.appendChild(h('strong', 'req-an-code', row.code));
        if (row.shared) td.appendChild(h('span', 'req-an-sub req-an-shared', 'shared prefix'));
        break;
      case 'requests':
        td.appendChild(document.createTextNode(row.perDay));
        td.appendChild(h('span', 'req-an-sub', row.total));
        break;
      case 'receivers': td.textContent = row.receivers; break;
      case 'flood': td.textContent = row.flood; break;
      case 'airtime': td.textContent = row.airtime; break;
      case 'most': {
        var ul = h('ul', 'req-an-list');
        row.most.forEach(function (p) {
          var li = h('li');
          li.appendChild(h('strong', 'req-an-code', p.code));
          // #2064: the count is the prefix's, not its node's.
          li.appendChild(document.createTextNode(' · ' + plural(p.requests, 'request', 'requests') + (p.nodes.length || p.more > 0 ? ' to the prefix of ' : ' to the prefix, ')));
          nodeList(li, p.nodes, p.more, p.shared);
          if (p.name) {
            var span = h('span', 'req-an-pair');
            names(span, p.name);
            li.appendChild(span);
          }
          ul.appendChild(li);
        });
        td.appendChild(ul);
        break;
      }
      case 'name':
        if (!row.name) { td.appendChild(h('span', 'req-an-muted', '—')); break; }
        td.appendChild(document.createTextNode('probably '));
        td.appendChild(link(row.name.link));
        if (row.name.link.knownExit) td.appendChild(document.createTextNode(' (known exit)'));
        td.appendChild(h('span', 'req-an-sub', row.name.scope));
        break;
    }
    return td;
  }

  function receiverCell(key, row) {
    var td = h('td');
    switch (key) {
      case 'prefix': td.appendChild(h('strong', 'req-an-code', row.code)); break;
      case 'requests':
        td.appendChild(document.createTextNode(row.perDay));
        td.appendChild(h('span', 'req-an-sub', row.total));
        break;
      case 'senders': td.textContent = row.senders; break;
      case 'airtime': td.textContent = row.airtime; break;
      case 'top':
        if (!row.top) { td.appendChild(h('span', 'req-an-muted', '—')); break; }
        td.appendChild(h('strong', 'req-an-code', row.top.code));
        td.appendChild(document.createTextNode(' · ' + row.top.count));
        if (row.top.name) {
          var span = h('span', 'req-an-pair');
          names(span, row.top.name);
          td.appendChild(span);
        }
        break;
      case 'nodes': nodeList(td, row.nodes, row.more, row.shared); break;
      case 'probable':
        if (!row.probable) { td.appendChild(h('span', 'req-an-muted', '—')); break; }
        // The lead word muted: a guess, apart from the counted columns.
        td.appendChild(h('span', 'req-an-muted req-an-guess', 'probably '));
        guessWords(td, row.probable);
        break;
    }
    return td;
  }

  // The guess itself, as the column and the phone line both word it.
  function guessWords(parent, probable) {
    probable.nodes.forEach(function (n, i, all) {
      if (i) parent.appendChild(document.createTextNode(i === all.length - 1 ? ' or ' : ', '));
      parent.appendChild(link(n));
    });
    parent.appendChild(document.createTextNode(' · ' + probable.count));
    if (probable.incomplete) parent.appendChild(h('span', 'req-an-sub', 'Some routes could not be kept, so this may be too low.'));
  }

  // PR 2066 F3: at 640 px and below the column is hidden and a row with a
  // guess gets this line under it, across the whole table, so names have the
  // full width. A row without a guess gets nothing. The stylesheet shows it
  // on phones only; it stays right after its row whatever the sort.
  function guessRow(row, columns) {
    if (!row.probable) return null;
    var tr = h('tr', 'req-an-guess-row');
    var td = h('td');
    td.colSpan = columns;
    td.appendChild(h('span', 'req-an-muted req-an-guess', 'Probable node: '));
    guessWords(td, row.probable);
    tr.appendChild(td);
    return tr;
  }

  function table(model, view, onSort) {
    var spec = TABLES[view.table];
    var t = h('table', 'req-an-table');
    t.dataset.table = view.table;
    var caption = h('caption', 'sr-only', spec.label + ', ' + model.count);
    t.appendChild(caption);
    var hr = t.createTHead().insertRow();
    spec.columns.forEach(function (c) {
      var th = h('th');
      th.scope = 'col';
      th.dataset.col = c.key;
      if (c.num) th.classList.add('req-an-num');
      if (c.wide) th.classList.add('req-an-wide');
      if (c.sort) {
        var btn = h('button', 'req-an-sort', c.label);
        btn.type = 'button';
        btn.dataset.sort = c.key;
        btn.addEventListener('click', function () { onSort(c.key); });
        th.appendChild(btn);
        if (view.sort.column === c.key) th.setAttribute('aria-sort', view.sort.direction === 'asc' ? 'ascending' : 'descending');
      } else {
        th.textContent = c.label;
      }
      hr.appendChild(th);
    });
    var tbody = t.createTBody();
    model.rows.forEach(function (row) {
      var tr = tbody.insertRow();
      tr.dataset.prefix = row.prefix;
      if (view.prefix && view.table === 'receivers' && row.prefix.toLowerCase() === view.prefix) {
        tr.classList.add('req-an-hit');
        tr.setAttribute('aria-current', 'true');
      }
      spec.columns.forEach(function (c) {
        var td = view.table === 'senders' ? senderCell(c.key, row) : receiverCell(c.key, row);
        if (c.num) td.classList.add('req-an-num');
        if (c.wide) td.classList.add('req-an-wide');
        td.dataset.col = c.key;
        tr.appendChild(td);
      });
      // colSpan counts the columns a phone shows: a larger span would add
      // empty columns to the fixed layout and squeeze the others.
      var line = view.table === 'receivers' ? guessRow(row, spec.columns.filter(function (c) { return !c.wide; }).length) : null;
      if (line) {
        tr.classList.add('req-an-has-guess');
        tbody.appendChild(line);
      }
    });
    return t;
  }

  function errorText(err) {
    var status = err && err.status;
    if (status === 404) return 'Request statistics are switched off on this server.';
    if (status === 503) return 'The request statistics are not ready yet. Try again in a minute.';
    return 'Could not load the request statistics.';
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

  // render draws the tab into el from fetchJSON(path, opts), the app's
  // cached api(). An answer that arrives after the user left the tab
  // (current() false) is dropped. deps (tests): getHash, setHash, urlState.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var live = function () { return el.isConnected && (!current || current()); };
    var narrow = deps.narrow != null ? deps.narrow
      : !!(root.matchMedia && root.matchMedia('(max-width: 640px)').matches);
    var view = parseView(hashParams(getHash), narrow);
    el.textContent = '';
    el.appendChild(h('div', 'text-center text-muted req-an-loading', 'Loading…'));
    // retry503:false, as on the node page: no minute of retries behind a
    // warm-up banner; the error below says to try again.
    return Promise.resolve().then(function () { return fetchJSON(PATH, { ttl: 30000, retry503: false }); }).then(function (d) {
      if (!live()) return;
      // A value that did not apply leaves the URL (N5).
      if (urlState) {
        var canonical = urlState.updateHashParams(viewParams(view), getHash());
        if (canonical !== getHash()) setHash(canonical);
      }
      el.textContent = '';
      var wrap = h('div', 'req-an');
      wrap.appendChild(h('h3', 'req-an-title', 'Requests over the mesh'));
      var intro = h('div', 'req-an-intro');
      var period = buildModel(d, view).period;
      intro.appendChild(h('p', null, 'Nodes ask each other over the mesh for status, telemetry or neighbours. These tables count those requests in ' + period + ', from what the observers heard.'));
      intro.appendChild(h('p', null, 'A request carries only the first byte of each key, the prefix. A row is a prefix, not a proven node: several nodes can share one, and their requests are counted together. Asking often can be fine, for example for a status display.'));
      // #2063: node pages show no senders any more, so no comparison with them.
      intro.appendChild(h('p', null, 'A probable name is a best guess from a login before the requests, never proof. It needs the whole period counted, enough requests a day from that sender to that receiver, and a login before the first of them.'));
      // #2064: the explanation is text, not a tooltip, so a phone reads it too.
      intro.appendChild(h('p', 'req-an-probable-note', 'Most requests cannot be tied to a node: they came by flood or were heard without their route. Probable node in Asked the most is a guess apart from the counts. On a direct route the last repeater is next to the receiver, and when only one, two or three nodes whose key starts with this row\'s prefix are its known neighbours, the requests through it point to them. The share is how many of the row\'s requests point there; it is not how sure the guess is. "—" means too few requests point to one node or group, or the period is not fully counted.'));
      intro.appendChild(h('p', null, 'A node hidden elsewhere on this site by its name is still named here, as text without a link: these tables show who spends airtime asking other people\'s nodes, and a new name does not change that. A node the operator has blocked is never named.'));
      wrap.appendChild(intro);
      wrap.appendChild(h('p', 'req-an-note req-an-scope-notice', 'This tab is network-wide: the Region, Area and Danish area filters and the time window above do not apply here. It always counts ' + period + '.'));
      var switcher = h('div', 'req-an-switch');
      switcher.setAttribute('role', 'group');
      switcher.setAttribute('aria-label', 'Table');
      var buttons = {};
      Object.keys(TABLES).forEach(function (k) {
        var b = h('button', 'req-an-switch-btn', TABLES[k].label);
        b.type = 'button';
        b.dataset.table = k;
        b.addEventListener('click', function () {
          if (view.table === k) return;
          setView({ table: k, sort: { column: 'requests', direction: 'desc' }, prefix: undefined });
        });
        buttons[k] = b;
        switcher.appendChild(b);
      });
      wrap.appendChild(switcher);
      var notes = h('div', 'req-an-notes');
      var count = h('p', 'req-an-count');
      count.setAttribute('aria-live', 'polite');
      var slot = h('div', 'req-an-slot');
      wrap.appendChild(notes);
      wrap.appendChild(count);
      wrap.appendChild(slot);
      el.appendChild(wrap);

      function draw(focusSort, first) {
        var model = buildModel(d, view);
        Object.keys(buttons).forEach(function (k) { buttons[k].setAttribute('aria-pressed', String(view.table === k)); });
        notes.textContent = '';
        if (model.coverage) notes.appendChild(h('p', 'req-an-note req-an-coverage', model.coverage));
        if (model.incomplete) notes.appendChild(h('p', 'req-an-note req-an-incomplete', model.incomplete));
        if (model.prefixNote) notes.appendChild(h('p', 'req-an-note req-an-prefix-note', model.prefixNote));
        count.textContent = model.count;
        slot.textContent = '';
        if (!model.rows.length) {
          slot.appendChild(h('p', 'req-an-note req-an-empty', 'No requests counted in ' + model.period + '.'));
          return;
        }
        slot.appendChild(table(model, view, function (key) { setView({ sort: nextSort(view.table, view.sort, key) }, key); }));
        // Keep the focus on the header that was used: the table is redrawn.
        if (focusSort) {
          var again = slot.querySelector('button[data-sort="' + focusSort + '"]');
          if (again) again.focus();
        } else if (first) {
          // A link to a prefix's row opens with that row in view.
          var hitRow = slot.querySelector('tr.req-an-hit');
          if (hitRow && hitRow.scrollIntoView) hitRow.scrollIntoView({ block: 'center' });
        }
      }
      function setView(patch, focusSort) {
        Object.keys(patch).forEach(function (k) { view[k] = patch[k]; });
        if (urlState && live()) {
          var nh = urlState.updateHashParams(viewParams(view), getHash());
          if (nh !== getHash()) setHash(nh);
        }
        draw(focusSort);
      }
      draw(null, true);
    }, function (err) {
      if (!live()) return;
      el.textContent = '';
      var box = h('div', 'text-center text-muted req-an-error');
      el.appendChild(box);
      // #2038: "switched off" is final; any other failure can be tried again.
      if (root.RetryNotice && !(err && err.status === 404)) {
        root.RetryNotice.showIn(box, el, errorText(err), function () { return render(el, fetchJSON, current, deps); });
      } else box.textContent = errorText(err);
    });
  }

  root.AnalyticsRequests = {
    PATH: PATH, URL_PARAMS: URL_PARAMS, TABLES: TABLES,
    parseView: parseView, viewParams: viewParams, nextSort: nextSort, sortRows: sortRows,
    buildModel: buildModel, coverageNote: coverageNote, errorText: errorText,
    // #1805: Analytics › Airtime draws its ten busiest rows with these, so a
    // prefix, a name and a hidden node read the same on both tabs.
    senderCell: senderCell, receiverCell: receiverCell, guessRow: guessRow,
    // #1977: Airtime's Who builds its rows from the airtime walk's counts
    // with these, so a row reads as on this tab, under this tab's naming rule.
    senderRow: senderRow, receiverRow: receiverRow, canName: canName,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
