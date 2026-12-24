/* === CoreScope — analytics-dagi-links.js (Analytics › Areas (DAGI) › Links between areas, #1036 M1) === */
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
 *     links to neighbouring areas of the same layer (area=). One request
 *     per pick; no card for a postnummer (kommune only for a chosen area).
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
 * Customizer (AGENTS.md rule 8): the rules (5 heard, 120 km, top 5) are
 * server constants for now (dagi.links config later); the list length is a
 * display value for the customizer later.
 */
(function () {
  var API = '/api/analytics/dagi-links';
  var FAILED = 'Could not load the links between areas. Try again in a moment.';
  var HEARD_HELP = 'Heard: how often we saw these two repeaters hear each other. Not the amount of traffic carried.';
  var AREA_NOTE = 'Areas come from each repeater\'s advertised position.';
  var LAYER_MANY = { region: 'regioner', landsdel: 'landsdele', kommune: 'kommuner' };
  var CARD_LAYERS = { region: 1, landsdel: 1, kommune: 1 };

  function make(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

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

  /** links · heard · busiest (share): one pair's summary. */
  function pairSummary(p) {
    var s = plural(p.links, 'link', 'links') + ' · heard ' + plural(p.heard, 'time', 'times');
    // One link: both repeaters carry all of it, which says nothing.
    if (p.busiest && Number(p.links) > 1) s += ' · busiest: ' + name(p.busiest) + ' (' + Math.round((Number(p.topShare) || 0) * 100) + ' %)';
    return s;
  }

  /** The links the rules could not place, as one sentence; '' for none. */
  function notPlacedText(t) {
    t = t || {};
    var pos = Number(t.unpositioned) || 0, amb = Number(t.ambiguous) || 0, abroad = Number(t.abroad) || 0;
    var n = pos + amb + abroad;
    if (!n) return '';
    // A shared hop prefix is counted before the role test (the end is not
    // known), so such a link may not be a repeater link.
    var parts = [];
    if (pos) parts.push(fmtInt(pos) + ' with a repeater that has no position');
    if (amb) parts.push(fmtInt(amb) + ' with an end known only by a hop prefix that several nodes share (it may not be a repeater)');
    if (abroad) parts.push(fmtInt(abroad) + ' with an end outside Denmark or at sea');
    return plural(n, 'link', 'links') + ' could not be placed: ' + parts.join(', ') + '.';
  }

  /** An area with counted links, none of them out of it. Only "no counted
   *  link": a link out may be over the distance cap, heard too rarely, to a
   *  hidden or unplaced node, or not seen at all (few observers). */
  function isolatedText(item, win) {
    return name(item.area) + ': no counted radio link to other areas in ' + win + ' (' + plural(item.repeaters, 'repeater', 'repeaters') +
      ' with counted links). A link may exist that we did not see or that the rules below leave out. ' +
      'Packets from here can still reach this site through internet-connected observers.';
  }

  function regionLine(r) {
    var pairs = (r && Array.isArray(r.pairs)) ? r.pairs : [];
    if (!pairs.length) return 'Between regioner: no counted link.';
    return 'Between regioner: ' + pairs.map(function (p) {
      return name(p.a) + ' ↔ ' + name(p.b) + ' (' + plural(p.links, 'link', 'links') + ')';
    }).join(', ') + '.';
  }

  function rulesText(r) {
    var rules = (r && r.rules) || {};
    return 'Only links between two repeaters, heard at least ' + fmtInt(rules.minHeard) + ' times and at most ' +
      fmtInt(rules.maxKm) + ' km apart, count.';
  }

  function nodeLink(doc, n) {
    var a = make(doc, 'a', 'analytics-dagi-links-node', name(n) || String((n && n.pubkey) || '').slice(0, 8));
    a.href = '#/nodes/' + encodeURIComponent(String((n && n.pubkey) || ''));
    return a;
  }

  /** One link: from ↔ to · km · heard. */
  function linkItem(doc, e) {
    var li = make(doc, 'li', 'analytics-dagi-links-link');
    li.appendChild(nodeLink(doc, e.from));
    li.appendChild(doc.createTextNode ? doc.createTextNode(' ↔ ') : make(doc, 'span', '', ' ↔ '));
    li.appendChild(nodeLink(doc, e.to));
    li.appendChild(make(doc, 'span', 'analytics-dagi-links-meta', ' · ' + Number(e.km).toFixed(1) + ' km · heard ' + plural(e.heard, 'time', 'times')));
    return li;
  }

  /** A pair row: a <details> whose summary names the areas (the other one
   *  first when `focus` is the picked area's code) and opens to its top links. */
  function pairRow(doc, p, focus) {
    var li = make(doc, 'li', 'analytics-dagi-links-pair');
    var det = make(doc, 'details');
    var sum = make(doc, 'summary');
    var label = focus && p.a && p.a.code === focus ? name(p.b) : focus && p.b && p.b.code === focus ? name(p.a) : name(p.a) + ' ↔ ' + name(p.b);
    sum.appendChild(make(doc, 'span', 'analytics-dagi-links-name', label));
    sum.appendChild(make(doc, 'span', 'analytics-dagi-links-meta', pairSummary(p)));
    det.appendChild(sum);
    var ol = make(doc, 'ol', 'analytics-dagi-links-top');
    (p.top || []).forEach(function (e) { ol.appendChild(linkItem(doc, e)); });
    det.appendChild(ol);
    li.appendChild(det);
    return li;
  }

  function pairList(doc, pairs, focus) {
    var ul = make(doc, 'ul', 'analytics-dagi-links-pairs');
    pairs.forEach(function (p) { ul.appendChild(pairRow(doc, p, focus)); });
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

  /** The country view. o: doc, fetch. Returns {el, load(), stop()}; load
   *  fetches once (landsdel and region) and draws. */
  function panel(o) {
    var doc = o.doc;
    var p = { loaded: null, ctrl: null, token: 0 };
    var sec = make(doc, 'section', 'analytics-dagi-links');
    sec.setAttribute('aria-label', 'Links between areas');
    sec.setAttribute('data-testid', 'dagi-links');
    sec.appendChild(make(doc, 'h3', 'analytics-dagi-links-title', 'Links between areas'));
    var status = statusLine(doc, sec);
    var body = make(doc, 'div', 'analytics-dagi-links-body');
    sec.appendChild(body);
    p.el = sec;

    function draw(land, region) {
      status.textContent = '';
      body.textContent = '';
      var win = windowText(land.hours);
      body.appendChild(make(doc, 'p', 'analytics-dagi-links-intro', 'Radio links between repeaters in different landsdele, seen in ' + win + '. ' +
        plural(land.crossing, 'link crosses', 'links cross') + ' a landsdel border.'));
      body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-help', HEARD_HELP));
      body.appendChild(make(doc, 'p', 'analytics-dagi-links-region', regionLine(region)));
      var pairs = Array.isArray(land.pairs) ? land.pairs : [];
      if (pairs.length) body.appendChild(pairList(doc, pairs, ''));
      else body.appendChild(make(doc, 'p', 'text-muted', 'No counted link between two landsdele.'));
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
    c.el = sec;

    function draw(r) {
      status.textContent = '';
      body.textContent = '';
      var win = windowText(r.hours);
      var pairs = Array.isArray(r.pairs) ? r.pairs : [];
      var isl = (r.isolated || [])[0];
      if (pairs.length) {
        body.appendChild(pairList(doc, pairs, String(o.code)));
        body.appendChild(make(doc, 'p', 'text-muted analytics-dagi-links-help', HEARD_HELP));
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
      return getJSON(o.fetch, API + '?layer=' + encodeURIComponent(o.layer) + '&area=' + encodeURIComponent(o.code), ctrl)
        .then(function (r) {
          if (my !== c.token) return;
          c.ctrl = null;
          draw(r || {});
        }, function () {
          if (my !== c.token) return;
          c.ctrl = null;
          status.textContent = FAILED;
        });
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
    _test: { windowText: windowText, pairSummary: pairSummary, notPlacedText: notPlacedText, isolatedText: isolatedText,
      regionLine: regionLine, rulesText: rulesText, HEARD_HELP: HEARD_HELP, AREA_NOTE: AREA_NOTE, FAILED: FAILED },
  };
})();
