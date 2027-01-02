/* === CoreScope — nodes.js === */
'use strict';

(function () {
  // #1751: a name written with textContent drops its direction marks
  // (stripDirectionMarks, app.js); without app.js (unit tests) it is as given.
  function plainName(s) {
    return typeof stripDirectionMarks === 'function' ? stripDirectionMarks(s) : (s == null ? '' : String(s));
  }
  let nodes = [];

  // #1480: only the browser's own My Mesh list is copied. The account's
  // nodes count as favorites when read (app.js) and are never stored, so
  // none stay behind after signing out. #342 M2: always into the browser's
  // own favorites, never the account's: browser data reaches the account
  // only by the account page's "Add all".
  function syncClaimedToFavorites() {
    if (typeof Favorites === 'undefined') return;
    Favorites.addToBrowser(MyNodes.localList().map(mn => mn.pubkey));
  }

  let counts = {};
  let selectedKey = null;
  let paneDrawnAt = 0;
  let activeTab = 'all';
  let search = '';
  // Sort state: column + direction, persisted to localStorage
  // Managed by TableSort utility (public/table-sort.js) when DOM is available,
  // falls back to simple object for unit testing
  var _nodesTableSortCtrl = null;
  // TODO(M5): remove fallback when tests use DOM sandbox
  var _fallbackSortState = null; // used when TableSort controller not initialized (tests)

  function _getSortState() {
    if (_nodesTableSortCtrl) return _nodesTableSortCtrl.getState();
    if (_fallbackSortState) return _fallbackSortState;
    try {
      var saved = JSON.parse(localStorage.getItem('meshcore-nodes-sort'));
      if (saved && saved.column && saved.direction) return saved;
    } catch (e) { /* ignore */ }
    return { column: 'last_seen', direction: 'desc' };
  }

  function sortNodes(arr) {
    var sortState = _getSortState();
    const col = sortState.column;
    const dir = sortState.direction === 'asc' ? 1 : -1;
    return arr.sort(function (a, b) {
      let va, vb;
      if (col === 'name') {
        va = (a.name || '').toLowerCase(); vb = (b.name || '').toLowerCase();
        if (!a.name && b.name) return 1;
        if (a.name && !b.name) return -1;
        return va < vb ? -dir : va > vb ? dir : 0;
      } else if (col === 'public_key') {
        va = a.public_key || ''; vb = b.public_key || '';
        return va < vb ? -dir : va > vb ? dir : 0;
      } else if (col === 'role') {
        va = (a.role || '').toLowerCase(); vb = (b.role || '').toLowerCase();
        return va < vb ? -dir : va > vb ? dir : 0;
      } else if (col === 'default_scope') {
        va = (a.default_scope || '').toLowerCase(); vb = (b.default_scope || '').toLowerCase();
        if (!a.default_scope && b.default_scope) return 1;
        if (a.default_scope && !b.default_scope) return -1;
        return va < vb ? -dir : va > vb ? dir : 0;
      } else if (col === 'last_seen') {
        va = a.last_heard ? new Date(a.last_heard).getTime() : a.last_seen ? new Date(a.last_seen).getTime() : 0;
        vb = b.last_heard ? new Date(b.last_heard).getTime() : b.last_seen ? new Date(b.last_seen).getTime() : 0;
        return (va - vb) * dir;
      } else if (col === 'advert_count') {
        va = a.advert_count || 0; vb = b.advert_count || 0;
        return (va - vb) * dir;
      } else if (col === 'first_seen') {
        // Issue #1166: sort by node first_seen. Empty cells always sort
        // LAST (regardless of direction) so unknown timestamps don't
        // clutter the top of the table.
        var aHas = a.first_seen ? 1 : 0;
        var bHas = b.first_seen ? 1 : 0;
        if (aHas !== bHas) return bHas - aHas; // dated rows before empties
        if (!aHas) return 0;
        va = new Date(a.first_seen).getTime();
        vb = new Date(b.first_seen).getTime();
        return (va - vb) * dir;
      }
      return 0;
    });
  }
  let lastHeard = localStorage.getItem('meshcore-nodes-last-heard') || '';
  let statusFilter = localStorage.getItem('meshcore-nodes-status-filter') || 'all';
  // 'all' | 'domestic' | 'foreign' — classifies each node's own lat/lon
  // against the configured geo_filter box/polygon (see
  // nodePassesGeoFilter in app.js). The unfiltered node list can be
  // dominated by out-of-region nodes on deployments with heavy
  // cross-border traffic, making it hard to see which ones are local.
  let geoScope = localStorage.getItem('meshcore-nodes-geo-scope') || 'all';
  let wsHandler = null;
  let detailMap = null;
  let detailMapResizeTimer = null;
  // #1970 port: identity of the node-detail view (side pane or full view) that
  // may still change the page. Every detail request, close and destroy takes
  // the next number, so a delayed response from an earlier view is ignored --
  // even for the same node (A -> B -> A) in a panel that is still connected.
  let detailViewSeq = 0;
  // #789 M2b: the owner antenna-height section of the full node page.
  let antennaClaimView = null;
  function destroyAntennaClaimView() {
    if (antennaClaimView) antennaClaimView.destroy();
    antennaClaimView = null;
  }
  // Gateway downlink: Remote access on a repeater's full page. Its
  // throwaway key lives as long as this view.
  let nodeRemoteView = null;
  function destroyNodeRemoteView() {
    if (nodeRemoteView) nodeRemoteView.destroy();
    nodeRemoteView = null;
  }
  // Gateway downlink: a repeater's public Telemetry section.
  let nodeTelemetryView = null;
  function destroyNodeTelemetryView() {
    if (nodeTelemetryView) nodeTelemetryView.destroy();
    nodeTelemetryView = null;
  }
  // Updates through MeshView: a site admin's Update the Scout block.
  let nodeScoutUpdateView = null;
  function destroyNodeScoutUpdateView() {
    if (nodeScoutUpdateView) nodeScoutUpdateView.destroy();
    nodeScoutUpdateView = null;
  }
  // The full page's ?section= scroll, once per arrival (deep-link-scroll.js).
  // It holds the section in place while the parts that fill in after their
  // own request (paths, neighbours, the scope card) come in (#1106).
  // DEEP_LINK_HOLD_MS is a constant for now (rule 8: customizer later).
  const DEEP_LINK_HOLD_MS = 10000;
  let deepLinkScroll = null;
  // A field inside the linked section that has the focus (the owner form's
  // field= link, #1303 M5) is what the hold keeps in place, by its label
  // when it has one: otherwise the hold put the section top back and the
  // field the link opened ended up below the fold (review PR#1347 S1).
  // Nothing in the section has the focus on a plain ?section= link, and
  // the reader's own tap or key ends the hold, so that link still holds
  // the section top.
  function deepLinkTarget(section, active) {
    if (!section || !active || active === section || !section.contains(active)) return section;
    const label = active.labels && active.labels[0];
    return label && section.contains(label) ? label : active;
  }
  function scheduleDeepLinkScroll(key, sectionId) {
    const find = () => ({ box: document.getElementById('nodeFullBody'), el: deepLinkTarget(document.getElementById(sectionId), document.activeElement) });
    if (!window.DeepLinkScroll) {
      setTimeout(() => { const el = find().el; if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 300);
      return;
    }
    if (!deepLinkScroll) {
      deepLinkScroll = window.DeepLinkScroll.create({ win: window, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t), delayMs: 300, holdMs: DEEP_LINK_HOLD_MS, checkMs: 250 });
    }
    deepLinkScroll.schedule(key, window.DeepLinkScroll.aligner(find));
  }

  // Disposes the detail map together with its pending resize, so the timer
  // can never outlive the map it was scheduled for.
  function removeDetailMap() {
    clearTimeout(detailMapResizeTimer);
    detailMapResizeTimer = null;
    if (detailMap) { detailMap.remove(); detailMap = null; }
  }

  // Ends the current detail view on close, Escape or destroy: its pending
  // responses lose ownership and its map is disposed.
  function closeDetailView() {
    detailViewSeq++;
    removeDetailMap();
  }

  function resizeDetailMapAfterLayout() {
    // Resize the map this call was made for, never a later replacement.
    const map = detailMap;
    clearTimeout(detailMapResizeTimer);
    detailMapResizeTimer = setTimeout(() => {
      detailMapResizeTimer = null;
      map.invalidateSize();
    }, 100);
  }

  // #1461 followup: node-detail inset map tile layer that honors the
  // customizer dark-tile-provider pick (#1420/#1430). Falls back to
  // window.getTileUrl() output if the registry isn't loaded. Also applies
  // the provider's invert CSS filter to the tile pane when needed.
  function _applyTilesToNodeMap(map) {
    if (!map) return;
    /* #741 M1a — one place where this page turns a spec into a base layer,
     * for the inset and its reference overlay alike. It stays nested: both
     * callers are right here, and the suites that drive this helper extract
     * it by name (#332 M7, #390 P1, #752 I1, #1470).
     * index.html loads map-tile-providers.js before nodes.js, so the
     * factory is the production path; the direct L.tileLayer keeps the OSM
     * fallback drawing on a page that has getTileUrl() (roles.js) but no
     * registry at all, which is what this helper did before the factory
     * existed (#778 review finding 4). The credit and the ceiling travel in
     * `opts`, not on the spec, so that fallback is one Leaflet call and not
     * a second copy of the factory's spec-merging rules. */
    var baseLayer = function (spec, opts) {
      if (typeof window.MC_createBaseLayer === 'function') return window.MC_createBaseLayer(spec, opts);
      return L.tileLayer(spec.url, opts); // #741 no-registry fallback
    };
    var tileUrl = (window.getTileUrl && window.getTileUrl()) || 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
    var provider = window.getActiveTileProvider && window.getActiveTileProvider();
    var attribution = (provider && provider.attribution) || '© OpenStreetMap contributors';
    // #741 — the registry's shared base-layer factory builds the inset's
    // base map. getTileUrl() (roles.js) is a URL template only, so a WMS
    // style (M1b) is built from the provider's own `wms` descriptor instead;
    // the factory resolves its lazy url. The 18 here is this helper's own
    // historical ceiling, kept as is (map.js/live.js use 19).
    var spec = (provider && provider.wms) ? { wms: provider.wms } : { url: tileUrl };
    var layer = baseLayer(spec, { maxZoom: 18, attribution: attribution }).addTo(map);
    // Esri 2-layer provider: add the labels reference overlay too
    if (provider && provider.refUrl) {
      try { baseLayer({ url: provider.refUrl }, { maxZoom: 18 }).addTo(map); } catch (_e) {}
    }
    // Apply invert CSS filter to the tile pane if the provider needs it
    try {
      var pane = map.getPane && map.getPane('tilePane');
      if (pane) pane.style.filter = (provider && provider.invertFilter) ? provider.invertFilter : '';
    } catch (_e) {}
    // #752 — every inset built on this helper renders the viewer's active
    // provider, so it must credit it: Esri requires "Powered by Esri" and
    // OSM/CARTO require their credit too. The inset maps are created with
    // attributionControl: false, so they get the registry's own control
    // (the one Live gets, #735), in its compact form. Called after the
    // layers are on the map, so the control counts this credit at once and
    // drops it again when the layer goes (MC_setLayerAttribution keeps it
    // right if a caller ever swaps the credit in place).
    if (typeof window.MC_ensureAttribution === 'function') {
      window.MC_ensureAttribution(map, { compact: true });
    }
    return layer;
  }
  // Exposed so the node-reach link-map (node-reach-map.js) reuses the user's
  // configured tile provider instead of hardcoding OSM.
  window._applyTilesToNodeMap = _applyTilesToNodeMap;


  // ROLE_COLORS loaded from shared roles.js
  const TABS = [
    { key: 'all', label: 'All' },
    { key: 'repeater', label: 'Repeaters' },
    { key: 'room', label: 'Rooms' },
    { key: 'companion', label: 'Companions' },
    { key: 'sensor', label: 'Sensors' },
  ];

  function buildNodesQuery(tab, searchStr) {
    var parts = [];
    if (tab && tab !== 'all') parts.push('tab=' + encodeURIComponent(tab));
    if (searchStr) parts.push('search=' + encodeURIComponent(searchStr));
    // #749 — encode current sort state (default 'last_seen:desc' is omitted).
    if (window.URLState) {
      var st = _getSortState();
      var isDefault = st.column === 'last_seen' && st.direction === 'desc';
      if (!isDefault) {
        var token = URLState.serializeSort(st.column, st.direction);
        if (token) parts.push('sort=' + encodeURIComponent(token));
      }
    }
    // #740 M3a: this rebuilds the query from scratch, so it carries the
    // DAGI param itself; a tab, search or sort change would erase it.
    var dagi = window.DagiFilter ? DagiFilter.hashParam() : '';
    if (dagi) parts.push(dagi);
    return parts.length ? '?' + parts.join('&') : '';
  }
  window.buildNodesQuery = buildNodesQuery;

  function updateNodesUrl() {
    // Preserve a subpath (the full page's #/nodes/<pubkey>) so this doesn't
    // break detail deep-links. The side pane's URL is the list URL with
    // node=<key> (paneHash).
    var cur = String(location.hash || '');
    var subpath = '';
    var m = cur.match(/^#\/nodes(\/[^?]*)?/);
    // #521: location.hash already names the next page while hashchange has
    // not run yet (and after destroy() for the debounced search). Writing the
    // filters then replaces that hash and the router re-opens Nodes.
    if (!m) return;
    if (m[1]) subpath = m[1];
    if (!subpath && selectedKey) { history.replaceState(null, '', paneHash(selectedKey)); return; }
    history.replaceState(null, '', '#/nodes' + subpath + buildNodesQuery(activeTab, search));
  }

  // #2069: the list's own URL with no node open: its tab, search, sort and
  // Danish area. Closing the pane writes it, so the URL keeps naming the
  // list that stays on screen (a reload or a copied URL keeps the area).
  function listHash() {
    return '#/nodes' + buildNodesQuery(activeTab, search);
  }

  // #2069: the full node page opened from the list (a phone's row tap, the
  // pane's Details and "Open full detail"). It carries the list's params as
  // the pane URL does, so the node page's Back can return to that list.
  function nodePageHash(pubkey) {
    return '#/nodes/' + encodeURIComponent(pubkey) + buildNodesQuery(activeTab, search);
  }

  // #2069: the list a node page goes back to: #/nodes with only the list's
  // params from the page's own URL (nodePageHash), as written. A node page
  // opened from elsewhere (the search box, My Mesh, a shared #/nodes/<key>)
  // has none and goes back to plain #/nodes, as before. The page's own
  // params (section=, adverts=, neighbors=, node=) stay behind.
  var LIST_PARAMS = ['tab', 'search', 'sort'];
  function listHashFrom(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var keep = LIST_PARAMS.concat(window.DagiFilter ? DagiFilter.PARAMS : []);
    var parts = q < 0 ? [] : h.slice(q + 1).split('&').filter(function (p) {
      var k = p.split('=')[0];
      try { k = decodeURIComponent(k); } catch (e) { return false; }
      return keep.indexOf(k) >= 0;
    });
    return '#/nodes' + (parts.length ? '?' + parts.join('&') : '');
  }

  // #1033 E: the side pane's URL. #/nodes/<key> always opens the full node
  // page; the pane a row click opens is the list's own URL with
  // node=<key>, so a link to #/nodes/<key> is never the current hash on the
  // list and always reaches the router (a same-hash link fires no
  // hashchange and used to leave the pane in place).
  // selectNode() writes it only when the hash does not already name the
  // node, so a reload keeps the pane's own params (?adverts=, #2073).
  function paneHash(pubkey) {
    var q = buildNodesQuery(activeTab, search);
    var h = '#/nodes' + q + (q ? '&' : '?') + 'node=' + encodeURIComponent(pubkey);
    // #1340 M2: the pane's neighbour view (?neighbors=all) outlives a list
    // tab, sort or search change.
    return NeighborList.showAllFromHash(location.hash) ? NeighborList.hashWithShowAll(h, true) : h;
  }

  // #1033 E: the node status row while estimated positions are off.
  // Visitors read a neutral "Position unknown", and only for a node without
  // a GPS fix; an admin (SiteAdmin) reads the operator explanation.
  // full: a <tr> of the full page's table, else a <dt>/<dd> of the pane.
  function renderEstimatePolicy(hasLoc, full) {
    var EP = window.EstimatedPositions;
    if (!EP || EP.enabled() !== false) return '';
    var admin = !!(window.SiteAdmin && window.SiteAdmin.isAdmin());
    if (!admin && hasLoc) return '';
    var label = admin ? 'Position estimates' : 'Location';
    var html = EP.disabledHTML('node');
    return full ? '<tr><td>' + label + '</td><td>' + html + '</td></tr>' : '<dt>' + label + '</dt><dd>' + html + '</dd>';
  }

  // #740 M1: the "Place" value of the side pane and the node page, from
  // node.place (GET /api/nodes/{pk}): "8600 Silkeborg · Silkeborg Kommune",
  // the postnummer a link to the existing #/nodes?postnr= DAGI filter. ''
  // without a place. DAGI lists Christiansø (0411) as a kommune feature,
  // but it belongs to no kommune, so it has no "Kommune" suffix.
  var NO_KOMMUNE_SUFFIX = { '0411': true };
  function renderNodePlace(place) {
    var k = place && place.kommune;
    if (!k || !k.name) return '';
    var kommune = '<span class="node-place-kommune">' + escapeHtml(NO_KOMMUNE_SUFFIX[k.code] ? k.name : k.name + ' Kommune') + '</span>';
    var pn = place.postnummer;
    if (!pn || !pn.code) return kommune;
    return '<a href="#/nodes?postnr=' + encodeURIComponent(pn.code) + '" class="node-place-postnr">' + escapeHtml(pn.code + ' ' + (pn.name || '')) + '</a> · ' + kommune;
  }

  function renderNodeTimestampHtml(isoString) {
    if (typeof formatTimestampWithTooltip !== 'function' || typeof getTimestampMode !== 'function') {
      return escapeHtml(typeof timeAgo === 'function' ? timeAgo(isoString) : '—');
    }
    const f = formatTimestampWithTooltip(isoString, getTimestampMode());
    const warn = f.isFuture
      ? ' <span class="timestamp-future-icon" title="Timestamp is in the future — node clock may be skewed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span>'
      : '';
    return `<span class="timestamp-text" title="${escapeHtml(f.tooltip)}">${escapeHtml(f.text)}</span>${warn}`;
  }

  function renderNodeTimestampText(isoString) {
    if (typeof formatTimestamp !== 'function' || typeof getTimestampMode !== 'function') {
      return typeof timeAgo === 'function' ? timeAgo(isoString) : '—';
    }
    return formatTimestamp(isoString, getTimestampMode());
  }

  /* === Shared helper functions for node detail rendering === */

  function getLastAdvert(n, stats, adverts) {
    // New health APIs distinguish own adverts from arbitrary packet analytics.
    // Null is authoritative: never relabel relay-touched last_seen as an advert.
    if (Object.prototype.hasOwnProperty.call(stats, 'lastAdvert')) return stats.lastAdvert || null;
    let latest = null;
    // Compatibility with older APIs: exact origin, never a path/prefix match.
    for (const packet of adverts || []) {
      if (Number(packet.payload_type) !== 4) continue;
      let decoded = packet.decoded_json;
      if (typeof decoded === 'string') {
        try { decoded = JSON.parse(decoded); } catch (_) { continue; }
      }
      if (decoded && decoded.signatureValid === false) continue;
      const source = decoded && (decoded.pubKey || decoded.publicKey);
      if (typeof source !== 'string' || source.toLowerCase() !== String(n.public_key || '').toLowerCase()) continue;
      const ts = packet.first_seen || packet.timestamp;
      if (ts && Number.isFinite(Date.parse(ts)) && (!latest || Date.parse(ts) > Date.parse(latest))) latest = ts;
    }
    return latest;
  }

  function nodeWithHealthActivity(n, stats, adverts) {
    // Directory last_seen/last_heard can include historical heuristic relay
    // inference. Do not let them outrank the identity-safe health contract.
    const activity = Object.prototype.hasOwnProperty.call(stats, 'lastAdvert')
      ? stats.lastHeard || null
      : getLastAdvert(n, stats, adverts);
    return Object.assign({}, n, { _lastHeard: activity, last_heard: null, last_seen: null, _liveSeen: null });
  }

  // #634 (upstream 2315): one Traffic share renderer for the full table
  // (table=true, keeps the row id) and the dl-based previews (table=false).
  function renderTrafficShare(n, table) {
    if (n.role !== 'repeater' && n.role !== 'room') return '';
    if (n.traffic_share_score == null && n.usefulness_score == null) return '';
    // #1456: prefer the new traffic_share_score field; fall back
    // to legacy usefulness_score for graceful degradation
    // against stale servers. The visible label is now "Traffic
    // share" (the old "Usefulness" implied a composite that
    // doesn't exist yet — see #672).
    const raw = (n.traffic_share_score != null) ? n.traffic_share_score : n.usefulness_score;
    const s = Number(raw) || 0;
    const pct = (s * 100).toFixed(1);
    // Visual indicator: width % bar with green→yellow→red color by score.
    // Per issue #672 classification table: 0.8+ Critical, 0.6+ Valuable,
    // 0.3+ Moderate, 0.1+ Marginal, else Redundant.
    let label, color;
    if (s >= 0.8) { label = 'Critical'; color = 'var(--status-green, #2ecc71)'; }
    else if (s >= 0.6) { label = 'Valuable'; color = 'var(--status-green, #2ecc71)'; }
    else if (s >= 0.3) { label = 'Moderate'; color = 'var(--status-yellow, #f1c40f)'; }
    else if (s >= 0.1) { label = 'Marginal'; color = 'var(--status-orange, #e67e22)'; }
    else { label = 'Redundant'; color = 'var(--status-red, #e74c3c)'; }
    const barWidth = Math.max(2, Math.round(s * 100));
    const tooltip = "Fraction of all non-advert mesh traffic in the analyzer's memory that transited through this repeater as a relay hop. High = lots of packets pass through; low = quieter (may still be structurally important — see Bridge score). One of 4 planned scoring axes (#672); others pending.";
    const attrs = (table ? 'id="row-usefulness-score" ' : '') + `data-usefulness-score="${s.toFixed(4)}" data-traffic-share-score="${s.toFixed(4)}"`;
    const labelHtml = `Traffic share <span style="color:var(--text-muted);cursor:help" aria-label="help">ⓘ</span>`;
    const valueHtml = `<span style="display:inline-block;vertical-align:middle;width:80px;height:8px;background:var(--bg-secondary,#333);border-radius:4px;overflow:hidden;margin-right:6px"><span style="display:block;width:${barWidth}%;height:100%;background:${color}"></span></span><span style="color:${color};font-weight:600">${pct}%</span> <span style="color:var(--text-muted);font-size:11px;margin-left:4px">${label}</span>`;
    return table
      ? `<tr ${attrs}><td title="${tooltip}">${labelHtml}</td><td>${valueHtml}</td></tr>`
      : `<dt title="${tooltip}">${labelHtml}</dt><dd ${attrs}>${valueHtml}</dd>`;
  }

  function renderHashPrefix(n, table) {
    let value = n.hash_size
      ? '<code style="font-family:var(--mono);font-weight:700">' + escapeHtml(String(n.public_key).slice(0, n.hash_size * 2).toUpperCase()) + '</code> (' + escapeHtml(String(n.hash_size)) + '-byte)'
      : 'Unknown';
    if (n.hash_size_inconsistent) {
      const seen = (Array.isArray(n.hash_sizes_seen) ? n.hash_sizes_seen : []).join(', ');
      value += ' <span style="color:var(--status-yellow);cursor:help" title="Seen: ' + escapeHtml(seen) + '-byte"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> varies</span>';
    }
    return (table ? `<tr><td>Hash Prefix</td><td>${value}</td></tr>` : `<dt>Hash Prefix</dt><dd>${value}</dd>`) +
      renderPrefixPartners(n, table);
  }

  // #1787: a repeater that shares its first key byte (or first two bytes)
  // with another repeater it hears the same nodes as, or is a neighbour of;
  // both in the Collision Risk list (#1807: known hash size; a room server
  // forwards nothing by default). The server names the partner with the most first-hop
  // neighbours in common, then the nearest, and counts the others
  // (node.prefix_partners, hidden nodes left out). Nothing without one.
  function renderPrefixPartners(n, table) {
    const list = Array.isArray(n.prefix_partners) ? n.prefix_partners : [];
    if (!list.length || n.role !== 'repeater') return '';
    const own = String(n.public_key || '').toLowerCase();
    const lines = list.map(p => {
      const pk = String(p.public_key || '');
      // Hash Issues opens at the line's own prefix size (#1807).
      const hashIssues = `#/analytics?tab=collisions&bytes=${p.bytes === 2 ? 2 : 1}&section=collisionRiskSection`;
      const facts = [];
      if (p.dist_km != null) facts.push(formatDistance(p.dist_km) + ' away');
      if (p.common_neighbors != null) facts.push(`${p.common_neighbors} neighbour${p.common_neighbors === 1 ? '' : 's'} in common`);
      if (p.are_neighbors) facts.push('neighbours of each other');
      const more = p.others > 0 ? `; and <a href="${hashIssues}">${p.others} more</a>` : '';
      const next = (p.bytes + 1) * 2;
      const apart = !(p.others > 0) && own.length >= next && own.slice(0, next) !== pk.toLowerCase().slice(0, next)
        ? ` On ${p.bytes + 1}-byte paths the two are told apart.` : '';
      return `<div>Shares the ${escapeHtml(String(p.bytes))}-byte prefix <code style="font-family:var(--mono)">${escapeHtml(String(p.prefix || ''))}</code> with ` +
        `<a href="#/nodes/${encodeURIComponent(pk)}">${escapeHtml(p.name || pk.slice(0, 10))}</a>` +
        (facts.length ? ': ' + facts.join(' · ') : '') + more + '.' + apart +
        (p.others > 0 ? '' : ` <a href="${hashIssues}">Hash Issues</a>`) + '</div>';
    }).join('');
    const label = '<span title="Another repeater with the same first key bytes hears the same nodes: on paths of that size a hop through one reads the same as a hop through the other.">Prefix shared</span>';
    return table
      ? `<tr id="row-prefix-partners" data-prefix-partners><td>${label}</td><td>${lines}</td></tr>`
      : `<dt>${label}</dt><dd data-prefix-partners>${lines}</dd>`;
  }

  // Copy URL (#811 M4): the link that previews as a node card when the
  // server shares node cards for this role, else the plain #/nodes/ link.
  // Built at click time, so a late /api/config/client or a customizer
  // change applies without a re-render.
  function bindCopyUrl(btn, n) {
    if (!btn) return;
    const idle = btn.innerHTML;
    btn.addEventListener('click', () => {
      window.copyToClipboard(window.NodeShare.copyURL(n), () => {
        window.holdChipWidth(btn, 2000);
        btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Copied!';
        setTimeout(() => { btn.innerHTML = idle; }, 2000);
      });
    });
  }

  /* Node-detail actions owned by other modules: #681 M5 "Terrain profile"
   * and #941 "Predicted reach" (roles.js nodeToolActions, shared with the
   * Map page popup, #959), then #737 M2 "Oblique photo" (skraafoto.js).
   * They and the built-in actions share the node-action-chip class (#920).
   * Each module owns its button and its gate, so this only mounts what it
   * hands back once the client config is in (roles.js mountConfigAction). */
  function mountNodeActions(row, n) {
    if (!row) return;
    var sf = window.Skraafoto, mountConfigAction = window.mountConfigAction;
    window.nodeToolActions(n).forEach(function (a) { mountConfigAction(row, a.testid, a.build); });
    if (sf && typeof sf.nodeAction === 'function') {
      mountConfigAction(row, 'node-skraafoto', function () { return sf.nodeAction(n, window.MC_SKRAAFOTO_CFG); });
    }
  }

  /* The Telemetry button in a node's action row,
   * after its Reach chip; node-telemetry.js builds it (viewButton). The full
   * page, the side panel and the slide-over show it when the node detail
   * answer they already loaded says telemetry: true, so opening a node asks
   * nothing more; the full page also when its Telemetry section draws
   * readings (mountPublic's onShown), for a verified owner whose readings
   * the public does not see. */
  function showTelemetryButton(row, pubkey) {
    const NT = window.NodeTelemetry;
    if (!row || !NT || typeof NT.viewButton !== 'function') return null;
    return NT.viewButton(row, pubkey, row.querySelector('a[href$="/reach"]'));
  }

  // Same-page links in the slide-over do not trigger SlideOver's automatic
  // route cleanup: close the sheet before following an ordinary link from
  // el, without taking over modifier/new-tab clicks. el may be null.
  function closeSheetOnLink(el) {
    if (!el) return;
    el.addEventListener('click', e => {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target.closest('a[href]');
      if (!link) return;
      const target = link.getAttribute('href');
      e.preventDefault();
      window.SlideOver.close();
      location.hash = target;
    });
  }

  // Tablet slide-over body. The API's node object carries `name`; advert_name
  // is only the legacy fallback.
  function renderSlideOverBody(n) {
    const name = n.name || n.advert_name;
    const lastHeard = n.last_heard || n.last_seen;
    const relayed = (n.role === 'repeater' || n.role === 'room')
      ? '<dt>Last Relayed</dt><dd>' + renderRelayActivity(n) + '</dd>' : '';
    // #1792: the badges first, right under the sheet's title (the name).
    return '<div class="node-badges-slot" data-node-badges hidden></div>' +
      '<div class="node-replacement-slot"></div>' +
      '<dl style="margin:0;display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:13px">' +
        '<dt>Name</dt><dd>' + escapeHtml(name || '—') + '</dd>' +
        '<dt>Role</dt><dd>' + escapeHtml((n.role || '').toString() || '—') + '</dd>' +
        '<dt>Public key</dt><dd class="mono" style="word-break:break-all">' + escapeHtml(n.public_key || '—') + '</dd>' +
        '<dt>Last heard</dt><dd>' + (lastHeard ? timeAgo(lastHeard) : '—') + '</dd>' +
        relayed +
        renderTrafficShare(n, false) +
        renderHashPrefix(n, false) +
        '<dt>Adverts</dt><dd>' + (n.advert_count != null ? n.advert_count : '—') + '</dd>' +
      '</dl>' +
      '<p style="margin-top:14px"><a class="btn-primary" href="' + escapeHtml(nodePageHash(n.public_key || '')) + '">Open full detail →</a></p>';
  }

  // #634 (upstream 2296): the link opens one sample packet of the observed path.
  function renderExamplePacketLink(hash) {
    return '<a href="#/packets/' + encodeURIComponent(hash) + '" class="ch-analyze-link">View example packet →</a>';
  }

  function renderRelayActivity(n) {
    let html = n.last_relayed ? renderNodeTimestampHtml(n.last_relayed) + ' ' : '';
    html += n.last_relayed && n.relay_active
      ? '<span style="color:var(--status-green-text);font-size:11px">actively relaying</span>'
      : '<span style="color:var(--text-muted);font-size:11px">no recent confirmed relay</span>';
    if (n.relay_count_1h != null || n.relay_count_24h != null) {
      html += ` <span style="color:var(--text-muted);font-size:11px;margin-left:4px">(${n.relay_count_1h || 0} relays/hr, ${n.relay_count_24h || 0} relays/24h${n.area_relay_24h ? ', excluding adverts' : ''})</span>`;
    }
    return html;
  }

  function getStatusTooltip(role, status) {
    const isInfra = role === 'repeater' || role === 'room';
    const threshMs = isInfra ? HEALTH_THRESHOLDS.infraSilentMs : HEALTH_THRESHOLDS.nodeSilentMs;
    const threshold = threshMs >= 3600000 ? Math.round(threshMs / 3600000) + 'h' : Math.round(threshMs / 60000) + 'm';
    // "activity"/"no activity", not "heard"/"not heard": status is driven
    // by getNodeFreshness, which can be satisfied by last_seen alone via a
    // safely-resolved relay hop (#1855's touchRelayNodesLocked), not just
    // an ADVERT -- "heard" would overclaim the underlying signal.
    if (status === 'active') {
      return 'Active \u2014 activity within the last ' + threshold + '.' + (isInfra ? ' Repeaters typically advertise every 12-24h.' : '');
    }
    if (role === 'companion') {
      return 'Stale \u2014 no activity for over ' + threshold + '. Companions only advertise when the user initiates \u2014 this may be normal.';
    }
    if (role === 'sensor') {
      return 'Stale \u2014 no activity for over ' + threshold + '. This sensor may be offline.';
    }
    return 'Stale \u2014 no activity for over ' + threshold + '. This ' + role + ' may be offline or out of range.';
  }

  function getStatusInfo(n) {
    // Single source of truth for all status-related info
    const role = (n.role || '').toLowerCase();
    const roleColor = ROLE_COLORS[n.role] || '#6b7280';
    // Resolved exactly once and reused for both the status calculation
    // and the display-freshness calculation below, so the two can't
    // straddle two different Date.now() reads (reviewfix on 06cd0b73).
    const now = Date.now();
    // Status uses the full freshness candidate set (getNodeStatus(n, now) ->
    // getNodeFreshness with includeLiveSeen defaulted true).
    const status = getNodeStatus(n, now);
    const statusTooltip = getStatusTooltip(role, status);
    const statusLabel = status === 'active' ? '<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> Active' : '<span style="color:var(--text-muted)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span> Stale';

    // Display freshness is deliberately NARROWER than status freshness:
    // { includeLiveSeen: false } excludes _liveSeen, which live.js stamps
    // to Date.now() for every API-loaded node regardless of its true last
    // activity -- a legitimate STATUS signal (the node really was just
    // displayed) but showing it as "Last activity" would claim network
    // activity that didn't happen. last_relayed can never be a candidate
    // here (getNodeFreshness's fixed field set never includes it): the
    // backend can currently source it from a 1-byte pubkey-prefix
    // collision bucket (cmd/server/repeater_liveness.go), so it isn't a
    // safe per-node signal yet.
    const displayFresh = window.getNodeFreshness
      ? getNodeFreshness(n, now, { includeLiveSeen: false })
      : null;
    const statusAge = displayFresh ? (now - displayFresh.timestampMs) : Infinity;

    let explanation = '';
    if (status === 'active') {
      // "Last activity" rather than "Last heard": last_seen can be fresh
      // purely from a safely-resolved relay hop (#1855's
      // touchRelayNodesLocked), not necessarily an ADVERT, so "heard"
      // would overclaim the source.
      explanation = 'Last activity ' + (displayFresh
        ? renderNodeTimestampText(new Date(displayFresh.timestampMs).toISOString())
        : 'unknown');
    } else if (isFinite(statusAge)) {
      const ageDays = Math.floor(statusAge / 86400000);
      const ageHours = Math.floor(statusAge / 3600000);
      const ageStr = ageDays >= 1 ? ageDays + 'd' : ageHours + 'h';
      const isInfra = role === 'repeater' || role === 'room';
      const reason = isInfra
        ? 'repeaters typically advertise every 12-24h'
        : 'companions only advertise when user initiates, this may be normal';
      // "No activity" rather than "Not heard": displayFresh.source can be
      // last_seen, which may be fresh purely via a safely-resolved relay
      // hop rather than an ADVERT -- see the active-branch comment above.
      explanation = 'No activity for ' + ageStr + ' — ' + reason;
    } else {
      explanation = 'Last activity unknown';
    }

    return { status, statusLabel, statusTooltip, statusAge, explanation, roleColor, role };
  }

  // #1127: the owner badge (owner-badge.js). The header line under the
  // name holds the badge, the public owner name and, apart from it, the
  // contact (#1301); '' without an owner.
  function renderOwnerHeader(n) {
    var ob = window.OwnerBadge;
    if (!ob || !ob.tier(n)) return '';
    return '<div class="owner-line">' + ob.header(n) + ' ' + ob.note(n) + (ob.ownerName(n) ? ' ' + ob.ownerName(n) : '') +
      (ob.ownerContact(n) ? ' ' + ob.ownerContact(n) : '') + '</div>';
  }

  // A repeater or room with no owner gets the claim link instead, at the
  // bottom of the top card under a thin line (#1792: most visitors do not
  // own the node), shown only once accounts are known to be on.
  function renderOwnerClaim(n) {
    var claim = window.OwnerBadge ? window.OwnerBadge.claimLink(n) : '';
    return claim ? '<div class="owner-line owner-claim-line node-claim-line" hidden>' + claim + '</div>' : '';
  }

  // The claim line sits in the top card, above the reader. Once boot has
  // settled it is set in the caller's task (#1396): a re-render puts the
  // reader's scrollTop back at its end, and a line shown a microtask later
  // grew the page above them, so scroll anchoring moved the page under a
  // finger already aimed at a control (as mountConfigAction, roles.js).
  function showOwnerClaim(scope) {
    var line = scope && scope.querySelector('.owner-claim-line');
    var acc = window.Account;
    if (!line || !acc || typeof acc.boot !== 'function') return;
    if (typeof acc.booted === 'function' && acc.booted()) {
      if (acc.enabled()) line.hidden = false;
      return;
    }
    Promise.resolve(acc.boot()).then(function () {
      if (line.isConnected && acc.enabled()) line.hidden = false;
    }).catch(function () { /* no claim link */ });
  }

  function ownerCompact(n) {
    return window.OwnerBadge && window.OwnerBadge.tier(n) ? ' ' + window.OwnerBadge.compact(n) : '';
  }

  function renderNodeBadges(n, roleColor) {
    // Returns HTML for: role badge, hash prefix badge, hash inconsistency link, status label
    const info = getStatusInfo(n);
    let html = `<span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(roleColor)) || ('background:'+roleColor+';color:#fff')}">${n.role}</span>`;
    if (n.hash_size) {
      html += ` <span class="badge pubkey-prefix-badge">${n.public_key.slice(0, n.hash_size * 2).toUpperCase()}</span>`;
    }
    // #1279 P2 #4: multibyte capability badge — surfaced from the observable
    // multibyte hash_size (firmware Feat1/Feat2 carry the wire capability bits
    // per AdvertDataHelpers.h:14-16, but Feat1/Feat2 aren't persisted per-node
    // in CoreScope today; hash_size is the observed effective capability).
    if (n.hash_size && Number(n.hash_size) >= 2) {
      html += ` <span class="badge multibyte-badge" title="Node advertises multibyte hash path (firmware Feat1/Feat2)">Multibyte: ${Number(n.hash_size)}-byte</span>`;
    }
    // #353: a 1-byte advertised path hash collides often -- shared amber
    // recommendation badge (app.js). The standalone badge spells the
    // recommendation out as its visible label (recInLabel), so it needs no
    // separate sr-only clause.
    if (isPathHashSizeWarn(n.hash_size)) {
      html += ' ' + renderPathHashSize(1, 'Recommended: 2- or 3-byte path hash', { block: 'node-path-hash-badge', cls: 'badge', recInLabel: true });
    }
    if (n.hash_size_inconsistent) {
      html += ` <a href="#/nodes/${encodeURIComponent(n.public_key)}?section=node-packets" data-section-link class="badge" style="background:var(--status-yellow);color:#000;font-size:10px;cursor:pointer;text-decoration:none"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> variable hash size</a>`;
    }
    html += ` <span title="${info.statusTooltip}">${info.statusLabel}</span>`;
    return html;
  }

  function renderStatusExplanation(n) {
    const info = getStatusInfo(n);
    return `<div style="font-size:12px;color:var(--text-muted);margin:4px 0 6px"><span title="${info.statusTooltip}">${info.statusLabel}</span> — ${info.explanation}</div>`;
  }

  function renderHashInconsistencyWarning(n) {
    if (!n.hash_size_inconsistent) return '';
    const sizes = Array.isArray(n.hash_sizes_seen) ? n.hash_sizes_seen : [];
    return `<div style="font-size:11px;color:var(--text-muted);margin:-2px 0 6px;padding:6px 10px;background:var(--surface-2);border-radius:4px;border-left:3px solid var(--status-yellow)">Adverts show varying hash sizes (<strong>${sizes.join('-byte, ')}-byte</strong>). This is a <a href="https://github.com/meshcore-dev/MeshCore/commit/fcfdc5f" target="_blank" style="color:var(--link-color)">known bug</a> where automatic adverts ignore the configured multibyte path setting. Fixed in <a href="https://github.com/meshcore-dev/MeshCore/releases/tag/repeater-v1.14.1" target="_blank" style="color:var(--link-color)">repeater v1.14.1</a>.</div>`;
  }

  // #1792: the full node page's top card, in reading order: the name (with
  // the owner line when the node has an owner), the repeater badges (#1780,
  // filled by fillRepeaterBadges), the duplicate-name and replaced-hardware
  // notes, the role chips, the hash warning, the public key, the buttons
  // and, for a node without an owner, the claim line last.
  // parts: { roleColor, dupBadge, dupSection }.
  function renderFullTopCard(n, parts) {
    return `<div class="node-full-card" style="padding:12px 16px;margin-bottom:8px">
          <div class="node-detail-name" style="font-size:20px">${escapeHtml(n.name || '(unnamed)')}${parts.dupBadge}</div>
          ${renderOwnerHeader(n)}
          <div class="node-badges-slot" data-node-badges hidden></div>
          ${parts.dupSection}
          <div class="node-replacement-slot"></div>
          <div class="node-detail-chips" style="margin:4px 0 6px">${renderNodeBadges(n, parts.roleColor)}</div>
          ${renderHashInconsistencyWarning(n)}
          <div class="node-detail-key mono" style="font-size:11px;word-break:break-all;margin-bottom:6px">${n.public_key}</div>
          <div class="node-full-actions">
            <button class="btn-primary node-action-chip" id="copyUrlBtn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Copy URL</button>
            <button class="btn-primary node-action-chip" id="copyShortUrlBtn" title="Short URL using an 8-char pubkey prefix — easier to send over the mesh (issue #772)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Copy short URL</button>
            <a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="btn-primary node-action-chip"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Analytics</a>
            <a href="#/nodes/${encodeURIComponent(n.public_key)}/reach" class="btn-primary node-action-chip"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Reach</a>
            <a href="#/observers/${encodeURIComponent(n.public_key.toUpperCase())}" class="btn-primary node-action-chip" title="View this pubkey as an observer"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> Observer →</a>
          </div>
          ${renderOwnerClaim(n)}
        </div>`;
  }

  // #1792: the side pane's head: the name, the repeater badges right under
  // it, then the role chips and the status line (as on the full page), the
  // row of buttons on a line of its own (#1981: a 32 px chip under the
  // badges' line made the one row 54 px), and the replaced-hardware note.
  function renderPaneTop(n, roleColor, dupBadge) {
    return `<div class="node-detail-name">${escapeHtml(n.name || '(unnamed)')}${dupBadge}</div>
        <div class="node-badges-slot" data-node-badges hidden></div>
        <div class="node-detail-chips">${renderNodeBadges(n, roleColor)}</div>
        <div class="node-detail-role">
          <button class="btn-primary node-action-chip node-detail-btn" data-pubkey="${encodeURIComponent(n.public_key)}" aria-label="View details for ${escapeHtml(n.name || n.public_key)}"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Details</button>
          <a href="#/nodes/${encodeURIComponent(n.public_key)}/analytics" class="btn-primary node-action-chip"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Analytics</a>
          <a href="#/nodes/${encodeURIComponent(n.public_key)}/reach" class="btn-primary node-action-chip"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Reach</a>
        </div>
        <div class="node-detail-actions"></div>
        ${renderStatusExplanation(n)}
        <div class="node-replacement-slot"></div>`;
  }

  // ─── Neighbor section helpers ───────────────────────────────────────────────

  // Cache: pubkey → { data, ts }
  var _neighborCache = {};

  function getConfidenceIndicator(entry) {
    if (entry.ambiguous) return { icon: '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>', label: 'AMBIGUOUS', cls: 'confidence-ambiguous' };
    // Issue #1638: weight observations by hash-prefix mode. Per firmware
    // (firmware/src/Packet.cpp:13-18) valid wire hash modes are 1/2/3-byte
    // (hash_size==4 is reserved). 1-byte prefixes collide ~8-way across a
    // typical mesh (low ambiguity-resistance); 2-byte ~256-way reduces
    // collision sharply; 3-byte (~16M) is effectively unambiguous. Bucket 0
    // is the legacy/unknown bucket used for edges loaded from the persisted
    // snapshot (no per-mode breakdown stored) — weight is conservative 0.5.
    var modeWeight = { 0: 0.5, 1: 0.125, 2: 0.875, 3: 1.0 };
    var cbm = entry.counts_by_mode || null;
    var weighted;
    if (cbm) {
      weighted = 0;
      var summed = 0;
      for (var k in cbm) {
        if (Object.prototype.hasOwnProperty.call(cbm, k)) {
          var w = modeWeight[k] != null ? modeWeight[k] : 0.5; // unknown mode → conservative
          var c = cbm[k] || 0;
          weighted += w * c;
          summed += c;
        }
      }
      // If the flat Count exceeds the sum of the per-mode breakdown (e.g.
      // partial breakdown after merging a legacy-snapshot edge with new
      // sightings), apportion the delta to the legacy/unknown bucket so
      // we honestly count every observation without inflating its weight.
      var total = entry.count || 0;
      if (total > summed) {
        weighted += modeWeight[0] * (total - summed);
      }
    } else {
      // Back-compat: no per-mode breakdown at all → treat all sightings as
      // legacy/unknown bucket (conservative weight).
      weighted = (entry.count || 0) * modeWeight[0];
    }
    if ((entry.count || 0) <= 1 && weighted < 1) {
      return { icon: '<span style="color:var(--status-red)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span>', label: 'LOW', cls: 'confidence-low' };
    }
    // HIGH when EITHER the legacy heuristic clears OR ≥3 unambiguous-equivalent
    // sightings have accumulated (weighted ≥ 3).
    if ((entry.score >= 0.5 && entry.count >= 3) || weighted >= 3) {
      return { icon: '<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span>', label: 'HIGH', cls: 'confidence-high' };
    }
    return { icon: '<span style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg></span>', label: 'MEDIUM', cls: 'confidence-medium' };
  }

  function renderNeighborRows(neighbors, limit) {
    var sorted = neighbors.slice().sort(function(a, b) {
      return (b.count || 0) - (a.count || 0);
    });
    var items = limit ? sorted.slice(0, limit) : sorted;
    return items.map(function(nb) {
      var conf = getConfidenceIndicator(nb);
      // #1340 M2: resolved / "ambiguous: N possible" / "unknown node", one
      // shared helper (neighbor-list.js) for the page and the side pane.
      var kind = NeighborList.classifyNeighbor(nb).kind;
      var name = NeighborList.neighborLabel(nb);
      var nameHtml = NeighborList.nameCellHtml(nb, escapeHtml);
      var role = nb.role || '—';
      var roleBadge = nb.role
        ? '<span class="badge" style="' + (ROLE_COLORS[nb.role] ? ((window.aaBadgeStyle && window.aaBadgeStyle(ROLE_COLORS[nb.role])) || 'background:' + ROLE_COLORS[nb.role] + ';color:#fff') : 'background:var(--surface-2);color:var(--text)') + ';font-size:10px">' + escapeHtml(role) + '</span>'
        : '<span class="text-muted">—</span>';
      var scoreTitle = 'Observations: ' + nb.count;
      if (nb.counts_by_mode) {
        var parts = [];
        [1, 2, 4, 6].forEach(function(m) {
          if (nb.counts_by_mode[m]) parts.push(m + '-byte: ' + nb.counts_by_mode[m]);
        });
        if (parts.length) scoreTitle += ' (' + parts.join(', ') + ')';
      }
      if (nb.avg_snr != null) scoreTitle += ' · Avg SNR: ' + Number(nb.avg_snr).toFixed(1) + ' dB';
      var distanceCell = nb.distance_km != null
        ? formatDistance(Number(nb.distance_km))
        : '<span class="text-muted">—</span>';
      var showOnMap = kind === 'resolved'
        ? ' <button class="btn-link neighbor-show-map" data-pubkey="' + escapeHtml(nb.pubkey) + '" style="font-size:11px;padding:1px 6px;white-space:nowrap"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg> Map</button>'
        : '';
      var lastSeenVal = nb.last_seen ? new Date(nb.last_seen).getTime() : 0;
      var distanceVal = nb.distance_km != null ? Number(nb.distance_km) : '';
      return '<tr data-kind="' + kind + '">' +
        '<td data-value="' + escapeHtml(name.toLowerCase()) + '"' + (kind === 'resolved' ? '' : ' class="nb-name-wrap"') + ' style="font-weight:600">' + nameHtml + '</td>' +
        '<td data-value="' + escapeHtml(role.toLowerCase()) + '">' + roleBadge + '</td>' +
        '<td data-value="' + Number(nb.score || 0) + '" title="' + escapeHtml(scoreTitle) + '">' + Number(nb.score).toFixed(2) + '</td>' +
        '<td data-value="' + (nb.count || 0) + '">' + nb.count + '</td>' +
        '<td data-value="' + lastSeenVal + '">' + renderNodeTimestampHtml(nb.last_seen) + '</td>' +
        '<td data-value="' + distanceVal + '">' + distanceCell + '</td>' +
        '<td><span title="' + conf.label + '">' + conf.icon + '</span></td>' +
        '<td class="col-action" style="text-align:right">' + showOnMap + '</td>' +
        '</tr>';
    }).join('');
  }

  function renderNeighborTable(neighbors, limit) {
    // #1832: the table is wider than a phone's card or the side pane; the
    // wrap scrolls sideways so the page does not. On the full page from
    // 641 px the table fits and the wrap stays open (style.css), so the
    // sticky header keeps working.
    return '<div class="table-fluid-wrap"><table class="data-table neighbor-sort-table" style="font-size:12px">' +
      '<thead><tr>' +
      '<th scope="col" data-sort-key="name">Neighbor</th>' +
      '<th scope="col" data-sort-key="role">Role</th>' +
      '<th scope="col" data-sort-key="score" data-type="numeric" data-sort-default="desc">Score</th>' +
      '<th scope="col" data-sort-key="count" data-type="numeric" data-sort-default="desc">Obs</th>' +
      '<th scope="col" data-sort-key="last_seen" data-type="numeric" data-sort-default="desc">Last Seen</th>' +
      '<th scope="col" data-sort-key="distance" data-type="numeric">Distance</th>' +
      '<th scope="col">Conf</th><th scope="col" class="col-action"><span class="sr-only">Map</span></th>' +
      '</tr></thead>' +
      '<tbody>' + renderNeighborRows(neighbors, limit) + '</tbody></table></div>';
  }

  // #1877: a redraw of the node page (theme-refresh, a timestamp-mode or
  // customizer change) replaces the neighbour list. The hop prefixes of the
  // "ambiguous: N possible" lists open in `root` before it, opened again in
  // the new list by renderNeighborData, so the reader keeps what they
  // opened. With the list in the 5-minute cache it is drawn with the page,
  // so the focus hand-off after it (holdFocus) finds a focused candidate's
  // replacement; a list that has to be fetched again comes later, opened
  // again but without the focus. A list still on its way (a spinner) keeps
  // what it is to open (_openCandidates), for a second redraw before it.
  function openCandidateLists(root) {
    if (!root) return null;
    if (root._openCandidates) return root._openCandidates;
    var open = [];
    root.querySelectorAll('details.nb-candidates[open]').forEach(function (d) { open.push(d.getAttribute('data-prefix')); });
    return open.length ? open : null;
  }

  function reopenCandidateLists(root, open) {
    if (!open) return;
    root.querySelectorAll('details.nb-candidates').forEach(function (d) {
      if (open.indexOf(d.getAttribute('data-prefix')) >= 0) d.open = true;
    });
  }

  // opts.openCandidates: openCandidateLists() of the list this one replaces.
  function fetchAndRenderNeighbors(pubkey, containerId, opts) {
    opts = opts || {};
    var limit = opts.limit || 0;
    var headerSelector = opts.headerSelector;
    var viewAllPubkey = opts.viewAllPubkey;
    var openCandidates = opts.openCandidates || null;

    // Always set spinner as initial DOM state (synchronous) so tests can observe it
    var spinnerEl = document.getElementById(containerId);
    if (spinnerEl) {
      spinnerEl.innerHTML = '<div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading neighbors…</div>';
      spinnerEl._openCandidates = openCandidates;
    }

    // Check cache
    var cached = _neighborCache[pubkey];
    if (cached && (Date.now() - cached.ts < 300000)) { // 5 min cache
      renderNeighborData(cached.data, containerId, limit, headerSelector, viewAllPubkey, openCandidates);
      return;
    }

    api('/nodes/' + encodeURIComponent(pubkey) + '/neighbors', { ttl: CLIENT_TTL.nodeDetail }).then(function(data) {
      _neighborCache[pubkey] = { data: data, ts: Date.now() };
      // #1589: the view may show another node by now.
      if (!lateSlot(containerId, pubkey)) return;
      renderNeighborData(data, containerId, limit, headerSelector, viewAllPubkey, openCandidates);
    }).catch(function() {
      var el = lateSlot(containerId, pubkey);
      if (el) el.innerHTML = '<div class="text-muted" style="padding:8px">Could not load neighbor data</div>';
    });
  }

  // #1340 M2: weak rows (NeighborList.isWeakNeighbor) are hidden unless the
  // hash carries ?neighbors=all, so a re-render (theme-refresh, the pane
  // opened again) and a shared link show the same rows.
  function renderNeighborData(data, containerId, limit, headerSelector, viewAllPubkey, openCandidates) {
    var el = document.getElementById(containerId);
    if (!el) return;
    var h = headerSelector ? document.querySelector(headerSelector) : null;
    if (!data || !data.neighbors || !data.neighbors.length) {
      el.innerHTML = '<div class="text-muted" style="padding:8px">No neighbor data available yet. Neighbor relationships are built from observed packet paths over time.</div>';
      if (h) h.textContent = 'Neighbors (0)';
      return;
    }
    var part = NeighborList.partitionNeighbors(data.neighbors, NeighborList.showAllFromHash(location.hash));
    if (h) h.textContent = NeighborList.headingText(part);
    var rows = part.rows;
    var html = rows.length ? renderNeighborTable(rows, limit) : '';
    if (limit && rows.length > limit) {
      html += '<div style="margin-top:6px;text-align:right"><button class="btn-link show-all-neighbors-btn" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">Show ' + (rows.length - limit) + ' more <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-down"/></svg></button></div>';
    } else if (!limit && rows.length > 5) {
      // Collapse toggle when expanded (#855)
      html += '<div style="margin-top:6px;text-align:right"><button class="btn-link collapse-neighbors-btn" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">Show fewer <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-up"/></svg></button></div>';
    }
    if (part.weak) {
      html += '<div class="neighbor-weak-note text-muted">' + escapeHtml(NeighborList.hiddenNoteText(part)) +
        ' <button type="button" class="btn-link neighbor-weak-toggle" aria-pressed="' + part.showAll + '">' + escapeHtml(NeighborList.toggleLabel(part)) + '</button></div>';
    }
    el.innerHTML = html;
    el._openCandidates = null;
    reopenCandidateLists(el, openCandidates);

    // Wire "Show all neighbors" expand button (#855)
    var expandBtn = el.querySelector('.show-all-neighbors-btn');
    if (expandBtn) {
      expandBtn.addEventListener('click', function() {
        renderNeighborData(data, containerId, 0, headerSelector, null);
      });
    }
    // Wire collapse button (#855)
    var collapseBtn = el.querySelector('.collapse-neighbors-btn');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', function() {
        renderNeighborData(data, containerId, 5, headerSelector, null);
      });
    }
    // #1340 M2: weak rows on/off. replaceState (no hashchange, no re-init);
    // the re-render reads the URL like every other render.
    var weakBtn = el.querySelector('.neighbor-weak-toggle');
    if (weakBtn) {
      weakBtn.addEventListener('click', function() {
        history.replaceState(null, '', NeighborList.hashWithShowAll(location.hash, !part.showAll));
        renderNeighborData(data, containerId, limit, headerSelector, viewAllPubkey);
      });
    }

    // Initialize TableSort on neighbor table
    var neighborTable = el.querySelector('.neighbor-sort-table');
    if (neighborTable && window.TableSort) {
      TableSort.init(neighborTable, {
        defaultColumn: 'count',
        defaultDirection: 'desc'
      });
    }

    // Wire up "Show on Map" buttons via event delegation. Once per
    // container: the expand/collapse/weak re-renders reuse it and used to
    // stack one listener per render.
    if (!el._neighborMapWired) {
      el._neighborMapWired = true;
      el.addEventListener('click', function(e) {
        var btn = e.target.closest('.neighbor-show-map');
        if (!btn) return;
        var pk = btn.getAttribute('data-pubkey');
        if (pk) location.hash = '#/map?node=' + encodeURIComponent(pk);
      });
    }
  }

  // ─── End neighbor helpers ─────────────────────────────────────────────────

  // #254: the Affinity Debug card (only shown with debugAffinity). Its heading is
  // a disclosure button, with caret-right when collapsed and caret-down when
  // expanded (#189), and aria-expanded on the button follows the body. The click
  // is handled by onFullBodyClick, delegated from #nodeFullBody.
  function affinityDebugCaretHtml(expanded) {
    return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-' + (expanded ? 'down' : 'right') + '"/></svg>';
  }

  function renderAffinityDebugCard() {
    return `<div class="node-full-card" id="node-affinity-debug" style="display:none">
          <h4><button type="button" class="affinity-debug-toggle" aria-expanded="false" aria-controls="affinityDebugBody"><span class="toggle-icon">${affinityDebugCaretHtml(false)}</span> <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Affinity Debug</button></h4>
          <div class="affinity-debug-body" id="affinityDebugBody" hidden>
            <div id="affinityDebugContent"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading debug data…</div></div>
          </div>
        </div>`;
  }

  function toggleAffinityDebug(btn) {
    const expanded = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(expanded));
    const body = btn.ownerDocument.getElementById(btn.getAttribute('aria-controls'));
    if (body) body.hidden = !expanded;
    const icon = btn.querySelector('.toggle-icon');
    if (icon) icon.innerHTML = affinityDebugCaretHtml(expanded);
    return expanded;
  }

  function onFullBodyClick(e) {
    const btn = e.target.closest && e.target.closest('.affinity-debug-toggle');
    if (btn) toggleAffinityDebug(btn);
  }

  let directNode = null; // set when navigating directly to #/nodes/:pubkey

  // #1390: each view (full page or pane) has a promise that settles when
  // its press is over. The browser gives no click when the pressed element is
  // replaced or moved in between, so a re-render waits for it.
  let fullNodeDrawnAt = 0;
  const nodePress = new WeakMap();
  // A touch's click comes a task or more after its pointerup; a scroll or a
  // drag gives none.
  const PRESS_CLICK_MS = 50;
  // A press that lasts longer than this is no tap (a text selection, a long
  // press), and a pointerup can be lost: the re-render does not wait on.
  const PRESS_MAX_MS = 1000;
  function onNodePress(e) {
    const view = e.currentTarget;
    const press = new Promise(resolve => {
      let timer = 0;
      // The page's own click handlers run before the press is over.
      const clicked = () => over(0);
      const lifted = () => over(PRESS_CLICK_MS);
      const over = ms => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          window.removeEventListener('pointerup', lifted, true);
          window.removeEventListener('pointercancel', lifted, true);
          window.removeEventListener('click', clicked, true);
          if (nodePress.get(view) === press) nodePress.delete(view);
          resolve();
        }, ms);
      };
      over(PRESS_MAX_MS);
      window.addEventListener('pointerup', lifted, true);
      window.addEventListener('pointercancel', lifted, true);
      window.addEventListener('click', clicked, true);
    });
    nodePress.set(view, press);
  }

  // #259: the full-screen node view's Escape-to-go-back handler. Module level
  // so every init() registers the same reference and destroy() can remove it.
  function _nodesEsc(e) {
    // A slide-over left open over this page (browser Back) takes the first press.
    if (e.key === 'Escape' && !e.defaultPrevented) {
      document.removeEventListener('keydown', _nodesEsc);
      location.hash = listHashFrom(location.hash);
    }
  }

  // #1127 F6: a second tap on a section link to the hash the page is already
  // on (the owner badge, "variable hash size") scrolls to the section.
  // Module level, so a repeat add is a no-op and destroy() removes it.
  function _onSectionLinkRetap(e) {
    if (window.DeepLinkScroll) window.DeepLinkScroll.retap(e, { hash: location.hash, doc: document });
  }

  // #259: the list view's Escape-to-close-the-detail-panel handler, same class
  // of leak. It used to be a fresh closure registered inside renderLeft(), and
  // renderLeft() runs on every load of the list -- a visit, a region change, a
  // filter change -- so the listeners stacked and were never removed. Module
  // level means a repeat add is a DOM no-op and destroy() can take it off.
  function _nodesPanelEsc(e) {
    if (e.key !== 'Escape') return;
    const panel = document.getElementById('nodesRight');
    if (!panel || panel.classList.contains('empty')) return;
    closeDetailView();
    panel.classList.add('empty');
    panel.innerHTML = '<span>Select a node to view details</span>';
    selectedKey = null;
    history.replaceState(null, '', listHash());
    renderRows();
  }

  let regionChangeHandler = null;
  let areaChangeHandler = null;
  let dagiChangeHandler = null;
  let packetCountHelpCleanup = null;

  // A phone has no side pane: a node opens as the full page. init (a shared
  // pane URL) and selectNode (a row tap) must agree on that width, or a
  // phone could push the full page from a pane URL again (review N6).
  function isPhoneLayout() { return window.innerWidth <= 640; }

  function init(app, routeParam) {
    // #1033 E F2: a phone has no side pane, so a shared pane URL
    // (#/nodes?node=<key>) opens the full page. Replace, not push: a pushed
    // #/nodes/<key> made Back land on ?node= again, which pushed the full
    // page again, so Back never left the node.
    if (!routeParam && isPhoneLayout()) {
      const paneNode = getHashParams().get('node');
      if (paneNode) {
        // #2069: the pane URL's list params (its area) come along.
        history.replaceState(null, '', '#/nodes/' + encodeURIComponent(paneNode) + listHashFrom(location.hash).slice('#/nodes'.length));
        routeParam = paneNode;
      }
    }
    directNode = routeParam || null;
    // #1780: the badges' one request starts with the route, beside the
    // node's own, so they are usually in at the first drawing.
    if (window.NodeBadges) window.NodeBadges.load();
    if (packetCountHelpCleanup) packetCountHelpCleanup();
    packetCountHelpCleanup = setupPacketCountHelp(app);

    if (directNode) {
      // Full-screen single node view (desktop + mobile).
      // Reached via the Details link or a deep link to #/nodes/{pubkey}.
      // Row clicks use history.replaceState (no hashchange → no re-init),
      // so the split-panel UX on desktop is preserved.
      app.innerHTML = `<div class="node-fullscreen">
        <div class="node-full-header">
          <button class="detail-back-btn node-back-btn" id="nodeBackBtn" aria-label="Back to nodes">←</button>
          <span class="node-full-title">Loading…</span>
        </div>
        <div class="node-full-body" id="nodeFullBody">
          <div class="text-center text-muted" style="padding:40px">Loading…</div>
        </div>
      </div>`;
      document.getElementById('nodeBackBtn').addEventListener('click', () => { location.hash = listHashFrom(location.hash); });
      // Wired once here: loadFullNode re-renders the body (theme-refresh) and
      // would stack listeners.
      document.getElementById('nodeFullBody').addEventListener('click', onFullBodyClick);
      document.getElementById('nodeFullBody').addEventListener('pointerdown', onNodePress, true);
      fullNodeDrawnAt = 0;
      loadFullNode(directNode);
      // Escape to go back to nodes list. #259: one listener, not one per visit.
      // It used to be a fresh closure per init() that only unhooked itself when
      // Escape fired, so node A -> B -> C stacked three and one Escape wrote the
      // same hash three times. _nodesEsc is a stable module-level reference, so
      // a repeat add is a DOM no-op, and destroy() takes it off again.
      document.addEventListener('keydown', _nodesEsc);
      document.addEventListener('click', _onSectionLinkRetap);
      return;
    }

    // Reset list-view state to defaults, then override from URL params
    activeTab = 'all';
    search = '';
    const _listUrlParams = getHashParams();
    const _urlTab = _listUrlParams.get('tab');
    const _urlSearch = _listUrlParams.get('search');
    if (_urlTab && TABS.some(function(t) { return t.key === _urlTab; })) activeTab = _urlTab;
    if (_urlSearch) search = _urlSearch;
    const _urlNode = _listUrlParams.get('node');
    // #749 — restore sort from URL (overrides localStorage persistence).
    var _urlSort = _listUrlParams.get('sort');
    if (_urlSort && window.URLState) {
      var _parsedSort = URLState.parseSort(_urlSort);
      if (_parsedSort && _parsedSort.column) {
        try { localStorage.setItem('meshcore-nodes-sort', JSON.stringify(_parsedSort)); } catch {}
        _fallbackSortState = _parsedSort;
      }
    }

    app.innerHTML = `<div class="nodes-page">
      <div class="nodes-topbar">
        <input type="text" class="nodes-search" id="nodeSearch" placeholder="Search by name or pubkey prefix…" aria-label="Search nodes by name or pubkey prefix">
        <div class="nodes-counts" id="nodeCounts"></div>
        <button class="btn-secondary nodes-export-btn" id="nodesExportBtn" disabled
          title="Download the visible nodes as a MeshCore companion config">Export JSON</button>
      </div>
      <div id="nodesRegionFilter" class="region-filter-container"></div>
      <div id="nodesAreaFilter" style="display:none"></div>
      <div id="nodesDagiFilter" class="dagi-filter-container" style="display:none"></div>
      <div id="nodesDagiNotice" class="dagi-notice" role="status" hidden></div>
      <div class="split-layout">
        <div class="panel-left" id="nodesLeft" aria-live="polite" aria-relevant="additions removals"></div>
        <div class="panel-right empty" id="nodesRight"><span>Select a node to view details</span></div>
      </div>
    </div>`;

    document.getElementById('nodesRight').addEventListener('pointerdown', onNodePress, true);
    RegionFilter.init(document.getElementById('nodesRegionFilter'));
    AreaFilter.init(document.getElementById('nodesAreaFilter'));
    regionChangeHandler = RegionFilter.onChange(function () { _allNodes = null; _fleetSkew = null; loadNodes(); });
    areaChangeHandler = AreaFilter.onChange(function () { _allNodes = null; _fleetSkew = null; loadNodes(); });
    if (window.DagiFilter) {
      DagiFilter.init(document.getElementById('nodesDagiFilter'));
      dagiChangeHandler = DagiFilter.onChange(function () { _allNodes = null; _fleetSkew = null; loadNodes(); });
    }

    if (search) {
      var _si = document.getElementById('nodeSearch');
      if (_si) _si.value = search;
    }

    document.getElementById('nodeSearch').addEventListener('input', debounce(e => {
      search = e.target.value;
      updateNodesUrl();
      loadNodes();
    }, 250));

    document.getElementById('nodesExportBtn').addEventListener('click', function () {
      // WYSIWYG (#1889): computeDisplayOrder() is the same helper
      // renderRows() uses, so the exported file's row order always
      // matches what's on screen -- sort column/direction, then claimed,
      // then favorites -- never the raw unsorted `nodes` array.
      window.NodesExport.download(computeDisplayOrder(nodes), AreaFilter.getSelected());
    });

    loadNodes();
    // #1033 E: a reload or a shared link of the pane (#/nodes?node=<key>).
    if (_urlNode) selectNode(_urlNode);
    // Auto-refresh when ADVERT packets arrive via WebSocket (fixes #131)
    wsHandler = debouncedOnWS(function (msgs) {
      const advertMsgs = msgs.filter(isAdvertMessage);
      if (!advertMsgs.length) return;

      // #279: invalidateApiCache() clears only the TTL cache, so a plain
      // loadNodes(true) could still join a /nodes request that was already
      // in flight -- one the server may have answered before this advert
      // arrived, leaving the node that just advertised out of the list.
      // Same shape as the #243 /channels bug, and the same call-site fix:
      // bust never joins an in-flight request and takes its slot, so a
      // later plain load joins this newer one. A refresh that fetches
      // nothing (the in-place branch below) is unaffected.
      if (!_allNodes) {
        invalidateApiCache('/nodes');
        loadNodes(true, { bust: true });
        return;
      }

      // #1023 M4: an advert whose name starts with a hidden-name prefix is
      // a node hiding itself. Its name and position are never written into
      // the list: a listed node is dropped, an unlisted one is not reloaded
      // (the server leaves it out anyway). Neither costs a request.
      const hiddenPrefixes = window.MC_HIDDEN_NAME_PREFIXES || [];
      const byKey = new Map(_allNodes.map(n => [n.public_key, n]));
      let needReload = false;
      let dropped = null;
      for (const m of advertMsgs) {
        const payload = m.data && m.data.decoded && m.data.decoded.payload;
        const pubKey = payload && (payload.pubKey || payload.public_key);
        if (!pubKey) { needReload = true; break; }

        if (isHiddenNodeName(payload.name, hiddenPrefixes)) {
          (dropped || (dropped = new Set())).add(pubKey);
          continue;
        }
        const existing = byKey.get(pubKey);
        if (existing) {
          if (payload.name) existing.name = payload.name;
          if (payload.lat != null) existing.lat = payload.lat;
          if (payload.lon != null) existing.lon = payload.lon;
          const ts = m.data.packet && (m.data.packet.timestamp || m.data.packet.first_seen);
          if (ts) existing.last_seen = ts;
        } else {
          needReload = true;
          break;
        }
      }

      if (needReload) {
        _allNodes = null;
        _fleetSkew = null;
        invalidateApiCache('/nodes');
      } else if (dropped) {
        _allNodes = _allNodes.filter(n => !dropped.has(n.public_key));
        // A cached /nodes answer still lists it; don't let a later load reuse it.
        invalidateApiCache('/nodes');
      }
      loadNodes(true, { bust: true });  // #279, as above
    }, 5000);
  }

  /**
   * Fetch node detail + health data in parallel.
   * Both selectNode() and loadFullNode() need the same data —
   * this shared helper avoids duplicating the fetch logic (fixes #391).
   * It is the only caller that asks for the Recent Adverts route breakdown
   * (#2073, the advertRoutes opt-in, docs/api-spec.md); other node-detail
   * fetches stay on the plain URL, which the server answers as before.
   */
  async function fetchNodeDetail(pubkey) {
    const [nodeData, healthData] = await Promise.all([
      api('/nodes/' + encodeURIComponent(pubkey) + '?include=advertRoutes', { ttl: CLIENT_TTL.nodeDetail }),
      api('/nodes/' + encodeURIComponent(pubkey) + '/health', { ttl: CLIENT_TTL.nodeDetail }).catch(() => null),
      window.MeshConfigReady
    ]);
    nodeData.healthData = healthData;
    return nodeData;
  }

  /**
   * #1340 M3: fills the .node-replacement-slot under root with the
   * replaced-hardware hint of a node-detail answer (data.replacement), built
   * by NodeReplacement with the DOM only. Leaves the slot empty without one.
   */
  function fillReplacementSlot(root, data) {
    const slot = root && root.querySelector('.node-replacement-slot');
    if (!slot || !window.NodeReplacement) return null;
    const el = window.NodeReplacement.render(data && data.replacement, { doc: document, formatDate: formatAbsoluteTimestamp });
    if (el) slot.appendChild(el);
    return el;
  }

  /** #1954: did the reader have the badge fold open in root? Read just
   *  before a redraw replaces root. A fold still waiting for its answer
   *  (a redraw before the badges came) carries the mark instead. */
  function badgesWereOpen(root) {
    return !!(root && root.querySelector('.node-badges-fold[open], [data-reopen-badges][hidden]'));
  }

  /**
   * #1780: fills the [data-node-badges] slot under root with the node's
   * repeater badges (NodeBadges: one shared answer, started at route
   * entry). The slot stays hidden without any; only repeaters have them.
   */
  function fillRepeaterBadges(root, n, inPane, badgesOpen) {
    const slot = root && root.querySelector('[data-node-badges]');
    if (!slot || !window.NodeBadges || !n || String(n.role || '').toLowerCase() !== 'repeater') return;
    // Under 768 px the sentences fold behind one tap, the pills stay
    // under the name (review F3): the block that can still arrive late
    // is one row of pills, not the whole list. The side pane is as narrow
    // on a wide screen, so it always folds.
    const narrow = !!inPane || !!(window.matchMedia && window.matchMedia('(max-width: 767px)').matches);
    window.NodeBadges.fill(slot, n.public_key, narrow ? 'fold' : 'list', { reopen: badgesOpen });
  }

  /**
   * #199: the node page for a key with no nodes row. The 404 body of
   * /api/nodes/{pubkey} carries the key's inactive_nodes row (retired after
   * retention.nodeDays without an advert) and/or its observer row. Returns
   * { title, html } explaining that state, or null when the instance knows
   * nothing about the key (the generic "Node not found" then stays).
   */
  function missingNodeView(pubkey, notFound) {
    const inactive = notFound && notFound.inactive_node;
    const observer = notFound && notFound.observer;
    if (!inactive && !observer) return null;
    const name = (inactive && inactive.name) || (observer && observer.name) || '';
    // #1038 M5: a short key (a prefix) resolves to the row's full key.
    const key = (inactive && inactive.public_key) || pubkey || '';
    const when = (iso) => '<span title="' + escapeHtml(timeAgo(iso)) + '">' + escapeHtml(formatAbsoluteTimestamp(iso)) + '</span>';
    const rows = [];
    let headline, explanation;
    if (inactive) {
      headline = 'Inactive node';
      // The record, not the device (#208): an observer can be uploading now
      // while its node row is still in inactive_nodes.
      explanation = 'No advert heard since ' + when(inactive.last_seen) + '; this node is listed as inactive. ' +
        'Nodes without an advert inside the retention window are moved off the node list until they advertise again.';
      rows.push(['Name', escapeHtml(inactive.name || '—')], ['Role', escapeHtml(inactive.role || '—')], ['Last advert', when(inactive.last_seen)]);
    } else {
      headline = 'No node record';
      explanation = 'This device uploads as an observer, but no advert from it has been heard here, so it has no node record.';
      rows.push(['Name', escapeHtml(observer.name || '—')]);
    }
    if (observer) rows.push(['Last upload as observer', when(observer.last_seen)]);
    const observerLink = observer
      ? '<a href="#/observers/' + encodeURIComponent(observer.id) + '" class="btn-primary" style="text-decoration:none;padding:6px 14px">View observer →</a>'
      : '';
    const html =
      '<div class="node-full-card" style="padding:24px;margin:16px auto;max-width:560px">' +
        '<div style="font-size:18px;font-weight:600;margin-bottom:8px;text-align:center">' + headline + '</div>' +
        '<div class="mono" style="font-size:11px;color:var(--text-muted);word-break:break-all;margin-bottom:12px;text-align:center">' + escapeHtml(key) + '</div>' +
        '<p style="color:var(--text-muted);margin:0 0 12px">' + explanation + '</p>' +
        '<dl style="margin:0 0 16px;display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:13px">' +
          rows.map(r => '<dt>' + r[0] + '</dt><dd style="margin:0">' + r[1] + '</dd>').join('') +
        '</dl>' +
        '<div class="node-replacement-slot"></div>' +
        '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
          observerLink +
          '<a href="' + escapeHtml(listHashFrom(location.hash)) + '" class="btn-primary" style="text-decoration:none;padding:6px 14px">← Back to Nodes</a>' +
        '</div>' +
      '</div>';
    return { title: name || key.slice(0, 12) + '…', html };
  }

  // #382: help for the "Total Packets" count. The text depends on what the cell
  // actually shows: the seen count exists only in the full view, and the
  // advert_count fallback is not a transmission count.
  function packetCountHelpText(opts) {
    if (opts.fallback) {
      return 'No packet statistics are available for this node, so this shows its advert count (adverts recorded for this node), not a count of transmissions.';
    }
    return 'Total Packets counts distinct transmissions involving this node as an originator, destination, or resolved relay. ' +
      'It covers the current packet window (the in-memory packet store, limited by retention and the maximum packet count), not all time.' +
      (opts.showSeen ? ' The seen count totals observations of those transmissions; one transmission can have multiple observations.' : '');
  }

  function renderPacketCountLabel(id, opts) {
    return `<button type="button" class="sort-help node-packet-count-help" aria-label="Total Packets help" aria-describedby="${id}">Total Packets <span aria-hidden="true">ⓘ</span><span class="sort-help-tip" id="${id}" role="tooltip">${escapeHtml(packetCountHelpText(opts))}</span></button>`;
  }

  function setupPacketCountHelp(app) {
    let activeHelp = null;
    let frame = 0;

    function position() {
      if (!activeHelp || !activeHelp.isConnected) { activeHelp = null; return; }
      const tip = activeHelp.querySelector('.sort-help-tip');
      if (!tip.offsetHeight) return;
      const trigger = activeHelp.getBoundingClientRect();
      const container = activeHelp.closest('#nodesRight, #nodeFullBody');
      if (!container) return;
      const bounds = container.getBoundingClientRect();
      const top = Math.max(0, bounds.top);
      const bottom = Math.min(window.innerHeight, bounds.bottom);
      const left = Math.max(0, bounds.left);
      const right = Math.min(window.innerWidth, bounds.right);
      if (trigger.bottom <= top || trigger.top >= bottom) {
        activeHelp.classList.add('help-dismissed');
        return;
      }
      tip.style.maxWidth = (right - left) + 'px';
      tip.style.left = Math.max(left - trigger.left, Math.min(0, right - trigger.left - tip.offsetWidth)) + 'px';
      const height = tip.offsetHeight;
      const preferredTop = trigger.top - height < top ? trigger.bottom : trigger.top - height;
      tip.style.top = (Math.max(top, Math.min(preferredTop, bottom - height)) - trigger.top) + 'px';
      tip.style.bottom = 'auto';
    }

    function open(event) {
      const help = event.target.closest('.node-packet-count-help');
      if (!help || help.contains(event.relatedTarget)) return;
      activeHelp = help;
      help.classList.remove('help-dismissed');
      if (event.type === 'pointerover') help.classList.toggle('help-touch', event.pointerType === 'touch');
      position();
    }

    function schedule() {
      if (!activeHelp || frame) return;
      frame = requestAnimationFrame(() => { frame = 0; position(); });
    }

    function dismiss(event) {
      if (event.key !== 'Escape' || !activeHelp || !activeHelp.isConnected ||
          !activeHelp.querySelector('.sort-help-tip').offsetHeight) return;
      activeHelp.classList.add('help-dismissed');
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    app.addEventListener('pointerover', open);
    app.addEventListener('focusin', open);
    app.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    // Capture also dismisses hover-only help before the page's Escape shortcuts.
    document.addEventListener('keydown', dismiss, true);
    return () => {
      app.removeEventListener('pointerover', open);
      app.removeEventListener('focusin', open);
      app.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('keydown', dismiss, true);
      cancelAnimationFrame(frame);
      activeHelp = null;
    };
  }

  // The parts of the full node page and of the side pane that fill in after
  // a request and that a re-render of the same node keeps until their answer
  // comes (paths, clock skew). Neighbors render again from their cache in
  // the same task. The relays card (#951 M2) is kept with its answer, its
  // open state and its window.
  const FULL_NODE_LATE_PARTS = ['fullPathsSection', 'node-clock-skew', 'node-relays'];
  // ?section= values that name a section by another id (#951 M2: the
  // owner's ?section=relays is the card #node-relays).
  const SECTION_ALIASES = { relays: 'node-relays' };
  const PANE_LATE_PARTS = ['pathsSection', 'node-clock-skew'];

  // What a render of the full node page or the side pane (`view`) keeps
  // from the view it replaces: the reader's scrollTop and the parts named by
  // `ids` (byId looks them up). Only a re-render of the node already shown
  // keeps anything; a first render and another node start fresh (null).
  function nodeViewKeep(view, pubkey, byId, ids) {
    if (view.getAttribute('data-node') !== pubkey) return null;
    return { scrollTop: view.scrollTop, parts: ids.map(byId) };
  }

  // #1589: true when `el` is inside the side pane or the full node page and
  // that view shows node `pubkey` (its data-node). A section that fills in
  // after its own request checks this when the answer comes: by then the
  // reader may have moved on to another node, whose view has a section with
  // the same id.
  function viewShowsNode(el, pubkey) {
    const view = el && el.closest ? el.closest('#nodeFullBody, #nodesRight') : null;
    return !!view && view.getAttribute('data-node') === pubkey;
  }

  // The element `id` for a late answer about node `pubkey`: null when the
  // view that holds it now shows another node (or none), so the answer is
  // dropped.
  function lateSlot(id, pubkey) {
    const el = document.getElementById(id);
    return viewShowsNode(el, pubkey) ? el : null;
  }

  // Put the kept parts back in place of their fresh, empty copies.
  function restoreKeptParts(keep) {
    if (keep) keep.parts.forEach(old => {
      const fresh = old && document.getElementById(old.id);
      if (fresh && fresh !== old) fresh.replaceWith(old);
    });
  }

  // The heading of #fullPathsSection for an answer of /nodes/<pk>/paths (null
  // when it failed). Written for every answer: a re-render keeps the section,
  // so an empty or failed answer must not leave the old counts in place.
  function fullPathsHeading(pathData) {
    const title = 'Paths Through This Node';
    if (!pathData || !pathData.paths || !pathData.paths.length) return title;
    return `${title} (${pathData.totalPaths} unique, ${pathData.totalTransmissions} transmissions)`;
  }

  async function loadFullNode(pubkey) {
    const body = document.getElementById('nodeFullBody');
    const viewSeq = ++detailViewSeq;
    try {
      const nodeData = await fetchNodeDetail(pubkey);
      while (nodePress.has(body) && viewSeq === detailViewSeq) await nodePress.get(body);
      if (viewSeq !== detailViewSeq || !body.isConnected) return;
      fullNodeDrawnAt = performance.now();
      const healthData = nodeData.healthData;
      const n = nodeWithHealthActivity(nodeData.node, (healthData && healthData.stats) || {}, nodeData.recentAdverts || []);
      const adverts = (nodeData.recentAdverts || []).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      const title = document.querySelector('.node-full-title');
      if (title) title.textContent = plainName(n.name || pubkey.slice(0, 12));

      // Same "real fix" convention as GetNodesForAreaAnalytics on the
      // backend: some nodes advertise (0,0) as a "no GPS lock yet"
      // sentinel rather than omitting lat/lon, so that doesn't count as a
      // real fix either -- otherwise it'd plot a bogus marker off the
      // coast of Africa instead of falling back to the estimate below.
      const hasLoc = n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0);
      const placeHtml = renderNodePlace(n.place);
      // Neighbor-centroid estimate (same technique Position-Fix Coverage
      // Gaps, View Path's approx markers, and Suspicious GPS Positions
      // use). Shown alongside a real fix too, not just as a fallback when
      // one's missing -- lets a node flagged by Suspicious GPS Positions
      // be visually cross-checked against its own claimed position.
      const estimatesEnabled = window.EstimatedPositions?.enabled() !== false;
      const hasEstLoc = estimatesEnabled && n.estimated_lat != null && n.estimated_lon != null;

      // Health stats
      const h = healthData || {};
      const stats = h.stats || {};
      const heardByTotal = HeardBy.counts(h).total;
      const recent = h.recentPackets || [];
      const lastHeard = getLastAdvert(n, stats, adverts);

      // General activity was supplied separately by nodeWithHealthActivity.
      const si = getStatusInfo(n);
      const roleColor = si.roleColor;
      const statusLabel = si.statusLabel;
      const statusExplanation = si.explanation;

      const dupMap = buildDupNameMap(_allNodes);
      const dupBadge = dupNameBadge(n.name, n.public_key, dupMap);
      const dupKeys = n.name && dupMap[n.name.toLowerCase()] ? dupMap[n.name.toLowerCase()].filter(function(k) { return k !== n.public_key; }) : [];
      const dupSection = dupKeys.length ? '<div class="dup-also-known" style="font-size:11px;color:var(--text-muted);margin-top:4px">Also known as: ' + dupKeys.map(function(k) { return '<a href="#/nodes/' + encodeURIComponent(k) + '" class="mono" style="font-size:11px">' + escapeHtml(k.slice(0, 12)) + '…</a>'; }).join(', ') + '</div>' : '';

      // A re-render of the node already shown (the load-time theme-refresh, a
      // customizer or timestamp-mode change) keeps the reader's place. The
      // detail map below reads the layout while the owner section is still
      // empty, which clamped scrollTop: the page jumped by hundreds of px
      // under the reader (and under a tap). So the scroll position is put
      // back once the page is in, and the parts that fill in after a request
      // keep what they show until their answer replaces it, so the page has
      // its old height by then.
      // data-node holds the node's full key, also on a #/nodes/<prefix>
      // route: the late sections check it against the key they asked for.
      const keep = nodeViewKeep(body, n.public_key, id => document.getElementById(id), FULL_NODE_LATE_PARTS);
      // #1543: the redraw below replaces the page; the focus goes back to
      // the same control or its replacement once the page is in.
      const handOff = holdFocus(body, body);
      // #1954: the same node redrawn keeps an open badge fold open.
      const badgesOpen = !!keep && badgesWereOpen(body);
      const previousRequests = keep && body.querySelector('#node-requests');
      const openCandidates = keep ? openCandidateLists(body.querySelector('#fullNeighborsContent')) : null;
      // The ?section= hold (#1106) checks the page before it is replaced,
      // since the re-render moves the box too (#1184 review F1, F3).
      if (keep && deepLinkScroll) deepLinkScroll.rerender();
      removeDetailMap();
      body.setAttribute('data-node', n.public_key);
      // The owner's open edit sheet must remember its actual scroll before
      // the old section is detached, even if its scroll event is pending.
      if (keep && antennaClaimView && antennaClaimView.pubkey === n.public_key) antennaClaimView.captureEditScroll();
      body.innerHTML = `
        ${renderFullTopCard(n, { roleColor, dupBadge, dupSection })}

        <div class="node-top-row">
          ${(hasLoc || hasEstLoc) ? `<div class="node-map-wrap"><div id="nodeFullMap" class="node-detail-map" style="height:100%;min-height:200px;border-radius:8px;overflow:hidden"></div></div>` : ''}
          <div class="node-qr-wrap${(hasLoc || hasEstLoc) ? '' : ' node-qr-wrap--full'}">
            <div class="node-qr" id="nodeFullQrCode"></div>
            <div class="mono" style="font-size:10px;color:var(--text-muted);margin-top:8px;word-break:break-all;text-align:center;max-width:180px">${n.public_key.slice(0, 16)}…${n.public_key.slice(-8)}</div>
          </div>
        </div>

        <table class="node-stats-table" id="node-stats">
          <tr><td>Status</td><td><span title="${si.statusTooltip}">${statusLabel}</span> <span style="font-size:11px;color:var(--text-muted);margin-left:4px">${statusExplanation}</span></td></tr>
          <tr><td>Last Heard (advert)</td><td>${renderNodeTimestampHtml(lastHeard)}</td></tr>
          ${(n.role === 'repeater' || n.role === 'room') ? `<tr><td title="Confirmed observed flood-path relay hops; ambiguous hashes and intended direct routes are excluded.">Last Relayed</td><td>${renderRelayActivity(n)}</td></tr>` : ''}
          ${renderTrafficShare(n, true)}
          ${(n.role === 'repeater' || n.role === 'room') && n.bridge_score != null ? (() => {
            // Bridge axis (issue #672 axis 2 of 4): normalized betweenness
            // centrality from the neighbor-edges graph. Distinct from the
            // Traffic-share score above — bridge measures STRUCTURAL
            // importance (how many shortest paths between other node
            // pairs go through this one) regardless of current traffic.
            const b = Number(n.bridge_score) || 0;
            const bpct = (b * 100).toFixed(1);
            let blabel, bcolor;
            if (b >= 0.5) { blabel = 'Critical bridge'; bcolor = 'var(--status-green, #2ecc71)'; }
            else if (b >= 0.2) { blabel = 'Important'; bcolor = 'var(--status-green, #2ecc71)'; }
            else if (b >= 0.05) { blabel = 'Some role'; bcolor = 'var(--status-yellow, #f1c40f)'; }
            else if (b > 0) { blabel = 'Marginal'; bcolor = 'var(--status-orange, #e67e22)'; }
            else { blabel = 'No bridge role'; bcolor = 'var(--text-muted)'; }
            const bbarWidth = Math.max(2, Math.round(b * 100));
            const btooltip = "Normalized betweenness centrality (0..1). How often this node sits on the shortest path between other pairs of nodes in the affinity graph. 1.0 = the most structurally critical node on the mesh. High Bridge + low Traffic share = a quiet but irreplaceable chokepoint.";
            return `<tr id="row-bridge-score" data-bridge-score="${b.toFixed(4)}"><td title="${btooltip}">Bridge score <span style="color:var(--text-muted);cursor:help" aria-label="help">ⓘ</span></td><td><span style="display:inline-block;vertical-align:middle;width:80px;height:8px;background:var(--bg-secondary,#333);border-radius:4px;overflow:hidden;margin-right:6px"><span style="display:block;width:${bbarWidth}%;height:100%;background:${bcolor}"></span></span><span style="color:${bcolor};font-weight:600">${bpct}%</span> <span style="color:var(--text-muted);font-size:11px;margin-left:4px">${blabel}</span></td></tr>`;
          })() : ''}
          ${'default_scope' in n ? (() => {
            // #1865 follow-up: default_scope_confirmed_at non-null means this
            // came from the observer /neighbors report's self.default_scope
            // (a direct firmware self-report), not an inferred advert
            // observation — same "confirmed" treatment as Configured scope
            // below, on the same field the Own-scope row already shows.
            const confirmed = !!n.default_scope_confirmed_at;
            const label = confirmed
              ? `Own scope <span style="color:var(--status-green,#2ecc71)" aria-label="confirmed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg></span>`
              : 'Own scope';
            const title = "This node's own configured region scope (hashRegions) — set in its own adverts. Distinct from Transported scopes below, which are regions this node has relayed for OTHER nodes." +
              (confirmed ? ` Confirmed via the observer /neighbors report's self.default_scope (#1865 follow-up), last confirmed ${escapeHtml(String(n.default_scope_confirmed_at))}.` : '');
            const value = n.default_scope === null ? '<span class="text-muted">—</span>' : n.default_scope === '' ? '<span class="text-muted">unknown scope</span>' : '<span class="badge-scope">' + escapeHtml(n.default_scope) + '</span>';
            return `<tr id="row-own-scope"><td title="${title}">${label}</td><td>${value}</td></tr>`;
          })() : ''}
          ${(n.role === 'repeater' || n.role === 'room') && Array.isArray(n.transported_scopes) && n.transported_scopes.length ? `<tr id="row-transported-scopes"><td title="Distinct region scopes (transmissions.scope_name) of all non-advert packets in which this repeater appears as a path hop. Shows which regions' traffic this repeater has carried (#1751).">Transported scopes</td><td><span style="display:inline-flex;flex-wrap:wrap;gap:3px;vertical-align:middle">${n.transported_scopes.map(sc => '<span class="badge-scope">' + escapeHtml(String(sc)) + '</span>').join('')}</span></td></tr>` : ''}
          ${'configured_scope' in n && n.configured_scope !== null ? `<tr id="row-configured-scope"><td title="Region scopes this node has CONFIGURED, confirmed via an observer /neighbors report (status=responded) — concrete evidence, distinct from observed default scope and transported scopes (#1865).${n.configured_scope_at ? ' Last confirmed ' + escapeHtml(String(n.configured_scope_at)) + '.' : ''}">Configured scope <span style="color:var(--status-green,#2ecc71)" aria-label="confirmed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg></span></td><td>${n.configured_scope === '' ? '<span style="color:var(--text-muted)">none configured</span>' : `<code style="color:var(--link-color)">${escapeHtml(n.configured_scope)}</code>`}</td></tr>` : ''}
          <tr><td>First Seen</td><td>${renderNodeTimestampHtml(n.first_seen)}</td></tr>
          <tr><td>${renderPacketCountLabel('fullNodePacketCountHelp', { fallback: !(stats.totalTransmissions || stats.totalPackets), showSeen: !!(stats.totalObservations && stats.totalObservations !== (stats.totalTransmissions || stats.totalPackets)) })}</td><td>${stats.totalTransmissions || stats.totalPackets || n.advert_count || 0}${stats.totalObservations && stats.totalObservations !== (stats.totalTransmissions || stats.totalPackets) ? ' <span class="text-muted" style="font-size:0.85em">(seen ' + stats.totalObservations + '×)</span>' : ''}</td></tr>
          <tr><td>Packets Today</td><td>${stats.packetsToday || 0}</td></tr>
          ${stats.avgHops ? `<tr><td>Avg Hops</td><td>${stats.avgHops}</td></tr>` : ''}
          ${hasLoc ? `<tr><td>Location</td><td>${Number(n.lat).toFixed(5)}, ${Number(n.lon).toFixed(5)}</td></tr>` : ''}
          ${placeHtml ? `<tr id="row-node-place"><td>Place</td><td>${placeHtml}</td></tr>` : ''}
          ${hasEstLoc ? `<tr><td>${hasLoc ? 'Neighbor Estimate' : 'Location'} <span class="text-muted" style="font-size:10px">(estimated)</span></td><td>~${Number(n.estimated_lat).toFixed(5)}, ~${Number(n.estimated_lon).toFixed(5)} <span class="text-muted" style="font-size:11px">(from ${n.estimated_contributor_count} neighbor${n.estimated_contributor_count === 1 ? '' : 's'}${hasLoc ? ', ' + Number(n.estimated_distance_km).toFixed(1) + ' km from reported position' : ', no real GPS fix'})</span></td></tr>` : ''}
          ${renderEstimatePolicy(hasLoc, true)}
          ${renderHashPrefix(n, true)}
        </table>

        ${(window.OwnerBadge ? window.OwnerBadge.ownable(n) : (n.role === 'repeater' || n.role === 'room')) ? (window.OwnerBadge ? window.OwnerBadge.upgradeHint(n) : '') + '<div class="node-full-card node-owners" id="node-owners" hidden></div>' : ''}
        ${(n.role === 'repeater' || n.role === 'room') ? '<div class="node-full-card" id="node-antenna" hidden></div>' : ''}
        ${n.role === 'repeater' ? '<div class="node-full-card" id="node-telemetry" hidden></div><div class="node-full-card" id="node-remote" hidden></div>' : ''}
        <div class="node-full-card" id="node-scout-update" hidden></div>

        <div class="node-full-card" id="node-packets">
          ${NodeAdverts.render({ recentAdverts: adverts, recentAdvertsByRoute: nodeData.recentAdvertsByRoute, advertCounts: nodeData.advertCounts, advertIntervals: nodeData.advertIntervals }, {
            variant: 'full', idPrefix: 'nodeFullAdverts', tab: NodeAdverts.parseTab(location.hash),
            timestampHtml: renderNodeTimestampHtml, hashSizeInconsistent: !!n.hash_size_inconsistent,
          })}
        </div>

        ${heardByTotal ? `<div class="node-full-card heard-by" id="node-observers">${HeardBy.renderTables(h)}</div>` : ''}

        <div class="node-full-card" id="node-neighbors">
          <h4 id="fullNeighborsHeader">Neighbors</h4>
          <div id="fullNeighborsContent" class="neighbors-full-page"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading neighbors…</div></div>
        </div>

        ${renderAffinityDebugCard()}

        <div class="node-full-card" id="fullPathsSection">
          <h4>Paths Through This Node</h4>
          <div class="path-symbols-legend-wrapper">${(window.HopDisplay && HopDisplay.renderPathSymbolsLegend) ? HopDisplay.renderPathSymbolsLegend() : ''}</div>
          <div id="fullPathsContent"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading paths…</div></div>
        </div>

        <div class="node-full-card node-relays" id="node-relays"></div>

        <div class="node-full-card skew-detail-section" id="node-clock-skew" style="display:none"></div>

        ${window.NodeScopeCheck && window.NodeScopeCheck.applies(n) ? '<div class="node-full-card node-scope-check" id="node-scope-check" hidden></div>' : ''}`;
      fillReplacementSlot(body, nodeData);
      fillRepeaterBadges(body, n, false, badgesOpen);
      restoreKeptParts(keep);
      // Keep the one requests snapshot (including a pending fetch) across a
      // same-node redraw. Insert it before layout/scroll restoration.
      if (window.NodeRequests && window.NodeRequests.applies(n)) {
        const requests = previousRequests && previousRequests.dataset.node === n.public_key
          ? previousRequests : window.NodeRequests.create(n, api);
        if (requests) body.insertBefore(requests, document.getElementById('node-packets'));
      }

      // Map -- shows the real fix (solid pin), the neighbor estimate
      // (dashed pin), or both at once (connected by a dashed line, fit to
      // include both) so a node flagged by Suspicious GPS Positions can be
      // visually cross-checked against its own claimed position.
      if (hasLoc || hasEstLoc) {
        try {
          detailMap = L.map('nodeFullMap', { zoomControl: true, attributionControl: false });
          _applyTilesToNodeMap(detailMap);
          var bounds = [];
          if (hasLoc) {
            L.marker([n.lat, n.lon]).addTo(detailMap).bindPopup(escapeHtml(n.name || n.public_key.slice(0, 12)));
            bounds.push([n.lat, n.lon]);
          }
          if (hasEstLoc) {
            // Dashed pin, same convention as area-nodes-map.js -- this
            // position is an estimate, not a reported GPS fix.
            var estPopup = escapeHtml(n.name || n.public_key.slice(0, 12)) + ' (estimated position' +
              (hasLoc ? ', ' + Number(n.estimated_distance_km).toFixed(1) + ' km from reported position' : ', no real GPS fix') + ')';
            L.circleMarker([n.estimated_lat, n.estimated_lon], {
              radius: 8, color: getComputedStyle(document.documentElement).getPropertyValue('--surface-0') || '#fff',
              weight: 2, fillColor: getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#3b82f6',
              fillOpacity: 0.5, dashArray: '5,4',
            }).addTo(detailMap).bindPopup(estPopup);
            bounds.push([n.estimated_lat, n.estimated_lon]);
          }
          if (hasLoc && hasEstLoc) {
            L.polyline(bounds, { color: getComputedStyle(document.documentElement).getPropertyValue('--text-muted') || '#888', weight: 2, dashArray: '4,4', opacity: 0.6 }).addTo(detailMap);
            detailMap.fitBounds(bounds, { padding: [30, 30] });
          } else {
            detailMap.setView(bounds[0], 13);
          }
          resizeDetailMapAfterLayout();
        } catch {}
      }

      bindCopyUrl(document.getElementById('copyUrlBtn'), n);

      // Copy short URL — issue #772. Uses an 8-char pubkey prefix; the
      // backend resolves it to the canonical pubkey when unambiguous.
      // #1770: a /p?node= prefix link with a card under Copy URL's rule,
      // read at copy time.
      document.getElementById('copyShortUrlBtn')?.addEventListener('click', () => {
        const btn = document.getElementById('copyShortUrlBtn');
        window.copyToClipboard(window.NodeShare.shortCopyURL(n.public_key, n.role), () => {
          window.holdChipWidth(btn, 2000);
          btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Copied!';
          setTimeout(() => btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> Copy short URL', 2000);
        });
      });

      mountNodeActions(body.querySelector('.node-full-actions'), n);
      // Looked up when called: a re-render of the same node has a new row.
      const telemetryButton = () => showTelemetryButton(document.querySelector('#nodeFullBody .node-full-actions'), n.public_key);
      if (nodeData.telemetry === true) telemetryButton();
      showOwnerClaim(body);

      // #789 M2b: shown only while owner claims are open on this site. A
      // re-render of the same node keeps the owner's flow where it was.
      if (window.AntennaClaims) antennaClaimView = window.AntennaClaims.mountOwnerSection(document.getElementById('node-antenna'), n, antennaClaimView);
      else destroyAntennaClaimView();
      // Gateway downlink: the repeater's readings, public, once MeshView
      // collects them. Remote access, shown only to a verified owner
      // while the gateway is on; the owner turns the readings on and off
      // there, and the Telemetry section follows. Both scroll themselves
      // into view for their ?section=, since they are still hidden at the
      // generic deep-link scroll below.
      const hashQuery = new URLSearchParams(location.hash.split('?')[1] || '');
      const sectionParam = hashQuery.get('section');
      // The admin console's hand-over sends the page back with why it did
      // not open (?console-error=): shown once, then taken out of
      // the address so a reload or a shared link does not show it again.
      const consoleError = hashQuery.get('console-error') || '';
      if (consoleError) {
        hashQuery.delete('console-error');
        const rest = hashQuery.toString();
        history.replaceState(null, '', location.pathname + location.search + location.hash.split('?')[0] + (rest ? '?' + rest : ''));
      }
      if (window.NodeTelemetry) {
        nodeTelemetryView = window.NodeTelemetry.mountPublic(document.getElementById('node-telemetry'), n, nodeTelemetryView, {
          scroll: sectionParam === 'node-telemetry',
          enabled: window.NodeTelemetry.enabled,
          onShown: telemetryButton,
        });
      } else destroyNodeTelemetryView();
      if (window.NodeRemote) {
        nodeRemoteView = window.NodeRemote.mount(document.getElementById('node-remote'), n, nodeRemoteView, {
          directObservers: h.directObservers || [],
          scroll: sectionParam === 'node-remote',
          consoleError: consoleError,
          onTelemetry: (state) => { if (nodeTelemetryView) nodeTelemetryView.update(state); },
          // The route picked for remote access lives in the link (?route=);
          // replaceState, so picking never re-inits.
          route: hashQuery.get('route') || '',
          onRoute: (key) => {
            if (window.URLState) history.replaceState(null, '', location.pathname + location.search + window.URLState.updateHashParams({ route: key }));
          },
        });
      } else destroyNodeRemoteView();
      // Updates through MeshView: a site admin asks a Scout (any node
      // whose key is an observer with a fresh downlink status) to update.
      // Only a site admin's page asks, and only while updates are on (the
      // client config's gatewayUpdates); the server says whether the node
      // is a Scout. A request made here goes into the link
      // (?scout-update=), replaceState, so it never re-inits.
      if (window.NodeScoutUpdate) {
        nodeScoutUpdateView = window.NodeScoutUpdate.mount(document.getElementById('node-scout-update'), n, nodeScoutUpdateView, {
          scroll: sectionParam === 'node-scout-update',
          requestID: hashQuery.get('scout-update') || '',
          onRequest: (id) => {
            if (window.URLState) history.replaceState(null, '', location.pathname + location.search + window.URLState.updateHashParams({ 'scout-update': id }));
          },
        });
      } else destroyNodeScoutUpdateView();
      // #1018 M2a: "N verified owners", once an owner opted in.
      if (window.AccountLinks) window.AccountLinks.mountNodeOwners(document.getElementById('node-owners'), n);
      // #1035 M2: meshguide.dk's recommended scopes for where the node stands
      // (info only). Filled after one request; ?section=node-scope-check
      // reaches it through the deep-link scroll below, which holds on until
      // the card is shown (#1106).
      if (window.NodeScopeCheck) window.NodeScopeCheck.mount(document.getElementById('node-scope-check'), n);
      // #951 M2: "Where this node's traffic goes", asked only when opened
      // or on ?section=relays (a kept card is left as it is).
      if (window.NodeRelays) window.NodeRelays.mount(document.getElementById('node-relays'), n.public_key, { api: api, win: window, doc: document });

      bindNodeAdverts(document.getElementById('node-packets'));

      // Deep-link scroll: ?section=node-antenna, ?highlight= (node-packets).
      // Once per arrival: the page's own re-renders (the load-time
      // theme-refresh) and a reader who already touched the page do not
      // scroll it back (deep-link-scroll.js). The section is looked up on
      // every run, since a re-render may have replaced it, and is held in
      // place while the late parts of the page come in (#1106).
      const hashParams = location.hash.split('?')[1] || '';
      const urlParams = new URLSearchParams(hashParams);
      const linked = urlParams.get('section');
      const scrollTarget = (linked && SECTION_ALIASES[linked]) || linked || (urlParams.has('highlight') ? 'node-packets' : null);
      if (scrollTarget && document.getElementById(scrollTarget)) {
        scheduleDeepLinkScroll(pubkey + '|' + scrollTarget, scrollTarget);
      }

      // QR code for full-screen view
      const qrFullEl = document.getElementById('nodeFullQrCode');
      if (qrFullEl && typeof qrcode === 'function') {
        try {
          const typeMap = { companion: 1, repeater: 2, room: 3, sensor: 4 };
          const contactType = typeMap[(n.role || '').toLowerCase()] || 2;
          const meshcoreUrl = `meshcore://contact/add?name=${encodeURIComponent(n.name || 'Unknown')}&public_key=${n.public_key}&type=${contactType}`;
          const qr = qrcode(0, 'M');
          qr.addData(meshcoreUrl);
          qr.make();
          qrFullEl.innerHTML = qr.createSvgTag(3, 12);
          const svg = qrFullEl.querySelector('svg');
          if (svg) { svg.style.display = 'block'; svg.style.margin = '0 auto'; }
        } catch {}
      }

      // Initialize TableSort on the Heard By tables (full detail page, #76)
      if (window.TableSort) {
        document.querySelectorAll('#node-observers .observer-sort-table').forEach(function (observerTable) {
          TableSort.init(observerTable, {
            defaultColumn: 'packets',
            defaultDirection: 'desc'
          });
        });
      }

      // Fetch neighbors for this node (full-screen view)
      fetchAndRenderNeighbors(n.public_key, 'fullNeighborsContent', {
        headerSelector: '#fullNeighborsHeader',
        openCandidates: openCandidates
      });

      // #690 — Clock Skew detail section (full-screen view)
      loadClockSkewInto(document.getElementById('node-clock-skew'), n.public_key);


      // Affinity debug panel — show if debugAffinity is enabled
      (function loadAffinityDebug() {
        var show = (window.CLIENT_CONFIG && window.CLIENT_CONFIG.debugAffinity) || localStorage.getItem('meshcore-affinity-debug') === 'true';
        var panel = document.getElementById('node-affinity-debug');
        if (!show || !panel) return;
        panel.style.display = '';
        var apiKey = localStorage.getItem('meshcore-api-key') || '';
        fetch('/api/debug/affinity?node=' + encodeURIComponent(n.public_key), { headers: { 'X-API-Key': apiKey } })
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
          .then(function (data) {
            var el = lateSlot('affinityDebugContent', n.public_key);
            if (!el) return;
            var html = '';

            // Edges table
            if (data.edges && data.edges.length) {
              html += '<h5 style="margin:8px 0 4px">Neighbor Edges (' + data.edges.length + ')</h5>';
              html += '<table class="mini-table" style="width:100%;font-size:12px"><thead><tr><th>Neighbor</th><th>Score</th><th>Count</th><th>Last Seen</th><th>Observers</th><th>Status</th></tr></thead><tbody>';
              data.edges.forEach(function (e) {
                var neighbor = e.nodeBName || e.nodeAName || (e.nodeB || e.nodeA || '').substring(0, 8);
                if (e.nodeA.toLowerCase() === n.public_key.toLowerCase()) {
                  neighbor = e.nodeBName || (e.nodeB || e.prefix || '?').substring(0, 8);
                } else {
                  neighbor = e.nodeAName || (e.nodeA || '').substring(0, 8);
                }
                var status = e.ambiguous ? (e.unresolved ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-question"/></svg> Unresolved' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Ambiguous') : (e.resolved ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Auto-resolved' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Resolved');
                html += '<tr><td>' + escapeHtml(neighbor) + '</td><td>' + (e.score || 0).toFixed(3) + '</td><td>' + e.weight + '</td><td>' + (e.lastSeen || '').substring(0, 10) + '</td><td>' + (e.observers || []).length + '</td><td>' + status + '</td></tr>';
              });
              html += '</tbody></table>';
            } else {
              html += '<div class="text-muted" style="padding:8px">No affinity edges for this node</div>';
            }

            // Resolutions
            if (data.resolutions && data.resolutions.length) {
              html += '<h5 style="margin:12px 0 4px">Prefix Resolutions (' + data.resolutions.length + ')</h5>';
              data.resolutions.forEach(function (r) {
                html += '<div style="border:1px solid var(--border);border-radius:4px;padding:8px;margin-bottom:6px;font-size:12px">';
                html += '<b>Prefix: ' + escapeHtml(r.prefix) + '</b> → ';
                if (r.method === 'auto-resolved') {
                  html += '<span style="color:var(--status-green-text)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> ' + escapeHtml(r.chosenName || r.chosen || '?') + '</span>';
                  html += ' (Jaccard=' + r.chosenJaccard.toFixed(2) + ', ratio=' + ((isFinite(r.ratio) && r.ratio < 100) ? r.ratio.toFixed(1) + '×' : '∞') + ')';
                } else {
                  html += '<span style="color:var(--status-yellow)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Ambiguous</span>';
                  if (r.ratio) html += ' (ratio=' + r.ratio.toFixed(1) + '×, threshold=' + r.thresholdApplied + '×)';
                }
                // Show disambiguation tier used (M4 resolveWithContext)
                if (r.tier) {
                  var tierLabels = {
                    'neighbor_affinity': '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-buildings"/></svg> Affinity',
                    'geo_proximity': '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-globe"/></svg> Geo',
                    'gps_preference': '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg> GPS',
                    'first_match': '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-dice-five"/></svg> Naive',
                    'unique_prefix': '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check"/></svg> Unique',
                    'no_match': '∅ None'
                  };
                  html += ' <span style="font-size:11px;opacity:0.8">[tier: ' + (tierLabels[r.tier] || escapeHtml(r.tier)) + ']</span>';
                }
                // Candidates table
                if (r.candidates && r.candidates.length) {
                  html += '<div style="margin-top:4px"><table class="mini-table" style="width:100%;font-size:11px"><thead><tr><th>Candidate</th><th>Jaccard</th><th>Count</th></tr></thead><tbody>';
                  r.candidates.forEach(function (c) {
                    var highlight = r.chosen && c.pubkey === r.chosen ? ' style="background:var(--status-green-bg,rgba(34,197,94,0.1))"' : '';
                    html += '<tr' + highlight + '><td>' + escapeHtml(c.name || c.pubkey.substring(0, 8)) + '</td><td>' + c.jaccard.toFixed(3) + '</td><td>' + c.score + '</td></tr>';
                  });
                  html += '</tbody></table></div>';
                }
                html += '</div>';
              });
            }

            // Stats summary
            if (data.stats) {
              html += '<h5 style="margin:12px 0 4px">Graph Stats</h5>';
              html += '<div style="font-size:12px;line-height:1.6">';
              html += 'Total edges: ' + data.stats.totalEdges + '<br>';
              html += 'Total nodes: ' + data.stats.totalNodes + '<br>';
              html += 'Resolved: ' + data.stats.resolvedCount + ' | Ambiguous: ' + data.stats.ambiguousCount + ' | Unresolved: ' + data.stats.unresolvedCount + '<br>';
              html += 'Avg confidence: ' + (data.stats.avgConfidence || 0).toFixed(3) + '<br>';
              html += 'Cold-start coverage: ' + (data.stats.coldStartCoverage || 0).toFixed(1) + '%<br>';
              html += 'Cache age: ' + (data.stats.cacheAge || 'N/A') + ' | Last rebuild: ' + (data.stats.lastRebuild || 'N/A');
              html += '</div>';
            }

            el.innerHTML = html;
          })
          .catch(function (err) {
            var el = lateSlot('affinityDebugContent', n.public_key);
            if (el) el.innerHTML = '<div class="text-muted" style="padding:8px">Failed to load debug data: ' + escapeHtml(err.message) + '</div>';
          });
      })();

      // Fetch paths through this node (full-screen view)
      const setPathsHeading = pathData => {
        const head = document.querySelector('#fullPathsSection h4');
        if (head) head.textContent = fullPathsHeading(pathData);
      };
      api('/nodes/' + encodeURIComponent(n.public_key) + '/paths', { ttl: CLIENT_TTL.nodeDetail }).then(pathData => {
        const el = lateSlot('fullPathsContent', n.public_key);
        if (!el) return;
        setPathsHeading(pathData);
        // #1543: a redraw keeps this section and the answer refills it; a
        // focused path link goes to its replacement.
        const handOff = holdFocus(el, body);
        if (!pathData || !pathData.paths || !pathData.paths.length) {
          el.innerHTML = '<div class="text-muted" style="padding:8px">No paths observed through this node</div>';
          handOff();
          return;
        }
        const COLLAPSE_LIMIT = 10;
        const currentPubkey = n.public_key.toLowerCase();
        function renderPaths(paths) {
          return paths.map(p => {
            const chain = p.hops.map(h => {
              const isThis = h.pubkey && h.pubkey.toLowerCase() === currentPubkey;
              if (window.HopDisplay) {
                const entry = { name: h.name, pubkey: h.pubkey, ambiguous: h.ambiguous, conflicts: h.conflicts, totalGlobal: h.totalGlobal, totalRegional: h.totalRegional, globalFallback: h.globalFallback, unreliable: h.unreliable };
                return HopDisplay.renderHop(h.prefix, entry, isThis ? { className: 'hop-current' } : undefined);
              }
              const name = escapeHtml(h.name || h.prefix);
              const link = h.pubkey ? `<a href="#/nodes/${encodeURIComponent(h.pubkey)}"${isThis ? ' class="hop-current"' : ''}>${name}</a>` : `<span>${name}</span>`;
              return link;
            }).join(' → ');
            return `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:12px">
              <div>${chain}</div>
              <div style="color:var(--text-muted);margin-top:2px">${p.count}× · last ${renderNodeTimestampHtml(p.lastSeen)} · ${renderExamplePacketLink(p.sampleHash)}</div>
            </div>`;
          }).join('');
        }
        if (pathData.paths.length <= COLLAPSE_LIMIT) {
          el.innerHTML = renderPaths(pathData.paths);
        } else {
          el.innerHTML = renderPaths(pathData.paths.slice(0, COLLAPSE_LIMIT)) +
            `<button id="showAllFullPaths" class="btn-primary" style="margin-top:8px;font-size:11px;padding:4px 12px">Show all ${pathData.paths.length} paths</button>`;
          document.getElementById('showAllFullPaths').addEventListener('click', function() {
            // #1573: the button goes; the focus goes to the first path it showed.
            const shown = holdFocus(el, body);
            el.innerHTML = renderPaths(pathData.paths);
            shown();
          });
        }
        handOff();
      }).catch(() => {
        const el = lateSlot('fullPathsContent', n.public_key);
        if (!el) return;
        setPathsHeading(null);
        const handOff = holdFocus(el, body);
        el.innerHTML = '<div class="text-muted" style="padding:8px">Failed to load paths</div>';
        handOff();
      });

      if (keep) body.scrollTop = keep.scrollTop;
      handOff();
      // #1877: the hold measures the page as the redraw left it, so a
      // script's scroll from here on is not undone by its next run.
      if (keep && deepLinkScroll) deepLinkScroll.rendered();
    } catch (e) {
      // A failure for a view that has since been replaced or closed must not
      // touch the current page.
      if (viewSeq !== detailViewSeq || !body.isConnected) return;
      // #1150: surface a real error state in BOTH the back-row title and the body
      // when /api/nodes/{pubkey} returns 404 (or any failure). Otherwise the title
      // stays "Loading…" forever and there's no link back to the Nodes list.
      const msg = (e && e.message) || '';
      const is404 = /\b404\b/.test(msg) || /not\s*found/i.test(msg);
      const titleEl = document.querySelector('.node-full-title');
      const missing = is404 ? missingNodeView(pubkey, e && e.body) : null;
      if (missing) {
        if (titleEl) titleEl.textContent = missing.title;
        removeDetailMap();
        body.innerHTML = missing.html;
        fillReplacementSlot(body, e && e.body);
        return;
      }
      if (titleEl) {
        titleEl.textContent = is404
          ? 'Node not found — ' + (pubkey || '').slice(0, 12) + '…'
          : 'Failed to load node';
      }
      const safePubkey = escapeHtml(pubkey || '');
      const headline = is404 ? 'Node not found' : 'Failed to load node';
      const detail = is404
        ? 'No node matched the requested public key on this instance. It may exist on another deployment, or it may have been evicted/blacklisted here.'
        : 'The node detail API call failed: ' + escapeHtml(msg);
      removeDetailMap();
      body.innerHTML =
        '<div class="node-full-card node-load-error">' +
          '<div class="node-load-error-title">' + headline + '</div>' +
          '<div class="mono node-load-error-key">' + safePubkey + '</div>' +
          '<div class="node-load-error-detail">' + detail + '</div>' +
          '<div class="node-load-error-actions">' +
            '<a href="' + escapeHtml(listHashFrom(location.hash)) + '" class="btn-primary" style="text-decoration:none;padding:6px 14px">← Back to Nodes</a>' +
            '<button id="nodeRetryBtn" class="btn-primary" style="padding:6px 14px">Try again</button>' +
          '</div>' +
        '</div>';
      const retryBtn = document.getElementById('nodeRetryBtn');
      if (retryBtn) {
        retryBtn.addEventListener('click', function () {
          if (titleEl) titleEl.textContent = 'Loading…';
          body.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
          loadFullNode(pubkey);
        });
      }
    }
  }

  function destroy() {
    if (packetCountHelpCleanup) { packetCountHelpCleanup(); packetCountHelpCleanup = null; }
    if (wsHandler) offWS(wsHandler);
    wsHandler = null;
    // #259: both Escape handlers are document-level, so they outlive the
    // page's DOM unless they are removed here -- _nodesEsc for the
    // full-screen view, _nodesPanelEsc for the list view.
    document.removeEventListener('keydown', _nodesEsc);
    document.removeEventListener('keydown', _nodesPanelEsc);
    document.removeEventListener('click', _onSectionLinkRetap);
    closeDetailView();
    destroyAntennaClaimView();
    destroyNodeRemoteView();
    destroyNodeTelemetryView();
    destroyNodeScoutUpdateView();
    // Coming back to the same deep link later scrolls to it again.
    if (deepLinkScroll) deepLinkScroll.reset();
    if (regionChangeHandler) RegionFilter.offChange(regionChangeHandler);
    regionChangeHandler = null;
    if (areaChangeHandler) AreaFilter.offChange(areaChangeHandler);
    areaChangeHandler = null;
    if (dagiChangeHandler) DagiFilter.offChange(dagiChangeHandler);
    dagiChangeHandler = null;
    if (window.DagiFilter) DagiFilter.release(document.getElementById('nodesDagiFilter'));
    nodes = [];
    selectedKey = null;
    _loadNodesReqId++; // #2109: a load still in flight must not write into a left page
    _nodesLeftOwed = false;
    _nodesLoadFailed = false;
    _nodesRetrying = false;
  }

  let _themeRefreshHandler = null;
  // #2109: the newest loadNodes() call, as in observers.js
  // (_loadObserversReqId). Every selection change (region, area, DAGI, tab,
  // search, filters), the socket refresh and the mount start a new load, and
  // destroy() bumps it, so only the newest call of this mount writes the
  // list, its cache and key, counts, progress, error and loaded state. A
  // newer load of the same selection pays no extra request: api() hands it
  // the older call's in-flight or cached pages.
  let _loadNodesReqId = 0;
  // PR#2116 review F1: a full load (the mount, a region, area, DAGI, tab,
  // search or filter change) ends with renderLeft(), which builds the tab
  // bar, the filters and the table; a socket refresh only refills the rows.
  // A full load that a refresh supersedes owes its renderLeft() to the load
  // that takes its place: on a cold page it is the only one that builds the
  // table, and after a tab click the only one that marks the new tab.
  let _nodesLeftOwed = false;
  // #2023: the newest load failed and no list is drawn. renderRows() (the
  // theme-refresh app.js sends after a cold load, a sort) then draws the
  // failure line with Try again, not "No nodes found".
  let _nodesLoadFailed = false;
  // #2023: "Try again" started a load that has not ended yet. Every redraw of
  // the failure line (a theme-refresh, a sort) keeps its button disabled, so
  // one tap stays one request.
  let _nodesRetrying = false;

  let _allNodes = null; // cached full node list
  // #740 M3a: the query _allNodes was fetched under (nodesQueryKey). The
  // router applies a link's ?region= or DAGI param after destroy() has
  // removed this page's onChange handlers, so no handler drops the cache;
  // loadNodes compares this key instead.
  let _allNodesKey = null;
  // #740 M3a: the server's count of unpositioned nodes a DAGI filter hid
  // from _allNodes (whole list, before the other filters), or 0.
  let _dagiHidden = 0;
  let _fleetSkew = null; // cached clock skew map: pubkey → {severity, recentMedianSkewSec, medianSkewSec, ...}

  /**
   * Fetch per-node clock skew and render into the given container element.
   * Shared between the full-screen detail page and the side panel (#813, #690).
   * No-op if the container is missing, the API errors, or the response lacks severity.
   */
  /** Build collapsible evidence panel for node clock skew card */
  function buildEvidencePanel(cs) {
    var evidence = cs.recentHashEvidence;
    if (!evidence || evidence.length === 0) return '';

    var calSum = cs.calibrationSummary || {};
    var calLine = calSum.totalSamples
      ? '<div style="font-size:11px;color:var(--text-muted);margin-bottom:6px">Last ' + calSum.totalSamples + ' samples: ' + (calSum.calibratedSamples || 0) + ' corrected via observer calibration, ' + (calSum.uncalibratedSamples || 0) + ' uncorrected (single-observer).</div>'
      : '';

    // Severity reason.
    var skewVal = window.currentSkewValue(cs);
    var sampleCount = (cs.samples || []).length;
    var sevLabel = SKEW_SEVERITY_LABELS[cs.severity] || cs.severity;
    var reasonLine = '<div style="font-size:12px;margin-bottom:8px"><strong>Recent ' + sampleCount + ' adverts median ' + formatSkew(skewVal) + ' → ' + sevLabel + '</strong></div>';

    var hashBlocks = evidence.map(function(ev) {
      var shortHash = (ev.hash || '').substring(0, 8) + '…';
      var obsCount = ev.observers ? ev.observers.length : 0;
      // #1285: per-hash median is server-side filtered to exclude RTC-reset
      // outliers (|corrected skew| > 24h). Compute the same on the client so
      // we can label hashes whose observers ALL saw a reset-shaped advert as
      // "insufficient data — N outliers excluded" instead of rendering 0 or
      // a misleading post-filter value.
      var OUTLIER_SEC = 86400;
      var outlierObs = 0;
      (ev.observers || []).forEach(function(o) {
        if (Math.abs(o.correctedSkewSec || 0) > OUTLIER_SEC) outlierObs++;
      });
      var medianLabel;
      if (outlierObs > 0 && outlierObs === obsCount) {
        medianLabel = 'insufficient data (' + outlierObs + ' RTC-reset outlier' + (outlierObs !== 1 ? 's' : '') + ' excluded)';
      } else if (outlierObs > 0) {
        medianLabel = formatSkew(ev.medianCorrectedSkewSec) + ' (' + outlierObs + ' RTC-reset outlier' + (outlierObs !== 1 ? 's' : '') + ' excluded)';
      } else {
        medianLabel = formatSkew(ev.medianCorrectedSkewSec);
      }
      var header = '<div style="font-weight:600;font-size:12px;margin-top:6px">Hash ' + shortHash + '  ·  ' + obsCount + ' observer' + (obsCount !== 1 ? 's' : '') + '  ·  median corrected: ' + medianLabel + '</div>';
      var lines = (ev.observers || []).map(function(o) {
        var name = o.observerName || o.observerID;
        return '<div style="font-size:11px;padding-left:16px;font-family:var(--mono)">' +
          name + '   raw=' + formatSkew(o.rawSkewSec) + '  corrected=' + formatSkew(o.correctedSkewSec) + '  (observer offset ' + formatSkew(o.observerOffsetSec) + ')' +
          '</div>';
      }).join('');
      return header + lines;
    }).join('');

    return '<details style="margin-top:10px"><summary style="cursor:pointer;font-size:12px;color:var(--text-muted)">Evidence (' + evidence.length + ' hashes)</summary>' +
      '<div style="margin-top:6px;padding:8px;background:var(--bg-secondary);border-radius:6px">' +
      reasonLine + calLine + hashBlocks +
      '</div></details>';
  }

  async function loadClockSkewInto(container, pubkey) {
    if (!container) return;
    try {
      // #1745: optional=1 answers a node without clock data 200
      // {"noData":true} (no severity: hidden below), not a 404.
      var cs = await api('/nodes/' + encodeURIComponent(pubkey) + '/clock-skew?optional=1', { ttl: 30000 });
      // #1589: dropped once the view shows another node, or this section
      // is no longer in it.
      if (!viewShowsNode(container, pubkey)) return;
      // #1543: a redraw keeps this section and the answer refills it; a
      // focus in it goes to its replacement.
      var view = container.closest('#nodeFullBody, #nodesRight');
      var handOff = holdFocus(view, view);
      // Hidden again: a re-render may have kept the section shown before.
      if (!cs || !cs.severity) { container.style.display = 'none'; handOff(); return; }
      container.style.display = '';
      var driftHtml = cs.driftPerDaySec ? '<div style="font-size:12px;color:var(--text-muted);margin-top:2px">Drift: ' + formatDrift(cs.driftPerDaySec) + '</div>' : '';
      var sparkHtml = renderSkewSparkline(cs.samples, 200, 32);
      var skewVal = window.currentSkewValue(cs);
      var skewDisplay = cs.severity === 'no_clock'
        ? '<span style="font-size:18px;font-weight:700;color:var(--text-muted)">No Clock</span>'
        : '<span style="font-size:18px;font-weight:700;font-family:var(--mono)">' + formatSkew(skewVal) + '</span>';
      var bimodalWarning = '';
      if (cs.severity === 'bimodal_clock') {
        var totalRecent = cs.recentSampleCount || 0;
        var summary = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> ' + (cs.recentBadSampleCount || '?') + ' of last ' + (totalRecent || '?') + ' adverts had nonsense timestamps (likely RTC reset)';
        var badList = '';
        if (Array.isArray(cs.recentBadSamples) && cs.recentBadSamples.length) {
          var items = cs.recentBadSamples.map(function(bs) {
            var hash = String(bs.hash || '');
            if (!hash) return '';
            var iso = bs.advertTS ? new Date(bs.advertTS * 1000).toISOString() : '';
            var label = iso ? formatTimestamp(iso) : '—';
            return '<li><a href="#/packets/' + encodeURIComponent(hash) + '">' + escapeHtml(hash.slice(0, 8)) + '</a> → <span title="' + escapeHtml(iso) + '">' + escapeHtml(label) + '</span></li>';
          }).filter(Boolean).join('');
          if (items) {
            badList = '<ul style="margin:4px 0 0 18px;padding:0;font-size:11px;color:var(--text-muted)">' + items + '</ul>';
          }
        }
        bimodalWarning = '<div style="font-size:12px;color:var(--status-amber-text);margin-top:4px">' + summary + badList + '</div>';
      }
      // #1960: the section a redraw kept shows this node's Evidence; open
      // there, it is open again in the refilled card.
      var evidenceWasOpen = !!container.querySelector('details[open]');
      container.innerHTML =
        '<h4 style="margin:0 0 6px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Clock Skew</h4>' +
        '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
          skewDisplay +
          renderSkewBadge(cs.severity, skewVal, cs) +
          (cs.calibrated ? ' <span style="font-size:10px;color:var(--text-muted)" title="Observer-calibrated"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check"/></svg> calibrated</span>' : '') +
        '</div>' +
        driftHtml +
        (sparkHtml ? '<div class="skew-sparkline-wrap" style="margin-top:8px">' + sparkHtml + '<div style="font-size:10px;color:var(--text-muted)">Skew over time (' + (cs.samples || []).length + ' samples)</div></div>' : '') +
        bimodalWarning +
        buildEvidencePanel(cs);
      var evidence = evidenceWasOpen && container.querySelector('details');
      if (evidence) evidence.open = true;
      handOff();
    } catch (e) {
      // Non-fatal — section stays hidden
    }
  }

  /** Fetch fleet clock skew once, return map keyed by pubkey */
  async function getFleetSkew() {
    if (_fleetSkew) return _fleetSkew;
    try {
      const data = await api('/nodes/clock-skew', { ttl: 30000 });
      _fleetSkew = {};
      (Array.isArray(data) ? data : []).forEach(function(cs) {
        if (cs && cs.pubkey) _fleetSkew[cs.pubkey] = cs;
      });
    } catch (e) {
      _fleetSkew = {};
    }
    return _fleetSkew;
  }

  // Build a map of lowercased name → count of distinct pubkeys sharing that name
  function buildDupNameMap(allNodes) {
    var map = {};
    (allNodes || []).forEach(function(n) {
      if (!n.name) return;
      var key = n.name.toLowerCase();
      if (!map[key]) map[key] = [];
      if (map[key].indexOf(n.public_key) === -1) map[key].push(n.public_key);
    });
    return map;
  }

  function dupNameBadge(name, pubkey, dupMap) {
    if (!name || !dupMap) return '';
    var keys = dupMap[name.toLowerCase()];
    if (!keys || keys.length <= 1) return '';
    var others = keys.filter(function(k) { return k !== pubkey; });
    var title = keys.length + ' nodes share this name (' + others.map(function(k) { return k.slice(0, 8) + '…'; }).join(', ') + ')';
    return ' <span class="dup-name-badge" title="' + escapeHtml(title) + '">(' + keys.length + ')</span>';
  }

  // #740 M3a: "N nodes have no position…" under an active DAGI filter.
  function renderDagiNotice() {
    const el = document.getElementById('nodesDagiNotice');
    if (!el) return;
    const text = window.DagiFilter && DagiFilter.queryString() ? DagiFilter.hiddenNotice(_dagiHidden) : '';
    el.textContent = text;
    el.hidden = !text;
  }

  // The selection a node list answers: region, area and DAGI choice. `dagi`
  // is DagiFilter.hashParam() for the wanted choice, or the sent part of
  // DagiFilter.queryString() for a fetched list, so a choice still waiting
  // for its check does not match a list fetched without it.
  function nodesQueryKey(rp, ap, dagi) {
    return (rp || '') + '|' + (ap || '') + '|' + (dagi || '');
  }

  function wantedNodesQueryKey() {
    return nodesQueryKey(RegionFilter.getRegionParam(), AreaFilter.getAreaParam(),
      window.DagiFilter ? DagiFilter.hashParam() : '');
  }

  // opts.bust: fetch fresh pages even if the same request is in flight (#279).
  // opts.retried: "Try again" asked for this load (#2023); a failure then gives it the focus.
  // #2023: where the failure line goes. A failed load draws the pane first
  // when it has none (PR#2116 review F1).
  // - No list drawn: the slot at the top of the pane, above the tabs and
  //   filters, so a phone shows the line and "Try again" at once and not
  //   under the bottom nav; the table stays empty.
  // - A failed refresh over a drawn list: the line takes the rows' place, as
  //   before; the next redraw draws that list again (renderRows()).
  // - No pane at all: the whole left pane (a fallback).
  // Either way "Try again" loads the list once more.
  function renderLoadFailure(focusRetry) {
    const style = 'padding:24px;color:var(--error,#ef4444)';
    const block = '<div role="alert" aria-live="polite">Failed to load nodes. Please try again.</div>'
      + '<button type="button" class="btn-secondary" id="nodesRetryBtn">Try again</button>';
    const tbody = document.getElementById('nodesBody');
    const slot = document.getElementById('nodesLoadFailure');
    if (tbody && nodes.length) {
      clearLoadFailureSlot();
      tbody.innerHTML = '<tr><td colspan="6" class="text-center" style="' + style + '">' + block + '</td></tr>';
    } else if (slot) {
      if (tbody) tbody.innerHTML = '';
      slot.innerHTML = block;
      slot.hidden = false;
    } else {
      const left = document.getElementById('nodesLeft');
      if (!left) return;
      left.innerHTML = '<div class="text-center" style="' + style + '">' + block + '</div>';
    }
    const btn = document.getElementById('nodesRetryBtn');
    if (!btn) return;
    if (_nodesRetrying) btn.disabled = true; // a redraw while the retry is in flight
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      btn.disabled = true; // one request per tap; the answer draws a new line or the list (as Packets does)
      _nodesRetrying = true;
      loadNodes(false, { retried: true, bust: true });
    });
    if (focusRetry) btn.focus();
  }

  function clearLoadFailureSlot() {
    const slot = document.getElementById('nodesLoadFailure');
    if (slot && !slot.hidden) { slot.hidden = true; slot.innerHTML = ''; }
  }

  // The keyboard is on "Try again": a redraw of the failure line gives the
  // focus to the new button (#2023).
  function retryHasFocus() {
    return !!document.activeElement && document.activeElement.id === 'nodesRetryBtn';
  }

  async function loadNodes(refreshOnly, opts) {
    const myId = ++_loadNodesReqId;
    const live = () => myId === _loadNodesReqId;
    if (!refreshOnly) _nodesLeftOwed = true;
    try {
      // A list cached under another selection (a link opened in this tab) is
      // stale; one still current is kept.
      if (_allNodes && _allNodesKey !== wantedNodesQueryKey()) {
        _allNodes = null;
        _fleetSkew = null;
      }
      // Fetch all nodes via pagination loop — server clamps /api/nodes ?limit
      // to 500 (PR #1540 / v3.8.3 DoS guard), so a single fetch silently
      // truncates large deployments. Loop exit uses data.nodes.length < PAGE_SIZE
      // as canonical stop — server total is unreliable under area filters
      // (routes.go:1357 overwrites total = len(filtered)). See #1606.
      if (!_allNodes) {
        const PAGE_SIZE = 500;
        const SAFETY_CAP = 10000; // hard ceiling to bound runaway loops
        const baseParams = new URLSearchParams({ limit: String(PAGE_SIZE) });
        const rp = RegionFilter.getRegionParam();
        if (rp) baseParams.set('region', rp);
        const ap = AreaFilter.getAreaParam();
        if (ap) baseParams.set('area', ap);
        // #740 M3a: a DAGI code is sent only once /api/config/dagi has
        // checked it (an unknown one is dropped, never sent).
        if (window.DagiFilter) await DagiFilter.ready();
        if (!live()) return;
        const dq = window.DagiFilter ? DagiFilter.queryString() : '';
        let dagiHidden = 0;
        let serverCounts = null;

        // B1 fix: use local accumulator; only assign _allNodes on full success.
        const accumulated = [];
        let offset = 0;
        let firstTotal = null; // informational only (M1: not used as loop bound)
        // Kick off fleet skew in parallel with the first page only.
        const skewPromise = getFleetSkew();
        const nodesBody = document.getElementById('nodesBody');
        while (accumulated.length < SAFETY_CAP) {
          baseParams.set('offset', String(offset));
          const data = await api('/nodes?' + baseParams + dq, { ttl: CLIENT_TTL.nodeList, bust: !!(opts && opts.bust) });
          if (!live()) return;
          // Read before the null check: a filter nobody matches answers
          // `nodes: null` with the count.
          if (offset === 0 && dq && data && data.dagi) dagiHidden = Number(data.dagi.unpositionedHidden) || 0;
          if (!data || !Array.isArray(data.nodes)) break;
          accumulated.push.apply(accumulated, data.nodes);
          if (data.counts) serverCounts = data.counts;
          if (firstTotal === null && typeof data.total === 'number') firstTotal = data.total;
          // M2: progress feedback between pages
          if (nodesBody && offset > 0) {
            const estTotal = firstTotal || '?';
            nodesBody.innerHTML = '<tr><td colspan="99" style="text-align:center;padding:2em">Loading nodes\u2026 ' + accumulated.length + '/' + estTotal + '</td></tr>';
          }
          // M1 fix: exit when page is short (canonical stop), not based on total
          if (data.nodes.length < PAGE_SIZE) break;
          // #1057: offsets count DB rows; follow the server's cursor.
          offset = nextNodesOffset(data, offset, PAGE_SIZE);
        }
        // TODO(m2): per-page cache invalidation — currently each page uses
        // the same CLIENT_TTL.nodeList; fine for now but could be smarter.
        // Dedup by public_key (m1: handles overlapping pages)
        const seen = new Map();
        for (let i = 0; i < accumulated.length; i++) {
          seen.set(accumulated[i].public_key, accumulated[i]);
        }
        _allNodes = Array.from(seen.values());
        _allNodesKey = nodesQueryKey(rp, ap, dq.slice(1));
        _dagiHidden = dagiHidden;
        // #996: the server's counts are whole-table, so under an Area or DAGI
        // filter the pills count the rows every page brought (one O(n) pass
        // per fetch, no extra request). Unscoped, the server counts stay.
        counts = (ap || dq) ? roleCountsOf(_allNodes) : (serverCounts || counts || {});
        await skewPromise; // checked below, before anything is written
      }

      // window.MC_GEO_FILTER is set asynchronously by roles.js's
      // /api/config/client fetch (window.MeshConfigReady), which can still
      // be in flight on a cold page load — without this await, the geo
      // scope filter below would run against `undefined` and
      // nodePassesGeoFilter's "no config = always passes" fallback would
      // silently classify every node as domestic. MeshConfigReady never
      // rejects (it has its own .catch), and awaiting an already-resolved
      // promise is a same-tick no-op, so this is free on every later call.
      if (window.MeshConfigReady) await window.MeshConfigReady;
      if (!live()) return;

      // Client-side filtering
      let filtered = _allNodes;
      if (activeTab !== 'all') filtered = filtered.filter(n => (n.role || '').toLowerCase() === activeTab);
      if (search) {
        filtered = filtered.filter(n => window._nodesMatchesSearch(n, search));
      }
      if (lastHeard) {
        const ms = { '1h': 3600000, '2h': 7200000, '6h': 21600000, '12h': 43200000, '24h': 86400000, '48h': 172800000, '3d': 259200000, '7d': 604800000, '14d': 1209600000, '30d': 2592000000 }[lastHeard];
        if (ms) filtered = filtered.filter(n => {
          const t = n.last_heard || n.last_seen;
          return t && (Date.now() - new Date(t).getTime()) < ms;
        });
      }
      // Status filter (active/stale)
      if (statusFilter === 'active' || statusFilter === 'stale') {
        filtered = filtered.filter(n => getNodeStatus(n) === statusFilter);
      }
      // Geo scope filter (domestic vs foreign). Classifies directly from
      // lat/lon against the configured geo_filter box/polygon rather than
      // the `foreign` flag alone — that flag only reflects nodes whose
      // ADVERT was classified at ingest time, so a node whose last-known
      // GPS predates geo_filter being configured (or just hasn't
      // re-advertised since) can be geographically outside the filter
      // without ever being flagged. window.MC_GEO_FILTER is set from
      // /api/config/client (public/roles.js); nodePassesGeoFilter
      // (public/app.js) mirrors the server's geofilter.PassesFilter
      // exactly, including "no GPS / (0,0) always counts as domestic".
      if (geoScope === 'domestic') filtered = filtered.filter(n => nodePassesGeoFilter(n.lat, n.lon, window.MC_GEO_FILTER));
      else if (geoScope === 'foreign') filtered = filtered.filter(n => !nodePassesGeoFilter(n.lat, n.lon, window.MC_GEO_FILTER));
      // #2109: built here and written to `nodes` only once no await is left.
      const list = filtered.filter(isListableNode);

      // Ensure claimed nodes are always present even if not in current page
      const myNodes = MyNodes.list();
      const existingKeys = new Set(list.map(n => n.public_key));
      const missing = myNodes.filter(mn => !existingKeys.has(mn.pubkey));
      if (missing.length) {
        const fetched = await Promise.allSettled(
          missing.map(mn => api('/nodes/' + encodeURIComponent(mn.pubkey), { ttl: CLIENT_TTL.nodeDetail }))
        );
        if (!live()) return;
        fetched.forEach(r => {
          if (r.status === 'fulfilled' && r.value && r.value.public_key) list.push(r.value);
        });
      }
      nodes = list;
      _nodesLoadFailed = false;
      _nodesRetrying = false;

      // Auto-sync claimed → favorites
      syncClaimedToFavorites();

      renderCounts();
      renderDagiNotice();
      updateExportBtn();
      // #2023/#2116: a pane owed by a full load, or no table yet (the first
      // load failed and the failure line is showing), draws the whole pane,
      // which also removes the failure line; a refresh draws the rows in place.
      if (_nodesLeftOwed || !document.getElementById('nodesBody')) {
        renderLeft();
      } else {
        renderRows();
      }
    } catch (e) {
      if (!live()) return;
      console.error('Failed to load nodes:', e);
      _nodesLoadFailed = true;
      _nodesRetrying = false;
      // Read before renderLeft() replaces the button: a background refresh
      // that fails again keeps the keyboard on "Try again" (#2023).
      const hadFocus = retryHasFocus();
      // The error line goes into the table, so a load that fails before any
      // table was built (a cold page) builds it first (PR#2116 review F1).
      // A failing full load also draws the pane it owes (PR#2116 review N1):
      // the flag would otherwise outlive it, and the next socket refresh
      // would rebuild the pane (focus, open menus) instead of the rows.
      if (_nodesLeftOwed || !document.getElementById('nodesBody')) renderLeft();
      // #2023: the failure line carries "Try again"; after a retry, or when
      // the keyboard was on it, it takes the focus.
      renderLoadFailure(!!(opts && opts.retried) || hadFocus);
    } finally {
      // Always signal data-loaded — even on error — so E2E tests can proceed.
      // Only the newest load may say so (#2109): an older one that stopped
      // early has nothing on screen to vouch for.
      var nodesContainer = live() && (document.getElementById('nodesLeft') || document.getElementById('nodesBody'));
      if (nodesContainer) nodesContainer.setAttribute('data-loaded', 'true');
    }
  }

  // Order doesn't affect the exportable count (contactFor's skip rules are
  // per-node, not position-dependent), so this deliberately uses the raw
  // `nodes` array rather than computeDisplayOrder() -- no need to pay for
  // a sort just to count.
  function updateExportBtn() {
    const btn = document.getElementById('nodesExportBtn');
    if (!btn || !window.NodesExport) return;
    const n = window.NodesExport.buildContacts(nodes).contacts.length;
    btn.disabled = n === 0;
    btn.textContent = n ? 'Export JSON (' + n + ')' : 'Export JSON';
  }

  // Defensive filter: hide nodes with obviously corrupted data.
  function isListableNode(n) {
    if (n.public_key && n.public_key.length < 16) return false;
    if (!n.name && !n.advert_count) return false;
    return true;
  }

  // Role pill counts of a node list, keyed like the server's `counts`, over
  // the rows the list would show (#996).
  const PILL_KEYS = { repeater: 'repeaters', room: 'rooms', companion: 'companions', sensor: 'sensors' };
  function roleCountsOf(list) {
    const out = { repeaters: 0, rooms: 0, companions: 0, sensors: 0 };
    for (let i = 0; i < list.length; i++) {
      const k = PILL_KEYS[(list[i].role || '').toLowerCase()];
      if (k && isListableNode(list[i])) out[k]++;
    }
    return out;
  }

  function renderCounts() {
    const el = document.getElementById('nodeCounts');
    if (!el) return;
    // ROLE_COLORS reads the live CSS vars on every access: read it once.
    const rc = ROLE_COLORS;
    // #1265: the text is black or white, whichever is AA on the role colour
    // (server nodeColors, a preset or a customizer pick); the old fixed
    // white was 3.2-3.3:1 on the default room/sensor colours.
    const textOn = (bg) => (window.MCContrast ? window.MCContrast.readableTextOn(bg, '#fff') : '#fff');
    el.innerHTML = [
      { k: 'repeaters', l: 'Repeaters', c: rc.repeater },
      { k: 'rooms', l: 'Rooms', c: rc.room || '#6b7280' },
      { k: 'companions', l: 'Companions', c: rc.companion },
      { k: 'sensors', l: 'Sensors', c: rc.sensor },
    ].map(r => `<span class="node-count-pill" style="background:${r.c};color:${textOn(r.c)}">${counts[r.k] || 0} ${r.l}</span>`).join('');
  }

  function renderLeft() {
    const el = document.getElementById('nodesLeft');
    if (!el) return;
    _nodesLeftOwed = false;

    el.innerHTML = `
      <div id="nodesLoadFailure" class="text-center" style="padding:16px 12px;color:var(--error,#ef4444)" hidden></div>
      <div class="nodes-tabs-bar">
        <div class="nodes-tabs" id="nodeTabs">
          ${TABS.map(t => `<button class="node-tab ${activeTab === t.key ? 'active' : ''}" data-tab="${t.key}">${t.label}</button>`).join('')}
        </div>
        <div class="nodes-filters">
          <div class="filter-group" id="nodeStatusFilter" role="group" aria-label="Filter by status">
            <button class="btn ${statusFilter==='all'?'active':''}" data-status="all">All</button>
            <button class="btn ${statusFilter==='active'?'active':''}" data-status="active">Active</button>
            <button class="btn ${statusFilter==='stale'?'active':''}" data-status="stale">Stale</button>
          </div>
          <div class="filter-group" id="nodeGeoFilter" role="group" aria-label="Filter by domestic/foreign">
            <button class="btn ${geoScope==='all'?'active':''}" data-geo="all">All</button>
            <button class="btn ${geoScope==='domestic'?'active':''}" data-geo="domestic">Domestic</button>
            <button class="btn ${geoScope==='foreign'?'active':''}" data-geo="foreign">Foreign</button>
          </div>
          <select id="nodeLastHeard" aria-label="Filter by last heard time">
            <option value="">Last Heard: Any</option>
            <option value="1h" ${lastHeard==='1h'?'selected':''}>1 hour</option>
            <option value="2h" ${lastHeard==='2h'?'selected':''}>2 hours</option>
            <option value="6h" ${lastHeard==='6h'?'selected':''}>6 hours</option>
            <option value="12h" ${lastHeard==='12h'?'selected':''}>12 hours</option>
            <option value="24h" ${lastHeard==='24h'?'selected':''}>24 hours</option>
            <option value="48h" ${lastHeard==='48h'?'selected':''}>48 hours</option>
            <option value="3d" ${lastHeard==='3d'?'selected':''}>3 days</option>
            <option value="7d" ${lastHeard==='7d'?'selected':''}>7 days</option>
            <option value="14d" ${lastHeard==='14d'?'selected':''}>14 days</option>
            <option value="30d" ${lastHeard==='30d'?'selected':''}>30 days</option>
          </select>
        </div>
      </div>
      <div class="table-fluid-wrap"><table class="data-table" id="nodesTable">
        <thead><tr>
          <th scope="col" data-sort-key="name" data-priority="1">Name</th>
          <th scope="col" class="col-pubkey" data-sort-key="public_key" data-priority="3">Public Key</th>
          <th scope="col" data-sort-key="role" data-priority="2">Role</th>
          <th scope="col" data-sort-key="default_scope" data-priority="3">Scope</th>
          <th scope="col" data-sort-key="last_seen" data-sort-default="desc" data-priority="1">Last Seen</th>
          <th scope="col" data-sort-key="first_seen" data-sort-default="desc" data-priority="3">First Seen</th>
          <th scope="col" data-sort-key="advert_count" data-sort-default="desc" data-priority="2">Adverts</th>
        </tr></thead>
        <tbody id="nodesBody"></tbody>
      </table></div>`;

    // Tab clicks
    const nodeTabs = document.getElementById('nodeTabs');
    initTabBar(nodeTabs);
    el.querySelectorAll('.node-tab').forEach(btn => {
      btn.addEventListener('click', () => { activeTab = btn.dataset.tab; updateNodesUrl(); loadNodes(); });
    });

    // Filter changes
    document.getElementById('nodeLastHeard').addEventListener('change', e => { lastHeard = e.target.value; localStorage.setItem('meshcore-nodes-last-heard', lastHeard); loadNodes(); });

    // Status filter buttons
    document.querySelectorAll('#nodeStatusFilter .btn').forEach(btn => {
      btn.addEventListener('click', () => {
        statusFilter = btn.dataset.status;
        localStorage.setItem('meshcore-nodes-status-filter', statusFilter);
        document.querySelectorAll('#nodeStatusFilter .btn').forEach(b => b.classList.toggle('active', b.dataset.status === statusFilter));
        loadNodes();
      });
    });

    // Geo scope filter buttons (domestic vs foreign)
    document.querySelectorAll('#nodeGeoFilter .btn').forEach(btn => {
      btn.addEventListener('click', () => {
        geoScope = btn.dataset.geo;
        localStorage.setItem('meshcore-nodes-geo-scope', geoScope);
        document.querySelectorAll('#nodeGeoFilter .btn').forEach(b => b.classList.toggle('active', b.dataset.geo === geoScope));
        loadNodes();
      });
    });

    // Initialize TableSort on nodes table (handles header clicks, indicators, persistence)
    // We use onSort callback to re-render rows (sorting is done at JS-array level in renderRows
    // because of claimed/favorites pinning logic that TableSort can't handle)
    var nodesTableEl = document.getElementById('nodesTable');
    if (nodesTableEl && window.TableSort) {
      _nodesTableSortCtrl = TableSort.init(nodesTableEl, {
        defaultColumn: 'last_seen',
        defaultDirection: 'desc',
        storageKey: 'meshcore-nodes-sort',
        onSort: function () { renderRows(); updateNodesUrl(); }
      });
    }

    // Delegated click/keyboard handler for table rows
    const tbody = document.getElementById('nodesBody');
    if (tbody) {
      const handler = (e) => {
        const row = e.target.closest('tr[data-action="select"]');
        if (!row) return;
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        // #1644 — Enter/Space on the favourite star toggles the star: a key
        // on a control in the row is the control's.
        if (e.type === 'keydown' && !window.TableFocus.rowKey(e, row)) return;
        if (e.type === 'keydown') e.preventDefault();
        selectNode(row.dataset.value);
      };
      tbody.addEventListener('click', handler);
      tbody.addEventListener('keydown', handler);
    }

    // Escape to close node detail panel. #259: one listener, not one per
    // render -- _nodesPanelEsc is a stable module-level reference, so this add
    // is a no-op on every render after the first, and destroy() removes it.
    document.addEventListener('keydown', _nodesPanelEsc);

    // #630: Close button for node detail panel (important for mobile full-screen overlay)
    document.getElementById('nodesRight').addEventListener('click', function(e) {
      // #778/#856: Analytics link — force hashchange via replaceState + assign.
      // (Details button is handled separately via .node-detail-btn click listener)
      var link = e.target.closest('a.btn-primary[href^="#/nodes/"]');
      if (link) {
        e.preventDefault();
        var href = link.getAttribute('href');
        if (href.indexOf('/analytics') !== -1 || href.indexOf('/reach') !== -1 || href.indexOf('/telemetry') !== -1) {
          // Analytics/Reach/Telemetry link — different page, force hashchange via replaceState + assign
          history.replaceState(null, '', '#/');
          location.hash = href.substring(1);
        }
        return;
      }
      if (e.target.closest('.panel-close-btn')) {
        const panel = document.getElementById('nodesRight');
        closeDetailView();
        panel.classList.add('empty');
        panel.innerHTML = '<span>Select a node to view details</span>';
        selectedKey = null;
        history.replaceState(null, '', listHash());
        renderRows();
      }
    });

    renderRows();
  }

  // Computes the table's final display order: sortNodes() by the active
  // column/direction, then claimed ("My Mesh") nodes pinned first, then
  // favorites pinned second, preserving the column-sort order within each
  // group (stable re-sort). This is the SINGLE source of order truth --
  // renderRows() and the JSON export (#1889) both call it, so the two can
  // never diverge the way a duplicated copy of this logic could.
  function computeDisplayOrder(arr) {
    const myKeys = new Set(MyNodes.keys());
    const favs = getFavorites();
    const sorted = sortNodes([...arr]);
    sorted.sort((a, b) => {
      const aMy = myKeys.has(a.public_key) ? 0 : 1;
      const bMy = myKeys.has(b.public_key) ? 0 : 1;
      if (aMy !== bMy) return aMy - bMy;
      const aFav = favs.includes(a.public_key) ? 0 : 1;
      const bFav = favs.includes(b.public_key) ? 0 : 1;
      return aFav - bFav;
    });
    return sorted;
  }

  function renderRows() {
    const tbody = document.getElementById('nodesBody');
    if (!tbody) return;
    if (_nodesLoadFailed && !nodes.length) {
      renderLoadFailure(retryHasFocus());
      return;
    }
    clearLoadFailureSlot();

    // #1616, #1658: the redraw replaces every row, and whatever had the
    // keyboard focus in one with it (a theme refresh, a WS update, the
    // favourite star's own toggle).
    const kept = window.TableFocus ? rowFocus(tbody) : null;
    if (!nodes.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted" style="padding:24px">No nodes found</td></tr>';
      if (kept) restoreRowFocus(tbody, kept);
      return;
    }

    const sorted = computeDisplayOrder(nodes);
    // Still needed here (separately from the pinning logic above) to badge
    // each row as claimed in the rendered markup below.
    const myKeys = new Set(MyNodes.keys());

    const dupMap = buildDupNameMap(_allNodes);
    tbody.innerHTML = sorted.map(n => {
      const roleColor = ROLE_COLORS[n.role] || '#6b7280';
      const isClaimed = myKeys.has(n.public_key);
      const status = getNodeStatus(n);
      const lastSeenClass = status === 'active' ? 'last-seen-active' : 'last-seen-stale';
      const cs = _fleetSkew && _fleetSkew[n.public_key];
      const skewBadgeHtml = cs && cs.severity && cs.severity !== 'ok' ? renderSkewBadge(cs.severity, window.currentSkewValue(cs), cs) : '';
      return `<tr data-key="${n.public_key}" data-action="select" data-value="${n.public_key}" tabindex="0" role="row" class="${selectedKey === n.public_key ? 'selected' : ''}${isClaimed ? ' claimed-row' : ''}">
        <td>${favStar(n.public_key, 'node-fav')}${isClaimed ? '<span class="claimed-badge" title="My Mesh"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg></span> ' : ''}<strong>${escapeHtml(n.name || '(unnamed)')}</strong>${ownerCompact(n)}${dupNameBadge(n.name, n.public_key, dupMap)}${skewBadgeHtml}</td>
        <td class="mono col-pubkey">${truncate(n.public_key, 16)}</td>
        <td><span class="badge" style="${(window.aaBadgeStyle && window.aaBadgeStyle(roleColor)) || ('background:'+roleColor+';color:#fff')}">${n.role}</span></td>
        <td style="font-family:var(--mono);font-size:12px">${n.default_scope ? escapeHtml(n.default_scope) : ''}</td>
        <td class="${lastSeenClass}">${renderNodeTimestampHtml(n.last_heard || n.last_seen)}</td>
        <td>${n.first_seen ? renderNodeTimestampHtml(n.first_seen) : '<span class="text-muted">—</span>'}</td>
        <td>${n.advert_count || 0}</td>
      </tr>`;
    }).join('');
    // Reviewfix (post-#1889): a favorite toggle updates localStorage and the
    // star icon itself (bindFavStars, app.js) but never used to re-render
    // the table. computeDisplayOrder(nodes) -- called by both renderRows()
    // and the export handler -- reads the favorites list live, so the
    // export would immediately reflect a new favorite's position while the
    // DOM table still showed the old order until some unrelated re-render
    // (a sort click, a filter change) happened to catch up. Passing
    // renderRows itself as the onToggle callback closes that gap: the
    // click that changes the favorite is also the trigger that reorders
    // the table, so DOM and export can never observably disagree.
    bindFavStars(tbody, function () {
      renderRows();
    });
    makeColumnsResizable('#nodesTable', 'meshcore-nodes-col-widths');
    // #1056: fluid columns + +N hidden pill
    if (window.TableResponsive) {
      var _ndTbl = document.getElementById('nodesTable');
      if (_ndTbl) window.TableResponsive.register(_ndTbl);
    }
    if (kept) restoreRowFocus(tbody, kept);
  }

  // #1658: the focus in the rows (TableFocus, table-focus.js, as on
  // Observers #1632): the row by its node, the control by its cell and its
  // place among the cell's controls. Null when the focus is not in a row.
  function rowFocus(tbody) {
    return window.TableFocus.capture(tbody, tr => tr.getAttribute('data-key'), 'tr[data-key]');
  }

  // The same control (the star) in the same node's row wherever the order
  // put it, found with one lookup, without scrolling. A node that is gone
  // gives the row now in its place, or the last row; no row left gives the
  // table's first control (a sortable header).
  function restoreRowFocus(tbody, f) {
    const T = window.TableFocus;
    const tr = tbody.querySelector('tr[data-key="' + CSS.escape(f.key) + '"]');
    let el = T.target(tr, f);
    if (!tr) {
      const rows = tbody.querySelectorAll('tr[data-key]');
      if (rows.length) el = T.target(rows[Math.min(f.row, rows.length - 1)], f);
    }
    const table = tbody.closest('table');
    T.focus(el || (table && T.focusables(table)[0]));
  }

  /**
   * Navigate to the full-screen node view for `pubkey` from anywhere within
   * the nodes module. Single source of navigation truth — works regardless
   * of current hash state (hash assignment alone is a no-op when the hash
   * is already the target).
   */
  function navigateToNode(pubkey) {
    var target = nodePageHash(pubkey); // before destroy()
    destroy();
    var appEl = document.getElementById('app');
    history.replaceState(null, '', target);
    init(appEl, pubkey);
  }

  // #1662: the row the slide-over opens from (its control when that has the
  // focus) as a TableFocus snapshot, taken before the slide-over takes the
  // focus. Null when the node's row is not drawn (a link opened the node).
  function slideOverOpener(pubkey) {
    const tbody = document.getElementById('nodesBody');
    const tr = tbody && tbody.querySelector('tr[data-key="' + CSS.escape(pubkey) + '"]');
    if (!tr) return null;
    return window.TableFocus.capture(tbody, (r) => r.getAttribute('data-key'), 'tr[data-key]',
      tr.contains(document.activeElement) ? document.activeElement : tr);
  }

  // What closing the slide-over focuses: the same node's row, wherever a
  // redraw has put it; a node no longer listed gives the row now in its
  // place, or the last; no row left gives the table's first control.
  function slideOverOpenerTarget(f, pubkey) {
    const T = window.TableFocus;
    const tbody = document.getElementById('nodesBody');
    if (!tbody) return null;
    const tr = tbody.querySelector('tr[data-key="' + CSS.escape(f ? f.key : pubkey) + '"]');
    if (!f) return tr;
    return T.target(tr, f, tbody.rows) || T.focusables(tbody.closest('table'))[0] || null;
  }

  // Whether `hash` is the URL selectNode() writes for `pubkey`: the list's
  // URL with node=<key> (#1033 E), whatever list params sit beside it.
  function hashNamesNode(hash, pubkey) {
    const h = String(hash || '');
    if (!/^#\/nodes(\?|$)/.test(h)) return false;
    return new URLSearchParams(h.split('?')[1] || '').get('node') === pubkey;
  }

  // #1541, #1543: keep the keyboard focus across a redraw of `root` (the
  // slide-over body, the side pane, the full node page). A theme or admin
  // redraw replaces the markup: the focused control left the document, the
  // focus fell to <body> and the next Tab started from the top of the page
  // (or escaped the sheet's trap). Called before the redraw, it returns the
  // hand-off to call after it. When the focus was lost, it goes back to the
  // same control if the redraw put it back (a kept section), else to the
  // control with the same tag, href and text and the same rank among those
  // (a hop link repeats in many paths), else to the one at the same place in
  // tab order (after "Show all N paths": the first newly shown control),
  // else to `fallback`.
  function holdFocus(root, fallback) {
    const active = document.activeElement;
    if (!active || active === root || !root.contains(active)) return () => {};
    const tag = active.tagName, text = active.textContent, href = active.getAttribute('href');
    const same = (el) => el.tagName === tag && el.textContent === text && el.getAttribute('href') === href;
    const before = window.SlideOver.focusables(root);
    const index = before.indexOf(active);
    const rank = before.filter(same).indexOf(active);
    return function handOff() {
      // Only a focus the redraw dropped is moved. A control the redraw hid
      // (a kept clock-skew section with nothing to show) still has the
      // focus here; the browser moves it to <body> only later (#1589).
      const now = window.SlideOver.focusables(root);
      const focused = document.activeElement;
      const hidden = focused === active && index >= 0 && !now.includes(active);
      if (focused && focused !== document.body && !hidden) return;
      const next = (now.includes(active) && active) || now.filter(same)[Math.max(rank, 0)]
        || (index >= 0 && now[index]);
      // The view stays where the reader scrolled it: a focus() of its own
      // would scroll a control that is out of view back into it.
      if (next) next.focus({ preventScroll: true });
      else if (fallback && fallback.isConnected) {
        // Focusable only for this hand-off: once the focus moves on, a click
        // on the container must not focus it.
        if (!fallback.hasAttribute('tabindex')) {
          fallback.setAttribute('tabindex', '-1');
          fallback.addEventListener('blur', () => fallback.removeAttribute('tabindex'), { once: true });
        }
        fallback.focus({ preventScroll: true });
      }
    };
  }

  // #1541: draw `html` into the slide-over body without dropping the
  // keyboard focus. `kept` (the live requests section) is left in place, so
  // a focus inside it is untouched. `decorate(fragment)` adds controls to
  // the new body before the hand-off, so they can take the focus too.
  function redrawSlideOverBody(so, html, kept, decorate) {
    const handOff = holdFocus(so, so.closest('[role="dialog"]'));
    const fresh = document.createElement('template');
    fresh.innerHTML = html;
    if (decorate) decorate(fresh.content);
    for (const child of [...so.childNodes]) if (child !== kept) child.remove();
    so.insertBefore(fresh.content, so.firstChild);
    handOff();
  }

  async function selectNode(pubkey, previousRequests) {
    // On mobile, navigate to full-screen node view
    if (isPhoneLayout()) {
      location.hash = nodePageHash(pubkey);
      return;
    }
    // Every selection starts a new detail view: pending responses from earlier
    // selections, including one for this same node, lose ownership.
    paneDrawnAt = 0;
    // #1056 AC#4: narrow desktop/tablet (641–1023) — open detail in slide-over.
    if (window.SlideOver && window.SlideOver.shouldUse()) {
      // Opening over another sheet first runs its onClose. Claim the new
      // view after that callback has invalidated the old one.
      // On a redraw leave the live section attached while node details load;
      // a second redraw must still find it and not fetch another snapshot.
      const current = previousRequests && previousRequests.closest('.slide-over-content');
      const targetHash = hashNamesNode(location.hash, pubkey) ? location.hash : paneHash(pubkey);
      const opener = current ? null : slideOverOpener(pubkey);
      const so = current || window.SlideOver.open({
        title: 'Node detail',
        // Resolver runs after onClose re-renders rows, so look the row up
        // by data-key after the new tbody is in place.
        restoreFocus: function () { return slideOverOpenerTarget(opener, pubkey); },
        // The sheet may be stale: after browser Back it can lie over another
        // node's full page. It must not end that page's view or its URL.
        onClose: function () {
          selectedKey = null;
          if (hashNamesNode(location.hash, pubkey)) history.replaceState(null, '', listHash());
          renderRows();
        }
      });
      const viewSeq = ++detailViewSeq;
      selectedKey = pubkey;
      if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
      renderRows();
      if (!current) so.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
      try {
        const data = await fetchNodeDetail(pubkey);
        if (viewSeq !== detailViewSeq || selectedKey !== pubkey || !so.isConnected) return;
        const n = (data && data.node) || data || {};
        const titleEl = document.querySelector('.slide-over-title');
        if (titleEl) titleEl.textContent = plainName(n.name || n.advert_name || (n.public_key ? n.public_key.slice(0, 10) : 'Node'));
        const applies = !!(window.NodeRequests && window.NodeRequests.applies(n));
        const kept = applies && previousRequests && previousRequests.dataset.node === n.public_key
          ? previousRequests : null;
        // #1960: a redraw of the node the sheet shows keeps an open badge
        // fold open (read before the body is replaced); another node's sheet
        // starts closed.
        const badgesOpen = so.dataset.node === n.public_key && badgesWereOpen(so);
        so.dataset.node = n.public_key;
        redrawSlideOverBody(so, renderSlideOverBody(n), kept, (body) => {
          closeSheetOnLink(fillReplacementSlot(body, data));
          fillRepeaterBadges(body, n, true, badgesOpen);
          // #1549: "Open full detail →" stays on the nodes page as SlideOver
          // sees it, so the sheet does not close on the route change and
          // would cover the full page. A plain click closes it first.
          const full = body.querySelector('a.btn-primary[href^="#/nodes/"]');
          closeSheetOnLink(full);
          if (!(data && data.telemetry === true)) return;
          // Next to "Open full detail →", the one filled button here; the
          // Telemetry button is a chip, as on the page (#1981). It closes
          // the panel itself, like the link.
          const tb = full && showTelemetryButton(full.parentNode, n.public_key);
          if (tb) {
            tb.style.marginLeft = '8px';
            tb.addEventListener('click', () => window.SlideOver.close());
          }
        });
        if (applies) {
          const requests = kept || window.NodeRequests.create(n, api);
          if (requests) {
            if (requests !== previousRequests) closeSheetOnLink(requests);
            if (requests !== kept) so.append(requests);
          }
        }
      } catch (e) {
        if (viewSeq !== detailViewSeq || !so.isConnected) return;
        redrawSlideOverBody(so, '<div class="text-muted">Error: ' + escapeHtml(e && e.message ? e.message : String(e)) + '</div>', null);
      }
      return;
    }
    const viewSeq = ++detailViewSeq;
    const panel = document.getElementById('nodesRight');
    // #1543: a redraw of the node already shown (theme-refresh, an admin
    // change) keeps the pane until the new one is drawn, so the focus has a
    // control to come back to and is not dropped while the answer loads.
    const redraw = selectedKey === pubkey && !!panel.querySelector('.node-detail');
    selectedKey = pubkey;
    if (!hashNamesNode(location.hash, pubkey)) history.replaceState(null, '', paneHash(pubkey));
    renderRows();
    panel.classList.remove('empty');
    if (!redraw) {
      removeDetailMap();
      panel.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
    }

    try {
      const data = await fetchNodeDetail(pubkey);
      while (redraw && nodePress.has(panel) && viewSeq === detailViewSeq) await nodePress.get(panel);
      if (viewSeq !== detailViewSeq || !panel.isConnected) return;
      const handOff = holdFocus(panel, panel);
      paneDrawnAt = performance.now();
      renderDetail(panel, data);
      handOff();
    } catch (e) {
      if (viewSeq !== detailViewSeq || !panel.isConnected) return;
      removeDetailMap();
      panel.innerHTML = '<div class="text-muted">Error: ' + escapeHtml(e && e.message ? e.message : String(e)) + '</div>';
    }
  }

  // #2073: the Recent Adverts tab lives in the URL (?adverts=) so it survives a
  // reload and can be shared; replaceState, so switching never re-inits.
  function bindNodeAdverts(el) {
    NodeAdverts.bind(el, {
      onTabChange: function (tab) { history.replaceState(null, '', NodeAdverts.hashWithTab(location.hash, tab)); },
    });
  }

  function renderDetail(panel, data) {
    const n = nodeWithHealthActivity(data.node, (data.healthData && data.healthData.stats) || {}, data.recentAdverts || []);
    const adverts = (data.recentAdverts || []).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    const h = data.healthData || {};
    const stats = h.stats || {};
    const heardByTotal = HeardBy.counts(h).total;
    const recent = h.recentPackets || [];
    // Same "real fix" convention and estimate-alongside-real-fix behavior
    // as loadFullNode above -- see its comments.
    const hasLoc = n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0);
    const placeHtml = renderNodePlace(n.place);
    const estimatesEnabled = window.EstimatedPositions?.enabled() !== false;
    const hasEstLoc = estimatesEnabled && n.estimated_lat != null && n.estimated_lon != null;

    // Status calculation via shared helper
    const lastHeard = getLastAdvert(n, stats, adverts);
    const si = getStatusInfo(n);
    const roleColor = si.roleColor;
    const totalPackets = stats.totalTransmissions || stats.totalPackets || n.advert_count || 0;

    const dupMap = buildDupNameMap(_allNodes);
    const dupBadge = dupNameBadge(n.name, n.public_key, dupMap);

    // #1543: as on the full page, a redraw of the node shown keeps the
    // paths and clock-skew sections until their answers refill them, so a
    // focus in them has its control to come back to.
    const keep = nodeViewKeep(panel, n.public_key, id => document.getElementById(id), PANE_LATE_PARTS);
    // Read after the click, just before replacing the pane. A second redraw
    // may arrive while the first is still waiting for fresh badges.
    const badgesOpen = !!keep && badgesWereOpen(panel);
    const openCandidates = keep ? openCandidateLists(panel.querySelector('#panelNeighborsContent')) : null;
    removeDetailMap();
    panel.setAttribute('data-node', n.public_key);
    panel.innerHTML = `
      <button class="panel-close-btn" title="Close detail pane (Esc)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
      <div class="node-detail">
        ${renderPaneTop(n, roleColor, dupBadge)}

        ${(hasLoc || hasEstLoc) ? `<div class="node-map-qr-wrap">
          <div class="node-map-container node-detail-map" id="nodeMap" style="border-radius:8px;overflow:hidden;"></div>
          <div class="node-map-qr-overlay node-qr" id="nodeQrCode"></div>
        </div>` : `<div class="node-qr" id="nodeQrCode" style="margin:8px 0"></div>`}

        <div class="node-detail-section">
          <div class="node-detail-key mono" style="font-size:11px;word-break:break-all;margin-bottom:4px">${n.public_key}</div>
          <button class="btn-primary node-action-chip" id="panelCopyUrlBtn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Copy URL</button>
        </div>

        <div class="node-detail-section">
          <h4>Overview</h4>
          <dl class="detail-meta">
            <dt>Last Heard (advert)</dt><dd>${renderNodeTimestampHtml(lastHeard)}</dd>
            ${(n.role === 'repeater' || n.role === 'room') ? `<dt>Last Relayed</dt><dd>${renderRelayActivity(n)}</dd>` : ''}
            ${renderTrafficShare(n, false)}
            <dt>First Seen</dt><dd>${renderNodeTimestampHtml(n.first_seen)}</dd>
            <dt>${renderPacketCountLabel('nodePacketCountHelp', { fallback: !(stats.totalTransmissions || stats.totalPackets), showSeen: false })}</dt><dd>${totalPackets}</dd>
            <dt>Packets Today</dt><dd>${stats.packetsToday || 0}</dd>
            ${stats.avgHops ? `<dt>Avg Hops</dt><dd>${stats.avgHops}</dd>` : ''}
            ${hasLoc ? `<dt>Location</dt><dd>${Number(n.lat).toFixed(5)}, ${Number(n.lon).toFixed(5)}</dd>` : ''}
            ${placeHtml ? `<dt>Place</dt><dd id="pane-node-place">${placeHtml}</dd>` : ''}
            ${hasEstLoc ? `<dt>${hasLoc ? 'Neighbor Estimate' : 'Location'} <span class="text-muted" style="font-size:10px">(estimated)</span></dt><dd>~${Number(n.estimated_lat).toFixed(5)}, ~${Number(n.estimated_lon).toFixed(5)} <span class="text-muted" style="font-size:11px">(from ${n.estimated_contributor_count} neighbor${n.estimated_contributor_count === 1 ? '' : 's'}${hasLoc ? ', ' + Number(n.estimated_distance_km).toFixed(1) + ' km from reported position' : ', no real GPS fix'})</span></dd>` : ''}
            ${renderEstimatePolicy(hasLoc, false)}
            ${renderHashPrefix(n, false)}
          </dl>
        </div>

        <div class="node-detail-section" id="node-pane-adverts">
          ${NodeAdverts.render({ recentAdverts: adverts, recentAdvertsByRoute: data.recentAdvertsByRoute, advertCounts: data.advertCounts, advertIntervals: data.advertIntervals }, {
            variant: 'pane', idPrefix: 'nodePaneAdverts', tab: NodeAdverts.parseTab(location.hash),
            timestampHtml: renderNodeTimestampHtml, roleColor: roleColor,
          })}
        </div>

        ${heardByTotal ? `<div class="node-detail-section heard-by" id="panelObserversSection">${HeardBy.renderList(h)}</div>` : ''}

        <div class="node-detail-section" id="panelNeighborsSection">
          <h4 id="panelNeighborsHeader">Neighbors</h4>
          <div id="panelNeighborsContent"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading neighbors…</div></div>
        </div>

        <div class="node-detail-section" id="pathsSection">
          <h4>Paths Through This Node</h4>
          <div id="pathsContent"><div class="text-muted" style="padding:8px"><span class="spinner"></span> Loading paths…</div></div>
        </div>

        <div class="node-detail-section skew-detail-section" id="node-clock-skew" style="display:none"></div>
      </div>`;
    fillReplacementSlot(panel, data);
    fillRepeaterBadges(panel, n, true, badgesOpen);
    restoreKeptParts(keep);
    bindNodeAdverts(document.getElementById('node-pane-adverts'));

    // Init map -- same real+estimate side-by-side treatment as loadFullNode.
    if (hasLoc || hasEstLoc) {
      try {
        detailMap = L.map('nodeMap', { zoomControl: false, attributionControl: false });
        _applyTilesToNodeMap(detailMap);
        var panelBounds = [];
        if (hasLoc) {
          L.marker([n.lat, n.lon]).addTo(detailMap).bindPopup(escapeHtml(n.name || n.public_key.slice(0, 12)));
          panelBounds.push([n.lat, n.lon]);
        }
        if (hasEstLoc) {
          var panelEstPopup = escapeHtml(n.name || n.public_key.slice(0, 12)) + ' (estimated position' +
            (hasLoc ? ', ' + Number(n.estimated_distance_km).toFixed(1) + ' km from reported position' : ', no real GPS fix') + ')';
          L.circleMarker([n.estimated_lat, n.estimated_lon], {
            radius: 8, color: getComputedStyle(document.documentElement).getPropertyValue('--surface-0') || '#fff',
            weight: 2, fillColor: getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#3b82f6',
            fillOpacity: 0.5, dashArray: '5,4',
          }).addTo(detailMap).bindPopup(panelEstPopup);
          panelBounds.push([n.estimated_lat, n.estimated_lon]);
        }
        if (hasLoc && hasEstLoc) {
          L.polyline(panelBounds, { color: getComputedStyle(document.documentElement).getPropertyValue('--text-muted') || '#888', weight: 2, dashArray: '4,4', opacity: 0.6 }).addTo(detailMap);
          detailMap.fitBounds(panelBounds, { padding: [30, 30] });
        } else {
          detailMap.setView(panelBounds[0], 13);
        }
        resizeDetailMapAfterLayout();
      } catch {}
    }


    // QR code — meshcore://contact/add format (scannable by MeshCore app)
    const qrEl = document.getElementById('nodeQrCode');
    if (qrEl && typeof qrcode === 'function') {
      try {
        const typeMap = { companion: 1, repeater: 2, room: 3, sensor: 4 };
        const contactType = typeMap[(n.role || '').toLowerCase()] || 2;
        const meshcoreUrl = `meshcore://contact/add?name=${encodeURIComponent(n.name || 'Unknown')}&public_key=${n.public_key}&type=${contactType}`;
        const qr = qrcode(0, 'M');
        qr.addData(meshcoreUrl);
        qr.make();
        const isOverlay = !!qrEl.closest('.node-map-qr-overlay');
        qrEl.innerHTML = qr.createSvgTag(3, 12);
        const svg = qrEl.querySelector('svg');
        if (svg) {
          svg.style.display = 'block'; svg.style.margin = '0 auto';
          // Make QR background transparent for map overlay
          if (isOverlay) {
            svg.querySelectorAll('rect').forEach(r => {
              const fill = (r.getAttribute('fill') || '').toLowerCase();
              if (fill === '#ffffff' || fill === 'white' || fill === '#fff') {
                r.setAttribute('fill', 'transparent');
              }
            });
          }
        }
      } catch {}
    }

    mountNodeActions(panel.querySelector('.node-detail-actions'), n);
    if (data.telemetry === true) {
      showTelemetryButton(panel.querySelector('.node-detail-role'), n.public_key);
    }
    bindCopyUrl(panel.querySelector('#panelCopyUrlBtn'), n);

    // Wire "Details" button via the unified navigateToNode helper
    var detailBtn = panel.querySelector('.node-detail-btn');
    if (detailBtn) {
      detailBtn.addEventListener('click', function() {
        navigateToNode(decodeURIComponent(detailBtn.getAttribute('data-pubkey')));
      });
    }

    // Fetch neighbors for this node (condensed panel — top 5)
    fetchAndRenderNeighbors(n.public_key, 'panelNeighborsContent', {
      limit: 5,
      headerSelector: '#panelNeighborsHeader',
      viewAllPubkey: n.public_key,
      openCandidates: openCandidates
    });

    // #813 — Clock Skew section in side panel (mirrors full-screen view)
    loadClockSkewInto(document.getElementById('node-clock-skew'), n.public_key);


    // Fetch paths through this node
    api('/nodes/' + encodeURIComponent(n.public_key) + '/paths', { ttl: CLIENT_TTL.nodeDetail }).then(pathData => {
      const el = lateSlot('pathsContent', n.public_key);
      if (!el) return;
      // #1543: a redraw keeps this section and the answer refills it; a
      // focused path link goes to its replacement.
      const handOff = holdFocus(el, panel);
      if (!pathData || !pathData.paths || !pathData.paths.length) {
        el.innerHTML = '<div class="text-muted" style="padding:8px">No paths observed through this node</div>';
        document.querySelector('#pathsSection h4').textContent = 'Paths Through This Node';
        handOff();
        return;
      }
      document.querySelector('#pathsSection h4').textContent = `Paths Through This Node (${pathData.totalPaths} unique path${pathData.totalPaths !== 1 ? 's' : ''}, ${pathData.totalTransmissions} transmissions)`;
      const COLLAPSE_LIMIT = 10;
      const showAll = pathData.paths.length <= COLLAPSE_LIMIT;
      const currentPubkey = n.public_key.toLowerCase();
      function renderPaths(paths) {
        return paths.map(p => {
          const chain = p.hops.map(h => {
            const isThis = h.pubkey && h.pubkey.toLowerCase() === currentPubkey;
            const name = escapeHtml(h.name || h.prefix);
            const link = h.pubkey ? `<a href="#/nodes/${encodeURIComponent(h.pubkey)}"${isThis ? ' class="hop-current"' : ''}>${name}</a>` : `<span>${name}</span>`;
            return link;
          }).join(' → ');
          return `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:12px">
            <div>${chain}</div>
            <div style="color:var(--text-muted);margin-top:2px">${p.count}× · last ${renderNodeTimestampHtml(p.lastSeen)} · ${renderExamplePacketLink(p.sampleHash)}</div>
          </div>`;
        }).join('');
      }
      if (showAll) {
        el.innerHTML = renderPaths(pathData.paths);
      } else {
        el.innerHTML = renderPaths(pathData.paths.slice(0, COLLAPSE_LIMIT)) +
          `<button id="showAllPaths" class="btn-primary" style="margin-top:8px;font-size:11px;padding:4px 12px">Show all ${pathData.paths.length} paths</button>`;
        document.getElementById('showAllPaths').addEventListener('click', function() {
          // #1573: the button goes; the focus goes to the first path it showed.
          const shown = holdFocus(el, panel);
          el.innerHTML = renderPaths(pathData.paths);
          shown();
        });
      }
      handOff();
    }).catch(() => {
      const el = lateSlot('pathsContent', n.public_key);
      if (!el) return;
      // A kept section must not go on showing the old counts.
      const head = document.querySelector('#pathsSection h4');
      if (head) head.textContent = 'Paths Through This Node';
      const handOff = holdFocus(el, panel);
      el.innerHTML = '<div class="text-muted" style="padding:8px">Failed to load paths</div>';
      handOff();
    });
  }

  // #1023 M4: true when name starts with one of the hidden-name prefixes the
  // server enforces (/api/config/client hiddenNamePrefixes, the same
  // byte-prefix test as Config.IsNameHidden).
  function isHiddenNodeName(name, prefixes) {
    if (typeof name !== 'string' || !name || !prefixes) return false;
    for (let i = 0; i < prefixes.length; i++) {
      const p = prefixes[i];
      if (typeof p === 'string' && p && name.startsWith(p)) return true;
    }
    return false;
  }

  function isAdvertMessage(m) {
    if (m.type !== 'packet') return false;
    if (m.data && m.data.packet && m.data.packet.payload_type === 4) return true;
    if (m.data && m.data.decoded && m.data.decoded.header && m.data.decoded.header.payloadTypeName === 'ADVERT') return true;
    return false;
  }

  registerPage('nodes', {
    init: function(app, routeParam) {
      _themeRefreshHandler = (e) => {
        // #1390: every cold load sends one theme-refresh, 300 ms after the
        // theme was applied. A page drawn since then already shows it. A
        // refresh that does not say when (the timestamp mode, an admin
        // unlock) always renders.
        const changedAt = e && e.detail ? e.detail.changedAt : NaN;
        if (directNode && changedAt < fullNodeDrawnAt) return;
        if (directNode) loadFullNode(directNode);
        else {
          renderRows();
          // The desktop pane can already show the theme even if the rows
          // needed it. Replacing the pane mid-click loses the badge toggle.
          if (changedAt < paneDrawnAt) return;
          // selectNode() writes the pane URL (#/nodes?…&node=<key>). A theme-refresh (a 300 ms
          // timer, app.js) can run after a navigation has put its new hash
          // in place but before its hashchange: re-selecting then rewrote
          // the hash and the router opened that node's full page instead
          // of the page asked for. Only a selection the URL still names
          // is re-rendered.
          if (selectedKey && hashNamesNode(location.hash, selectedKey)) {
            const requests = document.querySelector('.slide-over-content #node-requests');
            selectNode(selectedKey, requests);
          }
        }
      };
      window.addEventListener('theme-refresh', _themeRefreshHandler);
      // #1033 E: an admin unlock or Lock changes the operator notices.
      window.addEventListener('site-admin-changed', _themeRefreshHandler);
      return init(app, routeParam);
    },
    destroy: function() {
      if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); window.removeEventListener('site-admin-changed', _themeRefreshHandler); _themeRefreshHandler = null; }
      return destroy();
    }
  });

  // Test hooks
  window._nodesIsAdvertMessage = isAdvertMessage;
  window._nodesHashNamesNode = hashNamesNode;
  window._nodesPaneHash = paneHash;
  window._nodesListHash = listHash;
  window._nodesNodePageHash = nodePageHash;
  window._nodesListHashFrom = listHashFrom;
  window._nodesRedrawSlideOverBody = redrawSlideOverBody;
  window._nodesHoldFocus = holdFocus;
  window._nodesBadgesWereOpen = badgesWereOpen;
  window._nodesOpenCandidateLists = openCandidateLists;
  window._nodesReopenCandidateLists = reopenCandidateLists;
  window._nodesRenderEstimatePolicy = renderEstimatePolicy;
  window._nodesRenderNodePlace = renderNodePlace;
  window._nodesIsHiddenNodeName = isHiddenNodeName;
  window._nodesMissingNodeView = missingNodeView;
  window._nodesGetAllNodes = function() { return _allNodes; };
  window._nodesSetAllNodes = function(n) { _allNodes = n; _allNodesKey = wantedNodesQueryKey(); };
  window._nodesGetFiltered = function() { return nodes; };
  window._nodesSetFiltered = function(arr) { nodes = arr; };
  window._nodesRenderRows = renderRows;
  window._nodesGetGeoScope = function() { return geoScope; };
  window._nodesSetGeoScope = function(v) { geoScope = v; };
  window._nodesToggleSort = function(col) {
    if (_nodesTableSortCtrl) { _nodesTableSortCtrl.sort(col); return; }
    // Fallback for tests without DOM
    var st = _getSortState();
    var descDefault = ['last_seen', 'advert_count'];
    if (st.column === col) {
      _fallbackSortState = { column: col, direction: st.direction === 'asc' ? 'desc' : 'asc' };
    } else {
      _fallbackSortState = { column: col, direction: descDefault.indexOf(col) >= 0 ? 'desc' : 'asc' };
    }
    localStorage.setItem('meshcore-nodes-sort', JSON.stringify(_fallbackSortState));
  };
  window._nodesSortNodes = sortNodes;
  window._nodesRenderTrafficShare = renderTrafficShare;
  window._nodesRenderHashPrefix = renderHashPrefix;
  window._nodesRenderSlideOverBody = renderSlideOverBody;
  window._nodesRenderFullTopCard = renderFullTopCard;
  window._nodesRenderPaneTop = renderPaneTop;
  window._nodesRenderExamplePacketLink = renderExamplePacketLink;
  window._nodesComputeDisplayOrder = computeDisplayOrder;
  window._nodesSortArrow = function(col) {
    var st = _getSortState();
    if (st.column !== col) return '';
    return '<span class="sort-arrow">' + (st.direction === 'asc' ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-up"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-down"/></svg>') + '</span>';
  };
  window._nodesGetSortState = _getSortState;
  window._nodesSetSortState = function(s) {
    _fallbackSortState = s;
    if (_nodesTableSortCtrl) _nodesTableSortCtrl.sort(s.column, s.direction);
  };
  window._nodesSyncClaimedToFavorites = syncClaimedToFavorites;
  window._nodesRenderNodeTimestampHtml = renderNodeTimestampHtml;
  window._nodesGetLastAdvert = getLastAdvert;
  window._nodesWithHealthActivity = nodeWithHealthActivity;
  window._nodesRenderRelayActivity = renderRelayActivity;
  window._nodesRenderNodeTimestampText = renderNodeTimestampText;
  window._nodesGetStatusInfo = getStatusInfo;
  window._nodesNodeViewKeep = nodeViewKeep;
  window._nodesViewShowsNode = viewShowsNode;
  window._nodesFullPathsHeading = fullPathsHeading;
  window._nodesLoadClockSkewInto = loadClockSkewInto;
  window._nodesGetStatusTooltip = getStatusTooltip;
  window._nodesRenderAffinityDebugCard = renderAffinityDebugCard;
  window._nodesRenderNeighborRows = renderNeighborRows;
  window._nodesRenderNeighborData = renderNeighborData;
  window._nodesPaneHash = paneHash;
  window._nodesToggleAffinityDebug = toggleAffinityDebug;
  window._nodesOnFullBodyClick = onFullBodyClick;

  // #862: Expose search filter logic for testing
  window._nodesMatchesSearch = function(node, query) {
    if (!query) return true;
    var q = query.toLowerCase();
    var isHex = /^[0-9a-f]+$/i.test(q);
    if ((node.name || '').toLowerCase().includes(q)) return true;
    if (isHex && (node.public_key || '').toLowerCase().startsWith(q)) return true;
    return false;
  };
})();
