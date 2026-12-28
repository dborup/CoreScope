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
 * Pages follow the server's ascending id order with an "after this id"
 * cursor (afterId). An offset would count from the store's oldest packet,
 * and the store evicts its oldest packets while a long replay plays, so an
 * offset would skip packets; the last id of a page does not move. A page
 * boundary between equal timestamps neither drops nor repeats a packet.
 *
 * The groups of a new page are merged into the groups not played yet, in the
 * order one answer would have played them. A packet whose page arrives after
 * the replay has passed its time (an observer that uploads hours late gives
 * an old timestamp a new id, or an observer clock that runs behind) plays as
 * soon as its page arrives. The replay clock does not run back for it
 * (clockAfter): the clock shows the latest time played so far.
 *
 * The first page is not bounded by time. Later pages end one second after
 * the server's clock (the HTTP Date) when the first page was answered, so
 * they hold what one answer held then, the paging ends even at 1/4x, and a
 * browser clock that runs behind leaves out nothing. Unlike one answer, they
 * leave out a packet stamped more than that second past the server's clock
 * (an observer clock that runs ahead).
 *
 * Packets the server evicted from memory before their page was asked for
 * are read from its database (#1533). When that fails the answer says
 * partial: true, and the pager keeps it (pager.partial) for live.js to say.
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

  // Waits before each new try of a failed page; the paging gives up after
  // the last one (live.js says so to the user).
  var RETRY_DELAYS = [1000, 2000, 4000, 8000];

  // afterId (0 = from the start) and until (optional) as described above.
  function pageUrl(since, afterId, size, until) {
    return '/api/packets?limit=' + size.limit +
      '&grouped=false&expand=observations' +
      '&since=' + encodeURIComponent(since) +
      (until ? '&until=' + encodeURIComponent(until) : '') +
      '&order=asc' +
      (afterId > 0 ? '&afterId=' + afterId : '') +
      '&maxObservations=' + size.maxObservations;
  }

  // The cursor after `data`, the answer after `afterId`, and whether that
  // answer was the last page: one short of the limit the server applied (it
  // clamps limit to listLimits.packetsMax and echoes it), or one whose
  // cursor would not move on. A page the server cut by observations is not
  // the last.
  function nextCursor(afterId, size, data) {
    var pkts = (data && data.packets) || [];
    var last = pkts.length ? Number(pkts[pkts.length - 1].id) : NaN;
    var next = last > afterId ? last : afterId;
    if (next === afterId) return { afterId: afterId, done: true };
    if (data && data.truncated) return { afterId: next, done: false };
    var applied = data && Number(data.limit) > 0 ? Math.min(size.limit, Number(data.limit)) : size.limit;
    return { afterId: next, done: pkts.length < applied };
  }

  // fetchJson(url) -> Promise of the parsed answer, with serverDateMs (the
  // HTTP Date, ms) when known. next() -> Promise of the next page's packets
  // ([] once done); a call while a page is in flight returns that page's
  // promise. A failed page keeps the cursor and can be asked for again.
  function createPager(opts) {
    var first = opts.first || FIRST_PAGE;
    var page = opts.page || PAGE;
    var now = opts.now || Date.now;
    // partial: an answer said packets of the window are gone (#1533).
    var pager = { afterId: 0, until: null, done: false, inFlight: null, pages: 0, partial: false };
    pager.next = function () {
      if (pager.inFlight) return pager.inFlight;
      if (pager.done) return Promise.resolve([]);
      var size = pager.pages === 0 ? first : page;
      var at = pager.afterId;
      pager.inFlight = opts.fetchJson(pageUrl(opts.since, at, size, pager.until)).then(function (data) {
        if (pager.until == null) {
          var t = data && Number(data.serverDateMs) > 0 ? Number(data.serverDateMs) : now();
          pager.until = new Date(t + 1000).toISOString();
        }
        var c = nextCursor(at, size, data);
        pager.afterId = c.afterId;
        pager.done = c.done;
        if (data && data.partial) pager.partial = true;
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

  // The replay clock after playing a group at groupTs: never back.
  function clockAfter(clock, groupTs) {
    return clock == null || groupTs > clock ? groupTs : clock;
  }

  // The Rewind button's title and aria-label for a window of `ms`.
  function rewindLabel(ms) {
    var h = ms / 3600000;
    var span = h >= 1 ? (Math.round(h * 10) / 10) + ' h' : Math.round(ms / 60000) + ' min';
    return 'Replay the last ' + span + ' from its start';
  }

  // The scope button's label (#1234, #1565). It names the active scope
  // when that scope is only in its menu: 12h and 24h always (overflow), 1h
  // and 6h on a touch phone (touchOverflow, coarse). The button shows only
  // at <= 640 px, so `coarse` alone tells whether 1h and 6h are on the bar.
  // active: { text, overflow, touchOverflow } or null.
  function scopeMoreLabel(active, coarse) {
    if (active && (active.overflow || (active.touchOverflow && coarse))) return active.text + ' ▾';
    return 'More ▾';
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
    RETRY_DELAYS: RETRY_DELAYS,
    clockAfter: clockAfter,
    rewindLabel: rewindLabel,
    scopeMoreLabel: scopeMoreLabel,
  };
})(typeof window !== 'undefined' ? window : this);
