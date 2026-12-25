/* relay-graph.js — the relays answer drawn as a layered graph (#951 M3).
 *
 * Under the list of "Repeaters your traffic depends on" (observer page) and
 * "Where this node's traffic goes" (node page): a "Show as a graph" button.
 * Nothing is drawn until it is pressed; the drawing is then built once and
 * only hidden and shown again, so a long session pays for it once, and
 * never while it is closed. No timer, no animation.
 *
 * Layout: LayeredLayout.layout (layered-layout.js): one column per hop
 * distance, the observer (or node) on the right, the same picture for the
 * same data. Line width grows with the times a link was seen; an unnamed
 * hash is a dashed box; a dependency has a thick outline; a named repeater
 * is a link to its node page. The drawing scrolls inside its own box, so it
 * never widens the page; the box starts at its right end, the anchor's
 * (style.css: an rtl box around an ltr drawing, so a deep-linked open needs
 * no script). Every link is also listed as text below it, and
 * every repeater is in the list above, so nothing depends on seeing the
 * drawing. Hidden repeaters are not in the answer (the server drops them and
 * their links, relayVisible); the drawing says how many were withheld.
 *
 * Built with createElement / createElementNS, textContent and non-markup
 * attributes only: node names are text, never markup.
 *
 * Pure helpers: graphOf(resp), note(resp, layout), linkText(edge, resp);
 * names and numbers are worded by ObserverRelays (label, pct, count), as
 * in the list.
 * DOM: drawing(resp, opts, doc), panel(resp, opts, doc). window.RelayGraph
 * in the browser, module.exports in Node.
 */
(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var BUTTON_OPEN = 'Show as a graph';
  var BUTTON_CLOSE = 'Hide the graph';
  var LABEL_CHARS = 17; // characters of a name in a box; the full name is its title
  var seq = 0;          // ids of panels and arrow markers on the page

  // The layout and the list's wording helpers (label, pct, count), read at
  // draw time so the script order is free.
  function mod(name, file) {
    if (typeof window !== 'undefined' && window[name]) return window[name];
    if (typeof require === 'function') return require(file);
    return null;
  }
  function layoutModule() { return mod('LayeredLayout', './layered-layout.js'); }
  function words() { return mod('ObserverRelays', './observer-relays.js'); }
  function count(n) { return words().count(n); }
  function pct(x) { return words().pct(x); }
  function label(n) { return n ? words().label(n) : ''; }

  function kindOf(resp) { return resp && resp.anchor && resp.anchor.kind === 'node' ? 'node' : 'observer'; }
  function anchorId(resp) { return resp && resp.anchor && resp.anchor.id != null ? String(resp.anchor.id) : ''; }

  // graphOf: what the layout needs from the answer.
  function graphOf(resp) {
    return {
      anchor: anchorId(resp),
      nodes: resp && Array.isArray(resp.nodes) ? resp.nodes : [],
      edges: resp && Array.isArray(resp.edges) ? resp.edges : [],
    };
  }

  function nodeMap(resp) {
    var m = {};
    (resp && Array.isArray(resp.nodes) ? resp.nodes : []).forEach(function (n) { m[n.key] = n; });
    return m;
  }

  function endText(k, resp, nodes) {
    if (k === anchorId(resp)) return 'this ' + kindOf(resp);
    return label(nodes[k]) || String(k);
  }

  // linkText: "A → B · seen N times".
  function linkText(edge, resp, nodes) {
    nodes = nodes || nodeMap(resp);
    var c = Number(edge.count) || 0;
    return endText(edge.from, resp, nodes) + ' → ' + endText(edge.to, resp, nodes) + ' · seen ' + count(c) + ' time' + (c === 1 ? '' : 's');
  }

  function nOf(n, one) { return count(n) + ' ' + one + (n === 1 ? '' : 's'); }

  // note: one line, or '' when the drawing holds everything. It says apart
  // why repeaters are missing (PR review F3, F4): no link seen often enough
  // to be in the answer, the drawing's own limit, or the server's.
  function note(resp, res) {
    var parts = [];
    var t = (resp && resp.totals) || {};
    var left = res && res.left;
    if (left && (left.nodes > 0 || left.edges > 0)) {
      parts.push('Drawn: ' + count(res.total.nodes - left.nodes) + ' of ' + count(res.total.nodes) + ' repeaters and '
        + count(res.total.edges - left.edges) + ' of ' + count(res.total.edges) + ' links.');
      var unlinked = left.unlinked || 0;
      if (unlinked > 0) {
        var min = resp && resp.rules && resp.rules.min_edge_count;
        parts.push(nOf(unlinked, 'repeater') + (unlinked === 1 ? ' has' : ' have')
          + (min > 0 ? ' no link seen ' + count(min) + ' or more times.' : ' no link in the answer.'));
      }
      var capNodes = left.nodes - unlinked, capEdges = left.edges;
      if (capNodes > 0 || capEdges > 0) {
        var what = [];
        if (capNodes > 0) what.push(nOf(capNodes, 'repeater'));
        if (capEdges > 0) what.push(nOf(capEdges, 'link'));
        var many = what.length > 1 || (capNodes || capEdges) > 1;
        parts.push(what.join(' and ') + (many ? ' are' : ' is') + " left out by the drawing's limit of "
          + nOf(res.limits.nodes, 'repeater') + ' and ' + nOf(res.limits.edges, 'link') + '.');
      }
      parts.push('Every repeater is in the list above.');
    }
    // The server caps its answer too (observations, repeaters, links), so
    // "of N" is then not the full total.
    if (t.truncated) parts.push('The server cut its answer to stay fast, so more repeaters and links may exist than it sent.');
    var w = t.withheld_hops || 0;
    if (w > 0) parts.push(count(w) + ' withheld hop' + (w === 1 ? ' is' : 's are') + ' not drawn.');
    return parts.join(' ');
  }

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function svg(doc, tag, attrs, text) {
    var e = doc.createElementNS(SVG_NS, tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, String(attrs[k])); });
    if (text != null) e.textContent = text;
    return e;
  }

  // chars: a name as the characters a reader sees (grapheme clusters, so a
  // flag or an emoji with a modifier stays whole), or as code points where
  // Intl.Segmenter is missing. Never UTF-16 units: half a surrogate pair is
  // drawn as a replacement glyph (PR review F2).
  var segmenter = null;
  function chars(s) {
    if (segmenter === null) {
      segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : false;
    }
    if (!segmenter) return Array.from(s);
    return Array.from(segmenter.segment(s), function (x) { return x.segment; });
  }

  // short: a name cut to LABEL_CHARS characters for its box. A name of at
  // most LABEL_CHARS UTF-16 units has no more characters than that.
  function short(s) {
    if (s.length <= LABEL_CHARS) return s;
    var c = chars(s);
    return c.length > LABEL_CHARS ? c.slice(0, LABEL_CHARS - 1).join('') + '…' : s;
  }

  function nodeTitle(n) {
    var hop = n.layer ? ' · hop ' + n.layer : '';
    if (!n.resolved) return label(n) + ' · unknown (shared prefix) · on ' + pct(n.share) + ' of packets' + hop;
    return label(n) + ' · ' + pct(n.share) + ' of packets, alone ' + pct(n.sole_share) + (n.dependency ? ' · dependency' : '') + hop;
  }

  // drawNode: the box of one placed node.
  function drawNode(doc, p, resp, nodes, box) {
    var anchor = p.anchor;
    var n = anchor ? null : nodes[p.key];
    var cls = 'obs-relays-graph-node';
    var name, title;
    if (anchor) {
      cls += ' obs-relays-graph-anchor';
      name = (resp.anchor && resp.anchor.name) || ('This ' + kindOf(resp));
      title = name + ' (this ' + kindOf(resp) + ')';
    } else {
      if (!n.resolved) cls += ' obs-relays-graph-unknown';
      if (n.dependency) cls += ' obs-relays-graph-dep';
      name = label(n);
      title = nodeTitle(n);
    }
    var g;
    if (n && n.resolved) {
      g = svg(doc, 'a', { class: cls });
      g.setAttribute('href', '#/nodes/' + encodeURIComponent(n.key));
    } else {
      g = svg(doc, 'g', { class: cls });
    }
    g.setAttribute('data-testid', 'obs-relays-graph-node');
    g.setAttribute('data-key', p.key);
    g.appendChild(svg(doc, 'title', null, title));
    g.appendChild(svg(doc, 'rect', { x: p.x, y: p.y, width: box.width, height: box.height, rx: 4 }));
    g.appendChild(svg(doc, 'text', { x: p.x + 8, y: p.y + box.height / 2 + 4 }, short(name)));
    return g;
  }

  // drawing(resp, opts, doc): the note, the scroll box with the SVG, a
  // legend and the links as text. opts: the layout's (maxNodes, maxEdges).
  function drawing(resp, opts, doc) {
    doc = doc || document;
    var L = layoutModule();
    var res = L.layout(graphOf(resp), opts || {});
    var nodes = nodeMap(resp);
    var kind = kindOf(resp);
    var root = el(doc, 'div', 'obs-relays-graph-drawing');

    var line = note(resp, res);
    if (line) {
      var n = el(doc, 'p', 'obs-relays-graph-note text-muted', line);
      n.setAttribute('data-testid', 'obs-relays-graph-note');
      root.appendChild(n);
    }

    var drawnNodes = res.nodes.length - 1;
    var box = el(doc, 'div', 'obs-relays-graph-box');
    box.setAttribute('data-testid', 'obs-relays-graph-box');
    box.setAttribute('tabindex', '0');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Relay graph: ' + count(drawnNodes) + ' repeater' + (drawnNodes === 1 ? '' : 's') + ', '
      + count(res.edges.length) + ' link' + (res.edges.length === 1 ? '' : 's') + '. The links are listed as text below.');

    var s = svg(doc, 'svg', { class: 'obs-relays-graph-svg', width: res.width, height: res.height, viewBox: '0 0 ' + res.width + ' ' + res.height });
    var defs = svg(doc, 'defs');
    // One arrow head per line kind, in the line's own colour (PR review F5;
    // context-stroke is not in every browser yet). A fixed size: the
    // default (strokeWidth units) would grow the head with the line.
    var id = 'obsRelaysArrow' + (++seq);
    var markers = { named: id, unknown: id + 'u' };
    [['named', 'obs-relays-graph-arrow'], ['unknown', 'obs-relays-graph-arrow obs-relays-graph-arrow-unknown']].forEach(function (k) {
      var m = svg(doc, 'marker', { id: markers[k[0]], viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 9, markerHeight: 9, markerUnits: 'userSpaceOnUse', orient: 'auto' });
      m.appendChild(svg(doc, 'path', { d: 'M0,0 L8,4 L0,8 z', class: k[1] }));
      defs.appendChild(m);
    });
    s.appendChild(defs);

    res.columns.forEach(function (c) {
      s.appendChild(svg(doc, 'text', { class: 'obs-relays-graph-col', x: c.x, y: 14 }, c.layer === 0 ? kind : 'hop ' + c.layer));
    });
    var edgesG = svg(doc, 'g', { class: 'obs-relays-graph-edges' });
    res.edges.forEach(function (e) {
      var unknown = (nodes[e.from] && !nodes[e.from].resolved) || (nodes[e.to] && !nodes[e.to].resolved);
      var p = svg(doc, 'path', { class: 'obs-relays-graph-edge' + (unknown ? ' obs-relays-graph-edge-unknown' : ''), d: e.d, 'stroke-width': e.width,
        'marker-end': 'url(#' + (unknown ? markers.unknown : markers.named) + ')' });
      p.setAttribute('data-testid', 'obs-relays-graph-edge');
      p.appendChild(svg(doc, 'title', null, linkText(e, resp, nodes)));
      edgesG.appendChild(p);
    });
    s.appendChild(edgesG);
    var nodesG = svg(doc, 'g', { class: 'obs-relays-graph-nodes' });
    res.nodes.forEach(function (p) { nodesG.appendChild(drawNode(doc, p, resp, nodes, res.box)); });
    s.appendChild(nodesG);
    box.appendChild(s);
    root.appendChild(box);

    root.appendChild(el(doc, 'p', 'obs-relays-graph-legend text-muted',
      'Thicker line: seen more often. Dashed: unnamed hash. Thick outline: a dependency. Arrows point the way the packets went.'));
    root.appendChild(el(doc, 'h5', 'obs-relays-group', 'Links in the drawing'));
    var list = el(doc, 'ul', 'obs-relays-graph-links');
    list.setAttribute('data-testid', 'obs-relays-graph-links');
    res.edges.forEach(function (e) { list.appendChild(el(doc, 'li', null, linkText(e, resp, nodes))); });
    root.appendChild(list);
    return root;
  }

  // panel(resp, opts, doc): the button and the (lazily drawn) body; null
  // when the answer has no link to draw. opts.open draws at once;
  // opts.onToggle(open) is called on each press.
  function panel(resp, opts, doc) {
    doc = doc || document;
    opts = opts || {};
    if (!resp || !Array.isArray(resp.edges) || !resp.edges.length) return null;
    var id = 'obsRelaysGraph' + (++seq);
    var root = el(doc, 'div', 'obs-relays-graph');
    var btn = el(doc, 'button', 'btn obs-relays-graph-toggle', BUTTON_OPEN);
    btn.type = 'button';
    btn.setAttribute('data-testid', 'obs-relays-graph-toggle');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', id);
    var body = el(doc, 'div', 'obs-relays-graph-body');
    body.id = id;
    body.setAttribute('data-testid', 'obs-relays-graph-body');
    body.hidden = true;
    root.appendChild(btn);
    root.appendChild(body);
    var drawn = false;
    function set(open) {
      if (open && !drawn) {
        body.appendChild(drawing(resp, opts.layout, doc));
        drawn = true;
      }
      body.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.textContent = open ? BUTTON_CLOSE : BUTTON_OPEN;
    }
    btn.addEventListener('click', function () {
      var open = btn.getAttribute('aria-expanded') !== 'true';
      set(open);
      if (typeof opts.onToggle === 'function') opts.onToggle(open);
    });
    if (opts.open) set(true);
    return root;
  }

  var api = {
    BUTTON_OPEN: BUTTON_OPEN,
    BUTTON_CLOSE: BUTTON_CLOSE,
    graphOf: graphOf,
    note: note,
    linkText: linkText,
    drawing: drawing,
    panel: panel,
  };
  if (typeof window !== 'undefined') window.RelayGraph = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
