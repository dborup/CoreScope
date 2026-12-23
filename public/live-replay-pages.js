/* Live replay pages (#1502).
 *
 * A jump back in time used to fetch up to 10,000 packets with every
 * observation in one answer (hundreds of MB in a busy mesh). The replay now
 * fetches pages that follow the playhead: a small first page, so the replay
 * starts at once, and the next page when PREFETCH_GROUPS or fewer packet
 * groups are left to play. Every page is also bounded by observations
 * (maxObservations), and the server says when it cut one (truncated,
 * nextOffset).
 *
 * Pages follow the server's ascending id order with an offset cursor, so a
 * page boundary between equal timestamps neither drops nor repeats a packet.
 * The groups of a new page are merged into the groups not played yet, in the
 * order one answer would have played them. A packet whose page arrives after
 * the replay has passed its time (an observer that uploads hours late gives
 * an old timestamp a new id) plays as soon as its page arrives.
 *
 * Pure: no DOM, no globals besides window.LiveReplayPages. live.js wires it.
 */
(function (root) {
  'use strict';

  var FIRST_PAGE = { limit: 50, maxObservations: 1000 };
  var PAGE = { limit: 500, maxObservations: 5000 };
  var PREFETCH_GROUPS = 200;
  // Entries the replay keeps; older played ones are dropped above it.
  var BUFFER_MAX = 20000;

  // until (optional, exclusive): the replay's start time, so the pages hold
  // what one answer held then and the paging ends even when the replay
  // plays slower than the mesh sends.
  function pageUrl(since, offset, size, until) {
    return '/api/packets?limit=' + size.limit +
      '&grouped=false&expand=observations' +
      '&since=' + encodeURIComponent(since) +
      (until ? '&until=' + encodeURIComponent(until) : '') +
      '&order=asc&offset=' + offset +
      '&maxObservations=' + size.maxObservations;
  }

  // Where the next page starts after `data`, the answer at `offset`, and
  // whether that answer was the last page: one short of the limit the server
  // applied (it clamps limit to listLimits.packetsMax and echoes it).
  function nextCursor(offset, size, data) {
    var pkts = (data && data.packets) || [];
    var next = offset + pkts.length;
    if (data && data.truncated && pkts.length) {
      var n = Number(data.nextOffset);
      return { offset: n > offset ? n : next, done: false };
    }
    var applied = data && Number(data.limit) > 0 ? Math.min(size.limit, Number(data.limit)) : size.limit;
    return { offset: next, done: pkts.length < applied };
  }

  // fetchJson(url) -> Promise of the parsed answer. next() -> Promise of the
  // next page's packets ([] once done); a call while a page is in flight
  // returns that page's promise. A failed page can be asked for again.
  function createPager(opts) {
    var first = opts.first || FIRST_PAGE;
    var page = opts.page || PAGE;
    var pager = { offset: 0, done: false, inFlight: null, pages: 0 };
    pager.next = function () {
      if (pager.inFlight) return pager.inFlight;
      if (pager.done) return Promise.resolve([]);
      var size = pager.pages === 0 ? first : page;
      var at = pager.offset;
      pager.inFlight = opts.fetchJson(pageUrl(opts.since, at, size, opts.until)).then(function (data) {
        var c = nextCursor(at, size, data);
        pager.offset = c.offset;
        pager.done = c.done;
        pager.pages++;
        pager.inFlight = null;
        return (data && data.packets) || [];
      }, function (err) {
        pager.inFlight = null;
        throw err;
      });
      return pager.inFlight;
    };
    return pager;
  }

  // Buffer entries ({ts, pkt}) grouped by hash and sorted by each group's
  // latest time; equal times keep the order of first appearance. This is
  // the order startReplay played one answer in before #1502.
  function groupEntries(entries) {
    var byHash = new Map();
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var hash = entry.pkt.hash || ('nohash-' + byHash.size);
      var g = byHash.get(hash);
      if (g) {
        g.packets.push(entry.pkt);
        if (entry.ts > g.ts) g.ts = entry.ts;
      } else {
        byHash.set(hash, { hash: entry.pkt.hash || null, packets: [entry.pkt], ts: entry.ts });
      }
    }
    return Array.from(byHash.values()).sort(function (a, b) { return a.ts - b.ts; });
  }

  // The groups not played yet (sorted) with a new page's groups merged in:
  // a hash that is already waiting gains the new observations, and the rest
  // join in time order after waiting groups of the same time. Returns a new
  // array; `waiting` is not changed.
  function mergeGroups(waiting, added) {
    var out = [];
    var byHash = new Map();
    for (var i = 0; i < waiting.length; i++) {
      var w = waiting[i];
      var copy = { hash: w.hash, packets: w.packets, ts: w.ts };
      out.push(copy);
      if (w.hash) byHash.set(w.hash, copy);
    }
    for (var j = 0; j < added.length; j++) {
      var a = added[j];
      var into = a.hash ? byHash.get(a.hash) : null;
      if (into) {
        into.packets = into.packets.concat(a.packets);
        if (a.ts > into.ts) into.ts = a.ts;
      } else {
        out.push(a);
      }
    }
    return out.sort(function (x, y) { return x.ts - y.ts; });
  }

  // How many entries to drop from the front of the buffer to keep it at
  // `max`: never one later than `playedTs`, the time the replay has reached.
  function trimCount(buffer, playedTs, max) {
    var excess = buffer.length - max;
    if (excess <= 0 || playedTs == null) return 0;
    var n = 0;
    while (n < excess && buffer[n].ts <= playedTs) n++;
    return n;
  }

  root.LiveReplayPages = {
    FIRST_PAGE: FIRST_PAGE,
    PAGE: PAGE,
    PREFETCH_GROUPS: PREFETCH_GROUPS,
    BUFFER_MAX: BUFFER_MAX,
    pageUrl: pageUrl,
    nextCursor: nextCursor,
    createPager: createPager,
    groupEntries: groupEntries,
    mergeGroups: mergeGroups,
    trimCount: trimCount,
  };
})(typeof window !== 'undefined' ? window : this);
