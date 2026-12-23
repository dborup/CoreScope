/* === CoreScope — own-route.js (the own route) ===
 *
 * The logic of the picker of an owner's own route to their repeater: an
 * observer that offers downlink, then up to gateway.maxHops repeaters in
 * between, in order from the observer. It reads one answer of
 * GET /api/gateway/hops/{pubkey} and builds each step from
 * it in the browser, so the picker makes no call per step. No DOM here: the
 * node page's and the admin console's pickers draw it.
 *
 *   index(answer)                 → idx, or null for an answer it cannot read
 *   observers(idx)                → the observers a route may start at
 *   choices(idx, observer, chain) → the repeaters for the next step
 *   search(choices, text)         → those whose name or prefix match
 *   typed(idx, observer, chain, text) → what a typed prefix names
 *   linksOf(idx, observer, chain) → the evidence of each link, to the node
 *   usable(idx, observer, chain)  → whether the server will take the route
 *   routeKey / parseKey / isKey   → the route in the page's link (?route=)
 *   chainHex(chain)               → the chain as the POSTs take it (hop)
 *   position(lat, lon)            → [lat, lon], or null for none
 *
 * A chain is a list of prefixes, 4 lower-case hex each (2 bytes, as the
 * packets carry them). A repeater the server leaves out of the answer (one
 * the node list hides, one sharing its prefix, one without 2-byte paths)
 * reads as unknown, the same as one MeshView does not know: nothing here
 * tells them apart.
 */
(function (root) {
  'use strict';

  var MAX_HOPS = 4; // gateway.MaxRouteHops
  var HEX4 = /^[0-9a-f]{4}$/;
  var EVIDENCE = { neighbour_list: true, neighbour_graph: true };

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function upper(s) { return String(s).toUpperCase(); }
  function ownPrefix(observer) { return str(observer).slice(0, 4).toLowerCase(); }

  // The evidence of a link as the answer gives it: { evidence, snr,
  // evidenceAt }, or null when it is not one the picker knows.
  // A position on the map: [lat, lon], or null when there is none. 0,0 is
  // none, as the node page reads it (a node without a fix sends zeros).
  function position(lat, lon) {
    if (typeof lat !== 'number' || typeof lon !== 'number' || !isFinite(lat) || !isFinite(lon)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
    return [lat, lon];
  }

  function evidenceOf(e) {
    if (!e || typeof e !== 'object' || !EVIDENCE[e.evidence]) return null;
    return { evidence: e.evidence, snr: num(e.snr), evidenceAt: num(e.evidenceAt) };
  }

  function index(a) {
    if (!a || typeof a !== 'object' || typeof a.target !== 'string' || !/^[0-9a-f]{64}$/.test(a.target)) return null;
    if (!Array.isArray(a.observers) || !Array.isArray(a.repeaters) || !Array.isArray(a.links)) return null;
    var maxHops = typeof a.maxHops === 'number' && Math.floor(a.maxHops) === a.maxHops ? Math.max(0, Math.min(MAX_HOPS, a.maxHops)) : 0;
    var idx = { target: a.target, maxHops: maxHops, needsEvidence: a.needsEvidence === true,
      observerList: [], observers: {}, repeaterList: [], repeaters: {}, links: {} };
    var targetPrefix = a.target.slice(0, 4);
    a.repeaters.forEach(function (r) {
      // The prefix is the key's first 2 bytes, so 4 lower-case hex.
      if (!r || typeof r !== 'object' || typeof r.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(r.pubkey)) return;
      if (r.pubkey.slice(0, 4) !== r.prefix) return;
      if (r.prefix === targetPrefix || idx.repeaters[r.prefix]) return;
      var at = position(r.lat, r.lon);
      var h = { prefix: r.prefix, pubkey: r.pubkey, name: str(r.name), lat: at ? at[0] : null,
        lon: at ? at[1] : null, hearsTarget: evidenceOf(r.hearsTarget) };
      idx.repeaters[r.prefix] = h;
      idx.repeaterList.push(h);
    });
    a.links.forEach(function (l) {
      if (!l || typeof l !== 'object') return;
      var e = evidenceOf(l);
      var x = str(l.a), y = str(l.b);
      if (!e || x === y || !idx.repeaters[x] || !idx.repeaters[y]) return;
      (idx.links[x] = idx.links[x] || {})[y] = e;
      (idx.links[y] = idx.links[y] || {})[x] = e;
    });
    a.observers.forEach(function (o) {
      if (!o || typeof o !== 'object' || typeof o.observer !== 'string' || !o.observer || o.observer.indexOf('~') >= 0) return;
      var id = upper(o.observer);
      if (idx.observers[id]) return;
      var hears = {};
      (Array.isArray(o.hears) ? o.hears : []).forEach(function (h) {
        // Only the repeaters of the answer are ever looked up here.
        var p = h && typeof h.prefix === 'string' ? h.prefix.toLowerCase() : '';
        hears[p] = num(h.snr);
      });
      var name = str(o.observerName) || o.observer.slice(0, 8);
      var iata = str(o.iata);
      var ob = { id: o.observer, name: name, label: iata ? name + ' (' + iata + ')' : name, iata: iata,
        leftMs: Math.max(0, num(o.leftMs) || 0), cli: o.cli === true, heardTarget: o.heardTarget === true,
        snr: num(o.snr), hears: hears };
      idx.observers[id] = ob;
      idx.observerList.push(ob);
    });
    return idx;
  }

  function observers(idx) {
    return idx ? idx.observerList.slice() : [];
  }

  function observerOf(idx, observer) {
    return idx && typeof observer === 'string' ? idx.observers[upper(observer)] || null : null;
  }

  // The evidence that the step from prev (the observer when chain is
  // empty) to prefix is heard: the observer's own direct hearing, else a
  // link between the two repeaters.
  function stepEvidence(idx, ob, chain, prefix) {
    if (!chain.length) {
      return ob && prefix in ob.hears ? { evidence: 'heard', snr: ob.hears[prefix], evidenceAt: null } : null;
    }
    var from = idx.links[chain[chain.length - 1]];
    return from && from[prefix] ? from[prefix] : null;
  }

  function bySnrThenName(a, b) {
    var x = a.snr, y = b.snr;
    if (x !== y) {
      if (x == null) return 1;
      if (y == null) return -1;
      return y - x;
    }
    return byName(a, b);
  }
  function byName(a, b) {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0;
  }

  // The repeaters the next step may go to: never one already in the chain,
  // nor under the observer's own prefix. Those with evidence of hearing the
  // previous step come first, strongest first; then the rest by name.
  // Empty once the chain is at maxHops.
  function choices(idx, observer, chain) {
    if (!idx) return [];
    chain = Array.isArray(chain) ? chain : [];
    if (chain.length >= idx.maxHops) return [];
    var ob = observerOf(idx, observer);
    var own = ownPrefix(observer);
    var used = {};
    chain.forEach(function (p) { used[p] = true; });
    var heard = [], rest = [];
    idx.repeaterList.forEach(function (r) {
      if (used[r.prefix] || r.prefix === own) return;
      var e = stepEvidence(idx, ob, chain, r.prefix);
      var c = { prefix: r.prefix, pubkey: r.pubkey, name: r.name, lat: r.lat, lon: r.lon,
        evidence: e ? e.evidence : null, snr: e ? e.snr : null, hearsTarget: !!r.hearsTarget };
      (e ? heard : rest).push(c);
    });
    return heard.sort(bySnrThenName).concat(rest.sort(byName));
  }

  // The choices whose name holds text (any case) or whose prefix starts
  // with it (spaces ignored). Nothing typed: all of them.
  function search(list, text) {
    var t = str(text).trim().toLowerCase();
    if (!t) return (list || []).slice();
    var hex = t.replace(/\s+/g, '');
    return (list || []).filter(function (c) {
      return c.name.toLowerCase().indexOf(t) >= 0 || c.prefix.indexOf(hex) === 0;
    });
  }

  // What a typed prefix names for the next step: { state, prefix, name }.
  // state: ok (a repeater the route may go through), unknown (none the
  // answer has: one MeshView does not know and one it does not offer look
  // the same), used (already in the route), own (the observer's own
  // prefix), short (fewer than 4 hex digits), bad (not hex), full (the
  // route is at maxHops).
  function typed(idx, observer, chain, text) {
    chain = Array.isArray(chain) ? chain : [];
    if (!idx || chain.length >= idx.maxHops) return { state: 'full' };
    var p = str(text).replace(/\s+/g, '').toLowerCase();
    if (/^[0-9a-f]{0,3}$/.test(p)) return { state: 'short' };
    if (!HEX4.test(p)) return { state: 'bad' };
    var r = idx.repeaters[p];
    var named = function (state) { return r ? { state: state, prefix: p, name: r.name } : { state: state, prefix: p }; };
    if (chain.indexOf(p) >= 0) return named('used');
    if (p === ownPrefix(observer)) return named('own');
    if (!r) return { state: 'unknown', prefix: p };
    return named('ok');
  }

  // The evidence of each link of the route, observer → hop … → the node:
  // chain.length + 1 entries, each { evidence, snr, evidenceAt } or null.
  // heard is the observer's own direct hearing.
  function linksOf(idx, observer, chain) {
    chain = Array.isArray(chain) ? chain : [];
    var ob = observerOf(idx, observer);
    var out = [];
    for (var i = 0; i < chain.length; i++) out.push(idx ? stepEvidence(idx, ob, chain.slice(0, i), chain[i]) : null);
    if (!chain.length) {
      out.push(ob && ob.heardTarget ? { evidence: 'heard', snr: ob.snr, evidenceAt: null } : null);
    } else {
      var last = idx && idx.repeaters[chain[chain.length - 1]];
      out.push(last && last.hearsTarget ? last.hearsTarget : null);
    }
    return out;
  }

  // Whether the server takes the route now, by the rules it checks
  // (gateway.RouteUsable and, with needsEvidence, the evidence of every
  // link): { ok, reason, unproven }. unproven is the number of links without
  // evidence. reason: no_index, no_observer, too_long, twice, own, unknown,
  // needs_evidence.
  function usable(idx, observer, chain) {
    chain = Array.isArray(chain) ? chain : [];
    if (!idx) return { ok: false, reason: 'no_index' };
    if (!observerOf(idx, observer)) return { ok: false, reason: 'no_observer' };
    if (chain.length > idx.maxHops) return { ok: false, reason: 'too_long' };
    var seen = {};
    for (var i = 0; i < chain.length; i++) {
      if (seen[chain[i]]) return { ok: false, reason: 'twice' };
      seen[chain[i]] = true;
      if (chain[i] === ownPrefix(observer)) return { ok: false, reason: 'own' };
      if (!idx.repeaters[chain[i]]) return { ok: false, reason: 'unknown' };
    }
    var unproven = linksOf(idx, observer, chain).filter(function (l) { return !l; }).length;
    if (idx.needsEvidence && unproven) return { ok: false, reason: 'needs_evidence', unproven: unproven };
    return { ok: true, unproven: unproven };
  }

  // The route in the page's link: own~OBSERVER~chain, the observer's id in
  // upper case, the chain's prefixes run together ('' for direct).
  function routeKey(observer, chain) {
    return 'own~' + upper(observer) + '~' + chainHex(chain);
  }

  // A key read back: { observer, chain }, or null when it is not one.
  function parseKey(key) {
    if (typeof key !== 'string') return null;
    var parts = key.split('~');
    if (parts.length !== 3 || parts[0] !== 'own' || !parts[1]) return null;
    var hex = parts[2].toLowerCase();
    if (!/^([0-9a-f]{4}){0,4}$/.test(hex)) return null;
    var chain = [];
    for (var i = 0; i < hex.length; i += 4) chain.push(hex.slice(i, i + 4));
    return { observer: parts[1], chain: chain };
  }

  function isKey(key) { return parseKey(key) !== null; }

  function chainHex(chain) { return (Array.isArray(chain) ? chain : []).join(''); }

  root.OwnRoute = {
    MAX_HOPS: MAX_HOPS,
    index: index,
    observers: observers,
    choices: choices,
    search: search,
    typed: typed,
    linksOf: linksOf,
    usable: usable,
    routeKey: routeKey,
    parseKey: parseKey,
    isKey: isKey,
    chainHex: chainHex,
    position: position,
  };
})(typeof window !== 'undefined' ? window : this);
