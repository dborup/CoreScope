/* console.js — the admin console's start (docs/specs/gateway-downlink.md §10,
 * D2c).
 *
 * The console runs only on its own origin, which the server writes into the
 * page (meta mv-console-origin). There it opens the key store, shows the
 * console's mark, asks for persistent storage and drops every unlocked key
 * on pagehide.
 *
 * Sign-in: the node page's form asks the main app's
 * server for a hand-over, which redirects the browser to this page with a
 * one-time token in the URL fragment (#handover=…). The console takes the
 * token out of the address and the history before anything else runs, and
 * exchanges it for a console session of its own. The account is shown by its
 * companion's key prefix, never by a display name.
 *
 * The node and key screen is enrol.js. The hand-over may name a
 * node (#handover=…&node=<64 hex>), which that screen chooses first and
 * shows in full; nothing else is taken from the URL (§10).
 *
 * The access check is check.js over session.js. Its answers come on
 * the console's own WebSocket (/ws, the console session), which createFeed
 * opens while a check runs.
 *
 * Everything is set as text: the page's CSP requires Trusted Types and
 * allows no HTML sink.
 */
(function () {
  'use strict';

  var HANDOVER_RE = /^#handover=([A-Za-z0-9_.-]{1,600})(?:&node=([0-9a-fA-F]{64}))?$/;

  // takeHandover returns {token, node} from the URL fragment, '' for each
  // one missing; node is lower-case. Any fragment is removed from the
  // address and the history at once.
  function takeHandover(win) {
    var h = win.location.hash || '';
    if (h === '') return { token: '', node: '' };
    var m = HANDOVER_RE.exec(h);
    try {
      win.history.replaceState(null, '', win.location.pathname + win.location.search);
    } catch (e) { /* the token is still used once and expires in 60 s */ }
    return m ? { token: m[1], node: (m[2] || '').toLowerCase() } : { token: '', node: '' };
  }

  // api calls the console's own API on its own origin. timeoutMs, when
  // given, aborts a request that hangs (the caller's own wait ends first).
  async function api(win, method, path, body, timeoutMs) {
    var opts = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var timer = null;
    if (timeoutMs > 0 && typeof win.AbortController === 'function') {
      var ctl = new win.AbortController();
      opts.signal = ctl.signal;
      timer = win.setTimeout(function () { ctl.abort(); }, timeoutMs);
    }
    try {
      var res = await win.fetch(path, opts);
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      return { status: res.status, data: data, retryAfter: res.headers.get('Retry-After') };
    } finally {
      if (timer !== null) win.clearTimeout(timer);
    }
  }

  // How long a read of MeshView's data may take before the overview says it
  // could not be read.
  var DATA_READ_MS = 15000;

  var HEARTBEAT = '{"type":"heartbeat"}';
  var FEED_OPEN_MS = 10000;
  // MeshSession.FEED_GAP (mesh-session.js), as createFeed tells it.
  var FEED_GAP = 'feed_gap';

  // createFeed is the console's live feed: one WebSocket, open while at
  // least one user holds it (acquire/release), each JSON message handed to
  // every listener (a frame that is not a JSON object is dropped). deps:
  // {WebSocket, url, setTimeout, clearTimeout, openMs}. A socket that
  // closes is not reopened until the next acquire; an open one that closes
  // tells every listener {type: FEED_GAP}, since what comes
  // until then is lost. listen's unsubscribe makes a new array, so a
  // listener may leave while it is called.
  function createFeed(deps) {
    var sock = null, opening = null, users = 0, listeners = [];
    var openMs = deps.openMs || FEED_OPEN_MS;
    function emit(msg) {
      listeners.forEach(function (fn) {
        try { fn(msg); } catch (e) { /* one listener cannot starve the rest */ }
      });
    }
    function connect() {
      return new Promise(function (resolve, reject) {
        var s = new deps.WebSocket(deps.url);
        var done = false;
        var timer = deps.setTimeout(function () { fail(); try { s.close(); } catch (e) { /* closing anyway */ } }, openMs);
        function fail() {
          if (done) return;
          done = true;
          deps.clearTimeout(timer);
          reject(new Error('the live feed did not open'));
        }
        s.onopen = function () {
          if (done) return;
          done = true;
          deps.clearTimeout(timer);
          sock = s;
          resolve();
        };
        s.onerror = function () { fail(); };
        s.onclose = function () {
          fail();
          if (sock !== s) return;
          sock = null;
          emit({ type: FEED_GAP });
        };
        s.onmessage = function (e) {
          if (sock !== s || e.data === HEARTBEAT) return;
          var msg;
          try { msg = JSON.parse(e.data); } catch (x) { return; }
          if (msg && typeof msg === 'object') emit(msg);
        };
      });
    }
    function closeIfUnused() {
      if (users > 0 || !sock) return;
      var s = sock;
      sock = null;
      try { s.close(); } catch (e) { /* gone already */ }
    }
    return {
      acquire: function () {
        users++;
        if (sock) return Promise.resolve();
        if (!opening) {
          opening = connect().then(function () { opening = null; closeIfUnused(); }, function (e) { opening = null; throw e; });
        }
        return opening.catch(function (e) { users--; throw e; });
      },
      release: function () {
        if (users > 0) users--;
        closeIfUnused();
      },
      listen: function (fn) {
        listeners.push(fn);
        return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
      },
    };
  }

  // The access check screen, when every module it needs loaded (else null).
  // me is signIn's; its removeWaitMs, when set, is the removal's wait, and
  // its sendEveryMs the account's send limit, for how long a check refused
  // for too many commands waits.
  // data: {reader, D, now} from the view kit (data.js), or null; the command
  // box's tools read MeshView's data with it (neighbours.js).
  function mountCheck(win, onSignedOut, onEnrolled, onLocked, onRequested, onPending, me, data, tabs) {
    var MS = win.MeshSession, SES = win.MVSession, CK = win.MVCheck;
    if (!CK || !SES || !MS || !win.MeshRemote || !win.MVEnrol) return null;
    var removeWaitMs = (me && me.removeWaitMs) || SES.REMOVE_WAIT_MS;
    var proto = win.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var feed = createFeed({ WebSocket: win.WebSocket, url: proto + '//' + win.location.host + '/ws',
      setTimeout: win.setTimeout.bind(win), clearTimeout: win.clearTimeout.bind(win) });
    var shared = {
      api: function (method, path, body) {
        return api(win, method, path, body, path === '/api/gateway/tx' ? MS.ANSWER_MS + 5000 : 0);
      },
      feed: feed, MS: MS, createSession: SES.create,
      session: {
        tryLock: SES.webTryLock(win.navigator.locks),
        now: Date.now,
        sleep: function (ms) { return new Promise(function (r) { win.setTimeout(r, ms); }); },
        setTimer: win.setTimeout.bind(win), clearTimer: win.clearTimeout.bind(win),
        random: function (n) { return win.crypto.getRandomValues(new Uint8Array(n)); },
        removeWaitMs: removeWaitMs,
        // After an answer, the next packet waits for its copies on air, as
        // on the node page.
        quietMs: MS.QUIET_MS, settleMaxMs: MS.SETTLE_MAX_MS,
      },
    };
    // The command box (cli.js) under the check; without it, checks only.
    // The settings rows (settings.js), the scope tools (scopes.js)
    // and the neighbours' names (neighbours.js) go on the
    // box they are made for.
    var CLI = win.MVCli;
    var makeCli = CLI ? function (hooks) {
      var box = CLI.mount(win, Object.assign({}, shared, { commandProblem: SES.commandProblem }, hooks));
      [win.MVSettings, win.MVScopes, win.MVNeighbours].forEach(function (tool) { if (tool) tool.mount(win, box, data || null); });
      // The tabs show the box's parts and its command line.
      if (tabs) box.onBox(tabs.box);
      return box;
    } : null;
    // Removing keys (remove.js), through the command box's observer.
    var RM = win.MVRemove;
    var makeRemove = RM && CLI ? function (hooks) {
      return RM.mount(win, Object.assign({}, shared, { removeTarget: SES.removeTarget, waitMs: removeWaitMs }, hooks));
    } : null;
    // Moving the node's admin to another admin passkey (move.js),
    // with the command box's and the removal's words for its steps.
    var MV = win.MVMove;
    var makeMove = MV && CLI && RM ? function (hooks) {
      return MV.mount(win, Object.assign({}, shared, { waitMs: removeWaitMs, cliResult: CLI.resultFor, removalLines: RM.removalLines,
        fingerprint: win.MVKeyStore.fingerprint }, hooks));
    } : null;
    return CK.mount(win, Object.assign({}, shared, {
      reportText: win.MVEnrol.reportText, sendEveryMs: (me && me.sendEveryMs) || null,
      onSignedOut: onSignedOut, onEnrolled: onEnrolled, onLocked: onLocked, onRequested: onRequested, onPending: onPending,
      makeCli: makeCli, makeRemove: makeRemove, makeMove: makeMove,
      // The owner's own route as the observer picker's last choice,
      // when its picker loaded.
      OwnRoutePicker: win.OwnRoutePicker && win.OwnRoute ? win.OwnRoutePicker : null,
      // The tabs: the list's marked entries are the Access tab's
      // count; the removal line opens the command line's observer picker.
      onMarked: tabs ? function (n) { tabs.count('access', n); } : null,
      onPickObserver: tabs ? function () {
        tabs.select('terminal');
        var sel = win.document.getElementById('console-cli-observer');
        if (sel) sel.focus();
      } : null,
    }));
  }

  // timeMs is v units as ms when v is a whole number from lo to hi, else
  // null, so the module's own default holds.
  function timeMs(v, lo, hi, unitMs) {
    return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v * unitMs : null;
  }

  // signIn exchanges a hand-over token, or asks who is signed in without one.
  // It returns {me} or {status, error}. me carries the console's two times
  // (§11): idleMs from adminIdleMinutes (1 to 60) and removeWaitMs from
  // removeWaitSeconds (5 to 60), and sendEveryMs, the interval of the
  // account's send limit, from accountPerHour (1 to 600); each null
  // when missing or out of bounds. meshViewOrigin is MeshView's origin for
  // the node overview's link, '' when not a string.
  async function signIn(win, token) {
    var r = token ? await api(win, 'POST', '/api/console/session', { token: token }) : await api(win, 'GET', '/api/console/me');
    var d = r.data;
    if (r.status === 200 && d && typeof d.companion === 'string' && /^[0-9a-f]{8}$/.test(d.companion) &&
        typeof d.account === 'string' && /^[0-9a-f]{32}$/.test(d.account) && typeof d.expiresAt === 'number') {
      return { me: { companion: d.companion, account: d.account, expiresAt: d.expiresAt,
        idleMs: timeMs(d.adminIdleMinutes, 1, 60, 60000), removeWaitMs: timeMs(d.removeWaitSeconds, 5, 60, 1000),
        sendEveryMs: timeMs(d.accountPerHour, 1, 600, 1) === null ? null : Math.ceil(3600000 / d.accountPerHour),
        meshViewOrigin: typeof d.meshViewOrigin === 'string' ? d.meshViewOrigin : '' } };
    }
    return { status: r.status, error: d && typeof d.error === 'string' ? d.error : '' };
  }

  // The account line under the top bar: in full where there
  // is room, the short words on a phone, the check in both.
  function accountTexts(me) {
    return me ? ['Signed in as the account of companion ' + me.companion + '. Check that this is your companion.',
      'Companion ' + me.companion + ': check it is yours.'] : null;
  }

  function setSession(doc, me) {
    var root = doc.getElementById('console');
    if (root) root.setAttribute('data-session', me ? 'signed-in' : 'signed-out');
    var acct = doc.getElementById('console-account');
    if (acct) {
      var said = accountTexts(me);
      if (said) {
        var long = doc.createElement('span');
        long.className = 'console-long';
        long.textContent = said[0];
        var short = doc.createElement('span');
        short.className = 'console-short';
        short.textContent = said[1];
        acct.replaceChildren(long, short);
      } else {
        acct.replaceChildren();
      }
      acct.hidden = !me;
    }
    var out = doc.getElementById('console-sign-out');
    if (out) out.hidden = !me;
  }

  // The way back to MeshView in the top bar: the chosen
  // node's page, or MeshView's front page with none. The address is the
  // server's meshViewOrigin, never the URL's; the same tab, no referrer.
  // D: the view kit (data.js); node: {pubkey, name} or null.
  function showBack(doc, D, origin, node) {
    var el = doc.getElementById('console-back');
    if (!el) return;
    var pk = node && D && D.pubKeyOk(node.pubkey) ? node.pubkey : '';
    var href = D ? D.meshViewHref(origin, pk) : '';
    if (!href) {
      el.replaceChildren();
      el.hidden = true;
      return;
    }
    var label = pk ? (typeof node.name === 'string' && node.name ? node.name : 'This node') + ' in MeshView' : 'MeshView';
    var arrow = doc.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '\u2190 ';
    var a = doc.createElement('a');
    a.setAttribute('href', href);
    a.setAttribute('rel', 'noreferrer');
    a.setAttribute('title', label);
    a.replaceChildren(arrow, doc.createTextNode(label));
    el.replaceChildren(a);
    el.hidden = false;
  }

  function signedOutText(token, who) {
    if (!token) return 'Not signed in. Open the admin console from a node page in CoreScope.';
    var e = who.error || '';
    if (e === '') return 'The sign-in did not work. Open the admin console again from a node page in CoreScope.';
    return e.charAt(0).toUpperCase() + e.slice(1) + '.';
  }

  // Exactly the configured origin, never a placeholder left unfilled.
  function originAllowed(actual, configured) {
    return typeof configured === 'string' && configured !== '' && configured.indexOf('__') < 0 &&
      typeof actual === 'string' && actual !== 'null' && actual === configured;
  }

  function setStatus(doc, state, text) {
    var root = doc.getElementById('console');
    if (root) root.setAttribute('data-state', state);
    var el = doc.getElementById('console-status');
    if (el) el.textContent = text;
  }

  function showMark(doc, mark) {
    var el = doc.getElementById('console-mark');
    if (!el) return;
    var swatch = doc.createElement('span');
    swatch.className = 'console-mark-swatch';
    swatch.setAttribute('data-colour', mark.colour);
    swatch.setAttribute('aria-hidden', 'true');
    var words = doc.createElement('span');
    words.className = 'console-mark-words';
    words.textContent = mark.words.join(' ');
    el.replaceChildren(doc.createTextNode('Your console mark: '), swatch, words);
    el.setAttribute('data-colour', mark.colour);
    el.hidden = false;
  }

  async function start(win) {
    var doc = win.document;
    // First, before any await: the token leaves the address bar and history.
    var handover = takeHandover(win);
    var token = handover.token;
    var meta = doc.querySelector('meta[name="mv-console-origin"]');
    var configured = meta ? meta.getAttribute('content') : '';
    if (!originAllowed(win.location.origin, configured)) {
      setStatus(doc, 'refused', 'This console only runs at its own address.');
      return null;
    }
    var KS = win.MVKeyStore;
    if (!KS || !win.MVPasskey || !win.MeshCrypto || !win.crypto || !win.crypto.subtle || !win.indexedDB || !win.navigator.locks) {
      setStatus(doc, 'unsupported', 'This browser cannot keep admin keys safely.');
      return null;
    }
    if (!(await win.MeshCrypto.selfTest(win.crypto))) {
      setStatus(doc, 'unsupported', 'This browser cannot do the cryptography the console needs.');
      return null;
    }
    // Signed in first: the key store's idle time is the server's.
    var who = await signIn(win, token);
    var me = who.me || null;
    var keys = KS.create({
      crypto: win.crypto, meshCrypto: win.MeshCrypto,
      store: KS.indexedDbStore(win.indexedDB), lock: KS.webLock(win.navigator.locks),
      idleMs: me ? me.idleMs : null,
    });
    // A page kept in the back-forward cache holds no key.
    win.addEventListener('pagehide', function () { keys.lockAll(); });
    var mark = await keys.mark();
    showMark(doc, mark);
    var persisted = await KS.requestPersist(win.navigator.storage);
    // The admin passkey on this host name: the keys come from it.
    var passkey = win.MVPasskey.create({
      credentials: win.navigator.credentials, PublicKeyCredential: win.PublicKeyCredential, location: win.location,
      isSecureContext: win.isSecureContext, crypto: win.crypto, meshCrypto: win.MeshCrypto,
    });
    var con = { keys: keys, passkey: passkey, persisted: persisted, me: me, admin: null };
    win.MVConsole = con;
    // Signed in, the account line says so: the status line stays empty.
    var meshView = me ? me.meshViewOrigin : '';
    setSession(doc, con.me);
    setStatus(doc, 'ready', con.me ? '' : signedOutText(token, who));
    if (con.me) showBack(doc, win.MVData, meshView, null);
    function signedOut(text) {
      if (con.admin) con.admin.hide();
      con.admin = null;
      con.me = null;
      setSession(doc, null);
      setStatus(doc, 'ready', text);
      showBack(doc, win.MVData, meshView, null);
    }
    if (con.me && win.MVEnrol) {
      var ended = function () { signedOut('The console session ended. Open the admin console again from CoreScope.'); };
      // MeshView's data, read through this listener with the view kit's
      // reader: the chosen node's overview and the command box's
      // tools.
      var data = null, overview = null;
      if (win.MVData) {
        data = {
          reader: win.MVData.createReader({
            api: function (method, path) { return api(win, method, path, undefined, DATA_READ_MS); }, now: Date.now, onSignedOut: ended,
          }),
          D: win.MVData, now: Date.now,
        };
      }
      if (data && win.MVOverview) {
        overview = win.MVOverview.mount(win, { reader: data.reader, D: data.D, now: data.now, meshViewOrigin: con.me.meshViewOrigin,
          setInterval: win.setInterval.bind(win), clearInterval: win.clearInterval.bind(win),
          payloadNames: win.MeshRemote ? win.MeshRemote.PAYLOAD_NAMES : null, MS: win.MeshSession });
      }
      // The tabs: the overview reads only while its tab is shown.
      var tabs = win.MVTabs ? win.MVTabs.mount(win, {
        onSelect: function (name) {
          if (overview) overview.visible(name === 'overview');
          // Terminal shows its newest reply, which may have come on another tab.
          if (name === 'terminal' && win.MVCli) win.MVCli.revealNewest(doc);
        },
      }) : null;
      con.admin = win.MVEnrol.mount(win, {
        api: function (method, path, body, timeoutMs) { return api(win, method, path, body, timeoutMs); },
        keys: keys, KS: KS, passkey: passkey, me: con.me, mark: mark, persisted: persisted, wanted: handover.node,
        origin: configured,
        // The key screen shows the check screen under a key, and hears from
        // it when the key enrolled, stepped back to pending or
        // the keys locked.
        makeCheck: function (onEnrolled, onLocked, onRequested, onPending) {
          return mountCheck(win, ended, onEnrolled, onLocked, onRequested, onPending, con.me, data, tabs);
        },
        onSignedOut: ended,
        overview: overview,
        onNode: function (node) {
          showBack(doc, win.MVData, meshView, node);
          if (tabs) tabs.node(node ? node.pubkey : '');
        },
        onKeyStatus: function (node, status) { if (tabs) tabs.land(node, status); },
      });
    }
    var out = doc.getElementById('console-sign-out');
    if (out) {
      out.addEventListener('click', function () {
        keys.lockAll();
        api(win, 'POST', '/api/console/sign-out').then(function (r) {
          if (r.status !== 204) throw new Error('sign-out ' + r.status);
          signedOut('Signed out of the console.');
        }).catch(function () {
          setStatus(doc, 'ready', 'Signing out did not work. Try again.');
        });
      });
    }
    return con;
  }

  if (typeof window !== 'undefined') {
    var go = function () {
      start(window).catch(function () {
        setStatus(window.document, 'failed', 'The console could not start.');
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
    else go();
  } else if (typeof module !== 'undefined') {
    module.exports = { originAllowed: originAllowed, start: start, accountTexts: accountTexts, showBack: showBack, takeHandover: takeHandover, signIn: signIn, signedOutText: signedOutText,
      api: api, createFeed: createFeed, mountCheck: mountCheck };
  }
})();
