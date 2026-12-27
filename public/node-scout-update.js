/* === CoreScope — node-scout-update.js (updates through MeshView) ===
 *
 * "Update the Scout" on a node's full page, for a site admin
 * (gateway.siteAdminAccounts; GET /api/account says gatewaySiteAdmin)
 * when the node is a Scout: an observer with a fresh downlink status, as
 * the operator's list has it. It shows the Scout's build, model, last
 * heard and downlink state, an Update button (press, then Confirm
 * update), the result of the request made here and what came of the
 * account's own newest request for this Scout. No other request of the
 * update log is shown: the log is the operator's. Everyone else, a node
 * that is no Scout and a server with updates off get no block, and for
 * anyone but a site admin no request is made.
 *
 * While a request waits or its update can still change, it reads the
 * Scout again every 5 s, only while the tab is visible, for at most an
 * hour, and stops when the page goes (gateway-update-text.js's refresher,
 * whose words it shares with the operator's section).
 *
 * Deep links: ?section=node-scout-update scrolls to it once it shows;
 * ?scout-update=<id> reads that request back (the page puts a request
 * made here into its link).
 *
 * Server contract (cmd/server/gateway_update.go), with the session cookie:
 *   GET  /api/gateway/update/{observer}[?request=<id>]
 *        → {ready, enabled, reason?, now, perScoutHours, confirmMinutes,
 *           noNewVersionMinutes, scout: null | {id, name, iata?, state,
 *           update, model, firmwareVersion, at, heardAt, askable, blocked?,
 *           nextAt?}, mine: null | {id, createdAt, status, reason?,
 *           publishedAt, resultAt, startedAt, outcome?, outcomeAt,
 *           firmwareBefore?, firmwareAfter?, heardAt}, request?: {id,
 *           status: pending | published | publish_failed | refused |
 *           unknown, reason?}}  (times in Unix seconds or null)
 *        401 signed out · 403 not_site_admin · 404 the gateway off, or
 *        closed to the account
 *   POST /api/gateway/update/{observer}, body {} → 202 {id}
 *        the refusals of the operator's door, and 403 not_site_admin
 *
 * Every server string reaches the page through textContent or a non-URL
 * attribute.
 */
(function (root) {
  'use strict';

  var KEY_RE = /^[0-9A-Fa-f]{64}$/;
  var ID_RE = /^[0-9a-f]{32}$/;
  var WHERE = 'below'; // where the Scout's answer shows (requestText)

  function getJSON(url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (body) { return { status: r.status, body: body }; });
    });
  }
  // The write check wants a same-origin JSON body; the door reads none.
  function postJSON(url) {
    return fetch(url, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}'
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (body) { return { status: r.status, body: body }; });
    });
  }
  function fmtDate(ms) {
    try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function setText(node, text) {
    text = String(text == null ? '' : text);
    if (node.textContent !== text) node.textContent = text;
  }

  // Mounts the block into its host on the full node page. A re-render of
  // the same node adopts the new host and keeps a request on its way;
  // another node, or leaving the page, destroys the old view.
  //   opts.scroll         scroll it into view once it shows (?section=node-scout-update)
  //   opts.requestID      the link's ?scout-update=, a request to read back
  //   opts.onRequest(id)  a request was made (the page puts it in its link)
  //   opts.deps           for tests: account() (Account.boot), getJSON(url),
  //                       post(url), doc, setTimeout, clearTimeout, fmt(ms)
  // Returns { pubkey, destroy, adopt }.
  function mount(section, n, prev, opts) {
    var pubkey = n && n.public_key;
    if (prev && prev.pubkey === pubkey && pubkey && section && prev.adopt(section)) return prev;
    if (prev) prev.destroy();
    opts = opts || {};
    var deps = opts.deps || {};
    var T = root.GatewayUpdateText;
    var view = { section: section, alive: true, shown: false };
    var refresh = null;
    var api = {
      pubkey: pubkey,
      destroy: function () {
        view.alive = false;
        if (refresh) refresh.cancel();
      },
      adopt: function (next) {
        if (!view.alive) return false;
        var old = view.section;
        view.section = next;
        while (old.firstChild) next.appendChild(old.firstChild);
        if (view.shown) {
          next.classList.add('nsu-section');
          next.hidden = false;
        }
        return true;
      }
    };
    var account = deps.account || (root.Account && typeof root.Account.boot === 'function' ? function () { return root.Account.boot(); } : null);
    // Whether updates through MeshView are on: the client config's
    // gatewayUpdates (window.MC_GATEWAY_UPDATES, roles.js). Off, no page asks.
    var updatesOn = deps.updatesOn || function () {
      return Promise.resolve(root.MeshConfigReady).then(function () { return root.MC_GATEWAY_UPDATES === true; }, function () { return false; });
    };
    if (!section || typeof pubkey !== 'string' || !KEY_RE.test(pubkey) || !T || !account) {
      view.alive = false;
      return api;
    }
    var get = deps.getJSON || getJSON;
    var post = deps.post || postJSON;
    var fmt = deps.fmt || fmtDate;
    var base = '/api/gateway/update/' + encodeURIComponent(pubkey.toUpperCase());
    var data = null, ui = null, posting = false;
    // Reads still wanted after a POST whose answer never came back: the
    // request may be queued, and its log row may come a moment later.
    var recheck = 0;
    // While those reads look for the lost request: the id of the account's
    // last request before it ('' for none); null when not looking. A newer
    // one is the lost request, followed as if its answer had come.
    var lostBefore = null;
    var pending = ID_RE.test(String(opts.requestID || '')) ? String(opts.requestID) : '';

    function alive() { return view.alive && view.section.isConnected; }
    function busy() { return posting || !!pending || lostBefore !== null; }
    function name() { return (data && data.scout && data.scout.name) || 'the Scout'; }

    refresh = T.refresher({
      read: read, alive: alive, doc: deps.doc, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout,
      wanted: function () { return !!pending || recheck > 0 || (!!data && T.isOpen(data.mine, data)); },
      onLimit: function () { note('Stopped refreshing after an hour. Reload the page to see where it stands.'); }
    });

    // One read of the Scout. Signed out, no site admin, or the gateway off
    // or closed to the account: no block, and no more reads.
    function read() {
      if (recheck > 0) recheck--;
      var q = pending ? '?request=' + encodeURIComponent(pending) : '';
      return get(base + q).then(function (res) {
        if (!alive() || refresh.stopped()) return;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          hide();
          refresh.cancel();
          return;
        }
        if (res.status !== 200 || !res.body) { lostGiveUp(); return; }
        data = res.body;
        if (lostBefore !== null) {
          var m = data.mine;
          if (m && ID_RE.test(String(m.id)) && m.id !== lostBefore) {
            lostBefore = null;
            recheck = 0;
            pending = m.id;
            if (opts.onRequest) opts.onRequest(pending);
            refresh.soon(0); // read it back by its id now, for the result line
          } else if (recheck === 0) {
            lostBefore = null;
            result('No request of yours shows up for this Scout. You can ask again.', 'info');
          }
        }
        if (pending && data.request && data.request.id === pending) {
          var st = T.requestText(data.request, data, WHERE);
          if (st.done) pending = '';
          result(st.text, st.kind);
        }
        draw();
      }, function () { lostGiveUp(); /* else the next read, while wanted */ });
    }
    // The last look for a lost request that read nothing: stop looking,
    // and say where to check, so the button is not off for good.
    function lostGiveUp() {
      if (lostBefore === null || recheck > 0 || !alive()) return;
      lostBefore = null;
      result('Could not see whether the request went through. Reload the page before asking again.', 'info');
      if (ui) settle();
    }

    function show() {
      if (view.shown) return;
      view.shown = true;
      view.section.classList.add('nsu-section');
      view.section.hidden = false;
      if (opts.scroll) view.section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function hide() {
      view.shown = false;
      view.section.hidden = true;
    }

    function build() {
      var box = view.section;
      box.textContent = '';
      ui = {};
      box.setAttribute('data-testid', 'node-scout-update');
      box.appendChild(el('h4', null, 'Update the Scout'));
      ui.help = el('p', 'help-text nsu-help');
      box.appendChild(ui.help);
      var facts = el('dl', 'nsu-facts');
      function fact(label, testid) {
        facts.appendChild(el('dt', null, label));
        var dd = el('dd');
        dd.setAttribute('data-testid', testid);
        facts.appendChild(dd);
        return dd;
      }
      ui.build = fact('Build', 'node-scout-update-build');
      ui.build.className = 'mono';
      ui.model = fact('Model', 'node-scout-update-model');
      ui.heard = fact('Last heard', 'node-scout-update-heard');
      ui.state = fact('Downlink', 'node-scout-update-state');
      box.appendChild(facts);
      var act = el('div', 'nsu-act');
      ui.btn = el('button', 'btn btn-secondary nsu-btn', 'Update');
      ui.btn.type = 'button';
      ui.btn.setAttribute('data-testid', 'node-scout-update-button');
      ui.btn.addEventListener('click', press);
      act.appendChild(ui.btn);
      ui.why = el('span', 'nsu-why');
      ui.why.setAttribute('data-testid', 'node-scout-update-why');
      act.appendChild(ui.why);
      box.appendChild(act);
      ui.result = el('p', 'ac-status nsu-result');
      ui.result.setAttribute('data-testid', 'node-scout-update-result');
      ui.result.setAttribute('role', 'status');
      ui.result.setAttribute('aria-live', 'polite');
      ui.result.hidden = true;
      box.appendChild(ui.result);
      ui.mine = el('div', 'nsu-mine');
      ui.mine.setAttribute('data-testid', 'node-scout-update-mine');
      ui.mineWhen = el('span', 'nsu-meta');
      ui.mine.appendChild(ui.mineWhen);
      ui.outcome = el('span', 'nsu-outcome');
      ui.outcome.setAttribute('data-testid', 'node-scout-update-outcome');
      ui.mine.appendChild(ui.outcome);
      ui.detail = el('span', 'nsu-meta');
      ui.detail.setAttribute('data-testid', 'node-scout-update-detail');
      ui.mine.appendChild(ui.detail);
      ui.builds = el('span', 'nsu-meta mono');
      ui.builds.setAttribute('data-testid', 'node-scout-update-builds');
      ui.mine.appendChild(ui.builds);
      ui.mine.hidden = true;
      box.appendChild(ui.mine);
      ui.note = el('p', 'text-muted nsu-note');
      ui.note.setAttribute('data-testid', 'node-scout-update-note');
      ui.note.hidden = true;
      box.appendChild(ui.note);
    }

    function result(text, kind) {
      if (!ui) build();
      setText(ui.result, text);
      ui.result.setAttribute('data-kind', kind || 'info');
      ui.result.hidden = !text;
    }
    function note(text) {
      if (!ui) return;
      setText(ui.note, text);
      ui.note.hidden = !text;
    }

    // The block shows for a Scout while updates are on; once shown it stays
    // (with the reason the button is off) until the page goes.
    function draw() {
      var d = data;
      var s = d.scout && KEY_RE.test(String(d.scout.id)) ? d.scout : null;
      if (!view.shown && !(d.enabled && s)) {
        // Nothing shown: nothing to read again either.
        hide();
        refresh.cancel();
        return;
      }
      if (!ui) build();
      setText(ui.help, 'Ask this Scout to look for a new build and install it. It is offline for about 30 s while it restarts; ' +
        'a new build counts as updated once it has run for ' + (d.confirmMinutes || 12) + ' minutes without going back. ' +
        'One started update per Scout every ' + (d.perScoutHours || 6) + ' hours, whoever asks. ' +
        'You see your own requests here; each is logged with your account.');
      if (s) {
        setText(ui.build, s.firmwareVersion || '—');
        setText(ui.model, s.model || '—');
        setText(ui.heard, T.num(s.heardAt) != null ? fmt(T.num(s.heardAt) * 1000) : '—');
        setText(ui.state, T.stateText(s));
      }
      settle();
      drawMine();
      show();
    }

    function drawMine() {
      var r = data.mine;
      if (!r || typeof r.id !== 'string') { ui.mine.hidden = true; return; }
      var o = T.outcomeText(r, data, fmt);
      setText(ui.mineWhen, 'Your last request, ' + fmt((T.num(r.createdAt) || 0) * 1000) + ':');
      setText(ui.outcome, o.text);
      ui.outcome.setAttribute('data-kind', o.kind);
      setText(ui.detail, o.detail);
      ui.detail.hidden = !o.detail;
      var builds = r.firmwareBefore || r.firmwareAfter ? (r.firmwareBefore || '—') + (r.firmwareAfter ? ' → ' + r.firmwareAfter : '') : '';
      setText(ui.builds, builds);
      ui.builds.hidden = !builds;
      if (T.isOpen(r, data)) ui.mine.setAttribute('data-open', 'yes');
      else ui.mine.removeAttribute('data-open');
      ui.mine.hidden = false;
    }

    // The button is off while updates are off, a request is on its way, or
    // the server would refuse the Scout; the reason stands beside it.
    function settle() {
      var s = data && data.scout;
      var on = !!(data && data.enabled) && !busy() && !!(s && s.askable);
      ui.btn.disabled = !on;
      if (!on) disarm();
      var why = '';
      if (!(data && data.enabled)) why = T.capital(T.reasonText((data && data.reason) || 'updates_disabled', data));
      else if (busy()) why = 'Wait for the request on its way';
      else why = T.blockText(s || { askable: false, blocked: 'observer_unavailable' }, data);
      setText(ui.why, why);
      ui.why.hidden = !why;
      ui.btn.setAttribute('aria-label', (ui.btn.getAttribute('data-confirm') === 'yes' ? 'Confirm the update of ' : 'Update ') +
        name() + (why ? ': ' + why : ''));
    }
    function disarm() {
      if (ui.btn.getAttribute('data-confirm') !== 'yes') return;
      ui.btn.removeAttribute('data-confirm');
      setText(ui.btn, 'Update');
    }

    // The first press arms the button, the second asks.
    function press() {
      if (ui.btn.disabled || busy()) return;
      if (ui.btn.getAttribute('data-confirm') !== 'yes') {
        ui.btn.setAttribute('data-confirm', 'yes');
        setText(ui.btn, 'Confirm update');
        settle();
        return;
      }
      disarm();
      ask();
    }

    function ask() {
      posting = true;
      settle();
      note('');
      result('Asking ' + name() + ' to update…', 'info');
      post(base).then(function (res) {
        posting = false;
        if (!alive() || refresh.stopped()) return;
        var b = (res && res.body) || {};
        if (res && res.status === 202 && ID_RE.test(String(b.id))) {
          pending = b.id;
          if (opts.onRequest) opts.onRequest(pending);
          var st = T.requestText(null, data, WHERE);
          result(st.text, st.kind);
          settle();
          refresh.soon(T.FIRST_MS);
          return;
        }
        if (res && res.status === 401) {
          result('You are signed out. Sign in again to ask.', 'error');
          settle();
          return;
        }
        if (!T.notQueued(res && res.status, res && res.body)) { lost(); return; }
        result(T.refusalText({ status: res && res.status, reason: b.reason || '', message: b.error }, data), 'error');
        settle();
        refresh.read();
      }, function () {
        posting = false;
        if (!alive() || refresh.stopped()) return;
        lost();
      });
    }
    // No answer, or one that may have come for a queued request (a proxy's
    // 5xx): claim nothing and read a few times to show where it stands.
    function lost() {
      lostBefore = (data && data.mine && data.mine.id) || '';
      result('The answer did not come back. The request may still have gone through; this shows where it stands in a moment.', 'info');
      settle();
      recheck = T.LOST_READS;
      refresh.soon(T.FIRST_MS);
    }

    // boot() gives null while accounts are off or the reader is signed
    // out; only a site admin's page asks the server anything, and only
    // while updates are on.
    Promise.resolve(account()).then(function (acc) {
      if (!alive() || !acc || acc.gatewaySiteAdmin !== true) return;
      return Promise.resolve(updatesOn()).then(function (on) {
        if (on === true && alive()) refresh.read();
      });
    }).then(null, function () {});
    return api;
  }

  root.NodeScoutUpdate = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
