/* === CoreScope — analytics.js (v2 — full nerd mode) === */
'use strict';

(function () {
  // These data-backed tables have grouped/collapsible rows; TableSort's DOM
  // cell reader is not suitable. Share their scalar sort policy instead.
  // Extract keys once (O(n)); stable sorting is O(n log n), with one cached collator.
  var analyticsCollator = window.safeCollator(typeof navigator !== 'undefined' ? navigator.languages : undefined, { sensitivity: 'base' });
  function sortAnalyticsRows(rows, value, type, dir) {
    var sign = dir === 'desc' ? -1 : 1;
    return rows.map(function(r, i) {
      var v = value(r);
      var missing = v == null || v === '';
      if (typeof v === 'number' && !Number.isFinite(v)) missing = true;
      if (!missing && type !== 'text' && type !== 'hash') {
        v = type === 'date' ? Date.parse(v) : Number(v);
        missing = !Number.isFinite(v);
      }
      return { row: r, index: i, value: v, missing: missing };
    }).sort(function(a, b) {
      if (a.missing || b.missing) return a.missing === b.missing ? a.index - b.index : a.missing ? 1 : -1;
      if (type === 'hash' && (typeof a.value === 'number') !== (typeof b.value === 'number')) {
        return (typeof a.value === 'number' ? -1 : 1) * sign;
      }
      var text = type === 'text' || (type === 'hash' && (typeof a.value !== 'number' || typeof b.value !== 'number'));
      var compared = text ? analyticsCollator.compare(String(a.value), String(b.value)) : a.value - b.value;
      return compared ? compared * sign : a.index - b.index;
    }).map(function(item) { return item.row; });
  }
  function nextAnalyticsSort(sort, col, type) {
    return { col: col, dir: sort && sort.col === col ? (sort.dir === 'asc' ? 'desc' : 'asc') : (type === 'text' ? 'asc' : 'desc') };
  }
  function analyticsSortAttrs(col, activeCol, dir) {
    return ' tabindex="0" aria-sort="' + (col === activeCol ? (dir === 'asc' ? 'ascending' : 'descending') : 'none') + '"';
  }
  function attachSortKeyboard(container, selector) {
    container.addEventListener('keydown', function(e) {
      var header = e.target.closest(selector);
      if (!header || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      e.stopPropagation();
      header.click();
    });
  }
  function restoreSortFocus(container, selector, focused) {
    if (!focused) return;
    var header = container.querySelector(selector);
    if (header) header.focus();
  }
  let _analyticsData = {};
  const sf = (v, d) => (v != null ? v.toFixed(d) : '–'); // safe toFixed
  // #1751: hands off to the shared escapeHtml of app.js, which also drops a
  // name's direction marks (esc(s, true) keeps them for a value that is read
  // back); the rest only runs without app.js. One line with the signature
  // esc(s), and '' for every falsy value, because test-xss-escape-sinks.js
  // lifts it by that shape and pins esc(null) === ''.
  function esc(s) { if (!s) return ''; if (typeof window !== 'undefined' && typeof window.escapeHtml === 'function') return window.escapeHtml(s, arguments[1] === true); return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }

  // #381: the badge shown next to a coordinate that came from the static
  // IATA/region-code centroid fallback, not the observer's own real node
  // position -- hoisted to a top-level pure function (no closure over any
  // tab's local state) so it's independently testable.
  function iataPositionBadgeHtml() {
    return '<span class="badge" style="background:var(--border);color:var(--text)" title="Approximate — this observer has no real node position; shown at its configured IATA/region code\'s centroid instead">IATA</span>';
  }

  // #1085 — Roles tab helpers (hoisted from renderRolesTab so they're not
  // re-allocated per render).
  function _rolesEmoji(role) {
    if (window.ROLE_EMOJI && window.ROLE_EMOJI[role]) return window.ROLE_EMOJI[role];
    return '•';
  }
  function _rolesFmtSec(v) {
    if (!v && v !== 0) return '—';
    var abs = Math.abs(v);
    if (abs < 1) return v.toFixed(2) + 's';
    if (abs < 60) return v.toFixed(1) + 's';
    if (abs < 3600) return (v / 60).toFixed(1) + 'm';
    if (abs < 86400) return (v / 3600).toFixed(1) + 'h';
    return (v / 86400).toFixed(1) + 'd';
  }
  // #1085 — auto-refresh timer for the Roles tab. Started when the Roles
  // tab is rendered, cleared on tab switch and destroy.
  var _rolesRefreshTimer = null;
  function _stopRolesRefresh() {
    if (_rolesRefreshTimer) { clearInterval(_rolesRefreshTimer); _rolesRefreshTimer = null; }
  }
  var _scopesRefreshTimer = null;
  var _scopeAuditView = null;
  function _stopScopeAudit() { if (_scopeAuditView) { _scopeAuditView.destroy(); _scopeAuditView = null; } }
  function _stopScopesRefresh() {
    if (_scopesRefreshTimer) { clearInterval(_scopesRefreshTimer); _scopesRefreshTimer = null; }
    if (window.MessageHashScope) window.MessageHashScope.stop();
  }
  var _foreignTrafficRefreshTimer = null;
  function _stopForeignTrafficRefresh() {
    if (_foreignTrafficRefreshTimer) { clearInterval(_foreignTrafficRefreshTimer); _foreignTrafficRefreshTimer = null; }
  }
  // #120 — the distance tab's lazy index answers 202 {status:"building"}
  // until it is built. The tab shows a building state and retries on the
  // server's interval. Every render, tab switch away and destroy() bumps
  // _distanceGen, so a response or retry from an older render can never
  // write into a newer render, another tab or a left page, and at most one
  // retry timer exists.
  var _distanceRetryTimer = null;
  var _distanceGen = 0;
  function _leaveDistanceTab() {
    _distanceGen++;
    if (_distanceRetryTimer) { clearTimeout(_distanceRetryTimer); _distanceRetryTimer = null; }
  }
  function _distanceIsBuilding(data) {
    return !!(data && data.status === 'building' && !data.summary);
  }
  // Retry-After header (passed on by api() on a 202 body or a 503 error),
  // else the body's retry_after_seconds, else 5s; clamped to 1..30s.
  function _retryAfterDelayMs(data) {
    var s = Number(data && data.retryAfterSeconds);
    if (!(isFinite(s) && s > 0)) s = Number(data && data.retry_after_seconds);
    if (!(isFinite(s) && s > 0)) s = 5;
    return Math.min(Math.max(s, 1), 30) * 1000;
  }
  // #172 — rf/topology/channels answer 503 + Retry-After while the server
  // warms up after a restart (#1659), for up to its 60s force-open. The
  // page shows a "still loading" state and retries on the server's
  // interval until ANALYTICS_WARMUP_MAX_MS has passed since the load
  // began, and only then shows the error. Like the distance tab (#120),
  // resetting the load and destroy() bump _loadGen, so a response or retry
  // from an older load never renders, and at most one retry timer exists.
  var ANALYTICS_WARMUP_MAX_MS = 120000;
  var _loadRetryTimer = null;
  var _loadGen = 0;
  // #172: the tabs that render from that load's _analyticsData. Until it
  // has data, they show the load's status instead (a click during the
  // warm-up threw a TypeError), and the status is written only while one
  // of them is shown, never over a tab that fetches its own data.
  var LOAD_TABS = new Set(['overview', 'rf', 'topology', 'channels', 'hashsizes', 'collisions']);
  var LOADING_HTML = '<div class="text-center text-muted" style="padding:40px">Loading analytics…</div>';
  var _loadStatusHtml = LOADING_HTML;
  function _showLoadStatus(html) {
    _loadStatusHtml = html;
    var el = LOAD_TABS.has(_currentTab) && document.getElementById('analyticsContent');
    if (el) el.innerHTML = html;
  }
  function _cancelLoadRetry() {
    _loadGen++;
    if (_loadRetryTimer) { clearTimeout(_loadRetryTimer); _loadRetryTimer = null; }
  }
  function resetAnalyticsLoad() {
    _cancelLoadRetry();
    _analyticsData = { deferred: true };
    _loadStatusHtml = LOADING_HTML;
  }
  // #1881: every tab draws into the one #analyticsContent. A load of
  // Foreign Traffic, Wardriving, Areas or Roles takes a draw ticket when it
  // starts, and draws its answer or its error line only while that ticket
  // is the newest and its tab is still the open one. So a tab change, a
  // newer load (a window button, the 60 s refresh, theme-refresh) or
  // leaving the page (destroy) makes an older answer draw nothing.
  var _drawTickets = window.createDrawTickets(); // roles.js (#2112)
  function _takeDrawTicket(tab) {
    return _drawTickets.take(function () { return _currentTab === tab; });
  }
  var _wardrivingRefreshTimer = null;
  function _stopWardrivingRefresh() {
    if (_wardrivingRefreshTimer) { clearInterval(_wardrivingRefreshTimer); _wardrivingRefreshTimer = null; }
  }
  var _areasRefreshTimer = null;
  function _stopAreasRefresh() {
    if (_areasRefreshTimer) { clearInterval(_areasRefreshTimer); _areasRefreshTimer = null; }
  }

  // --- Status color helpers (read from CSS variables for theme support) ---
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function statusGreen() { return cssVar('--status-green') || '#22c55e'; }
  function statusYellow() { return cssVar('--status-yellow') || '#eab308'; }
  function statusRed() { return cssVar('--status-red') || '#ef4444'; }
  function accentColor() { return cssVar('--accent') || '#4a9eff'; }
  function snrColor(snr) { return snr > 6 ? statusGreen() : snr > 0 ? statusYellow() : statusRed(); }

  // --- SVG helpers ---
  // fluid (#1849): as wide as its box at every width and h px high; the
  // line stretches with the box and keeps its 1.5 px stroke. Without it the
  // chart is w x h px.
  function sparkSvg(data, color, w = 120, h = 32, fluid = false) {
    if (!data.length) return '';
    const max = Math.max(...data, 1);
    const pts = data.map((v, i) => {
      const x = i * (w / Math.max(data.length - 1, 1));
      const y = h - 2 - (v / max) * (h - 4);
      return `${x},${y}`;
    }).join(' ');
    const size = fluid
      ? `style="display:block;width:100%;height:${h}px" preserveAspectRatio="none"`
      : `style="width:${w}px;height:${h}px"`;
    const stroke = fluid ? ' vector-effect="non-scaling-stroke"' : '';
    return `<svg viewBox="0 0 ${w} ${h}" ${size} role="img" aria-label="Sparkline showing trend of ${data.length} data points"><title>Sparkline showing trend of ${data.length} data points</title><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5"${stroke}/></svg>`;
  }

  function barChart(data, labels, colors, w = 800, h = 220, pad = 40) {
    const max = Math.max(...data, 1);
    const barW = Math.max(1, Math.min((w - pad * 2) / data.length - 2, 30));
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:${h}px" role="img" aria-label="Bar chart showing data distribution"><title>Bar chart showing data distribution</title>`;
    // Grid
    for (let i = 0; i <= 4; i++) {
      const y = pad + (h - pad * 2) * i / 4;
      const val = Math.round(max * (4 - i) / 4);
      svg += `<line x1="${pad}" y1="${y}" x2="${w-pad}" y2="${y}" stroke="var(--border)" stroke-dasharray="2"/>`;
      svg += `<text x="${pad-4}" y="${y+4}" text-anchor="end" font-size="10" fill="var(--text-muted)">${val}</text>`;
    }
    data.forEach((v, i) => {
      const x = pad + i * ((w - pad * 2) / data.length) + barW / 2;
      const bh = (v / max) * (h - pad * 2);
      const y = h - pad - bh;
      const c = typeof colors === 'string' ? colors : colors[i % colors.length];
      svg += `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" fill="${c}" rx="2"/>`;
      if (labels[i]) svg += `<text x="${x + barW/2}" y="${h - pad + 14}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${labels[i]}</text>`;
    });
    svg += '</svg>';
    return svg;
  }

  function histogram(data, bins, color, w = 800, h = 180) {
    // Support pre-computed histogram from server { bins: [{x, w, count}], min, max }
    if (data && data.bins && Array.isArray(data.bins)) {
      const buckets = data.bins.map(b => b.count);
      const labels = data.bins.map(b => b.x.toFixed(1));
      return { svg: barChart(buckets, labels, color, w, h), buckets, labels };
    }
    // Legacy: raw values array
    const values = data;
    const min = Math.min(...values), max = Math.max(...values);
    const step = (max - min) / bins;
    const buckets = Array(bins).fill(0);
    const labels = [];
    for (let i = 0; i < bins; i++) labels.push((min + step * i).toFixed(1));
    values.forEach(v => { const b = Math.min(Math.floor((v - min) / step), bins - 1); buckets[b]++; });
    return { svg: barChart(buckets, labels, color, w, h), buckets, labels };
  }

  // --- Main ---
  async function init(app) {
    app.innerHTML = `
      <div class="analytics-page">
        <div class="analytics-header">
          <h2><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Mesh Analytics</h2>
          <p class="text-muted">Deep dive into your mesh network data</p>
          <div class="analytics-filters">
            <div id="analyticsRegionFilter" class="region-filter-container"></div>
            <div id="analyticsAreaFilter" style="display:none"></div>
            <div id="analyticsDagiFilter" class="dagi-filter-container" style="display:none"></div>
            <select id="analyticsTimeWindow" class="time-window-select" data-testid="analytics-time-window" aria-label="Time window">
              <option value="">All data</option>
              <option value="1h">Last 1 hour</option>
              <option value="24h">Last 24 hours</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
            </select>
          </div>
          <div id="analyticsDagiNotice" class="dagi-notice" role="status" hidden></div>
          <div class="analytics-tabs" id="analyticsTabs" role="tablist" aria-label="Analytics tabs">
            <button class="tab-btn active" data-tab="overview">Overview</button>
            <button class="tab-btn" data-tab="rf">RF / Signal</button>
            <button class="tab-btn" data-tab="topology">Topology</button>
            <button class="tab-btn" data-tab="channels">Channels</button>
            <button class="tab-btn" data-tab="hashsizes">Hash Stats</button>
            <button class="tab-btn" data-tab="collisions">Hash Issues</button>
            <button class="tab-btn" data-tab="subpaths">Route Patterns</button>
            <button class="tab-btn" data-tab="nodes">Nodes</button>
            <button class="tab-btn" data-tab="my-repeaters">My Repeaters</button>
            <button class="tab-btn" data-tab="repeater-metrics">Repeater Metrics</button>
            <!-- #1548 — who asks the most, next to Repeater Metrics. -->
            <button class="tab-btn" data-tab="requests">Requests</button>
            <!-- #1805 — what, who and where of the airtime, next to Requests. -->
            <button class="tab-btn" data-tab="airtime">Airtime</button>
            <button class="tab-btn" data-tab="distance">Distance</button>
            <!-- #1111 M2b — long links in lifted conditions, next to Distance. -->
            <button class="tab-btn" data-tab="propagation">Propagation</button>
            <button class="tab-btn" data-tab="neighbor-graph">Neighbor Graph</button>
            <button class="tab-btn" data-tab="rf-health">RF Health</button>
            <button class="tab-btn" data-tab="clock-health">Clock Health</button>
            <!-- #1085 — Roles tab folded in from former /#/roles standalone page.
                 Placed after Clock Health (clock-skew posture is shown per-role
                 inside this tab) and before Prefix Tool (utility tabs trail). -->
            <button class="tab-btn" data-tab="roles">Roles</button>
            <!-- #1038 M2 — how the network grows over time, next to Roles. -->
            <button class="tab-btn" data-tab="growth">Growth</button>
            <button class="tab-btn" data-tab="advert-intervals">Advert Intervals</button>
            <button class="tab-btn" data-tab="scopes">Scopes</button>
            <button class="tab-btn" data-tab="foreign-traffic">Foreign Traffic</button>
            <button class="tab-btn" data-tab="wardriving">Wardriving</button>
            <!-- #1645 M2 — channel messages at a steady rhythm; shown only
                 while /api/config/client says automaticSenders is on. -->
            <button class="tab-btn" data-tab="automatic-senders" hidden>Bots</button>
            <button class="tab-btn" data-tab="areas">Areas</button>
            <button class="tab-btn" data-tab="hardware">Hardware</button>
            <button class="tab-btn" data-tab="power">Power cut</button>
            <button class="tab-btn" data-tab="owners" hidden>Owners</button>
            <button class="tab-btn" data-tab="dagi-areas" hidden>Areas (DAGI)</button>
            <button class="tab-btn" data-tab="prefix-tool">Prefix Tool</button>
          </div>
        </div>
        <div id="analyticsContent" class="analytics-content" aria-live="polite">
          ${LOADING_HTML}
        </div>
      </div>`;

    function setAreaFilterVisibility(tab) {
      const el = document.getElementById('analyticsAreaFilter');
      if (el) el.style.display = AREA_FILTER_TABS.has(tab) && tab !== 'prefix-tool' ? '' : 'none';
    }

    // Tab handling
    const analyticsTabs = document.getElementById('analyticsTabs');
    initTabBar(analyticsTabs);
    // #749 — keep analytics tab + window in URL for deep-linking.
    // switched: another tab was just opened, so every other tab's keys go,
    // a key it shares included (Growth's range would otherwise open RF Health
    // on an unknown range). Otherwise (the time window changed, or the shown
    // tab was clicked again) the shown tab's own keys stay, a shared one
    // included.
    function _updateAnalyticsUrl(switched) {
      if (!window.URLState) return;
      var twElNow = document.getElementById('analyticsTimeWindow');
      var updates = {
        tab: _currentTab && _currentTab !== 'overview' ? _currentTab : '',
        window: twElNow && twElNow.value ? twElNow.value : ''
      };
      // Drop any subview-specific keys that don't belong to the active tab
      // so switching tabs gives a clean URL.
      // #1038 M2: Growth shares range with RF Health and scope with Scopes.
      var own = switched ? [] : TAB_URL_PARAMS[_currentTab] || [];
      Object.keys(TAB_URL_PARAMS).forEach(function (t) {
        if (t === _currentTab) return;
        TAB_URL_PARAMS[t].forEach(function (k) { if (own.indexOf(k) < 0) updates[k] = ''; });
      });
      var newHash = URLState.updateHashParams(updates, location.hash);
      if (newHash !== location.hash) history.replaceState(null, '', newHash);
    }

    analyticsTabs.addEventListener('click', e => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const prevTab = _currentTab;
      _currentTab = btn.dataset.tab;
      setAreaFilterVisibility(_currentTab);
      _updateDagiNotice();
      // #1085 — Roles tab owns its own 60s auto-refresh; stop it on switch.
      if (_currentTab !== 'roles') _stopRolesRefresh();
      if (_currentTab !== 'scopes') { _stopScopesRefresh(); _stopScopeAudit(); }
      if (_currentTab !== 'foreign-traffic') _stopForeignTrafficRefresh();
      if (_currentTab !== 'wardriving') _stopWardrivingRefresh();
      if (_currentTab !== 'areas') _stopAreasRefresh();
      if (_currentTab !== 'dagi-areas' && window.AnalyticsDagiAreas) AnalyticsDagiAreas.leave();
      if (_currentTab !== 'distance') _leaveDistanceTab();
      if (_currentTab !== 'advert-intervals') _aiLeave();
      _updateAnalyticsUrl(prevTab !== _currentTab);
      renderTab(_currentTab);
    });

    // Deep-link: #/analytics?tab=collisions&window=7d
    const hashParams = location.hash.split('?')[1] || '';
    const _ap = new URLSearchParams(hashParams);
    // Every mount starts from the URL, falling back to Overview: the tab
    // selected before leaving the page must not survive into this mount (#183).
    // The button is found by comparing data-tab, never by building a selector
    // from the URL: a quote in ?tab= threw here, and a crafted value matched a
    // real button while _currentTab took the arbitrary string (#193).
    const urlTab = _ap.get('tab');
    const tabBtns = Array.from(analyticsTabs.querySelectorAll('.tab-btn'));
    const urlTabBtn = urlTab ? tabBtns.find(b => b.dataset.tab === urlTab) : null;
    _currentTab = urlTabBtn ? urlTab : 'overview';
    const activeBtn = urlTabBtn || tabBtns.find(b => b.dataset.tab === 'overview');
    tabBtns.forEach(b => b.classList.remove('active'));
    if (activeBtn) activeBtn.classList.add('active');
    // #2118: the phone tab bar scrolls sideways; centre a linked tab in it.
    // The computer bar wraps and does not scroll, so nothing moves there.
    // Neither the bar nor a tab is positioned: they share an offsetParent.
    // Tabs shown late (below) change the bar's width, so each one calls this
    // again, unless the visitor has touched the bar or chosen a tab since.
    let tabBarTouched = false;
    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(function (ev) {
      analyticsTabs.addEventListener(ev, function () { tabBarTouched = true; }, { passive: true });
    });
    const centreChosenTab = () => {
      if (tabBarTouched || !activeBtn || activeBtn.hidden || !activeBtn.isConnected) return;
      if (analyticsTabs.scrollWidth <= analyticsTabs.clientWidth) return;
      analyticsTabs.scrollLeft = activeBtn.offsetLeft - analyticsTabs.offsetLeft - (analyticsTabs.clientWidth - activeBtn.offsetWidth) / 2;
    };
    centreChosenTab();
    // #749 — restore time window from URL.
    const urlWindow = _ap.get('window');
    if (urlWindow) {
      const twInit = document.getElementById('analyticsTimeWindow');
      if (twInit) twInit.value = urlWindow;
    }

    RegionFilter.init(document.getElementById('analyticsRegionFilter'));
    AreaFilter.init(document.getElementById('analyticsAreaFilter'));
    // #1002 M1: the Areas (DAGI) button shows once /api/config/dagi says
    // DAGI is on; its area is the DAGI control's selection (#740 M3c).
    if (window.DagiFilter) {
      const dagiBtn = tabBtns.find(b => b.dataset.tab === 'dagi-areas');
      DagiFilter.enabled().then(function (on) { if (on && dagiBtn && dagiBtn.isConnected) { dagiBtn.hidden = false; centreChosenTab(); } });
    }
    // #1726: with request statistics off the Requests button goes once the
    // client config says so. A deep link still opens the tab, which says so.
    const requestsBtn = tabBtns.find(b => b.dataset.tab === 'requests');
    if (requestsBtn && window.MeshConfigReady) {
      window.MeshConfigReady.then(function () {
        if (window.MC_REQUEST_STATS === false && requestsBtn.isConnected) { requestsBtn.hidden = true; centreChosenTab(); }
      }, function () { /* stays shown: the server's default */ });
    }
    // #1114 M2: the Owners button shows once /api/account/config says owner
    // accounts are on. A deep link still opens the tab, which then says so.
    const ownersBtn = tabBtns.find(b => b.dataset.tab === 'owners');
    if (ownersBtn) {
      api('/account/config', { ttl: 60000 }).then(function (c) {
        if (c && c.enabled === true && ownersBtn.isConnected) { ownersBtn.hidden = false; centreChosenTab(); }
      }).catch(function () { /* stays hidden */ });
    }
    // #1645 M2: the Automatic senders button shows once /api/config/client
    // says the feature is on (roles.js). Off: no button, and a deep link
    // makes no request (public/analytics-automatic-senders.js).
    const asBtn = tabBtns.find(b => b.dataset.tab === 'automatic-senders');
    if (asBtn) {
      Promise.resolve(window.MeshConfigReady).catch(function () {}).then(function () {
        if (window.MC_AUTOMATIC_SENDERS === true && asBtn.isConnected) { asBtn.hidden = false; centreChosenTab(); }
      });
    }
    setAreaFilterVisibility(_currentTab);
    _regionChangeHandler = RegionFilter.onChange(reloadForFilters);
    _areaChangeHandler = AreaFilter.onChange(reloadForFilters);
    // #740 M3c: the DAGI control sits beside Region and Area on every tab,
    // so a selection can always be seen and cleared; the notice says where
    // it does not apply. A pick or a clear reloads like the other filters.
    if (window.DagiFilter) {
      // Until ready() settles, no tab may fetch or render: a theme-refresh
      // (app.js fires one ~300 ms after /api/config/theme), a tab click or a
      // Region/Area/window change would otherwise send its requests without
      // the linked selection, and on a tab without a generation guard that
      // unfiltered answer could land last. Set before any handler below.
      _dagiPending = true;
      DagiFilter.init(document.getElementById('analyticsDagiFilter'));
      _dagiChangeHandler = DagiFilter.onChange(function () {
        _updateDagiNotice();
        reloadForFilters();
        // Areas (DAGI) shows the picked area (#1002); reloadForFilters
        // leaves it alone, since Region, Area and window do not apply.
        if (_currentTab === 'dagi-areas') renderTab('dagi-areas');
      });
    }

    // Time-window picker (#842) — refresh analytics on change.
    const tw = document.getElementById('analyticsTimeWindow');
    if (tw) {
      tw.addEventListener('change', function () { _updateAnalyticsUrl(); reloadForFilters(); });
    }

    // Delegated click/keyboard handler for clickable table rows
    const analyticsContent = document.getElementById('analyticsContent');
    if (analyticsContent) {
      const handler = (e) => {
        const row = e.target.closest('[data-action="navigate"]');
        if (!row) return;
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        if (e.type === 'keydown') e.preventDefault();
        location.hash = row.dataset.value;
      };
      analyticsContent.addEventListener('click', handler);
      analyticsContent.addEventListener('keydown', handler);
      // #896 — Advert Intervals bucket rows and their node list.
      analyticsContent.addEventListener('click', _aiOnClick);
      analyticsContent.addEventListener('keydown', _aiOnKeydown);
    }

    // Re-render when distance unit or theme changes
    _themeRefreshHandler = function () {
      // #1925: never full-rebuild the neighbor-graph tab on theme-refresh.
      // Every page load fires one theme-refresh ~300ms after
      // /api/config/theme resolves (app.js dispatches 'theme-changed', then
      // debounces 300ms). renderTab() here replaced el.innerHTML, which reset
      // the role checkboxes to their defaults and rebuilt _ngState from the
      // full graph, discarding any filtering the user had applied in the
      // meantime. Restarting the renderer keeps the current filter state and
      // still picks up the new theme: node colors are read live per frame
      // from window.ROLE_COLORS, role swatches use CSS tokens, and the one
      // cached value (_labelColor) is re-read on restart. Measured: this also
      // stops the old path leaking one rAF render loop and one canvas
      // listener set per theme-refresh (a 10-event burst ran the force
      // simulation at ~20x speed; it now stays flat).
      //
      // Not covered, pre-existing: _ngState is only assigned after the graph
      // fetch resolves, while the checkboxes exist from the synchronous
      // innerHTML before it. A theme-refresh landing inside that fetch window
      // still falls through to renderTab() and still discards a filter
      // applied during the load. Closing that needs a "load in flight"
      // sentinel, which is deliberately left out of this port.
      if (_currentTab === 'neighbor-graph' && _ngState) { startGraphRenderer(); return; }
      // #1002: Areas (DAGI) needs no redraw, which would only fetch the
      // overview again: its table uses CSS variables, and its map restyles
      // itself through ThemeWatch (theme-watch.js), dark-mode toggle included.
      if (_currentTab === 'dagi-areas') return;
      // #1114 M2: Owners is drawn on CSS variables only; a redraw would
      // only lose the open page of the owner list.
      if (_currentTab === 'owners') return;
      // #1111 M2b: Propagation colours are CSS classes on --prop-* and its
      // map swaps tiles through ThemeWatch; a redraw would only drop the
      // selected opening's lists and the map's zoom.
      if (_currentTab === 'propagation') return;
      // #1548: Requests is drawn on CSS variables only; a redraw would only
      // fetch the same answer again.
      if (_currentTab === 'requests') return;
      // #1805: Airtime too (bars and flags are --accent/--text-muted classes).
      if (_currentTab === 'airtime') return;
      // #1645 M2: Automatic senders is drawn on CSS variables only.
      if (_currentTab === 'automatic-senders') return;
      // #1038 M2: Growth colours are CSS classes on the --role-* tokens.
      if (_currentTab === 'growth') return;
      renderTab(_currentTab, true);
    };
    window.addEventListener('theme-refresh', _themeRefreshHandler);

    // #740 M3c: a linked or saved DAGI code is sent only once
    // /api/config/dagi has checked it, so the first requests wait for that
    // (at once with no selection). A page left meanwhile renders nothing.
    if (window.DagiFilter) {
      const mount = ++_mountGen;
      await DagiFilter.ready();
      if (mount !== _mountGen) return;
      _dagiPending = false;
    }
    _updateDagiNotice();

    resetAnalyticsLoad();
    renderTab(_currentTab);
  }

  function reloadForFilters() {
    // Discard the previous batch even on an independent tab. The first
    // shared tab to render uses the latest filters.
    resetAnalyticsLoad();
    // Areas (DAGI) ignores region, area and window (#1002), and so does the
    // network-wide Propagation (#1111 M2b) and Growth (#1038 M2) tabs: no refetch.
    // Requests (#1548) counts the whole mesh over its own window too, and
    // Automatic senders (#1645) lists the whole mesh.
    if (_currentTab !== 'requests' && _currentTab !== 'automatic-senders' && _currentTab !== 'growth' && _currentTab !== 'dagi-areas' && _currentTab !== 'propagation') renderTab(_currentTab);
  }

  var _themeRefreshHandler = null;
  var _regionChangeHandler = null;
  var _areaChangeHandler = null;
  var _dagiChangeHandler = null;
  var _mountGen = 0;      // init() and destroy() bump it (#740 M3c)
  // True while init() waits for DagiFilter.ready(): renderTab() and
  // loadAnalytics() are no-ops then, and init() renders the open tab itself
  // once the selection is checked (#740 M3c review F1).
  var _dagiPending = false;
  var _dagiNoticeGen = 0;
  let _currentTab = 'overview';

  // The tabs whose requests the server filters by node membership: Area
  // and the DAGI selection (#740 M3c) apply to them, and only to them.
  // Channels takes neither, by design (see loadAnalytics). The Prefix Tool
  // has always sent the Area too, but keeps the Area control hidden as
  // before (pre-existing; the DAGI notice tells the truth there).
  // Airtime (#1805): its Where part is Busiest Repeaters' node list; its
  // other two parts say that the filters do not apply to them.
  var AREA_FILTER_TABS = new Set(['overview', 'rf', 'topology', 'hashsizes', 'collisions', 'nodes', 'my-repeaters', 'repeater-metrics', 'airtime', 'clock-health', 'advert-intervals', 'prefix-tool']);

  // "&kommune=0751" once /api/config/dagi has checked the code, else ''.
  function _dagiQs() { return window.DagiFilter ? DagiFilter.queryString() : ''; }
  // The node-scope part of a request: Area plus the DAGI selection, which
  // the server ANDs (nodeScopeKey, cmd/server/dagi_api.go). Every call site
  // that took the Area filter takes this.
  function _nodeScopeQs() { return AreaFilter.areaQueryString() + _dagiQs(); }
  // "Kommune: Aarhus" for a sent selection, '' for none.
  function _dagiScopeLabel() { return _dagiQs() ? DagiFilter.triggerLabel() : ''; }

  // #740 M3c: under the filters, one status line for the selection: on a
  // tab that honours it, how many nodes no Danish area can include (the
  // whole-list count, one shared request); on one that does not, that it
  // does not apply. Hidden without a sent selection.
  function _updateDagiNotice() {
    const n = document.getElementById('analyticsDagiNotice');
    if (!n) return;
    const gen = ++_dagiNoticeGen;
    const show = (text) => { if (n.textContent !== text) n.textContent = text; n.hidden = !text; };
    if (!_dagiQs()) { show(''); return; }
    // Areas (DAGI) is about the selected area itself (#1002): no notice.
    if (_currentTab === 'dagi-areas') { show(''); return; }
    if (!AREA_FILTER_TABS.has(_currentTab)) { show(DagiFilter.notAppliedNotice()); return; }
    show('');
    DagiFilter.hiddenCount().then(function (count) {
      if (gen === _dagiNoticeGen && _dagiQs()) show(DagiFilter.hiddenNotice(count));
    });
  }

  // Append a query fragment to a path (#179, #193). The filter fragments
  // ("&region=…", "&area=…", "&window=…") start with '&'; '?…' and a bare
  // 'a=1' are taken too, and an empty fragment (or a lone '&' / '?') leaves
  // the path as it is. The separator is '&' when the path already has a '?'.
  function withQuery(path, frag) {
    const q = frag ? String(frag).replace(/^[?&]/, '') : '';
    return q ? path + (path.indexOf('?') < 0 ? '?' : '&') + q : path;
  }

  // #205 — a tab's inner view state (Scopes sub-tab and window, Wardriving
  // window) lives in the hash next to ?tab=, with sessionStorage as the
  // fallback for a plain visit of the tab. ?window= is the global time
  // picker above the tab bar (other values, and it drives the shared
  // loads), so each tab window gets a key of its own.
  var SCOPES_SUBTAB = { param: 'sub', storageKey: 'scopes_subtab', allowed: ['overview', 'hopdepth', 'regions', 'hygiene', 'audit'], dflt: 'overview' };
  var SCOPES_WINDOW = { param: 'swin', storageKey: 'scopes_window', allowed: ['1h', '24h', '7d'], dflt: '24h' };
  var WARDRIVING_WINDOW = { param: 'wdwin', storageKey: 'wardriving_window', allowed: ['1h', '24h', '7d'], dflt: '24h' };
  // #208 — Hash Stats' multi-byte adopters filter. URL only (no storageKey):
  // it had no stored state before, so a plain visit still opens on All.
  var HASHSTATS_MB_FILTER = { param: 'mbf', allowed: ['all', 'confirmed', 'suspected', 'unknown'], dflt: 'all' };
  // #226 — the adopters table's sort column and direction, URL only like mbf=.
  // 'none' keeps the server's order.
  var HASHSTATS_MB_SORT = { param: 'mbsort', allowed: ['none', 'name', 'role', 'status', 'hashSize', 'packets', 'lastSeen'], dflt: 'none' };
  var HASHSTATS_MB_DIR = { param: 'mbdir', allowed: ['asc', 'desc'], dflt: 'asc' };
  // #1788 — the "Still on 1-byte" list's evidence filter, URL only like mbf=.
  var HASHSTATS_OB_FILTER = { param: 'obf', allowed: ['all', 'confirmed', 'suspected', 'unknown'], dflt: 'all' };
  // Repeater Metrics' Busiest Repeaters table: sort window, whether
  // repeaters that are also observers are listed, and the row limit. URL
  // only, like mbf=.
  var BUSIEST_SORT = { param: 'bsort', allowed: ['24h', '1h', 'peak'], dflt: '24h' };
  var BUSIEST_OBSERVERS = { param: 'bobs', allowed: ['hide', 'show'], dflt: 'hide' };
  var BUSIEST_LIMIT = { param: 'blimit', allowed: ['50', 'all'], dflt: '50' };
  // === BUSIEST SPECS END ===

  // The hash keys each tab owns; _updateAnalyticsUrl drops them when
  // another tab is selected. Hash Issues' bytes= is deliberately not listed:
  // it has no stored fallback, so it stays in the URL across a tab switch
  // and a return to Hash Issues keeps the chosen byte size (#1914, #208).
  // Its section= is a one-shot scroll anchor and is dropped.
  var TAB_URL_PARAMS = {
    'rf-health': ['range', 'observer', 'from', 'to'],
    collisions: ['section'],
    hashsizes: [HASHSTATS_MB_FILTER.param, HASHSTATS_MB_SORT.param, HASHSTATS_MB_DIR.param, HASHSTATS_OB_FILTER.param],
    // #1764 — htype, hwin: the Hygiene view's message type and period
    // (public/analytics-message-hash-scope.js URL_PARAMS).
    scopes: [SCOPES_SUBTAB.param, SCOPES_WINDOW.param, 'saq', 'sap', 'sav', 'scope', 'slf', 'sls', 'htype', 'hwin'],
    wardriving: [WARDRIVING_WINDOW.param],
    'repeater-metrics': [BUSIEST_SORT.param, BUSIEST_OBSERVERS.param, BUSIEST_LIMIT.param],
    // #896 — the open distribution bucket (#896 M1 block below).
    'advert-intervals': ['bucket'],
    // #1002 M2/M3 — the Areas (DAGI) comparison's layer and sort, and
    // whether its map is shown; #1034 M2 — its gap list.
    'dagi-areas': ['layer', 'sort', 'map', 'gap'],
    // #1114 M2 — the Owners tab's coverage layer, list order and page;
    // #1188 — its open folds, the areas' order and the areas without an owner.
    'owners': ['olayer', 'osort', 'opage', 'oopen', 'oasort', 'oempty'],
    // #1111 M2b — the Propagation tab's window, opening, list, link, noise
    // and phone map (public/analytics-propagation.js URL_PARAMS).
    'propagation': ['pwin', 'popen', 'plist', 'pedge', 'pnoise', 'pmap', 'sort', 'nodes'],
    // #1038 M2 — the Growth tab's roles, range, scope and foreign toggle
    // (public/analytics-growth.js URL_PARAMS); range and scope are shared
    // with RF Health and Scopes, so a tab switch keeps the shown tab's own.
    // #1038 M3 — areas: the per-area table's level or area.
    'growth': ['role', 'range', 'scope', 'foreign', 'areas'],
    // #1548 — the Requests tab's table and its order; #2063 — the receiver
    // prefix a node page links to (public/analytics-requests.js URL_PARAMS).
    'requests': ['rtable', 'rsort', 'rprefix'],
    // #1645 M2 — the Automatic senders tab's selected run and filter;
    // #1804 M2 — its list (view) and the sender row it opens (bot)
    // (public/analytics-automatic-senders.js URL_PARAMS).
    'automatic-senders': ['as', 'asstate', 'view', 'bot'],
  };

  // A value from the URL wins; an unknown one falls back to the default,
  // not to the stored value. Values are only compared with ===, never put
  // in a selector or markup (#193/#194). Without a URL value, the stored
  // value is used while it is still a known one.
  function resolveViewParam(urlValue, storedValue, allowed, dflt) {
    if (urlValue != null) return allowed.indexOf(urlValue) >= 0 ? urlValue : dflt;
    return storedValue != null && allowed.indexOf(storedValue) >= 0 ? storedValue : dflt;
  }

  function _sessionGet(key) {
    try { return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null; } catch (e) { return null; }
  }

  // #208 — the view each history entry showed is recorded in its
  // history.state, so Back/Forward to an entry whose view was a default (its
  // key left out of the URL) restores that default, not the value a later
  // entry stored. A new entry (a link, location.hash = …) has no record and
  // still gets the stored value. Only specs with a storageKey are recorded:
  // for the others a missing key already means the default. A tab switch
  // writes a null state (_updateAnalyticsUrl), so a tab clicked back within
  // the same entry also gets the stored value, as before.
  var ENTRY_VIEW_KEY = 'analyticsView';

  // The current entry's record, as { param: value } with string values only.
  function _entryView() {
    var out = {};
    try {
      var st = typeof history !== 'undefined' ? history.state : null;
      var v = st && typeof st === 'object' ? st[ENTRY_VIEW_KEY] : null;
      if (!v || typeof v !== 'object') return null;
      Object.keys(v).forEach(function (k) { if (typeof v[k] === 'string') out[k] = v[k]; });
    } catch (e) { return null; }
    return out;
  }

  // history.state with the record replaced; other keys are kept.
  function _stateWithEntryView(view) {
    var out = {};
    var st = typeof history !== 'undefined' ? history.state : null;
    if (st && typeof st === 'object') Object.keys(st).forEach(function (k) { out[k] = st[k]; });
    out[ENTRY_VIEW_KEY] = view;
    return out;
  }

  // Stores the values and writes them to the hash in one go. A default is
  // left out, so a tab in its default view keeps the URL it had before #205.
  // A spec without a storageKey lives in the URL only.
  function _writeViewParams(specs, values) {
    var updates = {};
    var view = _entryView() || {};
    var viewChanged = false;
    specs.forEach(function (spec, i) {
      if (spec.storageKey) {
        try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(spec.storageKey, values[i]); } catch (e) { /* storage blocked */ }
        if (view[spec.param] !== values[i]) { view[spec.param] = values[i]; viewChanged = true; }
      }
      updates[spec.param] = values[i] === spec.dflt ? '' : values[i];
    });
    if (!window.URLState) return;
    // replaceState can throw (Safari throttles it); the view has already
    // changed by then, so a failed URL sync must not break the tab (#1914).
    // It only runs when the URL or the entry's record changes.
    try {
      var newHash = URLState.updateHashParams(updates, location.hash);
      if (newHash !== location.hash || viewChanged) history.replaceState(_stateWithEntryView(view), '', newHash);
    } catch (e) { /* URL sync is best effort */ }
  }

  function setViewParam(spec, value) { _writeViewParams([spec], [value]); }

  // Read on render: resolve every value of the tab from the same hash first,
  // then store them and write them back. Writing one value rebuilds the
  // hash, which drops an empty key ("?sub=") the next read would still see.
  // Without a URL value, the entry's own record (#208) comes before the
  // stored value.
  function restoreViewParams(specs) {
    var hash = typeof location !== 'undefined' ? String(location.hash || '') : '';
    var params = new URLSearchParams(hash.split('?')[1] || '');
    var entry = _entryView();
    var values = specs.map(function (spec) {
      var fallback = null;
      if (spec.storageKey) fallback = entry && Object.prototype.hasOwnProperty.call(entry, spec.param) ? entry[spec.param] : _sessionGet(spec.storageKey);
      return resolveViewParam(params.get(spec.param), fallback, spec.allowed, spec.dflt);
    });
    _writeViewParams(specs, values);
    return values;
  }

  // The time window picker's query fragment (#842), '' for All data.
  function _windowQs() {
    const twEl = document.getElementById('analyticsTimeWindow');
    return twEl && twEl.value ? '&window=' + encodeURIComponent(twEl.value) : '';
  }
  // Overview's Relay Airtime Share request; Airtime (#1805) sends the same
  // one, so both share one cached answer.
  function _relayAirtimePath() {
    return withQuery('/analytics/relay-airtime-share', RegionFilter.regionQueryString() + _nodeScopeQs() + _windowQs());
  }

  // The filters' query fragments of the shared batch.
  function _analyticsQueries() {
    const rqs = RegionFilter.regionQueryString(); // "&region=..." or ""
    const aqs = _nodeScopeQs();                   // "&area=...&kommune=..." or ""
    // Time window picker (#842) — append &window=… when set.
    const tws = _windowQs();
    return {
      // Hash collisions describe node identities across the retained history.
      baseQ: rqs + aqs,
      // RF, topology and hash-size packet counts use the selected window.
      windowedQ: rqs + aqs + tws,
      // channels: region + window (no area per original PR intent)
      chanQ: rqs + tws,
    };
  }

  // #2114: the heavy parts of the batch, fetched when their tab is opened
  // (or with the batch when the page opens on that tab). Topology's whole
  // answer (Overview draws four of its values, ?view=summary) and the hash
  // collisions (only the Hash Collisions tab draws them).
  var HEAVY_PARTS = {
    topology: {
      have: function (d) { return !!d.topoFull; },
      path: function (q) { return withQuery('/analytics/topology', q.windowedQ + '&reach=shown'); },
      keep: function (d, v) { d.topoData = v; d.topoFull = true; },
    },
    collisions: {
      have: function (d) { return !!d.collisionData; },
      path: function (q) { return withQuery('/analytics/hash-collisions', q.baseQ); },
      keep: function (d, v) { d.collisionData = v; },
    },
  };

  // _loadHeavyPart fetches tab's heavy part into the current batch, once
  // per batch. True when it is there and tab is still the open tab of the
  // same load; false after a newer load, a tab change or an error (which it
  // shows while tab is open).
  async function _loadHeavyPart(tab, el) {
    const part = HEAVY_PARTS[tab];
    const d = _analyticsData;
    if (!part || part.have(d)) return true;
    const gen = _loadGen;
    if (!d.heavy) d.heavy = {};
    if (!d.heavy[tab]) d.heavy[tab] = api(part.path(_analyticsQueries()), { ttl: CLIENT_TTL.analyticsRF });
    el.innerHTML = LOADING_HTML;
    try {
      const v = await d.heavy[tab];
      if (gen !== _loadGen || d !== _analyticsData) return false;
      part.keep(d, v);
      return _currentTab === tab;
    } catch (e) {
      delete d.heavy[tab]; // the next opening asks again
      if (gen === _loadGen && _currentTab === tab) {
        el.innerHTML = `<div class="text-muted" role="alert" aria-live="polite" style="padding:40px">Failed to load: ${esc(e && e.message)}</div>`;
      }
      return false;
    }
  }

  async function loadAnalytics(startedAt = Date.now()) {
    if (_dagiPending) return;
    const gen = _loadGen;
    _analyticsData = {}; // Pending: later tab clicks share this batch.
    try {
      const q = _analyticsQueries();
      // This load retries 503s itself (retry503:false), see _loadGen.
      const opts = { ttl: CLIENT_TTL.analyticsRF, retry503: false };
      // #2114: the open tab's heavy part comes with the batch.
      const topoFull = _currentTab === 'topology';
      const withCollisions = _currentTab === 'collisions';
      const [hashData, rfData, topoData, chanData, collisionData, airtimeData] = await Promise.all([
        api(withQuery('/analytics/hash-sizes', q.windowedQ), opts),
        api(withQuery('/analytics/rf', q.windowedQ), opts),
        // #2043: reach=shown cuts each reach ring to the nodes the page
        // draws; nodeCount keeps the ring's size. The default is whole.
        topoFull ? api(HEAVY_PARTS.topology.path(q), opts)
          : api(withQuery('/analytics/topology', q.windowedQ + '&view=summary'), opts),
        api(withQuery('/analytics/channels', q.chanQ), opts),
        withCollisions ? api(HEAVY_PARTS.collisions.path(q), opts) : null,
        api(_relayAirtimePath(), { ttl: CLIENT_TTL.analyticsRF }).catch(() => ({ rows: [] })),
      ]);
      if (gen !== _loadGen) return;
      _analyticsData = { hashData, rfData, topoData, topoFull, chanData, collisionData, airtimeData };
      if (LOAD_TABS.has(_currentTab)) renderTab(_currentTab);
    } catch (e) {
      if (gen !== _loadGen) return;
      const ms = _retryAfterDelayMs(e);
      if (e && e.status === 503 && Date.now() - startedAt + ms <= ANALYTICS_WARMUP_MAX_MS) {
        _showLoadStatus('<div class="text-center text-muted" role="status" aria-live="polite" style="padding:40px">' +
          'Analytics are still loading on the server after a restart.' +
          '<div style="font-size:12px;margin-top:8px">Retrying in ' + Math.round(ms / 1000) + 's.</div></div>');
        _loadRetryTimer = setTimeout(function () {
          _loadRetryTimer = null;
          if (gen === _loadGen) loadAnalytics(startedAt);
        }, ms);
        return;
      }
      _showLoadStatus(`<div class="text-muted" role="alert" aria-live="polite" style="padding:40px">Failed to load: ${esc(e && e.message)}</div>`);
    }
  }

  // This runs again after tabs insert tables asynchronously (and on theme
  // refresh), so a table added ahead of an already-numbered one would reuse
  // that table's positional index; skip ids that are already taken.
  function assignAnalyticsTableIds(el, tab) {
    el.querySelectorAll('.analytics-table').forEach((tbl, i) => {
      if (!tbl.id) {
        let n = i;
        while (document.getElementById(`analytics-tbl-${tab}-${n}`)) n++;
        tbl.id = `analytics-tbl-${tab}-${n}`;
      }
      if (typeof makeColumnsResizable === 'function') makeColumnsResizable('#' + tbl.id, `meshcore-analytics-${tab}-${i}-col-widths`);
    });
  }

  // Puts every .analytics-table of el that is not yet the direct child of an
  // .analytics-table-scroll box into one. Idempotent. Also wraps a table
  // nested in a cell (the Wardriving sender drill-down, drawn on a click
  // inside an already boxed table, so it never widens the page).
  function wrapAnalyticsTables(el) {
    el.querySelectorAll('.analytics-table').forEach(tbl => {
      const parent = tbl.parentElement;
      if (parent && !parent.classList.contains('analytics-table-scroll')) {
        const wrapper = document.createElement('div');
        wrapper.className = 'analytics-table-scroll';
        parent.insertBefore(wrapper, tbl);
        wrapper.appendChild(tbl);
      }
    });
  }

  // What Analytics › Airtime (#1805) needs from this page: the same cached
  // calls as Overview and Busiest Repeaters, and the window's own words.
  function _airtimeDeps() {
    const tw = document.getElementById('analyticsTimeWindow');
    return {
      loadWhat: () => api(_relayAirtimePath(), { ttl: CLIENT_TTL.analyticsRF }),
      loadWhere: _loadBusiestSources,
      windowLabel: tw && tw.value && tw.selectedIndex >= 0 ? tw.options[tw.selectedIndex].text : '',
      // #1966: the value itself, for links that keep the window.
      windowValue: tw ? tw.value : '',
      requestStatsOff: () => window.MC_REQUEST_STATS === false,
      // #1966: Where the airtime goes, drawn from the loadWhat answer.
      groups: window.AnalyticsAirtimeGroups,
    };
  }

  // redraw: the open tab is drawn again for a theme or distance-unit change
  // (theme-refresh), not opened or filtered anew: Foreign Traffic,
  // Wardriving, Areas and the Prefix Tool keep what the reader opened and
  // the old tab until the new answer is in (#1878).
  async function renderTab(tab, redraw) {
    const el = document.getElementById('analyticsContent');
    const d = _analyticsData;
    if (_dagiPending) { el.innerHTML = LOADING_HTML; return; }
    if (LOAD_TABS.has(tab) && !d.rfData) {
      el.innerHTML = _loadStatusHtml;
      if (d.deferred) loadAnalytics();
      return;
    }
    switch (tab) {
      case 'overview': renderOverview(el, d); break;
      case 'rf': renderRF(el, d.rfData); break;
      case 'topology': if (await _loadHeavyPart('topology', el)) renderTopology(el, _analyticsData.topoData); break;
      case 'channels': renderChannels(el, d.chanData); break;
      case 'hashsizes': renderHashSizes(el, d.hashData); break;
      case 'collisions': if (await _loadHeavyPart('collisions', el)) await renderCollisionTab(el, d.hashData, _analyticsData.collisionData); break;
      case 'subpaths': await renderSubpaths(el); break;
      case 'nodes': await renderNodesTab(el); break;
      case 'my-repeaters': await renderMyRepeatersTab(el); break;
      case 'repeater-metrics': await renderRepeaterMetricsTab(el); break;
      case 'distance': await renderDistanceTab(el); break;
      case 'neighbor-graph': await renderNeighborGraphTab(el); break;
      case 'rf-health': await renderRFHealthTab(el); break;
      case 'clock-health': await renderClockHealthTab(el); break;
      case 'roles': await renderRolesTab(el); break;
      case 'advert-intervals': await renderAdvertIntervalsTab(el); break;
      case 'prefix-tool': await renderPrefixTool(el, redraw); break;
      case 'scopes': await renderScopesTab(el); break;
      case 'foreign-traffic': await renderForeignTrafficTab(el, redraw); break;
      case 'wardriving': await renderWardrivingTab(el, redraw); break;
      case 'areas': await renderAreasTab(el, redraw); break;
      case 'dagi-areas': if (window.AnalyticsDagiAreas) await AnalyticsDagiAreas.render(el); break;
      // #1017 M7 — public/analytics-stations.js, one cached /analytics/stations.
      case 'hardware': case 'power': if (window.AnalyticsStations) await AnalyticsStations.render(el, tab, api, function () { return _currentTab === tab; }); break;
      // #1114 M2 — public/analytics-owners.js, one page of /analytics/owners.
      case 'owners': if (window.AnalyticsOwners) await AnalyticsOwners.render(el, api, function () { return _currentTab === 'owners'; }); break;
      // #1111 M2b — public/analytics-propagation.js, one /analytics/propagation per window or opening.
      case 'propagation': if (window.AnalyticsPropagation) await AnalyticsPropagation.render(el, api, function () { return _currentTab === 'propagation'; }); break;
      // #1038 M2 — public/analytics-growth.js, one /analytics/growth per visit and scope.
      case 'growth': if (window.AnalyticsGrowth) await AnalyticsGrowth.render(el, api, function () { return _currentTab === 'growth'; }); break;
      // #1548 — public/analytics-requests.js, one cached /analytics/requests.
      case 'requests': if (window.AnalyticsRequests) await AnalyticsRequests.render(el, api, function () { return _currentTab === 'requests'; }); break;
      // #1805 — public/analytics-airtime.js: Overview's cached airtime share,
      // the Requests tab's cached answer and Busiest Repeaters' node list.
      case 'airtime': if (window.AnalyticsAirtime) await AnalyticsAirtime.render(el, api, function () { return _currentTab === 'airtime'; }, _airtimeDeps()); break;
      // #1645 M2 — public/analytics-automatic-senders.js, one cached /analytics/automatic-senders, none while off.
      case 'automatic-senders': if (window.AnalyticsAutomaticSenders) await AnalyticsAutomaticSenders.render(el, api, function () { return _currentTab === 'automatic-senders'; }); break;
    }
    // Auto-apply column resizing to all analytics tables, then (#206) wrap
    // them in scroll containers on mobile. In master's order: the columns are
    // measured with the table not yet in its box, so first-visit widths are
    // the ones this page always had. #1989: both in the task that drew the
    // tables, not a frame later: for that frame a phone showed a 409 px
    // table without its box and the page was wider than the screen (a fixed
    // sheet opened then was too wide, and the page could jump sideways).
    // Every await of a tab's render is inside the switch above, so a table
    // drawn after an await is handled here too. A table that a click or a
    // timer draws again later carries the box in its own markup (#1872,
    // test-issue-1872-analytics-scroll-box.js).
    assignAnalyticsTableIds(el, tab);
    wrapAnalyticsTables(el);
    // A tab may start a cached fetch that it does not await (Scopes draws its
    // stats tables a few ms after the render, with their own box in the
    // markup): they get their ids and resizing one frame later, as before
    // #1989, and are measured as they were then.
    // test-issue-1989-analytics-first-paint-e2e.js pins that.
    requestAnimationFrame(() => assignAnalyticsTableIds(el, tab));
    // Deep-link scroll to section within tab
    const sectionId = new URLSearchParams((location.hash.split('?')[1] || '')).get('section');
    if (sectionId) {
      setTimeout(() => {
        const target = document.getElementById(sectionId);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 400);
    }
  }

  // ===================== OVERVIEW =====================
  // What the Relay Airtime Share score counts (#1768, #1849), in the words
  // the Airtime tab of PR #1839 (#1805) uses for the same score: the
  // repeaters the resolved paths name (cmd/server/relay_airtime_share.go
  // distinctRelayCount reads the resolved-pubkey index), so a direct
  // packet's hops still ahead count, and a hop prefix that fits several
  // repeaters counts only when the neighbour graph leaves one candidate next
  // to its anchor (cmd/ingestor/path_resolver.go resolveHopWithContext; the
  // prefix index holds only repeaters and room servers,
  // cmd/ingestor/neighbor_builder.go isRelayRole, so a prefix a repeater
  // shares with companions or sensors counts without that evidence).
  const RELAY_AIRTIME_CAPTION = 'Score = LoRa Time-on-Air × the number of different repeaters we could identify in the paths the observers heard. ' +
    'For a packet sent along a known route, the repeaters still ahead in its path count too, seen or not; a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is. ' +
    'The sender\'s own transmission is not counted. Not comparable across meshes — see preset caption below.';

  function renderOverview(el, d) {
    const rf = d.rfData, topo = d.topoData, ch = d.chanData, hs = d.hashData;
    el.innerHTML = `
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-value">${(rf.totalTransmissions || rf.totalAllPackets || rf.totalPackets).toLocaleString()}</div>
          <div class="stat-label">Total Transmissions</div>
          <div class="stat-spark">${sparkSvg(rf.packetsPerHour.map(h=>h.count), 'var(--accent)')}</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${rf.totalPackets.toLocaleString()}</div>
          <div class="stat-label">Observations with Signal</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${topo.uniqueNodes}</div>
          <div class="stat-label">Unique Nodes</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${sf(rf.snr.avg, 1)} dB</div>
          <div class="stat-label">Avg SNR</div>
          <div class="stat-detail">${sf(rf.snr.min, 1)} to ${sf(rf.snr.max, 1)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${sf(rf.rssi.avg, 0)} dBm</div>
          <div class="stat-label">Avg RSSI</div>
          <div class="stat-detail">${rf.rssi.min} to ${rf.rssi.max}</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${sf(topo.avgHops, 1)}</div>
          <div class="stat-label">Avg Hops</div>
          <div class="stat-detail">max ${topo.maxHops}</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${ch.activeChannels}</div>
          <div class="stat-label">Active Channels</div>
          <div class="stat-detail">${ch.decryptable} decryptable</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${rf.avgPacketSize} B</div>
          <div class="stat-label">Avg Packet Size</div>
          <div class="stat-detail">${rf.minPacketSize}–${rf.maxPacketSize} B</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${((rf.timeSpanHours || 1)).toFixed(1)}h</div>
          <div class="stat-label">Data Span</div>
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trend-up"/></svg> Packets / Hour</h3>
          ${(() => {
            const pph = rf.packetsPerHour;
            const counts = pph.map(h => h.count);
            // Decimate x-axis labels to avoid overlap
            const totalHours = pph.length;
            // Pick label interval: <=24h show every 6h, <=72h every 12h, else every 24h
            const labelInterval = totalHours <= 24 ? 6 : totalHours <= 72 ? 12 : 24;
            const labels = pph.map((h, i) => {
              const hh = h.hour.slice(11, 13); // "HH"
              const hourNum = parseInt(hh, 10);
              if (hourNum % labelInterval === 0) {
                // For multi-day ranges, show date on 00h boundaries
                if (totalHours > 48 && hourNum === 0) return h.hour.slice(5, 10);
                return hh + 'h';
              }
              return ''; // skip label
            });
            return barChart(counts, labels, 'var(--accent)');
          })()}
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg> Payload Type Mix</h3>
          ${renderPayloadPie(rf.payloadTypes)}
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-link"/></svg> Hop Count Distribution</h3>
          ${barChart(topo.hopDistribution.map(h=>h.count), topo.hopDistribution.map(h=>h.hops), ['#3b82f6'])}
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Relay Airtime Share</h3>
          <p class="text-muted" style="margin-top:-4px;font-size:12px">${esc(RELAY_AIRTIME_CAPTION)}</p>
          ${renderRelayAirtimeDumbbell(d.airtimeData)}
        </div>
      </div>
    `;

    // Affinity stats widget — fetch and append if debugAffinity enabled
    var showDebug = (window.CLIENT_CONFIG && window.CLIENT_CONFIG.debugAffinity) || localStorage.getItem('meshcore-affinity-debug') === 'true';
    if (showDebug) {
      var apiKey = localStorage.getItem('meshcore-api-key') || '';
      fetch('/api/debug/affinity', { headers: { 'X-API-Key': apiKey } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !data.stats) return;
          var s = data.stats;
          var total = s.resolvedCount + s.ambiguousCount + s.unresolvedCount;
          var resolvedPct = total > 0 ? (s.resolvedCount / total * 100).toFixed(1) : '0.0';
          var ambiguousPct = total > 0 ? (s.ambiguousCount / total * 100).toFixed(1) : '0.0';
          var widget = document.createElement('div');
          widget.className = 'analytics-row';
          widget.innerHTML = '<div class="analytics-card flex-1">' +
            '<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Neighbor Affinity Graph</h3>' +
            '<div class="stats-grid">' +
            '<div class="stat-card"><div class="stat-value">' + s.totalEdges + '</div><div class="stat-label">Total Edges</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + s.totalNodes + '</div><div class="stat-label">Total Nodes</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + s.resolvedCount + ' <span style="font-size:12px;color:var(--text-muted)">(' + resolvedPct + '%)</span></div><div class="stat-label">Resolved Prefixes</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + s.ambiguousCount + ' <span style="font-size:12px;color:var(--text-muted)">(' + ambiguousPct + '%)</span></div><div class="stat-label">Ambiguous Prefixes</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + (s.avgConfidence || 0).toFixed(3) + '</div><div class="stat-label">Avg Confidence</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + (s.coldStartCoverage || 0).toFixed(1) + '%</div><div class="stat-label">Cold-Start Coverage</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + (s.cacheAge || 'N/A') + '</div><div class="stat-label">Cache Age</div></div>' +
            '<div class="stat-card"><div class="stat-value">' + (s.lastRebuild ? s.lastRebuild.substring(0, 19) : 'N/A') + '</div><div class="stat-label">Last Rebuild</div></div>' +
            '</div></div>';
          el.appendChild(widget);
        })
        .catch(function () {});
    }
  }

  function renderPayloadPie(types) {
    const total = types.reduce((s, t) => s + t.count, 0);
    const colors = ['#ef4444','#f59e0b','#22c55e','#3b82f6','#8b5cf6','#ec4899','#14b8a6','#64748b','#f97316','#06b6d4','#84cc16'];
    let html = '<div class="payload-bars">';
    types.forEach((t, i) => {
      const pct = (t.count / total * 100).toFixed(1);
      const w = Math.max(t.count / total * 100, 1);
      html += `<div class="payload-bar-row">
        <div class="payload-bar-label"><span class="legend-dot" style="background:${colors[i]}"></span>${escapeHtml(t.name)}</div>
        <div class="hash-bar-track"><div class="hash-bar-fill" style="width:${w}%;background:${colors[i]}"></div></div>
        <div class="payload-bar-value">${t.count} <span class="text-muted">(${window.ShareWords.packets(pct + '%')})</span></div>
      </div>`;
    });
    html += '</div>';
    // #1968: the bars count packets; say so, and point at the airtime view.
    html += '<p class="text-muted payload-mix-note" style="font-size:12px;margin-top:8px">' + esc(window.ShareWords.MIX_NOTE) +
      (window.AnalyticsAirtime ? ' <a href="#/analytics?tab=airtime">' + esc(window.ShareWords.AIRTIME_LINK_TEXT) + '</a>' : '') + '</p>';
    return html;
  }

  // === Relay Airtime Share — dumbbell chart (#1359) ===
  // Two dots per payload_type row: gray = share of packets, colored = share of airtime.
  // Connector line between them = the divergence. Shared 0–100% axis.
  // Sorted desc by airtime (server-side) so count dots visibly scatter
  // out of rank order — that visible disorder IS the headline.
  function renderRelayAirtimeDumbbell(data) {
    var W = window.ShareWords;
    var rows = (data && Array.isArray(data.rows)) ? data.rows : [];
    if (!rows.length) {
      return '<div class="text-muted" style="padding:20px">No relay-airtime data in this window.</div>';
    }
    var totalScore = (data && typeof data.total_score === 'number') ? data.total_score : 0;
    if (totalScore <= 0) {
      return '<div class="text-muted" style="padding:20px">No relay activity observed in this window (all packets direct).</div>';
    }
    // Issue #1768 — surface the LoRa preset baked into the ToA score. Share
    // numbers are only meaningful relative to one PHY preset; operators must
    // know what was assumed. All fields are run through esc() defensively
    // (preset.sf/cr/preamble/bw_khz/freq_hz arrive from the server JSON,
    // which the operator can configure — never inject untrusted text raw).
    // BW formatted consistent with home.js / customize-v2.js presets
    // (e.g. `62.5 kHz`, `125 kHz`) — strip trailing `.0` for integer kHz.
    var preset = data && data.preset;
    var presetCaption = '';
    if (preset && typeof preset === 'object') {
      var freqMHz = Number(preset.freq_hz || 0) / 1e6;
      var bwKhz = Number(preset.bw_khz || 0);
      var bwStr = bwKhz ? bwKhz.toFixed(1).replace(/\.0$/, '') : '0';
      presetCaption =
        '<div class="dumbbell-preset text-muted" style="font-size:11px;padding:0 4px 6px 4px">' +
        'Assumed LoRa preset: ' +
        (freqMHz ? esc(freqMHz.toFixed(3)) + ' MHz / ' : '') +
        'BW ' + esc(bwStr) + ' kHz / ' +
        'SF ' + esc(String(Number(preset.sf || 0))) + ' / ' +
        'CR 4/' + esc(String(Number(preset.cr || 0))) +
        ' (preamble ' + esc(String(Number(preset.preamble || 0))) + ' sym)' +
        '</div>';
    }
    // Layout: per row → label | track 0..100% | values
    var palette = ['#ef4444','#f59e0b','#22c55e','#3b82f6','#8b5cf6','#ec4899','#14b8a6','#64748b','#f97316','#06b6d4','#84cc16'];
    var html = '<div class="dumbbell-chart" style="display:flex;flex-direction:column;gap:8px;padding:8px 4px">';
    if (presetCaption) html += presetCaption;
    rows.forEach(function (r, i) {
      var name = r.payload_type || 'UNK';
      var cnt = Number(r.count || 0);
      var cpct = Number(r.count_pct || 0);
      var apct = Number(r.airtime_pct || 0);
      var score = Number(r.score || 0);
      // #89: a payload seen on both flood and zero-hop routes is one mixed
      // row; it gets a fixed theme colour so it reads the same in any position.
      var isMixed = r.route_class === 'mixed';
      var color = isMixed ? 'var(--status-purple)' : palette[i % palette.length];
      // Rows are rendered positionally; (type, route_class) is the stable row
      // identity. The three ADVERT rows share type 4, so type alone is not.
      var identityAttrs = ' data-payload-type="' + esc(String(Number(r.type))) + '"' +
        (typeof r.route_class === 'string' ? ' data-route-class="' + esc(r.route_class) + '"' : '');
      var loPct = Math.min(cpct, apct);
      var hiPct = Math.max(cpct, apct);
      // Tooltip per row — payload_type, count %, count N, airtime %, raw score, caveat.
      // Score is summed (ToA in ns) × distinct repeaters across packets of
      // this type; converted to ms for human-readable display per #1768
      // round-1 review.
      var scoreMs = score / 1e6;
      var scoreStr = scoreMs >= 1000
        ? (scoreMs / 1000).toFixed(2) + ' s'
        : scoreMs.toFixed(2) + ' ms';
      var tip =
        name + '\n' +
        (isMixed ? 'Same payload observed on both flood and zero-hop routes; counted once.\n' : '') +
        'Packets: ' + cnt.toLocaleString() + ' (' + W.packets(cpct.toFixed(2) + '%') + ')\n' +
        W.headAirtime + ': ' + apct.toFixed(2) + '% (score ' + scoreStr + ' · airtime × repeaters)\n' +
        'Score = LoRa Time-on-Air × distinct repeaters. Within-mesh only.';
      html += '<div class="dumbbell-row" title="' + esc(tip) + '"' + identityAttrs + ' style="align-items:center;font-size:12px">' +
        '<div class="dumbbell-label" style="font-weight:600;color:var(--text)">' + esc(name) + '</div>' +
        '<div class="dumbbell-track" style="position:relative;height:18px;background:var(--bg-elev,rgba(127,127,127,0.12));border-radius:9px">' +
          '<div class="dumbbell-connector" style="position:absolute;top:50%;left:' + loPct.toFixed(3) + '%;width:' + (hiPct - loPct).toFixed(3) + '%;height:2px;background:var(--text-muted,#888);transform:translateY(-50%);opacity:0.5"></div>' +
          '<div class="dumbbell-dot dumbbell-dot-count" style="position:absolute;top:50%;left:' + cpct.toFixed(3) + '%;width:10px;height:10px;border-radius:50%;background:var(--text-muted,#888);transform:translate(-50%,-50%);border:1px solid var(--bg,#fff)" aria-label="'+esc(W.headPackets)+'"></div>' +
          '<div class="dumbbell-dot dumbbell-dot-airtime" style="position:absolute;top:50%;left:' + apct.toFixed(3) + '%;width:12px;height:12px;border-radius:50%;background:' + color + ';transform:translate(-50%,-50%);border:1px solid var(--bg,#fff)" aria-label="'+esc(W.headAirtime)+'"></div>' +
        '</div>' +
        '<div class="dumbbell-values" style="color:var(--text-muted);font-variant-numeric:tabular-nums">' +
          '<span style="color:var(--text-muted)">' + esc(W.packets(cpct.toFixed(1) + '%')) + '</span>' +
          ' &nbsp;·&nbsp; ' +
          '<span style="display:inline-flex;align-items:center;gap:4px;color:var(--text);font-weight:600"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + color + '" aria-hidden="true"></span>' + esc(W.airtime(apct.toFixed(1) + '%')) + '</span>' +
        '</div>' +
      '</div>';
    });
    // Axis legend.
    html += '<div class="dumbbell-axis" style="color:var(--text-muted);font-size:11px;margin-top:4px">' +
      '<div></div>' +
      '<div class="dumbbell-axis-scale"><span>0%</span><span>50%</span><span>100%</span></div>' +
      '<div></div>' +
    '</div>';
    html += '<div class="dumbbell-legend" style="display:flex;gap:14px;font-size:11px;color:var(--text-muted);padding:4px 0 0 84px"><span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--text-muted,#888);vertical-align:middle"></span> ' + W.OF_PACKETS + '</span><span><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--accent,#3b82f6);vertical-align:middle"></span> ' + W.OF_AIRTIME + '</span></div>';
    html += '</div>';
    return html;
  }

  // ===================== RF / SIGNAL =====================
  function renderRF(el, rf) {
    const snrHist = histogram(rf.snrValues, 20, statusGreen());
    const rssiHist = histogram(rf.rssiValues, 20, accentColor());

    el.innerHTML = `
      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-cell-signal-high"/></svg> SNR Distribution</h3>
          <p class="text-muted">Signal-to-Noise Ratio (higher = cleaner signal)</p>
          ${snrHist.svg}
          <div class="rf-stats">
            <span>Min: <strong>${sf(rf.snr.min, 1)} dB</strong></span>
            <span>Mean: <strong>${sf(rf.snr.avg, 1)} dB</strong></span>
            <span>Median: <strong>${sf(rf.snr.median, 1)} dB</strong></span>
            <span>Max: <strong>${sf(rf.snr.max, 1)} dB</strong></span>
            <span>σ: <strong>${sf(rf.snr.stddev, 1)} dB</strong></span>
          </div>
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> RSSI Distribution</h3>
          <p class="text-muted">Received Signal Strength (closer to 0 = stronger)</p>
          ${rssiHist.svg}
          <div class="rf-stats">
            <span>Min: <strong>${rf.rssi.min} dBm</strong></span>
            <span>Mean: <strong>${sf(rf.rssi.avg, 0)} dBm</strong></span>
            <span>Median: <strong>${rf.rssi.median} dBm</strong></span>
            <span>Max: <strong>${rf.rssi.max} dBm</strong></span>
            <span>σ: <strong>${sf(rf.rssi.stddev, 1)} dBm</strong></span>
          </div>
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-target"/></svg> SNR vs RSSI Scatter</h3>
          <p class="text-muted">Each dot = one packet. Cluster position reveals link quality.</p>
          ${renderScatter(rf.scatterData)}
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> SNR by Payload Type</h3>
          ${renderSNRByType(rf.snrByType)}
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trend-up"/></svg> Signal Quality Over Time</h3>
          ${renderSignalTimeline(rf.signalOverTime)}
        </div>
      </div>

      <div class="analytics-card">
        <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-ruler"/></svg> Packet Size Distribution</h3>
        <p class="text-muted">Raw packet length in bytes</p>
        ${histogram(rf.packetSizes, 25, '#8b5cf6').svg}
        <div class="rf-stats">
          <span>Min: <strong>${rf.minPacketSize} B</strong></span>
          <span>Avg: <strong>${rf.avgPacketSize} B</strong></span>
          <span>Max: <strong>${rf.maxPacketSize} B</strong></span>
        </div>
      </div>
    `;
  }

  function renderScatter(data) {
    const w = 600, h = 300, pad = 40;
    const snrMin = -12, snrMax = 15, rssiMin = -130, rssiMax = -5;
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:300px" role="img" aria-label="SNR vs RSSI scatter plot showing signal quality distribution"><title>SNR vs RSSI scatter plot showing signal quality distribution</title>`;
    // Axes
    svg += `<line x1="${pad}" y1="${h-pad}" x2="${w-pad}" y2="${h-pad}" stroke="var(--text-muted)" stroke-width="0.5"/>`;
    svg += `<line x1="${pad}" y1="${pad}" x2="${pad}" y2="${h-pad}" stroke="var(--text-muted)" stroke-width="0.5"/>`;
    svg += `<text x="${w/2}" y="${h-5}" text-anchor="middle" font-size="11" fill="var(--text-muted)">SNR (dB)</text>`;
    svg += `<text x="12" y="${h/2}" text-anchor="middle" font-size="11" fill="var(--text-muted)" transform="rotate(-90,12,${h/2})">RSSI (dBm)</text>`;
    // Grid labels
    for (let snr = -10; snr <= 14; snr += 4) {
      const x = pad + (snr - snrMin) / (snrMax - snrMin) * (w - pad * 2);
      svg += `<text x="${x}" y="${h-pad+14}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${snr}</text>`;
    }
    for (let rssi = -120; rssi <= -20; rssi += 20) {
      const y = h - pad - (rssi - rssiMin) / (rssiMax - rssiMin) * (h - pad * 2);
      svg += `<text x="${pad-4}" y="${y+3}" text-anchor="end" font-size="9" fill="var(--text-muted)">${rssi}</text>`;
    }
    // Quality zones
    const _sg = statusGreen(), _sy = statusYellow(), _sr = statusRed();
    const zones = [
      { label: 'Excellent', snr: [6, 15], rssi: [-80, -5], color: _sg + '20' },
      { label: 'Good', snr: [0, 6], rssi: [-100, -80], color: _sy + '15' },
      { label: 'Weak', snr: [-12, 0], rssi: [-130, -100], color: _sr + '10' },
    ];
    // Define patterns for color-blind accessibility
    svg += `<defs>`;
    svg += `<pattern id="pat-excellent" patternUnits="userSpaceOnUse" width="8" height="8"><line x1="0" y1="8" x2="8" y2="0" stroke="${_sg}" stroke-width="0.5" opacity="0.4"/></pattern>`;
    svg += `<pattern id="pat-good" patternUnits="userSpaceOnUse" width="6" height="6"><circle cx="3" cy="3" r="1" fill="${_sy}" opacity="0.4"/></pattern>`;
    svg += `<pattern id="pat-weak" patternUnits="userSpaceOnUse" width="8" height="8"><line x1="0" y1="0" x2="8" y2="8" stroke="${_sr}" stroke-width="0.5" opacity="0.4"/><line x1="0" y1="8" x2="8" y2="0" stroke="${_sr}" stroke-width="0.5" opacity="0.4"/></pattern>`;
    svg += `</defs>`;
    const zonePatterns = { 'Excellent': 'pat-excellent', 'Good': 'pat-good', 'Weak': 'pat-weak' };
    const zoneDash = { 'Excellent': '4,2', 'Good': '6,3', 'Weak': '2,2' };
    const zoneBorder = { 'Excellent': _sg, 'Good': _sy, 'Weak': _sr };
    zones.forEach(z => {
      const x1 = pad + (z.snr[0] - snrMin) / (snrMax - snrMin) * (w - pad * 2);
      const x2 = pad + (z.snr[1] - snrMin) / (snrMax - snrMin) * (w - pad * 2);
      const y1 = h - pad - (z.rssi[1] - rssiMin) / (rssiMax - rssiMin) * (h - pad * 2);
      const y2 = h - pad - (z.rssi[0] - rssiMin) / (rssiMax - rssiMin) * (h - pad * 2);
      svg += `<rect x="${x1}" y="${y1}" width="${x2-x1}" height="${y2-y1}" fill="${z.color}"/>`;
      svg += `<rect x="${x1}" y="${y1}" width="${x2-x1}" height="${y2-y1}" fill="url(#${zonePatterns[z.label]})"/>`;
      svg += `<rect x="${x1}" y="${y1}" width="${x2-x1}" height="${y2-y1}" fill="none" stroke="${zoneBorder[z.label]}" stroke-width="1" stroke-dasharray="${zoneDash[z.label]}" opacity="0.6"/>`;
      svg += `<text x="${x1+4}" y="${y1+12}" font-size="9" fill="var(--text-muted)" opacity="0.7">${z.label}</text>`;
    });
    // Dots (sample if too many)
    const sample = data.length > 500 ? data.filter((_, i) => i % Math.ceil(data.length / 500) === 0) : data;
    sample.forEach(d => {
      const x = pad + (d.snr - snrMin) / (snrMax - snrMin) * (w - pad * 2);
      const y = h - pad - (d.rssi - rssiMin) / (rssiMax - rssiMin) * (h - pad * 2);
      svg += `<circle cx="${x}" cy="${y}" r="2" fill="var(--accent)" opacity="0.5"/>`;
    });
    svg += '</svg>';
    return svg;
  }

  function renderSNRByType(snrByType) {
    if (!snrByType.length) return '<div class="text-muted">No data</div>';
    let html = '<table class="analytics-table"><thead><tr><th scope="col">Type</th><th scope="col">Packets</th><th scope="col">Avg SNR</th><th scope="col">Min</th><th scope="col">Max</th><th scope="col">Distribution</th></tr></thead><tbody>';
    snrByType.forEach(t => {
      const barPct = Math.max(((t.avg - (-12)) / 27) * 100, 2);
      const color = t.avg > 6 ? statusGreen() : t.avg > 0 ? statusYellow() : statusRed();
      html += `<tr>
        <td><strong>${escapeHtml(t.name)}</strong></td>
        <td>${t.count}</td>
        <td><strong>${sf(t.avg, 1)} dB</strong></td>
        <td>${sf(t.min, 1)}</td>
        <td>${sf(t.max, 1)}</td>
        <td><div class="hash-bar-track" style="height:14px"><div class="hash-bar-fill" style="width:${barPct}%;background:${color};height:100%"></div></div></td>
      </tr>`;
    });
    return html + '</tbody></table>';
  }

  function renderSignalTimeline(data) {
    if (!data.length) return '<div class="text-muted">No data</div>';
    const w = 400, h = 160, pad = 35;
    const maxPkts = Math.max(...data.map(d => d.count), 1);
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:160px" role="img" aria-label="Signal quality over time showing SNR trend and packet volume"><title>Signal quality over time showing SNR trend and packet volume</title>`;
    const snrPts = data.map((d, i) => {
      const x = pad + i * ((w - pad * 2) / Math.max(data.length - 1, 1));
      const y = h - pad - ((d.avgSnr + 12) / 27) * (h - pad * 2);
      return `${x},${y}`;
    }).join(' ');
    svg += `<polyline points="${snrPts}" fill="none" stroke="${statusGreen()}" stroke-width="2"/>`;
    // Packet count as area
    const areaPts = data.map((d, i) => {
      const x = pad + i * ((w - pad * 2) / Math.max(data.length - 1, 1));
      const y = h - pad - (d.count / maxPkts) * (h - pad * 2) * 0.4;
      return `${x},${y}`;
    });
    const baseline = data.map((_, i) => {
      const x = pad + i * ((w - pad * 2) / Math.max(data.length - 1, 1));
      return `${x},${h - pad}`;
    });
    svg += `<polygon points="${areaPts.join(' ')} ${baseline.reverse().join(' ')}" fill="var(--accent)" opacity="0.15"/>`;
    // Labels
    const step = Math.max(1, Math.floor(data.length / 6));
    for (let i = 0; i < data.length; i += step) {
      const x = pad + i * ((w - pad * 2) / Math.max(data.length - 1, 1));
      svg += `<text x="${x}" y="${h-pad+14}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${data[i].hour.slice(11)}h</text>`;
    }
    svg += '</svg>';
    svg += `<div class="timeline-legend"><span><span class="legend-dot" style="background:${statusGreen()}"></span>Avg SNR</span><span><span class="legend-dot" style="background:var(--accent);opacity:0.3"></span>Volume</span></div>`;
    return svg;
  }

  // ===================== TOPOLOGY =====================
  function renderTopology(el, topo) {
    el.innerHTML = `
      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-link"/></svg> Hop Count Distribution</h3>
          <p class="text-muted">Number of repeater hops per packet</p>
          ${barChart(topo.hopDistribution.map(h=>h.count), topo.hopDistribution.map(h=>h.hops), ['#3b82f6'])}
          <div class="rf-stats">
            <span>Avg: <strong>${sf(topo.avgHops, 1)} hops</strong></span>
            <span>Median: <strong>${topo.medianHops}</strong></span>
            <span>Max: <strong>${topo.maxHops}</strong></span>
            <span>1-hop direct: <strong>${topo.hopDistribution[0]?.count || 0}</strong></span>
          </div>
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-graph"/></svg> Top Repeaters</h3>
          <p class="text-muted">Nodes appearing most in packet paths</p>
          ${renderRepeaterTable(topo.topRepeaters)}
        </div>
      </div>

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-handshake"/></svg> Repeater Pair Heatmap</h3>
          <p class="text-muted">Which repeaters frequently appear together in paths</p>
          ${renderPairTable(topo.topPairs)}
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Hops vs SNR</h3>
          <p class="text-muted">Does more hops = worse signal?</p>
          ${renderHopsSNR(topo.hopsVsSnr)}
        </div>
      </div>

      <div class="analytics-card">
        <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trophy"/></svg> Best Path to Each Node</h3>
        <p class="text-muted">Shortest hop distance seen across all observers</p>
        ${renderBestPath(topo.bestPathList)}
      </div>

      <div class="analytics-card">
        <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-globe"/></svg> Per-Observer Reachability</h3>
        <p class="text-muted">Nodes at each hop distance, from each observer's perspective</p>
        ${topo.observers.length > 1 ? `<div class="observer-selector" id="obsSelector">
          ${topo.observers.map((o, i) => `<button class="tab-btn ${i === 0 ? 'active' : ''}" data-obs="${o.id}">${esc(o.name)}</button>`).join('')}
          <button class="tab-btn" data-obs="__all">All Observers</button>
        </div>` : ''}
        <div id="reachContent">${renderPerObserverReach(topo.perObserverReach, topo.observers[0]?.id)}</div>
      </div>

      ${topo.multiObsNodes.length ? `<div class="analytics-card">
        <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-shuffle"/></svg> Cross-Observer Comparison</h3>
        <p class="text-muted">Nodes seen by multiple observers — hop distance varies by vantage point</p>
        ${renderCrossObserver(topo.multiObsNodes)}
      </div>` : ''}
    `;

    // Observer selector event handling
    const selector = document.getElementById('obsSelector');
    if (selector) {
      initTabBar(selector);
      selector.addEventListener('click', e => {
        const btn = e.target.closest('.tab-btn');
        if (!btn) return;
        selector.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const obsId = btn.dataset.obs;
        document.getElementById('reachContent').innerHTML =
          obsId === '__all' ? renderAllObserversReach(topo.perObserverReach) : renderPerObserverReach(topo.perObserverReach, obsId);
      });
    }
  }

  function renderRepeaterTable(repeaters) {
    if (!repeaters.length) return '<div class="text-muted">No data</div>';
    const max = repeaters[0].count;
    let html = '<div class="repeater-list">';
    repeaters.slice(0, 15).forEach(r => {
      const pct = (r.count / max * 100).toFixed(0);
      html += `<div class="repeater-row ${r.pubkey ? 'clickable-row' : ''}" ${r.pubkey ? `data-action="navigate" data-value="#/nodes/${encodeURIComponent(r.pubkey)}" tabindex="0" role="link"` : ''}>
        <div class="repeater-name">${r.name ? '<strong>' + esc(r.name) + '</strong>' : '<span class="mono">' + r.hop + '</span>'}</div>
        <div class="repeater-bar"><div class="hash-bar-track"><div class="hash-bar-fill" style="width:${pct}%;background:var(--accent)"></div></div></div>
        <div class="repeater-count">${r.count.toLocaleString()}</div>
      </div>`;
    });
    return html + '</div>';
  }

  function renderPairTable(pairs) {
    if (!pairs.length) return '<div class="text-muted">Not enough multi-hop data</div>';
    let html = '<table class="analytics-table"><thead><tr><th scope="col">Node A</th><th scope="col">Node B</th><th scope="col">Co-appearances</th></tr></thead><tbody>';
    pairs.slice(0, 12).forEach(p => {
      html += `<tr>
        <td>${p.nameA ? `<a href="#/nodes/${encodeURIComponent(p.pubkeyA)}" class="analytics-link">${esc(p.nameA)}</a>` : `<span class="mono">${p.hopA}</span>`}</td>
        <td>${p.nameB ? `<a href="#/nodes/${encodeURIComponent(p.pubkeyB)}" class="analytics-link">${esc(p.nameB)}</a>` : `<span class="mono">${p.hopB}</span>`}</td>
        <td>${p.count}</td>
      </tr>`;
    });
    return html + '</tbody></table>';
  }

  function renderHopsSNR(data) {
    if (!data.length) return '<div class="text-muted">No data</div>';
    const w = 380, h = 160, pad = 40;
    const maxHop = Math.max(...data.map(d => d.hops));
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:160px" role="img" aria-label="Hops vs SNR bubble chart showing signal degradation over distance"><title>Hops vs SNR bubble chart showing signal degradation over distance</title>`;
    data.forEach(d => {
      const x = pad + (d.hops / maxHop) * (w - pad * 2);
      const y = h - pad - ((d.avgSnr + 12) / 27) * (h - pad * 2);
      const r = Math.min(Math.sqrt(d.count) * 1.5, 12);
      const color = d.avgSnr > 6 ? statusGreen() : d.avgSnr > 0 ? statusYellow() : statusRed();
      svg += `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" opacity="0.6"/>`;
      svg += `<text x="${x}" y="${y-r-3}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${d.hops}h</text>`;
    });
    svg += `<text x="${w/2}" y="${h-5}" text-anchor="middle" font-size="10" fill="var(--text-muted)">Hops</text>`;
    svg += `<text x="10" y="${h/2}" text-anchor="middle" font-size="10" fill="var(--text-muted)" transform="rotate(-90,10,${h/2})">Avg SNR</text>`;
    svg += '</svg>';
    return svg;
  }

  function renderPerObserverReach(perObserverReach, obsId) {
    const data = perObserverReach[obsId];
    if (!data || !data.rings.length) return '<div class="text-muted">No path data for this observer</div>';
    let html = `<div class="reach-rings">`;
    data.rings.forEach(ring => {
      // #2043: with reach=shown the server sends a ring's first 8 nodes and
      // its size as nodeCount; an answer without nodeCount is whole.
      const total = ring.nodeCount != null ? ring.nodeCount : ring.nodes.length;
      const nodeLinks = ring.nodes.slice(0, 8).map(n => {
        const label = n.name ? `<a href="#/nodes/${encodeURIComponent(n.pubkey)}" class="analytics-link">${esc(n.name)}</a>` : `<span class="mono">${n.hop}</span>`;
        const detail = n.distRange ? ` <span class="text-muted">(${n.distRange})</span>` : '';
        return label + detail;
      }).join(', ');
      const shown = Math.min(ring.nodes.length, 8);
      const extra = total > shown ? ` <span class="text-muted">+${total - shown} more</span>` : '';
      html += `<div class="reach-ring">
        <div class="reach-hop">${ring.hops} hop${ring.hops > 1 ? 's' : ''}</div>
        <div class="reach-nodes">${nodeLinks}${extra}</div>
        <div class="reach-count">${total} node${total > 1 ? 's' : ''}</div>
      </div>`;
    });
    return html + '</div>';
  }

  function renderAllObserversReach(perObserverReach) {
    let html = '';
    for (const [obsId, data] of Object.entries(perObserverReach)) {
      html += `<h4 style="margin:12px 0 6px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> ${esc(data.observer_name)}</h4>`;
      html += renderPerObserverReach(perObserverReach, obsId);
    }
    return html || '<div class="text-muted">No data</div>';
  }

  function renderCrossObserver(nodes) {
    if (!nodes.length) return '<div class="text-muted">No nodes seen by multiple observers</div>';
    let html = `<table class="analytics-table">
      <thead><tr><th scope="col">Node</th><th scope="col">Observers</th><th scope="col">Hop Distances</th></tr></thead><tbody>`;
    nodes.forEach(n => {
      const name = n.name
        ? `<a href="#/nodes/${encodeURIComponent(n.pubkey)}" class="analytics-link">${esc(n.name)}</a>`
        : `<span class="mono">${n.hop}</span>`;
      const obsInfo = n.observers.map(o =>
        `${esc(o.observer_name)}: <strong>${o.minDist} hop${o.minDist > 1 ? 's' : ''}</strong> <span class="text-muted">(${o.count} pkts)</span>`
      ).join('<br>');
      html += `<tr><td>${name}</td><td>${n.observers.length}</td><td>${obsInfo}</td></tr>`;
    });
    return html + '</tbody></table>';
  }

  function renderBestPath(nodes) {
    if (!nodes.length) return '<div class="text-muted">No data</div>';
    // Group by distance for a cleaner view
    const byDist = {};
    nodes.forEach(n => {
      if (!byDist[n.minDist]) byDist[n.minDist] = [];
      byDist[n.minDist].push(n);
    });
    let html = '<div class="reach-rings">';
    Object.entries(byDist).sort((a, b) => +a[0] - +b[0]).forEach(([dist, nodes]) => {
      const nodeLinks = nodes.slice(0, 10).map(n => {
        const label = n.name
          ? `<a href="#/nodes/${encodeURIComponent(n.pubkey)}" class="analytics-link">${esc(n.name)}</a>`
          : `<span class="mono">${n.hop}</span>`;
        return label + ` <span class="text-muted">via ${esc(n.observer_name)}</span>`;
      }).join(', ');
      const extra = nodes.length > 10 ? ` <span class="text-muted">+${nodes.length - 10} more</span>` : '';
      html += `<div class="reach-ring">
        <div class="reach-hop">${dist} hop${+dist > 1 ? 's' : ''}</div>
        <div class="reach-nodes">${nodeLinks}${extra}</div>
        <div class="reach-count">${nodes.length} node${nodes.length > 1 ? 's' : ''}</div>
      </div>`;
    });
    return html + '</div>';
  }

  // ===================== CHANNELS =====================
  var _channelSortState = null;
  var _channelData = null;
  var _channelRenderGen = 0;
  var CHANNEL_SORT_KEY = 'meshcore-channel-sort';

  function loadChannelSort() {
    try {
      var s = localStorage.getItem(CHANNEL_SORT_KEY);
      if (s) { var p = JSON.parse(s); if (p.col && p.dir) return p; }
    } catch (e) {}
    return { col: 'lastActivity', dir: 'desc' };
  }

  // True when the user has explicitly chosen a sort (saved in localStorage).
  // Used by the grouped analytics view to decide whether to apply its own
  // default ("messages desc") instead of the global flat-list default.
  function hasSavedChannelSort() {
    try {
      var s = localStorage.getItem(CHANNEL_SORT_KEY);
      if (!s) return false;
      var p = JSON.parse(s);
      return !!(p && p.col && p.dir);
    } catch (e) { return false; }
  }

  function saveChannelSort(state) {
    try { localStorage.setItem(CHANNEL_SORT_KEY, JSON.stringify(state)); } catch (e) {}
  }

  function sortChannels(channels, col, dir) {
    var type = col === 'name' ? 'text' : col === 'hash' ? 'hash' : col === 'lastActivity' ? 'date' : 'number';
    return sortAnalyticsRows(channels, function(c) {
      if (col === 'hash') {
        var byte = channelHashByte(c.hash);
        return byte !== null ? byte : c.hash === '?' ? null : c.hash;
      }
      return col === 'name' ? c.displayName || c.name : c[col];
    }, type, dir);
  }

  function channelHashByte(hash) {
    if (typeof hash !== 'number' && !(typeof hash === 'string' && /^\d{1,3}$/.test(hash))) return null;
    var n = Number(hash);
    return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
  }

  function analyticsHashLabel(hash) {
    var n = channelHashByte(hash);
    return n === null ? '' : '0x' + n.toString(16).toUpperCase().padStart(2, '0');
  }

  function encryptedChannelLabel(hash) {
    var hex = analyticsHashLabel(hash);
    return 'Encrypted' + (hex ? ' (' + hex + ')' : '');
  }

  function channelRowHtml(c) {
    // displayNameHtml: app-controlled raw HTML (e.g. the encrypted
    // placeholder which carries a Phosphor sprite — set by
    // decorateAnalyticsChannels for unknown encrypted rows). Same pattern
    // as the section-header row: sprite-bearing labels must NOT be
    // HTML-escaped (#1657 class of bug). For any other input we still
    // go through esc() — never trust c.name / c.displayName as HTML.
    var nameHtml = c.displayNameHtml
      ? c.displayNameHtml
      : esc(c.displayName || c.name || 'Unknown');
    // Chat navigation uses a decoded channel name, never a one-byte hash.
    // An opaque bucket may mix several unknown channels, so browse the
    // channel list instead of guessing which conversation the row selects.
    var channelUrl = !c.encrypted && c.name ? '#/channels/' + encodeURIComponent(c.name) : '#/channels';
    return '<tr class="clickable-row" data-action="navigate" data-value="' + esc(channelUrl) + '" tabindex="0" role="row">' +
      '<td><strong>' + nameHtml + '</strong></td>' +
      '<td class="mono">' + esc(analyticsHashLabel(c.hash) || c.hash) + '</td>' +
      '<td>' + c.messages + '</td>' +
      '<td>' + c.senders + '</td>' +
      '<td>' + timeAgo(c.lastActivity) + '</td>' +
      '<td>' + (c.encrypted ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg>') + '</td>' +
    '</tr>';
  }

  // ── PSK-aware decoration ──────────────────────────────────────────────────
  // An encrypted hash bucket can contain unrelated channels, even when a
  // locally stored key has the same byte. Show only a possible key match
  // hint, never a named identity or a decrypted count. Pure function.
  function decorateAnalyticsChannels(channels, hashByteToKeyName, labels) {
    var keyMap = hashByteToKeyName || {};
    var lab = labels || {};
    var out = [];
    for (var i = 0; i < (channels || []).length; i++) {
      var c = channels[i];
      var copy = Object.assign({}, c);
      var hashNum = channelHashByte(c.hash);
      var rawName = String(c.name || '');
      if (c.encrypted) {
        var matches = hashNum !== null ? keyMap[hashNum] : null;
        if (typeof matches === 'string') matches = [matches];
        var hints = (Array.isArray(matches) ? matches : []).filter(function(name) {
          return typeof name === 'string' && name !== '';
        }).map(function(name) {
          if (Object.prototype.hasOwnProperty.call(lab, name) && lab[name]) return lab[name];
          return name.indexOf('psk:') === 0 ? 'Private Channel' : name;
        });
        copy.displayName = encryptedChannelLabel(c.hash);
        copy.group = hints.length ? 'mine' : 'encrypted';
        if (hints.length) {
          copy.displayName += ' — possible key' + (hints.length > 1 ? 's' : '') + ': ' + hints.join(', ');
        }
        // Only the lock sprite is trusted markup. Local labels, like the
        // API fields, remain escaped (see #1648/#1657).
        copy.displayNameHtml =
          '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> ' + esc(copy.displayName);
      } else {
        delete copy.displayNameHtml;
        copy.displayName = rawName || 'Unknown';
        copy.group = 'network';
      }
      out.push(copy);
    }
    return out;
  }

  // Build the (hash byte → possible key names) map from locally stored keys.
  // Multiple keys can share a byte; never overwrite one candidate with another.
  // Async because computeChannelHash uses subtle.digest. Returns {} if the
  // module or its keys are unavailable (graceful fallback).
  async function buildHashKeyMap() {
    if (typeof ChannelDecrypt === 'undefined' || !ChannelDecrypt.getStoredKeys) return {};
    var keys = ChannelDecrypt.getStoredKeys();
    var map = Object.create(null);
    var names = Object.keys(keys || {}).sort();
    for (var ni = 0; ni < names.length; ni++) {
      var name = names[ni];
      try {
        var bytes = ChannelDecrypt.hexToBytes(keys[name]);
        if (bytes.length !== 16) continue;
        var hb = await ChannelDecrypt.computeChannelHash(bytes);
        if (channelHashByte(hb) !== null) (map[hb] || (map[hb] = [])).push(name);
      } catch (e) { /* skip bad key */ }
    }
    return map;
  }

  function channelTbodyHtml(channels, col, dir, opts) {
    var sorted = sortChannels(channels, col, dir);
    var parts = [];
    if (opts && opts.grouped) {
      // Group by .group: mine → network → encrypted. Inside each group keep
      // the active sort (caller passes col/dir; for the integration we sort
      // by messages desc by default).
      var groups = { mine: [], network: [], encrypted: [] };
      for (var gi = 0; gi < sorted.length; gi++) {
        var g = sorted[gi].group || (sorted[gi].encrypted ? 'encrypted' : 'network');
        (groups[g] || (groups[g] = [])).push(sorted[gi]);
      }
      var sections = [
        { key: 'mine', label: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg> Possible matches to My Channels' },
        { key: 'network', label: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg> Network' },
        { key: 'encrypted', label: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> Encrypted' },
      ];
      for (var si = 0; si < sections.length; si++) {
        var rows = groups[sections[si].key] || [];
        if (!rows.length) continue;
        parts.push(
          '<tr class="ch-section-row"><td colspan="6" class="ch-section-header">' +
          // sections[].label is a hardcoded sprite-bearing string (no user
          // input) — must be inserted raw so the <svg> renders. esc() here
          // HTML-escaped the angle brackets and surfaced literal "<svg…>"
          // text in the table (#1657).
          sections[si].label + ' <span class="text-muted">(' + rows.length + ')</span>' +
          '</td></tr>'
        );
        for (var ri = 0; ri < rows.length; ri++) parts.push(channelRowHtml(rows[ri]));
      }
    } else {
      for (var i = 0; i < sorted.length; i++) parts.push(channelRowHtml(sorted[i]));
    }
    return parts.join('');
  }

  function channelSortArrow(col, activeCol, dir) {
    if (col !== activeCol) return '<span class="sort-arrow" aria-hidden="true">⇅</span>';
    return '<span class="sort-arrow" aria-hidden="true">' + (dir === 'asc' ? '↑' : '↓') + '</span>';
  }

  function channelTheadHtml(activeCol, dir) {
    var cols = [
      { key: 'name', label: 'Channel' },
      { key: 'hash', label: 'Hash' },
      { key: 'messages', label: 'Messages' },
      { key: 'senders', label: 'Unique Senders' },
      { key: 'lastActivity', label: 'Last Activity' },
      { key: 'encrypted', label: 'Decrypted' },
    ];
    var ths = '';
    for (var i = 0; i < cols.length; i++) {
      var c = cols[i];
      ths += '<th scope="col" class="sortable' + (c.key === activeCol ? ' sort-active' : '') + '" data-sort-col="' + c.key + '"' + analyticsSortAttrs(c.key, activeCol, dir) + '>' +
        c.label + channelSortArrow(c.key, activeCol, dir) + '</th>';
    }
    return '<thead><tr>' + ths + '</tr></thead>';
  }

  function updateChannelTable() {
    var tbody = document.getElementById('channelsTbody');
    var thead = document.querySelector('#channelsTable thead');
    if (!tbody || !_channelData) return;
    tbody.innerHTML = channelTbodyHtml(_channelData, _channelSortState.col, _channelSortState.dir, { grouped: true });
    if (thead) thead.querySelectorAll('th[data-sort-col]').forEach(function(th) {
      var active = th.dataset.sortCol === _channelSortState.col;
      th.classList.toggle('sort-active', active);
      th.setAttribute('aria-sort', active ? (_channelSortState.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      var arrow = th.querySelector('.sort-arrow');
      if (arrow) arrow.textContent = active ? (_channelSortState.dir === 'asc' ? '↑' : '↓') : '⇅';
    });
  }

  function renderChannels(el, ch) {
    // Decorate first so grouping/display name reflect locally-stored PSK keys.
    // buildHashKeyMap is async; render once with a sync best-effort empty map,
    // then upgrade once keys resolve. That keeps first paint fast and avoids
    // blocking on subtle.digest in environments where it's slow.
    var rawChannels = ch.channels || [];
    // Resolve the persisted sort first so the default-fallback below doesn't
    // shadow what the user previously chose. Default for the grouped view is
    // messages desc (matches the PR description); only used when nothing saved.
    if (!_channelSortState) {
      _channelSortState = hasSavedChannelSort()
        ? loadChannelSort()
        : { col: 'messages', dir: 'desc' };
    }
    var ranOnce = false;
    // Generation token: if renderChannels is called again before
    // buildHashKeyMap() resolves, the older promise must not clobber the
    // newer rawChannels / decoration with stale-key data.
    var myGen = ++_channelRenderGen;
    function applyDecorate(map) {
      if (myGen !== _channelRenderGen) return; // superseded
      var labels = (typeof ChannelDecrypt !== 'undefined' && ChannelDecrypt.getLabels)
        ? ChannelDecrypt.getLabels() : {};
      _channelData = decorateAnalyticsChannels(rawChannels, map, labels);
      if (ranOnce) updateChannelTable();
    }
    applyDecorate({});
    ranOnce = true;
    buildHashKeyMap().then(applyDecorate).catch(function () { /* graceful */ });

    var timelineHtml = renderChannelTimeline(ch.channelTimeline);
    var topSendersHtml = renderTopSenders(ch.topSenders);
    var histoHtml = ch.msgLengths.length ? histogram(ch.msgLengths, 20, '#8b5cf6').svg : '<div class="text-muted">No decrypted messages</div>';

    el.innerHTML =
      '<div class="analytics-card">' +
        '<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg> Channel Activity</h3>' +
        '<p class="text-muted">' + ch.activeChannels + ' channel identities / hash buckets, ' + ch.decryptable + ' decoded. Encrypted hash buckets may contain more than one channel.</p>' +
        '<table class="analytics-table" id="channelsTable">' +
          channelTheadHtml(_channelSortState.col, _channelSortState.dir) +
          '<tbody id="channelsTbody">' +
            channelTbodyHtml(_channelData, _channelSortState.col, _channelSortState.dir, { grouped: true }) +
          '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="analytics-row">' +
        '<div class="analytics-card flex-1">' +
          '<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chat-circle"/></svg> Messages / Hour by Channel</h3>' +
          timelineHtml +
        '</div>' +
        '<div class="analytics-card flex-1">' +
          '<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-megaphone"/></svg> Top Senders</h3>' +
          topSendersHtml +
        '</div>' +
      '</div>' +
      '<div class="analytics-card">' +
        '<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Message Length Distribution</h3>' +
        histoHtml +
      '</div>';

    // Attach sort handler via delegation on the table
    var table = document.getElementById('channelsTable');
    if (table) {
      attachSortKeyboard(table, 'th[data-sort-col]');
      table.addEventListener('click', function (e) {
        var th = e.target.closest('th[data-sort-col]');
        if (!th) return;
        var col = th.dataset.sortCol;
        _channelSortState = nextAnalyticsSort(_channelSortState, col, col === 'name' || col === 'hash' ? 'text' : 'number');
        saveChannelSort(_channelSortState);
        updateChannelTable();
      });
    }
  }

  var CHANNEL_TIMELINE_MAX_SERIES = 8;

  function renderChannelTimeline(data) {
    if (!data.length) return '<div class="text-muted">No data</div>';
    var hours = []; var hourSet = Object.create(null);
    var channelList = []; var channelLabels = Object.create(null);
    var lookup = Object.create(null);
    var channelVolume = Object.create(null);
    for (var i = 0; i < data.length; i++) {
      var d = data[i];
      if (!hourSet[d.hour]) { hourSet[d.hour] = 1; hours.push(d.hour); }
      // Same identity granularity as the channel table. Name-only keys
      // would merge distinct decoded identities or a named/unknown pair.
      // Older API responses without metadata continue to use their names.
      var key = JSON.stringify([d.hash != null ? String(d.hash) : null, !!d.encrypted, d.channel]);
      if (!Object.prototype.hasOwnProperty.call(channelLabels, key)) {
        var hashLabel = analyticsHashLabel(d.hash);
        channelLabels[key] = d.encrypted ? encryptedChannelLabel(d.hash)
          : String(d.channel || 'Unknown') + (hashLabel ? ' (' + hashLabel + ')' : '');
        channelList.push(key);
      }
      var cell = d.hour + '|' + key;
      lookup[cell] = (lookup[cell] || 0) + d.count;
      channelVolume[key] = (channelVolume[key] || 0) + d.count;
    }
    hours.sort();
    // Sort channels by total volume descending, cap to top N
    channelList.sort(function(a, b) { return channelVolume[b] - channelVolume[a]; });
    var hiddenCount = Math.max(0, channelList.length - CHANNEL_TIMELINE_MAX_SERIES);
    var visibleChannels = channelList.slice(0, CHANNEL_TIMELINE_MAX_SERIES);

    var maxCount = 1;
    for (var vi = 0; vi < visibleChannels.length; vi++) {
      for (var hi2 = 0; hi2 < hours.length; hi2++) {
        var c = lookup[hours[hi2] + '|' + visibleChannels[vi]] || 0;
        if (c > maxCount) maxCount = c;
      }
    }

    var colors = ['#ef4444','#22c55e','#3b82f6','#f59e0b','#8b5cf6','#ec4899','#14b8a6','#64748b'];
    var w = 600, h = 180, pad = 35;
    var xScale = (w - pad * 2) / Math.max(hours.length - 1, 1);
    var yScale = (h - pad * 2) / maxCount;
    var svg = '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:100%;max-height:180px" role="img" aria-label="Channel message activity over time"><title>Channel message activity over time</title>';
    for (var ci = 0; ci < visibleChannels.length; ci++) {
      var pts = [];
      for (var hi = 0; hi < hours.length; hi++) {
        var count = lookup[hours[hi] + '|' + visibleChannels[ci]] || 0;
        var x = pad + hi * xScale;
        var y = h - pad - count * yScale;
        pts.push(x + ',' + y);
      }
      svg += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + colors[ci % colors.length] + '" stroke-width="1.5" opacity="0.8"/>';
    }
    var step = Math.max(1, Math.floor(hours.length / 6));
    for (var li = 0; li < hours.length; li += step) {
      var lx = pad + li * xScale;
      svg += '<text x="' + lx + '" y="' + (h - pad + 14) + '" text-anchor="middle" font-size="9" fill="var(--text-muted)">' + hours[li].slice(11) + 'h</text>';
    }
    svg += '</svg>';
    var legendParts = [];
    for (var lci = 0; lci < visibleChannels.length; lci++) {
      legendParts.push('<span><span class="legend-dot" style="background:' + colors[lci % colors.length] + '"></span>' + esc(channelLabels[visibleChannels[lci]]) + '</span>');
    }
    if (hiddenCount > 0) {
      legendParts.push('<span class="text-muted">+' + hiddenCount + ' more</span>');
    }
    svg += '<div class="timeline-legend">' + legendParts.join('') + '</div>';
    return svg;
  }

  function renderTopSenders(senders) {
    if (!senders.length) return '<div class="text-muted">No decrypted messages</div>';
    const max = senders[0].count;
    let html = '<div class="repeater-list">';
    senders.slice(0, 10).forEach(s => {
      html += `<div class="repeater-row">
        <div class="repeater-name"><strong>${esc(s.name)}</strong></div>
        <div class="repeater-bar"><div class="hash-bar-track"><div class="hash-bar-fill" style="width:${(s.count/max*100).toFixed(0)}%;background:#8b5cf6"></div></div></div>
        <div class="repeater-count">${s.count} msgs</div>
      </div>`;
    });
    return html + '</div>';
  }

  // ===================== HASH SIZES (original) =====================
  function renderHashSizes(el, data) {
    // ?mbf= (#208), ?mbsort= and ?mbdir= (#226), ?obf= (#1788)
    const [mbFilter, mbSortCol, mbSortDir, obFilter] = restoreViewParams([HASHSTATS_MB_FILTER, HASHSTATS_MB_SORT, HASHSTATS_MB_DIR, HASHSTATS_OB_FILTER]);
    const mbSort = { col: mbSortCol, dir: mbSortCol === HASHSTATS_MB_SORT.dflt ? HASHSTATS_MB_DIR.dflt : mbSortDir };
    if (mbSort.dir !== mbSortDir) setViewParam(HASHSTATS_MB_DIR, mbSort.dir);   // no direction without a column
    const d = data.distribution;
    const total = data.total;
    const pct = (n) => total ? (n / total * 100).toFixed(1) : '0';
    const maxCount = Math.max(d[1] || 0, d[2] || 0, d[3] || 0, 1);
    // #1788: a server without the field shows no 1-byte list.
    const oneByte = Array.isArray(data.oneByteNodes) ? oneByteNodesView(data.oneByteNodes, data.multiByteCapability || [], obFilter) : null;
    // #1877: a redraw keeps an open "Still on 1-byte" list (and so the page
    // height); anchoring off for it, as on Hash Issues (#1587).
    const obKeep = oneByteListKeep(el);
    if (obKeep) pauseScrollAnchoring();

    el.innerHTML = `
      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3>Hash Size Distribution</h3>
          <p class="text-muted">${total.toLocaleString()} packets with path hops</p>
          <div class="hash-bars">
            ${[1, 2, 3].map(size => {
              const count = d[size] || 0;
              const width = Math.max((count / maxCount) * 100, count ? 2 : 0);
              const colors = { 1: '#ef4444', 2: '#22c55e', 3: '#3b82f6' };
              return `<div class="hash-bar-row">
              <div class="hash-bar-label"><strong>${size}-byte</strong> <span class="text-muted">(${size * 8}-bit, ${Math.pow(256, size).toLocaleString()} IDs)</span></div>
              <div class="hash-bar-track"><div class="hash-bar-fill" style="width:${width}%;background:${colors[size]}"></div></div>
              <div class="hash-bar-value">${count.toLocaleString()} <span class="text-muted">(${pct(count)}%)</span></div>
            </div>`;
            }).join('')}
          </div>
          ${data.distributionByRepeaters ? (() => {
            const dr = data.distributionByRepeaters;
            const totalRepeaters = (dr[1] || 0) + (dr[2] || 0) + (dr[3] || 0);
            const rpct = (n) => totalRepeaters ? (n / totalRepeaters * 100).toFixed(1) : '0';
            const maxRepeaters = Math.max(dr[1] || 0, dr[2] || 0, dr[3] || 0, 1);
            const colors = { 1: '#ef4444', 2: '#22c55e', 3: '#3b82f6' };
            return `<h4 style="margin:16px 0 4px">By Repeaters</h4>
              <p class="text-muted">${totalRepeaters.toLocaleString()} unique repeaters across the retained history</p>
              <div class="hash-bars">
                ${[1, 2, 3].map(size => {
                  const count = dr[size] || 0;
                  const width = Math.max((count / maxRepeaters) * 100, count ? 2 : 0);
                  return `<div class="hash-bar-row">
                  <div class="hash-bar-label"><strong>${size}-byte</strong></div>
                  <div class="hash-bar-track"><div class="hash-bar-fill" style="width:${width}%;background:${colors[size]};opacity:0.7"></div></div>
                  <div class="hash-bar-value">${count.toLocaleString()} <span class="text-muted">(${rpct(count)}%)</span></div>
                </div>`;
                }).join('')}
              </div>`;
          })() : ''}
        </div>
        <div class="analytics-card flex-1">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trend-up"/></svg> Hash Size Over Time</h3>
          ${renderHashTimeline(data.hourly)}
        </div>
      </div>

      ${renderMultiByteAdopters(data.multiByteNodes, data.multiByteCapability || [], mbFilter, mbSort)}
      ${oneByte ? oneByte.html : ''}

      <div class="analytics-row">
        <div class="analytics-card flex-1">
          <h3>Top Path Hops</h3>
        <table class="analytics-table">
          <thead><tr><th scope="col">Hop</th><th scope="col">Node</th><th scope="col">Bytes</th><th scope="col">Appearances</th></tr></thead>
          <tbody>
            ${data.topHops.map(h => {
              const link = h.pubkey ? `#/nodes/${encodeURIComponent(h.pubkey)}` : `#/packets?search=${h.hex}`;
              return `<tr class="clickable-row" data-action="navigate" data-value="${link}" tabindex="0" role="row">
              <td class="mono">${h.hex}</td>
              <td>${h.name ? `<strong>${esc(h.name)}</strong>` : '<span class="text-muted">unknown</span>'}</td>
              <td><span class="badge badge-hash-${h.size}">${h.size}-byte</span></td>
              <td>${h.count.toLocaleString()}</td>
            </tr>`;
            }).join('')}
          </tbody>
        </table>
        </div>
      </div>
    `;
    if (oneByte) oneByte.wire(el, obKeep);
  }

  // #1788 — "Still on 1-byte": the nodes whose own adverts show a 1-byte path
  // hash by the node badge's rule (the server's oneByteNodes), for whoever
  // plans a move to larger path hashes. The filter is the adopters list's
  // multi-byte evidence (multiByteCapability). The first ONE_BYTE_PREVIEW
  // rows are shown; the rest are built on the first "Show all" and then only
  // shown or hidden, so the button keeps focus. Returns { html, wire(root) }:
  // wire runs once the html is in the page.
  var ONE_BYTE_PREVIEW = 10;
  var ONE_BYTE_EVIDENCE = {
    confirmed: { label: 'Confirmed', icon: 'ph-check-circle', color: 'var(--success)' },
    suspected: { label: 'Suspected', icon: 'ph-warning', color: 'var(--warning)' },
    unknown: { label: 'Unknown', icon: 'ph-question', color: 'var(--text-muted)' },
  };
  function oneByteNodesView(nodes, caps, filter) {
    var capByPubkey = {};
    (caps || []).forEach(function (c) { if (c && c.pubkey) capByPubkey[c.pubkey] = c; });
    var rows = (nodes || []).map(function (n) {
      var cap = capByPubkey[n.pubkey];
      return {
        pubkey: String(n.pubkey || ''), name: String(n.name || ''), role: String(n.role || ''),
        count: Number(n.oneBytePackets) || 0, lastAdvert: n.lastAdvert || '',
        status: cap && ONE_BYTE_EVIDENCE.hasOwnProperty(cap.status) ? cap.status : 'unknown',
      };
    });
    var counts = { all: rows.length, confirmed: 0, suspected: 0, unknown: 0 };
    rows.forEach(function (r) { counts[r.status]++; });
    var current = HASHSTATS_OB_FILTER.allowed.indexOf(filter) >= 0 ? filter : HASHSTATS_OB_FILTER.dflt;

    function evidenceHtml(status) {
      var e = ONE_BYTE_EVIDENCE[status];
      return '<span style="color:' + e.color + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + e.icon + '"/></svg> ' + e.label + '</span>';
    }
    function rowHtml(r) {
      var roleColor = (window.ROLE_COLORS || {})[r.role];
      var roleStyle = roleColor && window.aaBadgeStyle ? ' style="' + window.aaBadgeStyle(roleColor) + '"' : '';
      var role = esc(r.role || 'unknown');
      // On a phone the Role column is left out and the role stands small
      // under the name (style.css, #oneByteTable); the copy is aria-hidden
      // so a screen reader reads the role once, from the column.
      return '<tr class="clickable-row" data-action="navigate" data-value="#/nodes/' + encodeURIComponent(r.pubkey) + '" tabindex="0" role="row">' +
        '<td class="one-byte-name"><strong>' + esc(r.name || r.pubkey.slice(0, 8)) + '</strong>' +
          '<span class="badge one-byte-role-inline"' + roleStyle + ' aria-hidden="true">' + role + '</span></td>' +
        '<td class="one-byte-role-col"><span class="badge"' + roleStyle + '>' + role + '</span></td>' +
        '<td>' + evidenceHtml(r.status) + '</td>' +
        '<td>' + r.count.toLocaleString() + '</td>' +
        '<td>' + (r.lastAdvert ? timeAgo(r.lastAdvert) : '—') + '</td>' +
      '</tr>';
    }
    function shown() {
      return current === 'all' ? rows : rows.filter(function (r) { return r.status === current; });
    }
    function tableHtml() {
      var list = shown();
      if (!list.length) return '<div class="text-muted" style="padding:16px">No nodes match this filter.</div>';
      var rest = list.length > ONE_BYTE_PREVIEW;
      // The scroll wrapper renderTab adds after a render is part of the
      // markup here, so a filter click's redraw keeps it.
      return '<div class="analytics-table-scroll"><table class="analytics-table" id="oneByteTable" style="margin-top:12px">' +
          '<thead><tr><th scope="col">Node</th><th scope="col" class="one-byte-role-col">Role</th><th scope="col">Multi-byte evidence</th>' +
          '<th scope="col">1-byte adverts</th><th scope="col">Last advert</th></tr></thead>' +
          '<tbody>' + list.slice(0, ONE_BYTE_PREVIEW).map(rowHtml).join('') + '</tbody>' +
          (rest ? '<tbody id="oneByteMore" hidden></tbody>' : '') +
        '</table></div>' +
        (rest ? '<div class="collision-more-bar"><span class="text-muted" id="oneByteCount">' + ONE_BYTE_PREVIEW + ' of ' + list.length.toLocaleString() + '</span>' +
          '<button type="button" class="btn-secondary one-byte-show-all" aria-expanded="false" aria-controls="oneByteMore">Show all ' + list.length.toLocaleString() + '</button></div>' : '');
    }
    function btnHtml(f) {
      var e = ONE_BYTE_EVIDENCE[f];
      return '<button type="button" class="tab-btn' + (f === current ? ' active' : '') + '" data-ob-filter="' + f + '" aria-pressed="' + (f === current) + '">' +
        (e ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + e.icon + '"/></svg> ' + e.label : 'All') + ' (' + counts[f] + ')</button>';
    }

    var body = rows.length
      ? '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:8px" id="oneByteFilters">' + HASHSTATS_OB_FILTER.allowed.map(btnHtml).join('') + '</div>' +
        '<div id="oneByteTableWrap">' + tableHtml() + '</div>'
      : '<div class="text-muted" style="padding:16px">No node is known to send with a 1-byte path hash.</div>';
    var html = '<div class="analytics-row"><div class="analytics-card flex-1" id="oneByteSection">' +
      '<h3 style="margin:0">Still on 1-byte</h3>' +
      '<p class="text-muted" style="margin:4px 0 0;font-size:0.8em">Nodes whose own adverts carry a 1-byte path hash, the width shown on their node badge. ' +
      'The node page recommends a 2- or 3-byte path hash; this list shows which nodes that recommendation concerns, for example when planning a change across a mesh. ' +
      'A node whose width is unknown is not listed. <strong>Multi-byte evidence</strong> is the same as in the adopters list above. ' +
      '<strong>1-byte adverts</strong> counts the node\'s own adverts in the selected time window.</p>' +
      body + '</div></div>';

    // The rest rows of the current filter are built on the first expand.
    // Returns the wired "Show all" control ({ btn, setExpanded }), or null.
    function wireShowAll(section) {
      var btn = section.querySelector('.one-byte-show-all');
      var more = section.querySelector('#oneByteMore');
      var count = section.querySelector('#oneByteCount');
      if (!btn || !more || !count) return null;
      var list = shown();
      function setExpanded(expand) {
        if (expand && !more.childElementCount) more.innerHTML = list.slice(ONE_BYTE_PREVIEW).map(rowHtml).join('');
        more.hidden = !expand;
        btn.setAttribute('aria-expanded', String(expand));
        btn.textContent = expand ? 'Show fewer' : 'Show all ' + list.length.toLocaleString();
        count.textContent = (expand ? list.length.toLocaleString() : ONE_BYTE_PREVIEW) + ' of ' + list.length.toLocaleString();
      }
      btn.addEventListener('click', function () {
        var expand = btn.getAttribute('aria-expanded') !== 'true';
        setExpanded(expand);
        if (!expand && btn.scrollIntoView) btn.scrollIntoView({ block: 'nearest' });
      });
      return { btn: btn, setExpanded: setExpanded };
    }
    // keep (oneByteListKeep): a redraw of the tab with the same filter
    // opens the list again and puts the focus back on its button (#1877).
    // A filter click (below) and another tab start folded, as before.
    function wire(root, keep) {
      var section = root.querySelector('#oneByteSection');
      if (!section) return;
      var showAll = wireShowAll(section);
      if (showAll && keep && keep.filter === current) {
        if (keep.expanded) showAll.setExpanded(true);
        if (keep.focused) showAll.btn.focus({ preventScroll: true });
      }
      var filters = section.querySelector('#oneByteFilters');
      if (!filters) return;
      filters.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-ob-filter]');
        if (!btn || btn.dataset.obFilter === current) return;
        current = btn.dataset.obFilter;
        filters.querySelectorAll('[data-ob-filter]').forEach(function (b) {
          var on = b.dataset.obFilter === current;
          b.classList.toggle('active', on);
          b.setAttribute('aria-pressed', String(on));
        });
        section.querySelector('#oneByteTableWrap').innerHTML = tableHtml();
        wireShowAll(section);
        setViewParam(HASHSTATS_OB_FILTER, current);
      });
    }
    return { html: html, wire: wire };
  }

  // #226 — the value an adopter row sorts by in a column: a lower-case string
  // for Node and Role, a number otherwise. Last Seen is the timestamp (NaN when
  // missing or unparseable), not the "5m ago" text the cell shows.
  var MB_STATUS_WEIGHT = { confirmed: 0, suspected: 1, unknown: 2 };
  function mbAdopterSortValue(r, col) {
    switch (col) {
      case 'name': return String(r.name || '').toLowerCase();
      case 'role': return String(r.role || 'unknown').toLowerCase();
      case 'status': return Object.prototype.hasOwnProperty.call(MB_STATUS_WEIGHT, r.status) ? MB_STATUS_WEIGHT[r.status] : MB_STATUS_WEIGHT.unknown;
      case 'hashSize': return r.hashSize;
      case 'packets': return r.packets;
      case 'lastSeen': return r.lastSeen ? Date.parse(r.lastSeen) : NaN;
    }
    return 0;
  }

  // The rows in sort order; without a known column, as given. A missing value
  // (NaN) is last in both directions, and ties keep the given order.
  function sortMbAdopterRows(rows, sort) {
    var col = sort && sort.col;
    if (col === HASHSTATS_MB_SORT.dflt || HASHSTATS_MB_SORT.allowed.indexOf(col) < 0) return rows;
    return sortAnalyticsRows(rows, function(r) { return mbAdopterSortValue(r, col); }, col === 'name' || col === 'role' ? 'text' : 'number', sort.dir);
  }

  // Clicking the sorted column flips its direction; another column starts
  // text ascending and numeric/time descending.
  function nextMbSort(sort, col) {
    return nextAnalyticsSort(sort, col, col === 'name' || col === 'role' || col === 'status' ? 'text' : 'number');
  }

  // filter: the initially selected filter (All when missing or unknown).
  // sort: the initial { col, dir } (the server's order when missing or unknown).
  function renderMultiByteAdopters(nodes, caps, filter, sort) {
    var initialFilter = HASHSTATS_MB_FILTER.allowed.indexOf(filter) >= 0 ? filter : HASHSTATS_MB_FILTER.dflt;
    var initialSort = sort && HASHSTATS_MB_SORT.allowed.indexOf(sort.col) >= 0
      ? { col: sort.col, dir: sort.dir === 'desc' ? 'desc' : 'asc' }
      : { col: HASHSTATS_MB_SORT.dflt, dir: HASHSTATS_MB_DIR.dflt };
    var mbBtnClass = function (f) { return f === initialFilter ? 'tab-btn active' : 'tab-btn'; };
    // Merge capability status into adopter nodes
    var capByPubkey = {};
    (caps || []).forEach(function(c) { capByPubkey[c.pubkey] = c; });

    var statusIcon = { confirmed: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg>', suspected: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>', unknown: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg>' };
    var statusLabel = { confirmed: 'Confirmed', suspected: 'Suspected', unknown: 'Unknown' };
    var statusColor = { confirmed: 'var(--success, #22c55e)', suspected: 'var(--warning, #eab308)', unknown: 'var(--text-muted, #888)' };

    // Build merged rows: each adopter node gets a capability status
    var rows = (nodes || []).map(function(n) {
      var cap = capByPubkey[n.pubkey] || {};
      return {
        name: n.name, pubkey: n.pubkey || '', role: n.role || '',
        hashSize: n.hashSize, packets: n.packets, lastSeen: n.lastSeen,
        status: cap.status || 'unknown', evidence: cap.evidence || ''
      };
    });

    // Count statuses
    var counts = { confirmed: 0, suspected: 0, unknown: 0 };
    rows.forEach(function(r) { counts[r.status] = (counts[r.status] || 0) + 1; });

    var sortCols = [
      { key: 'name', label: 'Node' }, { key: 'role', label: 'Role' }, { key: 'status', label: 'Status' },
      { key: 'hashSize', label: 'Hash Size' }, { key: 'packets', label: 'Adverts' }, { key: 'lastSeen', label: 'Last Seen' },
    ];
    // The keys are the fixed ones above, never a value from the URL.
    function theadHtml(sort) {
      return '<thead><tr>' + sortCols.map(function (c) {
        var active = c.key === sort.col;
        return '<th scope="col" class="sortable' + (active ? ' sort-active' : '') + '" data-sort="' + c.key + '"' +
          analyticsSortAttrs(c.key, sort.col, sort.dir) + '>' +
          c.label + channelSortArrow(c.key, sort.col, sort.dir) + '</th>';
      }).join('') + '</tr></thead>';
    }

    function buildTableContent(rows, filter, sort) {
      var filtered = sortMbAdopterRows(filter === 'all' ? rows : rows.filter(function(r) { return r.status === filter; }), sort);
      // #1872: the scroll wrapper is part of the markup, so a filter or sort
      // click's redraw keeps the table inside it (as #oneByteTable).
      return (filtered.length ? '<div class="analytics-table-scroll"><table class="analytics-table" id="mbAdoptersTable" style="margin-top:12px">' +
          theadHtml(sort) +
          '<tbody>' +
            filtered.map(function(r) {
              var roleColor = (window.ROLE_COLORS || {})[r.role] || '#6b7280';
              return '<tr class="clickable-row" data-action="navigate" data-value="#/nodes/' + encodeURIComponent(r.pubkey) + '" tabindex="0" role="row">' +
                '<td><strong>' + esc(r.name) + '</strong></td>' +
                '<td><span class="badge" style="' + (window.aaBadgeStyle ? window.aaBadgeStyle(roleColor) : 'background:' + roleColor + ';color:#fff') + '">' + esc(r.role || 'unknown') + '</span></td>' +
                '<td><span style="color:' + (statusColor[r.status] || statusColor.unknown) + '">' +
                  (statusIcon[r.status] || '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg>') + ' ' + (statusLabel[r.status] || 'Unknown') + '</span></td>' +
                '<td><span class="badge badge-hash-' + r.hashSize + '">' + r.hashSize + '-byte</span></td>' +
                '<td>' + r.packets + '</td>' +
                '<td>' + (r.lastSeen ? timeAgo(r.lastSeen) : '—') + '</td>' +
              '</tr>';
            }).join('') +
          '</tbody>' +
        '</table></div>' : '<div class="text-muted" style="padding:16px">No adopters match this filter.</div>');
    }

    if (!rows.length) return '<div class="analytics-row"><div class="analytics-card flex-1">' +
      '<h3>Multi-Byte Hash Adopters</h3>' +
      '<div class="text-muted" style="padding:16px">No multi-byte adopters found</div></div></div>';

    var html = '<div class="analytics-row"><div class="analytics-card flex-1" id="mbAdoptersSection">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">' +
        '<div>' +
          '<h3 style="margin:0">Multi-Byte Hash Adopters</h3>' +
          '<p class="text-muted" style="margin:4px 0 0;font-size:0.8em">Nodes advertising with 2+ byte hash paths across the retained history. ' +
          '<strong>Confirmed</strong> = seen advertising with multi-byte hash. ' +
          '<strong>Suspected</strong> = prefix appeared in a multi-byte path. ' +
          '<strong>Unknown</strong> = no multi-byte evidence yet.</p>' +
        '</div>' +
        '<div style="display:flex;gap:4px;flex-wrap:wrap" id="mbCapFilters">' +
          '<button class="' + mbBtnClass('all') + '" data-mb-filter="all">All (' + rows.length + ')</button>' +
          '<button class="' + mbBtnClass('confirmed') + '" data-mb-filter="confirmed" style="--filter-color:var(--success, #22c55e)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Confirmed (' + counts.confirmed + ')</button>' +
          '<button class="' + mbBtnClass('suspected') + '" data-mb-filter="suspected" style="--filter-color:var(--warning, #eab308)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Suspected (' + counts.suspected + ')</button>' +
          '<button class="' + mbBtnClass('unknown') + '" data-mb-filter="unknown" style="--filter-color:var(--text-muted, #888)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> Unknown (' + counts.unknown + ')</button>' +
        '</div>' +
      '</div>' +
      '<div id="mbAdoptersTableWrap">' + buildTableContent(rows, initialFilter, initialSort) + '</div>' +
    '</div></div>';

    // Use setTimeout for event delegation on the stable section container
    setTimeout(function() {
      var section = document.getElementById('mbAdoptersSection');
      if (!section) return;
      var currentFilter = initialFilter;
      var currentSort = initialSort;
      attachSortKeyboard(section, 'th[data-sort]');

      section.addEventListener('click', function handler(e) {
        var btn = e.target.closest('[data-mb-filter]');
        if (btn) {
          currentFilter = btn.dataset.mbFilter;
          // Update active state on buttons (no DOM replacement needed)
          var buttons = section.querySelectorAll('[data-mb-filter]');
          buttons.forEach(function(b) { b.classList.toggle('active', b.dataset.mbFilter === currentFilter); });
          // Replace only the table content, not the whole section
          var wrap = section.querySelector('#mbAdoptersTableWrap');
          if (wrap) wrap.innerHTML = buildTableContent(rows, currentFilter, currentSort);
          setViewParam(HASHSTATS_MB_FILTER, currentFilter);
          return;
        }
        // #226: a header click re-renders the table (the same path as a
        // filter click) in the new order, so the sort survives the next
        // filter click and the header shows it.
        var th = e.target.closest('[data-sort]');
        if (th) {
          var col = th.dataset.sort;
          if (col === HASHSTATS_MB_SORT.dflt || HASHSTATS_MB_SORT.allowed.indexOf(col) < 0) return;
          currentSort = nextMbSort(currentSort, col);
          var focused = document.activeElement === th;
          var sortWrap = section.querySelector('#mbAdoptersTableWrap');
          if (sortWrap) sortWrap.innerHTML = buildTableContent(rows, currentFilter, currentSort);
          restoreSortFocus(section, 'th[data-sort="' + col + '"]', focused);
          _writeViewParams([HASHSTATS_MB_SORT, HASHSTATS_MB_DIR], [currentSort.col, currentSort.dir]);
        }
      });
    }, 100);

    return html;
  }

  // Legacy alias for tests — delegates to renderMultiByteAdopters with empty nodes
  function renderMultiByteCapability(caps) {
    if (!caps.length) return '';
    // Convert caps to adopter-style rows for backward compat
    var fakeNodes = caps.map(function(c) {
      return { name: c.name, pubkey: c.pubkey, role: c.role, hashSize: c.maxHashSize, packets: 0, lastSeen: c.lastSeen };
    });
    return renderMultiByteAdopters(fakeNodes, caps);
  }

  async function renderCollisionTab(el, data, collisionData) {
    const keep = collisionListKeep(el);
    if (keep) pauseScrollAnchoring();
    el.innerHTML = `
      <nav id="hashIssuesToc" style="display:flex;gap:12px;margin-bottom:12px;font-size:13px;flex-wrap:wrap">
        <a data-hash-section="inconsistentHashSection" href="#/analytics?tab=collisions&section=inconsistentHashSection" style="color:var(--link-color)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Inconsistent Sizes</a>
        <span style="color:var(--border)">|</span>
        <a data-hash-section="hashMatrixSection" href="#/analytics?tab=collisions&section=hashMatrixSection" style="color:var(--link-color)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-list-numbers"/></svg> Hash Matrix</a>
        <span style="color:var(--border)">|</span>
        <a data-hash-section="collisionRiskSection" href="#/analytics?tab=collisions&section=collisionRiskSection" style="color:var(--link-color)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-bomb"/></svg> Collision Risk</a>
        <span style="color:var(--border)">|</span>
        <a href="#/analytics?tab=prefix-tool" style="color:var(--link-color)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Check a prefix →</a>
      </nav>
      <p class="text-muted" style="margin:0 0 12px;font-size:0.78em">Collisions <strong>actually observed in packet traffic</strong> — among <strong>repeaters</strong>; the Collision Risk section says which repeaters each byte size counts. For <em>theoretical</em> address conflicts that <em>would</em> occur if all repeaters used a given hash size, see the <a href="#/analytics?tab=prefix-tool" style="color:var(--link-color)">Prefix Tool</a> tab.</p>

      <div class="analytics-card" id="inconsistentHashSection">
        <div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Inconsistent Hash Sizes</h3><a data-hash-section="" href="#/analytics?tab=collisions" style="font-size:11px;color:var(--text-muted)">↑ top</a></div>
        <p class="text-muted" style="margin:4px 0 8px;font-size:0.8em">Repeaters and room servers sending adverts with varying hash sizes in the last 7 days. Originally caused by a <a href="https://github.com/meshcore-dev/MeshCore/commit/fcfdc5f" target="_blank" style="color:var(--link-color)">firmware bug</a> where automatic adverts ignored the configured multibyte path setting, fixed in <a href="https://github.com/meshcore-dev/MeshCore/releases/tag/repeater-v1.14.1" target="_blank" style="color:var(--link-color)">repeater v1.14.1</a>. Companion nodes are excluded.</p>
        <div id="inconsistentHashList"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading…</div></div>
      </div>

      <div class="analytics-card" id="hashMatrixSection">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h3 style="margin:0" id="hashMatrixTitle"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-list-numbers"/></svg> Hash Usage Matrix</h3>
          <a data-hash-section="" href="#/analytics?tab=collisions" style="font-size:11px;color:var(--text-muted)">↑ top</a>
        </div>
        <div style="display:flex;align-items:center;gap:16px;margin:8px 0">
          <div class="hash-byte-selector" id="hashByteSelector" style="display:flex;gap:4px">
            <button class="hash-byte-btn active" data-bytes="1">1-Byte</button>
            <button class="hash-byte-btn" data-bytes="2">2-Byte</button>
            <button class="hash-byte-btn" data-bytes="3">3-Byte</button>
          </div>
          <p class="text-muted" id="hashMatrixDesc" style="margin:0;font-size:0.8em">Click a cell to see which nodes share that prefix.</p>
        </div>
        <div id="hashMatrix"></div>
      </div>

      <div class="analytics-card" id="collisionRiskSection">
        <div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0" id="collisionRiskTitle"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-bomb"/></svg> Collision Risk</h3><a data-hash-section="" href="#/analytics?tab=collisions" style="font-size:11px;color:var(--text-muted)">↑ top</a></div>
        <p class="text-muted" id="collisionRiskDesc" style="margin:4px 0 8px;font-size:0.8em"></p>
        <div id="collisionList"><div class="text-muted" style="padding:8px">Loading…</div></div>
      </div>
    `;
    // Use pre-computed collision data from server (no more /nodes?limit=2000 fetch)
    const cData = collisionData || { inconsistent_nodes: [], by_size: {} };
    const inconsistent = cData.inconsistent_nodes || [];
    const ihEl = document.getElementById('inconsistentHashList');
    if (ihEl) {
      if (!inconsistent.length) {
        ihEl.innerHTML = '<div class="text-muted" style="padding:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No inconsistencies detected — all nodes are reporting consistent hash sizes.</div>';
      } else {
        ihEl.innerHTML = `<table class="analytics-table" style="background:var(--card-bg);border:1px solid var(--border);border-radius:8px;overflow:hidden">
          <thead><tr><th scope="col">Node</th><th scope="col">Role</th><th scope="col">Current Hash</th><th scope="col">Sizes Seen</th></tr></thead>
          <tbody>${inconsistent.map((n, i) => {
            const roleColor = window.ROLE_COLORS?.[n.role] || '#6b7280';
            const prefix = n.hash_size ? n.public_key.slice(0, n.hash_size * 2).toUpperCase() : '?';
            const sizeBadges = (Array.isArray(n.hash_sizes_seen) ? n.hash_sizes_seen : []).map(s => {
              const c = s >= 3 ? '#16a34a' : s === 2 ? '#86efac' : '#f97316';
              const fg = s === 2 ? '#064e3b' : '#fff';
              return '<span class="badge" style="background:' + c + ';color:' + fg + ';font-size:10px;font-family:var(--mono)">' + s + 'B</span>';
            }).join(' ');
            const stripe = i % 2 === 1 ? 'background:var(--row-stripe)' : '';
            return `<tr style="${stripe}">
              <td><a href="#/nodes/${encodeURIComponent(n.public_key)}?section=node-packets" style="font-weight:600;color:var(--link-color)">${esc(n.name || n.public_key.slice(0, 12))}</a></td>
              <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(roleColor)) || ('background:'+roleColor+';color:#fff')}">${n.role}</span></td>
              <td><code style="font-family:var(--mono);font-weight:700">${prefix}</code> <span class="text-muted">(${n.hash_size || '?'}B)</span></td>
              <td>${sizeBadges}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
        <p class="text-muted" style="margin:8px 0 0;font-size:0.8em">${inconsistent.length} node${inconsistent.length > 1 ? 's' : ''} affected. Click a node name to see which adverts have different hash sizes.</p>`;
      }
    }

    // Repeaters and routing nodes no longer needed — collision data is server-computed

    // #1914: keep both the bookmark and the section links on this byte size.
    // Deliberately not part of the rendering path, and called last:
    // history.replaceState can throw (Safari throttles it, and it is
    // unavailable on an opaque origin), and a URL-sync failure must not take
    // the whole tab down with it — the views have already rendered by then.
    function syncHashUrl(bytes) {
      if (!window.URLState) return;
      const newHash = URLState.updateHashParams({ bytes }, location.hash);
      if (newHash !== location.hash) history.replaceState(null, '', newHash);
      el.querySelectorAll('[data-hash-section]').forEach(link => {
        link.href = URLState.updateHashParams({ section: link.dataset.hashSection }, newHash);
      });
    }

    function refreshHashViews(bytes, keepList) {
      hideMatrixTip();
      // Update selector button states
      document.querySelectorAll('.hash-byte-btn').forEach(b => {
        b.classList.toggle('active', Number(b.dataset.bytes) === bytes);
      });
      // Update titles and description
      const matrixTitle = document.getElementById('hashMatrixTitle');
      const matrixDesc = document.getElementById('hashMatrixDesc');
      const riskTitle = document.getElementById('collisionRiskTitle');
      if (matrixTitle) matrixTitle.innerHTML = bytes === 3 ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-list-numbers"/></svg> Hash Usage Matrix' : `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-list-numbers"/></svg> ${bytes}-Byte Hash Usage Matrix`;
      if (riskTitle) riskTitle.innerHTML = `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-bomb"/></svg> ${bytes}-Byte Collision Risk`;
      const riskDesc = document.getElementById('collisionRiskDesc');
      if (riskDesc) riskDesc.textContent = collisionScopeText(bytes);
      if (matrixDesc) {
        if (bytes === 1) matrixDesc.textContent = 'Cells include the first byte of all repeaters — including those using 2- or 3-byte prefixes — so this reflects real conflicts in the 1-byte hash space. Click a cell to see the nodes.';
        else if (bytes === 2) matrixDesc.textContent = 'Each cell = first-byte group of the repeaters set to 2- or 3-byte paths. Color shows worst 2-byte collision within. Click a cell to see the breakdown.';
        else matrixDesc.textContent = '3-byte prefix space is too large to visualize as a matrix — collision table is shown below.';
      }
      renderHashMatrixFromServer(cData.by_size[String(bytes)], bytes);
      // Show collision risk section for all byte sizes
      const riskCard = document.getElementById('collisionRiskSection');
      if (riskCard) riskCard.style.display = '';
      renderCollisionsFromServer(cData.by_size[String(bytes)], bytes, keepList);
      syncHashUrl(bytes);
    }

    // The cards are replaced on every byte-size switch. Delegate once to
    // the stable matrix container, rather than relying on inline handlers
    // (blocked by CSP) or adding new listeners on each refresh.
    el.querySelector('#hashMatrix')?.addEventListener('click', e => {
      if (!e.target.closest('button[aria-controls="collisionRiskSection"]')) return;
      el.querySelector('#collisionRiskSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    // Wire up selector
    document.getElementById('hashByteSelector')?.querySelectorAll('.hash-byte-btn').forEach(btn => {
      btn.addEventListener('click', () => refreshHashViews(Number(btn.dataset.bytes)));
    });

    // Read on every render so tab, filter and theme refreshes retain the view.
    const urlBytes = new URLSearchParams(location.hash.split('?')[1] || '').get('bytes');
    refreshHashViews(['1', '2', '3'].includes(urlBytes) ? Number(urlBytes) : 1, keep);
  }

  // #1587: a redraw leaves the list as tall as it was, but it removes the
  // node the browser's scroll anchoring holds on to; a layout read while the
  // tab is rebuilt picks a new one, and the next frame moved the page to
  // keep that one in place (238 px down at 1280x800, measured). Anchoring is
  // off on the page for the redraw and back on two frames later. (On a
  // phone the column resizer's nowrap measure also shortened the page for a
  // moment; style.css keeps those cells wrapping.)
  function pauseScrollAnchoring() {
    const root = document.documentElement;
    if (root.style.overflowAnchor === 'none') return;
    root.style.overflowAnchor = 'none';
    requestAnimationFrame(() => requestAnimationFrame(() => { root.style.overflowAnchor = ''; }));
  }

  // #1877: as the Collision Risk list below (#1587), the Hash Stats tab is
  // drawn again on theme-refresh (once on most cold loads, on every theme
  // or distance-unit change). What the "Still on 1-byte" list's "Show all"
  // had before the redraw: the filter it listed, whether it was open and
  // whether it had the keyboard focus. Null on another tab.
  function oneByteListKeep(root) {
    const btn = root.querySelector('#oneByteSection .one-byte-show-all');
    if (!btn) return null;
    const on = root.querySelector('#oneByteFilters [aria-pressed="true"]');
    return {
      filter: on ? on.dataset.obFilter : null,
      expanded: btn.getAttribute('aria-expanded') === 'true',
      focused: document.activeElement === btn,
    };
  }

  // #1878: Foreign Traffic, Wardriving and Areas fold each list to its top
  // rows behind a "Show all N" button, and draw the whole tab again at their
  // 60 s refresh and on theme-refresh, which folded a list while it was
  // read. What such a redraw gives back, read from the page just before it
  // is replaced: per list container (by id) whether its list was open
  // (data-list-open, which wireTopNToggle and the Areas sections keep, also
  // through an answer too short for the button), its sort (the header with
  // aria-sort, Areas) and the control in it that had the keyboard focus.
  // Null when none of the lists is on the page. Leaving the tab, another
  // window or another filter draw the tab without it: folded, as before.
  // A Wardriving Session is found again by its sender and start: an ongoing
  // session's end (data-wd-until) moves on with each refresh, its start
  // does not, and two sessions of one sender start at different times.
  var KEPT_FOCUS_ATTRS = ['data-sort-col', 'data-wd-sender', 'data-wd-since'];
  function topNListKeep(root, ids, toggleSel) {
    var active = document.activeElement;
    var keep = null;
    ids.forEach(function (id) {
      var c = root.querySelector('#' + id);
      if (!c) return;
      var th = c.querySelector('th[data-sort-col][aria-sort="ascending"], th[data-sort-col][aria-sort="descending"]');
      (keep = keep || {})[id] = {
        expanded: c.dataset.listOpen === 'true',
        sort: th ? { col: th.dataset.sortCol, dir: th.getAttribute('aria-sort') === 'ascending' ? 'asc' : 'desc' } : null,
        focus: active && c.contains(active) ? listFocusKey(active, toggleSel) : null,
      };
    });
    return keep;
  }
  // The focused control as a redraw can find it again: the list's toggle,
  // or by the attributes that name it (a sort header, a sender).
  function listFocusKey(node, toggleSel) {
    if (node.matches && node.matches(toggleSel)) return { toggle: true };
    var attrs = keptAttrs(node);
    return attrs ? { attrs: attrs } : null;
  }
  // The KEPT_FOCUS_ATTRS node has, or null.
  function keptAttrs(node) {
    var attrs = null;
    KEPT_FOCUS_ATTRS.forEach(function (a) {
      if (node.hasAttribute && node.hasAttribute(a)) (attrs = attrs || {})[a] = node.getAttribute(a);
    });
    return attrs;
  }
  // The first control in container with exactly these KEPT_FOCUS_ATTRS.
  function findByKeptAttrs(container, attrs) {
    var first = Object.keys(attrs)[0];
    var all = container.querySelectorAll('[' + first + ']');
    for (var i = 0; i < all.length; i++) {
      var node = all[i];
      if (KEPT_FOCUS_ATTRS.every(function (a) { return node.getAttribute(a) === (attrs[a] == null ? null : attrs[a]); })) return node;
    }
    return null;
  }
  // Puts kept focus back in a redrawn list: on the same control or, when
  // the new answer no longer has it (too few rows for "Show all", a sender
  // gone), on the list itself rather than on <body>, as #1598 does.
  function restoreListFocus(container, focus, toggleSel) {
    if (!focus) return;
    var target = focus.toggle ? container.querySelector(toggleSel) : findByKeptAttrs(container, focus.attrs);
    if (target) { target.focus({ preventScroll: true }); return; }
    container.setAttribute('tabindex', '-1');
    container.focus();
  }
  // #1878: one "Show all N / Show fewer" list of Foreign Traffic or
  // Wardriving. A click draws the container again with renderFn(expanded),
  // wires the new button and gives it the focus (the old button is gone).
  // afterRender(container) runs after each draw, the first one included,
  // for DOM the HTML string cannot carry. kept (topNListKeep()[id]): the
  // container was drawn with renderFn(kept.expanded); the focus goes back.
  function wireTopNToggle(containerId, toggleSel, renderFn, afterRender, kept) {
    var expanded = !!(kept && kept.expanded);
    function attach(focusToggle) {
      var container = document.getElementById(containerId);
      if (!container) return null;
      container.dataset.listOpen = String(expanded);
      if (afterRender) afterRender(container);
      var btn = container.querySelector(toggleSel);
      if (btn) {
        btn.addEventListener('click', function () {
          expanded = !expanded;
          container.innerHTML = renderFn(expanded);
          attach(true);
        });
        if (focusToggle) btn.focus({ preventScroll: true });
      }
      return container;
    }
    var container = attach(false);
    if (container && kept) restoreListFocus(container, kept.focus, toggleSel);
  }
  // Whether keep (topNListKeep) has list id open.
  function keptOpen(keep, id) { return !!(keep && keep[id] && keep[id].expanded); }

  // #1878: the Prefix Tool draws itself again on theme-refresh. What its
  // Network Overview had before: whether it was open, which "colliding
  // slices" panels were open and which of their buttons had the focus.
  // Null before the tool is drawn.
  function prefixPanelsKeep(root) {
    const body = root.querySelector('#ptOverviewBody');
    if (!body) return null;
    const active = document.activeElement;
    return {
      overview: body.style.display !== 'none',
      panels: Array.from(root.querySelectorAll('[data-pt-collide-panel]'))
        .filter(p => p.style.display === 'block').map(p => p.dataset.ptCollidePanel),
      focus: active && active.dataset && active.dataset.ptCollideToggle ? active.dataset.ptCollideToggle : null,
    };
  }

  // #1587: the tab is drawn again on theme-refresh, which also carries a
  // distance unit change, so it cannot be skipped. What the Collision Risk
  // list's "Show all" button had before the redraw: its byte size, whether
  // the list was open and whether it had the keyboard focus.
  function collisionListKeep(root) {
    const btn = root.querySelector('#collisionList .collision-show-all');
    if (!btn) return null;
    return {
      bytes: Number(btn.dataset.bytes),
      expanded: btn.getAttribute('aria-expanded') === 'true',
      focused: document.activeElement === btn,
    };
  }

  function renderHashTimeline(hourly) {
    if (!hourly.length) return '<div class="text-muted">Not enough data</div>';
    const w = 800, h = 180, pad = 35;
    const maxVal = Math.max(...hourly.map(h => Math.max(h[1] || 0, h[2] || 0, h[3] || 0)), 1);
    const colors = { 1: '#ef4444', 2: '#22c55e', 3: '#3b82f6' };
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:180px" role="img" aria-label="Hash size distribution over time showing 1-byte, 2-byte, and 3-byte hash trends"><title>Hash size distribution over time showing 1-byte, 2-byte, and 3-byte hash trends</title>`;
    for (const size of [1, 2, 3]) {
      const pts = hourly.map((d, i) => {
        const x = pad + i * ((w - pad * 2) / Math.max(hourly.length - 1, 1));
        const y = h - pad - ((d[size] || 0) / maxVal) * (h - pad * 2);
        return `${x},${y}`;
      }).join(' ');
      if (hourly.some(d => d[size] > 0)) svg += `<polyline points="${pts}" fill="none" stroke="${colors[size]}" stroke-width="2"/>`;
    }
    const step = Math.max(1, Math.floor(hourly.length / 8));
    for (let i = 0; i < hourly.length; i += step) {
      const x = pad + i * ((w - pad * 2) / Math.max(hourly.length - 1, 1));
      svg += `<text x="${x}" y="${h-5}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${hourly[i].hour.slice(11)}h</text>`;
    }
    svg += '</svg>';
    svg += `<div class="timeline-legend"><span><span class="legend-dot" style="background:#ef4444"></span>1-byte</span><span><span class="legend-dot" style="background:#22c55e"></span>2-byte</span><span><span class="legend-dot" style="background:#3b82f6"></span>3-byte</span></div>`;
    return svg;
  }

  // Shared hover tooltip for hash matrix cells.
  // Called once per container — reads content from data-tip on each <td>.
  // Single shared tooltip element for the entire hash matrix — avoids DOM accumulation on mode switch
  let _matrixTip = null;
  function getMatrixTip() {
    if (!_matrixTip) {
      _matrixTip = document.createElement('div');
      _matrixTip.className = 'hash-matrix-tooltip';
      _matrixTip.style.display = 'none';
      document.body.appendChild(_matrixTip);
    }
    return _matrixTip;
  }
  function hideMatrixTip() { if (_matrixTip) _matrixTip.style.display = 'none'; }

  // SECURITY (ANL-1, PR #1539 round 2): rebuild tooltip body via DOM APIs.
  // The previous round-1 fix used `tip.textContent = td.dataset.tip`, which
  // defeated the mutation-XSS but also broke the rendered tooltip — the
  // payload had been a structured HTML string from hashTooltipHtml(), so
  // users saw literal `<div class="...">…</div>` text. The correct fix is
  // to stop carrying HTML through the dataset round-trip entirely: each
  // tooltip field rides as its own data-tip-* attribute (entity-decoded by
  // the browser on read = plain text), and we materialize the three styled
  // child <div>s via createElement + textContent. No innerHTML on any
  // node-controlled field path.
  function buildMatrixTipChildren(tip, td) {
    while (tip.firstChild) tip.removeChild(tip.firstChild);
    const ds = td.dataset || {};
    if (ds.tipHex) {
      const h = document.createElement('div');
      h.className = 'hash-matrix-tooltip-hex';
      h.textContent = ds.tipHex;
      tip.appendChild(h);
    }
    if (ds.tipStatus) {
      const s = document.createElement('div');
      s.className = 'hash-matrix-tooltip-status';
      s.textContent = ds.tipStatus;
      tip.appendChild(s);
    }
    if (ds.tipLines) {
      const wrap = document.createElement('div');
      wrap.className = 'hash-matrix-tooltip-nodes';
      const lines = ds.tipLines.split('\u001f');
      for (let i = 0; i < lines.length; i++) {
        const row = document.createElement('div');
        row.style.fontSize = '11px';
        row.textContent = lines[i];
        wrap.appendChild(row);
      }
      tip.appendChild(wrap);
    }
  }

  function initMatrixTooltip(el) {
    if (el._matrixTipInit) return;
    el._matrixTipInit = true;
    el.addEventListener('mouseover', e => {
      const td = e.target.closest('td[data-tip-hex]');
      if (!td) return;
      const tip = getMatrixTip();
      buildMatrixTipChildren(tip, td);
      tip.style.display = 'block';
    });
    el.addEventListener('mousemove', e => {
      if (!_matrixTip || _matrixTip.style.display === 'none') return;
      const x = e.clientX + 14, y = e.clientY + 14;
      _matrixTip.style.left = Math.min(x, window.innerWidth - _matrixTip.offsetWidth - 8) + 'px';
      _matrixTip.style.top = Math.min(y, window.innerHeight - _matrixTip.offsetHeight - 8) + 'px';
    });
    el.addEventListener('mouseout', e => {
      if (e.target.closest('td[data-tip-hex]') && !e.relatedTarget?.closest('td[data-tip-hex]')) hideMatrixTip();
    });
    el.addEventListener('mouseleave', hideMatrixTip);
  }

  // --- Shared helpers for hash matrix rendering ---

  // #1564, #1580: which repeaters the Prefix collisions card and the
  // Collision Risk list count. Firmware matches a hop with the packet's path
  // hash size (Mesh.cpp: isHashMatch(pkt->path, pkt->getPathHashSize())), so
  // a repeater set to a larger size still answers to its first bytes.
  function collisionScopeText(bytes) {
    if (bytes === 1) return 'Counts every repeater by its first byte, including repeaters set to 2- or 3-byte paths: they still answer to their first byte when a packet uses 1-byte paths.';
    if (bytes === 2) return 'Counts repeaters set to 2- or 3-byte paths, by their first 2 bytes: a repeater set to 3 bytes still answers to its first 2 bytes when a packet uses 2-byte paths.';
    return 'Counts repeaters set to 3-byte paths, by their first 3 bytes.';
  }

  // #1564: the card's number is the number of rows in the Collision Risk
  // list it links to, for every byte size.
  function collisionRowCount(sizeData) {
    return (sizeData.collisions || []).length;
  }

  function hashStatCardsHtml(totalNodes, usingCount, sizeLabel, spaceSize, usedCount, collisionCount) {
    const pct = spaceSize > 0 && usedCount > 0 ? ((usedCount / spaceSize) * 100) : 0;
    const pctStr = spaceSize > 65536 ? pct.toFixed(6) : spaceSize > 256 ? pct.toFixed(3) : pct.toFixed(1);
    const spaceLabel = spaceSize >= 1e6 ? (spaceSize / 1e6).toFixed(1) + 'M' : spaceSize.toLocaleString();
    const hasCollisions = collisionCount > 0;
    const collisionDetails = `<span class="analytics-stat-label" style="display:block">Prefix collisions</span>
        <span class="analytics-stat-value" style="display:block;color:${hasCollisions ? 'var(--status-red)' : 'var(--status-green)'}">${collisionCount}${hasCollisions ? ' <span style="font-size:11px;opacity:0.7"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-down"/></svg></span>' : ''}</span>`;
    const collisionCard = hasCollisions
      ? `<button type="button" class="analytics-stat-card" aria-controls="collisionRiskSection" title="Click to see collision details" style="flex:1;min-width:110px;display:flex;flex-direction:column;align-items:center;font:inherit;border-color:var(--status-red);cursor:pointer">${collisionDetails}</button>`
      : `<div class="analytics-stat-card" style="flex:1;min-width:110px">${collisionDetails}</div>`;
    return `<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      <div class="analytics-stat-card" style="flex:1;min-width:110px">
        <div class="analytics-stat-label">Nodes tracked</div>
        <div class="analytics-stat-value">${totalNodes.toLocaleString()}</div>
      </div>
      <div class="analytics-stat-card" style="flex:1;min-width:110px">
        <div class="analytics-stat-label">Using ${sizeLabel} ID</div>
        <div class="analytics-stat-value">${usingCount.toLocaleString()}</div>
      </div>
      <div class="analytics-stat-card" style="flex:1;min-width:110px">
        <div class="analytics-stat-label">Prefix space used</div>
        <div class="analytics-stat-value" style="font-size:16px">${pctStr}%</div>
        <div style="font-size:10px;color:var(--text-muted);margin-top:2px">${usedCount > 256 ? usedCount + ' of ' : 'of '}${spaceLabel} possible</div>
      </div>
      ${collisionCard}
    </div>`;
  }

  function hashMatrixGridHtml(nibbles, cellSize, headerSize, cellDataFn) {
    let html = `<div style="display:flex;gap:16px;flex-wrap:wrap"><div class="hash-matrix-scroll"><table class="hash-matrix-table" style="border-collapse:collapse;font-size:12px;font-family:monospace">`;
    html += `<tr><td style="width:${headerSize}px"></td>`;
    for (const n of nibbles) html += `<td style="width:${cellSize}px;text-align:center;padding:2px 0;font-weight:bold;color:var(--text-muted)">${n}</td>`;
    html += '</tr>';
    for (let hi = 0; hi < 16; hi++) {
      html += `<tr><td style="text-align:right;padding-right:4px;font-weight:bold;color:var(--text-muted)">${nibbles[hi]}</td>`;
      for (let lo = 0; lo < 16; lo++) {
        html += cellDataFn(nibbles[hi] + nibbles[lo], cellSize);
      }
      html += '</tr>';
    }
    html += '</table></div>';
    return html;
  }

  function hashMatrixLegendHtml(labels) {
    return `<div style="margin-top:8px;font-size:0.8em;display:flex;gap:16px;align-items:center;flex-wrap:wrap">
      ${labels.map(l => `<span><span class="legend-swatch ${l.cls}"${l.style ? ' style="'+l.style+'"' : ''}></span> ${l.text}</span>`).join('\n')}
    </div>`;
  }

  // --- Shared cell classification for hash matrix ---

  function classifyHashCell(count, isConfirmedCollision, isPossibleConflict) {
    if (count === 0) return { cls: 'hash-cell-empty', bg: '' };
    if (!isConfirmedCollision && !isPossibleConflict) return { cls: 'hash-cell-taken', bg: '' };
    if (isPossibleConflict) return { cls: 'hash-cell-possible', bg: '' };
    const t = Math.min((count - 2) / 4, 1);
    // #1668-M4 r1: gradient endpoints darkened from orange-500→red-500 (3.11:1/3.96:1 vs #fff)
    // to orange-800→red-800 (7.31:1→8.31:1 vs #fff) — passes WCAG AA across the whole range.
    // Encoding stays distinguishable from green-700 (taken) and yellow-800 (possible).
    const cr = Math.round(154 + (-1) * t);   // 154 → 153
    const cg = Math.round(52  + (-25) * t);  // 52  → 27
    const cb = Math.round(18  + 9 * t);      // 18  → 27
    return { cls: 'hash-cell-collision', bg: `background:rgb(${cr},${cg},${cb});` };
  }

  // hashCellTd — emits a hash-matrix <td>. Tooltip data rides as separate
  // data-tip-* attributes (plain text per field); buildMatrixTipChildren()
  // materializes the styled DOM on mouseover. NEVER carry HTML through
  // data-tip-* — see ANL-1 (PR #1539).
  function hashCellTd(hex, cellSize, cls, bg, count, tipSpec, fontWeight) {
    // tipSpec: { hex: string, status?: string, lines?: string[] }
    const spec = tipSpec || {};
    const hexAttr = ' data-tip-hex="' + esc(spec.hex || '') + '"';
    const statusAttr = spec.status
      ? ' data-tip-status="' + esc(spec.status) + '"'
      : '';
    // Join row lines with U+001F (Unit Separator) — a control char that
    // never appears in node names, so we can split safely on the read side.
    const linesAttr = (spec.lines && spec.lines.length)
      ? ' data-tip-lines="' + esc(spec.lines.join('\u001f')) + '"'
      : '';
    return `<td class="hash-cell ${cls}${count ? ' hash-active' : ''}" data-hex="${hex}"${hexAttr}${statusAttr}${linesAttr} style="width:${cellSize}px;height:${cellSize}px;text-align:center;${bg}border:1px solid var(--border);cursor:${count ? 'pointer' : 'default'};font-size:12px;font-weight:${fontWeight}">${hex}</td>`;
  }

  // hashTooltipSpec — returns a plain-data tooltip descriptor consumed by
  // hashCellTd and rendered by buildMatrixTipChildren. Plain text only;
  // no HTML, no markup. `lines` is an array of pre-formatted row strings.
  function hashTooltipSpec(hexLabel, statusText, lines) {
    const spec = { hex: hexLabel, status: statusText };
    if (lines && lines.length) spec.lines = lines;
    return spec;
  }

  function renderHashMatrixPanel(el, statCardsHtml, cellRendererFn, detailMaxWidth, legendLabels, clickHandlerFn) {
    const nibbles = '0123456789ABCDEF'.split('');
    const cellSize = 36;
    const headerSize = 24;
    let html = statCardsHtml;
    html += hashMatrixGridHtml(nibbles, cellSize, headerSize, cellRendererFn);
    html += `<div id="hashDetail" style="flex:1;min-width:200px;max-width:${detailMaxWidth}px;font-size:0.85em"></div></div>`;
    html += hashMatrixLegendHtml(legendLabels);
    el.innerHTML = html;
    initMatrixTooltip(el);
    // #1473 — Grey out cells whose first byte the MeshCore firmware keygen
    // routine avoids (pub_key[0] in {0x00, 0xFF}). This is a keygen
    // CONVENTION, not a protocol-level rejection — see firmware
    // examples/simple_repeater/main.cpp:83 (HEAD 8ede7641). Must run BEFORE
    // we wire click handlers so .hash-active is stripped first.
    if (typeof PrefixReserved !== 'undefined' && PrefixReserved && typeof PrefixReserved.markReservedCells === 'function') {
      PrefixReserved.markReservedCells(el);
    }
    el.querySelectorAll('.hash-active').forEach(td => {
      td.addEventListener('click', () => {
        clickHandlerFn(td);
        el.querySelectorAll('.hash-selected').forEach(c => c.classList.remove('hash-selected'));
        td.classList.add('hash-selected');
      });
    });
  }

  function renderHashMatrixFromServer(sizeData, bytes) {
    const el = document.getElementById('hashMatrix');
    if (!sizeData) { el.innerHTML = '<div class="text-muted">No data</div>'; return; }
    const stats = sizeData.stats || {};
    const totalNodes = stats.total_nodes || 0;

    // 3-byte: show a summary panel instead of a matrix
    if (bytes === 3) {
      const threeCollisions = collisionRowCount(sizeData);
      el.innerHTML = hashStatCardsHtml(totalNodes, stats.using_this_size || 0, '3-byte', 16777216, stats.unique_prefixes || 0, threeCollisions) +
        `<p class="text-muted" style="margin:0;font-size:0.8em">The 3-byte prefix space (16.7M values) is too large to visualize as a grid.${threeCollisions > 0 ? ' See collision details below.' : ''}</p>` +
        `<p class="text-muted" style="margin:8px 0 0;font-size:0.8em">ℹ️ The 3-byte view only counts collisions among repeaters configured for this hash size. The <a href="#/analytics?tab=prefix-tool" style="color:var(--link-color)">Prefix Tool</a> checks all repeaters regardless of configured hash size.</p>`;
      return;
    }

    if (bytes === 1) {
      const oneByteCells = sizeData.one_byte_cells || {};
      const oneByteCount = stats.using_this_size || 0;
      const oneUsed = Object.values(oneByteCells).filter(v => v.length > 0).length;
      const oneCollisions = collisionRowCount(sizeData);

      renderHashMatrixPanel(el,
        hashStatCardsHtml(totalNodes, oneByteCount, '1-byte', 256, oneUsed, oneCollisions),
        (hex, cs) => {
          const nodes = oneByteCells[hex] || [];
          const count = nodes.length;
          const repeaterCount = nodes.filter(n => n.role === 'repeater').length;
          const isCollision = count >= 2 && repeaterCount >= 2;
          const isPossible = count >= 2 && !isCollision;
          const { cls, bg } = classifyHashCell(count, isCollision, isPossible);
          const nodeLabel = m => (m.name || m.public_key.slice(0,12)) + collisionOwnSizeText(m.hash_size) + (!m.role ? ' (unknown role)' : '');
          const previewLines = nodes.slice(0,5).map(nodeLabel);
          if (nodes.length > 5) previewLines.push(`+${nodes.length-5} more`);
          const tip = count === 0 ? hashTooltipSpec(`0x${hex}`, 'Available')
            : count === 1 ? hashTooltipSpec(`0x${hex}`, 'One node — no collision', [nodeLabel(nodes[0])])
            : isPossible ? hashTooltipSpec(`0x${hex}`, `${count} nodes — POSSIBLE CONFLICT`, previewLines)
            : hashTooltipSpec(`0x${hex}`, `${count} nodes — COLLISION`, previewLines);
          return hashCellTd(hex, cs, cls, bg, count, tip, count >= 2 ? '700' : '400');
        },
        400,
        [
          {cls: 'hash-cell-empty', style: 'border:1px solid var(--border)', text: 'Available'},
          {cls: 'hash-cell-taken', text: 'One node'},
          {cls: 'hash-cell-possible', text: 'Possible conflict'},
          {cls: 'hash-cell-collision', style: 'background:rgb(154,40,22)', text: 'Collision'}
        ],
        (td) => {
          const hex = td.dataset.hex.toUpperCase();
          const matches = oneByteCells[hex] || [];
          const detail = document.getElementById('hashDetail');
          if (!matches.length) { detail.innerHTML = `<strong class="mono">0x${hex}</strong><br><span class="text-muted">No known nodes</span>`; return; }
          detail.innerHTML = `<strong class="mono" style="font-size:1.1em">0x${hex}</strong> — ${matches.length} node${matches.length !== 1 ? 's' : ''}` +
            `<div style="margin-top:8px">${matches.map(m => {
              const coords = (m.lat && m.lon && !(m.lat === 0 && m.lon === 0)) ? `<span class="text-muted" style="font-size:0.8em">(${m.lat.toFixed(2)}, ${m.lon.toFixed(2)})</span>` : '<span class="text-muted" style="font-size:0.8em">(no coords)</span>';
              const role = m.role ? `<span class="badge" style="font-size:0.7em;padding:1px 4px;background:var(--border)">${esc(m.role)}</span> ` : '';
              return `<div style="padding:3px 0">${role}<a href="#/nodes/${encodeURIComponent(m.public_key)}" class="analytics-link">${esc(m.name || m.public_key.slice(0,12))}</a>${collisionOwnSizeTag(m.hash_size)} ${coords}</div>`;
            }).join('')}</div>`;
        }
      );

    } else if (bytes === 2) {
      const twoByteCells = sizeData.two_byte_cells || {};
      const twoByteCount = stats.using_this_size || 0;
      const uniqueTwoBytePrefixes = stats.unique_prefixes || 0;
      const twoCollisions = collisionRowCount(sizeData);

      renderHashMatrixPanel(el,
        hashStatCardsHtml(totalNodes, twoByteCount, '2-byte', 65536, uniqueTwoBytePrefixes, twoCollisions),
        (hex, cs) => {
          const info = twoByteCells[hex] || { group_nodes: [], max_collision: 0, collision_count: 0, two_byte_map: {} };
          const nodeCount = (info.group_nodes || []).length;
          const maxCol = info.max_collision || 0;
          const overlapping = Object.values(info.two_byte_map || {}).filter(v => v.length > 1);
          const hasConfirmed = overlapping.some(ns => ns.filter(n => n.role === 'repeater').length >= 2);
          const hasPossible = !hasConfirmed && overlapping.some(ns => ns.length >= 2);
          const { cls, bg } = classifyHashCell(maxCol > 0 ? maxCol : nodeCount === 0 ? 0 : 1, hasConfirmed, hasPossible);
          const nodeLabel2 = m => (m.name || m.public_key.slice(0,8)) + collisionOwnSizeText(m.hash_size) + (!m.role ? ' (?)' : '');
          const tip = nodeCount === 0
            ? hashTooltipSpec(`0x${hex}__`, 'No nodes in this group')
            : (info.collision_count || 0) === 0
              ? hashTooltipSpec(`0x${hex}__`, `${nodeCount} node${nodeCount>1?'s':''} — no 2-byte collisions`)
              : hashTooltipSpec(`0x${hex}__`,
                  hasConfirmed ? (info.collision_count||0) + ' collision' + ((info.collision_count||0)>1?'s':'') : 'Possible conflict',
                  Object.entries(info.two_byte_map||{}).filter(([,v])=>v.length>1).slice(0,4).map(([p,ns])=>`${p} — ${ns.map(nodeLabel2).join(', ')}`));
          return hashCellTd(hex, cs, cls, bg, nodeCount, tip, maxCol > 0 ? '700' : '400');
        },
        420,
        [
          {cls: 'hash-cell-empty', style: 'border:1px solid var(--border)', text: 'No nodes in group'},
          {cls: 'hash-cell-taken', text: 'Nodes present, no collision'},
          {cls: 'hash-cell-possible', text: 'Possible conflict'},
          {cls: 'hash-cell-collision', style: 'background:rgb(154,40,22)', text: 'Collision'}
        ],
        (td) => {
          const hex = td.dataset.hex.toUpperCase();
          const info = twoByteCells[hex];
          const detail = document.getElementById('hashDetail');
          if (!info || !(info.group_nodes || []).length) { detail.innerHTML = ''; return; }
          const groupNodes = info.group_nodes || [];
          let dhtml = `<strong class="mono" style="font-size:1.1em">0x${hex}__</strong> — ${groupNodes.length} node${groupNodes.length !== 1 ? 's' : ''} in group`;
          if ((info.collision_count || 0) === 0) {
            dhtml += `<div class="text-muted" style="margin-top:6px;font-size:0.85em"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No 2-byte collisions in this group</div>`;
            dhtml += `<div style="margin-top:8px">${groupNodes.map(m => {
              const prefix = m.public_key.slice(0,4).toUpperCase();
              return `<div style="padding:2px 0"><code class="mono" style="font-size:0.85em">${prefix}</code> <a href="#/nodes/${encodeURIComponent(m.public_key)}" class="analytics-link">${esc(m.name || m.public_key.slice(0,12))}</a>${collisionOwnSizeTag(m.hash_size)}</div>`;
            }).join('')}</div>`;
          } else {
            dhtml += `<div style="margin-top:8px">`;
            for (const [twoHex, nodes] of Object.entries(info.two_byte_map || {}).sort()) {
              const isCollision = nodes.length > 1;
              dhtml += `<div style="margin-bottom:6px;padding:4px 6px;border-radius:4px;background:${isCollision ? 'rgba(220,50,30,0.1)' : 'transparent'};border:1px solid ${isCollision ? 'rgba(220,50,30,0.3)' : 'transparent'}">`;
              dhtml += `<code class="mono" style="font-size:0.9em;font-weight:${isCollision?'700':'400'}">${twoHex}</code>${isCollision ? ' <span style="color:var(--danger);font-size:0.75em;font-weight:700">COLLISION</span>' : ''} `;
              dhtml += nodes.map(m => `<a href="#/nodes/${encodeURIComponent(m.public_key)}" class="analytics-link" style="font-size:0.85em">${esc(m.name || m.public_key.slice(0,12))}</a>${collisionOwnSizeTag(m.hash_size)}`).join(', ');
              dhtml += `</div>`;
            }
            dhtml += '</div>';
          }
          detail.innerHTML = dhtml;
        }
      );
    }
  }

  // #1564 review: on a large mesh the 1-byte list runs to hundreds of rows.
  // Show the first rows, worst first in the server's order, and the rest on
  // request. Hardcoded for now; a customizer setting later (AGENTS rule 8).
  const COLLISION_LIST_PREVIEW = 25;

  // #1564 review: a node's own path hash size, so a row in the 1-byte view
  // shows which colliding repeaters are set to 2 or 3 bytes.
  function collisionOwnSizeTag(size) {
    if (!(size >= 1 && size <= 3)) return '';
    return ` <span class="badge badge-hash-${size} collision-own-size" title="Set to ${size}-byte paths">${size}-byte</span>`;
  }

  // #1598: the same size as plain text for a matrix cell's tooltip, which a
  // phone user sees after a tap while #hashDetail sits off-screen below.
  function collisionOwnSizeText(size) {
    return size >= 1 && size <= 3 ? ` (${size}-byte)` : '';
  }

  // #1786: the group's best pair (most first-hop neighbours in common,
  // then the closest) and, when it is another pair, the closest one. The
  // server sends null for what it does not know: said as unknown, never 0.
  function collisionPairsHtml(c) {
    const pairs = c.pairs || [];
    if (!pairs.length) return '';
    const names = {};
    for (const m of c.nodes || []) names[m.public_key] = m.name || m.public_key.slice(0, 8);
    const nm = pk => `<strong>${esc(names[pk] || String(pk || '').slice(0, 8))}</strong>`;
    const top = pairs[0];
    const facts = [top.dist_km != null ? formatDistance(top.dist_km) : 'distance unknown'];
    if (top.common_neighbors == null) facts.push('neighbours unknown');
    else facts.push(top.common_neighbors ? `${top.common_neighbors} neighbour${top.common_neighbors === 1 ? '' : 's'} in common` : 'no neighbours in common');
    if (top.are_neighbors) facts.push('neighbours of each other');
    let html = `<div>${nm(top.a)} ↔ ${nm(top.b)}: ${facts.join(' · ')}</div>`;
    const cp = c.closest_pair;
    if (cp && cp.length === 2 && c.min_dist_km != null && !(cp[0] === top.a && cp[1] === top.b)) {
      html += `<div>Closest: ${nm(cp[0])} ↔ ${nm(cp[1])}, ${formatDistance(c.min_dist_km)}</div>`;
    }
    return `<div class="collision-pairs text-muted" style="font-size:0.8em;margin-bottom:4px">${html}</div>`;
  }

  function collisionRowHtml(c, bytes, showAppearances, t50, t200) {
    const scope = `on ${bytes}-byte paths`;
    let badge, tooltip;
    if (c.classification === 'local') {
      badge = `<span class="badge collision-class collision-class-local" title="Closest pair within ${t50} — likely true collision ${scope}, same RF neighborhood"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-buildings"/></svg> Local</span>`;
      tooltip = `The closest pair is close enough for direct RF — probably genuine prefix collision ${scope}`;
    } else if (c.classification === 'regional') {
      badge = `<span class="badge collision-class collision-class-regional" title="Closest pair ${t50}–${t200} apart — edge of LoRa range, could be atmospheric"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lightning"/></svg> Regional</span>`;
      tooltip = 'At edge of 915MHz range — could indicate atmospheric ducting or hilltop-to-hilltop links';
    } else if (c.classification === 'distant') {
      badge = `<span class="badge collision-class collision-class-distant" title="Every pair with known positions >${t200} apart — beyond typical 915MHz range"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-globe"/></svg> Distant</span>`;
      tooltip = 'Beyond typical LoRa range — likely internet bridging, MQTT gateway, or separate mesh networks sharing prefix';
    } else {
      badge = '<span class="badge collision-class collision-class-unknown"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> Unknown</span>';
      tooltip = 'Fewer than two positions, so no distance to classify by';
    }
    const nodes = c.nodes || [];
    // A node set to a larger size answers to these first bytes only when a
    // packet uses this path size (#1218, #1580): say so where it applies.
    const note = nodes.some(m => m.hash_size > bytes)
      ? `<div class="collision-path-note text-muted" title="A repeater set to a larger size still answers to its first ${bytes} byte${bytes > 1 ? 's' : ''} when a packet uses ${bytes}-byte paths">Clashes only ${scope}</div>`
      : '';
    const distStr = c.with_coords >= 2 ? formatDistanceRound(c.max_dist_km) : '<span class="text-muted">—</span>';
    return `<tr role="row">
          <td role="cell" class="mono">${c.prefix}</td>
          ${showAppearances ? `<td role="cell" class="collision-appearances">${(c.appearances || 0).toLocaleString()}</td>` : ''}
          <td role="cell" class="collision-dist">${distStr}</td>
          <td role="cell" title="${tooltip}">${badge}${note}</td>
          <td role="cell" class="collision-nodes">${collisionPairsHtml(c)}${nodes.map(m => {
            const loc = (m.lat && m.lon && !(m.lat === 0 && m.lon === 0))
              ? ` <span class="text-muted" style="font-size:0.75em">(${m.lat.toFixed(2)}, ${m.lon.toFixed(2)})</span>`
              : ' <span class="text-muted" style="font-size:0.75em">(no coords)</span>';
            return `<a href="#/nodes/${encodeURIComponent(m.public_key)}" class="analytics-link">${esc(m.name || m.public_key.slice(0,12))}</a>${collisionOwnSizeTag(m.hash_size)}${loc}`;
          }).join('<br>')}</td>
        </tr>`;
  }

  // keep (collisionListKeep): a redraw of the same byte size reopens the
  // list and puts the focus back on its button; a byte switch starts folded.
  function renderCollisionsFromServer(sizeData, bytes, keep) {
    const el = document.getElementById('collisionList');
    const showAll = drawCollisionList(el, sizeData, bytes);
    if (!keep || keep.bytes !== bytes) return;
    if (showAll) {
      if (keep.expanded) showAll.setExpanded(true);
      if (keep.focused) showAll.btn.focus({ preventScroll: true });
    } else if (keep.focused) {
      // #1598: the new data has no "Show all" button (25 rows or fewer, no
      // collisions, no data). Keep the focus in the list, not on <body>;
      // the shorter list can pull the page up, so let focus() bring it
      // into view if needed.
      el.setAttribute('tabindex', '-1');
      el.focus();
    }
  }

  // Draws the list; returns the wired "Show all" control, or null.
  function drawCollisionList(el, sizeData, bytes) {
    if (!sizeData) { el.innerHTML = '<div class="text-muted">No data</div>'; return null; }
    const collisions = sizeData.collisions || [];

    if (!collisions.length) {
      const cleanMsg = bytes === 3
        ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No 3-byte prefix collisions detected — all repeaters have unique 3-byte prefixes.'
        : `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No ${bytes}-byte collisions detected`;
      el.innerHTML = `<div class="text-muted" style="padding:8px">${cleanMsg}</div>`;
      return null;
    }

    const showAppearances = bytes < 3;
    const t50 = formatDistanceRound(50);
    const t200 = formatDistanceRound(200);
    const total = collisions.length;
    const preview = collisions.slice(0, COLLISION_LIST_PREVIEW);
    const rest = collisions.slice(COLLISION_LIST_PREVIEW);
    const rowHtml = c => collisionRowHtml(c, bytes, showAppearances, t50, t200);
    const moreBar = rest.length ? `<div class="collision-more-bar">
      <span class="text-muted" id="collisionListCount">${COLLISION_LIST_PREVIEW} of ${total.toLocaleString()}</span>
      <button type="button" class="btn-secondary collision-show-all" data-bytes="${bytes}" aria-expanded="false" aria-controls="collisionListMore">Show all ${total.toLocaleString()}</button>
    </div>` : '';
    // #1587: explicit roles, because on a phone the rows are laid out as a
    // grid (Colliding Nodes on a line of its own) and a table whose display
    // changes can lose its table semantics in some browsers.
    // #1872: the scroll wrapper is in the markup; a byte-size switch redraws
    // this list without renderTab, which adds it only after a tab render.
    el.innerHTML = `<div class="analytics-table-scroll"><table class="analytics-table collision-risk-table" role="table">
      <thead role="rowgroup"><tr role="row">
        <th scope="col" role="columnheader">Prefix</th>
        ${showAppearances ? '<th scope="col" role="columnheader" class="collision-appearances">Appearances</th>' : ''}
        <th scope="col" role="columnheader">Max Distance</th>
        <th scope="col" role="columnheader">Assessment</th>
        <th scope="col" role="columnheader" class="collision-nodes">Colliding Nodes</th>
      </tr></thead>
      <tbody role="rowgroup">${preview.map(rowHtml).join('')}</tbody>${rest.length ? '<tbody role="rowgroup" id="collisionListMore" hidden></tbody>' : ''}
    </table></div>
    ${moreBar}
    <div class="text-muted" style="padding:8px;font-size:0.8em">
      The assessment follows the closest pair with known positions:
      <strong><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-buildings"/></svg> Local</strong> &lt;${t50}: true prefix collision on ${bytes}-byte paths, same mesh area &nbsp;
      <strong><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lightning"/></svg> Regional</strong> ${t50}–${t200}: edge of LoRa range, possible atmospheric propagation &nbsp;
      <strong><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-globe"/></svg> Distant</strong>: every pair &gt;${t200} apart, beyond 915MHz range — internet bridge, MQTT gateway, or separate networks &nbsp;
      <strong><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> Unknown</strong>: fewer than two positions; listed by its neighbours in common like any other row.
      Rows with the most first-hop neighbours in common (two repeaters that hear the same nodes) come first, then the closest pair. Neighbours are the links the server stores from the packets (a sender and the first repeater, an observer and the last repeater of a flood path, two repeaters next to each other in a path); "unknown" means it has no unambiguous link of a repeater (a link the graph had to guess does not count). The node page's Neighbors table and the Neighbor Graph are built by other rules, so their numbers can differ.
    </div>`;
    if (!rest.length) return null;
    return wireCollisionShowAll(el, () => rest.map(rowHtml), total);
  }

  // The rows past the preview are built on the first "Show all" and then
  // only shown or hidden: the button is never rebuilt, so it keeps focus.
  function wireCollisionShowAll(el, restRowsHtml, total) {
    const btn = el.querySelector('.collision-show-all');
    const more = el.querySelector('#collisionListMore');
    const count = el.querySelector('#collisionListCount');
    if (!btn || !more || !count) return null;
    function setExpanded(expand) {
      if (expand && !more.childElementCount) more.innerHTML = restRowsHtml().join('');
      more.hidden = !expand;
      btn.setAttribute('aria-expanded', String(expand));
      btn.textContent = expand ? 'Show fewer' : `Show all ${total.toLocaleString()}`;
      count.textContent = `${expand ? total.toLocaleString() : COLLISION_LIST_PREVIEW} of ${total.toLocaleString()}`;
    }
    btn.addEventListener('click', () => {
      const expand = btn.getAttribute('aria-expanded') !== 'true';
      setExpanded(expand);
      // Collapsing pulls the button up past the hidden rows.
      if (!expand) btn.scrollIntoView({ block: 'nearest' });
    });
    return { btn, setExpanded };
  }
    async function renderSubpaths(el) {
    var live = _takeDrawTicket('subpaths');
    el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Analyzing route patterns…</div>';
    try {
      const rq = RegionFilter.regionQueryString();
      // Issue #1217: thread the Time window picker into the Route Patterns
      // request so the chart actually reflects the user's selection.
      const twEl = document.getElementById('analyticsTimeWindow');
      const twVal = twEl ? twEl.value : '';
      const tws = twVal ? '&window=' + encodeURIComponent(twVal) : '';
      const bulk = await api('/analytics/subpaths-bulk?groups=2-2:50,3-3:30,4-4:20,5-8:15' + rq + tws, { ttl: CLIENT_TTL.analyticsRF });
      if (!live()) return;
      const [d2, d3, d4, d5] = bulk.results;

      function renderTable(data, title) {
        if (!data.subpaths.length) return `<h4>${title}</h4><div class="text-muted">No data</div>`;
        // #1633 — when "Hide 1-byte path hops" is ON, filter route patterns
        // whose underlying rawHops contain any 1-byte hex token. We filter
        // INPUT (not just CSS-hide) so the displayed % and ordering reflect
        // the surviving population.
        const _hide1 = !!(typeof window !== 'undefined' && window.MC_getHide1ByteHops && window.MC_getHide1ByteHops());
        const _hop1 = function (h) { return String(h || '').length === 2; };
        const subpaths = _hide1
          ? data.subpaths.filter(function (s) {
              var rh = s.rawHops || [];
              for (var k = 0; k < rh.length; k++) if (_hop1(rh[k])) return false;
              return true;
            })
          : data.subpaths;
        if (!subpaths.length) return `<h4>${title}</h4><div class="text-muted">No data (all matching routes contained 1-byte hops — toggle off in customizer to see)</div>`;
        const maxCount = subpaths[0]?.count || 1;
        return `<h4>${title}</h4>
          <p class="text-muted" style="margin:4px 0 8px">From ${data.totalPaths.toLocaleString()} paths with 2+ hops${_hide1 ? ` · showing ${subpaths.length} of ${data.subpaths.length} (1-byte filtered)` : ''}</p>
          <table class="analytics-table"><thead><tr>
            <th scope="col">#</th><th scope="col">Route</th><th scope="col">Occurrences</th><th scope="col">% of paths</th><th scope="col">Frequency</th>
          </tr></thead><tbody>
          ${subpaths.map((s, i) => {
            const barW = Math.max(2, Math.round(s.count / maxCount * 100));
            const hops = s.path.split(' → ');
            const rawHops = s.rawHops || [];
            const hasSelfLoop = hops.some((h, j) => j > 0 && h === hops[j - 1]);
            const routeDisplay = hops.map(h => esc(h)).join(' → ');
            const prefixDisplay = rawHops.join(' → ');
            return `<tr data-hops="${esc(rawHops.join(','))}" ${hasSelfLoop ? 'class="subpath-selfloop"' : ''} style="cursor:pointer">
              <td>${i + 1}</td>
              <td>${routeDisplay}${hasSelfLoop ? ' <span title="Contains self-loop — likely 1-byte prefix collision" style="cursor:help"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrow-clockwise"/></svg></span>' : ''}<br><span class="hop-prefix mono">${esc(prefixDisplay)}</span></td>
              <td>${s.count.toLocaleString()}</td>
              <td>${s.pct}%</td>
              <td><div style="background:${hasSelfLoop ? 'var(--status-yellow)' : 'var(--accent)'};height:14px;border-radius:3px;width:${barW}%;opacity:0.7"></div></td>
            </tr>`;
          }).join('')}
          </tbody></table>`;
      }

      el.innerHTML = `
        <div class="subpath-layout">
          <div class="subpath-list" id="subpathList">
            <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg> Route Pattern Analysis</h3>
            <p>Click a route to see details. Most common subpaths — reveals backbone routes, bottlenecks, and preferred relay chains.</p>
            <label style="display:inline-flex;align-items:center;gap:6px;margin-bottom:12px;cursor:pointer;font-size:0.9em">
              <input type="checkbox" id="hideCollisions" aria-label="Hide likely prefix collisions" ${localStorage.getItem('subpath-hide-collisions') === '1' ? 'checked' : ''}> Hide likely prefix collisions (self-loops)
            </label>
            <div class="subpath-jump-nav">
              <span>Jump to:</span>
              <a href="#sp-pairs">Pairs</a>
              <a href="#sp-triples">Triples</a>
              <a href="#sp-quads">Quads</a>
              <a href="#sp-long">5+ hops</a>
            </div>
            <div id="sp-pairs">${renderTable(d2, 'Pairs (2-hop links)')}</div>
            <div id="sp-triples">${renderTable(d3, 'Triples (3-hop chains)')}</div>
            <div id="sp-quads">${renderTable(d4, 'Quads (4-hop chains)')}</div>
            <div id="sp-long">${renderTable(d5, 'Long chains (5+ hops)')}</div>
          </div>
          <div class="subpath-detail collapsed" id="subpathDetail">
            <div class="text-muted" style="padding:40px;text-align:center">Select a route to view details</div>
          </div>
        </div>`;

      // Click handler for rows: one function, so a load that adds it again
      // to the shared #analyticsContent adds nothing (#1918).
      el.addEventListener('click', _subpathRowClick);

      // Jump nav — scroll within list panel
      el.querySelectorAll('.subpath-jump-nav a').forEach(a => {
        a.addEventListener('click', e => {
          e.preventDefault();
          const target = document.getElementById(a.getAttribute('href').slice(1));
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });

      // Collision toggle
      const toggle = document.getElementById('hideCollisions');
      function applyCollisionFilter() {
        const hide = toggle.checked;
        localStorage.setItem('subpath-hide-collisions', hide ? '1' : '0');
        el.querySelectorAll('tr.subpath-selfloop').forEach(r => r.style.display = hide ? 'none' : '');
      }
      toggle.addEventListener('change', applyCollisionFilter);
      applyCollisionFilter();
    } catch (e) {
      if (!live()) return;
      el.innerHTML = `<div class="text-muted">Error loading subpath data: ${e.message}</div>`;
    }
  }

  // The click handler of the Route Patterns rows. #analyticsContent is shared
  // by every tab and every load of this one, so it is one function (adding
  // the same listener twice adds it once) that acts only on this tab.
  function _subpathRowClick(e) {
    if (_currentTab !== 'subpaths') return;
    const tr = e.target.closest && e.target.closest('tr[data-hops]');
    if (!tr) return;
    e.currentTarget.querySelectorAll('tr.subpath-selected').forEach(r => r.classList.remove('subpath-selected'));
    tr.classList.add('subpath-selected');
    loadSubpathDetail(tr.dataset.hops);
  }

  async function loadSubpathDetail(hopsStr) {
    const panel = document.getElementById('subpathDetail');
    panel.classList.remove('collapsed');
    panel.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
    try {
      const data = await api('/analytics/subpath-detail?hops=' + encodeURIComponent(hopsStr), { ttl: CLIENT_TTL.analyticsRF });
      renderSubpathDetail(panel, data);
    } catch (e) {
      panel.innerHTML = `<div class="text-muted">Error: ${e.message}</div>`;
    }
  }

  function renderSubpathDetail(panel, data) {
    const nodesWithLoc = data.nodes.filter(n => n.lat && n.lon && !(n.lat === 0 && n.lon === 0));
    const hasMap = nodesWithLoc.length >= 2;
    const maxHour = Math.max(...data.hourDistribution, 1);

    panel.innerHTML = `
      <div class="subpath-detail-inner">
        <h4>${data.nodes.map(n => esc(n.name)).join(' → ')}</h4>
        <div class="subpath-meta">
          <span class="hop-prefix mono">${data.hops.join(' → ')}</span>
          <span>${data.totalMatches.toLocaleString()} occurrences</span>
        </div>

        ${nodesWithLoc.length >= 2 ? `<div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-ruler"/></svg> Hop Distances</h5>
          ${(() => {
            const dists = [];
            let total = 0;
            for (let i = 0; i < data.nodes.length - 1; i++) {
              const a = data.nodes[i], b = data.nodes[i+1];
              if (a.lat && a.lon && b.lat && b.lon && !(a.lat===0&&a.lon===0) && !(b.lat===0&&b.lon===0)) {
                const km = window.GeoDistance.haversineKm(a.lat, a.lon, b.lat, b.lon); // #1303 M4: the shared distance
                total += km;
                const cls = km > 200 ? 'color:var(--status-red);font-weight:bold' : km > 50 ? 'color:var(--status-yellow)' : 'color:var(--status-green-text)';
                dists.push(`<div style="padding:2px 0"><span style="${cls}">${formatDistance(km)}</span> <span class="text-muted">${esc(a.name)} → ${esc(b.name)}</span></div>`);
              } else {
                dists.push(`<div style="padding:2px 0"><span class="text-muted">? ${esc(a.name)} → ${esc(b.name)} (no coords)</span></div>`);
              }
            }
            if (dists.length > 1) dists.push(`<div style="padding:4px 0;border-top:1px solid var(--border);margin-top:4px"><strong>Total: ${formatDistance(total)}</strong></div>`);
            return dists.join('');
          })()}
        </div>` : ''}

        ${hasMap ? '<div id="subpathMap" style="height:200px;border-radius:8px;margin:12px 0;border:1px solid var(--border,#e5e7eb)"></div>' : ''}

        <div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Observer Receive Signal</h5>
          <p class="text-muted" style="font-size:0.8em;margin:0 0 4px">Last hop → observer only, not between nodes in the route</p>
          ${data.signal.avgSnr != null
            ? `<div>Avg SNR: <strong>${data.signal.avgSnr} dB</strong> · Avg RSSI: <strong>${data.signal.avgRssi} dBm</strong> · ${data.signal.samples} samples</div>`
            : '<div class="text-muted">No signal data</div>'}
        </div>

        <div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Activity by Hour (UTC)</h5>
          <div class="hour-chart">
            ${data.hourDistribution.map((c, h) => `<div class="hour-bar" title="${h}:00 UTC — ${c} packets" style="height:${Math.max(2, c / maxHour * 100)}%"></div>`).join('')}
          </div>
          <div class="hour-labels"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
        </div>

        <div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Timeline</h5>
          <div>First seen: ${data.firstSeen ? (typeof formatAbsoluteTimestamp === 'function' ? formatAbsoluteTimestamp(data.firstSeen) : new Date(data.firstSeen).toLocaleString()) : '—'}</div>
          <div>Last seen: ${data.lastSeen ? (typeof formatAbsoluteTimestamp === 'function' ? formatAbsoluteTimestamp(data.lastSeen) : new Date(data.lastSeen).toLocaleString()) : '—'}</div>
        </div>

        ${data.observers.length ? `
        <div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> Observers</h5>
          ${data.observers.map(o => `<div>${esc(o.name)}: ${o.count}</div>`).join('')}
        </div>` : ''}

        ${data.parentPaths.length ? `
        <div class="subpath-section">
          <h5><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-link"/></svg> Full Paths Containing This Route</h5>
          <div class="parent-paths">
            ${data.parentPaths.map(p => `<div class="parent-path"><span class="mono" style="font-size:0.85em">${esc(p.path)}</span> <span class="text-muted">×${p.count}</span></div>`).join('')}
          </div>
        </div>` : ''}
      </div>`;

    // Render minimap
    if (hasMap && typeof L !== 'undefined') {
      const map = L.map('subpathMap', { zoomControl: false, attributionControl: false });
      // #332 — go through the one shared helper (nodes.js, also used by the
      // node-detail inset, node-reach, packet-path, area-nodes and
      // rx-coverage maps). It resolves the configured provider for the
      // current theme AND applies that provider's invertFilter to THIS
      // map's own tile pane. A bare L.tileLayer(getTileUrl()) skipped the
      // filter, so the keyless-OSM dark default (the light OSM template
      // plus an invert filter) rendered a light basemap in a dark page.
      // #756 — nodes.js (which defines this) always loads before this file
      // (index.html), so the uncredited OSM fallback this used to have on a
      // missing helper was dead code.
      window._applyTilesToNodeMap(map);

      const latlngs = [];
      nodesWithLoc.forEach((n, i) => {
        const ll = [n.lat, n.lon];
        latlngs.push(ll);
        const isEnd = i === 0 || i === nodesWithLoc.length - 1;
        L.circleMarker(ll, {
          radius: isEnd ? 8 : 5,
          color: isEnd ? (i === 0 ? statusGreen() : statusRed()) : statusYellow(),
          fillColor: isEnd ? (i === 0 ? statusGreen() : statusRed()) : statusYellow(),
          fillOpacity: 0.9, weight: 2
        }).bindTooltip(esc(n.name), { permanent: false }).addTo(map);
      });

      L.polyline(latlngs, { color: statusYellow(), weight: 3, dashArray: '8,6', opacity: 0.8 }).addTo(map);
      map.fitBounds(L.latLngBounds(latlngs).pad(0.3));
    }
  }

  // #560 — mirrors the role set and pluralized keys of GetAllRoleCounts
  // (cmd/server/db.go), but tallies the rows the caller already loaded
  // instead of querying the whole `nodes` table, so the breakdown describes
  // the same region/area-filtered population as the Network Status counts
  // rendered above it. Single bounded O(n) pass; no network call. Roles
  // outside the known set (including "observer" and missing/unrecognized
  // values) are not tallied, matching GetAllRoleCounts' existing omission of
  // them from the breakdown today.
  const NODE_ROLE_BREAKDOWN_KEYS = { repeater: 'repeaters', room: 'rooms', companion: 'companions', sensor: 'sensors' };
  function nodeRoleBreakdownCounts(nodes) {
    const counts = { repeaters: 0, rooms: 0, companions: 0, sensors: 0 };
    (nodes || []).forEach(n => {
      const key = NODE_ROLE_BREAKDOWN_KEYS[n && n.role];
      if (key) counts[key]++;
    });
    return counts;
  }

  // A late response from a superseded filter or a tab change never
  // overwrites the newer render: the draw ticket (#1881, #1918).
  async function renderNodesTab(el) {
    const live = _takeDrawTicket('nodes');
    el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading node analytics…</div>';
    try {
      const rq = RegionFilter.regionQueryString() + _nodeScopeQs();
      // #902: ONE bulk /observers request (cached by CLIENT_TTL.observers)
      // lets Network Status credit a node that is a reporting observer. A
      // failed request just means no observer credit, never a failed tab.
      const [nodesResp, bulkHealth, observersResp] = await Promise.all([
        fetchAllNodes('&sortBy=lastSeen' + rq, { ttl: CLIENT_TTL.nodeList }),
        api('/nodes/bulk-health?limit=50' + rq, { ttl: CLIENT_TTL.analyticsRF }),
        api('/observers', { ttl: CLIENT_TTL.observers }).catch(() => null)
      ]);
      if (!live()) return; // superseded by a newer filter/tab change
      const observerIdx = MyMeshObservers.index(observersResp);
      const nodes = nodesResp.nodes || nodesResp;
      const myKeys = new Set(MyNodes.keys());

      // Map bulk health by pubkey
      const healthMap = {};
      bulkHealth.forEach(h => { healthMap[h.public_key] = h; });
      const enriched = nodes.filter(n => healthMap[n.public_key]).map(n => ({ ...n, health: { stats: healthMap[n.public_key].stats, heard: HeardBy.counts(healthMap[n.public_key]) } }));

      // Compute rankings
      const byPackets = [...enriched].sort((a, b) => (b.health.stats.totalTransmissions || b.health.stats.totalPackets || 0) - (a.health.stats.totalTransmissions || a.health.stats.totalPackets || 0));
      const bySnr = [...enriched].filter(n => n.health.stats.avgSnr != null).sort((a, b) => b.health.stats.avgSnr - a.health.stats.avgSnr);
      // #76: rank by observers that heard the node itself, then by relay ones.
      const byObservers = [...enriched].sort((a, b) => (b.health.heard.direct - a.health.heard.direct) || (b.health.heard.relay - a.health.heard.relay));
      const byRecent = [...enriched].filter(n => n.health.stats.lastHeard).sort((a, b) => new Date(b.health.stats.lastHeard) - new Date(a.health.stats.lastHeard));

      // Compute network status client-side from loaded nodes using the shared getNodeHealth() (#902: observer credit).
      const now = Date.now();
      let active = 0, degraded = 0, silent = 0;
      nodes.forEach(function(n) {
        const status = getNodeHealth(n.role, getHealthLastHeard(n), MyMeshObservers.reportedAt(observerIdx, n.public_key), now).status;
        if (status === 'healthy') active++;
        else if (status === 'degraded') degraded++;
        else silent++;
      });
      const totalNodes = nodesResp.total || nodes.length;
      const roleCounts = nodeRoleBreakdownCounts(nodes);
      // #560 follow-up: fetchAllNodes silently slices to its safetyCap
      // (10000 nodes by default, public/app.js). Total Nodes and the Role
      // Breakdown below both come from this same `nodes` array, so they stay
      // mutually consistent even above the cap — but presenting a truncated
      // population as complete would still be misleading. Surface it rather
      // than guess whether any given deployment can reach it.
      const nodesTruncatedNotice = nodesResp.truncated ? `
        <div role="alert" style="margin-bottom:10px;padding:10px 14px;border:1px solid var(--status-yellow);border-radius:6px;background:var(--bg-secondary,var(--bg))">
          <strong style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Node list truncated at ${nodes.length.toLocaleString()} rows</strong> — Total Nodes and Role Breakdown below may not reflect the complete filtered population.
        </div>` : '';

      function nodeLink(n) {
        return `<a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link">${esc(n.name || n.public_key.slice(0, 12))}</a>`;
      }
      function claimedBadge(n) {
        return myKeys.has(n.public_key) ? ' <span style="color:var(--link-color);font-size:10px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg> MINE</span>' : '';
      }

      // ROLE_COLORS from shared roles.js

      el.innerHTML = `
        ${nodesTruncatedNotice}
        <div class="analytics-section">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Network Status</h3>
          <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:20px">
            <div class="analytics-stat-card" style="flex:1;min-width:120px;text-align:center;padding:16px;background:var(--card-bg);border:1px solid var(--border);border-radius:8px">
              <div style="font-size:28px;font-weight:700;color:var(--status-green-text)">${active}</div>
              <div style="font-size:11px;text-transform:uppercase;color:var(--text-muted)"><span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> Active</div>
            </div>
            <div class="analytics-stat-card" style="flex:1;min-width:120px;text-align:center;padding:16px;background:var(--card-bg);border:1px solid var(--border);border-radius:8px">
              <div style="font-size:28px;font-weight:700;color:var(--status-yellow)">${degraded}</div>
              <div style="font-size:11px;text-transform:uppercase;color:var(--text-muted)"><span style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> Degraded / quiet</div>
            </div>
            <div class="analytics-stat-card" style="flex:1;min-width:120px;text-align:center;padding:16px;background:var(--card-bg);border:1px solid var(--border);border-radius:8px">
              <div style="font-size:28px;font-weight:700;color:var(--status-red)">${silent}</div>
              <div style="font-size:11px;text-transform:uppercase;color:var(--text-muted)"><span style="color:var(--status-red)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> Silent</div>
            </div>
            <div class="analytics-stat-card" style="flex:1;min-width:120px;text-align:center;padding:16px;background:var(--card-bg);border:1px solid var(--border);border-radius:8px">
              <div style="font-size:28px;font-weight:700">${totalNodes}</div>
              <div style="font-size:11px;text-transform:uppercase;color:var(--text-muted)">Total Nodes</div>
            </div>
          </div>

          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Role Breakdown</h3>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:24px">
            ${Object.entries(roleCounts).sort((a,b) => b[1]-a[1]).map(([role, count]) => {
              const c = ROLE_COLORS[role] || '#6b7280';
              return `<span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(c)) || ('background:'+c+';color:#fff')};padding:6px 12px;font-size:13px">${role}: ${count}</span>`;
            }).join('')}
          </div>

          ${myKeys.size ? `<h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg> My Claimed Nodes</h3>
          <table class="analytics-table" style="margin-bottom:24px">
            <thead><tr><th scope="col">Node</th><th scope="col">Role</th><th scope="col">Packets</th><th scope="col" title="${esc(HeardBy.SNR_TIP)}">Direct SNR</th><th scope="col" title="${esc(HeardBy.DIRECT_TIP)}">Direct observers</th><th scope="col" title="${esc(HeardBy.RELAY_TIP)}">Via relay</th><th scope="col">Last Heard</th></tr></thead>
            <tbody>
              ${enriched.filter(n => myKeys.has(n.public_key)).map(n => {
                const s = n.health.stats;
                return `<tr>
                  <td>${nodeLink(n)}</td>
                  <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[n.role]||'#6b7280')) || ('background:'+(ROLE_COLORS[n.role]||'#6b7280')+';color:#fff')}">${n.role}</span></td>
                  <td>${s.totalTransmissions || s.totalPackets || 0}</td>
                  <td>${s.avgSnr != null ? s.avgSnr.toFixed(1) + ' dB' : '—'}</td>
                  <td>${n.health.heard.direct}</td>
                  <td>${n.health.heard.relay}</td>
                  <td>${s.lastHeard ? timeAgo(s.lastHeard) : '—'}</td>
                </tr>`;
              }).join('') || '<tr><td colspan="7" class="text-muted">No claimed nodes have health data</td></tr>'}
            </tbody>
          </table>` : ''}

          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trophy"/></svg> Most Active Nodes</h3>
          <table class="analytics-table" style="margin-bottom:24px">
            <thead><tr><th scope="col">#</th><th scope="col">Node</th><th scope="col">Role</th><th scope="col">Total Packets</th><th scope="col">Packets Today</th><th scope="col">Analytics</th></tr></thead>
            <tbody>
              ${byPackets.slice(0, 15).map((n, i) => `<tr>
                <td>${i + 1}</td>
                <td>${nodeLink(n)}${claimedBadge(n)}</td>
                <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[n.role]||'#6b7280')) || ('background:'+(ROLE_COLORS[n.role]||'#6b7280')+';color:#fff')}">${n.role}</span></td>
                <td>${n.health.stats.totalTransmissions || n.health.stats.totalPackets || 0}</td>
                <td>${n.health.stats.packetsToday || 0}</td>
                <td><a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link" aria-label="Per-node analytics"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg></a></td>
              </tr>`).join('')}
            </tbody>
          </table>

          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-cell-signal-high"/></svg> Best Signal Quality</h3>
          <table class="analytics-table" style="margin-bottom:24px">
            <thead><tr><th scope="col">#</th><th scope="col">Node</th><th scope="col">Role</th><th scope="col" title="${esc(HeardBy.SNR_TIP)}">Direct SNR</th><th scope="col" title="${esc(HeardBy.DIRECT_TIP)}">Direct observers</th><th scope="col">Analytics</th></tr></thead>
            <tbody>
              ${bySnr.slice(0, 15).map((n, i) => `<tr>
                <td>${i + 1}</td>
                <td>${nodeLink(n)}${claimedBadge(n)}</td>
                <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[n.role]||'#6b7280')) || ('background:'+(ROLE_COLORS[n.role]||'#6b7280')+';color:#fff')}">${n.role}</span></td>
                <td>${n.health.stats.avgSnr.toFixed(1)} dB</td>
                <td>${n.health.heard.direct}</td>
                <td><a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link" aria-label="Per-node analytics"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg></a></td>
              </tr>`).join('')}
            </tbody>
          </table>

          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> Most Observed Nodes</h3>
          <table class="analytics-table" style="margin-bottom:24px">
            <thead><tr><th scope="col">#</th><th scope="col">Node</th><th scope="col">Role</th><th scope="col" title="${esc(HeardBy.DIRECT_TIP)}">Direct observers</th><th scope="col" title="${esc(HeardBy.RELAY_TIP)}">Via relay</th><th scope="col" title="${esc(HeardBy.SNR_TIP)}">Direct SNR</th><th scope="col">Analytics</th></tr></thead>
            <tbody>
              ${byObservers.slice(0, 15).map((n, i) => `<tr>
                <td>${i + 1}</td>
                <td>${nodeLink(n)}${claimedBadge(n)}</td>
                <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[n.role]||'#6b7280')) || ('background:'+(ROLE_COLORS[n.role]||'#6b7280')+';color:#fff')}">${n.role}</span></td>
                <td>${n.health.heard.direct}</td>
                <td>${n.health.heard.relay}</td>
                <td>${n.health.stats.avgSnr != null ? n.health.stats.avgSnr.toFixed(1) + ' dB' : '—'}</td>
                <td><a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link" aria-label="Per-node analytics"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg></a></td>
              </tr>`).join('')}
            </tbody>
          </table>

          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Recently Active</h3>
          <table class="analytics-table" style="margin-bottom:24px">
            <thead><tr><th scope="col">Node</th><th scope="col">Role</th><th scope="col">Last Heard</th><th scope="col">Packets Today</th><th scope="col">Analytics</th></tr></thead>
            <tbody>
              ${byRecent.slice(0, 15).map(n => `<tr>
                <td>${nodeLink(n)}${claimedBadge(n)}</td>
                <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[n.role]||'#6b7280')) || ('background:'+(ROLE_COLORS[n.role]||'#6b7280')+';color:#fff')}">${n.role}</span></td>
                <td>${timeAgo(n.health.stats.lastHeard)}</td>
                <td>${n.health.stats.packetsToday || 0}</td>
                <td><a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link" aria-label="Per-node analytics"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg></a></td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>`;
    } catch (e) {
      if (!live()) return;
      el.innerHTML = `<div style="padding:40px;text-align:center;color:#ff6b6b">Failed to load node analytics: ${esc(e.message)}</div>`;
    }
  }

  // ===================== MY REPEATERS (favorites monitoring dashboard) =====================
  // An at-a-glance monitor over the repeaters the operator has starred
  // (meshcore-favorites). Pure frontend aggregation over existing endpoints:
  //   /api/nodes                      relay activity + traffic/bridge scores
  //   /api/nodes/clock-skew           per-node "is the clock OK" severity
  //   /api/analytics/neighbor-graph   affinity edges, filtered to favorites
  //                                   ("throughput between my repeaters")
  function _mrSummaryCard(value, label, color) {
    return `<div class="analytics-stat-card" style="flex:1;min-width:110px;text-align:center;padding:16px;background:var(--card-bg);border:1px solid var(--border);border-radius:8px">
      <div style="font-size:26px;font-weight:700${color ? ';color:' + color : ''}">${esc(String(value))}</div>
      <div style="font-size:11px;text-transform:uppercase;color:var(--text-muted)">${esc(label)}</div>
    </div>`;
  }

  // Status is carried by colour AND text — never colour alone — so it is
  // legible to color-blind users and screen readers.
  const MR_STATUS_META = {
    active: { color: 'var(--status-green)', label: 'Active' },
    degraded: { color: 'var(--status-yellow)', label: 'Degraded' },
    silent: { color: 'var(--status-red)', label: 'Silent' },
    unknown: { color: 'var(--text-muted)', label: 'Unknown' },
  };
  function _mrStatusCell(status) {
    // Fall back to an explicit "Unknown" rather than silently mislabelling an
    // unexpected status as "Silent".
    const m = MR_STATUS_META[status] || MR_STATUS_META.unknown;
    return `<span style="display:inline-flex;gap:5px;align-items:center;white-space:nowrap"><span style="color:${m.color}" aria-hidden="true"><svg class="ph-icon"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span><span style="font-size:11px">${m.label}</span></span>`;
  }

  function _mrEmptyState() {
    return `
      <div class="analytics-section" style="text-align:center;padding:48px 24px;color:var(--text-muted)">
        <svg class="ph-icon" aria-hidden="true" style="width:40px;height:40px;opacity:0.6"><use href="/icons/phosphor-sprite.svg#ph-star"/></svg>
        <h3 style="margin:12px 0 6px">No favorite repeaters yet</h3>
        <p>Star a repeater (the <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star"/></svg> on the <a href="#/nodes" class="analytics-link">Nodes</a> page or a node's detail) to add it to your watch-list. Starred repeaters show up here for at-a-glance monitoring.</p>
      </div>`;
  }

  async function renderMyRepeatersTab(el) {
    const haveFavs = () => (typeof getFavorites === 'function' ? getFavorites() : []);
    if (!haveFavs().length) { el.innerHTML = _mrEmptyState(); return; }
    const live = _takeDrawTicket('my-repeaters');
    el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading your repeaters…</div>';
    try {
      const rq = RegionFilter.regionQueryString() + _nodeScopeQs();
      // When a region/area filter is active the node fetch is scoped, so a
      // starred repeater outside that scope won't come back. Surface that count
      // instead of silently dropping it from the watch-list (#1761 MAJOR).
      const filterActive = rq.length > 0;
      // Fetch the three sources ONCE; star toggles re-paint from this cache
      // (paint() below) instead of re-hitting the network. Trade-off: this
      // pages the full node list (up to ~10k) to keep only the starred few —
      // fine for a handful of favorites and amortized by CLIENT_TTL.nodeList
      // across tabs. If favorite counts ever grow large, switch to per-node
      // Promise.all(favs.map(pk => api('/nodes/' + pk))).
      const [nodesResp, clockData, graphData, observersResp] = await Promise.all([
        fetchAllNodes('&sortBy=lastSeen' + rq, { ttl: CLIENT_TTL.nodeList }),
        api('/nodes/clock-skew', { ttl: CLIENT_TTL.analyticsRF }).catch(() => []),
        api('/analytics/neighbor-graph?min_count=1&min_score=0', { ttl: CLIENT_TTL.analyticsRF }).catch(() => ({ nodes: [], edges: [] })),
        // #902: one cached bulk roster, for observer credit in statusOf().
        api('/observers', { ttl: CLIENT_TTL.observers }).catch(() => null),
      ]);
      if (!live()) return;
      const observerIdx = MyMeshObservers.index(observersResp);
      const allNodes = nodesResp.nodes || nodesResp;
      const clockByPk = {};
      (Array.isArray(clockData) ? clockData : []).forEach(c => { if (c && c.pubkey) clockByPk[c.pubkey] = c; });

      const now = Date.now();
      function ageOf(n) {
        const heardAt = getHealthLastHeard(n);
        const ms = heardAt ? new Date(heardAt).getTime() : 0;
        return ms ? now - ms : Infinity;
      }
      function statusOf(n) {
        const status = getNodeHealth(n.role, getHealthLastHeard(n), MyMeshObservers.reportedAt(observerIdx, n.public_key), now).status;
        return status === 'healthy' ? 'active' : status || 'silent';
      }
      const pct = v => (v != null ? (v * 100).toFixed(1) + '%' : '—');
      // #1456: prefer traffic_share_score, fall back to usefulness_score.
      const trafficOf = n => (n.traffic_share_score != null ? n.traffic_share_score : (n.usefulness_score != null ? n.usefulness_score : null));
      function roleBadge(role) {
        // Route the unknown-role fallback through ROLE_COLORS.unknown (backed by
        // --mc-role-unknown / the shared Wong palette) instead of a hard-coded
        // literal, so every swatch color flows through the CSS-variable system
        // (#1761 nit). ROLE_COLORS always resolves .unknown.
        const rc = window.ROLE_COLORS || {};
        const c = rc[role] || rc.unknown || 'var(--role-unknown, #6b7280)';
        const style = (window.aaBadgeStyle && window.aaBadgeStyle(c)) || ('background:' + c + ';color:#fff');
        return `<span class="badge" style="${style}">${esc(role)}</span>`;
      }

      // Re-renders from the cached fetch using the LIVE favorites set, so an
      // un-star drops the row with no refetch. Re-binds its stars after each
      // paint (the innerHTML reset clears listeners).
      function paint() {
        const favs = new Set(haveFavs());
        if (!favs.size) { el.innerHTML = _mrEmptyState(); return; }
        const myNodes = allNodes.filter(n => favs.has(n.public_key) && (n.role === 'repeater' || n.role === 'room'));
        const myKeys = new Set(myNodes.map(n => n.public_key));

        // Favorites the scoped fetch didn't return — with a region/area filter
        // active these are (most likely) outside the current scope. Surface the
        // count so a hidden favorite isn't silently missing (#1761 MAJOR).
        const allByPk = new Set(allNodes.map(n => n.public_key));
        // Favorites absent from the scoped fetch: usually outside the active
        // region/area filter, but the set also covers deleted/expired stars
        // and role-filtered clients — so the notice stays causally neutral
        // ("not shown with the active filter") rather than claiming a cause.
        const hiddenByFilter = [...favs].filter(pk => !allByPk.has(pk)).length;
        const filterNotice = (filterActive && hiddenByFilter > 0)
          ? `<p class="text-muted" style="display:flex;gap:6px;align-items:center"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-funnel"/></svg>${hiddenByFilter} favorite${hiddenByFilter === 1 ? '' : 's'} not shown with the active region/area filter.</p>`
          : '';

        let active = 0, degraded = 0, silent = 0, clockOk = 0, totalRelay24 = 0;
        myNodes.forEach(n => {
          const s = statusOf(n); if (s === 'active') active++; else if (s === 'degraded') degraded++; else silent++;
          const cs = clockByPk[n.public_key];
          if (cs && cs.severity === 'ok') clockOk++;
          totalRelay24 += (n.relay_count_24h || 0);
        });

        const rank = { silent: 0, degraded: 1, active: 2 };
        const sorted = myNodes.slice().sort((a, b) => {
          const d = rank[statusOf(a)] - rank[statusOf(b)];
          return d !== 0 ? d : (a.name || '').localeCompare(b.name || '');
        });

        const rowsHtml = sorted.map(n => {
          const cs = clockByPk[n.public_key];
          const clockCell = cs ? renderSkewBadge(cs.severity, currentSkewValue(cs), cs) : '<span class="text-muted">—</span>';
          const battery = n.battery_mv != null ? (n.battery_mv / 1000).toFixed(2) + ' V' : '—';
          return `<tr>
            <td>${favStar(n.public_key)}</td>
            <td><a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="analytics-link">${esc(n.name || n.public_key.slice(0, 12))}</a></td>
            <td>${roleBadge(n.role)}</td>
            <td>${_mrStatusCell(statusOf(n))}</td>
            <td>${clockCell}</td>
            <td style="text-align:right">${pct(trafficOf(n))}</td>
            <td style="text-align:right">${pct(n.bridge_score)}</td>
            <td style="text-align:right">${n.relay_count_1h != null ? n.relay_count_1h : '—'}</td>
            <td style="text-align:right">${n.relay_count_24h != null ? n.relay_count_24h : '—'}</td>
            <td>${n.last_relayed ? timeAgo(n.last_relayed) : '—'}</td>
            <td>${(n.last_heard || n.last_seen) ? timeAgo(n.last_heard || n.last_seen) : '—'}</td>
            <td style="text-align:right">${battery}</td>
          </tr>`;
        }).join('');

        const nameByPk = {};
        myNodes.forEach(n => { nameByPk[n.public_key] = n.name || n.public_key.slice(0, 12); });
        const myEdges = ((graphData && graphData.edges) || [])
          .filter(e => myKeys.has(e.source) && myKeys.has(e.target))
          .sort((a, b) => (b.score || 0) - (a.score || 0));
        let affinityHtml;
        if (!myEdges.length) {
          affinityHtml = `<p class="text-muted" style="padding:8px 0">No affinity links detected between your repeaters yet — they may be too far apart, or not enough shared traffic has been observed.</p>`;
        } else {
          affinityHtml = `<div class="analytics-table-scroll"><table class="analytics-table">
            <thead><tr><th scope="col">Link</th><th scope="col" style="text-align:right">Affinity</th><th scope="col" style="text-align:right">Packets</th><th scope="col" style="text-align:right">Avg SNR</th></tr></thead>
            <tbody>${myEdges.map(e => {
              // The affinity graph is undirected — the server marks every edge
              // bidirectional — so the link glyph is always a double arrow.
              const arrow = '&harr;';
              const snr = (e.avg_snr != null) ? e.avg_snr.toFixed(1) + ' dB' : '—';
              return `<tr>
                <td>${esc(nameByPk[e.source] || e.source.slice(0, 12))} ${arrow} ${esc(nameByPk[e.target] || e.target.slice(0, 12))}${e.ambiguous ? ' <svg class="ph-icon" role="img" aria-label="Path attribution ambiguous"><title>Path attribution ambiguous</title><use href="/icons/phosphor-sprite.svg#ph-question"/></svg>' : ''}</td>
                <td style="text-align:right">${pct(e.score)}</td>
                <td style="text-align:right">${e.weight != null ? e.weight : '—'}</td>
                <td style="text-align:right">${snr}</td>
              </tr>`;
            }).join('')}</tbody>
          </table></div>`;
        }

        // #1872: both tables carry their scroll wrapper, because a star
        // toggle repaints this tab without renderTab.
        el.innerHTML = `
          <div class="analytics-section">
            <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg> My Repeaters</h3>
            <p class="text-muted">At-a-glance monitoring over the repeaters you have starred. Un-star a row to drop it from this list.</p>
            ${filterNotice}
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:16px;margin-bottom:20px">
              ${_mrSummaryCard(myNodes.length, 'My Repeaters')}
              ${_mrSummaryCard(active, 'Active')}
              ${_mrSummaryCard(degraded, 'Degraded')}
              ${_mrSummaryCard(silent, 'Silent')}
              ${_mrSummaryCard(clockOk + ' / ' + myNodes.length, 'Clock OK')}
              ${_mrSummaryCard(totalRelay24.toLocaleString(), 'Relays (24h)')}
            </div>

            <div class="analytics-table-scroll"><table class="analytics-table" id="my-repeaters-table">
              <thead><tr>
                <th scope="col" aria-label="Favorite"></th>
                <th scope="col">Repeater</th>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Clock</th>
                <th scope="col" style="text-align:right">Traffic</th>
                <th scope="col" style="text-align:right">Bridge</th>
                <th scope="col" style="text-align:right" title="Relays in the last hour">Relays 1h</th>
                <th scope="col" style="text-align:right" title="Relays in the last 24 hours">Relays 24h</th>
                <th scope="col">Last Relayed</th>
                <th scope="col">Last Heard</th>
                <th scope="col" style="text-align:right">Battery</th>
              </tr></thead>
              <tbody>${rowsHtml || '<tr><td colspan="12" class="text-muted">None of your favorites are repeaters/rooms in this view.</td></tr>'}</tbody>
            </table></div>

            <h3 style="margin-top:28px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-graph"/></svg> Links Between My Repeaters</h3>
            <p class="text-muted">Affinity sub-graph filtered to your favorites — how much traffic flows directly between them.</p>
            ${affinityHtml}
          </div>`;

        // Live un-star: re-paint from cache (no refetch) when a star toggles.
        if (typeof bindFavStars === 'function') bindFavStars(el, paint);
      }
      paint();
    } catch (e) {
      if (!live()) return;
      el.innerHTML = `<div style="padding:40px;text-align:center;color:var(--status-red)">Failed to load your repeaters: ${esc(e.message)}</div>`;
    }
  }
  // === MY REPEATERS BLOCK END (test harness slices the renderer block to here) ===

  // ===================== REPEATER METRIC SCATTER (#672 / D, port of upstream
  // Kpa-clawbot/CoreScope PR #1760) =====================
  // Each point is a repeater (or room); the axes are two selectable metrics
  // that /api/nodes already attaches to repeater/room rows: all four #672
  // usefulness axes (bridge_score, coverage_score, redundancy_score,
  // traffic_share_score), the composite usefulness_score, plus relay
  // activity (relay_count_1h/24h) and advert_count. This view only PLOTS
  // those metrics; nothing is computed client-side.
  //
  // Traffic vs. Usefulness: upstream's PR #1760 read
  // `traffic_share_score ?? usefulness_score` into a single "traffic" axis.
  // That was harmless when it was written — at the time usefulness_score
  // was just an alias for traffic_share_score (see the historical note in
  // openapi.go). It is NOT harmless now: enrichNodeUsefulness
  // (cmd/server/usefulness_composite.go) sets traffic_share_score and the
  // real weighted composite usefulness_score
  // (0.30*bridge + 0.25*coverage + 0.25*redundancy + 0.20*traffic) together,
  // atomically, on every repeater/room row it touches — so if
  // traffic_share_score is present, usefulness_score already is too, and
  // vice versa. A "traffic share ?? usefulness" fallback would therefore
  // never actually trigger against a real row; it would only ever fire on a
  // row neither field was ever enriched on, silently mislabeling a missing
  // value as a fake "traffic share" reading of the composite. There is no
  // dead-server-version scenario where this fallback would help, so it is
  // dropped entirely: Traffic share and Usefulness are two independent
  // axes, each reading only its own field, null (not 0, not the other
  // axis's value) when absent.
  const REPEATER_METRIC_AXES = [
    { key: 'traffic',    label: 'Traffic share', score: true,  get: p => p.traffic },
    { key: 'usefulness', label: 'Usefulness',    score: true,  get: p => p.usefulness },
    { key: 'bridge',     label: 'Bridge',        score: true,  get: p => p.bridge },
    { key: 'coverage',   label: 'Coverage',      score: true,  get: p => p.coverage },
    { key: 'redundancy', label: 'Redundancy',    score: true,  get: p => p.redundancy },
    { key: 'relay1h',    label: 'Relays (1h)',   score: false, get: p => p.relay1h },
    { key: 'relay24h',   label: 'Relays (24h)',  score: false, get: p => p.relay24h },
    { key: 'adverts',    label: 'Adverts',       score: false, get: p => p.adverts },
  ];

  // _niceCeil rounds v up to a "nice" 1/2/5 x 10^n value for an axis ceiling
  // so the plot fills its area instead of squashing tiny scores against 0.
  function _niceCeil(v) {
    if (!(v > 0)) return 1;
    const pow = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / pow;
    const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nice * pow;
  }

  // Scores (0..1) render as percentages; count axes render as integers
  // (keyed on axis kind, not on whether a given tick value happens to be
  // whole — niceCeil maxima don't always divide into 5 integer steps).
  function _axisFmt(axis, v) {
    if (v == null) return '—';
    if (!axis.score) return String(Math.round(v));
    // Drop the trailing ".0" on whole-percent gridlines (0%, 20%, 40%); keep a
    // decimal only when the value actually needs it. Traffic share in
    // particular is typically well under 1% of total mesh traffic (raw
    // per-node share, not normalized) -- one decimal rounds a whole run of
    // real gridlines down to an indistinguishable "0.0%", so sub-1% values
    // get a second decimal instead of silently collapsing to zero.
    const pct = v * 100;
    if (Number.isInteger(pct)) return pct.toFixed(0) + '%';
    return pct.toFixed(pct < 1 ? 2 : 1) + '%';
  }

  // Build a concrete axis (domain [0, niceCeil(max)]) from a registry entry and
  // a precomputed data max — factored out so draw() can resolve both axes in a
  // SINGLE pass over the points instead of one full pass per axis.
  function _axisFromMax(axis, max) {
    return { key: axis.key, label: axis.label, score: axis.score, get: axis.get, min: 0, max: _niceCeil(max) };
  }

  // Resolve a metric key to a concrete axis with a domain computed from the
  // points actually being plotted. An unknown key falls back to the first axis —
  // the single source of axis-key validation (callers need not pre-check).
  function _resolveAxis(axisKey, points) {
    const axis = REPEATER_METRIC_AXES.find(a => a.key === axisKey) || REPEATER_METRIC_AXES[0];
    let max = 0;
    points.forEach(p => { const v = axis.get(p); if (v != null && v > max) max = v; });
    return _axisFromMax(axis, max);
  }

  // Map /api/nodes rows to plottable points. Pure and factored out of
  // renderRepeaterMetricsTab so the repeater/room filter and the name
  // fallback chain (name → pubkey prefix → '?') are unit-testable.
  // Traffic and usefulness are read independently -- see the block comment
  // above for why no fallback exists between them.
  function _toScatterPoints(nodes, favs) {
    return nodes
      .filter(n => n.role === 'repeater' || n.role === 'room')
      .map(n => ({
        pk: n.public_key,
        name: n.name || (n.public_key ? n.public_key.slice(0, 12) : '?'),
        role: n.role,
        fav: favs.has(n.public_key),
        traffic: n.traffic_share_score != null ? n.traffic_share_score : null,
        usefulness: n.usefulness_score != null ? n.usefulness_score : null,
        bridge: n.bridge_score != null ? n.bridge_score : null,
        coverage: n.coverage_score != null ? n.coverage_score : null,
        redundancy: n.redundancy_score != null ? n.redundancy_score : null,
        relay1h: n.relay_count_1h != null ? n.relay_count_1h : null,
        relay24h: n.relay_count_24h != null ? n.relay_count_24h : null,
        adverts: n.advert_count != null ? n.advert_count : null,
      }));
  }

  // Plotting more than this many points makes the SVG sluggish in a headless
  // browser, so large result sets get sampled down before drawing.
  const REPEATER_METRIC_POINT_CAP = 2000;

  // Deterministic proportional sampling: returns exactly min(budget, arr.length)
  // elements spread evenly across the WHOLE array (not just the head), with no
  // duplicates and nothing fabricated. index = floor(i * n / budget) is
  // strictly increasing whenever budget <= n (since n / budget >= 1), so
  // indices never repeat.
  function _sampleExact(arr, budget) {
    const n = arr.length;
    if (budget <= 0) return [];
    if (budget >= n) return arr.slice();
    const out = new Array(budget);
    for (let i = 0; i < budget; i++) {
      out[i] = arr[Math.floor(i * n / budget)];
    }
    return out;
  }

  // Single source of truth for "which points are eligible to plot" (have a
  // value for both selected axes) and "which of those actually get drawn"
  // (after capping). renderMetricScatter and the legend/favorite-count text
  // both call this with the same inputs so they can never disagree.
  function _sampleForPlot(points, xAxis, yAxis) {
    const eligible = points.filter(p => xAxis.get(p) != null && yAxis.get(p) != null);
    if (eligible.length <= REPEATER_METRIC_POINT_CAP) {
      return { eligible, shown: eligible };
    }
    // Favorites are kept ahead of non-favorites, but even they are sampled
    // down if they ALONE exceed the cap — so a pathological favorite count
    // can't blow past REPEATER_METRIC_POINT_CAP.
    let favs = eligible.filter(p => p.fav);
    const others = eligible.filter(p => !p.fav);
    if (favs.length > REPEATER_METRIC_POINT_CAP) {
      favs = _sampleExact(favs, REPEATER_METRIC_POINT_CAP);
    }
    const budget = REPEATER_METRIC_POINT_CAP - favs.length;
    const shown = favs.concat(_sampleExact(others, budget));
    return { eligible, shown };
  }

  function renderMetricScatter(points, xAxis, yAxis) {
    const w = 620, h = 380, pad = 60;
    const plotW = w - pad * 2, plotH = h - pad * 2;
    const xOf = v => pad + (v - xAxis.min) / (xAxis.max - xAxis.min || 1) * plotW;
    const yOf = v => h - pad - (v - yAxis.min) / (yAxis.max - yAxis.min || 1) * plotH;
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:420px" role="img" aria-label="Scatter plot of repeaters: ${esc(xAxis.label)} versus ${esc(yAxis.label)}"><title>Repeater metric scatter: ${esc(xAxis.label)} (x) vs ${esc(yAxis.label)} (y)</title>`;
    // Gridlines + tick labels (5 steps per axis).
    for (let i = 0; i <= 5; i++) {
      const gx = pad + plotW * i / 5;
      const gy = h - pad - plotH * i / 5;
      const xv = xAxis.min + (xAxis.max - xAxis.min) * i / 5;
      const yv = yAxis.min + (yAxis.max - yAxis.min) * i / 5;
      svg += `<line x1="${gx}" y1="${pad}" x2="${gx}" y2="${h-pad}" stroke="var(--border)" stroke-dasharray="2" opacity="0.5"/>`;
      svg += `<line x1="${pad}" y1="${gy}" x2="${w-pad}" y2="${gy}" stroke="var(--border)" stroke-dasharray="2" opacity="0.5"/>`;
      svg += `<text x="${gx}" y="${h-pad+14}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${esc(_axisFmt(xAxis, xv))}</text>`;
      svg += `<text x="${pad-6}" y="${gy+3}" text-anchor="end" font-size="9" fill="var(--text-muted)">${esc(_axisFmt(yAxis, yv))}</text>`;
    }
    // Axis lines + titles.
    svg += `<line x1="${pad}" y1="${h-pad}" x2="${w-pad}" y2="${h-pad}" stroke="var(--text-muted)" stroke-width="0.75"/>`;
    svg += `<line x1="${pad}" y1="${pad}" x2="${pad}" y2="${h-pad}" stroke="var(--text-muted)" stroke-width="0.75"/>`;
    svg += `<text x="${pad + plotW/2}" y="${h-6}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${esc(xAxis.label)}</text>`;
    svg += `<text x="14" y="${pad + plotH/2}" text-anchor="middle" font-size="11" fill="var(--text-muted)" transform="rotate(-90,14,${pad + plotH/2})">${esc(yAxis.label)}</text>`;
    // Only points with BOTH axis values present are eligible; large eligible
    // sets get sampled down to REPEATER_METRIC_POINT_CAP — see _sampleForPlot.
    const { eligible, shown } = _sampleForPlot(points, xAxis, yAxis);
    if (!eligible.length) {
      svg += `<text x="${pad + plotW / 2}" y="${pad + plotH / 2}" text-anchor="middle" font-size="12" fill="var(--text-muted)">No repeaters have values for both selected metrics.</text></svg>`;
      return svg;
    }
    // Sampling disclosure (graphical integrity): if we sampled the points
    // down, say so in-plot rather than silently hiding the rest.
    if (shown.length < eligible.length) {
      svg += `<text x="${w - pad}" y="${pad - 6}" text-anchor="end" font-size="9" fill="var(--text-muted)">showing ${shown.length} of ${eligible.length} points</text>`;
    }
    // Draw favorites last so their rings are never hidden behind other dots.
    const ordered = shown.slice().sort((a, b) => (a.fav === b.fav ? 0 : a.fav ? 1 : -1));
    // Favorite ring uses the neutral foreground colour, NOT a status colour:
    // statusYellow means "degraded" elsewhere in the dashboard, so reusing it
    // here would cross semantic wires.
    const favColor = 'var(--text)';
    ordered.forEach(p => {
      const cx = xOf(xAxis.get(p)).toFixed(1);
      const cy = yOf(yAxis.get(p)).toFixed(1);
      const color = (window.ROLE_COLORS && window.ROLE_COLORS[p.role]) || 'var(--text-muted)';
      // ' · ' separators, not '\n': SVG <title> tooltips collapse whitespace,
      // so newlines would render as a run-on string.
      const tip = `${p.name} · ${xAxis.label}: ${_axisFmt(xAxis, xAxis.get(p))} · ${yAxis.label}: ${_axisFmt(yAxis, yAxis.get(p))}`;
      // tabindex="-1": with up to 2000 points we keep them clickable but out
      // of the sequential keyboard tab order (the Nodes table is the
      // keyboard-navigable surface for per-node drill-down).
      svg += `<a href="#/nodes/${encodeURIComponent(p.pk)}/analytics" tabindex="-1"><title>${esc(tip)}</title>`;
      if (p.fav) svg += `<circle cx="${cx}" cy="${cy}" r="5.5" fill="none" stroke="${favColor}" stroke-width="1.75"/>`;
      svg += `<circle cx="${cx}" cy="${cy}" r="3" fill="${color}" opacity="0.8"/></a>`;
    });
    svg += '</svg>';
    return svg;
  }

  // === Busiest Repeaters — repeaters ranked by packets relayed ===
  // The rows and the seen-airtime cells come from public/busiest-repeaters.js,
  // which Analytics › Airtime (#1805) uses too: relay counts and seen
  // airtime from /api/nodes, a repeater that is also an observer left out
  // unless included (it reports its real TX airtime under RF Health).
  const BUSIEST_DEFAULT_ROWS = 50;

  // observerIds: lower-case observer ids, which are node public keys.
  function _busiestRepeaterRows(nodes, observerIds, sortKey, includeObservers) {
    return window.BusiestRepeaters.rows(nodes, observerIds, sortKey, includeObservers);
  }

  // A seen-airtime cell: "≥" and the flag at the limit, see busiest-repeaters.js.
  function _busiestAirtimeCell(pct) {
    const a = window.BusiestRepeaters.airtime(pct);
    if (!a) return '<span class="text-muted">—</span>';
    return `<span class="airtime-pct${a.over ? ' airtime-over' : ''}" title="${esc(window.BusiestRepeaters.AIRTIME_TITLE)}">${esc(a.text)}</span>`;
  }

  // #716: the "Relayed" columns and the Home/My Mesh "All traffic" metric
  // (MyMeshActivity.traffic24h) both describe a repeater's 24h/1h traffic but
  // count different things, so each names what IT counts rather than
  // assuming the reader will compare the two. BUSIEST_RELAYED_TITLE is this
  // table's half of that; TRAFFIC_LABEL is read from MyMeshActivity (DRY)
  // so a rename of the Home label can't silently go stale here.
  const BUSIEST_RELAYED_TITLE = 'Relayed: distinct packets this repeater forwarded (it appears as a relay hop in the observed path). Adverts are not counted. Refreshed periodically, so it can lag a few minutes behind live traffic.';
  function renderBusiestRepeatersTable(rows, sortKey, limit) {
    if (!rows.length) {
      return '<div class="text-muted" style="padding:16px">No repeater in this view relayed a packet in the last 24 hours.</div>';
    }
    const shown = limit === 'all' ? rows : rows.slice(0, BUSIEST_DEFAULT_ROWS);
    const countTh = (key, label) => `<th scope="col" style="text-align:right"${key === sortKey ? ' aria-sort="descending"' : ''}>${label}</th>`;
    // In the #206 scroll wrapper already, so a redraw keeps it. Long names
    // wrap anywhere, and busiest-repeaters-table lifts the wrapper's 480px
    // minimum: the four columns fit a phone.
    // Two header rows: the group name ("Relayed"/"Seen airtime") sits over
    // the per-window column name, which keeps the six columns inside a
    // phone screen while each column still names what it counts (#716).
    let html = '<div class="analytics-table-scroll"><table class="analytics-table busiest-repeaters-table" data-testid="busiest-repeaters-table"><thead><tr>'
      + '<th scope="col" rowspan="2" style="text-align:right;width:3em">#</th><th scope="col" rowspan="2">Repeater</th>'
      + `<th scope="colgroup" colspan="2" style="text-align:center" title="${BUSIEST_RELAYED_TITLE}">Relayed</th>`
      + `<th scope="colgroup" colspan="2" style="text-align:center" title="${esc(window.BusiestRepeaters.AIRTIME_TITLE)}">Seen airtime</th></tr><tr>`
      + countTh('24h', 'Relayed 24h') + countTh('1h', 'Relayed 1h')
      + '<th scope="col" style="text-align:right">24h</th>' + countTh('peak', 'Busiest hour') + '</tr></thead><tbody>';
    shown.forEach((r, i) => {
      const tags = (r.role === 'room' ? ' <span class="text-muted">room</span>' : '')
        + (r.observer ? ' <span class="text-muted">observer</span>' : '');
      html += `<tr><td style="text-align:right">${i + 1}</td>`
        + `<td style="overflow-wrap:anywhere"><a href="#/nodes/${encodeURIComponent(r.pk)}/analytics" class="analytics-link">${esc(r.name)}</a>${tags}</td>`
        + `<td style="text-align:right">${r.relay24h.toLocaleString()}</td>`
        + `<td style="text-align:right">${r.relay1h.toLocaleString()}</td>`
        + `<td style="text-align:right">${_busiestAirtimeCell(r.estAvg)}</td>`
        + `<td style="text-align:right">${_busiestAirtimeCell(r.estPeak)}</td></tr>`;
    });
    html += '</tbody></table></div>';
    if (rows.length > BUSIEST_DEFAULT_ROWS) {
      const label = limit === 'all' ? 'Show top ' + BUSIEST_DEFAULT_ROWS : 'Show all ' + rows.length.toLocaleString();
      html += `<div style="margin-top:6px;text-align:right"><button type="button" id="busiestLimitToggle" class="btn-link" style="font-size:12px">${label}</button></div>`;
    }
    return html;
  }

  // The nodes and observers behind Busiest Repeaters, under the Region,
  // Area and DAGI filters; Analytics › Airtime (#1805) makes the same two
  // cached calls. The observer list only marks rows; without it every
  // repeater is listed as a non-observer.
  function _loadBusiestSources() {
    const rq = RegionFilter.regionQueryString() + _nodeScopeQs();
    return Promise.all([
      fetchAllNodes('&sortBy=lastSeen' + rq, { ttl: CLIENT_TTL.nodeList }),
      api('/observers', { ttl: CLIENT_TTL.observers }).catch(() => null),
    ]);
  }

  // A superseded render drops its answer, and its error (#740 M3c F1, #1918).
  async function renderRepeaterMetricsTab(el) {
    const live = _takeDrawTicket('repeater-metrics');
    el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading repeater metrics…</div>';
    try {
      const [resp, obsResp] = await _loadBusiestSources();
      // A newer render (filter change, tab switch) owns the panel now.
      if (!live()) return;
      const nodes = resp.nodes || resp;
      const favs = new Set(typeof getFavorites === 'function' ? getFavorites() : []);
      const points = _toScatterPoints(nodes, favs);

      if (!points.length) {
        el.innerHTML = `<div class="analytics-section">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-target"/></svg> Repeater Metric Scatter</h3>
          <div class="text-muted" style="padding:24px">No repeater or room nodes in this view.</div>
        </div>`;
        return;
      }

      // Restore the last-picked axes (default Traffic share x Usefulness). A
      // stale/unknown stored key is tolerated by _resolveAxis's own fallback
      // (single validation path); the <select> then just shows its first option.
      let xKey = localStorage.getItem('meshcore-repeater-scatter-x') || 'traffic';
      let yKey = localStorage.getItem('meshcore-repeater-scatter-y') || 'usefulness';
      const opts = sel => REPEATER_METRIC_AXES.map(a => `<option value="${a.key}"${a.key === sel ? ' selected' : ''}>${esc(a.label)}</option>`).join('');

      const observerIds = window.BusiestRepeaters.observerIds(obsResp);
      let [bSort, bObs, bLimit] = restoreViewParams([BUSIEST_SORT, BUSIEST_OBSERVERS, BUSIEST_LIMIT]);
      const observerRepeaters = _busiestRepeaterRows(nodes, observerIds, bSort, true).filter(r => r.observer).length;

      el.innerHTML = `
        <div class="analytics-section">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-target"/></svg> Repeater Metric Scatter</h3>
          <p class="text-muted">Each point is a repeater or room. Pick two metrics to compare — colors follow node role, favorites are ringed. Click a point for its analytics.</p>
          <p class="text-muted" style="font-size:12px;margin-top:4px">Units — <strong>Usefulness</strong>: the #672 composite (0.30 bridge + 0.25 coverage + 0.25 redundancy + 0.20 traffic). <strong>Traffic share</strong>: % of non-advert traffic relayed. <strong>Bridge/Coverage/Redundancy</strong>: 0–100% (network-normalized). <strong>Relays (1h/24h)</strong> and <strong>Adverts</strong>: packet counts. Axes auto-scale to the data.</p>
          <div style="display:flex;gap:20px;flex-wrap:wrap;align-items:center;margin-bottom:14px">
            <label style="display:flex;gap:6px;align-items:center">X axis
              <select id="metricScatterX" class="time-window-select" aria-label="X axis metric">${opts(xKey)}</select>
            </label>
            <label style="display:flex;gap:6px;align-items:center">Y axis
              <select id="metricScatterY" class="time-window-select" aria-label="Y axis metric">${opts(yKey)}</select>
            </label>
            <span class="text-muted">${points.length} repeater${points.length === 1 ? '' : 's'}</span>
          </div>
          <div id="metricScatterPlot"></div>
          <div id="metricScatterLegend" style="display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;font-size:12px"></div>
        </div>
        <div class="analytics-section" id="busiestRepeaters">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-list-numbers"/></svg> Busiest Repeaters</h3>
          <p class="text-muted">Repeaters ranked by packets relayed: distinct non-advert packets in which the observers saw the repeater as a hop. It is a lower bound, since a packet no observer heard is not counted, and a hop sent as a short (1-byte) prefix can be credited to the wrong repeater. A repeater that is also an observer reports its real airtime under RF Health, so it is hidden here unless included.</p>
          <p class="text-muted" style="font-size:12px;margin-top:4px">This is not the same number as a repeater's "${window.MyMeshActivity.TRAFFIC_LABEL}" on Home → My Mesh: that figure also counts its own adverts and traffic addressed to or merely naming it, so it is usually larger.</p>
          <p class="text-muted" style="font-size:12px;margin-top:4px"><strong>Seen airtime</strong>: LoRa time-on-air of the relayed packets the observers saw (other nodes' adverts included), as a share of the last 24 hours and of the busiest hour in them. It is a lower bound, shown as "≥": the repeater's own adverts, direct-routed traffic and packets no observer heard are missing. Compared with repeaters that report their own airtime, the real figure was about 1.5 to 2 times higher for well-observed repeaters and up to 50 times for others. So a low value does not mean a repeater is safely under the 10% duty-cycle limit (which applies per hour); a value flagged at the limit does mean it is over.</p>
          <div style="display:flex;gap:20px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
            <label style="display:flex;gap:6px;align-items:center">Sort by
              <select id="busiestSort" class="time-window-select" aria-label="Sort busiest repeaters by">
                <option value="24h"${bSort === '24h' ? ' selected' : ''}>Relayed 24h</option>
                <option value="1h"${bSort === '1h' ? ' selected' : ''}>Relayed 1h</option>
                <option value="peak"${bSort === 'peak' ? ' selected' : ''}>Busiest hour (seen airtime)</option>
              </select>
            </label>
            <label style="display:flex;gap:6px;align-items:center">
              <input type="checkbox" id="busiestObservers"${bObs === 'show' ? ' checked' : ''}> Include observer repeaters (${observerRepeaters})
            </label>
          </div>
          <div id="busiestRepeatersTable"></div>
        </div>`;

      const busiestEl = el.querySelector('#busiestRepeatersTable');
      const busiestSort = el.querySelector('#busiestSort');
      const busiestObservers = el.querySelector('#busiestObservers');
      // Redraws only the table; the limit button is recreated each time, so
      // it is wired again here.
      function drawBusiest() {
        const rows = _busiestRepeaterRows(nodes, observerIds, bSort, bObs === 'show');
        busiestEl.innerHTML = renderBusiestRepeatersTable(rows, bSort, bLimit);
        const toggle = busiestEl.querySelector('#busiestLimitToggle');
        if (toggle) toggle.addEventListener('click', () => {
          bLimit = bLimit === 'all' ? BUSIEST_LIMIT.dflt : 'all';
          setViewParam(BUSIEST_LIMIT, bLimit);
          drawBusiest();
        });
      }
      busiestSort.addEventListener('change', () => {
        bSort = BUSIEST_SORT.allowed.indexOf(busiestSort.value) >= 0 ? busiestSort.value : BUSIEST_SORT.dflt;
        setViewParam(BUSIEST_SORT, bSort);
        drawBusiest();
      });
      busiestObservers.addEventListener('change', () => {
        bObs = busiestObservers.checked ? 'show' : 'hide';
        setViewParam(BUSIEST_OBSERVERS, bObs);
        drawBusiest();
      });
      drawBusiest();

      const plotEl = el.querySelector('#metricScatterPlot');
      const legendEl = el.querySelector('#metricScatterLegend');
      const xSel = el.querySelector('#metricScatterX');
      const ySel = el.querySelector('#metricScatterY');

      function draw() {
        // Both axes share the same point set, so compute their maxima in one
        // pass instead of a full pass per _resolveAxis call.
        const xA = REPEATER_METRIC_AXES.find(a => a.key === xSel.value) || REPEATER_METRIC_AXES[0];
        const yA = REPEATER_METRIC_AXES.find(a => a.key === ySel.value) || REPEATER_METRIC_AXES[0];
        let xMax = 0, yMax = 0;
        points.forEach(p => {
          const xv = xA.get(p); if (xv != null && xv > xMax) xMax = xv;
          const yv = yA.get(p); if (yv != null && yv > yMax) yMax = yv;
        });
        const xAxis = _axisFromMax(xA, xMax), yAxis = _axisFromMax(yA, yMax);
        plotEl.innerHTML = renderMetricScatter(points, xAxis, yAxis);
        // Same helper renderMetricScatter used above, so the legend below can
        // never disagree with what's actually drawn (points/favorites missing
        // an axis value, or dropped by sampling, don't count as "shown").
        const { eligible: plotEligible, shown: plotShown } = _sampleForPlot(points, xAxis, yAxis);
        // Legend: each role present among the plottable points, plus the
        // favorite-ring marker.
        const roles = Array.from(new Set(plotEligible.map(p => p.role)));
        let lg = roles.map(r => {
          const c = (window.ROLE_COLORS && window.ROLE_COLORS[r]) || 'var(--text-muted)';
          return `<span style="display:inline-flex;gap:6px;align-items:center"><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="${c}"/></svg>${esc(r)}</span>`;
        }).join('');
        const eligibleFavCount = plotEligible.filter(p => p.fav).length;
        const shownFavCount = plotShown.filter(p => p.fav).length;
        if (eligibleFavCount) {
          const favText = shownFavCount < eligibleFavCount
            ? `Favorites shown: ${shownFavCount} of ${eligibleFavCount} eligible`
            : `Favorites shown: ${shownFavCount}`;
          lg += `<span style="display:inline-flex;gap:6px;align-items:center"><svg width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="var(--text)" stroke-width="1.75"/></svg>${esc(favText)}</span>`;
        }
        legendEl.innerHTML = lg;
      }

      // One wiring body for both axes — a behaviour change can't miss one
      // of the two listeners.
      const wireAxis = (sel, storageKey) => sel.addEventListener('change', () => {
        try { localStorage.setItem(storageKey, sel.value); } catch (e) { /* ignore */ }
        draw();
      });
      wireAxis(xSel, 'meshcore-repeater-scatter-x');
      wireAxis(ySel, 'meshcore-repeater-scatter-y');
      draw();
    } catch (e) {
      if (!live()) return;
      el.innerHTML = `<div style="padding:40px;text-align:center;color:var(--status-red)">Failed to load repeater metrics: ${esc(e.message)}</div>`;
    }
  }
  // === REPEATER METRICS BLOCK END (test harness slices the renderer block to here) ===

  // Hop distance histogram (#1033). The server bins in km; the bin labels
  // are converted to the viewer's unit, which the heading names (a unit on
  // each of the 25 labels would overlap on a phone).
  function distHistogramSection(hist) {
    if (!hist || !Array.isArray(hist.bins)) return '';
    const buckets = hist.bins.map(b => b.count);
    const labels = hist.bins.map(b => distanceInUnit(b.x).toFixed(1));
    return `<div class="analytics-section"><h3>Hop Distance Distribution (${getDistanceUnit()})</h3>${barChart(buckets, labels, statusGreen())}</div>`;
  }

  async function renderDistanceTab(el) {
    // A new render supersedes any earlier one and its pending retry (#120).
    _leaveDistanceTab();
    const gen = _distanceGen;
    try {
      const rqs = RegionFilter.regionQueryString();
      const data = await api(withQuery('/analytics/distance', rqs), { ttl: CLIENT_TTL.analyticsRF });
      if (gen !== _distanceGen) return;   // re-rendered, switched tab or left meanwhile
      if (_distanceIsBuilding(data)) {
        const ms = _retryAfterDelayMs(data);
        el.innerHTML = '<div class="text-center text-muted" id="distanceBuilding" role="status" style="padding:40px">' +
          'Building the distance index…' +
          '<div style="font-size:12px;margin-top:8px">This runs once after the server starts. Retrying in ' + Math.round(ms / 1000) + 's.</div></div>';
        _distanceRetryTimer = setTimeout(function () {
          _distanceRetryTimer = null;
          if (gen === _distanceGen) renderDistanceTab(el);
        }, ms);
        return;
      }
      const s = data.summary;
      let html = `<div class="analytics-grid">
        <div class="stat-card"><div class="stat-value">${s.totalHops.toLocaleString()}</div><div class="stat-label">Total Hops Analyzed</div></div>
        <div class="stat-card"><div class="stat-value">${s.totalPaths.toLocaleString()}</div><div class="stat-label">Paths Analyzed</div></div>
        <div class="stat-card"><div class="stat-value">${formatDistance(s.avgDist)}</div><div class="stat-label">Avg Hop Distance</div></div>
        <div class="stat-card"><div class="stat-value">${formatDistance(s.maxDist)}</div><div class="stat-label">Max Hop Distance</div></div>
      </div>`;

      // Category stats
      const cats = data.catStats;
      const distUnitLabel = getDistanceUnit();
      html += `<div class="analytics-section"><h3>Distance by Link Type</h3><div class="analytics-table-scroll"><table class="data-table"><thead><tr><th scope="col">Type</th><th scope="col">Count</th><th scope="col">Avg (${distUnitLabel})</th><th scope="col">Median (${distUnitLabel})</th><th scope="col">Min (${distUnitLabel})</th><th scope="col">Max (${distUnitLabel})</th></tr></thead><tbody>`;
      for (const [cat, st] of Object.entries(cats)) {
        if (!st.count) continue;
        html += `<tr><td><strong>${esc(cat)}</strong></td><td>${st.count.toLocaleString()}</td><td>${formatDistance(st.avg)}</td><td>${formatDistance(st.median)}</td><td>${formatDistance(st.min)}</td><td>${formatDistance(st.max)}</td></tr>`;
      }
      html += `</tbody></table></div></div>`;

      html += distHistogramSection(data.distHistogram);

      // Distance over time
      if (data.distOverTime && data.distOverTime.length > 1) {
        html += `<div class="analytics-section"><h3>Average Distance Over Time</h3>${sparkSvg(data.distOverTime.map(d => d.avg), 'var(--accent)', 800, 120, true)}</div>`;
      }

      // Top hops leaderboard
      // #1735-view-path-followup: this used to have its own "View on map"
      // icon button (dist-map-hop, dropped a 2-point route on the main Map
      // page) alongside View Path. Two 48x48 touch-target buttons (the
      // AGENTS glove-operability floor -- can't shrink below that) crammed
      // into a dense 20-row leaderboard was consistently unreadable no
      // matter how the actions cell was positioned. View Path is a strict
      // superset of what View on map showed (same route, plus elapsed
      // time, area shading, branch legend), so the map button is gone --
      // View Path is now the only action. On a phone the ten columns are
      // still wider than the screen, so the table scrolls inside its own
      // .analytics-table-scroll wrapper, not the whole page.
      html += `<div class="analytics-section"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-trophy"/></svg> Top 20 Longest Hops</h3><div class="analytics-table-scroll"><table class="data-table"><thead><tr><th scope="col">#</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Distance (${distUnitLabel})</th><th scope="col">Type</th><th scope="col">Obs</th><th scope="col">Best SNR</th><th scope="col">Median SNR</th><th scope="col">Packet</th><th scope="col" class="col-action"><span class="sr-only">View path</span></th></tr></thead><tbody>`;
      const top20 = data.topHops.slice(0, 20);
      top20.forEach((h, i) => {
        const fromLink = h.fromPk ? `<a href="#/nodes/${encodeURIComponent(h.fromPk)}" class="analytics-link">${esc(h.fromName)}</a>` : esc(h.fromName || '?');
        const toLink = h.toPk ? `<a href="#/nodes/${encodeURIComponent(h.toPk)}" class="analytics-link">${esc(h.toName)}</a>` : esc(h.toName || '?');
        const bestSnr = h.bestSnr != null ? Number(h.bestSnr).toFixed(1) + ' dB' : '<span class="text-muted">—</span>';
        const medianSnr = h.medianSnr != null ? Number(h.medianSnr).toFixed(1) + ' dB' : '<span class="text-muted">—</span>';
        const obs = h.obsCount != null ? h.obsCount : 1;
        const pktLink = h.hash ? `<a href="#/packet/${encodeURIComponent(h.hash)}" class="analytics-link mono" style="font-size:0.85em">${esc(h.hash.slice(0, 12))}…</a>` : '—';
        const viewPathBtn = h.hash ? `<button class="btn-icon dist-view-path" data-view-path="${esc(h.hash)}" title="View path" aria-label="View path"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg></button>` : '';
        const tsTitle = h.timestamp ? `Best observation: ${h.timestamp}` : '';
        html += `<tr title="${esc(tsTitle)}"><td>${i+1}</td><td>${fromLink}</td><td>${toLink}</td><td><strong>${formatDistance(h.dist)}</strong></td><td>${esc(h.type)}</td><td>${obs}</td><td>${bestSnr}</td><td>${medianSnr}</td><td>${pktLink}</td><td class="col-action">${viewPathBtn}</td></tr>`;
      });
      html += `</tbody></table></div></div>`;

      // Top paths
      if (data.topPaths.length) {
        html += `<div class="analytics-section"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg> Top 10 Longest Multi-Hop Paths</h3><div class="analytics-table-scroll"><table class="data-table"><thead><tr><th scope="col">#</th><th scope="col">Total Distance (${distUnitLabel})</th><th scope="col">Hops</th><th scope="col">Route</th><th scope="col">Packet</th><th scope="col" class="col-action"><span class="sr-only">View path</span></th></tr></thead><tbody>`;
        data.topPaths.slice(0, 10).forEach((p, i) => {
          const route = p.hops.map(h => esc(h.fromName)).concat(esc(p.hops[p.hops.length-1].toName)).join(' → ');
          const pktLink = p.hash ? `<a href="#/packet/${encodeURIComponent(p.hash)}" class="analytics-link mono" style="font-size:0.85em">${esc(p.hash.slice(0, 12))}…</a>` : '—';
          const viewPathBtn = p.hash ? `<button class="btn-icon dist-view-path" data-view-path="${esc(p.hash)}" title="View path" aria-label="View path"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg></button>` : '';
          html += `<tr><td>${i+1}</td><td><strong>${formatDistance(p.totalDist)}</strong></td><td>${p.hopCount}</td><td style="font-size:0.9em">${route}</td><td>${pktLink}</td><td class="col-action">${viewPathBtn}</td></tr>`;
        });
        html += `</tbody></table></div></div>`;
      }

      el.innerHTML = html;

      el.querySelectorAll('.dist-view-path').forEach(btn => {
        btn.addEventListener('click', () => {
          if (window.PacketPathMap) window.PacketPathMap.open(btn.dataset.viewPath);
        });
      });
    } catch (e) {
      if (gen !== _distanceGen) return;
      el.innerHTML = `<div style="padding:40px;text-align:center;color:#ff6b6b">Failed to load distance analytics: ${esc(e.message)}</div>`;
    }
  }

function destroy() { if (window.AnalyticsDagiAreas) AnalyticsDagiAreas.leave(); _aiLeave(); _stopRolesRefresh(); _stopScopesRefresh(); _stopScopeAudit(); _stopForeignTrafficRefresh(); _stopWardrivingRefresh(); _stopAreasRefresh(); _drawTickets.retire(); _leaveDistanceTab(); _cancelLoadRetry(); _dagiPending = false; if (_regionChangeHandler) { RegionFilter.offChange(_regionChangeHandler); _regionChangeHandler = null; } if (_areaChangeHandler) { AreaFilter.offChange(_areaChangeHandler); _areaChangeHandler = null; } _mountGen++; if (_dagiChangeHandler) { DagiFilter.offChange(_dagiChangeHandler); _dagiChangeHandler = null; } if (window.DagiFilter) DagiFilter.release(document.getElementById('analyticsDagiFilter')); _analyticsData = {}; _channelData = null; if (_ngState && _ngState.animId) { cancelAnimationFrame(_ngState.animId); } _ngState = null; if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); _themeRefreshHandler = null; } }

  // Expose for testing
  if (typeof window !== 'undefined') {
    window._analyticsDistHistogram = distHistogramSection;
    window._analyticsSparkSvg = sparkSvg;
    window._analyticsRelayAirtimeCaption = RELAY_AIRTIME_CAPTION;
    window._analyticsAssignTableIds = assignAnalyticsTableIds;
    window._analyticsRenderScopesTab = renderScopesTab;
    window._analyticsWithQuery = withQuery;
    window._analyticsResolveViewParam = resolveViewParam;
    window._analyticsDecorateChannels = decorateAnalyticsChannels;
    window._analyticsBuildHashKeyMap = buildHashKeyMap;
    window._analyticsSortChannels = sortChannels;
    window._analyticsSortRows = sortAnalyticsRows;
    window._analyticsNextSort = nextAnalyticsSort;
    window._analyticsLoadChannelSort = loadChannelSort;
    window._analyticsSaveChannelSort = saveChannelSort;
    window._analyticsChannelTbodyHtml = channelTbodyHtml;
    window._analyticsChannelTheadHtml = channelTheadHtml;
    window._analyticsRenderChannelTimeline = renderChannelTimeline;
    window._analyticsRfNFColumnChart = rfNFColumnChart;
    window._analyticsRenderRelayAirtimeDumbbell = renderRelayAirtimeDumbbell;
    window._analyticsRenderPerObserverReach = renderPerObserverReach;
    window._analyticsRenderPayloadPie = renderPayloadPie;
    window._analyticsRenderMultiByteCapability = renderMultiByteCapability;
    window._analyticsRenderMultiByteAdopters = renderMultiByteAdopters;
    window._analyticsRenderHashSizes = renderHashSizes;
    window._analyticsHashStatCardsHtml = hashStatCardsHtml;
    window._analyticsRenderCollisionsFromServer = renderCollisionsFromServer;
    window._analyticsRenderHashMatrixFromServer = renderHashMatrixFromServer;
    window._analyticsCollisionScopeText = collisionScopeText;
    window._analyticsCollisionListKeep = collisionListKeep;
    window._analyticsOneByteListKeep = oneByteListKeep;
    window._analyticsTopNListKeep = topNListKeep;
    window._analyticsPrefixPanelsKeep = prefixPanelsKeep;
    // #1878: the 60 s refresh timers stop unless their tab is shown.
    window._analyticsSetCurrentTab = function (tab) { _currentTab = tab; };
    window._analyticsRenderForeignTrafficTab = renderForeignTrafficTab;
    window._analyticsStopForeignTrafficRefresh = _stopForeignTrafficRefresh;
    window._analyticsRenderWardrivingTab = renderWardrivingTab;
    window._analyticsStopWardrivingRefresh = _stopWardrivingRefresh;
    window._analyticsIataPositionBadgeHtml = iataPositionBadgeHtml;
    window._analyticsRenderAreasTab = renderAreasTab;
    window._analyticsRenderDistanceTab = renderDistanceTab;
    window._analyticsLeaveDistanceTab = _leaveDistanceTab;
    window._analyticsStopAreasRefresh = _stopAreasRefresh;
    window._analyticsComputeNodesWithoutScope = computeNodesWithoutScope;
    window._analyticsComputeRepeatersNeverRelayingScope = computeRepeatersNeverRelayingScope;
    window._analyticsHopDepthBucketStats = hopDepthBucketStats;
    window._analyticsHopDepthPercentile = hopDepthPercentile;
    window._analyticsRenderHopDepthSectionHtml = renderHopDepthSectionHtml;
    window._analyticsHopDepthTimeSeriesChartHtml = hopDepthTimeSeriesChartHtml;
    window._analyticsHopDepthLookupByPubkey = hopDepthLookupByPubkey;
    window._analyticsBridgeRepeaterPubkeySet = bridgeRepeaterPubkeySet;
    window._analyticsNodeRoleBreakdownCounts = nodeRoleBreakdownCounts;
    window._analyticsRenderNodesTab = renderNodesTab;
    window._analyticsRenderClockHealthTab = renderClockHealthTab;
  }

  // ─── Neighbor Graph Tab ─────────────────────────────────────────────────────

  let _ngState = null; // neighbor graph state

  async function renderNeighborGraphTab(el) {
    const live = _takeDrawTicket('neighbor-graph');
    el.innerHTML = `
      <div class="analytics-card" id="ngCard">
        <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-graph"/></svg> Neighbor Graph</h3>
        <div id="ngFilters" class="ng-filters" style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
          <label style="font-size:13px">Roles:
            <span id="ngRoleChecks" style="margin-left:4px"></span>
          </label>
          <label style="font-size:13px">Min Score: <input type="range" id="ngMinScore" min="0" max="100" value="70" style="width:100px;vertical-align:middle">
            <span id="ngMinScoreVal">0.70</span>
          </label>
          <label style="font-size:13px">Confidence:
            <select id="ngConfidence" class="ng-confidence-select">
              <option value="all">Show All</option>
              <option value="high">High Only</option>
              <option value="hide-ambiguous">Hide Ambiguous</option>
            </select>
          </label>
        </div>
        <div id="ngStats" class="stat-row" style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px"></div>
        <div style="position:relative;border:1px solid var(--border);border-radius:6px;overflow:hidden">
          <canvas id="ngCanvas" width="900" height="600" style="width:100%;height:600px;cursor:grab;outline-offset:2px" role="img" aria-label="Neighbor affinity graph visualization — interactive force-directed network topology" tabindex="0"></canvas>
          <div id="ngTooltip" style="position:absolute;display:none;background:var(--bg-secondary);border:1px solid var(--border);border-radius:4px;padding:6px 10px;font-size:12px;pointer-events:none;z-index:10;box-shadow:0 2px 8px rgba(0,0,0,0.2)"></div>
        </div>
        <details id="ngAccessibleList" style="margin-top:12px">
          <summary style="cursor:pointer;font-size:13px;color:var(--text-secondary)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Text-based neighbor list (accessible alternative)</summary>
          <div id="ngTextList" style="font-size:12px;max-height:300px;overflow-y:auto;padding:8px;background:var(--bg-secondary);border-radius:4px;margin-top:4px"></div>
        </details>
      </div>`;

    // Role checkboxes
    // #1715 — swatches use `.role-swatch--{role}` classes that read the
    // per-theme `--role-*` CSS tokens (public/style.css). The previous
    // inline `style="color:${ROLE_COLORS[r]}"` bypassed dark-theme
    // overrides and failed WCAG AA on #1a1a2e. Do NOT reintroduce inline
    // color hex here.
    const roles = ['repeater','companion','room','sensor'];
    const rcEl = document.getElementById('ngRoleChecks');
    roles.forEach(r => {
      rcEl.innerHTML += `<label style="font-size:12px;margin-right:8px"><input type="checkbox" data-role="${r}" checked> <span class="role-swatch role-swatch--${r}">${esc(r)}</span></label>`;
    });
    // Observer checkbox — unchecked by default (observers create hub-and-spoke noise)
    {
      rcEl.innerHTML += `<label style="font-size:12px;margin-right:8px"><input type="checkbox" data-role="observer"> <span class="role-swatch role-swatch--observer">observer</span></label>`;
    }

    // Load data
    const rqs = RegionFilter.regionQueryString();
    let graphData;
    try {
      graphData = await api(withQuery('/analytics/neighbor-graph', rqs + '&min_count=1&min_score=0'), { ttl: CLIENT_TTL.analyticsRF });
    } catch (e) {
      if (!live()) return;
      // The card is gone: a graph state left from an earlier load would be
      // restarted by theme-refresh against a canvas that is not there (#1918).
      if (_ngState && _ngState.animId) cancelAnimationFrame(_ngState.animId);
      _ngState = null;
      el.innerHTML = `<div class="analytics-card"><p class="text-muted">Failed to load neighbor graph: ${esc(e.message)}</p></div>`;
      return;
    }
    if (!live()) return;

    _ngState = createGraphState(graphData);
    // Render through the filter path so the first paint already respects the
    // default filters (observers unchecked, saved min-score) and the
    // node-count guard is evaluated against the displayed set, not the full
    // fetched graph.
    applyNGFilters();

    // Filter listeners
    // Restore saved min score from localStorage
    var savedScore = localStorage.getItem('ng-min-score');
    if (savedScore !== null) {
      document.getElementById('ngMinScore').value = savedScore;
      document.getElementById('ngMinScoreVal').textContent = (savedScore / 100).toFixed(2);
      applyNGFilters();
    }

    var ngScoreDebounce;
    document.getElementById('ngMinScore').addEventListener('input', function() {
      document.getElementById('ngMinScoreVal').textContent = (this.value / 100).toFixed(2);
      localStorage.setItem('ng-min-score', this.value);
      // Debounce the O(N+E) refilter so dragging the slider doesn't rebuild the
      // node set on every pixel (review of #1758).
      clearTimeout(ngScoreDebounce);
      ngScoreDebounce = setTimeout(applyNGFilters, 50);
    });
    document.getElementById('ngConfidence').addEventListener('change', applyNGFilters);
    rcEl.addEventListener('change', applyNGFilters);
  }

  function createGraphState(data) {
    const nodes = (data.nodes || []).map((n, i) => ({
      ...n,
      x: 450 + (Math.random() - 0.5) * 400,
      y: 300 + (Math.random() - 0.5) * 300,
      vx: 0, vy: 0,
      radius: Math.max(6, Math.min(18, 6 + (n.neighbor_count || 0)))
    }));
    const nodeIdx = {};
    nodes.forEach((n, i) => { nodeIdx[n.pubkey] = i; });
    const edges = (data.edges || []).filter(e => nodeIdx[e.source] !== undefined && nodeIdx[e.target] !== undefined);
    return {
      allNodes: nodes, allEdges: edges,
      nodes, edges, nodeIdx,
      stats: data.stats || {},
      zoom: 1, panX: 0, panY: 0,
      dragging: null, panning: false,
      hoverNode: null,
      lastMouseX: 0, lastMouseY: 0,
      cooling: 1.0, animId: null
    };
  }

  function applyNGFilters() {
    if (!_ngState) return;
    const minScore = parseInt(document.getElementById('ngMinScore').value, 10) / 100;
    const conf = document.getElementById('ngConfidence').value;
    const checkedRoles = new Set();
    document.querySelectorAll('#ngRoleChecks input:checked').forEach(cb => checkedRoles.add(cb.dataset.role));

    // Filter nodes by role
    const visibleNodes = _ngState.allNodes.filter(n => {
      const role = (n.role || 'unknown').toLowerCase();
      return checkedRoles.has(role) || role === 'unknown';
    });
    const visiblePKs = new Set(visibleNodes.map(n => n.pubkey));

    // Filter edges
    _ngState.edges = _ngState.allEdges.filter(e => {
      if (e.score < minScore) return false;
      if (conf === 'high' && (e.ambiguous || e.score < 0.5)) return false;
      if (conf === 'hide-ambiguous' && e.ambiguous) return false;
      return visiblePKs.has(e.source) && visiblePKs.has(e.target);
    });

    // Only include nodes that have at least one visible edge
    const edgeNodes = new Set();
    _ngState.edges.forEach(e => { edgeNodes.add(e.source); edgeNodes.add(e.target); });
    _ngState.nodes = visibleNodes.filter(n => edgeNodes.has(n.pubkey));

    // Rebuild index
    _ngState.nodeIdx = {};
    _ngState.nodes.forEach((n, i) => { _ngState.nodeIdx[n.pubkey] = i; });

    // A full re-anneal (cooling back to 1.0) on every filter change is
    // deliberate: the displayed node set just changed, so the prior layout
    // is stale and we want the simulation to settle the new graph. This is
    // acceptable at the current 1000-node limit; revisit if the limit grows.
    _ngState.cooling = 1.0;
    renderNGStats(_ngState);
    // Re-evaluate the node-count guard against the new filtered set and
    // (re)start or stop the force-simulation loop accordingly.
    startGraphRenderer();
  }

  function renderNGStats(st) {
    const nodes = st.nodes, edges = st.edges;
    const totalScore = edges.reduce((s, e) => s + e.score, 0);
    const avgScore = edges.length ? (totalScore / edges.length) : 0;
    const ambiguous = edges.filter(e => e.ambiguous).length;
    const resolved = edges.length ? ((edges.length - ambiguous) / edges.length * 100) : 0;
    const statsEl = document.getElementById('ngStats');
    if (!statsEl) return;
    statsEl.innerHTML = `
      <div class="stat-card"><div class="stat-value">${nodes.length}</div><div class="stat-label">Nodes</div></div>
      <div class="stat-card"><div class="stat-value">${edges.length}</div><div class="stat-label">Edges</div></div>
      <div class="stat-card"><div class="stat-value">${avgScore.toFixed(2)}</div><div class="stat-label">Avg Score</div></div>
      <div class="stat-card"><div class="stat-value">${resolved.toFixed(0)}%</div><div class="stat-label">Resolved</div></div>
      <div class="stat-card"><div class="stat-value">${ambiguous}</div><div class="stat-label">Ambiguous</div></div>`;

    // Update canvas aria-label with current graph summary
    var canvas = document.getElementById('ngCanvas');
    if (canvas) {
      canvas.setAttribute('aria-label', 'Neighbor affinity graph: ' + nodes.length + ' nodes, ' + edges.length + ' edges, ' + resolved.toFixed(0) + '% resolved. Use arrow keys to pan, +/- to zoom, 0 to reset.');
    }

    // Update accessible text list
    updateNGTextList(st);
  }

  function updateNGTextList(st) {
    var listEl = document.getElementById('ngTextList');
    if (!listEl) return;
    var nodes = st.nodes, edges = st.edges;
    if (nodes.length === 0) {
      listEl.innerHTML = '<p class="text-muted">No nodes to display.</p>';
      return;
    }
    // Build adjacency for text list
    var adj = {};
    edges.forEach(function(e) {
      if (!adj[e.source]) adj[e.source] = [];
      if (!adj[e.target]) adj[e.target] = [];
      adj[e.source].push({ pk: e.target, score: e.score, ambiguous: e.ambiguous });
      adj[e.target].push({ pk: e.source, score: e.score, ambiguous: e.ambiguous });
    });
    var nodeMap = {};
    nodes.forEach(function(n) { nodeMap[n.pubkey] = n; });
    var html = '<table style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:left;padding:4px;border-bottom:1px solid var(--border)">Node</th><th style="text-align:left;padding:4px;border-bottom:1px solid var(--border)">Role</th><th style="text-align:left;padding:4px;border-bottom:1px solid var(--border)">Neighbors</th></tr></thead><tbody>';
    nodes.slice().sort(function(a, b) { return (a.name || a.pubkey).localeCompare(b.name || b.pubkey); }).forEach(function(n) {
      var neighbors = (adj[n.pubkey] || []).map(function(nb) {
        var peer = nodeMap[nb.pk];
        var name = peer ? (peer.name || nb.pk.slice(0, 8)) : nb.pk.slice(0, 8);
        var conf = nb.ambiguous ? ' ' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' : (nb.score >= 0.5 ? ' ' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg>' : ' ' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle"/></svg>');
        return esc(name) + conf;
      }).join(', ');
      html += '<tr><td style="padding:4px;border-bottom:1px solid var(--border)">' + esc(n.name || n.pubkey.slice(0, 12)) + '</td><td style="padding:4px;border-bottom:1px solid var(--border)">' + esc(n.role || 'unknown') + '</td><td style="padding:4px;border-bottom:1px solid var(--border)">' + (neighbors || '<em>none</em>') + '</td></tr>';
    });
    html += '</tbody></table>';
    html += '<p style="margin-top:8px;font-size:11px;color:var(--text-secondary)">' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg>' + ' = high confidence (score ≥ 0.5), ' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle"/></svg>' + ' = low confidence, ' + '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' + ' = ambiguous/unresolved</p>';
    listEl.innerHTML = html;
  }

  function bindNGCanvasInteraction(canvas) {
    function canvasToGraph(cx, cy) {
      return { x: (cx - _ngState.panX) / _ngState.zoom, y: (cy - _ngState.panY) / _ngState.zoom };
    }

    function findNode(cx, cy) {
      const gp = canvasToGraph(cx, cy);
      for (let i = _ngState.nodes.length - 1; i >= 0; i--) {
        const n = _ngState.nodes[i];
        const dx = gp.x - n.x, dy = gp.y - n.y;
        if (dx * dx + dy * dy <= n.radius * n.radius) return n;
      }
      return null;
    }

    canvas.addEventListener('mousedown', function(e) {
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const n = findNode(cx, cy);
      if (n) {
        _ngState.dragging = n;
        n._pinned = true;
        canvas.style.cursor = 'grabbing';
      } else {
        _ngState.panning = true;
        canvas.style.cursor = 'grabbing';
      }
      _ngState.lastMouseX = e.clientX;
      _ngState.lastMouseY = e.clientY;
    });

    canvas.addEventListener('mousemove', function(e) {
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      if (_ngState.dragging) {
        const dx = (e.clientX - _ngState.lastMouseX) / _ngState.zoom;
        const dy = (e.clientY - _ngState.lastMouseY) / _ngState.zoom;
        _ngState.dragging.x += dx;
        _ngState.dragging.y += dy;
        _ngState.lastMouseX = e.clientX;
        _ngState.lastMouseY = e.clientY;
        _ngState.cooling = Math.max(_ngState.cooling, 0.3);
      } else if (_ngState.panning) {
        _ngState.panX += e.clientX - _ngState.lastMouseX;
        _ngState.panY += e.clientY - _ngState.lastMouseY;
        _ngState.lastMouseX = e.clientX;
        _ngState.lastMouseY = e.clientY;
      } else {
        const n = findNode(cx, cy);
        if (n !== _ngState.hoverNode) {
          _ngState.hoverNode = n;
          canvas.style.cursor = n ? 'pointer' : 'grab';
          const tip = document.getElementById('ngTooltip');
          if (n && tip) {
            tip.style.display = 'block';
            tip.style.left = (cx + 12) + 'px';
            tip.style.top = (cy - 8) + 'px';
            tip.innerHTML = `<strong>${escapeHtml(n.name || n.pubkey.slice(0, 12) + '…')}</strong><br>Role: ${escapeHtml(n.role || 'unknown')}<br>Neighbors: ${n.neighbor_count || 0}`;
          } else if (tip) {
            tip.style.display = 'none';
          }
        } else if (_ngState.hoverNode) {
          const tip = document.getElementById('ngTooltip');
          if (tip) { tip.style.left = (cx + 12) + 'px'; tip.style.top = (cy - 8) + 'px'; }
        }
      }
    });

    canvas.addEventListener('mouseup', function() {
      if (_ngState.dragging) {
        _ngState.dragging._pinned = false;
        _ngState._wasDragging = true;
      }
      _ngState.dragging = null;
      _ngState.panning = false;
      canvas.style.cursor = _ngState.hoverNode ? 'pointer' : 'grab';
    });

    canvas.addEventListener('mouseleave', function() {
      _ngState.dragging = null;
      _ngState.panning = false;
      _ngState._wasDragging = false;
      const tip = document.getElementById('ngTooltip');
      if (tip) tip.style.display = 'none';
      _ngState.hoverNode = null;
    });

    canvas.addEventListener('click', function(e) {
      if (_ngState._wasDragging) { _ngState._wasDragging = false; return; }
      if (_ngState.dragging) return;
      const rect = canvas.getBoundingClientRect();
      const n = findNode(e.clientX - rect.left, e.clientY - rect.top);
      if (n) location.hash = '#/nodes/' + n.pubkey;
    });

    canvas.addEventListener('keydown', function(e) {
      const PAN_STEP = 30, ZOOM_STEP = 1.15;
      switch (e.key) {
        case 'ArrowLeft':  _ngState.panX += PAN_STEP; e.preventDefault(); break;
        case 'ArrowRight': _ngState.panX -= PAN_STEP; e.preventDefault(); break;
        case 'ArrowUp':    _ngState.panY += PAN_STEP; e.preventDefault(); break;
        case 'ArrowDown':  _ngState.panY -= PAN_STEP; e.preventDefault(); break;
        case '+': case '=': _ngState.zoom = Math.min(10, _ngState.zoom * ZOOM_STEP); e.preventDefault(); break;
        case '-': case '_': _ngState.zoom = Math.max(0.1, _ngState.zoom / ZOOM_STEP); e.preventDefault(); break;
        case '0':           _ngState.zoom = 1; _ngState.panX = 0; _ngState.panY = 0; e.preventDefault(); break;
      }
    });

    canvas.addEventListener('wheel', function(e) {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const newZoom = Math.max(0.1, Math.min(10, _ngState.zoom * factor));
      // Zoom towards mouse position
      _ngState.panX = cx - (cx - _ngState.panX) * (newZoom / _ngState.zoom);
      _ngState.panY = cy - (cy - _ngState.panY) * (newZoom / _ngState.zoom);
      _ngState.zoom = newZoom;
    }, { passive: false });
  }

  function startGraphRenderer() {
    if (!_ngState) return;

    // Re-entrant: the filter path calls this to restart against the new node
    // set, so cancel any loop already running before deciding what to do.
    if (_ngState.animId) {
      cancelAnimationFrame(_ngState.animId);
      _ngState.animId = null;
    }
    // Re-entrancy epoch: a just-cancelled in-flight tick() (or one re-entered
    // from a microtask) must not schedule a second loop. Each run bumps the
    // epoch; tick() captures its own and early-returns once a newer run starts.
    _ngState._runEpoch = (_ngState._runEpoch || 0) + 1;
    var myEpoch = _ngState._runEpoch;

    const canvas = document.getElementById('ngCanvas');
    if (!canvas) return;
    var skipMsg = document.getElementById('ngSkipMsg');

    // Node count guard: skip the force simulation for graphs too large to
    // render usefully. Keyed off the DISPLAYED (filtered) set — _ngState.nodes
    // — NOT the full fetched graph (_ngState.allNodes), so narrowing the
    // filters re-enables rendering. The "skipped" notice has a stable id so
    // it can be toggled on the next call.
    var NODE_LIMIT = 1000;
    if (_ngState.nodes.length > NODE_LIMIT) {
      canvas.style.display = 'none';
      if (!skipMsg) {
        skipMsg = document.createElement('div');
        skipMsg.id = 'ngSkipMsg';
        skipMsg.className = 'analytics-card';
        canvas.parentNode.insertBefore(skipMsg, canvas);
      }
      // Build via textContent (never innerHTML) per the project's XSS rule —
      // these are Numbers today, but a future coercion bug must not inject. Show
      // filtered-of-total so the operator sees the rest were filtered out, not
      // lost (review of #1758).
      var ngTotal = (_ngState.allNodes || _ngState.nodes).length;
      skipMsg.textContent = '';
      var skipP = document.createElement('p');
      skipP.className = 'text-muted';
      skipP.textContent = _ngState.nodes.length + ' of ' + ngTotal + ' nodes match the current filters (limit: ' + NODE_LIMIT + '). Force simulation skipped for performance — tighten the filters to render.';
      skipMsg.appendChild(skipP);
      return;
    }
    if (skipMsg) skipMsg.remove();
    canvas.style.display = '';
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * dpr;
    canvas.height = canvas.clientHeight * dpr;
    ctx.scale(dpr, dpr);
    const W = canvas.clientWidth, H = canvas.clientHeight;

    // Interaction listeners are bound once per tab session (the #ngCanvas
    // element and _ngState persist across filter re-renders); re-attaching on
    // every applyNGFilters() would leak handlers (review of #1758). Binding
    // once also means transient flags like _wasDragging survive re-renders.
    // Hover state lives on _ngState so listeners and the draw loop agree.
    if (!_ngState._listenersBound) {
      bindNGCanvasInteraction(canvas);
      _ngState._listenersBound = true;
    }

    // Cache text color to avoid getComputedStyle every frame
    const _labelColor = cssVar('--text-primary') || '#e0e0e0';

    // Force simulation + render loop
    // Performance: 500 nodes brute-force repulsion: avg ~4ms/frame = 250fps headroom (measured Chrome 120, M1)
    var _perfFrameTimes = [], _perfLastTime = 0;
    function tick() {
      if (_ngState._runEpoch !== myEpoch) { return; } // a newer startGraphRenderer run superseded this loop
      if (!document.getElementById('ngCanvas')) { _ngState.animId = null; return; }
      var now = performance.now();
      if (_perfLastTime) _perfFrameTimes.push(now - _perfLastTime);
      _perfLastTime = now;
      if (_perfFrameTimes.length === 100) {
        var avg = _perfFrameTimes.reduce(function(a, b) { return a + b; }, 0) / 100;
        console.log('[NeighborGraph perf] avg frame time over 100 frames: ' + avg.toFixed(2) + 'ms (' + (1000 / avg).toFixed(0) + ' fps)');
        _perfFrameTimes = [];
      }
      const st = _ngState;
      const nodes = st.nodes, edges = st.edges, idx = st.nodeIdx;

      if (st.cooling > 0.001) {
        // Repulsion (all pairs — use grid for large sets, brute force for small)
        const k = 80; // repulsion constant
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            let dx = nodes[j].x - nodes[i].x;
            let dy = nodes[j].y - nodes[i].y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
            const f = k * k / d2;
            const fx = dx / Math.sqrt(d2) * f;
            const fy = dy / Math.sqrt(d2) * f;
            nodes[i].vx -= fx; nodes[i].vy -= fy;
            nodes[j].vx += fx; nodes[j].vy += fy;
          }
        }

        // Attraction along edges
        const idealLen = 120;
        for (const e of edges) {
          const si = idx[e.source], ti = idx[e.target];
          if (si === undefined || ti === undefined) continue;
          const a = nodes[si], b = nodes[ti];
          let dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const f = (d - idealLen) * 0.05 * (0.5 + e.score * 0.5);
          const fx = dx / d * f, fy = dy / d * f;
          a.vx += fx; a.vy += fy;
          b.vx -= fx; b.vy -= fy;
        }

        // Center gravity
        for (const n of nodes) {
          n.vx += (W / 2 - n.x) * 0.001;
          n.vy += (H / 2 - n.y) * 0.001;
        }

        // Apply velocities with damping
        const damping = 0.85;
        for (const n of nodes) {
          if (n._pinned) { n.vx = 0; n.vy = 0; continue; }
          n.vx *= damping * st.cooling;
          n.vy *= damping * st.cooling;
          const speed = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
          if (speed > 10) { n.vx *= 10 / speed; n.vy *= 10 / speed; }
          n.x += n.vx;
          n.y += n.vy;
        }
        st.cooling *= 0.995;
      }

      // Render
      ctx.save();
      ctx.clearRect(0, 0, W, H);
      ctx.translate(st.panX, st.panY);
      ctx.scale(st.zoom, st.zoom);

      // Edges
      for (const e of edges) {
        const si = idx[e.source], ti = idx[e.target];
        if (si === undefined || ti === undefined) continue;
        const a = nodes[si], b = nodes[ti];
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = e.ambiguous ? 'rgba(255,200,0,0.4)' : 'rgba(150,150,150,0.35)';
        ctx.lineWidth = Math.max(0.5, e.score * 4);
        if (e.ambiguous) { ctx.setLineDash([4, 4]); } else { ctx.setLineDash([]); }
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Nodes
      const roleColors = window.ROLE_COLORS || {};
      for (const n of nodes) {
        const color = roleColors[(n.role || '').toLowerCase()] || '#6b7280';
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        if (n === _ngState.hoverNode) {
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        // Label
        const label = n.name || (n.pubkey ? n.pubkey.slice(0, 8) + '…' : '');
        if (label && st.zoom > 0.4) {
          ctx.fillStyle = _labelColor;
          ctx.font = '10px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(label, n.x, n.y + n.radius + 12);
        }
      }

      ctx.restore();
      st.animId = requestAnimationFrame(tick);
    }

    _ngState.animId = requestAnimationFrame(tick);
  }

  // --- Prefix Tool ---
  let _prefixToolGen = 0; // a per-render counter, as the draw ticket
  // redraw (renderTab): theme-refresh draws the open tool again; it keeps
  // the tool until the new answer is in, and the open Network Overview and
  // "colliding slices" panels (#1878).
  async function renderPrefixTool(el, redraw) {
    const myGen = ++_prefixToolGen;
    // #1248: a re-render of the open tool (theme-refresh, once on every cold
    // load and on each customizer change) keeps the prefix the visitor typed,
    // its focus and caret, and the check result it showed.
    // #1878: a redraw keeps the tool on screen (and editable) until the new
    // answer is in, so it reads these again just before it draws (below).
    function readTyped() {
      const oldInput = el.querySelector('#ptPrefixInput');
      return oldInput ? {
        value: oldInput.value,
        focused: document.activeElement === oldInput,
        selection: [oldInput.selectionStart, oldInput.selectionEnd],
        // The text the shown result was checked for, not the input's current
        // text: the visitor may have edited it after checking.
        checked: el.querySelector('#ptCheckerResults')?.childElementCount
          ? el.querySelector('#ptCheckerResults').dataset.checked : null,
        // #1789: the place card's fields, while the visitor is in them.
        place: keptField(el.querySelector('#ptPlaceInput')),
        reach: keptField(el.querySelector('#ptReachInput')),
        // #1863: the length chosen under Generate, and the generated result
        // shown: the length it was generated for and its prefix, if any.
        genSize: el.querySelector('input[name="ptGenSize"]:checked')?.value || null,
        generated: keptGenerated(el.querySelector('#ptGenResult')),
      } : null;
    }
    function keptGenerated(res) {
      if (!res || !res.childElementCount) return null;
      return { size: parseInt(res.dataset.size) || null, prefix: res.dataset.prefix || null };
    }
    let typed = readTyped();
    function keptField(inp) {
      if (!inp || document.activeElement !== inp) return null;
      let selection = null;
      try { selection = [inp.selectionStart, inp.selectionEnd]; } catch (_) { /* type=number */ }
      return { value: inp.value, selection };
    }
    if (!redraw) el.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading prefix data…</div>';
    // #1789: a point in the address is rounded (~100 m) before anything
    // loads, so no failure below leaves the precise point there.
    const PP0 = window.PrefixPlace;
    if (PP0 && /[?&]at=/.test(location.hash)) {
      const at0 = PP0.serializeState(PP0.parseState(new URLSearchParams(location.hash.split('?')[1] || '')))
        .filter(kv => kv[0] === 'at');
      history.replaceState(null, '', PP0.withParams(location.hash, at0));
    }

    const rq = RegionFilter.regionQueryString() + _nodeScopeQs();
    const regionLabel = rq ? (new URLSearchParams(rq.slice(1)).get('region') || '') : '';

    let nodesResp, hashSizesResp;
    try {
      [nodesResp, hashSizesResp] = await Promise.all([
        fetchAllNodes('&sortBy=lastSeen' + rq, { ttl: CLIENT_TTL.nodeList }),
        // #1270: fetch CONFIGURED-hash-size counts so the Network Overview
        // tells the operational story (matching Hash Stats "By Repeaters"),
        // not just a math-only count of unique pubkey slices.
        api(withQuery('/analytics/hash-sizes', rq), { ttl: CLIENT_TTL.analyticsRF }).catch(() => null),
      ]);
    } catch (e) {
      if (myGen !== _prefixToolGen || _currentTab !== 'prefix-tool') return;
      el.innerHTML = `<div class="text-muted" role="alert" style="padding:40px">Failed to load: ${esc(e.message)}</div>`;
      return;
    }
    // A newer render (filter change, tab switch) owns the panel now.
    if (myGen !== _prefixToolGen || _currentTab !== 'prefix-tool') return;

    // Deduplicate by public_key, require at least 6 hex chars to build all 3 tiers
    const nodeMap = new Map();
    (nodesResp.nodes || nodesResp).forEach(n => {
      if (n.public_key && n.public_key.length >= 6 && !nodeMap.has(n.public_key)) {
        nodeMap.set(n.public_key, n);
      }
    });
    const allNodes = [...nodeMap.values()];
    // Only repeaters matter for prefix collisions — they relay packets using hash prefixes.
    // Companions, rooms, and sensors don't route, so their prefix collisions are harmless.
    const nodes = allNodes.filter(n => n.role === 'repeater');

    if (nodes.length === 0) {
      el.innerHTML = `<div class="analytics-card"><p class="text-muted">No repeaters in the network yet. Any prefix is available!</p></div>`;
      return;
    }

    // Build 3-tier prefix indexes: prefix (uppercase hex) -> [nodes]
    const idx = { 1: new Map(), 2: new Map(), 3: new Map() };
    nodes.forEach(n => {
      const pk = n.public_key.toUpperCase();
      [1, 2, 3].forEach(b => {
        const p = pk.slice(0, b * 2);
        if (!idx[b].has(p)) idx[b].set(p, []);
        idx[b].get(p).push(n);
      });
    });

    // Network overview stats
    const spaceSizes = { 1: 256, 2: 65536, 3: 16777216 };
    const stats = {};
    [1, 2, 3].forEach(b => {
      stats[b] = {
        usedPrefixes: idx[b].size,
        collidingPrefixes: [...idx[b].values()].filter(arr => arr.length > 1).length,
      };
    });

    // #1270: CONFIGURED-hash-size counts (operational truth) from
    // /api/analytics/hash-sizes — same source the Hash Stats tab uses.
    // distributionByRepeaters keys are stringified ints ("1","2","3").
    // "0" = no adverts observed yet, so the configured size is unknown
    // and that node doesn't count for any tier.
    const distByRepeaters = (hashSizesResp && hashSizesResp.distributionByRepeaters) || {};
    const configuredCount = {
      1: Number(distByRepeaters['1'] || 0),
      2: Number(distByRepeaters['2'] || 0),
      3: Number(distByRepeaters['3'] || 0),
    };
    const totalConfigured = configuredCount[1] + configuredCount[2] + configuredCount[3];

    // Operational collisions per tier: only consider repeaters CONFIGURED
    // for exactly this hash size. Hash Issues counts more: its 1-byte view
    // also counts repeaters set to 2 or 3 bytes, its 2-byte view those set
    // to 3 bytes (#1564, #1580).
    // n.hash_size is enriched on the /nodes payload from GetNodeHashSizeInfo.
    // #1306: keep the per-tier *node lists* per colliding slice so we can
    // surface WHICH prefixes/nodes collide (not just an aggregate count).
    const opCollisions = { 1: 0, 2: 0, 3: 0 };
    const opIdx = { 1: new Map(), 2: new Map(), 3: new Map() };
    [1, 2, 3].forEach(b => {
      nodes.forEach(n => {
        if (n.hash_size !== b) return;
        const p = n.public_key.toUpperCase().slice(0, b * 2);
        if (!opIdx[b].has(p)) opIdx[b].set(p, []);
        opIdx[b].get(p).push(n);
      });
      opCollisions[b] = [...opIdx[b].values()].filter(arr => arr.length > 1).length;
    });

    // #1306: precompute colliding slices per tier (entries with >1 node) for
    // the "Show N colliding slices →" expandable lists. THEORETICAL = across
    // every repeater's pubkey prefix (math fact). OPERATIONAL = only among
    // repeaters configured for exactly this hash size (not the Hash Issues
    // set, which adds repeaters set to a larger size: #1564, #1580).
    const collEntries = { theoretical: { 1: [], 2: [], 3: [] }, operational: { 1: [], 2: [], 3: [] } };
    [1, 2, 3].forEach(b => {
      collEntries.theoretical[b] = [...idx[b].entries()]
        .filter(([, arr]) => arr.length > 1)
        .sort((a, b2) => b2[1].length - a[1].length || a[0].localeCompare(b2[0]));
      collEntries.operational[b] = [...opIdx[b].entries()]
        .filter(([, arr]) => arr.length > 1)
        .sort((a, b2) => b2[1].length - a[1].length || a[0].localeCompare(b2[0]));
    });

    // #1306: render a "Prefix · Nodes sharing" table for a list of
    // colliding entries `[ [prefix, [node, ...]], ... ]`.
    function renderCollideTable(entries) {
      if (!entries || !entries.length) {
        return '<div class="text-muted" style="padding:8px;font-size:0.8em">No collisions.</div>';
      }
      const rows = entries.map(([prefix, arr]) => {
        const nodeLinks = arr.map(n => {
          const label = esc(n.name || n.public_key.slice(0, 10));
          return `<a href="#/nodes/${encodeURIComponent(n.public_key)}" style="color:var(--link-color);text-decoration:none">${label}</a>`;
        }).join(', ');
        return `<tr>
          <td style="padding:4px 8px;font-family:var(--mono);font-weight:600;border-bottom:1px solid var(--border);white-space:nowrap">${esc(prefix)}</td>
          <td style="padding:4px 8px;font-size:0.85em;border-bottom:1px solid var(--border)">${nodeLinks} <span class="text-muted" style="font-size:0.85em">(${arr.length})</span></td>
        </tr>`;
      }).join('');
      return `<table style="width:100%;border-collapse:collapse;font-size:0.85em">
        <thead><tr>
          <th scope="col" style="text-align:left;padding:4px 8px;border-bottom:1px solid var(--border);background:var(--bg-secondary,var(--bg))">Prefix</th>
          <th scope="col" style="text-align:left;padding:4px 8px;border-bottom:1px solid var(--border);background:var(--bg-secondary,var(--bg))">Nodes sharing it</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
    }

    // Recommendation by network size
    const totalNodes = nodes.length;
    let rec, recDetail;
    if (totalNodes < 20) {
      rec = '1-byte'; recDetail = `With only ${totalNodes} repeaters, 1-byte prefixes have low collision risk.`;
    } else if (totalNodes < 500) {
      rec = '2-byte'; recDetail = `With ${totalNodes} repeaters, 2-byte prefixes are recommended to avoid collisions.`;
    } else {
      rec = '2-byte'; recDetail = `With ${totalNodes} repeaters, 2-byte prefixes are strongly recommended.`;
    }

    // URL params for pre-fill / auto-run
    const hashParams = new URLSearchParams((location.hash.split('?')[1] || ''));
    if (redraw) typed = readTyped();
    const initPrefix = typed ? typed.value : (hashParams.get('prefix') || '');
    const initGenerate = hashParams.get('generate') || '';
    const initGenSize = (typed && typed.genSize) || initGenerate;

    // #1789: the place (a picked node, or a point from the address) and the
    // reach. The logic is prefix-place.js; a point never leaves the page.
    const PP = window.PrefixPlace || null;
    const place = PP ? PP.parseState(hashParams) : null;
    // #1807: 50 km by default, never above the site's hop distance limit.
    const defaultReach = PP ? PP.defaultReachKm(window.MAX_HOP_DIST) : 0;
    const siteReach = PP ? PP.siteReachKm(window.MAX_HOP_DIST) : 0;
    const placePicker = !!(PP && window.OwnPacketsPicker && window.OwnPackets);
    const placeCard = PP ? `
      <div class="analytics-card pt-place" id="ptPlace">
        <h3 style="margin-top:0">Near a place <span class="text-muted" style="font-size:0.7em;font-weight:normal">optional</span></h3>
        <p class="text-muted" style="margin-top:0;font-size:0.9em">Pick a node to stand next to. The check and the generator then look at the repeaters within reach of it, not at every repeater.</p>
        <div style="display:flex;gap:8px 12px;align-items:flex-end;flex-wrap:wrap">
          ${placePicker ? `<div style="display:flex;flex-direction:column;gap:4px;flex:1;min-width:200px">
            <label for="ptPlaceInput" style="font-size:0.85em">Node</label>
            <div class="node-filter-wrap mine-filter-wrap" id="ptPlaceWrap" style="display:flex">
              <input type="text" id="ptPlaceInput" class="pt-place-input" placeholder="Name or key…" autocomplete="off"
                role="combobox" aria-expanded="false" aria-controls="ptPlaceDropdown" aria-autocomplete="list" aria-activedescendant="">
              <div class="node-filter-dropdown hidden" id="ptPlaceDropdown" role="listbox" aria-label="Nodes"></div>
            </div>
          </div>` : ''}
          <div style="display:flex;flex-direction:column;gap:4px">
            <label for="ptReachInput" style="font-size:0.85em">Reach (km)</label>
            <input type="number" id="ptReachInput" class="pt-place-input pt-reach-input" min="${PP.REACH_MIN_KM}" max="${PP.REACH_MAX_KM}" step="1" inputmode="numeric"
              value="${place.reach || defaultReach}" aria-describedby="ptReachHint">
          </div>
          <button type="button" id="ptPlaceClear" class="pt-place-btn" hidden
            style="padding:6px 14px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:4px;cursor:pointer;font-size:0.9em">Clear place</button>
        </div>
        <p id="ptReachHint" class="text-muted" style="font-size:0.8em;margin:6px 0 0">Default ${defaultReach} km${defaultReach < siteReach ? ` (this site's hop distance limit is ${siteReach} km)` : ': this site\'s hop distance limit'}.</p>
        <div id="ptPlaceStatus" style="margin-top:10px;font-size:0.88em"></div>
        <p id="ptPlaceAnnounce" class="sr-only" aria-live="polite"></p>
      </div>` : '';

    const regionNote = regionLabel
      ? `<p class="text-muted" style="font-size:0.85em;margin:4px 0 0">Showing data for region: <strong>${esc(regionLabel)}</strong>. <a href="#/analytics?tab=prefix-tool" style="color:var(--link-color)">Check all repeaters →</a></p>`
      : '';

    const panels = redraw ? prefixPanelsKeep(el) : null;
    if (panels) pauseScrollAnchoring();
    el.innerHTML = `
      <div class="analytics-card" id="ptOverview">
        <div style="display:flex;align-items:center;gap:8px;cursor:pointer;user-select:none" id="ptOverviewToggle">
          <span id="ptOverviewChevron" class="pt-overview-chevron" style="color:var(--text-muted);transition:transform 0.2s;display:inline-flex;align-items:center"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-right"/></svg></span>
          <h3 style="margin:0">Network Overview</h3>
        </div>
        <div id="ptOverviewBody" style="display:none">
          ${regionNote}
          <div style="display:flex;gap:12px;flex-wrap:wrap;margin:12px 0 16px">
            <div class="analytics-stat-card" style="flex:1;min-width:110px">
              <div class="analytics-stat-label">Total repeaters</div>
              <div class="analytics-stat-value">${totalNodes.toLocaleString()}</div>
              <div class="text-muted" style="font-size:0.78em;margin-top:4px">
                ${totalConfigured.toLocaleString()} with known hash size
              </div>
            </div>
            ${[1, 2, 3].map(b => {
              // #1270: PRIMARY = configured-for-this-size repeater count
              // (operational truth, matches Hash Stats "By Repeaters").
              // SECONDARY = math fact (unique pubkey slices). OPERATIONAL
              // address conflicts = colliding slices among configured-for-this-size repeaters only.
              const cfg = configuredCount[b];
              const opC = opCollisions[b];
              const theoC = stats[b].collidingPrefixes;
              const borderVar = opC > 0 ? 'var(--status-red)' : 'var(--border)';
              // #1306: replace bare "collisions" with "address conflicts" to
              // distinguish theoretical/would-collide-if-used from packet-
              // traffic-observed collisions shown on the Hash Issues tab.
              const opLine = opC === 0
                ? `<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No address conflicts among configured repeaters</span>`
                : `<span style="color:var(--status-red)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> ${opC} address conflict${opC !== 1 ? 's' : ''} among configured repeaters (would-collide-if-used)</span>`;
              // #1306: expandable WHICH-collides toggles (op + theoretical)
              const opEntries = collEntries.operational[b];
              const theoEntries = collEntries.theoretical[b];
              const opTogId = `ptCollOp${b}`;
              const theoTogId = `ptCollTheo${b}`;
              const opToggle = opC > 0 ? `
                <div style="margin-top:6px">
                  <button type="button" class="pt-collide-toggle-btn" data-pt-collide-toggle="op-${b}" data-target="${opTogId}"
                    aria-expanded="false"
                    style="background:none;border:none;color:var(--link-color);cursor:pointer;font-size:0.82em;padding:0">
                    Show ${opC} colliding slice${opC !== 1 ? 's' : ''} →
                  </button>
                  <div id="${opTogId}" data-pt-collide-panel="op-${b}" style="display:none;margin-top:6px;max-height:400px;overflow-y:auto;border:1px solid var(--border);border-radius:4px;background:var(--bg)">
                    ${renderCollideTable(opEntries)}
                  </div>
                </div>` : '';
              const theoToggle = theoC > 0 ? `
                <div style="margin-top:4px">
                  <button type="button" class="pt-collide-toggle-btn" data-pt-collide-toggle="theo-${b}" data-target="${theoTogId}"
                    aria-expanded="false"
                    style="background:none;border:none;color:var(--link-color);cursor:pointer;font-size:0.78em;padding:0">
                    Show ${theoC} would-collide slice${theoC !== 1 ? 's' : ''} (across all repeaters) →
                  </button>
                  <div id="${theoTogId}" data-pt-collide-panel="theo-${b}" style="display:none;margin-top:6px;max-height:400px;overflow-y:auto;border:1px solid var(--border);border-radius:4px;background:var(--bg)">
                    ${renderCollideTable(theoEntries)}
                  </div>
                </div>` : '';
              return `
            <div class="analytics-stat-card" style="flex:1;min-width:170px;border-color:${borderVar}">
              <div class="analytics-stat-label">${b}-byte prefixes</div>
              <div class="analytics-stat-value" style="font-size:1em"
                   data-pt-configured="${b}" data-value="${cfg}">
                ${cfg.toLocaleString()}
                <span class="text-muted" style="font-size:0.7em"> of ${totalNodes.toLocaleString()} repeaters configured</span>
              </div>
              <div style="font-size:0.82em;margin-top:4px">${opLine}</div>
              ${opToggle}
              <div class="text-muted" style="font-size:0.72em;margin-top:6px;border-top:1px dashed var(--border);padding-top:4px">
                <em>Theoretical:</em> ${stats[b].usedPrefixes.toLocaleString()} unique ${b}-byte slice${stats[b].usedPrefixes !== 1 ? 's' : ''}
                across all repeater pubkeys (of ${spaceSizes[b].toLocaleString()} possible)${theoC > 0 ? ` — ${theoC} would-collide if every repeater used ${b}-byte` : ''}
              </div>
              ${theoToggle}
            </div>`;
            }).join('')}
          </div>
          <div style="background:var(--bg-secondary,var(--bg));border:1px solid var(--accent);border-radius:6px;padding:10px 14px;margin-bottom:12px;font-size:0.85em">
            <strong>ℹ️ Theoretical vs observed:</strong> These are <em>theoretical address conflicts</em> that would occur IF all repeaters used this hash size (would-collide-if-used). For collisions <em>actually observed in packet traffic</em>, see the <a href="#/analytics?tab=collisions" style="color:var(--link-color)">Hash Issues</a> tab.
          </div>
          <div style="background:var(--bg-secondary,var(--bg));border:1px solid var(--border);border-radius:6px;padding:10px 14px;margin-bottom:12px">
            <strong>Recommendation: ${rec} prefixes</strong> — ${recDetail}
            <span class="text-muted" style="font-size:0.8em;display:block;margin-top:4px">Hash size is configured per-node in firmware. Changing requires reflashing.</span>
          </div>
          <div style="background:var(--bg-secondary,var(--bg));border:1px solid var(--border);border-radius:6px;padding:10px 14px;font-size:0.85em">
            <strong>ℹ️ About these numbers:</strong> The primary count is how many repeaters are <em>configured</em> for each hash size (their advertised path hash byte length), matching the
            <a href="#/analytics?tab=hashsizes" style="color:var(--link-color)">Hash Stats</a> tab. Address conflicts (would-collide-if-used) count colliding slices among repeaters configured for exactly that hash size. The
            <a href="#/analytics?tab=collisions" style="color:var(--link-color)">Hash Issues</a> tab counts collisions <em>actually observed in packet traffic</em>, and counts more repeaters: its 1-byte view also counts repeaters set to 2 or 3 bytes, and its 2-byte view repeaters set to 3 bytes, because a repeater still answers to its first bytes when a packet uses a shorter path size. The <em>theoretical</em> line shows the math fact: how many distinct slices appear when every repeater pubkey is truncated to N bytes, regardless of configured hash size.
          </div>
        </div>
      </div>

      <div class="analytics-card" id="ptChecker">
        <h3 style="margin-top:0">Check a Prefix</h3>
        <p class="text-muted" style="margin-top:0;font-size:0.9em">Enter a 1-byte (2 hex chars), 2-byte (4 hex chars), or 3-byte (6 hex chars) prefix — or paste a full public key.</p>
        <div style="display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap">
          <input id="ptPrefixInput" class="pt-prefix-input" type="text" placeholder="e.g. A3F1" maxlength="64"
            value="${esc(initPrefix)}">
          <button id="ptCheckBtn" class="btn-active-accent" style="padding:6px 16px;border:none;border-radius:4px;cursor:pointer;font-size:0.95em">Check</button>
        </div>
        <div id="ptCheckerResults" style="margin-top:14px"></div>
      </div>

      <div class="analytics-card" id="ptGenerator">
        <h3 style="margin-top:0">Generate Available Prefix</h3>
        <p class="text-muted" id="ptGenIntro" style="margin-top:0;font-size:0.9em">Find a prefix with zero current collisions.</p>
        <p class="text-muted" style="margin:4px 0 10px;font-size:0.82em">
          <span aria-hidden="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-prohibit"/></svg></span>
          <strong>0x00 and 0xFF excluded</strong> as a first byte — the MeshCore firmware keygen routine re-rolls identities whose <code>pub_key[0]</code> is <code>00</code> or <code>FF</code>, so by convention you should not see those prefixes on real nodes (see
          <a href="https://github.com/meshcore-dev/MeshCore/blob/8ede7641/examples/simple_repeater/main.cpp#L83"
             target="_blank" rel="noopener noreferrer" style="color:var(--link-color)">simple_repeater/main.cpp:83</a>).
        </p>
        <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="ptGenSize" value="1" ${initGenSize === '1' ? 'checked' : ''}> 1-byte
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="ptGenSize" value="2" ${initGenSize !== '1' && initGenSize !== '3' ? 'checked' : ''}> 2-byte
            <span class="text-muted" style="font-size:0.8em">(recommended)</span>
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="ptGenSize" value="3" ${initGenSize === '3' ? 'checked' : ''}> 3-byte
          </label>
          <button id="ptGenBtn" class="btn-active-accent" style="padding:6px 16px;border:none;border-radius:4px;cursor:pointer;font-size:0.95em">Generate</button>
        </div>
        <div id="ptGenResult"></div>
        <div style="margin-top:14px;padding:10px 14px;border:1px solid var(--accent);border-radius:6px;background:var(--bg-secondary,var(--bg));font-size:0.88em">
          <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-book-open"/></svg> <strong>New to multi-byte prefixes?</strong>
          <a href="https://github.com/meshcore-dev/MeshCore/blob/main/docs/faq.md#39-q-what-is-multibyte-support-what-do-1-byte-2-byte-3-byte-adverts-and-messages-mean"
            target="_blank" rel="noopener noreferrer" style="color:var(--link-color);margin-left:4px">
            Read the MeshCore FAQ on multi-byte support →
          </a>
        </div>
      </div>
${placeCard}`;

    // --- Helpers ---
    // extra: constant-text HTML after the entry (#1789: distance, reason).
    function nodeEntry(n, extra) {
      const name = esc(n.name || n.public_key.slice(0, 12));
      const role = n.role ? `<span class="text-muted" style="font-size:0.82em">${esc(n.role)}</span>` : '';
      const hs = n.hash_size ? ` <span class="text-muted" style="font-size:0.78em">${n.hash_size}B hash</span>` : '';
      const when = n.last_seen ? ` <span class="text-muted" style="font-size:0.8em">${(typeof formatAbsoluteTimestamp === 'function') ? formatAbsoluteTimestamp(n.last_seen) : new Date(n.last_seen).toLocaleDateString()}</span>` : '';
      return `<div style="padding:3px 0"><a href="#/nodes/${encodeURIComponent(n.public_key)}" class="analytics-link">${name}</a> ${role}${hs}${when}${extra || ''}</div>`;
    }

    // --- #1789 place ---
    const allByKey = new Map(allNodes.map(n => [n.public_key.toLowerCase(), n]));
    let graphEdges = null;   // the neighbour graph's edges once loaded
    let graphState = 'idle'; // idle | loading | ok | failed
    let placeCtx;            // cached activePlace(); undefined = recompute
    const fmtKm = km => (window.GeoDistance ? GeoDistance.formatKm(km) : Math.round(km) + ' km');
    const scopeWords = regionLabel ? `the ${totalNodes.toLocaleString()} repeaters in region ${esc(regionLabel)}`
      : rq ? `the ${totalNodes.toLocaleString()} repeaters the filters leave in` : `all ${totalNodes.toLocaleString()} repeaters`;
    let genKeep = null;      // a shown prefix to keep while still free
    const netClassified = PP ? PP.allInReach(nodes) : null; // no place: every repeater of the list (#1959)
    let genPending = null;   // #1863: a result a redraw puts back once the place can be judged

    // The active place, classified, or null (no place: the tool as before).
    function activePlace() {
      if (placeCtx !== undefined) return placeCtx;
      placeCtx = null;
      if (!place || (!place.near && !place.at)) return null;
      const reachKm = place.reach || defaultReach;
      let ctx;
      if (place.near) {
        const n = allByKey.get(place.near);
        if (!n) return null; // not in the list (or hidden): no place
        const position = PP.hasPosition(n) ? { lat: Number(n.lat), lon: Number(n.lon) } : null;
        // No position and no heard neighbours (yet): nothing can be judged.
        if (!position && graphState !== 'ok') return null;
        const hops = graphEdges ? PP.twoHopNeighbours(graphEdges, place.near) : null;
        ctx = { node: n, position, hops, reachKm };
      } else {
        ctx = { node: null, position: place.at, hops: null, reachKm };
      }
      ctx.selfKey = ctx.node ? ctx.node.public_key : null;
      ctx.classified = PP.classify(nodes, ctx);
      placeCtx = ctx;
      return ctx;
    }

    // The place in words (escaped): the node's name, or the rounded point.
    function placeWhere(ctx) {
      return ctx.node
        ? `<strong>${esc(ctx.node.name || ctx.node.public_key.slice(0, 12))}</strong>`
        : `a point on the map (${ctx.position.lat.toFixed(3)}, ${ctx.position.lon.toFixed(3)})`;
    }

    // Why a repeater counts as in reach, or how far it is. Constant text.
    function placeReason(r, ctx) {
      if (r.self) return ' <span class="text-muted" style="font-size:0.8em" data-pt-reason="picked">· the picked node</span>';
      const parts = [];
      if (r.byDistance) parts.push(`within ${ctx.reachKm} km (${fmtKm(r.km)})`);
      if (r.byNeighbours) parts.push(`heard neighbour, ${r.hops} hop${r.hops !== 1 ? 's' : ''}`);
      // An outside row never shows the reach itself (11.1 km, not 11 km).
      if (!r.byDistance && r.km != null) parts.push(PP.distanceText(r.km, ctx.reachKm, fmtKm));
      if (!parts.length) return '';
      return ` <span class="text-muted" style="font-size:0.8em" data-pt-reason="${r.byDistance ? 'distance' : ''}${r.byDistance && r.byNeighbours ? '+' : ''}${r.byNeighbours ? 'neighbours' : ''}">· ${parts.join(' · ')}</span>`;
    }

    function placeGroup(rows, title, kind, ctx) {
      if (!rows.length) return '';
      return `<div data-pt-group="${kind}" style="margin-top:6px">
        <div class="text-muted" style="font-size:0.8em;font-weight:600">${title} (${rows.length})</div>
        <div style="font-size:0.85em;max-height:140px;overflow-y:auto">${rows.map(r => nodeEntry(r.node, placeReason(r, ctx))).join('')}</div>
      </div>`;
    }

    // The holders of one prefix at the place: in reach, outside (nearest
    // first) and without a position (not judged).
    function placeHoldersHtml(h, ctx) {
      return placeGroup(h.reach, 'Within reach', 'reach', ctx)
        + placeGroup(h.far, 'Outside reach, nearest first', 'far', ctx)
        + placeGroup(h.unknown, ctx.position ? 'No position known: distance not judged'
          : 'Not judged: the picked node has no position, and these are not heard neighbours', 'unknown', ctx);
    }

    // #1959: the first byte of a 2- or 3-byte prefix, judged by the 1-byte
    // rule (in reach, or no known position; no place: every repeater of the
    // list). Packets with a 1-byte hash carry only that byte, so only they can
    // mistake a repeater sharing it for the prefix's owner. '' for 1 byte.
    // cls: classified (place) or netClassified; leastShared: no first byte is
    // free, so this one is among the least shared.
    function firstByteHtml(prefix, b, cls, ctx, exceptKey, leastShared) {
      if (b < 2 || !PP) return '';
      const fb = prefix.slice(0, 2);
      const h = PP.holders(cls, fb, 1, exceptKey || null);
      const v = PP.verdict(h);
      const plural = (k, one, many) => (k === 1 ? one : many);
      const caveat = 'Packets with 1-byte hashes carry only the first byte, so only they can mistake one of these repeaters for yours.';
      const code = `<code class="mono">${fb}</code>`;
      const where = ctx ? 'in reach of the place or with no known position' : 'in the list';
      let line, list = '';
      if (v.kind === 'free') {
        line = `<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> The first byte ${code} is free too: no repeater ${where} starts with it.</span>`;
      } else if (v.kind === 'taken') {
        const names = h.reach.slice(0, 3).map(r => esc(r.node.name || r.node.public_key.slice(0, 12))).join(', ');
        line = `<span style="font-weight:600"><svg class="ph-icon" aria-hidden="true" style="color:var(--status-yellow)"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> The first byte ${code} is also used by ${v.count} ${plural(v.count, 'repeater', 'repeaters')} ${ctx ? 'in reach' : 'in the list'}${ctx ? ' (nearest: ' : ' (e.g. '}${names}).</span> ${leastShared ? 'No first byte is free here, so this one is among the least shared. ' : ''}${caveat}`;
        list = ctx ? placeGroup(h.reach, 'Within reach', 'reach', ctx) + placeGroup(h.unknown, 'No position known: distance not judged', 'unknown', ctx)
          : `<div style="font-size:0.85em;max-height:140px;overflow-y:auto">${h.reach.map(r => nodeEntry(r.node)).join('')}</div>`;
      } else {
        line = `<span style="font-weight:600"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> The first byte ${code}: ${v.count} ${plural(v.count, 'repeater', 'repeaters')} with no known distance ${plural(v.count, 'starts', 'start')} with it, not judged.</span> ${leastShared ? 'No first byte is free here, so this one is among the least shared. ' : ''}${caveat}`;
        list = ctx ? placeGroup(h.unknown, 'No position known: distance not judged', 'unknown', ctx) : '';
      }
      return `<div data-pt-first-byte="${v.kind}" style="margin-top:8px;font-size:0.9em"><div>${line}</div>${list}</div>`;
    }

    function renderPlaceStatus() {
      const st = document.getElementById('ptPlaceStatus');
      if (!st) return;
      const clearBtn = document.getElementById('ptPlaceClear');
      if (clearBtn) clearBtn.hidden = !(place.near || place.at);
      const ctx = activePlace();
      const genIntro = document.getElementById('ptGenIntro');
      if (genIntro) genIntro.textContent = ctx ? 'Find a prefix no repeater within reach of the place uses.' : 'Find a prefix with zero current collisions.';
      const reachInput = document.getElementById('ptReachInput');
      if (reachInput) reachInput.disabled = !!(ctx && ctx.node && !ctx.position);
      const announce = document.getElementById('ptPlaceAnnounce');
      if (!ctx) {
        const n = place.near ? allByKey.get(place.near) : null;
        const name = n ? `<strong>${esc(n.name || n.public_key.slice(0, 12))}</strong>` : '';
        st.innerHTML = !place.near
          ? `<p class="text-muted" style="margin:0">No place picked: the tool checks against ${scopeWords}.</p>`
          : !n
            ? `<p style="margin:0;color:var(--status-yellow)">That node is not in this list${rq ? ' (the filters may leave it out)' : ''}. The tool checks against ${scopeWords}.</p>`
            : graphState === 'loading' || graphState === 'idle'
              ? `<p class="text-muted" style="margin:0">${name} has no position: loading its heard neighbours…</p>`
              : `<p style="margin:0;color:var(--status-yellow)">${name} has no position, and its heard neighbours could not be loaded: nothing near it can be judged. The tool checks against ${scopeWords}.</p>`;
        st.dataset.place = '';
        if (announce && announce.textContent) announce.textContent = '';
        return;
      }
      const s = PP.summary(ctx.classified, nodes);
      const where = placeWhere(ctx);
      const rules = [];
      if (ctx.position) rules.push(`within ${ctx.reachKm} km of it`);
      if (ctx.node && graphState === 'ok') rules.push('heard within two hops of it in the neighbour graph');
      const notes = [];
      if (ctx.node && !ctx.position) notes.push('This node has no position: only heard neighbours count.');
      if (ctx.node && graphState === 'loading') notes.push('Loading heard neighbours…');
      if (ctx.node && graphState === 'failed') notes.push('Heard neighbours could not be loaded: only distance counts.');
      st.dataset.place = ctx.node ? 'node' : 'point';
      const unknownWords = ctx.position
        ? 'with no position known (counted as neither; the generator leaves their prefixes out)'
        : 'not judged (the picked node has no position; the generator leaves their prefixes out)';
      // The two numbers and the radio line; the rest in "How it is judged"
      // (kept open across redraws once the reader opened it).
      const howOpen = !!st.querySelector('details.pt-place-how[open]');
      // #1807: the careful count first; the first bytes it leaves out only
      // because repeaters with no known position (or, for a picked node
      // without one, no known distance) hold them, next to it; not shown
      // when there are none.
      const only = s.heldOnlyUnknown;
      const onlyWords = only > 0
        ? ` · <span data-pt-held-unknown="${only}">${only} more ${only === 1 ? 'is' : 'are'} held only by repeaters with no known ${ctx.position ? 'position' : 'distance'}</span>`
        : '';
      st.innerHTML = `
        <div style="display:flex;gap:8px 16px;flex-wrap:wrap;margin:0 0 6px">
          <span data-pt-free-here="${s.freeHere}"><strong>${s.freeHere}</strong> first byte${s.freeHere === 1 ? '' : 's'} free near here${onlyWords}</span>
          <span data-pt-free-network="${s.freeNetwork}" class="text-muted"><strong>${s.freeNetwork}</strong> of ${s.freeTotal} free across ${scopeWords}</span>
        </div>
        <p class="text-muted" style="margin:0 0 6px;font-size:0.9em">"In reach" is distance or heard neighbours, not a radio calculation: a repeater inside it may not hear the place, and one outside it may.</p>
        <details class="pt-place-how"${howOpen ? ' open' : ''}>
          <summary style="cursor:pointer">How it is judged</summary>
          <p style="margin:6px 0">Near ${where}. A repeater counts as in reach when it is ${rules.join(', or ')}.${rq ? ' Repeaters the filters leave out are not checked.' : ''}</p>
          ${notes.map(t => `<p class="text-muted" style="margin:0 0 6px">${t}</p>`).join('')}
          <p class="text-muted" style="margin:0" data-pt-counts="${s.reachCount},${s.farCount},${s.unknownCount}">${s.reachCount} in reach · ${s.farCount} outside reach · ${s.unknownCount} ${unknownWords}</p>
        </details>`;
      // One short line for screen readers, only when it changes.
      const said = `${s.freeHere} first byte${s.freeHere === 1 ? '' : 's'} free near here${only > 0 ? `, ${only} more held only by repeaters with no known ${ctx.position ? 'position' : 'distance'}` : ''}, ${s.reachCount} repeaters in reach.`;
      if (announce && announce.textContent !== said) announce.textContent = said;
    }

    function loadGraph() {
      if (graphState !== 'idle') return;
      graphState = 'loading';
      api('/analytics/neighbor-graph', { ttl: CLIENT_TTL.analyticsRF }).then(d => {
        graphEdges = (d && d.edges) || [];
        graphState = 'ok';
      }, () => { graphState = 'failed'; }).then(() => {
        if (myGen !== _prefixToolGen || _currentTab !== 'prefix-tool') return;
        placeChanged(false);
      }).catch(e => console.error('Prefix Tool: place update failed', e));
    }

    // After a place, reach or graph change: the address, the status and
    // the results shown (re-checked; a shown generated prefix redrawn).
    function placeChanged(writeHash) {
      placeCtx = undefined;
      if (writeHash) history.replaceState(null, '', PP.withParams(location.hash, PP.serializeState(place)));
      if (place.near && allByKey.has(place.near)) loadGraph();
      renderPlaceStatus();
      const res = document.getElementById('ptCheckerResults');
      if (res && res.childElementCount) doCheck(res.dataset.checked || '');
      const gen = document.getElementById('ptGenResult');
      if (gen && (genPending || gen.childElementCount)) {
        // #1863: a result a redraw held back comes now, the same prefix
        // for its own length. A graph that comes in later (writeHash
        // false) keeps the length the result shows; a place or reach
        // change follows the length chosen. A place prefix is kept only
        // while there is still a place.
        let size = null;
        if (genPending) {
          genKeep = genPending.prefix;
          size = genPending.size;
          genPending = null;
        } else {
          const shown = gen.querySelector('[data-pt-place-gen]');
          genKeep = shown && activePlace() ? shown.dataset.ptPlaceGen : null;
          if (!writeHash) size = parseInt(gen.dataset.size) || null;
        }
        if (size) generate(size); else doGenerate();
        genKeep = null;
      }
    }

    function severityBadge(count) {
      if (count === 0) return '<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Unique</span>';
      if (count <= 2) return `<span style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> ${count} collision${count !== 1 ? 's' : ''}</span>`;
      return `<span style="color:var(--status-red)"><span style="color:var(--status-red)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> ${count} collisions</span>`;
    }

    // --- Checker ---
    function doCheck(raw) {
      const resultsEl = document.getElementById('ptCheckerResults');
      if (!resultsEl) return;
      resultsEl.dataset.checked = raw;
      const input = raw.trim().toUpperCase();
      if (!input) { resultsEl.innerHTML = ''; return; }

      if (!/^[0-9A-F]+$/.test(input)) {
        resultsEl.innerHTML = '<p style="color:var(--status-red);margin:0">Invalid input — hex characters only (0-9, A-F).</p>';
        return;
      }
      if (input.length % 2 !== 0 || (input.length !== 2 && input.length !== 4 && input.length !== 6 && input.length < 8)) {
        resultsEl.innerHTML = '<p style="color:var(--status-red);margin:0">Prefix must be 2, 4, or 6 hex characters. For a full public key, use 64 characters.</p>';
        return;
      }

      const isFullKey = input.length >= 8;
      const tiers = isFullKey
        ? [{ b: 1, prefix: input.slice(0, 2) }, { b: 2, prefix: input.slice(0, 4) }, { b: 3, prefix: input.slice(0, 6) }]
        : [{ b: input.length / 2, prefix: input }];

      let html = '';
      // #1473 — Warn when the user pastes a prefix or full pubkey whose
      // first byte is one the MeshCore firmware keygen routine avoids
      // (pub_key[0] in {0x00, 0xFF}). Firmware keygen CONVENTION, not a
      // protocol-level rejection — see simple_repeater/main.cpp:83.
      if (typeof PrefixReserved !== 'undefined' && PrefixReserved &&
          PrefixReserved.isReservedPrefix(input)) {
        html += `<div role="alert" style="margin-bottom:10px;padding:10px 14px;border:1px solid var(--status-yellow);border-radius:6px;background:var(--bg-secondary,var(--bg))">
          <strong style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Firmware avoids this first byte</strong>
          <div class="text-muted" style="font-size:0.85em;margin-top:4px">
            <code class="mono">${input.slice(0,2)}</code> as the first byte of a node pubkey is avoided by the MeshCore firmware keygen convention (the standard repeater re-rolls identities whose <code class="mono">pub_key[0]</code> is <code class="mono">00</code> or <code class="mono">FF</code>). You generally shouldn't see this on real nodes.
          </div>
        </div>`;
      }
      if (isFullKey) {
        const inNetwork = nodes.some(n => n.public_key.toUpperCase() === input);
        html += `<p class="text-muted" style="font-size:0.85em;margin:0 0 10px">Derived prefixes: <code class="mono">${input.slice(0,2)}</code> / <code class="mono">${input.slice(0,4)}</code> / <code class="mono">${input.slice(0,6)}</code>${!inNetwork ? ' — <em>this node is not yet in the network</em>' : ''}</p>`;
      }

      const ctx = activePlace();
      // The place card sits under the generator: say here that this answer
      // is by place.
      if (ctx) {
        html += `<p class="text-muted" data-pt-checked-near style="font-size:0.85em;margin:0 0 10px">Checked near ${placeWhere(ctx)}${ctx.position ? `, reach ${ctx.reachKm} km` : ', by heard neighbours'}: change it under <em>Near a place</em> below.</p>`;
      }
      tiers.forEach(({ b, prefix }) => {
        if (ctx) {
          // #1789: by place. Every holder is listed; only those in reach
          // make the prefix taken here.
          const h = PP.holders(ctx.classified, prefix, b, isFullKey ? input : null);
          const n = h.reach.length;
          const total = n + h.far.length + h.unknown.length;
          // Free only when no repeater in reach and none with an unknown
          // distance uses it (the generator's rule); a repeater with no
          // known distance makes it "not judged", never green.
          const v = PP.verdict(h);
          const plural = (k, one, many) => (k === 1 ? one : many);
          const badge = v.kind === 'free'
            ? '<span data-pt-badge="free" style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Free near here</span>'
            : v.kind === 'unjudged'
              ? `<span data-pt-badge="unjudged" style="font-weight:600"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> Not judged: ${v.count} ${plural(v.count, 'repeater', 'repeaters')} with no known distance ${plural(v.count, 'uses', 'use')} it</span>`
              : `<span data-pt-badge="taken" style="font-weight:600"><svg class="ph-icon" aria-hidden="true" style="color:var(--status-red)"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> ${n} ${plural(n, 'repeater', 'repeaters')} in reach ${plural(n, 'uses', 'use')} it</span>`;
          html += `
          <div data-pt-place-tier="${b}" data-pt-in-reach="${n}" data-pt-verdict="${v.kind}" style="margin-bottom:10px;padding:10px 14px;border:1px solid var(--border);border-radius:6px;background:var(--bg-secondary,var(--bg))">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
              <code class="mono" style="font-weight:700">${prefix}</code>
              <span class="text-muted" style="font-size:0.82em">${b}-byte</span>
              ${badge}
            </div>
            ${total === 0
              ? '<div class="text-muted" style="font-size:0.85em">No existing nodes use this prefix.</div>'
              : placeHoldersHtml(h, ctx)}
            ${firstByteHtml(prefix, b, ctx.classified, ctx, isFullKey ? input : null)}
          </div>`;
          return;
        }
        const matches = idx[b].get(prefix) || [];
        const colliders = isFullKey ? matches.filter(n => n.public_key.toUpperCase() !== input) : matches;
        const count = colliders.length;
        html += `
          <div style="margin-bottom:10px;padding:10px 14px;border:1px solid var(--border);border-radius:6px;background:var(--bg-secondary,var(--bg))">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
              <code class="mono" style="font-weight:700">${prefix}</code>
              <span class="text-muted" style="font-size:0.82em">${b}-byte</span>
              ${severityBadge(count)}
            </div>
            ${count === 0
              ? '<div class="text-muted" style="font-size:0.85em">No existing nodes use this prefix.</div>'
              : `<div style="font-size:0.85em;max-height:140px;overflow-y:auto">${colliders.map(nodeEntry).join('')}</div>`}
            ${firstByteHtml(prefix, b, netClassified, null, isFullKey ? input : null)}
          </div>`;
      });

      resultsEl.innerHTML = html;
    }

    // --- Generator ---
    function doGenerate() {
      const sizeInput = el.querySelector('input[name="ptGenSize"]:checked');
      generate(sizeInput ? parseInt(sizeInput.value) : 2);
    }

    // b bytes. The result keeps the length it is for and its prefix, so a
    // redraw can put back the same result (#1863).
    function generate(b) {
      const genResultEl = document.getElementById('ptGenResult');
      if (!genResultEl) return;
      genResultEl.dataset.size = String(b);
      genResultEl.dataset.prefix = '';
      const totalSpace = spaceSizes[b];
      const ctx = activePlace();
      if (ctx) { doGeneratePlace(genResultEl, b, ctx); return; }
      // #1473 — Reserved prefixes (first byte 0x00 / 0xFF) are dropped from
      // the candidate pool because the MeshCore firmware keygen routine
      // re-rolls identities whose pub_key[0] is 0x00 or 0xFF — a keygen
      // CONVENTION (not a protocol rejection). See firmware
      // examples/simple_repeater/main.cpp:83 (HEAD 8ede7641).
      // #1959: 2 and 3 bytes also get a first byte no repeater uses, else the
      // least shared; the rule is prefix-place.js's, as with a place.
      if (!PP) return; // prefix-place.js is always loaded by index.html
      const blockedSet = new Set(idx[b].keys());
      const share = b > 1 ? PP.firstByteShare(netClassified) : null;
      const available = PP.availableCount(b, blockedSet);

      if (available <= 0) {
        const next = b < 3 ? (b + 1) + '-byte' : 'a different size';
        genResultEl.innerHTML = `<p style="color:var(--status-red);margin:0">No collision-free ${b}-byte prefixes available. Try ${next}.</p>`;
        return;
      }
      // A shown prefix that is still free stays (a redraw, #1863).
      const g = PP.keepable(genKeep, b, blockedSet, share)
        ? { prefix: genKeep, shared: share ? (share.get(genKeep.slice(0, 2)) || 0) : 0 }
        : PP.generate(b, blockedSet, Math.random, share);
      const prefix = g.prefix;

      genResultEl.dataset.prefix = prefix;
      genResultEl.innerHTML = `
        <div style="padding:12px 16px;border:1px solid var(--status-green);border-radius:6px;background:var(--bg-secondary,var(--bg))">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <code class="mono" style="font-size:1.3em;font-weight:700;color:var(--status-green-text)">${prefix}</code>
            <span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No existing nodes use this prefix</span>
          </div>
          <div class="text-muted" style="font-size:0.85em;margin-top:6px">${available.toLocaleString()} of ${totalSpace.toLocaleString()} ${b}-byte prefixes are available.</div>
          ${firstByteHtml(prefix, b, netClassified, null, null, g.shared > 0)}
          <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button id="ptRegenBtn" style="padding:5px 14px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:4px;cursor:pointer;font-size:0.9em">Try another</button>
            <a href="https://agessaman.github.io/meshcore-web-keygen/?prefix=${prefix}" target="_blank" rel="noopener noreferrer"
              style="padding:5px 14px;background:var(--bg);color:var(--link-color);border:1px solid var(--border);border-radius:4px;text-decoration:none;font-size:0.9em">
              Generate key with this prefix →
            </a>
          </div>
        </div>`;
      document.getElementById('ptRegenBtn').addEventListener('click', doGenerate);
    }

    // #1789: a prefix no repeater in reach of the place has (and none
    // without a known position), with the far holders still listed.
    function doGeneratePlace(genResultEl, b, ctx) {
      // A shown prefix that is still free here stays (a place, reach or
      // neighbour-graph change does not re-roll it under the reader).
      const blockedSet = PP.blocked(ctx.classified, b);
      // #1959: 2 and 3 bytes also get a first byte free of the same repeaters
      // (else the least shared one).
      const share = b > 1 ? PP.firstByteShare(ctx.classified) : null;
      const keep = PP.keepable(genKeep, b, blockedSet, share) ? genKeep : null;
      const g = keep ? { prefix: keep, available: PP.availableCount(b, blockedSet), shared: share ? (share.get(keep.slice(0, 2)) || 0) : 0 }
        : PP.generate(b, blockedSet, Math.random, share);
      if (!g.prefix) {
        const next = b < 3 ? (b + 1) + '-byte' : 'a different size';
        // A smaller reach is offered only when it could free a prefix: never
        // with the reach field off, nor when heard neighbours or repeaters
        // with no known distance block them all.
        const smaller = ctx.position && PP.smallerReachHelps(ctx.classified, b) ? ', or a smaller reach' : '';
        const unknownToo = ctx.classified.unknown.length ? ' or with no known distance' : '';
        genResultEl.innerHTML = `<p style="color:var(--status-red);margin:0">No ${b}-byte prefix is free of the repeaters within reach${unknownToo}. Try ${next}${smaller}.</p>`;
        return;
      }
      genResultEl.dataset.prefix = g.prefix;
      const h = PP.holders(ctx.classified, g.prefix, b);
      const far = h.far.length
        ? `<div style="margin-top:8px">${placeGroup(h.far, 'Also used outside reach, nearest first', 'far', ctx)}</div>`
        : '';
      genResultEl.innerHTML = `
        <div data-pt-place-gen="${g.prefix}" style="padding:12px 16px;border:1px solid var(--status-green);border-radius:6px;background:var(--bg-secondary,var(--bg))">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <code class="mono" style="font-size:1.3em;font-weight:700;color:var(--status-green-text)">${g.prefix}</code>
            <span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> No repeater in reach of the place uses this prefix</span>
          </div>
          <div class="text-muted" style="font-size:0.85em;margin-top:6px">${g.available.toLocaleString()} of ${(spaceSizes[b] - (window.PrefixReserved ? PrefixReserved.reservedCount(b) : 0)).toLocaleString()} usable ${b}-byte prefixes are free near here (first bytes 00 and FF are left out).</div>
          ${far}
          ${firstByteHtml(g.prefix, b, ctx.classified, ctx, null, g.shared > 0)}
          <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button id="ptRegenBtn" style="padding:5px 14px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:4px;cursor:pointer;font-size:0.9em">Try another</button>
            <a href="https://agessaman.github.io/meshcore-web-keygen/?prefix=${g.prefix}" target="_blank" rel="noopener noreferrer"
              style="padding:5px 14px;background:var(--bg);color:var(--link-color);border:1px solid var(--border);border-radius:4px;text-decoration:none;font-size:0.9em">
              Generate key with this prefix →
            </a>
          </div>
        </div>`;
      document.getElementById('ptRegenBtn').addEventListener('click', doGenerate);
    }

    // --- Wire up ---
    const checkBtn = document.getElementById('ptCheckBtn');
    const prefixInput = document.getElementById('ptPrefixInput');
    const genBtn = document.getElementById('ptGenBtn');

    checkBtn.addEventListener('click', () => doCheck(prefixInput.value));
    prefixInput.addEventListener('keydown', e => { if (e.key === 'Enter') doCheck(prefixInput.value); });
    genBtn.addEventListener('click', doGenerate);

    // #1789: the place card. The node picker is the shared one
    // (own-packets-picker.js); its search runs over this tab's own node
    // list, so picking or typing sends no request.
    if (PP) {
      const placeInput = document.getElementById('ptPlaceInput');
      if (placePicker && placeInput) {
        const picker = OwnPacketsPicker.mount({
          els: { wrap: document.getElementById('ptPlaceWrap'), input: placeInput, dropdown: document.getElementById('ptPlaceDropdown') },
          classes: { option: 'node-filter-option', active: 'node-filter-active', group: 'mine-filter-group', key: 'mine-filter-key' },
          idPrefix: 'ptPlaceOpt-',
          fetchJson: (url) => {
            const m = /^\/api\/nodes\/search\?q=(.*)$/.exec(url);
            if (!m) return Promise.resolve(null);
            const q = decodeURIComponent(m[1]).trim().toLowerCase();
            const found = [];
            for (const n of allNodes) {
              if (found.length >= OwnPacketsPicker.NAME_SEARCH_LIMIT) break;
              if ((n.name || '').toLowerCase().includes(q) || n.public_key.toLowerCase().startsWith(q)) found.push({ public_key: n.public_key, name: n.name || '' });
            }
            return Promise.resolve({ nodes: found });
          },
          myNodes: () => (window.MyNodes ? MyNodes.list() : []).filter(e => allByKey.has(String(e.pubkey || '').toLowerCase())),
          isAlive: () => myGen === _prefixToolGen && _currentTab === 'prefix-tool' && el.contains(placeInput),
          storage: null,
          nodes: allNodes,
          initial: { key: place.near },
          onChange: (why) => {
            if (why !== 'pick' && why !== 'clear') return;
            const node = picker.node();
            place.near = node ? node.public_key.toLowerCase() : null;
            if (node) place.at = null;
            placeChanged(true);
          },
        });
        document.getElementById('ptPlaceClear').addEventListener('click', () => {
          place.at = null;
          if (picker.node()) picker.set(null); else placeChanged(true);
          // The button hides itself: the keyboard focus goes to the reach.
          document.getElementById('ptReachInput').focus({ preventScroll: true });
        });
      } else {
        document.getElementById('ptPlaceClear').addEventListener('click', () => {
          place.near = null; place.at = null; placeChanged(true);
          document.getElementById('ptReachInput').focus({ preventScroll: true });
        });
      }
      const reachInput = document.getElementById('ptReachInput');
      const applyReach = () => {
        const v = Math.round(Number(reachInput.value));
        if (!(v >= PP.REACH_MIN_KM && v <= PP.REACH_MAX_KM)) { reachInput.value = place.reach || defaultReach; return; }
        reachInput.value = v;
        const next = v === defaultReach ? null : v;
        if (next === place.reach) return;
        place.reach = next;
        placeChanged(true);
      };
      reachInput.addEventListener('change', applyReach);
      reachInput.addEventListener('keydown', e => { if (e.key === 'Enter') applyReach(); });
      // A link with a place gets its address normalised (a point rounded to
      // ~100 m); one without keeps its address untouched.
      placeChanged(['near', 'at', 'reach'].some(k => hashParams.has(k)));
    }

    // Network Overview toggle
    function setOverviewOpen(open) {
      document.getElementById('ptOverviewBody').style.display = open ? '' : 'none';
      document.getElementById('ptOverviewChevron').style.transform = open ? 'rotate(90deg)' : '';
    }
    document.getElementById('ptOverviewToggle').addEventListener('click', () => {
      setOverviewOpen(document.getElementById('ptOverviewBody').style.display === 'none');
    });

    // #1306: WHICH-collides toggles
    function setCollideOpen(btn, open) {
      const panel = document.getElementById(btn.dataset.target);
      if (!panel) return;
      panel.style.display = open ? 'block' : 'none';
      btn.setAttribute('aria-expanded', String(open));
      // Swap arrow direction in label
      btn.textContent = btn.textContent.replace(open ? '→' : '↓', open ? '↓' : '→');
    }
    const collideBtns = el.querySelectorAll('[data-pt-collide-toggle]');
    collideBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const panel = document.getElementById(btn.dataset.target);
        if (panel) setCollideOpen(btn, panel.style.display === 'none');
      });
    });
    // #1878: a redraw opens again what the reader had open; a panel the new
    // answer no longer has (no conflicts left at that size) stays away.
    if (panels) {
      if (panels.overview) setOverviewOpen(true);
      collideBtns.forEach(btn => {
        const id = btn.dataset.ptCollideToggle;
        if (panels.panels.includes(id)) setCollideOpen(btn, true);
        if (panels.focus === id) btn.focus({ preventScroll: true });
      });
      // Its button gone, the focus stays in the overview, not on <body>.
      if (panels.focus && document.activeElement === document.body) {
        const ov = document.getElementById('ptOverviewBody');
        ov.setAttribute('tabindex', '-1');
        ov.focus();
      }
    }

    // A re-render puts back what the visitor had; it does not scroll.
    // Otherwise auto-run from the URL params.
    if (typed) {
      if (typed.checked != null) doCheck(typed.checked);
      if (typed.generated) {
        // A picked node with no position is judged by its heard neighbours:
        // the result waits for the graph (placeChanged), rather than one
        // for the whole network shown meanwhile.
        if (place && place.near && graphState === 'loading' && !activePlace()) {
          genPending = typed.generated;
        } else {
          genKeep = typed.generated.prefix;
          generate(typed.generated.size || 2);
          genKeep = null;
        }
      }
      if (typed.focused) {
        prefixInput.focus({ preventScroll: true });
        prefixInput.setSelectionRange(typed.selection[0], typed.selection[1]);
      }
      // #1789: text typed in the place card, its focus and caret; a typed
      // node name asks the picker's list again.
      [['ptPlaceInput', typed.place], ['ptReachInput', typed.reach]].forEach(([id, kept]) => {
        const inp = kept && document.getElementById(id);
        if (!inp) return;
        inp.focus({ preventScroll: true });
        inp.value = kept.value;
        if (kept.selection) { try { inp.setSelectionRange(kept.selection[0], kept.selection[1]); } catch (_) { /* type=number */ } }
        if (id === 'ptPlaceInput' && kept.value) inp.dispatchEvent(new Event('input'));
      });
    } else if (initPrefix) {
      doCheck(initPrefix);
      setTimeout(() => { document.getElementById('ptChecker')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 150);
    } else if (initGenerate) {
      doGenerate();
      setTimeout(() => { document.getElementById('ptGenerator')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 150);
    }
  }

  // ===================== RF HEALTH =====================

  let _rfHealthState = { range: '24h', selectedObserver: null, customFrom: '', customTo: '' };
  // #2109: a range button, Apply, a region change and the first load each
  // take a draw ticket (#1881, _takeDrawTicket), so only the newest grid
  // load draws, and only while RF Health is open. The detail panel draws
  // only while its own request is the newest one and the grid load that
  // drew its cell still holds the newest ticket: a newer range, another
  // tab or leaving the page (destroy) makes an older panel draw nothing.
  let _rfGridLive = () => false;
  let _rfDetailReqId = 0;

  // PR#2116 review F2: the detail panel back to its empty state. A newest
  // grid load that draws without the chosen observer (not in its list, an
  // empty list or a failure) calls it, so a panel whose own request was
  // dropped never stays on "Loading detail…". It also retires any detail
  // request still in flight. The choice itself (state and URL) is kept.
  function rfDetailEmpty(container) {
    if (!container) return;
    ++_rfDetailReqId;
    container.classList.add('rf-panel-empty');
    container.innerHTML = '<span>Select an observer to view details</span>';
  }

  function rfHealthTimeRangeToParams(range, customFrom, customTo) {
    const now = new Date();
    let since, until;
    if (range === 'custom' && customFrom) {
      since = new Date(customFrom).toISOString();
      until = customTo ? new Date(customTo).toISOString() : now.toISOString();
    } else {
      const durations = { '1h': 1, '3h': 3, '6h': 6, '12h': 12, '24h': 24, '3d': 72, '7d': 168, '30d': 720 };
      const hours = durations[range] || 24;
      since = new Date(now.getTime() - hours * 3600000).toISOString();
      until = now.toISOString();
    }
    return { since, until };
  }

  // #2069 (PR#2070 review F3): only RF Health's own keys change. The rest
  // of the URL stays, as in _updateAnalyticsUrl: the Danish area (and the
  // region and window) the page is still filtered by, which a rebuild from
  // scratch dropped while the filter stayed on.
  function rfHealthUpdateHash() {
    const s = _rfHealthState;
    const custom = s.range === 'custom';
    const cur = /^#\/analytics(\?|$)/.test(location.hash) ? location.hash : '#/analytics';
    history.replaceState(null, '', URLState.updateHashParams({
      tab: 'rf-health',
      range: s.range !== '24h' ? s.range : '',
      observer: s.selectedObserver || '',
      from: custom ? s.customFrom || '' : '',
      to: custom ? s.customTo || '' : '',
    }, cur));
  }

  async function renderRFHealthTab(el) {
    // Restore state from URL
    const hashParams = new URLSearchParams((location.hash.split('?')[1] || ''));
    if (hashParams.get('range')) _rfHealthState.range = hashParams.get('range');
    if (hashParams.get('observer')) _rfHealthState.selectedObserver = hashParams.get('observer');
    if (hashParams.get('from')) { _rfHealthState.customFrom = hashParams.get('from'); _rfHealthState.range = 'custom'; }
    if (hashParams.get('to')) { _rfHealthState.customTo = hashParams.get('to'); _rfHealthState.range = 'custom'; }

    const ranges = ['1h','3h','6h','12h','24h','3d','7d','30d'];
    const rangeButtons = ranges.map(r =>
      `<button class="rf-range-btn${_rfHealthState.range === r ? ' active' : ''}" data-range="${r}">${r}</button>`
    ).join('');

    el.innerHTML = `
      <div class="rf-health-container">
        <div class="rf-time-selector">
          ${rangeButtons}
          <button class="rf-range-btn${_rfHealthState.range === 'custom' ? ' active' : ''}" data-range="custom">Custom</button>
          <span class="rf-custom-inputs" style="display:${_rfHealthState.range === 'custom' ? 'inline' : 'none'}">
            <input type="datetime-local" class="rf-datetime" id="rfFrom" value="${_rfHealthState.customFrom}">
            <span>→</span>
            <input type="datetime-local" class="rf-datetime" id="rfTo" value="${_rfHealthState.customTo}">
            <button class="rf-range-btn" id="rfCustomApply">Apply</button>
          </span>
        </div>
        <div class="rf-health-split">
          <div id="rfHealthGrid" class="rf-health-grid">
            <div class="text-muted" style="padding:20px">Loading RF metrics…</div>
          </div>
          <div id="rfHealthDetail" class="rf-health-detail rf-panel-empty">
            <span>Select an observer to view details</span>
          </div>
        </div>
      </div>`;

    // Range button handlers
    el.querySelectorAll('.rf-range-btn[data-range]').forEach(btn => {
      btn.addEventListener('click', () => {
        const range = btn.dataset.range;
        _rfHealthState.range = range;
        el.querySelectorAll('.rf-range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const customInputs = el.querySelector('.rf-custom-inputs');
        if (customInputs) customInputs.style.display = range === 'custom' ? 'inline' : 'none';
        if (range !== 'custom') {
          rfHealthUpdateHash();
          loadRFHealthData(el);
        }
      });
    });

    const applyBtn = document.getElementById('rfCustomApply');
    if (applyBtn) {
      applyBtn.addEventListener('click', () => {
        _rfHealthState.customFrom = document.getElementById('rfFrom').value;
        _rfHealthState.customTo = document.getElementById('rfTo').value;
        rfHealthUpdateHash();
        loadRFHealthData(el);
      });
    }

    await loadRFHealthData(el);
  }

  async function loadRFHealthData(el) {
    const grid = document.getElementById('rfHealthGrid');
    const detail = document.getElementById('rfHealthDetail');
    const live = _rfGridLive = _takeDrawTicket('rf-health');

    try {
      // Compute window string for summary endpoint
      const windowMap = { '1h':'1h', '3h':'3h', '6h':'6h', '12h':'12h', '24h':'24h', '3d':'3d', '7d':'7d', '30d':'30d' };
      const window = windowMap[_rfHealthState.range] || '24h';
      const summaryData = await api('/observers/metrics/summary?window=' + window + (RegionFilter.regionQueryString() || ''));
      if (!live()) return;
      const observers = summaryData.observers || [];

      // Filter to observers with sufficient sparkline data (≥2 non-null noise_floor values)
      const filteredObservers = observers.filter(obs => {
        const nfValues = (obs.sparkline || []).filter(v => v != null);
        return nfValues.length >= 2;
      });

      if (!filteredObservers.length) {
        grid.innerHTML = '<div class="text-muted" style="padding:20px">No RF metrics data available yet. Metrics are collected from observer status messages every ~5 minutes.</div>';
        rfDetailEmpty(detail);
        return;
      }

      // Render small multiples grid
      grid.innerHTML = filteredObservers.map(obs => {
        const nf = obs.current_noise_floor != null ? obs.current_noise_floor.toFixed(1) : '—';
        const avgNf = obs.avg_noise_floor_24h != null ? obs.avg_noise_floor_24h.toFixed(1) : '—';
        const maxNf = obs.max_noise_floor_24h != null ? obs.max_noise_floor_24h.toFixed(1) : '—';
        const batt = obs.battery_mv != null ? (obs.battery_mv / 1000).toFixed(2) + 'V' : '';
        const name = obs.observer_name || obs.observer_id.substring(0, 8);
        const isSelected = _rfHealthState.selectedObserver === obs.observer_id;

        // NF status coloring
        let nfClass = '';
        if (obs.current_noise_floor != null) {
          if (obs.current_noise_floor >= -85) nfClass = 'rf-nf-critical';
          else if (obs.current_noise_floor >= -100) nfClass = 'rf-nf-warning';
        }

        return `<div class="rf-cell${isSelected ? ' rf-cell-selected' : ''}" data-observer="${esc(obs.observer_id)}" tabindex="0" role="button" aria-label="Observer ${esc(name)}, noise floor ${nf} dBm">
          <div class="rf-cell-header">
            <span class="rf-cell-name">${esc(name)}</span>
            <span class="rf-cell-nf ${nfClass}">${nf} dBm</span>
            ${batt ? `<span class="rf-cell-batt">${batt}</span>` : ''}
          </div>
          <div class="rf-cell-sparkline" id="rf-spark-${esc(obs.observer_id)}"></div>
          <div class="rf-cell-stats">
            <span>avg: ${avgNf}</span>
            <span>max: ${maxNf}</span>
            <span>${obs.sample_count} samples</span>
            <span data-testid="rf-cell-airtime" title="${ObserverAirtime.TX_TITLE}">TX 1h: ${ObserverAirtime.badge(obs.tx_airtime_pct_1h, summaryData.duty_cycle_warn_pct)}</span>
            <span data-testid="rf-cell-rx-airtime" title="${ObserverAirtime.RX_TITLE}">RX 1h: ${ObserverAirtime.rxBadge(obs.rx_airtime_pct_1h)}</span>
          </div>
        </div>`;
      }).join('');

      // Click handler for cells
      grid.querySelectorAll('.rf-cell').forEach(cell => {
        cell.addEventListener('click', () => {
          const obsId = cell.dataset.observer;
          grid.querySelectorAll('.rf-cell').forEach(c => c.classList.remove('rf-cell-selected'));
          cell.classList.add('rf-cell-selected');
          _rfHealthState.selectedObserver = obsId;
          rfHealthUpdateHash();
          loadRFHealthDetail(obsId, detail);
        });
        cell.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cell.click(); }
        });
      });

      // Render sparklines from summary data (no extra API calls)
      for (const obs of filteredObservers) {
        const nfValues = (obs.sparkline || []).filter(v => v != null);
        const container = document.getElementById(`rf-spark-${obs.observer_id}`);
        if (container && nfValues.length > 1) {
          container.innerHTML = rfNFSparkline(nfValues, 140, 24);
        }
      }

      // Auto-expand selected observer from URL
      const selectedCell = _rfHealthState.selectedObserver &&
        grid.querySelector(`[data-observer="${_rfHealthState.selectedObserver}"]`);
      if (selectedCell) {
        selectedCell.classList.add('rf-cell-selected');
        loadRFHealthDetail(_rfHealthState.selectedObserver, detail);
      } else {
        rfDetailEmpty(detail);
      }
    } catch (e) {
      if (!live()) return;
      grid.innerHTML = `<div class="text-muted" style="padding:20px">Failed to load RF health data: ${esc(e.message)}</div>`;
      rfDetailEmpty(detail);
    }
  }

  async function loadRFSparkline(observerId) {
    const { since, until } = rfHealthTimeRangeToParams(_rfHealthState.range, _rfHealthState.customFrom, _rfHealthState.customTo);
    try {
      const data = await api(`/observers/${observerId}/metrics?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`);
      const metrics = data.metrics || [];
      const nfValues = metrics.map(m => m.noise_floor).filter(v => v != null);
      const container = document.getElementById(`rf-spark-${observerId}`);
      if (container && nfValues.length > 1) {
        container.innerHTML = rfNFSparkline(nfValues, 140, 24);
      } else if (container) {
        container.innerHTML = '<span class="text-muted" style="font-size:10px">insufficient data</span>';
      }
    } catch (e) {
      // Non-fatal — sparkline just won't render
    }
  }

  function rfNFSparkline(data, w, h) {
    if (!data.length) return '';
    // For noise floor, invert: more negative = better = lower on chart
    const min = Math.min(...data);
    const max = Math.max(...data);
    const range = max - min || 1;
    const pts = data.map((v, i) => {
      const x = (i / Math.max(data.length - 1, 1)) * w;
      // Higher dBm (worse) = higher on chart
      const y = h - 2 - ((v - min) / range) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    // Reference lines
    let refs = '';
    if (min <= -100 && max >= -100) {
      const y100 = h - 2 - ((-100 - min) / range) * (h - 4);
      refs += `<line x1="0" y1="${y100.toFixed(1)}" x2="${w}" y2="${y100.toFixed(1)}" stroke="var(--text-muted)" stroke-width="0.5" stroke-dasharray="2"/>`;
    }

    return `<svg viewBox="0 0 ${w} ${h}" style="width:${w}px;height:${h}px" role="img" aria-label="Noise floor sparkline"><title>Noise floor trend</title>${refs}<polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="1.5"/></svg>`;
  }

  async function loadRFHealthDetail(observerId, container) {
    const myId = ++_rfDetailReqId;
    const gridLive = _rfGridLive;
    const live = () => myId === _rfDetailReqId && gridLive();
    container.classList.remove('rf-panel-empty');
    container.innerHTML = '<div class="text-muted" style="padding:10px">Loading detail…</div>';

    const { since, until } = rfHealthTimeRangeToParams(_rfHealthState.range, _rfHealthState.customFrom, _rfHealthState.customTo);
    // Choose resolution based on time range
    let resolution = '5m';
    const rangeMap = { '7d': '1h', '30d': '1h' };
    if (rangeMap[_rfHealthState.range]) resolution = rangeMap[_rfHealthState.range];

    try {
      const data = await api(`/observers/${observerId}/metrics?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&resolution=${resolution}`);
      if (!live()) return;
      const metrics = data.metrics || [];
      const reboots = (data.reboots || []).map(r => new Date(r).getTime());
      const name = data.observer_name || observerId.substring(0, 8);

      if (!metrics.length) {
        container.innerHTML = `<div class="text-muted" style="padding:10px">No metrics data for ${esc(name)} in selected time range.</div>`;
        return;
      }

      // Extract data series
      const nfData = metrics.map(m => ({ t: m.timestamp, v: m.noise_floor })).filter(d => d.v != null);
      const txData = metrics.map(m => ({ t: m.timestamp, v: m.tx_airtime_pct })).filter(d => d.v != null);
      const rxData = metrics.map(m => ({ t: m.timestamp, v: m.rx_airtime_pct })).filter(d => d.v != null);
      const errData = metrics.map(m => ({ t: m.timestamp, v: m.recv_error_rate })).filter(d => d.v != null);
      const battData = metrics.map(m => ({ t: m.timestamp, v: m.battery_mv })).filter(d => d.v != null && d.v > 0);

      const hasAirtime = txData.length > 1 || rxData.length > 1;
      const hasErrors = errData.length > 1;
      const hasBattery = battData.length > 1;

      // Current values
      const latest = metrics[metrics.length - 1];
      const nfValues = metrics.map(m => m.noise_floor).filter(v => v != null);
      const avgNf = nfValues.length ? (nfValues.reduce((a,b) => a+b, 0) / nfValues.length).toFixed(1) : '—';
      const minNf = nfValues.length ? Math.min(...nfValues).toFixed(1) : '—';
      const maxNf = nfValues.length ? Math.max(...nfValues).toFixed(1) : '—';
      const curNf = latest.noise_floor != null ? latest.noise_floor.toFixed(1) : '—';
      const curBatt = latest.battery_mv != null && latest.battery_mv > 0 ? (latest.battery_mv / 1000).toFixed(2) + 'V' : '—';
      const curTx = latest.tx_airtime_pct != null ? latest.tx_airtime_pct.toFixed(1) + '%' : '—';
      const curRx = latest.rx_airtime_pct != null ? latest.rx_airtime_pct.toFixed(1) + '%' : '—';
      const curErr = latest.recv_error_rate != null ? latest.recv_error_rate.toFixed(2) + '%' : '—';

      container.innerHTML = `
        <div class="rf-detail-header">
          <h3>${esc(name)}</h3>
          <button class="rf-detail-close" aria-label="Close detail" title="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
        </div>
        <div class="rf-detail-charts">
          <div class="rf-detail-chart" id="rfDetailNFChart"></div>
          ${hasAirtime ? '<div class="rf-detail-chart" id="rfDetailAirtimeChart"></div>' : ''}
          ${hasErrors ? '<div class="rf-detail-chart" id="rfDetailErrorChart"></div>' : ''}
          ${hasBattery ? '<div class="rf-detail-chart" id="rfDetailBatteryChart"></div>' : ''}
        </div>
        <div class="rf-detail-summary">
          NF: ${curNf} dBm | avg: ${avgNf} | min: ${minNf} | max: ${maxNf} | TX/sample: ${curTx} | RX/sample: ${curRx} | Err: ${curErr} | Batt: ${curBatt}${reboots.length ? ' | ' + reboots.length + ' reboots' : ''}
        </div>`;

      // Close button
      container.querySelector('.rf-detail-close').addEventListener('click', () => {
        rfDetailEmpty(container);
        _rfHealthState.selectedObserver = null;
        rfHealthUpdateHash();
        document.querySelectorAll('.rf-cell').forEach(c => c.classList.remove('rf-cell-selected'));
      });

      // Compute shared time range across all charts
      const allTimestamps = metrics.map(m => new Date(m.timestamp).getTime());
      const minT = Math.min(...allTimestamps);
      const maxT = Math.max(...allTimestamps);

      // Render noise floor chart
      const nfEl = document.getElementById('rfDetailNFChart');
      if (nfEl && nfData.length > 1) {
        nfEl.innerHTML = rfNFColumnChart(nfData, nfEl.clientWidth || 700, 180, reboots, minT, maxT);
      } else if (nfEl) {
        nfEl.innerHTML = '<span class="text-muted">Not enough noise floor data</span>';
      }

      // Render airtime chart
      if (hasAirtime) {
        const atEl = document.getElementById('rfDetailAirtimeChart');
        if (atEl) {
          atEl.innerHTML = rfAirtimeChart(txData, rxData, atEl.clientWidth || 700, 150, reboots, minT, maxT);
        }
      }

      // Render error rate chart
      if (hasErrors) {
        const errEl = document.getElementById('rfDetailErrorChart');
        if (errEl) {
          errEl.innerHTML = rfErrorRateChart(errData, errEl.clientWidth || 700, 120, reboots, minT, maxT);
        }
      }

      // Render battery chart
      if (hasBattery) {
        const battEl = document.getElementById('rfDetailBatteryChart');
        if (battEl) {
          battEl.innerHTML = rfBatteryChart(battData, battEl.clientWidth || 700, 120, reboots, minT, maxT);
        }
      }
    } catch (e) {
      if (!live()) return;
      container.innerHTML = `<div class="text-muted" style="padding:10px">Failed to load detail: ${esc(e.message)}</div>`;
    }
  }

  // Shared helper: render reboot markers as vertical hairlines
  function rfRebootMarkers(reboots, sx, pad, h, w) {
    let svg = '';
    for (const rt of reboots) {
      const x = sx(rt);
      if (x >= pad.left && x <= w - pad.right) {
        svg += `<line x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${(h - pad.bottom).toFixed(1)}" stroke="var(--text-muted)" stroke-width="0.5" stroke-dasharray="3,3" opacity="0.6"/>`;
        svg += `<text x="${(x + 2).toFixed(1)}" y="${(pad.top + 8).toFixed(1)}" font-size="7" fill="var(--text-muted)" opacity="0.7">reboot</text>`;
      }
    }
    return svg;
  }

  // Shared helper: render X-axis time labels
  function rfTooltipCircles(data, sx, sy, label, unit, formatV) {
    let svg = '';
    formatV = formatV || (v => v.toFixed(1));
    data.forEach(d => {
      const t = new Date(d.t);
      const x = sx(t.getTime());
      const y = sy(d.v);
      const ts = (typeof formatAbsoluteTimestamp === 'function') ? formatAbsoluteTimestamp(d.t) : t.toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
      const tip = `${label}: ${formatV(d.v)}${unit}\n${ts}`;
      svg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="8" fill="transparent" stroke="none" pointer-events="all"><title>${tip}</title></circle>`;
    });
    return svg;
  }

  function rfXAxisLabels(data, sx, h, pad) {
    let svg = '';
    const xTicks = Math.min(6, data.length);
    for (let i = 0; i < xTicks; i++) {
      const idx = Math.floor(i * (data.length - 1) / Math.max(xTicks - 1, 1));
      const t = new Date(data[idx].t);
      const x = sx(t.getTime());
      const label = (typeof formatChartAxisLabel === 'function') ? formatChartAxisLabel(t, true) : t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      svg += `<text x="${x.toFixed(1)}" y="${h - 5}" text-anchor="middle" font-size="9" fill="var(--text-muted)">${label}</text>`;
    }
    return svg;
  }

  // Shared: build polyline points string from data, skip nulls (break line)
  // Airtime chart: TX (red/orange) + RX (blue) lines, Y 0-100%
  function rfAirtimeChart(txData, rxData, w, h, reboots, sharedMinT, sharedMaxT) {
    const pad = { top: 20, right: 50, bottom: 30, left: 55 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;
    const minT = sharedMinT, maxT = sharedMaxT;
    const rangeT = maxT - minT || 1;

    // Auto-scale Y-axis to data range (20% headroom, min 1%)
    let dataMax = 0;
    for (let i = 0; i < txData.length; i++) { if (txData[i].v > dataMax) dataMax = txData[i].v; }
    for (let i = 0; i < rxData.length; i++) { if (rxData[i].v > dataMax) dataMax = rxData[i].v; }
    const yMax = Math.max(dataMax * 1.2, 1);

    const sx = t => pad.left + ((t - minT) / rangeT) * cw;
    const sy = v => pad.top + ch - (v / yMax) * ch;

    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:${h}px" role="img" aria-label="Airtime chart"><title>Airtime %</title>`;

    // Chart title
    svg += `<text x="${pad.left}" y="12" font-size="10" fill="var(--text-muted)" font-weight="600">Airtime %</text>`;

    // Y-axis: 5 ticks from 0 to yMax
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const v = yMax * i / yTicks;
      const y = sy(v);
      svg += `<text x="${pad.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${v.toFixed(1)}</text>`;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${w - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="0.3"/>`;
    }

    // Reboot markers
    svg += rfRebootMarkers(reboots, sx, pad, h, w);

    // TX line (red/orange)
    if (txData.length > 1) {
      const txPts = txData.map(d => `${sx(new Date(d.t).getTime()).toFixed(1)},${sy(d.v).toFixed(1)}`).join(' ');
      svg += `<polyline points="${txPts}" fill="none" stroke="var(--danger, #e74c3c)" stroke-width="1.5"/>`;
      // Direct label at last point
      const lastTx = txData[txData.length - 1];
      const lx = sx(new Date(lastTx.t).getTime());
      const ly = sy(lastTx.v);
      // Offset label up if RX label would overlap (within 12px)
      const lastRx = rxData.length > 1 ? rxData[rxData.length - 1] : null;
      const rxLy = lastRx ? sy(lastRx.v) : Infinity;
      const txLabelY = (Math.abs(ly - rxLy) < 12) ? ly - 8 : ly + 3;
      svg += `<text x="${(lx + 4).toFixed(1)}" y="${txLabelY.toFixed(1)}" font-size="9" fill="var(--danger, #e74c3c)">TX ${lastTx.v.toFixed(1)}%</text>`;
    }

    // RX line (blue)
    if (rxData.length > 1) {
      const rxPts = rxData.map(d => `${sx(new Date(d.t).getTime()).toFixed(1)},${sy(d.v).toFixed(1)}`).join(' ');
      svg += `<polyline points="${rxPts}" fill="none" stroke="var(--info, #3498db)" stroke-width="1.5"/>`;
      // Direct label at last point
      const lastRx = rxData[rxData.length - 1];
      const lx = sx(new Date(lastRx.t).getTime());
      const ly = sy(lastRx.v);
      // Offset label down if TX label is nearby
      const lastTx = txData.length > 1 ? txData[txData.length - 1] : null;
      const txLy = lastTx ? sy(lastTx.v) : -Infinity;
      const rxLabelY = (Math.abs(ly - txLy) < 12) ? ly + 12 : ly + 3;
      svg += `<text x="${(lx + 4).toFixed(1)}" y="${rxLabelY.toFixed(1)}" font-size="9" fill="var(--info, #3498db)">RX ${lastRx.v.toFixed(1)}%</text>`;
    }

    // X-axis labels
    const allData = txData.length >= rxData.length ? txData : rxData;
    svg += rfXAxisLabels(allData, sx, h, pad);

    // Hover tooltips
    svg += rfTooltipCircles(txData, sx, sy, 'TX', '%');
    svg += rfTooltipCircles(rxData, sx, sy, 'RX', '%');

    svg += '</svg>';
    return svg;
  }

  // Error rate chart: recv_error_rate line
  function rfErrorRateChart(errData, w, h, reboots, sharedMinT, sharedMaxT) {
    const pad = { top: 20, right: 50, bottom: 30, left: 55 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;
    const minT = sharedMinT, maxT = sharedMaxT;
    const rangeT = maxT - minT || 1;

    const values = errData.map(d => d.v);
    const maxV = Math.max(...values, 1); // at least 1% scale
    const rangeV = maxV || 1;

    const sx = t => pad.left + ((t - minT) / rangeT) * cw;
    const sy = v => pad.top + ch - (v / rangeV) * ch;

    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:${h}px" role="img" aria-label="Error rate chart"><title>Error Rate</title>`;

    // Chart title
    svg += `<text x="${pad.left}" y="12" font-size="10" fill="var(--text-muted)" font-weight="600">Error Rate %</text>`;

    // Y-axis
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const v = (rangeV * i / yTicks);
      const y = sy(v);
      svg += `<text x="${pad.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${v.toFixed(1)}</text>`;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${w - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="0.3"/>`;
    }

    // Reboot markers
    svg += rfRebootMarkers(reboots, sx, pad, h, w);

    // Error rate line
    const pts = errData.map(d => `${sx(new Date(d.t).getTime()).toFixed(1)},${sy(d.v).toFixed(1)}`).join(' ');
    svg += `<polyline points="${pts}" fill="none" stroke="var(--warning, #f39c12)" stroke-width="1.5"/>`;

    // Direct label at last point
    const last = errData[errData.length - 1];
    const lx = sx(new Date(last.t).getTime());
    const ly = sy(last.v);
    svg += `<text x="${(lx + 4).toFixed(1)}" y="${(ly + 3).toFixed(1)}" font-size="9" fill="var(--warning, #f39c12)">${last.v.toFixed(2)}%</text>`;

    // X-axis labels
    svg += rfXAxisLabels(errData, sx, h, pad);

    // Hover tooltips
    svg += rfTooltipCircles(errData, sx, sy, 'Err', '%', v => v.toFixed(2));

    svg += '</svg>';
    return svg;
  }

  // Battery voltage chart
  function rfBatteryChart(battData, w, h, reboots, sharedMinT, sharedMaxT) {
    const pad = { top: 20, right: 50, bottom: 30, left: 55 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;
    const minT = sharedMinT, maxT = sharedMaxT;
    const rangeT = maxT - minT || 1;

    const values = battData.map(d => d.v);
    const minV = Math.min(...values);
    const maxV = Math.max(...values);
    const rangeV = maxV - minV || 100; // at least 100mV range

    const sx = t => pad.left + ((t - minT) / rangeT) * cw;
    const sy = v => pad.top + ch - ((v - minV) / rangeV) * ch;

    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:${h}px" role="img" aria-label="Battery voltage chart"><title>Battery</title>`;

    // Chart title
    svg += `<text x="${pad.left}" y="12" font-size="10" fill="var(--text-muted)" font-weight="600">Battery</text>`;

    // Y-axis (in volts)
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const v = minV + (rangeV * i / yTicks);
      const y = sy(v);
      svg += `<text x="${pad.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${(v/1000).toFixed(2)}V</text>`;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${w - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="0.3"/>`;
    }

    // Low battery reference line at 3.3V
    const lowBattMv = 3300;
    if (lowBattMv >= minV && lowBattMv <= maxV) {
      const y = sy(lowBattMv);
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${w - pad.right}" y2="${y.toFixed(1)}" stroke="var(--warning, #f39c12)" stroke-width="0.5" stroke-dasharray="4,2"/>`;
      svg += `<text x="${w - pad.right + 2}" y="${(y + 3).toFixed(1)}" font-size="8" fill="var(--warning, #f39c12)">3.3V low</text>`;
    }

    // Reboot markers
    svg += rfRebootMarkers(reboots, sx, pad, h, w);

    // Battery line
    const pts = battData.map(d => `${sx(new Date(d.t).getTime()).toFixed(1)},${sy(d.v).toFixed(1)}`).join(' ');
    svg += `<polyline points="${pts}" fill="none" stroke="var(--success, #27ae60)" stroke-width="1.5"/>`;

    // Direct label at last point
    const last = battData[battData.length - 1];
    const lx = sx(new Date(last.t).getTime());
    const ly = sy(last.v);
    svg += `<text x="${(lx + 4).toFixed(1)}" y="${(ly + 3).toFixed(1)}" font-size="9" fill="var(--success, #27ae60)">${(last.v/1000).toFixed(2)}V</text>`;

    // X-axis labels
    svg += rfXAxisLabels(battData, sx, h, pad);

    // Hover tooltips
    svg += rfTooltipCircles(battData, sx, sy, 'Batt', 'V', v => (v/1000).toFixed(2));

    svg += '</svg>';
    return svg;
  }

  /**
   * Noise floor column chart — color-coded bars (green/yellow/red) by threshold.
   * Replaces the old line chart for better discrete-sample readability.
   * Thresholds: green (< -100 dBm), yellow (-100 to -85 dBm), red (≥ -85 dBm).
   */
  function rfNFColumnChart(data, w, h, reboots, sharedMinT, sharedMaxT) {
    if (!data || !data.length) return '<svg viewBox="0 0 1 1"></svg>';
    reboots = reboots || [];
    const pad = { top: 20, right: 40, bottom: 30, left: 55 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;

    const values = data.map(d => d.v);
    const minT = sharedMinT != null ? sharedMinT : Math.min(...data.map(d => new Date(d.t).getTime()));
    const maxT = sharedMaxT != null ? sharedMaxT : Math.max(...data.map(d => new Date(d.t).getTime()));
    const minV = Math.min(...values);
    const maxV = Math.max(...values);
    // Guard against zero range (single data point or constant values):
    // use a ±5 dBm window so bars are visible and centered in the chart
    const rawRangeV = maxV - minV;
    const rangeV = rawRangeV || 10;
    const adjMinV = rawRangeV ? minV : minV - 5;
    const rangeT = maxT - minT || 1;

    const sx = t => pad.left + ((t - minT) / rangeT) * cw;
    const sy = v => pad.top + ch - ((v - adjMinV) / rangeV) * ch;

    // Column width: proportional to chart width / data points, min 2px, gap of 1px
    const colW = Math.max(2, Math.floor(cw / data.length) - 1);

    const times = data.map(d => new Date(d.t).getTime());

    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-height:${h}px" role="img" aria-label="Noise floor column chart"><title>Noise floor over time</title>`;

    // Inline style for hover highlighting
    svg += `<style>.nf-bar{transition:opacity 0.05s}.nf-bar:hover{opacity:0.75;stroke:var(--text);stroke-width:1}</style>`;

    // Chart title
    svg += `<text x="${pad.left}" y="12" font-size="10" fill="var(--text-muted)" font-weight="600">Noise Floor dBm</text>`;

    // Y-axis labels + grid lines
    const yTicks = 5;
    for (let i = 0; i <= yTicks; i++) {
      const v = adjMinV + (rangeV * i / yTicks);
      const y = sy(v);
      svg += `<text x="${pad.left - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--text-muted)">${v.toFixed(0)}</text>`;
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${w - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="0.3"/>`;
    }

    // Reboot markers
    svg += rfRebootMarkers(reboots, sx, pad, h, w);

    // X-axis labels
    svg += rfXAxisLabels(data, sx, h, pad);

    // Color-coded columns
    for (let i = 0; i < data.length; i++) {
      const t = times[i];
      const v = data[i].v;
      const x = sx(t) - colW / 2;
      const y = sy(v);
      const barH = pad.top + ch - y;

      // Threshold color: green < -100, yellow -100 to -85, red >= -85
      let color;
      if (v < -100) color = 'var(--success, #22c55e)';
      else if (v < -85) color = 'var(--warning, #eab308)';
      else color = 'var(--danger, #ef4444)';

      const ts = new Date(data[i].t).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
      const tip = `NF: ${v.toFixed(1)} dBm\n${ts}`;

      svg += `<rect class="nf-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${colW}" height="${Math.max(0, barH).toFixed(1)}" fill="${color}" rx="0.5"><title>${tip}</title></rect>`;
    }

    // Y-axis label
    svg += `<text x="12" y="${(h / 2)}" text-anchor="middle" font-size="10" fill="var(--text-muted)" transform="rotate(-90,12,${h/2})">dBm</text>`;

    // Legend
    const legendY = pad.top + 2;
    const legendX = w - pad.right - 140;
    svg += `<rect x="${legendX}" y="${legendY}" width="8" height="8" fill="var(--success, #22c55e)" rx="1"/>`;
    svg += `<text x="${legendX + 11}" y="${legendY + 7}" font-size="8" fill="var(--text-muted)">&lt; -100</text>`;
    svg += `<rect x="${legendX + 48}" y="${legendY}" width="8" height="8" fill="var(--warning, #eab308)" rx="1"/>`;
    svg += `<text x="${legendX + 59}" y="${legendY + 7}" font-size="8" fill="var(--text-muted)">-100…-85</text>`;
    svg += `<rect x="${legendX + 105}" y="${legendY}" width="8" height="8" fill="var(--danger, #ef4444)" rx="1"/>`;
    svg += `<text x="${legendX + 116}" y="${legendY + 7}" font-size="8" fill="var(--text-muted)">≥ -85</text>`;

    svg += '</svg>';
    return svg;
  }

  // #2129: the chips of Clock Health. Every severity the server sends has a
  // chip (a chip exists only when it counts something, except the four that
  // are always shown), so the chips add up to "All".
  var CLOCK_CHIP_ORDER = ['ok', 'warning', 'critical', 'absurd', 'bimodal_clock', 'no_clock'];
  var CLOCK_CHIP_ALWAYS = { ok: 1, warning: 1, critical: 1, absurd: 1, no_clock: 1 };
  function clockHealthChips(rows) {
    var counts = {};
    (rows || []).forEach(function (n) { counts[n.severity] = (counts[n.severity] || 0) + 1; });
    var chips = [{ key: 'all', label: 'All', count: (rows || []).length }];
    CLOCK_CHIP_ORDER.forEach(function (k) {
      if (counts[k] || CLOCK_CHIP_ALWAYS[k]) chips.push({ key: k, label: SKEW_SEVERITY_LABELS[k] || k, count: counts[k] || 0 });
    });
    return chips;
  }

  // #690 — Clock Health fleet view (M3)
  async function renderClockHealthTab(el) {
    const live = _takeDrawTicket('clock-health');
    el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading clock health data…</div>';
    try {
      const aqs = _nodeScopeQs();
      var data = await (await fetch('/api/nodes/clock-skew' + (aqs ? '?' + aqs.slice(1) : ''))).json();
      if (!live()) return;
      if (!Array.isArray(data) || !data.length) {
        el.innerHTML = '<div class="text-center text-muted" style="padding:40px">No clock skew data available. Nodes need recent adverts for clock analysis.</div>';
        return;
      }

      // State
      var activeFilter = 'all';
      var sortKey = 'severity';
      var sortDir = 'asc'; // severity worst-first

      function render() {
        // Filter
        var filtered = activeFilter === 'all' ? data : data.filter(function(n) { return n.severity === activeFilter; });

        // Sort
        filtered = filtered.slice().sort(function(a, b) {
          var v;
          if (sortKey === 'severity') {
            v = (SKEW_SEVERITY_ORDER[a.severity] || 9) - (SKEW_SEVERITY_ORDER[b.severity] || 9);
          } else if (sortKey === 'skew') {
            v = Math.abs(window.currentSkewValue(b) || 0) - Math.abs(window.currentSkewValue(a) || 0);
          } else if (sortKey === 'name') {
            v = (a.nodeName || '').localeCompare(b.nodeName || '');
          } else if (sortKey === 'drift') {
            v = Math.abs(b.driftPerDaySec || 0) - Math.abs(a.driftPerDaySec || 0);
          }
          return sortDir === 'desc' ? -v : v;
        });

        // Filter buttons (also serve as summary — no separate stats pills needed)
        var chips = clockHealthChips(data);
        var filterHtml = '<div style="margin-bottom:10px">' + chips.map(function(c) {
          var f = c.key;
          var dot = f !== 'all' ? '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + SKEW_SEVERITY_COLORS[f] + ';margin-right:4px;vertical-align:middle"></span>' : '';
          return '<button class="clock-filter-btn' + (activeFilter === f ? ' active' : '') + '" data-filter="' + f + '">' +
            dot + c.label + ' (' + c.count + ')' +
            '</button>';
        }).join('') + '</div>';

        // Table
        var rowsHtml = filtered.map(function(n) {
          var rowClass = 'clock-fleet-row--' + (n.severity || 'ok');
          var lastAdv = n.lastObservedTS ? new Date(n.lastObservedTS * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC') : '—';
          var skewVal = window.currentSkewValue(n);
          var skewText = n.severity === 'no_clock' ? 'No Clock' : formatSkew(skewVal);
          var driftText = n.severity === 'no_clock' || !n.driftPerDaySec ? '–' : formatDrift(n.driftPerDaySec);
          return '<tr class="' + rowClass + '" data-pubkey="' + esc(n.pubkey) + '" style="cursor:pointer">' +
            '<td><strong>' + esc(n.nodeName || n.pubkey.slice(0, 12)) + '</strong></td>' +
            '<td style="font-family:var(--mono,monospace)">' + skewText + '</td>' +
            '<td>' + renderSkewBadge(n.severity, skewVal, n) + '</td>' +
            '<td style="font-family:var(--mono,monospace)">' + driftText + '</td>' +
            '<td style="font-size:11px">' + lastAdv + '</td>' +
            '</tr>';
        }).join('');

        // #1872: a filter or sort click calls render() again, without
        // renderTab, so the scroll wrapper is part of the markup.
        el.innerHTML = '<h3 style="margin:0 0 10px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Clock Health</h3>' +
          filterHtml +
          '<div class="analytics-table-scroll"><table class="data-table analytics-table" id="clock-health-table">' +
          '<thead><tr>' +
          '<th data-sort-col="name" style="cursor:pointer">Name</th>' +
          '<th data-sort-col="skew" style="cursor:pointer">Skew</th>' +
          '<th data-sort-col="severity" style="cursor:pointer">Severity</th>' +
          '<th data-sort-col="drift" style="cursor:pointer">Drift Rate</th>' +
          '<th>Last Advert</th>' +
          '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';

        // Bind filter clicks
        el.querySelectorAll('.clock-filter-btn').forEach(function(btn) {
          btn.addEventListener('click', function() {
            activeFilter = btn.dataset.filter;
            render();
          });
        });

        // Bind header sort clicks
        el.querySelectorAll('[data-sort-col]').forEach(function(th) {
          th.addEventListener('click', function() {
            var col = th.dataset.sortCol;
            if (sortKey === col) { sortDir = sortDir === 'asc' ? 'desc' : 'asc'; }
            else { sortKey = col; sortDir = 'asc'; }
            render();
          });
        });

        // Bind row clicks → navigate to node
        el.querySelectorAll('tr[data-pubkey]').forEach(function(tr) {
          tr.addEventListener('click', function() {
            location.hash = '#/nodes/' + encodeURIComponent(tr.dataset.pubkey);
          });
        });
      }

      render();
    } catch (err) {
      if (!live()) return;
      el.innerHTML = '<div class="text-center" style="color:var(--status-red);padding:40px">Failed to load clock health data: ' + esc(String(err)) + '</div>';
    }
  }

  // ===================== SCOPES =====================
  async function renderScopesTab(el) {
    // Both views are deep-linked: ?sub= and ?swin= (#205).
    var scopesView = restoreViewParams([SCOPES_SUBTAB, SCOPES_WINDOW]);
    if (el._refreshScopes && el.querySelector('#scopes-cards')) { el._refreshScopes(scopesView); return; }
    var selectedSubtab = scopesView[0];
    var selectedWindow = scopesView[1];
    var statsLoadedWindow = null;

    // #1852: the tab grew to stacked sections (windowed adoption stats,
    // all-time region breakdowns, all-time node/repeater hygiene lists) —
    // grouped into sub-tabs so a visitor sees one coherent screen at a
    // time instead of one long scroll. Purely presentational: every
    // group's data still loads together (one #scope-stats fetch + the
    // hop-depth fetch + the two hygiene sections' own fetchAllNodes
    // calls), only DOM visibility is gated on the active sub-tab. The
    // 1h/24h/7d window picker affects Overview and Hop Depth (both
    // windowed) but not the all-time Regions/Hygiene groups, so each
    // windowed panel gets its own copy of the picker buttons rather than
    // one shared control above the sub-tab bar — every button still
    // drives the same selectedWindow/load(), see the click listener below.

    // Role/text/geo filter for the "Nodes Without a Default Scope" section
    // below. Lives at this scope (not inside updateData) so it survives
    // the 60s auto-refresh re-render — same reasoning as selectedWindow
    // above, just kept in memory rather than sessionStorage since it's a
    // finer-grained, more transient filter.
    var noScopeFilter = { role: '', q: '', geo: '' };

    // Geo filter for "Repeaters Never Relaying Any Scope" below — same
    // domestic/foreign split as noScopeFilter.geo, kept separate since the
    // two sections' result sets are independent (see
    // computeRepeatersNeverRelayingScope's doc comment).
    var neverRelayFilter = { geo: '' };

    // Encrypted/unencrypted filter for "Scope Adoption by Channel" below —
    // same persistence reasoning as noScopeFilter above. '' = all,
    // 'encrypted' = channel_hash prefixed 'enc_' (undecryptable at ingest,
    // see db.go GetChannelScopeAdoption), 'unencrypted' = everything else
    // (plain channel names — never encrypted to begin with).
    var adoptFilter = { mode: '' };

    // Fix 5: write static frame only once
    if (!el.querySelector('#scopes-cards')) {
      el.innerHTML =
        '<h3 style="margin:0 0 4px">Scope Statistics</h3>' +
        '<p class="text-muted" style="margin:0 0 12px;font-size:0.85em">' +
          'Denominator is all observed transmissions. Only TRANSPORT_FLOOD (0) and TRANSPORT_DIRECT (3) routes carry a scope; FLOOD (1) and DIRECT (2) are inherently unscoped per MeshCore protocol.' +
        '</p>' +
        '<div class="analytics-tabs" id="scopesSubtabs" style="margin-bottom:12px">' +
          [
            { key: 'overview', label: 'Overview' },
            { key: 'hopdepth', label: 'Hop Depth' },
            { key: 'regions', label: 'Regions' },
            { key: 'hygiene', label: 'Hygiene' },
            { key: 'audit', label: 'Scope Audit' },
          ].map(function(t) {
            return '<button class="tab-btn' + (selectedSubtab === t.key ? ' active' : '') + '" data-subtab="' + t.key + '">' + t.label + '</button>';
          }).join('') +
        '</div>' +
        '<div id="scopes-panel-overview" style="display:' + (selectedSubtab === 'overview' ? '' : 'none') + '">' +
          '<div style="margin-bottom:12px">' +
            ['1h', '24h', '7d'].map(function(v) {
              return '<button class="tab-btn' + (selectedWindow === v ? ' active' : '') + '" data-win="' + v + '">' + v + '</button>';
            }).join('') +
          '</div>' +
          '<div id="scopes-cards" class="stats-grid" style="margin-bottom:16px"></div>' +
          '<div id="scopes-highlights" style="margin-bottom:16px"></div>' +
          '<div id="scopes-hourly" style="margin-bottom:16px"></div>' +
          '<div id="scopes-channel-messages" style="margin-bottom:16px"></div>' +
          '<div id="scopes-channel-adoption" style="margin-bottom:16px"></div>' +
          '<div class="text-center text-muted" id="scopes-loading" style="padding:20px">Loading scope stats…</div>' +
          '<details style="margin-top:16px">' +
            '<summary style="cursor:pointer;font-weight:600;padding:2px 0">Region Breakdown &amp; Trend</summary>' +
            '<table class="data-table analytics-table" style="margin:8px 0">' +
              '<thead><tr><th>Region</th><th>Messages</th><th>% of Scoped</th></tr></thead>' +
              '<tbody id="scopes-tbody"></tbody>' +
            '</table>' +
            '<div id="scopes-chart"></div>' +
          '</details>' +
        '</div>' +
        '<div id="scopes-panel-hopdepth" style="display:' + (selectedSubtab === 'hopdepth' ? '' : 'none') + '">' +
          '<div style="margin-bottom:12px">' +
            ['1h', '24h', '7d'].map(function(v) {
              return '<button class="tab-btn' + (selectedWindow === v ? ' active' : '') + '" data-win="' + v + '">' + v + '</button>';
            }).join('') +
          '</div>' +
          '<div id="scopes-hop-depth"></div>' +
        '</div>' +
        '<div id="scopes-panel-regions" style="display:' + (selectedSubtab === 'regions' ? '' : 'none') + '">' +
          '<div id="scopes-area-adoption"></div>' +
          '<div id="scopes-utilization"></div>' +
          '<div id="scopes-repeaters" style="margin-top:16px"></div>' +
          '<div id="scopes-origin-nodes" style="margin-top:16px"></div>' +
          '<div id="scopes-bridges" style="margin-top:16px"></div>' +
        '</div>' +
        '<div id="scopes-panel-audit" style="display:' + (selectedSubtab === 'audit' ? '' : 'none') + '"></div>' +
        '<div id="scopes-panel-hygiene" style="display:' + (selectedSubtab === 'hygiene' ? '' : 'none') + '">' +
          '<div id="scopes-message-hash-scope" style="margin-bottom:16px"></div>' +
          '<div id="scopes-no-scope"></div>' +
          '<div id="scopes-never-relay-scope" style="margin-top:16px"></div>' +
        '</div>';

      // Audit is lazy: it fetches only its own bulk endpoint while active.
      _stopScopeAudit();
      var auditPanel = el.querySelector('#scopes-panel-audit');
      var auditView = window.ScopeAudit ? window.ScopeAudit.mount(auditPanel, {
        api: api, hash: function() { return location.hash; },
        onWindow: function(w) {
          selectedWindow = w; setViewParam(SCOPES_WINDOW, w);
          el.querySelectorAll('[data-win]').forEach(function(b) { b.classList.toggle('active', b.dataset.win === w); });
          load(w);
        },
        // #414 — the transport view counts only observers in the global region selection.
        region: function() { return window.RegionFilter && RegionFilter.getRegionParam ? RegionFilter.getRegionParam() : ''; },
        onState: function(query, page, view, scope, loc) {
          var region = view === 'transport' && window.RegionFilter && RegionFilter.getRegionParam ? RegionFilter.getRegionParam() : '';
          history.replaceState(history.state, '', window.ScopeAudit.hashWithState(location.hash, query, page, view, scope, region, loc));
        }
      }) : null;
      _scopeAuditView = auditView;
      if (auditView) auditView.setActive(selectedSubtab === 'audit');

      // Sub-tab click listener (once).
      var subtabsEl = el.querySelector('#scopesSubtabs');
      if (subtabsEl) {
        subtabsEl.addEventListener('click', function(e) {
          var btn = e.target.closest('[data-subtab]');
          if (!btn) return;
          selectedSubtab = btn.dataset.subtab;
          setViewParam(SCOPES_SUBTAB, selectedSubtab);
          subtabsEl.querySelectorAll('[data-subtab]').forEach(function(b) { b.classList.toggle('active', b.dataset.subtab === selectedSubtab); });
          SCOPES_SUBTAB.allowed.forEach(function(key) {
            var panel = document.getElementById('scopes-panel-' + key);
            if (panel) panel.style.display = key === selectedSubtab ? '' : 'none';
          });
          if (auditView) auditView.setActive(selectedSubtab === 'audit');
          if (selectedSubtab === 'audit' || statsLoadedWindow !== selectedWindow) load(selectedWindow);
          else if (selectedSubtab === 'hygiene') loadMessageHashScope();
        });
      }

      // Attach window-button click listeners (once)
      el.querySelectorAll('[data-win]').forEach(function(btn) {
        if (btn.dataset.auditWindow) return;
        btn.addEventListener('click', function() {
          selectedWindow = btn.dataset.win;
          setViewParam(SCOPES_WINDOW, selectedWindow);
          el.querySelectorAll('[data-win]').forEach(function(b) { b.classList.toggle('active', b.dataset.win === selectedWindow); });
          load(selectedWindow);
        });
      });
    }

    function pct(n, total) {
      if (!total) return '—';
      return (n / total * 100).toFixed(1) + '%';
    }

    // Collapsed-by-default <details> wrapper for a scope-tab subsection —
    // title can include a dynamic count ("Nodes Not Using Any Scope
    // (1423 of 1491)") since it's built at render time with the real data
    // already in hand, unlike a static skeleton-level heading would be.
    // `key` is a stable identifier (independent of the dynamic count in
    // `title`) used by setSectionHtml to restore this section's open/closed
    // state across the 60s auto-refresh re-render below.
    // Description lives inside <summary> (not as a sibling of it) so it
    // stays visible while collapsed — <details> only ever hides its
    // children other than the summary, and the summary itself is always
    // shown regardless of open state.
    function detailsSection(title, description, bodyHtml, key) {
      return '<details style="margin-top:16px"' + (key ? ' data-key="' + esc(key) + '"' : '') + '>' +
        '<summary style="cursor:pointer;padding:2px 0">' +
          '<span style="font-weight:600">' + title + '</span>' +
          (description ? '<div class="text-muted" style="font-weight:400;font-size:0.85em;margin-top:2px">' + description + '</div>' : '') +
        '</summary>' +
        '<div style="margin:8px 0 0 2px">' + bodyHtml + '</div>' +
      '</details>';
    }

    // The 60s auto-refresh below rebuilds each section's innerHTML from
    // scratch, which would otherwise silently re-collapse any <details> a
    // visitor had open mid-read. Captures open state by data-key (falling
    // back to summary text for nested details that don't set one, e.g. the
    // per-region groups) before replacing, then reapplies it after.
    // #1872: the section tables put their own scroll wrapper in this html:
    // the sections arrive after renderTab's frame and are redrawn by
    // filters, the window buttons and the 60 s refresh.
    function setSectionHtml(container, html) {
      if (!container) return;
      var openKeys = [];
      container.querySelectorAll('details[open]').forEach(function(d) {
        var s = d.querySelector('summary');
        openKeys.push(d.getAttribute('data-key') || (s ? s.textContent : ''));
      });
      container.innerHTML = html;
      if (openKeys.length) {
        container.querySelectorAll('details').forEach(function(d) {
          var s = d.querySelector('summary');
          var k = d.getAttribute('data-key') || (s ? s.textContent : '');
          if (k && openKeys.indexOf(k) !== -1) d.open = true;
        });
      }
    }

    // Renders (and re-renders, on every filter change) the "Nodes Without
    // a Default Scope" section from an already-fetched node list — role
    // buttons and the search box filter that same in-memory list, so
    // narrowing to e.g. just companions never re-fetches. The search
    // input's own re-render (triggered by typing) would otherwise steal
    // focus every keystroke since setSectionHtml rebuilds the whole
    // section including the input; focus + caret are captured before and
    // restored after for that reason.
    function renderNoScopeSection(allNodes) {
      var noScopeElInner = document.getElementById('scopes-no-scope');
      if (!noScopeElInner) return;

      var searchFocused = document.activeElement && document.activeElement.id === 'noScopeSearch';
      var caretPos = searchFocused ? document.activeElement.selectionStart : null;

      var noScope = computeNodesWithoutScope(allNodes, 100, { role: noScopeFilter.role, q: noScopeFilter.q, geo: noScopeFilter.geo });
      var roleSummaryText = noScope.roleSummary.map(function(r) { return r.count.toLocaleString() + ' ' + esc(r.role); }).join(', ');

      var roleButtons = '<button type="button" class="tab-btn' + (!noScopeFilter.role ? ' active' : '') +
          '" data-role-filter="">All (' + noScope.total.toLocaleString() + ')</button>' +
        noScope.roleSummary.map(function(r) {
          return '<button type="button" class="tab-btn' + (noScopeFilter.role === r.role ? ' active' : '') +
            '" data-role-filter="' + esc(r.role) + '">' + esc(r.role) + ' (' + r.count.toLocaleString() + ')</button>';
        }).join('');

      var controlsHtml = geoFilterButtons(noScopeFilter, 'geo-filter') +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:4px 0 10px">' +
        roleButtons +
        '<input type="text" id="noScopeSearch" placeholder="Search by name or key…" value="' + esc(noScopeFilter.q, true) + '" ' +
          'style="margin-left:4px;padding:4px 8px;background:var(--card-bg);border:1px solid var(--border);border-radius:4px;color:var(--text);font-size:0.85em;min-width:180px">' +
        '</div>';

      var resultsBody;
      if (noScope.sortedCapped.length > 0) {
        var noScopeRows = noScope.sortedCapped.map(function(n) {
          return '<tr><td><a href="#/nodes/' + encodeURIComponent(n.public_key) + '">' + esc(n.name || n.public_key) + '</a></td>' +
            '<td>' + esc(n.role || '—') + '</td>' +
            '<td>' + timeAgo(n.last_seen) + '</td></tr>';
        }).join('');
        resultsBody = '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
          '<thead><tr><th>Node</th><th>Role</th><th>Last Seen</th></tr></thead>' +
          '<tbody>' + noScopeRows + '</tbody>' +
          '</table></div>';
      } else if (noScopeFilter.role || noScopeFilter.q || noScopeFilter.geo) {
        resultsBody = '<p class="text-muted" style="font-size:0.85em">No nodes without a default scope match this filter.</p>';
      } else {
        resultsBody = '<p class="text-muted" style="font-size:0.85em">Every known node has a configured default scope.</p>';
      }

      setSectionHtml(noScopeElInner, detailsSection(
        'Nodes Without a Default Scope (' + noScope.total.toLocaleString() + ' of ' + allNodes.length.toLocaleString() + ')',
        'Nodes with no <code>default_scope</code> configured — they never set a hashRegions region for themselves in their own adverts. By role: ' + (roleSummaryText || 'none') + '. ' +
          'Sorted by most-recently-active first' +
          (noScope.filteredTotal !== noScope.total ? ', filtered to ' + noScope.filteredTotal.toLocaleString() + ' matching below' : '') +
          (noScope.truncated ? ' (capped at ' + noScope.sortedCapped.length + ')' : '') + '.',
        controlsHtml + resultsBody,
        'no-scope'
      ));

      var sectionEl = document.getElementById('scopes-no-scope');
      if (!sectionEl) return;

      sectionEl.querySelectorAll('[data-role-filter]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          noScopeFilter.role = btn.dataset.roleFilter || '';
          renderNoScopeSection(allNodes);
        });
      });

      sectionEl.querySelectorAll('[data-geo-filter]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          noScopeFilter.geo = btn.dataset.geoFilter || '';
          renderNoScopeSection(allNodes);
        });
      });

      var searchInput = sectionEl.querySelector('#noScopeSearch');
      if (searchInput) {
        searchInput.addEventListener('input', debounce(function() {
          noScopeFilter.q = searchInput.value;
          renderNoScopeSection(allNodes);
        }, 200));
        if (searchFocused) {
          searchInput.focus();
          if (caretPos != null) {
            try { searchInput.setSelectionRange(caretPos, caretPos); } catch (e) { /* ignore */ }
          }
        }
      }
    }

    // Renders (and re-renders, on filter change) "Scope Adoption by
    // Channel" from the already-fetched `adoption` array — uncapped
    // server-side (see db.go GetChannelScopeAdoption), so every channel
    // seen in the window shows up here, filterable by whether its
    // channel_hash carries the 'enc_' prefix db.go uses for channels the
    // ingestor couldn't decrypt.
    function renderAdoptSection(adoption) {
      var adoptElInner = document.getElementById('scopes-channel-adoption');
      if (!adoptElInner) return;

      function isEncrypted(ca) { return !!(ca.channel && ca.channel.indexOf('enc_') === 0); }
      var encryptedCount = adoption.filter(isEncrypted).length;
      var unencryptedCount = adoption.length - encryptedCount;

      var filtered = adoption;
      if (adoptFilter.mode === 'encrypted') filtered = adoption.filter(isEncrypted);
      else if (adoptFilter.mode === 'unencrypted') filtered = adoption.filter(function(ca) { return !isEncrypted(ca); });

      var filterButtons = '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">' +
        '<button type="button" class="tab-btn' + (!adoptFilter.mode ? ' active' : '') + '" data-adopt-filter="">All (' + adoption.length.toLocaleString() + ')</button>' +
        '<button type="button" class="tab-btn' + (adoptFilter.mode === 'unencrypted' ? ' active' : '') + '" data-adopt-filter="unencrypted">Unencrypted (' + unencryptedCount.toLocaleString() + ')</button>' +
        '<button type="button" class="tab-btn' + (adoptFilter.mode === 'encrypted' ? ' active' : '') + '" data-adopt-filter="encrypted">Encrypted (' + encryptedCount.toLocaleString() + ')</button>' +
        '</div>';

      var adoptBody;
      if (filtered.length > 0) {
        var adoptRows = filtered.map(function(ca) {
          var caOverall = ca.scoped + ca.unscoped;
          var label = isEncrypted(ca) ? 'Encrypted (0x' + ca.channel.slice(4).toUpperCase() + ')' : ca.channel;
          var regionsHtml = (ca.regions && ca.regions.length)
            ? ca.regions.map(function(r) { return '<code>' + esc(r) + '</code>'; }).join(', ')
            : '<span class="text-muted">—</span>';
          return '<tr>' +
            '<td><code>' + esc(label) + '</code></td>' +
            '<td>' + ca.totalMessages.toLocaleString() + '</td>' +
            '<td>' + ca.scoped.toLocaleString() + ' (' + pct(ca.scoped, caOverall) + ')</td>' +
            '<td>' + ca.unscoped.toLocaleString() + '</td>' +
            '<td>' + ca.unknownScope.toLocaleString() + '</td>' +
            '<td>' + regionsHtml + '</td>' +
            '</tr>';
        }).join('');
        adoptBody = '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
          '<thead><tr><th>Channel</th><th>Messages</th><th>Scoped</th><th>Unscoped</th><th>Unknown</th><th>Regions Used</th></tr></thead>' +
          '<tbody>' + adoptRows + '</tbody>' +
          '</table></div>';
      } else if (adoption.length > 0) {
        adoptBody = '<p class="text-muted" style="font-size:0.85em">No channels match this filter.</p>';
      } else {
        adoptBody = '<p class="text-muted" style="font-size:0.85em">No channel messages in this window.</p>';
      }

      setSectionHtml(adoptElInner, detailsSection(
        'Scope Adoption by Channel (' + adoption.length.toLocaleString() + ')',
        'Which channels actually use region scoping vs which never do — every channel seen in this window.',
        adoption.length > 0 ? (filterButtons + adoptBody) : adoptBody,
        'scope-adoption'
      ));

      var sectionEl = document.getElementById('scopes-channel-adoption');
      if (!sectionEl) return;
      sectionEl.querySelectorAll('[data-adopt-filter]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          adoptFilter.mode = btn.dataset.adoptFilter || '';
          renderAdoptSection(adoption);
        });
      });
    }

    // #1045: the Hygiene view's message counts (24 h / 7 days / 30 days),
    // fetched only while that view is shown (public/analytics-message-hash-scope.js).
    function loadMessageHashScope() {
      if (selectedSubtab !== 'hygiene' || !window.MessageHashScope) return;
      window.MessageHashScope.load(document.getElementById('scopes-message-hash-scope'), api);
    }

    async function load(w) {
      loadMessageHashScope();
      if (selectedSubtab === 'audit') {
        if (auditView) return auditView.load(w);
        el.querySelector('#scopes-panel-audit').textContent = 'Scope Audit could not initialize. Reload to retry.';
        return;
      }

      // #2112: a window button, the 60 s refresh and a re-render each take a
      // draw ticket, so only the newest load draws, stores its window, shows
      // its error or hides the spinner, and only while Scopes is open.
      var live = _takeDrawTicket('scopes');
      var loadingEl = document.getElementById('scopes-loading');
      if (loadingEl) loadingEl.style.display = '';
      try {
        // Fix 4: use api() instead of raw fetch()
        var data = await api('/scope-stats?window=' + encodeURIComponent(w), { ttl: 30000 });
        if (!live()) return;
        if (loadingEl) loadingEl.style.display = 'none';
        if (data.error) {
          var cardsEl2 = document.getElementById('scopes-cards');
          if (cardsEl2) cardsEl2.innerHTML = '<div class="text-center text-muted" style="padding:20px">' + esc(data.error) + '</div>';
          return;
        }
        await updateData(data, w, live); // it checks live() after each await
        if (!live()) return;
        statsLoadedWindow = w;
      } catch (err) {
        if (!live()) return;
        if (loadingEl) loadingEl.style.display = 'none';
        var cardsEl3 = document.getElementById('scopes-cards');
        if (cardsEl3) cardsEl3.innerHTML = '<div class="text-center" style="color:var(--status-red);padding:20px">Failed to load scope stats: ' + esc(String(err)) + '</div>';
      }
    }

    // regionScope -> area label lookup, e.g. "dk-aarhus" -> "Aarhus by".
    // An area can link more than one scope (e.g. Europa: both "eu" and
    // "europe"), so each one gets its own entry pointing back to the same
    // label. Areas rarely change, so this is fetched once and reused
    // across every region-code section below rather than re-fetched per
    // render.
    var regionAreaLabels = null;
    // PR#2119 review: the fetch itself is shared, so a newer load that
    // starts while an older one waits for the area names waits for the same
    // answer. It used to find the still-empty object and draw without the
    // names, and the older load, the only one that waited, no longer draws.
    var regionAreaLabelsLoad = null;
    function loadRegionAreaLabels() {
      if (!regionAreaLabelsLoad) regionAreaLabelsLoad = (async function () {
        var labels = {};
        try {
          var areas = await api('/config/areas', { ttl: CLIENT_TTL.nodeDetail });
          (areas || []).forEach(function(a) {
            (a.regionScopes || []).forEach(function(rs) {
              labels[rs.toLowerCase()] = a.label;
            });
          });
        } catch (e) {
          // Region codes render unlabeled this time; the next load asks
          // again instead of keeping the failure for the tab's life
          // (PR#2119 review G3). Loads already waiting get this answer.
          regionAreaLabelsLoad = null;
        }
        regionAreaLabels = labels;
        return labels;
      })();
      return regionAreaLabelsLoad;
    }
    // A configured hashRegions name is always "#"-prefixed (see
    // internal/regions.Normalize); AreaEntry.RegionScopes entries are
    // stored without it, so strip before looking up.
    function regionAreaLabel(rawRegionName) {
      if (!regionAreaLabels || !rawRegionName) return null;
      var key = String(rawRegionName).replace(/^#/, '').toLowerCase();
      return regionAreaLabels[key] || null;
    }
    function regionCodeHtml(rawRegionName) {
      var label = regionAreaLabel(rawRegionName);
      return '<code>' + esc(rawRegionName) + '</code>' + (label ? ' <span class="text-muted">(' + esc(label) + ')</span>' : '');
    }

    // live: load()'s draw ticket (#2112), checked after every await.
    async function updateData(d, w, live) {
      await loadRegionAreaLabels();
      if (!live()) return;
      var s = d.summary;
      // #1838: denominator = transport-carrying transmissions (route_type 0,3).
      // Unscoped now includes non-transport routes (1,2) which are inherently
      // unscoped by MeshCore protocol, so unscoped can exceed transportTotal.
      var total = s.transportTotal || 0;
      var overall = (s.scoped || 0) + (s.unscoped || 0);

      // Summary cards
      var cardsEl = document.getElementById('scopes-cards');
      if (cardsEl) {
        cardsEl.innerHTML = [
          { label: 'Transport Total', value: total.toLocaleString(), note: 'routes 0,3 (carry scope)' },
          { label: 'Scoped', value: s.scoped.toLocaleString(), note: pct(s.scoped, overall) + ' of all traffic' },
          { label: 'Unscoped', value: s.unscoped.toLocaleString(), note: pct(s.unscoped, overall) + ' of all traffic' },
          { label: 'Unknown Scope', value: s.unknownScope.toLocaleString(), note: pct(s.unknownScope, s.scoped) + ' of scoped' },
        ].map(function(c) {
          return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
            '<div class="stat-label">' + c.label + '</div>' +
            (c.note ? '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div>' : '') +
            '</div>';
        }).join('');
      }

      // Highlights row: the single most-asked-about number from each of
      // the Regions and Hygiene sub-tabs, surfaced here so a visitor
      // doesn't have to switch sub-tabs to see them. Region/bridge counts
      // come straight off `d` (already fetched above); the two
      // node-list-derived counts need `allNodes`, fetched once here and
      // reused below by the Hygiene sections themselves instead of each
      // fetching their own copy.
      var highlightsEl = document.getElementById('scopes-highlights');
      var allNodes = null;
      try {
        var allNodesResp = await fetchAllNodes('', { ttl: CLIENT_TTL.nodeList });
        allNodes = allNodesResp.nodes || allNodesResp;
      } catch (e) {
        allNodes = null;
      }
      if (!live()) return;
      if (highlightsEl) {
        var hlConfigured = d.configuredRegions || 0;
        var hlUnused = (d.unusedRegions || []).length;
        var hlUsed = hlConfigured - hlUnused;
        var hlBridges = (d.bridgeRepeaters || []).length;
        var hlNoScope = allNodes ? computeNodesWithoutScope(allNodes, 0).total : null;
        var hlNeverRelay = allNodes ? computeRepeatersNeverRelayingScope(allNodes, 0).total : null;
        highlightsEl.innerHTML = '<div class="stats-grid">' +
          [
            {
              label: 'Regions Used',
              value: hlConfigured > 0 ? hlUsed.toLocaleString() + ' / ' + hlConfigured.toLocaleString() : '—',
              note: hlConfigured > 0 ? pct(hlUsed, hlConfigured) + ' of configured' : 'no hashRegions configured',
            },
            {
              label: 'Bridge Repeaters',
              value: hlBridges.toLocaleString(),
              note: 'relay for 2+ regions',
            },
            {
              label: 'Nodes W/O Default Scope',
              value: hlNoScope != null ? hlNoScope.toLocaleString() : '—',
              note: (hlNoScope != null && allNodes.length) ? pct(hlNoScope, allNodes.length) + ' of all nodes' : '',
            },
            {
              label: 'Never Relaying Scope',
              value: hlNeverRelay != null ? hlNeverRelay.toLocaleString() : '—',
              note: 'repeaters/rooms',
            },
          ].map(function(c) {
            return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
              '<div class="stat-label">' + c.label + '</div>' +
              (c.note ? '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div>' : '') +
              '</div>';
          }).join('') +
        '</div>';
      }

      // Flood-containment check: is scoping actually working, i.e. does
      // scoped traffic travel fewer relay hops than unscoped traffic before
      // a repeater's flood.max cap kicks in? Same 0-based per-node hop
      // index as /api/nodes/{pubkey}/hop_analytics (issue #1812) — NOT the
      // unrelated observer-distance hopDistribution field.
      var hopDepthEl = document.getElementById('scopes-hop-depth');
      var hopDepthData = null;
      try {
        hopDepthData = await api('/analytics/hop-depth?window=' + encodeURIComponent(w), { ttl: 30000 });
      } catch (e) {
        hopDepthData = null;
      }
      if (!live()) return;
      if (hopDepthEl) {
        hopDepthEl.innerHTML = renderHopDepthSectionHtml(hopDepthData);
      }

      // Channel-messages-only breakdown: same scoped/unscoped/unknown
      // question as the cards above, but restricted to payload_type=5
      // (channel chat) — most channel traffic is plain FLOOD, so this can
      // read very differently from the all-traffic numbers above.
      var chanEl = document.getElementById('scopes-channel-messages');
      if (chanEl) {
        var cm = d.channelMessages;
        if (cm && cm.totalMessages > 0) {
          var cmOverall = cm.scoped + cm.unscoped;
          chanEl.innerHTML =
            '<h4 style="margin:0 0 4px">Channel Messages</h4>' +
            '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Same scoped/unscoped/unknown breakdown, restricted to channel chat messages only.</p>' +
            '<div class="stats-grid">' +
            [
              { label: 'Total Messages', value: cm.totalMessages.toLocaleString(), note: null },
              { label: 'Scoped', value: cm.scoped.toLocaleString(), note: pct(cm.scoped, cmOverall) + ' of channel messages' },
              { label: 'Unscoped', value: cm.unscoped.toLocaleString(), note: pct(cm.unscoped, cmOverall) + ' of channel messages' },
              { label: 'Unknown Scope', value: cm.unknownScope.toLocaleString(), note: pct(cm.unknownScope, cm.scoped) + ' of scoped' },
            ].map(function(c) {
              return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
                '<div class="stat-label">' + c.label + '</div>' +
                (c.note ? '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div>' : '') +
                '</div>';
            }).join('') +
            '</div>';
        } else {
          chanEl.innerHTML = '';
        }
      }

      // Channel scope adoption: the Channel Messages breakdown above, but
      // per channel — which specific channels actually use region scoping
      // vs which never do. Uncapped; filterable by encrypted/unencrypted.
      var adoptEl = document.getElementById('scopes-channel-adoption');
      if (adoptEl) {
        renderAdoptSection(d.channelScopeAdoption || []);
      }

      // Per-region table
      var tbodyEl = document.getElementById('scopes-tbody');
      if (tbodyEl) {
        var tableBody = '';
        if (d.byRegion && d.byRegion.length) {
          tableBody = d.byRegion.map(function(r) {
            return '<tr><td><code>' + esc(r.name) + '</code></td>' +
              '<td>' + r.count.toLocaleString() + '</td>' +
              '<td>' + pct(r.count, s.scoped) + '</td></tr>';
          }).join('');
          if (s.unknownScope > 0) {
            tableBody += '<tr><td><em class="text-muted">Unknown scope</em></td>' +
              '<td>' + s.unknownScope.toLocaleString() + '</td>' +
              '<td>' + pct(s.unknownScope, s.scoped) + '</td></tr>';
          }
        } else if (s.scoped === 0) {
          tableBody = '<tr><td colspan="3" class="text-muted" style="text-align:center">No scoped messages in this window</td></tr>';
        } else {
          tableBody = '<tr><td colspan="3" class="text-muted" style="text-align:center">No regions configured — add <code>hashRegions</code> to your config</td></tr>';
        }
        tbodyEl.innerHTML = tableBody;
      }

      // Time-series chart (two-line SVG)
      var chartEl = document.getElementById('scopes-chart');
      if (chartEl) {
        var chartHtml = '';
        if (d.timeSeries && d.timeSeries.length > 1) {
          var scopedVals = d.timeSeries.map(function(p) { return p.scoped; });
          var unscopedVals = d.timeSeries.map(function(p) { return p.unscoped; });
          var maxVal = Math.max(1, Math.max.apply(null, scopedVals.concat(unscopedVals)));
          var W = 800, H = 180, padL = 44, padT = 10, padR = 10;
          var plotW = W - padL - padR, plotH = H - 24 - padT;
          var n = d.timeSeries.length;

          function pts(vals) {
            return vals.map(function(v, i) {
              var x = padL + i * plotW / Math.max(n - 1, 1);
              var y = padT + plotH - (v / maxVal) * plotH;
              return x.toFixed(1) + ',' + y.toFixed(1);
            }).join(' ');
          }

          var grid = '';
          for (var gi = 0; gi <= 4; gi++) {
            var gy = padT + plotH * gi / 4;
            var gv = Math.round(maxVal * (4 - gi) / 4);
            grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2"/>';
            grid += '<text x="' + (padL - 4) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="9" fill="var(--text-muted)">' + gv + '</text>';
          }

          var legendX = padL + plotW - 120;
          chartHtml = '<div style="margin-top:16px">' +
            '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;max-height:' + H + 'px" role="img" aria-label="Scope time series">' +
            grid +
            '<polyline points="' + pts(scopedVals) + '" fill="none" stroke="var(--accent)" stroke-width="2"/>' +
            '<polyline points="' + pts(unscopedVals) + '" fill="none" stroke="var(--text-muted)" stroke-width="1.5" stroke-dasharray="4"/>' +
            '<rect x="' + legendX + '" y="' + padT + '" width="10" height="10" fill="var(--accent)"/>' +
            '<text x="' + (legendX + 14) + '" y="' + (padT + 9) + '" font-size="10" fill="var(--text)">Scoped</text>' +
            '<rect x="' + legendX + '" y="' + (padT + 16) + '" width="10" height="10" fill="var(--text-muted)"/>' +
            '<text x="' + (legendX + 14) + '" y="' + (padT + 25) + '" font-size="10" fill="var(--text)">Unscoped</text>' +
            '</svg></div>';
        } else {
          chartHtml = '<p class="text-muted" style="font-size:0.85em;margin:12px 0 0">Insufficient data points to render chart — wait for more observations in this window.</p>';
        }
        chartEl.innerHTML = chartHtml;
      }

      // Hour-of-day activity per region: when during a typical day is each
      // region active — a heatmap, not a chronological chart. Color
      // intensity is normalized PER ROW (each region's own busiest hour),
      // not globally, so a quiet region's shape is still visible next to
      // a loud one instead of being crushed to near-zero.
      var hourlyEl = document.getElementById('scopes-hourly');
      if (hourlyEl) {
        var hourly = d.hourlyActivityByRegion || [];
        if (hourly.length > 0) {
          var hourLabels = '';
          for (var hl = 0; hl < 24; hl += 3) {
            hourLabels += '<div style="flex:3;text-align:left;font-size:9px" title="' + hl + ':00 UTC">' + hl + '</div>';
          }
          var hourlyRows = hourly.map(function(ha) {
            var maxV = Math.max.apply(null, ha.hours.concat([1]));
            var cells = ha.hours.map(function(v, h) {
              var alpha = v > 0 ? (0.12 + 0.88 * (v / maxV)) : 0;
              var bg = v > 0 ? 'background:var(--accent);opacity:' + alpha.toFixed(2) : 'background:var(--border)';
              return '<div style="flex:1;height:16px;' + bg + '" title="' + esc(ha.region) + ' ' + h + ':00 UTC — ' + v.toLocaleString() + ' msg' + (v === 1 ? '' : 's') + '"></div>';
            }).join('');
            return '<div style="display:flex;align-items:center;gap:6px;margin-bottom:3px">' +
              '<div style="width:110px;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(ha.region) + '"><code>' + esc(ha.region) + '</code></div>' +
              '<div style="flex:1;display:flex;gap:1px">' + cells + '</div>' +
              '</div>';
          }).join('');
          hourlyEl.innerHTML =
            '<h4 style="margin:0 0 4px">Activity by Hour of Day (' + hourly.length.toLocaleString() + ' region' + (hourly.length === 1 ? '' : 's') + ')</h4>' +
            '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">When during a typical day (UTC) each region is active, aggregated across every day in the window above. Reads best on 7d — color is normalized per region, so quiet and busy regions are both visible.</p>' +
            '<div style="display:flex;gap:6px;margin-bottom:4px">' +
              '<div style="width:110px"></div>' +
              '<div style="flex:1;display:flex">' + hourLabels + '</div>' +
            '</div>' +
            hourlyRows;
        } else {
          hourlyEl.innerHTML =
            '<h4 style="margin:0 0 4px">Activity by Hour of Day</h4>' +
            '<p class="text-muted" style="margin:0;font-size:0.85em">No scoped messages in this window to chart by hour of day.</p>';
        }
      }

      // Scope Adoption by Area: for each configured geographic area, which
      // SPECIFIC nodes actually support the region that area is linked to
      // (own default_scope OR ever relayed it — a repeater can carry
      // dk-oj traffic and thereby support Østjylland without configuring
      // dk-oj as its own scope) and which sit there but don't. Independent
      // of Region Utilization below, which only knows about region
      // strings that already appeared in a message — a real area with
      // real nodes that never produced one is invisible there.
      var areaAdoptEl = document.getElementById('scopes-area-adoption');
      if (areaAdoptEl) {
        var byArea = d.scopeAdoptionByArea || [];
        if (byArea.length > 0) {
          function nodeLinks(refs) {
            return (refs || []).map(function(r) {
              return '<a href="#/nodes/' + encodeURIComponent(r.publicKey) + '">' + esc(r.name) + '</a>';
            }).join(', ');
          }
          // For areas linking more than one scope (e.g. Europa: "eu" and
          // "europe"), a flat Supporting list can't say WHICH scope each
          // node actually uses/relays — split it into one sub-list per
          // scope instead. A node matching more than one scope (its own
          // default_scope is one, and it relays another) appears in every
          // group it matched, not just the first. Single-scope areas keep
          // the plain flat list (grouping by one group is just noise).
          function matchingByScope(matching, regionScopes) {
            return regionScopes.map(function(rs) {
              var inGroup = (matching || []).filter(function(m) {
                return (m.matchedScopes || []).indexOf(rs) !== -1;
              });
              return '<div style="margin-top:4px"><code>#' + esc(rs) + '</code> (' + inGroup.length + '): ' +
                (inGroup.length ? nodeLinks(inGroup) : '<span class="text-muted">none</span>') +
                '</div>';
            }).join('');
          }
          var areaGroups = byArea.map(function(a) {
            var summary, body;
            if (a.regionScopes && a.regionScopes.length) {
              var matchCount = a.nodesMatchingArea || 0;
              var scopeCodes = a.regionScopes.map(function(rs) { return '<code>#' + esc(rs) + '</code>'; }).join(' or ');
              summary = esc(a.label) + ' — ' + matchCount.toLocaleString() + ' of ' + a.totalNodes.toLocaleString() +
                ' support ' + scopeCodes + ' (' + pct(matchCount, a.totalNodes) + ')';
              var supportingBody = a.regionScopes.length > 1
                ? matchingByScope(a.matching, a.regionScopes)
                : (a.matching && a.matching.length ? nodeLinks(a.matching) : '<span class="text-muted">none</span>');
              body =
                '<div style="margin-bottom:6px"><strong>Supporting</strong> (' + (a.matching || []).length + '): ' + supportingBody +
                '</div>' +
                '<div><strong>Not supporting</strong> (' + (a.notMatching || []).length + '): ' +
                  (a.notMatching && a.notMatching.length ? nodeLinks(a.notMatching) : '<span class="text-muted">none</span>') +
                '</div>';
            } else {
              summary = esc(a.label) + ' — ' + a.totalNodes.toLocaleString() + ' node' + (a.totalNodes === 1 ? '' : 's') +
                ', <span class="text-muted">no region linked to this area</span>';
              body = '<p class="text-muted" style="margin:0;font-size:0.85em">This area has no regionScopes configured, so there\'s nothing to check adoption against.</p>';
            }
            return '<details style="margin-bottom:8px" data-key="area-adopt:' + esc(a.areaKey) + '">' +
              '<summary style="cursor:pointer">' + summary + '</summary>' +
              '<div style="margin-top:6px;margin-left:12px;font-size:0.9em;line-height:1.6">' + body + '</div>' +
              '</details>';
          }).join('');
          setSectionHtml(areaAdoptEl, detailsSection(
            'Scope Adoption by Area (' + byArea.length.toLocaleString() + ' areas)',
            'All-time, not limited to the window above — of the real nodes sitting in each configured area, how many actually support its linked region (own default_scope, or ever relayed it)?',
            areaGroups,
            'scope-adoption-by-area'
          ));
        } else {
          areaAdoptEl.innerHTML = '';
        }
      }

      // Region utilization: how much of the configured hashRegions list
      // has never actually matched anything — all-time (not window-scoped),
      // so it doesn't fluctuate with the 1h/24h/7d selector above. Only
      // shown when the server config has hashRegions configured.
      var utilEl = document.getElementById('scopes-utilization');
      if (utilEl) {
        var configured = d.configuredRegions || 0;
        if (configured > 0) {
          var unused = d.unusedRegions || [];
          var used = d.usedRegions || [];
          var usedCount = used.length;
          var unusedPct = (unused.length / configured * 100).toFixed(1);
          var unusedListHtml = unused.map(function(name) { return regionCodeHtml(name); }).join(', ');
          var usedListHtml = used.map(function(name) { return regionCodeHtml(name); }).join(', ');
          setSectionHtml(utilEl, detailsSection(
            'Region Utilization (' + usedCount.toLocaleString() + ' of ' + configured.toLocaleString() + ' used)',
            'All-time, not limited to the window above — has this configured region ever matched a message still in retention?',
            '<p style="margin:0 0 8px">' +
              '<strong>' + usedCount.toLocaleString() + '</strong> of <strong>' + configured.toLocaleString() + '</strong> configured regions have matched at least once' +
              (unused.length > 0 ? ' — <strong>' + unused.length.toLocaleString() + '</strong> (' + unusedPct + '%) have never matched anything.' : '.') +
            '</p>' +
            (used.length > 0 ?
              '<details data-key="used-regions"><summary style="cursor:pointer">Show ' + used.length.toLocaleString() + ' used region' + (used.length === 1 ? '' : 's') + '</summary>' +
              '<div class="mono text-muted" style="font-size:11px;margin-top:8px;max-height:200px;overflow-y:auto;line-height:1.6">' + usedListHtml + '</div></details>'
              : '') +
            (unused.length > 0 ?
              '<details data-key="unused-regions"><summary style="cursor:pointer">Show ' + unused.length.toLocaleString() + ' unused region' + (unused.length === 1 ? '' : 's') + '</summary>' +
              '<div class="mono text-muted" style="font-size:11px;margin-top:8px;max-height:200px;overflow-y:auto;line-height:1.6">' + unusedListHtml + '</div></details>'
              : ''),
            'region-utilization'
          ));
        } else {
          utilEl.innerHTML = '';
        }
      }

      // Renders a "<region> -> [node links]" breakdown into a container.
      // Shared by "Repeaters by Region" (transported_scopes — who relayed
      // traffic for this region) and "Nodes Running This Region"
      // (default_scope — who is actually configured with it). Both are
      // all-time, not limited to the window selector above.
      function renderRegionNodeGroups(elId, title, description, groups, unitLabel) {
        var el = document.getElementById(elId);
        if (!el) return;
        // Always show the heading — hiding the whole section when `groups`
        // is empty (vs. showing an empty-state message) reads as "this
        // feature doesn't exist" rather than "no data yet", which is
        // especially confusing right after a restart while the neighbor
        // graph + path resolution are still catching back up.
        var body = (groups && groups.length)
          ? groups.map(function(g) {
              var links = g.repeaters.map(function(rp) {
                return '<a href="#/nodes/' + encodeURIComponent(rp.publicKey) + '">' + esc(rp.name) + '</a>';
              }).join(', ');
              return '<details style="margin-bottom:6px" data-key="region:' + esc(g.region) + '">' +
                '<summary style="cursor:pointer">' + regionCodeHtml(g.region) + ' — ' + g.count.toLocaleString() + ' ' + unitLabel + (g.count === 1 ? '' : 's') + '</summary>' +
                '<div class="text-muted" style="font-size:11px;margin-top:6px;margin-left:12px;max-height:200px;overflow-y:auto;line-height:1.8">' + links + '</div>' +
                '</details>';
            }).join('')
          : '<p class="text-muted" style="font-size:0.85em">No data yet — path resolution catches up gradually as traffic flows; check back in a few minutes.</p>';
        var count = groups ? groups.length : 0;
        setSectionHtml(el, detailsSection(
          esc(title) + ' (' + count.toLocaleString() + ' region' + (count === 1 ? '' : 's') + ')',
          esc(description),
          body,
          elId
        ));
      }

      renderRegionNodeGroups('scopes-repeaters', 'Repeaters by Region',
        'All-time, not limited to the window above — which repeaters have relayed traffic carrying each region scope. A region carried by only 1 repeater is a single point of failure for that area.',
        d.repeatersByRegion, 'repeater');

      // Bridge repeaters: RepeatersByRegion inverted — repeaters relaying
      // for MORE than one region are the mesh's literal backbone nodes.
      var bridgeEl = document.getElementById('scopes-bridges');
      if (bridgeEl) {
        var bridges = d.bridgeRepeaters || [];
        var bridgeBody;
        if (bridges.length > 0) {
          var bridgeRows = bridges.map(function(b) {
            var regionList = b.regions.map(function(r) { return regionCodeHtml(r); }).join(', ');
            return '<tr>' +
              '<td><a href="#/nodes/' + encodeURIComponent(b.publicKey) + '">' + esc(b.name) + '</a></td>' +
              '<td>' + b.count + '</td>' +
              '<td>' + regionList + '</td>' +
              '</tr>';
          }).join('');
          bridgeBody = '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
            '<thead><tr><th>Repeater</th><th># Regions</th><th>Regions</th></tr></thead>' +
            '<tbody>' + bridgeRows + '</tbody>' +
            '</table></div>';
        } else {
          // Needs a repeater confirmed in 2+ regions — a stricter bar than
          // "Repeaters by Region" above, so it's normal for this to stay
          // empty longer, especially right after a restart.
          bridgeBody = '<p class="text-muted" style="font-size:0.85em">No bridge repeaters found yet — this needs a repeater confirmed in 2+ different regions, which takes longer to accumulate than the single-region data above.</p>';
        }
        setSectionHtml(bridgeEl, detailsSection(
          'Bridge Repeaters (' + bridges.length.toLocaleString() + ')',
          'All-time — repeaters that have relayed traffic for more than one region. These connect otherwise-separate regional communities; losing one can split the mesh\'s regional coverage.',
          bridgeBody,
          'bridge-repeaters'
        ));
      }

      renderRegionNodeGroups('scopes-origin-nodes', 'Nodes Running This Region',
        'All-time — nodes whose OWN configured scope is this region (not just relaying it for others). This is a much smaller, more specific set than "Repeaters by Region" above.',
        d.originatingNodesByRegion, 'node');

      // Nodes Without a Default Scope: the flip side of "Nodes Running
      // This Region" — every node with no default_scope at all, i.e.
      // never configured a hashRegions region for itself. Computed
      // client-side from the full node list (default_scope isn't
      // windowed/aggregated server-side the way the other scope-stats
      // fields are) — `allNodes` was already fetched above for the
      // highlights row, reused here rather than fetched again. Role
      // filter + name/key search re-filter this same in-memory node list
      // without a re-fetch; the debounced search input restores
      // focus/caret after each re-render since the whole section (search
      // box included) is rebuilt via setSectionHtml.
      var noScopeEl = document.getElementById('scopes-no-scope');
      if (noScopeEl) {
        if (allNodes) {
          renderNoScopeSection(allNodes);
        } else {
          setSectionHtml(noScopeEl, detailsSection('Nodes Without a Default Scope', null, '<p class="text-muted">Failed to load.</p>', 'no-scope'));
        }
      }

      // Repeaters Never Relaying Any Scope: distinct from the section
      // above — a repeater's own default_scope and whether it has ever
      // relayed ANYONE's region-scoped traffic are different signals (see
      // computeRepeatersNeverRelayingScope doc comment). Reuses the same
      // `allNodes` fetched above.
      var neverRelayEl = document.getElementById('scopes-never-relay-scope');
      if (neverRelayEl) {
        if (allNodes) {
          renderNeverRelaySection(allNodes);
        } else {
          setSectionHtml(neverRelayEl, detailsSection('Repeaters Never Relaying Any Scope', null, '<p class="text-muted">Failed to load.</p>', 'never-relay'));
        }
      }
    }

    // Renders (and re-renders, on geo filter change) the "Repeaters Never
    // Relaying Any Scope" section from the already-fetched node list — same
    // reactive-filter pattern as renderNoScopeSection above.
    function renderNeverRelaySection(allNodes) {
      var neverRelayElInner = document.getElementById('scopes-never-relay-scope');
      if (!neverRelayElInner) return;
      try {
        var neverRelay = computeRepeatersNeverRelayingScope(allNodes, 100, { geo: neverRelayFilter.geo });
        var neverRelayBody;
        if (neverRelay.sortedCapped.length > 0) {
          var neverRelayRows = neverRelay.sortedCapped.map(function(n) {
            return '<tr><td><a href="#/nodes/' + encodeURIComponent(n.public_key) + '">' + esc(n.name || n.public_key) + '</a></td>' +
              '<td>' + esc(n.role || '—') + '</td>' +
              '<td>' + (n.relay_count_24h || 0).toLocaleString() + '</td>' +
              '<td>' + timeAgo(n.last_seen) + '</td></tr>';
          }).join('');
          neverRelayBody = '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
            '<thead><tr><th>Repeater</th><th>Role</th><th>Relays (24h)</th><th>Last Seen</th></tr></thead>' +
            '<tbody>' + neverRelayRows + '</tbody>' +
            '</table></div>';
        } else if (neverRelayFilter.geo) {
          neverRelayBody = '<p class="text-muted" style="font-size:0.85em">No repeaters match this filter.</p>';
        } else {
          neverRelayBody = '<p class="text-muted" style="font-size:0.85em">Every known repeater/room has relayed at least one region-scoped packet.</p>';
        }
        setSectionHtml(neverRelayElInner, detailsSection(
          'Repeaters Never Relaying Any Scope (' + neverRelay.total.toLocaleString() + ')',
          'Repeater/room nodes that have never carried a single region-scoped (TRANSPORT_FLOOD/DIRECT) packet, ever — not the same set as "no default_scope" above: a repeater\'s hashRegions config can let it relay for others even when its own adverts never carry a matching transport code. ' +
            'Sorted by current relay volume — the busiest ones are the most consequential to configure first' +
            (neverRelay.filteredTotal !== neverRelay.total ? ', filtered to ' + neverRelay.filteredTotal.toLocaleString() + ' matching below' : '') +
            (neverRelay.truncated ? ' (showing the top ' + neverRelay.sortedCapped.length + ')' : '') + '.',
          geoFilterButtons(neverRelayFilter, 'never-relay-geo-filter') + neverRelayBody,
          'never-relay'
        ));
      } catch (e) {
        setSectionHtml(neverRelayElInner, detailsSection('Repeaters Never Relaying Any Scope', null, '<p class="text-muted">Failed to load.</p>', 'never-relay'));
        return;
      }

      var sectionEl = document.getElementById('scopes-never-relay-scope');
      if (!sectionEl) return;
      sectionEl.querySelectorAll('[data-never-relay-geo-filter]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          neverRelayFilter.geo = btn.dataset.neverRelayGeoFilter || '';
          renderNeverRelaySection(allNodes);
        });
      });
    }


    el._refreshScopes = function(view) {
      selectedSubtab = view[0]; selectedWindow = view[1];
      el.querySelectorAll('[data-subtab]').forEach(function(b) { b.classList.toggle('active', b.dataset.subtab === selectedSubtab); });
      el.querySelectorAll('[data-win]').forEach(function(b) { b.classList.toggle('active', b.dataset.win === selectedWindow); });
      SCOPES_SUBTAB.allowed.forEach(function(key) {
        var panel = el.querySelector('#scopes-panel-' + key);
        if (panel) panel.style.display = key === selectedSubtab ? '' : 'none';
      });
      if (auditView) { auditView.setActive(selectedSubtab === 'audit'); auditView.syncState(location.hash); }
      load(selectedWindow);
    };
    load(selectedWindow);

    // Fix 6: auto-refresh every 60s
    _stopScopesRefresh();
    _scopesRefreshTimer = setInterval(function() {
      if (_currentTab !== 'scopes') { _stopScopesRefresh(); return; }
      var cur = document.getElementById('analyticsContent');
      if (!cur) { _stopScopesRefresh(); return; }
      load(selectedWindow);
    }, 60000);
  }

  // Pure (no DOM/network) computation behind the Scopes tab's "Nodes
  // Without a Default Scope" section: filters to nodes with no
  // default_scope, tallies by role (most common first — always over the
  // FULL unfiltered set, so the role filter buttons' counts don't shift
  // as you filter), then optionally narrows further by `opts.role` and/or
  // a case-insensitive `opts.q` match against name or public_key, and
  // returns a most-recently-active-first slice capped at `cap` rows.
  // `total` is always the full unfiltered count; `filteredTotal` reflects
  // opts.

  // Classifies live from the node's own lat/lon against the currently
  // configured geo_filter (window.MC_GEO_FILTER, set from
  // /api/config/client — see public/roles.js), mirroring the Nodes tab's
  // Domestic/Foreign filter (public/nodes.js) and renderForeignTrafficTab's
  // isForeignNode below — NOT the node's one-way, never-cleared `foreign`
  // DB flag.
  function nodeMatchesGeo(n, mode) {
    if (!mode) return true;
    var domestic = nodePassesGeoFilter(n.lat, n.lon, window.MC_GEO_FILTER);
    return mode === 'domestic' ? domestic : !domestic;
  }

  function geoFilterButtons(filter, dataAttr) {
    return '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">' +
      '<button type="button" class="tab-btn' + (!filter.geo ? ' active' : '') + '" data-' + dataAttr + '="">All</button>' +
      '<button type="button" class="tab-btn' + (filter.geo === 'domestic' ? ' active' : '') + '" data-' + dataAttr + '="domestic">Domestic</button>' +
      '<button type="button" class="tab-btn' + (filter.geo === 'foreign' ? ' active' : '') + '" data-' + dataAttr + '="foreign">Foreign</button>' +
      '</div>';
  }

  // Weighted median + total from a HopDepthBucket[] (see GetHopDepthAnalytics).
  function hopDepthBucketStats(buckets) {
    var total = 0;
    (buckets || []).forEach(function(b) { total += b.count; });
    if (!total) return { total: 0, median: null };
    var sorted = (buckets || []).slice().sort(function(a, b) { return a.hops - b.hops; });
    var cum = 0, median = null;
    sorted.forEach(function(b) {
      cum += b.count;
      if (median === null && cum >= total / 2) median = b.hops;
    });
    return { total: total, median: median };
  }

  // Cumulative-count percentile from a HopDepthBucket[] (see
  // GetHopDepthAnalytics) -- p is 0..1 (e.g. 0.95 for P95). Returns the
  // smallest hop value whose cumulative count reaches that fraction of
  // the total, or null when there's no data. Used to turn the raw
  // scoped/unscoped histograms into a concrete "set flood.max.unscoped to
  // roughly this" number, rather than making the operator eyeball the bar
  // chart themselves.
  function hopDepthPercentile(buckets, p) {
    var total = 0;
    (buckets || []).forEach(function(b) { total += b.count; });
    if (!total) return null;
    var sorted = (buckets || []).slice().sort(function(a, b) { return a.hops - b.hops; });
    var target = total * p;
    var cum = 0;
    for (var i = 0; i < sorted.length; i++) {
      cum += sorted[i].count;
      if (cum >= target) return sorted[i].hops;
    }
    return sorted.length ? sorted[sorted.length - 1].hops : null;
  }

  // Two-line SVG chart of scoped vs unscoped median hop depth over time
  // (HopDepthAnalyticsResponse.timeSeries) -- same visual language as the
  // Scopes Overview's scoped/unscoped count time-series, but each series
  // can have gaps (a bucket with no traffic of that kind reports
  // scopedMedianHop/unscopedMedianHop as null, not 0) so the polyline is
  // built as separate contiguous segments rather than one line that would
  // otherwise silently interpolate straight through missing data.
  function hopDepthTimeSeriesChartHtml(timeSeries) {
    if (!timeSeries || timeSeries.length < 2) {
      return '<p class="text-muted" style="font-size:0.85em;margin:12px 0 0">Insufficient data points to render a trend — wait for more observations in this window.</p>';
    }
    var n = timeSeries.length;
    var maxVal = 1;
    timeSeries.forEach(function(p) {
      if (typeof p.scopedMedianHop === 'number') maxVal = Math.max(maxVal, p.scopedMedianHop);
      if (typeof p.unscopedMedianHop === 'number') maxVal = Math.max(maxVal, p.unscopedMedianHop);
    });

    var W = 800, H = 180, padL = 30, padT = 10, padR = 10;
    var plotW = W - padL - padR, plotH = H - 24 - padT;

    function segments(key) {
      var out = [];
      var current = [];
      timeSeries.forEach(function(p, i) {
        var v = p[key];
        if (typeof v !== 'number') {
          if (current.length > 1) out.push(current);
          current = [];
          return;
        }
        var x = padL + i * plotW / Math.max(n - 1, 1);
        var y = padT + plotH - (v / maxVal) * plotH;
        current.push(x.toFixed(1) + ',' + y.toFixed(1));
      });
      if (current.length > 1) out.push(current);
      return out;
    }

    function polylines(key, stroke, dash) {
      return segments(key).map(function(seg) {
        return '<polyline points="' + seg.join(' ') + '" fill="none" stroke="' + stroke + '" stroke-width="2"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + '/>';
      }).join('');
    }

    var grid = '';
    for (var gi = 0; gi <= 4; gi++) {
      var gy = padT + plotH * gi / 4;
      var gv = Math.round(maxVal * (4 - gi) / 4);
      grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2"/>';
      grid += '<text x="' + (padL - 4) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="9" fill="var(--text-muted)">' + gv + '</text>';
    }

    var legendX = padL + plotW - 120;
    return '<div style="margin-top:16px">' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;max-height:' + H + 'px" role="img" aria-label="Scoped vs unscoped median hop depth over time">' +
      grid +
      polylines('scopedMedianHop', 'var(--accent)') +
      polylines('unscopedMedianHop', 'var(--text-muted)', '4') +
      '<rect x="' + legendX + '" y="' + padT + '" width="10" height="10" fill="var(--accent)"/>' +
      '<text x="' + (legendX + 14) + '" y="' + (padT + 9) + '" font-size="10" fill="var(--text)">Scoped median</text>' +
      '<rect x="' + legendX + '" y="' + (padT + 16) + '" width="10" height="10" fill="var(--text-muted)"/>' +
      '<text x="' + (legendX + 14) + '" y="' + (padT + 25) + '" font-size="10" fill="var(--text)">Unscoped median</text>' +
      '</svg></div>';
  }

  // Renders the scoped-vs-unscoped hop-depth comparison (Scopes tab > Hop
  // Depth sub-tab). Order (top to bottom): the median-hop-over-time trend
  // chart first (most at-a-glance signal, "is this getting better or
  // worse" — put at the top for visibility rather than buried below the
  // static snapshot), then median-hop stat cards for both series, a
  // P95-derived "suggested flood.max.unscoped" callout, and a grouped bar
  // chart across hop values 0..max normalized to the taller of the two
  // series at each hop. The whole point is to answer "is region scoping
  // actually containing flood propagation" — scoped traffic clustering at
  // a lower median hop than unscoped is the expected/healthy shape — turn
  // that into a concrete number an operator can plug into their MeshCore
  // firmware config instead of eyeballing the chart, and show whether
  // it's getting better or worse over time.
  function renderHopDepthSectionHtml(hopData) {
    if (!hopData || (!hopData.scopedHopDepth && !hopData.unscopedHopDepth)) {
      return '';
    }
    var scoped = hopData.scopedHopDepth || [];
    var unscoped = hopData.unscopedHopDepth || [];
    var scopedStats = hopDepthBucketStats(scoped);
    var unscopedStats = hopDepthBucketStats(unscoped);
    var unscopedP95 = hopDepthPercentile(unscoped, 0.95);
    if (!scopedStats.total && !unscopedStats.total) {
      return '<h4 style="margin:0 0 4px">Flood Containment: Scoped vs Unscoped Hop Depth</h4>' +
        '<p class="text-muted" style="font-size:0.85em">No relay-hop data in this window.</p>';
    }

    var maxHops = 0;
    scoped.concat(unscoped).forEach(function(b) { if (b.hops > maxHops) maxHops = b.hops; });
    var scopedByHop = {}, unscopedByHop = {};
    scoped.forEach(function(b) { scopedByHop[b.hops] = b.count; });
    unscoped.forEach(function(b) { unscopedByHop[b.hops] = b.count; });
    var maxCount = 1;
    for (var h = 0; h <= maxHops; h++) {
      maxCount = Math.max(maxCount, scopedByHop[h] || 0, unscopedByHop[h] || 0);
    }

    var rows = '';
    for (var hi = 0; hi <= maxHops; hi++) {
      var sc = scopedByHop[hi] || 0, un = unscopedByHop[hi] || 0;
      if (!sc && !un) continue;
      var scW = (sc / maxCount * 100).toFixed(1);
      var unW = (un / maxCount * 100).toFixed(1);
      rows += '<div style="display:flex;align-items:center;gap:6px;margin-bottom:3px">' +
        '<div style="width:44px;font-size:11px;text-align:right" class="text-muted">' + hi + ' hop' + (hi === 1 ? '' : 's') + '</div>' +
        '<div style="flex:1;display:flex;flex-direction:column;gap:1px">' +
          '<div style="display:flex;align-items:center;gap:4px">' +
            '<div style="height:7px;width:' + scW + '%;background:var(--accent);min-width:' + (sc ? '2px' : '0') + '"></div>' +
            '<span style="font-size:10px" class="text-muted">' + sc.toLocaleString() + '</span>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:4px">' +
            '<div style="height:7px;width:' + unW + '%;background:var(--text-muted);min-width:' + (un ? '2px' : '0') + '"></div>' +
            '<span style="font-size:10px" class="text-muted">' + un.toLocaleString() + '</span>' +
          '</div>' +
        '</div>' +
      '</div>';
    }

    return '<h4 style="margin:0 0 4px">Flood Containment: Scoped vs Unscoped Hop Depth</h4>' +
      '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">' +
        'How many relay hops packets travel before reaching a repeater, split by whether they carried a region scope (TRANSPORT_FLOOD/TRANSPORT_DIRECT) or not (plain FLOOD). If scoping is containing traffic as intended, Scoped should cluster at fewer hops than Unscoped &mdash; a similar or higher scoped median means scope boundaries aren&rsquo;t actually limiting propagation.' +
      '</p>' +
      '<h4 style="margin:12px 0 4px">Median Hop Depth Over Time</h4>' +
      '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Is containment trending better or worse within this window, rather than just where it stands right now. A gap in a line means no traffic of that kind in that bucket, not a median of zero.</p>' +
      hopDepthTimeSeriesChartHtml(hopData.timeSeries) +
      '<div class="stats-grid" style="margin:16px 0 10px">' +
        [
          { label: 'Scoped Median Hop', value: scopedStats.median === null ? '—' : scopedStats.median.toLocaleString(), note: scopedStats.total.toLocaleString() + ' samples' },
          { label: 'Unscoped Median Hop', value: unscopedStats.median === null ? '—' : unscopedStats.median.toLocaleString(), note: unscopedStats.total.toLocaleString() + ' samples' },
          { label: 'Suggested flood.max.unscoped', value: unscopedP95 === null ? '—' : unscopedP95.toLocaleString(), note: 'P95 of unscoped hop depth — caps runaway propagation, lets ~95% of legitimate unscoped traffic through' },
        ].map(function(c) {
          return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
            '<div class="stat-label">' + c.label + '</div>' +
            '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div>' +
            '</div>';
        }).join('') +
      '</div>' +
      '<div style="display:flex;gap:10px;margin-bottom:4px;font-size:11px" class="text-muted">' +
        '<span><span style="display:inline-block;width:8px;height:8px;background:var(--accent);margin-right:3px"></span>Scoped</span>' +
        '<span><span style="display:inline-block;width:8px;height:8px;background:var(--text-muted);margin-right:3px"></span>Unscoped</span>' +
      '</div>' +
      rows;
  }

  // publicKey -> RepeaterUnscopedHopDepth lookup from
  // HopDepthAnalyticsResponse.unscopedByRepeater (see GetHopDepthAnalytics),
  // used to enrich the Foreign Traffic tab's unscoped-relay table with how
  // far that traffic had already traveled before reaching each repeater.
  function hopDepthLookupByPubkey(unscopedByRepeater) {
    var byPK = {};
    (unscopedByRepeater || []).forEach(function(r) { byPK[r.publicKey] = r; });
    return byPK;
  }

  // publicKey -> true for every BridgeRepeater (ScopeStatsResponse.bridgeRepeaters,
  // see db.go) -- repeaters confirmed relaying for 2+ regions. Cross-referenced
  // against the Foreign Traffic tab's unscoped-relay table so a high hop-depth
  // reading at a bridge reads as expected cross-region traffic, not a leak: a
  // bridge is SUPPOSED to see traffic that already traveled far from another
  // region's scope, unlike a plain regional repeater seeing the same pattern.
  function bridgeRepeaterPubkeySet(bridgeRepeaters) {
    var byPK = {};
    (bridgeRepeaters || []).forEach(function(b) { byPK[b.publicKey] = true; });
    return byPK;
  }

  function computeNodesWithoutScope(allNodes, cap, opts) {
    opts = opts || {};
    var noScopeNodes = allNodes.filter(function(n) { return !n.default_scope; });
    var roleCounts = {};
    noScopeNodes.forEach(function(n) {
      var r = n.role || 'unknown';
      roleCounts[r] = (roleCounts[r] || 0) + 1;
    });
    var roleSummary = Object.keys(roleCounts)
      .sort(function(a, b) { return roleCounts[b] - roleCounts[a]; })
      .map(function(r) { return { role: r, count: roleCounts[r] }; });

    var filtered = noScopeNodes;
    if (opts.geo) {
      filtered = filtered.filter(function(n) { return nodeMatchesGeo(n, opts.geo); });
    }
    if (opts.role) {
      filtered = filtered.filter(function(n) { return (n.role || 'unknown') === opts.role; });
    }
    if (opts.q) {
      var q = String(opts.q).toLowerCase();
      filtered = filtered.filter(function(n) {
        return ((n.name || '').toLowerCase().indexOf(q) !== -1) ||
          ((n.public_key || '').toLowerCase().indexOf(q) !== -1);
      });
    }

    var sorted = filtered.slice().sort(function(a, b) {
      return new Date(b.last_seen || 0) - new Date(a.last_seen || 0);
    });
    return {
      total: noScopeNodes.length,
      filteredTotal: filtered.length,
      roleSummary: roleSummary,
      sortedCapped: sorted.slice(0, cap),
      truncated: sorted.length > cap,
    };
  }

  // Pure (no DOM/network) computation behind the Scopes tab's "Repeaters
  // Never Relaying Any Scope" section. Distinct from
  // computeNodesWithoutScope: a repeater's OWN default_scope (does it send
  // its own scoped adverts?) and transported_scopes (has it ever relayed
  // ANYONE's region-scoped traffic, ever?) are different signals — on
  // stg.meshview.dk ~14% of no-default_scope repeaters still relay scope
  // for others (their hashRegions config enables relaying even though
  // their own adverts never carry a matching transport code). Only
  // repeater/room nodes can relay at all — every other role is filtered
  // out rather than silently 0-counted alongside them. Sorted by
  // relay_count_24h descending: the busiest unconfigured repeaters are the
  // most consequential ones to fix first.
  function computeRepeatersNeverRelayingScope(allNodes, cap, opts) {
    opts = opts || {};
    var candidates = allNodes.filter(function(n) {
      return (n.role === 'repeater' || n.role === 'room') &&
        (!n.transported_scopes || n.transported_scopes.length === 0);
    });
    var filtered = opts.geo ? candidates.filter(function(n) { return nodeMatchesGeo(n, opts.geo); }) : candidates;
    var sorted = filtered.slice().sort(function(a, b) {
      return Number(b.relay_count_24h || 0) - Number(a.relay_count_24h || 0);
    });
    return {
      total: candidates.length,
      filteredTotal: filtered.length,
      sortedCapped: sorted.slice(0, cap),
      truncated: sorted.length > cap,
    };
  }

  // Repeaters relaying unscoped (route_type FLOOD) traffic, sorted by volume
  // — a quick, no-new-backend-work way to surface an existing but previously
  // unsurfaced metric (unscoped_relay_count_24h, see openapi.go). A little
  // unscoped traffic is normal and expected (flood.max.unscoped 0 isn't
  // realistic in practice) — this view is for spotting disproportionate
  // volume, not for zero-tolerance. Phase 1 of the "foreign traffic"
  // investigation: cross-referencing which of this
  // unscoped volume actually traces back to a foreign-origin sender (via the
  // geo_filter-derived `foreign` flag on nodes) needs foreign_advert data to
  // accumulate first, since it's only set going forward from when geo_filter
  // was configured — not backfilled for existing history.
  // redraw (renderTab): theme-refresh draws the open tab again (#1878).
  async function renderForeignTrafficTab(el, redraw) {
    function pct(n, total) {
      if (!total) return '—';
      return (n / total * 100).toFixed(1) + '%';
    }

    // "Show all N / Show fewer" collapse for the two lists below, same
    // pattern (and same TOP_N_LIMIT) as the Wardriving tab's Sessions/
    // Entry Points sections.
    var TOP_N_LIMIT = 10;
    function topNToggleHtml(total, expanded, noun) {
      if (total <= TOP_N_LIMIT) return '';
      var label = expanded ? 'Show fewer' : 'Show all ' + total.toLocaleString() + ' ' + noun;
      return '<div style="margin-top:6px;text-align:right"><button type="button" data-ft-toggle aria-expanded="' + !!expanded + '" class="btn-link" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">' + label + '</button></div>';
    }
    // The two lists; a click draws one again (wireTopNToggle, #1878).
    var FT_LISTS = ['foreignTrafficFlaggedNodes', 'foreignTrafficRelays'];
    var FT_TOGGLE = '[data-ft-toggle]';
    // Classifies live from the node's own lat/lon against the currently
    // configured geo_filter box/polygon (window.MC_GEO_FILTER, set from
    // /api/config/client — see public/roles.js), NOT the node's `foreign`
    // DB flag. That flag is written once, only from ADVERT packets
    // (ingestor's MarkNodeForeign, cmd/ingestor/db.go), and is one-way —
    // it's never cleared. A node flagged foreign under an earlier,
    // narrower geo_filter configuration stays flagged forever unless it
    // happens to send a fresh ADVERT after the box changes. Real case:
    // Bornholm repeaters at lon~15.07 were flagged foreign under a
    // stricter historical box and stayed stuck even after the box widened
    // to include them (verified against a live advert only hours old).
    function isForeignNode(n) {
      return !nodePassesGeoFilter(n.lat, n.lon, window.MC_GEO_FILTER);
    }
    // publicKey -> RepeaterUnscopedHopDepth, populated by load() from
    // /api/analytics/hop-depth. Enriches the volume-only unscoped_relay_count_24h
    // metric with WHERE in the flood's propagation this repeater sits: low
    // hops means mostly fresh/local unscoped traffic, high hops means
    // traffic that already traveled far, unscoped, before reaching it — the
    // stronger signal of an actual containment problem.
    var hopDepthByPubkey = {};
    // publicKey -> true for confirmed bridge repeaters (2+ regions), populated
    // by load() from /api/scope-stats. See bridgeRepeaterPubkeySet's doc comment.
    var bridgePubkeys = {};
    function relaysHtml(relays, expanded) {
      if (relays.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No repeater has relayed an unscoped flood packet in the last 24 hours.</p>';
      }
      var shown = expanded ? relays : relays.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(n) {
        var total = n.relay_count_24h || 0;
        var unscoped = n.unscoped_relay_count_24h || 0;
        var hd = hopDepthByPubkey[n.public_key];
        var bridgeBadge = bridgePubkeys[n.public_key]
          ? ' <span class="badge" style="background:var(--accent);color:#fff;font-size:9px;padding:1px 5px" title="Confirmed relaying for 2+ regions — a high hop-depth reading here is expected cross-region traffic, not a containment leak">Bridge</span>'
          : '';
        return '<tr>' +
          '<td><a href="#/nodes/' + encodeURIComponent(n.public_key) + '">' + esc(n.name || n.public_key) + '</a>' + bridgeBadge + '</td>' +
          '<td>' + esc(n.role) + '</td>' +
          '<td>' + unscoped.toLocaleString() + '</td>' +
          '<td>' + total.toLocaleString() + '</td>' +
          '<td>' + pct(unscoped, total) + '</td>' +
          '<td>' + (hd ? hd.minHops : '—') + '</td>' +
          '<td>' + (hd ? (hd.medianHops % 1 === 0 ? hd.medianHops : hd.medianHops.toFixed(1)) : '—') + '</td>' +
          '<td>' + (hd ? hd.maxHops : '—') + '</td>' +
          '</tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
        '<thead><tr><th>Repeater</th><th>Role</th><th>Unscoped Relays (24h)</th><th>Total Relays (24h)</th><th>% Unscoped</th>' +
          '<th title="0-based hop index within the packet\'s resolved relay path at this repeater — how far the packet had already traveled before this hop.">Min Hops</th>' +
          '<th>Median Hops</th><th>Max Hops</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(relays.length, expanded, 'repeaters');
    }

    function foreignNodesHtml(foreignNodes, expanded) {
      if (foreignNodes.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">None yet — a node is only listed here after it advertises with a GPS position outside the configured geo_filter.</p>';
      }
      var shown = expanded ? foreignNodes : foreignNodes.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(n) {
        var lat = typeof n.lat === 'number' ? n.lat.toFixed(3) : '—';
        var lon = typeof n.lon === 'number' ? n.lon.toFixed(3) : '—';
        return '<tr>' +
          '<td><a href="#/nodes/' + encodeURIComponent(n.public_key) + '">' + esc(n.name || n.public_key) + '</a></td>' +
          '<td>' + esc(n.role || '—') + '</td>' +
          '<td>' + lat + ', ' + lon + '</td>' +
          '<td>' + timeAgo(n.first_seen) + '</td>' +
          '<td>' + timeAgo(n.last_seen) + '</td>' +
          '</tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
        '<thead><tr><th>Node</th><th>Role</th><th>Lat, Lon</th><th>First Seen</th><th>Last Seen</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(foreignNodes.length, expanded, 'nodes');
    }

    // keepLists: the 60 s refresh or a redraw, which keep the open lists,
    // their focus and the reader's place (#1878).
    async function load(keepLists) {
      var live = _takeDrawTicket('foreign-traffic');
      try {
        // Fired early but only awaited below, right before it's needed for
        // relaysHtml -- deliberately NOT awaited here. An extra await
        // ahead of the isForeignNode/geo_filter computation just below
        // shifts how many microtask ticks elapse before it runs, which in
        // the test sandbox lets roles.js's own async window.MC_GEO_FILTER
        // config-fetch race ahead and clobber the fixture's geo filter
        // before isForeignNode reads it (see
        // test-analytics-foreign-traffic-tab.js's makeAnalyticsSandbox).
        const hopDepthPromise = api('/analytics/hop-depth?window=24h', { ttl: 30000 }).catch(function() { return null; });
        // bridgeRepeaters is all-time regardless of window (see BridgeRepeater's
        // doc comment) -- 24h here just reuses the same cached /scope-stats
        // response the Scopes tab's default window already warms.
        const bridgeStatsPromise = api('/scope-stats?window=24h', { ttl: 30000 }).catch(function() { return null; });

        const nodesResp = await fetchAllNodes('', { ttl: CLIENT_TTL.nodeList });
        const allNodes = nodesResp.nodes || nodesResp;
        const relays = allNodes.filter(function(n) {
          return (n.role === 'repeater' || n.role === 'room') && (n.unscoped_relay_count_24h || 0) > 0;
        });
        relays.sort(function(a, b) { return Number(b.unscoped_relay_count_24h || 0) - Number(a.unscoped_relay_count_24h || 0); });
        const foreignCount = allNodes.filter(isForeignNode).length;

        const foreignNote = foreignCount > 0
          ? foreignCount.toLocaleString() + ' node(s) so far carry an advertised GPS position outside the configured geo_filter — cross-referencing which rows below actually trace back to those is a planned follow-up once more accumulates.'
          : 'geo_filter is configured, but no foreign-origin node has advertised since — check back once traffic accumulates to cross-reference which of the unscoped relays below trace back to a foreign sender.';

        // Foreign-flagged nodes so far (#730 foreign_advert), newest-heard
        // first. Only set going forward from when geo_filter was
        // configured — this list grows as nodes send their next ADVERT.
        const foreignNodes = allNodes.filter(isForeignNode);
        // Parse last_seen once per node (decorate-sort-undecorate) instead
        // of twice per comparator call — cheap either way at this list
        // size, but avoids the repeated Date() allocations on principle.
        foreignNodes
          .map(function(n) { return { n: n, t: new Date(n.last_seen || 0).getTime() }; })
          .sort(function(a, b) { return b.t - a.t; })
          .forEach(function(entry, i) { foreignNodes[i] = entry.n; });

        const hopData = await hopDepthPromise;
        hopDepthByPubkey = hopDepthLookupByPubkey(hopData && hopData.unscopedByRepeater);
        const bridgeStats = await bridgeStatsPromise;
        bridgePubkeys = bridgeRepeaterPubkeySet(bridgeStats && bridgeStats.bridgeRepeaters);
        if (!live()) return;

        var keep = keepLists ? topNListKeep(el, FT_LISTS, FT_TOGGLE) : null;
        if (keep) pauseScrollAnchoring();
        el.innerHTML =
          '<h3 style="margin:0 0 4px">Foreign Traffic</h3>' +
          '<p class="text-muted" style="margin:0 0 16px;font-size:0.85em">' +
            'Repeaters relaying unscoped (route_type FLOOD) packets in the last 24 hours, sorted by volume. ' +
            'A small amount of unscoped traffic is normal — <code>flood.max.unscoped</code> caps it rather than blocking it outright. Disproportionate volume or % here is what\'s worth investigating on that specific node. ' +
            foreignNote +
          '</p>' +
          '<h4 style="margin:0 0 4px">Foreign-Flagged Nodes (' + foreignNodes.length.toLocaleString() + ')</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">' +
            'Nodes whose most recent advertised GPS position fell outside the configured geo_filter — self-reported GPS from the node\'s own ADVERT. ' +
            'A FLOOD packet can legitimately travel many hops through a dense mesh, so a node whose traffic you can trace through a real local relay chain (check its Trace) is genuinely reachable via that chain — that\'s foreign traffic actually entering the mesh, not a data artifact.' +
          '</p>' +
          '<div id="foreignTrafficFlaggedNodes">' + foreignNodesHtml(foreignNodes, keptOpen(keep, 'foreignTrafficFlaggedNodes')) + '</div>' +
          '<h4 style="margin:24px 0 4px">Repeaters Relaying Unscoped Traffic</h4>' +
          '<div id="foreignTrafficRelays">' + relaysHtml(relays, keptOpen(keep, 'foreignTrafficRelays')) + '</div>';

        wireTopNToggle('foreignTrafficFlaggedNodes', FT_TOGGLE, function(exp) { return foreignNodesHtml(foreignNodes, exp); }, null, keep && keep.foreignTrafficFlaggedNodes);
        wireTopNToggle('foreignTrafficRelays', FT_TOGGLE, function(exp) { return relaysHtml(relays, exp); }, null, keep && keep.foreignTrafficRelays);
      } catch (e) {
        if (!live()) return;
        el.innerHTML = '<p class="text-muted">Failed to load repeater relay stats.</p>';
      }
    }

    // A redraw keeps the tab until the new answer is in (#1878).
    if (!redraw) el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading repeater relay stats…</div>';
    await load(!!redraw);

    // Auto-refresh every 60s while this tab is active (matches Roles/Scopes).
    _stopForeignTrafficRefresh();
    _foreignTrafficRefreshTimer = setInterval(function() {
      if (_currentTab !== 'foreign-traffic') { _stopForeignTrafficRefresh(); return; }
      var cur = document.getElementById('analyticsContent');
      if (!cur) { _stopForeignTrafficRefresh(); return; }
      load(true);
    }, 60000);
  }

  // Wardriving analytics: activity/entry-point/coverage for the
  // #wardriving channel (MeshMapper's community wardriving convention —
  // see /api/analytics/wardriving doc). MeshMapper's on-air message is an
  // anonymous per-session token by default, not the sender's live GPS
  // (that goes to MeshMapper's own server via a separate API call we
  // never see) — so sender location can't be plotted here. What IS
  // reliable: which repeater first relayed each message (Entry Points,
  // same path[0]/unique_prefix discipline as the Foreign Traffic tab),
  // and which observer stations — fixed, known locations — actually
  // heard the traffic (Coverage).
  // redraw (renderTab): theme-refresh draws the open tab again (#1878).
  async function renderWardrivingTab(el, redraw) {
    var selectedWindow = restoreViewParams([WARDRIVING_WINDOW])[0];   // ?wdwin= (#205)

    function pct(n, total) {
      if (!total) return '—';
      return (n / total * 100).toFixed(1) + '%';
    }

    function cardsHtml(d) {
      return [
        { label: 'Messages', value: d.totalMessages.toLocaleString(), note: 'window: ' + d.window },
        { label: 'Active Senders', value: (d.topSenders || []).length.toLocaleString(), note: null },
        { label: 'Entry-Point Repeaters', value: (d.entryPoints || []).length.toLocaleString(), note: 'distinct path[0] prefixes' },
        { label: 'Observers Reached', value: (d.observers || []).length.toLocaleString(), note: null },
        { label: 'Avg SNR', value: (d.avgSnr != null ? d.avgSnr.toFixed(1) + ' dB' : '—'), note: null },
        { label: 'Avg RSSI', value: (d.avgRssi != null ? d.avgRssi.toFixed(1) + ' dBm' : '—'), note: null },
        { label: 'Sessions', value: (d.sessions || []).length.toLocaleString(), note: '15min+ gap starts a new one' },
        { label: 'GPS Shared', value: (d.gpsShares || []).length.toLocaleString(), note: 'senders who shared a position' },
      ].map(function(c) {
        return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
          '<div class="stat-label">' + c.label + '</div>' +
          (c.note ? '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div>' : '') +
          '</div>';
      }).join('');
    }

    // Single-line SVG time series — matches the Scopes tab's two-line chart style.
    function chartHtml(ts) {
      if (!ts || ts.length <= 1) {
        return '<p class="text-muted" style="font-size:0.85em">Insufficient data points to chart — wait for more wardriving activity in this window.</p>';
      }
      return countLinesSvg(ts.length, [{ vals: ts.map(function(p) { return p.count; }), color: 'var(--accent)' }], 'Wardriving message volume over time');
    }

    // Zero-based line chart of one or more count series over the same
    // buckets (chartHtml, discoveryChartHtml).
    function countLinesSvg(n, series, ariaLabel) {
      var maxVal = 1;
      series.forEach(function(s) { maxVal = Math.max(maxVal, Math.max.apply(null, s.vals)); });
      var W = 800, H = 160, padL = 44, padT = 10, padR = 10;
      var plotW = W - padL - padR, plotH = H - 24 - padT;
      var grid = '';
      for (var gi = 0; gi <= 4; gi++) {
        var gy = padT + plotH * gi / 4;
        var gv = Math.round(maxVal * (4 - gi) / 4);
        grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2"/>';
        grid += '<text x="' + (padL - 4) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="9" fill="var(--text-muted)">' + gv + '</text>';
      }
      var lines = series.map(function(s) {
        var pts = s.vals.map(function(v, i) {
          var x = padL + i * plotW / Math.max(n - 1, 1);
          var y = padT + plotH - (v / maxVal) * plotH;
          return x.toFixed(1) + ',' + y.toFixed(1);
        }).join(' ');
        return '<polyline points="' + pts + '" fill="none" stroke="' + s.color + '" stroke-width="2"/>';
      }).join('');
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;max-height:' + H + 'px" role="img" aria-label="' + ariaLabel + '">' +
        grid + lines + '</svg>';
    }

    // Signal quality line chart — scaled to the data's own min/max (unlike
    // chartHtml's 0-baseline) since SNR and RSSI have no natural zero floor.
    function signalChartHtml(sig, key, color, ariaLabel) {
      if (!sig || sig.length <= 1) {
        return '<p class="text-muted" style="font-size:0.85em">Insufficient data points to chart.</p>';
      }
      var vals = sig.map(function(p) { return p[key]; });
      var minVal = Math.min.apply(null, vals);
      var maxVal = Math.max.apply(null, vals);
      if (minVal === maxVal) { minVal -= 1; maxVal += 1; }
      var W = 800, H = 140, padL = 44, padT = 10, padR = 10, padB = 20;
      var plotW = W - padL - padR, plotH = H - padB - padT;
      var n = sig.length;
      var pts = vals.map(function(v, i) {
        var x = padL + i * plotW / Math.max(n - 1, 1);
        var y = padT + plotH - ((v - minVal) / (maxVal - minVal)) * plotH;
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      var grid = '';
      for (var gi = 0; gi <= 3; gi++) {
        var gy = padT + plotH * gi / 3;
        var gv = maxVal - (maxVal - minVal) * gi / 3;
        grid += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + gy.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="2"/>';
        grid += '<text x="' + (padL - 4) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="9" fill="var(--text-muted)">' + gv.toFixed(1) + '</text>';
      }
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;max-height:' + H + 'px" role="img" aria-label="' + ariaLabel + '">' +
        grid +
        '<polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="2"/>' +
        '</svg>';
    }

    function formatSessionDuration(mins) {
      if (mins < 1) return '<1m';
      if (mins < 60) return Math.round(mins) + 'm';
      var h = Math.floor(mins / 60), m = Math.round(mins % 60);
      return h + 'h ' + m + 'm';
    }

    // Sender name → clickable trigger for the per-message drill-down (see
    // attachSenderDrilldown). data-wd-since/until scope the drill-down to
    // an exact range (e.g. one session); omitted, it covers the whole
    // window for that sender.
    function senderTriggerHtml(sender, since, until) {
      var attrs = 'data-wd-sender="' + esc(sender, true) + '"'; // #1751: sent back as sender=
      if (since) attrs += ' data-wd-since="' + esc(since) + '"';
      if (until) attrs += ' data-wd-until="' + esc(until) + '"';
      return '<button type="button" ' + attrs + ' aria-expanded="false" style="background:none;border:none;padding:0;margin:0;font:inherit;color:var(--link-color);cursor:pointer">' + esc(sender) + '</button>';
    }

    // Sessions — each sender's messages grouped into runs (backend splits
    // on any gap over 15 minutes). Pre-sorted most-recent-first by the API.
    // Airtime is LoRa Time-on-Air × distinct relaying repeaters, summed
    // across the session's messages — same formula as the Overview tab's
    // "Relay Airtime Share". Needs the in-memory store's resolved-path
    // index; omitted (shows "—") in DB-only mode.
    function formatAirtimeMs(ms) {
      if (ms == null) return '—';
      if (ms < 1000) return Math.round(ms) + 'ms';
      return (ms / 1000).toFixed(1) + 's';
    }

    function sessionsHtml(sessions, expanded) {
      if (!sessions || sessions.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No wardriving sessions in this window.</p>';
      }
      var shown = expanded ? sessions : sessions.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(s) {
        var areaBadge = s.area
          ? '<span class="badge" style="background:var(--border);color:var(--text)" title="Approximate — the entry-point repeater\'s known position, not the sender\'s own">' + esc(s.area) + '</span>'
          : '<span class="text-muted" style="font-size:0.85em">—</span>';
        return '<tr><td>' + senderTriggerHtml(s.sender, s.startTime, s.endTime) + '</td>' +
          '<td>' + (typeof timeAgo === 'function' ? timeAgo(s.startTime) : s.startTime) + '</td>' +
          '<td>' + formatSessionDuration(s.durationMinutes) + '</td>' +
          '<td>' + s.messageCount.toLocaleString() + '</td>' +
          '<td>' + s.entryPointCount.toLocaleString() + '</td>' +
          '<td>' + s.observerCount.toLocaleString() + '</td>' +
          '<td>' + areaBadge + '</td>' +
          '<td>' + formatAirtimeMs(s.airtimeMs) + '</td></tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table" data-wd-cols="8">' +
        '<thead><tr><th>Sender</th><th>Started</th><th>Duration</th><th>Messages</th><th>Entry Points</th><th>Observers</th><th>Area</th><th>Airtime</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(sessions.length, expanded, 'sessions');
    }

    var TOP_N_LIMIT = 10;

    // Shared "Show all N / Show fewer" toggle trigger for any collapsible
    // table below. The click handler itself is wired generically by
    // wireExpandToggle, keyed on the data-wd-toggle attribute.
    function topNToggleHtml(total, expanded, noun) {
      if (total <= TOP_N_LIMIT) return '';
      var label = expanded ? 'Show fewer' : 'Show all ' + total.toLocaleString() + ' ' + noun;
      return '<div style="margin-top:6px;text-align:right"><button type="button" data-wd-toggle aria-expanded="' + !!expanded + '" class="btn-link" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">' + label + '</button></div>';
    }

    function sendersHtml(senders, totalMessages, expanded) {
      if (!senders || senders.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No wardriving messages in this window.</p>';
      }
      var shown = expanded ? senders : senders.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(s) {
        return '<tr><td>' + senderTriggerHtml(s.sender) + '</td><td>' + s.count.toLocaleString() + '</td><td>' + pct(s.count, totalMessages) + '</td></tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table" data-wd-cols="3">' +
        '<thead><tr><th>Sender</th><th>Messages</th><th>% of Total</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(senders.length, expanded, 'senders');
    }

    // Entry Points — resolve raw path[0] hash prefixes to repeater names,
    // same unique_prefix-only discipline as the Foreign Traffic tab (a
    // non-unique_prefix resolution is a genuine hash collision across
    // multiple candidate repeaters — folded into "Ambiguous" rather than
    // guessing). Split into an async resolve step (runs once) and a sync
    // render step (runs once per collapse/expand toggle) so expanding
    // doesn't re-hit /resolve-hops.
    async function resolveEntryPoints(prefixes) {
      if (!prefixes || prefixes.length === 0) {
        return { state: 'empty' };
      }
      try {
        var resp = await api('/resolve-hops?hops=' + prefixes.map(function(p) { return p.prefix; }).join(','), { ttl: CLIENT_TTL.nodeDetail }).catch(function() { return null; });
        var resolved = (resp && resp.resolved) || {};
        var totalObs = prefixes.reduce(function(sum, p) { return sum + p.observationCount; }, 0);
        var named = [];
        var ambiguousObs = 0, ambiguousMsgs = 0;
        prefixes.forEach(function(p) {
          var r = resolved[p.prefix];
          if (r && r.confidence === 'unique_prefix') {
            named.push({ name: r.name, pubkey: r.pubkey, obs: p.observationCount, msgs: p.messageCount });
          } else {
            ambiguousObs += p.observationCount;
            ambiguousMsgs += p.messageCount;
          }
        });
        named.sort(function(a, b) { return b.obs - a.obs; });
        return { state: 'ok', named: named, ambiguousObs: ambiguousObs, ambiguousMsgs: ambiguousMsgs, totalObs: totalObs };
      } catch (e) {
        return { state: 'error' };
      }
    }

    function entryPointsHtml(data, expanded) {
      if (data.state === 'empty') {
        return '<p class="text-muted" style="font-size:0.85em">No wardriving messages with a relay path in this window.</p>';
      }
      if (data.state === 'error') {
        return '<p class="text-muted">Failed to resolve entry points.</p>';
      }
      var named = data.named, ambiguousObs = data.ambiguousObs, ambiguousMsgs = data.ambiguousMsgs, totalObs = data.totalObs;
      if (named.length === 0 && ambiguousObs === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No traceable relay path yet for any wardriving message.</p>';
      }
      // The ambiguous bucket (if any) is a fixed, always-visible row — only
      // the named repeaters collapse to top-N, so "Ambiguous" doesn't
      // count against the limit or get hidden by it.
      var shownNamed = expanded ? named : named.slice(0, TOP_N_LIMIT);
      var rows = shownNamed.map(function(e) {
        return '<tr><td><a href="#/nodes/' + encodeURIComponent(e.pubkey) + '">' + esc(e.name) + '</a></td>' +
          '<td>' + e.obs.toLocaleString() + '</td>' +
          '<td>' + pct(e.obs, totalObs) + '</td>' +
          '<td>' + e.msgs.toLocaleString() + '</td></tr>';
      }).join('') + (ambiguousObs > 0
        ? '<tr><td class="text-muted">Ambiguous (hash prefix collides across multiple candidate repeaters)</td>' +
          '<td>' + ambiguousObs.toLocaleString() + '</td><td>' + pct(ambiguousObs, totalObs) + '</td><td>' + ambiguousMsgs.toLocaleString() + '</td></tr>'
        : '');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
        '<thead><tr><th>Entry-Point Repeater</th><th>Observations</th><th>% of Observations</th><th>Distinct Messages</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(named.length, expanded, 'entry-point repeaters');
    }

    function observersHtml(observers, expanded) {
      if (!observers || observers.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No observer has heard wardriving traffic in this window.</p>';
      }
      // % of Observations stays relative to ALL observers, not just the
      // shown top-N slice, so the numbers stay meaningful when collapsed.
      var totalObsCount = observers.reduce(function(sum, o) { return sum + o.observationCount; }, 0);
      var shown = expanded ? observers : observers.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(o, i) {
        var loc = '—';
        if (o.positionSource === 'postnummer') {
          // #1122 M3: no coordinates for an estimate. The chip is built as
          // DOM by ObserverApprox.fillSlots once this HTML is in place; the
          // string carries only the row index.
          loc = '<span data-obs-approx-slot="' + i + '">—</span>';
        } else if (o.lat != null && o.lon != null) {
          loc = o.lat.toFixed(2) + ', ' + o.lon.toFixed(2);
          // #381: positionSource distinguishes a real node fix from the
          // IATA/region-code centroid used only as a fallback when no real
          // position is known -- don't let the two look the same on the map.
          if (o.positionSource === 'iata') {
            loc += ' ' + iataPositionBadgeHtml();
          }
        }
        return '<tr><td>' + esc(o.observerName) + '</td>' +
          '<td>' + esc(o.iata || '—') + '</td>' +
          '<td>' + loc + '</td>' +
          '<td>' + o.observationCount.toLocaleString() + '</td>' +
          '<td>' + pct(o.observationCount, totalObsCount) + '</td>' +
          '<td>' + o.messageCount.toLocaleString() + '</td></tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
        '<thead><tr><th>Observer</th><th>Region</th><th>Location</th><th>Observations</th><th>% of Observations</th><th>Distinct Messages</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>' + topNToggleHtml(observers.length, expanded, 'observers');
    }

    // ── Passive wardriving (#1643) ──────────────────────────────────────
    // Discovery requests (CONTROL DISCOVER_REQ) and the repeaters' direct
    // answers. Zero hop and nameless: the section counts, it cannot say who.
    function discoveryCardsHtml(disc) {
      var fixedValue = disc.fixedStationsChecked ? disc.fixedStationRequests.toLocaleString() : '—';
      var fixedNote = disc.fixedStationsChecked ? 'requests, not counted' : 'window too short to tell';
      return [
        { label: 'Discovery requests', value: disc.requests.toLocaleString(), note: 'each request once' },
        { label: 'Answers', value: disc.answers.toLocaleString(), note: 'each repeater once per request' },
        { label: 'Observers', value: disc.observerCount.toLocaleString(), note: 'heard a request' },
        { label: 'Repeaters', value: disc.repeaterCount.toLocaleString(), note: 'named, answered' },
        { label: 'Probable fixed stations', value: fixedValue, note: fixedNote },
      ].map(function(c) {
        return '<div class="stat-card"><div class="stat-value">' + c.value + '</div>' +
          '<div class="stat-label">' + c.label + '</div>' +
          '<div class="stat-note text-muted" style="font-size:11px">' + c.note + '</div></div>';
      }).join('');
    }

    function discoveryChartHtml(ts) {
      if (!ts || ts.length <= 1) {
        return '<p class="text-muted" style="font-size:0.85em">Insufficient data points to chart.</p>';
      }
      return '<div class="text-muted" style="font-size:0.8em;margin-bottom:4px">' +
          '<span aria-hidden="true" style="display:inline-block;width:12px;height:3px;vertical-align:middle;background:var(--accent)"></span> Requests &nbsp; ' +
          '<span aria-hidden="true" style="display:inline-block;width:12px;height:3px;vertical-align:middle;background:var(--status-green)"></span> Answers</div>' +
        countLinesSvg(ts.length, [
          { vals: ts.map(function(p) { return p.requests; }), color: 'var(--accent)' },
          { vals: ts.map(function(p) { return p.answers; }), color: 'var(--status-green)' },
        ], 'Discovery requests and answers over time');
    }

    function discoveryObserversHtml(disc, expanded) {
      var list = disc.observers || [];
      if (list.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No observer heard a discovery request in this window.</p>';
      }
      var shown = expanded ? list : list.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(o) {
        return '<tr><td>' + esc(o.observerName) + '</td><td>' + esc(o.iata || '—') + '</td><td>' + o.requests.toLocaleString() + '</td></tr>';
      }).join('');
      return '<div class="table-fluid-wrap"><table class="data-table analytics-table discovery-table">' +
        '<thead><tr><th>Observer</th><th>Region</th><th>Requests</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>' + topNToggleHtml(list.length, expanded, 'observers');
    }

    function discoveryRepeatersHtml(disc, expanded) {
      var list = disc.repeaters || [];
      if (list.length === 0 && !disc.unnamedAnswers) {
        return '<p class="text-muted" style="font-size:0.85em">No repeater answer was heard in this window.</p>';
      }
      var shown = expanded ? list : list.slice(0, TOP_N_LIMIT);
      var rows = shown.map(function(r) {
        return '<tr><td><a href="#/nodes/' + encodeURIComponent(r.pubkey) + '">' + esc(r.name || r.pubkey.slice(0, 8)) + '</a></td><td>' + r.answers.toLocaleString() + '</td></tr>';
      }).join('') + (disc.unnamedAnswers > 0
        ? '<tr><td class="text-muted">Not named (key matches no node, several nodes, or a hidden node)</td><td>' + disc.unnamedAnswers.toLocaleString() + '</td></tr>'
        : '');
      return '<div class="table-fluid-wrap"><table class="data-table analytics-table discovery-table">' +
        '<thead><tr><th>Repeater</th><th>Answers</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>' + topNToggleHtml(list.length, expanded, 'repeaters');
    }

    function formatIntervalSeconds(sec) {
      if (sec < 90) return Math.round(sec) + ' s';
      if (sec < 5400) return Math.round(sec / 60) + ' min';
      return (sec / 3600).toFixed(1) + ' h';
    }

    function discoveryFixedHtml(disc) {
      var hours = disc.fixedStationMinHours || 3;
      if (!disc.fixedStationsChecked) {
        return '<p class="text-muted" style="font-size:0.85em">This window is too short to tell fixed stations apart (that needs ' + hours + ' hours), so every request is counted above.</p>';
      }
      var list = disc.fixedStations || [];
      if (list.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No probable fixed station in this window.</p>';
      }
      var rows = list.map(function(f) {
        return '<tr><td>' + esc(f.observerName) + '</td>' +
          '<td>0x' + (Number(f.filter) & 0xff).toString(16).padStart(2, '0') + '</td>' +
          '<td>' + formatIntervalSeconds(f.intervalSeconds) + '</td>' +
          '<td>' + f.requests.toLocaleString() + '</td>' +
          '<td>' + (typeof timeAgo === 'function' ? timeAgo(f.firstSeen) : esc(f.firstSeen)) + '</td>' +
          '<td>' + (typeof timeAgo === 'function' ? timeAgo(f.lastSeen) : esc(f.lastSeen)) + '</td></tr>';
      }).join('');
      return '<div class="table-fluid-wrap" id="wardrivingFixedStations"><table class="data-table analytics-table">' +
        '<thead><tr><th>Heard by</th><th>Type filter</th><th>Interval</th><th>Requests</th><th>First</th><th>Last</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>';
    }

    // isOpen(id): whether a list is drawn open (keptOpen, #1878).
    function discoverySectionHtml(disc, isOpen) {
      var hours = disc.fixedStationMinHours || 3;
      return '<div id="wardrivingDiscovery">' +
        '<h4 style="margin:24px 0 4px">Passive wardriving (discovery)</h4>' +
        '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">In passive mode the app sends a discovery request, and repeaters nearby answer it directly. ' +
          'Nobody forwards these packets, so only observers close to the wardriver hear them: a low number does not prove there was little passive wardriving. ' +
          'A request carries a random tag but no name, so this section cannot show who is wardriving. ' +
          'Each request counts once, and each answer counts once per repeater, however many observers heard it. ' +
          'A tag heard more than 10 minutes after its request counts again: as a new request, or as a new answer when no new request was heard.</p>' +
        '<div class="stats-grid" style="margin-bottom:16px">' + discoveryCardsHtml(disc) + '</div>' +
        '<div style="margin-bottom:16px">' + discoveryChartHtml(disc.timeSeries) + '</div>' +
        '<h5 style="margin:16px 0 4px">Observers that heard requests</h5>' +
        '<div id="wardrivingDiscoveryObservers">' + discoveryObserversHtml(disc, isOpen('wardrivingDiscoveryObservers')) + '</div>' +
        '<h5 style="margin:16px 0 4px">Repeaters that answered</h5>' +
        '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">A repeater is named only when its key matches exactly one node that is not hidden.</p>' +
        '<div id="wardrivingDiscoveryRepeaters">' + discoveryRepeatersHtml(disc, isOpen('wardrivingDiscoveryRepeaters')) + '</div>' +
        '<h5 style="margin:16px 0 4px">Probable fixed stations</h5>' +
        '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Requests that the same observer heard with the same type filter at a steady interval for at least ' + hours + ' hours ' +
          '(the interval is the gap most other gaps agree with; a request counts when it lies within 3% of a whole number of intervals after the last one, ' +
          'but always within at least 3 seconds, so for intervals under 100 seconds the allowed spread is wider than 3%; ' +
          'a request off the beat is skipped, and a silence of more than 12 intervals ends the run; at least 10 requests and half of the expected ones). ' +
          'They most likely come from a fixed station, not a wardriver, and are not counted above, nor are the answers to them. ' +
          'A repeater can also send the same request itself when its owner asks it for its neighbours, so not every request is a wardriver.</p>' +
        discoveryFixedHtml(disc) +
        '</div>';
    }

    function mapLinkHtml(lat, lon) {
      return '<a href="#/map?lat=' + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lon) + '&zoom=15" target="_blank" rel="noopener">' +
        lat.toFixed(5) + ', ' + lon.toFixed(5) + '</a>';
    }

    // GPS Sharing — some wardriving clients append plaintext "<lat>,<lon>"
    // after the standard token; this is a deliberate choice by that
    // sender's client to share their position in-band, confirmed
    // empirically against live traffic, not something CoreScope infers.
    function gpsSharesHtml(shares) {
      if (!shares || shares.length === 0) {
        return '<p class="text-muted" style="font-size:0.85em">No sender has shared an explicit position in this window.</p>';
      }
      var rows = shares.map(function(s) {
        var areaBadge = s.area
          ? '<span class="badge" style="background:var(--border);color:var(--text)" title="Most specific configured area containing this position">' + esc(s.area) + '</span>'
          : '<span class="text-muted" style="font-size:0.85em">—</span>';
        return '<tr><td>' + esc(s.sender) + '</td>' +
          '<td>' + mapLinkHtml(s.lat, s.lon) + '</td>' +
          '<td>' + areaBadge + '</td>' +
          '<td>' + s.messageCount.toLocaleString() + '</td>' +
          '<td>' + (typeof timeAgo === 'function' ? timeAgo(s.lastSeen) : s.lastSeen) + '</td></tr>';
      }).join('');
      return '<div class="analytics-table-scroll"><table class="data-table analytics-table">' +
        '<thead><tr><th>Sender</th><th>Position (most recent)</th><th>Area</th><th>Times Shared</th><th>Last Seen</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table></div>';
    }

    function attachWindowButtons() {
      el.querySelectorAll('[data-wdwin]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          selectedWindow = btn.dataset.wdwin;
          setViewParam(WARDRIVING_WINDOW, selectedWindow);
          load(selectedWindow, false);
        });
      });
    }

    // Per-message drill-down for one sender (whole window, or one exact
    // since/until range when opened from a Sessions row). Resolves every
    // distinct path[0..] prefix across the fetched messages in a single
    // /resolve-hops call — same unique_prefix-only discipline as the
    // aggregate Entry Points table (a non-unique_prefix match is shown as
    // the raw hash, not guessed).
    async function buildSenderDrilldownHtml(sender, since, until) {
      try {
        var qs = 'sender=' + encodeURIComponent(sender);
        if (since && until) {
          qs += '&since=' + encodeURIComponent(since) + '&until=' + encodeURIComponent(until);
        } else {
          qs += '&window=' + encodeURIComponent(selectedWindow);
        }
        var data = await api('/analytics/wardriving/sender-messages?' + qs, { ttl: 10000 });
        var messages = data.messages || [];
        if (messages.length === 0) {
          return { html: '<p class="text-muted" style="font-size:0.85em;margin:8px 0">No individual messages found for this sender in range.</p>', gpsPoints: [] };
        }

        // Messages come back most-recent-first; a path needs chronological
        // (oldest-first) order to draw correctly.
        var gpsPoints = messages
          .filter(function(m) { return m.lat != null && m.lon != null; })
          .map(function(m) { return { lat: m.lat, lon: m.lon, timestamp: m.timestamp }; })
          .reverse();

        var allPrefixes = [];
        messages.forEach(function(m) {
          (m.pathPrefixes || []).forEach(function(p) { if (allPrefixes.indexOf(p) === -1) allPrefixes.push(p); });
        });
        var resolved = {};
        if (allPrefixes.length > 0) {
          try {
            var hopsResp = await api('/resolve-hops?hops=' + allPrefixes.join(','), { ttl: CLIENT_TTL.nodeDetail });
            resolved = (hopsResp && hopsResp.resolved) || {};
          } catch (e) { /* fall back to raw prefixes below */ }
        }
        function resolvePrefix(p) {
          var r = resolved[p];
          if (r && r.confidence === 'unique_prefix') return esc(r.name);
          return '<span class="text-muted">' + esc(p) + '</span>';
        }

        // Approximate path via entry-point repeater, for senders who don't
        // share a literal position: each message's path[0] resolves to a
        // fixed, known repeater location (same unique_prefix-only
        // discipline as the path display above) — plotting those in
        // chronological order gives a rough "which coverage area were they
        // in" trail. This is NOT the sender's real position, just the
        // nearest repeater that first relayed them at that moment.
        var entryHits = messages
          .filter(function(m) { return m.pathPrefixes && m.pathPrefixes.length > 0; })
          .map(function(m) {
            var r = resolved[m.pathPrefixes[0]];
            if (!r || r.confidence !== 'unique_prefix' || !r.pubkey) return null;
            return { pubkey: r.pubkey, name: r.name, timestamp: m.timestamp };
          })
          .filter(Boolean)
          .reverse(); // chronological — messages come back most-recent-first

        // Comparison: for messages where the sender ALSO shared a real
        // position, pair it with that same message's resolved entry-point
        // repeater — lets us see how far the nearest-repeater proxy was
        // from where the sender actually said they were.
        var comparisonHits = messages
          .filter(function(m) { return m.lat != null && m.lon != null && m.pathPrefixes && m.pathPrefixes.length > 0; })
          .map(function(m) {
            var r = resolved[m.pathPrefixes[0]];
            if (!r || r.confidence !== 'unique_prefix' || !r.pubkey) return null;
            return { transmissionId: m.transmissionId, pubkey: r.pubkey, name: r.name, timestamp: m.timestamp, gpsLat: m.lat, gpsLon: m.lon };
          })
          .filter(Boolean)
          .reverse();

        var entryTrailPoints = [];
        var comparisonGpsPoints = [];
        var comparisonEntryPoints = [];
        var distanceByTxId = {};
        if (entryHits.length >= 2 || comparisonHits.length >= 1) {
          try {
            var nodesResp = await fetchAllNodes('', { ttl: CLIENT_TTL.nodeList });
            var nodesByKey = {};
            (nodesResp.nodes || []).forEach(function(n) { nodesByKey[n.public_key] = n; });

            var lastKey = null;
            entryHits.forEach(function(hit) {
              if (hit.pubkey === lastKey) return; // collapse consecutive hits on the same repeater
              var node = nodesByKey[hit.pubkey];
              if (node && node.lat != null && node.lon != null) {
                entryTrailPoints.push({ lat: node.lat, lon: node.lon, timestamp: hit.timestamp, label: hit.name });
                lastKey = hit.pubkey;
              }
            });

            comparisonHits.forEach(function(hit) {
              var node = nodesByKey[hit.pubkey];
              if (!node || node.lat == null || node.lon == null) return;
              var km = (window.HopResolver && typeof window.HopResolver.haversineKm === 'function')
                ? window.HopResolver.haversineKm(hit.gpsLat, hit.gpsLon, node.lat, node.lon) : null;
              distanceByTxId[hit.transmissionId] = { km: km, name: hit.name };
              comparisonGpsPoints.push({ lat: hit.gpsLat, lon: hit.gpsLon, timestamp: hit.timestamp, label: km != null ? (km.toFixed(1) + ' km from ' + hit.name) : 'Shared position' });
              comparisonEntryPoints.push({ lat: node.lat, lon: node.lon, timestamp: hit.timestamp, label: hit.name });
            });
          } catch (e) { /* leave arrays empty — buttons just won't show */ }
        }

        var rows = messages.map(function(m) {
          var pathStr = (m.pathPrefixes && m.pathPrefixes.length > 0)
            ? m.pathPrefixes.map(resolvePrefix).join(' → ')
            : '<span class="text-muted">—</span>';
          var obsStr = (m.observations && m.observations.length > 0)
            ? m.observations.map(function(o) {
                return esc(o.observerName) + ' (' + o.snr.toFixed(1) + 'dB / ' + o.rssi.toFixed(0) + 'dBm)';
              }).join(', ')
            : '<span class="text-muted">—</span>';
          var posStr = '<span class="text-muted">—</span>';
          if (m.lat != null && m.lon != null) {
            posStr = mapLinkHtml(m.lat, m.lon);
            var dist = distanceByTxId[m.transmissionId];
            if (dist && dist.km != null) {
              posStr += ' <span class="text-muted" style="font-size:0.9em">(' + dist.km.toFixed(1) + ' km from ' + esc(dist.name) + ')</span>';
            }
          }
          return '<tr><td>' + (typeof timeAgo === 'function' ? timeAgo(m.timestamp) : m.timestamp) + '</td>' +
            '<td>' + pathStr + '</td>' +
            '<td>' + obsStr + '</td>' +
            '<td>' + posStr + '</td></tr>';
        }).join('');
        var tableHtml = '<table class="data-table analytics-table" style="margin:4px 0 12px;font-size:0.85em">' +
          '<thead><tr><th>Time</th><th>Path (path[0] first)</th><th>Heard By (SNR / RSSI)</th><th>Shared Position</th></tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
          '</table>';
        var btnStyle = 'background:none;border:1px solid var(--border);padding:4px 10px;border-radius:4px;color:var(--link-color);cursor:pointer;font-size:0.85em;margin:0 8px 8px 0';
        var pathBtnHtml = gpsPoints.length >= 2
          ? '<button type="button" data-wd-view-path style="' + btnStyle + '">View path on map (' + gpsPoints.length + ' shared positions)</button>'
          : '';
        var entryBtnHtml = entryTrailPoints.length >= 2
          ? '<button type="button" data-wd-view-entry-path style="' + btnStyle + '">View approximate path via entry points (' + entryTrailPoints.length + ' repeaters)</button>'
          : '';
        var compareBtnHtml = comparisonGpsPoints.length >= 1
          ? '<button type="button" data-wd-view-compare style="' + btnStyle + '">Compare shared position vs. entry point (' + comparisonGpsPoints.length + ')</button>'
          : '';
        var btnRow = (pathBtnHtml || entryBtnHtml || compareBtnHtml) ? '<div>' + pathBtnHtml + entryBtnHtml + compareBtnHtml + '</div>' : '';
        return {
          html: btnRow + tableHtml, gpsPoints: gpsPoints, entryTrailPoints: entryTrailPoints,
          comparisonGpsPoints: comparisonGpsPoints, comparisonEntryPoints: comparisonEntryPoints
        };
      } catch (err) {
        return {
          html: '<p style="color:var(--status-red);font-size:0.85em">Failed to load messages: ' + esc(String(err)) + '</p>',
          gpsPoints: [], entryTrailPoints: [], comparisonGpsPoints: [], comparisonEntryPoints: []
        };
      }
    }

    // Clicking a sender name toggles an inline expansion row directly
    // below it with that sender's individual messages. Only one expansion
    // stays open per table at a time, to keep the tab from growing
    // unbounded if a user clicks through several senders.
    // #1878: one listener per list, so the rows a "Show all" draws again
    // open their drill-down too (they were bound once, to the first rows).
    var WD_SENDER_LISTS = ['wardrivingSenders', 'wardrivingSessions'];
    function attachSenderDrilldown() {
      WD_SENDER_LISTS.forEach(function(id) {
        var list = document.getElementById(id);
        if (!list) return;
        list.addEventListener('click', function(e) {
          var btn = e.target.closest('[data-wd-sender]');
          if (btn && list.contains(btn)) toggleSenderDrilldown(btn);
        });
      });
    }
    async function toggleSenderDrilldown(btn) {
      var tr = btn.closest('tr');
      if (!tr) return;
      var next = tr.nextElementSibling;
      if (next && next.hasAttribute('data-wd-expansion')) {
        next.remove();
        btn.setAttribute('aria-expanded', 'false');
        return;
      }
      var table = tr.closest('table');
      if (table) {
        table.querySelectorAll('[data-wd-expansion]').forEach(function(r) { r.remove(); });
        table.querySelectorAll('[data-wd-sender]').forEach(function(b) { b.setAttribute('aria-expanded', 'false'); });
      }
      var cols = (table && table.dataset.wdCols) || '1';
      var expansionRow = document.createElement('tr');
      expansionRow.setAttribute('data-wd-expansion', '1');
      expansionRow.innerHTML = '<td colspan="' + cols + '"><div class="text-muted" style="padding:8px">Loading messages…</div></td>';
      tr.parentNode.insertBefore(expansionRow, tr.nextSibling);
      btn.setAttribute('aria-expanded', 'true');
      var senderName = btn.dataset.wdSender;
      var result = await buildSenderDrilldownHtml(senderName, btn.dataset.wdSince, btn.dataset.wdUntil);
      var cell = expansionRow.querySelector('td');
      if (!cell) return;
      cell.innerHTML = result.html;
      var pathBtn = cell.querySelector('[data-wd-view-path]');
      if (pathBtn) {
        pathBtn.addEventListener('click', function() {
          sessionStorage.setItem('map-gps-trail', JSON.stringify({ points: result.gpsPoints, sender: senderName, kind: 'gps' }));
          window.location.hash = '#/map';
        });
      }
      var entryBtn = cell.querySelector('[data-wd-view-entry-path]');
      if (entryBtn) {
        entryBtn.addEventListener('click', function() {
          sessionStorage.setItem('map-gps-trail', JSON.stringify({ points: result.entryTrailPoints, sender: senderName, kind: 'entry-point' }));
          window.location.hash = '#/map';
        });
      }
      var compareBtn = cell.querySelector('[data-wd-view-compare]');
      if (compareBtn) {
        compareBtn.addEventListener('click', function() {
          sessionStorage.setItem('map-gps-trail', JSON.stringify({
            points: result.comparisonGpsPoints, comparisonPoints: result.comparisonEntryPoints,
            sender: senderName, kind: 'compare'
          }));
          window.location.hash = '#/map';
        });
      }
    }

    // #1878: an open drill-down (one still loading too) is moved as it is
    // under the same sender's row of the redrawn list (in Sessions, the
    // session with the same start, KEPT_FOCUS_ATTRS), so a redraw sends no
    // request for it; it goes when the new list has no such row.
    function openDrilldowns() {
      var open = [];
      WD_SENDER_LISTS.forEach(function(id) {
        var list = el.querySelector('#' + id);
        if (!list) return;
        list.querySelectorAll('[data-wd-expansion]').forEach(function(row) {
          var prev = row.previousElementSibling;
          var btn = prev && prev.querySelector('[data-wd-sender]');
          if (btn) open.push({ list: id, attrs: keptAttrs(btn), row: row });
        });
      });
      return open;
    }
    function restoreDrilldowns(open) {
      open.forEach(function(o) {
        var list = document.getElementById(o.list);
        var btn = list && findByKeptAttrs(list, o.attrs);
        var tr = btn && btn.closest('tr');
        if (!tr) return;
        tr.parentNode.insertBefore(o.row, tr.nextSibling);
        btn.setAttribute('aria-expanded', 'true');
      });
    }

    // The six "Show all" lists; a click draws one again (wireTopNToggle).
    var WD_LISTS = ['wardrivingSenders', 'wardrivingSessions', 'wardrivingEntryPoints', 'wardrivingObservers',
      'wardrivingDiscoveryObservers', 'wardrivingDiscoveryRepeaters'];
    var WD_TOGGLE = '[data-wd-toggle]';

    // keepLists: the 60 s refresh or a redraw, which keep the open lists,
    // an open drill-down, the focus and the reader's place (#1878); a
    // window button starts folded.
    async function load(w, keepLists) {
      var live = _takeDrawTicket('wardriving');
      var body, keep = null, drilldowns = [];
      try {
        var d = await api('/analytics/wardriving?window=' + encodeURIComponent(w), { ttl: 30000 });
        var entryData = await resolveEntryPoints(d.entryPoints || []);
        if (keepLists) {
          keep = topNListKeep(el, WD_LISTS, WD_TOGGLE);
          drilldowns = openDrilldowns();
        }
        var isOpen = function(id) { return keptOpen(keep, id); };
        body =
          '<p id="wardrivingActiveOnly" class="text-muted" style="margin:0 0 12px;font-size:0.85em">' +
            'Every list on this tab other than Passive wardriving (discovery) shows active wardriving only, messages on the #wardriving channel: the cards, the chart, Signal Quality Trends, Top Senders, Sessions, Entry Points, Coverage by Observer and GPS Sharing. ' +
            'Passive wardriving sends a request with no name, so it cannot be listed by person. It is counted in Passive wardriving (discovery) further down. ' +
            'Someone who switches between both modes shows up here with their channel messages only.</p>' +
          '<div id="wardrivingCards" class="stats-grid" style="margin-bottom:16px">' + cardsHtml(d) + '</div>' +
          '<div id="wardrivingChart" style="margin-bottom:16px">' + chartHtml(d.timeSeries) + '</div>' +
          '<h4 style="margin:16px 0 4px">Signal Quality Trends</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Average SNR and RSSI across every observation of wardriving traffic in each time bucket — a rough proxy for link quality, not tied to any one observer.</p>' +
          '<div id="wardrivingSignal" style="display:grid;grid-template-columns:1fr 1fr;gap:16px">' +
            '<div><div class="text-muted" style="font-size:0.8em;margin-bottom:4px">Avg SNR (dB)</div>' + signalChartHtml(d.signalTimeSeries, 'avgSnr', 'var(--accent)', 'Average SNR over time') + '</div>' +
            '<div><div class="text-muted" style="font-size:0.8em;margin-bottom:4px">Avg RSSI (dBm)</div>' + signalChartHtml(d.signalTimeSeries, 'avgRssi', 'var(--warning, #f39c12)', 'Average RSSI over time') + '</div>' +
          '</div>' +
          '<h4 style="margin:24px 0 4px">Top Senders</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Who\'s actively wardriving in this window, by message count.</p>' +
          '<div id="wardrivingSenders">' + sendersHtml(d.topSenders, d.totalMessages, isOpen('wardrivingSenders')) + '</div>' +
          '<h4 style="margin:24px 0 4px">Sessions</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Each sender\'s messages grouped into distinct runs — a gap of more than 15 minutes starts a new session.</p>' +
          '<div id="wardrivingSessions">' + sessionsHtml(d.sessions, isOpen('wardrivingSessions')) + '</div>' +
          '<h4 style="margin:24px 0 4px">Entry Points</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Which local repeater first relayed each wardriving message — the hop closest to the origin (path[0]) across every observed copy.</p>' +
          '<div id="wardrivingEntryPoints">' + entryPointsHtml(entryData, isOpen('wardrivingEntryPoints')) + '</div>' +
          '<h4 style="margin:24px 0 4px">Coverage by Observer</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Which observer stations actually heard wardriving traffic — observers sit at fixed, known locations, so this is the reliable half of "how far did it reach."</p>' +
          '<div id="wardrivingObservers">' + observersHtml(d.observers, isOpen('wardrivingObservers')) + '</div>' +
          '<h4 style="margin:24px 0 4px">GPS Sharing</h4>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Senders whose client appended their own position after the standard token — a deliberate choice by that sender to share their location, not something inferred from the anonymous token itself.</p>' +
          '<div id="wardrivingGPSShares">' + gpsSharesHtml(d.gpsShares) + '</div>' +
          (d.discovery ? discoverySectionHtml(d.discovery, isOpen) : '');
      } catch (err) {
        body = '<div class="text-center" style="color:var(--status-red);padding:20px">Failed to load wardriving stats: ' + esc(String(err)) + '</div>';
      }
      if (!live()) return;

      if (keep) pauseScrollAnchoring();
      el.innerHTML =
        '<h3 style="margin:0 0 4px">Wardriving (#wardriving)</h3>' +
        '<p class="text-muted" style="margin:0 0 16px;font-size:0.85em">' +
          'Community coverage-mapping traffic on the #wardriving channel. MeshMapper\'s on-air ping carries an anonymous session token by default, not the sender\'s live GPS — coordinates go to MeshMapper\'s own server separately. What we can see: who\'s active, which repeater first relayed their signal, and which observer stations (fixed, known locations) actually heard it.' +
        '</p>' +
        '<div style="margin-bottom:12px">' +
          ['1h', '24h', '7d'].map(function(v) {
            return '<button class="tab-btn' + (selectedWindow === v ? ' active' : '') + '" data-wdwin="' + v + '">' + v + '</button>';
          }).join('') +
        '</div>' +
        body;
      attachWindowButtons();
      attachSenderDrilldown();
      if (d) {
        var kept = function(id) { return keep && keep[id]; };
        restoreDrilldowns(drilldowns);
        wireTopNToggle('wardrivingSenders', WD_TOGGLE, function(exp) { return sendersHtml(d.topSenders, d.totalMessages, exp); }, null, kept('wardrivingSenders'));
        wireTopNToggle('wardrivingObservers', WD_TOGGLE, function(exp) { return observersHtml(d.observers, exp); }, function(container) {
          if (window.ObserverApprox) window.ObserverApprox.fillSlots(container, d.observers);
        }, kept('wardrivingObservers'));
        wireTopNToggle('wardrivingSessions', WD_TOGGLE, function(exp) { return sessionsHtml(d.sessions, exp); }, null, kept('wardrivingSessions'));
        wireTopNToggle('wardrivingEntryPoints', WD_TOGGLE, function(exp) { return entryPointsHtml(entryData, exp); }, null, kept('wardrivingEntryPoints'));
        if (d.discovery) {
          wireTopNToggle('wardrivingDiscoveryObservers', WD_TOGGLE, function(exp) { return discoveryObserversHtml(d.discovery, exp); }, null, kept('wardrivingDiscoveryObservers'));
          wireTopNToggle('wardrivingDiscoveryRepeaters', WD_TOGGLE, function(exp) { return discoveryRepeatersHtml(d.discovery, exp); }, null, kept('wardrivingDiscoveryRepeaters'));
        }
      }
    }

    await load(selectedWindow, !!redraw);

    // Auto-refresh every 60s while this tab is active (matches Roles/Scopes/Foreign Traffic).
    _stopWardrivingRefresh();
    _wardrivingRefreshTimer = setInterval(function() {
      if (_currentTab !== 'wardriving') { _stopWardrivingRefresh(); return; }
      var cur = document.getElementById('analyticsContent');
      if (!cur) { _stopWardrivingRefresh(); return; }
      load(selectedWindow, true);
    }, 60000);
  }

  // Areas tab: analytics over the drawn-polygon Areas configured via the
  // meshguide.dk sync (distinct from hashRegion scope adoption, covered
  // by the Scopes tab) — node density/health per area, which nodes act
  // as bridges between areas (packet-derived neighbor graph, not the
  // network-wide bridge_score), and how much of each area's node count
  // has a real GPS fix vs. only an estimated one (same neighbor-centroid
  // technique View Path's "approx" markers use, reused here purely as a
  // coverage signal — not a map pin).
  // redraw (renderTab): theme-refresh draws the open tab again; it keeps
  // the tab until the new answer is in, and what the reader opened (#1878).
  async function renderAreasTab(el, redraw) {
    if (!redraw) el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading area analytics…</div>';
    await _renderAreasTabBody(el, !!redraw);
    _stopAreasRefresh();
    _areasRefreshTimer = setInterval(function () {
      if (_currentTab !== 'areas') { _stopAreasRefresh(); return; }
      var cur = document.getElementById('analyticsContent');
      if (!cur) { _stopAreasRefresh(); return; }
      _renderAreasTabBody(cur, true);
    }, 60000);
  }

  // keepLists: the 60 s refresh or a redraw, which keep each section's
  // open list, its sort, the focus and the reader's place (#1878).
  var AREAS_LISTS = ['areasDensity', 'areasBridgeNodes', 'areasPositionGaps'];
  var AREAS_TOGGLES = '[data-areas-density-toggle], [data-areas-bridge-toggle], [data-areas-gaps-toggle]';
  async function _renderAreasTabBody(el, keepLists) {
    var live = _takeDrawTicket('areas');
    try {
      var d = await api('/analytics/areas', { ttl: 30000 });
      if (window.MeshConfigReady) await window.MeshConfigReady;
      if (!live()) return;
      var keep = keepLists ? topNListKeep(el, AREAS_LISTS, AREAS_TOGGLES) : null;
      var estimatesEnabled = window.EstimatedPositions?.enabled(d) !== false;
      var density = (d && d.density) || [];
      var bridgeNodes = (d && d.bridgeNodes) || [];
      var positionGaps = estimatesEnabled ? ((d && d.positionGaps) || []) : [];
      var estimatedNodes = estimatesEnabled ? ((d && d.estimatedNodes) || []) : [];

      if (!density.length && !bridgeNodes.length && !positionGaps.length) {
        el.innerHTML = '<div class="text-center text-muted" style="padding:40px">No Areas are configured — this tab needs at least one drawn-polygon Area (meshguide.dk sync) to report on.</div>' +
          (estimatesEnabled ? '' : window.EstimatedPositions.disabledHTML('feature'));
        return;
      }

      function pct(n, total) {
        if (!total) return '—';
        return (n / total * 100).toFixed(1) + '%';
      }

      // Every section below collapses to the top 10 with a "Show all N"
      // toggle, same pattern as the Wardriving tab's Top Senders/Coverage
      // by Observer sections — dborup flagged that a flat 36-row dump
      // "fylder hele billedet" (fills the whole picture) and asked for
      // this treatment across all three Areas sections, not just
      // Position-Fix Coverage Gaps where it started.
      var AREAS_TOP_N = 10;

      // Sort arrow + header cell, same visual language as the Channels
      // table's channelSortArrow/sortable th convention elsewhere in this
      // file. Non-sortable columns (free-text breakdowns like Role Mix /
      // Which Areas, where there's no single meaningful sort value) render
      // as a plain header.
      function areasSortArrow(colKey, activeCol, dir) {
        return channelSortArrow(colKey, activeCol, dir);
      }
      function areasTheadHtml(cols, activeCol, dir) {
        return cols.map(function (c) {
          var attrs = ' scope="col"';
          var classes = [];
          if (c.sortable) {
            classes.push('sortable');
            if (c.key === activeCol) classes.push('sort-active');
            attrs += ' data-sort-col="' + c.key + '"';
            attrs += analyticsSortAttrs(c.key, activeCol, dir);
          }
          if (classes.length) attrs += ' class="' + classes.join(' ') + '"';
          if (c.align === 'right') attrs += ' style="text-align:right"';
          return '<th' + attrs + '>' + esc(c.label) + (c.sortable ? areasSortArrow(c.key, activeCol, dir) : '') + '</th>';
        }).join('');
      }

      // Generic collapsible + sortable table controller shared by all
      // three sections below. `getValue(item, col)` returns the scalar to
      // sort by for a given column key; string values sort
      // case-insensitively, numbers numerically. `initialSort` seeds the
      // default order shown before the user clicks any header — for
      // Density this is a synthetic '_health' key (not a real column,
      // since "worst health" is a composite of Degraded+Silent/Total, not
      // one field) so no header starts highlighted; Bridge Nodes and
      // Position Gaps default to a real column that's already the most
      // useful lens (otherAreaCount / pctEstimated), so that header does
      // start highlighted.
      // A redraw (keep) draws each section as the reader left it (#1878).
      function makeAreasSection(opts) {
        var kept = keep && keep[opts.containerId];
        var sort = (kept && kept.sort) || opts.initialSort;
        var state = { expanded: !!(kept && kept.expanded), col: sort.col, dir: sort.dir };
        var toggleSel = '[' + opts.toggleAttr + ']';
        function sortedItems() {
          return sortAnalyticsRows(opts.items, function(a) { return opts.getValue(a, state.col); }, opts.ascByDefault && opts.ascByDefault.indexOf(state.col) !== -1 ? 'text' : 'number', state.dir);
        }
        function tableHtml() {
          var items = sortedItems();
          if (!items.length) return opts.emptyMsg;
          var shown = state.expanded ? items : items.slice(0, AREAS_TOP_N);
          var rows = shown.map(opts.rowFn).join('');
          var toggle = items.length > AREAS_TOP_N
            ? '<div style="margin-top:6px;text-align:right"><button type="button" ' + opts.toggleAttr + ' aria-expanded="' + state.expanded + '" class="btn-link" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">' +
              (state.expanded ? 'Show fewer' : 'Show all ' + items.length.toLocaleString() + ' ' + opts.noun) + '</button></div>'
            : '';
          return '<div class="analytics-table-scroll"><table class="analytics-table"><thead><tr>' + areasTheadHtml(opts.cols, state.col, state.dir) + '</tr></thead><tbody>' + rows + '</tbody></table></div>' + toggle;
        }
        function attach(focusToggle) {
          var container = document.getElementById(opts.containerId);
          if (!container) return;
          container.dataset.listOpen = String(state.expanded);
          if (!container._analyticsSortKeyboard) {
            attachSortKeyboard(container, 'th[data-sort-col]');
            container._analyticsSortKeyboard = true;
          }
          var toggleBtn = container.querySelector(toggleSel);
          if (toggleBtn) {
            toggleBtn.addEventListener('click', function () {
              state.expanded = !state.expanded;
              container.innerHTML = tableHtml();
              attach(true);
            });
            // The click drew a new button: it takes the old one's focus.
            if (focusToggle) toggleBtn.focus({ preventScroll: true });
          }
          container.querySelectorAll('th[data-sort-col]').forEach(function (th) {
            th.addEventListener('click', function () {
              var col = th.dataset.sortCol;
              var next = nextAnalyticsSort(state, col, opts.ascByDefault && opts.ascByDefault.indexOf(col) !== -1 ? 'text' : 'number');
              state.col = next.col;
              state.dir = next.dir;
              var focused = document.activeElement === th;
              container.innerHTML = tableHtml();
              attach();
              restoreSortFocus(container, 'th[data-sort-col="' + col + '"]', focused);
            });
          });
        }
        // First wiring after a draw: the focus goes back where it was.
        function wire() {
          attach(false);
          var container = document.getElementById(opts.containerId);
          if (container && kept) restoreListFocus(container, kept.focus, toggleSel);
        }
        return { tableHtml: tableHtml, attach: wire };
      }

      function densityRowHtml(a) {
        var roleParts = Object.keys(a.roleCounts || {}).sort().map(function (r) {
          return r + ': ' + a.roleCounts[r];
        }).join(', ');
        return '<tr>' +
          '<td>' + esc(a.label) + '</td>' +
          '<td style="text-align:right">' + a.total.toLocaleString() + '</td>' +
          '<td style="text-align:right;color:var(--status-green)">' + a.active.toLocaleString() + '</td>' +
          '<td style="text-align:right;color:var(--status-yellow)">' + a.degraded.toLocaleString() + '</td>' +
          '<td style="text-align:right;color:var(--status-red)">' + a.silent.toLocaleString() + '</td>' +
          '<td class="text-muted" style="font-size:0.85em">' + esc(roleParts) + '</td>' +
          '</tr>';
      }
      var densitySection = makeAreasSection({
        containerId: 'areasDensity', toggleAttr: 'data-areas-density-toggle', noun: 'areas',
        items: density, rowFn: densityRowHtml,
        emptyMsg: '<p class="text-muted" style="font-size:0.85em">No positioned nodes fall inside any configured area.</p>',
        cols: [
          { key: 'area', label: 'Area', sortable: true },
          { key: 'total', label: 'Total', sortable: true, align: 'right' },
          { key: 'active', label: 'Active', sortable: true, align: 'right' },
          { key: 'degraded', label: 'Degraded / quiet', sortable: true, align: 'right' },
          { key: 'silent', label: 'Silent', sortable: true, align: 'right' },
          { key: 'roleMix', label: 'Role Mix', sortable: false },
        ],
        // '_health' (Degraded+Silent as a share of Total) is the pre-click
        // default -- worst-health areas first -- but isn't itself a
        // clickable column since it's a composite, not one field.
        getValue: function (a, col) {
          switch (col) {
            case 'area': return a.label;
            case 'total': return a.total;
            case 'active': return a.active;
            case 'degraded': return a.degraded;
            case 'silent': return a.silent;
            case '_health': return a.total ? (a.degraded + a.silent) / a.total : 0;
            default: return 0;
          }
        },
        initialSort: { col: '_health', dir: 'desc' },
        ascByDefault: ['area'],
      });

      function bridgeRowHtml(b) {
        return '<tr>' +
          '<td><a href="#/nodes/' + encodeURIComponent(b.publicKey) + '">' + esc(b.name) + '</a></td>' +
          '<td>' + esc(b.label) + '</td>' +
          '<td style="text-align:right">' + b.edgeCount.toLocaleString() + '</td>' +
          '<td style="text-align:right">' + b.otherAreaCount.toLocaleString() + '</td>' +
          '<td class="text-muted" style="font-size:0.85em">' + (b.otherAreas || []).map(esc).join(', ') + '</td>' +
          '</tr>';
      }
      var bridgeSection = makeAreasSection({
        containerId: 'areasBridgeNodes', toggleAttr: 'data-areas-bridge-toggle', noun: 'nodes',
        items: bridgeNodes, rowFn: bridgeRowHtml,
        emptyMsg: '<p class="text-muted" style="font-size:0.85em">No packet-derived neighbor edges cross between two different areas yet.</p>',
        cols: [
          { key: 'node', label: 'Node', sortable: true },
          { key: 'homeArea', label: 'Home Area', sortable: true },
          { key: 'edgeCount', label: 'Cross-Area Edges', sortable: true, align: 'right' },
          { key: 'otherAreaCount', label: 'Other Areas Reached', sortable: true, align: 'right' },
          { key: 'whichAreas', label: 'Which Areas', sortable: false },
        ],
        getValue: function (b, col) {
          switch (col) {
            case 'node': return b.name;
            case 'homeArea': return b.label;
            case 'edgeCount': return b.edgeCount;
            case 'otherAreaCount': return b.otherAreaCount;
            default: return 0;
          }
        },
        // Already ranked most-cross-area-reach-first by the API
        // (computeAreaBridgeNodes, capped at 25) -- reuse that as the
        // pre-click default, it's a real column so it starts highlighted.
        initialSort: { col: 'otherAreaCount', dir: 'desc' },
        ascByDefault: ['node', 'homeArea'],
      });

      function gapsRowHtml(g) {
        var total = g.realFix + g.approximated;
        return '<tr>' +
          '<td>' + esc(g.label) + '</td>' +
          '<td style="text-align:right">' + g.realFix.toLocaleString() + '</td>' +
          '<td style="text-align:right">' + g.approximated.toLocaleString() + '</td>' +
          '<td style="text-align:right">' + pct(g.approximated, total) + '</td>' +
          '</tr>';
      }
      var gapsSection = makeAreasSection({
        containerId: 'areasPositionGaps', toggleAttr: 'data-areas-gaps-toggle', noun: 'areas',
        items: positionGaps, rowFn: gapsRowHtml,
        emptyMsg: '<p class="text-muted" style="font-size:0.85em">No unpositioned node could be placed in any area, even approximately.</p>',
        cols: [
          { key: 'area', label: 'Area', sortable: true },
          { key: 'realFix', label: 'Real GPS Fix', sortable: true, align: 'right' },
          { key: 'approximated', label: 'Estimated (via Neighbors)', sortable: true, align: 'right' },
          { key: 'pctEstimated', label: '% Estimated', sortable: true, align: 'right' },
        ],
        getValue: function (g, col) {
          var total = g.realFix + g.approximated;
          switch (col) {
            case 'area': return g.label;
            case 'realFix': return g.realFix;
            case 'approximated': return g.approximated;
            case 'pctEstimated': return total ? g.approximated / total : 0;
            default: return 0;
          }
        },
        // % estimated descending -- most areas sit at 0% (fully
        // GPS-mapped), so a plain realFix-desc dump buried the handful of
        // areas with an actual gap worth looking at. It's a real column,
        // so it starts highlighted.
        initialSort: { col: 'pctEstimated', dir: 'desc' },
        ascByDefault: ['area'],
      });

      var unpositionedNote = '<p class="text-muted" style="margin:8px 0 0;font-size:0.85em">' +
        (d.unpositionedTotal || 0).toLocaleString() + ' node' + (d.unpositionedTotal === 1 ? '' : 's') + ' network-wide have no real GPS fix' +
        (estimatesEnabled && d.unpositionedNoNeighborFix ? ', of which ' + d.unpositionedNoNeighborFix.toLocaleString() + ' also have no positioned neighbor to estimate from — those can\'t be placed anywhere, not even approximately, so they\'re absent from the table above entirely.' : '.') +
        '</p>';

      if (keep) pauseScrollAnchoring();
      el.innerHTML =
        '<div class="analytics-card">' +
          '<h3>Node Density &amp; Health by Area</h3>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Nodes with a real GPS fix inside each configured area — a node in a narrower sub-area also counts toward any broader area containing it (e.g. a city area rolls up into its region). Sorted worst-health-first by default — click a column header to sort by it.</p>' +
          '<div id="areasDensity">' + densitySection.tableHtml() + '</div>' +
        '</div>' +
        '<div class="analytics-card" style="margin-top:16px">' +
          '<h3>Cross-Area Bridge Nodes</h3>' +
          '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">Nodes whose packet-derived neighbor connections reach into at least one OTHER area than their own. Distinct from the network-wide Bridge Score elsewhere in this app, which has no concept of areas at all. Click a column header to sort by it.</p>' +
          '<div id="areasBridgeNodes">' + bridgeSection.tableHtml() + '</div>' +
        '</div>' +
        '<div class="analytics-card" style="margin-top:16px">' +
          '<h3 style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
            '<span>Position-Fix Coverage Gaps by Area</span>' +
            (estimatedNodes.length ? '<a href="#/map?estimatedNodes=1" id="areasViewEstimatedNodes" class="btn-link" style="font-size:12px;font-weight:400;text-decoration:none;background:none;border:1px solid var(--border);border-radius:4px;padding:4px 10px;color:var(--link-color)">View Estimated Nodes on Map (' + estimatedNodes.length.toLocaleString() + ')</a>' : '') +
          '</h3>' +
          (estimatesEnabled ? '<p class="text-muted" style="margin:0 0 8px;font-size:0.85em">How many of each area\'s nodes have an actual reported GPS position vs. how many were only placeable via a neighbor-based estimate (same technique used for View Path\'s approximate markers). Click a column header to sort by it.</p>' : '') +
          '<div id="areasPositionGaps">' + (estimatesEnabled ? gapsSection.tableHtml() : window.EstimatedPositions.disabledHTML('feature')) + '</div>' +
          unpositionedNote +
        '</div>';

      densitySection.attach();
      bridgeSection.attach();
      if (estimatesEnabled) gapsSection.attach();
    } catch (e) {
      if (!live()) return;
      el.innerHTML = '<div class="text-center" style="color:var(--status-red);padding:20px">Failed to load area analytics: ' + esc(String(e)) + '</div>';
    }
  }

  // #1085 — Roles tab (folded in from former /#/roles page).
  // Renders distribution of node roles + per-role clock-skew posture.
  // Auto-refreshes every 60s while the Roles tab is active (matches the
  // behavior of the former standalone roles-page.js).
  // #245 M2 — Advert Intervals: mesh-wide estimated flood / zero-hop advert
  // intervals (advert-interval-analytics.js renders, the server computes
  // once per analytics cycle). Region and area filters apply; only the
  // newest request renders, so a slow answer for an old filter cannot
  // replace a newer one.
  async function renderAdvertIntervalsTab(el) {
    const live = _takeDrawTicket('advert-intervals');
    const bust = _aiBust;
    _aiBust = false;
    // A re-render (filter change, theme refresh, Refresh chart) keeps focus
    // on the panel or row it was on.
    const active = document.activeElement;
    const focusPanel = bust || !!(active && active.closest && active.closest('.ai-bucket-panel'));
    const focusRow = active && active.dataset && el.contains(active) ? active.dataset.aiBucket : null;
    const prev = _aiBucket;
    _aiLeave();
    el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading advert intervals…</div>';
    try {
      const data = await api(withQuery('/analytics/advert-intervals', RegionFilter.regionQueryString() + _nodeScopeQs()), { ttl: CLIENT_TTL.analyticsRF, bust: bust });
      if (!live()) return;
      el.innerHTML = window.AdvertIntervalAnalytics.render(data);
      _aiChart = data;
      if (focusRow) _aiReturnFocus = focusRow;
      _aiRestore(focusPanel, bust ? null : prev);
    } catch (err) {
      if (!live()) return;
      el.innerHTML = '<div class="text-center" style="color:var(--status-red);padding:40px">Failed to load advert intervals: ' + esc(String(err.message || err)) + '</div>';
    }
  }

  // #896 M1 — the nodes of one Flood / Zero-hop distribution bucket, listed
  // in the card's panel from GET /api/analytics/advert-intervals/bucket:
  // one request per open, "Show more" or retry, never one per node. The open
  // bucket is ?bucket=<class>.<interval_s>.<s|u> in the hash (TAB_URL_PARAMS
  // drops it on a tab switch). Opening from closed pushes a history entry, so
  // Back closes the panel (the router remounts the page from the URL);
  // switching buckets replaces it; Close goes back when this page pushed the
  // entry, else drops bucket= in place. Further pages name the first page's
  // snapshot; a 409 (a newer snapshot) restarts from page 1, where the panel
  // explains the changed count. A re-render of the tab (the theme refresh
  // after every page load, a theme change) keeps the loaded list of the same
  // bucket and filter instead of fetching it again.
  const AI_BUCKET_PUSHED = 'aiBucketPushed';
  let _aiChart = null;        // the histogram response the panel belongs to
  let _aiBucket = null;       // { b, key, filter, resp, members, shown, focus } of the open panel
  let _aiBucketGen = 0;
  let _aiBust = false;        // "Refresh chart": the next tab render refetches
  let _aiReturnFocus = null;  // bucket key whose row gets focus after Close went Back

  function _aiHashBucket() {
    return window.AdvertIntervalAnalytics.parseBucketParam(new URLSearchParams(location.hash.split('?')[1] || '').get('bucket'));
  }

  // Rows are found by comparing data-ai-bucket, never by a selector built
  // from the URL.
  function _aiRow(key) {
    return Array.from(document.querySelectorAll('#analyticsContent [data-ai-bucket]')).find(r => r.dataset.aiBucket === key) || null;
  }

  function _aiPanel(cls) { return document.getElementById('ai-bucket-panel-' + cls); }

  function _aiSetExpanded(key) {
    document.querySelectorAll('#analyticsContent [data-ai-bucket]').forEach(r => r.setAttribute('aria-expanded', r.dataset.aiBucket === key ? 'true' : 'false'));
  }

  function _aiClosePanels() {
    document.querySelectorAll('#analyticsContent .ai-bucket-panel').forEach(p => { p.hidden = true; p.innerHTML = ''; });
    _aiSetExpanded(null);
  }

  // Forget the open bucket; a request still in flight is ignored.
  function _aiLeave() { _aiBucket = null; _aiBucketGen++; }

  function _aiView(status, extra) {
    const b = _aiBucket.b;
    const s = _aiChart && _aiChart[b.cls];
    const hit = s && Array.isArray(s.buckets) ? s.buckets.find(x => Number(x.interval_s) === b.intervalS && !!x.snapped === b.snapped) : null;
    return Object.assign({
      bucket: b, status: status,
      chart: { generated_at: _aiChart && _aiChart.scan ? _aiChart.scan.generated_at : '', nodes: hit ? Number(hit.nodes) || 0 : 0 },
      scope: { region: RegionFilter.getRegionParam(), area: AreaFilter.getSelectedLabel ? AreaFilter.getSelectedLabel() : '', dagi: _dagiScopeLabel() },
    }, extra);
  }

  function _aiPaint(view) {
    const panel = _aiPanel(_aiBucket.b.cls);
    if (!panel) return;
    panel.innerHTML = window.AdvertIntervalAnalytics.renderBucketPanel(view);
    panel.hidden = false;
  }

  function _aiFilter() { return RegionFilter.regionQueryString() + _nodeScopeQs(); }

  // prev: the state of a panel open before a re-render; its loaded list is
  // shown again when it is the same bucket under the same filter.
  function _aiOpen(b, focus, prev) {
    _aiClosePanels();
    const key = window.AdvertIntervalAnalytics.formatBucketParam(b);
    const filter = _aiFilter();
    const reuse = prev && prev.key === key && prev.filter === filter && prev.resp;
    _aiBucket = reuse ? prev : { b: b, key: key, filter: filter, resp: null, members: [], shown: 0 };
    _aiBucket.focus = !!focus;
    _aiSetExpanded(key);
    if (!reuse) { _aiLoad(0); return; }
    _aiPaint(_aiView('ready', { resp: Object.assign({}, prev.resp, { members: prev.members }), shown: prev.shown }));
    _aiFocusPanel(_aiBucket);
  }

  function _aiFocusPanel(st) {
    if (!st.focus) return;
    st.focus = false;
    const h = document.getElementById('ai-bucket-heading-' + st.b.cls);
    if (h) h.focus({ preventScroll: true });
    // The panel's scroll-margin keeps it clear of the sticky top nav and the
    // phone bottom nav, which a plain focus scroll ignores.
    const panel = _aiPanel(st.b.cls);
    if (panel) panel.scrollIntoView({ block: 'nearest' });
  }

  async function _aiLoad(offset) {
    const st = _aiBucket;
    if (!st) return;
    const myGen = ++_aiBucketGen;
    const b = st.b;
    const panel = _aiPanel(b.cls);
    if (offset === 0) {
      st.resp = null;
      _aiPaint(_aiView('loading'));
    } else if (panel) {
      const more = panel.querySelector('[data-ai-bucket-more]');
      if (more) more.disabled = true;
      const body = panel.querySelector('.ai-bucket-body');
      if (body) body.setAttribute('aria-busy', 'true');
    }
    let q = 'class=' + b.cls + '&interval_s=' + b.intervalS + '&snapped=' + b.snapped + '&offset=' + offset;
    if (offset > 0 && st.resp) q += '&snapshot=' + encodeURIComponent(st.resp.generated_at);
    try {
      const resp = await api(withQuery('/analytics/advert-intervals/bucket?' + q, st.filter), { retry503: false });
      if (myGen !== _aiBucketGen || st !== _aiBucket) return;
      const members = Array.isArray(resp.members) ? resp.members : [];
      if (offset === 0) {
        st.resp = resp;
        st.members = members.slice();
        st.shown = members.length;
        _aiPaint(_aiView('ready', { resp: resp, shown: st.shown }));
        _aiFocusPanel(st);
        return;
      }
      // "Show more": append one page, never rebuild the list.
      const list = panel && panel.querySelector('.ai-bucket-list');
      const foot = panel && panel.querySelector('.ai-bucket-foot');
      const body = panel && panel.querySelector('.ai-bucket-body');
      if (!list || !foot) return;
      const first = list.children.length;
      list.insertAdjacentHTML('beforeend', window.AdvertIntervalAnalytics.bucketMembersHtml(members, b.cls));
      st.members = st.members.concat(members);
      st.shown += members.length;
      foot.innerHTML = window.AdvertIntervalAnalytics.bucketFooterHtml(st.shown, resp.visible, resp.limit);
      if (body) body.setAttribute('aria-busy', 'false');
      const link = list.children[first] && list.children[first].querySelector('a');
      if (link) link.focus();
    } catch (e) {
      if (myGen !== _aiBucketGen || st !== _aiBucket) return;
      if (e && e.status === 409) { _aiLoad(0); return; }
      _aiPaint(_aiView('error', { error: { status: e && e.status } }));
    }
  }

  // After the chart renders: reopen the bucket the URL names, or give the
  // closed bucket's row focus back after a Close that went Back.
  function _aiRestore(focusPanel, prev) {
    const b = _aiHashBucket();
    const back = _aiReturnFocus;
    _aiReturnFocus = null;
    if (b) _aiOpen(b, focusPanel, prev);
    // After the router's own focus move (app.js, one frame after a mount).
    if (back && !focusPanel) requestAnimationFrame(() => { const row = _aiRow(back); if (row) row.focus(); });
  }

  function _aiToggle(key) {
    const b = window.AdvertIntervalAnalytics.parseBucketParam(key);
    if (!b) return;
    if (_aiBucket && _aiBucket.key === key) { _aiClose(); return; }
    try {
      const hash = URLState.updateHashParams({ bucket: key }, location.hash);
      if (_aiHashBucket()) history.replaceState(history.state, '', hash);
      else history.pushState(Object.assign({}, history.state, { [AI_BUCKET_PUSHED]: true }), '', hash);
    } catch (e) { /* URL sync is best effort */ }
    _aiOpen(b, true);
  }

  function _aiClose() {
    const key = _aiBucket ? _aiBucket.key : null;
    const st = history.state;
    if (st && st[AI_BUCKET_PUSHED] && _aiHashBucket()) {
      _aiReturnFocus = key;
      history.back();
      return;
    }
    try { history.replaceState(st, '', URLState.updateHashParams({ bucket: '' }, location.hash)); } catch (e) { /* best effort */ }
    _aiLeave();
    _aiClosePanels();
    const row = key && _aiRow(key);
    if (row) row.focus();
  }

  function _aiOnClick(e) {
    if (_currentTab !== 'advert-intervals' || !e.target.closest) return;
    const t = e.target;
    const row = t.closest('[data-ai-bucket]');
    if (row) { _aiToggle(row.dataset.aiBucket); return; }
    if (t.closest('[data-ai-bucket-close]')) { _aiClose(); return; }
    if (!_aiBucket) return;
    if (t.closest('[data-ai-bucket-more]')) { _aiLoad(_aiBucket.shown); return; }
    if (t.closest('[data-ai-bucket-retry]')) { _aiLoad(0); return; }
    if (t.closest('[data-ai-bucket-refresh]')) { _aiBust = true; renderTab('advert-intervals'); }
  }

  // Escape inside the panel closes it.
  function _aiOnKeydown(e) {
    if (e.key !== 'Escape' || !_aiBucket || !e.target.closest || !e.target.closest('.ai-bucket-panel')) return;
    e.preventDefault();
    _aiClose();
  }
  // end #896 M1

  async function renderRolesTab(el) {
    el.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading roles…</div>';
    await _renderRolesTabBody(el);
    // (Re)start the 60s auto-refresh.
    _stopRolesRefresh();
    _rolesRefreshTimer = setInterval(function () {
      // Bail if the user navigated away from the Roles tab.
      if (_currentTab !== 'roles') { _stopRolesRefresh(); return; }
      var cur = document.getElementById('analyticsContent');
      if (!cur) { _stopRolesRefresh(); return; }
      _renderRolesTabBody(cur);
    }, 60000);
  }

  async function _renderRolesTabBody(el) {
    var live = _takeDrawTicket('roles');
    try {
      var data = await api('/analytics/roles', { ttl: CLIENT_TTL.analyticsRF });
      if (!live()) return;
      var roles = (data && data.roles) || [];
      var total = (data && data.totalNodes) || 0;
      if (!roles.length) {
        el.innerHTML = '<div class="text-center text-muted" style="padding:40px">No roles to show.</div>';
        return;
      }
      var maxCount = roles.reduce(function (m, r) { return Math.max(m, r.nodeCount || 0); }, 0) || 1;
      var rows = roles.map(function (r) {
        var pct = total > 0 ? ((r.nodeCount / total) * 100).toFixed(1) : '0.0';
        var barW = Math.round((r.nodeCount / maxCount) * 100);
        var sevCells =
          '<span title="OK (skew &lt; 5min)" style="color:var(--color-success,#0a0)">' + (r.okCount || 0) + '</span> / ' +
          '<span title="Warning (5min – 1h)" style="color:var(--color-warning,#e80)">' + (r.warningCount || 0) + '</span> / ' +
          '<span title="Critical (1h – 30d)" style="color:var(--color-error,#c00)">' + (r.criticalCount || 0) + '</span> / ' +
          '<span title="Absurd (&gt; 30d)" style="color:#a0a">' + (r.absurdCount || 0) + '</span> / ' +
          '<span title="No clock (&gt; 365d)" style="color:var(--text-muted)">' + (r.noClockCount || 0) + '</span>';
        return '' +
          '<tr data-role="' + esc(r.role) + '">' +
            '<td>' + _rolesEmoji(r.role) + ' <strong>' + esc(r.role) + '</strong></td>' +
            '<td style="text-align:right">' + r.nodeCount + '</td>' +
            '<td style="text-align:right">' + pct + '%</td>' +
            '<td style="min-width:140px">' +
              '<div style="background:var(--border);height:10px;border-radius:5px;overflow:hidden">' +
                '<div style="background:var(--color-accent,#06c);width:' + barW + '%;height:100%"></div>' +
              '</div>' +
            '</td>' +
            '<td style="text-align:right">' + (r.withSkew || 0) + '</td>' +
            '<td style="text-align:right">' + _rolesFmtSec(r.medianAbsSkewSec || 0) + '</td>' +
            '<td style="text-align:right">' + _rolesFmtSec(r.meanAbsSkewSec || 0) + '</td>' +
            '<td style="white-space:nowrap">' + sevCells + '</td>' +
          '</tr>';
      }).join('');
      el.innerHTML =
        '<p class="text-muted" style="margin:0 0 12px 0">Distribution of node roles across the mesh, with per-role clock-skew posture.</p>' +
        '<div class="roles-summary" style="margin-bottom:12px;color:var(--text-muted)">' +
          '<strong>' + total + '</strong> nodes across <strong>' + roles.length + '</strong> roles' +
        '</div>' +
        '<div class="analytics-table-scroll"><table id="rolesTable" class="data-table analytics-table" style="width:100%">' +
          '<thead><tr>' +
            '<th>Role</th>' +
            '<th style="text-align:right">Count</th>' +
            '<th style="text-align:right">Share</th>' +
            '<th>Distribution</th>' +
            '<th style="text-align:right" title="Nodes with clock-skew samples">w/ Skew</th>' +
            '<th style="text-align:right" title="Median absolute skew">Median |skew|</th>' +
            '<th style="text-align:right" title="Mean absolute skew">Mean |skew|</th>' +
            '<th title="OK / Warning / Critical / Absurd / No-clock">Severity</th>' +
          '</tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
        '</table></div>';
    } catch (err) {
      if (!live()) return;
      el.innerHTML = '<div class="text-center" style="color:var(--status-red);padding:40px">Failed to load roles: ' + esc(String(err.message || err)) + '</div>';
    }
  }

  registerPage('analytics', { init, destroy });
})();
