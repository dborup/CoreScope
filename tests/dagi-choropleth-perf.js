/* A reference workload for the #1002 M3 choropleth's perf step (#1490),
 * used by test-issue-1002-m3-dagi-choropleth-e2e.js and guarded by
 * test-issue-1490-choropleth-perf-ratio.js.
 *
 * The step holds decode + draw, at a plain 4x CDP CPU throttle, to a fixed
 * 250 ms (#1071 review F3: no host calibration), so the runner is part of
 * the result: one CI job read 255.6 ms for a page nobody had changed. A
 * limit relative to a reference timed in the same pages would take the
 * runner out, but it can only be set from what CI measures, so for now the
 * step only logs it: after each draw, at the same 4x, it times this
 * workload, and logs the best decode + draw over the lowest of the
 * layer's references. The fixed budget stays the verdict.
 *
 * The reference uses only the browser's DOM, no app or Leaflet code, so a
 * slower choropleth, decoder or Leaflet cannot slow it down with the page.
 * It builds one SVG path per shape from deterministic points (the decode
 * and projection arithmetic the page does), appends them and forces one
 * layout. It runs after the draw, so the draw is timed as before.
 */
'use strict';

const REF_SHAPES = 600;
const REF_VERTS = 50;

/** Runs in the page (serialised): ms for the reference workload. */
function referenceWork(shapes, verts) {
  const t0 = performance.now();
  const NS = 'http://www.w3.org/2000/svg';
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;top:0;width:375px;height:300px;overflow:hidden;opacity:0.01;pointer-events:none';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '375');
  svg.setAttribute('height', '300');
  const g = svg.appendChild(document.createElementNS(NS, 'g'));
  box.appendChild(svg);
  document.body.appendChild(box);
  let seed = 1;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let s = 0; s < shapes; s++) {
    let lon = 8 + rnd() * 7, lat = 54.5 + rnd() * 3;
    const pts = [];
    for (let i = 0; i < verts; i++) {
      lon += (rnd() - 0.5) * 0.002;
      lat += (rnd() - 0.5) * 0.002;
      pts.push({ lat: lat, lng: lon });
    }
    let d = '';
    for (let i = 0; i < pts.length; i++) {
      const x = Math.round((pts[i].lng + 180) / 360 * 4096);
      const y = Math.round((1 - Math.log(Math.tan(Math.PI / 4 + pts[i].lat * Math.PI / 360)) / Math.PI) / 2 * 4096);
      d += (i ? 'L' : 'M') + x + ' ' + y;
    }
    const el = document.createElementNS(NS, 'path');
    el.setAttribute('class', 'ref-shape ref-k-' + s);
    el.setAttribute('d', d + 'z');
    el.setAttribute('fill', 'currentColor');
    el.setAttribute('stroke-width', '0.6');
    el.addEventListener('click', () => {});
    g.appendChild(el);
  }
  box.getBoundingClientRect();
  const ms = performance.now() - t0;
  box.remove();
  return ms;
}

/** runs: [{work, ref}] of one layer. A stall only adds time, so the best
 *  draw and the lowest reference are kept. */
function layerRatio(runs) {
  if (!runs || !runs.length) throw new Error('no runs');
  const work = Math.min(...runs.map((r) => r.work));
  const ref = Math.min(...runs.map((r) => r.ref));
  return { work, ref, ratio: work / ref };
}

module.exports = { REF_SHAPES, REF_VERTS, referenceWork, layerRatio };
