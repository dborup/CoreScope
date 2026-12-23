/* === CoreScope — node-reach.js ===
   Standalone per-node "Reach" page: importance stats + a map of the node's
   bidirectional RF links + a link table. Registered as page 'node-reach'
   (route #/nodes/<pubkey>/reach), mirroring node-analytics.js. */
'use strict';
(function () {
  var qmap = null;       // map controller from NodeReachMap.render (built once per load)
  var current = null;
  var loadGen = 0;       // bumped per load + on destroy; guards against in-flight races
  var DEFAULT_DAYS = 7;  // single JS source for the default window (mirrors the server default)
  var coverageOn = false; // mobile-client RX coverage hex layer (deep-linked ?coverage=1)
  var covHandle = null;   // handle from NodeReachCoverage.addLayer (off() to remove)

  // setCoverageHash reflects the coverage toggle in the URL hash without
  // re-triggering the router (history.replaceState, not location.hash =).
  function setCoverageHash(on) {
    var h = location.hash.replace(/([?&])coverage=1/, '$1').replace(/[?&]$/, '');
    if (on) { h += (h.indexOf('?') >= 0 ? '&' : '?') + 'coverage=1'; }
    try { history.replaceState(null, '', h || location.pathname + location.search); } catch (e) {}
  }

  // Single source of the bottleneck tiers: colour + threshold + colour-blind
  // glyph + legend text. The map legend and the table both read from this.
  // A one-way link has bottleneck 0 (one direction is 0) — its own tier so it
  // reads as "no two-way", not as a poor two-way (which would be red/weak).
  var TIERS = [
    { min: 300, label: 'strong', varName: '--link-strong', glyph: '●●●', legend: 'strong (≥300)' },
    { min: 100, label: 'medium', varName: '--link-medium', glyph: '●●', legend: 'medium (100–299)' },
    { min: 1, label: 'weak', varName: '--link-weak', glyph: '●', legend: 'weak (<100)' },
    { min: 0, label: 'one-way', varName: '--link-oneway', glyph: '○', legend: 'one-way (no two-way)' }
  ];
  function tierOf(b) {
    for (var i = 0; i < TIERS.length; i++) {
      if (b >= TIERS[i].min) return TIERS[i];
    }
    return TIERS[TIERS.length - 1];
  }

  function statCard(label, value, descShort, descFull) {
    return '<div class="analytics-stat-card" title="' + escapeHtml(descFull) + '">' +
      '<div class="analytics-stat-label">' + escapeHtml(label) + '</div>' +
      '<div class="analytics-stat-value">' + escapeHtml(String(value)) + '</div>' +
      '<div class="analytics-stat-desc">' + escapeHtml(descShort) + '</div></div>';
  }

  // Rank card: one snapshot with the leaderboard (#/reach-rank), so the same
  // placement and total show on both. rank_status distinguishes a placed node
  // from one outside the ranked population and from a failed snapshot read.
  function rankValue(imp) {
    if (imp.rank_status === 'ranked') return '#' + imp.degree_rank + ' / ' + imp.nodes_with_edges;
    if (imp.rank_status === 'unavailable') return '—';
    return 'Not ranked';
  }

  function rankCard(imp) {
    var desc = imp.rank_status === 'unavailable' ? 'Rank unavailable' : 'Rank by neighbour count';
    return '<div class="analytics-stat-card" title="' + escapeHtml('Rank by all-time neighbour count among ranked nodes. #1 = most neighbours; equal counts share a placement. Historical neighbour count — not a measure of radio quality or range.') + '">' +
      '<div class="analytics-stat-label">Rank</div>' +
      '<div class="analytics-stat-value">' + escapeHtml(rankValue(imp)) + '</div>' +
      '<div class="analytics-stat-desc">' + escapeHtml(desc) + '</div>' +
      '<a class="nq-link nq-rank-link nq-noprint" href="#/reach-rank">View leaderboard</a></div>';
  }

  // positionHtml renders the all-time "Network position" cards (neighbours +
  // rank). They come from neighbor_edges, not from path tokens, so they show
  // for every node — including one without a reliable path-hash token.
  function positionHtml(imp) {
    return '<div class="nq-group-h">Network position (all-time)</div>' +
      '<div class="analytics-stats">' +
      statCard('Neighbours', imp.rank_status === 'unavailable' ? '—' : imp.neighbor_degree, 'All-time distinct neighbours',
        'Distinct neighbours in the all-time neighbour graph (advert first-hop + observer last-hop, geo-filtered).') +
      rankCard(imp) +
      '</div>';
  }

  function linkRow(i, l) {
    var dist = l.distance_km != null ? Number(l.distance_km).toFixed(1) : '—';
    var dir = l.bidir ? '' : (l.we_hear > 0 ? 'incoming' : 'outgoing');
    var href = '#/nodes/' + encodeURIComponent(l.pubkey);
    var t = tierOf(l.bottleneck);
    return '<tr' + (l.bidir ? '' : ' class="nq-oneway"') + '>' +
      '<td class="nq-num">' + i + '</td>' +
      '<td><a href="' + href + '" class="nq-link">' + escapeHtml(l.name || l.pubkey.slice(0, 8)) + '</a>' +
      (dir ? ' <span class="nq-dir">' + dir + '</span>' : '') + '</td>' +
      '<td class="nq-n">' + l.we_hear + '</td>' +
      '<td class="nq-n">' + l.they_hear + '</td>' +
      '<td class="nq-n" title="' + t.label + '"><span class="nq-tier" style="color:var(' + t.varName + ')">' + l.bottleneck +
      '</span><span class="nq-tier-glyph" style="color:var(' + t.varName + ')">' + t.glyph + '</span></td>' +
      '<td class="nq-n">' + dist + '</td></tr>';
  }

  function dayBtn(d, cur, label) {
    var on = d === cur;
    return '<button data-days="' + d + '" aria-pressed="' + (on ? 'true' : 'false') + '"' +
      (on ? ' class="active"' : '') + '>' + label + '</button>';
  }

  function headerHtml(n, nodeName, days) {
    return '<div class="nq-head">' +
      '<a class="nq-back" href="#/nodes/' + encodeURIComponent(n.pubkey) + '" aria-label="Back to ' + nodeName + ' detail">← Back to ' + nodeName + '</a>' +
      '<h2 class="nq-title">' + nodeName + ' — Reach</h2>' +
      '<div class="nq-sub">' + escapeHtml(n.role || 'Unknown role') + ' · two-way RF link reach</div>' +
      '<div class="nq-note">Reliable by design: built only from path hashes that match <b>one node</b>. Short 1-byte hashes usually match several nodes and are then left out, so the links shown are trustworthy.</div>' +
      '<div class="analytics-time-range nq-noprint" id="nqDays" style="margin-top:8px">' +
      dayBtn(1, days, '24h') + dayBtn(7, days, '7d') + dayBtn(14, days, '14d') + dayBtn(30, days, '30d') +
      '</div></div>';
  }

  function wireTimeRange(container, pubkey) {
    var bar = container.querySelector('#nqDays');
    if (!bar) return;
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-days]');
      if (b) load(container, pubkey, parseInt(b.getAttribute('data-days'), 10), false);
    });
  }

  function printReport() {
    // Leaflet only renders tiles for the on-screen size; on a wide screen the
    // printed page is narrower and the right half is clipped. Resize the map to
    // the print width (single source: --nq-print-width) and invalidate first.
    var mapEl = document.getElementById('nqMap');
    if (qmap && qmap.map && mapEl) {
      var pw = getComputedStyle(document.documentElement).getPropertyValue('--nq-print-width').trim() || '680px';
      mapEl.style.width = pw;
      qmap.map.invalidateSize();
      try { qmap.map.fitBounds(qmap.bounds, { padding: [20, 20] }); } catch (e) {}
      // Wait for layout to settle (two animation frames) instead of a fixed
      // sleep that races the browser reflow.
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          window.print();
          mapEl.style.width = '';
          qmap.map.invalidateSize();
          try { qmap.map.fitBounds(qmap.bounds, { padding: [30, 30] }); } catch (e) {}
        });
      });
    } else {
      window.print();
    }
  }

  // #530: the Reach GET answers 429 when the server's admission limit is hit.
  // The Reach view alone retries it (api() never replays a 429): it honours a
  // positive numeric Retry-After, else waits RETRY_FALLBACK_S, never longer
  // than RETRY_CAP_S, and gives up after RETRY_MAX retries (1 + 5 requests).
  var RETRY_FALLBACK_S = 2;
  var RETRY_CAP_S = 30;
  var RETRY_MAX = 5;

  // Retry-After header value -> wait in ms. Delta-seconds only (integer or
  // decimal); anything else, including an HTTP-date, takes the fallback.
  function parseRetryAfter(raw) {
    var s = RETRY_FALLBACK_S;
    if (typeof raw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(raw)) {
      var v = parseFloat(raw);
      if (v > 0) s = v;
    }
    return Math.min(s, RETRY_CAP_S) * 1000;
  }

  // One pending wait at a time (only the current load waits). cancelWait()
  // ends it early, resolving false, so a superseded load never fires again.
  var waitTimer = null;
  var waitResolve = null;
  function sleep(ms) {
    return new Promise(function (resolve) {
      waitResolve = resolve;
      waitTimer = setTimeout(function () { waitTimer = null; waitResolve = null; resolve(true); }, ms);
    });
  }
  function cancelWait() {
    if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
    if (waitResolve) { var r = waitResolve; waitResolve = null; r(false); }
  }

  // fetchFn() -> Promise. Retries only an HTTP 429 rejection. Resolves
  // {cancelled:true} as soon as opts.isCurrent() turns false (during a wait or
  // when a request settles late), so the caller drops the result silently.
  // opts: isCurrent(), sleep(ms) -> Promise<bool elapsed>, onBusy({attempt,max,delayMs}).
  async function fetchWithRetry(fetchFn, opts) {
    for (var attempt = 0; ; attempt++) {
      var data;
      try {
        data = await fetchFn();
      } catch (e) {
        if (!opts.isCurrent()) return { cancelled: true };
        if (!e || e.status !== 429 || attempt >= RETRY_MAX) throw e;
        var delayMs = parseRetryAfter(e.retryAfter);
        opts.onBusy({ attempt: attempt + 1, max: RETRY_MAX, delayMs: delayMs });
        if (!(await opts.sleep(delayMs)) || !opts.isCurrent()) return { cancelled: true };
        continue;
      }
      if (!opts.isCurrent()) return { cancelled: true };
      return data;
    }
  }

  function clearBusy(container) {
    var old = container.querySelector('.nq-busy');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  // Busy/retrying status. First paint swaps the loader text; a window change
  // keeps the current report and puts the status above it.
  function showBusy(container, info) {
    var text = 'Server busy — retrying in ' + Math.ceil(info.delayMs / 1000) + 's (retry ' +
      info.attempt + ' of ' + info.max + ')…';
    var el = container.querySelector('.nq-busy');
    if (!el) {
      el = document.createElement('div');
      el.className = 'nq-busy';
      el.setAttribute('role', 'status');
      var report = container.querySelector('#nq-report');
      if (report) report.insertBefore(el, report.firstChild);
      else { container.textContent = ''; el.className = 'nq-load nq-busy'; container.appendChild(el); }
    }
    el.textContent = text;
  }

  function busyErrorHtml() {
    return '<div id="nq-report"><div class="nq-error">Reach is busy right now — the server limited this request. ' +
      'Please try again in a minute.<br><button class="btn-primary nq-retry-btn" id="nqRetryBtn">Try again</button></div></div>';
  }

  // isInitial=true shows the centred loader (first paint); time-range changes
  // pass false so the current report stays on screen until the swap (no flash).
  async function load(container, pubkey, days, isInitial) {
    var myGen = ++loadGen;
    cancelWait(); // a wait belonging to an older load ends now
    clearBusy(container);
    // Wait for server config so the coverage flag (read just below and in the
    // actions bar markup) is populated even on a direct land on this route — a
    // race that otherwise hides the coverage toggle (#13).
    try { await window.MeshConfigReady; } catch (e) {}
    if (myGen !== loadGen) return; // superseded by a newer load while waiting
    current = { pubkey: pubkey, days: days };
    coverageOn = window.MC_CLIENT_RX_COVERAGE === true && (typeof getHashParams === 'function' && getHashParams().get('coverage') === '1');
    if (covHandle) { try { covHandle.off(); } catch (e) {} covHandle = null; }
    if (qmap) { qmap.destroy(); qmap = null; }
    if (isInitial) {
      container.innerHTML = '<div class="nq-load">Loading reach…</div>';
    }

    var d;
    try {
      d = await fetchWithRetry(function () {
        return api('/nodes/' + encodeURIComponent(pubkey) + '/reach?days=' + days, { ttl: 30000 });
      }, {
        isCurrent: function () { return myGen === loadGen; },
        sleep: sleep,
        onBusy: function (info) { showBusy(container, info); }
      });
    } catch (e) {
      if (myGen !== loadGen) return; // superseded or destroyed mid-flight
      if (e && e.status === 429) {
        container.innerHTML = busyErrorHtml();
        document.getElementById('nqRetryBtn').addEventListener('click', function () { load(container, pubkey, days, true); });
        return;
      }
      container.innerHTML = '<div id="nq-report"><div class="nq-error">Failed to load reach: ' + escapeHtml(e.message) + '</div></div>';
      return;
    }
    if (d && d.cancelled) return; // superseded or destroyed (#530)
    if (myGen !== loadGen) return; // a newer load (or destroy) won the race
    current.data = d;
    var n = d.node;
    if (window.PageTitle) window.PageTitle.setEntity(n.name || n.pubkey.slice(0, 12), titleVisit);
    var nodeName = escapeHtml(n.name || n.pubkey.slice(0, 12));
    var imp = d.importance || {};
    var twoWay = d.links.filter(function (l) { return l.bidir; });

    if (!d.reliable_tokens || d.reliable_tokens.length === 0) {
      // nodeName is already escaped; build then assign (keeps it off the
      // innerHTML line for the XSS-sink gate, like statsHtml below).
      var emptyHtml = '<div id="nq-report">' + headerHtml(n, nodeName, days) +
        '<div class="nq-body">' + positionHtml(imp) + '</div>' +
        '<div class="nq-msg">This node has no unique 1–3 byte prefix, so it cannot be reliably identified in paths — no link data available.</div></div>';
      container.innerHTML = emptyHtml;
      wireTimeRange(container, pubkey);
      return;
    }

    var truncated = d.window.truncated === true;
    var scanNote = truncated ? '<div class="nq-partial" role="status"><strong>Partial results.</strong> ' +
      'The scan limit was reached. ' +
      (d.window.newest_first === true ? 'Counts cover only the most recent matching observations scanned. ' : 'Counts cover only the observations scanned. ') +
      'Other links or the reverse direction of a one-way link may be missing. ' +
      'The all-time neighbour count and rank come from a separate network snapshot.' +
      (days > 1 ? ' Try a shorter period.' : '') + '</div>' : '';

    var statsHtml = headerHtml(n, nodeName, days) +
      '<div class="nq-body">' +
      positionHtml(imp) +
      '<div class="nq-group-h">Last ' + d.window.days + ' days</div>' + scanNote +
      '<div class="analytics-stats">' +
      statCard('Links', d.links.length, 'Neighbours seen this window',
        'Distinct direct neighbours seen in paths this window (any direction).') +
      statCard('Two-way', imp.bidirectional_links, 'Heard both directions',
        'Neighbours heard in BOTH directions — stable links. Counts mid-path adjacency, so can exceed all-time Neighbours.') +
      statCard('Relay obs', imp.relay_observations, 'Times seen in a path',
        'Observations where this node appears anywhere in the path (its relay throughput).') +
      statCard('Direct observers', imp.direct_observers, 'Heard it at 0 hops',
        'Stations that received this node directly, at 0 hops.') +
      '</div>';

    // Identifiable, but no path adjacency observed in this window.
    if (!d.links.length) {
      var emptyMessage = truncated ? 'No RF links were found in the observations scanned.' :
        'No observed RF links in the last ' + d.window.days +
        ' days — this node advertises but hasn’t been seen relaying traffic (or no observers captured it). Try a longer window.';
      container.innerHTML = '<div id="nq-report">' + statsHtml +
        '<div class="nq-empty">' + emptyMessage + '</div></div></div>';
      wireTimeRange(container, pubkey);
      return;
    }

    container.innerHTML = '<div id="nq-report">' + statsHtml +
      '<div class="nq-actions nq-noprint">' +
      '<fieldset class="nq-filter"><legend>Show one-way links</legend>' +
      '<label for="nqIncoming"><input type="checkbox" id="nqIncoming"> incoming <span class="nq-dir">(we hear them)</span></label>' +
      '<label for="nqOutgoing"><input type="checkbox" id="nqOutgoing"> outgoing <span class="nq-dir">(they hear us)</span></label>' +
      '</fieldset>' +
      (window.MC_CLIENT_RX_COVERAGE ? '<label for="nqCoverage"><input type="checkbox" id="nqCoverage"' + (coverageOn ? ' checked' : '') + '> coverage <span class="nq-dir">(where clients heard it)</span></label>' : '') +
      '<span id="nqCount" class="nq-count" aria-live="polite"></span>' +
      '<button id="nqPrintBtn" class="btn-primary nq-print-btn">Print / PDF</button>' +
      '</div>' +
      (window.MC_CLIENT_RX_COVERAGE ? '<div class="nq-cov-legend nq-noprint' + (coverageOn ? '' : ' is-hidden') + '" id="nqCovLegend">' +
      '<span><i style="background:var(--nq-cov-strong)"></i>strong</span>' +
      '<span><i style="background:var(--nq-cov-mid)"></i>medium</span>' +
      '<span><i style="background:var(--nq-cov-weak)"></i>weak</span>' +
      '<span><i style="background:var(--nq-cov-grey)"></i>no signal</span>' +
      '</div>' : '') +
      '<div id="nqNoGps" class="nq-nogps"></div>' +
      '<div id="nqMap" class="nq-map"></div>' +
      '<table class="nq-table"><thead><tr><th>#</th><th>Neighbour</th><th>we hear</th>' +
      '<th>they hear us</th><th title="smaller of we-hear / they-hear — gates two-way stability">bottleneck</th>' +
      '<th>distance (km)</th></tr></thead><tbody id="nqRows"></tbody></table>' +
      '</div></div>';

    // Build the map ONCE; toggles update the link layer in place (no flicker).
    if (window.NodeReachMap && n.lat != null) {
      qmap = window.NodeReachMap.render('nqMap', n, TIERS);
    }

    var lastList = []; // most recent filtered link list (so the coverage toggle can restore lines)
    // Two-way links are always shown; the two checkboxes add the asymmetric ones.
    function paint() {
      var inc = document.getElementById('nqIncoming').checked;
      var out = document.getElementById('nqOutgoing').checked;
      var list = d.links.filter(function (l) {
        if (l.bidir) return true;
        var weOnly = l.we_hear > 0 && l.they_hear === 0;
        return (inc && weOnly) || (out && !weOnly);
      }).sort(function (a, b) {
        return (b.bidir - a.bidir) || (b.bottleneck - a.bottleneck) ||
          ((b.we_hear + b.they_hear) - (a.we_hear + a.they_hear));
      });
      document.getElementById('nqRows').innerHTML = list.map(function (l, i) { return linkRow(i + 1, l); }).join('');
      document.getElementById('nqCount').textContent =
        'showing ' + list.length + ' of ' + d.links.length + ' (' + twoWay.length + ' two-way)';
      var noGps = list.filter(function (l) { return l.lat == null || l.lon == null; }).length;
      document.getElementById('nqNoGps').textContent =
        noGps ? noGps + ' link' + (noGps === 1 ? '' : 's') + ' have no location and are not drawn on the map.' : '';
      lastList = list;
      if (qmap) qmap.setLinks(coverageOn ? [] : list);
    }
    paint();
    document.getElementById('nqIncoming').addEventListener('change', paint);
    document.getElementById('nqOutgoing').addEventListener('change', paint);
    document.getElementById('nqPrintBtn').addEventListener('click', printReport);

    // Coverage overlay (fork): toggles the mobile-client RX hex layer in place and
    // hides the link lines under it (declutter) — the table still lists every link.
    var covLegend = document.getElementById('nqCovLegend');
    function applyCoverage() {
      if (covLegend) covLegend.classList.toggle('is-hidden', !coverageOn);
      if (coverageOn) {
        if (qmap && window.NodeReachCoverage && !covHandle) covHandle = window.NodeReachCoverage.addLayer(qmap.map, pubkey);
      } else if (covHandle) {
        try { covHandle.off(); } catch (e) {}
        covHandle = null;
      }
      if (qmap) qmap.setLinks(coverageOn ? [] : lastList);
    }
    var covCb = document.getElementById('nqCoverage');
    if (covCb) covCb.addEventListener('change', function (e) {
      coverageOn = e.target.checked;
      setCoverageHash(coverageOn);
      applyCoverage();
    });
    if (coverageOn) applyCoverage(); // deep-linked ?coverage=1: add layer + hide lines now

    wireTimeRange(container, pubkey);
  }

  var titleVisit = -1; // PageTitle token of the current visit (#563)

  function init(container, routeParam) {
    titleVisit = window.PageTitle ? window.PageTitle.visit() : -1;
    if (!routeParam || !routeParam.endsWith('/reach')) {
      container.innerHTML = '<div class="nq-load">Invalid reach URL</div>';
      return;
    }
    load(container, routeParam.slice(0, -'/reach'.length), DEFAULT_DAYS, true);
  }

  function destroy() {
    loadGen++; // invalidate any in-flight load so it won't mutate a foreign container
    cancelWait();
    if (covHandle) { try { covHandle.off(); } catch (e) {} covHandle = null; }
    if (qmap) { qmap.destroy(); qmap = null; }
    current = null;
  }

  registerPage('node-reach', { init: init, destroy: destroy });

  // Pure helpers, exposed for test-reach-rank.js (vm sandbox).
  window.NodeReach = {
    rankValue: rankValue, positionHtml: positionHtml,
    parseRetryAfter: parseRetryAfter, fetchWithRetry: fetchWithRetry, sleep: sleep, cancelWait: cancelWait
  };
})();
