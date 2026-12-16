/* === CoreScope — my-mesh-overview.js (#1303 M2, M3, M4) ===
 *
 * The My Mesh overview: the summary strip, the attention list (owned items
 * first, watched ones in a collapsed group) and the compact cards, drawn
 * from ONE POST /api/my-mesh/summary answer. M3 adds the "Overview | List"
 * toggle above the strip: on a wide screen view=list swaps the attention
 * list and the cards for the List view (my-mesh-list.js), drawn from the
 * same model; a List row expands to this file's own keyed card.
 *
 *   - Everything is built with createElement / textContent (or a non-URL
 *     setAttribute). The only HTML strings are the shared, pre-escaped
 *     helpers RecommendedAdverts.html and ObserverScoreUI.cellHtml, which
 *     carry no node- or observer-controlled text.
 *   - Cards are keyed by data-key and reused: a card whose inputs did not
 *     change is the same element after a render (its open disclosures, its
 *     focus and its filled score stay); a changed card is rebuilt alone.
 *     Nothing rebuilds the whole grid. "Did not change" is cardSig: what
 *     the card SHOWS, not the raw summary entry, whose window bounds the
 *     server rebuilds from its clock on every answer (review F1).
 *   - The attention items are keyed the same way (key + rule), so an item
 *     keeps its element, and its focus, across renders (review N2).
 *   - Paging is DOM only: the data for every node is already in, so "Show
 *     more" draws the next MyMeshViewState.PAGE cards, and "Show all" the
 *     rest of a long attention group, and neither asks anything.
 *   - One key the server would refuse (not 64 hex, or past
 *     accounts.maxMyNodes) is left out of the request and drawn as its own
 *     failed card (requestKeys), so it cannot fail every card (review F2).
 *
 * M4 adds "Who hears me" to each card: a collapsed disclosure with the top
 * direct observers (SNR and distance, my-mesh-reach.js) and the node's
 * shortcuts (Copy short URL, and the Terrain profile / Predicted reach
 * chips of roles.js nodeToolActions, #920). It asks nothing: the rows come
 * from the summary and the /observers index, and each chip is a link.
 *
 * The rules (status, attention, order) live in my-mesh-activity.js and
 * my-mesh-attention.js; this file only draws what they return.
 */
'use strict';

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SEVERITY_LABEL = { high: 'High', medium: 'Medium', low: 'Low' };
  var SEVERITY_ICON = { high: 'ph-x-circle', medium: 'ph-warning', low: 'ph-info' };
  var KEY_RE = /^[0-9a-f]{64}$/;

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function icon(doc, glyph, cls) {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + glyph);
    svg.appendChild(use);
    return svg;
  }
  function btn(doc, cls, text, action, key) {
    var b = el(doc, 'button', cls, text);
    b.type = 'button';
    if (action) b.setAttribute('data-action', action);
    if (key) b.setAttribute('data-key', key);
    return b;
  }
  function labelled(doc, cls, label, value, tip) {
    var row = el(doc, 'div', cls);
    if (tip) row.title = tip;
    row.appendChild(el(doc, 'strong', null, label));
    row.appendChild(doc.createTextNode(' '));
    row.appendChild(el(doc, 'span', null, value));
    return row;
  }

  // The summary's heard.top rows in the shape HeardBy and MyMeshActivity
  // read (observer_id / observer_name / packetCount / avgSnr). When the
  // node has more direct observers than the top list, the reception total
  // is not known, so packetCount is left out (the SNR label then states no
  // count instead of an undercount).
  function directRows(heard) {
    var h = heard || {};
    var top = Array.isArray(h.top) ? h.top : [];
    var complete = Number(h.directCount) <= top.length;
    return top.map(function (o) {
      return { observer_id: o.id, observer_name: o.name, avgSnr: o.snr, packetCount: complete ? o.count : null };
    });
  }

  // The rows MyMeshActivity.snr counts receptions from. The summary's
  // heard.directReceptions is the total over EVERY direct observer (#1303
  // M2 review F5), so the label keeps "· N receptions" past the top 5; an
  // older server without it falls back to directRows (no count then).
  function snrRows(heard, direct) {
    var n = heard && heard.directReceptions;
    if (direct.length && typeof n === 'number' && Number.isInteger(n) && n >= 0) return [{ packetCount: n }];
    return direct;
  }

  /* ── one card ─────────────────────────────────────────────────────── */

  function statusDot(doc, ev) {
    var s = el(doc, 'span', ev.cls);
    s.setAttribute('aria-label', ev.text);
    s.appendChild(icon(doc, ev.glyph));
    return s;
  }

  function header(doc, c, statusEl, name) {
    var h = el(doc, 'div', 'mnc-header');
    var st = el(doc, 'div', 'mnc-status');
    st.appendChild(statusEl);
    h.appendChild(st);
    h.appendChild(el(doc, 'div', 'mnc-name', name));
    // #1303 M5: an owned card says so, with its tier.
    if (c.section === 'owned') h.appendChild(ownerBadge(doc, c.tier, true));
    if (c.observer) {
      var summary = c.deps.observers.roleSummary(c.found ? c.role : null);
      var badge = el(doc, 'span', 'mnc-badge-observer', c.deps.observers.PRIMARY_BADGE);
      badge.title = summary;
      badge.setAttribute('aria-label', summary);
      h.appendChild(badge);
    }
    // The role and the remove button wrap as one, to the right, so a narrow
    // card never leaves the (hover-only) remove button alone on a line
    // (review PR#1347 N1).
    var end = el(doc, 'div', 'mnc-header-end');
    if (c.found) end.appendChild(el(doc, 'div', 'mnc-role', c.role || '?'));
    var rm = el(doc, 'button', 'mnc-remove');
    rm.setAttribute('data-key', c.key);
    rm.title = c.found ? 'Remove from My Mesh' : 'Remove';
    rm.setAttribute('aria-label', 'Remove ' + name + ' from My Mesh');
    rm.appendChild(icon(doc, 'ph-x'));
    end.appendChild(rm);
    h.appendChild(end);
    return h;
  }

  function evidence(doc, c) {
    var A = c.deps.activity, ev = c.ev, act = c.s.activity24h, t = c.deps.timeAgo;
    var hops = A.hops(c.s.stats), trend = A.compare24h(act);
    var d = el(doc, 'details', 'mnc-evidence');
    d.appendChild(el(doc, 'summary', null, A.EVIDENCE_SUMMARY));
    d.appendChild(labelled(doc, 'mnc-evidence-row', A.ADVERT_ROW_LABEL, ev.advertText || t(ev.advertAt)));
    d.appendChild(labelled(doc, 'mnc-evidence-row', A.RELAY_ROW_LABEL, ev.relayText || t(ev.relayAt)));
    if (ev.isObserver) d.appendChild(labelled(doc, 'mnc-evidence-row', A.OBSERVER_ROW_LABEL, t(ev.observerReportedAt) + (ev.observerText ? ' · ' + ev.observerText : '')));
    d.appendChild(el(doc, 'div', 'mnc-evidence-note', ev.explanation));
    d.appendChild(labelled(doc, 'mnc-evidence-row', A.WINDOW_ROW_LABEL, A.windowText(act), A.TRAFFIC_TIP));
    d.appendChild(labelled(doc, 'mnc-evidence-row', A.COMPARE_ROW_LABEL, trend.text, trend.tip));
    d.appendChild(labelled(doc, 'mnc-evidence-row', hops.label, hops.value, hops.tip));
    return d;
  }

  function observerPanel(doc, c) {
    var O = c.deps.observers, o = c.observer, t = c.deps.timeAgo;
    var st = O.status(o);
    var panel = el(doc, 'div', 'mnc-observer-panel');
    panel.setAttribute('data-observer-id', String(o.id || ''));
    panel.appendChild(el(doc, 'div', 'mnc-section-lbl', O.OBSERVER_SECTION_LABEL));
    var rows = el(doc, 'div', 'mnc-observer-rows');
    var status = el(doc, 'div', 'mnc-observer-row');
    status.title = O.STATUS_TIP;
    status.appendChild(el(doc, 'strong', null, O.STATUS_ROW_LABEL));
    status.appendChild(doc.createTextNode(' '));
    var dot = el(doc, 'span', st.cls);
    dot.setAttribute('aria-hidden', 'true');
    dot.appendChild(icon(doc, 'ph-circle-fill'));
    status.appendChild(dot);
    status.appendChild(doc.createTextNode(' '));
    status.appendChild(el(doc, 'span', 'mnc-observer-state', st.label));
    if (st.reportedAt) status.appendChild(doc.createTextNode(O.STATUS_REPORTED_PREFIX + t(st.reportedAt)));
    rows.appendChild(status);
    var last = O.lastReport(o);
    var lastRow = el(doc, 'div', 'mnc-observer-row');
    lastRow.appendChild(el(doc, 'strong', null, O.LAST_REPORT_ROW_LABEL));
    lastRow.appendChild(doc.createTextNode(' '));
    lastRow.appendChild(el(doc, 'span', 'mnc-observer-last', last ? t(last) : O.UNKNOWN_VALUE));
    rows.appendChild(lastRow);
    var pos = el(doc, 'div', 'mnc-observer-row mnc-observer-position');
    pos.title = O.POSITION_TIP;
    pos.appendChild(el(doc, 'strong', null, O.POSITION_ROW_LABEL));
    pos.appendChild(doc.createTextNode(' '));
    var posSlot = el(doc, 'span');
    posSlot.setAttribute('data-mnc-position-slot', '');
    // #1182: GPS / ≈ estimate / None, built as DOM by observer-approx.js.
    var P = c.deps.position;
    if (P) posSlot.appendChild(P.positionCell(o, doc, null, { gpsArea: false }));
    pos.appendChild(posSlot);
    rows.appendChild(pos);
    // #1197 M4: a ≈ observer's "Placed from" row, hidden until fillPlacements.
    if (P && P.positionState(o) === 'approx') {
      var placed = el(doc, 'div', 'mnc-observer-row mnc-observer-placed');
      placed.setAttribute('data-mnc-placed-slot', '');
      placed.hidden = true;
      rows.appendChild(placed);
    }
    var score = el(doc, 'div', 'mnc-observer-row mnc-observer-score');
    var sl = el(doc, 'strong', null, O.SCORE_ROW_LABEL);
    sl.title = O.SCORE_TIP;
    score.appendChild(sl);
    score.appendChild(doc.createTextNode(' '));
    var scoreSlot = el(doc, 'span');
    scoreSlot.setAttribute('data-mnc-score-slot', '');
    scoreSlot.setAttribute('aria-busy', 'true');
    scoreSlot.appendChild(el(doc, 'span', 'text-muted mnc-observer-score-loading', O.SCORE_LOADING));
    score.appendChild(scoreSlot);
    rows.appendChild(score);
    panel.appendChild(rows);
    var traffic = O.traffic(o);
    var metric = el(doc, 'div', 'mnc-metric mnc-observer-metric');
    metric.title = O.TRAFFIC_TIP;
    metric.appendChild(el(doc, 'div', 'mnc-val', traffic.value));
    metric.appendChild(el(doc, 'div', 'mnc-lbl', traffic.label));
    panel.appendChild(metric);
    return panel;
  }

  function metric(doc, value, label, tip, sub) {
    var m = el(doc, 'div', 'mnc-metric');
    if (tip) m.title = tip;
    var v = el(doc, 'div', 'mnc-val', value);
    if (sub) { v.appendChild(doc.createTextNode(' ')); v.appendChild(sub); }
    m.appendChild(v);
    m.appendChild(el(doc, 'div', 'mnc-lbl', label));
    return m;
  }

  function metrics(doc, c) {
    var A = c.deps.activity, H = c.deps.heardBy;
    var traffic = A.traffic24h(c.s.activity24h, c.role);
    var trend = A.compare24h(c.s.activity24h);
    var snr = A.snr(c.s.stats, snrRows(c.s.heard, c.direct));
    var sub = null;
    if (trend.short) {
      sub = el(doc, 'span', 'mnc-metric-sub', trend.short);
      sub.title = trend.text + ' — ' + trend.tip;
    }
    var box = el(doc, 'div', 'mnc-metrics');
    box.appendChild(metric(doc, traffic.value, traffic.label, traffic.tip, sub));
    box.appendChild(metric(doc, String(c.directCount), 'Direct observers', H.DIRECT_TIP));
    box.appendChild(metric(doc, snr.value, snr.label, snr.tip));
    return box;
  }

  // #76: the preview names direct observers (three on a repeater); the
  // dialog behind "View all" lists both lists and is fetched on the tap.
  function observersLine(doc, c) {
    var H = c.deps.heardBy;
    var total = c.directCount + c.relayCount;
    if (!total) return null;
    var preview = c.role === 'repeater' ? c.direct.slice(0, 3) : c.direct;
    var line = el(doc, 'div', 'mnc-observers');
    var lbl = el(doc, 'strong', null, 'Heard directly by:');
    lbl.title = H.DIRECT_TIP;
    line.appendChild(lbl);
    line.appendChild(doc.createTextNode(' '));
    if (c.direct.length) {
      preview.forEach(function (o, i) {
        if (i) line.appendChild(doc.createTextNode(', '));
        var n = el(doc, 'span', 'mnc-observer-name', H.observerName(o));
        n.title = H.observerName(o);
        line.appendChild(n);
      });
    } else {
      var none = el(doc, 'span', 'text-muted', 'none proven');
      none.title = H.EMPTY_DIRECT_TIP;
      line.appendChild(none);
    }
    if (c.relayCount) {
      line.appendChild(doc.createTextNode(' · '));
      var r = el(doc, 'span', 'mnc-relay-count', c.relayCount + ' via relay');
      r.title = H.RELAY_TIP;
      line.appendChild(r);
    }
    line.appendChild(doc.createTextNode(' '));
    var hidden = total - preview.length;
    var b = btn(doc, 'mnc-btn mnc-view-all', hidden > 0 ? 'View all ' + total + ' →' : 'Full names →', 'observers', c.key);
    b.setAttribute('aria-label', 'Show all ' + total + ' observer names for ' + c.name);
    // #351 R1: shown later by revealClipped when a name is clipped.
    if (hidden <= 0) b.hidden = true;
    line.appendChild(b);
    return line;
  }

  function cadence(doc, c) {
    var R = c.deps.recommended, t = c.deps.timeAgo;
    var intervals = c.s.advertIntervals, backfill = c.s.advertRouteBackfill;
    var box = el(doc, 'div', 'mnc-advert-cadence');
    box.setAttribute('aria-label', 'Observed repeater advert intervals');
    var row = function (label, est) {
      var r = el(doc, 'div', 'mnc-advert-row');
      r.appendChild(el(doc, 'strong', null, label));
      var value = 'unavailable';
      var extra = '';
      if (est) {
        var samples = Number(est.samples), seconds = Number(est.interval_s);
        if (est.status === 'estimated' && est.interval_s != null && Number.isFinite(seconds) && seconds > 0) value = '≈ ' + R.fmtInterval(seconds);
        else if (est.status === 'too_few') value = 'not enough adverts';
        else if (est.status === 'none_observed') value = 'not observed';
        else if (est.status === 'irregular') value = 'irregular';
        if (Number.isInteger(samples) && samples >= 0) extra += ' · ' + samples + ' heard';
        if (est.last_advert && Number.isFinite(Date.parse(est.last_advert))) extra += ' · last ' + t(est.last_advert);
      }
      if (c.s.pending && !intervals) value = 'loading…';
      r.appendChild(doc.createTextNode(' ' + value + extra));
      return r;
    };
    box.appendChild(row('Zero-hop', intervals && intervals.zero_hop));
    box.appendChild(row('Flood', intervals && intervals.flood));
    if (intervals && (!backfill || backfill.status !== 'complete')) {
      var p = el(doc, 'div', 'mnc-advert-provisional', 'Route classes provisional');
      p.title = 'Route-mask backfill incomplete or unknown; flood and zero-hop classifications may change';
      box.appendChild(p);
    }
    var note = el(doc, 'div', 'mnc-advert-note', 'Observed estimate ≠ setting · ≤20/type · missed receptions skew');
    note.title = 'Observed estimate from at most 20 newest adverts per type; missed receptions can skew it. Not the configured timer.';
    box.appendChild(note);
    return box;
  }

  // #1303 M3: the shared SVG sparkline (my-mesh-trends.js), the one the
  // List rows draw too. #304: MyMeshActivity.buckets is the shape check of
  // the 24h count as well, so the two cannot disagree.
  function sparkline(doc, c) {
    var g = c.deps.trends.hours(c.s.activity24h, c.deps.activity.buckets);
    var box = el(doc, 'div', 'mnc-spark');
    box.appendChild(el(doc, 'div', 'home-spark-label', 'Node-associated transmissions · last 24h'));
    if (!g.available) {
      box.appendChild(el(doc, 'div', 'home-spark-unavailable', 'Activity unavailable: 24h history incomplete'));
      return box;
    }
    box.appendChild(c.deps.trends.barsSvg(doc, g, { cls: 'home-spark-svg', barClass: 'home-spark-bar', titles: true, stretch: true }));
    return box;
  }

  // #1303 M4: "Who hears me" and the shortcuts, folded by default so the
  // card keeps its #304 height. The chips that need the client config
  // (Terrain profile, Predicted reach) are mounted once the card is in the
  // page (mountTools); Copy short URL is here from the start.
  function reachBlock(doc, c) {
    var R = c.deps.reach, rows = c.hears;
    var d = el(doc, 'details', 'mnc-reach');
    var sum = el(doc, 'summary', null, 'Who hears me' + (rows.length ? ' (' + rows.length + ')' : '') + ' · shortcuts');
    d.appendChild(sum);
    if (rows.length) {
      var ol = el(doc, 'ol', 'mnc-hears');
      ol.setAttribute('aria-label', 'Direct observers of ' + c.name + ', most receptions first');
      rows.forEach(function (h) {
        var li = el(doc, 'li', 'mnc-hear');
        li.setAttribute('data-observer-id', h.id);
        li.appendChild(el(doc, 'span', 'mnc-hear-name', h.name));
        li.appendChild(el(doc, 'span', 'mnc-hear-meta', R.hearerMeta(h, c.deps.geo)));
        ol.appendChild(li);
      });
      d.appendChild(ol);
      if (c.directCount > rows.length) d.appendChild(el(doc, 'p', 'mnc-hears-note', 'The top ' + rows.length + ' of ' + c.directCount + ' direct observers.'));
      if (!c.point) d.appendChild(el(doc, 'p', 'mnc-hears-note', 'This node has no position, so no distances.'));
    } else {
      d.appendChild(el(doc, 'p', 'mnc-hears-note', 'No direct observer proven yet.'));
    }
    var tools = el(doc, 'div', 'mnc-tools');
    tools.setAttribute('role', 'group');
    tools.setAttribute('aria-label', 'Shortcuts for ' + c.name);
    var copy = btn(doc, 'btn-primary node-action-chip mnc-short-url', null, 'short-url', c.key);
    copy.title = 'Short URL using an 8-char pubkey prefix — easier to send over the mesh (issue #772)';
    copy.appendChild(icon(doc, 'ph-broadcast'));
    copy.appendChild(el(doc, 'span', 'mnc-short-url-text', 'Copy short URL'));
    tools.appendChild(copy);
    d.appendChild(tools);
    return d;
  }

  // The config-gated chips (#920, roles.js nodeToolActions) of a drawn
  // card: each module builds its own link and gate (a node without a
  // position gets neither chip); mountConfigAction appends it once the
  // client config is in. have is the card's entry in the keyed map; it is
  // mounted once (a rebuilt card is a new entry).
  function mountTools(have) {
    var T = have.model.deps.tools, c = have.model;
    if (have.tooled || !T || !c.found || !have.el.isConnected) return;
    var row = have.el.querySelector('.mnc-tools');
    if (!row) return;
    have.tooled = true;
    var n = { public_key: c.key.toLowerCase(), name: c.name, role: c.role,
      lat: c.point ? c.point[0] : null, lon: c.point ? c.point[1] : null };
    T.actions(n).forEach(function (a) { T.mount(row, a.testid, a.build).catch(function () { /* no chip */ }); });
  }

  function actions(doc, c) {
    var a = el(doc, 'div', 'mnc-actions');
    a.appendChild(btn(doc, 'mnc-btn', 'Node page →', 'node', c.key));
    if (c.observer && c.deps.observers.pageHref(c.observer)) {
      var ob = btn(doc, 'mnc-btn mnc-observer-page', 'Observer page →', 'observer', c.key);
      ob.setAttribute('aria-label', 'Open the observer page for ' + c.name);
      a.appendChild(ob);
    }
    if (c.found) {
      a.appendChild(btn(doc, 'mnc-btn', 'Full health →', 'health', c.key));
      a.appendChild(btn(doc, 'mnc-btn', 'View packets →', 'packets', c.key));
    }
    return a;
  }

  // The card's inputs, derived once per render; sig decides reuse.
  function cardModel(entry, s, extras, deps) {
    var heard = s.heard || {};
    var direct = directRows(heard);
    return {
      deps: deps,
      key: entry.key,
      found: entry.found,
      failed: !!extras.failed || !!extras.loadError,
      loadError: extras.loadError || '',
      keyLimit: extras.keyLimit || 0,
      name: entry.name,
      role: entry.role,
      s: s,
      ev: extras.ev,
      observer: extras.observer || null,
      verdict: extras.verdict || null,
      direct: direct,
      // PR #1332 F3: a never-set clock, shown muted on the card.
      clock: deps.attention.clockInfo ? deps.attention.clockInfo(entry) : null,
      // #1303 M4: who hears the node (with distances) and its own position.
      hears: extras.hears || [],
      point: deps.reach ? deps.reach.nodePoint(s) : null,
      directCount: Number(heard.directCount) || 0,
      relayCount: Number(heard.relayCount) || 0,
      // #1303 M5: the card's section ('owned' | 'watched', null without a
      // split, set by buildModel), the owner tier, and the completeness
      // meter (owned cards only; StationCompleteness.compute result).
      section: null,
      tier: extras.tier || '',
      meter: extras.meter || null
    };
  }

  // review F2: why ONE card has no data. The others still load.
  function failedText(c) {
    if (c.loadError === 'invalid') return 'Could not load data: not a 64-character node public key';
    if (c.loadError === 'over') return 'Could not load data: My nodes holds more than ' + c.keyLimit + ' nodes';
    return 'Could not load data';
  }

  // review F1: the server rebuilds every window bound (activity24h,
  // previous, the buckets, days7) from its own clock on each answer, so the
  // raw entry differs on every request. They are left out; the counts in
  // the windows stay, and the window's hour caps how old a reused card's
  // bounds can be: its "Window" row can show bounds up to an hour old, for
  // the same counts. What the card derives from the CLIENT clock (status,
  // its text and every "… ago") goes in as the text it shows, so a node
  // that crosses a threshold, or a time that ticks over, rebuilds its card
  // and only that card.
  var CLOCK_KEYS = { windowStart: true, windowEnd: true, start: true, end: true, generatedAt: true };
  function noClock(k, v) { return CLOCK_KEYS[k] === true ? undefined : v; }
  function hourOf(act) {
    var t = act ? Date.parse(act.windowEnd) : NaN;
    return Number.isFinite(t) ? Math.floor(t / 3600e3) : null;
  }
  // A summary entry without its server-clock fields, plus its window hour.
  function stableSig(s) {
    return JSON.stringify([s || null, hourOf(s && s.activity24h)], noClock);
  }
  function cardSig(c) {
    var t = c.deps.timeAgo, O = c.deps.observers, ev = c.ev || {}, o = c.observer;
    var s = c.s || {}, iv = s.advertIntervals;
    var when = function (v) { return v ? t(v) : ''; };
    var st = o ? O.status(o) : null;
    return JSON.stringify([c.key, c.found, c.failed, c.loadError, c.keyLimit, c.name, c.role, s, hourOf(s.activity24h),
      ev.status, ev.cls, ev.glyph, ev.text, ev.explanation, ev.quiet, ev.source, ev.observerText,
      when(ev.statusAt), when(ev.advertAt), when(ev.relayAt), when(ev.observerReportedAt),
      o, st && st.label, st && when(st.reportedAt), o ? when(O.lastReport(o)) : '',
      when(iv && iv.zero_hop && iv.zero_hop.last_advert), when(iv && iv.flood && iv.flood.last_advert),
      c.verdict, c.hears, c.section, c.tier, c.meter], noClock);
  }

  // A card of the model. sig is computed on first read, so only the cards
  // a render draws (a page, not all N) pay for it (review F4).
  function cardRef(key, model) {
    var sig = null;
    return {
      key: key,
      model: model,
      get sig() { if (sig === null) sig = cardSig(model); return sig; }
    };
  }

  // keyOf: a My nodes entry's key as stored, without surrounding whitespace
  // (a pasted key can carry it; review N3). Case is kept.
  function keyOf(mn) { return String(mn && mn.pubkey || '').trim(); }

  /**
   * requestKeys(myNodes, max) -> { keys, skipped }: the keys to POST (lower
   * case, 64 hex, each once, at most max) and a Map of the rest by lower
   * case key: 'invalid' (the server answers 400 for the whole request) or
   * 'over' (past accounts.maxMyNodes: 413). The list's own order decides
   * which keys are sent (review F2).
   */
  function requestKeys(myNodes, max) {
    var keys = [], skipped = new Map(), seen = new Set();
    (Array.isArray(myNodes) ? myNodes : []).forEach(function (mn) {
      var k = keyOf(mn).toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      if (!KEY_RE.test(k)) skipped.set(k, 'invalid');
      else if (max > 0 && keys.length >= max) skipped.set(k, 'over');
      else keys.push(k);
    });
    return { keys: keys, skipped: skipped };
  }

  // #1303 M5: "Station details 3 of 6", a bar and one chip per missing
  // item, each a link to the owner form on the node page at that field.
  // Owned cards only; gone at 6 of 6 (#1306 decision 4). Never an
  // attention item (decision 2). Built from the summary: no request.
  function meterBlock(doc, c) {
    var C = c.deps.completeness, r = c.meter;
    if (!C || !C.shown(r)) return null;
    var box = el(doc, 'div', 'mnc-meter');
    box.setAttribute('data-testid', 'mnc-meter');
    var label = 'Station details ' + r.done + ' of ' + r.total;
    var head = el(doc, 'div', 'mnc-meter-head');
    head.appendChild(el(doc, 'span', 'mnc-meter-label', label));
    if (r.stale) head.appendChild(el(doc, 'span', 'mnc-meter-note', ' · the node has moved since they were given'));
    box.appendChild(head);
    var bar = el(doc, 'div', 'mnc-meter-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(r.total));
    bar.setAttribute('aria-valuenow', String(r.done));
    bar.setAttribute('aria-label', label);
    var fill = el(doc, 'span', 'mnc-meter-fill');
    fill.style.width = Math.round(100 * r.done / r.total) + '%';
    bar.appendChild(fill);
    box.appendChild(bar);
    var chips = el(doc, 'div', 'mnc-meter-chips');
    r.missing.forEach(function (k) {
      var href = C.fieldHash(c.key, k);
      if (!href) return;
      var a = el(doc, 'a', 'mnc-meter-chip');
      a.setAttribute('href', href);
      a.setAttribute('data-field', k);
      a.textContent = C.label(k);
      chips.appendChild(a);
    });
    box.appendChild(chips);
    return box;
  }

  function buildCard(doc, c) {
    var card = el(doc, 'div', 'my-node-card');
    card.setAttribute('data-key', c.key);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    if (!c.found) {
      // The key is unknown to the server (or hidden, which answers the same):
      // it has not advertised yet. A failed summary says so instead.
      card.className = 'my-node-card silent' + (c.observer ? ' is-observer' : '');
      var glyph = c.failed ? 'ph-question' : 'ph-broadcast';
      var s = el(doc, 'span', c.failed ? 'status-muted' : 'status-warn');
      s.appendChild(icon(doc, glyph));
      card.appendChild(header(doc, c, s, c.name));
      card.appendChild(el(doc, 'div', 'mnc-status-text', c.failed ? failedText(c)
        : 'Waiting for first advert — this node has been seen in channel messages but hasn’t advertised yet'));
      if (c.observer) card.appendChild(observerPanel(doc, c));
      card.appendChild(actions(doc, c));
      return card;
    }
    var ev = c.ev;
    card.className = 'my-node-card ' + ev.status + (ev.quiet ? ' quiet' : '') + ' evidence-' + ev.source + (c.observer ? ' is-observer' : '');
    card.appendChild(header(doc, c, statusDot(doc, ev), c.name));
    card.appendChild(el(doc, 'div', 'mnc-status-text', ev.text + (ev.statusAt ? ' · ' + (ev.quiet ? 'last heard ' : '') + c.deps.timeAgo(ev.statusAt) : '')));
    var meter = meterBlock(doc, c);
    if (meter) card.appendChild(meter);
    if (c.clock) {
      var clk = el(doc, 'div', 'mnc-clock', 'Clock: ' + c.clock.label + (c.clock.text ? ' · ' + c.clock.text : ''));
      clk.style.color = c.clock.color;
      card.appendChild(clk);
    }
    card.appendChild(evidence(doc, c));
    if (c.observer) {
      card.appendChild(observerPanel(doc, c));
      card.appendChild(el(doc, 'div', 'mnc-section-lbl', c.deps.observers.NODE_SECTION_LABEL));
    }
    card.appendChild(metrics(doc, c));
    var obs = observersLine(doc, c);
    if (obs) card.appendChild(obs);
    if (c.deps.reach) card.appendChild(reachBlock(doc, c));
    if (c.role === 'repeater') card.appendChild(cadence(doc, c));
    if (c.verdict) {
      var holder = doc.createElement('div');
      holder.innerHTML = c.deps.recommended.html(c.verdict);
      while (holder.firstChild) card.appendChild(holder.firstChild);
    }
    card.appendChild(sparkline(doc, c));
    card.appendChild(actions(doc, c));
    return card;
  }

  /* ── the strip and the attention list ─────────────────────────────── */

  function ownerBadge(doc, tier, withTier) {
    var text = !withTier ? 'Owner' : tier === 'self_reported' ? 'Owner · self-reported' : 'Owner · verified';
    var b = el(doc, 'span', withTier ? 'mnc-owner' : 'mm-att-owner', text);
    b.title = tier === 'self_reported' ? 'Admin login (self-reported)' : 'Verified owner';
    b.setAttribute('data-tier', tier);
    return b;
  }

  function attentionItem(doc, it) {
    var li = el(doc, 'li', 'mm-att-item');
    li.setAttribute('data-key', it.key);
    li.setAttribute('data-rule', it.rule);
    li.setAttribute('data-severity', it.severity);
    var target;
    if (it.link.kind === 'hash') {
      target = el(doc, 'a', 'mm-att-link');
      target.href = it.link.href;
    } else {
      target = btn(doc, 'mm-att-link', null, it.link.kind, it.key);
    }
    var sev = el(doc, 'span', 'mm-att-sev mm-att-sev-' + it.severity);
    sev.appendChild(icon(doc, SEVERITY_ICON[it.severity]));
    sev.appendChild(el(doc, 'span', 'sr-only', SEVERITY_LABEL[it.severity] + ': '));
    target.appendChild(sev);
    var body = el(doc, 'span', 'mm-att-body');
    var head = el(doc, 'span', 'mm-att-head');
    head.appendChild(el(doc, 'span', 'mm-att-name', it.name));
    if (it.owned) head.appendChild(ownerBadge(doc, it.tier));
    body.appendChild(head);
    body.appendChild(el(doc, 'span', 'mm-att-title', it.title + ' · ' + it.detail));
    target.appendChild(body);
    li.appendChild(target);
    return li;
  }

  function itemSig(it) {
    return JSON.stringify([it.severity, it.name, it.owned, it.tier, it.title, it.detail, it.link]);
  }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

  // Keyed placement shared by the cards and the attention items: each
  // element moves only when it is not already in place, and a run of new
  // elements goes in as one fragment (built off the document).
  function place(doc, parent, after, els) {
    var prev = after, frag = null, fragLast = null;
    var flush = function () {
      if (!frag) return;
      parent.insertBefore(frag, prev ? prev.nextSibling : parent.firstChild);
      prev = fragLast;
      frag = null;
    };
    els.forEach(function (e) {
      if (e.parentNode !== parent) {
        if (!frag) frag = doc.createDocumentFragment();
        frag.appendChild(e);
        fragLast = e;
        return;
      }
      flush();
      var at = prev ? prev.nextSibling : parent.firstChild;
      if (at !== e) parent.insertBefore(e, at);
      prev = e;
    });
    flush();
    return prev;
  }

  function create(opts) {
    var doc = opts.doc || root.document;
    var grid = opts.grid, overview = opts.overview, deps = opts.deps;
    var on = opts.on || {};
    var cards = new Map(); // key -> { el, sig }
    var shown = deps.viewState.PAGE;
    var last = null;
    var watchedOpen = !!opts.watchedOpen;
    // #1076: the rec-advert checks the user opened, by key. The caller owns
    // the set, so it outlives this view (a Home re-render, the level toggle).
    var openRec = opts.openRec || new Set();
    var notice = null, more = null;
    // #1303 M3: the view the URL asks for, and whether the screen is wide
    // enough for the List (Q6); effectiveView combines the two.
    var state = { view: opts.view === 'list' ? 'list' : 'overview' };
    var wide = !!opts.wide;
    var mode = function () { return deps.viewState.effectiveView(state, wide); };
    var listHost = opts.list || null;
    var list = null;
    // #1303 M6: the List columns the viewer's trend windows hide.
    var hiddenCols = Array.isArray(opts.hidden) ? opts.hidden.slice() : [];
    var toggle = null;
    if (listHost && root.MyMeshList) {
      toggle = el(doc, 'div', 'mm-view-toggle');
      toggle.setAttribute('role', 'group');
      toggle.setAttribute('aria-label', 'My Mesh view');
      [['overview', 'Overview'], ['list', 'List']].forEach(function (v) {
        var b = btn(doc, 'mm-view-btn', v[1]);
        b.setAttribute('data-view', v[0]);
        toggle.appendChild(b);
      });
      toggle.addEventListener('click', function (e) {
        var b = e.target.closest('button.mm-view-btn');
        if (b) view.setView(b.getAttribute('data-view'));
      });
    }
    function listView() {
      if (!list) {
        list = root.MyMeshList.create({
          doc: doc, host: listHost, deps: deps, sort: opts.sort, node: opts.node, hidden: hiddenCols,
          on: { sort: on.sort, expand: on.expand },
          cardFor: function (key) { return cardFor(key); },
          afterCard: function (scope) {
            watchClip(scope);
            fillSlots();
            cards.forEach(function (v) { if (!v.tooled && scope.contains(v.el)) mountTools(v); });
          }
        });
      }
      return list;
    }

    // An attention item's in-page fix: "adverts" opens the card's advert
    // settings check (drawing the card first when it is past the page);
    // "observer" is the caller's (the observer page). Hash items are links.
    overview.addEventListener('click', function (e) {
      var b = e.target.closest('button.mm-att-link');
      if (!b) return;
      var kind = b.getAttribute('data-action'), key = b.getAttribute('data-key');
      if (kind === 'adverts') {
        var card = view.reveal(key);
        var rec = card && card.querySelector('.rec-adverts');
        if (!rec) return;
        rec.open = true;
        openRec.add(key);
        if (card.scrollIntoView) card.scrollIntoView({ block: 'center' });
        var sum = rec.querySelector('summary');
        if (sum) sum.focus({ preventScroll: true });
      } else if (on.action) on.action(kind, key, b);
    });

    function wireCard(card, key) {
      // #1076 M2 nit 2: a toggle queued before a rebuild lands on the old
      // check; carry it to the one that replaced it.
      var rec = card.querySelector('.rec-adverts');
      if (rec) {
        if (openRec.has(key)) rec.open = true;
        rec.addEventListener('toggle', function () {
          if (rec.open) openRec.add(key); else openRec.delete(key);
          if (!rec.isConnected) {
            // Found in the document, not this view's cards: the check that
            // replaced it may belong to a newer view (a Home re-render).
            var r2 = root.CSS && root.CSS.escape
              ? doc.querySelector('.my-node-card[data-key="' + root.CSS.escape(key) + '"] .rec-adverts') : null;
            if (r2 && r2.open !== rec.open) r2.open = rec.open;
          }
        });
      }
      var skip = function (t) { return t.closest('.mnc-remove') || t.closest('.mnc-btn') || t.closest('.mnc-evidence') || t.closest('.mnc-reach') || t.closest('.mnc-meter') || t.closest('.rec-adverts') || t.closest('[data-action="obs-score"]'); };
      card.addEventListener('click', function (e) {
        var rm = e.target.closest('.mnc-remove');
        if (rm) { e.stopPropagation(); if (on.remove) on.remove(key); return; }
        // #1303 M4: Copy short URL; the chips are links and need nothing.
        var b = e.target.closest('.mnc-btn, .mnc-tools button[data-action]');
        if (b) { e.stopPropagation(); if (on.action) on.action(b.getAttribute('data-action'), key, b); return; }
        if (skip(e.target)) return;
        if (on.open) on.open(key);
      });
      card.addEventListener('keydown', function (e) {
        // #2027: a nested button's own Enter/Space must not be swallowed.
        if (skip(e.target)) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (on.open) on.open(key); }
      });
    }

    // The strip and the attention groups are built once and updated in
    // place; each group's items are keyed by key + rule (review N2), and a
    // group past PAGE items draws the first PAGE plus "Show all" (DOM only:
    // a 200-node mesh can have 150+ items, review F4).
    var ov = null;
    var attShown = { primary: deps.viewState.PAGE, watched: deps.viewState.PAGE };
    function group(name) {
      var ul = el(doc, 'ul', 'mm-att-list');
      var more = btn(doc, 'btn btn-secondary mm-att-more', null, null, null);
      more.hidden = true;
      more.addEventListener('click', function () {
        var g = ov.groups[name];
        var first = g.drawn;
        attShown[name] = Infinity;
        if (last) drawOverview(last);
        // The button is gone: focus moves to the first item it revealed.
        var li = g.ul.children[first];
        var link = li && li.querySelector('.mm-att-link');
        if (link) link.focus();
      });
      return { ul: ul, more: more, items: new Map(), drawn: 0 };
    }
    function syncGroup(g, items, name, groupAttr) {
      g.ul.setAttribute('data-group', groupAttr);
      var limit = attShown[name];
      var keep = new Set(), want = [];
      for (var i = 0; i < items.length && i < limit; i++) {
        var it = items[i], id = it.key + '|' + it.rule, sig = itemSig(it);
        keep.add(id);
        var have = g.items.get(id);
        if (!have || have.sig !== sig) {
          var li = attentionItem(doc, it);
          if (have) {
            var hadFocus = have.el.contains(doc.activeElement);
            if (have.el.isConnected) have.el.replaceWith(li);
            if (hadFocus) { var a = li.querySelector('.mm-att-link'); if (a) a.focus({ preventScroll: true }); }
          }
          have = { el: li, sig: sig };
          g.items.set(id, have);
        }
        want.push(have.el);
      }
      // A focused item that is resolved (removed) hands focus to the item
      // now in its place, or to the group's title.
      var lostAt = -1;
      g.items.forEach(function (v, id) {
        if (keep.has(id)) return;
        if (lostAt < 0 && v.el.contains(doc.activeElement)) lostAt = Array.prototype.indexOf.call(g.ul.children, v.el);
        v.el.remove();
        g.items.delete(id);
      });
      place(doc, g.ul, null, want);
      if (lostAt >= 0) {
        var next = want[Math.min(lostAt, want.length - 1)];
        var to = next ? next.querySelector('.mm-att-link') : ov.title;
        if (to) to.focus({ preventScroll: true });
      }
      g.drawn = want.length;
      var rest = items.length - want.length;
      g.more.hidden = rest <= 0;
      if (rest > 0) setText(g.more, 'Show all ' + items.length + ' (' + rest + ' more)');
    }
    function overviewDom() {
      var box = el(doc, 'div', 'mm-overview-inner');
      var p = el(doc, 'p', 'mm-strip');
      p.setAttribute('data-testid', 'my-mesh-strip');
      var counts = el(doc, 'span', 'mm-strip-counts');
      var heard = el(doc, 'span', 'mm-strip-heard');
      p.append(counts, heard);
      box.appendChild(p);
      var sec = el(doc, 'div', 'mm-attention');
      var h = el(doc, 'h2', 'mm-attention-title');
      h.tabIndex = -1; // focus target when the last focused item goes
      var primary = group('primary');
      sec.append(h, primary.ul, primary.more);
      var d = el(doc, 'details', 'mm-watched');
      d.open = watchedOpen;
      var sum = el(doc, 'summary', 'mm-watched-summary');
      sum.appendChild(icon(doc, 'ph-caret-right', 'mm-watched-caret'));
      var sumText = el(doc, 'span');
      sum.appendChild(sumText);
      d.appendChild(sum);
      var watched = group('watched');
      var empty = el(doc, 'p', 'mm-att-empty');
      d.append(watched.ul, watched.more, empty);
      d.addEventListener('toggle', function () {
        if (watchedOpen === d.open) return;
        watchedOpen = d.open;
        if (on.watched) on.watched(d.open);
      });
      box.appendChild(sec);
      return { box: box, counts: counts, heard: heard, sec: sec, title: h, details: d, sumText: sumText, empty: empty,
        groups: { primary: primary, watched: watched } };
    }

    function drawOverview(model) {
      var A = deps.attention;
      var strip = A.strip(model.entries);
      var att = model.attention;
      var m = mode();
      if (!ov) ov = overviewDom();
      setText(ov.counts, A.stripParts(strip).join(' · '));
      setText(ov.heard, strip.lastHeardAt ? ' · last heard ' + deps.timeAgo(strip.lastHeardAt) : '');
      ov.heard.hidden = !strip.lastHeardAt;
      if (toggle) {
        Array.prototype.forEach.call(toggle.children, function (b) {
          var pressed = String(b.getAttribute('data-view') === m);
          if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
        });
      }
      // The List view shows its own attention markers and sorts by them, so
      // the attention section leaves the overview (it is kept, with its
      // keyed items, for the way back).
      if (m === 'list') {
        if (ov.sec.parentNode) ov.sec.remove();
      } else {
        if (ov.sec.parentNode !== ov.box) ov.box.appendChild(ov.sec);
        var n = att.owned.length;
        setText(ov.title, att.split
          ? (n ? 'Your nodes need attention (' + n + ')' : 'Your nodes: nothing needs attention')
          : (n ? 'Needs attention (' + n + ')' : 'Nothing needs attention'));
        syncGroup(ov.groups.primary, att.owned, 'primary', att.split ? 'owned' : 'all');
        ov.groups.primary.ul.hidden = !n;
        var showWatched = !!(att.split && model.watchedCount);
        if (showWatched) {
          setText(ov.sumText, 'Nodes you watch (' + att.watched.length + ')');
          syncGroup(ov.groups.watched, att.watched, 'watched', 'watched');
          ov.groups.watched.ul.hidden = !att.watched.length;
          ov.empty.hidden = !!att.watched.length;
          if (!att.watched.length) setText(ov.empty, 'Nothing needs attention on the ' + model.watchedCount + ' nodes you watch.');
          if (!ov.details.isConnected) ov.sec.appendChild(ov.details);
        } else if (ov.details.parentNode) ov.details.remove();
      }
      // The toggle and the strip box stay the same elements, so a tap on
      // the toggle keeps its focus.
      var kids = toggle ? [toggle, ov.box] : [ov.box];
      if (overview.childNodes.length !== kids.length || kids.some(function (k, i) { return overview.childNodes[i] !== k; })) {
        overview.replaceChildren.apply(overview, kids);
      }
      overview.hidden = false;
    }

    // One card, from the keyed map: reused while its inputs are equal.
    function cardOf(c) {
      var have = cards.get(c.key);
      if (have && have.sig === c.sig) return have.el;
      var card = buildCard(doc, c.model);
      wireCard(card, c.key);
      if (have) {
        // Keep the disclosures the user opened on the card being replaced.
        var oldEv = have.el.querySelector('.mnc-evidence');
        var newEv = card.querySelector('.mnc-evidence');
        if (oldEv && newEv && oldEv.open) newEv.open = true;
        var oldReach = have.el.querySelector('.mnc-reach');
        var newReach = card.querySelector('.mnc-reach');
        if (oldReach && newReach && oldReach.open) newReach.open = true;
        unwatchClip(have.el);
        if (have.el.isConnected) have.el.replaceWith(card);
      }
      cards.set(c.key, { el: card, sig: c.sig, model: c.model });
      return card;
    }
    // The List's expanded row: the same card element the grid draws.
    function cardFor(key) {
      if (!last) return null;
      for (var i = 0; i < last.cards.length; i++) if (last.cards[i].key === key) return cardOf(last.cards[i]);
      return null;
    }

    function drawAll(model) {
      drawOverview(model);
      var isList = mode() === 'list';
      if (listHost) listHost.hidden = !isList;
      grid.hidden = isList;
      // The strip widens with the table, so the two line up.
      overview.classList.toggle('is-list', isList);
      if (isList) listView().render(model);
      else drawCards(model);
    }

    // #1303 M5: the section titles above the first drawn card of each
    // section, kept and updated in place like the cards.
    var heads = {};
    function sectionHead(name, count) {
      var h = heads[name];
      if (!h) {
        h = heads[name] = el(doc, 'h2', 'my-nodes-section');
        h.setAttribute('data-section', name);
        h.setAttribute('data-testid', 'my-nodes-section');
      }
      setText(h, (name === 'owned' ? 'Your nodes (' : 'Nodes you watch (') + count + ')');
      return h;
    }

    function drawCards(model) {
      var page = deps.viewState.page(model.cards, shown);
      var want = [];
      var keep = new Set();
      var sec = model.sections || {};
      var headsWanted = {};
      page.visible.forEach(function (c) {
        keep.add(c.key);
        var name = sec.split ? c.model.section : null;
        if (name && !headsWanted[name]) {
          headsWanted[name] = true;
          want.push(sectionHead(name, sec[name]));
        }
        want.push(cardOf(c));
      });
      Object.keys(heads).forEach(function (name) { if (!headsWanted[name] && heads[name].isConnected) heads[name].remove(); });
      // Every drawn card is (re)checked after this render's layout, the
      // reused ones too: a name can clip later without its line resizing.
      want.forEach(watchClip);
      cards.forEach(function (v, k) {
        if (!keep.has(k)) { unwatchClip(v.el); if (v.el.isConnected) v.el.remove(); cards.delete(k); }
      });
      // The loading line of the first render goes.
      var loading = grid.querySelector('.my-nodes-loading');
      if (loading) loading.remove();
      // #262: an unavailable observer list is reported once for the grid.
      if (!model.observersAvailable) {
        if (!notice) {
          notice = el(doc, 'div', 'my-nodes-observer-notice');
          notice.setAttribute('role', 'status');
          notice.appendChild(icon(doc, 'ph-warning'));
          notice.appendChild(doc.createTextNode(' ' + deps.observers.UNAVAILABLE_NOTICE));
        }
        if (grid.firstChild !== notice) grid.insertBefore(notice, grid.firstChild);
      } else if (notice) { notice.remove(); notice = null; }
      // Keyed placement: move a card only when it is not already in place;
      // new cards go in as one fragment.
      place(doc, grid, notice, want);
      page.visible.forEach(function (c) { mountTools(cards.get(c.key)); });
      if (page.more) {
        if (!more) {
          more = el(doc, 'div', 'my-nodes-more');
          var b = el(doc, 'button', 'btn btn-secondary my-nodes-more-btn');
          b.type = 'button';
          b.id = 'myNodesMore';
          b.setAttribute('data-testid', 'my-nodes-more');
          b.addEventListener('click', function () { shown += deps.viewState.PAGE; if (last) drawCards(last); if (on.more) on.more(); });
          more.appendChild(b);
        }
        var label = 'Show more (' + page.more + ' more)';
        if (more.firstChild.textContent !== label) more.firstChild.textContent = label;
        if (grid.lastChild !== more) grid.appendChild(more);
      } else if (more) { more.remove(); more = null; }
      fillSlots();
    }

    // #1183 M3 / #1197 M4: each drawn observer card's Score and "Placed
    // from" rows, from the answers given to setScores / setPlacements (one
    // bulk request each per render). A card is filled once; a reused card
    // keeps what it shows. One Map lookup per card.
    var scores = null, placements = null;
    function fillSlots() {
      cards.forEach(function (v, key) {
        var o = v.model.observer;
        if (!o || !v.el.isConnected) return;
        if (scores && !v.scored) { v.scored = true; fillScore(v.el, key, o, scores.get(o.id)); }
        if (placements && !v.placed) { v.placed = true; fillPlaced(v.el, o, placements); }
      });
    }
    function fillScore(card, key, observer, result) {
      var O = deps.observers, U = deps.scoreUI;
      var slot = card.querySelector('[data-mnc-score-slot]');
      if (!slot) return;
      slot.removeAttribute('aria-busy');
      if (!U || !result) { slot.textContent = O.UNKNOWN_VALUE; return; }
      // The Observers list's cell: the number, the band and the bar, no
      // observer text; a click, tap, Enter or Space opens its breakdown.
      slot.innerHTML = U.cellHtml(result);
      var cell = slot.querySelector('[data-action="obs-score"]');
      if (!cell) return;
      var refind = function () {
        var c = cards.get(key);
        return c ? c.el.querySelector('[data-mnc-score-slot] [data-action="obs-score"]') : null;
      };
      var open = function (e) { e.stopPropagation(); e.preventDefault(); U.openBreakdown(cell, observer, result, refind); };
      cell.addEventListener('click', open);
      cell.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') open(e); });
    }
    function fillPlaced(card, observer, sets) {
      var P = deps.position;
      var slot = card.querySelector('[data-mnc-placed-slot]');
      var text = slot && P ? P.placedFromText(sets.get(String(observer.id).toLowerCase())) : '';
      if (!text) return;
      slot.replaceChildren(el(doc, 'strong', null, deps.observers.PLACED_FROM_ROW_LABEL), doc.createTextNode(' '),
        el(doc, 'span', 'mnc-observer-placed-names', text));
      slot.hidden = false;
    }

    // #351 R1: show "Full names" where a preview name is clipped. The check
    // reads layout, so it runs where layout is already done: in a
    // ResizeObserver callback for each new card's observers line, never in
    // the render (review F4: no forced layout). It keeps watching while the
    // button is hidden, so a narrower viewport later reveals it too. All
    // reads happen before any write.
    var clipObserver = null;
    function clipped(line) {
      return Array.prototype.some.call(line.querySelectorAll('.mnc-observer-name'), function (n) { return n.scrollWidth > n.clientWidth; });
    }
    function revealClipped(lines) {
      var hit = lines.filter(function (line) { return line.isConnected && clipped(line); });
      hit.forEach(function (line) {
        var b = line.querySelector('.mnc-view-all');
        if (b) b.hidden = false;
        if (clipObserver) clipObserver.unobserve(line);
      });
    }
    function unwatchClip(card) {
      var line = clipObserver && card.querySelector('.mnc-observers');
      if (line) clipObserver.unobserve(line);
    }
    function watchClip(card) {
      var b = card.querySelector('.mnc-view-all[hidden]');
      if (!b) return;
      if (!clipObserver && typeof root.ResizeObserver === 'function') {
        clipObserver = new root.ResizeObserver(function (entries) {
          revealClipped(entries.map(function (e) { return e.target; }));
        });
        // A web font that lands later can clip a name: check once more then.
        if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(function () { cards.forEach(function (v) { watchClip(v.el); }); });
      }
      // observe() reports once after the next layout, so re-observing is a
      // fresh check with no forced layout.
      if (clipObserver) { clipObserver.unobserve(b.parentElement); clipObserver.observe(b.parentElement); }
      else if (root.requestAnimationFrame) root.requestAnimationFrame(function () { revealClipped([b.parentElement]); });
    }

    var view = {
      /** render(model): model from buildModel. */
      render: function (model) {
        last = model;
        // A new render's cards wait for ITS scores and placements: a card
        // built now must not be filled (and marked done) from the previous
        // render's answers, which may not know it (review F1).
        scores = null;
        placements = null;
        drawAll(model);
      },
      /** Redraw the strip and attention list (e.g. scores landed), and the
       *  List rows when the List is shown (their Score column). */
      renderOverview: function (model) {
        last = model;
        drawOverview(model);
        if (mode() === 'list') listView().render(model);
      },
      /** #1303 M3: the toggle (and home.js) switch the view. */
      setView: function (v) {
        v = v === 'list' ? 'list' : 'overview';
        if (state.view === v) return;
        state.view = v;
        if (on.view) on.view(v);
        if (last) drawAll(last);
      },
      /** #1303 M6: the trend columns to hide (MyMeshSettings.hiddenColumns). */
      setHidden: function (ids) {
        hiddenCols = Array.isArray(ids) ? ids.slice() : [];
        if (list) list.setHidden(hiddenCols);
      },
      /** The width crossed the List breakpoint. */
      setWide: function (w) {
        w = !!w;
        if (wide === w) return;
        wide = w;
        if (last) drawAll(last);
      },
      mode: function () { return mode(); },
      list: function () { return list; },
      /** Make sure key's card is drawn (paging), then return it. */
      reveal: function (key) {
        if (!last) return null;
        var idx = last.cards.findIndex(function (c) { return c.key === key; });
        if (idx < 0) return null;
        if (idx >= shown) { shown = Math.ceil((idx + 1) / deps.viewState.PAGE) * deps.viewState.PAGE; drawCards(last); }
        var c = cards.get(key);
        return c ? c.el : null;
      },
      card: function (key) { var c = cards.get(key); return c ? c.el : null; },
      setScores: function (m) { scores = m || new Map(); fillSlots(); },
      setPlacements: function (m) { placements = m || new Map(); fillSlots(); },
      cardCount: function () { return cards.size; }
    };
    return view;
  }

  /**
   * buildModel(input, deps) -> the render model. input:
   *   myNodes: MyNodes.list() ({pubkey, name}) in display order;
   *   summary: the POST answer, or null when it failed;
   *   observerIndex: MyMeshObservers.index(...);
   *   recCfg: RecommendedAdverts.config(...) or null;
   *   linkFor(key): the account's link or null;
   *   scores: Map(observer id -> score result) or null;
   *   skipped: requestKeys(...).skipped (keys left out of the request);
   *   keyLimit: the max given to requestKeys (for the card's text);
   *   nowMs: the clock for the status rule (default: now; tests pin it);
   *   floors: the attention floors { skewFloor, scoreFloor } (#1303 M6;
   *     none: the built-ins).
   * Every node's entry, attention items and card model are derived here
   * once: O(N) with one Map lookup per node.
   */
  function buildModel(input, deps) {
    var byKey = new Map();
    var nodes = input.summary && Array.isArray(input.summary.nodes) ? input.summary.nodes : [];
    nodes.forEach(function (s) { if (s && s.key) byKey.set(String(s.key).toLowerCase(), s); });
    var failed = !input.summary;
    var skipped = input.skipped || new Map();
    var evDeps = input.nowMs == null ? undefined : { nowMs: input.nowMs };
    var idx = input.observerIndex;
    var entries = [], list = [], watchedCount = 0;
    (input.myNodes || []).forEach(function (mn) {
      var key = keyOf(mn).toLowerCase();
      var s = byKey.get(key) || { key: key, found: false };
      var observer = idx ? deps.observers.match(idx, key) : null;
      var reportedAt = idx ? deps.observers.reportedAt(idx, key) : undefined;
      var verdict = s.found ? deps.recommended.verdict(s.advertIntervals, input.recCfg, s.role, s.advertRouteBackfill) : null;
      var result = observer && input.scores ? input.scores.get(observer.id) : null;
      var link = input.linkFor ? input.linkFor(key) : null;
      var entry = deps.attention.entryOf(s, {
        name: mn.name, observerReportedAt: reportedAt, advertVerdict: verdict,
        score: result ? result.score : null, link: link
      }, evDeps);
      // review F2: a node whose data did not come is "could not load" in
      // the strip, never "not heard yet".
      var loadError = skipped.get(key) || (failed ? 'failed' : '');
      if (loadError) entry.loadError = loadError;
      if (!(s.found && s.name) && !mn.name) entry.name = deps.truncate(keyOf(mn), 12);
      // The card, its data-key and its attention items keep the key as My
      // nodes stores it (an observer id added upper-case stays so, as the
      // old card had it); lookups above are case-insensitive.
      entry.key = keyOf(mn);
      if (!link) watchedCount++;
      entries.push(entry);
      var C = deps.completeness;
      var model = cardModel(entry, s, { ev: entry.evidence, observer: observer, verdict: verdict, failed: failed,
        loadError: skipped.get(key) || '', keyLimit: input.keyLimit,
        hears: deps.reach && s.found ? deps.reach.hearers(s, idx, deps) : [],
        tier: entry.tier,
        meter: link && s.found && C ? C.compute(C.fromSummary(s.station)) : null }, deps);
      model.owned = !!link;
      list.push(cardRef(entry.key, model));
    });
    // #1303 M6: the viewer's floors (MyMeshSettings.floors). The cards do
    // not read them, so a floor change redraws the attention list only.
    var attention = deps.attention.build(entries, input.floors);
    // #1303 M5: with a split (the viewer owns at least one, Q4) the cards
    // come in two sections, "Your nodes" then "Nodes you watch", each in
    // My nodes order. A stable partition: O(N).
    var sections = { split: !!attention.split, owned: 0, watched: 0 };
    if (sections.split) {
      var owned = [], watched = [];
      list.forEach(function (ref) {
        ref.model.section = ref.model.owned ? 'owned' : 'watched';
        (ref.model.owned ? owned : watched).push(ref);
      });
      sections.owned = owned.length;
      sections.watched = watched.length;
      list = owned.concat(watched);
    }
    return {
      entries: entries,
      attention: attention,
      cards: list,
      sections: sections,
      watchedCount: attention.split ? watchedCount : 0,
      observersAvailable: !idx || idx.available !== false
    };
  }

  root.MyMeshOverview = {
    create: create, buildModel: buildModel, directRows: directRows, snrRows: snrRows, cardSig: cardSig, requestKeys: requestKeys,
    // #1303 M3: the pieces the List rows share with the cards; stableSig
    // is cardSig's clock-free summary entry (the rows' reuse, review F1).
    parts: { el: el, icon: icon, statusDot: statusDot, ownerBadge: ownerBadge, stableSig: stableSig }
  };
})(typeof window !== 'undefined' ? window : this);
