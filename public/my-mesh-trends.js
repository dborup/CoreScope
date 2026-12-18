/* === CoreScope — my-mesh-trends.js (#1303 M3) ===
 *
 * The My Mesh sparklines: the 24 h packets (hourly), the 7 d packets
 * (daily) and the 7 d SNR trend, as geometry (pure) and as SVG built with
 * createElementNS (no HTML string). The cards and the List view's rows both
 * draw with it, from the one POST /api/my-mesh/summary answer: no request
 * per row or card.
 *
 *   - An unknown count (a window the in-memory history does not cover, or a
 *     malformed one) is a GAP, a dashed outline, never a zero bar (#304).
 *     A whole window with nothing known is "history incomplete".
 *   - A zero count is a 1 px baseline, so it reads as zero and not as gap.
 *   - SNR: a day with no samples (snrN = 0) is a gap that splits the line.
 *   - Every number from the payload is cast once, here.
 *
 * Test: node test-issue-1303-trends.js
 */
'use strict';

(function (root) {
  var SVG_NS = 'http://www.w3.org/2000/svg';
  // The viewBox of every sparkline. The card stretches the bars to its
  // width; the List draws them at this size.
  var W = 96, H = 24;
  var SLOT_GAP = 0.15;   // share of a slot left empty between bars
  var MIN_BAR = 2;       // a non-zero count is at least this tall
  var LINE_PAD = 3;      // the SNR line keeps this far from the edges

  function count(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  function real(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  // One formatter for every day label (PR #1336 review 2): toLocaleDateString
  // with options builds a new Intl.DateTimeFormat per call, and a 200-row
  // first draw makes 2,800 of them.
  var dayFmt = null;
  function dayText(iso) {
    if (!dayFmt) dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    return dayFmt.format(new Date(iso));
  }

  /**
   * bars(values) -> { max, bars: [{ i, x, y, w, h, count, kind, label }] }.
   * values: [{ count, incomplete?, label? }]. kind is 'bar', 'zero' or
   * 'gap' (count unknown or incomplete: a full-height outline).
   */
  function bars(values) {
    var list = Array.isArray(values) ? values : [];
    var n = list.length || 1;
    var slot = W / n;
    var w = list.length > 1 ? slot * (1 - SLOT_GAP) : slot * (1 - SLOT_GAP / 2);
    var max = 0;
    var counts = list.map(function (v) {
      var c = v && !v.incomplete ? count(v.count) : null;
      if (c !== null && c > max) max = c;
      return c;
    });
    return {
      max: max,
      bars: list.map(function (v, i) {
        var c = counts[i];
        var kind = c === null ? 'gap' : c === 0 ? 'zero' : 'bar';
        var h = kind === 'gap' ? H : kind === 'zero' ? 1 : Math.max(MIN_BAR, Math.round((c / max) * H));
        return {
          i: i, x: i * slot + (slot - w) / 2, y: H - h, w: w, h: h,
          count: c, kind: kind, ratio: max ? (c || 0) / max : 0,
          label: v && v.label != null ? String(v.label) : ''
        };
      })
    };
  }

  /**
   * hours(activity24h, bucketsOf) -> the 24 hourly bars, or
   * { available: false, text } when the window is not complete.
   * bucketsOf is MyMeshActivity.buckets: the one shape check the card's
   * 24 h count uses too, so the two cannot disagree.
   */
  function hours(activity, bucketsOf) {
    var b = bucketsOf ? bucketsOf(activity) : null;
    if (!b || activity.complete !== true) return { available: false, text: '24 h history incomplete' };
    var total = 0;
    var g = bars(b.map(function (h) {
      total += h.count;
      var range = new Date(h.start).toLocaleString() + ' to ' + new Date(h.end).toLocaleString();
      return { count: h.count, label: range + ': ' + h.count + ' node-associated transmissions' };
    }));
    g.available = true;
    g.total = total;
    g.label = 'Node-associated transmissions, last 24 h: ' + total + ' (peak ' + g.max + ' in an hour)';
    return g;
  }

  // The seven days of a days7 payload, or null when it is malformed.
  function validDays(d7) {
    var d = d7 && d7.days;
    if (!Array.isArray(d) || d.length !== 7) return null;
    for (var i = 0; i < 7; i++) {
      if (!d[i] || !Number.isFinite(Date.parse(d[i].start))) return null;
    }
    return d;
  }

  /**
   * days(days7) -> 7 daily bars. A day before the in-memory window
   * (complete false) is a gap labelled "history incomplete". With no
   * complete day the whole chart is { available: false }.
   */
  function days(d7) {
    var d = validDays(d7);
    if (!d) return { available: false, text: '7 d history unavailable' };
    var incomplete = 0, total = 0;
    var values = d.map(function (day) {
      var c = count(day.count);
      var known = day.complete === true && c !== null;
      if (!known) incomplete++;
      else total += c;
      return {
        count: known ? c : null,
        incomplete: !known,
        label: dayText(day.start) + ': ' + (known ? plural(c, 'transmission', 'transmissions') : 'history incomplete')
      };
    });
    if (incomplete === 7) return { available: false, text: '7 d history incomplete' };
    var g = bars(values);
    g.available = true;
    g.incomplete = incomplete;
    g.total = total;
    g.label = 'Transmissions per day, last 7 days: ' + total + (incomplete ? ' (' + plural(incomplete, 'day', 'days') + ' incomplete)' : '');
    return g;
  }

  /**
   * snr(days7) -> { available, points: [{ i, x, y, snr, label }],
   * segments: [[point]], min, max, label }. A day with no samples has
   * snr null and no y; it ends a segment.
   */
  function snr(d7) {
    var d = validDays(d7);
    if (!d) return { available: false, text: 'SNR unavailable' };
    var slot = W / 7;
    var min = null, max = null;
    var points = d.map(function (day, i) {
      var n = count(day.snrN);
      var v = n ? real(day.snrMean) : null;
      if (v !== null) { if (min === null || v < min) min = v; if (max === null || v > max) max = v; }
      return {
        i: i, x: (i + 0.5) * slot, y: null, snr: v,
        label: dayText(day.start) + ': ' + (v === null ? 'no samples' : v.toFixed(1) + ' dB mean over ' + plural(n, 'reception', 'receptions'))
      };
    });
    if (min === null) return { available: false, text: 'No SNR samples in 7 days' };
    var span = max - min;
    var segments = [], seg = null;
    points.forEach(function (p) {
      if (p.snr === null) { seg = null; return; }
      p.y = span ? LINE_PAD + (max - p.snr) / span * (H - 2 * LINE_PAD) : H / 2;
      if (!seg) { seg = []; segments.push(seg); }
      seg.push(p);
    });
    return {
      available: true, points: points, segments: segments, min: min, max: max,
      label: 'Mean SNR per day, last 7 days: ' + min.toFixed(1) + ' to ' + max.toFixed(1) + ' dB'
    };
  }

  /* ── DOM ───────────────────────────────────────────────────────────── */

  function svgEl(doc, tag, attrs) {
    var e = doc.createElementNS(SVG_NS, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    return e;
  }
  function titled(doc, e, text) {
    var t = doc.createElementNS(SVG_NS, 'title');
    t.textContent = text;
    e.appendChild(t);
    return e;
  }
  function frame(doc, cls, label, stretch) {
    var svg = svgEl(doc, 'svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': label, focusable: 'false' });
    if (cls) svg.setAttribute('class', cls);
    if (stretch) svg.setAttribute('preserveAspectRatio', 'none');
    titled(doc, svg, label);
    return svg;
  }
  function round(n) { return Math.round(n * 100) / 100; }

  /**
   * barsSvg(doc, geometry, { cls, barClass, label, titles, stretch }).
   * Each rect gets barClass plus is-zero / is-gap. titles (the card) makes
   * every bar its own image with its text, as an aria-label for screen
   * readers and a <title> for hover, inside a labelled group (PR #1336
   * review 6: the M2 card read each hour). The dense rows leave it out:
   * one image with the summary label.
   */
  function barsSvg(doc, g, opts) {
    opts = opts || {};
    var label = opts.label || g.label || '';
    var svg = frame(doc, opts.cls, label, opts.stretch);
    if (opts.titles) svg.setAttribute('role', 'group');
    var base = opts.barClass || 'mm-spark-bar';
    g.bars.forEach(function (b) {
      var r = svgEl(doc, 'rect', {
        x: round(b.x), y: round(b.y), width: round(b.w), height: round(b.h),
        'class': base + (b.kind === 'zero' ? ' is-zero' : b.kind === 'gap' ? ' is-gap' : '')
      });
      if (b.kind === 'bar') r.setAttribute('fill-opacity', String(round(0.4 + b.ratio * 0.6)));
      if (opts.titles) {
        r.setAttribute('role', 'img');
        r.setAttribute('aria-label', b.label);
        titled(doc, r, b.label);
      }
      svg.appendChild(r);
    });
    return svg;
  }

  /** lineSvg(doc, snrGeometry, { cls, label }): a polyline per segment and a dot per day. */
  function lineSvg(doc, s, opts) {
    opts = opts || {};
    var svg = frame(doc, opts.cls, opts.label || s.label || '');
    s.segments.forEach(function (seg) {
      if (seg.length < 2) return;
      svg.appendChild(svgEl(doc, 'polyline', {
        points: seg.map(function (p) { return round(p.x) + ',' + round(p.y); }).join(' '),
        'class': 'mm-snr-line', fill: 'none'
      }));
    });
    s.points.forEach(function (p) {
      if (p.snr === null) return;
      svg.appendChild(titled(doc, svgEl(doc, 'circle', { cx: round(p.x), cy: round(p.y), r: 1.8, 'class': 'mm-snr-dot' }), p.label));
    });
    return svg;
  }

  root.MyMeshTrends = {
    W: W,
    H: H,
    bars: bars,
    hours: hours,
    days: days,
    snr: snr,
    barsSvg: barsSvg,
    lineSvg: lineSvg
  };
})(typeof window !== 'undefined' ? window : this);
