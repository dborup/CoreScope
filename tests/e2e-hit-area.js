'use strict';
/* Touch areas measured the way a finger meets them (#1565, #1730).
 *
 * A touch area is measured, not read from CSS: from the control's centre
 * the walk goes out 1 px at a time while document.elementFromPoint() still
 * lands on the control. So a transparent border, padding or an invisible
 * ::after pad all count, and whatever covers the control (a bar, a
 * neighbour) does not.
 *
 * hitArea(page, sel, opts) answers { box, hit, stops, corners } in viewport
 * pixels, or { box, covered: true } when the control's own centre lands
 * elsewhere, or null when nothing visible matches. hit.w / hit.h are whole
 * pixels counted from the centre (a 44.0 px box measures 43 or 45 depending
 * on where its centre falls between pixels, hence the callers' 1 px
 * tolerance). The walk follows the two axes through the centre only, so a
 * round area would still measure its full width and height: `corners`
 * lists the four corners of the measured rectangle that do NOT land on the
 * control (empty for a square area).
 *   opts.nth       the nth visible match (default 0)
 *   opts.scroll    scroll the control into the middle of the screen first
 *   opts.coverage  also answer `coverage`: the share (0..1) of the measured
 *                  rectangle's 1 px grid that lands on the control
 * The centre is that of the control's first line box (getClientRects()[0]),
 * so a link that wraps is measured on its first line.
 *
 * stolenTaps(page, sel, opts) lists the neighbours (controls within 48 px,
 * plus opts.extra) whose inner corners, 2.5 px in, land on the control: a
 * tap meant for the neighbour that the control would take. Empty is good.
 * A control behind a bar or a sheet (a map marker under it) is no
 * neighbour: opts.within (a selector) keeps only neighbours inside that
 * element, opts.closest (a selector) only those inside the control's
 * closest such ancestor, when it has one.
 */

async function hitArea(page, sel, opts) {
  const o = Object.assign({ nth: 0, scroll: false, coverage: false }, opts);
  return page.evaluate(([sel, o]) => {
    const els = Array.from(document.querySelectorAll(sel)).filter((e) => e.getClientRects().length);
    const el = els[o.nth];
    if (!el) return null;
    if (o.scroll) el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getClientRects()[0];
    const b = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
    const box = { w: b.width, h: b.height, top: b.top, bottom: b.bottom, left: b.left, right: b.right };
    if (!on(cx, cy)) return { box, covered: true };
    const reach = (dx, dy) => { let n = 0; while (n < 80 && on(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
    const up = reach(0, -1), down = reach(0, 1), left = reach(-1, 0), right = reach(1, 0);
    const what = (x, y) => {
      const h = document.elementFromPoint(x, y);
      return h ? h.tagName.toLowerCase() + (h.id ? '#' + h.id : '') + (typeof h.className === 'string' && h.className ? '.' + h.className.trim().split(/\s+/)[0] : '') : 'nothing';
    };
    const hit = { w: left + right + 1, h: up + down + 1, top: cy - up, bottom: cy + down, left: cx - left, right: cx + right };
    const corners = [['top-left', hit.left, hit.top], ['top-right', hit.right, hit.top], ['bottom-left', hit.left, hit.bottom], ['bottom-right', hit.right, hit.bottom]]
      .filter(([, x, y]) => !on(x, y)).map(([n, x, y]) => n + ' ' + Math.round(x) + ',' + Math.round(y) + ' -> ' + what(x, y));
    const out = {
      box, hit, corners,
      stops: { up: what(cx, cy - up - 1), down: what(cx, cy + down + 1), left: what(cx - left - 1, cy), right: what(cx + right + 1, cy) },
    };
    if (o.coverage) {
      let n = 0, in_ = 0;
      for (let y = hit.top; y <= hit.bottom + 0.01; y++) for (let x = hit.left; x <= hit.right + 0.01; x++) { n++; if (on(x, y)) in_++; }
      out.coverage = n ? in_ / n : 0;
    }
    return out;
  }, [sel, o]);
}

const NEIGHBOURS = 'a[href],button,input:not([type=hidden]),select,summary,[role=button],[role=tab]';

async function stolenTaps(page, sel, opts) {
  const o = Object.assign({ nth: 0, extra: '', within: '', closest: '' }, opts);
  return page.evaluate(([sel, o, NEIGHBOURS]) => {
    const els = Array.from(document.querySelectorAll(sel)).filter((e) => e.getClientRects().length);
    const el = els[o.nth];
    if (!el) return ['no visible ' + sel + ' (nth ' + o.nth + ') to check'];
    const t = el.getBoundingClientRect();
    const layer = o.within ? document.querySelector(o.within) : o.closest ? el.closest(o.closest) : null;
    const out = [];
    const cand = new Set(document.querySelectorAll(NEIGHBOURS + (o.extra ? ',' + o.extra : '')));
    for (const n of cand) {
      if (n === el || n.contains(el) || el.contains(n) || !n.getClientRects().length || n.disabled) continue;
      const r = n.getBoundingClientRect();
      if (layer && !layer.contains(n)) continue;
      if (r.width < 6 || r.height < 6) continue;
      const dx = Math.max(0, r.left - t.right, t.left - r.right), dy = Math.max(0, r.top - t.bottom, t.top - r.bottom);
      if (dx > 48 || dy > 48) continue;
      const pts = [[r.left + 2.5, r.top + 2.5], [r.right - 2.5, r.top + 2.5], [r.left + 2.5, r.bottom - 2.5], [r.right - 2.5, r.bottom - 2.5]]
        .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
      for (const [x, y] of pts) {
        const h = document.elementFromPoint(x, y);
        if (h && (h === el || el.contains(h))) out.push((n.id || n.className || n.tagName) + ' at ' + Math.round(x) + ',' + Math.round(y));
      }
    }
    return out;
  }, [sel, o, NEIGHBOURS]);
}

const fmtHit = (a) => a ? JSON.stringify({
  box: a.box && [Math.round(a.box.w * 10) / 10, Math.round(a.box.h * 10) / 10], hit: a.hit && [a.hit.w, a.hit.h],
  stops: a.stops, covered: a.covered, corners: a.corners && a.corners.length ? a.corners : undefined,
  coverage: a.coverage === undefined ? undefined : Math.round(a.coverage * 1000) / 1000,
}) : 'not found';

module.exports = { hitArea, stolenTaps, fmtHit };
