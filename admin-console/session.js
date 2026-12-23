/* === CoreScope admin console — session.js (gateway phase 2) ===
 *
 * One access check of a repeater with the admin passkey's key for it
 * (docs/specs/gateway-downlink.md §10 and §11, step 2), through an observer
 * that heard the repeater directly:
 *   1. a PATH with an empty path, so the repeater answers this key directly
 *      and not along an old saved path;
 *   2. a blank login: an admin answer goes on, a guest answer or none ends
 *      the check ("not admin, or not heard"). A key enrolled in this
 *      browser skips it unless the check is full: its list shows
 *      whether it is admin, and none ends the check marked short;
 *   3. REQ_TYPE_GET_ACCESS_LIST, whose answer must pass the list checks
 *      (MeshSession.accessListMatch); when it went on air and no answer
 *      came, a PATH and the request once more;
 *   4. the list matched: this browser's own key from its own state, every
 *      other entry by the server (explain-access-list), and each admin entry
 *      the account's last list did not have marked new;
 *   5. the key counts as enrolled when the list shows it as an admin and no
 *      other new admin entry is MeshView's telemetry key or one of the
 *      account's companions; the status and the list are then reported.
 *
 * One CLI command (§11, step 3), after a check: refused here when it is not
 * one line of at most MAX_COMMAND_BYTES or when it would set or show a
 * secret (commandProblem); else sent as TXT_TYPE_CLI_COMMAND with a random
 * two-character prefix, a PATH first when asked (after a command that got
 * no reply, §11 step 2), and its reply taken only as MeshSession.cliMatch
 * says.
 *
 * Removing keys (§11, step 4), after a check: `setperm <key> 0` for each
 * listed entry (its full key when CoreScope knows it, else its 6-byte
 * prefix, which applyPermissions accepts for removal), then a wait of
 * removeWaitMs (the console's removeWaitSeconds, else REMOVE_WAIT_MS)
 * after the last, then the access list read again (asked for again as in
 * a check when no answer came). Only that
 * list counts: the firmware's reply to a removal can go to another entry
 * (§11, "The reply to a removal can go astray"). An entry gone from it is
 * removed; the account's own keys among them are reported removed. This
 * browser's own key is never removed from here: its removal is requested
 * (status removal_requested, reported) and the owner runs the command from
 * their own admin client.
 *
 * The answer checks' state lives with the key (§10), in the key store's
 * record for it in this browser: the last MAX_TAGS request tags, the
 * first PREFIX_BYTES of each of the last MAX_BLOCKS cipher blocks this
 * key sealed (packed, base64), and the repeater's clock in the last login
 * answer or CLI reply it took (loginClock). Each packet's timestamp and its blocks are saved
 * before it is sent. A check or a command holds a Web Lock for its key
 * (account and node), so two tabs never talk to the node with one key at
 * once: nothing in a login answer ties it to its request.
 *
 * No DOM: the screen is enrol.js. IIFE attaching window.MVSession;
 * module.exports under Node.
 */
(function () {
  'use strict';

  var inBrowser = typeof window !== 'undefined';
  var MC = inBrowser ? window.MeshCrypto : require('../public/mesh-crypto.js');
  var MR = inBrowser ? window.MeshRemote : require('../public/mesh-remote.js');
  var MS = inBrowser ? window.MeshSession : require('../public/mesh-session.js');

  var MAX_TAGS = 256;
  var MAX_BLOCKS = 4096;
  var PREFIX_BYTES = 8;
  var U32 = 0xFFFFFFFF;
  var BUSY = {};
  // The longest command: the firmware's longest text less the prefix's
  // three characters.
  var MAX_COMMAND_BYTES = MR.MAX_TEXT_LEN - 3;
  var PREFIX_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  // A command whose first or second word holds one of these sets or shows a
  // secret (§11 step 3): passwords, the private key, the bridge secret, an
  // observer's WiFi and MQTT passwords and tokens, its alert channel key
  // (alert.psk) and its SNMP community.
  var SECRET_PARTS = ['pass', 'pwd', 'prv', 'secret', 'token', 'psk', 'community'];
  var SECRET_TEXT = 'The console does not send commands that set or show a password, key or token: the command and ' +
    'its reply would go on air and into CoreScope\'s packet archive. Run it from your own admin client.';
  // region load (CommonCLI handleRegionCmd → startRegionsLoad in firmware
  // v1.19.0) makes the node's handleCommand take every later command line,
  // from any admin, as a scope line until a blank one, which a trimmed
  // command never is; only a reboot ends it otherwise.
  var LOAD_TEXT = 'The console does not send region load: the node would take every later command, from anyone, as a scope line ' +
    'until it gets an empty line, which the console cannot send, or reboots. Use the scope tools or region def instead.';
  // What the server may say explains an entry (AccessListEntry.known).
  var SERVER_KNOWN = ['telemetry', 'companion', 'reported'];
  // How long after the last setperm the list is read again (§11 step 4),
  // when the console gives no removeWaitSeconds: past the firmware's lazy
  // ACL save (LAZY_CONTACTS_WRITE_DELAY, 5 s) and its reply to the command.
  var REMOVE_WAIT_MS = 6000;

  function isU32(n) { return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= U32; }

  function toBase64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function fromBase64(s) {
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // The stored checks as { tags: [u32], blocks: [hex prefix], loginClock,
  // pathHop }, oldest first. pathHop is the way back the
  // key's last PATH sent the repeater, its 2-byte prefixes run together (''
  // for none, up to MeshSession.MAX_ROUTE_HOPS of 4 hex since
  // the own route): the repeater keeps one out_path per key, so it answers
  // this key along that way until another PATH. Missing fields read
  // as empty (a key made before this field; every PATH before it had no
  // hops); a field of the wrong shape is refused, since the state is
  // authenticated and only this code writes it.
  var PATH_HOPS = new RegExp('^([0-9a-f]{4}){0,' + MS.MAX_ROUTE_HOPS + '}$');
  function decodeChecks(c) {
    var tags = c.tags === undefined ? [] : c.tags;
    var sealed = c.sealed === undefined ? '' : c.sealed;
    var loginClock = c.loginClock === undefined ? 0 : c.loginClock;
    var pathHop = c.pathHop === undefined ? '' : c.pathHop;
    if (!Array.isArray(tags) || tags.length > MAX_TAGS || !tags.every(isU32) || typeof sealed !== 'string' || !isU32(loginClock) ||
        typeof pathHop !== 'string' || !PATH_HOPS.test(pathHop)) {
      throw new Error('the answer checks are malformed');
    }
    var packed;
    try { packed = fromBase64(sealed); } catch (e) { throw new Error('the answer checks are malformed'); }
    if (packed.length % PREFIX_BYTES !== 0 || packed.length / PREFIX_BYTES > MAX_BLOCKS) throw new Error('the answer checks are malformed');
    var blocks = [];
    for (var i = 0; i < packed.length; i += PREFIX_BYTES) blocks.push(MC.toHex(packed.subarray(i, i + PREFIX_BYTES)));
    return { tags: tags.slice(), blocks: blocks, loginClock: loginClock, pathHop: pathHop };
  }

  // The checks to store, the oldest dropped past the bounds.
  function encodeChecks(d) {
    var tags = d.tags.slice(-MAX_TAGS);
    var blocks = d.blocks.slice(-MAX_BLOCKS);
    return { tags: tags, sealed: toBase64(MC.concat.apply(null, [new Uint8Array(0)].concat(blocks.map(MC.fromHex)))), loginClock: d.loginClock,
      pathHop: d.pathHop || '' };
  }

  // The prefixes of the cipher blocks in MAC | ciphertext, as
  // MeshRemote.cipherBlocks splits them.
  function blockPrefixes(macAndCipher) {
    var out = [];
    for (var i = 2; i + 16 <= macAndCipher.length; i += 16) out.push(MC.toHex(macAndCipher.subarray(i, i + PREFIX_BYTES)));
    return out;
  }

  // The list as the console shows it. entries: MeshRemote.parseAccessList's;
  // explained: the server's AccessListEntry rows for the same list (null
  // when it could not say); prev: the account's last stored list
  // (AccessListReport) or null. Each row: who explains it ('own',
  // 'telemetry', 'companion', 'reported' or 'unknown'), whether it is a new
  // admin entry, flag (an admin entry nobody explains, or a key reported
  // removed that is back), and blocks (a new admin entry that keeps the key
  // from counting as enrolled).
  function matchList(entries, explained, ownPrefix, prev) {
    var before = {};
    (prevEntries(prev) || []).forEach(function (e) {
      if (e && e.admin === true && typeof e.prefix === 'string') before[e.prefix] = (before[e.prefix] || 0) + 1;
    });
    var ownSeen = false;
    return entries.map(function (e, i) {
      var x = Array.isArray(explained) && explained[i] && explained[i].prefix === e.prefix ? explained[i] : null;
      var row = { prefix: e.prefix, perms: e.perms, admin: e.admin, who: 'unknown', key: '', status: '',
        backAfterRemoval: false, isNew: false, flag: false, blocks: false };
      if (e.admin && !ownSeen && e.prefix === ownPrefix) {
        ownSeen = true;
        row.who = 'own';
      } else if (x && SERVER_KNOWN.indexOf(x.known) >= 0) {
        row.who = x.known;
        row.key = typeof x.key === 'string' ? x.key : '';
        row.status = typeof x.status === 'string' ? x.status : '';
        row.backAfterRemoval = x.backAfterRemoval === true;
      }
      if (e.admin) {
        if (before[e.prefix] > 0) before[e.prefix]--;
        else row.isNew = true;
      }
      row.flag = e.admin && (row.who === 'unknown' || row.backAfterRemoval);
      row.blocks = row.isNew && ['own', 'telemetry', 'companion'].indexOf(row.who) < 0;
      return row;
    });
  }

  // The entries of the account's last stored list (AccessListReport), or
  // null when it has none: then every admin entry of a list is new.
  function prevEntries(prev) { return prev && Array.isArray(prev.entries) ? prev.entries : null; }

  // What removing the entry with prefix from rows (the last list, as
  // matchList made it) takes: { prefix, key, who }, key the full key when
  // CoreScope knows it (setperm then names exactly that key) and '' when
  // only the prefix is known; or { why } when it is not offered:
  // 'not_listed', 'own' (requestRemoval instead), 'telemetry' (withdrawn on
  // its own block) or 'shared_prefix' (more than one entry has it, and
  // setperm by prefix takes the first in the node's list).
  function removeTarget(rows, prefix) {
    var same = rows.filter(function (r) { return r.prefix === prefix; });
    if (same.length === 0) return { why: 'not_listed' };
    if (same.length > 1) return { why: 'shared_prefix' };
    var r = same[0];
    if (r.who === 'own') return { why: 'own' };
    if (r.who === 'telemetry') return { why: 'telemetry' };
    var key = /^[0-9a-f]{64}$/.test(r.key) && r.key.slice(0, 12) === prefix ? r.key : '';
    return { prefix: prefix, key: key, who: r.who };
  }

  // Why the console will not send text as a command, or '' when it will.
  // The command goes out trimmed; handleCommand reflects the prefix only
  // when at least two bytes follow it.
  function commandProblem(text) {
    var t = String(text == null ? '' : text).trim();
    if (t === '') return 'Type a command.';
    if (/[\u0000-\u001f\u007f]/.test(t)) return 'A command is one line of text.';
    var bytes = MC.utf8(t).length;
    if (bytes < 2) return 'A command has at least two characters.';
    if (bytes > MAX_COMMAND_BYTES) return 'A command can be at most ' + MAX_COMMAND_BYTES + ' bytes long.';
    var words = t.toLowerCase().split(/\s+/).slice(0, 2);
    var secret = words.some(function (w) { return SECRET_PARTS.some(function (p) { return w.indexOf(p) >= 0; }); });
    if (secret) return SECRET_TEXT;
    // As the firmware reads it: "region" as the first six letters, and load
    // as the second word split at single spaces (parseTextParts).
    var parts = t.split(' ');
    return parts[0].slice(0, 6) === 'region' && parts[1] === 'load' ? LOAD_TEXT : '';
  }

  // The key's open(pkt) for the transport: a packet holding a block this key
  // sealed (own: the stored prefixes, which outlive the page) is never
  // opened, before MeshRemote's own check for this page's blocks; else
  // MeshRemote.readReply with the node's cipher.
  function opener(own, mc, me, target) {
    return function (pkt) {
      var mine = blockPrefixes(pkt.payload.subarray(2)).some(function (b) { return own.has(b); });
      return mine ? null : MR.readReply(mc, pkt, me, target, null);
    };
  }

  // deps: {
  //   handle    the unlocked key store handle (keystore.js)
  //   node      the repeater's key, 64 hex
  //   api(method, path, body) → Promise<{ status, data, retryAfter }>
  //   tryLock(name, fn)  runs fn under an exclusive Web Lock, or resolves
  //             MVSession.BUSY at once when another tab holds it
  //   listen(fn), now(), sleep(ms), setTimer(fn, ms), clearTimer(t)
  //             as the transport (MeshSession.createTransport) takes them
  //   random(n)  → bytes or a Promise of them
  //   answerMs  optional, as the transport takes it
  //   quietMs, settleMaxMs  optional, as the transport takes them: after an
  //             answer, the next packet of the action waits for its copies
  //             (console.js gives them)
  // }
  // observer, for check, command and remove: the observer's id, as before
  // (no hops), or a MeshSession candidate { id, route, hop },
  // or the owner's own route { id, route, own } (MeshSession.ownCandidate):
  // the action's packets go along its route, marked own for
  // the own route, and its PATH carries the way back. An action whose way
  // back differs from the key's last PATH's sends a PATH first. A route MeshSession.routeWays refuses ends it before
  // anything is read or sent: { outcome: 'error', step: 'start', text:
  // MeshSession.ROUTE_REFUSED }.
  // check(observer, spacingMs, progress, full) resolves one of the below.
  // full: log in also with a key enrolled here; without it such a
  // key sends only the PATH and the list request, and its not_sent at the
  // list and no_list carry short: true (no login said whether it is admin).
  //   { outcome: 'busy' }        another tab is talking to this node
  //   { outcome: 'signed_out' }  the console's session ended
  //   { outcome: 'locked' }      the key store locked during the check
  //   { outcome: 'error', step, text, status }
  //   { outcome: 'not_sent', step, text, status, retryAfter }  CoreScope
  //       refused to send the PATH, the login or the list request (step
  //       path, login or list): nothing of it went on air, so it says
  //       nothing about the node. retryAfter: seconds, or null.
  //       window: the send limit a 429 named, when it named one.
  //       The PATH and the request that ask for the list again are step
  //       list
  //   { outcome: 'not_admin', login }  a login answer, not admin; for a
  //       key enrolled here also steppedBack: true and report ('queued' or
  //       'failed'): the key is pending again, here and on the account;
  //       for a key pending here that the account's keys still
  //       have as enrolled, report alone: pending reported again
  //   { outcome: 'no_login', text, status, knownKey, clockBehind }  no login
  //       answer; knownKey: the node has taken a login from this key
  //       before, so it may have ignored this one as not later than that;
  //       clockBehind (only when true): an answer came whose clock
  //       is behind the stored one, not taken (noAnswer)
  //   { outcome: 'no_list', text, status }   no access-list answer; status
  //       'sent' or 'unknown' only when it was asked for twice
  //   { outcome: 'list', login (null without a login), rows, coOwners, blocked, firstList,
  //     enrolled, enrolledNow, reports: { status, list } }
  //     blocked: a new admin entry kept the key from counting as enrolled;
  //     firstList: the account had no stored list of the node, so every
  //     admin entry was new;
  //     enrolled: the key's status is enrolled after this check;
  //     reports: each 'queued', 'failed' or 'none'
  // command(observer, text, spacingMs, progress, pathFirst) resolves one of:
  //   { outcome: 'refused', text }   not sent (commandProblem says why)
  //   { outcome: 'busy' } | { outcome: 'locked' } as above
  //   { outcome: 'error', step, text, status }  the observer is the node,
  //                                  or the PATH before it was refused
  //   { outcome: 'no_reply', text, status, clockBehind }  the transport's
  //       words; clockBehind as for no_login
  //   { outcome: 'reply', text, ms }  the reply without its prefix
  // remove(observer, rows, prefixes, spacingMs, progress, pathFirst)
  // resolves one of:
  //   { outcome: 'refused', why, prefix }  removeTarget's why; nothing sent
  //   { outcome: 'busy' } as above; { outcome: 'locked' } as above, when
  //                                  some setperm may already have gone out
  //   { outcome: 'signed_out' } | { outcome: 'error', step, text, status }
  //                                  before any setperm went out (step start,
  //                                  path, or remove when the first one
  //                                  did not go out)
  //   once a setperm went out or may have: what check resolves after its login (list
  //   with login null, no_list, error at explain, signed_out), with
  //   removal: { results: [{ prefix, key, who, gone, report, uncertain }], failed }:
  //   gone is whether the list read afterwards lacks the prefix (null when
  //   no list came), report what reporting it removed did ('queued',
  //   'failed' or 'none'), uncertain (only on a setperm that may have gone
  //   out: the observer could not tell, or its send ended with no final
  //   status, MeshSession.onAir) { text, status }, failed the setperm that
  //   did not go out ({ prefix, text, status }, the rest not sent) or null.
  // requestRemoval() resolves { outcome: 'removal_requested', command,
  // report } (busy, locked as above): this key's status set, and reported.
  function create(deps) {
    var node = String(deps.node).toLowerCase();
    var target = MC.fromHex(node);
    var handle = deps.handle;
    var removeWaitMs = deps.removeWaitMs || REMOVE_WAIT_MS;

    function post(body) {
      return deps.api('POST', '/api/gateway/tx', body).then(function (r) {
        return { status: r.status, body: r.data, retryAfter: r.retryAfter };
      });
    }

    async function report(what, body) {
      try {
        var r = await deps.api('POST', '/api/console/nodes/' + node + '/' + what, body);
        return r.status === 202 ? 'queued' : 'failed';
      } catch (e) {
        return 'failed';
      }
    }

    // The observer an action goes through and the ways there and back
    // observer is its id (no hops, as before) or a candidate
    // { id, route, hop } (MeshSession.candidates), or the own route
    // { id, route, own } (MeshSession.ownCandidate). { via } or the
    // error that ends the action before anything is read or sent: a
    // repeater is not its own observer, and a route MeshSession.routeWays
    // refuses is not used. via.hop is the whole way back, its prefixes run
    // together ('' for none), as the key's last PATH keeps it (pathHop):
    // two chains that end at the same repeater are two ways back.
    function viaFor(observer) {
      var obj = observer && typeof observer === 'object' ? observer : null;
      var id = obj ? obj.id : observer;
      if (String(id).toLowerCase() === node) return { error: { outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' } };
      var ways = MS.routeWays(obj ? obj.route : null);
      if (!ways || typeof id !== 'string') return { error: { outcome: 'error', step: 'start', text: MS.ROUTE_REFUSED } };
      var back = ways.back.hops;
      var named = back.length === 1 && obj && obj.hop && typeof obj.hop.name === 'string' && obj.hop.name ? obj.hop.name + ' (' + back[0] + ')' : back.join(' → ');
      var own = !!(obj && obj.own === true);
      var through = back.length ? 'through ' + named : 'directly';
      return { via: { id: id, to: ways.to, back: ways.back, hop: back.join(''), own: own,
        through: own ? through + ', your own route' : through } };
    }

    // The key's record for the node as earlier pages saved it, its checks
    // stored again within bounds.
    function readState() {
      return handle.updateState(node, function (c) { return encodeChecks(decodeChecks(c)); });
    }

    // What a check and a command share: the key's cipher (each sealed
    // packet collected), the checks earlier pages saved, remember (saves the
    // blocks just sealed, and a request's tag, before the packet goes out)
    // and a transport through observer.
    async function begin(via, spacingMs) {
      var cipher = await handle.nodeCipher(node);
      var me = { pubKey: cipher.pubKey };
      var sealedNow = [];
      var mc = {
        encryptThenMac: async function (s, plain) {
          var out = await cipher.encryptThenMac(s, plain);
          sealedNow.push(out);
          return out;
        },
        macThenDecrypt: cipher.macThenDecrypt,
      };
      // What earlier pages saved. This page's own blocks are MeshRemote's
      // in-page check (rememberSealed / isOwnEcho), and its tags and clock
      // matter only to later checks and commands.
      var state = await readState();
      var checks = decodeChecks(state.checks);

      async function remember(tag) {
        var fresh = [];
        sealedNow.forEach(function (out) { fresh = fresh.concat(blockPrefixes(out)); });
        sealedNow = [];
        await handle.updateState(node, function (c) {
          var d = decodeChecks(c);
          d.blocks = d.blocks.concat(fresh);
          if (tag != null) d.tags.push(tag);
          return encodeChecks(d);
        });
      }

      var transport = MS.createTransport({
        target: target, observer: function () { return via.id; }, own: function () { return via.own; }, post: post, listen: deps.listen,
        now: deps.now, sleep: deps.sleep, setTimer: deps.setTimer, clearTimer: deps.clearTimer,
        spacingMs: spacingMs, answerMs: deps.answerMs, quietMs: deps.quietMs, settleMaxMs: deps.settleMaxMs,
      }, {
        pubKey: function () { return me.pubKey; },
        open: opener(new Set(checks.blocks), mc, me, target),
      });
      return { me: me, mc: mc, state: state, checks: checks, tags: new Set(checks.tags), remember: remember, transport: transport, via: via };
    }

    // Whether the node has taken a login from this key before, as far as
    // this browser and the account know: this browser enrolled it or had a
    // login answer for it, or the account reports it enrolled (another
    // device with the same admin passkey). Never after this browser asked
    // for the key's removal: no answer is then what the removal brings,
    // though the key has a login clock from before.
    function knownKey(x, prev) {
      if (x.state.status === 'removal_requested') return false;
      if (x.state.status === 'enrolled' || x.checks.loginClock > 0) return true;
      return accountEnrolled(x, prev);
    }

    // Whether the account's keys (readPrev's answer) have this browser's
    // key as enrolled. An answer without keys says no.
    function accountEnrolled(x, prev) {
      var mine = MC.toHex(x.me.pubKey);
      var keys = prev.data && Array.isArray(prev.data.keys) ? prev.data.keys : [];
      return keys.some(function (k) { return !!k && k.key === mine && k.status === 'enrolled'; });
    }

    // A PATH along the action's way there, carrying its way back, so the
    // repeater answers this key directly, or through the repeater in between.
    // Once it went out, that way back is the key's pathHop.
    // Resolves null when it went out, else the error. said: the progress
    // line, when not the usual one.
    async function sendPath(x, progress, said) {
      progress(said || 'Sending a PATH, so the repeater answers this key ' + x.via.through + '…', 'pending');
      var tx = await MR.buildPath(x.mc, x.me, target, null, x.via.to, x.via.back, await deps.random(4));
      await x.remember(null);
      var r = await x.transport.send(tx, null, progress);
      if (r.sent) {
        x.checks.pathHop = x.via.hop;
        await handle.updateState(node, function (c) {
          var d = decodeChecks(c);
          d.pathHop = x.via.hop;
          return encodeChecks(d);
        });
        return null;
      }
      var out = { outcome: 'error', step: 'path', text: r.error, status: r.status };
      if (typeof r.retryAfter === 'number') out.retryAfter = r.retryAfter;
      return out;
    }

    // A check's send that CoreScope refused, so nothing of it went on air
    // (an HTTP refusal of the POST): signed out, or not_sent, never read as
    // the node's silence. Else null.
    function refusedSend(r, step, text) {
      if (typeof r.status !== 'string' || r.status.indexOf('http_') !== 0) return null;
      if (r.status === 'http_401') return { outcome: 'signed_out' };
      var out = { outcome: 'not_sent', step: step, text: text, status: r.status,
        retryAfter: typeof r.retryAfter === 'number' ? r.retryAfter : null };
      if (typeof r.window === 'string') out.window = r.window;
      return out;
    }

    // A step that took no answer, marked clockBehind when it waited its full
    // time and an answer came that passed every check but the clock, whose
    // clock was behind the stored one (behind, from the match's onBehind).
    // Such an answer is never taken: a node that restarted without a
    // battery-backed clock sends it, and so does a radio sending an old one
    // again. Only the words change.
    function noAnswer(out, r, behind) {
      if (behind && r.timedOut === true) out.clockBehind = true;
      return out;
    }

    // Keeps the repeater's clock from an answer taken (login or CLI reply).
    // The matches take only a clock newer than the stored one, and the
    // lock keeps any other writer out meanwhile.
    function keepClock(clock) {
      return handle.updateState(node, function (c) {
        var d = decodeChecks(c);
        d.loginClock = clock;
        return encodeChecks(d);
      });
    }

    // The account's keys and last list for the node: { prev } or the
    // outcome that ends the run.
    async function readPrev() {
      var prev = await deps.api('GET', '/api/console/nodes/' + node + '/admin-keys');
      if (prev.status === 401) return { outcome: 'signed_out' };
      if (prev.status !== 200 || !prev.data) {
        return { outcome: 'error', step: 'start', text: 'CoreScope could not read this node\'s keys (HTTP ' + prev.status + ').', status: prev.status };
      }
      return { prev: prev };
    }

    // One REQ_TYPE_GET_ACCESS_LIST with the key's next timestamp as its tag,
    // saved before it goes out: the transport's result.
    async function askList(x, progress) {
      var tag = await handle.nextTimestamp(node);
      var tx = await MR.buildRequest(x.mc, x.me, target, null, x.via.to, tag, MR.REQ_TYPE_GET_ACCESS_LIST, await deps.random(4));
      await x.remember(tag);
      return x.transport.send(tx, function (reply) { return MS.accessListMatch(reply, tag, x.me.pubKey); }, progress);
    }

    // Whether a request went on air, as far as the observer could tell, and
    // its wait ran out with no answer: the request or the answer was lost.
    function unanswered(r) { return r.timedOut === true && (r.status === 'sent' || r.status === 'unknown'); }

    // REQ_TYPE_GET_ACCESS_LIST: { list }, no_list, or a send CoreScope
    // refused (refusedSend, step list). A request that went on air with no
    // answer is asked again once: one lost packet on a busy channel
    // must not end the check. A missing answer is unknown (§11 step 2: a
    // packet of the key relabelled as a PATH sends answers astray), so a
    // PATH goes first. CoreScope refusing it ends the read as its refusal;
    // a PATH that does not go out for another reason, as no_list. The
    // second request's tag is later than the first, and the repeater moves
    // last_req_timestamp only when it handles a request, so it takes it
    // also when only the first answer was lost.
    async function readList(x, progress) {
      progress('Reading the access list…', 'pending');
      var r = await askList(x, progress);
      if (!r.answer && unanswered(r)) {
        var failed = await sendPath(x, progress, 'No answer yet. Sending a PATH again, so the repeater answers this key ' + x.via.through + '…');
        if (failed) return refusedSend(failed, 'list', failed.text) || { outcome: 'no_list', text: failed.text, status: failed.status };
        progress('No answer yet. Asking for the access list again…', 'pending');
        r = await askList(x, progress);
      }
      if (r.answer) return { list: r.answer };
      return refusedSend(r, 'list', r.error) || { outcome: 'no_list', text: r.error, status: r.status };
    }

    // A list read with an admin session: matched, the key enrolled when
    // nothing blocks it, and the reports (§11 step 2, 4 and 5).
    async function finishList(x, list, prev, login) {
      var me = x.me, state = x.state;
      var wire = MR.accessListHex(list.entries);
      var ex = await deps.api('POST', '/api/console/nodes/' + node + '/explain-access-list', { entries: wire });
      if (ex.status === 401) return { outcome: 'signed_out' };
      var explained = ex.status === 200 && ex.data && Array.isArray(ex.data.entries) ? ex.data.entries : null;
      if (!explained) {
        return { outcome: 'error', step: 'explain', text: 'CoreScope could not match the list (HTTP ' + ex.status + ').', status: ex.status,
          rows: matchList(list.entries, null, MC.toHex(me.pubKey.subarray(0, 6)), null) };
      }
      var prevList = prev.data.accessList;
      var rows = matchList(list.entries, explained, MC.toHex(me.pubKey.subarray(0, 6)), prevList);
      var enrolled = !rows.some(function (r) { return r.blocks; });
      var enrolledNow = false;
      var reports = { status: 'none', list: 'none' };
      if (enrolled && state.status !== 'enrolled') {
        await handle.setStatus(node, 'enrolled');
        enrolledNow = true;
        reports.status = await report('admin-keys', { key: MC.toHex(me.pubKey), status: 'enrolled' });
      }
      reports.list = await report('access-list', { entries: wire });
      return {
        outcome: 'list', login: login, rows: rows, coOwners: ex.data.coOwners === true, blocked: !enrolled,
        firstList: prevEntries(prevList) === null,
        enrolled: enrolledNow || state.status === 'enrolled', enrolledNow: enrolledNow, reports: reports,
      };
    }

    // A login answer without admin. For a key enrolled here it is the
    // node's own word that the key is no longer admin (opened with the
    // key's shared secret, phase2LoginMatch; radio loss cannot cause it), so
    // the key steps back to pending, here and on the account: the next visit
    // opens with the command box closed and logs in. A key pending
    // here that the account's keys (prev, this check's readPrev) still have
    // as enrolled reports pending again: the step back's report failed, and
    // nothing else would correct the account.
    async function notAdmin(x, login, prev) {
      var out = { outcome: 'not_admin', login: login };
      if (x.state.status === 'enrolled') {
        await handle.setStatus(node, 'pending');
        out.steppedBack = true;
      } else if (x.state.status !== 'pending' || !accountEnrolled(x, prev)) {
        return out;
      }
      out.report = await report('admin-keys', { key: MC.toHex(x.me.pubKey), status: 'pending' });
      return out;
    }

    async function run(observer, spacingMs, progress, full) {
      var v = viaFor(observer);
      if (v.error) return v.error;
      var p = await readPrev();
      if (!p.prev) return p;
      var x = await begin(v.via, spacingMs);
      try {
        var failed = await sendPath(x, progress);
        if (failed) return refusedSend(failed, 'path', failed.text) || failed;

        // A key enrolled here reads the list without a login: the
        // firmware answers GET_ACCESS_LIST for any admin entry of its ACL
        // (MyMesh.cpp handleRequest), and accessListMatch takes only a list
        // that shows this key as admin. A full check logs in first.
        var login = null;
        var listOnly = !full && x.state.status === 'enrolled';
        if (!listOnly) {
          progress('Logging in with your admin key…', 'pending');
          var ts = await handle.nextTimestamp(node);
          var tx = await MR.buildLogin(x.mc, x.me, target, null, ts, false, '', x.via.to);
          await x.remember(null);
          var behind = false;
          var r = await x.transport.send(tx, function (reply) {
            return MS.phase2LoginMatch(reply, x.tags, x.checks.loginClock, function () { behind = true; });
          }, progress);
          if (!r.answer) {
            return refusedSend(r, 'login', r.error) ||
              noAnswer({ outcome: 'no_login', text: r.error, status: r.status, knownKey: knownKey(x, p.prev) }, r, behind);
          }
          login = r.answer;
          await keepClock(login.timestamp);
          if (!login.isAdmin) return notAdmin(x, login, p.prev);
        }

        var got = await readList(x, progress);
        // Without a login, no list cannot tell "not admin" from "not heard":
        // short says so, and the next check is a full one (check.js).
        if (!got.list) return listOnly ? Object.assign(got, { short: true }) : got;
      } finally {
        x.transport.close();
      }
      return finishList(x, got.list, p.prev, login);
    }

    // The CLI packet for text with a random two-character prefix (§11 step
    // 3): { tx, prefix }, its blocks and tag saved.
    async function cliPacket(x, text) {
      var b = await deps.random(2);
      var prefix = PREFIX_CHARS[b[0] % PREFIX_CHARS.length] + PREFIX_CHARS[b[1] % PREFIX_CHARS.length];
      var ts = await handle.nextTimestamp(node);
      var tx = await MR.buildCli(x.mc, x.me, target, null, x.via.to, ts, prefix + '|' + text, MR.TXT_TYPE_CLI_COMMAND);
      await x.remember(null);
      return { tx: tx, prefix: prefix };
    }

    // Whether an action that does not always send a PATH sends one first:
    // when its caller asks (pathFirst), or when its way back is not the one
    // the key's last PATH sent, so the repeater would answer along another
    // (tabs, the check and the command box share the key).
    function owesPath(x, pathFirst) { return !!pathFirst || x.checks.pathHop !== x.via.hop; }

    async function runRemove(observer, targets, spacingMs, progress, pathFirst) {
      var v = viaFor(observer);
      if (v.error) return v.error;
      var p = await readPrev();
      if (!p.prev) return p;
      var x = await begin(v.via, spacingMs);
      var sent = [], failed = null, got;
      try {
        if (owesPath(x, pathFirst)) {
          var pathFailed = await sendPath(x, progress);
          if (pathFailed) return pathFailed;
        }
        for (var i = 0; i < targets.length; i++) {
          var t = targets[i];
          progress('Removing ' + t.prefix + '…', 'pending');
          var c = await cliPacket(x, 'setperm ' + (t.key || t.prefix) + ' 0');
          // Only that it went out counts: its reply can go astray.
          var r = await x.transport.send(c.tx, null, progress);
          var aired = MS.onAir(r);
          if (aired === true) { sent.push(t); continue; }
          if (aired === false) { failed = { prefix: t.prefix, text: r.error, status: r.status }; break; }
          // The observer could not tell, or it ended with no final status,
          // so it may have gone out (MeshSession.onAir): the list read
          // afterwards says whether it took.
          sent.push({ prefix: t.prefix, key: t.key, who: t.who, uncertain: { text: r.error || MS.UNKNOWN_TEXT, status: r.status } });
        }
        if (sent.length === 0) return { outcome: 'error', step: 'remove', text: failed.text, status: failed.status };
        progress('Waiting ' + removeWaitMs / 1000 + ' s for the repeater to save its list…', 'pending');
        await deps.sleep(removeWaitMs);
        got = await readList(x, progress);
      } finally {
        x.transport.close();
      }
      var out = got.list ? await finishList(x, got.list, p.prev, null) : got;
      var results = [];
      for (var j = 0; j < sent.length; j++) {
        var s = sent[j];
        var gone = got.list ? !got.list.entries.some(function (e) { return e.prefix === s.prefix; }) : null;
        // The account's own keys (another browser's) are reported removed.
        var rep = gone && s.who === 'reported' && s.key ? await report('admin-keys', { key: s.key, status: 'removed' }) : 'none';
        var res = { prefix: s.prefix, key: s.key, who: s.who, gone: gone, report: rep };
        if (s.uncertain) res.uncertain = s.uncertain;
        results.push(res);
      }
      out.removal = { results: results, failed: failed };
      return out;
    }

    async function runRequestRemoval() {
      var cipher = await handle.nodeCipher(node);
      var key = MC.toHex(cipher.pubKey);
      await handle.setStatus(node, 'removal_requested');
      return { outcome: 'removal_requested', command: 'setperm ' + key + ' 0', report: await report('admin-keys', { key: key, status: 'removal_requested' }) };
    }

    async function runCommand(observer, text, spacingMs, progress, pathFirst) {
      var v = viaFor(observer);
      if (v.error) return v.error;
      var x = await begin(v.via, spacingMs);
      try {
        if (owesPath(x, pathFirst)) {
          var failed = await sendPath(x, progress);
          if (failed) return failed;
        }
        progress('Sending the command…', 'pending');
        var c = await cliPacket(x, text);
        var behind = false;
        var r = await x.transport.send(c.tx, function (reply) {
          return MS.cliMatch(reply, c.prefix, x.tags, x.checks.loginClock, function () { behind = true; });
        }, progress);
        if (!r.answer) return noAnswer({ outcome: 'no_reply', text: r.error, status: r.status }, r, behind);
        await keepClock(r.answer.timestamp);
        return { outcome: 'reply', text: r.answer.text, ms: r.ms };
      } finally {
        x.transport.close();
      }
    }

    // Runs fn under the key's Web Lock: busy when another tab holds it,
    // locked when the key store locks meanwhile. The lock is named by the
    // node and the key, not the account: one admin passkey gives the same
    // key whatever account the console is signed in to, and two checks
    // with one key must not overlap.
    async function underLock(fn) {
      try {
        var key = MC.toHex((await handle.nodeCipher(node)).pubKey);
        var out = await deps.tryLock('mv-node-session:' + node + ':' + key, fn);
        return out === BUSY ? { outcome: 'busy' } : out;
      } catch (e) {
        if (e && e.code === 'locked') return { outcome: 'locked' };
        throw e;
      }
    }

    function quiet(progress) { return typeof progress === 'function' ? progress : function () {}; }

    return {
      check: function (observer, spacingMs, progress, full) {
        return underLock(function () { return run(observer, spacingMs, quiet(progress), full === true); });
      },
      command: function (observer, text, spacingMs, progress, pathFirst) {
        var why = commandProblem(text);
        if (why) return Promise.resolve({ outcome: 'refused', text: why });
        var t = String(text).trim();
        return underLock(function () { return runCommand(observer, t, spacingMs, quiet(progress), pathFirst); });
      },
      remove: function (observer, rows, prefixes, spacingMs, progress, pathFirst) {
        var targets = [];
        for (var i = 0; i < prefixes.length; i++) {
          var t = removeTarget(rows, prefixes[i]);
          if (t.why) return Promise.resolve({ outcome: 'refused', why: t.why, prefix: prefixes[i] });
          targets.push(t);
        }
        return underLock(function () { return runRemove(observer, targets, spacingMs, quiet(progress), pathFirst); });
      },
      requestRemoval: function () {
        return underLock(runRequestRemoval);
      },
      // Whether a removal or command through observer would send a PATH
      // first with no caller asking (owesPath): its way back is not the one
      // the key's last PATH set. For a confirmation's words; nothing is sent,
      // and a refused observer or an unreadable record says no.
      pathDue: function (observer) {
        var v = viaFor(observer);
        if (v.error) return Promise.resolve(false);
        return readState().then(function (state) {
          return decodeChecks(state.checks).pathHop !== v.via.hop;
        }).catch(function () { return false; });
      },
      // Reports another admin key of the account removed, once a list this
      // key just read no longer has it (a move's old key). Nothing on
      // air. Resolves 'queued' or 'failed'.
      reportRemoved: function (key) {
        var k = String(key).toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(k)) return Promise.resolve('failed');
        return report('admin-keys', { key: k, status: 'removed' });
      },
    };
  }

  // tryLock for the browser: navigator.locks with ifAvailable.
  function webTryLock(locks) {
    return function (name, fn) {
      return locks.request(name, { mode: 'exclusive', ifAvailable: true }, function (lock) {
        return lock ? fn() : BUSY;
      });
    };
  }

  var api = {
    MAX_TAGS: MAX_TAGS, MAX_BLOCKS: MAX_BLOCKS, PREFIX_BYTES: PREFIX_BYTES, BUSY: BUSY, MAX_COMMAND_BYTES: MAX_COMMAND_BYTES,
    REMOVE_WAIT_MS: REMOVE_WAIT_MS,
    decodeChecks: decodeChecks, encodeChecks: encodeChecks, blockPrefixes: blockPrefixes, matchList: matchList, opener: opener,
    commandProblem: commandProblem, removeTarget: removeTarget,
    create: create, webTryLock: webTryLock,
  };

  if (inBrowser) {
    window.MVSession = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
