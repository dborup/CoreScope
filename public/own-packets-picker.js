/* === CoreScope — own-packets-picker.js === */
/* #1232 — the "My packets" control, shared by Live and the Packets page:
 * a combobox that picks your node from My Mesh or by search, the "Include
 * possible direct messages" option, and the name bookkeeping the matcher
 * (OwnPackets, own-packets.js) needs to tell a sure name match from a
 * possible one.
 *
 * The page owns the markup (its own ids and classes) and what a change
 * means (the hash, a re-render); this module owns the behaviour. Its
 * dependencies come in through mount(opts): no page globals are read.
 *
 * Requests: at most one /api/nodes/search per picked name (namesakes) and
 * one /api/nodes/<key> per pick whose name is unknown, plus the typeahead's
 * debounced search while the user types. None per packet or per row.
 * Matching: O(1) per packet, see OwnPackets.packetInvolvesOwnNode.
 */
'use strict';

(function () {
  // /api/nodes/search caps its answer at this many rows (SearchNodes in
  // cmd/server/db.go), after the blacklist and hidden names are dropped.
  var NAME_SEARCH_LIMIT = 10;
  var TYPE_DELAY_MS = 200;
  var BLUR_DELAY_MS = 150;

  function own() { return typeof window !== 'undefined' ? window.OwnPackets : null; }

  // The choice a page starts with: a valid ?mine= wins (with its
  // ?possible=1); otherwise the saved one, when the page keeps one.
  // params: { get(name) }; storage: { get(key) } or null.
  function readChoice(params, storage, O) {
    O = O || own();
    var fromHash = params && params.get(O.HASH_PARAM);
    if (O.isPubkey(fromHash)) {
      return { key: fromHash.toLowerCase(), possible: params.get(O.POSSIBLE_PARAM) === '1', fromHash: true };
    }
    if (!storage) return { key: null, possible: false, fromHash: false };
    var saved = null, possible = false;
    try {
      saved = storage.get(O.STORAGE_KEY);
      possible = storage.get(O.POSSIBLE_STORAGE_KEY) === 'true';
    } catch (_) { /* private mode */ }
    return { key: O.isPubkey(saved) ? saved.toLowerCase() : null, possible: possible, fromHash: false };
  }

  // The "maybe" marker of a 1-byte (possible) match, the same on Live's
  // feed and the Packets table. Constant text: no node data in it.
  var MAYBE_CLASS = 'mine-maybe';
  var MAYBE_TITLE = 'Maybe yours: direct messages carry only the first byte of each key';
  var MAYBE_HTML = '<span class="' + MAYBE_CLASS + '" title="' + MAYBE_TITLE + '">maybe</span>';

  // The rows a picker keeps, for a table of REST rows (decoded_json, read
  // through decodedOf, which caches the parse per row). Each kept row gets
  // its match in row._mineMatch, for the "maybe" marker. O(rows), O(1) each;
  // no allocation per row beyond the result array.
  function filterRows(rows, picker, decodedOf) {
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var m = picker.matchPayload(decodedOf(row), '');
      if (m) { row._mineMatch = m; out.push(row); }
    }
    return out;
  }

  // The hash params for a choice, in order: [[name, value]], '' to drop.
  function hashParams(node, possible, O) {
    O = O || own();
    return [
      [O.HASH_PARAM, node ? node.public_key : ''],
      [O.POSSIBLE_PARAM, node && possible ? '1' : '']
    ];
  }

  /* opts:
   *   els        { wrap, input, dropdown, clearBtn, possibleRow, possibleCb }
   *   classes    { option, active, group, key, hidden } (CSS class names)
   *   idPrefix   prefix of the option ids (aria-activedescendant)
   *   fetchJson  (url) -> Promise of the parsed body, or null when not ok
   *   myNodes    () -> [{ pubkey, name }] (My Mesh)
   *   isAlive    () -> false once the page is left (async answers dropped)
   *   storage    { get, set, remove } or null: where the choice is saved
   *   initial    { key, possible } (readChoice)
   *   nodes      the page's node list, or null (setNodes later)
   *   onChange   (why) -> void after a pick, a clear, the option or a
   *              namesake answer; why is 'pick' | 'clear' | 'possible' |
   *              'names'. The page syncs its hash and re-filters.
   *   onPicked   () -> void after a user pick (Live reveals the option row)
   *   onOpen     () -> void when the list opens
   *   keepFocusOnEnter  true: a pick made with Enter leaves the keyboard
   *              focus in the field, the list closed (#2134, the Prefix
   *              Tool); a mouse pick or a tap still lets go of it
   *   OwnPackets the matcher module (tests); window.OwnPackets otherwise
   */
  function mount(opts) {
    var O = opts.OwnPackets || own();
    var els = opts.els;
    var cls = opts.classes || {};
    var hiddenCls = cls.hidden || 'hidden';
    var isAlive = opts.isAlive || function () { return true; };
    var fetchJson = opts.fetchJson;
    var storage = opts.storage || null;
    var onChange = opts.onChange || function () {};

    var node = null;          // { public_key, name }
    var possible = false;
    var names = O.createNameIndex(opts.nodes || []);
    var nameLookup = null;    // the key whose name was asked for
    var namesakes = null;     // { name, keys, unsure, pending }
    // The matcher's options, one object kept in step (no allocation per row).
    var matchOpts = { includePossible: false, names: names };

    function save(k, v) {
      if (!storage) return;
      try { if (v == null) storage.remove(k); else storage.set(k, String(v)); } catch (_) { /* quota */ }
    }

    // The current name of `key`: the node list, then My Mesh.
    function nameFor(key) {
      var k = String(key || '').toLowerCase();
      var known = names.nameOf(k);
      if (known) return known;
      try {
        var list = opts.myNodes ? opts.myNodes() : [];
        for (var i = 0; i < list.length; i++) {
          if (String(list[i].pubkey).toLowerCase() === k) return list[i].name || '';
        }
      } catch (_) { /* storage */ }
      return '';
    }

    function applyNamesakes() {
      var ns = namesakes;
      if (!ns) return;
      for (var i = 0; i < ns.keys.length; i++) names.add(ns.keys[i], ns.name);
      names.markUnsure(ns.name, ns.unsure);
    }

    // The page's node list may be scoped or capped, and a channel message
    // is not, so it cannot prove a name unique. One unscoped search per
    // name adds every namesake; a full page may hide one, so the name is
    // then "unsure" (its matches only possible). Unsure until answered.
    function lookupNamesakes(name) {
      if (!name || (namesakes && namesakes.name === name)) return;
      var entry = { name: name, keys: [], unsure: true, pending: true };
      namesakes = entry;
      applyNamesakes();
      fetchJson('/api/nodes/search?q=' + encodeURIComponent(name)).then(function (d) {
        if (!isAlive() || namesakes !== entry || !d) return;
        var ans = O.namesakesFromSearch(d.nodes, name, NAME_SEARCH_LIMIT);
        entry.keys = ans.keys;
        entry.unsure = ans.unsure;
        entry.pending = false;
        applyNamesakes();
        onChange('names');
      }).catch(function () { /* stays unsure: the name matches only as possible */ });
    }

    // After a pick, a node-list update or an advert: the node's name may
    // have become known or changed. Without one, one /api/nodes/<key>.
    function refreshName() {
      if (!node) return;
      var key = node.public_key;
      var name = nameFor(key);
      if (name) {
        if (name !== node.name) { node.name = name; updateUI(); }
        lookupNamesakes(name);
        return;
      }
      if (node.name) { lookupNamesakes(node.name); return; }
      if (nameLookup === key) return;
      nameLookup = key;
      fetchJson('/api/nodes/' + encodeURIComponent(key)).then(function (d) {
        var nm = d && d.node && d.node.name;
        if (!isAlive() || !node || node.public_key !== key || !nm) return;
        node.name = nm;
        updateUI();
        lookupNamesakes(nm);
      }).catch(function () { /* stays nameless: exact and 1-byte matches still work */ });
    }

    function updateUI() {
      var on = !!node;
      if (els.wrap) els.wrap.classList.toggle('is-active', on);
      var input = els.input;
      if (input && document.activeElement !== input) {
        input.value = on ? (node.name || node.public_key.slice(0, 8)) : '';
      }
      if (els.clearBtn) els.clearBtn.hidden = !on;
      if (els.possibleRow) els.possibleRow.hidden = !on;
      if (els.possibleCb) els.possibleCb.checked = possible;
    }

    // key null clears. silent: no onChange (the page's restore).
    function set(key, name, silent) {
      node = key && O.isPubkey(key)
        ? { public_key: key.toLowerCase(), name: nameFor(key) || name || '' }
        : null;
      save(O.STORAGE_KEY, node ? node.public_key : null);
      updateUI();
      refreshName();
      if (!silent) onChange(node ? 'pick' : 'clear');
    }

    function setPossible(on, silent) {
      possible = !!on;
      matchOpts.includePossible = possible;
      save(O.POSSIBLE_STORAGE_KEY, possible);
      updateUI();
      if (!silent) onChange('possible');
    }

    // --- the combobox ---
    var input = els.input, dropdown = els.dropdown;
    var activeIdx = -1;
    var searchSeq = 0;
    var typeTimer = 0;
    function isCurrent(seq) { return isAlive() && seq === searchSeq && document.activeElement === input; }
    function options() { return dropdown.querySelectorAll('.' + cls.option); }

    function hideList() {
      searchSeq++;
      dropdown.classList.add(hiddenCls);
      dropdown.textContent = '';
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-activedescendant', '');
      activeIdx = -1;
    }

    // Blur first: updateUI leaves a focused input's text alone. byEnter
    // with keepFocusOnEnter: the focus comes back once the name is written,
    // without opening the list again (#2134).
    var refocusing = false;
    function pickKey(key, name, byEnter) {
      hideList();
      input.blur();
      set(key, name);
      if (byEnter && opts.keepFocusOnEnter && isAlive()) {
        refocusing = true;
        try { input.focus({ preventScroll: true }); } finally { refocusing = false; }
      }
      if (opts.onPicked) opts.onPicked();
    }

    // groups: [{ title, nodes: [{ public_key, name }] }]; DOM only, no HTML.
    function showList(groups, emptyText) {
      dropdown.textContent = '';
      activeIdx = -1;
      var n = 0;
      groups.forEach(function (g) {
        if (!g.nodes.length) return;
        var head = document.createElement('div');
        head.className = cls.group;
        head.setAttribute('role', 'presentation');
        head.textContent = g.title;
        dropdown.appendChild(head);
        g.nodes.forEach(function (nd) {
          var opt = document.createElement('div');
          opt.className = cls.option;
          opt.id = opts.idPrefix + (n++);
          opt.setAttribute('role', 'option');
          opt.dataset.key = nd.public_key;
          opt.dataset.name = nd.name || '';
          opt.textContent = nd.name || nd.public_key.slice(0, 8);
          var pk = document.createElement('span');
          pk.className = cls.key;
          pk.textContent = nd.public_key.slice(0, 8);
          opt.appendChild(pk);
          // mousedown runs before the input's blur closes the list.
          opt.addEventListener('mousedown', function (ev) { ev.preventDefault(); pickKey(opt.dataset.key, opt.dataset.name); });
          dropdown.appendChild(opt);
        });
      });
      if (!n) {
        var empty = document.createElement('div');
        empty.className = cls.group;
        empty.textContent = emptyText;
        dropdown.appendChild(empty);
      }
      dropdown.classList.remove(hiddenCls);
      input.setAttribute('aria-expanded', 'true');
      if (opts.onOpen) opts.onOpen();
    }

    function myMeshMatching(q) {
      var list = [];
      try { list = opts.myNodes ? opts.myNodes() : []; } catch (_) { /* storage */ }
      var lq = q.toLowerCase();
      return list
        .filter(function (e) { return O.isPubkey(e.pubkey); })
        .map(function (e) { return { public_key: e.pubkey.toLowerCase(), name: nameFor(e.pubkey) || e.name || '' }; })
        .filter(function (e) { return !lq || e.name.toLowerCase().indexOf(lq) >= 0 || e.public_key.indexOf(lq) === 0; });
    }

    function suggest(q) {
      var seq = ++searchSeq;
      var mine = myMeshMatching(q);
      showList([{ title: 'My Mesh', nodes: mine }],
        q ? 'Searching…' : 'My Mesh is empty: type a name to search');
      if (!q) return;
      var have = new Set(mine.map(function (e) { return e.public_key; }));
      function done(found) {
        if (!isCurrent(seq)) return;
        showList([{ title: 'My Mesh', nodes: mine }, { title: 'Search', nodes: found }], 'No matching node');
      }
      fetchJson('/api/nodes/search?q=' + encodeURIComponent(q)).then(function (data) {
        done(((data && data.nodes) || [])
          .filter(function (nd) { return O.isPubkey(nd.public_key) && !have.has(nd.public_key.toLowerCase()); })
          .map(function (nd) { return { public_key: nd.public_key.toLowerCase(), name: nd.name || '' }; }));
      }).catch(function () { done([]); });
    }

    input.addEventListener('focus', function () { if (refocusing) return; input.select(); suggest(''); });
    input.addEventListener('input', function () {
      // The listed options belong to the old text: Enter must not pick them.
      searchSeq++;
      activeIdx = -1;
      Array.prototype.forEach.call(options(), function (o) { o.remove(); });
      clearTimeout(typeTimer);
      // Only while the input still has the focus: a blur or a pick inside
      // the delay must not reopen the list.
      typeTimer = setTimeout(function () {
        if (isAlive() && document.activeElement === input) suggest(input.value.trim());
      }, TYPE_DELAY_MS);
    });
    input.addEventListener('keydown', function (e) {
      var list = options();
      if (e.key === 'Enter') {
        e.preventDefault();
        var q = input.value.trim();
        if (activeIdx >= 0 && list[activeIdx]) pickKey(list[activeIdx].dataset.key, list[activeIdx].dataset.name, true);
        else if (O.isPubkey(q)) pickKey(q.toLowerCase(), '', true);
        else if (list.length === 1) pickKey(list[0].dataset.key, list[0].dataset.name, true);
        return;
      }
      if (e.key === 'Escape') { hideList(); input.blur(); return; }
      if (!list.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      e.preventDefault();
      activeIdx = e.key === 'ArrowDown' ? Math.min(activeIdx + 1, list.length - 1) : Math.max(activeIdx - 1, 0);
      Array.prototype.forEach.call(list, function (o, i) {
        o.classList.toggle(cls.active, i === activeIdx);
        o.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
      });
      input.setAttribute('aria-activedescendant', list[activeIdx].id);
      if (list[activeIdx].scrollIntoView) list[activeIdx].scrollIntoView({ block: 'nearest' });
    });
    input.addEventListener('blur', function () {
      searchSeq++;
      // Slight delay so a tap on an option registers first.
      setTimeout(function () { if (isAlive()) { hideList(); updateUI(); } }, BLUR_DELAY_MS);
    });
    if (els.clearBtn) els.clearBtn.addEventListener('click', function () { set(null); });
    if (els.possibleCb) els.possibleCb.addEventListener('change', function () { setPossible(els.possibleCb.checked); });

    // Restore, without onChange: the page applies the initial state itself.
    var initial = opts.initial || {};
    possible = !!initial.possible;
    matchOpts.includePossible = possible;
    if (initial.key) set(initial.key, '', true);
    else updateUI();
    if (storage && initial.fromHash) save(O.POSSIBLE_STORAGE_KEY, possible);

    return {
      node: function () { return node; },
      possible: function () { return possible; },
      // The strongest match of one packet / one hash group, or null.
      match: function (pkt) { return node ? O.packetInvolvesOwnNode(pkt, node, matchOpts) : null; },
      matchGroup: function (packets) { return node ? O.groupInvolvesOwnNode(packets, node, matchOpts) : null; },
      matchPayload: function (payload, type) { return node ? O.payloadInvolvesOwnNode(payload, type, node, matchOpts) : null; },
      // A new node list: one index rebuild, O(nodes), per update.
      setNodes: function (list) {
        names = O.createNameIndex(list || []);
        matchOpts.names = names;
        applyNamesakes();
        refreshName();
      },
      // A live advert's key and name: O(1).
      noteAdvert: function (pubKey, name) {
        names.add(pubKey, name);
        if (node && node.public_key === String(pubKey).toLowerCase()) refreshName();
      },
      set: function (key, name, silent) { set(key, name, silent); },
      setPossible: setPossible,
      hashParams: function () { return hashParams(node, possible, O); },
      // For E2E: whether the namesake check has answered, and its verdict.
      state: function () {
        if (!node) return null;
        var ns = namesakes && namesakes.name === node.name ? namesakes : null;
        return { public_key: node.public_key, name: node.name, possible: possible,
          namesakesChecked: !!ns && !ns.pending, nameUnsure: !!ns && ns.unsure };
      }
    };
  }

  var api = {
    NAME_SEARCH_LIMIT: NAME_SEARCH_LIMIT,
    MAYBE_CLASS: MAYBE_CLASS,
    MAYBE_TITLE: MAYBE_TITLE,
    MAYBE_HTML: MAYBE_HTML,
    readChoice: readChoice,
    hashParams: hashParams,
    filterRows: filterRows,
    mount: mount
  };
  if (typeof window !== 'undefined') window.OwnPacketsPicker = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
