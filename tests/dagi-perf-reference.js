/* A reference workload for the #1002 DAGI perf steps (#1490): the M3
 * choropleth (test-issue-1002-m3-dagi-choropleth-e2e.js) and the M2 table
 * (test-issue-1002-m2-dagi-comparison-e2e.js). Guarded by
 * test-issue-1490-choropleth-perf-ratio.js.
 *
 * Both steps time their work at a plain 4x CDP CPU throttle (#1071 review F3:
 * no host calibration), so the runner is part of the result: the same page
 * reads twice as slow on the slowest CI runners as on the fastest. After each
 * measured run, at the same 4x, a step times this workload, and the best work
 * over the lowest reference is a ratio that leaves the runner out.
 *
 * Both steps are judged on that ratio, the M3 choropleth below RATIO_LIMIT
 * per layer and the M2 table below M2_RATIO_LIMIT for its first render and
 * its re-sort, with their fixed limits kept as an outer ceiling. The limits
 * come from the clean CI readings in tests/dagi-perf-ci-readings.json: each
 * sits above every clean ratio and below twice the lowest, so a page twice as
 * slow fails on every runner seen while the fixed limit alone lets it pass on
 * the fastest (except the M2 re-sort, where 2 x 50.4 ms only just passes
 * 100 ms there).
 *
 * The reference uses only the browser's DOM, no app or Leaflet code, so a
 * slower choropleth, table, decoder or Leaflet cannot slow it down with the
 * page. It builds one SVG path per shape from deterministic points (the decode
 * and projection arithmetic the choropleth does), appends them and forces one
 * layout. It runs after the measured work, so that is timed as before.
 */
'use strict';

const REF_SHAPES = 600;
const REF_VERTS = 50;

/* The M3 choropleth's ratio limits (best decode + draw / lowest reference).
 * Clean CI readings: kommune 1.642 to 2.212, postnummer 2.707 to 3.845. */
const RATIO_LIMIT = { kommune: 2.7, postnummer: 4.5 };

/* The M2 table's ratio limits (best time to the frame / lowest reference)
 * for the first render of the 605 postnummer rows and one re-sort.
 * Clean CI readings (5 runs since PR 1620): render 2.398 to 2.681, re-sort
 * 0.935 to 1.121. Below twice the local reading too (render 1.80). */
const M2_RATIO_LIMIT = { render: 3.4, sort: 1.45 };

/* The M3 choropleth's fixed limits (250 / 275 ms) count only when the lowest
 * reference of the same run is at most this many ms (#1931). A fixed limit in
 * ms depends on the runner's speed, the ratio does not. 22 CI passes on
 * 30 December 2026 had references up to about 66 ms; a run at 94 ms (a runner
 * some 40 % slower than any of them) failed the fixed limit with a normal
 * ratio. Above this the fixed limit is left out and the verdict says so; the
 * ratio limit always counts. */
const CEILING_REF_MAX_MS = 70;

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

/** The verdict on one measured quantity: the ratio of layerRatio(runs), and
 *  a failure when the ratio passes ratioLimit (null: logged, not judged) or
 *  the best work passes ceilingMs, the fixed limit. With ceilingRefMaxMs set
 *  (#1931) the fixed limit counts only when the lowest reference is at most
 *  that; above it the limit is left out and a note says so. The ratio limit
 *  is never left out. A measure that is not a positive finite number fails
 *  too, and never leaves a limit out: NaN is above no limit. */
function verdict(label, runs, { ratioLimit, ceilingMs, ceilingRefMaxMs }) {
  const r = layerRatio(runs);
  const fails = [];
  const notes = [];
  const usable = r.work > 0 && r.ref > 0 && Number.isFinite(r.work) && Number.isFinite(r.ref) && Number.isFinite(r.ratio);
  if (!usable) {
    fails.push(`${label}: no usable measure (work ${r.work}, reference ${r.ref})`);
  }
  if (ratioLimit != null && r.ratio > ratioLimit) {
    fails.push(`${label}: best ${r.work.toFixed(1)} ms / lowest reference ${r.ref.toFixed(1)} ms = ${r.ratio.toFixed(3)} > ${ratioLimit} (ratio limit)`);
  }
  if (usable && ceilingRefMaxMs != null && r.ref > ceilingRefMaxMs) {
    notes.push(`${label}: fixed limit ${ceilingMs} ms left out, lowest reference ${r.ref.toFixed(1)} ms > ${ceilingRefMaxMs} ms (a slower runner than the fixed limit was set on); best ${r.work.toFixed(1)} ms, the ratio limit still counts`);
  } else if (r.work > ceilingMs) {
    fails.push(`${label}: ${r.work.toFixed(1)} ms > ${ceilingMs} ms (fixed limit)`);
  }
  return { ...r, fails, notes };
}

module.exports = { REF_SHAPES, REF_VERTS, RATIO_LIMIT, M2_RATIO_LIMIT, CEILING_REF_MAX_MS, referenceWork, layerRatio, verdict };
