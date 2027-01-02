/* === CoreScope — compare.js === */
/* Observer packet comparison — Fixes #129 */
'use strict';

/**
 * Compare two sets of packet hashes using Set operations.
 * Returns { onlyA, onlyB, both } as arrays of hashes.
 * O(n) via Set lookups — no nested loops.
 */
function comparePacketSets(hashesA, hashesB) {
  var setA = hashesA instanceof Set ? hashesA : new Set(hashesA || []);
  var setB = hashesB instanceof Set ? hashesB : new Set(hashesB || []);
  var onlyA = [];
  var onlyB = [];
  var both = [];
  setA.forEach(function (h) {
    if (setB.has(h)) both.push(h);
    else onlyA.push(h);
  });
  setB.forEach(function (h) {
    if (!setA.has(h)) onlyB.push(h);
  });
  return { onlyA: onlyA, onlyB: onlyB, both: both };
}

/**
 * Filter packets by route type.
 * mode: 'all' | 'flood' | 'direct'
 * Flood = route_type 0 (TransportFlood) or 1 (Flood)
 * Direct = route_type 2 (Direct) or 3 (TransportDirect)
 */
function filterPacketsByRoute(packets, mode) {
  if (!packets || mode === 'all') return packets || [];
  if (mode === 'flood') {
    return packets.filter(function (p) { return p.route_type === 0 || p.route_type === 1; });
  }
  if (mode === 'direct') {
    return packets.filter(function (p) { return p.route_type === 2 || p.route_type === 3; });
  }
  return packets;
}

/**
 * Compute asymmetric overlap statistics between two observer packet sets.
 * Given a comparePacketSets() result, returns:
 *   - totalA / totalB: unique packet count for each observer
 *   - shared: packets seen by both
 *   - onlyA / onlyB: exclusive packet counts
 *   - aSeesOfB: percentage of B's packets that A also saw (rounded to 0.1%)
 *   - bSeesOfA: percentage of A's packets that B also saw (rounded to 0.1%)
 * Returns 0% (not NaN) when a denominator is zero.
 */
function computeOverlapStats(cmp) {
  var onlyA = (cmp && cmp.onlyA && cmp.onlyA.length) || 0;
  var onlyB = (cmp && cmp.onlyB && cmp.onlyB.length) || 0;
  var shared = (cmp && cmp.both && cmp.both.length) || 0;
  var totalA = onlyA + shared;
  var totalB = onlyB + shared;
  var aSeesOfB = totalB > 0 ? Math.round((shared / totalB) * 1000) / 10 : 0;
  var bSeesOfA = totalA > 0 ? Math.round((shared / totalA) * 1000) / 10 : 0;
  return {
    totalA: totalA,
    totalB: totalB,
    shared: shared,
    onlyA: onlyA,
    onlyB: onlyB,
    aSeesOfB: aSeesOfB,
    bSeesOfA: bSeesOfA,
  };
}

/**
 * Reference-to-many observer comparison helpers (#122).
 */

/**
 * Format a nullable overlap percentage for display. null means "unavailable"
 * (zero denominator) per #122 -- never rendered as a misleading 0%.
 */
function formatCoveragePct(pct) {
  return (pct === null || pct === undefined) ? '—' : pct.toFixed(1) + '%';
}

/**
 * The ids of every observer except the reference, in `allObservers`' own
 * order (compare.js keeps that list name-sorted, so the resulting
 * "observers=" query string is stable across repeated calls with the same
 * data -- helping the server's response cache hit rather than miss on key
 * order). Does not mutate allObservers.
 */
function buildOtherObserverIds(allObservers, refId) {
  return (allObservers || [])
    .filter(function (o) { return o && o.id !== refId; })
    .map(function (o) { return o.id; });
}

/**
 * Pick the reference observer id for reference mode. An explicit URL ref is
 * honoured as-is (a stale shared link should surface the server's 404). A
 * ref remembered in localStorage is used only while that observer is still
 * in the eligible list -- otherwise the page would open on an error for an
 * observer the user never chose in this session.
 */
function resolveRememberedReference(urlRef, storedRef, allObservers) {
  if (urlRef) return urlRef;
  if (!storedRef) return null;
  var known = (allObservers || []).some(function (o) { return o && o.id === storedRef; });
  return known ? storedRef : null;
}

/**
 * Sort a copy of an observer-comparison rows array by `column`, direction
 * 'asc' | 'desc'. Non-mutating -- callers may hold the original array from
 * a cached API response. Numeric columns sort null (unavailable) last
 * regardless of direction, so "unavailable" never reads as the smallest
 * value. 'name' sorts case-insensitively; ties break by observerId for a
 * deterministic order.
 */
function sortComparisonRows(rows, column, direction) {
  var copy = (rows || []).slice();
  var dir = direction === 'asc' ? 1 : -1;
  copy.sort(function (a, b) {
    if (column === 'name') {
      var an = (a.observerName || a.observerId || '').toLowerCase();
      var bn = (b.observerName || b.observerId || '').toLowerCase();
      if (an !== bn) return an < bn ? -dir : dir;
    } else {
      var av = a[column];
      var bv = b[column];
      var aNull = av === null || av === undefined;
      var bNull = bv === null || bv === undefined;
      if (aNull !== bNull) return aNull ? 1 : -1;
      if (!aNull && av !== bv) return av < bv ? -dir : dir;
    }
    return (a.observerId || '').localeCompare(b.observerId || '');
  });
  return copy;
}

// Expose for testing
if (typeof window !== 'undefined') {
  window.comparePacketSets = comparePacketSets;
  window.filterPacketsByRoute = filterPacketsByRoute;
  window.computeOverlapStats = computeOverlapStats;
  window.formatCoveragePct = formatCoveragePct;
  window.buildOtherObserverIds = buildOtherObserverIds;
  window.resolveRememberedReference = resolveRememberedReference;
  window.sortComparisonRows = sortComparisonRows;
}

(function () {
  var PAYLOAD_LABELS = { 0: 'Request', 1: 'Response', 2: 'Direct Msg', 3: 'ACK', 4: 'Advert', 5: 'Channel Msg', 7: 'Anon Req', 8: 'Path', 9: 'Trace', 11: 'Control' };
  var MAX_PACKETS = 10000;
  var REF_OBSERVER_LS_KEY = 'meshcore-compare-reference';
  // Mirrors the server's observerComparisonMaxObservers (#122): bounding
  // the "observers=" list here means a real 400 only happens on an
  // install with more than this many eligible observers, and the message
  // explains why rather than the request silently getting dropped.
  var REF_MAX_OBSERVERS = 40;
  var REF_WINDOWS = [1, 6, 24];
  var observers = [];
  var selA = null;
  var selB = null;
  var comparisonResult = null;
  var packetsA = [];
  var packetsB = [];
  var currentView = 'summary';
  var routeFilter = 'all';
  // #122 -- pairwise mode's own packet-fetch window, carried from a
  // reference-mode drill-down (?hours=) so the detail view below matches
  // the window the summary above was computed with. Legacy a=/b= deep
  // links carry no hours= and keep the original 24h behavior.
  var pairHours = 24;

  // #122 reference-to-many mode state.
  var mode = 'pair'; // 'pair' | 'ref'
  var refObserverId = null;
  var refUrlId = null;     // ref= from the URL; the remembered id is resolved after observers load
  var refHours = 24;
  var refResult = null;   // last successful ObserverComparisonResponse
  var refError = null;    // last error message, or null
  var refFailed = false;  // refError is a failed load (#2038): drawn with "Try again"
  var refLoading = false;
  var refSortColumn = 'name';
  var refSortDir = 'asc';
  // #2112 (was refRequestToken): both modes draw into #compareContent, so
  // every comparison of either mode takes a ticket, and a mode switch, a new
  // mount and leaving the page retire them. Only the newest request draws,
  // stores its result, shows its error or stops the spinner.
  var compareDraws = window.createDrawTickets();

  function safeLocalStorageGet(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function safeLocalStorageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (_) { /* storage unavailable/full -- not fatal */ }
  }

  function init(app, routeParam) {
    // Parse state from URL: #/compare?a=ID1&b=ID2 (pair, default) or
    // #/compare?mode=ref&ref=ID&hours=H (reference-to-many).
    var hashParams = location.hash.split('?')[1] || '';
    var params = new URLSearchParams(hashParams);
    selA = params.get('a') || null;
    selB = params.get('b') || null;
    var hoursParam = parseInt(params.get('hours'), 10);
    pairHours = REF_WINDOWS.indexOf(hoursParam) >= 0 ? hoursParam : 24;
    comparisonResult = null;
    packetsA = [];
    packetsB = [];
    currentView = 'summary';
    routeFilter = 'all';

    mode = params.get('mode') === 'ref' ? 'ref' : 'pair';
    refUrlId = params.get('ref') || null;
    refObserverId = refUrlId;
    refHours = REF_WINDOWS.indexOf(hoursParam) >= 0 ? hoursParam : 24;
    refResult = null;
    refError = null;
    refLoading = false;
    refSortColumn = 'name';
    refSortDir = 'asc';
    compareDraws.retire();

    app.innerHTML = '<div class="compare-page">' +
      '<div class="page-header">' +
        '<a href="#/observers" class="btn-icon" title="Back to Observers" aria-label="Back">\u2190</a>' +
        '<h2>\uD83D\uDD0D Observer Comparison</h2>' +
      '</div>' +
      '<nav data-role="compare-breadcrumbs" aria-label="Compare breadcrumbs" class="compare-breadcrumbs"></nav>' +
      '<div class="compare-mode-toggle" role="tablist" aria-label="Comparison mode">' +
        '<button class="tab-btn" data-mode-btn="pair" role="tab" aria-controls="compareControls compareContent" aria-selected="true">Two observers</button>' +
        '<button class="tab-btn" data-mode-btn="ref" role="tab" aria-controls="compareControls compareContent" aria-selected="false">One vs. many</button>' +
      '</div>' +
      '<div id="compareControls" class="compare-controls"><div class="text-center text-muted" style="padding:20px">Loading observers\u2026</div></div>' +
      '<div id="compareContent"></div>' +
    '</div>';

    // #428 -- Bind off the shared #app, not onto it (same pattern #405 used
    // for observers.js; #402 explicitly left this one for the owner). The
    // next page's app.innerHTML rebuild discards .compare-page along with
    // this listener, so it can't keep firing -- and stacking -- on later
    // pages. .compare-page is the root this init() writes into, so it
    // still catches every row keydown the #app binding did.
    var pageEl = app.querySelector('.compare-page');
    // #209 -- Keyboard accessibility for compare table rows
    pageEl.addEventListener('keydown', function (e) {
      var sortBtn = e.target.closest('[data-sort]');
      if (sortBtn && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        applyRefSort(sortBtn.dataset.sort);
        return;
      }
      var row = e.target.closest('tr[data-action="navigate"]');
      if (!row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      location.hash = row.dataset.value;
    });

    // #393 N9 -- delegated click navigation for the same rows. Lets the packet
    // rows drop their per-row inline onclick (consistency with #373), which
    // also removes the latent `'`-breakout in that double-quoted/JS context.
    // Bound to #compareContent, not the shared #app: the next page's
    // app.innerHTML discards it, so it cannot fire on other pages' rows.
    document.getElementById('compareContent').addEventListener('click', function (e) {
      var sortBtn = e.target.closest('[data-sort]');
      if (sortBtn) { applyRefSort(sortBtn.dataset.sort); return; }
      var row = e.target.closest('tr[data-action="navigate"]');
      if (!row) return;
      location.hash = row.dataset.value;
    });

    // #122 -- mode toggle is part of the page chrome (outside #compareContent
    // and #compareControls, both of which get fully replaced on re-render),
    // so it is bound once here on the stable .compare-page root rather than
    // re-bound on every render (#419/#437: no stacking, no leak).
    pageEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-mode-btn]');
      if (!btn) return;
      switchMode(btn.dataset.modeBtn);
    });

    loadObservers();
  }

  function destroy() {
    observers = [];
    selA = null;
    selB = null;
    comparisonResult = null;
    packetsA = [];
    packetsB = [];
    routeFilter = 'all';
    refObserverId = null;
    refResult = null;
    refError = null;
    refLoading = false;
    compareDraws.retire(); // any in-flight comparison is now stale
  }

  // #122 -- switch between the two-observer and reference-to-many modes
  // in place (no full page navigate/reload): updates the URL via
  // replaceState, re-renders the mode toggle + controls, and (re)runs
  // whichever comparison is ready. Each mode keeps its own selection in
  // memory, so toggling back restores it.
  function switchMode(next) {
    if (next !== 'pair' && next !== 'ref') return;
    if (next === mode) return;
    mode = next;
    compareDraws.retire(); // abandon any in-flight comparison of the old mode
    var updates = mode === 'ref' ? { mode: 'ref', a: '', b: '' } : { mode: '', ref: '', hours: '' };
    var newHash = window.URLState
      ? URLState.updateHashParams(updates, location.hash)
      : location.hash;
    if (newHash !== location.hash) history.replaceState(null, '', newHash);
    renderModeToggle();
    renderActiveControls();
  }

  function renderModeToggle() {
    document.querySelectorAll('[data-mode-btn]').forEach(function (btn) {
      var on = btn.dataset.modeBtn === mode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function renderActiveControls() {
    if (mode === 'ref') {
      renderRefControls();
      renderBreadcrumbs();
      if (refObserverId) runReferenceComparison(); else renderRefContent();
    } else {
      renderControls();
      if (isComparisonReady()) runComparison();
      else {
        // PR#2119 review: the switch retired the reference request, whose
        // spinner or table would otherwise stay under "Two observers". Empty,
        // as init() leaves it until two observers are picked.
        var content = document.getElementById('compareContent');
        if (content) content.innerHTML = '';
      }
    }
  }

  // #1646 round-2 — single shared "should we run a comparison?" predicate
  // used by every auto-run call site so guards cannot drift apart.
  // URL-prepopulated ?a=X&b=X (same observer in both slots) returns false.
  function isComparisonReady() {
    return !!(selA && selB && selA !== selB);
  }

  async function loadObservers(opts) {
    try {
      var data = await api('/observers', { ttl: CLIENT_TTL.observers, bust: !!(opts && opts.bust === true) });
      observers = (data.observers || []).sort(function (a, b) {
        return (a.name || a.id).localeCompare(b.name || b.id);
      });
      refObserverId = resolveRememberedReference(refUrlId, safeLocalStorageGet(REF_OBSERVER_LS_KEY), observers);
      var ctl = document.getElementById('compareControls');
      var tookFocus = ctl && window.RetryNotice && window.RetryNotice.took(ctl);
      renderModeToggle();
      renderActiveControls();
      if (tookFocus) { ctl.tabIndex = -1; ctl.focus({ preventScroll: true }); }
    } catch (e) {
      // #2038: plain words and "Try again", not the error text.
      window.RetryNotice.show(document.getElementById('compareControls'), 'The observers could not be loaded.', function () { loadObservers({ bust: true }); });
    }
  }

  function renderControls() {
    var el = document.getElementById('compareControls');
    if (!el) return;

    var optionsHtml = '<option value="">Select observer\u2026</option>' +
      observers.map(function (o) {
        var label = escapeHtml(o.name || o.id);
        var region = o.iata ? ' (' + escapeHtml(o.iata) + ')' : '';
        return '<option value="' + escapeHtml(o.id) + '">' + label + region + '</option>';
      }).join('');

    el.innerHTML =
      '<div class="compare-selector">' +
        '<div class="compare-select-group">' +
          '<label for="compareObsA">Observer A</label>' +
          '<span class="compare-select-id" aria-hidden="true">A</span>' +
          '<select id="compareObsA" class="compare-select">' + optionsHtml + '</select>' +
        '</div>' +
        '<span class="compare-vs">vs</span>' +
        '<div class="compare-select-group">' +
          '<label for="compareObsB">Observer B</label>' +
          '<span class="compare-select-id" aria-hidden="true">B</span>' +
          '<select id="compareObsB" class="compare-select">' + optionsHtml + '</select>' +
        '</div>' +
        '<div class="compare-select-group">' +
          '<label for="compareRouteFilter">Packet Type</label>' +
          '<select id="compareRouteFilter" class="compare-select">' +
            '<option value="all">All packets</option>' +
            '<option value="flood">Flood only</option>' +
            '<option value="direct">Direct only</option>' +
          '</select>' +
        '</div>' +
      '</div>';

    var ddA = document.getElementById('compareObsA');
    var ddB = document.getElementById('compareObsB');

    if (selA) ddA.value = selA;
    if (selB) ddB.value = selB;

    var ddRoute = document.getElementById('compareRouteFilter');
    ddRoute.value = routeFilter;
    ddRoute.addEventListener('change', function () {
      routeFilter = ddRoute.value;
      if (comparisonResult) runComparison();
    });

    // #1646 — single source of truth for "should we run a comparison?".
    // Called from change handlers and from the initial pre-populated
    // path in loadObservers(). The picker collapse rule (.is-collapsed)
    // is the ONLY DOM hook for state — no parallel data-collapsed attr.
    function updateBtn() {
      selA = ddA.value || null;
      selB = ddB.value || null;
      var wrap = document.getElementById('compareControls');
      var ready = isComparisonReady();
      if (wrap) wrap.classList.toggle('is-collapsed', ready);
      renderBreadcrumbs();
    }
    function onChange() {
      updateBtn();
      // change events only fire when value actually changes, so any
      // ready transition that lands here came from a real user action.
      if (isComparisonReady()) runComparison();
    }
    ddA.addEventListener('change', onChange);
    ddB.addEventListener('change', onChange);
    updateBtn();
  }

  // #1640 — render breadcrumbs linking back to each observer's detail page.
  // Hidden when neither observer is picked; otherwise:
  //   "Observers › <A name> ⇆ <B name>"
  // The "&lrm;" entities keep punctuation LTR in RTL contexts.
  function linkForObserver(id) {
    if (!id) return null;
    var match = null;
    for (var i = 0; i < observers.length; i++) {
      if (String(observers[i].id) === String(id)) { match = observers[i]; break; }
    }
    var label = match ? (match.name || match.id) : id;
    return '<a href="#/observers/' + encodeURIComponent(id) + '">' + escapeHtml(label) + '</a>';
  }

  function renderBreadcrumbs() {
    var el = document.querySelector('[data-role="compare-breadcrumbs"]');
    if (!el) return;
    var parts = ['<a href="#/observers">Observers</a>'];
    if (mode === 'ref') {
      var refLink = linkForObserver(refObserverId);
      if (refLink) parts.push('Reference: ' + refLink);
    } else {
      var aLink = linkForObserver(selA);
      var bLink = linkForObserver(selB);
      if (aLink || bLink) {
        var pair = [];
        if (aLink) pair.push(aLink);
        if (bLink) pair.push(bLink);
        parts.push(pair.join(' <span aria-hidden="true">\u21C6</span> '));
      }
    }
    el.innerHTML = parts.join(' <span aria-hidden="true">\u203A</span> ');
  }

  function sinceISO(hours) {
    return new Date(Date.now() - hours * 3600000).toISOString();
  }

  async function runComparison(opts) {
    var bust = !!(opts && opts.bust === true);
    if (!selA || !selB || selA === selB) return;
    var content = document.getElementById('compareContent');
    if (!content) return;
    var live = compareDraws.take();

    content.innerHTML = '<div class="text-center text-muted" style="padding:40px">Fetching packets\u2026</div>';

    // Update URL for shareability. hours= is only written when it differs
    // from the 24h default, so the common case keeps the original short
    // #/compare?a=X&b=Y link unchanged (#122).
    var base = '#/compare?a=' + encodeURIComponent(selA) + '&b=' + encodeURIComponent(selB) +
      (pairHours !== 24 ? '&hours=' + pairHours : '');
    if (location.hash.split('?')[0] === '#/compare') {
      history.replaceState(null, '', base);
    }

    try {
      var sinceWindow = sinceISO(pairHours);
      var results = await Promise.all([
        api('/packets?observer=' + encodeURIComponent(selA) + '&limit=' + MAX_PACKETS + '&since=' + encodeURIComponent(sinceWindow), { bust: bust }),
        api('/packets?observer=' + encodeURIComponent(selB) + '&limit=' + MAX_PACKETS + '&since=' + encodeURIComponent(sinceWindow), { bust: bust })
      ]);
      if (!live()) return;
      var tookFocus = window.RetryNotice && window.RetryNotice.took(content);

      packetsA = results[0].packets || [];
      packetsB = results[1].packets || [];

      // Apply flood/direct filter (#928)
      var filteredA = filterPacketsByRoute(packetsA, routeFilter);
      var filteredB = filterPacketsByRoute(packetsB, routeFilter);

      var hashesA = new Set(filteredA.map(function (p) { return p.hash; }));
      var hashesB = new Set(filteredB.map(function (p) { return p.hash; }));

      comparisonResult = comparePacketSets(hashesA, hashesB);

      // Build hash→packet lookups for detail rendering
      comparisonResult.packetMapA = new Map();
      comparisonResult.packetMapB = new Map();
      filteredA.forEach(function (p) { comparisonResult.packetMapA.set(p.hash, p); });
      filteredB.forEach(function (p) { comparisonResult.packetMapB.set(p.hash, p); });

      currentView = 'summary';
      renderComparison();
      if (tookFocus) { content.tabIndex = -1; content.focus({ preventScroll: true }); }
    } catch (e) {
      if (!live()) return;
      window.RetryNotice.show(content, 'The packets could not be compared.', function () { runComparison({ bust: true }); });
    }
  }

  function obsName(id) {
    for (var i = 0; i < observers.length; i++) {
      if (observers[i].id === id) return observers[i].name || id;
    }
    return id ? id.substring(0, 12) : 'Unknown';
  }

  function renderComparison() {
    var content = document.getElementById('compareContent');
    if (!content || !comparisonResult) return;

    var r = comparisonResult;
    var nameA = escapeHtml(obsName(selA));
    var nameB = escapeHtml(obsName(selB));
    var total = r.onlyA.length + r.onlyB.length + r.both.length;
    var pctBoth = total > 0 ? Math.round(r.both.length / total * 100) : 0;
    var pctA = total > 0 ? Math.round(r.onlyA.length / total * 100) : 0;
    var pctB = total > 0 ? Math.round(r.onlyB.length / total * 100) : 0;

    // Type breakdown for "both" packets
    var typeBreakdown = {};
    r.both.forEach(function (h) {
      var p = r.packetMapA.get(h) || r.packetMapB.get(h);
      if (p) {
        var t = p.payload_type;
        typeBreakdown[t] = (typeBreakdown[t] || 0) + 1;
      }
    });

    var typeHtml = Object.keys(typeBreakdown).map(function (t) {
      return '<span class="compare-type-badge">' +
        escapeHtml(PAYLOAD_LABELS[t] || 'Type ' + t) + ' <b>' + typeBreakdown[t] + '</b>' +
      '</span>';
    }).join('');

    var stats = computeOverlapStats(r);

    content.innerHTML =
      '<div class="compare-results">' +
        // Headline strip — A | shared | B above a single proportional bar.
        // All three cells lead with their percentage so the row reads in
        // one unit (Tufte: show data variation, not design variation).
        // #1646
        '<section class="compare-strip" aria-label="Packet overlap summary">' +
          '<div class="compare-strip-row">' +
            '<div class="compare-strip-side" data-view="onlyA" role="button" tabindex="0" aria-label="Show only ' + nameA + ' packets">' +
              '<div class="compare-strip-name">' + nameA + '</div>' +
              '<div class="compare-strip-side-pct">' + pctA + '<span class="compare-strip-side-pct-unit">%</span></div>' +
              '<div class="compare-strip-sub">' + r.onlyA.length.toLocaleString() + ' only here</div>' +
            '</div>' +
            '<div class="compare-strip-mid" data-view="both" role="button" tabindex="0" aria-label="Show shared packets">' +
              '<div class="compare-strip-mid-pct">' + pctBoth + '<span class="compare-strip-mid-pct-unit">%</span></div>' +
              '<div class="compare-strip-mid-count">' + r.both.length.toLocaleString() + '</div>' +
              '<div class="compare-strip-mid-label">of all unique</div>' +
            '</div>' +
            '<div class="compare-strip-side compare-strip-side-b" data-view="onlyB" role="button" tabindex="0" aria-label="Show only ' + nameB + ' packets">' +
              '<div class="compare-strip-name">' + nameB + '</div>' +
              '<div class="compare-strip-side-pct">' + pctB + '<span class="compare-strip-side-pct-unit">%</span></div>' +
              '<div class="compare-strip-sub">' + r.onlyB.length.toLocaleString() + ' only here</div>' +
            '</div>' +
          '</div>' +
          // Single shared-axis diff bar. Width is exact proportion.
          '<div class="compare-bar-container">' +
            '<div class="compare-bar" role="img"' +
                ' aria-label="' + nameA + ' only ' + pctA + '%, both ' + pctBoth + '%, ' + nameB + ' only ' + pctB + '%">' +
              (pctA > 0 ? '<div class="compare-bar-seg compare-bar-a" style="width:' + pctA + '%" title="Only ' + nameA + ': ' + r.onlyA.length + '"></div>' : '') +
              (pctBoth > 0 ? '<div class="compare-bar-seg compare-bar-both" style="width:' + pctBoth + '%" title="Both: ' + r.both.length + '"></div>' : '') +
              (pctB > 0 ? '<div class="compare-bar-seg compare-bar-b" style="width:' + pctB + '%" title="Only ' + nameB + ': ' + r.onlyB.length + '"></div>' : '') +
            '</div>' +
            '<div class="compare-bar-legend">' +
              '<span class="compare-legend-item"><span class="compare-dot compare-dot-a"></span> ' + nameA + ' only</span>' +
              '<span class="compare-legend-item"><span class="compare-dot compare-dot-both"></span> Both</span>' +
              '<span class="compare-legend-item"><span class="compare-dot compare-dot-b"></span> ' + nameB + ' only</span>' +
            '</div>' +
          '</div>' +
        '</section>' +

        // Asymmetric reach — two compact sentences instead of two big cards
        '<section class="compare-asym" aria-label="Directional reach">' +
          '<div class="compare-asym-line">' +
            '<span class="compare-asym-pct">' + stats.aSeesOfB.toFixed(1) + '%</span>' +
            nameA + ' saw <b>' + stats.shared.toLocaleString() + '</b> of ' + nameB +
            '\u2019s <b>' + stats.totalB.toLocaleString() + '</b> packets' +
          '</div>' +
          '<div class="compare-asym-line">' +
            '<span class="compare-asym-pct">' + stats.bSeesOfA.toFixed(1) + '%</span>' +
            nameB + ' saw <b>' + stats.shared.toLocaleString() + '</b> of ' + nameA +
            '\u2019s <b>' + stats.totalA.toLocaleString() + '</b> packets' +
          '</div>' +
        '</section>' +

        // Shared packet types — pills, mono-numeric
        (typeHtml ? '<section class="compare-type-summary" aria-label="Shared packet types">' +
            '<span class="compare-type-summary-label">Shared types</span>' + typeHtml +
          '</section>' : '') +

        // Detail tabs
        '<div class="compare-tabs" role="tablist">' +
          '<button class="tab-btn' + (currentView === 'summary' ? ' active' : '') + '" data-cview="summary" role="tab" aria-controls="compareDetail" aria-selected="' + (currentView === 'summary' ? 'true' : 'false') + '" tabindex="' + (currentView === 'summary' ? '0' : '-1') + '">Summary</button>' +
          '<button class="tab-btn' + (currentView === 'both' ? ' active' : '') + '" data-cview="both" role="tab" aria-controls="compareDetail" aria-selected="' + (currentView === 'both' ? 'true' : 'false') + '" tabindex="' + (currentView === 'both' ? '0' : '-1') + '">Both (' + r.both.length + ')</button>' +
          '<button class="tab-btn' + (currentView === 'onlyA' ? ' active' : '') + '" data-cview="onlyA" role="tab" aria-controls="compareDetail" aria-selected="' + (currentView === 'onlyA' ? 'true' : 'false') + '" tabindex="' + (currentView === 'onlyA' ? '0' : '-1') + '">Only ' + nameA + ' (' + r.onlyA.length + ')</button>' +
          '<button class="tab-btn' + (currentView === 'onlyB' ? ' active' : '') + '" data-cview="onlyB" role="tab" aria-controls="compareDetail" aria-selected="' + (currentView === 'onlyB' ? 'true' : 'false') + '" tabindex="' + (currentView === 'onlyB' ? '0' : '-1') + '">Only ' + nameB + ' (' + r.onlyB.length + ')</button>' +
        '</div>' +
        '<div id="compareDetail"></div>' +
      '</div>';

    // Sync the tablist's active/aria-selected/tabindex to currentView.
    function syncTabState() {
      content.querySelectorAll('.tab-btn').forEach(function (b) {
        var on = b.dataset.cview === currentView;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.setAttribute('tabindex', on ? '0' : '-1');
      });
    }

    // Activate a [data-view] strip segment OR a [data-cview] tab.
    function activate(el) {
      if (!el) return;
      if (el.dataset.cview) {
        currentView = el.dataset.cview;
      } else if (el.dataset.view) {
        currentView = el.dataset.view;
      } else {
        return;
      }
      syncTabState();
      renderDetail();
    }

    // Bind tab clicks + strip clicks
    content.addEventListener('click', function handler(e) {
      var btn = e.target.closest('[data-cview]');
      if (btn) { activate(btn); return; }
      var seg = e.target.closest('[data-view]');
      if (seg) { activate(seg); }
    });

    // Keyboard activation for tabs (arrow nav) + strip segments (Enter/Space).
    content.addEventListener('keydown', function (e) {
      var tab = e.target.closest('[data-cview]');
      if (tab) {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          var tabs = Array.prototype.slice.call(content.querySelectorAll('.tab-btn'));
          var idx = tabs.indexOf(tab);
          if (idx < 0) return;
          var next = e.key === 'ArrowRight'
            ? tabs[(idx + 1) % tabs.length]
            : tabs[(idx - 1 + tabs.length) % tabs.length];
          activate(next);
          next.focus();
          return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate(tab);
          return;
        }
      }
      var seg = e.target.closest('[data-view]');
      if (seg && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        activate(seg);
      }
    });

    renderDetail();
  }

  function renderDetail() {
    var el = document.getElementById('compareDetail');
    if (!el || !comparisonResult) return;
    var r = comparisonResult;
    var nameA = escapeHtml(obsName(selA));
    var nameB = escapeHtml(obsName(selB));

    if (currentView === 'summary') {
      // Textual summary — the headline strip + asym lines already cover
      // the quantitative story; this paragraph adds context and surfaces
      // edge cases (no shared packets, perfect overlap).
      var total = r.onlyA.length + r.onlyB.length + r.both.length;
      var overlap = total > 0 ? (r.both.length / total * 100).toFixed(1) : '0.0';
      el.innerHTML =
        '<div class="compare-summary-text">' +
          '<p>In the last ' + (pairHours === 1 ? 'hour' : pairHours + ' hours') + ', <strong>' + nameA + '</strong> saw <strong>' +
            (r.onlyA.length + r.both.length).toLocaleString() + '</strong> unique packets ' +
          'and <strong>' + nameB + '</strong> saw <strong>' +
            (r.onlyB.length + r.both.length).toLocaleString() + '</strong> unique packets. ' +
          '<strong>' + r.both.length.toLocaleString() + '</strong> (' + overlap + '%) were seen by both observers.</p>' +
          (r.both.length === 0 && total > 0 ? '<p class="compare-warning">\u26A0\uFE0F These observers share no packets \u2014 they may be on different frequencies or too far apart.</p>' : '') +
          (r.onlyA.length === 0 && r.onlyB.length === 0 && r.both.length > 0 ? '<p class="compare-good">\u2705 Perfect overlap \u2014 both observers see the same packets.</p>' : '') +
        '</div>';
      return;
    }

    var hashes = r[currentView] || [];
    if (hashes.length === 0) {
      el.innerHTML = '<div class="text-muted" style="padding:20px">No packets in this category.</div>';
      return;
    }

    // Show up to 200 packets in the table
    var displayLimit = 200;
    var displayed = hashes.slice(0, displayLimit);
    var mapA = r.packetMapA;
    var mapB = r.packetMapB;

    el.innerHTML =
      (hashes.length > displayLimit ? '<div class="text-muted" style="margin-bottom:8px">Showing first ' + displayLimit + ' of ' + hashes.length.toLocaleString() + ' packets.</div>' : '') +
      '<div class="analytics-table-scroll"><table class="data-table compare-table">' +
        '<thead><tr>' +
          '<th scope="col">Hash</th><th scope="col">Time</th><th scope="col">Type</th><th scope="col">Observer</th>' +
        '</tr></thead>' +
        '<tbody>' + displayed.map(function (h) {
          var p = mapA.get(h) || mapB.get(h);
          if (!p) return '';
          var typeName = PAYLOAD_LABELS[p.payload_type] || 'Type ' + p.payload_type;
          var obsLabel = '';
          if (currentView === 'both') {
            obsLabel = nameA + ', ' + nameB;
          } else if (currentView === 'onlyA') {
            obsLabel = nameA;
          } else {
            obsLabel = nameB;
          }
          return '<tr style="cursor:pointer" tabindex="0" role="row" data-action="navigate" data-value="#/packets/' + escapeHtml(h) + '">' +
            '<td class="mono" style="font-size:0.85em">' + escapeHtml(h.substring(0, 12)) + '</td>' +
            '<td>' + timeAgo(p.timestamp || p.first_seen) + '</td>' +
            '<td><span class="payload-badge badge-' + payloadTypeColor(p.payload_type) + '">' + escapeHtml(typeName) + '</span></td>' +
            '<td>' + obsLabel + '</td>' +
          '</tr>';
        }).join('') +
        '</tbody>' +
      '</table></div>';
  }

  // ===== #122 — reference-to-many mode =====================================

  var REF_WINDOW_LABELS = { 1: 'Last hour', 6: 'Last 6 hours', 24: 'Last 24 hours' };
  var REF_COLUMNS = [
    { key: 'name', label: 'Observer' },
    { key: 'total', label: 'Unique' },
    { key: 'shared', label: 'Shared' },
    { key: 'referenceOnly', label: 'Ref. only' },
    { key: 'otherOnly', label: 'Other only' },
    { key: 'referenceCoveragePct', label: 'Ref. sees' },
    { key: 'otherCoveragePct', label: 'Other sees' },
  ];

  function renderRefControls() {
    var el = document.getElementById('compareControls');
    if (!el) return;

    var optionsHtml = '<option value="">Select reference\u2026</option>' +
      observers.map(function (o) {
        var label = escapeHtml(o.name || o.id);
        var region = o.iata ? ' (' + escapeHtml(o.iata) + ')' : '';
        return '<option value="' + escapeHtml(o.id) + '">' + label + region + '</option>';
      }).join('');

    var hoursOptionsHtml = REF_WINDOWS.map(function (h) {
      return '<option value="' + h + '">' + escapeHtml(REF_WINDOW_LABELS[h]) + '</option>';
    }).join('');

    el.innerHTML =
      '<div class="compare-selector compare-ref-selector">' +
        '<div class="compare-select-group">' +
          '<label for="compareRefObs">Reference observer</label>' +
          '<select id="compareRefObs" class="compare-select">' + optionsHtml + '</select>' +
        '</div>' +
        '<div class="compare-select-group">' +
          '<label for="compareRefHours">Window</label>' +
          '<select id="compareRefHours" class="compare-select">' + hoursOptionsHtml + '</select>' +
        '</div>' +
      '</div>';

    var ddRef = document.getElementById('compareRefObs');
    var ddHours = document.getElementById('compareRefHours');
    if (refObserverId) ddRef.value = refObserverId;
    ddHours.value = String(refHours);

    ddRef.addEventListener('change', function () {
      refObserverId = ddRef.value || null;
      if (refObserverId) safeLocalStorageSet(REF_OBSERVER_LS_KEY, refObserverId);
      renderBreadcrumbs();
      // No reference: it draws the prompt and retires an older request.
      runReferenceComparison();
    });
    ddHours.addEventListener('change', function () {
      var h = parseInt(ddHours.value, 10);
      refHours = REF_WINDOWS.indexOf(h) >= 0 ? h : 24;
      if (refObserverId) runReferenceComparison();
    });
  }

  function updateRefUrl() {
    var updates = { mode: 'ref', ref: refObserverId || '', hours: refHours, a: '', b: '' };
    var newHash = window.URLState ? URLState.updateHashParams(updates, location.hash) : null;
    if (newHash && newHash !== location.hash && location.hash.split('?')[0] === '#/compare') {
      history.replaceState(null, '', newHash);
    }
  }

  // #122 — the "observers=" list the server compares the reference against:
  // every OTHER eligible observer /api/observers already returned (so the
  // existing visibility/blacklist policy applies identically to this mode),
  // capped to REF_MAX_OBSERVERS. A cap that actually truncates is surfaced
  // explicitly in renderRefContent, never silently.
  function refOtherObserverIds() {
    var ids = buildOtherObserverIds(observers, refObserverId);
    return { ids: ids.slice(0, REF_MAX_OBSERVERS), truncated: ids.length > REF_MAX_OBSERVERS, total: ids.length };
  }

  async function runReferenceComparison(opts) {
    var live = compareDraws.take();
    if (!refObserverId) { refResult = null; refError = null; renderRefContent(); return; }
    updateRefUrl();

    var others = refOtherObserverIds();
    if (others.ids.length === 0) {
      refResult = null;
      refError = 'No other observers are available to compare against this reference.';
      // PR#2119 review: an older request this call retired no longer clears
      // refLoading in its finally, and renderRefContent() shows the spinner
      // before the error.
      refLoading = false;
      refFailed = false;
      renderRefContent();
      return;
    }

    refLoading = true;
    refError = null;
    renderRefContent();

    // #122 — stale-response guard: a slower, older request (e.g. the
    // previous window) must never overwrite a newer one's result. Every
    // call that can change what should be displayed (window change,
    // reference change: a new call's ticket; mode switch, unmount: retire)
    // makes `live` false; only the newest response is applied (#2112).
    try {
      var resp = await api(
        '/analytics/observer-comparison?ref=' + encodeURIComponent(refObserverId) +
        '&hours=' + encodeURIComponent(refHours) +
        '&observers=' + others.ids.map(encodeURIComponent).join(','),
        { ttl: CLIENT_TTL.observerComparison || 20000, bust: !!(opts && opts.bust === true) }
      );
      if (!live()) return; // superseded by a newer request
      refResult = resp;
      refResult._truncated = others.truncated;
      refResult._eligibleTotal = others.total;
      refError = null;
      refFailed = false;
    } catch (e) {
      if (!live()) return;
      refResult = null;
      // #2038: only a refused request (400/422) shows the server's own
      // words; anything else (a 500 with a JSON error too) is a failed load
      // with "Try again", as in the Path Inspector.
      var refused = (e.status === 400 || e.status === 422) && e.body && e.body.error;
      refError = refused ? String(e.body.error) : 'The comparison could not be loaded.';
      refFailed = !refused;
    } finally {
      if (live()) refLoading = false;
    }
    var refContent = document.getElementById('compareContent');
    // #2038: a failed load leaves the flag for the next notice; anything else
    // (the result, or the server's words for a refused request) reads it, so
    // none is left on #compareContent.
    var tookFocus = !(refError && refFailed) && refContent && window.RetryNotice && window.RetryNotice.took(refContent);
    renderRefContent();
    if (tookFocus) { refContent.tabIndex = -1; refContent.focus({ preventScroll: true }); }
  }

  // #122 — toggle/change the active sort column; same column reverses
  // direction, a new column starts ascending. Pure client-side re-sort of
  // the already-fetched result, no refetch.
  function applyRefSort(column) {
    if (!refResult) return;
    if (refSortColumn === column) {
      refSortDir = refSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      refSortColumn = column;
      refSortDir = 'asc';
    }
    renderRefContent();
  }

  function refDrillDownLink(otherId) {
    return '#/compare?a=' + encodeURIComponent(refObserverId) + '&b=' + encodeURIComponent(otherId) +
      (refHours !== 24 ? '&hours=' + refHours : '');
  }

  function renderRefContent() {
    var content = document.getElementById('compareContent');
    if (!content) return;

    if (!refObserverId) {
      content.innerHTML = '<div class="text-center text-muted" style="padding:40px">Select a reference observer to compare it against every other eligible observer.</div>';
      return;
    }
    if (refLoading && !refResult) {
      content.innerHTML = '<div class="text-center text-muted" style="padding:40px">Comparing observers\u2026</div>';
      return;
    }
    if (refError && refFailed) {
      window.RetryNotice.show(content, refError, function () { runReferenceComparison({ bust: true }); });
      return;
    }
    if (refError) {
      content.innerHTML = '<div class="text-muted compare-error" style="padding:40px">' + escapeHtml(refError) + '</div>';
      return;
    }
    if (!refResult) {
      content.innerHTML = '<div class="text-center text-muted" style="padding:40px">No data.</div>';
      return;
    }

    var r = refResult;
    var refName = escapeHtml(r.reference.name || r.reference.id);
    var windowLabel = escapeHtml(REF_WINDOW_LABELS[r.window.hours] || (r.window.hours + 'h'));
    var rows = sortComparisonRows(r.rows, refSortColumn, refSortDir);

    var headerHtml =
      '<section class="compare-ref-headline" aria-label="Reference observer summary">' +
        '<div class="compare-ref-headline-name">' + refName + '</div>' +
        '<div class="compare-ref-headline-sub">' + r.reference.total.toLocaleString() + ' unique RX transmission' + (r.reference.total === 1 ? '' : 's') + ' — ' + windowLabel + '</div>' +
      '</section>';

    // #122 "Honest interpretation": no data vs. zero overlap are distinct,
    // and low overlap is never presented as a health/quality verdict.
    var noteHtml = '<p class="compare-ref-note">Counts cover the window above only and come from every retained RX observation in it, not a packet-list sample. Low overlap can reflect different locations, frequencies, routes, downtime, or reporting gaps — it is not a health score.</p>';
    if (r._truncated) {
      noteHtml += '<p class="compare-ref-note compare-warning">\u26A0\uFE0F Showing ' + r.rows.length + ' of ' + r._eligibleTotal + ' eligible observers (request limit). Results below are exact for the observers shown; the comparison is not over the full observer population.</p>';
    }

    if (r.reference.total === 0) {
      noteHtml = '<p class="compare-ref-note compare-warning">\u26A0\uFE0F ' + refName + ' has no retained RX data in this window — percentages below are unavailable, not zero.</p>' + noteHtml;
    }

    if (rows.length === 0) {
      content.innerHTML = headerHtml + noteHtml + '<div class="text-muted" style="padding:20px">No other eligible observers to compare.</div>';
      return;
    }

    var tableHtml =
      '<div class="analytics-table-scroll"><table class="data-table compare-ref-table">' +
        '<thead><tr>' +
        REF_COLUMNS.map(function (c) {
          var on = refSortColumn === c.key;
          var arrow = on ? (refSortDir === 'asc' ? ' ▲' : ' ▼') : '';
          return '<th scope="col"><button type="button" class="compare-ref-sort-btn' + (on ? ' active' : '') + '" data-sort="' + c.key + '" aria-sort="' + (on ? (refSortDir === 'asc' ? 'ascending' : 'descending') : 'none') + '">' + escapeHtml(c.label) + arrow + '</button></th>';
        }).join('') +
        '</tr></thead>' +
        '<tbody>' + rows.map(function (row) {
          var name = escapeHtml(row.observerName || row.observerId);
          return '<tr tabindex="0" role="row" data-action="navigate" data-value="' + escapeHtml(refDrillDownLink(row.observerId)) + '" style="cursor:pointer" title="Drill into ' + refName + ' vs. ' + name + '">' +
            '<td>' + name + '</td>' +
            '<td class="mono">' + row.total.toLocaleString() + '</td>' +
            '<td class="mono">' + row.shared.toLocaleString() + '</td>' +
            '<td class="mono">' + row.referenceOnly.toLocaleString() + '</td>' +
            '<td class="mono">' + row.otherOnly.toLocaleString() + '</td>' +
            '<td class="mono">' + escapeHtml(formatCoveragePct(row.referenceCoveragePct)) + '</td>' +
            '<td class="mono">' + escapeHtml(formatCoveragePct(row.otherCoveragePct)) + '</td>' +
          '</tr>';
        }).join('') +
        '</tbody>' +
      '</table></div>';

    content.innerHTML = headerHtml + noteHtml + tableHtml;
  }

  registerPage('compare', { init: init, destroy: destroy });
})();
