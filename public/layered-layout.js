/* layered-layout.js — the layout of the relay graph (#951 M3).
 *
 * A pure function: nodes and edges in, positions out. No DOM, no library,
 * no randomness, so the same data gives the same picture every time,
 * whatever order it arrives in (the Neighbor Graph's force layout does
 * not).
 *
 * One column per hop distance (node.layer, the server's median hop
 * distance from the anchor). The anchor (the observer, or the node in node
 * mode) is column 0, on the right; farther hops go left. A hop distance no
 * drawn node has takes no column. Within a column the order starts by key
 * and is then improved by barycenter sweeps (each node moves towards the
 * count-weighted mean position of its neighbours on one side), keeping the
 * order with the fewest crossings.
 *
 * Bounded: the heaviest edges are drawn first, up to maxEdges, and only as
 * long as their new ends fit in maxNodes; a node on no drawn edge is left
 * out. What was left out is counted, and the nodes on no edge at all apart
 * from those the limits left out, so the caller can say why.
 *
 * Cost: O(E log E) to sort, then per sweep O(N log N + E); crossings are
 * counted per pair of edges between the same two columns, O(E^2) at the
 * edge cap (120 edges: 7,140 pairs).
 *
 * MAX_NODES and MAX_EDGES could go into the customizer later (AGENTS.md
 * rule 8). window.LayeredLayout in the browser, module.exports in Node.
 */
(function () {
  'use strict';

  var MAX_NODES = 60;      // repeaters drawn, the anchor not counted
  var MAX_EDGES = 120;     // links drawn
  var SWEEPS = 4;          // barycenter passes
  var MAX_EDGE_WIDTH = 6;  // px, the heaviest link
  var DEFAULTS = { colWidth: 170, boxWidth: 130, boxHeight: 28, rowHeight: 40, pad: 12, header: 22 };

  function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  function layerOf(n) {
    var v = Math.floor(Number(n && n.layer));
    return isFinite(v) && v >= 1 ? v : 1;
  }

  function r1(v) { return Math.round(v * 10) / 10; }

  // crossings: pairs of edges between the same two columns whose ends swap
  // order. pos maps a key to { col, row }; an edge with an end not in pos,
  // or inside one column, is not counted.
  function crossings(edges, pos) {
    var groups = {};
    for (var i = 0; i < edges.length; i++) {
      var a = pos[edges[i].from], b = pos[edges[i].to];
      if (!a || !b || a.col === b.col) continue;
      if (a.col > b.col) { var t = a; a = b; b = t; }
      var g = a.col + ',' + b.col;
      (groups[g] = groups[g] || []).push([a.row, b.row]);
    }
    var total = 0;
    Object.keys(groups).forEach(function (g) {
      var list = groups[g];
      for (var x = 0; x < list.length; x++) {
        for (var y = x + 1; y < list.length; y++) {
          if ((list[x][0] - list[y][0]) * (list[x][1] - list[y][1]) < 0) total++;
        }
      }
    });
    return total;
  }

  // select: the edges drawn, heaviest first, and the nodes they touch.
  function select(nodes, edges, anchor, maxNodes, maxEdges) {
    var known = {};
    nodes.forEach(function (n) { if (n && n.key != null && n.key !== anchor) known[n.key] = n; });
    var list = [], linked = {};
    edges.forEach(function (e) {
      if (!e || e.from === e.to) return;
      var okFrom = e.from === anchor || known[e.from], okTo = e.to === anchor || known[e.to];
      if (okFrom && okTo) {
        list.push({ from: e.from, to: e.to, count: Number(e.count) || 0 });
        linked[e.from] = true;
        linked[e.to] = true;
      }
    });
    var unlinked = 0;
    Object.keys(known).forEach(function (k) { if (!linked[k]) unlinked++; });
    list.sort(function (x, y) { return (y.count - x.count) || cmpStr(x.from, y.from) || cmpStr(x.to, y.to); });
    var drawn = [], used = {}, usedCount = 0;
    for (var i = 0; i < list.length && drawn.length < maxEdges; i++) {
      var e = list[i], need = 0;
      if (e.from !== anchor && !used[e.from]) need++;
      if (e.to !== anchor && !used[e.to] && e.to !== e.from) need++;
      if (usedCount + need > maxNodes) continue;
      [e.from, e.to].forEach(function (k) {
        if (k !== anchor && !used[k]) { used[k] = true; usedCount++; }
      });
      drawn.push(e);
    }
    return { edges: drawn, used: used, known: known, totalEdges: list.length, totalNodes: Object.keys(known).length, unlinked: unlinked };
  }

  // layout(graph, opts): graph is { anchor, nodes: [{ key, layer }],
  // edges: [{ from, to, count }] }. opts: maxNodes, maxEdges, and the sizes
  // in DEFAULTS. Returns { width, height, box, columns: [{ layer, x }],
  // nodes: [{ key, layer, col, row, x, y, anchor }], edges: [{ from, to,
  // count, width, d }], crossings, total: { nodes, edges }, left: { nodes,
  // edges, unlinked }, limits: { nodes, edges } }. d is an SVG path from the
  // from-box to the to-box. left.unlinked counts the nodes on no edge of the
  // input at all; the rest of left.nodes and all of left.edges were left out
  // by the limits.
  function layout(graph, opts) {
    graph = graph || {};
    opts = opts || {};
    var size = {};
    Object.keys(DEFAULTS).forEach(function (k) { size[k] = opts[k] != null ? opts[k] : DEFAULTS[k]; });
    var maxNodes = opts.maxNodes != null ? opts.maxNodes : MAX_NODES;
    var maxEdges = opts.maxEdges != null ? opts.maxEdges : MAX_EDGES;
    var anchor = graph.anchor != null ? String(graph.anchor) : '';
    var sel = select(Array.isArray(graph.nodes) ? graph.nodes : [], Array.isArray(graph.edges) ? graph.edges : [],
      anchor, maxNodes, maxEdges);

    // Columns: the anchor, then each hop distance a drawn node has.
    var keys = Object.keys(sel.used).sort(cmpStr);
    var layers = {};
    keys.forEach(function (k) { layers[layerOf(sel.known[k])] = true; });
    var layerList = Object.keys(layers).map(Number).sort(function (a, b) { return a - b; });
    var colOfLayer = {};
    layerList.forEach(function (l, i) { colOfLayer[l] = i + 1; });
    var cols = [[anchor]];
    layerList.forEach(function () { cols.push([]); });
    var pos = {};
    pos[anchor] = { col: 0, row: 0 };
    keys.forEach(function (k) {
      var c = colOfLayer[layerOf(sel.known[k])];
      pos[k] = { col: c, row: cols[c].length };
      cols[c].push(k);
    });

    // Neighbours, in the drawn edges' (sorted) order.
    var adj = {};
    sel.edges.forEach(function (e) {
      (adj[e.from] = adj[e.from] || []).push({ k: e.to, w: e.count });
      (adj[e.to] = adj[e.to] || []).push({ k: e.from, w: e.count });
    });
    function norm(k) { var p = pos[k]; return (p.row + 0.5) / cols[p.col].length; }
    function snapshot() { return cols.map(function (c) { return c.slice(); }); }
    function apply(order) {
      cols = order;
      cols.forEach(function (c, ci) { c.forEach(function (k, ri) { pos[k] = { col: ci, row: ri }; }); });
    }

    var best = snapshot(), bestX = crossings(sel.edges, pos);
    for (var s = 0; s < SWEEPS && bestX > 0; s++) {
      var outward = s % 2 === 0; // compare with the columns nearer the anchor, else farther
      var order = [];
      for (var ci = 1; ci < cols.length; ci++) order.push(outward ? ci : cols.length - ci);
      order.forEach(function (c) {
        var bary = {};
        cols[c].forEach(function (k) {
          var sum = 0, wsum = 0;
          (adj[k] || []).forEach(function (nb) {
            var pc = pos[nb.k].col;
            if (outward ? pc < c : pc > c) { sum += nb.w * norm(nb.k); wsum += nb.w; }
          });
          bary[k] = wsum > 0 ? sum / wsum : norm(k);
        });
        var next = cols[c].slice().sort(function (a, b) {
          return (bary[a] - bary[b]) || (pos[a].row - pos[b].row) || cmpStr(a, b);
        });
        cols[c] = next;
        next.forEach(function (k, ri) { pos[k] = { col: c, row: ri }; });
      });
      var x = crossings(sel.edges, pos);
      if (x < bestX) { best = snapshot(); bestX = x; }
    }
    apply(best);

    // Coordinates: column 0 on the right, each column centred.
    var maxRows = 1;
    cols.forEach(function (c) { if (c.length > maxRows) maxRows = c.length; });
    var width = size.pad * 2 + (cols.length - 1) * size.colWidth + size.boxWidth;
    var height = size.pad * 2 + size.header + (maxRows - 1) * size.rowHeight + size.boxHeight;
    function colX(c) { return size.pad + (cols.length - 1 - c) * size.colWidth; }
    var outNodes = [], at = {};
    cols.forEach(function (c, ci) {
      var offset = (maxRows - c.length) / 2;
      c.forEach(function (k, ri) {
        var node = {
          key: k, layer: ci === 0 ? 0 : layerList[ci - 1], col: ci, row: ri,
          x: r1(colX(ci)), y: r1(size.pad + size.header + (offset + ri) * size.rowHeight), anchor: ci === 0,
        };
        at[k] = node;
        outNodes.push(node);
      });
    });

    var maxCount = 1;
    sel.edges.forEach(function (e) { if (e.count > maxCount) maxCount = e.count; });
    var bw = size.boxWidth, mid = size.boxHeight / 2;
    var outEdges = sel.edges.map(function (e) {
      var a = at[e.from], b = at[e.to], x1, x2, c1, c2;
      var y1 = a.y + mid, y2 = b.y + mid;
      if (a.col > b.col) { x1 = a.x + bw; x2 = b.x; }      // left to right
      else if (a.col < b.col) { x1 = a.x; x2 = b.x + bw; } // right to left
      else { x1 = a.x; x2 = b.x; }                          // one column: a bulge to the left
      if (a.col === b.col) { c1 = x1 - 40; c2 = x2 - 40; }
      else { var m = (x1 + x2) / 2; c1 = m; c2 = m; }
      return {
        from: e.from, to: e.to, count: e.count,
        width: r1(1 + (MAX_EDGE_WIDTH - 1) * Math.sqrt(e.count / maxCount)),
        d: 'M' + r1(x1) + ',' + r1(y1) + ' C' + r1(c1) + ',' + r1(y1) + ' ' + r1(c2) + ',' + r1(y2) + ' ' + r1(x2) + ',' + r1(y2),
      };
    });

    return {
      width: r1(width), height: r1(height),
      box: { width: bw, height: size.boxHeight },
      columns: cols.map(function (c, ci) { return { layer: ci === 0 ? 0 : layerList[ci - 1], x: r1(colX(ci)) }; }),
      nodes: outNodes,
      edges: outEdges,
      crossings: bestX,
      total: { nodes: sel.totalNodes, edges: sel.totalEdges },
      left: { nodes: sel.totalNodes - keys.length, edges: sel.totalEdges - sel.edges.length, unlinked: sel.unlinked },
      limits: { nodes: maxNodes, edges: maxEdges },
    };
  }

  var api = {
    MAX_NODES: MAX_NODES,
    MAX_EDGES: MAX_EDGES,
    MAX_EDGE_WIDTH: MAX_EDGE_WIDTH,
    layout: layout,
    crossings: crossings,
  };
  if (typeof window !== 'undefined') window.LayeredLayout = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
