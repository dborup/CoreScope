/* channel-suggestions.js — the Channels page's suggested channels (#1326 M4).
 *
 * The rows are /api/known-channels entries with source "meshguide": the
 * hand-made channels of the operator's copy of meshguide.dk's chat list,
 * with place, scope and usage (cmd/server/meshguide_*.go). Every field comes
 * from a third-party file: rows are built with createElement and
 * textContent only, never an HTML string.
 *
 * Pure helpers plus a DOM builder that takes its document, so the unit test
 * (test-issue-1326-channel-suggestions.js) runs it on a fake DOM. channels.js
 * owns the fetch, the state and the "+ Add" click (its delegated
 * data-action="ch-known-add" handler).
 *
 * #1326 M5: the Home area card shows the same rows for its area (forArea,
 * buildAreaList); home.js asks for them with areaPath, the request the
 * Channels page's ?suggest= makes.
 */
(function (root) {
  'use strict';

  // The server's own rule for a meshguide name (meshguide_chats.go); a row
  // that does not match is not offered, whatever the server sent.
  var NAME_RE = /^#[a-z0-9-]{1,31}$/;
  var SUGGEST_RE = /^(kommune|postnr|landsdel|dkregion):[0-9A-Za-z]{1,10}$/;

  function isSuggestion(e) {
    return !!e && e.source === 'meshguide' && typeof e.channel === 'string' && NAME_RE.test(e.channel);
  }

  // split(entries) → {suggestions, catalogue}: the meshguide rows apart from
  // the community catalogue's entries (#1323), each in server order.
  function split(entries) {
    var out = { suggestions: [], catalogue: [] };
    if (!Array.isArray(entries)) return out;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e) continue;
      if (e.source === 'meshguide') { if (isSuggestion(e)) out.suggestions.push(e); }
      else out.catalogue.push(e);
    }
    return out;
  }

  // parseSuggest(v) → the ?suggest= area as the server's ?area= takes it,
  // or '' when it is not one.
  function parseSuggest(v) {
    v = v == null ? '' : String(v);
    return SUGGEST_RE.test(v) ? v : '';
  }

  // pickAdd(v, suggestions) → the ?add= name when it is exactly one of the
  // current suggestions, else ''. Anything else is ignored.
  function pickAdd(v, suggestions) {
    if (typeof v !== 'string' || !Array.isArray(suggestions)) return '';
    for (var i = 0; i < suggestions.length; i++) {
      if (suggestions[i] && suggestions[i].channel === v) return v;
    }
    return '';
  }

  // order(suggestions, areaEntries) → {area, rest}: the suggestions that the
  // ?area= answer lists, in its order, then the others. A name the area
  // answer has but the full list lacks is left out.
  function order(suggestions, areaEntries) {
    var byName = Object.create(null), inArea = Object.create(null);
    var out = { area: [], rest: [] };
    (suggestions || []).forEach(function (e) { byName[e.channel] = e; });
    (Array.isArray(areaEntries) ? areaEntries : []).forEach(function (a) {
      var e = a && byName[a.channel];
      if (e && !inArea[e.channel]) { inArea[e.channel] = true; out.area.push(e); }
    });
    (suggestions || []).forEach(function (e) { if (!inArea[e.channel]) out.rest.push(e); });
    return out;
  }

  function windowText(days) {
    if (days >= 7) return 'in ' + days + ' days';
    if (days > 1) return 'in the last ' + days + ' days';
    return 'in the last day';
  }

  // usageText(u, formatAgo) → how much the channel is used, from the server's
  // usage {messages, days, lastHeard}.
  function usageText(u, formatAgo) {
    if (!u) return 'Not counted yet';
    var n = Number(u.messages) || 0;
    var days = Number(u.days) || 0;
    if (n <= 0) return days > 0 ? 'No messages heard here ' + windowText(days) : 'No messages heard here yet';
    var s = n + (n === 1 ? ' message ' : ' messages ') + windowText(days);
    if (u.lastHeard && typeof formatAgo === 'function') s += ' · last heard ' + formatAgo(String(u.lastHeard));
    return s;
  }

  // methodText(u) → which check gave the number, in plain words; '' when
  // nothing was counted or the method is not one the server documents.
  var METHOD_TEXT = {
    'decoded': 'Counted from decoded messages',
    'mac': 'Counted by check value',
    'decoded+mac': 'Counted from decoded messages and by check value'
  };
  function methodText(u) {
    return (u && Object.prototype.hasOwnProperty.call(METHOD_TEXT, u.method)) ? METHOD_TEXT[u.method] : '';
  }
  var CHECK_NOTE = 'Check value: the message\'s 2-byte check value matches the key of this public name; nothing is decrypted.';
  var METHOD_TITLE = 'Decoded: this server decoded the message under this channel name. ' + CHECK_NOTE;
  // countedByCheck(e) → whether the row's method line says "check value".
  function countedByCheck(e) {
    var u = e && e.usage;
    return !!u && Number(u.messages) > 0 && (u.method === 'mac' || u.method === 'decoded+mac');
  }

  function placeText(e) {
    if (e && e.national) return 'Whole country';
    return e && e.place ? String(e.place) : '';
  }

  // isOpen(stored, ownCount) → whether the block starts open: as the visitor
  // last left it, else open only for a visitor with no own channels.
  function isOpen(stored, ownCount) {
    if (stored === 'true') return false;
    if (stored === 'false') return true;
    return !(ownCount > 0);
  }

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // buildRow(doc, entry, {added, formatAgo, addHref}) → one suggestion row.
  // With addHref (the Home card, #1326 M5) "+ Add" is a link to the
  // Channels page's ?add=, else the Channels page's own button.
  function buildRow(doc, entry, opts) {
    opts = opts || {};
    var name = String(entry.channel);
    var row = el(doc, 'div', 'ch-suggest-row');
    row.setAttribute('data-suggest-channel', name);
    var info = el(doc, 'div', 'ch-suggest-info');
    info.appendChild(el(doc, 'div', 'ch-suggest-name', name));
    var sub = [placeText(entry), entry.scope ? String(entry.scope) : ''].filter(Boolean).join(' · ');
    if (sub) info.appendChild(el(doc, 'div', 'ch-suggest-sub', sub));
    info.appendChild(el(doc, 'div', 'ch-suggest-usage', usageText(entry.usage, opts.formatAgo)));
    var how = (entry.usage && Number(entry.usage.messages) > 0) ? methodText(entry.usage) : '';
    if (how) {
      var m = el(doc, 'div', 'ch-suggest-method', how);
      m.setAttribute('title', METHOD_TITLE);
      info.appendChild(m);
    }
    row.appendChild(info);
    if (opts.added) {
      row.appendChild(el(doc, 'span', 'ch-suggest-added', 'Added'));
    } else if (opts.addHref) {
      row.appendChild(addLink(doc, name, opts.addHref, '+ Add'));
    } else {
      var btn = el(doc, 'button', 'ch-known-add-btn ch-suggest-add', '+ Add');
      btn.type = 'button';
      btn.setAttribute('data-action', 'ch-known-add');
      btn.setAttribute('data-channel', name);
      btn.setAttribute('aria-label', 'Add ' + name + ' to my channels');
      row.appendChild(btn);
    }
    return row;
  }

  // #1326 M5: the Home area card's list. The rows are the Channels page's
  // ?area= answer (one request format, areaPath); "+ Add" goes to the
  // Channels page's ?add=, which adds a listed suggestion once.
  var AREA_ROWS = 8; // rows on the card (rule 8: a constant for now)

  function areaPath(area) { return '/known-channels?area=' + encodeURIComponent(area); }
  function addHref(name) { return '#/channels?add=' + encodeURIComponent(name); }

  function addLink(doc, name, href, text) {
    var a = el(doc, 'a', 'ch-suggest-add ch-suggest-add-link', text);
    a.href = href;
    a.setAttribute('aria-label', 'Add ' + name + ' to my channels');
    return a;
  }

  // 0: a town channel (one kommune), 1: regional (more, or a landsdel or
  // region match), 2: national.
  function areaGroup(e) {
    if (e.national) return 2;
    return Array.isArray(e.kommuner) && e.kommuner.length === 1 ? 0 : 1;
  }

  // forArea(entries) → {rows, national}: the valid suggestions of an ?area=
  // answer, town channels then regional (the most used first, else in the
  // server's order), at most AREA_ROWS; the national ones apart, in order.
  function forArea(entries) {
    var s = split(entries).suggestions;
    var out = { rows: [], national: [] };
    var ranked = [];
    for (var i = 0; i < s.length; i++) {
      var g = areaGroup(s[i]);
      if (g === 2) out.national.push(s[i]);
      else ranked.push({ e: s[i], g: g, n: (s[i].usage && Number(s[i].usage.messages)) || 0, i: i });
    }
    ranked.sort(function (a, b) { return (a.g - b.g) || (b.n - a.n) || (a.i - b.i); });
    for (var j = 0; j < ranked.length && j < AREA_ROWS; j++) out.rows.push(ranked[j].e);
    return out;
  }

  // areaGroups(snap) → forArea of an ?area= answer, or null (no list) when
  // the answer does not say the meshguide file is loaded (a missing or
  // refused file answers entries: [] with kept 0) or its entries are not a
  // list (review F3): "No local channel" is only for a loaded file.
  function areaGroups(snap) {
    var mg = snap && snap.meshguide;
    if (!mg || !(Number(mg.kept) > 0) || !Array.isArray(snap.entries)) return null;
    return forArea(snap.entries);
  }

  // buildAreaList(doc, opts) → the card's "Channels here" section. opts:
  // title, titleId (the heading's id, which labels the section), rows,
  // national, empty (the text when rows is empty),
  // nationalLabel, allText, allHref, added (Set of saved names), formatAgo.
  // Each national channel is a two-tap menu: the first tap opens it, the
  // second adds.
  function buildAreaList(doc, opts) {
    var added = opts.added || new Set();
    var box = el(doc, 'section', 'ch-suggest-area');
    var h = el(doc, 'h4', 'ch-suggest-area-title', opts.title);
    if (opts.titleId) {
      h.id = opts.titleId;
      box.setAttribute('aria-labelledby', opts.titleId);
    }
    box.appendChild(h);
    var rows = opts.rows || [];
    if (!rows.length && opts.empty) box.appendChild(el(doc, 'p', 'ch-suggest-empty', opts.empty));
    for (var i = 0; i < rows.length; i++) {
      var name = String(rows[i].channel);
      box.appendChild(buildRow(doc, rows[i], { added: added.has(name), formatAgo: opts.formatAgo, addHref: addHref(name) }));
    }
    var national = opts.national || [];
    if (national.length) {
      var line = el(doc, 'div', 'ch-suggest-national');
      line.appendChild(el(doc, 'span', 'ch-suggest-national-label', opts.nationalLabel));
      for (var k = 0; k < national.length; k++) {
        var e = national[k];
        var n = String(e.channel);
        var item = el(doc, 'details', 'ch-suggest-national-item');
        item.setAttribute('data-suggest-channel', n);
        item.appendChild(el(doc, 'summary', 'ch-suggest-national-name', n));
        var menu = el(doc, 'div', 'ch-suggest-national-menu');
        menu.appendChild(el(doc, 'span', 'ch-suggest-usage', usageText(e.usage, opts.formatAgo)));
        if (added.has(n)) menu.appendChild(el(doc, 'span', 'ch-suggest-added', 'Added'));
        else menu.appendChild(addLink(doc, n, addHref(n), '+ Add ' + n));
        item.appendChild(menu);
        line.appendChild(item);
      }
      box.appendChild(line);
    }
    // As on the Channels page (review N3): the check value in visible text.
    var counted = rows.concat(national).some(countedByCheck);
    if (counted) box.appendChild(el(doc, 'p', 'ch-suggest-note', CHECK_NOTE));
    var all = el(doc, 'a', 'ch-suggest-all', opts.allText);
    all.href = opts.allHref;
    box.appendChild(all);
    return box;
  }

  // buildBlock(doc, opts) → the collapsible "Suggested channels" section.
  // opts: title, rows, added (Set of saved names), open, limit (0 = all),
  // formatAgo, onToggle(open), onShowAll(). Rows are built only while open.
  function buildBlock(doc, opts) {
    var rows = opts.rows || [];
    var added = opts.added || new Set();
    var limit = opts.limit > 0 ? opts.limit : 0;
    var open = !!opts.open;
    var built = false;

    var block = el(doc, 'div', 'ch-section ch-section-suggested');
    block.setAttribute('data-section', 'suggested');
    var toggle = el(doc, 'button', 'ch-section-header ch-section-toggle ch-suggest-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', 'chSuggestedBody');
    var caret = el(doc, 'span', 'ch-section-caret');
    caret.setAttribute('aria-hidden', 'true');
    toggle.appendChild(caret);
    toggle.appendChild(el(doc, 'span', 'ch-suggest-title', ' ' + opts.title + ' (' + rows.length + ')'));
    var body = el(doc, 'div', 'ch-section-body ch-suggest-body');
    body.id = 'chSuggestedBody';
    block.appendChild(toggle);
    block.appendChild(body);

    // The check value is explained in one visible line under the rows, so
    // touch and keyboard users can read it too (review N3); rows and
    // "Show all" go above it.
    var note = null;
    for (var n = 0; n < rows.length && !note; n++) {
      if (countedByCheck(rows[n])) note = el(doc, 'p', 'ch-suggest-note', CHECK_NOTE);
    }
    function put(node) { if (note) body.insertBefore(node, note); else body.appendChild(node); }
    // addRows(from, to) → the first new "+ Add" button, or null.
    function addRows(from, to) {
      var firstBtn = null;
      for (var i = from; i < to; i++) {
        var isAdded = added.has(rows[i].channel);
        var row = buildRow(doc, rows[i], { added: isAdded, formatAgo: opts.formatAgo });
        put(row);
        if (!firstBtn && !isAdded) firstBtn = row.lastChild;
      }
      return firstBtn;
    }
    function build() {
      if (built) return;
      built = true;
      if (note) body.appendChild(note);
      var first = limit && rows.length > limit ? limit : rows.length;
      addRows(0, first);
      if (first < rows.length) {
        var more = el(doc, 'button', 'ch-suggest-more', 'Show all ' + rows.length);
        more.type = 'button';
        more.addEventListener('click', function () {
          body.removeChild(more);
          var btn = addRows(first, rows.length);
          // The button is gone: focus the first new row's "+ Add", or the
          // header when every new row is already added (review N1).
          (btn || toggle).focus();
          if (typeof opts.onShowAll === 'function') opts.onShowAll();
        });
        put(more);
      }
    }
    function setOpen(v) {
      open = v;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      caret.textContent = open ? '▾' : '▸';
      body.hidden = !open;
      if (open) build();
    }
    toggle.addEventListener('click', function () {
      setOpen(!open);
      if (typeof opts.onToggle === 'function') opts.onToggle(open);
    });
    setOpen(open);
    return block;
  }

  root.ChannelSuggestions = {
    split: split,
    parseSuggest: parseSuggest,
    pickAdd: pickAdd,
    order: order,
    usageText: usageText,
    methodText: methodText,
    placeText: placeText,
    isOpen: isOpen,
    buildRow: buildRow,
    buildBlock: buildBlock,
    AREA_ROWS: AREA_ROWS,
    areaPath: areaPath,
    addHref: addHref,
    forArea: forArea,
    areaGroups: areaGroups,
    buildAreaList: buildAreaList
  };
})(window);
