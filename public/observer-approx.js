/* #1122 M2 — an observer with no position of its own, placed by the server
 * at the postnummer its neighbours put it in (/api/observers positionSource
 * "postnummer", approxPostnummer, approxNeighborCount, approxLat/approxLon).
 *
 * Shared by the Observers page and the Map. Every node is built with
 * createElement + textContent (the observer name and the DAGI name are
 * never parsed as HTML). No coordinates are shown: the marker sits on the
 * code's label point, and the text names only the code and town.
 * Distance and coverage features read lat/lon, which stay the observer's
 * own (none), so they keep ignoring this placement.
 */
(function () {
  'use strict';

  // isApprox reports whether o carries a usable postnummer placement.
  function isApprox(o) {
    return !!(o && o.positionSource === 'postnummer' && o.approxPostnummer &&
      o.approxPostnummer.code && Number.isFinite(o.approxLat) && Number.isFinite(o.approxLon));
  }

  // label is "≈ 8000 Aarhus C".
  function label(o) {
    var p = o.approxPostnummer || {};
    return ('≈ ' + String(p.code || '') + ' ' + String(p.name || '')).trim();
  }

  // neighbours is "1 neighbour" / "N neighbours".
  function neighbours(o) {
    var n = Math.max(0, Math.floor(Number(o.approxNeighborCount) || 0));
    return n + (n === 1 ? ' neighbour' : ' neighbours');
  }

  // tooltip is the explanation shown on hover and spelled out on touch.
  function tooltip(o) {
    return 'Approximate position: estimated from ' + neighbours(o);
  }

  // badge is the inline "≈ 8000 Aarhus C" chip for a table cell or a
  // detail line; the tooltip is its title and its accessible description.
  function badge(o, doc) {
    var d = doc || document;
    var el = d.createElement('span');
    el.className = 'obs-approx-badge';
    el.setAttribute('data-testid', 'obs-approx-badge');
    el.setAttribute('title', tooltip(o));
    el.textContent = label(o);
    var sr = d.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = ' (' + tooltip(o) + ')';
    el.appendChild(sr);
    return el;
  }

  // markerElement is the map marker: a dashed, see-through observer dot
  // and the label beside it.
  function markerElement(o, doc) {
    var d = doc || document;
    var el = d.createElement('div');
    el.className = 'obs-approx-marker';
    el.setAttribute('title', tooltip(o));
    var dot = d.createElement('span');
    dot.className = 'obs-approx-dot';
    dot.setAttribute('aria-hidden', 'true');
    var text = d.createElement('span');
    text.className = 'obs-approx-label';
    text.textContent = label(o);
    el.appendChild(dot);
    el.appendChild(text);
    return el;
  }

  // popupElement is the map popup: name, the code, the explanation, last
  // seen and the detail link. No coordinates.
  function popupElement(o, timeAgoFn, doc) {
    var d = doc || document;
    var el = d.createElement('div');
    el.className = 'map-popup obs-approx-popup';
    var h = d.createElement('h3');
    h.textContent = String(o.name || o.id || 'Unknown');
    el.appendChild(h);
    var role = d.createElement('span');
    role.className = 'obs-approx-role';
    role.textContent = 'OBSERVER';
    el.appendChild(role);
    var dl = d.createElement('dl');
    function row(k, v) {
      var dt = d.createElement('dt');
      dt.textContent = k;
      var dd = d.createElement('dd');
      if (typeof v === 'string') dd.textContent = v; else dd.appendChild(v);
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    row('Location', badge(o, d));
    row('Estimated', 'from ' + neighbours(o) + ' (no GPS)');
    row('Last Seen', o.last_seen && timeAgoFn ? String(timeAgoFn(o.last_seen)) : '—');
    el.appendChild(dl);
    var a = d.createElement('a');
    a.className = 'obs-approx-link';
    a.href = '#/observers/' + encodeURIComponent(String(o.id || ''));
    a.textContent = 'View Detail →';
    el.appendChild(a);
    return el;
  }

  // mapEntries is the observers the Map draws as approximate markers: placed,
  // with no position of their own, and not already shown as a node (by
  // lowercase key in shownKeys). O(n), one Set lookup each.
  function mapEntries(observers, shownKeys) {
    var out = [];
    if (!observers) return out;
    for (var i = 0; i < observers.length; i++) {
      var o = observers[i];
      if (!isApprox(o) || (o.lat && o.lon)) continue;
      if (o.id && shownKeys && shownKeys.has(String(o.id).toLowerCase())) continue;
      out.push({ obs: o, lat: o.approxLat, lon: o.approxLon });
    }
    return out;
  }

  var api = { isApprox: isApprox, label: label, neighbours: neighbours, tooltip: tooltip, badge: badge, markerElement: markerElement, popupElement: popupElement, mapEntries: mapEntries };
  if (typeof window !== 'undefined') window.ObserverApprox = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
