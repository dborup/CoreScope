/* === CoreScope — analytics-dagi-areas.js (Analytics › Areas (DAGI), #1002 M1/M2/M3) === */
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
 * M2: below the overview, the comparison of every area of one layer, from
 * GET /api/analytics/dagi-areas?layer= (the same background pass). One
 * table on every screen: on a desktop the column headers sort it; on a
 * phone (CSS) it is a list of the name and the sorted metric with a sort
 * select. The rows are built once per layer; a sort moves the same <tr>
 * nodes (no rebuild), and a tap on a row picks that area with the DAGI
 * filter, which updates the overview and the URL. layer= and sort= are in
 * the URL. A pick pins the layer, so the table stays as it was. After a
 * row tap the drawn overview is scrolled into view (on a phone it is far
 * above the list). A row's name is DagiFilter.labelFor's, as the filter
 * shows it. An overview from a newer pass patches the table's cells.
 *
 * Repeater density has one convention (owner, 2026-11-30): per 100 km² with
 * two decimals (fmtDensity), with a tooltip saying how it is computed
 * (densityTitle). Sorting uses the unrounded value. M3's choropleth legend
 * is to use the same fmtDensity (exported). Since 2026-12-02 (owner) the
 * density counts active repeaters only; the repeater count stays the
 * total and names the inactive ones ("12 (3 inactive)"); postnumre have no
 * density at all (hasDensity): no column, no sort option, no map metric.
 *
 * M3: "Show map" (off by default on every screen size, owner decision 11)
 * colours every area of the comparison's layer by the sorted metric
 * (dagi-choropleth.js); with the name sort it colours by repeater density.
 * Nothing about the map is fetched or built before the tap. The polygons
 * come once per layer from GET /api/config/dagi/polygons (decoded with
 * DagiFilter.decodeRings); a metric change only restyles them. map=1 is in
 * the URL. The legend uses the comparison's formats (fmtDensity for
 * density) and the colours are on the unrounded values.
 *
 * #1034 M2, the gap list: a "Gaps" select (All areas / No repeater / No
 * observer, gap= in the URL) hides the rows that do not have that gap
 * (the server's `gaps`, the one definition the badges use) on the same
 * <tr>s: no request, no rebuild. With a gap chosen the table also shows
 * the distance from the area's border to the nearest repeater or observer
 * (Population is a column on every view, #1119 below); the default sort is
 * the nearest repeater first ("No repeater", the cheapest gaps to close)
 * or the most repeaters first ("No observer"). The map colours the gap
 * areas in --dagi-gap and the rest neutral (a restyle). A note counts the
 * observers without a position (they count in no area), and the recruiting
 * links come from /api/config/dagi's gapLinks (none by default). A row
 * whose repeaters are all inactive says when one was last seen
 * (nodes.last_seen).
 *
 * #1119: Population is a column and a sort on every layer, with or without
 * a gap (landsdel and region are summed from kommuner by the server). Its
 * credit, linked to the layer's StatBank table, shows under the table and
 * under the map whenever the answer has a population source.
 *
 * #1230: a count card (Nodes, Repeaters, Rooms, Companions, Sensors, Other
 * roles, Active, Quiet, New, Observers) is a button: a click lists the
 * nodes behind it in place of the repeater rankings, from
 * GET /api/analytics/dagi-area/nodes (one request per click; the server
 * lists with the predicate it counts with, so the list's length is the
 * card's number). A second click on the same card or "Back to repeater
 * rankings" closes it. card= is in the URL and restored on load; a card
 * the area does not show is dropped from it. Built with textContent only.
 * The server caps a list at 500 rows (customizer later, rule 8).
 *
 * #1036 M1: a view switch above the comparison, "Compare areas" or "Links
 * between areas" (view=links in the URL; the comparison is the default and
 * writes no view=). The links view (analytics-dagi-links.js) replaces the
 * comparison below the overview and keeps it, so switching back draws the
 * same rows with no request. A picked kommune, landsdel or region also gets
 * a "Links to neighbouring areas" card under its overview, in either view.
 *
 * Region and time-window filters do not apply: the numbers cover the whole
 * network and the last 24 h, which the tab says above the card.
 * Customizer (AGENTS.md rule 8, #1002 M4): the 24 h window, the 7-day
 * "new" age, the top 5, the default comparison layer (one finer than the
 * selection, kommune without one) and the default sort (name) are fixed
 * for now. So are the gap colour's place in the customizer (it is in the
 * Theme tab with the map's colours) and dagi.gapLinks (config only).
 */
(function () {
  var API = '/api/analytics/dagi-area';
  var CMP_API = '/api/analytics/dagi-areas';
  var FILTER_NOTE = 'Region and time-window filters do not apply to this tab: the numbers cover the whole network, last 24 h.';
  // #1036 M1: the links view covers the server's packet window, not 24 h.
  var LINKS_FILTER_NOTE = 'Region and time-window filters do not apply to this tab: everything covers the whole network. ' +
    'An area\'s overview covers the last 24 h; the links cover the window they name.';
  var PROMPT = 'Pick a kommune, landsdel, region or postnummer with the Danish area filter above to see its numbers.';
  // #740 M3d (#1236 F2): the viewer turned the control off, so nothing is
  // above the tab to pick with and a row tap picks nothing.
  var PROMPT_NO_CONTROL = 'The Danish area filter is turned off in Customize › Display, so no area can be picked. Turn it on there to see an area\'s numbers.';
  var OFF = 'Danish areas (DAGI) are off on this server.';
  var FAILED = 'Could not load the area overview. Try again in a moment.';
  // #1782: the busiest list ranks by packets another repeater passed on
  // (busiestRepeaters[].passedOn), the same list Home, the digest and the
  // kiosk show.
  var BUSIEST_TITLE = 'Repeaters by packets passed on (24 h)';
  var BUSIEST_NOTE = 'Only packets another repeater carried on count. Only routes that reached an observer are seen.';
  var BUSIEST_PENDING = 'Still counting: this list fills once the server has loaded its data.';
  var NO_BUSIEST = 'No repeater in this area had a packet passed on by another repeater in the last 24 h.';
  // #1829 M2: a kommune's seen relay airtime (relayAirtime): a list in
  // airtime order, no rank and no winner. The server sends every repeater
  // from minPct up; the first AIRTIME_TOP show, "Show all N" the rest.
  var AIRTIME_ID = 'dagiRelayAirtime';
  var AIRTIME_TITLE = 'Seen relay airtime, at least';
  var AIRTIME_NOTE = 'At least: only what reaches an observer is counted, so a repeater far from observers looks quiet.';
  var AIRTIME_TOP = 10;
  var CMP_FAILED = 'Could not load the comparison. Try again in a moment.';
  var LIST_API = '/api/analytics/dagi-area/nodes';
  var LIST_FAILED = 'Could not load the list. Try again in a moment.';
  var LIST_BACK = 'Back to repeater rankings';
  var LIST_UPDATED = 'The numbers above were updated to the latest pass.';
  /** #1230: the count cards (statCards' keys) and their list's heading;
   *  the key is also the server's kind and the card= value. */
  var LIST_TITLES = {
    nodes: 'Nodes', repeaters: 'Repeaters', rooms: 'Rooms', companions: 'Companions', sensors: 'Sensors', other: 'Other roles',
    active: 'Active nodes', quiet: 'Quiet nodes', new: 'New nodes (7 days)', observers: 'Observers',
  };
  var POLY_API = '/api/config/dagi/polygons';
  var MAP_FAILED = 'Could not load the map. Tap Hide map and Show map to try again.';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  /** How repeater density is computed (dagiAreaStats.row, cmd/server/dagi_area_stats.go). */
  var DENSITY_HOW = 'Repeaters per 100 km²: the active repeaters with a position in the area (not degraded or silent), divided by the area\'s DAGI land area in units of 100 km².';
  /** The density note for the postnummer layer (owner, 2026-12-02). */
  var NO_DENSITY = 'Postnumre have no density: most are under 20 km², so a single repeater would read as an extreme value. Compare them by their counts.';
  var DENSITY_KEY = 'repeatersPer100Km2';

  // The comparison's layers, coarse to fine, and the param a row picks with.
  var LAYERS = ['region', 'landsdel', 'kommune', 'postnummer'];
  var LAYER_LABELS = { region: 'Region', landsdel: 'Landsdel', kommune: 'Kommune', postnummer: 'Postnummer' };
  var FINER = { region: 'landsdel', landsdel: 'kommune', kommune: 'postnummer', postnummer: 'postnummer' };
  var DEFAULT_LAYER = 'kommune';
  var DEFAULT_SORT = 'name';
  var GAP_LABELS = { 'no-nodes': 'No nodes', 'no-repeater': 'No repeater', 'no-observer': 'No observer', 'nothing-heard': 'Nothing heard' };

  // #1034 M2: the gap filters (gap= in the URL): the server's gap flag, the
  // select's text, the noun and its article, and the default sort.
  var GAPS = {
    repeater: { flag: 'no-repeater', option: 'No repeater', noun: 'repeater', a: 'a', sort: 'nearestRepeaterKm' },
    observer: { flag: 'no-observer', option: 'No observer', noun: 'observer', a: 'an', sort: 'repeaters' },
  };
  var GAP_KEYS = ['repeater', 'observer'];
  var LAYER_MANY = { region: 'regioner', landsdel: 'landsdele', kommune: 'kommuner', postnummer: 'postnumre' };
  /** Where a node's position is set (the MeshCore CLI's set lat / set lon). */
  var POSITION_HELP = 'https://github.com/meshcore-dev/MeshCore/blob/main/docs/cli_commands.md#view-or-change-this-nodes-latitude';

  /** The badges for a row's gaps: an empty area (no-nodes) also has
   *  no-repeater and no-observer (#1034, one definition with the gap
   *  list), but "No nodes" alone says it. */
  function gapBadges(gaps) {
    var g = Array.isArray(gaps) ? gaps : [];
    if (g.indexOf('no-nodes') >= 0) return g.filter(function (x) { return x !== 'no-repeater' && x !== 'no-observer'; });
    return g.slice();
  }

  var _token = 0;     // the latest render; an older answer is dropped
  var _abort = null;  // the request in flight
  var _view = null;   // the drawn tab: {container, root, body, cmp, notices}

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

  /** Whether a layer has a density: not postnumre (owner, 2026-12-02;
   *  the server sends null for them). */
  function hasDensity(layer) { return layer !== 'postnummer'; }

  /** The repeaters that are not active (degraded or silent); 0 without an
   *  active count. */
  function inactiveRepeaters(r) {
    var a = r && r.activeRepeaters;
    if (a == null || !isFinite(Number(a))) return 0;
    return Math.max(0, (Number(r.repeaters) || 0) - Number(a));
  }

  /** A gap= value checked: 'repeater', 'observer' or '' (all areas). */
  function gapKey(g) { return GAP_KEYS.indexOf(g) >= 0 ? g : ''; }

  /** #1230: the list kind of a stat card's key, '' for a card without a
   *  list (density, hops, packets). */
  function cardKind(key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(LIST_TITLES, key) ? key : '';
  }

  /** The card= of a hash, checked: a list kind or ''. */
  function parseCard(hash) { return cardKind(hashQuery(hash).get('card')); }

  /** The hash params for an open list ('' : none, which removes card=). */
  function cardParams(kind) { return { card: cardKind(kind) }; }

  /** Whether row r is in the gap list `gap` ('' : every row is). */
  function inGap(r, gap) {
    var G = GAPS[gap];
    return !G || !!(r && Array.isArray(r.gaps) && r.gaps.indexOf(G.flag) >= 0);
  }

  /** How long ago `iso` was, seen from `refIso` (the pass), as "5 h" under
   *  two days, else "6 d"; '' for a time that does not parse or lies ahead. */
  function agoText(iso, refIso) {
    var t = Date.parse(iso), ref = refIso ? Date.parse(refIso) : Date.now();
    if (!isFinite(t) || !isFinite(ref) || ref < t) return '';
    var h = (ref - t) / 3600000;
    return h < 48 ? Math.max(1, Math.round(h)) + ' h' : Math.floor(h / 24) + ' d';
  }

  /** The stale-repeater hint (#1034): an area whose repeaters are all
   *  inactive (staleRepeaterLastSeen) still has repeaters, so it is not a
   *  gap; this says when one was last seen (nodes.last_seen, #1117 F7).
   *  '' without one. */
  function staleHint(r, refIso) {
    if (!r || !r.staleRepeaterLastSeen || !(Number(r.repeaters) > 0)) return '';
    var ago = agoText(r.staleRepeaterLastSeen, refIso);
    return ago ? plural(Number(r.repeaters), 'repeater', 'repeaters') + ', last seen ' + ago + ' ago' : '';
  }

  /** A recruiting link from dagi.gapLinks, or '' : an absolute http(s) URL
   *  or a path on this site, as the server accepts (#1034 M1); anything
   *  else (javascript:, //host, a non-string) is dropped. */
  function safeLink(u) {
    if (typeof u !== 'string') return '';
    u = u.trim();
    return /^https?:\/\/[^\s\/]\S*$/i.test(u) || /^\/(?![\/\\])\S*$/.test(u) ? u : '';
  }

  /** #1119: fill `el` with the population credit of `pop` (a response's
   *  population source): "Population: <credit>", the credit linked to the
   *  layer's first StatBank table (else the terms page), any further table
   *  linked by its id. Only absolute http(s) URLs become links. Hidden and
   *  empty without a credit; returns whether it shows. */
  function fillPopCredit(doc, el, pop) {
    el.textContent = '';
    var credit = pop && typeof pop.credit === 'string' ? pop.credit : '';
    el.hidden = !credit;
    if (!credit) return false;
    var abs = function (u) { u = safeLink(u); return /^https?:/i.test(u) ? u : ''; };
    var links = (Array.isArray(pop.tableLinks) ? pop.tableLinks : []).map(function (t) {
      return [String((t && t.id) || ''), abs(t && t.url)];
    }).filter(function (t) { return t[1]; });
    var link = function (text, href) {
      var a = make(doc, 'a', 'analytics-dagi-pop-link', text);
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
      return a;
    };
    el.appendChild(make(doc, 'span', '', 'Population: '));
    var first = links.length ? links[0][1] : abs(pop.termsUrl);
    el.appendChild(first ? link(credit, first) : make(doc, 'span', '', credit));
    links.slice(1).forEach(function (t) {
      el.appendChild(make(doc, 'span', '', ' · '));
      el.appendChild(link(t[0], t[1]));
    });
    return true;
  }

  /** A new credit paragraph for `pop`, null without a credit. */
  function popCredit(doc, pop) {
    var el = make(doc, 'p', 'analytics-dagi-pop-credit text-muted');
    return fillPopCredit(doc, el, pop) ? el : null;
  }

  /** The gap list's links: [[text, href]], only the configured ones. */
  function gapLinkList(links) {
    links = links || {};
    var out = [];
    var obs = safeLink(links.observerGuideUrl), hw = safeLink(links.hardwareUrl);
    if (obs) out.push(['Set up an observer', obs]);
    if (hw) out.push(['Recommended hardware', hw]);
    return out;
  }

  /** The count line of a gap list. */
  function gapCountText(n, total, layer, gap) {
    var G = GAPS[gap];
    if (!G) return '';
    if (!n) return 'No gaps: every ' + (LAYER_MANY[layer] ? layer : 'area') + ' has ' + G.a + ' ' + G.noun + '.';
    return fmtInt(n) + ' of ' + fmtInt(total) + ' ' + (LAYER_MANY[layer] || 'areas') + ' have no ' + G.noun + '.';
  }

  /** The note on observers without a position (#1034, owner Q10): they
   *  count in no area, so an area can show "No observer" while one runs
   *  there. '' when there are none. */
  function unpositionedText(n) {
    n = Number(n) || 0;
    if (!(n > 0)) return '';
    return (n === 1 ? '1 observer has' : fmtInt(n) + ' observers have') + ' no position, so ' + (n === 1 ? 'it counts' : 'they count') +
      ' in no area: an area can show No observer while one runs there.';
  }

  /** Repeater (or observer) density: per 100 km², two decimals, '—' for
   *  none. The one convention for the overview, the table and the legend. */
  function fmtDensity(v) { return fmtDec(v, 2); }

  /** The density tooltip: how it is computed, with the area's numbers. */
  function densityTitle(r) {
    r = r || {};
    // Keyed on the area, not on a missing value: only Christiansø is
    // outside the kommune division (decision 5). Any other area without a
    // density gets the neutral text.
    if (r.outsideKommune) {
      return 'Christiansø is outside the kommune division (0.35 km²): no density, and it sorts last. ' + DENSITY_HOW;
    }
    if (r.repeatersPer100Km2 == null) return 'No density for this area: it has no DAGI land area. It sorts last. ' + DENSITY_HOW;
    var units = (Number(r.areaKm2) || 0) / 100;
    var off = inactiveRepeaters(r);
    return DENSITY_HOW + ' Here: ' + plural(Number(r.activeRepeaters) || 0, 'active repeater', 'active repeaters') + ' ÷ ' + units.toFixed(2) +
      ' (' + fmtInt(Math.round(Number(r.areaKm2) || 0)) + ' km²) = ' + fmtDensity(r.repeatersPer100Km2) +
      (off > 0 ? ' (' + fmtInt(off) + ' inactive not counted)' : '') + '. Sorted on the unrounded value.';
  }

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
      ['repeaters', fmtInt(r.repeaters), 'Repeaters', inactiveRepeaters(r) > 0 ? fmtInt(inactiveRepeaters(r)) + ' inactive' : ''],
      ['rooms', fmtInt(r.rooms), 'Rooms', ''],
      ['companions', fmtInt(r.companions), 'Companions', ''],
      ['sensors', fmtInt(r.sensors), 'Sensors', ''],
    ];
    if (r.otherRoles > 0) cards.push(['other', fmtInt(r.otherRoles), 'Other roles', '']);
    cards.push(
      ['active', fmtInt(r.active), 'Active', ''],
      ['quiet', fmtInt(quiet), 'Quiet', fmtInt(r.degraded) + ' degraded · ' + fmtInt(r.silent) + ' silent'],
      ['new', fmtInt(r.new7d), 'New (7 days)', ''],
      ['observers', fmtInt(r.observers), 'Observers', 'heard something, 24 h']
    );
    if (hasDensity(resp.layer)) cards.push(['density', fmtDensity(r.repeatersPer100Km2), 'Repeaters / 100 km²', '', densityTitle(r)]);
    cards.push(
      ['hops-heard', fmtDec(r.avgHopsHeard, 1), 'Avg hops, heard', 'packets heard here'],
      ['hops-relayed', fmtDec(r.avgHopsRelayed, 1), 'Avg hops, relayed', 'packets relayed here'],
      ['heard', fmtInt(r.heard), 'Packets heard (24 h)', heardH == null ? '' : fmtDec(heardH, 1) + ' per hour'],
      ['relayed', fmtInt(r.relayed), 'Packets relayed (24 h)', relayedH == null ? '' : fmtDec(relayedH, 1) + ' per hour']
    );
    return cards;
  }

  /** The national notes under the card. airtime: the drawn overview has the
   *  seen relay airtime list (#1916). The overview and the comparison table
   *  both write these notes, and only the overview's answer has the list, so
   *  the caller passes what is known; left out, resp's own relayAirtime. */
  function notices(resp, airtime) {
    var out = [];
    var t = (resp && resp.totals) || {};
    if (t.unpositioned > 0) {
      out.push((t.unpositioned === 1 ? '1 node has' : fmtInt(t.unpositioned) + ' nodes have') + ' no position, so no area includes ' + (t.unpositioned === 1 ? 'it' : 'them') + '.');
    }
    if (t.outsideDenmark > 0) {
      out.push(plural(t.outsideDenmark, 'node is', 'nodes are') + ' outside Denmark (abroad or at sea) and in no area.');
    }
    if (resp && resp.partialWindow) {
      // #1916: and the airtime list, a share of a full 24 h, is too low.
      out.push('The server holds ' + fmtDec(resp.coveredHours, 1) + ' h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours' +
        ((airtime === undefined ? !!resp.relayAirtime : airtime === true) ? ', and the seen relay airtime list is too low until 24 h are loaded.' : '.'));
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

  /** The card grid; a count card is a button (#1230), put in
   *  parts.buttons by its kind and the grid in parts.grid when `parts` is
   *  given. */
  function buildCards(doc, resp, parts) {
    var grid = make(doc, 'div', 'stats-grid analytics-dagi-stats');
    if (parts) parts.grid = grid;
    fillCards(doc, grid, resp, parts);
    return grid;
  }

  /** (Re)draws the cards of resp into `grid` (#1231 review F3: a list from
   *  a newer pass redraws them in place). */
  function fillCards(doc, grid, resp, parts) {
    grid.textContent = '';
    statCards(resp).forEach(function (c) {
      var kind = cardKind(c[0]);
      var card = make(doc, kind ? 'button' : 'div', kind ? 'stat-card analytics-dagi-stat-button' : 'stat-card');
      if (kind) {
        card.type = 'button';
        card.setAttribute('aria-pressed', 'false');
        if (parts) parts.buttons[kind] = card;
      }
      card.setAttribute('data-stat', c[0]);
      if (c[4]) card.setAttribute('title', c[4]);
      card.appendChild(make(doc, 'div', 'stat-value', c[1]));
      card.appendChild(make(doc, 'div', 'stat-label', c[2]));
      if (c[3]) card.appendChild(make(doc, 'div', 'stat-detail', c[3]));
      grid.appendChild(card);
    });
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

  function buildBusiest(doc, list, pending) {
    var box = make(doc, 'div', 'analytics-dagi-busiest');
    box.appendChild(make(doc, 'h4', '', BUSIEST_TITLE));
    box.appendChild(make(doc, 'p', 'text-muted analytics-dagi-busiest-note', BUSIEST_NOTE));
    if (!list || !list.length) {
      box.appendChild(make(doc, 'p', 'text-muted analytics-dagi-busiest-empty', pending ? BUSIEST_PENDING : NO_BUSIEST));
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
      li.appendChild(make(doc, 'span', 'analytics-dagi-busiest-count', fmtInt(r.passedOn) + ' passed on'));
      ol.appendChild(li);
    });
    box.appendChild(ol);
    return box;
  }

  /** #1829 M2: the mark of a repeater seen relaying by fewer than three
   *  observers ('' from three on). */
  function observerMark(n) {
    n = Number(n);
    return n === 1 ? 'mostly seen by one observer' : n === 2 ? 'seen by two observers' : '';
  }

  /** #2115: a row's observer count; '—' when the answer carries none (no
   *  observer it may show saw the repeater relay). */
  function observerCountText(n) { return n == null ? '—' : fmtInt(n); }

  /** A share of 24 h as minutes per day (1 % is 14.4 minutes). */
  function airtimeMinutesText(pct) { return fmtDec(Number(pct) * 14.4, 1) + ' min/day'; }

  /** Seen airtime, a lower bound: the Busiest Repeaters format ("≥1.1%"). */
  function seenPctText(pct) {
    var B = window.BusiestRepeaters;
    var a = B && B.airtime(Number(pct));
    return a ? a.text : '≥' + fmtDec(pct, 1) + '%';
  }

  /** A repeater-observer's own figure: everything it transmits, over the
   *  hours its counter covers (24 h, or since a restart). */
  function reportedText(pct, hours) {
    var oa = window.ObserverAirtime;
    var shown = oa ? oa.format(Number(pct)) : fmtDec(pct, 1) + '%';
    var h = Number(hours) >= 23.5 ? '24' : fmtDec(hours, 1);
    return 'Reported by the node: ' + shown + ' of the last ' + h + ' h, all it sends, not only relaying';
  }

  /** #1829 M2: the "Seen relay airtime, at least" section from the
   *  overview's relayAirtime; null without one (another layer, an older
   *  server). state ({expanded}) is the area's: "Show all" sets it, and a
   *  redraw of the same area draws it open again; state.toggle is the
   *  button. Every row is drawn once; the toggle hides or shows those past
   *  AIRTIME_TOP (no rebuild, no request). partial: the server holds less
   *  than 24 h, so the figures are too low (#1916, said, not scaled). */
  function buildRelayAirtime(doc, block, state, partial) {
    if (!block || !Array.isArray(block.repeaters)) return null;
    state = state || { expanded: false };
    var sec = make(doc, 'section', 'analytics-dagi-airtime');
    sec.id = AIRTIME_ID;
    sec.setAttribute('aria-labelledby', AIRTIME_ID + '-title');
    var title = make(doc, 'h4', 'analytics-dagi-airtime-title', AIRTIME_TITLE);
    title.id = AIRTIME_ID + '-title';
    sec.appendChild(title);
    var min = fmtDec(Number(block.minPct) > 0 ? block.minPct : 0.5, 1);
    var hours = Number(block.windowHours) > 0 ? Number(block.windowHours) : 24;
    sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-airtime-lead',
      'The share of the last ' + hours + ' h each repeater spent relaying packets an observer heard, from ' + min + '% up.'));
    sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-airtime-note', AIRTIME_NOTE));
    var B = window.BusiestRepeaters;
    if (partial && B) sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-airtime-partial', B.PARTIAL_AIRTIME_TEXT));
    var list = block.repeaters;
    if (!list.length) {
      sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-airtime-empty', 'No repeater here was seen using ' + min + '% or more of the last ' + hours + ' h relaying.'));
      return sec;
    }
    var wrap = make(doc, 'div', 'analytics-dagi-airtime-wrap');
    var table = make(doc, 'table', 'analytics-dagi-airtime-table');
    var thead = make(doc, 'thead');
    var hr = make(doc, 'tr');
    ['Repeater', 'Seen airtime', 'Observers'].forEach(function (t) {
      var th = make(doc, 'th', '', t);
      th.setAttribute('scope', 'col');
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);
    var tbody = make(doc, 'tbody');
    tbody.id = AIRTIME_ID + '-rows';
    var rows = list.map(function (r) {
      r = r || {};
      var tr = make(doc, 'tr', 'analytics-dagi-airtime-row');
      var name = make(doc, 'td');
      var a = make(doc, 'a', 'analytics-dagi-airtime-name', r.name || String(r.publicKey || '').slice(0, 8));
      a.href = '#/nodes/' + encodeURIComponent(String(r.publicKey || ''));
      name.appendChild(a);
      tr.appendChild(name);
      var seen = make(doc, 'td', 'analytics-dagi-airtime-seen');
      seen.appendChild(make(doc, 'span', 'analytics-dagi-airtime-pct', seenPctText(r.seenAirtimePct)));
      seen.appendChild(make(doc, 'span', 'analytics-dagi-airtime-min', airtimeMinutesText(r.seenAirtimePct)));
      if (r.reportedTxAirtimePct != null) seen.appendChild(make(doc, 'span', 'analytics-dagi-airtime-reported', reportedText(r.reportedTxAirtimePct, r.reportedHours)));
      tr.appendChild(seen);
      var obs = make(doc, 'td', 'analytics-dagi-airtime-observers');
      obs.appendChild(make(doc, 'span', 'analytics-dagi-airtime-obs', observerCountText(r.observers)));
      var mark = observerMark(r.observers);
      if (mark) obs.appendChild(make(doc, 'span', 'analytics-dagi-airtime-mark', mark));
      tr.appendChild(obs);
      tbody.appendChild(tr);
      return tr;
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    sec.appendChild(wrap);
    var btn = null;
    function apply() {
      rows.forEach(function (tr, i) { tr.hidden = !state.expanded && i >= AIRTIME_TOP; });
      if (!btn) return;
      btn.textContent = state.expanded ? 'Show fewer' : 'Show all ' + fmtInt(list.length) + ' repeaters';
      btn.setAttribute('aria-expanded', state.expanded ? 'true' : 'false');
    }
    if (list.length > AIRTIME_TOP) {
      btn = make(doc, 'button', 'analytics-dagi-airtime-toggle');
      btn.type = 'button';
      btn.setAttribute('aria-controls', tbody.id);
      btn.addEventListener('click', function () {
        state.expanded = !state.expanded;
        apply();
      });
      sec.appendChild(btn);
    }
    state.toggle = btn;
    apply();
    return sec;
  }

  /** #1042 M3: the area's 7-day Network Digest (Tools), by the filter's
   *  param and code (a street-postcode group's key), so the digest opens
   *  on the same area; null without an entry. */
  function digestLink(doc, entry) {
    if (!entry || !entry.param || entry.code == null) return null;
    var a = make(doc, 'a', 'analytics-dagi-digest-link', 'Digest for this area →');
    a.href = '#/tools/network-digest?window=7d&' + encodeURIComponent(entry.param) + '=' + encodeURIComponent(String(entry.code));
    return a;
  }

  // #1844: the layers whose areas hold badges, by the filter's param.
  var BADGE_PARAMS = ['dkregion', 'landsdel', 'kommune'];

  /** #1834: the repeaters with a badge in the area (Tools › Badges).
   *  #1844: exactly this area, by the entry's param and code (never its
   *  name); null for a layer that never holds a badge (postnummer: the
   *  link could only lead to an empty page), without a code, or unless the
   *  client config says the badges are on (#1951: not yet known is not on;
   *  mountConfigLinks calls this once the config has settled). */
  function badgesLink(doc, entry) {
    if (!entry || BADGE_PARAMS.indexOf(entry.param) < 0 || entry.code == null || entry.code === '' || window.MC_NODE_BADGES !== true) return null;
    var a = make(doc, 'a', 'analytics-dagi-badges-link', 'Badges in this area →');
    a.href = '#/tools/badges?area=' + entry.param + ':' + encodeURIComponent(String(entry.code));
    a.setAttribute('data-testid', 'analytics-dagi-badges-link');
    return a;
  }

  /** #1806 part B: the kommune's news on MeshView Wire; null unless the
   *  Wire is on and the entry is a kommune (the Wire filters by kommune). */
  function wireLink(doc, entry) {
    if (window.MC_WIRE_ENABLED !== true || !entry || entry.param !== 'kommune' ||
        !/^\d{4}$/.test(String(entry.code)) || !entry.name) return null;
    var a = make(doc, 'a', 'analytics-dagi-wire-link', 'News from ' + String(entry.name) + ' →');
    a.href = '#/wire?kommune=' + String(entry.code);
    a.setAttribute('data-testid', 'analytics-dagi-wire-link');
    return a;
  }

  /** #1943, #1951: the badges and Wire links go into the drawn card's head
   *  once the client config has settled: in this task when it already has,
   *  else when it arrives (the head of a card that has left the page gets
   *  nothing). mountConfigAction (roles.js) adds each at most once. */
  function mountConfigLinks(doc, head, entry) {
    if (!head || typeof window.mountConfigAction !== 'function') return;
    window.mountConfigAction(head, 'analytics-dagi-badges-link', function () { return badgesLink(doc, entry); }).catch(function () {});
    window.mountConfigAction(head, 'analytics-dagi-wire-link', function () { return wireLink(doc, entry); }).catch(function () {});
  }

  /** #1230: one row of a card's list: the name linked to the node (an
   *  observer row: to the observer), and what the list is about. */
  function listRow(doc, kind, r, refIso) {
    var li = make(doc, 'li', 'analytics-dagi-list-row');
    var pk = String(r.publicKey || '');
    var obs = kind === 'observers' && r.observerId;
    var a = make(doc, 'a', 'analytics-dagi-list-name', String(r.name || r.observerName || pk.slice(0, 8)));
    a.href = obs ? '#/observers/' + encodeURIComponent(String(r.observerId)) : '#/nodes/' + encodeURIComponent(pk);
    li.appendChild(a);
    var parts = [];
    if (kind === 'quiet' && r.state) parts.push(String(r.state));
    else if (kind !== 'observers' && r.role) parts.push(String(r.role).replace(/_/g, ' '));
    // #1231 review F6: lastSeen is nodes.last_seen (the pass has no other
    // heard time), so it says "last seen".
    var ago = agoText(kind === 'observers' ? r.lastObservation : r.lastSeen, refIso);
    if (ago) parts.push((kind === 'observers' ? 'observed ' : 'last seen ') + ago + ' ago');
    li.appendChild(make(doc, 'span', 'analytics-dagi-list-detail', parts.join(' · ')));
    return li;
  }

  /** The list box: heading, back button, and `fill` (rows or a message). */
  function listBox(doc, title, onBack) {
    var box = make(doc, 'div', 'analytics-dagi-list');
    var head = make(doc, 'div', 'analytics-dagi-list-head');
    head.appendChild(make(doc, 'h4', 'analytics-dagi-list-title', title));
    var back = make(doc, 'button', 'analytics-dagi-list-back', LIST_BACK);
    back.type = 'button';
    back.addEventListener('click', onBack);
    head.appendChild(back);
    box.appendChild(head);
    return box;
  }

  /** #1231 review F4: brings an opened list into view (on a phone it sits
   *  below the sparklines), by the least scroll. */
  function revealList(node) {
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
  }

  /** #1230: the card lists of one drawn overview. o: doc, fetch, resp,
   *  areaName, parts ({buttons, panel, grid}), getHash, setHash, urlState,
   *  onPass (a newer pass's generatedAt, optional). The panel holds the
   *  busiest box or the open list.
   *  #1231 review F3: a list request carries the card's generatedAt; a
   *  stale answer (another pass) brings that pass's card, and the count
   *  cards are redrawn from it with the list, so a card number and its
   *  list are always from one pass. */
  function makeCardLists(o) {
    var doc = o.doc, panel = o.parts.panel, busiest = panel.firstChild;
    var buttons = o.parts.buttons;
    var cardResp = o.resp; // what the cards show now
    var lists = { kind: '', token: 0, abort: null };
    function mark() {
      Object.keys(buttons).forEach(function (k) {
        buttons[k].setAttribute('aria-pressed', k === lists.kind ? 'true' : 'false');
        buttons[k].classList.toggle('selected', k === lists.kind);
      });
    }
    function writeHash() {
      var h = o.getHash();
      var next = o.urlState.updateHashParams(cardParams(lists.kind), h);
      if (next !== h) o.setHash(next);
    }
    function cancel() {
      lists.token++;
      if (lists.abort) { try { lists.abort.abort(); } catch (e) { /* done */ } }
      lists.abort = null;
    }
    function put(node) {
      panel.textContent = '';
      panel.appendChild(node);
    }
    lists.close = function (write) {
      cancel();
      lists.kind = '';
      put(busiest);
      mark();
      if (write) writeHash();
    };
    function back() { lists.close(true); }
    /** Redraws the count cards from a stale answer's card (its pass). */
    function refreshCards(data) {
      var c = data.card;
      var focused = doc.activeElement && doc.activeElement === buttons[lists.kind];
      cardResp = Object.assign({}, cardResp, { row: c.row, coveredHours: c.coveredHours, generatedAt: data.generatedAt });
      buttons = {};
      fillCards(doc, o.parts.grid, cardResp, { buttons: buttons });
      bind();
      mark();
      if (focused && buttons[lists.kind]) {
        try { buttons[lists.kind].focus({ preventScroll: true }); } catch (e) { /* old browser */ }
      }
      if (o.onPass) o.onPass(data.generatedAt);
    }
    /** Opens kind's list; `write` puts card= in the hash, `scroll` brings
     *  the list into view (a tap, or the first load of a card= link). */
    lists.open = function (kind, write, scroll) {
      cancel();
      lists.kind = kind;
      mark();
      if (write) writeHash();
      var title = LIST_TITLES[kind] + ': ' + o.areaName;
      var box = listBox(doc, title, back);
      box.appendChild(make(doc, 'p', 'text-muted', 'Loading…'));
      put(box);
      if (scroll) revealList(box);
      var my = lists.token;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      lists.abort = ctrl;
      var row = cardResp.row || {};
      var url = LIST_API + '?layer=' + encodeURIComponent(String(cardResp.layer || '')) + '&key=' + encodeURIComponent(String(row.code || '')) +
        '&kind=' + encodeURIComponent(kind) + '&generatedAt=' + encodeURIComponent(String(cardResp.generatedAt || ''));
      return o.fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
        .then(function (data) {
          if (my !== lists.token) return;
          lists.abort = null;
          var updated = !!(data.stale && data.card && data.card.row);
          if (updated) refreshCards(data);
          var rows = Array.isArray(data.rows) ? data.rows : [];
          var total = Number(data.total) || 0;
          var full = listBox(doc, title + ' (' + fmtInt(total) + ')', back);
          if (!rows.length) full.appendChild(make(doc, 'p', 'text-muted', 'None in the last pass.'));
          else {
            var ol = make(doc, 'ol', 'analytics-dagi-list-rows');
            rows.forEach(function (r) { ol.appendChild(listRow(doc, kind, r || {}, data.generatedAt)); });
            full.appendChild(ol);
          }
          if (data.truncated) full.appendChild(make(doc, 'p', 'text-muted analytics-dagi-list-more', 'Showing the first ' + fmtInt(rows.length) + ' of ' + fmtInt(total) + ', by name.'));
          if (updated) full.appendChild(make(doc, 'p', 'text-muted analytics-dagi-list-updated', LIST_UPDATED));
          put(full);
          if (scroll) revealList(full);
        }, function () {
          if (my !== lists.token) return;
          lists.abort = null;
          var failed = listBox(doc, title, back);
          failed.appendChild(make(doc, 'p', 'text-muted analytics-dagi-error', LIST_FAILED));
          put(failed);
          if (scroll) revealList(failed);
        });
    };
    lists.toggle = function (kind) {
      if (kind === lists.kind) lists.close(true);
      else lists.open(kind, true, true);
    };
    lists.stop = cancel;
    function bind() {
      Object.keys(buttons).forEach(function (k) {
        buttons[k].addEventListener('click', function () { lists.toggle(k); });
      });
    }
    bind();
    return lists;
  }

  function buildOverview(doc, entry, resp, parts) {
    var card = make(doc, 'section', 'analytics-dagi-card');
    card.setAttribute('aria-label', 'Area overview');
    var head = make(doc, 'div', 'analytics-dagi-head');
    head.appendChild(make(doc, 'h3', 'analytics-dagi-title', (entry && entry.label) || (resp.row && resp.row.name) || ''));
    head.appendChild(make(doc, 'div', 'analytics-dagi-meta text-muted', areaMeta(entry, resp)));
    var digest = digestLink(doc, entry);
    if (digest) head.appendChild(digest);
    card.appendChild(head);
    if (parts) parts.head = head;
    card.appendChild(buildCards(doc, resp, parts));
    var sparks = make(doc, 'div', 'analytics-dagi-sparks');
    sparks.appendChild(buildSpark(doc, 'Packets heard per hour', resp.heardPerHour || [], 'heard'));
    sparks.appendChild(buildSpark(doc, 'Packets relayed per hour', resp.relayedPerHour || [], 'relayed'));
    card.appendChild(sparks);
    // #1230: the panel holds the repeater lists or a card's list (#1829:
    // the passed-on list and the seen relay airtime, one node, so a card
    // list and its back button keep the airtime list as it was).
    var panel = make(doc, 'div', 'analytics-dagi-panel');
    panel.setAttribute('aria-live', 'polite');
    var rankings = make(doc, 'div', 'analytics-dagi-rankings');
    rankings.appendChild(buildBusiest(doc, resp.busiestRepeaters, resp.busiestPending === true));
    var airtime = buildRelayAirtime(doc, resp.relayAirtime, parts && parts.airtime, resp.partialWindow === true);
    if (airtime) rankings.appendChild(airtime);
    panel.appendChild(rankings);
    card.appendChild(panel);
    if (parts) parts.panel = panel;
    // #1037 M1: the power block (analytics-dagi-power.js), from the same
    // answer; absent with station details off.
    var P = window.AnalyticsDagiPower;
    var power = P && P.powerBlock(doc, resp.power);
    if (power) card.appendChild(power);
    return card;
  }

  /* ---------- the comparison (M2) ---------- */

  function nameOf(r) { return String(r && r.name != null ? r.name : ''); }

  // The sortable metrics: key (the row field, also sort=), header, the
  // phone select's label. Numbers sort high first, names A→Å. `name` is
  // first: a row's first cell holds its name button (buildRow, fillRow).
  // The phone list's cell labels in style.css repeat `label`.
  var METRICS = [
    { key: 'name', label: 'Area', option: 'Name' },
    { key: 'nodes', label: 'Nodes', option: 'Nodes' },
    { key: 'repeaters', label: 'Repeaters', option: 'Repeaters' },
    { key: 'repeatersPer100Km2', label: 'Rep. / 100 km²', option: 'Repeaters / 100 km²' },
    { key: 'active', label: 'Active', option: 'Active nodes' },
    { key: 'observers', label: 'Observers', option: 'Observers' },
    { key: 'heard', label: 'Heard', option: 'Packets heard (24 h)' },
    { key: 'relayed', label: 'Relayed', option: 'Packets relayed (24 h)' },
    { key: 'avgHopsHeard', label: 'Hops', option: 'Avg hops, heard' },
    // #1119: on every layer, with or without a gap.
    { key: 'population', label: 'Population', option: 'Population' },
    // #1034 M2: shown with their gap filter only; asc sorts low first (the
    // nearest first). The repeater distance counts repeaters of any status
    // (owner Q1; #1117 F9), which its label says.
    { key: 'nearestRepeaterKm', label: 'Nearest rep., any status (km)', option: 'Nearest repeater, any status (km)', gap: 'repeater', asc: true,
      title: 'From the area\'s border to the nearest repeater of any status: an inactive one counts.' },
    { key: 'nearestObserverKm', label: 'Nearest obs. (km)', option: 'Nearest observer (km)', gap: 'observer', asc: true },
  ];
  var METRIC_KEYS = METRICS.map(function (m) { return m.key; });

  function metricOf(key) {
    for (var i = 0; i < METRICS.length; i++) if (METRICS[i].key === key) return METRICS[i];
    return null;
  }

  /** The default sort of a gap list (name without one). */
  function defaultSort(gap) { return GAPS[gap] ? GAPS[gap].sort : DEFAULT_SORT; }

  /** A sort `layer` and `gap` can show: an unknown key, or a gap column
   *  without its gap, falls back to the gap's default; the density to the
   *  repeater count on a layer without one (layerSort). */
  function sortFor(layer, gap, key) {
    var m = metricOf(key);
    if (!m || (m.gap && (!GAPS[gap] || (m.gap !== true && m.gap !== gap)))) key = defaultSort(gap);
    return layerSort(layer, key);
  }

  function cellText(r, key) {
    if (key === DENSITY_KEY) return fmtDensity(r[key]);
    if (key === 'repeaters') {
      var off = inactiveRepeaters(r);
      return fmtInt(r[key]) + (off > 0 ? ' (' + fmtInt(off) + ' inactive)' : '');
    }
    if (key === 'avgHopsHeard') return fmtDec(r[key], 1);
    if (key === 'population') return r[key] == null || !isFinite(Number(r[key])) ? '—' : fmtInt(r[key]);
    if (key === 'nearestRepeaterKm' || key === 'nearestObserverKm') return fmtDec(r[key], 1);
    return fmtInt(r[key]);
  }

  /** Each row's place in name order (Danish collation, then code). */
  function nameRanks(rows, compareNames) {
    var keys = rows.map(function (r, i) { return { i: i, name: nameOf(r), norm: nameOf(r).toLowerCase(), code: String(r.code) }; });
    keys.sort(function (a, b) { return compareNames(a, b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0); });
    var rank = new Array(rows.length);
    keys.forEach(function (k, n) { rank[k.i] = n; });
    return rank;
  }

  /** The row indexes in `key` order: numbers high first on the unrounded
   *  value (low first for an asc metric: the nearest distance), a missing
   *  value (Christiansø's density) last, ties by name (Danish collation)
   *  and code; names A→Å. ranks: nameRanks(), cached per layer by the
   *  caller. */
  function sortOrder(rows, key, compareNames, ranks) {
    ranks = ranks || nameRanks(rows, compareNames);
    var idx = rows.map(function (_, i) { return i; });
    if (key === 'name') return idx.sort(function (a, b) { return ranks[a] - ranks[b]; });
    var asc = !!(metricOf(key) && metricOf(key).asc);
    var vals = rows.map(function (r) {
      var v = r[key];
      return v == null || v === '' || !isFinite(Number(v)) ? null : Number(v);
    });
    return idx.sort(function (a, b) {
      var va = vals[a], vb = vals[b];
      if (va !== vb) {
        if (va == null) return 1;
        if (vb == null) return -1;
        return asc ? va - vb : vb - va;
      }
      return ranks[a] - ranks[b];
    });
  }

  function hashQuery(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    return new URLSearchParams(q >= 0 ? h.slice(q + 1) : '');
  }

  /** A sort `layer` can show: the density falls back to the repeater
   *  count on a layer without one (postnumre). */
  function layerSort(layer, sort) {
    return sort === DENSITY_KEY && !hasDensity(layer) ? 'repeaters' : sort;
  }

  /** The comparison's layer, gap and sort from the hash, checked; the
   *  layer defaults to one finer than the selected entry's (kommune
   *  without one), the sort to the gap's default. */
  function parseView(hash, entry) {
    var p = hashQuery(hash);
    var layer = p.get('layer');
    var dflt = entry && FINER[entry.layer] ? FINER[entry.layer] : DEFAULT_LAYER;
    layer = LAYERS.indexOf(layer) >= 0 ? layer : dflt;
    var gap = gapKey(p.get('gap'));
    return {
      layer: layer,
      sort: sortFor(layer, gap, p.get('sort')),
      map: p.get('map') === '1',
      gap: gap,
      view: viewKey(p.get('view')), // #1036 M1
    };
  }

  /** #1036 M1: the view below the overview: 'links' or the comparison (''). */
  function viewKey(v) { return v === 'links' ? 'links' : ''; }

  /** The hash param of a view switch: the comparison writes none. */
  function viewSwitchParams(v) { return { view: viewKey(v) }; }

  /** The hash params for a view (URLState.updateHashParams); the default
   *  sort (of the gap) and no gap are left out. The layer is always
   *  written: it was chosen. */
  function viewParams(v) {
    var out = { layer: v.layer, sort: v.sort === defaultSort(v.gap) ? '' : v.sort };
    if (v.map != null) out.map = v.map ? '1' : '';
    if (v.gap != null) out.gap = gapKey(v.gap);
    return out;
  }

  /** The hash of the gap list `gap` on `layer` (#1034 M3, the Home card's
   *  link): the tab, the layer and the gap, the gap's default sort left
   *  out (viewParams). parseView reads it back as that view. */
  function gapViewHash(layer, gap) {
    var p = viewParams({ layer: layer, sort: defaultSort(gap), gap: gap });
    var q = 'tab=dagi-areas&layer=' + encodeURIComponent(p.layer);
    if (p.gap) q += '&gap=' + encodeURIComponent(p.gap);
    return '#/analytics?' + q;
  }

  /* ---------- the map (M3) ---------- */

  /** The metric the map colours by: the sort, or repeater density for the
   *  name sort (a name has no colour); on a layer without a density
   *  (postnumre) the repeater count instead. */
  function mapMetric(sort, layer) {
    return layerSort(layer, sort && sort !== 'name' && METRIC_KEYS.indexOf(sort) >= 0 ? sort : DENSITY_KEY);
  }

  /** What the map colours (#1034 M2): with a gap filter, the gap areas
   *  (1) against the rest (0) in the gap mode; else mapMetric's metric.
   *  {key, valueOf, fmt, mode, title}. */
  function mapSpec(sort, layer, gap) {
    var G = GAPS[gap];
    if (G) {
      return { key: null, mode: { gap: true }, title: 'Colour: ' + G.option + ' (the gap list)',
        valueOf: function (r) { return inGap(r, gap) ? 1 : 0; },
        fmt: function (v) { return v ? G.option : 'Has ' + G.a + ' ' + G.noun; } };
    }
    var key = mapMetric(sort, layer);
    return { key: key, mode: null, title: 'Colour: ' + metricOption(key) + ' (quantile classes)',
      valueOf: function (r) { return r[key]; }, fmt: metricFormat(key) };
  }

  /** A value of `key` in the comparison's own format. */
  function metricFormat(key) {
    return function (v) {
      var r = {};
      r[key] = v;
      return cellText(r, key);
    };
  }

  function metricOption(key) {
    for (var i = 0; i < METRICS.length; i++) if (METRICS[i].key === key) return METRICS[i].option;
    return key;
  }

  function cssVar(name) {
    try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); } catch (e) { return ''; }
  }

  /** The browser's map: Leaflet in `el` with the node maps' tiles, and the
   *  choropleth on it. Tests pass their own (deps.makeMap). */
  function defaultMakeMap(o) {
    var map = window.L.map(o.el, { zoomControl: true, scrollWheelZoom: false, zoomSnap: 0.25 });
    if (window._applyTilesToNodeMap) window._applyTilesToNodeMap(map);
    var choro = window.DagiChoropleth.create({
      L: window.L, map: map, doc: document, fetchJson: o.fetchJson, decode: o.decode,
      readVar: cssVar, escape: window.escapeHtml, onPick: o.onPick,
    });
    return { map: map, choro: choro };
  }

  /** The label of a row's name cell: the DAGI filter's own label for the
   *  area (DagiFilter.labelFor, one rule for the trigger, the sheet and
   *  this table), else the name. */
  function rowLabel(dagi, param, r) {
    return (dagi && dagi.labelFor && dagi.labelFor(param, r.code)) || nameOf(r);
  }

  /** Whether an area can be picked here: not with the viewer's control
   *  turned off (DagiFilter.controlShown, #740 M3d). */
  function pickable(dagi) {
    return !(dagi && typeof dagi.controlShown === 'function' && !dagi.controlShown());
  }

  /** `node`'s top on screen in px, or null (no layout). */
  function topOf(node) {
    if (!node || !node.getBoundingClientRect) return null;
    var t = node.getBoundingClientRect().top;
    return typeof t === 'number' && isFinite(t) ? t : null;
  }

  /** Bring `node` (the overview card) into view when it is not: a row tap
   *  on a phone picks an area whose overview is drawn far above the list.
   *  Smooth unless the user asks for reduced motion; focus moves to its
   *  heading without a second scroll, so a keyboard or screen-reader user
   *  lands there too. */
  function revealNode(node, win) {
    if (!node || !node.scrollIntoView) return false;
    win = win || (typeof window !== 'undefined' ? window : null);
    if (node.getBoundingClientRect && win && win.innerHeight) {
      var r = node.getBoundingClientRect();
      if (r.top >= 0 && r.top < win.innerHeight * 0.5) return false; // its top is in view
    }
    var reduce = false;
    try { reduce = !!(win && win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { /* no media queries */ }
    node.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
    var h = node.querySelector && node.querySelector('.analytics-dagi-title');
    if (h && h.focus) {
      h.setAttribute('tabindex', '-1');
      try { h.focus({ preventScroll: true }); } catch (e) { /* old browser */ }
    }
    return true;
  }

  /** The element (or an ancestor up to `stop`) that carries data-code. */
  function rowOf(el, stop) {
    for (var n = el; n && n !== stop; n = n.parentNode) {
      if (n.getAttribute && n.getAttribute('data-code') != null) return n;
    }
    return null;
  }

  // Perf (AGENTS.md rule 0): `name` times the JavaScript part (building or
  // moving the rows); `name:frame` runs to the next painted frame (a task
  // queued from requestAnimationFrame runs after that frame's style,
  // layout and paint), so it covers the browser's work for the new rows
  // too. The E2E budgets are on the :frame measure.
  function perfNow() {
    try { return typeof performance !== 'undefined' && performance.now ? performance.now() : null; } catch (e) { return null; }
  }
  function perfMeasure(name, t0) {
    if (t0 == null) return;
    try { performance.measure(name, { start: t0 }); } catch (e) { /* no User Timing L3 */ }
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(function () {
      setTimeout(function () {
        try { performance.measure(name + ':frame', { start: t0 }); } catch (e) { /* no User Timing L3 */ }
      }, 0);
    });
  }

  function locationHash() { return String((window.location && window.location.hash) || ''); }

  /** The comparison section: built once per drawn tab; its rows once per
   *  layer. ctx: {doc, dagi, fetch, getHash, setHash}. */
  function makeComparison(ctx) {
    var doc = ctx.doc;
    var cmp = { layer: null, sort: DEFAULT_SORT, rows: [], trs: [], ranks: null, param: '', token: 0, abort: null, selected: '',
      mapOn: false, mapObj: null, mapToken: 0, gap: '', totals: null, population: null };
    var sec = make(doc, 'section', 'analytics-dagi-compare');
    sec.setAttribute('aria-label', 'Compare areas');
    var bar = make(doc, 'div', 'analytics-dagi-compare-bar');
    bar.appendChild(make(doc, 'span', 'analytics-dagi-compare-label', 'Compare'));
    var group = make(doc, 'div', 'analytics-dagi-layers');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Layer to compare');
    var layerBtns = LAYERS.map(function (l) {
      var b = make(doc, 'button', 'analytics-dagi-layer', LAYER_LABELS[l]);
      b.type = 'button';
      b.setAttribute('data-layer', l);
      b.addEventListener('click', function () { cmp.show(l, cmp.sort, true); });
      group.appendChild(b);
      return b;
    });
    bar.appendChild(group);
    var selWrap = make(doc, 'label', 'analytics-dagi-sort-select');
    selWrap.appendChild(make(doc, 'span', '', 'Sort'));
    var select = make(doc, 'select');
    var sortOpts = {};
    METRICS.forEach(function (m) {
      var o = make(doc, 'option', '', m.option);
      o.value = m.key;
      sortOpts[m.key] = o;
      select.appendChild(o);
    });
    select.addEventListener('change', function () { cmp.sortBy(select.value, true); });
    selWrap.appendChild(select);
    bar.appendChild(selWrap);
    // #1034 M2: the gap filter, on every screen.
    var gapWrap = make(doc, 'label', 'analytics-dagi-gap-select');
    gapWrap.appendChild(make(doc, 'span', '', 'Gaps'));
    var gapSel = make(doc, 'select');
    [['', 'All areas']].concat(GAP_KEYS.map(function (g) { return [g, GAPS[g].option]; })).forEach(function (o) {
      var opt = make(doc, 'option', '', o[1]);
      opt.value = o[0];
      gapSel.appendChild(opt);
    });
    gapSel.addEventListener('change', function () { cmp.setGap(gapSel.value, true); });
    gapWrap.appendChild(gapSel);
    bar.appendChild(gapWrap);
    var mapBtn = make(doc, 'button', 'analytics-dagi-map-toggle', 'Show map');
    mapBtn.type = 'button';
    mapBtn.setAttribute('aria-pressed', 'false');
    mapBtn.addEventListener('click', function () { cmp.setMap(!cmp.mapOn, true); });
    bar.appendChild(mapBtn);
    sec.appendChild(bar);
    var mapBox = make(doc, 'div', 'analytics-dagi-map');
    mapBox.hidden = true;
    var mapCanvas = make(doc, 'div', 'analytics-dagi-map-canvas');
    mapCanvas.setAttribute('role', 'region');
    mapCanvas.setAttribute('aria-label', 'Map of the compared areas');
    mapBox.appendChild(mapCanvas);
    var mapStatus = make(doc, 'p', 'analytics-dagi-map-status text-muted', '');
    mapStatus.setAttribute('role', 'status');
    mapStatus.hidden = true;
    mapBox.appendChild(mapStatus);
    var legendBox = make(doc, 'div', 'analytics-dagi-legend');
    mapBox.appendChild(legendBox);
    // #1119: the tooltips show the population, so its credit is under the map.
    var mapCredit = make(doc, 'p', 'analytics-dagi-pop-credit text-muted');
    mapCredit.hidden = true;
    mapBox.appendChild(mapCredit);
    sec.appendChild(mapBox);
    // #1034 M2: the gap list's notes (count, unpositioned observers,
    // recruiting links), shown with a gap filter.
    var gapBox = make(doc, 'div', 'analytics-dagi-gapinfo');
    gapBox.hidden = true;
    sec.appendChild(gapBox);
    var status = make(doc, 'p', 'analytics-dagi-compare-status text-muted', 'Loading…');
    status.setAttribute('role', 'status');
    sec.appendChild(status);
    var wrap = make(doc, 'div', 'analytics-dagi-table-wrap');
    var table = make(doc, 'table', 'analytics-dagi-table');
    table.setAttribute('data-sort', DEFAULT_SORT);
    var thead = make(doc, 'thead');
    var htr = make(doc, 'tr');
    var ths = {};
    METRICS.forEach(function (m) {
      var th = make(doc, 'th');
      th.setAttribute('data-k', m.key);
      th.setAttribute('scope', 'col');
      if (m.key === DENSITY_KEY) th.setAttribute('title', DENSITY_HOW);
      else if (m.title) th.setAttribute('title', m.title);
      var b = make(doc, 'button', 'analytics-dagi-sort', m.label);
      b.type = 'button';
      b.addEventListener('click', function () { cmp.sortBy(m.key, true); });
      th.appendChild(b);
      htr.appendChild(th);
      ths[m.key] = th;
    });
    var gth = make(doc, 'th', '', 'Gaps');
    gth.setAttribute('data-k', 'gaps');
    gth.setAttribute('scope', 'col');
    htr.appendChild(gth);
    thead.appendChild(htr);
    table.appendChild(thead);
    var tbody = make(doc, 'tbody');
    // One delegate for every row: a tap anywhere on a row (or Enter on its
    // name button, which clicks it) picks the area.
    tbody.addEventListener('click', function (e) {
      var tr = rowOf(e.target, tbody);
      if (tr) cmp.pick(tr.getAttribute('data-code'));
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    sec.appendChild(wrap);
    // #1119: the population credit, under the table (Population is a column).
    var tableCredit = make(doc, 'p', 'analytics-dagi-pop-credit text-muted');
    tableCredit.hidden = true;
    sec.appendChild(tableCredit);
    // The tooltip's text, also visible: a phone has no hover.
    var DENSITY_NOTE = DENSITY_HOW + ' Christiansø (0.35 km², outside the kommune division) has none.';
    var densityNote = make(doc, 'p', 'analytics-dagi-density-note text-muted', DENSITY_NOTE);
    sec.appendChild(densityNote);
    cmp.el = sec;

    function writeView() {
      if (!ctx.getHash || !ctx.setHash || !ctx.urlState) return;
      var hash = ctx.getHash();
      var next = ctx.urlState.updateHashParams(viewParams({ layer: cmp.layer, sort: cmp.sort, map: cmp.mapOn, gap: cmp.gap }), hash);
      if (next !== hash) ctx.setHash(next);
    }

    function buildRow(r) {
      var tr = make(doc, 'tr', 'analytics-dagi-row');
      tr.setAttribute('data-code', String(r.code));
      METRICS.forEach(function (m) {
        var td = make(doc, 'td');
        td.setAttribute('data-k', m.key);
        if (m.key === 'name') {
          var b = make(doc, 'button', 'analytics-dagi-pick', rowLabel(ctx.dagi, cmp.param, r));
          b.type = 'button';
          td.appendChild(b);
        }
        tr.appendChild(td);
      });
      var gtd = make(doc, 'td', 'analytics-dagi-gaps');
      gtd.setAttribute('data-k', 'gaps');
      tr.appendChild(gtd);
      fillRow(tr, r);
      return tr;
    }

    /** A row's numbers and gaps (not its name, which a code keeps): set
     *  when the row is built and again when a newer pass patches it. */
    function fillRow(tr, r) {
      var tds = tr.children;
      for (var i = 1; i < METRICS.length; i++) {
        var k = METRICS[i].key;
        tds[i].textContent = cellText(r, k);
        if (k === DENSITY_KEY) tds[i].setAttribute('title', densityTitle(r));
      }
      var gtd = tds[METRICS.length];
      gtd.textContent = '';
      gapBadges(r.gaps).forEach(function (g) {
        if (GAP_LABELS[g]) gtd.appendChild(make(doc, 'span', 'analytics-dagi-gap analytics-dagi-gap-' + g, GAP_LABELS[g]));
      });
      var hint = staleHint(r, cmp.generatedAt);
      if (hint) gtd.appendChild(make(doc, 'span', 'analytics-dagi-stale', hint));
      // The phone list's height estimate for a row not drawn yet (style.css).
      tr.className = gtd.firstChild ? 'analytics-dagi-row analytics-dagi-row-gaps' : 'analytics-dagi-row';
    }

    function markHeaders() {
      METRICS.forEach(function (m) {
        var th = ths[m.key];
        if (m.key === cmp.sort) th.setAttribute('aria-sort', m.key === 'name' || m.asc ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
        // An option the layer and gap cannot show (the density for
        // postnumre, a gap column without its gap) is not offered.
        sortOpts[m.key].hidden = sortOpts[m.key].disabled = sortFor(cmp.layer, cmp.gap, m.key) !== m.key;
      });
      table.setAttribute('data-sort', cmp.sort);
      // The gap columns show by data-gap (style.css), one attribute.
      if (cmp.gap) table.setAttribute('data-gap', cmp.gap);
      else table.removeAttribute('data-gap');
      gapSel.value = cmp.gap;
      // A layer without a density (postnumre): style.css hides its column
      // by data-layer (one attribute, no per-row work); the phone select
      // does not offer it, and the note says why.
      var dens = hasDensity(cmp.layer);
      if (cmp.layer) table.setAttribute('data-layer', cmp.layer);
      densityNote.textContent = dens ? DENSITY_NOTE : NO_DENSITY;
      select.value = cmp.sort;
      layerBtns.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-layer') === cmp.layer ? 'true' : 'false'); });
    }

    /** #1119: the population credits under the table and the map. */
    function fillCredits() {
      fillPopCredit(doc, tableCredit, cmp.population);
      fillPopCredit(doc, mapCredit, cmp.population);
    }

    /** #1034 M2: the gap list's notes, rebuilt when the filter, the layer
     *  or the pass changes (a few nodes). */
    function fillGapBox(shown) {
      gapBox.textContent = '';
      gapBox.hidden = !cmp.gap;
      if (!cmp.gap) return;
      gapBox.appendChild(make(doc, 'p', 'analytics-dagi-gap-count', gapCountText(shown, cmp.rows.length, cmp.layer, cmp.gap)));
      // Only the observer list: an observer without a position is no repeater gap.
      var un = cmp.gap === 'observer' ? unpositionedText(cmp.totals && cmp.totals.observersUnpositioned) : '';
      if (un) {
        var p = make(doc, 'p', 'analytics-dagi-gap-unpositioned text-muted', un + ' ');
        var a = make(doc, 'a', '', 'How to set a node\'s position');
        a.href = POSITION_HELP;
        a.target = '_blank';
        a.rel = 'noopener';
        p.appendChild(a);
        gapBox.appendChild(p);
      }
      var links = gapLinkList(ctx.dagi.gapLinks && ctx.dagi.gapLinks());
      if (links.length) {
        var lp = make(doc, 'p', 'analytics-dagi-gap-links', 'Help close a gap: ');
        links.forEach(function (l, i) {
          if (i) lp.appendChild(make(doc, 'span', '', ' · '));
          var la = make(doc, 'a', 'analytics-dagi-gap-link', l[0]);
          la.href = l[1];
          lp.appendChild(la);
        });
        gapBox.appendChild(lp);
      }
    }

    /** Hide the rows outside the gap list (the same <tr>s, no rebuild). */
    function applyGap() {
      var t0 = perfNow();
      var shown = 0;
      for (var i = 0; i < cmp.trs.length; i++) {
        var on = inGap(cmp.rows[i], cmp.gap);
        if (cmp.trs[i].hidden !== !on) cmp.trs[i].hidden = !on;
        if (on) shown++;
      }
      fillGapBox(shown);
      perfMeasure('dagi-areas:gap', t0);
      return shown;
    }

    /** Show the gap list `gap` ('' : every area). A sort that was the old
     *  list's default becomes the new one's; one the new list cannot show
     *  falls back to its default. */
    cmp.setGap = function (gap, fromUser) {
      gap = gapKey(gap);
      if (gap === cmp.gap && !fromUser) return;
      var sort = cmp.sort === defaultSort(cmp.gap) ? defaultSort(gap) : cmp.sort;
      cmp.gap = gap;
      cmp.sort = sortFor(cmp.layer, gap, sort);
      if (cmp.trs.length) applyGap();
      cmp.sortBy(cmp.sort, false);
      if (fromUser) writeView();
    };

    /** Put the existing rows in `sort` order: appendChild moves each node. */
    cmp.sortBy = function (key, fromUser) {
      if (sortFor(cmp.layer, cmp.gap, key) !== key) return;
      cmp.sort = key;
      markHeaders();
      if (fromUser) writeView();
      if (!cmp.trs.length) return;
      var t0 = perfNow();
      var order = sortOrder(cmp.rows, key, ctx.dagi.compareNames, cmp.ranks);
      for (var i = 0; i < order.length; i++) tbody.appendChild(cmp.trs[order[i]]);
      perfMeasure('dagi-areas:sort', t0);
      cmp.recolour();
    };

    function buildLegend(spec) {
      legendBox.textContent = '';
      if (!cmp.mapObj) return;
      var fmt = spec.fmt;
      legendBox.appendChild(make(doc, 'div', 'analytics-dagi-legend-title', spec.title));
      var ul = make(doc, 'ul', 'analytics-dagi-legend-list');
      cmp.mapObj.choro.legend(fmt).forEach(function (it) {
        var li = make(doc, 'li', 'analytics-dagi-legend-item');
        var sw = make(doc, 'span', 'analytics-dagi-swatch swatch-' + it.cssVar.slice(2));
        sw.setAttribute('aria-hidden', 'true');
        li.appendChild(sw);
        li.appendChild(doc.createTextNode ? doc.createTextNode(it.label) : make(doc, 'span', '', it.label));
        ul.appendChild(li);
      });
      legendBox.appendChild(ul);
      if (spec.mode) return; // the gap mode: two colours, no scale to explain
      var note = 'Coloured on the unrounded values.';
      if (cmp.rows.some(function (r) { return r && r.outsideKommune; })) {
        note += ' Christiansø (outside the kommune division) is left out of the scale.';
      }
      legendBox.appendChild(make(doc, 'p', 'analytics-dagi-legend-note text-muted', note));
    }

    /** Draw the current layer on the map (fetched once per layer), or only
     *  restyle it when that layer is drawn already. */
    function drawMap() {
      if (!cmp.mapOn || !cmp.layer || !cmp.trs.length) return Promise.resolve();
      if (!cmp.mapObj) {
        cmp.mapObj = (ctx.makeMap || defaultMakeMap)({
          el: mapCanvas,
          decode: ctx.dagi.decodeRings,
          fetchJson: function (q) {
            return ctx.fetch(POLY_API + '?' + q).then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); });
          },
          // A map tap keeps the map where it is (#1071 N2): no reveal.
          onPick: function (key) { cmp.pick(key, 'keep'); },
        });
        // The shapes hold resolved colours, so a theme change (customizer,
        // preset or the dark-mode toggle) restyles them: the map and the
        // legend keep one ramp. Unsubscribed in destroyMap().
        var watch = ctx.watchTheme || (window.ThemeWatch && window.ThemeWatch.watch);
        if (watch) cmp.unwatchTheme = watch(cmp.mapObj.choro.themeSignature, function () { cmp.recolour(); });
      }
      var my = ++cmp.mapToken;
      var spec = mapSpec(cmp.sort, cmp.layer, cmp.gap);
      mapStatus.hidden = false;
      mapStatus.textContent = 'Loading map…';
      return cmp.mapObj.choro.show(cmp.layer, cmp.rows, spec.valueOf, spec.fmt, spec.mode).then(function () {
        if (my !== cmp.mapToken) return;
        mapStatus.hidden = true;
        // The shapes are coloured with `spec`, so the legend is built from
        // it too. A gap or sort change during the load restyled no shape
        // (none were drawn yet): colour them with the current spec now, and
        // recolour() builds the legend from that same spec.
        if (mapSpec(cmp.sort, cmp.layer, cmp.gap).title !== spec.title) cmp.recolour();
        else buildLegend(spec);
      }, function () {
        if (my !== cmp.mapToken) return;
        mapStatus.textContent = MAP_FAILED;
        legendBox.textContent = '';
      });
    }

    /** A metric, gap or theme change: restyle the drawn shapes, no request. */
    cmp.recolour = function () {
      if (!cmp.mapOn || !cmp.mapObj || cmp.mapObj.choro.layer() !== cmp.layer || !cmp.trs.length) return;
      var spec = mapSpec(cmp.sort, cmp.layer, cmp.gap);
      cmp.mapObj.choro.restyle(cmp.rows, spec.valueOf, spec.fmt, spec.mode);
      buildLegend(spec);
    };

    /** Show or hide the map. The first show makes it; a hide keeps it. */
    cmp.setMap = function (on, fromUser) {
      on = !!on;
      if (on === cmp.mapOn && !fromUser) return;
      cmp.mapOn = on;
      mapBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      mapBtn.textContent = on ? 'Hide map' : 'Show map';
      mapBox.hidden = !on;
      if (fromUser) writeView();
      if (!on) return;
      if (cmp.mapObj && cmp.mapObj.map.invalidateSize) cmp.mapObj.map.invalidateSize();
      drawMap();
    };

    cmp.destroyMap = function () {
      cmp.mapToken++;
      if (cmp.unwatchTheme) { cmp.unwatchTheme(); cmp.unwatchTheme = null; }
      if (!cmp.mapObj) return;
      try { cmp.mapObj.choro.destroy(); } catch (e) { /* gone */ }
      try { cmp.mapObj.map.remove(); } catch (e) { /* gone */ }
      cmp.mapObj = null;
    };

    /** The selected area's row, marked (aria-current). */
    cmp.markSelected = function (entry) {
      var code = entry && entry.layer === cmp.layer ? String(entry.code) : '';
      if (code === cmp.selected) return;
      cmp.trs.forEach(function (tr) {
        var on = tr.getAttribute('data-code') === code;
        if (on) tr.setAttribute('aria-current', 'true');
        else if (tr.getAttribute('aria-current') != null) tr.removeAttribute('aria-current');
      });
      cmp.selected = code;
    };

    /** A tap on a row or (how = 'keep') on the map: pick the area.
     *  A row tap shows its overview once it is drawn, and a tap on the area
     *  already picked only shows it (ctx.onPick, R1). A map tap keeps the
     *  viewport: the table's top on screen is taken before the pick's
     *  re-render and handed to ctx.onPick, which holds it there while the
     *  overview above it changes height (#1071 N2). */
    cmp.pick = function (code, how) {
      var e = ctx.dagi.selectedEntry && ctx.dagi.selectedEntry();
      if (!code || !cmp.param || !pickable(ctx.dagi)) return;
      var keep = how === 'keep';
      if (e && e.layer === cmp.layer && String(e.code) === code) {
        if (ctx.onPick && !keep) ctx.onPick(true);
        return;
      }
      var top = keep ? topOf(cmp.el) : null;
      writeView(); // pins the layer: the re-render after the pick keeps this table
      if (ctx.dagi.select && ctx.dagi.select({ param: cmp.param, code: code }) && ctx.onPick) ctx.onPick(false, top);
    };

    /** The overview came from a newer analytics pass (`generatedAt`) than
     *  the table: fetch the layer again and patch the cells of the same
     *  row nodes, so the overview and its row agree (research §8.3). The
     *  pass runs every few minutes, so this is at most one request per
     *  pass, and only after a pick. Rows that no longer match by code
     *  (a new DAGI asset) are rebuilt instead. */
    cmp.refresh = function (generatedAt) {
      generatedAt = String(generatedAt || '');
      if (!cmp.layer || !cmp.trs.length || !generatedAt || !cmp.generatedAt || generatedAt <= cmp.generatedAt || cmp.abort) return Promise.resolve(false);
      var layer = cmp.layer;
      var my = ++cmp.token;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      cmp.abort = ctrl;
      return ctx.fetch(CMP_API + '?layer=' + encodeURIComponent(layer), ctrl ? { signal: ctrl.signal } : undefined)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
        .then(function (resp) {
          if (my !== cmp.token || layer !== cmp.layer) return false;
          cmp.abort = null;
          var rows = Array.isArray(resp.rows) ? resp.rows : [];
          var same = rows.length === cmp.rows.length && rows.every(function (r, i) { return String(r.code) === String(cmp.rows[i].code); });
          if (!same) {
            cmp.layer = null;
            return cmp.show(layer, cmp.sort, false).then(function () { return true; });
          }
          cmp.generatedAt = String(resp.generatedAt || ''); // before fillRow: the stale hint's "ago"
          for (var i = 0; i < rows.length; i++) fillRow(cmp.trs[i], rows[i]);
          cmp.rows = rows;
          cmp.totals = resp.totals || null;
          cmp.population = resp.population || null;
          fillCredits();
          applyGap(); // a row may have joined or left the gap list
          cmp.sortBy(cmp.sort, false); // the values may have moved rows
          if (ctx.onTotals) ctx.onTotals(resp);
          return true;
        }, function () {
          if (my === cmp.token) cmp.abort = null;
          return false; // the table stays as it was; the next pick tries again
        });
    };

    /** Show `layer` sorted by `sort`: the rows are fetched and built when
     *  the layer changes, else only re-sorted. */
    cmp.show = function (layer, sort, fromUser) {
      sort = sortFor(layer, cmp.gap, sort);
      if (layer === cmp.layer) {
        if (sort !== cmp.sort || fromUser) cmp.sortBy(sort, fromUser);
        cmp.markSelected(ctx.dagi.selectedEntry && ctx.dagi.selectedEntry());
        return Promise.resolve();
      }
      cmp.layer = layer;
      cmp.sort = sort;
      cmp.rows = []; cmp.trs = []; cmp.ranks = null; cmp.param = ''; cmp.selected = '';
      cmp.population = null;
      fillCredits();
      // The old layer's gap notes go with its rows (#1119 R3).
      gapBox.textContent = '';
      gapBox.hidden = true;
      tbody.textContent = '';
      wrap.hidden = true;
      status.hidden = false;
      status.textContent = 'Loading…';
      markHeaders();
      if (fromUser) writeView();
      var my = ++cmp.token;
      if (cmp.abort) { try { cmp.abort.abort(); } catch (e) { /* done */ } }
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      cmp.abort = ctrl;
      return ctx.fetch(CMP_API + '?layer=' + encodeURIComponent(layer), ctrl ? { signal: ctrl.signal } : undefined)
        .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
        .then(function (resp) {
          if (my !== cmp.token) return;
          cmp.abort = null;
          var t0 = perfNow();
          cmp.rows = Array.isArray(resp.rows) ? resp.rows : [];
          cmp.param = String(resp.param || '');
          cmp.generatedAt = String(resp.generatedAt || '');
          cmp.totals = resp.totals || null;
          cmp.population = resp.population || null;
          fillCredits();
          cmp.ranks = nameRanks(cmp.rows, ctx.dagi.compareNames);
          cmp.trs = cmp.rows.map(buildRow);
          applyGap();
          var order = sortOrder(cmp.rows, cmp.sort, ctx.dagi.compareNames, cmp.ranks);
          var frag = doc.createDocumentFragment();
          for (var i = 0; i < order.length; i++) frag.appendChild(cmp.trs[order[i]]);
          tbody.appendChild(frag);
          status.hidden = true;
          wrap.hidden = false;
          perfMeasure('dagi-areas:render', t0);
          cmp.markSelected(ctx.dagi.selectedEntry && ctx.dagi.selectedEntry());
          if (ctx.onTotals) ctx.onTotals(resp);
          drawMap();
        }, function () {
          if (my !== cmp.token) return;
          cmp.abort = null;
          cmp.layer = null; // a retry (the next render) fetches again
          status.textContent = CMP_FAILED;
        });
    };

    cmp.stop = function () {
      cmp.destroyMap();
      cmp.token++;
      if (cmp.abort) { try { cmp.abort.abort(); } catch (e) { /* done */ } }
      cmp.abort = null;
    };
    return cmp;
  }

  /** #1036 M1: the view switch (Compare areas / Links between areas), in
   *  the comparison's segmented style. onSwitch is set by render. */
  function makeViewBar(doc) {
    var bar = { onSwitch: null };
    var el = make(doc, 'div', 'analytics-dagi-compare-bar analytics-dagi-viewbar');
    var group = make(doc, 'div', 'analytics-dagi-layers');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'View');
    var btns = [['', 'Compare areas'], ['links', 'Links between areas']].map(function (v) {
      var b = make(doc, 'button', 'analytics-dagi-view', v[1]);
      b.type = 'button';
      b.setAttribute('data-view', v[0] || 'compare');
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', function () { if (bar.onSwitch) bar.onSwitch(v[0]); });
      group.appendChild(b);
      return [v[0], b];
    });
    el.appendChild(group);
    bar.el = el;
    bar.mark = function (which) {
      btns.forEach(function (x) { x[1].setAttribute('aria-pressed', x[0] === which ? 'true' : 'false'); });
    };
    return bar;
  }

  /** Draw the tab into `container`. deps (tests): dagi (DagiFilter), fetch,
   *  doc, getHash/setHash (the location hash). Returns a promise that
   *  settles when the tab is drawn. A render into the same container (a
   *  pick, a clear) keeps the comparison and its rows and only reloads the
   *  overview. */
  function render(container, deps) {
    deps = deps || {};
    var doc = deps.doc || document;
    var dagi = deps.dagi || window.DagiFilter;
    var fetchFn = deps.fetch || window.fetch.bind(window);
    var my = ++_token;
    if (_abort) { try { _abort.abort(); } catch (e) { /* already done */ } }
    _abort = null;
    var v = _view;
    if (!v || v.container !== container || !container.contains(v.root)) {
      if (v && v.cmp) v.cmp.stop();
      container.textContent = '';
      v = _view = { container: container, root: make(doc, 'div', 'analytics-dagi-areas'), cmp: null };
      v.root.setAttribute('data-testid', 'dagi-areas-tab');
      v.note = make(doc, 'p', 'analytics-dagi-note', FILTER_NOTE);
      v.root.appendChild(v.note);
      v.body = make(doc, 'div', 'analytics-dagi-body', 'Loading…');
      v.root.appendChild(v.body);
      v.viewBar = makeViewBar(doc);
      v.viewBar.el.hidden = true; // until DAGI is known to be on (below())
      v.root.appendChild(v.viewBar.el);
      v.slot = make(doc, 'div', 'analytics-dagi-compare-slot');
      v.root.appendChild(v.slot);
      v.linksSlot = make(doc, 'div', 'analytics-dagi-links-slot');
      v.linksSlot.hidden = true;
      v.root.appendChild(v.linksSlot);
      v.notices = make(doc, 'div', 'analytics-dagi-notices');
      v.root.appendChild(v.notices);
      container.appendChild(v.root);
    }
    var view = v;
    // #1829: read now, before "Loading…" takes the old card (and the focus).
    var airFocus = !!(view.airtime && view.airtime.toggle && doc.activeElement === view.airtime.toggle);
    var win = deps.win || (typeof window !== 'undefined' ? window : null);
    function current() { return my === _token && view === _view; }
    var setHash = deps.setHash || function (h) {
      try { window.history.replaceState(window.history.state, '', h); } catch (e) { /* Safari throttles replaceState */ }
    };
    /** After a map pick (#1071 N2): scroll by what the overview above
     *  moved the table since `before` (its top then), so the map stays
     *  put. Where the browser anchors the scroll itself (Chromium's
     *  overflow-anchor) the table has not moved and this does nothing. */
    function hold(before) {
      if (before == null || !view.cmp || !win || !win.scrollBy) return;
      var t = topOf(view.cmp.el);
      if (t != null && Math.abs(t - before) >= 1) win.scrollBy({ top: t - before, left: 0, behavior: 'instant' });
    }
    // placed(): runs once node is in the page, before hold() measures.
    function show(node, placed) {
      // Measured around this change only: a scroll of the user's own
      // while the overview loads is not undone.
      var before = view.hold && view.cmp ? topOf(view.cmp.el) : null;
      if (view.lists) { view.lists.stop(); view.lists = null; } // #1230: the old card's list is gone
      if (view.linksCard) { view.linksCard.stop(); view.linksCard = null; } // #1036 M1
      view.card = null;
      view.body.textContent = '';
      view.body.appendChild(node);
      if (placed) placed();
      hold(before);
    }
    /** One state for both writers (#1916): the overview sets view.hasAirtime
     *  (reset when a load starts, so an old answer is not carried to a new
     *  area or window); the table's answer uses it, never its own. */
    function setNotices(resp, fromOverview) {
      if (fromOverview) view.hasAirtime = !!resp.relayAirtime;
      view.notices.textContent = '';
      notices(resp, view.hasAirtime === true).forEach(function (t) { view.notices.appendChild(make(doc, 'p', 'text-muted', t)); });
    }
    function credit() {
      if (view.credit) return;
      var c = dagi.creditElement && dagi.creditElement();
      if (c) { view.credit = c; view.root.appendChild(c); }
    }
    function comparison(entry) {
      if (!view.cmp) {
        view.cmp = makeComparison({
          doc: doc, dagi: dagi, fetch: fetchFn, urlState: deps.urlState || window.URLState, makeMap: deps.makeMap, watchTheme: deps.watchTheme,
          getHash: deps.getHash || locationHash,
          setHash: setHash,
          onTotals: function (resp) { if (view === _view) setNotices(resp); },
          // A row tap: show the overview once it is drawn (R1, #1002 M2),
          // or now when the tapped area is the one already shown.
          // A map tap (keepTop: the table's top before the pick) scrolls
          // nowhere: the overview changes and the map stays (#1071 N2).
          onPick: function (already, keepTop) {
            if (view !== _view) return;
            if (keepTop != null) {
              view.reveal = false;
              view.hold = true;
              hold(keepTop); // the pick's re-render has already put "Loading…" up
              return;
            }
            view.hold = false;
            if (already && view.card) (deps.reveal || revealNode)(view.card);
            else view.reveal = true;
          },
        });
        view.slot.appendChild(view.cmp.el);
      }
      var getHash = deps.getHash || locationHash;
      var pv = parseView(getHash(), entry);
      if (pv.map) view.cmp.setMap(true, false);
      view.cmp.setGap(pv.gap, false);
      return view.cmp.show(pv.layer, pv.sort, false);
    }
    /** #1036 M1: the links view, made once per drawn tab. */
    function linksPanel() {
      var Links = deps.links || window.AnalyticsDagiLinks;
      if (!Links) return Promise.resolve();
      if (!view.links) {
        // #1036 M3: the pair filter lives in the hash (pairs=).
        view.links = Links.panel({ doc: doc, fetch: fetchFn, getHash: deps.getHash || locationHash, setHash: setHash, urlState: deps.urlState || window.URLState });
        view.linksSlot.appendChild(view.links.el);
      }
      return view.links.load();
    }
    /** What goes below the overview: the comparison or (view=links) the
     *  links, the other one hidden and kept. */
    function below(entry) {
      var getHash = deps.getHash || locationHash;
      var which = parseView(getHash(), entry).view;
      view.viewBar.el.hidden = false;
      view.viewBar.mark(which);
      view.note.textContent = which === 'links' ? LINKS_FILTER_NOTE : FILTER_NOTE;
      view.slot.hidden = which === 'links';
      view.linksSlot.hidden = which !== 'links';
      return which === 'links' ? linksPanel() : comparison(entry);
    }
    view.viewBar.onSwitch = function (which) {
      if (view !== _view) return;
      var getHash = deps.getHash || locationHash;
      var urlState = deps.urlState || window.URLState;
      var hash = getHash();
      var next = urlState.updateHashParams(viewSwitchParams(which), hash);
      if (next !== hash) setHash(next);
      var e = dagi && dagi.queryString && dagi.queryString() ? dagi.selectedEntry() : null;
      below(e);
    };
    /** DAGI off: no view switch (the links endpoint answers 404). */
    function off() {
      view.viewBar.el.hidden = true;
      view.slot.hidden = false;
      view.linksSlot.hidden = true;
      view.note.textContent = FILTER_NOTE;
      show(make(doc, 'p', 'text-muted', OFF));
    }
    if (!dagi) { off(); return Promise.resolve(); }
    view.hasAirtime = false;
    show(make(doc, 'span', '', 'Loading…'));
    return dagi.enabled().then(function (on) {
      if (!current()) return null;
      if (!on) { off(); return null; }
      return dagi.ready().then(function () {
        if (!current()) return null;
        var entry = dagi.selectedEntry();
        var qs = dagi.queryString();
        var table = below(qs ? entry : null);
        credit();
        var canPick = pickable(dagi);
        if (view.root.classList) {
          if (canPick) view.root.classList.remove('analytics-dagi-nopick');
          else view.root.classList.add('analytics-dagi-nopick');
        }
        if (!entry || !qs) {
          view.reveal = false;
          show(make(doc, 'p', 'analytics-dagi-prompt', canPick ? PROMPT : PROMPT_NO_CONTROL));
          view.hold = false;
          return table;
        }
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        _abort = ctrl;
        var overview = fetchFn(API + '?' + qs.replace(/^&/, ''), ctrl ? { signal: ctrl.signal } : undefined)
          .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
          .then(function (resp) {
            if (!current()) return;
            if (_abort === ctrl) _abort = null;
            var frag = make(doc, 'div', 'analytics-dagi-result');
            // #1829: the airtime list's "Show all" (and the focus on it)
            // survive a redraw of the same area; another area starts folded.
            var areaKey = String(entry.layer) + ':' + String(entry.code);
            var prevAir = view.airtime && view.airtime.key === areaKey ? view.airtime : null;
            view.airtime = { key: areaKey, expanded: !!(prevAir && prevAir.expanded), toggle: null };
            var parts = { buttons: {}, panel: null, grid: null, airtime: view.airtime };
            var card = buildOverview(doc, entry, resp, parts);
            frag.appendChild(card);
            show(frag, function () { mountConfigLinks(doc, parts.head, entry); });
            if (airFocus && prevAir && view.airtime.toggle) {
              try { view.airtime.toggle.focus({ preventScroll: true }); } catch (e) { /* old browser */ }
            }
            // #1036 M1: the picked area's links to its neighbours (no card
            // for a postnummer).
            var Links = deps.links || window.AnalyticsDagiLinks;
            var linksCard = Links && Links.areaCard({ doc: doc, fetch: fetchFn, layer: entry.layer, code: entry.code, name: entry.label || entry.name });
            if (linksCard) {
              frag.appendChild(linksCard.el);
              view.linksCard = linksCard;
              linksCard.load();
            }
            // #1230: the card lists, and card= from the URL once the card
            // is drawn; a card this area does not show is dropped.
            if (view.lists) view.lists.stop();
            var getHash = deps.getHash || locationHash;
            var urlState = deps.urlState || window.URLState;
            view.lists = makeCardLists({ doc: doc, fetch: fetchFn, resp: resp, areaName: entry.label || (resp.row && resp.row.name) || '',
              parts: parts, getHash: getHash, setHash: setHash, urlState: urlState,
              onPass: function (at) { if (view === _view && view.cmp) view.cmp.refresh(at); } });
            var want = parseCard(getHash());
            // #1231 review F4: the first overview of a card= link scrolls
            // its list into view; a later area pick keeps the page where
            // the pick left it (reveal, #1071 N2).
            if (want && parts.buttons[want]) view.lists.open(want, false, !view.drawn && !view.reveal);
            else if (hashQuery(getHash()).has('card')) {
              var cleaned = urlState.updateHashParams(cardParams(''), getHash());
              if (cleaned !== getHash()) setHash(cleaned);
            }
            view.hold = false; // the overview is in: the table stays where it is now
            view.card = card;
            view.drawn = true;
            setNotices(resp, true);
            if (view.reveal) {
              view.reveal = false;
              (deps.reveal || revealNode)(card);
            }
            // N1: a newer pass than the table's patches the table's cells.
            if (view.cmp) view.cmp.refresh(resp.generatedAt);
          });
        return Promise.all([overview, table]);
      });
    }).catch(function () {
      if (!current()) return;
      show(make(doc, 'p', 'text-muted analytics-dagi-error', FAILED));
      view.hold = false;
    });
  }

  /** Leaving the tab: an answer still on its way is dropped. */
  function leave() {
    _token++;
    if (_abort) { try { _abort.abort(); } catch (e) { /* already done */ } }
    _abort = null;
    if (_view && _view.cmp) _view.cmp.stop();
    if (_view && _view.lists) _view.lists.stop();
    if (_view && _view.links) _view.links.stop();
    if (_view && _view.linksCard) _view.linksCard.stop();
    _view = null;
  }

  // #1236 F2: the control turned on or off while the tab shows: draw the
  // prompt (and the rows' pick affordance) for the new state. dagi-filter.js
  // loads first, so its own listener has already followed the change.
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('dagi-settings-changed', function () {
      var v = _view;
      if (v && v.container && v.container.contains && v.container.contains(v.root)) render(v.container);
    });
  }

  /** The last map draw's timing (dagi-choropleth.js), null without a map:
   *  read by the #1002 M3 perf check. */
  function mapTiming() {
    var c = _view && _view.cmp;
    return c && c.mapObj ? c.mapObj.choro.timing() : null;
  }

  window.AnalyticsDagiAreas = {
    render: render,
    leave: leave,
    mapTiming: mapTiming,
    fmtDensity: fmtDensity,
    densityTitle: densityTitle,
    // #1039 M1: Home's Find your area checks the gap links and shows the
    // population credit the same way.
    safeLink: safeLink,
    popCredit: popCredit,
    // #1034 M3: the gap list's helpers, shared with the Home card
    // (home-gap-card.js), so the card has no second gap definition, link
    // check, sort or view URL.
    gapHelpers: { inGap: inGap, sortOrder: sortOrder, gapLinkList: gapLinkList, gapViewHash: gapViewHash, plural: plural, LAYER_MANY: LAYER_MANY },
    _test: { AIRTIME_TITLE: AIRTIME_TITLE, AIRTIME_NOTE: AIRTIME_NOTE, AIRTIME_TOP: AIRTIME_TOP, observerMark: observerMark, observerCountText: observerCountText, airtimeMinutesText: airtimeMinutesText, reportedText: reportedText,
      BUSIEST_NOTE: BUSIEST_NOTE, BUSIEST_PENDING: BUSIEST_PENDING, popCredit: popCredit, gapBadges: gapBadges, fmtInt: fmtInt, fmtDec: fmtDec, perHour: perHour, areaMeta: areaMeta, statCards: statCards, notices: notices, sparkPoints: sparkPoints, FILTER_NOTE: FILTER_NOTE, PROMPT: PROMPT, PROMPT_NO_CONTROL: PROMPT_NO_CONTROL, pickable: pickable,
      fmtDensity: fmtDensity, densityTitle: densityTitle, DENSITY_HOW: DENSITY_HOW, sortOrder: sortOrder, nameRanks: nameRanks, parseView: parseView, viewParams: viewParams, viewSwitchParams: viewSwitchParams,
      LAYERS: LAYERS, METRICS: METRICS, DEFAULT_SORT: DEFAULT_SORT, revealNode: revealNode, mapMetric: mapMetric, metricFormat: metricFormat,
      hasDensity: hasDensity, inactiveRepeaters: inactiveRepeaters, NO_DENSITY: NO_DENSITY,
      GAPS: GAPS, gapKey: gapKey, inGap: inGap, agoText: agoText, staleHint: staleHint, safeLink: safeLink, gapLinkList: gapLinkList,
      gapCountText: gapCountText, unpositionedText: unpositionedText, defaultSort: defaultSort, sortFor: sortFor, mapSpec: mapSpec,
      cellText: cellText, POSITION_HELP: POSITION_HELP, cardKind: cardKind, parseCard: parseCard, cardParams: cardParams, LIST_TITLES: LIST_TITLES, gapViewHash: gapViewHash }
  };
})();
