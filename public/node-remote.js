/* === CoreScope — node-remote.js (gateway downlink) ===
 *
 * "Remote access" on a repeater's full node page, for a signed-in account
 * with a VERIFIED link to it, while the gateway is on: ping (the repeater's
 * clock) and guest status and telemetry, sent through an observer that heard
 * the repeater directly (docs/specs/gateway-downlink.md §10). No password is
 * ever sent: the login is blank, so a repeater with a guest password set
 * simply does not answer it. A site admin (the account answer's
 * gatewaySiteAdmin) gets Ping and Guest status on every repeater, with a
 * line that says so, and no telemetry or console for one it does not own
 * (§9, Q10).
 *
 * Server contract (cmd/server/gateway.go):
 *   GET  /api/gateway/observers → {observers: [{id, name, iata, v, state, budget_ms, left_ms, at, usable}], spacing_ms}
 *                                 404 while the gateway is off, 401 signed out
 *   POST /api/gateway/tx {observer, target, tx} → 202 {id} · 4xx {error, reason} · 429 with Retry-After
 *     · CoreScope's own 500/503 {error, queued: false} (503 with Retry-After)
 *   WebSocket {type: 'downlink_result', data: {id, status, reason}}: each status change of a command
 *   WebSocket {type: 'packet', data: {hash, raw_hex, …}}: every packet heard, the repeater's answers included
 *
 * The browser key is a throwaway identity for the view's life
 * (MeshRemote.newIdentityFor), in memory only. Its seed, private key and
 * shared secret are zeroed when the view goes; copies made inside WebCrypto
 * and the hashing code stay until garbage collection, so this is best effort.
 * An answer counts only after the hash prefilter, the MAC, the format and the
 * match to the pending request. Server and node strings reach the page
 * through textContent only. The transport, the texts and the login checks
 * are MeshSession's (mesh-session.js), shared with the admin console. The
 * pure helpers and the session (with its I/O injected) are tested in Node
 * (test-node-remote.js).
 *
 * Where the server offers MeshView's admin console on this host name, the
 * section ends with a button that opens it in this tab, signed in with this
 * account and with this node chosen. Admin keys, the access
 * list, commands and removals all live there, on the console's own origin.
 *
 * One thing is kept, in this browser tab only (sessionStorage): the public
 * keys a repeater saved as admins because its admin password is blank, so
 * the owner can remove them and the page does not add more (blankAdmin*).
 */
(function (root) {
  'use strict';

  var MC = root.MeshCrypto;
  var MR = root.MeshRemote;
  // The transport, the texts and the login checks, shared with the admin
  // console (mesh-session.js).
  var MS = root.MeshSession || {};
  var ANSWER_MS = MS.ANSWER_MS;
  var MAX_SENT_TAGS = 256;
  var ANON_BUSY = ' A repeater answers at most 4 anonymous requests per 3 minutes, from everyone together, so it may also have been busy.';
  var RETRY_TEXT = 'No answer. Asking once more…';
  // The picker's last option, the owner's own route.
  var OWN = 'own';
  var OWN_DETAIL = 'Pick the observer and the repeaters in between below, in order from the observer. Ping and Guest status go along that route.';
  // A site admin on a repeater it does not own (gateway.siteAdminAccounts).
  var SITE_ADMIN_TEXT = 'You do not own this repeater. As a site admin you may still ping it and read its guest status through any observer that offers remote access; MeshView logs each send as a site admin\u2019s.';
  // Whether this page can offer an own route: both modules loaded.
  function ownOffered() { return !!(root.OwnRoute && root.OwnRoutePicker && typeof root.OwnRoutePicker.create === 'function'); }

  // ── Pure helpers ──────────────────────────────────────────────────────

  function upper(s) { return String(s == null ? '' : s).toUpperCase(); }

  function num(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  function duration(secs) {
    var s = Math.max(0, Math.floor(secs));
    return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }

  // A battery of 0 mV is the firmware's reading on a board without one
  // (ESP32Board.h: "not supported"), in the status and as the sensors' own
  // voltage (channel 1) alike: not 0 V.
  var NOT_REPORTED = 'Not reported';

  // The status answer (RepeaterStats) as [label, value] rows.
  function statusRows(s) {
    return [
      ['Battery', s.battMilliVolts ? (s.battMilliVolts / 1000).toFixed(2) + ' V' : NOT_REPORTED],
      ['Uptime', duration(s.upTimeSecs)],
      ['Noise floor', s.noiseFloor + ' dBm'],
      ['Last packet', 'RSSI ' + s.lastRssi + ' dBm · SNR ' + s.lastSnr.toFixed(2) + ' dB'],
      ['Packets', s.packetsRecv + ' received · ' + s.packetsSent + ' sent'],
      ['Sent', s.sentFlood + ' flood · ' + s.sentDirect + ' direct'],
      ['Received', s.recvFlood + ' flood · ' + s.recvDirect + ' direct'],
      ['Duplicates', s.floodDups + ' flood · ' + s.directDups + ' direct'],
      ['Airtime', s.airTimeSecs + ' s transmitting · ' + s.rxAirTimeSecs + ' s receiving'],
      ['Queue and errors', s.txQueueLen + ' queued · ' + s.errEvents + ' events · ' + s.recvErrors + ' receive errors'],
    ];
  }

  var LPP_UNITS = {
    voltage: ' V', current: ' A', temperature: ' °C', humidity: ' %', pressure: ' hPa', altitude: ' m',
    luminosity: ' lux', percentage: ' %', concentration: ' ppm', power: ' W', distance: ' m', energy: ' kWh',
    frequency: ' Hz', direction: '°',
  };

  function lppText(f) {
    var v = f.value;
    if (f.name === 'voltage' && f.channel === 1 && v === 0) return NOT_REPORTED;
    if (f.name === 'gps') return v.lat + ', ' + v.lon + ' · ' + v.alt + ' m';
    if (f.name === 'accelerometer') return 'x ' + v.x + ' · y ' + v.y + ' · z ' + v.z + ' g';
    if (f.name === 'gyrometer') return 'x ' + v.x + ' · y ' + v.y + ' · z ' + v.z + ' °/s';
    if (f.name === 'colour') return 'rgb(' + v.r + ', ' + v.g + ', ' + v.b + ')';
    if (f.name === 'time') return new Date(v * 1000).toISOString().replace('.000Z', 'Z');
    return String(v) + lppUnit(f.name);
  }

  // The telemetry answer's fields as [label, value] rows; the channel is
  // named when it is not the repeater's own (1, TELEM_CHANNEL_SELF).
  var LPP_LABELS = { gps: 'GPS' };

  // A field's label (node-telemetry.js names its graphs with it too).
  function lppLabel(name, channel) {
    return (LPP_LABELS[name] || name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' ')) +
      (channel !== 1 ? ' (channel ' + channel + ')' : '');
  }

  function lppUnit(name) {
    return LPP_UNITS[name] || '';
  }

  function lppRows(fields) {
    return fields.map(function (f) { return [lppLabel(f.name, f.channel), lppText(f)]; });
  }

  // The clock answer: the repeater's clock against this browser's, as it
  // was when the answer came in (the transit is in it, so "about").
  function clockRows(c, nowSecs) {
    var skew = c.clock - nowSecs;
    var rows = [
      ['Its clock', new Date(c.clock * 1000).toISOString().replace('.000Z', 'Z') + ' (' +
        (skew === 0 ? 'about the same as this browser' : 'about ' + Math.abs(skew) + ' s ' + (skew < 0 ? 'behind' : 'ahead of') + ' this browser') + ')'],
      ['Forwarding', c.forwardingDisabled ? 'off' : 'on'],
    ];
    if (c.bridge) rows.push(['Bridge', c.bridge === 'uart' ? 'UART' : 'ESP-NOW']);
    return rows;
  }

  // ── Repeaters with a blank admin password ─────────────────────────────
  //
  // A blank login to a repeater whose admin password is blank logs in as
  // admin, and handleLoginReq saves that key in its ACL (flash). Admins are
  // never evicted, so every new page's key would take one more of its 32
  // slots. The page remembers such a repeater for the browser tab, with the
  // public keys it saved, and offers no more guest logins to it. storage is
  // sessionStorage (or null); every access may throw.

  var BLANK_ADMIN_STORE = 'corescope-node-remote-blank-admin';
  var MAX_BLANK_ADMIN_NODES = 20;
  var MAX_BLANK_ADMIN_KEYS = 8;
  var KEY_RE = /^[0-9a-f]{64}$/;

  function readBlankAdmin(storage) {
    try {
      var v = storage ? JSON.parse(storage.getItem(BLANK_ADMIN_STORE) || '{}') : {};
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (e) { return {}; }
  }

  function writeBlankAdmin(storage, all) {
    try { if (storage) storage.setItem(BLANK_ADMIN_STORE, JSON.stringify(all)); } catch (e) { /* kept in the page only */ }
  }

  // The keys a repeater saved as admins, oldest first.
  function blankAdminKeys(storage, pubkey) {
    var keys = readBlankAdmin(storage)[String(pubkey).toLowerCase()];
    return Array.isArray(keys) ? keys.filter(function (k) { return typeof k === 'string' && KEY_RE.test(k); }) : [];
  }

  function rememberBlankAdmin(storage, pubkey, key) {
    var id = String(pubkey).toLowerCase();
    var all = readBlankAdmin(storage);
    var keys = blankAdminKeys(storage, id).filter(function (k) { return k !== key; });
    keys.push(String(key).toLowerCase());
    delete all[id];
    all[id] = keys.slice(-MAX_BLANK_ADMIN_KEYS);
    var ids = Object.keys(all);
    while (ids.length > MAX_BLANK_ADMIN_NODES) delete all[ids.shift()];
    writeBlankAdmin(storage, all);
    return all[id];
  }

  function forgetBlankAdmin(storage, pubkey) {
    var all = readBlankAdmin(storage);
    delete all[String(pubkey).toLowerCase()];
    writeBlankAdmin(storage, all);
  }

  // ── The session: one throwaway key, one command at a time ───────────────

  // deps: {
  //   mc            MeshCrypto.createMeshCrypto(…)
  //   random(n)     → Promise<n random bytes>
  //   maxTags       bound of the remembered tags (tests)
  //   route()       → the route picked, read once per action:
  //                 {hashSize, hops}; none or no hops: straight to the target
  //   and the transport's (MeshSession.createTransport): target, observer(),
  //   post(body), listen(fn), now(), sleep(ms), setTimer/clearTimer,
  //   spacingMs, answerMs, maxSeen, onDrop(reason), onSent(), quietMs, settleMaxMs
  // }
  function createSession(deps) {
    var st = { me: null, secret: null, lastTag: 0, lastLoginClock: 0, closed: false };
    var sentTags = new Set();
    var maxTags = deps.maxTags || MAX_SENT_TAGS;
    // The throwaway key opens what is addressed to it, through MeshRemote's
    // checks (the MAC, its own sealed blocks), once it exists.
    var transport = MS.createTransport(deps, {
      pubKey: function () { return st.me ? st.me.pubKey : null; },
      open: function (pkt) { return MR.readReply(deps.mc, pkt, st.me, deps.target, st.secret); },
    });
    var send = transport.send;

    function wipeKey(me) { if (me) { me.prvKey.fill(0); me.seed.fill(0); } }

    // The key and secret, made once. A view that goes while they are being
    // made zeroes them here, as destroy cannot reach them yet.
    async function ready() {
      if (st.closed) throw new Error('closed');
      if (st.me) return;
      var me = await MR.newIdentityFor(deps.mc, deps.target);
      var secret = null;
      try {
        if (!st.closed) secret = await deps.mc.sharedSecret(me, deps.target);
      } finally {
        if (st.closed || !secret) { wipeKey(me); if (secret) secret.fill(0); }
      }
      if (st.closed) throw new Error('closed');
      st.me = me;
      st.secret = secret;
    }

    // Timestamps and tags rise strictly within the key's life (§10).
    function nextTag() {
      st.lastTag = Math.max(Math.floor(deps.now() / 1000), st.lastTag + 1);
      return st.lastTag;
    }

    // Every tag this key sends is kept (to the bound), answered or not: a
    // login answer never starts with one (loginMatch).
    function sent(tag) {
      sentTags.add(tag);
      if (sentTags.size > maxTags) sentTags.delete(sentTags.values().next().value);
      return tag;
    }

    // The ways this action's packets go, from the route picked now, or
    // null for a route that cannot be used.
    function waysNow() {
      return MS.routeWays(typeof deps.route === 'function' ? deps.route() : null);
    }

    // Sent on air, as the observer reported, and no answer came within the
    // wait: the request or its answer was lost (for an anonymous one, the
    // repeater's rate limit may also have refused it).
    function unanswered(r) { return r.timedOut === true && r.status === 'sent'; }

    // An anonymous request that was sent and not answered: the repeater's
    // anonymous rate limit may be why (anon_limiter, 4 per 3 minutes).
    function anonError(r) {
      return r.error + (unanswered(r) ? ANON_BUSY : '');
    }

    // The clock request names the way back, so the answer comes back along
    // the route picked (simple_repeater: a reply path supplied is used).
    async function ping(progress) {
      var way = waysNow();
      if (!way) return { error: MS.ROUTE_REFUSED };
      await ready();
      var tag = sent(nextTag());
      progress('Sending a ping…', 'pending');
      var tx = await MR.buildAnonRequest(deps.mc, st.me, deps.target, st.secret, way.to, tag, MR.ANON_REQ_TYPE.BASIC, way.back);
      var r = await send(tx, function (reply) {
        return MR.answers(reply, tag) ? MR.parseClockResponse(reply.response) : null;
      }, progress);
      return r.answer ? { clock: r.answer, ms: r.ms, at: deps.now() } : { error: anonError(r) };
    }

    async function request(type, parse, progress, way) {
      var tag = sent(nextTag());
      var tx = await MR.buildRequest(deps.mc, st.me, deps.target, st.secret, way.to, tag, type, await deps.random(4));
      return send(tx, function (reply) { return MR.answers(reply, tag) ? parse(reply.response) : null; }, progress);
    }

    // A status or sensors request that went on air with no answer is asked
    // for once more: one lost packet must not make a good
    // route look bad. As a new packet, a later tag and new random bytes: a
    // repeater drops a packet whose hash it has seen (Mesh.cpp wasSeen).
    // Not when it may not have gone out, or CoreScope or the observer
    // refused it, and not after the page was left.
    async function read(type, parse, progress, way) {
      var r = await request(type, parse, progress, way);
      if (r.answer || !unanswered(r) || st.closed) return r;
      progress(RETRY_TEXT, 'pending');
      return request(type, parse, progress, way);
    }

    // A blank (guest) login, a PATH so the answers come back along the route
    // picked (no hops, or through the repeater in between), then
    // status and telemetry, all along it. The login's own answer comes back
    // flooded: the repeater has no way back to a new key yet. A login that
    // comes back as admin means the admin password is blank: it stops there
    // (phase 1 is guest only). A status that still comes by flood means the
    // PATH was lost: it goes once more before the sensors. A
    // status or sensors request with no answer is asked once more.
    async function guest(progress) {
      var way = waysNow();
      if (!way) return { error: MS.ROUTE_REFUSED };
      await ready();
      progress('Logging in as a guest…', 'pending');
      var login = await send(await MR.buildLogin(deps.mc, st.me, deps.target, st.secret, nextTag(), false, '', way.to),
        function (reply) { return MS.loginMatch(reply, sentTags, st.lastLoginClock); }, progress);
      if (!login.answer) {
        // Sent (or maybe sent) and no answer: a guest password, or out of reach.
        var noAnswer = ['sent', 'unknown', 'published', 'unconfirmed', 'timeout'].indexOf(login.status) >= 0;
        return { error: 'Login: ' + anonError(login), loginUnanswered: noAnswer };
      }
      st.lastLoginClock = login.answer.timestamp;
      var out = { login: login.answer, ms: login.ms };
      if (login.answer.isAdmin) { out.adminKey = MC.toHex(st.me.pubKey); return out; }
      progress('Logged in. Telling it the way back…', 'pending');
      var path = await send(await MR.buildPath(deps.mc, st.me, deps.target, st.secret, way.to, way.back, await deps.random(4)), null, progress);
      if (path.error) { out.error = 'Path: ' + path.error; return out; }
      progress('Asking for its status…', 'pending');
      var s = await read(MR.REQ_TYPE_GET_STATUS, MR.parseStatus, progress, way);
      if (s.answer) out.status = s.answer; else out.statusError = s.error;
      if (s.flood) {
        progress('It answered by flood. Telling it the way back again…', 'pending');
        await send(await MR.buildPath(deps.mc, st.me, deps.target, st.secret, way.to, way.back, await deps.random(4)), null, progress);
      }
      progress('Asking for its sensors…', 'pending');
      var t = await read(MR.REQ_TYPE_GET_TELEMETRY_DATA, MR.parseTelemetry, progress, way);
      if (t.answer) out.telemetry = t.answer; else out.telemetryError = t.error;
      return out;
    }

    function destroy() {
      st.closed = true;
      transport.close();
      if (st.secret) st.secret.fill(0);
      wipeKey(st.me);
      st.me = null;
      st.secret = null;
      sentTags.clear();
    }

    return {
      ping: ping, guest: guest, destroy: destroy,
      keyHex: function () { return st.me ? MC.toHex(st.me.pubKey) : null; },
      sizes: function () { return { tags: sentTags.size, seen: transport.seenSize() }; },
    };
  }

  // ── The admin console's hand-over ───────────────────────────────

  // The node page's form posts here as a top-level navigation. The server
  // redirects the browser into the console with a one-time token in the
  // URL fragment, so no script on this page sees it, or back to this page
  // with ?console-error=<why>.
  var HANDOVER_PATH = '/api/account/console-handover';
  var CONSOLE_ERRORS = {
    unavailable: 'The admin console is not available on this site right now.',
    signed_out: 'You are signed out. Sign in again, then open the admin console.',
    too_many: 'Too many sign-ins to the admin console. Please try again later.',
    busy: 'The admin console is busy right now. Please try again in a minute.',
    failed: 'The admin console did not open. Please try again.',
  };

  // Why the console did not open, from the server's console-error; '' for
  // any other value, so a link cannot put its own words on the page.
  function consoleErrorText(why) {
    return Object.prototype.hasOwnProperty.call(CONSOLE_ERRORS, why) ? CONSOLE_ERRORS[why] : '';
  }

  // ── The section on the node page ────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function rowsTable(rows, testid) {
    var t = el('table', 'nr-table');
    t.setAttribute('data-testid', testid);
    var body = el('tbody');
    rows.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('th', null, r[0])).setAttribute('scope', 'row');
      tr.appendChild(el('td', null, r[1]));
      body.appendChild(tr);
    });
    t.appendChild(body);
    return t;
  }

  function secs(ms) { return (ms / 1000).toFixed(1) + ' s'; }

  function getJSON(url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (body) { return { status: r.status, body: body }; });
    });
  }

  // The session's own wait ends a POST that hangs; the abort frees the
  // request a little later.
  function postTx(body) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    if (ctl) setTimeout(function () { ctl.abort(); }, ANSWER_MS + 5000);
    return fetch('/api/gateway/tx', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (b) {
        return { status: r.status, body: b, retryAfter: r.headers.get('Retry-After') };
      });
    });
  }

  function tabStorage() {
    try { return root.sessionStorage || null; } catch (e) { return null; }
  }

  // pick: { route, onRoute(key), details, noOwn }: route the
  // candidate key a link names (picked when it is offered), onRoute called
  // with the key the reader picks, details who hears whom per route key
  // (routeDetails), noOwn the gateway's list empty (MS.noOwnScout: 'none'
  // or 'quiet'): the account has no Scout of its own that offers remote
  // access now (the list has only those), siteAdmin a site admin on a
  // repeater it does not own.
  function render(view, cands, spacingMs, pick) {
    pick = pick || {};
    var s = view.section;
    s.textContent = '';
    s.classList.add('nr-section');
    s.appendChild(el('h4', null, 'Remote access'));
    // With no Scout of its own there is nothing to press, so no intro.
    if (!pick.noOwn) {
      s.appendChild(el('p', 'nr-hint',
        'Ping this repeater, or log in as a guest to read its status and sensors, through an observer that hears it, directly or through a repeater in between. ' +
        'No password is sent, and a guest login writes nothing to the repeater\u2019s flash, unless its admin password is blank: then this page warns you and stops.'));
    }
    if (pick.siteAdmin) {
      var admin = el('p', 'nr-hint', SITE_ADMIN_TEXT);
      admin.setAttribute('data-testid', 'node-remote-site-admin');
      s.appendChild(admin);
    }
    // No Scout of its own: one line, and no picker, since an own route
    // goes through an own observer too.
    if (pick.noOwn) {
      var noOwn = el('p', 'nr-hint text-muted', pick.noOwn === 'quiet' ? MS.OWN_SCOUT_QUIET : MS.NO_OWN_SCOUT + ' To use one, ');
      if (pick.noOwn !== 'quiet') {
        var link = el('a', 'nr-link', 'link its node to your account');
        link.setAttribute('href', '#/account?tab=links');
        noOwn.appendChild(link);
        noOwn.appendChild(document.createTextNode('.'));
      }
      noOwn.setAttribute('data-testid', 'node-remote-no-own');
      noOwn.setAttribute('data-why', pick.noOwn);
      s.appendChild(noOwn);
      return;
    }
    var ownOk = ownOffered();
    if (!cands.length) {
      var none = el('p', 'nr-hint text-muted', ownOk
        ? 'No observer that offers remote access has heard this repeater lately, directly or through a repeater in between. You can still pick your own route.'
        : 'No observer that offers remote access has heard this repeater lately, directly or through a repeater in between, so there is no way to reach it.');
      none.setAttribute('data-testid', 'node-remote-none');
      s.appendChild(none);
      if (!ownOk) return;
    }
    var row = el('div', 'nr-row');
    var label = el('label', 'nr-label', 'Through observer');
    var select = el('select', 'input nr-select');
    select.id = 'nodeRemoteObserver';
    select.setAttribute('data-testid', 'node-remote-observer');
    label.htmlFor = select.id;
    // One option per candidate, keyed by MeshSession.candidateKey: the same
    // observer can be offered directly and through a repeater in between.
    var byKey = {};
    var want = String(pick.route || '').toUpperCase();
    // A link to the owner's own route (OwnRoute.routeKey) opens its picker
    // with that observer and chain.
    var ownLink = ownOk ? root.OwnRoute.parseKey(String(pick.route || '')) : null;
    var linked = !!ownLink;
    if (!cands.length) {
      var noRoute = el('option', null, 'No route offered');
      noRoute.value = '';
      select.appendChild(noRoute);
    }
    cands.forEach(function (c) {
      var key = MS.candidateKey(c);
      var o = el('option', null, MS.observerLabel(c));
      o.value = key;
      if (want && !linked && key.toUpperCase() === want) linked = o.selected = true;
      select.appendChild(o);
      byKey[key] = { c: c, option: o };
    });
    if (ownOk) {
      var ownOpt = el('option', null, 'Own route\u2026');
      ownOpt.value = OWN;
      ownOpt.selected = !!ownLink;
      select.appendChild(ownOpt);
    }
    function picked() { return byKey[select.value] || null; }
    function isOwn() { return select.value === OWN; }
    // The owner's own route as its picker has it: { observer, chain, usable }.
    function ownPicked() { return isOwn() && view.own ? view.own.selection() : null; }
    // Whether Ping and Guest status have a route to go along.
    function hasRoute() {
      if (!isOwn()) return !!picked();
      var o = ownPicked();
      return !!(o && o.observer && o.usable.ok);
    }
    row.appendChild(label);
    row.appendChild(select);
    s.appendChild(row);
    if (want && !linked) {
      var gone = el('p', 'nr-hint text-muted', 'The route in this page\u2019s link is not offered now, so the best one is picked.');
      gone.setAttribute('data-testid', 'node-remote-route-gone');
      s.appendChild(gone);
    }
    var detail = el('p', 'nr-hint');
    detail.setAttribute('data-testid', 'node-remote-route-detail');
    s.appendChild(detail);
    var ownBox = el('div', 'nr-own');
    ownBox.hidden = true;
    s.appendChild(ownBox);
    var airtime = el('p', 'nr-hint nr-airtime');
    airtime.setAttribute('data-testid', 'node-remote-airtime');
    s.appendChild(airtime);
    // The own-route picker, made once on the first pick of "Own route…",
    // so the hops call is asked only then and the chain stays when the
    // reader looks at another route and comes back.
    function ownPicker() {
      if (!view.own) {
        view.own = root.OwnRoutePicker.create({
          doc: root.document,
          load: function () { return getJSON('/api/gateway/hops/' + encodeURIComponent(view.pubkey.toLowerCase())); },
          observer: ownLink ? ownLink.observer : '',
          chain: ownLink ? ownLink.chain : [],
          map: view.ownMap,
          onChange: function (sel) {
            if (!view.alive) return;
            setBusy(view.busy);
            if (isOwn() && sel.observer && typeof pick.onRoute === 'function') pick.onRoute(root.OwnRoute.routeKey(sel.observer, sel.chain));
          },
        });
        ownBox.appendChild(view.own.el);
      }
      return view.own;
    }
    function showPicked() {
      var p = picked();
      detail.textContent = isOwn() ? OWN_DETAIL : (p && (pick.details || {})[routeKey(p.c.id, p.c.hop ? p.c.hop.prefix : '')]) || '';
      detail.hidden = !detail.textContent;
      if (isOwn()) ownPicker();
      ownBox.hidden = !isOwn();
      airtime.textContent = MS.airtimeHint(p && p.c);
      airtime.hidden = !airtime.textContent;
    }
    showPicked();
    select.addEventListener('change', function () {
      showPicked();
      setBusy(view.busy);
      var own = ownPicked();
      if (typeof pick.onRoute !== 'function') return;
      if (!isOwn()) pick.onRoute(select.value);
      else if (own && own.observer) pick.onRoute(root.OwnRoute.routeKey(own.observer, own.chain));
    });
    // The observer said its hour's airtime is used up: so it reads now, not
    // at the next page load, on each of its options.
    function setLeft(id, leftMs) {
      Object.keys(byKey).forEach(function (k) {
        var e = byKey[k];
        if (upper(e.c.id) !== id) return;
        e.c.leftMs = leftMs;
        e.option.textContent = MS.observerLabel(e.c);
      });
      showPicked();
    }
    var dropped = {};
    function onDrop(reason, key) {
      var p = byKey[key];
      if (reason !== 'budget' || !p || !view.alive) return;
      dropped[upper(p.c.id)] = true;
      setLeft(upper(p.c.id), 0);
    }
    // A command through an observer a drop marked spent went out after all:
    // its hour's airtime came back. The page reads the observers' reports
    // again, once, and shows what its own says.
    function onSent(key) {
      var p = byKey[key];
      var id = p ? upper(p.c.id) : '';
      if (!id || !dropped[id] || !view.alive) return;
      delete dropped[id];
      getJSON('/api/gateway/observers').then(function (res) {
        var list = res.status === 200 && res.body && Array.isArray(res.body.observers) ? res.body.observers : [];
        var o = list.filter(function (x) { return x && upper(x.id) === id; })[0];
        if (o && view.alive) setLeft(id, Math.max(0, num(o.left_ms) || 0));
      }).catch(function () { /* it stays marked spent */ });
    }
    var actions = el('div', 'nr-row');
    var pingBtn = el('button', 'btn btn-secondary nr-btn', 'Ping');
    var guestBtn = el('button', 'btn btn-secondary nr-btn', 'Guest status');
    pingBtn.type = guestBtn.type = 'button';
    pingBtn.setAttribute('data-testid', 'node-remote-ping');
    guestBtn.setAttribute('data-testid', 'node-remote-guest');
    actions.appendChild(pingBtn);
    actions.appendChild(guestBtn);
    s.appendChild(actions);
    var status = el('p', 'nr-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'node-remote-status');
    s.appendChild(status);
    var warnBox = el('div', 'nr-warn');
    warnBox.setAttribute('data-testid', 'node-remote-admin-warning');
    warnBox.hidden = true;
    s.appendChild(warnBox);
    var results = el('div', 'nr-results');
    results.setAttribute('data-testid', 'node-remote-results');
    s.appendChild(results);
    var store = tabStorage();

    function say(text, kind) {
      status.textContent = text;
      status.setAttribute('data-kind', kind || '');
    }
    view.say = say;
    function setBusy(busy) {
      select.disabled = busy;
      pingBtn.disabled = busy || !hasRoute();
      guestBtn.disabled = busy || view.blankAdmin || !hasRoute();
      if (view.own) view.own.setDisabled(busy);
    }
    // Ping and Guest status wait for a route: none is picked while none is
    // offered, and the own route's picker may not have one yet.
    setBusy(view.busy);
    // The keys this repeater saved as admins, kept until the owner says its
    // admin password is set. Outside the results, so a ping keeps it. A site
    // admin on a repeater it does not own cannot do the owner's steps (they
    // need CLI): its warning is for the owner, with no button, so Guest
    // status stays off for that repeater while the tab keeps the list.
    function showBlankAdmin(keys, fresh) {
      view.blankAdmin = true;
      warnBox.textContent = '';
      warnBox.hidden = false;
      var owner = !pick.siteAdmin;
      warnBox.appendChild(el('p', null, (fresh ? 'This repeater gave' : 'Earlier in this browser tab, this repeater gave') +
        ' admin access to a login with no password: its admin password is blank, so anyone in radio range can change its settings. ' +
        (owner ? 'Set an admin password on it.' : 'You do not own this repeater: tell its owner to set an admin password on it.')));
      var saved = keys.length === 1 ? 'It saved a throwaway key from this site as an admin. '
        : 'It saved ' + keys.length + ' throwaway keys from this site as admins. ';
      warnBox.appendChild(el('p', null, saved + (owner ? (keys.length === 1 ? 'Remove it' : 'Remove them') + ' on the repeater with:'
        : 'Its owner can remove ' + (keys.length === 1 ? 'it' : 'them') + ' on the repeater with:')));
      keys.forEach(function (k) { warnBox.appendChild(el('code', 'nr-cmd', 'setperm ' + k + ' 0')); });
      if (!owner) {
        warnBox.appendChild(el('p', null, 'Guest status is off for this repeater: each new login would save one more admin key in it. This browser tab keeps the list until you close it.'));
        setBusy(view.busy);
        return;
      }
      warnBox.appendChild(el('p', null, 'Guest status is off here until then: each new page would save one more admin key. This browser tab keeps the list until you close it.'));
      var done = el('button', 'btn btn-secondary nr-btn', 'I have set an admin password');
      done.type = 'button';
      done.setAttribute('data-testid', 'node-remote-admin-done');
      done.addEventListener('click', function () {
        forgetBlankAdmin(store, view.pubkey);
        view.blankAdmin = false;
        warnBox.hidden = true;
        warnBox.textContent = '';
        setBusy(view.busy);
      });
      warnBox.appendChild(done);
      setBusy(view.busy);
    }
    function session() {
      if (!view.session) {
        view.session = createSession({
          mc: MC.createMeshCrypto(MC.webCryptoProvider(root.crypto)),
          target: MC.fromHex(view.pubkey),
          observer: function () {
            if (isOwn()) { var o = ownPicked(); return o ? o.observer : ''; }
            var p = picked();
            return p ? p.c.id : '';
          },
          // Read once per action; the picker is locked while one runs. The
          // owner's own route goes along its chain, with own on each POST.
          route: function () {
            if (isOwn()) { var o = ownPicked(); return o ? { hashSize: 2, hops: o.chain.slice() } : null; }
            var p = picked();
            return p && p.c.route ? p.c.route : null;
          },
          own: isOwn,
          post: postTx,
          listen: listenFeed(root),
          now: function () { return Date.now(); },
          sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); },
          setTimer: function (fn, ms) { return setTimeout(fn, ms); },
          clearTimer: function (t) { clearTimeout(t); },
          random: function (n) { return Promise.resolve(root.crypto.getRandomValues(new Uint8Array(n))); },
          spacingMs: spacingMs,
          // After a flooded answer (the login's), the next packet waits for
          // its copies to end, so it is not lost among them.
          quietMs: MS.QUIET_MS,
          settleMaxMs: MS.SETTLE_MAX_MS,
          // The picker is locked while a command runs, so its value is the
          // option the dropped command went through.
          onDrop: function (reason) { onDrop(reason, select.value); },
          onSent: function () { onSent(select.value); },
          // The account no longer owns the observer picked: the list is
          // read again once the command has ended (run).
          onRefused: function (reason) { if (reason === 'observer_not_owned') view.stale = true; },
        });
      }
      return view.session;
    }
    function run(action) {
      if (view.busy) return;
      view.busy = true;
      setBusy(true);
      results.textContent = '';
      action(session()).catch(function () {
        if (view.alive) say('Something went wrong. Reload the page and try again.', 'error');
      }).then(function () {
        view.busy = false;
        setBusy(false);
        if (view.stale && view.alive && typeof view.reload === 'function') {
          view.stale = false;
          view.reload({ text: status.textContent, kind: status.getAttribute('data-kind') || '' });
        }
      });
    }
    var known = blankAdminKeys(store, view.pubkey);
    if (known.length) showBlankAdmin(known, false);

    pingBtn.addEventListener('click', function () {
      run(function (ses) {
        return ses.ping(say).then(function (r) {
          if (!view.alive) return;
          if (r.error) return say(r.error, 'error');
          say('It answered after ' + secs(r.ms) + '.', 'success');
          results.appendChild(rowsTable(clockRows(r.clock, Math.floor(r.at / 1000)), 'node-remote-clock'));
        });
      });
    });
    guestBtn.addEventListener('click', function () {
      if (view.blankAdmin) return;
      run(function (ses) {
        return ses.guest(say).then(function (r) {
          if (!view.alive) return;
          if (!r.login) {
            return say(r.error + (r.loginUnanswered ? ' A repeater with a guest password set does not answer a guest login.' : ''), 'error');
          }
          if (r.adminKey) {
            say('Logged in as ADMIN with no password. Stopped there.', 'error');
            showBlankAdmin(rememberBlankAdmin(store, view.pubkey, r.adminKey), true);
            return;
          }
          var parts = ['Logged in as ' + r.login.role + ' after ' + secs(r.ms) + '.'];
          if (r.error) parts.push(r.error);
          if (r.statusError) parts.push('Status: ' + r.statusError);
          if (r.telemetryError) parts.push('Sensors: ' + r.telemetryError);
          say(parts.join(' '), r.error || r.statusError || r.telemetryError ? 'warn' : 'success');
          if (r.status) {
            results.appendChild(el('h5', 'nr-subhead', 'Status'));
            results.appendChild(rowsTable(statusRows(r.status), 'node-remote-status-table'));
          }
          if (r.telemetry) {
            results.appendChild(el('h5', 'nr-subhead', 'Sensors'));
            var rows = lppRows(r.telemetry.fields);
            if (rows.length) results.appendChild(rowsTable(rows, 'node-remote-telemetry'));
            else results.appendChild(el('p', 'nr-hint text-muted', 'It reported no sensor values.'));
            if (!r.telemetry.complete) results.appendChild(el('p', 'nr-hint text-muted', 'Some values could not be read.'));
          }
        });
      });
    });
  }

  // Background telemetry (node-telemetry.js) at the end of the section. It
  // needs no browser crypto, so it shows where the commands cannot; it turns
  // on through the observer picked above, or the best one where there is no
  // choice (the commands are not offered).
  // closed: gateway.allowCompanions leaves the account out, so the block
  // offers only Turn off, for telemetry it turned on before, and onShown
  // runs once it shows.
  // routesAsked: the routes call's answer the section asked (a Promise of
  // {status, body}), handed on so the block asks it no second time.
  // note: {text, kind} the block says at once (its refusal, kept over a
  // redraw).
  function mountTelemetry(view, cands, closed, onShown, routesAsked, noOwn, note) {
    var NT = root.NodeTelemetry;
    if (!NT || typeof NT.mount !== 'function') return;
    var host = el('div', 'nt-block');
    host.setAttribute('data-testid', 'node-telemetry');
    view.section.appendChild(host);
    function picker() {
      return host.parentNode ? host.parentNode.querySelector('[data-testid="node-remote-observer"]') : null;
    }
    view.telemetry = NT.mount(host, {
      pubkey: view.pubkey,
      // The map in the own route's picker, the node page's.
      map: view.ownMap,
      // The observer of the option picked above: its value is a candidate
      // key. The own route ("own") names none:
      // telemetry has its own picker of routes, and without one it would go
      // directly through that observer, not along the chain.
      observer: function () {
        var s = picker();
        if (!s) return cands.length ? cands[0].id : '';
        var c = cands.filter(function (x) { return MS.candidateKey(x) === s.value; })[0];
        return c ? c.id : '';
      },
      // A picker of observers: with none offered it holds only the own route.
      picker: function () { return !!picker() && cands.length > 0; },
      observerName: function (id) {
        var c = cands.filter(function (x) { return upper(x.id) === upper(id); })[0];
        return c ? MS.observerName(c) : '';
      },
      onState: view.onTelemetry,
      closed: closed === true,
      noOwn: noOwn === true,
      note: note,
      // Refused because the account no longer owns that observer: the
      // section is drawn again from a fresh list, the refusal kept.
      onObserverNotOwned: function (n) { if (typeof view.reload === 'function') view.reload(null, n); },
      onShown: onShown,
      routes: routesAsked ? function () { return routesAsked; } : undefined,
    });
  }

  // A route's key for routeDetails: the observer upper-cased and the hop's
  // prefix ('' for a direct one).
  function routeKey(observer, prefix) { return upper(observer) + '~' + (prefix || ''); }

  // Who hears whom on each route, the sentence the telemetry block's picker
  // shows (NodeTelemetry.routeOptions), by routeKey; {} without that module.
  function routeDetails(routes) {
    var NT = root.NodeTelemetry;
    var out = {};
    if (!NT || typeof NT.routeOptions !== 'function') return out;
    NT.routeOptions(routes, NT.agoText).forEach(function (o) { out[routeKey(o.observer, o.hop)] = o.detail; });
    return out;
  }

  // The admin console's block, at the end of the section: a form whose
  // button opens the console in this tab with this node, offered to a
  // signed-in owner while the console is on, and why the last try did not
  // open it, if the server sent the page back.
  function mountConsole(view, signedIn) {
    var A = root.Account;
    var offered = signedIn && typeof A.adminConsole === 'function' && A.adminConsole();
    var why = consoleErrorText(view.consoleError);
    if (!offered && !why) return;
    var box = el('div', 'nr-console');
    box.setAttribute('data-testid', 'node-console');
    box.appendChild(el('h5', 'nr-subhead', 'Admin console'));
    if (offered) {
      box.appendChild(el('p', 'nr-hint', 'Work out your admin key for this repeater from your admin passkey, check who is admin on it, ' +
        'send it commands and remove keys. The console opens in this tab, on its own address, signed in with this account.'));
      var form = document.createElement('form');
      form.method = 'post';
      form.action = HANDOVER_PATH;
      var node = document.createElement('input');
      node.type = 'hidden';
      node.name = 'node';
      node.value = view.pubkey.toLowerCase();
      form.appendChild(node);
      var go = el('button', 'btn btn-primary nr-btn', 'Open the admin console');
      go.type = 'submit';
      go.setAttribute('data-testid', 'node-console-open');
      form.appendChild(go);
      box.appendChild(form);
    }
    if (why) {
      var said = el('p', 'nr-hint nr-console-error', why);
      said.setAttribute('role', 'alert');
      said.setAttribute('data-testid', 'node-console-error');
      box.appendChild(said);
    }
    view.section.appendChild(box);
  }

  // Mounts the section into its host on the full node page. A re-render of
  // the same node adopts the new host and keeps a running command; another
  // node destroys the old view (its key with it).
  //   opts.directObservers  the node health's Heard By (direct) list
  //   opts.scroll           scroll the section into view once it shows (?section=node-remote)
  //   opts.consoleError     the hand-over's ?console-error=, shown once
  //   opts.onTelemetry(state)  the background telemetry's state after a change
  //                            (the page's public Telemetry section draws it)
  //   opts.route            the ?route= of the page's link: a candidate key
  //                         (MeshSession.candidateKey), picked when offered
  //   opts.onRoute(key)     the reader picked another route (the page puts it
  //                         in its link)
  function mount(section, n, prev, opts) {
    var pubkey = n && n.public_key;
    if (prev && prev.pubkey === pubkey && pubkey && section && prev.adopt(section)) return prev;
    if (prev) prev.destroy();
    var view = { section: section, pubkey: pubkey, alive: true, rendered: false, drawn: false, session: null, busy: false, blankAdmin: false,
      // The map in the pickers of an own route: null without
      // Leaflet or own-route-map.js.
      ownMap: root.OwnRouteMap && typeof root.OwnRouteMap.forNode === 'function' ? root.OwnRouteMap.forNode(root, n) : null };
    var api = {
      pubkey: pubkey,
      destroy: function () {
        view.alive = false;
        if (view.session) view.session.destroy();
        view.session = null;
        if (view.telemetry) view.telemetry.destroy();
        view.telemetry = null;
        if (view.own && typeof view.own.destroy === 'function') view.own.destroy();
        view.own = null;
      },
      adopt: function (next) {
        if (!view.alive) return false;
        var old = view.section;
        view.section = next;
        // What it drew moves along, shown or not yet (the paused telemetry
        // block waits for its state before it shows).
        if (view.rendered || view.drawn) {
          while (old.firstChild) next.appendChild(old.firstChild);
        }
        if (view.rendered) {
          next.classList.add('nr-section');
          next.hidden = false;
        }
        return true;
      },
    };
    opts = opts || {};
    view.onTelemetry = typeof opts.onTelemetry === 'function' ? opts.onTelemetry : null;
    view.consoleError = opts.consoleError;
    if (!section || !n || n.role !== 'repeater' || typeof pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(pubkey) ||
        !MC || !MR || !MS.createTransport || !root.Account || typeof root.Account.boot !== 'function' || typeof root.onWS !== 'function') {
      view.alive = false;
      return api;
    }
    function alive() { return view.alive && view.section.isConnected; }
    // Shows the section, scrolled to on ?section=node-remote.
    function show() {
      view.rendered = true;
      view.section.hidden = false;
      if (opts.scroll) view.section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    // Without the section, a hand-over that sent the page back still says
    // why (signed out since the page was loaded, say).
    function whyOnly() {
      if (!consoleErrorText(view.consoleError)) return;
      view.section.textContent = '';
      view.section.appendChild(el('h4', null, 'Remote access'));
      mountConsole(view, false);
      show();
    }
    var siteAdmin = false;
    // boot() gives null while accounts are off or the reader is signed out.
    root.Account.boot().then(function (acc) {
      if (!alive()) return null;
      var verified = !!acc && (acc.links || []).some(function (l) { return l && upper(l.pubkey) === upper(pubkey) && l.tier === 'verified'; });
      // A site admin may ping any repeater and read its guest status; its
      // telemetry and the console stay its owners'.
      siteAdmin = !verified && !!acc && acc.gatewaySiteAdmin === true;
      if (!verified && !siteAdmin) {
        whyOnly();
        return null;
      }
      var secure = root.isSecureContext !== false;
      var cryptoOk = false;
      view.reload = reload;
      return Promise.all([getJSON('/api/gateway/observers'), secure ? MC.selfTest(root.crypto) : false]).then(function (got) {
        var res = got[0];
        if (!alive()) return;
        // The gateway is on, but closed to this account: only telemetry it
        // turned on before, with its Turn off, and no section without it.
        if (res.status === 404 && acc.gatewayClosed === true) {
          view.section.textContent = '';
          view.section.appendChild(el('h4', null, 'Remote access'));
          view.drawn = true;
          mountTelemetry(view, [], true, show);
          return;
        }
        if (res.status !== 200 || !res.body) return;
        cryptoOk = got[1];
        return routed(res);
      });
      // The routes through a repeater in between, asked once the gateway
      // answered: a failed or refused read leaves the direct ones. Alongside,
      // the owner's telemetry block asks its own (?for=telemetry: the
      // account's Scouts and other owners' it may use); a site admin's
      // has none. Then the section is drawn.
      function routed(res, note, telNote) {
        var path = '/api/gateway/routes/' + encodeURIComponent(pubkey.toLowerCase());
        var failed = function () { return { status: 0, body: null }; };
        var routesAsked = getJSON(path).catch(failed);
        var telAsked = siteAdmin ? null : getJSON(path + '?for=telemetry').catch(failed);
        return routesAsked.then(function (rr) {
          if (!alive()) return;
          var routes = rr && rr.status === 200 && rr.body && Array.isArray(rr.body.routes) ? rr.body.routes : [];
          if (note || telNote) unmount();
          drawn(res, cryptoOk, routes, telAsked, telNote);
          if (note && note.text && typeof view.say === 'function') view.say(note.text, note.kind);
        });
      }
      // What a redraw replaces: the session (its key with it), the
      // telemetry block and the own-route picker.
      function unmount() {
        if (view.session) view.session.destroy();
        view.session = null;
        if (view.telemetry) view.telemetry.destroy();
        view.telemetry = null;
        if (view.own && typeof view.own.destroy === 'function') view.own.destroy();
        view.own = null;
        view.say = null;
      }
      // Drawn again from a fresh read of the observers, after CoreScope
      // said the account no longer owns the observer a command or the
      // telemetry block went through (observer_not_owned): the pickers
      // then offer only what it may use now. note is said again in the
      // section, telNote in the telemetry block. One at a time.
      function reload(note, telNote) {
        if (view.reloading || !alive()) return;
        view.reloading = true;
        getJSON('/api/gateway/observers').then(function (res) {
          if (!alive() || res.status !== 200 || !res.body) return null;
          return routed(res, note || { text: '' }, telNote);
        }).catch(function () { /* the section stays as it was */ }).then(function () { view.reloading = false; });
      }
      function drawn(res, cryptoOk, routes, telAsked, telNote) {
        var cands = MS.candidates(res.body.observers, opts.directObservers, routes);
        var noOwn = MS.noOwnScout(res.body);
        if (!cryptoOk) {
          view.section.textContent = '';
          view.section.appendChild(el('h4', null, 'Remote access'));
          view.section.appendChild(el('p', 'nr-hint text-muted', !secure
            ? 'Remote access needs a secure (https) connection to this site, and this page was not loaded over one.'
            : 'This browser cannot do the encryption remote access needs (Ed25519 and X25519 in WebCrypto). A current Chrome, Edge, Firefox or Safari can.'));
        } else {
          render(view, cands, Math.max(0, num(res.body.spacing_ms) || 0),
            { route: opts.route, onRoute: opts.onRoute, details: routeDetails(routes), noOwn: noOwn, siteAdmin: siteAdmin });
        }
        mountConsole(view, !siteAdmin);
        // Telemetry goes only through the account's own Scouts: those a
        // site admin is offered as such carry Ping and Guest status only.
        // node-telemetry.js leaves them out of its routes and hops too.
        var ownObs = MS.ownOnly(res.body.observers);
        if (!siteAdmin) mountTelemetry(view, MS.candidates(ownObs, opts.directObservers, routes), false, undefined, telAsked,
          MS.noOwnScout({ observers: ownObs, own_scouts: res.body.own_scouts }) !== '', telNote);
        show();
      }
    }).catch(function () { /* no section */ });
    return api;
  }

  // The session's listen on win's shared WebSocket (app.js onWS). The
  // socket closing or opening again (app.js's corescope:ws-close and
  // corescope:ws-open) reaches fn as {type: MS.FEED_GAP}: what came
  // meanwhile is lost, so a step that runs out of time says it does not
  // know how far its command got.
  function listenFeed(win) {
    return function (fn) {
      function gap() { fn({ type: MS.FEED_GAP }); }
      var events = typeof win.addEventListener === 'function';
      win.onWS(fn);
      if (events) {
        win.addEventListener('corescope:ws-close', gap);
        win.addEventListener('corescope:ws-open', gap);
      }
      // A socket already down when the wait starts (its reconnect still
      // pending) fires neither event in time: a gap from the start.
      if (typeof win.isWSOpen === 'function' && !win.isWSOpen()) gap();
      return function () {
        win.offWS(fn);
        if (events) {
          win.removeEventListener('corescope:ws-close', gap);
          win.removeEventListener('corescope:ws-open', gap);
        }
      };
    };
  }

  root.NodeRemote = {
    mount: mount,
    listenFeed: listenFeed,
    createSession: createSession,
    candidates: MS.candidates,
    observerLabel: MS.observerLabel,
    routeDetails: routeDetails,
    airtimeHint: MS.airtimeHint,
    refusalText: MS.refusalText,
    resultText: MS.resultText,
    timeoutText: MS.timeoutText,
    loginMatch: MS.loginMatch,
    loginShape: MS.loginShape,
    blankAdminKeys: blankAdminKeys,
    rememberBlankAdmin: rememberBlankAdmin,
    forgetBlankAdmin: forgetBlankAdmin,
    statusRows: statusRows,
    lppRows: lppRows,
    lppLabel: lppLabel,
    lppUnit: lppUnit,
    clockRows: clockRows,
    HANDOVER_PATH: HANDOVER_PATH,
    consoleErrorText: consoleErrorText,
    ANSWER_MS: ANSWER_MS,
    RETRY_TEXT: RETRY_TEXT,
  };
})(typeof window !== 'undefined' ? window : this);
