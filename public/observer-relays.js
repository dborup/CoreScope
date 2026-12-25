/* observer-relays.js — "Repeaters your traffic depends on" on the observer
 * page (#951 M1), and the same section in node wording, "Where this node's
 * traffic goes", on the node page (M2, mounted by node-relays.js).
 *
 * Reads GET /api/observers/{id}/relays?hours=24|168, or
 * /api/nodes/{pubkey}/relays (anchor.kind "node"). The server decides what
 * a dependency is (rule B: sole-path share over unique packets, plus the
 * packet and sender-area minimums it returns in `rules`); this file only
 * words and lays it out. Share alone never makes a dependency here either.
 *
 * Wording follows section 8 of the #951 plan: "Only way in" vs "Carried
 * (had alternatives)", history is not a promise (never "you will lose N %"),
 * survivor bias, unnamed prefixes, direct packets left out, hidden
 * repeaters only as a count.
 *
 * Pure helpers (windowFromHash, windowHash, graphFromHash, graphHash,
 * groups, describe, pct, errorText) need no DOM; section(resp, opts, doc) and
 * errorSection(message, opts, doc) build the body with createElement and
 * textContent only. window.ObserverRelays in the browser, module.exports
 * in Node.
 *
 * #951 M3: under the lists, "Show as a graph" (RelayGraph.panel,
 * relay-graph.js) draws the same answer as a layered graph when pressed;
 * ?relaysGraph=1 keeps it open across a reload.
 *
 * VISIBLE_ROWS could go into the customizer later (AGENTS.md rule 8).
 */
(function () {
  'use strict';

  var TITLE = 'Repeaters your traffic depends on';
  // The words that differ by anchor: an observer's traffic comes in, a
  // node's goes on (#951 M2). Picked by the answer's anchor.kind, else
  // opts.kind (an error before any answer).
  var TEXT = {
    observer: {
      packets: '',
      depHeading: 'Only way in (all copies came through it)',
      belowHeading: 'Only way in, below the rule',
      only: 'came in only through',
      way: 'the only way in for',
      directOnly: "This observer reported only direct packets; they don't show where traffic came from.",
      survivor: 'Based on packets this observer did hear. Traffic that never arrived is not counted.',
      coverage: '',
    },
    node: {
      packets: ' it sent or relayed',
      depHeading: 'Only way out (all copies went on through it)',
      belowHeading: 'Only way out, below the rule',
      only: 'went on only through',
      way: 'the only way out for',
      directOnly: "Observers heard this node's packets only on direct routes; they don't show where traffic went.",
      survivor: 'Based on packets observers did hear. Traffic that never arrived is not counted.',
      coverage: "Sent counts only this node's own adverts; other packets it sent can't be told apart. A relayed copy counts only when its hash names this node without doubt.",
    },
  };
  function textOf(resp, kind) {
    var k = (resp && resp.anchor && resp.anchor.kind) || kind;
    return TEXT[k] || TEXT.observer;
  }
  var WINDOWS = [{ hours: 24, label: '24 h', param: null }, { hours: 168, label: '7 d', param: '7d' }];
  var VISIBLE_ROWS = 10; // "Carried" rows before "Show all"
  var PANEL_SECTIONS = ['score', 'score-data', 'obs-placement']; // ?section= values that open a panel

  function hashParams(hash) {
    var s = String(hash || '');
    var i = s.indexOf('?');
    return { base: i < 0 ? s : s.slice(0, i), params: new URLSearchParams(i < 0 ? '' : s.slice(i + 1)) };
  }

  // windowFromHash: 168 for ?relays=7d, else 24.
  function windowFromHash(hash) {
    return hashParams(hash).params.get('relays') === '7d' ? 168 : 24;
  }

  // relaysHash: hash with param name set to value (dropped for null) and
  // ?section=relays, so the link opens on this section. A section that
  // opens a panel (PANEL_SECTIONS) is kept, so the panel stays open on the
  // next reload; one that is only scrolled to gives way.
  function relaysHash(hash, name, value) {
    var h = hashParams(hash);
    if (value != null) h.params.set(name, value); else h.params.delete(name);
    if (PANEL_SECTIONS.indexOf(h.params.get('section')) < 0) h.params.set('section', 'relays');
    var qs = h.params.toString();
    return h.base + (qs ? '?' + qs : '');
  }

  // windowHash: hash with the window written (?relays=7d, or dropped for
  // 24 h).
  function windowHash(hash, hours) {
    return relaysHash(hash, 'relays', hours === 168 ? '7d' : null);
  }

  // graphFromHash: the graph is open (?relaysGraph=1, #951 M3).
  function graphFromHash(hash) {
    return hashParams(hash).params.get('relaysGraph') === '1';
  }

  // graphHash: hash with the graph open (relaysGraph=1) or closed.
  function graphHash(hash, open) {
    return relaysHash(hash, 'relaysGraph', open ? '1' : null);
  }

  function windowLabel(hours) {
    for (var i = 0; i < WINDOWS.length; i++) if (WINDOWS[i].hours === hours) return WINDOWS[i].label;
    return hours + ' h';
  }

  // pct: 0.236 -> "24%"; a non-zero share under 0.5 % -> "<1%".
  function pct(x) {
    var v = Number(x) || 0;
    if (v > 0 && v < 0.005) return '<1%';
    return Math.round(v * 100) + '%';
  }

  function count(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function rulesOf(resp) {
    var r = (resp && resp.rules) || {};
    return {
      share: r.dependency_min_sole_share != null ? r.dependency_min_sole_share : 0.2,
      packets: r.dependency_min_packets != null ? r.dependency_min_packets : 50,
      areas: r.dependency_min_sender_areas != null ? r.dependency_min_sender_areas : 2,
    };
  }

  // groups, each in the server's order (sole share, then share):
  //   dependencies  the server's verdict;
  //   belowRule     a named repeater that was the only way in for at least
  //                 the rule's share of the packets, but not a dependency
  //                 (too few packets or one sender area): it had no
  //                 alternative either, so it is not "carried";
  //   carried       the other named repeaters;
  //   unnamed       unnamed hop tokens. A 1-byte token can be several
  //                 repeaters, even across the copies of one packet, so it
  //                 never stands under "Only way in" (review 4).
  function groups(resp) {
    var deps = [], below = [], carried = [], unnamed = [];
    var minShare = rulesOf(resp).share;
    var nodes = (resp && Array.isArray(resp.nodes)) ? resp.nodes : [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n.resolved) unnamed.push(n);
      else if (n.dependency === true) deps.push(n);
      else if ((Number(n.sole_share) || 0) >= minShare) below.push(n);
      else carried.push(n);
    }
    return { dependencies: deps, belowRule: below, carried: carried, unnamed: unnamed };
  }

  // belowRuleReason: why a row in belowRule is not a dependency.
  function belowRuleReason(n, resp) {
    var r = rulesOf(resp);
    var why = [];
    if ((n.sole_packets || 0) < r.packets) why.push('only ' + count(n.sole_packets) + ' packet' + (n.sole_packets === 1 ? '' : 's'));
    if ((n.sender_areas || 0) < r.areas) why.push(count(n.sender_areas) + ' sender area' + (n.sender_areas === 1 ? '' : 's'));
    return why.join(', ');
  }

  function label(n) {
    if (n.resolved && n.name) return n.name;
    if (n.resolved) return n.prefix;
    return '?' + n.prefix;
  }

  // describe: every sentence the section shows, as plain strings.
  function describe(resp) {
    var words = textOf(resp);
    var t = (resp && resp.totals) || {};
    var rules = (resp && resp.rules) || {};
    var hours = (resp && resp.window && resp.window.hours) || 24;
    var maxHours = (resp && resp.window && resp.window.max_hours) || 168;
    var win = windowLabel(hours);
    var minPackets = rules.dependency_min_packets || 50;
    var packets = t.packets || 0;
    var g = groups(resp);
    var out = {
      summary: 'Last ' + win + ' · ' + count(packets) + ' packet' + (packets === 1 ? '' : 's') + words.packets,
      coverage: '',
      empty: '',
      dependencyNote: '',
      noDependency: '',
      notes: [],
    };
    if (packets === 0 && (t.direct_packets || 0) > 0) {
      out.empty = words.directOnly;
    } else if (packets < minPackets) {
      out.empty = 'Not enough flood traffic in ' + win + ' (' + count(packets) + ' packet' + (packets === 1 ? '' : 's') + ').'
        + (hours < 168 && maxHours > hours ? ' Try 7 d.' : '');
    }
    if (t.hops > 0) {
      out.coverage = 'We could name ' + pct((t.hops - (t.unresolved_hops || 0)) / t.hops) + ' of hops.';
      if (t.one_byte_packets > 0 && packets > 0) {
        out.coverage += ' ' + pct(t.one_byte_packets / packets) + ' of packets used 1-byte hashes and are shown as unknown.';
      }
    }
    if (g.dependencies.length) {
      var d = g.dependencies[0];
      out.dependencyNote = 'In the last ' + win + ', ' + pct(d.sole_share) + ' of packets ' + words.only + ' ' + label(d)
        + '. If it goes down, other routes may or may not take over.';
    } else if (t.withheld_dependency) {
      out.noDependency = 'No visible repeater met the dependency rule; at least one withheld repeater did.';
    } else {
      var r = rulesOf(resp);
      out.noDependency = 'No repeater met the dependency rule: ' + words.way + ' ' + pct(r.share) + ' or more of the packets, at least '
        + count(r.packets) + ' of them, from ' + count(r.areas) + ' or more sender areas.';
    }
    if ((t.withheld_hops || 0) > 0) {
      var one = t.withheld_hops === 1;
      out.notes.push(count(t.withheld_hops) + ' hop' + (one ? '' : 's') + ' withheld.'
        + (t.withheld_dependency ? (one ? ' It met the dependency rule.' : ' At least one of them met the dependency rule.') : ''));
    }
    if ((t.direct_packets || 0) > 0 && packets > 0) {
      out.notes.push(count(t.direct_packets) + ' direct packet' + (t.direct_packets === 1 ? '' : 's')
        + " don't show where they came from and are left out.");
    }
    if ((t.skipped_copies || 0) > 0) {
      out.notes.push(count(t.skipped_copies) + (t.skipped_copies === 1 ? ' copy' : ' copies')
        + ' on which this node could not be named (another route, or a hash it shares) are left out.');
    }
    var maxPackets = resp && resp.window && resp.window.max_packets;
    if (t.truncated) {
      // truncated is also set by the observation and row caps, so the
      // packet cap is named as a bound, not as the cut (review).
      out.notes.push(maxPackets ? 'Cut to the newest packets (at most ' + count(maxPackets) + ') and the top rows to stay fast.'
        : 'Cut to the newest observations and the top rows to stay fast.');
    }
    if (words.coverage) out.notes.push(words.coverage);
    out.notes.push(words.survivor);
    return out;
  }

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function bar(doc, share) {
    var b = el(doc, 'span', 'obs-relays-bar');
    b.setAttribute('aria-hidden', 'true');
    var fill = el(doc, 'span', 'obs-relays-bar-fill');
    fill.style.width = Math.max(0, Math.min(100, Math.round((Number(share) || 0) * 100))) + '%';
    b.appendChild(fill);
    return b;
  }

  function nameCell(doc, n) {
    var name;
    if (n.resolved) {
      name = el(doc, 'a', 'obs-relays-name', label(n));
      name.href = '#/nodes/' + encodeURIComponent(n.key);
    } else {
      name = el(doc, 'span', 'obs-relays-name obs-relays-unknown', label(n));
      name.title = 'Named only when the hash fits exactly one repeater.';
    }
    return name;
  }

  function row(doc, n, dep, reason) {
    var li = el(doc, 'li', 'obs-relays-row' + (dep ? ' obs-relays-dep' : ''));
    li.setAttribute('data-testid', dep ? 'obs-relays-dep-row' : 'obs-relays-row');
    li.setAttribute('data-key', n.key);
    var top = el(doc, 'div', 'obs-relays-top');
    top.appendChild(nameCell(doc, n));
    // An unnamed token may be several repeaters: its sole share only says a
    // hop with that hash was on every copy.
    var val = el(doc, 'span', 'obs-relays-value',
      dep || reason ? pct(n.sole_share) : pct(n.share) + (n.resolved ? ' · alone ' : ' · on every copy ') + pct(n.sole_share));
    top.appendChild(val);
    li.appendChild(top);
    li.appendChild(bar(doc, dep || reason ? n.sole_share : n.share));
    var sub = [];
    if (n.kommune && n.kommune.name) sub.push(n.kommune.name);
    if (dep) sub.push(count(n.sender_areas) + ' sender area' + (n.sender_areas === 1 ? '' : 's') + ' behind it');
    if (!n.resolved) sub.push('unknown (shared prefix)');
    if (reason) sub.push('not a dependency: ' + reason);
    if (sub.length) li.appendChild(el(doc, 'div', 'obs-relays-sub', sub.join(' · ')));
    return li;
  }

  // rowList: a heading and the rows, the first VISIBLE_ROWS shown and the
  // rest behind "Show all", which hands focus to the first revealed row as
  // it removes itself.
  function rowList(doc, root, nodes, heading, testid) {
    if (!nodes.length) return;
    root.appendChild(el(doc, 'h5', 'obs-relays-group', heading));
    var list = el(doc, 'ul', 'obs-relays-list');
    list.setAttribute('data-testid', testid);
    nodes.forEach(function (n, i) {
      var li = row(doc, n, false);
      if (i >= VISIBLE_ROWS) li.hidden = true;
      list.appendChild(li);
    });
    root.appendChild(list);
    if (nodes.length <= VISIBLE_ROWS) return;
    var more = el(doc, 'button', 'btn obs-relays-more', 'Show all ' + count(nodes.length));
    more.type = 'button';
    more.setAttribute('data-testid', 'obs-relays-more');
    more.addEventListener('click', function () {
      var items = list.children;
      for (var i = 0; i < items.length; i++) items[i].hidden = false;
      var first = items[VISIBLE_ROWS];
      first.tabIndex = -1;
      first.focus();
      more.remove();
    });
    root.appendChild(more);
  }

  // windowGroup: the 24 h / 7 d buttons. chosen is the window the reader
  // asked for (pressed even when the server clamped it); a window that
  // reaches no further back than the shorter one is disabled.
  // onWindow(hours) is called for a new choice.
  function windowGroup(doc, chosen, maxHours, onWindow) {
    var win = el(doc, 'div', 'obs-relays-window');
    win.setAttribute('role', 'group');
    win.setAttribute('aria-label', 'Time window');
    var buttons = [];
    WINDOWS.forEach(function (w, i) {
      var b = el(doc, 'button', 'btn obs-relays-win', w.label);
      b.type = 'button';
      b.setAttribute('data-hours', String(w.hours));
      b.setAttribute('aria-pressed', w.hours === chosen ? 'true' : 'false');
      if (i > 0 && maxHours <= WINDOWS[i - 1].hours) {
        b.disabled = true;
        b.title = 'This server keeps no more than ' + windowLabel(maxHours) + '.';
      }
      // The latest choice counts, also while an earlier one is loading.
      b.addEventListener('click', function () {
        if (w.hours === chosen) return;
        chosen = w.hours;
        buttons.forEach(function (o) { o.setAttribute('aria-pressed', o === b ? 'true' : 'false'); });
        if (typeof onWindow === 'function') onWindow(w.hours);
      });
      buttons.push(b);
      win.appendChild(b);
    });
    return win;
  }

  // chosenWindow: the asked window (opts.hours), else the one the answer
  // covers (a clamped 7 d still counts as 7 d).
  function chosenWindow(opts, hours) {
    if (opts.hours === 24 || opts.hours === 168) return opts.hours;
    return hours > 24 ? 168 : 24;
  }

  // errorText: a failed request in words. The API's own message holds the
  // whole path, which helps no reader and widens a phone page.
  function errorText(e) {
    var status = e && e.status;
    if (status === 429 || status === 503) return 'the server is busy (' + status + '). Try again in a moment.';
    if (status) return 'the server answered with an error (' + status + ').';
    return 'no usable answer from the server. Check the connection.';
  }

  // errorSection: a failed request. The note, a Retry button
  // (opts.onRetry) and the window buttons, so the reader is never stranded.
  // Retry says so while it waits (a 503 is retried for several seconds) and
  // stays focusable; the redraw after the answer replaces it.
  function errorSection(message, opts, doc) {
    doc = doc || document;
    opts = opts || {};
    var root = el(doc, 'div', 'obs-relays');
    root.setAttribute('data-testid', 'obs-relays-error');
    root.appendChild(el(doc, 'div', 'text-muted obs-dn-note', 'Relays unavailable: ' + message));
    var retry = el(doc, 'button', 'btn obs-relays-retry', 'Retry');
    retry.type = 'button';
    retry.setAttribute('data-testid', 'obs-relays-retry');
    retry.addEventListener('click', function () {
      if (retry.getAttribute('aria-disabled') === 'true') return;
      retry.setAttribute('aria-disabled', 'true');
      retry.textContent = 'Retrying…';
      if (typeof opts.onRetry === 'function') opts.onRetry();
    });
    root.appendChild(retry);
    root.appendChild(windowGroup(doc, chosenWindow(opts, 24), opts.maxHours || 168, opts.onWindow));
    return root;
  }

  // section: the body under the heading. opts.hours is the asked window;
  // opts.onWindow(hours) is called by the window buttons; opts.graphOpen
  // opens the graph, opts.onGraph(open) is called by its button.
  function section(resp, opts, doc) {
    doc = doc || document;
    opts = opts || {};
    var text = describe(resp);
    var hours = (resp && resp.window && resp.window.hours) || 24;
    var root = el(doc, 'div', 'obs-relays');
    root.setAttribute('data-testid', 'obs-relays');
    root.setAttribute('data-hours', String(hours));
    root.appendChild(el(doc, 'div', 'obs-relays-summary', text.summary));
    if (text.coverage && !text.empty) root.appendChild(el(doc, 'div', 'obs-relays-coverage text-muted', text.coverage));

    if (text.empty) {
      var empty = el(doc, 'div', 'obs-relays-empty text-muted', text.empty);
      empty.setAttribute('data-testid', 'obs-relays-empty');
      root.appendChild(empty);
    } else {
      var g = groups(resp);
      var words = textOf(resp, opts.kind);
      var depHead = el(doc, 'h5', 'obs-relays-group', words.depHeading);
      root.appendChild(depHead);
      if (g.dependencies.length) {
        var dl = el(doc, 'ul', 'obs-relays-list');
        g.dependencies.forEach(function (n) { dl.appendChild(row(doc, n, true)); });
        root.appendChild(dl);
        root.appendChild(el(doc, 'p', 'obs-relays-note', text.dependencyNote));
      } else {
        root.appendChild(el(doc, 'p', 'obs-relays-note text-muted', text.noDependency));
      }
      if (g.belowRule.length) {
        root.appendChild(el(doc, 'h5', 'obs-relays-group', words.belowHeading));
        var bl = el(doc, 'ul', 'obs-relays-list');
        bl.setAttribute('data-testid', 'obs-relays-below');
        g.belowRule.forEach(function (n) {
          var li = row(doc, n, false, belowRuleReason(n, resp));
          li.setAttribute('data-testid', 'obs-relays-below-row');
          bl.appendChild(li);
        });
        root.appendChild(bl);
      }
      rowList(doc, root, g.carried, 'Carried (had alternatives)', 'obs-relays-carried');
      rowList(doc, root, g.unnamed, 'Unnamed hops (one hash can be several repeaters)', 'obs-relays-unnamed');
      var RG = typeof window !== 'undefined' ? window.RelayGraph : null;
      var graph = RG && RG.panel(resp, { open: !!opts.graphOpen, onToggle: opts.onGraph }, doc);
      if (graph) root.appendChild(graph);
    }

    var notes = el(doc, 'ul', 'obs-relays-notes text-muted');
    text.notes.forEach(function (line) { notes.appendChild(el(doc, 'li', null, line)); });
    root.appendChild(notes);

    var maxHours = (resp && resp.window && resp.window.max_hours) || 168;
    root.appendChild(windowGroup(doc, chosenWindow(opts, hours), maxHours, opts.onWindow));
    return root;
  }

  var api = {
    TITLE: TITLE,
    VISIBLE_ROWS: VISIBLE_ROWS,
    windowFromHash: windowFromHash,
    windowHash: windowHash,
    graphFromHash: graphFromHash,
    graphHash: graphHash,
    windowLabel: windowLabel,
    pct: pct,
    count: count,
    label: label,
    groups: groups,
    belowRuleReason: belowRuleReason,
    describe: describe,
    section: section,
    errorText: errorText,
    errorSection: errorSection,
  };
  if (typeof window !== 'undefined') window.ObserverRelays = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
