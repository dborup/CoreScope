/* === CoreScope — my-mesh-attention.js (#1303 M2, M3) ===
 *
 * The My Mesh attention rules and summary strip, as pure functions over the
 * POST /api/my-mesh/summary entries. No DOM, no request: the List view
 * (my-mesh-list.js) draws the items as each row's status marker, whose
 * tooltip names them (reasonsByKey), and sorts by them; my-mesh-overview.js
 * draws the strip, and test-issue-1303-attention.js runs it in Node. (The
 * overview's own attention list was dropped by owner decision, 2026-12-16;
 * the marker names the reasons by owner decision, the same day.)
 *
 *   1. ONE STATUS RULE. A node's status (healthy / degraded / silent) is
 *      MyMeshActivity.statusEvidence, the rule the cards' badges use, so the
 *      strip's counts and the "Silent" items always match the cards. This
 *      file adds no liveness threshold of its own (roles.js owns them).
 *   2. REAL PROBLEMS ONLY (owner decision 2). Station completeness is a meter
 *      on the card (M5), never an item here. Firmware is not an item (Q2).
 *   3. OWNED FIRST (decision 4). Owned = the account's links, every tier.
 *      The rest of My nodes is "watched": the List's attention sort puts
 *      every owned node above every watched one. With no owned node
 *      (signed out or no links) there is no split (Q4).
 *   4. CAST AT THE BOUNDARY. Every number from the payload may arrive as a
 *      string or null; it is cast once in entryOf, never deeper.
 *
 * The two floors (the clock-skew severity floor and the observer score
 * floor) are the viewer's, from the customizer (#1303 M6,
 * MyMeshSettings): build() and itemsOf() take them; none given (or a bad
 * one) is the built-in below, the M2 behaviour.
 */
'use strict';

(function (root) {
  // Clock skew: the fleet snapshot's severity (the Nodes page's scale) to
  // an attention severity. 'ok' and anything unknown is not an item; a set
  // clock that is hours off is high. no_clock (an RTC never set, common on
  // repeaters) is not an item either (owner decision, PR #1332 F3): it is
  // muted information, as on the Nodes page and in Analytics (clockInfo).
  var SKEW_SEVERITY = {
    warning: 'medium',
    bimodal_clock: 'medium',
    critical: 'high',
    absurd: 'high'
  };
  // roles.js SKEW_SEVERITY_COLORS: a severity drawn in this colour there is
  // information, not a problem.
  var MUTED = 'var(--text-muted)';
  // Observer score floor (Q3: "below a threshold"): under the Observers
  // list's warn band (ObserverScoreUI.band: < 60 is 'bad'). The built-in;
  // MyMeshSettings.SETTINGS.DEFAULTS.scoreFloor is the same value (a test
  // pins the two together).
  var SCORE_FLOOR = 60;
  // #1303 M6: the clock-skew floor. A clock item is listed when its
  // severity's rank is at least the floor's: 'warning' (the built-in) lists
  // all four, 'critical' drops the minute-scale ones, 'absurd' keeps only
  // a clock off by more than 30 days. The item's own severity is unchanged.
  var SKEW_RANK = { warning: 1, bimodal_clock: 1, critical: 2, absurd: 3 };
  var SKEW_FLOOR = 'warning';

  var SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
  // Within one severity, the rule order of the plan's table.
  var RULE_RANK = { silent: 0, clock: 1, adverts: 2, score: 3, position: 4 };
  var POSITION_ROLES = { repeater: true, room: true };

  var TITLES = {
    silent: 'Silent',
    clock: 'Clock skewed',
    adverts: 'Advert interval off',
    score: 'Observer score low',
    position: 'Position missing'
  };
  var SKEW_TEXT = {
    warning: 'clock off by minutes',
    bimodal_clock: 'clock jumps between good and bad times',
    critical: 'clock off by hours or days',
    absurd: 'clock off by more than 30 days',
    no_clock: 'clock never set'
  };

  function num(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function str(v) { return v === null || v === undefined ? '' : String(v); }
  function lower(v) { return str(v).toLowerCase(); }

  /**
   * entryOf(summaryNode, extras, deps) -> the view entry every rule reads.
   *   summaryNode: one entry of /api/my-mesh/summary `nodes`.
   *   extras: { name (the My nodes name), observerReportedAt, score (the
   *             observer score number, or null), advertVerdict
   *             (RecommendedAdverts.verdict or null), link (the account
   *             link, or null) }
   *   deps.evidence: MyMeshActivity.statusEvidence (injected for tests).
   */
  function entryOf(s, extras, deps) {
    s = s || {};
    extras = extras || {};
    var evidenceOf = (deps && deps.evidence) ||
      (root && root.MyMeshActivity ? root.MyMeshActivity.statusEvidence : null);
    var key = lower(s.key);
    var found = s.found === true;
    var role = found ? lower(s.role) : '';
    var ev = found && evidenceOf
      ? evidenceOf({ node: { role: role }, stats: s.stats || {}, observerReportedAt: extras.observerReportedAt, nowMs: deps && deps.nowMs })
      : null;
    var skew = s.clockSkew && typeof s.clockSkew === 'object' ? s.clockSkew : null;
    var link = extras.link && typeof extras.link === 'object' ? extras.link : null;
    return {
      key: key,
      found: found,
      name: str((found && s.name) || extras.name || key.slice(0, 12)),
      role: role,
      owned: !!link,
      tier: link ? str(link.tier) : '',
      // The card's own evidence (my-mesh-overview.js draws the badge from it).
      evidence: ev,
      status: ev ? ev.status : null,
      statusAt: ev ? ev.statusAt || null : null,
      quiet: !!(ev && ev.quiet),
      hasPosition: found ? s.hasPosition === true : null,
      skewSeverity: skew ? lower(skew.severity) : '',
      skewSec: skew ? num(skew.skewSec) : null,
      advertStatus: extras.advertVerdict && typeof extras.advertVerdict === 'object' ? str(extras.advertVerdict.status) : '',
      score: num(extras.score)
    };
  }

  // An item carries only what the List reads: the key and severity (the
  // marker and the attention sort), the rule (the order) and the words of
  // the marker's tooltip.
  function item(e, rule, severity, detail) {
    return { key: e.key, rule: rule, severity: severity, title: TITLES[rule], detail: detail };
  }

  /**
   * floorsOf(floors) -> { skew: rank, score: number }: the caller's valid
   * floors, else the built-ins.
   */
  function floorsOf(f) {
    f = f && typeof f === 'object' ? f : {};
    var score = f.scoreFloor;
    return {
      skew: SKEW_RANK[f.skewFloor] && f.skewFloor !== 'bimodal_clock' ? SKEW_RANK[f.skewFloor] : SKEW_RANK[SKEW_FLOOR],
      score: typeof score === 'number' && Number.isFinite(score) ? score : SCORE_FLOOR
    };
  }

  /**
   * itemsOf(entry, floors) -> the attention items of one view entry,
   * unordered. floors (optional): { skewFloor, scoreFloor }
   * (MyMeshSettings.floors).
   */
  function itemsOf(e, floors) {
    var out = [];
    if (!e || !e.found) return out;
    var fl = floorsOf(floors);
    if (e.status === 'silent') {
      out.push(item(e, 'silent', 'high', 'longer than the ' + (e.role || 'node') + ' threshold'));
    }
    var skewSev = SKEW_SEVERITY[e.skewSeverity];
    if (skewSev && SKEW_RANK[e.skewSeverity] >= fl.skew) {
      out.push(item(e, 'clock', skewSev, SKEW_TEXT[e.skewSeverity]));
    }
    // Only while the operator's recommended-advert check is on: the verdict
    // is null otherwise. 'provisional' is not an item: the route classes may
    // still change (RecommendedAdverts).
    if (e.advertStatus === 'deviation') {
      out.push(item(e, 'adverts', 'medium', 'differs from the recommended settings'));
    }
    if (e.score !== null && e.score < fl.score) {
      out.push(item(e, 'score', 'medium', 'score ' + Math.round(e.score) + ' % (below ' + fl.score + ' %)'));
    }
    if (e.hasPosition === false && POSITION_ROLES[e.role]) {
      out.push(item(e, 'position', 'low', 'no position in its adverts'));
    }
    return out;
  }

  /**
   * clockInfo(entry) -> { severity, label, color, text } for a clock
   * severity that the shared roles.js mapping (SKEW_SEVERITY_COLORS /
   * SKEW_SEVERITY_LABELS) draws muted, today no_clock; null otherwise (a
   * real problem is an attention item instead).
   */
  function clockInfo(e) {
    var sev = e && e.skewSeverity;
    var colors = root && root.SKEW_SEVERITY_COLORS, labels = root && root.SKEW_SEVERITY_LABELS;
    if (!sev || SKEW_SEVERITY[sev] || !colors || colors[sev] !== MUTED) return null;
    return { severity: sev, label: (labels && labels[sev]) || sev, color: colors[sev], text: SKEW_TEXT[sev] || '' };
  }

  function compare(a, b) {
    return (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) ||
      (RULE_RANK[a.rule] - RULE_RANK[b.rule]) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  }

  /**
   * build(entries, floors) -> { split, owned: [items], watched: [items] }.
   * floors (optional): the viewer's { skewFloor, scoreFloor } (#1303 M6).
   * split is false when no entry is owned (Q4); then every item is in
   * `owned` (the primary list) and `watched` is empty. Each list is
   * ordered by severity, then rule and key, so it is stable.
   */
  function build(entries, floors) {
    var list = Array.isArray(entries) ? entries : [];
    var split = list.some(function (e) { return e && e.owned; });
    var owned = [], watched = [];
    for (var i = 0; i < list.length; i++) {
      var items = itemsOf(list[i], floors);
      var into = !split || list[i].owned ? owned : watched;
      for (var j = 0; j < items.length; j++) into.push(items[j]);
    }
    owned.sort(compare);
    watched.sort(compare);
    return { split: split, owned: owned, watched: watched };
  }

  function ms(v) {
    if (v === null || v === undefined || v === '') return null;
    var t = typeof v === 'number' ? v : Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }

  /**
   * strip(entries) -> the summary strip's counts, from the same statuses
   * as the cards: { total, healthy, degraded, quiet, silent, unknown,
   * failed, lastHeardAt }. quiet is the degraded status of a quiet role
   * (shown as "Quiet" on its card); unknown is a node the server does not
   * know; failed is one whose data did not load (entry.loadError: the
   * request failed, or the key was not sent), which says nothing about
   * whether it was heard (#1303 M2 review F2).
   */
  function strip(entries) {
    var c = { total: 0, healthy: 0, degraded: 0, quiet: 0, silent: 0, unknown: 0, failed: 0, lastHeardAt: null };
    var newest = null;
    (Array.isArray(entries) ? entries : []).forEach(function (e) {
      if (!e) return;
      c.total++;
      if (e.loadError) c.failed++;
      else if (e.status === 'healthy') c.healthy++;
      else if (e.status === 'degraded') { if (e.quiet) c.quiet++; else c.degraded++; }
      else if (e.status === 'silent') c.silent++;
      else c.unknown++;
      var t = ms(e.statusAt);
      if (t !== null && (newest === null || t > newest)) { newest = t; c.lastHeardAt = e.statusAt; }
    });
    return c;
  }

  /** The strip's words, without the time ("5 of 6 active · 1 degraded …"). */
  function stripParts(c) {
    var parts = [c.healthy + ' of ' + c.total + ' active', c.degraded + ' degraded'];
    if (c.quiet) parts.push(c.quiet + ' quiet');
    parts.push(c.silent + ' silent');
    if (c.unknown) parts.push(c.unknown + ' not heard yet');
    if (c.failed) parts.push(c.failed + ' could not load');
    return parts;
  }

  // Every item of a build() result, owned and watched.
  function eachItem(att, fn) {
    if (!att) return;
    [att.owned, att.watched].forEach(function (l) { (Array.isArray(l) ? l : []).forEach(fn); });
  }

  /**
   * worstByKey(build()) -> { key: 'high' | 'medium' | 'low' }: each node's
   * worst item, the input of the List view's "attention" sort (#1303 M3).
   */
  function worstByKey(att) {
    var out = {};
    eachItem(att, function (it) {
      var have = out[it.key];
      if (have === undefined || SEVERITY_RANK[it.severity] < SEVERITY_RANK[have]) out[it.key] = it.severity;
    });
    return out;
  }

  /**
   * reasonsByKey(build()) -> { key: ['Clock skewed: clock off by hours or
   * days', ...] }: the words of each node's items, worst first (the order
   * of build()), for the List row marker's tooltip and label (owner
   * decision 2026-12-16).
   */
  function reasonsByKey(att) {
    var out = {};
    eachItem(att, function (it) {
      (out[it.key] || (out[it.key] = [])).push(it.title + (it.detail ? ': ' + it.detail : ''));
    });
    return out;
  }

  root.MyMeshAttention = {
    SCORE_FLOOR: SCORE_FLOOR,
    SKEW_FLOOR: SKEW_FLOOR,
    SKEW_SEVERITY: SKEW_SEVERITY,
    entryOf: entryOf,
    itemsOf: itemsOf,
    clockInfo: clockInfo,
    build: build,
    strip: strip,
    stripParts: stripParts,
    worstByKey: worstByKey,
    reasonsByKey: reasonsByKey
  };
})(typeof window !== 'undefined' ? window : this);
