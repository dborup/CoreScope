'use strict';
/* tapWhenSettled: a real finger tap on a phone E2E control (#789 M2b, M3).
 *
 * A phone suite taps the middle of a control with page.touchscreen.tap, the
 * way a finger would. The tap must not land while the page is still moving
 * the control (a deep link's smooth scroll, a section that re-renders, a
 * line that arrives late), nor on whatever covers it (the fixed top bar or
 * bottom nav). So the control is centred first, where a finger scrolls it,
 * and tapped only once its box has held still between two reads and the
 * element at its middle is the control itself.
 *
 * Until then any read may come back empty: the box is null while the
 * control is momentarily not rendered (a re-render, an animation frame on a
 * loaded machine), and the centring fails while it is detached. Those are
 * "not settled yet" and the next read follows; the bound is opts.timeoutMs.
 * The size checks run on the settled box only, so a control that settles
 * too small or wider than the viewport still fails, with its box.
 *
 * A control that is still pressed is not settled either (review PR#1062
 * F1). After a tap, the control stays :active for a while, and `.btn:active`
 * scales it to 0.97, so a second tap on the same button (Leave, then
 * Confirm leave) read a 42.68 px box for a 44 px button. The helper waits
 * until the control is no longer :active and its box holds still again, so
 * the size checks see the control as it rests.
 *
 * Two taps in a row are spaced like a finger (#898 M2, review PR#908 F1).
 * Centring puts consecutive controls at the same point, and Chromium's
 * touch emulation turns a second tap within ~30 px and ~300 ms of the
 * previous one into a double tap: the new field gets focus and a dblclick,
 * and the text typed next is dropped (no beforeinput/input fires). A finger
 * cannot type into one field and tap the next that fast, so the helper
 * waits out DOUBLE_TAP_MS when the new tap is within DOUBLE_TAP_SLOP_PX of
 * the page's previous one, then reads the box again.
 *
 * Options: minHeight (px, default 44), timeoutMs (default 10000),
 * intervalMs (default 100). Guarded by test-tap-when-settled.js.
 */

// Measured on Playwright's Chromium (375x560, isMobile, hasTouch): a
// dblclick at dx <= 20 px and gaps <= 300 ms; none at 30 px or 400 ms.
// Both bounds carry a margin.
const DOUBLE_TAP_MS = 500;
const DOUBLE_TAP_SLOP_PX = 50;
const lastTap = new WeakMap();

// doubleTapWait is how long a tap at (x, y) must wait so that Chromium does
// not read it as the second half of a double tap with the previous one.
function doubleTapWait(prev, x, y, now) {
  if (!prev) return 0;
  if (Math.hypot(x - prev.x, y - prev.y) > DOUBLE_TAP_SLOP_PX) return 0;
  return Math.max(0, DOUBLE_TAP_MS - (now - prev.t));
}

// probe centres the control and reads where a finger at its middle lands.
// It answers null while the control has no box or cannot be centred.
//
// The box is read only after the page's next animation frame since the
// centring (#1450). A page can undo the centring scroll: Leaflet sets
// its map container's scrollTop back to 0 from that container's scroll
// event, which fires in the next frame, before its animation frame
// callbacks. Read at once, every box showed the marker 74 px higher (the
// map at 375x560), the reads agreed, and the finger landed on the bare map
// above the marker once the scroll was undone. A finger never centres
// anything, so the app loses no tap here.
//
// The wait is bounded here, in Node: Playwright's evaluate timeout covers
// finding the element, not the promise the page returns, and a page that
// runs no frame (a paused page clock) would hang the suite with no
// "never settled" message. An in-page timer would not do: the page clock
// fakes it too.
const PROBE_MS = 1000;
function within(p, ms) {
  let timer;
  const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('no answer within ' + ms + ' ms')), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

async function probe(loc) {
  try {
    await within(loc.evaluate(e => new Promise(resolve => {
      e.scrollIntoView({ block: 'center', inline: 'nearest' });
      requestAnimationFrame(resolve);
    }), null, { timeout: PROBE_MS }), PROBE_MS);
    const b = await loc.boundingBox({ timeout: 1000 });
    if (!b || !(b.width > 0) || !(b.height > 0)) return { box: b || null, hit: null, onTarget: false, pressed: false };
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    const at = await loc.evaluate((e, p) => {
      const t = document.elementFromPoint(p.x, p.y);
      const pressed = e.matches(':active');
      if (!t) return { onTarget: false, hit: null, pressed };
      const name = t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + (typeof t.className === 'string' && t.className ? '.' + t.className.trim().split(/\s+/).join('.') : '');
      return { onTarget: t === e || e.contains(t), hit: name, pressed };
    }, { x, y }, { timeout: 1000 });
    return { box: b, hit: at.hit, onTarget: at.onTarget, pressed: at.pressed };
  } catch (_) {
    return null;
  }
}

function sameBox(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

async function tapWhenSettled(page, sel, opts) {
  opts = opts || {};
  const minHeight = opts.minHeight || 44;
  const timeoutMs = opts.timeoutMs || 10000;
  const intervalMs = opts.intervalMs || 100;
  const vw = page.viewportSize().width;
  const loc = page.locator(sel).first();
  const deadline = Date.now() + timeoutMs;
  let prev = null, last = null;
  for (;;) {
    last = await probe(loc);
    // A pressed control is still scaled by its :active style: not settled.
    const b = last && !last.pressed ? last.box : null;
    if (b && last.onTarget && sameBox(prev, b)) {
      if (!(b.height >= minHeight && b.x >= 0 && b.x + b.width <= vw + 0.5)) {
        throw new Error(sel + ' box ' + JSON.stringify(b) + ' (needs a height of at least ' + minHeight + ' px inside the ' + vw + ' px viewport)');
      }
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      const wait = doubleTapWait(lastTap.get(page), x, y, Date.now());
      if (wait > 0) {
        // Wait out the double-tap window, then read the box again.
        await new Promise(r => setTimeout(r, wait));
        prev = b;
        continue;
      }
      await page.touchscreen.tap(x, y);
      lastTap.set(page, { x, y, t: Date.now() });
      return b;
    }
    prev = b || null;
    if (Date.now() >= deadline) break;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(sel + ' never settled under a tap within ' + timeoutMs + ' ms; last read: ' +
    (last ? JSON.stringify({ box: last.box, hit: last.hit, pressed: last.pressed }) : 'no box'));
}

/* tapRow: one tap on a row of a list the suite has just swiped or wheeled
 * into view, as each view taps it (#1472, #1483).
 *
 * The layer-list suites (#845, #873, #839) bring a row into the list and
 * then tap it. Read at once, the row's box can be out of date by the time
 * the finger lands: after a CDP swipe that lifts while it moves, Chromium's
 * momentum scroll keeps the list gliding for about 300 ms, and the finger
 * landed on the row next to it (#1472, 20 of 25 runs with a 50 ms delay
 * between the read and the touch). So a touch view (view.touch) taps
 * through tapWhenSettled: only once the row's box holds still between two
 * reads and the row itself is under the finger. opts goes to it (the
 * suites pass minHeight: their 32 px coarse-pointer row minimum).
 *
 * A desktop view clicks with the mouse, at most 40 px into the row (on its
 * radio or checkbox and label text, clear of a hint at the row's right).
 *
 * No retry: a tap that selects the wrong row still fails the caller's own
 * check. Returns the box it tapped or clicked. Guarded by
 * test-tap-when-settled.js.
 */
async function tapRow(page, view, sel, opts) {
  if (view && view.touch) return tapWhenSettled(page, sel, opts);
  const b = await page.locator(sel).first().boundingBox();
  if (!b) throw new Error('not on the page: ' + sel);
  await page.mouse.click(Math.round(b.x + Math.min(b.width / 2, 40)), Math.round(b.y + b.height / 2));
  return b;
}

/* waitForArrivalScroll: let a deep link's own scroll finish before the
 * first tap (CI flake: test-1018-advert-auto-approve-e2e.js at 375x560).
 *
 * A node page opened with ?section= scrolls itself to that section: the
 * owner section once 50 ms after it renders, and nodes.js smoothly 300 ms
 * after the page renders (deep-link-scroll.js; a touch before then cancels
 * it). tapWhenSettled centres the control before every read, so a page
 * scroll between two reads does not show as movement. When the arrival
 * scroll starts after the last read, it moves the page under the finger,
 * and the tap lands on the hint text or the heading instead of the
 * control. Nothing fails at the tap; the next wait times out.
 *
 * A reader taps once the page has stopped moving, and so does a suite
 * after this: it resolves once minMs have passed since the call and no
 * scroll event has fired on any scroller for quietMs. The check is made
 * again two animation frames later, because a smooth scroll that has just
 * started fires its first scroll event only with the next frame.
 *
 * Call it after the deep-linked section is visible. The first check is a
 * timer due minMs after the call, and timers run in order of due time, so
 * a page timer due earlier (the 300 ms scroll) has run before it, however
 * late a loaded machine runs them. Options: minMs (default 400), quietMs (200),
 * intervalMs (50), timeoutMs (10000). Guarded by test-tap-when-settled.js.
 */
const ARRIVAL_DEFAULTS = { minMs: 400, quietMs: 200, intervalMs: 50, timeoutMs: 10000 };

// settleScroll runs in the page (and against a fake window in the guard).
function settleScroll(win, o) {
  return new Promise(function (resolve, reject) {
    var now = function () { return win.performance.now(); };
    var start = now(), last = start;
    var onScroll = function () { last = now(); };
    var LISTEN = { capture: true, passive: true };
    win.addEventListener('scroll', onScroll, LISTEN);
    function finish(err) {
      win.removeEventListener('scroll', onScroll, LISTEN);
      if (err) reject(err); else resolve(Math.round(now() - start));
    }
    function still() { var t = now(); return t - start >= o.minMs && t - last >= o.quietMs; }
    function poll() {
      if (now() - start >= o.timeoutMs) return finish(new Error('the page kept scrolling for ' + o.timeoutMs + ' ms'));
      if (!still()) return win.setTimeout(poll, o.intervalMs);
      win.requestAnimationFrame(function () {
        win.requestAnimationFrame(function () {
          if (still()) finish(); else win.setTimeout(poll, o.intervalMs);
        });
      });
    }
    // One timer due at minMs: browsers run timers in order of due time, so
    // a page timer due earlier has run before the first check.
    win.setTimeout(poll, o.minMs);
  });
}

async function waitForArrivalScroll(page, opts) {
  const o = Object.assign({}, ARRIVAL_DEFAULTS, opts || {});
  return page.evaluate('(' + settleScroll + ')(window, ' + JSON.stringify(o) + ')');
}

module.exports = { tapWhenSettled, tapRow, doubleTapWait, DOUBLE_TAP_MS, DOUBLE_TAP_SLOP_PX, waitForArrivalScroll, settleScroll, ARRIVAL_DEFAULTS };
