/* propagation-badge.js — "Lifted conditions now" badge (#1111 M3).
 *
 * One module for the Map and Live pages. mount(host, opts) appends a link
 * to host that shows only while GET /api/analytics/propagation/now answers
 * state "lifted": "Lifted conditions · N long links", N being the server's
 * hubEdges (Yh). It leads to the Analytics Propagation tab's last 24 hours.
 * In the normal and unknown states, and when a request fails, it is hidden.
 *
 * Requests: one per POLL_MS at most, shared by every mounted badge (Map and
 * Live answer from the same result), and none while the page is hidden; a
 * page that becomes visible again with an answer older than POLL_MS asks
 * once. A request without an answer after TIMEOUT_MS counts as failed, and
 * an answer older than two polls is not shown while the next is awaited.
 * The age is looked at every CHECK_MS, without a request: a timer stands
 * still while the computer sleeps, and the clock can be set. Nothing here
 * reacts to WebSocket traffic. The server caches the answer for 60 s, so
 * every client is answered from one computation.
 *
 * Every number comes from the response; the thresholds are the server's.
 * The text is set with textContent; the response names no node.
 *
 * A badge stops (timer, listener, element) on destroy(), which Map and Live
 * call when they are left. One whose element has left the document without
 * it stops by itself at its next check.
 *
 * Dependencies can be passed in opts for tests: document, fetch,
 * setTimeout, clearTimeout, now.
 */
(function () {
  'use strict';

  var URL = '/api/analytics/propagation/now';
  var HREF = '#/analytics?tab=propagation&pwin=24h';
  var POLL_MS = 10 * 60 * 1000;
  var TIMEOUT_MS = 30 * 1000;
  var CHECK_MS = 60 * 1000;

  // The last answer, when it was asked for, and the request in flight:
  // shared by every badge of the page.
  var shared = { resp: null, at: 0, inflight: null };

  // view is what the badge shows for a response, or null to hide it.
  function view(resp) {
    if (!resp || resp.state !== 'lifted' || resp.lifted !== true) return null;
    var n = Number(resp.hubEdges);
    if (!isFinite(n) || n < 0) return null;
    n = Math.floor(n);
    var links = n === 1 ? 'link' : 'links';
    return {
      count: n,
      text: 'Lifted conditions · ' + n + ' long ' + links,
      shortText: 'Lifted · ' + n + ' ' + links,
      label: 'Lifted conditions now: ' + n + ' long ' + links + ' in the last hour. Open Analytics, Propagation.'
    };
  }

  function depsOf(opts) {
    var g = typeof window !== 'undefined' ? window : {};
    return {
      doc: opts.document || g.document,
      fetch: opts.fetch || function (u, o) { return g.fetch(u, o); },
      setTimeout: opts.setTimeout || function (f, ms) { return g.setTimeout(f, ms); },
      clearTimeout: opts.clearTimeout || function (t) { g.clearTimeout(t); },
      now: opts.now || function () { return Date.now(); }
    };
  }

  // load asks the server once; a second badge asking meanwhile shares it.
  // A failed request, or one that never answers, hides the badge until the
  // next poll.
  function load(d) {
    if (shared.inflight) return shared.inflight;
    shared.at = d.now();
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;
    var late = new Promise(function (resolve) {
      timer = d.setTimeout(function () { resolve(null); if (abort) abort.abort(); }, TIMEOUT_MS);
    });
    var answer = Promise.resolve()
      .then(function () { return d.fetch(URL, { cache: 'no-store', signal: abort ? abort.signal : undefined }); })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .catch(function () { return null; });
    shared.inflight = Promise.race([answer, late])
      .then(function (j) { d.clearTimeout(timer); shared.resp = j; shared.inflight = null; });
    return shared.inflight;
  }

  function build(doc, variant) {
    var a = doc.createElement('a');
    a.className = 'prop-badge' + (variant ? ' prop-badge--' + variant : '');
    a.href = HREF;
    a.hidden = true;
    var dot = doc.createElement('span');
    dot.className = 'prop-badge-dot';
    dot.setAttribute('aria-hidden', 'true');
    var long = doc.createElement('span');
    long.className = 'prop-badge-text';
    var short = doc.createElement('span');
    short.className = 'prop-badge-short';
    short.setAttribute('aria-hidden', 'true');
    a.appendChild(dot);
    a.appendChild(long);
    a.appendChild(short);
    return a;
  }

  function apply(el, v) {
    if (!v) {
      el.hidden = true;
      return;
    }
    el.children[1].textContent = v.text;
    el.children[2].textContent = v.shortText;
    el.setAttribute('aria-label', v.label);
    el.title = v.label;
    el.hidden = false;
  }

  // mount appends a badge to host. opts.variant ('map' or 'live') places
  // it (style.css, live.css). Returns { el, destroy }.
  function mount(host, opts) {
    opts = opts || {};
    var d = depsOf(opts);
    var el = build(d.doc, opts.variant);
    host.appendChild(el);
    var timer = null, stopped = false;

    function stop() {
      if (stopped) return;
      stopped = true;
      d.clearTimeout(timer);
      timer = null;
      d.doc.removeEventListener('visibilitychange', onVisibility);
      if (el.parentNode) el.parentNode.removeChild(el);
    }
    function alive() {
      if (stopped) return false;
      if (el.isConnected === false) { stop(); return false; }
      return true;
    }
    function arm() {
      d.clearTimeout(timer);
      timer = null;
      if (!alive() || d.doc.hidden) return;
      timer = d.setTimeout(tick, Math.min(CHECK_MS, Math.max(0, shared.at + POLL_MS - d.now())));
    }
    function tick() {
      timer = null;
      if (!alive() || d.doc.hidden) return;
      // Below zero: the clock was set back, so the answer's age is unknown.
      var age = d.now() - shared.at;
      if (shared.at && age >= 0 && age < POLL_MS && !shared.inflight) {
        apply(el, view(shared.resp));
        arm();
        return;
      }
      if (age < 0 || age >= 2 * POLL_MS) el.hidden = true;
      load(d).then(function () {
        if (!alive()) return;
        apply(el, view(shared.resp));
        arm();
      });
    }
    function onVisibility() {
      if (!alive()) return;
      if (d.doc.hidden) {
        d.clearTimeout(timer);
        timer = null;
      } else {
        tick();
      }
    }

    d.doc.addEventListener('visibilitychange', onVisibility);
    tick();
    return { el: el, destroy: stop };
  }

  // _reset forgets the shared answer (tests).
  function _reset() { shared = { resp: null, at: 0, inflight: null }; }

  window.PropagationBadge = { mount: mount, view: view, URL: URL, HREF: HREF, POLL_MS: POLL_MS, TIMEOUT_MS: TIMEOUT_MS, _reset: _reset };
})();
