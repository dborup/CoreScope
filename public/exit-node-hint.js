/* #1282 — the "behaves like an exit node" hint: the one JS helper.
 *
 * The server (M1a) counts each candidate observer's logins and session
 * requests and sends, per observer, role_hint ("exitnode" or null) and
 * role_hint_basis (the measurements, the server's per-check results and
 * flagged). /api/config/client exitNodeHint carries the server's resolved
 * thresholds; roles.js keeps it as window.EXIT_NODE_HINT_CONFIG.
 *
 *   resolveConfig(serverBlock, override) -> the effective config: the
 *     server block (else DEFAULTS), with the five thresholds of override on
 *     top (Q7: windowDays and roles stay server-only).
 *   evaluate(basis, cfg) -> { checks: { key: true|false|null }, flagged },
 *     the same checks as the Go applyObserverRoleHint: null = the condition
 *     is off, and flagged = no enabled check failed.
 *   hintShown(obs) -> whether the list shows the hint badge: the server's
 *     role_hint or the local verdict while tuning, subject to the same
 *     precedence (device > rule > hint).
 *   badge(obs, doc) / tooltipText(basis) -> the muted list badge: a
 *     one-line "≈ Exit node" (#1329 N1), the full wording in its tooltip.
 *   slideOverDetail(obs, doc) -> the phone slide-over's hint row, the
 *     counts spelled out (touch has no tooltip, #1329 N2).
 *   precedenceText(basis, role) -> for an exit the rule or the device
 *     defined (the server's suppressedBy), the line that says so.
 *   section(obs, cfg, doc) -> the detail page's "Exit-node hint" table;
 *     for a defined exit, its "Measured exit traffic" under the
 *     precedence line (owner request on #1282, 2026-12-15); "Measured
 *     traffic" when the device withdrew the role (#1329 N4).
 *
 * Every string here is a constant or a number formatted here; the DOM is
 * built with createElement/textContent, never HTML strings.
 */
(function () {
  'use strict';

  // The server's defaults (cmd/server/exit_node_hint.go
  // defaultExitNodeHintConfig), used only until /api/config/client answers
  // or against a server without #1282.
  var DEFAULTS = {
    enabled: true,
    windowDays: 7,
    roles: ['companion'],
    minLoginsHeardByOthers: 1,
    minSessionReqPerDay: 160, // owner decision on #1282, 2026-12-15 (was 200)
    minActiveHours: 20,
    minAnonReqPerDay: null,
    maxMedianAnonGapSec: null,
  };

  // The five conditions, in the order of the plan (R2-R6). `max` is the
  // only "at most" condition; `whole` thresholds are counts.
  var CHECKS = [
    { key: 'loginsHeardByOthers', cfg: 'minLoginsHeardByOthers', label: 'Logins heard by other observers', whole: true },
    { key: 'sessionReqPerDay', cfg: 'minSessionReqPerDay', label: 'Session requests a day' },
    { key: 'activeHours', cfg: 'minActiveHours', label: 'Hours of the day with session requests', whole: true, max: 24 },
    { key: 'anonReqPerDay', cfg: 'minAnonReqPerDay', label: 'Logins a day' },
    { key: 'medianAnonGapSec', cfg: 'maxMedianAnonGapSec', label: 'Median gap between logins', atMost: true, unit: ' s' },
  ];
  var THRESHOLD_KEYS = CHECKS.map(function (c) { return c.cfg; });

  var LABEL = 'Behaves like an exit node';
  // The list's one-line label (#1329 N1): "≈" is the list's estimate mark
  // (the ≈ position chip, #1182); the dashed outline keeps it apart from
  // the filled Exit node badge.
  var LIST_LABEL = '≈ Exit node';

  function has(o, k) { return !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k); }

  // A dot or comma before exactly three digits may be a pasted thousands
  // separator: 1,000 or 1.000. Refuse it rather than save 1 (#1459). A group
  // never starts with 0, so 0,125 is a decimal.
  var GROUPED = /^[1-9]\d{0,2}[.,]\d{3}$/;

  // A threshold: null (off) or a finite number >= 0 (a whole number for
  // counts, at most 24 for hours). undefined for anything else.
  function threshold(v, check) {
    if (v === null) return null;
    if (typeof v === 'string') {
      // Read the text ourselves. A number input may drop the comma in 10,5.
      var text = v.trim();
      if (!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(text) || GROUPED.test(text)) return undefined;
      v = Number(text.replace(',', '.'));
    }
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return undefined;
    if (check.whole && v !== Math.floor(v)) return undefined;
    if (v > (check.max == null ? 2147483647 : check.max)) return undefined;
    return v;
  }

  // The message for a typed value threshold() refuses, '' when it accepts it.
  function thresholdError(v, check) {
    if (threshold(v, check) !== undefined) return '';
    if (check.max !== 24 && typeof v === 'string' && GROUPED.test(v.trim())) {
      return 'Type the number without a thousands separator, for example 1000.' +
        (check.whole ? '' : ' For a decimal, use one or two digits after the comma or dot.');
    }
    if (check.max === 24) return 'Enter a whole number from 0 to 24.';
    return 'Enter a ' + (check.whole ? 'whole ' : '') + 'number, 0 or more.';
  }

  function resolveConfig(serverBlock, override) {
    var out = {
      enabled: DEFAULTS.enabled, windowDays: DEFAULTS.windowDays, roles: DEFAULTS.roles.slice(),
    };
    var src = serverBlock && typeof serverBlock === 'object' ? serverBlock : {};
    if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
    var wd = Number(src.windowDays);
    if (has(src, 'windowDays') && isFinite(wd) && wd >= 1 && wd <= 14 && wd === Math.floor(wd)) out.windowDays = wd;
    if (Array.isArray(src.roles) && src.roles.length) {
      out.roles = src.roles.filter(function (r) { return typeof r === 'string'; }).map(function (r) { return r.trim().toLowerCase(); });
    }
    CHECKS.forEach(function (c) {
      var v = has(src, c.cfg) ? threshold(src[c.cfg], c) : undefined;
      out[c.cfg] = v === undefined ? DEFAULTS[c.cfg] : v;
      if (has(override, c.cfg)) {
        var o = threshold(override[c.cfg], c);
        if (o !== undefined) out[c.cfg] = o;
      }
    });
    return out;
  }

  // The customizer stores a sparse delta. Never turn a missing or invalid
  // field into null (off), or accept a local role/window/enable switch.
  function cleanOverrides(raw, errors) {
    var out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    Object.keys(raw).forEach(function (key) {
      var check = CHECKS.find(function (c) { return c.cfg === key; });
      var value = check ? threshold(raw[key], check) : undefined;
      if (value !== undefined) out[key] = value;
      else if (errors) errors.push('Invalid exitNodeHint.' + key);
    });
    return out;
  }

  // A saved delta is meaningful only on top of the operator's settings.
  // Leave it in storage during an outage and use the verdict on each row.
  function localLimitsActive() {
    return !!(window.EXIT_NODE_HINT_CONFIG && window.EXIT_NODE_HINT_CONFIG.enabled !== false &&
      window.SITE_CONFIG && window.SITE_CONFIG.exitNodeHint);
  }

  function currentConfig() {
    var cfg = resolveConfig(window.EXIT_NODE_HINT_CONFIG,
      window.EXIT_NODE_HINT_CONFIG && window.SITE_CONFIG && window.SITE_CONFIG.exitNodeHint);
    if (!window.EXIT_NODE_HINT_CONFIG) cfg.unavailable = true;
    return cfg;
  }

  function num(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return NaN;
    var n = Number(v);
    return isFinite(n) ? n : NaN;
  }

  function evaluate(basis, cfg) {
    var c = cfg || resolveConfig(null, null);
    var checks = {};
    var flagged = !!basis;
    CHECKS.forEach(function (ch) {
      var t = c[ch.cfg];
      if (t === null || t === undefined) { checks[ch.key] = null; return; }
      var v = num(basis ? basis[ch.key] : NaN);
      var pass = !isNaN(v) && (ch.atMost ? v <= t : v >= t);
      checks[ch.key] = pass;
      if (!pass) flagged = false;
    });
    return { checks: checks, flagged: flagged };
  }

  function hintShown(obs) {
    if (!obs || obs.role != null || obs.role_source != null || suppressedBy(obs.role_hint_basis)) return false;
    if (window.EXIT_NODE_HINT_CONFIG && window.EXIT_NODE_HINT_CONFIG.enabled === false) return false;
    if (!localLimitsActive()) return obs.role_hint === 'exitnode';
    var b = obs.role_hint_basis;
    if (!b || typeof b !== 'object') return false;
    var cfg = currentConfig();
    return cfg.roles.indexOf(b.nodeRole) !== -1 && evaluate(b, cfg).flagged;
  }

  // Fixed formatting, independent of the browser's locale: "1,783", "254.1".
  function fmt(v, decimals) {
    var n = num(v);
    if (isNaN(n)) return '—';
    var s = n.toFixed(decimals || 0);
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }

  function formatValue(check, v) {
    if (check.key === 'activeHours') return isNaN(num(v)) ? '—' : fmt(v, 0) + ' of 24';
    var n = num(v);
    if (isNaN(n)) return '—';
    // The median of two whole-second gaps can end in half a second.
    var decimals = check.whole || (check.key === 'medianAnonGapSec' && Number.isInteger(n)) ? 0 : 1;
    return fmt(n, decimals) + (check.unit || '');
  }

  function formatThreshold(check, t) {
    if (t === null || t === undefined) return 'off';
    return (check.atMost ? '≤ ' : '≥ ') + (Number.isInteger(t) ? fmt(t, 0) : String(t)) + (check.unit || '');
  }

  // M1a serves daysPresent with two decimals (one hour is 0.04, not 0).
  var DAYS_DECIMALS = 2;

  // "254.1 session requests a day in 24 of 24 hours, …(96 h counted)".
  function countsText(basis) {
    var b = basis || {};
    var text = fmt(b.sessionReqPerDay, 1) + ' session requests a day in ' +
      fmt(b.activeHours, 0) + ' of 24 hours, ' + fmt(b.loginsHeardByOthers, 0) + ' logins heard by other observers, over ' +
      fmt(b.daysPresent, DAYS_DECIMALS) + ' days present';
    if (!isNaN(num(b.coverageHours))) text += ' (' + fmt(b.coverageHours, 0) + ' h counted)';
    return text;
  }

  function tooltipText(basis) {
    return LABEL + ': ' + countsText(basis) + '. A hint from its traffic, not its role (#1282).';
  }

  function badge(obs, doc) {
    if (!hintShown(obs)) return null;
    var span = doc.createElement('span');
    span.className = 'badge-exitnode-hint';
    span.setAttribute('data-observer-role-hint', 'exitnode');
    span.setAttribute('title', tooltipText(obs.role_hint_basis));
    span.setAttribute('aria-label', LABEL);
    span.textContent = LIST_LABEL;
    return span;
  }

  // The slide-over's hint row content (#1329 N2): the label, then the
  // counts as text. null when the list shows no hint badge.
  function slideOverDetail(obs, doc) {
    if (!hintShown(obs)) return null;
    var box = el(doc, 'div', 'obs-hint-detail');
    box.setAttribute('data-testid', 'obs-hint-detail');
    box.appendChild(el(doc, 'span', 'badge-exitnode-hint', LABEL));
    box.appendChild(el(doc, 'div', 'text-muted obs-hint-detail-counts',
      countsText(obs.role_hint_basis) + '. A hint from its traffic, not its role.'));
    // On a phone this panel covers the list header and its note (#1459).
    if (localLimitsActive()) {
      var note = el(doc, 'div', 'text-muted obs-hint-detail-counts', 'Exit-node limits set in this browser');
      note.setAttribute('data-testid', 'obs-local-limits');
      box.appendChild(note);
    }
    return box;
  }

  // The detail table's rows: one per condition, then the context rows.
  // state: 'pass' | 'fail' | 'off' | '' (no condition).
  function rows(basis, cfg) {
    var ev = evaluate(basis, cfg);
    var out = CHECKS.map(function (ch) {
      var r = ev.checks[ch.key];
      return {
        key: ch.key, label: ch.label,
        value: formatValue(ch, basis[ch.key]),
        threshold: formatThreshold(ch, cfg[ch.cfg]),
        state: r === null ? 'off' : (r ? 'pass' : 'fail'),
      };
    });
    out.push({ key: 'sessionDestinations', label: 'Session destinations', value: fmt(basis.sessionDestinations, 0), threshold: '', state: '' });
    out.push({ key: 'daysPresent', label: 'Days present', value: fmt(basis.daysPresent, DAYS_DECIMALS), threshold: '', state: '' });
    out.push({ key: 'coverageHours', label: 'Hours counted', value: fmt(basis.coverageHours, 0) + ' of ' + fmt(cfg.windowDays * 24, 0), threshold: '', state: '' });
    return { rows: out, flagged: ev.flagged };
  }

  // The server's suppressedBy: "rule" or "device" when that source gave
  // the observer its role (precedence device > rule > hint), else null.
  function suppressedBy(basis) {
    var by = basis && basis.suppressedBy;
    return by === 'rule' || by === 'device' ? by : null;
  }

  // The precedence line of a defined exit, whether or not the checks
  // pass; '' for an observer no rule or device gave a role. role is the
  // observer's role: a device that withdrew it (Q2) still comes first.
  function precedenceText(basis, role) {
    var by = suppressedBy(basis);
    if (!by) return '';
    var who = by === 'rule' ? 'Defined as an exit node by a firmware rule'
      : (role === 'exitnode' ? 'Defined as an exit node by the device itself' : 'The device reports its own role');
    return who + ', which comes before the hint: no hint badge is shown.';
  }

  function summaryText(basis, cfg) {
    var ev = evaluate(basis, cfg);
    var failed = 0, on = 0;
    CHECKS.forEach(function (ch) { if (ev.checks[ch.key] !== null) { on++; if (!ev.checks[ch.key]) failed++; } });
    var verdict = ev.flagged ? 'every enabled check passes.' : failed + ' of ' + on + ' enabled checks fail.';
    if (suppressedBy(basis)) return 'Against the hint\'s thresholds, ' + verdict;
    return ev.flagged ? LABEL + ': ' + verdict : 'Not flagged: ' + verdict;
  }

  var STATE_TEXT = { pass: 'Pass', fail: 'Fail', off: 'Off' };

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // The detail page's section, or null when there is nothing to show (an
  // older server without role_hint, or the hint switched off). An exit
  // the rule or the device defined gets the same table as its measured
  // exit traffic, under the precedence line: the server sends its basis
  // with role_hint null and suppressedBy set.
  function section(obs, cfg, doc) {
    if (!obs || !has(obs, 'role_hint') || !cfg || !cfg.enabled) return null;
    var basis = obs.role_hint_basis;
    var by = suppressedBy(basis);
    var defined = !!by;
    // A device that withdrew the role (Q2) is not an exit (#1329 N4).
    var title = !defined ? 'Exit-node hint'
      : (by === 'rule' || obs.role === 'exitnode' ? 'Measured exit traffic' : 'Measured traffic');
    var card = el(doc, 'div', 'node-full-card obs-exit-hint');
    card.setAttribute('data-testid', 'obs-exit-hint');
    var h = el(doc, 'h4', 'obs-exit-hint-heading', title);
    h.id = 'obsExitHintHeading';
    h.tabIndex = -1;
    card.appendChild(h);
    if (cfg.unavailable) {
      var verdict = hintShown(obs) ? 'The server flagged this observer as a possible exit node.'
        : 'The server did not flag this observer as a possible exit node.';
      card.appendChild(el(doc, 'p', 'text-muted obs-exit-hint-note',
        'Could not load the server limits. ' + (defined ? precedenceText(basis, obs.role) : verdict)));
      return card;
    }
    if (localLimitsActive()) {
      var note = el(doc, 'p', 'text-muted obs-exit-hint-note', 'Exit-node limits set in this browser');
      note.setAttribute('data-testid', 'obs-local-limits');
      card.appendChild(note);
    }
    if (!basis || typeof basis !== 'object') {
      // Q4: no basis = not a candidate. The detail response carries no
      // nodeRole, so "unknown" and "another role" are told apart only when
      // the server sends one.
      var role = typeof obs.nodeRole === 'string' && obs.nodeRole ? obs.nodeRole : '';
      card.appendChild(el(doc, 'p', 'text-muted obs-exit-hint-note',
        role ? 'Not a candidate: the node role is ' + role + ', and the hint looks only at ' + cfg.roles.join(', ') + '.'
          : 'Not a candidate: node role unknown (the hint looks only at ' + cfg.roles.join(', ') + ').'));
      return card;
    }
    var r = rows(basis, cfg);
    if (defined) {
      var prec = el(doc, 'p', 'obs-exit-hint-precedence', precedenceText(basis, obs.role));
      prec.setAttribute('data-testid', 'obs-exit-hint-precedence');
      card.appendChild(prec);
    }
    var summary = el(doc, 'p', 'obs-exit-hint-summary', summaryText(basis, cfg));
    summary.setAttribute('data-testid', 'obs-exit-hint-summary');
    card.appendChild(summary);
    var wrap = el(doc, 'div', 'obs-exit-hint-wrap');
    var table = el(doc, 'table', 'obs-exit-hint-table');
    table.appendChild(el(doc, 'caption', 'sr-only', defined ? title + ': each measurement against the hint\'s threshold'
      : 'Exit-node hint: each measurement against its threshold'));
    var thead = doc.createElement('thead');
    var trh = doc.createElement('tr');
    ['Measurement', 'Value', 'Threshold', 'Result'].forEach(function (t) {
      var th = el(doc, 'th', null, t);
      th.setAttribute('scope', 'col');
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);
    var tbody = doc.createElement('tbody');
    r.rows.forEach(function (row) {
      var tr = doc.createElement('tr');
      tr.setAttribute('data-hint-row', row.key);
      var th = el(doc, 'th', null, row.label);
      th.setAttribute('scope', 'row');
      tr.appendChild(th);
      tr.appendChild(el(doc, 'td', 'mono', row.value));
      tr.appendChild(el(doc, 'td', 'mono', row.threshold));
      var td = doc.createElement('td');
      if (row.state) {
        var mark = el(doc, 'span', 'obs-hint-state obs-hint-' + row.state, STATE_TEXT[row.state]);
        mark.setAttribute('data-hint-state', row.state);
        td.appendChild(mark);
      }
      tr.appendChild(td);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);
    return card;
  }

  window.ExitNodeHint = {
    CHECKS: CHECKS, threshold: threshold, thresholdError: thresholdError, cleanOverrides: cleanOverrides,
    DEFAULTS: DEFAULTS, THRESHOLD_KEYS: THRESHOLD_KEYS, LABEL: LABEL, LIST_LABEL: LIST_LABEL,
    resolveConfig: resolveConfig, currentConfig: currentConfig, evaluate: evaluate,
    localLimitsActive: localLimitsActive,
    hintShown: hintShown, tooltipText: tooltipText, badge: badge, slideOverDetail: slideOverDetail,
    rows: rows, summaryText: summaryText, precedenceText: precedenceText, section: section,
  };
})();
