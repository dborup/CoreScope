(function() {
  'use strict';

  // #1799 PR #1804 r1 item 9 (adv6): payload-labels.js is loaded
  // synchronously before this script in index.html. Missing module is
  // a packaging bug — crash loud rather than render with stale inline
  // fallback data.
  if (!window.PayloadLabels) {
    throw new Error('live.js: window.PayloadLabels missing — payload-labels.js failed to load');
  }

  // getParsedPath / getParsedDecoded are in shared packet-helpers.js (loaded before this file)
  var getParsedPath = window.getParsedPath;
  var getParsedDecoded = window.getParsedDecoded;

  // Status color helpers (read from CSS variables for theme support)
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function statusGreen() { return cssVar('--status-green') || '#22c55e'; }

  let map, wsHandler, nodesLayer, pathsLayer, animLayer, heatLayer, geoFilterLayer, selectedAreaLayer, clickablePathsLayer;
  // New animation canvas
  let animCanvas, animCtx;
  let _dprMedia = null;
  let _dprChangeHandler = null;
  let activeAnimations = [];
  let liftedBadge = null; // #1111 M3: "Lifted conditions now" (propagation-badge.js)
  let activePulses = [];
  let activeGhosts = [];
  let isAnimating = false;
  let activeFades = [];
  let isFading = false;
  let canvasTopLeft;
  // #1514 S2 — scratch points reused per-frame in renderAnimations() to avoid
  // 2 object allocations per anim per frame (50 anims × 60fps = ~6000/sec).
  const _scratchFrom = { x: 0, y: 0 };
  const _scratchTo = { x: 0, y: 0 };
  let clickablePaths = [];
  const CLICKABLE_PATH_TTL_MS = 30000;
  const CLICKABLE_PATH_MAX = 50;
  const CLICKABLE_POPUP_DISMISS_MS = 20000;
  let nodeMarkers = {};
  let nodeData = {};
  let packetCount = 0;
  let activeAnims = 0;
  const MAX_CONCURRENT_ANIMS = 20;
  // One packet leg: the dot (renderAnimations) and, in Matrix mode, the hex
  // trail (drawMatrixLine); Santa's sleigh takes the same (#1305 N6).
  const PACKET_LEG_MS = 660;
  const MATRIX_LEG_MS = 1100;
  // #912 M1: an uncertain segment is lighter than a certain one (0.8), as the
  // route view's redacted edges are (route-render.js: 0.6 against 0.92).
  const UNCERTAIN_SEGMENT_OPACITY = 0.5;
  // Perf caps for the animation overlay (see updateAnimCanvas / renderAnimations).
  const ANIM_MAX_DPR = 1.5;       // cap backing-store pixels on hi-DPI displays
  const ANIM_MIN_FRAME_MS = 15;   // don't redraw faster than ~60fps (high-refresh guard)
  let _lastAnimFrame = 0;
  let nodeActivity = {};
  let recentPaths = [];
  // Heat is a mirror like the toggles below (#125): wireLiveControls()
  // restores from it and its change handler writes it back.
  let heatEnabled = localStorage.getItem('meshcore-live-heatmap') !== 'false';
  let showGhostHops = localStorage.getItem('live-ghost-hops') !== 'false';
  let realisticPropagation = localStorage.getItem('live-realistic-propagation') === 'true';
  let showOnlyFavorites = localStorage.getItem('live-favorites-only') === 'true';
  let multibyteOnly = localStorage.getItem('live-multibyte-only') === 'true';
  let matrixMode = localStorage.getItem('live-matrix-mode') === 'true';
  let matrixRain = localStorage.getItem('live-matrix-rain') === 'true';
  let colorByHash = localStorage.getItem('meshcore-color-packets-by-hash') !== 'false';
  // #882 — "Color by scope" (takes precedence over hash colouring; the saved
  // hash preference is left alone) and "Scoped only" (skip route 1/2 packets).
  // Resolved from ?color= / ?scoped=, then localStorage, in resolveScopeParams().
  let colorByScope = localStorage.getItem('meshcore-color-packets-by-scope') === 'true';
  let scopedOnly = localStorage.getItem('live-scoped-only') === 'true';
  // #660 "Last heard" filter key (live-heard-filter.js). Resolved from the
  // hash, then localStorage, in wireHeardFilter() on every mount.
  let heardKey = 'all';
  let _heardReapplyTimer = null;
  // Color a path's connecting lines red instead of by packet type when the
  // packet's origin node is flagged foreign (nodes.foreign_advert — GPS
  // outside the configured geo_filter region). Darker red = more hops
  // traveled since leaving the foreign origin. Overrides colorByHash for
  // the affected segments so the flag stays visible either way.
  let highlightForeign = localStorage.getItem('live-highlight-foreign') !== 'false';

  // foreignPathColor returns a red HSL color whose lightness decreases
  // (gets darker/more saturated-reading) as hopCount grows, so a longer
  // penetration into the mesh reads as more alarming at a glance.
  // hopCount is hopPositions.length (origin + every resolved hop after
  // it); capped so the gradient doesn't flatten out on very long paths.
  function foreignPathColor(hopCount) {
    var depth = Math.max(0, (hopCount || 0) - 1);
    var capped = Math.min(depth, 6);
    var lightness = 68 - capped * 7; // 68% at 1 hop down to 26% at 7+ hops
    return 'hsl(0, 85%, ' + lightness + '%)';
  }
  /** Current theme string for hash-color functions. */
  function _liveTheme() { return document.documentElement.dataset.theme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }

  // === #882 Color by scope (logic in live-scope-color.js) ===
  // One registry per page load, so a scope keeps its colour while the
  // viewer stays (session-sticky). Bounded by LiveScopeColor.CAP.
  let _scopeRegistry = null;
  // #882 M2 — the legend window (minutes, rows) is the customizer's
  // per-browser liveScope section, validated by LiveScopeColor.SETTINGS.
  function scopeLegendSettings() {
    const cfg = window.SITE_CONFIG && window.SITE_CONFIG.liveScope;
    return window.LiveScopeColor.SETTINGS.resolve(cfg);
  }
  function scopeRegistry() {
    if (!_scopeRegistry) _scopeRegistry = window.LiveScopeColor.createRegistry(scopeLegendSettings());
    return _scopeRegistry;
  }
  // The canvas needs concrete colour strings: the --scope-* variables are
  // resolved once and cached per theme; a customizer change ('theme-changed')
  // drops the cache.
  let _scopePalette = null;
  let _scopePaletteTheme = '';
  function scopePalette() {
    const theme = _liveTheme();
    if (!_scopePalette || _scopePaletteTheme !== theme) {
      const cs = getComputedStyle(document.documentElement);
      _scopePalette = window.LiveScopeColor.readPalette(function(v) { return cs.getPropertyValue(v); });
      _scopePaletteTheme = theme;
    }
    return _scopePalette;
  }
  function invalidateScopePalette() { _scopePalette = null; }
  // A customizer change ('theme-changed'): new colours for the next lines
  // (drawn lines keep theirs), the legend redrawn with the window re-read
  // (its swatches are var(--scope-*), so they follow at once).
  function onScopeThemeChanged() {
    invalidateScopePalette();
    _scopeLegendSig = '';
    renderScopeLegend();
  }
  let _scopeThemeListening = false;
  // Scope colour of one transmission, or null when "Color by scope" is off.
  // touch: register the scope in the legend (live packets only; a VCR
  // replay only reads, its timestamps are not "now"). O(1) per packet.
  function scopeColorFor(pkt, touch) {
    const S = window.LiveScopeColor;
    if (!S || !pkt) return null;
    const cls = S.classify(pkt.route_type, pkt.scope_name);
    let slot = S.OTHER;
    if (cls.kind === 'named') {
      if (touch) { slot = scopeRegistry().touch(cls.name, Date.now()); scheduleScopeLegend(); }
      else slot = scopeRegistry().slotOf(cls.name);
    }
    if (!colorByScope) return null;
    return scopePalette()[S.paletteVar(cls, slot)];
  }
  // "Scoped only": hide route 1/2 (and route-less) packets; an unknown scope
  // (route 0/3 without a resolved name) still counts as scoped.
  function isScopedHidden(pkt) {
    return scopedOnly && !!window.LiveScopeColor && !window.LiveScopeColor.isScoped(pkt && pkt.route_type);
  }
  // Feed-item stripe: scope colour in scope mode, else the hash colour.
  function feedStripeColor(pkt, hash) {
    if (colorByScope && window.LiveScopeColor) return scopeColorFor(pkt, false);
    if (colorByHash && hash && window.HashColor) return HashColor.hashToHsl(hash, _liveTheme());
    return null;
  }

  // Legend section "SCOPES (last N min)": re-rendered at most once a second
  // while packets arrive, on the shared 60 s tick (expiry) and on a toggle,
  // and only touches the DOM when its rows changed. Names are untrusted
  // (node/config strings), so rows are built with textContent.
  let _scopeLegendTimer = null;
  let _scopeLegendSig = '';
  function scheduleScopeLegend() {
    if (!colorByScope || _scopeLegendTimer) return;
    _scopeLegendTimer = setTimeout(function() { _scopeLegendTimer = null; renderScopeLegend(); }, 1000);
  }
  function scopeLegendRow(cssVar, label, cls) {
    const li = document.createElement('li');
    if (cls) li.className = cls;
    if (cssVar) {
      const sw = document.createElement('span');
      sw.className = 'live-scope-swatch';
      sw.setAttribute('aria-hidden', 'true');
      sw.style.background = 'var(' + cssVar + ')';
      li.appendChild(sw);
    }
    const name = document.createElement('span');
    name.className = 'live-scope-name';
    name.textContent = label;
    li.appendChild(name);
    return li;
  }
  function renderScopeLegend() {
    const S = window.LiveScopeColor;
    const sec = document.getElementById('scopeLegendSection');
    const list = document.getElementById('scopeLegendList');
    const menu = document.getElementById('scopeLegendMenu');
    const menuList = document.getElementById('scopeLegendMenuList');
    if (!S || !sec || !list) return;
    // The window follows the customizer even when its 'theme-changed' came
    // before this page listened (boot order): re-read on every render
    // (<= 1/s, two keys). The registry's touch() uses it from then on.
    scopeRegistry().configure(scopeLegendSettings());
    sec.hidden = !colorByScope;
    if (menu) menu.hidden = !colorByScope;
    if (!colorByScope) { _scopeLegendSig = ''; return; }
    const L = scopeRegistry().legend(Date.now());
    const sig = L.sig + '|' + scopedOnly + '|' + L.windowMinutes;
    if (sig === _scopeLegendSig) return;
    _scopeLegendSig = sig;
    const title = 'SCOPES (last ' + L.windowMinutes + ' min)';
    [sec, menu].forEach(function(box) {
      const h = box && box.querySelector('.legend-title');
      if (h) h.textContent = title;
    });
    const frag = document.createDocumentFragment();
    if (!L.rows.length) frag.appendChild(scopeLegendRow(null, 'No named scopes yet', 'live-scope-empty'));
    for (const r of L.rows) frag.appendChild(scopeLegendRow(S.paletteVar({ kind: 'named' }, r.slot), r.name));
    if (L.more > 0) frag.appendChild(scopeLegendRow(null, '+' + L.more + ' more', 'live-scope-more'));
    frag.appendChild(scopeLegendRow('--scope-unknown', 'Unknown scope (T?)'));
    if (!scopedOnly) frag.appendChild(scopeLegendRow('--scope-none', 'No scope'));
    if (menuList) menuList.replaceChildren(frag.cloneNode(true));
    list.replaceChildren(frag);
  }
  // Hash colouring is inert while scope colouring is on: say so on the
  // checkbox instead of silently ignoring it.
  function syncScopeControls() {
    const hashEl = document.getElementById('liveColorHashToggle');
    if (hashEl) {
      hashEl.disabled = colorByScope;
      hashEl.setAttribute('aria-describedby', colorByScope ? 'colorHashDesc colorHashScopeNote' : 'colorHashDesc');
      const lbl = hashEl.closest('label');
      if (lbl) lbl.title = colorByScope ? 'Color by scope is on and takes precedence' : '';
    }
    renderScopeLegend();
  }
  // A valid ?color= / ?scoped= wins over the saved value and is saved
  // (same rule as ?heard=, #660).
  function resolveScopeParams() {
    const S = window.LiveScopeColor;
    if (!S) {
      ['liveColorScopeToggle', 'liveScopedOnlyToggle'].forEach(function(id) {
        const el = document.getElementById(id);
        const lbl = el && el.closest('label');
        if (lbl) lbl.style.display = 'none';
      });
      return;
    }
    const params = getHashParams ? getHashParams() : new URLSearchParams();
    const m = S.resolveColorMode(params.get(S.COLOR_PARAM), { scope: colorByScope, hash: colorByHash });
    if (m.fromHash) {
      colorByScope = m.scope;
      colorByHash = m.hash;
      try {
        localStorage.setItem(S.STORAGE_KEY, colorByScope);
        localStorage.setItem('meshcore-color-packets-by-hash', colorByHash);
      } catch (_) { /* quota */ }
    }
    const so = S.resolveScopedOnly(params.get(S.SCOPED_PARAM), scopedOnly);
    if (so.fromHash) {
      scopedOnly = so.on;
      try { localStorage.setItem(S.SCOPED_STORAGE_KEY, scopedOnly); } catch (_) { /* quota */ }
    }
  }
  let nodeFilterKeys = (localStorage.getItem('live-node-filter') || '').split(',').map(s => s.trim()).filter(Boolean);
  let nodeFilterTotal = 0;
  let nodeFilterShown = 0;
  // #1232 "My packets": the mounted OwnPacketsPicker (the chosen node, the
  // possible-DM option and the name index, rebuilt per loadNodes), or null.
  let minePicker = null;
  // Region filter (#1045): observer_id → IATA code, populated from /api/observers
  let observerIataMap = {};
  let regionFilterChangeHandler = null;
  // #531: AreaFilter subscriptions, removed in destroy() like the region one.
  let areaNodesChangeHandler = null;
  let areaOutlineChangeHandler = null;
  // #1055 M2: the DAGI control's listener, the selected Danish area's
  // outline (DagiOutline), and the Area/DAGI member sets the feed is checked
  // against (ScopeMemberFilter.createScopes, made on the first selection).
  let dagiChangeHandler = null;
  let dagiOutline = null;
  let memberScopes = null;
  // #1055 M2 review F1: a member set that failed to load is asked for again
  // on a backoff (2 s doubling to 60 s, one timer at a time) until it loads.
  const MEMBER_RETRY_MIN_MS = 2000;
  const MEMBER_RETRY_MAX_MS = 60000;
  let memberRetryTimer = null;
  let memberRetryDelay = 0;
  // The selection the backoff belongs to: a new one starts at 2 s (N5).
  let memberSelectionKey = null;
  let liveNoticeGeneration = 0;
  let areaOutlinePending = false; // an Area outline is loading: it wins the slot
  // #1055 M3: the rule the Area/DAGI member sets apply to the feed: 'from'
  // (the Packets rule) or 'touches'. Read from the hash's areaRule= on each
  // mount (kiosk: Touches unless it says from); the selector switches it.
  let areaRule = 'from';

  /**
   * Returns true if the packet group matches the selected regions.
   * - selected null/empty → no filter active, always true.
   * - Match if ANY observation's observer maps to an IATA in selected (case-insensitive).
   * Pure helper exposed for unit tests.
   */
  function packetMatchesRegion(packets, obsMap, selected) {
    if (!selected || !selected.length) return true;
    if (!packets || !packets.length) return false;
    const sel = selected.map(function(s) { return String(s).toUpperCase(); });
    for (var i = 0; i < packets.length; i++) {
      var oid = packets[i] && packets[i].observer_id;
      if (oid == null) continue;
      var iata = obsMap && obsMap[oid];
      if (!iata) continue;
      if (sel.indexOf(String(iata).toUpperCase()) !== -1) return true;
    }
    return false;
  }
  function setObserverIataMap(m) { observerIataMap = m || {}; }

  // #1055 M2: what the Area and DAGI filters select now. dagi is the checked
  // query only ('' until /api/config/dagi knows the code), as on Packets.
  // loading: a set is not loaded yet (or failed and waits for a retry), so
  // the feed shows nothing (F1). areaEmpty: the Area has no member and
  // filters nothing (F3).
  function liveScopeSelection() {
    return {
      area: !!AreaFilter.getAreaParam(),
      dagi: !!(window.DagiFilter && DagiFilter.queryString()),
      loading: !liveMemberScopesReady(),
      areaEmpty: !!memberScopes && memberScopes.areaEmpty(),
      rule: areaRule,
    };
  }

  function liveMemberScopesReady() {
    return !memberScopes || (memberScopes.areaReady() && memberScopes.dagiReady());
  }

  // #1055 M2 (owner decision 1): Area and DAGI filter the Live feed by the
  // Packets rule (the ADVERT sender is a member), so the feed says so, as
  // Packets does; with DAGI it adds the count of nodes no area can hold.
  // #1055 owner report: the panel shows that in one line (the rule, the
  // count); the Packets wording is the line's title and opens under "why?".
  function renderLiveScopeNotice() {
    const el = document.getElementById('liveScopeNotice');
    if (!el) return;
    const sel = liveScopeSelection();
    const text = ScopeMemberFilter.advertsOnlyNotice(sel);
    const rule = ScopeMemberFilter.advertsOnlyShort(sel);
    const gen = ++liveNoticeGeneration;
    const setText = function (id, t) {
      const part = document.getElementById(id);
      if (part && part.textContent !== t) part.textContent = t;
    };
    const show = function (why, count) {
      setText('liveScopeRule', rule);
      setText('liveScopeCount', count);
      setText('liveScopeWhy', why);
      const line = document.getElementById('liveScopeLine');
      if (line && line.title !== why) line.title = why;
      el.hidden = !why;
      // A cleared filter closes the explanation, so the next pick shows the
      // one line again (#1092 review F5).
      if (!why) setLiveScopeWhyOpen(false);
    };
    show(text, '');
    renderAreaRule(sel.area || sel.dagi);
    renderMemberLoading(sel.loading && text ? text : '');
    if (!sel.dagi) return;
    DagiFilter.hiddenCount().then(function (n) {
      if (gen !== liveNoticeGeneration) return;
      const hidden = DagiFilter.hiddenNotice(n);
      show(hidden ? text + ' ' + hidden : text, DagiFilter.hiddenShort(n));
    });
  }

  // #1055 M2 review N2: the notice sits in the controls panel, collapsed
  // most of the time, and the feed is hidden on phones. While a member set
  // loads, a chip under the header bar (absolute, so nothing moves) and the
  // feed's empty placeholder say so; the chip hides while the panel's own
  // notice is open (CSS).
  const FEED_EMPTY_TEXT = 'Waiting for packets…';
  const FEED_LOADING_TEXT = 'Loading the area\u2019s member nodes…';
  let memberLoadingText = '';
  function renderMemberLoading(text) {
    memberLoadingText = text;
    const chip = document.getElementById('liveMemberLoading');
    if (chip) {
      if (chip.textContent !== text) chip.textContent = text;
      chip.hidden = !text;
    }
    const ph = document.querySelector('#liveFeed .live-feed-empty');
    if (ph) ph.textContent = feedEmptyText();
    syncKioskLoading();
  }
  function feedEmptyText() { return memberLoadingText ? FEED_LOADING_TEXT : FEED_EMPTY_TEXT; }
  // #1327 review F4: kiosk hides the header and the chip with it, so the
  // kiosk shows the short text in a pill of its own (role="status").
  function syncKioskLoading() { if (kiosk) kiosk.setLoading(memberLoadingText ? FEED_LOADING_TEXT : ''); }

  // "why?" opens and closes the notice's explanation (a button, so Enter and
  // Space work too); the line's title carries the same text on hover.
  function setLiveScopeWhyOpen(open) {
    const btn = document.getElementById('liveScopeWhyBtn');
    const why = document.getElementById('liveScopeWhy');
    if (!btn || !why) return;
    const expanded = open ? 'true' : 'false';
    if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded);
    why.hidden = !open;
  }
  function wireLiveScopeWhy() {
    const btn = document.getElementById('liveScopeWhyBtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      setLiveScopeWhyOpen(btn.getAttribute('aria-expanded') !== 'true');
    });
  }

  // #1092 review F2: after a pick, the capped panel (a phone) scrolls to the
  // area rule selector and the notice, which sit near the end of the panel
  // and were under its fold. The fit tracker keeps them in view until the
  // panel is touched, scrolled or typed in (a DAGI pick closes the panel on
  // a phone, so that includes when the gear opens it again), or until the
  // open panel fits with the pick's rows in (a desktop, #1092 review N2).
  function revealLiveScopeAfterPick() {
    const sel = liveScopeSelection();
    if ((sel.area || sel.dagi) && _controlsRevealScope) _controlsRevealScope();
  }

  // #1055 M3: the selector shows while a filter is on, with the active rule
  // checked. Only the checked radio is a Tab stop (roving tabindex, the
  // radio group pattern; #1087 review N3).
  function renderAreaRule(on) {
    const el = document.getElementById('liveAreaRule');
    if (!el) return;
    el.hidden = !on;
    el.querySelectorAll('[data-rule]').forEach(function (b) {
      const active = b.dataset.rule === areaRule;
      const checked = active ? 'true' : 'false';
      if (b.getAttribute('aria-checked') !== checked) b.setAttribute('aria-checked', checked);
      const tab = active ? '0' : '-1';
      if (b.getAttribute('tabindex') !== tab) b.setAttribute('tabindex', tab);
    });
  }

  // #1055 M3: a switch of rule. The member sets stay (nothing is fetched);
  // the hash carries the rule unless it is the mode's default; the feed is
  // rebuilt from the VCR buffer under the new rule, without a reload.
  function setLiveAreaRule(rule) {
    rule = ScopeMemberFilter.parseAreaRule(rule, kioskOn);
    if (rule === areaRule) return;
    areaRule = rule;
    if (memberScopes) memberScopes.setRule(rule);
    setLiveHashParam(ScopeMemberFilter.AREA_RULE_PARAM, ScopeMemberFilter.areaRuleParam(rule, kioskOn));
    renderLiveScopeNotice();
    rebuildFeedList();
  }

  // The click and key listeners are on the selector itself, so they go with
  // the page. The arrow keys check and focus the next radio, wrapping
  // (#1087 review N3); Space and Enter click the focused one.
  const AREA_RULE_KEYS = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  function wireAreaRule() {
    const el = document.getElementById('liveAreaRule');
    if (!el) return;
    el.addEventListener('click', function (e) {
      const b = e.target && e.target.closest ? e.target.closest('[data-rule]') : null;
      if (b && el.contains(b)) setLiveAreaRule(b.dataset.rule);
    });
    el.addEventListener('keydown', function (e) {
      const step = AREA_RULE_KEYS[e.key];
      if (!step) return;
      const radios = Array.prototype.slice.call(el.querySelectorAll('[data-rule]'));
      const at = radios.indexOf(e.target);
      if (at < 0) return;
      e.preventDefault();
      const next = radios[(at + step + radios.length) % radios.length];
      setLiveAreaRule(next.dataset.rule);
      next.focus();
    });
  }

  // #1055 M2: one member set per selection (none fetched again for the same
  // one), made on the first selection, so Live with no filter keeps no set.
  // A set that failed to load is fetched again by the next call (setScope),
  // which loadNodes, a WS (re)open and the backoff timer make (review F1).
  // Until it loads the feed drops every packet - none is shown unchecked and
  // none is queued - and the notice says it is loading.
  function syncLiveMemberScopes() {
    const area = AreaFilter.getAreaParam();
    const dagi = window.DagiFilter ? DagiFilter.queryString() : '';
    // A new selection does not inherit an old outage's backoff (N5).
    const key = area + '\n' + dagi;
    if (key !== memberSelectionKey) {
      memberSelectionKey = key;
      resetMemberRetry();
    }
    if (!memberScopes) {
      if (!area && !dagi) return Promise.resolve();
      memberScopes = ScopeMemberFilter.createScopes({
        fetchAllNodes: fetchAllNodes,
        keyOf: function (p) { return ScopeMemberFilter.packetSender(p, getParsedDecoded); },
      });
      memberScopes.setRule(areaRule);
    }
    const scopes = memberScopes;
    return Promise.all([scopes.syncArea(area), scopes.syncDagi(dagi)]).then(function () {
      if (scopes !== memberScopes) return; // the page was left
      renderLiveScopeNotice();
      scheduleMemberRetry();
      reseedKioskMoments();
    });
  }

  // One retry timer at most; a loaded set resets the backoff.
  function scheduleMemberRetry() {
    if (liveMemberScopesReady()) {
      resetMemberRetry();
      return;
    }
    if (memberRetryTimer) return;
    memberRetryDelay = memberRetryDelay ? Math.min(memberRetryDelay * 2, MEMBER_RETRY_MAX_MS) : MEMBER_RETRY_MIN_MS;
    memberRetryTimer = liveLater(function () {
      memberRetryTimer = null;
      syncLiveMemberScopes();
    }, memberRetryDelay);
  }

  // No retry pending and the backoff back at its start. The handle is
  // dropped too: a stale one would make scheduleMemberRetry think a retry
  // is still pending and never schedule one (review N3).
  function resetMemberRetry() {
    if (memberRetryTimer) { clearTimeout(memberRetryTimer); liveTimeouts.delete(memberRetryTimer); }
    memberRetryTimer = null;
    memberRetryDelay = 0;
  }

  // A WS (re)open is when the server is back: retry a failed set (F1). One
  // named function, so adding it twice registers it once and destroy()
  // removes it.
  function onLiveMemberWsOpen() { syncLiveMemberScopes(); }

  // Everything the member sets hold, for destroy(): the sets, the retry
  // timer and its handle, the backoff, the selection key, the listener.
  function releaseLiveMemberScopes() {
    memberScopes = null;
    memberSelectionKey = null;
    resetMemberRetry();
    window.removeEventListener('corescope:ws-open', onLiveMemberWsOpen);
    memberLoadingText = '';
  }

  // Area AND DAGI under the active rule (#1055 M3). From: O(1), the first
  // observation names the sender for all. Touches: O(observations x hops)
  // Set lookups, as each observation has its own observer and path.
  // Under Touches a WS observation is judged alone (without Realistic) while
  // rebuildFeedList judges the whole hash group, so a transmission whose
  // Area and DAGI are each touched only by different observations shows
  // after a rebuild but not live (#1087 review N4).
  function passesLiveMemberFilters(packets) {
    return !memberScopes || memberScopes.acceptsGroup(packets);
  }

  // #1055 M2: one selected boundary in the Live map's slot (#740 plan §4.6):
  // the Area outline when an Area has one, else the DAGI outline, shown or
  // hidden by the one "Selected area outline" checkbox. fit: a user's pick,
  // or the mount's first outline when DagiOutline.fitOnLoad says so.
  function refreshLiveBoundary(fit) {
    if (!map) return;
    const on = localStorage.getItem('meshcore-map-selected-area-outline') !== 'false';
    const drawable = DagiOutline.applyBoundary({
      map: map, areaLayer: selectedAreaLayer, areaPending: areaOutlinePending, outline: dagiOutline,
      dagiQuery: dagiOutline && window.DagiFilter ? DagiFilter.polygonQuery() : '', on: on, fit: fit,
      linkArea: linkSlot,
    });
    const label = document.getElementById('liveSelectedAreaLabel');
    const checkbox = document.getElementById('liveSelectedAreaToggle');
    if (label) label.style.display = drawable ? '' : 'none';
    if (checkbox) checkbox.checked = on;
  }

  // #1189 R2 mesh-operator fix: live feed must show the observer's IATA pill
  // alongside the existing observation-count badge so operators on /live can tell SAME-
  // region from CROSS-region reception at a glance (same affordance as the
  // /packets table). Mirrors `obsIataBadge` in public/packets.js — kept as a
  // local helper for now (live.js and packets.js are separate IIFEs with no
  // shared module). TODO: extract `obsIataBadge` into shared packet-helpers.js
  // and have both surfaces import it.
  function obsIataBadgeHtml(pkt) {
    if (!pkt) return '';
    var iata = pkt.observer_iata;
    if (!iata && pkt.observer_id) iata = observerIataMap && observerIataMap[pkt.observer_id];
    if (!iata) return '';
    var esc = (typeof escapeHtml === 'function')
      ? escapeHtml(iata)
      : String(iata).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    return '<span class="badge-iata" style="font-size:10px;margin-left:4px">' + esc + '</span>';
  }

  /**
   * Build observer_id → IATA map from the /api/observers response.
   * The endpoint returns `{ observers: [...], server_time: "..." }`
   * (cmd/server/types.go ObserverListResponse). Defensive: also accepts
   * a bare array in case the API shape ever changes back, and ignores
   * observers without an IATA. Returns a plain object (used as a hash).
   * Exported for tests via window._liveBuildObserverIataMap.
   * Fixes #1136 (regression introduced in #1080 which assumed array shape).
   */
  function buildObserverIataMap(data) {
    var list = null;
    if (Array.isArray(data)) list = data;
    else if (data && Array.isArray(data.observers)) list = data.observers;
    var m = {};
    if (!list) return m;
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (o && o.id != null && o.iata) m[o.id] = o.iata;
    }
    return m;
  }
  // The speed last chosen with the Speed button (#771), read when it is
  // needed: the first load (#1590) and a return visit (#1577) show the last
  // choice.
  function savedVcrSpeed() {
    const saved = parseFloat(localStorage.getItem('live-vcr-speed'));
    return [0.25, 0.5, 1, 2, 4, 8].includes(saved) ? saved : 1;
  }
  let rainOverlay = null; // LiveCanvasOverlay while Rain is on
  const propagationBuffer = new Map(); // hash -> {timer, packets[]}
  function clearPropagationBuffer() {
    for (const entry of propagationBuffer.values()) clearTimeout(entry.timer);
    propagationBuffer.clear();
  }
  // #883 M3: one-shot timeouts that reach this mount's layers or state go
  // through liveLater(), and destroy() clears them, so none fires into a
  // torn-down map or into the next mount (kiosk remounts Live in place).
  // Bounded: each entry leaves the set when it fires.
  const liveTimeouts = new Set();
  function liveLater(fn, ms) {
    const id = setTimeout(() => { liveTimeouts.delete(id); fn(); }, ms);
    liveTimeouts.add(id);
    return id;
  }
  let _onResize = null;
  // #428 — refs for document/window listeners bound in init() that must be
  // removed in destroy(); see their bind sites for why each can't just move
  // to .live-page (teardown/leak notes at each).
  let _onOrientationChange = null;
  let _onTileProviderChanged = null;
  // #883 M3: the #1532 F / Escape handler, bound per mount so it closes over
  // this mount's button (a once-per-page binding kept the first mount's).
  let _fullscreenKeyHandler = null;
  let _onDragManagerResize = null;
  let _feedResizeHandlers = null;
  let _moreMenuDocClickHandler = null;
  let _scopeCoarseHandler = null; // #1565 { mql, fn }: the scope label follows the pointer
  let _timelineScrubHandlers = null;
  // #839 — Live's data-theme MutationObserver, the DragManager's media-query
  // listener and an open feed card's outside-click listener: none of them
  // go with #app's subtree, so destroy() disconnects/removes them.
  let _themeObs = null;
  let _dragMediaHandlers = null;
  let _feedCardDismiss = null;
  let _navCleanup = null;
  let _timelineRefreshInterval = null;
  let _lcdClockInterval = null;
  let _rateCounterInterval = null;
  let _pruneInterval = null;
  let _feedTimestampInterval = null;
  let activeNodeDetailKey = null;
  // #2112: each showNodeDetail() takes a ticket and closing the panel
  // retires them, so only the newest call draws its "Paths Through" list or
  // its error. The panel itself also checks activeNodeDetailKey: a stale
  // call of the same node carries the same answer.
  const _nodeDetailDraws = window.createDrawTickets();

  // === VCR State Machine ===
  const VCR = {
    mode: 'LIVE',        // LIVE | PAUSED | REPLAY
    buffer: [],          // { ts: Date.now(), pkt } — all packets seen
    playhead: -1,        // index in buffer (-1 = live tail)
    missedCount: 0,      // packets arrived while paused
    speed: savedVcrSpeed(), // replay speed (0.25–8x): the last choice, from the first load on (#1590)
    replayTimer: null,
    timelineScope: 3600000, // 1h default ms
    timelineTimestamps: [], // historical timestamps from DB for sparkline
    timelineFetchedScope: 0, // last fetched scope to avoid redundant fetches
    replayGen: 0,            // generation counter — incremented on each replay/rewind to discard stale async results
    pager: null,             // #1502 — the server pages of the current replay (live-replay-pages.js)
    replayClock: null,       // #1502 — latest time the replay has played; never runs back
  };
  // #1599 — drop live WS packets during a manual replay handoff without
  // entering VCR PAUSED (which freezes the canvas engine and kills the very
  // animation we want to play). The handoff sets this true, then clears it
  // after the replay window has elapsed.
  let suppressLive = false;
  // #880 — "Follow a packet". One follow at a time; every timer, frame,
  // listener and layer it owns hangs off followState and is released by
  // stopFollow(), which destroy() calls. While it is set, live packets are
  // buffered but not animated (the suppressLive path in bufferPacket).
  let followState = null;
  // The mode the moments and kiosk controllers see: a follow counts as one.
  function liveMode() { return followState ? 'FOLLOW' : VCR.mode; }
  let followArmed = false;
  let observerRoster = {};
  let _observerRosterPromise = null;
  let _followSkewPromise = null;
  let _followToastTimer = null;
  // Folds the controls panel (set by wireLiveCollapseToggles; null off Live).
  let collapseLiveControls = null;

  // ROLE_COLORS loaded from shared roles.js (includes 'unknown')

  const TYPE_COLORS = window.TYPE_COLORS || {
    ADVERT: '#22c55e', GRP_TXT: '#3b82f6', TXT_MSG: '#f59e0b', ACK: '#6b7280',
    REQ: '#a855f7', RESPONSE: '#06b6d4', TRACE: '#ec4899', PATH: '#14b8a6',
    ANON_REQ: '#f43f5e', GRP_DATA: '#8b5cf6', MULTIPART: '#0d9488',
    CONTROL: '#b45309', RAW_CUSTOM: '#c026d3'
  };

  // #1804 r1 item 7 (adv3): legend builder extracted from the live-overlay
  // template IIFE so it is testable in isolation. See
  // test-live-legend-helper.js. Emits one <li data-enum="<ENUM>">…</li>
  // per entry in ORDER, each row formatted as `SHORT — LONG`.
  //
  // #1804 r1 item 9 (adv6): inline fallback dropped. The top-of-file
  // guard already crashed if PayloadLabels was missing, so by the time
  // we reach here the canonical map is guaranteed to be there.
  function buildLegendHtml(PL) {
    var src = (PL && PL.api) ? PL.api : PL;
    var enums = (PL && PL.enums) ? PL.enums : PL;
    var order = src.ORDER;
    return order.map(function (k) {
      var e = enums[k];
      if (!e) return '';
      var color = TYPE_COLORS[k] || '#888';
      var label = e.short + ' \u2014 ' + e.long;
      return '<li data-enum="' + k + '"><span class="live-dot" style="background:' + color + '" aria-hidden="true"></span> ' + label + '</li>';
    }).join('');
  }
  // Expose for tests + downstream consumers. The unit test reads this
  // via vm; in-page consumers can pull it off window for debugging.
  if (typeof window !== 'undefined') { window.buildLegendHtml = buildLegendHtml; }

  const PAYLOAD_ICONS = {
    ADVERT: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>', GRP_TXT: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chat-circle"/></svg>', TXT_MSG: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-envelope"/></svg>', ACK: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check"/></svg>',
    REQ: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg>', RESPONSE: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-envelope"/></svg>', TRACE: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg>', PATH: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg>'
  };

  /* ---- Panel Corner Positioning (#608 M0) ---- */
  var PANEL_DEFAULTS = { liveFeed: 'bl', liveLegend: 'br', liveNodeDetail: 'tr', liveMoments: 'bc' };
  var CORNER_CYCLE = ['tl', 'tr', 'br', 'bl'];
  var CORNER_ARROWS = { tl: '↘', tr: '↙', bl: '↗', br: '↖', bc: '↑' };
  var CORNER_LABELS = { tl: 'top-left', tr: 'top-right', bl: 'bottom-left', br: 'bottom-right', bc: 'bottom-center' };
  var PANEL_NAMES = { liveFeed: 'Feed', liveLegend: 'Legend', liveNodeDetail: 'Node detail', liveMoments: 'Moments' };
  // #958: the Moments window (live-moments.js) is a panel too. Its default
  // is its own bottom-centre anchor, 'bc', and its button cycles that and
  // the four corners. It never takes a corner from the panels: at its
  // anchor it sits below them, and once moved it shares their level
  // (live.css). It moves only where a panel can be dragged (DRAG_MQ) and
  // never in kiosk; elsewhere it keeps its anchor.
  var MOMENTS_PANEL = 'liveMoments';
  var MOMENTS_CYCLE = ['bc', 'tl', 'tr', 'br', 'bl'];
  var DRAG_MQ = '(pointer: fine) and (min-width: 768px)';

  function dragAllowed() {
    try { return !!(window.matchMedia && window.matchMedia(DRAG_MQ).matches); } catch (_) { return false; }
  }

  function getPanelPositions() {
    var pos = {};
    for (var id in PANEL_DEFAULTS) {
      try { pos[id] = localStorage.getItem('panel-corner-' + id) || PANEL_DEFAULTS[id]; }
      catch (_) { pos[id] = PANEL_DEFAULTS[id]; }
    }
    return pos;
  }

  function nextAvailableCorner(panelId, desired, allPositions) {
    var idx = CORNER_CYCLE.indexOf(desired);
    for (var i = 0; i < 4; i++) {
      var candidate = CORNER_CYCLE[(idx + i) % 4];
      var occupied = false;
      for (var otherId in allPositions) {
        if (otherId === MOMENTS_PANEL) continue;
        if (otherId !== panelId && allPositions[otherId] === candidate) { occupied = true; break; }
      }
      if (!occupied) return candidate;
    }
    return desired; // all occupied (impossible with 3 panels, 4 corners)
  }

  function applyPanelPosition(id, corner) {
    var el = document.getElementById(id);
    if (!el) return;
    if (id === MOMENTS_PANEL && !dragAllowed()) { el.removeAttribute('data-position'); return; }
    el.setAttribute('data-position', corner);
    var btn = el.querySelector('.panel-corner-btn');
    if (btn) {
      btn.textContent = CORNER_ARROWS[corner];
      btn.setAttribute('aria-label',
        'Move ' + (PANEL_NAMES[id] || 'panel') + ' to next corner (currently ' + CORNER_LABELS[corner] + ')');
    }
  }

  function initPanelPositions() {
    var positions = getPanelPositions();
    for (var id in positions) {
      applyPanelPosition(id, positions[id]);
    }
    // Wire up click handlers on corner buttons. One shared handler, so the
    // re-run from the drag media gate does not bind a second one.
    var btns = document.querySelectorAll('.panel-corner-btn[data-panel]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', onCornerBtnClick);
    }
  }

  function onCornerBtnClick(e) {
    e.stopPropagation();
    onCornerClick(this.getAttribute('data-panel'));
  }

  function onCornerClick(panelId) {
    var positions = getPanelPositions();
    var current = positions[panelId];
    var next;
    if (panelId === MOMENTS_PANEL) {
      next = MOMENTS_CYCLE[(MOMENTS_CYCLE.indexOf(current) + 1) % MOMENTS_CYCLE.length];
    } else {
      var nextIdx = (CORNER_CYCLE.indexOf(current) + 1) % 4;
      next = nextAvailableCorner(panelId, CORNER_CYCLE[nextIdx], positions);
    }
    try { localStorage.setItem('panel-corner-' + panelId, next); } catch (_) { /* quota */ }
    // #1567: corner button must clear any prior free-form drag state, or
    // the inline top/left from drag-manager.js wins the cascade over the
    // corner anchors and the panel silently no-ops on click.
    // #1568 round-1 MAJOR 2: shared cleaner — keeps Escape revert,
    // responsive gate, corner-click, and reset paths in sync.
    if (window.DragManager && DragManager.clearPanel) {
      DragManager.clearPanel(document.getElementById(panelId), panelId);
    }
    applyPanelPosition(panelId, next);
    // Announce for screen readers
    var announce = document.getElementById('panelPositionAnnounce');
    if (announce) announce.textContent = (PANEL_NAMES[panelId] || 'Panel') + ' moved to ' + CORNER_LABELS[next];
  }

  function resetPanelPositions() {
    for (var id in PANEL_DEFAULTS) {
      try { localStorage.removeItem('panel-corner-' + id); } catch (_) { /* ignore */ }
      // #1568 round-1 MAJOR 1: clear drag state before applying defaults,
      // otherwise a dragged panel's inline coords win the cascade.
      if (window.DragManager && DragManager.clearPanel) {
        DragManager.clearPanel(document.getElementById(id), id);
      }
      applyPanelPosition(id, PANEL_DEFAULTS[id]);
    }
  }

  // #958: makes a new Moments window (its DOM from live-moments.js with
  // panelId) a panel: its corner, its button, the DragManager and, where it
  // can be dragged, its saved drag. Returns the release for stopMoments(),
  // or null in kiosk, where the window stays exactly as it was.
  function attachMomentsPanel(el, mgr, kiosk) {
    if (!el || kiosk) return null;
    applyPanelPosition(MOMENTS_PANEL, getPanelPositions()[MOMENTS_PANEL]);
    var btn = el.querySelector('.panel-corner-btn');
    if (btn) btn.addEventListener('click', onCornerBtnClick);
    if (!mgr) return null;
    mgr.register(el);
    if (dragAllowed()) mgr.restorePositions([el]);
    return function () { mgr.unregister(el); };
  }

  // Export for testing
  if (typeof window !== 'undefined') {
    window._panelCorner = {
      PANEL_DEFAULTS: PANEL_DEFAULTS, CORNER_CYCLE: CORNER_CYCLE,
      getPanelPositions: getPanelPositions, nextAvailableCorner: nextAvailableCorner,
      applyPanelPosition: applyPanelPosition, onCornerClick: onCornerClick,
      resetPanelPositions: resetPanelPositions, attachMomentsPanel: attachMomentsPanel
    };
  }

  function formatLiveTimestampHtml(isoLike) {
    if (typeof formatTimestampWithTooltip !== 'function' || typeof getTimestampMode !== 'function') {
      return escapeHtml(typeof timeAgo === 'function' ? timeAgo(isoLike) : '—');
    }
    const d = isoLike ? new Date(isoLike) : null;
    const iso = d && isFinite(d.getTime()) ? d.toISOString() : null;
    const f = formatTimestampWithTooltip(iso, getTimestampMode());
    const warn = f.isFuture
      ? ' <span class="timestamp-future-icon" title="Timestamp is in the future — node clock may be skewed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span>'
      : '';
    return `<span class="timestamp-text" title="${escapeHtml(f.tooltip)}">${escapeHtml(f.text)}</span>${warn}`;
  }

  // #1160: tell the map its container changed size. Every refit keeps the
  // centre (pan:true), the same as Leaflet's own trackResize does for width
  // changes. Leaflet still fires a moveend; _fittingMap tells the
  // live-map-view saver that this move is not the viewer's.
  //
  // pan:false (keep the top-left corner) moved the centre by half the
  // height change without saving it: the map is created in the 668 px CSS
  // box and refitted to the 720 px JS one at 1280x720, so the restored
  // view was shown 26 px south and the viewer's first pan saved that,
  // drifting 26 px on every visit; and a height-only window resize while
  // on Live left the saved view 60 px (half of 120 px) behind the shown
  // one. trackResize's debounced moveend of a width change is not saved
  // either: a resize alone moves nobody's map (trackViewMoves, #2038). A
  // 0x0 box (hidden by CSS) is skipped:
  // leaflet.heat cannot draw a 0-wide canvas, and the observer refits
  // when the box returns.
  let _fittingMap = false;
  function fitMapToContainer() {
    if (!map) return;
    const el = map.getContainer();
    if (!el.clientWidth || !el.clientHeight) return;
    _fittingMap = true;
    try { map.invalidateSize({ animate: false, pan: true }); } finally { _fittingMap = false; }
  }
  // #1160: _onResize refits in the task that writes the height, but under
  // prefers-reduced-motion the global `transition-duration: 0.01ms` rule
  // turns that write into a transition, so the map still read the old
  // height and kept it (668 px in a 720 px box: no tiles in the bottom
  // strip). Nothing else tells the map when CSS alone (kiosk, fullscreen,
  // the pill row) changes its box. A ResizeObserver sees every final size;
  // it reports at most once per frame, after layout, so a burst of sizes
  // costs one refit. destroy() disconnects it.
  let _mapResizeObs = null;
  function observeMapContainer() {
    if (_mapResizeObs) { _mapResizeObs.disconnect(); _mapResizeObs = null; }
    if (!map || typeof ResizeObserver !== 'function') return;
    _mapResizeObs = new ResizeObserver(fitMapToContainer);
    _mapResizeObs.observe(map.getContainer());
  }

  function initResizeHandler() {
    let resizeTimer = null;
    _onResize = function() {
      // #1160: armed through liveLater(), so destroy() clears it: a pending
      // one fired after teardown and left Live's height on the next page's
      // #app (and wrote the next mount's page before its map existed).
      if (resizeTimer) { clearTimeout(resizeTimer); liveTimeouts.delete(resizeTimer); }
      resizeTimer = liveLater(() => {
        // Set live-page height from JS — most reliable across all mobile browsers
        const page = document.querySelector('.live-page');
        const appEl = document.getElementById('app');
        // #1267: the CSS rule for .live-page subtracts --bottom-nav-reserve
        // (0px desktop, 56px+safe-area at ≤768px) so the fixed .bottom-nav
        // (z-index 1200) does not occlude the VCR bar (position:absolute;
        // bottom:0; z-index 1000). Mirror that subtraction here — otherwise
        // this JS override clobbers the CSS height with raw window.innerHeight
        // and the VCR bar slides under the bottom-nav (issue #1267).
        // Prefer the bottom-nav's measured rendered height so we also cover
        // the 1px top border and any visual chrome the --bottom-nav-reserve
        // token doesn't account for; fall back to the token-resolved value.
        const reserve = (() => {
          const bn = document.querySelector('.bottom-nav');
          if (bn) {
            const cs = getComputedStyle(bn);
            if (cs.display !== 'none') {
              const r = bn.getBoundingClientRect().height;
              if (r > 0) return r;
            }
          }
          const probe = document.createElement('div');
          probe.style.cssText = 'position:absolute;visibility:hidden;height:var(--bottom-nav-reserve,0px);pointer-events:none;';
          (document.body || document.documentElement).appendChild(probe);
          const px = probe.getBoundingClientRect().height || 0;
          probe.remove();
          return px;
        })();
        // #894: the stale-source pill row (in flow above the page) too.
        const pills = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--warmup-pills-h')) || 0;
        const h = Math.max(0, window.innerHeight - reserve - pills);
        if (page) page.style.height = h + 'px';
        if (appEl) appEl.style.height = h + 'px';
        fitMapToContainer();
      }, 50);
    };
    // Run immediately to set correct initial height
    _onResize();
    window.addEventListener('resize', _onResize);
    // #428 — this anonymous arrow was never the same reference destroy()
    // removed (it removed _onResize under the 'orientationchange' event
    // name, which never matched anything bound here): a ref-mismatch leak.
    // Store it so destroy() removes the actual listener.
    _onOrientationChange = () => {
      // Orientation change is async — viewport dimensions settle late
      [50, 200, 500, 1000, 2000].forEach(ms => liveLater(_onResize, ms));
    };
    window.addEventListener('orientationchange', _onOrientationChange);
    window.addEventListener('warmup-pills-resize', _onResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', _onResize);
    }
  }

  // === VCR Controls ===

  // #1206: publish the VCR bar's measured height as --vcr-bar-height on the
  // .live-page root so bottom-pinned overlays (feed, legend, corner panels)
  // can reserve the right amount of space and never get occluded by the bar.
  // Cleanup state is captured in module-scoped _vcrHeightCleanup so destroy()
  // can disconnect the ResizeObserver + remove the resize/visualViewport
  // listeners on SPA page navigation (otherwise re-mounts of /live would
  // accumulate observers forever — same leak class as #1180).
  var _vcrHeightCleanup = null;
  // The tracker's publish(), for the fullscreen toggle (null when unmounted).
  var _vcrHeightPublish = null;
  function initVCRHeightTracker() {
    // #1206 r1 (adversarial should-fix): guard against double-init —
    // if a prior tracker is still active (re-mount race, dev hot-reload),
    // tear it down BEFORE overwriting _vcrHeightCleanup so the previous
    // ResizeObserver/listeners aren't orphaned.
    if (_vcrHeightCleanup) { try { _vcrHeightCleanup(); } catch (_) {} _vcrHeightCleanup = null; }
    var bar = document.getElementById('vcrBar');
    var page = document.querySelector('.live-page');
    if (!bar || !page) return;
    // #728: the attribution control the tile registry gives Live (the base
    // map's credit, plus each overlay's while it is on) sits right on top of
    // the VCR bar. Its height is published too, as --live-credit-height, so
    // the same overlays clear it and never cover the credit.
    var credit = document.querySelector('#liveMap .leaflet-control-attribution');
    function publish() {
      // A hidden bar (fullscreen, kiosk, any display:none) takes no room,
      // so it publishes 0: a fallback height would float the map credit
      // and the bottom overlays where the bar used to be (#883, #1055).
      var h = bar.getClientRects().length ? Math.ceil(bar.getBoundingClientRect().height) : 0;
      page.style.setProperty('--vcr-bar-height', h + 'px');
      page.style.setProperty('--live-credit-height', (credit ? Math.ceil(credit.getBoundingClientRect().height) : 0) + 'px');
      // #1568 round-2: also publish on :root so JS reading
      // getComputedStyle(document.documentElement).getPropertyValue(
      // '--vcr-bar-height') sees the measured value (E2E assertions,
      // future global consumers). CSS resolution unchanged — the
      // .live-page-scoped var still wins for live-overlay rules.
      try { document.documentElement.style.setProperty('--vcr-bar-height', h + 'px'); } catch (_) {}
    }
    publish();
    _vcrHeightPublish = publish;
    var ro = null;
    if (typeof ResizeObserver === 'function') {
      try { ro = new ResizeObserver(publish); ro.observe(bar); if (credit) ro.observe(credit); } catch (_) { ro = null; }
    }
    window.addEventListener('resize', publish);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', publish);
    }
    _vcrHeightCleanup = function() {
      if (_vcrHeightPublish === publish) _vcrHeightPublish = null;
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
      window.removeEventListener('resize', publish);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', publish);
      }
    };
  }

  // #667: the expanded controls panel is an overlay inside the
  // `overflow: hidden` .live-page, so a panel taller than the map area could
  // not be scrolled. Publish where #liveControlsBody starts and how much of
  // the viewport bottom is taken (VCR bar, bottom-nav) so CSS can cap the
  // body there, and set `.is-capped` only while the content does not fit:
  // a panel that fits keeps overflow visible and its dropdown overlays.
  // #875: the legend body is click-through (map, markers and the node-filter
  // list stay reachable under it), so it cannot take the wheel itself. When the
  // content outgrows the capped panel, a narrow rail at its edge takes the
  // scroll and drives the body; the rail is the only part that catches input.
  var _legendScrollCleanup = null;
  function initLegendScrollRail() {
    if (_legendScrollCleanup) { try { _legendScrollCleanup(); } catch (_) {} _legendScrollCleanup = null; }
    var legend = document.getElementById('liveLegend');
    if (!legend) return;
    var body = legend.querySelector('.panel-content');
    var rail = legend.querySelector('.legend-scroll-rail');
    var spacer = rail && rail.firstElementChild;
    if (!body || !rail || !spacer) return;
    function fit() {
      var over = body.scrollHeight > body.clientHeight + 1;
      legend.classList.toggle('is-scrollable', over);
      if (over) spacer.style.height = body.scrollHeight + 'px';
    }
    function railToBody() { if (body.scrollTop !== rail.scrollTop) body.scrollTop = rail.scrollTop; }
    function bodyToRail() { if (rail.scrollTop !== body.scrollTop) rail.scrollTop = body.scrollTop; }
    rail.addEventListener('scroll', railToBody);
    body.addEventListener('scroll', bodyToRail);
    var ro = null;
    if (typeof ResizeObserver === 'function') {
      try { ro = new ResizeObserver(fit); ro.observe(body); [].slice.call(body.children).forEach(function(el) { ro.observe(el); }); } catch (_) { ro = null; }
    }
    window.addEventListener('resize', fit);
    fit();
    _legendScrollCleanup = function() {
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
      window.removeEventListener('resize', fit);
      rail.removeEventListener('scroll', railToBody);
      body.removeEventListener('scroll', bodyToRail);
    };
  }

  // #1055 owner report: the MESH LIVE panel stops short of the map's
  // right-hand button column (zoom, layers, Fullscreen, Settings, Legend; a
  // row in short landscape, #666). Its width is measured here, from the
  // page's right edge to the leftmost shown control, plus the 6px gap the
  // panel kept from the column since #664, and published as --live-map-rail
  // on the page (live.css), so the reserve follows whatever controls are
  // shown. An open layers list is a
  // menu over the map, not the column, and does not count. The panel's
  // bottom edge is published too (--live-panel-bottom), so a legend in a
  // bottom corner stops under the panel instead of growing beneath it.
  var PANEL_RAIL_GAP = 6;
  var _panelReserveCleanup = null;
  function initPanelReserveTracker() {
    if (_panelReserveCleanup) { try { _panelReserveCleanup(); } catch (_) {} _panelReserveCleanup = null; }
    var page = document.querySelector('.live-page');
    var rail = page && page.querySelector('#liveMap .leaflet-top.leaflet-right');
    var header = document.getElementById('liveHeader');
    if (!rail || !header) return;
    var raf = 0;
    function measure() {
      raf = 0;
      var box = page.getBoundingClientRect();
      var reserve = 0;
      for (var c = rail.firstElementChild; c; c = c.nextElementSibling) {
        if (!c.getClientRects().length || c.classList.contains('leaflet-control-layers-expanded')) continue;
        reserve = Math.max(reserve, box.right - c.getBoundingClientRect().left + PANEL_RAIL_GAP);
      }
      page.style.setProperty('--live-map-rail', Math.ceil(reserve) + 'px');
      page.style.setProperty('--live-panel-bottom', Math.ceil(header.getBoundingClientRect().bottom - box.top) + 'px');
    }
    function schedule() { if (!raf) raf = requestAnimationFrame(measure); }
    var ro = null;
    if (typeof ResizeObserver === 'function') {
      try { ro = new ResizeObserver(schedule); ro.observe(rail); ro.observe(header); } catch (_) { ro = null; }
    }
    window.addEventListener('resize', schedule);
    measure();
    _panelReserveCleanup = function() {
      if (raf) cancelAnimationFrame(raf);
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
      window.removeEventListener('resize', schedule);
    };
  }

  // The capped body's least height (#672: 150 px in short landscape) and
  // the least gutter under it (live.css --live-ctrl-gutter).
  var CTRL_BOX_MIN = 150;
  var CTRL_GUTTER_MIN = 12;
  var _controlsFitCleanup = null;
  var _controlsRevealScope = null;
  var _controlsRevealMine = null;
  var SCOPE_REVEAL = ['#liveAreaRule', '#liveScopeNotice .live-scope-notice-head'];
  var _controlsRefit = null;

  // The scrollTop that shows [top, bottom] (viewport px) in a scroll box
  // whose visible part is [boxTop, boxBottom]: scrolled down just enough,
  // or up just enough; a target taller than the box shows its top.
  function scrollTopToShow(scrollTop, boxTop, boxBottom, top, bottom) {
    var below = bottom - boxBottom;
    if (below > 0) return scrollTop + Math.min(below, top - boxTop);
    if (top < boxTop) return scrollTop - (boxTop - top);
    return scrollTop;
  }
  function initControlsFitTracker() {
    if (_controlsFitCleanup) { try { _controlsFitCleanup(); } catch (_) {} _controlsFitCleanup = null; }
    var root = document.getElementById('liveControls');
    var body = document.getElementById('liveControlsBody');
    var header = document.getElementById('liveHeader');
    var page = document.querySelector('.live-page');
    var bar = document.getElementById('vcrBar');
    if (!root || !body || !page) return;
    function creditEl() { return page.querySelector('#liveMap .leaflet-control-attribution'); }
    var raf = 0;
    var revealArmed = false;
    var revealSelectors = null; // what an armed reveal shows (revealScope)
    function fit() {
      raf = 0;
      if (!root.classList.contains('is-expanded') || !body.getClientRects().length) {
        root.classList.remove('is-capped');
        return; // an armed reveal waits for the panel to open
      }
      var top = body.getBoundingClientRect().top;
      var barH = bar && bar.getClientRects().length ? bar.getBoundingClientRect().height : 0;
      var limit = page.getBoundingClientRect().bottom - barH;
      // #1055: the map credit sits on the VCR bar; on a phone it wraps under
      // the panel's x range, so a capped panel stops above it too, unless
      // that leaves less than #672's minimum scroll box (short landscape):
      // reaching the controls comes first.
      var credit = creditEl();
      if (credit && credit.getClientRects().length && header) {
        var cr = credit.getBoundingClientRect(), hr = header.getBoundingClientRect();
        if (cr.left < hr.right && cr.right > hr.left && cr.top < limit &&
            cr.top - top - CTRL_GUTTER_MIN >= CTRL_BOX_MIN) limit = cr.top;
      }
      var reserve = window.innerHeight - limit;
      page.style.setProperty('--live-ctrl-top', Math.round(top) + 'px');
      page.style.setProperty('--live-ctrl-reserve', Math.max(0, Math.ceil(reserve)) + 'px');
      // Measure under the cap; in-flow children only, so an open dropdown
      // overlay of a fitting panel does not count.
      root.classList.add('is-capped');
      var content = 0;
      for (var c = body.firstElementChild; c; c = c.nextElementSibling) {
        var r = c.getBoundingClientRect();
        if (r.height) content = Math.max(content, r.bottom - top + body.scrollTop);
      }
      if (content <= body.clientHeight + 1) root.classList.remove('is-capped');
      if (!revealArmed) return;
      if (root.classList.contains('is-capped')) revealScope();
      // #1092 review N2: an open panel that fits shows the pick. Once the
      // pick's rows are in (an Area pick's outline toggle comes with its
      // polygon, which refits), a later cap is not the pick's (a resize, a
      // row from live data, the panel opened again later): the reveal ends.
      else if (!areaOutlinePending) revealArmed = false;
    }
    function schedule() { if (!raf) raf = requestAnimationFrame(fit); }
    // The selector and the notice's line (not its open explanation). Rows
    // above them still settle after a pick (an Area pick adds the outline
    // toggle once its polygon loads), so every fit shows them again until
    // the user takes over the panel or it fits with them in (fit).
    function revealScope() {
      var top = Infinity, bottom = -Infinity;
      (revealSelectors || SCOPE_REVEAL).forEach(function(s) {
        var el = body.querySelector(s);
        if (!el || !el.getClientRects().length) return;
        var r = el.getBoundingClientRect();
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
      });
      if (top === Infinity) return;
      var boxTop = body.getBoundingClientRect().top + body.clientTop;
      body.scrollTop = scrollTopToShow(body.scrollTop, boxTop, boxTop + body.clientHeight, top, bottom);
    }
    _controlsRevealScope = function() { revealSelectors = SCOPE_REVEAL; revealArmed = true; schedule(); };
    // #1232: the same for the "My packets" option row and its note, which a
    // pick adds below every control (under a phone panel's fold).
    _controlsRevealMine = function() { revealSelectors = ['#liveMinePossible']; revealArmed = true; schedule(); };
    _controlsRefit = schedule;
    function disarmReveal() { revealArmed = false; }
    var USER_EVENTS = ['pointerdown', 'touchstart', 'wheel', 'keydown'];
    USER_EVENTS.forEach(function(t) { body.addEventListener(t, disarmReveal, { capture: true, passive: true }); });
    // A menu opens below its trigger, which in a capped body can be below the
    // scroll box (43–83px tall in 641–768px landscape). Scroll the body just
    // enough to show the menu, or its top if it is taller than the box.
    // Capture phase, since the area trigger stops propagation; the check runs
    // in the next frame, after the trigger's own handler has opened the menu.
    // The node-filter typeahead opens after an input and a fetch, not on a
    // click, so it announces itself with a 'live-menu-open' event (#671).
    var menuRaf = 0;
    function showOpenedMenu(e) {
      var trigger = e.type === 'click' && e.target.closest && e.target.closest('.region-dropdown-trigger');
      var menu = e.type === 'click' ? trigger && trigger.parentNode.querySelector('.region-dropdown-menu') : e.target;
      if (!menu) return;
      cancelAnimationFrame(menuRaf);
      menuRaf = requestAnimationFrame(function() {
        menuRaf = 0;
        if (menu.hidden || !root.classList.contains('is-capped')) return;
        var m = menu.getBoundingClientRect();
        var boxTop = body.getBoundingClientRect().top + body.clientTop;
        body.scrollTop = scrollTopToShow(body.scrollTop, boxTop, boxTop + body.clientHeight, m.top, m.bottom);
      });
    }
    body.addEventListener('click', showOpenedMenu, true);
    body.addEventListener('live-menu-open', showOpenedMenu);
    // No window resize/visualViewport listeners: everything fit() reads
    // follows an observed box (.live-page is sized from the viewport height,
    // the header from its width), and a visual-only change (keyboard, pinch
    // zoom) changes none of it.
    var ro = null;
    if (typeof ResizeObserver === 'function') {
      try {
        ro = new ResizeObserver(schedule);
        [header, page, bar, creditEl()].concat([].slice.call(body.children)).forEach(function(el) { if (el) ro.observe(el); });
      } catch (_) { ro = null; }
    }
    schedule();
    _controlsFitCleanup = function() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (menuRaf) { cancelAnimationFrame(menuRaf); menuRaf = 0; }
      if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
      body.removeEventListener('click', showOpenedMenu, true);
      body.removeEventListener('live-menu-open', showOpenedMenu);
      USER_EVENTS.forEach(function(t) { body.removeEventListener(t, disarmReveal, { capture: true, passive: true }); });
      root.classList.remove('is-capped');
      _controlsRevealScope = null;
      _controlsRevealMine = null;
      _controlsRefit = null;
    };
  }

  function vcrSetMode(mode) {
    const wasLive = VCR.mode === 'LIVE';
    VCR.mode = mode;
    if (wasLive !== (mode === 'LIVE')) applyHeardFilter();
    if (mode !== 'LIVE' && !VCR.frozenNow) VCR.frozenNow = Date.now();
    if (mode === 'LIVE') VCR.frozenNow = null;
    if (moments) moments.onModeChange();
    if (kiosk) kiosk.onModeChange();
    // #880 — "Follow next" picks a live packet; a replay must not feed it.
    if (mode !== 'LIVE' && followArmed) setFollowArmed(false);
    updateVCRUI();
  }

  function vcrPause() {
    if (VCR.mode === 'PAUSED') return;
    stopReplay();
    VCR.missedCount = 0;
    vcrSetMode('PAUSED');
  }

  function vcrResumeLive() {
    stopReplay();
    VCR.replayGen++; // invalidate any in-flight async chunk processing
    VCR.pager = null;
    VCR.replayClock = null;
    replayWaiting = false;
    setReplayPageStatus(null);
    VCR.playhead = -1;
    VCR.speed = 1;
    VCR.missedCount = 0;
    VCR.scrubEnd = null;
    VCR.dragPct = null;
    VCR.scrubTs = null;
    vcrSetMode('LIVE');
    // Reload all nodes (no time filter)
    clearNodeMarkers();
    loadNodes();
    const prompt = document.getElementById('vcrPrompt');
    if (prompt) prompt.classList.add('hidden');
  }

  function vcrTogglePause() {
    if (VCR.mode === 'PAUSED') vcrUnpause();
    else vcrPause();
  }

  // #1518 — Play goes on with a paused replay; LIVE is its own button.
  function vcrUnpause() {
    if (VCR.mode !== 'PAUSED') return;
    if (VCR.scrubTs != null) {
      vcrReplayFromTs(VCR.scrubTs);
    } else if (!(replayCtl && replayCtl.resume())) {
      vcrResumeLive();
    }
  }

  function vcrReplayFromTs(targetTs) {
    const fetchFrom = new Date(targetTs).toISOString();
    stopReplay();
    VCR.replayGen++;
    var gen = VCR.replayGen;
    vcrSetMode('REPLAY');

    // Refresh map nodes to match the replay time. Don't tear every dot down
    // (clearNodeMarkers) — that re-renders the whole node layer and flickers on
    // each scrub. Clear only the transient animation/path layers; loadNodes()
    // reconciles the node set in place (keeps shared dots, removes only nodes
    // absent at the target time, adds genuinely new ones).
    if (animLayer) animLayer.clearLayers();
    if (pathsLayer) pathsLayer.clearLayers();
    loadNodes(targetTs);

    // #1502 — packets from the scrub point forward, in pages that follow
    // the replay: a small first page, the rest while it plays.
    fetchFirstReplayPage(fetchFrom)
      .then(expandToBufferEntriesAsync)
      .then(function(replayEntries) {
        if (gen !== VCR.replayGen) return; // stale async result — user changed mode
        if (replayEntries.length === 0) {
          VCR.pager = null;
          vcrSetMode('PAUSED');
          return;
        }
        VCR.buffer = replayEntries;
        VCR.playhead = 0;
        VCR.scrubEnd = null;
        VCR.scrubTs = null;
        VCR.dragPct = null;
        startReplay();
      })
      .catch(() => { if (gen === VCR.replayGen) vcrResumeLive(); });
  }

  // #1502 — the pager of a new replay from `since` (ISO), owned by VCR.
  // Later pages end at the server's clock when the first page was answered
  // (its HTTP Date), so the replay ends and a slow browser clock loses
  // nothing (live-replay-pages.js).
  function newReplayPager(since) {
    replayAddPage = null; // the last replay's closure takes no more pages
    replayWaiting = false;
    clearReplayFailure();
    VCR.pager = window.LiveReplayPages.createPager({
      since: since,
      fetchJson: function(url) {
        return fetch(url).then(function(r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const date = Date.parse(r.headers.get('Date') || '');
          return r.json().then(function(data) {
            if (data && date > 0) data.serverDateMs = date;
            return data;
          });
        });
      },
    });
    return VCR.pager;
  }

  // #1502 — the replay's page status line (role=status): waiting for a
  // page, trying a failed one again, a page given up while loaded packets
  // still play ('gaveup'), or why the replay stopped. null hides it; a
  // failure stays up for REPLAY_FAILED_SHOW_MS, past the return to LIVE,
  // unless a new replay starts.
  const REPLAY_FAILED_SHOW_MS = 15000;
  const REPLAY_WAITING_TEXT = 'Loading more packets…';
  // #1533 — a first page slower than REPLAY_FIRST_WAIT_MS says it loads
  // (a quicker one shows nothing, so the bar does not jump on every scrub);
  // a page the server marked partial says packets were skipped, once.
  const REPLAY_FIRST_WAIT_MS = 400;
  const REPLAY_FIRST_WAITING_TEXT = 'Loading packets…';
  const REPLAY_PARTIAL_TEXT = 'Some packets of this replay are gone from server memory and were skipped.';
  let replayStatusTimer = null;
  let replayWaiting = false; // the replay has played all it has and waits for a page
  function setReplayPageStatus(kind, text) {
    const el = document.getElementById('vcrPageStatus');
    if (!el) return;
    if (kind === null && el.dataset.kind === 'failed' && replayStatusTimer) return;
    if (replayStatusTimer) { clearTimeout(replayStatusTimer); replayStatusTimer = null; }
    if (!kind) {
      el.hidden = true; el.textContent = ''; delete el.dataset.kind;
      syncPageStatusRoom(el);
      return;
    }
    el.dataset.kind = kind;
    el.textContent = text;
    el.hidden = false;
    syncPageStatusRoom(el);
    if (kind === 'failed') {
      replayStatusTimer = setTimeout(function() {
        replayStatusTimer = null;
        setReplayPageStatus(null);
      }, REPLAY_FAILED_SHOW_MS);
    }
  }
  // The bar makes room for the status strip on its top (live.css), and
  // publishes its new height so the credit and the feed clear it.
  function syncPageStatusRoom(el) {
    const bar = document.getElementById('vcrBar');
    if (!bar) return;
    bar.classList.toggle('vcr-bar--page-status', !el.hidden);
    bar.style.setProperty('--vcr-page-status-h', el.hidden ? '0px' : Math.ceil(el.getBoundingClientRect().height) + 'px');
    if (_vcrHeightPublish) _vcrHeightPublish();
  }
  // Once per pager: a replay already waiting hears it when the page is
  // given up, and tick then ends that replay without saying it again.
  function setReplayStoppedStatus(pager) {
    if (pager.stopShown) return;
    pager.stopShown = true;
    setReplayPageStatus('failed', 'Replay stopped: packets could not be loaded (' + pager.failed + ').');
  }
  function clearReplayFailure() {
    if (replayStatusTimer) { clearTimeout(replayStatusTimer); replayStatusTimer = null; }
    setReplayPageStatus(null);
  }

  // #1502 review F2 — the pager's next page, tried again after each of
  // LiveReplayPages.RETRY_DELAYS when it fails. The pager keeps its cursor,
  // so a try that succeeds goes on where the replay was. The retry line
  // stays up until the try returns (round 3 R6: no hide and show per try).
  // Gives up (rejects) after the last wait and keeps why in pager.failed.
  // A replay that still has loaded packets to play says so without saying
  // it stopped; tick says why when it really ends (R1). Without such a
  // replay (the first page, or one already waiting) the stop is final at
  // once. Stops quietly once another replay or LIVE owns VCR.
  function fetchReplayPageRetrying(pager) {
    const LRP = window.LiveReplayPages;
    const gen = VCR.replayGen;
    const current = function() { return gen === VCR.replayGen && pager === VCR.pager; };
    let tries = 0;
    function attempt() {
      return pager.next().then(function(pkts) {
        if (tries && current()) setReplayPageStatus(null);
        if (pager.partial && !pager.partialShown && current()) {
          pager.partialShown = true;
          setReplayPageStatus('partial', REPLAY_PARTIAL_TEXT);
        }
        return pkts;
      }, function(err) {
        if (!current()) throw err;
        const why = (err && err.message) || 'network error';
        if (tries >= LRP.RETRY_DELAYS.length) {
          pager.failed = why;
          if (replayAddPage && !replayWaiting) setReplayPageStatus('gaveup', 'Could not load more packets (' + why + '). Playing what is loaded.');
          else setReplayStoppedStatus(pager);
          throw err;
        }
        const wait = LRP.RETRY_DELAYS[tries++];
        setReplayPageStatus('retry', 'Could not load packets (' + why + '). Trying again in ' +
          Math.round(wait / 1000) + ' s (' + tries + ' of ' + LRP.RETRY_DELAYS.length + ')…');
        return new Promise(function(resolve) { setTimeout(resolve, wait); }).then(function() {
          if (!current()) throw err;
          return attempt();
        });
      });
    }
    return attempt();
  }

  // #1502 — the first page of a new replay from `since` (ISO); #1533 —
  // with the waiting line while a slow one loads.
  function fetchFirstReplayPage(since) {
    const pager = newReplayPager(since);
    const status = function() { return pager === VCR.pager ? document.getElementById('vcrPageStatus') : null; };
    const timer = setTimeout(function() {
      const st = status();
      if (st && st.hidden) setReplayPageStatus('waiting', REPLAY_FIRST_WAITING_TEXT);
    }, REPLAY_FIRST_WAIT_MS);
    const done = function() {
      clearTimeout(timer);
      const st = status();
      if (st && st.dataset.kind === 'waiting') setReplayPageStatus(null);
    };
    return fetchReplayPageRetrying(pager).then(function(pkts) { done(); return pkts; }, function(err) { done(); throw err; });
  }

  // #1502 — fetch the current replay's next page and hand its entries to
  // the running replay (replayAddPage), or to the buffer if none runs. One
  // load per pager at a time. A page that fails every try ends the paging
  // (the replay plays what it has, then goes LIVE) with a visible message.
  // Resolves true if the page added packets.
  let replayAddPage = null;
  function loadReplayPage() {
    const pager = VCR.pager;
    if (!pager || pager.done) return Promise.resolve(false);
    if (pager.load) return pager.load;
    const gen = VCR.replayGen;
    pager.load = fetchReplayPageRetrying(pager)
      .then(expandToBufferEntriesAsync)
      .then(function(entries) {
        pager.load = null;
        if (gen !== VCR.replayGen || pager !== VCR.pager || !entries.length) return false;
        if (replayAddPage) replayAddPage(entries);
        else VCR.buffer = VCR.buffer.concat(entries);
        return true;
      }, function() {
        pager.load = null;
        pager.done = true;
        return false;
      });
    return pager.load;
  }

  function showVCRPrompt(count) {
    const prompt = document.getElementById('vcrPrompt');
    if (!prompt) return;
    prompt.setAttribute('role', 'alertdialog');
    prompt.setAttribute('aria-label', 'Missed packets prompt');
    prompt.innerHTML = `
      <span>You missed <strong>${count}</strong> packets.</span>
      <button id="vcrPromptReplay" class="vcr-prompt-btn">▶ Replay</button>
      <button id="vcrPromptSkip" class="vcr-prompt-btn">⏭ Skip to live</button>
    `;
    prompt.classList.remove('hidden');
    document.getElementById('vcrPromptReplay').addEventListener('click', () => {
      prompt.classList.add('hidden');
      vcrReplayMissed();
    });
    document.getElementById('vcrPromptSkip').addEventListener('click', () => {
      prompt.classList.add('hidden');
      vcrResumeLive();
    });
    // Focus first button for keyboard users (#59)
    document.getElementById('vcrPromptReplay').focus();
  }

  function vcrReplayMissed() {
    const startIdx = VCR.buffer.length - VCR.missedCount;
    VCR.playhead = Math.max(0, startIdx);
    VCR.missedCount = 0;
    VCR.speed = 2; // slightly fast
    vcrSetMode('REPLAY');
    startReplay();
  }

  // #1502 review F6 — Rewind replays the whole scope from its start (1x),
  // and its title and label say so.
  function updateRewindLabel() {
    const btn = document.getElementById('vcrRewindBtn');
    if (!btn) return;
    const label = window.LiveReplayPages.rewindLabel(VCR.timelineScope);
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function vcrRewind(ms) {
    stopReplay();
    VCR.replayGen++;
    var gen = VCR.replayGen;
    // #1502 — the window from the DB, oldest first, in pages that follow
    // the replay up to now (so they carry the packets the live buffer
    // held). Nothing in the window: replay the live buffer, as before.
    const from = new Date(Date.now() - ms).toISOString();
    fetchFirstReplayPage(from)
      .then(expandToBufferEntriesAsync)
      .then(function(newEntries) {
        if (gen !== VCR.replayGen) return; // stale async result
        if (newEntries.length) VCR.buffer = newEntries;
        else VCR.pager = null;
        VCR.playhead = 0;
        VCR.speed = 1;
        vcrSetMode('REPLAY');
        startReplay();
        updateTimeline();
      })
      .catch(() => {});
  }

  let replayRun = 0;
  let replayCtl = null; // the last replay's resume() and respeed() (#1518)
  function startReplay() {
    stopReplay();
    const run = ++replayRun;
    const gen = VCR.replayGen;
    const LRP = window.LiveReplayPages;
    replayWaiting = false;

    // Pre-aggregate VCR buffer by hash so each tick renders a full tree
    let replayGroups = LRP.groupEntries(VCR.buffer);
    VCR.replayClock = null;
    console.log('[vcr] ' + replayGroups.length + ' groups from ' + VCR.buffer.length + ' buffer entries. Top 3:', replayGroups.slice(0,3).map(g => g.packets.length + ' obs'));
    let groupIdx = 0;
    let playedTs = null;

    // #1502 — a page that arrives joins the groups not played yet; played
    // entries above BUFFER_MAX are dropped from the buffer's front.
    replayAddPage = function(entries) {
      VCR.buffer = VCR.buffer.concat(entries);
      replayGroups = LRP.mergeGroups(replayGroups.slice(groupIdx), LRP.groupEntries(entries));
      groupIdx = 0;
      const drop = LRP.trimCount(VCR.buffer, playedTs, LRP.BUFFER_MAX);
      if (drop) {
        VCR.buffer.splice(0, drop);
        VCR.playhead = Math.max(0, VCR.playhead - drop);
      }
    };

    // #1518 — the pending tick: when it fires, and the speed its wait is for.
    let due = null;
    function schedule(delay) {
      due = { at: performance.now() + delay, speed: VCR.speed };
      VCR.replayTimer = setTimeout(tick, delay);
    }
    const current = function() { return run === replayRun && gen === VCR.replayGen; };
    // #1518 — Play after a Pause goes on with the next group (or with the
    // page it waits for); a speed change scales the wait for the next
    // group. Neither starts the replay over. resume() is false once this
    // replay is over (LIVE, or another replay).
    replayCtl = {
      resume: function() {
        if (!current()) return false;
        vcrSetMode('REPLAY');
        if (!replayWaiting) tick();
        return true;
      },
      respeed: function() {
        if (!current() || !due || !VCR.replayTimer) return;
        const left = Math.max(0, due.at - performance.now()) * due.speed / VCR.speed;
        stopReplay();
        schedule(left);
      },
    };

    function tick() {
      due = null;
      if (VCR.mode !== 'REPLAY') return;
      if (replayGroups.length - groupIdx <= LRP.PREFETCH_GROUPS) loadReplayPage();
      if (groupIdx >= replayGroups.length) {
        // Played everything loaded: wait for the page in flight, or end.
        if (VCR.pager && !VCR.pager.done) {
          replayWaiting = true;
          const st = document.getElementById('vcrPageStatus');
          if (st && (st.hidden || st.dataset.kind === 'waiting')) setReplayPageStatus('waiting', REPLAY_WAITING_TEXT);
          loadReplayPage().then(function() {
            if (current()) {
              replayWaiting = false;
              const el = document.getElementById('vcrPageStatus');
              if (el && el.dataset.kind === 'waiting') setReplayPageStatus(null);
            }
            // Not if another replay (a scrub, a rewind) started meanwhile.
            if (current() && VCR.mode === 'REPLAY') tick();
          });
          return;
        }
        // R1 — a page given up while this replay still played: say now,
        // as it goes LIVE, why it stopped.
        if (VCR.pager && VCR.pager.failed) setReplayStoppedStatus(VCR.pager);
        vcrResumeLive();
        return;
      }
      const group = replayGroups[groupIdx];
      playedTs = group.ts;
      // #1502 review F3 — pages follow id order, so a page can bring a
      // packet older than the time already played (a late upload, an
      // observer clock behind). It plays at once; the clock stays put.
      VCR.replayClock = LRP.clockAfter(VCR.replayClock, group.ts);
      // #880 — a follow owns the map: the replay keeps its clock but does
      // not animate (as live packets are buffered, not drawn, in LIVE).
      if (!followState) renderPacketTree(group.packets);
      updateVCRClock(VCR.replayClock);
      updateVCRLcd();
      VCR.playhead = Math.min(VCR.buffer.length, VCR.playhead + group.packets.length);
      updateVCRUI();
      updateTimelinePlayhead();
      groupIdx++;

      let delay = 300;
      if (groupIdx < replayGroups.length) {
        const nextGroup = replayGroups[groupIdx];
        const realGap = nextGroup.ts - group.ts;
        delay = Math.min(2000, Math.max(100, realGap)) / VCR.speed;
      }
      schedule(delay);
    }
    tick();
  }

  function stopReplay() {
    if (VCR.replayTimer) { clearTimeout(VCR.replayTimer); VCR.replayTimer = null; }
  }

  function buildClickablePathPopupHtml(typeName, color, hopNames, tsMs, hash) {
    // tsMs is packet receive time — "ago" is relative to when the packet arrived, not when the animation ended
    const secsAgo = Math.round((Date.now() - tsMs) / 1000);
    const timeStr = secsAgo < 60 ? secsAgo + 's ago' : Math.round(secsAgo / 60) + 'm ago';
    // hopNames originate from adv_name (~line 3199) — attacker-controlled. Escape
    // each before joining into the popup HTML. (#1536)
    const chain = (hopNames || []).map(escapeHtml).join(' → ');
    const link = hash ? `<a class="lc-path-link" href="#/packets/${hash}" style="color:${color}">full detail →</a>` : '';
    // #880 — only a valid 16-hex hash reaches the markup (and the button).
    const LF = typeof window !== 'undefined' ? window.LiveFollow : null;
    const followHash = LF ? LF.parseFollowParam(hash) : null;
    const follow = followHash ? `<button type="button" class="lc-follow-btn" data-follow-hash="${followHash}">Follow ▶</button>` : '';
    return `<div class="lc-path-popup">
      <span class="lc-path-badge" style="background:${color}">${typeName}</span>
      <div class="lc-path-time">${timeStr}</div>
      <div class="lc-path-chain">${chain}</div>
      ${link || follow ? '<div class="lc-path-link-wrap">' + link + follow + '</div>' : ''}
    </div>`;
  }

  // Evict through the layer group the path was added to: poly.remove() only
  // takes it off the map, and the group kept every route ever drawn, with its
  // LatLng/Point arrays and click closure (~30 MB/h on real traffic, #972).
  function dropClickablePath(entry) {
    entry.layer.removeLayer(entry.poly);
  }

  function pruneClickablePaths(now) {
    const cutoff = now - CLICKABLE_PATH_TTL_MS;
    for (let i = clickablePaths.length - 1; i >= 0; i--) {
      if (clickablePaths[i].addedAt < cutoff) {
        dropClickablePath(clickablePaths[i]);
        clickablePaths.splice(i, 1);
      }
    }
    while (clickablePaths.length > CLICKABLE_PATH_MAX) {
      dropClickablePath(clickablePaths.shift());
    }
  }

  function registerClickablePath(latLngs, typeName, color, hopNames, tsMs, hash) {
    if (!clickablePathsLayer) return;
    const poly = L.polyline(latLngs, { weight: 12, opacity: 0, interactive: true }).addTo(clickablePathsLayer);
    // color/hash: what the route was drawn in (read by the #882 E2E).
    const entry = { addedAt: Date.now(), poly, layer: clickablePathsLayer, color, hash };
    clickablePaths.push(entry);
    pruneClickablePaths(Date.now());
    let dismissTimer = null;
    poly.on('click', function(e) {
      if (dismissTimer) clearTimeout(dismissTimer);
      const html = buildClickablePathPopupHtml(typeName, color, hopNames, tsMs, hash);
      const popup = L.popup({ maxWidth: 280, className: 'path-info-popup' })
        .setLatLng(e.latlng)
        .setContent(html)
        .openOn(map);
      // #880 — the button lives in the popup's DOM; its listener goes with it.
      const followBtn = popup.getElement() && popup.getElement().querySelector('.lc-follow-btn');
      if (followBtn) {
        followBtn.addEventListener('click', function(ev) {
          ev.stopPropagation();
          if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; }
          if (map) map.closePopup();
          startFollow(followBtn.getAttribute('data-follow-hash'), { settleMs: followSettleMs(tsMs) });
        });
      }
      dismissTimer = setTimeout(() => { if (map) map.closePopup(); }, CLICKABLE_POPUP_DISMISS_MS);
    });
  }

  function speedLabel(s) {
    if (s === 0.25) return '¼x';
    if (s === 0.5) return '½x';
    return s + 'x';
  }

  function vcrSpeedCycle() {
    const speeds = [0.25, 0.5, 1, 2, 4, 8];
    const idx = speeds.indexOf(VCR.speed);
    VCR.speed = speeds[(idx + 1) % speeds.length];
    localStorage.setItem('live-vcr-speed', VCR.speed);
    updateVCRUI();
    // #1518 — a replay goes on from where it is, at the new speed.
    if (VCR.mode === 'REPLAY' && replayCtl) replayCtl.respeed();
  }

  // 7-segment LCD renderer
  const SEG_MAP = {
    '0':0x7E,'1':0x30,'2':0x6D,'3':0x79,'4':0x33,'5':0x5B,'6':0x5F,'7':0x70,
    '8':0x7F,'9':0x7B,'-':0x01,':':0x80,' ':0x00,'P':0x67,'A':0x77,'U':0x3E,
    'S':0x5B,'E':0x4F,'L':0x0E,'I':0x30,'V':0x3E,'+':0x01
  };
  function drawSegDigit(ctx, x, y, w, h, bits, color) {
    const t = Math.max(2, h * 0.12); // segment thickness
    const g = 1; // gap
    const hw = w - 2*g, hh = (h - 3*g) / 2;
    ctx.fillStyle = color;
    // a=top, b=top-right, c=bot-right, d=bot, e=bot-left, f=top-left, g=mid
    if (bits & 0x40) ctx.fillRect(x+g+t/2, y, hw-t, t);           // a
    if (bits & 0x20) ctx.fillRect(x+w-t, y+g+t/2, t, hh-t/2);     // b
    if (bits & 0x10) ctx.fillRect(x+w-t, y+hh+2*g+t/2, t, hh-t/2);// c
    if (bits & 0x08) ctx.fillRect(x+g+t/2, y+h-t, hw-t, t);       // d
    if (bits & 0x04) ctx.fillRect(x, y+hh+2*g+t/2, t, hh-t/2);    // e
    if (bits & 0x02) ctx.fillRect(x, y+g+t/2, t, hh-t/2);         // f
    if (bits & 0x01) ctx.fillRect(x+g+t/2, y+hh+g-t/2, hw-t, t);  // g
    // colon
    if (bits & 0x80) {
      const r = t * 0.6;
      ctx.beginPath(); ctx.arc(x+w/2, y+h*0.33, r, 0, Math.PI*2); ctx.fill();
      ctx.beginPath(); ctx.arc(x+w/2, y+h*0.67, r, 0, Math.PI*2); ctx.fill();
    }
  }
  function drawLcdText(text, color) {
    const canvas = document.getElementById('vcrLcdCanvas');
    if (!canvas) return;
    canvas.setAttribute('aria-label', 'VCR time: ' + text);
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.offsetWidth, ch = canvas.offsetHeight;
    canvas.width = cw * dpr; canvas.height = ch * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cw, ch);

    const digitW = Math.min(16, (cw - 10) / text.length);
    const digitH = ch - 4;
    const totalW = digitW * text.length;
    let x = (cw - totalW) / 2;
    const y = 2;

    // Draw ghost segments (dim background) — hardcoded to match LCD green
    const ghostColor = 'rgba(74,222,128,0.07)';
    for (let i = 0; i < text.length; i++) {
      const ch2 = text[i];
      if (ch2 === ':') {
        drawSegDigit(ctx, x, y, digitW * 0.5, digitH, 0x80, ghostColor);
        x += digitW * 0.5;
      } else {
        drawSegDigit(ctx, x, y, digitW, digitH, 0x7F, ghostColor);
        x += digitW + 1;
      }
    }
    // Draw active segments
    x = (cw - totalW) / 2;
    for (let i = 0; i < text.length; i++) {
      const ch2 = text[i];
      const bits = SEG_MAP[ch2] || 0;
      if (ch2 === ':') {
        drawSegDigit(ctx, x, y, digitW * 0.5, digitH, bits, color);
        x += digitW * 0.5;
      } else {
        drawSegDigit(ctx, x, y, digitW, digitH, bits, color);
        x += digitW + 1;
      }
    }
  }

  function wakeCanvasEngine() {
    if (!isAnimating && activeAnimations.length > 0) {
      const isPaused = VCR.mode === 'PAUSED' || VCR.speed === 0;
      if (!isPaused) {
        isAnimating = true;
        requestAnimationFrame(renderAnimations);
      }
    }
  }

  function vcrFormatTime(tsMs) {
    const d = new Date(tsMs);
    const utc = typeof getTimestampTimezone === 'function' && getTimestampTimezone() === 'utc';
    const hh = String(utc ? d.getUTCHours() : d.getHours()).padStart(2, '0');
    const mm = String(utc ? d.getUTCMinutes() : d.getMinutes()).padStart(2, '0');
    const ss = String(utc ? d.getUTCSeconds() : d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function updateVCRClock(tsMs) {
    drawLcdText(vcrFormatTime(tsMs), statusGreen());
  }

  function updateVCRLcd() {
    const modeEl = document.getElementById('vcrLcdMode');
    const pktsEl = document.getElementById('vcrLcdPkts');
    if (modeEl) {
      if (VCR.mode === 'LIVE') modeEl.textContent = 'LIVE';
      else if (VCR.mode === 'PAUSED') modeEl.textContent = 'PAUSE';
      else if (VCR.mode === 'REPLAY') modeEl.textContent = `PLAY ${VCR.speed}x`;
    }
    if (pktsEl) {
      if (VCR.mode === 'PAUSED' && VCR.missedCount > 0) {
        pktsEl.textContent = `+${VCR.missedCount} PKTS`;
      } else {
        pktsEl.textContent = '';
      }
    }
  }

  function updateVCRUI() {
    const modeEl = document.getElementById('vcrMode');
    const pauseBtn = document.getElementById('vcrPauseBtn');
    const speedBtn = document.getElementById('vcrSpeedBtn');
    const missedEl = document.getElementById('vcrMissed');
    if (!modeEl) return;

    if (VCR.mode === 'LIVE') {
      modeEl.innerHTML = '<span class="vcr-live-dot"></span> LIVE';
      modeEl.className = 'vcr-mode vcr-mode-live';
      if (pauseBtn) { pauseBtn.textContent = '⏸'; pauseBtn.setAttribute('aria-label', 'Pause'); }
      if (missedEl) missedEl.classList.add('hidden');
      updateVCRClock(Date.now());
    } else if (VCR.mode === 'PAUSED') {
      modeEl.textContent = '⏸ PAUSED';
      modeEl.className = 'vcr-mode vcr-mode-paused';
      if (pauseBtn) { pauseBtn.textContent = '▶'; pauseBtn.setAttribute('aria-label', 'Play'); }
      if (missedEl && VCR.missedCount > 0) {
        missedEl.textContent = `+${VCR.missedCount}`;
        missedEl.classList.remove('hidden');
      }
    } else if (VCR.mode === 'REPLAY') {
      modeEl.textContent = `⏪ REPLAY`;
      modeEl.className = 'vcr-mode vcr-mode-replay';
      if (pauseBtn) { pauseBtn.textContent = '⏸'; pauseBtn.setAttribute('aria-label', 'Pause'); }
      if (missedEl) missedEl.classList.add('hidden');
    }
    if (speedBtn) { speedBtn.textContent = speedLabel(VCR.speed); speedBtn.setAttribute('aria-label', 'Speed ' + speedLabel(VCR.speed)); }
    updateVCRLcd();

    // WAKE THE ENGINE: If we unpaused or changed speed above 0, kickstart the canvas
    wakeCanvasEngine();
  }

  function dbPacketToLive(pkt) {
    const raw = getParsedDecoded(pkt);
    const hops = getParsedPath(pkt);
    const typeName = raw.type || pkt.payload_type_name || 'UNKNOWN';
    return {
      id: pkt.id, hash: pkt.hash,
      raw: pkt.raw_hex,
      // #882: scope colour and "Scoped only" in VCR replay.
      route_type: pkt.route_type, scope_name: pkt.scope_name,
      path_json: pkt.path_json,
      resolved_path: pkt.resolved_path,
      _ts: new Date(pkt.timestamp || pkt.created_at).getTime(),
      decoded: { header: { payloadTypeName: typeName }, payload: raw, path: { hops } },
      snr: pkt.snr, rssi: pkt.rssi, observer: pkt.observer_name,
      // #1898: the region filter matches on observer_id (packetMatchesRegion). Without it every replayed packet has observer_id undefined,
      // so the filter skips them all and drops the whole group. observer_iata
      // is carried too so obsIataBadgeHtml does not have to fall back to the
      // roster map for replayed packets.
      observer_id: pkt.observer_id, observer_iata: pkt.observer_iata
    };
  }

  // Expand a DB packet (with optional observations[]) into VCR buffer entries
  /**
   * Process packets into buffer entries in chunks to avoid blocking the main thread.
   * Returns a Promise that resolves with the entries array.
   * Each chunk processes CHUNK_SIZE packets, then yields to the event loop via setTimeout(0).
   */
  var VCR_CHUNK_SIZE = 200;
  function expandToBufferEntriesAsync(pkts) {
    return new Promise(function(resolve) {
      var entries = [];
      var i = 0;
      function processChunk() {
        var end = Math.min(i + VCR_CHUNK_SIZE, pkts.length);
        for (; i < end; i++) {
          var p = pkts[i];
          if (p.observations && p.observations.length > 0) {
            for (var j = 0; j < p.observations.length; j++) {
              var obs = p.observations[j];
              entries.push({
                ts: new Date(obs.timestamp || p.timestamp || p.created_at).getTime(),
                pkt: dbPacketToLive(Object.assign({}, p, obs, { hash: p.hash, raw_hex: p.raw_hex, decoded_json: p.decoded_json }))
              });
            }
          } else {
            entries.push({
              ts: new Date(p.timestamp || p.created_at).getTime(),
              pkt: dbPacketToLive(p)
            });
          }
        }
        if (i < pkts.length) {
          setTimeout(processChunk, 0);
        } else {
          resolve(entries);
        }
      }
      processChunk();
    });
  }

  // Synchronous version kept for small datasets and backward compat (tests)
  function expandToBufferEntries(pkts) {
    var entries = [];
    for (var k = 0; k < pkts.length; k++) {
      var p = pkts[k];
      if (p.observations && p.observations.length > 0) {
        for (var j = 0; j < p.observations.length; j++) {
          var obs = p.observations[j];
          entries.push({
            ts: new Date(obs.timestamp || p.timestamp || p.created_at).getTime(),
            pkt: dbPacketToLive(Object.assign({}, p, obs, { hash: p.hash, raw_hex: p.raw_hex, decoded_json: p.decoded_json }))
          });
        }
      } else {
        entries.push({
          ts: new Date(p.timestamp || p.created_at).getTime(),
          pkt: dbPacketToLive(p)
        });
      }
    }
    return entries;
  }

  // Buffer a packet from WS
  let _tabHidden = false;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      _tabHidden = true;
    } else {
      // Tab restored — skip animating anything that queued while away
      _tabHidden = false;
      // Clear any pending propagation buffers so they don't all fire at once
      clearPropagationBuffer();
      // Batch-update timeline once on restore instead of per-packet while hidden
      updateTimeline();
    }
  });

  function packetTimestamp(pkt) {
    return new Date(pkt.timestamp || pkt.created_at || Date.now()).getTime();
  }
  if (typeof window !== 'undefined') window._live_packetTimestamp = packetTimestamp;

  function bufferPacket(pkt) {
    pkt._ts = packetTimestamp(pkt);
    stampHeardFromPacket(pkt);
    const entry = { ts: pkt._ts, pkt };
    VCR.buffer.push(entry);
    // Keep buffer capped at ~2000 — adjust playhead to avoid stale indices (#63)
    if (VCR.buffer.length > 2000) {
      const trimCount = 500;
      VCR.buffer.splice(0, trimCount);
      if (VCR.playhead >= 0) {
        VCR.playhead = Math.max(0, VCR.playhead - trimCount);
      }
    }

    if (VCR.mode === 'LIVE') {
      // Skip animations when tab is backgrounded — just buffer for VCR timeline
      if (_tabHidden) {
        return;
      }
      // #1599 — manual replay handoff sets suppressLive=true so incoming live
      // WS packets don't clutter the replay animation. We still want the
      // timeline to tick so the UI shows traffic continuing.
      // #880 — a follow suppresses the same way, for as long as it lasts.
      if (suppressLive || followState) { updateTimeline(); return; }
      if (realisticPropagation && pkt.hash) {
        const hash = pkt.hash;
        if (propagationBuffer.has(hash)) {
          propagationBuffer.get(hash).packets.push(pkt);
        } else {
          const entry = {
            packets: [pkt], timer: setTimeout(() => {
            const buffered = propagationBuffer.get(hash);
            propagationBuffer.delete(hash);
            if (buffered) renderPacketTree(buffered.packets);
            }, PROPAGATION_BUFFER_MS)
          };
          propagationBuffer.set(hash, entry);
        }
      } else {
        renderPacketTree([pkt]);
      }
      updateTimeline();
    } else if (VCR.mode === 'PAUSED') {
      VCR.missedCount++;
      updateVCRUI();
      updateTimeline();
    }
    // In REPLAY mode, new packets only go to the buffer: the running replay does not play them
  }

  // === Timeline ===

  async function fetchTimelineTimestamps() {
    const scopeMs = VCR.timelineScope;
    if (scopeMs === VCR.timelineFetchedScope) return;
    const since = new Date(Date.now() - scopeMs).toISOString();
    try {
      const resp = await fetch(`/api/packets/timestamps?since=${encodeURIComponent(since)}`);
      if (resp.ok) {
        const timestamps = await resp.json(); // array of ISO strings
        VCR.timelineTimestamps = timestamps.map(t => new Date(t).getTime());
        VCR.timelineFetchedScope = scopeMs;
      }
    } catch(e) { /* ignore */ }
  }

  function updateTimeline() {
    const canvas = document.getElementById('vcrTimeline');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.width = canvas.offsetWidth * (window.devicePixelRatio || 1);
    const h = canvas.height = canvas.offsetHeight * (window.devicePixelRatio || 1);
    ctx.scale(window.devicePixelRatio || 1, window.devicePixelRatio || 1);
    const cw = canvas.offsetWidth;
    const ch = canvas.offsetHeight;

    ctx.clearRect(0, 0, cw, ch);

    const now = VCR.frozenNow || Date.now();
    const scopeMs = VCR.timelineScope;
    const startTs = now - scopeMs;

    // Merge historical DB timestamps with live buffer timestamps
    const allTimestamps = [];
    VCR.timelineTimestamps.forEach(ts => {
      if (ts >= startTs) allTimestamps.push(ts);
    });
    VCR.buffer.forEach(entry => {
      if (entry.ts >= startTs) allTimestamps.push(entry.ts);
    });

    if (allTimestamps.length === 0) return;

    // Draw density sparkline
    const buckets = 100;
    const counts = new Array(buckets).fill(0);
    let maxCount = 0;
    allTimestamps.forEach(ts => {
      const bucket = Math.floor((ts - startTs) / scopeMs * buckets);
      if (bucket >= 0 && bucket < buckets) {
        counts[bucket]++;
        if (counts[bucket] > maxCount) maxCount = counts[bucket];
      }
    });

    if (maxCount === 0) return;

    const barW = cw / buckets;
    ctx.fillStyle = 'rgba(59, 130, 246, 0.4)';
    counts.forEach((c, i) => {
      if (c === 0) return;
      const barH = (c / maxCount) * (ch - 4);
      ctx.fillRect(i * barW, ch - barH - 2, barW - 1, barH);
    });

    // Draw playhead
    updateTimelinePlayhead();
  }

  function updateTimelinePlayhead() {
    if (VCR.dragging) return;
    const playheadEl = document.getElementById('vcrPlayhead');
    if (!playheadEl) return;
    const canvas = document.getElementById('vcrTimeline');
    if (!canvas) return;
    const cw = canvas.offsetWidth;
    const now = VCR.frozenNow || Date.now();
    const scopeMs = VCR.timelineScope;
    const startTs = now - scopeMs;

    let x;
    if (VCR.mode === 'LIVE') {
      x = cw;
    } else if (VCR.scrubTs != null) {
      // Scrubbed to a specific time — hold there
      x = ((VCR.scrubTs - startTs) / scopeMs) * cw;
    } else if (VCR.mode === 'REPLAY' && VCR.replayClock != null) {
      x = ((VCR.replayClock - startTs) / scopeMs) * cw; // #1502 F3: never back
    } else if (VCR.playhead >= 0 && VCR.playhead < VCR.buffer.length) {
      const playTs = VCR.buffer[VCR.playhead].ts;
      x = ((playTs - startTs) / scopeMs) * cw;
    } else {
      x = cw;
    }
    playheadEl.style.left = Math.max(0, Math.min(cw - 2, x)) + 'px';
  }

  function handleTimelineClick(e) {
    const canvas = document.getElementById('vcrTimeline');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const pct = x / rect.width;
    const now = Date.now();
    const targetTs = now - VCR.timelineScope + pct * VCR.timelineScope;

    // Find closest buffer entry
    let closest = 0;
    let minDist = Infinity;
    VCR.buffer.forEach((entry, i) => {
      const dist = Math.abs(entry.ts - targetTs);
      if (dist < minDist) { minDist = dist; closest = i; }
    });

    // If click is before our buffer, fetch from DB
    if (VCR.buffer.length === 0 || targetTs < VCR.buffer[0].ts - 5000) {
      vcrRewind(now - targetTs);
      return;
    }

    stopReplay();
    VCR.playhead = closest;
    vcrSetMode('REPLAY');
    startReplay();
  }

  // ── Live header / controls toggles (#1178, #1179) ──────────────────────
  // At narrow viewports (≤768px) the header collapses to a single
  // toggle button revealing the stats body, and the controls collapse
  // to a single toggle button revealing the toggles list. CSS gates
  // visibility of the toggle buttons; JS only flips classes and the
  // hidden attribute. At wide viewports the bodies are always shown.
  function wireLiveCollapseToggles() {
    var pairs = [
      {
        rootId: 'liveHeader', togId: 'liveHeaderToggle', bodyId: 'liveHeaderBody',
        showLabel: 'Show live stats', hideLabel: 'Hide live stats'
      },
      {
        rootId: 'liveControls', togId: 'liveControlsToggle', bodyId: 'liveControlsBody',
        showLabel: 'Show live controls', hideLabel: 'Hide live controls'
      },
    ];
    var narrowMql = window.matchMedia('(max-width: 768px)');
    function setExpanded(p, expanded) {
      var root = document.getElementById(p.rootId);
      var tog = document.getElementById(p.togId);
      var body = document.getElementById(p.bodyId);
      if (!root || !tog || !body) return;
      if (expanded) {
        root.classList.add('is-expanded'); root.classList.remove('is-collapsed');
        body.removeAttribute('hidden');
        tog.setAttribute('aria-expanded', 'true');
        tog.setAttribute('aria-label', p.hideLabel);
      } else {
        root.classList.add('is-collapsed'); root.classList.remove('is-expanded');
        body.setAttribute('hidden', '');
        tog.setAttribute('aria-expanded', 'false');
        tog.setAttribute('aria-label', p.showLabel);
      }
    }
    function applyForViewport() {
      for (var i = 0; i < pairs.length; i++) {
        var p = pairs[i];
        var root = document.getElementById(p.rootId);
        if (!root) continue;
        
        if (p.rootId === 'liveControls') {
          // #1532 - liveControls is an accordion on all viewports,
          // persisting state across reloads via localStorage.
          if (!root.classList.contains('is-expanded') && !root.classList.contains('is-collapsed')) {
            var startExpanded = false;
            try {
              if (localStorage.getItem('live-controls-expanded') === 'true') {
                startExpanded = true;
              }
            } catch (_) { /* private browsing */ }
            setExpanded(p, startExpanded);
          }
        } else {
          // liveHeader is collapsible on narrow screens, permanently open on wide
          if (narrowMql.matches) {
            if (!root.classList.contains('is-expanded')) setExpanded(p, false);
          } else {
            var body = document.getElementById(p.bodyId);
            var tog = document.getElementById(p.togId);
            if (body) body.removeAttribute('hidden');
            root.classList.remove('is-collapsed'); 
            root.classList.remove('is-expanded');
            if (tog) tog.setAttribute('aria-expanded', 'true');
          }
        }
      }
    }
    pairs.forEach(function (p) {
      var tog = document.getElementById(p.togId);
      if (!tog || tog._liveCollapseWired) return; // #1905: runs twice, see below
      tog._liveCollapseWired = true;
      tog.addEventListener('click', function () {
        var root = document.getElementById(p.rootId);
        var nowExpanded = !(root && root.classList.contains('is-expanded'));
        setExpanded(p, nowExpanded);
        // #1532 — persist controls pin state across reloads.
        if (p.rootId === 'liveControls') {
          try { localStorage.setItem('live-controls-expanded', nowExpanded ? 'true' : 'false'); }
          catch (_) { /* private browsing */ }
        }
      });
    });
    applyForViewport();
    // #880 — a follow folds the panel on phones; not persisted, so a
    // pinned-open panel comes back on the next visit.
    var controlsPair = pairs.find(function(p) { return p.rootId === 'liveControls'; });
    collapseLiveControls = function() { setExpanded(controlsPair, false); };
    initControlsFitTracker(); // #667
    // #1180 — one 'change' handler at a time. MQL is process-global per
    // query string, so per-init binds accumulated; #883 M3: bound per mount
    // and dropped in destroy(), because a once-per-page binding kept the
    // first mount's closure, and with it that mount's whole page, alive.
    unbindNarrowMql();
    if (narrowMql.addEventListener) narrowMql.addEventListener('change', applyForViewport);
    else if (narrowMql.addListener) narrowMql.addListener(applyForViewport);
    _liveNarrowMql = { mql: narrowMql, fn: applyForViewport };
    try { window.__liveMQLBindCount = (window.__liveMQLBindCount || 0) + 1; } catch (_) { /* sealed window */ }
  }

  /**
   * Restore and wire the persisted Live view toggles (#125).
   *
   * MUST run synchronously right after init() writes the markup, before init
   * awaits anything: until it runs the checkboxes are painted and clickable
   * but show their default state, and a click is neither saved nor kept.
   * Restoring state and attaching listeners never sits behind an await; the
   * visible EFFECT of a setting that needs the map, markers or heat layer is
   * applied again by applyLiveControlEffects() once init has built them.
   *
   * Idempotent per element (data-live-wired). init() writes new markup on
   * every mount, so each mounted checkbox has exactly one listener.
   *
   * Not covered, deliberately: #liveAudioToggle (MeshAudio.restore() and its
   * slider panel; audio needs a user gesture anyway) and the geo-filter and
   * region controls, which stay hidden or inert until their own fetches.
   */
  function wireLiveControls() {
    resolveScopeParams();
    wireLiveScopeWhy();
    const TOGGLES = [
      { id: 'liveHeatToggle', restore: () => heatEnabled, onChange: (v) => {
        heatEnabled = v;
        localStorage.setItem('meshcore-live-heatmap', heatEnabled);
        if (v) showHeatMap(); else hideHeatMap();
      } },
      { id: 'liveGhostToggle', restore: () => showGhostHops, onChange: (v) => {
        showGhostHops = v;
        localStorage.setItem('live-ghost-hops', showGhostHops);
      } },
      { id: 'liveRealisticToggle', restore: () => realisticPropagation, onChange: (v) => {
        realisticPropagation = v;
        localStorage.setItem('live-realistic-propagation', realisticPropagation);
      } },
      { id: 'liveColorHashToggle', restore: () => colorByHash, onChange: (v) => {
        colorByHash = v;
        localStorage.setItem('meshcore-color-packets-by-hash', colorByHash);
        // A ?color=hash|type link keeps describing what is shown.
        const cp = getHashParams ? getHashParams().get('color') : null;
        if (cp === 'hash' || cp === 'type') setLiveHashParam('color', v ? 'hash' : 'type');
        window.dispatchEvent(new Event('storage'));
      } },
      { id: 'liveColorScopeToggle', restore: () => colorByScope, onChange: (v) => {
        colorByScope = v;
        localStorage.setItem('meshcore-color-packets-by-scope', colorByScope);
        setLiveHashParam('color', v ? 'scope' : '');
        syncScopeControls();
      } },
      { id: 'liveScopedOnlyToggle', restore: () => scopedOnly, onChange: (v) => {
        scopedOnly = v;
        localStorage.setItem('live-scoped-only', scopedOnly);
        setLiveHashParam('scoped', v ? '1' : '');
        rebuildFeedList();
        syncScopeControls();
      } },
      { id: 'liveFavoritesToggle', restore: () => showOnlyFavorites, onChange: (v) => {
        showOnlyFavorites = v;
        localStorage.setItem('live-favorites-only', showOnlyFavorites);
        applyFavoritesFilter();
      } },
      { id: 'liveForeignToggle', restore: () => highlightForeign, onChange: (v) => {
        highlightForeign = v;
        localStorage.setItem('live-highlight-foreign', highlightForeign);
      } },
      { id: 'liveMultibyteToggle', restore: () => multibyteOnly, onChange: (v) => {
        multibyteOnly = v;
        localStorage.setItem('live-multibyte-only', multibyteOnly);
        rebuildFeedList();
      } },
      { id: 'liveMatrixToggle', restore: () => matrixMode, onChange: (v) => {
        matrixMode = v;
        localStorage.setItem('live-matrix-mode', matrixMode);
        applyMatrixTheme(matrixMode);
        syncHeatToggleToMatrix(matrixMode);
        // Matrix ON hid the heat layer; OFF brings it back as Heat is set.
        // During init applyLiveControlEffects() (re)builds it after loadNodes().
        if (!matrixMode && heatEnabled) showHeatMap();
      } },
      { id: 'liveMatrixRainToggle', restore: () => matrixRain, onChange: (v) => {
        matrixRain = v;
        localStorage.setItem('live-matrix-rain', matrixRain);
        if (matrixRain) startMatrixRain(); else stopMatrixRain();
      } },
    ];
    for (const t of TOGGLES) {
      const el = document.getElementById(t.id);
      if (!el) { console.warn('[live] control not found: ' + t.id); continue; }
      if (el.dataset.liveWired === '1') continue;
      el.dataset.liveWired = '1';
      el.checked = t.restore();
      el.addEventListener('change', (e) => t.onChange(e.target.checked));
    }
    // The Heat/Matrix interlock holds from the first paint.
    syncHeatToggleToMatrix(matrixMode);
    syncScopeControls();
    wireHeardFilter();
    wireMineFilter();
    wireFollowNext();
    wireTvMode();
    showWireLink();
  }

  // #1806 part B: the Wire button appears once the client config says the
  // Wire is on; it stays hidden when it is off or the config fails.
  function showWireLink() {
    const link = document.getElementById('liveWireLink');
    if (!link) return;
    Promise.resolve(window.MeshConfigReady).then(() => {
      if (link.isConnected) link.hidden = window.MC_WIRE_ENABLED !== true;
    }, () => {});
  }

  // #998 — the TV mode button in the controls opens the kiosk link dialog.
  function wireTvMode() {
    const btn = document.getElementById('liveTvModeBtn');
    if (!btn || btn.dataset.liveWired === '1') return;
    btn.dataset.liveWired = '1';
    btn.addEventListener('click', () => openTvMode(btn));
  }

  // #880 — "Follow next packet": arm / cancel. Armed, renderPacketTree
  // follows the next group that passes the Live filters. Two buttons, one
  // state: an icon in the feed header (> 640px) and a row in the controls
  // panel (<= 640px, where the feed is hidden); CSS shows one of them.
  function wireFollowNext() {
    document.querySelectorAll('.live-page .live-follow-next').forEach(function(btn) {
      if (btn.dataset.liveWired === '1') return;
      btn.dataset.liveWired = '1';
      btn.addEventListener('click', function() {
        if (followArmed) { setFollowArmed(false); return; }
        // A VCR replay renders historical packets; the next one is not live.
        if (VCR.mode !== 'LIVE') { showFollowToast('Follow next packet works in LIVE mode.'); return; }
        stopFollow();
        setFollowArmed(true);
        showFollowToast('Waiting for the next packet that passes the Live filters…');
        collapseControlsOnPhone();
      });
    });
  }

  // Rewrites one ?param of the #/live hash in place. replaceState, so the
  // SPA router does not re-run (a hashchange would re-init the page).
  function setLiveHashParam(name, value) {
    const params = getHashParams ? getHashParams() : new URLSearchParams();
    if (value) params.set(name, value);
    else params.delete(name);
    const base = location.hash.split('?')[0] || '#/live';
    const qs = params.toString();
    const newUrl = location.pathname + location.search + base + (qs ? '?' + qs : '');
    try { history.replaceState(null, '', newUrl); } catch (_) {}
  }

  // #660 — "Last heard" select. Same contract as the toggles above: restored
  // and wired before init's first await. A valid ?heard= wins over the
  // saved value and is saved, like ?node= (#1110).
  function wireHeardFilter() {
    const sel = document.getElementById('liveHeardSelect');
    if (!sel || sel.dataset.liveWired === '1') return;
    sel.dataset.liveWired = '1';
    const F = window.LiveHeardFilter;
    // Optional module (stale cached index.html, blocked script): without it
    // the Live page runs unfiltered and the control is not offered.
    const label = document.getElementById('liveHeardLabel');
    if (!F) { if (label) label.style.display = 'none'; return; }
    let stored = null;
    try { stored = localStorage.getItem(F.STORAGE_KEY); } catch (_) { /* private mode */ }
    const fromHash = getHashParams ? getHashParams().get(F.HASH_PARAM) : null;
    heardKey = F.resolveInitialKey(fromHash, stored);
    if (fromHash === heardKey) {
      try { localStorage.setItem(F.STORAGE_KEY, heardKey); } catch (_) { /* quota */ }
    }
    for (const o of F.OPTIONS) {
      const opt = document.createElement('option');
      opt.value = o.key;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = heardKey;
    sel.addEventListener('change', () => {
      heardKey = F.normalizeKey(sel.value);
      try { localStorage.setItem(F.STORAGE_KEY, heardKey); } catch (_) { /* quota */ }
      setLiveHashParam(F.HASH_PARAM, heardKey === F.DEFAULT_KEY ? '' : heardKey);
      applyHeardFilter();
    });
    updateHeardCount(0);
  }

  // #1232 — "My packets": only the packets your own node sends or receives,
  // per OwnPackets.packetInvolvesOwnNode. The control is the shared
  // OwnPacketsPicker (own-packets-picker.js, also on the Packets page).
  // #/live?mine=<pubkey>&possible=1 and localStorage hold the choice; a
  // valid ?mine= wins and is saved, like ?heard=. ANDed with the other Live
  // filters in renderPacketTree. Ignored in kiosk (#883), which shows the
  // whole mesh. Wired before init's first await (#125).
  function wireMineFilter() {
    const wrap = document.getElementById('liveMineWrap');
    if (!wrap || wrap.dataset.liveWired === '1') return;
    wrap.dataset.liveWired = '1';
    minePicker = null;
    const P = window.OwnPacketsPicker;
    if (!window.OwnPackets || !P || kioskOn) { wrap.hidden = true; return; }
    const generation = liveGeneration;
    const storage = {
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
      remove: (k) => localStorage.removeItem(k),
    };
    const params = getHashParams ? getHashParams() : new URLSearchParams();
    minePicker = P.mount({
      els: {
        wrap: wrap,
        input: document.getElementById('liveMineInput'),
        dropdown: document.getElementById('liveMineDropdown'),
        clearBtn: document.getElementById('liveMineClear'),
        possibleRow: document.getElementById('liveMinePossible'),
        possibleCb: document.getElementById('liveMinePossibleToggle'),
      },
      classes: { option: 'live-node-filter-option', active: 'live-node-filter-active', group: 'live-mine-group', key: 'live-mine-opt-key' },
      idPrefix: 'liveMineOpt-',
      fetchJson: (url) => fetch(url).then((r) => r.ok ? r.json() : null),
      myNodes: () => (window.MyNodes ? MyNodes.list() : []),
      isAlive: () => generation === liveGeneration,
      storage: storage,
      initial: P.readChoice(params, storage),
      onChange: () => { syncMineUI(); rebuildFeedList(); },
      // The option row shows after a pick, below every other control: on a
      // phone that is under the panel's fold, so the capped panel scrolls
      // just enough to show it and its note (nothing moves when it fits).
      onPicked: () => { if (_controlsRevealMine) _controlsRevealMine(); },
      onOpen: () => {
        placeMineList();
        document.getElementById('liveMineDropdown').dispatchEvent(new Event('live-menu-open', { bubbles: true }));
      },
    });
    syncMineUI();
  }

  // The hash and the legend line, after any change of the choice.
  function syncMineUI() {
    if (!minePicker) return;
    for (const [name, value] of minePicker.hashParams()) setLiveHashParam(name, value);
    const legend = document.getElementById('liveMineLegend');
    if (legend) legend.hidden = !(minePicker.node() && minePicker.possible());
  }

  // The field ends the panel, so on a short window a panel that fits can
  // leave too little room below it, and the VCR bar covers the list
  // (1024x500 with 16 region groups). The list then opens upward, over
  // the panel's own controls, when there is more room there; either way
  // it is no taller than its room. A capped panel scrolls the list into
  // view instead ('live-menu-open', #671).
  function placeMineList() {
    const input = document.getElementById('liveMineInput');
    const dropdown = document.getElementById('liveMineDropdown');
    if (!input || !dropdown) return;
    dropdown.classList.remove('live-mine-up');
    dropdown.style.maxHeight = '';
    const controls = document.getElementById('liveControls');
    if (controls && controls.classList.contains('is-capped')) return;
    const vcr = document.getElementById('vcrBar');
    const vr = vcr ? vcr.getBoundingClientRect() : null;
    const floor = vr && vr.height ? Math.min(window.innerHeight, vr.top) : window.innerHeight;
    const ir = input.getBoundingClientRect();
    const below = floor - ir.bottom - 6;
    if (dropdown.offsetHeight <= below) return;
    const header = document.getElementById('liveHeader');
    const above = ir.top - (header ? header.getBoundingClientRect().top : 0) - 6;
    if (above > below) dropdown.classList.add('live-mine-up');
    dropdown.style.maxHeight = Math.max(Math.min(240, Math.max(above, below)), 60) + 'px';
  }

  // O(observations); only the advert's own key and name.
  function noteAdvertNames(packets) {
    if (!minePicker) return;
    for (const pk of packets) {
      const d = pk && pk.decoded;
      const pl = d && d.payload;
      if (!pl || !d.header || d.header.payloadTypeName !== 'ADVERT' || !pl.pubKey || !pl.name) continue;
      minePicker.noteAdvert(pl.pubKey, pl.name);
    }
  }

  // The strongest "My packets" match of one hash group, or null.
  function mineMatchFor(packets) {
    return minePicker ? minePicker.matchGroup(packets) : null;
  }
  function mineActive() { return !!(minePicker && minePicker.node()); }

  // The "maybe" marker on a feed row for a 1-byte (possible) match.
  function markMineMaybe(item, match) {
    if (match !== 'possible' || !item) return;
    const tag = document.createElement('span');
    tag.className = 'live-mine-maybe ' + OwnPacketsPicker.MAYBE_CLASS;
    tag.title = OwnPacketsPicker.MAYBE_TITLE;
    tag.textContent = 'maybe';
    const text = item.querySelector('.feed-text');
    item.insertBefore(tag, text);
  }

  // Active window in ms, or null for All. Suspended outside LIVE mode: VCR
  // scrubbing loads nodes by first_seen <= beforeTs but their last_seen is
  // today's, so ages against the replay clock would be meaningless.
  function heardWindowMs() {
    const F = window.LiveHeardFilter;
    return F && VCR.mode === 'LIVE' ? F.windowMs(heardKey) : null;
  }

  function isHeardHidden(n, winMs, now) {
    const F = window.LiveHeardFilter;
    return F ? F.isHidden(n, winMs, now, window.getNodeFreshness) : false;
  }

  // Same deferral rule as addNodeMarker/cullMarkers: only markers within the
  // padded viewport are attached.
  function markerInView(marker) {
    if (!map) return true;
    try { return map.getBounds().pad(0.5).contains(marker.getLatLng()); }
    catch (e) { return true; } // getBounds() can throw during early Leaflet init
  }

  // Flips one marker; layer work only on a state change, never a rebuild.
  function setMarkerHeardHidden(marker, hide) {
    marker._heardHidden = hide;
    if (!nodesLayer) return;
    if (hide) {
      if (nodesLayer.hasLayer(marker)) nodesLayer.removeLayer(marker);
    } else if (!nodesLayer.hasLayer(marker) && markerInView(marker)) {
      nodesLayer.addLayer(marker);
    }
  }

  // One O(n) predicate pass over the loaded markers (~5 ms at 10k nodes).
  // Runs on select change, VCR mode change, after loadNodes, on the shared
  // 60 s prune tick and (coalesced) when live traffic revives a hidden node.
  function applyHeardFilter() {
    if (_heardReapplyTimer) { clearTimeout(_heardReapplyTimer); _heardReapplyTimer = null; }
    const winMs = heardWindowMs();
    const now = Date.now();
    let hidden = 0;
    for (const key in nodeMarkers) {
      const marker = nodeMarkers[key];
      const hide = isHeardHidden(nodeData[key], winMs, now);
      if (hide) hidden++;
      if (hide !== !!marker._heardHidden) setMarkerHeardHidden(marker, hide);
    }
    updateHeardCount(hidden);
  }

  function scheduleHeardFilter() {
    if (_heardReapplyTimer) return;
    _heardReapplyTimer = setTimeout(applyHeardFilter, 250);
  }

  function updateHeardCount(hidden) {
    const el = document.getElementById('liveHeardCount');
    if (!el) return;
    const F = window.LiveHeardFilter;
    if (!F || heardKey === F.DEFAULT_KEY) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.classList.remove('hidden');
    el.textContent = VCR.mode === 'LIVE' ? hidden + ' hidden' : 'paused in replay';
  }

  // Stamps _lastHeard on nodes a live WS packet proves were transmitting
  // (LiveHeardFilter.heardKeysFromPacket). Called for every WS packet, in
  // every VCR mode and with the tab hidden, so evidence is never dropped.
  //
  // Stamps Date.now(), not the ingestor's rxTime: pkt._ts is the
  // transmission's first_seen (the wrong clock for a new observation of an
  // old transmission) and the broadcast carries no per-observation time.
  // Same evidence rule as the ingestor's relay touch, not the same clock
  // guard: the ingestor's UPDATE never moves last_seen backwards, whereas
  // this stamp is always "now", so an ingestor catch-up or MQTT backlog
  // revives a node here that it would leave alone in nodes.last_seen. That
  // is accepted: the node really did just transmit, as far as this page can
  // tell, and the stamp is page-local (gone on reload).
  function stampHeardFromPacket(pkt) {
    const F = window.LiveHeardFilter;
    if (!F) return;
    const keys = F.heardKeysFromPacket(pkt);
    if (!keys.length) return;
    const now = Date.now();
    let revive = false;
    for (const k of keys) {
      const n = nodeData[k];
      if (!n) continue;
      n._lastHeard = now;
      const m = nodeMarkers[k];
      if (m && m._heardHidden) revive = true;
    }
    if (revive) scheduleHeardFilter();
  }

  // Matrix mode owns the heat map: while it is on, the heat layer is hidden
  // and its toggle unchecked and disabled. When it is off, the toggle shows
  // the Heat setting again (#150). Safe before the map exists.
  function syncHeatToggleToMatrix(on) {
    const ht = document.getElementById('liveHeatToggle');
    if (on) {
      hideHeatMap();
      if (ht) { ht.checked = false; ht.disabled = true; }
    } else if (ht) {
      ht.disabled = false; // recover from stale state
      ht.checked = heatEnabled;
    }
  }

  // Effects of the restored toggles that need what init() builds behind its
  // awaits: the map, the node markers and the heat layer.
  function applyLiveControlEffects() {
    if (heatEnabled && !matrixMode) showHeatMap(); else hideHeatMap();
    applyMatrixTheme(matrixMode);
    syncHeatToggleToMatrix(matrixMode);
    if (matrixRain) startMatrixRain();
  }

  // Async initialization and search callbacks belong to one Live mount.
  // Invalidate them on exit, including when the user immediately returns.
  let liveGeneration = 0;
  // #2038: how long init() waits for /api/config/map before it draws the map.
  const MAP_CONFIG_WAIT_MS = 250;
  let applyingLateCfg = false; // a late /api/config/map is setting the first view
  // #1903: the newest loadNodes() call; an older one that answers later
  // (a filter changed while it loaded) draws nothing.
  let loadNodesSeq = 0;
  // #1903 review F1: that newest call's promise, for newestNodesLoaded().
  let newestNodesLoad = null;
  // #881 M2 — the moments controller (live-moments.js), null while the
  // server has moments off or the viewer is on another page.
  let moments = null;
  let momentsPanelRelease = null; // #958: its DragManager registration
  // #958: this mount's DragManager, null outside a mount. Not
  // window._liveDragMgr, which keeps the last mount's manager after destroy().
  let liveDragMgr = null;
  let momentsListening = false; // the customizer-change listener is on window
  // Seasonal overlay (live-seasonal.js): Santa and snow of this mount, each
  // null when the operator has it off, while the viewer has it off or under
  // reduced motion. Master switch off: nothing is created at all.
  let seasonal = null;      // Santa
  let seasonalSnow = null;
  let seasonalFrames = null; // their shared rAF (createFrameBus)
  let seasonalMq = null; // the reduced-motion query listened to while it is on
  let _momentHl = null; // { layers, timer } of the last fly-to highlight
  // #883 M1 — kiosk mode (#/live?kiosk=1, live-kiosk.js). kioskOn is read
  // from the hash once per mount; body.kiosk (never persisted) hides the
  // chrome from the first paint. The controller exists while Live does.
  let kioskOn = false;
  let kiosk = null;
  let kioskThemeRestore = null; // #883 M2: puts the viewer's theme back
  // #883 M3: the last mount was an in-place remount of this kiosk link and
  // left its kiosk theme and auto-reload on; the next controller takes over.
  // Every destroy() sets it; only the next init() and, when that mount never
  // made its controller, its destroy() read it.
  let kioskHandover = false;
  // The kiosk theme's get/apply, made once here and not in init(): the
  // restore outlives its mount across in-place remounts, and a closure made
  // in init() would keep that mount's scope, and its whole page, alive.
  const kioskThemeIO = {
    get: () => document.documentElement.getAttribute('data-theme'),
    apply: (t) => window.applyThemeTransient(t),
  };
  // #968 M1: the kiosk theme now showing (dark, light or auto), kept across
  // an in-place remount like its restore. The operator preset can arrive
  // after the first paint (a cold kiosk link): setKioskTheme() then swaps
  // to it once, putting the viewer's theme back first.
  let kioskThemeShown = null;
  function setKioskTheme(theme) {
    if (typeof window.applyThemeTransient !== 'function' || theme === kioskThemeShown) return;
    if (kioskThemeRestore) { kioskThemeRestore(); kioskThemeRestore = null; }
    kioskThemeRestore = window.LiveKiosk.applyKioskTheme(theme, kioskThemeIO);
    kioskThemeShown = theme;
  }
  // #968 M2: the screen's text size and edge margin, inline on body: the
  // viewer's (Customize → Display → Live kiosk) over the operator preset
  // over live.css's own auto / 3vmin. Applied on mount, again once the
  // preset has arrived (initKiosk) and on theme-changed (any customizer
  // change); destroy() takes them off. Two properties, no re-layout loop.
  let kioskDisplayListening = false;
  function kioskDisplay() {
    return window.LiveKiosk.SETTINGS.display(window.SITE_CONFIG && window.SITE_CONFIG.kiosk, window.MC_KIOSK_CFG);
  }
  function applyKioskDisplay() {
    if (!kioskOn || !window.LiveKiosk || !document.body) return;
    window.LiveKiosk.applyDisplay(document.body.style, kioskDisplay());
    if (!kioskDisplayListening) { window.addEventListener('theme-changed', applyKioskDisplay); kioskDisplayListening = true; }
  }

  // #1040 M1: a kiosk link's DAGI area, {label, bounds}, once its outline
  // has loaded. The outline's fit lands here (DagiOutline fitTo) and goes to
  // the kiosk controller, which fits it with its own inset and refits on
  // resize; kept for a controller that is made later (initKiosk waits for
  // the operator preset).
  // A container size change reaches the controller through #1160's map
  // observer (observeMapContainer): Leaflet fires the resize it refits on.
  let kioskArea = null;
  // #1040 M2: the area's 60 s packet window (LiveKiosk.createRateWindow),
  // made by initKiosk for a link that names a known area; null otherwise.
  let kioskAreaRate = null;
  // #740 (owner decision 2026-12-10, "the address always decides"):
  // linkSlot: this mount's link names a Danish area, whose outline holds the
  // slot over a saved Area (not in the address) until the viewer picks an
  // Area. outlineFitted: the outline has fitted the map. init() restores the
  // saved view after its first node load only if not, as an outline fitted
  // from the cache on an in-app link comes first; one that did not fit (it
  // failed, or the link has its own view) leaves the saved view to apply.
  let linkSlot = false;
  let outlineFitted = false;
  function fitKioskArea(bounds) {
    const e = window.DagiFilter && DagiFilter.selectedEntry();
    kioskArea = { label: e ? e.label : '', bounds: bounds };
    if (kiosk) kiosk.showArea(kioskArea);
  }

  // #1055 M2: the Danish areas (DAGI) filter on Live. A link's param is
  // already the selection (the router's DagiFilter.syncFromUrl); a saved
  // choice is written into the hash, beside follow= (never in kiosk, whose
  // area is the link's only: #1040 M1). A pick or a clear reloads the map's
  // nodes and the member sets and redraws the outline; a user's pick fits
  // the map to it, and so does a link that names the area (once, #740 owner
  // decision 2026-12-10) unless it has its own view (lat/lon/zoom, a
  // followed packet); in kiosk the link's area is fitted by the kiosk.
  // #2069: the area chip under the header says which Danish area filters
  // the page (the controls panel is collapsed most of the time), in the
  // control's words ("Postnr: 2765 Smørum"); its clear is the control's,
  // a choice, so it is saved. Shown only once the config knows the code.
  function renderLiveAreaChip() {
    const chip = document.getElementById('liveAreaChip');
    if (!chip) return;
    const on = !!(window.DagiFilter && DagiFilter.selectedEntry());
    const label = document.getElementById('liveAreaChipLabel');
    const text = on ? DagiFilter.triggerLabel() : '';
    if (label && label.textContent !== text) label.textContent = text;
    if (chip.hidden === on) chip.hidden = !on;
  }
  function initLiveAreaChip(generation) {
    const btn = document.getElementById('liveAreaChipClear');
    if (!btn || !window.DagiFilter) return;
    btn.addEventListener('click', function () {
      if (!DagiFilter.clear()) return;
      // The chip is gone: focus goes to the controls, where the area is
      // picked; in fullscreen (no controls toggle) to the header bar.
      const toggle = document.getElementById('liveControlsToggle');
      const header = document.getElementById('liveHeader');
      if (toggle && toggle.getClientRects().length) { toggle.focus(); return; }
      if (header) { header.setAttribute('tabindex', '-1'); header.focus({ preventScroll: true }); }
    });
    // Once the config has checked the selection; later changes come
    // through initLiveDagi's change handler.
    DagiFilter.enabled().then(function () {
      if (generation === liveGeneration) renderLiveAreaChip();
    });
  }

  function initLiveDagi(generation) {
    linkSlot = outlineFitted = false;
    if (!window.DagiFilter) return;
    // Asked of the link before writeHash() puts a saved choice in the hash.
    linkSlot = DagiFilter.inHash(location.hash);
    const linkFit = !!window.DagiOutline && DagiOutline.fitOnLoad({
      kiosk: kioskOn,
      linkArea: linkSlot,
      ownView: !!(typeof parseViewportHash === 'function' && parseViewportHash(location.hash))
        || !!(typeof getHashParams === 'function' && window.LiveFollow && getHashParams().has(window.LiveFollow.HASH_PARAM)),
    });
    DagiFilter.writeHash();
    // #1030 M3's Share hands out a /p link that lands on #/map (a preview
    // card for Map, Nodes and Packets); Live has no card, and its own link
    // is the address bar's, so Live shows no Share (review N6).
    DagiFilter.init(document.getElementById('liveDagiFilter'), { share: false });
    if (window.DagiOutline) {
      dagiOutline = DagiOutline.create({
        L: L, map: map,
        fetchJson: function (q) {
          return fetch('/api/config/dagi/polygons?' + q)
            .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); });
        },
        decode: DagiFilter.decodeRings,
        color: function () { return cssVar('--geo-filter-color'); },
        escape: escapeHtml,
        fitTo: kioskOn ? fitKioskArea : null,
        onFit: function () { outlineFitted = true; },
      });
    }
    dagiChangeHandler = DagiFilter.onChange(function () {
      renderLiveAreaChip();
      syncLiveMemberScopes();
      renderLiveScopeNotice();
      revealLiveScopeAfterPick();
      loadNodes();
      refreshLiveBoundary(true);
      // On a phone the open controls cover the map (#740 M3b review F1).
      if (DagiFilter.polygonQuery()) collapseControlsOnPhone();
    });
    DagiFilter.ready().then(function () {
      if (generation === liveGeneration) refreshLiveBoundary(linkFit);
    });
  }

  async function init(app) {
    const generation = ++liveGeneration;
    // Only the link's kiosk=1 turns kiosk on; the preset (#968) never does.
    kioskOn = !!(window.LiveKiosk && getHashParams && window.LiveKiosk.parseKioskParams(getHashParams(), window.MC_KIOSK_CFG).kiosk);
    if (kioskOn) {
      document.body.classList.add('kiosk');
      applyKioskDisplay();
      // #883 M2: the kiosk theme (dark unless &theme=), before the first
      // paint, through app.js's non-persisting apply. After an in-place
      // remount it is still showing, with the old mount's restore. #968:
      // the preset's theme when /api/config/client has already answered.
      if (!kioskHandover) setKioskTheme(window.LiveKiosk.parseKioskParams(getHashParams(), window.MC_KIOSK_CFG).theme);
    }
    // #1055 M3: the link's areaRule=, else the mode's default.
    areaRule = ScopeMemberFilter.parseAreaRule(getHashParams ? getHashParams().get(ScopeMemberFilter.AREA_RULE_PARAM) : null, kioskOn);
    app.innerHTML = `
      <div class="live-page">
        <div id="liveMap" style="width:100%;height:100%;position:absolute;top:0;left:0;z-index:1"></div>
        <div class="live-overlay live-header" id="liveHeader" data-map-chrome>
          <div class="live-header-body" data-live-header-body id="liveHeaderBody">
            <div class="live-title">
              MESH LIVE
            </div>
          </div>
          <div class="live-header-critical" data-live-header-critical>
            <span class="live-beacon" aria-label="WebSocket connection beacon"></span>
            <div class="live-stat-pill live-stat-pill--critical"><span id="livePktCount">0</span> pkts</div>
          </div>
          <!-- #1234: stats row promoted to a direct child of .live-header so
               the counters are always visible inline on mobile (single-row
               header, no MESH LIVE label, no chart toggle). At desktop
               this also flows inline next to the title via flex. -->
          <div class="live-stats-row" data-live-stats-row>
            <div class="live-stat-pill"><span id="liveNodeCount">0</span> nodes</div>
            <div class="live-stat-pill anim-pill"><span id="liveAnimCount">0</span> active</div>
            <div class="live-stat-pill rate-pill"><span id="livePktRate">0</span>/min</div>
          </div>
          <button class="live-header-toggle" data-live-header-toggle id="liveHeaderToggle"
                  aria-expanded="false" aria-controls="liveHeaderBody"
                  aria-label="Show live stats"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg></button>

        <!-- #1205: settings toggles are children of the MESH LIVE panel
             (#liveHeader), not a free-floating .live-overlay. PR #1180
             detached them; this restores the pre-regression structure. -->
        <div class="live-controls" id="liveControls">
          <div class="live-controls-body" data-live-controls-body id="liveControlsBody">
            <div class="live-toggles">
            <label><input type="checkbox" id="liveHeatToggle" checked aria-describedby="heatDesc"> Heat</label>
            <span id="heatDesc" class="sr-only">Overlay a density heat map on the mesh nodes</span>
            <label><input type="checkbox" id="liveGhostToggle" checked aria-describedby="ghostDesc"> Inferred Hops</label>
            <span id="ghostDesc" class="sr-only">Show inferred hop markers for unknown hops</span>
            <label><input type="checkbox" id="liveRealisticToggle" aria-describedby="realisticDesc"> Realistic</label>
            <span id="realisticDesc" class="sr-only">Buffer packets by hash and animate all paths simultaneously</span>
            <label><input type="checkbox" id="liveColorHashToggle" aria-describedby="colorHashDesc"> Color by hash</label>
            <span id="colorHashDesc" class="sr-only">Color flying-packet dots and contrails by packet hash for propagation tracing</span>
            <span id="colorHashScopeNote" class="sr-only">Inactive while Color by scope is on</span>
            <label><input type="checkbox" id="liveMatrixToggle" aria-describedby="matrixDesc"> Matrix</label>
            <span id="matrixDesc" class="sr-only">Animate packet hex bytes flowing along paths like the Matrix</span>
            <label><input type="checkbox" id="liveMatrixRainToggle" aria-describedby="rainDesc"> Rain</label>
            <span id="rainDesc" class="sr-only">Matrix rain overlay — packets fall as hex columns</span>
            <label id="liveSeasonalLabel" class="live-seasonal-label" style="display:none" title="Santa: a sleigh follows a packet with a long hop"><input type="checkbox" id="liveSeasonalToggle" aria-label="Santa's sleigh" aria-describedby="seasonalDesc"> <svg class="live-seasonal-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 12.5h11a2 2 0 0 0 2-2M4.5 12.5v-2M10.5 12.5v-2M3 10.5V5h4l2 3h4v2.5Z"/></svg> Santa</label>
            <span id="seasonalDesc" class="sr-only">Santa: when a packet takes a long hop, a sleigh follows it along its route</span>
            <label id="liveSnowLabel" class="live-seasonal-label" style="display:none" title="Snow: snowfall over the map"><input type="checkbox" id="liveSnowToggle" aria-label="Snow" aria-describedby="snowDesc"> <svg class="live-seasonal-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v13M2.4 4.75l11.2 6.5M2.4 11.25l11.2-6.5M6.3 2.6 8 4.2l1.7-1.6M6.3 13.4 8 11.8l1.7 1.6"/></svg> Snow</label>
            <span id="snowDesc" class="sr-only">Snow: snowfall over the map</span>
            <label><input type="checkbox" id="liveAudioToggle" aria-describedby="audioDesc"> <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-music-note"/></svg> Audio</label>
            <span id="audioDesc" class="sr-only">Sonify packets — turn raw bytes into generative music</span>
            <label><input type="checkbox" id="liveFavoritesToggle" aria-describedby="favDesc"> ⭐ Favorites</label>
            <span id="favDesc" class="sr-only">Show only favorited and claimed nodes</span>
            <label><input type="checkbox" id="liveMultibyteToggle" aria-describedby="multibyteDesc"> Multibyte only</label>
            <span id="multibyteDesc" class="sr-only">Show only multibyte (≥2-byte path-hash) packets; hide unreliable single-byte traffic</span>
            <label><input type="checkbox" id="liveForeignToggle" checked aria-describedby="foreignDesc"> Foreign origin</label>
            <span id="foreignDesc" class="sr-only">Color a packet's route red when it originates from a node outside your configured region; darker red means more hops traveled</span>
            <label id="liveMomentsLabel" style="display:none"><input type="checkbox" id="liveMomentsToggle" aria-describedby="momentsDesc"> Moments</label>
            <span id="momentsDesc" class="sr-only">Show short cards for mesh moments: new nodes, repeaters back online, record links and the busiest repeater</span>
            <label id="liveHeardLabel" class="live-heard-label" title="Hide repeaters and rooms not heard within this window. Heard = an own advert or a flood packet the server resolved this node relaying, plus live packets since the page loaded. Adverts alone are infrequent and the interval is set per node, so a healthy repeater that relays nothing can look silent until its next advert: pick a window longer than its advert interval. Companions and sensors are never hidden. Suspended during VCR replay.">Last heard <select id="liveHeardSelect" class="live-heard-select" aria-describedby="heardDesc"></select></label>
            <span id="heardDesc" class="sr-only">Hide repeaters and rooms with no advert or relayed traffic within the chosen window. Adverts are infrequent and the interval is set per node, so a healthy repeater that relays nothing can look silent until its next advert: pick a window longer than its advert interval. Companions and sensors are never hidden. Suspended during VCR replay.</span>
            <span id="liveHeardCount" class="live-filter-count hidden" aria-live="polite"></span>
            <button type="button" id="liveFollowNextBtn" class="vcr-btn live-follow-next live-follow-next--menu" aria-pressed="false" title="Replay how the next visible packet spreads through the mesh">Follow next packet</button>
            <label id="liveGeoFilterLabel" style="display:none"><input type="checkbox" id="liveGeoFilterToggle"> Geo filter boundary</label>
            <label id="liveSelectedAreaLabel" style="display:none"><input type="checkbox" id="liveSelectedAreaToggle"> Selected area outline</label>
            </div>
            <div class="live-toggles">
              <div class="live-node-filter-wrap" style="position:relative">
                <label class="live-node-filter-hitarea">
                  <input type="text" id="liveNodeFilterInput" placeholder="Loading node filter…" disabled aria-busy="true" autocomplete="off" class="live-node-filter-input" role="combobox" aria-expanded="false" aria-owns="liveNodeFilterDropdown" aria-autocomplete="list" aria-activedescendant="">
                </label>
                <div id="liveNodeFilterDropdown" class="live-node-filter-dropdown hidden" role="listbox"></div>
                <button id="liveNodeFilterClear" class="vcr-btn" title="Clear node filter" style="display:none">×</button>
              </div>
              <div id="liveNodeFilterCount" class="live-filter-count hidden"></div>
              <!-- #998: in the node-filter row, whose 48px hit area already
                   sets its height, so the 44px button adds no row (#670). -->
              <button type="button" id="liveTvModeBtn" class="vcr-btn live-tv-btn" aria-haspopup="dialog">TV mode</button>
              <!-- #1806 part B: MeshView Wire, only when the operator turned it on. -->
              <a id="liveWireLink" class="vcr-btn live-tv-btn live-wire-link" href="#/wire" hidden>Wire</a>
            </div>
            <div id="liveRegionFilter" class="region-filter-container live-region-filter-container" aria-label="Filter live packets by IATA region"></div>
            <div id="liveAreaFilter" class="live-area-filter-container"></div>
            <!-- #1087 review N2: the DAGI control and the area rule share a row
                 on a phone (live.css), so the selector adds no row there. -->
            <div class="live-dagi-rule">
              <div id="liveDagiFilter" class="dagi-filter-container live-dagi-filter-container" style="display:none"></div>
              <div id="liveAreaRule" class="live-area-rule" role="radiogroup" aria-label="Which packets the area filters keep" hidden>
                <button type="button" role="radio" data-rule="from" aria-checked="true" tabindex="0" aria-label="From the area" title="Only adverts sent by a node in the area">From<span class="live-area-rule-more"> the area</span></button>
                <button type="button" role="radio" data-rule="touches" aria-checked="false" tabindex="-1" aria-label="Touches the area" title="Any packet whose sender, a relay on its path or the observer is in the area">Touches<span class="live-area-rule-more"> the area</span></button>
              </div>
            </div>
            <!-- #882: appended after every existing control so none of them moves
                 (the desktop row, the capped phone panel and the node-filter
                 typeahead keep their geometry, #670/#671). -->
            <div class="live-toggles live-scope-toggles">
              <!-- #1055 owner report: one line (the rule, and the count for
                   DAGI) at the start of the scope row, so a selection adds no
                   row of its own; the explanation is its title and opens under
                   "why?". The line and "why?" share a row that never wraps
                   (#1092 review F1). -->
              <div id="liveScopeNotice" class="dagi-notice live-scope-notice" role="status" hidden>
                <span class="live-scope-notice-head"><span id="liveScopeLine" class="live-scope-notice-line"><span id="liveScopeRule" class="live-scope-notice-rule"></span><span id="liveScopeCount" class="live-scope-notice-count"></span></span><button type="button" id="liveScopeWhyBtn" class="live-scope-notice-why-btn" aria-expanded="false" aria-controls="liveScopeWhy">why?</button></span>
                <span id="liveScopeWhy" class="live-scope-notice-why" hidden></span>
              </div>
              <label><input type="checkbox" id="liveColorScopeToggle" aria-describedby="colorScopeDesc"> Color by scope</label>
              <span id="colorScopeDesc" class="sr-only">Color packet routes by their scope (region). Takes precedence over Color by hash; foreign-origin red still wins</span>
              <label title="Show only scoped packets"><input type="checkbox" id="liveScopedOnlyToggle" aria-describedby="scopedOnlyDesc"> Scoped only</label>
              <span id="scopedOnlyDesc" class="sr-only">Show only scoped packets (transport routes, including an unknown scope); hide plain flood and direct packets</span>
            </div>
            <!-- #1232: "My packets", after every existing control (the #882
                 scope row included) so none of them moves (#670/#671; #1055:
                 the DAGI popover still hangs over the feed). Collapsed to one
                 narrow field while nothing is picked, it ends the scope row on
                 a wide screen; on a phone it is the last row. -->
            <div class="live-toggles live-mine-row">
              <div class="live-node-filter-wrap live-mine-wrap" id="liveMineWrap">
                <label class="live-node-filter-hitarea live-mine-hitarea"><span class="live-mine-label">My packets</span>
                  <input type="text" id="liveMineInput" class="live-node-filter-input live-mine-input" placeholder="My packets…" aria-label="My packets" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="liveMineDropdown" aria-autocomplete="list" aria-activedescendant="" aria-describedby="liveMineDesc">
                </label>
                <div id="liveMineDropdown" class="live-node-filter-dropdown hidden" role="listbox" aria-label="Your node"></div>
                <button type="button" id="liveMineClear" class="vcr-btn live-mine-clear" title="Show every packet again" aria-label="Clear My packets" hidden>×</button>
              </div>
              <span id="liveMineDesc" class="sr-only">Show only the packets your own node sent or received. Pick it from My Mesh or search by name.</span>
            </div>
            <!-- #1232: the "My packets" option, shown once a node is picked. -->
            <div class="live-toggles live-mine-possible" id="liveMinePossible" hidden>
              <label><input type="checkbox" id="liveMinePossibleToggle" aria-describedby="liveMineNote"> Include possible direct messages</label>
              <span id="liveMineNote" class="live-mine-note">Direct messages carry only the first byte of each key, which about 1 in 256 nodes share, so those matches are marked “maybe”.</span>
            </div>
            <!-- #882: phones hide the legend panel (#875), so the SCOPES list is
                 mirrored here; CSS shows it only where the legend is hidden. -->
            <div id="scopeLegendMenu" class="live-scope-legend live-scope-legend--menu" hidden>
              <h3 class="legend-title">SCOPES (last 15 min)</h3>
              <ul class="legend-list" id="scopeLegendMenuList"></ul>
            </div>
            <div class="audio-controls hidden" id="audioControls">
              <label class="audio-slider-label">Voice <select id="audioVoiceSelect" class="audio-voice-select"></select></label>
              <label class="audio-slider-label">BPM <input type="range" id="audioBpmSlider" min="40" max="300" value="120" class="audio-slider"><span id="audioBpmVal">120</span></label>
              <label class="audio-slider-label">Vol <input type="range" id="audioVolSlider" min="0" max="100" value="30" class="audio-slider"><span id="audioVolVal">30</span></label>
            </div>
          </div>
        </div>
          <!-- #2069: the Danish area in force (a link's or the saved one), with
               the control's own words and its clear; hung under the header
               like the member-loading chip, hidden while the controls (with
               the control itself) are open, and in kiosk with the header. -->
          <div id="liveAreaChip" class="live-area-chip" role="group" aria-label="Danish area filter" hidden>
            <span id="liveAreaChipLabel" class="live-area-chip-label"></span>
            <button type="button" id="liveAreaChipClear" class="live-area-chip-clear" aria-label="Clear the Danish area filter" title="Clear the Danish area filter"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          </div>
          <div id="liveMemberLoading" class="live-member-loading" role="status" hidden></div>
        </div><!-- /#liveHeader -->
        <div class="live-overlay live-feed" id="liveFeed" data-map-yield>
          <div class="panel-header">
            <button class="panel-corner-btn" data-panel="liveFeed" title="Move panel to next corner" aria-label="Move panel to next corner">◫</button>
            <span id="liveFeedHeld" class="live-feed-held" title="Feed paused while the pointer is over it; new packets show when it leaves" hidden></span>
            <button type="button" id="liveFeedFollowNextBtn" class="live-follow-next live-follow-next--feed" aria-pressed="false" title="Follow next packet: replay how the next visible packet spreads through the mesh" aria-label="Follow next packet"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-crosshair"/></svg></button>
            <button class="feed-hide-btn" id="feedHideBtn" title="Hide feed" aria-label="Hide feed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          </div>
          <div class="panel-content" aria-live="polite" aria-relevant="additions" role="log">
            <div class="live-feed-empty" aria-hidden="true">Waiting for packets…</div>
          </div>
        </div>
        <button class="feed-show-btn hidden" id="feedShowBtn" title="Show feed" aria-label="Show feed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg></button>
        <div id="nodeDetailBackdrop" class="node-detail-backdrop"></div>
        <div class="live-overlay live-node-detail hidden" id="liveNodeDetail">
          <div class="panel-header">
            <button class="panel-corner-btn" data-panel="liveNodeDetail" title="Move panel to next corner" aria-label="Move panel to next corner">◫</button>
            <button class="feed-hide-btn" id="nodeDetailClose" title="Close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          </div>
          <div class="panel-content" id="nodeDetailContent"></div>
        </div>
        <div class="live-overlay live-legend" id="liveLegend" role="region" aria-label="Map legend">
          <div class="panel-header">
            <button class="panel-corner-btn" data-panel="liveLegend" title="Move panel to next corner" aria-label="Move panel to next corner">◫</button>
            <button class="feed-hide-btn" id="legendCloseBtn" title="Hide legend" aria-label="Hide legend"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          </div>
          <div class="legend-body">
          <div class="panel-content">
          <div id="scopeLegendSection" class="live-scope-legend" hidden>
          <h3 class="legend-title">SCOPES (last 15 min)</h3>
          <ul class="legend-list" id="scopeLegendList"></ul>
          </div>
          <h3 class="legend-title">PACKET TYPES</h3>
          <ul class="legend-list">
            ${buildLegendHtml(window.PayloadLabels || null)}
          </ul>
          <h3 class="legend-title" style="margin-top:8px">NODE ROLES</h3>
          <ul class="legend-list" id="roleLegendList"></ul>
          <h3 class="legend-title" style="margin-top:8px">MARKER STYLES</h3>
          <ul class="legend-list">
            <li><span class="live-ring live-ring--repeater" aria-hidden="true"></span> Bright white ring — repeater</li>
            <li><span class="live-ring live-ring--other" aria-hidden="true"></span> Faded ring — companion / sensor / room</li>
            <li><span class="live-foreign-swatch" aria-hidden="true"></span> Red route — foreign-origin packet (darker = more hops)</li>
            <li id="liveMineLegend" hidden><span class="live-mine-maybe mine-maybe" aria-hidden="true">maybe</span> Dashed — maybe yours: direct messages carry only 1 key byte</li>
          </ul>
          </div>
          <div class="legend-scroll-rail" aria-hidden="true"><div class="legend-scroll-spacer"></div></div>
          </div>
        </div>

        <!-- VCR Bar -->
        <div class="sr-only" id="panelPositionAnnounce" aria-live="polite"></div>
        <div class="vcr-bar" id="vcrBar" data-map-chrome data-map-yield>
          <div class="vcr-controls">
            <button id="vcrRewindBtn" class="vcr-btn" title="Replay the last 1 h from its start" aria-label="Replay the last 1 h from its start">⏪</button>
            <button id="vcrPauseBtn" class="vcr-btn" title="Pause/Play" aria-label="Pause">⏸</button>
            <button id="vcrLiveBtn" class="vcr-btn vcr-live-btn" title="Jump to live" aria-label="Snap to Live">LIVE</button>
            <button id="vcrSpeedBtn" class="vcr-btn" title="Playback speed" aria-label="Speed 1x">1x</button>
            <div id="vcrMode" class="vcr-mode vcr-mode-live"><span class="vcr-live-dot"></span> LIVE</div>
          </div>
          <div class="vcr-scope-btns" role="radiogroup" aria-label="Timeline scope">
            <button class="vcr-scope-btn vcr-scope-btn--touch-overflow active" data-scope="3600000" role="radio" aria-checked="true" aria-label="Scope 1 hour">1h</button>
            <button class="vcr-scope-btn vcr-scope-btn--touch-overflow" data-scope="21600000" role="radio" aria-checked="false" aria-label="Scope 6 hours">6h</button>
            <button class="vcr-scope-btn vcr-scope-btn--overflow" data-scope="43200000" role="radio" aria-checked="false" aria-label="Scope 12 hours">12h</button>
            <button class="vcr-scope-btn vcr-scope-btn--overflow" data-scope="86400000" role="radio" aria-checked="false" aria-label="Scope 24 hours">24h</button>
            <!-- #1234: at ≤640px buttons marked .vcr-scope-btn--overflow are
                 hidden and surfaced via this More dropdown instead; on a
                 touch phone .vcr-scope-btn--touch-overflow too (#1565). -->
            <div class="vcr-scope-more-wrap" data-vcr-scope-more-wrap>
              <button type="button" class="vcr-scope-btn vcr-scope-more" data-vcr-scope-more
                      aria-haspopup="true" aria-expanded="false" aria-controls="vcrScopeMoreMenu"
                      aria-label="More timeline scopes">More ▾</button>
              <div class="vcr-scope-more-menu" id="vcrScopeMoreMenu" role="menu" hidden></div>
            </div>
          </div>
          <div class="vcr-timeline-container">
            <canvas id="vcrTimeline" class="vcr-timeline"></canvas>
            <div id="vcrPlayhead" class="vcr-playhead"></div>
            <div id="vcrTimeTooltip" class="vcr-time-tooltip hidden"></div>
          </div>
          <div class="vcr-lcd">
            <div class="vcr-lcd-row vcr-lcd-mode" id="vcrLcdMode">LIVE</div>
            <canvas id="vcrLcdCanvas" class="vcr-lcd-canvas" width="200" height="32" role="img" aria-label="VCR time display"></canvas>
            <div class="vcr-lcd-row vcr-lcd-pkts" id="vcrLcdPkts"></div>
          </div>
          <div id="vcrPrompt" class="vcr-prompt hidden"></div>
          <div id="vcrPageStatus" class="vcr-page-status" role="status" aria-live="polite" hidden></div>
        </div>
      </div>`;

    // The persisted view toggles are restored and wired before the first
    // await (#88, #125): see wireLiveControls().
    wireLiveControls();
    // #1111 M3: hung under the header, so it follows it (fullscreen, phone).
    if (window.PropagationBadge) liftedBadge = PropagationBadge.mount(document.getElementById('liveHeader'), { variant: 'live' });

    // #1905: the header toggle, the panel corners and the narrow-screen
    // listener are bound here too, before the first await, not after the
    // map defaults answer: a slow /api/config/map left the page showing
    // buttons that did nothing (the same fault as #1903 for the nodes).
    // The settings toggle is a Leaflet control and only exists with the
    // map, so it is wired by the second call, where it used to be.
    // Initialize panel corner positions (#608 M0); the drag manager, bound
    // later, restores dragged positions on top of these.
    initPanelPositions();

    wireLiveCollapseToggles();

    // Fetch configurable map defaults (#115)
    let mapCenter = [37.45, -122.0];
    let mapZoom = 9;
    // #2038: the replay bar, the panel button and everything after the map
    // are drawn at once; they do not wait for a slow /api/config/map. A prompt
    // answer sets the first view as before; one that takes longer than
    // MAP_CONFIG_WAIT_MS is applied when it comes, to a map nobody has moved.
    const readMapCfg = (cfg) => !cfg ? null : {
      center: Array.isArray(cfg.center) && cfg.center.length === 2 ? cfg.center : null,
      zoom: typeof cfg.zoom === 'number' ? cfg.zoom : null,
    };
    const mapCfgPromise = fetch('/api/config/map').then(r => r.json()).then(readMapCfg).catch(() => null);
    const earlyCfg = await Promise.race([mapCfgPromise, new Promise(r => setTimeout(() => r(null), MAP_CONFIG_WAIT_MS))]);
    if (earlyCfg && earlyCfg.center) mapCenter = earlyCfg.center;
    if (earlyCfg && earlyCfg.zoom != null) mapZoom = earlyCfg.zoom;

    if (generation !== liveGeneration) return;

    // #1709: URL hash lat/lon/zoom is the highest-precedence viewport source.
    // Applied here so the very first setView() lands at the requested viewport
    // (avoids a visible recenter from default → URL after init).
    const initVp = (typeof parseViewportHash === 'function')
      ? parseViewportHash(location.hash) : null;
    if (initVp) {
      mapCenter = [initVp.lat, initVp.lon];
      mapZoom = initVp.zoom;
    }
    // A late config answer (#2038) may only set the view when no link and no
    // saved view chose it. Kiosk never restores the saved view (#883), so
    // there a saved view does not stop the late answer.
    const viewIsDefault = !initVp && (kioskOn || !localStorage.getItem('live-map-view'));

    map = L.map('liveMap', {
      zoomControl: false,
      attributionControl: false,
      zoomAnimation: true,
      markerZoomAnimation: true,
      preferCanvas: true
    }).setView(mapCenter, mapZoom);
    observeMapContainer();
    if (viewIsDefault && !earlyCfg) {
      let viewMoved = false; // anything but the late answer moved the map
      map.on('movestart', () => { if (!applyingLateCfg && !_fittingMap) viewMoved = true; });
      // A gesture is under way before the map reports a move: a held mouse
      // button or finger (no movement yet), a held arrow key, the wheel before
      // its zoom starts, a pinch. The late answer must not take the map out of
      // the visitor's hands, so any of these counts as "moved".
      const gestureEl = map.getContainer();
      // A press on a control drawn over the map (a button, a link, a form
      // field, a Leaflet control) is not a gesture on the map.
      const notMapGesture = 'button, a, input, select, textarea, .leaflet-control';
      ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'keydown'].forEach(ev =>
        gestureEl.addEventListener(ev, (e) => {
          if (e.target && e.target.closest && e.target.closest(notMapGesture)) return;
          viewMoved = true;
        }, { capture: true, passive: true }));
      mapCfgPromise.then(c => {
        if (!c || generation !== liveGeneration || !map || outlineFitted || viewMoved || (!c.center && c.zoom == null)) return;
        applyingLateCfg = true;
        try { map.setView(c.center || map.getCenter(), c.zoom != null ? c.zoom : map.getZoom(), { animate: false }); }
        finally { applyingLateCfg = false; }
      });
    }
    // #1273, #1280: on a short landscape screen the feed and the VCR bar
    // (data-map-yield) give way to a map popup they would cover, until the
    // popup closes; on a taller one nothing gives way, and the bar pads the
    // popup as chrome. The map credit on the bar never gives way (provider
    // terms): it drops to the map's bottom edge while the bar is away
    // (live.css), and a fitted popup ends above it.
    if (window.MapChromeFit) window.MapChromeFit.yieldToPopups(map);

    // 1. Create a custom pane for high-performance canvas animations
    map.createPane('animationsPane');

    // ARCHITECTURE NOTE - dual animation panes (#1514 S7):
    // Leaflet's default pane z-indexes:
    //   overlayPane: 400 (vector paths)
    //   markerPane:  600 (static node dots)
    //   tooltipPane: 650 (hover labels)
    //   popupPane:   700 (click details)
    //
    // We sandwich TWO panes between markerPane and tooltipPane on purpose:
    //   - 'animationsPane' (z=625): the canvas engine for in-flight packet
    //     animations and the post-flight fading polylines (#1514 M2). Sits
    //     ABOVE static node markers (so packets visibly fly over nodes) but
    //     UNDER tooltips/popups so hover/click affordances always win.
    //   - 'liveAnimPane' (z=650, created below): legacy SVG layer used by
    //     drawMatrixLine/animatePath/pulseNode/ghostMarkers (everything that
    //     hasn't been ported to the canvas engine yet). Kept just above
    //     animationsPane so SVG-based effects stack on top of canvas trails.
    //
    // Future work (#1514 out-of-scope): port the remaining SVG paths to the
    // canvas engine and collapse to a single pane.
    map.getPane('animationsPane').style.zIndex = 625;

    // Ensure mouse events pass through to the markers/map below
    map.getPane('animationsPane').style.pointerEvents = 'none';

    // 2. Create the canvas and inject into the pane
    animCanvas = document.createElement('canvas');
    // Leaflet uses translate3d for positioning, so we use absolute positioning but rely on L.DomUtil
    animCanvas.style.cssText = 'position:absolute; pointer-events:none;';

    map.getPane('animationsPane').appendChild(animCanvas);
    animCtx = animCanvas.getContext('2d');

    // 3. The Leaflet-native positioning function
    function updateAnimCanvas() {
      if (!animCanvas || !map) return;

      // Add a 20% buffer around the visible screen to prevent clipping during short pans
      const size = map.getSize();
      const padX = Math.round(size.x * 0.2);
      const padY = Math.round(size.y * 0.2);

      const w = size.x + padX * 2;
      const h = size.y + padY * 2;

    // Cap the backing-store DPR. The animation canvas is ~1.4x the screen area
    // (20% pad per side); at native devicePixelRatio 2-3 that means clearing and
    // redrawing 5-12x the screen's pixels every frame. Capping at 1.5 keeps lines
    // crisp while cutting per-frame fill cost by up to ~4x on hi-DPI displays.
    const dpr = Math.min(window.devicePixelRatio || 1, ANIM_MAX_DPR);

      // Updating width/height automatically clears the canvas
      animCanvas.width = w * dpr;
      animCanvas.height = h * dpr;
      animCanvas.style.width = w + 'px';
      animCanvas.style.height = h + 'px';

      animCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Find the absolute pixel bounds of the current viewport
      const pixelBounds = map.getPixelBounds();
      // Pad the bounds by 20% on all sides
      const min = pixelBounds.min.subtract([padX, padY]);

      // Convert absolute pixel coordinates to Layer points (relative to the pane)
      canvasTopLeft = min.subtract(map.getPixelOrigin());

      // Let Leaflet position the canvas inside the pane using CSS transforms
      L.DomUtil.setPosition(animCanvas, canvasTopLeft);
    }

    let _cullRAF = null;
    function cullMarkers() {
      if (!map || !nodesLayer) return;
      if (_cullRAF) return; // Skip if a cull is already queued for this frame

      _cullRAF = requestAnimationFrame(() => {
        _cullRAF = null;
        if (!map || !nodesLayer) return;

        let bounds;
        try { bounds = map.getBounds().pad(0.5); } catch (e) { return; }

        for (const key in nodeMarkers) {
          const marker = nodeMarkers[key];
          const isVisible = !marker._heardHidden && bounds.contains(marker.getLatLng());
          const hasLayer = nodesLayer.hasLayer(marker);

          if (isVisible && !hasLayer) nodesLayer.addLayer(marker);
          else if (!isVisible && hasLayer) nodesLayer.removeLayer(marker);
        }
      });
    }

    // 4. Hook into Leaflet's transition-end events
    map.on('moveend zoomend resize', () => {
      updateAnimCanvas();
      cullMarkers();
    });
    updateAnimCanvas();
    cullMarkers();

    // #1514 M1+S10 — DPR change handling.
    //
    // matchMedia(`(resolution: ${dpr}dppx)`) is a STRICT-MATCH query: it only
    // fires when the current DPR stops matching. After it fires, we must rebind
    // a new MQL keyed to the new DPR. Older code did remove → re-add inside a
    // try/finally which was fragile (a throw in updateAnimCanvas would still
    // re-bind, and a synchronous re-entry between remove and add could lose
    // the handler). The {once: true} pattern below removes the listener
    // atomically before our handler runs, so re-binding is race-free.
    function _rebindDPRListener() {
      if (_dprMedia && _dprChangeHandler) {
        try { _dprMedia.removeEventListener('change', _dprChangeHandler); } catch (_) {}
      }
      _dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      _dprChangeHandler = () => {
        updateAnimCanvas();
        _rebindDPRListener();
      };
      _dprMedia.addEventListener('change', _dprChangeHandler, { once: true });
    }
    _rebindDPRListener();

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
      (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    // #1420 — multi-provider dark-tile picker. Light mode unchanged.
    let _liveDarkRefLayer = null;
    // #332 — every tile URL and attribution comes from the configured
    // dark/light provider. The old body hard-coded CARTO in three places
    // (the light-mode url fallback, the 'carto-dark' registry fallback and
    // the '© OpenStreetMap © CartoDB' credit), so a map on an instance
    // configured for Esri/OpenTopoMap still fetched keyless CARTO tiles —
    // which have been stamped "API KEY REQUIRED" since August 2026.
    function _liveResolveTile(dark) {
      // Preferred path: the registry's single resolver. It picks the
      // provider for this theme and invokes lazy `url` functions, so url
      // AND attribution always come from the configured provider.
      // #741 M1b: a WMS style has no url, only its `wms` descriptor.
      if (typeof window.MC_getTileSpec === 'function') {
        const s = window.MC_getTileSpec(dark ? 'dark' : 'light');
        if (s && (s.url || s.wms)) {
          return { url: s.url, wms: s.wms || null, attribution: s.attribution || '© OpenStreetMap contributors', refUrl: s.refUrl || null };
        }
      }
      // Legacy/partial registry: accessors without getTileSpec.
      const reg = window.MC_TILE_PROVIDERS || {};
      const getId = dark ? window.MC_getDarkTileProvider : window.MC_getLightTileProvider;
      const id = (typeof getId === 'function') ? getId() : null;
      const p = (id && reg[id]) || {};
      return {
        url: (typeof p.url === 'function' ? p.url() : p.url) || (typeof p.baseUrl === 'function' ? p.baseUrl() : p.baseUrl) || (dark ? TILE_DARK : TILE_LIGHT),
        attribution: p.attribution || '© OpenStreetMap contributors',
        refUrl: p.refUrl || null
      };
    }
    const liveAutoLayerGroup = L.layerGroup().addTo(map);

    function _liveSyncDarkTiles(dark) {
      // #839 — never against a map destroy() has removed.
      if (!map) return;
      const r = _liveResolveTile(dark);
      // #741 M1b — in place for a template, a swapped layer to or from WMS.
      // The registry swaps the credit in Live's attribution control too (#1033).
      tileLayer = window.MC_syncBaseLayer(liveAutoLayerGroup, tileLayer, r, { maxZoom: 19 });
      if (dark && r.refUrl) {
        if (!_liveDarkRefLayer) {
          _liveDarkRefLayer = window.MC_createBaseLayer({ url: r.refUrl, attribution: r.attribution }, { maxZoom: 19 }).addTo(liveAutoLayerGroup);
        } else {
          _liveDarkRefLayer.setUrl(r.refUrl);
          if (!liveAutoLayerGroup.hasLayer(_liveDarkRefLayer)) _liveDarkRefLayer.addTo(liveAutoLayerGroup);
        }
      } else if (_liveDarkRefLayer) {
        liveAutoLayerGroup.removeLayer(_liveDarkRefLayer);
        _liveDarkRefLayer = null;
      }
      if (typeof window.MC_applyTileFilter === 'function') window.MC_applyTileFilter();
      // #1420 parity with map.js — refresh visible attribution credit after provider swap.
      // Make sure the map is loaded before trying to update the ui
      if (map && map.attributionControl) {
        try { map.attributionControl._update && map.attributionControl._update(); } catch (_) {}
      }
    }
    const _liveInitTile = _liveResolveTile(isDark);
    // #741 M1a — same shared factory as the Map page.
    let tileLayer = window.MC_createBaseLayer(_liveInitTile, { maxZoom: 19 }).addTo(liveAutoLayerGroup);
    if (isDark && _liveInitTile.refUrl) {
      _liveDarkRefLayer = window.MC_createBaseLayer({ url: _liveInitTile.refUrl, attribution: _liveInitTile.attribution }, { maxZoom: 19 }).addTo(liveAutoLayerGroup);
    }
    if (typeof window.MC_applyTileFilter === 'function') window.MC_applyTileFilter();
  
    // Add Zoom Control
    L.control.zoom({ position: 'topright' }).addTo(map);

    // Add Layer Control, passing 'topright' to put it on the right
    if (typeof window.MC_createLayerControl === 'function') {
      window.MC_createLayerControl(map, liveAutoLayerGroup, 'topright');
    }
    // #723 M2: click-for-info on the monuments overlay. Live has no map
    // click mode of its own; markers and clickable paths win by target.
    if (window.HeritageInfo) window.HeritageInfo.attach(map);

    // Add custom Leaflet Control for Fullscreen
    const LiveFullscreenControl = L.Control.extend({
      options: { position: 'topright' },
      onAdd: function() {
        const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control live-leaflet-toggle');
        const btn = L.DomUtil.create('a', '', container);
        btn.href = 'javascript:void(0)';
        btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrows-out"/></svg>';
        btn.id = 'liveFullscreenToggle';
        btn.title = 'Fullscreen (F)';
        btn.setAttribute('aria-label', 'Toggle fullscreen');
        btn.setAttribute('role', 'button');
        btn.setAttribute('aria-pressed', 'false');
        L.DomEvent.disableClickPropagation(btn);
        return container;
      }
    });
    map.addControl(new LiveFullscreenControl());

    // Add custom Leaflet Control for Settings
    const LiveSettingsControl = L.Control.extend({
      options: { position: 'topright' },
      onAdd: function() {
        const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control live-leaflet-toggle');
        const btn = L.DomUtil.create('a', 'live-controls-toggle', container);
        btn.href = 'javascript:void(0)';
        btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-gear"/></svg>';
        btn.id = 'liveControlsToggle';
        btn.setAttribute('data-live-controls-toggle', '');
        btn.title = 'Settings';
        btn.setAttribute('aria-label', 'Show live controls');
        btn.setAttribute('role', 'button');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-controls', 'liveControlsBody');
        L.DomEvent.disableClickPropagation(btn);
        return container;
      }
    });
    map.addControl(new LiveSettingsControl());

    // #875: legend toggle lives in the same stack, under Fullscreen and Settings.
    const LiveLegendControl = L.Control.extend({
      options: { position: 'topright' },
      onAdd: function() {
        const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control live-leaflet-toggle live-legend-toggle-ctl');
        const btn = L.DomUtil.create('a', '', container);
        btn.href = 'javascript:void(0)';
        btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-palette"/></svg>';
        btn.id = 'legendToggleBtn';
        btn.title = 'Hide legend';
        btn.setAttribute('aria-label', 'Hide legend');
        btn.setAttribute('role', 'button');
        btn.setAttribute('aria-controls', 'liveLegend');
        btn.setAttribute('aria-expanded', 'true');
        L.DomEvent.disableClickPropagation(btn);
        return container;
      }
    });
    map.addControl(new LiveLegendControl());
    initPanelReserveTracker(); // #1055: the panel stops short of these controls



    // Swap tiles when theme changes
    // #839 — stored and disconnected in destroy(): <html> outlives the page.
    if (_themeObs) _themeObs.disconnect();
    _themeObs = new MutationObserver(function () {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark' ||
        (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      _liveSyncDarkTiles(dark);
    });
    _themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // #1420 — re-render on customizer change.
    // #428 — stored and removed in destroy(): window outlives the page.
    _onTileProviderChanged = function (e) {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark' ||
        (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      if (e && e.detail && e.detail.type && e.detail.type !== (dark ? 'dark' : 'light')) return;
      _liveSyncDarkTiles(dark);
    };
    window.addEventListener('mc-tile-provider-changed', _onTileProviderChanged);

    // #1485 — animations + trails need their own pane above markerPane.
    // PR #1334 moved node markers from L.circleMarker (overlayPane @ 400)
    // to L.marker+divIcon (markerPane @ 600); animations stayed in the
    // default overlayPane and were occluded by every node marker. Custom
    // pane @ 650 puts them strictly above all nodes. (tooltipPane shares
    // 650 — tooltips are user-triggered, harmless to share.)
    map.createPane('liveAnimPane');
    map.getPane('liveAnimPane').style.zIndex = 650;
    // Pointer-events default to none so the pane doesn't steal clicks
    // from the marker pane underneath (clickablePathsLayer handles that).
    map.getPane('liveAnimPane').style.pointerEvents = 'none';

    nodesLayer = L.layerGroup().addTo(map);
    pathsLayer = L.layerGroup({ pane: 'liveAnimPane' }).addTo(map);
    animLayer = L.layerGroup({ pane: 'liveAnimPane' }).addTo(map);
    clickablePathsLayer = L.layerGroup().addTo(map);

    injectSVGFilters();
    AreaFilter.init(document.getElementById('liveAreaFilter'));
    areaNodesChangeHandler = AreaFilter.onChange(function () {
      syncLiveMemberScopes();
      renderLiveScopeNotice();
      revealLiveScopeAfterPick();
      loadNodes();
    });
    initLiveDagi(generation);
    initLiveAreaChip(generation);
    wireAreaRule();
    // #1903: the node list loads while the controls are bound and their
    // saved state applied, so they work from the first paint. It starts
    // here as before (after the DAGI check is armed); the socket, the
    // replay and the effects that need the nodes still wait for it below.
    loadNodes();
    initResizeHandler();
    initLegendScrollRail();

    // Region filter (#1045): dropdown of observer IATA regions
    (function initLiveRegionFilter() {
      var rfEl = document.getElementById('liveRegionFilter');
      if (!rfEl || !window.RegionFilter) return;
      RegionFilter.init(rfEl, { dropdown: true });
      regionFilterChangeHandler = RegionFilter.onChange(function() {
        // #1108 — when the region selection changes, reload visible map
        // nodes so non-region nodes disappear (or reappear) immediately.
        // The packet feed already filters live via packetMatchesRegion.
        try { loadNodes(); } catch (e) { /* loadNodes not yet defined during init order edge cases */ }
      });
      // #1108 — "Show all nodes (faded)" sub-toggle, sibling to the region
      // dropdown. Off by default = hide non-region nodes; on = legacy
      // show-everything behavior.
      (function initShowAllNodesToggle() {
        if (!window.RegionShowAll) return;
        var wrap = document.createElement('label');
        wrap.className = 'live-show-all-region-nodes';
        wrap.title = 'When a region is selected, show every node on the map (legacy behavior). Off = hide non-region nodes.';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = 'liveShowAllRegionNodes';
        cb.checked = RegionShowAll.get();
        wrap.appendChild(cb);
        wrap.appendChild(document.createTextNode(' Show all nodes'));
        rfEl.parentNode.insertBefore(wrap, rfEl.nextSibling);
        cb.addEventListener('change', function() {
          RegionShowAll.set(cb.checked);
          try { loadNodes(); } catch (e) { }
        });
      })();
    })();

    // Node filter input — autocomplete-as-you-type (#1110)
    const nodeFilterInput = document.getElementById('liveNodeFilterInput');
    const nodeFilterClear = document.getElementById('liveNodeFilterClear');
    const nodeFilterDropdown = document.getElementById('liveNodeFilterDropdown');
    if (nodeFilterInput) {
      // Restore from URL param or localStorage
      // #883: ignored in kiosk, which shows the whole mesh.
      const urlNode = !kioskOn && getHashParams && getHashParams().get('node');
      if (urlNode) setNodeFilter(urlNode.split(',').map(s => s.trim()).filter(Boolean));
      else if (nodeFilterKeys.length) updateNodeFilterUI();

      let activeIdx = -1;
      let suggestionRequest = 0;

      function hideDropdown() {
        suggestionRequest++;
        if (!nodeFilterDropdown) return;
        nodeFilterDropdown.classList.add('hidden');
        nodeFilterDropdown.innerHTML = '';
        nodeFilterInput.setAttribute('aria-expanded', 'false');
        nodeFilterInput.setAttribute('aria-activedescendant', '');
        activeIdx = -1;
      }

      function applyFilterFromInput(rawValue) {
        // Treat input as a single substring query rather than a list of pubkeys.
        // setNodeFilter accepts pubkeys/prefixes/names; commit raw for live filtering.
        const val = (rawValue || '').trim();
        setNodeFilter(val ? [val] : []);
        setLiveHashParam('node', val);
      }

      function selectSuggestion(opt) {
        const key = opt.getAttribute('data-key') || '';
        const name = opt.getAttribute('data-name') || key;
        nodeFilterInput.value = name;
        // Filter by pubkey prefix when available — most precise.
        setNodeFilter(key ? [key] : (name ? [name] : []));
        setLiveHashParam('node', key);
        hideDropdown();
      }

      const escapeHtmlLocal = (typeof escapeHtml === 'function') ? escapeHtml : function (s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
          return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
        });
      };

      async function fetchSuggestions(q) {
        if (!nodeFilterDropdown) return;
        if (document.activeElement !== nodeFilterInput) return;
        if (!q || q.length < 1) { hideDropdown(); return; }
        const request = ++suggestionRequest;
        const isCurrent = () => generation === liveGeneration && request === suggestionRequest &&
          document.activeElement === nodeFilterInput;
        try {
          const resp = await fetch('/api/nodes/search?q=' + encodeURIComponent(q));
          if (!isCurrent()) return;
          if (!resp.ok) { hideDropdown(); return; }
          const data = await resp.json();
          if (!isCurrent()) return;
          const nodes = (data && data.nodes) || [];
          if (!nodes.length) { hideDropdown(); return; }
          nodeFilterDropdown.innerHTML = nodes.map(function (n, i) {
            const name = n.name || (n.public_key ? n.public_key.slice(0, 8) : '?');
            const pkShort = n.public_key ? n.public_key.slice(0, 8) : '';
            return '<div class="live-node-filter-option" id="liveNodeFilterOpt-' + i +
              '" role="option" data-key="' + escapeHtmlLocal(n.public_key || '') +
              '" data-name="' + escapeHtmlLocal(name) + '">' +
              escapeHtmlLocal(name) +
              ' <span style="color:var(--text-muted);font-size:0.8em">' + escapeHtmlLocal(pkShort) + '</span></div>';
          }).join('');
          nodeFilterDropdown.classList.remove('hidden');
          nodeFilterInput.setAttribute('aria-expanded', 'true');
          nodeFilterDropdown.dispatchEvent(new Event('live-menu-open', { bubbles: true }));
          nodeFilterDropdown.querySelectorAll('.live-node-filter-option').forEach(function (opt) {
            opt.addEventListener('mousedown', function (ev) {
              // Use mousedown so we run before blur hides the dropdown.
              ev.preventDefault();
              selectSuggestion(opt);
            });
          });
        } catch (_) { if (isCurrent()) hideDropdown(); }
      }

      const debouncedInput = debounce(function (e) {
        if (generation !== liveGeneration) return;
        const v = e.target.value.trim();
        // Apply live filter immediately as user types (no Enter required).
        applyFilterFromInput(v);
        fetchSuggestions(v);
      }, 200);

      nodeFilterInput.addEventListener('input', function (e) {
        suggestionRequest++;
        debouncedInput(e);
      });

      nodeFilterInput.addEventListener('keydown', function (e) {
        const opts = nodeFilterDropdown ? nodeFilterDropdown.querySelectorAll('.live-node-filter-option') : [];
        if (e.key === 'Enter') {
          // Critical: prevent any default form submission / navigation behavior.
          e.preventDefault();
          if (opts.length && activeIdx >= 0 && opts[activeIdx]) {
            selectSuggestion(opts[activeIdx]);
          } else {
            // Just commit current text as a filter and close the dropdown.
            applyFilterFromInput(nodeFilterInput.value);
            hideDropdown();
          }
          return;
        }
        if (!opts.length || (nodeFilterDropdown && nodeFilterDropdown.classList.contains('hidden'))) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          activeIdx = Math.min(activeIdx + 1, opts.length - 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          activeIdx = Math.max(activeIdx - 1, 0);
        } else if (e.key === 'Escape') {
          hideDropdown();
          return;
        } else {
          return;
        }
        opts.forEach(function (o, i) {
          o.classList.toggle('live-node-filter-active', i === activeIdx);
          o.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
        });
        if (activeIdx >= 0 && opts[activeIdx]) {
          nodeFilterInput.setAttribute('aria-activedescendant', opts[activeIdx].id);
          opts[activeIdx].scrollIntoView({ block: 'nearest' });
        }
      });

      nodeFilterInput.addEventListener('blur', function () {
        suggestionRequest++;
        // Slight delay so click on a suggestion can register first.
        setTimeout(hideDropdown, 150);
      });
    }
    if (nodeFilterClear) {
      nodeFilterClear.addEventListener('click', () => {
        if (nodeFilterInput) nodeFilterInput.value = '';
        setNodeFilter([]);
        // Drop the ?node param without re-running the SPA route handler.
        setLiveHashParam('node', '');
      });
    }
    if (nodeFilterInput) {
      nodeFilterInput.placeholder = 'Filter by node…';
      nodeFilterInput.setAttribute('aria-busy', 'false');
      nodeFilterInput.disabled = false;
    }

    // Geo filter overlay
    (async function () {
      try {
        const gf = await api('/config/geo-filter', { ttl: 3600 });
        if (generation !== liveGeneration) return; // left while it loaded (#1903)
        if (!gf || !gf.polygon || gf.polygon.length < 3) return;
        const geoColor = cssVar('--geo-filter-color') || '#3b82f6';
        const latlngs = gf.polygon.map(function (p) { return [p[0], p[1]]; });
        const innerPoly = L.polygon(latlngs, {
          color: geoColor, weight: 2, opacity: 0.8,
          fillColor: geoColor, fillOpacity: 0.08
        });
        const bufferPoly = gf.bufferKm > 0 ? (function () {
          let cLat = 0, cLon = 0;
          gf.polygon.forEach(function (p) { cLat += p[0]; cLon += p[1]; });
          cLat /= gf.polygon.length; cLon /= gf.polygon.length;
          const cosLat = Math.cos(cLat * Math.PI / 180);
          const outer = gf.polygon.map(function (p) {
            const dLatM = (p[0] - cLat) * 111000;
            const dLonM = (p[1] - cLon) * 111000 * cosLat;
            const dist = Math.sqrt(dLatM * dLatM + dLonM * dLonM);
            if (dist === 0) return [p[0], p[1]];
            const scale = (gf.bufferKm * 1000) / dist;
            return [p[0] + dLatM * scale / 111000, p[1] + dLonM * scale / (111000 * cosLat)];
          });
          return L.polygon(outer, {
            color: geoColor, weight: 1.5, opacity: 0.4, dashArray: '6 4',
            fillColor: geoColor, fillOpacity: 0.04
          });
        })() : null;
        geoFilterLayer = L.layerGroup(bufferPoly ? [bufferPoly, innerPoly] : [innerPoly]);
        const label = document.getElementById('liveGeoFilterLabel');
        if (label) label.style.display = '';
        const el = document.getElementById('liveGeoFilterToggle');
        if (el) {
          const saved = localStorage.getItem('meshcore-map-geo-filter');
          if (saved === 'true') { el.checked = true; geoFilterLayer.addTo(map); }
          el.addEventListener('change', function (e) {
            localStorage.setItem('meshcore-map-geo-filter', e.target.checked);
            if (e.target.checked) { geoFilterLayer.addTo(map); } else { map.removeLayer(geoFilterLayer); }
          });
        }
      } catch (e) { /* no geo filter configured */ }
    })();

    // Selected area outline — distinct from the geo filter boundary above:
    // this draws whichever area is currently picked via the "Area: X ▾"
    // dropdown (AreaFilter, shared with Nodes/Map/Analytics), not
    // necessarily the homeArea-linked geo_filter. Falls back to a plain
    // box when the area has no polygon. Only one area can be selected at
    // a time (AreaFilter is single-select), so at most one outline shows.
    (function () {
      var areaColor = cssVar('--geo-filter-color') || '#3b82f6';
      var areaPolygonsCache = null;
      async function fetchAreaPolygons() {
        if (areaPolygonsCache) return areaPolygonsCache;
        try {
          areaPolygonsCache = await api('/config/areas/polygons', { ttl: 3600 });
        } catch (e) {
          areaPolygonsCache = [];
        }
        return areaPolygonsCache;
      }
      function latLngsFor(entry) {
        if (entry.polygon && entry.polygon.length >= 3) {
          return entry.polygon.map(function (p) { return [p[0], p[1]]; });
        }
        if (entry.latMin != null && entry.latMax != null && entry.lonMin != null && entry.lonMax != null) {
          return [
            [entry.latMin, entry.lonMin], [entry.latMin, entry.lonMax],
            [entry.latMax, entry.lonMax], [entry.latMax, entry.lonMin],
          ];
        }
        return null;
      }
      // #1055 M2: the layer is made here and drawn by refreshLiveBoundary,
      // which gives the slot to it over a DAGI outline.
      async function refresh() {
        if (selectedAreaLayer) { map.removeLayer(selectedAreaLayer); selectedAreaLayer = null; }
        var key = AreaFilter.getSelected();
        areaOutlinePending = !!key;
        if (!key) { refreshLiveBoundary(false); return; }
        var areas = await fetchAreaPolygons();
        if (!map || generation !== liveGeneration) return; // #1903
        areaOutlinePending = false;
        if (_controlsRefit) _controlsRefit(); // the pick's rows are in (#1092 review N2)
        var entry = areas.find(function (a) { return a.key === key; });
        var latlngs = entry && latLngsFor(entry);
        if (latlngs) {
          selectedAreaLayer = L.polygon(latlngs, {
            color: areaColor, weight: 2, opacity: 0.8, dashArray: '2 4',
            fillColor: areaColor, fillOpacity: 0.06
          });
        }
        refreshLiveBoundary(false);
      }
      var checkbox = document.getElementById('liveSelectedAreaToggle');
      if (checkbox) {
        checkbox.addEventListener('change', function (e) {
          localStorage.setItem('meshcore-map-selected-area-outline', e.target.checked);
          refreshLiveBoundary(false);
        });
      }
      // A viewer's Area pick takes the slot back from the link's area.
      areaOutlineChangeHandler = AreaFilter.onChange(function () { linkSlot = false; refresh(); });
      refresh();
    })();

    // Audio toggle
    const audioToggle = document.getElementById('liveAudioToggle');
    const audioControls = document.getElementById('audioControls');
    const bpmSlider = document.getElementById('audioBpmSlider');
    const bpmVal = document.getElementById('audioBpmVal');
    const volSlider = document.getElementById('audioVolSlider');
    const volVal = document.getElementById('audioVolVal');

    if (window.MeshAudio) {
      MeshAudio.restore();
      audioToggle.checked = MeshAudio.isEnabled();
      if (MeshAudio.isEnabled()) audioControls.classList.remove('hidden');
      bpmSlider.value = MeshAudio.getBPM();
      bpmVal.textContent = MeshAudio.getBPM();
      volSlider.value = Math.round(MeshAudio.getVolume() * 100);
      volVal.textContent = Math.round(MeshAudio.getVolume() * 100);

      // Populate voice selector
      const voiceSelect = document.getElementById('audioVoiceSelect');
      const voices = MeshAudio.getVoiceNames();
      voices.forEach(v => {
        const opt = document.createElement('option');
        opt.value = v; opt.textContent = v;
        voiceSelect.appendChild(opt);
      });
      voiceSelect.value = MeshAudio.getVoiceName() || voices[0] || '';
      voiceSelect.addEventListener('change', (e) => MeshAudio.setVoice(e.target.value));
      
      if (voices.length <= 1) {
        voiceSelect.parentElement.style.display = 'none';
      }
    }

    audioToggle.addEventListener('change', (e) => {
      if (window.MeshAudio) {
        MeshAudio.setEnabled(e.target.checked);
        audioControls.classList.toggle('hidden', !e.target.checked);
      }
    });
    bpmSlider.addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      bpmVal.textContent = v;
      if (window.MeshAudio) MeshAudio.setBPM(v);
    });
    volSlider.addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      volVal.textContent = v;
      if (window.MeshAudio) MeshAudio.setVolume(v / 100);
    });

    // Feed show/hide
    const feedEl = document.getElementById('liveFeed');
    wireFeedHold(feedEl);
    // Keyboard support for feed items (event delegation)
    feedEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const item = e.target.closest('.live-feed-item');
        if (item) { e.preventDefault(); item.click(); }
      }
    });
    const feedHideBtn = document.getElementById('feedHideBtn');
    const feedShowBtn = document.getElementById('feedShowBtn');
    if (localStorage.getItem('live-feed-hidden') === 'true') {
      feedEl.classList.add('hidden');
      feedShowBtn.classList.remove('hidden');
    }
    feedHideBtn.addEventListener('click', () => {
      releaseFeedHold(); // a hidden panel gets no pointerleave
      feedEl.classList.add('hidden'); feedShowBtn.classList.remove('hidden');
      localStorage.setItem('live-feed-hidden', 'true');
    });
    feedShowBtn.addEventListener('click', () => {
      // #1280 review N1: with a map popup open on a short screen, the feed
      // gives way at once if it would cover the popup. It is measured
      // where it lands, so its slide-in is skipped (mid-slide it is still
      // off-screen); both reflows land before the transition comes back,
      // so neither the slide nor a fade-out plays.
      const fit = window.MapChromeFit, yieldNow = !!(map && fit && fit.popupYields(map));
      if (yieldNow) feedEl.style.transition = 'none';
      feedEl.classList.remove('hidden'); feedShowBtn.classList.add('hidden');
      if (yieldNow) {
        void feedEl.offsetWidth;
        fit.recheckYield(map);
        void feedEl.offsetWidth;
        feedEl.style.transition = '';
      }
      localStorage.setItem('live-feed-hidden', 'false');
    });

    // Legend toggle for mobile (#60)
    const legendEl = document.getElementById('liveLegend');
    const legendToggleBtn = document.getElementById('legendToggleBtn');

    // The settings toggle exists now (the map's controls): wire it, and
    // apply its saved state. Idempotent: the header's is not bound twice.
    wireLiveCollapseToggles();

    // ───────────────────────────────────────────────────────────────────────

    // ── #1532 — Live fullscreen toggle ─────────────────────────────────────
    // Adds `body.live-fullscreen` which CSS uses to hide header body,
    // controls body, VCR controls, and bottom-nav while leaving
    // .live-stats-row pinned top-right. Triggered by:
    //   * clicking #liveFullscreenToggle (fullscreen button next to gear)
    //   • pressing the `F` key (when focus is not in an input/textarea)
    // State persists across reloads via localStorage('live-fullscreen').
    (function wireLiveFullscreenToggle() {
      var STORAGE_KEY = 'live-fullscreen';
      var btn = document.getElementById('liveFullscreenToggle');
      if (btn) btn.addEventListener('click', function () { toggleFullscreen(); });
      function setFullscreen(on) {
        document.body.classList.toggle('live-fullscreen', !!on);
        // Fullscreen hides the VCR bar: republish its height now (0 in,
        // the real height out), not only when a ResizeObserver fires.
        if (_vcrHeightPublish) _vcrHeightPublish();
        if (btn) {
          btn.setAttribute('aria-pressed', on ? 'true' : 'false');
          btn.innerHTML = on ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrows-out"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrows-out"/></svg>';
          btn.setAttribute('aria-label', on
            ? 'Exit fullscreen (F)'
            : 'Toggle fullscreen (F) — hide chrome, keep stats');
        }
        try { localStorage.setItem(STORAGE_KEY, on ? 'true' : 'false'); }
        catch (_) { /* private browsing */ }
      }
      function toggleFullscreen() {
        setFullscreen(!document.body.classList.contains('live-fullscreen'));
      }
      // Restore prior choice on mount.
      try {
        if (localStorage.getItem(STORAGE_KEY) === 'true') setFullscreen(true);
      } catch (_) { /* ignore */ }

      // `F` keypress toggles fullscreen — but only when focus is NOT in
      // a typing surface (node-filter input, audio sliders, etc.).
      // Escape exits fullscreen (only when currently in fullscreen so we
      // don't shadow other Escape handlers, e.g. dropdown close on the
      // node-filter input).
      if (_fullscreenKeyHandler) window.removeEventListener('keydown', _fullscreenKeyHandler);
      _fullscreenKeyHandler = function (e) {
        if (e.defaultPrevented) return;
        if (typeof e.key !== 'string') return;
        // Only act when on the live page.
        if (!document.querySelector('.live-page')) return;
        // Escape: exit fullscreen if currently in fullscreen. Don't
        // gate on focus-in-input here — exiting fullscreen via Escape
        // should always work when chrome is hidden. Do NOT fire when
        // not currently in fullscreen so other handlers see the key.
        if (e.key === 'Escape') {
          if (document.body.classList.contains('live-fullscreen')) {
            e.preventDefault();
            setFullscreen(false);
          }
          return;
        }
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        // #998: the TV mode dialog is modal, so its keys stay out of Live.
        if (tvDialog) return;
        var isF = (e.key === 'f' || e.key === 'F' || e.key.toLowerCase() === 'f');
        if (!isF) return;
        var t = e.target;
        if (t) {
          var tag = (t.tagName || '').toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
          if (t.isContentEditable) return;
        }
        e.preventDefault();
        toggleFullscreen();
      };
      window.addEventListener('keydown', _fullscreenKeyHandler);
    })();
    // ───────────────────────────────────────────────────────────────────────

    if (legendToggleBtn && legendEl) {
      const setLegendHidden = (hidden, persist) => {
        legendEl.classList.toggle('hidden', hidden);
        const label = hidden ? 'Show legend' : 'Hide legend';
        legendToggleBtn.setAttribute('aria-label', label);
        legendToggleBtn.title = label;
        legendToggleBtn.setAttribute('aria-expanded', String(!hidden));
        if (persist) { try { localStorage.setItem('live-legend-hidden', String(hidden)); } catch (_) { /* ignore */ } }
      };
      // Restore legend collapsed state from localStorage (#279)
      try {
        if (localStorage.getItem('live-legend-hidden') === 'true') setLegendHidden(true, false);
      } catch (_) { /* private browsing / storage disabled */ }
      legendToggleBtn.addEventListener('click', () => setLegendHidden(!legendEl.classList.contains('hidden'), true));
      const legendCloseBtn = document.getElementById('legendCloseBtn');
      // The closed panel takes its x with it, so hand the focus to the toggle.
      if (legendCloseBtn) legendCloseBtn.addEventListener('click', () => { setLegendHidden(true, true); legendToggleBtn.focus(); });
    }

    // Populate role legend from shared roles.js
    // Initialize DragManager for free-form panel dragging (#608 M1)
    if (window.DragManager) {
      var dragMgr = new DragManager();
      // #1619: expose so the feed-detail-card popup (constructed in a
      // different scope) can register itself as draggable.
      window._liveDragMgr = dragMgr;
      liveDragMgr = dragMgr;
      var dragPanels = ['liveFeed', 'liveLegend', 'liveNodeDetail'];
      for (var di = 0; di < dragPanels.length; di++) {
        dragMgr.register(document.getElementById(dragPanels[di]));
      }
      dragMgr.restorePositions();

      // Responsive gate: disable drag below medium breakpoint or on touch
      var dragMql = window.matchMedia(DRAG_MQ);
      function onDragMediaChange(e) {
        if (!e.matches) {
          // Revert dragged panels to corner positions. Preserve the
          // localStorage drag key so widening the viewport restores
          // the dragged position via dragMgr.restorePositions().
          // #1568 round-1 MAJOR 2: shared cleaner with clearStorage:false.
          document.querySelectorAll('.live-overlay[data-dragged="true"]').forEach(function (p) {
            DragManager.clearPanel(p, p.id, { clearStorage: false });
          });
          initPanelPositions();
          dragMgr.disable();
        } else {
          dragMgr.enable();
          // #958: the gate took the Moments window's corner; give it back.
          applyPanelPosition(MOMENTS_PANEL, getPanelPositions()[MOMENTS_PANEL]);
          dragMgr.restorePositions();
        }
      }
      dragMql.addEventListener('change', onDragMediaChange);
      // #839 — the MediaQueryList outlives the page; removed in destroy().
      _dragMediaHandlers = { mql: dragMql, fn: onDragMediaChange };
      // Initial check
      if (!dragMql.matches) dragMgr.disable();

      // Resize clamping (debounced)
      // #428 — stored and removed in destroy(): window outlives the page.
      var resizeTimer = null;
      _onDragManagerResize = function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () { dragMgr.handleResize(); }, 200);
      };
      window.addEventListener('resize', _onDragManagerResize);
    }

    const roleLegendList = document.getElementById('roleLegendList');
    if (roleLegendList) {
      for (const role of (window.ROLE_SORT || ['repeater', 'companion', 'room', 'sensor', 'observer'])) {
        const li = document.createElement('li');
        // #1293 — SVG swatch shows SHAPE + colour so colourblind ops can
        // distinguish roles without relying on hue alone (WCAG 1.4.1).
        const color = ROLE_COLORS[role] || '#6b7280';
        const swatch = window.makeRoleMarkerSVG
          ? window.makeRoleMarkerSVG(role, color, 14)
          : `<span class="live-dot" style="background:${color}" aria-hidden="true"></span>`;
        li.innerHTML = `<span class="live-shape-swatch" aria-hidden="true">${swatch}</span> ${(ROLE_LABELS[role] || role).replace(/s$/, '')}`;
        roleLegendList.appendChild(li);
      }
    }

    // Node detail panel
    const nodeDetailPanel = document.getElementById('liveNodeDetail');
    const nodeDetailContent = document.getElementById('nodeDetailContent');
    const nodeDetailBackdrop = document.getElementById('nodeDetailBackdrop');
    function closeNodeDetail() {
      activeNodeDetailKey = null;
      _nodeDetailDraws.retire();
      nodeDetailPanel.classList.add('hidden');
      nodeDetailBackdrop.classList.remove('active');
    }
    document.getElementById('nodeDetailClose').addEventListener('click', closeNodeDetail);
    nodeDetailBackdrop.addEventListener('click', closeNodeDetail);

    // Feed panel resize handle (#27)
    const savedFeedWidth = localStorage.getItem('live-feed-width');
    if (savedFeedWidth) feedEl.style.width = savedFeedWidth + 'px';
    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'feed-resize-handle';
    resizeHandle.setAttribute('aria-label', 'Resize feed panel');
    feedEl.appendChild(resizeHandle);
    let feedResizing = false;
    resizeHandle.addEventListener('mousedown', (e) => {
      feedResizing = true; e.preventDefault();
    });
    // #428 — the drag can leave feedEl's bounds, so mousemove/up stay on
    // document; stored and removed in destroy() so they don't keep
    // reacting to the mouse (and stacking) on later pages.
    const _onFeedResizeMove = (e) => {
      if (!feedResizing) return;
      const newWidth = Math.max(200, Math.min(800, e.clientX - feedEl.getBoundingClientRect().left));
      feedEl.style.width = newWidth + 'px';
    };
    const _onFeedResizeUp = () => {
      if (!feedResizing) return;
      feedResizing = false;
      localStorage.setItem('live-feed-width', parseInt(feedEl.style.width));
    };
    document.addEventListener('mousemove', _onFeedResizeMove);
    document.addEventListener('mouseup', _onFeedResizeUp);
    _feedResizeHandlers = { mousemove: _onFeedResizeMove, mouseup: _onFeedResizeUp };

    // === VCR event listeners ===
    document.getElementById('vcrPauseBtn').addEventListener('click', vcrTogglePause);
    document.getElementById('vcrLiveBtn').addEventListener('click', vcrResumeLive);
    document.getElementById('vcrSpeedBtn').addEventListener('click', vcrSpeedCycle);
    document.getElementById('vcrRewindBtn').addEventListener('click', () => {
      // Rewind by current scope
      vcrRewind(VCR.timelineScope);
    });
    updateRewindLabel();
    // #1577 — the markup says 1x; a return visit shows the speed destroy() kept.
    updateVCRUI();

    // Scope buttons (#1234: exclude .vcr-scope-more which is the dropdown trigger)
    // #1565 — the markup marks 1h; a return visit marks the scope destroy() kept.
    document.querySelectorAll('.vcr-scope-btn[data-scope]').forEach(b => {
      const on = parseInt(b.dataset.scope) === VCR.timelineScope;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    document.querySelectorAll('.vcr-scope-btn[data-scope]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.vcr-scope-btn[data-scope]').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-checked', 'false'); });
        btn.classList.add('active');
        btn.setAttribute('aria-checked', 'true');
        VCR.timelineScope = parseInt(btn.dataset.scope);
        updateRewindLabel();
        fetchTimelineTimestamps().then(() => updateTimeline());
      });
    });

    // #1234: VCR scope "More ▾" overflow dropdown. At ≤640px, scope buttons
    // tagged .vcr-scope-btn--overflow (12h, 24h) are hidden via CSS and
    // surfaced through this menu; on a touch phone 1h and 6h
    // (.vcr-scope-btn--touch-overflow) too, so the bar's buttons have room
    // for a 44 px touch area each (#1565). Clicking a menu item proxies the
    // click to the underlying hidden button so the existing scope handler runs.
    (function wireVcrScopeMore() {
      var moreBtn = document.querySelector('[data-vcr-scope-more]');
      var menu = document.getElementById('vcrScopeMoreMenu');
      if (!moreBtn || !menu) return;
      var coarse = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
      // The button names the active scope when it is only in the menu, to a
      // screen reader too (its radio is hidden then), and the menu marks it.
      function syncLabel() {
        var a = document.querySelector('.vcr-scope-btn[data-scope].active');
        menu.querySelectorAll('.vcr-scope-more-item').forEach(function (it) {
          it.setAttribute('aria-checked', a && it.dataset.scope === a.dataset.scope ? 'true' : 'false');
        });
        var label = window.LiveReplayPages.scopeMoreLabel(a && {
          text: a.textContent,
          overflow: a.classList.contains('vcr-scope-btn--overflow'),
          touchOverflow: a.classList.contains('vcr-scope-btn--touch-overflow'),
        }, !!(coarse && coarse.matches));
        moreBtn.textContent = label;
        moreBtn.setAttribute('aria-label', label === 'More ▾' ? 'More timeline scopes'
          : 'Timeline scope ' + a.textContent + ', more scopes');
      }
      var menuBtns = Array.from(document.querySelectorAll('.vcr-scope-btn--touch-overflow, .vcr-scope-btn--overflow'));
      // Populate menu from overflow buttons (preserves label + scope).
      menu.innerHTML = '';
      menuBtns.forEach(function (src) {
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'vcr-scope-more-item' +
          (src.classList.contains('vcr-scope-btn--touch-overflow') ? ' vcr-scope-more-item--touch' : '');
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('data-scope', src.dataset.scope);
        item.textContent = src.textContent;
        item.addEventListener('click', function () {
          src.click(); // delegate to original handler — keeps single source of truth
          closeMenu(false);
        });
        menu.appendChild(item);
      });
      // Closes the menu. The focus goes back to its button (always, or when
      // it was in the menu), not to <body> (#1565).
      function closeMenu(focusBack) {
        var inMenu = menu.contains(document.activeElement);
        menu.setAttribute('hidden', '');
        moreBtn.setAttribute('aria-expanded', 'false');
        if (focusBack || inMenu) moreBtn.focus();
      }
      // After the scope handler above, from the menu or the bar.
      document.querySelectorAll('.vcr-scope-btn[data-scope]').forEach(function (b) { b.addEventListener('click', syncLabel); });
      syncLabel();
      // 1h and 6h leave or join the bar when the primary pointer changes;
      // removed in destroy().
      if (coarse && coarse.addEventListener) {
        if (_scopeCoarseHandler) _scopeCoarseHandler.mql.removeEventListener('change', _scopeCoarseHandler.fn);
        coarse.addEventListener('change', syncLabel);
        _scopeCoarseHandler = { mql: coarse, fn: syncLabel };
      }
      // Escape closes the menu; the window's Escape (leave fullscreen) does
      // not also act on it.
      moreBtn.parentElement.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || menu.hasAttribute('hidden')) return;
        e.preventDefault();
        closeMenu(true);
      });
      moreBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = !menu.hasAttribute('hidden');
        if (open) { menu.setAttribute('hidden', ''); moreBtn.setAttribute('aria-expanded', 'false'); }
        else      { menu.removeAttribute('hidden');  moreBtn.setAttribute('aria-expanded', 'true');  }
      });
      // Click outside closes the menu.
      // #428 — "outside" means outside moreBtn/menu, which can be anywhere
      // on the page, so this stays on document; stored and removed in
      // destroy() so it doesn't keep firing (and stacking) on later pages.
      _moreMenuDocClickHandler = function (e) {
        if (menu.hasAttribute('hidden')) return;
        if (e.target === moreBtn || moreBtn.contains(e.target) ||
            e.target === menu   || menu.contains(e.target)) return;
        menu.setAttribute('hidden', '');
        moreBtn.setAttribute('aria-expanded', 'false');
      };
      document.addEventListener('click', _moreMenuDocClickHandler);
    })();

    // Timeline click to scrub
    // Timeline click handled by drag (mousedown+mouseup)

    // Timeline hover — show time tooltip
    const timelineEl = document.getElementById('vcrTimeline');
    const timeTooltip = document.getElementById('vcrTimeTooltip');
    timelineEl.addEventListener('mousemove', (e) => {
      const rect = timelineEl.getBoundingClientRect();
      const pct = (e.clientX - rect.left) / rect.width;
      const ts = Date.now() - VCR.timelineScope + pct * VCR.timelineScope;
      timeTooltip.textContent = vcrFormatTime(ts);
      timeTooltip.style.left = (e.clientX - rect.left) + 'px';
      timeTooltip.classList.remove('hidden');
    });
    timelineEl.addEventListener('mouseleave', () => { timeTooltip.classList.add('hidden'); });

    // Touch tooltip for timeline (#19)
    timelineEl.addEventListener('touchmove', (e) => {
      if (!VCR.dragging) return;
      const touch = e.touches[0];
      const rect = timelineEl.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
      const ts = Date.now() - VCR.timelineScope + pct * VCR.timelineScope;
      timeTooltip.textContent = vcrFormatTime(ts);
      timeTooltip.style.left = (touch.clientX - rect.left) + 'px';
      timeTooltip.classList.remove('hidden');
    });
    timelineEl.addEventListener('touchend', () => { timeTooltip.classList.add('hidden'); });

    // Drag scrubbing on timeline
    VCR.dragging = false;
    VCR.dragPct = 0;

    function scrubVisual(clientX) {
      const rect = timelineEl.getBoundingClientRect();
      VCR.dragPct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const playheadEl = document.getElementById('vcrPlayhead');
      if (playheadEl) playheadEl.style.left = (VCR.dragPct * rect.width) + 'px';
      const now = VCR.frozenNow || Date.now();
      const targetTs = now - VCR.timelineScope + VCR.dragPct * VCR.timelineScope;
      updateVCRClock(targetTs);
    }

    function scrubRelease() {
      VCR.dragging = false;
      VCR.frozenNow = Date.now();
      const targetTs = VCR.frozenNow - VCR.timelineScope + VCR.dragPct * VCR.timelineScope;
      VCR.scrubTs = targetTs;
      updateVCRClock(targetTs);
      vcrReplayFromTs(targetTs);
    }

    timelineEl.addEventListener('mousedown', (e) => {
      VCR.dragging = true;
      VCR.scrubTs = null;
      stopReplay();
      if (!VCR.frozenNow) VCR.frozenNow = Date.now();
      scrubVisual(e.clientX);
      e.preventDefault();
    });
    // #428 — the scrub drag can leave timelineEl's bounds, so mousemove/up
    // stay on document; stored and removed in destroy() so they don't keep
    // reacting to the mouse (and stacking) on later pages.
    const _onTimelineScrubMove = (e) => {
      if (!VCR.dragging) return;
      scrubVisual(e.clientX);
    };
    const _onTimelineScrubUp = () => {
      if (!VCR.dragging) return;
      scrubRelease();
    };
    document.addEventListener('mousemove', _onTimelineScrubMove);
    document.addEventListener('mouseup', _onTimelineScrubUp);
    _timelineScrubHandlers = { mousemove: _onTimelineScrubMove, mouseup: _onTimelineScrubUp };
    timelineEl.addEventListener('touchstart', (e) => {
      VCR.dragging = true;
      VCR.scrubTs = null;
      stopReplay();
      if (!VCR.frozenNow) VCR.frozenNow = Date.now();
      scrubVisual(e.touches[0].clientX);
      e.preventDefault();
    }, { passive: false });
    timelineEl.addEventListener('touchmove', (e) => {
      if (!VCR.dragging) return;
      scrubVisual(e.touches[0].clientX);
    });
    timelineEl.addEventListener('touchend', () => {
      if (!VCR.dragging) return;
      scrubRelease();
    });

    // Auto-hide nav with pin toggle (#62)
    const topNav = document.querySelector('.top-nav');
    if (topNav) { topNav.style.position = 'fixed'; topNav.style.width = '100%'; topNav.style.zIndex = '1100'; }
    const _savedPin = localStorage.getItem('live-nav-pinned') === 'true';
    _navCleanup = { timeout: null, fn: null, pinned: _savedPin };
    // Add pin button to nav (guard against duplicate)
    if (topNav && !document.getElementById('navPinBtn')) {
      const pinBtn = document.createElement('button');
      pinBtn.id = 'navPinBtn';
      pinBtn.className = 'nav-pin-btn';
      pinBtn.setAttribute('aria-label', 'Pin navigation open');
      pinBtn.setAttribute('title', 'Pin navigation open');
      pinBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-push-pin"/></svg>';
      pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _navCleanup.pinned = !_navCleanup.pinned;
        pinBtn.classList.toggle('pinned', _navCleanup.pinned);
        pinBtn.setAttribute('aria-pressed', _navCleanup.pinned);
        document.body.classList.toggle('nav-pinned', _navCleanup.pinned);
        try { localStorage.setItem('live-nav-pinned', _navCleanup.pinned); } catch (_) {}
        if (_navCleanup.pinned) {
          clearTimeout(_navCleanup.timeout);
          topNav.classList.remove('nav-autohide');
        } else {
          _navCleanup.timeout = setTimeout(() => { topNav.classList.add('nav-autohide'); }, 4000);
        }
      });
        if (_navCleanup.pinned) {
        pinBtn.classList.add('pinned');
        pinBtn.setAttribute('aria-pressed', 'true');
        document.body.classList.add('nav-pinned');
        topNav.classList.remove('nav-autohide');
      }
      const navRight = topNav.querySelector('.nav-right');
      if (navRight) {
        navRight.appendChild(pinBtn);
      } else {
        topNav.appendChild(pinBtn);
      }
    }
    function showNav() {
      if (topNav) topNav.classList.remove('nav-autohide');
      clearTimeout(_navCleanup.timeout);
      if (!_navCleanup.pinned) {
        _navCleanup.timeout = setTimeout(() => { if (topNav) topNav.classList.add('nav-autohide'); }, 4000);
      }
    }
    _navCleanup.fn = showNav;
    const livePage = document.querySelector('.live-page');
    if (livePage) {
      livePage.addEventListener('mousemove', showNav);
      livePage.addEventListener('touchstart', showNav);
      livePage.addEventListener('click', showNav);
    }
    showNav();

    // #1903: below here, as before, only after the nodes: the socket, the
    // replay, the observer roster, the saved map view and the timeline fetch.
    await newestNodesLoaded(generation);
    if (generation !== liveGeneration) return;
    // loadNodes waited for the DAGI check and synced the member sets, so
    // they are keyed on the checked code before the first packet arrives.
    renderLiveScopeNotice();
    // A WS (re)open is when the server is back: retry a failed set (F1).
    window.addEventListener('corescope:ws-open', onLiveMemberWsOpen);
    applyLiveControlEffects();
    connectWS();
    initMoments(generation);
    initKiosk(generation);
    initSeasonal(generation);
    // As before, after the nodes: until then the map credit sits where CSS
    // alone puts it (test-883-kiosk checks that layout during the wait).
    initVCRHeightTracker();
    startRateCounter();

    // Check for packet replay from packets page (single or array of observations)
    const replayData = sessionStorage.getItem('replay-packet');
    if (replayData) {
      sessionStorage.removeItem('replay-packet');
      try {
        const parsed = JSON.parse(replayData);
        const packets = Array.isArray(parsed) ? parsed : [parsed];
        // #1599 — mute live WS traffic but keep VCR in LIVE so the canvas
        // engine keeps advancing animation progress. Using vcrPause() here
        // set VCR.mode='PAUSED' which froze anim.progress in
        // renderAnimations(), turning the replay into a blank, motionless map.
        suppressLive = true;
        liveLater(() => renderPacketTree(packets, true), 1500);
        // Clear the suppression after the replay window has elapsed (the
        // longest animation duration plus a margin) so live traffic resumes.
        liveLater(() => { suppressLive = false; }, 12000);
      } catch { }
    } else {
      // replayRecent(); // disabled — live page starts empty, fills from WS
    }

    map.on('zoomend', rescaleMarkers);

    // Observer roster, fetched once per Live visit: observer_id → IATA for
    // the region filter (#1045), and positions + clock_naive for a follow
    // (#880). /api/observers returns `{observers:[...], server_time:"..."}`
    // (cmd/server/types.go ObserverListResponse) — NOT a top-level array.
    // Bug #1136: previously parsed as array → map empty → region filter
    // dropped every packet.
    _observerRosterPromise = fetch('/api/observers').then(function(r) { return r.json(); }).then(function(data) {
      if (generation !== liveGeneration) return;
      setObserverIataMap(buildObserverIataMap(data));
      if (window.LiveFollow) observerRoster = window.LiveFollow.buildObserverRoster(data);
    }).catch(function() { /* leave maps empty; filter will hide all when active */ });
    // #880 — deep link #/live?follow=<hash>; its fetch waits for the roster.
    // #883: ignored in kiosk, where the tour owns the camera.
    if (!kioskOn) startFollowFromHash();

    // Save/restore map view. #1709: URL hash lat/lon/zoom overrides
    // localStorage. Validated via shared parseViewportHash helper.
    const urlVp = (typeof parseViewportHash === 'function')
      ? parseViewportHash(location.hash) : null;
    if (urlVp) {
      map.setView([urlVp.lat, urlVp.lon], urlVp.zoom);
    } else if (!kioskOn && !outlineFitted) {
      // #883: kiosk starts from the hash or the map defaults, never from the
      // viewer's own saved view; nor does a map the link's outline has
      // already fitted (#740). An outline that fits later moves it anyway.
      const savedView = localStorage.getItem('live-map-view');
      if (savedView) {
        // #1160: no animation. A saved view less than a screen from the
        // default centre at the same zoom was restored as a 250 ms pan; the
        // mount's first refit landed inside it, and the pan's moveend (not
        // a refit, so saved) stored a centre 26 px off on every visit.
        try { const v = JSON.parse(savedView); map.setView([v.lat, v.lng], v.zoom, { animate: false }); } catch {}
      }
    }
    const viewChanged = trackViewMoves(map);
    map.on('moveend', () => {
      // Leaflet's remove() leaves invalidateSize's debounced moveend timer
      // armed, so this can run after destroy() has nulled the map.
      if (!map) return;
      // #2038: a resize alone (a phone turned on its side) moved nobody's map.
      if (!viewChanged()) return;
      // #883: the tour moves the map every step; the viewer's saved view
      // stays as it was before kiosk.
      if (kioskOn) return;
      // #1160: a container resize moved the centre, not the viewer.
      if (_fittingMap || applyingLateCfg) return;
      const c = map.getCenter();
      localStorage.setItem('live-map-view', JSON.stringify({ lat: c.lat, lng: c.lng, zoom: map.getZoom() }));
    });

    // Fetch historical timestamps for timeline, then start refresh
    fetchTimelineTimestamps().then(() => updateTimeline());
    _timelineRefreshInterval = setInterval(() => {
      VCR.timelineFetchedScope = 0; // force refetch
      fetchTimelineTimestamps().then(() => updateTimeline());
    }, 30000);

    // Live clock tick — update LCD every second when in LIVE mode
    _lcdClockInterval = setInterval(() => {
      if (VCR.mode === 'LIVE') updateVCRClock(Date.now());
    }, 1000);

    // Prune stale nodes every 60 seconds
    // One shared 60 s tick: nodes also age out of the "Last heard" filter
    // here (#660), with no timer of its own.
    _pruneInterval = setInterval(() => { pruneStaleNodes(); applyHeardFilter(); renderScopeLegend(); }, 60000);
    if (!_scopeThemeListening) { window.addEventListener('theme-changed', onScopeThemeChanged); _scopeThemeListening = true; }

    // Refresh relative timestamps in feed every 10 seconds (#701)
    _feedTimestampInterval = setInterval(function() {
      document.querySelectorAll('.feed-time[data-ts]').forEach(function(el) {
        el.innerHTML = formatLiveTimestampHtml(Number(el.dataset.ts));
      });
    }, 10000);
  }

  function injectSVGFilters() {
    if (document.getElementById('live-svg-filters')) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'live-svg-filters';
    svg.style.cssText = 'position:absolute;width:0;height:0;';
    svg.innerHTML = `<defs><filter id="glow"><feGaussianBlur stdDeviation="3" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>`;
    document.body.appendChild(svg);
  }

  let pktTimestamps = [];
  function startRateCounter() {
    _rateCounterInterval = setInterval(() => {
      const now = Date.now();
      pktTimestamps = pktTimestamps.filter(t => now - t < 60000);
      const el = document.getElementById('livePktRate');
      if (el) el.textContent = pktTimestamps.length;
      // #883 M2 tile, same tick. #1040 M2: an area kiosk's tile counts the
      // area only, with its last packet (the quiet line); the pill above
      // stays whole-mesh.
      if (kiosk) {
        if (kioskAreaRate) kiosk.setRate(kioskAreaRate.count(now), kioskAreaRate.last());
        else kiosk.setRate(pktTimestamps.length, null);
      }
    }, 2000);
  }

  // #901: pure view model for the node popup's health. getHealthLastHeard
  // never falls back from an explicit stats.lastHeard null to relay-touched
  // directory timestamps. A null status is painted red like silent, the
  // shared convention (Favorites status-err, My Mesh and Analytics count it
  // as silent), but labelled "Unknown" as Favorites does, not "Offline".
  // #902: status goes through the shared getNodeHealth entry point, so an
  // in-window observer report is credited, and companions/sensors read
  // "Quiet" in the neutral colour (getHealthLabel / isQuietHealthRole).
  function liveNodeHealthView(n, stats, nowMs, observerReportedAt) {
    const role = n && n.role;
    const heardAt = getHealthLastHeard(n, stats);
    const status = getNodeHealth(role, heardAt, observerReportedAt, nowMs).status;
    const quiet = status === 'degraded' && isQuietHealthRole(role);
    const dotClass = status === 'healthy' ? 'health-green' : status === 'degraded' ? (quiet ? 'health-muted' : 'health-yellow') : 'health-red';
    const label = status === 'healthy' ? 'Online' : status === 'degraded' ? getHealthLabel(role, status)
      : status === 'silent' ? 'Offline' : 'Unknown';
    return { status, heardAt, dotClass, label };
  }

  // #1248: `refresh` re-renders the node already shown (theme-refresh, once
  // on every cold load and on each customizer change). It keeps the current
  // content on screen until the new one is ready, instead of a "Loading…"
  // flash that scrolls the pane to the top. The paths section already shown
  // stays in the new render until the fresh one arrives: a "Loading paths…"
  // line in its place would make the pane shorter for a moment and pull a
  // scrolled pane up. Replacing the content keeps scrollTop otherwise.
  async function showNodeDetail(pubkey, refresh) {
    activeNodeDetailKey = pubkey;
    const live = _nodeDetailDraws.take();
    const panel = document.getElementById('liveNodeDetail');
    const content = document.getElementById('nodeDetailContent');
    panel.classList.remove('hidden');
    document.getElementById('nodeDetailBackdrop').classList.add('active');
    if (!refresh) content.innerHTML = '<div style="padding:20px;color:var(--text-muted)">Loading…</div>';
    try {
      const [data, healthData, observersResp] = await Promise.all([
        api('/nodes/' + encodeURIComponent(pubkey), { ttl: 30 }),
        api('/nodes/' + encodeURIComponent(pubkey) + '/health', { ttl: 30 }).catch(() => null),
        // #902: the cached bulk roster, for observer credit. Never per node.
        api('/observers', { ttl: CLIENT_TTL.observers }).catch(() => null)
      ]);
      // Another node was opened (or the pane closed) while this one loaded.
      // A newer call for the same node draws instead (PR#2119 review G4): an
      // older one drawn after it would put "Loading paths…" back and then
      // drop its own paths answer.
      if (activeNodeDetailKey !== pubkey || !live()) return;
      const observerIdx = MyMeshObservers.index(observersResp);
      const n = data.node;
      const h = healthData || {};
      const stats = h.stats || {};
      const recent = h.recentPackets || [];
      const roleColor = ROLE_COLORS[n.role] || '#6b7280';
      const roleLabel = (ROLE_LABELS[n.role] || n.role || 'unknown').replace(/s$/, '');
      const hasLoc = n.lat != null && n.lon != null;
      // #901: same evidence as the other health views (identity-safe
      // stats.lastHeard, legacy fallback to last_heard / last_seen); the
      // status dot and the "Last Heard" time share one timestamp.
      // #902: plus observer credit from the cached bulk roster.
      const health = liveNodeHealthView(n, stats, undefined, MyMeshObservers.reportedAt(observerIdx, pubkey));
      const lastSeen = formatLiveTimestampHtml(health.heardAt);
      const statusDot = health.dotClass;
      const statusLabel = health.label;

      let html = `
        <div style="padding:16px;">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;">
            <span class="live-health-dot ${statusDot}" style="font-size:18px" aria-hidden="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span>
            <h3 style="margin:0;font-size:16px;font-weight:700;">${escapeHtml(n.name || 'Unknown')}</h3>
          </div>
          <div style="margin-bottom:12px;">
            <span style="display:inline-block;padding:2px 10px;border-radius:12px;font-size:11px;font-weight:600;background:${roleColor};color:${window.MCContrast.readableTextOn(roleColor, '#fff')};">${roleLabel.toUpperCase()}</span>
            <span style="color:var(--text-muted);font-size:12px;margin-left:8px;"><span class="sr-only">Status: </span>${statusLabel}</span>
          </div>
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">
            <code style="font-size:10px;word-break:break-all;">${escapeHtml(n.public_key)}</code>
          </div>
          <table style="font-size:12px;width:100%;border-collapse:collapse;">
            <tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Last Heard</td><td>${lastSeen}</td></tr>
            <tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Adverts</td><td>${n.advert_count || 0}</td></tr>
            ${'configured_scope' in n && n.configured_scope !== null ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;" title="Region scopes this node has configured, confirmed via an observer /neighbors report (status=responded) — concrete evidence (#1865).${n.configured_scope_at ? ' Last confirmed ' + escapeHtml(String(n.configured_scope_at)) + '.' : ''}">Configured scope <span style="color:var(--status-green,#2ecc71)" aria-label="confirmed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg></span></td><td>${n.configured_scope === '' ? '<span style="color:var(--text-muted)">none configured</span>' : `<code style="color:var(--link-color)">${escapeHtml(n.configured_scope)}</code>`}</td></tr>` : ''}
            ${'default_scope' in n ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Scope</td><td>${n.default_scope === null ? '<span style="color:var(--text-muted)">—</span>'
  : n.default_scope === '' ? '<span style="color:var(--text-muted)">unknown scope</span>'
  : `<code style="color:var(--link-color)">${escapeHtml(n.default_scope)}</code>`
}</td></tr>` : ''}
            ${hasLoc ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Location</td><td>${n.lat.toFixed(5)}, ${n.lon.toFixed(5)}</td></tr>` : ''}
            ${stats.avgSnr != null ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;" title="${escapeHtml(HeardBy.SNR_TIP)}">Direct SNR</td><td>${Number(stats.avgSnr).toFixed(1)} dB</td></tr>` : ''}
            ${stats.avgHops != null ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Avg Hops</td><td>${stats.avgHops.toFixed(1)}</td></tr>` : ''}
            ${stats.totalTransmissions || stats.totalPackets ? `<tr><td style="color:var(--text-muted);padding:4px 8px 4px 0;">Total Packets</td><td>${stats.totalTransmissions || stats.totalPackets}</td></tr>` : ''}
          </table>`;

      // #76: direct observers with this node's signal, relay ones without.
      if (HeardBy.counts(h).total) {
        html += '<div class="heard-by live-heard-by">' + HeardBy.renderList(h, { link: true }) + '</div>';
      }

      if (recent.length) {
        html += `<h4 style="font-size:12px;margin:12px 0 6px;color:var(--text-muted);">Recent Packets</h4>
          <div style="font-size:11px;max-height:200px;overflow-y:auto;">` +
          recent.slice(0, 10).map(p => `<div style="padding:2px 0;display:flex;justify-content:space-between;">
            <a href="#/packets/${encodeURIComponent(p.hash || '')}" style="color:var(--link-color);text-decoration:none;">${escapeHtml(p.payload_type || '?')}${transportBadge(p.route_type)}${p.observation_count > 1 ? ' <span class="badge badge-obs" style="font-size:9px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ' + p.observation_count + '</span>' : ''}</a>
            <span style="color:var(--text-muted)">${formatLiveTimestampHtml(p.timestamp)}</span>
          </div>`).join('') +
          '</div>';
      }

      html += `<div id="liveNodePaths" style="margin-top:8px;"><div style="font-size:11px;color:var(--text-muted);padding:4px 0;"><span class="spinner" style="font-size:10px"></span> Loading paths…</div></div>`;

      html += `<div style="margin-top:12px;display:flex;gap:8px;">
        <a href="#/nodes/${encodeURIComponent(n.public_key)}" style="font-size:12px;color:var(--link-color);">Full Detail →</a>
        <a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" style="font-size:12px;color:var(--link-color);"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Analytics</a>
      </div></div>`;

      const shownPaths = refresh ? document.getElementById('liveNodePaths') : null;
      content.innerHTML = html;
      if (shownPaths && shownPaths.querySelector('#livePathsList')) {
        document.getElementById('liveNodePaths').replaceWith(shownPaths);
      }

      // Fetch paths asynchronously
      api('/nodes/' + encodeURIComponent(n.public_key) + '/paths', { ttl: 300 }).then(pathData => {
        if (!live()) return;
        const pathEl = document.getElementById('liveNodePaths');
        if (!pathEl) return;
        if (!pathData || !pathData.paths || !pathData.paths.length) {
          pathEl.innerHTML = '';
          return;
        }
        const COLLAPSE = 5;
        // #1689 r1 (adv #3): respect the customizer "hide 1-byte path hops"
        // toggle in the live-pane "Paths Through" widget. /api/.../paths
        // returns hops as objects {prefix,pubkey,name}; the byte-length is
        // derived from the hex prefix.
        function _filterHopObjs(hopObjs) {
          if (typeof window === 'undefined' || !window.MC_isVisibleHop) return hopObjs;
          if (!window.MC_getHide1ByteHops || !window.MC_getHide1ByteHops()) return hopObjs;
          return (hopObjs || []).filter(function (h) {
            return window.MC_isVisibleHop(h && h.prefix ? String(h.prefix) : '');
          });
        }
        function renderPathList(paths) {
          return paths.map(p => {
            const filteredHops = _filterHopObjs(p.hops || []);
            if (!filteredHops.length) {
              return `<div style="padding:3px 0;font-size:11px;line-height:1.4;color:var(--text-muted)">— (1-byte filtered) <span style="color:var(--text-muted)">(${p.count}×)</span></div>`;
            }
            const chain = filteredHops.map(h => {
              const isThis = h.pubkey === n.public_key || (h.prefix && n.public_key.toLowerCase().startsWith(h.prefix.toLowerCase()));
              const name = escapeHtml(h.name || h.prefix);
              if (isThis) return `<strong style="color:var(--link-color)">${name}</strong>`;
              return h.pubkey ? `<a href="#/nodes/${h.pubkey}" style="color:var(--text);text-decoration:none">${name}</a>` : name;
            }).join(' → ');
            return `<div style="padding:3px 0;font-size:11px;line-height:1.4">${chain} <span style="color:var(--text-muted)">(${p.count}×)</span></div>`;
          }).join('');
        }
        pathEl.innerHTML = `<h4 style="font-size:12px;margin:8px 0 4px;color:var(--text-muted);">Paths Through (${pathData.totalPaths})</h4>` +
          `<div id="livePathsList" style="max-height:200px;overflow-y:auto;">` +
          renderPathList(pathData.paths.slice(0, COLLAPSE)) +
          (pathData.paths.length > COLLAPSE ? `<button id="showMorePaths" style="font-size:11px;color:var(--link-color);background:none;border:none;cursor:pointer;padding:4px 0;">Show all ${pathData.paths.length} paths</button>` : '') +
          '</div>';
        const moreBtn = document.getElementById('showMorePaths');
        if (moreBtn) moreBtn.addEventListener('click', () => {
          document.getElementById('livePathsList').innerHTML = renderPathList(pathData.paths);
        });
      }).catch(() => {
        if (!live()) return;
        const pathEl = document.getElementById('liveNodePaths');
        if (pathEl) pathEl.innerHTML = '';
      });
    } catch (e) {
      if (!live()) return;
      content.innerHTML = `<div style="padding:20px;color:var(--text-muted);">Error: ${e.message}</div>`;
    }
  }

  // Every node (re)load goes through here, so newestNodesLoad is the newest.
  function loadNodes(beforeTs) {
    newestNodesLoad = loadNodesOnce(beforeTs);
    return newestNodesLoad;
  }

  // #1903 review F1: ends when the newest node load has drawn its nodes or
  // failed. A region, area or VCR change during the first load supersedes
  // it, and the superseded one returns without drawing; init() must not go
  // on (heat map, socket, replay, kiosk, follow) with no nodes, so it waits
  // for the load that replaced it. Leaving the page ends the wait too.
  async function newestNodesLoaded(generation) {
    let p;
    do {
      p = newestNodesLoad;
      await p;
    } while (p !== newestNodesLoad && generation === liveGeneration);
  }

  async function loadNodesOnce(beforeTs) {
    const generation = liveGeneration;
    const seq = ++loadNodesSeq;
    const stale = () => generation !== liveGeneration || seq !== loadNodesSeq;
    try {
      // #1055 M2: a DAGI code is sent only once /api/config/dagi has checked it.
      if (window.DagiFilter) {
        await DagiFilter.ready();
        if (stale()) return;
      }
      // #1055 M2 review F1: every node reload (init, a filter change, a VCR
      // resume) also retries a member set that failed; a loaded one is free.
      syncLiveMemberScopes();
      const dqs = window.DagiFilter ? DagiFilter.queryString() : '';
      const aqs = AreaFilter.areaQueryString();
      // #1108 — honor region selector for visible map nodes unless
      // "Show all nodes" is enabled. Empty string when no region set.
      const rqs = (window.RegionFilter && typeof RegionFilter.nodesRegionQueryString === 'function')
        ? RegionFilter.nodesRegionQueryString() : '';
      const beforeQs = beforeTs
        ? `&before=${encodeURIComponent(new Date(beforeTs).toISOString())}`
        : '';
      // Full reload (no beforeTs): clear existing markers so switching areas
      // removes nodes that no longer belong to the selected area.
      if (!beforeTs) {
        if (nodesLayer) nodesLayer.clearLayers();
        nodeMarkers = {};
        nodeData = {};
      }
      // Paginate past the server's per-request node cap (listLimits.nodesMax)
      // so the live map isn't truncated to the top-N by advert. LIVE_MAP_MAX_NODES
      // is passed as safetyCap, which fetchAllNodes enforces as a hard ceiling on
      // returned nodes — so the live map never renders more than the configured max.
      const { nodes: list } = await fetchAllNodes(`${beforeQs}${aqs}${dqs}${rqs}`, {
        safetyCap: window.LIVE_MAP_MAX_NODES || 10000,
      });
      if (stale()) return;
      var now = Date.now();
      // Time-scoped reload (VCR scrub/replay): reconcile against the existing
      // markers instead of tearing the layer down. addNodeMarker() already
      // no-ops keys that are still present, so unchanged dots stay put (no
      // flicker) — we only rebuild what actually differs at the target time.
      if (beforeTs) {
        const valid = list.filter(n => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0));
        const nextKeys = new Set(valid.map(n => n.public_key));
        // Drop markers for nodes that didn't exist at the target time.
        for (const key in nodeMarkers) {
          if (!nextKeys.has(key)) {
            const stale = nodeMarkers[key];
            if (stale && nodesLayer) { try { nodesLayer.removeLayer(stale); } catch (e) {} }
            delete nodeMarkers[key];
            delete nodeData[key];
            delete nodeActivity[key];
          }
        }
        // Refresh survivors whose geometry/role/name differs at the target
        // time. addNodeMarker() no-ops existing keys, so without this a kept
        // marker would keep showing current values rather than the time-scoped
        // ones — drop the changed marker here so it's rebuilt by the loop below
        // (nodeData still holds the prior values until that loop overwrites it).
        for (const n of valid) {
          const existing = nodeMarkers[n.public_key];
          const prev = nodeData[n.public_key];
          if (existing && prev && (prev.lat !== n.lat || prev.lon !== n.lon ||
              prev.role !== n.role || (prev.name || '') !== (n.name || ''))) {
            if (nodesLayer) { try { nodesLayer.removeLayer(existing); } catch (e) {} }
            delete nodeMarkers[n.public_key];
          }
        }
      }
      list.forEach(n => {
        if (n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0)) {
          n._fromAPI = true;
          n._liveSeen = now;
          nodeData[n.public_key] = n;
          addNodeMarker(n);
        }
      });
      const _el2 = document.getElementById('liveNodeCount'); if (_el2) _el2.textContent = Object.keys(nodeMarkers).length;
      applyHeardFilter();
      // Initialize shared HopResolver with loaded nodes
      if (window.HopResolver) HopResolver.init(list);
      // #1232: "My packets" name uniqueness, once per node-list update.
      if (minePicker) minePicker.setNodes(list);
      // Fetch affinity data for hop disambiguation, then every 60 s
      startAffinityRefresh();
    } catch (e) { console.error('Failed to load nodes:', e); }
  }

  // #984 — the neighbor-graph (hop affinity) poller. A stalled connection
  // once collected one request per tick for 20 minutes, then released them
  // all at once. So: at most one request at a time, aborted after timeoutMs
  // (the next tick tries again); no poll while the tab is hidden, and one
  // refresh on return if the data is older than the interval. A failed,
  // non-OK or truncated response keeps the last good data and warns once per
  // failure streak. The timeout also covers the body download: a ~95 KB graph
  // needs about 55 kbps sustained to finish in 15 s, which any link that can
  // run the live page clears; a slower one retries on the next tick and keeps
  // the last good data. Globals are read at call time; tests inject fakes.
  function createAffinityPoller(deps) {
    const env = Object.assign({
      url: '/api/analytics/neighbor-graph',
      intervalMs: 60000,
      timeoutMs: 15000,
      onData: () => {},
      fetch: (url, init) => fetch(url, init),
      document: document,
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
      createController: () => (typeof AbortController === 'function' ? new AbortController() : null),
      warn: (msg, e) => console.warn(msg, e),
    }, deps);
    let intervalId = null;
    let current = null;     // the open request: { controller, timer }
    let lastOkAt = null;
    let failing = false;

    // Frees the slot if req still holds it; false for a superseded request.
    function release(req) {
      if (current !== req) return false;
      env.clearTimeout(req.timer);
      current = null;
      return true;
    }
    function fail(e) {
      if (failing) return;
      failing = true;
      env.warn('Failed to fetch affinity data:', e);
    }
    async function tick() {
      if (current || env.document.hidden) return;
      const req = { controller: env.createController(), timer: null };
      current = req;
      req.timer = env.setTimeout(() => {
        if (!release(req)) return;
        if (req.controller) req.controller.abort();
        fail(new Error('timed out after ' + env.timeoutMs + ' ms'));
      }, env.timeoutMs);
      let graph;
      try {
        const resp = await env.fetch(env.url, { signal: req.controller ? req.controller.signal : undefined });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        graph = await resp.json();
      } catch (e) {
        if (release(req)) fail(e);
        return;
      }
      if (!release(req)) return;
      lastOkAt = env.now();
      failing = false;
      env.onData(graph);
    }
    function onVisibility() {
      if (env.document.hidden) return;
      if (lastOkAt === null || env.now() - lastOkAt >= env.intervalMs) tick();
    }
    return {
      timeoutMs: env.timeoutMs,
      tick: tick,
      inFlight: () => current !== null,
      // Polls now and every intervalMs; calling it again restarts the
      // interval (the DOM adds the same listener only once).
      start() {
        if (intervalId !== null) env.clearInterval(intervalId);
        intervalId = env.setInterval(tick, env.intervalMs);
        env.document.addEventListener('visibilitychange', onVisibility);
        return tick();
      },
      stop() {
        if (intervalId !== null) { env.clearInterval(intervalId); intervalId = null; }
        env.document.removeEventListener('visibilitychange', onVisibility);
        const req = current;
        if (req && release(req) && req.controller) req.controller.abort();
      },
    };
  }

  let affinityPoller = null;

  function startAffinityRefresh() {
    if (!affinityPoller) {
      affinityPoller = createAffinityPoller({
        onData: (graph) => { if (window.HopResolver && HopResolver.setAffinity) HopResolver.setAffinity(graph); },
      });
    }
    return affinityPoller.start();
  }

  function stopAffinityRefresh() {
    if (affinityPoller) { affinityPoller.stop(); affinityPoller = null; }
  }

  function clearNodeMarkers() {
    if (nodesLayer) nodesLayer.clearLayers();
    if (animLayer) animLayer.clearLayers();
    nodeMarkers = {};
    nodeData = {};
    nodeActivity = {};
    if (window.HopResolver) HopResolver.init([]);
    if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
  }

  function getFavoritePubkeys() {
    let favs = [];
    // #342 M2: the same stars as every other page (app.js: this browser's
    // or the account's, and the account's My Mesh nodes).
    if (typeof getFavorites === 'function') favs = favs.concat(getFavorites());
    try { favs = favs.concat(MyNodes.keys()); } catch {}
    return favs.filter(Boolean);
  }

  function packetInvolvesFavorite(pkt) {
    const favs = getFavoritePubkeys();
    if (favs.length === 0) return false;
    const decoded = pkt.decoded || {};
    const payload = decoded.payload || {};
    const hops = decoded.path?.hops || [];

    // Full pubkeys: sender
    if (payload.pubKey && favs.some(f => f === payload.pubKey)) return true;

    // Observer: may be name or pubkey
    const obs = pkt.observer_name || pkt.observer || '';
    if (obs) {
      if (favs.some(f => f === obs)) return true;
      for (const nd of Object.values(nodeData)) {
        if ((nd.name === obs || nd.public_key === obs) && favs.some(f => f === nd.public_key)) return true;
      }
    }

    // Hops are truncated hex prefixes — match by prefix in either direction
    for (const hop of hops) {
      const h = (hop.id || hop.public_key || hop).toString().toLowerCase();
      if (favs.some(f => f.toLowerCase().startsWith(h) || h.startsWith(f.toLowerCase()))) return true;
    }

    return false;
  }

  function isNodeFavorited(pubkey) {
    return getFavoritePubkeys().some(f => f === pubkey);
  }

  function packetInvolvesFilterNode(pkt, filterKeys) {
    if (!filterKeys.length) return true;
    // #1689 r2 MAJOR: node-filter search semantics MUST be independent of
    // the customizer's hide-1-byte-hops display preference. Letting the
    // display toggle change search results silently fails the principle
    // of least astonishment (operator searches for a node, hides 1-byte
    // hops for chart readability, suddenly matches disappear). Chip
    // rendering filters hops separately via MC_filterPathHops at the
    // render boundary — see feedHops below.
    const hops = (pkt.decoded?.path?.hops) || [];
    for (const hop of hops) {
      const h = (hop.id || hop.public_key || hop).toString().toLowerCase();
      if (filterKeys.some(f => f.toLowerCase().startsWith(h) || h.startsWith(f.toLowerCase()))) return true;
    }
    return false;
  }

  function setNodeFilter(keys) {
    nodeFilterKeys = keys;
    nodeFilterTotal = 0;
    nodeFilterShown = 0;
    localStorage.setItem('live-node-filter', keys.join(','));
    updateNodeFilterUI();
  }

  function updateNodeFilterUI() {
    const countEl = document.getElementById('liveNodeFilterCount');
    const clearBtn = document.getElementById('liveNodeFilterClear');
    const input = document.getElementById('liveNodeFilterInput');
    if (nodeFilterKeys.length > 0) {
      if (clearBtn) clearBtn.style.display = '';
      if (countEl) { countEl.textContent = `Showing ${nodeFilterShown} of ${nodeFilterTotal}`; countEl.classList.remove('hidden'); }
      if (input && input.value !== nodeFilterKeys.join(', ')) input.value = nodeFilterKeys.join(', ');
    } else {
      if (clearBtn) clearBtn.style.display = 'none';
      if (countEl) countEl.classList.add('hidden');
    }
    updateNodeFilterDatalist();
  }

  function updateNodeFilterDatalist() {
    const dl = document.getElementById('liveNodeFilterList');
    if (!dl) return;
    dl.innerHTML = Object.values(nodeData).map(n =>
      `<option value="${escapeHtml(n.public_key)}">${escapeHtml(n.name || n.public_key.slice(0, 8))}</option>`
    ).join('');
  }

  // The VCR buffer grouped by hash, newest first, and the first `limit`
  // groups `keep` accepts. O(n log n) over the buffer (at most its cap),
  // run only on a rebuild, never per packet.
  function newestFeedGroups(buffer, limit, keep) {
    const byHash = new Map();
    for (const entry of buffer) {
      const pkt = entry.pkt;
      const hash = pkt.hash;
      if (hash && byHash.has(hash)) {
        const existing = byHash.get(hash);
        existing.packets.push(pkt);
        existing.count++;
        if (entry.ts > existing.latestTs) { existing.latestTs = entry.ts; existing.latestPkt = pkt; }
      } else {
        byHash.set(hash || ('nohash-' + byHash.size), { packets: [pkt], count: 1, latestTs: entry.ts, latestPkt: pkt, hash });
      }
    }
    const sorted = [...byHash.values()].sort((a, b) => b.latestTs - a.latestTs);
    const out = [];
    for (let i = 0; i < sorted.length && out.length < limit; i++) {
      if (keep(sorted[i])) out.push(sorted[i]);
    }
    return out;
  }

  function rebuildFeedList() {
    const feed = document.getElementById('liveFeed');
    if (!feed) return;
    const feedContent = feed.querySelector('.panel-content');
    if (!feedContent) return;
    feedContent.querySelectorAll('.live-feed-item').forEach(el => el.remove());
    feedDedup.clear();
    // #1033 C: the VCR buffer below already holds every held packet.
    feedHold.drop();
    updateFeedHeldCount();
    // #1207: ensure empty-state placeholder is present (re-add if a prior
    // rebuild wiped everything). CSS hides it when items exist.
    if (!feedContent.querySelector('.live-feed-empty')) {
      var _ph = document.createElement('div');
      _ph.className = 'live-feed-empty';
      _ph.setAttribute('aria-hidden', 'true');
      _ph.textContent = feedEmptyText();
      feedContent.appendChild(_ph);
    }

    // The 25 newest groups the feed's filters keep (review N4: filtered
    // before the cap, so non-members among the newest leave no hole).
    const sorted = newestFeedGroups(VCR.buffer, 25, function (group) {
      if (multibyteOnly && !groupIsMultibyte(group.packets)) return false;
      if (isScopedHidden(group.latestPkt)) return false;
      // #1232: "My packets", per group; kept for the row's "maybe" marker.
      group.mineMatch = mineMatchFor(group.packets);
      if (mineActive() && !group.mineMatch) return false;
      // #1055 M2: a rebuild (theme refresh, a feed toggle) must not bring
      // back what the Area/DAGI member sets drop, nor show a packet before
      // the sets have loaded. O(1) per group.
      return passesLiveMemberFilters(group.packets);
    });

    for (const group of sorted) {
      const pkt = Object.assign({}, group.latestPkt, { observation_count: group.count });
      const decoded = pkt.decoded || {};
      const header = decoded.header || {};
      const payload = decoded.payload || {};
      const typeName = header.payloadTypeName || 'UNKNOWN';
      const icon = PAYLOAD_ICONS[typeName] || '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg>';
      const color = TYPE_COLORS[typeName] || '#6b7280';

      // Find longest path across all observations for display
      let longestHops = decoded.path?.hops || [];
      for (const op of group.packets) {
        let opHops = [];
        if (op.path_json) {
          try { opHops = getParsedPath(op); } catch {}
        } else if (op.decoded?.path?.hops) {
          opHops = op.decoded.path.hops;
        }
        if (opHops.length > longestHops.length) longestHops = opHops;
      }

      // Create feed item directly with correct count
      const text = feedText(typeName, payload);
      const preview = text ? ' ' + (text.length > 35 ? text.slice(0, 35) + '…' : text) : '';
      const hopStr = longestHops.length ? `<span class="feed-hops">${longestHops.length}⇢</span>` : '';
      const obsBadge = group.count > 1 ? `<span class="badge badge-obs" style="font-size:10px;margin-left:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ${group.count}</span>` : '';
      const iataBadge = obsIataBadgeHtml(pkt);

      var _ccPayload = (pkt.decoded || {}).payload || {};
      var _ccChan1 = (typeName === 'GRP_TXT' || typeName === 'CHAN') ? (_ccPayload.channel || null) : null;
      var dotHtml1 = _ccChan1 ? _feedColorDot(_ccChan1) : '';

      const item = document.createElement('div');
      item.className = 'live-feed-item';
      item.setAttribute('tabindex', '0');
      item.setAttribute('role', 'button');
      if (group.hash) item.setAttribute('data-hash', group.hash);
      item.style.cursor = 'pointer';
      styleFeedRow(item, pkt, group.hash); // as a new item (#1909)
      item.innerHTML = `
        <span class="feed-icon" style="color:${color}">${icon}</span>
        <span class="feed-type" style="color:${color}">${escapeHtml(feedTypeLabel(typeName, payload))}</span>
        ${dotHtml1}${transportBadge(pkt.route_type)}${hopStr}${obsBadge}${iataBadge}
        <span class="feed-text">${escapeHtml(preview)}</span>
        <span class="feed-time" data-ts="${group.latestTs || Date.now()}">${formatLiveTimestampHtml(group.latestTs || Date.now())}</span>
      `;
      if (_ccChan1) item._ccChannel = _ccChan1; // channel color picker (#674)
      markMineMaybe(item, group.mineMatch);
      item.addEventListener('click', () => showFeedCard(item, pkt, color));
      feedContent.appendChild(item);

      // Register in dedup map so replay and live updates work
      if (group.hash) {
        rememberFeedItem(group.hash, { element: item, count: group.count, pkt, packets: group.packets, createdAt: Date.now() });
      }
    }
  }

  function applyFavoritesFilter() {
    // Node markers always stay visible — only rebuild the feed list
    rebuildFeedList();
  }

  /**
   * Round to the next even integer to prevent browser sub-pixel snapping on
   * SVG node markers. Cross-link: live.css (~line 1300) — "Eliminate SVG
   * baseline drift" — relies on icon size being even so the half-size
   * iconAnchor lands on a whole pixel.
   * @param {number} n size in CSS pixels
   * @returns {number} `n` if even, else `n + 1`
   */
  function evenSize(n) { return n % 2 ? n + 1 : n; }

  function addNodeMarker(n) {
    if (nodeMarkers[n.public_key]) return nodeMarkers[n.public_key];
    const color = ROLE_COLORS[n.role] || ROLE_COLORS.unknown;
    // #1438: SVG fill expression — use the live CSS var so existing
    // markers recolor when cb-preset switches or the operator overrides.
    // `color` (hex from ROLE_COLORS) is still tracked as `_baseColor`
    // for matrix mode / pulse animations that need an explicit value.
    const fillExpr = 'var(--mc-role-' + (n.role || 'companion') + ')';
    const isRepeater = n.role === 'repeater';
    const zoom = map ? map.getZoom() : 11;
    const zoomScale = Math.max(0.4, (zoom - 8) / 6);
    // Shape-aware sizing: keep prior visual weight (~6/4 base) but
    // route through divIcon so colourblind ops get distinct silhouettes
    // (#1293). Size is the SVG box; circleMarker radius ~= size/3.
    let sizePx = evenSize(Math.max(10, Math.round((isRepeater ? 18 : 14) * zoomScale)));

    const svgHtml = (window.makeRoleMarkerSVG
      ? window.makeRoleMarkerSVG(n.role, null, sizePx)
      : '<svg width="' + sizePx + '" height="' + sizePx + '" viewBox="0 0 ' + sizePx + ' ' + sizePx +
        '"><circle cx="' + (sizePx/2) + '" cy="' + (sizePx/2) + '" r="' + (sizePx/2 - 2) +
        '" fill="' + fillExpr + '" stroke="var(--mc-marker-stroke-color)" stroke-width="var(--mc-marker-stroke-width)" stroke-opacity="var(--mc-marker-stroke-opacity)"/></svg>');

    const icon = L.divIcon({
      html: svgHtml,
      className: 'live-node-marker live-node-' + (n.role || 'unknown'),
      iconSize: [sizePx, sizePx],
      iconAnchor: [sizePx / 2, sizePx / 2],
      popupAnchor: [0, -sizePx / 2]
    });
    const marker = L.marker([n.lat, n.lon], { icon: icon, interactive: true });
    // #660: a node the "Last heard" filter hides is never attached; its
    // marker is kept so applyHeardFilter() can show it again without a rebuild.
    marker._heardHidden = isHeardHidden(n, heardWindowMs(), Date.now());
    // If the marker is outside the current map bounds, it is intentionally
    // deferred to save DOM nodes. cullMarkers() is the only path that will
    // re-attach it later when the user pans or zooms.
    if (nodesLayer && !marker._heardHidden && markerInView(marker)) {
      marker.addTo(nodesLayer);
    }

    marker.bindTooltip(escapeHtml(n.name || n.public_key.slice(0, 8)), {
      permanent: false, direction: 'top', offset: [0, -sizePx / 2], className: 'live-tooltip'
    });

    marker.on('click', () => showNodeDetail(n.public_key));

    marker._baseColor = color;
    marker._baseSize = sizePx;
    marker._role = n.role || 'unknown';
    nodeMarkers[n.public_key] = marker;

    // Apply matrix tint if active — re-render the SVG with matrix colour
    if (matrixMode) {
      marker._matrixPrevColor = color;
      marker._baseColor = '#008a22';
      const mxHtml = window.makeRoleMarkerSVG
        ? window.makeRoleMarkerSVG(marker._role, '#008a22', sizePx)
        : svgHtml;
      const el = marker.getElement();
      if (el) el.innerHTML = mxHtml;
    }

    return marker;
  }

  // #1293 — divIcon helpers. The live-map node marker is now an
  // L.marker (divIcon SVG), not an L.circleMarker, so setStyle /
  // setRadius are no-ops. These helpers update the DOM element
  // directly so existing call-sites (rescale, stale-dim, matrix mode,
  // highlight pulse) keep working without same-colour fill stacking.
  function _liveMarkerEl(marker) {
    if (!marker || typeof marker.getElement !== 'function') return null;
    return marker.getElement();
  }
  function _liveSetMarkerOpacity(marker, opacity) {
    var el = _liveMarkerEl(marker);
    if (el) el.style.opacity = String(opacity);
  }
  function _liveSetMarkerSize(marker, sizePx) {
    var el = _liveMarkerEl(marker);
    if (!el) return;

    // Update the DOM container styles manually so the anchor remains centered
    // without having to destroy and recreate the Leaflet marker object.
    el.style.width = sizePx + 'px';
    el.style.height = sizePx + 'px';
    el.style.marginLeft = -(sizePx / 2) + 'px';
    el.style.marginTop = -(sizePx / 2) + 'px';

    var svg = el.querySelector('svg');
    if (svg) {
      svg.setAttribute('width', sizePx);
      svg.setAttribute('height', sizePx);
    }
    marker._baseSize = sizePx;
  }
  function _liveSetMarkerColor(marker, color) {
    var el = _liveMarkerEl(marker);
    if (!el) return;
    if (window.makeRoleMarkerSVG) {
      el.innerHTML = window.makeRoleMarkerSVG(marker._role || 'unknown', color, marker._baseSize || 14);
    } else {
      // Fallback: tweak fill on first shape
      var shape = el.querySelector('svg > *');
      if (shape) shape.setAttribute('fill', color);
    }
  }
  window._liveSetMarkerSize = _liveSetMarkerSize;
  window._liveSetMarkerColor = _liveSetMarkerColor;

  function rescaleMarkers() {
    const zoom = map.getZoom();
    const zoomScale = Math.max(0.4, (zoom - 8) / 6);
    for (const [key, marker] of Object.entries(nodeMarkers)) {
      const n = nodeData[key];
      const isRepeater = n && n.role === 'repeater';
      let sizePx = evenSize(Math.max(10, Math.round((isRepeater ? 18 : 14) * zoomScale)));
      _liveSetMarkerSize(marker, sizePx);
    }
  }

  // Prune nodes not seen within their role's health threshold.
  // getNodeFreshness distinguishes "no safe timestamp at all" (skip, leave
  // the marker untouched) from "known but old" (evaluate against the
  // threshold) -- a plain 'active'/'stale' status can't make that
  // distinction on its own.
  //
  // API-loaded nodes (_fromAPI) are dimmed instead of removed — matches
  // static map behavior. Infra roles (repeater/room) are ALWAYS dimmed,
  // never removed, regardless of _fromAPI -- a dimmed marker still tells
  // operators "infrastructure exists here, no recent safe signal",
  // whereas deletion silently rewrites the map. Remaining WS-only
  // non-infra nodes (companion/sensor/observer) are removed to prevent
  // unbounded memory growth.
  //
  // Known risk, not mitigated here: dimming WS-only infra instead of
  // deleting it removes the memory bound that used to apply uniformly to
  // every WS-only node. A long-lived tab can accumulate one dimmed
  // marker per distinct repeater/room ever observed during the session,
  // with no LRU or hard cap. Flagged as a follow-up, not addressed here.
  function pruneStaleNodes() {
    var now = Date.now();
    var pruned = false;
    for (var key in nodeMarkers) {
      var n = nodeData[key];
      if (!n) continue;
      var fresh = window.getNodeFreshness ? getNodeFreshness(n, now) : null;
      if (fresh === null) continue;
      // Normalized once, reused for both isInfra and the classifier below
      // -- matches getNodeStatus(node)'s own normalization exactly, so a
      // mixed/upper-case role (e.g. "Repeater") can't fall through to the
      // companion threshold here while still getting the infra threshold
      // via getNodeStatus(node) elsewhere.
      var role = typeof n.role === 'string' ? n.role.toLowerCase() : 'companion';
      var isInfra = role === 'repeater' || role === 'room';
      // Reuses the already-computed fresh + now (same clock read, no
      // second freshness pass) via the shared classifier roles.js exposes
      // -- same threshold table getNodeStatus uses, by construction.
      var status = window._nodeStatusFromFreshness
        ? window._nodeStatusFromFreshness(fresh, role, now)
        : 'active';
      var marker = nodeMarkers[key];
      if (status === 'stale') {
        if (n._fromAPI || isInfra) {
          // API-loaded or infra nodes: dim instead of removing.
          if (marker && !marker._staleDimmed) {
            marker._staleDimmed = true;
            _liveSetMarkerOpacity(marker, 0.35);
          }
        } else {
          // WS-only non-infra nodes: remove to prevent unbounded memory growth
          if (marker) {
            if (nodesLayer) {
              try { nodesLayer.removeLayer(marker); } catch (e) { }
            }
          }
          delete nodeMarkers[key];
          delete nodeData[key];
          delete nodeActivity[key];
          pruned = true;
        }
      } else if (marker && marker._staleDimmed) {
        // Node became active again — restore full opacity
        marker._staleDimmed = false;
        _liveSetMarkerOpacity(marker, 1);
      }
    }
    if (pruned) {
      var _el2 = document.getElementById('liveNodeCount');
      if (_el2) _el2.textContent = Object.keys(nodeMarkers).length;
      if (window.HopResolver) HopResolver.init(Object.values(nodeData));
    }
    // Prune orphaned nodeActivity entries (nodes removed above or never tracked)
    for (var aKey in nodeActivity) {
      if (!(aKey in nodeData)) delete nodeActivity[aKey];
    }
    pruneClickablePaths(Date.now());
  }

  // Expose for testing
  window._livePruneStaleNodes = pruneStaleNodes;
  window._liveNodeHealthView = liveNodeHealthView;
  // #1265: the node detail panel, rendered by the role-badge contrast test.
  window._liveShowNodeDetail = showNodeDetail;
  window._liveBuildClickablePathPopupHtml = buildClickablePathPopupHtml;
  window._livePruneClickablePaths = pruneClickablePaths;
  window._liveClickablePaths = clickablePaths;
  window._liveNodeMarkers = function() { return nodeMarkers; };
  window._liveNodeData = function() { return nodeData; };
  window._liveNodeActivity = function() { return nodeActivity; };
  window._vcrFormatTime = vcrFormatTime;
  window._liveDbPacketToLive = dbPacketToLive;
  window._liveStepPulse = stepPulse;
  window._liveStepGhost = stepGhost;
  window._liveExpandToBufferEntries = expandToBufferEntries;
  window._liveExpandToBufferEntriesAsync = expandToBufferEntriesAsync;
  window._liveSEG_MAP = SEG_MAP;
  window._liveBufferPacket = bufferPacket;
  window._liveGroupIsMultibyte = groupIsMultibyte;
  // "One socket per viewer" tests: Live must reach the packet stream through
  // app.js's shared channel and never open a socket of its own.
  window._liveConnectWS = connectWS;
  window._liveWSHandler = function() { return wsHandler; };
  // #881 M2 E2E: the moments controller and the map a card click moves.
  window._liveMoments = function() { return moments; };
  window._liveSeasonal = function() { return seasonal; };
  window._liveSnow = function() { return seasonalSnow; };
  // #883 M1 E2E: the kiosk controller (stats() only).
  window._liveKiosk = function() { return kiosk; };
  window._liveGetMap = function() { return map; };
  window._liveVCR = function() { return VCR; };
  window._liveGetFavoritePubkeys = getFavoritePubkeys;
  window._livePacketInvolvesFavorite = packetInvolvesFavorite;
  window._liveIsNodeFavorited = isNodeFavorited;
  window._livePacketInvolvesFilterNode = packetInvolvesFilterNode;
  window._liveGetNodeFilterKeys = function() { return nodeFilterKeys; };
  window._liveGetMine = function() { return minePicker ? minePicker.state() : null; };
  window._livePacketMatchesRegion = packetMatchesRegion;
  // #1055 M2 E2E: the member-set check and whether its sets have loaded.
  window._livePassesMemberFilters = passesLiveMemberFilters;
  window._liveMemberScopesReady = liveMemberScopesReady;
  // #1055 M3 E2E: the active area rule.
  window._liveAreaRule = function () { return areaRule; };
  window._liveSetObserverIataMap = setObserverIataMap;
  window._liveBuildObserverIataMap = buildObserverIataMap;
  window._liveGetObserverIataMap = function() { return observerIataMap; };
  window._liveSetNodeFilter = setNodeFilter;
  window._liveFormatLiveTimestampHtml = formatLiveTimestampHtml;
  window._liveFeedTypeLabel = feedTypeLabel; // #1986
  window._liveFeedText = feedText;
  window._livePictureSender = pictureSender;
  window._liveResolveHopPositions = resolveHopPositions;
  window._liveResolveHopEntries = resolveHopEntries;
  window._liveOneByteHopsMode = oneByteHopsMode;
  window._liveIsUncertainSegment = isUncertainSegment;
  window._liveApplyOneByteHopsMode = applyOneByteHopsMode;
  window._liveStartFollow = function(hash, opts) { return startFollow(hash, opts); };
  window._liveStopFollow = function() { stopFollow(); };
  window._liveFollowState = function() { return followState; };
  window._liveFollowArmed = function() { return followArmed; };
  window._liveForeignPathColor = foreignPathColor;
  window._liveScopeColorFor = scopeColorFor;
  window._liveScopeRegistry = function() { return window.LiveScopeColor ? scopeRegistry() : null; };
  window._liveVcrSpeedCycle = vcrSpeedCycle;
  window._liveSpeedLabel = speedLabel;
  window._liveVcrPause = vcrPause;
  window._liveVcrTogglePause = vcrTogglePause;
  window._liveStartReplay = startReplay;
  window._liveVcrRewind = vcrRewind; // #1577 test seams
  window._liveVcrReplayFromTs = vcrReplayFromTs;
  window._liveVcrResumeLive = vcrResumeLive;
  window._liveVcrSetMode = vcrSetMode;
  // #1207 test seams: expose production feed mutators so E2E can exercise
  // the real eviction guard / placeholder re-add path (not a test-local copy).
  window._liveAddFeedItem = function(icon, typeName, payload, hops, color, pkt) {
    return addFeedItem(icon, typeName, payload, hops, color, pkt);
  };
  window._liveRebuildFeedList = function() { return rebuildFeedList(); };
  // #984 test seams: the poller factory and this mount's poller.
  window._liveCreateAffinityPoller = createAffinityPoller;
  window._liveStartAffinityRefresh = startAffinityRefresh;
  window._liveAffinityPoller = function() { return affinityPoller; };

  // PR #1490 test seams: Expose internal state for Playwright assertions
  window._liveDrawAnimatedLine = drawAnimatedLine;
  window._liveTestSeams = {
    getAnimCount: () => activeAnimations.length,
    isAnimating: () => isAnimating,
    getPathCount: () => (typeof recentPaths !== 'undefined' ? recentPaths.length : 0),
    wake: wakeCanvasEngine,
    getPulses: () => activePulses,
    triggerPulse: pulseNode,
    // #883 M3: liveLater() timeouts pending now (each leaves when it fires).
    getLaterCount: () => liveTimeouts.size
  };

  async function replayRecent() {
    try {
      // Single bulk fetch with expand=observations — no N+1 calls
      const resp = await fetch('/api/packets?limit=8&expand=observations');
      const data = await resp.json();
      const groups = (data.packets || []).reverse();

      const allGroups = groups.map((group) => {
        const observations = group.observations || [];

        const livePackets = observations.map(obs => {
          const livePkt = dbPacketToLive(Object.assign({}, group, obs, {
            hash: group.hash,
            raw_hex: group.raw_hex,
            decoded_json: group.decoded_json,
          }));
          livePkt._ts = new Date(obs.timestamp || group.first_seen || Date.now()).getTime();
          return livePkt;
        });

        if (livePackets.length === 0) {
          const livePkt = dbPacketToLive(group);
          livePkt._ts = new Date(group.first_seen || group.latest || Date.now()).getTime();
          livePackets.push(livePkt);
        }

        livePackets.forEach(lp => VCR.buffer.push({ ts: lp._ts, pkt: lp }));
        return livePackets;
      });

      // Render with real timing gaps between packets
      // Sort by earliest timestamp
      allGroups.sort((a, b) => (a[0]?._ts || 0) - (b[0]?._ts || 0));
      let lastTs = allGroups[0]?.[0]?._ts || Date.now();
      for (let i = 0; i < allGroups.length; i++) {
        const groupTs = allGroups[i][0]?._ts || lastTs;
        // Real gap between this packet and the previous, capped at 3s for UX
        const gap = i === 0 ? 0 : Math.min(3000, Math.max(200, groupTs - lastTs));
        await new Promise(resolve => setTimeout(resolve, gap));
        renderPacketTree(allGroups[i]);
        lastTs = groupTs;
      }
      updateTimeline();
    } catch { }
  }

  // The live map used to open its OWN WebSocket to the endpoint app.js already
  // holds open on every page. The hub broadcasts the full packet stream to every
  // client with no per-client filtering, so each Live viewer pulled it twice --
  // on the page people leave open for hours.
  //
  // It now subscribes to app.js's shared channel (onWS/offWS) like every other
  // view. Reconnection belongs to app.js, which owns the socket; the listener
  // registered here survives a reconnect because app.js's listener list does.
  function connectWS() {
    // Idempotent registration: connectWS() runs on every entry to the page and
    // must never leave more than one Live listener on app.js's shared channel.
    // Removing the handler this module registered earlier before adding a new
    // one keeps exactly one subscription however many times it is called, with
    // or without destroy() in between, so each broadcast packet is buffered once.
    if (wsHandler) offWS(wsHandler);
    wsHandler = (msg) => {
      if (!msg || msg.type !== 'packet') return;
      // Contain rendering errors here, exactly as the private socket's
      // onmessage used to: app.js fans one message out to every listener in a
      // single loop, so an exception escaping this handler would skip every
      // listener registered after it.
      try { bufferPacket(msg.data); } catch { }
    };
    onWS(wsHandler);
  }

  // #881 M2 — Moments. Waits for /api/config/client; does nothing at all
  // (no listener, no request, no DOM) unless the server has moments on and
  // the viewer has not turned them off. live-moments.js owns the cards and
  // the drawer; this is the map half and the viewer switch.
  async function initMoments(generation) {
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    const M = window.LiveMoments;
    if (generation !== liveGeneration || !map || !M || !window.MC_MOMENTS_CFG || moments) return;
    let stored = null;
    try { stored = localStorage.getItem(M.STORAGE_KEY); } catch (_) { /* private mode */ }
    const fromHash = getHashParams ? getHashParams().get(M.HASH_PARAM) : null;
    // #883 M2: Moments are on in kiosk unless the link says moments=0.
    const enabled = M.resolveInitialEnabled(kioskOn && fromHash !== '0' ? '1' : fromHash, stored, momentSettings().enabled);
    // #883: a kiosk link applies ?moments= without saving it.
    if (!kioskOn && (fromHash === '0' || fromHash === '1')) {
      try { localStorage.setItem(M.STORAGE_KEY, enabled ? 'true' : 'false'); } catch (_) { /* quota */ }
    }
    if (!document.querySelector('.live-page')) return;
    window.addEventListener('moments-defaults-changed', onMomentsDefaultsChanged);
    momentsListening = true;
    if (enabled) startMoments();
    const label = document.getElementById('liveMomentsLabel');
    const toggle = document.getElementById('liveMomentsToggle');
    if (label && toggle) {
      label.style.display = '';
      toggle.checked = enabled;
      toggle.addEventListener('change', () => {
        try { localStorage.setItem(M.STORAGE_KEY, toggle.checked ? 'true' : 'false'); } catch (_) { /* private mode */ }
        if (toggle.checked) startMoments();
        else stopMoments();
        setLiveHashParam(M.HASH_PARAM, toggle.checked ? '' : '0');
      });
    }
  }

  // The viewer's `moments` customizer section over the built-in defaults
  // (live-moments.js SETTINGS). Read on every use, so a change applies live.
  function momentSettings() {
    const sec = window.SITE_CONFIG && window.SITE_CONFIG.moments;
    return window.LiveMoments.SETTINGS.resolve(sec);
  }

  // The customizer changed a default (#881 M3): the stack re-fits, and a
  // changed on/off default - which the customizer applies by forgetting the
  // viewer's saved choice - is re-resolved, so the checkbox follows.
  function onMomentsDefaultsChanged() {
    const M = window.LiveMoments;
    const toggle = document.getElementById('liveMomentsToggle');
    if (!M || !toggle || !window.MC_MOMENTS_CFG) return;
    let stored = null;
    try { stored = localStorage.getItem(M.STORAGE_KEY); } catch (_) { /* private mode */ }
    const enabled = M.resolveInitialEnabled(null, stored, momentSettings().enabled);
    if (enabled !== toggle.checked) {
      toggle.checked = enabled;
      if (enabled) startMoments();
      else stopMoments();
    }
    if (moments) moments.onSettingsChanged();
  }

  // Seasonal overlay. Waits for /api/config/client (window.MC_SEASONAL_CFG).
  // With the operator's master switch (live.seasonal.enabled) not true it
  // returns before touching the DOM: no toggle, pane, canvas, loop or
  // listener. Under it, Santa and snow each have their own toggle, shown
  // only when the operator has that effect on.
  const SEASONAL_FX = {
    santa: {
      label: 'liveSeasonalLabel', toggle: 'liveSeasonalToggle', desc: 'seasonalDesc',
      title: 'Santa: a sleigh follows a packet with a long hop',
      text: 'Santa: when a packet takes a long hop, a sleigh follows it along its route',
      reduced: 'Santa is off because your system asks for reduced motion',
    },
    snow: {
      label: 'liveSnowLabel', toggle: 'liveSnowToggle', desc: 'snowDesc',
      title: 'Snow: snowfall over the map',
      text: 'Snow: snowfall over the map',
      reduced: 'Snow is off because your system asks for reduced motion',
    },
  };
  async function initSeasonal(generation) {
    const S = window.LiveSeasonal;
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    if (!S || generation !== liveGeneration || !map || seasonal || seasonalSnow || seasonalMq) return;
    const cfg = S.resolveConfig(window.MC_SEASONAL_CFG);
    if (!cfg.enabled) return;
    let shown = 0;
    for (const fx of Object.keys(SEASONAL_FX)) {
      if (!S.decide({ cfg, effect: fx }).visible) continue;
      const label = document.getElementById(SEASONAL_FX[fx].label);
      const toggle = document.getElementById(SEASONAL_FX[fx].toggle);
      if (!label || !toggle || toggle.dataset.liveWired === '1') continue;
      toggle.dataset.liveWired = '1';
      label.style.display = '';
      toggle.addEventListener('change', () => {
        try { localStorage.setItem(S.STORAGE_KEYS[fx], toggle.checked ? 'false' : 'true'); } catch (_) { /* quota */ }
        applySeasonal();
      });
      shown++;
    }
    if (!shown) return;
    seasonalMq = S.reducedMotionQuery(window);
    if (seasonalMq && seasonalMq.addEventListener) seasonalMq.addEventListener('change', applySeasonal);
    applySeasonal();
  }

  // applySeasonal: each shown toggle and its effect from the viewer's choice
  // and the reduced-motion query. Under reduced motion a toggle shows off
  // and disabled with the reason; the saved choice is kept for later.
  function applySeasonal() {
    const S = window.LiveSeasonal;
    if (!S) return;
    const cfg = S.resolveConfig(window.MC_SEASONAL_CFG);
    const reducedMotion = S.prefersReducedMotion(window);
    for (const fx of Object.keys(SEASONAL_FX)) {
      const t = SEASONAL_FX[fx];
      const label = document.getElementById(t.label);
      const toggle = document.getElementById(t.toggle);
      const desc = document.getElementById(t.desc);
      if (!label || !toggle || toggle.dataset.liveWired !== '1') continue;
      let userOff = false;
      try { userOff = localStorage.getItem(S.STORAGE_KEYS[fx]) === 'true'; } catch (_) { /* private mode */ }
      const d = S.decide({ cfg, effect: fx, userOff, reducedMotion });
      toggle.disabled = d.reduced;
      toggle.checked = !d.reduced && !userOff;
      label.title = d.reduced ? t.reduced : t.title;
      label.classList.toggle('is-disabled', d.reduced);
      if (desc) desc.textContent = d.reduced ? t.reduced : t.text;
      if (fx === 'santa') { if (d.animate) startSeasonal(cfg); else stopSeasonal(); }
      else if (d.animate) startSnow(cfg); else stopSnow();
    }
  }

  // seasonalFrameBus: one rAF per frame shared by Santa and snow.
  function seasonalFrameBus() {
    if (!seasonalFrames) {
      seasonalFrames = window.LiveSeasonal.createFrameBus(
        (fn) => requestAnimationFrame(fn), (id) => cancelAnimationFrame(id));
    }
    return seasonalFrames;
  }

  function startSeasonal(cfg) {
    if (seasonal || !map || !window.LiveSeasonal) return;
    const bus = seasonalFrameBus();
    seasonal = window.LiveSeasonal.createSanta({
      doc: document, L, map, raf: bus.raf, caf: bus.caf,
      // The operator's long-hop threshold and gap (live.seasonal.santa).
      cfg: cfg.santa,
      // In step with the packet's dot (renderAnimations, tickDt).
      speed: animSpeed,
      paused: () => VCR.mode === 'PAUSED' || VCR.speed === 0,
      // Path k is animated after paths 0..k-1, each of which takes a slot
      // while one is free (#1305 N5).
      canAnimate: (k) => activeAnims + k < MAX_CONCURRENT_ANIMS,
      // The packet's leg time, read as each leg starts (#1305 N6).
      legMs: () => (matrixMode ? MATRIX_LEG_MS : PACKET_LEG_MS),
    });
    seasonal.start();
  }

  function stopSeasonal() {
    if (seasonal) { seasonal.stop(); seasonal = null; }
  }

  function startSnow(cfg) {
    if (seasonalSnow || !map || !window.LiveSeasonal || !window.LiveCanvasOverlay) return;
    const bus = seasonalFrameBus();
    const rootStyle = () => getComputedStyle(document.documentElement);
    seasonalSnow = window.LiveSeasonal.createSnow({
      doc: document, win: window, L, map, raf: bus.raf, caf: bus.caf,
      cfg: cfg.snow,
      readVar: (name) => rootStyle().getPropertyValue(name),
    });
    seasonalSnow.start();
  }

  function stopSnow() {
    if (seasonalSnow) { seasonalSnow.stop(); seasonalSnow = null; }
  }

  // teardownSeasonal: on leaving Live, both effects and the media listener.
  function teardownSeasonal() {
    stopSeasonal();
    stopSnow();
    seasonalFrames = null;
    if (seasonalMq && seasonalMq.removeEventListener) seasonalMq.removeEventListener('change', applySeasonal);
    seasonalMq = null;
  }

  // #883 M1 — the kiosk controller. Its tour fits the map to one area per
  // step: animated (flyToBounds) unless the viewer prefers reduced motion.
  // #968 M1: it waits for /api/config/client, which carries the operator
  // preset (window.MC_KIOSK_CFG); the link's own values still win.
  async function initKiosk(generation) {
    const K = window.LiveKiosk;
    if (!kioskOn || !K || kiosk || generation !== liveGeneration || !map) return;
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    if (!kioskOn || kiosk || generation !== liveGeneration || !map) return;
    const page = document.querySelector('.live-page');
    if (!page) return;
    const params = K.parseKioskParams(getHashParams(), window.MC_KIOSK_CFG);
    if (params.area) kioskAreaRate = K.createRateWindow(K.RATE_WINDOW_MS);
    setKioskTheme(params.theme);
    applyKioskDisplay();
    kiosk = K.create({
      doc: document,
      win: window,
      root: page,
      map: { on: (t, fn) => { if (map) map.on(t, fn); }, off: (t, fn) => { if (map) map.off(t, fn); } },
      params: params,
      // Shared with the selected-area outline: one request per hour at most.
      fetchAreas: () => api('/config/areas/polygons', { ttl: 3600 }),
      fly: (bounds, o) => {
        if (!map) return;
        // The safe-area inset (3 % of the short side unless set, #968 M2)
        // keeps the area clear of TV overscan.
        const opts = K.fitOptions(kioskDisplay().safeInsetVmin, window.innerWidth, window.innerHeight);
        if (o.animate) map.flyToBounds(bounds, Object.assign(opts, { duration: 2.5 }));
        else map.fitBounds(bounds, Object.assign(opts, { animate: false }));
      },
      reducedMotion: prefersReducedMotion,
      // Follow can start in kiosk (a path popup, a feed card), not by URL.
      getMode: liveMode,
      requestFullscreen: () => document.documentElement.requestFullscreen({ navigationUI: 'hide' }),
      exitFullscreen: () => document.exitFullscreen(),
      exit: () => {
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
        location.hash = K.stripKioskParams(location.hash);
      },
      warn: (m) => console.warn(m),
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      // #883 M2 big numbers: bulk reads through the client cache, polled by
      // the controller (60 s, visible only); the records come from Moments.
      fetchStatus: () => api('/nodes/network-status', { ttl: 30000, retry503: false }),
      fetchAreaStats: () => api('/analytics/areas', { ttl: 30000, retry503: false }),
      // #1040 M2: an area kiosk reads its area's numbers in place of the above.
      fetchDagiArea: (a) => api('/analytics/dagi-area?' + encodeURIComponent(a.param) + '=' + encodeURIComponent(a.code),
        { ttl: 30000, retry503: false }),
      momentsOn: () => !!moments,
      // #883 M3: the in-place remount is the router's own destroy() + init()
      // for the same hash; the document (and browser fullscreen) stays.
      hash: () => location.hash,
      remount: () => navigate(),
      momentsVisible: () => !!(moments && moments.stats().visible),
      reseed: () => { if (moments) moments.reseed(); },
      wakeLock: (navigator.wakeLock && typeof navigator.wakeLock.request === 'function') ? navigator.wakeLock : null,
      setAutoReload: setKioskAutoReload,
    });
    syncKioskLoading();
    if (kioskArea) kiosk.showArea(kioskArea);
  }

  // #1040 M1: destroy() forgets the area (M2: and its packet window).
  function releaseKioskArea() {
    kioskArea = null;
    kioskAreaRate = null;
    kioskMomentsSeededFor = null;
  }

  // #1040 M2 (owner decision 2): in a kiosk on a Danish area a moment shows,
  // and feeds the record tiles, only when its node (a record link: either
  // end) is a member of the area. While the member set loads none does;
  // reseedKioskMoments() asks for the history again once it has loaded.
  // Not a kiosk, or no area: every moment.
  function momentInKioskArea(m) {
    if (!kioskOn || !window.DagiFilter || !DagiFilter.getSelected()) return true;
    const scopes = memberScopes;
    return !!scopes && window.LiveMoments.inScope(m, function (k) { return scopes.hasMember(k); });
  }
  let kioskMomentsSeededFor = null;
  function reseedKioskMoments() {
    if (!kioskOn || !moments || !window.DagiFilter || !DagiFilter.getSelected() || !liveMemberScopesReady()) return;
    if (kioskMomentsSeededFor === memberSelectionKey) return;
    kioskMomentsSeededFor = memberSelectionKey;
    moments.reseed();
  }

  // #998 — the TV mode dialog (live-tv-mode.js): it builds the kiosk link
  // from the Area filter's cached areas and the operator preset, and starts
  // or copies it. No request of its own; destroy() closes it.
  let tvDialog = null;
  async function openTvMode(btn) {
    const generation = liveGeneration;
    if (tvDialog || !window.LiveTvMode || !window.LiveKiosk) return;
    let areas = [];
    try { areas = await AreaFilter.list(); } catch (_) { /* none configured */ }
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    // #1040 M3: one Danish area, searched in the DAGI config that Live's
    // control has already loaded (enabled() shares that request). Never
    // the control's own init: that writes the page's selection.
    let dagi = null;
    try {
      if (window.DagiFilter && DagiFilter.controlShown() && await DagiFilter.enabled()) {
        dagi = { search: DagiFilter.search, entryFor: DagiFilter.entryFor, selected: DagiFilter.getSelected() };
      }
    } catch (_) { /* no Danish areas */ }
    if (tvDialog || generation !== liveGeneration || !document.querySelector('.live-page')) return;
    tvDialog = window.LiveTvMode.open({
      doc: document,
      root: document.body,
      K: window.LiveKiosk,
      areas: areas,
      preset: window.MC_KIOSK_CFG,
      dagi: dagi,
      momentsAvailable: !!window.MC_MOMENTS_CFG,
      location: location,
      qrcode: typeof window.qrcode === 'function' ? window.qrcode : null,
      copy: window.copyToClipboard,
      navigate: (hash) => { location.hash = hash; },
      returnFocus: btn,
      onClose: () => { tvDialog = null; },
    });
  }

  function closeTvMode() {
    if (tvDialog) tvDialog.close();
    tvDialog = null;
  }

  function setKioskAutoReload(on) {
    if (window.VersionNotice) window.VersionNotice.setAutoReload(on);
  }

  function startMoments() {
    const page = document.querySelector('.live-page');
    if (moments || !page || !map) return;
    moments = window.LiveMoments.create({
      doc: document,
      root: page,
      onWS: onWS,
      offWS: offWS,
      fetchJSON: (url, signal) => fetch(url, { signal }).then(r => r.ok ? r.json() : null),
      now: () => Date.now(),
      matchMedia: (q) => window.matchMedia(q),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      // #880: a follow holds the live stream (bufferPacket), so it holds the
      // cards too: moments go to history only, as with the VCR out of LIVE.
      getMode: liveMode,
      getZoom: () => (map ? map.getZoom() : null),
      getSettings: () => window.SITE_CONFIG && window.SITE_CONFIG.moments,
      // Phone: the node-detail sheet and the open settings own the bottom.
      isSuppressed: () => {
        const d = document.getElementById('liveNodeDetail');
        const c = document.getElementById('liveControls');
        return !!((d && !d.classList.contains('hidden')) || (c && c.classList.contains('is-expanded')));
      },
      profileOffered: () => !!(window.TerrainProfile && typeof window.TerrainProfile.offered === 'function' &&
        window.TerrainProfile.offered(window.MC_DHM_CFG)),
      navigate: (href) => { location.hash = href; },
      onFly: momentFly,
      // #883 M2: large Moments in kiosk, two cards at most, times kept
      // fresh; every moment also feeds the kiosk's record tile.
      cardCap: kioskOn ? 2 : 0,
      timeRefreshMs: kioskOn ? 30000 : 0,
      onMoment: (m) => { if (kiosk) kiosk.onMoment(m); },
      // #1040 M2: an area kiosk shows the area's moments only.
      accepts: kioskOn ? momentInKioskArea : null,
      // #958: a drag panel like the Feed, except in kiosk.
      panelId: kioskOn ? null : MOMENTS_PANEL,
    });
    joinMomentsPanel();
  }

  // #958: makes the Moments window a panel of this mount's DragManager.
  // startMoments() calls it. init() makes the DragManager before it awaits
  // the nodes and starts Moments only after them (#1903), so the manager
  // (if any) is there by then; the window is registered once.
  function joinMomentsPanel() {
    if (!moments || momentsPanelRelease) return;
    momentsPanelRelease = attachMomentsPanel(document.getElementById(MOMENTS_PANEL), liveDragMgr, kioskOn);
  }

  function stopMoments() {
    if (momentsPanelRelease) { momentsPanelRelease(); momentsPanelRelease = null; }
    if (moments) { moments.destroy(); moments = null; }
  }

  function clearMomentHighlight() {
    if (!_momentHl) return;
    clearTimeout(_momentHl.timer);
    for (const l of _momentHl.layers) { try { l.remove(); } catch (_) {} }
    _momentHl = null;
  }

  // momentFly runs the module's Leaflet plan and marks the target for 10 s:
  // a ring per node (a divIcon, so CSS styles it and reduced motion stops
  // its pulse) and, for a record link, a dashed line between the two.
  function momentFly(plan, t) {
    if (!map || !plan) return;
    try { map[plan.method].apply(map, plan.args); } catch (_) { return; }
    clearMomentHighlight();
    const ring = (p) => L.marker([p.lat, p.lon], {
      icon: L.divIcon({ className: 'live-moment-hl' + (plan.reduce ? ' is-static' : ''), iconSize: [28, 28] }),
      interactive: false, keyboard: false,
    });
    const layers = [];
    if (t.type === 'link') {
      const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      layers.push(L.polyline([[t.a.lat, t.a.lon], [t.b.lat, t.b.lon]], {
        color: accent, weight: 3, opacity: 0.9, dashArray: '6 6', interactive: false,
      }));
      layers.push(ring(t.a), ring(t.b));
    } else {
      layers.push(ring(t));
    }
    for (const l of layers) l.addTo(map);
    _momentHl = { layers, timer: setTimeout(clearMomentHighlight, 10000) };
  }

  // A packet group is multibyte when its path hash size is >= 2 bytes.
  // #608: observations of one content hash can be heard on different routes
  // (cmd/server/store.go StoreTx.routeMask), so hash size is read per
  // observation from ITS OWN raw_hex header (window.MC_packetHashSize
  // derives the route from the frame itself, not from a passed-in field) --
  // it is not assumed shared across the group. Use the first observation
  // with a resolvable raw_hex; unresolvable => treated as single (excluded
  // when the "Multibyte only" filter is on).
  function groupIsMultibyte(packets) {
    if (!packets || !packets.length) return false;
    for (var i = 0; i < packets.length; i++) {
      var p = packets[i];
      var size = window.MC_packetHashSize ? window.MC_packetHashSize(p.raw_hex) : 0;
      if (size > 0) return size >= 2;
    }
    return false;
  }

  // === UNIFIED PACKET RENDERER ===
  // ONE function for all rendering: WS arrival, DB load, replay button, VCR playback.
  // Takes an array of observations (same hash) and renders the complete path tree.
  function renderPacketTree(packets, isReplay) {
    if (!packets || !packets.length) return;
    // #1232: every live advert's name, before any filter (Multibyte only
    // included) drops it, so the "My packets" index learns of a namesake or
    // a rename. Not from a replay (a feed card's Replay, a Packets-page
    // replay, VCR playback), whose adverts can carry an old name.
    if (!isReplay && VCR.mode === 'LIVE') noteAdvertNames(packets);
    // "Multibyte only" filter: drop single-byte / unresolvable packets from the
    // entire live view (feed, map, rain, counter — live AND replay). Placed
    // above the counter so livePktCount reflects multibyte-only traffic.
    if (multibyteOnly && !groupIsMultibyte(packets)) return;
    const first = packets[0];
    const decoded = first.decoded || {};
    const header = decoded.header || {};
    const payload = decoded.payload || {};
    const typeName = header.payloadTypeName || 'UNKNOWN';
    const icon = PAYLOAD_ICONS[typeName] || '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg>';
    const color = TYPE_COLORS[typeName] || '#6b7280';
    const obsCount = packets.length;

    // --- Counters ---
    if (!isReplay) {
      packetCount += obsCount;
      pktTimestamps.push(Date.now());
      const _el = document.getElementById('livePktCount'); if (_el) _el.textContent = packetCount;
    }

    // --- Favorites filter ---
    if (showOnlyFavorites && !packets.some(function(p) { return packetInvolvesFavorite(p); })) return;

    // --- #882 "Scoped only": scope is a transmission attribute, first is enough ---
    if (isScopedHidden(first)) return;

    // --- Node filter ---
    if (nodeFilterKeys.length) {
      nodeFilterTotal++;
      if (!packets.some(function(p) { return packetInvolvesFilterNode(p, nodeFilterKeys); })) return;
      nodeFilterShown++;
      updateNodeFilterUI();
    }

    // --- #1232 "My packets": O(observations) key/byte compares ---
    const mineMatch = mineMatchFor(packets);
    if (mineActive() && !mineMatch) return;

    // --- Region filter (#1045): drop packet if no observation matches selected IATA ---
    if (window.RegionFilter && typeof RegionFilter.getSelected === 'function') {
      var _regionSel = RegionFilter.getSelected();
      if (_regionSel && _regionSel.length && !packetMatchesRegion(packets, observerIataMap, _regionSel)) return;
    }

    // --- #1055 M2: Area AND DAGI (the Packets rule): the ADVERT sender must
    // be a member of each selection. After region, before follow, so WS,
    // replay and VCR all pass through it.
    if (!passesLiveMemberFilters(packets)) return;
    // #1040 M2: an area kiosk's packets/min counts what passed the area.
    // typeof guard: kioskAreaRate is kiosk-only init state, so harnesses that
    // load renderPacketTree on its own (test-1305) need not define it.
    if (!isReplay && typeof kioskAreaRate !== 'undefined' && kioskAreaRate) kioskAreaRate.add(Date.now());

    // #882 — scope colour for this transmission (registers the scope for the
    // legend in every colour mode); null unless "Color by scope" is on.
    const scopeColor = scopeColorFor(first, !isReplay);

    // #880 — "Follow next packet": the first group that passed every filter
    // above, i.e. the next one the viewer can see.
    if (followArmed && !isReplay && VCR.mode === 'LIVE') {
      const nextHash = window.LiveFollow && window.LiveFollow.parseFollowParam(first.hash);
      if (nextHash) startFollow(nextHash, { settleMs: followSettleMs(first._ts) });
    }

    // --- Ensure ADVERT nodes appear on map ---
    for (var pi = 0; pi < packets.length; pi++) {
      var pkt = packets[pi];
      var d = pkt.decoded || {};
      var h = d.header || {};
      var p = d.payload || {};
      if (h.payloadTypeName === 'ADVERT' && p.pubKey) {
        var key = p.pubKey;
        if (!nodeMarkers[key] && p.lat != null && p.lon != null && !(p.lat === 0 && p.lon === 0)) {
          var n = { public_key: key, name: p.name || key.slice(0,8), role: p.role || 'unknown', lat: p.lat, lon: p.lon, _liveSeen: Date.now(), _lastHeard: Date.now() };
          nodeData[key] = n;
          addNodeMarker(n);
          if (window.HopResolver) HopResolver.init(Object.values(nodeData));
        } else if (nodeData[key]) {
          nodeData[key]._liveSeen = Date.now();
        }
      }
    }
    const _el2 = document.getElementById('liveNodeCount'); if (_el2) _el2.textContent = Object.keys(nodeMarkers).length;

    // --- Build consolidated packet for feed + audio ---
    const consolidated = Object.assign({}, first, { observation_count: obsCount, _mineMatch: mineMatch });

    // --- Audio: sonify with correct observation count for multi-voice ---
    if (window.MeshAudio) MeshAudio.sonifyPacket(consolidated);

    // --- Feed item (one per hash group) ---
    if (!isReplay) {
      // Find longest path across all observations for display
      let feedHops = decoded.path?.hops || [];
      for (const fp of packets) {
        let fpHops = [];
        if (fp.path_json) {
          try { fpHops = getParsedPath(fp); } catch {}
        } else if (fp.decoded?.path?.hops) {
          fpHops = fp.decoded.path.hops;
        }
        if (fpHops.length > feedHops.length) feedHops = fpHops;
      }
      // #1689 r1 (adv #3): apply the customizer "hide 1-byte path hops"
      // toggle to the feed-item hop count + chip rendering. feedHops here
      // is an array of raw hex tokens (from path_json) or hop-objects (from
      // decoded.path.hops) — MC_filterPathHops only knows about hex strings
      // so we branch on shape.
      if (typeof window !== 'undefined' && window.MC_getHide1ByteHops && window.MC_getHide1ByteHops()) {
        if (feedHops.length && typeof feedHops[0] === 'string') {
          feedHops = window.MC_filterPathHops(feedHops);
        } else if (feedHops.length && window.MC_isVisibleHop) {
          feedHops = feedHops.filter(function (h) {
            return window.MC_isVisibleHop(h && h.prefix ? String(h.prefix) : (h && h.id ? String(h.id) : ''));
          });
        }
      }
      // #1033 C: held while a mouse is over the feed, shown on leave.
      const feedArgs = [icon, typeName, payload, feedHops, color, consolidated, packets];
      if (feedHold.hold(feedHoldKey(consolidated), feedArgs)) updateFeedHeldCount();
      else showFeedGroup.apply(null, feedArgs);
    }

    // --- Rain drops: one per observation ---
    var baseHops = (decoded.path?.hops || []).length || 1;
    packets.forEach(function(rp, i) {
      if (i === 0) { addRainDrop(rp); return; }
      var variedHops = Math.max(1, baseHops + Math.floor(Math.random() * 3) - 1);
      setTimeout(function() { addRainDrop(rp, variedHops); }, i * 150);
    });

    // --- Extract all unique paths from observations ---
    // Prefer path_json (per-observer unique path) over decoded.path.hops (same for all)
    var allPaths = [];
    var seenPathKeys = new Set();
    var hopMode = oneByteHopsMode(); // #912 M1: once per packet group
    // Santa could fly now (live-seasonal.js ready(), O(1)). Only then are
    // the route entries numbered for his long-hop search: with seasonal off,
    // a sleigh in the air or the gap running, no extra work (#1305 N2/N3).
    var santaReady = !!(seasonal && seasonal.ready());
    for (var qi = 0; qi < packets.length; qi++) {
      var qpkt = packets[qi];
      var qd = qpkt.decoded || {};
      var qp = qd.payload || {};
      var hops;
      if (qpkt.path_json) {
        try { hops = getParsedPath(qpkt); } catch (e) { hops = qd.path?.hops || []; }
      } else {
        hops = qd.path?.hops || [];
      }
      var pathKey = hops.join(',');
      if (seenPathKeys.has(pathKey)) continue;
      seenPathKeys.add(pathKey);
      var hopPositions = resolveHopPositions(hops, qp, window.getResolvedPath ? getResolvedPath(qpkt) : null, hopMode, santaReady);
      if (hopPositions.length >= 2) {
        allPaths.push({ hopPositions: hopPositions, raw: qpkt.raw || first.raw });
      } else if (hopPositions.length === 1) {
        pulseNode(hopPositions[0].key, hopPositions[0].pos, typeName);
      }
    }

    // If no multi-hop paths found, try the decoded path as fallback
    if (allPaths.length === 0) {
      var fallbackHops = decoded.path?.hops || [];
      var fallbackPositions = resolveHopPositions(fallbackHops, payload, null, hopMode, santaReady);
      if (fallbackPositions.length >= 2) {
        allPaths.push({ hopPositions: fallbackPositions, raw: first.raw });
      } else if (fallbackPositions.length === 1) {
        pulseNode(fallbackPositions[0].key, fallbackPositions[0].pos, typeName);
      }
    }

    // --- Seasonal: snow flakes; a long hop may send Santa along this route ---
    // santa = { path, onHop } when he follows allPaths[santa.path].
    if (seasonalSnow) seasonalSnow.onPacket();
    var santa = santaReady ? seasonal.onPacket(allPaths) : null;

    // --- Animate all unique paths simultaneously ---
    // First path gets audio sync hook, rest are visual-only
    // #1232: a "maybe" (1-byte) My packets match is drawn dashed.
    var pktMeta = { hash: first.hash, ts: first._ts || Date.now(), maybe: mineMatch === 'possible' };
    var firstPathDone = false;
    for (var ai = 0; ai < allPaths.length; ai++) {
      var onHop = null;
      if (!firstPathDone && obsCount === 1 && window.MeshAudio) {
        // For single observation, try sync voice on the first path
        var voice = window._meshAudioVoices && window._meshAudioVoices[MeshAudio.getVoiceName()];
        if (voice && voice.createSync && MeshAudio.isEnabled()) {
          var audioSync = voice.createSync(consolidated);
          if (audioSync) onHop = audioSync.playHop;
        }
      }
      firstPathDone = true;
      if (santa && ai === santa.path) onHop = chainOnHop(onHop, santa.onHop);
      // Foreign-origin highlight: the path's own hopPositions[0] is the
      // originating node (see resolveHopPositions' sender-anchor unshift).
      // When it's flagged foreign_advert, override the type color with a
      // depth-scaled red for this path's line segments instead.
      var originKey = allPaths[ai].hopPositions[0] && allPaths[ai].hopPositions[0].key;
      var originForeign = highlightForeign && originKey && nodeData[originKey] && !!nodeData[originKey].foreign;
      // Precedence: foreign red > scope > hash (per segment) > packet type.
      var pathColor = originForeign ? foreignPathColor(allPaths[ai].hopPositions.length) : (scopeColor || color);
      var forcePathColor = originForeign || !!scopeColor;
      // For TRACE packets, split at hopsCompleted: solid for completed, dashed for remaining
      var hopsCompleted = decoded.path && decoded.path.hopsCompleted;
      if (typeName === 'TRACE' && hopsCompleted != null && hopsCompleted < allPaths[ai].hopPositions.length) {
        var completedPositions = allPaths[ai].hopPositions.slice(0, hopsCompleted + 1);
        var remainingPositions = allPaths[ai].hopPositions.slice(hopsCompleted);
        if (completedPositions.length >= 2) {
          animatePath(completedPositions, typeName, pathColor, allPaths[ai].raw, onHop, pktMeta, forcePathColor);
        } else if (completedPositions.length === 1) {
          pulseNode(completedPositions[0].key, completedPositions[0].pos, typeName);
        }
        if (remainingPositions.length >= 2) {
          drawDashedPath(remainingPositions, pathColor);
        }
      } else {
        animatePath(allPaths[ai].hopPositions, typeName, pathColor, allPaths[ai].raw, onHop, pktMeta, forcePathColor);
      }
    }
  }

  // Draw a static dashed/ghosted line for unreached TRACE hops
  function drawDashedPath(hopPositions, color) {
    var GHOST_TIMEOUT_MS = 10000;
    var ghostColor = getComputedStyle(document.documentElement).getPropertyValue('--trace-ghost-color').trim() || '#94a3b8';
    if (!pathsLayer) return;
    // #883 M3: the layer of this mount, tracked so destroy() cancels it.
    var layer = pathsLayer;
    function dropLater(l) {
      liveLater(function() { if (layer.hasLayer(l)) layer.removeLayer(l); }, GHOST_TIMEOUT_MS);
    }
    for (var i = 0; i < hopPositions.length - 1; i++) {
      var from = hopPositions[i].pos;
      var to = hopPositions[i + 1].pos;
      var line = L.polyline([from, to], {
        color: color, weight: 2, opacity: 0.25, dashArray: '6, 8'
      }).addTo(pathsLayer);
      // Pulse the unreached hop nodes as ghost markers
      if (i > 0) {
        var hp = hopPositions[i];
        if (!nodeMarkers[hp.key]) {
          var ghost = L.circleMarker(hp.pos, {
            radius: 3, fillColor: ghostColor, fillOpacity: 0.2, color: color, weight: 1, opacity: 0.3
          }).addTo(pathsLayer);
          dropLater(ghost);
        }
      }
      // Remove dashed line after timeout
      dropLater(line);
    }
    // Ghost marker for the final unreached hop
    var last = hopPositions[hopPositions.length - 1];
    if (!nodeMarkers[last.key]) {
      var ghostEnd = L.circleMarker(last.pos, {
        radius: 4, fillColor: ghostColor, fillOpacity: 0.25, color: color, weight: 1, opacity: 0.35
      }).addTo(pathsLayer);
      dropLater(ghostEnd);
    }
  }

  // One entry per hop position: {key, pos, name, known}; pos is null when
  // the hop is unresolved or its node has no GPS. Shared by the animation
  // (resolveHopPositions) and a follow (#880), which needs the index.
  function resolveHopEntries(hops, payload, resolvedPath) {
    payload = payload || {};
    const hasValidGps = payload.lat != null && payload.lon != null
      && !(payload.lat === 0 && payload.lon === 0);
    const senderLat = hasValidGps ? payload.lat : null;
    const senderLon = hasValidGps ? payload.lon : null;

    // Prefer server-side resolved_path when available.
    // #391 — a canonical answer belongs to one hop POSITION, not to a prefix.
    // resolveFromServer() returns a map keyed by prefix, so a path that repeats
    // a prefix collapsed both positions onto the last answer (and a null entry
    // silently borrowed the other position's node). Resolve each position with
    // the positional primitive #367 added, and keep the prefix-keyed heuristic
    // only for the positions the server left open.
    var resolverReady = !!(window.HopResolver && HopResolver.ready());
    var perPosition = new Array(hops.length);
    var heuristicHops = hops;
    if (resolverReady && typeof HopResolver.serverHopEntry === 'function'
      && resolvedPath && resolvedPath.length === hops.length) {
      heuristicHops = [];
      for (var pi = 0; pi < hops.length; pi++) {
        perPosition[pi] = HopResolver.serverHopEntry(resolvedPath[pi]);
        if (!perPosition[pi]) heuristicHops.push(hops[pi]);
      }
    }
    // Delegate the rest to shared HopResolver (from hop-resolver.js) instead of
    // reimplementing, preserving sender GPS context. Unresolved hops stay empty.
    var heuristicMap = (resolverReady && heuristicHops.length)
      ? (HopResolver.resolve(heuristicHops, senderLat, senderLon, null, null, null) || {})
      : {};
    for (var hi = 0; hi < hops.length; hi++) {
      if (!perPosition[hi]) perPosition[hi] = heuristicMap[hops[hi]];
    }

    // Convert HopResolver's entry format to the array format live.js expects: {key, pos, name, known}
    return hops.map((hop, hopIndex) => {
      const r = perPosition[hopIndex];
      if (r && r.name && r.pubkey && !r.unreliable) {
        // Look up coordinates from nodeData (HopResolver resolves name/pubkey but doesn't return lat/lon directly)
        const node = nodeData[r.pubkey];
        if (node && node.lat != null && node.lon != null && !(node.lat === 0 && node.lon === 0)) {
          return { key: r.pubkey, pos: [node.lat, node.lon], name: r.name, known: true };
        }
        return { key: r.pubkey, pos: null, name: r.name, known: false };
      }
      return { key: 'hop-' + hop, pos: null, name: hop, known: false };
    });
  }

  // #912 M1 — the 1-byte hop setting of hop-filter.js (#674), read per
  // packet so a change (MC_set1ByteHopsMode fires mc-hide-1byte-hops-changed)
  // reaches the next packet at once; animations in flight just finish.
  // The visitor's choice, else the operator default (#912 M2), else Show:
  // with no default from /api/config/client (or no hop-filter.js) Live draws
  // as before #912, owner decision on #912 (2026-11-27).
  function oneByteHopsMode() {
    return typeof window.MC_get1ByteHopsMode === 'function'
      ? window.MC_get1ByteHopsMode('show') : 'show';
  }

  // #912 M1 — applies the mode to a path before it is resolved. Hide leaves
  // the 1-byte hops out, with resolved_path filtered in step so each server
  // answer stays with its own hop; Mark keeps them and flags their positions.
  // Returns the input arrays untouched for Show, or when nothing changes.
  // O(hops), no lookups: same order as the resolve that follows.
  function applyOneByteHopsMode(hops, resolvedPath, mode) {
    const out = { hops: hops, resolvedPath: resolvedPath, oneByte: null, hidden: 0 };
    const isVisibleHop = window.MC_isVisibleHop;
    if ((mode !== 'hide' && mode !== 'mark') || !hops || !hops.length ||
      typeof isVisibleHop !== 'function') return out;
    const opts = { hide1ByteHops: true };
    const paired = !!resolvedPath && resolvedPath.length === hops.length;
    let kept = null, keptRp = null;
    for (let i = 0; i < hops.length; i++) {
      if (isVisibleHop(hops[i], opts)) {
        if (kept) { kept.push(hops[i]); if (keptRp) keptRp.push(resolvedPath[i]); }
        continue;
      }
      if (mode === 'mark') {
        if (!out.oneByte) out.oneByte = new Array(hops.length).fill(false);
        out.oneByte[i] = true;
        continue;
      }
      if (!kept) { kept = hops.slice(0, i); keptRp = paired ? resolvedPath.slice(0, i) : null; }
      out.hidden++;
    }
    if (kept) {
      out.hops = kept;
      // A resolved_path that did not match the hops is ignored downstream; it
      // must not start to match the shorter path by accident.
      out.resolvedPath = keptRp;
    }
    return out;
  }

  // #912 M1 — a segment is drawn dashed and lighter when either end is an
  // uncertain position (Mark: a 1-byte hop; Hide: any, once hops were dropped).
  function isUncertainSegment(a, b) {
    return !!((a && a.uncertain) || (b && b.uncertain));
  }

  // mode: the 1-byte hop setting (#912 M1); anything but 'hide' / 'mark'
  // draws every hop unmarked. withSeq: number the entries (`seq`) for
  // Santa's long-hop search; false when he cannot fly (#1305 N3).
  function resolveHopPositions(hops, payload, resolvedPath, mode, withSeq) {
    // Hoist sender GPS guard once — reject (0,0) as "no GPS"
    const hasValidGps = payload.lat != null && payload.lon != null
      && !(payload.lat === 0 && payload.lon === 0);
    const senderLat = hasValidGps ? payload.lat : null;
    const senderLon = hasValidGps ? payload.lon : null;
    const filtered = applyOneByteHopsMode(hops, resolvedPath, mode);
    const raw = resolveHopEntries(filtered.hops, payload, filtered.resolvedPath);
    if (filtered.oneByte) {
      for (let i = 0; i < raw.length; i++) if (filtered.oneByte[i]) raw[i].uncertain = true;
    }

    // Add sender position as anchor if available
    if (payload.pubKey && senderLat != null) {
      const existing = raw.find(p => p.key === payload.pubKey);
      if (!existing) {
        raw.unshift({ key: payload.pubKey, pos: [payload.lat, payload.lon], name: payload.name || payload.pubKey.slice(0, 8), known: true });
      }
    }
    // seq: each entry's place on the route, so a reader can tell two
    // neighbours from two known hops with an unknown one dropped between
    // them (live-seasonal.js longestHop).
    if (withSeq) for (let i = 0; i < raw.length; i++) raw[i].seq = i;
    // Hide dropped hops: no segment of what is left reads as a direct link
    // (route-render.js does the same, #1689 r1).
    if (filtered.hidden > 0) {
      for (let i = 0; i < raw.length; i++) raw[i].uncertain = true;
    }

    if (!showGhostHops) return raw.filter(h => h.known);

    const knownPos2 = raw.filter(h => h.known);
    if (knownPos2.length < 2) return raw.filter(h => h.known);

    for (let i = 0; i < raw.length; i++) {
      if (raw[i].known) continue;
      let before = null, after = null;
      for (let j = i - 1; j >= 0; j--) { if (raw[j].known || raw[j].pos) { before = raw[j].pos; break; } }
      for (let j = i + 1; j < raw.length; j++) { if (raw[j].known) { after = raw[j].pos; break; } }
      if (before && after) {
        let gapStart = i, gapEnd = i;
        for (let j = i - 1; j >= 0 && !raw[j].known; j--) gapStart = j;
        for (let j = i + 1; j < raw.length && !raw[j].known; j++) gapEnd = j;
        const gapSize = gapEnd - gapStart + 1;
        const t = (i - gapStart + 1) / (gapSize + 1);
        raw[i].pos = [before[0] + (after[0] - before[0]) * t, before[1] + (after[1] - before[1]) * t];
        raw[i].ghost = true;
      }
    }
    return raw.filter(h => h.pos != null);
  }

  // forceColor (foreign-origin highlight, or a #882 scope colour): when
  // true, always draw this path's segments in `color` — suppresses the
  // colorByHash per-segment override below so the foreign flag (or the
  // scope) stays visible even when "Color by hash" is also enabled.
  // chainOnHop: two animatePath per-hop hooks as one (audio and Santa).
  function chainOnHop(a, b) {
    if (!a) return b;
    return function (i, n, hp) {
      try { a(i, n, hp); } catch (e) { /* the audio hook must not stop Santa */ }
      b(i, n, hp);
    };
  }

  function animatePath(hopPositions, typeName, color, rawHex, onHop, pktMeta, forceColor) {
    if (!animLayer || !pathsLayer) return;
    if (activeAnims >= MAX_CONCURRENT_ANIMS) return;
    activeAnims++;
    document.getElementById('liveAnimCount').textContent = activeAnims;
    let hopIndex = 0;

    function nextHop() {
      if (hopIndex >= hopPositions.length) {
        activeAnims = Math.max(0, activeAnims - 1);
        const countEl = document.getElementById('liveAnimCount');
        if (countEl) countEl.textContent = activeAnims;
        if (pktMeta && hopPositions.length >= 2) {
          const latLngs = [], hopNames = [];
          for (const hp of hopPositions) {
            latLngs.push(hp.pos);
            hopNames.push(hp.name || (hp.key ? hp.key.slice(0, 8) : '?'));
          }
          registerClickablePath(latLngs, typeName, color, hopNames, pktMeta.ts, pktMeta.hash);
        }
        return;
      }
      if (!animLayer) return;

      const hp = hopPositions[hopIndex];

      // Audio hook: notify per-hop callback
      if (onHop) {
        try {
          onHop(hopIndex, hopPositions.length, hp);
        } catch (e) { }
      }

      const isGhost = hp.ghost;

      if (isGhost) {
        if (!nodeMarkers[hp.key]) {
          const ghost = L.circleMarker(hp.pos, {
            radius: 3, fillColor: '#94a3b8', fillOpacity: 0.35, color: '#94a3b8', weight: 1, opacity: 0.5,
          }).addTo(animLayer);

          activeGhosts.push({ marker: ghost, timeLeft: 3000, lastTick: null });
          if (!isAnimating) {
            isAnimating = true;
            requestAnimationFrame(renderAnimations);
          }
        }
      } else {
        pulseNode(hp.key, hp.pos, typeName);
      }

      if (hopIndex < hopPositions.length - 1) {
        const nextPos = hopPositions[hopIndex + 1].pos;
        const nextGhost = hopPositions[hopIndex + 1].ghost;
        const lineColor = (isGhost || nextGhost) ? '#94a3b8' : color;
        const lineOpacity = (isGhost || nextGhost) ? 0.3 : undefined;
        const segHash = forceColor ? null : pktMeta?.hash;
        const uncertain = !!(pktMeta && pktMeta.maybe) || isUncertainSegment(hp, hopPositions[hopIndex + 1]);
        drawAnimatedLine(hp.pos, nextPos, lineColor, () => { hopIndex++; nextHop(); }, lineOpacity, rawHex, segHash, uncertain);
      } else {
        if (!isGhost) pulseNode(hp.key, hp.pos, typeName);
        hopIndex++; nextHop();
      }
    }
    nextHop();
  }

  function pulseNode(key, pos, typeName) {
    if (!animLayer || !nodesLayer) return;
    if (!nodeMarkers[key]) {
      const ghost = L.circleMarker(pos, {
        radius: 5, fillColor: '#6b7280', fillOpacity: 0.3, color: '#fff', weight: 0.5, opacity: 0.2
      }).addTo(nodesLayer);
      ghost._baseColor = '#6b7280'; ghost._baseSize = 5;
      nodeMarkers[key] = ghost;
      // #883 M3: this mount's layer, and only this ghost's entry (a real
      // marker may have taken the key since).
      const layer = nodesLayer;
      liveLater(() => {
        layer.removeLayer(ghost);
        if (ghost._glowMarker) layer.removeLayer(ghost._glowMarker);
        if (nodeMarkers[key] === ghost) delete nodeMarkers[key];
      }, 30000);
    }

    const marker = nodeMarkers[key];
    if (!marker) return;
    const color = TYPE_COLORS[typeName] || '#6b7280';

    const baseColor = marker._baseColor || '#6b7280';
    const baseSize = marker._baseSize || 14;

    activePulses.push({
      pos: pos,
      color: color,
      r: 2,
      op: 0.9,
      hl_r: baseSize / 2 + 4,
      hl_op: 0.95,
      hl_weight: 3,
      startTime: performance.now(),
      lastPulse: null
    });
    if (!isAnimating) {
      isAnimating = true;
      requestAnimationFrame(renderAnimations);
    }

    nodeActivity[key] = (nodeActivity[key] || 0) + 1;
  }

  // === Matrix Rain System ===
  // The canvas, its loop and listeners are LiveCanvasOverlay's
  // (live-overlay.js): capped at RAIN_MAX_DROPS (at the cap the newest
  // drop is refused, not an old one evicted), idle when no drop falls,
  // paused while the tab is hidden.
  const RAIN_MAX_DROPS = 200;
  function startMatrixRain() {
    const container = document.getElementById('liveMap');
    if (!container || rainOverlay) return;
    rainOverlay = window.LiveCanvasOverlay.create({
      container, id: 'matrixRainCanvas', zIndex: 9998, maxParticles: RAIN_MAX_DROPS, draw: renderRain,
    });
    rainOverlay.start();
  }

  function renderRain(rainCtx, W, H, now, rainDrops) {
    for (let i = rainDrops.length - 1; i >= 0; i--) { // newest first, as before
      const drop = rainDrops[i];
      const elapsed = now - drop.startTime;
      const progress = Math.min(1, elapsed / drop.duration);

      // Head position
      const headY = progress * drop.maxY;
      // Trail shows all packet bytes, scrolling through them
      const CHAR_H = 18;
      const VISIBLE_CHARS = drop.bytes.length; // show all bytes

      // Scroll offset — cycles through all bytes over the drop lifetime
      const scrollOffset = Math.floor(progress * drop.bytes.length);

      for (let c = 0; c < VISIBLE_CHARS; c++) {
        const charY = headY - c * CHAR_H;
        if (charY < -CHAR_H || charY > H) continue;

        const byteIdx = (scrollOffset + c) % drop.bytes.length;

        // Fade: head is bright, tail fades
        const fadeFactor = 1 - (c / VISIBLE_CHARS);
        // Also fade entire drop near end of life
        const lifeFade = progress > 0.7 ? 1 - (progress - 0.7) / 0.3 : 1;
        const alpha = Math.max(0, fadeFactor * lifeFade);

        if (c === 0) {
          rainCtx.font = 'bold 16px "Courier New", monospace';
          rainCtx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
          rainCtx.shadowColor = '#00ff41';
          rainCtx.shadowBlur = 12;
        } else {
          rainCtx.font = '14px "Courier New", monospace';
          rainCtx.fillStyle = `rgba(0, 255, 65, ${alpha * 0.8})`;
          rainCtx.shadowColor = '#00ff41';
          rainCtx.shadowBlur = 4;
        }

        rainCtx.fillText(drop.bytes[byteIdx], drop.x, charY);
      }

      // Finished drops are dropped by the overlay after the frame.
      if (progress >= 1) drop.dead = true;
    }

    rainCtx.shadowBlur = 0; // reset
  }

  function stopMatrixRain() {
    if (rainOverlay) { rainOverlay.stop(); rainOverlay = null; }
  }

  function addRainDrop(pkt, hopOverride) {
    const rainCanvas = rainOverlay && rainOverlay.canvas();
    if (!rainCanvas || !matrixRain) return;
    const rawHex = pkt.raw || pkt.raw_hex || (pkt.packet && pkt.packet.raw_hex) || '';
    if (!rawHex) return;
    const decoded = pkt.decoded || {};
    const hops = decoded.path?.hops || [];
    const hopCount = hopOverride || Math.max(1, hops.length);
    const bytes = [];
    for (let i = 0; i < rawHex.length; i += 2) {
      bytes.push(rawHex.slice(i, i + 2).toUpperCase());
    }
    if (bytes.length === 0) return;

    const W = rainCanvas.width;
    const H = rainCanvas.height;
    // Fall distance proportional to hops: 8+ hops = full height
    const maxY = H * Math.min(1, hopCount / 4);
    // Duration: 5s for full height, proportional for shorter
    const duration = 5000 * (maxY / H);

    // Random x position, avoid edges
    const x = 20 + Math.random() * (W - 40);

    rainOverlay.add({
      x,
      maxY,
      duration,
      bytes,
      hops: hopCount,
      startTime: performance.now()
    });
  }

  function applyMatrixTheme(on) {
    const container = document.getElementById('liveMap');
    if (!container) return;
    if (on) {
      // Force dark mode, save previous theme to restore later
      const currentTheme = document.documentElement.getAttribute('data-theme');
      if (currentTheme !== 'dark') {
        container.dataset.matrixPrevTheme = currentTheme || 'light';
        document.documentElement.setAttribute('data-theme', 'dark');
        const dt = document.getElementById('darkModeToggle');
        if (dt) { dt.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-moon"/></svg>'; dt.disabled = true; }
      } else {
        const dt = document.getElementById('darkModeToggle');
        if (dt) dt.disabled = true;
      }
      container.classList.add('matrix-theme');
      if (!document.getElementById('matrixScanlines')) {
        const scanlines = document.createElement('div');
        scanlines.id = 'matrixScanlines';
        scanlines.className = 'matrix-scanlines';
        container.appendChild(scanlines);
      }
      for (const [key, marker] of Object.entries(nodeMarkers)) {
        marker._matrixPrevColor = marker._baseColor;
        marker._baseColor = '#008a22';
        _liveSetMarkerColor(marker, '#008a22');
      }
    } else {
      container.classList.remove('matrix-theme');
      const scanlines = document.getElementById('matrixScanlines');
      if (scanlines) scanlines.remove();
      // Restore previous theme
      const prevTheme = container.dataset.matrixPrevTheme;
      if (prevTheme) {
        document.documentElement.setAttribute('data-theme', prevTheme);
        localStorage.setItem('meshcore-theme', prevTheme);
        const dt = document.getElementById('darkModeToggle');
        if (dt) { dt.innerHTML = prevTheme === 'dark' ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-moon"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-sun"/></svg>'; dt.disabled = false; }
        delete container.dataset.matrixPrevTheme;
      } else {
        const dt = document.getElementById('darkModeToggle');
        if (dt) dt.disabled = false;
      }
      for (const [key, marker] of Object.entries(nodeMarkers)) {
        if (marker._matrixPrevColor) {
          marker._baseColor = marker._matrixPrevColor;
          _liveSetMarkerColor(marker, marker._matrixPrevColor);
          delete marker._matrixPrevColor;
        }
      }
    }
  }

  function drawMatrixLine(from, to, color, onComplete, rawHex) {
    if (!animLayer || !pathsLayer) { if (onComplete) onComplete(); return; }
    const hexStr = rawHex || '';
    const bytes = [];
    for (let i = 0; i < hexStr.length; i += 2) {
      bytes.push(hexStr.slice(i, i + 2).toUpperCase());
    }
    if (bytes.length === 0) {
      for (let i = 0; i < 16; i++) bytes.push(((Math.random() * 256) | 0).toString(16).padStart(2, '0').toUpperCase());
    }

    const matrixGreen = '#00ff41';
    const TRAIL_LEN = Math.min(6, bytes.length);
    const DURATION_MS = VCR.mode === 'REPLAY' ? MATRIX_LEG_MS / VCR.speed : MATRIX_LEG_MS;
    const CHAR_INTERVAL = 0.06; // spawn a char every 6% of progress
    const charMarkers = [];
    let nextCharAt = CHAR_INTERVAL;
    let byteIdx = 0;

    const trail = L.polyline([from], {
      color: matrixGreen, weight: 1.5, opacity: 0.2, lineCap: 'round'
    }).addTo(pathsLayer);

    const trailCoords = [from];
    const startTime = performance.now();

    function tick(now) {
      if (!animLayer || !pathsLayer) {
        if (onComplete) onComplete();
        return;
      }
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / DURATION_MS);
      const lat = from[0] + (to[0] - from[0]) * t;
      const lon = from[1] + (to[1] - from[1]) * t;
      trailCoords.push([lat, lon]);
      trail.setLatLngs(trailCoords);

      // Remove old chars beyond trail length
      while (charMarkers.length > TRAIL_LEN) {
        const old = charMarkers.shift();
        try { animLayer.removeLayer(old.marker); } catch {}
      }

      // Fade existing chars
      for (let i = 0; i < charMarkers.length; i++) {
        const age = charMarkers.length - i;
        const op = Math.max(0.15, 1 - (age / TRAIL_LEN) * 0.7);
        const size = Math.max(10, 16 - age * 1.5);
        const el = charMarkers[i].marker.getElement();
        if (el) { el.style.opacity = op; el.style.fontSize = size + 'px'; }
      }

      // Spawn new char at intervals
      if (t >= nextCharAt && t < 1) {
        nextCharAt += CHAR_INTERVAL;
        const charEl = L.marker([lat, lon], {
          icon: L.divIcon({
            className: 'matrix-char',
            html: `<span style="color:#fff;font-family:'Courier New',monospace;font-size:16px;font-weight:bold;text-shadow:0 0 8px ${matrixGreen},0 0 16px ${matrixGreen},0 0 24px ${matrixGreen}60;pointer-events:none">${bytes[byteIdx % bytes.length]}</span>`,
            iconSize: [24, 18],
            iconAnchor: [12, 9]
          }),
          interactive: false
        }).addTo(animLayer);
        charMarkers.push({ marker: charEl });
        byteIdx++;
      }

      if (t < 1) {
        requestAnimationFrame(tick);
      } else {
        // Fade out
        const fadeStart = performance.now();
        function fadeOut(now) {
          if (!animLayer || !pathsLayer) {
            charMarkers.length = 0;
            if (onComplete) onComplete();
            return;
          }
          const ft = Math.min(1, (now - fadeStart) / 300);
          if (ft >= 1) {
            for (const cm of charMarkers) try { animLayer.removeLayer(cm.marker); } catch {}
            try { pathsLayer.removeLayer(trail); } catch {}
            charMarkers.length = 0;
          } else {
            const op = 1 - ft;
            for (const cm of charMarkers) {
              const el = cm.marker.getElement(); if (el) el.style.opacity = op * 0.5;
            }
            trail.setStyle({ opacity: op * 0.15 });
            requestAnimationFrame(fadeOut);
          }
        }
        setTimeout(() => requestAnimationFrame(fadeOut), 150);
        if (onComplete) onComplete();
      }
    }
    requestAnimationFrame(tick);
  }

  // The speed the map's animations run at: the replay speed during a
  // replay, real time otherwise (the saved speed is for replays, #1590).
  function animSpeed() {
    return VCR.mode === 'REPLAY' ? (VCR.speed || 1) : 1;
  }

  function tickDt(obj, fieldName, now) {
    if (obj[fieldName] === null) obj[fieldName] = now;
    const rawDt = now - obj[fieldName];
    const dt = Math.min(rawDt, 32);
    obj[fieldName] = now;
    return dt * animSpeed();
  }

  function stepPulse(pulse, now, isPaused) {
    const scaledDt = tickDt(pulse, 'lastPulse', now);

    if (!isPaused) {
      const dtSec = scaledDt / 1000;
      // Inner pulse (58px/sec, fade out 1.15/sec)
      pulse.r += 58 * dtSec;
      pulse.op -= 1.15 * dtSec;
      // Outer highlight ring (grow 20px/sec, fade out 1.35/sec)
      pulse.hl_r += 20 * dtSec;
      pulse.hl_op -= 1.35 * dtSec;
      pulse.hl_weight = pulse.hl_op > 0.4 ? 3 : 2;
    }
  }

  // A ghost marker's time left, in the same time as the packet's dot.
  function stepGhost(g, now, isPaused) {
    if (g.lastTick === null) g.lastTick = now;
    const dt = now - g.lastTick;
    g.lastTick = now;
    if (!isPaused) g.timeLeft -= dt * animSpeed();
  }

  function renderAnimations(now) {
    if (!animCtx) return;

    if (activeAnimations.length === 0 && activePulses.length === 0 && activeGhosts.length === 0) {
      isAnimating = false;
      animCtx.clearRect(0, 0, animCanvas.clientWidth, animCanvas.clientHeight);
      return;
    }

    const isPaused = VCR.mode === 'PAUSED' || VCR.speed === 0;

    // High-refresh guard: cap redraw at ~60fps. Progress is time-based
    // (tickDt reads each object's own elapsed delta, itself capped at 32ms),
    // so skipping a frame preserves motion exactly — this only stops 120/144Hz
    // displays from doing 2-2.4x the per-frame work for no visible benefit.
    // Skip only while running; paused frames fall through to the sleep path below.
    if (!isPaused && now - _lastAnimFrame < ANIM_MIN_FRAME_MS) {
      requestAnimationFrame(renderAnimations);
      return;
    }
    _lastAnimFrame = now;

    // Clear the canvas for this frame
    animCtx.clearRect(0, 0, animCanvas.clientWidth, animCanvas.clientHeight);

    // Render Ghosts (VCR-aware timeout)
    for (let i = activeGhosts.length - 1; i >= 0; i--) {
      const g = activeGhosts[i];
      stepGhost(g, now, isPaused);

      if (g.timeLeft <= 0) {
        if (animLayer && animLayer.hasLayer(g.marker)) {
          try { animLayer.removeLayer(g.marker); } catch { }
        }
        activeGhosts.splice(i, 1);
      }
    }

    // Render Pulses
    for (let i = activePulses.length - 1; i >= 0; i--) {
      const pulse = activePulses[i];
      stepPulse(pulse, now, isPaused);

      // Natural completion based purely on scaled simulation time
      // with a 30-second wall-clock safety backstop for engine stalls.
      if (pulse.op <= 0 || now - pulse.startTime > 30000) {
        activePulses.splice(i, 1);
        continue;
      }

      const pulseLayerPt = map.latLngToLayerPoint(pulse.pos);
      const pulsePt = {
        x: pulseLayerPt.x - canvasTopLeft.x,
        y: pulseLayerPt.y - canvasTopLeft.y
      };

      const W = animCanvas.clientWidth;
      const H = animCanvas.clientHeight;
      if (pulsePt.x >= -pulse.r && pulsePt.x <= W + pulse.r && pulsePt.y >= -pulse.r && pulsePt.y <= H + pulse.r) {
        // Inner expanding pulse
        animCtx.beginPath();
        animCtx.arc(pulsePt.x, pulsePt.y, pulse.r, 0, Math.PI * 2);
        animCtx.lineWidth = Math.max(0.3, 3 - pulse.r * 0.04);
        animCtx.strokeStyle = pulse.color;
        animCtx.globalAlpha = Math.max(0, pulse.op);
        animCtx.stroke();

        // Outer highlight ring (previously marker._highlightRing)
        if (pulse.hl_op > 0) {
          animCtx.beginPath();
          animCtx.arc(pulsePt.x, pulsePt.y, pulse.hl_r, 0, Math.PI * 2);
          animCtx.lineWidth = pulse.hl_weight;
          animCtx.strokeStyle = pulse.color;
          animCtx.globalAlpha = Math.max(0, pulse.hl_op);
          animCtx.stroke();
        }
      }
    }
    animCtx.globalAlpha = 1.0;

    for (let i = activeAnimations.length - 1; i >= 0; i--) {
      const anim = activeAnimations[i];
      const scaledDt = tickDt(anim, 'lastTick', now);

      // Advance progress only if we are not paused
      if (!isPaused) {
        anim.progress += scaledDt / PACKET_LEG_MS;
      }

      const t = Math.min(1, anim.progress);

      // Use LayerPoint math so coordinates lock to the moving pane
      const fromLayerPt = map.latLngToLayerPoint(anim.from);
      const toLayerPt = map.latLngToLayerPoint(anim.to);

      // Offset by the canvas's position within the pane to get drawable pixels.
      // #1514 S2 — reuse module-scoped scratch objects instead of allocating per frame.
      const fromPt = _scratchFrom;
      fromPt.x = fromLayerPt.x - canvasTopLeft.x;
      fromPt.y = fromLayerPt.y - canvasTopLeft.y;
      const toPt = _scratchTo;
      toPt.x = toLayerPt.x - canvasTopLeft.x;
      toPt.y = toLayerPt.y - canvasTopLeft.y;

      const W = animCanvas.clientWidth;
      const H = animCanvas.clientHeight;
      const cull = (fromPt.x < 0 && toPt.x < 0) || (fromPt.x > W && toPt.x > W) ||
        (fromPt.y < 0 && toPt.y < 0) || (fromPt.y > H && toPt.y > H);

      if (!cull) {
        const currentX = fromPt.x + (toPt.x - fromPt.x) * t;
        const currentY = fromPt.y + (toPt.y - fromPt.y) * t;

        // Draw Contrail (glow)
        animCtx.beginPath();
        animCtx.moveTo(fromPt.x, fromPt.y);
        animCtx.lineTo(currentX, currentY);
        animCtx.strokeStyle = anim.contrailColor;
        animCtx.lineWidth = 6;
        animCtx.globalAlpha = anim.opacity * 0.2;
        animCtx.lineCap = 'round';
        animCtx.stroke();

        // Draw Core Line
        animCtx.beginPath();
        animCtx.moveTo(fromPt.x, fromPt.y);
        animCtx.lineTo(currentX, currentY);
        if (anim.isDashed) {
          animCtx.setLineDash([4, 6]);
          animCtx.lineWidth = 1.5;
        } else {
          animCtx.lineWidth = 2;
        }
        animCtx.strokeStyle = anim.lineColor;
        animCtx.globalAlpha = anim.opacity;
        animCtx.stroke();
        animCtx.setLineDash([]); // Reset for next draw

        // Draw Leading Dot
        animCtx.beginPath();
        animCtx.arc(currentX, currentY, 3.5, 0, Math.PI * 2);
        animCtx.fillStyle = anim.hashFill;
        animCtx.fill();
        animCtx.lineWidth = 1.5;
        animCtx.strokeStyle = anim.hashOutline;
        animCtx.stroke();
        animCtx.globalAlpha = 1.0; // Reset
      }

      // Handle completion
      if (t >= 1) {
        createFadingLeafletLine(anim);
        if (anim.onComplete) anim.onComplete();
        activeAnimations.splice(i, 1);
      }
    }

    // SLEEP LOGIC: If paused, halt the loop and prepare all animations for a clean wake
    if (isPaused) {
      isAnimating = false;
      for (let i = 0; i < activeAnimations.length; i++) {
        activeAnimations[i].lastTick = null;
      }
      for (let i = 0; i < activeGhosts.length; i++) {
        activeGhosts[i].lastTick = null;
      }
      return; // Stop requesting frames. GPU goes to sleep.
    }

    requestAnimationFrame(renderAnimations);
  }

  function renderFades(now) {
    if (activeFades.length === 0) {
      isFading = false;
      return;
    }
    for (let i = activeFades.length - 1; i >= 0; i--) {
      const f = activeFades[i];
      if (!pathsLayer) continue;
      const fadeElapsed = now - f.lastFade;
              if (fadeElapsed >= 52) {
                const fadeTicks = Math.min(Math.floor(fadeElapsed / 52), 4);
        f.lastFade = now;
        f.opacity -= 0.1 * fadeTicks;
        if (f.opacity <= 0) {
          if (pathsLayer) { pathsLayer.removeLayer(f.line); pathsLayer.removeLayer(f.contrail); }
          recentPaths = recentPaths.filter(p => p.line !== f.line);
          activeFades.splice(i, 1);
        } else {
          f.line.setStyle({ opacity: f.opacity });
          f.contrail.setStyle({ opacity: f.opacity * 0.15 });
        }
      }
    }
    if (activeFades.length > 0) {
      requestAnimationFrame(renderFades);
    } else {
      isFading = false;
    }
  }

  function createFadingLeafletLine(anim) {
    if (!pathsLayer) return;

    const contrail = L.polyline([anim.from, anim.to], {
      pane: 'animationsPane', // #1514 M2 — fades stack with the moving phase (z=625).
      color: anim.contrailColor, weight: 6, opacity: anim.opacity * 0.2, lineCap: 'round'
    }).addTo(pathsLayer);

    const line = L.polyline([anim.from, anim.to], {
      pane: 'animationsPane', // #1514 M2 — fades stack with the moving phase (z=625).
      color: anim.lineColor, weight: anim.isDashed ? 1.5 : 2, opacity: anim.opacity,
      lineCap: 'round', dashArray: anim.isDashed ? '4 6' : null,
      className: anim.uncertain ? 'live-path-uncertain' : ''
    }).addTo(pathsLayer);

          recentPaths.push({ line, glowLine: contrail, time: Date.now() });
          while (recentPaths.length > 5) {
            const old = recentPaths.shift();
            if (pathsLayer) { pathsLayer.removeLayer(old.line); pathsLayer.removeLayer(old.glowLine); }
      activeFades = activeFades.filter(f => f.line !== old.line);
    }

    activeFades.push({
      line: line,
      contrail: contrail,
      opacity: anim.opacity,
      lastFade: performance.now()
    });

    if (!isFading) {
      isFading = true;
      requestAnimationFrame(renderFades);
    }
  }

  // uncertain (#912 M1): a segment at a 1-byte hop (Mark) or of a path whose
  // 1-byte hops were left out (Hide): dashed and lighter, in its own colour.
  function drawAnimatedLine(from, to, color, onComplete, overrideOpacity, rawHex, hash, uncertain) {
    // GUARD: Prevent stale callbacks from pushing to a destroyed map
    if (!map || !animCtx) {
      if (onComplete) onComplete();
      return;
    }

    if (matrixMode) return drawMatrixLine(from, to, color, onComplete, rawHex);

    const isGhostLine = overrideOpacity != null;
    const mainOpacity = overrideOpacity ?? (uncertain ? UNCERTAIN_SEGMENT_OPACITY : 0.8);
    const isDashed = isGhostLine || !!uncertain;

    var hashFill = '#fff';
    var hashOutline = color;
    var contrailColor = color;

    if (colorByHash && hash && !isGhostLine && window.HashColor) {
      var hsl = HashColor.hashToHsl(hash, _liveTheme());
      hashFill = hsl;
      hashOutline = HashColor.hashToOutline(hash, _liveTheme());
      contrailColor = hsl;
    }

    // Push to the hardware-accelerated canvas engine
    activeAnimations.push({
      from: from,
      to: to,
      progress: 0, // Start at 0%
      lastTick: null,
      opacity: mainOpacity,
      isDashed: isDashed,
      uncertain: !!uncertain,
      lineColor: (colorByHash && hash && !isGhostLine && window.HashColor) ? hashFill : color,
      contrailColor: contrailColor,
      hashFill: hashFill,
      hashOutline: hashOutline,
      onComplete: onComplete
    });

    // WAKE LOGIC: Kickstart the loop if it is currently sleeping
    if (!isAnimating) {
      isAnimating = true;
      requestAnimationFrame(renderAnimations);
    }
  }

  function showHeatMap() {
    if (!map) return; // a Heat click during init: applyLiveControlEffects() builds it
    if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
    const points = [];
    Object.values(nodeData).forEach(n => {
      points.push([n.lat, n.lon, nodeActivity[n.public_key] || 1]);
    });
    for (const [key, count] of Object.entries(nodeActivity)) {
      const marker = nodeMarkers[key];
      if (marker && !nodeData[key]) {
        const ll = marker.getLatLng();
        points.push([ll.lat, ll.lng, count]);
      }
    }
    if (points.length && typeof L.heatLayer === 'function') {
      var savedOpacity = parseFloat(localStorage.getItem('meshcore-live-heatmap-opacity'));
      if (isNaN(savedOpacity)) savedOpacity = 0.3;
      heatLayer = L.heatLayer(points, HeatGradient.options()).addTo(map);
      // Set overall layer opacity via canvas element
      if (heatLayer._canvas) { heatLayer._canvas.style.opacity = savedOpacity; }
      else { setTimeout(function() { if (heatLayer && heatLayer._canvas) heatLayer._canvas.style.opacity = savedOpacity; }, 100); }
      window._meshcoreLiveHeatLayer = heatLayer;
    }
  }

  function hideHeatMap() {
    if (heatLayer && map) map.removeLayer(heatLayer);
    heatLayer = null;
  }

  /** Extract channel row style from a packet (shared by feed item builders). */
  function _getChannelStyle(pkt) {
    if (!window.ChannelColors) return '';
    var d = pkt.decoded || {};
    var p = d.payload || {};
    var typeName = p.type || (d.header || {}).payloadTypeName || '';
    var ch = p.channel || null;
    return window.ChannelColors.getRowStyle(typeName, ch);
  }

  /** A feed row's left edge, the same in all three row builders (#1909):
   *  the scope or hash stripe (mirrors the packets table's border-left),
   *  then a picked channel colour on a GRP_TXT row (#271), which wins. */
  function styleFeedRow(item, pkt, hash) {
    var stripe = feedStripeColor(pkt, hash);
    if (stripe) item.style.borderLeft = '4px solid ' + stripe;
    var cs = _getChannelStyle(pkt);
    if (cs) item.style.cssText += cs;
  }

  // #1986: a channel data packet is named by what it holds (channel-data.js:
  // Picture, an app name or Channel Data); other types keep their enum name.
  function feedTypeLabel(typeName, payload) {
    if (typeName !== 'GRP_DATA' || !window.ChannelData) return typeName;
    return window.ChannelData.label(payload) || typeName;
  }

  // Feed text: a message's text or a node's name; for a picture, the sender
  // named in its envelope (untrusted, written with escapeHtml).
  function feedText(typeName, payload) {
    return payload.text || payload.name || pictureSender(typeName, payload);
  }

  function pictureSender(typeName, payload) {
    if (typeName !== 'GRP_DATA' || !window.ChannelData) return '';
    const pic = window.ChannelData.picture(payload);
    return pic ? pic.sender : '';
  }

  /** Build a clickable 12×12 color dot for a channel feed item (#674). */
  function _feedColorDot(channel) {
    if (!channel || !window.ChannelColors) return '';
    var c = window.ChannelColors.get(channel);
    var bg = c || 'transparent';
    var border = c ? c : 'var(--border-color, #555)';
    var style = c
      ? 'background:' + bg + ';border:1px solid ' + border
      : 'background:transparent;border:1px dashed ' + border;
    return '<span class="feed-color-dot" data-channel="' + escapeHtml(channel) + '" style="display:inline-block;width:18px;height:18px;border-radius:50%;' + style + ';cursor:pointer;vertical-align:middle;margin-left:4px;flex-shrink:0" title="Set color for ' + escapeHtml(channel) + '"></span>';
  }

  function addFeedItemDOM(icon, typeName, payload, hops, color, pkt, feed) {
    const text = feedText(typeName, payload);
    const preview = text ? ' ' + (text.length > 35 ? text.slice(0, 35) + '…' : text) : '';
    const hopStr = hops.length ? `<span class="feed-hops">${hops.length}⇢</span>` : '';
    const obsBadge = pkt.observation_count > 1 ? `<span class="badge badge-obs" style="font-size:10px;margin-left:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ${pkt.observation_count}</span>` : '';
    const iataBadge = obsIataBadgeHtml(pkt);
    const anomalyIcon = (pkt.decoded && pkt.decoded.anomaly) ? '<span title="Anomaly detected" style="margin-left:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span>' : '';
    var _ccPayload2 = (pkt.decoded || {}).payload || {};
    var _ccChan = (typeName === 'GRP_TXT' || typeName === 'CHAN') ? (_ccPayload2.channel || null) : null;
    var dotHtml = _ccChan ? _feedColorDot(_ccChan) : '';
    const item = document.createElement('div');
    item.className = 'live-feed-item';
    item.setAttribute('tabindex', '0');
    item.setAttribute('role', 'button');
    item.style.cursor = 'pointer';
    styleFeedRow(item, pkt, pkt.hash);
    item.innerHTML = `
      <span class="feed-icon" style="color:${color}">${icon}</span>
      <span class="feed-type" style="color:${color}">${escapeHtml(feedTypeLabel(typeName, payload))}</span>
      ${dotHtml}${transportBadge(pkt.route_type)}${hopStr}${obsBadge}${iataBadge}${anomalyIcon}
      <span class="feed-text">${escapeHtml(preview)}</span>
      <span class="feed-time" data-ts="${pkt._ts || Date.now()}">${formatLiveTimestampHtml(pkt._ts || Date.now())}</span>
    `;
    if (_ccChan) item._ccChannel = _ccChan; // channel color picker (#674)
    item.addEventListener('click', () => showFeedCard(item, pkt, color));
    feed.appendChild(item);
  }

  // Dedup: hash → {element, count, pkt, packets[], createdAt}
  // First packet with hash A creates a feed item.
  // Any packet with hash A arriving within 30s updates that item's count.
  // packets[] stores all observations for replay.
  const feedDedup = new Map();
  const DEDUP_WINDOW = 30000;
  // #883 M3: a hard cap (entries hold a DOM node and the packets). A Map
  // iterates in insertion order, so the first key is the oldest.
  const FEED_DEDUP_MAX = 200;
  function rememberFeedItem(hash, entry) {
    feedDedup.set(hash, entry);
    while (feedDedup.size > FEED_DEDUP_MAX) feedDedup.delete(feedDedup.keys().next().value);
  }

  // #1033 C: the feed holds still while a mouse is over it, so a row can't
  // slide away from under the pointer before the click. Feed work that
  // arrives meanwhile is held here (args in arrival order) behind an "N new"
  // counter and replayed when the pointer leaves. Bounded: past `max` calls
  // the oldest are dropped and release() reports an overflow, so the caller
  // rebuilds once from the VCR buffer instead (nothing is lost; the buffer
  // holds every packet). `key` names the feed row a call would add (null for
  // an update of a row already shown); count() is the distinct keys, capped
  // at max too.
  function createFeedHold(max) {
    var calls = [];
    var keys = new Set();
    var overflow = false;
    var frozen = false;
    return {
      get frozen() { return frozen; },
      freeze: function () { frozen = true; },
      hold: function (key, args) {
        if (!frozen) return false;
        calls.push(args);
        if (calls.length > max) { calls.shift(); overflow = true; }
        if (key != null && keys.size < max) keys.add(key);
        return true;
      },
      count: function () { return keys.size; },
      overflowed: function () { return overflow; },
      release: function () {
        var out = { calls: calls, overflow: overflow };
        frozen = false; calls = []; keys = new Set(); overflow = false;
        return out;
      },
      drop: function () { calls = []; keys = new Set(); overflow = false; }
    };
  }
  const FEED_HOLD_MAX = 200;
  let feedHold = createFeedHold(FEED_HOLD_MAX);

  // The row key a held packet counts as: none when it only updates a row the
  // feed shows (same hash inside the dedup window), else its hash (or a
  // fresh object for a hashless packet).
  function feedHoldKey(pkt) {
    const entry = pkt.hash ? feedDedup.get(pkt.hash) : null;
    if (entry && (Date.now() - entry.createdAt) < DEDUP_WINDOW) return null;
    return pkt.hash || {};
  }

  function updateFeedHeldCount() {
    const el = document.getElementById('liveFeedHeld');
    if (!el) return;
    const n = feedHold.count();
    el.hidden = n === 0;
    el.textContent = n === 0 ? '' : (feedHold.overflowed() ? n + '+ new' : n + ' new');
  }

  function releaseFeedHold() {
    if (!feedHold.frozen) return;
    const held = feedHold.release();
    if (held.overflow) rebuildFeedList();
    else for (const args of held.calls) showFeedGroup.apply(null, args);
    updateFeedHeldCount();
  }

  // Bound once per mount on the feed panel (destroy() removes #app's subtree).
  function wireFeedHold(feedEl) {
    feedEl.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return; // desktop only: a tap must not freeze the feed
      feedHold.freeze();
    });
    feedEl.addEventListener('pointerleave', releaseFeedHold);
  }

  // One hash group into the feed: the row, then every observation stored on
  // its dedup entry for the replay tree.
  function showFeedGroup(icon, typeName, payload, hops, color, pkt, packets) {
    addFeedItem(icon, typeName, payload, hops, color, pkt);
    if (pkt.hash && feedDedup.has(pkt.hash)) {
      const entry = feedDedup.get(pkt.hash);
      // Append observations — don't overwrite (each renderPacketTree call may have 1 or many)
      for (const p of packets) {
        if (!entry.packets.some(ep => ep.path_json === p.path_json && ep.observer === p.observer)) {
          entry.packets.push(p);
        }
      }
    }
  }

  function addFeedItem(icon, typeName, payload, hops, color, pkt) {
    const feedPanel = document.getElementById('liveFeed');
    const feed = feedPanel ? feedPanel.querySelector('.panel-content') : null;
    if (!feed) return;
    if (showOnlyFavorites && !packetInvolvesFavorite(pkt)) return;

    const hash = pkt.hash;
    const incomingObs = pkt.observation_count || 1;

    // Dedup: same hash within window → update existing entry
    if (hash && feedDedup.has(hash)) {
      const entry = feedDedup.get(hash);
      if ((Date.now() - entry.createdAt) < DEDUP_WINDOW) {
        entry.count += incomingObs;
        entry.packets.push(pkt);
        // Ensure badge exists
        let badge = entry.element.querySelector('.badge-obs');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'badge badge-obs';
          badge.style.cssText = 'font-size:10px;margin-left:4px';
          const ref = entry.element.querySelector('.feed-hops') || entry.element.querySelector('.feed-type');
          if (ref) ref.after(badge); else entry.element.appendChild(badge);
        }
        badge.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ' + entry.count;
        // Flash + move to top
        entry.element.classList.remove('live-feed-enter');
        void entry.element.offsetWidth; // force reflow
        entry.element.classList.add('live-feed-enter');
        requestAnimationFrame(() => requestAnimationFrame(() => entry.element.classList.remove('live-feed-enter')));
        // Re-add to DOM top (works even if it was trimmed out)
        feed.prepend(entry.element);
        // Update timestamp to latest observation (#701)
        var _dedupTimeSpan = entry.element.querySelector('.feed-time');
        if (_dedupTimeSpan) {
          var _dedupNow = pkt._ts || Date.now();
          _dedupTimeSpan.setAttribute('data-ts', _dedupNow);
          _dedupTimeSpan.innerHTML = formatLiveTimestampHtml(_dedupNow);
        }
        entry.pkt.observation_count = entry.count;
        return;
      }
      // Window expired — fall through to create new entry
      feedDedup.delete(hash);
    }

    // Create new feed item
    const text = feedText(typeName, payload);
    const preview = text ? ' ' + (text.length > 35 ? text.slice(0, 35) + '…' : text) : '';
    const hopStr = hops.length ? `<span class="feed-hops">${hops.length}⇢</span>` : '';
    const obsBadge = incomingObs > 1 ? `<span class="badge badge-obs" style="font-size:10px;margin-left:4px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ${incomingObs}</span>` : '';
    const iataBadge = obsIataBadgeHtml(pkt);
    var _ccPayload3 = (pkt.decoded || {}).payload || {};
    var _ccChan3 = (typeName === 'GRP_TXT' || typeName === 'CHAN') ? (_ccPayload3.channel || null) : null;
    var dotHtml3 = _ccChan3 ? _feedColorDot(_ccChan3) : '';

    const item = document.createElement('div');
    item.className = 'live-feed-item live-feed-enter';
    item.setAttribute('tabindex', '0');
    item.setAttribute('role', 'button');
    if (hash) item.setAttribute('data-hash', hash);
    item.style.cursor = 'pointer';
    styleFeedRow(item, pkt, hash);
    item.innerHTML = `
      <span class="feed-icon" style="color:${color}">${icon}</span>
      <span class="feed-type" style="color:${color}">${escapeHtml(feedTypeLabel(typeName, payload))}</span>
      ${dotHtml3}${transportBadge(pkt.route_type)}${hopStr}${obsBadge}${iataBadge}
      <span class="feed-text">${escapeHtml(preview)}</span>
      <span class="feed-time" data-ts="${pkt._ts || Date.now()}">${formatLiveTimestampHtml(pkt._ts || Date.now())}</span>
    `;
    if (_ccChan3) item._ccChannel = _ccChan3; // channel color picker (#674)
    markMineMaybe(item, pkt._mineMatch);
    item.addEventListener('click', () => showFeedCard(item, pkt, color));
    feed.prepend(item);
    requestAnimationFrame(() => requestAnimationFrame(() => item.classList.remove('live-feed-enter')));
    // #1207: trim to 25 items, but never evict the empty-state placeholder.
    while (feed.querySelectorAll('.live-feed-item').length > 25) {
      var _items = feed.querySelectorAll('.live-feed-item');
      feed.removeChild(_items[_items.length - 1]);
    }

    // Register
    if (hash) {
      rememberFeedItem(hash, { element: item, count: incomingObs, pkt, packets: [pkt], createdAt: Date.now() });
      // Prune stale entries
      if (feedDedup.size > 100) {
        const cutoff = Date.now() - DEDUP_WINDOW;
        for (const [k, v] of feedDedup) {
          if (v.createdAt < cutoff) feedDedup.delete(k);
        }
      }
    }
  }

  function showFeedCard(anchor, pkt, color) {
    document.querySelector('.feed-detail-card')?.remove();
    const decoded = pkt.decoded || {};
    const header = decoded.header || {};
    const payload = decoded.payload || {};
    const hops = decoded.path?.hops || [];
    const typeName = header.payloadTypeName || 'UNKNOWN';
    const text = payload.text || '';
    const sender = payload.name || payload.sender || payload.senderName || pictureSender(typeName, payload);
    const channel = payload.channelName || (payload.channelHash != null ? 'Ch ' + payload.channelHash : '');
    const snr = pkt.SNR ?? pkt.snr ?? null;
    const rssi = pkt.RSSI ?? pkt.rssi ?? null;
    const observer = pkt.observer_name || pkt.observer || '';
    const pktId = pkt.id || '';
    const followHash = window.LiveFollow ? window.LiveFollow.parseFollowParam(pkt.hash) : null;

    const card = document.createElement('div');
    card.className = 'feed-detail-card';
    card.innerHTML = `
      <div class="panel-header" style="border-left:3px solid ${color}">
        <strong>${escapeHtml(feedTypeLabel(typeName, payload))}</strong>
        ${sender ? `<span class="fdc-sender">${escapeHtml(sender)}</span>` : ''}
        <button class="fdc-close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
      </div>
      ${text ? `<div class="fdc-text">${escapeHtml(text.length > 120 ? text.slice(0, 120) + '…' : text)}</div>` : ''}
      <div class="fdc-meta">
        ${channel ? `<span><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg> ${escapeHtml(channel)}</span>` : ''}
        ${hops.length ? `<span><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-shuffle"/></svg> ${hops.length} hops</span>` : ''}
        ${snr != null ? `<span><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-cell-signal-high"/></svg> ${Number(snr).toFixed(1)} dB</span>` : ''}
        ${rssi != null ? `<span><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> ${rssi} dBm</span>` : ''}
        ${observer ? `<span><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ${escapeHtml(observer)}</span>` : ''}
      </div>
      ${pkt.hash ? `<a class="fdc-link" href="#/packets/${pkt.hash.toLowerCase()}">View in packets →</a>` : ''}
      <button class="fdc-replay">↻ Replay</button>
      ${followHash ? '<button type="button" class="fdc-follow">Follow ▶</button>' : ''}
    `;
    card.querySelector('.fdc-close').addEventListener('click', (e) => { e.stopPropagation(); card.remove(); });
    card.querySelector('.fdc-replay').addEventListener('click', (e) => {
      e.stopPropagation();
      const dedupEntry = pkt.hash && feedDedup.get(pkt.hash);
      const replayPkts = (dedupEntry && dedupEntry.packets.length > 1) ? dedupEntry.packets : [pkt];
      const uniquePaths = new Set(replayPkts.map(p => p.path_json || JSON.stringify(p.decoded?.path?.hops || [])));
      console.log('[replay] hash=' + pkt.hash + ' pkts=' + replayPkts.length + ' uniquePaths=' + uniquePaths.size, [...uniquePaths].slice(0, 3));
      renderPacketTree(replayPkts, true);
    });
    const followBtn = card.querySelector('.fdc-follow');
    if (followBtn) {
      followBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        card.remove();
        if (_feedCardDismiss) { document.removeEventListener('click', _feedCardDismiss); _feedCardDismiss = null; }
        startFollow(followHash, { settleMs: followSettleMs(pkt._ts) });
      });
    }
    // #839 — one open card at a time (the old one is removed above), so one
    // module ref; destroy() removes it when Live is left with the card open.
    if (_feedCardDismiss) document.removeEventListener('click', _feedCardDismiss);
    _feedCardDismiss = function dismiss(e) {
      if (!card.contains(e.target) && !anchor.contains(e.target)) {
        card.remove();
        document.removeEventListener('click', dismiss);
        if (_feedCardDismiss === dismiss) _feedCardDismiss = null;
      }
    };
    document.addEventListener('click', _feedCardDismiss);
    const feedEl = document.getElementById('liveFeed');
    if (feedEl) feedEl.parentElement.appendChild(card);
    // #1619: register the popup with the live DragManager so users can move
    // it out from behind the legend (responsive gate is handled inside the
    // manager via its `enabled` flag — no extra wiring required here).
    if (window._liveDragMgr) {
      try { window._liveDragMgr.register(card); } catch (_) { /* ignore */ }
    }
  }

  // === #880 Follow a packet ===
  // live-follow.js holds the pure model/schedule/summary; this is the thin
  // controller: one fetch, one rAF loop, one Esc listener, one layer, one
  // card. Everything lives on followState; stopFollow() releases it all.

  // Wait before the one fetch (LiveFollow.settleMs): what is left of the
  // propagation window, so late observations reach the DB first.
  function followSettleMs(tsMs) {
    const LF = window.LiveFollow;
    return LF.settleMs(tsMs, LF.settleBufferMs(followSettings(), window.PROPAGATION_BUFFER_MS), Date.now());
  }

  // #880 M3 — the viewer's replay settings (customizer Display > Live Map),
  // read when a follow starts or loads; LiveFollow.SETTINGS validates them.
  function followSettings() {
    return window.SITE_CONFIG && window.SITE_CONFIG.follow;
  }

  function prefersReducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (_) { return false; }
  }

  // The clock-skew list is only used to flag observers; fetched at most once
  // per Live visit.
  function getFollowSkew() {
    if (!_followSkewPromise) {
      _followSkewPromise = fetch('/api/observers/clock-skew')
        .then(function(r) { return r.ok ? r.json() : []; })
        .catch(function() { return []; });
    }
    return _followSkewPromise;
  }

  // iconId is always a literal Phosphor sprite id from this file.
  function followIcon(iconId) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#' + iconId);
    svg.appendChild(use);
    return svg;
  }

  function followEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function followButton(cls, label, icon) {
    const b = followEl('button', cls);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    if (icon) b.appendChild(followIcon(icon));
    return b;
  }

  function setFollowArmed(on) {
    followArmed = !!on;
    document.querySelectorAll('.live-page .live-follow-next').forEach(function(btn) {
      btn.setAttribute('aria-pressed', followArmed ? 'true' : 'false');
      btn.classList.toggle('active', followArmed);
      btn.title = followArmed ? 'Waiting for the next packet; click to cancel'
        : 'Follow next packet: replay how the next visible packet spreads through the mesh';
      if (btn.classList.contains('live-follow-next--menu')) {
        btn.textContent = followArmed ? 'Waiting for next packet… (cancel)' : 'Follow next packet';
      }
    });
  }

  // On a phone the controls panel covers the map, and the replay is the
  // point of a follow: fold the panel away when one is armed or starts.
  function collapseControlsOnPhone() {
    if (collapseLiveControls && window.matchMedia && window.matchMedia('(max-width: 768px)').matches) {
      collapseLiveControls();
    }
  }

  function showFollowToast(text) {
    const page = document.querySelector('.live-page');
    if (!page) return;
    page.querySelector('.live-follow-toast')?.remove();
    const t = followEl('div', 'live-follow-toast', text);
    t.setAttribute('role', 'status');
    page.appendChild(t);
    if (_followToastTimer) clearTimeout(_followToastTimer);
    _followToastTimer = setTimeout(function() { _followToastTimer = null; t.remove(); }, 4000);
  }

  // Deep link #/live?follow=<hash>, read once per init after loadNodes().
  function startFollowFromHash() {
    if (!window.LiveFollow || !getHashParams) return;
    const raw = getHashParams().get(window.LiveFollow.HASH_PARAM);
    if (raw == null) return;
    const h = window.LiveFollow.parseFollowParam(raw);
    if (h) startFollow(h, { settleMs: 0 });
    else showFollowToast('Not a packet hash: cannot follow this link.');
  }

  function buildFollowCard(st) {
    const card = followEl('div', 'live-follow-card');
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', 'Following packet');
    const head = followEl('div', 'panel-header lf-header');
    head.appendChild(followEl('strong', 'lf-title', 'FOLLOWING'));
    st.typeEl = followEl('span', 'lf-type', st.hash.slice(0, 8) + '…');
    head.appendChild(st.typeEl);
    const close = followButton('lf-close', 'Stop following', 'ph-x');
    close.addEventListener('click', function(e) { e.stopPropagation(); stopFollow(); });
    head.appendChild(close);
    card.appendChild(head);

    st.statusEl = followEl('div', 'lf-status', 'Loading…');
    st.statusEl.setAttribute('aria-live', 'polite');
    card.appendChild(st.statusEl);
    const bar = followEl('div', 'lf-progress');
    st.barEl = followEl('div', 'lf-bar');
    bar.appendChild(st.barEl);
    card.appendChild(bar);

    const ctl = followEl('div', 'lf-controls');
    st.pauseBtn = followButton('vcr-btn lf-pause', 'Pause', 'ph-pause');
    st.pauseBtn.addEventListener('click', function(e) { e.stopPropagation(); toggleFollowPause(st); });
    st.restartBtn = followButton('vcr-btn lf-restart', 'Restart', 'ph-arrow-clockwise');
    st.restartBtn.addEventListener('click', function(e) { e.stopPropagation(); restartFollow(st); });
    ctl.appendChild(st.pauseBtn);
    ctl.appendChild(st.restartBtn);
    st.controlsEl = ctl;
    card.appendChild(ctl);

    st.summaryEl = followEl('div', 'lf-summary');
    st.summaryEl.hidden = true;
    card.appendChild(st.summaryEl);

    const page = document.querySelector('.live-page');
    if (page) page.appendChild(card);
    st.card = card;
  }

  function setFollowStatus(st, text, pct) {
    if (st.statusEl) st.statusEl.textContent = text;
    if (st.barEl && pct != null) st.barEl.style.width = Math.max(0, Math.min(100, pct)) + '%';
  }

  function startFollow(hash, opts) {
    const LF = window.LiveFollow;
    const h = LF ? LF.parseFollowParam(hash) : null;
    if (!h || !map) return false;
    stopFollow({ keepUrl: true });
    setFollowArmed(false);
    const st = followState = {
      hash: h, settleTimer: null, rafId: null, keyHandler: null,
      layer: L.layerGroup().addTo(map), card: null,
      model: null, sched: null, ptr: 0, startTs: 0, pausedElapsed: null,
      rings: [], ringRadii: [], litRelays: 0, depthShown: -1, done: false, reduced: false,
    };
    if (moments) moments.onModeChange();
    if (kiosk) kiosk.onModeChange();
    setLiveHashParam(LF.HASH_PARAM, h);
    collapseControlsOnPhone();
    buildFollowCard(st);
    st.keyHandler = function onFollowKey(e) { if (e.key === 'Escape') stopFollow(); };
    document.addEventListener('keydown', st.keyHandler);
    const settle = Math.max(0, Number(opts && opts.settleMs) || 0);
    setFollowStatus(st, settle ? 'Waiting ' + Math.ceil(settle / 1000) + ' s for late observations…' : 'Loading…', 0);
    st.controlsEl.hidden = true;
    st.settleTimer = setTimeout(function() { st.settleTimer = null; loadFollow(st); }, settle);
    return true;
  }

  async function loadFollow(st) {
    const LF = window.LiveFollow;
    let detail;
    let skewList = [];
    try {
      const res = await Promise.all([fetch('/api/packets/' + st.hash), getFollowSkew(), _observerRosterPromise]);
      if (st !== followState) return;
      if (!res[0].ok) throw new Error(res[0].status === 404 ? 'Packet not found.' : 'Could not load the packet.');
      skewList = res[1];
      detail = await res[0].json();
    } catch (err) {
      if (st !== followState) return;
      showFollowError(st, err && /^(Packet|Could)/.test(err.message) ? err.message : 'Could not load the packet.');
      return;
    }
    if (st !== followState) return;
    const labels = window.PayloadLabels && window.PayloadLabels.api;
    st.model = LF.reduceFollow(detail, {
      roster: observerRoster,
      skew: LF.buildSkewMap(skewList),
      resolveHops: resolveHopEntries,
      severity: window.observerSkewSeverity,
      typeName: function(id) { return labels ? labels.enumNameById(id) : null; },
    });
    st.reduced = prefersReducedMotion();
    st.sched = LF.buildFollowSchedule(st.model,
      Object.assign(LF.replayOptions(followSettings()), { reducedMotion: st.reduced }));
    st.typeEl.textContent = st.model.typeName + ' · ' + st.hash.slice(0, 8) + '…';
    computeFollowRings(st);
    fitFollowBounds(st);
    st.controlsEl.hidden = st.reduced;
    if (!st.model.replayable) setFollowStatus(st, 'Path replay not meaningful for this route type.', 100);
    runFollow(st);
  }

  function showFollowError(st, msg) {
    setFollowStatus(st, msg, 0);
    st.controlsEl.hidden = true;
    st.summaryEl.hidden = false;
    st.summaryEl.textContent = '';
    const retry = followEl('button', 'vcr-btn lf-retry', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', function(e) {
      e.stopPropagation();
      st.summaryEl.hidden = true;
      setFollowStatus(st, 'Loading…', 0);
      loadFollow(st);
    });
    st.summaryEl.appendChild(retry);
  }

  // Ring d reaches the farthest positioned relay/observer at depth d.
  function computeFollowRings(st) {
    const m = st.model;
    if (!m.origin || !window.HopResolver) return;
    const o = m.origin.pos;
    const far = function(p, d) {
      if (!p) return;
      const meters = HopResolver.haversineKm(o[0], o[1], p[0], p[1]) * 1000;
      if (!(st.ringRadii[d] >= meters)) st.ringRadii[d] = meters;
    };
    for (const r of m.relays) far(r.pos, r.depth);
    for (const ob of m.observers) far(ob.pos, ob.late ? m.depth : Math.min(ob.hops, m.depth));
  }

  function fitFollowBounds(st) {
    const m = st.model;
    const pts = [];
    if (m.origin) pts.push(m.origin.pos);
    for (const r of m.relays) if (r.pos) pts.push(r.pos);
    for (const ob of m.observers) if (ob.pos) pts.push(ob.pos);
    if (!pts.length || !map) return;
    const phone = window.innerWidth <= 768;
    // The phone sheet grows to its 40vh cap when the summary shows; pad for
    // that from the start so it never covers markers (live.css).
    const cardH = Math.max(st.card ? st.card.offsetHeight : 0, phone ? Math.round(window.innerHeight * 0.4) : 0);
    try {
      map.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: [40, 60],
        paddingBottomRight: phone ? [40, cardH + 70] : [340, 110],
        maxZoom: 13, animate: !st.reduced,
      });
    } catch (_) { /* degenerate bounds */ }
  }

  function runFollow(st) {
    st.ptr = 0;
    st.done = false;
    if (st.reduced) { applyFollowEvents(st, Infinity); return; }
    st.startTs = performance.now();
    st.pausedElapsed = null;
    st.rafId = requestAnimationFrame(followTick);
  }

  function followTick(now) {
    const st = followState;
    if (!st || !st.sched) return;
    st.rafId = null;
    const elapsed = now - st.startTs;
    applyFollowEvents(st, elapsed);
    const growing = growFollowRings(st, elapsed);
    if (st.ptr < st.sched.events.length || growing) st.rafId = requestAnimationFrame(followTick);
  }

  function toggleFollowPause(st) {
    if (st !== followState || !st.sched || st.reduced) return;
    if (st.pausedElapsed == null) {
      if (st.rafId) { cancelAnimationFrame(st.rafId); st.rafId = null; }
      st.pausedElapsed = performance.now() - st.startTs;
      st.pauseBtn.replaceChildren(followIcon('ph-play'));
      st.pauseBtn.setAttribute('aria-label', 'Resume'); st.pauseBtn.title = 'Resume';
    } else {
      st.startTs = performance.now() - st.pausedElapsed;
      st.pausedElapsed = null;
      st.pauseBtn.replaceChildren(followIcon('ph-pause'));
      st.pauseBtn.setAttribute('aria-label', 'Pause'); st.pauseBtn.title = 'Pause';
      st.rafId = requestAnimationFrame(followTick);
    }
  }

  function restartFollow(st) {
    if (st !== followState || !st.sched) return;
    if (st.rafId) { cancelAnimationFrame(st.rafId); st.rafId = null; }
    st.layer.clearLayers();
    st.rings = [];
    st.litRelays = 0;
    st.depthShown = -1;
    st.summaryEl.hidden = true;
    st.controlsEl.hidden = false;
    st.card.classList.remove('lf-finished');
    if (st.pausedElapsed != null) {
      st.pauseBtn.replaceChildren(followIcon('ph-pause'));
      st.pauseBtn.setAttribute('aria-label', 'Pause'); st.pauseBtn.title = 'Pause';
    }
    runFollow(st);
  }

  function applyFollowEvents(st, elapsed) {
    const ev = st.sched.events;
    while (st.ptr < ev.length && ev[st.ptr].at <= elapsed) applyFollowEvent(st, ev[st.ptr++]);
    if (!st.done && st.model.replayable && st.depthShown >= 0) {
      const D = st.model.depth;
      setFollowStatus(st, 'Hop ' + st.depthShown + ' / ' + D + (st.model.origin ? '' : ' · origin unknown'),
        st.sched.totalMs ? Math.min(100, (elapsed / st.sched.totalMs) * 100) : 100);
    }
  }

  function followMarker(pos, cls, labelText, flagged) {
    const el = followEl('div', 'lf-marker ' + cls);
    el.appendChild(followEl('span', 'lf-dot'));
    if (labelText) {
      const lab = followEl('span', 'lf-label', labelText);
      if (flagged) {
        const f = followIcon('ph-clock');
        f.setAttribute('class', 'ph-icon lf-clock-flag');
        lab.appendChild(f);
      }
      el.appendChild(lab);
    }
    return L.marker(pos, {
      icon: L.divIcon({ className: 'live-follow-icon', html: el, iconSize: [0, 0] }),
      interactive: false, keyboard: false, pane: 'liveAnimPane',
    });
  }

  function applyFollowEvent(st, e) {
    const m = st.model;
    if (e.kind === 'origin') {
      if (m.origin) followMarker(m.origin.pos, 'lf-origin', m.origin.name).addTo(st.layer);
    } else if (e.kind === 'ring') {
      st.depthShown = e.depth;
      const radius = st.ringRadii[e.depth];
      if (!m.replayable || !m.origin || !(radius > 0)) return;
      const c = L.circle(m.origin.pos, {
        radius: st.reduced ? radius : 1, color: cssVar('--follow-ring'), weight: 2,
        opacity: 0.8, fill: false, interactive: false, pane: 'liveAnimPane',
      }).addTo(st.layer);
      st.rings.push({ circle: c, start: e.at, target: radius });
    } else if (e.kind === 'relay') {
      const r = m.relays[e.index];
      st.litRelays++;
      if (r.pos) followMarker(r.pos, 'lf-relay', null).addTo(st.layer);
    } else if (e.kind === 'observer') {
      const o = m.observers[e.index];
      if (o.pos) followMarker(o.pos, 'lf-observer' + (o.late ? ' lf-late' : ''), o.name + ' ' + window.LiveFollow.formatOffset(o), !!o.clock).addTo(st.layer);
    } else if (e.kind === 'summary') {
      st.done = true;
      renderFollowSummary(st);
    }
  }

  // Grows each ring over 90% of a step; returns true while any still grows.
  function growFollowRings(st, elapsed) {
    const dur = st.sched.stepMs * 0.9;
    let growing = false;
    for (const ring of st.rings) {
      if (ring.done) continue;
      const t = dur > 0 ? (elapsed - ring.start) / dur : 1;
      if (t >= 1) { ring.circle.setRadius(ring.target); ring.done = true; continue; }
      ring.circle.setRadius(Math.max(1, ring.target * t));
      growing = true;
    }
    return growing;
  }

  function followClock(sec) {
    try { return new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }); }
    catch (_) { return new Date(sec * 1000).toISOString().slice(11, 19); }
  }

  function renderFollowSummary(st) {
    const LF = window.LiveFollow;
    const m = st.model;
    const s = LF.summarizeFollow(m, window.HopResolver && HopResolver.haversineKm);
    setFollowStatus(st, m.replayable ? 'Done · ' + m.depth + ' hop' + (m.depth === 1 ? '' : 's') : 'Summary', 100);
    st.card.classList.add('lf-finished');
    st.controlsEl.hidden = true; // the summary carries its own Replay
    const box = st.summaryEl;
    box.textContent = '';
    if (!s.observers) box.appendChild(followEl('p', 'lf-note', 'No observations for this packet.'));
    else if (!s.positionedObservers) box.appendChild(followEl('p', 'lf-note', 'No positioned observers.'));
    const dl = followEl('dl', 'lf-rows');
    for (const row of LF.summaryRows(s, followClock, formatDistance)) {
      dl.appendChild(followEl('dt', null, row.label));
      dl.appendChild(followEl('dd', null, row.value));
    }
    box.appendChild(dl);
    box.appendChild(followEl('p', 'lf-caption', LF.CAPTION));
    if (m.observers.length) {
      const list = followEl('ol', 'lf-observers');
      list.setAttribute('aria-label', 'Observers in the order heard');
      for (const o of m.observers) {
        const li = followEl('li', o.late ? 'lf-late' : null);
        li.appendChild(followEl('span', 'lf-obs-name', o.name));
        if (o.iata) li.appendChild(followEl('span', 'badge-iata', o.iata));
        li.appendChild(followEl('span', 'lf-obs-when', LF.formatOffset(o) + (m.replayable ? ' · ' + o.hops + ' hop' + (o.hops === 1 ? '' : 's') : '')));
        if (o.clock) {
          const f = followEl('span', 'lf-clock-flag', o.clock === 'naive' ? 'clock: ingest time' : 'clock off');
          f.title = o.clock === 'naive'
            ? 'This observer\'s clock is unreliable; its recent times are the server\'s ingest time.'
            : 'This observer\'s clock is known to be off by minutes or more. Times are shown as reported, not corrected.';
          li.appendChild(f);
        }
        list.appendChild(li);
      }
      box.appendChild(list);
    }
    const actions = followEl('div', 'lf-actions');
    const link = followEl('a', 'lf-link', 'View packet →');
    link.href = '#/packets/' + st.hash;
    actions.appendChild(link);
    if (!st.reduced) {
      const replay = followEl('button', 'vcr-btn lf-replay', 'Replay');
      replay.type = 'button';
      replay.addEventListener('click', function(e) { e.stopPropagation(); restartFollow(st); });
      actions.appendChild(replay);
    }
    box.appendChild(actions);
    box.hidden = false;
  }

  function stopFollow(opts) {
    const st = followState;
    if (!st) return;
    followState = null;
    if (st.settleTimer) { clearTimeout(st.settleTimer); st.settleTimer = null; }
    if (st.rafId) { cancelAnimationFrame(st.rafId); st.rafId = null; }
    if (st.keyHandler) { document.removeEventListener('keydown', st.keyHandler); st.keyHandler = null; }
    if (st.layer) { try { st.layer.remove(); } catch (_) {} st.layer = null; }
    if (st.card) { st.card.remove(); st.card = null; }
    if (!(opts && opts.keepUrl) && window.LiveFollow) setLiveHashParam(window.LiveFollow.HASH_PARAM, '');
    if (moments) moments.onModeChange();
    if (kiosk) kiosk.onModeChange();
  }

  function destroy() {
    liveGeneration++;
    closeTvMode();
    // #1514 S3 — drain onComplete callbacks BEFORE clearing the array. Audio
    // `onHop` hooks rely on these firing exactly once per queued animation;
    // previously destroy() dropped them silently when navigating away with
    // packets in flight.
    for (let i = 0; i < activeAnimations.length; i++) {
      const a = activeAnimations[i];
      if (a && typeof a.onComplete === 'function') {
        try { a.onComplete(); } catch (_) {}
      }
    }
    activeAnimations.length = 0;
    activePulses.length = 0;
    activeFades.length = 0;
    activeGhosts.length = 0;
    isAnimating = false;
    isFading = false;
    // #1023 M4: the resolver's node index is Live's; don't leave it for other pages.
    if (window.HopResolver) HopResolver.init([]);
    // #1514 S8 — tear down animation canvas + DPR listener BEFORE map.remove()
    // (Leaflet pane is still attached). Doing this after map.remove() would
    // call clearRect on a context whose backing pane is gone, and a late DPR
    // change could still fire updateAnimCanvas() against a null map.
    if (animCtx && animCanvas) {
      try { animCtx.clearRect(0, 0, animCanvas.clientWidth, animCanvas.clientHeight); } catch (_) {}
      animCanvas.remove();
      animCanvas = null;
      animCtx = null;
    }
    if (_dprMedia && _dprChangeHandler) {
      try { _dprMedia.removeEventListener('change', _dprChangeHandler); } catch (_) {}
      _dprMedia = null;
      _dprChangeHandler = null;
    }
    // #880 — the route already changed, so leave the URL alone.
    stopFollow({ keepUrl: true });
    followArmed = false;
    collapseLiveControls = null;
    observerRoster = {};
    _observerRosterPromise = null;
    _followSkewPromise = null;
    if (_followToastTimer) { clearTimeout(_followToastTimer); _followToastTimer = null; }
    stopReplay();
    // #883 M3: nothing armed by this mount may fire after it.
    clearPropagationBuffer();
    liveTimeouts.forEach(clearTimeout);
    liveTimeouts.clear();
    suppressLive = false;
    if (_fullscreenKeyHandler) { window.removeEventListener('keydown', _fullscreenKeyHandler); _fullscreenKeyHandler = null; }
    unbindNarrowMql();
    if (_timelineRefreshInterval) { clearInterval(_timelineRefreshInterval); _timelineRefreshInterval = null; }
    if (_lcdClockInterval) { clearInterval(_lcdClockInterval); _lcdClockInterval = null; }
    if (_rateCounterInterval) { clearInterval(_rateCounterInterval); _rateCounterInterval = null; }
    if (_pruneInterval) { clearInterval(_pruneInterval); _pruneInterval = null; }
    if (_heardReapplyTimer) { clearTimeout(_heardReapplyTimer); _heardReapplyTimer = null; }
    if (_scopeLegendTimer) { clearTimeout(_scopeLegendTimer); _scopeLegendTimer = null; }
    _scopeLegendSig = '';
    if (_scopeThemeListening) { window.removeEventListener('theme-changed', onScopeThemeChanged); _scopeThemeListening = false; }
    if (_feedTimestampInterval) { clearInterval(_feedTimestampInterval); _feedTimestampInterval = null; }
    stopAffinityRefresh();
    // Unsubscribe rather than close: the socket belongs to app.js and the rest
    // of the app still needs it.
    if (wsHandler) { offWS(wsHandler); wsHandler = null; }
    if (momentsListening) {
      window.removeEventListener('moments-defaults-changed', onMomentsDefaultsChanged);
      momentsListening = false;
    }
    stopMoments();
    clearMomentHighlight();
    // #883 — before map.remove(): the controller holds map listeners.
    // M3: an in-place remount hands the kiosk theme and auto-reload over.
    const handover = !!(kiosk && kiosk.handingOver());
    if (kiosk) { kiosk.destroy(); kiosk = null; }
    else if (kioskHandover) setKioskAutoReload(false); // left before its controller came up
    releaseKioskArea();
    kioskHandover = handover;
    if (kioskThemeRestore && !handover) { kioskThemeRestore(); kioskThemeRestore = null; }
    if (!handover) kioskThemeShown = null;
    if (kioskDisplayListening) { window.removeEventListener('theme-changed', applyKioskDisplay); kioskDisplayListening = false; }
    if (window.LiveKiosk && document.body) window.LiveKiosk.clearDisplay(document.body.style);
    kioskOn = false;
    if (document.body) document.body.classList.remove('kiosk');
    if (regionFilterChangeHandler && window.RegionFilter && typeof RegionFilter.offChange === 'function') {
      RegionFilter.offChange(regionFilterChangeHandler);
      regionFilterChangeHandler = null;
    }
    // #883 M3: their outside-click and resize listeners held this page.
    if (window.RegionFilter && RegionFilter.release) RegionFilter.release(document.getElementById('liveRegionFilter'));
    if (window.AreaFilter && AreaFilter.release) AreaFilter.release(document.getElementById('liveAreaFilter'));
    if (areaNodesChangeHandler) { AreaFilter.offChange(areaNodesChangeHandler); areaNodesChangeHandler = null; }
    if (areaOutlineChangeHandler) { AreaFilter.offChange(areaOutlineChangeHandler); areaOutlineChangeHandler = null; }
    if (dagiChangeHandler) { DagiFilter.offChange(dagiChangeHandler); dagiChangeHandler = null; }
    if (window.DagiFilter) DagiFilter.release(document.getElementById('liveDagiFilter'));
    if (dagiOutline) { dagiOutline.clear(); dagiOutline = null; }
    releaseLiveMemberScopes();
    areaOutlinePending = false;
    liveNoticeGeneration++;
    if (_mapResizeObs) { _mapResizeObs.disconnect(); _mapResizeObs = null; }
    // #1969: removeMap() ends a running zoom first; leaflet-teardown.js also
    // keeps the canvas renderer from losing a queued frame, so nothing
    // Leaflet queued draws on the removed map.
    if (map) { LeafletTeardown.removeMap(map); map = null; }
    if (_onResize) {
      window.removeEventListener('resize', _onResize);
      window.removeEventListener('warmup-pills-resize', _onResize);
      if (window.visualViewport) window.visualViewport.removeEventListener('resize', _onResize);
    }
    if (_onOrientationChange) { window.removeEventListener('orientationchange', _onOrientationChange); _onOrientationChange = null; }
    // #428 — undo the remaining document/window listeners from init() that
    // can't be discarded with #app's subtree (global events, and drag
    // tracking that must follow the mouse outside its own panel's bounds).
    if (_onTileProviderChanged) { window.removeEventListener('mc-tile-provider-changed', _onTileProviderChanged); _onTileProviderChanged = null; }
    if (_themeObs) { _themeObs.disconnect(); _themeObs = null; }
    if (_dragMediaHandlers) { _dragMediaHandlers.mql.removeEventListener('change', _dragMediaHandlers.fn); _dragMediaHandlers = null; }
    if (_scopeCoarseHandler) { _scopeCoarseHandler.mql.removeEventListener('change', _scopeCoarseHandler.fn); _scopeCoarseHandler = null; }
    if (_feedCardDismiss) { document.removeEventListener('click', _feedCardDismiss); _feedCardDismiss = null; }
    if (_onDragManagerResize) { window.removeEventListener('resize', _onDragManagerResize); _onDragManagerResize = null; }
    liveDragMgr = null;
    if (_feedResizeHandlers) {
      document.removeEventListener('mousemove', _feedResizeHandlers.mousemove);
      document.removeEventListener('mouseup', _feedResizeHandlers.mouseup);
      _feedResizeHandlers = null;
    }
    if (_moreMenuDocClickHandler) { document.removeEventListener('click', _moreMenuDocClickHandler); _moreMenuDocClickHandler = null; }
    if (_timelineScrubHandlers) {
      document.removeEventListener('mousemove', _timelineScrubHandlers.mousemove);
      document.removeEventListener('mouseup', _timelineScrubHandlers.mouseup);
      _timelineScrubHandlers = null;
    }
    if (_vcrHeightCleanup) { try { _vcrHeightCleanup(); } catch (_) {} _vcrHeightCleanup = null; }
    if (_controlsFitCleanup) { try { _controlsFitCleanup(); } catch (_) {} _controlsFitCleanup = null; }
    if (_panelReserveCleanup) { try { _panelReserveCleanup(); } catch (_) {} _panelReserveCleanup = null; }
    if (_legendScrollCleanup) { try { _legendScrollCleanup(); } catch (_) {} _legendScrollCleanup = null; }
    // Restore #app height to CSS default
    const appEl = document.getElementById('app');
    if (appEl) appEl.style.height = '';
    const topNav = document.querySelector('.top-nav');
    if (topNav) { topNav.classList.remove('nav-autohide'); topNav.style.position = ''; topNav.style.width = ''; topNav.style.zIndex = ''; }
    const existingPin = document.getElementById('navPinBtn');
    if (existingPin) existingPin.remove();
    if (document.body) document.body.classList.remove('nav-pinned');
    if (_navCleanup) {
      clearTimeout(_navCleanup.timeout);
      const livePage = document.querySelector('.live-page');
      if (livePage && _navCleanup.fn) {
        livePage.removeEventListener('mousemove', _navCleanup.fn);
        livePage.removeEventListener('touchstart', _navCleanup.fn);
        livePage.removeEventListener('click', _navCleanup.fn);
      }
      _navCleanup = null;
    }
    nodesLayer = pathsLayer = animLayer = heatLayer = geoFilterLayer = selectedAreaLayer = clickablePathsLayer = null;
    clickablePaths = [];
    stopMatrixRain();
    teardownSeasonal();
    // #1572 — clear body.live-fullscreen on route exit. The class hides
    // .bottom-nav (the only nav on mobile), so leaking it across SPA
    // routes strands the user. Reset state but DO NOT clear the
    // localStorage preference — restoring fullscreen on return to /live
    // is intentional.
    if (document.body) document.body.classList.remove('live-fullscreen');
    if (liftedBadge) { liftedBadge.destroy(); liftedBadge = null; }
    nodeMarkers = {}; nodeData = {};
    activeNodeDetailKey = null;
    recentPaths = [];
    packetCount = 0; activeAnims = 0;
    nodeActivity = {}; pktTimestamps = [];
    feedDedup.clear();
    feedHold = createFeedHold(FEED_HOLD_MAX);
    // #1577 — move the generation on, never back to 0: a Rewind or scrub
    // whose first page is still loading must not pass its check when the
    // next visit's generation climbs back to the same number. First, so that
    // nothing below can skip it (#1590).
    VCR.replayGen++;
    VCR.buffer = []; VCR.playhead = -1; VCR.mode = 'LIVE'; VCR.missedCount = 0; VCR.speed = savedVcrSpeed(); VCR.pager = null; VCR.replayClock = null;
    // #1518 review F1 — leaving Live ends the replay for good: the old
    // replay's resume() and its page callback must not pass their checks
    // in a new visit either.
    replayCtl = null; replayRun++; replayWaiting = false; replayAddPage = null;
    if (replayStatusTimer) { clearTimeout(replayStatusTimer); replayStatusTimer = null; }
  }

  let _themeRefreshHandler = null;

  // #1180 — the wireLiveCollapseToggles() narrow-viewport MQL listener.
  // MediaQueryList is process-global per query string, so each mount drops
  // the previous handler before binding its own, and destroy() drops it
  // (#883 M3). window.__liveMQLBindCount (handlers bound now: +1 per bind,
  // -1 per unbind, so a missed unbind shows) is a debug seam consumed by
  // test-live-mql-leak-1180-e2e.js and otherwise unused.
  var _liveNarrowMql = null;   // { mql, fn } of the current mount
  function unbindNarrowMql() {
    if (!_liveNarrowMql) return;
    var b = _liveNarrowMql;
    _liveNarrowMql = null;
    if (b.mql.removeEventListener) b.mql.removeEventListener('change', b.fn);
    else if (b.mql.removeListener) b.mql.removeListener(b.fn);
    try { window.__liveMQLBindCount = (window.__liveMQLBindCount || 0) - 1; } catch (_) { /* sealed window */ }
  }
  var _heatUnwatch = null;
  // #1514 S4 — single source of truth for window._liveTestSeams is at the
  // earlier exposure block (search for `window._liveTestSeams = {`). The
  // duplicate definition that lived here previously added a `_liveTestSeams.wake`
  // that bypassed pause/empty-queue guards; tests must use the production
  // `wakeCanvasEngine` exposed there.

  registerPage('live', {
    init: function(app, routeParam) {
      _themeRefreshHandler = () => {
        rebuildFeedList();
        if (activeNodeDetailKey) showNodeDetail(activeNodeDetailKey, true);
      };
      window.addEventListener('theme-refresh', _themeRefreshHandler);
      // #914: a theme, customizer or colour-blind preset change that moves
      // the heat gradient rebuilds the layer; no reload.
      _heatUnwatch = HeatGradient.watch(function () { if (heatLayer) showHeatMap(); });
      var result = init(app, routeParam);
      // Install channel color picker (M2, #271)
      if (window.ChannelColorPicker) window.ChannelColorPicker.installLiveFeed();
      return result;
    },
    destroy: function() {
      if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); _themeRefreshHandler = null; }
      if (_heatUnwatch) { _heatUnwatch(); _heatUnwatch = null; }
      return destroy();
    }
  });
})();
