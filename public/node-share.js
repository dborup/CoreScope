/* === CoreScope — node-share.js ===
 * Node share links (#811 M4). Copy URL on the node page and in the side
 * pane hands out /p?node=<pk>, which previews as a node card in a chat,
 * only when the server publishes share.nodes in /api/config/client
 * (share.nodes.enabled), the node's role is one of the server's card roles,
 * the key is a full 64-hex key (the only form /p?node= accepts), and the
 * viewer has not turned "Copy link shares a preview" off in the customizer
 * (terrain.shareLinks, the #727 M4 switch, which covers both card types).
 * Otherwise it is the plain #/nodes/<pk> link, as before.
 *
 * Copy short URL (#772; the node page and the My Mesh card) follows the
 * same rule since #1770: /p?node=<8-character prefix>, which the server
 * resolves to the one node with that prefix and previews as its card, when
 * Copy URL would hand out /p?node= for the node's role; otherwise the plain
 * #/nodes/<prefix> link of before. The /p link is one character shorter,
 * and short enough for a mesh message.
 *
 * Packet share links (#812 M4), window.PacketShare, follow the same rules
 * with the same switch: Copy link on the packet page, the standalone
 * #/packet/<id> page and View Path hands out /p?packet=<hash> (View Path:
 * &viewPath=1) only when the server publishes share.packets
 * (share.packets.enabled), the hash is exactly 16 hex characters (the only
 * form /p?packet= accepts), no observation is selected (/p cannot carry
 * ?obs=) and the viewer's switch is on. Otherwise it is the plain link of
 * before.
 *
 * Area share links (#1030 M3), window.AreaShare, follow the same rules with
 * the same switch: the DAGI control's Share button hands out
 * /p?kommune=, /p?landsdel=, /p?dkregion= or (#1030 M4) /p?postnr= only
 * when the server publishes share.areas (share.areas.enabled), the key is
 * one /p previews, the code is 1-8 digits (the only form
 * /p accepts) and the viewer's switch is on. Otherwise it is the plain
 * #/map?<param>=<code> link, the map being where /p hands off to too.
 *
 * Growth share links (#1038 M4), window.GrowthShare, follow the same rules
 * with the same switch: the Analytics Growth tab's Share button hands out
 * /p?growth=<YYYY-MM> (a card of that month) only when the server publishes
 * share.growth (share.growth.enabled) and the viewer's switch is on.
 * Otherwise it is the plain #/analytics?tab=growth link. Its timelapse GIF
 * (#1038 M6) is GrowthShare.timelapseLink: the time machine's and the
 * Growth tab's Download timelapse, which since #1460 follow the node types,
 * the range, the step and the foreign toggle chosen on the page.
 *
 * Network Digest share links (#1781), window.DigestShare, follow the same
 * rules with the same switch: Copy link on Tools > Network Digest hands
 * out /p?digest=<scope> (dk, kommune:, landsdel: or region:) only when the
 * server publishes share.digest (share.digest.enabled) and the viewer's
 * switch is on. Otherwise it is the page's own link,
 * #/tools/network-digest?areaMode=link[&<param>=<code>]. */
(function (global) {
  'use strict';

  var FULL_KEY = /^[0-9a-fA-F]{64}$/;

  /** offered: the server serves /p?node= (share.nodes is true). */
  function offered(cfg) {
    return !!(cfg && cfg.nodes === true);
  }

  /** carded: role is one of the server's card roles (share.roles). */
  function carded(cfg, role) {
    return offered(cfg) && Array.isArray(cfg.roles) && typeof role === 'string' && role !== '' && cfg.roles.indexOf(role) >= 0;
  }

  /** viewerOn: the customizer's switch. The rule (on unless stored false)
   *  is TerrainProfile.themeDefaults', the one the Path profile's Copy link
   *  reads; without that module there is no preview link (fail closed). */
  function viewerOn(siteConfig) {
    var tp = global.TerrainProfile;
    if (!tp || typeof tp.themeDefaults !== 'function') return false;
    return tp.themeDefaults((siteConfig && siteConfig.terrain) || null).shareLinks === true;
  }

  function url(loc, pk, role, cfg, viewer) {
    var key = String(pk == null ? '' : pk);
    var origin = String((loc && loc.origin) || '');
    if (viewer === true && FULL_KEY.test(key) && carded(cfg, role)) {
      return origin + '/p?node=' + key.toLowerCase();
    }
    return origin + '/#/nodes/' + encodeURIComponent(key);
  }

  /** copyURL: the link for node n, read at copy time so a late config or
   *  a customizer change needs no re-render. */
  function copyURL(n) {
    return url(global.location, n && n.public_key, n && n.role, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  var SHORT_LEN = 8;
  var SHORT_KEY = /^[0-9a-fA-F]{8}/;

  /** shortURL: the #772 short link, an 8-character key prefix the server
   *  resolves when it is unambiguous (the node page's "Copy short URL" and,
   *  #1303 M4, the My Mesh card's). #1770: /p?node=<prefix> under url()'s
   *  rule (the viewer's switch, a role with a card, share.nodes), so a chat
   *  shows the node's card; else #/nodes/<prefix>. */
  function shortURL(loc, pk, role, cfg, viewer) {
    var key = String(pk == null ? '' : pk);
    var origin = String((loc && loc.origin) || '');
    if (viewer === true && SHORT_KEY.test(key) && carded(cfg, role)) {
      return origin + '/p?node=' + key.slice(0, SHORT_LEN).toLowerCase();
    }
    return origin + '/#/nodes/' + key.slice(0, SHORT_LEN);
  }

  /** shortCopyURL: the short link for a node's key and role, read at copy
   *  time as copyURL. A missing role (a My Mesh card without one) is the
   *  plain link. */
  function shortCopyURL(pk, role) {
    return shortURL(global.location, pk, role, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  global.NodeShare = { offered: offered, carded: carded, viewerOn: viewerOn, url: url, copyURL: copyURL,
    shortURL: shortURL, shortCopyURL: shortCopyURL };

  var FULL_HASH = /^[0-9a-fA-F]{16}$/;

  /** packetsOffered: the server serves /p?packet= (share.packets is true). */
  function packetsOffered(cfg) {
    return !!(cfg && cfg.packets === true);
  }

  /** packetURL: the link for a packet. opts: viewPath (the View Path
   *  modal's link), obs (the selected observation id, kept only by the
   *  plain link) and id (the plain link's target when there is no hash).
   *  The plain links are the ones packets.js and packet-path-map.js built
   *  before #812 M4. */
  function packetURL(loc, hash, opts, cfg, viewer) {
    var o = opts || {};
    var h = String(hash == null ? '' : hash);
    var origin = String((loc && loc.origin) || '');
    var obs = o.obs == null ? '' : String(o.obs);
    if (viewer === true && obs === '' && FULL_HASH.test(h) && packetsOffered(cfg)) {
      return origin + '/p?packet=' + h.toLowerCase() + (o.viewPath ? '&viewPath=1' : '');
    }
    if (o.viewPath) return origin + '/#/packets/' + encodeURIComponent(h) + '?viewPath=1';
    return origin + '/#/packets/' + (h || String(o.id == null ? '' : o.id)) + (obs ? '?obs=' + obs : '');
  }

  /** packetCopyURL: read at copy time, as copyURL. */
  function packetCopyURL(hash, opts) {
    return packetURL(global.location, hash, opts, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  global.PacketShare = { offered: packetsOffered, url: packetURL, copyURL: packetCopyURL };

  // The /p area keys the server previews (area_share.go; dagi-filter.js PARAMS).
  var AREA_PREVIEWED = ['kommune', 'landsdel', 'dkregion', 'postnr'];
  var AREA_CODE = /^[0-9]{1,8}$/;

  /** areasOffered: the server serves /p area links (share.areas is true). */
  function areasOffered(cfg) {
    return !!(cfg && cfg.areas === true);
  }

  /** areaPreviewed: /p previews this DAGI param (every one since #1030 M4). */
  function areaPreviewed(param) {
    return typeof param === 'string' && AREA_PREVIEWED.indexOf(param) >= 0;
  }

  /** areaURL: the link for the DAGI selection {param, code}. */
  function areaURL(loc, param, code, cfg, viewer) {
    var p = String(param == null ? '' : param);
    var c = String(code == null ? '' : code);
    var origin = String((loc && loc.origin) || '');
    if (viewer === true && areaPreviewed(p) && AREA_CODE.test(c) && areasOffered(cfg)) {
      return origin + '/p?' + p + '=' + c;
    }
    return origin + '/#/map?' + encodeURIComponent(p) + '=' + encodeURIComponent(c);
  }

  /** areaCopyURL: read at click time, as copyURL. */
  function areaCopyURL(sel) {
    return areaURL(global.location, sel && sel.param, sel && sel.code, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  global.AreaShare = { offered: areasOffered, previewed: areaPreviewed, url: areaURL, copyURL: areaCopyURL };

  // Growth share links (#1038 M4): the month (YYYY-MM) and the optional
  // scope /p?growth= accepts (growth_card.go); the scope is the growth
  // endpoint's (analytics-growth.js SCOPE_RE).
  var GROWTH_MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
  var GROWTH_SCOPE = /^(region|area):[0-9]{1,8}$/;

  /** growthOffered: the server serves /p?growth= (share.growth is true). */
  function growthOffered(cfg) {
    return !!(cfg && cfg.growth === true);
  }

  /** growthURL: the link for the Growth tab's month and scope ('all' or ''
   *  for the whole network). Otherwise the plain #/analytics?tab=growth
   *  link, where /p?growth= hands off to too. */
  function growthURL(loc, month, scope, cfg, viewer) {
    var m = String(month == null ? '' : month);
    var sc = scope == null || scope === 'all' ? '' : String(scope);
    var origin = String((loc && loc.origin) || '');
    var scoped = GROWTH_SCOPE.test(sc);
    if (viewer === true && GROWTH_MONTH.test(m) && (sc === '' || scoped) && growthOffered(cfg)) {
      return origin + '/p?growth=' + m + (scoped ? '&scope=' + encodeURIComponent(sc) : '');
    }
    return origin + '/#/analytics?tab=growth' + (scoped ? '&scope=' + encodeURIComponent(sc) : '');
  }

  /** growthCopyURL: read at click time, as copyURL. */
  function growthCopyURL(month, scope) {
    return growthURL(global.location, month, scope, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  // The timelapse GIF (#1038 M6): GET /api/analytics/growth/timelapse.gif
  // (cmd/server/growth_timelapse.go), served while share.growth is on. A
  // download, not a preview link, so the viewer's preview switch does not
  // apply. A value the server would not take is left out, the server's
  // default (the whole network, week, every node type, the whole history,
  // foreign off). #1460: the one builder of both buttons (the Growth tab's
  // and the map time machine's), so the link, its tooltip and the reason
  // it is off are the same in both places.
  var TL_NODE_ROLES = ['repeater', 'companion', 'room', 'sensor'];
  var TL_ROLE_WORD = { repeater: 'repeaters', companion: 'companions', room: 'rooms', sensor: 'sensors' };
  var TL_STEP_WORDS = { day: 'day by day', week: 'week by week', month: 'month by month' };
  var TL_RANGE_WORDS = { '30d': 'the last 30 days', '90d': 'the last 90 days', '1y': 'the last year' };
  // The server keeps the newest 104 frames (timelapse.MaxFrames): by day,
  // a year or the whole history is the last 104 days.
  var TL_MAX_FRAMES = 104;
  var TL_NO_TYPE = 'Choose a node type: observers are not in the GIF.';
  // Shown under the button before the download (PR #1466 review F3).
  var TL_LAST_DAYS = 'GIF: the last ' + TL_MAX_FRAMES + ' days';

  /** timelapsePick: a selection as the server reads it. sel is
   *  {scope ('all' or '', region:<code>, area:<code>), step ('day',
   *  'week', 'month'; else week), range ('30d', '90d', '1y'; else all),
   *  roles (the roles chosen on the page, observers allowed; absent: every
   *  type), foreign (true: foreign nodes too, the whole network only: a
   *  scope's nodes are inside a Danish area, never foreign)}. roles comes
   *  back as the node types chosen, in the server's order; none is true
   *  when roles was given but names no node type (only observers). */
  function timelapsePick(sel) {
    sel = sel || {};
    var sc = String(sel.scope == null ? '' : sel.scope);
    var scoped = GROWTH_SCOPE.test(sc);
    var asked = Array.isArray(sel.roles) ? sel.roles : null;
    var roles = asked ? TL_NODE_ROLES.filter(function (r) { return asked.indexOf(r) >= 0; }) : TL_NODE_ROLES.slice();
    return {
      scope: scoped ? sc : '',
      step: TL_STEP_WORDS.hasOwnProperty(sel.step) ? sel.step : 'week',
      range: TL_RANGE_WORDS.hasOwnProperty(sel.range) ? sel.range : 'all',
      roles: roles,
      foreign: sel.foreign === true && !scoped,
      none: !!asked && roles.length === 0,
      observers: !!asked && asked.indexOf('observer') >= 0,
    };
  }

  /** timelapseURL: the GIF of sel (timelapsePick), or '' while the server
   *  does not offer it or sel names no node type. */
  function timelapseURL(loc, sel, cfg) {
    if (!growthOffered(cfg)) return '';
    var p = timelapsePick(sel);
    if (p.none) return '';
    var q = [];
    if (p.scope) q.push('scope=' + encodeURIComponent(p.scope));
    if (p.roles.length < TL_NODE_ROLES.length) q.push('role=' + p.roles.join(','));
    if (p.range !== 'all') q.push('range=' + p.range);
    q.push('step=' + p.step);
    if (p.foreign) q.push('foreign=1');
    return String((loc && loc.origin) || '') + '/api/analytics/growth/timelapse.gif?' + q.join('&');
  }

  /** timelapseTitle: what the GIF of sel shows, for the tooltip: "A GIF of
   *  the repeaters, day by day, the last 90 days". sel.scopeName (text, the
   *  page's own name of the scope) is added when there is a scope. */
  function timelapseTitle(sel) {
    var p = timelapsePick(sel);
    var who = 'the network';
    if (p.roles.length < TL_NODE_ROLES.length) {
      var w = p.roles.map(function (r) { return TL_ROLE_WORD[r]; });
      who = 'the ' + (w.length > 1 ? w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1] : w[0]);
    }
    var parts = ['A GIF of ' + who, TL_STEP_WORDS[p.step]];
    // sel.days (a page that knows the history's length): 104 or fewer fit.
    var fits = Number(sel && sel.days) > 0 && Number(sel.days) <= TL_MAX_FRAMES;
    if (p.step === 'day' && (p.range === 'all' || p.range === '1y') && !fits) parts.push('the last ' + TL_MAX_FRAMES + ' days');
    else if (p.range !== 'all') parts.push(TL_RANGE_WORDS[p.range]);
    if (p.scope && sel.scopeName) parts.push(String(sel.scopeName));
    if (p.foreign) parts.push('foreign nodes included');
    var s = parts.join(', ');
    return p.observers ? s + ' (observers are not in the GIF)' : s;
  }

  /** timelapseLink: the button's state for sel, read at call time as
   *  copyURL: null while the server does not offer the GIF (the button is
   *  hidden); else {href, title, reason, hint}: href '' and a visible reason when
   *  sel names no node type (the button is off). hint is a visible line
   *  for a day GIF of a history (sel.days, in days) longer than the 104
   *  frames the server keeps; else ''. */
  function timelapseLink(sel) {
    var cfg = global.MC_SHARE_CFG;
    if (!growthOffered(cfg)) return null;
    var p = timelapsePick(sel);
    if (p.none) return { href: '', title: TL_NO_TYPE, reason: TL_NO_TYPE, hint: '' };
    var cut = p.step === 'day' && (p.range === 'all' || p.range === '1y') && Number(sel.days) > TL_MAX_FRAMES;
    return { href: timelapseURL(global.location, sel, cfg), title: timelapseTitle(sel), reason: '', hint: cut ? TL_LAST_DAYS : '' };
  }

  /** showTimelapse: puts link (timelapseLink's answer) on the button a (an
   *  <a download>) and its note (an element with an id): hidden when link
   *  is null; off when its href is '' (no href, aria-disabled, still in the
   *  tab order, described by the note, which shows the reason); else the
   *  link, its note showing link.hint and describing the link, or hidden
   *  without a hint. Text and attributes only. */
  function showTimelapse(a, note, link) {
    var off = !!link && !link.href;
    var hint = link && !off ? String(link.hint || '') : '';
    a.hidden = !link;
    if (link && link.href) a.setAttribute('href', link.href);
    else a.removeAttribute('href');
    if (off) {
      a.setAttribute('aria-disabled', 'true');
      a.setAttribute('role', 'link');
      a.setAttribute('aria-describedby', note.getAttribute('id'));
      a.setAttribute('tabindex', '0');
    } else {
      ['aria-disabled', 'role', 'tabindex'].forEach(function (k) { a.removeAttribute(k); });
      if (hint) a.setAttribute('aria-describedby', note.getAttribute('id'));
      else a.removeAttribute('aria-describedby');
    }
    if (link) a.setAttribute('title', link.title);
    else a.removeAttribute('title');
    note.textContent = off ? link.reason : hint;
    note.hidden = !off && !hint;
  }

  global.GrowthShare = { offered: growthOffered, url: growthURL, copyURL: growthCopyURL,
    timelapseURL: timelapseURL, timelapseTitle: timelapseTitle, timelapseLink: timelapseLink, showTimelapse: showTimelapse };

  // Network Digest share links (#1781): the scopes /p?digest= accepts
  // (digest_card.go parseSharedDigest), keyed by the page's DAGI param.
  var DIGEST_LAYERS = { kommune: 'kommune', landsdel: 'landsdel', dkregion: 'region' };

  /** digestOffered: the server serves /p?digest= (share.digest is true). */
  function digestOffered(cfg) {
    return !!(cfg && cfg.digest === true);
  }

  /** digestKey: the /p?digest= value of a Digest scope ({param, code}, or
   *  null for the whole network): dk, kommune:<code>, landsdel:<code> or
   *  region:<code>; '' for a scope no link carries (a postnummer). */
  function digestKey(scope) {
    if (!scope) return 'dk';
    var layer = DIGEST_LAYERS.hasOwnProperty(scope.param) ? DIGEST_LAYERS[scope.param] : '';
    var code = String(scope.code == null ? '' : scope.code);
    return layer && AREA_CODE.test(code) ? layer + ':' + code : '';
  }

  /** digestURL: the link for a Digest scope, '' when none carries it. A
   *  preview link while the server offers it and the viewer's switch is
   *  on; otherwise the page's own link to where /p hands off to, with
   *  areaMode=link, so it never replaces the visitor's saved area either.
   *  Neither carries the window or origin: both open the latest 7 days. */
  function digestURL(loc, scope, cfg, viewer) {
    var key = digestKey(scope);
    if (!key) return '';
    var origin = String((loc && loc.origin) || '');
    if (viewer === true && digestOffered(cfg)) return origin + '/p?digest=' + key;
    return origin + '/#/tools/network-digest?areaMode=link' + (scope ? '&' + scope.param + '=' + scope.code : '');
  }

  /** digestCopyURL: read at click time, as copyURL. */
  function digestCopyURL(scope) {
    return digestURL(global.location, scope, global.MC_SHARE_CFG, viewerOn(global.SITE_CONFIG));
  }

  /** digestPreviewed: Copy link would hand out a preview link now. */
  function digestPreviewed() {
    return digestOffered(global.MC_SHARE_CFG) && viewerOn(global.SITE_CONFIG);
  }

  global.DigestShare = { offered: digestOffered, key: digestKey, url: digestURL, copyURL: digestCopyURL, previewed: digestPreviewed };
})(typeof window !== 'undefined' ? window : this);
