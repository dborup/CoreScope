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

  // buildRow(doc, entry, {added, formatAgo}) → one suggestion row.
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
    buildBlock: buildBlock
  };
})(window);
