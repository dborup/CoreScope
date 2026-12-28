/* === CoreScope — badges-page.js (Tools › Fun › Badges, #1834) ===
 *
 * Which repeaters hold a badge (#1780): one compact card per repeater with
 * its name (a link to the node page), one row per badge (icon, label in
 * bold, one short line with its number: node-badges.js short) and a closed
 * "Why?" fold with node-badges.js's sentences, filters by kind with counts, a
 * search on the name and every area name, and how a repeater gets each
 * badge. Address: #/tools/badges?kind=<kind>&q=<text>.
 *
 * Data: the one GET /api/analytics/node-badges answer of node-badges.js
 * (its cache, labels, sentences, icons, names and rules) and the bulk
 * node list the app already pages in (fetchAllNodes) for the names. A
 * pubkey without a visible node gets no card and is not counted, so a
 * hidden or blacklisted repeater is never shown or hinted at. Nothing is
 * asked per repeater.
 *
 * Drawing: the cards are built once per answer, in their order (most
 * badges first, "depends" not counted, then the name); a filter or a
 * search only sets `hidden` on them, so the search field is never rebuilt
 * and keeps its focus and caret. Every text goes in through textContent.
 * Cost: O(cards x areas) per keystroke, a few hundred cards at most.
 *
 * The pure parts (merge, counts, matches, filter, order, parse, hashFor,
 * linksHours) are exported for test-badges-page.js (vm.createContext).
 */
'use strict';

(function (root) {
  var ROUTE = '#/tools/badges';
  var NB = root.NodeBadges;
  var KINDS = NB.KINDS;
  var NAMES = NB.NAMES;
  var FILTERS = ['all'].concat(KINDS);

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

  function has(card, kind) {
    return card.badges.some(function (b) { return b.kind === kind; });
  }

  /** The filters' counts, for every card (not the search). */
  function counts(cards) {
    var c = { all: cards.length };
    KINDS.forEach(function (k) { c[k] = 0; });
    cards.forEach(function (card) { KINDS.forEach(function (k) { if (has(card, k)) c[k]++; }); });
    return c;
  }

  /** Whether card holds the search text in its name or an area name. */
  function matches(card, q) {
    var s = norm(q);
    return !s || (card.text != null ? card.text : lower(card.name)).indexOf(s) >= 0;
  }

  /** Whether card is shown for the filter kind and the search text. */
  function shows(card, kind, q) {
    var k = validKind(kind);
    return (k === 'all' || has(card, k)) && matches(card, q);
  }
  function filter(cards, kind, q) {
    return cards.filter(function (c) { return shows(c, kind, q); });
  }

  // "depends" says a second path is missing: a responsibility, not a prize.
  function prizes(card) {
    return card.badges.filter(function (b) { return b.kind !== 'depends'; }).length;
  }
  function byName(a, b) {
    var c = typeof a.name.localeCompare === 'function' ? a.name.localeCompare(b.name, 'da', { sensitivity: 'base' }) : 0;
    return c || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0);
  }
  /** Most badges first ("depends" not counted), then the name; a copy. */
  function order(cards) {
    return cards.slice().sort(function (a, b) { return (prizes(b) - prizes(a)) || byName(a, b); });
  }

  /** The page's state from its address. */
  function parse(hash) {
    var h = String(hash || '');
    var i = h.indexOf('?');
    var p = new URLSearchParams(i >= 0 ? h.slice(i + 1) : '');
    return { kind: validKind(p.get('kind') || 'all'), q: p.get('q') || '' };
  }
  /** The address of a state; defaults left out. */
  function hashFor(st) {
    var parts = [];
    var k = validKind(st && st.kind);
    if (k !== 'all') parts.push('kind=' + encodeURIComponent(k));
    if (st && st.q) parts.push('q=' + encodeURIComponent(st.q));
    return ROUTE + (parts.length ? '?' + parts.join('&') : '');
  }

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
      dl.appendChild(el(doc, 'dt', '', NAMES[k]));
      dl.appendChild(el(doc, 'dd', '', NB.rule(k, r, hours)));
    });
    d.appendChild(dl);
    return d;
  }

  function writeHash() {
    var next = hashFor(view.st);
    if (root.location && root.location.hash === next) return;
    try { root.history.replaceState(root.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** Shows the cards of the filter and search, the filters' state and the
   *  live line; the cards themselves stay. */
  function apply() {
    var v = view;
    if (!v || !v.cards) return;
    FILTERS.forEach(function (k) { v.buttons[k].setAttribute('aria-pressed', String(k === v.st.kind)); });
    var shown = 0;
    v.cards.forEach(function (c, i) {
      var on = shows(c, v.st.kind, v.st.q);
      v.items[i].hidden = !on;
      if (on) shown++;
    });
    v.none.hidden = shown > 0;
    v.live.textContent = shown + ' of ' + v.cards.length + ' repeater' + (v.cards.length === 1 ? '' : 's') + ' shown.';
  }

  function message(text, retry) {
    var v = view;
    v.controls.hidden = true;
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

  function draw(badges, nodes) {
    var v = view;
    var doc = v.doc;
    var cards = order(merge(badges, nodes));
    if (!cards.length) { message('No repeater holds a badge right now.'); return; }
    v.cards = cards;
    var c = counts(cards);
    FILTERS.forEach(function (k) { v.counts[k].textContent = String(c[k]); });
    var ul = el(doc, 'ul', 'badges-list');
    v.items = cards.map(function (card) { var li = cardEl(doc, card); ul.appendChild(li); return li; });
    v.none = el(doc, 'p', 'badges-message badges-none', 'No repeater matches.');
    var frag = [ul, v.none];
    var how = howEl(doc, cards, badges);
    if (how) frag.push(how);
    v.body.replaceChildren.apply(v.body, frag);
    v.controls.hidden = false;
    apply();
    if (v.retryFocus) { v.retryFocus = false; v.buttons[v.st.kind].focus(); }
  }

  function nodeList() {
    var ttl = typeof CLIENT_TTL !== 'undefined' && CLIENT_TTL.nodeList ? CLIENT_TTL.nodeList : 90000;
    if (typeof fetchAllNodes !== 'function') return Promise.reject(new Error('no node list'));
    return fetchAllNodes('', { ttl: ttl }).then(function (r) { return r && r.nodes; });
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
      if (!map.size) { message('No repeater holds a badge right now.'); return null; }
      return nodeList().then(function (nodes) {
        if (view !== v || token !== v.token) return;
        if (!Array.isArray(nodes)) throw new Error('no node list');
        draw(map, nodes);
      });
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
    var head = el(doc, 'div', 'badges-header');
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

    var live = el(doc, 'p', 'badges-live text-muted');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    page.appendChild(live);
    var body = el(doc, 'div', 'badges-body');
    page.appendChild(body);
    app.replaceChildren(page);

    view = { doc: doc, st: st, controls: controls, buttons: buttons, counts: countEls, input: input, live: live, body: body,
      cards: null, items: [], none: null, token: 0, retryFocus: false };
    FILTERS.forEach(function (k) { buttons[k].setAttribute('aria-pressed', String(k === st.kind)); });
    start(false);
  }

  function destroy() { view = null; }

  root.BadgesPage = {
    merge: merge, counts: counts, matches: matches, filter: filter, order: order,
    parse: parse, hashFor: hashFor, linksHours: linksHours, cardEl: cardEl, init: init, destroy: destroy
  };
  if (typeof registerPage === 'function') registerPage('badges-tool', { init: init, destroy: destroy });
})(typeof window !== 'undefined' ? window : this);
