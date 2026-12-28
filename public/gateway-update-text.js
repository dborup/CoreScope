/* === CoreScope — gateway-update-text.js (updates through MeshView) ===
 *
 * What the two pages that ask a Scout to update share: the words for every
 * reason, outcome and state, and the bounded refresh while something can
 * still change. The operator's Scout updates section
 * (gateway-update-admin.js) and a site admin's block on a Scout's node
 * page (node-scout-update.js) both say the same thing the same way.
 *
 * Every function returns plain strings; the pages put them in the DOM with
 * textContent.
 */
(function (root) {
  'use strict';

  var REFRESH_MS = 5000;
  var FIRST_MS = 1500;
  var MAX_POLLS = 720; // an hour at REFRESH_MS
  // LOST_READS: the reads after a POST whose answer never came back, FIRST_MS
  // then REFRESH_MS apart, long enough for the ingestor to log a queued
  // request; then the page stops looking.
  var LOST_READS = 3;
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

  // offText is why the operator's door is shut, "" when it is open.
  function offText(data) {
    if (!data || data.enabled) return '';
    if (data.reason === 'updates_disabled') return 'Updates through MeshView are off on this server (gateway.updates.enabled in config.json). The log still reads.';
    if (data.reason === 'not_ready') return 'The database does not have the update tables yet. Restart the ingestor, then refresh.';
    return 'The gateway is off on this server.';
  }

  // requestText is a request's state after the POST: {text, kind, done}.
  // where says where the Scout's answer shows; the operator's log by
  // default.
  function requestText(st, data, where) {
    if (!st || st.status === 'pending') return { text: 'Queued. CoreScope sends it within a few seconds…', kind: 'info', done: false };
    if (st.status === 'published') return { text: 'Sent to the Scout. Its answer shows ' + (where || 'in the log below') + '.', kind: 'success', done: true };
    if (st.status === 'refused') return { text: 'Not sent: ' + reasonText(st.reason, data) + '.', kind: 'error', done: true };
    if (st.status === 'publish_failed') return { text: 'Could not be sent' + (st.reason ? ': ' + reasonText(st.reason, data) : '') + '.', kind: 'error', done: true };
    return { text: 'CoreScope lost track of the request. Refresh to see where it stands.', kind: 'info', done: true };
  }

  // notQueued: whether a POST's answer that is no 202 with an id says
  // nothing was queued, by the packet commands' rule (MeshSession.notQueued:
  // a 4xx, or CoreScope's own 500 or 503 marked queued: false). Any other
  // answer, a proxy's 502 say, may have come for a queued request. Without
  // MeshSession only a 4xx counts.
  function notQueued(status, body) {
    var MS = root.MeshSession;
    if (MS && typeof MS.notQueued === 'function') return MS.notQueued({ status: status, body: body });
    return status >= 400 && status < 500;
  }

  // refusalText is why the POST was refused, in words.
  function refusalText(err, data) {
    if (err && err.reason) return 'Not requested: ' + reasonText(err.reason, data) + '.';
    if (err && err.status === 503) return 'CoreScope is busy. Try again in a moment.';
    return (err && err.message) || 'That did not work.';
  }

  function stateText(s) {
    if (s.state === 'on') return 'On';
    if (s.state === 'off') return 'Off (updates only)';
    return String(s.state || '');
  }

  // refresher reads again (o.read) every REFRESH_MS while o.wanted() says
  // something can still change: only while the page is visible (a hidden
  // tab waits for visibilitychange, then reads at once), at most MAX_POLLS
  // times (then o.onLimit()), never two reads at once, and never after
  // o.alive() says the section is gone or cancel() was called.
  //   o.read()      one read; a promise that settles once it is drawn
  //   o.alive()     whether the section is still shown
  //   o.wanted()    whether another read is wanted
  //   o.onLimit()   MAX_POLLS reached
  //   o.doc         document, for visibilityState (tests may fake it)
  //   o.setTimeout, o.clearTimeout   the timers (tests may fake them)
  // Returns { read, soon, cancel, stopped }: read reads now and starts the
  // count over (Refresh); soon(ms) puts the next read ms from now and
  // starts the count over (after a request is made).
  function refresher(o) {
    var doc = o.doc || root.document;
    var setT = o.setTimeout || function (f, ms) { return root.setTimeout(f, ms); };
    var clearT = o.clearTimeout || function (t) { root.clearTimeout(t); };
    // again: a read() came while one was out; it runs once that is back,
    // so two reads never overlap and the newer answer lands last.
    var timer = null, polls = 0, stopped = false, waiting = false, inflight = null, again = false;

    function cancel() {
      stopped = true;
      again = false;
      if (timer) clearT(timer);
      timer = null;
      if (waiting && doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', onVisible);
      waiting = false;
    }
    function schedule(ms) {
      if (timer || stopped || waiting || !o.wanted()) return;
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
      if (!o.alive()) { cancel(); return; }
      if (doc && doc.visibilityState && doc.visibilityState !== 'visible') {
        if (!waiting && doc.addEventListener) { waiting = true; doc.addEventListener('visibilitychange', onVisible); }
        return;
      }
      if (inflight) { schedule(REFRESH_MS); return; }
      if (++polls > MAX_POLLS) {
        if (o.onLimit) o.onLimit();
        return;
      }
      run();
    }
    function run() {
      var next = function () {
        inflight = null;
        if (stopped || !o.alive()) return;
        if (again) { again = false; return run(); }
        schedule(REFRESH_MS);
      };
      inflight = Promise.resolve(o.read()).then(next, next);
      return inflight;
    }
    // read() reads now, or right after the read that is out. For a
    // section that is gone it does nothing.
    function read() {
      if (!o.alive()) { cancel(); return Promise.resolve(); }
      polls = 0;
      stopped = false;
      if (inflight) { again = true; return inflight; }
      return run();
    }
    function soon(ms) {
      polls = 0;
      if (timer) { clearT(timer); timer = null; }
      schedule(ms);
    }
    return { read: read, soon: soon, cancel: cancel, stopped: function () { return stopped; } };
  }

  root.GatewayUpdateText = {
    reasonText: reasonText, capital: capital, num: num, hhmm: hhmm, notHeardSince: notHeardSince, isOpen: isOpen,
    outcomeText: outcomeText, blockText: blockText, offText: offText, requestText: requestText, refusalText: refusalText, notQueued: notQueued,
    stateText: stateText, refresher: refresher,
    REFRESH_MS: REFRESH_MS, FIRST_MS: FIRST_MS, MAX_POLLS: MAX_POLLS, LOST_READS: LOST_READS
  };
})(typeof window !== 'undefined' ? window : this);
