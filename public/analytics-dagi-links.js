/* === CoreScope — analytics-dagi-links.js (Analytics › Areas (DAGI) › Links between areas, #1036 M1, M2) === */
'use strict';

/*
 * Which landsdele (and regioner, kommuner) have a radio link between a
 * repeater in one and a repeater in the other, from
 * GET /api/analytics/dagi-links (cmd/server/dagi_links.go). The server
 * builds every layer once per neighbour-graph rebuild; this file asks for
 * what it draws and nothing per row.
 *
 * Two pieces, both mounted by analytics-dagi-areas.js:
 *   - panel: the country view (view=links in the hash). Landsdel pairs as a
 *     list (owner, 2026-12-24: landsdel is the default layer), the regioner
 *     as one line, the areas with no link out, the links that could not be
 *     placed, and the links over maxKm folded as "unlikely, not counted".
 *     Two requests, once per view.
 *   - areaCard: under a picked kommune, landsdel or region's overview, its
 *     links to neighbouring areas of the same layer (area=), and (M2)
 *     what it depends on. Two requests per pick; no card for a postnummer
 *     (kommune only for a chosen area).
 *
 * A pair row is a <details>: the summary says links · heard · busiest, and
 * opening it lists the top links, linked to the repeaters. Every text is
 * set with textContent and every href is '#/nodes/' + an encoded key, so
 * names from the network cannot inject markup.
 *
 * Wording (#1036 plan §6): "heard" is how often two repeaters were heard
 * hearing each other, never traffic carried, and the page says so; "busiest"
 * never "only"; an area with no link out has "no counted link" (never "no
 * radio link": the rules leave links out, and few observers see few) and
 * may still reach the site through internet-connected observers; the links
 * not placed are counted on the page.
 *
 * Only a short status line ("Loading…", the error) is a live region, so a
 * screen reader does not read the whole list out on every draw.
 *
 * #1036 M2: the area card also says which repeaters the area depends on,
 * from GET /api/analytics/dagi-links/cuts?layer=&area= (cmd/server/
 * dagi_cuts.go), fetched next to the links: the repeaters whose removal cuts
 * 3 or more of the area's repeaters off the largest radio network, or that
 * the area is a separate radio network (Bornholm). Wording (plan §6): "every
 * counted link from … went through …", never that a repeater "will" fail;
 * the card always says a repeater can look like this only because we have
 * few observers there, and how many links were left out (not placed,
 * hidden) that may be a second path. A hidden repeater is never named.
 * #1813: a counted link is also two repeaters next to each other in the
 * routes of 5 or more packets; until the site has read its packets after a
 * restart the answer is pending and the card says so.
 *
 * #1037 M3: with station details on, each listed repeater also gets its
 * power class (cuts[].power, analytics-dagi-power.js) and the list a line
 * "Power source known for N of the M repeaters listed".
 *
 * #1036 M3: real traffic across the borders (pairs[].traffic, cmd/server/
 * dagi_traffic.go, one walk every 15 minutes). A pair row adds its packets
 * beside the links, in a span of its own; opening it says how many went
 * each way and which repeater carried the most (a hidden one is counted,
 * never named). A pair with traffic and no counted link is listed too. The
 * panel says what share of the hops could be placed, and a filter shows
 * all pairs, links with no traffic or traffic with no link (pairs= in the
 * hash: links-only, traffic-only; all writes none). Wording: "packets" are
 * counted traffic, "links" and "heard" never are; a pair with no packets
 * says none was seen on a placed hop, never that none crossed.
 *
 * Customizer (AGENTS.md rule 8): the rules (5 heard, 120 km, top 5, 3 cut
 * off) are server constants for now (dagi.links config later); the list
 * length is a display value for the customizer later.
 */
(function () {
  var API = '/api/analytics/dagi-links';
  var CUTS_API = API + '/cuts';
  var FAILED = 'Could not load the links between areas. Try again in a moment.';
  var CUTS_FAILED = 'Could not load which repeaters this area depends on. Try again in a moment.';
  var CUTS_PENDING = 'Not ready yet: the site is still reading its packets after a restart. Try again in a few minutes.';
  var FEW_OBSERVERS = 'A relay can look critical only because we have few observers there: a second path may exist that no observer heard.';
  var FEW_OBSERVERS_NONE = 'With few observers there, a link may exist that no observer heard.';
  var HEARD_HELP = 'Heard: how often we saw these two relays hear each other. Not the amount of traffic carried.';
  var AREA_NOTE = 'Areas come from each relay\'s advertised position.';
  var PACKETS_HELP = 'Packets: flood packets we saw go from a relay in one area straight to a relay in the other, each counted once however many observers heard it.';
  var NOT_COUNTED_YET = 'Traffic across the borders is not counted yet. It is counted once the server has loaded its data, then every 15 minutes.';
  // #1036 M3: the pair filter (pairs= in the hash), all first. Short words
  // (review F3), so the three fit one line on a 360 px phone; the group is
  // labelled "Show pairs".
  var PAIR_FILTERS = [['', 'All'], ['links-only', 'Links only'], ['traffic-only', 'Traffic only']];
  var LAYER_MANY = { region: 'regioner', landsdel: 'landsdele', kommune: 'kommuner' };
  var CARD_LAYERS = { region: 1, landsdel: 1, kommune: 1 };

  function make(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** A text node (a span where the document has none, as in the tests). */
  function textNode(doc, t) { return doc.createTextNode ? doc.createTextNode(t) : make(doc, 'span', '', t); }

  function fmtInt(n) { return (Number(n) || 0).toLocaleString('en-US'); }
  function plural(n, one, many) { return fmtInt(n) + ' ' + (Number(n) === 1 ? one : many); }
  function name(a) { return String((a && a.name) || (a && a.code) || ''); }

  /** The window the graph covers, in words: the store's hours (0 = all). */
  function windowText(hours) {
    hours = Number(hours) || 0;
    if (hours <= 0) return 'the packets this server holds';
    if (hours % 24 === 0) return 'the last ' + plural(hours / 24, 'day', 'days');
    return 'the last ' + fmtInt(hours) + ' h';
  }

  /** links · heard · busiest (share): one pair's summary. A pair with
   *  traffic and no counted link (#1036 M3) says so. */
  function relayName(n) {
    return (name(n) || String((n && n.pubkey) || '').slice(0, 8)) + (n && n.room ? ' (room server)' : '');
  }

  function relayCounts(item) {
    var reps = plural(item.repeaters, 'repeater', 'repeaters');
    return item.rooms ? reps + ' and ' + plural(item.rooms, 'relaying room server', 'relaying room servers') : reps;
  }

  function pairSummary(p) {
    if (!Number(p.links)) return 'no counted link';
    var s = plural(p.links, 'link', 'links') + ' · heard ' + plural(p.heard, 'time', 'times');
    // One link: both repeaters carry all of it, which says nothing.
    if (p.busiest && Number(p.links) > 1) s += ' · busiest: ' + relayName(p.busiest) + ' (' + Math.round((Number(p.topShare) || 0) * 100) + ' %)';
    return s;
  }

  /** The links the rules could not place, as one sentence; '' for none. */
  function notPlacedText(t) {
    t = t || {};
    var pos = Number(t.unpositioned) || 0, amb = Number(t.ambiguous) || 0, abroad = Number(t.abroad) || 0;
    var n = pos + amb + abroad;
    if (!n) return '';
    // A shared hop prefix is counted before the role test (the end is not
    // known), so such a link may not be a relay link.
    var parts = [];
    if (pos) parts.push(fmtInt(pos) + ' with a relay that has no position');
    if (amb) parts.push(fmtInt(amb) + ' with an end known only by a hop prefix that several nodes share (it may not be a relay)');
    if (abroad) parts.push(fmtInt(abroad) + ' with an end outside Denmark or at sea');
    return plural(n, 'link', 'links') + ' could not be placed: ' + parts.join(', ') + '.';
  }

  /** An area with counted links, none of them out of it. Only "no counted
   *  link": a link out may be over the distance cap, heard too rarely, to a
   *  hidden or unplaced node, or not seen at all (few observers). */
  function isolatedText(item, win) {
    return name(item.area) + ': no counted radio link to other areas in ' + win + ' (' + relayCounts(item) +
      ' with counted links). A link may exist that we did not see or that the rules below leave out. ' +
      'Packets from here can still reach this site through internet-connected observers.';
  }

  function regionLine(r) {
    // Linked pairs only: a pair with traffic and no link (#1036 M3) is no link.
    var pairs = ((r && Array.isArray(r.pairs)) ? r.pairs : []).filter(function (p) { return Number(p.links) > 0; });
    if (!pairs.length) return 'Between regioner: no counted link.';
    return 'Between regioner: ' + pairs.map(function (p) {
      return name(p.a) + ' ↔ ' + name(p.b) + ' (' + plural(p.links, 'link', 'links') + ')';
    }).join(', ') + '.';
  }

  function rulesText(r) {
    var rules = (r && r.rules) || {};
    return 'Repeaters count, and so do room servers seen relaying in a flood path in this window. We count links heard at least ' + fmtInt(rules.minHeard) + ' times and at most ' +
      fmtInt(rules.maxKm) + ' km apart.';
  }

  // --- #1036 M3: traffic across the borders --------------------------------

  /** A share 0..1 in whole per cent; a share that rounds to 0 or 100
   *  without being it says "under 1 %" or "over 99 %". */
  function pct(x) {
    x = Number(x) || 0;
    var r = Math.round(x * 100);
    if (r === 0 && x > 0) return 'under 1 %';
    if (r === 100 && x < 1) return 'over 99 %';
    return r + ' %';
  }

  /** The packets part of a pair's summary; '' before the first count. */
  function packetsSummary(p) {
    if (!p || !p.traffic) return '';
    var n = Number(p.traffic.packets) || 0;
    return n ? plural(n, 'packet', 'packets') : 'no packets seen';
  }

  /** Which filter a pair is in: 'links-only', 'traffic-only' or ''. */
  function pairKind(p) {
    if (!p || !p.traffic) return '';
    var links = Number(p.links) || 0, packets = Number(p.traffic.packets) || 0;
    if (links && !packets) return 'links-only';
    if (!links && packets) return 'traffic-only';
    return '';
  }

  function filterKey(v) { return v === 'links-only' || v === 'traffic-only' ? v : ''; }

  function filterPairs(pairs, key) {
    key = filterKey(key);
    return key ? pairs.filter(function (p) { return pairKind(p) === key; }) : pairs;
  }

  /** The opened row's traffic lines: each way, the busiest, or why there
   *  are none. [] before the first count. win: the window in words. */
  function trafficLines(p, win) {
    var t = p && p.traffic;
    if (!t) return [];
    var n = Number(t.packets) || 0;
    if (!n) {
      return ['No packet was seen going between these areas on a hop we could place, in ' + win + '. The links exist: traffic may take another way, or go over hops we could not place.'];
    }
    var out = [plural(n, 'packet', 'packets') + ' crossed in ' + win + ': ' + name(p.a) + ' → ' + name(p.b) + ' ' + fmtInt(t.aToB) +
      ', ' + name(p.b) + ' → ' + name(p.a) + ' ' + fmtInt(t.bToA) + '.'];
    if (!Number(p.links)) {
      out.push('No link between them is counted: one may be heard fewer times or be longer than the link rules allow, or have a relay the rules leave out.');
    }
    return out;
  }

  /** "Most packets carried by …": the line under trafficLines, as a <p>
   *  with the repeater linked, or null. A hidden repeater is never named. */
  function busiestLine(doc, p) {
    var t = p && p.traffic;
    if (!t || !(Number(t.packets) > 0) || !(t.busiest || t.busiestWithheld)) return null;
    var el = make(doc, 'p', 'analytics-dagi-links-busiest');
    el.appendChild(textNode(doc, 'Most packets carried by '));
    if (t.busiest) el.appendChild(nodeLink(doc, t.busiest));
    else el.appendChild(make(doc, 'span', '', 'a hidden relay'));
    el.appendChild(textNode(doc, ': ' + pct(t.busiestShare) + ' of them' + busiestTail(t)));
    return el;
  }

  /** Both ends of a crossing hop carry it (rule A), so one crossing has
   *  two repeaters, each the only way across: the count says so (#1036
   *  review F5), or it reads as a contradiction. */
  function busiestTail(t) {
    var sole = Number(t.busiestSoleShare) || 0, reps = Number(t.repeaters) || 0;
    var s = sole > 0 ? '; it was the only way across for ' + pct(sole) + '.' : '.';
    if (reps > 1) s += ' ' + plural(reps, 'relay', 'relays') + ' carried packets across, counting the relays on both sides of the border.';
    return s;
  }

  /** The panel's traffic line: the layer's crossings and the share
   *  placed. maxKm: the link rules' longest link (rules.maxKm). */
  function trafficIntro(t, layerNoun, win, maxKm) {
    if (!t) return NOT_COUNTED_YET;
    return plural(t.crossingPackets, 'packet', 'packets') + ' crossed a ' + layerNoun + ' border in ' + win + '. ' + placedText(t, maxKm);
  }

  /** How many of the hops could be placed, and why the rest could not.
   *  A hop longer than maxKm (#1036 review F1) is not placed, as the link
   *  rules never count such a link. */
  function placedText(traffic, maxKm) {
    var pairs = Number(traffic.hopPairs) || 0;
    if (!pairs) return 'No flood packet with two or more hops was seen.';
    var km = fmtInt(maxKm) + ' km';
    var parts = [];
    if (Number(traffic.oneByte)) parts.push(fmtInt(traffic.oneByte) + ' with a 1-byte hash, which we never place');
    if (Number(traffic.unresolved)) parts.push(fmtInt(traffic.unresolved) + ' with a hash that fits no relay or several');
    if (Number(traffic.unplaced)) parts.push(fmtInt(traffic.unplaced) + ' with a relay without a position, or outside Denmark');
    if (Number(traffic.withheld)) parts.push(fmtInt(traffic.withheld) + ' with a hidden relay');
    if (Number(traffic.tooFar)) parts.push(fmtInt(traffic.tooFar) + ' between relays more than ' + km + ' apart, which no link counts either');
    var s = fmtInt(traffic.placed) + ' of the ' + plural(pairs, 'hop', 'hops') + ' on flood paths could be placed (' + pct(traffic.placedShare) +
      '): both relays known by a 2- or 3-byte hash that fits only one, with a position in Denmark, at most ' + km + ' apart.';
    if (parts.length) s += ' Not placed: ' + parts.join(', ') + '.';
    return s;
  }

  /** The panel's filter buttons; onPick(key) is called on a tap. */
  function filterBar(doc, onPick) {
    var bar = {};
    var el = make(doc, 'div', 'analytics-dagi-layers analytics-dagi-links-filter');
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Show pairs');
    var btns = PAIR_FILTERS.map(function (f) {
      var b = make(doc, 'button', 'analytics-dagi-view', f[1]);
      b.type = 'button';
      b.setAttribute('data-pairs', f[0] || 'all');
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', function () { onPick(f[0]); });
      el.appendChild(b);
      return [f[0], b, f[1]];
    });
    bar.el = el;
    /** Mark key pressed and put each filter's count in its label. */
    bar.mark = function (key, counts) {
      btns.forEach(function (x) {
        x[1].setAttribute('aria-pressed', x[0] === key ? 'true' : 'false');
        x[1].textContent = x[2] + ' (' + fmtInt(counts[x[0]]) + ')';
      });
    };
    return bar;
  }

  // --- #1036 M2: what an area depends on ----------------------------------

  /** One cut, under the repeater's name: what went through it. e is the
   *  area's entry (repeaters), code and nm the picked area. */
  function dependsText(c, e, code, nm, win) {
    var here = Number(c.cutOffHere) || 0, all = Number(e && e.repeaters) || 0;
    var from = here === all ? 'all ' + fmtInt(here) + ' repeaters' : fmtInt(here) + ' of the ' + plural(all, 'repeater', 'repeaters');
    var s = 'Every counted link from ' + from + ' in ' + nm + ' to the rest of the network went through it in ' + win + '.';
    var ra = c.repeater && c.repeater.area;
    if (ra && !ra.code) s += ' It is outside Denmark.'; // #1813
    else if (ra && ra.code !== code) s += ' It is in ' + name(ra) + '.';
    var areas = Array.isArray(c.areas) ? c.areas : [];
    if ((Number(c.cutOff) || 0) > here && areas.length) {
      var shown = areas.slice(0, 4).map(function (a) { return name(a.area) + ' ' + fmtInt(a.count); });
      // How the counted links run, never an outcome (review).
      s += ' The same holds for ' + plural(c.cutOff, 'repeater', 'repeaters') + ' in all: ' + shown.join(', ') + (areas.length > 4 ? ' and ' + plural(areas.length - 4, 'more area', 'more areas') : '') + '.';
    }
    return s;
  }

  /** The area's repeaters outside the main network, as one sentence; ''
   *  when none are. nets: how many separate networks they are in. */
  function separateText(e, nm, win, nets) {
    var sep = Number(e && e.separate) || 0, all = Number(e && e.repeaters) || 0;
    if (e && e.separateRooms) {
      var outside = plural(e.separateRooms, 'room server', 'room servers');
      if (sep) outside = plural(sep, 'repeater', 'repeaters') + ' and ' + outside;
      return 'We saw ' + outside + ' in ' + nm + ' in ' + plural(nets, 'separate network', 'separate networks') + ' with no counted link to the main network in ' + win + '.';
    }
    if (!sep) return '';
    var tail = ' with no counted link to the main network in ' + win + '. Packets from there can still reach this site through internet-connected observers.';
    if (sep === all && all > 1) return 'The ' + plural(all, 'repeater', 'repeaters') + ' with counted links in ' + nm + (nets > 1 ? ' are in ' + fmtInt(nets) + ' separate radio networks' : ' are a separate radio network') + tail;
    return (all === 1 ? 'The only repeater' : fmtInt(sep) + ' of the ' + plural(all, 'repeater', 'repeaters')) + ' with counted links in ' + nm + (sep === 1 ? ' is' : ' are') + ' in ' + (nets > 1 ? fmtInt(nets) + ' separate radio networks' : 'a separate radio network') + tail;
  }

  /** How many separate networks have a repeater in the area: the area=
   *  answer lists exactly those. */
  function separateNetworks(r) { return Array.isArray(r && r.networks) ? r.networks.length : 0; }

  /** No cut listed: what that means, or that nothing can be said. */
  function noCutText(e, nm, win, minCutOff) {
    var all = Number(e && e.repeaters) || 0, sep = Number(e && e.separate) || 0;
    if (!all) return 'No repeater in ' + nm + ' has a counted link in ' + win + ', so nothing can be said about what it depends on.';
    if (sep === all) return '';
    return 'In ' + win + ', no single relay carried every counted link from ' + fmtInt(minCutOff) + ' or more of the repeaters in ' + nm + ' to the rest of the network.';
  }

  /** The caveat under the list: the thresholds, few observers (a listed
   *  repeater can look critical only because of them), and the links left
   *  out (not placed, hidden) that may be a second path (with no cut
   *  listed there is no first one, #1719: they may change it), or for repeaters
   *  in a separate network (e, the area's entry) the one that connects
   *  them. Those are counted for the whole site, not for the area. */
  function cutsCaveat(r, listed, e) {
    var rules = (r && r.rules) || {}, t = (r && r.totals) || {};
    var s = 'Links heard fewer than ' + fmtInt(rules.minHeard) + ' times or longer than ' + fmtInt(rules.maxKm) + ' km are not counted. ' + (listed ? FEW_OBSERVERS : FEW_OBSERVERS_NONE);
    var unplaced = (Number(t.unpositioned) || 0) + (Number(t.ambiguous) || 0), hidden = Number(t.withheld) || 0;
    var parts = [];
    if (unplaced) parts.push(plural(unplaced, 'link', 'links') + ' that could not be placed');
    if (hidden) parts.push(plural(hidden, 'link', 'links') + ' with a hidden relay');
    if (parts.length) {
      var sep = (Number(e && e.separate) || 0) + (Number(e && e.separateRooms) || 0), many = separateNetworks(r) > 1;
      s += ' Left out on the whole site: ' + parts.join(' and ') + '. Any of them may ' +
        (!sep ? (listed ? 'be a second path.' : 'change what is shown here.') : listed || sep < (Number(e.repeaters) || 0) + (Number(e.rooms) || 0) ? 'be a second path, or connect the separate ' + (many ? 'networks' : 'network') + ' to the main one.' : 'connect ' + (many ? 'these networks' : 'this network') + ' to the main one.');
    }
    return s;
  }

  /** The "Depends on" part of an area card. */
  function cutsSection(doc) {
    var d = {};
    var sec = make(doc, 'div', 'analytics-dagi-cuts');
    sec.setAttribute('data-testid', 'dagi-cuts');
    sec.appendChild(make(doc, 'h5', 'analytics-dagi-links-title', 'Depends on'));
    // Not a live region: the card's own status line is the one (F6).
    var status = make(doc, 'p', 'analytics-dagi-links-status', 'Loading…');
    sec.appendChild(status);
    var body = make(doc, 'div', 'analytics-dagi-links-body');
    sec.appendChild(body);
    d.el = sec;
    d.fail = function () { status.textContent = CUTS_FAILED; };
    /** r: the cuts answer with area=; o: code, name. */
    d.draw = function (r, o) {
      status.textContent = '';
      body.textContent = '';
      if (r.pending === true) { status.textContent = CUTS_PENDING; return; } // #1813
      var win = windowText(r.hours);
      var e = (Array.isArray(r.areas) && r.areas[0]) || { repeaters: 0, separate: 0, cuts: [] };
      var nm = o.name || name(r.area) || o.code;
      var cuts = Array.isArray(e.cuts) ? e.cuts : [];
      var P = window.AnalyticsDagiPower; // #1037 M3
      var withPower = !!(P && P.cutsHavePower(cuts));
      if (e.rooms) body.appendChild(make(doc, 'p', 'analytics-dagi-cuts-rooms', 'With counted links in ' + nm + ' we saw ' + relayCounts(e) + '.'));
      if (cuts.length) {
        var ul = make(doc, 'ul', 'analytics-dagi-cuts-list');
        cuts.forEach(function (c) {
          var li = make(doc, 'li', 'analytics-dagi-cuts-item');
          li.appendChild(nodeLink(doc, c.repeater));
          li.appendChild(make(doc, 'p', 'analytics-dagi-cuts-text', dependsText(c, e, String(o.code), nm, win)));
          if (P && withPower) li.appendChild(make(doc, 'p', 'analytics-dagi-cuts-power', P.cutPowerText(c)));
          ul.appendChild(li);
        });
        body.appendChild(ul);
        // #1037 M3: how many of them have a known power source, always
        // with the per-repeater lines.
        if (P && withPower) body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-cuts-power-summary', P.cutsPowerSummary(cuts)));
        var more = (Number(e.cutsTotal) || 0) - cuts.length;
        if (more > 0) body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-cuts-more', plural(more, 'more relay', 'more relays') + ' like these ' + (more === 1 ? 'is' : 'are') + ' not listed.'));
      }
      var sep = separateText(e, nm, win, separateNetworks(r));
      if (sep) body.appendChild(make(doc, 'p', 'analytics-dagi-cuts-separate', sep));
      if (!cuts.length) {
        var none = noCutText(e, nm, win, (r.rules && r.rules.minCutOff) || 3);
        if (none) body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-cuts-none', none));
      }
      body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-cuts-caveat', cutsCaveat(r, cuts.length > 0, e)));
    };
    return d;
  }

  function nodeLink(doc, n) {
    var a = make(doc, 'a', 'analytics-dagi-links-node', relayName(n));
    a.href = '#/nodes/' + encodeURIComponent(String((n && n.pubkey) || ''));
    return a;
  }

  /** One link: from ↔ to · km · heard. */
  function linkItem(doc, e) {
    var li = make(doc, 'li', 'analytics-dagi-links-link');
    li.appendChild(nodeLink(doc, e.from));
    li.appendChild(textNode(doc, ' ↔ '));
    li.appendChild(nodeLink(doc, e.to));
    li.appendChild(make(doc, 'span', 'analytics-dagi-links-meta', Number(e.km).toFixed(1) + ' km · heard ' + plural(e.heard, 'time', 'times')));
    return li;
  }

  /** A pair row: a <details> whose summary names the areas (the other one
   *  first when `focus` is the picked area's code) and opens to its top
   *  links and (M3) its traffic. win: the window in words. */
  function pairRow(doc, p, focus, win) {
    var li = make(doc, 'li', 'analytics-dagi-links-pair');
    var det = make(doc, 'details');
    var sum = make(doc, 'summary');
    var label = focus && p.a && p.a.code === focus ? name(p.b) : focus && p.b && p.b.code === focus ? name(p.a) : name(p.a) + ' ↔ ' + name(p.b);
    sum.appendChild(make(doc, 'span', 'analytics-dagi-links-name', label));
    sum.appendChild(make(doc, 'span', 'analytics-dagi-links-meta', pairSummary(p)));
    var pk = packetsSummary(p);
    if (pk) sum.appendChild(make(doc, 'span', 'analytics-dagi-links-packets', pk));
    det.appendChild(sum);
    if ((p.top || []).length) {
      var ol = make(doc, 'ol', 'analytics-dagi-links-top');
      p.top.forEach(function (e) { ol.appendChild(linkItem(doc, e)); });
      det.appendChild(ol);
    }
    var tl = trafficLines(p, win);
    if (tl.length) {
      var box = make(doc, 'div', 'analytics-dagi-links-traffic');
      tl.forEach(function (t) { box.appendChild(make(doc, 'p', '', t)); });
      var b = busiestLine(doc, p);
      if (b) box.appendChild(b);
      det.appendChild(box);
    }
    li.appendChild(det);
    return li;
  }

  function pairList(doc, pairs, focus, win) {
    var ul = make(doc, 'ul', 'analytics-dagi-links-pairs');
    pairs.forEach(function (p) { ul.appendChild(pairRow(doc, p, focus, win)); });
    return ul;
  }

  /** The doubtful links, folded: never counted, shown so a missing pair
   *  and a bad position can be explained. null when there are none. */
  function doubtfulBox(doc, r) {
    var n = Number(r && r.doubtfulCrossing) || 0;
    if (!n) return null;
    var det = make(doc, 'details', 'analytics-dagi-links-doubtful');
    det.appendChild(make(doc, 'summary', '', 'Unlikely links (over ' + fmtInt(r.rules && r.rules.maxKm) + ' km), not counted (' + fmtInt(n) + ')'));
    var ul = make(doc, 'ul', 'analytics-dagi-links-top');
    (r.doubtful || []).forEach(function (e) { ul.appendChild(linkItem(doc, e)); });
    det.appendChild(ul);
    var shown = (r.doubtful || []).length;
    if (shown < n) det.appendChild(make(doc, 'p', 'text-muted', 'The ' + fmtInt(shown) + ' heard most often are listed.'));
    return det;
  }

  /** The live status line of a panel or card, starting at "Loading…". */
  function statusLine(doc, sec) {
    var st = make(doc, 'p', 'analytics-dagi-links-status', 'Loading…');
    st.setAttribute('role', 'status');
    sec.appendChild(st);
    return st;
  }

  function getJSON(fetchFn, url, ctrl) {
    return fetchFn(url, ctrl ? { signal: ctrl.signal } : undefined)
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); });
  }

  function abortable() { return typeof AbortController === 'function' ? new AbortController() : null; }

  /** The pair filter in the hash (pairs=), checked; '' for all. */
  function parseFilter(hash) { return filterKey(rawFilter(hash)); }

  /** pairs= as written in the hash; null when there is none. */
  function rawFilter(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    return new URLSearchParams(q >= 0 ? h.slice(q + 1) : '').get('pairs');
  }

  /** Whether the hash has a pairs= that is no filter (#1036 review F6),
   *  an empty one included (all pairs writes none): it shows all pairs,
   *  and draw takes it out of the address. */
  function badFilter(hash) {
    var raw = rawFilter(hash);
    return raw !== null && (raw === '' || filterKey(raw) !== raw);
  }

  /** The country view. o: doc, fetch, and (M3, for pairs= in the hash)
   *  getHash, setHash, urlState. Returns {el, load(), stop()}; load fetches
   *  once (landsdel and region) and draws; a filter tap draws the list
   *  again from the same answer. */
  function panel(o) {
    var doc = o.doc;
    var p = { loaded: null, ctrl: null, token: 0 };
    var getHash = o.getHash || function () { return ''; };
    var sec = make(doc, 'section', 'analytics-dagi-links');
    sec.setAttribute('aria-label', 'Links between areas');
    sec.setAttribute('data-testid', 'dagi-links');
    sec.appendChild(make(doc, 'h3', 'analytics-dagi-links-title', 'Links between areas'));
    var status = statusLine(doc, sec);
    var body = make(doc, 'div', 'analytics-dagi-links-body');
    sec.appendChild(body);
    p.el = sec;

    /** Puts key in the hash as pairs= ('' takes it out). */
    function writeFilter(key) {
      if (!o.urlState || !o.setHash) return;
      var hash = getHash();
      var next = o.urlState.updateHashParams({ pairs: key }, hash);
      if (next !== hash) o.setHash(next);
    }

    function draw(land, region) {
      status.textContent = '';
      body.textContent = '';
      if (badFilter(getHash())) writeFilter('');
      var win = windowText(land.hours);
      body.appendChild(make(doc, 'p', 'analytics-dagi-links-intro', 'Radio links between relays in different landsdele, seen in ' + win + '. ' +
        plural(land.crossing, 'link crosses', 'links cross') + ' a landsdel border.'));
      body.appendChild(make(doc, 'p', 'analytics-dagi-links-traffic-intro', trafficIntro(land.traffic, 'landsdel', win, (land.rules || {}).maxKm)));
      body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-help', HEARD_HELP + (land.traffic ? ' ' + PACKETS_HELP : '')));
      body.appendChild(make(doc, 'p', 'analytics-dagi-links-region', regionLine(region)));
      var pairs = Array.isArray(land.pairs) ? land.pairs : [];
      var listSlot = make(doc, 'div', 'analytics-dagi-links-list');
      if (land.traffic && pairs.length) {
        var counts = { '': pairs.length, 'links-only': filterPairs(pairs, 'links-only').length, 'traffic-only': filterPairs(pairs, 'traffic-only').length };
        var bar = null;
        var showPairs = function (key) {
          bar.mark(key, counts);
          listSlot.textContent = '';
          var shown = filterPairs(pairs, key);
          if (shown.length) listSlot.appendChild(pairList(doc, shown, '', win));
          else listSlot.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-none',
            key === 'links-only' ? 'Every pair with counted links also had traffic.' : 'Every pair with traffic also has a counted link.'));
        };
        bar = filterBar(doc, function (key) {
          writeFilter(key);
          showPairs(key);
        });
        body.appendChild(bar.el);
        body.appendChild(listSlot);
        showPairs(parseFilter(getHash()));
      } else if (pairs.length) {
        listSlot.appendChild(pairList(doc, pairs, '', win));
        body.appendChild(listSlot);
      } else body.appendChild(make(doc, 'p', 'text-muted', 'No counted link between two landsdele.'));
      (land.isolated || []).forEach(function (it) { body.appendChild(make(doc, 'p', 'analytics-dagi-links-island', isolatedText(it, win))); });
      var np = notPlacedText(land.totals);
      if (np) body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-unplaced', np));
      var d = doubtfulBox(doc, land);
      if (d) body.appendChild(d);
      body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-rules', rulesText(land) + ' ' + AREA_NOTE));
    }

    p.load = function () {
      if (p.loaded) return p.loaded;
      var my = ++p.token;
      var ctrl = abortable();
      p.ctrl = ctrl;
      body.textContent = '';
      status.textContent = 'Loading…';
      p.loaded = Promise.all([getJSON(o.fetch, API + '?layer=landsdel', ctrl), getJSON(o.fetch, API + '?layer=region', ctrl)])
        .then(function (rs) {
          if (my !== p.token) return;
          p.ctrl = null;
          draw(rs[0] || {}, rs[1] || {});
        }, function () {
          if (my !== p.token) return;
          p.ctrl = null;
          p.loaded = null; // the next show tries again
          status.textContent = FAILED;
        });
      return p.loaded;
    };
    p.stop = function () {
      p.token++;
      p.loaded = null;
      if (p.ctrl) { try { p.ctrl.abort(); } catch (e) { /* done */ } }
      p.ctrl = null;
    };
    return p;
  }

  /** The picked area's card. o: doc, fetch, layer, code, name. Returns
   *  {el, load(), stop()}, or null for a layer without links (postnummer). */
  function areaCard(o) {
    if (!CARD_LAYERS[o.layer] || !o.code) return null;
    var doc = o.doc;
    var c = { ctrl: null, token: 0 };
    var sec = make(doc, 'section', 'analytics-dagi-card analytics-dagi-links-card');
    sec.setAttribute('aria-label', 'Links to neighbouring areas');
    sec.setAttribute('data-testid', 'dagi-links-card');
    sec.appendChild(make(doc, 'h4', 'analytics-dagi-links-title', 'Links to neighbouring ' + LAYER_MANY[o.layer]));
    var status = statusLine(doc, sec);
    var body = make(doc, 'div', 'analytics-dagi-links-body');
    sec.appendChild(body);
    var cuts = cutsSection(doc); // #1036 M2
    sec.appendChild(cuts.el);
    c.el = sec;

    function draw(r) {
      status.textContent = '';
      body.textContent = '';
      var win = windowText(r.hours);
      var pairs = Array.isArray(r.pairs) ? r.pairs : [];
      var isl = (r.isolated || [])[0];
      if (pairs.length) {
        body.appendChild(pairList(doc, pairs, String(o.code), win));
        body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-help', HEARD_HELP + (r.traffic ? ' ' + PACKETS_HELP : '')));
      } else if (isl) {
        body.appendChild(make(doc, 'p', 'analytics-dagi-links-island', isolatedText(isl, win)));
      } else {
        body.appendChild(make(doc, 'p', 'text-muted', 'No counted link from ' + (o.name || name(r.area)) + ' to another ' + o.layer + ' in ' + win + '.'));
      }
      var d = doubtfulBox(doc, r);
      if (d) body.appendChild(d);
      body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-rules', rulesText(r) + ' ' + AREA_NOTE));
    }

    c.load = function () {
      var my = ++c.token;
      var ctrl = abortable();
      c.ctrl = ctrl;
      var q = '?layer=' + encodeURIComponent(o.layer) + '&area=' + encodeURIComponent(o.code);
      var links = getJSON(o.fetch, API + q, ctrl)
        .then(function (r) {
          if (my !== c.token) return;
          draw(r || {});
        }, function () {
          if (my !== c.token) return;
          status.textContent = FAILED;
        });
      var dep = getJSON(o.fetch, CUTS_API + q, ctrl) // #1036 M2, next to the links
        .then(function (r) {
          if (my !== c.token) return;
          cuts.draw(r || {}, o);
        }, function () {
          if (my !== c.token) return;
          cuts.fail();
        });
      return Promise.all([links, dep]).then(function () { if (my === c.token) c.ctrl = null; });
    };
    c.stop = function () {
      c.token++;
      if (c.ctrl) { try { c.ctrl.abort(); } catch (e) { /* done */ } }
      c.ctrl = null;
    };
    return c;
  }

  window.AnalyticsDagiLinks = {
    panel: panel,
    areaCard: areaCard,
    windowText: windowText, // #1037 M3: the owner's hint says the same window
    _test: { windowText: windowText, pairSummary: pairSummary, notPlacedText: notPlacedText, isolatedText: isolatedText,
      regionLine: regionLine, rulesText: rulesText, HEARD_HELP: HEARD_HELP, AREA_NOTE: AREA_NOTE, FAILED: FAILED,
      dependsText: dependsText, separateText: separateText, noCutText: noCutText, cutsCaveat: cutsCaveat, CUTS_FAILED: CUTS_FAILED, CUTS_PENDING: CUTS_PENDING, FEW_OBSERVERS: FEW_OBSERVERS, FEW_OBSERVERS_NONE: FEW_OBSERVERS_NONE,
      packetsSummary: packetsSummary, pairKind: pairKind, filterPairs: filterPairs, trafficLines: trafficLines, trafficIntro: trafficIntro, placedText: placedText,
      parseFilter: parseFilter, pct: pct, PACKETS_HELP: PACKETS_HELP, NOT_COUNTED_YET: NOT_COUNTED_YET },
  };
})();
