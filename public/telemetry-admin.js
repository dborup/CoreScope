/* === CoreScope — telemetry-admin.js (gateway background telemetry) ===
 *
 * The Telemetry section of Tools → Node Owners, for the site's admin:
 * #/tools/node-owners?view=telemetry (account-owners-admin.js shows it and
 * lends it its admin-key session). It lists the repeaters MeshView collects
 * readings from, and those whose graphs were hidden before. "Hide the
 * graphs" takes a repeater's public Telemetry section off its node page; its
 * verified owners still see their readings. Hiding needs
 * gateway.telemetry.adminCanHide in config.json; showing again does not, so
 * switching the option off never locks a hide in. The ingestor applies each
 * change within a few seconds.
 *
 * Server contract (cmd/server/gateway_telemetry.go), all with X-API-Key:
 *   GET  /api/admin/gateway/telemetry[?request=<id>]
 *        → {canHide, nodes: [{pubkey, name, enabled, lastOkAt, hidden}], request?}
 *        (lastOkAt in Unix seconds or null; request: {id, status: pending |
 *        applied | refused | unknown, reason}); 404 while telemetry is off
 *   POST /api/admin/gateway/telemetry/{pubkey}/visibility {hidden} → 202 {id}
 *        403 {reason: hiding_off} · 503 with Retry-After
 *
 * Every server string reaches the page through textContent.
 */
(function (root) {
  'use strict';

  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var REASONS = {
    hiding_off: 'hiding graphs is off on this server',
    expired: 'CoreScope did not get to it in time',
    bad_request: 'CoreScope could not read the request',
  };

  // How a repeater's collection stands. fmt(ms) → a local date.
  function stateText(n, fmt) {
    if (!n || !n.enabled) return 'Not collected now';
    return 'Collected' + (n.lastOkAt ? ' · last reading ' + fmt(Number(n.lastOkAt) * 1000) : ' · no reading yet');
  }

  // A finished change, in words, and its kind for the status line.
  function doneText(hide, st) {
    if (st && st.status === 'applied') return { text: hide ? 'Hidden: the public no longer sees its graphs.' : 'Shown again.', kind: 'success' };
    if (st && st.status === 'refused') return { text: 'Not applied: ' + (REASONS[st.reason] || st.reason || 'refused') + '.', kind: 'error' };
    return { text: 'CoreScope lost track of it. Refresh to see where it stands.', kind: 'info' };
  }

  // Why the server refused a change, in words.
  function refusalText(err) {
    if (err && REASONS[err.reason]) return 'Not applied: ' + REASONS[err.reason] + '.';
    if (err && err.status === 503) return 'CoreScope is busy. Try again in a moment.';
    return (err && err.message) || 'That did not work.';
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Draws the section into box and loads it.
  //   deps.session          the page's MCAdminKey session
  //   deps.isAlive()        whether box is still the section shown
  //   deps.onAuthError(err) the key was not accepted (401 or 403 with no reason)
  //   deps.setStatus(text, kind)  the page's status line
  //   deps.nodeLink(pubkey, name) → the node's link element
  //   deps.fmt(ms)          a local date
  //   deps.createPoller(opts)  AntennaClaims.createStatusPoller
  //   deps.pollSettings     its settings
  // Returns { load, cancel }.
  function render(box, deps) {
    var poller = null;
    var busy = false;
    var canHide = false;

    function cancel() {
      if (poller) poller.cancel();
      poller = null;
    }

    function failed(err) {
      if (!deps.isAlive()) return;
      box.setAttribute('aria-busy', 'false');
      if (err && err.status === 404) {
        box.textContent = '';
        var off = el('p', 'text-muted', 'Background telemetry is off on this server.');
        off.setAttribute('data-testid', 'telemetry-admin-off');
        box.appendChild(off);
        return;
      }
      if (err && (err.status === 401 || err.status === 403) && !err.reason) { deps.onAuthError(err); return; }
      deps.setStatus((err && err.message) || 'Something went wrong.', 'error');
    }

    function draw(data) {
      box.textContent = '';
      box.setAttribute('aria-busy', 'false');
      canHide = !!(data && data.canHide);
      box.appendChild(el('h3', 'owners-summary-heading', 'Background telemetry'));
      box.appendChild(el('p', 'help-text', 'MeshView asks these repeaters for their sensors at their owners’ request, and shows the readings ' +
        'on their node pages for everyone. Hiding the graphs takes a repeater’s Telemetry section off its page; its verified owners still see it.'));
      if (!canHide) {
        var off = el('p', 'text-muted', 'Hiding is off on this server (gateway.telemetry.adminCanHide in config.json). Graphs hidden earlier can still be shown again.');
        off.setAttribute('data-testid', 'telemetry-admin-hiding-off');
        box.appendChild(off);
      }
      var list = el('ul', 'ac-list');
      list.setAttribute('data-testid', 'telemetry-admin-list');
      (data && Array.isArray(data.nodes) ? data.nodes : []).forEach(function (n) {
        if (n && PUBKEY_RE.test(String(n.pubkey))) list.appendChild(row(n));
      });
      if (!list.children.length) list.appendChild(el('li', 'ac-empty', 'MeshView collects no repeater’s readings yet.'));
      box.appendChild(list);
    }

    // With hiding off, only a hidden repeater can be changed (shown again).
    function settle(check) {
      check.disabled = busy || (!canHide && !check.checked);
    }

    function row(n) {
      var li = el('li', 'ac-item');
      li.setAttribute('data-testid', 'telemetry-admin-row');
      li.setAttribute('data-pubkey', n.pubkey);
      var main = el('div', 'ac-item-main');
      main.appendChild(deps.nodeLink(n.pubkey, n.name));
      main.appendChild(el('span', 'ac-item-meta', stateText(n, deps.fmt)));
      var line = el('p', 'ac-status ac-item-status');
      line.setAttribute('aria-live', 'polite');
      li.appendChild(main);
      var actions = el('div', 'ac-item-actions');
      var label = el('label', 'telemetry-admin-hide');
      var check = el('input');
      check.type = 'checkbox';
      check.checked = !!n.hidden;
      check.setAttribute('data-testid', 'telemetry-admin-hide');
      settle(check);
      label.appendChild(check);
      label.appendChild(el('span', null, 'Hide the graphs'));
      check.addEventListener('change', function () { change(n.pubkey, check.checked, check, line); });
      actions.appendChild(label);
      li.appendChild(actions);
      main.appendChild(line);
      return li;
    }

    function checks() {
      return Array.prototype.slice.call(box.querySelectorAll('[data-testid="telemetry-admin-hide"]'));
    }

    // One change at a time: the boxes are off until it is done.
    function change(pubkey, hide, input, line) {
      if (busy) { input.checked = !hide; return; }
      busy = true;
      checks().forEach(settle);
      line.textContent = 'Queued…';
      deps.setStatus('', 'info');
      deps.session.request('POST', '/admin/gateway/telemetry/' + encodeURIComponent(pubkey) + '/visibility', { admin: true, body: { hidden: hide } })
        .then(function (res) {
          if (!deps.isAlive()) return;
          if (!res || typeof res.id !== 'string') { busy = false; load(); return; }
          var latest = null;
          cancel();
          poller = deps.createPoller({
            settings: deps.pollSettings,
            isAlive: deps.isAlive,
            fetchStatus: function (id) {
              return deps.session.request('GET', '/admin/gateway/telemetry?request=' + encodeURIComponent(id), { admin: true }).then(function (d) {
                latest = d;
                return d && d.request;
              });
            },
            keepGoing: function (st) { return !!st && st.status === 'pending'; },
            onUpdate: function (st) {
              if (st && st.status === 'pending') return;
              busy = false;
              var done = doneText(hide, st);
              // The answer that ended the wait already holds the list.
              if (latest && st && st.status !== 'gone') draw(latest);
              else load();
              deps.setStatus(done.text, done.kind);
            },
            onGiveUp: function () {
              busy = false;
              load();
              deps.setStatus('The change is still queued. Refresh in a moment.', 'info');
            },
          });
          poller.start(res.id);
        }, function (err) {
          busy = false;
          if (!deps.isAlive()) return;
          if (err && (err.status === 401 || err.status === 403) && !err.reason) { deps.onAuthError(err); return; }
          input.checked = !hide;
          checks().forEach(settle);
          line.textContent = refusalText(err);
        });
    }

    function load() {
      box.setAttribute('aria-busy', 'true');
      return deps.session.request('GET', '/admin/gateway/telemetry', { admin: true }).then(function (data) {
        if (deps.isAlive()) draw(data);
      }, failed);
    }

    load();
    return { load: load, cancel: cancel };
  }

  root.TelemetryAdmin = { render: render, stateText: stateText, doneText: doneText, refusalText: refusalText };
})(typeof window !== 'undefined' ? window : this);
