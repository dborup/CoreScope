// Network Digest — third and final piece of dborup's requested
// network-changes tooling (Tools > Network Digest). Rolling-window
// summary of New Nodes (new-nodes.js) + Node Changes (node-changes.js)
// activity: "what happened lately" at a glance. Backend:
// cmd/server/network_digest.go, GET /api/analytics/network-digest.
//
// #1042 M3: the regional digest. The shared Danish area filter
// (dagi-filter.js, the same control as Nodes and Analytics) narrows the
// digest to one DAGI area; the answer's three regional sections (#1042 M2:
// gone quiet, missing observers, busiest repeaters) are drawn below the
// tiles with createElement + textContent, so a node name is never markup.
// The busiest list is the DAGI pass's last 24 h whatever window is picked
// (owner, 2026-12-07), and says so in its heading. The state is in the
// hash: #/tools/network-digest?window=30d&origin=domestic&landsdel=218546,
// defaults left out, written with replaceState as the other pages do; the
// router re-runs init() on every hash change, so Back to a digest link
// draws that link's digest. The DAGI param is the control's own (a link's
// param wins over the saved choice; an unknown code is dropped and never
// sent). Nothing is asked before DagiFilter.ready().
//
// Customizer (AGENTS.md rule 8): nothing new here; the list size (20) and
// the 24 h busiest window are the server's (#1042 M2, #1002 M4).
(function () {
  'use strict';

  var container = null;
  var DEFAULT_WINDOW = '7d';
  var DEFAULT_ORIGIN = 'all';
  var window_ = DEFAULT_WINDOW; // 'window' shadows the DOM global if unqualified
  var origin_ = DEFAULT_ORIGIN;
  var loadGen = 0;          // the newest request; an older answer is dropped
  var mountGen = 0;         // one per init()/destroy(), for ready()'s late load
  var dagiHandler = null;   // DagiFilter.onChange listener while mounted
  var dagiEl = null;        // the control's container while mounted
  // #1781: the scope Copy link shares: undefined until a digest is drawn,
  // null for the whole network, else the answer's {param, code}.
  var copyScope;

  // #1751: the shared escapeHtml of app.js, which also drops a name's
  // direction marks; exact=true keeps them for a value that is read back.
  // The body below only runs without app.js, as in unit tests.
  function escapeHtml(s, exact) {
    if (typeof window !== 'undefined' && typeof window.escapeHtml === 'function') return window.escapeHtml(s, exact === true);
    return s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var WINDOW_TABS = [
    { key: '24h', label: '24 Hours' },
    { key: '7d', label: '7 Days' },
    { key: '30d', label: '30 Days' },
  ];

  var ORIGIN_TABS = [
    { key: 'all', label: 'All' },
    { key: 'domestic', label: 'Domestic' },
    { key: 'foreign', label: 'Foreign' },
  ];

  function hasKey(tabs, key) {
    return tabs.some(function (t) { return t.key === key; });
  }

  /* ---------- URL state (#1042 M3) ---------- */

  /** {window, origin} from a hash; a missing or unknown value is the
   *  default. The DAGI param is DagiFilter's (parseUrl), not read here. */
  function parseState(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var p = new URLSearchParams(q >= 0 ? h.slice(q + 1) : '');
    var w = p.get('window');
    var o = p.get('origin');
    return {
      window: hasKey(WINDOW_TABS, w) ? w : DEFAULT_WINDOW,
      origin: hasKey(ORIGIN_TABS, o) ? o : DEFAULT_ORIGIN,
    };
  }

  /** The hash with `state` in it, defaults left out, every other param
   *  (the DAGI one) kept. */
  function stateHash(state, hash) {
    return window.URLState.updateHashParams({
      window: state.window === DEFAULT_WINDOW ? '' : state.window,
      origin: state.origin === DEFAULT_ORIGIN ? '' : state.origin,
    }, hash);
  }

  function writeState() {
    if (!window.URLState || !window.history || !window.location) return;
    var hash = String(window.location.hash || '');
    if (hash.indexOf('#/') !== 0) return;
    var next = stateHash({ window: window_, origin: origin_ }, hash);
    if (next === hash) return;
    try { window.history.replaceState(window.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  function dagiQs() {
    return window.DagiFilter ? window.DagiFilter.queryString() : '';
  }

  var COPY_NOTE = 'A shared link opens the latest 7 days, all origins.';
  var COPY_LABEL = 'Copy link to this Network Digest';

  /** copyNote: what Copy link hands out for scope (undefined: nothing yet).
   *  The link itself (window.DigestShare) is read at click time. */
  function copyNote(scope, DS) {
    if (scope === undefined || !DS) return COPY_NOTE;
    if (!DS.key(scope)) return 'Links are available for a kommune, landsdel, region or the whole network.';
    return DS.previewed() ? 'Opens the latest 7 days, all origins. A chat may keep an older preview.' : 'Opens the latest 7 days, all origins.';
  }

  function updateCopyLink(scope) {
    var DS = window.DigestShare;
    copyScope = scope;
    document.getElementById('network-digest-copy').disabled = scope === undefined || !DS || !DS.key(scope);
    document.getElementById('network-digest-copy-note').textContent = copyNote(scope, DS);
    document.getElementById('network-digest-copy-status').textContent = '';
  }

  /* ---------- page ---------- */

  function windowTabsHtml() {
    return WINDOW_TABS.map(function (t) {
      return '<button type="button" class="tab-btn' + (t.key === window_ ? ' active' : '') + '" data-window="' + t.key + '">' + t.label + '</button>';
    }).join('');
  }

  function originTabsHtml() {
    return ORIGIN_TABS.map(function (t) {
      return '<button type="button" class="tab-btn' + (t.key === origin_ ? ' active' : '') + '" data-origin="' + t.key + '">' + t.label + '</button>';
    }).join('');
  }

  function init(app) {
    container = app;
    mountGen++;
    var st = parseState(window.location && window.location.hash);
    window_ = st.window;
    origin_ = st.origin;

    container.innerHTML =
      '<div class="tools-landing network-digest-page" style="max-width:1100px">' +
        '<div class="tools-header">' +
          '<h2><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chart-bar"/></svg> Network Digest</h2>' +
          '<p class="help-text">What happened lately, at a glance -- built on top of ' +
            '<a href="#/tools/new-nodes">New Nodes</a> and <a href="#/tools/node-changes">Node Changes</a>.</p>' +
        '</div>' +
        '<div class="network-digest-filters">' +
          '<div id="network-digest-window-tabs" class="network-digest-tabs">' + windowTabsHtml() + '</div>' +
          '<div id="network-digest-origin-tabs" class="network-digest-tabs">' + originTabsHtml() + '</div>' +
          '<div id="network-digest-dagi" class="dagi-filter-container" style="display:none"></div>' +
        '</div>' +
        '<div id="network-digest-scope" class="network-digest-scope"></div>' +
        '<div class="network-digest-share">' +
          // #1781 N3: named apart from the area control's Share button,
          // which shares the area on the map.
          '<button type="button" class="btn-secondary" id="network-digest-copy" aria-label="' + COPY_LABEL + '" title="' + COPY_LABEL + '" aria-describedby="network-digest-copy-note" disabled>Copy link</button>' +
          '<span class="help-text" id="network-digest-copy-note">' + COPY_NOTE + '</span>' +
          '<span role="status" id="network-digest-copy-status"></span>' +
        '</div>' +
        '<div id="network-digest-status" class="text-muted" style="font-size:12px;margin-bottom:8px"></div>' +
        '<div id="network-digest-content"></div>' +
        '<div id="network-digest-sections" class="network-digest-sections"></div>' +
      '</div>';
    writeState();
    copyScope = undefined;
    document.getElementById('network-digest-copy').addEventListener('click', function () {
      var link = copyScope !== undefined && window.DigestShare ? window.DigestShare.copyURL(copyScope) : '';
      if (!link || typeof window.copyToClipboard !== 'function') return;
      var status = document.getElementById('network-digest-copy-status');
      window.copyToClipboard(link,
        function () { status.textContent = 'Link copied'; },
        function () { status.textContent = 'Could not copy link'; });
    });

    var tabsWrap = document.getElementById('network-digest-window-tabs');
    if (tabsWrap) {
      tabsWrap.addEventListener('click', function (evt) {
        var el = evt.target;
        if (el && el.closest) el = el.closest('[data-window]');
        var w = el && el.dataset ? el.dataset.window : null;
        if (!w || w === window_ || !hasKey(WINDOW_TABS, w)) return;
        window_ = w;
        tabsWrap.innerHTML = windowTabsHtml();
        writeState();
        load();
      });
    }

    var originWrap = document.getElementById('network-digest-origin-tabs');
    if (originWrap) {
      originWrap.addEventListener('click', function (evt) {
        var el = evt.target;
        if (el && el.closest) el = el.closest('[data-origin]');
        var o = el && el.dataset ? el.dataset.origin : null;
        if (!o || o === origin_ || !hasKey(ORIGIN_TABS, o)) return;
        origin_ = o;
        originWrap.innerHTML = originTabsHtml();
        writeState();
        load();
      });
    }

    // Delegated once here (not re-wired per render) since it's bound to
    // the content wrapper, which persists across every render() call --
    // only its innerHTML is replaced.
    var contentEl = document.getElementById('network-digest-content');
    if (contentEl) {
      contentEl.addEventListener('click', function (evt) {
        var el = evt.target;
        var toggleBtn = el && el.closest ? el.closest('[data-area-toggle]') : null;
        if (toggleBtn) {
          areaShowAllExpanded = !areaShowAllExpanded;
          rerenderAreaBreakdown();
          return;
        }
        var row = el && el.closest ? el.closest('[data-area-label]') : null;
        var label = row && row.dataset ? row.dataset.areaLabel : null;
        if (label) {
          expandedAreas[label] = !expandedAreas[label];
          rerenderAreaBreakdown();
        }
      });
    }

    var D = window.DagiFilter;
    if (!D) {
      load();
      return;
    }
    // The saved choice in the link the page shows (as Live does), the
    // control in the filter row, and a reload on every pick or clear.
    D.writeHash();
    dagiEl = document.getElementById('network-digest-dagi');
    D.init(dagiEl);
    dagiHandler = D.onChange(function () { load(); });
    // Once the code is checked: the first load, or a reload when a tab
    // was tapped before (that load went out without the area).
    var mount = mountGen;
    D.ready().then(function () {
      if (container && mount === mountGen) load();
    });
  }

  function destroy() {
    loadGen++;
    mountGen++;
    if (window.DagiFilter) {
      if (dagiHandler) window.DagiFilter.offChange(dagiHandler);
      if (dagiEl) window.DagiFilter.release(dagiEl);
    }
    dagiHandler = null;
    dagiEl = null;
    copyScope = undefined;
    container = null;
  }

  function apiPath() {
    return '/analytics/network-digest?window=' + encodeURIComponent(window_) + '&origin=' + encodeURIComponent(origin_) + dagiQs();
  }

  function load(opts) {
    var my = ++loadGen;
    var statusEl = document.getElementById('network-digest-status');
    var contentEl = document.getElementById('network-digest-content');
    areaShowAllExpanded = false;
    updateCopyLink(undefined);
    expandedAreas = {};
    if (contentEl) contentEl.innerHTML = '<p class="text-muted">Loading…</p>';
    if (statusEl) statusEl.textContent = '';
    clearNode(document.getElementById('network-digest-sections'));
    clearNode(document.getElementById('network-digest-scope'));
    api(apiPath(), { bust: !!(opts && opts.bust) })
      .then(function (data) {
        if (my !== loadGen || !container) return;
        render(data);
        if (window.RetryNotice) window.RetryNotice.landed(contentEl);
      })
      .catch(function () {
        if (my !== loadGen || !container) return;
        window.RetryNotice.show(contentEl, 'The network digest could not be loaded.', function () { load({ bust: true }); });
      });
  }

  function clearNode(el) {
    if (el) el.textContent = '';
  }

  function tile(icon, value, label, link, capped) {
    var valueHtml = '<div class="stat-value">' + value + (capped ? '+' : '') + '</div>';
    var inner = '<div class="stat-label">' + icon + ' ' + escapeHtml(label) + '</div>' + valueHtml;
    if (link) {
      return '<a href="' + link + '" class="stat-card" style="display:block;text-decoration:none;color:inherit">' + inner + '</a>';
    }
    return '<div class="stat-card">' + inner + '</div>';
  }

  function phIcon(name) {
    return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-' + name + '"/></svg>';
  }

  // "Show all N / Show fewer" collapse, same pattern (and same limit) as
  // the Wardriving/Foreign Traffic tabs' Sessions/Entry Points sections
  // (public/analytics.js's topNToggleHtml/wireExpandToggle) -- plus each
  // row itself expands in place to list the actual nodes counted toward
  // it (dborup: "kan vi lave så man kan klikke på et område og se
  // hvilket noder"). Both toggle states live at module scope and reset
  // per load() so switching window/origin starts from a clean slate;
  // a single delegated click listener (wired once in init(), see below)
  // survives every re-render since it's bound to the container, not the
  // rows/buttons that get replaced.
  var AREA_LIMIT = 10;
  var areaShowAllExpanded = false;
  var expandedAreas = {}; // area label -> true while its node list is open
  var lastAreaBreakdown = [];

  function nodeRefLabel(n) {
    if (n.name) return n.name;
    return n.publicKey ? n.publicKey.slice(0, 8) + '…' : 'Unknown';
  }

  function areaBreakdownRowHtml(a) {
    var hasNodes = !!(a.nodes && a.nodes.length);
    var isOpen = hasNodes && !!expandedAreas[a.label];
    var arrow = hasNodes ? (isOpen ? ' ▾' : ' ▸') : '';
    var header =
      '<div class="area-breakdown-row" data-area-label="' + escapeHtml(a.label, true) + '" style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);cursor:' + (hasNodes ? 'pointer' : 'default') + '">' +
        '<span class="badge-region">' + escapeHtml(a.label) + '</span>' +
        '<span>' + a.count + ' new node' + (a.count === 1 ? '' : 's') + arrow + '</span>' +
      '</div>';
    var nodesHtml = '';
    if (isOpen) {
      nodesHtml =
        '<div class="area-breakdown-nodes" style="padding:2px 0 10px 12px;font-size:13px">' +
          a.nodes.map(function (n) {
            return '<div style="padding:2px 0"><a href="#/nodes/' + encodeURIComponent(n.publicKey) + '">' + escapeHtml(nodeRefLabel(n)) + '</a></div>';
          }).join('') +
        '</div>';
    }
    return header + nodesHtml;
  }

  function areaBreakdownToggleHtml(total) {
    if (total <= AREA_LIMIT) return '';
    var label = areaShowAllExpanded ? 'Show fewer' : 'Show all ' + total + ' areas';
    return '<div style="margin-top:6px;text-align:right"><button type="button" data-area-toggle class="btn-link" style="font-size:12px;cursor:pointer;background:none;border:none;color:var(--link-color);padding:0">' + label + '</button></div>';
  }

  function areaBreakdownInnerHtml(areas) {
    var shown = areaShowAllExpanded ? areas : areas.slice(0, AREA_LIMIT);
    return shown.map(areaBreakdownRowHtml).join('') + areaBreakdownToggleHtml(areas.length);
  }

  function rerenderAreaBreakdown() {
    var listEl = document.getElementById('network-digest-area-breakdown-list');
    if (listEl) listEl.innerHTML = areaBreakdownInnerHtml(lastAreaBreakdown);
  }

  /* ---------- the regional sections (#1042 M3) ---------- */

  var PARAM_TITLES = { kommune: 'Kommune', landsdel: 'Landsdel', dkregion: 'Region', postnr: 'Postnr' };
  var LIST_CAP = 20; // the server's digestListCap, for the "showing" line

  function make(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function ago(iso) {
    return typeof timeAgo === 'function' ? timeAgo(iso) : String(iso || '');
  }

  function count(n, one, many) {
    n = Number(n) || 0;
    return n + ' ' + (n === 1 ? one : many);
  }

  function keyLabel(name, key) {
    if (name) return String(name);
    var k = String(key || '');
    return k ? k.slice(0, 8) + '…' : 'Unknown';
  }

  function roleLabel(role) {
    if (role === 'repeater') return 'Repeater';
    if (role === 'room' || role === 'room_server') return 'Room';
    return String(role || '');
  }

  /** A link to a node page with its name (or short key) as text. */
  function nodeLink(doc, cls, name, key) {
    var a = make(doc, 'a', cls, keyLabel(name, key));
    a.href = '#/nodes/' + encodeURIComponent(String(key || ''));
    return a;
  }

  function sectionBox(doc, kind, title, icon) {
    var box = make(doc, 'section', 'analytics-card network-digest-section');
    box.setAttribute('data-section', kind);
    var h = make(doc, 'h3', 'network-digest-section-title');
    var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-' + icon);
    svg.appendChild(use);
    h.appendChild(svg);
    h.appendChild(make(doc, 'span', '', title));
    box.appendChild(h);
    return box;
  }

  function goneQuietSection(doc, q) {
    var box = sectionBox(doc, 'gone-quiet', 'Gone quiet', 'moon');
    var listed = (Number(q.repeaters) || 0) + (Number(q.rooms) || 0);
    var summary = listed
      ? count(q.repeaters, 'repeater', 'repeaters') + ' and ' + count(q.rooms, 'room', 'rooms') + ' went silent in this window.'
      : 'Repeaters and rooms that went silent in this window.';
    if (q.companions || q.sensors) {
      summary += ' Also ' + count(q.companions, 'companion', 'companions') + ' and ' + count(q.sensors, 'sensor', 'sensors') +
        ' (counted, not listed: a phone that is switched off goes silent too).';
    }
    box.appendChild(make(doc, 'p', 'help-text network-digest-section-note', summary));
    var nodes = Array.isArray(q.nodes) ? q.nodes : [];
    if (!nodes.length) {
      box.appendChild(make(doc, 'p', 'text-muted network-digest-empty', 'No repeater or room went quiet in this window.'));
    } else {
      var ul = make(doc, 'ul', 'network-digest-list');
      nodes.forEach(function (n) {
        var li = make(doc, 'li');
        li.appendChild(nodeLink(doc, 'network-digest-name', n.name, n.publicKey));
        var meta = roleLabel(n.role) + ' · silent since ' + ago(n.silentSince);
        if (n.inactive) meta += ' · no longer in the node list';
        li.appendChild(make(doc, 'span', 'network-digest-meta', meta));
        ul.appendChild(li);
      });
      box.appendChild(ul);
    }
    if (q.capped) box.appendChild(make(doc, 'p', 'text-muted network-digest-foot', 'Showing the ' + LIST_CAP + ' most recent.'));
    if (q.inactiveCapped) {
      box.appendChild(make(doc, 'p', 'text-muted network-digest-foot', 'Counts may be higher: the server read only part of the nodes that left the node list.'));
    }
    return box;
  }

  function missingObserversSection(doc, m) {
    var box = sectionBox(doc, 'missing-observers', 'Missing observers', 'eye');
    box.appendChild(make(doc, 'p', 'help-text network-digest-section-note', 'Observers that stopped reporting in this window.'));
    var list = Array.isArray(m.observers) ? m.observers : [];
    if (!list.length) {
      box.appendChild(make(doc, 'p', 'text-muted network-digest-empty', 'No observer went missing in this window.'));
    } else {
      var ul = make(doc, 'ul', 'network-digest-list');
      list.forEach(function (o) {
        var li = make(doc, 'li');
        // The node page: the digest's id is the normalised (lower-case)
        // key, which /api/observers/{id} does not match for an observer
        // stored upper-case; every scoped observer is a node.
        li.appendChild(nodeLink(doc, 'network-digest-name', o.name, o.id));
        li.appendChild(make(doc, 'span', 'network-digest-meta', 'offline since ' + ago(o.missingSince)));
        ul.appendChild(li);
      });
      box.appendChild(ul);
      if ((Number(m.count) || 0) > list.length) {
        box.appendChild(make(doc, 'p', 'text-muted network-digest-foot', 'Showing ' + list.length + ' of ' + m.count + '.'));
      }
    }
    var before = Number(m.missingBefore) || 0;
    if (before > 0) {
      var p = make(doc, 'p', 'text-muted network-digest-foot',
        (before === 1 ? '1 more observer was' : before + ' more observers were') + ' already missing before this window.');
      var gap = typeof m.gapList === 'string' && m.gapList.indexOf('#/') === 0 ? m.gapList : '';
      if (gap) {
        p.appendChild(make(doc, 'span', '', ' '));
        var a = make(doc, 'a', 'network-digest-gap-link', 'Areas with no observer →');
        a.href = gap;
        p.appendChild(a);
      }
      box.appendChild(p);
    }
    return box;
  }

  function busiestSection(doc, b) {
    // #1782: ranked by packets another repeater passed on, the list the
    // Areas (DAGI) card, Home and the kiosk show.
    var box = sectionBox(doc, 'busiest', 'Repeaters by packets passed on (24 h)', 'broadcast');
    box.appendChild(make(doc, 'p', 'help-text network-digest-section-note',
      'The last 24 hours, whatever window is picked above. Only packets another repeater carried on count. Only routes that reached an observer are seen.'));
    var list = Array.isArray(b.repeaters) ? b.repeaters : [];
    if (!list.length) {
      box.appendChild(make(doc, 'p', 'text-muted network-digest-empty', b.pending === true ? 'Still counting: this list fills once the server has loaded its data.'
        : 'No repeater had a packet passed on by another repeater here in the last 24 h.'));
    } else {
      var ol = make(doc, 'ol', 'network-digest-list network-digest-ranked');
      list.forEach(function (r, i) {
        var li = make(doc, 'li');
        var rank = make(doc, 'span', 'network-digest-rank', (i + 1) + '.');
        rank.setAttribute('aria-hidden', 'true');
        li.appendChild(rank);
        li.appendChild(nodeLink(doc, 'network-digest-name', r.name, r.publicKey));
        li.appendChild(make(doc, 'span', 'network-digest-count', (Number(r.passedOn) || 0) + ' passed on'));
        ol.appendChild(li);
      });
      box.appendChild(ol);
    }
    if (b.partialWindow) {
      box.appendChild(make(doc, 'p', 'text-muted network-digest-foot', 'The server holds less than 24 h of traffic: the counts cover what it holds.'));
    }
    return box;
  }

  /** The answer's regional sections as one new element (each section only
   *  when the answer has it). Every text is set with textContent. */
  function buildSections(doc, data) {
    var wrap = make(doc, 'div', 'network-digest-section-list');
    if (data.goneQuiet) wrap.appendChild(goneQuietSection(doc, data.goneQuiet));
    if (data.missingObservers) wrap.appendChild(missingObserversSection(doc, data.missingObservers));
    if (data.busiestRepeaters) wrap.appendChild(busiestSection(doc, data.busiestRepeaters));
    return wrap;
  }

  function renderScope(data) {
    var el = document.getElementById('network-digest-scope');
    if (!el) return;
    el.textContent = '';
    var sc = data.scope;
    if (!sc) return;
    var title = PARAM_TITLES[sc.param] || '';
    el.appendChild(make(document, 'div', 'network-digest-scope-name', (title ? title + ': ' : '') + (sc.name || sc.code || '')));
    var n = Number(data.unpositioned) || 0;
    if (n > 0) {
      el.appendChild(make(document, 'div', 'text-muted network-digest-scope-note',
        (n === 1 ? '1 node has' : n + ' nodes have') + ' no position, so no area includes ' + (n === 1 ? 'it' : 'them') + '.'));
    }
  }

  function renderSections(data) {
    var el = document.getElementById('network-digest-sections');
    if (!el) return;
    el.textContent = '';
    if (!data.goneQuiet && !data.missingObservers && !data.busiestRepeaters) return;
    var box = buildSections(document, data);
    if (origin_ !== DEFAULT_ORIGIN) {
      el.appendChild(make(document, 'p', 'help-text network-digest-origin-note',
        'Domestic/Foreign applies to the counts above only: the sections below cover every node.'));
    }
    el.appendChild(box);
  }

  function render(data) {
    var statusEl = document.getElementById('network-digest-status');
    var contentEl = document.getElementById('network-digest-content');
    if (!contentEl) return;
    updateCopyLink(data.scope ? { param: data.scope.param, code: data.scope.code } : null);

    if (statusEl) {
      var statusText = 'Since ' + data.since + (typeof timeAgo === 'function' ? ' (' + timeAgo(data.since) + ')' : '');
      if (data.newNodesCapped || data.changesCapped) {
        statusText += ' -- some counts marked "+" may be higher than shown';
      }
      statusEl.textContent = statusText;
    }
    var tiles =
      tile(phIcon('rocket'), data.newNodes, 'New Nodes', '#/tools/new-nodes', data.newNodesCapped) +
      tile(phIcon('shuffle'), data.roleChanges, 'Role Changes', '#/tools/node-changes', data.changesCapped) +
      tile(phIcon('tag'), data.nameChanges, 'Name Changes', '#/tools/node-changes', data.changesCapped) +
      tile(phIcon('map-pin'), data.positionMoves, 'Position Moves', '#/tools/node-changes', data.changesCapped) +
      tile(phIcon('arrow-clockwise'), data.resurrections, 'Returned', '#/tools/node-changes', data.changesCapped);

    var areaBreakdownHtml = '';
    var areas = data.areaBreakdown || [];
    lastAreaBreakdown = areas;
    if (areas.length > 0) {
      areaBreakdownHtml =
        '<div class="analytics-card" style="margin-top:16px">' +
          '<h3 style="margin:0 0 8px">' + phIcon('map-trifold') + ' Area Breakdown</h3>' +
          '<p class="help-text" style="margin:0 0 8px;font-size:12px">Click an area to see which nodes.</p>' +
          '<div id="network-digest-area-breakdown-list">' + areaBreakdownInnerHtml(areas) + '</div>' +
        '</div>';
    }

    var allZero = !data.newNodes && !data.roleChanges && !data.nameChanges && !data.positionMoves && !data.resurrections;
    if (allZero) {
      contentEl.innerHTML = '<p class="text-muted" style="padding:20px 0">Nothing to report in this window.</p>';
    } else {
      contentEl.innerHTML =
        '<div class="stats-grid">' + tiles + '</div>' +
        areaBreakdownHtml;
    }
    renderScope(data);
    renderSections(data);
  }

  window.NetworkDigestTool = { init: init, destroy: destroy, parseState: parseState, stateHash: stateHash, buildSections: buildSections, copyNote: copyNote };
  if (typeof registerPage === 'function') registerPage('network-digest-tool', { init: init, destroy: destroy });
})();
