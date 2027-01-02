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
 * depends (others have their only known link through it), firewall (#1817:
 * seen keeping far unscoped floods out, "Firewall" everywhere, #2082).
 * Wording (#1780): "Key relay" for busiest (#1829) and "known
 * link" for depends. Draw depends like the others, neither green nor red.
 * Firewall says "seen passing on", never "has a filter", and "neighbours
 * passed on N near it", never "offered it" (what is measured, PR #1897
 * F2): observed behaviour, whatever the reason, not a prize and not a
 * fault.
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
 * #1834: the Badges page (badges-page.js) also reads KINDS, NAMES, short,
 * rule, whyEl, kindIcon, state, rules and retry; #1844 also icon (a
 * sprite glyph, for its area line's remove button).
 *
 * #1948: status, pendingNote and pending say which kinds the server has not
 * counted yet (from the answer's timestamps), so no page calls it "nobody".
 * #2111: and which it could not count recently (the answer's expired: the
 * last count is too old to show), so no page shows an old list or calls it
 * "nobody" either.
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
  var ICONS = { links: 'ph-link', hub: 'ph-share-network', busiest: 'ph-pulse', depends: 'ph-path', firewall: 'ph-funnel' };
  // The kinds in the server's order and their shown names (#1834: the
  // Badges page's filters).
  var KINDS = ['links', 'hub', 'busiest', 'depends', 'firewall'];
  var NAMES = { links: 'Links', hub: 'Main hub', busiest: 'Key relay', depends: 'Depend on it', firewall: 'Firewall' };
  // My Mesh's line shows this many badges, then "+N"; one whole pill and
  // "+N" when the second would not fit uncut (fitLine).
  var LINE_MAX = 2;
  var KEEP_MS = 10 * 60 * 1000;
  var RETRY_MS = 60 * 1000;
  // #1948: an answer that is still missing a count is asked again after a
  // minute (not ten); after LONG_MS of waiting the line stops promising
  // minutes (the Firewall pass retries only hourly when it fails).
  var PENDING_KEEP_MS = 60 * 1000;
  var LONG_MS = 10 * 60 * 1000;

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

  /* ── what the server has not counted yet (#1948) ─────────────────── */

  /** Which kinds the answer says are not counted yet, from its own
   *  timestamps and rules: links needs trafficBuiltAt, depends
   *  linksBuiltAt, hub areasAt, busiest areasAt and trafficBuiltAt,
   *  firewall firewallAt and only when the answer's rules carry the
   *  firewall pass (off: never pending). expired (#2111): the kinds the
   *  answer's expired names, whose last count is too old to show; they are
   *  pending too (the server leaves out their badges and the stamp of the
   *  pass that failed). starting: no traffic count yet, not one badge in
   *  the answer and nothing expired, the first count after a restart.
   *  Anything else gives no pending kind. */
  function countStatus(resp) {
    var none = { kinds: [], starting: false, expired: [] };
    if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return none;
    var traffic = !!resp.trafficBuiltAt, links = !!resp.linksBuiltAt, areas = !!resp.areasAt;
    var sent = Array.isArray(resp.expired) ? resp.expired : [];
    var expired = KINDS.filter(function (k) { return sent.indexOf(k) >= 0; });
    var missing = {
      links: !traffic, depends: !links, hub: !areas, busiest: !areas || !traffic,
      firewall: !!(resp.rules && resp.rules.firewall) && !resp.firewallAt
    };
    var kinds = KINDS.filter(function (k) { return missing[k] || expired.indexOf(k) >= 0; });
    var nodes = Array.isArray(resp.nodes) ? resp.nodes : [];
    var any = nodes.some(function (e) { return e && Array.isArray(e.badges) && e.badges.length; });
    return { kinds: kinds, starting: !traffic && !any && !expired.length && kinds.length > 0, expired: expired };
  }

  /** st narrowed to one kind, with its expired state (#2111): the Badges
   *  page's line for a filter on that kind. Never starting. */
  function pendingFor(st, kind) {
    var gone = st && Array.isArray(st.expired) && st.expired.indexOf(kind) >= 0;
    return { kinds: [kind], starting: false, expired: gone ? [kind] : [] };
  }

  function joinNames(kinds) {
    var n = kinds.map(function (k) { return NAMES[k]; });
    return n.length < 2 ? n.join('') : n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
  }

  /** The one line for a status (pure; '' when nothing is pending).
   *  waitedMs: how long this page has seen it pending; from LONG_MS on
   *  it promises no time. mode: 'empty' (no badge of the other kinds is
   *  held), 'kind' (a filter on the pending kind(s)), else the badges
   *  that are ready are shown. The expired kinds (#2111) are named first:
   *  the server could not count them recently; no time is promised for
   *  them. */
  function pendingNote(st, waitedMs, mode) {
    var kinds = st && Array.isArray(st.kinds) ? st.kinds : [];
    if (!kinds.length) return '';
    var long = Number(waitedMs) >= LONG_MS;
    if (st.starting) {
      return long ? 'The server is still counting. This is taking longer than usual; the badges appear here when it is done.'
        : 'The server has just started and is still counting. The badges come back in a few minutes.';
    }
    var sent = Array.isArray(st.expired) ? st.expired : [];
    var gone = kinds.filter(function (k) { return sent.indexOf(k) >= 0; });
    var counting = kinds.filter(function (k) { return sent.indexOf(k) < 0; });
    var text = gone.length ? 'The server could not count ' + joinNames(gone) + ' recently. ' : '';
    if (counting.length) {
      text += joinNames(counting) + (counting.length === 1 ? ' is' : ' are') + ' still being counted. ' + (long ? 'This is taking longer than usual. ' : '');
    }
    var their = kinds.length === 1 ? 'Its' : 'Their';
    // With every kind named there is no other kind to speak of.
    var own = mode === 'kind' || (mode === 'empty' && kinds.length >= KINDS.length);
    var tail = own ? their + (counting.length ? ' badges appear here when it is done.' : ' badges come back when a count succeeds.')
      : mode === 'empty' ? 'No repeater holds a badge of the other kinds right now.'
        : 'The badges that are ready are shown.';
    return text + tail;
  }

  /** The badge's short label. */
  function label(b) {
    switch (b && b.kind) {
      case 'links': return 'Links ' + shortName(b.area) + ' and ' + shortName(b.other);
      case 'hub': return 'Main hub in ' + nameOf(b.area);
      case 'busiest': return 'Key relay in ' + nameOf(b.area);
      case 'depends': {
        var n = Number(b.cutOff) || 0;
        return n + (n === 1 ? ' repeater depends' : ' repeaters depend') + ' on it';
      }
      case 'firewall': return NAMES.firewall;
    }
    return '';
  }

  /** #1817: whether a firewall badge is the "no unscoped flood" text. */
  function noUnscoped(b) { return !!b && b.variant === 'noUnscoped'; }

  /** The traffic walk's window as words: "in the last 7 days", "in the
   *  last 36 hours"; without one (unlimited), the traffic the server holds. */
  function period(hours) {
    var h = Number(hours) || 0;
    if (h <= 0) return 'in all the traffic the server holds';
    if (h >= 48 && h % 24 === 0) return 'in the last ' + (h / 24) + ' days';
    return 'in the last ' + h + ' hour' + (h === 1 ? '' : 's');
  }

  var NOT_A_PRIZE = ' Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.';

  /** The badge's explanation as its first sentence (lead, without the
   *  full stop, in plain words: what was seen, #2082) and the rest (with
   *  its leading space, or ''). sentence() is lead + '.' + rest. */
  function parts(b) {
    switch (b && b.kind) {
      case 'links': {
        var rest = '';
        var also = Array.isArray(b.also) ? b.also : [];
        if (also.length) {
          rest = ' Also carries the most traffic between ' + also.map(function (p) {
            return nameOf(p.area) + ' and ' + nameOf(p.other) + ' (' + pct(p.share) + ')';
          }).join(', ') + '.';
        }
        return { lead: 'Carries ' + pct(b.share) + ' of the traffic heard between ' + nameOf(b.area) + ' and ' + nameOf(b.other) +
          ' (' + num(b.packets) + ' packets crossed ' + period(b.hours) + ')', rest: rest };
      }
      case 'hub':
        // The node page shows the bridge score as a percent (review F5).
        return { lead: 'More of the mesh’s shortest routes go through this repeater than through any other in ' + nameOf(b.area) +
          ' (bridge score ' + ((Number(b.score) || 0) * 100).toFixed(1) + '%)', rest: '' };
      case 'busiest':
        return { lead: 'Other repeaters passed on ' + num(b.passedOn) + ' packets from this one in the last 24 hours',
          rest: ' The badge goes to the leader in ' + nameOf(b.area) + ' and stays with it while the counts are close.' };
      case 'depends': {
        var n = Number(b.cutOff) || 0;
        return { lead: n + ' repeater' + (n === 1 ? ' has its' : 's have their') + ' only known link to the rest of the mesh through this one',
          rest: ' A second path would help.' };
      }
      case 'firewall': {
        var when = period(b.hours);
        if (noUnscoped(b)) {
          return { lead: 'No messages without a region seen passed on',
            rest: ' ' + when.charAt(0).toUpperCase() + when.slice(1) + ' neighbours passed on ' + num(b.offered) +
              ' near it, and it passed on ' + num(b.scoped) + ' messages with a region.' + NOT_A_PRIZE };
        }
        // #1925: with at least minScoped scoped floods a few near ones do.
        var hop = Number(b.hop) || 0;
        return { lead: 'Passes on messages without a region only from nearby (up to ' + num(hop) + ' hop' + (hop === 1 ? '' : 's') + ')',
          rest: ' Seen ' + when + ': ' + num(b.near) + (Number(b.near) === 1 ? ' near one' : ' near ones') +
            ', and none of ' + num(b.offered) + ' from further out that neighbours passed on near it. It still passed on ' +
            num(b.scoped) + ' messages with a region from that far.' + NOT_A_PRIZE };
      }
    }
    return { lead: '', rest: '' };
  }

  /** The badge's first sentence, without its full stop: what the tip
   *  beside the pill says (#2082). */
  function lead(b) { return parts(b).lead; }

  /** The badge's explanation: one plain sentence with the number behind
   *  it (two for links on several pairs, Key relay and depends). */
  function sentence(b) {
    var p = parts(b);
    return p.lead ? p.lead + '.' + p.rest : '';
  }

  /** #1834: the badge's number in one short line, for the compact cards of
   *  the Badges page; the sentence above says the rest. */
  function short(b) {
    switch (b && b.kind) {
      case 'links': {
        var n = Array.isArray(b.also) ? b.also.length : 0;
        return 'Carries ' + pct(b.share) + ' of the traffic between them' + (n ? ' (+' + n + ' more pair' + (n === 1 ? '' : 's') + ')' : '');
      }
      case 'hub': return 'Bridge score ' + ((Number(b.score) || 0) * 100).toFixed(1) + '%';
      case 'busiest': return num(b.passedOn) + ' packets passed on by others in 24 hours';
      case 'depends': return label(b);
      case 'firewall':
        return noUnscoped(b) ? 'No unscoped flood seen; neighbours passed on ' + num(b.offered) : 'Only up to hop ' + num(b.hop);
    }
    return '';
  }

  function fixed(v, d) { return String(Number((Number(v) || 0).toFixed(d))); }

  /** #1834: how a repeater gets a badge of kind, from the answer's rules
   *  (cmd/server/node_badges.go NodeBadgeRules) and, for links, the
   *  traffic walk's window (null when no links badge says it: then no
   *  period is claimed); '' without rules. */
  function rule(kind, r, hours) {
    if (!r) return '';
    var active = ' Its kommune needs at least ' + num(r.kommuneMinActive) + ' active repeaters.';
    var graph = 'the neighbour graph of the traffic the server holds';
    switch (kind) {
      case 'links':
        return 'The repeater that carried the most packets between two regions or two landsdele, when at least ' +
          num(r.linkMinPackets) + ' packets crossed' + (hours == null ? '' : ' ' + period(hours)) + '.';
      case 'hub':
        return 'The repeater with the highest bridge score in its kommune, from ' + graph + ': at least ' +
          fixed(r.hubMinScore * 100, 1) + '% and ' + fixed(r.hubLead, 2) + ' times the next one. It keeps the badge until it falls below ' +
          fixed(r.hubKeepScore * 100, 1) + '% or ' + fixed(r.hubKeepLead, 2) + ' times the next.' + active;
      case 'busiest':
        return 'The repeater in its kommune whose packets other repeaters passed on most in the last 24 hours, at least ' +
          num(r.kommuneMinPassedOn) + '. Another repeater takes it over only when it is ' + num(r.leadPercent) + '% ahead on ' +
          num(r.leadPasses) + ' area passes in a row.' + active;
      case 'depends':
        return 'A repeater whose loss would cut at least ' + num(r.minCutOff) + ' repeaters off the main network, from ' + graph +
          '. It is not a prize: it says that a second path is missing.';
      case 'firewall': {
        var f = r.firewall;
        if (!f) return '';
        // PR #1897 N4: at most 65 words (test-firewall-badge-1817.js), whole
        // sentences (PR #1932 finding 2); the expectation is an estimate.
        // #1925: judged on scoped floods from as far out or further, and a
        // holder keeps it down to minExpectKeep (absent: no keep limit said).
        var keep = f.minExpectKeep != null && f.minExpectKeep < f.minExpect ? ' (' + num(f.minExpectKeep) + ' to keep it)' : '';
        return 'Seen passing on unscoped floods no further than hop ' + num(f.maxHop) + ', or none, in ' + num(f.days) + ' day' + (f.days === 1 ? '' : 's') +
          ', while neighbours passed on at least ' + num(f.minOffered) + ' from further out. Given its share of their scoped floods from as far out, at least ' +
          num(f.minExpect) + ' of those would be expected' + keep + '. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.';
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
  /** #1834: the icon of a badge kind; null for an unknown kind. */
  function kindIcon(doc, kind) { return ICONS[kind] ? icon(doc, ICONS[kind]) : null; }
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

  /** #2082: the badge's first sentence as a tip that follows its pill and
   *  shows on a computer when the pointer rests on the pill or the
   *  keyboard focus is on it, where the sentence is not in view (not in
   *  the wide node page's list, which shows it under each badge) (style.css, hover + fine pointer only; never
   *  on touch). Text only (textContent); hidden from a screen reader,
   *  which reads the whole sentence behind the tap or in the list. */
  function tipEl(doc, b) {
    var t = el(doc, 'span', 'node-badge-tip', lead(b));
    t.setAttribute('role', 'tooltip');
    t.setAttribute('aria-hidden', 'true');
    return t;
  }

  /** #2082 N1/N2: where the tip stands when its host is entered or
   *  focused (it is only shown on a computer, style.css). host is the pill
   *  (fold, My Mesh line) or the row (Badges page). The tip is placed
   *  under the host's left edge (the pill the pointer is on, not the left
   *  edge of the whole line) and pulled back inside the window; on the
   *  Badges page it goes above the row when it would cover that card's
   *  "Why?". Reads layout only on that event, never in a render. */
  function placeTip(host, tip) {
    var w = host.ownerDocument.defaultView || root;
    var parent = tip.offsetParent;
    if (!parent) return;
    tip.classList.remove('is-above');
    var pr = parent.getBoundingClientRect();
    var hr = host.getBoundingClientRect();
    var tw = tip.offsetWidth;
    var room = (w.innerWidth || 0) - 8;
    var x = Math.min(hr.left, room - tw);
    x = Math.max(x, 8);
    tip.style.left = Math.round(x - pr.left) + 'px';
    var card = host.closest ? host.closest('.badges-card') : null;
    var why = card && card.querySelector('.badges-why');
    if (why) {
      var tb = tip.getBoundingClientRect(), wb = why.getBoundingClientRect();
      if (tb.bottom > wb.top && tb.top < wb.bottom) tip.classList.add('is-above');
    }
  }
  /** Wire host to show tip at the right place (#2082). */
  function wireTip(host, tip) {
    if (!host || typeof host.addEventListener !== 'function') return tip;
    var go = function () { placeTip(host, tip); };
    host.addEventListener('mouseenter', go);
    host.addEventListener('focusin', go);
    return tip;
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
    badges.forEach(function (b) { var p = pill(doc, b, false); s.appendChild(p); s.appendChild(wireTip(p, tipEl(doc, b))); });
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
    c.shown.forEach(function (b, i) { var p = pill(doc, b, false, i ? 'node-badge-2nd' : ''); s.appendChild(p); s.appendChild(wireTip(p, tipEl(doc, b))); });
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
  var loadedRules = null;
  var loadedStatus = null;
  var loadedAt = 0;
  var failedAt = -Infinity;
  // #1834: how the last load ended: idle (not asked), ok, off (the client
  // config or a 404: DAGI or the badges off) or failed.
  var status = 'idle';
  var EMPTY = new Map();

  function off() { return root.MC_NODE_BADGES === false; }
  function fresh() {
    return !!loaded && clock() - loadedAt < (loadedStatus && loadedStatus.kinds.length ? PENDING_KEEP_MS : KEEP_MS);
  }

  /** The badges Map. A good answer is kept KEEP_MS; after that, and after
   *  a failure (at most once per RETRY_MS), the next call asks again. A
   *  failure, a 404 or the badges being off is an empty Map: no badge. */
  function load() {
    if (fresh()) return Promise.resolve(loaded);
    if (pending) return pending;
    pending = Promise.resolve(root.MeshConfigReady).catch(function () {}).then(function () {
      if (off()) { status = 'off'; return EMPTY; }
      if (clock() - failedAt < RETRY_MS) return EMPTY;
      var get = typeof root.fetch === 'function' ? root.fetch(API, { credentials: 'same-origin' }) : Promise.reject(new Error('no fetch'));
      return get.then(function (r) {
        if (!r || !r.ok) throw new Error(r && r.status === 404 ? 'off' : 'status ' + (r && r.status));
        return r.json();
      }).then(function (resp) {
        loaded = index(resp);
        loadedRules = resp && resp.rules && typeof resp.rules === 'object' ? resp.rules : null;
        loadedStatus = countStatus(resp);
        loadedAt = clock();
        status = 'ok';
        return loaded;
      }, function (e) {
        failedAt = clock();
        status = e && e.message === 'off' ? 'off' : 'failed';
        return EMPTY;
      });
    }).then(function (m) { pending = null; return m; });
    return pending;
  }

  /** #1834 "Try again": ask now, also inside the retry minute; a fresh
   *  answer is still not asked for again. */
  function retry() {
    failedAt = -Infinity;
    return load();
  }
  /** How the last load ended: 'idle', 'ok', 'off' or 'failed'. */
  function state() { return status; }
  /** The rules of the last good answer; null before one. */
  function rules() { return loadedRules; }
  /** #1948: status() of the last good answer; null before one. */
  function pendingStatus() { return loadedStatus; }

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
   *  document) is drawn at once. opts (optional): cacheOnly, a redraw that
   *  may join an existing pending request but may not start a request or
   *  retry; reopen, a fold the viewer had open is drawn open again. */
  function fill(slot, pubkey, kind, opts) {
    if (!slot) return;
    var reopen = !!(opts && opts.reopen);
    var draw = function (badges, late) {
      // #1960: the answer is in, so the slot no longer waits: without badges
      // the mark must not stay to open a fold that comes later.
      if (late) slot.removeAttribute('data-reopen-badges');
      if ((late && !slot.isConnected) || !badges || !badges.length) return;
      var content = (DRAW[kind] || listEl)(slot.ownerDocument, badges);
      if (kind === 'fold' && reopen) content.open = true;
      slot.replaceChildren(content);
      slot.hidden = false;
    };
    var now = peek(pubkey);
    if (now) { draw(now); return; }
    if (reopen) slot.setAttribute('data-reopen-badges', '');
    var answer = opts && opts.cacheOnly ? pending : load();
    if (answer) answer.then(function () { draw(peek(pubkey), true); });
  }

  /** Tests: forget the answer; set the clock. */
  function reset() { pending = null; loaded = null; loadedRules = null; loadedStatus = null; loadedAt = 0; failedAt = -Infinity; status = 'idle'; }
  function setClock(fn) { clock = fn; }

  root.NodeBadges = {
    API: API, LINE_MAX: LINE_MAX, KEEP_MS: KEEP_MS, RETRY_MS: RETRY_MS, KINDS: KINDS, NAMES: NAMES,
    index: index, label: label, lead: lead, tipEl: tipEl, wireTip: wireTip, sentence: sentence, short: short, href: href, noUnscoped: noUnscoped, compact: compact, period: period, rule: rule, labelsFit: labelsFit,
    listEl: listEl, foldEl: foldEl, lineEl: lineEl, whyEl: whyEl, kindIcon: kindIcon, icon: icon, load: load, retry: retry, state: state, rules: rules, pending: pendingStatus, status: countStatus, pendingNote: pendingNote, pendingFor: pendingFor, PENDING_KEEP_MS: PENDING_KEEP_MS, LONG_MS: LONG_MS,
    peek: peek, fill: fill, reset: reset, setClock: setClock
  };
})(typeof window !== 'undefined' ? window : this);
