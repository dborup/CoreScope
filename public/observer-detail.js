/* === CoreScope — observer-detail.js === */
'use strict';

// Issue #1478 — naive-clock banner for observer detail page.
// Exposed as a window global so a jsdom-style test can call it directly.
// Returns the banner HTML when clock_naive is true, or "" when clean.
window.ObserverDetailNaiveBanner = {
  render: function (obs) {
    if (!obs || obs.clock_naive !== true) return '';
    var sec = Number(obs.clock_skew_seconds || 0);
    var absSec = Math.abs(sec);
    var magnitude;
    if (absSec >= 3600) {
      magnitude = (absSec / 3600).toFixed(absSec >= 36000 ? 0 : 1) + 'h';
    } else if (absSec >= 60) {
      magnitude = Math.round(absSec / 60) + 'm';
    } else {
      magnitude = absSec + 's';
    }
    var dir = sec < 0 ? 'behind' : 'ahead of';
    var count = Number(obs.clock_skew_count_24h || 0);
    var lastAt = obs.clock_last_naive_at ? new Date(obs.clock_last_naive_at).toLocaleString() : '';
    // Neutral inline notice (toned down from the original alert card per #1478 follow-up).
    // clock_naive / clamped kept in code comments only — not shown to operators.
    return '<div class="obs-clock-naive-banner" role="note" style="'
      + 'padding:6px 10px;margin-bottom:12px;font-size:13px;line-height:1.4;'
      + 'color:var(--text-muted, #666)">'
      + 'Observer clock is currently <strong>' + magnitude + ' ' + dir + ' UTC</strong>; '
      + 'rxTime is normalized to ingest time.'
      + (count > 0 ? ' (' + count + ' occurrence' + (count === 1 ? '' : 's') + ' in 24 h)' : '')
      + ' <details style="display:inline;font-size:12px"><summary>How to fix</summary>'
      + '<span style="display:block;margin-top:4px">'
      + 'Set the observer host clock to UTC, or emit Z-suffixed '
      + '(<code>datetime.now(timezone.utc).isoformat()</code>) or offset-aware timestamps. '
      + 'If your observer build is older, upgrading to the latest release usually fixes this — '
      + 'newer builds emit offset-aware timestamps by default. '
      + 'This notice clears automatically after 24 hours with no new events.'
      + '</span></details>'
      + '</div>';
  },
};

(function () {
  const PAYLOAD_LABELS = { 0: 'Request', 1: 'Response', 2: 'Direct Msg', 3: 'ACK', 4: 'Advert', 5: 'Channel Msg', 7: 'Anon Req', 8: 'Path', 9: 'Trace', 11: 'Control' };
  const CHART_COLORS = ['#4a9eff', '#ff6b6b', '#51cf66', '#fcc419', '#cc5de8', '#20c997', '#ff922b', '#845ef7', '#f06595', '#339af0'];

  let charts = [];
  let currentDays = 7;
  let currentId = null;
  let hintObserver = null; // #1282: the displayed observer, for local threshold edits
  let detailGeneration = 0; // bumped per load and on leave; a response applies only if it still matches
  let titleVisit = -1; // PageTitle token of the current visit (#563)
  // #1397 M2: the visit's one GET /api/observers/{id}/daily, kept across the
  // days selector's reloads (the section does not depend on the range).
  let scoreDataP = null;
  let scoreDataFor = null;
  // The Scout's list, asked once a visit (a new time
  // range draws it again from the same answer); null until the first load.
  let scoutListP = null;
  // #951 M1: the relays answer of the visit, per window, kept across the
  // days selector's reloads (the section has its own window).
  let relaysCache = {};
  let relaysMaxHours = 168; // the longest window the server answers; from its last answer

  function destroyCharts() {
    charts.forEach(c => { try { c.destroy(); } catch {} });
    charts = [];
  }

  function chartDefaults() {
    const style = getComputedStyle(document.documentElement);
    Chart.defaults.color = style.getPropertyValue('--text-muted').trim() || '#6b7280';
    Chart.defaults.borderColor = style.getPropertyValue('--border').trim() || '#e2e5ea';
  }

  function formatDuration(secs) {
    if (!secs) return '—';
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  }

  function init(app, routeParam) {
    currentDays = 7; // the selector always renders 7 days on a new visit
    currentId = routeParam;
    scoutListP = null;
    sectionHashWritten = null;
    scoreDataP = null;
    scoreDataFor = null;
    titleVisit = window.PageTitle ? window.PageTitle.visit() : -1;
    if (!currentId) {
      app.innerHTML = '<div class="text-center text-muted" style="padding:40px">No observer ID specified.</div>';
      return;
    }

    app.innerHTML = `
      <div class="observer-detail-page">
        <div class="page-header" style="display:flex;align-items:center;gap:12px;margin-bottom:16px">
          <a href="#/observers" class="btn-icon" title="Back to Observers" aria-label="Back">←</a>
          <h2 style="margin:0" id="obsTitle">Observer Detail</h2>
          <a href="#/nodes/${encodeURIComponent(currentId.toLowerCase())}" class="btn-secondary" title="View this pubkey as a node" style="text-decoration:none;font-size:12px;padding:4px 10px">View node detail →</a>
          <div style="margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="compare-with-group">
              <label class="sr-only" for="obsCompareWithPicker">Compare with another observer</label>
              <select id="obsCompareWithPicker" data-action="compare-with-picker"
                      aria-label="Compare with another observer"
                      title="Pick another observer to compare against"
                      class="time-range-select">
                <option value="">Compare with…</option>
              </select>
              <button type="button" data-action="compare-with-go" class="btn-secondary" disabled aria-disabled="true"
                      title="Open side-by-side comparison">
                <svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"></use></svg><span>Compare</span>
              </button>
            </span>
            <select id="obsDaysSelect" class="time-range-select" aria-label="Time range">
              <option value="1">24 Hours</option>
              <option value="3">3 Days</option>
              <option value="7" selected>7 Days</option>
              <option value="30">30 Days</option>
            </select>
          </div>
        </div>
        <div id="obsDetailContent"><div class="text-center text-muted" style="padding:40px">Loading…</div></div>
      </div>`;

    document.getElementById('obsDaysSelect').addEventListener('change', function (e) {
      currentDays = parseInt(e.target.value);
      loadDetail();
    });

    // #1640 — "Compare with…" picker. Fetches the observer list once,
    // populates options excluding the current observer, enables the
    // Compare button only when a target is selected.
    populateCompareWithPicker(currentId);
    if (window.ExitNodeHint && window.addEventListener) window.addEventListener('exit-hint-changed', refreshExitHint);
    var picker = document.getElementById('obsCompareWithPicker');
    var goBtn = document.querySelector('[data-action="compare-with-go"]');
    if (picker && goBtn) {
      picker.addEventListener('change', function () {
        var enabled = !!picker.value;
        goBtn.disabled = !enabled;
        goBtn.setAttribute('aria-disabled', enabled ? 'false' : 'true');
      });
      goBtn.addEventListener('click', function () {
        if (!picker.value || !currentId) return;
        location.hash = '#/compare?a=' + encodeURIComponent(currentId) +
                        '&b=' + encodeURIComponent(picker.value);
      });
    }

    loadDetail();
  }

  function destroy() {
    if (window.removeEventListener) window.removeEventListener('exit-hint-changed', refreshExitHint);
    hintObserver = null;
    detailGeneration++;
    if (deepLinkScroll) deepLinkScroll.reset();
    destroyCharts();
    currentId = null;
    scoutListP = null;
    relaysCache = {};
    airtimeSeq++;
  }

  async function loadDetail() {
    const generation = ++detailGeneration;
    const loadId = currentId;
    const days = currentDays;
    try {
      destroyCharts();
      chartDefaults();
      // #634 (upstream 2339): start all four requests together, but render the
      // observer's identity/status/radio as soon as its own request finishes.
      // Analytics, clock skew and neighbors fill their own regions, in any order.
      const obsP = api('/observers/' + encodeURIComponent(loadId));
      const analyticsP = api('/observers/' + encodeURIComponent(loadId) + '/analytics?days=' + days);
      // #1183 M3: the shared clock-skew call (the list's cached request),
      // [] on failure. It also feeds the Score card: no request of its own.
      // Guarded like fillScoreCard: without observer-score.js the page still
      // renders (Clock without data, no score), not its error view.
      const skewP = window.ObserverScore ? window.ObserverScore.loadCalibrations(api) : Promise.resolve([]);
      // null: no answer, which is no evidence of an empty report (#633 M2).
      const neighborsP = api('/observers/' + encodeURIComponent(loadId) + '/neighbors').catch(function() { return null; });
      // A rejection must not go unhandled while the observer request is pending.
      analyticsP.catch(function() {});
      // The repeaters this observer is asked
      // through for their readings, one request a visit and only while the
      // server collects telemetry (NodeTelemetry.scoutList); null or no
      // repeater draws no section. It never rejects.
      if (!scoutListP) scoutListP = window.NodeTelemetry ? window.NodeTelemetry.scoutList(loadId) : Promise.resolve(null);
      const scoutP = scoutListP;
      // #951 M1: asked now, drawn once the detail has its region; a new
      // load asks again after a failed answer (#1686).
      if (window.ObserverRelays) loadRelays(loadId, window.ObserverRelays.windowFromHash(location.hash), true).catch(function() {});
      const obs = await obsP;
      // Only the latest load of the current visit owns the detail view.
      if (generation !== detailGeneration) return;
      // The page does not wait for the slow bulk summary (#497): the TX/RX
      // cards start as dashes and are filled in below.
      hintObserver = null;
      renderDetail(obs, window.ObserverAirtime.lookup());
      const relaysDoneP = fillRelaysSection(loadId, generation);
      // #1329 F2: the hint section evaluates against the operator's
      // thresholds, so it waits for /api/config/client.
      const hintP = fillExitHintSection(obs, generation);
      if (scoreDataFor !== loadId || !scoreDataP) {
        scoreDataFor = loadId;
        scoreDataP = loadScoreData(loadId);
      }
      const scoreDataDoneP = fillScoreDataSection(obs, generation, scoreDataP);
      loadAirtimeCards(loadId);
      scoutP.then(function(answer) {
        if (generation !== detailGeneration) return;
        fillScoutRegion(answer);
      });
      skewP.then(function(arr) {
        if (generation !== detailGeneration) return;
        var obsSkew = null;
        (Array.isArray(arr) ? arr : []).forEach(function(s) {
          if (s && s.observerID === loadId) obsSkew = s;
        });
        var region = document.getElementById('obsClockRegion');
        if (region) region.innerHTML = renderClockSection(obsSkew);
        fillScoreCard(obs, arr);
      });
      neighborsP.then(function(neighborsData) {
        if (generation !== detailGeneration) return;
        var region = document.getElementById('obsNeighborsRegion');
        if (region) region.innerHTML = renderDirectNeighbors(neighborsData, obs);
        var summary = document.getElementById('obsNeighborsSummary');
        if (summary) summary.textContent = directNeighborsHeading(neighborsData, obs);
        var nbTable = document.getElementById('obsNeighborsTable');
        if (nbTable && window.TableResponsive) window.TableResponsive.register(nbTable);
        loadNeighborSnrSparklines(loadId, neighborsData);
      });
      // #633 M2: ?section=neighbors, once the regions above it have their
      // final height (the clock region fills in asynchronously too). The
      // relays answer can be slow (a cold build, a 429/503 retry), so only
      // ?section=relays waits for it (#951 review 5).
      const relaysWaitP = observerDetailSectionId(location.hash) === SECTION_IDS.relays ? relaysDoneP : null;
      Promise.all([skewP, neighborsP, hintP, scoreDataDoneP, relaysWaitP]).then(function() {
        if (generation !== detailGeneration) return;
        scheduleSectionScroll(loadId);
      });
      try {
        const analytics = await analyticsP;
        if (generation !== detailGeneration) return;
        renderAnalytics(analytics);
      } catch (ae) {
        if (generation !== detailGeneration) return;
        destroyCharts();
        var chartsRegion = document.getElementById('obsChartsRegion');
        if (chartsRegion) {
          chartsRegion.innerHTML = '<div class="text-muted" style="padding:12px"></div>';
          chartsRegion.firstChild.textContent = 'Analytics unavailable: ' + (ae && ae.message ? ae.message : String(ae));
        }
        var recent = document.getElementById('obsRecentPackets');
        if (recent) recent.innerHTML = '';
      }
    } catch (e) {
      if (generation !== detailGeneration) return;
      // SECURITY (OBS-2, PR #1539): use textContent for error messages.
      // Error.message is JS-controlled and shouldn't normally carry attacker
      // strings, but textContent is a one-line defense against an upstream
      // bug that surfaces user-supplied input via thrown errors.
      const errEl = document.getElementById('obsDetailContent');
      if (errEl) {
        errEl.innerHTML = '<div class="text-muted" style="padding:40px"></div>';
        errEl.firstChild.textContent = 'Error: ' + e.message;
      }
    }
  }

  // The Telemetry section, the Scout's list with the limits on one
  // observer and MeshView's airtime through it (NodeTelemetry.scoutSection,
  // built with createElement), or nothing when there is neither a
  // repeater nor airtime to show, or the list was not asked.
  function fillScoutRegion(answer) {
    const region = document.getElementById('obsTelemetryRegion');
    const NT = window.NodeTelemetry;
    if (!region || !NT) return;
    const box = answer ? NT.scoutSection(answer.repeaters, NT.agoText, answer) : null;
    region.textContent = '';
    if (box) region.appendChild(box);
  }

  // #497 — same bulk URL and TTL as the observer list, so it is usually a cache
  // hit. A late answer is dropped if the user has since left or switched
  // observer (currentId changed) or reloaded the detail (new loadSeq).
  let airtimeSeq = 0;
  async function loadAirtimeCards(id) {
    const seq = ++airtimeSeq;
    let summary;
    try {
      summary = await api('/observers/metrics/summary?window=1h', { ttl: 30000 });
    } catch (e) {
      return; // the cards keep their dashes
    }
    if (seq !== airtimeSeq || id !== currentId) return;
    const tx = document.querySelector('[data-testid="obs-detail-tx-airtime"]');
    const rx = document.querySelector('[data-testid="obs-detail-rx-airtime"]');
    if (!tx || !rx) return;
    const tpl = document.createElement('div');
    tpl.innerHTML = window.ObserverAirtime.statCards(window.ObserverAirtime.lookup(summary, id));
    tx.replaceWith(tpl.children[0]);
    rx.replaceWith(tpl.children[0]);
  }

  function directNeighborRoleIcon(role) {
    switch (role) {
      case 'repeater': return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>';
      case 'room': return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-house-line"/></svg>';
      case 'sensor': return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-thermometer"/></svg>';
      default: return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg>';
    }
  }

  // "As of 3h ago" under the Direct Neighbors table or note.
  function directNeighborsAsOf(reportedAt) {
    return reportedAt ? '<div class="text-muted obs-dn-asof">As of ' + timeAgo(reportedAt) + '</div>' : '';
  }

  // #1865 follow-up (cwichura, PR #1867): renders the observer's own
  // firmware-reported zero-hop neighbor set -- ground truth, distinct from
  // the packet-path-inferred neighbor graph elsewhere in the app. Absence
  // is normal (opt-in firmware, unavailable on non-PSRAM hardware) and
  // renders a plain explanatory note, never an error/warning treatment.
  // #633 M2: SNR and Last heard come from the report itself (the server's
  // metrics row at reported_at); rows are sorted by SNR, strongest first.
  // Hidden neighbours are never in the response (#633 M1), and nothing here
  // adds a row or a number for them. observer (the /api/observers/{id} row)
  // dates a report that lists no neighbour (#1212 review F4).
  function renderDirectNeighbors(neighborsData, observer) {
    const NR = window.ObserverNeighborReport;
    const neighbors = (neighborsData && Array.isArray(neighborsData.neighbors)) ? NR.sortBySnr(neighborsData.neighbors) : [];
    if (neighbors.length === 0) {
      const report = NR.pageSummary(neighborsData, observer);
      if (report.reported) {
        return '<div class="text-muted obs-dn-note">The latest report lists no neighbors.</div>' + directNeighborsAsOf(report.at);
      }
      return '<div class="text-muted obs-dn-note" title="/neighbors reports are opt-in firmware and unavailable on non-PSRAM hardware">No direct-neighbor data reported yet.</div>';
    }
    const reportedAt = neighborsData.reportedAt || '';
    const rows = neighbors.map(function(n) {
      const shortPubkey = escapeHtml(String(n.pubkey || '').slice(0, 12)) + '…';
      const label = n.name ? escapeHtml(n.name) : shortPubkey;
      const nameCell = n.name
        ? '<a class="obs-dn-link" href="#/nodes/' + encodeURIComponent(n.pubkey) + '">' + directNeighborRoleIcon(n.role) + ' ' + label + '</a>'
        : directNeighborRoleIcon(n.role) + ' <span class="mono">' + label + '</span>';
      const snr = NR.snrOf(n);
      const snrValueCell = snr != null
        ? '<span class="obs-dn-snr">' + snr.toFixed(1) + ' dB</span>'
        : '<span class="text-muted" title="No SNR in this report">—</span>';
      const heardMs = NR.neighborHeardAt(reportedAt, n.heardSecsAgo);
      const heardCell = heardMs != null
        ? '<span title="' + escapeHtml(new Date(heardMs).toLocaleString()) + '">' + timeAgo(new Date(heardMs).toISOString()) + '</span>'
        : '<span class="text-muted" title="' + NR.HEARD_UNKNOWN_TITLE + '">unknown</span>';
      const note = NR.statusNote(n.status);
      const scopeCell = n.scopes
        ? '<span class="badge-region">' + escapeHtml(n.scopes) + '</span>'
        : (note
          ? '<span class="text-muted" title="' + note.title + '">' + note.text + '</span>'
          : '<span class="text-muted">—</span>');
      // Cross-reference against the packet-derived neighbor_edges graph.
      // false is a diagnostic signal (coverage gap / packet loss / just
      // hasn't transmitted recently) -- worth noticing, but styled neutral
      // rather than as an error since it's not necessarily a problem.
      const evidenceCell = n.seenViaPackets
        ? '<span class="text-muted" title="A packet path connecting this station and the observer has been resolved">confirmed</span>'
        : '<span class="text-muted" title="Firmware reports this as a direct RF neighbor, but no packet path between the two has been resolved yet -- possible coverage gap, packet loss, or the neighbor simply hasn\'t transmitted recently.">not seen yet</span>';
      // Sparkline is loaded async (loadNeighborSnrSparklines) once this
      // table is in the DOM -- placeholder id keyed by pubkey.
      const snrCell = n.pubkey
        ? '<span id="nb-spark-' + escapeHtml(n.pubkey) + '" class="text-muted obs-dn-spark">…</span>'
        : '<span class="text-muted">—</span>';
      return '<tr><td>' + nameCell + '</td><td data-testid="obs-dn-snr">' + snrValueCell + '</td><td data-testid="obs-dn-heard">' + heardCell + '</td><td class="col-scope-list">' + scopeCell + '</td><td>' + evidenceCell + '</td><td>' + snrCell + '</td></tr>';
    }).join('');
    // data-priority (TableResponsive breakpoints): 5 hides at <= 768 px, so
    // Packet Evidence and the SNR trend go behind "+N hidden" on phones, and
    // the other four fit the card at 360 px (#1212 review F3).
    return '<div class="table-fluid-wrap"><table class="data-table obs-dn-table" id="obsNeighborsTable"><thead><tr>' +
      '<th scope="col" data-priority="1">Neighbor</th>' +
      '<th scope="col" data-priority="1" title="Latest SNR, from the observer\'s last /neighbors report">SNR</th>' +
      '<th scope="col" data-priority="1" title="When the observer last heard this neighbor: the report time minus its heard_secs_ago">Last heard</th>' +
      '<th scope="col" data-priority="1">Configured Scope</th>' +
      '<th scope="col" data-priority="5" title="Cross-referenced against the packet-derived neighbor graph">Packet Evidence</th>' +
      '<th scope="col" data-priority="5" title="SNR trend from this observer\'s /neighbors reports, most recent 30 days">SNR Trend</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' + directNeighborsAsOf(reportedAt);
  }
  window.renderDirectNeighbors = renderDirectNeighbors;

  // #633 M2: the Direct Neighbors heading's summary, "12 neighbors · report
  // 3h ago" or "12 of 34 listed · report 3h ago". The count is the rows the
  // server sent (hidden ones are never among them); the total is the
  // server's, which already leaves the hidden out.
  function directNeighborsHeading(neighborsData, observer) {
    const NR = window.ObserverNeighborReport;
    return NR.headingText(NR.pageSummary(neighborsData, observer), timeAgo);
  }
  window.directNeighborsHeading = directNeighborsHeading;

  // #633 M2, #1183 M3 (score): #/observers/{id}?section=<name> -> the id of
  // the element to scroll to and focus, or null. Only known sections, so a
  // crafted link cannot aim the scroll at an arbitrary element.
  // ?section=score also opens the score breakdown, the stat grid's
  // full-width row right below the Score card (scoreOpenFromHash).
  const SECTION_IDS = { neighbors: 'obsNeighborsHeading', score: 'obsScoreHeading' };
  function observerDetailSectionId(hash) {
    const s = String(hash || '');
    const i = s.indexOf('?');
    if (i < 0) return null;
    const name = new URLSearchParams(s.slice(i + 1)).get('section');
    return Object.prototype.hasOwnProperty.call(SECTION_IDS, name) ? SECTION_IDS[name] : null;
  }
  window.observerDetailSectionId = observerDetailSectionId;

  // #1197 M2: ?section=obs-placement opens the Position card's "Estimated
  // from N neighbours" list and scrolls to it.
  SECTION_IDS['obs-placement'] = 'obs-placement';
  // #1282 M1b: ?section=exit-hint scrolls to the "Exit-node hint" table.
  SECTION_IDS['exit-hint'] = 'obsExitHintHeading';
  // #1397 M2: ?section=score-data opens the "Score data" section.
  SECTION_IDS['score-data'] = 'obs-score-data';
  // #951 M1: ?section=relays scrolls to "Repeaters your traffic depends on".
  SECTION_IDS.relays = 'obsRelaysHeading';
  function scoreDataOpenFromHash(hash) { return observerDetailSectionId(hash) === SECTION_IDS['score-data']; }
  window.observerScoreDataOpen = scoreDataOpenFromHash;
  function scoreDataSectionHash(hash, open) { return sectionToggleHash(hash, 'score-data', open); }
  window.observerScoreDataSectionHash = scoreDataSectionHash;
  function observerPlacementOpen(hash) { return observerDetailSectionId(hash) === 'obs-placement'; }
  window.observerPlacementOpen = observerPlacementOpen;

  // #1197 review N1: the URL follows the list, so the days selector's
  // reload (it renders the card again from the hash) and a copied link keep
  // it as the reader left it. sectionToggleHash(hash, name, open) is the
  // hash with ?section=<name> set (open) or dropped (closed), or null when
  // the hash already says so, or is not an observer's detail page. Closing
  // leaves another ?section= alone. The score breakdown follows the same way.
  function sectionToggleHash(hash, name, open) {
    const s = String(hash || '');
    if (!/^#\/observers\/[^/?]+(\?|$)/.test(s) || (observerDetailSectionId(s) === SECTION_IDS[name]) === !!open) return null;
    return window.ObserverPosition.withHashParams(s, { section: open ? name : null });
  }
  function placementSectionHash(hash, open) { return sectionToggleHash(hash, 'obs-placement', open); }
  window.observerPlacementSectionHash = placementSectionHash;
  function scoreSectionHash(hash, open) { return sectionToggleHash(hash, 'score', open); }
  window.observerScoreSectionHash = scoreSectionHash;
  function scoreOpenFromHash(hash) { return observerDetailSectionId(hash) === SECTION_IDS.score; }
  window.observerScoreOpen = scoreOpenFromHash;

  // The hash a toggle (the placement list, the score card) last wrote. It
  // is no arrival, so the ?section= it carries does not scroll the page on
  // the days selector's reload.
  let sectionHashWritten = null;
  function writeSectionHash(next) {
    if (next == null) return;
    // replaceState: no history entry and no hashchange (no re-route).
    history.replaceState(history.state, '', next);
    sectionHashWritten = next;
  }
  function followPlacementToggle(details) {
    details.addEventListener('toggle', function () {
      if (!details.isConnected) return;
      writeSectionHash(placementSectionHash(location.hash, details.open));
    });
  }

  // The ?section= scroll, once per arrival (deep-link-scroll.js): a reload
  // of the detail (the days selector) or a reader who already touched the
  // page does not scroll it back.
  let deepLinkScroll = null;
  function scheduleSectionScroll(observerId) {
    const targetId = observerDetailSectionId(location.hash);
    if (!targetId || location.hash === sectionHashWritten) return;
    const scroll = function () {
      const el = document.getElementById(targetId);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      try { el.focus({ preventScroll: true }); } catch (_) { /* old browsers */ }
    };
    if (!window.DeepLinkScroll) { setTimeout(scroll, 300); return; }
    if (!deepLinkScroll) {
      deepLinkScroll = window.DeepLinkScroll.create({ win: window, setTimeout: function (f, ms) { return setTimeout(f, ms); }, clearTimeout: function (t) { clearTimeout(t); }, delayMs: 300 });
    }
    deepLinkScroll.schedule(observerId + '|' + targetId, scroll);
  }

  // #1865 follow-up: lightweight inline-SVG sparkline, same technique as
  // the RF Health tab's rfNFSparkline (public/analytics.js) -- no Chart.js
  // overhead for a tiny per-row indicator. Unlike noise floor, higher SNR
  // is better, so no axis inversion.
  function neighborSnrSparkline(values, w, h) {
    if (!values.length) return '';
    const min = Math.min.apply(null, values);
    const max = Math.max.apply(null, values);
    const range = max - min || 1;
    const pts = values.map(function(v, i) {
      const x = (i / Math.max(values.length - 1, 1)) * w;
      const y = h - 2 - ((v - min) / range) * (h - 4);
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
    // Min/max labels directly on the sparkline -- dborup asked to see more
    // than just the bare line without having to hover.
    const labels = '<text x="' + w + '" y="8" text-anchor="end" font-size="7" fill="var(--text-muted)">' + max.toFixed(1) + '</text>'
      + '<text x="' + w + '" y="' + (h - 1) + '" text-anchor="end" font-size="7" fill="var(--text-muted)">' + min.toFixed(1) + '</text>';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:' + w + 'px;height:' + h + 'px" role="img" aria-label="SNR trend, ' + min.toFixed(1) + ' to ' + max.toFixed(1) + ' dB"><title>SNR trend</title><polyline points="' + pts + '" fill="none" stroke="var(--accent)" stroke-width="1.5"/>' + labels + '</svg>';
  }
  window.neighborSnrSparkline = neighborSnrSparkline;

  // Cached by pubkey when the sparkline loads, so clicking to open the
  // expanded chart (openNeighborSnrModal) doesn't need a second fetch.
  const _neighborMetricsCache = {};

  // One row's SNR-trend cell from its points (oldest first).
  function renderNeighborSpark(container, n, metrics) {
    _neighborMetricsCache[n.pubkey] = { metrics: metrics, label: n.name || n.pubkey };
    const values = metrics.map(function(m) { return m.snr; }).filter(function(v) { return v != null; });
    const clickable = values.length > 0 ? ' class="nb-spark-clickable" data-nb-pubkey="' + escapeHtml(n.pubkey) + '" style="cursor:pointer" title="Click for a larger chart"' : '';
    if (values.length > 1) {
      const latest = values[values.length - 1];
      container.outerHTML = '<span' + clickable + '>' + neighborSnrSparkline(values, 80, 20) + ' <span class="text-muted" style="font-size:10px">' + latest.toFixed(1) + ' dB</span></span>';
    } else if (values.length === 1) {
      container.outerHTML = '<span' + clickable + '><span class="text-muted" style="font-size:10px">' + values[0].toFixed(1) + ' dB</span></span>';
    } else {
      container.outerHTML = '<span class="text-muted" style="font-size:10px">no data</span>';
    }
  }

  // #633 M3: every row's series in ONE request (it was one per row), after
  // the Direct Neighbors table is in the DOM. Async and non-fatal on
  // failure: the sparkline is a nice-to-have, not core content. A row the
  // response has no series for shows "no data".
  async function loadNeighborSnrSparklines(observerId, neighborsData) {
    const neighbors = (neighborsData && Array.isArray(neighborsData.neighbors)) ? neighborsData.neighbors : [];
    const rows = [];
    neighbors.forEach(function(n) {
      const container = n.pubkey ? document.getElementById('nb-spark-' + n.pubkey) : null;
      if (container) rows.push({ n: n, container: container });
    });
    if (!rows.length) return;
    let byKey;
    try {
      const data = await api('/observers/' + encodeURIComponent(observerId) + '/neighbors/metrics');
      byKey = new Map();
      ((data && data.series) || []).forEach(function(s) { if (s && s.pubkey) byKey.set(s.pubkey, s.points || []); });
    } catch (e) {
      rows.forEach(function(r) { r.container.outerHTML = '<span class="text-muted" style="font-size:10px">—</span>'; });
      return;
    }
    rows.forEach(function(r) { renderNeighborSpark(r.container, r.n, byKey.get(r.n.pubkey) || []); });
  }
  window.loadNeighborSnrSparklines = loadNeighborSnrSparklines;

  // Click-to-expand: a bigger Chart.js chart with both SNR and
  // heard_secs_ago (dual y-axis) and native hover tooltips -- dborup asked
  // for more than the bare sparkline gives. Delegated on the panel
  // container (set up once in renderDetail) so it survives re-renders.
  let _neighborSnrModalChart = null;
  function openNeighborSnrModal(pubkey) {
    const cached = _neighborMetricsCache[pubkey];
    if (!cached) return;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = ''
      + '<div class="modal" style="max-width:min(90vw,680px)">'
      +   '<button type="button" class="modal-close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>'
      +   '<h3>' + escapeHtml(cached.label) + ' — SNR History</h3>'
      +   '<canvas id="nbSnrModalChart" role="img" aria-label="SNR and heard-seconds-ago history"></canvas>'
      + '</div>';
    document.body.appendChild(overlay);
    function close() {
      if (_neighborSnrModalChart) { _neighborSnrModalChart.destroy(); _neighborSnrModalChart = null; }
      overlay.remove();
    }
    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });
    overlay.querySelector('.modal-close').addEventListener('click', close);
    function onKeydown(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKeydown); }
    }
    document.addEventListener('keydown', onKeydown);

    const canvas = overlay.querySelector('#nbSnrModalChart');
    _neighborSnrModalChart = new Chart(canvas, {
      type: 'line',
      data: {
        labels: cached.metrics.map(function(m) { return new Date(m.timestamp).toLocaleString(); }),
        datasets: [
          // Canvas can't resolve CSS var() as a strokeStyle -- Chart.js
          // silently falls back to black for both lines if given one
          // (bug: both lines rendered black). CHART_COLORS is this page's
          // established literal-hex palette (see the 4 main charts below).
          { label: 'SNR (dB)', data: cached.metrics.map(function(m) { return m.snr; }), borderColor: CHART_COLORS[0], backgroundColor: CHART_COLORS[0] + '20', yAxisID: 'y', tension: 0.2 },
          { label: 'Heard (s ago)', data: cached.metrics.map(function(m) { return m.heardSecsAgo; }), borderColor: CHART_COLORS[6], backgroundColor: CHART_COLORS[6] + '20', yAxisID: 'y1', tension: 0.2 },
        ],
      },
      options: {
        scales: {
          y: { position: 'left', title: { display: true, text: 'SNR (dB)' } },
          y1: { position: 'right', title: { display: true, text: 'Heard (s ago)' }, grid: { drawOnChartArea: false } },
        },
        plugins: { tooltip: { mode: 'index', intersect: false } },
      },
    });
    return overlay;
  }
  window.openNeighborSnrModal = openNeighborSnrModal;

  // Delegated once at module load (not per-render) -- renderDetail rewrites
  // #obsDetailContent's innerHTML on every load, which would silently drop
  // a listener bound to the table itself.
  document.addEventListener('click', function(e) {
    const el = e.target.closest('[data-nb-pubkey]');
    if (el) openNeighborSnrModal(el.getAttribute('data-nb-pubkey'));
  });

  function renderClockSection(obsSkew) {
    if (!(obsSkew && obsSkew.samples > 0)) return '';
    return `
      <div class="node-full-card skew-detail-section" style="margin-bottom:20px;padding:12px">
        <h4 style="margin:0 0 6px"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clock"/></svg> Clock Offset</h4>
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <span style="font-size:18px;font-weight:700;font-family:var(--mono)">${formatSkew(obsSkew.offsetSec)}</span>
          ${renderSkewBadge(observerSkewSeverity(obsSkew.offsetSec), obsSkew.offsetSec)}
          <span class="text-muted" style="font-size:12px">${obsSkew.samples} sample${obsSkew.samples !== 1 ? 's' : ''}</span>
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:8px;max-width:600px">
          <strong>How this is computed:</strong> when this observer and another observer see the same packet, we compare their receive timestamps. The median deviation across all multi-observer packets is this observer's offset.
        </div>
      </div>`;
  }

  function renderDetail(obs, airtime) {
    const el = document.getElementById('obsDetailContent');
    if (!el) return;

    const title = document.getElementById('obsTitle');
    if (title) title.textContent = obs.name || obs.id.substring(0, 16) + '…';
    if (window.PageTitle) window.PageTitle.setEntity(obs.name || obs.id.substring(0, 16), titleVisit);

    // SECURITY (OBS-1, post-#1537 sweep): every MQTT-controlled string from
    // the observer's `status` topic (extractObserverMeta) must be escaped at
    // the render sink. Use the global 5-char OWASP escapeHtml from app.js.
    // Hard-fail if the helper is missing — never identity-passthrough
    // (see #1537: map.js safeEsc identity-fallback bug).
    if (typeof escapeHtml !== 'function') {
      throw new Error('observer-detail.js: global escapeHtml missing — refusing to render unescaped MQTT-controlled input');
    }

    // Parse radio string. obs.radio is observer-published — split parts must
    // be escaped before being injected into HTML.
    let radioHtml = '—';
    if (obs.radio) {
      const rp = String(obs.radio).split(',');
      radioHtml = escapeHtml(rp[0] || '?') + ' MHz · SF' + escapeHtml(rp[2] || '?')
        + ' · BW' + escapeHtml(rp[1] || '?') + ' · CR' + escapeHtml(rp[3] || '?');
    }

    // Health status — Issue #1552: thresholds are operator-configurable via
    // window.HEALTH_THRESHOLDS.observerOnlineMs / observerStaleMs (defaults
    // 60 min / 1440 min (24h), matching node thresholds — #1552).
    const ago = obs.last_seen ? Date.now() - new Date(obs.last_seen).getTime() : Infinity;
    const _obsOnlineMs = (HEALTH_THRESHOLDS && HEALTH_THRESHOLDS.observerOnlineMs) || 3600000;
    const _obsStaleMs = (HEALTH_THRESHOLDS && HEALTH_THRESHOLDS.observerStaleMs) || 86400000;
    const statusCls = ago < _obsOnlineMs ? 'health-green' : ago < _obsStaleMs ? 'health-yellow' : 'health-red';
    const statusLabel = ago < _obsOnlineMs ? 'Online' : ago < _obsStaleMs ? 'Stale' : 'Offline';

    el.innerHTML = `
      ${window.ObserverDetailNaiveBanner.render(obs)}
      <div class="obs-info-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:20px">
        <div class="stat-card" data-obs-card="status">
          <div class="stat-label">Status</div>
          <div class="stat-value"><span class="health-dot ${statusCls}"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"></use></svg></span> ${statusLabel}</div>
        </div>
        <div id="obsScoreRegion" class="obs-score-region" hidden></div>
        <div class="stat-card">
          <div class="stat-label">Relay</div>
          <div class="stat-value">${obs.can_relay === false ? '<span class="badge-listener" title="Firmware reported repeat:off — excluded from path-hop disambiguator (#1290)">listener</span>' : (obs.can_relay === true ? '<span class="badge-repeater" title="Firmware reported repeat:on — eligible as a path hop">repeater</span>' : '<span class="text-muted" title="No repeat field received yet — unknown until firmware publishes a /status">—</span>')}</div>
        </div>
        ${window.ObserverRole ? window.ObserverRole.renderCard(obs) : '' /* #1247: guarded like ObserverScore; no card without the module */}
        <div class="stat-card" data-obs-card="region">
          <div class="stat-label">Region</div>
          <div class="stat-value">${obs.iata ? '<span class="badge-region">' + escapeHtml(obs.iata) + '</span>' : '—'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Model</div>
          <div class="stat-value">${escapeHtml(obs.model || '—')}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Firmware</div>
          <div class="stat-value" style="font-size:0.8em;word-break:break-all">${escapeHtml(obs.firmware || '—')}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Client</div>
          <div class="stat-value" style="font-size:0.8em;word-break:break-all">${escapeHtml(obs.client_version || '—')}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Radio</div>
          <div class="stat-value" style="font-size:0.85em">${radioHtml}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Battery</div>
          <!-- SECURITY (OBS-2, PR #1539): Number() coercion is defense-in-depth.
               Backend extractObserverMeta types this *int (cmd/ingestor), so a
               malicious string SHOULD never reach here. If the API contract
               loosens in the future (e.g. interface{}), Number() strips any
               XSS payload to NaN, which renders as '—'. Same for uptime_secs
               and noise_floor below. Do NOT remove without auditing the
               backend type contract. -->
          <div class="stat-value">${Number.isFinite(Number(obs.battery_mv)) && Number(obs.battery_mv) ? Number(obs.battery_mv) + ' mV' : '—'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Uptime</div>
          <div class="stat-value">${formatDuration(Number.isFinite(Number(obs.uptime_secs)) ? Number(obs.uptime_secs) : 0)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Noise Floor</div>
          <div class="stat-value">${obs.noise_floor != null && Number.isFinite(Number(obs.noise_floor)) ? Number(obs.noise_floor) + ' dBm' : '—'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total Packets</div>
          <div class="stat-value">${(obs.packet_count || 0).toLocaleString()}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Packets/Hour</div>
          <div class="stat-value">${(obs.packetsLastHour || 0).toLocaleString()}</div>
        </div>
        ${window.ObserverAirtime.statCards(airtime || window.ObserverAirtime.lookup())}
        <div class="stat-card">
          <div class="stat-label">First Seen</div>
          <div class="stat-value" style="font-size:0.85em">${obs.first_seen ? new Date(obs.first_seen).toLocaleDateString() : '—'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Last Status Update</div>
          <div class="stat-value" style="font-size:0.85em">${obs.last_seen ? timeAgo(obs.last_seen) + '<br><span style="font-size:0.8em;color:var(--text-muted)">' + new Date(obs.last_seen).toLocaleString() + '</span>' : '—'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Last Packet Observation</div>
          <div class="stat-value" style="font-size:0.85em">${obs.last_packet_at ? timeAgo(obs.last_packet_at) + '<br><span style="font-size:0.8em;color:var(--text-muted)">' + new Date(obs.last_packet_at).toLocaleString() + '</span>' : '<span style="color:var(--text-muted)">never</span>'}</div>
        </div>
        <div class="stat-card" title="/neighbors reports are opt-in firmware and unavailable on non-PSRAM hardware -- 'never' is expected for many observers, not a fault">
          <div class="stat-label">Last /neighbors Report</div>
          <div class="stat-value" style="font-size:0.85em">${obs.last_neighbors_report_at ? timeAgo(obs.last_neighbors_report_at) + '<br><span style="font-size:0.8em;color:var(--text-muted)">' + new Date(obs.last_neighbors_report_at).toLocaleString() + '</span>' : '<span style="color:var(--text-muted)">never</span>'}</div>
        </div>
      </div>
      <div class="mono" style="font-size:0.75em;color:var(--text-muted);margin-bottom:20px;word-break:break-all">
        ID: ${escapeHtml(obs.id)}
      </div>
      <div id="obsScoreDataRegion"></div>
      <div id="obsClockRegion"></div>
      <div class="node-full-card" style="margin-bottom:20px;padding:12px">
        <h4 class="obs-dn-heading" id="obsNeighborsHeading" tabindex="-1"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-share-network"/></svg> Direct Neighbors <span class="text-muted obs-dn-summary" id="obsNeighborsSummary" data-testid="obs-neighbors-summary"></span></h4>
        <div id="obsNeighborsRegion"><div class="text-muted obs-dn-note">Loading…</div></div>
      </div>
      <div class="node-full-card obs-relays-card" style="margin-bottom:20px;padding:12px">
        <h4 class="obs-dn-heading" id="obsRelaysHeading" tabindex="-1"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg> Repeaters your traffic depends on</h4>
        <div id="obsRelaysRegion"><div class="text-muted obs-dn-note">Loading…</div></div>
      </div>
      <div id="obsTelemetryRegion"></div>
      <div id="obsChartsRegion" class="obs-charts" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,400px),1fr));gap:16px">
        <div class="chart-card" style="padding:12px">
          <h3 style="margin:0 0 8px;font-size:0.95em">Packets Over Time</h3>
          <canvas id="obsTimeChart" role="img" aria-label="Packets over time chart"></canvas>
        </div>
        <div class="chart-card" style="padding:12px">
          <h3 style="margin:0 0 8px;font-size:0.95em">Packet Types</h3>
          <div style="max-width:280px;margin:0 auto"><canvas id="obsTypeChart" role="img" aria-label="Packet types chart"></canvas></div>
        </div>
        <div class="chart-card" style="padding:12px">
          <h3 style="margin:0 0 8px;font-size:0.95em">Unique Nodes Heard</h3>
          <canvas id="obsNodesChart" role="img" aria-label="Unique nodes heard chart"></canvas>
        </div>
        <div class="chart-card" style="padding:12px">
          <h3 style="margin:0 0 8px;font-size:0.95em">SNR Distribution</h3>
          <canvas id="obsSnrChart" role="img" aria-label="SNR distribution chart"></canvas>
        </div>
      </div>
      <div style="margin-top:20px">
        <h3 style="font-size:0.95em">Recent Packets</h3>
        <div id="obsRecentPackets"><div class="text-muted">Loading…</div></div>
      </div>`;
    // The score breakdown is closed unless the link opens it.
    const scoreRegion = el.querySelector('#obsScoreRegion');
    if (scoreRegion) scoreRegion.hidden = !scoreOpenFromHash(location.hash);
    // The card is an extra: a failure in it must never swap the whole
    // observer page for the error view.
    try { appendPositionCard(el, obs); }
    catch (e) { console.warn('[observer-detail] Position card skipped:', e); }
    try { fillScoreCard(obs, null); }
    catch (e) { console.warn('[observer-detail] Score card skipped:', e); }
  }

  // #1282 M1b: the "Exit-node hint" table (ExitNodeHint.section, DOM-built),
  // above the clock section. Nothing against a server without #1282 or
  // with the hint off.
  // #1329 F2: the table and its verdict use the operator's thresholds from
  // /api/config/client, so the section is built once that has settled: a
  // cold load that beat the config must not show the built-in thresholds'
  // verdict next to the server's. The wait is bounded like the Observers
  // list (meshConfigReadyWithin, #1243 N2). After that, show only the
  // server verdict until the limits arrive. Resolves when the
  // section (or nothing) is on the page, for ?section=exit-hint.
  function fillExitHintSection(obs, generation) {
    if (!window.ExitNodeHint) return Promise.resolve();
    return afterClientConfig(generation, function () {
      hintObserver = obs;
      placeExitHintSection(obs);
    });
  }

  // place() once /api/config/client has settled, bounded like the Observers
  // list (meshConfigReadyWithin, #1243 N2), and again when a late config
  // lands. Only while generation is the current load. Resolves after the
  // first place().
  function afterClientConfig(generation, place) {
    var wait = typeof window.meshConfigReadyWithin === 'function'
      ? window.meshConfigReadyWithin()
      : Promise.resolve(window.MeshConfigReady).then(function () { return true; });
    return wait.then(function (landed) {
      if (generation !== detailGeneration) return;
      place();
      if (!landed) {
        Promise.resolve(window.MeshConfigReady).then(function () {
          if (generation === detailGeneration) place();
        });
      }
    });
  }

  // #1397 M2: the "Score data" section: does this observer's score look
  // right? GET /api/observers/{id}/daily over the last closed days
  // (ObserverScoreCheck.windowRange), once per visit; classified against
  // the network SF from /api/config/client (LinkMargin), so it waits for
  // that like the exit-node hint. No answer (an error, a blacklisted
  // observer's 404) or available: false leaves no section and the page as
  // it is. Built as DOM with textContent.
  function loadScoreData(id) {
    var C = window.ObserverScoreCheck;
    if (!C) return Promise.resolve(null);
    var range = C.windowRange(Date.now());
    return api('/observers/' + encodeURIComponent(id) + '/daily?from=' + range.from + '&to=' + range.to)
      .then(function (resp) { return resp && resp.available === true ? { range: range, days: resp.days } : null; })
      .catch(function () { return null; });
  }

  function fillScoreDataSection(obs, generation, dataP) {
    return Promise.resolve(dataP).then(function (data) {
      if (generation !== detailGeneration || !data) return;
      return afterClientConfig(generation, function () { placeScoreDataSection(obs, data); });
    });
  }

  function placeScoreDataSection(obs, data) {
    var C = window.ObserverScoreCheck, LM = window.LinkMargin;
    var region = document.getElementById('obsScoreDataRegion');
    if (!C || !region) return;
    try {
      var result = C.classify(data.days, {
        networkSf: LM ? LM.sf() : null,
        networkThresholdDb: LM ? LM.thresholdDb() : null,
        from: data.range.from,
        to: data.range.to,
        clientVersion: obs.client_version,
      });
      var text = C.describe(result);
      var old = region.querySelector('#obs-score-data');
      var hadFocus = !!old && old.contains(document.activeElement);
      var det = document.createElement('details');
      det.id = 'obs-score-data';
      det.className = 'node-full-card obs-score-data';
      det.setAttribute('data-testid', 'obs-score-data');
      det.setAttribute('data-state', result.state);
      det.setAttribute('tabindex', '-1');
      det.open = old ? old.open : scoreDataOpenFromHash(location.hash);
      var summary = document.createElement('summary');
      summary.className = 'obs-score-data-summary';
      var title = document.createElement('span');
      title.className = 'obs-score-data-title';
      title.textContent = 'Score data';
      var verdict = document.createElement('span');
      verdict.className = 'obs-score-data-verdict';
      verdict.setAttribute('data-testid', 'obs-score-data-verdict');
      verdict.textContent = text.summary;
      summary.appendChild(title);
      summary.appendChild(verdict);
      det.appendChild(summary);
      var list = document.createElement('ul');
      list.className = 'obs-score-data-lines';
      text.lines.forEach(function (line) {
        var li = document.createElement('li');
        li.textContent = line;
        list.appendChild(li);
      });
      det.appendChild(list);
      det.addEventListener('toggle', function () {
        if (!det.isConnected) return;
        writeSectionHash(scoreDataSectionHash(location.hash, det.open));
      });
      region.textContent = '';
      region.appendChild(det);
      if (hadFocus) summary.focus();
    } catch (e) { console.warn('[observer-detail] Score data section skipped:', e); }
  }

  // #951 M1: "Repeaters your traffic depends on" (ObserverRelays.section,
  // DOM-built). One GET /api/observers/{id}/relays per window and visit; the
  // window is ?relays=7d in the hash (24 h without it). Resolves when the
  // section (or its error note) is on the page, for ?section=relays.
  // A failed answer stays in the cache until a new load, Retry or a window
  // choice asks again (retry), so the section shows the failure the
  // prefetch already got instead of asking twice (#1686). Each entry owns
  // its flag: a late failure never touches the next visit's cache.
  function loadRelays(id, hours, retry) {
    var hit = relaysCache[hours];
    if (hit && !(retry && hit.failed)) return hit.p;
    var entry = { p: null, failed: false };
    entry.p = api('/observers/' + encodeURIComponent(id) + '/relays?hours=' + hours)
      .catch(function (e) { entry.failed = true; throw e; });
    relaysCache[hours] = entry;
    return entry.p;
  }

  // retry: ask again when this window's last answer was an error (Retry,
  // a window button); the load's own call reuses the prefetch.
  function fillRelaysSection(id, generation, retry) {
    var R = window.ObserverRelays;
    if (!R) return Promise.resolve();
    var hours = R.windowFromHash(location.hash);
    // A later window choice owns the section (7 d then 24 h, quickly).
    function stale() { return generation !== detailGeneration || R.windowFromHash(location.hash) !== hours; }
    return loadRelays(id, hours, retry).then(function (resp) {
      relaysMaxHours = (resp && resp.window && resp.window.max_hours) || relaysMaxHours;
      if (stale()) return;
      placeRelaysSection(id, generation, function (opts) { return R.section(resp, opts, document); });
    }, function (e) {
      if (stale()) return;
      // #951 review 1: the window buttons and a Retry stay, so a 429 or a
      // network error never strands the section.
      console.warn('[observer-detail] Relays request failed:', e);
      placeRelaysSection(id, generation, function (opts) {
        opts.maxHours = relaysMaxHours;
        return R.errorSection(R.errorText(e), opts, document);
      });
    });
  }

  // focusRelaysWindow: the pressed window button, or the first one that can
  // take focus (7 d is pressed but disabled on a server that keeps a day or
  // less).
  function focusRelaysWindow(region) {
    var btn = region.querySelector('.obs-relays-win[aria-pressed="true"]:not(:disabled)')
      || region.querySelector('.obs-relays-win:not(:disabled)');
    if (btn) btn.focus();
  }

  // placeRelaysSection draws build(opts) into the region. Focus inside the
  // region (a window button, Retry) goes to the window buttons, so a redraw
  // never drops it to <body>. A reader who has moved on meanwhile keeps the
  // focus and the place on the page.
  function placeRelaysSection(id, generation, build) {
    var region = document.getElementById('obsRelaysRegion');
    if (!region) return;
    var R = window.ObserverRelays;
    var hadFocus = region.contains(document.activeElement);
    function refill() { fillRelaysSection(id, generation, true); }
    region.textContent = '';
    region.appendChild(build({
      hours: R.windowFromHash(location.hash),
      onWindow: function (hours) {
        writeSectionHash(R.windowHash(location.hash, hours));
        refill();
      },
      onRetry: refill,
      // #951 M3: the graph's open state is ?relaysGraph=1.
      graphOpen: R.graphFromHash(location.hash),
      onGraph: function (open) { writeSectionHash(R.graphHash(location.hash, open)); },
    }));
    if (hadFocus) focusRelaysWindow(region);
  }

  function refreshExitHint() {
    if (hintObserver) placeExitHintSection(hintObserver);
  }

  // Builds the section with the current config and puts it before the
  // clock section, or in place of the one already there (keeping focus).
  function placeExitHintSection(obs) {
    var el = document.getElementById('obsDetailContent');
    var H = window.ExitNodeHint;
    if (!el || !H) return;
    try {
      var sec = H.section(obs, H.currentConfig(), document);
      var old = el.querySelector('[data-testid="obs-exit-hint"]');
      var hadFocus = !!old && old.contains(document.activeElement);
      if (old) old.remove();
      if (!sec) return;
      var clock = el.querySelector('#obsClockRegion');
      if (clock && clock.parentNode === el) el.insertBefore(sec, clock);
      else el.appendChild(sec);
      if (hadFocus) {
        var h = sec.querySelector('#obsExitHintHeading');
        if (h) h.focus({ preventScroll: true });
      }
    } catch (e) { console.warn('[observer-detail] Exit-node hint skipped:', e); }
  }

  // revealScorePanel(region): after a press opens the breakdown, scroll it
  // into view only as far as needed (block 'nearest'; its scroll-margin
  // clears the top bar and the phone's bottom nav, so a card tapped near
  // the bottom does not open the panel under the nav) and move focus to its
  // heading, which is focusable but not tabbable. Instant under
  // prefers-reduced-motion.
  function revealScorePanel(region) {
    var reduce = false;
    try { reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) { /* no media queries */ }
    try { region.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' }); } catch (_) { region.scrollIntoView(false); }
    var heading = document.getElementById('obsScoreHeading');
    if (heading) {
      try { heading.focus({ preventScroll: true }); } catch (_) { /* old browsers */ }
    }
  }

  // #1183 M3 and its follow-up: the Score card in the stat grid, right
  // after Status (ObserverScoreUI.scoreStatCard), and right after the card
  // the same breakdown as the Observers list (ObserverScoreUI.scoreCard),
  // collapsed until the card is pressed or the link says ?section=score.
  // The breakdown is a grid item spanning the full row (.obs-score-region),
  // so it opens directly below the card at every width: on a one-column
  // phone grid, below the whole grid would be ~1,300 px off-screen.
  // It is scored from this observer's own response and the shared
  // clock-skew answer the page already loads (calibrations: null while that
  // is on its way, so the card says Loading… instead of a score that
  // changes). Each deduction opens its help; focus returns to that button.
  function fillScoreCard(obs, calibrations) {
    var U = window.ObserverScoreUI, S = window.ObserverScore;
    var region = document.getElementById('obsScoreRegion');
    var grid = region && region.parentNode;
    if (!U || !S || !region || !grid || !obs) return;
    var result = calibrations ? S.computeAll([obs], { calibrations: calibrations }).get(obs.id) || null : null;
    var open = !region.hidden;
    var stat = U.scoreStatCard(result, document, { loading: !calibrations, expanded: open, controls: 'obsScoreRegion' });
    stat.addEventListener('click', function () {
      var next = region.hidden;
      region.hidden = !next;
      stat.setAttribute('aria-expanded', next ? 'true' : 'false');
      writeSectionHash(scoreSectionHash(location.hash, next));
      if (next) revealScorePanel(region);
    });
    var old = grid.querySelector('[data-obs-card="score"]');
    if (old) {
      var hadFocus = document.activeElement === old;
      grid.replaceChild(stat, old);
      if (hadFocus) stat.focus();
    } else {
      // The region sits right after Status, so the card goes between them.
      grid.insertBefore(stat, region);
    }
    // A panel opened while Loading… has focus on its heading; the filled
    // panel's heading takes it over.
    var headingHadFocus = !!document.activeElement && document.activeElement.id === 'obsScoreHeading' && region.contains(document.activeElement);
    region.textContent = '';
    region.appendChild(U.scoreCard(result, obs, document, {
      headingId: 'obsScoreHeading',
      title: 'Score breakdown',
      loading: !calibrations,
      onHelp: function (topic, btn) { U.openHelp(btn, topic, obs); },
    }));
    if (headingHadFocus) {
      var heading = document.getElementById('obsScoreHeading');
      try { if (heading) heading.focus({ preventScroll: true }); } catch (_) { /* old browsers */ }
    }
  }

  // #1182: the Position card next to Region, for every observer: GPS, the
  // #1122 "≈ <code> <town>" chip with "Estimated from N neighbours (no
  // GPS)" spelled out (touch has no hover title), or the None button. The
  // state comes from this response's hasPosition and positionSource (the
  // detail sends no lat/lon), so the list is not fetched. Built as DOM by
  // observer-approx.js; None and the chip open the same help as the list.
  function appendPositionCard(el, obs) {
    var P = window.ObserverPosition;
    if (!P || !el || typeof el.querySelector !== 'function') return;
    // #1197 M4: this record is the detail's own; the ≈ help (from this card
    // or the score breakdown) uses its approxNeighbors, or knows the list is
    // withheld when it is absent, and makes no request.
    if (typeof P.markDetailRecord === 'function') P.markDetailRecord(obs);
    var grid = el.querySelector('.obs-info-grid');
    if (!grid) return;
    var card = document.createElement('div');
    card.className = 'stat-card';
    card.setAttribute('data-testid', 'obs-detail-position');
    card.setAttribute('data-obs-card', 'position');
    var label = document.createElement('div');
    label.className = 'stat-label';
    label.textContent = 'Position';
    var value = document.createElement('div');
    value.className = 'stat-value';
    value.appendChild(P.positionCell(obs, document, null, { mapLink: true }));
    card.appendChild(label);
    card.appendChild(value);
    if (P.positionState(obs) === 'approx') {
      // #1197 M2: the neighbours behind the estimate, from this response's
      // approxNeighbors; a withheld list keeps the count only.
      var list = P.placementList(obs, document, { open: observerPlacementOpen(location.hash) });
      if (list) {
        followPlacementToggle(list);
        card.appendChild(list);
      } else {
        var note = document.createElement('div');
        note.className = 'text-muted obs-approx-note';
        note.textContent = P.estimateNote(obs);
        card.appendChild(note);
      }
    }
    var region = grid.querySelector('[data-obs-card="region"]');
    grid.insertBefore(card, region ? region.nextSibling : grid.firstChild);
  }

  function renderAnalytics(analytics) {
    // Render charts
    if (analytics.timeline && analytics.timeline.length > 0) {
      renderTimelineChart(analytics.timeline);
    }
    if (analytics.packetTypes) {
      renderTypeChart(analytics.packetTypes);
    }
    if (analytics.nodesTimeline && analytics.nodesTimeline.length > 0) {
      renderNodesChart(analytics.nodesTimeline);
    }
    if (analytics.snrDistribution && analytics.snrDistribution.length > 0) {
      renderSnrChart(analytics.snrDistribution);
    }
    if (analytics.recentPackets) {
      renderRecentPackets(analytics.recentPackets);
    }
  }

  function renderTimelineChart(timeline) {
    const ctx = document.getElementById('obsTimeChart');
    if (!ctx) return;
    const c = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: timeline.map(t => t.label),
        datasets: [{
          label: 'Packets',
          data: timeline.map(t => t.count),
          backgroundColor: CHART_COLORS[0] + '80',
          borderColor: CHART_COLORS[0],
          borderWidth: 1,
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { maxRotation: 45, autoSkip: true, maxTicksLimit: 12 } },
          y: { beginAtZero: true, ticks: { precision: 0 } }
        }
      }
    });
    charts.push(c);
  }

  function renderTypeChart(types) {
    const ctx = document.getElementById('obsTypeChart');
    if (!ctx) return;
    const labels = Object.keys(types).map(k => PAYLOAD_LABELS[k] || 'Type ' + k);
    const values = Object.values(types);
    const c = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: labels,
        datasets: [{ data: values, backgroundColor: CHART_COLORS.slice(0, labels.length) }]
      },
      options: {
        responsive: true, maintainAspectRatio: true,
        plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } } }
      }
    });
    charts.push(c);
  }

  function renderNodesChart(timeline) {
    const ctx = document.getElementById('obsNodesChart');
    if (!ctx) return;
    const c = new Chart(ctx, {
      type: 'line',
      data: {
        labels: timeline.map(t => t.label),
        datasets: [{
          label: 'Unique Nodes',
          data: timeline.map(t => t.count),
          borderColor: CHART_COLORS[2],
          backgroundColor: CHART_COLORS[2] + '20',
          fill: true, tension: 0.3, pointRadius: 2,
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { maxRotation: 45, autoSkip: true, maxTicksLimit: 12 } },
          y: { beginAtZero: true, ticks: { precision: 0 } }
        }
      }
    });
    charts.push(c);
  }

  function renderSnrChart(distribution) {
    const ctx = document.getElementById('obsSnrChart');
    if (!ctx) return;
    const c = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: distribution.map(d => d.range),
        datasets: [{
          label: 'Packets',
          data: distribution.map(d => d.count),
          backgroundColor: CHART_COLORS[3] + '80',
          borderColor: CHART_COLORS[3],
          borderWidth: 1,
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { title: { display: true, text: 'SNR (dB)' } },
          y: { beginAtZero: true, ticks: { precision: 0 } }
        }
      }
    });
    charts.push(c);
  }

  function renderRecentPackets(packets) {
    const el = document.getElementById('obsRecentPackets');
    if (!el || !packets.length) { if (el) el.innerHTML = '<div class="text-muted">No recent packets.</div>'; return; }
    // #1634: the wrapper and data-priority, as Direct Neighbors does, so the
    // table fits its card on a phone: RSSI and Hops (5) go behind "+N hidden"
    // at <= 768 px, and a revealed table scrolls inside the wrapper, not the page.
    el.innerHTML = `<div class="table-fluid-wrap"><table class="data-table" id="obsRecentTable" style="font-size:0.85em">
      <thead><tr><th scope="col" data-priority="1">Time</th><th scope="col" data-priority="1">Type</th><th scope="col" data-priority="1">Hash</th><th scope="col" data-priority="1">SNR</th><th scope="col" data-priority="5">RSSI</th><th scope="col" data-priority="5">Hops</th><th scope="col" data-priority="1"></th></tr></thead>
      <tbody>${packets.map(p => {
        const decoded = typeof p.decoded_json === 'string' ? JSON.parse(p.decoded_json) : (p.decoded_json || {});
        const rawHops = typeof p.path_json === 'string' ? JSON.parse(p.path_json) : (p.path_json || []);
        // #1689 r1 (adv #3): honor the customizer "hide 1-byte path hops"
        // toggle for the hops-count column. Counting raw hops here was
        // missed by the original PR; operators expect the count to match
        // what's displayed everywhere else when the toggle is ON.
        const hops = (typeof window !== 'undefined' && window.MC_filterPathHops)
          ? window.MC_filterPathHops(rawHops)
          : rawHops;
        const typeName = PAYLOAD_LABELS[p.payload_type] || 'Type ' + p.payload_type;
        const viewPathBtn = p.hash ? `<button type="button" class="btn-icon obs-view-path" data-view-path="${escapeHtml(p.hash)}" title="View path" aria-label="View path"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg></button>` : '';
        return `<tr style="cursor:pointer" tabindex="0" role="row" data-action="navigate" data-value="#/packets/${p.hash || p.id}">
          <td>${timeAgo(p.timestamp)}</td>
          <td>${typeName}</td>
          <td class="mono" style="font-size:0.85em">${(p.hash || '').substring(0, 10)}</td>
          <td>${p.snr != null ? Number(p.snr).toFixed(1) : '—'}</td>
          <td>${p.rssi != null ? p.rssi : '—'}</td>
          <td>${hops.length}</td>
          <td>${viewPathBtn}</td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;
    var recentTable = document.getElementById('obsRecentTable');
    if (recentTable && window.TableResponsive) window.TableResponsive.register(recentTable);

    // SECURITY (PR #1539, djb finding): inline onclick= is a CSP blocker and
    // an XSS-amplification path if data ever sneaks in. Replaced with a
    // single delegated click listener that reads data-value. The keydown
    // listener below already followed this pattern for #209.
    //
    // The View Path button lives inside the same navigable row, so it must
    // be checked first and stop propagation -- otherwise clicking it would
    // both open the path modal AND navigate away to the packet page.
    el.addEventListener('click', function (e) {
      var viewPathBtn = e.target.closest('[data-view-path]');
      if (viewPathBtn) {
        e.stopPropagation();
        if (window.PacketPathMap) window.PacketPathMap.open(viewPathBtn.dataset.viewPath);
        return;
      }
      var row = e.target.closest('tr[data-action="navigate"]');
      if (!row) return;
      location.hash = row.dataset.value;
    });

    // #209 — Keyboard accessibility for recent packet rows
    el.addEventListener('keydown', function (e) {
      // Same View Path guard as the click handler above: if focus is on the
      // button, let its native Enter/Space activation (which fires a click
      // event) handle it -- don't ALSO navigate the row away underneath it.
      if (e.target.closest('[data-view-path]')) return;
      var row = e.target.closest('tr[data-action="navigate"]');
      if (!row) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      location.hash = row.dataset.value;
    });
  }
  window.renderRecentPackets = renderRecentPackets;

  // #1640 — populate the "Compare with…" dropdown with all other observers.
  // Uses the same /observers list endpoint the observers page already caches,
  // so this should hit the in-memory cache in the common case.
  async function populateCompareWithPicker(thisId) {
    var picker = document.getElementById('obsCompareWithPicker');
    if (!picker) return;
    try {
      var data = await api('/observers', { ttl: (window.CLIENT_TTL && window.CLIENT_TTL.observers) || 120000 });
      var list = (data && data.observers ? data.observers : [])
        .filter(function (o) { return String(o.id) !== String(thisId); })
        .sort(function (a, b) { return (a.name || a.id).localeCompare(b.name || b.id); });
      var opts = ['<option value="">Compare with\u2026</option>'];
      for (var i = 0; i < list.length; i++) {
        var o = list[i];
        var label = (o.name || o.id) + (o.iata ? ' (' + o.iata + ')' : '');
        opts.push('<option value="' + escapeHtml(o.id) + '">' + escapeHtml(label) + '</option>');
      }
      picker.innerHTML = opts.join('');
    } catch (e) {
      // Leave the placeholder option in place; user can still navigate via
      // the observers page Compare button.
    }
  }

  registerPage('observer-detail', { init, destroy });
})();
