/* === CoreScope — badges-page.js (Tools › Fun › Badges, #1834) ===
 *
 * Which repeaters hold a badge (#1780): one compact card per repeater with
 * its name (a link to the node page), one row per badge (icon, label in
 * bold, one short line with its number: node-badges.js short) and a closed
 * "Why?" fold with node-badges.js's sentences, filters by kind with counts, a
 * search on the name and every area name, and how a repeater gets each
 * badge. Address: #/tools/badges?area=<param>:<code>&kind=<kind>&q=<text>.
 *
 * #1844 the exact area: area=<param>:<code> (the DAGI filter's own layer
 * param, dkregion, landsdel or kommune, and the area's code as a string:
 * 0630) narrows the page to the badges in that area, by layer and code,
 * never by name. With an area, only its badges decide whether a card shows
 * (with the kind) and the kind counts follow it. It is the page's own
 * choice: the site's DAGI filter is never read, set or saved here, and
 * area= is not one of its params. An unknown param or a malformed code is
 * no area, and leaves the address at the next write.
 *
 * Data: the one GET /api/analytics/node-badges answer of node-badges.js
 * (its cache, labels, sentences, icons, names and rules) and the bulk
 * node list the app already pages in (fetchAllNodes) for the names. A
 * pubkey without a visible node gets no card and is not counted, so a
 * hidden or blacklisted repeater is never shown or hinted at. Nothing is
 * asked per repeater.
 *
 * Drawing: the cards are built once per answer, in their order (most
 * badges first, "depends" and "firewall" not counted, then the name); a filter or a
 * search only sets `hidden` on them, so the search field is never rebuilt
 * and keeps its focus and caret. Every text goes in through textContent.
 * Cost: O(cards x areas) per keystroke, a few hundred cards at most.
 *
 * #1817 Firewall: its filter and its rule are shown only when the answer
 * has the firewall pass's rules (nodeBadges.firewall on); it is observed
 * behaviour, neither a prize nor a fault, so it is not counted in the
 * order either.
 *
 * #1948 Not counted yet: the answer's timestamps say which kinds the server
 * has not counted (node-badges.js status/pendingNote, the one rule). Nothing
 * counted: that line instead of "No repeater holds a badge"; one kind
 * missing: the ready badges and a line naming it, the kind's filter shows
 * "…" instead of 0. The page asks again once a minute while that lasts, never
 * while the tab is hidden, and stops when the count is complete or the page
 * is left; a redraw keeps the scroll, the open "Why?" folds, the focus and
 * the search.
 *
 * The pure parts (merge, counts, matches, filter, order, parse, hashFor,
 * linksHours, inArea, areaName, firewallOn) are exported for test-badges-page.js (vm.createContext).
 */
'use strict';

(function (root) {
  var ROUTE = '#/tools/badges';
  var NB = root.NodeBadges;
  var KINDS = NB.KINDS;
  var NAMES = NB.NAMES;
  var FILTERS = ['all'].concat(KINDS);
  // #1844: the address's area params (the DAGI filter's names for the
  // layers that hold badges) and each one's layer in the badge answer.
  var AREA_LAYERS = { dkregion: 'region', landsdel: 'landsdel', kommune: 'kommune' };
  // A code: the DAGI code as a string of digits (kommunekode 0630,
  // regionskode 1083, landsdel id_lokalid 218549), leading zeros kept.
  var CODE_RE = /^[0-9]{1,10}$/;

  /* ── pure ────────────────────────────────────────────────────────── */

  function lower(s) { return String(s == null ? '' : s).toLowerCase(); }
  function norm(q) { return lower(q).trim(); }
  function validKind(k) { return FILTERS.indexOf(k) >= 0 ? k : 'all'; }

  /** One card per repeater that holds a badge and has a visible node:
   *  {pubkey, name, badges, text} (text: the name and every area name, in
   *  lower case, for the search). */
  function merge(badges, nodes) {
    if (!badges || typeof badges.get !== 'function' || !Array.isArray(nodes)) return [];
    var out = [];
    var seen = new Set();
    nodes.forEach(function (n) {
      var pk = n && typeof n.public_key === 'string' ? n.public_key.toLowerCase() : '';
      if (!pk || seen.has(pk)) return;
      var list = badges.get(pk);
      if (!list || !list.length) return;
      seen.add(pk);
      var name = n.name ? String(n.name) : pk.slice(0, 8);
      var words = [name];
      list.forEach(function (b) {
        words.push(b.area && b.area.name, b.other && b.other.name);
        (Array.isArray(b.also) ? b.also : []).forEach(function (p) { words.push(p && p.area && p.area.name, p && p.other && p.other.name); });
      });
      out.push({ pubkey: pk, name: name, badges: list, text: lower(words.filter(Boolean).join('\n')) });
    });
    return out;
  }

  function sameCode(x, code) { return !!x && x.code != null && String(x.code) === code; }
  // One pair (a badge's area and other, or one in also): other has only a
  // code and a name; its layer is the one of the area beside it.
  function pairIn(a, other, layer, code) {
    return !!a && a.layer === layer && (sameCode(a, code) || sameCode(other, code));
  }

  /** #1844: whether badge b lies in area ({param, code}): its area, its
   *  other side or either side of a pair in also has the area's layer and
   *  code. No area: every badge. */
  function inArea(b, area) {
    if (!area) return true;
    var layer = AREA_LAYERS[area.param];
    if (!b || !layer) return false;
    return pairIn(b.area, b.other, layer, area.code) ||
      (Array.isArray(b.also) ? b.also : []).some(function (p) { return !!p && pairIn(p.area, p.other, layer, area.code); });
  }

  /** Whether card holds a badge of kind ('all': any) in area (null: any). */
  function has(card, kind, area) {
    return card.badges.some(function (b) { return (kind === 'all' || b.kind === kind) && inArea(b, area); });
  }

  /** The filters' counts, for the cards in area (null: every card); not
   *  the search. */
  function counts(cards, area) {
    var c = { all: 0 };
    KINDS.forEach(function (k) { c[k] = 0; });
    cards.forEach(function (card) {
      if (!has(card, 'all', area)) return;
      c.all++;
      KINDS.forEach(function (k) { if (has(card, k, area)) c[k]++; });
    });
    return c;
  }

  /** #1844: the area's name from the first badge that names it; null
   *  when no card holds a badge there. */
  function areaName(cards, area) {
    var layer = area && AREA_LAYERS[area.param];
    if (!layer) return null;
    var name = null;
    function look(a, other) {
      if (name || !a || a.layer !== layer) return;
      if (sameCode(a, area.code) && a.name) name = String(a.name);
      else if (sameCode(other, area.code) && other.name) name = String(other.name);
    }
    cards.some(function (card) {
      card.badges.some(function (b) {
        look(b.area, b.other);
        (Array.isArray(b.also) ? b.also : []).forEach(function (p) { if (p) look(p.area, p.other); });
        return !!name;
      });
      return !!name;
    });
    return name;
  }

  /** Whether card holds the search text in its name or an area name. */
  function matches(card, q) {
    var s = norm(q);
    return !s || (card.text != null ? card.text : lower(card.name)).indexOf(s) >= 0;
  }

  /** Whether card is shown for the filter kind, the search text and the
   *  area (null: any): with an area, only its badges count for the kind. */
  function shows(card, kind, q, area) {
    return has(card, validKind(kind), area || null) && matches(card, q);
  }
  function filter(cards, kind, q, area) {
    return cards.filter(function (c) { return shows(c, kind, q, area); });
  }

  // "depends" says a second path is missing: a responsibility, not a
  // prize; "firewall" (#1817) is observed behaviour, neither.
  var NOT_PRIZES = { depends: true, firewall: true };
  function prizes(card) {
    return card.badges.filter(function (b) { return !NOT_PRIZES[b.kind]; }).length;
  }
  function byName(a, b) {
    var c = typeof a.name.localeCompare === 'function' ? a.name.localeCompare(b.name, 'da', { sensitivity: 'base' }) : 0;
    return c || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0);
  }
  /** Most badges first ("depends" and "firewall" not counted), then the name; a copy. */
  function order(cards) {
    return cards.slice().sort(function (a, b) { return (prizes(b) - prizes(a)) || byName(a, b); });
  }

  /** #1844: {param, code} from an area= value, or null for an unknown
   *  param or a malformed code. */
  function parseArea(v) {
    var s = String(v == null ? '' : v);
    var i = s.indexOf(':');
    if (i < 0) return null;
    var param = s.slice(0, i), code = s.slice(i + 1);
    if (!Object.prototype.hasOwnProperty.call(AREA_LAYERS, param) || !CODE_RE.test(code)) return null;
    return { param: param, code: code };
  }

  /** The page's state from its address. */
  function parse(hash) {
    var h = String(hash || '');
    var i = h.indexOf('?');
    var p = new URLSearchParams(i >= 0 ? h.slice(i + 1) : '');
    return { kind: validKind(p.get('kind') || 'all'), q: p.get('q') || '', area: parseArea(p.get('area')) };
  }
  /** The address of a state; defaults left out. A parsed area is written
   *  as it came: its param and code need no encoding. */
  function hashFor(st) {
    var parts = [];
    var a = st && st.area ? parseArea(st.area.param + ':' + st.area.code) : null;
    if (a) parts.push('area=' + a.param + ':' + a.code);
    var k = validKind(st && st.kind);
    if (k !== 'all') parts.push('kind=' + encodeURIComponent(k));
    if (st && st.q) parts.push('q=' + encodeURIComponent(st.q));
    return ROUTE + (parts.length ? '?' + parts.join('&') : '');
  }

  /** #1817: whether the answer's rules (null: none) say the firewall
   *  pass runs. */
  function firewallOn(r) { return !!(r && r.firewall); }

  /** The traffic walk's window from a links badge (0: unlimited); null
   *  when no repeater holds one. */
  function linksHours(badges) {
    var found = null;
    if (badges && typeof badges.forEach === 'function') {
      badges.forEach(function (list) {
        if (found != null) return;
        list.forEach(function (b) { if (found == null && b.kind === 'links') found = Number(b.hours) || 0; });
      });
    }
    return found;
  }

  /* ── DOM ─────────────────────────────────────────────────────────── */

  var view = null;

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // #1751: a name is display only here, so it drops its direction marks
  // (stripDirectionMarks, app.js); the search keeps the stored name.
  function plain(text) {
    return typeof root.stripDirectionMarks === 'function' ? root.stripDirectionMarks(text) : String(text);
  }

  /** One badge as a compact row: its icon, its label in bold and one
   *  short line with its number. "depends" shows its kind name in bold,
   *  as its label already is the number. */
  function rowEl(doc, b) {
    var li = el(doc, 'li', 'badges-row badges-row-' + b.kind);
    li.setAttribute('data-kind', b.kind);
    var ic = NB.kindIcon(doc, b.kind);
    if (ic) li.appendChild(ic);
    var text = el(doc, 'div', 'badges-row-text');
    text.appendChild(el(doc, 'strong', 'badges-row-label', b.kind === 'depends' ? NAMES.depends : NB.label(b)));
    text.appendChild(el(doc, 'span', 'badges-row-num', NB.short(b)));
    li.appendChild(text);
    li.appendChild(NB.wireTip(li, NB.tipEl(doc, b))); // #2082: the first sentence on hover (a computer), text only
    return li;
  }

  /** One repeater's card: its name (a link to the node page), a row per
   *  badge and a closed "Why?" fold with node-badges.js's sentences and
   *  Areas links. */
  function cardEl(doc, c) {
    var li = el(doc, 'li', 'badges-card');
    li.setAttribute('data-pubkey', c.pubkey);
    var h = el(doc, 'h3', 'badges-card-name');
    var a = el(doc, 'a', '', plain(c.name));
    a.setAttribute('href', '#/nodes/' + encodeURIComponent(c.pubkey));
    h.appendChild(a);
    li.appendChild(h);
    var rows = el(doc, 'ul', 'badges-rows');
    rows.setAttribute('aria-label', 'Badges');
    c.badges.forEach(function (b) { rows.appendChild(rowEl(doc, b)); });
    li.appendChild(rows);
    var why = el(doc, 'details', 'badges-why');
    why.appendChild(el(doc, 'summary', '', 'Why?'));
    why.appendChild(NB.whyEl(doc, c.badges));
    li.appendChild(why);
    return li;
  }

  function howEl(doc, cards, badges) {
    var r = NB.rules();
    if (!r) return null;
    var d = el(doc, 'details', 'badges-how');
    d.appendChild(el(doc, 'summary', '', 'How a repeater gets a badge'));
    var dl = el(doc, 'dl', 'badges-how-list');
    var hours = linksHours(badges);
    KINDS.forEach(function (k) {
      var text = NB.rule(k, r, hours);
      if (!text) return; // #1817: firewall off
      dl.appendChild(el(doc, 'dt', '', NAMES[k]));
      dl.appendChild(el(doc, 'dd', '', text));
    });
    d.appendChild(dl);
    return d;
  }

  function writeHash() {
    var next = hashFor(view.st);
    if (root.location && root.location.hash === next) return;
    try { root.history.replaceState(root.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** #1844: the area's name: from the badges, else one the client
   *  already has (the DAGI areas list, looked up without touching the
   *  filter's choice), else its code. */
  function nameOf(area, cards) {
    var n = areaName(cards || [], area);
    if (n) return n;
    var e = null;
    try { e = root.DagiFilter && typeof root.DagiFilter.entryFor === 'function' ? root.DagiFilter.entryFor(area) : null; } catch (err) { e = null; }
    return e && e.name ? String(e.name) : area.code;
  }

  /** #1844: the kind counts for the chosen area (every card without one). */
  function setCounts() {
    var v = view;
    var c = counts(v.cards, v.st.area);
    var p = NB.pending();
    FILTERS.forEach(function (k) { v.counts[k].textContent = p && p.kinds.indexOf(k) >= 0 ? '…' : String(c[k]); });
    return c;
  }

  /** #1844: the area line (its name and the button that removes it) and,
   *  for an area without a badge, the sentence that says so. */
  function drawArea(c) {
    var v = view;
    var a = v.st.area;
    v.area.hidden = !a;
    v.areaNone.hidden = !a || c.all > 0;
    if (!a) return;
    var name = nameOf(a, v.cards);
    v.areaName.textContent = plain(name);
    v.areaClear.setAttribute('aria-label', 'Remove the area ' + plain(name) + ': show all areas');
    var p = NB.pending();
    v.areaNoneText.textContent = 'No repeater holds a badge in ' + plain(name) + (p && p.kinds.length ? ' so far.' : '.');
  }

  /** #1844: drop the area: every area's badges again. The button leaves,
   *  so focus goes to the pressed kind filter, as after "Try again" (not
   *  the search field, which would open a phone's keyboard). */
  function clearArea() {
    var v = view;
    if (!v || !v.st.area) return;
    v.st.area = null;
    writeHash();
    drawArea(setCounts());
    apply();
    v.buttons[v.st.kind].focus();
  }

  /** Shows the cards of the filter, search and area, the filters' state
   *  and the live line; the cards themselves stay. */
  function apply() {
    var v = view;
    if (!v || !v.cards) return;
    FILTERS.forEach(function (k) { v.buttons[k].setAttribute('aria-pressed', String(k === v.st.kind)); });
    var shown = 0;
    v.cards.forEach(function (c, i) {
      var on = shows(c, v.st.kind, v.st.q, v.st.area);
      v.items[i].hidden = !on;
      if (on) shown++;
    });
    // An area without any badge says so itself (areaNone).
    v.none.hidden = shown > 0 || !v.areaNone.hidden;
    // #1948: a filter on a kind that is still being counted says so, not "no match".
    var p = NB.pending();
    var kindPending = p && v.st.kind !== 'all' && p.kinds.indexOf(v.st.kind) >= 0;
    v.none.textContent = kindPending ? NB.pendingNote({ kinds: [v.st.kind], starting: false }, waited(), 'kind') : 'No repeater matches.';
    v.live.textContent = shown + ' of ' + v.cards.length + ' repeater' + (v.cards.length === 1 ? '' : 's') + ' shown.';
  }

  function message(text, retry) {
    var v = view;
    v.controls.hidden = true;
    v.area.hidden = true;
    v.live.textContent = '';
    var p = el(v.doc, 'p', 'badges-message', text);
    var box = el(v.doc, 'div', 'badges-state');
    box.appendChild(p);
    if (retry) {
      var b = el(v.doc, 'button', 'btn badges-retry', 'Try again');
      b.type = 'button';
      b.addEventListener('click', function () { start(true); });
      box.appendChild(b);
    }
    v.body.replaceChildren(box);
    if (retry && v.retryFocus) { v.retryFocus = false; box.lastChild.focus(); }
  }

  /* ── #1948: not counted yet ──────────────────────────────────────── */

  /** How long this page has seen the answer pending (0 when not). */
  function waited() {
    var v = view;
    return v && v.pendingSince ? Math.max(0, Date.now() - v.pendingSince) : 0;
  }

  /** The line for "no repeater holds a badge": the pending line while the
   *  server is still counting, else today's sentence. */
  function emptyLine() {
    var p = NB.pending();
    if (p && p.kinds.length) return NB.pendingNote(p, waited(), p.starting ? '' : 'empty');
    return 'No repeater holds a badge right now.';
  }

  /** The line above the cards that names the kinds still being counted. */
  function noteEl(doc, mode) {
    var p = NB.pending();
    var text = p && p.kinds.length ? NB.pendingNote(p, waited(), mode) : '';
    if (!text) return null;
    var n = el(doc, 'p', 'badges-note text-muted', text);
    n.setAttribute('role', 'note');
    return n;
  }

  // What a redraw must not lose: the open "Why?" folds, the scroll, the
  // focused link or fold of a card.
  function snapshot() {
    var v = view;
    var doc = v.doc;
    var open = [];
    (v.items || []).forEach(function (li, i) {
      var d = li.querySelector && li.querySelector('details.badges-why');
      if (d && d.open && v.cards[i]) open.push(v.cards[i].pubkey);
    });
    var f = doc.activeElement;
    var card = f && f.closest ? f.closest('.badges-card') : null;
    var focus = card ? { pk: card.getAttribute('data-pubkey'), sel: f.tagName === 'SUMMARY' ? 'summary' : f.tagName === 'A' ? 'a' : '' } : null;
    var host = v.body.closest ? v.body.closest('#app') : null;
    return { open: open, focus: focus, winY: root.scrollY || 0, appY: host ? host.scrollTop : 0, host: host };
  }
  function restore(k) {
    var v = view;
    if (!k) return;
    if (k.open.length) {
      v.cards.forEach(function (c, i) {
        if (k.open.indexOf(c.pubkey) >= 0) { var d = v.items[i].querySelector('details.badges-why'); if (d) d.open = true; }
      });
    }
    if (k.focus && k.focus.sel) {
      var i = -1;
      v.cards.some(function (c, j) { if (c.pubkey === k.focus.pk) { i = j; return true; } return false; });
      var t = i >= 0 ? v.items[i].querySelector(k.focus.sel === 'a' ? 'a' : 'summary') : null;
      if (t && !v.items[i].hidden) t.focus({ preventScroll: true });
    }
    if (k.host) k.host.scrollTop = k.appY;
    if (k.winY && root.scrollTo) root.scrollTo(0, k.winY);
  }

  function draw(badges, nodes) {
    var v = view;
    var doc = v.doc;
    // #1817: no Firewall filter while the server does not run its pass
    // (out of the page, not only hidden: it is the group's last button).
    var fwOn = firewallOn(NB.rules());
    var fw = v.buttons.firewall;
    if (fwOn && !fw.parentNode) v.group.appendChild(fw);
    if (!fwOn && fw.parentNode) fw.parentNode.removeChild(fw);
    if (!fwOn && v.st.kind === 'firewall') { v.st.kind = 'all'; writeHash(); }
    var cards = order(merge(badges, nodes));
    if (!cards.length) { message(emptyLine()); return; }
    var keep = snapshot();
    v.cards = cards;
    var ul = el(doc, 'ul', 'badges-list');
    v.items = cards.map(function (card) { var li = cardEl(doc, card); ul.appendChild(li); return li; });
    v.none = el(doc, 'p', 'badges-message badges-none', 'No repeater matches.');
    v.areaNone = el(doc, 'div', 'badges-state badges-area-none');
    v.areaNoneText = el(doc, 'p', 'badges-message', '');
    v.areaNone.appendChild(v.areaNoneText);
    var all = el(doc, 'button', 'btn badges-area-all', 'Show all areas');
    all.type = 'button';
    all.addEventListener('click', clearArea);
    v.areaNone.appendChild(all);
    drawArea(setCounts());
    var frag = [v.areaNone, ul, v.none];
    var note = noteEl(doc, 'ready');
    if (note) frag.unshift(note);
    var how = howEl(doc, cards, badges);
    if (how) frag.push(how);
    v.body.replaceChildren.apply(v.body, frag);
    v.controls.hidden = false;
    apply();
    restore(keep);
    if (v.retryFocus) { v.retryFocus = false; v.buttons[v.st.kind].focus(); }
  }

  function nodeList() {
    var ttl = typeof CLIENT_TTL !== 'undefined' && CLIENT_TTL.nodeList ? CLIENT_TTL.nodeList : 90000;
    if (typeof fetchAllNodes !== 'function') return Promise.reject(new Error('no node list'));
    return fetchAllNodes('', { ttl: ttl }).then(function (r) { return r && r.nodes; });
  }

  /** What to show for the answer: the pending clock, the page, and the
   *  next ask. Returns a Promise when the node list is needed. */
  function show(v, map) {
    var p = NB.pending();
    if (p && p.kinds.length) { if (!v.pendingSince) v.pendingSince = Date.now(); } else v.pendingSince = 0;
    arm(v);
    if (!map.size) { message(emptyLine()); v.sig = sigOf(map, p, true); return null; }
    return nodeList().then(function (nodes) {
      if (view !== v) return;
      if (!Array.isArray(nodes)) throw new Error('no node list');
      v.sig = sigOf(map, p, false);
      draw(map, nodes);
    });
  }

  // Whether an answer differs from what is drawn: the badges, the pending
  // kinds and whether the wait has become long.
  function sigOf(map, p, empty) {
    var parts = [];
    map.forEach(function (list, pk) { parts.push(pk + JSON.stringify(list)); });
    return [p ? p.kinds.join() : '', p && p.starting, waited() >= NB.LONG_MS, empty, parts.join(';')].join('|');
  }

  /** Ask again after a minute while the answer is missing a count: not
   *  once the count is complete, not when the page is left. */
  function arm(v) {
    clearTimeout(v.timer);
    v.timer = null;
    var p = NB.pending();
    if (view !== v || !p || !p.kinds.length) return;
    v.timer = setTimeout(function () { v.timer = null; tick(v); }, NB.PENDING_KEEP_MS);
  }
  function tick(v) {
    if (view !== v) return;
    if (v.doc.hidden) { v.resume = true; return; }
    v.resume = false;
    refresh(v);
  }
  function onVisible() {
    var v = view;
    if (v && v.resume && !v.doc.hidden) { v.resume = false; refresh(v); }
  }

  /** The poll: a new answer redraws only when it differs; a failed one
   *  keeps what is shown and asks again in a minute. */
  function refresh(v) {
    var token = ++v.token;
    NB.load().then(function (map) {
      if (view !== v || token !== v.token) return null;
      if (NB.state() !== 'ok') { arm(v); return null; }
      var p = NB.pending();
      if (v.sig === sigOf(map, p, !map.size)) { arm(v); return null; }
      return show(v, map);
    }).catch(function () {
      if (view === v && token === v.token) arm(v);
    });
  }

  function start(again) {
    var v = view;
    var token = ++v.token;
    v.live.textContent = 'Loading badges…';
    if (again) {
      v.retryFocus = true;
      v.body.replaceChildren(el(v.doc, 'p', 'badges-message', 'Loading badges…'));
    }
    var badges = again ? NB.retry() : NB.load();
    badges.then(function (map) {
      if (view !== v || token !== v.token) return null;
      var st = NB.state();
      if (st === 'off') { message('Badges are switched off on this server.'); return null; }
      if (st !== 'ok') { message('The badges could not be loaded.', true); return null; }
      return show(v, map);
    }).catch(function () {
      if (view === v && token === v.token) message('The badges could not be loaded.', true);
    });
  }

  function init(app) {
    var doc = app.ownerDocument || root.document;
    var st = parse(root.location && root.location.hash);
    var page = el(doc, 'div', 'tools-landing badges-page');
    // The header as Analytics draws it (.analytics-header): room under the
    // heading for its focus frame, and under the block.
    var head = el(doc, 'div', 'tools-header');
    head.appendChild(el(doc, 'h2', '', 'Badges'));
    head.appendChild(el(doc, 'p', 'help-text', 'Repeaters that hold a badge for what they do for the mesh around them, measured by the server. Tap a name to open its node page, or Why? for what a badge means.'));
    page.appendChild(head);

    var controls = el(doc, 'div', 'badges-controls');
    var group = el(doc, 'div', 'badges-filters');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Show badges of one kind');
    var buttons = {}, countEls = {};
    FILTERS.forEach(function (k) {
      var b = el(doc, 'button', 'badges-filter' + (k === 'depends' ? ' badges-filter-depends' : ''));
      b.type = 'button';
      b.setAttribute('data-kind', k);
      b.appendChild(el(doc, 'span', 'badges-filter-name', k === 'all' ? 'All' : NAMES[k]));
      countEls[k] = el(doc, 'span', 'badges-filter-count', '');
      b.appendChild(countEls[k]);
      b.addEventListener('click', function () {
        if (!view) return;
        view.st.kind = k;
        writeHash();
        apply();
      });
      buttons[k] = b;
      group.appendChild(b);
    });
    controls.appendChild(group);
    var lab = el(doc, 'label', 'sr-only', 'Search a repeater or an area');
    lab.setAttribute('for', 'badges-search');
    controls.appendChild(lab);
    var input = el(doc, 'input', 'badges-search');
    input.type = 'search';
    input.id = 'badges-search';
    input.setAttribute('placeholder', 'Search a repeater or an area, e.g. Vejle');
    input.setAttribute('autocomplete', 'off');
    input.value = st.q;
    input.addEventListener('input', function () {
      if (!view) return;
      view.st.q = input.value;
      writeHash();
      apply();
    });
    controls.appendChild(input);
    page.appendChild(controls);

    // #1844: the chosen area, shown with the cards.
    var areaLine = el(doc, 'div', 'badges-area');
    areaLine.hidden = true;
    var areaText = el(doc, 'p', 'badges-area-text', 'Area: ');
    var areaNameEl = el(doc, 'strong', 'badges-area-name', '');
    areaText.appendChild(areaNameEl);
    areaLine.appendChild(areaText);
    var areaClear = el(doc, 'button', 'badges-area-clear');
    areaClear.type = 'button';
    areaClear.appendChild(NB.icon(doc, 'ph-x'));
    areaClear.addEventListener('click', clearArea);
    areaLine.appendChild(areaClear);
    page.appendChild(areaLine);

    var live = el(doc, 'p', 'badges-live text-muted');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    page.appendChild(live);
    var body = el(doc, 'div', 'badges-body');
    page.appendChild(body);
    app.replaceChildren(page);

    view = { doc: doc, st: st, controls: controls, group: group, buttons: buttons, counts: countEls, input: input, live: live, body: body,
      area: areaLine, areaName: areaNameEl, areaClear: areaClear, areaNone: null, areaNoneText: null,
      cards: null, items: [], none: null, token: 0, retryFocus: false, timer: null, resume: false, pendingSince: 0, sig: '' };
    if (doc.addEventListener) doc.addEventListener('visibilitychange', onVisible);
    FILTERS.forEach(function (k) { buttons[k].setAttribute('aria-pressed', String(k === st.kind)); });
    start(false);
  }

  function destroy() {
    if (view) {
      clearTimeout(view.timer);
      if (view.doc.removeEventListener) view.doc.removeEventListener('visibilitychange', onVisible);
    }
    view = null;
  }

  root.BadgesPage = {
    merge: merge, counts: counts, matches: matches, filter: filter, order: order,
    parse: parse, hashFor: hashFor, linksHours: linksHours, inArea: inArea, areaName: areaName, firewallOn: firewallOn, cardEl: cardEl, init: init, destroy: destroy
  };
  if (typeof registerPage === 'function') registerPage('badges-tool', { init: init, destroy: destroy });
})(typeof window !== 'undefined' ? window : this);
