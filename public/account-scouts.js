/* === CoreScope — account-scouts.js (telemetry through your Scouts) === */
'use strict';

// On the account page, for each Scout the account owns (a verified link to
// an observer's node): what other owners' repeaters may do through it.
// While the site has sharing off, only the Scouts with repeaters on them,
// and no section when none has any.
//   - requests that wait, with Approve and Decline;
//   - approved, declined and stopped repeaters, with Stop or Approve;
//   - the Scout's share for others: "Others' repeaters may use up to N of
//     this Scout's 20 requests an hour", the site's default beside it, and
//     "Use the default". 0 up to the hourly limit, above the default too;
//   - per repeater, others' use of the Scout over the last 24 h: the
//     requests by kind with their airtime, and when the last one went.
// The deep link #/account?scout=<key> opens that Scout's row, and opening
// or closing a row keeps the address in step (scoutAddress).
//
// Server contract (cmd/server/gateway_scout_grants.go,
// cmd/server/gateway_scout_share.go):
//   GET  /api/gateway/scout-settings → {defaultSharedPerHour,
//        observerPerHour, sharing (false: the site runs no other owner's
//        repeater through a Scout now), scouts: [{observer, name,
//        sharedPerHour (null: the default), inForce}]}: every Scout the
//        account owns
//   GET  /api/gateway/scout-grants → {scouts: [{observer, name,
//        grantsBefore, grants: [{target, name, state, requestedAt,
//        decidedAt, givenBefore, use}]}]}: the Scouts with grants; use is
//        null, or {count, airtimeMs, lastAt, kinds: [{kind (request,
//        clock or path), count, airtimeMs}]}
//   POST /api/gateway/scout-grants {observer, target, action: approve |
//        decline | stop} and POST /api/gateway/scout-settings {observer,
//        sharedPerHour (null: the default)} → 202 {id}; 4xx {error,
//        reason}; 429 and 503 with Retry-After. ?request=<id> on the GET
//        then adds request: {id, status: pending | applied | refused |
//        unknown, reason}: the ingestor applies it within a few seconds.
//   Both GETs answer 404 while background telemetry is off: no section.
//
// Server strings reach the page through textContent only. The pure helpers
// at the top have no DOM or network access and are tested in Node
// (test-account-scouts.js).

(function (root) {
  var POLL_MS = 1000;
  var POLL_TRIES = 15;
  var KEY_RE = /^[0-9A-Fa-f]{64}$/;

  // ── Pure helpers ──────────────────────────────────────────────────────

  function scoutKey(k) {
    return typeof k === 'string' && KEY_RE.test(k) ? k.toUpperCase() : '';
  }
  function whole(v, min, max) {
    return typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v >= min && (max == null || v <= max);
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

  var STATES = { requested: 'requested', approved: 'approved', declined: 'declined', stopped: 'stopped' };

  // model joins the two answers into one row per Scout the account owns, by
  // key: the settings list every owned Scout, the grants those with
  // grants. A Scout only the grants name (its observers row gone) still
  // gets a row. Each row: {key, label, own (its value or null), inForce,
  // grantsBefore, waiting, decided}, waiting the requested repeaters and
  // decided the rest, each {target, label, state, givenBefore, use}. The
  // rows keep the settings' order (by key), then the grants' own. While
  // sharing is off only the Scouts with repeaters on them keep a row, so
  // with none there is no section.
  function model(settings, grants) {
    var s = settings && typeof settings === 'object' ? settings : {};
    var limit = whole(s.observerPerHour, 0) ? s.observerPerHour : 0;
    var def = whole(s.defaultSharedPerHour, 0) ? Math.min(s.defaultSharedPerHour, limit) : 0;
    var rows = [];
    var at = {};
    function row(key, name) {
      if (at[key] != null) return rows[at[key]];
      var r = { key: key, label: (typeof name === 'string' && name) || key.slice(0, 8), own: null, inForce: def,
        grantsBefore: 0, waiting: [], decided: [] };
      at[key] = rows.length;
      rows.push(r);
      return r;
    }
    (Array.isArray(s.scouts) ? s.scouts : []).forEach(function (x) {
      var key = x && scoutKey(x.observer);
      if (!key) return;
      var r = row(key, x.name);
      r.own = whole(x.sharedPerHour, 0) ? x.sharedPerHour : null;
      r.inForce = whole(x.inForce, 0) ? x.inForce : (r.own == null ? def : Math.min(r.own, limit));
    });
    var g = grants && typeof grants === 'object' && Array.isArray(grants.scouts) ? grants.scouts : [];
    g.forEach(function (x) {
      var key = x && scoutKey(x.observer);
      if (!key) return;
      var r = row(key, x.name);
      r.grantsBefore = whole(x.grantsBefore, 0) ? x.grantsBefore : 0;
      (Array.isArray(x.grants) ? x.grants : []).forEach(function (p) {
        if (!p || typeof p.target !== 'string' || !KEY_RE.test(p.target) || !STATES[p.state]) return;
        var item = { target: p.target.toLowerCase(), label: (typeof p.name === 'string' && p.name) || p.target.slice(0, 8),
          state: p.state, givenBefore: p.givenBefore === true, use: useOf(p.use) };
        (p.state === 'requested' ? r.waiting : r.decided).push(item);
      });
    });
    var sharing = s.sharing !== false;
    if (!sharing) rows = rows.filter(function (r) { return r.waiting.length || r.decided.length; });
    return { limit: limit, def: def, sharing: sharing, scouts: rows };
  }

  // introLine: the section's opening, only while other owners can ask.
  function introLine(sharing) {
    return sharing === false ? '' : 'Other owners can ask for background telemetry for their repeaters through a Scout you own. ' +
      'Nothing goes through it for them until you approve, and you can stop it at any time.';
  }

  // sharingLine: said on the section while the site runs no other owner's
  // repeater through a Scout (sharing false); '' otherwise. Decisions and
  // the share are still taken then.
  function sharingLine(sharing) {
    return sharing === false ? 'Sharing is off on this site, so MeshView does not run other owners’ repeaters through your Scouts, ' +
      'approved ones included. Your answers and the share are kept, and count if the site turns it on.' : '';
  }

  // useOf keeps a use answer's sane parts, or null.
  function useOf(u) {
    if (!u || typeof u !== 'object' || !whole(u.count, 1)) return null;
    var kinds = (Array.isArray(u.kinds) ? u.kinds : []).filter(function (k) {
      return k && USE_KINDS[k.kind] && whole(k.count, 1);
    }).map(function (k) { return { kind: k.kind, count: k.count, airtimeMs: whole(k.airtimeMs, 0) ? k.airtimeMs : 0 }; });
    return { count: u.count, airtimeMs: whole(u.airtimeMs, 0) ? u.airtimeMs : 0, lastAt: whole(u.lastAt, 1) ? u.lastAt : 0, kinds: kinds };
  }

  // The kinds the log tells apart: it keeps the packet's type, not which
  // request a REQ was (status, sensors, firmware or neighbours).
  var USE_KINDS = { request: 'status, sensors, firmware or neighbours', clock: 'clock', path: 'path' };

  // airtimeText: milliseconds in words, as the Scout's page says them
  // (NodeTelemetry.airtimeText, loaded before this file).
  function airtimeText(ms) {
    var NT = root.NodeTelemetry;
    return NT && typeof NT.airtimeText === 'function' ? NT.airtimeText(ms) : Math.round((whole(ms, 0) ? ms : 0) / 1000) + ' s';
  }

  // useLines: others' use of the Scout for one repeater over 24 h, in
  // words: [the totals and when the last went, the kinds], or one line
  // when there was none. ago(secs) → "5m ago".
  function useLines(use, ago) {
    if (!use) return ['Not asked through this Scout in the last 24 h.'];
    var first = plural(use.count, 'request') + ' through this Scout in the last 24 h, ' + airtimeText(use.airtimeMs) + ' of airtime' +
      (use.lastAt ? ', the last ' + ago(use.lastAt) : '') + '.';
    if (!use.kinds.length) return [first];
    return [first, use.kinds.map(function (k) { return USE_KINDS[k.kind] + ': ' + k.count + ' (' + airtimeText(k.airtimeMs) + ')'; }).join(' · ')];
  }

  // shareLine: the value in force in the owner's words.
  function shareLine(n, limit) {
    return 'Others’ repeaters may use up to ' + n + ' of this Scout’s ' + limit + ' requests an hour.';
  }

  // defaultLine: the site's default beside the field, and whether the Scout
  // uses it.
  function defaultLine(def, own) {
    return own == null ? 'This Scout uses the site’s default, ' + def + '.' : 'The site’s default is ' + def + '.';
  }

  // shareValue reads the field: {ok, value} for a whole number 0 up to the
  // hourly limit (above the default too), else {ok: false, error}.
  function shareValue(text, limit) {
    var t = String(text == null ? '' : text).trim();
    if (!/^\d+$/.test(t)) return { ok: false, error: 'Enter a whole number from 0 to ' + limit + '.' };
    var n = parseInt(t, 10);
    if (n > limit) return { ok: false, error: 'At most ' + limit + ': the Scout’s own limit an hour.' };
    return { ok: true, value: n };
  }

  // stateText: a decided repeater's state.
  function stateText(item) {
    switch (item.state) {
      case 'requested': return 'Asks to use this Scout';
      // givenBefore: decided by no current verified owner (a co-owner too
      // reads it so).
      case 'approved': return item.givenBefore ? 'Approved by a former owner of this Scout' : 'Approved';
      case 'declined': return 'Declined';
      case 'stopped': return 'Stopped';
    }
    return '';
  }

  // actionsFor: the buttons a pair's state offers, in order.
  function actionsFor(state) {
    switch (state) {
      case 'requested': return ['approve', 'decline'];
      case 'approved': return ['stop'];
      case 'declined': case 'stopped': return ['approve'];
    }
    return [];
  }
  // An approval promises no turn: the site may have sharing off, the
  // repeater's owner may have moved it to another route, or the pair was
  // stopped or carried over and its owner picked no route through it.
  var ACTION_WORDS = {
    approve: { label: 'Approve', pending: 'Approving…', done: 'Approved. MeshView may ask it through this Scout while its owner has this route picked.' },
    decline: { label: 'Decline', pending: 'Declining…', done: 'Declined. Its owner sees that you declined.' },
    stop: { label: 'Stop', pending: 'Stopping…', done: 'Stopped. MeshView no longer asks it through this Scout.' },
  };
  var APPROVED_AT_ZERO = 'Approved. It stands still while others’ repeaters may use none of this Scout’s requests; once you raise the share above 0, ' +
    'MeshView may ask it through this Scout while its owner has this route picked.';

  // doneText: what an action says once applied. An approval while the
  // share for others is 0 (inForce) stands still.
  function doneText(act, inForce) {
    var words = ACTION_WORDS[act];
    if (!words) return '';
    return act === 'approve' && inForce === 0 ? APPROVED_AT_ZERO : words.done;
  }

  // summaryOf: the closed row's state and what needs an answer there.
  function summaryOf(r) {
    var approved = r.decided.filter(function (d) { return d.state === 'approved'; }).length;
    return {
      text: 'Up to ' + r.inForce + ' an hour' + (approved ? ', ' + approved + ' approved' : ''),
      attention: r.waiting.length ? r.waiting.length + ' waiting' : '',
    };
  }

  // beforeLine: the approvals no current verified owner of the Scout
  // gave (grantsBefore).
  function beforeLine(n) {
    if (!whole(n, 1)) return '';
    return plural(n, 'approval was', 'approvals were') + ' given by ' + (n === 1 ? 'a former owner' : 'former owners') +
      ' of this Scout. ' + (n === 1 ? 'It stands until you stop it.' : 'They stand until you stop them.');
  }

  var REASONS = {
    observer_not_owned: 'Only a verified owner of this Scout can do this.',
    grant_changed: 'Another owner of this Scout decided first, or the request went away. The list is read again.',
    not_verified_owner: 'Only a verified owner of this Scout can do this.',
    expired: 'CoreScope did not get to it in time. Try again.',
  };

  // refusalText: a refused POST or a refused request, in words.
  function refusalText(status, body, retryAfter) {
    var reason = body && typeof body.reason === 'string' ? body.reason : '';
    var s = Number(retryAfter);
    var wait = s > 0 ? ' in ' + Math.ceil(s) + ' s.' : ' shortly.';
    if (status === 401) return 'You are signed out. Sign in again.';
    if (status === 404) return 'Background telemetry is off on this site.';
    if (status === 429) return 'Too many changes. Try again' + wait;
    if (status === 503) return 'CoreScope is busy. Try again' + wait;
    if (REASONS[reason]) return REASONS[reason];
    return 'CoreScope refused it' + (status ? ' (HTTP ' + status + (reason ? ', ' + reason : '') + ').' : reason ? ' (' + reason + ').' : '.');
  }

  // scoutAddress: the account page's address hash with its scout= set to
  // key, or without it for '' (the other parameters kept, in order).
  function scoutAddress(hash, key) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var path = q < 0 ? h : h.slice(0, q);
    var parts = (q < 0 ? '' : h.slice(q + 1)).split('&').filter(function (p) { return p && p.split('=')[0] !== 'scout'; });
    if (key) parts.push('scout=' + encodeURIComponent(key));
    return (path || '#/account') + (parts.length ? '?' + parts.join('&') : '');
  }

  // ── The section ───────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // The rows' caret, as the account page's own rows draw it.
  function chevron() {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = root.document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ph-icon acct-chevron');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = root.document.createElementNS(NS, 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-caret-down');
    svg.appendChild(use);
    return svg;
  }
  function button(text, cls, testid) {
    var b = el('button', cls || 'btn btn-secondary', text);
    b.type = 'button';
    if (testid) b.setAttribute('data-testid', testid);
    return b;
  }
  function status(line, text, kind) {
    line.textContent = text || '';
    line.setAttribute('data-kind', kind || 'info');
  }
  function agoText(secs) {
    return typeof root.timeAgo === 'function' ? root.timeAgo(new Date(secs * 1000).toISOString()) : new Date(secs * 1000).toLocaleString();
  }

  function api(method, url, body) {
    return root.fetch(url, {
      method: method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (b) {
        return { status: r.status, body: b, retryAfter: r.headers.get('Retry-After') };
      });
    });
  }

  // The section lives across the account page's redraws: attach moves the
  // one built into the page's new host, and builds it afresh (two reads)
  // on arrival (opts.fresh) or when there is none. opts.scout: the key of
  // the deep link's Scout, whose row opens and scrolls into view once.
  var view = { el: null, data: null, open: {}, busy: false, seq: 0, scrolled: false, flash: null };

  function attach(host, opts) {
    opts = opts || {};
    if (!host) return;
    if (opts.fresh || !view.el) {
      view.seq++;
      if (view.el && view.el.parentNode) view.el.parentNode.removeChild(view.el);
      view.el = el('section', 'acct-section acct-scouts');
      view.el.id = 'acct-scouts';
      view.el.setAttribute('data-testid', 'account-scouts');
      view.el.hidden = true;
      view.data = null;
      view.open = {};
      view.busy = false;
      view.flash = null;
      view.scrolled = false;
      var want = scoutKey(opts.scout);
      if (want) view.open[want] = true;
      view.want = want;
      load(view.seq);
    } else {
      // A deep link to another Scout while the section stays.
      var next = scoutKey(opts.scout);
      if (next && next !== view.want) {
        view.want = next;
        view.open[next] = true;
        view.scrolled = false;
        if (view.data) render();
      }
    }
    host.appendChild(view.el);
  }

  // load reads both answers; with either refused or failing there is no
  // section (telemetry off, or a server from before it).
  function load(seq) {
    return Promise.all([api('GET', '/api/gateway/scout-settings'), api('GET', '/api/gateway/scout-grants')]).then(function (got) {
      if (seq !== view.seq) return;
      var s = got[0], g = got[1];
      if (s.status !== 200 || !s.body || g.status !== 200 || !g.body) { view.el.hidden = true; return; }
      view.data = model(s.body, g.body);
      render();
    }).catch(function () { if (seq === view.seq) view.el.hidden = true; });
  }

  function render() {
    var sec = view.el;
    var m = view.data;
    sec.textContent = '';
    if (!m || !m.scouts.length) { sec.hidden = true; return; }
    sec.hidden = false;
    sec.appendChild(el('h2', 'acct-h2', 'Telemetry through your Scouts'));
    var intro = introLine(m.sharing);
    if (intro) {
      var ip = el('p', 'acct-note', intro);
      ip.setAttribute('data-testid', 'account-scouts-intro');
      sec.appendChild(ip);
    }
    var off = sharingLine(m.sharing);
    if (off) {
      var op = el('p', 'acct-note acct-scout-sharing-off', off);
      op.setAttribute('data-testid', 'account-scouts-sharing-off');
      sec.appendChild(op);
    }
    m.scouts.forEach(function (r) { sec.appendChild(scoutRow(r, m)); });
    if (!view.scrolled && view.want) {
      view.scrolled = true;
      var row = sec.querySelector('[data-scout="' + view.want + '"]');
      if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'start' });
    }
  }

  function scoutRow(r, m) {
    var d = el('details', 'acct-set acct-scout');
    d.id = 'acct-scout-' + r.key;
    d.setAttribute('data-scout', r.key);
    d.setAttribute('data-testid', 'account-scout');
    var sum = el('summary', 'acct-set-sum');
    sum.setAttribute('data-testid', 'account-scout-toggle');
    sum.appendChild(el('span', 'acct-set-title', r.label));
    var st = summaryOf(r);
    var state = el('span', 'acct-set-state', st.text);
    state.setAttribute('data-testid', 'account-scout-state');
    sum.appendChild(state);
    if (st.attention) {
      var attn = el('span', 'acct-unread acct-set-attn', st.attention);
      attn.setAttribute('data-testid', 'account-scout-attention');
      sum.appendChild(attn);
    }
    sum.appendChild(chevron());
    d.appendChild(sum);
    var body = el('div', 'acct-set-body');
    var before = beforeLine(r.grantsBefore);
    if (before) {
      var bp = el('p', 'acct-note acct-scout-before', before);
      bp.setAttribute('data-testid', 'account-scout-before');
      body.appendChild(bp);
    }
    body.appendChild(shareBlock(r, m));
    body.appendChild(listBlock(r, 'waiting', 'Waiting for your answer', r.waiting));
    body.appendChild(listBlock(r, 'decided', 'Decided', r.decided));
    var line = el('p', 'acct-status');
    line.setAttribute('role', 'status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'account-scout-status');
    if (view.flash && view.flash.key === r.key) status(line, view.flash.text, view.flash.kind);
    body.appendChild(line);
    d.appendChild(body);
    d.open = !!view.open[r.key];
    d.addEventListener('toggle', function () {
      if (!!view.open[r.key] === d.open) return; // drawn so, not toggled
      view.open[r.key] = d.open;
      address(r.key, d.open);
    });
    return d;
  }

  // The share for others: the value in force in words, the field with the
  // site's default beside it, Save and Use the default.
  function shareBlock(r, m) {
    var box = el('div', 'acct-scout-share');
    var line = el('p', 'acct-scout-share-line', shareLine(r.inForce, m.limit));
    line.setAttribute('data-testid', 'account-scout-share');
    box.appendChild(line);
    var form = el('form', 'acct-row acct-scout-share-form');
    // The field's check is shareValue's, said in the row's status line, not
    // the browser's bubble.
    form.noValidate = true;
    var id = 'acct-scout-share-' + r.key;
    var label = el('label', 'acct-scout-share-label', 'Others may use');
    label.htmlFor = id;
    form.appendChild(label);
    var input = el('input', 'input acct-input acct-scout-share-input');
    input.id = id;
    input.type = 'number';
    input.inputMode = 'numeric';
    input.min = '0';
    input.max = String(m.limit);
    input.step = '1';
    input.value = String(r.inForce);
    input.setAttribute('data-testid', 'account-scout-share-input');
    form.appendChild(input);
    form.appendChild(el('span', 'acct-muted', 'an hour'));
    var save = button('Save', 'btn btn-secondary', 'account-scout-share-save');
    save.type = 'submit';
    form.appendChild(save);
    box.appendChild(form);
    var def = el('p', 'acct-muted acct-scout-default');
    def.appendChild(root.document.createTextNode(defaultLine(m.def, r.own) + ' '));
    if (r.own != null) {
      var use = button('Use the default', 'btn btn-link acct-scout-default-btn', 'account-scout-share-default');
      use.addEventListener('click', function () { send(r.key, '/api/gateway/scout-settings', { observer: r.key, sharedPerHour: null }, 'Saving…', 'Saved: it uses the site’s default now.'); });
      def.appendChild(use);
    }
    def.setAttribute('data-testid', 'account-scout-default');
    box.appendChild(def);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = shareValue(input.value, m.limit);
      if (!v.ok) return say(r.key, v.error, 'error');
      send(r.key, '/api/gateway/scout-settings', { observer: r.key, sharedPerHour: v.value }, 'Saving…',
        'Saved: others’ repeaters may use up to ' + v.value + ' an hour.');
    });
    [save, input].forEach(function (c) { c.disabled = view.busy; });
    return box;
  }

  function listBlock(r, which, title, items) {
    var box = el('div', 'acct-scout-list');
    box.setAttribute('data-testid', 'account-scout-' + which);
    box.appendChild(el('h4', 'acct-h4', title));
    if (!items.length) {
      box.appendChild(el('p', 'acct-muted', which === 'waiting' ? 'No requests wait.' : 'None yet.'));
      return box;
    }
    var ul = el('ul', 'acct-scout-rows');
    items.forEach(function (item) {
      var li = el('li', 'acct-scout-rep');
      li.setAttribute('data-testid', 'account-scout-repeater');
      li.setAttribute('data-target', item.target);
      li.setAttribute('data-state', item.state);
      var a = el('a', 'acct-scout-rep-name', item.label);
      a.href = '#/nodes/' + encodeURIComponent(item.target);
      li.appendChild(a);
      var st = el('span', 'acct-muted acct-scout-rep-state', stateText(item));
      st.setAttribute('data-testid', 'account-scout-repeater-state');
      li.appendChild(st);
      useLines(item.use, agoText).forEach(function (t, i) {
        var p = el('p', 'acct-muted acct-scout-use', t);
        p.setAttribute('data-testid', i ? 'account-scout-use-kinds' : 'account-scout-use');
        li.appendChild(p);
      });
      var row = el('div', 'acct-actions');
      actionsFor(item.state).forEach(function (act) {
        var words = ACTION_WORDS[act];
        var b = button(words.label, act === 'approve' ? 'btn btn-primary' : 'btn btn-secondary', 'account-scout-' + act);
        b.disabled = view.busy;
        b.addEventListener('click', function () {
          send(r.key, '/api/gateway/scout-grants', { observer: r.key, target: item.target, action: act }, words.pending, doneText(act, r.inForce));
        });
        row.appendChild(b);
      });
      li.appendChild(row);
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  // address keeps #/account?scout=<key> in step with the row opened, and
  // takes it away when that row closes.
  function address(key, open) {
    var loc = root.location, h = root.history;
    if (!loc || !h || typeof h.replaceState !== 'function') return;
    var named = scoutKey(hashParam('scout'));
    if (!open && named !== key) return;
    var next = scoutAddress(loc.hash, open ? key : '');
    if (next !== loc.hash) h.replaceState(h.state, '', next);
  }
  function hashParam(name) {
    var q = (root.location && root.location.hash.split('?')[1]) || '';
    var m = new RegExp('(?:^|&)' + name + '=([^&]*)').exec(q);
    return m ? decodeURIComponent(m[1]) : '';
  }

  // say shows a note in the Scout's row and keeps it over the next draw.
  function say(key, text, kind) {
    view.flash = { key: key, text: text, kind: kind };
    if (view.data) render();
  }

  // send posts a decision or a value, then follows it on the same GET's
  // ?request= until the ingestor applied or refused it, and reads both
  // answers again.
  function send(key, url, body, pending, applied) {
    if (view.busy) return;
    view.busy = true;
    var seq = view.seq;
    say(key, pending, 'info');
    function done(text, kind) {
      if (seq !== view.seq) return null;
      view.busy = false;
      view.flash = { key: key, text: text, kind: kind };
      return load(seq);
    }
    api('POST', url, body).then(function (r) {
      if (seq !== view.seq) return null;
      if (r.status !== 202 || !r.body || typeof r.body.id !== 'string') return done(refusalText(r.status, r.body, r.retryAfter), 'error');
      return poll(url, r.body.id, 0, applied, done);
    }).catch(function () { done('Could not reach CoreScope.', 'error'); });
  }

  function poll(url, id, tries, applied, done) {
    if (tries >= POLL_TRIES) return done('CoreScope has not got to it yet. Reload the page in a while to see.', 'warn');
    return new Promise(function (res) { setTimeout(res, POLL_MS); }).then(function () {
      // Left the page (the section is no longer in it): stop asking.
      if (!view.el || !view.el.isConnected) { view.busy = false; return null; }
      return api('GET', url + '?request=' + encodeURIComponent(id));
    }).then(function (g) {
      if (!g) return null;
      if (g.status !== 200) return done(refusalText(g.status, g.body, g.retryAfter), 'error');
      var req = g.body && g.body.request;
      if (!req || req.status === 'pending') return poll(url, id, tries + 1, applied, done);
      if (req.status === 'applied') return done(applied, 'success');
      if (req.status === 'refused') return done(refusalText(0, req, null), 'error');
      return done('CoreScope lost track of it. Reload the page to see where it stands.', 'warn');
    });
  }

  root.AccountScouts = {
    attach: attach,
    // pure, for the tests
    model: model,
    useLines: useLines,
    airtimeText: airtimeText,
    shareLine: shareLine,
    defaultLine: defaultLine,
    shareValue: shareValue,
    stateText: stateText,
    doneText: doneText,
    actionsFor: actionsFor,
    summaryOf: summaryOf,
    beforeLine: beforeLine,
    sharingLine: sharingLine,
    introLine: introLine,
    refusalText: refusalText,
    scoutKey: scoutKey,
    scoutAddress: scoutAddress,
  };
})(typeof window !== 'undefined' ? window : this);
