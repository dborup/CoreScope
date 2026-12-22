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
 * Growth tab's Download timelapse. */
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

  /** shortURL: the #772 short link, an 8-character key prefix the server
   *  resolves when it is unambiguous (the node page's "Copy short URL" and,
   *  #1303 M4, the My Mesh card's). */
  function shortURL(loc, pk) {
    return String((loc && loc.origin) || '') + '/#/nodes/' + String(pk == null ? '' : pk).slice(0, 8);
  }

  global.NodeShare = { offered: offered, carded: carded, viewerOn: viewerOn, url: url, copyURL: copyURL, shortURL: shortURL };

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
  // default (the whole network, week, foreign off).

  /** timelapseURL: the GIF of scope ('all' or '' for the whole network,
   *  region:<code>, area:<code>), step ('month', else week) and foreign
   *  (true: foreign nodes too, the whole network only: a scope's nodes are
   *  inside a Danish area, never foreign, and the server reads foreign=1
   *  with a scope as off), or '' while the server does not offer it. */
  function timelapseURL(loc, scope, step, foreign, cfg) {
    if (!growthOffered(cfg)) return '';
    var sc = String(scope == null ? '' : scope);
    var q = [];
    var scoped = GROWTH_SCOPE.test(sc);
    if (scoped) q.push('scope=' + encodeURIComponent(sc));
    q.push('step=' + (step === 'month' ? 'month' : 'week'));
    if (foreign === true && !scoped) q.push('foreign=1');
    return String((loc && loc.origin) || '') + '/api/analytics/growth/timelapse.gif?' + q.join('&');
  }

  /** timelapseLink: read at call time, as copyURL. */
  function timelapseLink(scope, step, foreign) {
    return timelapseURL(global.location, scope, step, foreign, global.MC_SHARE_CFG);
  }

  global.GrowthShare = { offered: growthOffered, url: growthURL, copyURL: growthCopyURL,
    timelapseURL: timelapseURL, timelapseLink: timelapseLink };
})(typeof window !== 'undefined' ? window : this);
