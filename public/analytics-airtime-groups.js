/* === CoreScope — analytics-airtime-groups.js (#1966) ===
 * Analytics › Airtime, "Where the airtime goes": the first section of the
 * tab, drawn from the `groups` field of /api/analytics/relay-airtime-share
 * (cmd/server/airtime_groups.go), the same answer as What uses the airtime.
 * The server puts every packet into one group, so the groups add up to the
 * total of What uses the airtime; nothing is computed here but shares.
 *
 * Order on the page: the time span, three figures (fetching, adverts that
 * spread, readable channels), the pairs that ask often, adverts beyond a
 * number a day, what cannot be told, a 100 % bar per UTC day, what you can
 * do, and How it is counted. Figures shown together are rounded with
 * largest remainders, so they add up.
 *
 * Nothing is called automation: asking often is a frequency, and the page
 * says it does not mean a program asks. No names, no message text.
 *
 * The DOM is built with createElement + textContent through the tab's own
 * helpers (AnalyticsAirtime.ui, passed in as opts.ui); colours are CSS
 * variables (style.css .air-g-*, --air-*). The graph is aria-hidden and an
 * sr-only table carries every figure.
 */
(function (root) {
  'use strict';

  var KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'unknown', 'paths', 'other'];
  var WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  var HOUR_NS = 3.6e12; // nanoseconds in an hour
  var OF_AIRTIME = 'of airtime'; // #1968's words for a share of relay airtime

  function num(v) { var n = Number(v); return v != null && v !== '' && isFinite(n) && n >= 0 ? n : 0; }
  function count(n) { return num(n).toLocaleString('en-US'); }
  function words(n) { return n === Math.floor(n) && n >= 0 && n < WORDS.length ? WORDS[n] : count(n); }
  function sum(a) { return a.reduce(function (s, v) { return s + v; }, 0); }

  // Largest remainder: values scaled to whole numbers that add up to target.
  // Ties go to the first value.
  function largestRemainder(values, target) {
    var total = sum(values);
    if (!(total > 0)) return values.map(function () { return 0; });
    var raw = values.map(function (v) { return v / total * target; });
    var out = raw.map(Math.floor);
    var left = target - sum(out);
    raw.map(function (r, i) { return { i: i, rem: r - out[i] }; })
      .sort(function (a, b) { return b.rem - a.rem || a.i - b.i; })
      .slice(0, left)
      .forEach(function (x) { out[x.i]++; });
    return out;
  }

  // How often a pair asks at perDay a day: "half hour", "15 minutes", ...
  function everyText(perDay) {
    var m = 1440 / perDay;
    if (m === 30) return 'half hour';
    if (m === 60) return 'hour';
    if (m <= 1) return 'minute';
    if (m < 60) return Math.round(m) + ' minutes';
    var h = m / 60;
    return (h === Math.round(h) ? String(h) : h.toFixed(1)) + ' hours';
  }

  function hoursText(ns) {
    var h = num(ns) / HOUR_NS;
    if (h === 0) return '0 h';
    if (h < 0.1) return h * 60 < 1 ? '<1 min' : Math.round(h * 60) + ' min';
    if (h < 10) return h.toFixed(1) + ' h';
    return Math.round(h) + ' h';
  }

  function dayLabel(date, partial, last) {
    var t = new Date(String(date) + 'T00:00:00Z');
    var s = isNaN(t.getTime()) ? String(date)
      : t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(/,/g, '');
    if (!partial) return s;
    return s + (last ? ' (so far)' : ' (part of the day)');
  }

  // A rounded share: "<1" when a part that is there rounds to nothing.
  function pctText(p, raw) { return p === 0 && raw > 0 ? '<1%' : p + '%'; }

  // The answer's groups by key, or null when there are none to read.
  function totalsOf(g) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.keys) || !Array.isArray(g.totals) || g.keys.length !== g.totals.length) return null;
    var t = {};
    KEYS.forEach(function (k) { t[k] = 0; });
    g.keys.forEach(function (k, i) { if (k in t) t[k] = num(g.totals[i]); });
    return t;
  }
  function scoresOf(keys, scores) {
    var t = {};
    KEYS.forEach(function (k) { t[k] = 0; });
    (Array.isArray(scores) ? scores : []).forEach(function (v, i) { if (keys[i] in t) t[keys[i]] = num(v); });
    return t;
  }

  // The graph's seven parts. The two parts of fetching share a hue, as do
  // the two parts of adverts.
  function partsOf(advertsPerDay) {
    return [
      { key: 'fetch_often', label: 'Pairs that ask often', cls: 'air-g-fetch-often', of: ['fetch_often'] },
      { key: 'fetch', label: 'Other fetching', cls: 'air-g-fetch', of: ['fetch'] },
      { key: 'adverts_beyond', label: 'Adverts beyond ' + words(advertsPerDay) + ' a day', cls: 'air-g-adverts-beyond', of: ['adverts_beyond'] },
      { key: 'adverts', label: 'Other adverts', cls: 'air-g-adverts', of: ['adverts'] },
      { key: 'readable', label: 'Readable channels', cls: 'air-g-readable', of: ['readable'] },
      { key: 'unknown', label: 'Cannot be told', cls: 'air-g-unknown', of: ['unknown'] },
      { key: 'rest', label: 'Paths and the rest', cls: 'air-g-rest', of: ['paths', 'other'] },
    ];
  }

  var EXPLAIN_PAIR = 'A pair is one node that asks and one that is asked. The server sees only the first byte of each node\'s key, so one pair can stand for several nodes. Asking often does not mean a program asks.';
  var REPEATER_ADVERT = 'A repeater sends one every 47 hours unless it is set otherwise.';

  function pairsModel(f, t, fetchPct) {
    var perDay = num(f.perDay) || 48;
    var pairs = num(f.pairs), often = num(f.oftenPairs);
    var rule = 'at least every ' + everyText(perDay) + ' on average (' + count(perDay) + ' times a day or more)';
    if (!pairs) return { heading: 'Pairs that ask often', text: 'No pair of nodes fetched data in this time window.' };
    if (!often) return { heading: 'Pairs that ask often', text: 'No pair asked ' + rule + ', of ' + count(pairs) + ' pairs. ' + EXPLAIN_PAIR };
    var pts = largestRemainder([t.fetch_often, t.fetch], fetchPct)[0];
    var ptsText = pts === 0 && t.fetch_often > 0 ? 'less than 1' : 'about ' + pts;
    return {
      heading: 'A few pairs do much of the fetching',
      text: 'Pairs that ask ' + rule + ': ' + count(often) + ' of ' + count(pairs) + ' pairs, ' + ptsText + ' of these ' + fetchPct + ' points. ' + EXPLAIN_PAIR,
    };
  }

  function advertsModel(a, t, advertsPct) {
    var perDay = num(a.perDay) || 2;
    var nodes = num(a.nodes), beyond = num(a.nodesBeyond);
    var heading = 'Adverts beyond ' + words(perDay) + ' a day';
    if (!beyond) {
      return { heading: heading, text: 'No node sent more than ' + words(perDay) + ' adverts that spread in one UTC day, of ' + count(nodes) + ' nodes that sent them. ' + REPEATER_ADVERT };
    }
    var tenths = largestRemainder([t.adverts_beyond, t.adverts], advertsPct * 10)[0];
    var pts = tenths === 0 && t.adverts_beyond > 0 ? 'less than 0.1' : (tenths / 10).toFixed(1);
    return {
      heading: heading,
      text: heading + ' per node: ' + pts + ' of the ' + advertsPct + ' points, from ' + count(beyond) + ' of ' + count(nodes) + ' nodes that sent adverts that spread. ' + REPEATER_ADVERT,
    };
  }

  function daysModel(g, parts) {
    var list = Array.isArray(g.days) ? g.days.filter(Boolean) : [];
    return list.map(function (d, i) {
      var s = scoresOf(g.keys, d.scores);
      var vals = parts.map(function (p) { return sum(p.of.map(function (k) { return s[k]; })); });
      var total = sum(vals);
      var tenths = largestRemainder(vals, 1000);
      return {
        date: String(d.date),
        label: dayLabel(d.date, !!d.partial, i === list.length - 1),
        total: total,
        hoursText: hoursText(total),
        fracs: vals.map(function (v) { return total > 0 ? v / total : 0; }),
        pcts: vals.map(function (v, k) { return total > 0 ? (tenths[k] / 10).toFixed(1) : '—'; }),
      };
    });
  }

  // Pure: the section from a relay-airtime-share answer.
  function model(d) {
    d = d || {};
    var g = d.groups;
    var t = totalsOf(g);
    if (!t) return { state: 'off' };
    if (!num(d.total_count)) return { state: 'empty' };
    if (!num(d.total_score)) return { state: 'norelay' };
    var f = g.fetch || {}, a = g.adverts || {};
    var advertsPerDay = num(a.perDay) || 2;
    var top = [t.fetch_often + t.fetch, t.adverts_beyond + t.adverts, t.readable, t.unknown, t.paths + t.other];
    var pct = largestRemainder(top, 100);
    var short = num(g.spanDays) < 1;
    var parts = partsOf(advertsPerDay);
    var notes = {};
    if (g.state === 'counting') notes.counting = 'Still counting after a restart: the oldest days are not all read yet, so their shares can change.';
    if (short) notes.short = 'Pick a time window of 24 hours or more to see how often pairs ask, adverts beyond ' + words(advertsPerDay) + ' a day, and the days.';
    var tiles = [
      { key: 'fetch', label: 'Fetching data and logging in', desc: 'requests to nodes for status, telemetry and the like, their answers, and logins' },
      { key: 'adverts', label: 'Adverts that spread', desc: 'nodes announcing themselves across the mesh' },
      { key: 'readable', label: 'Written in readable channels', desc: 'messages in channels the server can read; bot answers are still in this figure' },
    ].map(function (tile, i) {
      tile.pct = pct[i];
      tile.text = pctText(pct[i], top[i]);
      return tile;
    });
    return {
      state: 'ok',
      short: short,
      notes: notes,
      tiles: tiles,
      unknown: { pct: pct[3], text: pctText(pct[3], top[3]) + ' is private messages and channels the server cannot read. People and programs both send them.' },
      restPct: pct[4],
      pairs: short ? null : pairsModel(f, t, pct[0]),
      adverts: short ? null : advertsModel(a, t, pct[1]),
      parts: parts,
      days: short ? [] : daysModel(g, parts),
      askPerDay: num(f.perDay) || 48,
      advertsPerDay: advertsPerDay,
    };
  }

  // ---- DOM ----
  function drawDays(body, m, ui) {
    var h = ui.h;
    var box = h('div', 'air-g-days');
    box.appendChild(h('h5', 'air-an-h5', 'Share ' + OF_AIRTIME + ' per day'));
    var chart = h('div', 'air-g-chart');
    chart.setAttribute('aria-hidden', 'true');
    m.days.forEach(function (d) {
      var row = h('div', 'air-g-day');
      row.dataset.date = d.date;
      row.appendChild(h('span', 'air-g-day-label', d.label));
      var bar = h('div', 'air-g-bar');
      m.parts.forEach(function (p, i) {
        if (!(d.fracs[i] > 0)) return;
        var seg = h('span', 'air-g-seg ' + p.cls);
        seg.dataset.key = p.key;
        seg.style.flexGrow = String(d.fracs[i]);
        bar.appendChild(seg);
      });
      row.appendChild(bar);
      row.appendChild(h('span', 'air-g-day-hours', d.hoursText));
      chart.appendChild(row);
    });
    box.appendChild(chart);
    var legend = h('p', 'air-an-legend air-g-legend');
    legend.setAttribute('aria-hidden', 'true');
    m.parts.forEach(function (p) {
      var item = h('span', 'air-an-legend-item');
      item.appendChild(h('span', 'air-g-key ' + p.cls));
      item.appendChild(document.createTextNode(p.label));
      legend.appendChild(item);
    });
    box.appendChild(legend);
    // The table sits in an sr-only box: a table takes its content's width
    // whatever its own, and would widen the page on a phone.
    var srBox = h('div', 'sr-only air-g-sr');
    var t = h('table');
    t.appendChild(ui.caption('Share ' + OF_AIRTIME + ' per day and group, in percent'));
    ui.headRow(t, [ui.th('Day'), ui.th('Airtime in all')].concat(m.parts.map(function (p) { return ui.th(p.label); })));
    var tbody = h('tbody');
    m.days.forEach(function (d) {
      var tr = h('tr');
      var day = h('th', null, d.label);
      day.setAttribute('scope', 'row');
      tr.appendChild(day);
      tr.appendChild(h('td', null, d.hoursText));
      d.pcts.forEach(function (p) { tr.appendChild(h('td', null, p)); });
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    srBox.appendChild(t);
    box.appendChild(srBox);
    body.appendChild(box);
  }

  function block(ui, cls, heading, text) {
    var b = ui.h('div', cls);
    b.appendChild(ui.h('h5', 'air-an-h5', heading));
    b.appendChild(ui.h('p', 'air-g-text', text));
    return b;
  }

  function drawHow(body, m, ui) {
    var h = ui.h;
    var det = h('details', 'air-an-how');
    det.appendChild(h('summary', null, 'How it is counted'));
    det.appendChild(h('p', null, 'Each packet counts once, in one group, with the same airtime as in What uses the airtime below: its time on air times the repeaters identified in its paths. The groups add up to 100% of that total. For most packets the sender cannot be seen, so some figures are estimates and some cannot be told.'));
    var ul = h('ul', 'air-an-members');
    [
      ['Fetching data and logging in', 'REQ, RESPONSE and ANON_REQ. What is asked is encrypted. A pair\'s answers and logins count with it. A pair asks often at ' + count(m.askPerDay) + ' requests a day or more over the time span; it is an estimate, as a pair is two first bytes of keys.'],
      ['Adverts that spread', 'ADVERT sent by flood or seen both ways. A node\'s first ' + words(m.advertsPerDay) + ' in a UTC day are within ' + words(m.advertsPerDay) + ' a day.'],
      ['Written in readable channels', 'GRP_TXT the server decrypted, except #wardriving. Bot answers are still in it.'],
      ['Cannot be told', 'TXT_MSG, GRP_DATA, and GRP_TXT it could not decrypt.'],
      ['Paths and the rest', 'PATH, which follows requests or messages and cannot be told apart, and wardriving, zero-hop adverts, acknowledgements, traces and control packets.'],
      ['Hidden nodes', 'Hidden nodes are in no count of pairs or nodes; their airtime is counted.'],
      ['Missed', 'packets no observer heard, and repeaters not identified in a path.'],
    ].forEach(function (x) {
      var li = h('li');
      li.appendChild(h('strong', null, x[0] + ': '));
      li.appendChild(document.createTextNode(x[1]));
      ul.appendChild(li);
    });
    det.appendChild(ul);
    body.appendChild(det);
  }

  // draw fills body from a relay-airtime-share answer. opts: span (the
  // time span sentence), requestsLink (the Requests tab exists) and ui (the
  // tab's DOM helpers: h, caption, th, headRow). Returns false when the
  // answer has no groups (switched off on the server): nothing is drawn.
  function draw(body, d, opts) {
    var ui = opts.ui, h = ui.h;
    var m = model(d);
    if (m.state === 'off') return false;
    body.appendChild(h('p', 'air-an-span', (opts.span || '') + ' Days are UTC days. The Region, Area and Danish area filters do not apply to this part.'));
    if (m.state === 'empty') { body.appendChild(h('p', 'air-an-empty', 'No packets in this time window.')); return true; }
    if (m.state === 'norelay') { body.appendChild(h('p', 'air-an-empty', 'No packet in this time window was seen passing a repeater, so there is no airtime to share out.')); return true; }
    if (m.notes.counting) {
      var c = h('p', 'air-an-note air-g-counting', m.notes.counting);
      c.setAttribute('role', 'status');
      body.appendChild(c);
    }
    var tiles = h('div', 'air-g-tiles');
    m.tiles.forEach(function (t) {
      var tile = h('div', 'air-g-tile');
      tile.dataset.group = t.key;
      tile.appendChild(h('span', 'air-g-tile-label', t.label));
      tile.appendChild(h('span', 'air-g-tile-value', t.text));
      tile.appendChild(h('span', 'air-g-tile-of', ' ' + OF_AIRTIME));
      tile.appendChild(h('p', 'air-g-tile-desc', t.desc));
      tiles.appendChild(tile);
    });
    body.appendChild(tiles);
    if (m.short) {
      body.appendChild(h('p', 'air-an-note air-g-short', m.notes.short));
    } else {
      var pairs = block(ui, 'air-g-pairs', m.pairs.heading, m.pairs.text);
      if (opts.requestsLink) {
        var p = pairs.lastChild;
        p.appendChild(document.createTextNode(' See who asks the most under '));
        var link = h('a', null, 'Requests');
        link.href = '#/analytics?tab=requests';
        p.appendChild(link);
        p.appendChild(document.createTextNode('.'));
      }
      body.appendChild(pairs);
      body.appendChild(block(ui, 'air-g-adverts-text', m.adverts.heading, m.adverts.text));
    }
    body.appendChild(block(ui, 'air-g-unknown-text', 'Cannot be told', m.unknown.text));
    if (m.days.length) drawDays(body, m, ui);
    var advice = h('div', 'air-g-advice');
    advice.appendChild(h('h5', 'air-an-h5', 'What you can do'));
    var ap = h('p', 'air-g-text', 'If a program of yours fetches data from nodes, let it fetch less often. If you run a repeater, keep its flood advert interval long (');
    ap.appendChild(h('code', null, 'set flood.advert.interval'));
    ap.appendChild(document.createTextNode('; the default is 47 hours).'));
    advice.appendChild(ap);
    body.appendChild(advice);
    drawHow(body, m, ui);
    return true;
  }

  root.AnalyticsAirtimeGroups = {
    KEYS: KEYS,
    largestRemainder: largestRemainder, everyText: everyText, hoursText: hoursText, dayLabel: dayLabel,
    model: model, draw: draw,
  };
})(typeof window !== 'undefined' ? window : this);
