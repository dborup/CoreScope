/* === CoreScope — my-mesh-list.js (#1303 M3) ===
 *
 * The My Mesh List view (desktop, > 768 px): one table row per node with
 * its status, name, role, the 24 h and 7 d packet sparklines, the 7 d SNR
 * trend, last heard and the observer score. Drawn from the same render
 * model as the Overview (MyMeshOverview.buildModel), so it asks nothing.
 *
 *   - Sorting by attention (default), name, last heard or score, through
 *     MyMeshViewState.sorted: ties by name, then key.
 *   - Rows are keyed by data-key and reused while their inputs are equal;
 *     a sort only moves rows. Nothing rebuilds the table body.
 *   - A row expands in place to the node's full card. The card comes from
 *     the Overview's own keyed cards (cardFor), so its score and "Placed
 *     from" rows fill the same way and the element is not duplicated.
 *   - The status cell's attention marker names the reasons (owner decision
 *     2026-12-16): its title and label list the items' "title: detail",
 *     and a click or tap opens the same words below it, in place (no
 *     navigation, no row toggle). Escape, a second tap or a tap on the
 *     words closes it.
 *   - Built with createElement / createElementNS + textContent only.
 *   - #1303 M6: the viewer's trend windows (MyMeshSettings.hiddenColumns)
 *     hide columns by a class on the table (home.css), so a change in the
 *     customizer rebuilds no row and asks nothing.
 *
 * Test: node test-issue-1303-list.js (order, row reuse) and
 * test-issue-1303-m3-list-e2e.js (the drawn table).
 */
'use strict';

(function (root) {
  var COLUMNS = [
    { id: 'status', label: 'Status', sort: 'attention', aria: 'other' },
    { id: 'name', label: 'Name', sort: 'name', aria: 'ascending' },
    { id: 'role', label: 'Role' },
    { id: 'h24', label: '24 h' },
    { id: 'd7', label: '7 days' },
    { id: 'snr', label: 'SNR, 7 days' },
    { id: 'heard', label: 'Last heard', sort: 'heard', aria: 'descending' },
    { id: 'score', label: 'Score', sort: 'score', aria: 'ascending' }
  ];
  var SEVERITY_LABEL = { high: 'high', medium: 'medium', low: 'low' };
  var SEVERITY_ICON = { high: 'ph-x-circle', medium: 'ph-warning', low: 'ph-info' };
  var DETAIL_ID = 'mm-row-detail';
  var NO_SUMMARY = Object.freeze({});

  /** order(entries, attention, sort, deps) -> a new array in row order. */
  function order(entries, att, sort, deps) {
    return deps.viewState.sorted(entries, deps.viewState.listSort(sort), deps.attention.worstByKey(att));
  }

  /**
   * matchKey(keys, wanted) -> the key as My nodes stores it, or ''. node=
   * is lower-case in the URL; an observer id may be stored upper-case.
   */
  function matchKey(keys, wanted) {
    var w = String(wanted || '').toLowerCase();
    if (!w) return '';
    for (var i = 0; i < keys.length; i++) if (String(keys[i]).toLowerCase() === w) return keys[i];
    return '';
  }

  /**
   * rowSig(entry, stableSummary, worst, reasons, observer, heardText) ->
   * equal when the row can be reused. stableSummary is
   * MyMeshOverview.parts.stableSig(summary node): the entry without the
   * window bounds the server rebuilds from its clock on every answer
   * (PR #1332 review F1); reasons are the marker's words (reasonsByKey);
   * heardText is the "Last heard" text the row shows.
   */
  function rowSig(e, s, worst, reasons, observer, heardText) {
    var ev = e.evidence;
    return JSON.stringify([e.name, e.role, e.found, e.status, e.statusAt, e.quiet, e.score, e.owned, e.tier,
      ev ? [ev.cls, ev.glyph, ev.text] : null, worst || '', reasons || [], s || null, !!observer, heardText || '']);
  }

  /**
   * markerText(reasons, worst) -> { title, label } of a row's attention
   * marker, or null with no reason. title is the reasons alone ("Clock
   * skewed: clock off by hours or days · Observer score low: …"); label
   * adds how many and how bad, for a screen reader.
   */
  function markerText(reasons, worst) {
    if (!Array.isArray(reasons) || !reasons.length) return null;
    var title = reasons.join(' · ');
    var n = reasons.length;
    return {
      title: title,
      label: (n === 1 ? '1 item needs' : n + ' items need') + ' attention, worst ' + (SEVERITY_LABEL[worst] || worst) + ': ' + title
    };
  }

  function create(opts) {
    var doc = opts.doc || root.document;
    var host = opts.host, deps = opts.deps, on = opts.on || {};
    var P = deps.parts, T = deps.trends;
    var el = P.el, icon = P.icon;
    var rows = new Map(); // key -> { tr, sig }
    // PR #1336 re-review finding 3: stableSig is a JSON.stringify of the
    // whole summary entry. A sort or a re-render with the same answer gets
    // the same entry objects, so it is computed once per entry: a new answer
    // is new objects, and a WeakMap lets the old ones go.
    var stableOf = new WeakMap();
    function stableSigOf(s) {
      var v = stableOf.get(s);
      if (v === undefined) { v = P.stableSig(s); stableOf.set(s, v); }
      return v;
    }
    var sort = deps.viewState.listSort(opts.sort);
    var expanded = opts.node || '';
    var last = null;

    var table = el(doc, 'table', 'mm-list');
    table.setAttribute('data-testid', 'my-mesh-list');
    var hidden = [];
    /** setHidden(ids): the columns hidden by the viewer's trend windows. */
    function setHidden(ids) {
      hidden.forEach(function (id) { table.classList.remove('mm-hide-' + id); });
      hidden = (Array.isArray(ids) ? ids : []).filter(function (id) {
        return COLUMNS.some(function (c) { return c.id === id; });
      });
      hidden.forEach(function (id) { table.classList.add('mm-hide-' + id); });
    }
    setHidden(opts.hidden);
    var caption = el(doc, 'caption', 'sr-only', 'My nodes, one row each. Select a name to show its card.');
    table.appendChild(caption);
    var thead = doc.createElement('thead');
    var headRow = doc.createElement('tr');
    var heads = {};
    COLUMNS.forEach(function (c) {
      var th = el(doc, 'th', 'mm-col-' + c.id);
      th.scope = 'col';
      if (c.sort) {
        var b = el(doc, 'button', 'mm-sort', c.label);
        b.type = 'button';
        b.setAttribute('data-sort', c.sort);
        b.appendChild(icon(doc, 'ph-caret-down', 'mm-sort-caret'));
        th.appendChild(b);
      } else th.textContent = c.label;
      heads[c.id] = th;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = doc.createElement('tbody');
    table.appendChild(tbody);
    var detail = el(doc, 'tr', 'mm-row-detail');
    detail.id = DETAIL_ID;
    var detailCell = el(doc, 'td');
    detailCell.colSpan = COLUMNS.length;
    detail.appendChild(detailCell);
    // #262: an unavailable observer list is said once, above the table.
    var notice = el(doc, 'div', 'my-nodes-observer-notice');
    notice.setAttribute('role', 'status');
    notice.appendChild(icon(doc, 'ph-warning'));
    notice.appendChild(doc.createTextNode(' ' + deps.observers.UNAVAILABLE_NOTICE));
    notice.hidden = true;
    host.replaceChildren(notice, table);

    thead.addEventListener('click', function (e) {
      var b = e.target.closest('button.mm-sort');
      if (!b) return;
      var s = b.getAttribute('data-sort');
      if (s === sort) return;
      sort = s;
      if (on.sort) on.sort(s);
      if (last) draw(last);
    });
    tbody.addEventListener('click', function (e) {
      if (e.target.closest('.mm-row-detail')) return; // the card handles its own taps
      // The attention marker opens its reasons in place: no row toggle.
      var mk = e.target.closest('button.mm-row-att');
      if (mk) { showReasons(mk, mk.getAttribute('aria-expanded') !== 'true'); return; }
      // A tap on the open reasons closes them (no row toggle either).
      var pop = e.target.closest('.mm-row-att-pop');
      if (pop) { if (pop.previousElementSibling) showReasons(pop.previousElementSibling, false); return; }
      var tr = e.target.closest('tr.mm-row');
      if (!tr) return;
      toggle(tr.getAttribute('data-key'));
    });

    // The marker whose reasons are open: at most one.
    var openMarker = null;
    // PR #1349 review F1: a tap or click anywhere outside the open marker
    // and its reasons closes them. One document listener, bound only while
    // reasons are open and removed when they close, so a closed List (or a
    // List that left the page) keeps nothing on the document.
    function onOutside(e) {
      var mk = openMarker;
      if (!mk || !mk.isConnected) { setOpenMarker(null); return; }
      var t = e.target;
      if (t && (mk.contains(t) || (mk.nextElementSibling && mk.nextElementSibling.contains(t)))) return;
      showReasons(mk, false);
    }
    function setOpenMarker(mk) {
      if (mk && !openMarker) doc.addEventListener('pointerdown', onOutside, true);
      else if (!mk && openMarker) doc.removeEventListener('pointerdown', onOutside, true);
      openMarker = mk;
    }
    function showReasons(mk, open) {
      if (open && openMarker && openMarker !== mk) showReasons(openMarker, false);
      var pop = mk.nextElementSibling;
      mk.setAttribute('aria-expanded', String(open));
      if (pop) pop.hidden = !open;
      if (open) setOpenMarker(mk); else if (openMarker === mk) setOpenMarker(null);
    }
    tbody.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !openMarker) return;
      var mk = openMarker;
      showReasons(mk, false);
      if (mk.isConnected) mk.focus({ preventScroll: true });
    });

    function toggle(key) {
      expanded = expanded === key ? '' : key;
      if (on.expand) on.expand(expanded);
      if (last) draw(last);
    }

    function sparkCell(td, g, draw) {
      if (g.available) td.appendChild(draw(g));
      else {
        var na = el(doc, 'span', 'mm-spark-na', '—');
        na.title = g.text;
        na.setAttribute('aria-label', g.text);
        td.appendChild(na);
      }
    }

    function buildRow(e, s, worst, reasons, observer) {
      var tr = el(doc, 'tr', 'mm-row');
      tr.setAttribute('data-key', e.key);
      var cells = {};
      COLUMNS.forEach(function (c) { cells[c.id] = el(doc, 'td', 'mm-col-' + c.id); tr.appendChild(cells[c.id]); });
      // Status: the card's own badge, plus the attention marker.
      var st = cells.status;
      if (e.found && e.evidence) st.appendChild(P.statusDot(doc, e.evidence));
      else {
        var u = el(doc, 'span', 'status-warn');
        u.setAttribute('aria-label', 'Not heard yet');
        u.title = 'Not heard yet';
        u.appendChild(icon(doc, 'ph-broadcast'));
        st.appendChild(u);
      }
      var mt = markerText(reasons, worst);
      if (mt) {
        var m = el(doc, 'button', 'mm-row-att mm-att-sev-' + worst);
        m.type = 'button';
        m.title = mt.title;
        m.setAttribute('aria-label', mt.label);
        m.setAttribute('aria-expanded', 'false');
        m.setAttribute('aria-controls', 'mm-att-pop-' + e.key);
        m.appendChild(icon(doc, SEVERITY_ICON[worst]));
        st.appendChild(m);
        var pop = el(doc, 'span', 'mm-row-att-pop', mt.title);
        pop.id = 'mm-att-pop-' + e.key;
        pop.hidden = true;
        st.appendChild(pop);
      }
      // Name: the row's toggle.
      var nb = el(doc, 'button', 'mm-row-name');
      nb.type = 'button';
      nb.setAttribute('aria-expanded', 'false');
      nb.appendChild(el(doc, 'span', 'mm-row-name-text', e.name));
      if (e.owned) nb.appendChild(P.ownerBadge(doc, e.tier));
      cells.name.appendChild(nb);
      cells.role.textContent = e.found ? (e.role || '?') : '—';
      if (e.found) {
        sparkCell(cells.h24, T.hours(s.activity24h, deps.activity.buckets), function (g) { return T.barsSvg(doc, g, { cls: 'mm-spark' }); });
        sparkCell(cells.d7, T.days(s.days7), function (g) { return T.barsSvg(doc, g, { cls: 'mm-spark' }); });
        sparkCell(cells.snr, T.snr(s.days7), function (g) { return T.lineSvg(doc, g, { cls: 'mm-spark mm-snr' }); });
      } else ['h24', 'd7', 'snr'].forEach(function (id) { sparkCell(cells[id], { available: false, text: 'Not heard yet' }); });
      if (e.statusAt) {
        cells.heard.textContent = deps.timeAgo(e.statusAt);
        var t = new Date(e.statusAt);
        if (Number.isFinite(t.getTime())) cells.heard.title = t.toLocaleString();
      } else cells.heard.textContent = '—';
      var noScore = e.score === null || e.score === undefined;
      cells.score.textContent = noScore ? '—' : String(Math.round(e.score));
      // The scores land after the first draw (one bulk request), or not at all.
      if (noScore) cells.score.title = observer ? 'No score yet' : 'Only an observer has a score';
      return tr;
    }

    function draw(model) {
      last = model;
      var att = model.attention;
      var worst = deps.attention.worstByKey(att), reasons = deps.attention.reasonsByKey(att);
      var sOf = new Map(), obsOf = new Map();
      model.cards.forEach(function (c) { sOf.set(c.key, c.model.s); obsOf.set(c.key, !!c.model.observer); });
      var ordered = order(model.entries, att, sort, deps);
      if (expanded) {
        var found = matchKey(model.cards.map(function (c) { return c.key; }), expanded);
        // A node= that is no longer in My nodes leaves the URL too.
        if (!found && on.expand) on.expand('');
        expanded = found;
      }
      notice.hidden = model.observersAvailable !== false;
      var focused = doc.activeElement;
      var keep = new Set(), want = [];
      ordered.forEach(function (e) {
        var s = sOf.get(e.key) || NO_SUMMARY;
        var obs = obsOf.get(e.key);
        var sig = rowSig(e, stableSigOf(s), worst[e.key], reasons[e.key], obs, e.statusAt ? deps.timeAgo(e.statusAt) : '');
        var have = rows.get(e.key);
        var tr = have && have.sig === sig ? have.tr : null;
        var refocus = false;
        if (!tr) {
          tr = buildRow(e, s, worst[e.key], reasons[e.key], obs);
          // A rebuilt row's reasons start closed.
          if (have && openMarker && have.tr.contains(openMarker)) setOpenMarker(null);
          refocus = !!(have && focused && have.tr.contains(focused));
          if (have && have.tr.isConnected) have.tr.replaceWith(tr);
          rows.set(e.key, { tr: tr, sig: sig });
        }
        keep.add(e.key);
        var open = e.key === expanded;
        tr.classList.toggle('is-expanded', open);
        var nb = tr.querySelector('.mm-row-name');
        if (nb.getAttribute('aria-expanded') !== String(open)) nb.setAttribute('aria-expanded', String(open));
        // aria-controls only while the detail row exists.
        if (open) nb.setAttribute('aria-controls', DETAIL_ID); else nb.removeAttribute('aria-controls');
        // A row rebuilt under the keyboard (its score landed) keeps focus.
        if (refocus) nb.focus({ preventScroll: true });
        want.push(tr);
        if (open) want.push(detail);
      });
      rows.forEach(function (v, k) {
        if (keep.has(k)) return;
        if (openMarker && v.tr.contains(openMarker)) setOpenMarker(null);
        if (v.tr.isConnected) v.tr.remove();
        rows.delete(k);
      });
      if (expanded) {
        var card = opts.cardFor(expanded);
        if (card && detailCell.firstChild !== card) detailCell.replaceChildren(card);
      } else {
        detailCell.replaceChildren();
        if (detail.isConnected) detail.remove();
      }
      // Keyed placement: move a row only when it is not already in place.
      var prev = null;
      want.forEach(function (tr) {
        var at = prev ? prev.nextSibling : tbody.firstChild;
        if (at !== tr) tbody.insertBefore(tr, at);
        prev = tr;
      });
      COLUMNS.forEach(function (c) {
        if (!c.sort) return;
        var th = heads[c.id];
        if (c.sort === sort) th.setAttribute('aria-sort', c.aria);
        else th.removeAttribute('aria-sort');
        th.classList.toggle('is-sorted', c.sort === sort);
      });
      if (expanded && opts.afterCard) opts.afterCard(detailCell);
    }

    return {
      render: draw,
      setSelection: function (newSort, key) { sort = deps.viewState.listSort(newSort); expanded = key; },
      setHidden: setHidden,
      rowCount: function () { return rows.size; },
      row: function (key) { var r = rows.get(key); return r ? r.tr : null; },
      sort: function () { return sort; },
      expanded: function () { return expanded; }
    };
  }

  root.MyMeshList = { COLUMNS: COLUMNS, order: order, rowSig: rowSig, markerText: markerText, matchKey: matchKey, create: create };
})(typeof window !== 'undefined' ? window : this);
