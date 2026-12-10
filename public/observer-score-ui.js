/* #1183 M2 — the observer score on screen: the Observers list cell, the
 * breakdown (opened on demand), the help topic for each deduction and the
 * #/observers?sort= deep link.
 *
 * The score itself is ObserverScore (observer-score.js, M1). This file only
 * draws it:
 *   - cellHtml(result) is an HTML string for the row template: the number,
 *     the band and a CSS bar on ONE span. The bar width is a data-w decile
 *     matched by 11 CSS rules, not a per-row inline style. It carries no observer text, no
 *     per-row SVG and no <button> (the per-row cost #1199 had to remove), and
 *     no listener: observers.js delegates clicks and keys on
 *     [data-action="obs-score"].
 *   - breakdownContent / topicContent are built with createElement +
 *     textContent only, and only when opened.
 *   - The sheet is #1182's (ObserverPosition.openSheet); the Position topic
 *     is #1182's help, unchanged.
 *   - scoreStatCard is the detail page's Score card in its stat grid; the
 *     card opens scoreCard, the same breakdown inline on the grid row
 *     right below the card.
 * Help texts were checked against the uploaders' sources (the ESP32
 * observer firmware's MQTT docs, meshcoretomqtt, meshcore-packet-capture)
 * and CoreScope's ingestor; see the PR for the citations.
 */
(function () {
  'use strict';

  var TOPICS = ['reporting', 'position', 'packets', 'clock', 'clock-offset', 'neighbors'];
  var MINUS = '−';
  var SORT_KEY = /^[a-z][a-z0-9_]{0,40}$/;

  function band(score) { return score >= 90 ? 'good' : score >= 60 ? 'warn' : 'bad'; }

  function deductionCount(result) {
    var n = 0, list = (result && result.components) || [];
    for (var i = 0; i < list.length; i++) if (list[i].lost > 0) n++;
    return n;
  }

  // ariaLabel(result) -> "Score 85 %, 2 deductions".
  function ariaLabel(result) {
    var n = deductionCount(result);
    return 'Score ' + result.score + ' %'
      + (result.capped ? ', capped while offline' : '')
      + ', ' + (n === 0 ? 'no deductions' : n === 1 ? '1 deduction' : n + ' deductions');
  }

  // cellHtml(result) -> the Score cell's content as an HTML string. Only
  // numbers and fixed words: the result never carries the observer's text.
  function cellHtml(result) {
    if (!result || !isFinite(result.score)) return '<span class="text-muted">—</span>';
    var s = Math.max(0, Math.min(100, Math.round(result.score)));
    return '<span class="obs-score obs-score-' + band(s) + '" data-action="obs-score" role="button" tabindex="0"'
      + ' aria-haspopup="dialog" aria-label="' + ariaLabel(result) + '" data-w="' + Math.round(s / 10) + '">' + s + ' %</span>';
  }

  function deductionText(c) { return c.label + ' ' + MINUS + c.lost; }

  function mk(d, tag, cls, text) {
    var e = d.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // breakdownContent(result, o, doc, {onHelp(topic, button)}) -> DOM: the
  // total, the deductions (largest first) as buttons that open their help,
  // then the components that cost nothing, and n/a ones muted with the
  // reason.
  function breakdownContent(result, o, doc, opts) {
    var d = doc || document;
    opts = opts || {};
    var root = mk(d, 'div', 'obs-score-breakdown');
    var head = mk(d, 'p', 'obs-score-head');
    head.appendChild(mk(d, 'span', 'obs-score-total obs-score-' + band(result.score), result.score + ' %'));
    root.appendChild(head);
    if (result.capped) {
      var cap = S() ? S().resolveConfig(window.OBSERVER_SCORE_CONFIG).offlineCap : result.score;
      root.appendChild(mk(d, 'p', 'obs-score-capped', 'Offline: the score is capped at ' + cap + ' %. Fix the reporting first; the other items count again once it is back.'));
    }
    var deds = S() ? S().deductions(result) : [];
    if (deds.length) {
      root.appendChild(mk(d, 'h4', null, 'What to fix'));
      var ul = mk(d, 'ul', 'obs-score-deds');
      deds.forEach(function (c) {
        var li = mk(d, 'li');
        var btn = mk(d, 'button', 'obs-score-ded obs-score-ded-' + c.state);
        btn.type = 'button';
        btn.setAttribute('data-help', c.help);
        btn.appendChild(mk(d, 'span', 'obs-score-ded-label', deductionText(c)));
        btn.appendChild(mk(d, 'span', 'obs-score-ded-detail', c.detail));
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          e.preventDefault();
          if (typeof opts.onHelp === 'function') opts.onHelp(c.help, btn);
        });
        li.appendChild(btn);
        ul.appendChild(li);
      });
      root.appendChild(ul);
    } else {
      root.appendChild(mk(d, 'p', 'obs-score-none', 'Nothing to fix.'));
    }
    var rest = ((result && result.components) || []).filter(function (c) { return !(c.lost > 0); });
    if (rest.length) {
      root.appendChild(mk(d, 'h4', null, 'Checked'));
      var ok = mk(d, 'ul', 'obs-score-rest');
      rest.forEach(function (c) {
        ok.appendChild(mk(d, 'li', c.state === 'na' ? 'obs-score-na text-muted' : 'obs-score-ok', c.label + ' — ' + c.detail));
      });
      root.appendChild(ok);
    }
    return root;
  }

  function S() { return typeof window !== 'undefined' && window.ObserverScore; }
  function P() { return typeof window !== 'undefined' && window.ObserverPosition; }

  // guideUrl(anchor) -> the owner-guide section, on the repository copy
  // #1182's help links to (ObserverPosition.guideUrl(): window.SOURCE_REPO_URL,
  // https only), or '' without one, so no broken link is drawn.
  function guideUrl(anchor) {
    var base = P() && typeof P().guideUrl === 'function' ? P().guideUrl() : '';
    return base ? base.split('#')[0] + '#' + anchor : '';
  }

  // Each topic: a title, a lead, steps (strings, or parts with ['code', s])
  // and its owner-guide section.
  var TOPIC_TEXT = {
    reporting: {
      title: 'The observer is not reporting',
      lead: 'CoreScope marks an observer Online, Stale or Offline by when it last heard from it: a status message or a packet.',
      steps: [
        ['Check that the uploader is running. On a Linux host, for example ', ['code', 'systemctl status mctomqtt'], '; on the observer firmware, ', ['code', 'get mqtt.status'], '.'],
        ['Check the broker address and login. A broker that uses tokens refuses a client whose clock is wrong.'],
        ['Check the network (Wi-Fi signal, firewall).'],
        ['Status must go to ', ['code', 'meshcore/<IATA>/<public key>/status'], '. If the operator limits observers to some regions, the IATA code must be one of them.'],
      ],
      note: 'Stale and Offline follow the operator’s thresholds (by default 1 h and 24 h).',
      anchor: 'score-reporting',
    },
    packets: {
      title: 'Status arrives, packets do not',
      lead: 'The observer’s status messages arrive, but its received packets do not (or stopped more than an hour before the last status).',
      steps: [
        ['Observer firmware: ', ['code', 'get mqtt.rx'], ' must be on, and the broker’s filter must not be ', ['code', 'none'], '.'],
        ['meshcoretomqtt: the radio needs a firmware build with packet logging (', ['code', 'MESH_PACKET_LOGGING=1'], '). Without it, only status is sent.'],
        ['meshcore-packet-capture: check the link to the companion radio (Bluetooth, serial or TCP).'],
        ['Check the IATA code: a per-source region filter drops packets but keeps status; the operator’s global observer-region limit drops both.'],
      ],
      anchor: 'score-packets',
    },
    clock: {
      title: 'Timestamps without a time zone',
      lead: 'This observer sends timestamps with no time zone. CoreScope reads them as UTC, and they were more than 15 minutes off, so its packet times are replaced by the time they arrived.',
      steps: [
        ['Update the uploader. Current versions of meshcoretomqtt and meshcore-packet-capture send UTC with a time zone, and so does the observer firmware.'],
        ['Or set the host’s clock to UTC.'],
        ['The warning clears itself 24 h after the last off timestamp.'],
      ],
      anchor: 'score-naive-timestamps',
    },
    'clock-offset': {
      title: 'The clock is off from the mesh',
      lead: 'This observer’s receive times differ from what other observers report for the same packets by 5 minutes or more.',
      steps: [
        ['The time comes from the uploader’s host (or the observer firmware’s own clock), not from the radio.'],
        ['Linux host: turn on time sync (NTP) and check it with ', ['code', 'timedatectl'], '.'],
        ['Observer firmware: check with ', ['code', 'get mqtt.ntp.diag'], ', and set a time server with ', ['code', 'set mqtt.ntp <host>'], ' if needed.'],
      ],
      note: 'The offset is measured from packets heard by two or more observers. At the default weights, 5 minutes off costs half and 1 hour off costs it all.',
      anchor: 'score-clock-offset',
    },
    neighbors: {
      title: 'Neighbour reports stopped',
      lead: 'This observer used to send neighbour reports, but has not sent one within the time the score allows.',
      steps: [
        ['Observer firmware: check ', ['code', 'get mqtt.neighbors'], '. For a CoreScope broker it must be on: ', ['code', 'set mqtt.neighbors on'], '.'],
        ['Check ', ['code', 'get mqtt.status'], ': it shows when the next report is due.'],
        ['Check the observer’s clock. A report more than 15 minutes ahead, or with no time zone in its timestamp, is not counted. A clock running behind makes reports look old.'],
      ],
      note: 'Neighbour reports are optional and not on every device, so an observer that has never sent one loses nothing.',
      anchor: 'score-neighbour-reports',
    },
  };

  function para(d, tag, parts) {
    var p = mk(d, tag);
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (typeof part === 'string') p.appendChild(d.createTextNode(part));
      else p.appendChild(mk(d, 'code', null, part[1]));
    }
    return p;
  }

  function link(d, href, text) {
    var a = mk(d, 'a', null, text);
    a.href = href;
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    return a;
  }

  // topicContent(topic, o, doc) -> {title, body, testid} or null.
  function topicContent(topic, o, doc) {
    var d = doc || document;
    if (topic === 'position') {
      var pos = P();
      if (!pos) return null;
      return {
        title: pos.positionState(o) === 'approx' ? 'Set a real position' : 'How to set your observer’s position',
        body: pos.helpContent(o, d), testid: 'obs-position-help',
      };
    }
    if (!Object.prototype.hasOwnProperty.call(TOPIC_TEXT, topic)) return null;
    var t = TOPIC_TEXT[topic];
    var root = mk(d, 'div', 'obs-pos-help-body');
    var name = String((o && (o.name || o.id)) || 'This observer');
    root.appendChild(mk(d, 'p', 'obs-pos-help-lead', name));
    root.appendChild(mk(d, 'p', null, t.lead));
    var ol = mk(d, 'ol');
    for (var i = 0; i < t.steps.length; i++) ol.appendChild(para(d, 'li', t.steps[i]));
    root.appendChild(ol);
    if (t.note) root.appendChild(mk(d, 'p', 'obs-pos-help-note text-muted', t.note));
    var foot = mk(d, 'p', 'obs-pos-help-links');
    var guide = guideUrl(t.anchor);
    if (guide) {
      foot.appendChild(link(d, guide, 'Full guide →'));
      root.appendChild(foot);
    }
    return { title: t.title, body: root, testid: 'obs-help' };
  }

  // openHelp(anchor, topic, o, refind?) — the generalised #1182
  // openPositionHelp: one help topic in the shared sheet.
  function openHelp(anchor, topic, o, refind) {
    var pos = P();
    if (!pos) return null;
    if (topic === 'position') {
      if (!refind) return pos.openPositionHelp(anchor, o);
    }
    var c = topicContent(topic, o, document);
    if (!c) return null;
    return pos.openSheet(anchor, { title: c.title, body: c.body, testid: c.testid, topic: topic, refind: refind });
  }

  // openBreakdown(anchor, o, result, refind) — the breakdown in the shared
  // sheet. A deduction opens its help in the same place; closing that help
  // returns focus to `anchor` (the score cell), not to the gone button.
  function openBreakdown(anchor, o, result, refind) {
    var pos = P();
    if (!pos || !result) return null;
    var body = breakdownContent(result, o, document, {
      onHelp: function (topic) { openHelp(anchor, topic, o, refind); },
    });
    return pos.openSheet(anchor, {
      title: 'Observer score', body: body, testid: 'obs-score-breakdown', topic: 'score', refind: refind,
    });
  }

  // parseSortLink(hash) -> {column, direction: 'asc'|'desc'|null} | null.
  // The column is only shape-checked here; the caller ignores a key its
  // table does not have.
  function parseSortLink(hash) {
    var q = String(hash || '');
    var at = q.indexOf('?');
    if (at < 0) return null;
    var params = new URLSearchParams(q.slice(at + 1));
    var col = String(params.get('sort') || '');
    if (!SORT_KEY.test(col)) return null;
    var dir = String(params.get('dir') || '').toLowerCase();
    return { column: col, direction: dir === 'asc' || dir === 'desc' ? dir : null };
  }

  // withSortLink(hash, column, direction) -> the hash with ?sort=&dir=.
  function withSortLink(hash, column, direction) {
    var pos = P();
    var set = { sort: column, dir: direction };
    if (pos && pos.withHashParams) return pos.withHashParams(hash, set);
    return hash;
  }

  // #1183 M3: the owner guide's overview of the score, and every section
  // the help links to (test-issue-1183-m3-score-detail.js checks each one is
  // a heading in docs/user-guide/owner-guide.md). Position's help is
  // #1182's and links to its own section (ObserverPosition.GUIDE_PATH).
  var OVERVIEW_ANCHOR = 'observer-score';
  var GUIDE_ANCHORS = [OVERVIEW_ANCHOR].concat(Object.keys(TOPIC_TEXT).map(function (k) { return TOPIC_TEXT[k].anchor; }));

  // scoreCard(result, o, doc, {headingId, title, loading, onHelp(topic, button)})
  // -> DOM: the detail page's score breakdown panel. The heading is the ?section=score
  // target (focusable, not tabbable); below it the same breakdown as the
  // list's sheet and slide-over, then a link to the guide's overview. With
  // no result: "Loading…" while the clock data is on its way, else a plain
  // "No score" line, never a made-up number.
  function scoreCard(result, o, doc, opts) {
    var d = doc || document;
    opts = opts || {};
    var card = mk(d, 'section', 'node-full-card obs-score-card');
    card.setAttribute('data-testid', 'obs-detail-score');
    var h = mk(d, 'h3', 'obs-score-card-heading', opts.title || 'Score');
    h.setAttribute('tabindex', '-1');
    if (opts.headingId) {
      h.id = opts.headingId;
      card.setAttribute('aria-labelledby', opts.headingId);
    }
    card.appendChild(h);
    if (result && isFinite(result.score)) {
      card.appendChild(breakdownContent(result, o, d, { onHelp: opts.onHelp }));
    } else if (opts.loading) {
      card.appendChild(mk(d, 'p', 'text-muted obs-score-loading', 'Loading…'));
    } else {
      card.appendChild(mk(d, 'p', 'text-muted obs-score-unavailable', 'No score for this observer.'));
    }
    var guide = guideUrl(OVERVIEW_ANCHOR);
    if (guide) {
      var foot = mk(d, 'p', 'obs-pos-help-links');
      foot.appendChild(link(d, guide, 'How the score works →'));
      card.appendChild(foot);
    }
    return card;
  }

  // statHint(result) -> the one line under the score on the stat card.
  function statHint(result) {
    if (result.capped) return 'Offline, capped';
    var n = deductionCount(result);
    return n === 0 ? 'Nothing to fix' : n === 1 ? '1 thing to fix' : n + ' things to fix';
  }

  // scoreStatCard(result, doc, {loading, expanded, controls}) -> DOM: the
  // detail page's Score card in .obs-info-grid, a stat card like Status:
  // "Score", the score with the band's bar under it (as in the breakdown)
  // and one hint line. The whole card is ONE <button> that shows or hides
  // the breakdown panel (controls: the panel's id, aria-expanded from
  // expanded); the caller wires the click. Numbers and fixed words only.
  function scoreStatCard(result, doc, opts) {
    var d = doc || document;
    opts = opts || {};
    var btn = mk(d, 'button', 'stat-card obs-score-stat');
    btn.type = 'button';
    btn.setAttribute('data-testid', 'obs-detail-score-card');
    btn.setAttribute('data-obs-card', 'score');
    btn.setAttribute('aria-expanded', opts.expanded ? 'true' : 'false');
    if (opts.controls) btn.setAttribute('aria-controls', opts.controls);
    btn.appendChild(mk(d, 'span', 'stat-label', 'Score'));
    var hint;
    if (result && isFinite(result.score)) {
      var s = Math.max(0, Math.min(100, Math.round(result.score)));
      btn.appendChild(mk(d, 'span', 'stat-value obs-score-stat-value obs-score-' + band(s), s + ' %'));
      hint = statHint(result);
    } else {
      btn.appendChild(mk(d, 'span', 'stat-value obs-score-stat-value text-muted', opts.loading ? 'Loading…' : '—'));
      hint = opts.loading ? '' : 'No score';
    }
    var foot = mk(d, 'span', 'obs-score-stat-hint');
    if (hint) foot.appendChild(d.createTextNode(hint + ' '));
    var svg = d.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ph-icon obs-score-stat-caret');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = d.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-caret-down');
    svg.appendChild(use);
    foot.appendChild(svg);
    btn.appendChild(foot);
    return btn;
  }

  var api = {
    TOPICS: TOPICS, GUIDE_ANCHORS: GUIDE_ANCHORS, scoreCard: scoreCard, scoreStatCard: scoreStatCard, band: band, ariaLabel: ariaLabel, cellHtml: cellHtml, deductionText: deductionText,
    breakdownContent: breakdownContent, openBreakdown: openBreakdown, topicContent: topicContent, openHelp: openHelp,
    parseSortLink: parseSortLink, withSortLink: withSortLink,
    // #1183 M4: the customizer's Observer score block links its section.
    guideUrl: guideUrl,
  };
  if (typeof window !== 'undefined') window.ObserverScoreUI = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
