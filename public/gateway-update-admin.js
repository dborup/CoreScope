/* === CoreScope — gateway-update-admin.js (updates through MeshView) ===
 *
 * The Scout updates section of Tools → Node Owners, for the site's
 * operator: #/tools/node-owners?view=updates[&request=<id>]
 * (account-owners-admin.js shows it and lends it its admin-key session).
 * It lists the Scouts with a fresh downlink status, each with an Update
 * button, off with the reason when the server would refuse; the result of
 * the request made here; and the update log, newest first, with what came
 * of each update. While a request waits or an update is under way it
 * refreshes the one list every 5 s, only while the tab is visible, and
 * stops when the section goes or after an hour.
 *
 * Server contract (cmd/server/gateway_update.go), all with X-API-Key:
 *   GET  /api/admin/gateway/update[?request=<id>]
 *        → {ready, enabled, reason?, now, perScoutHours, confirmMinutes,
 *           noNewVersionMinutes, scouts: [{id, name, iata?, source, state,
 *           update, model, firmwareVersion, at, heardAt, askable, blocked?,
 *           nextAt?}], log: [{id, createdAt, askedBy, accountId?, observer,
 *           name, source, status, reason?, publishedAt, resultAt, startedAt,
 *           outcome?, outcomeAt, firmwareBefore?, firmwareAfter?, heardAt}],
 *           request?: {id, status: pending | published | publish_failed |
 *           refused | unknown, reason?}}  (times in Unix seconds or null)
 *   POST /api/admin/gateway/update/{observer} → 202 {id}
 *        403 gateway_disabled | updates_disabled · 503 not_ready ·
 *        409 observer_unavailable | observer_no_update | update_in_progress ·
 *        429 update_limit · 503 with Retry-After (busy)
 *
 * Every server string reaches the page through textContent or a non-URL
 * attribute; an href is built only from a checked key.
 */
(function (root) {
  'use strict';

  var KEY_RE = /^[0-9A-Fa-f]{64}$/;
  var ID_RE = /^[0-9a-f]{32}$/;
  var REFRESH_MS = 5000;
  var FIRST_MS = 1500;
  var MAX_POLLS = 720; // an hour at REFRESH_MS
  var ANSWER_S = 150; // the server's two minutes for the Scout's answer, and a margin
  var SETTLE_S = 120; // the ingestor settles a window's end on its next round

  // Reasons, in words: CoreScope's (server and ingestor) and the Scout's
  // (contract §5, §6). An unknown one is shown as given.
  var REASONS = {
    gateway_disabled: 'the gateway is off on this server',
    updates_disabled: 'updates through MeshView are off on this server',
    not_ready: 'the database does not have the update tables yet; restart the ingestor',
    observer_unavailable: 'the Scout has no fresh status through a gateway source',
    observer_no_update: 'the Scout’s status does not offer updates',
    update_in_progress: 'an update of this Scout is under way',
    update_limit: 'the Scout already started an update within the limit',
    not_site_admin: 'the account is no site admin',
    expired: 'it was too old when it arrived',
    disabled: 'updates through MeshView are off on the Scout',
    no_time: 'the Scout’s clock is not set',
    exp_too_far: 'its time limit was too far ahead',
    duplicate: 'the Scout already had this request',
    busy: 'an update already waits or runs on the Scout',
    up_to_date: 'the Scout is up to date',
    needs_cable: 'the new build needs a cable (another partition layout)',
    check_failed: 'the Scout could not find out whether there is a new build',
    update_failed: 'the update failed and the Scout kept running the old build',
    version: 'the Scout does not know this message version',
    bad_json: 'the Scout could not read the request'
  };

  function reasonText(reason, data) {
    if (reason === 'update_limit' && data && data.perScoutHours) {
      return 'the Scout already started an update in the last ' + data.perScoutHours + ' h';
    }
    return REASONS[reason] || String(reason || 'no reason given');
  }
  function capital(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function num(v) { return v == null || v === '' || !isFinite(Number(v)) ? null : Number(v); }

  // hhmm is a Unix time as the local HH:MM.
  function hhmm(sec) {
    var d = new Date(Number(sec) * 1000);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // notHeardSince: the Scout was not heard after the update started.
  function notHeardSince(r) {
    var started = num(r && r.startedAt);
    if (started == null) return false;
    var heard = num(r.heardAt);
    return heard == null || heard < started;
  }

  // isOpen: a log row that can still change on its own: a request waiting
  // for the Scout's answer, an update under way, or one not yet confirmed.
  function isOpen(r, data) {
    if (!r) return false;
    var now = num(data && data.now) || 0;
    var published = num(r.publishedAt), started = num(r.startedAt), at = num(r.outcomeAt);
    if (r.status === 'published' && num(r.resultAt) == null) return published != null && now - published < ANSWER_S;
    if (r.status !== 'started' || started == null) return false;
    if (!r.outcome) return now < started + (num(data && data.noNewVersionMinutes) || 30) * 60 + SETTLE_S;
    if (r.outcome === 'unconfirmed') return at != null && now < at + (num(data && data.confirmMinutes) || 12) * 60 + SETTLE_S;
    return false;
  }

  // outcomeText is what came of one log row: {text, detail, kind}.
  // fmt(ms) → a local date.
  function outcomeText(r, data, fmt) {
    r = r || {};
    var reason = r.reason ? reasonText(r.reason, data) : '';
    switch (r.outcome) {
      case 'unconfirmed': {
        var until = (num(r.outcomeAt) || 0) + (num(data && data.confirmMinutes) || 12) * 60;
        return { text: 'Updated, not confirmed (until ' + hhmm(until) + ')', detail: '', kind: 'info' };
      }
      case 'updated': return { text: 'Updated', detail: '', kind: 'success' };
      case 'rolled_back': return { text: 'Back on the old build', detail: '', kind: 'warn' };
      case 'not_updated': return { text: 'The update did not succeed; the Scout runs the old build', detail: '', kind: 'warn' };
      case 'no_new_version': {
        var heard = num(r.heardAt);
        var detail = 'Last heard ' + (heard != null ? fmt(heard * 1000) : 'never');
        if (notHeardSince(r)) detail += ' · not heard since the update';
        return { text: 'No new version seen', detail: detail, kind: 'warn' };
      }
      case 'failed':
      case 'dropped':
        return { text: capital(reason || r.outcome), detail: '', kind: 'error' };
    }
    if (r.outcome) return { text: String(r.outcome), detail: reason, kind: 'info' };
    switch (r.status) {
      case 'refused': return { text: 'Refused: ' + reason, detail: '', kind: 'error' };
      case 'publish_failed': return { text: 'Could not be sent' + (reason ? ': ' + reason : ''), detail: '', kind: 'error' };
      case 'published':
        return isOpen(r, data) ? { text: 'Sent, waiting for the Scout’s answer', detail: '', kind: 'info' }
          : { text: 'No answer from the Scout', detail: '', kind: 'warn' };
      case 'started':
        if (num(r.startedAt) == null) return { text: 'The Scout started an update no request asked for', detail: '', kind: 'info' };
        return { text: 'Updating since ' + hhmm(r.startedAt), detail: 'Waiting for its status with the new build', kind: 'info' };
      case 'dropped':
      case 'failed':
        return { text: 'Not started: ' + (reason || r.status), detail: '', kind: 'error' };
    }
    return { text: String(r.status || ''), detail: reason, kind: 'info' };
  }

  // blockText is why a Scout cannot be asked now, "" when it can.
  function blockText(s, data) {
    if (!s || s.askable) return '';
    if (s.blocked === 'update_limit' && num(s.nextAt) != null) return 'Can be asked again at ' + hhmm(s.nextAt);
    return capital(reasonText(s.blocked || 'observer_unavailable', data));
  }

  // offText is why the door is shut, "" when it is open.
  function offText(data) {
    if (!data || data.enabled) return '';
    if (data.reason === 'updates_disabled') return 'Updates through MeshView are off on this server (gateway.updates.enabled in config.json). The log still reads.';
    if (data.reason === 'not_ready') return 'The database does not have the update tables yet. Restart the ingestor, then refresh.';
    return 'The gateway is off on this server.';
  }

  // requestText is a request's state after the POST: {text, kind, done}.
  function requestText(st, data) {
    if (!st || st.status === 'pending') return { text: 'Queued. CoreScope sends it within a few seconds…', kind: 'info', done: false };
    if (st.status === 'published') return { text: 'Sent to the Scout. Its answer shows in the log below.', kind: 'success', done: true };
    if (st.status === 'refused') return { text: 'Not sent: ' + reasonText(st.reason, data) + '.', kind: 'error', done: true };
    if (st.status === 'publish_failed') return { text: 'Could not be sent' + (st.reason ? ': ' + reasonText(st.reason, data) : '') + '.', kind: 'error', done: true };
    return { text: 'CoreScope lost track of the request. Refresh to see where it stands.', kind: 'info', done: true };
  }

  // refusalText is why the POST was refused, in words.
  function refusalText(err, data) {
    if (err && err.reason) return 'Not requested: ' + reasonText(err.reason, data) + '.';
    if (err && err.status === 503) return 'CoreScope is busy. Try again in a moment.';
    return (err && err.message) || 'That did not work.';
  }

  function askedByText(r) {
    switch (r.askedBy) {
      case 'operator': return 'Operator (API key)';
      case 'site_admin': return 'Site admin ' + String(r.accountId || '');
      case 'account': return 'Account ' + String(r.accountId || '');
      case 'nobody': return 'No request';
    }
    return String(r.askedBy || '');
  }

  function stateText(s) {
    if (s.state === 'on') return 'On';
    if (s.state === 'off') return 'Off (updates only)';
    return String(s.state || '');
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
  function cell(tr, label, cls) {
    var td = el('td', cls || null);
    td.setAttribute('data-label', label);
    tr.appendChild(td);
    return td;
  }
  function scoutLink(id, name) {
    var key = KEY_RE.test(String(id || '')) ? String(id).toUpperCase() : '';
    var a = el(key ? 'a' : 'span', 'gw-upd-name');
    if (key) a.setAttribute('href', '#/observers/' + key);
    a.textContent = name || key.slice(0, 12) || '(unknown Scout)';
    return a;
  }
  function table(cls, testid, heads) {
    var t = el('table', 'gw-upd-table ' + cls);
    t.setAttribute('data-testid', testid);
    var thead = el('thead');
    var hr = el('tr');
    heads.forEach(function (h) { var th = el('th', null, h); th.setAttribute('scope', 'col'); hr.appendChild(th); });
    thead.appendChild(hr);
    t.appendChild(thead);
    var tbody = el('tbody');
    t.appendChild(tbody);
    return { table: t, body: tbody, rows: {} };
  }

  // sync puts one row per item into t.body in the items' order, keeping
  // each row's element across refreshes (make builds it, update fills it).
  function sync(t, items, make, update) {
    var keep = {};
    items.forEach(function (item, i) {
      var rec = t.rows[item.id];
      if (!rec) { rec = make(item); t.rows[item.id] = rec; }
      keep[item.id] = true;
      update(rec, item);
      if (t.body.children[i] !== rec.tr) t.body.insertBefore(rec.tr, t.body.children[i] || null);
    });
    Object.keys(t.rows).forEach(function (id) {
      if (keep[id]) return;
      var tr = t.rows[id].tr;
      if (tr.parentNode) tr.parentNode.removeChild(tr);
      delete t.rows[id];
    });
  }

  // Draws the section into box and loads it.
  //   deps.session          the page's MCAdminKey session
  //   deps.isAlive()        whether box is still the section shown
  //   deps.onAuthError(err) the key was not accepted (401, or 403 with no reason)
  //   deps.setStatus(text, kind)  the page's status line
  //   deps.fmt(ms)          a local date
  //   deps.requestID        a request to read back (from the hash), or ""
  //   deps.onRequest(id)    a request was made (the page puts it in the hash)
  //   deps.doc              document, for visibilityState (tests may fake it)
  //   deps.setTimeout, deps.clearTimeout   the timers (tests may fake them)
  // Returns { load, cancel }: load reads the list again (Refresh).
  function render(box, deps) {
    var doc = deps.doc || root.document;
    var setT = deps.setTimeout || function (f, ms) { return root.setTimeout(f, ms); };
    var clearT = deps.clearTimeout || function (t) { root.clearTimeout(t); };
    var data = null;
    var pending = ID_RE.test(String(deps.requestID || '')) ? deps.requestID : '';
    var lastID = pending;
    var posting = false;
    var timer = null, polls = 0, stopped = false, waiting = false, inflight = false;
    var ui = null;

    function busy() { return posting || !!pending; }
    function wanted() {
      if (pending) return true;
      return !!data && (data.log || []).some(function (r) { return isOpen(r, data); });
    }

    function cancel() {
      stopped = true;
      if (timer) clearT(timer);
      timer = null;
      if (waiting && doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', onVisible);
      waiting = false;
    }
    function schedule(ms) {
      if (timer || stopped || waiting || !wanted()) return;
      timer = setT(tick, ms);
    }
    function onVisible() {
      if (doc.visibilityState !== 'visible') return;
      doc.removeEventListener('visibilitychange', onVisible);
      waiting = false;
      tick();
    }
    function tick() {
      timer = null;
      if (stopped) return;
      if (!deps.isAlive()) { cancel(); return; }
      if (doc && doc.visibilityState && doc.visibilityState !== 'visible') {
        if (!waiting && doc.addEventListener) { waiting = true; doc.addEventListener('visibilitychange', onVisible); }
        return;
      }
      if (inflight) { schedule(REFRESH_MS); return; }
      if (++polls > MAX_POLLS) {
        deps.setStatus('Stopped refreshing after an hour. Press Refresh to see where it stands.', 'info');
        return;
      }
      fetch();
    }

    function failed(err) {
      if (!deps.isAlive()) return;
      box.setAttribute('aria-busy', 'false');
      if (err && (err.status === 401 || err.status === 403) && !err.reason) { cancel(); deps.onAuthError(err); return; }
      deps.setStatus((err && err.message) || 'Something went wrong.', 'error');
    }

    function fetch() {
      inflight = true;
      box.setAttribute('aria-busy', 'true');
      var q = pending ? '?request=' + encodeURIComponent(pending) : '';
      return deps.session.request('GET', '/admin/gateway/update' + q, { admin: true }).then(function (d) {
        inflight = false;
        if (!deps.isAlive() || stopped) return;
        data = d || {};
        if (pending && data.request && data.request.id === pending) {
          var st = requestText(data.request, data);
          if (st.done) pending = '';
          result(st.text, st.kind);
        }
        draw();
        schedule(REFRESH_MS);
      }, function (err) {
        inflight = false;
        failed(err);
        if (!stopped) schedule(REFRESH_MS);
      });
    }

    function load() {
      polls = 0;
      stopped = false;
      return fetch();
    }

    function result(text, kind) {
      if (!ui) build();
      setText(ui.result, text);
      ui.result.setAttribute('data-kind', kind || 'info');
      ui.result.hidden = !text;
    }

    function build() {
      box.textContent = '';
      ui = {};
      box.appendChild(el('h3', 'owners-summary-heading', 'Scout updates'));
      ui.help = el('p', 'help-text');
      box.appendChild(ui.help);
      ui.off = el('p', 'text-muted');
      ui.off.setAttribute('data-testid', 'gw-update-off');
      box.appendChild(ui.off);
      ui.result = el('p', 'ac-status gw-upd-result');
      ui.result.setAttribute('data-testid', 'gw-update-result');
      ui.result.setAttribute('role', 'status');
      ui.result.setAttribute('aria-live', 'polite');
      ui.result.hidden = true;
      box.appendChild(ui.result);
      ui.scouts = table('gw-upd-scouts', 'gw-update-scouts', ['Scout', 'Model', 'Build', 'Last heard', 'Downlink', 'Update']);
      box.appendChild(ui.scouts.table);
      ui.noScouts = el('p', 'ac-empty', 'No Scout has sent a downlink status lately.');
      ui.noScouts.setAttribute('data-testid', 'gw-update-no-scouts');
      box.appendChild(ui.noScouts);
      box.appendChild(el('h3', 'owners-summary-heading', 'Update log'));
      ui.log = table('gw-upd-log', 'gw-update-log', ['Asked', 'Scout', 'By', 'What happened', 'Build']);
      box.appendChild(ui.log.table);
      ui.noLog = el('p', 'ac-empty', 'No update has been asked for yet.');
      ui.noLog.setAttribute('data-testid', 'gw-update-no-log');
      box.appendChild(ui.noLog);
      // Nothing shows until the first answer.
      [ui.off, ui.scouts.table, ui.noScouts, ui.log.table, ui.noLog].forEach(function (e) { e.hidden = true; });
    }

    function draw() {
      if (!ui) build();
      box.setAttribute('aria-busy', 'false');
      var d = data;
      setText(ui.help, 'Ask a Scout to look for a new build and install it. It is offline for about 30 s while it restarts; ' +
        'a new build counts as updated once it has run for ' + (d.confirmMinutes || 12) + ' minutes without going back. ' +
        'One started update per Scout every ' + (d.perScoutHours || 6) + ' hours.');
      var off = offText(d);
      setText(ui.off, off);
      ui.off.hidden = !off;
      var scouts = (Array.isArray(d.scouts) ? d.scouts : []).filter(function (s) { return s && KEY_RE.test(String(s.id)); });
      sync(ui.scouts, scouts, scoutRow, fillScout);
      ui.scouts.table.hidden = !scouts.length;
      ui.noScouts.hidden = !!scouts.length || !d.ready;
      var rows = (Array.isArray(d.log) ? d.log : []).filter(function (r) { return r && typeof r.id === 'string'; });
      sync(ui.log, rows, logRow, fillLog);
      ui.log.table.hidden = !rows.length;
      ui.noLog.hidden = !!rows.length || !d.ready;
    }

    function scoutRow(s) {
      var tr = el('tr');
      tr.setAttribute('data-testid', 'gw-update-scout');
      tr.setAttribute('data-id', String(s.id).toUpperCase());
      var rec = { tr: tr, id: s.id };
      var who = cell(tr, 'Scout', 'gw-upd-who');
      rec.name = scoutLink(s.id, s.name);
      who.appendChild(rec.name);
      rec.via = el('span', 'gw-upd-meta');
      who.appendChild(rec.via);
      rec.model = cell(tr, 'Model');
      rec.build = cell(tr, 'Build').appendChild(el('span', 'mono'));
      rec.heard = cell(tr, 'Last heard');
      rec.state = cell(tr, 'Downlink');
      var act = cell(tr, 'Update', 'gw-upd-act');
      rec.btn = el('button', 'btn btn-secondary gw-upd-btn', 'Update');
      rec.btn.type = 'button';
      rec.btn.setAttribute('data-testid', 'gw-update-button');
      act.appendChild(rec.btn);
      rec.why = el('span', 'gw-upd-why');
      rec.why.setAttribute('data-testid', 'gw-update-why');
      act.appendChild(rec.why);
      rec.btn.addEventListener('click', function () { press(rec); });
      return rec;
    }

    function fillScout(rec, s) {
      rec.scout = s;
      setText(rec.name, s.name || String(s.id).slice(0, 12));
      setText(rec.via, 'via ' + String(s.source || '') + (s.iata ? ' · ' + s.iata : ''));
      setText(rec.model, s.model || '—');
      setText(rec.build, s.firmwareVersion || '—');
      setText(rec.heard, num(s.heardAt) != null ? deps.fmt(num(s.heardAt) * 1000) : '—');
      setText(rec.state, stateText(s));
      settle(rec);
    }

    // The button is off while the door is shut, a request is on its way,
    // or the server would refuse this Scout; the reason stands beside it.
    function settle(rec) {
      var s = rec.scout || {};
      var on = !!(data && data.enabled) && !busy() && !!s.askable;
      rec.btn.disabled = !on;
      if (!on) disarm(rec);
      var why = '';
      if (data && data.enabled) why = busy() ? 'Wait for the request on its way' : blockText(s, data);
      setText(rec.why, why);
      rec.why.hidden = !why;
      rec.btn.setAttribute('aria-label', (rec.btn.getAttribute('data-confirm') === 'yes' ? 'Confirm the update of ' : 'Update ') +
        (s.name || 'the Scout') + (why ? ': ' + why : ''));
    }
    function disarm(rec) {
      if (rec.btn.getAttribute('data-confirm') !== 'yes') return;
      rec.btn.removeAttribute('data-confirm');
      setText(rec.btn, 'Update');
    }
    function settleAll() {
      Object.keys(ui.scouts.rows).forEach(function (id) { settle(ui.scouts.rows[id]); });
    }

    // The first press arms the button, the second asks.
    function press(rec) {
      if (rec.btn.disabled || busy()) return;
      if (rec.btn.getAttribute('data-confirm') !== 'yes') {
        Object.keys(ui.scouts.rows).forEach(function (id) { disarm(ui.scouts.rows[id]); });
        rec.btn.setAttribute('data-confirm', 'yes');
        setText(rec.btn, 'Confirm update');
        settle(rec);
        return;
      }
      disarm(rec);
      ask(rec);
    }

    function ask(rec) {
      var s = rec.scout;
      posting = true;
      settleAll();
      deps.setStatus('', 'info');
      result('Asking ' + (s.name || 'the Scout') + ' to update…', 'info');
      deps.session.request('POST', '/admin/gateway/update/' + encodeURIComponent(String(s.id).toUpperCase()), { admin: true }).then(function (res) {
        posting = false;
        if (!deps.isAlive() || stopped) return;
        if (!res || !ID_RE.test(String(res.id))) { settleAll(); load(); return; }
        pending = lastID = res.id;
        if (deps.onRequest) deps.onRequest(res.id);
        var st = requestText(null, data);
        result(st.text, st.kind);
        settleAll();
        polls = 0;
        if (timer) { clearT(timer); timer = null; }
        schedule(FIRST_MS);
      }, function (err) {
        posting = false;
        if (!deps.isAlive() || stopped) return;
        if (err && (err.status === 401 || err.status === 403) && !err.reason) { cancel(); deps.onAuthError(err); return; }
        result(refusalText(err, data), 'error');
        settleAll();
        load();
      });
    }

    function logRow(r) {
      var tr = el('tr');
      tr.setAttribute('data-testid', 'gw-update-log-row');
      tr.setAttribute('data-id', r.id);
      var rec = { tr: tr };
      rec.when = cell(tr, 'Asked');
      var who = cell(tr, 'Scout', 'gw-upd-who');
      rec.name = scoutLink(r.observer, r.name);
      who.appendChild(rec.name);
      rec.by = cell(tr, 'By');
      var what = cell(tr, 'What happened', 'gw-upd-what');
      rec.what = el('span', 'gw-upd-outcome');
      rec.what.setAttribute('data-testid', 'gw-update-outcome');
      what.appendChild(rec.what);
      rec.detail = el('span', 'gw-upd-meta');
      rec.detail.setAttribute('data-testid', 'gw-update-detail');
      what.appendChild(rec.detail);
      rec.build = cell(tr, 'Build').appendChild(el('span', 'mono'));
      return rec;
    }

    function fillLog(rec, r) {
      setText(rec.when, deps.fmt((num(r.createdAt) || 0) * 1000));
      setText(rec.name, r.name || String(r.observer || '').slice(0, 12) || '(unknown Scout)');
      setText(rec.by, askedByText(r));
      var o = outcomeText(r, data, deps.fmt);
      setText(rec.what, o.text);
      rec.what.setAttribute('data-kind', o.kind);
      setText(rec.detail, o.detail);
      rec.detail.hidden = !o.detail;
      setText(rec.build, (r.firmwareBefore || '—') + (r.firmwareAfter ? ' → ' + r.firmwareAfter : ''));
      if (r.id === lastID) rec.tr.setAttribute('data-mine', 'yes');
      else rec.tr.removeAttribute('data-mine');
      if (isOpen(r, data)) rec.tr.setAttribute('data-open', 'yes');
      else rec.tr.removeAttribute('data-open');
    }

    if (pending) result(requestText(null, null).text, 'info');
    fetch();
    return { load: load, cancel: cancel };
  }

  root.GatewayUpdateAdmin = {
    render: render, outcomeText: outcomeText, blockText: blockText, offText: offText, requestText: requestText,
    refusalText: refusalText, isOpen: isOpen, notHeardSince: notHeardSince, hhmm: hhmm,
    REFRESH_MS: REFRESH_MS, FIRST_MS: FIRST_MS, MAX_POLLS: MAX_POLLS
  };
})(typeof window !== 'undefined' ? window : this);
