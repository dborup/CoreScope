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
 * The words and the bounded refresh are gateway-update-text.js's, shared
 * with a site admin's block on a Scout's node page.
 *
 * Every server string reaches the page through textContent or a non-URL
 * attribute; an href is built only from a checked key.
 */
(function (root) {
  'use strict';

  var T = root.GatewayUpdateText;
  var KEY_RE = /^[0-9A-Fa-f]{64}$/;
  var ID_RE = /^[0-9a-f]{32}$/;
  var num = T.num, isOpen = T.isOpen, outcomeText = T.outcomeText, blockText = T.blockText, offText = T.offText,
    requestText = T.requestText, refusalText = T.refusalText, stateText = T.stateText;

  function askedByText(r) {
    switch (r.askedBy) {
      case 'operator': return 'Operator (API key)';
      case 'site_admin': return 'Site admin ' + String(r.accountId || '');
      case 'account': return 'Account ' + String(r.accountId || '');
      case 'nobody': return 'No request';
    }
    return String(r.askedBy || '');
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
    var data = null;
    var pending = ID_RE.test(String(deps.requestID || '')) ? deps.requestID : '';
    var lastID = pending;
    var posting = false;
    var ui = null;
    // After a POST whose answer never came back: the reads still wanted
    // (T.LOST_READS), and the Scout with the log's ids before it, to find
    // the request by; null when not looking.
    var recheck = 0, lost = null;

    function busy() { return posting || !!pending || !!lost; }
    var refresh = T.refresher({
      read: fetch, alive: deps.isAlive, doc: deps.doc, setTimeout: deps.setTimeout, clearTimeout: deps.clearTimeout,
      wanted: function () {
        if (pending || recheck > 0) return true;
        return !!data && (data.log || []).some(function (r) { return isOpen(r, data); });
      },
      onLimit: function () { deps.setStatus('Stopped refreshing after an hour. Press Refresh to see where it stands.', 'info'); }
    });
    var cancel = refresh.cancel;

    function failed(err) {
      if (!deps.isAlive()) return;
      box.setAttribute('aria-busy', 'false');
      if (lost && recheck === 0) {
        // The last look read nothing: stop looking, so the buttons come back.
        lost = null;
        result('Could not see whether the request went through. Press Refresh before asking again.', 'info');
        if (ui) settleAll();
      }
      if (err && (err.status === 401 || err.status === 403) && !err.reason) { cancel(); deps.onAuthError(err); return; }
      deps.setStatus((err && err.message) || 'Something went wrong.', 'error');
    }

    // One read of the list; the refresher reads again while it is wanted.
    function fetch() {
      box.setAttribute('aria-busy', 'true');
      if (recheck > 0) recheck--;
      var q = pending ? '?request=' + encodeURIComponent(pending) : '';
      return deps.session.request('GET', '/admin/gateway/update' + q, { admin: true }).then(function (d) {
        if (!deps.isAlive() || refresh.stopped()) return;
        data = d || {};
        if (lost) findLost();
        if (pending && data.request && data.request.id === pending) {
          var st = requestText(data.request, data);
          if (st.done) pending = '';
          result(st.text, st.kind);
        }
        draw();
      }, failed);
    }

    // findLost looks in the log for the lost request: a row of its Scout
    // the log did not have before. Found, it is followed as if its answer
    // had come; not found by the last look, the page says so.
    function findLost() {
      var found = (data.log || []).filter(function (r) {
        return ID_RE.test(String(r.id)) && String(r.observer || '').toUpperCase() === lost.scout && !lost.before[r.id];
      })[0];
      if (found) {
        lost = null;
        recheck = 0;
        pending = lastID = found.id;
        if (deps.onRequest) deps.onRequest(found.id);
        refresh.soon(0); // read it back by its id now, for the result line
      } else if (recheck === 0) {
        lost = null;
        result('No new request for this Scout shows in the log. You can ask again.', 'info');
      }
    }

    function load() { return refresh.read(); }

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
        if (!deps.isAlive() || refresh.stopped()) return;
        if (!res || !ID_RE.test(String(res.id))) { settleAll(); load(); return; }
        pending = lastID = res.id;
        if (deps.onRequest) deps.onRequest(res.id);
        var st = requestText(null, data);
        result(st.text, st.kind);
        settleAll();
        refresh.soon(T.FIRST_MS);
      }, function (err) {
        posting = false;
        if (!deps.isAlive() || refresh.stopped()) return;
        if (err && (err.status === 401 || err.status === 403) && !err.reason) { cancel(); deps.onAuthError(err); return; }
        if (!err || !err.status || !T.notQueued(err.status, err.body)) {
          // No answer, or one that may have come for a queued request (a
          // proxy's 5xx): claim nothing and look in the log a few times.
          lost = { scout: String(s.id).toUpperCase(), before: {} };
          ((data && data.log) || []).forEach(function (r) { lost.before[r.id] = true; });
          recheck = T.LOST_READS;
          result('The answer did not come back. The request may still have gone through; the log below shows it in a moment.', 'info');
          settleAll();
          refresh.soon(T.FIRST_MS);
          return;
        }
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
    refresh.read();
    return { load: load, cancel: cancel };
  }

  // The words are gateway-update-text.js's, named here too for the page's
  // tests.
  root.GatewayUpdateAdmin = {
    render: render, outcomeText: outcomeText, blockText: blockText, offText: offText, requestText: requestText,
    refusalText: refusalText, isOpen: isOpen, notHeardSince: T.notHeardSince, hhmm: T.hhmm,
    REFRESH_MS: T.REFRESH_MS, FIRST_MS: T.FIRST_MS, MAX_POLLS: T.MAX_POLLS
  };
})(typeof window !== 'undefined' ? window : this);
