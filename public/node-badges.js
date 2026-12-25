/* === CoreScope — node-badges.js (repeater badges, #1780 M1) ===
 *
 * Small, measured facts about what a repeater means for the mesh around
 * it, from ONE GET /api/analytics/node-badges answer (cmd/server/
 * node_badges.go), fetched once per page load and shared by the node page,
 * its side pane and My Mesh. Nothing is asked per node.
 *
 * Kinds, in the server's order: links (carried the most traffic between
 * two regioner or landsdele), hub (highest bridge score in its kommune),
 * busiest (relayed the most in its kommune), depends (others have their
 * only known link through it). Wording (#1780): "busiest", never "best";
 * "known link"; depends is a responsibility, not a prize, so it is drawn
 * like the others, neither green nor red.
 *
 * Every text goes in through textContent and every href is built from the
 * area's layer param and code (encodeURIComponent), so names from the
 * network cannot inject markup. Each badge's explanation is visible text
 * (node page) or opens with a tap (My Mesh's one line is a <details>);
 * never only a title. A badge links to the Areas (DAGI) tab for its area
 * with the tab's own deep link (#/analytics?tab=dagi-areas&<param>=<code>).
 *
 * The pure functions (index, label, sentence, href, compact) are exported
 * for test-node-badges.js, which runs this file in vm.createContext.
 */
'use strict';

(function (root) {
  var API = '/api/analytics/node-badges';
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = { links: 'ph-link', hub: 'ph-share-network', busiest: 'ph-pulse', depends: 'ph-path' };
  // My Mesh's line shows this many badges, then "+N".
  var LINE_MAX = 2;

  function num(n) {
    var v = Number(n) || 0;
    return typeof v.toLocaleString === 'function' ? v.toLocaleString('en-US') : String(v);
  }
  function pct(share) { return Math.round((Number(share) || 0) * 100) + '%'; }
  function nameOf(a) { return a && a.name ? String(a.name) : ''; }

  /** The answer as a Map(lower-case pubkey -> badges); empty for anything
   *  that is not the answer. */
  function index(resp) {
    var out = new Map();
    var nodes = resp && Array.isArray(resp.nodes) ? resp.nodes : [];
    nodes.forEach(function (e) {
      if (e && typeof e.pubkey === 'string' && Array.isArray(e.badges) && e.badges.length) {
        out.set(e.pubkey.toLowerCase(), e.badges.filter(function (b) { return b && ICONS[b.kind]; }));
      }
    });
    return out;
  }

  /** The badge's short label. */
  function label(b) {
    switch (b && b.kind) {
      case 'links': return 'Links ' + nameOf(b.area) + ' and ' + nameOf(b.other);
      case 'hub': return 'Main hub in ' + nameOf(b.area);
      case 'busiest': return 'Busiest in ' + nameOf(b.area);
      case 'depends': {
        var n = Number(b.cutOff) || 0;
        return n + (n === 1 ? ' repeater depends' : ' repeaters depend') + ' on it';
      }
    }
    return '';
  }

  /** The badge's explanation: one plain sentence with the number behind
   *  it (two for links on several pairs and for depends). */
  function sentence(b) {
    switch (b && b.kind) {
      case 'links': {
        var s = 'Carries ' + pct(b.share) + ' of the traffic heard between ' + nameOf(b.area) + ' and ' + nameOf(b.other) +
          ' (' + num(b.packets) + ' packets crossed).';
        var also = Array.isArray(b.also) ? b.also : [];
        if (also.length) {
          s += ' Also the busiest between ' + also.map(function (p) {
            return nameOf(p.area) + ' and ' + nameOf(p.other) + ' (' + pct(p.share) + ')';
          }).join(', ') + '.';
        }
        return s;
      }
      case 'hub':
        return 'More of the mesh’s shortest routes go through this repeater than through any other in ' + nameOf(b.area) +
          ' (bridge score ' + (Number(b.score) || 0).toFixed(2) + ').';
      case 'busiest':
        return 'Relayed ' + num(b.relayed) + ' packets in the last 24 hours. No other repeater shown in ' + nameOf(b.area) +
          ' has been clearly busier.';
      case 'depends': {
        var n = Number(b.cutOff) || 0;
        return n + ' repeater' + (n === 1 ? ' has its' : 's have their') + ' only known link to the rest of the mesh through this one. A second path would help.';
      }
    }
    return '';
  }

  /** The Areas (DAGI) tab for the badge's area; '' without one. */
  function href(b) {
    var a = b && b.area;
    if (!a || !a.param || !a.code) return '';
    return '#/analytics?tab=dagi-areas&' + encodeURIComponent(a.param) + '=' + encodeURIComponent(a.code);
  }

  /** My Mesh's one line: the first LINE_MAX badges and how many more. */
  function compact(badges, max) {
    var list = Array.isArray(badges) ? badges : [];
    var m = max == null ? LINE_MAX : max;
    return { shown: list.slice(0, m), more: Math.max(0, list.length - m) };
  }

  /* ── DOM ─────────────────────────────────────────────────────────── */

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function icon(doc, kind) {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + ICONS[kind]);
    svg.appendChild(use);
    return svg;
  }
  /** The pill: icon and label, a link to the Areas tab when it has one. */
  function pill(doc, b, asLink) {
    var h = asLink ? href(b) : '';
    var p = el(doc, h ? 'a' : 'span', 'node-badge node-badge-' + b.kind);
    if (h) {
      p.setAttribute('href', h);
      p.setAttribute('data-testid', 'node-badge-link');
    }
    p.setAttribute('data-kind', b.kind);
    p.appendChild(icon(doc, b.kind));
    p.appendChild(el(doc, 'span', 'node-badge-label', label(b)));
    return p;
  }

  /** The node page's block: each badge as its pill (a link) and its
   *  sentence below; null without badges. */
  function listEl(doc, badges) {
    if (!badges || !badges.length) return null;
    var ul = el(doc, 'ul', 'node-badges');
    ul.setAttribute('aria-label', 'Badges');
    badges.forEach(function (b) {
      var li = el(doc, 'li', 'node-badges-item');
      li.appendChild(pill(doc, b, true));
      li.appendChild(el(doc, 'div', 'node-badge-why', sentence(b)));
      ul.appendChild(li);
    });
    return ul;
  }

  /** My Mesh's one line: a <details> whose summary shows the first
   *  LINE_MAX labels and "+N", and whose body is the node page's list. */
  function lineEl(doc, badges) {
    if (!badges || !badges.length) return null;
    var d = el(doc, 'details', 'node-badges-line');
    var s = el(doc, 'summary', 'node-badges-summary');
    var c = compact(badges);
    c.shown.forEach(function (b) { s.appendChild(pill(doc, b, false)); });
    if (c.more) s.appendChild(el(doc, 'span', 'node-badge-more', '+' + c.more));
    d.appendChild(s);
    d.appendChild(listEl(doc, badges));
    return d;
  }

  /* ── the one request ─────────────────────────────────────────────── */

  var pending = null;
  var loaded = null; // Map once the answer is in (empty after a failure or 404)

  /** The badges Map; the request goes out once per page load. A failure
   *  or a 404 (DAGI or badges off) is an empty Map: no badge. */
  function load() {
    if (loaded) return Promise.resolve(loaded);
    if (!pending) {
      var get = typeof root.fetch === 'function' ? root.fetch(API, { credentials: 'same-origin' }) : Promise.reject(new Error('no fetch'));
      pending = get.then(function (r) { return r && r.ok ? r.json() : null; })
        .catch(function () { return null; })
        .then(function (resp) { loaded = index(resp); pending = null; return loaded; });
    }
    return pending;
  }

  /** The badges of pubkey once loaded, synchronously; null before. */
  function peek(pubkey) {
    if (!loaded || !pubkey) return null;
    return loaded.get(String(pubkey).toLowerCase()) || [];
  }

  /** Fills slot (an element with the hidden attribute) with pubkey's
   *  badges: at once when the answer is in, else when it lands, if slot
   *  is still in the page then. kind 'line' draws My Mesh's line. */
  function fill(slot, pubkey, kind) {
    if (!slot) return;
    // A card not in the page yet (My Mesh builds it off the document) is
    // drawn at once; an answer that lands later only if the slot is still
    // in the page.
    var draw = function (badges, late) {
      if ((late && !slot.isConnected) || !badges || !badges.length) return;
      var doc = slot.ownerDocument;
      var node = kind === 'line' ? lineEl(doc, badges) : listEl(doc, badges);
      slot.replaceChildren(node);
      slot.hidden = false;
    };
    var now = peek(pubkey);
    if (now) { draw(now); return; }
    load().then(function () { draw(peek(pubkey), true); });
  }

  /** Tests: forget the answer. */
  function reset() { pending = null; loaded = null; }

  root.NodeBadges = {
    API: API, LINE_MAX: LINE_MAX,
    index: index, label: label, sentence: sentence, href: href, compact: compact,
    listEl: listEl, lineEl: lineEl, load: load, peek: peek, fill: fill, reset: reset
  };
})(typeof window !== 'undefined' ? window : this);
