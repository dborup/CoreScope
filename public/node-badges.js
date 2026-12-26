/* === CoreScope — node-badges.js (repeater badges, #1780 M1) ===
 *
 * Small, measured facts about what a repeater means for the mesh around
 * it, from ONE GET /api/analytics/node-badges answer (cmd/server/
 * node_badges.go), shared by the node page, its side pane and My Mesh.
 * Nothing is asked per node.
 *
 * Kinds, in the server's order: links (carried the most traffic between
 * two regioner or landsdele), hub (highest bridge score in its kommune),
 * busiest (most packets passed on by another repeater, in its kommune),
 * depends (others have their only known link through it). Wording (#1780):
 * "busiest", never "best"; "known link"; depends is a responsibility, not a prize, so it is drawn
 * like the others, neither green nor red.
 *
 * The answer (review F3, F6, F7):
 *   - the pages start load() when their route is entered, beside their
 *     own request, so the badges are usually in before the first drawing;
 *   - a good answer is kept KEEP_MS (10 min) and fetched again at the next
 *     drawing after that; a failed one is never kept, and is tried again
 *     at the next drawing, at most once per RETRY_MS (1 min);
 *   - no request when the client config says the badges are off
 *     (MC_NODE_BADGES false: DAGI off or nodeBadges.enabled false).
 *
 * Three drawings: 'list' (the node page on a wide screen: each pill a link
 * to the Areas (DAGI) tab and its sentence below), 'fold' (the node page
 * under 768 px: the pills under the name, the sentences behind one tap)
 * and 'line' (a My Mesh card: one line with two pills and "+N", or one
 * whole pill and "+N" when the second would be cut, the sentences behind
 * one tap). Every text
 * goes in through textContent and every href is built from the area's
 * layer param and code (encodeURIComponent), so names from the network
 * cannot inject markup. The explanation is always visible text or one tap
 * away, never only a title.
 *
 * The pure functions (index, label, sentence, href, compact, period) are
 * exported for test-node-badges.js, which runs this file in
 * vm.createContext.
 */
'use strict';

(function (root) {
  var API = '/api/analytics/node-badges';
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = { links: 'ph-link', hub: 'ph-share-network', busiest: 'ph-pulse', depends: 'ph-path' };
  // My Mesh's line shows this many badges, then "+N"; one whole pill and
  // "+N" when the second would not fit uncut (fitLine).
  var LINE_MAX = 2;
  var KEEP_MS = 10 * 60 * 1000;
  var RETRY_MS = 60 * 1000;

  function num(n) {
    var v = Number(n) || 0;
    return typeof v.toLocaleString === 'function' ? v.toLocaleString('en-US') : String(v);
  }
  function pct(share) { return Math.round((Number(share) || 0) * 100) + '%'; }
  function nameOf(a) { return a && a.name ? String(a.name) : ''; }
  // A region or landsdel without its "Region " / "Landsdel " prefix, for
  // the short label (review F4); the sentence keeps the full name.
  function shortName(a) { return nameOf(a).replace(/^(Region|Landsdel) /, ''); }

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
      case 'links': return 'Links ' + shortName(b.area) + ' and ' + shortName(b.other);
      case 'hub': return 'Main hub in ' + nameOf(b.area);
      case 'busiest': return 'Busiest in ' + nameOf(b.area);
      case 'depends': {
        var n = Number(b.cutOff) || 0;
        return n + (n === 1 ? ' repeater depends' : ' repeaters depend') + ' on it';
      }
    }
    return '';
  }

  /** The traffic walk's window as words: "in the last 7 days", "in the
   *  last 36 hours"; without one (unlimited), the traffic the server holds. */
  function period(hours) {
    var h = Number(hours) || 0;
    if (h <= 0) return 'in all the traffic the server holds';
    if (h >= 48 && h % 24 === 0) return 'in the last ' + (h / 24) + ' days';
    return 'in the last ' + h + ' hour' + (h === 1 ? '' : 's');
  }

  /** The badge's explanation: one plain sentence with the number behind
   *  it (two for links on several pairs and for depends). */
  function sentence(b) {
    switch (b && b.kind) {
      case 'links': {
        var s = 'Carries ' + pct(b.share) + ' of the traffic heard between ' + nameOf(b.area) + ' and ' + nameOf(b.other) +
          ' (' + num(b.packets) + ' packets crossed ' + period(b.hours) + ').';
        var also = Array.isArray(b.also) ? b.also : [];
        if (also.length) {
          s += ' Also the busiest between ' + also.map(function (p) {
            return nameOf(p.area) + ' and ' + nameOf(p.other) + ' (' + pct(p.share) + ')';
          }).join(', ') + '.';
        }
        return s;
      }
      case 'hub':
        // The node page shows the bridge score as a percent (review F5).
        return 'More of the mesh’s shortest routes go through this repeater than through any other in ' + nameOf(b.area) +
          ' (bridge score ' + ((Number(b.score) || 0) * 100).toFixed(1) + '%).';
      case 'busiest':
        return num(b.passedOn) + ' of the packets it repeated in the last 24 hours were passed on by another repeater. No other repeater shown in ' + nameOf(b.area) +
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

  /** My Mesh's one line: the first max badges and how many more. */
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
  function icon(doc, glyph) {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + glyph);
    svg.appendChild(use);
    return svg;
  }
  /** The pill: icon and label, a link to the Areas tab when asked. */
  function pill(doc, b, asLink, cls) {
    var h = asLink ? href(b) : '';
    var p = el(doc, h ? 'a' : 'span', 'node-badge node-badge-' + b.kind + (cls ? ' ' + cls : ''));
    if (h) {
      p.setAttribute('href', h);
      p.setAttribute('data-testid', 'node-badge-link');
    }
    p.setAttribute('data-kind', b.kind);
    p.appendChild(icon(doc, ICONS[b.kind]));
    p.appendChild(el(doc, 'span', 'node-badge-label', label(b)));
    return p;
  }

  /** The wide node page: each badge as its pill (a link) and its sentence
   *  below; null without badges. */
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

  /** What a fold or a line opens to: per badge its label, its sentence
   *  and the link to the Areas tab. */
  function whyEl(doc, badges) {
    var ul = el(doc, 'ul', 'node-badges node-badges-whys');
    badges.forEach(function (b) {
      var li = el(doc, 'li', 'node-badges-item');
      li.appendChild(el(doc, 'strong', 'node-badge-name', label(b)));
      li.appendChild(el(doc, 'div', 'node-badge-why', sentence(b)));
      var a = href(b);
      if (a) {
        var link = el(doc, 'a', 'node-badge-area', 'Open in Areas (DAGI) →');
        link.setAttribute('href', a);
        link.setAttribute('data-testid', 'node-badge-link');
        li.appendChild(link);
      }
      ul.appendChild(li);
    });
    return ul;
  }

  /** The narrow node page: every pill under the name (they wrap), the
   *  sentences behind one tap; null without badges. */
  function foldEl(doc, badges) {
    if (!badges || !badges.length) return null;
    var d = el(doc, 'details', 'node-badges-fold');
    var s = el(doc, 'summary', 'node-badges-summary');
    badges.forEach(function (b) { s.appendChild(pill(doc, b, false)); });
    var more = icon(doc, 'ph-caret-down');
    more.setAttribute('class', 'ph-icon node-badges-caret');
    s.appendChild(more);
    s.appendChild(el(doc, 'span', 'sr-only', 'Show what these badges mean'));
    d.appendChild(s);
    d.appendChild(whyEl(doc, badges));
    return d;
  }

  /** Whether every shown label fits uncut: [{scrollWidth, clientWidth}]. */
  function labelsFit(labels) {
    return labels.every(function (l) { return l.scrollWidth <= l.clientWidth + 1; });
  }

  // One shared ResizeObserver for every My Mesh line: when the card's width
  // changes, the line shows both pills again, reads whether their labels
  // fit (layout is done in this callback, never in a render) and else
  // shows one whole pill and "+N" (review F4). A line that left the page
  // is no longer watched.
  var lineObserver = null;
  function fitLine(summary) {
    summary.classList.remove('is-one');
    var labels = summary.querySelectorAll('.node-badge-label');
    if (labels.length > 1 && !labelsFit(Array.prototype.slice.call(labels))) summary.classList.add('is-one');
  }
  function watchLine(summary) {
    if (typeof root.ResizeObserver !== 'function') return;
    if (!lineObserver) {
      lineObserver = new root.ResizeObserver(function (entries) {
        entries.forEach(function (e) {
          if (!e.target.isConnected) { lineObserver.unobserve(e.target); return; }
          fitLine(e.target);
        });
      });
    }
    lineObserver.observe(summary);
  }

  /** My Mesh's one line: a <details> whose summary shows the first two
   *  labels and "+N" (the first one and "+N" when the second would not fit
   *  uncut), and whose body says what they mean. */
  function lineEl(doc, badges) {
    if (!badges || !badges.length) return null;
    var d = el(doc, 'details', 'node-badges-line');
    var s = el(doc, 'summary', 'node-badges-summary');
    var c = compact(badges);
    c.shown.forEach(function (b, i) { s.appendChild(pill(doc, b, false, i ? 'node-badge-2nd' : '')); });
    if (c.more) s.appendChild(el(doc, 'span', 'node-badge-more node-badge-more-wide', '+' + c.more));
    if (badges.length > 1) s.appendChild(el(doc, 'span', 'node-badge-more node-badge-more-narrow', '+' + (badges.length - 1)));
    d.appendChild(s);
    d.appendChild(whyEl(doc, badges));
    if (c.shown.length > 1) watchLine(s);
    return d;
  }

  /* ── the answer ──────────────────────────────────────────────────── */

  var clock = function () { return Date.now(); };
  var pending = null;
  var loaded = null;   // Map of the last good answer
  var loadedAt = 0;
  var failedAt = -Infinity;
  var EMPTY = new Map();

  function off() { return root.MC_NODE_BADGES === false; }
  function fresh() { return !!loaded && clock() - loadedAt < KEEP_MS; }

  /** The badges Map. A good answer is kept KEEP_MS; after that, and after
   *  a failure (at most once per RETRY_MS), the next call asks again. A
   *  failure, a 404 or the badges being off is an empty Map: no badge. */
  function load() {
    if (fresh()) return Promise.resolve(loaded);
    if (pending) return pending;
    pending = Promise.resolve(root.MeshConfigReady).catch(function () {}).then(function () {
      if (off()) return EMPTY;
      if (clock() - failedAt < RETRY_MS) return EMPTY;
      var get = typeof root.fetch === 'function' ? root.fetch(API, { credentials: 'same-origin' }) : Promise.reject(new Error('no fetch'));
      return get.then(function (r) {
        if (!r || !r.ok) throw new Error('status ' + (r && r.status));
        return r.json();
      }).then(function (resp) {
        loaded = index(resp);
        loadedAt = clock();
        return loaded;
      }, function () {
        failedAt = clock();
        return EMPTY;
      });
    }).then(function (m) { pending = null; return m; });
    return pending;
  }

  /** The badges of pubkey from a fresh answer, synchronously; null when
   *  there is none (not asked yet, older than KEEP_MS, failed). */
  function peek(pubkey) {
    if (!fresh() || !pubkey) return null;
    return loaded.get(String(pubkey).toLowerCase()) || [];
  }

  var DRAW = { list: listEl, fold: foldEl, line: lineEl };

  /** Fills slot (an element with the hidden attribute) with pubkey's
   *  badges in drawing kind ('list', 'fold' or 'line'): at once from a
   *  fresh answer, else when the answer lands, if slot is still in the
   *  page then. A card not in the page yet (My Mesh builds it off the
   *  document) is drawn at once. A cache-only redraw may join an existing
   *  pending request but may not start a request or retry. */
  function fill(slot, pubkey, kind, opts) {
    if (!slot) return;
    var draw = function (badges, late) {
      if ((late && !slot.isConnected) || !badges || !badges.length) return;
      slot.replaceChildren((DRAW[kind] || listEl)(slot.ownerDocument, badges));
      slot.hidden = false;
    };
    var now = peek(pubkey);
    if (now) { draw(now); return; }
    var answer = opts && opts.cacheOnly ? pending : load();
    if (answer) answer.then(function () { draw(peek(pubkey), true); });
  }

  /** Tests: forget the answer; set the clock. */
  function reset() { pending = null; loaded = null; loadedAt = 0; failedAt = -Infinity; }
  function setClock(fn) { clock = fn; }

  root.NodeBadges = {
    API: API, LINE_MAX: LINE_MAX, KEEP_MS: KEEP_MS, RETRY_MS: RETRY_MS,
    index: index, label: label, sentence: sentence, href: href, compact: compact, period: period, labelsFit: labelsFit,
    listEl: listEl, foldEl: foldEl, lineEl: lineEl, load: load, peek: peek, fill: fill, reset: reset, setClock: setClock
  };
})(typeof window !== 'undefined' ? window : this);
