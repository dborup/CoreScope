/* === CoreScope — own-route-picker.js (gateway downlink) ===
 *
 * The picker of an owner's own route to their repeater, drawn from one
 * answer of GET /api/gateway/hops/{pubkey} through OwnRoute (own-route.js):
 * the observer it starts at, then one repeater in between at a time, up to
 * gateway.maxHops. Each link says what evidence MeshView has that the two
 * hear each other, and a link without any has a mark. The repeaters for
 * the next step are buttons, those with evidence first; a search field
 * finds one by name or by the start of its prefix, and a typed prefix
 * MeshView cannot send through says so without a name.
 *
 * DOM through createElement and textContent only: the admin console loads
 * it too, under its Trusted Types policy, and it takes the
 * page's DOM as opts.doc (a module the console shares reaches no global
 * of the page's own).
 *
 *   OwnRoutePicker.create(opts) → { el, selection(), setDisabled(b), destroy() }
 *     opts.doc          the page's DOM, for createElement
 *     opts.load()       → a Promise of the hops call's answer, { status, body }
 *     opts.observer     the observer to start at; one the answer does not
 *                       have stays picked, unavailable and not usable
 *     opts.chain        the hops to start with (a list of prefixes)
 *     opts.onChange(s)  the route changed (and once it is loaded):
 *                       s = { observer, chain, usable } (OwnRoute.usable)
 *     opts.label        the node's name, for "this repeater" (optional)
 *     opts.map(el, pick) a map of the choices (the node page's
 *                       OwnRouteMap.forNode): called once, when there is
 *                       something to show, with the element it fills and
 *                       pick(prefix), which follows the rules of a choice's
 *                       button; → { draw(view), remove() }. Without it, no
 *                       map (the admin console).
 *
 * The map's element stays where it is when the picker draws again: the
 * parts before and after it are drawn anew, the map only redrawn.
 */
(function (root) {
  'use strict';

  var OR = root.OwnRoute;
  // The most choices drawn at once; the search narrows the rest.
  var SHOWN = 12;

  function snrText(v) {
    return typeof v === 'number' && isFinite(v) ? 'SNR ' + v.toFixed(1) + ' dB' : '';
  }

  // A link's evidence in words: who heard whom, and how well.
  function evidenceText(e, observerLabel) {
    if (!e) return 'no evidence they hear each other';
    var snr = snrText(e.snr);
    var how = e.evidence === 'heard' ? 'heard directly by ' + observerLabel
      : e.evidence === 'neighbour_list' ? 'in a neighbour list' : 'in the neighbour graph';
    return how + (snr ? ', ' + snr : '');
  }

  // Why the server would not take the route now, in words.
  var REASONS = {
    no_observer: 'That observer does not offer remote access now. Pick another.',
    too_long: 'The route has more repeaters than this site allows.',
    twice: 'A repeater is in the route twice.',
    own: 'The route goes through the observer’s own prefix.',
    unknown: 'MeshView cannot send through one of the repeaters in the route.',
    needs_evidence: 'This site takes an own route only when every link has evidence. Pick repeaters with evidence.',
  };

  function create(opts) {
    opts = opts || {};
    var doc = opts.doc;
    function el(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    var box = el('div', 'or-picker');
    box.setAttribute('data-testid', 'own-route');
    var st = { idx: null, error: '', loading: true, observer: '', chain: Array.isArray(opts.chain) ? opts.chain.slice() : [],
      query: '', disabled: false, dead: false };
    var listHost = null, typedLine = null, search = null;
    var head = el('div', 'or-head'), tail = el('div', 'or-tail');
    var mapWrap = null, mapEl = null, mapApi = null;
    box.appendChild(head);
    if (typeof opts.map === 'function') {
      mapWrap = el('div', 'or-map-wrap');
      mapWrap.hidden = true;
      mapEl = el('div', 'or-map');
      mapEl.setAttribute('data-testid', 'own-route-map');
      mapEl.setAttribute('role', 'group');
      mapEl.setAttribute('aria-label', 'Map of the repeaters the route can go through next. Tap one to add it; the list below has the same choices.');
      mapWrap.appendChild(mapEl);
      var legend = el('p', 'nr-hint or-map-legend', 'On the map: a solid dot was heard by the step before, a faded one has no evidence, ' +
        'a grey one cannot be picked here. A solid line has evidence, a dashed one has none.');
      legend.setAttribute('data-testid', 'own-route-map-legend');
      mapWrap.appendChild(legend);
      box.appendChild(mapWrap);
    }
    box.appendChild(tail);

    function observerLabel() {
      var ob = OR.observers(st.idx).filter(function (o) { return o.id.toUpperCase() === st.observer.toUpperCase(); })[0];
      return ob ? ob.label : st.observer.slice(0, 8);
    }

    function selection() {
      return { observer: st.observer, chain: st.chain.slice(), usable: OR.usable(st.idx, st.observer, st.chain) };
    }

    function changed() {
      if (typeof opts.onChange === 'function') opts.onChange(selection());
    }

    // The next step, by a choice's button or a tap on the map: one of the
    // choices now, not while busy, and with needsEvidence only one with
    // evidence. → whether it was taken.
    function pick(prefix) {
      if (st.dead || st.disabled || !st.idx) return false;
      var c = OR.choices(st.idx, st.observer, st.chain).filter(function (x) { return x.prefix === prefix; })[0];
      if (!c || (st.idx.needsEvidence && !c.evidence)) return false;
      st.chain.push(c.prefix);
      st.query = '';
      render();
      changed();
      return true;
    }

    function hasPosition(r) { return r.lat != null && r.lon != null; }

    // What the map shows: the chain, the evidence of its links, and every
    // choice with a position (not only those the list draws).
    function mapView() {
      return {
        chain: st.chain.map(function (p) {
          var r = st.idx.repeaters[p];
          return { prefix: p, name: r ? r.name : '', lat: r ? r.lat : null, lon: r ? r.lon : null };
        }),
        links: OR.linksOf(st.idx, st.observer, st.chain).map(function (l) { return !!l; }),
        choices: OR.choices(st.idx, st.observer, st.chain).filter(hasPosition).map(function (c) {
          return { prefix: c.prefix, name: c.name, lat: c.lat, lon: c.lon, evidence: !!c.evidence,
            allowed: !(st.idx.needsEvidence && !c.evidence) };
        }),
        disabled: st.disabled,
      };
    }

    // Shown once the answer is in, with an observer to start at, maxHops
    // over 0 and a repeater with a position; made the first time.
    function syncMap() {
      if (!mapWrap) return;
      var on = !st.dead && !st.loading && !st.error && !!st.idx && st.idx.maxHops > 0 &&
        OR.observers(st.idx).length > 0 && st.idx.repeaterList.some(hasPosition);
      mapWrap.hidden = !on;
      if (!on) return;
      if (!mapApi) mapApi = opts.map(mapEl, pick) || { draw: function () {}, remove: function () {} };
      mapApi.draw(mapView());
    }

    function render() {
      head.textContent = '';
      tail.textContent = '';
      listHost = typedLine = search = null;
      if (st.loading) {
        head.appendChild(el('p', 'nr-hint', 'Loading the repeaters MeshView can send through…'));
        syncMap();
        return;
      }
      if (st.error) {
        var err = el('p', 'nr-hint', st.error);
        err.setAttribute('data-testid', 'own-route-error');
        head.appendChild(err);
        syncMap();
        return;
      }
      var obs = OR.observers(st.idx);
      if (!obs.length) {
        var none = el('p', 'nr-hint', 'No observer offers remote access now, so no route can start anywhere.');
        none.setAttribute('data-testid', 'own-route-none');
        head.appendChild(none);
        syncMap();
        return;
      }
      head.appendChild(observerRow(obs));
      head.appendChild(steps());
      if (st.chain.length) {
        var row = el('div', 'nr-row');
        var rm = el('button', 'btn btn-secondary nr-btn', 'Remove the last repeater');
        rm.type = 'button';
        rm.disabled = st.disabled;
        rm.setAttribute('data-testid', 'own-route-remove');
        rm.addEventListener('click', function () {
          st.chain.pop();
          st.query = '';
          render();
          changed();
        });
        row.appendChild(rm);
        head.appendChild(row);
      }
      if (st.chain.length < st.idx.maxHops) tail.appendChild(adder());
      else {
        var full = el('p', 'nr-hint', st.idx.maxHops
          ? 'The route has the most repeaters in between this site allows (' + st.idx.maxHops + ').'
          : 'This site sends only directly, through no repeater in between.');
        full.setAttribute('data-testid', 'own-route-full');
        tail.appendChild(full);
      }
      var u = OR.usable(st.idx, st.observer, st.chain);
      var text = !u.ok ? REASONS[u.reason] || 'MeshView cannot send along that route now.'
        : u.unproven ? 'MeshView has no evidence for ' + (u.unproven === 1 ? 'one link' : u.unproven + ' links') +
          ' of this route. It can still send along it, but the packets may not get through.' : '';
      var line = el('p', 'nr-hint or-state', text);
      line.setAttribute('data-testid', 'own-route-state');
      line.setAttribute('data-ok', u.ok ? 'true' : 'false');
      line.setAttribute('role', 'status');
      line.setAttribute('aria-live', 'polite');
      tail.appendChild(line);
      syncMap();
    }

    // The observer the route starts at. The label holds the select, so it
    // is as big to tap as the select.
    function observerRow(obs) {
      var row = el('label', 'nr-row');
      row.appendChild(el('span', 'nr-label', 'Start at'));
      var select = el('select', 'input nr-select');
      select.setAttribute('data-testid', 'own-route-observer');
      var here = obs.some(function (o) { return o.id.toUpperCase() === st.observer.toUpperCase(); });
      if (!here && st.observer) {
        // The one asked for, which does not offer remote access now: shown,
        // picked and not a choice; the state line says why.
        var gone = el('option', null, st.observer.slice(0, 8) + ' · does not offer remote access now');
        gone.value = st.observer;
        gone.selected = true;
        gone.disabled = true;
        select.appendChild(gone);
      }
      obs.forEach(function (o) {
        var opt = el('option', null, o.label + (o.heardTarget ? ' · hears this repeater' : ''));
        opt.value = o.id;
        if (o.id.toUpperCase() === st.observer.toUpperCase()) opt.selected = true;
        select.appendChild(opt);
      });
      select.disabled = st.disabled;
      select.addEventListener('change', function () {
        st.observer = select.value;
        render();
        changed();
      });
      row.appendChild(select);
      return row;
    }

    // The route so far, a step a line: the observer, each repeater with the
    // evidence of the link to it, then this repeater.
    function steps() {
      var links = OR.linksOf(st.idx, st.observer, st.chain);
      var label = observerLabel();
      var ol = el('ol', 'or-steps');
      ol.setAttribute('data-testid', 'own-route-steps');
      ol.appendChild(el('li', null, label));
      function step(name, e, from) {
        var li = el('li', e ? null : 'or-unproven');
        li.appendChild(el('span', 'or-step-name', name));
        var how = el('span', 'or-step-how', evidenceText(e, from));
        if (!e) how.setAttribute('data-testid', 'own-route-unproven');
        li.appendChild(how);
        ol.appendChild(li);
      }
      st.chain.forEach(function (p, i) {
        var r = st.idx.repeaters[p];
        step(r && r.name ? r.name + ' (' + p + ')' : p, links[i], label);
      });
      step(opts.label ? opts.label + ' (this repeater)' : 'This repeater', links[links.length - 1], label);
      return ol;
    }

    // The next repeater: a search field and the choices.
    function adder() {
      var wrap = el('div', 'or-add');
      var row = el('label', 'nr-row');
      row.appendChild(el('span', 'nr-label', st.chain.length ? 'Then through' : 'Through'));
      search = el('input', 'input nr-select or-search');
      search.type = 'search';
      search.placeholder = 'Name or prefix, like 3f2a';
      search.autocomplete = 'off';
      search.spellcheck = false;
      search.value = st.query;
      search.disabled = st.disabled;
      search.setAttribute('data-testid', 'own-route-search');
      search.addEventListener('input', function () {
        st.query = search.value;
        drawChoices();
      });
      row.appendChild(search);
      wrap.appendChild(row);
      typedLine = el('p', 'nr-hint');
      typedLine.setAttribute('data-testid', 'own-route-typed');
      wrap.appendChild(typedLine);
      listHost = el('div', 'or-choices');
      listHost.setAttribute('data-testid', 'own-route-choices');
      wrap.appendChild(listHost);
      drawChoices();
      return wrap;
    }

    // Only the list and the line about a typed prefix are drawn again as
    // the reader types, so the field keeps its focus.
    function drawChoices() {
      if (!listHost) return;
      listHost.textContent = '';
      var all = OR.choices(st.idx, st.observer, st.chain);
      var list = OR.search(all, st.query);
      var t = OR.typed(st.idx, st.observer, st.chain, st.query);
      typedLine.textContent = t.state === 'unknown' ? 'MeshView cannot send through a repeater with the prefix ' + t.prefix + '.'
        : t.state === 'used' ? t.prefix + ' is in the route already.'
        : t.state === 'own' ? t.prefix + ' is the observer’s own prefix.'
        : t.state === 'bad' && !list.length ? 'A prefix is 4 hex digits, 0–9 and a–f.' : '';
      typedLine.hidden = !typedLine.textContent;
      var label = observerLabel();
      list.slice(0, SHOWN).forEach(function (c) {
        var needs = st.idx.needsEvidence && !c.evidence;
        var b = el('button', 'btn btn-secondary nr-btn or-choice' + (c.evidence ? '' : ' or-unproven'));
        b.type = 'button';
        b.disabled = st.disabled || needs;
        b.setAttribute('data-testid', 'own-route-choice');
        b.setAttribute('data-prefix', c.prefix);
        b.appendChild(el('span', 'or-choice-name', (c.name || c.prefix) + ' (' + c.prefix + ')'));
        var how = evidenceText(c.evidence ? { evidence: c.evidence, snr: c.snr } : null, label);
        b.appendChild(el('span', 'or-choice-how', how + (c.hearsTarget ? ' · hears this repeater' : '') +
          (needs ? ' · not allowed here' : '')));
        b.addEventListener('click', function () {
          if (pick(c.prefix) && search) search.focus();
        });
        listHost.appendChild(b);
      });
      if (list.length > SHOWN) {
        var more = el('p', 'nr-hint', (list.length - SHOWN) + ' more. Type a name or prefix to narrow the list.');
        more.setAttribute('data-testid', 'own-route-more');
        listHost.appendChild(more);
      } else if (!list.length && !typedLine.textContent) {
        listHost.appendChild(el('p', 'nr-hint', all.length ? 'No repeater matches.' : 'No repeater MeshView can send through is known.'));
      }
    }

    render();
    Promise.resolve().then(opts.load).then(function (r) {
      if (st.dead) return;
      st.loading = false;
      var idx = r && r.status === 200 ? OR.index(r.body) : null;
      if (!idx) {
        st.error = r && r.status === 401 ? 'You are signed out. Sign in again.'
          : r && r.status === 404 ? 'Own routes are off on this site.'
          : 'Could not load the repeaters MeshView can send through. Reload the page to try again.';
      } else {
        st.idx = idx;
        var obs = OR.observers(idx);
        var want = String(opts.observer || '').toUpperCase();
        var found = obs.filter(function (o) { return o.id.toUpperCase() === want; })[0];
        // An observer the page asked for (a saved link) that no longer offers
        // remote access stays picked: the route is not usable until the
        // owner picks another (observerRow), never switched to another
        // observer without a word.
        st.observer = found ? found.id : want || (obs[0] || { id: '' }).id;
      }
      render();
      changed();
    }, function () {
      if (st.dead) return;
      st.loading = false;
      st.error = 'Could not reach CoreScope. Reload the page to try again.';
      render();
      changed();
    });

    return {
      el: box,
      selection: selection,
      setDisabled: function (b) {
        if (st.dead || st.disabled === !!b) return;
        st.disabled = !!b;
        render();
      },
      // The page leaves: the map goes, and a late answer draws nothing.
      destroy: function () {
        st.dead = true;
        if (mapApi) mapApi.remove();
        mapApi = null;
      },
    };
  }

  root.OwnRoutePicker = { create: create, SHOWN: SHOWN };
})(typeof window !== 'undefined' ? window : this);
