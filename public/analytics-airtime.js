/* === CoreScope — analytics-airtime.js (#1805) ===
 * Analytics › Airtime: what uses the airtime in the mesh, who, and where,
 * from figures the server already has. Three parts, each with its own
 * request, loading, empty and error state, so one that fails or is
 * switched off leaves the other two standing:
 *
 *   What  — GET /api/analytics/relay-airtime-share, the call Overview
 *           makes (same query, same cache): the share of relay airtime
 *           per kind of packet, grouped for people, and the airtime of
 *           one packet of each group (score / count, all repeats counted).
 *   Who   — the ten prefixes that ask and are asked with the most
 *           airtime. #1977: counted in What's walk by its rule (the
 *           answer's groups.fetch.senders and receivers), names and nodes
 *           from GET /api/analytics/requests (#1548), the Requests tab's
 *           cached answer, by that tab's rule, drawn by its own row and
 *           cell functions. An answer without those fields (older server,
 *           groups switched off) shows the Requests rows, by airtime.
 *   Where — the nodes and observers behind Busiest Repeaters (Repeater
 *           Metrics), ranked by busiest-repeaters.js: the ten repeaters
 *           with the most seen airtime in their busiest hour.
 *
 * No airtime is computed here: every figure is the server's (one formula,
 * relay_airtime_share.go). Who and Where are lower bounds, What shows
 * shares and averages that can err either way, and the wording stays neutral: a busy repeater serves others.
 *
 * The DOM is built with createElement + textContent; no server value goes
 * into markup. Colours are CSS variables (style.css .air-an-*).
 */
(function (root) {
  'use strict';

  var REQUESTS_TTL = 30000; // the Requests tab's own ttl, so both share one answer

  // The groups for people, by numeric payload type (Go payloadTypeNames).
  // ADVERT rows are split by route_class; only adverts that travel (flood,
  // or seen both ways: mixed) are "Adverts that spread". Everything else,
  // types the client does not know included, is Other.
  var GROUPS = [
    { key: 'channel', label: 'Channel messages', members: 'GRP_TXT and GRP_DATA', types: [5, 6] },
    { key: 'requests', label: 'Requests and answers', members: 'REQ, ANON_REQ and RESPONSE', types: [0, 7, 1] },
    { key: 'adverts', label: 'Adverts that spread', members: 'ADVERT sent by flood, and ADVERT seen both by flood and zero-hop (mixed)', types: [4], routes: ['flood', 'mixed'] },
    { key: 'private', label: 'Private messages', members: 'TXT_MSG', types: [2] },
    { key: 'paths', label: 'Paths', members: 'PATH', types: [8] },
  ];
  var OTHER = { key: 'other', label: 'Other' };

  function num(v) { var n = Number(v); return v != null && v !== '' && isFinite(n) && n >= 0 ? n : 0; }
  function list(v) { return Array.isArray(v) ? v : []; }

  function groupKey(row) {
    if (!row || row.type == null || row.type === '') return OTHER.key;
    var type = Number(row.type);
    for (var i = 0; i < GROUPS.length; i++) {
      var g = GROUPS[i];
      if (g.types.indexOf(type) < 0) continue;
      if (g.routes && g.routes.indexOf(row.route_class) < 0) continue;
      return g.key;
    }
    return OTHER.key;
  }

  // Seconds of airtime of one packet, all repeats counted: score is the
  // server's nanoseconds of time on air times the repeaters identified
  // in each packet's paths. null when there is nothing to divide.
  function perPacketSeconds(score, count) {
    var s = num(score), c = num(count);
    return s > 0 && c > 0 ? s / c / 1e9 : null;
  }

  function secondsText(s) {
    if (s == null || !isFinite(s)) return '—';
    if (s >= 10) return Math.round(s).toLocaleString('en-US') + ' s';
    if (s >= 1) return s.toFixed(1) + ' s';
    return s.toFixed(2) + ' s';
  }
  function pctText(v) { return num(v).toFixed(1) + '%'; }

  function presetText(p) {
    if (!p || typeof p !== 'object') return '';
    var parts = [];
    if (num(p.freq_hz)) parts.push((num(p.freq_hz) / 1e6).toFixed(3) + ' MHz');
    parts.push('BW ' + num(p.bw_khz).toFixed(1).replace(/\.0$/, '') + ' kHz');
    parts.push('SF ' + num(p.sf));
    parts.push('CR 4/' + num(p.cr));
    return parts.join(', ');
  }

  // #1977: the walk's fetching by route, or null for an answer without it.
  function routeOf(d) {
    var f = d && d.groups && d.groups.fetch;
    return f && f.flood && f.direct && typeof f.flood === 'object' && typeof f.direct === 'object' ? f : null;
  }

  // Pure: the What part from a relay-airtime-share answer. The groups'
  // sums are the rows' sums: every row lands in exactly one group.
  function whatModel(d) {
    d = d || {};
    var rows = list(d.rows).filter(Boolean);
    var byKey = {};
    GROUPS.concat([OTHER]).forEach(function (g) {
      byKey[g.key] = { key: g.key, label: g.label, members: g.members || '', count: 0, score: 0, airtimePct: 0, countPct: 0, names: [] };
    });
    rows.forEach(function (r) {
      var g = byKey[groupKey(r)];
      g.count += num(r.count);
      g.score += num(r.score);
      g.airtimePct += num(r.airtime_pct);
      g.countPct += num(r.count_pct);
      var name = r.payload_type ? String(r.payload_type) : 'UNK';
      if (g.names.indexOf(name) < 0) g.names.push(name);
    });
    var other = byKey[OTHER.key];
    other.members = other.names.length ? other.names.join(', ') : 'nothing in this window';
    var groups = GROUPS.map(function (g) { return byKey[g.key]; })
      .filter(function (g) { return g.count > 0 || g.score > 0; })
      .sort(function (a, b) { return b.airtimePct - a.airtimePct || b.count - a.count; });
    if (other.count > 0 || other.score > 0) groups.push(other);
    var route = routeOf(d);
    groups.forEach(function (g) {
      g.perPacket = perPacketSeconds(g.score, g.count);
      g.perPacketText = secondsText(g.perPacket);
      // #1977: requests and answers are two very different things by
      // route; their average describes neither, so both are shown.
      g.perPacketParts = null;
      if (g.key === 'requests' && route && (num(route.flood.packets) || num(route.direct.packets))) {
        g.perPacketParts = [
          { text: secondsText(perPacketSeconds(route.flood.score, route.flood.packets)), label: 'to the whole mesh' },
          { text: secondsText(perPacketSeconds(route.direct.score, route.direct.packets)), label: 'along a known route, too low' },
        ];
      }
      g.airtimeText = pctText(g.airtimePct);
      g.countText = pctText(g.countPct);
      delete g.names;
    });
    var channel = byKey.channel;
    var perChannel = perPacketSeconds(channel.score, channel.count);
    var state = !rows.length || !groups.length ? 'empty' : num(d.total_score) > 0 ? 'ok' : 'norelay';
    return {
      state: state,
      groups: groups,
      totalCount: num(d.total_count),
      preset: presetText(d.preset),
      sentence: perChannel == null ? '' : 'One channel message costs about ' + secondsText(perChannel) + ' of airtime in all, over every repeater counted for it.',
    };
  }

  // The What part's time span: the window picker's option text, '' for All data.
  function whatSpan(windowLabel) {
    return windowLabel
      ? 'Time span: the time window above, ' + String(windowLabel).toLowerCase() + '.'
      : 'Time span: every packet the server holds in memory (the time window above is set to All data).';
  }

  // #1977: the answer's groups when they carry the walk's senders and
  // receivers, else null.
  function walkOf(share) {
    var g = share && share.groups;
    var f = g && g.fetch;
    return f && Array.isArray(f.senders) && Array.isArray(f.receivers) ? g : null;
  }

  // Pure: the Who part. d is the Requests answer (null when it is not
  // there), share the relay-airtime-share answer. #1977: with the walk's
  // rows, those rows by airtime, per 24 hours with data, and names
  // and nodes from the Requests answer's row of the same prefix, under the
  // Requests tab's rule; else the Requests tab's own rows, by airtime.
  // Both are cut to ten and drawn by the Requests tab's row functions.
  // off: the request statistics are switched off; then the walk's rows
  // list no prefix, as the Requests tab lists none (PR#1990 review F4).
  function whoModel(d, share, off) {
    var AR = root.AnalyticsRequests;
    var g = walkOf(share);
    if (!g) return requestsWho(d);
    var hours = num(g.coveredHours);
    var out = { mode: 'walk', coveredHours: hours, senders: { rows: [], count: '' }, receivers: { rows: [], count: '' }, short: '', off: !!off, named: !!d, canName: !!d && AR.canName(d) };
    if (off) return out;
    if (hours < 24) {
      // "so far" only when waiting adds hours, as in the first part (#1975 P2).
      out.short = g.shortWindow
        ? 'This time window is shorter than a day. Pick 24 hours or more to see who asks the most.'
        : g.shortSpan
          ? 'The server holds less than a day of packets in this time window so far, so who asks the most is not shown yet.'
          : 'The packets in this time window fall in fewer than 24 different hours, so who asks the most is not shown.';
      return out;
    }
    var days = hours / 24;
    // The Requests answer's period, for the name's line: a name and its
    // share come from there, the row's counts from this time window
    // (PR#1990 review F6).
    var period = d ? AR.buildModel(d, { table: 'senders', sort: { column: 'requests', direction: 'desc' } }).period : '';
    var side = function (list, table, build, which) {
      var byPrefix = {};
      list(((d || {})[table] || {}).rows).forEach(function (r) { if (r && r.prefix) byPrefix[String(r.prefix).toLowerCase()] = r; });
      // Only prefixes with requests, as the Requests tab lists them (PR#1990
      // review F2; the server lists no other).
      var rows = list(g.fetch[table]).filter(function (a) { return a && /^[0-9a-f]{2}$/i.test(a.prefix || '') && num(a.requests) > 0; }).slice(0, 10).map(function (a) {
        var prefix = String(a.prefix).toLowerCase();
        var own = byPrefix[prefix];
        // Counts from the walk, in the Requests tab's words.
        var counted = build({ prefix: prefix, requests: num(a.requests), requestsPerDay: num(a.requests) / days, airtimeMsPerDay: num(a.score) / 1e6 / days }, false);
        var row = own ? build(own, out.canName) : counted;
        row.prefix = prefix;
        row.code = prefix.toUpperCase();
        row.perDay = counted.perDay;
        row.total = counted.total;
        row.airtime = counted.airtime;
        row.unlisted = !own;
        if (row.name) row.name.scope += ', on the Requests tab over ' + period;
        return row;
      });
      return { rows: rows, count: rows.length ? 'The ' + rows.length + ' prefixes ' + which + ' with the most airtime.' : '' };
    };
    out.senders = side(list, 'senders', AR.senderRow, 'that ask');
    out.receivers = side(list, 'receivers', AR.receiverRow, 'asked');
    return out;
  }

  // The Requests tab's own rows, by airtime (older answers, groups off).
  function requestsWho(d) {
    var AR = root.AnalyticsRequests;
    var sort = { column: 'airtime', direction: 'desc' };
    var s = AR.buildModel(d, { table: 'senders', sort: sort });
    var r = AR.buildModel(d, { table: 'receivers', sort: sort });
    var cut = function (m, table, many, which) {
      var rows = m.rows.slice(0, 10);
      var total = num(((d || {})[table] || {}).total);
      return {
        rows: rows,
        total: total,
        count: !rows.length ? ''
          : rows.length === total ? total + ' ' + many + '.'
            : 'The ' + rows.length + ' ' + which + ', of ' + total.toLocaleString('en-US') + ' ' + many + '.',
      };
    };
    return {
      mode: 'requests',
      period: s.period,
      coverage: s.coverage,
      incomplete: s.incomplete,
      senders: cut(s, 'senders', 'sender prefixes', 'senders with the most airtime'),
      receivers: cut(r, 'receivers', 'receiver prefixes', 'receivers asked with the most airtime'),
    };
  }

  function whoError(err) {
    var status = err && err.status;
    return { text: root.AnalyticsRequests.errorText(err), retry: status !== 404 };
  }

  // Pure: the Where part from /api/nodes and /api/observers: Busiest
  // Repeaters' rows by busiest hour, observer repeaters left out as there
  // by default, rows without an estimate (older server) left out.
  function whereModel(nodesResp, obsResp) {
    var BR = root.BusiestRepeaters;
    var nodes = nodesResp && nodesResp.nodes ? nodesResp.nodes : nodesResp;
    var ids = BR.observerIds(obsResp);
    var all = BR.rows(nodes, ids, 'peak', true).filter(function (r) { return r.estPeak != null; });
    var shown = all.filter(function (r) { return !r.observer; });
    return {
      total: shown.length,
      observers: all.length - shown.length,
      rows: shown.slice(0, 10).map(function (r) {
        return {
          pk: r.pk,
          name: r.name,
          room: r.role === 'room',
          href: /^[0-9a-f]+$/i.test(r.pk || '') ? '#/nodes/' + r.pk + '/analytics' : null,
          avg: BR.airtime(r.estAvg),
          peak: BR.airtime(r.estPeak),
        };
      }),
    };
  }

  // ---- DOM ----
  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function a(text, href, cls) {
    var e = h('a', cls || 'air-an-more', text);
    e.href = href;
    return e;
  }
  function caption(text) { return h('caption', 'sr-only', text); }
  function th(text, cls) {
    var e = h('th', cls, text);
    e.setAttribute('scope', 'col');
    return e;
  }
  function headRow(t, cells) {
    var thead = h('thead'), tr = h('tr');
    cells.forEach(function (c) { tr.appendChild(c); });
    thead.appendChild(tr);
    t.appendChild(thead);
    return tr;
  }

  // A folded How it is counted that starts with notes (the tab's
  // warnings, or none); the sections append their own lines to it.
  function howBox(notes) {
    var det = h('details', 'air-an-how');
    det.appendChild(h('summary', null, 'How it is counted'));
    (notes || []).forEach(function (n) { det.appendChild(h('p', null, n)); });
    return det;
  }

  // notes: the tab's warnings, when no Where the airtime goes holds them.
  // They hold for Who and Where too, so they stay when this part draws no
  // table (no packets, none seen passing a repeater).
  function drawWhat(body, d, windowLabel, notes) {
    var m = whatModel(d);
    body.appendChild(h('p', 'air-an-span', whatSpan(windowLabel) + ' The Region, Area and Danish area filters do not apply to this part.'));
    if (m.state === 'empty' || m.state === 'norelay') {
      body.appendChild(h('p', 'air-an-empty', m.state === 'empty' ? 'No packets in this time window.' : 'No packet in this time window was seen passing a repeater, so there is no relay airtime to share out.'));
      if (notes) body.appendChild(howBox(notes));
      return;
    }
    var t = h('table', 'air-an-table air-an-what');
    t.appendChild(caption('Share ' + window.ShareWords.OF_AIRTIME + ' and ' + window.ShareWords.OF_PACKETS + ' per kind of packet, with the airtime of one packet'));
    headRow(t, [th('Kind of packet'), th(window.ShareWords.headAirtime, 'air-an-bar-col'), th(window.ShareWords.headPackets, 'air-an-num'), th('Airtime per packet', 'air-an-num')]);
    var tbody = h('tbody');
    m.groups.forEach(function (g) {
      var tr = h('tr');
      tr.dataset.group = g.key;
      var name = h('th', 'air-an-kind', g.label);
      name.setAttribute('scope', 'row');
      tr.appendChild(name);
      var cell = h('td', 'air-an-bar-col');
      var bars = h('div', 'air-an-bars');
      bars.setAttribute('aria-hidden', 'true');
      var air = h('div', 'air-an-bar');
      air.style.width = Math.min(100, g.airtimePct).toFixed(2) + '%';
      var pk = h('div', 'air-an-bar air-an-bar-packets');
      pk.style.width = Math.min(100, g.countPct).toFixed(2) + '%';
      bars.appendChild(air);
      bars.appendChild(pk);
      cell.appendChild(bars);
      cell.appendChild(h('span', 'air-an-value', g.airtimeText));
      tr.appendChild(cell);
      tr.appendChild(h('td', 'air-an-num air-an-muted', g.countText));
      var per = h('td', 'air-an-num');
      if (g.perPacketParts) {
        g.perPacketParts.forEach(function (p) {
          per.appendChild(h('span', 'air-an-per', p.text));
          per.appendChild(h('span', 'air-an-per-label', p.label));
        });
      } else {
        per.textContent = g.perPacketText;
      }
      tr.appendChild(per);
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    var scroll = h('div', 'air-an-scroll');
    scroll.appendChild(t);
    body.appendChild(scroll);
    var legend = h('p', 'air-an-legend');
    legend.setAttribute('aria-hidden', 'true');
    [['air-an-key', window.ShareWords.OF_AIRTIME], ['air-an-key air-an-key-packets', window.ShareWords.OF_PACKETS]].forEach(function (k) {
      var item = h('span', 'air-an-legend-item');
      item.appendChild(h('span', k[0]));
      item.appendChild(document.createTextNode(k[1]));
      legend.appendChild(item);
    });
    body.appendChild(legend);
    if (m.sentence) body.appendChild(h('p', 'air-an-sentence', m.sentence));
    var det = howBox(notes);
    det.appendChild(h('p', null, 'Each distinct packet counts once. Its airtime is the LoRa time on air of its bytes, times the number of different repeaters we could identify in the paths the observers heard. For a packet sent along a known route, the repeaters still ahead in its path count too, seen or not. The sender\'s own transmission is not counted, so a message that reaches its receiver without a repeater counts zero.' +
      (m.preset ? ' Assumed radio preset: ' + m.preset + '.' : '')));
    det.appendChild(h('p', null, 'Airtime per packet is the airtime of the group divided by its packets: what one packet costs on average, over every repeater counted for it.'));
    var ul = h('ul', 'air-an-members');
    m.groups.forEach(function (g) {
      var li = h('li');
      li.appendChild(h('strong', null, g.label + ': '));
      li.appendChild(document.createTextNode(g.members));
      ul.appendChild(li);
    });
    det.appendChild(ul);
    det.appendChild(h('p', null, 'The same figures, type by type, are in Relay Airtime Share on Overview.'));
    body.appendChild(det);
  }

  function whoTable(rows, table, label, cell) {
    var cols = root.AnalyticsRequests.TABLES[table].columns;
    var keys = table === 'senders' ? ['prefix', 'requests', 'airtime', 'name'] : ['prefix', 'requests', 'airtime', 'nodes'];
    var t = h('table', 'req-an-table air-an-who');
    t.dataset.table = table;
    t.appendChild(caption(label));
    headRow(t, keys.map(function (k) {
      var c = cols.filter(function (x) { return x.key === k; })[0];
      var e = th(c.label, c.num ? 'req-an-num' : null);
      e.dataset.col = k;
      return e;
    }));
    var tbody = h('tbody');
    rows.forEach(function (row) {
      var tr = h('tr');
      tr.dataset.prefix = row.prefix;
      keys.forEach(function (k) {
        var td = k === 'nodes' && row.unlisted ? h('td', 'req-an-muted', '—') : cell(k, row);
        // Whether such a prefix is shared is not known here (PR#1990 review F6).
        if (k === 'prefix' && row.unlisted) td.appendChild(h('span', 'req-an-sub air-an-unlisted', 'not among the Requests tab\'s rows'));
        var c = cols.filter(function (x) { return x.key === k; })[0];
        if (c.num) td.classList.add('req-an-num');
        td.dataset.col = k;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    return t;
  }

  // x: { req, reqErr, share } from loadWhoParts; off: request statistics
  // are switched off (no Requests tab to link to).
  function drawWho(body, x, windowLabel, off) {
    var m = whoModel(x.req, x.share, off);
    if (m.mode === 'walk') {
      drawWhoWalk(body, m, x, windowLabel, off);
      return;
    }
    body.appendChild(h('p', 'air-an-span', 'Time span: ' + m.period + ', the period of the request statistics. This part is network-wide: the Region, Area and Danish area filters and the time window above do not apply.'));
    body.appendChild(h('p', 'air-an-note', 'A request names its sender and receiver by the first byte of their keys only, so a row is a prefix, not a proven node. Names follow the Requests tab\'s rule, and a node hidden elsewhere by its name is shown as text without a link.'));
    if (m.coverage) body.appendChild(h('p', 'air-an-note req-an-coverage', m.coverage));
    if (m.incomplete) body.appendChild(h('p', 'air-an-note req-an-incomplete', m.incomplete));
    whoTables(body, m, 'No requests counted in ' + m.period + '.', true);
  }

  // #1977: Who from the walk, by the first part's rule.
  function drawWhoWalk(body, m, x, windowLabel, off) {
    var G = root.AnalyticsAirtimeGroups;
    var span = windowLabel ? 'the time window above, ' + String(windowLabel).toLowerCase() : 'every packet the server holds in memory';
    body.appendChild(h('p', 'air-an-span', 'Time span: ' + span + ', as for the first part.'));
    if (m.off) {
      body.appendChild(h('p', 'air-an-note air-an-who-off', 'Request statistics are switched off on this server, so this part lists no prefixes, as there is no Requests tab: a prefix is the first byte of a node\'s key.'));
      return;
    }
    if (m.short) {
      body.appendChild(h('p', 'air-an-note air-an-who-short', m.short));
      if (!off) body.appendChild(a('Full table on the Requests tab', '#/analytics?tab=requests'));
      return;
    }
    body.appendChild(h('p', 'air-an-note', 'Airtime is counted as in the first part: a prefix\'s requests, the answers to them and its logins, over every repeater identified, per 24 of ' +
      (G ? G.hoursWithData(m.coveredHours) : 'the hours with data') + '. The Requests tab counts one path per request and the sender\'s own transmission, so its airtime is lower.'));
    var names = 'A request names its sender and receiver by the first byte of their keys only, so a row is a prefix, not a proven node. ';
    if (!m.named) names += root.AnalyticsRequests.errorText(x.reqErr) + ' Names are left out.';
    else if (!m.canName) names += 'Names are left out until the Requests tab has counted its whole period.';
    else names += 'Names, nodes and shared prefixes come from the Requests tab, under its rule and over its period, and a node hidden elsewhere by its name is shown as text without a link. A prefix not among that tab\'s rows has no name or nodes here.';
    body.appendChild(h('p', 'air-an-note', names));
    whoTables(body, m, 'No requests counted in this time window.', true);
  }

  function whoTables(body, m, none, link) {
    var AR = root.AnalyticsRequests;
    var wrap = h('div', 'req-an air-an-who-wrap');
    [['senders', 'Who asks the most', AR.senderCell, '#/analytics?tab=requests'],
      ['receivers', 'Asked the most', AR.receiverCell, '#/analytics?tab=requests&rtable=receivers']].forEach(function (spec) {
      var part = m[spec[0]];
      var sec = h('div', 'air-an-sub');
      sec.appendChild(h('h5', 'air-an-h5', spec[1]));
      if (!part.rows.length) {
        sec.appendChild(h('p', 'air-an-empty', none));
      } else {
        sec.appendChild(h('p', 'air-an-count', part.count));
        sec.appendChild(whoTable(part.rows, spec[0], spec[1] + ', ' + part.count, spec[2]));
      }
      if (link) sec.appendChild(a('Full table on the Requests tab', spec[3]));
      wrap.appendChild(sec);
    });
    body.appendChild(wrap);
  }

  function drawWhere(body, resp) {
    var m = whereModel(resp && resp[0], resp && resp[1]);
    var BR = root.BusiestRepeaters;
    body.appendChild(h('p', 'air-an-span', 'Time span: the last 24 hours, and the busiest hour in them. The Region, Area and Danish area filters apply; the time window above does not.'));
    body.appendChild(h('p', 'air-an-note', 'Seen airtime: LoRa time on air of the packets each repeater passed on for others, as far as the observers saw them, as a share of the time. It is a lower bound, shown as "≥". A value at or above the 10% duty-cycle limit is marked; even the seen part is then over it.'));
    if (m.observers) {
      body.appendChild(h('p', 'air-an-note air-an-observers', m.observers.toLocaleString('en-US') + (m.observers === 1 ? ' repeater that is' : ' repeaters that are') +
        ' also an observer ' + (m.observers === 1 ? 'is' : 'are') + ' left out, as in Busiest Repeaters: an observer reports its real airtime under RF Health.'));
    }
    if (!m.rows.length) {
      body.appendChild(h('p', 'air-an-empty', 'No repeater in this view has a seen airtime for the last 24 hours.'));
    } else {
      var t = h('table', 'air-an-table air-an-where');
      t.appendChild(caption('The ' + m.rows.length + ' repeaters with the most seen airtime in their busiest hour'));
      var peakTh = th('Busiest hour', 'air-an-num');
      peakTh.setAttribute('aria-sort', 'descending');
      headRow(t, [th('#', 'air-an-num air-an-rank'), th('Repeater'), th('Seen airtime 24h', 'air-an-num'), peakTh]);
      var tbody = h('tbody');
      m.rows.forEach(function (r, i) {
        var tr = h('tr');
        tr.dataset.pk = r.pk || '';
        tr.appendChild(h('td', 'air-an-num air-an-rank', String(i + 1)));
        var nameTd = h('td', 'air-an-name');
        var label = h(r.href ? 'a' : 'span');
        label.appendChild(h('bdi', null, r.name));
        if (r.href) label.href = r.href;
        nameTd.appendChild(label);
        if (r.room) nameTd.appendChild(h('span', 'air-an-tag', ' room'));
        tr.appendChild(nameTd);
        [r.avg, r.peak].forEach(function (v) {
          var td = h('td', 'air-an-num');
          if (!v) td.appendChild(h('span', 'air-an-muted', '—'));
          else {
            var s = h('span', 'airtime-pct' + (v.over ? ' airtime-over' : ''), v.text);
            s.title = BR.AIRTIME_TITLE;
            td.appendChild(s);
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      t.appendChild(tbody);
      body.appendChild(t);
    }
    body.appendChild(a('Full table: Busiest Repeaters on Repeater Metrics', '#/analytics?tab=repeater-metrics&bsort=peak'));
  }

  // One part: its own heading, loading line, answer or error with Retry.
  // live() false drops an answer: the tab was left or redrawn.
  // afterError(body), optional: draws more under a failed part's Retry.
  function part(section, load, draw, errorOf, live, afterError) {
    var body = h('div', 'air-an-body');
    section.appendChild(body);
    function run() {
      body.textContent = '';
      body.appendChild(h('p', 'air-an-loading', 'Loading…'));
      return Promise.resolve().then(load).then(function (d) {
        if (!live() || !body.isConnected) return;
        body.textContent = '';
        draw(body, d);
      }, function (err) {
        if (!live() || !body.isConnected) return;
        body.textContent = '';
        var e = errorOf(err);
        var p = h('p', 'air-an-error', e.text);
        p.setAttribute('role', 'alert');
        body.appendChild(p);
        if (e.retry) {
          var b = h('button', 'air-an-retry', 'Retry');
          b.type = 'button';
          b.addEventListener('click', function () { run(); });
          body.appendChild(b);
        }
        if (afterError) afterError(body);
      });
    }
    return run();
  }

  var gen = 0;

  // The tab's warnings (#1977: in How it is counted, so a phone's first
  // screen shows figures). withGroups: Where the airtime goes (#1966) is
  // drawn above What uses the airtime, from the same count; walk: Who is
  // counted in that walk, else it is the Requests tab's figure.
  function howNotes(withGroups, walk) {
    return ['The airtime under Who and Where is a lower bound: only what the observers hear is counted. ' +
      (withGroups ? 'The first two parts show shares and averages, which can be too high or too low, from one count. ' : 'The first part shows shares and averages, which can be too high or too low. ') +
      (walk ? 'Who is counted by the same rule as the first two parts, over the same time window. '
        : 'The airtime a day under Who comes from the Requests tab: one path per request and the sender\'s own transmission, not every repeater that passed it on. Do not compare it with the shares here. ') +
      'A high number is not a fault: a busy repeater serves others, and a busy kind of packet is often simply what people use the mesh for.'];
  }

  // render draws the tab into el. fetchJSON is the app's cached api();
  // current() says whether the tab is still shown. deps: loadWhat() and
  // loadWhere() (analytics.js passes the same cached calls Overview and
  // Repeater Metrics make), windowLabel (the time window's text, '' for
  // All data), windowValue (its value, for links that keep it),
  // requestStatsOff() (the client config says the request
  // statistics are off: no request then) and groups (#1966, the
  // AnalyticsAirtimeGroups module: Where the airtime goes, drawn from the
  // loadWhat answer). Its section and intro appear only once an answer
  // carries groups: while loading, on an error and with the groups off
  // (analytics.airtimeGroups.enabled false) the tab is as without them.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var my = ++gen;
    var live = function () { return my === gen && el.isConnected && (!current || current()); };
    el.textContent = '';
    var wrap = h('div', 'air-an');
    wrap.appendChild(h('h3', 'air-an-title', 'Airtime'));
    var intro = h('div', 'air-an-intro');
    intro.appendChild(h('p', null, 'What uses the airtime in the mesh, who asks for it, and which repeaters spend the most of it passing packets on for others.'));
    var G = deps.groups;
    wrap.appendChild(intro);
    var section = function (key, title) {
      var sec = h('section', 'air-an-part');
      sec.dataset.part = key;
      var heading = h('h4', 'air-an-h4', title);
      heading.id = 'air-an-' + key;
      sec.setAttribute('aria-labelledby', heading.id);
      sec.appendChild(heading);
      return sec;
    };
    var sections = {};
    [['what', 'What uses the airtime'], ['who', 'Who: requests over the mesh'], ['where', 'Where: the busiest repeaters']].forEach(function (s) {
      sections[s[0]] = section(s[0], s[1]);
      wrap.appendChild(sections[s[0]]);
    });
    el.appendChild(wrap);

    // Where the airtime goes, from What's answer: drawn above it when the
    // answer carries groups, else left out.
    var groupsSec = null;
    // Whether Who drew the walk's rows, once it has drawn (null before).
    // The warnings give Who's reason from it: Retry redraws only the first
    // parts, so a Who drawn from the Requests answer while the share
    // failed keeps that reason (PR#1992 review).
    var whoWalk = null;
    var walkFor = function (d) { return whoWalk === null ? !!walkOf(d) : whoWalk; };
    var drawGroups = function (d) {
      if (!G) return;
      if (groupsSec && groupsSec.parentNode) groupsSec.parentNode.removeChild(groupsSec);
      groupsSec = null;
      var sec = section('groups', 'Where the airtime goes');
      var body = h('div', 'air-an-body');
      sec.appendChild(body);
      var drawn = G.draw(body, d, {
        ui: ui,
        span: whatSpan(deps.windowLabel || ''),
        requestsLink: !(deps.requestStatsOff && deps.requestStatsOff()),
        howNotes: howNotes(true, walkFor(d)),
        windowValue: deps.windowValue || '',
      });
      if (drawn) {
        wrap.insertBefore(sec, sections.what);
        groupsSec = sec;
      }
      return !!groupsSec;
    };

    var plainError = function (text) { return function () { return { text: text, retry: true }; }; };
    var off = function () { return !!(deps.requestStatsOff && deps.requestStatsOff()); };
    var loadWho = function () {
      if (off()) return Promise.reject({ status: 404 });
      return fetchJSON(root.AnalyticsRequests.PATH, { ttl: REQUESTS_TTL, retry503: false });
    };
    // #1977: Who needs What's answer (the walk's rows; the app's api()
    // shares one request) and the Requests answer for names. Without the
    // walk's rows a failed Requests answer is the part's error, as before.
    var loadWhoParts = function () {
      var req = Promise.resolve().then(loadWho).then(function (d) { return { req: d }; }, function (err) { return { reqErr: err }; });
      var share = Promise.resolve().then(deps.loadWhat).then(null, function () { return null; });
      return Promise.all([req, share]).then(function (x) {
        if (!walkOf(x[1]) && x[0].reqErr) throw x[0].reqErr;
        return { req: x[0].req || null, reqErr: x[0].reqErr, share: x[1] };
      });
    };
    return Promise.all([
      part(sections.what, deps.loadWhat, function (b, d) {
        var withGroups = drawGroups(d);
        drawWhat(b, d, deps.windowLabel || '', withGroups ? null : howNotes(false, walkFor(d)));
      }, plainError('Could not load the airtime share.'), live, function (b) {
        // Who and Where still show figures, so their warnings stay (#1977);
        // no Where the airtime goes is drawn, and Who is the Requests tab's.
        b.appendChild(howBox(howNotes(false, false)));
      }),
      part(sections.who, loadWhoParts, function (b, x) { whoWalk = !!walkOf(x.share); drawWho(b, x, deps.windowLabel || '', off()); }, whoError, live),
      part(sections.where, deps.loadWhere, drawWhere, plainError('Could not load the repeaters.'), live),
    ]).then(function () {});
  }

  // The DOM helpers the sections share (#1966 AnalyticsAirtimeGroups.draw).
  var ui = { h: h, caption: caption, th: th, headRow: headRow, how: howBox };

  root.AnalyticsAirtime = {
    GROUPS: GROUPS,
    groupKey: groupKey, perPacketSeconds: perPacketSeconds, secondsText: secondsText,
    whatModel: whatModel, whatSpan: whatSpan, whoModel: whoModel, whoError: whoError, whereModel: whereModel, howNotes: howNotes,
    render: render, ui: ui,
  };
})(typeof window !== 'undefined' ? window : this);
