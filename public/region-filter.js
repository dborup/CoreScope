/* === CoreScope — region-filter.js (shared region filter component) === */
'use strict';

(function () {
  var LS_KEY = 'meshcore-region-filter';
  var _regions = {};       // { code: label }
  var _groups = [];        // #416: [{ name, codes[] }] quick picks, [] = none
  var _selected = null;    // Set of selected region codes, null = all
  var _listeners = [];
  var _container = null;
  var _loaded = false;
  var _urlBeforeLoad = false; // #531: the selection came from a link before regions loaded
  // #2069: the selection is a link's ?region= (not the saved one): it filters
  // the page the link opened and is never saved. A page whose link has no
  // region restores the saved selection; a choice in the control ends it.
  var _linked = false;

  function loadFromStorage() {
    try {
      var stored = JSON.parse(localStorage.getItem(LS_KEY));
      if (Array.isArray(stored) && stored.length > 0) return new Set(stored);
    } catch (e) { /* ignore */ }
    return null; // null = all selected
  }

  function saveToStorage() {
    if (!_selected) {
      localStorage.removeItem(LS_KEY);
    } else {
      localStorage.setItem(LS_KEY, JSON.stringify(Array.from(_selected)));
    }
  }

  _selected = loadFromStorage();

  // #556: choices made in the control (or by Clear) in this tab, counted in
  // sessionStorage so the count outlives a reload, as history entries do.
  // Each history entry whose link ?region= was applied records the count at
  // that moment in its history.state (as Analytics records its view, #208).
  var CHOICES_KEY = 'meshcore-region-choices';
  var LINK_STATE_KEY = 'regionLinkChoices';
  var _choices = 0;
  try { _choices = Number(sessionStorage.getItem(CHOICES_KEY)) || 0; } catch (e) { /* storage blocked */ }

  function noteChoice() {
    _choices++;
    try { sessionStorage.setItem(CHOICES_KEY, String(_choices)); } catch (e) { /* storage blocked */ }
  }

  function historyState() {
    var st = window.history && window.history.state;
    return st && typeof st === 'object' ? st : null;
  }

  /** The current entry's history.state with the choice count recorded;
   *  other keys are kept and the URL is left as it is. */
  function markLinkApplied() {
    var st = historyState();
    if (st && st[LINK_STATE_KEY] === _choices) return;
    var next = {};
    if (st) Object.keys(st).forEach(function (k) { next[k] = st[k]; });
    next[LINK_STATE_KEY] = _choices;
    try { window.history.replaceState(next, ''); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** Fetch regions from server.
   *  #416: the optional quick-pick groups come from their own endpoint,
   *  asked for in parallel so the groups cost no extra round trip, and with
   *  its own failure path — a deployment whose server predates the endpoint,
   *  or an operator who configured no groups, must get exactly the control
   *  this component rendered before. */
  async function fetchRegions() {
    if (_loaded) return _regions;
    var groupsReq = fetch('/api/config/regions/groups')
      .then(function (r) { return r.json(); })
      .catch(function () { return []; });
    try {
      var data = await fetch('/api/config/regions').then(function (r) { return r.json(); });
      _regions = data || {};
      _loaded = true;
      // If stored selection has codes no longer valid, clean up
      if (_selected) {
        _selected = knownCodes(Array.from(_selected));
        if (!_linked) saveToStorage();
        // #531: a link's codes are checked here on a fresh load, after pages
        // may already have fetched with them. A dropped code matches no
        // observer (the region list holds every observer's IATA), so only a
        // fall back to all regions changes what they show: tell them once.
        if (_urlBeforeLoad && !_selected) notify();
      }
      _urlBeforeLoad = false;
    } catch (e) {
      _regions = {};
    }
    // No try/catch here on purpose: a failed request, a non-JSON body and a
    // body that is not a list of groups are all turned into [] by the
    // request's own catch and by normalizeGroups, so a swallow-everything
    // wrapper would only hide a real defect in one of them.
    _groups = normalizeGroups(await groupsReq);
    return _regions;
  }

  /** Region codes keyed by their upper-case form: codes match
   *  case-insensitively, as the server does. */
  function regionsByUpper() {
    var byUpper = {};
    Object.keys(_regions).forEach(function (c) { byUpper[String(c).toUpperCase()] = c; });
    return byUpper;
  }

  /** The configured codes among `codes`, in their configured spelling (codes
   *  match case-insensitively, as the server does). null when none is. */
  function knownCodes(codes) {
    var byUpper = regionsByUpper();
    var kept = new Set();
    codes.forEach(function (c) {
      var known = byUpper[String(c).toUpperCase()];
      if (known) kept.add(known);
    });
    return kept.size > 0 ? kept : null;
  }

  /**
   * #416: the groups the control will offer, from the server's answer.
   *
   * The server already drops malformed entries and codes no observer
   * reports, so this is a guard rather than a second implementation of the
   * rules: a response that is not a list of {name, codes[]} is ignored, and
   * every code is matched against the region list this component just
   * loaded. That last step is what makes the two parallel responses safe to
   * combine — a code can disappear between them (the region list is partly
   * the set of observer IATAs in the database), and a quick pick for a code
   * no pill offers would be a filter the user cannot undo by clicking.
   *
   * Codes take the spelling the region list uses, so a group's selection
   * compares equal to one assembled by clicking pills. A group left with no
   * code is dropped, not rendered as a button that does nothing.
   */
  function normalizeGroups(list) {
    if (!Array.isArray(list)) return [];
    var byUpper = regionsByUpper();
    var out = [];
    list.forEach(function (g) {
      if (!g || typeof g.name !== 'string' || !Array.isArray(g.codes)) return;
      var seen = {};
      var codes = [];
      g.codes.forEach(function (c) {
        var known = byUpper[String(c).trim().toUpperCase()];
        if (!known || seen[known]) return;
        seen[known] = true;
        codes.push(known);
      });
      if (codes.length > 0) out.push({ name: g.name, codes: codes });
    });
    return out;
  }

  /** #416: the groups on offer, as a copy callers cannot mutate. */
  function getGroups() {
    return _groups.map(function (g) { return { name: g.name, codes: g.codes.slice() }; });
  }

  /** Two selections (Set or null for all regions) hold the same regions. */
  function sameSelection(a, b) {
    if (!a || !b) return !a && !b;
    if (a.size !== b.size) return false;
    var same = true;
    a.forEach(function (c) { if (!b.has(c)) same = false; });
    return same;
  }

  function notify() {
    var sel = getSelected();
    _listeners.forEach(function (fn) { fn(sel); });
  }

  function decodeParam(s) {
    try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s; }
  }

  /** #531: the codes in the hash-query `region` parameter (the first one if
   *  repeated), trimmed, without empty entries or repeats. null when there is
   *  no parameter or it holds no code. "All" in any case is the server's
   *  catch-all (#770): it is dropped, and a parameter holding only that
   *  gives [] (all regions). */
  function parseUrlRegions(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    if (q < 0) return null;
    var raw = null;
    h.slice(q + 1).split('&').some(function (pair) {
      var eq = pair.indexOf('=');
      if (decodeParam(eq < 0 ? pair : pair.slice(0, eq)) !== 'region') return false;
      raw = eq < 0 ? '' : decodeParam(pair.slice(eq + 1));
      return true;
    });
    if (raw == null) return null;
    var seen = new Set();
    var codes = [];
    var all = false;
    raw.split(',').forEach(function (c) {
      c = c.trim();
      if (c.toUpperCase() === 'ALL') all = true;
      else if (c && !seen.has(c.toUpperCase())) { seen.add(c.toUpperCase()); codes.push(c); }
    });
    return codes.length > 0 || all ? codes : null;
  }

  /** #531: after a change in the control, a `region` parameter already in the
   *  hash follows the selection (removed for all regions), with replaceState
   *  and the other parameters kept, so a stale link value cannot override the
   *  choice on Back or reload. A hash without one is left alone, unless
   *  `opts.add` is set (#1033: Channels always carries its selection). */
  function syncUrlRegion(opts) {
    if (!window.URLState || !window.location || !window.history) return;
    var hash = window.location.hash;
    if (!(opts && opts.add) && !Object.prototype.hasOwnProperty.call(URLState.parseHash(hash).params, 'region')) return;
    var next = URLState.updateHashParams({ region: getRegionParam() }, hash);
    if (next === hash) return;
    try { window.history.replaceState(window.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** The saved selection, its unknown codes dropped once regions load. */
  function savedSelection() {
    var s = loadFromStorage();
    return s && _loaded ? knownCodes(Array.from(s)) : s;
  }

  /** #2069: after a link's selection, the saved one again. Returns whether
   *  the selection changed (listeners told once). */
  function restoreSaved() {
    _linked = false;
    var next = savedSelection();
    if (sameSelection(_selected, next)) return false;
    _selected = next;
    notify();
    return true;
  }

  /**
   * #531, #2069: make a link's ?region= the selection on the page it opens,
   * never saved (a link that names the saved selection changes nothing).
   * The router calls this after the old page's destroy() and before the new
   * page's init(), so the new page's first region-dependent fetch (Live's
   * early node fetch included) already carries it. No parameter, or one
   * with no code, keeps the selection, or after a link restores the saved
   * one (the menu's plain links); "All" selects all regions. Once regions
   * are loaded unknown codes are dropped, and none left means all regions;
   * before that, fetchRegions() drops them. Listeners hear a genuine change
   * once. Returns whether the selection changed.
   * #556: an entry whose link was applied before a later choice in the
   * control keeps that choice on Back/Forward or reload. A new entry (a
   * link, a first load) has no record, so its link still wins.
   */
  function syncFromUrl(hash) {
    var codes = parseUrlRegions(hash);
    var st = historyState();
    var chosenSince = st && typeof st[LINK_STATE_KEY] === 'number' && st[LINK_STATE_KEY] < _choices;
    if (!codes || chosenSince) return _linked ? restoreSaved() : false;
    markLinkApplied();
    var next = codes.length === 0 ? null : _loaded ? knownCodes(codes) : new Set(codes);
    _urlBeforeLoad = !_loaded;
    _linked = !sameSelection(next, savedSelection());
    if (sameSelection(_selected, next)) return false;
    _selected = next;
    notify();
    return true;
  }

  /**
   * #416: the one place a new selection is saved, rendered, put in the URL
   * and announced, so a quick pick and a click on a pill travel the same
   * path and a page refetches once either way. #531's syncUrlRegion runs
   * here, before listeners hear of the change, which is what gives the
   * quick picks URL state with no code of their own.
   *
   * An unchanged selection re-renders (the dropdown's own checkboxes have
   * already toggled themselves, so the markup has to be put back) but saves
   * nothing, touches no URL and tells nobody: picking the group already
   * shown, or clearing a filter that is already clear, must not make every
   * listening page fetch again. Returns whether the selection changed.
   */
  function applySelection(next, container) {
    // #556: every user choice counts, changed or not, so an older entry's
    // link cannot override it on Back.
    noteChoice();
    return holdMenuDuring(container, function () {
      if (sameSelection(_selected, next)) {
        // #2069: a pick of what a link already shows is a choice: saved.
        if (_linked) { _linked = false; saveToStorage(); }
        refresh(container);
        return false;
      }
      _linked = false;
      _selected = next;
      saveToStorage();
      refresh(container);
      syncUrlRegion();
      notify();
      return true;
    });
  }

  /**
   * #1033: keep an open dropdown menu where it is on the screen while a
   * change made in it runs. The change can move the trigger: the trigger
   * label changes width (Channels' trigger is right-aligned, so the menu
   * slid sideways), and a page's listener can re-lay out around it
   * (Packets shows its "Clear" button, which pushed the menu 48 px down).
   * Either way the rows moved under the finger, and a quick second tap hit
   * the wrong row. The page listeners re-lay out synchronously, so the menu
   * is put back right after the change, before the next paint. A resize
   * still re-places it from scratch (watchMenu).
   */
  function holdMenuDuring(container, change) {
    var menu = container && container.querySelector ? container.querySelector('.region-dropdown-menu') : null;
    var before = menu && !menu.hidden && menu.getBoundingClientRect ? menu.getBoundingClientRect() : null;
    var result = change();
    if (!before || menu.hidden || !container.contains(menu)) return result;
    var now = menu.getBoundingClientRect();
    var cs = getComputedStyle(menu);
    if (Math.abs(now.left - before.left) > 0.5) menu.style.left = (parseFloat(cs.left) + before.left - now.left) + 'px';
    if (Math.abs(now.top - before.top) > 0.5) menu.style.top = (parseFloat(cs.top) + before.top - now.top) + 'px';
    return result;
  }

  /** #416: what picking `group` selects — its codes, or all regions (null)
   *  when they are every code there is, the same normalization a pill click
   *  applies so the two cannot disagree about what "everything" means. */
  function groupSelection(group) {
    if (group.codes.length >= Object.keys(_regions).length) return null;
    return new Set(group.codes);
  }

  /** #416: select the codes of the group at `index`. An index that names no
   *  group changes nothing. */
  function pickGroup(index, container) {
    var group = _groups[index];
    if (!group) return;
    applySelection(groupSelection(group), container);
  }

  /** Get selected regions as array, or null if all */
  function getSelected() {
    if (!_selected || _selected.size === 0) return null;
    return Array.from(_selected);
  }

  /** Get region query param string for API calls: "SJC,SFO" or empty */
  function getRegionParam() {
    var sel = getSelected();
    return sel ? sel.join(',') : '';
  }

  /** Build query string fragment: "&region=SJC,SFO" or "" */
  function regionQueryString() {
    var p = getRegionParam();
    return p ? '&region=' + encodeURIComponent(p) : '';
  }

  /**
   * What a click on `region` selects (null = all regions).
   *
   * #1033: in the dropdown every region is a real checkbox. With all regions
   * selected every box is ticked, so unticking one keeps all the others;
   * after that each click ticks or unticks that one code. A pill bar keeps
   * its own gesture: from "All", a pill click selects only that region.
   * Unticking the last code, or ticking every code, is all regions in both.
   */
  function nextSelection(region, codes, pillMode) {
    if (region === '__all__') return null;
    var next;
    if (!_selected) {
      if (pillMode) return new Set([region]);
      next = new Set(codes);
      next.delete(region);
    } else {
      next = new Set(_selected);
      if (next.has(region)) next.delete(region);
      else next.add(region);
    }
    return next.size === 0 || next.size >= codes.length ? null : next;
  }

  /** Handle a region toggle (shared logic for both pill and dropdown modes) */
  function toggleRegion(region, codes, container, pillMode) {
    applySelection(nextSelection(region, codes, pillMode), container);
  }

  /** #1033: the dropdown row's "Only this" shortcut. */
  function onlyRegion(region, codes, container) {
    applySelection(codes.length > 1 ? new Set([region]) : null, container);
  }

  // #333: region codes include observer IATA values from MQTT, so every code
  // and label is escaped for its attribute or text slot. dataset.region hands
  // toggleRegion() the decoded code, so selection still matches _regions.

  /** Summary label for the dropdown trigger, as plain text: escaped for the
   *  markup, set as textContent by refresh(). */
  function dropdownLabel() {
    if (!_selected) return 'All Regions';
    var sel = Array.from(_selected);
    if (sel.length === 0) return 'All Regions';
    if (sel.length <= 2) return sel.join(', ');
    return sel.length + ' Regions';
  }

  /** Pill bar mode markup (≤4 regions) */
  function pillsHtml(codes) {
    var allSelected = !_selected;
    var html = '<div class="region-filter-bar" role="group" aria-label="Region filter">';
    html += '<span class="region-filter-label" id="region-filter-label">Region:</span>';
    html += '<button class="region-pill' + (allSelected ? ' region-pill-active' : '') +
      '" data-region="__all__" role="checkbox" aria-checked="' + allSelected + '">All</button>';
    codes.forEach(function (code) {
      var label = _regions[code] || code;
      var active = allSelected || (_selected && _selected.has(code));
      html += '<button class="region-pill' + (active ? ' region-pill-active' : '') +
        '" data-region="' + escapeHtml(code) + '" role="checkbox" aria-checked="' + !!active + '">' + escapeHtml(label) + '</button>';
    });
    html += '</div>';
    return html;
  }

  /** Dropdown mode markup (>4 regions) */
  function dropdownHtml(codes) {
    var allSelected = !_selected;
    var html = '<div class="region-dropdown-wrap" role="group" aria-label="Region filter">';
    html += '<button class="region-dropdown-trigger" aria-haspopup="listbox" aria-expanded="false">' +
      escapeHtml(dropdownLabel()) + ' ▾</button>';
    html += '<div class="region-dropdown-menu" role="listbox" aria-label="Select regions" hidden>';
    html += '<label class="region-dropdown-item"><input type="checkbox" data-region="__all__"' +
      (allSelected ? ' checked' : '') + '> <strong>All</strong></label>';
    codes.forEach(function (code) {
      var configLabel = _regions[code];
      var cityName = configLabel || (window.IATA_CITIES && window.IATA_CITIES[code]);
      var label = cityName ? (code + ' - ' + cityName) : code;
      var active = allSelected || (_selected && _selected.has(code));
      // #1033: the "Only this" button sits beside the label, not inside it,
      // so a tap on it never also toggles the checkbox.
      html += '<div class="region-dropdown-row"><label class="region-dropdown-item"><input type="checkbox" data-region="' +
        escapeHtml(code) + '"' + (active ? ' checked' : '') + '> ' + escapeHtml(label) + '</label>' +
        '<button type="button" class="region-only-btn" data-region-only="' + escapeHtml(code) +
        '" aria-label="Only ' + escapeHtml(code) + '">Only this</button></div>';
    });
    html += '</div></div>';
    return html;
  }

  /** #620: keep an open dropdown menu inside the viewport. The menu is
   *  anchored to its trigger's left edge in CSS; when that would push it past
   *  the right edge (trigger in the right half, or a narrow phone) shift it
   *  left by exactly the overflow, never past the left gutter. Shared by the
   *  region and area filters so every host page behaves the same. */
  function menuGutter() {
    // The CSS custom property is the single source (style.css :root); the
    // fallback only covers a stylesheet that failed to load.
    var g = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--region-menu-gutter'));
    return isNaN(g) ? 8 : g;
  }

  /** #1033: the box of the nearest ancestor that clips horizontally (the
   *  Channels sidebar is overflow: hidden), or null when only the viewport
   *  does. */
  function clipBox(el) {
    for (var a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== 'visible') return a.getBoundingClientRect();
    }
    return null;
  }

  /** #1033: the band of the viewport a menu may use vertically: below the
   *  sticky top nav and above the phone bottom nav, each with the gutter. */
  function verticalBand(gutter) {
    var top = gutter;
    var bottom = window.innerHeight - gutter;
    var nav = document.querySelector('.top-nav');
    var bn = document.querySelector('[data-bottom-nav]');
    var r;
    if (nav && (r = nav.getBoundingClientRect()).height > 0) top = Math.max(top, r.bottom + gutter);
    if (bn && (r = bn.getBoundingClientRect()).height > 0 && r.top < window.innerHeight) bottom = Math.min(bottom, r.top - gutter);
    return { top: top, bottom: bottom };
  }

  /** #1033: with `fitHeight`, a menu that would run under the bottom nav or
   *  off the screen moves up (over its trigger if it must) and scrolls
   *  inside only when it is taller than the whole band. The region dropdown
   *  passes it; a menu that fits is left where CSS puts it. */
  function fitMenuHeight(menu, wrap, gutter) {
    var band = verticalBand(gutter);
    var m = menu.getBoundingClientRect();
    if (m.bottom <= band.bottom) return;
    var room = band.bottom - band.top;
    if (room <= 0) return;
    if (m.height > room) menu.style.maxHeight = room + 'px';
    var top = Math.max(band.top, band.bottom - Math.min(m.height, room));
    menu.style.top = (top - wrap.getBoundingClientRect().top) + 'px';
  }

  function placeMenu(menu, opts) {
    if (!menu || !menu.parentNode || !menu.getBoundingClientRect) return;
    var wrap = menu.parentNode;
    menu.style.left = '';
    if (opts && opts.fitHeight) {
      menu.style.top = '';
      menu.style.maxHeight = '';
    }
    var vw = document.documentElement.clientWidth;
    var gutter = menuGutter();
    var w = wrap.getBoundingClientRect();
    var m = menu.getBoundingClientRect();
    var lo = gutter;
    var hi = vw - gutter;
    var clip = clipBox(wrap);
    if (clip) {
      // The gutter inside the clip box too, when the menu fits with it; a
      // menu as wide as the box (Live's Area menu) keeps the box's edges.
      var g = clip.right - clip.left - m.width >= 2 * gutter ? gutter : 0;
      lo = Math.max(lo, clip.left + g);
      hi = Math.min(hi, clip.right - g);
    }
    var left = Math.min(w.left, hi - m.width);
    left = Math.max(left, lo);
    menu.style.left = (left - w.left) + 'px';
    if (opts && opts.fitHeight) fitMenuHeight(menu, wrap, gutter);
  }

  /** #620: re-place an open menu when the viewport changes under it (window
   *  resize, device rotation). Debounced, so a drag-resize costs one layout
   *  read; a closed menu is left alone. Returns the disposer. */
  function watchMenu(menu, opts) {
    var timer = null;
    function onViewportChange() {
      clearTimeout(timer);
      timer = setTimeout(function () { if (!menu.hidden) placeMenu(menu, opts); }, 100);
    }
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    return function () {
      clearTimeout(timer);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
    };
  }

  var REGION_MENU_PLACEMENT = { fitHeight: true };

  /** Wire the dropdown control after its markup is in the container. */
  function wireDropdown(container, codes) {
    var trigger = container.querySelector('.region-dropdown-trigger');
    var menu = container.querySelector('.region-dropdown-menu');

    trigger.onclick = function () {
      var open = !menu.hidden;
      menu.hidden = open;
      trigger.setAttribute('aria-expanded', String(!open));
      if (!open) placeMenu(menu, REGION_MENU_PLACEMENT);
    };

    menu.onchange = function (e) {
      var input = e.target;
      if (!input.dataset.region) return;
      toggleRegion(input.dataset.region, codes, container);
    };

    // Close on outside click
    function onDocClick(e) {
      if (!container.contains(e.target)) {
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
      }
    }
    document.addEventListener('click', onDocClick, true);
    var unwatch = watchMenu(menu, REGION_MENU_PLACEMENT);
    container._regionCleanup = function () {
      document.removeEventListener('click', onDocClick, true);
      unwatch();
    };
  }

  /** #416: quick-pick row markup, empty when no group is on offer. The codes
   *  go in the title so the label can stay short without hiding what it
   *  selects; both slots are escaped (#333) because a group name is operator
   *  text and the codes are observer IATA values from MQTT. */
  function quickPicksHtml() {
    if (_groups.length === 0) return '';
    var html = '<div class="region-quick-picks" role="group" aria-label="Region quick picks">';
    _groups.forEach(function (g, i) {
      var active = sameSelection(_selected, groupSelection(g));
      html += '<button type="button" class="region-quick-pick' + (active ? ' region-quick-pick-active' : '') +
        '" data-region-group="' + i + '" aria-pressed="' + active +
        '" title="' + escapeHtml(g.codes.join(', ')) + '">' + escapeHtml(g.name) + '</button>';
    });
    return html + '</div>';
  }

  /** #416: one delegated handler for the whole container, so the quick picks
   *  work in both modes without a second listener. In dropdown mode
   *  [data-region] belongs to the menu's own change handler — handling the
   *  bubbled click here too would toggle the region twice. */
  function wireClicks(container, codes, pillMode) {
    container.onclick = function (e) {
      var pick = e.target.closest('[data-region-group]');
      var index = pick && pick.dataset ? pick.dataset.regionGroup : null;
      if (index != null && /^[0-9]+$/.test(String(index))) {
        pickGroup(Number(index), container);
        return;
      }
      if (!pillMode) {
        // #1033: "Only this" in a dropdown row.
        var only = e.target.closest('[data-region-only]');
        if (only && only.dataset) onlyRegion(only.dataset.regionOnly, codes, container);
        return;
      }
      var btn = e.target.closest('[data-region]');
      if (!btn) return;
      toggleRegion(btn.dataset.region, codes, container, true);
    };
  }

  /** #416: the container only wraps onto a second line while it has a
   *  quick-pick row to wrap (public/style.css). */
  function setQuickPickClass(container, on) {
    if (!container.classList) return;
    if (on) container.classList.add('has-region-quick-picks');
    else container.classList.remove('has-region-quick-picks');
  }

  /** Render the filter bar into a container element */
  function render(container) {
    // Clean up previous outside-click listener if any
    if (container._regionCleanup) { container._regionCleanup(); container._regionCleanup = null; }

    var codes = Object.keys(_regions);
    if (codes.length < 2) {
      container.innerHTML = '';
      container.style.display = 'none';
      setQuickPickClass(container, false);
      return;
    }
    container.style.display = '';

    var dropdown = codes.length > 4 || container._forceDropdown;
    container.innerHTML = (dropdown ? dropdownHtml(codes) : pillsHtml(codes)) + quickPicksHtml();
    if (dropdown) wireDropdown(container, codes);
    wireClicks(container, codes, !dropdown);
    setQuickPickClass(container, _groups.length > 0);
  }

  /**
   * #1033: show the current selection without closing an open dropdown. A
   * full render() rebuilds the menu hidden, so every pick closed it (and
   * dropped keyboard focus). When the container holds the dropdown for the
   * same region list, the checks, the trigger label and the quick picks are
   * updated in place; anything else (a pill bar, a changed region list)
   * renders afresh.
   */
  function refresh(container) {
    var codes = Object.keys(_regions);
    var menu = container.querySelector ? container.querySelector('.region-dropdown-menu') : null;
    var trigger = container.querySelector ? container.querySelector('.region-dropdown-trigger') : null;
    var inputs = menu && menu.querySelectorAll ? menu.querySelectorAll('input[data-region]') : null;
    if (!trigger || !inputs || inputs.length !== codes.length + 1) {
      render(container);
      return;
    }
    Array.prototype.forEach.call(inputs, function (input) {
      var code = input.dataset.region;
      input.checked = code === '__all__' ? !_selected : (!_selected || _selected.has(code));
    });
    trigger.textContent = dropdownLabel() + ' ▾';
    var picks = container.querySelectorAll('[data-region-group]');
    Array.prototype.forEach.call(picks, function (btn) {
      var g = _groups[Number(btn.dataset.regionGroup)];
      var active = !!g && sameSelection(_selected, groupSelection(g));
      btn.classList.toggle('region-quick-pick-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  /** #883 M3: drop a container's document/window listeners (outside click,
   *  menu re-placement). A host page calls it from its destroy(); init() on
   *  a new container releases the previous one. Without it the listeners
   *  outlive the page and keep its whole detached DOM alive. */
  function release(container) {
    if (container && container._regionCleanup) { container._regionCleanup(); container._regionCleanup = null; }
    if (container && container === _container) _container = null;
  }

  /** Subscribe to selection changes. Callback receives selected array or null */
  function onChange(fn) {
    _listeners.push(fn);
    return fn;
  }

  /** Unsubscribe */
  function offChange(fn) {
    _listeners = _listeners.filter(function (f) { return f !== fn; });
  }

  /** Initialize filter in a container, fetch regions, render, return promise.
   *  Options: { dropdown: true } to force dropdown mode regardless of region count */
  async function initFilter(container, opts) {
    if (_container && _container !== container) release(_container);
    _container = container;
    if (opts && opts.dropdown) container._forceDropdown = true;
    await fetchRegions();
    // #1903 review F2: the host left (release()) or another page's init()
    // took over while the regions loaded. Rendering now would wire window
    // and document listeners on a detached container that nothing releases.
    if (_container !== container) return;
    render(container);
  }

  /** Override selected regions (e.g. from URL param). Persists to localStorage and re-renders. */
  function setSelected(codesArray) {
    _selected = (codesArray && codesArray.length > 0) ? new Set(codesArray) : null;
    _linked = false;
    noteChoice();
    saveToStorage();
    if (_container) render(_container);
  }

  /**
   * #1108 — "Show all nodes (faded)" toggle.
   *
   * When a region is selected, the default behavior (showAll = false) is to
   * HIDE non-region nodes on the map: the operator is looking at a region for
   * a reason, and far-away nodes are visual noise. When the toggle is ON
   * (showAll = true), legacy behavior is restored — all nodes load, region
   * scoping only applies to packet feeds / metrics.
   *
   * State persists across reloads in localStorage. Default: false (hide).
   */
  var SHOW_ALL_KEY = 'mc-region-show-all-nodes';
  var _showAllListeners = [];
  function showAllGet() {
    try { return localStorage.getItem(SHOW_ALL_KEY) === 'true'; }
    catch (e) { return false; }
  }
  function showAllSet(v) {
    var bool = !!v;
    try {
      if (bool) localStorage.setItem(SHOW_ALL_KEY, 'true');
      else localStorage.removeItem(SHOW_ALL_KEY);
    } catch (e) { /* ignore */ }
    _showAllListeners.forEach(function (fn) { fn(bool); });
  }
  function showAllOnChange(fn) { _showAllListeners.push(fn); return fn; }
  function showAllOffChange(fn) {
    _showAllListeners = _showAllListeners.filter(function (f) { return f !== fn; });
  }

  /**
   * Build a node-list query fragment that respects the "show all nodes" toggle.
   * Returns "&region=SJC,SFO" only when a region is selected AND showAll is
   * OFF; otherwise empty string. Use this for /api/nodes? requests on map
   * surfaces where the operator expects the visible markers to follow the
   * region selector. Other surfaces (packets, metrics) should keep using
   * regionQueryString() which is unconditional.
   */
  function nodesRegionQueryString() {
    if (showAllGet()) return '';
    return regionQueryString();
  }

  // Expose globally
  window.RegionFilter = {
    init: initFilter,
    render: render,
    release: release,
    getSelected: getSelected,
    getRegionParam: getRegionParam,
    regionQueryString: regionQueryString,
    nodesRegionQueryString: nodesRegionQueryString,
    onChange: onChange,
    offChange: offChange,
    fetchRegions: fetchRegions,
    setSelected: setSelected,
    syncFromUrl: syncFromUrl,
    syncUrlRegion: syncUrlRegion,
    getGroups: getGroups,
    placeMenu: placeMenu,
    watchMenu: watchMenu
  };
  window.RegionShowAll = {
    get: showAllGet,
    set: showAllSet,
    onChange: showAllOnChange,
    offChange: showAllOffChange,
    STORAGE_KEY: SHOW_ALL_KEY
  };
})();
