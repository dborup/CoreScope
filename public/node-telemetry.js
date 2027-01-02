/* === CoreScope — node-telemetry.js (gateway background telemetry) ===
 *
 * Two parts of a repeater's node page while the gateway's telemetry is on.
 * MeshView's own key asks the repeater for its status every hour,
 * its sensors every few hours, and its firmware version and the repeaters it
 * hears directly once a day, and its clock once a day, through
 * the observer its owner picks
 * (the ingestor, cmd/ingestor/gateway_telemetry.go);
 * the owner grants that key read access on the repeater with
 * `setperm <key> 1`.
 *
 *   mountPublic: the "Telemetry" section (#node-telemetry, deep link
 *     ?section=node-telemetry), for everyone: an "All graphs →" link to the
 *     Telemetry view, when the last reading came, how often it is asked and
 *     the observer it is asked through, its Scout, by name with a link to
 *     its page, the five tiles, what it is asked how often (the
 *     instance's settings, from the answer's schedule) and about when it
 *     is asked next,
 *     the firmware version (a warning when it is before 1.14, which
 *     cannot answer) and its clock (a warning when it is more than
 *     10 min off, or its forwarding is off), and the repeaters it hears
 *     directly (its own neighbour list, strongest first). It stays hidden for a repeater
 *     never collected; the server answers that way too for one the site's
 *     admin hid or the node list hides. Its verified owner still sees their
 *     readings there, with a note that the public does not.
 *   mount: "Background telemetry" at the end of the Remote access section
 *     (node-remote.js mounts it), for the verified owner: turning it on and
 *     off, the grant, how it stands, when each request goes next, and
 *     whether the readings are public.
 *     To turn it on the owner picks a route: an observer that
 *     hears the repeater directly, or one that hears a repeater in between
 *     (M), from GET /api/gateway/routes/{pubkey}?for=telemetry. Without
 *     that answer (a server from before it) it turns on through the
 *     observer picked above.
 *   scoutList, scoutSection: the observer page's Telemetry section
 *     (observer-detail.js): the repeaters the
 *     observer is asked through now whose readings are public, each linked
 *     to its Telemetry view with how often it is asked, when last and
 *     next, and when its last reading came, and the observer's load in
 *     the last hour against its limits; nothing about the others. No
 *     section when there is none to show.
 *
 * Server contract (cmd/server/gateway_telemetry.go):
 *   GET  /api/gateway/telemetry/{pubkey}[?request=<id>]
 *        → TelemetryState to a verified owner, PublicTelemetry to anyone else
 *        404 while telemetry is off; ?request= is the owner's only (401
 *        signed out, 403 not the verified owner)
 *   GET  /api/gateway/telemetry/observer/{key} → {repeaters: [{pubkey, name,
 *        lastOkAt, hops, intervalMinutes, backedOff, lastTryAt, nextAt}],
 *        schedule, lastHour} (the Scout's list), 404 while off
 *   GET  /api/gateway/routes/{pubkey}?for=telemetry → {target, routes:
 *        [{observer, observerName, iata, leftMs, cli (not on another
 *        owner's Scout), snr, hops: [{prefix,
 *        pubkey, name, evidence, snr, evidenceAt}], access}]}, direct
 *        routes first, the account's own before other owners' Scouts (the
 *        verified owner's only, 404 while the gateway is off or closed to
 *        the account)
 *   POST /api/gateway/telemetry {target, observer, on, hop?} → 202 {id}
 *        4xx {error, reason} · 429 and 503 with Retry-After
 *   The ingestor applies a request within a few seconds; ?request=<id> then
 *   adds request: {id, status: pending | applied | refused | unknown, reason}.
 * TelemetryState: {key, grant, enabled, public, observer, enabledAt,
 *   lastTryAt, lastOkAt, lastFloodAt, pathAt, lastError, intervalMinutes,
 *   backedOff, schedule, series: [{name, channel, points: [[unixSeconds,
 *   value], …]}],
 *   firmware: {version, at} | null, neighbours: {at, total, list: [{prefix,
 *   pubkey, name, heardAt, snr}]} | null, clock: {offsetSeconds,
 *   forwardingOff, at} | null, via: {id, key, name, hop} | null}
 *   (times in Unix seconds, null until they happen; the last 7 days of
 *   readings). A neighbour's pubkey and name are null unless its 6-byte key
 *   prefix names exactly one node the site knows.
 *   via is the observer it is asked through now, null
 *   while it is not opted in: id its observers row's id as that row spells
 *   it ('' when it has none: no link), key the stored key (64 hex, upper
 *   case), name its name ('' when none). It is named whatever an identity
 *   rule says of the observer. hop is the repeater in between, null
 *   when it is asked directly: {prefix (4 lower-case hex), pubkey, name},
 *   pubkey and name '' when the site knows none or two by the prefix, or
 *   hides it.
 *   public is false when the public does not see the readings.
 *   intervalMinutes is how often it is asked now: longer while backedOff
 *   (its last requests got no answer, so MeshView asks less often).
 *   schedule is the instance's settings, the same for every repeater:
 *   {turnMinutes, sensorsHours (0 with the status off), dailyHours,
 *   backoffAfter, backoffHours, observerPerHour, spacingSeconds,
 *   tickSeconds} and nextAt (the next turn, an estimate; null before the
 *   first); the owner's adds unanswered and followUps: [{kind: sensors |
 *   firmware | neighbours | clock, everyHours, lastAt, nextAt}], estimates
 *   by the runner's rules. A server from before it sends none.
 * PublicTelemetry: {enabled, intervalMinutes, backedOff, schedule, lastOkAt,
 *   series, firmware, neighbours, clock, via} (schedule the settings and
 *   nextAt);
 *   a repeater whose readings are not public reads as never collected, with
 *   via null.
 *
 * The tiles (as the node page draws
 * them): Battery, Temperature, Noise floor, Transmit airtime and Uptime,
 * each its latest value, the lowest to highest of the last 24 h (the
 * airtime its share of the 10 % limit, the uptime when it last started)
 * and a curve of the last 7 days, worked out from the one answer the
 * section already gets: no request of its own. A reading the repeater does
 * not have gets no tile; the tiles do not follow the view's "which graphs".
 * Each links to its topic in the view, #/nodes/{pk}/telemetry
 * ?topic=…; a topic the viewer hid opens the view at its top. The answer
 * holds at most 5000 rows, the newest (cmd/server gwTelemetryMaxRows):
 * at the 15-min interval that is under 3 days, so the curve is shorter
 * there, and the last 24 h are always whole. Server strings reach the page
 * through textContent only.
 *
 * The drawing is shared with the Telemetry view (node-telemetry-view.js),
 * one copy: layout (fixed axes, bands, two lines in a
 * graph, at most two vertices a pixel column), axis, timeTicks,
 * nearest, interact (a plot's pointer and keys), unit, fmt, errFlagsText,
 * and the five tiles (tileModel, tiles).
 *
 * The Telemetry button, viewButton: a chip to the
 * view, #/nodes/{pk}/telemetry, that nodes.js puts on the full page, the
 * side panel and the slide-over when the node detail answer they already
 * load says telemetry: true (no request of its own), and on the full page
 * also when mountPublic draws its tiles (opts.onShown): a verified owner
 * sees their readings there even where the public does not.
 */
(function (root) {
  'use strict';

  var POLL_MS = 1000;
  var POLL_TRIES = 15; // the ingestor reads its queue every second
  var WEEK = 7 * 86400;
  // The warning under the firmware line for firmware before 1.14, shared
  // with the admin console's overview (mesh-session.js, loaded before this
  // file.
  var MS = root.MeshSession || {};
  // The own route goes only through the account's own Scouts: a site admin
  // is offered others' for Ping and Guest status only, marked siteAdmin
  // (MeshSession.ownOnly). Without MeshSession nothing is offered. The
  // routes go by their access instead (routeOptions, telemetryRoutes).
  function ownOnly(list) { return typeof MS.ownOnly === 'function' ? MS.ownOnly(list) : []; }
  // The hops call's answer with only the account's own observers.
  function ownHops(r) {
    if (r && r.status === 200 && r.body && Array.isArray(r.body.observers)) r.body.observers = ownOnly(r.body.observers);
    return r;
  }

  // ── Pure helpers ──────────────────────────────────────────────────────

  // Why an opt-in was refused, by the server or by the ingestor after it.
  var REASONS = {
    not_verified_owner: 'Only a verified owner of this repeater can do this.',
    target_not_repeater: 'CoreScope does not list this node as a repeater.',
    observer_unavailable: 'That observer no longer offers remote access. Pick another, or reload the page.',
    same_hash: 'This repeater’s hash (the first byte of its key) is the same as MeshView’s key’s, so it could not tell its answers from MeshView’s requests.',
    expired: 'CoreScope did not get to it in time. Try again.',
    not_enabled: 'It was not on.',
    bad_request: 'CoreScope could not read the request.',
    gateway_closed: 'This site no longer lets your account turn background telemetry on.',
    // Also what an observer the account does not own gets before the
    // ingestor's migration of the grants, whoever owns it.
    observer_not_owned: 'MeshView cannot send through that observer for you now. Pick one of your own observers, or another Scout.',
    hop_invalid: 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.',
    sharing_off: 'This site does not let repeaters use another owner’s Scout. Pick one of your own observers.',
    not_approved: 'The Scout’s owner declined this repeater within the last 30 days. Pick another route.',
    scout_closed: 'The Scout’s owner stopped telemetry for this repeater within the last 30 days. Pick another route.',
    request_limit: 'Your account already waits for Scouts’ owners to answer for 20 repeaters, the most at once. Wait for an answer, or pick another route.',
  };

  // Said once a pick through another owner's Scout was taken as a request.
  var ASKED = 'Asked. MeshView asks this repeater through that Scout once its owner approves.';

  // The owner's block on a site whose gateway.allowCompanions leaves the
  // account out, while telemetry it turned on before is still on.
  var PAUSED = 'Paused: this site no longer lets your account use remote access, so MeshView does not ask this repeater for now. ' +
    'It starts again by itself if your account gets access back. Turn it off to stop it for good.';

  // The owner's block while the state says paused: why MeshView does not
  // ask the repeater through the observer it is on, one line per reason of
  // the shared rule. It starts again by itself when the reason goes.
  var PAUSE_TEXTS = {
    awaiting_approval: 'Waiting: MeshView asked the Scout’s owner to let this repeater use their Scout, and asks it through the Scout once they approve. ' +
      'Until then it stands still. Pick another route to use it meanwhile.',
    not_approved: 'Standing still: the Scout’s owner declined telemetry for this repeater through their Scout, so MeshView does not ask it. Pick another route.',
    scout_closed: 'Standing still: the Scout’s owner stopped telemetry for this repeater through their Scout, so MeshView does not ask it. Pick another route.',
    sharing_off: 'Standing still: this site no longer lets repeaters use another owner’s Scout, so MeshView does not ask this repeater through it. ' +
      'Pick one of your own observers.',
    shared_limit: 'Standing still: the Scout’s owner lets others’ repeaters use none of its requests an hour now, so MeshView does not ask this repeater ' +
      'through it. It starts again by itself if they raise it.',
    observer_unavailable: 'Standing still: the Scout no longer offers remote access here, so MeshView does not ask this repeater through it. Pick another route.',
    request_limit: 'Waiting: your account already waits for Scouts’ owners to answer for 20 repeaters, the most at once, so this one stands still. ' +
      'Pick another route, or wait for an answer.',
    // True for a Scout with no verified owner now (an approval from before
    // counts again once someone links it) and for one nobody was asked
    // through (a Scout the account owned before). It does not promise
    // that asking works: a Scout with no verified owner refuses it.
    observer_not_owned: 'Paused: your account does not own this observer, and no approval from a verified owner of it counts for this repeater now, ' +
      'so MeshView does not ask it. It starts again by itself once you link the observer again, or once a verified owner of it approves this ' +
      'repeater; an approval given earlier counts again when someone links the Scout. You can ask its owners only while the Scout has a verified owner.',
  };

  // The paused line for reason, '' for none.
  function pauseText(reason) {
    if (!reason || typeof reason !== 'string') return '';
    return PAUSE_TEXTS[reason] || 'Paused: MeshView does not ask this repeater through this observer for now (' + reason + ').';
  }

  function reasonText(reason) {
    return REASONS[reason] || 'CoreScope refused it' + (reason ? ' (' + reason + ').' : '.');
  }

  // A refused POST /api/gateway/telemetry, in words.
  function refusalText(status, body, retryAfter) {
    var reason = body && typeof body.reason === 'string' ? body.reason : '';
    var s = Number(retryAfter);
    var wait = s > 0 ? ' in ' + Math.ceil(s) + ' s.' : ' shortly.';
    if (status === 401) return 'You are signed out. Sign in again.';
    if (status === 404) return 'Background telemetry is off on this site.';
    if (status === 429) return 'Too many changes. Try again' + wait;
    if (status === 503) return 'CoreScope is busy. Try again' + wait;
    if (REASONS[reason]) return REASONS[reason];
    return 'CoreScope refused it (HTTP ' + status + (reason ? ', ' + reason : '') + ').';
  }

  // Why the last try did not go out (gateway_telemetry_nodes.last_error).
  // Telemetry has its own budget, not the account's commands.
  var LAST_ERRORS = {
    observer_unavailable: 'the observer no longer offered remote access',
    not_verified_owner: 'your link to the repeater is no longer verified',
    telemetry_limit: 'this site had asked as many repeaters as its telemetry budget allows that hour',
    seen_before: 'the packet had been seen before',
    publish_failed: 'CoreScope could not reach the observer',
    no_source: 'CoreScope no longer reaches the observer’s broker',
    gateway_closed: 'this site no longer lets your account use remote access',
    hop_invalid: 'the repeater in between no longer passes MeshView’s checks (another repeater has the same first two bytes, it no longer confirms 2-byte paths, or its forwarding is off); turn this off and on again to pick another route',
  };

  function lastErrorText(code) {
    return LAST_ERRORS[code] || String(code);
  }

  // The repeater's status (GET_STATUS) is channel 0: each
  // reading's unit by its name. The battery is the sensors' own voltage on
  // channel 1; the uptime marks restarts.
  var UPTIME = 'uptime_secs';
  var STATUS_UNITS = {
    noise_floor_dbm: ' dBm',
    tx_air_pct: ' %',
    rx_air_pct: ' %',
    recv_per_hour: '/h',
    sent_per_hour: '/h',
    last_rssi_dbm: ' dBm',
    last_snr_db: ' dB',
    tx_queue: '',
    recv_flood_per_hour: '/h',
    recv_direct_per_hour: '/h',
    sent_flood_per_hour: '/h',
    sent_direct_per_hour: '/h',
    flood_dups_per_hour: '/h',
    direct_dups_per_hour: '/h',
    recv_errors_per_hour: '/h',
    radio_error_flags: '',
  };

  // MeshCore's radio error flags (Dispatcher.h ERR_EVENT_*), each set until
  // the repeater restarts or its stats are cleared.
  var ERR_FLAGS = [
    [1, 'no free packet buffer'],
    [2, 'the channel stayed busy too long'],
    [4, 'the radio was out of receive for 8 s'],
    [256, 'an admin command with invalid text'],
  ];

  // The flags set, by name ('none'), or '' for what is not a 16-bit field.
  function errFlagsText(v) {
    if (typeof v !== 'number' || !(v >= 0 && v <= 0xFFFF) || v !== Math.floor(v)) return '';
    if (v === 0) return 'none';
    var names = {};
    ERR_FLAGS.forEach(function (f) { names[f[0]] = f[1]; });
    var out = [];
    for (var bit = 0; bit < 16; bit++) {
      var m = 1 << bit;
      if (v & m) out.push(names[m] || 'bit ' + bit);
    }
    return out.join(', ');
  }

  function finitePoints(points) {
    return points.filter(function (p) {
      return Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number' && isFinite(p[0]) && isFinite(p[1]);
    }).sort(function (a, b) { return a[0] - b[0]; });
  }

  // How far a run's start may seem to move between two answers (an answer's
  // delay, the clocks' drift) before it is a restart: the ingestor's slack
  // for rates (gateway.StatusSlackSecs).
  var RESTART_SLACK = 120;

  // When the repeater (re)started, in Unix seconds, from its uptime: an
  // answer's time less its uptime is when its run began. The first
  // reading's run, and each one after it whose start moved on by more than
  // the slack: the uptime fell, or rose by less than the time that passed.
  function restartTimes(series) {
    var up = (Array.isArray(series) ? series : []).filter(function (s) {
      return s && s.name === UPTIME && Number(s.channel) === 0 && Array.isArray(s.points);
    })[0];
    if (!up) return [];
    var out = [];
    var last = null;
    finitePoints(up.points).forEach(function (p) {
      if (p[1] < 0) return;
      var start = p[0] - p[1];
      if (last === null || start - last > RESTART_SLACK) out.push(start);
      last = start;
    });
    return out;
  }

  // A series laid out in a w × h box: each point's position, the line's
  // path, the lowest and highest value and their heights. A flat series
  // gets a band around its value. opts (all optional):
  //   y     [min, max]: a fixed axis (axis()), not one around the readings
  //   more  further lines on the same axes (a graph's second line)
  //   band  the points are buckets [start, mean, min, max, count]: the band
  //         from each min to max is laid out too, and lo and hi include it
  //   mid   seconds added to a point's time to place it (half a bucket)
  //   gap   a line and its band break where two points are further apart
  // A line with more points than the plot has pixel columns (the view's
  // graphs, the tiles' curves) is drawn as one pair of values a column:
  // its lowest and highest value there as one vertical stroke, and
  // the lowest min and highest max as the band's edges. That is what the
  // whole line would show at that width, with at most 2 vertices a column
  // in the line's path and 2 in the band's, however long the history. xs,
  // ys and ts stay every real point's, so nearest() finds real readings,
  // never drawn columns.
  // Returns the first line's xs, ys, ts, d and band, every line's in lines
  // (the first included, each with its vertex counts), lo and hi, yLo and
  // yHi, x(t) and y(v), the axis (min, max) and cols, the pixel columns.
  function layout(points, t0, t1, w, h, pad, opts) {
    opts = opts || {};
    var all = [points].concat(opts.more || []);
    var banded = !!opts.band;
    var lo = Infinity;
    var hi = -Infinity;
    all.forEach(function (pts) {
      for (var i = 0; i < pts.length; i++) {
        var a = banded ? pts[i][2] : pts[i][1];
        var b = banded ? pts[i][3] : pts[i][1];
        if (a < lo) lo = a;
        if (b > hi) hi = b;
      }
    });
    var min, max;
    if (opts.y) {
      min = opts.y[0];
      max = opts.y[1] > min ? opts.y[1] : min + 1;
    } else {
      var band = lo === hi ? Math.abs(lo) * 0.05 || 1 : (hi - lo) * 0.1;
      min = lo - band;
      max = hi + band;
    }
    var span = Math.max(1, t1 - t0);
    var iw = w - pad.l - pad.r;
    var ih = h - pad.t - pad.b;
    var cols = Math.max(1, Math.floor(iw));
    var mid = Number(opts.mid) || 0;
    var gap = Number(opts.gap) || Infinity;
    var yr = max - min;
    function round(v) { return Math.round(v * 10) / 10; }
    function x(t) { return round(pad.l + (Math.min(Math.max(t, t0), t1) - t0) / span * iw); }
    function y(v) { return round(pad.t + (1 - (v - min) / yr) * ih); }
    var lines = all.map(lineLayout);
    // Plain loops: ten years of days in 18 lines is 66,000 points a draw.
    function lineLayout(pts) {
      var n = pts.length;
      var ts = new Array(n);
      var xs = new Array(n);
      var ys = new Array(n);
      var i, p, t;
      for (i = 0; i < n; i++) {
        p = pts[i];
        t = p[0] + mid;
        ts[i] = t;
        xs[i] = Math.round((pad.l + ((t < t0 ? t0 : t > t1 ? t1 : t) - t0) / span * iw) * 10) / 10;
        ys[i] = Math.round((pad.t + (1 - (p[1] - min) / yr) * ih) * 10) / 10;
      }
      // The columns drawn: one per point, or one pair of values per pixel
      // column when there are more points than columns.
      var drawn = n > cols ? perColumn(pts, ts) : pts.map(function (q, k) {
        return { x: xs[k], first: q[1], last: q[1], lo: q[1], hi: q[1], bLo: banded ? q[2] : q[1], bHi: banded ? q[3] : q[1], t0: ts[k], t1: ts[k] };
      });
      var d = '';
      var band = '';
      var lineVertices = 0;
      var bandVertices = 0;
      var segStart = 0;
      for (i = 0; i <= drawn.length; i++) {
        // A segment ends at the last column or before a gap.
        if (i < drawn.length && (!i || drawn[i].t0 - drawn[i - 1].t1 <= gap)) continue;
        if (i > segStart) {
          for (var k = segStart; k < i; k++) {
            var c = drawn[k];
            // The stroke runs from the value the column starts nearer to.
            var a = c.first <= c.last ? c.lo : c.hi;
            var b = c.first <= c.last ? c.hi : c.lo;
            d += (k > segStart ? 'L' : 'M') + c.x + ' ' + y(a);
            lineVertices++;
            // A lone column between two gaps would be a bare move, which
            // draws nothing: a zero-length stroke, which the round cap
            // draws as a dot. (A line of one point has its end dot.)
            if (a !== b || (i - segStart === 1 && drawn.length > 1)) {
              d += 'L' + c.x + ' ' + y(b);
              lineVertices++;
            }
          }
          if (banded) {
            for (k = segStart; k < i; k++) band += (k > segStart ? 'L' : 'M') + drawn[k].x + ' ' + y(drawn[k].bHi);
            for (k = i - 1; k >= segStart; k--) band += 'L' + drawn[k].x + ' ' + y(drawn[k].bLo);
            band += 'Z';
            bandVertices += 2 * (i - segStart);
          }
        }
        segStart = i;
      }
      return { ts: ts, xs: xs, ys: ys, d: d, band: band, lineVertices: lineVertices, bandVertices: bandVertices };
    }
    // One entry per pixel column that has points, left to right: the
    // lowest and highest value, the first and last (which way the stroke
    // runs), the band's edges and the first and last time (where the line
    // breaks). ts: the points' times, mid included.
    function perColumn(pts, ts) {
      var byCol = new Array(cols);
      var scale = cols / span;
      for (var i = 0; i < pts.length; i++) {
        var p = pts[i];
        var t = ts[i];
        var c = Math.floor(((t < t0 ? t0 : t > t1 ? t1 : t) - t0) * scale);
        if (c > cols - 1) c = cols - 1;
        var v = p[1];
        var a = banded ? p[2] : v;
        var b = banded ? p[3] : v;
        var e = byCol[c];
        if (!e) {
          byCol[c] = { x: round(pad.l + (c + 0.5) * iw / cols), first: v, last: v, lo: v, hi: v, bLo: a, bHi: b, t0: t, t1: t };
          continue;
        }
        e.last = v;
        if (v < e.lo) e.lo = v;
        if (v > e.hi) e.hi = v;
        if (a < e.bLo) e.bLo = a;
        if (b > e.bHi) e.bHi = b;
        if (t < e.t0) e.t0 = t;
        if (t > e.t1) e.t1 = t;
      }
      var out = [];
      for (var k = 0; k < cols; k++) if (byCol[k]) out.push(byCol[k]);
      return out;
    }
    var first = lines[0];
    var has = lo <= hi;
    return {
      xs: first.xs, ys: first.ys, ts: first.ts, d: first.d, band: first.band, lines: lines,
      lo: has ? lo : null, hi: has ? hi : null, yLo: has ? y(lo) : null, yHi: has ? y(hi) : null,
      x: x, y: y, min: min, max: max, cols: cols,
    };
  }

  // The step between an axis's ticks for about n of them: 1, 2 or 5 times
  // a power of ten.
  function niceStep(range, n) {
    var raw = range / n;
    var p = Math.pow(10, Math.floor(Math.log10(raw)));
    var f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }

  // More ticks than this on a 140 px graph crowd their labels, so an axis
  // widened that far takes a coarser step.
  var AXIS_MAX_TICKS = 7;

  // A graph's axis (the
  // same for every board). spec.fixed [lo, hi] with spec.step: fixed, and
  // widened to whole steps when a reading falls outside it; spec.pad: the
  // readings padded to whole multiples of it; otherwise from zero, as
  // counts and shares are. spec.whole: whole steps only (a count of packets
  // has no half). lines: the graph's points; with banded, buckets whose min
  // and max count. → { y: [min, max], step, ticks: [values] }
  function axis(spec, lines, banded) {
    spec = spec || {};
    var lo = Infinity;
    var hi = -Infinity;
    (lines || []).forEach(function (pts) {
      pts.forEach(function (p) {
        var a = banded ? p[2] : p[1];
        var b = banded ? p[3] : p[1];
        if (a < lo) lo = a;
        if (b > hi) hi = b;
      });
    });
    if (!(lo <= hi)) {
      lo = spec.fixed ? spec.fixed[0] : 0;
      hi = spec.fixed ? spec.fixed[1] : 1;
    }
    var y = spec.fixed ? [Math.min(spec.fixed[0], lo), Math.max(spec.fixed[1], hi)]
      : spec.pad ? [Math.floor((lo - 2) / spec.pad) * spec.pad, Math.ceil((hi + 2) / spec.pad) * spec.pad]
        : [Math.min(0, lo), hi > 0 ? hi : 1];
    function snap(step) {
      if (spec.whole) step = Math.max(1, Math.round(step));
      return { step: step, y: [Math.floor(y[0] / step + 1e-9) * step, Math.ceil(y[1] / step - 1e-9) * step] };
    }
    var s = snap(spec.step || niceStep(y[1] - y[0], 4));
    if ((s.y[1] - s.y[0]) / s.step + 1 > AXIS_MAX_TICKS) s = snap(niceStep(y[1] - y[0], 4));
    var ticks = [];
    var n = Math.round((s.y[1] - s.y[0]) / s.step);
    for (var i = 0; i <= n; i++) ticks.push(Number((s.y[0] + i * s.step).toFixed(6)));
    return { y: [ticks[0], ticks[ticks.length - 1]], step: s.step, ticks: ticks };
  }

  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // A time tick's label needs about this much room.
  var TICK_PX = 48;

  // Time ticks for t0..t1 in px pixels, in local time: every 6 hours,
  // days, Mondays, months or years as the span asks, thinned from the
  // newest end until the labels have room. → [{ t, label }]
  function timeTicks(t0, t1, px) {
    var days = (t1 - t0) / 86400;
    var out = [];
    var d = new Date(t0 * 1000);
    function at() { return d.getTime() / 1000; }
    function p2(n) { return (n < 10 ? '0' : '') + n; }
    if (days <= 1.5) {
      d.setMinutes(0, 0, 0);
      d.setHours(d.getHours() + 1);
      while (d.getHours() % 6 !== 0) d.setHours(d.getHours() + 1);
      for (; at() < t1; d.setHours(d.getHours() + 6)) out.push({ t: at(), label: d.getHours() === 0 ? DOW[d.getDay()] + ' ' + d.getDate() : p2(d.getHours()) + ':00' });
    } else if (days <= 10) {
      d.setHours(24, 0, 0, 0);
      for (; at() < t1; d.setDate(d.getDate() + 1)) out.push({ t: at(), label: DOW[d.getDay()] + ' ' + d.getDate() });
    } else if (days <= 100) {
      d.setHours(24, 0, 0, 0);
      while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
      for (; at() < t1; d.setDate(d.getDate() + 7)) out.push({ t: at(), label: d.getDate() + ' ' + MON[d.getMonth()] });
    } else if (days <= 800) {
      d.setHours(0, 0, 0, 0);
      d.setDate(1);
      d.setMonth(d.getMonth() + 1);
      for (; at() < t1; d.setMonth(d.getMonth() + 1)) out.push({ t: at(), label: d.getMonth() === 0 ? String(d.getFullYear()) : MON[d.getMonth()] });
    } else {
      d.setHours(0, 0, 0, 0);
      d.setMonth(0, 1);
      d.setFullYear(d.getFullYear() + 1);
      for (; at() < t1; d.setFullYear(d.getFullYear() + 1)) out.push({ t: at(), label: String(d.getFullYear()) });
    }
    if (out.length > 1 && px > 0) {
      var k = Math.ceil(TICK_PX / (px * (out[out.length - 1].t - out[0].t) / (out.length - 1) / Math.max(1, t1 - t0)));
      var n = out.length;
      if (k > 1) out = out.filter(function (x, i) { return (n - 1 - i) % k === 0; });
    }
    return out;
  }

  // The index of the x nearest to px (xs ascending), or -1.
  function nearest(xs, px) {
    if (!xs.length) return -1;
    var lo = 0;
    var hi = xs.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (xs[mid] < px) lo = mid; else hi = mid;
    }
    return Math.abs(xs[lo] - px) <= Math.abs(xs[hi] - px) ? lo : hi;
  }

  // A reading's unit: the status's own (channel 0), a sensor's as Remote
  // access names it.
  function unit(s) {
    if (s.channel === 0 && STATUS_UNITS.hasOwnProperty(s.name)) return STATUS_UNITS[s.name];
    var NR = root.NodeRemote;
    return NR && NR.lppUnit ? NR.lppUnit(s.name) : '';
  }

  // Three significant digits (whole numbers from 100 up), so a small
  // reading such as 0.004 A does not show as 0.
  function fmt(v) {
    var a = Math.abs(v);
    if (a >= 100) return String(Math.round(v));
    if (a >= 1 || a === 0) return String(Math.round(v * (a >= 10 ? 10 : 100)) / (a >= 10 ? 10 : 100));
    return String(Number(v.toPrecision(3)));
  }

  // Local date and time, minutes.
  function when(secs) {
    var d = new Date(secs * 1000);
    function p2(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  // Whether the readings are public, said to the owner in their block. Readings are kept for
  // years, so the public text says before turning on that they stay public after
  // a later opt-out. No retention number: the answer has none.
  function publicLine(state) {
    return state && state.public === false
      ? 'This site does not show this repeater’s readings to the public: only you see them, in the Telemetry section of this page.'
      : 'The readings are public: anyone can see them in the Telemetry section of this page. They stay public after you turn this off, for as long as this site keeps readings.';
  }

  // The Telemetry section's first line, in parts: { before, via, after }, read
  // in that order, with via.label between the two texts. While collecting is
  // on it reads "Last reading … · asked every hour through <Scout>, at its
  // owner’s request." via is the Scout (viaOf), or
  // null: then no observer is named at all, and never "an observer" either.
  // While collecting is off the answer names none, and neither does
  // the line. ago(secs) → "5m ago".
  function publicIntro(state, ago) {
    if (state.enabled !== true) {
      return { before: 'MeshView no longer asks this repeater for its readings, at its owner’s request. These are the readings of the last 7 days.', via: null, hops: [], after: '' };
    }
    var minutes = Number(state.intervalMinutes) || 60;
    var backedOff = state.backedOff === true;
    var via = viaOf(state.via);
    // Backed off, how often goes in its own sentence after.
    var often = backedOff ? '' : ' every ' + every(minutes);
    var before = (state.lastOkAt ? 'Last reading ' + ago(state.lastOkAt) + ' · asked' : 'Asked') + often + (via ? ' through ' : '');
    var after = (often || via ? ',' : '') + ' at its owner’s request.' +
      (backedOff ? ' It has not answered lately, so it is asked only every ' + every(minutes) + ' for now.' : '');
    // The repeaters in between, after the observer they are named with
    // (a list); none when there is no observer to
    // name.
    var hops = via ? hopsOf(state.via.hops) || [] : [];
    return { before: before, via: via, hops: hops, after: after };
  }

  // A repeater in between as the server names it ({prefix, pubkey, name}):
  // { prefix, label, href }, label its name, else the first 8 characters
  // of its key, else its prefix; href its node page ('' when the site knows
  // no one repeater by the prefix). null when there is no 4-hex prefix.
  function hopOf(h) {
    if (!h || typeof h !== 'object' || typeof h.prefix !== 'string' || !/^[0-9a-f]{4}$/.test(h.prefix)) return null;
    var pubkey = typeof h.pubkey === 'string' && /^[0-9a-fA-F]{64}$/.test(h.pubkey) ? h.pubkey : '';
    var name = typeof h.name === 'string' ? h.name : '';
    return {
      prefix: h.prefix,
      label: name || (pubkey ? pubkey.slice(0, 8) : h.prefix),
      href: pubkey ? '#/nodes/' + encodeURIComponent(pubkey) : '',
    };
  }

  // The repeaters in between as the server names them (a list
  // in order from the observer, [] for none): each by hopOf. null when it
  // is not a list of at most MeshSession.MAX_ROUTE_HOPS hops that all are
  // one; the page then names none.
  function hopsOf(list) {
    if (!Array.isArray(list) || list.length > (MS.MAX_ROUTE_HOPS || 4)) return null;
    var out = list.map(hopOf);
    return out.every(Boolean) ? out : null;
  }

  // The hops' labels in order, "A → B" (text).
  function hopsLabel(hops) {
    return hops.map(function (h) { return h.label; }).join(' → ');
  }

  // The hops as the opt-in and the queue spell them: their prefixes run
  // together, '' for none.
  function hopsChain(hops) {
    return hops.map(function (h) { return h.prefix; }).join('');
  }

  // Appends the hops to parent in order, each by hopElement, an arrow
  // between them.
  function appendHops(parent, hops, cls, testid) {
    hops.forEach(function (h, i) {
      if (i) parent.appendChild(document.createTextNode(' → '));
      parent.appendChild(hopElement(h, cls, testid));
    });
  }

  // The hop as an element: a link to its node page, or its label as text.
  function hopElement(hop, cls, testid) {
    var e;
    if (hop.href) {
      e = el('a', cls, hop.label);
      e.href = hop.href;
    } else {
      e = el('span', cls, hop.label);
    }
    e.setAttribute('data-testid', testid);
    return e;
  }

  function snrText(v) {
    return typeof v === 'number' && isFinite(v) ? v.toFixed(1) + ' dB' : '';
  }

  // The route picker's value for the owner's own route,
  // and the line under it.
  var OWN = 'own';
  var OWN_DETAIL = 'Pick the observer and the repeaters in between below, in order from the observer. MeshView asks along that route ' +
    'until you change it.';

  // What background telemetry may do through a route's observer
  // (GatewayRoute.access): own, granted (its owner approved the repeater)
  // or ask (a pick asks its owner); '' for none. A server from before
  // sends none: a route then is the account's own unless a site admin is
  // offered it as such.
  function routeAccess(r) {
    if (r.access === 'own' || r.access === 'granted' || r.access === 'ask') return r.access;
    return r.access == null && r.siteAdmin !== true ? 'own' : '';
  }
  var ACCESS_LABEL = { granted: ' · approved by its owner', ask: ' · ask its owner' };

  // The routes of GET /api/gateway/routes/{pubkey} the owner can pick, in
  // the server's order (direct first): { key, observer, hop, label, detail,
  // access }. key is unique per route (the select's value), observer the id
  // to post, hop the hops' prefixes run together to post ('' for a direct
  // route), label the option's text and detail the sentence under the
  // picker: who hears whom (the observer the first hop), and the evidence
  // (the last hop and this repeater); access is routeAccess's, and the
  // label says granted and ask. A route without an observer id, or whose
  // hops are not a list of hops (hopsOf), is left out. ago(secs) → "5m
  // ago". Remote access reads the details of every route (its own
  // observers'); the telemetry block offers those with an access
  // (telemetryRoutes).
  function routeOptions(list, ago) {
    var seen = {};
    return (Array.isArray(list) ? list : []).map(function (r) {
      if (!r || typeof r !== 'object' || typeof r.observer !== 'string' || !r.observer) return null;
      var hops = hopsOf(r.hops);
      if (!hops) return null;
      var chain = hopsChain(hops);
      var key = r.observer + '|' + chain;
      if (seen[key]) return null;
      seen[key] = true;
      var name = (typeof r.observerName === 'string' && r.observerName) || r.observer.slice(0, 8);
      if (typeof r.iata === 'string' && r.iata) name += ' (' + r.iata + ')';
      var heard = snrText(r.snr);
      var access = routeAccess(r);
      var tag = ACCESS_LABEL[access] || '';
      if (!hops.length) {
        return { key: key, observer: r.observer, hop: '', label: name + ' · directly' + tag, access: access,
          detail: name + ' hears this repeater directly' + (heard ? ' at SNR ' + heard : '') + '.' };
      }
      var last = hops[hops.length - 1];
      var ev = r.hops[r.hops.length - 1];
      var detail = name + ' hears ' + hops[0].label + (heard ? ' at SNR ' + heard : '') + '. ';
      var snr = snrText(ev.snr);
      var at = typeof ev.evidenceAt === 'number' && isFinite(ev.evidenceAt) && ev.evidenceAt > 0 ? ', ' + ago(ev.evidenceAt) : '';
      if (ev.evidence === 'neighbour_list') {
        detail += 'A neighbour list has ' + last.label + ' and this repeater hearing each other' + (snr ? ' at SNR ' + snr : '') + at + '.';
      } else {
        detail += 'The neighbour graph links ' + last.label + ' and this repeater' + (snr ? ' (mean SNR ' + snr + at + ')' : at ? ' (' + at.slice(2) + ')' : '') + '.';
      }
      // The words the admin console's picker uses too.
      var via = hops.map(function (h) { return h.label === h.prefix ? h.prefix : h.label + ' (' + h.prefix + ')'; }).join(' → ');
      return { key: key, observer: r.observer, hop: chain, label: name + ' · via ' + via + tag, access: access, detail: detail };
    }).filter(Boolean);
  }

  // The routes the telemetry block offers: routeOptions with an access.
  function telemetryRoutes(list, ago) {
    return routeOptions(list, ago).filter(function (o) { return !!o.access; });
  }

  // Whether options hold another owner's Scout (granted or ask).
  function sharedRoutes(options) {
    return (Array.isArray(options) ? options : []).some(function (o) { return o && (o.access === 'granted' || o.access === 'ask'); });
  }

  // The groups of the picker, in order: [{ label, options }], one with no
  // label while every route is the account's own.
  var ACCESS_GROUPS = [['own', 'Your observers'], ['granted', 'Approved by their owners'], ['ask', 'Ask the Scout’s owner']];
  function routeGroups(options) {
    var list = Array.isArray(options) ? options : [];
    if (!sharedRoutes(list)) return [{ label: '', options: list }];
    return ACCESS_GROUPS.map(function (g) {
      return { label: g[1], options: list.filter(function (o) { return o.access === g[0]; }) };
    }).filter(function (g) { return g.options.length; });
  }

  // What the block's button does with route picked, and the note said just
  // before it: asking another owner's Scout says it waits for them, and
  // while telemetry runs that it stands still meanwhile (the row moves to
  // the Scout at once). on: telemetry is on; same: the route is the one it
  // runs on (asking again for a row the rule holds still). { label, note }.
  var ASK_NOTE_OFF = 'MeshView asks the Scout’s owner first: telemetry through their Scout starts once they approve.';
  var ASK_NOTE_ON = 'Asking moves telemetry to this Scout, and it stands still until the Scout’s owners answer. If they decline, pick a route again yourself.';
  var ASK_NOTE_SAME = 'Telemetry stays on this Scout and stands still until the Scout’s owners answer. If they decline, pick a route again yourself.';
  function routeAction(route, on, same) {
    if (route && route.access === 'ask') return { label: 'Ask the Scout’s owner', note: !on ? ASK_NOTE_OFF : same ? ASK_NOTE_SAME : ASK_NOTE_ON };
    return { label: on ? 'Use this route' : 'Turn on', note: '' };
  }

  // A route's observer and hops, to compare with the one telemetry runs on.
  function routeKeyOf(r) { return String(r.observer).toUpperCase() + '|' + String(r.hop || '').toLowerCase(); }

  // defaultRoute: the route picked while the owner picked none, from
  // telemetryRoutes' options: the one telemetry runs on (running, a
  // routeKeyOf), else the direct own route through the observer picked
  // above (want), else the first own route, then the first another owner
  // approved, in the server's order. A Scout to ask only when nothing else
  // is offered, so the default never asks. null for none.
  function defaultRoute(list, want, running) {
    if (!Array.isArray(list) || !list.length) return null;
    var w = String(want || '').toUpperCase();
    function first(f) { return list.filter(function (r) { return r && f(r); })[0]; }
    return (running ? first(function (r) { return routeKeyOf(r) === running; }) : null) ||
      (w ? first(function (r) { return !r.hop && r.access === 'own' && String(r.observer).toUpperCase() === w; }) : null) ||
      first(function (r) { return r.access === 'own'; }) ||
      first(function (r) { return r.access === 'granted'; }) || list[0];
  }

  // The Scout of an answer's via, as the first line names it: { label, id }.
  // label is its name, or the first 8 characters of its key when it has none,
  // as the owner's block does; id is its observers row's id exactly as the
  // server spelled it (never upper-cased: the observer page matches it
  // exactly), '' when it has no row. null when there is nothing to name.
  function viaOf(v) {
    if (!v || typeof v !== 'object') return null;
    var name = typeof v.name === 'string' ? v.name : '';
    var key = typeof v.key === 'string' ? v.key : '';
    var label = name || key.slice(0, 8);
    if (!label) return null;
    return { label: label, id: typeof v.id === 'string' ? v.id : '' };
  }

  // The first line as elements: the texts and the Scout's label through
  // textContent only; the label links to its observer page by the href
  // property when its id is known, and is plain text when not.
  function introLine(parts) {
    var p = el('p', 'nr-hint', parts.before);
    p.setAttribute('data-testid', 'node-telemetry-public-intro');
    if (parts.via) {
      var who;
      if (parts.via.id) {
        who = el('a', 'nt-via', parts.via.label);
        who.href = '#/observers/' + encodeURIComponent(parts.via.id);
      } else {
        who = el('span', null, parts.via.label);
      }
      who.setAttribute('data-testid', 'node-telemetry-via');
      p.appendChild(who);
      if (parts.hops && parts.hops.length) {
        p.appendChild(document.createTextNode(' via '));
        appendHops(p, parts.hops, 'nt-via', 'node-telemetry-hop');
      }
    }
    if (parts.after) p.appendChild(document.createTextNode(parts.after));
    return p;
  }

  function every(minutes) {
    if (minutes % 60) return minutes + ' minutes';
    return minutes === 60 ? 'hour' : minutes / 60 + ' hours';
  }

  // A whole number of at least min, as the schedule's fields are.
  function wholeNum(v, min) {
    return typeof v === 'number' && isFinite(v) && v % 1 === 0 && v >= min;
  }

  // A time the server sent (Unix seconds), not null or 0.
  function isTime(v) {
    return typeof v === 'number' && isFinite(v) && v > 0;
  }

  // The answer's schedule (the instance's settings), or null when it has
  // none to read: a server from before it.
  function scheduleOf(s) {
    if (!s || typeof s !== 'object' || !wholeNum(s.turnMinutes, 1) || !wholeNum(s.sensorsHours, 0) ||
      !wholeNum(s.dailyHours, 1) || !wholeNum(s.backoffAfter, 1) || !wholeNum(s.backoffHours, 1)) return null;
    return s;
  }

  // What a repeater is asked how often, from the schedule: the same for
  // every repeater of the site, so it says nothing of an owner's set-up.
  // With the status off each turn asks the sensors (sensorsHours 0). The
  // follow-ups go one at a time after an answered turn. '' without a
  // schedule.
  function scheduleText(s) {
    if (!scheduleOf(s)) return '';
    var turn = s.sensorsHours > 0
      ? 'MeshView asks it for its status every ' + every(s.turnMinutes) + ', its sensors every ' + every(s.sensorsHours * 60) + ','
      : 'MeshView asks it for its sensors every ' + every(s.turnMinutes) + ',';
    return turn + ' and its firmware version, the repeaters it hears directly and its clock every ' + every(s.dailyHours * 60) +
      ', each in the minutes after an answer. After ' + s.backoffAfter + ' requests in a row without an answer it asks only every ' +
      every(s.backoffHours * 60) + ' until it answers again.';
  }

  // The observer's load against its limits, for its page: the requests
  // sent through it in the last hour (lastHour: all of them, a Scout's
  // airtime is public) of the site's most an hour, and the spacing. Without
  // a count (a server from before it) the limits alone; '' without them.
  function limitsText(s, lastHour) {
    if (!s || typeof s !== 'object' || !wholeNum(s.observerPerHour, 1) || !wholeNum(s.spacingSeconds, 1) || !wholeNum(s.tickSeconds, 1)) return '';
    if (!wholeNum(lastHour, 0)) {
      return 'MeshView sends at most ' + s.observerPerHour + ' requests an hour through one observer, ' + s.spacingSeconds +
        ' s apart or more, and looks for the ones due every ' + s.tickSeconds + ' s.';
    }
    return 'In the last hour MeshView sent ' + lastHour + (lastHour === 1 ? ' request' : ' requests') + ' through this observer, of at most ' +
      s.observerPerHour + ' an hour. They go ' + s.spacingSeconds + ' s apart or more, and MeshView looks for the ones due every ' +
      s.tickSeconds + ' s.';
  }

  // A time ahead as a clock reads it: "22:13" within a day, else the date
  // too (when).
  function clockAt(secs, nowSecs) {
    if (secs - nowSecs >= 86400) return when(secs);
    var d = new Date(secs * 1000);
    function p2(n) { return (n < 10 ? '0' : '') + n; }
    return p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  // About when the next request goes, for everyone, from the schedule's
  // nextAt (the server's estimate); '' without one (before the first turn,
  // not collected, or a server from before it). nowSecs: Unix seconds.
  function nextTurnText(s, nowSecs) {
    if (!scheduleOf(s) || !isTime(s.nextAt)) return '';
    return s.nextAt <= nowSecs ? 'The next request is due now.' : 'The next request goes out about ' + clockAt(s.nextAt, nowSecs) + '.';
  }

  // The follow-ups by the kind the server names them.
  var FOLLOW_UPS = { sensors: 'Sensors', firmware: 'Firmware version', neighbours: 'Repeaters it hears directly', clock: 'Clock' };

  // When each request goes next, to the owner of an opted-in repeater: a
  // line a request, the turn first (its status, or its sensors with the
  // status off), then the follow-ups in the order they are asked, each
  // how often, when last asked and when next. The times are the server's
  // estimates: a due request goes on the first tick the budget allows.
  // [] without a next turn (before the first, or a server from before it).
  // nowSecs: Unix seconds; ago(secs) → "5m ago", or "in 5m" ahead.
  function nextLines(state, nowSecs, ago) {
    var s = state && scheduleOf(state.schedule);
    if (!s || !isTime(s.nextAt)) return [];
    function line(label, often, last, at) {
      return label + ' every ' + often + ': ' + (isTime(last) ? 'last asked ' + ago(last) : 'not asked yet') +
        (isTime(at) ? ', next ' + (at <= nowSecs ? 'due now' : ago(at)) : '') + '.';
    }
    var minutes = wholeNum(state.intervalMinutes, 1) ? state.intervalMinutes : s.turnMinutes;
    var out = [line(s.sensorsHours > 0 ? 'Status' : 'Sensors', every(minutes), state.lastTryAt, s.nextAt)];
    (Array.isArray(s.followUps) ? s.followUps : []).forEach(function (f) {
      if (!f || !Object.prototype.hasOwnProperty.call(FOLLOW_UPS, f.kind) || !wholeNum(f.everyHours, 1)) return;
      out.push(line(FOLLOW_UPS[f.kind], every(f.everyHours * 60), f.lastAt, f.nextAt));
    });
    return out;
  }

  // The firmware line, '' until the repeater reported its version.
  function firmwareText(fw, ago) {
    if (!fw || typeof fw.version !== 'string' || !fw.version) return '';
    return 'Firmware ' + fw.version + (Number(fw.at) > 0 ? ', as it reported ' + ago(Number(fw.at)) : '') + '.';
  }

  // The warning under the firmware line: firmware before 1.14 drops every
  // packet MeshView sends (MeshSession.oldFirmwareText); '' for a
  // later version or one that cannot be read.
  function firmwareWarning(fw) {
    return fw && typeof MS.oldFirmwareText === 'function' ? MS.oldFirmwareText(fw.version) : '';
  }

  // stateLines: the owner's state line while telemetry is on, in
  // sentences: how often and through which observer (name, with the
  // repeaters in between), the last answer, why none came, the last error.
  // While the rule holds the row still (state.paused) nothing goes out, so
  // it says what is set, not "On", and neither that a first request comes
  // nor that requests got no answer: the paused line below says why.
  // grant: the command that gives MeshView's key read access. ago(secs).
  function stateLines(state, name, grant, ago) {
    var minutes = Number(state.intervalMinutes) || 60;
    var paused = !!state.paused;
    var backedOff = state.backedOff === true && !paused;
    var hops = hopsOf(state.via && state.via.hops) || [];
    var lines = [(paused ? 'Set to every ' + every(minutes) + ' through ' : 'On, every ' + every(minutes) + ', through ') + name +
      (hops.length ? ' via ' + hopsLabel(hops) : '') + '.'];
    if (backedOff) lines.push('Its last requests got no answer, so MeshView asks only every ' + every(minutes) + ' until it answers again.');
    if (state.lastOkAt) {
      lines.push('Last answer ' + ago(state.lastOkAt) + '.');
      // Two requests or more since the last answer went unanswered.
      if (!paused && (backedOff || Number(state.lastTryAt) - Number(state.lastOkAt) > minutes * 90)) lines.push(noAnswerText(grant, true));
    } else if (!paused) {
      lines.push(state.lastTryAt ? noAnswerText(grant, false) : 'The first request goes out within a minute.');
    }
    if (state.lastError) lines.push('The last try did not go out: ' + lastErrorText(state.lastError) + '.');
    return lines;
  }

  // Why no answer came, to the owner: the grant. Firmware before 1.14 is
  // said only under the firmware line, where the version is known.
  // since: it answered before, and the requests since
  // did not.
  function noAnswerText(grant, since) {
    return (since ? 'The requests since got no answer: check that the repeater still gives MeshView’s key read access ('
      : 'No answer yet. If none comes, check that the repeater gave MeshView’s key read access (') + grant + ').';
  }

  // The clock: offsetSeconds is the repeater's clock less ours
  // when its answer came (positive: ahead). An answer takes a second or two
  // to arrive, so a few seconds either way is on time. More than 10 minutes
  // off is a warning.
  var CLOCK_ON_TIME_SECS = 5;
  var CLOCK_WARN_SECS = 600;

  // A month for clock offsets: a twelfth of the mean Gregorian year.
  var MONTH_SECS = 365.2425 * 86400 / 12;

  function plural(n, word) {
    return n + ' ' + word + (n === 1 ? '' : 's');
  }

  // A clock offset in words: seconds, minutes, hours and minutes, or days
  // and hours, rounded. From 30 days it reads in whole months, and from a
  // year in years and months ("about 9 years 5 months", not "3453 d 5 h").
  function clockSpan(secs) {
    var s = Math.abs(Math.round(secs));
    if (s < 60) return s + ' s';
    if (s < 86400 - 30) {
      var m = Math.round(s / 60), h = Math.floor(m / 60);
      m %= 60;
      return h ? h + ' h' + (m ? ' ' + m + ' min' : '') : m + ' min';
    }
    var hours = Math.round(s / 3600), d = Math.floor(hours / 24);
    if (d < 30) {
      hours %= 24;
      return d + ' d' + (hours ? ' ' + hours + ' h' : '');
    }
    var months = Math.round(s / MONTH_SECS), years = Math.floor(months / 12);
    months %= 12;
    if (!years) return 'about ' + plural(months, 'month');
    return 'about ' + plural(years, 'year') + (months ? ' ' + plural(months, 'month') : '');
  }

  // The clock lines under the firmware line, [] until the repeater answered:
  // its clock, then a warning when its forwarding is off. Each is {id, warn,
  // text}.
  function clockLines(c, ago) {
    if (!c || typeof c !== 'object' || typeof c.offsetSeconds !== 'number' || !isFinite(c.offsetSeconds)) return [];
    var asOf = Number(c.at) > 0 ? ', as it reported ' + ago(Number(c.at)) : '';
    var off = Math.round(c.offsetSeconds);
    var way = off < 0 ? ' behind' : ' ahead';
    var lines = [];
    if (Math.abs(off) > CLOCK_WARN_SECS) lines.push({ id: 'clock', warn: true, text: 'Its clock is ' + clockSpan(off) + way + asOf + '.' });
    else lines.push({ id: 'clock', warn: false, text: (Math.abs(off) < CLOCK_ON_TIME_SECS ? 'Clock on time' : 'Clock ' + clockSpan(off) + way) + asOf + '.' });
    if (c.forwardingOff === true) {
      lines.push({ id: 'forwarding', warn: true, text: 'Forwarding is turned off: it does not relay other nodes’ packets' + asOf + '.' });
    }
    return lines;
  }

  var KEY = /^[0-9a-f]{64}$/;

  // The neighbours as table rows, strongest first as the server sends them:
  // a known node's key and name (its key's start when it has none), else
  // the bare prefix; the SNR and when the repeater last heard it. Entries
  // the page cannot read are left out.
  function neighbourRows(list, ago) {
    return (Array.isArray(list) ? list : []).filter(function (n) {
      return n && typeof n.prefix === 'string' && /^[0-9a-f]{2,64}$/.test(n.prefix) &&
        typeof n.snr === 'number' && isFinite(n.snr) && typeof n.heardAt === 'number' && n.heardAt > 0;
    }).map(function (n) {
      var pk = typeof n.pubkey === 'string' && KEY.test(n.pubkey) ? n.pubkey : null;
      var name = pk && typeof n.name === 'string' && n.name ? n.name : '';
      return { pubkey: pk, label: name || (pk ? pk.slice(0, 12) : n.prefix), snr: fmt(n.snr) + ' dB', heard: ago(n.heardAt) };
    });
  }

  // The neighbours' first line: how many it hears, how many are listed, as
  // of its answer. rows are neighbourRows'. The repeater keeps the list in
  // memory only, so it starts empty after every restart.
  function neighboursIntro(nb, rows, ago) {
    var total = Math.max(0, Math.floor(Number(nb.total)) || 0);
    var asOf = ago(Number(nb.at));
    var unnamed = rows.some(function (r) { return !r.pubkey; }) ? ' This site cannot name the ones shown by their key prefix.' : '';
    if (!total) return 'It had not heard any other repeater directly since it last started, as it reported ' + asOf + '.';
    var many = total === 1 ? 'repeater' : total + ' repeaters';
    if (!rows.length) return 'It hears ' + (total === 1 ? 'one repeater' : many) + ' directly, as it reported ' + asOf + ', but this site shows none of them.';
    if (rows.length < total) return rows.length + ' of the ' + many + ' it hears directly, strongest first, as it reported ' + asOf + '.' + unnamed;
    return 'The ' + many + ' it hears directly' + (total > 1 ? ', strongest first' : '') + ', as it reported ' + asOf + '.' + unnamed;
  }

  // ── The block ───────────────────────────────────────────────────────────

  var SVG = 'http://www.w3.org/2000/svg';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function svg(tag, attrs, text) {
    var e = document.createElementNS(SVG, tag);
    Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text != null) e.textContent = text;
    return e;
  }

  // A Phosphor icon from the sprite, as the rest of the app draws them.
  function icon(name) {
    var g = svg('svg', { class: 'ph-icon', 'aria-hidden': 'true' });
    g.appendChild(svg('use', { href: '/icons/phosphor-sprite.svg#' + name }));
    return g;
  }

  // The Telemetry view's address for a repeater (the key as given), at a
  // topic when one is named: what the Telemetry button, the section's "All
  // graphs" link and its tiles link to.
  function viewHref(pubkey, topic) {
    return '#/nodes/' + encodeURIComponent(pubkey) + '/telemetry' + (topic ? '?topic=' + encodeURIComponent(topic) : '');
  }

  // The Telemetry button: a chip in a node's
  // action row (row) linking to the repeater's Telemetry view, put right
  // after `after` (at the row's end when there is none). A row keeps the one
  // it has, so the node detail's telemetry field and the section's onShown
  // can both ask for it. Built with createElement and the href property.
  // Returns the button, or null without a row or a 64-hex key.
  function viewButton(row, pubkey, after) {
    if (!row || typeof pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(pubkey)) return null;
    var have = row.querySelector('[data-testid="node-telemetry-btn"]');
    if (have) return have;
    var a = el('a', 'btn-primary node-action-chip');
    a.href = viewHref(pubkey);
    a.setAttribute('data-testid', 'node-telemetry-btn');
    a.appendChild(icon('ph-chart-line'));
    a.appendChild(document.createTextNode(' Telemetry'));
    row.insertBefore(a, after && after.parentNode === row ? after.nextSibling : null);
    return a;
  }

  // A plot's pointer and keys: the Telemetry view's one marker across its
  // graphs. show(i, how) with i the reading
  // nearest the pointer (indexAt(x) maps an x in the plot's w units to it),
  // or -1 when it is cleared; on focus the reading shown now, else the
  // latest; the arrow keys step, Home and End jump. count is how many
  // readings there are. how says what moved it: 'pointer', 'key', 'focus',
  // 'click', 'leave' (the pointer or the focus left) or 'escape'.
  //   opts.frame    schedules a function for the next animation frame:
  //                 pointer moves are coalesced to one show() a frame, the
  //                 last one's
  //   opts.current  the index shown now in this plot (another graph may
  //                 have moved the marker; -1 for none), where focus and the
  //                 keys start from. Leaving the plot clears it even while
  //                 focused, and so does Escape
  //   opts.enter    enter(i, how): Enter on the reading shown, or a click (a
  //                 tap) on the reading under it, which is shown first
  function interact(g, w, count, indexAt, show, opts) {
    var pending = null; // a pointer's clientX waiting for its frame
    var queued = false;
    function under(clientX) {
      var r = g.getBoundingClientRect();
      return r.width ? indexAt((clientX - r.left) / r.width * w) : -1;
    }
    function frame() {
      queued = false;
      if (pending == null) return;
      var i = under(pending);
      pending = null;
      if (i >= 0) show(i, 'pointer');
    }
    g.addEventListener('pointermove', function (e) {
      pending = e.clientX;
      if (queued) return;
      queued = true;
      opts.frame(frame);
    });
    g.addEventListener('pointerleave', function () {
      pending = null;
      show(-1, 'leave');
    });
    g.addEventListener('blur', function () { show(-1, 'leave'); });
    g.addEventListener('focus', function () {
      var i = opts.current();
      show(i < 0 ? count - 1 : i, 'focus');
    });
    g.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        show(-1, 'escape');
        return;
      }
      if (e.key === 'Enter') {
        var i = opts.current();
        if (i < 0) return;
        e.preventDefault();
        opts.enter(i, 'key');
        return;
      }
      var step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
      if (!step) return;
      e.preventDefault();
      var from = opts.current();
      if (from < 0) from = count - 1;
      show(Math.min(Math.max(from + step, 0), count - 1), 'key');
    });
    g.addEventListener('click', function (e) {
      pending = null;
      var i = under(e.clientX);
      if (i < 0) return;
      show(i, 'click');
      opts.enter(i, 'click');
    });
  }

  // ── The five tiles ──────────

  // The transmit airtime's limit, in per cent: fixed, drawn as a line
  // in the Transmit airtime graph and the airtime tile's scale.
  var TX_LIMIT = 10;

  // A series' finite points by name and channel, oldest first ([] when the
  // answer has none).
  function pointsOf(series, name, channel) {
    var s = (Array.isArray(series) ? series : []).filter(function (x) {
      return x && x.name === name && Number(x.channel) === channel && Array.isArray(x.points);
    })[0];
    return s ? finitePoints(s.points) : [];
  }

  // The tiles: how the repeater is now, from today's answer (its last 7
  // days), whatever range the graphs show. Each is { id,
  // topic (the view's topic it links to), label, value, sub, at (its
  // latest reading's time), points (the curve, the last 7 days), from
  // (where the last 24 h begin: the curve's accent), meter (the airtime's
  // share of its limit, 0–100, airtime only) }. A reading the repeater does
  // not have has no tile, and no tile gives a verdict.
  function tileModel(series, nowSecs) {
    var day0 = nowSecs - 86400;
    var out = [];
    function latest(name, channel) {
      var pts = pointsOf(series, name, channel).filter(function (p) { return p[0] >= nowSecs - WEEK; });
      return pts.length ? { pts: pts, last: pts[pts.length - 1] } : null;
    }
    function reading(id, topic, name, channel, text) {
      var r = latest(name, channel);
      if (!r) return;
      var s = { name: name, channel: channel };
      var u = unit(s);
      var day = r.pts.filter(function (p) { return p[0] >= day0; });
      var lo = Infinity;
      var hi = -Infinity;
      day.forEach(function (p) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; });
      out.push({
        id: id, topic: topic, label: text, value: fmt(r.last[1]) + u, at: r.last[0], points: r.pts, from: day0,
        sub: day.length ? fmt(lo) + ' to ' + fmt(hi) + u + ' in 24 h' : 'No reading in the last 24 h',
      });
    }
    reading('battery', 'power', 'voltage', 1, 'Battery');
    reading('temperature', 'power', 'temperature', 1, 'Temperature');
    reading('noise', 'radio', 'noise_floor_dbm', 0, 'Noise floor');
    var tx = latest('tx_air_pct', 0);
    if (tx) {
      out.push({ id: 'airtime', topic: 'load', label: 'Transmit airtime', value: fmt(tx.last[1]) + ' %', at: tx.last[0], points: tx.pts, from: day0,
        meter: Math.min(100, Math.max(0, tx.last[1] / TX_LIMIT * 100)), sub: 'of ' + TX_LIMIT + ' % allowed' });
    }
    var up = latest(UPTIME, 0);
    if (up && up.last[1] >= 0) {
      out.push({ id: 'uptime', topic: 'load', label: 'Uptime', value: clockSpan(up.last[1]), at: up.last[0], points: [], from: day0,
        sub: 'No restart since ' + when(up.last[0] - up.last[1]) });
    }
    return out;
  }

  // A tile's curve: the 7 days quiet, the last 24 h in the first line's
  // colour, 120 × 28 stretched to the tile (laid out by layout(), so a long
  // curve is drawn one pair of values a pixel column).
  var SPARK = { w: 120, h: 28, pad: { l: 0, r: 0, t: 3, b: 3 } };
  function spark(points, from) {
    var g = svg('svg', { viewBox: '0 0 ' + SPARK.w + ' ' + SPARK.h, class: 'nt-spark', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    if (points.length < 2) return g;
    var t0 = points[0][0];
    var t1 = points[points.length - 1][0];
    var L = layout(points, t0, t1, SPARK.w, SPARK.h, SPARK.pad, {});
    g.appendChild(svg('path', { d: L.d, class: 'nt-spark-week' }));
    var recent = points.filter(function (p) { return p[0] >= from; });
    if (recent.length > 1) {
      g.appendChild(svg('path', { d: layout(recent, t0, t1, SPARK.w, SPARK.h, SPARK.pad, { y: [L.min, L.max] }).d, class: 'nt-spark-day' }));
    }
    return g;
  }

  // The tiles as links (hrefOf(topic) → the view's address for that
  // topic); onPick(topic, event) optional, for a tile clicked in the view.
  // Labels and values through textContent, links by the href property.
  function tiles(model, hrefOf, onPick) {
    var box = el('div', 'nt-tiles');
    box.setAttribute('data-testid', 'node-telemetry-tiles');
    model.forEach(function (t) {
      var a = el('a', 'nt-tile');
      a.href = hrefOf(t.topic);
      a.setAttribute('data-testid', 'node-telemetry-tile');
      a.setAttribute('data-tile', t.id);
      a.appendChild(el('span', 'nt-tile-label', t.label));
      a.appendChild(el('span', 'nt-tile-value', t.value));
      if (t.meter != null) {
        var m = el('span', 'nt-meter');
        var fill = el('i');
        fill.style.width = t.meter + '%';
        m.appendChild(fill);
        a.appendChild(m);
      } else if (t.points.length > 1) {
        a.appendChild(spark(t.points, t.from));
      }
      a.appendChild(el('span', 'nt-tile-sub', t.sub));
      if (typeof onPick === 'function') a.addEventListener('click', function (e) { onPick(t.topic, e); });
      box.appendChild(a);
    });
    return box;
  }

  // The repeaters it hears directly, by its own neighbour list: a heading,
  // how many, and a table of who, at what SNR and when last heard. A known
  // node links to its page; names reach the page through textContent only.
  function neighboursBlock(nb, ago) {
    var box = el('div', 'nt-neighbours');
    box.setAttribute('data-testid', 'node-telemetry-neighbours');
    box.appendChild(el('h5', 'nr-subhead', 'Hears directly (measured by the repeater itself)'));
    var rows = neighbourRows(nb.list, ago);
    var intro = el('p', 'nr-hint', neighboursIntro(nb, rows, ago));
    intro.setAttribute('data-testid', 'node-telemetry-neighbours-intro');
    box.appendChild(intro);
    if (!rows.length) return box;
    var scroll = el('div', 'nt-table-scroll');
    scroll.setAttribute('tabindex', '0');
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'The repeaters it hears directly');
    var t = el('table', 'nr-table nt-table');
    t.setAttribute('data-testid', 'node-telemetry-neighbours-table');
    var thead = el('thead');
    var head = el('tr');
    ['Repeater', 'SNR', 'Last heard'].forEach(function (h) { head.appendChild(el('th', null, h)); });
    thead.appendChild(head);
    t.appendChild(thead);
    var body = el('tbody');
    rows.forEach(function (r) {
      var tr = el('tr');
      var who = el('th');
      if (r.pubkey) {
        var a = el('a', null, r.label);
        a.href = '#/nodes/' + r.pubkey;
        who.appendChild(a);
      } else {
        who.appendChild(el('span', 'mono text-muted', r.label + '…'));
      }
      tr.appendChild(who);
      tr.appendChild(el('td', null, r.snr));
      tr.appendChild(el('td', null, r.heard));
      body.appendChild(tr);
    });
    t.appendChild(body);
    scroll.appendChild(t);
    box.appendChild(scroll);
    return box;
  }

  function agoText(secs) {
    var iso = new Date(secs * 1000).toISOString();
    return typeof root.timeAgo === 'function' ? root.timeAgo(iso) : iso;
  }

  // Whether the server collects telemetry (/api/config/client
  // gatewayTelemetry, read by roles.js): the gate every page waits for
  // before it asks a telemetry answer, so other instances make no request.
  // The node page, the Telemetry view and the observer page share it.
  function enabled() {
    return Promise.resolve(root.MeshConfigReady).then(function () { return root.MC_GATEWAY_TELEMETRY === true; }, function () { return false; });
  }

  // A request that keeps nothing (no client cache: a hide shows on the next
  // request). mark: a performance mark set when the answer arrives, before
  // its body is read (the Telemetry view's timing budget).
  function api(method, url, body, mark) {
    return root.fetch(url, {
      method: method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      if (mark && root.performance && typeof root.performance.mark === 'function') root.performance.mark(mark);
      return r.json().catch(function () { return null; }).then(function (b) {
        return { status: r.status, body: b, retryAfter: r.headers.get('Retry-After') };
      });
    });
  }

  // Mounts the owner's block into host (hidden until the state loads; it
  // stays hidden when telemetry is off or the reader may not see it).
  //   ctx.pubkey         the repeater's key
  //   ctx.observer()     the observer to turn on through ('' when none fits)
  //   ctx.picker()       whether the reader picks it above (else the best)
  //   ctx.observerName(id)  its name, '' when it is not offered now
  //   ctx.ago(secs) → "5m ago" (optional; timeAgo by default)
  //   ctx.onState(state) optional: a change was applied (or refused) and this
  //                      is the state now, for the Telemetry section
  //   ctx.closed         gateway.allowCompanions leaves the account out: only
  //                      telemetry that is on, paused, with Turn off
  //   ctx.noOwn          the account has no Scout of its own that offers
  //                      remote access: no own route, and nothing to turn on
  //                      unless another owner's Scout is offered, so
  //                      otherwise only telemetry that is on, with its state
  //                      and Turn off
  //   ctx.note           optional: {text, kind} said at once (a refusal
  //                      kept over a redraw)
  //   ctx.onObserverNotOwned(note)  optional: a change was refused because
  //                      the account no longer owns that observer; note is
  //                      {text, kind} as said
  //   ctx.onShown()      optional: called once, when the block first shows
  //   ctx.routes()       optional: → a Promise of the routes call's answer
  //                      in its telemetry mode ({status, body}) the page
  //                      already asked, so the block asks it no second time
  //   ctx.map            optional: the own route picker's map
  //                      OwnRouteMap.forNode), the node page's
  //   ctx.enabled()      optional: → Promise<bool>, whether the server
  //                      collects telemetry (the shared gate by default);
  //                      nothing is asked when it does not
  // The routes to pick from come from one GET
  // /api/gateway/routes/{pubkey}?for=telemetry as the block opens (not on
  // a closed account), or from ctx.routes() (Remote access asks it
  // alongside its own); without them it turns on through
  // ctx.observer(). The owner's automatic switch of route
  // goes with Turn on, and while on it changes alone ({target,
  // autoSwitch}), so it can change while the route is not offered; after a
  // switch the block says from which route, with Go back.
  // Returns { destroy }.
  function mount(host, ctx) {
    var view = { alive: true, timer: null, busy: false, state: null, note: '', kind: '', shown: false, routes: null, route: '', auto: false,
      own: null, toggle: null, change: null, askSlot: null };
    // A note handed over from the block this one replaces (its refusal).
    if (ctx.note && typeof ctx.note.text === 'string') {
      view.note = ctx.note.text;
      view.kind = ctx.note.kind || '';
    }
    var closed = ctx.closed === true;
    var noOwn = ctx.noOwn === true;
    var ago = typeof ctx.ago === 'function' ? ctx.ago : agoText;
    var url = '/api/gateway/telemetry/' + encodeURIComponent(String(ctx.pubkey).toLowerCase());
    function alive() { return view.alive && host.isConnected; }
    function sleep(ms) { return new Promise(function (r) { view.timer = setTimeout(r, ms); }); }

    // The route picked, or the one picked by default (defaultRoute).
    // null while the routes are not known, or none is offered.
    function picked() {
      if (view.route === OWN) return ownPicked();
      var list = view.routes;
      if (!list || !list.length) return null;
      var running = view.state && view.state.enabled === true ? runningKey(view.state) : '';
      return list.filter(function (r) { return r.key === view.route; })[0] || defaultRoute(list, ctx.observer(), running);
    }
    function runningKey(state) {
      return String(state.observer || '').toUpperCase() + '|' + hopsChain(hopsOf(state.via && state.via.hops) || []).toLowerCase();
    }
    // Whether there is a way to turn on through.
    function hasWay() { return view.routes ? !!picked() : !!ctx.observer(); }
    // Whether the routes offer another owner's Scout.
    function sharedOffered() { return sharedRoutes(view.routes); }
    // While on, a route may be picked again (Change route) when another
    // owner's Scout is offered, or the rule holds it still: the owner can
    // move it without turning it off.
    function changeOffered(state) {
      return state.enabled === true && !closed && !!view.routes && view.routes.length > 0 && (sharedOffered() || !!state.paused);
    }

    // The owner's own route, when the picker has one the
    // server takes: { key, own, observer, hop, detail }. The picker loads
    // GET /api/gateway/hops/{pubkey} once, when "Own route…" is first picked.
    function ownPicked() {
      var s = view.own && view.own.selection();
      return s && s.usable.ok ? { key: OWN, own: true, observer: s.observer, hop: root.OwnRoute.chainHex(s.chain), detail: '' } : null;
    }
    function ownPicker() {
      if (!view.own) {
        view.own = root.OwnRoutePicker.create({
          doc: root.document,
          load: function () { return api('GET', '/api/gateway/hops/' + encodeURIComponent(String(ctx.pubkey).toLowerCase())).then(ownHops); },
          observer: ctx.observer(),
          map: typeof ctx.map === 'function' ? ctx.map : null,
          onChange: function () { if (alive()) toggleState(); },
        });
      }
      view.own.setDisabled(view.busy);
      return view.own.el;
    }
    // Whether this page can offer an own route: both modules loaded, and a
    // Scout of the account's own to start it at (not noOwn, where only
    // other owners' Scouts are offered).
    function ownOffered() { return !noOwn && !!(root.OwnRoute && root.OwnRoutePicker); }

    // Turn on as the route picked allows, without drawing the block again:
    // the own-route picker keeps its focus while the owner builds the route.
    function toggleState() {
      var btn = view.toggle;
      if (btn && btn.isConnected && btn.getAttribute('data-on') !== 'true') btn.disabled = view.busy || !(view.state && view.state.grant) || !hasWay();
    }

    // Keeps the server's latest state. The owner's choice of the automatic
    // switch follows it while the repeater is collected, and stays on the
    // page after Turn off, so the next Turn on sends it again.
    function take(state) {
      view.state = state;
      if (state.enabled === true) view.auto = state.autoSwitch === true;
    }

    // Which observer it would turn on through, in words.
    function through() {
      if (view.routes) return view.routes.length ? 'the route picked below' : 'an observer that hears it, or a repeater next to it';
      if (ctx.picker()) return 'the observer picked above';
      var id = ctx.observer();
      return id ? (ctx.observerName(id) || id.slice(0, 8)) + ', the observer that hears it best' : 'an observer that hears it directly';
    }

    function intro(state, on) {
      var minutes = Number(state.intervalMinutes) || 60;
      var grant = state.grant || 'setperm';
      if (!on) {
        host.appendChild(el('p', 'nr-hint', 'MeshView can ask this repeater for its status (battery, noise floor, airtime, packets) every ' + every(minutes) +
          ', its sensors every few hours, and less often its firmware version and the repeaters it hears directly, through ' + through() +
          ', and show them on this page. It needs read access on the repeater for MeshView’s key: run this on the repeater first.'));
        if (state.grant) {
          var cmd = el('code', 'nr-cmd', state.grant);
          cmd.setAttribute('data-testid', 'node-telemetry-grant');
          host.appendChild(cmd);
        } else {
          host.appendChild(el('p', 'nr-hint text-muted', 'MeshView has no telemetry key yet. Try again in a minute.'));
        }
        // The route, before the consent note: the note stays just above Turn on.
        if (view.routes && (view.routes.length || ownOffered())) host.appendChild(routePicker());
        if (hasWay() || view.route === OWN) host.appendChild(autoSwitchBox(view.auto, function (v) { view.auto = v; }));
        publicNote(state);
        if (!hasWay() && view.route !== OWN) {
          var none = el('p', 'nr-hint text-muted', view.routes
            ? 'No observer that offers remote access has heard this repeater, or a repeater next to it, lately, so it cannot be turned on now.'
            : 'No observer that offers remote access has heard this repeater directly lately, so it cannot be turned on now.');
          none.setAttribute('data-testid', 'node-telemetry-no-observer');
          host.appendChild(none);
        }
        return;
      }
      // The gateway's list names only Scouts offered now; the owner's
      // answer names the one asked through (via.name) when it is not.
      var viaName = state.via && typeof state.via.name === 'string' ? state.via.name : '';
      var lines = stateLines(state, ctx.observerName(state.observer) || viaName || String(state.observer || '').slice(0, 8), grant, ago);
      var p = el('p', 'nr-hint', lines.join(' '));
      p.setAttribute('data-testid', 'node-telemetry-state');
      host.appendChild(p);
      var why = pauseText(state.paused);
      if (why) {
        var paused = el('p', 'nr-hint nr-airtime', why);
        paused.setAttribute('data-testid', 'node-telemetry-paused');
        host.appendChild(paused);
      }
      var next = nextLines(state, Math.floor(Date.now() / 1000), ago);
      if (next.length) {
        var nl = el('ul', 'nt-next');
        nl.setAttribute('data-testid', 'node-telemetry-next');
        next.forEach(function (t) { nl.appendChild(el('li', '', t)); });
        host.appendChild(nl);
      }
      switchedNote(state);
      // Paused, it sends nothing, so a switch of route never comes; with no
      // Scout of its own, nor one approved, there is no route to switch to.
      if ((!noOwn || sharedOffered()) && !state.paused) {
        host.appendChild(autoSwitchBox(state.autoSwitch === true, function (v) {
          send({ target: String(ctx.pubkey).toLowerCase(), autoSwitch: v }, 'Saving…',
            v ? 'It switches route by itself now.' : 'It keeps this route now.');
        }));
      }
      if (changeOffered(state)) host.appendChild(routePicker(true));
      publicNote(state);
    }

    // After an automatic switch: from which route, and when,
    // with Go back, an ordinary pick of that route (the server checks it is
    // offered now). When it was the owner's own route, the
    // note says so and Go back picks it as their own again, checked as an
    // own route and not against the routes offered. Gone once the owner
    // picks a route.
    function switchedNote(state) {
      var from = state.switchedFrom;
      if (!from || typeof from.key !== 'string' || !/^[0-9A-Fa-f]{64}$/.test(from.key)) return;
      var hops = hopsOf(from.hops) || [];
      var own = from.own === true;
      var name = ctx.observerName(from.key) || from.name || from.key.slice(0, 8);
      var when = state.switchedAt ? ' ' + ago(state.switchedAt) : '';
      var route = name + (hops.length ? ' via ' + hopsLabel(hops) : ' directly');
      var p = el('p', 'nr-hint', 'MeshView switched to this route by itself' + when + ', from ' +
        (own ? 'your own route (' + route + ')' : route) + ', which had stopped answering.');
      p.setAttribute('data-testid', 'node-telemetry-switched');
      host.appendChild(p);
      // With no Scout of its own, going back would be refused.
      if (noOwn) return;
      var row = el('div', 'nr-row');
      var back = el('button', 'btn btn-secondary nr-btn', 'Go back');
      back.type = 'button';
      back.disabled = view.busy;
      back.setAttribute('data-testid', 'node-telemetry-go-back');
      back.addEventListener('click', function () {
        var body = { target: String(ctx.pubkey).toLowerCase(), on: true, observer: from.key.toUpperCase(), autoSwitch: state.autoSwitch === true };
        if (hops.length) body.hop = hopsChain(hops);
        if (own) body.own = true;
        send(body, 'Switching back…', 'On.');
      });
      row.appendChild(back);
      host.appendChild(row);
    }

    // The owner's automatic switch of route, off by default.
    // The whole label is the tap target.
    function autoSwitchBox(checked, onChange) {
      var box = el('label', 'nr-row nt-auto');
      var input = el('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.disabled = view.busy;
      input.setAttribute('data-testid', 'node-telemetry-auto');
      input.addEventListener('change', function () { onChange(input.checked); });
      box.appendChild(input);
      box.appendChild(el('span', null, 'Switch route by itself if this one stops answering. MeshView then picks the best other route offered; it does not switch back by itself.'));
      return box;
    }

    // Turning it on is consent to public readings, so it says so first.
    function publicNote(state) {
      var p = el('p', 'nr-hint', publicLine(state));
      p.setAttribute('data-testid', 'node-telemetry-public-note');
      host.appendChild(p);
    }

    // The route picker: its options, the picked one selected, and a line
    // under it saying who hears whom. With another owner's Scout offered,
    // the options are grouped by what a pick does (routeGroups). change:
    // telemetry is on, and the picker moves it (no own route here), with
    // its own button after the note a pick of another's Scout says.
    function routePicker(change) {
      var box = el('div', 'nt-route');
      // The label holds the select, so it is as big to tap as the select.
      var row = el('label', 'nr-row');
      var select = el('select', 'input nr-select');
      select.setAttribute('data-testid', 'node-telemetry-route');
      if (change && view.route === OWN) view.route = '';
      var cur = view.route === OWN ? null : picked();
      // What the picker shows is what goes: the default is kept from here.
      if (cur) view.route = cur.key;
      if (!view.routes.length) {
        // None offered: the own route is picked, not opened by itself.
        var none = el('option', null, 'No route offered');
        none.value = '';
        select.appendChild(none);
      }
      routeGroups(view.routes).forEach(function (g) {
        var parent = select;
        if (g.label) {
          parent = el('optgroup');
          parent.label = g.label;
          select.appendChild(parent);
        }
        g.options.forEach(function (r) {
          var o = el('option', null, r.label);
          o.value = r.key;
          if (cur && r.key === cur.key) o.selected = true;
          parent.appendChild(o);
        });
      });
      if (!change && ownOffered()) {
        // Last: the owner's own route through repeaters they pick.
        var own = el('option', null, 'Own route…');
        own.value = OWN;
        own.selected = view.route === OWN;
        select.appendChild(own);
      }
      select.disabled = view.busy;
      row.appendChild(el('span', 'nr-label', change ? 'Change route' : 'Route'));
      row.appendChild(select);
      box.appendChild(row);
      var detail = el('p', 'nr-hint', view.route === OWN ? OWN_DETAIL : cur ? cur.detail : '');
      detail.setAttribute('data-testid', 'node-telemetry-route-detail');
      box.appendChild(detail);
      if (view.route === OWN) box.appendChild(ownPicker());
      if (change) {
        view.askSlot = el('div');
        box.appendChild(view.askSlot);
        var crow = el('div', 'nr-row');
        var cb = el('button', 'btn btn-secondary nr-btn', '');
        cb.type = 'button';
        cb.setAttribute('data-testid', 'node-telemetry-change');
        cb.addEventListener('click', function () {
          var route = picked();
          if (!route || route.own) return;
          var body = { target: String(ctx.pubkey).toLowerCase(), on: true, observer: route.observer, autoSwitch: view.state.autoSwitch === true };
          if (route.hop) body.hop = route.hop;
          send(body, route.access === 'ask' ? 'Asking…' : 'Switching…', 'On.');
        });
        view.change = cb;
        crow.appendChild(cb);
        box.appendChild(crow);
      }
      select.addEventListener('change', function () {
        var was = view.route === OWN;
        view.route = select.value;
        // The own-route picker comes and goes with its choice.
        if (was || view.route === OWN) { if (alive()) render(); return; }
        var now = picked();
        detail.textContent = now ? now.detail : '';
        action();
      });
      return box;
    }

    // The note before the button and the button's words for the route
    // picked (routeAction); the change button is off for the route it runs
    // on, unless that is another owner's Scout to ask and the rule holds
    // the row still for another reason than a request waiting (a Scout
    // the account owned before, or one whose owner left): then it asks.
    // The note is there only when it says something.
    function action() {
      var on = !!view.state && view.state.enabled === true;
      var route = picked();
      var same = on && !!route && !route.own && routeKeyOf(route) === runningKey(view.state);
      var reask = same && route.access === 'ask' && !!view.state.paused && view.state.paused !== 'awaiting_approval';
      var act = routeAction(route, on, same);
      if (view.askSlot && view.askSlot.isConnected) {
        view.askSlot.textContent = '';
        if (act.note) {
          var p = el('p', 'nr-hint nt-ask-note', act.note);
          p.setAttribute('data-testid', 'node-telemetry-ask-note');
          view.askSlot.appendChild(p);
        }
      }
      var b = on ? view.change : view.toggle;
      if (b && b.isConnected) {
        b.textContent = act.label;
        if (on) b.disabled = view.busy || !route || !!route.own || (same && !reask);
      }
    }

    function render() {
      var state = view.state;
      var on = state.enabled === true;
      host.textContent = '';
      // Nothing to turn on: closed to this account (gateway.allowCompanions),
      // or no Scout of its own (ctx.noOwn) and none of another owner's
      // offered. Only telemetry it has on, with its Turn off; once off,
      // only the answer.
      var shut = closed || (noOwn && !sharedOffered());
      view.askSlot = null;
      view.change = null;
      if (shut && !on && !view.note) {
        host.hidden = true;
        return;
      }
      host.hidden = false;
      host.appendChild(el('h5', 'nr-subhead', 'Background telemetry'));
      if (closed) {
        if (on) {
          var paused = el('p', 'nr-hint', PAUSED);
          paused.setAttribute('data-testid', 'node-telemetry-paused');
          host.appendChild(paused);
        }
      } else if (on || !shut) intro(state, on);
      if (!shut && !on) {
        view.askSlot = el('div');
        host.appendChild(view.askSlot);
      }
      if (!shut || on) {
        var row = el('div', 'nr-row');
        var btn = el('button', 'btn btn-secondary nr-btn', on ? 'Turn off' : 'Turn on');
        btn.type = 'button';
        btn.setAttribute('data-testid', 'node-telemetry-toggle');
        btn.setAttribute('data-on', on ? 'true' : 'false');
        btn.disabled = view.busy || (!on && (!state.grant || !hasWay()));
        view.toggle = btn;
        btn.addEventListener('click', function () { toggle(!on); });
        row.appendChild(btn);
        host.appendChild(row);
      }
      action();
      var msg = el('p', 'nr-status', view.note);
      msg.setAttribute('role', 'status');
      msg.setAttribute('aria-live', 'polite');
      msg.setAttribute('data-kind', view.kind);
      msg.setAttribute('data-testid', 'node-telemetry-status');
      host.appendChild(msg);
      if (!view.shown && typeof ctx.onShown === 'function') {
        view.shown = true;
        ctx.onShown();
      }
    }

    function say(note, kind) {
      view.note = note;
      view.kind = kind || '';
      if (alive()) render();
    }

    function toggle(on) {
      var body = { target: String(ctx.pubkey).toLowerCase(), on: on };
      if (on) {
        var route = picked();
        body.observer = route ? route.observer : ctx.observer();
        if (route && route.hop) body.hop = route.hop;
        if (route && route.own) body.own = true;
        body.autoSwitch = view.auto;
      }
      send(body, on ? 'Turning on…' : 'Turning off…', on ? 'On.' : 'Off.');
    }

    // Posts a change, then follows it until it is applied (applied, the
    // note) or refused.
    function send(body, pending, applied) {
      if (view.busy) return;
      view.busy = true;
      say(pending, 'pending');
      function done(note, kind, state, reason) {
        view.busy = false;
        if (state) take(state);
        say(note, kind);
        if (state && alive() && typeof ctx.onState === 'function') ctx.onState(state);
        // The account no longer owns the observer: the page's list is out
        // of date, and the block is drawn again from a fresh one.
        if (reason === 'observer_not_owned' && alive() && typeof ctx.onObserverNotOwned === 'function') ctx.onObserverNotOwned({ text: note, kind: kind });
      }
      api('POST', '/api/gateway/telemetry', body).then(function (r) {
        if (!alive()) return null;
        if (r.status !== 202 || !r.body || typeof r.body.id !== 'string') {
          return done(refusalText(r.status, r.body, r.retryAfter), 'error', null, r.body && r.body.reason);
        }
        // A pick of another owner's Scout may be a request to its owner.
        return poll(r.body.id, 0, r.body.entry === 'request' ? ASKED : applied, done);
      }).catch(function () {
        if (alive()) done('Could not reach CoreScope.', 'error');
      });
    }

    function poll(id, tries, applied, done) {
      if (tries >= POLL_TRIES) return done('CoreScope has not got to it yet. Reload the page in a while to see.', 'warn');
      return sleep(POLL_MS).then(function () {
        if (!alive()) return null;
        return api('GET', url + '?request=' + encodeURIComponent(id)).then(function (g) {
          if (!alive()) return null;
          // Signed out, no longer a verified owner, or telemetry switched
          // off meanwhile: waiting longer would not help.
          if (g.status === 401 || g.status === 403 || g.status === 404) return done(refusalText(g.status, g.body, g.retryAfter), 'error');
          var req = g.status === 200 && g.body && g.body.request;
          if (!req || req.status === 'pending') return poll(id, tries + 1, applied, done);
          if (req.status === 'applied') return done(applied, 'success', g.body);
          if (req.status === 'refused') return done(reasonText(req.reason), 'error', g.body, req.reason);
          return done('CoreScope lost track of it. Reload the page to see where it stands.', 'warn', g.body);
        });
      });
    }

    host.hidden = true;
    // Nothing is asked until the gate says the server collects telemetry:
    // with the gateway on and telemetry off, the state answers 404.
    Promise.resolve(typeof ctx.enabled === 'function' ? ctx.enabled() : enabled()).then(function (on) {
      if (!on || !alive()) return null;
      // The routes, asked with the state; a failed or missing answer leaves
      // view.routes null (the observer picked above).
      // A closed account asks none.
      var asked = closed ? null : typeof ctx.routes === 'function' ? Promise.resolve(ctx.routes())
        : api('GET', '/api/gateway/routes/' + encodeURIComponent(String(ctx.pubkey).toLowerCase()) + '?for=telemetry');
      var routes = closed ? Promise.resolve(null) : asked.then(function (r) {
        return r.status === 200 && r.body && Array.isArray(r.body.routes) ? telemetryRoutes(r.body.routes, ago) : null;
      }, function () { return null; });
      return Promise.all([api('GET', url), routes]).then(function (got) {
        var r = got[0];
        // Only a verified owner's answer has the key and the grant.
        if (!alive() || r.status !== 200 || !r.body || typeof r.body !== 'object' || typeof r.body.key !== 'string') return;
        take(r.body);
        view.routes = got[1];
        render();
      });
    }).catch(function () { /* the block stays hidden */ });
    return {
      destroy: function () {
        view.alive = false;
        clearTimeout(view.timer);
        if (view.own && typeof view.own.destroy === 'function') view.own.destroy();
        view.own = null;
      },
    };
  }

  // Mounts the public Telemetry section into host, the #node-telemetry card
  // of a repeater's full page (hidden until there are readings to show, or
  // the owner has it on). A re-render of the same node adopts the new host
  // and keeps what it drew; another node destroys the old view.
  //   opts.scroll   scroll it into view once it shows (?section=node-telemetry)
  //   opts.enabled() → Promise<bool>: whether the server collects readings
  //                 (/api/config/client gatewayTelemetry); no request when not
  //   opts.now()    ms;  opts.ago(secs) → "5m ago" (both optional)
  //   opts.onShown() called each time the section draws its tiles, and
  //                 again when a re-render of the same node adopts a section
  //                 that shows them: the page's Telemetry button for
  //                 whoever sees them here, a verified owner of readings
  //                 the public does not see included (optional)
  // Returns { pubkey, update(state), adopt(host), destroy }: update draws a
  // state the owner's block just got.
  function mountPublic(host, n, prev, opts) {
    var pubkey = n && n.public_key;
    if (prev && prev.pubkey === pubkey && pubkey && host && prev.adopt(host)) return prev;
    if (prev) prev.destroy();
    opts = opts || {};
    var now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    var ago = typeof opts.ago === 'function' ? opts.ago : agoText;
    var view = { host: host, alive: true, state: null, scrolled: false, drew: false };
    var handle = {
      pubkey: pubkey,
      update: function (state) {
        if (!alive() || !state || typeof state !== 'object') return;
        view.state = state;
        render();
      },
      adopt: function (next) {
        if (!view.alive) return false;
        var old = view.host;
        view.host = next;
        while (old.firstChild) next.appendChild(old.firstChild);
        next.className = old.className;
        next.hidden = old.hidden;
        next.setAttribute('data-testid', 'node-telemetry-public');
        if (view.drew) shown();
        return true;
      },
      destroy: function () {
        view.alive = false;
      },
    };
    if (!host || !n || n.role !== 'repeater' || typeof pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(pubkey)) {
      view.alive = false;
      return handle;
    }
    host.hidden = true;
    host.setAttribute('data-testid', 'node-telemetry-public');
    function alive() { return view.alive && view.host.isConnected; }

    // Readings are drawn: the page's Telemetry button (opts.onShown).
    function shown() {
      if (typeof opts.onShown === 'function') opts.onShown();
    }

    // The heading, and with readings drawn the "All graphs" link to the
    // view, at its right.
    function head(withLink) {
      var row = el('div', 'nt-head');
      row.appendChild(el('h4', null, 'Telemetry'));
      if (withLink) {
        var a = el('a', 'nt-all', 'All graphs');
        a.href = viewHref(pubkey);
        a.setAttribute('data-testid', 'node-telemetry-all');
        var arrow = el('span', null, ' →');
        arrow.setAttribute('aria-hidden', 'true');
        a.appendChild(arrow);
        row.appendChild(a);
      }
      return row;
    }

    // From the answer the section already has: no request of its own. The
    // tiles are the fixed overview, whatever the view's "which graphs"
    // hides.
    function render() {
      var h = view.host;
      var state = view.state;
      var model = tileModel(state.series, Math.floor(now() / 1000));
      h.textContent = '';
      // Never collected (or not public): nothing to show.
      if (state.enabled !== true && !model.length) { h.hidden = true; view.drew = false; return; }
      view.drew = model.length > 0;
      h.classList.add('nr-section');
      h.appendChild(head(view.drew));
      h.appendChild(introLine(publicIntro(state, ago)));
      if (state.public === false) {
        var own = el('p', 'nr-hint text-muted', 'This site does not show these readings to the public: only you, a verified owner, see them.');
        own.setAttribute('data-testid', 'node-telemetry-owner-only');
        h.appendChild(own);
      }
      if (view.drew) h.appendChild(tiles(model, function (topic) { return viewHref(pubkey, topic); }));
      else h.appendChild(el('p', 'nr-hint text-muted', 'No readings yet.'));
      var often = state.enabled === true
        ? [scheduleText(state.schedule), nextTurnText(state.schedule, Math.floor(now() / 1000))].filter(Boolean).join(' ') : '';
      if (often) {
        var hp = el('p', 'nr-hint', often);
        hp.setAttribute('data-testid', 'node-telemetry-how-often');
        h.appendChild(hp);
      }
      // Firmware and clock stay here.
      var fw = firmwareText(state.firmware, ago);
      if (fw) {
        var fp = el('p', 'nr-hint', fw);
        fp.setAttribute('data-testid', 'node-telemetry-firmware');
        h.appendChild(fp);
      }
      var old = firmwareWarning(state.firmware);
      if (old) {
        var op = el('p', 'nr-hint nt-warn', old);
        op.setAttribute('data-testid', 'node-telemetry-firmware-old');
        h.appendChild(op);
      }
      clockLines(state.clock, ago).forEach(function (line) {
        var cp = el('p', line.warn ? 'nr-hint nt-warn' : 'nr-hint', line.text);
        cp.setAttribute('data-testid', 'node-telemetry-' + line.id);
        h.appendChild(cp);
      });
      if (state.neighbours && typeof state.neighbours === 'object') h.appendChild(neighboursBlock(state.neighbours, ago));
      h.hidden = false;
      if (opts.scroll && !view.scrolled) {
        view.scrolled = true;
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (view.drew) shown();
    }

    var enabled = typeof opts.enabled === 'function' ? opts.enabled : function () { return Promise.resolve(true); };
    enabled().then(function (on) {
      return on && alive() ? api('GET', '/api/gateway/telemetry/' + encodeURIComponent(pubkey.toLowerCase())) : null;
    }).then(function (r) {
      if (!r || !alive() || r.status !== 200 || !r.body || typeof r.body !== 'object') return;
      // The owner's block may have drawn a newer state meanwhile.
      if (!view.state) view.state = r.body;
      render();
    }).catch(function () { /* the section stays hidden */ });
    return handle;
  }

  // ── The Scout's list ───────────────────────────
  //
  // The observer page's Telemetry section: the repeaters the observer is
  // asked through now whose readings are public, each by name with a link
  // to its Telemetry view and when its last reading through this observer
  // came. One request when the page opens, only while the gate is on:
  //   GET /api/gateway/telemetry/observer/{key} → {repeaters: [{pubkey,
  //   name, lastOkAt, hops, intervalMinutes, backedOff}], schedule}, by
  //   name, at most 200; lastOkAt null before the first reading through
  //   this observer, also after the owner moved the repeater here;
  //   intervalMinutes, backedOff and nextAt as its node page has them,
  //   lastTryAt its last turn; schedule the site's settings; lastHour the
  //   requests sent through the observer in the last hour
  //   (cmd/server/gateway_telemetry_observer.go)
  // The server leaves out the repeaters the public does not see, and the
  // section names none of them and gives no number of them; only the
  // observer's load in the last hour counts their requests too.

  // How often a row's repeater is asked, as its node page says it, with
  // when it was last asked and when next; '' from a server from before it.
  function oftenText(r, ago, nowSecs) {
    if (!wholeNum(r.intervalMinutes, 1)) return '';
    return 'Asked every ' + every(r.intervalMinutes) + (r.backedOff === true ? ': no answer lately' : '') +
      (isTime(r.lastTryAt) ? ', last ' + ago(r.lastTryAt) : '') +
      (isTime(r.nextAt) ? ', next ' + (r.nextAt <= nowSecs ? 'due now' : ago(r.nextAt)) : '');
  }

  // One row: the repeater's name (the first 8 characters of its key when it
  // has none, as viaOf labels the Scout), the address of its Telemetry view,
  // how often it is asked (oftenText) and when its last reading through
  // this observer came. null for a row without a 64-hex key.
  // ago(secs) → "5m ago", "in 5m"; nowSecs: Unix seconds, now by default.
  function scoutRow(r, ago, nowSecs) {
    if (!r || typeof r !== 'object' || typeof r.pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(r.pubkey)) return null;
    var name = typeof r.name === 'string' ? r.name : '';
    var at = typeof r.lastOkAt === 'number' && isFinite(r.lastOkAt) && r.lastOkAt > 0 ? r.lastOkAt : 0;
    return {
      pubkey: r.pubkey,
      label: name || r.pubkey.slice(0, 8),
      href: viewHref(r.pubkey),
      when: at ? 'Last reading ' + ago(at) : 'No reading through this observer yet',
      hops: hopsOf(r.hops) || [], // the repeaters in between
      often: oftenText(r, ago, isTime(nowSecs) ? nowSecs : Math.floor(Date.now() / 1000)),
    };
  }

  // Milliseconds of airtime in words: tenths of a second under 10 s, whole
  // seconds under a minute, then minutes and seconds.
  function airtimeText(ms) {
    var v = typeof ms === 'number' && isFinite(ms) && ms > 0 ? ms : 0;
    if (!v) return '0 s';
    var secs = v / 1000;
    if (secs < 9.95) return Math.round(secs * 10) / 10 + ' s';
    var total = Math.round(secs);
    if (total < 60) return total + ' s';
    return Math.floor(total / 60) + ' min' + (total % 60 ? ' ' + (total % 60) + ' s' : '');
  }

  // A percentage as the airtime lines say it: one decimal, "under 0.1"
  // for a small one that is not 0.
  function pctText(v) {
    if (v > 0 && v < 0.05) return 'under 0.1 %';
    return Math.round(v * 10) / 10 + ' %';
  }

  // MeshView's airtime through the observer (the answer's airtime): the
  // last 24 h, then its share of the observer's own airtime over the
  // stretch the observer reported it for (from its last restart, at most
  // 24 h), or that the share is unknown. [] without an answer to read.
  function airtimeLines(a) {
    if (!a || typeof a !== 'object' || !wholeNum(a.dayMs, 0)) return [];
    var out = ['MeshView’s transmissions through this observer: ' + airtimeText(a.dayMs) + ' of airtime in the last 24 h.'];
    var s = a.share;
    if (s && typeof s === 'object' && typeof s.pct === 'number' && isFinite(s.pct) && isTime(s.from) && isTime(s.to) && s.to > s.from) {
      out.push(pctText(s.pct) + ' of the observer’s own airtime over the last ' + clockSpan(s.to - s.from) + '.');
    } else {
      out.push('Share of the observer’s own airtime: unknown.');
    }
    return out;
  }

  // The section for the answer's repeaters and MeshView's airtime through
  // the observer, or null when there is neither a row to show nor airtime
  // in the last 24 h (the page then shows no section), with the
  // observer's load against its limits from info ({schedule, lastHour,
  // airtime}, the answer; none without it; info.now Unix seconds, now by
  // default). Built with createElement; the names and times through
  // textContent, each link by the href property.
  function scoutSection(list, ago, info) {
    info = info && typeof info === 'object' ? info : {};
    var nowSecs = isTime(info.now) ? info.now : Math.floor(Date.now() / 1000);
    var rows = (Array.isArray(list) ? list : []).map(function (r) { return scoutRow(r, ago, nowSecs); }).filter(Boolean);
    var air = airtimeLines(info.airtime);
    if (!rows.length && !(air.length && info.airtime.dayMs > 0)) return null;
    var box = el('div', 'node-full-card nt-scout');
    box.setAttribute('data-testid', 'observer-telemetry');
    var h = el('h4');
    h.appendChild(icon('ph-chart-line'));
    h.appendChild(document.createTextNode(' Telemetry'));
    box.appendChild(h);
    if (rows.length) box.appendChild(el('p', 'nr-hint text-muted', 'MeshView asks these repeaters for their readings through this observer, at their owners’ request.'));
    if (air.length) {
      var al = el('ul', 'nt-scout-airtime');
      al.setAttribute('data-testid', 'observer-telemetry-airtime');
      air.forEach(function (t) { al.appendChild(el('li', 'nr-hint', t)); });
      box.appendChild(al);
    }
    if (!rows.length) return box;
    var limits = limitsText(info.schedule, info.lastHour);
    if (limits) {
      var lp = el('p', 'nr-hint text-muted', limits);
      lp.setAttribute('data-testid', 'observer-telemetry-limits');
      box.appendChild(lp);
    }
    var ul = el('ul', 'nt-scout-list');
    rows.forEach(function (r) {
      var li = el('li', 'nt-scout-row');
      li.setAttribute('data-testid', 'observer-telemetry-row');
      var a = el('a', 'nt-scout-name', r.label);
      a.href = r.href;
      a.setAttribute('data-testid', 'observer-telemetry-link');
      li.appendChild(a);
      if (r.hops.length) {
        var via = el('span', 'nt-scout-hop', 'via ');
        appendHops(via, r.hops, 'nt-scout-hop-name', 'observer-telemetry-hop');
        li.appendChild(via);
      }
      if (r.often) li.appendChild(el('span', 'nt-scout-often', r.often));
      li.appendChild(el('span', 'nt-scout-when', r.when));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  // Asks the Scout's list of an observer id (its page's id, in any case;
  // the server takes the key in any case) once, only while the gate is on
  // (opts.enabled() → Promise<bool>, the shared gate by default) and only
  // for a 64-hex id. Resolves to {repeaters ([] for none), schedule,
  // lastHour and airtime (null from a server from before them)}, or null
  // when it was not asked or did not answer 200.
  function scoutList(id, opts) {
    var on = opts && typeof opts.enabled === 'function' ? opts.enabled : enabled;
    if (typeof id !== 'string' || !/^[0-9a-fA-F]{64}$/.test(id)) return Promise.resolve(null);
    return Promise.resolve(on()).then(function (yes) {
      return yes === true ? api('GET', '/api/gateway/telemetry/observer/' + encodeURIComponent(id)) : null;
    }).then(function (r) {
      if (!r || r.status !== 200 || !r.body || !Array.isArray(r.body.repeaters)) return null;
      var s = r.body.schedule;
      var a = r.body.airtime;
      return { repeaters: r.body.repeaters, schedule: s && typeof s === 'object' ? s : null,
        lastHour: wholeNum(r.body.lastHour, 0) ? r.body.lastHour : null, airtime: a && typeof a === 'object' ? a : null };
    }).catch(function () { return null; });
  }

  root.NodeTelemetry = {
    mount: mount,
    mountPublic: mountPublic,
    publicLine: publicLine,
    publicIntro: publicIntro,
    introLine: introLine,
    scheduleText: scheduleText,
    limitsText: limitsText,
    nextTurnText: nextTurnText,
    nextLines: nextLines,
    firmwareText: firmwareText,
    firmwareWarning: firmwareWarning,
    noAnswerText: noAnswerText,
    clockLines: clockLines,
    neighbourRows: neighbourRows,
    neighboursIntro: neighboursIntro,
    refusalText: refusalText,
    reasonText: reasonText,
    lastErrorText: lastErrorText,
    stateLines: stateLines,
    errFlagsText: errFlagsText,
    restartTimes: restartTimes,
    POLL_TRIES: POLL_TRIES,
    // The shared drawing: the Telemetry view
    // (node-telemetry-view.js) and the node page's tiles draw with these,
    // one copy.
    layout: layout,
    nearest: nearest,
    interact: interact,
    axis: axis,
    timeTicks: timeTicks,
    unit: unit,
    fmt: fmt,
    when: when,
    clockSpan: clockSpan,
    el: el,
    svg: svg,
    icon: icon,
    viewButton: viewButton,
    viewHref: viewHref,
    api: api,
    agoText: agoText,
    pointsOf: pointsOf,
    tileModel: tileModel,
    tiles: tiles,
    TX_LIMIT: TX_LIMIT,
    // The gate the node page, the view and the observer page share, and the
    // Scout's list on the observer page.
    enabled: enabled,
    scoutRow: scoutRow,
    scoutSection: scoutSection,
    scoutList: scoutList,
    // The routes and the hop.
    hopOf: hopOf,
    hopsOf: hopsOf,
    hopsLabel: hopsLabel,
    routeOptions: routeOptions,
    // Telemetry through another owner's Scout.
    routeAccess: routeAccess,
    telemetryRoutes: telemetryRoutes,
    sharedRoutes: sharedRoutes,
    routeGroups: routeGroups,
    routeAction: routeAction,
    defaultRoute: defaultRoute,
    routeKeyOf: routeKeyOf,
    pauseText: pauseText,
    ASKED: ASKED,
    airtimeText: airtimeText,
    airtimeLines: airtimeLines,
  };
})(typeof window !== 'undefined' ? window : this);
