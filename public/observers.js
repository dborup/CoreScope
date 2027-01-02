/* === CoreScope — observers.js === */
'use strict';

// Issue #1478 — naive-clock warning chip.
// Exposed as a window global so the renderer (and a jsdom-style test) can
// call it without depending on the IIFE-scoped helpers below. Returns the
// chip HTML when the observer's clock is currently flagged naive, or "" when
// it's clean — never throws.
window.ObserversNaiveChip = {
  render: function (o) {
    if (!o || o.clock_naive !== true) return '';
    var sec = Number(o.clock_skew_seconds || 0);
    var absSec = Math.abs(sec);
    var magnitude;
    if (absSec >= 3600) {
      magnitude = (absSec / 3600).toFixed(absSec >= 36000 ? 0 : 1) + 'h';
    } else if (absSec >= 60) {
      magnitude = Math.round(absSec / 60) + 'm';
    } else {
      magnitude = absSec + 's';
    }
    var dir = sec < 0 ? 'behind' : 'ahead of';
    var count = Number(o.clock_skew_count_24h || 0);
    var tip = 'Observer\u2019s local clock is ' + magnitude + ' ' + dir
      + ' UTC — per-packet timing for this observer is being clamped to ingest time'
      + (count > 0 ? ' (' + count + ' events in last 24h)' : '')
      + '. Fix: set the host clock to UTC, or emit Z-suffixed/offset-aware timestamps.';
    return '<span class="obs-clock-naive-chip" title="' + tip.replace(/"/g, '&quot;')
      + '" aria-label="' + tip.replace(/"/g, '&quot;')
      + '" style="margin-left:6px;cursor:help">'
      + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>'
      + '</span>';
  },
};

// #1562 — Pure helper for computing + rendering the observers-page aggregate
// header. Split out as a window global so it's unit-testable in a vm sandbox
// without needing a DOM, AND so the render path has one obvious place to wire
// the "Last updated: X ago" freshness label.
//
// Why this exists (per #1562): the header used to derive Online/Stale/Offline
// counts inline from a possibly-stale cached /api/observers payload, with no
// UI signal that the data could be stale. After #1551 added Cache-Control:
// no-store on the server response, the in-memory client cache (api() ttl)
// could still serve old data. The "Last updated" label makes that visible;
// manual refresh now also bypasses the cache (bust: true).
window.ObserversSummary = (function () {
  // #1563 — Single source of truth: aggregate counts MUST come from the
  // same classifier used to render the per-row dots. Previously this helper
  // had its own hardcoded thresholds parallel to healthStatus(); operators
  // would see "5 Online" in the header but count 12 green rows by hand
  // (regression of #1562). We now delegate to window.observerHealthStatus
  // (exposed below by the IIFE) and map its returned .cls to the bucket.
  //
  // A default fallback classifier is kept for the case where this module
  // is loaded BEFORE observers.js wires up window.observerHealthStatus
  // (e.g. legacy test paths). It mirrors the canonical thresholds, but
  // production code paths always hit window.observerHealthStatus.
  function defaultClassify(lastSeen) {
    if (!lastSeen) return { cls: 'health-red' };
    var ago = Date.now() - new Date(lastSeen).getTime();
    var tolerance = 30000;
    if (ago < 600000 + tolerance) return { cls: 'health-green' };
    if (ago < 3600000 + tolerance) return { cls: 'health-yellow' };
    return { cls: 'health-red' };
  }

  function computeCounts(observers) {
    var online = 0, stale = 0, offline = 0;
    var list = Array.isArray(observers) ? observers : [];
    var classifier = (typeof window !== 'undefined' && typeof window.observerHealthStatus === 'function')
      ? window.observerHealthStatus
      : defaultClassify;
    for (var i = 0; i < list.length; i++) {
      var h = classifier(list[i] && list[i].last_seen) || { cls: 'health-red' };
      if (h.cls === 'health-green') online++;
      else if (h.cls === 'health-yellow') stale++;
      else offline++;
    }
    return { online: online, stale: stale, offline: offline, total: list.length };
  }

  // Keep the notice separate from the count. The link can disappear
  // when local limits rule out every measured exit.
  function roleHtml(role) {
    var H = window.ExitNodeHint;
    var notice = H && H.localLimitsActive && H.localLimitsActive()
      ? '<span class="obs-stat" data-testid="obs-local-limits">Exit-node limits set in this browser</span>'
      : '';
    return (window.ObserverRole ? window.ObserverRole.summaryHtml(role) : '') + notice;
  }

  // Renders the obs-summary block as a string. fetchedAt is a ms epoch
  // timestamp (or null/0 for "unknown" — first render before any successful
  // fetch). When fetchedAt is older than 60s, the timestamp gets the
  // obs-updated-stale class so operators see the data is going stale.
  // #1182: `position` is optional, {none, filter}: the count of observers
  // without a position, as a link to #/observers?position=none, and a Clear
  // chip while a ?position= filter is on.
  // #1247 M3: `role` is optional, {exitnode, filter}: the "N exit nodes"
  // link to #/observers?role=exitnode and its Clear chip (ObserverRole).
  function renderHeader(counts, fetchedAt, position, role) {
    var c = counts || { online: 0, stale: 0, offline: 0, total: 0 };
    var updatedHtml = '';
    if (fetchedAt) {
      var ageMs = Date.now() - fetchedAt;
      var staleCls = ageMs > 60000 ? ' obs-updated-stale' : '';
      var iso = new Date(fetchedAt).toISOString();
      updatedHtml = '<span class="obs-stat obs-updated' + staleCls
        + '" data-action="obs-refresh" role="button" tabindex="0"'
        + ' title="Click to force a fresh fetch (bypass client cache)"'
        + ' aria-label="Last updated ' + timeAgo(iso) + ' — click to refresh">'
        + 'Last updated: ' + timeAgo(iso) + '</span>';
    }
    return ''
      + '<div class="obs-summary">'
      +   '<span class="obs-stat"><span class="health-dot health-green"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"></use></svg></span> ' + c.online + ' Online</span>'
      +   '<span class="obs-stat"><span class="health-dot health-yellow"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-triangle"></use></svg></span> ' + c.stale + ' Stale</span>'
      +   '<span class="obs-stat"><span class="health-dot health-red"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-x"></use></svg></span> ' + c.offline + ' Offline</span>'
      +   '<span class="obs-stat"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-broadcast"></use></svg> ' + c.total + ' Total</span>'
      +   positionHtml(position)
      +   roleHtml(role)
      +   updatedHtml
      + '</div>';
  }

  var POSITION_LABEL = { none: 'None', gps: 'GPS', approx: 'Estimated' };
  function positionHtml(position) {
    if (!position) return '';
    var none = Math.max(0, Math.floor(Number(position.none) || 0));
    var html = '<a class="obs-stat obs-position-stat" href="#/observers?position=none" data-action="obs-position-filter"'
      + ' data-testid="obs-position-stat" title="Show the observers without a position">'
      + '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-warning"></use></svg> '
      + none + ' without position</a>';
    var f = position.filter;
    if (POSITION_LABEL.hasOwnProperty(f)) {
      html += '<button type="button" class="obs-position-chip" data-action="obs-position-clear" data-testid="obs-position-clear"'
        + ' aria-label="Position: ' + POSITION_LABEL[f] + ' — clear the filter">Position: ' + POSITION_LABEL[f]
        + ' <svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-x"></use></svg> Clear</button>';
    }
    return html;
  }

  return { computeCounts: computeCounts, renderHeader: renderHeader, roleHtml: roleHtml };
})();

// #1644 — preserveCompareSelection
//
// Why: renderObservers() rewrites <tbody>.innerHTML on every 30s
// refresh (and on every WS-driven repaint), which destroys every
// `<input data-compare-select>` node along with its checked state.
// That manifested as "checkboxes randomly uncheck each other" — it
// wasn't sibling interference, it was the whole tbody being replaced
// underneath an active selection.
//
// The fix is surgical: snapshot the set of ids that were checked
// BEFORE we touch the DOM, then walk the new boxes after `innerHTML=`
// and re-set .checked on any whose `value` (observer id) was in the
// snapshot. O(n) over visible rows.
//
// Pure helper so it's testable in jsdom-less Node (see
// test-issue-1644-redesign.js). DO NOT inline this in render() —
// the unit test introspects the global by name.
window.preserveCompareSelection = function preserveCompareSelection(prevIds, tbody) {
  if (!tbody || !prevIds || typeof tbody.querySelectorAll !== 'function') return;
  var boxes = tbody.querySelectorAll('input[data-compare-select]');
  for (var i = 0; i < boxes.length; i++) {
    if (prevIds.has(boxes[i].value)) boxes[i].checked = true;
  }
};

(function () {
  let observers = [];
  let _fetchedAt = 0; // #1562: ms epoch when the current `observers` payload was received
  let _loadObserversReqId = 0; // #1563: monotonic id; resolutions older than the latest are discarded
  let loadFailed = false; // #2038: the newest load failed; its notice stays until one succeeds
  let obsSkewMap = {}; // observerID → {offsetSec, samples}
  let obsAirtimeMap = {}; // #479 observerID → tx_airtime_pct_1h
  let obsRxAirtimeMap = {}; // #497 observerID → rx_airtime_pct_1h
  let obsAirtimeWarnPct; // #479 duty_cycle_warn_pct from the summary
  let wsHandler = null;
  let refreshTimer = null;
  let regionChangeHandler = null;
  let _obsSortCtl = null; // #1641 r1 finding #6: tracked TableSort controller for destroy-before-reinit
  let _mqttPanelTeardown = null; // #1043: teardown fn for the MQTT status panel timer
  let positionFilter = null; // #1182: 'gps' | 'approx' | 'none' | null, from #/observers?position=
  let scoreMap = new Map(); // #1183: observer id → ObserverScore result, rebuilt once per load
  let sortLink = null; // #1183: {column, direction} from #/observers?sort=&dir=, or the last header click
  let roleFilter = null; // #1247 M3: 'exitnode' | null, from #/observers?role=
  let badgeTextSync = null; // #1247 M3: re-derives the Exit node badge's text colour on a theme change
  let themeObserver = null; // #1247 M3: watches <html data-theme> (the dark toggle fires no event)

  // Customize reads the same measured total as the regional header,
  // even when a position or role filter hides rows. No extra pass or fetch.
  let measuredCount = null;
  window.ObserversSummary.measuredCount = () => measuredCount;
  function setMeasuredCount(value) {
    if (value === measuredCount) return;
    measuredCount = value;
    if (window.CustomEvent) window.dispatchEvent(new CustomEvent('observer-hint-count-changed'));
  }

  function init(app) {
    app.innerHTML = `
      <div class="observers-page">
        <div class="page-header">
          <h2>Observer Status</h2>
          <button type="button" class="btn-secondary" data-action="compare-observers"
                  title="Compare two observers side-by-side"
                  aria-label="Compare observers">
            <svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"></use></svg><span>Compare observers</span>
          </button>
          <button type="button" class="btn-secondary" data-action="compare-selected"
                  title="Select exactly two rows to compare"
                  aria-label="Compare selected observers"
                  aria-disabled="true" disabled>
            <svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-scales"></use></svg><span>Compare selected (<span data-role="compare-count">0</span>)</span>
          </button>
          <span class="obs-refresh-spacer"></span>
          <button class="btn-icon" data-action="obs-refresh" title="Refresh" aria-label="Refresh observers"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-arrow-clockwise"></use></svg></button>
        </div>
        <div id="obsRegionFilter" class="region-filter-container"></div>
        <div id="mqttStatusPanel" class="mqtt-status-panel-container"></div>
        <div id="obsContent"><div class="text-center text-muted" style="padding:40px">Loading…</div></div>
      </div>`;
    RegionFilter.init(document.getElementById('obsRegionFilter'));
    // #1182: the deep link. A hashchange re-inits the page, so this also
    // covers a link followed while the page is open.
    positionFilter = window.ObserverPosition ? window.ObserverPosition.parsePositionFilter(location.hash) : null;
    // #1183: ?sort=<key>&dir=asc|desc wins over the stored sort for this load.
    sortLink = window.ObserverScoreUI ? window.ObserverScoreUI.parseSortLink(location.hash) : null;
    // #1247 M3: ?role=exitnode, the same way.
    roleFilter = window.ObserverRole ? window.ObserverRole.parseRoleFilter(location.hash) : null;
    // #1043: mount the MQTT source status panel above the observers
    // table. Self-refreshes every 10s; tear down in destroy() so the
    // SPA route change doesn't leak the timer.
    if (typeof window !== 'undefined' && window.MqttStatusPanel) {
      _mqttPanelTeardown = window.MqttStatusPanel.mount(document.getElementById('mqttStatusPanel'));
    }
    regionChangeHandler = RegionFilter.onChange(function () { render(); });
    if (window.ExitNodeHint && window.addEventListener) window.addEventListener('exit-hint-changed', refreshHints);
    loadObservers();
    // #405 — Bind the delegated handlers to the observers page's OWN
    // container, not the shared #app. The next page's init rebuilds
    // app.innerHTML, which discards this subtree (and its listeners) with
    // it; binding to #app instead left these handlers firing on every
    // later page and stacking on each revisit (same leak class #402 fixed
    // in compare.js). All interactive targets — header buttons, the
    // last-updated pill and the table rows — live inside .observers-page,
    // so delegation here still catches every event it did on #app.
    var pageEl = app.querySelector('.observers-page');
    // #1247 M3: the Exit node badge's text follows its colour, through the
    // shared roles.js syncTextColorVar (MCContrast, CSS colour names too).
    // Once now, then on a customizer edit, a preset or a light/dark switch.
    if (typeof window.syncTextColorVar === 'function') {
      badgeTextSync = function () { window.syncTextColorVar('--obs-exitnode'); };
      badgeTextSync();
      ['theme-changed', 'theme-refresh', 'cb-preset-changed'].forEach(function (ev) { window.addEventListener(ev, badgeTextSync); });
      if (typeof MutationObserver === 'function') {
        themeObserver = new MutationObserver(badgeTextSync);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      }
    }
    // Event delegation for data-action buttons
    pageEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      // #1183: the Score cell opens its breakdown; the row does not navigate.
      if (btn && btn.dataset.action === 'obs-score') {
        e.preventDefault();
        e.stopPropagation();
        openScoreBreakdown(btn);
        return;
      }
      if (btn && btn.dataset.action === 'obs-refresh') loadObservers({ bust: true });
      if (btn && (btn.dataset.action === 'obs-position-filter' || btn.dataset.action === 'obs-position-clear')) {
        e.preventDefault();
        setPositionFilter(btn.dataset.action === 'obs-position-filter' ? 'none' : null);
        return;
      }
      if (btn && (btn.dataset.action === 'obs-role-filter' || btn.dataset.action === 'obs-role-clear')) {
        e.preventDefault();
        setRoleFilter(btn.dataset.action === 'obs-role-filter' ? 'exitnode' : null);
        return;
      }
      if (btn && btn.dataset.action === 'compare-observers') {
        location.hash = '#/compare';
        return;
      }
      if (btn && btn.dataset.action === 'compare-selected') {
        var picked = collectSelectedIds();
        if (picked.length === 2) {
          location.hash = '#/compare?a=' + encodeURIComponent(picked[0]) + '&b=' + encodeURIComponent(picked[1]);
        }
        return;
      }
      // #1640 — per-row checkbox: toggle, update compare-selected button state.
      var cb = e.target.closest('input[data-compare-select]');
      if (cb) {
        updateCompareSelectedState();
        return;
      }
      var row = e.target.closest('tr[data-action="navigate"]');
      if (row) {
        // #1056 AC#4: at narrow widths, open detail in slide-over instead of
        // navigating to a separate page.
        if (window.SlideOver && window.SlideOver.shouldUse()) {
          e.preventDefault();
          openObserverSlideOver(row.dataset.value);
          return;
        }
        location.hash = row.dataset.value;
      }
    });
    // #209 — Keyboard accessibility for observer rows (bound to the page
    // container, not #app — see the #405 note above).
    pageEl.addEventListener('keydown', function (e) {
      // #1562 — Last-updated pill (role=button) supports Enter/Space to
      // force a fresh fetch, matching click behavior on data-action="obs-refresh".
      var refreshBtn = e.target.closest('[data-action="obs-refresh"]');
      if (refreshBtn && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        loadObservers({ bust: true });
        return;
      }
      var scoreEl = e.target.closest('[data-action="obs-score"]');
      if (scoreEl && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        e.stopPropagation();
        openScoreBreakdown(scoreEl);
        return;
      }
      var row = e.target.closest('tr[data-action="navigate"]');
      if (!row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      // #1644 — Space on the compare box ticks it: a key on a control in
      // the row is the control's.
      if (!window.TableFocus.rowKey(e, row)) return;
      e.preventDefault();
      if (window.SlideOver && window.SlideOver.shouldUse()) {
        openObserverSlideOver(row.dataset.value);
        return;
      }
      location.hash = row.dataset.value;
    });
    // Auto-refresh every 30s
    refreshTimer = setInterval(loadObservers, 30000);
    wsHandler = debouncedOnWS(function (msgs) {
      if (msgs.some(function (m) { return m.type === 'packet'; })) loadObservers();
    });
  }

  function destroy() {
    _loadObserversReqId++; // an in-flight load or a late rescore must not paint a left page
    if (wsHandler) offWS(wsHandler);
    wsHandler = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    if (regionChangeHandler) RegionFilter.offChange(regionChangeHandler);
    if (window.removeEventListener) window.removeEventListener('exit-hint-changed', refreshHints);
    regionChangeHandler = null;
    if (_obsSortCtl && typeof _obsSortCtl.destroy === 'function') {
      try { _obsSortCtl.destroy(); } catch (_) { /* ignore */ }
    }
    _obsSortCtl = null;
    if (typeof _mqttPanelTeardown === 'function') {
      try { _mqttPanelTeardown(); } catch (_) { /* ignore */ }
    }
    _mqttPanelTeardown = null;
    observers = [];
    loadFailed = false;
    _fetchedAt = 0;
    setMeasuredCount(null);
    positionFilter = null;
    roleFilter = null;
    if (badgeTextSync) {
      ['theme-changed', 'theme-refresh', 'cb-preset-changed'].forEach(function (ev) { window.removeEventListener(ev, badgeTextSync); });
    }
    badgeTextSync = null;
    if (themeObserver) themeObserver.disconnect();
    themeObserver = null;
    scoreMap = new Map();
    sortLink = null;
    obsSkewMap = {};
    obsAirtimeMap = {};
    obsRxAirtimeMap = {};
  }

  // #1183: score every observer once per load (one `now`, one config);
  // render, sort and the breakdown read this map.
  function scoreObservers(skewData) {
    scoreMap = window.ObserverScore
      ? window.ObserverScore.computeAll(observers, { calibrations: Array.isArray(skewData) ? skewData : [] })
      : new Map();
  }

  async function loadObservers(opts) {
    var bust = !!(opts && opts.bust);
    // #1563 — in-flight guard: every call gets a monotonic id; when we
    // resolve, if a newer call has started, drop this result silently.
    // Prevents a slow auto-refresh from clobbering a fresh manual bust
    // (or vice versa) with stale data + a misleading "0s ago" pill.
    var myId = ++_loadObserversReqId;
    try {
      const [data, skewData, airData, configLanded] = await Promise.all([
        api('/observers', { ttl: CLIENT_TTL.observers, bust: bust }),
        // #1183 M3: the shared clock-skew call (same request as the detail
        // page and My Mesh), [] on failure. Guarded like the scoring below:
        // without observer-score.js only the score is missing, not the list.
        window.ObserverScore ? window.ObserverScore.loadCalibrations(api) : Promise.resolve([]),
        // #479 — rolling 1 h TX airtime; one bulk call, not per observer.
        api('/observers/metrics/summary?window=1h', { ttl: 30000 }).catch(function() { return {}; }),
        // #1183 M4: the score and the Status column use the operator's
        // observerScore and healthThresholds from /api/config/client
        // (roles.js). A cold load that beat it scored with the built-ins
        // until the 30 s refresh. The request is already in flight, and
        // MeshConfigReady never rejects. It has no deadline, though, so the
        // wait is bounded (#1243 N2): a hanging config paints with the
        // built-ins and rescores once the config lands (below).
        typeof window.meshConfigReadyWithin === 'function'
          ? window.meshConfigReadyWithin()
          : Promise.resolve(window.MeshConfigReady).then(function () { return true; })
      ]);
      if (myId !== _loadObserversReqId) return; // stale resolve, newer in-flight
      loadFailed = false;
      observers = data.observers || [];
      _fetchedAt = Date.now(); // #1562: stamp freshness for the header label
      obsAirtimeMap = {};
      obsRxAirtimeMap = {};
      obsAirtimeWarnPct = airData && airData.duty_cycle_warn_pct;
      ((airData && airData.observers) || []).forEach(function(a) {
        if (a && a.observer_id) { obsAirtimeMap[a.observer_id] = a.tx_airtime_pct_1h; obsRxAirtimeMap[a.observer_id] = a.rx_airtime_pct_1h; }
      });
      obsSkewMap = {};
      (Array.isArray(skewData) ? skewData : []).forEach(function(s) {
        if (s && s.observerID) obsSkewMap[s.observerID] = s;
      });
      scoreObservers(skewData);
      render();
      // #2038: the keyboard was on "Try again", which has just gone.
      const obsHost = document.getElementById('obsContent');
      if (obsHost && window.RetryNotice && window.RetryNotice.took(obsHost)) { obsHost.tabIndex = -1; obsHost.focus({ preventScroll: true }); }
      if (!configLanded) {
        // #1243 N2: painted before the client config; rescore with it
        // when it lands, unless a newer load or destroy() came first.
        Promise.resolve(window.MeshConfigReady).then(function () {
          if (myId !== _loadObserversReqId) return;
          scoreObservers(skewData);
          render();
        });
      }
    } catch (e) {
      if (myId !== _loadObserversReqId) return; // discard stale error too
      loadFailed = true;
      setMeasuredCount(null);
      // #2038: plain words and "Try again" (not the error text); the next
      // failed refresh leaves an unpressed button where it is.
      const host = document.getElementById('obsContent');
      const shown = host && host.querySelector('.retry-notice-btn');
      if (host && !(shown && !shown.disabled)) {
        if (window.RetryNotice) window.RetryNotice.show(host, 'The observers could not be loaded.', function () { loadObservers({ bust: true }); });
        else host.textContent = 'The observers could not be loaded.';
      }
    }
  }

  // NOTE: Comparing server timestamps to Date.now() can skew if client/server
  // clocks differ. We add ±30s tolerance to thresholds to reduce false positives.
  // `now` (ms) is optional and defaults to Date.now(), so a caller scoring many
  // rows in one pass (ObserverScore, #1183) can use one timestamp for all.
  function healthStatus(lastSeen, now) {
    if (!lastSeen) return { cls: 'health-red', label: 'Unknown' };
    const ago = (now != null && isFinite(Number(now)) ? Number(now) : Date.now()) - new Date(lastSeen).getTime();
    const tolerance = 30000; // 30s tolerance for clock skew
    // Issue #1552 — thresholds are operator-configurable via config.json
    // healthThresholds.observerOnlineMinutes / observerStaleMinutes, surfaced
    // to the client through window.HEALTH_THRESHOLDS. Defaults are 60 min
    // Online / 1440 min (24h) Stale, matching node thresholds (#1552).
    const th = (typeof window !== 'undefined' && window.HEALTH_THRESHOLDS) || {};
    const onlineMs = th.observerOnlineMs || 3600000;
    const staleMs = th.observerStaleMs || 86400000;
    if (ago < onlineMs + tolerance) return { cls: 'health-green', label: 'Online' };
    if (ago < staleMs + tolerance) return { cls: 'health-yellow', label: 'Stale' };
    return { cls: 'health-red', label: 'Offline' };
  }
  // Issue #1552 — exposed for tests and external callers.
  // #1563 — Expose for ObserversSummary so aggregate counts and per-row dots
  // share ONE classifier (single source of truth). If anything reintroduces
  // parallel thresholds, the new ObserversSummary regression test breaks.
  window.observerHealthStatus = healthStatus;

  function packetBadge(o) {
    const warnIcon = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-warning"></use></svg>';
    const broadcastIcon = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-broadcast"></use></svg>';
    if (!o.last_packet_at) return '<span title="No packets ever observed">' + broadcastIcon + warnIcon + ' never</span>';
    const pktAgo = Date.now() - new Date(o.last_packet_at).getTime();
    const statusAgo = o.last_seen ? Date.now() - new Date(o.last_seen).getTime() : Infinity;
    const gap = pktAgo - statusAgo;
    if (gap > 600000) {
      return `<span title="Last packet ${timeAgo(o.last_packet_at)} — status is newer by ${Math.round(gap/60000)}min. Observer may be alive but not forwarding packets.">${broadcastIcon}${warnIcon} ${timeAgo(o.last_packet_at)}</span>`;
    }
    return timeAgo(o.last_packet_at);
  }

  // #1865 follow-up (cwichura, PR #1867): /neighbors reports are opt-in
  // firmware and unavailable on non-PSRAM hardware, so absence is common
  // and NOT a fault — never render a warning icon or red styling here,
  // just a neutral dash with an explanatory title.
  // #633 M2: "3h ago · 12" — the visible neighbours of the latest report
  // (the server never counts a hidden one); the total is in the title. Still
  // neutral: no stale colour, no warning, whatever the age.
  function neighborsReportBadge(o) {
    const icon = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-share-network"></use></svg>';
    const s = window.ObserverNeighborReport.neighborsSummary(o);
    if (!s.reported) {
      return '<span class="text-muted" title="This observer has never sent a /neighbors report — the feature is opt-in firmware and unavailable on non-PSRAM hardware, so this is expected for many observers.">—</span>';
    }
    return '<span title="' + escapeHtml(window.ObserverNeighborReport.reportTitle(s, timeAgo)) + '">' + icon + ' ' + escapeHtml(window.ObserverNeighborReport.reportText(s, timeAgo, false)) + '</span>';
  }
  window.neighborsReportBadge = neighborsReportBadge;

  // #1789 — Firmware strings can be long, e.g.
  // "v1.16.0-07a3ca9 Build: 2025-..."; truncate the "Build:" suffix for the
  // display string, keeping the full value in the cell's title= attr.
  function truncateBuildSuffix(s) {
    if (!s) return '';
    const idx = s.indexOf('Build:');
    if (idx < 0) return s;
    return s.slice(0, idx).replace(/[\s,;-]+$/, '');
  }

  function uptimeStr(firstSeen) {
    if (!firstSeen) return '—';
    const ms = Date.now() - new Date(firstSeen).getTime();
    const d = Math.floor(ms / 86400000);
    const h = Math.floor((ms % 86400000) / 3600000);
    if (d > 0) return `${d}d ${h}h`;
    const m = Math.floor((ms % 3600000) / 60000);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function sparkWidth(count, max) {
    return Math.min(100, Math.round((count / max) * 100)) + '%';
  }

  function sparkBar(count, max) {
    if (max === 0) return `<span class="text-muted">0/hr</span>`;
    return `<span style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap"><span style="display:inline-block;width:60px;height:12px;background:var(--border);border-radius:3px;overflow:hidden;vertical-align:middle"><span data-obs-rate style="display:block;height:100%;width:${sparkWidth(count, max)};background:linear-gradient(90deg,#3b82f6,#60a5fa);border-radius:3px"></span></span><span style="font-size:11px">${count}/hr</span></span>`;
  }

  function regionObservers() {
    const selected = RegionFilter.getSelected();
    return selected ? observers.filter(o => o.iata && selected.includes(o.iata)) : observers;
  }

  const noObservers = '<div class="obs-empty text-center text-muted" style="padding:40px">No observers found.</div>';

  function render() {
    const el = document.getElementById('obsContent');
    if (!el || loadFailed) return; // a failure stays one until a load succeeds (#2038)

    // #1644 — snapshot compare-selection BEFORE we rewrite tbody.innerHTML.
    // The 30s auto-refresh (and any WS-driven repaint) destroys every
    // checkbox node; without this snapshot the user's selection silently
    // vanished. See window.preserveCompareSelection above.
    var _prevSelected = new Set();
    var _prevBoxes = document.querySelectorAll(
      '#obsTable tbody input[data-compare-select]:checked'
    );
    for (var _i = 0; _i < _prevBoxes.length; _i++) _prevSelected.add(_prevBoxes[_i].value);

    // #1632: the rewrite replaces the whole table, and whatever had the
    // keyboard focus in it with it.
    var table = document.getElementById('obsTable');
    var kept = table && window.TableFocus ? tableFocus(table) : null;
    renderList(el, { previousSelection: _prevSelected });
    if (kept) restoreTableFocus(kept);
  }

  // #1632: the focus in the table (TableFocus, table-focus.js): a row by its
  // observer, a header row by its place, and the control by its cell and its
  // place among the cell's controls. Null when the focus is not in the table.
  // from: what to snapshot in place of the focused element (#1662).
  function tableFocus(table, from) {
    return window.TableFocus.capture(table, function (tr) {
      return tr.parentNode && tr.parentNode.tagName === 'THEAD' ? '' : tr.getAttribute('data-observer-id');
    }, null, from);
  }

  function restoreTableFocus(f) {
    window.TableFocus.focus(tableFocusTarget(f));
  }

  // The same control in the same observer's row (or the same header), found
  // with one lookup. An observer that is gone gives the row now in its
  // place, or the last row; nothing left to focus there gives the table's
  // first control. No table (no observer left): null.
  function tableFocusTarget(f) {
    var T = window.TableFocus;
    var table = document.getElementById('obsTable');
    if (!table) return null;
    var tr = f.section === 'thead'
      ? table.tHead && table.tHead.rows[f.row]
      : table.querySelector('tbody tr[data-observer-id="' + CSS.escape(f.key) + '"]');
    var rows = f.section !== 'thead' && table.tBodies[0] ? table.tBodies[0].rows : null;
    return T.target(tr, f, rows) || T.focusables(table)[0] || null;
  }

  // #1662: the row the slide-over opens from (its control when that has the
  // focus), snapshot before the slide-over takes the focus. A refresh while
  // it is open replaces that row; closing focuses the same observer's row,
  // found then.
  function slideOverOpener(id) {
    var table = document.getElementById('obsTable');
    var tr = table && table.querySelector('tbody tr[data-observer-id="' + CSS.escape(id) + '"]');
    if (!tr) return null;
    return tableFocus(table, tr.contains(document.activeElement) ? document.activeElement : tr);
  }

  function renderList(el, { previousSelection, table }) {
    // The region filter, then the #1182 ?position= filter through the shared
    // ObserverPosition.positionPass: its counts are over the region's
    // observers, so "N without position" does not drop to 0 while another
    // position filter is on. Then the #1247 ?role= filter (ObserverRole
    // .rolePass), whose exit node count is over the same region's
    // observers. O(n) each.
    const P = window.ObserverPosition;
    const R = window.ObserverRole;
    const inRegion = regionObservers();
    const pass = P ? P.positionPass(inRegion, positionFilter) : { rows: inRegion, counts: null };
    const positionSummary = pass.counts ? { none: pass.counts.none, filter: positionFilter } : null;
    const roleCounts = R ? R.rolePass(inRegion, null).counts : { exitnode: 0, defined: 0, measured: 0 };
    if (_fetchedAt) setMeasuredCount(roleCounts.measured);
    const filtered = R && roleFilter ? R.rolePass(pass.rows, roleFilter).rows : pass.rows;
    const roleSummary = { exitnode: roleCounts.exitnode, defined: roleCounts.defined, measured: roleCounts.measured, filter: roleFilter };

    if (!table && filtered.length === 0) {
      el.innerHTML = ((positionFilter && positionSummary) || roleFilter
        ? window.ObserversSummary.renderHeader(window.ObserversSummary.computeCounts(filtered), _fetchedAt, positionSummary, roleSummary)
        : window.ObserversSummary.roleHtml(null)) + noObservers;
      updateCompareSelectedState();
      return;
    }

    const maxPktsHr = Math.max(1, ...filtered.map(o => o.packetsLastHour || 0));

    // #1562 — Aggregate counts + "Last updated" freshness label come from the
    // pure ObserversSummary helper (unit-tested in test-issue-1562-*).
    const summaryCounts = window.ObserversSummary.computeCounts(filtered);
    const summaryHtml = window.ObserversSummary.renderHeader(summaryCounts, _fetchedAt, positionSummary, roleSummary);

    if (table) {
      el.querySelector('.obs-summary').outerHTML = summaryHtml;
      patchFilteredExits(table, filtered, rowsHtml, maxPktsHr);
      return;
    }

    function rowsHtml(list) {
      return list
        .map(o => {
          const h = healthStatus(o.last_seen);
          const shapeIcon = h.cls === 'health-green'
            ? '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"></use></svg>'
            : h.cls === 'health-yellow'
            ? '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-triangle"></use></svg>'
            : '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-x"></use></svg>';
          // TableSort reads NaN-sortable raw values from each cell's
          // data-value attr (table-sort.js comparators.numeric/time sort
          // NaN last). Empty string ⇒ NaN ⇒ missing-sorts-last.
          const _lastSeenMs  = o.last_seen      ? new Date(o.last_seen).getTime()      : '';
          const _lastPktMs   = o.last_packet_at ? new Date(o.last_packet_at).getTime() : '';
          const _firstSeenMs = o.first_seen     ? new Date(o.first_seen).getTime()     : 0;
          const _uptimeMs    = _firstSeenMs ? (Date.now() - _firstSeenMs) : '';
          const _skewSec = (obsSkewMap[o.id] && obsSkewMap[o.id].samples)
            ? Math.abs(Number(obsSkewMap[o.id].offsetSec) || 0)
            : '';
          // #1641 r1 finding #1: Packet Health sortable rank must differ
          // from Last Packet — use the health bucket, not the timestamp.
          // Higher rank = healthier; matches the desc-by-default semantics.
          const _healthRank = h.cls === 'health-green' ? 2 : (h.cls === 'health-yellow' ? 1 : 0);
          const _packetCount = (o.packet_count != null) ? o.packet_count : '';
          const _packetsHour = (o.packetsLastHour != null) ? o.packetsLastHour : '';
          // #633 M2: "<report ms>:<count>", sorted by compareReport (time, ties by count).
          const _neighborsReportSort = window.ObserverNeighborReport.sortValue(window.ObserverNeighborReport.neighborsSummary(o));
          const _score = scoreMap.get(o.id);
          const _roleRank = R ? R.roleRank(o) : 0;
          return `<tr style="cursor:pointer" tabindex="0" role="row" data-action="navigate" data-value="#/observers/${encodeURIComponent(o.id)}" data-observer-id="${escapeHtml(o.id)}">
            <td data-value="${_healthRank}"><span class="health-dot ${h.cls}" title="${h.label}">${shapeIcon}</span> ${h.label}</td>
            <td data-testid="obs-cell-score" data-value="${_score ? _score.score : ''}">${_scoreCell(_score)}</td>
            <td data-testid="obs-cell-name" data-value="${escapeHtml(String(o.name || o.id))}" class="mono">${escapeHtml(o.name || o.id)}${window.ObserversNaiveChip.render(o)}${o.can_relay === false ? ' <span class="badge-listener" title="Firmware reported repeat:off — listener-only; excluded from path-hop disambiguator (issue #1290)">listener</span>' : (o.can_relay === true ? ' <span class="badge-repeater" title="Firmware reported repeat:on — eligible as a path hop">repeater</span>' : '')}${window.ObserverRole ? window.ObserverRole.badge(o) : ''}</td>
            <td data-value="${escapeHtml(o.iata || '')}">${o.iata ? `<span class="badge-region">${escapeHtml(o.iata)}</span>` : '—'}</td>
            <td data-testid="obs-cell-position" data-value="${P ? P.positionRank(o) : 0}"></td>
            <td data-value="${_lastSeenMs}">${timeAgo(o.last_seen)}</td>
            <td data-testid="obs-cell-last-packet" data-value="${_lastPktMs}">${o.last_packet_at ? timeAgo(o.last_packet_at) : '<span class="text-muted">—</span>'}</td>
            <td data-testid="obs-cell-packet-health" data-value="${_healthRank}">${packetBadge(o)}</td>
            <td data-testid="obs-cell-packet-count" data-value="${_packetCount}">${(o.packet_count || 0).toLocaleString()}</td>
            <td data-value="${_packetsHour}">${sparkBar(o.packetsLastHour || 0, maxPktsHr)}</td>
            <td data-testid="obs-cell-airtime" data-value="${obsAirtimeMap[o.id] != null ? obsAirtimeMap[o.id] : ''}">${window.ObserverAirtime.badge(obsAirtimeMap[o.id], obsAirtimeWarnPct)}</td>
            <td data-testid="obs-cell-rx-airtime" data-value="${obsRxAirtimeMap[o.id] != null ? obsRxAirtimeMap[o.id] : ''}">${window.ObserverAirtime.rxBadge(obsRxAirtimeMap[o.id])}</td>
            <td data-value="${_skewSec}">${(function() {
              var sk = obsSkewMap[o.id];
              if (!sk || sk.samples == null || sk.samples === 0) return '<span class="text-muted">—</span>';
              var sev = observerSkewSeverity(sk.offsetSec);
              return renderSkewBadge(sev, sk.offsetSec) + ' <span class="text-muted" title="Computed from ' + sk.samples + ' multi-observer packets. Positive = observer ahead of consensus.">(' + sk.samples + ')</span>';
            })()}</td>
            <td data-value="${_uptimeMs}">${uptimeStr(o.first_seen)}</td>
            <td data-testid="obs-cell-firmware" data-value="${escapeHtml(String(o.firmware || ''))}" class="mono"${o.firmware ? ` title="${escapeHtml(String(o.firmware))}"` : ''}>${o.firmware ? escapeHtml(truncateBuildSuffix(String(o.firmware))) : '<span class="text-muted">—</span>'}</td>
            <td data-testid="obs-cell-client-version" data-value="${escapeHtml(String(o.client_version || ''))}" class="mono"${o.client_version ? ` title="${escapeHtml(String(o.client_version))}"` : ''}>${o.client_version ? escapeHtml(String(o.client_version)) : '<span class="text-muted">—</span>'}</td>
            <td data-testid="obs-cell-neighbors-report" data-value="${_neighborsReportSort}">${neighborsReportBadge(o)}</td>
            <td data-testid="obs-cell-role" data-value="${_roleRank}">${R ? R.rankCell(_roleRank) : ''}</td>
            <td class="col-compare-select" onclick="event.stopPropagation()" style="text-align:center">
              <input type="checkbox" data-compare-select value="${escapeHtml(o.id)}"
                     aria-label="Select ${escapeHtml(o.name || o.id)} for comparison"
                     onclick="event.stopPropagation()" />
            </td>
          </tr>`;
        })
        .join('');
    }

    el.innerHTML = `
      ${summaryHtml}
      <div class="obs-table-scroll table-fluid-wrap"><table class="data-table obs-table" id="obsTable">
        <caption class="sr-only">Observer status and statistics</caption>
        <thead><tr>
          <th scope="col" data-priority="1" data-sort-key="status" data-type="numeric">Status</th><th scope="col" data-priority="2" data-sort-key="score" data-type="numeric" title="Observer score: 100 % means the setup is complete. Click a score for what to fix.">Score</th><th scope="col" data-priority="1" data-sort-key="name" data-min-width="92">Name</th><th scope="col" data-priority="3" data-sort-key="region">Region</th><th scope="col" data-priority="3" data-sort-key="position" data-type="numeric" title="GPS: the observer's own position. ≈: estimated from its neighbours. None: no position.">Position</th><th scope="col" data-priority="2" data-sort-key="last_seen" data-type="numeric">Last Status</th><th scope="col" data-priority="2" data-sort-key="last_packet_at" data-type="numeric">Last Packet</th>
          <th scope="col" data-priority="3" data-sort-key="packet_health" data-type="numeric">Packet Health</th><th scope="col" data-priority="4" data-sort-key="packet_count" data-type="numeric">Total Packets</th><th scope="col" data-priority="3" data-sort-key="packets_hour" data-type="numeric">Packets/Hour</th><th scope="col" data-priority="3" data-sort-key="airtime_1h" data-type="numeric" title="${window.ObserverAirtime.TX_TITLE}">TX 1h</th><th scope="col" data-priority="3" data-sort-key="rx_airtime_1h" data-type="numeric" title="${window.ObserverAirtime.RX_TITLE}">RX 1h</th><th scope="col" data-priority="4" data-sort-key="clock_offset" data-type="numeric">Clock Offset</th><th scope="col" data-priority="4" data-sort-key="uptime" data-type="numeric">Uptime</th><th scope="col" data-priority="4" data-sort-key="firmware">Firmware</th><th scope="col" data-priority="4" data-sort-key="client_version">Client</th><th scope="col" data-priority="4" data-sort-key="neighbors_report" data-type="numeric" title="Whether this observer sends /neighbors reports (opt-in firmware feature)">Neighbors</th><th scope="col" data-priority="3" data-sort-key="role" data-type="numeric" title="Exit node: defined by the device or a firmware rule, or measured from its traffic (the ≈ Exit node hint). Sorts defined, then measured, then the rest.">Exit node</th>
          <th scope="col" data-priority="1" class="col-compare-select" style="width:32px"><span class="sr-only">Select for compare</span></th>
        </tr></thead>
        <tbody>${rowsHtml(filtered)}</tbody>
      </table></div>`;
    const obsTbl = document.getElementById('obsTable');
    if (obsTbl) obsTbl.dataset.maxPktsHr = String(maxPktsHr);
    // #1182 review F1: fill the Position cells before makeColumnsResizable,
    // which measures the columns (a forced layout): filled after it, the
    // whole table is laid out a second time, and the Position column is
    // measured empty.
    fillPositionCells(obsTbl, filtered);
    fillHintBadges(obsTbl, filtered);
    makeColumnsResizable('#obsTable', 'meshcore-obs-col-widths');
    // #1644 — restore previously-checked compare-select boxes.
    if (obsTbl && previousSelection.size > 0) {
      var _tbody = obsTbl.querySelector('tbody');
      if (_tbody) window.preserveCompareSelection(previousSelection, _tbody);
    }
    // Refresh the disabled/enabled state of "Compare selected (N)" against
    // the post-restore reality.
    updateCompareSelectedState();
    // #1056: fluid columns + +N hidden pill
    if (obsTbl && window.TableResponsive) {
      window.TableResponsive.register(obsTbl);
    }
    // #1639 — wire TableSort AFTER tbody is in the DOM (avoid the #679 init
    // race). Re-init on every render so the controller binds to the new
    // header instance, and persist sort state under meshcore-observers-sort.
    if (obsTbl && window.TableSort) {
      // #1641 r1 finding #6: destroy the prior controller before re-init so
      // we don't leak header click listeners across the 30s render cycle.
      if (_obsSortCtl && typeof _obsSortCtl.destroy === 'function') {
        try { _obsSortCtl.destroy(); } catch (_) { /* ignore */ }
      }
      // #1183: a ?sort= deep link (or the last header click) wins over the
      // stored sort; a key this table does not have is ignored. A header
      // click writes ?sort=&dir= with replaceState (no history entry).
      var linkTh = sortLink && obsTbl.querySelector('thead th[data-sort-key="' + sortLink.column + '"]');
      if (sortLink && !linkTh) sortLink = null;
      var linkDir = sortLink && (sortLink.direction || (linkTh.getAttribute('data-type') === 'numeric' ? 'desc' : 'asc'));
      _obsSortCtl = TableSort.init(obsTbl, {
        defaultColumn: 'last_seen',
        defaultDirection: 'desc',
        storageKey: 'meshcore-observers-sort',
        comparators: { neighbors_report: window.ObserverNeighborReport.compareReport },
        initialColumn: sortLink ? sortLink.column : null,
        initialDirection: linkDir || null,
        onSort: onHeaderSort
      });
    } else if (obsTbl && !window.TableSort) {
      // #1641 r1 finding #14: surface bundler/loading regressions instead of
      // silently rendering an unsortable table.
      console.warn('[observers] window.TableSort missing — table will not be sortable');
    }
  }


  // #1183: the Score cell's HTML (numbers and fixed words only).
  function _scoreCell(result) {
    return window.ObserverScoreUI ? window.ObserverScoreUI.cellHtml(result) : '<span class="text-muted">—</span>';
  }

  function onHeaderSort(column, direction) {
    sortLink = { column: column, direction: direction };
    var U = window.ObserverScoreUI;
    if (!U) return;
    var next = U.withSortLink(location.hash || '#/observers', column, direction);
    if (next !== location.hash) {
      try { history.replaceState(history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
    }
  }

  function scoreTarget(id) {
    return function () {
      return window.CSS && CSS.escape
        ? document.querySelector('#obsTable tbody tr[data-observer-id="' + CSS.escape(id) + '"] [data-action="obs-score"]')
        : null;
    };
  }

  // #1183: the breakdown of one row's score, built only now.
  function openScoreBreakdown(el) {
    var U = window.ObserverScoreUI;
    var tr = el.closest('tr[data-observer-id]');
    var id = tr && tr.getAttribute('data-observer-id');
    if (!U || id == null) return;
    var o = observers.find(function (x) { return String(x.id) === id; });
    var result = scoreMap.get(o ? o.id : id);
    if (!o || !result) return;
    U.openBreakdown(el, o, result, scoreTarget(id));
  }

  // #1182: the Position cell (GPS / the #1122 "≈ <code> <town>" chip /
  // None), built as DOM by observer-approx.js straight into the <td> (its
  // lean form: no wrapper, no icons; review F1). The rows are in `list`
  // order, so one pass, no lookup.
  function fillPositionCells(tbl, list) {
    var P = window.ObserverPosition;
    if (!tbl || !P) return;
    var cells = tbl.querySelectorAll('tbody [data-testid="obs-cell-position"]');
    for (var i = 0; i < cells.length && i < list.length; i++) P.positionCell(list[i], document, cells[i]);
  }

  // With ?role=exitnode, retained rows are still either defined or
  // measured. Keep their cells and selection, and build only new matches.
  function patchFilteredExits(table, filtered, rowsHtml, maxPktsHr) {
    const body = table.tBodies[0];
    const visible = new Map(filtered.map(o => [String(o.id), o]));
    const retained = new Map();
    for (const row of Array.from(body.rows)) {
      const id = row.dataset.observerId;
      if (visible.has(id)) retained.set(id, row);
      else row.remove();
    }
    const added = filtered.filter(o => !retained.has(String(o.id)));
    if (added.length) {
      const incoming = document.createElement('tbody');
      incoming.innerHTML = rowsHtml(added);
      fillPositionCells(incoming, added);
      fillHintBadges(incoming, added);
      // Restore API order before the stable sort so equal values stay
      // in the same order as a fresh render.
      for (const obs of filtered) body.appendChild(retained.get(String(obs.id)) || incoming.firstElementChild);
      if (_obsSortCtl) _obsSortCtl.sort();
    }
    if (table.dataset.maxPktsHr !== String(maxPktsHr)) {
      table.dataset.maxPktsHr = String(maxPktsHr);
      retained.forEach((row, id) => {
        row.querySelector('[data-obs-rate]').style.width = sparkWidth(visible.get(id).packetsLastHour || 0, maxPktsHr);
      });
    }
    const wrap = table.parentElement;
    const empty = wrap.parentElement.querySelector('.obs-empty');
    wrap.hidden = filtered.length === 0;
    if (wrap.hidden && !empty) wrap.insertAdjacentHTML('afterend', noObservers);
    if (!wrap.hidden && empty) empty.remove();
    updateCompareSelectedState();
  }

  // #1282 M2: the customizer has already debounced and saved this edit.
  // Patch only changed badges and ranks. TableSort may have moved the
  // rows; match by id rather than by their original API order.
  function refreshHints() {
    var H = window.ExitNodeHint, R = window.ObserverRole;
    if (!H || !R || measuredCount === null) return;
    if (roleFilter) {
      const el = document.getElementById('obsContent');
      const table = el && el.querySelector('#obsTable');
      if (table) renderList(el, { table });
      else render(); // No matches on the initial load, so no table yet.
      return;
    }
    var summary = document.querySelector('#obsContent .obs-summary');
    if (!summary) return render(); // Empty region without a filter.
    var region = regionObservers();
    var byId = new Map(region.map(o => [String(o.id), o]));
    var changed = false;
    document.querySelectorAll('#obsTable tbody tr[data-observer-id]').forEach(function (row) {
      var obs = byId.get(row.dataset.observerId);
      if (!obs) return;
      var rank = R.roleRank(obs);
      var cell = row.querySelector('[data-testid="obs-cell-role"]');
      if (cell.dataset.value === String(rank)) return;
      changed = true;
      cell.dataset.value = String(rank);
      cell.innerHTML = R.rankCell(rank);
      var name = row.querySelector('[data-testid="obs-cell-name"]');
      var old = name.querySelector('[data-observer-role-hint]');
      if (old) old.remove();
      var badge = H.badge(obs, document);
      if (badge) name.appendChild(badge);
    });
    // The header counts the whole region, even with a position filter.
    var link = summary.querySelector('.obs-role-stat');
    if (link) link.remove();
    var note = summary.querySelector('[data-testid="obs-local-limits"]');
    if (note) note.remove();
    var counts = R.rolePass(region, null).counts;
    setMeasuredCount(counts.measured);
    var html = window.ObserversSummary.roleHtml(counts);
    var updated = summary.querySelector('.obs-updated');
    if (html) (updated || summary).insertAdjacentHTML(updated ? 'beforebegin' : 'beforeend', html);
    if (changed && _obsSortCtl && _obsSortCtl.getState().column === 'role') _obsSortCtl.sort();
  }

  // #1282 M1b: the muted "Behaves like an exit node" badge in the Name cell,
  // built as DOM (ExitNodeHint.badge). The helper owns precedence: never on
  // an observer the device or a rule already gave a role. The ?role=
  // filter, its count and ?sort=role count it as a measured exit through
  // the same helper (ObserverRole.roleRank).
  // Before makeColumnsResizable, like the Position cells. O(rows).
  function fillHintBadges(tbl, list) {
    var H = window.ExitNodeHint;
    if (!tbl || !H) return;
    var cells = tbl.querySelectorAll('tbody [data-testid="obs-cell-name"]');
    for (var i = 0; i < cells.length && i < list.length; i++) {
      var b = H.badge(list[i], document);
      if (b) cells[i].appendChild(b);
    }
  }

  // #1182: set or clear the ?position= filter without a history entry (and
  // without the hashchange re-init), then re-render.
  function setPositionFilter(state) {
    var P = window.ObserverPosition;
    if (!P) return;
    positionFilter = state || null;
    var next = P.withPositionFilter(location.hash || '#/observers', positionFilter);
    if (next !== location.hash) {
      try { history.replaceState(history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
    }
    render();
  }

  // #1247 M3: set or clear the ?role= filter the same way.
  function setRoleFilter(role) {
    var R = window.ObserverRole;
    if (!R || !window.ObserverPosition) return;
    roleFilter = role || null;
    var next = R.withRoleFilter(location.hash || '#/observers', roleFilter);
    if (next !== location.hash) {
      try { history.replaceState(history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
    }
    render();
  }

  registerPage('observers', { init, destroy });

  // #1640 — multi-select compare wiring.
  function collectSelectedIds() {
    var boxes = document.querySelectorAll('#obsTable tbody input[data-compare-select]:checked');
    var ids = [];
    for (var i = 0; i < boxes.length; i++) ids.push(boxes[i].value);
    return ids;
  }
  function updateCompareSelectedState() {
    var btn = document.querySelector('[data-action="compare-selected"]');
    var ids = collectSelectedIds();
    // #1644 — toggle a table-level marker so CSS can highlight the
    // checkbox column only when something is actually selected. Avoids
    // the column dominating the eye when nothing is picked.
    var tbl = document.getElementById('obsTable');
    if (tbl) tbl.classList.toggle('has-compare-selection', ids.length > 0);
    if (!btn) return;
    var countEl = btn.querySelector('[data-role="compare-count"]');
    if (countEl) countEl.textContent = String(ids.length);
    var enabled = ids.length === 2;
    btn.disabled = !enabled;
    btn.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    btn.title = enabled
      ? 'Compare the two selected observers'
      : 'Select exactly two observers to enable (currently ' + ids.length + ')';
  }
  // Wire change events globally so the state updates even when checkbox
  // toggles by keyboard (space) rather than mouse click.
  document.addEventListener('change', function (e) {
    if (e.target && e.target.matches && e.target.matches('input[data-compare-select]')) {
      updateCompareSelectedState();
    }
  });

  // #1056 AC#4: row-detail slide-over (narrow viewports). Renders a compact
  // summary from the in-memory observer + a link to the full page.
  function openObserverSlideOver(hashHref) {
    if (!window.SlideOver) return;
    var m = String(hashHref || '').match(/#\/observers\/(.+)$/);
    if (!m) return;
    var id = decodeURIComponent(m[1]);
    var o = (observers || []).find(function (x) { return String(x.id) === id; });
    if (!o) return;
    var h = healthStatus(o.last_seen);
    var sk = obsSkewMap[o.id];
    var skewLine = (sk && sk.samples) ? renderSkewBadge(observerSkewSeverity(sk.offsetSec), sk.offsetSec) + ' (' + sk.samples + ' samples)' : '—';
    var pkts = sparkBar(o.packetsLastHour || 0, Math.max(1, o.packetsLastHour || 1));
    var opener = slideOverOpener(id);
    var content = window.SlideOver.open({
      title: (o.name || o.id),
      restoreFocus: opener ? function () { return tableFocusTarget(opener); } : null,
    });
    var naiveChipHTML = window.ObserversNaiveChip.render(o);
    content.innerHTML =
      (naiveChipHTML ? '<div style="margin-bottom:10px">' + naiveChipHTML + ' <span class="text-muted">Clock is naive — per-packet timing clamped to ingest time. Clears itself 24h after the last skew event.</span></div>' : '') +
      '<dl class="slide-over-dl" style="margin:0;display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:13px">' +
        '<dt>Status</dt><dd><span class="health-dot ' + h.cls + '"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"></use></svg></span> ' + h.label + '</dd>' +
        '<dt>Region</dt><dd>' + (o.iata ? '<span class="badge-region">' + escapeHtml(o.iata) + '</span>' : '—') + '</dd>' +
        '<dt>Last status</dt><dd>' + timeAgo(o.last_seen) + '</dd>' +
        '<dt>Last packet</dt><dd>' + (o.last_packet_at ? timeAgo(o.last_packet_at) : '—') + '</dd>' +
        // #633 M2: the list's Neighbors column is behind "+N hidden" on phones.
        '<dt>Neighbors</dt><dd data-testid="obs-slide-neighbors">' + slideOverNeighbors(o) + '</dd>' +
        '<dt>Total packets</dt><dd>' + (o.packet_count || 0).toLocaleString() + '</dd>' +
        '<dt>Packets/hr</dt><dd>' + pkts + '</dd>' +
        '<dt>Clock offset</dt><dd>' + skewLine + '</dd>' +
        '<dt>Uptime</dt><dd>' + uptimeStr(o.first_seen) + '</dd>' +
      '</dl>' +
      '<p style="margin-top:14px"><a class="btn-primary" href="' + hashHref + '">Open full detail →</a></p>';
    appendPositionDetail(content.querySelector('dl'), o);
    appendScoreDetail(content.querySelector('dl'), o);
    appendRoleDetail(content.querySelector('dl'), o);
    // The link goes #/observers -> #/observers/<id>; SlideOver's hashchange
    // cleanup only closes on a first-segment change, so close it here or it
    // stays over the full page.
    var full = content.querySelector('a.btn-primary');
    if (full) full.addEventListener('click', function () { window.SlideOver.close(); });
  }

  // #1183: the Score row right after Status, with the full breakdown (no
  // sheet needed on a phone); each deduction opens its help over the
  // slide-over, and focus comes back to that button.
  function appendScoreDetail(dl, o) {
    var U = window.ObserverScoreUI;
    var result = scoreMap.get(o.id);
    if (!dl || !U || !result) return;
    var dt = document.createElement('dt');
    dt.textContent = 'Score';
    var dd = document.createElement('dd');
    dd.setAttribute('data-testid', 'obs-score-detail');
    dd.appendChild(U.breakdownContent(result, o, document, {
      onHelp: function (topic, btn) { U.openHelp(btn, topic, o); },
    }));
    dl.insertBefore(dd, dl.children[2] || null);
    dl.insertBefore(dt, dd);
  }

  // #1329 N2: the Exit node role and the exit-node hint right after Status,
  // as DOM. The list shows both as badges with a title, which a touch user
  // never sees; here the source and the hint's counts are spelled out.
  function appendRoleDetail(dl, o) {
    if (!dl) return;
    var at = dl.children[2] || null;
    var R = window.ObserverRole, info = R ? R.info(o) : null;
    if (info) {
      var dd = document.createElement('dd');
      dd.setAttribute('data-testid', 'obs-role-detail');
      var b = document.createElement('span');
      b.className = 'badge-exitnode';
      b.textContent = info.label;
      dd.appendChild(b);
      if (info.source) dd.appendChild(document.createTextNode(' ' + info.source));
      insertRow(dl, 'Role', dd, at);
    }
    var hint = window.ExitNodeHint ? window.ExitNodeHint.slideOverDetail(o, document) : null;
    if (hint) {
      var hd = document.createElement('dd');
      hd.appendChild(hint);
      insertRow(dl, 'Exit-node hint', hd, at);
    }
  }
  function insertRow(dl, label, dd, before) {
    var dt = document.createElement('dt');
    dt.textContent = label;
    dl.insertBefore(dt, before);
    dl.insertBefore(dd, before);
  }

  // #633 M2: the slide-over's Neighbors row, "3h ago · 12 of 34 listed"
  // (touch has no title, so the total is spelled out here), or a neutral dash.
  function slideOverNeighbors(o) {
    const s = window.ObserverNeighborReport.neighborsSummary(o);
    if (!s.reported) return '<span class="text-muted">—</span>';
    return escapeHtml(window.ObserverNeighborReport.reportText(s, timeAgo, true));
  }
  window.observerSlideOverNeighbors = slideOverNeighbors;

  // #1182: the Position row (GPS / ≈ chip / None) after Region, as DOM. An
  // estimate is spelled out for touch (no hover title there), as #1122 did.
  function appendPositionDetail(dl, o) {
    var P = window.ObserverPosition;
    if (!dl || !P) return;
    var dt = document.createElement('dt');
    dt.textContent = 'Position';
    var dd = document.createElement('dd');
    dd.setAttribute('data-testid', 'obs-position-detail');
    dd.appendChild(P.positionCell(o, document, null, { mapLink: true }));
    if (P.positionState(o) === 'approx') {
      var note = document.createElement('div');
      note.className = 'text-muted obs-approx-note';
      note.textContent = P.estimateNote(o);
      dd.appendChild(note);
    }
    dl.insertBefore(dd, dl.children[4] || null);
    dl.insertBefore(dt, dd);
  }
})();
