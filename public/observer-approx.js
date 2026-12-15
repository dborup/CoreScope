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

  // ---- #1182: the observer's Position state (GPS / ≈ postnummer / None) ----
  // One rule for the Observers list, the slide-over, the detail page and My
  // Mesh (and #1183's score). GPS is the server's hasPosition (its own
  // observerHasRealPosition: not 0,0, NaN or out of range); only a real
  // `true` counts, so a 0,0 row or a string never reads as GPS. GPS always
  // wins over an estimate.

  var POSITION_STATES = { gps: 1, approx: 1, none: 1 };
  var RANK = { none: 0, approx: 1, gps: 2 };
  var SVG_NS = 'http://www.w3.org/2000/svg';
  // The owner-guide section the help links to. Docs are not served by the
  // app, so it is the repository copy: window.SOURCE_REPO_URL (nav-drawer.js,
  // the one place the repository URL lives; the drawer's releases link uses
  // it too) on its default branch (HEAD).
  var GUIDE_PATH = '/blob/HEAD/docs/user-guide/owner-guide.md#set-your-observers-position';
  function guideUrl() {
    var repo = typeof window !== 'undefined' && window.SOURCE_REPO_URL;
    return typeof repo === 'string' && /^https:\/\//.test(repo) ? repo + GUIDE_PATH : '';
  }
  var CONFIG_URL = 'https://config.meshcore.io';
  var NONE_LABEL = 'No position — how to set it';

  // stateOf is the one classification rule; `on` is placementOn(), read
  // once per pass by the callers that loop.
  function stateOf(o, on) {
    if (o && o.hasPosition === true) return 'gps';
    if (on && placed(o)) return 'approx';
    return 'none';
  }

  // positionState(o) -> 'gps' | 'approx' | 'none'.
  function positionState(o) { return stateOf(o, placementOn()); }

  // positionRank(o) -> 2/1/0, the Position column's sort value: ascending
  // puts None first, so an owner finds it.
  function positionRank(o) { return RANK[positionState(o)]; }

  // positionCounts(list) -> {gps, approx, none}, one pass.
  function positionCounts(list) {
    var c = { gps: 0, approx: 0, none: 0 };
    var on = placementOn();
    for (var i = 0; list && i < list.length; i++) c[stateOf(list[i], on)]++;
    return c;
  }

  // matchesPosition(o, filter) -> true with no filter, else o's state is it.
  function matchesPosition(o, filter) {
    return !filter || positionState(o) === filter;
  }

  // positionPass(list, filter) -> {rows, counts}: the Observers page's
  // pass. counts are over the whole list (the region's observers), so
  // "N without position" does not drop to 0 while ?position=gps or
  // ?position=approx is on; rows are the ones matching the filter, in
  // order (the list itself with no filter). O(n).
  function positionPass(list, filter) {
    var arr = list || [];
    var counts = positionCounts(arr);
    var rows = filter ? arr.filter(function (o) { return matchesPosition(o, filter); }) : arr;
    return { rows: rows, counts: counts };
  }

  function hashParams(hash) {
    var q = String(hash || '');
    var at = q.indexOf('?');
    return { base: at < 0 ? q : q.slice(0, at), params: new URLSearchParams(at < 0 ? '' : q.slice(at + 1)) };
  }

  // parsePositionFilter(hash) -> 'gps' | 'approx' | 'none' | null, from the
  // hash's ?position=. Anything else is ignored.
  function parsePositionFilter(hash) {
    var v = String(hashParams(hash).params.get('position') || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(POSITION_STATES, v) ? v : null;
  }

  // withPositionFilter(hash, state) -> the hash with ?position= set to a
  // known state, or removed; the other params are kept in their order.
  function withPositionFilter(hash, state) {
    return withHashParams(hash, { position: Object.prototype.hasOwnProperty.call(POSITION_STATES, String(state)) ? state : null });
  }

  // withHashParams(hash, {name: value|null}) -> the hash with each param set
  // (or removed for null); the other params are kept in their order. Shared
  // with #1183's ?sort= deep link.
  function withHashParams(hash, set) {
    var h = hashParams(hash);
    for (var k in set) {
      if (!Object.prototype.hasOwnProperty.call(set, k)) continue;
      if (set[k] == null) h.params.delete(k); else h.params.set(k, set[k]);
    }
    var qs = h.params.toString();
    return h.base + (qs ? '?' + qs : '');
  }

  function icon(d, id) {
    var svg = d.createElementNS ? d.createElementNS(SVG_NS, 'svg') : d.createElement('svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = d.createElementNS ? d.createElementNS(SVG_NS, 'use') : d.createElement('use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#' + id);
    svg.appendChild(use);
    return svg;
  }

  // The observer each help button opens the help for. A WeakMap, so a
  // re-rendered table's old buttons are collected with it.
  var _helpFor = typeof WeakMap === 'function' ? new WeakMap() : null;

  // helpButton is a real <button> that opens the help for o. It has no
  // listener of its own: onHelpEvent below, one capture listener on the
  // document, handles every help button on every surface.
  function helpButton(d, o, cls) {
    var btn = d.createElement('button');
    btn.type = 'button';
    btn.className = 'obs-position-help-btn ' + cls;
    btn.setAttribute('data-observer-id', String((o && o.id) || ''));
    if (_helpFor) _helpFor.set(btn, o);
    return btn;
  }

  // helpTarget(node) -> the help button node is (or is inside), or null.
  // The deepest target is the badge's .sr-only text: 3 levels.
  function helpTarget(node) {
    for (var i = 0; node && i < 4; i++, node = node.parentNode) {
      if (_helpFor && _helpFor.has(node)) return node;
    }
    return null;
  }

  // onHelpEvent is the delegated handler, in the capture phase so it runs
  // before the table row's or the My Mesh card's own handlers: a click opens
  // the help, and the click and Enter/Space are stopped there, so the row or
  // card never navigates (stopPropagation leaves the button's own Enter/Space
  // activation alone, which then arrives here as a click).
  function onHelpEvent(e) {
    var btn = helpTarget(e && e.target);
    if (!btn) return;
    if (e.type === 'keydown') {
      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    api._open(btn, _helpFor.get(btn));
  }

  // gpsLabel(o) -> "<code> <town>" when the record carries the postnummer
  // of the observer's own position (#1221: o.postnummer, on the list and the
  // detail), else "GPS", so the field is never empty. Plain text: no ≈ and
  // no chip, so it never reads as an estimate; the title tooltip (and the
  // detail page's GPS icon) say where the position comes from.
  function gpsLabel(o) {
    var p = o && o.postnummer;
    var area = p && typeof p === 'object' ? (String(p.code || '') + ' ' + String(p.name || '')).trim() : '';
    return area || 'GPS';
  }

  // positionMapHash(o) -> the Map link for a GPS observer (#1221): the
  // observer itself and the postnummer area it is in
  // ("#/map?observer=<id>&showpostnr=4760"), or only the observer when it
  // has no postnummer ("#/map?observer=<id>"); null for ≈, None or no id.
  // The Map fits the area and the observer and opens the observer's popup
  // (map.js ?observer=). showpostnr only shows the area (owner decision,
  // review F5): unlike ?postnr= it is not the DAGI filter, so the viewer's
  // saved area and the node scope stay as they were.
  function positionMapHash(o) {
    if (!o || o.id == null || o.id === '' || positionState(o) !== 'gps') return null;
    var q = new URLSearchParams();
    var code = o.postnummer && typeof o.postnummer === 'object' ? String(o.postnummer.code || '') : '';
    q.set('observer', String(o.id));
    if (code) q.set('showpostnr', code);
    return '#/map?' + q.toString();
  }

  // positionCell(o, doc, host?, opts?) -> the Position content: the GPS
  // position's postnummer and town, else "GPS" (gpsLabel; opts.gpsArea ===
  // false keeps plain "GPS"), the ≈ chip (opens the help) or the None button (opens the
  // help). Built as DOM. opts.mapLink: the GPS text is a link to the Map
  // (positionMapHash, #1221); only where the surrounding element is not
  // itself a link or a row that navigates (the detail card, the slide-over).
  // The GPS and warning icons are a CSS mask on a ::before (style.css), not
  // an <svg><use>. With `host` (an Observers table cell, one per row) the
  // content goes straight into host, with no wrapper and no icons
  // (.obs-position-lean): #1182 review F1 measured the per-row wrapper and
  // icons as the table's render regression. Returns the wrapper (or host).
  function positionCell(o, doc, host, opts) {
    var d = doc || document;
    var state = positionState(o);
    var wrap = host || d.createElement('span');
    wrap.className = host ? 'obs-position-lean' : 'obs-position obs-position-is-' + state;
    wrap.setAttribute('data-position', state);
    if (state === 'gps') {
      wrap.setAttribute('title', 'Position from the observer’s own adverts');
      var text = opts && opts.gpsArea === false ? 'GPS' : gpsLabel(o);
      var href = opts && opts.mapLink ? positionMapHash(o) : null;
      if (href) {
        var a = d.createElement('a');
        a.className = 'obs-position-map-link';
        a.setAttribute('href', href);
        a.setAttribute('aria-label', text + ' — show on the map');
        a.textContent = text;
        wrap.textContent = '';
        wrap.appendChild(a);
      } else {
        wrap.textContent = text;
      }
    } else if (state === 'approx') {
      var ab = helpButton(d, o, 'obs-position-approx-btn');
      ab.setAttribute('title', 'Estimated position — how to set a real one');
      ab.appendChild(badge(o, d));
      wrap.appendChild(ab);
    } else {
      var nb = helpButton(d, o, 'obs-position-none');
      nb.setAttribute('aria-label', NONE_LABEL);
      nb.setAttribute('title', NONE_LABEL);
      nb.textContent = 'None';
      wrap.appendChild(nb);
    }
    return wrap;
  }

  // safeLink keeps only an http(s) URL (an operator setting).
  function safeLink(u) {
    return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : '';
  }

  function guideLinks() {
    var F = typeof window !== 'undefined' && window.DagiFilter;
    try { return F && typeof F.gapLinks === 'function' ? F.gapLinks() : {}; } catch (e) { return {}; }
  }

  // helpContent(o, doc, links?) -> the help's body, as DOM: why a position
  // matters, the repeater/room server and companion steps (MeshCore
  // docs/cli_commands.md and docs/faq.md, companion NodePrefs
  // advert_loc_policy = 0), the IATA note and the guide links. `links` is
  // {observerGuideUrl}; it defaults to the operator's DAGI gap links.
  function helpContent(o, doc, links) {
    var d = doc || document;
    var root = d.createElement('div');
    root.className = 'obs-pos-help-body';
    function el(tag, cls, text) {
      var e = d.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    // A paragraph from parts: strings are text, ['code', s] is a <code>.
    function para(tag, parts, cls) {
      var p = el(tag, cls);
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (typeof part === 'string') p.appendChild(d.createTextNode(part));
        else if (part[0] === 'code') p.appendChild(el('code', null, part[1]));
        else p.appendChild(part[1]);
      }
      return p;
    }
    function link(href, text) {
      var a = el('a', null, text);
      a.href = href;
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      return a;
    }
    var name = String((o && (o.name || o.id)) || 'This observer');
    var state = positionState(o);
    root.appendChild(el('p', 'obs-pos-help-lead', state === 'approx'
      ? name + ' is shown at an estimated position.'
      : name + ' has no position.'));
    if (state === 'approx') {
      var n = Math.max(0, Math.floor(Number(o.approxNeighborCount) || 0));
      root.appendChild(el('p', 'obs-pos-help-estimate', 'This is an estimate from ' + n + (n === 1 ? ' neighbour' : ' neighbours') + '; set a real position to replace it.'));
      root.appendChild(helpNeighbours(o, d));
    }
    root.appendChild(el('p', null, 'Without a position the observer is not on the map, and distance and coverage features leave it out.'));

    root.appendChild(el('h4', null, 'Repeater or room server'));
    var rl = el('ol');
    rl.appendChild(para('li', ['Set the position in decimal degrees: ', ['code', 'set lat 55.6761'], ' and ', ['code', 'set lon 12.5683'],
      '. Or connect over USB at ', ['a', link(CONFIG_URL, 'config.meshcore.io')], ' and set the location there.']));
    rl.appendChild(para('li', ['Send an advert with ', ['code', 'advert'], ', or wait for the automatic one (up to 12 h).']));
    rl.appendChild(para('li', ['Still missing? ', ['code', 'get advert.loc'], ' must not say ', ['code', 'none'], '; set it with ', ['code', 'set advert.loc prefs'], '.']));
    root.appendChild(rl);

    root.appendChild(el('h4', null, 'Companion'));
    var cl = el('ol');
    cl.appendChild(el('li', null, 'Set the position in the MeshCore app, and turn on sharing your location in adverts (it is off by default).'));
    cl.appendChild(el('li', null, 'Send an advert from the app.'));
    root.appendChild(cl);

    root.appendChild(el('p', 'obs-pos-help-note text-muted', 'The uploader’s IATA code is only a region, not a position.'));

    var foot = el('p', 'obs-pos-help-links');
    var guide = guideUrl();
    if (guide) foot.appendChild(link(guide, 'Full guide →'));
    var setup = safeLink((links || guideLinks() || {}).observerGuideUrl);
    if (setup) {
      if (guide) foot.appendChild(d.createTextNode(' · '));
      foot.appendChild(link(setup, 'Set up an observer'));
    }
    root.appendChild(foot);
    return root;
  }

  var _openDialog = null;

  // openSheet(anchor, {title, body, testid, topic, refind}) shows a modal
  // <dialog>: a small dialog on desktop, a bottom sheet on a phone (CSS).
  // Escape, the close button and a backdrop click close it; focus returns
  // to `anchor`, or to refind() when a list refresh replaced it. One sheet
  // at a time: opening another closes this one. Shared by the Position help
  // (#1182) and #1183's score breakdown and help topics.
  function openSheet(anchor, opts) {
    var d = document;
    // Detach the replaced sheet now: the browser fires its `close` event as
    // a queued task, so removal in that handler alone leaves it in the DOM
    // for a moment. Its late handler is then a no-op (_openDialog is the
    // new sheet, so it neither clears it nor moves the focus).
    if (_openDialog) {
      var prev = _openDialog;
      prev.close();
      if (prev.parentNode) prev.parentNode.removeChild(prev);
    }
    var dlg = d.createElement('dialog');
    dlg.className = 'obs-pos-help';
    dlg.setAttribute('data-testid', opts.testid || 'obs-help');
    if (opts.topic) dlg.setAttribute('data-topic', opts.topic);
    var titleId = 'obsHelpTitle' + (++_sheetSeq);
    dlg.setAttribute('aria-labelledby', titleId);
    var head = d.createElement('div');
    head.className = 'obs-pos-help-head';
    var h = d.createElement('h3');
    h.id = titleId;
    h.textContent = opts.title;
    var close = d.createElement('button');
    close.type = 'button';
    close.className = 'obs-pos-help-close';
    close.setAttribute('aria-label', 'Close');
    close.appendChild(icon(d, 'ph-x'));
    close.addEventListener('click', function () { dlg.close(); });
    head.appendChild(h);
    head.appendChild(close);
    dlg.appendChild(head);
    dlg.appendChild(opts.body);
    function onHash() { dlg.close(); }
    dlg.addEventListener('click', function (e) { if (e.target === dlg) dlg.close(); });
    // Escape closes this dialog only: stop it here (no preventDefault, so
    // the native cancel still runs), or SlideOver's document-level Escape
    // handler closes the slide-over the help was opened from as well.
    dlg.addEventListener('keydown', function (e) { if (e.key === 'Escape') e.stopPropagation(); });
    dlg.addEventListener('close', function () {
      window.removeEventListener('hashchange', onHash);
      if (_openDialog === dlg) _openDialog = null;
      if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
      // Another sheet opened from this one takes the focus itself.
      if (_openDialog) return;
      var back = anchor && anchor.isConnected ? anchor : null;
      if (!back && typeof opts.refind === 'function') back = opts.refind();
      if (back) back.focus();
    });
    window.addEventListener('hashchange', onHash);
    d.body.appendChild(dlg);
    _openDialog = dlg;
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    close.focus();
    return dlg;
  }
  var _sheetSeq = 0;

  // openPositionHelp(anchor, o) shows the Position help in the sheet; focus
  // returns to the button that opened it (or its re-rendered twin after a
  // list refresh).
  function openPositionHelp(anchor, o) {
    var id = String((o && o.id) || '');
    return openSheet(anchor, {
      title: positionState(o) === 'approx' ? 'Set a real position' : 'How to set your observer’s position',
      body: helpContent(o, document),
      testid: 'obs-position-help',
      topic: 'position',
      refind: function () {
        return id && window.CSS && CSS.escape ? document.querySelector('.obs-position-help-btn[data-observer-id="' + CSS.escape(id) + '"]') : null;
      },
    });
  }

  // #1197 M2: what an estimate rests on, for the detail page's Position
  // card. The data is GET /api/observers/{id}'s approxNeighbors (strongest
  // first, weightPct in whole per cent, distanceKm from the marker shown)
  // and approxSpreadKm (#1197 M1): no request of its own. The server leaves
  // approxNeighbors out when the list is withheld (a neighbour hidden since
  // the last rebuild); the card then keeps the count only, as before.
  function num(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  // placementSummary is "Estimated from N neighbours · spread X km"; the
  // spread is left out for one neighbour (it is always 0 there).
  function placementSummary(o) {
    var n = Math.max(0, Math.floor(num(o.approxNeighborCount)));
    var s = 'Estimated from ' + neighbours(o);
    return n > 1 ? s + ' · spread ' + num(o.approxSpreadKm).toFixed(1) + ' km' : s;
  }

  // placementMeta is one row's second line: "N packets heard · W% · X km
  // from the marker".
  function placementMeta(nb) {
    return plural(Math.max(0, Math.floor(num(nb.count))), 'packet heard', 'packets heard') +
      ' · ' + Math.round(num(nb.weightPct)) + '%' +
      ' · ' + num(nb.distanceKm).toFixed(1) + ' km from the marker';
  }

  function placementRow(nb, d) {
    var pk = String(nb.pubkey || '');
    var li = d.createElement('li');
    li.className = 'obs-placement-row';
    var a = d.createElement('a');
    a.className = 'obs-placement-name';
    a.setAttribute('href', '#/nodes/' + encodeURIComponent(pk));
    a.textContent = neighbourName(nb);
    var meta = d.createElement('span');
    meta.className = 'obs-placement-meta';
    meta.textContent = placementMeta(nb);
    li.appendChild(a);
    li.appendChild(meta);
    return li;
  }

  // placementList(o, doc, {open}) is the <details id="obs-placement">, closed
  // unless opts.open (the ?section=obs-placement deep link), or null when o
  // is not an estimate or its list is withheld or empty.
  function placementList(o, doc, opts) {
    var list = o && o.approxNeighbors;
    if (positionState(o) !== 'approx' || !Array.isArray(list) || !list.length) return null;
    var d = doc || document;
    var det = d.createElement('details');
    det.className = 'obs-placement';
    det.id = 'obs-placement';
    det.setAttribute('data-testid', 'obs-placement');
    det.setAttribute('tabindex', '-1');
    det.open = !!(opts && opts.open);
    var summary = d.createElement('summary');
    summary.className = 'obs-placement-summary';
    summary.textContent = placementSummary(o);
    var ol = d.createElement('ol');
    ol.className = 'obs-placement-list';
    for (var i = 0; i < list.length; i++) ol.appendChild(placementRow(list[i] || {}, d));
    var note = d.createElement('p');
    note.className = 'text-muted obs-placement-note';
    note.textContent = 'The marker sits on the postnummer’s point, not the raw estimate.';
    det.appendChild(summary);
    det.appendChild(ol);
    det.appendChild(note);
    return det;
  }

  // #1197 M4: the strongest neighbours in the ≈ help and on My Mesh, from
  // GET /api/observers/approx-neighbors?ids=…&limit=3 (#1197 M1). Nothing
  // is asked until the help opens (or My Mesh draws an estimated observer's
  // card), so the list's payload and requests stay as they were. Answers
  // are kept per observer for 60 s, at most 50 of them; a withheld list
  // (the observer absent from the answer) is kept as null, a failed
  // request is not kept. The help and My Mesh share one cache: the help on
  // a My Mesh card opens from My Mesh's answer.
  var HELP_NEIGHBOURS = 3;
  var NEIGHBOUR_TTL_MS = 60000;
  var NEIGHBOUR_CACHE_MAX = 50;
  var NEIGHBOUR_MAX_IDS = 50; // the endpoint's cap

  // approxNeighborsPath is the request for ids (comma separated, each
  // encoded) with at most limit neighbours each. Shared with the Map
  // (observer-approx-overlay.js, limit 20).
  function approxNeighborsPath(ids, limit) {
    return '/observers/approx-neighbors?ids=' + ids.map(function (id) { return encodeURIComponent(String(id || '')); }).join(',') + '&limit=' + limit;
  }

  // findNeighbourSet is id's entry in an approx-neighbors answer, or null
  // (its list is withheld, or it is unknown, hidden or not placed).
  function findNeighbourSet(resp, id) {
    var list = resp && Array.isArray(resp.observers) ? resp.observers : [];
    var want = String(id || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id || '').toLowerCase() === want) return list[i];
    }
    return null;
  }

  // neighbourName is the name shown for a neighbour: its own, or the first
  // 8 characters of its key.
  function neighbourName(nb) {
    if (nb && nb.name) return String(nb.name);
    return String((nb && nb.pubkey) || '').slice(0, 8) + '…';
  }

  // topNeighbours(set, n) -> {names, more, total}: the n strongest names in
  // order, and how many of the placement's neighbours (neighborCount, over
  // the full list) are not named.
  function topNeighbours(set, n) {
    var list = set && Array.isArray(set.neighbors) ? set.neighbors : [];
    var names = [];
    for (var i = 0; i < list.length && names.length < n; i++) if (list[i]) names.push(neighbourName(list[i]));
    var total = Math.max(list.length, Math.floor(num(set && set.neighborCount)));
    return { names: names, more: Math.max(0, total - names.length), total: total };
  }

  // placedFromText is My Mesh's "A, B, C and N more", or '' when there is
  // nothing to name.
  function placedFromText(set) {
    var top = topNeighbours(set, HELP_NEIGHBOURS);
    if (!top.names.length) return '';
    return top.names.join(', ') + (top.more ? ' and ' + top.more + ' more' : '');
  }

  // neighbourCache({fetch(path) -> Promise, now() -> ms, ttlMs?, max?}):
  //   get(ids) -> Promise<Map(lowercase id -> set | null)>: the fresh
  //     entries from the cache, and ONE request (limit 3) for the rest, at
  //     most 50 ids; rejects when that request fails or is malformed.
  //   peek(id) -> {set} while fresh, else null.
  // Map order is insertion order: a stored entry moves to the end, and the
  // oldest go first past max.
  function neighbourCache(deps) {
    var ttl = deps.ttlMs || NEIGHBOUR_TTL_MS, max = deps.max || NEIGHBOUR_CACHE_MAX;
    var entries = new Map();
    function key(id) { return String(id == null ? '' : id).toLowerCase(); }
    function peek(id) {
      var k = key(id), e = entries.get(k);
      if (!e) return null;
      if (deps.now() - e.at >= ttl) { entries.delete(k); return null; }
      return { set: e.set };
    }
    function put(k, set) {
      entries.delete(k);
      entries.set(k, { set: set, at: deps.now() });
      while (entries.size > max) entries.delete(entries.keys().next().value);
    }
    function get(ids) {
      var out = new Map(), missing = [];
      for (var i = 0; ids && i < ids.length; i++) {
        var k = key(ids[i]);
        if (!k || out.has(k) || missing.indexOf(k) >= 0) continue;
        var hit = peek(k);
        if (hit) out.set(k, hit.set);
        else if (missing.length < NEIGHBOUR_MAX_IDS) missing.push(k);
      }
      if (!missing.length) return Promise.resolve(out);
      var req;
      try { req = Promise.resolve(deps.fetch(approxNeighborsPath(missing, HELP_NEIGHBOURS))); } catch (e) { req = Promise.reject(e); }
      return req.then(function (resp) {
        if (!resp || !Array.isArray(resp.observers)) throw new Error('approx-neighbors: malformed answer');
        for (var j = 0; j < missing.length; j++) {
          var s = findNeighbourSet(resp, missing[j]);
          put(missing[j], s);
          out.set(missing[j], s);
        }
        return out;
      });
    }
    return { get: get, peek: peek, clear: function () { entries.clear(); }, size: function () { return entries.size; } };
  }

  // The page's cache, over app.js's api() (no warm-up retry loop: the help
  // shows its error instead of waiting a minute).
  var _neighbourCache = neighbourCache({
    fetch: function (p) {
      var f = typeof window !== 'undefined' && window.api;
      return typeof f === 'function' ? f(p, { retry503: false }) : Promise.reject(new Error('no api'));
    },
    now: function () { return Date.now(); },
  });

  // neighbourSets(ids) -> Promise<Map(lowercase id -> set | null)>, for My
  // Mesh: one request per render at most.
  function neighbourSets(ids) { return _neighbourCache.get(ids); }

  // fillHelpNeighbours draws the help's section for state: 'loading',
  // 'error', or the observer's set (null: withheld, the section is hidden
  // and the count line above it stays the only word on the neighbours).
  function fillHelpNeighbours(sec, state, o, d) {
    sec.textContent = '';
    sec.hidden = false;
    sec.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    if (state === 'loading' || state === 'error') {
      sec.setAttribute('data-state', state);
      var p = d.createElement('p');
      p.className = 'text-muted';
      p.textContent = state === 'loading' ? 'Loading the neighbours…' : 'Couldn’t load the neighbours.';
      sec.appendChild(p);
      return;
    }
    var top = topNeighbours(state, HELP_NEIGHBOURS);
    if (!top.names.length) {
      sec.setAttribute('data-state', 'withheld');
      sec.hidden = true;
      return;
    }
    sec.setAttribute('data-state', 'ready');
    var names = d.createElement('p');
    names.className = 'obs-pos-help-nbrs-names';
    names.setAttribute('data-testid', 'obs-help-neighbour-names');
    names.textContent = (top.names.length === 1 ? 'Strongest neighbour: ' : 'Strongest neighbours: ') + top.names.join(', ');
    var a = d.createElement('a');
    a.className = 'obs-pos-help-all';
    a.setAttribute('href', '#/observers/' + encodeURIComponent(String(o.id || '')) + '?section=obs-placement');
    a.textContent = 'All ' + plural(top.total, 'neighbour', 'neighbours') + ' →';
    sec.appendChild(names);
    sec.appendChild(a);
  }

  // markDetailRecord(o) -> o. The detail page marks its GET
  // /api/observers/{id} record: the server sends approxNeighbors there, and
  // leaves it out only when the list is withheld (#1197 M1). So the help
  // on a marked record never asks; a marked record without a list is the
  // withheld state. A WeakSet: nothing is added to the record, and a
  // record that is gone is not kept.
  var _detailRecords = typeof WeakSet === 'function' ? new WeakSet() : null;
  function markDetailRecord(o) {
    if (_detailRecords && o && typeof o === 'object') _detailRecords.add(o);
    return o;
  }

  // helpNeighbours(o, doc, cache?) -> the help's neighbour section for a ≈
  // observer. The detail record carries the full list (approxNeighbors) or,
  // when it is withheld, none: either way it needs no request (plan §7,
  // "the detail uses its existing request"). A fresh cache entry is drawn
  // at once; else it shows Loading… and asks once.
  function helpNeighbours(o, doc, cache) {
    var d = doc || document;
    var c = cache || _neighbourCache;
    var sec = d.createElement('div');
    sec.className = 'obs-pos-help-nbrs';
    sec.setAttribute('data-testid', 'obs-help-neighbours');
    if (Array.isArray(o.approxNeighbors)) {
      fillHelpNeighbours(sec, { neighbors: o.approxNeighbors, neighborCount: o.approxNeighborCount }, o, d);
      return sec;
    }
    if (_detailRecords && _detailRecords.has(o)) {
      fillHelpNeighbours(sec, null, o, d);
      return sec;
    }
    var hit = c.peek(o.id);
    if (hit) {
      fillHelpNeighbours(sec, hit.set, o, d);
      return sec;
    }
    fillHelpNeighbours(sec, 'loading', o, d);
    var k = String(o.id || '').toLowerCase();
    c.get([o.id]).then(function (m) {
      fillHelpNeighbours(sec, m.has(k) ? m.get(k) : null, o, d);
    }).catch(function () {
      fillHelpNeighbours(sec, 'error', o, d);
    });
    return sec;
  }

  var api = {
    placementList: placementList, placementSummary: placementSummary,
    approxNeighborsPath: approxNeighborsPath, findNeighbourSet: findNeighbourSet, neighbourName: neighbourName, topNeighbours: topNeighbours,
    placedFromText: placedFromText, neighbourCache: neighbourCache, neighbourSets: neighbourSets, helpNeighbours: helpNeighbours, markDetailRecord: markDetailRecord,
    HELP_NEIGHBOURS: HELP_NEIGHBOURS, NEIGHBOUR_TTL_MS: NEIGHBOUR_TTL_MS, NEIGHBOUR_CACHE_MAX: NEIGHBOUR_CACHE_MAX, _neighbourCache: _neighbourCache,
    hasPlacement: hasPlacement, fillSlots: fillSlots, isApprox: isApprox, label: label, neighbours: neighbours, tooltip: tooltip, estimateNote: estimateNote, badge: badge, markerElement: markerElement, popupElement: popupElement, mapEntries: mapEntries,
    positionState: positionState, positionRank: positionRank, positionCounts: positionCounts, matchesPosition: matchesPosition, positionPass: positionPass,
    parsePositionFilter: parsePositionFilter, withPositionFilter: withPositionFilter, withHashParams: withHashParams,
    positionCell: positionCell, gpsLabel: gpsLabel, positionMapHash: positionMapHash, helpContent: helpContent, openPositionHelp: openPositionHelp, openSheet: openSheet,
    guideUrl: guideUrl, GUIDE_PATH: GUIDE_PATH, NONE_LABEL: NONE_LABEL,
    _open: openPositionHelp, _onHelpEvent: onHelpEvent,
  };
  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('click', onHelpEvent, true);
    document.addEventListener('keydown', onHelpEvent, true);
  }
  // #1182: one module, two names. ObserverPosition is the Position state and
  // its help; ObserverApprox (#1122) is kept for the map and wardriving.
  if (typeof window !== 'undefined') { window.ObserverApprox = api; window.ObserverPosition = api; }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
