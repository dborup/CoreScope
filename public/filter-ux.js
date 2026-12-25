/* filter-ux.js — Wireshark-style filter UX (issue #966)
 *
 * Owns:
 *   - Help popover (filter syntax, fields, operators, examples)
 *   - Autocomplete dropdown (field names, operators, type/route values, payload.*)
 *   - Right-click context menu on packet table cells → "Filter by this value"
 *   - Saved-filter dropdown (localStorage, with starter defaults)
 *
 * Pure-logic helpers (SavedFilters, buildCellFilterClause, appendClauseToExpr)
 * are unit-tested in test-packet-filter-ux.js. DOM glue is exercised by
 * test-filter-ux-e2e.js (Playwright).
 */
(function() {
  'use strict';

  var LS_KEY = 'corescope_saved_filters_v1';

  // ── Saved filters store ────────────────────────────────────────────────
  var DEFAULT_FILTERS = [
    { name: 'Adverts only',                expr: 'type == ADVERT',        builtin: true },
    { name: 'Channel traffic',             expr: 'type == GRP_TXT',       builtin: true },
    { name: 'Direct messages',             expr: 'type == TXT_MSG',       builtin: true },
    { name: 'Strong signal (SNR > 5)',     expr: 'snr > 5',               builtin: true },
    { name: 'Multi-hop (hops > 1)',        expr: 'hops > 1',              builtin: true },
    { name: 'Repeater adverts',            expr: 'type == ADVERT && payload.flags.repeater == true', builtin: true },
    { name: 'Recent (last 5 min)',         expr: 'age < 5m',              builtin: true },
  ];

  function _getStore() {
    try {
      var raw = window.localStorage.getItem(LS_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }
  function _setStore(arr) {
    try { window.localStorage.setItem(LS_KEY, JSON.stringify(arr)); } catch (e) {}
  }

  // #342 M1: limits for saved filters that cross the customizer Export/Import
  // file. An imported file is untrusted, so only these shapes get in.
  var MAX_NAME_CHARS = 64;
  var MAX_EXPR_BYTES = 500;
  var MAX_FILTERS = 200;

  function _utf8Bytes(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }
  function _charCount(s) {
    // Code points, so an emoji counts once.
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) i++;
      n++;
    }
    return n;
  }

  // Keep only user filters with a string name (1-64 characters) and a string
  // expression (1-500 UTF-8 bytes), never a built-in starter, the first of a
  // repeated name, and at most max (default 200). Returns fresh { name, expr }
  // objects.
  function _sanitize(arr, max) {
    if (!Array.isArray(arr)) return [];
    if (max == null) max = MAX_FILTERS;
    var out = [];
    var seen = Object.create(null); // no prototype, so '__proto__' is a plain key
    for (var i = 0; i < arr.length && out.length < max; i++) {
      var f = arr[i];
      if (!f || typeof f !== 'object' || Array.isArray(f) || f.builtin === true) continue;
      var name = f.name, expr = f.expr;
      if (typeof name !== 'string' || typeof expr !== 'string') continue;
      var nc = _charCount(name);
      if (nc < 1 || nc > MAX_NAME_CHARS) continue;
      var eb = _utf8Bytes(expr);
      if (eb < 1 || eb > MAX_EXPR_BYTES) continue;
      if (seen[name]) continue;
      seen[name] = true;
      out.push({ name: name, expr: expr });
    }
    return out;
  }
  function _sameList(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i].name !== b[i].name || a[i].expr !== b[i].expr) return false;
    }
    return true;
  }

  // A stored user filter that has string fields but is over the limits, so
  // it stays out of an export.
  function _isTooLong(f) {
    return !!f && typeof f === 'object' && f.builtin !== true &&
      typeof f.name === 'string' && typeof f.expr === 'string' &&
      (_charCount(f.name) > MAX_NAME_CHARS || _utf8Bytes(f.expr) > MAX_EXPR_BYTES);
  }
  // Names of the user's stored filters that an import of arr would delete or
  // change. Mirrors importUser(): nothing when the file has no valid filter,
  // or when its list equals the exportable one (that import writes nothing).
  function _importLosses(arr) {
    var clean = _sanitize(arr);
    var store = _getStore();
    if (!clean.length || _sameList(clean, _sanitize(store))) return [];
    var incoming = Object.create(null);
    for (var i = 0; i < clean.length; i++) incoming[clean[i].name] = clean[i].expr;
    var out = [], listed = Object.create(null);
    for (var j = 0; j < store.length; j++) {
      var f = store[j];
      if (!f || typeof f.name !== 'string' || f.builtin === true || listed[f.name]) continue;
      if (incoming[f.name] === f.expr) continue;
      listed[f.name] = true;
      out.push(f.name);
    }
    return out;
  }
  // A user-typed name as one short line of plain text for a dialog or a
  // notice: control, line and bidi characters become spaces, and a name over
  // max characters (code points) is cut with an ellipsis.
  var NAME_SHOWN_CHARS = 40;
  function _plainName(s) {
    var flat = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ');
    var chars = Array.from ? Array.from(flat) : flat.split('');
    return chars.length > NAME_SHOWN_CHARS ? chars.slice(0, NAME_SHOWN_CHARS).join('') + '\u2026' : flat;
  }
  // "a, b, c, d, e and 2 more"
  function _nameList(names) {
    var shown = names.slice(0, 5).map(_plainName).join(', ');
    return names.length > 5 ? shown + ' and ' + (names.length - 5) + ' more' : shown;
  }

  var SavedFilters = {
    defaults: function() { return DEFAULT_FILTERS.slice(); },
    sanitize: function(arr) { return _sanitize(arr); },
    maxFilters: MAX_FILTERS,
    importLosses: _importLosses,
    nameList: _nameList,
    // Names of the user's filters that are too long to go in an export.
    tooLong: function() {
      return _getStore().filter(_isTooLong).map(function(f) { return f.name; });
    },
    // #1499: how many of the user's filters would go in an export but for
    // the 200 it holds.
    overLimit: function() {
      return Math.max(0, _sanitize(_getStore(), Infinity).length - MAX_FILTERS);
    },
    // The user's own filters for an export: name and expr only.
    exportUser: function() { return _sanitize(_getStore()); },
    // Replace the user's filters with an imported list, as an import does
    // for favorites. A list with nothing valid changes nothing, and the
    // unchanged list (a customizer read → write round trip) is not
    // rewritten, so a stored filter over the limits survives theme edits.
    // Returns the number of filters in the imported list.
    importUser: function(arr) {
      var clean = _sanitize(arr);
      if (!clean.length) return 0;
      if (_sameList(clean, _sanitize(_getStore()))) return clean.length;
      var now = Date.now();
      _setStore(clean.map(function(f) { return { name: f.name, expr: f.expr, ts: now }; }));
      return clean.length;
    },
    list: function() {
      // Defaults first, then user filters (deduped by name — user wins on collision)
      var user = _getStore();
      var userNames = {};
      for (var i = 0; i < user.length; i++) userNames[user[i].name] = true;
      var defaults = DEFAULT_FILTERS.filter(function(d) { return !userNames[d.name]; });
      return defaults.concat(user);
    },
    save: function(name, expr) {
      if (!name || !expr) return;
      var user = _getStore();
      var idx = -1;
      for (var i = 0; i < user.length; i++) { if (user[i].name === name) { idx = i; break; } }
      var entry = { name: name, expr: expr, ts: Date.now() };
      if (idx >= 0) user[idx] = entry; else user.push(entry);
      _setStore(user);
    },
    delete: function(name) {
      var user = _getStore();
      _setStore(user.filter(function(f) { return f.name !== name; }));
    },
  };

  // ── Right-click filter clause builders ─────────────────────────────────
  // Numeric strings stay unquoted; identifiers from TYPE_VALUES/ROUTE_VALUES
  // stay unquoted; everything else gets double-quoted.
  function _isNumericString(s) {
    if (typeof s !== 'string') return false;
    return /^-?\d+(\.\d+)?$/.test(s.trim());
  }
  function _isBareIdentifier(s) {
    return typeof s === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(s);
  }
  function buildCellFilterClause(field, value, op) {
    op = op || '==';
    if (value == null) value = '';
    var v = String(value);
    var rendered;
    if (op === 'contains' || op === 'starts_with' || op === 'ends_with') {
      // String-only ops: always quote
      rendered = '"' + v.replace(/"/g, '\\"') + '"';
    } else if (_isNumericString(v)) {
      rendered = v;
    } else if (_isBareIdentifier(v)) {
      rendered = v;
    } else {
      rendered = '"' + v.replace(/"/g, '\\"') + '"';
    }
    return field + ' ' + op + ' ' + rendered;
  }
  function appendClauseToExpr(expr, clause) {
    if (!expr || !expr.trim()) return clause;
    return expr.trim() + ' && ' + clause;
  }

  // ── DOM glue (only runs in browser, after init()) ──────────────────────
  var _ctxMenu = null;

  function _h(tag, attrs, html) {
    var el = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'style') el.setAttribute('style', attrs[k]);
      else if (k.indexOf('data-') === 0) el.setAttribute(k, attrs[k]);
      else el[k] = attrs[k];
    }
    if (html != null) el.innerHTML = html;
    return el;
  }
  // #1751: the shared escapeHtml of app.js, which also drops a name's
  // direction marks; exact=true keeps them for a value that is read back.
  // The body below only runs without app.js, as in unit tests.
  function _esc(s, exact) {
    if (typeof window !== 'undefined' && typeof window.escapeHtml === 'function') return window.escapeHtml(s, exact === true);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function _buildHelpHtml() {
    var PF = window.PacketFilter;
    var rows = (PF.FIELDS || []).map(function(f) {
      return '<tr><td class="fux-mono">' + _esc(f.name) + '</td><td>' + _esc(f.desc) + '</td></tr>';
    }).join('');
    var ops = (PF.OPERATORS || []).map(function(o) {
      return '<tr><td class="fux-mono">' + _esc(o.op) + '</td><td>' + _esc(o.desc) +
             '</td><td class="fux-mono">' + _esc(o.example) + '</td></tr>';
    }).join('');
    var examples = [
      'type == ADVERT',
      'type == GRP_TXT && size > 50',
      'payload.name contains "Gilroy"',
      'payload.flags.repeater == true',
      'snr > 5 && rssi > -90',
      'hops < 2',
      'observer == "Dorrington" && type == ADVERT',
      '(type == ADVERT || type == ACK) && snr > 0',
      'age < 1h',
      'time after "2025-01-01"',
    ].map(function(e) { return '<li class="fux-mono">' + _esc(e) + '</li>'; }).join('');
    return [
      // NOTE(#1122): "Filter syntax" heading is provided by the popover header;
      // do NOT repeat it here or the panel renders the label twice.
      '<p>Wireshark-style boolean expressions over packet fields. Combine with <code>&amp;&amp;</code>, <code>||</code>, <code>!</code>, and parentheses. Strings are case-insensitive. Tip: append <code>?filter=…</code> to the URL to share a filter.</p>',
      '<h4>Fields</h4>',
      '<table class="fux-table"><thead><tr><th>Name</th><th>Description</th></tr></thead><tbody>' + rows + '</tbody></table>',
      '<h4>Operators</h4>',
      '<table class="fux-table"><thead><tr><th>Op</th><th>Meaning</th><th>Example</th></tr></thead><tbody>' + ops + '</tbody></table>',
      '<h4>Examples</h4>',
      '<ul class="fux-examples">' + examples + '</ul>',
      '<h4>Tips</h4>',
      '<ul class="fux-examples">',
      '<li>Right-click any cell in the packet table to add a clause for that value.</li>',
      '<li>Type a partial field name to autocomplete; Tab/Enter accepts, Esc dismisses.</li>',
      '<li>Save commonly-used expressions via the <svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star"/></svg> Save button — they appear in the Saved dropdown.</li>',
      '</ul>',
    ].join('');
  }

  function _showHelp() {
    var existing = document.getElementById('filterHelpPopover');
    if (existing) {
      // Toggle: also remove the backdrop wrapper if present
      var wrap = existing.closest('.modal-overlay');
      (wrap || existing).remove();
      return;
    }
    // #1122: Render as a real centered modal inside .modal-overlay so the
    // help panel never floats over the packet table rows.
    var overlay = _h('div', { class: 'modal-overlay fux-help-overlay', role: 'presentation' });
    var pop = _h('div', { id: 'filterHelpPopover', class: 'modal fux-popover', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Filter syntax help' });
    pop.innerHTML =
      '<div class="fux-popover-header"><strong>Filter syntax</strong>' +
      '<button type="button" class="fux-popover-close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div>' +
      '<div class="fux-popover-body">' + _buildHelpHtml() + '</div>';
    overlay.appendChild(pop);
    document.body.appendChild(overlay);
    // #1124 (MAJOR-2): focus management. Save the trigger so we can restore
    // focus on close, then move focus to the close button. Trap Tab cycles
    // inside the modal until it closes.
    var trigger = document.activeElement;
    var closeBtn = pop.querySelector('.fux-popover-close');
    function _focusables() {
      return Array.prototype.slice.call(pop.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      ));
    }
    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      // Restore focus to the original trigger if still in the DOM.
      if (trigger && typeof trigger.focus === 'function' && document.body.contains(trigger)) {
        try { trigger.focus(); } catch (e) {}
      }
    }
    function onKey(ev) {
      if (ev.key === 'Escape') { close(); return; }
      if (ev.key !== 'Tab') return;
      var f = _focusables();
      if (!f.length) { ev.preventDefault(); return; }
      var first = f[0], last = f[f.length - 1];
      var active = document.activeElement;
      if (ev.shiftKey) {
        if (active === first || !pop.contains(active)) { last.focus(); ev.preventDefault(); }
      } else {
        if (active === last || !pop.contains(active)) { first.focus(); ev.preventDefault(); }
      }
    }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function(ev) {
      // Click on backdrop (not inside the modal) closes
      if (ev.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    // Move focus to the close button (first interactive element).
    try { closeBtn.focus(); } catch (e) {}
  }

  // ── Autocomplete ───────────────────────────────────────────────────────
  // #1625: the list opens on focus, so Tab must not always take a suggestion
  // or the box is a keyboard trap (WCAG 2.1.2). Tab takes the selected
  // suggestion only when the person moved to it with the arrow keys, or typed
  // and the caret ends a partly typed word; otherwise Tab moves on.
  // Shift+Tab always goes back.
  function tabAcceptsSuggestion(s) {
    if (!s || s.shiftKey || !(s.sel >= 0)) return false;
    return !!s.navigated || (!!s.typed && s.caret > s.replaceStart);
  }

  function _wireAutocomplete(input) {
    var dd = _h('div', { id: 'filterAcDropdown', class: 'fux-ac-dropdown', role: 'listbox' });
    dd.style.display = 'none';
    input.parentNode.appendChild(dd);
    var sel = -1, items = [];
    // typed: the person typed in the box since it got focus or since the
    // last accepted suggestion. navigated: they moved in the open list.
    var typed = false, navigated = false;

    function _gatherPayloadKeys() {
      // Best-effort: scan the first ~50 visible packets for decoded_json keys
      var keys = {};
      try {
        var rows = document.querySelectorAll('#pktTable tbody tr');
        for (var r = 0; r < rows.length && r < 50; r++) {
          var dj = rows[r].getAttribute('data-decoded');
          if (!dj) continue;
          var obj = JSON.parse(dj);
          for (var k in obj) keys[k] = true;
        }
      } catch (e) {}
      return Object.keys(keys);
    }

    function close() { dd.style.display = 'none'; sel = -1; items = []; input.removeAttribute('aria-activedescendant'); }
    function render() {
      if (!items.length) { close(); return; }
      dd.innerHTML = items.map(function(it, i) {
        return '<div class="fux-ac-item' + (i === sel ? ' active' : '') + '" id="fux-ac-' + i +
          '" role="option" data-idx="' + i + '">' +
          '<span class="fux-ac-val">' + _esc(it.value) + '</span>' +
          (it.desc ? '<span class="fux-ac-desc">' + _esc(it.desc) + '</span>' : '') +
          '</div>';
      }).join('');
      dd.style.display = 'block';
      if (sel >= 0) input.setAttribute('aria-activedescendant', 'fux-ac-' + sel);
    }
    function accept(idx) {
      if (!items[idx]) return;
      var rs = items._replaceStart, re = items._replaceEnd;
      var val = items[idx].value;
      var v = input.value;
      var newVal = v.slice(0, rs) + val + v.slice(re);
      var caret = rs + val.length;
      // Append space + helpful next char for fields (so user can type op)
      if (items[idx].kind === 'field') { newVal = newVal.slice(0, caret) + ' ' + newVal.slice(caret); caret++; }
      input.value = newVal;
      input.setSelectionRange(caret, caret);
      close();
      typed = false; // the next Tab moves on unless the person types again
      // Trigger filter recompile
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function refresh() {
      var PF = window.PacketFilter;
      if (!PF || !PF.suggest) return close();
      var caret = input.selectionStart || 0;
      var r = PF.suggest(input.value, caret, { payloadKeys: _gatherPayloadKeys() });
      items = (r && r.suggestions) ? r.suggestions.slice(0, 12) : [];
      items._replaceStart = r ? r.replaceStart : 0;
      items._replaceEnd = r ? r.replaceEnd : 0;
      items._caret = caret;
      sel = items.length ? 0 : -1;
      navigated = false;
      render();
    }
    // Only the person's own input counts as typing: a value set by code
    // (an accepted suggestion, a saved filter, right-click) is not trusted.
    input.addEventListener('input', function(ev) { if (ev.isTrusted) typed = true; refresh(); });
    // Back in the box within the 150 ms: the list just opened again stays.
    var closing = 0;
    input.addEventListener('focus', function() { clearTimeout(closing); typed = false; refresh(); });
    input.addEventListener('blur', function() { closing = setTimeout(close, 150); });
    input.addEventListener('keydown', function(ev) {
      if (dd.style.display === 'none') return;
      if (ev.key === 'ArrowDown') { sel = (sel + 1) % items.length; navigated = true; render(); ev.preventDefault(); }
      else if (ev.key === 'ArrowUp') { sel = (sel - 1 + items.length) % items.length; navigated = true; render(); ev.preventDefault(); }
      else if (ev.key === 'Tab') {
        if (tabAcceptsSuggestion({ sel: sel, shiftKey: ev.shiftKey, typed: typed, navigated: navigated,
          caret: items._caret, replaceStart: items._replaceStart })) { accept(sel); ev.preventDefault(); }
      } else if (ev.key === 'Enter') {
        if (sel >= 0) { accept(sel); ev.preventDefault(); }
      } else if (ev.key === 'Escape') { close(); ev.preventDefault(); }
    });
    dd.addEventListener('mousedown', function(ev) {
      var target = ev.target.closest('.fux-ac-item');
      if (!target) return;
      ev.preventDefault();
      accept(parseInt(target.getAttribute('data-idx'), 10));
    });
  }

  // ── Right-click context menu ───────────────────────────────────────────
  function _showContextMenu(x, y, field, value) {
    if (_ctxMenu) { _ctxMenu.remove(); _ctxMenu = null; }
    var input = document.getElementById('packetFilterInput');
    if (!input) return;
    var menu = _h('div', { id: 'filterContextMenu', class: 'fux-ctx-menu', role: 'menu' });
    var ops = [
      { label: 'Filter ' + field + ' == "' + value + '"',  op: '==' },
      { label: 'Filter ' + field + ' != "' + value + '"',  op: '!=' },
      { label: 'Filter ' + field + ' contains "' + value + '"', op: 'contains' },
    ];
    menu.innerHTML = ops.map(function(o, i) {
      return '<button type="button" class="fux-ctx-item" data-idx="' + i + '" role="menuitem">' + _esc(o.label) + '</button>';
    }).join('');
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    document.body.appendChild(menu);
    _ctxMenu = menu;
    menu.addEventListener('click', function(ev) {
      var btn = ev.target.closest('.fux-ctx-item');
      if (!btn) return;
      var op = ops[parseInt(btn.getAttribute('data-idx'), 10)].op;
      var clause = buildCellFilterClause(field, value, op);
      input.value = appendClauseToExpr(input.value, clause);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      menu.remove(); _ctxMenu = null;
    });
    function dismiss(ev) {
      if (_ctxMenu && !_ctxMenu.contains(ev.target)) { _ctxMenu.remove(); _ctxMenu = null;
        document.removeEventListener('mousedown', dismiss);
        document.removeEventListener('keydown', escDismiss);
      }
    }
    function escDismiss(ev) { if (ev.key === 'Escape') dismiss({ target: document.body }); }
    setTimeout(function() {
      document.addEventListener('mousedown', dismiss);
      document.addEventListener('keydown', escDismiss);
    }, 0);
  }

  function _wireContextMenu() {
    // Delegated listener on the table — extracts field+value from data-* attrs.
    var tbl = document.getElementById('pktTable');
    if (!tbl) return;
    tbl.addEventListener('contextmenu', function(ev) {
      var cell = ev.target.closest('td[data-filter-field]');
      if (!cell) return;
      var field = cell.getAttribute('data-filter-field');
      var value = cell.getAttribute('data-filter-value');
      if (!field || value == null || value === '') return;
      ev.preventDefault();
      _showContextMenu(ev.pageX, ev.pageY, field, value);
    });
  }

  // ── Saved filters dropdown ─────────────────────────────────────────────
  var _docClick = null;
  function _removeDocClick() {
    if (_docClick) { document.removeEventListener('click', _docClick); _docClick = null; }
  }
  // Called by packets.js destroy(): takes the outside-click listener off document.
  function destroy() { _removeDocClick(); }

  function _renderSavedDropdown(container, input) {
    var savedIconHtml = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg>';
    var caretIconHtml = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-caret-down"/></svg>';
    var btn = _h('button', { type: 'button', class: 'fux-saved-trigger', id: 'filterSavedTrigger', title: 'Saved filters' }, savedIconHtml + ' Saved ' + caretIconHtml);
    var menu = _h('div', { class: 'fux-saved-menu hidden', id: 'filterSavedMenu', role: 'menu' });
    container.appendChild(btn);
    container.appendChild(menu);

    function build() {
      var list = SavedFilters.list();
      var rows = list.map(function(f, i) {
        var del = f.builtin ? '' :
          '<button type="button" class="fux-saved-del" data-name="' + _esc(f.name, true) + '" title="Delete"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>';
        return '<div class="fux-saved-item" data-idx="' + i + '">' +
          '<span class="fux-saved-name">' + _esc(f.name) + '</span>' +
          '<span class="fux-saved-expr fux-mono">' + _esc(f.expr) + '</span>' +
          del + '</div>';
      }).join('');
      menu.innerHTML =
        '<div class="fux-saved-header">Saved filters</div>' +
        rows +
        '<div class="fux-saved-footer">' +
        '<button type="button" id="filterSaveCurrent" class="fux-saved-save">＋ Save current expression</button>' +
        '</div>';
    }

    btn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      build();
      menu.classList.toggle('hidden');
    });
    // #995: one module-level outside-click handler, pointed at the current
    // menu. Re-arming drops the previous visit's listener first, so repeated
    // Packets visits never stack listeners (or pin detached menus).
    _removeDocClick();
    _docClick = function(ev) {
      if (!menu.contains(ev.target) && ev.target !== btn) menu.classList.add('hidden');
    };
    document.addEventListener('click', _docClick);
    menu.addEventListener('click', function(ev) {
      var del = ev.target.closest('.fux-saved-del');
      if (del) {
        SavedFilters.delete(del.getAttribute('data-name'));
        build();
        ev.stopPropagation();
        return;
      }
      if (ev.target.id === 'filterSaveCurrent') {
        var expr = (input.value || '').trim();
        if (!expr) { alert('Type a filter expression first.'); return; }
        var name = prompt('Name this filter:', '');
        if (name && name.trim()) {
          SavedFilters.save(name.trim(), expr);
          build();
        }
        return;
      }
      var item = ev.target.closest('.fux-saved-item');
      if (item) {
        var list = SavedFilters.list();
        var f = list[parseInt(item.getAttribute('data-idx'), 10)];
        if (f) {
          input.value = f.expr;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          menu.classList.add('hidden');
        }
      }
    });
  }

  // ── Init: idempotent, called by packets.js after filter input renders ──
  function init() {
    var input = document.getElementById('packetFilterInput');
    if (!input || input.dataset.fuxInit === '1') return;
    input.dataset.fuxInit = '1';

    // Help icon + saved-filters dropdown — injected next to the input
    var wrap = input.parentNode;
    if (wrap) {
      var bar = document.getElementById('filterUxBar');
      if (!bar) {
        bar = _h('div', { id: 'filterUxBar', class: 'fux-bar' });
        var helpBtn = _h('button', { type: 'button', class: 'fux-help-btn', id: 'filterHelpBtn',
          'aria-label': 'Filter syntax help', title: 'Filter syntax help' }, 'ⓘ Help');
        helpBtn.addEventListener('click', _showHelp);
        bar.appendChild(helpBtn);
        _renderSavedDropdown(bar, input);
        wrap.appendChild(bar);
      }
    }

    _wireAutocomplete(input);
    _wireContextMenu();
  }

  var _exports = {
    SavedFilters: SavedFilters,
    buildCellFilterClause: buildCellFilterClause,
    appendClauseToExpr: appendClauseToExpr,
    init: init,
    destroy: destroy,
    tabAcceptsSuggestion: tabAcceptsSuggestion, // #1625, exposed for unit tests
    _showHelp: _showHelp, // exposed for E2E
  };
  if (typeof window !== 'undefined') window.FilterUX = _exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = _exports;
})();
