/* === CoreScope — map.js === */
'use strict';

(function () {
  let map = null;
  let routeLayer = null;
  let markerLayer = null;
  let clusterGroup = null;
  let nodes = [];
  let targetNodeKey = null;
  // #1221: ?observer=<id>, the observer a Position link is about. linkObserverId
  // is the link's id until the observer has been focused once; linkObserver
  // its /api/observers record, drawn whatever the filters and scope for the
  // rest of this mount. ?showpostnr=<code> (F5, owner decision): the area
  // the link only shows. linkOutline draws it, apart from the one-boundary
  // slot (a saved Area or DAGI choice keeps the slot, #740 §4.6), and
  // linkAreaBounds is a Promise of its bounds (null for none); nothing is
  // selected, saved or scoped by it.
  let linkObserverId = null;
  let linkObserver = null;
  let linkOutline = null;
  let linkAreaBounds = null;
  let observers = [];
  let filters = { repeater: true, companion: true, room: true, sensor: true, observer: true, lastHeard: '30d', neighbors: false, clustering: localStorage.getItem('meshcore-map-clustering') !== 'false', hashLabels: localStorage.getItem('meshcore-map-hash-labels') !== 'false', statusFilter: localStorage.getItem('meshcore-map-status-filter') || 'all', byteSize: localStorage.getItem('meshcore-map-byte-filter') || 'all', multiByteOverlay: localStorage.getItem('meshcore-map-multibyte-overlay') === 'true', scope: localStorage.getItem('meshcore-map-scope-filter') || 'all', relayedScope: localStorage.getItem('meshcore-map-relayed-scope-filter') || 'all', configuredScope: localStorage.getItem('meshcore-map-configured-scope-filter') || 'all' };
  let selectedReferenceNode = null;  // pubkey of the reference node for neighbor filtering
  let neighborPubkeys = null;        // Set of pubkeys that are direct neighbors of selected node
  let wsHandler = null;
  let heatLayer = null;
  let routeViewOpen = false; // a route-style view hides the overlays (#929)
  let approxOverlay = null; // #1197 M3: ObserverApproxOverlay lifecycle (one per map)
  let approxGroup = null;   // its shapes: a LayerGroup inside routeLayer
  let approxRowBox = null;   // the popup content holding its "Placed from" row
  let approxSheet = null;    // the docked approx popup: { popup, fits, mode, w, h, gap, saved options }
  let approxOrientationHandler = null; // its window orientationchange listener, while the map is up
  let geoFilterLayer = null;
  let selectedAreaLayer = null;
  let topRoutesLayer = null;
  let topRoutesEdges = null; // cached neighbor-graph edges for the Important Links overlay
  let topRoutesRenderTimer = null; // debounce for the Top-N slider and map moves
  // #1886: a map move redraws the overlay, unless a link's popup is open
  // (the popup's own auto-pan would close it); it is redrawn on close.
  let topRoutesPopupLine = null;
  let topRoutesRedrawHeld = false;
  let topRoutesAccentCache = ''; // cached --accent, invalidated on theme-refresh
  let topRoutesNChosen = false; // #1976: the reader set the slider (stored or moved); the start number then stays
  let topRoutesColour = 'importance'; // #1886 "Colour by": 'importance' | 'often'
  // Bumped on every loadTopRoutes() call, toggle-off, and destroy() — the
  // guard token an in-flight request's await-continuation compares itself
  // against (see loadTopRoutes) so a stale/superseded/post-destroy response
  // can never apply its result or touch the checkbox (#1771 review fix).
  let topRoutesGeneration = 0;
  let userHasMoved = false;
  let applyingLateCfg = false; // #2023: a late /api/config/map is setting the first view
  // #2023: how long init() waits for /api/config/map before it draws the map
  // and binds the controls without it.
  const MAP_CONFIG_WAIT_MS = 250;
  let controlsCollapsed = false;
  // #123: lifecycle token. Bumped by every init() and destroy(), so work a
  // mount started (a response, a timer) can tell it is stale and do nothing.
  // A bare `if (map)` is not enough: after a quick return it sees the NEXT
  // mount's map.
  let mapGeneration = 0;
  // #123: newest loadNodes() request of this mount; older ones never render.
  let nodesLoadGeneration = 0;
  let nodesLoadPromise = null;
  const mapTimers = new Set(); // pending mapTimeout() ids, cleared by destroy()
  let areaNodesHandler = null;   // AreaFilter listeners, removed by destroy()
  let liftedBadge = null;        // #1111 M3 "Lifted conditions now", removed by destroy()
  let areaOutlineHandler = null;
  let dagiChangeHandler = null;  // #740 M3b: DagiFilter listener and the
  let dagiOutline = null;        // selected area's outline, both of this mount
  // #740 M3b follow-up: one "selected boundary" on the map (plan §4.6): the
  // Area outline while an Area with an outline is selected (or still loading
  // it), otherwise the DAGI outline. One checkbox and storage key for both.
  let areaBoundaryPending = false;
  // #740 (owner decision 2026-12-10, "the address always decides"): this
  // mount's link names a Danish area, whose outline then holds the slot
  // over a saved Area (not in the address) until the viewer picks an Area.
  let dagiLinkSlot = false;
  const BOUNDARY_KEY = 'meshcore-map-selected-area-outline';
  let mapThemeObs = null;        // theme observer and tile-provider listener
  let tileProviderHandler = null; // of this mount, removed by destroy()
  let creditObs = null;          // #839 credit-height observer, removed by destroy()

  // Returns alive(): true while the mount that called mapToken() is current.
  function mapToken() {
    const gen = mapGeneration;
    return function alive() { return gen === mapGeneration; };
  }

  // setTimeout scoped to the current mount: cleared by destroy() and never
  // runs on a later mount's map.
  function mapTimeout(fn, ms) {
    const alive = mapToken();
    const id = setTimeout(function () {
      mapTimers.delete(id);
      if (alive() && map) fn();
    }, ms);
    mapTimers.add(id);
    return id;
  }

  // Safe escape — falls back to identity if app.js hasn't loaded yet.
  // Escape untrusted strings (mesh-advertised node names) before HTML interpolation
  // in map popups. The real global helper is `escapeHtml` (app.js); the previous
  // `globalThis.esc` lookup was always undefined, making this a no-op → stored XSS
  // via adv_name (#1536). Fall back to a real escaper, never identity.
  // 5-char OWASP set — including ' for single-quoted attribute safety.
  const safeEsc = (typeof escapeHtml === 'function') ? escapeHtml : function (s) {
    return s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  // Roles loaded from shared roles.js (ROLE_STYLE, ROLE_LABELS, ROLE_COLORS globals)

  // ── #1356 a11y constants — letter prefix + glyph + neutral fill carriers ──
  // ROLE_LETTERS gives each role a single capital-letter primary carrier
  // (legible at 10px monospace, survives full grayscale).
  var ROLE_LETTERS = {
    repeater:  'R',
    companion: 'C',
    room:      'M',
    sensor:    'S',
    observer:  'O',
  };
  // MB_GLYPHS prefix the hash text with a non-color status carrier.
  var MB_GLYPHS = {
    confirmed: '\u2713', // check
    suspected: '?',
    unknown:   '\u2717', // x-mark
  };
  // Per-status CSS class (drives the colored 3px left-border in style.css).
  var MB_STATUS_CLASS = {
    confirmed: 'status-confirmed',
    suspected: 'status-suspected',
    unknown:   'status-unknown',
  };
  // #1356 V3 marker-dot tint set — high-luminance accents that mirror the
  // CSS `--mc-mb-confirmed/suspected/unknown` left-border stripe palette so the
  // marker-dot and label-stripe surfaces stay visually consistent. Module
  // scope (not loop-local) to avoid per-iteration object allocation.
  var MB_MARKER_TINT = { confirmed: '#56F0A0', suspected: '#FFD966', unknown: '#FF8888' };

  function makeMarkerIcon(role, isStale, isAlsoObserver, colorOverride) {
    const s = ROLE_STYLE[role] || ROLE_STYLE.companion;
    // #1438: default fill resolves through the live CSS var so existing
    // mounted SVG markers recolor when cb-preset switches or the
    // operator picks a per-role override. colorOverride (MultiByte
    // status tint) wins when provided.
    const fillColor = colorOverride || ('var(--mc-role-' + (role || 'companion') + ')');
    // #1488 — marker stroke through CSS vars so operators can dial
    // colour / width / opacity via the customizer (Colors → Marker Stroke).
    const strokeAttr = ' stroke="var(--mc-marker-stroke-color)" stroke-width="var(--mc-marker-stroke-width)" stroke-opacity="var(--mc-marker-stroke-opacity)"';
    const size = s.radius * 2 + 4;
    const c = size / 2;
    let path;
    switch (s.shape) {
      case 'diamond':
        path = `<polygon points="${c},2 ${size-2},${c} ${c},${size-2} 2,${c}" fill="${fillColor}"${strokeAttr}/>`;
        break;
      case 'square':
        path = `<rect x="3" y="3" width="${size-6}" height="${size-6}" fill="${fillColor}"${strokeAttr}/>`;
        break;
      case 'triangle':
        path = `<polygon points="${c},2 ${size-2},${size-2} 2,${size-2}" fill="${fillColor}"${strokeAttr}/>`;
        break;
      case 'hexagon': {
        // #1293 — pointy-top hexagon for room servers
        const hr = c - 1.5;
        let hpts = '';
        for (let hi = 0; hi < 6; hi++) {
          const ha = (hi * 60 - 90) * Math.PI / 180;
          hpts += (c + hr * Math.cos(ha)).toFixed(2) + ',' +
                  (c + hr * Math.sin(ha)).toFixed(2) + ' ';
        }
        path = `<polygon points="${hpts.trim()}" fill="${fillColor}"${strokeAttr}/>`;
        break;
      }
      case 'star': {
        // 5-pointed star
        const cx = c, cy = c, outer = c - 1, inner = outer * 0.4;
        let pts = '';
        for (let i = 0; i < 5; i++) {
          const aOuter = (i * 72 - 90) * Math.PI / 180;
          const aInner = ((i * 72) + 36 - 90) * Math.PI / 180;
          pts += `${cx + outer * Math.cos(aOuter)},${cy + outer * Math.sin(aOuter)} `;
          pts += `${cx + inner * Math.cos(aInner)},${cy + inner * Math.sin(aInner)} `;
        }
        path = `<polygon points="${pts.trim()}" fill="${fillColor}"${strokeAttr}/>`;
        break;
      }
      default: // circle
        path = `<circle cx="${c}" cy="${c}" r="${c-2}" fill="${fillColor}"${strokeAttr}/>`;
    }
    // If this node is also an observer, add a small star overlay
    let obsOverlay = '';
    if (isAlsoObserver) {
      const starSize = 8;
      const sx = size - starSize, sy = 0;
      const scx = starSize / 2, scy = starSize / 2, so = starSize / 2 - 0.5, si = so * 0.4;
      let starPts = '';
      for (let i = 0; i < 5; i++) {
        const aO = (i * 72 - 90) * Math.PI / 180;
        const aI = ((i * 72) + 36 - 90) * Math.PI / 180;
        starPts += `${scx + so * Math.cos(aO)},${scy + so * Math.sin(aO)} `;
        starPts += `${scx + si * Math.cos(aI)},${scy + si * Math.sin(aI)} `;
      }
      obsOverlay = `<g transform="translate(${sx},${sy})"><polygon points="${starPts.trim()}" fill="var(--mc-role-observer)" stroke="var(--mc-marker-stroke-color)" stroke-width="0.8" stroke-opacity="var(--mc-marker-stroke-opacity)"/></g>`;
    }
    const svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">${path}${obsOverlay}</svg>`;
    return L.divIcon({
      html: svg,
      className: 'meshcore-marker' + (isStale ? ' marker-stale' : ''),
      iconSize: [size, size],
      iconAnchor: [c, c],
      popupAnchor: [0, -c],
    });
  }

  function makeRepeaterLabelIcon(node, isStale, isAlsoObserver, mbStatus) {
    // #807: an unknown size is drawn as the 1-byte prefix WITH an unknown
    // marker (ellipsis, dashed outline, aria/tooltip text), never as a
    // confirmed 1-byte label. "?" is already the multi-byte "suspected" glyph.
    var knownHs = getKnownHashSize(node);
    var hs = knownHs || 1;
    // Show the short mesh hash ID (first N bytes of pubkey, uppercased)
    var shortHash = node.public_key ? node.public_key.slice(0, hs * 2).toUpperCase() : '??';
    var hsUnknown = knownHs === null;
    // #1356 V3: glyph is the primary non-color status carrier, hash is the data,
    // status color is a thin left-border (CSS class drives the hue).
    var status = mbStatus || null;
    var glyph = status ? (MB_GLYPHS[status] || MB_GLYPHS.unknown) : '';
    var statusClass = status ? (' ' + (MB_STATUS_CLASS[status] || MB_STATUS_CLASS.unknown)) : '';
    var ariaStatus = status ? ('multi-byte ' + status + ', hash ' + shortHash)
                            : ('repeater hash ' + shortHash);
    if (hsUnknown) ariaStatus += ', hash size unknown';
    // Observer indicator stays a star — it is an orthogonal signal, not a status color.
    var obsIndicator = isAlsoObserver
      ? ' <span aria-hidden="true" style="color:' + (ROLE_COLORS.observer || '#f1c40f') + ';font-size:13px;line-height:1;" title="Also an observer"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg></span>'
      : '';
    // Glyph + thin-space (U+2009) + hash. Visible content is aria-hidden so AT
    // reads the aria-label only (avoids "check mark 3 E" literal announcements).
    var visible = (glyph ? glyph + '\u2009' : '') + shortHash + (hsUnknown ? '\u2026' : '');
    var unknownClass = hsUnknown ? ' hs-unknown' : '';
    var titleAttr = hsUnknown ? ' title="Hash size unknown \u2014 no size-declaring advert known"' : '';
    var html = '<div class="mc-mb-label' + statusClass + unknownClass + '"' + titleAttr + ' role="img" aria-label="' + ariaStatus + '">' +
      '<span aria-hidden="true">' + visible + '</span>' + obsIndicator + '</div>';
    return L.divIcon({
      html: html,
      className: 'meshcore-marker meshcore-label-marker' + (isStale ? ' marker-stale' : ''),
      iconSize: null,
      iconAnchor: [14, 12],
      popupAnchor: [0, -12],
    });
  }

  async function init(container) {
    mapGeneration++;
    const alive = mapToken();
    container.innerHTML = `
      <div id="map-wrap" style="position:relative;width:100%;height:100%;display:flex;">
        <div id="leaflet-map" style="flex:1 1 0%;height:100%;"></div>
        <div class="map-side-pane" id="mapSidePane">
          <div class="pane-toggle" id="mapPaneToggle" title="Path Inspector"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-left"/></svg></div>
          <div class="pane-content">
            <h3 style="margin:0 0 8px 0;font-size:14px;">Path Inspector</h3>
            <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Hex prefixes (1-3 bytes), comma or space separated.</p>
            <div style="display:flex;gap:4px;margin-bottom:8px;">
              <input type="text" id="mapPiInput" class="input" placeholder="2C,A1,F4" style="flex:1;">
              <button id="mapPiSubmit" class="btn btn-primary btn-sm">Go</button>
            </div>
            <div id="mapPiError" class="path-inspector-error"></div>
            <div id="mapPiResults"></div>
          </div>
        </div>
        <button class="map-controls-toggle" id="mapControlsToggle" aria-label="Toggle map controls" aria-expanded="true"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-gear"/></svg></button>
        <div class="map-controls" id="mapControls" role="region" aria-label="Map controls">
          <h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-trifold"/></svg> Map Controls</h3>
          <fieldset class="mc-section">
            <legend class="mc-label">Node Types</legend>
            <div id="mcRoleChecks"></div>
            <div id="mcLegendMasts" class="mc-legend-masts" hidden></div>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Byte Size</legend>
            <div class="filter-group" id="mcByteFilter">
              <button class="btn ${filters.byteSize==='all'?'active':''}" data-byte="all">All</button>
              <button class="btn ${filters.byteSize==='1'?'active':''}" data-byte="1">1-byte</button>
              <button class="btn ${filters.byteSize==='2'?'active':''}" data-byte="2">2-byte</button>
              <button class="btn ${filters.byteSize==='3'?'active':''}" data-byte="3">3-byte</button>
            </div>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Display</legend>
            <label for="mcClusters"><input type="checkbox" id="mcClusters"> Cluster markers</label>
            <label for="mcHeatmap"><input type="checkbox" id="mcHeatmap"> Heat map</label>
            <label for="mcHashLabels"><input type="checkbox" id="mcHashLabels"> Hash prefix labels</label>
            <label for="mcMultiByte"><input type="checkbox" id="mcMultiByte"> Multi-byte support</label>
            <label id="mcGeoFilterLabel" for="mcGeoFilter" style="display:none"><input type="checkbox" id="mcGeoFilter"> Geo filter boundary</label>
            <label id="mcSelectedAreaLabel" for="mcSelectedArea" style="display:none"><input type="checkbox" id="mcSelectedArea"> Selected area outline</label>
          </fieldset>
          <div id="mapAreaFilter"></div>
          <div id="mapDagiFilter" class="dagi-filter-container" style="display:none"></div>
          <fieldset class="mc-section">
            <legend class="mc-label">Status</legend>
            <div class="filter-group" id="mcStatusFilter">
              <button class="btn ${filters.statusFilter==='all'?'active':''}" data-status="all">All</button>
              <button class="btn ${filters.statusFilter==='active'?'active':''}" data-status="active">Active</button>
              <button class="btn ${filters.statusFilter==='stale'?'active':''}" data-status="stale">Stale</button>
            </div>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Default Scope</legend>
            <label for="mcScopeFilter" class="sr-only">Filter by node's own default scope</label>
            <select id="mcScopeFilter" aria-label="Filter by node's own default scope"></select>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Relayed Scope</legend>
            <label for="mcRelayedScopeFilter" class="sr-only">Filter by scope this repeater has recently relayed</label>
            <select id="mcRelayedScopeFilter" aria-label="Filter by scope this repeater has recently relayed"></select>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Configured Scope</legend>
            <label for="mcConfiguredScopeFilter" class="sr-only">Filter by scope this node's firmware reports being configured for</label>
            <select id="mcConfiguredScopeFilter" aria-label="Filter by scope this node's firmware reports being configured for"></select>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Filters</legend>
            <label for="mcNeighbors"><input type="checkbox" id="mcNeighbors"> Show direct neighbors</label>
            <div id="mcNeighborRef" style="display:none;font-size:11px;color:var(--text-muted);margin-top:2px;padding-left:20px;">Ref: <span id="mcNeighborRefName">—</span></div>
            <div id="mcNeighborHint" style="display:none;font-size:11px;color:var(--text-muted);margin-top:2px;padding-left:20px;">Click a node marker to set the reference node</div>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Important Links</legend>
            <label for="mcTopRoutes"><input type="checkbox" id="mcTopRoutes"> <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-graph"/></svg> Show important links</label>
            <div id="mcTopRoutesOpts" style="display:none;padding-left:20px;margin-top:4px">
              <label for="mcTopRoutesRankBy" style="font-size:11px;color:var(--text-muted)">Rank by</label>
              <select id="mcTopRoutesRankBy" style="width:100%;margin:2px 0 6px">
                <option value="usefulness">Usefulness (composite)</option>
                <option value="bridge">Bridge</option>
                <option value="redundancy">Redundancy</option>
                <option value="traffic">Traffic share</option>
                <option value="affinity">Affinity only</option>
              </select>
              <label for="mcTopRoutesN" style="font-size:11px;color:var(--text-muted)">Top <span id="mcTopRoutesNVal">50</span> links</label>
              <input type="range" id="mcTopRoutesN" min="10" max="200" step="10" value="50" style="width:100%" aria-describedby="mcTopRoutesNHelp">
              <div id="mcTopRoutesNHelp" style="font-size:11px;color:var(--text-muted)">Starts at 50, or 200 when coloured by how often; a number you set stays.</div>
              <div id="mcTopRoutesColourLabel" style="font-size:11px;color:var(--text-muted);margin-top:6px">Colour by</div>
              <div class="filter-group" id="mcTopRoutesColour" role="group" aria-labelledby="mcTopRoutesColourLabel">
                <button type="button" class="btn active" data-colour="importance" aria-pressed="true">Importance</button>
                <button type="button" class="btn" data-colour="often" aria-pressed="false">How often</button>
              </div>
              <ul id="mcTopRoutesLegend" class="mc-imp-legend" aria-label="How often and how recently heard" title="How often and how recently heard" hidden>${topRoutesLegendHtml()}</ul>
              <p id="mcTopRoutesOneBand" class="mc-imp-oneband" hidden></p>
              <div id="mcTopRoutesHint" style="display:none;font-size:11px;color:var(--text-muted);margin-top:4px">No links to show in this map view — endpoints may lack GPS, or the chosen axis has no scores yet.</div>
            </div>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Last Heard</legend>
            <label for="mcLastHeard" class="sr-only">Filter by last heard time</label>
            <select id="mcLastHeard" aria-label="Filter by last heard time">
              <option value="1h">1 hour</option>
              <option value="3h">3 hours</option>
              <option value="6h">6 hours</option>
              <option value="12h">12 hours</option>
              <option value="24h">24 hours</option>
              <option value="2d">2 days</option>
              <option value="3d">3 days</option>
              <option value="4d">4 days</option>
              <option value="5d">5 days</option>
              <option value="6d">6 days</option>
              <option value="7d">7 days</option>
              <option value="30d" selected>30 days</option>
            </select>
          </fieldset>
          <fieldset class="mc-section">
            <legend class="mc-label">Quick Jump</legend>
            <div class="mc-jumps" id="mcJumps" role="group" aria-label="Jump to region"></div>
          </fieldset>
        </div>
      </div>`;
    if (window.PropagationBadge) liftedBadge = PropagationBadge.mount(document.getElementById('map-wrap'), { variant: 'map' }); // #1111 M3

    // Init Leaflet — restore saved position or use configurable defaults (#115)
    let defaultCenter = [37.6, -122.1];
    let defaultZoom = 9;
    // #2023: the map and its controls do not wait for a slow /api/config/map.
    // A prompt answer sets the first view as before; one that takes longer
    // than MAP_CONFIG_WAIT_MS is applied when it comes, but only to a map
    // nobody has moved (see applyLateMapConfig below).
    userHasMoved = false;
    const mapCfgPromise = fetch('/api/config/map').then(r => r.json()).catch(() => null);
    const readMapCfg = (cfg) => {
      if (!cfg) return null;
      return {
        center: Array.isArray(cfg.center) && cfg.center.length === 2 ? cfg.center : null,
        zoom: typeof cfg.zoom === 'number' ? cfg.zoom : null,
      };
    };
    const earlyCfg = readMapCfg(await Promise.race([
      mapCfgPromise,
      new Promise(r => setTimeout(() => r(null), MAP_CONFIG_WAIT_MS)),
    ]));
    if (earlyCfg && earlyCfg.center) defaultCenter = earlyCfg.center;
    if (earlyCfg && earlyCfg.zoom != null) defaultZoom = earlyCfg.zoom;
    // #123: the page was left (or left and re-entered) during the wait.
    if (!alive()) return;
    let initCenter = defaultCenter;
    let initZoom = defaultZoom;
    let viewIsDefault = true; // no link and no saved view chose it
    // Check URL query params first (from packet detail links). #1709: shared
    // parseViewportHash helper validates lat/lon together + clamps zoom.
    const urlParams = new URLSearchParams(location.hash.split('?')[1] || '');
    const vp = (typeof parseViewportHash === 'function')
      ? parseViewportHash(location.hash) : null;
    if (vp) {
      initCenter = [vp.lat, vp.lon];
      initZoom = vp.zoom;
      viewIsDefault = false;
    } else {
      const savedView = localStorage.getItem('map-view');
      if (savedView) {
        try { const v = JSON.parse(savedView); initCenter = [v.lat, v.lng]; initZoom = v.zoom; viewIsDefault = false; } catch {}
      }
    }
    map = L.map('leaflet-map', { zoomControl: true }).setView(initCenter, initZoom);
    // #2023: a visitor's move counts from the moment it starts, not when it
    // ends: a held drag, a finger drag, a held arrow key, a wheel inside
    // Leaflet's delay and a pinch all begin with one of these, and a late
    // config view must never land on top of them. The controls panel is
    // outside this container, so using it does not count.
    const markMoved = () => { userHasMoved = true; };
    map.on('movestart zoomstart', () => { if (!applyingLateCfg) userHasMoved = true; });
    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(t =>
      map.getContainer().addEventListener(t, markMoved, { capture: true, passive: true }));
    // #2023: the config answer that came after the first view was drawn.
    if (viewIsDefault && !earlyCfg) {
      mapCfgPromise.then(cfg => {
        const c = readMapCfg(cfg);
        if (!c || !alive() || !map || userHasMoved || (!c.center && c.zoom == null)) return;
        applyingLateCfg = true;
        try { map.setView(c.center || map.getCenter(), c.zoom != null ? c.zoom : map.getZoom(), { animate: false }); }
        finally { applyingLateCfg = false; }
      });
    }
    // #959: the node popup's Terrain profile and Predicted reach, on open.
    map.on('popupopen', onNodePopupOpen);
    map.on('popupopen popupclose', onPopupSheet);
    // #1256: after onPopupSheet, so the buttons it hides take no room.
    map.on('popupopen', onMarkerPopupFit);
    // Before redockApproxSheet (below): a docked sheet lays out from the cap.
    map.on('resize', onMarkerPopupResize);
    // #1197 M3: an approximate observer's lines and spread circle.
    approxOverlay = window.ObserverApproxOverlay ? window.ObserverApproxOverlay.create({
      fetchSet: function (id) { return api(window.ObserverApproxOverlay.requestPath(id), { retry503: false }); },
      onMapKeys: approxOverlayMapKeys,
      show: showApproxOverlay,
      clear: clearApproxOverlay,
    }) : null;
    map.on('popupopen', onApproxPopupOpen);
    map.on('popupclose', onApproxPopupClose);
    map.on('moveend', placeApproxSheet);
    map.on('resize', redockApproxSheet);
    approxOrientationHandler = onApproxOrientation;
    window.addEventListener('orientationchange', approxOrientationHandler);
    // #982: a finger beside a marker closes the open popup (onMapNearMiss).
    map.getContainer().addEventListener('pointerdown', onMapPointerDown, true);
    map.getContainer().addEventListener('click', onMapNearMiss, true);

    // #1221: ?observer=<id> (a Position link), focused after markers load;
    // its ?showpostnr= area starts loading now.
    linkObserverId = urlParams.get('observer') || null;
    linkObserver = null;
    linkAreaBounds = linkObserverId ? showLinkArea(urlParams.get('showpostnr')) : null;

    // If navigated with ?node=PUBKEY, highlight that node after markers load
    targetNodeKey = urlParams.get('node') || null;
    // #740 (owner decision 2026-12-10): a link naming a Danish area fits
    // the map to it once its outline has loaded, unless the link has a view
    // of its own: a viewport, a node, a path profile, a reach, a packet's
    // route (packet=/obs=), the estimated nodes, a path inspector's
    // prefixes, or a route or GPS trail handed over in sessionStorage.
    dagiLinkSlot = !!window.DagiFilter && DagiFilter.inHash(location.hash);
    const dagiLinkFit = !!window.DagiOutline && DagiOutline.fitOnLoad({
      linkArea: dagiLinkSlot,
      ownView: !!vp || ['node', 'profile', 'reach', 'packet', 'obs', 'estimatedNodes', 'prefixes'].some(p => urlParams.has(p))
        || ['map-route-hops', 'map-gps-trail'].some(k => { try { return !!sessionStorage.getItem(k); } catch (_) { return false; } }),
    });

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
      (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    // #1420 — multi-provider dark-tile picker. Light mode unchanged.
    let _darkRefLayer = null;  // Esri-only: labels overlay
    // #332 — every tile URL and attribution comes from the configured
    // dark/light provider. The old body hard-coded CARTO in three places
    // (the light-mode url fallback, the 'carto-dark' registry fallback and
    // the '© OpenStreetMap © CartoDB' credit), so a map on an instance
    // configured for Esri/OpenTopoMap still fetched keyless CARTO tiles —
    // which have been stamped "API KEY REQUIRED" since August 2026.
    function _resolveTileUrl(dark) {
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
    const autoLayerGroup = L.layerGroup().addTo(map);
    
    function _syncDarkTiles(dark) {
      const r = _resolveTileUrl(dark);
      // #741 M1b — a template changes in place; to or from a WMS style the
      // registry swaps the layer inside the Auto group.
      // The registry swaps the credit in the attribution control too (#1033).
      tileLayer = window.MC_syncBaseLayer(autoLayerGroup, tileLayer, r, { maxZoom: 19 });
      // Esri reference (labels) overlay: add when needed, remove otherwise.
      if (dark && r.refUrl) {
        if (!_darkRefLayer) {
          _darkRefLayer = window.MC_createBaseLayer({ url: r.refUrl, attribution: r.attribution }, { maxZoom: 19 }).addTo(autoLayerGroup);
        } else {
          _darkRefLayer.setUrl(r.refUrl);
          if (!autoLayerGroup.hasLayer(_darkRefLayer)) _darkRefLayer.addTo(autoLayerGroup);
        }
      } else if (_darkRefLayer) {
        autoLayerGroup.removeLayer(_darkRefLayer);
        _darkRefLayer = null;
      }
      if (typeof window.MC_applyTileFilter === 'function') window.MC_applyTileFilter();
      // Make sure the map is loaded before trying to update the ui
      if (map && map.attributionControl) {
        try { map.attributionControl._update && map.attributionControl._update(); } catch (_) {}
      }
    }
    const _initTile = _resolveTileUrl(isDark);
    // #741 — every base map goes through the registry's one factory, which
    // builds a tile layer or a WMS layer from the spec it is given;
    // _resolveTileUrl() carries the style's `wms` descriptor (M1b).
    let tileLayer = window.MC_createBaseLayer(_initTile, { maxZoom: 19 }).addTo(autoLayerGroup);
    if (isDark && _initTile.refUrl) {
      _darkRefLayer = window.MC_createBaseLayer({ url: _initTile.refUrl, attribution: _initTile.attribution }, { maxZoom: 19 }).addTo(autoLayerGroup);
    }
    if (typeof window.MC_applyTileFilter === 'function') window.MC_applyTileFilter();
    
    // Add Layer Control, passing 'topleft' to put it on the left
    map.on('mcmastssites', function (e) { renderMastsLegend(e.on, e.minZoom); });
    if (typeof window.MC_createLayerControl === 'function') {
      window.MC_createLayerControl(map, autoLayerGroup, 'topleft');
    }
    syncMastsLegend();
    // #1038 M5: the time machine's button sits beside the zoom buttons; a
    // #/map?time=… link opens it.
    initTimeMachine(urlParams);
    // #723 M2: click-for-info on the monuments overlay. The profile
    // tool's picking and A/B dragging win over it.
    if (window.HeritageInfo) {
      window.HeritageInfo.attach(map, { isBusy: function () { return !!profileArm || !!profileDrag; } });
    }

    mapThemeObs = new MutationObserver(function () {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark' ||
        (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      _syncDarkTiles(dark);
    });
    mapThemeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // #1420 — re-render when the user picks a different dark provider in the customizer.
    tileProviderHandler = function (e) {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark' ||
        (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      if (e && e.detail && e.detail.type && e.detail.type !== (dark ? 'dark' : 'light')) return;
      _syncDarkTiles(dark);
    };
    window.addEventListener('mc-tile-provider-changed', tileProviderHandler);

    // #1689 r1 (adv #4): live re-render when the customizer "hide 1-byte
    // path hops" toggle flips. Before this listener the toggle only took
    // effect on the next navigation despite an inline comment claiming
    // "live update". Re-issue the most recent drawPacketRoute(Multi) call
    // so the polyline + redacted badge update in place.
    if (typeof window !== 'undefined' && !window.__mc_map_hide1byte_wired) {
      window.__mc_map_hide1byte_wired = true;
      window.addEventListener('mc-hide-1byte-hops-changed', function () {
        try {
          const last = window.__mc_lastRouteDraw;
          if (!last) return;
          if (last.kind === 'multi' && typeof window.drawPacketRouteMulti === 'function') {
            window.drawPacketRouteMulti(last.paths, last.origin, last.opts);
          } else if (last.kind === 'single' && typeof window.drawPacketRoute === 'function') {
            window.drawPacketRoute(last.hopKeys, last.origin, last.opts);
          }
        } catch (e) { console.warn('[map] hide-1byte re-render failed', e); }
      });
    }

    // Save position on move. A profile link's fit is the link's view, not
    // the viewer's, so it is not saved (#765). Nor is a resize (#2023).
    const viewMoved = trackViewMoves(map);
    map.on('moveend', () => {
      if (!viewMoved()) return; // a resize alone: nobody moved the map (#2023)
      if (applyingLateCfg) return; // the operator's view, not the visitor's (#2023)
      const c = map.getCenter();
      if (!profileFitting) localStorage.setItem('map-view', JSON.stringify({ lat: c.lat, lng: c.lng, zoom: map.getZoom() }));
      userHasMoved = true;
    });

    // #1886: Important Links are picked among the links in view.
    map.on('moveend', onTopRoutesMapMove);
    map.on('popupopen popupclose', onTopRoutesPopup);

    map.on('zoomend', () => {
      clearTimeout(_zoomResizeTimer);
      _zoomResizeTimer = setTimeout(() => {
        if (!_renderingMarkers) _repositionMarkers();
      }, 150);
    });

    map.on('resize', () => {
      clearTimeout(_zoomResizeTimer);
      _zoomResizeTimer = setTimeout(() => {
        if (!_renderingMarkers) _repositionMarkers();
      }, 150);
    });

    markerLayer = L.layerGroup().addTo(map);
    clusterGroup = createClusterGroup();
    if (filters.clustering && clusterGroup) clusterGroup.addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    // Exposed for the #1374 route renderer (window.MeshRoute) and its E2E tests.
    if (typeof window !== 'undefined') {
      window.__mc_map = map;
      window.__mc_routeLayer = routeLayer;
      // Expose nodes array for route-view's path-picker isolation
      // (needs to resolve hop prefixes that aren't in the canonical path).
      Object.defineProperty(window, '__mc_nodes', { get: function () { return nodes; }, configurable: true });
      window.deconflictLabels = deconflictLabels;
    }

    // Fix map size on SPA load
    mapTimeout(() => map.invalidateSize(), 100);

    // Controls toggle
    const toggleBtn = document.getElementById('mapControlsToggle');
    const controlsPanel = document.getElementById('mapControls');
    // Default collapsed on mobile
    if (isPhoneControls()) setControlsCollapsed(true);
    toggleBtn.addEventListener('click', () => setControlsCollapsed(!controlsCollapsed));

    // #839: the panel reaches down to the bottom-right map credit, which ran
    // under it. Publish the credit's height as --map-credit-height so the
    // panel's max-height (style.css) stops above it; it follows the credit
    // as overlays add and remove theirs.
    const credit = map.attributionControl && map.attributionControl.getContainer();
    if (credit) {
      const publishCredit = () => controlsPanel.style.setProperty('--map-credit-height', Math.ceil(credit.getBoundingClientRect().height) + 'px');
      publishCredit();
      if (typeof ResizeObserver === 'function') {
        creditObs = new ResizeObserver(publishCredit);
        creditObs.observe(credit);
      }
    }

    // #1329: Map controls accordion. Make each section's legend a button-
    // style toggle with aria-expanded. On mobile (≤640px) only one section
    // is open at a time so the panel never needs internal scrolling. On
    // desktop the .mc-collapsed class has no visual effect (CSS only hides
    // section bodies inside the mobile media query) so all controls stay
    // visible — but single-open behaviour is still tracked for state
    // consistency. See test-issue-1329-map-controls-accordion-e2e.js.
    (function initMapControlsAccordion() {
      const isMobile = window.innerWidth <= 640;
      const sections = Array.from(controlsPanel.querySelectorAll('fieldset.mc-section'));
      sections.forEach((fs, idx) => {
        const legend = fs.querySelector('legend.mc-label');
        if (!legend) return;
        // Initial state: on mobile only the first section is open; on
        // desktop all sections are open.
        const open = !isMobile || idx === 0;
        legend.setAttribute('role', 'button');
        legend.setAttribute('tabindex', '0');
        legend.setAttribute('aria-expanded', String(open));
        fs.classList.toggle('mc-collapsed', !open);
        const setOpen = (target, openNow) => {
          target.setAttribute('aria-expanded', String(openNow));
          const parent = target.closest('fieldset.mc-section');
          if (parent) parent.classList.toggle('mc-collapsed', !openNow);
        };
        const onActivate = (e) => {
          e.preventDefault();
          const currentlyOpen = legend.getAttribute('aria-expanded') === 'true';
          // Single-open: close every other section first.
          sections.forEach(other => {
            const otherLegend = other.querySelector('legend.mc-label');
            if (otherLegend && otherLegend !== legend) setOpen(otherLegend, false);
          });
          setOpen(legend, !currentlyOpen);
        };
        legend.addEventListener('click', onActivate);
        legend.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') onActivate(e);
        });
      });
    })();

    // Bind controls
    var clustersEl = document.getElementById('mcClusters');
    if (clustersEl) {
      clustersEl.checked = filters.clustering;
      clustersEl.addEventListener('change', function (e) {
        filters.clustering = e.target.checked;
        localStorage.setItem('meshcore-map-clustering', filters.clustering);
        if (filters.clustering) {
          if (clusterGroup && !map.hasLayer(clusterGroup)) clusterGroup.addTo(map);
        } else {
          if (clusterGroup && map.hasLayer(clusterGroup)) map.removeLayer(clusterGroup);
        }
        renderMarkers();
      });
    }
    const heatEl = document.getElementById('mcHeatmap');
    if (localStorage.getItem('meshcore-map-heatmap') === 'true') { heatEl.checked = true; }
    heatEl.addEventListener('change', e => { localStorage.setItem('meshcore-map-heatmap', e.target.checked); toggleHeatmap(e.target.checked); });
    document.getElementById('mcNeighbors').addEventListener('change', e => {
      filters.neighbors = e.target.checked;
      const hintEl = document.getElementById('mcNeighborHint');
      const refEl = document.getElementById('mcNeighborRef');
      if (e.target.checked && !selectedReferenceNode) {
        hintEl.style.display = 'block';
        refEl.style.display = 'none';
      } else {
        hintEl.style.display = 'none';
        refEl.style.display = selectedReferenceNode ? 'block' : 'none';
      }
      renderMarkers();
    });

    // Important Links overlay (#672 / D) — public, B-weighted top routes.
    (function initTopRoutes() {
      const cb = document.getElementById('mcTopRoutes');
      if (!cb) return;
      const opts = document.getElementById('mcTopRoutesOpts');
      const rankBy = document.getElementById('mcTopRoutesRankBy');
      const nSlider = document.getElementById('mcTopRoutesN');
      const nVal = document.getElementById('mcTopRoutesNVal');
      const savedAxis = localStorage.getItem('meshcore-top-routes-axis');
      if (savedAxis && rankBy) rankBy.value = savedAxis;
      const savedN = localStorage.getItem('meshcore-top-routes-n');
      if (savedN && nSlider) { nSlider.value = savedN; if (nVal) nVal.textContent = savedN; }
      topRoutesNChosen = !!savedN; // a stored number is a chosen one
      // #1886: "Colour by", saved like the other choices; a link with
      // links=importance|often opens with the overlay on in that colouring.
      topRoutesColour = topRoutesColourOf(localStorage.getItem('meshcore-top-routes-colour'));
      const linkColour = urlParams.get('links');
      if (TOP_ROUTES_COLOURS.indexOf(linkColour) !== -1) topRoutesColour = linkColour;
      syncTopRoutesStartN(); // before any load or redraw reads the slider
      if (TOP_ROUTES_COLOURS.indexOf(linkColour) !== -1) {
        cb.checked = true;
        if (opts) opts.style.display = '';
        loadTopRoutes();
      } else if (linkColour !== null) syncTopRoutesHash(); // a bad links= leaves the address
      syncTopRoutesColourControls();
      document.querySelectorAll('#mcTopRoutesColour .btn').forEach(btn => {
        btn.addEventListener('click', () => setTopRoutesColour(btn.dataset.colour));
      });
      cb.addEventListener('change', e => {
        if (opts) opts.style.display = e.target.checked ? '' : 'none';
        syncTopRoutesHash();
        if (e.target.checked) {
          loadTopRoutes();
        } else {
          // #1771 review fix: invalidate any in-flight loadTopRoutes() before
          // clearing, so a response that arrives after this toggle-off can
          // never re-add the layer (see loadTopRoutes's generation guard).
          invalidateTopRoutesRequests();
          clearTopRoutes();
        }
      });
      if (rankBy) rankBy.addEventListener('change', e => {
        localStorage.setItem('meshcore-top-routes-axis', e.target.value);
        if (cb.checked) renderTopRoutes();
      });
      if (nSlider) nSlider.addEventListener('input', e => {
        if (nVal) nVal.textContent = e.target.value;
        topRoutesNChosen = true;
        localStorage.setItem('meshcore-top-routes-n', e.target.value);
        // Debounce: dragging the slider fires 'input' rapidly; redraw at most
        // ~every 80ms so a large top-N doesn't lag the map.
        if (cb.checked) scheduleTopRoutesRender(80);
      });
    })();

    // Hash Labels toggle
    const hashLabelEl = document.getElementById('mcHashLabels');
    if (hashLabelEl) {
      hashLabelEl.checked = filters.hashLabels;
      hashLabelEl.addEventListener('change', e => { filters.hashLabels = e.target.checked; localStorage.setItem('meshcore-map-hash-labels', filters.hashLabels); renderMarkers(); });
    }
    const multiByteEl = document.getElementById('mcMultiByte');
    if (multiByteEl) {
      multiByteEl.checked = filters.multiByteOverlay;
      multiByteEl.addEventListener('change', e => { filters.multiByteOverlay = e.target.checked; localStorage.setItem('meshcore-map-multibyte-overlay', e.target.checked); renderMarkers(); });
    }
    document.getElementById('mcLastHeard').addEventListener('change', e => { filters.lastHeard = e.target.value; loadNodes(); });
    document.getElementById('mcScopeFilter').addEventListener('change', e => { filters.scope = e.target.value; localStorage.setItem('meshcore-map-scope-filter', filters.scope); renderMarkers(); });
    document.getElementById('mcRelayedScopeFilter').addEventListener('change', e => { filters.relayedScope = e.target.value; localStorage.setItem('meshcore-map-relayed-scope-filter', filters.relayedScope); renderMarkers(); });
    document.getElementById('mcConfiguredScopeFilter').addEventListener('change', e => { filters.configuredScope = e.target.value; localStorage.setItem('meshcore-map-configured-scope-filter', filters.configuredScope); renderMarkers(); });

    AreaFilter.init(document.getElementById('mapAreaFilter'));
    areaNodesHandler = AreaFilter.onChange(function () { loadNodes(); });

    // #740 M3b: the Danish areas filter and its selected area's outline. A
    // pick reloads the nodes and fits the map to the area; so does a link
    // that names the area (dagiLinkFit, once). A saved choice the link did
    // not name draws where the map already looks.
    if (window.DagiFilter && window.DagiOutline) {
      DagiFilter.init(document.getElementById('mapDagiFilter'), { beside: document.getElementById('mapControls') });
      dagiOutline = createDagiOutline();
      dagiChangeHandler = DagiFilter.onChange(function () {
        loadNodes(); refreshBoundary(true);
        // On a phone the open controls panel covers the whole map, so the
        // fitted area could not be seen (#740 M3b review F1): a pick (not a
        // clear) closes the panel, as the picker's sheet already has.
        if (DagiFilter.polygonQuery() && isPhoneControls()) {
          const inPanel = document.getElementById('mapControls').contains(document.activeElement);
          setControlsCollapsed(true);
          if (inPanel) document.getElementById('mapControlsToggle').focus();
        }
      });
      DagiFilter.ready().then(function () { if (alive()) refreshBoundary(dagiLinkFit); });
    }

    // Status filter buttons
    document.querySelectorAll('#mcStatusFilter .btn').forEach(btn => {
      btn.addEventListener('click', () => {
        filters.statusFilter = btn.dataset.status;
        localStorage.setItem('meshcore-map-status-filter', filters.statusFilter);
        document.querySelectorAll('#mcStatusFilter .btn').forEach(b => b.classList.toggle('active', b.dataset.status === filters.statusFilter));
        renderMarkers();
      });
    });

    // Byte size filter buttons
    document.querySelectorAll('#mcByteFilter .btn').forEach(btn => {
      btn.addEventListener('click', () => {
        filters.byteSize = btn.dataset.byte;
        localStorage.setItem('meshcore-map-byte-filter', filters.byteSize);
        document.querySelectorAll('#mcByteFilter .btn').forEach(b => b.classList.toggle('active', b.dataset.byte === filters.byteSize));
        renderMarkers();
        // Redraw Important Links immediately if it's on and edges are already
        // cached — reuses topRoutesEdges, no new /analytics/neighbor-graph call.
        if (topRoutesEdges && document.getElementById('mcTopRoutes')?.checked) renderTopRoutes();
      });
    });

    // Geo filter overlay
    (async function () {
      try {
        const gf = await api('/config/geo-filter', { ttl: 3600 });
        if (!alive()) return;
        if (!gf || !gf.polygon || gf.polygon.length < 3) return;
        const geoColor = getComputedStyle(document.documentElement).getPropertyValue('--geo-filter-color').trim() || '#3b82f6';
        const latlngs = gf.polygon.map(function (p) { return [p[0], p[1]]; });
        const innerPoly = L.polygon(latlngs, {
          color: geoColor, weight: 2, opacity: 0.8,
          fillColor: geoColor, fillOpacity: 0.08
        });
        // Approximate buffer zone — expand each vertex outward from centroid by bufferKm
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
        const label = document.getElementById('mcGeoFilterLabel');
        if (label) label.style.display = '';
        const el = document.getElementById('mcGeoFilter');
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
    // this draws whichever area is currently picked via the "Area: X"
    // dropdown (AreaFilter, shared with Nodes/Live/Analytics), not
    // necessarily the homeArea-linked geo_filter. Falls back to a plain
    // box when the area has no polygon. Only one area can be selected at
    // a time (AreaFilter is single-select); refreshBoundary() then draws
    // either it or the DAGI outline, never both.
    (function () {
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
      var refreshGen = 0;
      async function refresh() {
        if (!alive() || !map) return;
        var gen = ++refreshGen;
        if (selectedAreaLayer) { map.removeLayer(selectedAreaLayer); selectedAreaLayer = null; }
        var key = AreaFilter.getSelected();
        // While the Area's outline loads, it keeps the layer: no DAGI
        // outline (or its request) in between.
        areaBoundaryPending = !!key;
        refreshBoundary(false);
        if (!key) return;
        var areas = await fetchAreaPolygons();
        // #123: only the newest refresh of the current mount draws.
        if (!alive() || !map || gen !== refreshGen) return;
        areaBoundaryPending = false;
        var entry = areas.find(function (a) { return a.key === key; });
        var latlngs = entry && latLngsFor(entry);
        if (latlngs) {
          var areaColor = boundaryColor() || '#3b82f6';
          selectedAreaLayer = L.polygon(latlngs, {
            color: areaColor, weight: 2, opacity: 0.8, dashArray: '2 4',
            fillColor: areaColor, fillOpacity: 0.06, className: 'area-outline'
          });
        }
        refreshBoundary(false);
      }
      var checkbox = document.getElementById('mcSelectedArea');
      if (checkbox) {
        checkbox.addEventListener('change', function (e) {
          localStorage.setItem(BOUNDARY_KEY, e.target.checked);
          refreshBoundary(false);
        });
      }
      // A viewer's Area pick takes the slot back from the link's area.
      areaOutlineHandler = AreaFilter.onChange(function () { dagiLinkSlot = false; refresh(); });
      refresh();
    })();

    // WS for live advert updates
    wsHandler = debouncedOnWS(function (msgs) {
      if (msgs.some(function (m) { return m.type === 'packet' && m.data?.decoded?.header?.payloadTypeName === 'ADVERT'; })) {
        loadNodes();
      }
    });

    loadNodes().then(() => {
      if (!alive()) return;
      // #681 M4 — offer the Path profile tool (and restore a ?profile= deep
      // link) once the nodes are in, so endpoint names resolve immediately.
      initProfileTool();
      // #941 — the Predicted reach tool, and a #/map?reach=… link.
      initReachTool();
      // Check for a wardriving GPS trail (via sessionStorage) — see
      // drawGPSTrail. Distinct from map-route-hops: these are raw shared
      // coordinates, not mesh hop keys needing node resolution.
      const gpsTrailJson = sessionStorage.getItem('map-gps-trail');
      if (gpsTrailJson) {
        sessionStorage.removeItem('map-gps-trail');
        try {
          const parsed = JSON.parse(gpsTrailJson);
          if (parsed && Array.isArray(parsed.points)) {
            drawGPSTrail(parsed.points, { sender: parsed.sender, kind: parsed.kind, comparisonPoints: parsed.comparisonPoints });
          }
        } catch {}
        return;
      }
      // Estimated-nodes deep link: #/map?estimatedNodes=1 -- the Areas
      // tab's "View Estimated Nodes on Map" button links straight here
      // instead of stashing state in sessionStorage (like the old
      // map-estimated-nodes key did), so dborup can copy/share/bookmark
      // the URL and it still works after a reload -- same shareable-URL
      // convention as loadRouteFromDeepLink below (#1418/#1419).
      const hashQs = (location.hash || '').split('?')[1];
      if (new URLSearchParams(hashQs || '').get('estimatedNodes')) {
        loadEstimatedNodesFromDeepLink();
        return;
      }
      // Check for route from packet detail (via sessionStorage)
      const routeHopsJson = sessionStorage.getItem('map-route-hops');
      if (routeHopsJson) {
        sessionStorage.removeItem('map-route-hops');
        try {
          const parsed = JSON.parse(routeHopsJson);
          if (Array.isArray(parsed)) {
            drawPacketRoute(parsed, null);
          } else if (parsed.paths && parsed.paths.length > 0) {
            drawPacketRouteMulti(parsed.paths, parsed.origin || null, {
              packetHash: parsed.packetHash,
              canonicalPath: parsed.hops || null,
              destination: parsed.destination || null
            });
          } else {
            drawPacketRoute(parsed.hops || [], parsed.origin || null, { destination: parsed.destination || null });
          }
        } catch {}
      } else {
        // #1418/#1419: deep-link via URL params — #/map?packet=<hash>&obs=<id>
        // (or just packet=<hash> for first observation). Fetch from API, build
        // the same payload as the sessionStorage flow, dispatch to renderer.
        // This makes routes shareable / bookmarkable without sessionStorage state.
        loadRouteFromDeepLink();
      }
    });
  }

  // #598 — route hops for a path whose hops were inferred as a whole
  // (inferObservationPath), aligned with hopKeys. opts.inferredHops on either
  // renderer takes this path instead of /api/resolve-hops, which resolves each
  // prefix on its own and so cannot tell two hops that share a prefix apart.
  // #673: _hopHex is the raw prefix the observation carried (entry.hop), not
  // hopKeys[i]: loadRouteFromDeepLink passes the inferred pubkeys as hopKeys,
  // and a 64-char pubkey never reads as a 1-byte hop to MC_isVisibleHop.
  function inferredRouteHops(hopKeys, inferred) {
    const roles = new Map((nodes || []).map(n => [n.public_key, n.role]));
    return hopKeys.map((hop, i) => Object.assign(
      routeHopFromInferred(inferred[i].hop, inferred[i], roles.get(inferred[i].pubkey)),
      { _hopHex: String(inferred[i].hop != null ? inferred[i].hop : hop) }));
  }

  // #1633 — render-time 1-byte hop filter (default OFF). Origin / destination
  // positions carry no _hopHex (they came from the payload, not the outer path
  // bytes) and therefore always survive. Intermediate hops with a 1-byte
  // _hopHex are dropped when the customizer toggle is ON. Returns a new array;
  // the caller's positions are not mutated.
  //
  // #1689 r1 (adv #2): if the filter drops every intermediate hop the result
  // is a 2-point origin→dest polyline that is visually identical to a
  // "direct delivery, no hops" route. Operators misread that as ground-truth
  // direct path. To make the redaction LEGIBLE the renderer gets
  // hopsHiddenCount so it can draw the polyline in a different style
  // (dashed/lighter) and add a midpoint badge that reads "N hops hidden".
  // #673: shared by drawPacketRoute and drawPacketRouteMulti.
  function hide1ByteRoutePositions(positions) {
    if (!(window.MC_isVisibleHop && window.MC_getHide1ByteHops && window.MC_getHide1ByteHops())) {
      return { positions: positions, hopsHiddenCount: 0 };
    }
    const before = positions.filter(function (p) { return !!p._hopHex; }).length;
    const kept = positions.filter(function (p) {
      return !p._hopHex || window.MC_isVisibleHop(p._hopHex);
    });
    const after = kept.filter(function (p) { return !!p._hopHex; }).length;
    if (kept.length < positions.length && kept.length >= 1) {
      // Re-mark the last surviving hop as destination if the original got
      // dropped — on a copy, so the caller's position objects stay untouched.
      kept[kept.length - 1] = Object.assign({}, kept[kept.length - 1], { isDest: true });
    }
    return { positions: kept, hopsHiddenCount: before - after };
  }

  // #673: tag each canonical path hop with the token its observation carried,
  // so hide1ByteRoutePositions can see it. Inferred hops already carry their
  // raw prefix (inferredRouteHops); otherwise canonicalPath holds the raw
  // prefixes. Mutates the freshly built positions in place.
  function tagPathHopTokens(positions, canonicalPath) {
    positions.forEach(function (p, i) {
      if (p._hopHex == null) p._hopHex = String(canonicalPath[i]);
    });
    return positions;
  }

  // Observers per edge across all paths, for the multi-path stroke weights and
  // the "All" overlay. #673: built from the hide-1-byte filtered hop lists, so
  // a hidden hop neither draws a guessed node nor splits its neighbours' edge.
  function routeEdgeCounts(paths) {
    const edgeCounts = {};
    paths.forEach(function (p) {
      const raw = p.path || [];
      const hops = window.MC_filterPathHops ? window.MC_filterPathHops(raw) : raw;
      for (let i = 0; i < hops.length - 1; i++) {
        const key = hops[i] + '\u2192' + hops[i + 1];
        edgeCounts[key] = (edgeCounts[key] || 0) + 1;
      }
    });
    return edgeCounts;
  }

  // #929: the route-style views (drawPacketRoute, drawGPSTrail,
  // drawEstimatedNodes) hide the node overlays while they are open, and their
  // close buttons restore them. The heat layer stays built off the map in
  // between; toggleHeatmap keeps a rebuilt one off too.
  // #1197 M3: keepMarkers leaves the node markers up, for an overlay drawn
  // from an open popup (removing its marker's layer would close it).
  function hideRouteViewOverlays(keepMarkers) {
    routeViewOpen = true;
    if (!keepMarkers && markerLayer) map.removeLayer(markerLayer);
    if (!keepMarkers && clusterGroup) map.removeLayer(clusterGroup);
    if (heatLayer) map.removeLayer(heatLayer);
  }
  function restoreRouteViewOverlays() {
    routeViewOpen = false;
    if (markerLayer) map.addLayer(markerLayer);
    if (clusterGroup) map.addLayer(clusterGroup);
    if (heatLayer) map.addLayer(heatLayer);
  }

  // #673: nothing of the route survives the 1-byte filter. Clear the layer
  // and the sidebar, so a live toggle does not leave the previous route up.
  function clearRouteView() {
    if (routeLayer) routeLayer.clearLayers();
    if (window.MeshRouteView && typeof window.MeshRouteView.clear === 'function') window.MeshRouteView.clear();
  }

  async function drawPacketRoute(hopKeys, origin, opts) {
    // Defensive: origin must be an object with pubkey/lat/lon/name. A bare
    // string slips through both branches at lines below and silently no-ops
    // the originator marker (caused PR #950's bug). Coerce string → object
    // and warn so callers get a clear signal.
    if (typeof origin === 'string') {
      console.warn('drawPacketRoute: origin should be an object {pubkey,lat,lon,name}, got string. Coercing.');
      origin = { pubkey: origin };
    }
    opts = opts || {};
    // #1689 r1 (adv #4): remember the last route-draw inputs so the
    // mc-hide-1byte-hops-changed listener can re-render in place.
    try { window.__mc_lastRouteDraw = { kind: 'single', hopKeys: hopKeys, origin: origin, opts: opts }; } catch (_e) {}
    // #1422: use the backend's /api/resolve-hops for proper disambiguation
    // (unique_prefix vs multi-byte vs gps_preference vs affinity scoring).
    // Falls back to naive nodes.filter() scan if the API is unreachable.
    let serverResolved = null;
    const alive = mapToken();
    // #598 — the inferred hops already answer every position; asking
    // /api/resolve-hops per prefix would only contradict them.
    const inferred = opts.inferredHops && opts.inferredHops.length === hopKeys.length ? opts.inferredHops : null;
    if (!inferred) {
      try {
        const hopList = (hopKeys || []).join(',');
        const apiUrl = '/api/resolve-hops?hops=' + encodeURIComponent(hopList);
        const resp = await fetch(apiUrl, { cache: 'no-cache' });
        if (resp.ok) {
          const json = await resp.json();
          serverResolved = json && json.resolved ? json.resolved : null;
        }
      } catch (e) {
        console.warn('resolve-hops API call failed, falling back to local nodes scan', e);
      }
    }
    // #123: the map this route was requested for is gone.
    if (!alive() || !map) return;
    // Hide default markers so only the route is visible
    hideRouteViewOverlays();

    routeLayer.clearLayers();

    // Add close route button
    const closeBtn = L.control({ position: 'topright' });
    closeBtn.onAdd = function () {
      const div = L.DomUtil.create('div', 'leaflet-bar');
      div.innerHTML = '<a href="#" title="Close route" style="font-size:18px;font-weight:bold;text-decoration:none;display:block;width:36px;height:36px;line-height:36px;text-align:center;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);border-radius:4px" aria-label="Close route"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></a>';
      L.DomEvent.on(div, 'click', function (e) {
        L.DomEvent.preventDefault(e);
        routeLayer.clearLayers();
        restoreRouteViewOverlays();
        map.removeControl(closeBtn);
        var container = map.getContainer();
        var legend = container.querySelector('.mc-route-legend');
        if (legend) legend.remove();
        var ctx = container.querySelector('.mc-route-context-label');
        if (ctx) ctx.remove();
      });
      return div;
    };
    closeBtn.addTo(map);

    // Resolve hop short hashes to node positions with geographic disambiguation.
    // Unresolvable hops (no matching node) become {resolved:false} sentinels
    // so the modern renderer (#1374) can render dashed-gray placeholders + a
    // "X of N hops resolved" badge instead of silently dropping them.
    //
    // #1418/#1422: PREFER serverResolved from /api/resolve-hops which does
    //   - unique_prefix matching (uses multi-byte adverts to disambiguate 1-byte hops)
    //   - gps_preference (skips nodes with lat=0 sentinel)
    //   - affinity scoring (neighbor-graph aware)
    // Fall back to a naive local nodes.filter() scan when the API failed or
    // the hop wasn't in the server response. When a node MATCHES by
    // prefix/pubkey but has no GPS coords, we still want its name/role/pubkey
    // for the sidebar — flag it as {resolved:false, gpsless:true} so the
    // renderer can label it "no GPS" instead of "unresolved prefix".
    const raw = inferred ? inferredRouteHops(hopKeys, inferred) : hopKeys.map(hop => {
      const hopLower = String(hop).toLowerCase();
      // #1633 — tag the original hex token so MC_isVisibleHop can filter
      // 1-byte hops out of the polyline/sidebar when the customizer toggle
      // is ON. The hop value stays in place upstream (resolve, fitBounds
      // ordering) — only the polyline render iterator drops it.
      const _hopHex = String(hop);
      // Try server resolution first
      const srv = serverResolved && (serverResolved[hop] || serverResolved[hopLower] || serverResolved[hop.toUpperCase()]);
      if (srv && srv.pubkey) {
        const c = srv.candidates && srv.candidates[0];
        if (c && c.lat != null && c.lon != null && !(c.lat === 0 && c.lon === 0)) {
          return { lat: c.lat, lon: c.lon, name: srv.name || c.name || hop.slice(0,8), pubkey: srv.pubkey, role: c.role, resolved: true, _hopHex };
        }
        // Server resolved but node has no usable GPS
        return { name: srv.name || hop.slice(0,8), pubkey: srv.pubkey, role: (c && c.role) || null, resolved: false, gpsless: true, _hopHex };
      }
      // Fallback: naive local scan (kept for resilience when API is down).
      const allMatches = nodes.filter(n => {
        const pk = n.public_key.toLowerCase();
        return (pk === hopLower || pk.startsWith(hopLower) || hopLower.startsWith(pk));
      });
      const withGps = allMatches.filter(n => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0));
      if (withGps.length === 1) {
        const c = withGps[0];
        return { lat: c.lat, lon: c.lon, name: c.name || hop.slice(0,8), pubkey: c.public_key, role: c.role, resolved: true, _hopHex };
      } else if (withGps.length > 1) {
        return { name: hop.slice(0,8), pubkey: hop, resolved: false, candidates: withGps, _hopHex };
      } else if (allMatches.length >= 1) {
        const c = allMatches[0];
        return { name: c.name || hop.slice(0,8), pubkey: c.public_key, role: c.role, resolved: false, gpsless: true, _hopHex };
      }
      return { name: String(hop).slice(0, 8), pubkey: hop, resolved: false, _hopHex };
    });

    // Disambiguate: pick candidate closest to center of already-resolved hops
    const knownPos = raw.filter(h => h && h.resolved);
    if (knownPos.length > 0) {
      const cLat = knownPos.reduce((s, p) => s + p.lat, 0) / knownPos.length;
      const cLon = knownPos.reduce((s, p) => s + p.lon, 0) / knownPos.length;
      const dist = (lat, lon) => Math.sqrt((lat - cLat) ** 2 + (lon - cLon) ** 2);
      for (const hop of raw) {
        if (hop && !hop.resolved && hop.candidates) {
          hop.candidates.sort((a, b) => dist(a.lat, a.lon) - dist(b.lat, b.lon));
          const best = hop.candidates[0];
          hop.lat = best.lat; hop.lon = best.lon;
          hop.name = best.name || hop.name;
          hop.pubkey = best.public_key; hop.role = best.role;
          hop.resolved = true;
        }
      }
    }

    let positions = raw.filter(h => h != null);

    // Resolve and prepend origin node
    if (origin) {
      let originPos = null;
      const originHasRealGps = (lat, lon) => lat != null && lon != null && !(lat === 0 && lon === 0);
      if (originHasRealGps(origin.lat, origin.lon)) {
        originPos = { lat: origin.lat, lon: origin.lon, name: origin.name || 'Sender', pubkey: origin.pubkey, role: origin.role || 'companion', resolved: true, isOrigin: true, _fromPayload: true };
      } else if (origin.pubkey) {
        const pk = origin.pubkey.toLowerCase();
        const match = nodes.find(n => n.public_key.toLowerCase() === pk || n.public_key.toLowerCase().startsWith(pk));
        if (match) {
          if (originHasRealGps(match.lat, match.lon)) {
            originPos = { lat: match.lat, lon: match.lon, name: origin.name || match.name || 'Sender', pubkey: match.public_key, role: match.role || 'companion', resolved: true, isOrigin: true, _fromPayload: true };
          } else {
            originPos = { name: origin.name || match.name || 'Sender', pubkey: match.public_key, role: match.role || 'companion', resolved: false, gpsless: true, isOrigin: true, _fromPayload: true };
          }
        }
      }
      if (originPos) positions.unshift(originPos);
    }

    // #1418 Phase D: append destination (recipient from decoded.destHash) so
    // the route view shows: sender → [intermediate hops] → recipient.
    // GPS-sanity: a lat=0,lon=0 sentinel or null coords means "no real GPS"
    // — show the node in the sidebar as gpsless rather than drawing it at
    // (0,0) which would force fitBounds to span the visible route → Africa.
    // _fromPayload: true so the renderer can visually mark these as "from
    // payload" (different source-of-truth than path hops).
    if (opts.destination && opts.destination.pubkey) {
      const dpk = opts.destination.pubkey.toLowerCase();
      const dmatch = nodes.find(n => n.public_key.toLowerCase() === dpk || n.public_key.toLowerCase().startsWith(dpk));
      if (dmatch) {
        const hasGps = dmatch.lat != null && dmatch.lon != null && !(dmatch.lat === 0 && dmatch.lon === 0);
        if (hasGps) {
          positions.push({ lat: dmatch.lat, lon: dmatch.lon, name: opts.destination.name || dmatch.name || 'Recipient', pubkey: dmatch.public_key, role: dmatch.role || 'companion', resolved: true, _fromPayload: true });
        } else {
          positions.push({ name: opts.destination.name || dmatch.name || 'Recipient', pubkey: dmatch.public_key, role: dmatch.role || 'companion', resolved: false, gpsless: true, _fromPayload: true });
        }
      }
    }

    if (positions.length < 1) return;
    // Mark final hop as destination so the renderer applies the dest glyph.
    positions[positions.length - 1].isDest = true;

    // #1633 / #673 — drop 1-byte hops when the customizer toggle is ON.
    const hidden = hide1ByteRoutePositions(positions);
    positions = hidden.positions;
    const hopsHiddenCount = hidden.hopsHiddenCount;
    if (positions.length < 1) { clearRouteView(); return; }

    // Hand off to sequence-primary sequence-primary renderer (#1418), falling
    // back to the legacy role-aware MeshRoute (#1374), then to the minimal
    // polyline (should never run in production).
    if (window.MeshRouteView && typeof window.MeshRouteView.render === 'function') {
      window.MeshRouteView.render(map, routeLayer, positions, {
        timestamp: opts.timestamp || Date.now(),
        packetHash: opts.packetHash || null,
        observationId: opts.observationId || null,
        packetContext: opts.packetContext || null,
        // #1689 r1 (adv #2): tell the renderer how many intermediate hops
        // the 1-byte filter dropped so it can style the polyline as redacted.
        hopsHiddenCount: hopsHiddenCount
      });
      return;
    }
    if (window.MeshRoute && typeof window.MeshRoute.render === 'function') {
      window.MeshRoute.render(map, routeLayer, positions, {
        timestamp: opts.timestamp || Date.now(),
        hopsHiddenCount: hopsHiddenCount
      });
      return;
    }

    // ── Legacy fallback (kept tiny — should never run in production) ─────
    const coords = positions.filter(p => p.lat != null).map(p => [p.lat, p.lon]);
    if (coords.length >= 2) {
      L.polyline(coords, {
        color: '#f59e0b', weight: 3, opacity: hopsHiddenCount > 0 ? 0.55 : 0.8,
        dashArray: hopsHiddenCount > 0 ? '4 6' : '8 4'
      }).addTo(routeLayer);
      map.fitBounds(L.latLngBounds(coords).pad(0.3));
    } else if (coords.length === 1) {
      map.setView(coords[0], 13);
    }
  }

  // Wardriving trail — draws a polyline through a sequence of points in
  // chronological order (see "View path on map" / "View approximate path
  // via entry points" / "Compare shared position vs. entry point" in the
  // Wardriving analytics tab). All pre-resolved to plain lat/lon by the
  // caller so no node resolution is needed here:
  //  - opts.kind 'gps' (default): a sender's own literal shared positions.
  //  - opts.kind 'entry-point': for senders who don't share GPS — each
  //    point is the KNOWN position of the entry-point repeater that first
  //    relayed one of their messages, not the sender's real position.
  //  - opts.kind 'compare': `points` is the sender's real shared positions
  //    for messages that ALSO have a resolvable entry-point repeater;
  //    opts.comparisonPoints (same length, same order) is that repeater's
  //    position for each corresponding message — drawn as a second trail
  //    with a thin connecting line per pair, to visualize how far the
  //    nearest-repeater proxy was from the sender's real position.
  function drawGPSTrail(points, opts) {
    opts = opts || {};
    hideRouteViewOverlays();
    routeLayer.clearLayers();

    const closeBtn = L.control({ position: 'topright' });
    closeBtn.onAdd = function () {
      const div = L.DomUtil.create('div', 'leaflet-bar');
      div.innerHTML = '<a href="#" title="Close path" style="font-size:18px;font-weight:bold;text-decoration:none;display:block;width:36px;height:36px;line-height:36px;text-align:center;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);border-radius:4px" aria-label="Close path"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></a>';
      L.DomEvent.on(div, 'click', function (e) {
        L.DomEvent.preventDefault(e);
        routeLayer.clearLayers();
        restoreRouteViewOverlays();
        map.removeControl(closeBtn);
        const label = map.getContainer().querySelector('.mc-gps-trail-label');
        if (label) label.remove();
      });
      return div;
    };
    closeBtn.addTo(map);

    const valid = (points || []).filter(function (p) { return p && p.lat != null && p.lon != null; });
    if (valid.length === 0) return;
    const compValid = (opts.comparisonPoints || []).filter(function (p) { return p && p.lat != null && p.lon != null; });

    const coords = valid.map(function (p) { return [p.lat, p.lon]; });
    if (coords.length >= 2) {
      L.polyline(coords, { color: '#22c55e', weight: 3, opacity: 0.85 }).addTo(routeLayer);
    }
    valid.forEach(function (p, i) {
      const isFirst = i === 0, isLast = i === valid.length - 1;
      const color = isFirst ? '#3b82f6' : (isLast ? '#ef4444' : '#22c55e');
      const marker = L.circleMarker([p.lat, p.lon], {
        radius: isFirst || isLast ? 7 : 5, color: color, fillColor: color, fillOpacity: 0.9, weight: 2
      }).addTo(routeLayer);
      const label = safeEsc(p.label || (isFirst ? 'Start' : isLast ? 'End' : 'Point ' + (i + 1))) +
        (p.timestamp ? ' — ' + safeEsc(new Date(p.timestamp).toLocaleString()) : '');
      marker.bindPopup(label);
    });

    // Comparison overlay: the entry-point repeater for each of the SAME
    // messages, plus a thin dashed line per pair showing the offset.
    const compCoords = compValid.map(function (p) { return [p.lat, p.lon]; });
    if (compCoords.length >= 2) {
      L.polyline(compCoords, { color: '#f97316', weight: 2, opacity: 0.7, dashArray: '4 4' }).addTo(routeLayer);
    }
    compValid.forEach(function (p, i) {
      const marker = L.circleMarker([p.lat, p.lon], {
        radius: 5, color: '#f97316', fillColor: '#f97316', fillOpacity: 0.75, weight: 1
      }).addTo(routeLayer);
      const label = safeEsc(p.label || 'Entry point ' + (i + 1)) +
        (p.timestamp ? ' — ' + safeEsc(new Date(p.timestamp).toLocaleString()) : '');
      marker.bindPopup(label);
      if (valid[i]) {
        L.polyline([[valid[i].lat, valid[i].lon], [p.lat, p.lon]], {
          color: '#94a3b8', weight: 1, opacity: 0.6, dashArray: '2 5'
        }).addTo(routeLayer);
      }
    });

    const allCoords = coords.concat(compCoords);
    if (allCoords.length >= 2) {
      map.fitBounds(L.latLngBounds(allCoords).pad(0.2));
    } else {
      map.setView(allCoords[0], 15);
    }

    if (opts.sender) {
      const container = map.getContainer();
      const label = document.createElement('div');
      label.className = 'mc-gps-trail-label';
      label.style.cssText = 'position:absolute;top:10px;left:50px;z-index:1000;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);padding:4px 10px;border-radius:4px;font-size:12px';
      if (opts.kind === 'entry-point') {
        label.textContent = opts.sender + ' — approximate path via ' + valid.length + ' entry-point repeater' + (valid.length === 1 ? '' : 's') + ' (not their real position)';
      } else if (opts.kind === 'compare') {
        label.textContent = opts.sender + ' — shared position (blue/red/green) vs. entry-point repeater (orange), ' + valid.length + ' message' + (valid.length === 1 ? '' : 's');
      } else {
        label.textContent = opts.sender + ' — ' + valid.length + ' shared position' + (valid.length === 1 ? '' : 's');
      }
      container.appendChild(label);
    }
  }

  // Areas tab "View Estimated Nodes" — plots every node behind
  // Position-Fix Coverage Gaps' Approximated counts at its
  // nearestPositionedNeighbor weighted-centroid estimate. Same dashed,
  // semi-transparent marker language as View Path's approximate markers
  // (packet-path-map.js) so the two "this position is a guess" visual
  // cues stay consistent across the app, just adapted from an SVG chart
  // to Leaflet circleMarkers here.
  function estimatedNodeRadius(contributorCount) {
    var base = 6;
    if (contributorCount >= 5) base += 2;
    else if (contributorCount >= 2) base += 1;
    return base;
  }
  function estimatedNodeOpacity(contributorCount) {
    if (!contributorCount) return 0.35;
    return Math.min(0.75, 0.35 + contributorCount * 0.08);
  }
  function drawEstimatedNodes(points) {
    if (window.EstimatedPositions?.enabled() === false) {
      showEstimatedPositionsDisabled();
      return;
    }
    hideRouteViewOverlays();
    routeLayer.clearLayers();

    const closeBtn = L.control({ position: 'topright' });
    closeBtn.onAdd = function () {
      const div = L.DomUtil.create('div', 'leaflet-bar');
      div.innerHTML = '<a href="#" title="Close view" style="font-size:18px;font-weight:bold;text-decoration:none;display:block;width:36px;height:36px;line-height:36px;text-align:center;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);border-radius:4px" aria-label="Close view"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></a>';
      L.DomEvent.on(div, 'click', function (e) {
        L.DomEvent.preventDefault(e);
        routeLayer.clearLayers();
        restoreRouteViewOverlays();
        map.removeControl(closeBtn);
        const label = map.getContainer().querySelector('.mc-estimated-nodes-label');
        if (label) label.remove();
      });
      return div;
    };
    closeBtn.addTo(map);

    const valid = (points || []).filter(function (p) { return p && p.lat != null && p.lon != null; });
    if (valid.length === 0) {
      const container = map.getContainer();
      const label = document.createElement('div');
      label.className = 'mc-estimated-nodes-label';
      label.style.cssText = 'position:absolute;top:10px;left:50px;z-index:1000;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);padding:4px 10px;border-radius:4px;font-size:12px';
      label.textContent = 'No nodes currently have an estimated position.';
      container.appendChild(label);
      return;
    }

    const color = '#f59e0b';
    valid.forEach(function (p) {
      const marker = L.circleMarker([p.lat, p.lon], {
        radius: estimatedNodeRadius(p.contributorCount), color: color, fillColor: color,
        fillOpacity: estimatedNodeOpacity(p.contributorCount), weight: 2, dashArray: '5,4'
      }).addTo(routeLayer);
      const spreadNote = p.spreadKm != null ? ('~' + p.spreadKm.toFixed(1) + ' km spread') : 'spread unknown';
      const contribNote = p.contributorCount ? (p.contributorCount + ' neighbor' + (p.contributorCount === 1 ? '' : 's')) : 'no neighbor count';
      const areaNote = p.label ? (' — ' + safeEsc(p.label)) : '';
      marker.bindPopup(
        '<strong>' + safeEsc(p.name || p.publicKey) + '</strong>' + areaNote + '<br>' +
        '<span style="font-size:11px;color:var(--text-muted,#94a3b8)">approximate position, estimated from ' + contribNote + ', ' + spreadNote + '</span>' +
        (p.publicKey ? '<br><a href="#/nodes/' + encodeURIComponent(p.publicKey) + '" style="color:var(--link-color);font-size:12px">View Node →</a>' : '')
      );
    });

    const coords = valid.map(function (p) { return [p.lat, p.lon]; });
    if (coords.length >= 2) {
      map.fitBounds(L.latLngBounds(coords).pad(0.2));
    } else {
      map.setView(coords[0], 13);
    }

    const container = map.getContainer();
    const label = document.createElement('div');
    label.className = 'mc-estimated-nodes-label';
    label.style.cssText = 'position:absolute;top:10px;left:50px;z-index:1000;background:var(--input-bg,#1e293b);color:var(--text,#e2e8f0);padding:4px 10px;border-radius:4px;font-size:12px';
    label.textContent = valid.length + ' node' + (valid.length === 1 ? '' : 's') + ' with no real GPS fix — dashed markers are neighbor-based estimates, not reported positions';
    container.appendChild(label);
  }

  // #1418 Phase C — multi-path renderer. Accepts an array of paths (each =
  // {path: [hopKeys], observer, snr, rssi}), aggregates into canonical hops +
  // per-edge observer-count (for stroke-width weighting), and dispatches to
  // the sequence renderer with multi-path metadata. Falls back to single-path
  // drawPacketRoute when only one observation is provided.
  //
  // opts.canonicalPath (optional): use this exact hop sequence as the canonical
  // spine — i.e. the observation the operator selected. Without it, longest-path
  // wins, which can show a totally different route than the user clicked.
  async function drawPacketRouteMulti(paths, origin, opts) {
    opts = opts || {};
    if (typeof origin === 'string') origin = { pubkey: origin };
    if (!Array.isArray(paths) || paths.length === 0) return;
    // #1689 r1 (adv #4): remember last multi-path draw for live re-render
    // when the hide-1-byte-hops toggle changes.
    try { window.__mc_lastRouteDraw = { kind: 'multi', paths: paths, origin: origin, opts: opts }; } catch (_e) {}
    if (paths.length === 1) {
      return drawPacketRoute(paths[0].path || [], origin, opts);
    }

    // Pick canonical: prefer caller-supplied (operator's chosen observation),
    // else fall back to longest path as the spine.
    var canonicalPath;
    if (opts.canonicalPath && Array.isArray(opts.canonicalPath) && opts.canonicalPath.length) {
      canonicalPath = opts.canonicalPath;
    } else {
      const sortedByLen = paths.slice().sort((a, b) => (b.path || []).length - (a.path || []).length);
      canonicalPath = sortedByLen[0].path || [];
    }
    const totalObservers = paths.length;

    // Count hop & edge occurrences across all paths.
    const hopCounts = {};
    paths.forEach(p => {
      (p.path || []).forEach(h => { hopCounts[h] = (hopCounts[h] || 0) + 1; });
    });
    const edgeCounts = routeEdgeCounts(paths);

    // Resolve canonical hops: the inferred hops when given (#598), else
    // /api/resolve-hops + naive fallback.
    const inferred = opts.inferredHops && opts.inferredHops.length === canonicalPath.length ? opts.inferredHops : null;
    const inferredRaw = inferred ? inferredRouteHops(canonicalPath, inferred) : null;
    let serverResolved = null;
    const alive = mapToken();
    if (!inferred) {
      try {
        const apiUrl = '/api/resolve-hops?hops=' + encodeURIComponent(canonicalPath.join(','));
        const resp = await fetch(apiUrl, { cache: 'no-cache' });
        if (resp.ok) {
          const json = await resp.json();
          serverResolved = json && json.resolved ? json.resolved : null;
        }
      } catch (e) {}
    }
    if (!alive() || !map) return; // #123

    const raw = canonicalPath.map((hop, hopIdx) => {
      const hopLower = String(hop).toLowerCase();
      const srv = serverResolved && (serverResolved[hop] || serverResolved[hopLower] || serverResolved[hop.toUpperCase()]);
      // hopCounts is keyed on the SHORT prefix from observation paths (e.g. "37"),
      // but canonicalPath may carry full pubkeys when the operator's selected
      // observation went through the resolver. Compute hop coverage by checking
      // EVERY path[]: a hop in canonicalPath is "covered" by a path if the path
      // contains an entry that is either an exact match OR a prefix of the hop's
      // full pubkey.
      let coverage = 0;
      const hopFullKey = inferred ? String(inferred[hopIdx].pubkey || hop).toLowerCase()
        : (srv && srv.pubkey) ? srv.pubkey.toLowerCase() : hopLower;
      paths.forEach(pth => {
        const phops = (pth.path || []).map(h => String(h).toLowerCase());
        const matches = phops.some(ph => ph === hopFullKey || hopFullKey.startsWith(ph) || ph.startsWith(hopFullKey));
        if (matches) coverage++;
      });
      const obsInfo = { observerCount: coverage || (hopCounts[hop] || 1), observerTotal: totalObservers };
      if (inferredRaw) return Object.assign(inferredRaw[hopIdx], obsInfo);
      if (srv && srv.pubkey) {
        const c = srv.candidates && srv.candidates[0];
        if (c && c.lat != null && c.lon != null && !(c.lat === 0 && c.lon === 0)) {
          return Object.assign({ lat: c.lat, lon: c.lon, name: srv.name || c.name || hop.slice(0,8), pubkey: srv.pubkey, role: c.role, resolved: true }, obsInfo);
        }
        return Object.assign({ name: srv.name || hop.slice(0,8), pubkey: srv.pubkey, role: (c && c.role) || null, resolved: false, gpsless: true }, obsInfo);
      }
      const allMatches = nodes.filter(n => {
        const pk = n.public_key.toLowerCase();
        return (pk === hopLower || pk.startsWith(hopLower) || hopLower.startsWith(pk));
      });
      const withGps = allMatches.filter(n => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0));
      if (withGps.length >= 1) {
        const c = withGps[0];
        return Object.assign({ lat: c.lat, lon: c.lon, name: c.name || hop.slice(0,8), pubkey: c.public_key, role: c.role, resolved: true }, obsInfo);
      }
      if (allMatches.length >= 1) {
        const c = allMatches[0];
        return Object.assign({ name: c.name || hop.slice(0,8), pubkey: c.public_key, role: c.role, resolved: false, gpsless: true }, obsInfo);
      }
      return Object.assign({ name: String(hop).slice(0,8), pubkey: hop, resolved: false }, obsInfo);
    });

    if (raw.length < 1) return;
    tagPathHopTokens(raw, canonicalPath); // #673
    if (origin && origin.pubkey) {
      const op = nodes.find(n => n.public_key.toLowerCase() === origin.pubkey.toLowerCase() ||
                                  n.public_key.toLowerCase().startsWith(origin.pubkey.toLowerCase()));
      if (op) {
        const hasGps = op.lat != null && op.lon != null && !(op.lat === 0 && op.lon === 0);
        if (hasGps) {
          raw.unshift({ lat: op.lat, lon: op.lon, name: origin.name || op.name || 'Sender', pubkey: op.public_key, role: op.role || 'companion', resolved: true, isOrigin: true, _fromPayload: true, observerCount: totalObservers, observerTotal: totalObservers });
        } else {
          raw.unshift({ name: origin.name || op.name || 'Sender', pubkey: op.public_key, role: op.role || 'companion', resolved: false, gpsless: true, isOrigin: true, _fromPayload: true, observerCount: totalObservers, observerTotal: totalObservers });
        }
      } else if (origin.name) {
        raw.unshift({ name: origin.name, pubkey: origin.pubkey, role: 'companion', resolved: false, isOrigin: true, _fromPayload: true, observerCount: totalObservers, observerTotal: totalObservers });
      }
    }
    // #1418 Phase D: append destination (recipient from decoded.destHash) so
    // the route view shows: sender → [intermediate hops] → recipient.
    // GPS-sanity: a lat=0,lon=0 sentinel or null coords means "no real GPS"
    // — show the node in the sidebar as gpsless rather than drawing it at
    // (0,0) which would force fitBounds to span SF→Africa.
    if (opts.destination && opts.destination.pubkey) {
      const dp = nodes.find(n => n.public_key.toLowerCase() === opts.destination.pubkey.toLowerCase() ||
                                  n.public_key.toLowerCase().startsWith(opts.destination.pubkey.toLowerCase()));
      if (dp) {
        const hasGps = dp.lat != null && dp.lon != null && !(dp.lat === 0 && dp.lon === 0);
        if (hasGps) {
          raw.push({ lat: dp.lat, lon: dp.lon, name: opts.destination.name || dp.name || 'Recipient', pubkey: dp.public_key, role: dp.role || 'companion', resolved: true, _fromPayload: true, observerCount: totalObservers, observerTotal: totalObservers });
        } else {
          raw.push({ name: opts.destination.name || dp.name || 'Recipient', pubkey: dp.public_key, role: dp.role || 'companion', resolved: false, gpsless: true, _fromPayload: true, observerCount: totalObservers, observerTotal: totalObservers });
        }
      }
    }
    // #673 — the same 1-byte filter as drawPacketRoute; before this the
    // multi-observer route ignored the toggle entirely.
    // MeshRouteView.render marks origin/destination by position index.
    const hidden = hide1ByteRoutePositions(raw);
    const routePositions = hidden.positions;
    if (routePositions.length < 1) { clearRouteView(); return; }

    if (routeLayer) routeLayer.clearLayers();

    if (window.MeshRouteView && typeof window.MeshRouteView.render === 'function') {
      window.MeshRouteView.render(map, routeLayer, routePositions, {
        timestamp: opts.timestamp || Date.now(),
        multiPath: true,
        hopsHiddenCount: hidden.hopsHiddenCount,
        totalObservers: totalObservers,
        edgeCounts: edgeCounts,
        packetHash: opts.packetHash || null,
        observationId: opts.observationId || null,
        allPaths: paths,
        packetContext: opts.packetContext || null
      });
    }
  }
  window.drawPacketRouteMulti = drawPacketRouteMulti;
  // #673: the mc-hide-1byte-hops-changed listener re-issues single-observer
  // routes through window.drawPacketRoute; without this export a live toggle
  // never redrew them.
  window.drawPacketRoute = drawPacketRoute;

  // #1418/#1419: deep-link loader. Reads URL params
  //   #/map?packet=<hash>&obs=<observation_id>
  // fetches the packet+observations from /api/packets/<hash>, picks the
  // selected observation as canonical, and dispatches the same payload that
  // the packets-page 'View on map' button would have set in sessionStorage.
  // Without an obs param, the first observation is used.
  // #608: extracted out of loadRouteFromDeepLink so the real production
  // slicing is what a unit test exercises (window.__meshcoreMapInternals),
  // not a hand-copied replica. #594: rawPayloadOffset (app.js) reads path_len
  // behind the transport codes and rejects a path the firmware would not
  // accept, so a crafted path_len cannot slice random body bytes into the
  // srcHash/destHash UI fields.
  // RESPONSE=1, TXT_MSG=2, ANON_REQ=7, PATH=8 — all carry hashes after the path.
  const TYPES_WITH_DST_SRC = [1, 2, 7, 8];
  function extractSrcDstFromRawHex(hex, payloadType) {
    if (!hex || TYPES_WITH_DST_SRC.indexOf(payloadType) < 0) return { src: null, dst: null };
    try {
      const payOff = rawPayloadOffset(hex);
      if (payOff == null) return { src: null, dst: null };
      const destOff = payOff * 2;
      if (hex.length < destOff + 2) return { src: null, dst: null };
      const dst = hex.slice(destOff, destOff + 2).toUpperCase();
      // ANON_REQ has no srcHash
      let src = null;
      if (payloadType !== 7 && hex.length >= destOff + 4) {
        src = hex.slice(destOff + 2, destOff + 4).toUpperCase();
      }
      return { src, dst };
    } catch (_) {
      return { src: null, dst: null };
    }
  }
  function extractChannelHashFromRawHex(hex, payloadType) {
    if (!hex || payloadType !== 5) return null;
    try {
      const payOff = rawPayloadOffset(hex);
      if (payOff == null) return null;
      const chOff = payOff * 2;
      if (hex.length < chOff + 2) return null;
      return hex.slice(chOff, chOff + 2).toUpperCase();
    } catch (_) {
      return null;
    }
  }

  async function loadRouteFromDeepLink() {
    const alive = mapToken();
    try {
      const hash = location.hash || '';
      const qs = hash.split('?')[1];
      if (!qs) return;
      const params = new URLSearchParams(qs);
      const packetHash = params.get('packet');
      const obsId = params.get('obs');
      if (!packetHash) return;
      // Wait for nodes to load (drawPacketRoute / Multi rely on `nodes` array
      // for the local-fallback resolver).
      if (!nodes || !nodes.length) {
        await new Promise(r => setTimeout(r, 600));
      }
      const resp = await fetch('/api/packets/' + encodeURIComponent(packetHash));
      if (!resp.ok) {
        console.warn('[deep-link] /api/packets/' + packetHash + ' returned ' + resp.status);
        return;
      }
      const data = await resp.json();
      if (!alive()) return; // #123
      const pkt = data.packet || data;
      const observations = data.observations || pkt.observations || [];
      if (!observations.length) return;
      // Pick the user-chosen observation by id, fall back to first
      let chosen = null;
      if (obsId) chosen = observations.find(o => String(o.id) === String(obsId));
      if (!chosen) chosen = observations[0];
      // Parse decoded for src/dst.
      // Try observation first, fall back to packet-level decoded_json (GRP_TXT
      // / TRACE packets often have channel + content at the packet level, not
      // per-observation).
      let decoded = {};
      try {
        const obsDec = JSON.parse(chosen.decoded_json || '{}');
        const pktDec = JSON.parse(pkt.decoded_json || '{}');
        decoded = Object.keys(obsDec).length ? obsDec : pktDec;
        // If observation has some fields but missing channel/text, merge from packet.
        if (decoded === obsDec && pktDec.channel) {
          decoded = Object.assign({}, pktDec, obsDec);
        }
      } catch (_) {}
      const origin = {};
      if (decoded.pubKey) origin.pubkey = decoded.pubKey;
      else if (decoded.srcHash) origin.pubkey = decoded.srcHash;
      if (decoded.adName || decoded.name) origin.name = decoded.adName || decoded.name;
      const destination = decoded.destHash ? { pubkey: decoded.destHash } : null;
      // #598 — infer the chosen observation's hops as ONE path, anchored on
      // the observer that heard it: the same shared helper the packet detail
      // pane uses (inferObservationPath), with the observation's own
      // resolved_path as a hint. So the map and the detail pane name the same
      // node at every position, and a hop no listed node fits stays an
      // `unlisted` placeholder instead of the nearest node sharing its prefix.
      // Without the resolver the raw prefixes go to the renderers' own lookup.
      let rawHops = [];
      try { rawHops = JSON.parse(chosen.path_json || '[]'); } catch (_) {}
      let inferredHops = null;
      if (rawHops.length && window.HopResolver && window.inferObservationPath) {
        try {
          // #598 r2 F5 — the FULL catalogue, through the shared helper. `nodes`
          // here is the map's own filtered list (lastHeard + area), and
          // indexing that would have left a packets page visited afterwards
          // inferring hops from a narrower catalogue than a cold visit.
          await window.ensureHopCatalogue();
          if (!alive()) return; // #123
          // The neighbour graph is evidence, not a prerequisite. A fresh map
          // page waits for it so its route matches a detail pane opened later;
          // arriving from a packet detail it is already loaded.
          await window.ensureHopAffinity();
          if (!alive()) return; // #123
          const obsKey = String(chosen.observer_id || '').toLowerCase();
          const ob = (observers || []).find(o => String(o.id).toLowerCase() === obsKey) ||
            window.hopObservers().find(o => String(o.id).toLowerCase() === obsKey) ||
            (nodes || []).find(n => (n.public_key || '').toLowerCase() === obsKey);
          const obsPos = ob && ob.lat != null && ob.lon != null ? { lat: ob.lat, lon: ob.lon } : null;
          // #598 r2 F5 — the same sender resolution the detail pane does, not
          // decoded.lat alone: a GRP_TXT or TXT_MSG carries no GPS, so the two
          // views anchored hop 0 differently.
          const originPos = await window.senderPosition(decoded);
          if (!alive()) return; // #123
          inferredHops = inferObservationPath(chosen, obsPos, originPos);
        } catch (e) {
          console.warn('[deep-link] path inference failed', e);
        }
      }
      const chosenPath = inferredHops ? rawHops.map((h, i) => inferredHops[i].pubkey || h) : rawHops;
      // All observation paths for multi-path stroke weighting
      const allPaths = observations.map(o => {
        let p = [];
        try { p = JSON.parse(o.path_json || '[]'); } catch (_) {}
        return { path: p, observer: o.observer_name, observer_id: o.observer_id, snr: o.snr, rssi: o.rssi };
      }).filter(p => p.path && p.path.length > 0);
      // #1418 Phase Y: derive packet context for the sidebar fact-list.
      // type comes from decoded.type or pkt.payload_type. Resolve src/dst
      // names from the nodes table when possible.
      function resolveNameByHash(h) {
        if (!h || !nodes || !nodes.length) return null;
        const hL = String(h).toLowerCase();
        const m = nodes.find(n => n.public_key.toLowerCase().startsWith(hL));
        return m ? m.name : null;
      }
      // Map payload_type byte → string. Source: cmd/ingestor/decoder.go.
      // 0=REQ, 1=RESPONSE, 2=TXT_MSG, 3=ACK, 4=ADVERT, 5=GRP_TXT,
      // 6=GRP_DATA, 7=ANON_REQ, 8=PATH, 9=TRACE, 10=MULTIPART,
      // 11=CONTROL, 12=RAW_CUSTOM.
      const PAYLOAD_TYPE_MAP = {
        0: 'REQ', 1: 'RESPONSE', 2: 'TXT_MSG', 3: 'ACK', 4: 'ADVERT',
        5: 'GRP_TXT', 6: 'GRP_DATA', 7: 'ANON_REQ', 8: 'PATH',
        9: 'TRACE', 10: 'MULTIPART', 11: 'CONTROL', 12: 'RAW_CUSTOM'
      };
      const inferredType = decoded.type || PAYLOAD_TYPE_MAP[pkt.payload_type] || 'OTHER';
      // Try to peek at raw_hex bytes to extract src/destHash when decoded is empty.
      // TXT_MSG/REQ/RESPONSE/ANON_REQ all have the same wire layout:
      //   header, [4 transport-code bytes on routes 0/3], path_len, path bytes,
      //   then destHash + srcHash + encrypted body.
      // ANON_REQ doesn't have a srcHash byte (sender is anonymous), only destHash.
      let inferredSrc = decoded.srcHash || null;
      let inferredDst = decoded.destHash || null;
      if ((!inferredSrc || !inferredDst) && chosen.raw_hex) {
        const r = extractSrcDstFromRawHex(chosen.raw_hex, pkt.payload_type);
        inferredDst = inferredDst || r.dst;
        inferredSrc = inferredSrc || r.src;
      }
      // GRP_TXT: channel_hash byte sits right after path bytes in raw_hex.
      // Layout: header, [transport codes], path_len, path bytes, channel_hash, encrypted body.
      let inferredChannelHash = decoded.channelHashHex || null;
      if (!inferredChannelHash && chosen.raw_hex) {
        inferredChannelHash = extractChannelHashFromRawHex(chosen.raw_hex, pkt.payload_type);
      }
      const pktCtx = {
        type: inferredType,
        decoded: Object.assign({}, decoded, { srcHash: inferredSrc, destHash: inferredDst, channelHashHex: inferredChannelHash || decoded.channelHashHex }),
        payloadType: pkt.payload_type || null,
        srcResolvedName: inferredSrc ? resolveNameByHash(inferredSrc) : null,
        destResolvedName: inferredDst ? resolveNameByHash(inferredDst) : null,
        observedHops: chosenPath.length,
        observationCount: observations.length,
        // #674: the route view's Mark-mode badge reads the hash size from the
        // chosen observation's own header byte.
        pathHashSize: window.MC_packetHashSize ? window.MC_packetHashSize(chosen.raw_hex || pkt.raw_hex) : 0
      };
      // GRP_TXT: try to resolve the channel name from /api/channels.
      if (inferredType === 'GRP_TXT' && inferredChannelHash) {
        try {
          const chResp = await fetch('/api/channels?includeEncrypted=true');
          if (chResp.ok) {
            const chData = await chResp.json();
            const chList = chData.channels || [];
            const wantUp = inferredChannelHash.toUpperCase();
            // Match by:
            //   1) hash field starts with target (full hex hash)
            //   2) hash == "enc_<HEX>" (no-key fallback channels)
            //   3) name contains "0x<HEX>" (encrypted placeholder)
            //   4) for keyed channels: compute SHA256(name)[0] === target byte
            //      (browser SubtleCrypto — async)
            let match = chList.find(c => {
              const ch = String(c.hash || '').toUpperCase();
              const nm = String(c.name || '').toUpperCase();
              return ch.startsWith(wantUp) ||
                     ch === 'ENC_' + wantUp ||
                     nm.includes('0X' + wantUp);
            });
            // If not matched and we have SubtleCrypto, try SHA256 lookup
            if (!match && window.crypto && window.crypto.subtle) {
              for (const c of chList) {
                if (c.encrypted) continue; // skip the enc_ placeholders
                const name = c.name || '';
                if (!name) continue;
                try {
                  const buf = new TextEncoder().encode(name);
                  const hashBuf = await window.crypto.subtle.digest('SHA-256', buf);
                  const arr = new Uint8Array(hashBuf);
                  const byteHex = arr[0].toString(16).padStart(2, '0').toUpperCase();
                  if (byteHex === wantUp) { match = c; break; }
                } catch (_) {}
              }
            }
            if (match) {
              const isEnc = !!match.encrypted || /^enc_/i.test(match.hash || '');
              pktCtx.channelName = isEnc ? ('Encrypted (0x' + inferredChannelHash + ')') : (match.name || '#' + inferredChannelHash);
              pktCtx.channelEncrypted = isEnc;
              if (match.lastMessage && match.lastMessage !== 'Encrypted — click to decrypt') {
                pktCtx.channelLastMessage = match.lastMessage;
              }
            }
          }
        } catch (_) {}
        if (!pktCtx.channelName) {
          pktCtx.channelName = 'channel 0x' + inferredChannelHash;
        }
        // Fetch decrypted text for this specific packet (only if not encrypted-only)
        if (!pktCtx.channelEncrypted) {
          try {
            const cleanName = (pktCtx.channelName || '').replace(/^#/, '');
            const msgResp = await fetch('/api/channels/' + encodeURIComponent(cleanName) + '/messages?limit=10');
            if (msgResp.ok) {
              const msgs = await msgResp.json();
              const m = (msgs.messages || []).find(mm => mm.packet_hash === packetHash || mm.hash === packetHash);
              if (m && (m.text || m.plainText)) pktCtx.decryptedText = m.text || m.plainText;
            }
          } catch (_) {}
        }
      }
      if (!alive()) return; // #123: left during the channel lookups
      if (allPaths.length === 0) {
        // Polish review (doshi #1423): operator clicked a ?packet=<hash> URL
        // but every observation had an empty path. Previously this bailed
        // silently (map stayed where it was, no message). Surface a console
        // breadcrumb + a brief toast so the operator knows why nothing
        // rendered.
        console.warn('[deep-link] packet ' + packetHash + ' has no observed route data (all observations had empty path)');
        try {
          var toast = document.createElement('div');
          toast.className = 'mc-rt-toast';
          toast.setAttribute('role', 'status');
          toast.setAttribute('aria-live', 'polite');
          toast.style.cssText = 'position:fixed;top:80px;left:50%;transform:translateX(-50%);' +
            'background:var(--mc-bg-secondary,#1a1a1a);color:var(--mc-text-primary,#e5e5e5);' +
            'padding:10px 16px;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,0.4);' +
            'z-index:10000;font:13px/1.4 system-ui,sans-serif;max-width:80vw;text-align:center;';
          toast.textContent = 'Packet has no observed route data.';
          document.body.appendChild(toast);
          setTimeout(function () { try { toast.remove(); } catch (_) {} }, 4000);
        } catch (e) { console.warn('[deep-link] toast failed:', e); }
        return;
      }
      if (allPaths.length === 1) {
        drawPacketRoute(chosenPath, origin, { destination: destination, packetHash: packetHash, observationId: obsId, packetContext: pktCtx, inferredHops: inferredHops });
      } else {
        drawPacketRouteMulti(allPaths, origin, {
          packetHash: packetHash,
          observationId: obsId,
          canonicalPath: chosenPath,
          inferredHops: inferredHops,
          destination: destination,
          packetContext: pktCtx
        });
      }
    } catch (e) {
      console.warn('[deep-link] route load failed', e);
    }
  }

  // Deep link for #/map?estimatedNodes=1 -- fetches the current
  // network-wide estimated-position list fresh from the same endpoint
  // the Areas tab uses (/api/analytics/areas) and draws it, rather than
  // relying on a sessionStorage snapshot from whenever the link was
  // clicked. Since this list isn't per-user/per-request state (it's the
  // deployment's current estimate), the URL alone is enough to
  // reproduce the view -- share/bookmark/reload all just work.
  async function loadEstimatedNodesFromDeepLink() {
    const alive = mapToken();
    try {
      if (window.MeshConfigReady) await window.MeshConfigReady;
      if (!alive()) return;
      if (window.EstimatedPositions?.enabled() === false) {
        showEstimatedPositionsDisabled();
        return;
      }
      const resp = await fetch('/api/analytics/areas');
      if (!alive()) return; // #123
      if (!resp.ok) {
        console.warn('[deep-link] /api/analytics/areas returned ' + resp.status);
        return;
      }
      const data = await resp.json();
      if (!alive()) return;
      if (window.EstimatedPositions?.enabled(data) === false) {
        showEstimatedPositionsDisabled();
        return;
      }
      const points = (data && Array.isArray(data.estimatedNodes)) ? data.estimatedNodes : [];
      drawEstimatedNodes(points);
    } catch (e) {
      console.warn('[deep-link] estimated-nodes load failed', e);
    }
  }

  // Keep the ordinary, reported-GPS markers visible for a disabled deep link.
  // This is not the empty-estimates state, and must not replace the base map.
  function showEstimatedPositionsDisabled() {
    const container = map.getContainer();
    let label = container.querySelector('.mc-estimated-nodes-label');
    if (!label) {
      label = document.createElement('div');
      label.className = 'mc-estimated-nodes-label';
      label.style.cssText = 'position:absolute;top:10px;left:50px;right:10px;z-index:1000;background:var(--input-bg);color:var(--text);padding:4px 10px;border-radius:4px;font-size:12px';
      container.appendChild(label);
    }
    label.textContent = window.EstimatedPositions.disabledText('feature');
  }

  // #123: every call is a new request generation; only the newest request
  // of the current mount renders. A superseded call resolves when the newest
  // one does, so callers chaining on loadNodes() still see loaded nodes.
  function loadNodes() {
    const p = loadNodesRequest(++nodesLoadGeneration, mapToken());
    nodesLoadPromise = p;
    return p;
  }

  // The boundary colour, from the theme ('' leaves Leaflet's default).
  function boundaryColor() {
    return getComputedStyle(document.documentElement).getPropertyValue('--geo-filter-color').trim();
  }

  // On a phone (the width the panel starts collapsed at) the controls panel
  // covers the map.
  function isPhoneControls() { return window.innerWidth <= 640; }

  function setControlsCollapsed(v) {
    const panel = document.getElementById('mapControls');
    const toggle = document.getElementById('mapControlsToggle');
    controlsCollapsed = !!v;
    if (panel) panel.classList.toggle('collapsed', controlsCollapsed);
    if (toggle) toggle.setAttribute('aria-expanded', String(!controlsCollapsed));
  }

  // The one selected boundary (#740 plan §4.6): the Area outline if an Area
  // is set (unless the link names a Danish area: dagiLinkSlot), otherwise
  // the DAGI one (polygonQuery() is '' for none or an
  // unchecked code), shown or hidden by the one checkbox. fit: a user's
  // DAGI pick or a link's area (dagiLinkFit), and only when the DAGI outline
  // is the one drawn.
  function refreshBoundary(fit) {
    if (!map) return;
    const on = localStorage.getItem(BOUNDARY_KEY) !== 'false';
    const drawable = DagiOutline.applyBoundary({
      map, areaLayer: selectedAreaLayer, areaPending: areaBoundaryPending, outline: dagiOutline,
      dagiQuery: dagiOutline && window.DagiFilter ? DagiFilter.polygonQuery() : '', on, fit, linkArea: dagiLinkSlot,
    });
    const label = document.getElementById('mcSelectedAreaLabel');
    const checkbox = document.getElementById('mcSelectedArea');
    if (label) label.style.display = drawable ? '' : 'none';
    if (checkbox) checkbox.checked = on;
  }

  // A DAGI outline on this map (#740 M3b): the selected area's, or a
  // Position link's shown area (#1221).
  function createDagiOutline(className) {
    return DagiOutline.create({
      L, map, className,
      fetchJson: function (q) {
        return fetch('/api/config/dagi/polygons?' + q)
          .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); });
      },
      decode: DagiFilter.decodeRings,
      color: boundaryColor,
      escape: safeEsc,
    });
  }

  // #1221 F5: draws the postnummer a Position link names (?showpostnr=) in
  // its own outline and resolves to its bounds once loaded; null for none,
  // an unknown code or DAGI off. The DAGI selection, its storage and the
  // node scope are left alone.
  async function showLinkArea(code) {
    if (!code || !window.DagiFilter || !window.DagiOutline) return null;
    const mine = map;
    try {
      // A page left (or left and re-entered) meanwhile draws nothing.
      if (!(await DagiFilter.enabled()) || !mine || map !== mine) return null;
      const q = DagiFilter.polygonQueryFor({ param: 'postnr', code: String(code) });
      if (!q) return null;
      if (!linkOutline) linkOutline = createDagiOutline('dagi-outline dagi-outline-link');
      linkOutline.show(q, { fit: false });
      return await linkOutline.bounds();
    } catch (_) { return null; }
  }

  // findMarker(key): the marker drawn for key (a node public key or an
  // observer id, any case), on the plain layer or in a cluster; null when
  // there is none.
  function findMarker(key) {
    const want = String(key || '').toLowerCase();
    let found = null;
    const findIn = function (layer) {
      if (found || !layer || !layer.eachLayer) return;
      layer.eachLayer(m => {
        if (!found && m._nodeKey && String(m._nodeKey).toLowerCase() === want) found = m;
      });
    };
    findIn(markerLayer);
    findIn(clusterGroup);
    return found;
  }

  // openMarkerPopup(key) opens the popup of findMarker(key); false when
  // there is none.
  function openMarkerPopup(key) {
    const m = findMarker(key);
    if (!m || !m.openPopup) return false;
    m.openPopup();
    return true;
  }

  // #1221: the record of the linked observer with a position: from the map's
  // own (scoped) list, else from the unscoped list (one cached request), as
  // the scope or the area filter may have left it out. null without one.
  async function findLinkObserver(id, list) {
    const want = String(id).toLowerCase();
    const pick = arr => (arr || []).find(o => o && o.id != null && String(o.id).toLowerCase() === want && o.lat && o.lon) || null;
    let hit = pick(list);
    if (hit) return hit;
    // #2038: undefined when this request failed too (null: not there).
    try { hit = pick((await api('/observers', { ttl: CLIENT_TTL.observers })).observers); } catch { return undefined; }
    return hit;
  }

  function markLinkTarget(e) {
    const el = e.target.getElement && e.target.getElement();
    if (el) el.classList.add('map-link-target');
  }

  function isLinkObserverKey(key) {
    return !!(linkObserver && key != null && String(key).toLowerCase() === String(linkObserver.id).toLowerCase());
  }

  // #1221: fit the link's area (its outline's bounds, once loaded) and the
  // observer, or centre on the observer alone, then open its popup.
  async function focusLinkObserver(obs, current) {
    const at = L.latLng(obs.lat, obs.lon);
    const area = linkAreaBounds ? await linkAreaBounds : null;
    if (!current()) return;
    if (area) { fitLinkArea(obs, at, area); return; }
    map.setView(at, 14);
    mapTimeout(() => {
      if (!openMarkerPopup(obs.id)) console.warn('[map] Linked observer marker not found:', obs.id);
    }, 500);
  }

  // #1221: the link's popup names the observer (bold) and what it is
  // ("Observer · 8200 Aarhus N"); a tap on the marker opens its full popup.
  // Built as DOM, no HTML parsed.
  function linkPopupContent(obs) {
    const box = document.createElement('div');
    box.className = 'map-popup map-link-popup-body';
    const name = document.createElement('strong');
    name.textContent = obs.name || obs.id || 'Unknown';
    const what = document.createElement('div');
    what.className = 'text-muted';
    const pn = obs.postnummer && typeof obs.postnummer === 'object' && obs.postnummer.code
      ? ' · ' + obs.postnummer.code + (obs.postnummer.name ? ' ' + obs.postnummer.name : '') : '';
    what.textContent = 'Observer' + pn;
    box.appendChild(name);
    box.appendChild(what);
    return box;
  }

  // #1221 F2: the area and the observer in view, and the observer's popup
  // beside the area, not over it. The popup is measured first; the fit
  // keeps a band that tall free above the area (paddingTopLeft), and the
  // popup opens in that band above the observer (inside the map sideways),
  // with no autopan, a dashed leader down to the marker. A tap on the
  // marker opens the marker's own popup, which closes this one and its
  // leader.
  function fitLinkArea(obs, at, area) {
    const popup = L.popup({ autoPan: false, maxWidth: 280, className: 'map-link-popup' })
      .setLatLng(at).setContent(linkPopupContent(obs)).openOn(map);
    const el = popup.getElement();
    const h = (el ? el.offsetHeight : 160) + 20; // + the tip below the box
    const w = el ? el.offsetWidth : 280;
    const pad = 24;
    const bounds = L.latLngBounds(area).extend(at);
    map.fitBounds(bounds, { paddingTopLeft: [pad, h + pad + 8], paddingBottomRight: [pad, pad], maxZoom: 14, animate: false });
    const size = map.getSize();
    const top = map.latLngToContainerPoint(L.latLng(bounds.getNorth(), obs.lon)).y;
    const mx = map.latLngToContainerPoint(at).x;
    const x = Math.min(Math.max(mx, w / 2 + 8), Math.max(w / 2 + 8, size.x - w / 2 - 8));
    const anchor = map.containerPointToLatLng(L.point(x, top - 8));
    popup.setLatLng(anchor);
    const leader = L.polyline([anchor, at], { weight: 2, dashArray: '4 4', interactive: false, className: 'map-link-leader' }).addTo(map);
    popup.on('remove', () => { if (map) map.removeLayer(leader); });
  }

  // #2038: a failed /api/nodes or /api/observers says so (the map stays, the
  // notice sits over it), naming what failed, and offers "Try again", which
  // drops the cached answers and loads again. Drawn only while this mount's
  // map is open.
  function loadFailedHost() { return document.getElementById('mapLoadFailed'); }
  function showLoadFailed(text) {
    const wrap = document.getElementById('map-wrap');
    if (!wrap || !map) return;
    let host = loadFailedHost();
    if (!host) {
      host = document.createElement('div');
      host.id = 'mapLoadFailed';
      host.className = 'map-load-failed';
      wrap.appendChild(host);
    }
    window.RetryNotice.show(host, text, function () {
      invalidateApiCache('/nodes');
      invalidateApiCache('/observers');
      loadNodes();
    });
  }
  function hideLoadFailed() {
    const host = loadFailedHost();
    if (!host) return;
    if (window.RetryNotice && window.RetryNotice.took(host) && map) {
      const c = map.getContainer(); c.tabIndex = -1; c.focus({ preventScroll: true });
    }
    host.remove();
  }

  async function loadNodesRequest(req, alive) {
    const current = () => alive() && req === nodesLoadGeneration && !!map;
    const stale = () => (alive() ? nodesLoadPromise : undefined);
    if (!map) return;
    try {
      // Load regions from config + observed IATAs
      let regions = REGION_NAMES;
      try { regions = await api('/config/regions', { ttl: 3600 }); } catch {}
      if (!current()) return stale();
      REGION_NAMES = regions;

      const aqs = AreaFilter.areaQueryString();
      // #740 M3b: a DAGI code is sent only once /api/config/dagi has checked it.
      if (window.DagiFilter) {
        await DagiFilter.ready();
        if (!current()) return stale();
      }
      const dqs = window.DagiFilter ? DagiFilter.queryString() : '';
      // #1217: the node list and the observers take the same scope; the
      // server keeps an observer when its own node is in it.
      const scopeQs = aqs + dqs;
      // Paginate past the server's per-request node cap (listLimits.nodesMax)
      // so actively-relaying repeaters that last advertised hours ago still
      // appear instead of being truncated by the top-N window. See fetchAllNodes.
      const data = await fetchAllNodes(`&lastHeard=${filters.lastHeard}${scopeQs}`, { ttl: CLIENT_TTL.nodeList });
      if (!current()) return stale();

      // Load observers for jump buttons + map markers (scoped, #1217).
      // #2038: a failed observer list does not hide the nodes that came in.
      let observersFailed = false;
      const obsData = await api('/observers' + (scopeQs ? '?' + scopeQs.slice(1) : ''), { ttl: CLIENT_TTL.observers })
        .catch((e) => { console.error('Map observers load error:', e); observersFailed = true; return null; });
      if (!current()) return stale();
      nodes = data.nodes || [];
      observers = (obsData && obsData.observers) || [];
      const linkWaited = linkObserver === undefined; // kept by an earlier failure (#2038)
      if (linkObserverId && !linkObserver) {
        linkObserver = await findLinkObserver(linkObserverId, observers);
        if (!current()) return stale();
      }

      buildRoleChecks(data.counts || {});
      buildJumpButtons();
      buildScopeOptions();
      buildRelayedScopeOptions();
      buildConfiguredScopeOptions();

      renderMarkers();
      if (observersFailed) showLoadFailed('The observers on the map could not be loaded.');
      else hideLoadFailed();

      // Keep the Important Links overlay in sync on a full node reload:
      // re-fetch the neighbor-graph edges (not just re-render the stale
      // cache) so the overlay tracks the current graph + scores. If a
      // previous loadTopRoutes() is still in flight, this new call's
      // generation guard (see loadTopRoutes) ensures whichever one resolves
      // is always the current one, not necessarily the one that started
      // last.
      if (topRoutesEdges && document.getElementById('mcTopRoutes')?.checked) loadTopRoutes();

      // Restore heatmap if previously enabled
      if (localStorage.getItem('meshcore-map-heatmap') === 'true') {
        toggleHeatmap(true);
      }

      // If navigated with ?node=PUBKEY, center on and highlight that node
      if (targetNodeKey) {
        const targetNode = nodes.find(n => n.public_key === targetNodeKey);
        // #1197 M3: an approximate observer too; its popup draws its lines.
        const target = targetNode && targetNode.lat && targetNode.lon
          ? { id: targetNode.public_key, lat: targetNode.lat, lon: targetNode.lon }
          : (window.ObserverApproxOverlay ? window.ObserverApproxOverlay.deepLinkTarget(targetNodeKey, observers) : null);
        if (target) {
          // #979: once. A later reload (every ADVERT batch) would move the
          // view back and take over the popup the user has opened since.
          const targetKey = target.id;
          targetNodeKey = null;
          map.setView([target.lat, target.lon], 14);
          // Delay popup open slightly — Leaflet needs the map to settle after setView
          mapTimeout(() => {
            if (!openMarkerPopup(targetKey)) console.warn('[map] Target node marker not found:', targetKey);
          }, 500);
        }
      }

      // #1221: ?observer=<id>, once: the link's area and the observer in view,
      // its popup open. #2038: while both observer requests failed the link
      // waits for Try again, but only while nobody has moved the map; the
      // first real answer ends it, and a visitor who moved meanwhile keeps
      // the map where they put it.
      if (linkObserverId && !(observersFailed && linkObserver === undefined && !userHasMoved)) {
        linkObserverId = null;
        if (linkObserver && !(linkWaited && userHasMoved)) focusLinkObserver(linkObserver, current);
        else if (!linkObserver) console.warn('[map] Linked observer has no position on the map');
      }

      // Check for pending path inspector route (cross-page navigation from Path Inspector).
      if (window._pendingPathInspectorRoute) {
        var pending = window._pendingPathInspectorRoute;
        delete window._pendingPathInspectorRoute;
        if (pending.path && pending.path.length > 0) {
          if (window.routeLayer) window.routeLayer.clearLayers();
          // Pass full path as hopKeys; null origin (origin is already the first
          // hop). slice(1) + path[0] string was wrong — drawPacketRoute expects
          // origin to be an OBJECT with pubkey/lat/lon, and stripping the head
          // hid the originating node from the route polyline.
          drawPacketRoute(pending.path, null);
        }
      }

      // Wire up map side pane (Path Inspector embedded - spec §2.7).
      initMapSidePane();

      // Don't fitBounds on initial load — respect the Bay Area default or saved view
      // Only fitBounds on subsequent data refreshes if user hasn't manually panned
    } catch (e) {
      if (!current()) return stale();
      console.error('Map load error:', e);
      showLoadFailed('The nodes on the map could not be loaded.');
    } finally {
      // Always signal data-loaded — even on error — so E2E tests can proceed.
      // Otherwise an api() failure leaves the test waiting forever. Only the
      // current request signals it (#123).
      var mapContainer = document.getElementById('leaflet-map');
      if (mapContainer && current()) mapContainer.setAttribute('data-loaded', 'true');
    }
  }

  // #1033 — a legend icon is the marker's own shape (roles.js ROLE_SHAPES,
  // drawn by makeRoleMarkerSVG in the role's live colour), so the legend
  // can never describe a shape the map does not draw.
  const LEGEND_ICON_PX = 14;
  function roleLegendIcon(role) {
    return window.makeRoleMarkerSVG(role, null, LEGEND_ICON_PX);
  }

  // #1033 — the legend's "Antenna sites" row: the sites' own symbol and
  // zoom gate, shown only while the sites overlay is on. Fed by the masts
  // layer's `mcmastssites` map event, and read once after the controls are
  // built. Constant markup plus text nodes; no server text.
  function renderMastsLegend(on, minZoom) {
    const el = document.getElementById('mcLegendMasts');
    if (!el) return;
    el.hidden = !on;
    if (!on || !window.MastsLayer) return;
    const hint = 'zoom ' + minZoom + '+';
    if (el.dataset.hint === hint) return;
    el.dataset.hint = hint;
    el.textContent = '';
    const icon = document.createElement('span');
    icon.className = 'mc-legend-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = window.MastsLayer.glyphSVG(LEGEND_ICON_PX);
    const muted = document.createElement('span');
    muted.className = 'mc-legend-hint';
    muted.textContent = '(' + hint + ')';
    el.append(icon, ' Antenna sites ', muted);
  }
  function syncMastsLegend() {
    const layer = map && map._mcMastsSitesLayer;
    const on = !!(layer && map.hasLayer(layer));
    const cfg = window.MC_getMastsConfig ? window.MC_getMastsConfig() : null;
    renderMastsLegend(on, window.MastsLayer ? window.MastsLayer.settings(cfg).minZoom : 13);
  }

  function buildRoleChecks(counts) {
    const el = document.getElementById('mcRoleChecks');
    if (!el) return;
    el.innerHTML = '';
    const nodePubkeys = new Set(nodes.map(n => (n.public_key || '').toLowerCase()));
    const obsCount = observers.filter(o => o.lat && o.lon && !(o.id && nodePubkeys.has(o.id.toLowerCase()))).length;
    const roles = ['repeater', 'companion', 'room', 'sensor', 'observer'];

    // Count active/stale per role from loaded nodes
    const roleCounts = {};
    for (const role of roles) {
      roleCounts[role] = { active: 0, stale: 0 };
    }
    for (const n of nodes) {
      const role = (n.role || 'companion').toLowerCase();
      if (!roleCounts[role]) roleCounts[role] = { active: 0, stale: 0 };
      const status = getNodeStatus(n);
      roleCounts[role][status]++;
    }

    for (const role of roles) {
      const cbId = 'mcRole_' + role;
      const lbl = document.createElement('label');
      lbl.setAttribute('for', cbId);
      const shape = roleLegendIcon(role);
      let countStr;
      if (role === 'observer') {
        countStr = `(${obsCount})`;
      } else {
        const rc = roleCounts[role] || { active: 0, stale: 0 };
        const isInfra = role === 'repeater' || role === 'room';
        const thresh = isInfra ? '72h' : '24h';
        const activeTip = 'Active \u2014 heard within the last ' + thresh;
        const staleTip = 'Stale \u2014 not heard for over ' + thresh;
        countStr = `(<span title="${activeTip}">${rc.active} active</span>, <span title="${staleTip}">${rc.stale} stale</span>)`;
      }
      lbl.innerHTML = `<input type="checkbox" id="${cbId}" data-role="${role}" ${filters[role] ? 'checked' : ''}> <span class="mc-legend-icon" aria-hidden="true">${shape}</span> ${ROLE_LABELS[role]} <span style="color:var(--text-muted)">${countStr}</span>`;
      lbl.querySelector('input').addEventListener('change', e => {
        filters[e.target.dataset.role] = e.target.checked;
        renderMarkers();
        if (timeMachine) timeMachine.refilter();
      });
      el.appendChild(lbl);
    }
  }

  // Pure predicate for the Byte Size filter — shared by renderMarkers and
  // the Important Links overlay (renderTopRoutes) so the two never drift.
  // Applies only to the repeater role (byteSize is a repeater-only concept);
  // every other role always passes. An unknown hash size is bucketed with
  // 1-byte, as before #807: the label shows its 1-byte prefix (marked as
  // unknown), and this filter selects, it does not claim a size.
  function nodePassesByteSizeFilter(node, byteSize) {
    if (byteSize === 'all') return true;
    if ((node.role || 'companion') !== 'repeater') return true;
    const hs = getKnownHashSize(node) || 1;
    return String(hs) === byteSize;
  }

  // Pure predicate so tests can exercise the matching rule without a DOM.
  // scopeValue is filters.scope: 'all' (no filtering), '__none__' (nodes
  // with no default_scope), or an exact scope string.
  function nodePassesScopeFilter(node, scopeValue) {
    if (scopeValue === 'all') return true;
    if (scopeValue === '__none__') return !node.default_scope;
    return (node.default_scope || '') === scopeValue;
  }

  function buildScopeOptions() {
    const el = document.getElementById('mcScopeFilter');
    if (!el) return;
    const scopeSet = new Set();
    let hasNoScope = false;
    for (const n of nodes) {
      if (n.default_scope) scopeSet.add(n.default_scope);
      else hasNoScope = true;
    }
    const scopes = Array.from(scopeSet).sort((a, b) => a.localeCompare(b));
    let html = '<option value="all">All scopes</option>';
    for (const s of scopes) {
      html += '<option value="' + escapeHtml(s) + '">' + escapeHtml(s) + '</option>';
    }
    if (hasNoScope) html += '<option value="__none__">No scope</option>';
    el.innerHTML = html;
    // Rebuilt every load — the previously selected scope may no longer be
    // present in the current node set (e.g. Last Heard window narrowed).
    // Fall back to "all" rather than silently desyncing filters.scope from
    // what the <select> actually shows.
    const validValues = new Set(['all'].concat(scopes, hasNoScope ? ['__none__'] : []));
    if (!validValues.has(filters.scope)) {
      filters.scope = 'all';
      localStorage.setItem('meshcore-map-scope-filter', 'all');
    }
    el.value = filters.scope;
  }

  // Pure predicate for the "Relayed Scope" filter — matches against
  // transported_scopes_recent (array membership, #899/#1751 relay-parity
  // follow-up), NOT default_scope. A node can relay a scope it doesn't own
  // itself. scopeValue is filters.relayedScope: 'all', '__none__' (no
  // recently-relayed scope at all — includes non-repeater roles, same
  // convention as nodePassesScopeFilter's '__none__'), or an exact scope.
  function nodePassesRelayedScopeFilter(node, scopeValue) {
    if (scopeValue === 'all') return true;
    const relayed = Array.isArray(node.transported_scopes_recent) ? node.transported_scopes_recent : [];
    if (scopeValue === '__none__') return relayed.length === 0;
    return relayed.indexOf(scopeValue) !== -1;
  }

  function buildRelayedScopeOptions() {
    const el = document.getElementById('mcRelayedScopeFilter');
    if (!el) return;
    const scopeSet = new Set();
    let hasNoRelayed = false;
    for (const n of nodes) {
      if (Array.isArray(n.transported_scopes_recent) && n.transported_scopes_recent.length > 0) {
        for (const s of n.transported_scopes_recent) scopeSet.add(s);
      } else {
        hasNoRelayed = true;
      }
    }
    const scopes = Array.from(scopeSet).sort((a, b) => a.localeCompare(b));
    let html = '<option value="all">All scopes</option>';
    for (const s of scopes) {
      html += '<option value="' + escapeHtml(s) + '">' + escapeHtml(s) + '</option>';
    }
    if (hasNoRelayed) html += '<option value="__none__">No relayed scope</option>';
    el.innerHTML = html;
    const validValues = new Set(['all'].concat(scopes, hasNoRelayed ? ['__none__'] : []));
    if (!validValues.has(filters.relayedScope)) {
      filters.relayedScope = 'all';
      localStorage.setItem('meshcore-map-relayed-scope-filter', 'all');
    }
    el.value = filters.relayedScope;
  }

  // configured_scope (#1865) is a comma-separated string, not an array --
  // "*" (MeshCore's "responds to any scope" wildcard) is kept as its own
  // literal list entry rather than special-cased, per the v1-simple
  // decision: selecting "*" matches only nodes literally configured with
  // "*", it does not make "*" match every other scope selection too.
  function splitConfiguredScope(raw) {
    if (!raw) return [];
    return raw.split(',').map(s => s.trim()).filter(s => s.length > 0);
  }

  // Pure predicate for the "Configured Scope" filter -- matches against
  // configured_scope (firmware-confirmed via the observer /neighbors report,
  // #1865), NOT default_scope or transported_scopes_recent. '__none__'
  // covers both "never observed" (field absent/null) and "observed with
  // zero scopes configured" (empty string) -- same single-bucket
  // simplification the other two filters already use.
  function nodePassesConfiguredScopeFilter(node, scopeValue) {
    if (scopeValue === 'all') return true;
    const configured = splitConfiguredScope(node.configured_scope);
    if (scopeValue === '__none__') return configured.length === 0;
    return configured.indexOf(scopeValue) !== -1;
  }

  function buildConfiguredScopeOptions() {
    const el = document.getElementById('mcConfiguredScopeFilter');
    if (!el) return;
    const scopeSet = new Set();
    let hasNoConfigured = false;
    for (const n of nodes) {
      const configured = splitConfiguredScope(n.configured_scope);
      if (configured.length > 0) {
        for (const s of configured) scopeSet.add(s);
      } else {
        hasNoConfigured = true;
      }
    }
    const scopes = Array.from(scopeSet).sort((a, b) => a.localeCompare(b));
    let html = '<option value="all">All scopes</option>';
    for (const s of scopes) {
      html += '<option value="' + escapeHtml(s) + '">' + escapeHtml(s) + '</option>';
    }
    if (hasNoConfigured) html += '<option value="__none__">No configured scope</option>';
    el.innerHTML = html;
    const validValues = new Set(['all'].concat(scopes, hasNoConfigured ? ['__none__'] : []));
    if (!validValues.has(filters.configuredScope)) {
      filters.configuredScope = 'all';
      localStorage.setItem('meshcore-map-configured-scope-filter', 'all');
    }
    el.value = filters.configuredScope;
  }

  let REGION_NAMES = {};

  function buildJumpButtons() {
    const el = document.getElementById('mcJumps');
    if (!el) return;
    // Collect unique regions from observers
    const regions = new Set();
    observers.forEach(o => { if (o.iata) regions.add(o.iata); });

    // Also extract regions from node locations if we have them
    el.innerHTML = '';
    if (regions.size === 0) {
      el.innerHTML = '<span style="color:var(--text-muted);font-size:12px;">No regions yet</span>';
      return;
    }
    for (const r of [...regions].sort()) {
      const btn = document.createElement('button');
      btn.className = 'mc-jump-btn';
      btn.textContent = r;
      btn.setAttribute('aria-label', `Jump to ${REGION_NAMES[r] || r}`);
      btn.addEventListener('click', () => jumpToRegion(r));
      el.appendChild(btn);
    }
  }

  function jumpToRegion(iata) {
    // Find observers in this region, then find nodes seen by those observers
    const regionObserverIds = new Set(observers.filter(o => o.iata === iata).map(o => o.id || o.observer_id));
    // Filter nodes that have location; prefer nodes associated with region observers
    let regionNodes = nodes.filter(n => n.lat && n.lon && n.observer_id && regionObserverIds.has(n.observer_id));
    // Fallback: if observers don't link to nodes, use observers' own locations
    if (regionNodes.length === 0) {
      const obsWithLoc = observers.filter(o => o.iata === iata && o.lat && o.lon);
      if (obsWithLoc.length > 0) {
        const bounds = L.latLngBounds(obsWithLoc.map(o => [o.lat, o.lon]));
        map.fitBounds(bounds.pad(0.5), { padding: [40, 40], maxZoom: 12 });
        return;
      }
      // Final fallback: fit all nodes
      regionNodes = nodes.filter(n => n.lat && n.lon);
    }
    if (regionNodes.length === 0) return;
    const bounds = L.latLngBounds(regionNodes.map(n => [n.lat, n.lon]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
  }

  var _renderingMarkers = false;
  var _clusterAdd = null;      // #979: the cluster group's chunked add in flight
  var _renderQueued = false;   // #979: renderMarkers was called during it
  var _lastDeconflictZoom = null;
  var _currentMarkerData = []; // stored marker data for zoom-only repositioning
  var _observerByPubkey = new Map(); // observer id (pubkey) → observer object, rebuilt on each render
  var _zoomResizeTimer = null;

  function deconflictLabels(markers, mapRef) {
    const placed = [];
    const PAD = 4;

    var overlaps = function(b) {
      for (var k = 0; k < placed.length; k++) {
        var p = placed[k];
        if (b.x < p.x + p.w + PAD && b.x + b.w + PAD > p.x &&
            b.y < p.y + p.h + PAD && b.y + b.h + PAD > p.y) return true;
      }
      return false;
    };

    // Spiral offsets — 6 rings, 8 directions, up to ~132px
    var offsets = [];
    for (var ring = 1; ring <= 6; ring++) {
      var dist = ring * 22;
      for (var angle = 0; angle < 360; angle += 45) {
        var rad = angle * Math.PI / 180;
        offsets.push([Math.round(Math.cos(rad) * dist), Math.round(Math.sin(rad) * dist)]);
      }
    }

    for (var i = 0; i < markers.length; i++) {
      var m = markers[i];
      var w = m.isLabel ? 38 : 20;
      var h = m.isLabel ? 24 : 20;
      var pt = mapRef.latLngToLayerPoint(m.latLng);
      var bestPt = pt;
      var box = { x: pt.x - w / 2, y: pt.y - h / 2, w: w, h: h };

      if (overlaps(box)) {
        for (var j = 0; j < offsets.length; j++) {
          var tryPt = L.point(pt.x + offsets[j][0], pt.y + offsets[j][1]);
          var tryBox = { x: tryPt.x - w / 2, y: tryPt.y - h / 2, w: w, h: h };
          if (!overlaps(tryBox)) {
            bestPt = tryPt;
            box = tryBox;
            break;
          }
        }
      }

      placed.push(box);
      m.adjustedLatLng = mapRef.layerPointToLatLng(bestPt);
      m.offset = Math.sqrt(Math.pow(bestPt.x - pt.x, 2) + Math.pow(bestPt.y - pt.y, 2));
    }
  }

  /**
   * Create, update, or remove the offset indicator (dashed line + dot at true GPS position)
   * for a deconflicted marker. Shared by _renderMarkersInner and _repositionMarkers.
   * @param {Object} m - marker data object with latLng, adjustedLatLng, offset, _leafletLine, _leafletDot
   * @param {L.LayerGroup} layer - layer group to add/remove indicators from
   */
  function _updateOffsetIndicator(m, layer) {
    var pos = m.adjustedLatLng || m.latLng;
    var redColor = getComputedStyle(document.documentElement).getPropertyValue('--status-red').trim() || '#ef4444';

    if (m.offset > 10) {
      // Line from true position to adjusted position
      if (m._leafletLine) {
        m._leafletLine.setLatLngs([m.latLng, pos]);
      } else {
        // #1038 M5: the class lets the time machine hide today's layout.
        m._leafletLine = L.polyline([m.latLng, pos], {
          color: redColor, weight: 2, dashArray: '6,4', opacity: 0.85, className: 'mc-offset-indicator'
        });
        layer.addLayer(m._leafletLine);
      }
      // Dot at true GPS position
      if (!m._leafletDot) {
        m._leafletDot = L.circleMarker(m.latLng, {
          radius: 3, fillColor: redColor, fillOpacity: 0.9, stroke: true, color: '#fff', weight: 1, className: 'mc-offset-indicator'
        });
        layer.addLayer(m._leafletDot);
      }
    } else {
      // No offset — remove indicator if it existed
      if (m._leafletLine) { layer.removeLayer(m._leafletLine); m._leafletLine = null; }
      if (m._leafletDot) { layer.removeLayer(m._leafletDot); m._leafletDot = null; }
    }
  }

  /**
   * Reposition existing markers by re-running deconfliction at the current zoom.
   * Avoids clearing and rebuilding all markers — eliminates flicker on zoom/resize.
   */
  function _repositionMarkers() {
    if (!map || _currentMarkerData.length === 0) return;
    // Markercluster handles its own re-layout on zoom/move — skip our deconfliction
    // dance when clustering is on.
    if (filters.clustering) return;
    map.invalidateSize({ animate: false });

    // Re-run deconfliction with current zoom pixel coordinates
    deconflictLabels(_currentMarkerData, map);

    for (var i = 0; i < _currentMarkerData.length; i++) {
      var m = _currentMarkerData[i];
      var pos = m.adjustedLatLng || m.latLng;

      // Update marker position
      if (m._leafletMarker) m._leafletMarker.setLatLng(pos);

      _updateOffsetIndicator(m, markerLayer);
    }
  }

  function renderMarkers() {
    if (_renderingMarkers) return;
    // #979: a reload (an ADVERT batch → loadNodes) or a filter change must
    // not close the popup the user has open. Leaflet closes a popup when its
    // marker leaves the map (bindPopup's remove handler), and the rebuild
    // below takes every marker off; for the open one that handler is off
    // meanwhile, and the marker is put back in its node's place. The popup
    // closes after all if its node is gone, filtered out or clustered.
    // With clustering on, the markers go on the map at the end of the
    // cluster group's chunked add, which may be a few chunks later: the
    // popup is settled then (endClusterAdd).
    if (_clusterAdd) {
      // A rebuild now would clear the group under that add, and the add
      // would go on putting the old markers in. It runs when the add ends,
      // once for any number of calls. An add whose group has left the map
      // (clustering off, the page gone) never ends: it is dropped.
      if (clusterGroup && map && map.hasLayer(clusterGroup)) { _renderQueued = true; return; }
      dropClusterAdd();
      _renderQueued = false;
    }
    _renderingMarkers = true;
    var keep = openPopupMarker();
    // #982: clearLayers() folds a spider back into its cluster; the popup's
    // marker goes back in there too, and the spider is opened again for it.
    var spider = !!(keep && keep._preSpiderfyLatlng);
    if (keep) keep.off('remove', keep.closePopup);
    try { _renderMarkersInner(keep); } finally {
      _renderingMarkers = false;
      if (_clusterAdd) { _clusterAdd.keep = keep; _clusterAdd.spider = spider; }
      else settleKeptPopup(keep, spider);
    }
    // #681 M4: markers are rebuilt on every filter change; re-attach the
    // profile pickers to the new ones. A no-op unless the tool is armed.
    profileSyncPickers();
  }

  /* #979: Leaflet's close goes back on the kept marker, and the popup
   * closes after all if its marker is not on the map (its node gone,
   * filtered out or clustered). #982: a marker that was a spiderfied
   * cluster child gets its spider back first. */
  function settleKeptPopup(keep, spider) {
    if (!keep) return;
    keep.on('remove', keep.closePopup);
    if (spider && map && !map.hasLayer(keep) && clusterGroup && map.hasLayer(clusterGroup)) {
      var cluster = clusterGroup.getVisibleParent(keep);
      if (cluster && cluster !== keep && cluster.spiderfy) cluster.spiderfy();
    }
    if (!map || !map.hasLayer(keep)) keep.closePopup();
  }

  /* #979: adds a rebuild's markers to the cluster group. Its chunked add
   * puts in up to chunkInterval ms of markers, then the rest from a timeout
   * (2,000 nodes on a slow phone take several), and the markers go on the
   * map after its chunkProgress(total, total) call. markercluster reads that
   * callback when the add starts, so each add gets its own, and _clusterAdd
   * is that add's until it ends. */
  function addClusterMarkers(markers) {
    var add = { keep: null, spider: false, done: false, chunks: 0 };
    clusterGroup.options.chunkProgress = function (processed, total) {
      add.chunks++;
      if (processed !== total) { watchClusterChunk(add); return; }
      if (add.done) return;
      add.done = true;
      Promise.resolve().then(function () { endClusterAdd(add); });
    };
    clusterGroup.addLayers(markers);
    // All in the first chunk: on the map already, renderMarkers settles it.
    if (!add.done) _clusterAdd = add;
  }

  function endClusterAdd(add) {
    if (_clusterAdd !== add) return;
    _clusterAdd = null;
    settleKeptPopup(add.keep, add.spider);
    if (_renderQueued) { _renderQueued = false; renderMarkers(); }
  }

  /* #982: markercluster runs an add's next chunk from a timeout it sets
   * just after this chunk's chunkProgress. A check set after that one, from
   * a microtask, with the same delay, runs after that chunk; if the chunk
   * threw (a bug in marker or icon code), it never reported, and the add
   * would stay in flight for good, every later rebuild queued behind it.
   * The dead add is let go: the rebuild asked for meanwhile runs, or else
   * the popup is settled. One timeout per chunk; none for a one-chunk add. */
  function watchClusterChunk(add) {
    var seen = add.chunks, delay = clusterGroup.options.chunkDelay;
    Promise.resolve().then(function () {
      setTimeout(function () {
        if (add.chunks !== seen || add.done || _clusterAdd !== add) return;
        dropClusterAdd();
        if (_renderQueued) { _renderQueued = false; renderMarkers(); }
        else settleKeptPopup(add.keep, add.spider);
      }, delay);
    });
  }

  /* dropClusterAdd lets go of the add in flight, which will never end: its
   * kept marker gets Leaflet's close back. */
  function dropClusterAdd() {
    var keep = _clusterAdd.keep;
    _clusterAdd = null;
    if (keep) keep.on('remove', keep.closePopup);
  }

  /* #979: the marker whose popup is open, if it is a node's or an
   * observer's, else null. */
  function openPopupMarker() {
    var p = map && map._popup;
    var src = p && p.isOpen() && p._source;
    return src && src._nodeKey ? src : null;
  }

  /* keep: the open popup's marker (renderMarkers), reused for its node. */
  function _renderMarkersInner(keep) {
    // Don't clear what doesn't exist (map first loading will throw null error)
    if (markerLayer) {
      markerLayer.clearLayers();
    }
    if (clusterGroup) clusterGroup.clearLayers();
    _currentMarkerData = [];

    const filtered = nodes.filter(n => {
      if (!n.lat || !n.lon) return false;
      if (!filters[n.role || 'companion']) return false;
      // Byte size filter (applies only to repeaters)
      if (!nodePassesByteSizeFilter(n, filters.byteSize)) return false;
      // Status filter
      if (filters.statusFilter !== 'all') {
        const status = getNodeStatus(n);
        if (status !== filters.statusFilter) return false;
      }
      // Neighbor filter: show only the reference node and its direct neighbors
      if (filters.neighbors && selectedReferenceNode && neighborPubkeys) {
        const pk = n.public_key;
        if (pk !== selectedReferenceNode && !neighborPubkeys.has(pk)) return false;
      }
      // Scope filter: own default_scope only (#899).
      if (!nodePassesScopeFilter(n, filters.scope)) return false;
      // Relayed Scope filter: transported_scopes_recent (#1751 + relay-
      // parity follow-up) -- independent, AND-combined with the above.
      if (!nodePassesRelayedScopeFilter(n, filters.relayedScope)) return false;
      // Configured Scope filter: configured_scope (#1865, firmware-
      // confirmed via observer /neighbors report) -- independent,
      // AND-combined with the above two.
      if (!nodePassesConfiguredScopeFilter(n, filters.configuredScope)) return false;
      return true;
    });

    const allMarkers = [];

    // Build a set of observer public keys for quick lookup
    _observerByPubkey = new Map();
    for (const obs of observers) {
      if (obs.id) _observerByPubkey.set(obs.id.toLowerCase(), obs);
    }

    for (const node of filtered) {
      const isStale = getNodeStatus(node) === 'stale';
      const pk = (node.public_key || '').toLowerCase();
      const isAlsoObserver = _observerByPubkey.has(pk);
      const useLabel = node.role === 'repeater' && filters.hashLabels;
      // #1356 V3: multi-byte status is no longer encoded by label fill color.
      // Pass the raw status string to the label icon (it picks glyph + CSS class);
      // marker-dot tinting (for non-label rendering) keeps a colorblind-safe hex.
      var mbStatus = null;
      var mbColor = null;
      if (filters.multiByteOverlay && node.role === 'repeater') {
        mbStatus = node.multi_byte_status || 'unknown';
        // Marker-dot tint (module-scope MB_MARKER_TINT) — high-luminance accent
        // set kept in sync with --mc-mb-* CSS stripes so label + marker agree.
        mbColor = MB_MARKER_TINT[mbStatus] || MB_MARKER_TINT.unknown;
      }
      const icon = useLabel ? makeRepeaterLabelIcon(node, isStale, isAlsoObserver, mbStatus) : makeMarkerIcon(node.role || 'companion', isStale, isAlsoObserver, mbColor);
      const latLng = L.latLng(node.lat, node.lon);
      allMarkers.push({ latLng, node, icon, isLabel: useLabel, popupFn: function() { return buildPopup(node); }, alt: (node.name || 'Unknown') + ' (' + (node.role || 'node') + (isAlsoObserver ? ' + observer' : '') + ')' });
    }

    // Add observer markers (skip observers already represented as a node marker)
    // Build set of node pubkeys that are displayed on the map
    const displayedNodePubkeys = new Set(filtered.map(n => (n.public_key || '').toLowerCase()));
    // #1221: the linked observer is drawn even when the Observer filter is
    // off or the scope left it out of the list.
    let obsList = filters.observer ? observers : [];
    if (linkObserver && !obsList.some(o => isLinkObserverKey(o.id))) obsList = obsList.concat([linkObserver]);
    for (const obs of obsList) {
      if (!obs.lat || !obs.lon) continue;
      // Skip observers whose pubkey matches a displayed node — they're shown as combined markers
      if (obs.id && displayedNodePubkeys.has(obs.id.toLowerCase())) continue;
      const icon = makeMarkerIcon('observer');
      const latLng = L.latLng(obs.lat, obs.lon);
      allMarkers.push({ latLng, node: obs, icon, isLabel: false, popupFn: function() { return buildObserverPopup(obs); }, alt: (obs.name || obs.id || 'Unknown') + ' (observer)' });
    }
    if (filters.observer) {
      // #1122: an observer with no position of its own, placed by the server
      // on its postnummer's label point: a dashed, see-through marker with
      // "≈ <code> <town>", built as DOM (no HTML parsed), no coordinates.
      if (window.ObserverApprox) {
        for (const e of window.ObserverApprox.mapEntries(observers, displayedNodePubkeys)) {
          const obs = e.obs;
          const icon = L.divIcon({
            html: window.ObserverApprox.markerElement(obs, document),
            className: 'meshcore-marker obs-approx-icon',
            iconSize: [24, 24],
            iconAnchor: [12, 12],
            popupAnchor: [0, -12],
          });
          allMarkers.push({ latLng: L.latLng(e.lat, e.lon), node: obs, icon, isLabel: false, approx: true,
            popupFn: function() { return window.ObserverApprox.popupElement(obs, timeAgo, document); },
            alt: (obs.name || obs.id || 'Unknown') + ' (observer, approximate ' + window.ObserverApprox.label(obs) + ')' });
        }
      }
    }

    // Ensure map has correct pixel dimensions before deconfliction
    // (SPA navigation may render markers before container is fully sized)
    map.invalidateSize({ animate: false });

    // Deconflict ALL markers — but only when clustering is OFF.
    // When clustering is ON, markercluster handles overlap collapse and
    // deconfliction would just waste CPU + draw offset polylines we don't want.
    if (allMarkers.length > 0 && !filters.clustering) {
      deconflictLabels(allMarkers, map);
    }

    // Store marker data for zoom/resize repositioning (avoids full rebuild)
    _currentMarkerData = allMarkers;

    var useCluster = filters.clustering && clusterGroup;
    var clusterMarkers = [];
    var kept = null;
    for (const m of allMarkers) {
      const pos = (useCluster ? m.latLng : (m.adjustedLatLng || m.latLng));
      const key = m.node.public_key || m.node.id || null;
      let marker;
      if (keep && !kept && key === keep._nodeKey) {
        // #979: the open popup's marker takes this node's place and look
        // (it is off the map, so the icon is only noted until it is added).
        // Its popup is left as it is, actions and all; the new content goes
        // in on its next open (onNodePopupOpen).
        marker = kept = keep;
        if (!marker.getLatLng().equals(pos)) marker.setLatLng(pos);
        marker.options.alt = m.alt;
        marker.setIcon(m.icon);
        marker._role = (m.node && m.node.role) || 'companion';
        marker._stalePopupFn = m.popupFn;
      } else {
        marker = L.marker(pos, { icon: m.icon, alt: m.alt });
        marker._nodeKey = key;
        marker._role = (m.node && m.node.role) || 'companion';
        marker.bindPopup(m.popupFn(), { maxWidth: 280 });
      }
      // #1221: the linked observer's marker is marked (.map-link-target).
      if (isLinkObserverKey(key) && !marker._linkTarget) { marker._linkTarget = true; marker.on('add', markLinkTarget); }
      m._leafletMarker = marker;
      m._leafletLine = null;
      m._leafletDot = null;

      // #1221: the linked observer stays its own marker, never in a cluster.
      if (useCluster && !isLinkObserverKey(key)) {
        clusterMarkers.push(marker);
      } else {
        markerLayer.addLayer(marker);
        _updateOffsetIndicator(m, markerLayer);
      }
    }
    if (useCluster && clusterMarkers.length > 0) {
      addClusterMarkers(clusterMarkers);
    }
  }

  function buildObserverPopup(obs) {
    const name = safeEsc(obs.name || obs.id || 'Unknown');
    const iata = obs.iata ? `<span class="badge-region">${safeEsc(obs.iata)}</span>` : '';
    const lastSeen = obs.last_seen ? timeAgo(obs.last_seen) : '—';
    const packets = (obs.packet_count || 0).toLocaleString();
    const loc = `${obs.lat.toFixed(5)}, ${obs.lon.toFixed(5)}`;
    const roleBadge = `<span style="display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;background:${ROLE_COLORS.observer};color:${window.MCContrast.readableTextOn(ROLE_COLORS.observer, '#fff')};">OBSERVER</span>`;

    return `
      <div class="map-popup" style="font-family:var(--font);min-width:180px;">
        <h3 style="font-weight:700;font-size:14px;margin:0 0 4px;">${name}</h3>
        ${roleBadge} ${iata}
        <dl style="margin-top:8px;font-size:12px;">
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Location</dt>
          <dd style="margin-left:88px;padding:2px 0;">${loc}</dd>
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Last Seen</dt>
          <dd style="margin-left:88px;padding:2px 0;">${lastSeen}</dd>
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Packets</dt>
          <dd style="margin-left:88px;padding:2px 0;">${packets}</dd>
        </dl>
        <a href="#/observers/${encodeURIComponent(obs.id || obs.observer_id)}" style="display:block;margin-top:8px;font-size:12px;color:var(--link-color);">View Detail →</a>
      </div>`;
  }

  async function selectReferenceNode(pubkey, name) {
    selectedReferenceNode = pubkey;
    neighborPubkeys = new Set();
    // #123: fill a local set and publish it only if this mount and this
    // selection are still current when the lookups return.
    const alive = mapToken();
    const found = new Set();
    try {
      // Use affinity-based neighbor API (server-side disambiguation) instead of
      // client-side path walking which fails on hash collisions (#484)
      const data = await api('/nodes/' + pubkey + '/neighbors?min_count=3');
      for (const n of (data.neighbors || [])) {
        if (n.pubkey) found.add(n.pubkey);
        // For ambiguous edges, include all candidates (better to show extra than miss)
        if (n.candidates) n.candidates.forEach(function(c) { if (c.pubkey) found.add(c.pubkey); });
      }
      // If affinity data is insufficient, fall back to client-side path walking
      if (found.size === 0) {
        const pathData = await api('/nodes/' + pubkey + '/paths');
        const paths = pathData.paths || [];
        for (const p of paths) {
          const hops = p.hops || [];
          for (var i = 0; i < hops.length; i++) {
            if (hops[i].pubkey === pubkey) {
              if (i > 0 && hops[i - 1].pubkey) found.add(hops[i - 1].pubkey);
              if (i < hops.length - 1 && hops[i + 1].pubkey) found.add(hops[i + 1].pubkey);
            }
          }
        }
      }
    } catch (e) {
      console.warn('Failed to fetch neighbors for', pubkey, ':', e);
      found.clear();
    }
    if (!alive() || selectedReferenceNode !== pubkey) return;
    neighborPubkeys = found;
    // Update sidebar UI
    const refEl = document.getElementById('mcNeighborRef');
    const refNameEl = document.getElementById('mcNeighborRefName');
    const hintEl = document.getElementById('mcNeighborHint');
    if (refEl) { refEl.style.display = 'block'; }
    if (refNameEl) { refNameEl.textContent = name || pubkey.slice(0, 8); }
    if (hintEl) { hintEl.style.display = 'none'; }
    // Auto-enable the neighbors filter
    filters.neighbors = true;
    const cb = document.getElementById('mcNeighbors');
    if (cb) cb.checked = true;
    renderMarkers();
  }
  // Event delegation for Show Neighbors links (avoids inline onclick / global function timing issues)
  document.addEventListener('click', function(e) {
    var link = e.target.closest('[data-show-neighbors]');
    if (link) {
      e.preventDefault();
      // #979: the popup has done its job; on a phone it would cover half
      // of the neighbours shown (a refresh no longer closes it).
      if (map) map.closePopup();
      selectReferenceNode(link.dataset.pubkey, link.dataset.name);
    }
  });
  // Expose for testing
  window._mapSelectRefNode = selectReferenceNode;
  window._mapGetNeighborPubkeys = function() { return neighborPubkeys ? Array.from(neighborPubkeys) : []; };
  // #1217: the drawn markers' labels (a divIcon's alt never reaches the DOM).
  window._mapDrawnMarkers = function() { return _currentMarkerData.map(function (m) { return { alt: m.alt, approx: !!m.approx }; }); };

  function buildPopup(node) {
    const key = node.public_key ? truncate(node.public_key, 16) : '—';
    const loc = (node.lat && node.lon) ? `${node.lat.toFixed(5)}, ${node.lon.toFixed(5)}` : '—';
    const lastAdvert = node.last_seen ? timeAgo(node.last_seen) : '—';
    const roleBg = ROLE_COLORS[node.role] || '#4b5563';
    const roleBadge = `<span style="display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;background:${roleBg};color:${window.MCContrast.readableTextOn(roleBg, '#fff')};">${(node.role || 'unknown').toUpperCase()}</span>`;
    // Check if this node is also an observer (combined repeater+observer)
    const matchingObs = node.public_key ? _observerByPubkey.get(node.public_key.toLowerCase()) : null;
    const obsBadge = matchingObs ? ` <span style="display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:600;background:${ROLE_COLORS.observer || '#f1c40f'};color:${window.MCContrast.readableTextOn(ROLE_COLORS.observer || '#f1c40f', '#fff')};">OBSERVER</span>` : '';
    // #807: unknown size shows the 1-byte prefix and says the size is unknown.
    const knownHs = getKnownHashSize(node);
    const hs = knownHs || 1;
    const hashPrefix = node.public_key ? node.public_key.slice(0, hs * 2).toUpperCase() : '—';
    const hsNote = knownHs ? `(${knownHs}B)` : '(size unknown)';
    const hashPrefixRow = `<dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Hash Prefix</dt>
          <dd style="font-family:var(--mono);font-size:11px;font-weight:700;margin-left:88px;padding:2px 0;">${safeEsc(hashPrefix)} <span style="font-weight:400;color:var(--text-muted);">${hsNote}</span></dd>`;
    // Multi-byte support indicator for repeaters
    var mbRow = '';
    if (node.role === 'repeater' && node.multi_byte_status) {
      var mbLabel = { confirmed: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Confirmed', suspected: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Suspected', unknown: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x-circle"/></svg> Unknown' }[node.multi_byte_status] || node.multi_byte_status;
      var mbEvidence = node.multi_byte_evidence ? ' (' + node.multi_byte_evidence + ')' : '';
      mbRow = '<dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Multi-byte</dt>' +
        '<dd style="margin-left:88px;padding:2px 0;font-size:12px;">' + mbLabel + mbEvidence + '</dd>';
    }

    return `
      <div class="map-popup" data-node-popup style="font-family:var(--font);min-width:180px;">
        <h3 style="font-weight:700;font-size:14px;margin:0 0 4px;">${safeEsc(node.name || 'Unknown')}${window.OwnerBadge && window.OwnerBadge.tier(node) ? ' ' + window.OwnerBadge.compact(node) : ''}</h3>
        ${roleBadge}${obsBadge}
        <dl style="margin-top:8px;font-size:12px;">
          ${hashPrefixRow}
          ${mbRow}
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Key</dt>
          <dd style="font-family:var(--mono);font-size:11px;margin-left:88px;padding:2px 0;">${safeEsc(key)}</dd>
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Location</dt>
          <dd style="margin-left:88px;padding:2px 0;">${loc}</dd>
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Last Advert</dt>
          <dd style="margin-left:88px;padding:2px 0;">${lastAdvert}</dd>
          <dt style="color:var(--text-muted);float:left;clear:left;width:80px;padding:2px 0;">Adverts</dt>
          <dd style="margin-left:88px;padding:2px 0;">${node.advert_count || 0}</dd>
        </dl>
        <div class="map-popup-foot" style="margin-top:8px;clear:both;">
          <div class="map-popup-links">
            <a href="#/nodes/${node.public_key}" style="color:var(--link-color);font-size:12px;">View Node →</a>
            ${node.public_key ? ` · <a href="javascript:void(0)" role="button" data-show-neighbors data-pubkey="${escapeHtml(node.public_key)}" data-name="${escapeHtml(node.name || 'Unknown')}" style="color:var(--link-color);font-size:12px;cursor:pointer;">Show Neighbors</a>` : ''}
          </div>
        </div>
      </div>`;
  }

  /* findNodeByKey answers the Map page's node with that public key, any
   * case, or null. One O(n) scan, only ever on a user's action. */
  function findNodeByKey(key) {
    var want = String(key || '').toLowerCase();
    for (var i = 0; i < nodes.length; i++) {
      if ((nodes[i].public_key || '').toLowerCase() === want) return nodes[i];
    }
    return null;
  }

  /* #959: the node popup offers node detail's Terrain profile and
   * Predicted reach (roles.js nodeToolActions), built as DOM when a popup
   * opens: the popup string never carries a node field into an action, and
   * a marker that is never opened costs nothing. One lookup per open. */
  function onNodePopupOpen(e) {
    refreshStalePopup(e.popup);
    var box = e.popup && e.popup.getElement() && e.popup.getElement().querySelector('.map-popup[data-node-popup]');
    var key = e.popup && e.popup._source && e.popup._source._nodeKey;
    if (!box || !key || typeof window.nodeToolActions !== 'function') return;
    var node = findNodeByKey(key);
    if (!node) return;
    addPopupPhoto(e.popup, box, node);
    var popup = e.popup, row = document.createElement('div');
    row.className = 'map-popup-tools';
    // #1256: in the footer with View Node and Show Neighbors, which a
    // scrolled popup keeps in view (style.css).
    (box.querySelector('.map-popup-foot') || box).appendChild(row);
    Promise.all(window.nodeToolActions(node).map(function (a) {
      return window.mountConfigAction(row, a.testid, function () {
        var action = a.build();
        if (action) action.addEventListener('click', function (ev) { onPopupToolClick(ev, a.testid, action); });
        return action;
      });
    })).then(function () {
      if (row.firstChild && popup.isOpen()) popupRefit(popup);
    });
  }

  /* #1197 M3: an approximate observer's popup draws what its placement
   * rests on (observer-approx-overlay.js): one request per open, cleared on
   * close or when another popup opens, a late answer dropped. Lines start at
   * the marker the user sees (its deconflicted position, if moved). */
  function onApproxPopupOpen(e) {
    if (!approxOverlay) return;
    var popup = e && e.popup, src = popup && popup._source;
    var box = popup && popup.getElement() && popup.getElement().querySelector('.obs-approx-popup');
    var obs = box && src && src._nodeKey ? approxObserverByKey(src._nodeKey) : null;
    var ll = obs && src.getLatLng ? src.getLatLng() : null;
    approxOverlay.open(popup, obs, ll ? { lat: ll.lat, lon: ll.lng } : null);
  }
  function onApproxPopupClose(e) {
    if (approxOverlay) approxOverlay.close(e && e.popup);
  }
  function approxObserverByKey(key) {
    var OA = window.ObserverApprox;
    for (var i = 0; OA && i < observers.length; i++) {
      if (observers[i] && observers[i].id === key && OA.isApprox(observers[i])) return observers[i];
    }
    return null;
  }
  // The lowercase keys of the markers on the map now: one pass per open.
  function approxOverlayMapKeys() {
    var keys = new Set();
    for (var i = 0; i < _currentMarkerData.length; i++) {
      var n = _currentMarkerData[i].node;
      var k = n && (n.public_key || n.id);
      if (k) keys.add(String(k).toLowerCase());
    }
    return keys;
  }
  function showApproxOverlay(model, popup) {
    if (!map || !routeLayer || routeViewOpen) return;
    var O = window.ObserverApproxOverlay;
    hideRouteViewOverlays(true);
    routeLayer.clearLayers();
    approxGroup = L.layerGroup().addTo(routeLayer);
    var fits = O.draw(L, approxGroup, model, O.colors(document), document);
    var box = popup.getElement() && popup.getElement().querySelector('.obs-approx-popup');
    approxRowBox = box;
    var added = O.addPopupRow(box, model, document);
    // The popup docks as a sheet (at the map's bottom, or its right edge
    // on a short wide map) and the overlay is fitted beside its measured
    // box: above its marker it covered whatever lay north of it, on a
    // desktop too (PR#1240 review F2, N4).
    if (dockApproxSheet(popup, fits)) {
      fitApproxSheet();
      return;
    }
    if (added) popupRefit(popup);
    fitApproxOverlay(fits, O.fitPadding(map.getSize().y, approxPopupBand(popup)), approxMinZoom(popup));
  }
  // fitApproxOverlay fits the first point set that needs no zoom below
  // minZoom (ObserverApproxOverlay.chooseFit); the last one is centred in
  // the padded area at minZoom when even it does not fit.
  function fitApproxOverlay(fits, pad, minZoom) {
    var padSum = L.point(pad.paddingTopLeft).add(pad.paddingBottomRight);
    var pick = window.ObserverApproxOverlay.chooseFit(fits, function (pts) {
      return Math.min(14, map.getBoundsZoom(L.latLngBounds(pts), false, padSum));
    }, minZoom);
    var b = L.latLngBounds(pick.pts);
    if (!pick.clamp) {
      map.fitBounds(b, Object.assign(pad, { maxZoom: 14, animate: false }));
      return;
    }
    // Leaflet's fitBounds centre, at minZoom.
    var shift = L.point(pad.paddingBottomRight).subtract(pad.paddingTopLeft).divideBy(2);
    var mid = map.project(b.getSouthWest(), minZoom).add(map.project(b.getNorthEast(), minZoom)).divideBy(2).add(shift);
    map.setView(map.unproject(mid, minZoom), minZoom, { animate: false });
  }
  // approxMinZoom is the lowest zoom the popup's marker stands alone at:
  // with clustering on, one above the deepest zoom markercluster still
  // groups it at (its __parent cluster's _zoom); else no limit.
  function approxMinZoom(popup) {
    var src = popup && popup._source;
    var parent = src && clusterGroup && map.hasLayer(clusterGroup) && clusterGroup.hasLayer(src) ? src.__parent : null;
    return parent && typeof parent._zoom === 'number' ? parent._zoom + 1 : -Infinity;
  }
  /* The docked sheet (PR#1240 review F2, N1, N2) leans on Leaflet 1.9.4
   * and Leaflet.markercluster internals (public/vendor). On a vendor update
   * check that each still exists and does the same:
   *   popup._updateLayout()   lays the content out again from the options
   *                           minWidth / maxWidth / maxHeight (sets the
   *                           content's width and height, and the class
   *                           leaflet-popup-scrolled over maxHeight);
   *   popup._updatePosition() places the popup from options.offset: its
   *                           bottom centre at marker + _getAnchor() +
   *                           offset (the sheet's offset is from its marker);
   *   popup._getAnchor()      the marker's popup anchor, in px;
   *   popup._contentNode, popup._wrapper
   *                           the content and the white box around it, to
   *                           measure the box's padding;
   *   marker.__parent._zoom   (markercluster) the deepest zoom a cluster
   *                           still holds the marker at (approxMinZoom).
   * popupRefit uses the first two as well. The public events used are the
   * map's moveend (place again) and resize (lay out again; Leaflet fires it
   * from invalidateSize on a window resize, and orientationchange calls
   * that, onApproxOrientation). */

  // dockApproxSheet makes the open popup a sheet (no tip, no autopan) and
  // lays it out (layoutApproxSheet); false when it cannot. fits are the
  // overlay's point sets (draw), refitted when the map changes size.
  // undockApproxSheet puts the options back for its next open (Leaflet
  // lays a popup out again on every open).
  function dockApproxSheet(popup, fits) {
    var el = popup.getElement();
    if (!el || !popup._contentNode || !popup._wrapper) return false;
    var o = popup.options;
    approxSheet = { popup: popup, fits: fits, mode: 'centre', w: 0, h: 0, gap: 0,
      saved: { offset: o.offset, minWidth: o.minWidth, maxWidth: o.maxWidth, maxHeight: o.maxHeight, autoPan: o.autoPan } };
    el.classList.add('obs-approx-sheet');
    o.autoPan = false;
    layoutApproxSheet(approxSheet);
    return true;
  }
  // layoutApproxSheet sizes the docked popup for the map as it is now:
  // laid out at its usual width first, then the mode (sheetMode) sets a
  // full width on a phone, or a height cap at the side; s gets the mode,
  // the gap under it (6 px and the map credit, so the credit stays
  // visible) and its measured width and height.
  function layoutApproxSheet(s) {
    var O = window.ObserverApproxOverlay, popup = s.popup, o = popup.options, el = popup.getElement();
    var size = map.getSize();
    var attr = map.getContainer().querySelector('.leaflet-control-attribution');
    s.gap = 6 + (attr ? attr.offsetHeight : 0);
    o.minWidth = s.saved.minWidth;
    o.maxWidth = s.saved.maxWidth;
    o.maxHeight = s.saved.maxHeight;
    popup._updateLayout();
    s.mode = O.sheetMode(size.x, size.y, el.offsetWidth, el.offsetHeight + s.gap, O.useSheet(window));
    if (s.mode === 'full') {
      // The wrapper's padding and the content's margins, as laid out now.
      var chrome = popup._wrapper.offsetWidth - popup._contentNode.offsetWidth;
      var w = Math.max(0, size.x - 2 * O.SHEET_EDGE - chrome);
      o.minWidth = w;
      o.maxWidth = w;
    } else if (s.mode === 'side') {
      // As tall as the map leaves above the gap; the content scrolls.
      var chromeH = el.offsetHeight - popup._contentNode.offsetHeight;
      o.maxHeight = Math.max(60, size.y - s.gap - O.SHEET_EDGE - chromeH);
    }
    popup._updateLayout();
    s.w = el.offsetWidth;
    s.h = el.offsetHeight;
    stepApproxChromeAside(s);
  }
  // fitApproxSheet fits the overlay beside the docked sheet and places it.
  function fitApproxSheet() {
    var O = window.ObserverApproxOverlay, s = approxSheet, size = map.getSize();
    var pad = s.mode === 'side' ? O.sidePadding(size.x, s.w) : O.fitPadding(size.y, s.h + s.gap, true);
    fitApproxOverlay(s.fits, pad, approxMinZoom(s.popup));
    placeApproxSheet();
  }
  // redockApproxSheet lays the docked sheet out again when the map changes
  // size (a phone turned, a window resized; PR#1240 review N1): its width
  // was the old map's, so after landscape -> portrait it ran off the
  // screen with its x. The overlay is fitted again for the new shape.
  function redockApproxSheet() {
    var s = approxSheet;
    if (!s || !map || !s.popup.isOpen()) return;
    layoutApproxSheet(s);
    // Only while its lines are still drawn: a route view that cleared
    // routeLayer since keeps its own view.
    if (approxGroup && routeLayer && routeLayer.hasLayer(approxGroup)) fitApproxSheet();
    else placeApproxSheet();
  }
  // A turned phone: Leaflet sees the window's resize, but on some phones
  // the layout settles after it; a frame later the map measures again,
  // and a changed size fires resize (redockApproxSheet).
  function onApproxOrientation() {
    requestAnimationFrame(function () { if (map) map.invalidateSize({ debounceMoveend: true }); });
  }
  function undockApproxSheet() {
    var s = approxSheet;
    approxSheet = null;
    if (!s) return;
    Object.assign(s.popup.options, s.saved);
    var el = s.popup.getElement();
    if (el) el.classList.remove('obs-approx-sheet');
    clearApproxChromeAside();
  }
  /* #1271: the map's chrome (the Map Controls panel, its gear, the other
   * map buttons) sits above Leaflet's container in #map-wrap's stacking
   * (.map-controls z-index 1000, the container 1), so no popup can stack
   * above it, and a docked sheet under any of it had its x covered: under
   * the open panel on a landscape phone wider than 640 px (where #982's
   * hiding does not apply), after a turn to portrait with the panel still
   * open, or in a short desktop window. Each time the sheet is laid out
   * (docked, a turn, a resize), where it will dock (sheetBox, in page px
   * like the chrome's boxes) is checked against the chrome as laid out
   * now. Only the chrome it overlaps steps aside (.approx-sheet-aside,
   * style.css; PR#1272 review I2), until the sheet closes or a layout
   * finds it clear: the zoom buttons left of a side sheet stay. The panel
   * and its gear step aside together (a gear left over a hidden panel
   * would toggle nothing to see). A visibility-hidden control keeps its
   * box, so a later layout measures the same. The user opening the panel
   * over a sheet is not undone: only a layout looks. */
  var APPROX_SHEET_CHROME = '.map-profile-toggle, .map-reach-toggle, .leaflet-top .leaflet-control';
  function stepApproxChromeAside(s) {
    var wrap = document.getElementById('map-wrap');
    if (!wrap || !map) return;
    var O = window.ObserverApproxOverlay, size = map.getSize(), at = map.getContainer().getBoundingClientRect();
    var b = O.sheetBox(size.x, size.y, s.w, s.h, s.gap, s.mode === 'side');
    var sheet = { left: at.left + b.left, top: at.top + b.top, right: at.left + b.right, bottom: at.top + b.bottom };
    var groups = [Array.prototype.slice.call(wrap.querySelectorAll('.map-controls, .map-controls-toggle'))];
    var els = wrap.querySelectorAll(APPROX_SHEET_CHROME), i, j;
    for (i = 0; i < els.length; i++) groups.push([els[i]]);
    // Every box is read before any class changes.
    var aside = groups.map(function (g) { return O.coversAny(sheet, g.map(function (e) { return e.getBoundingClientRect(); })); });
    for (i = 0; i < groups.length; i++) {
      for (j = 0; j < groups[i].length; j++) groups[i][j].classList.toggle('approx-sheet-aside', aside[i]);
    }
  }
  function clearApproxChromeAside() {
    var els = document.querySelectorAll('#map-wrap .approx-sheet-aside');
    for (var i = 0; i < els.length; i++) els[i].classList.remove('approx-sheet-aside');
  }
  // placeApproxSheet keeps the docked popup at the map's bottom (or its
  // right edge): after the fit and after every pan or zoom (moveend), as
  // the offset is in px from its marker.
  function placeApproxSheet() {
    var s = approxSheet;
    if (!s || !map || !s.popup.isOpen()) return;
    var size = map.getSize();
    var at = map.latLngToContainerPoint(s.popup.getLatLng());
    s.popup.options.offset = window.ObserverApproxOverlay.sheetOffset(size.x, size.y, at, s.popup._getAnchor(), s.gap,
      s.mode === 'side' ? s.w : 0);
    s.popup._updatePosition();
  }
  // Only its own group goes, and the overlays come back only while the
  // group is still there: a route view opened since (drawPacketRoute and
  // the others clear routeLayer) keeps its route and its hidden overlays.
  function clearApproxOverlay() {
    // The popup keeps its content between opens: the row goes too, and a
    // docked popup is a plain one again.
    undockApproxSheet();
    if (approxRowBox) window.ObserverApproxOverlay.removePopupRow(approxRowBox);
    approxRowBox = null;
    var group = approxGroup;
    approxGroup = null;
    if (!group || !routeLayer || !routeLayer.hasLayer(group)) return;
    routeLayer.removeLayer(group);
    if (map) restoreRouteViewOverlays();
  }
  // approxPopupBand is the height the open popup takes above its marker:
  // the popup, its tip and the marker's popupAnchor (12 px), in px.
  function approxPopupBand(popup) {
    var el = popup && popup.getElement();
    return el ? el.offsetHeight + 24 : 0;
  }

  /* #1146: the node's station photo (its primary photo, #1304) as a thumbnail
   * linked to its Station block. antenna-claims.js asks /station once per
   * node per session, on this open only; the photo goes in when the answer
   * comes, unless this popup has closed since. A reopen or a content
   * refresh (#979) draws a new box, so the old one is no longer in the page
   * and gets nothing, not even a thumbnail request. No photo: nothing is
   * inserted and nothing refits. */
  function addPopupPhoto(popup, box, node) {
    var AC = window.AntennaClaims, SP = window.MCStationPhotos;
    if (!AC || !SP || typeof AC.popupStation !== 'function') return;
    AC.popupStation(node).then(function (r) {
      if (!popup.isOpen() || !box.isConnected) return;
      SP.insertPopupPhoto(box, node.public_key, r, AC.claimHash(node.public_key), function () {
        if (popup.isOpen()) popupRefit(popup);
      });
    });
  }

  /* #979: a popup kept open through a reload went on showing the data it
   * opened with; the reload left the newer content on its marker, and it
   * goes in now, before the actions are added. */
  function refreshStalePopup(popup) {
    var src = popup && popup._source;
    if (!src || typeof src._stalePopupFn !== 'function') return;
    var fn = src._stalePopupFn;
    src._stalePopupFn = null;
    popup.setContent(fn());
  }

  /* onPopupSheet marks #map-wrap while a popup is open. On a phone the
   * reach's bottom sheet (z-index above Leaflet's panes) covers the lower
   * half of the map, and a node popup with its actions is taller than the
   * map left above the sheet, so no pan can clear it: the sheet steps aside
   * (style.css) until the popup closes, and the reach stays on the map. */
  function onPopupSheet(e) {
    var wrap = document.getElementById('map-wrap');
    if (wrap) wrap.classList.toggle('has-map-popup', e.type === 'popupopen');
  }

  /* #1256: a node or observer popup's content is at most as tall as the
   * map has room for (MapChromeFit, as for the antenna and monument
   * popups). On a landscape phone the map is about 250 px tall and a node
   * popup with its actions is taller, so the popup ran past the map's
   * bottom edge and its actions lay under the bottom nav. The content now
   * scrolls there, with its footer (View Node, Show Neighbors and the
   * actions) kept in view (style.css). Only the height: Leaflet's own
   * auto-pan is kept, so a popup that fits is placed as before. Run on
   * open, after onPopupSheet has hidden the map buttons (they take no
   * room), and laid out and panned again; the cap goes when the popup is
   * removed (after #1197's sheet has put its options back), so the popup
   * is a plain one between opens (PR#1264 review F2). */
  function onMarkerPopupFit(e) {
    var popup = e.popup, src = popup && popup._source;
    if (!src || !('_nodeKey' in src) || !popup.isOpen() || !window.MapChromeFit) return;
    if (!('_plainMaxHeight' in popup)) {
      popup._plainMaxHeight = popup.options.maxHeight;
      popup.once('remove', function () {
        popup.options.maxHeight = popup._plainMaxHeight;
        delete popup._plainMaxHeight;
      });
    }
    popup.options.maxHeight = markerPopupCap(popup);
    popupRefit(popup);
  }
  function markerPopupCap(popup) {
    return window.MapChromeFit.popupRoomAt(map, popup, popup.getLatLng(), true).maxHeight;
  }
  // A phone turned or a window resized with the popup open: the cap is the
  // new map's (PR#1264 review N1). A docked #1197 sheet lays itself out
  // from its saved options (redockApproxSheet, next).
  function onMarkerPopupResize() {
    var popup = map && map._popup;
    if (!popup || !('_plainMaxHeight' in popup) || !popup.isOpen()) return;
    var cap = markerPopupCap(popup);
    if (approxSheet && approxSheet.popup === popup) { approxSheet.saved.maxHeight = cap; return; }
    popup.options.maxHeight = cap;
    popupRefit(popup);
  }

  /* #982: a phone's browser moves a tap that lands beside a tappable
   * element onto it (touch adjustment), so a finger on bare map next to a
   * marker opens that marker. With a popup open, on a map dense enough to
   * leave little bare map, that tap is the user closing it: it closes the
   * popup instead. The finger's own point comes with the pointerdown; a
   * tap on the marker's icon, and any tap with no popup open, is left as
   * it was. */
  var _touchDown = null;
  function onMapPointerDown(e) {
    _touchDown = e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY } : null;
  }
  function onMapNearMiss(e) {
    var down = _touchDown;
    _touchDown = null;
    if (!down || !e.isTrusted || !map || !(map._popup && map._popup.isOpen())) return;
    var icon = e.target.closest && e.target.closest('.leaflet-marker-icon');
    if (!icon) return;
    var r = icon.getBoundingClientRect();
    if (down.x >= r.left && down.x <= r.right && down.y >= r.top && down.y <= r.bottom) return;
    e.stopPropagation();
    map.closePopup();
  }

  /* popupRefit is Leaflet 1.9.4's Popup.update() without its content step,
   * which would render the string again and drop the actions: the popup
   * grew after Leaflet had laid it out and panned it into view, so it is
   * sized, placed and panned again, or its top is cut off on a phone. */
  function popupRefit(popup) {
    popup._updateLayout();
    popup._updatePosition();
    popup._adjustPan();
  }

  /* onPopupToolClick opens the tool in place. Following the action's
   * #/map?… link from #/map would rebuild the page (app.js navigate()
   * re-inits a page on every hashchange) and lose the view, so the link is
   * read instead: the module stays the one owner of its parameters. The
   * reach opens as the tool's own map pick does, in the current view; the
   * profile starts as node detail's half link does. A click for a new tab,
   * or a tool that is not there, follows the link. */
  function onPopupToolClick(e, testid, action) {
    if (e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !map) return;
    var qs = (action.getAttribute('href') || '').split('?')[1] || '';
    if (testid === 'node-predicted-reach') {
      var st = reachTool && window.PredictedReach.parseState(qs);
      if (!st) return;
      e.preventDefault();
      map.closePopup();
      reachTool.open(st);
    } else if (testid === 'node-terrain-profile') {
      var start = window.TerrainProfile.parseStart(qs);
      if (!start || !ensureProfileTool()) return;
      e.preventDefault();
      map.closePopup();
      profileStartAt(start);
    }
  }

  function fitBounds() {
    const nodesWithLoc = nodes.filter(n => n.lat && n.lon && filters[n.role || 'companion']);
    if (nodesWithLoc.length === 0) return;
    if (nodesWithLoc.length === 1) {
      map.setView([nodesWithLoc[0].lat, nodesWithLoc[0].lon], 10);
      return;
    }
    const bounds = L.latLngBounds(nodesWithLoc.map(n => [n.lat, n.lon]));
    map.fitBounds(bounds, { padding: [50, 50], maxZoom: 14 });
  }

  // === Map Side Pane — Path Inspector (spec §2.7) ===
  function initMapSidePane() {
    var pane = document.getElementById('mapSidePane');
    var toggle = document.getElementById('mapPaneToggle');
    var input = document.getElementById('mapPiInput');
    var btn = document.getElementById('mapPiSubmit');
    if (!pane || !toggle) return;
    // #123: loadNodes() calls this on every reload; wire each mount's pane
    // only once or one click toggles it several times.
    if (pane.dataset.wired === 'true') return;
    pane.dataset.wired = 'true';

    toggle.addEventListener('click', function () {
      pane.classList.toggle('expanded');
      // #1648 M4: Phosphor sprite glyph for pane toggle (was ▶/◀). // EMOJI-OK: comment
      toggle.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' +
        (pane.classList.contains('expanded') ? 'ph-caret-right' : 'ph-caret-left') + '"/></svg>';
      // Invalidate map size after transition.
      mapTimeout(function () { map.invalidateSize(); }, 220);
    });

    if (btn && input) {
      btn.addEventListener('click', function () { mapPiSubmit(input.value); });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') mapPiSubmit(input.value);
      });
    }

    // Auto-open if URL has prefixes param while on map.
    var params = new URLSearchParams(location.hash.split('?')[1] || '');
    var prefixParam = params.get('prefixes');
    if (prefixParam && input) {
      pane.classList.add('expanded');
      toggle.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-right"/></svg>';
      input.value = prefixParam;
      mapTimeout(function () { map.invalidateSize(); }, 220);
      mapPiSubmit(prefixParam);
    }
  }

  function mapPiSubmit(raw) {
    var errDiv = document.getElementById('mapPiError');
    var resultsDiv = document.getElementById('mapPiResults');
    if (!errDiv || !resultsDiv) return;
    errDiv.textContent = '';
    resultsDiv.innerHTML = '';

    // Reuse PathInspector validation if available.
    var prefixes = raw.trim().split(/[\s,]+/).filter(function (s) { return s.length > 0; }).map(function (s) { return s.toLowerCase(); });
    var err = (window.PathInspector && window.PathInspector.validatePrefixes) ? window.PathInspector.validatePrefixes(prefixes) : null;
    if (!err && prefixes.length === 0) err = 'Enter at least one prefix.';
    if (err) { errDiv.textContent = err; return; }

    resultsDiv.innerHTML = '<p style="font-size:12px;">Loading...</p>';
    fetch('/api/paths/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: prefixes })
    })
      .then(function (r) {
        if (r.status === 503) return r.json().then(function () { throw new Error('Service warming up, retry shortly.'); });
        if (!r.ok) return r.json().then(function (d) { throw new Error(d.error || 'Request failed'); });
        return r.json();
      })
      .then(function (data) { renderMapPiResults(data, resultsDiv); })
      .catch(function (e) { resultsDiv.innerHTML = ''; errDiv.textContent = e.message; });
  }

  function renderMapPiResults(data, div) {
    if (!data.candidates || data.candidates.length === 0) {
      div.innerHTML = '<p style="font-size:12px;color:var(--text-muted);">No candidates found.</p>';
      return;
    }
    var html = '<table class="path-inspector-table" style="font-size:11px;width:100%;"><thead><tr><th>#</th><th>Score</th><th>Path</th><th></th></tr></thead><tbody>';
    for (var i = 0; i < data.candidates.length; i++) {
      var c = data.candidates[i];
      var rowClass = c.speculative ? 'speculative-row' : '';
      html += '<tr class="' + rowClass + '">';
      html += '<td>' + (i + 1) + '</td>';
      html += '<td class="' + (c.speculative ? 'speculative-warning' : '') + '">' + c.score.toFixed(2) + (c.speculative ? ' <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' : '') + '</td>';
      html += '<td title="' + safeEsc(c.names.join(' → ')) + '">' + safeEsc(c.names.slice(0, 3).join('→')) + (c.names.length > 3 ? '…' : '') + '</td>';
      html += '<td><button class="btn btn-sm" data-idx="' + i + '" title="Show on Map" aria-label="Show on Map"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg></button></td>';
      html += '</tr>';
      // Per-hop evidence (collapsed).
      html += '<tr class="evidence-row collapsed" data-evidence="' + i + '"><td colspan="4"><div class="evidence-detail" style="font-size:10px;">';
      if (c.evidence && c.evidence.perHop) {
        for (var j = 0; j < c.evidence.perHop.length; j++) {
          var h = c.evidence.perHop[j];
          html += '<div>Hop ' + (j+1) + ': ' + h.prefix + ' (×' + h.candidatesConsidered + ') w=' + h.edgeWeight.toFixed(2);
          if (h.alternatives && h.alternatives.length > 0) {
            html += ' <span style="color:var(--text-muted);">[+' + h.alternatives.length + ' alt]</span>';
          }
          html += '</div>';
        }
      }
      html += '</div></td></tr>';
    }
    html += '</tbody></table>';
    div.innerHTML = html;

    // Wire buttons.
    div.querySelectorAll('button[data-idx]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var idx = parseInt(btn.dataset.idx);
        var cand = data.candidates[idx];
        if (routeLayer) routeLayer.clearLayers();
        drawPacketRoute(cand.path, null);
      });
    });
    // Expand evidence on row click.
    div.querySelectorAll('.path-inspector-table tbody tr:not(.evidence-row)').forEach(function (row) {
      row.style.cursor = 'pointer';
      row.addEventListener('click', function (e) {
        if (e.target.tagName === 'BUTTON') return;
        var b = row.querySelector('button[data-idx]');
        if (!b) return;
        var ev = div.querySelector('tr[data-evidence="' + b.dataset.idx + '"]');
        if (ev) ev.classList.toggle('collapsed');
      });
    });
  }

  // ── #681 M4: Path profile measure tool ──────────────────────────────────
  // Pick two nodes, or a node and any map point, and read the terrain, the
  // line of sight and the first Fresnel zone between them. The chart and the
  // panel live in public/terrain-profile.js; this is only the map half —
  // the toggle, the picking, the preview line and the deep link.
  //
  // Offered only when /api/config/client carries an enabled `dhm` block with
  // `profile: true`; the server omits the block entirely without a token and
  // drops the flag unless map.dhm.profile.enabled is set, so a disabled
  // instance never builds any of this.
  //
  // Inert until armed: no request, no map listener and no marker handler
  // exists before the user presses the toggle.
  var profileTool = null;     // the terrain-profile.js controller
  var profileMastHint = null; // #724 M4: masts-hint.js, null unless the masts layer is offered
  var profileArm = null;      // 'a' | 'b' while picking, else null
  var profileLine = null;     // the measured path
  var profileGhost = null;    // live preview from A to the pointer
  var profileFirstEnd = null; // #839 §1: the lone A while B is still to be picked
  var profileCursorDot = null; // #781: the chart cursor's point on profileLine
  var profileBtn = null;
  var profileHintEl = null;
  var profileKeyHandler = null;
  var profileAnchor = null;   // [lat, lon] of the fixed end while picking the other
  // #721: move one end of an open measurement without starting over.
  var profileEnds = { a: null, b: null }; // draggable A/B markers
  var profileMoving = null;   // 'a' | 'b' while a Move button has the picker armed
  var profileDrag = null;     // { side } while an end is dragged
  // A drop this close to a marker lands on it: half the 48px touch target.
  var PROFILE_SNAP_PX = 24;
  // A linked path is fitted no closer than this: a 20 m path at zoom 19
  // would show nothing around it (#746).
  var PROFILE_FIT_MAX_ZOOM = 16;
  // A profile started from a node (#1033) opens no farther out than this,
  // so the streets around A are there to pick B from. A link's own
  // lat/lon/zoom and a closer view the viewer already has are kept.
  // A customizer value later (AGENTS.md rule 8).
  var PROFILE_START_ZOOM = 11;
  // True only while a profile link moves the map (the fit of a full link,
  // the move to A of a half link), so the moveend handler leaves the
  // viewer's stored view alone (#765, #794). See profileLinkMove.
  var profileFitting = false;
  // #711: the one node a half link named that the Map page's own list does
  // not hold (an area filter or the last-heard window left it out). One
  // entry, replaced by the next half link, so it cannot grow.
  var profileExtraNode = null;

  // One gate, shared with the node-detail entry point (TerrainProfile.offered).
  function profileOffered() {
    var tp = window.TerrainProfile;
    return !!(tp && typeof tp.create === 'function' && tp.offered(window.MC_DHM_CFG));
  }

  // resolveNode is the only thing terrain-profile.js asks the map for: a
  // display name and a position for a public key. Observers count as nodes
  // here because they carry a marker and a key just the same.
  function profileResolveNode(pubkey) {
    if (!pubkey) return null;
    var want = String(pubkey).toLowerCase();
    var i, n = findNodeByKey(want);
    if (n) return { name: n.name || n.adv_name || null, lat: n.lat, lon: n.lon, role: n.role || null };
    for (i = 0; i < observers.length; i++) {
      n = observers[i];
      if ((n.id || '').toLowerCase() === want) {
        return { name: n.name || n.id || null, lat: n.lat, lon: n.lon, role: 'observer' };
      }
    }
    if (profileExtraNode && profileExtraNode.pubkey === want) return profileExtraNode.node;
    return null;
  }

  /* profileLoadExtraNode looks up a half link's A in the full node store
   * when the Map page's filtered list does not hold it, so A is named and
   * the map can pan to it. One request per half link, never per marker; a
   * failure leaves A as its key prefix, which the measurement does not need. */
  async function profileLoadExtraNode(pubkey) {
    if (profileResolveNode(pubkey)) return;
    try {
      var data = await api('/nodes/' + encodeURIComponent(pubkey), { ttl: CLIENT_TTL.nodeDetail });
      var n = data && data.node;
      if (!n || String(n.public_key || '').toLowerCase() !== pubkey) return;
      profileExtraNode = { pubkey: pubkey, node: { name: n.name || n.adv_name || null, lat: n.lat, lon: n.lon, role: n.role || null } };
    } catch (_) { /* named by its key prefix instead */ }
  }

  /* An observer-only marker carries obs.id in _nodeKey, which is 64 hex
   * just like a node public key — but /api/terrain/profile resolves `a`
   * and `b` against the node store only, so sending one back would come
   * home as 404 "node not found". Picking the marker's own position is
   * both honest and useful: the profile is measured from exactly where
   * the observer sits, it just is not labelled with its name. */
  function profileIsNode(pubkey) {
    return !!findNodeByKey(pubkey);
  }

  function profileRefLatLng(ref) {
    if (!ref) return null;
    if (ref.kind === 'point') return [ref.lat, ref.lon];
    var n = profileResolveNode(ref.pubkey);
    return (n && n.lat != null && n.lon != null) ? [n.lat, n.lon] : null;
  }

  function ensureProfileTool() {
    if (profileTool) return profileTool;
    var wrap = document.getElementById('map-wrap');
    if (!wrap || !profileOffered()) return null;
    profileTool = window.TerrainProfile.create({
      mount: wrap,
      resolveNode: profileResolveNode,
      // #727: the copy button hands out a /p link when the server serves it.
      shareRoute: window.TerrainProfile.shareOffered(window.MC_DHM_CFG),
      // #746: the server's rule for a free point's height, so a drop onto
      // one is measured with the customizer's point default in one request.
      pointAntenna: window.MC_DHM_CFG.pointAntenna || null,
      // #765: the chart footer's credit and its links, from the server.
      dhm: window.MC_DHM_CFG,
      // #723 M3: the monuments block; with it, each end is looked up.
      heritage: window.MC_getHeritageConfig ? window.MC_getHeritageConfig() : null,
      // #737 M2: the oblique photos block; with it, A, B and a chart point
      // offer the photo viewer.
      skraafoto: window.MC_SKRAAFOTO_CFG || null,
      onMoveStart: function (side) { profileArmFor(side, true); },
      onMoveCancel: profileDisarm,
      onEndpointsChange: profileDrawLine,
      onCursor: profileCursorAt,
      // #839 §2: a fold or unfold changes how much map the panel leaves.
      onLayoutChange: profileKeepInView,
      onClose: function () {
        profileDisarm();
        profileClearLine();
        profileSyncButton();
      }
    });
    // #724 M4: the interference hint reads the antenna-site cells around
    // each end through the masts layer's own loader; no request of its own.
    profileMastHint = window.MastsHint && window.MC_getMastsConfig
      ? window.MastsHint.attach({ map: map, cfg: window.MC_getMastsConfig(), panel: function () { return profileTool && profileTool.el(); } })
      : null;
    if (!profileKeyHandler) {
      // Escape drops a drag or disarms the picker, either way keeping the
      // old end (#721); a second Escape closes the panel.
      profileKeyHandler = function (e) {
        if (e.key !== 'Escape') return;
        if (profileDrag) { profileCancelDrag(); return; }
        if (profileArm) { profileDisarm(); return; }
        if (profileTool && profileTool.isOpen()) profileTool.close();
      };
      document.addEventListener('keydown', profileKeyHandler);
    }
    return profileTool;
  }

  function profileSyncButton() {
    if (!profileBtn) return;
    var armed = !!profileArm;
    profileBtn.classList.toggle('active', armed);
    profileBtn.setAttribute('aria-pressed', armed ? 'true' : 'false');
  }

  function profileShowHint(text, isError) {
    if (!profileHintEl) return;
    profileHintEl.textContent = text;
    profileHintEl.classList.toggle('is-error', !!isError);
    profileHintEl.hidden = false;
  }

  function profileHideHint() {
    if (profileHintEl) profileHintEl.hidden = true;
  }

  // While armed, every marker gets a click handler and loses its popup; when
  // disarmed the handlers go and the popups come back, so an idle map carries
  // none of this. The popup has to go rather than be closed again afterwards:
  // Leaflet auto-pans the map to fit a popup it opens, which would move every
  // marker out from under the pointer between the first pick and the second.
  function profileSyncPickers() {
    if (!profileArm && !profileTool) return;
    var on = !!profileArm;
    for (var i = 0; i < _currentMarkerData.length; i++) {
      var m = _currentMarkerData[i];
      var mk = m._leafletMarker;
      if (!mk) continue;
      mk.off('click', onProfileMarkerPick);
      // #1122: an approximate observer marker stands on its postnummer's
      // label point, not where the radio is: it is never an endpoint. It
      // keeps its popup, and a click on it picks nothing.
      if (on && !m.approx) {
        mk.unbindPopup();
        mk.on('click', onProfileMarkerPick);
      } else if (!mk.getPopup() && typeof m.popupFn === 'function') {
        mk.bindPopup(m.popupFn(), { maxWidth: 280 });
      }
    }
  }

  function onProfileMarkerPick(e) {
    var mk = e && e.target;
    if (!profileArm || !mk) return;
    L.DomEvent.stopPropagation(e);
    var ll = mk.getLatLng();
    var ref = window.TerrainProfile.markerRef(mk._nodeKey, ll.lat, ll.lng, profileIsNode);
    if (ref) profilePick(ref);
  }

  function onProfileMapClick(e) {
    if (!profileArm || !e || !e.latlng) return;
    var ref = window.TerrainProfile.pointRef(e.latlng.lat, e.latlng.lng);
    if (ref) profilePick(ref);
  }

  function onProfilePointerMove(e) {
    if (!profileArm || !profileAnchor || !e || !e.latlng) return;
    var pts = [profileAnchor, [e.latlng.lat, e.latlng.lng]];
    if (profileGhost) { profileGhost.setLatLngs(pts); return; }
    profileGhost = L.polyline(pts, { className: 'tp-path-ghost', interactive: false, weight: 2, dashArray: '6 6' }).addTo(map);
  }

  function profilePick(ref) {
    var tool = ensureProfileTool();
    if (!tool) return;
    if (profileMoving) {
      // #721: only this end changes; the tool redraws through
      // onEndpointsChange and measures once.
      var moveSide = profileMoving;
      profileDisarm();
      if (tool.moveEndpoint(moveSide, ref)) profileKeepInView();
      return;
    }
    var side = profileArm === 'b' ? 'b' : 'a';
    tool.setEndpoint(side, ref);
    if (side === 'a') {
      profileAnchor = profileRefLatLng(ref);
      profileArm = 'b';
      profileShowHint('Now pick the other end: a node marker or any point.');
      profileSyncButton();
    } else {
      profileDisarm();
    }
    profileDrawLine();
    if (side === 'b') profileKeepInView();
  }

  /* profileArmFor arms the one picker for an end. With `move` it replaces
   * that end of an open measurement (#721) and the other end anchors the
   * preview line; without it, it is the first pick of a new one. */
  function profileArmFor(side, move) {
    var tool = ensureProfileTool();
    if (!tool) return;
    reachPutAway(); // #941: one map tool at a time
    timeMachinePutAway(); // #1038 M5: and so is the time machine
    // Re-arming (Move A while Move B was armed) must not stack listeners.
    if (profileArm && map) {
      map.off('click', onProfileMapClick);
      map.off('mousemove', onProfilePointerMove);
    }
    profileClearGhost();
    profileArm = side;
    profileMoving = move ? side : null;
    if (move) profileAnchor = profileRefLatLng(tool.getState()[side === 'a' ? 'b' : 'a']);
    if (map) {
      map.getContainer().classList.add('tp-picking');
      map.on('click', onProfileMapClick);
      map.on('mousemove', onProfilePointerMove);
    }
    profileSyncPickers();
    profileSyncButton();
    profileShowHint(move
      ? 'Pick the new position for ' + side.toUpperCase() + ': a node marker or any point. Escape or Move '
        + side.toUpperCase() + ' again cancels.'
      : side === 'a'
        ? 'Pick the first end: a node marker or any point.'
        : 'Now pick the other end: a node marker or any point.');
  }

  function profileDisarm() {
    if (!profileArm) return;
    profileArm = null;
    profileAnchor = null;
    profileMoving = null;
    // The panel's Move button goes back up; cancelMove calls back here and
    // returns at once, since the picker is already disarmed.
    if (profileTool && profileTool.movingSide()) profileTool.cancelMove();
    if (map) {
      map.getContainer().classList.remove('tp-picking');
      map.off('click', onProfileMapClick);
      map.off('mousemove', onProfilePointerMove);
    }
    profileSyncPickers();
    profileSyncButton();
    profileHideHint();
    profileClearGhost();
  }

  function profileClearGhost() {
    if (profileGhost && map) { try { map.removeLayer(profileGhost); } catch (_) {} }
    profileGhost = null;
  }

  /* #781: the point under the chart cursor, as a dot on the drawn path. One
   * circle marker, made on first use and moved after that; hidden by
   * taking it off the map. The fraction is interpolated between the line's
   * own ends in the projection Leaflet draws it in, so the dot sits on it. */
  function profileCursorAt(p) {
    if (!p || !profileLine || !map || !window.TerrainProfileCursor) { profileHideCursorDot(); return; }
    var ll = profileLine.getLatLngs();
    var at = window.TerrainProfileCursor.latLonAt([ll[0].lat, ll[0].lng], [ll[1].lat, ll[1].lng], p.t);
    // No colour options: fill and stroke come from --tp-cursor-dot in
    // style.css, like the path line's own.
    if (!profileCursorDot) profileCursorDot = L.circleMarker(at, { className: 'tp-cursor-dot', radius: 6, weight: 2, fillOpacity: 1, interactive: false });
    else profileCursorDot.setLatLng(at);
    if (!map.hasLayer(profileCursorDot)) profileCursorDot.addTo(map);
  }

  function profileHideCursorDot() {
    if (profileCursorDot && map && map.hasLayer(profileCursorDot)) map.removeLayer(profileCursorDot);
  }

  function profileClearLine() {
    profileClearGhost();
    profileClearFirstEnd();
    profileHideCursorDot();
    profileCursorDot = null;
    profileDrag = null;
    if (profileLine && map) { try { map.removeLayer(profileLine); } catch (_) {} }
    profileLine = null;
    if (profileMastHint) profileMastHint.clear();
    ['a', 'b'].forEach(function (side) {
      if (profileEnds[side] && map) { try { map.removeLayer(profileEnds[side]); } catch (_) {} }
      profileEnds[side] = null;
    });
  }

  /* profileDrawLine puts the measured path and its two draggable ends on the
   * map, updating the layers in place when they already exist — a drop
   * redraws from inside the marker's own dragend. */
  function profileDrawLine() {
    if (!map || !profileTool) { profileClearLine(); return; }
    var st = profileTool.getState();
    var a = profileRefLatLng(st.a), b = profileRefLatLng(st.b);
    if (!a || !b) { profileClearLine(); if (a) profileShowFirstEnd(a); return; }
    profileClearGhost();
    profileClearFirstEnd();
    // No `color` option: the stroke comes from --los-line in style.css, so
    // the line follows the theme and the customizer like everything else.
    if (profileLine) profileLine.setLatLngs([a, b]);
    else profileLine = L.polyline([a, b], { className: 'tp-path-line', interactive: false, weight: 3 }).addTo(map);
    profileEndMarker('a', a);
    profileEndMarker('b', b);
    if (profileMastHint) profileMastHint.update(a, b);
  }

  /* #839 §1: the first end, on the map as soon as it is picked. The ghost
   * line follows a mouse only, so on a touch screen nothing else says what
   * the second tap measures from. Not interactive: a tap on it falls
   * through to the map, and the draggable A/B ends take over once B is
   * picked. */
  function profileShowFirstEnd(ll) {
    if (!map) return;
    profileFirstEnd = L.marker(ll, {
      // Static markup, no interpolation.
      icon: L.divIcon({ className: 'tp-end-marker tp-end-marker-a tp-end-first',
        html: '<span class="tp-end-dot">A</span>', iconSize: [48, 48], iconAnchor: [24, 24] }),
      interactive: false, keyboard: false, zIndexOffset: 2000,
    }).addTo(map);
    var icon = profileFirstEnd.getElement();
    if (icon) {
      icon.setAttribute('data-testid', 'tp-end-first');
      icon.setAttribute('aria-hidden', 'true');
    }
  }

  function profileClearFirstEnd() {
    if (profileFirstEnd && map) { try { map.removeLayer(profileFirstEnd); } catch (_) {} }
    profileFirstEnd = null;
  }

  // ── #721: drag an end ──
  // Dragging only moves the marker and the line on the map: no request, no
  // panel work. The drop resolves the end once (a node marker under it, or
  // the free point) and the tool measures once, debounced.
  function profileEndMarker(side, ll) {
    var mk = profileEnds[side];
    if (mk) { if (!(profileDrag && profileDrag.side === side)) mk.setLatLng(ll); return; }
    var tag = side.toUpperCase();
    mk = L.marker(ll, {
      // Static markup, no interpolation: the tag is 'A' or 'B'.
      icon: L.divIcon({ className: 'tp-end-marker tp-end-marker-' + side,
        html: '<span class="tp-end-dot">' + tag + '</span>', iconSize: [48, 48], iconAnchor: [24, 24] }),
      draggable: true, autoPan: true, zIndexOffset: 2000,
      title: 'Drag to move ' + tag + '. Drop on a node marker to use that node.',
    }).addTo(map);
    var icon = mk.getElement();
    if (icon) {
      icon.setAttribute('aria-label', 'Endpoint ' + tag + ', drag to move');
      icon.setAttribute('data-testid', 'tp-end-marker-' + side);
    }
    mk.on('dragstart', function () { onProfileDragStart(side); });
    mk.on('drag', function () { onProfileDrag(side); });
    mk.on('dragend', function () { onProfileDragEnd(side); });
    profileEnds[side] = mk;
  }

  function onProfileDragStart(side) {
    var mk = profileEnds[side];
    if (!mk) return;
    // A drag replaces whatever the picker was waiting for.
    profileDisarm();
    profileDrag = { side: side };
    map.getContainer().classList.add('tp-dragging');
    profileShowHint('Drop ' + side.toUpperCase() + ' on a node marker or any point. Escape cancels.');
  }

  function onProfileDrag(side) {
    var mk = profileEnds[side], other = profileEnds[side === 'a' ? 'b' : 'a'];
    if (!profileDrag || !mk || !other || !profileLine) return;
    var pts = [mk.getLatLng(), other.getLatLng()];
    profileLine.setLatLngs(side === 'a' ? pts : pts.reverse());
  }

  function onProfileDragEnd(side) {
    var drag = profileDrag, mk = profileEnds[side];
    profileDrag = null;
    if (map) map.getContainer().classList.remove('tp-dragging');
    profileHideHint();
    if (!drag || !mk || !profileTool) return;
    var ll = mk.getLatLng();
    var at = map.latLngToContainerPoint(ll);
    var moved = profileTool.moveEndpoint(side, window.TerrainProfile.snapEndpoint(
      { x: at.x, y: at.y, lat: ll.lat, lon: ll.lng }, profileSnapCandidates(), PROFILE_SNAP_PX, profileIsNode));
    // A refused drop (onto the other end) is redrawn from the unchanged
    // state, which puts the marker back; a snapped one moves onto its node
    // through onEndpointsChange.
    if (!moved) profileDrawLine();
  }

  /* profileSnapCandidates lists the node markers drawn on screen right now
   * (approximate observer markers excluded):
   * one pass over the rendered markers, once per drop. A marker folded into
   * a cluster has no icon and cannot be dropped on. */
  function profileSnapCandidates() {
    var out = [];
    for (var i = 0; i < _currentMarkerData.length; i++) {
      // #1122: never snap onto an approximate (postnummer) observer marker.
      if (_currentMarkerData[i].approx) continue;
      var mk = _currentMarkerData[i]._leafletMarker;
      if (!mk || !mk._icon || !mk._nodeKey) continue;
      var ll = mk.getLatLng(), p = map.latLngToContainerPoint(ll);
      out.push({ x: p.x, y: p.y, key: mk._nodeKey, lat: ll.lat, lon: ll.lng });
    }
    return out;
  }

  /* profileCancelDrag is Escape mid-drag: the end goes back where it was
   * and nothing is measured. Re-enabling the handler ends Leaflet's live
   * drag; it unhooks the marker before it does, so no dragend reaches
   * onProfileDragEnd and the redraw from the unchanged state happens here. */
  function profileCancelDrag() {
    var drag = profileDrag;
    if (!drag) return;
    profileDrag = null;
    var mk = profileEnds[drag.side];
    if (mk && mk.dragging) { mk.dragging.disable(); mk.dragging.enable(); }
    if (map) map.getContainer().classList.remove('tp-dragging');
    profileHideHint();
    profileDrawLine();
  }

  function onProfileToggle() {
    var tool = ensureProfileTool();
    if (!tool) return;
    if (profileArm) { profileDisarm(); return; }
    if (tool.isOpen()) { tool.close(); return; }
    profileArmFor('a');
  }

  function buildProfileToggle() {
    var wrap = document.getElementById('map-wrap');
    if (!wrap || profileBtn) return;
    profileBtn = document.createElement('button');
    profileBtn.type = 'button';
    profileBtn.id = 'mapProfileToggle';
    profileBtn.className = 'map-profile-toggle';
    profileBtn.setAttribute('data-testid', 'map-profile-toggle');
    profileBtn.setAttribute('aria-pressed', 'false');
    profileBtn.setAttribute('aria-label', 'Path profile');
    profileBtn.title = 'Path profile — terrain, line of sight and Fresnel zone';
    profileBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-ruler"/></svg>';
    profileBtn.addEventListener('click', onProfileToggle);
    wrap.appendChild(profileBtn);
    profileHintEl = document.createElement('div');
    profileHintEl.className = 'map-profile-hint';
    profileHintEl.setAttribute('data-testid', 'map-profile-hint');
    profileHintEl.setAttribute('role', 'status');
    profileHintEl.hidden = true;
    wrap.appendChild(profileHintEl);
  }

  // initProfileTool waits for the client config, then offers the tool and
  // restores a #/map?profile=… link. Without the config block it does
  // nothing at all — no button, no listener, no request.
  async function initProfileTool() {
    const alive = mapToken();
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    if (!alive() || !profileOffered()) return;
    buildProfileToggle();
    var qs = (location.hash || '').split('?')[1] || '';
    var st = window.TerrainProfile.parseState(qs);
    if (!st) {
      // #681 M5: node detail sends profile=<one key> — A is that node, and
      // the picker is armed for B, exactly as if A had just been clicked.
      var start = window.TerrainProfile.parseStart(qs);
      if (!start) { if (window.TerrainProfile.invalidLink(qs)) profileBadLink(); return; }
      if (!ensureProfileTool()) return;
      await profileLoadExtraNode(start.pubkey);
      if (!alive() || !ensureProfileTool()) return;
      profileStartAt(start, typeof parseViewportHash === 'function' && !!parseViewportHash(location.hash));
      return;
    }
    var tool = ensureProfileTool();
    if (!tool) return;
    timeMachinePutAway(); // #1038 M5: one map tool at a time
    tool.setState(st);
    profileDrawLine();
    profileFitPath();
  }

  /* profileStartAt starts a measurement from node detail's half link or
   * the Map popup (#959): start is A, the picker is armed for B, exactly as
   * if A had just been clicked, and the map centres on A at street zoom
   * (#1033): PROFILE_START_ZOOM, or closer when the view already is. With
   * keepZoom (a link that names its own lat/lon/zoom) the zoom stays. */
  function profileStartAt(start, keepZoom) {
    profileArmFor('a');
    profilePick(start);
    if (!profileAnchor || !map) return;
    var zoom = keepZoom ? map.getZoom() : Math.max(map.getZoom(), PROFILE_START_ZOOM);
    // A zoom change jumps, as profileFitPath does: Leaflet starts an
    // animated zoom on the next frame, after profileLinkMove has looked, so
    // its moveend would be saved as the viewer's view (#794). A pan at the
    // same zoom animates as before.
    profileLinkMove(function () { map.setView(profileAnchor, zoom, zoom === map.getZoom() ? {} : { animate: false }); });
  }

  /* profileBadLink answers a link whose profile cannot be read (#839 §7),
   * such as /p?profile=garbage after its handoff: the junk leaves the
   * address bar (no history entry), and the hint says what happened until
   * the next tap on the map or the ruler. */
  function profileBadLink() {
    try {
      history.replaceState(history.state, '', location.pathname + location.search
        + window.TerrainProfile.withProfileParams(location.hash, {}));
    } catch (_) { /* the notice still shows */ }
    profileShowHint('This profile link is invalid, so no profile was opened. Use the ruler to measure a path.', true);
    if (map) map.once('click', function () { if (!profileArm) profileHideHint(); });
  }

  /* profileFitPath brings a profile opened from the URL (a deep link or a
   * /p handoff) into view above the panel (#746): someone who receives a
   * link sees where the path is, not their own last view. Once, when the
   * link is opened: a move or a pan afterwards is the viewer's own view.
   * A node end the Map page's list does not hold has no position here, and
   * the stored view stays.
   *
   * The fit itself is never saved as the viewer's view (#765): a later
   * plain #/map or a reload opens their own view again. */
  function profileFitPath() {
    var st = profileTool && profileTool.getState();
    var a = st && profileRefLatLng(st.a), b = st && profileRefLatLng(st.b);
    if (!map || !a || !b || !(profileTool && profileTool.el())) return;
    var pad = profileFitPad();
    profileLinkMove(function () {
      map.fitBounds(L.latLngBounds([a, b]), Object.assign(pad, { maxZoom: PROFILE_FIT_MAX_ZOOM, animate: false }));
    });
  }

  /* profileFitPad is the fitBounds padding that keeps a path clear of the
   * panel as it is laid out now: at the bottom, reserved at the height it
   * may grow to (#765), or docked at the right on a short landscape screen
   * (#839 §2), and clear of the map's own buttons on either side. The panel
   * says which through its CSS variables. */
  function profileFitPad() {
    var TP = window.TerrainProfile;
    var size = map.getSize();
    // How far the buttons reach in from each side; one wide across the
    // middle (the attribution) counts for neither.
    var left = 0, right = 0;
    profileControlBoxes().forEach(function (b) {
      if (b.right < size.x / 2) left = Math.max(left, b.right);
      else if (b.left > size.x / 2) right = Math.max(right, size.x - b.left);
    });
    var panel = profileTool && profileTool.el();
    if (!panel || !panel.classList.contains('is-open')) return TP.fitPadding(size.y, 0, NaN, left, right);
    var cs = getComputedStyle(panel);
    var px = function (name) { return parseFloat(cs.getPropertyValue(name)); };
    if (cs.getPropertyValue('--tp-dock').trim() === 'right') return TP.fitPaddingBeside(size.x, panel.offsetWidth, left);
    // A compact bar or a folded head does not grow; the full panel grows
    // to its cap once the chart arrives (#765).
    var cap = panel.classList.contains('tp-compact') || panel.classList.contains('tp-folded') ? panel.offsetHeight
      : TP.panelCap(size.y, px('--tp-panel-max-h'), px('--tp-map-keep'), px('--tp-panel-min-h'));
    return TP.fitPadding(size.y, panel.offsetHeight, cap, left, right);
  }

  /* profileControlBoxes are the boxes of the buttons over the map (zoom,
   * layers, the ruler, the settings toggle and the open Map Controls), in
   * map container pixels: an end under one cannot be seen, and the fit
   * keeps clear of them. Read on a pick or a fold only, never per frame. */
  function profileControlBoxes() {
    var wrap = map && map.getContainer().parentNode;
    if (!wrap) return [];
    var m = map.getContainer().getBoundingClientRect();
    var els = wrap.querySelectorAll('.leaflet-control-container .leaflet-control, .map-profile-toggle, .map-controls-toggle, .map-controls');
    var out = [];
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width && r.height) out.push({ left: r.left - m.left, top: r.top - m.top, right: r.right - m.left, bottom: r.bottom - m.top });
    }
    return out;
  }

  /* profileKeepInView brings both ends back into view when one is hidden
   * — under the panel, off the map or under a map button (#839 §2, §3):
   * an end clicked low on the map that the panel then opens over. It moves
   * nothing while both can be seen, and never zooms in past the viewer's
   * own zoom. The viewer's own pick moved the map, so the view is theirs
   * and is saved as usual (unlike a link's fit, #765). */
  function profileKeepInView() {
    var st = profileTool && profileTool.getState();
    var a = st && profileRefLatLng(st.a), b = st && profileRefLatLng(st.b);
    if (!map || !a || !b) return;
    var pad = profileFitPad();
    var size = map.getSize();
    var pts = [a, b].map(function (ll) { var p = map.latLngToContainerPoint(ll); return { x: p.x, y: p.y }; });
    if (window.TerrainProfile.endsVisible(pts, { x: size.x, y: size.y }, pad, profileControlBoxes())) return;
    map.fitBounds(L.latLngBounds([a, b]), Object.assign(pad, { maxZoom: map.getZoom() }));
  }

  /* profileLinkMove makes one map move on behalf of a profile link and keeps
   * it out of the viewer's stored view (#765, #794). Leaflet ends every
   * move with exactly one moveend: inside the call when it does not
   * animate (or the jump is too far to animate), or when the animation
   * ends — a drag or map.remove() stops it early, and that still fires
   * moveend. So an animated pan releases the guard on its own moveend, not
   * when the call returns: it would otherwise be saved after all.
   *
   * Only that moveend (#817). Another can come first: setView stops a
   * running animation (drag inertia) with a moveend inside the call, and
   * an invalidateSize() mid-pan fires one while the pan still runs. So the
   * listener goes on after the call, and a moveend while the pan animation
   * is still in progress is not the pan's. Leaflet clears _inProgress
   * before the pan's own moveend. The save handler was registered first,
   * so it still sees the guard. */
  function profileLinkMove(move) {
    profileFitting = true;
    move();
    if (!profilePanAnimating()) { profileFitting = false; return; }
    map.on('moveend', function release() {
      if (profilePanAnimating()) return;
      map.off('moveend', release);
      profileFitting = false;
    });
  }

  function profilePanAnimating() {
    return !!(map && map._panAnim && map._panAnim._inProgress);
  }

  // ── #1038 M5: the time machine (public/map-timemachine.js) ──
  // The module owns its button, panel, markers and link params; the map
  // lends it the map, its role filters and colours, and hides its own
  // markers while it is open (.tm-active on #map-wrap). It is one of the
  // map tools, one at a time (#941): opening it puts the Predicted reach
  // away, and the reach or the Path profile puts it away. While the Path
  // profile picks or is open, its button is hidden (style.css), so it
  // cannot be opened over the profile either: the profile keeps a fitted
  // path clear of the buttons on the left, and this one beside the zoom
  // buttons would make that strip about twice as wide, too wide for the
  // profile panel docked beside it on a short landscape screen (#839 §2,
  // §3).
  var timeMachine = null;

  function timeMachinePutAway() {
    if (timeMachine && timeMachine.isOpen()) timeMachine.close();
  }

  function initTimeMachine(urlParams) {
    var TM = window.MapTimeMachine;
    var wrap = document.getElementById('map-wrap');
    if (!TM || !map || !wrap || timeMachine) return;
    timeMachine = TM.create({
      L: L,
      map: map,
      mount: wrap,
      fetchData: function () { return api('/nodes/timeline', { ttl: 60000 }); },
      roleEnabled: function (role) { return filters[role] !== false; },
      roleColor: function (role) { return ROLE_COLORS[role]; },
      roleLabel: function (role) { return ROLE_LABELS[role]; },
      // #1038 M6, #1460: the whole network's timelapse GIF of the step, the
      // foreign toggle and the ticked roles (public/node-share.js).
      timelapseLink: function (q) { return window.GrowthShare ? window.GrowthShare.timelapseLink({ scope: 'all', step: q.step, foreign: q.foreign, roles: q.roles, days: q.days }) : null; },
      writeLink: function (st) {
        try {
          history.replaceState(history.state, '', location.pathname + location.search + TM.withLinkParams(location.hash, st));
        } catch (_) { /* the view still works without its link */ }
      },
      onOpen: function () {
        wrap.classList.add('tm-active');
        reachPutAway();
      },
      onClose: function () { wrap.classList.remove('tm-active'); }
    });
    timeMachine.addToggle();
    var link = TM.parseLink(urlParams.toString());
    if (link) timeMachine.open(link);
  }

  function destroyTimeMachine() {
    if (timeMachine) timeMachine.destroy();
    timeMachine = null;
  }

  // ── #941: Predicted reach (public/coverage.js) ──
  // The tool owns its button, panel, layer and link; the map lends it the
  // map, the node names, and keeps it apart from the Path profile: one map
  // tool at a time, so their pickers and panels never meet.
  var reachTool = null;

  async function initReachTool() {
    const alive = mapToken();
    try { if (window.MeshConfigReady) await window.MeshConfigReady; } catch (_) {}
    var pr = window.PredictedReach;
    if (!alive() || !map || reachTool || !pr || !pr.offered(window.MC_COVERAGE_CFG)) return;
    reachTool = pr.create({
      map: map,
      mount: document.getElementById('map-wrap'),
      cfg: window.MC_COVERAGE_CFG,
      // #968 M3: the viewer's default environment loss (Customize → Display).
      viewerSettings: function () { return window.SITE_CONFIG && window.SITE_CONFIG.reach; },
      dhm: window.MC_DHM_CFG,
      resolveNode: profileResolveNode,
      onArm: reachPutOthersAway,
      onOpen: reachPutOthersAway,
      linkMove: profileLinkMove
    });
    var qs = (location.hash || '').split('?')[1] || '';
    var st = pr.parseState(qs);
    if (st) {
      if (st.at.kind === 'node') await profileLoadExtraNode(st.at.pubkey);
      if (alive() && reachTool) reachTool.open(st, { fit: true });
    }
  }

  function reachPutProfileAway() {
    profileDisarm();
    if (profileTool && profileTool.isOpen()) profileTool.close();
  }

  function reachPutOthersAway() {
    reachPutProfileAway();
    timeMachinePutAway(); // #1038 M5
  }

  function reachPutAway() {
    if (!reachTool) return;
    reachTool.disarm();
    if (reachTool.isOpen()) reachTool.close();
  }

  function destroyReachTool() {
    if (reachTool) reachTool.destroy();
    reachTool = null;
  }

  function destroyProfileTool() {
    profileDisarm();
    profileClearLine();
    if (profileKeyHandler) document.removeEventListener('keydown', profileKeyHandler);
    profileKeyHandler = null;
    if (profileTool) profileTool.destroy();
    profileTool = null;
    profileMastHint = null;
    profileExtraNode = null;
    profileBtn = null;
    profileHintEl = null;
  }

  function destroy() {
    // #123: make every pending response and timer of this mount inert.
    mapGeneration++;
    mapTimers.forEach(clearTimeout);
    mapTimers.clear();
    clearTimeout(_zoomResizeTimer);
    nodesLoadPromise = null;
    if (areaNodesHandler) AreaFilter.offChange(areaNodesHandler);
    if (areaOutlineHandler) AreaFilter.offChange(areaOutlineHandler);
    areaNodesHandler = areaOutlineHandler = null;
    if (dagiChangeHandler) DagiFilter.offChange(dagiChangeHandler);
    dagiChangeHandler = null;
    if (window.DagiFilter) DagiFilter.release(document.getElementById('mapDagiFilter'));
    if (dagiOutline) dagiOutline.clear();
    dagiOutline = null;
    if (linkOutline) linkOutline.clear();
    linkObserverId = linkObserver = linkOutline = linkAreaBounds = null;
    areaBoundaryPending = false;
    dagiLinkSlot = false;
    // #123: one theme observer and tile-provider listener per mount; before
    // this every mount added both for good, and each kept setting URLs on
    // its removed map's tile layer.
    if (mapThemeObs) mapThemeObs.disconnect();
    if (tileProviderHandler) window.removeEventListener('mc-tile-provider-changed', tileProviderHandler);
    if (approxOrientationHandler) window.removeEventListener('orientationchange', approxOrientationHandler);
    approxOrientationHandler = null;
    mapThemeObs = tileProviderHandler = null;
    if (creditObs) creditObs.disconnect();
    creditObs = null;
    if (liftedBadge) liftedBadge.destroy();
    liftedBadge = null;
    if (wsHandler) offWS(wsHandler);
    wsHandler = null;
    // #1771 review fix: invalidate the Important Links overlay's in-flight
    // requests/timer BEFORE nulling `map` — loadTopRoutes's post-await guard
    // checks `!map`, but the generation bump here also protects the window
    // between now and that check for a request that resumes mid-teardown.
    invalidateTopRoutesRequests();
    topRoutesLayer = null;
    topRoutesPopupLine = null;
    topRoutesRedrawHeld = false;
    // #1197 M3: drop an answer still on its way; the layer goes with the map.
    approxGroup = null; // nothing to restore: the map goes
    approxRowBox = null;
    approxSheet = null;
    if (approxOverlay) approxOverlay.clear();
    approxOverlay = null;
    topRoutesEdges = null;
    // The time machine owns a canvas and must dispose it and its paths
    // while Leaflet's map is still alive (#1414).
    destroyTimeMachine();
    if (map) {
      // Leaflet 1.9.4 ends an animated zoom from a 250 ms setTimeout that
      // remove() does not cancel; it then reads the removed map pane
      // ("_leaflet_pos"). With the flag cleared that callback returns early.
      map._animatingZoom = false;
      map.remove();
      map = null;
    }
    markerLayer = null;
    clusterGroup = null;
    _clusterAdd = null;
    _renderQueued = false;
    _currentMarkerData = [];
    routeLayer = null;
    if (heatLayer) { heatLayer = null; }
    routeViewOpen = false;
    geoFilterLayer = null;
    selectedReferenceNode = null;
    neighborPubkeys = null;
    delete window._mapSelectRefNode;
    delete window._mapGetNeighborPubkeys;
    destroyProfileTool();
    destroyReachTool();
  }

  // While a route view is open the layer is built but left off the map
  // (#929; see hideRouteViewOverlays).
  function toggleHeatmap(on) {
    if (!on || !map) {
      if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; window._meshcoreHeatLayer = null; }
      return;
    }
    const points = nodes
      .filter(n => n.lat != null && n.lon != null)
      .map(n => {
        const weight = n.advert_count || 1;
        return [n.lat, n.lon, weight];
      });
    if (!points.length || typeof L.heatLayer !== 'function') return;
    var savedOpacity = parseFloat(localStorage.getItem('meshcore-heatmap-opacity'));
    if (isNaN(savedOpacity)) savedOpacity = 0.25;
    // Update existing layer data without recreating (avoids opacity flash).
    // leaflet.heat redraws through this._map, so a layer a route view took
    // off the map is rebuilt off the map instead (#929).
    if (heatLayer && map.hasLayer(heatLayer)) {
      heatLayer.setLatLngs(points);
      return;
    }
    heatLayer = L.heatLayer(points, HeatGradient.options());
    // Set opacity on canvas BEFORE it's visible — hook the 'add' event
    heatLayer.on('add', function() {
      var canvas = heatLayer._canvas || (heatLayer.getContainer && heatLayer.getContainer());
      if (canvas) canvas.style.opacity = savedOpacity;
    });
    if (!routeViewOpen) heatLayer.addTo(map);
    window._meshcoreHeatLayer = heatLayer;
  }

  let _themeRefreshHandler = null;
  let _heatUnwatch = null;

  // ─── Important Links (B-weighted top-routes overlay, issue #672 / D) ─────────
  // A public, user-facing overlay that draws the most IMPORTANT affinity links on the map, weighted by the
  // #672 repeater-usefulness axes. It joins the loaded `nodes` array (coords +
  // per-node usefulness/bridge/redundancy/traffic scores from /api/nodes) with
  // the public neighbor-graph edges, ranks by a chosen axis, and draws the
  // top-N as weighted polylines so terrain-level chokepoints (the sole link
  // across a valley) stand out geographically.
  const TOP_ROUTES_AXES = {
    usefulness: 'usefulness_score',
    bridge: 'bridge_score',
    redundancy: 'redundancy_score',
    traffic: 'traffic_share_score',
  };

  // #1886 "Colour by: How often" bands of an edge's score. The score is how
  // many times the two were heard as neighbours times how recently
  // (NeighborEdge.Score in cmd/server/neighbor_graph.go), not a certainty,
  // so the words are about how often. The borders live here only; the
  // colours and dash patterns are the CSS classes mc-imp-link-<id>.
  const LINK_OFTEN_BANDS = [
    { id: 'often', min: 0.6, label: 'Often heard' },
    { id: 'sometimes', min: 0.3, label: 'Sometimes' },
    { id: 'rarely', min: -Infinity, label: 'Rarely' },
  ];
  const TOP_ROUTES_COLOURS = ['importance', 'often'];

  function linkOftenBand(score) {
    const s = Number(score);
    const v = isFinite(s) ? s : 0;
    for (let i = 0; i < LINK_OFTEN_BANDS.length; i++) if (v >= LINK_OFTEN_BANDS[i].min) return LINK_OFTEN_BANDS[i];
    return LINK_OFTEN_BANDS[LINK_OFTEN_BANDS.length - 1];
  }

  // #2081: the line under the legend when every link drawn, or nearly every
  // one (at least 95 %: the phone's 199 of 200 looks the same), is in one
  // band. Picked by importance, the links with a whole country in view are
  // all or nearly all often heard; zooming in shows weaker ones only while
  // the slider's number is reached (otherwise every link in view is drawn
  // already). '' when no band holds 95 % of the links drawn, or none is drawn.
  const ONE_BAND_WORDS = { often: 'often heard', sometimes: 'sometimes heard', rarely: 'rarely heard' };
  const ONE_BAND_NEARLY_PCT = 95;
  function topRoutesOneBandText(top, topN) {
    if (!top || !top.length) return '';
    const count = {};
    top.forEach(t => { const id = linkOftenBand(t.edge.score).id; count[id] = (count[id] || 0) + 1; });
    const id = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    const n = top.length, all = count[id] === n;
    if (!all && count[id] * 100 < ONE_BAND_NEARLY_PCT * n) return ''; // in whole numbers, so exactly 95 % counts
    const words = ONE_BAND_WORDS[id];
    let text = all ? (n === 1 ? 'The one link shown is ' + words + '.' : 'All ' + n + ' links shown are ' + words + '.')
      : 'Nearly all of the ' + n + ' links shown are ' + words + '.';
    if (id === 'often' && n >= topN) text += ' Zoom in to see links heard less often.';
    return text;
  }

  function topRoutesColourOf(v) {
    return TOP_ROUTES_COLOURS.indexOf(v) !== -1 ? v : 'importance';
  }

  // The legend's rows: each band's line drawn with the map's own classes.
  function topRoutesLegendHtml() {
    return LINK_OFTEN_BANDS.map(b => '<li><svg width="30" height="10" aria-hidden="true">' +
      '<line class="mc-imp-link-edge" x1="3" y1="5" x2="27" y2="5" stroke-width="6"/>' +
      '<line class="mc-imp-link-' + b.id + '" x1="3" y1="5" x2="27" y2="5" stroke-width="3"/></svg>' +
      '<span>' + b.label + '</span></li>').join('');
  }

  function syncTopRoutesColourControls() {
    document.querySelectorAll('#mcTopRoutesColour .btn').forEach(b => {
      const on = b.dataset.colour === topRoutesColour;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const legend = document.getElementById('mcTopRoutesLegend');
    if (legend) legend.hidden = topRoutesColour !== 'often';
  }

  // links=<colour> while the overlay is on, so the view can be shared
  // (AGENTS.md: Deep Linking); none while it is off.
  function syncTopRoutesHash() {
    if (!window.URLState) return;
    const on = !!document.getElementById('mcTopRoutes')?.checked;
    const next = URLState.updateHashParams({ links: on ? topRoutesColour : null }, location.hash);
    if (next === location.hash) return;
    try { history.replaceState(history.state, '', location.pathname + location.search + next); } catch (e) { /* Safari throttles replaceState */ }
  }

  // #1976: the links shown at the start. Top 50 by importance all land in
  // "Often heard", so by how often the start is 200, enough to reach all three
  // colours. A number the reader has chosen is never replaced.
  const TOP_ROUTES_START_N = { importance: 50, often: 200 };

  function syncTopRoutesStartN() {
    if (topRoutesNChosen) return;
    const n = String(TOP_ROUTES_START_N[topRoutesColour] || 50);
    const slider = document.getElementById('mcTopRoutesN');
    const val = document.getElementById('mcTopRoutesNVal');
    if (slider) slider.value = n;
    if (val) val.textContent = n;
  }

  function setTopRoutesColour(v) {
    topRoutesColour = topRoutesColourOf(v);
    localStorage.setItem('meshcore-top-routes-colour', topRoutesColour);
    syncTopRoutesColourControls();
    syncTopRoutesStartN();
    syncTopRoutesHash();
    if (topRoutesEdges && document.getElementById('mcTopRoutes')?.checked) renderTopRoutes();
  }

  // One sentence of what the score is built from.
  function topRoutesOftenPopupHtml(band, nameA, nameB, e) {
    const count = Number(e.weight);
    const score = Number(e.score);
    return '<b>' + band.label + '</b><br>' +
      escapeHtml(nameA) + ' ↔ ' + escapeHtml(nameB) + '<br>' +
      'Built from how many times these two were heard as neighbours' + (isFinite(count) && e.weight != null ? ' (' + count + ')' : '') +
      ' and how recently: score ' + (isFinite(score) ? score.toFixed(3) : '—') + '.' +
      (e.avg_snr != null && isFinite(Number(e.avg_snr)) ? '<br>Avg SNR: ' + Number(e.avg_snr).toFixed(1) + ' dB' : '');
  }

  // A redraw after a pan or zoom waits this long after the last moveend
  // (#1886), so a run of wheel zooms draws once.
  const TOP_ROUTES_MOVE_DEBOUNCE_MS = 150;

  // computeTopRouteEdges is the pure ranking core (no DOM/Leaflet): join edges
  // with node coords + the chosen axis score, compute per-edge importance, and
  // return the top-N drawable edges (both endpoints geo-located). Importance =
  // edge affinity × the mean of the two endpoints' axis score; for axis
  // 'affinity' it is the raw edge affinity. Edges with a missing endpoint coord,
  // or zero importance (e.g. a non-repeater endpoint with no axis score), are
  // dropped. With a view ({ south, west, north, east }) only edges with at
  // least one end in it (its border included) take part, so the top N is of
  // the area on screen (#1886); without one, of the whole mesh.
  function computeTopRouteEdges(edges, nodeList, axis, topN, view) {
    const pos = {}, score = {};
    const scoreField = TOP_ROUTES_AXES[axis]; // undefined for 'affinity'
    (nodeList || []).forEach(n => {
      if (!n || !n.public_key) return;
      const k = n.public_key.toLowerCase();
      if (n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0)) pos[k] = [n.lat, n.lon];
      if (scoreField) score[k] = (n[scoreField] != null ? n[scoreField] : 0);
    });
    const scored = [];
    (edges || []).forEach(e => {
      const a = (e.source || '').toLowerCase();
      const b = (e.target || '').toLowerCase();
      const pa = pos[a], pb = pos[b];
      if (!pa || !pb) return; // need both endpoints on the map
      if (view && !topRoutesInView(pa, view) && !topRoutesInView(pb, view)) return;
      const edgeStrength = e.score != null ? e.score : 0;
      const importance = scoreField
        ? edgeStrength * (((score[a] || 0) + (score[b] || 0)) / 2)
        : edgeStrength;
      if (!(importance > 0)) return;
      scored.push({ a, b, pa, pb, importance, edge: e });
    });
    scored.sort((x, y) => y.importance - x.importance);
    return scored.slice(0, Math.max(0, Math.floor(Number(topN) || 0)));
  }

  function topRoutesInView(p, view) {
    return p[0] >= view.south && p[0] <= view.north && p[1] >= view.west && p[1] <= view.east;
  }

  function clearTopRoutes() {
    if (topRoutesLayer) { map.removeLayer(topRoutesLayer); topRoutesLayer = null; }
    topRoutesPopupLine = null;
    topRoutesRedrawHeld = false;
    // #2081: the one-band line goes with the links it describes; a redraw
    // sets it again.
    const oneBand = document.getElementById('mcTopRoutesOneBand');
    if (oneBand) { oneBand.textContent = ''; oneBand.hidden = true; }
  }

  // Re-read --accent on a theme change and redraw Importance, which is
  // drawn in it. How often is coloured by CSS (#1886) and needs no redraw,
  // which would also close an open link popup.
  function onTopRoutesThemeRefresh() {
    topRoutesAccentCache = '';
    if (topRoutesColour === 'importance' && topRoutesEdges && document.getElementById('mcTopRoutes')?.checked) renderTopRoutes();
  }

  // One timer for the slider and map moves: the last request wins.
  function scheduleTopRoutesRender(ms) {
    clearTimeout(topRoutesRenderTimer);
    topRoutesRenderTimer = setTimeout(renderTopRoutesAfterWait, ms);
  }

  function renderTopRoutesAfterWait() {
    topRoutesRenderTimer = null;
    if (topRoutesPopupLine) { topRoutesRedrawHeld = true; return; }
    renderTopRoutes();
  }

  // moveend (#1886): redraw for the new view from the cached edges; no
  // request. Off, or before the first answer, it does nothing.
  function onTopRoutesMapMove() {
    if (!topRoutesEdges || !document.getElementById('mcTopRoutes')?.checked) return;
    scheduleTopRoutesRender(TOP_ROUTES_MOVE_DEBOUNCE_MS);
  }

  // A popup of one of the drawn links holds the move redraw until it
  // closes: opening it auto-pans the map, and redrawing would remove the
  // line the popup belongs to.
  function onTopRoutesPopup(e) {
    const src = e && e.popup && e.popup._source;
    if (e.type === 'popupopen') {
      topRoutesPopupLine = src && topRoutesLayer && topRoutesLayer.hasLayer(src) ? src : null;
      return;
    }
    if (!src || src !== topRoutesPopupLine) return;
    topRoutesPopupLine = null;
    if (topRoutesRedrawHeld) {
      topRoutesRedrawHeld = false;
      onTopRoutesMapMove();
    }
  }

  // invalidateTopRoutesRequests bumps the generation guard (so any in-flight
  // loadTopRoutes() calls become stale the instant their await resumes — see
  // loadTopRoutes) and clears the Top-N slider's debounce timer. Called on
  // toggle-off and destroy() (#1771 review fix for an async race: toggling
  // the overlay off, then back on, then off again while requests are still
  // in flight must never let a stale response win over a newer one, and
  // destroying the map page must never let a pending response render
  // against it or throw uncaught).
  function invalidateTopRoutesRequests() {
    topRoutesGeneration++;
    if (topRoutesRenderTimer) { clearTimeout(topRoutesRenderTimer); topRoutesRenderTimer = null; }
  }

  async function loadTopRoutes() {
    const myGen = ++topRoutesGeneration;
    try {
      const data = await api('/analytics/neighbor-graph?min_count=1&min_score=0', { ttl: CLIENT_TTL.analyticsRF });
      // #1771 review fix: bail out if superseded by a newer load, if the
      // overlay was toggled off, or if the map page was destroyed while this
      // request was in flight — checked BEFORE touching the DOM/map so a
      // torn-down page is never rendered against. Order matters: `!map` is
      // checked first so a destroyed page needs no live DOM reference at all.
      if (myGen !== topRoutesGeneration || !map) return;
      const cb = document.getElementById('mcTopRoutes');
      if (!cb || !cb.checked) return;
      topRoutesEdges = (data && data.edges) || [];
      renderTopRoutes();
    } catch (err) {
      console.warn('[top-routes] failed to load neighbor graph:', err);
      // Same guard on the failure path: an old request that fails AFTER a
      // newer one already succeeded (or after toggle-off/destroy) must not
      // uncheck the checkbox or clear the layer a newer request just drew.
      if (myGen !== topRoutesGeneration || !map) return;
      const cb = document.getElementById('mcTopRoutes');
      if (cb) cb.checked = false;
      topRoutesEdges = null;
      clearTopRoutes();
    }
  }

  // topRoutesAccent caches --accent (read once, invalidated on theme-refresh)
  // so the slider re-render loop doesn't hit getComputedStyle every frame.
  function topRoutesAccent() {
    if (!topRoutesAccentCache) {
      topRoutesAccentCache = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#4a9eff';
    }
    return topRoutesAccentCache;
  }

  function renderTopRoutes() {
    if (!map || !topRoutesEdges) return;
    clearTopRoutes();
    const axis = (document.getElementById('mcTopRoutesRankBy') || {}).value || 'usefulness';
    const topN = parseInt((document.getElementById('mcTopRoutesN') || {}).value, 10) || 50;
    // Byte Size filter sync: an edge's endpoint is only geo-located
    // in computeTopRouteEdges's pos[] map when it's in the nodeList passed in,
    // so filtering the nodeList here — the same nodePassesByteSizeFilter used
    // by renderMarkers — is enough to make Important Links respect the
    // repeater byte-size filter without touching the ranking core itself.
    const byteFilteredNodes = filters.byteSize === 'all' ? nodes : nodes.filter(n => nodePassesByteSizeFilter(n, filters.byteSize));
    const b = map.getBounds();
    const view = { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
    const top = computeTopRouteEdges(topRoutesEdges, byteFilteredNodes, axis, topN, view);
    // Empty-state hint: the toggle is on but nothing rendered (no link in
    // view, no geo-located endpoints, or the chosen axis has no scores yet).
    const hint = document.getElementById('mcTopRoutesHint');
    if (hint) hint.style.display = top.length ? 'none' : '';
    const oneBand = document.getElementById('mcTopRoutesOneBand');
    if (oneBand) {
      const text = topRoutesColour === 'often' ? topRoutesOneBandText(top, topN) : '';
      if (oneBand.textContent !== text) oneBand.textContent = text;
      oneBand.hidden = !text;
    }
    topRoutesLayer = L.layerGroup();
    if (top.length) {
      const nameByPk = {};
      nodes.forEach(n => { if (n && n.public_key) nameByPk[n.public_key.toLowerCase()] = n.name || n.public_key.slice(0, 8); });
      if (topRoutesColour === 'often') drawTopRoutesOften(top, nameByPk);
      else drawTopRoutesImportance(top, nameByPk, axis);
    }
    topRoutesLayer.addTo(map);
  }

  // "Importance": one accent line per link, wider and stronger the more
  // important it is, relative to the best link drawn.
  function drawTopRoutesImportance(top, nameByPk, axis) {
    const maxImp = top[0].importance || 1;
    const accent = topRoutesAccent();
    top.forEach(t => {
      const rel = maxImp > 0 ? t.importance / maxImp : 0;
      const line = L.polyline([t.pa, t.pb], {
        color: accent,
        weight: 1 + rel * 6,      // 1–7px ∝ importance
        opacity: 0.25 + rel * 0.55 // 0.25–0.8 ∝ importance
      });
      const e = t.edge;
      line.bindPopup('<b>Important link</b><br>' +
        escapeHtml(nameByPk[t.a] || t.a.slice(0, 8)) + ' ↔ ' + escapeHtml(nameByPk[t.b] || t.b.slice(0, 8)) + '<br>' +
        'Importance (' + escapeHtml(axis) + '): ' + t.importance.toFixed(3) + '<br>' +
        'Affinity: ' + (e.score != null ? e.score.toFixed(3) : '—') +
        (e.avg_snr != null ? '<br>Avg SNR: ' + e.avg_snr.toFixed(1) + ' dB' : ''));
      topRoutesLayer.addLayer(line);
    });
  }

  // "How often": every link is a white edge with its band's line on top,
  // the same width for all; rarely heard first, so often heard lies on top.
  // Colour and dash pattern come from the CSS classes.
  function drawTopRoutesOften(top, nameByPk) {
    const rank = t => LINK_OFTEN_BANDS.indexOf(linkOftenBand(t.edge.score));
    top.slice().sort((x, y) => rank(y) - rank(x)).forEach(t => {
      const band = linkOftenBand(t.edge.score);
      const html = topRoutesOftenPopupHtml(band, nameByPk[t.a] || t.a.slice(0, 8), nameByPk[t.b] || t.b.slice(0, 8), t.edge);
      topRoutesLayer.addLayer(L.polyline([t.pa, t.pb], { className: 'mc-imp-link-edge', weight: 7, opacity: 1 }).bindPopup(html));
      topRoutesLayer.addLayer(L.polyline([t.pa, t.pb], { className: 'mc-imp-link-' + band.id, weight: 4, opacity: 1 }).bindPopup(html));
    });
  }
  // ─── End Important Links ─────────────────────────────────────────────────────

  registerPage('map', {
    init: function(app, routeParam) {
      _themeRefreshHandler = () => {
        if (markerLayer) renderMarkers();
        onTopRoutesThemeRefresh();
      };
      window.addEventListener('theme-refresh', _themeRefreshHandler);
      // #914: a theme, customizer or colour-blind preset change that moves
      // the heat gradient rebuilds the layer; no reload.
      _heatUnwatch = HeatGradient.watch(function () {
        if (!heatLayer || !map) return;
        // Rebuild rather than setOptions: leaflet.heat's redraw would throw
        // on a layer a route view took off the map (it reads
        // this._map._animating). toggleHeatmap keeps the new one off the map
        // while the route view is open.
        toggleHeatmap(false); // removes the old layer: one heat canvas, never two
        toggleHeatmap(true);
      });
      return init(app, routeParam);
    },
    destroy: function() {
      if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); _themeRefreshHandler = null; }
      if (_heatUnwatch) { _heatUnwatch(); _heatUnwatch = null; }
      return destroy();
    }
  });

  // ── Marker clustering (issue #1036) ──
  // Wraps Leaflet.markercluster with CoreScope-themed cluster icons + sane perf
  // defaults for large meshes (target: smooth pan/zoom @ 2k nodes on mid mobile).
  function isMobileForClustering() {
    try {
      return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
    } catch (_) { return false; }
  }
  function createClusterGroup() {
    if (typeof L === 'undefined' || typeof L.markerClusterGroup !== 'function') {
      console.warn('[map] L.markerClusterGroup not loaded — clustering disabled');
      return null;
    }
    return keepPopupMarkerShown(L.markerClusterGroup({
      chunkedLoading: true,
      chunkInterval: 100,
      chunkDelay: 25,
      removeOutsideVisibleBounds: true,
      maxClusterRadius: 60,
      spiderfyOnMaxZoom: true,
      spiderfyDistanceMultiplier: 1.5,
      showCoverageOnHover: false,
      zoomToBoundsOnClick: true,
      disableClusteringAtZoom: 16,
      animate: !isMobileForClustering(),
      animateAddingMarkers: false,
      iconCreateFunction: makeClusterIcon,
    }));
  }

  /* #1146: markercluster takes the markers outside its bounds off the map
   * on every move, and on a phone (L.Browser.mobile) those bounds are the
   * view itself, not padded by a screen. A popup taller than the room above
   * its marker (a station photo, the #959 actions) is panned into view with
   * its marker below the edge, and Leaflet's remove handler closed it about
   * 300 ms after the tap. The bounds take in the open popup's marker while
   * it is within a screen of the view, so it stays on the map off screen as
   * it does on a desktop; one more point per move, and a zoom out that
   * clusters it still closes the popup (#979). */
  function keepPopupMarkerShown(group) {
    var bounds = group._getExpandedVisibleBounds;
    if (typeof bounds !== 'function') return group;
    group._getExpandedVisibleBounds = function () {
      var b = bounds.call(this), keep = openPopupMarker();
      if (!keep || b === this._mapBoundsInfinite) return b;
      // At most a screen of grace, as a desktop has (pad(1)): panned
      // further, the marker is culled and its popup closes, and the shown
      // markers stay bounded by the view (review #1168 F1).
      if (!this._map.getBounds().pad(1).contains(keep.getLatLng())) return b;
      return L.latLngBounds(b.getSouthWest(), b.getNorthEast()).extend(keep.getLatLng());
    };
    return group;
  }

  function makeClusterIcon(cluster) {
    var markers = cluster.getAllChildMarkers();
    var counts = { repeater: 0, companion: 0, room: 0, sensor: 0, observer: 0 };
    for (var i = 0; i < markers.length; i++) {
      var r = markers[i]._role || 'companion';
      if (counts[r] == null) counts[r] = 0;
      counts[r] += 1;
    }
    var total = (typeof cluster.getChildCount === 'function') ? cluster.getChildCount() : markers.length;
    var bucket = total >= 100 ? 'lg' : total >= 30 ? 'md' : 'sm';
    var roleOrder = ['repeater', 'companion', 'room', 'sensor', 'observer'];
    // #1356 V2: pill background uses the --mc-role-* Wong palette (CSS var),
    // pill text is the role letter (primary, monochrome-safe carrier).
    // #1407: pill text COLOR now comes from --mc-role-X-text, paired
    // per-bg to clear WCAG 1.4.3 AA. #1265: roles.js syncRoleTextColors()
    // derives it from the role colour in effect, so server nodeColors and
    // customizer picks get AA text too, not only the presets.
    var ROLE_BG_VAR = {
      repeater:  'var(--mc-role-repeater)',
      companion: 'var(--mc-role-companion)',
      room:      'var(--mc-role-room)',
      sensor:    'var(--mc-role-sensor)',
      observer:  'var(--mc-role-observer)',
    };
    var ROLE_TEXT_VAR = {
      repeater:  'var(--mc-role-repeater-text, #1a1a1a)',
      companion: 'var(--mc-role-companion-text, #1a1a1a)',
      room:      'var(--mc-role-room-text, #1a1a1a)',
      sensor:    'var(--mc-role-sensor-text, #1a1a1a)',
      observer:  'var(--mc-role-observer-text, #1a1a1a)',
    };
    var pillsHtml = '';
    var tooltipParts = [];
    var pillsShown = 0;
    for (var j = 0; j < roleOrder.length; j++) {
      var role = roleOrder[j];
      var n = counts[role] || 0;
      if (n <= 0) continue;
      tooltipParts.push(n + ' ' + role + (n === 1 ? '' : 's'));
      if (pillsShown < 4) {
        var bg = ROLE_BG_VAR[role] || 'var(--mc-role-companion)';
        var fg = ROLE_TEXT_VAR[role] || 'var(--mc-role-companion-text, #1a1a1a)';
        var letter = ROLE_LETTERS[role] || '?';
        // #1360 follow-up: cap 4+ digit counts as "999+" to bound pill width.
        // Defense-in-depth: .mc-pill CSS also enforces max-width + ellipsis.
        if (n > 999) n = '999+';
        pillsHtml += '<span class="mc-pill role-' + role + '" ' +
                     'role="img" aria-label="' + n + ' ' + role + (n === 1 ? '' : 's') + '" ' +
                     'style="background:' + bg + ';color:' + fg + '" ' +
                     'title="' + n + ' ' + role + (n === 1 ? '' : 's') + '">' +
                     letter + n + '</span>';
        pillsShown += 1;
      }
    }
    // #1356 V1: cluster gets role="img" + an aria-label summarising the
    // count and per-role breakdown so screen readers announce the data.
    var ariaLabel = total + ' nodes — ' + tooltipParts.join(', ');
    var html = '<div class="mc-cluster mc-' + bucket + '" ' +
                 'role="img" aria-label="' + ariaLabel + '">' +
                 '<b class="mc-count" aria-hidden="true">' + total + '</b>' +
                 '<div class="mc-pills" aria-hidden="true">' + pillsHtml + '</div>' +
               '</div>';
    var icon = L.divIcon({
      html: html,
      className: 'mc-cluster-wrap mc-' + bucket,
      iconSize: L.point(48, 48),
    });
    // Stash a tooltip string for callers that want to bindTooltip (markercluster
    // does not natively pipe this through, but it's available via cluster icon
    // for E2E inspection).
    icon._tooltip = ariaLabel;
    return icon;
  }

  if (typeof window !== 'undefined') {
    window.__meshcoreMapInternals = {
      createClusterGroup: createClusterGroup, makeClusterIcon: makeClusterIcon,
      // #1033: the legend's icons and its antenna-sites row.
      makeMarkerIcon: makeMarkerIcon, roleLegendIcon: roleLegendIcon, renderMastsLegend: renderMastsLegend,
      // #673 — route hops for inferred paths and the shared 1-byte hop filter.
      inferredRouteHops: inferredRouteHops, hide1ByteRoutePositions: hide1ByteRoutePositions,
      tagPathHopTokens: tagPathHopTokens, routeEdgeCounts: routeEdgeCounts,
      nodePassesByteSizeFilter: nodePassesByteSizeFilter,
      // #807: label + popup rendering for unknown hash sizes.
      makeRepeaterLabelIcon: makeRepeaterLabelIcon, buildPopup: buildPopup,
      // #1265: the observer popup badge, rendered by the contrast unit test.
      buildObserverPopup: buildObserverPopup,
      nodePassesScopeFilter: nodePassesScopeFilter, buildScopeOptions: buildScopeOptions,
      nodePassesRelayedScopeFilter: nodePassesRelayedScopeFilter, buildRelayedScopeOptions: buildRelayedScopeOptions,
      nodePassesConfiguredScopeFilter: nodePassesConfiguredScopeFilter, buildConfiguredScopeOptions: buildConfiguredScopeOptions,
      // Important Links overlay (#1771) — the pure ranking core plus the
      // real stateful functions/state, for regression-testing the async
      // race fix against the actual module code (not a reimplementation).
      // The setFor/getFor/callFor "...Testing" hooks below are test-only
      // seams into otherwise-private closure state; production code never
      // calls them.
      computeTopRouteEdges: computeTopRouteEdges,
      loadTopRoutes: loadTopRoutes,
      clearTopRoutes: clearTopRoutes,
      renderTopRoutes: renderTopRoutes,
      invalidateTopRoutesRequests: invalidateTopRoutesRequests,
      // #1886: the move redraw and the popup that holds it.
      onTopRoutesMapMove: onTopRoutesMapMove,
      onTopRoutesPopup: onTopRoutesPopup,
      TOP_ROUTES_MOVE_DEBOUNCE_MS: TOP_ROUTES_MOVE_DEBOUNCE_MS,
      // #1886 "Colour by: How often".
      LINK_OFTEN_BANDS: LINK_OFTEN_BANDS, linkOftenBand: linkOftenBand,
      topRoutesLegendHtml: topRoutesLegendHtml, setTopRoutesColour: setTopRoutesColour,
      // #2081: the one-band line under the legend.
      topRoutesOneBandText: topRoutesOneBandText,
      onTopRoutesThemeRefresh: onTopRoutesThemeRefresh,
      // #1976: the start number follows the colour until the reader picks one.
      syncTopRoutesStartN: syncTopRoutesStartN, TOP_ROUTES_START_N: TOP_ROUTES_START_N,
      setTopRoutesNChosenForTesting: function (v) { topRoutesNChosen = !!v; },
      getTopRoutesLayerForTesting: function () { return topRoutesLayer; },
      getTopRoutesEdgesForTesting: function () { return topRoutesEdges; },
      getTopRoutesGenerationForTesting: function () { return topRoutesGeneration; },
      setMapForTesting: function (m) { map = m; },
      setNodesForTesting: function (n) { nodes = n; },
      // #1265: the observers a node popup looks up for its OBSERVER badge.
      setObserverIndexForTesting: function (list) { _observerByPubkey = new Map(list.map(function (o) { return [o.id.toLowerCase(), o]; })); },
      setFiltersForTesting: function (f) { Object.assign(filters, f); },
      destroyForTesting: function () { return destroy(); },
      // #608: the real loadRouteFromDeepLink raw_hex slicing, not a replica.
      extractSrcDstFromRawHex: extractSrcDstFromRawHex,
      extractChannelHashFromRawHex: extractChannelHashFromRawHex,
    };
  }
})();
