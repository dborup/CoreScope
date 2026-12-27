/* === CoreScope — analytics-dagi-power.js (#1037 M1, M3) ===
 * Resilience per kommune: the power sources of an area's repeaters.
 *
 *   powerBlock   M1: the "Power cut" block on a picked area's overview,
 *                from GET /api/analytics/dagi-area (power; cmd/server/
 *                dagi_power.go). No request of its own.
 *   cutPower*    M3: the power class of each repeater the area depends on
 *                (GET /api/analytics/dagi-links/cuts?area=: cuts[].power),
 *                drawn by analytics-dagi-links.js.
 *   ownerHint*   M3: the hint on the owner's own account page
 *                (GET /api/account: links[].powerHint), drawn by
 *                account-links.js. Never by mail or push.
 *
 * Wording (plan §6, owner 2026-12-24):
 *   - "Power source known for N of M repeaters" always stands with the
 *     numbers. Nothing calls an area weak because data is missing.
 *   - No percentage and no colour unless the server says enough (at least
 *     5 stations with power data and half the area's repeaters).
 *   - Owners who fill this in often run solar, which the block says.
 * The class words are the Power cut tab's (AnalyticsStations.CLASSES).
 * Everything is set with textContent; a node link is '#/nodes/' + an
 * encoded key.
 *
 * Customizer (AGENTS.md rule 8): none. The bar for shares (5 stations,
 * half) and the list cap (20) are server rules (dagi.resilience later). */
(function (root) {
  'use strict';

  var FOOTNOTE = 'Owners who fill this in often run solar, so the real share of repeaters on mains only is probably higher.';
  var HOW = 'An owner adds the power source on their account page, under Edit station data.';
  var FEW = 'Shares are shown once at least 5 repeaters, and half of the repeaters here, have a known power source.';

  function fmtInt(n) { return (Number(n) || 0).toLocaleString('en-US'); }
  function plural(n, one, many) { return fmtInt(n) + ' ' + (Number(n) === 1 ? one : many); }

  function classes() {
    var S = root.AnalyticsStations;
    return (S && Array.isArray(S.CLASSES)) ? S.CLASSES : [];
  }

  function classInfo(key) {
    var list = classes();
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return null;
  }

  /** "Rides through (mains and battery)": a class in words. */
  function classText(key) {
    var c = classInfo(key);
    if (!c) return String(key || '');
    return c.label + ' (' + c.hint.charAt(0).toLowerCase() + c.hint.slice(1) + ')';
  }

  /** The line that always stands with the numbers. */
  function knownText(p) {
    return 'Power source known for ' + fmtInt(p.withPower) + ' of ' + plural(p.repeaters, 'repeater', 'repeaters') + '.';
  }

  /** The classes with a station, best first: [{key, text}]. A share of the
   *  area's repeaters only when the server says enough; unknown (details
   *  without a power source) is not a class here: knownText covers it. */
  function classRows(p) {
    var counts = (p && p.classes) || {};
    var all = Number(p && p.repeaters) || 0;
    var out = [];
    classes().forEach(function (c) {
      var n = Number(counts[c.field]) || 0;
      if (!n || c.key === 'unknown') return;
      var s = classText(c.key) + ': ' + fmtInt(n);
      if (p.enough && all > 0) s += ' (' + Math.round((n / all) * 100) + ' % of the repeaters)';
      out.push({ key: c.key, text: s });
    });
    return out;
  }

  function make(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /** M1: the block; null without power data on the answer (details off). */
  function powerBlock(doc, p) {
    if (!p || typeof p !== 'object') return null;
    var sec = make(doc, 'section', 'analytics-dagi-power');
    sec.setAttribute('aria-label', 'Power cut');
    sec.setAttribute('data-testid', 'dagi-power');
    sec.appendChild(make(doc, 'h4', 'analytics-dagi-power-title', 'Power cut'));
    sec.appendChild(make(doc, 'p', 'analytics-dagi-power-known', knownText(p)));
    var rows = classRows(p);
    if (rows.length) {
      var ul = make(doc, 'ul', 'analytics-dagi-power-classes');
      rows.forEach(function (r) {
        var li = make(doc, 'li', '', r.text);
        li.setAttribute('data-class', r.key);
        ul.appendChild(li);
      });
      sec.appendChild(ul);
    }
    var list = Array.isArray(p.stations) ? p.stations : [];
    if (list.length) {
      var ol = make(doc, 'ul', 'analytics-dagi-power-stations');
      list.forEach(function (s) {
        var li = make(doc, 'li', 'analytics-dagi-power-station');
        var a = make(doc, 'a', 'analytics-dagi-power-name', String(s.name || String(s.pubkey || '').slice(0, 8)));
        a.href = '#/nodes/' + encodeURIComponent(String(s.pubkey || ''));
        li.appendChild(a);
        li.appendChild(make(doc, 'span', 'analytics-dagi-power-class', classText(s.class)));
        ol.appendChild(li);
      });
      sec.appendChild(ol);
      if (p.truncated) sec.appendChild(make(doc, 'p', 'text-muted', 'Showing the first ' + fmtInt(list.length) + ', best power class first.'));
    }
    if (!(Number(p.withPower) > 0)) sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-power-how', HOW));
    else {
      if (!p.enough) sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-power-few', FEW));
      sec.appendChild(make(doc, 'p', 'text-muted analytics-dagi-power-note', FOOTNOTE));
    }
    return sec;
  }

  // --- M3 -----------------------------------------------------------------

  /** Whether a cuts answer carries power (station details on). */
  function cutsHavePower(cuts) {
    return (cuts || []).some(function (c) { return c && typeof c.power === 'string' && c.power !== ''; });
  }

  /** One listed repeater's power, in words. */
  function cutPowerText(c) {
    if (!c || !c.power || c.power === 'unknown') return 'Power source not known.';
    return 'Power: ' + classText(c.power) + '.';
  }

  /** Under the list: how many of the listed repeaters have a known power
   *  source (always with the per-repeater lines). */
  function cutsPowerSummary(cuts) {
    var list = cuts || [];
    var known = list.filter(function (c) { return c && c.power && c.power !== 'unknown'; }).length;
    var of = list.length === 1 ? ' of 1 repeater' : ' of the ' + plural(list.length, 'repeater', 'repeaters');
    if (list.some(function (c) { return c && c.repeater && c.repeater.room; })) of = ' of ' + plural(list.length, 'relay', 'relays');
    return 'Power source known for ' + fmtInt(known) + of + ' listed.';
  }

  /** The owner's hint (account page): h is links[].powerHint. */
  function ownerHintText(h) {
    if (!h) return '';
    var L = root.AnalyticsDagiLinks;
    var win = L && L.windowText ? L.windowText(h.hours) : 'the window this server holds';
    return 'In ' + win + ', every counted link from ' + plural(h.cutOff, 'other repeater', 'other repeaters') +
      ' to the rest of the network went through this one. Add its power source under Edit station data, so the area page can show it.';
  }

  root.AnalyticsDagiPower = {
    powerBlock: powerBlock,
    knownText: knownText,
    classRows: classRows,
    classText: classText,
    cutsHavePower: cutsHavePower,
    cutPowerText: cutPowerText,
    cutsPowerSummary: cutsPowerSummary,
    ownerHintText: ownerHintText,
    FOOTNOTE: FOOTNOTE, HOW: HOW, FEW: FEW,
  };
})(typeof window !== 'undefined' ? window : this);
