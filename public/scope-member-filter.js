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
 *   has(key)       accepts() for a node key instead of a packet (#1040
 *                  M2): O(1), the same answers while loading and empty.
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
 *   hasMember(key)   a node key is in both selections (each scope's
 *                    has()); for Live's kiosk Moments (#1040 M2).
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
 * advertsOnlyShort(sel) is that line in a few words that name the rule
 * ("From the area: adverts only"), for Live's one-line notice (#1055 owner
 * report); '' where the line is ''.
 *
 * packetSender(p, parseRow) is the shared sender key for both packet shapes:
 * a Live-shaped packet (a WS message or a replay packet) carries a parsed
 * decoded.payload; a row-shaped one (/api/packets, the Packets WS rows) only
 * decoded_json, which parseRow (packet-helpers.js getParsedDecoded) parses.
 *
 * #1055 M3: the rule a page applies, chosen on Live (Packets keeps From):
 *   'from'     "From the area": the ADVERT sender is a member (the server's
 *              rule; the default, and the only rule on Packets).
 *   'touches'  "Touches the area": the sender, any resolved_path hop or the
 *              observer is a member, for every packet type. Full keys only:
 *              resolved_path holds the server's resolved hop keys (null for
 *              a hop it could not resolve, skipped); observer_id is the
 *              observer's key, which the server also looks up as a node
 *              (lowercased), so the same member set answers it and no
 *              request is made per packet. O(hops) Set lookups.
 * createScopes gives, besides the above:
 *   setRule(rule), rule()  the rule accepts() applies ('from' unless set).
 *                          A switch fetches nothing: the sets stay.
 *   acceptsGroup(list)     the observations of one transmission. From: the
 *                          first names the sender for all. Touches: each
 *                          scope must be touched by some observation (each
 *                          has its own observer and path).
 * parseAreaRule(value, kiosk)  the rule a hash's areaRule= value names;
 *                         absent or unknown: From, in kiosk mode (#1040)
 *                         Touches.
 * areaRuleParam(rule, kiosk)  the areaRule= value to write: '' (no param)
 *                         for the default of the mode.
 * advertsOnlyNotice({ ..., rule }) names the rule when it is given (Live);
 * without one the text is Packets', unchanged.
 */
(function () {
  var RULE_FROM = 'from';
  var RULE_TOUCHES = 'touches';
  var RULE_LABELS = { from: 'From the area', touches: 'Touches the area' };

  function parseAreaRule(value, kiosk) {
    if (value === RULE_FROM || value === RULE_TOUCHES) return value;
    return kiosk ? RULE_TOUCHES : RULE_FROM;
  }

  function areaRuleParam(rule, kiosk) {
    rule = parseAreaRule(rule, kiosk);
    return rule === parseAreaRule('', kiosk) ? '' : rule;
  }

  // The server's sender rule: the decoded public_key, else pubKey, as a
  // string. Only ADVERTs name their sender, so any other packet has none.
  function advertSender(decoded) {
    if (!decoded || typeof decoded !== 'object') return '';
    var pk = typeof decoded.public_key === 'string' ? decoded.public_key : '';
    if (!pk && typeof decoded.pubKey === 'string') pk = decoded.pubKey;
    return pk;
  }

  // From: the sender (keyOf) is a member.
  function senderMatches(p, keyOf, has) {
    var pk = keyOf(p);
    return !!pk && has(pk);
  }

  // Touches: the sender, a resolved_path hop or the observer is a member.
  function packetTouches(p, keyOf, has) {
    if (!p || typeof p !== 'object') return false;
    if (senderMatches(p, keyOf, has)) return true;
    var rp = p.resolved_path;
    if (Array.isArray(rp)) {
      for (var i = 0; i < rp.length; i++) {
        var hop = rp[i];
        if (typeof hop === 'string' && hop && has(hop)) return true;
      }
    }
    var obs = p.observer_id;
    return typeof obs === 'string' && !!obs && has(obs.toLowerCase());
  }

  /* create(): opts.match(item, has), when given, decides membership in
   * place of keyOf's sender (#1055 M3); has(key) asks the loaded set. */
  function create(opts) {
    var fetchMembers = opts.fetchMembers;
    var keyOf = opts.keyOf;
    var match = opts.match || function (item, has) { return senderMatches(item, keyOf, has); };
    var emptyMatchesAll = !!opts.emptyMatchesAll;
    var scope = '';
    var members = null;   // Set of the selection's members; null while loading or after a failure
    var loading = null;   // the load in flight for scope
    var generation = 0;   // only the latest setScope() installs its set
    function has(key) { return members.has(key); }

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
      return match(item, has);
    }

    function hasKey(key) {
      if (!scope) return true;
      if (!members) return false;
      if (!members.size) return emptyMatchesAll;
      return typeof key === 'string' && members.has(key);
    }

    return {
      setScope: setScope,
      accepts: accepts,
      ready: function () { return !scope || !!members; },
      empty: function () { return !!scope && !!members && !members.size; },
      has: hasKey,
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
    var rule = sel && sel.rule ? parseAreaRule(sel.rule, false) : '';
    if (!area && !dagi) return '';
    if (sel.loading) {
      return filterName(area, dagi) + ': loading the member nodes; no packet is shown until they load.';
    }
    if (area && sel.areaEmpty) {
      if (!dagi) return 'Area filter: no node with a position lies in the selected area, so it does not filter the feed.';
      area = false;
    }
    var text = rule === RULE_TOUCHES
      ? filterName(area, dagi) + ': a packet is shown when its sender, a relay on its path or the observer that heard it is in the area.'
      : filterName(area, dagi) + ': only adverts are shown, because other packets do not name their sender.';
    return rule ? text + ' Rule: ' + RULE_LABELS[rule] + '.' : text;
  }

  // #1055 owner report: advertsOnlyNotice's state in a few words, for a
  // page that shows one line and the full text on request. The trigger
  // beside it names the filter, the line names the rule (#1055 M3, From
  // unless given); '' where advertsOnlyNotice is ''.
  function advertsOnlyShort(sel) {
    var area = !!(sel && sel.area);
    var dagi = !!(sel && sel.dagi);
    if (!area && !dagi) return '';
    if (area && sel.areaEmpty && !dagi && !sel.loading) return 'Empty area: not filtering';
    var rule = parseAreaRule(sel.rule, false);
    var state = sel.loading ? 'loading member nodes\u2026'
      : rule === RULE_TOUCHES ? 'any type' : 'adverts only';
    return RULE_LABELS[rule] + ': ' + state;
  }

  function createScopes(opts) {
    var fetchAllNodes = opts.fetchAllNodes;
    var keyOf = opts.keyOf;
    var area = null;
    var dagi = null;
    var rule = RULE_FROM;

    function match(p, has) {
      return rule === RULE_TOUCHES ? packetTouches(p, keyOf, has) : senderMatches(p, keyOf, has);
    }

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
          match: match,
          emptyMatchesAll: true,
        });
      }
      return area.setScope(key);
    }

    function syncDagi(query) {
      query = query || '';
      if (!dagi) {
        if (!query) return Promise.resolve();
        dagi = create({ fetchMembers: members, keyOf: keyOf, match: match, emptyMatchesAll: false });
      }
      return dagi.setScope(query);
    }

    function accepts(p) {
      return (!area || area.accepts(p)) && (!dagi || dagi.accepts(p));
    }

    function someAccepts(scope, list) {
      for (var i = 0; i < list.length; i++) if (scope.accepts(list[i])) return true;
      return false;
    }

    function acceptsGroup(list) {
      if (!area && !dagi) return true;
      list = list || [];
      var items = rule === RULE_TOUCHES ? list : list.slice(0, 1);
      return (!area || someAccepts(area, items)) && (!dagi || someAccepts(dagi, items));
    }

    return {
      syncArea: syncArea,
      syncDagi: syncDagi,
      accepts: accepts,
      acceptsGroup: acceptsGroup,
      setRule: function (r) { rule = parseAreaRule(r, false); },
      rule: function () { return rule; },
      areaReady: function () { return !area || area.ready(); },
      dagiReady: function () { return !dagi || dagi.ready(); },
      areaEmpty: function () { return !!area && area.empty(); },
      hasMember: function (key) { return (!area || area.has(key)) && (!dagi || dagi.has(key)); },
    };
  }

  window.ScopeMemberFilter = {
    create: create,
    createScopes: createScopes,
    advertSender: advertSender,
    packetSender: packetSender,
    advertsOnlyNotice: advertsOnlyNotice,
    advertsOnlyShort: advertsOnlyShort,
    packetTouches: packetTouches,
    parseAreaRule: parseAreaRule,
    areaRuleParam: areaRuleParam,
    AREA_RULE_PARAM: 'areaRule',
    RULE_FROM: RULE_FROM,
    RULE_TOUCHES: RULE_TOUCHES,
  };
})();
