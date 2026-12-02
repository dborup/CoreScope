/* === CoreScope — scope-member-filter.js (live side of a member-set filter) === */
'use strict';

/**
 * #990: a member-set filter (?area= today, the DAGI params in #740 M3b) keeps
 * the packets whose sender is a member of the selection. The server applies
 * it to /api/packets (filterPacketsPrepared and packetWhere, cmd/server), but
 * live WebSocket packets never pass that query, so a page that appends them
 * checks them here by the same rule.
 *
 * create({ fetchMembers, keyOf, emptyMatchesAll }) keeps one selection:
 *   fetchMembers(key)  a Promise of the selection's member public keys. It is
 *                      called once per change of selection, never per packet.
 *   keyOf(item)        the item's sender key ('' for none), e.g.
 *                      p => advertSender(getParsedDecoded(p)).
 *   emptyMatchesAll    what a selection with no member means. Area: true, as
 *                      the server's areaMemberSet then returns nil and filters
 *                      nothing. DAGI (#740 M2): false, an empty set matches
 *                      nothing.
 *
 * The instance:
 *   setScope(key)  selects key ('' for none). The same key again fetches
 *                  nothing, unless its last load failed. Resolves when loaded.
 *   accepts(item)  O(1). True with no selection. False while the set loads or
 *                  after a failed load: a packet is never shown unchecked.
 *                  Otherwise the sender must be a member; no sender is no
 *                  member.
 *   ready()        whether accepts() answers from a loaded set (or there is
 *                  no selection).
 *   empty()        whether a selection's set loaded with no member (#1055
 *                  M2 F3: an Area then filters nothing).
 *   scope()        the selected key.
 *
 * Several filters combine by requiring every accepts(), as the server ANDs
 * Area and DAGI (scopeNodes).
 *
 * #1055 M1: createScopes({ fetchAllNodes, keyOf }) is that pair, the Area and
 * the DAGI selection, for any page that checks live packets (Packets today,
 * Live in M2):
 *   fetchAllNodes(query)  app.js fetchAllNodes: a Promise of { nodes }. The
 *                         members are asked for with geoFilter=0, because
 *                         the server's packet rule ignores geo_filter, which
 *                         /api/nodes applies by default.
 *   keyOf(p)              the packet's sender key, normally
 *                         p => packetSender(p, getParsedDecoded).
 * It gives:
 *   syncArea(key)    the ?area= value ('' for none). Empty means everything.
 *   syncDagi(query)  DagiFilter.queryString(), '' until the code is checked.
 *                    Empty means nothing (dagiMembershipSnapshot.matching).
 *   accepts(p)       Area AND DAGI; true for a scope never selected.
 *   areaReady(), dagiReady()  ready() of each scope.
 *   areaEmpty()      the Area's set loaded with no member, so it passes
 *                    everything (emptyMatchesAll).
 * Each scope is created on its first selection, so a page with no selection
 * keeps no set.
 *
 * advertsOnlyNotice({ area, dagi, loading, areaEmpty }) is the line a page
 * shows while either filter is on: only ADVERTs name their sender, so only
 * they can pass. Packets shows it for DAGI; Live (#1055 M2) for Area and
 * DAGI. '' for none. Live also passes (#1055 M2 review F1/F3):
 *   loading    a member set is not loaded (in flight, or failed and waiting
 *              for a retry): no packet is shown until it loads.
 *   areaEmpty  the Area has no member, so it filters nothing: the line names
 *              only the filters that still filter.
 *
 * advertsOnlyShort(sel) is that line in a few words ("Adverts only"), for
 * Live's one-line notice (#1055 owner report); '' where the line is ''.
 *
 * packetSender(p, parseRow) is the shared sender key for both packet shapes:
 * a Live-shaped packet (a WS message or a replay packet) carries a parsed
 * decoded.payload; a row-shaped one (/api/packets, the Packets WS rows) only
 * decoded_json, which parseRow (packet-helpers.js getParsedDecoded) parses.
 */
(function () {
  // The server's sender rule: the decoded public_key, else pubKey, as a
  // string. Only ADVERTs name their sender, so any other packet has none.
  function advertSender(decoded) {
    if (!decoded || typeof decoded !== 'object') return '';
    var pk = typeof decoded.public_key === 'string' ? decoded.public_key : '';
    if (!pk && typeof decoded.pubKey === 'string') pk = decoded.pubKey;
    return pk;
  }

  function create(opts) {
    var fetchMembers = opts.fetchMembers;
    var keyOf = opts.keyOf;
    var emptyMatchesAll = !!opts.emptyMatchesAll;
    var scope = '';
    var members = null;   // Set of the selection's members; null while loading or after a failure
    var loading = null;   // the load in flight for scope
    var generation = 0;   // only the latest setScope() installs its set

    function setScope(key) {
      key = key || '';
      if (key === scope && (!key || members || loading)) return loading || Promise.resolve();
      var gen = ++generation;
      scope = key;
      members = null;
      loading = null;
      if (!key) return Promise.resolve();
      var request;
      try { request = Promise.resolve(fetchMembers(key)); } catch (e) { request = Promise.reject(e); }
      loading = request.then(function (list) {
        if (gen !== generation) return;
        members = new Set(list || []);
        loading = null;
      }, function () {
        if (gen !== generation) return;
        loading = null; // members stays null: drop packets until a retry loads
      });
      return loading;
    }

    function accepts(item) {
      if (!scope) return true;
      if (!members) return false;
      if (!members.size) return emptyMatchesAll;
      var pk = keyOf(item);
      return !!pk && members.has(pk);
    }

    return {
      setScope: setScope,
      accepts: accepts,
      ready: function () { return !scope || !!members; },
      empty: function () { return !!scope && !!members && !members.size; },
      scope: function () { return scope; },
    };
  }

  function packetSender(p, parseRow) {
    if (!p || typeof p !== 'object') return '';
    var d = p.decoded;
    var payload = d && typeof d === 'object' && d.payload && typeof d.payload === 'object' ? d.payload : null;
    if (!payload && typeof parseRow === 'function') payload = parseRow(p);
    return advertSender(payload);
  }

  function filterName(area, dagi) {
    return area && dagi ? 'Area and Danish-area filters' : dagi ? 'Danish-area filter' : 'Area filter';
  }

  function advertsOnlyNotice(sel) {
    var area = !!(sel && sel.area);
    var dagi = !!(sel && sel.dagi);
    if (!area && !dagi) return '';
    if (sel.loading) {
      return filterName(area, dagi) + ': loading the member nodes; no packet is shown until they load.';
    }
    if (area && sel.areaEmpty) {
      if (!dagi) return 'Area filter: no node with a position lies in the selected area, so it does not filter the feed.';
      area = false;
    }
    return filterName(area, dagi) + ': only adverts are shown, because other packets do not name their sender.';
  }

  // #1055 owner report: advertsOnlyNotice's state in a few words, for a
  // page that shows one line and the full text on request. The trigger
  // beside it names the filter; '' where advertsOnlyNotice is ''.
  function advertsOnlyShort(sel) {
    var area = !!(sel && sel.area);
    var dagi = !!(sel && sel.dagi);
    if (!area && !dagi) return '';
    if (sel.loading) return 'Loading member nodes\u2026';
    if (area && sel.areaEmpty && !dagi) return 'Empty area: not filtering';
    return 'Adverts only';
  }

  function createScopes(opts) {
    var fetchAllNodes = opts.fetchAllNodes;
    var keyOf = opts.keyOf;
    var area = null;
    var dagi = null;

    function members(query) {
      // A malformed answer throws here, which counts as a failed load.
      return fetchAllNodes(query + '&geoFilter=0').then(function (r) {
        return r.nodes.map(function (n) { return n.public_key; });
      });
    }

    function syncArea(key) {
      key = key || '';
      if (!area) {
        if (!key) return Promise.resolve();
        area = create({
          fetchMembers: function (k) { return members('&area=' + encodeURIComponent(k)); },
          keyOf: keyOf,
          emptyMatchesAll: true,
        });
      }
      return area.setScope(key);
    }

    function syncDagi(query) {
      query = query || '';
      if (!dagi) {
        if (!query) return Promise.resolve();
        dagi = create({ fetchMembers: members, keyOf: keyOf, emptyMatchesAll: false });
      }
      return dagi.setScope(query);
    }

    function accepts(p) {
      return (!area || area.accepts(p)) && (!dagi || dagi.accepts(p));
    }

    return {
      syncArea: syncArea,
      syncDagi: syncDagi,
      accepts: accepts,
      areaReady: function () { return !area || area.ready(); },
      dagiReady: function () { return !dagi || dagi.ready(); },
      areaEmpty: function () { return !!area && area.empty(); },
    };
  }

  window.ScopeMemberFilter = {
    create: create,
    createScopes: createScopes,
    advertSender: advertSender,
    packetSender: packetSender,
    advertsOnlyNotice: advertsOnlyNotice,
    advertsOnlyShort: advertsOnlyShort,
  };
})();
