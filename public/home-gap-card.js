/* === CoreScope — home-gap-card.js (Home › recruiting card, #1034 M3) === */
'use strict';

/*
 * "We are missing observers in N kommuner": the kommuner with no observer
 * (the server's one gap definition, #1117), the top 3 by active repeaters
 * (an observer there hears the most traffic, #1034 M0 §4 M3; a kommune
 * with 0 active repeaters is counted but never listed), a line on
 * the kommuner with no repeater, a link to the Gaps view in Analytics ›
 * Areas (DAGI) (#1034 M2) and the recruiting links from dagi.gapLinks.
 *
 * Shown only when DAGI is on and at least one gap link is configured (and
 * passes M2's URL check). Otherwise the card stays hidden and the
 * comparison is never requested. Both come from /api/config/client
 * (MC_DAGI, MC_DAGI_GAP_LINKS, read once MeshConfigReady settles), so Home
 * never fetches the 29 KB /api/config/dagi before the postnummer field of
 * Find your area is touched (#1039 M1). With both it makes ONE request to the
 * comparison endpoint M2 reads (GET /api/analytics/dagi-areas?layer=kommune)
 * through api() with the client TTL (CLIENT_TTL.analyticsDagiAreas), so a
 * Home re-render or a return within the TTL sends nothing.
 *
 * Everything about gaps comes from M2's helpers
 * (AnalyticsDagiAreas.gapHelpers): the gap test, the sort, the link check
 * and the view's URL. Every text is set with textContent and every href is
 * one gapLinkList checked, so names and config cannot inject markup.
 *
 * Customizer (AGENTS.md rule 8): the card's on/off setting belongs in the
 * customizer's Home section later; the layer (kommune) and the top 3 are
 * fixed for now.
 */
(function () {
  var LAYER = 'kommune';
  var TOP = 3;
  var CMP_PATH = '/analytics/dagi-areas?layer=' + LAYER;
  var DEFAULT_TTL = 300000;

  var _token = 0; // the latest mount; an older answer is dropped

  /** DAGI on/off and the gap links from /api/config/client (roles.js sets
   *  MC_DAGI and MC_DAGI_GAP_LINKS), and the real Danish name order. */
  function clientDagi() {
    return {
      enabled: function () {
        return Promise.resolve(window.MeshConfigReady).then(function () { return window.MC_DAGI === true; });
      },
      gapLinks: function () { return window.MC_DAGI_GAP_LINKS || { observerGuideUrl: '', hardwareUrl: '' }; },
      compareNames: window.DagiFilter && window.DagiFilter.compareNames,
    };
  }

  function helpers() {
    return (window.AnalyticsDagiAreas && window.AnalyticsDagiAreas.gapHelpers) || null;
  }

  /** The card's numbers from the comparison rows: the observer gaps (count
   *  and the top 3 by active repeaters, ties in Danish name order; one with
   *  0 active repeaters counts but is not listed, since an observer there
   *  would hear nothing yet) and the repeater gaps (count). */
  function select(rows, compareNames) {
    var H = helpers();
    rows = Array.isArray(rows) ? rows : [];
    var obs = rows.filter(function (r) { return H.inGap(r, 'observer'); });
    var rep = rows.filter(function (r) { return H.inGap(r, 'repeater'); });
    var active = obs.filter(function (r) { return Number(r && r.activeRepeaters) > 0; });
    var order = H.sortOrder(active, 'activeRepeaters', compareNames);
    return {
      observer: { count: obs.length, top: order.slice(0, TOP).map(function (i) { return active[i]; }) },
      repeater: { count: rep.length },
    };
  }

  function make(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /** A link; one off this site opens in a new tab. `href` is a view hash
   *  or a link gapLinkList checked (an absolute http(s) URL or a site path). */
  function link(doc, cls, text, href) {
    var a = make(doc, 'a', cls, text);
    a.href = href;
    if (href.charAt(0) !== '#' && href.charAt(0) !== '/') {
      a.target = '_blank';
      a.rel = 'noopener';
    }
    return a;
  }

  function areas(n) { return helpers().plural(n, LAYER, helpers().LAYER_MANY[LAYER]); }

  /** The card's content for select()'s `s` and the checked links. */
  function build(doc, s, links) {
    var H = helpers();
    var frag = doc.createDocumentFragment();
    var obs = s.observer.count > 0;
    var lead = obs ? 'observer' : 'repeater';
    frag.appendChild(make(doc, 'h2', 'home-gap-title',
      'We are missing ' + (obs ? 'observers' : 'repeaters') + ' in ' + areas(s[lead].count)));
    if (obs && s.observer.top.length) {
      frag.appendChild(make(doc, 'p', 'home-gap-lead text-muted', 'Kommuner with the most active repeaters and no observer:'));
      var ol = make(doc, 'ol', 'home-gap-list');
      s.observer.top.forEach(function (r) {
        ol.appendChild(make(doc, 'li', 'home-gap-item',
          String(r && r.name != null ? r.name : '') + ' · ' + H.plural(Number(r && r.activeRepeaters) || 0, 'active repeater', 'active repeaters')));
      });
      frag.appendChild(ol);
    }
    if (obs && s.repeater.count > 0) {
      var p = make(doc, 'p', 'home-gap-repeaters', areas(s.repeater.count) + ' ' + (s.repeater.count === 1 ? 'has' : 'have') + ' no repeater. ');
      p.appendChild(link(doc, 'home-gap-view', 'See them', H.gapViewHash(LAYER, 'repeater')));
      frag.appendChild(p);
    }
    var row = make(doc, 'div', 'home-gap-links');
    row.appendChild(link(doc, 'home-gap-view btn', 'See all gaps', H.gapViewHash(LAYER, lead)));
    links.forEach(function (l) { row.appendChild(link(doc, 'home-gap-recruit btn', l[0], l[1])); });
    frag.appendChild(row);
    return frag;
  }

  function clear(el) {
    el.hidden = true;
    el.textContent = '';
  }

  /** Fill `el` (hidden until then) once the gaps are known. deps (tests):
   *  doc, dagi ({ enabled, gapLinks, compareNames }; default clientDagi),
   *  api, ttl. Resolves when done; a later mount or stop() drops this one's
   *  answer. */
  function mount(el, deps) {
    deps = deps || {};
    var my = ++_token;
    var doc = deps.doc || document;
    var dagi = deps.dagi || (window.DagiFilter ? clientDagi() : null);
    /* global api, CLIENT_TTL */
    var get = deps.api || (typeof api === 'function' ? api : null);
    var ttl = deps.ttl || (typeof CLIENT_TTL !== 'undefined' && CLIENT_TTL.analyticsDagiAreas) || DEFAULT_TTL;
    clear(el);
    var H = helpers();
    if (!el || !dagi || !get || !H) return Promise.resolve();
    return dagi.enabled().then(function (on) {
      if (my !== _token || !on) return null;
      var links = H.gapLinkList(dagi.gapLinks());
      if (!links.length) return null;
      return get(CMP_PATH, { ttl: ttl }).then(function (resp) {
        if (my !== _token) return;
        var s = select(resp && resp.rows, dagi.compareNames);
        if (!s.observer.count && !s.repeater.count) return;
        el.appendChild(build(doc, s, links));
        el.hidden = false;
      });
    }).catch(function () {
      if (my === _token) clear(el);
    });
  }

  /** Leaving Home: an answer still on its way is dropped. */
  function stop() { _token++; }

  window.HomeGapCard = {
    mount: mount,
    stop: stop,
    _test: { select: select },
  };
})();
