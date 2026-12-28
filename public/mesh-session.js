/* === CoreScope — mesh-session.js (gateway downlink) ===
 *
 * The transport both remote-access sessions share: Remote access on a
 * repeater's node page (node-remote.js, phase 1, a throwaway key) and the
 * admin console (phase 2, the browser's stable key for the node). It sends
 * one ready-made packet at a time through an observer and waits for what
 * comes back (docs/specs/gateway-downlink.md §10):
 *   POST /api/gateway/tx {observer, target, tx, own} → 202 {id} · 4xx {error, reason} · 429 with Retry-After
 *     · CoreScope's own 500/503 {error, queued: false} (503 with Retry-After)
 *   WebSocket {type: 'downlink_result', data: {id, status, reason}}: each status change of a command
 *   WebSocket {type: 'packet', data: {hash, raw_hex, …}}: every packet heard, the target's answers included
 *   {type: 'feed_gap'} (FEED_GAP, from the page, not the server): the live feed dropped or opened again, so
 *                  messages meanwhile may be lost; a step that then runs out of time does not say how far it got
 *
 * The key is injected, so the transport never holds one:
 *   key.pubKey()   the session key's public key (Uint8Array), or null before it exists
 *   key.open(pkt)  → Promise<reply | null>: the packet opened and checked as an answer to that key
 *                  (MeshRemote.readReply with a secret, or with the console's node cipher)
 * A packet is offered to key.open only when its destination hash is the
 * key's first byte and its source hash the target's, once per transmission.
 *
 * Also here, because both sessions use them: the observers a command can go
 * through and their labels, the texts for a refused POST, a status and a
 * timeout, the answer checks (phase 2's on top of phase 1's), and what is said
 * of a repeater on firmware before 1.14, which cannot answer (the node page's
 * telemetry and the console's overview use it too).
 *
 * No DOM, no HTML: the admin console loads this file too, under its
 * Trusted Types CSP. IIFE attaching window.MeshSession; module.exports under
 * Node.
 */
(function () {
  'use strict';

  var MR = typeof window !== 'undefined' ? window.MeshRemote : require('./mesh-remote.js');
  var MC = typeof window !== 'undefined' ? window.MeshCrypto : require('./mesh-crypto.js');

  // Per step: the POST, queue, MQTT, LoRa both ways, ingest and the 1 s
  // WebSocket poll. A customizer value later.
  var ANSWER_MS = 20000;
  var MAX_SEEN = 500;
  // After an answer that came by flood: no copy of it heard for QUIET_MS,
  // or SETTLE_MAX_MS after it, before the next send (createTransport's
  // follow). The observed relays of one flood lasted up to 6 s.
  // Customizer values later, if the air says so.
  var QUIET_MS = 2000;
  var SETTLE_MAX_MS = 6000;
  var FLOOD_WAIT_TEXT = 'Waiting for the repeaters nearby to stop passing on its answer…';
  // A DIRECT answer heard from the target while a repeater in between still
  // has to pass it on: the next send waits for that.
  var HOP_WAIT_TEXT = 'Waiting for the repeater in between to pass on its answer…';
  var MAX_EARLY = 50;
  // FIRMWARE_VER_LEVEL in a login answer: 2 today, 0 from firmware before it.
  var MAX_FIRMWARE_LEVEL = 32;

  function num(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  // Why CoreScope refused a command: on the POST, or later on the WebSocket
  // (the ingestor checks again, cmd/ingestor/gateway.go).
  var REFUSALS = {
    not_verified_owner: 'Only a verified owner of this repeater can send to it.',
    observer_unavailable: 'That observer no longer offers remote access. Reload the page to pick another.',
    seen_before: 'CoreScope has seen this packet before. Try again.',
    cli_disabled: 'CLI commands are not allowed through the gateway.',
    target_mismatch: 'The packet was not addressed to this repeater.',
    target_not_repeater: 'CoreScope does not list this node as a repeater, and remote access reaches repeaters only.',
    account_limit: 'Your account has sent as many commands as it may this hour. Try again later.',
    flood_limit: 'A flooded login to this repeater went out lately. Try again in a few minutes.',
    instance_limit: 'This site has sent as many commands as it may this hour. Try again later.',
    expired: 'The command waited too long and was not sent. Try again.',
    no_source: 'CoreScope cannot reach that observer’s broker.',
    bad_request: 'CoreScope could not read the command.',
    // CLI: only the admin console sends it.
    cli_console_only: 'CLI commands go only through the admin console.',
    observer_not_owned: 'MeshView sends only through an observer on a node your account owns. Pick one of your own observers.',
    observer_no_cli: 'That observer does not pass CLI replies on. Pick one that can.',
    cli_limit: 'Your account has sent as many CLI commands as it may this hour. Try again later.',
    // gateway.allowCompanions: the ingestor checks it again before it sends.
    gateway_closed: 'This site no longer lets your account use remote access.',
    // A packet with hops: the route is not one the server offers now.
    hop_invalid: 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.',
  };

  // The ways a session's packets go, from the route picked: { to, back }, to
  // the target and back from it. None, or a route with no hops: no hops both
  // ways (MeshRemote.NO_HOPS, shared). A route through repeaters in between is
  // 1 to MAX_ROUTE_HOPS different 2-byte hops (more than one only as the
  // owner's own route), there in order and back the other way
  // (MeshRemote.loginRoutes), as copies. Anything else is null: the session
  // refuses it (ROUTE_REFUSED) before it makes a key or a packet.
  var ROUTE_REFUSED = 'That route cannot be used. Pick another, or reload the page.';
  // The most repeaters in between a route may have (gateway.MaxRouteHops).
  var MAX_ROUTE_HOPS = 4;
  function routeWays(route) {
    if (route == null) return { to: MR.NO_HOPS, back: MR.NO_HOPS };
    if (typeof route !== 'object' || !Array.isArray(route.hops)) return null;
    if (!route.hops.length) return { to: MR.NO_HOPS, back: MR.NO_HOPS };
    var hops = route.hops;
    if (route.hashSize !== 2 || hops.length > MAX_ROUTE_HOPS) return null;
    for (var i = 0; i < hops.length; i++) {
      if (typeof hops[i] !== 'string' || !/^[0-9a-f]{4}$/.test(hops[i]) || hops.indexOf(hops[i]) !== i) return null;
    }
    var w = MR.loginRoutes({}, { hashSize: 2, hops: hops });
    return { to: w.toTarget, back: w.back };
  }

  // Why the observer dropped a command (docs/specs/gateway-downlink.md §5).
  var DROPS = {
    disabled: 'remote access was turned off on it',
    no_time: 'its clock is not set',
    expired: 'it came too late',
    exp_too_far: 'its expiry was too far ahead',
    duplicate: 'it had the same packet already',
    budget: 'its airtime for the hour is used up',
    queue_full: 'too many packets were waiting on it',
  };

  // The text for a refused POST /api/gateway/tx.
  function refusalText(status, body, retryAfter) {
    var reason = body && typeof body.reason === 'string' ? body.reason : '';
    if (status === 401) return 'You are signed out. Sign in again to use remote access.';
    if (status === 404) return 'Remote access is off on this site.';
    if (status === 429) {
      var s = num(retryAfter);
      return 'Too many commands. Try again' + (s != null && s > 0 ? ' in ' + Math.ceil(s) + ' s.' : ' shortly.');
    }
    if (status === 503) return 'The gateway queue is full. Try again shortly.';
    if (REFUSALS[reason]) return REFUSALS[reason];
    if (status === 422) return 'CoreScope refused the packet' + (reason ? ' (' + reason + ').' : '.');
    return 'CoreScope refused the command (HTTP ' + status + (reason ? ', ' + reason : '') + ').';
  }

  var UNCONFIRMED = 'CoreScope could not confirm that the observer got it';
  // The one failed publish that says no broker got it: CoreScope had no
  // connection. Any other (no PUBACK in time, a connection lost after the
  // PUBLISH was written) may still go out.
  var NOT_PUBLISHED_REASON = 'source_not_connected';
  function unconfirmed(status, reason) {
    return status === 'publish_failed' && reason !== NOT_PUBLISHED_REASON;
  }
  // The observer's 'unknown' (contract §5: the packet may have gone out).
  var UNKNOWN_TEXT = 'The observer could not tell whether it went out.';

  // A command's status on the WebSocket, as { text, kind, final }. final:
  // nothing more will happen to it; kind: 'pending', 'ok' or 'error'.
  function resultText(status, reason) {
    var why = reason ? ' (' + reason + ')' : '';
    var drop = DROPS[reason] ? ': ' + DROPS[reason] : why;
    switch (status) {
      case 'published': return { text: 'Handed to the observer…', kind: 'pending', final: false };
      case 'sent': return { text: 'Sent on air. Waiting for the answer…', kind: 'pending', final: false };
      case 'unknown': return { text: UNKNOWN_TEXT + ' Waiting for an answer…', kind: 'pending', final: false };
      case 'dropped': return { text: 'The observer dropped it' + drop + '.', kind: 'error', final: true };
      case 'failed': return { text: 'The observer could not send it' + why + '.', kind: 'error', final: true };
      case 'refused': return { text: REFUSALS[reason] || 'Refused before sending' + why + '.', kind: 'error', final: true };
      case 'publish_failed':
        // No PUBACK in time (contract §9), or the connection went after the
        // PUBLISH was written: the broker may have it, so it may still go
        // out. Not final; exchange calls it 'unconfirmed' (unconfirmed()).
        if (unconfirmed(status, reason)) return { text: UNCONFIRMED + '. It may still go out. Waiting…', kind: 'pending', final: false };
        return { text: 'CoreScope could not reach the observer.', kind: 'error', final: true };
      default: return { text: 'Status ' + String(status) + why + '.', kind: 'error', final: true };
    }
  }

  // Whether a step's status says its packet never went on air: one of the
  // final statuses above, busy from send's own retry, or a refusal of the
  // POST (http_<code>: notQueued). A step that ran out of time with any
  // other status (no PUBACK, the observer took it and did not report, no
  // status at all, a live feed that dropped, a POST whose answer never came
  // or was not CoreScope's) may have sent it.
  var NOT_SENT = ['busy', 'refused', 'dropped', 'failed', 'publish_failed'];
  function notSent(status) {
    return typeof status === 'string' && (status.indexOf('http_') === 0 || NOT_SENT.indexOf(status) >= 0);
  }

  // Whether a step that waited for 'sent' (no match) put its packet on air,
  // from what send resolved: true when the observer reported it sent, false
  // when nothing went (notSent), null when it may have: the observer could
  // not tell ('unknown', UNKNOWN_TEXT), or the step ended with no final
  // status (its error says how far it got).
  function onAir(r) {
    if (r.sent) return r.status === 'unknown' ? null : true;
    return notSent(r.status) ? false : null;
  }

  // Whether an answer to the POST that is not a 202 with an id says nothing
  // was queued: a 4xx from CoreScope or anything in front of it means the
  // request went no further, and CoreScope marks its own 500 and 503
  // queued: false, as each comes before it queues anything. Any other
  // answer (a proxy's 5xx, even with a JSON error of its own, a 2xx without
  // an id) can come for a request CoreScope already queued.
  function notQueued(r) {
    if (r.status >= 400 && r.status < 500) return true;
    if (r.status < 500) return false;
    return !!r.body && typeof r.body === 'object' && r.body.queued === false;
  }

  // What a step says when the POST's answer was not CoreScope's.
  function lostAnswerText(code) {
    return 'CoreScope\'s answer did not come through (HTTP ' + code + '), so this page cannot tell whether it took the command. It may have gone out.';
  }

  // Every packet with no hops goes at path length 0x40 (MeshRemote.NO_HOPS).
  // Path modes came in MeshCore commit 3e76161e, first released in
  // 1.14.0 (3fe2dd7f); firmware before it (1.13.0 is e2571acc) reads 0x40 as
  // 64 path bytes and drops the packet, so such a repeater cannot answer
  // anything this site sends (docs/specs/gateway-downlink.md, the as-built
  // note after §14, and §15). Said where the repeater's version is known
  // not where no answer came: there it read as a guess, also for
  // a repeater that had answered before.
  var PATH_MODES_FROM = { major: 1, minor: 14 };
  var OLD_FIRMWARE_UPDATE = 'This firmware is older than 1.14, so the repeater cannot answer anything this site sends. ' +
    'Update it to 1.14 or later.';

  // A repeater's firmware version as it reports it, as {major, minor,
  // patch}, or null. The firmware's FIRMWARE_VERSION is "v1.14.0"; a build
  // adds "-<commit>" (an observer build ".<build>-observer…-<commit>"), the
  // owner info the server's telemetry reads starts with it, and `ver`
  // answers "<version> (Build: <date>)" (CommonCLI.cpp). Anything else is
  // null, and then nothing is said of it.
  var FIRMWARE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?=$|[.\-\s])/;
  function firmwareVersion(s) {
    var m = typeof s === 'string' ? FIRMWARE_RE.exec(s) : null;
    return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
  }

  // The line for a repeater whose version reads as before 1.14.0; '' for
  // a later one, or one that cannot be read.
  function oldFirmwareText(s) {
    var v = firmwareVersion(s);
    var old = v && (v.major < PATH_MODES_FROM.major || (v.major === PATH_MODES_FROM.major && v.minor < PATH_MODES_FROM.minor));
    return old ? OLD_FIRMWARE_UPDATE : '';
  }

  // What a step that ran out of time says, by how far the command got: taken
  // is whether CoreScope answered the POST with an id, wantsAnswer whether
  // the step waits for the repeater's answer (else only for 'sent'), last
  // the latest status on the WebSocket (null: none came; 'unconfirmed': no
  // PUBACK in time, see resultText).
  // gap: the live feed dropped or opened again during the wait (a server
  // restart, a deploy), so a status or the answer may have come unseen, and
  // an uncertain delivery is said to be unknown, never not sent.
  function timeoutText(taken, wantsAnswer, last, secs, gap) {
    var within = ' within ' + secs + ' s';
    if (!taken) return 'CoreScope did not answer' + within + '.';
    if (gap) return last === 'sent' && wantsAnswer ? FEED_GAP_SENT_TEXT : FEED_GAP_TEXT;
    // No status at all: the ingestor never took it (stalled, restarting), and
    // a request that waits too long is refused, never sent late.
    if (last == null) return 'CoreScope took the command but did not hand it to the observer' + within + ', so it most likely did not go out.';
    if (last === 'unconfirmed') {
      return UNCONFIRMED + (wantsAnswer ? ', and no answer came' : ', and the observer did not report sending it') + within + '. It may have gone out.';
    }
    if (last === 'published') return 'The observer took it but did not report sending it' + within + '.';
    if (!wantsAnswer) return 'The observer did not report sending it' + within + '.';
    if (last === 'sent') {
      return 'Sent on air, but no answer was heard' + within + '. The repeater may not hear this observer, or no observer heard its answer.';
    }
    return 'No answer' + within + '.';
  }

  // The node page and the console when the observer list is empty: the
  // gateway lists only the account's own Scouts (contract §9, Q10).
  // NO_OWN_SCOUT when the account owns none (own_scouts 0): each page adds
  // how to link one. OWN_SCOUT_QUIET when it owns one that has not reported
  // within the gateway's freshness window.
  var NO_OWN_SCOUT = 'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access.';
  var OWN_SCOUT_QUIET = 'MeshView sends only through observers on nodes your account owns, and none of yours has reported lately that it offers remote access. Check that it is on and online.';

  // ownOnly is a gateway list (the observers, the routes or the hops call's
  // observers) without the entries the server offers this account only as
  // a site admin (siteAdmin true): those carry Ping and Guest status, never
  // telemetry (§9, Q10). A new list; holes are dropped.
  function ownOnly(list) {
    return (Array.isArray(list) ? list : []).filter(function (x) { return !!x && x.siteAdmin !== true; });
  }

  // noOwnScout reads a gateway observers answer (its data): '' when it
  // lists an observer, else 'quiet' when the account owns a Scout that is
  // quiet now (own_scouts), else 'none'.
  function noOwnScout(gw) {
    if (gw && Array.isArray(gw.observers) && gw.observers.length) return '';
    return gw && Number(gw.own_scouts) > 0 ? 'quiet' : 'none';
  }

  var FEED_GAP = 'feed_gap';
  var FEED_GAP_TEXT = 'The connection to CoreScope dropped while this page waited, so it did not see how the command went. It may have gone out.';
  var FEED_GAP_SENT_TEXT = 'Sent on air, but the connection to CoreScope dropped while this page waited, so it may have missed the answer.';

  function upper(s) { return String(s == null ? '' : s).toUpperCase(); }

  // Less than this much airtime left (the label says under "1.0 s") and
  // the observer drops what it is sent ('dropped budget'): even a ping takes
  // about 0.5 s on air. The observer decides, and its hour rolls, so
  // CoreScope still sends; the page only offers it last and warns.
  var SPENT_MS = 1000;
  function spent(c) { return c.leftMs < SPENT_MS; }

  // The observers a command can go through: usable gateway observers that
  // received this node's own transmission (Heard By, direct). Those with
  // airtime left first, then best mean SNR, then the most airtime left. A
  // direct send has no hops, so an observer that only heard the node through
  // relays cannot reach it.
  //
  // routes: the routes call's list for the node
  // (GET /api/gateway/routes/{pubkey}); those through a repeater in between
  // follow the direct ones, in the same order, as "observer via M". Their
  // observer must be usable in gwObservers, which gives its airtime now;
  // snr is the observer's of M's transmissions. Each carries route (one
  // 2-byte hop, as routeWays takes it) and hop ({ prefix, name }); a direct
  // one has neither, as before. One observer can be both, so a picker keys
  // them by candidateKey.
  function candidates(gwObservers, directObservers, routes) {
    var direct = {};
    (Array.isArray(directObservers) ? directObservers : []).forEach(function (o) {
      if (o && o.observer_id) direct[upper(o.observer_id)] = o;
    });
    var usable = {};
    (Array.isArray(gwObservers) ? gwObservers : []).forEach(function (o) {
      if (o && o.usable === true && typeof o.id === 'string' && !usable[upper(o.id)]) usable[upper(o.id)] = o;
    });
    var heard = (Array.isArray(gwObservers) ? gwObservers : []).filter(function (o) {
      return o && o.usable === true && typeof o.id === 'string' && direct[upper(o.id)];
    }).map(function (o) {
      var d = direct[upper(o.id)];
      return entry(o, d.observer_name, d.avgSnr);
    }).sort(byChance);
    var seen = {};
    // A route through one hop (the routes call's hops, a list); a
    // session takes no chain yet, so one is left out.
    var oneHop = function (r) { return r && Array.isArray(r.hops) && r.hops.length === 1 ? r.hops[0] : null; };
    var via = (Array.isArray(routes) ? routes : []).filter(function (r) {
      var h = oneHop(r);
      if (!h || typeof r.observer !== 'string' || typeof h.prefix !== 'string' || !/^[0-9a-f]{4}$/.test(h.prefix)) return false;
      var o = usable[upper(r.observer)];
      var key = o && upper(o.id) + '~' + h.prefix;
      if (!o || seen[key]) return false;
      seen[key] = true;
      return true;
    }).map(function (r) {
      var h = oneHop(r);
      var c = entry(usable[upper(r.observer)], r.observerName, r.snr);
      c.route = { hashSize: 2, hops: [h.prefix] };
      c.hop = { prefix: h.prefix, name: String(h.name || '') };
      return c;
    }).sort(byChance);
    return heard.concat(via);
  }

  // A candidate through the gateway observer o (an entry of
  // GET /api/gateway/observers): name the list's, else name; its airtime
  // left and whether it passes CLI replies on.
  function entry(o, name, snr) {
    return {
      id: o.id,
      name: String(o.name || name || ''),
      iata: String(o.iata || ''),
      snr: num(snr),
      leftMs: Math.max(0, num(o.left_ms) || 0),
      cli: o.cli === true,
    };
  }

  // The owner's own route as a candidate, for a picker that
  // offers it beside the routes call's: through gwObserver, usable now,
  // along hops (2-byte prefixes in order from it; none for direct), with
  // own set, so the transport marks its POSTs own (deps.own). null for an
  // observer that cannot be used or hops routeWays refuses. Its key in a
  // picker is OWN_KEY: one own route at a time.
  var OWN_KEY = 'own';
  function ownCandidate(gwObserver, hops) {
    var o = gwObserver;
    if (!o || o.usable !== true || typeof o.id !== 'string') return null;
    var route = Array.isArray(hops) && hops.length ? { hashSize: 2, hops: hops.slice() } : null;
    if (!routeWays(route)) return null;
    var c = entry(o, '', null);
    c.route = route;
    c.own = true;
    return c;
  }

  // Those with airtime left first, then best mean SNR, then the most
  // airtime left.
  function byChance(a, b) {
    if (spent(a) !== spent(b)) return spent(a) ? 1 : -1;
    var sa = a.snr == null ? -Infinity : a.snr;
    var sb = b.snr == null ? -Infinity : b.snr;
    if (sa !== sb) return sb > sa ? 1 : -1;
    return b.leftMs - a.leftMs;
  }

  // A candidate's key in a picker: its id, and for one through a repeater
  // in between also the hop ("id~5a17"), so the same observer direct and
  // via M are two choices; OWN_KEY for the own route.
  function candidateKey(c) {
    if (c.own) return OWN_KEY;
    return c.hop ? c.id + '~' + c.hop.prefix : c.id;
  }

  function observerName(c) {
    return (c.name || c.id.slice(0, 8)) + (c.iata ? ' (' + c.iata + ')' : '');
  }

  // "via M (5a17)" for a candidate through a repeater in between, "your
  // own route via 5a17 → 77aa" for the own route, else ''.
  function viaName(c) {
    if (c && c.own) return 'your own route' + (c.route ? ' via ' + c.route.hops.join(' → ') : ', direct');
    return c && c.hop ? 'via ' + (c.hop.name ? c.hop.name + ' (' + c.hop.prefix + ')' : c.hop.prefix) : '';
  }

  // The airtime left in tenths of a second, cut down, so under 1.0 s is
  // spent: a command takes 0.3–0.5 s on air, so each one shows.
  function observerLabel(c) {
    var parts = [observerName(c)];
    if (c.hop || c.own) parts.push(viaName(c));
    if (c.snr != null) parts.push('SNR ' + c.snr.toFixed(1) + ' dB');
    parts.push((Math.floor(c.leftMs / 100) / 10).toFixed(1) + ' s airtime left');
    return parts.join(' · ');
  }

  // The warning under the picker for a spent observer ('' for one with
  // airtime, or none). It says less than a second, as the label shows tenths
  // ("no airtime" must not stand under "0.4 s airtime left").
  function airtimeHint(c) {
    if (!c || !spent(c)) return '';
    return observerName(c) + ' had less than a second of airtime left at its last report, so it will probably drop a command sent now. ' +
      'Its airtime comes back as the hour goes on.';
  }

  // A login answer, as MyMesh::handleLoginReq makes it: clock (4) |
  // RESP_SERVER_LOGIN_OK (0) | 0 | isAdmin | permissions | 4 random |
  // firmware level, then the cipher's zero padding (less than a block).
  // Nothing ties it to our request, so every fixed byte is checked: with the
  // 2-byte MAC a forged packet passes about once in 2^66, not 2^24.
  function loginShape(p) {
    if (!p || p.length < 13 || p.length - 13 >= 16) return false;
    if (p[4] !== 0 || p[5] !== 0 || p[6] !== ((p[7] & 3) === 3 ? 1 : 0) || p[12] > MAX_FIRMWARE_LEVEL) return false;
    for (var i = 13; i < p.length; i++) if (p[i] !== 0) return false;
    return true;
  }

  // A login answer counts only while the login is pending, in the shape
  // above. Its first four bytes are the repeater's clock, never the tag of
  // one of our requests: an answer to any request this key sent (answered or
  // not) starts with that request's tag and is refused, however its bytes
  // fall. The login's own timestamp is not one of them: with the clocks in
  // step the repeater's clock may read just that. Our own login sent back to
  // us would start with it too, but MeshRemote never opens a block we sealed
  // (isOwnEcho). And its clock is later than any login answer this key took
  // before, since the repeater's getCurrentTimeUnique() only rises, so an old
  // one sent again does not count.
  function loginMatch(reply, sentTags, lastClock) {
    var login = checkedLogin(reply, sentTags);
    return login && later(login.timestamp, lastClock) ? login : null;
  }

  // loginMatch's checks but the clock: the login answer, or null.
  function checkedLogin(reply, sentTags) {
    if (!reply || !loginShape(reply.response)) return null;
    var la = MR.loginAnswer(reply);
    return la && !sentTags.has(la.login.timestamp) ? la.login : null;
  }

  // Whether an answer's clock is later than lastClock, the last one taken.
  // One that passed every other check and is behind (older, not equal) is
  // refused all the same: it cannot be told from an old answer sent again.
  // onBehind(clock), when given, hears of it, so the screen can say an
  // answer came whose clock is behind, as after a node without a
  // battery-backed clock restarted. An equal clock is the last
  // answer taken itself.
  function later(clock, lastClock, onBehind) {
    if (clock > (lastClock || 0)) return true;
    if (clock < lastClock && typeof onBehind === 'function') onBehind(clock);
    return false;
  }

  // A phase 2 key's login answer (§10): as loginMatch, and its four random
  // bytes (8–11) are not all zero. The key's own blank login, relabelled as
  // an answer, would open to its timestamp and zeros. onBehind as later.
  function phase2LoginMatch(reply, sentTags, lastClock, onBehind) {
    var login = checkedLogin(reply, sentTags);
    if (!login) return null;
    var p = reply.response;
    if (!(p[8] | p[9] | p[10] | p[11])) return null;
    return later(login.timestamp, lastClock, onBehind) ? login : null;
  }

  // An access-list answer (§10): it answers the pending request (its tag),
  // has the list's own shape (MeshRemote.parseAccessList), holds this key's
  // own 6-byte prefix as an admin, as every real list does because only an
  // admin may ask, and is not also a login answer, whose clock could equal
  // the tag.
  function accessListMatch(reply, tag, ownPubKey) {
    if (!reply || !MR.answers(reply, tag) || loginShape(reply.response)) return null;
    var list = MR.parseAccessList(reply.response);
    if (!list) return null;
    var own = MC.toHex(ownPubKey.subarray(0, 6));
    return list.entries.some(function (e) { return e.admin && e.prefix === own; }) ? list : null;
  }

  // A CLI reply (§10, phase 2): a TXT_MSG typed TXT_TYPE_CLI_DATA with
  // attempt 0, in the firmware's shape (valid UTF-8, then zero padding of
  // less than one block), that starts with the pending command's two
  // characters and "|", which handleCommand reflects. Commands go out typed
  // TXT_TYPE_CLI_COMMAND, so one heard back never passes. Its first four
  // bytes are the repeater's clock (getCurrentTimeUnique, as a login
  // answer's), so it is later than any answer this key took before and is
  // never the tag of a request this key sent. Resolves { timestamp, text }
  // with the prefix cut, or null. onBehind as later.
  function cliMatch(reply, prefix, sentTags, lastClock, onBehind) {
    var c = reply && reply.cli;
    if (!c || c.txtType !== MR.TXT_TYPE_CLI_DATA || c.attempt !== 0 || !c.padded || !c.utf8) return null;
    if (sentTags.has(c.timestamp) || c.text.slice(0, 3) !== prefix + '|') return null;
    return later(c.timestamp, lastClock, onBehind) ? { timestamp: c.timestamp, text: c.text.slice(3) } : null;
  }

  // deps: {
  //   target        the repeater's public key (32 bytes)
  //   observer()    the observer id to send through
  //   post(body)    → Promise<{ status, body, retryAfter }> for POST /api/gateway/tx
  //   listen(fn)    subscribes fn to WebSocket messages; returns the unsubscribe
  //   now()         ms; sleep(ms) → Promise; setTimer(fn, ms) / clearTimer(t)
  //   spacingMs     the least time between two commands to one observer
  //   answerMs      how long one step waits (default ANSWER_MS)
  //   maxSeen       bound of the remembered packet hashes (tests)
  //   onDrop(reason)  optional: the observer dropped a command (§5 reason)
  //   onRefused(reason)  optional: CoreScope refused a command, the POST or
  //                   its result, and said why (observer_not_owned: the
  //                   caller's list of observers is out of date)
  //   onSent()        optional: the observer reported a command sent
  //   quietMs       optional: after an answer that came by flood, the next
  //                 send waits until no copy of it was heard for this long
  //                 (QUIET_MS on the node page), and after a DIRECT answer
  //                 heard with hops still to go, until the last hop's copy;
  //                 off without it
  //   settleMaxMs   the longest that wait lasts after the answer
  //                 (default SETTLE_MAX_MS)
  // }
  // key: { pubKey(), open(pkt) } as above.
  function createTransport(deps, key) {
    var st = { lastSendAt: null, closed: false, abort: null, follow: null };
    // Each transmission tried, by id: true once a copy of it with no hop
    // left was heard (the last hop passed it on), which can be while its
    // first copy is still being opened.
    var seen = new Map();
    var answerMs = deps.answerMs || ANSWER_MS;
    var maxSeen = deps.maxSeen || MAX_SEEN;
    var quietMs = deps.quietMs > 0 ? deps.quietMs : 0;
    var settleMaxMs = deps.settleMaxMs > 0 ? deps.settleMaxMs : SETTLE_MAX_MS;

    // One transmission's id: its hash, which every copy of it shares.
    function packetId(data) {
      return typeof data.hash === 'string' && data.hash ? data.hash : data.raw_hex;
    }

    // The hops a heard copy still has to go: its own path_json (a later
    // copy's raw_hex on the WebSocket is the transmission's first), else the
    // path of its raw bytes (pkt when parsed already); null when unreadable.
    function hopsLeft(data, pkt) {
      if (typeof data.path_json === 'string') {
        try {
          var path = JSON.parse(data.path_json);
          if (Array.isArray(path)) return path.length;
        } catch (e) { /* the raw bytes, below */ }
      }
      if (!pkt) {
        try { pkt = MR.parsePacket(MC.fromHex(data.raw_hex)); } catch (e) { return null; }
      }
      return pkt ? pkt.path.length : null;
    }

    // A heard packet, opened when it is from the target to our key, as
    // { reply, pkt }. Each transmission is tried once: its other
    // observations repeat it.
    function read(data) {
      var pub = key.pubKey();
      if (!pub || !data) return Promise.resolve(null);
      var raw;
      try { raw = MC.fromHex(data.raw_hex); } catch (e) { return Promise.resolve(null); } // not a hex string
      var pkt = MR.parsePacket(raw);
      if (!pkt || pkt.payload.length < 2 || pkt.payload[0] !== pub[0] || pkt.payload[1] !== deps.target[0]) return Promise.resolve(null);
      var id = packetId(data);
      if (seen.has(id)) {
        if (!seen.get(id) && hopsLeft(data, pkt) === 0) seen.set(id, true);
        return Promise.resolve(null);
      }
      seen.set(id, false);
      if (seen.size > maxSeen) seen.delete(seen.keys().next().value);
      try {
        return Promise.resolve(key.open(pkt)).then(function (reply) {
          return reply ? { reply: reply, pkt: pkt } : null;
        }, function () { return null; });
      } catch (e) {
        return Promise.resolve(null);
      }
    }

    // Sends one packet. With match, waits for the answer match picks from
    // the target's replies; without, for 'sent' (or 'unknown'). The wait
    // starts with the POST, so a POST that never comes back ends it too.
    // Resolves { answer, ms } | { sent } | { busy } | { error, status, timedOut }
    // (status the latest one, 'unconfirmed' for no PUBACK in time)
    // | { error, status: 'http_<code>', retryAfter } (retryAfter only when
    // the refusal gave one, in seconds).
    function exchange(tx, match, progress) {
      return new Promise(function (resolve) {
        var id = null;
        var done = false;
        var timer = null;
        var early = [];
        var last = null;
        var gap = false;
        var started = deps.now();
        var unlisten = function () {};
        function finish(r) {
          if (done) return;
          done = true;
          st.abort = null;
          if (timer) deps.clearTimer(timer);
          resolve(r);
          unlisten();
        }
        function onResult(d) {
          // Delivery unknown is its own status, so no caller reads it as
          // publish_failed (not sent).
          last = unconfirmed(d.status, d.reason) ? 'unconfirmed' : d.status;
          if (d.status === 'refused' && d.reason === 'observer_busy') return finish({ busy: true });
          if (d.status === 'dropped' && typeof deps.onDrop === 'function') deps.onDrop(d.reason);
          if (d.status === 'refused' && d.reason && typeof deps.onRefused === 'function') deps.onRefused(d.reason);
          if (d.status === 'sent' && typeof deps.onSent === 'function') deps.onSent();
          var t = resultText(d.status, d.reason);
          if (t.final) return finish({ error: t.text, status: d.status });
          if (!match && (d.status === 'sent' || d.status === 'unknown')) return finish({ sent: true, status: d.status });
          progress(t.text, t.kind);
        }
        st.abort = function () { finish({ error: 'Stopped.' }); };
        unlisten = deps.listen(function (msg) {
          if (!done && msg && msg.type === FEED_GAP) { gap = true; return; }
          if (done || !msg || !msg.data) return;
          if (msg.type === 'downlink_result') {
            // Every browser gets every command's results; ours come last.
            if (id === null) { early.push(msg.data); if (early.length > MAX_EARLY) early.shift(); return; }
            if (msg.data.id === id) onResult(msg.data);
          } else if (match && msg.type === 'packet') {
            var pid = packetId(msg.data);
            var data = msg.data;
            read(data).then(function (got) {
              if (done || !got) return;
              var reply = got.reply;
              var a = match(reply);
              if (!a) return;
              var r = { answer: a, ms: deps.now() - started };
              if (reply.via) { r.flood = true; follow(pid, false); }
              else if (hopsLeft(data, got.pkt) > 0 && !seen.get(pid)) follow(pid, true);
              finish(r);
            });
          }
        });
        timer = deps.setTimer(function () {
          var secs = Math.round(answerMs / 1000);
          finish({
            error: timeoutText(id !== null, !!match, last, secs, gap),
            status: id === null ? 'network' : last || 'timeout',
            timedOut: true,
          });
        }, answerMs);
        // Spacing counts from here: a command may go out even if its 202 is
        // lost or comes after the answer.
        st.lastSendAt = deps.now();
        var body = { observer: deps.observer(), target: MC.toHex(deps.target), tx: MC.toHex(tx) };
        // The owner's own route: the server checks its hops
        // by the own-route rules, not the routes it offers.
        if (typeof deps.own === 'function' && deps.own() === true) body.own = true;
        deps.post(body).then(function (r) {
          if (done) return;
          if (r.status !== 202 || !r.body || typeof r.body.id !== 'string') {
            // Not CoreScope's answer: it may have queued the command, and
            // its id never came, so no result can be matched.
            if (!notQueued(r)) return finish({ error: lostAnswerText(r.status), status: 'network' });
            var refused = { error: refusalText(r.status, r.body, r.retryAfter), status: 'http_' + r.status };
            // Seconds, as the Retry-After header gave them, for a caller
            // that waits for more than this one send.
            var after = num(r.retryAfter);
            if (after != null && after > 0) refused.retryAfter = after;
            // The send limit a 429 names (account, cli, flood or instance),
            // when it names one: everyone's limit is worded apart.
            if (r.body && typeof r.body.window === 'string' && r.body.window) refused.window = r.body.window;
            if (r.body && typeof r.body.reason === 'string' && r.body.reason && typeof deps.onRefused === 'function') deps.onRefused(r.body.reason);
            return finish(refused);
          }
          id = r.body.id;
          var held = early;
          early = null;
          held.forEach(function (d) { if (!done && d.id === id) onResult(d); });
        }, function () {
          finish({ error: 'Could not reach CoreScope.', status: 'network' });
        });
      });
    }

    // An answer that came by flood is passed on by the repeaters around the
    // target for seconds after it. A packet sent into that is often lost:
    // a repeater does not hear while it sends (the guest PATH).
    // So its copies are followed (every observation of the transmission is
    // a WebSocket packet with its hash), and the next send waits until none
    // came for quietMs, at most settleMaxMs after the answer.
    //
    // A DIRECT answer heard from the target itself, with hops still to go,
    // is passed on by those repeaters after it (one was seen to come 4 s
    // later, so quiet is no measure here): with hop, the wait ends when
    // a copy with no hop left is heard, the last hop's, or settleMaxMs after
    // the answer.
    function follow(id, hop) {
      if (!quietMs || st.closed || !id) return;
      if (st.follow) endFollow(st.follow);
      var started = deps.now();
      var quiet = hop ? Infinity : quietMs; // quiet is no measure for a hop
      var f = { last: started, hop: hop, timer: null, done: false, unlisten: null, resolve: null };
      f.promise = new Promise(function (res) { f.resolve = res; });
      function check() {
        f.timer = null;
        var now = deps.now();
        var due = Math.min(f.last + quiet, started + settleMaxMs);
        if (now >= due) return endFollow(f);
        f.timer = deps.setTimer(check, due - now);
      }
      f.unlisten = deps.listen(function (msg) {
        if (f.done || !msg || msg.type !== 'packet' || !msg.data || packetId(msg.data) !== id) return;
        f.last = deps.now();
        if (hop && hopsLeft(msg.data) === 0) endFollow(f);
      });
      st.follow = f;
      f.timer = deps.setTimer(check, Math.min(quiet, settleMaxMs));
    }

    function endFollow(f) {
      if (f.done) return;
      f.done = true;
      if (f.timer) deps.clearTimer(f.timer);
      f.unlisten();
      if (st.follow === f) st.follow = null;
      f.resolve();
    }

    // Spaced as the ingestor spaces commands to one observer, and after a
    // flooded answer's copies (follow); a refusal for being too close
    // (nothing went on air) is sent again once.
    async function send(tx, match, progress) {
      for (var attempt = 0; attempt < 2; attempt++) {
        if (st.follow) {
          progress(st.follow.hop ? HOP_WAIT_TEXT : FLOOD_WAIT_TEXT, 'pending');
          await st.follow.promise;
        }
        if (st.lastSendAt != null) {
          var wait = st.lastSendAt + deps.spacingMs + 250 - deps.now();
          if (wait > 0) await deps.sleep(wait);
        }
        if (st.closed) return { error: 'Stopped.' };
        var r = await exchange(tx, match, progress);
        if (!r.busy) return r;
        progress('The observer is busy. Trying again…', 'pending');
      }
      return { error: 'The observer stayed busy. Try again in a moment.', status: 'busy' };
    }

    function close() {
      st.closed = true;
      if (st.abort) st.abort();
      if (st.follow) endFollow(st.follow);
      seen.clear();
    }

    return {
      send: send,
      close: close,
      seenSize: function () { return seen.size; },
    };
  }

  var api = {
    ANSWER_MS: ANSWER_MS, MAX_FIRMWARE_LEVEL: MAX_FIRMWARE_LEVEL, QUIET_MS: QUIET_MS, SETTLE_MAX_MS: SETTLE_MAX_MS, FLOOD_WAIT_TEXT: FLOOD_WAIT_TEXT, HOP_WAIT_TEXT: HOP_WAIT_TEXT,
    refusalText: refusalText, resultText: resultText, notSent: notSent, onAir: onAir, notQueued: notQueued, UNKNOWN_TEXT: UNKNOWN_TEXT,
    lostAnswerText: lostAnswerText, timeoutText: timeoutText, FEED_GAP: FEED_GAP,
    OLD_FIRMWARE_UPDATE: OLD_FIRMWARE_UPDATE, NO_OWN_SCOUT: NO_OWN_SCOUT, OWN_SCOUT_QUIET: OWN_SCOUT_QUIET, noOwnScout: noOwnScout, ownOnly: ownOnly,
    firmwareVersion: firmwareVersion, oldFirmwareText: oldFirmwareText,
    loginShape: loginShape, loginMatch: loginMatch,
    phase2LoginMatch: phase2LoginMatch, accessListMatch: accessListMatch, cliMatch: cliMatch,
    candidates: candidates, candidateKey: candidateKey, observerName: observerName, observerLabel: observerLabel, airtimeHint: airtimeHint,
    ownCandidate: ownCandidate, OWN_KEY: OWN_KEY,
    createTransport: createTransport,
    routeWays: routeWays, ROUTE_REFUSED: ROUTE_REFUSED, MAX_ROUTE_HOPS: MAX_ROUTE_HOPS,
  };

  if (typeof window !== 'undefined') {
    window.MeshSession = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
