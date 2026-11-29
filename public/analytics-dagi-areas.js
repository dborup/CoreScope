/* === CoreScope — analytics-dagi-areas.js (Analytics › Areas (DAGI), #1002 M1) === */
'use strict';

/*
 * The overview of one Danish area (kommune, landsdel, region, postnummer)
 * picked with the DAGI filter (dagi-filter.js), from
 * GET /api/analytics/dagi-area. The server computes every area in one
 * background pass per analytics cycle; this file only asks for the picked
 * one and draws it.
 *
 * Nothing is requested before DagiFilter.ready(): a code from a link is
 * checked against /api/config/dagi first, and an unknown one is never sent.
 * Every text is set with textContent (no HTML strings), so names and codes
 * from the network cannot inject markup.
 *
 * Region and time-window filters do not apply: the numbers cover the whole
 * network and the last 24 h, which the tab says above the card. The
 * comparison table (M2) and the choropleth (M3) are later milestones.
 * Customizer (AGENTS.md rule 8, #1002 M4): the 24 h window, the 7-day
 * "new" age and the top 5 are fixed for now.
 */
(function () {
  var API = '/api/analytics/dagi-area';
  var FILTER_NOTE = 'Region and time-window filters do not apply to this tab: the numbers cover the whole network, last 24 h.';
  var PROMPT = 'Pick a kommune, landsdel, region or postnummer with the Danish area filter above to see its numbers.';
  var OFF = 'Danish areas (DAGI) are off on this server.';
  var FAILED = 'Could not load the area overview. Try again in a moment.';
  var NO_BUSIEST = 'No repeater in this area relayed a resolved packet in the last 24 h.';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var _token = 0;     // the latest render; an older answer is dropped
  var _abort = null;  // the request in flight

  /* ---------- pure helpers (tested) ---------- */

  function fmtInt(n) {
    n = Number(n) || 0;
    return n.toLocaleString('en-US');
  }

  /** One decimal (or `d`), '—' for null or not a number. */
  function fmtDec(v, d) {
    if (v == null || v === '' || !isFinite(Number(v))) return '—';
    return Number(v).toFixed(d == null ? 1 : d);
  }

  /** Transmissions per hour over the covered hours, null when none. */
  function perHour(total, hours) {
    hours = Number(hours);
    if (!(hours > 0)) return null;
    return (Number(total) || 0) / hours;
  }

  function plural(n, one, many) { return fmtInt(n) + ' ' + (n === 1 ? one : many); }

  /** The card's sub-heading: layer and code, a kommune's region, the area. */
  function areaMeta(entry, resp) {
    var parts = [];
    var row = (resp && resp.row) || {};
    var title = (entry && entry.title) || '';
    if (row.group) parts.push(title + ' (street postcodes)');
    else if (row.outsideKommune) parts.push('Outside the kommune division');
    else if (title && entry.layer !== 'postnummer') parts.push(title + ' ' + (row.code || entry.code));
    else if (title) parts.push(title);
    if (resp && resp.region && resp.region.name) parts.push(resp.region.name);
    if (row.areaKm2 > 0) parts.push(fmtDec(row.areaKm2, row.areaKm2 < 10 ? 1 : 0) + ' km²');
    return parts.join(' · ');
  }

  /** The cards: [key, value, label, detail]. Quiet is degraded + silent
   *  (classifyNodeHealth's buckets). */
  function statCards(resp) {
    var r = resp.row || {};
    var hours = resp.coveredHours;
    var heardH = perHour(r.heard, hours), relayedH = perHour(r.relayed, hours);
    var quiet = (Number(r.degraded) || 0) + (Number(r.silent) || 0);
    var cards = [
      ['nodes', fmtInt(r.nodes), 'Nodes', ''],
      ['repeaters', fmtInt(r.repeaters), 'Repeaters', ''],
      ['rooms', fmtInt(r.rooms), 'Rooms', ''],
      ['companions', fmtInt(r.companions), 'Companions', ''],
      ['sensors', fmtInt(r.sensors), 'Sensors', ''],
    ];
    if (r.otherRoles > 0) cards.push(['other', fmtInt(r.otherRoles), 'Other roles', '']);
    cards.push(
      ['active', fmtInt(r.active), 'Active', ''],
      ['quiet', fmtInt(quiet), 'Quiet', fmtInt(r.degraded) + ' degraded · ' + fmtInt(r.silent) + ' silent'],
      ['new', fmtInt(r.new7d), 'New (7 days)', ''],
      ['observers', fmtInt(r.observers), 'Observers', 'heard something, 24 h'],
      ['density', fmtDec(r.repeatersPer100Km2, 1), 'Repeaters / 100 km²', ''],
      ['hops-heard', fmtDec(r.avgHopsHeard, 1), 'Avg hops, heard', 'packets heard here'],
      ['hops-relayed', fmtDec(r.avgHopsRelayed, 1), 'Avg hops, relayed', 'packets relayed here'],
      ['heard', fmtInt(r.heard), 'Packets heard (24 h)', heardH == null ? '' : fmtDec(heardH, 1) + ' per hour'],
      ['relayed', fmtInt(r.relayed), 'Packets relayed (24 h)', relayedH == null ? '' : fmtDec(relayedH, 1) + ' per hour']
    );
    return cards;
  }

  /** The national notes under the card. */
  function notices(resp) {
    var out = [];
    var t = (resp && resp.totals) || {};
    if (t.unpositioned > 0) {
      out.push((t.unpositioned === 1 ? '1 node has' : fmtInt(t.unpositioned) + ' nodes have') + ' no position, so no area includes ' + (t.unpositioned === 1 ? 'it' : 'them') + '.');
    }
    if (t.outsideDenmark > 0) {
      out.push(plural(t.outsideDenmark, 'node is', 'nodes are') + ' outside Denmark (abroad or at sea) and in no area.');
    }
    if (resp && resp.partialWindow) {
      out.push('The server holds ' + fmtDec(resp.coveredHours, 1) + ' h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours.');
    }
    return out;
  }

  /** Polyline points for values in a w × h box, oldest left. */
  function sparkPoints(values, w, h) {
    var max = 0;
    values.forEach(function (v) { if (v > max) max = v; });
    var n = values.length;
    return values.map(function (v, i) {
      var x = n > 1 ? (i * w) / (n - 1) : 0;
      var y = max > 0 ? h - 2 - (v / max) * (h - 4) : h - 2;
      return Math.round(x * 10) / 10 + ',' + Math.round(y * 10) / 10;
    }).join(' ');
  }

  /* ---------- DOM ---------- */

  function make(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function buildCards(doc, resp) {
    var grid = make(doc, 'div', 'stats-grid analytics-dagi-stats');
    statCards(resp).forEach(function (c) {
      var card = make(doc, 'div', 'stat-card');
      card.setAttribute('data-stat', c[0]);
      card.appendChild(make(doc, 'div', 'stat-value', c[1]));
      card.appendChild(make(doc, 'div', 'stat-label', c[2]));
      if (c[3]) card.appendChild(make(doc, 'div', 'stat-detail', c[3]));
      grid.appendChild(card);
    });
    return grid;
  }

  function buildSpark(doc, label, values, kind) {
    var wrap = make(doc, 'div', 'analytics-dagi-spark analytics-dagi-spark-' + kind);
    var total = 0;
    values.forEach(function (v) { total += Number(v) || 0; });
    wrap.appendChild(make(doc, 'div', 'analytics-dagi-spark-label', label));
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 240 40');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'analytics-dagi-spark-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label + ': ' + fmtInt(total) + ' in the last 24 hours, by hour');
    var line = doc.createElementNS(SVG_NS, 'polyline');
    line.setAttribute('points', sparkPoints(values, 240, 40));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke-width', '1.5');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.appendChild(line);
    wrap.appendChild(svg);
    var axis = make(doc, 'div', 'analytics-dagi-spark-axis');
    axis.appendChild(make(doc, 'span', '', '−24 h'));
    axis.appendChild(make(doc, 'span', '', 'now'));
    wrap.appendChild(axis);
    return wrap;
  }

  function buildBusiest(doc, list) {
    var box = make(doc, 'div', 'analytics-dagi-busiest');
    box.appendChild(make(doc, 'h4', '', 'Busiest repeaters (relayed, 24 h)'));
    if (!list || !list.length) {
      box.appendChild(make(doc, 'p', 'text-muted', NO_BUSIEST));
      return box;
    }
    var ol = make(doc, 'ol', 'analytics-dagi-busiest-list');
    list.forEach(function (r, i) {
      var li = make(doc, 'li');
      // The rank is drawn here: a flex li draws no list marker. The ol
      // already tells a screen reader the position.
      var rank = make(doc, 'span', 'analytics-dagi-busiest-rank', (i + 1) + '.');
      rank.setAttribute('aria-hidden', 'true');
      li.appendChild(rank);
      var a = make(doc, 'a', 'analytics-dagi-busiest-name', r.name || String(r.publicKey || '').slice(0, 8));
      a.href = '#/nodes/' + encodeURIComponent(String(r.publicKey || ''));
      li.appendChild(a);
      li.appendChild(make(doc, 'span', 'analytics-dagi-busiest-count', fmtInt(r.relayed)));
      ol.appendChild(li);
    });
    box.appendChild(ol);
    return box;
  }

  function buildOverview(doc, entry, resp) {
    var card = make(doc, 'section', 'analytics-dagi-card');
    card.setAttribute('aria-label', 'Area overview');
    var head = make(doc, 'div', 'analytics-dagi-head');
    head.appendChild(make(doc, 'h3', 'analytics-dagi-title', (entry && entry.label) || (resp.row && resp.row.name) || ''));
    head.appendChild(make(doc, 'div', 'analytics-dagi-meta text-muted', areaMeta(entry, resp)));
    card.appendChild(head);
    card.appendChild(buildCards(doc, resp));
    var sparks = make(doc, 'div', 'analytics-dagi-sparks');
    sparks.appendChild(buildSpark(doc, 'Packets heard per hour', resp.heardPerHour || [], 'heard'));
    sparks.appendChild(buildSpark(doc, 'Packets relayed per hour', resp.relayedPerHour || [], 'relayed'));
    card.appendChild(sparks);
    card.appendChild(buildBusiest(doc, resp.busiestRepeaters));
    return card;
  }

  function buildNotices(doc, lines) {
    var box = make(doc, 'div', 'analytics-dagi-notices');
    lines.forEach(function (t) { box.appendChild(make(doc, 'p', 'text-muted', t)); });
    return box;
  }

  /** Draw the tab into `container`. deps (tests): dagi (DagiFilter), fetch,
   *  doc. Returns a promise that settles when the tab is drawn. */
  function render(container, deps) {
    deps = deps || {};
    var doc = deps.doc || document;
    var dagi = deps.dagi || window.DagiFilter;
    var fetchFn = deps.fetch || window.fetch.bind(window);
    var my = ++_token;
    if (_abort) { try { _abort.abort(); } catch (e) { /* already done */ } }
    _abort = null;
    container.textContent = '';
    var root = make(doc, 'div', 'analytics-dagi-areas');
    root.setAttribute('data-testid', 'dagi-areas-tab');
    root.appendChild(make(doc, 'p', 'analytics-dagi-note', FILTER_NOTE));
    var body = make(doc, 'div', 'analytics-dagi-body', 'Loading…');
    root.appendChild(body);
    container.appendChild(root);
    function current() { return my === _token; }
    function show(node) {
      body.textContent = '';
      body.appendChild(node);
    }
    function credit() {
      var c = dagi.creditElement && dagi.creditElement();
      if (c) root.appendChild(c);
    }
    if (!dagi) { show(make(doc, 'p', 'text-muted', OFF)); return Promise.resolve(); }
    return dagi.enabled().then(function (on) {
      if (!current()) return null;
      if (!on) { show(make(doc, 'p', 'text-muted', OFF)); return null; }
      return dagi.ready().then(function () {
        if (!current()) return null;
        var entry = dagi.selectedEntry();
        var qs = dagi.queryString();
        if (!entry || !qs) {
          show(make(doc, 'p', 'analytics-dagi-prompt', PROMPT));
          credit();
          return null;
        }
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        _abort = ctrl;
        return fetchFn(API + '?' + qs.replace(/^&/, ''), ctrl ? { signal: ctrl.signal } : undefined)
          .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
          .then(function (resp) {
            if (!current()) return;
            if (_abort === ctrl) _abort = null;
            var frag = make(doc, 'div', 'analytics-dagi-result');
            frag.appendChild(buildOverview(doc, entry, resp));
            var lines = notices(resp);
            if (lines.length) frag.appendChild(buildNotices(doc, lines));
            show(frag);
            credit();
          });
      });
    }).catch(function () {
      if (current()) show(make(doc, 'p', 'text-muted analytics-dagi-error', FAILED));
    });
  }

  /** Leaving the tab: an answer still on its way is dropped. */
  function leave() {
    _token++;
    if (_abort) { try { _abort.abort(); } catch (e) { /* already done */ } }
    _abort = null;
  }

  window.AnalyticsDagiAreas = {
    render: render,
    leave: leave,
    _test: { fmtInt: fmtInt, fmtDec: fmtDec, perHour: perHour, areaMeta: areaMeta, statCards: statCards, notices: notices, sparkPoints: sparkPoints, FILTER_NOTE: FILTER_NOTE, PROMPT: PROMPT }
  };
})();
