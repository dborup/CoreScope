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
 *
 * #1122 M3: an IATA code no longer keeps an observer off the placement (a
 * region code is far too coarse to be a position). The wardriving observer
 * table (analytics.js) shows the same chip for its rows with positionSource
 * "postnummer"; those carry no coordinates at all (hasPlacement, fillSlots).
 *
 * The switch is estimatedPositions.observers (EstimatedPositions.
 * observersEnabled in roles.js), not estimatedPositions.enabled: an
 * instance with the other estimates off still draws these placements.
 */
(function () {
  'use strict';

  // placementOn is the operator's estimatedPositions.observers switch
  // (roles.js), independent of the other estimates; without roles.js the
  // server's response decides alone.
  function placementOn() {
    var EP = typeof window !== 'undefined' && window.EstimatedPositions;
    return !EP || typeof EP.observersEnabled !== 'function' || EP.observersEnabled() !== false;
  }

  // placed and drawable are hasPlacement and isApprox without the switch,
  // for the loops below, which read it once.
  function placed(o) {
    return !!(o && o.positionSource === 'postnummer' && o.approxPostnummer && o.approxPostnummer.code);
  }
  function drawable(o) {
    return placed(o) && Number.isFinite(o.approxLat) && Number.isFinite(o.approxLon);
  }

  // hasPlacement reports whether o is placed at a postnummer, with or
  // without a point to draw it at (a wardriving row has none).
  function hasPlacement(o) {
    return placementOn() && placed(o);
  }

  // isApprox reports whether o carries a usable postnummer placement with
  // a point to draw it at (/api/observers approxLat/approxLon).
  function isApprox(o) {
    return placementOn() && drawable(o);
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

  // estimateNote is the explanation spelled out as visible text, for where
  // the tooltip cannot be seen (touch): "Estimated from N neighbours (no GPS)".
  function estimateNote(o) {
    return 'Estimated from ' + neighbours(o) + ' (no GPS)';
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
    if (!observers || !placementOn()) return out;
    for (var i = 0; i < observers.length; i++) {
      var o = observers[i];
      if (!drawable(o) || (o.lat && o.lon)) continue;
      if (o.id && shownKeys && shownKeys.has(String(o.id).toLowerCase())) continue;
      out.push({ obs: o, lat: o.approxLat, lon: o.approxLon });
    }
    return out;
  }

  // fillSlots puts the chip into every [data-obs-approx-slot="<i>"] under
  // root, for rows[i]; a slot whose row has no placement gets a dash. The
  // caller's HTML string carries only the numeric index, so no name is ever
  // parsed as HTML. Returns how many chips it placed.
  // Each chip is followed by its estimateNote, which CSS shows only where a
  // pointer cannot hover (no title there); it is aria-hidden because the
  // chip's .sr-only text already carries it.
  function fillSlots(root, rows, doc) {
    if (!root || !root.querySelectorAll) return 0;
    var d = doc || document;
    var slots = root.querySelectorAll('[data-obs-approx-slot]');
    var on = placementOn();
    var n = 0;
    for (var i = 0; i < slots.length; i++) {
      var raw = slots[i].getAttribute('data-obs-approx-slot');
      var idx = /^[0-9]+$/.test(String(raw)) ? Number(raw) : -1;
      var o = rows && idx >= 0 && idx < rows.length ? rows[idx] : null;
      if (on && placed(o)) {
        slots[i].textContent = '';
        slots[i].appendChild(badge(o, d));
        var note = d.createElement('span');
        note.className = 'text-muted obs-approx-note obs-approx-touch-note';
        note.setAttribute('aria-hidden', 'true');
        note.textContent = estimateNote(o);
        slots[i].appendChild(note);
        n++;
      } else {
        slots[i].textContent = '—';
      }
    }
    return n;
  }

  var api = { hasPlacement: hasPlacement, fillSlots: fillSlots, isApprox: isApprox, label: label, neighbours: neighbours, tooltip: tooltip, estimateNote: estimateNote, badge: badge, markerElement: markerElement, popupElement: popupElement, mapEntries: mapEntries };
  if (typeof window !== 'undefined') window.ObserverApprox = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
