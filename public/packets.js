/* === CoreScope — packets.js === */
'use strict';

/* === #1056: TableResponsive — fluid columns + "+N hidden" pill ============
 * Tiny helper, defined once, used by packets/nodes/observers tables.
 *
 * Usage: TableResponsive.apply(tableEl)
 *
 * Each <th> may carry a `data-priority` attribute (1=keep always, higher
 * numbers = drop first as viewport narrows). Default priority is 1.
 *
 * apply() measures the container width and progressively hides the highest-
 * priority columns (and matching <td>s) until the table's natural scrollWidth
 * fits, then renders a "+N hidden" pill in the last visible <th>. Click the
 * pill to reveal all hidden columns until the next layout pass.
 *
 * Re-runs on window resize (debounced) and is idempotent — safe to call after
 * every render. ResizeObserver on the wrapping element also triggers re-fit.
 *
 * #1511: when the set of hidden columns changes (a resize, the pill switched on
 * or off), the table gets a `table-columns-changed` event. A re-run that hides
 * the same columns sends none, so a render that re-applies costs nothing more.
 *
 * #1618: the pill works by keyboard. A re-run keeps the pill that is there
 * (one runs after every render of the rows: a new pill each time took the
 * focus off it), and Enter or Space on the pill or on "hide" puts the focus on
 * the button that takes its place. A mouse click or a tap moves no focus.
 */
(function () {
  if (window.TableResponsive) return;

  const REVEAL_FLAG = '__tr_reveal';
  const PILL_CLASS = 'col-hidden-pill';
  const REHIDE_CLASS = 'col-rehide-pill';
  const HIDDEN_CLASS = 'col-hidden';

  function thsOf(table) { return Array.from(table.querySelectorAll('thead > tr > th')); }

  const hiddenSig = new WeakMap();
  function notifyIfChanged(table) {
    const sig = thsOf(table).map(th => (th.classList.contains(HIDDEN_CLASS) ? 1 : 0)).join('');
    if (hiddenSig.get(table) === sig) return;
    hiddenSig.set(table, sig);
    table.dispatchEvent(new CustomEvent('table-columns-changed'));
  }

  // Show every column and remove the pills, all but `keep`.
  function clearHidden(table, keep) {
    table.querySelectorAll('.' + HIDDEN_CLASS).forEach(el => el.classList.remove(HIDDEN_CLASS));
    table.querySelectorAll('.' + PILL_CLASS).forEach(p => { if (p !== keep) p.remove(); });
  }

  // The "+N hidden" pill, not the "hide" button (both carry PILL_CLASS).
  function revealPillOf(table) {
    return Array.from(table.querySelectorAll('.' + PILL_CLASS)).find(p => !p.classList.contains(REHIDE_CLASS)) || null;
  }

  // #1618: Enter or Space on a focused button is a click with detail 0 on the
  // element that has the focus. A mouse click or a tap has detail >= 1, and a
  // click from script is not on the focused element: neither moves the focus.
  function byKeyboard(ev, button) {
    return ev.detail === 0 && document.activeElement === button;
  }

  // Enter/Space keydown on a pill must not bubble up to the <th>'s TableSort
  // keydown handler, which would also sort (MAJOR-3).
  function stopSortKeys(ev) {
    if (ev.key === 'Enter' || ev.key === ' ') ev.stopPropagation();
  }

  function makeRevealPill(table) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = PILL_CLASS;
    pill.title = 'Click to reveal hidden columns';
    pill.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      const keyboard = byKeyboard(ev, pill);
      const host = pill.parentNode;
      table[REVEAL_FLAG] = true;
      clearHidden(table);
      notifyIfChanged(table);
      // Add a small "hide again" affordance after reveal so the user isn't stuck.
      const rehide = makeRehidePill(table);
      if (host) host.appendChild(rehide);
      if (keyboard) rehide.focus();
    });
    pill.addEventListener('keydown', stopSortKeys);
    return pill;
  }

  function makeRehidePill(table) {
    const rehide = document.createElement('button');
    rehide.type = 'button';
    rehide.className = PILL_CLASS + ' ' + REHIDE_CLASS;
    rehide.textContent = 'hide';
    rehide.title = 'Re-hide collapsed columns';
    rehide.setAttribute('aria-label', 'Re-hide previously collapsed columns');
    rehide.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      const keyboard = byKeyboard(ev, rehide);
      table[REVEAL_FLAG] = false;
      apply(table);
      const pill = keyboard && revealPillOf(table);
      if (pill) pill.focus();
    });
    rehide.addEventListener('keydown', stopSortKeys);
    return rehide;
  }

  // #258: run fn with this module's column hiding lifted -- no col-hidden on
  // any cell and no pill -- and put it back afterwards. makeColumnsResizable()
  // (app.js) measures inside it, so a re-measure sees the columns as the first
  // measure did, before register(); other CSS that hides a column still applies.
  function unhidden(table, fn) {
    const hidden = Array.from(table.querySelectorAll('.' + HIDDEN_CLASS));
    const pills = Array.from(table.querySelectorAll('.' + PILL_CLASS));
    const pillDisplay = pills.map(p => p.style.display);
    hidden.forEach(el => el.classList.remove(HIDDEN_CLASS));
    pills.forEach(p => { p.style.display = 'none'; });
    try {
      return fn();
    } finally {
      hidden.forEach(el => el.classList.add(HIDDEN_CLASS));
      pills.forEach((p, i) => { p.style.display = pillDisplay[i]; });
    }
  }

  function colIndexCells(table, idx) {
    // Return the <td> at column index `idx` for every body row.
    const out = [];
    const rows = table.querySelectorAll('tbody > tr');
    rows.forEach(r => {
      // A row that is one cell across the table (the virtual scroll's spacers,
      // a "no packets" message) belongs to no column: hiding its cell would
      // take the height of every undrawn row, or the message, with it (#1507).
      if (r.children.length === 1 && r.children[0].colSpan > 1) return;
      // colSpan-aware mapping: walk cells, accumulate colspans.
      let i = 0;
      for (const cell of r.children) {
        const span = cell.colSpan || 1;
        if (i <= idx && idx < i + span) { out.push(cell); break; }
        i += span;
      }
    });
    return out;
  }

  function apply(table) {
    if (!table || !table.isConnected) return;
    if (table[REVEAL_FLAG]) {
      // user explicitly requested reveal — show every column and skip. Keep
      // the "hide" button: every render of the rows re-applies (#1511). The
      // pill click has sent table-columns-changed already.
      table.querySelectorAll('.' + HIDDEN_CLASS).forEach(el => el.classList.remove(HIDDEN_CLASS));
      return;
    }
    // #1618: keep the pill that is there, and with it the keyboard focus.
    const kept = revealPillOf(table);
    clearHidden(table, kept);

    const ths = thsOf(table);
    if (ths.length === 0) return;

    // Viewport-breakpoint hiding (per issue #1056 acceptance criteria):
    //   data-priority on each <th>:
    //     1 → always visible
    //     2 → hide when viewport ≤ 1280
    //     3 → hide when viewport ≤ 1024  (per AC #1 wording)
    //     4 → hide when viewport ≤  900
    //     5 → hide when viewport ≤  768
    // Higher priority numbers drop FIRST (least important).
    // Drop direction: a column is hidden if its breakpoint ≥ current viewport.
    const BP = { 2: 1280, 3: 1024, 4: 900, 5: 768 };
    const vw = window.innerWidth || document.documentElement.clientWidth;

    const candidates = ths
      .map((th, i) => ({ th, i, prio: parseInt(th.getAttribute('data-priority') || '1', 10) }))
      .filter(c => c.prio > 1 && BP[c.prio] !== undefined && vw <= BP[c.prio])
      // hide highest priority numbers first (drop-first), then right-to-left ties
      .sort((a, b) => b.prio - a.prio || b.i - a.i);

    let hidden = 0;
    for (const c of candidates) {
      c.th.classList.add(HIDDEN_CLASS);
      colIndexCells(table, c.i).forEach(td => td.classList.add(HIDDEN_CLASS));
      hidden++;
    }

    if (hidden > 0) {
      const visible = ths.filter(th => !th.classList.contains(HIDDEN_CLASS));
      const host = visible[visible.length - 1] || ths[0];
      const pill = kept || makeRevealPill(table);
      const text = '+' + hidden + ' hidden';
      if (pill.textContent !== text) {
        pill.textContent = text;
        pill.setAttribute('aria-label', hidden + ' columns hidden — click to reveal');
      }
      if (pill.parentNode !== host) {
        // Moving the focused pill drops its focus: give it back.
        const focused = document.activeElement === pill;
        host.appendChild(pill);
        if (focused) pill.focus();
      }
    } else if (kept) {
      kept.remove();
    }
    notifyIfChanged(table);
  }

  // Track tables we've wired up so resize triggers re-apply.
  // Map<table, ResizeObserver|null> — we need the RO ref so SPA remounts can
  // disconnect the orphaned observer when its <table> leaves the DOM.
  // Pre-#1213 fix this was a Set and each /nodes (or /packets/observers)
  // remount registered a fresh RO against a freshly-rendered table while the
  // previous table+RO sat detached but observed → 1 leaked RO per remount.
  const wired = new Map();
  // Track last-seen wrap width per table so we only treat ACTUAL container
  // resizes as a reason to drop the user's reveal state. Hiding/showing
  // columns and removing the pill mutate layout and re-trigger ResizeObserver,
  // which would otherwise immediately stomp on the reveal the user just asked for.
  const lastWrapW = new WeakMap();
  // Parallel map of tbody MutationObservers per wired table. Separate from
  // `wired` (which stores the ResizeObserver) so the existing sweep/dispose
  // contract on `wired` stays unchanged for callers reading its shape.
  const wiredMO = new WeakMap();
  // Sweep tables that have been detached from the DOM (e.g. SPA destroyed
  // their page) and release their ResizeObserver. Called opportunistically on
  // every register() — cheap O(n) over wired tables, n is tiny in practice.
  function sweepDetached() {
    wired.forEach((ro, t) => {
      if (!t || !t.isConnected) {
        if (ro) { try { ro.disconnect(); } catch (_) {} }
        const mo = wiredMO.get(t);
        if (mo) { try { mo.disconnect(); } catch (_) {} wiredMO.delete(t); }
        wired.delete(t);
      }
    });
  }
  function register(table) {
    sweepDetached();
    if (!table || wired.has(table)) { apply(table); return; }
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      const wrap = table.closest('.table-fluid-wrap, .obs-table-scroll, .table-scroll-wrap') || table.parentElement;
      if (wrap) {
        lastWrapW.set(table, wrap.clientWidth || 0);
        ro = new ResizeObserver(() => {
          const prev = lastWrapW.get(table) || 0;
          const cur = wrap.clientWidth || 0;
          // Ignore self-induced layout reflows from apply()/clearHidden() —
          // they don't change the wrap width. Only real viewport/container
          // changes (>2px) clear the reveal flag.
          if (Math.abs(cur - prev) <= 2) return;
          lastWrapW.set(table, cur);
          table[REVEAL_FLAG] = false;
          apply(table);
        });
        ro.observe(wrap);
      }
    }
    // #1693 r3: re-apply on tbody mutations SYNCHRONOUSLY. Incremental
    // renderTableRows() calls (observer-decorated re-render, HopResolver
    // re-render, etc.) add fresh <td>s after register() ran. Without
    // re-running apply() those new cells miss the `col-hidden` class until
    // the next resize/window event, which made the mobile E2E flake
    // (`td.col-observer` visible at 375px).
    //
    // r2 used a 100ms setTimeout debounce; the mobile E2E test
    // (test-observer-iata-1188) reads `td.col-observer` display IMMEDIATELY
    // after waitForSelector(first row) — the debounce hadn't fired yet, so
    // the test still saw the unhidden column. Run apply() synchronously on
    // each mutation: apply() is cheap (single pass over header + cells,
    // toggling a class) and idempotent, so consecutive mutations in a
    // render burst just re-run the same cheap loop.
    const tbody = table.querySelector('tbody');
    if (tbody && typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(() => {
        if (!table.isConnected) return;
        apply(table);
      });
      mo.observe(tbody, { childList: true });
      wiredMO.set(table, mo);
    }
    wired.set(table, ro);
    apply(table);
  }

  let _winTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(_winTimer);
    _winTimer = setTimeout(() => {
      wired.forEach((ro, t) => {
        if (!t.isConnected) {
          if (ro) { try { ro.disconnect(); } catch (_) {} }
          wired.delete(t);
          return;
        }
        t[REVEAL_FLAG] = false;
        apply(t);
      });
    }, 120);
  });

  window.TableResponsive = { apply, register, sweep: sweepDetached, unhidden };
})();

/* === #1056 AC#4: SlideOver — narrow-viewport row-detail overlay ============
 * Singleton backdrop + right-anchored panel injected into <body>. Used by
 * packets/nodes/observers when window.innerWidth <= SLIDE_OVER_BP (1023,
 * matching the data-priority="3" breakpoint reused by TableResponsive).
 *
 *   SlideOver.shouldUse()   → boolean (current viewport <= breakpoint)
 *   SlideOver.open(opts)    → returns the inner content element. opts:
 *     { title?: string, onClose?: function, restoreFocus?: () => Element|null }
 *     `restoreFocus` (optional) overrides the auto-captured
 *     `document.activeElement` and is invoked at close time to look up the
 *     element to focus. Use this when the caller re-renders the originating
 *     row before/after opening (which would otherwise detach the focused
 *     row from the DOM and leave nothing for auto-restore to find).
 *   SlideOver.close()       → close + dispatch onClose
 *   SlideOver.isOpen()      → boolean
 *
 * Close affordances: X button (.slide-over-close), backdrop click, Escape.
 * Reuses `slideInRight` keyframe in style.css.
 */
(function () {
  if (window.SlideOver) return;

  // #1168 Munger #3: shared, ref-counted scroll-lock helper. Multiple
  // modal surfaces (SlideOver, ChannelColorPicker, future modals) call
  // acquire()/release() with their own token; the body keeps the
  // `scroll-locked` class (CSS supplies overflow:hidden in style.css)
  // for as long as the count > 0. Last release removes the class.
  // This replaces the previous capture-and-restore-string approach
  // which corrupted body.style.overflow under last-writer-wins races.
  if (!window.__scrollLock) {
    let count = 0;
    let next = 1;
    const live = new Set();
    function acquire() {
      const token = next++;
      live.add(token);
      count++;
      if (count === 1) document.body.classList.add('scroll-locked');
      return token;
    }
    function release(token) {
      if (token == null || !live.has(token)) return;
      live.delete(token);
      count--;
      if (count <= 0) {
        count = 0;
        document.body.classList.remove('scroll-locked');
      }
    }
    window.__scrollLock = { acquire: acquire, release: release };
  }

  const BP = 1023;
  let backdrop = null, panel = null, content = null, closeCb = null;
  let prevFocus = null, prevFocusResolver = null;
  // #1168 Munger #1: openSeq counter so a stale rAF from close() can
  // detect a newer open() happened in between and skip its focus call.
  let openSeq = 0;
  // #1168 Munger #3: ref-counted scroll-lock token held by THIS surface
  // (multiple SlideOver opens reuse the same token; only paired with a
  // matching release on close).
  let scrollLockToken = null;
  // #1616: open state is now tracked by a flag instead of panel.hidden.
  // The architectural close path DETACHES panel + backdrop from the DOM
  // (removeChild) — there is no "focused-but-hidden" intermediate state
  // for Chromium-headless to race against. See close() below.
  let panelOpen = false;
  // #1616: list of pending one-shot MutationObservers (per-close-invocation)
  // waiting for a row to re-attach so we can land focus on the new instance.
  // Tracked so a follow-up close()/open() can disconnect any stragglers.
  let pendingFocusObservers = [];

  function disconnectFocusObservers() {
    for (var i = 0; i < pendingFocusObservers.length; i++) {
      try { pendingFocusObservers[i].disconnect(); } catch (_) {}
    }
    pendingFocusObservers = [];
  }

  function ensureNodes() {
    if (panel && backdrop) return;
    backdrop = document.createElement('div');
    backdrop.className = 'slide-over-backdrop';
    // #1616: state is data-state="open|closed"; closed nodes are DETACHED
    // from the DOM in close() so panel.hidden never has to be true while
    // anything inside (or the panel itself) holds focus. We keep
    // backdrop.hidden as a defensive fallback for the brief window after
    // ensureNodes() runs before the first open() attaches them.
    backdrop.hidden = true;
    backdrop.setAttribute('data-state', 'closed');
    // Backdrop is decorative — assistive tech should not announce it.
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.addEventListener('click', function () { close(); });

    panel = document.createElement('aside');
    panel.className = 'slide-over-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    // #1168 must-fix #4: a static aria-label="Detail" would override the
    // meaningful <h3 id="slideOverTitle"> (e.g. "Packet ab12cd…", node name)
    // for screen-reader users. Use aria-labelledby so the announced name
    // is the actual title rendered into the panel.
    panel.setAttribute('aria-labelledby', 'slideOverTitle');
    panel.hidden = true;
    panel.setAttribute('data-state', 'closed');
    panel.tabIndex = -1;
    panel.innerHTML =
      '<div class="slide-over-header">' +
        '<h3 class="slide-over-title" id="slideOverTitle"></h3>' +
        '<button type="button" class="slide-over-close" aria-label="Close detail (Esc)" title="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>' +
      '</div>' +
      '<div class="slide-over-content"></div>';
    panel.querySelector('.slide-over-close').addEventListener('mousedown', function (e) {
      // Prevent the X from stealing focus on pointer-press. Without this,
      // Chromium focuses the button on mousedown → close() runs while X has
      // focus → hiding the panel triggers an implicit blur to <body> that
      // races with (and clobbers) our row-focus-restore. With this guard,
      // the originating row keeps focus throughout the click → the post-
      // close rAF restore runs unopposed.
      e.preventDefault();
    });
    panel.querySelector('.slide-over-close').addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      close();
    });
    // Focus trap: keep Tab cycling inside the panel while open.
    panel.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab' || !isOpen()) return;
      const focusables = focusablesIn(panel);
      if (!focusables.length) return;
      const first = focusables[0], last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        try { last.focus(); } catch {}
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        try { first.focus(); } catch {}
      }
    });
    // #1616: do NOT attach panel + backdrop to <body> on ensureNodes().
    // They are appended in open() and removed in close() so the closed
    // state is "not in the DOM" — Chromium-headless cannot land focus on
    // something that isn't there.

    // Single Escape handler shared across all uses.
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen()) {
        // This press is used up: a page under the sheet must not act on it.
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    });

    // #1168 Munger #2: hashchange cleanup. Without this, navigating from
    // /#/packets to /#/nodes via location.hash leaves panel + backdrop +
    // scroll-lock dangling across pages. Registered once with the other
    // singleton listeners.
    //
    // Scope: only close on PAGE-route changes (first hash segment), not
    // on within-page detail navigation. Observers (and others) write
    // /#/observers/<id> when opening a row; that hashchange must NOT
    // close the slide-over we just opened.
    window.addEventListener('hashchange', function (e) {
      if (!isOpen()) return;
      function pageOf(hash) {
        var m = String(hash || '').match(/^#?\/?([^\/?#]+)/);
        return m ? m[1] : '';
      }
      var oldPage = pageOf(e && e.oldURL ? e.oldURL.split('#')[1] || '' : '');
      var newPage = pageOf(e && e.newURL ? e.newURL.split('#')[1] || '' : location.hash);
      if (oldPage !== newPage) close();
    });
  }

  // The controls Tab visits inside `root`, in tab order (table-focus.js).
  function focusablesIn(root) { return window.TableFocus.focusables(root); }

  function shouldUse() {
    return (window.innerWidth || document.documentElement.clientWidth) <= BP;
  }

  function isOpen() {
    // #1616: open state is the panelOpen flag, NOT (!panel.hidden).
    // When closed the panel is DETACHED from <body>, so a `.hidden`
    // check on a node nothing roots to <body> is meaningless.
    return panelOpen;
  }

  function open(opts) {
    // If already open, properly close the prior caller first so its onClose
    // (which clears `selectedKey`/hash state) fires before we replace it.
    if (isOpen()) close();
    ensureNodes();
    opts = opts || {};
    // #1168 Munger #1: bump open sequence so any pending rAF from a
    // prior close() can detect that a newer open has happened and skip
    // its stale focus-restore.
    openSeq++;
    // #1616: a fresh open() invalidates any pending focus-observers
    // from a recent close() — disconnect them so they can't land a
    // stale focus on row A after row B has opened.
    disconnectFocusObservers();
    closeCb = typeof opts.onClose === 'function' ? opts.onClose : null;
    // If the caller passes restoreFocus(), it owns lookup at close-time —
    // useful when the caller re-renders the row table (which would detach
    // any auto-captured prevFocus DOM node).
    prevFocusResolver = typeof opts.restoreFocus === 'function' ? opts.restoreFocus : null;
    // Remember what was focused so we can restore on close.
    prevFocus = (document.activeElement && document.activeElement !== document.body)
      ? document.activeElement : null;
    // #1168 Munger #3: ref-counted scroll-lock — class-based, not value-restore.
    // Survives interleaved lockers (other modals can also acquire/release).
    if (scrollLockToken == null) {
      scrollLockToken = window.__scrollLock.acquire();
    }
    const title = panel.querySelector('.slide-over-title');
    title.textContent = opts.title || 'Detail';
    content = panel.querySelector('.slide-over-content');
    content.innerHTML = '';
    // #1616: ATTACH panel + backdrop now. They were removed (or never
    // appended) by the prior close(). Order matters — backdrop first so
    // it sits beneath the panel in source/paint order.
    if (backdrop.parentNode !== document.body) document.body.appendChild(backdrop);
    if (panel.parentNode !== document.body) document.body.appendChild(panel);
    backdrop.hidden = false;
    panel.hidden = false;
    backdrop.setAttribute('data-state', 'open');
    panel.setAttribute('data-state', 'open');
    panelOpen = true;
    // Focus the close button so Esc/Enter works without an extra tab.
    const x = panel.querySelector('.slide-over-close');
    if (x) try { x.focus(); } catch {}
    return content;
  }

  function close() {
    if (!panel || !panelOpen) return;
    // #1168 Munger #3: release the ref-counted scroll-lock token.
    if (scrollLockToken != null) {
      window.__scrollLock.release(scrollLockToken);
      scrollLockToken = null;
    }
    const cb = closeCb;
    closeCb = null;
    const resolver = prevFocusResolver;
    let toFocus = prevFocus;
    prevFocus = null;
    prevFocusResolver = null;
    const seqAtClose = openSeq;

    // Fire the user's onClose BEFORE we touch focus. Callers typically
    // re-render the originating table inside cb() (e.g. clearing the
    // selected row state), which detaches the originating <tr>; we
    // intentionally re-look-up via the resolver below.
    if (cb) try { cb(); } catch {}

    // Resolve the focus target by DATA-VALUE LOOKUP AT RESTORE TIME.
    // #1616: no captured-element-ref path — if cb() re-rendered the
    // tbody, the captured prevFocus is now an orphaned node detached
    // from the document, and Chromium-headless will silently swallow
    // a .focus() call on it (activeElement falls back to <body>).
    if (resolver) {
      try {
        const resolved = resolver();
        if (resolved) toFocus = resolved;
      } catch (_) {}
    }

    // #1616 (architectural): SYNCHRONOUSLY focus the target row BEFORE
    // the panel/backdrop are detached. This eliminates the
    // focused-but-hidden intermediate state Chromium-headless reasons
    // about non-deterministically. If activeElement is inside the panel
    // when the panel detaches, focus drops to <body>; landing focus on
    // the row first means the detach is a no-op for the active element.
    // The deferred microtask + rAF + observer chain below handles the
    // case where cb() queued an async re-render that detaches this row.
    if (toFocus && typeof toFocus.focus === 'function' && document.body.contains(toFocus)) {
      try { toFocus.focus({ preventScroll: true }); } catch (_) {}
    }

    // DETACH panel + backdrop. After this point, there is no "panel
    // node sitting hidden in the document tree" for Chromium to race
    // a stale blur against.
    panelOpen = false;
    panel.setAttribute('data-state', 'closed');
    backdrop.setAttribute('data-state', 'closed');
    if (content) content.innerHTML = '';
    panel.hidden = true;
    backdrop.hidden = true;
    if (panel.parentNode) panel.parentNode.removeChild(panel);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);

    // If sync focus landed: schedule a microtask re-check. The
    // caller's cb() may have queued an ASYNC re-render (microtask
    // or rAF) that detaches the row AFTER our sync focus() — in that
    // case activeElement falls to <body> AFTER this function returns,
    // and we need a second-pass focus restore. queueMicrotask() runs
    // AFTER any Promise.resolve().then(...) the caller queued from
    // inside cb() (FIFO microtask queue), so re-resolving here picks
    // up the NEW row instance.
    if (!resolver) {
      // No resolver = no second-pass capability; best-effort done.
      return;
    }

    // Always run the deferred re-check pass, even if sync focus
    // appeared to land — it may be on a soon-to-be-detached orphan.
    function deferredRecheck() {
      // Stale guard — newer open() bumped openSeq; bail.
      if (openSeq !== seqAtClose) return;
      // If focus already landed on something non-body that matches
      // the resolver, we're done.
      let fresh = null;
      try { fresh = resolver(); } catch (_) {}
      if (fresh && document.body.contains(fresh)) {
        if (document.activeElement === fresh) return;
        try { fresh.focus({ preventScroll: true }); } catch (_) {}
        if (document.activeElement === fresh) return;
      }
      // Still not landed. Attach a one-shot MutationObserver rooted
      // at document.body — broader than the prior tbody-rooted
      // observer (which fails when the tbody itself is innerHTML-
      // swapped), still bounded by a short timeout below.
      attachBodyObserver();
    }

    function attachBodyObserver() {
      const obs = new MutationObserver(function () {
        if (openSeq !== seqAtClose) {
          obs.disconnect();
          const idx = pendingFocusObservers.indexOf(obs);
          if (idx >= 0) pendingFocusObservers.splice(idx, 1);
          return;
        }
        let target = null;
        try { target = resolver(); } catch (_) {}
        if (!target || !document.body.contains(target)) return;
        try { target.focus({ preventScroll: true }); } catch (_) {}
        if (document.activeElement === target) {
          obs.disconnect();
          const idx = pendingFocusObservers.indexOf(obs);
          if (idx >= 0) pendingFocusObservers.splice(idx, 1);
        }
      });
      // #1616 followup: root = document.body. The prior 'smart' tbody
      // root logic broke when cb() replaced the entire tbody via
      // innerHTML — the observer was watching a node that no longer
      // received the mutation we cared about. document.body is broader
      // but correctly catches the re-attachment in all known callsites
      // (nodes/packets/observers all swap rows under tbody under body).
      obs.observe(document.body, { childList: true, subtree: true });
      pendingFocusObservers.push(obs);
      // Tight timeout — 200ms is enough for any sync or microtask/rAF
      // re-render to commit. Longer (e.g. the prior 2s) creates new
      // races where the observer fires AFTER a subsequent open() and
      // steals focus from row B back to row A.
      setTimeout(function () {
        obs.disconnect();
        const idx = pendingFocusObservers.indexOf(obs);
        if (idx >= 0) pendingFocusObservers.splice(idx, 1);
      }, 200);
    }

    // Step 1: microtask — runs AFTER cb's Promise.resolve().then(...)
    // re-renders, BEFORE next animation frame. Catches the common
    // async-render path.
    queueMicrotask(function () {
      if (openSeq !== seqAtClose) return;
      let fresh = null;
      try { fresh = resolver(); } catch (_) {}
      if (fresh && document.body.contains(fresh)
          && document.activeElement !== fresh) {
        try { fresh.focus({ preventScroll: true }); } catch (_) {}
      }
      // Step 2: rAF — runs after layout commits. Catches re-renders
      // that wait on rAF or that resolve only after style/layout work.
      requestAnimationFrame(deferredRecheck);
    });
  }

  // If the viewport grows past the breakpoint while open, close the slide-over
  // so callers can re-route into the wide-viewport side panel.
  let _resizeT = null;
  window.addEventListener('resize', function () {
    if (!isOpen()) return;
    clearTimeout(_resizeT);
    _resizeT = setTimeout(function () {
      if (isOpen() && !shouldUse()) close();
    }, 120);
  });

  window.SlideOver = { open: open, close: close, isOpen: isOpen, shouldUse: shouldUse, focusables: focusablesIn, BP: BP };
})();


(function () {
  let packets = [];
  let hashIndex = new Map(); // hash → packet group for O(1) dedup

  // #1799 PR #1804 r1 item 9 (adv6): payload-labels.js is loaded
  // synchronously before this script in index.html. A missing module
  // is a packaging bug, not a runtime degradation — fail loud.
  if (typeof window !== 'undefined' && !window.PayloadLabels) {
    throw new Error('packets.js: window.PayloadLabels missing — payload-labels.js failed to load');
  }
  const SHORT_BY_ID = window.PayloadLabels.api
    ? window.PayloadLabels.api.SHORT_BY_ID
    : window.PayloadLabels.SHORT_BY_ID;

  // Resolve observer_id to friendly name from loaded observers list
  function obsName(id) {
    if (!id) return '—';
    const o = observerMap.get(id);
    if (!o) return id;
    return o.iata ? `${o.name} (${o.iata})` : o.name;
  }
  // Compact IATA pill (#1188) — renders next to observer name. Prefers
  // packet.observer_iata (now joined on the server) and falls back to the
  // observer lookup map for callers that haven't been updated yet.
  function obsIataBadge(packet) {
    if (!packet) return '';
    let iata = packet.observer_iata;
    if (!iata) {
      const o = packet.observer_id ? observerMap.get(packet.observer_id) : null;
      iata = o && o.iata;
    }
    return iata ? `<span class="badge-iata">${escapeHtml(iata)}</span>` : '';
  }
  // The packets in a batch of WS messages. A live packet names its observer but
  // not the observer's region, which the API rows carry: add it here, so the
  // region filter tests live rows and an expanded group's header too (#1461).
  function livePackets(msgs) {
    return msgs
      .filter(m => m.type === 'packet' && m.data?.packet)
      .map(m => {
        const p = m.data.packet;
        const o = !p.observer_iata && p.observer_id ? observerMap.get(p.observer_id) : null;
        if (!(o && o.iata)) return p;
        const copy = {...p, observer_iata: o.iata};
        if (liveArrival.has(p)) liveArrival.set(copy, liveArrival.get(p)); // #1920
        return copy;
      });
  }
  // #1913: adds the packet frames of a WS batch to `held`, keeping the newest
  // `max`. Other frame types are not for the list.
  function holdLiveFrames(held, msgs, max) {
    for (const m of msgs) if (m && m.type === 'packet') held.push(m);
    if (held.length > max) held.splice(0, held.length - max);
    return held;
  }
  // #1913: the live packets a list answer does not count yet, so no packet
  // shows twice. `index` maps a hash to the answer's row as drawn (see
  // answerIndex). A flat row (expand=observations) has its observations: the
  // packet's observation id, or else its observer and time, is looked up
  // there. A grouped row only has its newest reception (`latest`): a packet
  // no newer than that is taken as counted. One Map lookup per packet.
  // #1920: with arrivalOf, only a packet that arrived before the answer now
  // shown was handed over (arrivalOf(p) < answers) is compared; one heard
  // after that, or a paused one with no load since, is always kept.
  function dropLiveInAnswer(pkts, index, arrivalOf, answers) {
    return pkts.filter((p) => {
      if (arrivalOf && !(arrivalOf(p) < answers)) return true;
      const row = p && p.hash ? index.get(p.hash) : null;
      if (!row) return true;
      const t = Date.parse(liveReceptionTime(p));
      if (Array.isArray(row.observations)) {
        const oid = frameObservationId(p);
        return !row.observations.some((o) => oid != null ? Number(o.id) === oid
          : String(o.observer_id) === String(p.observer_id) && Date.parse(o.timestamp) === t);
      }
      const latest = Date.parse(row.latest);
      return !(Number.isFinite(t) && Number.isFinite(latest) && t <= latest);
    });
  }
  // #1692: whether a live row belongs in a window of the last `windowMin`
  // minutes. /api/packets selects since= by a packet's first time heard,
  // from memory and from SQLite alike (first_seen > since, as strings), so
  // the live list keeps a row by the same rule: a packet first heard before
  // the window and heard again inside it stays out, as it would on reload.
  function liveInWindow(p, windowMin, nowMs) {
    if (!(windowMin > 0)) return true;
    const t = p.first_seen || p.timestamp;
    return !t || t > new Date(nowMs - windowMin * 60000).toISOString();
  }
  // Plain observer name without the trailing IATA — used when the IATA is
  // rendered separately as a badge (so the cell doesn't show "Name (SJC) SJC").
  function obsNameOnly(id) {
    if (!id) return '—';
    const o = observerMap.get(id);
    if (!o) return id;
    return o.name;
  }
  // Observer name as the table cell shows it: cut to `maxLen` characters
  // unless Full Names is on. Escaped, ready for innerHTML (#217).
  function obsCellName(id, maxLen) {
    const name = obsNameOnly(id);
    return escapeHtml(showFullNames ? name : truncate(name, maxLen));
  }
  // #1189 R1 mesh-operator feedback: in a grouped row the old cell showed ONE
  // observer's IATA + `+N` — operators couldn't tell whether the N additional
  // observers were SAME-region (redundant copies) or CROSS-region (interesting
  // multi-site reception). This helper returns the cell's badge HTML showing
  // the DISTINCT IATA set: `<badge>SJC</badge>` or `<badge>SJC</badge><badge>SFO</badge>+1`
  // (capped at 2 visible, remainder rolled into +N of distinct-region count).
  // Returns '' when no observer in the group carries any IATA.
  //
  // #1189 R2: source of truth is `p.distinct_iatas` from the server
  // (added to /api/packets?groupByHash=true so the default collapsed view
  // works without needing to expand a row). Falls back to walking
  // p._children + observerMap for legacy callers and for client-side groups
  // synthesised by the websocket appender.
  function groupedObserverIataBadgesHtml(p) {
    if (!p) return '';
    const seen = new Set();
    // R2 happy path: server-provided distinct_iatas.
    if (Array.isArray(p.distinct_iatas)) {
      for (const code of p.distinct_iatas) {
        if (code) seen.add(String(code).toUpperCase());
      }
    }
    // Fallback / supplement: walk header + children (covers in-memory groups
    // built client-side from websocket events before any server round-trip).
    if (!seen.size) {
      const pushIata = (rec) => {
        if (!rec) return;
        let iata = rec.observer_iata;
        if (!iata && rec.observer_id) {
          const o = observerMap.get(rec.observer_id);
          iata = o && o.iata;
        }
        if (iata) seen.add(String(iata).toUpperCase());
      };
      pushIata(p);
      if (p._children && p._children.length) {
        for (const c of p._children) pushIata(c);
      }
    }
    if (!seen.size) return '';
    const list = Array.from(seen).sort();
    const visible = list.slice(0, 2);
    const extra = list.length - visible.length;
    let html = visible
      .map(code => `<span class="badge-iata">${escapeHtml(code)}</span>`)
      .join('');
    if (extra > 0) html += ` +${extra}`;
    return html;
  }
  let selectedId = null;
  // #2117: on a phone (the bottom sheet, or the slide-over up to 1023 px) a
  // packet opened from the list has its own history entry, so Back closes
  // it and returns to the list as it was (sheet-history.js). _sheetQuiet:
  // the sheet closes without going Back (another packet replaces it, Back
  // already went, or the page moves on to another route).
  const sheetHistory = window.SheetHistory ? window.SheetHistory.create('packetsSheet') : null;
  let _sheetQuiet = false;
  // Each Back or Forward followed in place: a packet Forward still fetches
  // does not open after a later Back.
  let _sheetMoves = 0;
  function _isColorByHash() { return localStorage.getItem('meshcore-color-packets-by-hash') !== 'false'; }
  function _currentTheme() { return document.documentElement.dataset.theme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
  function _hashStripeStyle(hash) { return _isColorByHash() && hash && window.HashColor ? 'border-left:4px solid ' + HashColor.hashToHsl(hash, _currentTheme()) + ';' : ''; }
  let groupByHash = true;
  let filters = {};
  // Storage can throw (blocked, private mode); the filters then start empty.
  try {
    const o = localStorage.getItem('meshcore-observer-filter'); if (o) filters.observer = o;
    const t = localStorage.getItem('meshcore-type-filter'); if (t) filters.type = t;
  } catch (e) { /* storage unavailable */ }
  // #96 — opt-in "Hide CONTROL packets" display filter, unchecked by default.
  // Excluded from the capped server page and live cache, not deleted from
  // storage. Unchecking refetches them; a pinned hash bypasses exclusions.
  // Saved as '1' or '0' so an explicit unchecked choice survives a reload.
  const PAYLOAD_TYPE_CONTROL = 11;
  const HIDE_CONTROL_KEY = 'meshcore-hide-control';
  // The URL value ('1' or '0') wins over the saved choice; default off.
  function readHideControlPref(urlValue, stored) {
    if (urlValue === '1') return true;
    if (urlValue === '0') return false;
    return stored === '1';
  }
  // The saved choice, or null when storage throws (blocked, private mode).
  function readStoredHideControl() {
    try { return localStorage.getItem(HIDE_CONTROL_KEY); } catch (e) { return null; }
  }
  // Saves the choice; false when storage throws (quota, blocked). Best effort:
  // the checkbox still works for this view.
  function saveHideControlPref(hide) {
    try { localStorage.setItem(HIDE_CONTROL_KEY, hide ? '1' : '0'); return true; } catch (e) { return false; }
  }
  // One pass, order kept; the same array when off (no copy on the default path).
  function filterHiddenControl(list, hide) {
    return hide ? list.filter(p => p.payload_type !== PAYLOAD_TYPE_CONTROL) : list;
  }
  // Live updates carry decoded_json, not the indexed channel_hash column.
  // Match the in-memory server's contract: GRP_TXT only, exact decoded.channel
  // OR enc_<channelHashHex>, even when the payload has a readable channel name.
  // Do not derive a hex value from channelHash: WS decoded_json is raw DB data.
  // REST selection stays authoritative: SQL can select sparse decoded rows
  // using its indexed channel_hash, which the response does not expose.
  function packetMatchesChannel(p, channel) {
    if (!channel) return true;
    if (!p || p.payload_type !== 5) return false;
    const decoded = getParsedDecoded(p);
    if (typeof decoded.channel === 'string' && decoded.channel === channel) return true;
    return channel.startsWith('enc_') && typeof decoded.channelHashHex === 'string' && decoded.channelHashHex !== ''
      && 'enc_' + decoded.channelHashHex === channel;
  }
  function filterChannelPackets(list, channel) {
    return channel ? list.filter(p => packetMatchesChannel(p, channel)) : list;
  }
  // Whether hiding CONTROL is what emptied the list: some CONTROL packet from
  // before the CONTROL pass gets through the filters after it (laterFilters).
  // Called only for an empty list, and runs the CONTROL packets only.
  function controlHidingEmptiedList(beforeHide, laterFilters) {
    const hidden = beforeHide.filter(p => p.payload_type === PAYLOAD_TYPE_CONTROL);
    return hidden.length > 0 && laterFilters(hidden).length > 0;
  }
  // Re-filter immediately, then fetch a full matching page before the cap. The
  // save comes first but cannot stop the filter or the URL update (#211).
  function setHideControl(hide) {
    hideControl = hide;
    if (saveHideControlPref(hide)) savedHideControl = hide;
    updatePacketsUrl();
    renderTableRows();
    loadPackets();
  }
  // hideControl is what this view shows; savedHideControl is the saved choice
  // as far as this page knows (it changes only when a save succeeds).
  // buildPacketsQuery reads both, so a test sandbox that extracts it must
  // declare both (test-issue-121/147-…, test-issue-96-hide-control.js).
  let savedHideControl = readHideControlPref(null, readStoredHideControl());
  let hideControl = savedHideControl;
  // #217: the +N path popover controller while the packets page is up
  // (_wirePathOverflowPopover); declared here so _pktEsc can see it.
  let _pathPopover = null;
  // #217 "Full Names": observer and path hop names untruncated. showFullNames is
  // what this view shows; savedFullNames is the saved browser choice. A
  // ?fullNames=1|0 link changes only the view, never the saved choice, and
  // buildPacketsQuery reads both (like hideControl above).
  function readStoredFullNames() {
    try { return localStorage.getItem('meshcore-full-names') === 'true'; } catch (_) { return false; }
  }
  let savedFullNames = readStoredFullNames();
  let showFullNames = savedFullNames;
  let packetLoadGeneration = 0;
  let wsHandler = null;
  // #990 / #740 M3b: the Area and DAGI member sets, so live packets follow the
  // server's ?area= and DAGI rules (scope-member-filter.js createScopes, #1055
  // M1). Each set is created on its first selection.
  let memberScopes = null;
  // #740 M3b: the server's count of nodes no DAGI filter can include.
  let dagiHidden = 0;
  // #1711: the status line's kind after the last load (null, 'partial',
  // 'busy', 'failed') and the one automatic retry a 429 waits for.
  let loadStatusKind = null;
  let busyRetryTimer = null;
  // #1711: whether a list answer arrived on this visit; the input of
  // the last failed load, so the first live packet after it can redraw the
  // line once (loadFailure.live); and whether "Try again" took the keyboard
  // focus, so the next line (or the table) gets it back.
  let hadAnswer = false;
  let loadFailure = null;
  let focusAfterRetry = false;
  let packetsPaused = false;
  let pauseBuffer = [];
  // #1913: the live packet frames heard while init's first loads (the list
  // and /api/observers) are in flight, or null when not holding. The handler
  // is registered before the loads, so nothing heard in that time is lost.
  // At most LIVE_HOLD_MAX, the newest, as for the pause buffer: a hold lasts
  // as long as the loads, and past the cap the oldest go (they are the first
  // the list would evict, and the next load returns them).
  const LIVE_HOLD_MAX = 2000;
  let liveHeld = null;
  // #1920: init's first loads are in flight: a list answer alone does not
  // end the hold, the observers are needed too (releaseLive).
  let liveInitLoading = false;
  // #1920: the newest list load is still out; a hold ends only without one.
  let listLoadOut = false;
  // #1920: list answers handed over to the live path so far (releaseLive;
  // never reset), the count when each live packet arrived (noteLiveArrival,
  // as it comes, before debouncedOnWS's timer), and the last answer's rows
  // as drawn: hash -> { latest, observations }, kept apart because live
  // packets move a row's latest on. A packet that arrived before the answer
  // now shown was handed over is compared with it where it joins the list
  // (applyLiveBatch), however it waited: held, in the timer, resolving hop
  // names, or paused. answerDrawn: an answer was drawn in this hold.
  let listAnswers = 0;
  const liveArrival = new WeakMap();
  let answerIndex = new Map();
  let answerDrawn = false;
  // #1920 E2E: live batches waiting for their hop names (resolveIncomingHops).
  let liveResolving = 0;
  let observers = [];
  let observerMap = new Map(); // id → observer for O(1) lookups (#383)
  // #1693 — hook set by renderLeft() so loadObservers() can refresh the
  // observer-filter dropdown when observers resolve after the filter UI is
  // already built (decouples observer fetch from row render).
  let _rebuildObserverMenu = null;
  let regionMap = {};
  const TYPE_NAMES = SHORT_BY_ID;
  function typeName(t) { return TYPE_NAMES[t] ?? `Type ${t}`; }

  // Column keys that existed before the Scope column (#1852) — the "known"
  // baseline for a saved array from before packets-visible-cols-known was
  // ever persisted. A key missing from `saved` is only auto-shown if it's
  // ALSO missing from `known`; a pre-existing key missing from `saved`
  // means the user explicitly hid it, and must stay hidden.
  const LEGACY_COL_KEYS = ['region', 'time', 'hash', 'size', 'type', 'observer', 'path', 'rpt', 'details'];

  // Reconcile a saved column-visibility array (#71) against the current
  // COL_DEFS, so a since-added column (e.g. "scope") gets shown by default
  // for returning visitors instead of staying hidden forever — while a
  // column the user explicitly unchecked (present in `known` but absent
  // from `saved`) stays hidden. `known` is the column-key set from the last
  // time prefs were saved; falls back to LEGACY_COL_KEYS when absent
  // (a visitor whose saved prefs predate persisting it at all).
  function reconcileVisibleCols(saved, known, colDefs, defaultHidden) {
    if (!saved) return colDefs.map(c => c.key).filter(k => !defaultHidden.includes(k));
    const knownSet = new Set(known && known.length ? known : LEGACY_COL_KEYS);
    const result = saved.slice();
    for (const c of colDefs) {
      if (knownSet.has(c.key)) continue;
      if (!result.includes(c.key) && !defaultHidden.includes(c.key)) result.push(c.key);
    }
    return result;
  }
  const isMobile = window.innerWidth <= 1024;
  const PACKET_LIMIT = isMobile ? 1000 : 50000;
  // The one place a time-window value (saved choice, link, dropdown) becomes
  // minutes. 0 is All time: only an explicit 0 on desktop. Missing, empty or
  // invalid input must not reach Number(), where '' and null are 0.
  // Mobile has no All time and caps windows above 3 h (#340).
  function normalizeTimeWindow(raw, mobile) {
    var DEFAULT_MIN = 15;
    if (raw === null || raw === undefined) return DEFAULT_MIN;
    if (typeof raw !== 'number' && typeof raw !== 'string') return DEFAULT_MIN;
    if (typeof raw === 'string' && raw.trim() === '') return DEFAULT_MIN;
    var n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return DEFAULT_MIN;
    if (n === 0) return mobile ? DEFAULT_MIN : 0;
    if (mobile && n > 180) return DEFAULT_MIN;
    return n;
  }
  let savedTimeWindowMin = normalizeTimeWindow(localStorage.getItem('meshcore-time-window'), isMobile);
  let totalCount = 0;
  let expandedHashes = new Set();
  // Heuristic names are global prefix guesses. The current APIs combine
  // transmission-level raw_hex/route_type with observation path/direction,
  // so they cannot establish a directly heard relay for receiver narrowing. Canonical
  // resolved_path answers are read per observation/position, NEVER cached
  // under a prefix: another row may resolve that same prefix differently.
  // The cache is bounded: past HOP_CACHE_MAX the oldest entries are evicted
  // (Map keeps insertion order), and destroy() clears it.
  const HOP_CACHE_MAX = 50000;
  let hopNameCache = new Map();
  // #165 — bumped by destroy(). A hop job that started before it (the
  // initial load yields between observer groups) stops instead of writing
  // into the next page's cache.
  let hopCacheGen = 0;
  // #598 — the latest renderDetail() of each panel. A hop redraw scheduled by
  // an earlier render of the same panel (refreshDetailHops) is dropped.
  const detailRenders = new WeakMap();
  function hopCacheHas(k) { return hopNameCache.has(k); }
  function hopCacheGet(k) { return hopNameCache.get(k); }
  function hopCacheSet(k, v) {
    hopNameCache.delete(k); // a rewrite counts as new, for eviction order
    hopNameCache.set(k, v);
    if (hopNameCache.size > HOP_CACHE_MAX) hopNameCache.delete(hopNameCache.keys().next().value);
  }
  let _tableSortInstance = null;
  let _packetSortColumn = null;
  let _packetSortDirection = 'desc';
  let showHexHashes = localStorage.getItem('meshcore-hex-hashes') === 'true';
  // #531: kept so destroy() can unsubscribe; otherwise a region or area
  // change on a later page reloads packets and rewrites that page's URL.
  var _regionChangeHandler = null;
  var _areaChangeHandler = null;
  var _dagiChangeHandler = null;

  var DEFAULT_TIME_WINDOW = 15;

  function buildPacketsQuery(timeWindowMin, regionParam, skipHash) {
    var parts = [];
    if (timeWindowMin !== DEFAULT_TIME_WINDOW) parts.push('timeWindow=' + timeWindowMin);
    if (regionParam) parts.push('region=' + encodeURIComponent(regionParam));
    // #740 M3b: the DAGI link param (also one still waiting for its check).
    var dagi = window.DagiFilter ? window.DagiFilter.hashParam() : '';
    if (dagi) parts.push(dagi);
    if (!skipHash && filters.hash) parts.push('hash=' + encodeURIComponent(filters.hash));
    if (filters.node) parts.push('node=' + encodeURIComponent(filters.node));
    if (filters.observer) parts.push('observer=' + encodeURIComponent(filters.observer));
    if (filters.channel) parts.push('channel=' + encodeURIComponent(filters.channel));
    if (filters._filterExpr) parts.push('filter=' + encodeURIComponent(filters._filterExpr));
    // #1232 "My packets": mine=<pubkey>, and possible=1 while that is on.
    if (filters.mine) {
      parts.push('mine=' + encodeURIComponent(filters.mine));
      if (filters.minePossible) parts.push('possible=1');
    }
    // #96: hideControl=1 while on. Off is the default and is omitted, except
    // while the saved choice is on: an explicit hideControl=0 then stays, so a
    // reload of this URL still shows CONTROL (#211).
    if (hideControl) parts.push('hideControl=1');
    else if (savedHideControl) parts.push('hideControl=0');
    // #217: fullNames=1 while on; an explicit fullNames=0 stays while the saved
    // choice is on, so a reload of this URL shows what the link showed.
    if (showFullNames) parts.push('fullNames=1');
    else if (savedFullNames) parts.push('fullNames=0');
    // Sort state (#749) — encode as 'col[:asc]'; default 'time:desc' is omitted.
    if (_packetSortColumn) {
      var sortDefault = _packetSortColumn === 'time' && _packetSortDirection === 'desc';
      if (!sortDefault && window.URLState) {
        var sortToken = URLState.serializeSort(_packetSortColumn, _packetSortDirection);
        if (sortToken) parts.push('sort=' + encodeURIComponent(sortToken));
      }
    }
    return parts.length ? '?' + parts.join('&') : '';
  }
  window.buildPacketsQuery = buildPacketsQuery;

  // Show the Clear button whenever any filter (URL-backed or not) is active.
  function updateClearFiltersVisibility() {
    var cb = document.getElementById('clearFiltersBtn');
    if (!cb) return;
    var active = !!(filters.hash || filters.node || filters.observer || filters.channel || filters.type || filters._filterExpr || filters.myNodes || filters.mine) || !!RegionFilter.getRegionParam() || savedTimeWindowMin !== DEFAULT_TIME_WINDOW;
    cb.style.display = active ? '' : 'none';
  }

  // #1735: a detail opened from a list row writes ?obs=<the row's
  // observation>, which is not a pick: Copy Link hands out the share link
  // (#812 M4, #1547). The entry's history.state remembers that, so Back,
  // Forward and a reload, which hand an entry's state back, keep both the
  // row's observation and the share link. A pasted ?obs= link has no state
  // and stays a pick.
  // withRowObs: the entry's state with the row mark set to rowObs, or
  // removed (no rowObs); the entry's other keys (packet-path-map.js's
  // modal mark, #180) are kept, and an unchanged state is the same object.
  function withRowObs(state, rowObs) {
    var cur = state && typeof state === 'object' ? state : null;
    var want = rowObs != null && rowObs !== '' ? String(rowObs) : null;
    if ((cur ? cur.packetsRowObs : undefined) === (want === null ? undefined : want)) return state;
    var next = {};
    if (cur) for (var k in cur) if (k !== 'packetsRowObs') next[k] = cur[k];
    if (want !== null) next.packetsRowObs = want;
    return Object.keys(next).length ? next : null;
  }
  // rowObsOf: the observation the entry's state marks as a row open, or null.
  function rowObsOf(state) {
    return state && typeof state === 'object' && typeof state.packetsRowObs === 'string' ? state.packetsRowObs : null;
  }

  // The only writer of the packets list URL #/packets… in packets.js (#147).
  // Filter params come from buildPacketsQuery; the packet-detail params it
  // does not own are added after them: ?obs= (selected observation) while a
  // detail subpath is open, and ?viewPath=1 while the View Path modal is open
  // on that packet (cold-loaded link or the detail's View Path button), so
  // the URL keeps describing what is shown.
  // It writes only while the packets list is the route (#167): not on the
  // standalone #/packet/<id> page (see updatePacketPageUrl) and not after a
  // detail teardown that runs once another page is shown.
  // Other writers of this hash, outside packets.js:
  // - packet-path-map.js dropViewPathParam(): removes only viewPath=1 when
  //   the modal closes; obs and the filter params stay verbatim.
  // - touch-gestures.js row-action overlay: navigates (location.hash) to
  //   #/packets?hash=<hash> or #/packets/<hash>, a new list query or a new
  //   selection. That re-runs init(), whose cold-load call here writes the
  //   restored filters back; the previous packet's ?obs= does not apply.
  // detail (optional): { subpath: '/<hash|id>' or '', obs: id or null,
  // rowObs: obs when it is the list row's, not a pick (#1735) } when the
  // caller changes the selection or closes the detail (Clear Filters,
  // #180); without it the current subpath, ?obs= and the row mark are
  // kept (filter changes, cold load).
  // ownEntry (#2117): the detail opens from the list as a phone's sheet, in
  // a new entry after the list's (SheetHistory.open) instead of in place.
  function updatePacketsUrl(detail, ownEntry) {
    var cur = String(location.hash || '');
    // The packets list route: #/packets, #/packets/…, #/packets?…, or no
    // route at all (the router's default page).
    if (cur !== '' && cur !== '#/' && !/^#\/packets(?:[/?]|$)/.test(cur)) return;
    var qIdx = cur.indexOf('?');
    var curParams = qIdx < 0 ? [] : cur.slice(qIdx + 1).split('&');
    var m = cur.match(/^#\/packets(\/[^?]*)?/);
    var curSubpath = (m && m[1]) || '';
    var subpath = detail ? detail.subpath : curSubpath;
    // Don't double-encode filters.hash when it's already the path segment.
    var skipHash = !!(filters.hash && subpath === '/' + filters.hash);
    var query = buildPacketsQuery(savedTimeWindowMin, RegionFilter.getRegionParam(), skipHash);
    var keep = [];
    if (subpath) {
      if (detail) {
        if (detail.obs) keep.push('obs=' + encodeURIComponent(detail.obs));
      } else {
        keep = curParams.filter(function (p) { return /^obs=./.test(p); });
      }
      // The modal, or its "could not be opened" notice (#978): the link
      // stays shareable and a reload tries again.
      var pathModal = document.getElementById('packetPathModal') || document.getElementById('packetPathLoadError');
      if (pathModal && subpath === '/' + pathModal.dataset.hash) keep.push('viewPath=1');
    }
    if (keep.length) query += (query ? '&' : '?') + keep.join('&');
    // Keeps the entry's history.state: packet-path-map.js marks the entry
    // its modal opened on there (#180). A selection sets or clears the row
    // mark (#1735).
    var state = detail ? withRowObs(history.state, subpath && detail.obs ? detail.rowObs : null) : history.state;
    if (ownEntry && sheetHistory) sheetHistory.open('#/packets' + subpath + query, state);
    else history.replaceState(state, '', '#/packets' + subpath + query);
    updateClearFiltersVisibility();
  }

  // The standalone page's URL, #/packet/<id>?obs=<id> (#167): the router
  // strips the query before resolving the route, and the page reads ?obs=
  // back on load. Writes only on that route; other params stay verbatim.
  function updatePacketPageUrl(obs) {
    var m = String(location.hash || '').match(/^(#\/packet\/[^?]+)(?:\?(.*))?$/);
    if (!m) return;
    var params = (m[2] ? m[2].split('&') : []).filter(function (p) { return p && !/^obs=/.test(p); });
    if (obs) params.push('obs=' + encodeURIComponent(obs));
    history.replaceState(null, '', m[1] + (params.length ? '?' + params.join('&') : ''));
  }

  let filtersBuilt = false;
  // #1232 "My packets": the mounted OwnPacketsPicker while the filter bar
  // exists (filters.mine / filters.minePossible mirror its choice for the
  // URL), and whether the rows on screen were filtered by it.
  let minePicker = null;
  let _mineFiltered = false;
  let _renderTimer = null;
  // #1641: an entry a live packet added or moved, for the next render's
  // line-up (_liveTopRow). Bounded: a hidden tab runs no animation frame and
  // so no render; past PACKET_LIMIT the set is dropped (null) and that render
  // lines nothing up, as the packet at the top is likely gone by then.
  function noteLiveMoved(entry) {
    if (_liveMoved && _liveMoved.size < PACKET_LIMIT) _liveMoved.add(entry);
    else _liveMoved = null;
  }
  function scheduleRender() {
    clearTimeout(_renderTimer);
    _renderTimer = setTimeout(() => renderTableRows(), 200);
  }

  // Coalesce WS-triggered renders into one per animation frame (#396).
  // Multiple WS batches arriving within the same frame only trigger a single
  // renderTableRows() call on the next rAF, preventing rapid full rebuilds.
  function scheduleWSRender() {
    _wsRenderDirty = true;
    if (_wsRafId) return;  // already scheduled
    _wsRafId = requestAnimationFrame(function () {
      _wsRafId = null;
      if (_wsRenderDirty) {
        _wsRenderDirty = false;
        // #1596: the redraw replaces every row; a focused row or pill keeps
        // the focus. renderTableRows() runs to its end synchronously (no await).
        const tbody = document.getElementById('pktBody');
        const focus = tbody ? _rowFocus(tbody) : null;
        // #1609: this render keeps a scrolled list's top packet; a filter or
        // sort render that comes before it does not.
        _wsKeepTop = true;
        renderTableRows();
        _wsKeepTop = false;
        if (focus) _restoreRowFocus(tbody, focus);
      }
    });
  }
  const PANEL_WIDTH_KEY = 'meshcore-panel-width';
  const PANEL_CLOSE_HTML = '<button class="panel-close-btn" title="Close detail pane (Esc)"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>';

  // getParsedPath / getParsedDecoded are in shared packet-helpers.js (loaded before this file)
  const getParsedPath = window.getParsedPath;
  const getParsedDecoded = window.getParsedDecoded;

  // --- Virtual scroll state ---
  let VSCROLL_ROW_HEIGHT = 36;    // measured on first render and on layout changes (#1511); fallback 36px
  let _vscrollRowHeightMeasured = false;
  let _rowHeightRaf = null;       // rAF id for a pending row height re-measure (#1511)
  let _topRowRaf = null;          // rAF id for a pending read of the top row (#1511)
  let _vscrollTopRow = 0;         // row at the top of the list at the last render, with the fraction above it (#1511)
  const ROW_HEIGHT_TOLERANCE = 0.5; // px: a re-measure closer than this to the counted height changes nothing (#1511)
  let _vscrollTheadHeight = 40;   // measured dynamically on first render; fallback 40px
  const VSCROLL_BUFFER = 30;      // extra rows above/below viewport
  let _displayPackets = [];       // filtered packets for current view
  let _displayGrouped = false;    // whether _displayPackets is in grouped mode
  let _rowCounts = [];            // per-entry DOM row counts (1 for flat, 1+children for expanded groups)
  let _rowCountsDirty = false;    // set when _rowCounts may be stale (e.g. WS added children) (#410)
  let _cumulativeOffsetsCache = null; // cached cumulative offsets, invalidated on _rowCounts change
  let _lastVisibleStart = -1;     // last rendered start index (for dirty checking)
  let _lastVisibleEnd = -1;       // last rendered end index (for dirty checking)
  let _vsScrollHandler = null;    // scroll listener reference
  let _wsRenderTimer = null;      // debounce timer for WS-triggered renders
  let _wsRafId = null;            // rAF id for coalescing WS-triggered renders (#396)
  let _wsRenderDirty = false;     // dirty flag for rAF render coalescing (#396)
  let _wsKeepTop = false;         // the running renderTableRows() brings live packets in (#1609)
  let _liveTopRows = null;        // the row the last live packet put at the top (#1609)
  let _liveMoved = new Set();     // entries a live packet added or moved since the last render, or null: too many (#1641)
  let _queuedTop = null;          // a line-up queued and not run yet: { entries, offsets, top } (#1621)
  let _observerFilterSet = null;  // cached Set from filters.observer, hoisted above loops (#427)

  // Pure function: calculate visible entry range from scroll state.
  // Extracted for testability (#405, #409).
  function _calcVisibleRange(offsets, entryCount, scrollTop, viewportHeight, rowHeight, theadHeight, buffer) {
    const adjustedScrollTop = Math.max(0, scrollTop - theadHeight);
    const firstDomRow = Math.floor(adjustedScrollTop / rowHeight);
    const visibleDomCount = Math.ceil(viewportHeight / rowHeight);

    // Binary search for first entry whose cumulative offset covers firstDomRow
    let lo = 0, hi = entryCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid + 1] <= firstDomRow) lo = mid + 1;
      else hi = mid;
    }
    const firstEntry = lo;

    // Binary search for last visible entry
    const lastDomRow = firstDomRow + visibleDomCount;
    lo = firstEntry; hi = entryCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid + 1] <= lastDomRow) lo = mid + 1;
      else hi = mid;
    }
    const lastEntry = Math.min(lo + 1, entryCount);

    const startIdx = Math.max(0, firstEntry - buffer);
    const endIdx = Math.min(entryCount, lastEntry + buffer);
    return { startIdx, endIdx, firstEntry, lastEntry };
  }

  function closeDetailPanel() {
    // The ≤640 px bottom sheet as well: Escape used to reset only the
    // desktop pane and never closed the sheet (#180).
    var sheet = document.getElementById('mobileDetailSheet');
    if (sheet) sheet.classList.remove('open');
    var panel = document.getElementById('pktRight');
    if (panel) {
      panel.classList.add('empty');
      panel.innerHTML = '<div class="panel-resize-handle" id="pktResizeHandle"></div>' + PANEL_CLOSE_HTML + '<span>Select a packet to view details</span>';
      var layout = panel.closest('.split-layout');
      if (layout) layout.classList.add('detail-collapsed');
      // Re-render only to drop a row's selection highlight (#180: Clear
      // Filters closes the detail and reloads the rows itself).
      var wasSelected = selectedId !== null;
      selectedId = null;
      if (wasSelected) renderTableRows();
    }
  }

  function initPanelResize() {
    const handle = document.getElementById('pktResizeHandle');
    const panel = document.getElementById('pktRight');
    if (!handle || !panel) return;
    // Restore saved width
    const saved = localStorage.getItem(PANEL_WIDTH_KEY);
    if (saved) panel.style.width = saved + 'px';

    let startX, startW;
    function startResize(clientX) {
      startX = clientX;
      startW = panel.offsetWidth;
      handle.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    }
    function doResize(clientX) {
      const w = Math.max(280, Math.min(window.innerWidth * 0.7, startW - (clientX - startX)));
      panel.style.width = w + 'px';
      panel.style.minWidth = w + 'px';
      const left = document.getElementById('pktLeft');
      if (left) {
        const available = left.parentElement.clientWidth - w;
        left.style.width = available + 'px';
      }
    }
    function endResize() {
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      localStorage.setItem(PANEL_WIDTH_KEY, panel.offsetWidth);
      const left = document.getElementById('pktLeft');
      if (left) left.style.width = '';
    }

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      startResize(e.clientX);

      function onMove(e2) { doResize(e2.clientX); }
      function onUp() {
        endResize();
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    handle.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      startResize(e.touches[0].clientX);

      function onTouchMove(e2) {
        if (e2.touches.length !== 1) return;
        e2.preventDefault();
        doResize(e2.touches[0].clientX);
      }
      function onTouchEnd() {
        endResize();
        document.removeEventListener('touchmove', onTouchMove);
        document.removeEventListener('touchend', onTouchEnd);
      }
      document.addEventListener('touchmove', onTouchMove, { passive: false });
      document.addEventListener('touchend', onTouchEnd);
    }, { passive: false });
  }

  // Ensure HopResolver is initialized with the nodes list + observer IATA data.
  // #598 r2 F5 — the catalogue load itself lives in packet-helpers.js
  // (ensureHopCatalogue), so the map page cannot leave this page with a
  // narrower index than a cold visit would build. This wrapper adds only what
  // the packets page needs on top of it.
  async function ensureHopResolver() {
    const ok = await ensureHopCatalogue();
    // #165 (upstream 2099) — seed the lookup resolveHops() needs for the anchor, in case a
    // render gets here before loadObservers() has run.
    if (ok && (!observerMap || !observerMap.size)) {
      const obsList = hopObservers();
      if (obsList.length) observerMap = new Map(obsList.map(o => [o.id, o]));
    }
  }

  // Resolve hop hex prefixes to node names (cached, client-side)
  // #165 (upstream 2099) — the cache key carries the observer, because an ambiguous hop
  // resolves differently depending on who heard it. renderHop() has always
  // looked for this key; nothing ever wrote it.
  // #165 (upstream 2099) — the observer's own position, used as the anchor at the receiving
  // end of the path. The IATA route is dead weight: measured on the live
  // deployment, none of the 42 observers has its code in /api/iata-coords, so
  // nodeInRegion() always returns null. lat/lon is reported directly and works.
  // #165 — /api/observers sends lat/lon as null when no node location is
  // known, and Number(null) is 0. Only a pair of real numbers is an anchor;
  // (0, 0) means "no fix" here, as on the server and in HopResolver.
  function coordOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function observerPosition(observerId) {
    const o = observerId && observerMap ? observerMap.get(observerId) : null;
    const lat = o ? coordOrNull(o.lat) : null;
    const lon = o ? coordOrNull(o.lon) : null;
    if (lat === null || lon === null || (lat === 0 && lon === 0)) return [null, null];
    return [lat, lon];
  }

  // The API returns either JSON text or an array, aligned to this row's
  // path_json. A missing/null/wrong-length answer cannot confer certainty.
  function canonicalPath(p, hops) {
    const rp = p && getResolvedPath(p);
    return Array.isArray(rp) && rp.length === hops.length ? rp : null;
  }

  function canonicalKey(rp, i) {
    return rp && typeof rp[i] === 'string' && rp[i] ? rp[i] : null;
  }

  function hopEntryFor(h, rp, i) {
    const key = canonicalKey(rp, i);
    if (key && window.HopResolver) return HopResolver.serverHopEntry(key);
    return hopCacheGet(h);
  }

  // #1397 M1: the shown observation's firmware score and its link margin
  // (SNR minus the configured SF's threshold, public/link-margin.js). Both are
  // numbers formatted by LinkMargin, never node-controlled text.
  function scoreMarginDetailHtml(score, snr) {
    const LM = window.LinkMargin;
    const margin = LM.marginForSnr(snr);
    const sfNote = margin != null ? ` <span class="text-muted">vs SF${LM.sf()}</span>` : '';
    return `<dt title="Firmware packet score (0-1000) and ${escapeHtml(LM.explain().replace(/^Margin: /, 'link margin: '))}">Score / margin</dt>` +
      `<dd data-testid="detail-score-margin">${LM.formatScore(score)} / ${LM.formatMargin(margin)}${sfNote}</dd>`;
  }

  // An observation owns its canonical path, including when the field is
  // absent. Object-spread alone would inherit the parent packet's certainty.
  function observationPacket(p, o) {
    return clearParsedCache({...p, ...o, resolved_path: o.resolved_path, _isObservation: true});
  }

  // These prefixes are pooled across unrelated paths, not adjacent relays.
  // Resolve singletons without receiver hints rather than inventing route
  // adjacency or using borrowed transmission bytes as observation evidence.
  async function resolveHops(hops) {
    const unknown = hops.filter(h => !hopCacheHas(h));
    if (!unknown.length) return;
    const gen = hopCacheGen;
    await ensureHopResolver();
    if (gen !== hopCacheGen) return;
    for (let i = 0; i < unknown.length; i++) {
      if (i && i % 256 === 0) await new Promise(r => setTimeout(r, 0));
      if (gen !== hopCacheGen) return;
      const h = unknown[i];
      const resolved = HopResolver.resolve([h], null, null, null, null, null) || {};
      const entry = resolved[h] || null;
      hopCacheSet(h, entry);
    }
  }

  // Canonical per-position answers remain observation-owned. Unknown
  // prefixes can share only conservative global guesses, never receiver hints.
  async function resolveHopsForPackets(packets) {
    if (!packets || !packets.length) return;
    const gen = hopCacheGen;
    const unknown = new Set();
    let hasHops = false;
    for (let row = 0; row < packets.length; row++) {
      // Canonical answers no longer pre-parse the full page into a cache.
      // Bound this parse/grouping pass as well as the resolver groups below.
      if (row && row % 2000 === 0) await new Promise(r => setTimeout(r, 0));
      if (gen !== hopCacheGen) return;
      const p = packets[row];
      try {
        const hops = getParsedPath(p), rp = canonicalPath(p, hops);
        if (hops.length) hasHops = true;
        hops.forEach((h, i) => {
          if (canonicalKey(rp, i)) return;
          if (unknown.size < HOP_CACHE_MAX) unknown.add(h);
        });
      } catch {}
    }
    if (!hasHops) return;
    await ensureHopResolver();
    if (gen !== hopCacheGen) return;
    // Bounded prefix set, constant initialization requests, cooperative
    // batches inside resolveHops() and cancellation at every yield.
    await resolveHops([...unknown]);
  }

  /**
   * Prepare node-name lookup for canonical paths. Keep the existing load-hook
   * name, but do NOT populate the prefix cache: certainty is observation-local.
   * Stops at the first path needing lookup rather than rewriting every row.
   */
  async function cacheResolvedPaths(packets) {
    if (!packets || !packets.length) return;
    let needsInit = false;
    for (const p of packets) {
      const rp = getResolvedPath(p);
      if (rp) { needsInit = true; break; }
    }
    if (!needsInit) return;
    await ensureHopResolver();
  }

  // Created on the first selection, so a page with none never needs it.
  function scopes() {
    if (!memberScopes) {
      memberScopes = ScopeMemberFilter.createScopes({
        fetchAllNodes,
        keyOf: p => ScopeMemberFilter.packetSender(p, getParsedDecoded),
      });
    }
    return memberScopes;
  }

  // #990: fetches the selected area's member set once per change of area (a
  // reload with the same area fetches nothing).
  function syncAreaMembers() {
    const key = AreaFilter.getAreaParam();
    if (key || memberScopes) scopes().syncArea(key);
  }

  // #740 M3b: the DAGI selection's member set, keyed on the query the list
  // was fetched with (DagiFilter.queryString()): '' until /api/config/dagi has
  // checked the code, so an unknown or unchecked code is never asked for, and
  // an empty set is a real empty area.
  function syncDagiMembers() {
    const key = window.DagiFilter ? DagiFilter.queryString() : '';
    if (key || memberScopes) scopes().syncDagi(key);
  }

  // Area and DAGI combine as on the server: the sender must be in both.
  function passesMemberFilters(p) {
    return !memberScopes || memberScopes.accepts(p);
  }

  // #740 M3b: with a DAGI filter, only ADVERTs can match (only they name
  // their sender), and nodes with no position are in no area. A pinned hash
  // bypasses the filter (buildPacketsParams), so there is nothing to say.
  function renderDagiNotice() {
    const el = document.getElementById('packetsDagiNotice');
    if (!el) return;
    const on = !filters.hash && !!(window.DagiFilter && DagiFilter.queryString());
    const hidden = on ? DagiFilter.hiddenNotice(dagiHidden) : '';
    const text = on ? ScopeMemberFilter.advertsOnlyNotice({ dagi: true }) + (hidden ? ' ' + hidden : '') : '';
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
  }

  // #1711 — what the line above the table says after a load. A complete
  // answer clears it; a partial one (the server could not read some packets
  // that left its memory, PacketResult.Partial) says so quietly. A first 429
  // waits for Retry-After and tries once by itself; anything else, or a
  // second 429, offers "Try again". Rows of an earlier answer stay on screen,
  // and the text says so. The text never carries the error message: it holds
  // the request path, which on a phone is one unbreakable string.
  const LOAD_PARTIAL_TEXT = 'Some older packets could not be read, so the list may leave some out.';
  const RETRY_AFTER_FALLBACK_S = 5;
  const RETRY_AFTER_CAP_S = 30;
  function packetsRetryDelayMs(raw) {
    let s = RETRY_AFTER_FALLBACK_S;
    if (typeof raw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(raw) && parseFloat(raw) > 0) s = parseFloat(raw);
    return Math.min(s, RETRY_AFTER_CAP_S) * 1000;
  }
  function packetsLoadOutcome(o) {
    const e = o.error;
    if (!e) return o.partial ? { kind: 'partial', text: LOAD_PARTIAL_TEXT } : { kind: null, text: '' };
    const busy = e.status === 429;
    if (busy && !o.autoRetried) {
      const delayMs = packetsRetryDelayMs(e.retryAfter);
      return { kind: 'busy', text: 'The server is busy. Trying again in ' + Math.ceil(delayMs / 1000) + ' s…', delayMs };
    }
    // shownRows: rows on screen when the load failed. hadAnswer: one of
    // them came from a list answer, not only from the live feed. live: live
    // packets have arrived since the failure.
    const why = busy ? ', because the server is busy' : '';
    let text;
    if (o.shownRows && o.hadAnswer) text = 'The list could not be updated' + why + '. It shows the packets loaded before' + (o.live ? ' and new ones as they arrive.' : '.');
    else if (o.shownRows || o.live) text = 'Older packets could not be loaded' + why + '. New ones are shown as they arrive.';
    else text = 'Packets could not be loaded' + why + '.';
    return { kind: 'failed', text, retry: true };
  }
  // The empty table's text. "No packets loaded" only when the failed load is
  // why there is nothing: once live packets are in the list, a client
  // filter that hides them says so as usual.
  function packetsEmptyText(o) {
    if ((o.loadKind === 'failed' || o.loadKind === 'busy') && !o.loaded) return 'No packets loaded';
    if (o.myNodes) return 'No packets from your claimed/favorited nodes';
    if (o.mine) return 'No packets from or to your node';
    if (o.emptiedByControl) return 'No packets found (CONTROL packets are hidden)';
    return 'No packets found';
  }
  // Built with createElement/textContent; the button is the page's usual
  // "Try again" (as #978's notice and the account pages). The element is a
  // role=status live region from the page's first draw, so its role never
  // changes with its text. After "Try again" the focus goes to the new
  // button, or to the table when the list loaded (the button is gone).
  function renderLoadStatus(outcome) {
    loadStatusKind = outcome.kind;
    const el = document.getElementById('packetsLoadStatus');
    if (!el) return;
    // The button may also have the focus when a live packet redraws the line.
    const refocus = (focusAfterRetry || (document.activeElement || {}).id === 'packetsLoadRetry') && outcome.kind !== 'busy';
    if (refocus) focusAfterRetry = false;
    el.textContent = '';
    if (!outcome.kind) {
      el.hidden = true; delete el.dataset.kind;
      const table = refocus && document.getElementById('pktTable');
      if (table) { table.tabIndex = -1; table.focus({ preventScroll: true }); }
      return;
    }
    el.dataset.kind = outcome.kind;
    const text = document.createElement('span');
    text.textContent = outcome.text;
    el.appendChild(text);
    if (outcome.retry) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'packetsLoadRetry';
      btn.className = 'btn btn-secondary';
      btn.textContent = 'Try again';
      btn.addEventListener('click', function () {
        focusAfterRetry = document.activeElement === btn;
        loadFailure = null; // the retry's answer decides the line now
        btn.disabled = true;
        loadPackets();
      });
      el.appendChild(btn);
      el.hidden = false;
      if (refocus) btn.focus();
      return;
    }
    el.hidden = false;
  }

  // #1711: the first live packet after a failed load changes the
  // line once, so it says that new packets are shown; later ones do nothing.
  function noteLiveAfterFailure() {
    loadFailure.live = true;
    renderLoadStatus(packetsLoadOutcome(loadFailure));
  }

  // Incremental path (WS/poll): resolve only remaining heuristic hops.
  // #165 — "already resolved" means resolved for THIS packet's observer. A
  // bare-key check let a second observer reuse the first one's pick.
  function resolveIncomingHops(pkts) {
    return resolveHopsForPackets(pkts);
  }

  function renderHop(h, entry, opts) {
    return HopDisplay.renderHop(h, entry, Object.assign({ hexMode: showHexHashes }, opts || {}));
  }

  // #165 (upstream 2099) — opts.summary renders the list form: names without a badge on every
  // hop, and one indicator for the whole path. A row with five 1-byte hops was
  // five warning triangles, which is noise in a table; the detail pane keeps
  // the per-hop badges, because that is where the question gets answered.
  function renderPath(hops, observerId, opts) {
    if (!hops || !hops.length) return '—';
    // #1633 — render-time filter (default OFF). Applies at every consumer
    // because every site funnels through this function (group header, child
    // observation, packet detail dt/dd, byop overlay).
    var filtered = (typeof window !== 'undefined' && window.MC_filterPathHops)
      ? window.MC_filterPathHops(hops)
      : hops;
    if (!filtered.length) return '— <span class="text-muted" title="All path hops were 1-byte and are hidden by the customizer toggle">(1-byte filtered)</span>';
    // #598 — one inferred entry per hop (HopResolver.inferPath) replaces the
    // per-prefix lookup: a prefix seen twice in one path can be two nodes.
    const entries = opts && opts.entries && opts.entries.length === hops.length ? opts.entries : null;
    const rp = canonicalPath(opts && opts.packet, hops);
    // Filtering returns a subsequence. Retain ORIGINAL hop indices so hiding
    // a 1-byte hop cannot shift another hop onto its canonical answer. This
    // single pass also handles repeated prefixes without indexOf/O(n²).
    const visible = [];
    for (let i = 0, next = 0; i < hops.length && next < filtered.length; i++) {
      if (hops[i] === filtered[next]) { visible.push({ h: hops[i], i }); next++; }
    }
    const arrow = '<span class="arrow">→</span>';
    if (!(opts && opts.summary)) {
      return visible.map(({ h, i }) => renderHop(h, entries ? entries[i] : hopEntryFor(h, rp, i))).join(arrow);
    }

    let uncertain = 0;
    const body = visible.map(({ h, i }) => {
      const entry = hopEntryFor(h, rp, i);
      // A bare heuristic from another observer is not evidence for this row.
      const ownEntry = canonicalKey(rp, i) ? entry : hopCacheGet(h);
      const flag = HopDisplay.conflictBadgeCount(ownEntry) > 1;
      if (flag) uncertain++;
      return renderHop(h, entry, flag ? { badge: false, className: 'hop-uncertain' } : { badge: false });
    }).join(arrow);
    if (!uncertain) return body;
    const label = uncertain + ' of ' + filtered.length + ' hops have more than one candidate';
    // #165 — first, not last: the list's path cell clips overflow, and the
    // long paths that overflow are the ones the warning matters most for.
    const warn = '<span class="hop-path-warn status-warn" title="' + escapeHtml(label) +
      '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg>' +
      uncertain + '</span>';
    return warn + body;
  }

  let directPacketId = null;
  let directPacketHash = null;
  let initGeneration = 0;
  let _docActionHandler = null;
  let _docMenuCloseHandler = null;
  let _docColMenuCloseHandler = null;

  let directObsId = null;
  let directObsFromRow = false;

  // #282 (1): the packets list view's Escape-to-close-the-detail-panel handler.
  // It used to be a fresh `pktEsc` closure registered inside renderLeft(), the
  // same leak class as nodes.js' #259 nodesPanelEsc: renderLeft() runs on every
  // visit to #/packets, so each one stacked another live `keydown` listener on
  // document that destroy() never took off. Module level means a repeat add is
  // a DOM no-op (at most one listener) and destroy() can remove it.
  function _pktEsc(e) {
    if (e.key === 'Escape') {
      // #217: an open +N path popover takes this Escape; the detail panel stays.
      if (_pathPopover && _pathPopover.isOpen()) { _pathPopover.close(); return; }
      // #2117: the phone's sheet on its own entry closes with a Back.
      const sheet = document.getElementById('mobileDetailSheet');
      if (sheet && sheet.classList.contains('open') && sheetHistory && sheetHistory.owns()) { closeMobileSheet(); return; }
      closeDetailPanel();
    }
  }

  // A packet the address names (a link or a reload, and Forward onto a
  // sheet's own entry, #2117) opens in that entry: no new one. ?obs= picks
  // its observation (obsFromRow: the entry opened it from a list row,
  // #1735); expand opens its group in the list, as a link does. move: the
  // Forward this open follows, if any (#2117).
  async function openLinkedPacket(h, obsTarget, obsFromRow, gen, expand, move) {
    const keep = { keepEntry: true };
    try {
      const data = await api(`/packets/${h}`);
      if (gen !== initGeneration || !data?.packet || (move != null && move !== _sheetMoves)) return;
      // Find the matching observation by its unique id
      const obs = obsTarget && data.observations ? data.observations.find(o => String(o.id) === String(obsTarget)) : null;
      if (obs) {
        if (expand) expandedHashes.add(h);
        const obsPacket = {...data.packet, observer_id: obs.observer_id, observer_name: obs.observer_name, snr: obs.snr, rssi: obs.rssi, path_json: obs.path_json, resolved_path: obs.resolved_path, direction: obs.direction, timestamp: obs.timestamp, first_seen: obs.timestamp};
        clearParsedCache(obsPacket);
        selectPacket(obs.id, h, {packet: obsPacket, observations: data.observations}, obs.id, obsFromRow, keep);
      } else {
        selectPacket(data.packet.id, h, data, undefined, undefined, keep);
      }
    } catch {}
  }

  // The sheet is open: the phone's bottom sheet or the slide-over.
  function sheetShown() {
    const sheet = document.getElementById('mobileDetailSheet');
    return !!(sheet && sheet.classList.contains('open')) || !!(window.SlideOver && window.SlideOver.isOpen());
  }

  // Runs fn with the sheet closing quietly: no Back for it (#2117).
  // 'teardown': the page is going, so not even the list's address.
  function quietly(fn, mode) {
    _sheetQuiet = mode || true;
    try { fn(); } finally { _sheetQuiet = false; }
  }

  // The phone's bottom sheet closed by the reader (its close button or
  // handle, Escape). On the sheet's own entry that is Back (#2117), and
  // update() closes the rest on the list entry; otherwise it only closes,
  // as before.
  function closeMobileSheet() {
    const sheet = document.getElementById('mobileDetailSheet');
    if (sheet) sheet.classList.remove('open');
    if (sheetHistory) sheetHistory.close();
  }

  // #2117: Back reached the list entry of the sheet opened from it. The
  // sheet closes in place: the rows, the filters and the place in the list
  // stay, nothing is fetched. The list entry takes the filters of now.
  function closeSheetInPlace() {
    quietly(function () { if (window.SlideOver && window.SlideOver.isOpen()) window.SlideOver.close(); });
    closeDetailPanel();
    selectedObservationId = null;
    updatePacketsUrl({ subpath: '', obs: null });
  }

  // app.js asks this before it would mount the page again (#2117): Back to
  // the list entry of the sheet opened from it closes the sheet, Forward
  // onto the sheet's entry opens it again, both in place. false for
  // anything else: the page is mounted again, as before.
  function update(routeParam) {
    const reached = sheetHistory ? sheetHistory.reached() : null;
    if (reached) _sheetMoves++;
    if (reached === 'back') {
      closeSheetInPlace();
      return true;
    }
    if (reached === 'forward' && routeParam && !routeParam.startsWith('id/') && routeParam.length <= 16) {
      const obs = getHashParams().get('obs');
      openLinkedPacket(routeParam, obs, obs != null && rowObsOf(history.state) === obs, initGeneration, false, _sheetMoves);
      return true;
    }
    return false;
  }

  function removeAllByopOverlays() {
    document.querySelectorAll('.byop-overlay').forEach(function (el) { el.remove(); });
  }

  function bindDocumentHandler(kind, eventName, handler) {
    const prev = kind === 'action'
      ? _docActionHandler
      : kind === 'menu'
        ? _docMenuCloseHandler
        : _docColMenuCloseHandler;
    if (prev) document.removeEventListener(eventName, prev);
    document.addEventListener(eventName, handler);
    if (kind === 'action') _docActionHandler = handler;
    else if (kind === 'menu') _docMenuCloseHandler = handler;
    else _docColMenuCloseHandler = handler;
  }

  function renderTimestampCell(isoString) {
    if (typeof formatTimestampWithTooltip !== 'function' || typeof getTimestampMode !== 'function') {
      return escapeHtml(typeof timeAgo === 'function' ? timeAgo(isoString) : '—');
    }
    const f = formatTimestampWithTooltip(isoString, getTimestampMode());
    const warn = f.isFuture
      ? ' <span class="timestamp-future-icon" title="Timestamp is in the future — node clock may be skewed"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span>'
      : '';
    return `<span class="timestamp-text" title="${escapeHtml(f.tooltip)}">${escapeHtml(f.text)}</span>${warn}`;
  }

  async function init(app, routeParam) {
    const gen = ++initGeneration;
    // #1689 r1 (adv #4): subscribe to the customizer hide-1-byte-hops toggle
    // so the packets table re-renders LIVE when operators flip it (the
    // toggle promised "applies everywhere" — without a listener it only
    // took effect on next navigation, which the inline comment lied about).
    // The listener is idempotent via a flag on `window` so re-entering the
    // route doesn't stack handlers.
    if (typeof window !== 'undefined' && !window.__mc_packets_hide1byte_wired) {
      window.__mc_packets_hide1byte_wired = true;
      window.addEventListener('mc-hide-1byte-hops-changed', function () {
        try { renderTableRows(); } catch (e) { console.warn('[packets] hide-1byte re-render failed', e); }
      });
    }
    // Detect route param type: "id/123" for direct packet, short hex for hash, long hex for node
    if (routeParam) {
      if (routeParam.startsWith('id/')) {
        directPacketId = routeParam.slice(3);
      } else if (routeParam.length <= 16) {
        filters.hash = routeParam;
        directPacketHash = routeParam;
      } else {
        filters.node = routeParam;
      }
    }

    // Read URL params (router strips query from routeParam; read from location.hash)
    var _initUrlParams = getHashParams();
    if (_initUrlParams.has('timeWindow')) {
      // A link states its window: 0 is All time on desktop, anything empty or
      // invalid is the default, and mobile limits apply as for a saved value.
      savedTimeWindowMin = normalizeTimeWindow(_initUrlParams.get('timeWindow'), isMobile);
      localStorage.setItem('meshcore-time-window', String(savedTimeWindowMin));
    }
    var _urlHash = _initUrlParams.get('hash');
    if (_urlHash) filters.hash = _urlHash;
    // ?obs=<observation id> on #/packets/<hash> selects that observation in
    // the auto-opened detail below (#147: it used to be parsed from
    // routeParam, which never carries the query).
    directObsId = _initUrlParams.get('obs');
    // #1735: this entry opened that observation from a list row (Back,
    // Forward or a reload hand its state back), so it is not a pick.
    directObsFromRow = directObsId != null && rowObsOf(history.state) === directObsId;
    // Shareable "View Path" link (?viewPath=1) -- packet-path-map.js's
    // "Copy link" button builds #/packets/<hash>?viewPath=1, so a shared
    // link reopens the exact same modal instead of leaving the recipient
    // on the plain packet detail page. Independent of the packets-list
    // rendering below (the modal fetches its own data), so it's safe to
    // fire immediately. restore() skips a history entry whose modal was
    // closed on another page (#180); the cold-load updatePacketsUrl() below
    // then drops ?viewPath=1, as the modal is not open. When
    // packet-path-map.js did not load, a notice says so and offers a retry
    // (#978) instead of dropping the link silently.
    var _urlViewPath = _initUrlParams.get('viewPath');
    if (_urlViewPath === '1') {
      var _viewPathHash = directPacketHash || filters.hash;
      if (_viewPathHash) openViewPath(_viewPathHash, true);
    }
    var _urlNode = _initUrlParams.get('node');
    if (_urlNode) { filters.node = _urlNode; filters.nodeName = _urlNode.slice(0, 8); }
    var _urlObserver = _initUrlParams.get('observer');
    if (_urlObserver) filters.observer = _urlObserver;
    var _urlChannel = _initUrlParams.get('channel');
    if (_urlChannel) filters.channel = _urlChannel;
    var _urlFilterExpr = _initUrlParams.get('filter');
    if (_urlFilterExpr) filters._filterExpr = _urlFilterExpr;
    // #1232 "My packets": the link alone holds it (like ?node=), so a cold
    // #/packets never starts filtered by a choice made elsewhere.
    var _mineChoice = window.OwnPacketsPicker ? OwnPacketsPicker.readChoice(_initUrlParams, null) : { key: null, possible: false };
    filters.mine = _mineChoice.key || undefined;
    filters.minePossible = !!_mineChoice.possible;
    // #96 — ?hideControl=1|0 wins over the saved choice for this view; only
    // the checkbox changes the saved choice.
    var _storedHideControl = readStoredHideControl();
    savedHideControl = readHideControlPref(null, _storedHideControl);
    hideControl = readHideControlPref(_initUrlParams.get('hideControl'), _storedHideControl);
    // #217 — ?fullNames=1|0 wins over the saved choice for this view only.
    savedFullNames = readStoredFullNames();
    var _urlFullNames = _initUrlParams.get('fullNames');
    showFullNames = _urlFullNames === '1' ? true : _urlFullNames === '0' ? false : savedFullNames;
    // #749 — restore sort state from URL (overrides localStorage).
    var _urlSort = _initUrlParams.get('sort');
    if (_urlSort && window.URLState) {
      var _parsed = URLState.parseSort(_urlSort);
      if (_parsed) {
        _packetSortColumn = _parsed.column;
        _packetSortDirection = _parsed.direction;
        // Persist so TableSort init picks it up.
        try { localStorage.setItem('meshcore-packets-sort', JSON.stringify({ column: _parsed.column, direction: _parsed.direction })); } catch {}
      }
    }

    app.innerHTML = `<div class="split-layout detail-collapsed">
      <div class="panel-left" id="pktLeft" aria-live="polite" aria-relevant="additions removals"></div>
      <div class="panel-right empty" id="pktRight" aria-live="polite">
        <div class="panel-resize-handle" id="pktResizeHandle"></div>
        ${PANEL_CLOSE_HTML}
        <span>Select a packet to view details</span>
      </div>
    </div>`;
    initPanelResize();
    document.getElementById('pktRight').addEventListener('click', function(e) {
      if (e.target.closest('.panel-close-btn')) closeDetailPanel();
    });
    // #1913: listen before the loads and hold what is heard until both are
    // in. destroy() takes the handler off; a stale init (the page left or
    // re-entered while loading) never touches it again (#881 F2), and a
    // batch its debounce timer still delivers is dropped by the gen check.
    if (wsHandler) offWS(wsHandler);
    liveHeld = [];
    liveInitLoading = true;
    wsHandler = debouncedOnWS(function (msgs) {
      if (gen !== initGeneration) return;
      if (liveHeld) { holdLiveFrames(liveHeld, msgs, LIVE_HOLD_MAX); return; }
      applyLiveBatch(msgs);
    }, undefined, noteLiveArrival);
    // Event delegation for data-action buttons (pause, Refresh, BYOP). #1946:
    // on before the loads, as the buttons are drawn with the list and the
    // observers can come much later. Paused while the first loads are out,
    // what is heard is held (#1913) and goes to the pause once they are in.
    // destroy() takes it off, and a later init's bind replaces it, so a stale
    // init leaves none behind (#881 F2).
    bindDocumentHandler('action', 'click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'pkt-refresh') loadPackets();
      else if (btn.dataset.action === 'pkt-byop') showBYOP();
      else if (btn.dataset.action === 'pkt-pause') {
        packetsPaused = !packetsPaused;
        // #1920: replayed through the live path, where a waiting packet that
        // a list loaded since its arrival already counts is not merged again.
        const waiting = packetsPaused ? [] : pauseBuffer;
        if (!packetsPaused) pauseBuffer = [];
        syncPauseButton();
        const handler = wsHandler;
        waiting.forEach(msg => { if (handler) handler(msg); });
      }
    });
    // #1692 — parallelize loadObservers + loadPackets. Both hit independent
    // API endpoints (/api/observers, /api/packets) and have no data
    // dependency between the two fetches; only the post-fetch renderLeft()
    // code reads `observers` (for the observer filter dropdown), so awaiting
    // them together rather than in series halves worst-case time-to-first-row
    // on slow links / loaded CI runners without changing render contracts.
    await Promise.all([loadObservers(), loadPackets()]);
    // #881 F2: the page may have been left (destroy) or re-entered while the
    // first fetch was in flight. Everything below registers document/WS
    // listeners that only destroy() takes off, so a stale init must stop here
    // or it leaks them into whichever page is current now.
    if (gen !== initGeneration) return;
    // #1913: the list is drawn (or its failure line) and the observers are
    // known, which the region filter and badge read. The held packets go
    // through the live path now, under the filters, window and pause of now.
    liveInitLoading = false;
    releaseLive();

    // Auto-select packet detail when arriving via hash URL
    if (directPacketHash) {
      const h = directPacketHash;
      const obsTarget = directObsId;
      const obsFromRow = directObsFromRow;
      directPacketHash = null;
      directObsId = null;
      directObsFromRow = false;
      await openLinkedPacket(h, obsTarget, obsFromRow, gen, true);
    }

    if (gen !== initGeneration) return; // the directPacketHash lookup awaited

    // If linked directly to a packet by ID, load its detail and filter list
    if (directPacketId) {
      const pktId = Number(directPacketId);
      directPacketId = null;
      try {
        const data = await api(`/packets/${pktId}`);
        if (gen !== initGeneration) return;
        if (data.packet?.hash) {
          filters.hash = data.packet.hash;
          const hashInput = document.getElementById('fHash');
          if (hashInput) hashInput.value = filters.hash;
          await loadPackets();
        }
        // Show detail in sidebar
        const panel = document.getElementById('pktRight');
        if (panel) {
          panel.classList.remove('empty');
          panel.innerHTML = '<div class="panel-resize-handle" id="pktResizeHandle"></div>' + PANEL_CLOSE_HTML;
          const content = document.createElement('div');
          panel.appendChild(content);
          const pkt = data.packet;
          try {
            await resolveHopsForPackets([pkt]);
          } catch {}
          await renderDetail(content, data);
          initPanelResize();
        }
      } catch {}
    }
  }

  // #1920: live frames wait while any list load is on its way (init's first
  // loads and every loadPackets() after), so an answer cannot replace a
  // packet drawn meanwhile. One hold for all of them, the #1913 one:
  // loadPackets() starts it, and the newest load ends it once its answer
  // (or failure) is drawn; a stale load returns before. It ends only when
  // no load is out (listLoadOut), and during init the observers are awaited
  // too (liveInitLoading). The held frames go through applyLiveBatch under
  // the filters, window and pause of then; there the ones the answer
  // already counts are dropped.
  function holdLive() { if (!liveHeld) liveHeld = []; }
  function releaseLive() {
    if (!liveHeld || liveInitLoading || listLoadOut) return;
    const held = liveHeld;
    liveHeld = null;
    if (answerDrawn) { listAnswers++; answerDrawn = false; }
    if (held.length) applyLiveBatch(held);
  }
  // #1920: stamps a live packet with the answers handed over when it
  // arrived. A replayed one (Resume) keeps its first stamp.
  function noteLiveArrival(msg) {
    const p = msg && msg.type === 'packet' && msg.data ? msg.data.packet : null;
    if (p && typeof p === 'object' && !liveArrival.has(p)) liveArrival.set(p, listAnswers);
  }
  const liveArrivalOf = (p) => liveArrival.get(p);

  // #1920: the pause button as the state is: play, "Resume live updates"
  // and the count of waiting packets while paused; pause otherwise. Drawn
  // with the page too, so a page opened while paused says so.
  function syncPauseButton() {
    const btn = document.getElementById('pktPauseBtn');
    if (!btn) return;
    const label = packetsPaused ? 'Resume live updates' : 'Pause live updates';
    // #1648 M4: Phosphor sprite glyph for play/pause.
    btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + (packetsPaused ? 'ph-play' : 'ph-pause') + '"/></svg>';
    if (packetsPaused && pauseBuffer.length) btn.appendChild(document.createTextNode(' ' + pauseBuffer.length));
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.classList.toggle('active', packetsPaused);
    // #1920: the phone's top-bar mirror (mobile-page-actions.js) follows.
    if (window.MobilePageActions) window.MobilePageActions.follow();
  }

  // A batch of live WS frames for the list: into the pause buffer while
  // paused, otherwise the packets that pass the filters and the time window
  // are merged by hash and drawn on the next frame (#396). Also gets the
  // frames held while init loads (#1913).
  function applyLiveBatch(msgs) {
    if (packetsPaused) {
      // Only packets are replayed on resume, so only packets count in the
      // badge: a #881 moment (or any other frame type) is not a packet.
      pauseBuffer.push(...msgs.filter(m => m && m.type === 'packet'));
      if (pauseBuffer.length > 2000) pauseBuffer = pauseBuffer.slice(-2000);
      syncPauseButton();
      return;
    }
    const newPkts = livePackets(msgs);
    if (!newPkts.length) return;

    // Check if new packets pass current filters
    const filtered = newPkts.filter(p => {
      // When user pinned a hash, accept ONLY that exact packet — bypass all
      // other filters (window/region/type/observer/node).
      if (filters.hash) return p.hash === filters.hash;
      if (!packetMatchesChannel(p, filters.channel)) return false;
      // Excluded live traffic must not consume the bounded matching page.
      if (hideControl && p.payload_type === PAYLOAD_TYPE_CONTROL) return false;
      // Respect time window filter — drop packets outside the selected window
      if (!liveInWindow(p, savedTimeWindowMin, Date.now())) return false;
      if (filters.type) { const types = filters.type.split(',').map(Number); if (!types.includes(p.payload_type)) return false; }
      if (filters.observer) { const obsSet = new Set(filters.observer.split(',')); if (!obsSet.has(p.observer_id) && !(p._children && p._children.some(c => obsSet.has(String(c.observer_id))))) return false; }
      if (RegionFilter.getRegionParam()) {
        const selectedRegions = RegionFilter.getRegionParam().split(',');
        const obs = observerMap.get(p.observer_id);
        if (!obs || !selectedRegions.includes(obs.iata)) return false;
      }
      if (!passesMemberFilters(p)) return false;
      if (filters.node && !(p.decoded_json || '').includes(filters.node)) return false;
      return true;
    });
    if (!filtered.length) return;

    // Resolve any new hops, then update and re-render
    liveResolving++;
    resolveIncomingHops(filtered).then(() => {
      liveResolving--;
      // #1920: a list load started while the hops resolved; its answer will
      // replace the list, so these wait with what that load holds.
      if (liveHeld) { holdLiveFrames(liveHeld, filtered.map(p => ({ type: 'packet', data: { packet: p } })), LIVE_HOLD_MAX); return; }
      // #1920: the packets that arrived before the list answer now shown
      // was handed over, and that it already counts, are not merged again.
      const fresh = dropLiveInAnswer(filtered, answerIndex, liveArrivalOf, listAnswers);
      // The channel or area may change while hop initialization is in
      // flight. Do not let stale updates occupy the new bounded matching page.
      const accepted = filters.hash ? fresh
        : filterChannelPackets(fresh, filters.channel).filter(passesMemberFilters);
      if (!accepted.length) return;
      if (groupByHash) {
        // Update existing groups or create new ones
        for (const p of accepted) {
          const h = p.hash;
          const existing = hashIndex.get(h);
          if (existing) {
            mergeLiveObservation(existing, p);
            noteLiveMoved(existing); // #1641: heard again, it moves to its new time
          } else {
            const newGroup = newLiveGroup(p);
            packets.unshift(newGroup);
            noteLiveMoved(newGroup);
            if (h) hashIndex.set(h, newGroup);
          }
        }
        // Re-sort, then evict oldest beyond the limit
        resortGroupedPackets();
        for (const p of evictOldestGroups(packets, PACKET_LIMIT)) { if (p.hash) hashIndex.delete(p.hash); }
      } else {
        // Flat mode: prepend, then evict oldest beyond the limit
        packets = accepted.concat(packets);
        if (packets.length > PACKET_LIMIT) packets.length = PACKET_LIMIT;
        for (const p of accepted) noteLiveMoved(p); // #1641
      }
      totalCount += accepted.length;
      if (loadFailure && !loadFailure.live) noteLiveAfterFailure();
      // Coalesce WS-triggered renders via rAF (#396)
      scheduleWSRender();
    });
  }

  // Opens the View Path modal (packet-path-map.js) on hash: restore() for a
  // ?viewPath=1 URL, open() for the detail's button. Without the module --
  // its script failed to load -- shows the load-error notice instead (#978).
  function openViewPath(hash, fromUrl) {
    if (!window.PacketPathMap) { showViewPathLoadError(hash); return; }
    if (fromUrl) window.PacketPathMap.restore(hash);
    else window.PacketPathMap.open(hash);
  }

  function removeViewPathLoadError() {
    var el = document.getElementById('packetPathLoadError');
    if (el) el.remove();
  }

  // #978: the View Path modal could not open because packet-path-map.js did
  // not load (a dropped connection on a cold load). Tells the user and keeps
  // ?viewPath=1 while shown (updatePacketsUrl), so "Try again" reloads the
  // page and the reload reopens the modal. A reload, not a script injected
  // from code: index.html's static tags are the only script loaders
  // (docs/browser-dependencies.md). Built with createElement/textContent.
  function showViewPathLoadError(hash) {
    removeViewPathLoadError();
    var overlay = document.createElement('div');
    overlay.id = 'packetPathLoadError';
    overlay.className = 'modal-overlay';
    overlay.dataset.hash = hash;
    var box = document.createElement('div');
    box.className = 'modal packet-path-load-error';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-labelledby', 'packetPathLoadErrorTitle');
    box.setAttribute('aria-describedby', 'packetPathLoadErrorText');
    var title = document.createElement('h3');
    title.id = 'packetPathLoadErrorTitle';
    title.textContent = 'Relay Path';
    var text = document.createElement('p');
    text.id = 'packetPathLoadErrorText';
    text.textContent = 'The path view could not be opened, because part of the page did not load. Try again reloads the page.';
    var actions = document.createElement('div');
    actions.className = 'packet-path-load-error-actions';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'packetPathLoadRetry';
    retry.className = 'btn btn-primary';
    retry.textContent = 'Try again';
    var dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'btn btn-secondary';
    dismiss.textContent = 'Close';
    function closeNotice() {
      if (!overlay.isConnected) return;
      overlay.remove();
      updatePacketsUrl();
    }
    retry.addEventListener('click', function () { location.reload(); });
    dismiss.addEventListener('click', closeNotice);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeNotice(); });
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeNotice(); } });
    actions.appendChild(retry);
    actions.appendChild(dismiss);
    box.appendChild(title);
    box.appendChild(text);
    box.appendChild(actions);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    retry.focus();
  }

  function destroy() {
    ++packetLoadGeneration;
    ++initGeneration; // invalidates an init() still awaiting its first fetch
    clearTimeout(_renderTimer);
    if (wsHandler) offWS(wsHandler);
    wsHandler = null;
    if (_tableSortInstance) { _tableSortInstance.destroy(); _tableSortInstance = null; }
    // #217: the path popover's document listeners and any open popover.
    if (_pathPopover) _pathPopover.destroy();
    detachVScrollListener();
    clearTimeout(_wsRenderTimer);
    if (_wsRafId) { cancelAnimationFrame(_wsRafId); _wsRafId = null; }
    _wsRenderDirty = false;
    removeViewPathLoadError(); // #978
    clearTimeout(busyRetryTimer); busyRetryTimer = null; // #1711
    loadStatusKind = null;
    hadAnswer = false;
    loadFailure = null;
    focusAfterRetry = false;
    liveHeld = null; // #1913
    liveInitLoading = false;
    listLoadOut = false; // #1920
    answerIndex = new Map();
    answerDrawn = false;
    // #1920: the pause stays on (syncPauseButton draws it next time), but
    // what waited is dropped: the next visit's first load has it.
    pauseBuffer = [];
    _displayPackets = [];
    _rowCounts = [];
    _rowCountsDirty = false;
    _cumulativeOffsetsCache = null;
    _observerFilterSet = null;
    _lastVisibleStart = -1;
    _lastVisibleEnd = -1;
    _vscrollTopRow = 0;              // #1511: the next visit opens at the top
    _unwatchPathColumnWidth();       // #1608
    _liveTopRows = null;             // #1609
    _queuedTop = null;               // #1621
    _liveMoved = new Set();          // #1641
    if (_docActionHandler) { document.removeEventListener('click', _docActionHandler); _docActionHandler = null; }
    if (_docMenuCloseHandler) { document.removeEventListener('click', _docMenuCloseHandler); _docMenuCloseHandler = null; }
    if (_docColMenuCloseHandler) { document.removeEventListener('click', _docColMenuCloseHandler); _docColMenuCloseHandler = null; }
    // #995: the saved-filters menu's outside-click listener on document.
    if (window.FilterUX && typeof window.FilterUX.destroy === 'function') window.FilterUX.destroy();
    // #282 (1): drop the module-level Escape handler so a destroyed packets page
    // leaves no live document keydown listener (and never stacks across visits).
    document.removeEventListener('keydown', _pktEsc);
    if (_regionChangeHandler) { RegionFilter.offChange(_regionChangeHandler); _regionChangeHandler = null; }
    if (_areaChangeHandler) { AreaFilter.offChange(_areaChangeHandler); _areaChangeHandler = null; }
    if (_dagiChangeHandler) { DagiFilter.offChange(_dagiChangeHandler); _dagiChangeHandler = null; }
    if (window.DagiFilter) DagiFilter.release(document.getElementById('packetsDagiFilter'));
    memberScopes = null;
    dagiHidden = 0;
    removeAllByopOverlays();
    packets = [];
    hashIndex = new Map();    selectedId = null;
    filtersBuilt = false;
    minePicker = null;
    delete filters.node;
    expandedHashes = new Set();
    hopNameCache = new Map();
    hopCacheGen++;
    totalCount = 0;
    observers = [];
    observerMap = new Map();
    directPacketId = null;
    directPacketHash = null;
    groupByHash = true;
    filters = {};
    regionMap = {};
  }

  async function loadObservers() {
    try {
      const data = await api('/observers', { ttl: CLIENT_TTL.observers });
      observers = data.observers || [];
      observerMap = new Map(observers.map(o => [o.id, o]));
      // #1693 — observers now resolve asynchronously relative to row render.
      // If the filter UI was already built with an empty observer list,
      // re-populate the observer-multi-select dropdown so the filter is
      // usable as soon as observers arrive.
      if (typeof _rebuildObserverMenu === 'function') {
        try { _rebuildObserverMenu(); } catch {}
      }
    } catch {}
  }

  // Build URLSearchParams for /api/packets given UI state. Pure function for
  // testability — returns the params object the next call to /api/packets
  // would use. The hash filter is an exact identifier: when present it
  // suppresses ALL other filters (region, time window, observer, node,
  // channel). The user is asking for THAT packet regardless of saved
  // selections.
  function buildPacketsParams({ filters, hideControl = false, regionParam, areaParam, dagiQuery, windowMin, groupByHash, limit }) {
    const params = new URLSearchParams();
    if (filters.hash) {
      params.set('hash', filters.hash);
      params.set('limit', String(limit));
      if (groupByHash) {
        params.set('groupByHash', 'true');
      } else {
        params.set('expand', 'observations');
      }
      return params;
    }
    if (windowMin > 0) {
      const since = new Date(Date.now() - windowMin * 60000).toISOString();
      params.set('since', since);
    }
    params.set('limit', String(limit));
    if (regionParam) params.set('region', regionParam);
    if (areaParam) params.set('area', areaParam);
    // #740 M3b: DagiFilter.queryString(), "&kommune=0751" once checked.
    if (dagiQuery) new URLSearchParams(dagiQuery).forEach((v, k) => params.set(k, v));
    if (filters.node) params.set('node', filters.node);
    if (filters.observer) params.set('observer', filters.observer);
    if (filters.channel) params.set('channel', filters.channel);
    // Payload types occupy four bits, including currently reserved codes.
    // Complement the inclusion menu and union the optional CONTROL exclusion.
    const selected = filters.type ? new Set(String(filters.type).split(',').map(Number)) : null;
    const excluded = [];
    for (let type = 0; type < 16; type++) {
      if ((selected && !selected.has(type)) || (hideControl && type === PAYLOAD_TYPE_CONTROL)) excluded.push(type);
    }
    if (excluded.length) params.set('excludeTypes', excluded.join(','));
    if (groupByHash) {
      params.set('groupByHash', 'true');
    } else {
      params.set('expand', 'observations');
    }
    return params;
  }

  // #1711: AUTO_RETRY marks the one retry after a 429 (loadPackets is also
  // an event handler, so its argument is otherwise an Event or undefined).
  const AUTO_RETRY = {};
  async function loadPackets(how) {
    const generation = ++packetLoadGeneration;
    holdLive(); // #1920
    listLoadOut = true;
    const autoRetried = how === AUTO_RETRY;
    clearTimeout(busyRetryTimer); busyRetryTimer = null;
    const requestGrouped = groupByHash;
    syncAreaMembers();
    const container = document.getElementById('pktLeft');
    if (container) container.setAttribute('data-loaded', 'false');
    try {
      // savedTimeWindowMin is the normalised window and is kept in step with the
      // dropdown by its change handler. The dropdown itself is not read: before
      // init sets it, it still holds 15, and a window from a link that is not
      // one of its options reads as '' (#559).
      const windowMin = savedTimeWindowMin;
      // #740 M3b: a DAGI code is sent only once /api/config/dagi has checked
      // it (at once with no selection).
      if (window.DagiFilter) {
        await DagiFilter.ready();
        if (generation !== packetLoadGeneration) return;
      }
      syncDagiMembers();
      const params = buildPacketsParams({
        filters,
        hideControl,
        regionParam: RegionFilter.getRegionParam(),
        areaParam: AreaFilter.getAreaParam(),
        dagiQuery: window.DagiFilter ? DagiFilter.queryString() : '',
        windowMin,
        groupByHash,
        limit: PACKET_LIMIT,
      });

      const data = await api('/packets?' + params.toString());
      if (generation !== packetLoadGeneration) return;
      packets = data.packets || [];
      hashIndex = new Map();
      const answered = new Map(); // #1920: answerIndex once drawn
      for (const p of packets) {
        if (!p.hash) continue;
        hashIndex.set(p.hash, p);
        answered.set(p.hash, { latest: p.latest, observations: p.observations });
      }
      totalCount = data.total || packets.length;
      dagiHidden = data.dagi ? Number(data.dagi.unpositionedHidden) || 0 : 0;
      const partial = data.partial === true;

      // When ungrouped, flatten observations inline (single API call, no N+1)
      if (!requestGrouped) {
        const flat = [];
        for (const p of packets) {
          if (p.observations && p.observations.length > 1) {
            for (const o of p.observations) {
              flat.push(observationPacket({...p, observations: undefined}, o));
            }
          } else {
            flat.push(p);
          }
        }
        packets = flat;
        totalCount = flat.length;
      }

      // #1693 — hop resolution is OFF the critical path. Previously
      // cacheResolvedPaths() + resolveHops() each chained through
      // ensureHopResolver(), which calls api('/observers'). Under the
      // packets-init race (#1692) the observers fetch is still in-flight
      // (parallelised but slow), and the api() in-flight dedupe maps the
      // hop-resolver's /observers call onto the same pending promise.
      // Result: rows can't render until observers resolves, defeating the
      // #1692 parallelisation. Hop *names* are a presentation enhancement
      // (paths render as hex prefixes until names arrive), so resolve them
      // in the background and re-render rows when done.
      const loadedPackets = packets;
      const hopJob = (async () => {
        try {
          await cacheResolvedPaths(loadedPackets);
          if (generation !== packetLoadGeneration) return;
          await resolveHopsForPackets(loadedPackets);
          // Re-render rows so resolved hop names replace hex prefixes.
          if (generation === packetLoadGeneration && filtersBuilt) renderTableRows();
        } catch (e) {
          console.warn('[packets] background hop resolution failed:', e);
        }
      })();
      // Don't await — let rows render with hex hops, then upgrade in place.
      void hopJob;

      // Restore expanded group children (parallel fetch, Map lookup)
      if (requestGrouped && expandedHashes.size > 0) {
        const expandedArr = [...expandedHashes];
        // Fetch the full packet detail (which includes per-observation rows) for each expanded hash.
        // Previously this used `/packets?hash=X&limit=20` which returned ONE aggregate row, causing
        // every "child" row in the table to carry the parent packet.id instead of unique observation
        // ids — so clicking any child pointed the side pane at the same aggregate. See #866.
        const results = await Promise.all(expandedArr.map(hash => {
          const group = hashIndex.get(hash);
          if (!group) return { hash, group: null, data: null };
          return api(`/packets/${hash}`)
            .then(data => ({ hash, group, data }))
            .catch(() => ({ hash, group, data: null }));
        }));
        if (generation !== packetLoadGeneration) return;
        for (const { hash, group, data } of results) {
          if (!group) {
            expandedHashes.delete(hash);
          } else if (data) {
            const pkt = data.packet || group;
            // Build per-observation children. Spread (pkt, obs) so obs-level fields
            // (id, observer_id/name, path_json, snr/rssi, timestamp, raw_hex) override
            // the aggregate. Each child's `id` is the observation id (unique per observer).
            const obs = data.observations || [];
            if (obs.length) setFetchedChildren(group, pkt, obs);
            else { group._children = [pkt]; group._fetchedData = { packet: pkt, observations: obs }; }
            sortGroupChildren(group);
          }
        }
      }

      sortPacketsArray();
      loadStatusKind = null; // before the rows: the empty-list text reads it
      hadAnswer = true;
      loadFailure = null;
      renderLeft();
      renderDagiNotice();
      renderLoadStatus(packetsLoadOutcome({ error: null, partial }));
      // #1920: the answer is drawn; what arrived before it is handed over
      // (releaseLive) is compared with it.
      answerIndex = answered;
      answerDrawn = true;
      listLoadOut = false;
      releaseLive();
    } catch (e) {
      if (generation !== packetLoadGeneration) return;
      console.error('Failed to load packets:', e);
      // #1711: the rows shown stay (a filter change that fails keeps the
      // last answer); a first load draws the page around an empty table, so
      // the filters and the message are there to try again from.
      const failure = { error: e, shownRows: filtersBuilt ? packets.length : 0, hadAnswer, autoRetried };
      const outcome = packetsLoadOutcome(failure);
      loadFailure = outcome.kind === 'failed' ? failure : null;
      loadStatusKind = outcome.kind;
      if (!filtersBuilt) { packets = []; hashIndex = new Map(); totalCount = 0; renderLeft(); }
      renderLoadStatus(outcome);
      // #1920: the old rows stay and the held packets join them; this load
      // drew no answer, so they are compared only with one an earlier load
      // of this hold drew (init's, when a later load fails before the
      // observers are in).
      listLoadOut = false;
      releaseLive();
      if (outcome.kind === 'busy') {
        busyRetryTimer = setTimeout(function () {
          busyRetryTimer = null;
          if (generation === packetLoadGeneration) loadPackets(AUTO_RETRY);
        }, outcome.delayMs);
      }
    } finally {
      // Always signal data-loaded — even on error — so E2E tests can proceed.
      var pktContainer = document.getElementById('pktLeft') || document.getElementById('pktBody');
      if (generation === packetLoadGeneration && pktContainer) pktContainer.setAttribute('data-loaded', 'true');
    }
  }

  // #1232 — "My packets": the shared picker (own-packets-picker.js, as on
  // Live). A choice re-filters the rows already loaded: client-side, no
  // refetch and no request per packet. The picker asks the server only
  // per pick (the node's namesakes, and its name when unknown).
  function wireMineFilter() {
    const P = window.OwnPacketsPicker;
    const wrap = document.getElementById('fMineWrap');
    if (!P || !window.OwnPackets || !wrap) return;
    const gen = initGeneration;
    minePicker = P.mount({
      els: {
        wrap: wrap,
        input: document.getElementById('fMine'),
        dropdown: document.getElementById('fMineDropdown'),
        clearBtn: document.getElementById('fMineClear'),
        possibleRow: document.getElementById('fMinePossibleRow'),
        possibleCb: document.getElementById('fMinePossible'),
      },
      classes: { option: 'node-filter-option', active: 'node-filter-active', group: 'mine-filter-group', key: 'mine-filter-key' },
      idPrefix: 'fMineOpt-',
      fetchJson: (url) => fetch(url).then((r) => r.ok ? r.json() : null),
      myNodes: () => (window.MyNodes ? MyNodes.list() : []),
      isAlive: () => gen === initGeneration && filtersBuilt,
      storage: null,
      initial: { key: filters.mine || null, possible: !!filters.minePossible },
      onChange: () => {
        const node = minePicker.node();
        filters.mine = node ? node.public_key : undefined;
        filters.minePossible = minePicker.possible();
        updatePacketsUrl();
        renderTableRows();
      },
    });
  }

  function renderLeft() {
    const el = document.getElementById('pktLeft');
    if (!el) return;

    // Only build the filter bar + table skeleton once; subsequent calls just update rows
    if (filtersBuilt) {
      renderTableRows();
      return;
    }
    filtersBuilt = true;

    el.innerHTML = `
      <div class="page-header">
        <h2>Latest Packets <span class="count">(${totalCount})</span></h2>
        <div>
          <button class="btn-icon" data-action="pkt-refresh" title="Refresh" aria-label="Refresh"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-arrow-clockwise"/></svg></button>
          <button class="btn-icon" id="pktPauseBtn" data-action="pkt-pause" title="Pause live updates" aria-label="Pause live updates"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-pause"/></svg></button>
          <button class="btn-icon" data-action="pkt-byop" title="Bring Your Own Packet" aria-label="Bring Your Own Packet - paste raw packet hex for analysis" aria-haspopup="dialog"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg> BYOP</button>
        </div>
      </div>
      <div class="filter-group pkt-filter-expr" style="flex:1;margin-bottom:8px;position:relative">
        <input type="text" id="packetFilterInput" class="packet-filter-input"
          placeholder='Filter: type == Advert && snr > 5 · payload.name contains "Gilroy"'
          aria-label="Packet filter expression"
          style="width:100%;padding:6px 10px;border:1px solid var(--border);border-radius:6px;font-family:var(--mono);font-size:13px;background:var(--input-bg);color:var(--text)">
        <div id="packetFilterError" style="color:var(--status-red);font-size:11px;margin-top:2px;display:none"></div>
        <div id="packetFilterCount" style="color:var(--text-muted);font-size:11px;margin-top:2px;display:none"></div>
      </div>
      <div class="filter-bar" id="pktFilters">
        <button class="btn filter-toggle-btn" id="filterToggleBtn">Filters ▾</button>
        <!-- #1124 (MAJOR-3) Group 1: Filter input + Clear -->
        <div class="filter-group filter-group-clear">
          <button class="btn btn-clear-filters" id="clearFiltersBtn" title="Clear all filters" style="display:none;font-size:12px;padding:2px 8px;color:var(--text-muted);border:1px solid var(--border);border-radius:4px;background:transparent;cursor:pointer"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg> Clear</button>
        </div>
        <!-- Group 2: Quick filters (hash, node name) -->
        <div class="filter-group filter-group-quick">
          <input type="text" placeholder="Packet hash…" id="fHash" aria-label="Filter by packet hash" title="Filter packets by hex hash prefix">
          <div class="node-filter-wrap" style="position:relative">
            <input type="text" placeholder="Node name…" id="fNode" autocomplete="off" role="combobox" aria-expanded="false" aria-owns="fNodeDropdown" aria-activedescendant="" aria-autocomplete="list" title="Filter packets involving this node (sender or path)">
            <div class="node-filter-dropdown hidden" id="fNodeDropdown" role="listbox"></div>
          </div>
        </div>
        <!-- #1232: "My packets", the shared picker (own-packets-picker.js);
             its option shows once a node is picked. -->
        <div class="filter-group filter-group-mine" id="fMineGroup">
          <div class="node-filter-wrap mine-filter-wrap" id="fMineWrap">
            <input type="text" id="fMine" class="mine-filter-input" placeholder="My packets…" aria-label="My packets" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="fMineDropdown" aria-autocomplete="list" aria-activedescendant="" aria-describedby="fMineDesc" title="Show only the packets your own node sent or received">
            <div class="node-filter-dropdown hidden" id="fMineDropdown" role="listbox" aria-label="Your node"></div>
            <button type="button" id="fMineClear" class="mine-filter-clear" title="Show every packet again" aria-label="Clear My packets" hidden>×</button>
          </div>
          <span id="fMineDesc" class="sr-only">Show only the packets your own node sent or received. Pick it from My Mesh or search by name.</span>
          <span class="mine-filter-possible" id="fMinePossibleRow" hidden>
            <label class="filter-checkbox"><input type="checkbox" id="fMinePossible" aria-describedby="fMineNote"> Include possible direct messages</label>
            <span id="fMineNote" class="mine-filter-note">Direct messages carry only the first byte of each key, which about 1 in 256 nodes share, so those matches are marked “maybe”.</span>
          </span>
        </div>
        <!-- Group 3: Quick toggles (time range, Group by Hash, My Nodes)
             — #1128 Bug 5: placed BEFORE the Observer/Region/Type/Channel
             dropdowns so the most-frequently-used controls sit next to
             the search input where the eye lands first. -->
        <div class="filter-group filter-group-toggles">
          <button class="btn ${groupByHash ? 'active' : ''}" id="fGroup" title="Collapse duplicate observations of the same packet into expandable groups">Group by Hash</button>
          <button class="btn" id="fMyNodes" title="Show only packets from your favorited/claimed nodes"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-star-fill"/></svg> My Nodes</button>
          <label class="filter-checkbox" title="Hide CONTROL packets (node discovery) from the list and from live updates. Nothing is discarded; direct links to a packet still open it."><input type="checkbox" id="fHideControl"${hideControl ? ' checked' : ''}> Hide CONTROL packets</label>
          <select id="fTimeWindow" class="filter-select" aria-label="Time window filter">
            <option value="15">Last 15 min</option>
            <option value="30">Last 30 min</option>
            <option value="60">Last 1 hour</option>
            <option value="180">Last 3 hours</option>
            <option value="360"${isMobile ? ' disabled title="Disabled on mobile to prevent browser crashes"' : ''}>Last 6 hours</option>
            <option value="720"${isMobile ? ' disabled title="Disabled on mobile to prevent browser crashes"' : ''}>Last 12 hours</option>
            <option value="1440"${isMobile ? ' disabled title="Disabled on mobile to prevent browser crashes"' : ''}>Last 24 hours</option>
            ${isMobile ? '' : '<option value="0">All time</option>'}
          </select>
        </div>
        <!-- Group 4: Dropdowns (observers, regions, types, channels) -->
        <div class="filter-group filter-group-dropdowns">
          <div class="multi-select-wrap" id="observerFilterWrap">
            <button class="multi-select-trigger" id="observerTrigger" title="Show only packets seen by selected observer stations">All Observers ▾</button>
            <div class="multi-select-menu" id="observerMenu"></div>
          </div>
          <div id="packetsRegionFilter" class="region-filter-container" style="display:inline-block;vertical-align:middle"></div>
          <div id="packetsAreaFilter" style="display:none;vertical-align:middle"></div>
          <div id="packetsDagiFilter" class="dagi-filter-container" style="display:none;vertical-align:middle"></div>
          <div class="multi-select-wrap" id="typeFilterWrap">
            <button class="multi-select-trigger" id="typeTrigger" title="Filter by packet type">All Types ▾</button>
            <div class="multi-select-menu" id="typeMenu"></div>
          </div>
          <select id="fChannel" class="filter-select" aria-label="Filter by channel" title="Filter Channel Messages (GRP_TXT) by channel">
            <option value="">All Channels</option>
          </select>
        </div>
        <!-- Group 5: Sort + Columns -->
        <div class="filter-group filter-group-sort">
          <select id="fObsSort" aria-label="Observation sort order" title="Controls how observations are ordered within packet groups and which observation appears in the header row. First heard: in the order the observers heard the packet (default). Observer: Groups by observer station, earliest first. Path: Orders by hop count. Time: Orders by observation timestamp.">
            <option value="first-heard">Sort: First heard</option>
            <option value="observer">Sort: Observer</option>
            <option value="path-asc">Sort: Path ↑ (shortest)</option>
            <option value="path-desc">Sort: Path ↓ (longest)</option>
            <option value="chrono-asc">Sort: Time ↑ (earliest)</option>
            <option value="chrono-desc">Sort: Time ↓ (latest)</option>
          </select>
          <span class="sort-help" id="sortHelpIcon" tabindex="0" role="button" aria-label="Sort help">ⓘ</span>
          <div class="col-toggle-wrap">
            <button class="col-toggle-btn" id="colToggleBtn" title="Show/hide table columns">Columns ▾</button>
            <div class="col-toggle-menu" id="colToggleMenu"></div>
          </div>
          <button class="btn btn-icon${showHexHashes ? ' active' : ''}" id="hexHashToggle" title="Show raw hex hash prefixes instead of resolved node names in the path column">Hex Paths</button>
          <button class="btn btn-icon${showFullNames ? ' active' : ''}" id="fullNamesToggle" title="Show node names in full in the Observer and Path columns instead of shortening them" aria-pressed="${showFullNames}">Full Names</button>
        </div>
      </div>
      <div id="packetsDagiNotice" class="dagi-notice" role="status" hidden></div>
      <div id="packetsLoadStatus" class="dagi-notice packets-load-status" role="status" hidden></div>
      <div class="path-symbols-legend-wrapper">${(window.HopDisplay && HopDisplay.renderPathSymbolsLegend) ? HopDisplay.renderPathSymbolsLegend() : ''}</div>
      <div class="table-fluid-wrap"><table class="data-table${showFullNames ? ' pkt-full-names' : ''}" id="pktTable">
        <thead><tr>
          <th scope="col" class="col-expand" data-priority="1"></th><th scope="col" class="col-region" data-sort-key="region" data-priority="3">Region</th><th scope="col" class="col-time" data-sort-key="time" data-type="date" data-priority="1">Time</th><th scope="col" class="col-hash" data-sort-key="hash" data-priority="3">Hash</th><th scope="col" class="col-size" data-sort-key="size" data-type="numeric" data-priority="4">Size</th>
          <th scope="col" class="col-hashsize" data-sort-key="hb" data-type="numeric" data-priority="5">HB</th>
          <th scope="col" class="col-type" data-sort-key="type" data-priority="1">Type</th><th scope="col" class="col-scope" data-sort-key="scope" data-priority="4">Scope</th><th scope="col" class="col-observer" data-sort-key="observer" data-priority="3">Observer</th><th scope="col" class="col-path" data-sort-key="path" data-priority="5">Path</th><th scope="col" class="col-rpt" data-sort-key="rpt" data-type="numeric" data-priority="3">Rpt</th><th scope="col" class="col-details" data-priority="1">Details</th>
        </tr></thead>
        <tbody id="pktBody"></tbody>
      </table></div>
    `;
    syncPauseButton(); // #1920: a page opened while paused shows it

    // Init shared RegionFilter component
    RegionFilter.init(document.getElementById('packetsRegionFilter'), { dropdown: true });
    AreaFilter.init(document.getElementById('packetsAreaFilter'));
    // ?region= is already the selection (RegionFilter.syncFromUrl, #531).
    _regionChangeHandler = RegionFilter.onChange(function() { updatePacketsUrl(); loadPackets(); });
    _areaChangeHandler = AreaFilter.onChange(function() { updatePacketsUrl(); loadPackets(); });
    // #740 M3b: a link's DAGI param is already the selection (the router's
    // DagiFilter.syncFromUrl); a pick or a clear reloads the list.
    if (window.DagiFilter) {
      DagiFilter.init(document.getElementById('packetsDagiFilter'));
      _dagiChangeHandler = DagiFilter.onChange(function() { updatePacketsUrl(); loadPackets(); });
    }

    // --- Packet Filter Language ---
    (function() {
      var pfInput = document.getElementById('packetFilterInput');
      var pfError = document.getElementById('packetFilterError');
      var pfCount = document.getElementById('packetFilterCount');
      if (!pfInput || !window.PacketFilter) return;
      // Restore Wireshark filter expression from URL
      if (filters._filterExpr) {
        pfInput.value = filters._filterExpr;
        var _restored = PacketFilter.compile(filters._filterExpr);
        if (!_restored.error) { pfInput.classList.add('filter-active'); filters._packetFilter = _restored.filter; }
      }
      var pfTimer = null;
      pfInput.addEventListener('input', function() {
        clearTimeout(pfTimer);
        pfTimer = setTimeout(function() {
          var expr = pfInput.value.trim();
          if (!expr) {
            pfInput.classList.remove('filter-error', 'filter-active');
            pfError.style.display = 'none';
            pfCount.style.display = 'none';
            filters._packetFilter = null;
            filters._filterExpr = undefined;
            updatePacketsUrl();
            renderTableRows();
            return;
          }
          var compiled = PacketFilter.compile(expr);
          if (compiled.error) {
            pfInput.classList.add('filter-error');
            pfInput.classList.remove('filter-active');
            pfError.textContent = compiled.error;
            pfError.style.display = 'block';
            pfCount.style.display = 'none';
            filters._packetFilter = null;
            filters._filterExpr = undefined;
            updatePacketsUrl();
            renderTableRows();
          } else {
            pfInput.classList.remove('filter-error');
            pfInput.classList.add('filter-active');
            pfError.style.display = 'none';
            filters._packetFilter = compiled.filter;
            filters._filterExpr = expr;
            updatePacketsUrl();
            renderTableRows();
          }
        }, 300);
      });
    })();

    // Wireshark-style filter UX (#966): help popover, autocomplete, right-click
    // context menu, saved-filter dropdown. Idempotent — safe to re-call.
    if (window.FilterUX && typeof window.FilterUX.init === 'function') {
      window.FilterUX.init();
    }
    // #1124 (MAJOR-1): wire the path overflow popover on the table body
    // (#217: per visit, torn down by destroy()).
    _wirePathOverflowPopover();
    _watchPathColumnWidth(); // #1608

    // --- Observer multi-select ---
    const obsMenu = document.getElementById('observerMenu');
    const obsTrigger = document.getElementById('observerTrigger');
    const selectedObservers = new Set(filters.observer ? filters.observer.split(',') : []);
    function buildObserverMenu() {
      const allChecked = selectedObservers.size === 0;
      let html = `<label class="multi-select-item"><input type="checkbox" data-obs-id="__all__" ${allChecked ? 'checked' : ''}> All Observers</label>`;
      if (observers.length === 0) {
        // #1693 — observers fetch may still be in flight (decoupled from
        // packet row render). Show a disabled placeholder until loadObservers
        // resolves and calls _rebuildObserverMenu().
        html += `<label class="multi-select-item" style="opacity:0.6"><input type="checkbox" disabled> Loading observers…</label>`;
      } else {
        for (const o of observers) {
          const checked = selectedObservers.has(String(o.id)) ? 'checked' : '';
          html += `<label class="multi-select-item"><input type="checkbox" data-obs-id="${o.id}" ${checked}> ${escapeHtml(o.name || o.id)}</label>`;
        }
      }
      obsMenu.innerHTML = html;
    }
    // #1693 — expose for loadObservers() to refresh on resolve.
    _rebuildObserverMenu = () => { buildObserverMenu(); updateObsTrigger(); };
    function updateObsTrigger() {
      if (selectedObservers.size === 0 || selectedObservers.size === observers.length) {
        obsTrigger.textContent = 'All Observers ▾';
      } else if (selectedObservers.size === 1) {
        const id = [...selectedObservers][0];
        const o = observerMap.get(id) || observerMap.get(Number(id));
        obsTrigger.textContent = (o ? (o.name || o.id) : id) + ' ▾';
      } else {
        obsTrigger.textContent = selectedObservers.size + ' Observers ▾';
      }
    }
    buildObserverMenu();
    updateObsTrigger();
    obsTrigger.addEventListener('click', (e) => { e.stopPropagation(); obsMenu.classList.toggle('open'); typeMenu.classList.remove('open'); });
    obsMenu.addEventListener('change', (e) => {
      const id = e.target.dataset.obsId;
      if (id === '__all__') {
        selectedObservers.clear();
      } else {
        if (e.target.checked) selectedObservers.add(id); else selectedObservers.delete(id);
      }
      filters.observer = selectedObservers.size > 0 ? [...selectedObservers].join(',') : undefined;
      if (filters.observer) localStorage.setItem('meshcore-observer-filter', filters.observer); else localStorage.removeItem('meshcore-observer-filter');
      buildObserverMenu();
      updateObsTrigger();
      updatePacketsUrl();
      // The observer filter is a SERVER-side filter (buildPacketsParams sends
      // `observer`), so changing it must refetch — the same thing every other
      // server-side filter handler here does (hash, time window, group toggle,
      // myNodes, region, channel, clear-filters). It previously only
      // re-rendered, relying on the client-side re-filter in
      // applyObserverFilter to narrow the already-loaded page. That is exactly
      // the re-filter grouped mode must not do (a grouped row's observer_id is
      // only the representative observer), so without a refetch the filter
      // would silently do nothing in grouped mode until the next page load.
      // Refetching also fixes the converse: unticking back to "All Observers"
      // now restores the wider set instead of leaving the page narrowed.
      loadPackets();
    });

    // --- Type multi-select ---
    const typeMenu = document.getElementById('typeMenu');
    const typeTrigger = document.getElementById('typeTrigger');
    const typeMap = SHORT_BY_ID;
    const selectedTypes = new Set(filters.type ? String(filters.type).split(',') : []);
    function buildTypeMenu() {
      const allChecked = selectedTypes.size === 0;
      let html = `<label class="multi-select-item"><input type="checkbox" data-type-id="__all__" ${allChecked ? 'checked' : ''}> All Types</label>`;
      for (const [k, v] of Object.entries(typeMap)) {
        const checked = selectedTypes.has(k) ? 'checked' : '';
        html += `<label class="multi-select-item"><input type="checkbox" data-type-id="${k}" ${checked}> ${v}</label>`;
      }
      typeMenu.innerHTML = html;
    }
    function updateTypeTrigger() {
      const total = Object.keys(typeMap).length;
      // #1128 (Bug 3): trigger has bounded max-width so long selections like
      // "TRACE,MULTIPART,GRP_TXT" get ellipsised. Always set the full label
      // as the `title` attribute so the user can recover it via tooltip.
      const fullList = [...selectedTypes].map(k => typeMap[k] || k).join(', ');
      if (selectedTypes.size === 0 || selectedTypes.size === total) {
        typeTrigger.textContent = 'All Types ▾';
        typeTrigger.title = 'Filter by packet type';
      } else if (selectedTypes.size === 1) {
        const k = [...selectedTypes][0];
        typeTrigger.textContent = (typeMap[k] || k) + ' ▾';
        typeTrigger.title = 'Selected: ' + fullList;
      } else {
        typeTrigger.textContent = selectedTypes.size + ' Types ▾';
        typeTrigger.title = 'Selected: ' + fullList;
      }
    }
    buildTypeMenu();
    updateTypeTrigger();
    typeTrigger.addEventListener('click', (e) => { e.stopPropagation(); typeMenu.classList.toggle('open'); obsMenu.classList.remove('open'); });
    typeMenu.addEventListener('change', (e) => {
      const id = e.target.dataset.typeId;
      if (id === '__all__') {
        selectedTypes.clear();
      } else {
        if (e.target.checked) selectedTypes.add(id); else selectedTypes.delete(id);
      }
      filters.type = selectedTypes.size > 0 ? [...selectedTypes].join(',') : undefined;
      if (filters.type) localStorage.setItem('meshcore-type-filter', filters.type); else localStorage.removeItem('meshcore-type-filter');
      buildTypeMenu();
      updateTypeTrigger();
      // Type is not in the URL, so leave the hash alone; only refresh the
      // Clear button (#121).
      updateClearFiltersVisibility();
      renderTableRows();
      loadPackets();
    });

    // --- Channel filter (#812) ---
    // Server-side filter: /api/packets?channel=<hash>. Triggers loadPackets()
    // (not just renderTableRows) so the filter applies before pagination.
    const channelSel = document.getElementById('fChannel');
    // #1751: an option's text drops a name's direction marks; its value,
    // which the filter reads back, keeps the exact name.
    const optText = (s) => (typeof stripDirectionMarks === 'function' ? stripDirectionMarks(s) : s);
    if (channelSel) {
      if (filters.channel) {
        // Pre-seed an option so the current filter shows as selected even
        // before the channels list arrives. Replaced when populateChannels resolves.
        const opt = document.createElement('option');
        opt.value = filters.channel;
        opt.textContent = optText(filters.channel);
        opt.selected = true;
        channelSel.appendChild(opt);
      }
      api('/channels').then(data => {
        const channels = (data && data.channels) || [];
        // Build options via DOM API: channel names are network-supplied
        // and must NOT be interpolated into innerHTML (XSS, #812).
        // Sort alphabetically (case-insensitive) for predictable picker order;
        // the API returns last-activity order which is unstable for a dropdown.
        const sorted = channels.slice().sort((a, b) => {
          const an = (a.name || a.hash || '').toLowerCase();
          const bn = (b.name || b.hash || '').toLowerCase();
          return an < bn ? -1 : an > bn ? 1 : 0;
        });
        channelSel.textContent = '';
        const allOpt = document.createElement('option');
        allOpt.value = '';
        allOpt.textContent = 'All Channels';
        channelSel.appendChild(allOpt);
        let matched = false;
        for (const ch of sorted) {
          const v = ch.hash || ch.name || '';
          if (!v) continue;
          const opt = document.createElement('option');
          opt.value = v;
          opt.textContent = optText(ch.name || v);
          if (v === filters.channel) { opt.selected = true; matched = true; }
          channelSel.appendChild(opt);
        }
        // If current filter isn't in the list (encrypted hash, stale, or
        // race with cache), keep it as a selected option so the UI reflects state.
        if (filters.channel && !matched) {
          const opt = document.createElement('option');
          opt.value = filters.channel;
          opt.textContent = optText(filters.channel);
          opt.selected = true;
          channelSel.appendChild(opt);
        }
      }).catch(() => {});
      channelSel.addEventListener('change', (e) => {
        filters.channel = e.target.value || undefined;
        updatePacketsUrl();
        loadPackets();
      });
    }

    // Close multi-select menus on outside click
    bindDocumentHandler('menu', 'click', (e) => {
      const obsWrap = document.getElementById('observerFilterWrap');
      const typeWrap = document.getElementById('typeFilterWrap');
      if (obsWrap && !obsWrap.contains(e.target)) { const m = obsWrap.querySelector('.multi-select-menu'); if (m) m.classList.remove('open'); }
      if (typeWrap && !typeWrap.contains(e.target)) { const m = typeWrap.querySelector('.multi-select-menu'); if (m) m.classList.remove('open'); }
    });

    // Filter toggle button for mobile
    document.getElementById('filterToggleBtn').addEventListener('click', function() {
      const bar = document.getElementById('pktFilters');
      bar.classList.toggle('filters-expanded');
      this.textContent = bar.classList.contains('filters-expanded') ? 'Filters ▴' : 'Filters ▾';
      if (window.MobilePageActions) window.MobilePageActions.follow(); // #1920: the top-bar mirror follows
    });

    // --- Clear filters button ---
    const clearBtn = document.getElementById('clearFiltersBtn');
    if (clearBtn) clearBtn.addEventListener('click', function() {
      // Reset filters object
      filters.hash = undefined;
      filters.node = undefined;
      filters.nodeName = undefined;
      filters.observer = undefined;
      filters.channel = undefined;
      filters.type = undefined;
      filters._filterExpr = undefined;
      filters._packetFilter = null;
      filters.myNodes = false;
      if (minePicker) { minePicker.setPossible(false, true); minePicker.set(null, '', true); }
      filters.mine = undefined;
      filters.minePossible = false;
      _observerFilterSet = null;

      // Clear localStorage filter entries
      localStorage.removeItem('meshcore-observer-filter');
      localStorage.removeItem('meshcore-type-filter');

      // Reset DOM inputs
      document.getElementById('fHash').value = '';
      document.getElementById('fNode').value = '';
      var pfInput = document.getElementById('packetFilterInput');
      if (pfInput) { pfInput.value = ''; pfInput.classList.remove('filter-active', 'filter-error'); }
      var pfError = document.getElementById('packetFilterError');
      if (pfError) pfError.style.display = 'none';
      var pfCount = document.getElementById('packetFilterCount');
      if (pfCount) pfCount.style.display = 'none';
      document.getElementById('fChannel').value = '';
      document.getElementById('fMyNodes').classList.remove('active');

      // Reset observer and type multi-selects (#121): empty the selection
      // Sets, not only the checkboxes, or the next pick adds to the old
      // selection; rebuilding the menus checks "All Observers"/"All Types".
      selectedObservers.clear();
      buildObserverMenu();
      updateObsTrigger();
      selectedTypes.clear();
      buildTypeMenu();
      updateTypeTrigger();

      // Reset time window to default
      savedTimeWindowMin = DEFAULT_TIME_WINDOW;
      var fTW = document.getElementById('fTimeWindow');
      if (fTW) fTW.value = String(DEFAULT_TIME_WINDOW);
      localStorage.removeItem('meshcore-time-window');

      // Reset region filter
      RegionFilter.setSelected([]);

      // Clear also leaves the packet detail (#180): a #/packets/<hash>
      // subpath sets filters.hash again on load, so after Clear the URL is
      // the list and the detail it named is closed.
      selectedObservationId = null;
      // A phone's sheet on its own entry closes with a Back (#2117):
      // update() then writes the cleared list's address on the list entry.
      const wentBack = !!(sheetHistory && sheetHistory.close());
      closeDetailPanel();

      // Update URL and reload
      if (!wentBack) updatePacketsUrl({ subpath: '', obs: null });
      loadPackets();
    });
    // Show clear button if page loaded with active filters (e.g. from URL params)
    updatePacketsUrl();

    // Filter event listeners
    document.getElementById('fHash').value = filters.hash || '';
    document.getElementById('fHash').addEventListener('input', debounce((e) => { filters.hash = e.target.value || undefined; updatePacketsUrl(); loadPackets(); }, 300));

    // Time window dropdown — restore from localStorage and bind change
    const fTimeWindow = document.getElementById('fTimeWindow');
    fTimeWindow.value = String(savedTimeWindowMin);
    fTimeWindow.addEventListener('change', () => {
      savedTimeWindowMin = normalizeTimeWindow(fTimeWindow.value, isMobile);
      localStorage.setItem('meshcore-time-window', String(savedTimeWindowMin));
      updatePacketsUrl();
      loadPackets();
    });

    document.getElementById('fGroup').addEventListener('click', () => { groupByHash = !groupByHash; loadPackets(); });
    document.getElementById('fMyNodes').addEventListener('click', function () {
      filters.myNodes = !filters.myNodes;
      this.classList.toggle('active', filters.myNodes);
      loadPackets();
    });
    // #242 — refill the capped page using server-side exclusions.
    document.getElementById('fHideControl').addEventListener('change', function () { setHideControl(this.checked); });

    // Observation sort dropdown
    const obsSortSel = document.getElementById('fObsSort');
    obsSortSel.value = obsSortMode;
    const sortHelpEl = document.getElementById('sortHelpIcon');
    if (sortHelpEl) {
      const tip = document.createElement('span');
      tip.className = 'sort-help-tip';
      tip.textContent = "Sort controls how observations are ordered within packet groups and which observation appears in the header row.\n\nFirst heard (default) — In the order the observers heard the packet. The header row keeps the observation with the longest path.\nObserver — Groups by observer station, earliest first.\nPath \u2191 — Shortest paths first.\nPath \u2193 — Longest paths first.\nTime \u2191 — Earliest observation first.\nTime \u2193 — Most recent first.";
      sortHelpEl.appendChild(tip);
    }
    obsSortSel.addEventListener('change', async function () {
      obsSortMode = this.value;
      localStorage.setItem('meshcore-obs-sort', obsSortMode);
      // For Path and Time, batch-fetch children for visible groups that don't have them yet
      if (!sortKeepsBestHeader(obsSortMode) && groupByHash) {
        const toFetch = packets.filter(p => p.hash && !p._children && (p.observation_count || 0) > 1);
        if (toFetch.length > 0) {
          const hashes = toFetch.map(p => p.hash);
          try {
            const resp = await fetch('/api/packets/observations', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({hashes})
            });
            if (resp.ok) {
              const data = await resp.json();
              const results = data.results || {};
              for (const p of toFetch) {
                const obs = results[p.hash];
                if (obs && obs.length) setFetchedChildren(p, p, obs);
              }
            }
          } catch {}
        }
      }
      // Re-sort all groups with children, or give a collapsed row under
      // the Observer sort its best observation again (#1517).
      for (const p of packets) refreshGroupHeader(p);
      // Resolve any new hops from updated header paths
      await resolveHopsForPackets(packets);
      renderTableRows();
    });

    // Column visibility toggle (#71)
    const COL_DEFS = [
      { key: 'region', label: 'Region' },
      { key: 'time', label: 'Time' },
      { key: 'hash', label: 'Hash' },
      { key: 'size', label: 'Size' },
      { key: 'type', label: 'Type' },
      { key: 'scope', label: 'Scope' },
      { key: 'observer', label: 'Observer' },
      { key: 'path', label: 'Path' },
      { key: 'rpt', label: 'Rpt' },
      { key: 'details', label: 'Details' },
    ];
    const isNarrow = window.innerWidth <= 640;
    // #1249: observer column must stay visible at narrow widths so the IATA
    // badge (#1188) renders on mobile. Without observer in scope the user
    // can't see who heard the packet at all.
    const defaultHidden = isNarrow ? ['region', 'hash', 'path', 'rpt', 'size', 'scope'] : ['region'];
    let savedCols, knownCols;
    try {
      savedCols = JSON.parse(localStorage.getItem('packets-visible-cols'));
      knownCols = JSON.parse(localStorage.getItem('packets-visible-cols-known'));
    } catch {}
    let visibleCols = reconcileVisibleCols(savedCols, knownCols, COL_DEFS, defaultHidden);
    const colMenu = document.getElementById('colToggleMenu');
    const pktTable = document.getElementById('pktTable');
    function applyColVisibility() {
      COL_DEFS.forEach(c => {
        pktTable.classList.toggle('hide-col-' + c.key, !visibleCols.includes(c.key));
      });
      localStorage.setItem('packets-visible-cols', JSON.stringify(visibleCols));
      localStorage.setItem('packets-visible-cols-known', JSON.stringify(COL_DEFS.map(c => c.key)));
    }
    colMenu.innerHTML = COL_DEFS.map(c =>
      `<label><input type="checkbox" data-col="${c.key}" ${visibleCols.includes(c.key) ? 'checked' : ''}> ${c.label}</label>`
    ).join('');
    colMenu.addEventListener('change', (e) => {
      const cb = e.target;
      const col = cb.dataset.col;
      if (!col) return;
      if (cb.checked) { if (!visibleCols.includes(col)) visibleCols.push(col); }
      else { visibleCols = visibleCols.filter(k => k !== col); }
      applyColVisibility();
      _scheduleRowHeightRemeasure(); // #1511: a column can change the row height
    });
    document.getElementById('colToggleBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      colMenu.classList.toggle('open');
    });
    bindDocumentHandler('colmenu', 'click', () => colMenu.classList.remove('open'));
    applyColVisibility();

    document.getElementById('hexHashToggle').addEventListener('click', function () {
      showHexHashes = !showHexHashes;
      localStorage.setItem('meshcore-hex-hashes', showHexHashes);
      this.classList.toggle('active', showHexHashes);
      renderTableRows();
    });

    document.getElementById('fullNamesToggle').addEventListener('click', function () {
      showFullNames = !showFullNames;
      try { localStorage.setItem('meshcore-full-names', String(showFullNames)); savedFullNames = showFullNames; } catch (_) {}
      this.classList.toggle('active', showFullNames);
      this.setAttribute('aria-pressed', String(showFullNames));
      pktTable.classList.toggle('pkt-full-names', showFullNames);
      updatePacketsUrl();
      // Cells and path overflow depend on the names: rebuild the rows.
      renderTableRows();
    });

    // Node name filter with autocomplete
    const fNode = document.getElementById('fNode');
    const fNodeDrop = document.getElementById('fNodeDropdown');
    fNode.value = filters.nodeName || '';
    let nodeActiveIdx = -1;
    // Bumped per search and on pick, so a slower response for an older query
    // can't replace the list or reopen it after a selection (#595).
    let nodeSearchSeq = 0;
    fNode.addEventListener('input', debounce(async (e) => {
      const q = e.target.value.trim();
      const seq = ++nodeSearchSeq;
      nodeActiveIdx = -1;
      fNode.setAttribute('aria-activedescendant', '');
      if (!q) {
        fNodeDrop.classList.add('hidden');
        fNode.setAttribute('aria-expanded', 'false');
        if (filters.node) { filters.node = undefined; filters.nodeName = undefined; updatePacketsUrl(); loadPackets(); }
        return;
      }
      try {
        const resp = await fetch('/api/nodes/search?q=' + encodeURIComponent(q));
        const data = await resp.json();
        if (seq !== nodeSearchSeq) return;
        const nodes = data.nodes || [];
        if (nodes.length === 0) { fNodeDrop.classList.add('hidden'); fNode.setAttribute('aria-expanded', 'false'); return; }
        fNodeDrop.innerHTML = nodes.map((n, i) =>
          `<div class="node-filter-option" id="fNodeOpt-${i}" role="option" data-key="${n.public_key}" data-name="${escapeHtml(n.name || n.public_key.slice(0,8))}">${escapeHtml(n.name || n.public_key.slice(0,8))} <span style="color:var(--text-muted);font-size:0.8em">${n.public_key.slice(0,8)}</span></div>`
        ).join('');
        fNodeDrop.classList.remove('hidden');
        fNode.setAttribute('aria-expanded', 'true');
        fNodeDrop.querySelectorAll('.node-filter-option').forEach(opt => {
          // mousedown, not click: preventDefault keeps focus in the input, so
          // the blur timer can't hide the list during a slow press (#595).
          opt.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
            selectNodeOption(opt);
          });
        });
      } catch {}
    }, 250));

    function selectNodeOption(opt) {
      nodeSearchSeq++;
      filters.node = opt.dataset.key;
      filters.nodeName = opt.dataset.name;
      fNode.value = opt.dataset.name;
      fNodeDrop.classList.add('hidden');
      fNode.setAttribute('aria-expanded', 'false');
      fNode.setAttribute('aria-activedescendant', '');
      nodeActiveIdx = -1;
      updatePacketsUrl();
      loadPackets();
    }

    fNode.addEventListener('keydown', (e) => {
      const options = fNodeDrop.querySelectorAll('.node-filter-option');
      if (!options.length || fNodeDrop.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        nodeActiveIdx = Math.min(nodeActiveIdx + 1, options.length - 1);
        updateNodeActive(options);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        nodeActiveIdx = Math.max(nodeActiveIdx - 1, 0);
        updateNodeActive(options);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (nodeActiveIdx >= 0 && options[nodeActiveIdx]) selectNodeOption(options[nodeActiveIdx]);
      } else if (e.key === 'Escape') {
        fNodeDrop.classList.add('hidden');
        fNode.setAttribute('aria-expanded', 'false');
        nodeActiveIdx = -1;
      }
    });

    function updateNodeActive(options) {
      options.forEach((o, i) => {
        o.classList.toggle('node-filter-active', i === nodeActiveIdx);
        o.setAttribute('aria-selected', i === nodeActiveIdx ? 'true' : 'false');
      });
      if (nodeActiveIdx >= 0 && options[nodeActiveIdx]) {
        fNode.setAttribute('aria-activedescendant', options[nodeActiveIdx].id);
        options[nodeActiveIdx].scrollIntoView({ block: 'nearest' });
      }
    }

    fNode.addEventListener('blur', () => { setTimeout(() => { fNodeDrop.classList.add('hidden'); fNode.setAttribute('aria-expanded', 'false'); }, 200); });

    wireMineFilter();

    // Delegated click/keyboard handler for table rows
    const pktBody = document.getElementById('pktBody');
    if (pktBody) {
      const handler = (e) => {
        // Let hop links navigate naturally without selecting the row
        if (e.target.closest('[data-hop-link]')) return;
        const row = e.target.closest('tr[data-action]');
        if (!row) return;
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        if (e.type === 'keydown') e.preventDefault();
        const action = row.dataset.action;
        const value = row.dataset.value;
        if (action === 'select') {
          const hash = row.dataset.hash;
          if (hash) selectPacket(null, hash);
          else selectPacket(Number(value));
        }
        else if (action === 'select-observation') {
          const parentHash = row.dataset.parentHash;
          const group = hashIndex.get(parentHash);
          const child = group?._children?.find(c => String(c.id) === String(value));
          if (child) {
            const parentData = group._fetchedData;
            const obsPacket = parentData ? {...parentData.packet, observer_id: child.observer_id, observer_name: child.observer_name, snr: child.snr, rssi: child.rssi, path_json: child.path_json, resolved_path: child.resolved_path, direction: child.direction, timestamp: child.timestamp, first_seen: child.timestamp} : child;
            if (parentData) { clearParsedCache(obsPacket); }
            selectPacket(child.id, parentHash, {packet: obsPacket, observations: parentData?.observations}, child.id);
          }
        }
        else if (action === 'select-hash') pktSelectHash(value, _displayPackets[Number(row.dataset.entryIdx)]);
        else if (action === 'toggle-select') {
          // #1486: pktToggleGroup() already opens the detail panel on EXPAND
          // (via selectPacket()), and must NOT open it on COLLAPSE. The
          // previously-unconditional pktSelectHash() trailing call was both
          // redundant on expand AND reopened the panel the operator had just
          // closed when they clicked the chevron to collapse — drop it.
          pktToggleGroup(value);
        }
      };
      pktBody.addEventListener('click', handler);
      pktBody.addEventListener('keydown', handler);
    }

    // Escape to close packet detail panel. #282 (1): one listener per page, not
    // one per renderLeft() -- _pktEsc is a stable module-level reference, so a
    // repeat add is a DOM no-op, and destroy() takes it off again.
    document.addEventListener('keydown', _pktEsc);

    renderTableRows();
    makeColumnsResizable('#pktTable', 'meshcore-pkt-col-widths');
    // #1056: register fluid-column responsive behavior (drops priority>1 cols
    // when narrow, shows "+N hidden" pill, reveals on click). Idempotent.
    if (window.TableResponsive) {
      var _pktTbl = document.getElementById('pktTable');
      if (_pktTbl) {
        // #1511: hidden or shown columns change the row height.
        _pktTbl.addEventListener('table-columns-changed', _scheduleRowHeightRemeasure);
        window.TableResponsive.register(_pktTbl);
      }
    }

    // Initialize table sorting (virtual scroll — sort data array, not DOM)
    if (window.TableSort) {
      var pktTableEl = document.getElementById('pktTable');
      if (pktTableEl) {
        if (_tableSortInstance) _tableSortInstance.destroy();
        _tableSortInstance = TableSort.init(pktTableEl, {
          defaultColumn: 'time',
          defaultDirection: 'desc',
          storageKey: 'meshcore-packets-sort',
          domReorder: false,
          onSort: function(column, direction) {
            _packetSortColumn = column;
            _packetSortDirection = direction;
            sortPacketsArray();
            renderTableRows();
            updatePacketsUrl();
          }
        });
        // Apply initial sort state from TableSort
        if (_tableSortInstance) {
          var st = _tableSortInstance.getState();
          _packetSortColumn = st.column;
          _packetSortDirection = st.direction;
          sortPacketsArray();
        }
      }
    }
  }

  // #254: mobile-page-actions.js owns the mobile breakpoint and the #1461 #7
  // redirect of a group-row click to select-hash. Without it nothing redirects.
  function groupRowSelectsOnActivate() {
    return !!(window.MobilePageActions && window.MobilePageActions.isMobile());
  }

  // #259: a group expanded on desktop used to keep its child rows after the
  // layout crossed to the mobile mode, where the expand column is hidden and
  // the row only selects — nothing was left to collapse it with (the dead end
  // upstream #1461 #7 describes). The hash stays in expandedHashes, so the
  // children come back on desktop and a phone rotation does not throw the
  // state away; it is only the rendered slice that leaves them out. This also
  // covers the first render at a narrow width, e.g. the #866 deep link
  // #/packets/<hash>?obs=<id>, which expands the hash before any render.
  function groupIsExpandedInView(hash) {
    return expandedHashes.has(hash) && !groupRowSelectsOnActivate();
  }

  // A group row's action and aria-expanded depend on that breakpoint, so a
  // resize that crosses it (e.g. a phone rotating) re-renders the visible rows.
  let _groupRowsSelect = false;
  let _groupRowModeTimer = null;
  function _onGroupRowModeResize() {
    clearTimeout(_groupRowModeTimer);
    _groupRowModeTimer = setTimeout(() => {
      const selects = groupRowSelectsOnActivate();
      if (selects === _groupRowsSelect) return;
      _groupRowsSelect = selects;
      if (!_displayGrouped) return;
      // #259: crossing the breakpoint changes how many DOM rows an expanded
      // group produces, so the cached per-entry counts are stale.
      _invalidateRowCounts();
      _lastVisibleStart = -1;
      _lastVisibleEnd = -1;
      renderVisibleRows();
    }, 150);
  }

  // Build HTML for a single grouped packet row
  function buildGroupRowHtml(p, entryIdx = -1) {
    const isExpanded = groupIsExpandedInView(p.hash);
    let headerObserverId = p.observer_id;
    let headerPacket = p;
    if (_observerFilterSet && p._children?.length) {
      const match = p._children.find(c => _observerFilterSet.has(String(c.observer_id)));
      if (match) {
        headerObserverId = match.observer_id;
        headerPacket = match;
      }
    }
    const groupRegion = headerObserverId ? (observerMap.get(headerObserverId)?.iata || '') : '';
    const groupPath = getParsedPath(headerPacket);
    const groupPathStr = renderPath(groupPath, headerObserverId, { summary: true, packet: headerPacket });
    const groupTypeName = rowTypeName(p.payload_type, getParsedDecoded(p));
    const groupTypeClass = payloadTypeColor(p.payload_type);
    const groupSize = p.raw_hex ? Math.floor(p.raw_hex.length / 2) : 0;
    // #1849: TRACE (payload_type=9) header path bytes are per-hop SNR readings,
    // not truncated hop hashes (see internal/packetpath/route.go PathBytesAreHops).
    // The (>>6)+1 derivation is meaningless for TRACE — render — with a tooltip.
    const _grpIsTrace = p.payload_type === 9;
    // #608: the path-length byte's own offset depends on ITS frame's route,
    // read from p.raw_hex's own header — not p.route_type, which can
    // describe a different observation (StoreTx.RouteType is the
    // first-ingested frame's route; raw_hex and route_type here are paired
    // from that same frame, but rawPathLenByte self-derives either way).
    const groupHashBytes = _grpIsTrace ? '—' : (((rawPathLenByte(p.raw_hex) || 0) >> 6) + 1);
    const _grpHashSizeTitle = _grpIsTrace ? ' title="TRACE path bytes are SNR readings, not hash prefixes — see sidebar decoder for actual hop count"' : '';
    const isSingle = p.count <= 1;
    // Channel color highlighting (#271)
    const _grpDecoded = getParsedDecoded(p) || {};
    const _grpChanStyle = window.ChannelColors ? window.ChannelColors.getRowStyle(_grpDecoded.type || groupTypeName, _grpDecoded.channel) : '';
    const _grpHashStripe = _hashStripeStyle(p.hash);
    const _grpStyle = _grpHashStripe + _grpChanStyle;
    // #189: disclosure caret, right when collapsed and down when expanded, as in
    // channels.js, network-digest.js, analytics.js and route-view.js. The row that
    // toggles reports its state in aria-expanded; a single-observation row cannot
    // expand, so it has neither.
    // #254: under the mobile breakpoint activating a group row selects it (#1461
    // #7, the expand column is hidden there), so the row is select-hash and
    // claims no expanded state.
    const _grpToggles = !isSingle && !groupRowSelectsOnActivate();
    const _grpCaret = isSingle ? '' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-' + (isExpanded ? 'down' : 'right') + '"/></svg>';
    let html = `<tr class="${isSingle ? '' : 'group-header'} ${isExpanded ? 'expanded' : ''}" data-hash="${p.hash}" data-action="${_grpToggles ? 'toggle-select' : 'select-hash'}" data-value="${p.hash}" data-entry-idx="${entryIdx}" tabindex="0" role="row"${_grpToggles ? ' aria-expanded="' + isExpanded + '"' : ''}${_grpStyle ? ' style="' + _grpStyle + '"' : ''}>
          <td class="col-expand" style="text-align:center;cursor:pointer">${_grpCaret}</td>
          <td class="col-region">${groupRegion ? `<span class="badge-region">${escapeHtml(groupRegion)}</span>` : '—'}</td>
          <td class="col-time">${renderTimestampCell(p.latest)}</td>
          <td class="mono col-hash" data-filter-field="hash" data-filter-value="${escapeHtml(p.hash || '')}">${truncate(p.hash || '—', 8)}</td>
          <td class="col-size" data-filter-field="size" data-filter-value="${groupSize || ''}">${groupSize ? groupSize + 'B' : '—'}</td>
          <td class="col-hashsize mono"${_grpHashSizeTitle}>${groupHashBytes}</td>
          <td class="col-type" ${typeCellFilterAttrs(p.payload_type, groupTypeName)}>${p.payload_type != null ? `<span class="badge badge-${groupTypeClass}">${escapeHtml(groupTypeName)}</span>${transportBadge(p.route_type, p.scope_name)}` : '—'}</td>
          <td class="col-scope">${scopeCellHtml(p.route_type, p.scope_name)}</td>
          <td class="col-observer" data-filter-field="observer" data-filter-value="${escapeHtml(obsNameOnly(headerObserverId) || '', true)}">${isSingle ? obsCellName(headerObserverId, 16) + obsIataBadge(p) : obsCellName(headerObserverId, 10) + groupedObserverIataBadgesHtml(p)}</td>
          <td class="col-path"><span class="path-hops">${groupPathStr}</span></td>
          <td class="col-rpt">${p.observation_count > 1 ? '<span class="badge badge-obs" title="Seen ' + p.observation_count + ' times"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-eye"/></svg> ' + p.observation_count + '</span>' : (isSingle ? '' : p.count)}</td>
          <td class="col-details"><span class="col-details-clip">${mineMaybeHtml(p)}${getDetailPreview(getParsedDecoded(p))}</span></td>
        </tr>`;
    if (isExpanded && p._children) {
      let visibleChildren = p._children;
      if (_observerFilterSet) {
        visibleChildren = visibleChildren.filter(c => _observerFilterSet.has(String(c.observer_id)));
      }
      for (const c of visibleChildren) {
        const typeName = rowTypeName(c.payload_type, getParsedDecoded(c));
        const typeClass = payloadTypeColor(c.payload_type);
        const size = c.raw_hex ? Math.floor(c.raw_hex.length / 2) : 0;
        const childPath = getParsedPath(c);
        // #1849: TRACE header path bytes are SNR readings, not hop hashes.
        const _cIsTrace = c.payload_type === 9;
        // #608: a content hash can be heard on several routes (StoreTx.
        // routeMask, cmd/server/store.go), so the group header's p.route_type
        // is the first-ingested frame's route and can disagree with this
        // CHILD observation's own raw_hex. Read the path-length offset from
        // c.raw_hex's own header byte instead.
        const childHashBytes = _cIsTrace
          ? '—'
          : (c.raw_hex
            ? (((rawPathLenByte(c.raw_hex) || 0) >> 6) + 1)
            : (childPath.length > 0 ? childPath[0].length / 2 : 0));
        const _cHashSizeTitle = _cIsTrace ? ' title="TRACE path bytes are SNR readings, not hash prefixes — see sidebar decoder for actual hop count"' : '';
        const childRegion = c.observer_id ? (observerMap.get(c.observer_id)?.iata || '') : '';
        const childPathStr = renderPath(childPath, c.observer_id, { summary: true, packet: c });
        const _childHashStripe = _hashStripeStyle(c.hash || p.hash);
        html += `<tr class="group-child" data-id="${c.id}" data-hash="${c.hash || ''}" data-action="select-observation" data-value="${c.id}" data-parent-hash="${p.hash}" data-entry-idx="${entryIdx}" tabindex="0" role="row"${_childHashStripe ? ' style="' + _childHashStripe + '"' : ''}>
              <td class="col-expand"></td><td class="col-region">${childRegion ? `<span class="badge-region">${escapeHtml(childRegion)}</span>` : '—'}</td>
              <td class="col-time">${renderTimestampCell(c.timestamp)}</td>
              <td class="mono col-hash" data-filter-field="hash" data-filter-value="${escapeHtml(c.hash || '')}">${truncate(c.hash || '', 8)}</td>
              <td class="col-size" data-filter-field="size" data-filter-value="${size || ''}">${size}B</td>
              <td class="col-hashsize mono"${_cHashSizeTitle}>${childHashBytes}</td>
              <td class="col-type" ${typeCellFilterAttrs(c.payload_type, typeName)}><span class="badge badge-${typeClass}">${escapeHtml(typeName)}</span>${transportBadge(c.route_type, c.scope_name)}</td>
              <td class="col-scope">${scopeCellHtml(c.route_type, c.scope_name)}</td>
              <td class="col-observer" data-filter-field="observer" data-filter-value="${escapeHtml(obsNameOnly(c.observer_id) || '', true)}">${obsCellName(c.observer_id, 16)}${obsIataBadge(c)}</td>
              <td class="col-path"><span class="path-hops">${childPathStr}</span></td>
              <td class="col-rpt"></td>
              <td class="col-details"><span class="col-details-clip">${getDetailPreview(getParsedDecoded(c))}</span></td>
            </tr>`;
      }
    }
    return html;
  }

  // #1986: a GRP_DATA row is named by what it holds (public/channel-data.js:
  // Picture, an app name or Channel Data); every other payload type keeps
  // its label. O(blob bytes) per row, on the decoded_json already parsed.
  function rowTypeName(payloadType, decoded) {
    const cd = window.ChannelData;
    return (cd && cd.typeLabel(payloadType, decoded)) || payloadTypeName(payloadType);
  }

  // The Type cell's right-click filter: `data == "Picture"` for channel data,
  // so it narrows to what the cell names; `type == "<label>"` for the rest.
  function typeCellFilterAttrs(payloadType, name) {
    const field = Number(payloadType) === 6 ? 'data' : 'type';
    return `data-filter-field="${field}" data-filter-value="${escapeHtml(name || '')}"`;
  }

  // Build HTML for a single flat (ungrouped) packet row
  // #1232 "My packets", ANDed after the other client-side filters (a
  // pinned hash bypasses it, as it bypasses them). O(rows), O(1) each; the
  // decoded_json parse is cached per row. Marks each kept row's match.
  function applyMineFilter(list, hashOnly) {
    _mineFiltered = !hashOnly && !!(minePicker && minePicker.node());
    return _mineFiltered ? OwnPacketsPicker.filterRows(list, minePicker, getParsedDecoded) : list;
  }

  // #1232: the "maybe" marker on a row kept by a 1-byte (possible) match.
  // It leads the Details cell: the Type cell is too narrow (a DIRECT MSG
  // badge already fills it) and Details stays visible on a phone.
  function mineMaybeHtml(p) {
    return _mineFiltered && p._mineMatch === 'possible' ? OwnPacketsPicker.MAYBE_HTML : '';
  }

  function buildFlatRowHtml(p, entryIdx = -1) {
    const decoded = getParsedDecoded(p) || {};
    const pathHops = getParsedPath(p) || [];
    const region = p.observer_id ? (observerMap.get(p.observer_id)?.iata || '') : '';
    const typeName = rowTypeName(p.payload_type, decoded);
    const typeClass = payloadTypeColor(p.payload_type);
    // Channel color highlighting (#271)
    const _chanStyle = window.ChannelColors ? window.ChannelColors.getRowStyle(decoded.type || typeName, decoded.channel) : '';
    const size = p.raw_hex ? Math.floor(p.raw_hex.length / 2) : 0;
    // #1849: TRACE path bytes = SNR readings, not hop hashes.
    const _flatIsTrace = p.payload_type === 9;
    // #608: offset from p.raw_hex's own header byte (see buildGroupRowHtml).
    const hashBytes = _flatIsTrace ? '—' : (((rawPathLenByte(p.raw_hex) || 0) >> 6) + 1);
    const _flatHashSizeTitle = _flatIsTrace ? ' title="TRACE path bytes are SNR readings, not hash prefixes — see sidebar decoder for actual hop count"' : '';
    const pathStr = renderPath(pathHops, p.observer_id, { summary: true, packet: p });
    const detail = getDetailPreview(decoded);
    const _flatHashStripe = _hashStripeStyle(p.hash);
    const _flatStyle = _flatHashStripe + _chanStyle;
    return `<tr data-id="${p.id}" data-hash="${p.hash || ''}" data-action="select-hash" data-value="${p.hash || p.id}" data-entry-idx="${entryIdx}" tabindex="0" role="row" class="${selectedId === p.id ? 'selected' : ''}"${_flatStyle ? ' style="' + _flatStyle + '"' : ''}>
        <td class="col-expand"></td><td class="col-region">${region ? `<span class="badge-region">${escapeHtml(region)}</span>` : '—'}</td>
        <td class="col-time">${renderTimestampCell(p.timestamp)}</td>
        <td class="mono col-hash" data-filter-field="hash" data-filter-value="${escapeHtml(p.hash || '')}">${truncate(p.hash || String(p.id), 8)}</td>
        <td class="col-size" data-filter-field="size" data-filter-value="${size || ''}">${size}B</td>
        <td class="col-hashsize mono"${_flatHashSizeTitle}>${hashBytes}</td>
        <td class="col-type" ${typeCellFilterAttrs(p.payload_type, typeName)}><span class="badge badge-${typeClass}">${escapeHtml(typeName)}</span>${transportBadge(p.route_type, p.scope_name)}</td>
        <td class="col-scope">${scopeCellHtml(p.route_type, p.scope_name)}</td>
        <td class="col-observer" data-filter-field="observer" data-filter-value="${escapeHtml(obsNameOnly(p.observer_id) || '', true)}">${obsCellName(p.observer_id, 16)}${obsIataBadge(p)}</td>
        <td class="col-path"><span class="path-hops">${pathStr}</span></td>
        <td class="col-rpt"></td>
        <td class="col-details"><span class="col-details-clip">${mineMaybeHtml(p)}${detail}</span></td>
      </tr>`;
  }

  // Mark _rowCounts as stale so renderVisibleRows() recomputes them lazily.
  // Called when expanded group children change outside renderTableRows() (#410).
  function _invalidateRowCounts() {
    _rowCountsDirty = true;
    _cumulativeOffsetsCache = null;
  }

  // Recompute _rowCounts from _displayPackets if they've been invalidated.
  function _refreshRowCountsIfDirty() {
    if (!_rowCountsDirty || !_displayPackets.length) return;
    _rowCounts = _displayPackets.map(function(p) { return _getRowCount(p); });
    _cumulativeOffsetsCache = null;
    _rowCountsDirty = false;
  }

  // Compute the number of DOM <tr> rows a single entry produces.
  // Used by both row counting and renderVisibleRows to avoid divergence (#424).
  function _getRowCount(p) {
    if (!_displayGrouped) return 1;
    if (!groupIsExpandedInView(p.hash) || !p._children) return 1;
    let childCount = p._children.length;
    if (_observerFilterSet) {
      childCount = p._children.filter(c => _observerFilterSet.has(String(c.observer_id))).length;
    }
    return 1 + childCount;
  }

  // Get the column count from the thead (dynamic, avoids hardcoded colspan — #426)
  function _getColCount() {
    const thead = document.querySelector('#pktLeft thead tr');
    return thead ? thead.children.length : 11;
  }

  // Compute cumulative DOM row offsets from per-entry row counts.
  // Returns array where cumulativeOffsets[i] = total <tr> rows before entry i.
  function _cumulativeRowOffsets() {
    if (_cumulativeOffsetsCache) return _cumulativeOffsetsCache;
    const offsets = new Array(_rowCounts.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < _rowCounts.length; i++) {
      offsets[i + 1] = offsets[i] + _rowCounts[i];
    }
    _cumulativeOffsetsCache = offsets;
    return offsets;
  }

  function renderVisibleRows() {
    const _rvr_t0 = performance.now();
    const tbody = document.getElementById('pktBody');
    if (!tbody || !_displayPackets.length) return;

    const scrollContainer = document.getElementById('pktLeft');
    if (!scrollContainer) return;

    // Recompute row counts if they were invalidated (e.g. WS added children) (#410)
    _refreshRowCountsIfDirty();

    // Compute total DOM rows accounting for expanded groups
    const offsets = _cumulativeRowOffsets();
    const totalDomRows = offsets[offsets.length - 1];
    const totalHeight = totalDomRows * VSCROLL_ROW_HEIGHT;
    const colCount = _getColCount();

    // Get or create spacer elements
    let topSpacer = document.getElementById('vscroll-top');
    let bottomSpacer = document.getElementById('vscroll-bottom');
    if (!topSpacer) {
      topSpacer = document.createElement('tr');
      topSpacer.id = 'vscroll-top';
      // aria-hidden + visibility:hidden so Playwright/AT treat the sentinel as invisible
      // while preserving its layout role (the inner <td> height drives virtual-scroll padding).
      topSpacer.setAttribute('aria-hidden', 'true');
      topSpacer.style.visibility = 'hidden';
      topSpacer.innerHTML = '<td colspan="' + colCount + '" style="padding:0;border:0"></td>';
    }
    if (!bottomSpacer) {
      bottomSpacer = document.createElement('tr');
      bottomSpacer.id = 'vscroll-bottom';
      bottomSpacer.setAttribute('aria-hidden', 'true');
      bottomSpacer.style.visibility = 'hidden';
      bottomSpacer.innerHTML = '<td colspan="' + colCount + '" style="padding:0;border:0"></td>';
    }

    // Calculate visible range based on scroll position
    const scrollTop = scrollContainer.scrollTop;
    const viewportHeight = scrollContainer.clientHeight;
    // Account for thead height (measured dynamically)
    const theadEl = scrollContainer.querySelector('thead');
    if (theadEl) _vscrollTheadHeight = theadEl.offsetHeight || _vscrollTheadHeight;
    _scheduleTopRowRecord(); // #1511

    const { startIdx, endIdx } = _calcVisibleRange(
      offsets, _displayPackets.length, scrollTop, viewportHeight,
      VSCROLL_ROW_HEIGHT, _vscrollTheadHeight, VSCROLL_BUFFER
    );

    // Skip DOM rebuild if visible range hasn't changed
    if (startIdx === _lastVisibleStart && endIdx === _lastVisibleEnd) {
      if (window.__PERF_LOG_RENDER) console.log('[perf] renderVisibleRows: skip (no change) %.2fms', performance.now() - _rvr_t0);
      return;
    }

    const prevStart = _lastVisibleStart;
    const prevEnd = _lastVisibleEnd;
    _lastVisibleStart = startIdx;
    _lastVisibleEnd = endIdx;

    // Compute padding using cumulative row counts
    const topPad = offsets[startIdx] * VSCROLL_ROW_HEIGHT;
    const bottomPad = (totalDomRows - offsets[endIdx]) * VSCROLL_ROW_HEIGHT;

    topSpacer.firstChild.style.height = topPad + 'px';
    bottomSpacer.firstChild.style.height = bottomPad + 'px';

    const builder = _displayGrouped ? buildGroupRowHtml : buildFlatRowHtml;
    const hasOverlap = prevStart !== -1 && startIdx < prevEnd && endIdx > prevStart;

    if (!hasOverlap) {
      // Full rebuild: initial render or large scroll jump past buffer
      const visibleHtml = _displayPackets.slice(startIdx, endIdx)
        .map((p, i) => builder(p, startIdx + i)).join('');
      tbody.innerHTML = '';
      tbody.appendChild(topSpacer);
      tbody.insertAdjacentHTML('beforeend', visibleHtml);
      tbody.appendChild(bottomSpacer);
      if (!_vscrollRowHeightMeasured) _applyColumns(tbody); // #1511, measured below
      if (window.__PERF_LOG_RENDER) console.log('[perf] renderVisibleRows: full rebuild %d entries, %.2fms', endIdx - startIdx, performance.now() - _rvr_t0);
      _closeStalePathPopover();
      _finalizePathOverflow(tbody);
      // Measure actual row height from the rendered rows, once the columns
      // this width hides are hidden and the path pass above has drawn its
      // pills (#407, #1511)
      if (!_vscrollRowHeightMeasured) {
        const h = _measureRowHeight(tbody, topSpacer, bottomSpacer);
        if (h > 0) { VSCROLL_ROW_HEIGHT = h; _vscrollRowHeightMeasured = true; }
        if (window.__PERF_LOG_RENDER) console.log('[perf] row height measured: %s px', h.toFixed(2));
      }
      // #1128 (Bug 1): hop-resolver mutates chip text from hex prefix to a
      // longer node name AFTER the initial finalize pass — chips that fit at
      // first measurement overflow once names resolve, but no `+N` pill gets
      // appended. Cheapest correct fix: re-measure on a delayed pass, after
      // clearing the per-host `overflowChecked` guard so the recheck runs.
      _scheduleReFinalizePathOverflow(tbody);
      return;
    }

    // Incremental update: remove rows that scrolled out at the top (positional)
    const headRowCount = offsets[Math.min(startIdx, prevEnd)] - offsets[prevStart];
    for (let r = 0; r < headRowCount; r++) {
      const row = topSpacer.nextElementSibling;
      if (row && row !== bottomSpacer) row.remove();
    }
    // Remove rows that scrolled out at the bottom (positional)
    const tailFrom = Math.max(endIdx, prevStart);
    const tailRowCount = offsets[prevEnd] - offsets[tailFrom];
    for (let r = 0; r < tailRowCount; r++) {
      const row = bottomSpacer.previousElementSibling;
      if (row && row !== topSpacer) row.remove();
    }
    // Prepend rows that scrolled into view at the top
    if (startIdx < prevStart) {
      let html = '';
      for (let i = startIdx; i < Math.min(prevStart, endIdx); i++) {
        html += builder(_displayPackets[i], i);
      }
      topSpacer.insertAdjacentHTML('afterend', html);
    }
    // Append rows that scrolled into view at the bottom
    if (endIdx > prevEnd) {
      let html = '';
      for (let i = Math.max(prevEnd, startIdx); i < endIdx; i++) {
        html += builder(_displayPackets[i], i);
      }
      bottomSpacer.insertAdjacentHTML('beforebegin', html);
    }
    if (window.__PERF_LOG_RENDER) console.log('[perf] renderVisibleRows: incremental head=%d tail=%d, %.2fms', headRowCount, tailRowCount, performance.now() - _rvr_t0);
    _closeStalePathPopover();
    _finalizePathOverflow(tbody);
    _scheduleReFinalizePathOverflow(tbody);
  }

  // #1511: hide the columns this width hides on rows just drawn, now rather
  // than in TableResponsive's MutationObserver, which runs after this code.
  function _applyColumns(tbody) {
    const table = tbody.closest('table');
    if (table && window.TableResponsive) window.TableResponsive.apply(table);
  }

  // #1511: the height every row that is not drawn is counted as: the mean of
  // the drawn rows, which are not all the same height (a badge can add a px).
  // Read it once the columns this width hides are hidden (rows just inserted
  // need _applyColumns() first) and the path pass has run.
  function _measureRowHeight(tbody, topSpacer, bottomSpacer) {
    let sum = 0, n = 0;
    // getBoundingClientRect, not offsetHeight: that rounds 30.5 px rows to 31.
    for (let tr = topSpacer.nextElementSibling; tr && tr !== bottomSpacer; tr = tr.nextElementSibling) {
      sum += tr.getBoundingClientRect().height;
      n++;
    }
    return n && sum > 0 ? sum / n : 0;
  }

  // #1511: a change of width, a rotation or the "+N hidden" pill can give the
  // rows another height. Count the undrawn rows at the new height and keep the
  // packet at the top of the list where it is. Runs on those events only, never
  // on a scroll.
  function _scheduleRowHeightRemeasure() {
    if (_rowHeightRaf) return;
    _rowHeightRaf = requestAnimationFrame(function () {
      _rowHeightRaf = null;
      _remeasureRowHeight();
    });
  }

  // The top of the list: its top edge, or the header's bottom while that is on
  // screen.
  function _listTopLine(list) {
    const thead = list.querySelector('thead');
    const top = list.getBoundingClientRect().top;
    return thead ? Math.max(top, thead.getBoundingClientRect().bottom) : top;
  }

  // The row at the top of the list, counted from the first row whether drawn or
  // not, plus the fraction of it above the top: 12.25 is row 12 with a quarter
  // of it scrolled past. A binary search over the drawn rows (null if none).
  function _topRow(list, tbody, offsets) {
    const line = _listTopLine(list);
    const rows = tbody.children; // top spacer, drawn rows, bottom spacer
    const last = rows.length - 2;
    if (last < 1) return null;
    let lo = 1, hi = last;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (rows[mid].getBoundingClientRect().top <= line) lo = mid;
      else hi = mid - 1;
    }
    const r = rows[lo].getBoundingClientRect();
    return offsets[_lastVisibleStart] + lo - 1 + (r.height > 0 ? (line - r.top) / r.height : 0);
  }

  // #1511: where the top of the list is in the rows, kept for a re-measure
  // after a layout change, which finds the rows moved already. Read after each
  // render, from the rows as drawn, at the start of the next frame and before
  // that frame's scroll render: the layout is still the one just painted, so
  // the reads cost no layout, and TableResponsive has hidden the columns of
  // new rows.
  function _scheduleTopRowRecord() {
    if (_topRowRaf) return;
    _topRowRaf = requestAnimationFrame(function () {
      _topRowRaf = null;
      // A resize since the render has moved the rows already, and its
      // re-measure is due later in this frame: keep the row recorded from the
      // layout that was drawn.
      if (_rowHeightRaf) return;
      const tbody = document.getElementById('pktBody');
      const list = document.getElementById('pktLeft');
      const topSpacer = document.getElementById('vscroll-top');
      if (!tbody || !list || !topSpacer || topSpacer.parentNode !== tbody || _lastVisibleStart < 0) return;
      const t = _topRow(list, tbody, _cumulativeRowOffsets());
      if (t !== null) _vscrollTopRow = t;
    });
  }

  function _redrawAtRowHeight(h) {
    VSCROLL_ROW_HEIGHT = h;
    _lastVisibleStart = -1;
    _lastVisibleEnd = -1;
    renderVisibleRows();
  }

  // #1581: the keyboard focus in the rows, kept through a redraw that
  // replaces every row (TableFocus, table-focus.js): the row by its packet
  // (data-hash, and data-id for an observation's row), the control in it by
  // its cell and its place among the cell's controls, and for a "+N" pill its
  // popover's state. Null if the focus is not in the rows.
  function _rowFocus(tbody) {
    // #1608: a focus in a pill's popover is kept as that pill's, with the
    // hop and control it is on.
    const inPop = _pathPopover ? _pathPopover.focusedHop() : null;
    const el = inPop ? inPop.pill : document.activeElement;
    const f = window.TableFocus.capture(tbody, _rowKey, 'tr[data-hash]', el);
    if (f && _pathPopover && el.classList.contains('path-overflow-pill')) {
      f.popover = _pathPopover.stateOf(el);
      if (f.popover && inPop) { f.popover.hop = inPop.hop; f.popover.ctl = inPop.ctl; }
    }
    return f;
  }

  // Focus that row again, or its control while that is still shown, without
  // scrolling, if the row is still drawn. The redraw replaced every row, so the
  // focus was in none of them and nobody else has taken it since.
  function _restoreRowFocus(tbody, f) {
    if (!f) return;
    const el = window.TableFocus.target(_rowOf(tbody, f.key), f);
    // A pill gets its popover back as the user left it (open, closed or
    // pinned), not the one its focusin would open.
    if (el && f.popover && _pathPopover && el.classList.contains('path-overflow-pill')) {
      _pathPopover.refocus(el, f.popover);
    } else {
      window.TableFocus.focus(el);
    }
  }

  // A row's key in a snapshot: its packet, and its observation for a
  // group's child row or a flat row.
  function _rowKey(tr) {
    return tr.dataset.hash ? { hash: tr.dataset.hash, id: tr.dataset.id || '' } : null;
  }

  // The row now drawn for a snapshot's key, or null.
  function _rowOf(tbody, key) {
    const esc = CSS.escape;
    return tbody.querySelector('tr[data-hash="' + esc(key.hash) + '"]' +
      (key.id ? '[data-id="' + esc(key.id) + '"]' : ':not([data-id])'));
  }

  // #1662: the row the slide-over opens from, as a _rowFocus snapshot taken
  // before anything redraws the rows or takes the focus: the focused row
  // when it shows this packet (a group's child row, one of a packet's flat
  // rows), else the packet's first row. Null when no row of it is drawn (a
  // link opened the packet).
  function _openerFocus(tbody, id, hash) {
    if (!tbody) return null;
    const el = document.activeElement;
    const want = String(hash || id);
    let tr = el && tbody.contains(el) ? el.closest('tr[data-hash]') : null;
    if (tr && tr.dataset.hash !== want && tr.dataset.id !== want) tr = null;
    tr = tr || tbody.querySelector('tr[data-hash="' + CSS.escape(want) + '"]') ||
      tbody.querySelector('tr[data-id="' + CSS.escape(want) + '"]');
    if (!tr || !tr.dataset.hash) return null;
    return window.TableFocus.capture(tbody, _rowKey, 'tr[data-hash]', tr.contains(el) ? el : tr);
  }

  // What closing the slide-over focuses for snapshot f: the same row,
  // wherever a redraw has put it; a row no longer drawn gives the row now in
  // its place, or the last.
  function _openerTarget(f) {
    const tbody = document.getElementById('pktBody');
    return tbody ? window.TableFocus.target(_rowOf(tbody, f.key), f, tbody.rows) : null;
  }

  function _remeasureRowHeight() {
    const tbody = document.getElementById('pktBody');
    const list = document.getElementById('pktLeft');
    const topSpacer = document.getElementById('vscroll-top');
    const bottomSpacer = document.getElementById('vscroll-bottom');
    if (!tbody || !list || !topSpacer || !bottomSpacer || topSpacer.parentNode !== tbody) return;
    if (!_displayPackets.length || _lastVisibleStart < 0) return;
    // TableResponsive has hidden the columns of the rows drawn: it does that
    // as they are inserted, before this frame.
    const h = _measureRowHeight(tbody, topSpacer, bottomSpacer);
    if (window.__PERF_LOG_RENDER) console.log('[perf] row height re-measure: %s px, counted %s px', h.toFixed(2), VSCROLL_ROW_HEIGHT.toFixed(2));
    // The mean moves a little with the mix of rows drawn (24 and 25 px, say).
    // Only a change of layout moves it by half a px or more; anything less
    // would cost a full draw per resize frame for nothing.
    if (!(h > 0) || Math.abs(h - VSCROLL_ROW_HEIGHT) < ROW_HEIGHT_TOLERANCE) return;
    if (window.__PERF_LOG_RENDER) console.log('[perf] row height changed: %s -> %s px', VSCROLL_ROW_HEIGHT.toFixed(2), h.toFixed(2));
    const focus = _rowFocus(tbody);
    _redrawKeepingTopRow(list, tbody, topSpacer, bottomSpacer, h);
    _restoreRowFocus(tbody, focus); // #1581, once the rows are lined up
  }

  // The browser has moved the rows since the list was last drawn (new row
  // heights, perhaps scroll anchoring): put the row that was at the top then
  // back there, first by the new height, then by where it is drawn.
  function _redrawKeepingTopRow(list, tbody, topSpacer, bottomSpacer, h) {
    const rows = _vscrollTopRow;
    _redrawAtRowHeight(h); // the list's full height at the new row height first
    // Rows drawn before the change can differ from rows drawn after it: a
    // column shown again had no path pass, so no "+N" pills. Count the rows
    // just drawn.
    _applyColumns(tbody);
    const h2 = _measureRowHeight(tbody, topSpacer, bottomSpacer);
    if (h2 > 0 && Math.abs(h2 - h) >= ROW_HEIGHT_TOLERANCE) {
      if (window.__PERF_LOG_RENDER) console.log('[perf] row height changed: %s -> %s px', h.toFixed(2), h2.toFixed(2));
      _redrawAtRowHeight(h2);
    }
    _scrollRowToTop(list, tbody, topSpacer, bottomSpacer, rows);
  }

  // Scroll the list so that row `rows` (12.25: row 12, a quarter of it above
  // the top) is at the top of the list, first by the counted row height, then
  // by where the row is drawn (#1511, #1609). `columnsHidden`: TableResponsive
  // has hidden the columns of the rows drawn already. A row drawn here is
  // taller until its columns are hidden (30 px, then 23.5 px at 768 px), so
  // that comes before each place is read: else the packet at the top moves up
  // as soon as TableResponsive gets to those rows.
  function _scrollRowToTop(list, tbody, topSpacer, bottomSpacer, rows, columnsHidden) {
    if (!(rows > 0)) return;
    list.scrollTop += rows * VSCROLL_ROW_HEIGHT - (_listTopLine(list) - topSpacer.getBoundingClientRect().top);
    // `|| !columnsHidden` (#1621): from _redrawKeepingTopRow() the rows may be
    // fresh from its second draw at the re-measured height (h2), which no
    // apply() followed; when this scroll draws no other rows, they still
    // show the columns this width hides, and the line-up below would read
    // them tall. The live and same-rows callers (_keepLiveTop) run after
    // TableResponsive's own pass and skip that apply.
    if (_drawRowsInView() || !columnsHidden) _applyColumns(tbody);
    // Drawn rows differ by a px here and there, which adds up over the rows
    // above. Line the row up where it is drawn.
    const k = Math.floor(rows);
    const i = 1 + k - _cumulativeRowOffsets()[_lastVisibleStart];
    const tr = i >= 1 ? tbody.children[i] : null;
    if (!tr || tr === bottomSpacer) return;
    const r = tr.getBoundingClientRect();
    list.scrollTop += r.top + (rows - k) * r.height - _listTopLine(list);
    const at = tr.getBoundingClientRect().top;
    if (_drawRowsInView()) _applyColumns(tbody);
    _keepRowAt(tr, at, topSpacer, bottomSpacer);
  }

  // renderVisibleRows(), and whether it drew other rows than before.
  function _drawRowsInView() {
    const start = _lastVisibleStart, end = _lastVisibleEnd;
    renderVisibleRows();
    return _lastVisibleStart !== start || _lastVisibleEnd !== end;
  }

  // #1581: a render picks the rows it draws from the scroll position alone,
  // and counts each row it does not draw at the mean height. After the
  // line-up it can stop drawing a taller row above the top, or draw one more,
  // and that moves the row just lined up by that row's difference from the
  // mean. Scrolling it back would make the render pick the rows it had
  // before. Move the rows back with the top spacer instead, and give the
  // bottom spacer the difference so the list keeps its height. The next
  // render that draws other rows sets both spacers again.
  function _keepRowAt(tr, top, topSpacer, bottomSpacer) {
    if (!tr.isConnected) return;
    const moved = tr.getBoundingClientRect().top - top;
    if (Math.abs(moved) < 0.5) return;
    const topTd = topSpacer.firstChild;
    const bottomTd = bottomSpacer.firstChild;
    const topPad = parseFloat(topTd.style.height) || 0;
    const newTop = Math.max(0, topPad - moved);
    topTd.style.height = newTop + 'px';
    bottomTd.style.height = Math.max(0, (parseFloat(bottomTd.style.height) || 0) + topPad - newTop) + 'px';
  }

  // #1609: the row at the top of a scrolled list before live packets came in
  // (#1621: or before any redraw), or null at the very top (less than half
  // the first row scrolled past), where new packets push in and show. Read
  // before the redraw.
  function _liveTopBefore(list, tbody) {
    const topSpacer = document.getElementById('vscroll-top');
    if (!list || !topSpacer || topSpacer.parentNode !== tbody || _lastVisibleStart < 0) return null;
    const offsets = _cumulativeRowOffsets();
    let top = _topRow(list, tbody, offsets);
    if (top === null) return null;
    // The browser rounds scrollTop to a whole px, so the row the last live
    // packet lined up sits up to half a px off. Reading that back as the top
    // added it up, packet after packet: within a px, the place it was given
    // is the top.
    if (_liveTopRows !== null && Math.abs(top - _liveTopRows) * VSCROLL_ROW_HEIGHT < 1) top = _liveTopRows;
    return top >= 0.5 ? { entries: _displayPackets, offsets, top } : null;
  }

  // #1609 (pure): the row that keeps the packet at the top where it was, now
  // that live packets came in, or null. `top` is the row at the top before
  // (12.25: row 12, a quarter of it scrolled past), counted in oldOffsets over
  // oldEntries. `moved`: the entries live packets added or moved (a group heard
  // again goes to its new time: first by Time descending, last by Time
  // ascending, #1641). Each moves every other entry by one place at most, so
  // an entry that was at index j is within moved.size of j now: searched out
  // from j, a few steps, never the list. An entry that moved itself is not
  // followed, also when it is the packet at the top: the next one that did
  // not move keeps its place on screen instead. `moved` null: too many to
  // tell (noteLiveMoved), nothing is kept.
  function _liveTopRow(oldEntries, oldOffsets, top, newEntries, newOffsets, moved) {
    if (!moved) return null;
    const row = Math.floor(top);
    let lo = 0, hi = oldEntries.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (oldOffsets[mid] <= row) lo = mid;
      else hi = mid - 1;
    }
    // Rows below the top that are drawn: bounded, never a scan per packet.
    const last = Math.min(oldEntries.length, lo + VSCROLL_BUFFER);
    // Only indices inside the new list: after a long hidden tab the set can
    // be far larger than the list (#1719).
    const n = newEntries.length;
    for (let j = lo; j < last; j++) {
      const entry = oldEntries[j];
      if (moved.has(entry)) continue;
      const reach = Math.min(moved.size, Math.max(j, n - 1 - j));
      for (let d = 0; d <= reach; d++) {
        if (j + d < n && newEntries[j + d] === entry) return top + newOffsets[j + d] - oldOffsets[j];
        if (d && j - d >= 0 && j - d < n && newEntries[j - d] === entry) return top + newOffsets[j - d] - oldOffsets[j];
      }
    }
    return null;
  }

  // #1621 (pure): whether a redraw shows the same packets in the same order
  // as the last one: no sort, filter, fetch or live packet in between. One
  // pass, stopped at the first difference; not run for a live packet.
  function _sameEntries(oldEntries, newEntries) {
    if (oldEntries.length !== newEntries.length) return false;
    for (let i = 0; i < oldEntries.length; i++) {
      if (oldEntries[i] !== newEntries[i]) return false;
    }
    return true;
  }

  // #1609, #1621: line the packet that was at the top up there again after
  // the redraw (row `rows` now), where the drawn rows put it. Runs in a microtask
  // after renderTableRows(): TableResponsive's MutationObserver, queued by the
  // redraw before it, has hidden the columns of the new rows by then (at
  // 768 px they are 30 px tall before, 23.5 px after), and a second apply()
  // here cost the phone a third of the render.
  function _keepLiveTop(list, tbody, rows) {
    const topSpacer = document.getElementById('vscroll-top');
    const bottomSpacer = document.getElementById('vscroll-bottom');
    if (!topSpacer || !bottomSpacer || topSpacer.parentNode !== tbody) return;
    _scrollRowToTop(list, tbody, topSpacer, bottomSpacer, rows, true);
  }

  // #1124 (MAJOR-1): when path chips overflow `.path-hops` (capped at 22px /
  // overflow:hidden in CSS), append a `<span class="path-overflow-pill">+N</span>`
  // showing how many hops are hidden. Click opens a popover listing all hops.
  function _finalizePathOverflow(tbody) {
    if (!tbody) return;
    var hosts = tbody.querySelectorAll('.path-hops');
    var tabWrites = []; // #1608: chip, clipped; written once every host is measured
    var refocus = null; // #1608: what takes a focus whose pill went, after the writes
    for (var i = 0; i < hosts.length; i++) {
      var host = hosts[i];
      // Skip if already finalized for this content
      if (host.dataset.overflowChecked === '1') continue;
      var children = Array.prototype.slice.call(host.children);
      // Strip any leftover pill before measuring
      var existingPill = host.querySelector('.path-overflow-pill');
      // #1581: a pill with the keyboard focus hands it to its successor.
      // #1608: so does its popover with the focus in it.
      var hadFocus = !!existingPill && existingPill === document.activeElement;
      var popFocus = existingPill && _pathPopover ? _pathPopover.focusedHop(existingPill) : null;
      if (existingPill) existingPill.remove();
      var hostRight = host.getBoundingClientRect().right;
      if (!hostRight) {
        // The column is hidden: nothing of the path shows, the row keeps the focus.
        if (hadFocus || popFocus) refocus = { el: host.closest('tr') };
        continue;
      }
      var hidden = 0;
      var marked = !!host.dataset.clippedTab; // #1608: an earlier pass took controls out
      // Walk pairs of chip + arrow; count chips (not arrows) whose right edge
      // is past the host's right edge.
      for (var j = 0; j < children.length; j++) {
        var ch = children[j];
        // #165 — the path's ambiguity summary is not a hop.
        if (ch.classList.contains('arrow') || ch.classList.contains('hop-path-warn')) continue;
        var r = ch.getBoundingClientRect();
        var clipped = r.left >= hostRight || r.right > hostRight + 0.5;
        if (clipped) hidden++;
        if (clipped || marked) tabWrites.push(ch, clipped);
      }
      if (hidden > 0) host.dataset.clippedTab = '1';
      else if (marked) delete host.dataset.clippedTab;
      if (hidden > 0) {
        var pill = document.createElement('span');
        pill.className = 'path-overflow-pill';
        pill.textContent = '+' + hidden;
        // No native title: hovering shows the full-path popover instead.
        pill.setAttribute('role', 'button');
        pill.setAttribute('tabindex', '0');
        pill.setAttribute('aria-label', hidden + ' more hop' + (hidden === 1 ? '' : 's') + ', show the full path');
        host.appendChild(pill);
        if (hadFocus || popFocus) _handOffPillFocus(existingPill, pill);
      } else if (popFocus) {
        // #1608: every hop shows now: the same hop's control in the row.
        refocus = { host: host, hop: popFocus.hop, ctl: popFocus.ctl };
      } else if (hadFocus) {
        refocus = { el: host.closest('tr') };
      }
      host.dataset.overflowChecked = '1';
    }
    for (var w = 0; w < tabWrites.length; w += 2) _setClippedTab(tabWrites[w], tabWrites[w + 1]);
    if (refocus) _refocusAfterPill(refocus);
  }

  // #1608: a hop link the cell clips stays out of the tab order: Tab to it
  // would scroll the cell sideways, past the pill that stands in for it, and
  // the next pill pass would see no overflow. The pill's popover lists it and
  // is a keyboard stop. Only links and buttons with no tabindex of their own
  // are taken out, and marked, so that a later pass that finds the hop shown
  // puts back just those. Writes only what changes (the chip carries its
  // state): the pass after each render re-checks every row.
  var CLIPPED_TAB_SEL = 'a[href]:not([tabindex]), button:not([tabindex])';
  function _setClippedTab(chip, clipped) {
    if (chip.hasAttribute('data-clipped-chip') === clipped) return;
    if (clipped) chip.setAttribute('data-clipped-chip', '');
    else chip.removeAttribute('data-clipped-chip');
    var sel = clipped ? CLIPPED_TAB_SEL : '[data-clipped-tab]';
    var els = chip.matches(sel) ? [chip] : chip.querySelectorAll(sel);
    for (var k = 0; k < els.length; k++) {
      if (clipped) {
        els[k].setAttribute('tabindex', '-1');
        els[k].setAttribute('data-clipped-tab', '');
      } else {
        els[k].removeAttribute('tabindex');
        els[k].removeAttribute('data-clipped-tab');
      }
    }
  }

  // The links and buttons of one hop of a path (a chip, or a hop-group of a
  // chip and its buttons), in order.
  function _hopControls(chip) {
    var sel = 'a[href], button';
    var els = Array.prototype.slice.call(chip.querySelectorAll(sel));
    return chip.matches(sel) ? [chip].concat(els) : els;
  }

  // #1608: the pill pass took away the pill (or its column) whose popover or
  // self had the focus. The same hop's control in the row takes it, else the row.
  function _refocusAfterPill(r) {
    var el = r.el || null;
    if (r.host) {
      var hops = Array.prototype.filter.call(r.host.children, function (c) {
        return !c.classList.contains('arrow') && !c.classList.contains('hop-path-warn') && !c.classList.contains('path-overflow-pill');
      });
      var ctl = hops[r.hop] ? _hopControls(hops[r.hop]) : [];
      el = ctl[r.ctl] || ctl[0] || r.host.closest('tr');
    }
    if (_pathPopover) _pathPopover.close(true); // the popover of the pill that went
    if (el && el.isConnected) el.focus({ preventScroll: true });
  }

  // #1608: a hop shows again, or is cut off, when the Path column changes
  // width without a redraw: a wider or narrower window, another column hidden
  // or shown, the Path column itself shown again, a column dragged. Re-run the
  // pill pass then, so that its pills and the hops' tab order match the cell
  // without waiting for a scroll. Debounced: a window dragged wider sends a
  // resize per frame, and the pass measures every drawn path.
  var PATH_WIDTH_SETTLE_MS = 150;
  var _pathColObserver = null;
  function _watchPathColumnWidth() {
    _unwatchPathColumnWidth();
    var th = document.querySelector('#pktTable thead th.col-path');
    if (!th || typeof ResizeObserver !== 'function') return;
    var lastW = -1, timer = null;
    var obs = new ResizeObserver(function (entries) {
      var w = entries[entries.length - 1].contentRect.width;
      if (Math.abs(w - lastW) < 0.5) return;
      var first = lastW < 0;
      lastW = w;
      if (first) return; // observe() reports the width it starts from
      clearTimeout(timer);
      timer = setTimeout(_recheckPathOverflow, PATH_WIDTH_SETTLE_MS);
    });
    obs.observe(th);
    _pathColObserver = { disconnect: function () { clearTimeout(timer); obs.disconnect(); } };
  }
  function _unwatchPathColumnWidth() {
    if (_pathColObserver) { _pathColObserver.disconnect(); _pathColObserver = null; }
  }
  function _recheckPathOverflow() {
    var tbody = document.getElementById('pktBody');
    if (!tbody) return;
    var hosts = tbody.querySelectorAll('.path-hops');
    for (var i = 0; i < hosts.length; i++) hosts[i].dataset.overflowChecked = '';
    _finalizePathOverflow(tbody);
    _placePathPopover();
  }

  // #1128 (Bug 1): re-run overflow finalize after hop-resolver async pass has
  // had a chance to mutate chip text. Per-tbody so concurrent renders in
  // different tbodies don't cancel each other (#1131 BLOCKER-2). Uses a
  // MutationObserver bonded to the tbody to detect when hop-resolver finishes
  // mutating .path-hops chip text, then runs finalize once mutations settle
  // for 50ms — replaces the previous 120ms blind timeout, which regressed on
  // slow networks where the resolver took longer than 120ms (#1131 MAJOR-1).
  function _scheduleReFinalizePathOverflow(tbody) {
    if (!tbody) return;
    // If a quiesce timer is already armed for this tbody, leave it; new
    // mutations will keep extending it. If an observer is already wired,
    // we're done — it'll fire again on the next mutation.
    if (tbody._rePathOverflowObserver) return;
    var quiesceTimer = null;
    var stopTimer = null;
    function finalize() {
      if (tbody._rePathOverflowObserver) {
        try { tbody._rePathOverflowObserver.disconnect(); } catch (_e) {}
        tbody._rePathOverflowObserver = null;
      }
      if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
      var hosts = tbody.querySelectorAll('.path-hops');
      for (var i = 0; i < hosts.length; i++) hosts[i].dataset.overflowChecked = '';
      _finalizePathOverflow(tbody);
    }
    if (typeof MutationObserver === 'function') {
      var obs = new MutationObserver(function () {
        if (quiesceTimer) clearTimeout(quiesceTimer);
        quiesceTimer = setTimeout(finalize, 50);
      });
      obs.observe(tbody, { subtree: true, childList: true, characterData: true });
      tbody._rePathOverflowObserver = obs;
      // Hard upper bound — if hop-resolver never mutates (e.g. all chips
      // already final), still run finalize once after a short delay so the
      // overflow pill appears.
      stopTimer = setTimeout(finalize, 1000);
    } else {
      // Fallback for environments without MutationObserver.
      setTimeout(finalize, 120);
    }
  }

  // Popover body for a .path-hops host: the full path as a numbered list, one
  // hop per line, in path order, each chip keeping its .path-hops styling. A hop
  // is a child that is not an arrow, the +N pill or (#165) the path's
  // ambiguity summary, so a hop-group wrapper (pill plus its warning buttons)
  // counts once. The title counts those hops (#185 F5).
  function _pathPopoverHtml(host) {
    var items = '', hops = 0;
    var kids = Array.prototype.slice.call(host.children);
    for (var i = 0; i < kids.length; i++) {
      var cl = kids[i].classList;
      if (cl.contains('path-overflow-pill') || cl.contains('hop-path-warn') || cl.contains('arrow')) continue;
      hops++;
      // #1608: the popover's copy keeps the hop in the tab order.
      var hop = kids[i];
      if (hop.hasAttribute('data-clipped-chip')) {
        hop = hop.cloneNode(true);
        _setClippedTab(hop, false);
      }
      items += '<li><span class="path-popover-idx">' + hops + '</span><span class="path-hops">' + hop.outerHTML + '</span></li>';
    }
    return '<div class="path-popover-title">Full path (' + hops + (hops === 1 ? ' hop' : ' hops') + ')</div><ol class="path-popover-list">' + items + '</ol>';
  }

  // Below the pill by default (#1128 Bug 2), above it when there is no room
  // below; kept inside the viewport horizontally. The viewport's width is the
  // root's clientWidth (#1597): on a phone, innerWidth grows with whatever
  // stands past the edge, this popover too, so it could not bring it back.
  function _positionPathPopover(pop, pill) {
    var r = pill.getBoundingClientRect();
    var popH = pop.getBoundingClientRect().height;
    var roomBelow = window.innerHeight - r.bottom;
    var top = (roomBelow < popH + 12 && r.top > popH + 12)
      ? window.scrollY + r.top - popH - 4
      : window.scrollY + r.bottom + 4;
    pop.style.top = top + 'px';
    pop.style.left = (window.scrollX + r.left) + 'px';
    var pr = pop.getBoundingClientRect();
    var vw = document.documentElement.clientWidth;
    if (pr.right > vw - 8) {
      pop.style.left = Math.max(8, window.scrollX + vw - pr.width - 8) + 'px';
    }
  }

  // The open path popover lives on <body>, outside the table, so neither row
  // re-renders nor page changes remove it. _pathPopover is the controller
  // while the packets page is up: close(true) closes only a popover whose pill
  // left the DOM (its row scrolled out of the virtual window), close() always.
  function _closeStalePathPopover() { if (_pathPopover) _pathPopover.close(true); }
  // #1597: a resize or a rotation moves the pill but not the popover, which
  // then stood past the window's edge and widened the page. Place it by its
  // pill again, in the resize event itself so no frame draws it out of place,
  // or close it if the pill is no longer shown (its column hidden).
  function _placePathPopover() { if (_pathPopover) _pathPopover.place(); }
  function _handOffPillFocus(from, to) {
    if (_pathPopover) _pathPopover.handOff(from, to);
    else to.focus({ preventScroll: true });
  }

  // Delegated handlers for the +N pills, on the table body. Hovering or focusing
  // a pill shows the full path; moving into the popover keeps it open. A click,
  // Enter or Space pins it until an outside press or Escape; a second click or
  // Enter closes it. Nothing is added to document while no popover is open: the
  // table body's listeners go with it, the popover's own with the popover, and
  // the outside-press listener only lives while a popover does (#419, #437,
  // #282). Escape is handled by _pktEsc, the page's one document keydown.
  function _wirePathOverflowPopover() {
    var tbody = document.getElementById('pktBody');
    if (!tbody) return;
    if (_pathPopover) _pathPopover.destroy();
    var HOVER_DELAY_MS = 120, HIDE_GRACE_MS = 150;
    var existing = null, anchor = null, pinned = false, showTimer = null, hideTimer = null;
    var handingOff = false;
    function pillOf(el) { return el && el.closest ? el.closest('.path-overflow-pill') : null; }
    // Focus a pill without its focusin opening a popover.
    function focusQuietly(pill) {
      handingOff = true;
      try { pill.focus({ preventScroll: true }); } finally { handingOff = false; }
    }
    function inPopover(el) { return !!(existing && el && existing.contains(el)); }
    function focusInPopover() { return inPopover(document.activeElement); }
    function controls() { return existing ? window.SlideOver.focusables(existing) : []; }
    // #1608: the popover is a keyboard stop between its pill and what follows
    // the pill. Tab past its last control focuses the pill quietly and lets
    // the browser's own Tab go on from there; Shift+Tab from its first goes
    // back to the pill. Escape (_pktEsc) closes it and returns to the pill.
    function onPopoverKeydown(ev) {
      if (ev.key !== 'Tab' || !anchor || !anchor.isConnected) return;
      var ctl = controls();
      if (!ctl.length) return;
      if (ev.shiftKey && document.activeElement === ctl[0]) {
        ev.preventDefault();
        focusQuietly(anchor);
      } else if (!ev.shiftKey && document.activeElement === ctl[ctl.length - 1]) {
        focusQuietly(anchor);
      }
    }
    // The hop (its place in the list) and control a focus in the popover is
    // on, with the pill; or null. With `pill`, only for that pill's popover.
    function focusedHop(pill) {
      if (!existing || !anchor || !focusInPopover() || (pill && pill !== anchor)) return null;
      var li = document.activeElement.closest('li');
      var lis = existing.querySelectorAll('.path-popover-list > li');
      var hop = Array.prototype.indexOf.call(lis, li);
      if (hop < 0) return null;
      return { pill: anchor, hop: hop, ctl: _hopControls(li.querySelector('.path-hops')).indexOf(document.activeElement) };
    }
    function focusHop(hop, ctl) {
      var li = existing ? existing.querySelectorAll('.path-popover-list > li')[hop] : null;
      var els = li ? _hopControls(li.querySelector('.path-hops')) : [];
      var el = els[ctl] || els[0];
      if (el) el.focus();
    }
    // pillOf() is how the E2E tells these document listeners from other pages'.
    function onOutsidePress(ev) { if (existing && !inPopover(ev.target) && !pillOf(ev.target)) dismiss(); }
    function dismiss() {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      document.removeEventListener('mousedown', onOutsidePress, true);
      if (existing) { existing.remove(); existing = null; }
      if (anchor) { anchor.removeAttribute('aria-describedby'); anchor = null; }
      pinned = false;
    }
    function open(pill, pin) {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      if (existing && anchor === pill) { if (pin) pinned = true; return; }
      dismiss();
      var host = pill.closest('.path-hops');
      if (!host || !pill.isConnected) return;
      var pop = document.createElement('div');
      pop.className = 'path-popover';
      pop.id = 'pathPopover';
      // #1608: it holds links, and Tab goes into it: a dialog (not modal),
      // named by its title.
      pop.setAttribute('role', 'dialog');
      pop.innerHTML = _pathPopoverHtml(host);
      var title = pop.querySelector('.path-popover-title');
      if (title) { title.id = 'pathPopoverTitle'; pop.setAttribute('aria-labelledby', title.id); }
      pop.addEventListener('keydown', onPopoverKeydown);
      pop.addEventListener('focusout', function (ev) {
        if (!inPopover(ev.relatedTarget) && ev.relatedTarget !== anchor) scheduleHide();
      });
      // Moving into the popover keeps it open; leaving it closes it.
      pop.addEventListener('mouseover', function () { clearTimeout(hideTimer); });
      pop.addEventListener('mouseout', function (ev) {
        if (!inPopover(ev.relatedTarget) && !(anchor && pillOf(ev.relatedTarget) === anchor)) scheduleHide();
      });
      document.body.appendChild(pop);
      _positionPathPopover(pop, pill);
      existing = pop;
      anchor = pill;
      pinned = !!pin;
      pill.setAttribute('aria-describedby', pop.id);
      document.addEventListener('mousedown', onOutsidePress, true);
    }
    function scheduleHide() {
      clearTimeout(showTimer);
      if (pinned || !existing) return;
      clearTimeout(hideTimer);
      // #1608: not while the keyboard focus is in it (the mouse left it).
      hideTimer = setTimeout(function () { if (!focusInPopover()) dismiss(); }, HIDE_GRACE_MS);
    }
    function toggle(pill) {
      if (existing && anchor === pill && pinned) dismiss(); else open(pill, true);
    }
    var on = {
      mouseover: function (ev) {
        var pill = pillOf(ev.target);
        if (!pill) return;
        clearTimeout(hideTimer);
        if (existing && anchor === pill) return;
        clearTimeout(showTimer);
        showTimer = setTimeout(function () { open(pill, false); }, HOVER_DELAY_MS);
      },
      mouseout: function (ev) {
        if (!pillOf(ev.target)) return;
        var to = ev.relatedTarget;
        if (inPopover(to) || (anchor && pillOf(to) === anchor)) return;
        scheduleHide();
      },
      focusin: function (ev) { var pill = pillOf(ev.target); if (pill && !handingOff) open(pill, false); },
      focusout: function (ev) { if (pillOf(ev.target) && !inPopover(ev.relatedTarget)) scheduleHide(); },
      // Capture phase: the row's own click/keydown handler on this same
      // element would otherwise select the row first.
      click: function (ev) {
        var pill = pillOf(ev.target);
        if (!pill) return;
        ev.stopPropagation();
        toggle(pill);
      },
      keydown: function (ev) {
        var pill = pillOf(ev.target);
        if (!pill) return;
        // #1608: Tab from the pill whose popover is open goes into it.
        if (ev.key === 'Tab' && !ev.shiftKey && existing && anchor === pill) {
          var ctl = controls();
          if (ctl.length) { ev.preventDefault(); ctl[0].focus(); }
          return;
        }
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        ev.stopPropagation();
        toggle(pill);
      },
    };
    var capture = { click: true, keydown: true };
    Object.keys(on).forEach(function (t) { tbody.addEventListener(t, on[t], !!capture[t]); });
    _pathPopover = {
      isOpen: function () { return !!existing; },
      // #1581: the pill pass replaced a focused pill. The new one takes the
      // focus, and the popover stays as it was: open (by the new pill, which
      // a scroll may have moved), pinned, or closed.
      handOff: function (from, to) {
        if (existing && anchor === from) {
          clearTimeout(hideTimer); // set by the old pill's focusout as it went
          anchor = to;
          to.setAttribute('aria-describedby', existing.id);
          _positionPathPopover(existing, to);
        }
        if (!focusInPopover()) focusQuietly(to); // #1608: a focus in it stays
      },
      focusedHop: focusedHop,
      // #1581: a pill's popover state, for a redraw that replaces the pill
      // and closes its popover; refocus() gives it to the new pill.
      stateOf: function (pill) {
        var mine = !!existing && anchor === pill;
        return { open: mine, pinned: mine && pinned };
      },
      refocus: function (pill, state) {
        focusQuietly(pill);
        if (state.open) open(pill, state.pinned);
        if (state.open && state.hop >= 0) focusHop(state.hop, state.ctl); // #1608
      },
      place: function () {
        if (!existing) return;
        if (!anchor || !anchor.isConnected || !anchor.getClientRects().length) {
          // #1608: the pill's column went (a rotation, say): its row keeps a
          // focus that was in the popover.
          var tr = focusInPopover() && anchor && anchor.isConnected ? anchor.closest('tr') : null;
          dismiss();
          if (tr) tr.focus({ preventScroll: true });
        } else _positionPathPopover(existing, anchor);
      },
      close: function (onlyIfStale) {
        if (!existing) return;
        if (onlyIfStale && anchor && anchor.isConnected) return;
        // #1608: Escape in the popover returns to its pill.
        var back = !onlyIfStale && focusInPopover() && anchor && anchor.isConnected ? anchor : null;
        dismiss();
        if (back) focusQuietly(back);
      },
      destroy: function () {
        dismiss();
        Object.keys(on).forEach(function (t) { tbody.removeEventListener(t, on[t], !!capture[t]); });
        _pathPopover = null;
      },
    };
  }

  // Attach/detach scroll listener for virtual scrolling
  function attachVScrollListener() {
    const scrollContainer = document.getElementById('pktLeft');
    if (!scrollContainer) return;
    if (_vsScrollHandler) return; // already attached
    let scrollRaf = null;
    _vsScrollHandler = function () {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(function () {
        scrollRaf = null;
        renderVisibleRows();
      });
    };
    scrollContainer.addEventListener('scroll', _vsScrollHandler, { passive: true });
  }

  function detachVScrollListener() {
    if (!_vsScrollHandler) return;
    const scrollContainer = document.getElementById('pktLeft');
    if (scrollContainer) scrollContainer.removeEventListener('scroll', _vsScrollHandler);
    _vsScrollHandler = null;
  }

  // Rows heard in the same second tie on `latest`. The server breaks the
  // tie by transmission id, the newest transmission first
  // (QueryGroupedPackets and its SQL fallback in cmd/server), and so does
  // the page, so a live re-sort and a reload show one order (#1578). A
  // grouped row's `id` and a live frame's `id` are the transmission's, a
  // JSON number. Ascending here; callers pick the direction. Rows without
  // an id tie (undefined compares false both ways).
  function compareTxId(a, b) {
    const ia = a.id, ib = b.id;
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  }

  // The server's order of grouped rows: latest DESC, then id DESC. Plain
  // string order for `latest`, as Go's strings.Compare and SQLite's.
  function compareGroupedRows(a, b) {
    const la = a.latest || '', lb = b.latest || '';
    if (la !== lb) return la < lb ? 1 : -1;
    return compareTxId(b, a);
  }

  // #1719: grouped rows past `limit` lose the oldest groups by the server's
  // order (compareGroupedRows), whatever the sort column; the rest keep
  // their order. Returns the evicted groups. By position, Time ascending
  // dropped the newest group at once. A live batch adds a few groups: one
  // pass keeps the k oldest in a small sorted array (newest of them first),
  // so most groups cost one compare. It starts at the older end, so a list
  // sorted by time fills the array with the oldest at once. Many at once
  // sort a copy.
  function evictOldestGroups(list, limit) {
    const k = list.length - limit;
    if (k <= 0) return [];
    let drop;
    if (k <= 16) {
      const oldest = [];
      const n = list.length, back = compareGroupedRows(list[n - 1], list[0]) > 0;
      for (let j = 0; j < n; j++) {
        const g = list[back ? n - 1 - j : j];
        if (oldest.length === k && compareGroupedRows(g, oldest[0]) <= 0) continue;
        let i = oldest.length === k ? 1 : 0;
        while (i < oldest.length && compareGroupedRows(g, oldest[i]) > 0) i++;
        if (oldest.length === k) { oldest.splice(i, 0, g); oldest.shift(); }
        else oldest.splice(i, 0, g);
      }
      drop = new Set(oldest);
    } else {
      drop = new Set(list.slice().sort(compareGroupedRows).slice(limit));
    }
    const evicted = [];
    let w = 0;
    for (const g of list) {
      if (drop.has(g)) evicted.push(g);
      else list[w++] = g;
    }
    list.length = w;
    return evicted;
  }

  // Grouped rows after a live update: by the active sort column, or the
  // server's order when none is set.
  function resortGroupedPackets() {
    if (_packetSortColumn) {
      sortPacketsArray();
    } else {
      packets.sort(compareGroupedRows);
    }
  }

  /** Sort the packets array by the current sort column. Called before renderTableRows. */
  function sortPacketsArray() {
    if (!_packetSortColumn || !packets.length) return;
    var col = _packetSortColumn;
    var dir = _packetSortDirection === 'asc' ? 1 : -1;

    var accessor;
    switch (col) {
      case 'time': accessor = function(p) { return p.latest || p.timestamp || ''; }; break;
      case 'type': accessor = function(p) { return typeName(p.payload_type); }; break;
      case 'hash': accessor = function(p) { return p.hash || ''; }; break;
      case 'observer': accessor = function(p) { return obsName(p.observer_id); }; break;
      case 'scope': accessor = function(p) { return p.scope_name || ''; }; break;
      case 'size': accessor = function(p) { return p.packet_size || 0; }; break;
      case 'hb': accessor = function(p) { return p.hash_byte_count != null ? p.hash_byte_count : (p.hash_size || 0); }; break;
      case 'rpt': accessor = function(p) {
        try { var pj = typeof p.path_json === 'string' ? JSON.parse(p.path_json) : p.path_json; return Array.isArray(pj) ? pj.length : 0; } catch(e) { return 0; }
      }; break;
      case 'region': accessor = function(p) { return (regionMap && regionMap[p.observer_id]) || ''; }; break;
      case 'path': accessor = function(p) {
        try { var pj = typeof p.path_json === 'string' ? JSON.parse(p.path_json) : p.path_json; return Array.isArray(pj) ? pj.join(',') : ''; } catch(e) { return ''; }
      }; break;
      default: return; // unsortable column
    }

    // Choose comparator based on column type
    var isNumeric = (col === 'size' || col === 'hb' || col === 'rpt');
    var isDate = (col === 'time');

    packets.sort(function(a, b) {
      var va = accessor(a), vb = accessor(b);
      var result;
      if (isDate) {
        result = TableSort.comparators.date(va, vb);
      } else if (isNumeric) {
        result = TableSort.comparators.numeric(va, vb);
      } else {
        result = TableSort.comparators.text(va, vb);
      }
      // A time tie goes by transmission id, so Time ↓ is the server's order (#1578).
      if (result === 0 && isDate) result = compareTxId(a, b);
      // Stable tiebreaker: sort by timestamp (desc) when primary values are equal
      if (result === 0 && !isDate) {
        result = TableSort.comparators.date(
          a.timestamp || a.first_seen || '',
          b.timestamp || b.first_seen || ''
        ) * -1; // desc (newest first)
      }
      return dir * result;
    });
  }

  // applyObserverFilter decides which already-loaded packets remain visible
  // under the current observer filter. Extracted into its own function
  // (rather than left inline in renderTableRows) specifically so tests can
  // exercise the real production logic instead of a hand-copied
  // reimplementation — see #1748 PR review (kent-beck): a test that only
  // checks a copy of this logic doesn't fail if this function regresses.
  //
  // #1748: In grouped mode, the server already filters transmissions over
  // ALL observations of a transmission, not just the displayed one. Both
  // server paths do this: the usual in-memory one (store.QueryGroupedPackets
  // → filterPackets / transmissionsForObserver, cmd/server/store.go, which
  // scans every tx.Observations) and the SQL fallback used for windows older
  // than oldestLoaded (buildTransmissionWhere's EXISTS subquery,
  // cmd/server/db.go). Because it is a server-side filter, changing it
  // refetches — see the observer multi-select handler above; without that
  // refetch this early return would make the filter a no-op in grouped mode.
  // Each row's `observer_id` here is only the
  // *representative* observer chosen for display (longest observed path),
  // which may legitimately differ from the observer that satisfied the
  // filter. Re-filtering client-side against that single representative —
  // with `_children` still unpopulated at this point (only fetched lazily
  // on row-expand or observer-sort-change) — hid every multi-observer
  // transmission whose representative happened not to be one of the
  // selected observers. In practice this meant a transmission only stayed
  // visible when the filtered observer was also the one with the longest
  // path (which is why the report described it as "works only for
  // whichever observer logged it first" in dense meshes, where
  // longest-path and earliest-seen correlate). The server-side EXISTS
  // filter is authoritative for grouped rows, so no client-side
  // re-filtering is needed or correct here.
  //
  // Flat/expanded mode (groupByHash === false) lists individual observations,
  // each carrying its own observer_id, so re-filtering them against the
  // selected set is exact rather than representative-based. We keep that
  // defensive re-filter: it costs nothing and guards against any future
  // flat-mode server change.
  function applyObserverFilter(displayPackets, filters, groupByHash, hashOnly) {
    if (hashOnly || !filters.observer) return displayPackets;
    if (groupByHash) return displayPackets;
    const obsIds = new Set(filters.observer.split(','));
    return displayPackets.filter(p => {
      if (obsIds.has(p.observer_id)) return true;
      if (p._children) return p._children.some(c => obsIds.has(String(c.observer_id)));
      return false;
    });
  }

  // buildReplayPackets shapes the objects the VCR replay reads back out of
  // sessionStorage. Extracted from the replay button's click handler — the
  // same reason applyObserverFilter above was extracted (#1748 review): a
  // test that re-implements this mapping cannot fail when the real one
  // regresses, and this mapping has a history of dropping fields.
  //
  // #1900: observer_id must be carried, not just the resolved observer NAME.
  // The Live region filter (packetMatchesRegion in live.js) matches on
  // observer_id and skips any packet where it is null, returning false when
  // none match — so omitting it made the replay render nothing at all
  // whenever a region was selected. observer_iata rides along so the IATA
  // badge does not have to fall back to the roster map.
  function buildReplayPackets(pkt, data, ctx) {
    const { typeName, decoded, pathHops, obsName } = ctx;
    const obs = (data && data.observations) || [];
    const replayPackets = [];
    if (obs.length > 1) {
      for (const o of obs) {
        replayPackets.push({
          id: o.id, hash: pkt.hash, raw: o.raw_hex || pkt.raw_hex,
          _ts: new Date(o.timestamp).getTime(),
          decoded: { header: { payloadTypeName: typeName }, payload: getParsedDecoded(o), path: { hops: getParsedPath(o) } },
          snr: o.snr, rssi: o.rssi, observer: obsName(o.observer_id),
          observer_id: o.observer_id, observer_iata: o.observer_iata
        });
      }
    } else {
      replayPackets.push({
        id: pkt.id, hash: pkt.hash, raw: pkt.raw_hex,
        _ts: new Date(pkt.timestamp).getTime(),
        decoded: { header: { payloadTypeName: typeName }, payload: decoded, path: { hops: pathHops } },
        snr: pkt.snr, rssi: pkt.rssi, observer: obsName(pkt.observer_id),
        observer_id: pkt.observer_id, observer_iata: pkt.observer_iata
      });
    }
    return replayPackets;
  }

  async function renderTableRows() {
    const tbody = document.getElementById('pktBody');
    if (!tbody) return;

    // Preserve scroll position across re-render (#431)
    const scrollContainer = document.getElementById('pktLeft');
    const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
    // #1609: live packets keep the packet at the top of a scrolled list.
    // #1621: so does a redraw of the same packets in the same order. A
    // second render in the same task (a group expanded, then its detail
    // opened; a theme refresh) starts from the row the first one queued for
    // its line-up: the rows the first drew still show the columns this width
    // hides, and read from them the top was 22 to 84 px off.
    const keepTop = _queuedTop && _queuedTop.entries === _displayPackets ? _queuedTop : _liveTopBefore(scrollContainer, tbody);
    const liveTop = _wsKeepTop ? keepTop : null;
    // #1641: what live packets moved since the rows on screen were drawn.
    // Any render draws them where they are now, so the next starts afresh.
    const liveMoved = _liveMoved;
    _liveMoved = new Set();

    // Update dynamic parts of the header
    const countEl = document.querySelector('#pktLeft .count');
    const groupBtn = document.getElementById('fGroup');
    if (groupBtn) groupBtn.classList.toggle('active', groupByHash);

    // Filter to claimed/favorited nodes — pure client-side filter (no server round-trip)
    let displayPackets = packets;

    // When loading a specific packet by hash, bypass ALL client-side filters
    // (myNodes, type, observer, packet-filter-expression). The user is asking
    // for THAT exact packet — saved type/observer/expression filters must not
    // hide it. Hash filter is the exact identifier; nothing else applies.
    const hashOnly = !!filters.hash;

    if (!hashOnly && filters.myNodes) {
      const myKeys = MyNodes.keys();
      const favs = getFavorites();
      const allKeys = [...new Set([...myKeys, ...favs])];
      if (allKeys.length > 0) {
        displayPackets = displayPackets.filter(p => {
          const dj = p.decoded_json || '';
          return allKeys.some(k => dj.includes(k));
        });
      } else {
        displayPackets = [];
      }
    }

    // Client-side type/observer filtering
    if (!hashOnly && filters.type) {
      const types = filters.type.split(',').map(Number);
      displayPackets = displayPackets.filter(p => types.includes(p.payload_type));
    }
    // #96 — Hide CONTROL packets (display only; a pinned hash bypasses it).
    const beforeHideControl = displayPackets;
    if (!hashOnly) displayPackets = filterHiddenControl(displayPackets, hideControl);
    const controlHidden = displayPackets.length < beforeHideControl.length;
    displayPackets = applyObserverFilter(displayPackets, filters, groupByHash, hashOnly);

    // Packet Filter Language
    const pfCount = document.getElementById('packetFilterCount');
    if (!hashOnly && filters._packetFilter) {
      const beforeCount = displayPackets.length;
      displayPackets = displayPackets.filter(filters._packetFilter);
      if (pfCount) {
        pfCount.textContent = 'Showing ' + displayPackets.length.toLocaleString() + ' of ' + beforeCount.toLocaleString() + ' packets';
        pfCount.style.display = 'block';
      }
    } else if (pfCount) {
      pfCount.style.display = 'none';
    }

    displayPackets = applyMineFilter(displayPackets, hashOnly);

    if (countEl) countEl.textContent = `(${displayPackets.length})`;

    if (!displayPackets.length) {
      _displayPackets = [];
      _rowCounts = [];
      _rowCountsDirty = false;
      _cumulativeOffsetsCache = null;
      _observerFilterSet = null;
      _lastVisibleStart = -1;
      _lastVisibleEnd = -1;
      detachVScrollListener();
      const colCount = _getColCount();
      // #211: name CONTROL only when hiding it emptied the list, i.e. a CONTROL
      // packet would get through the filters below the CONTROL pass. Since
      // #242 the refetch and live feed drop CONTROL before it reaches
      // `packets`, so this fires only between the checkbox change and the
      // refetch; a server-filtered empty list just says "No packets found".
      const emptiedByControl = controlHidden && controlHidingEmptiedList(beforeHideControl, (list) => {
        list = applyObserverFilter(list, filters, groupByHash, hashOnly);
        return filters._packetFilter ? list.filter(filters._packetFilter) : list;
      });
      tbody.innerHTML = '<tr><td colspan="' + colCount + '" class="text-center text-muted" style="padding:24px">' + packetsEmptyText({ loadKind: loadStatusKind, loaded: packets.length, myNodes: filters.myNodes, mine: _mineFiltered, emptiedByControl }) + '</td></tr>';
      // Restore scroll position after DOM rebuild (#431)
      if (scrollContainer) scrollContainer.scrollTop = savedScrollTop;
      return;
    }

    // Lazy virtual scroll: store display packets and row counts, but do NOT
    // pre-generate HTML strings. HTML is built on-demand in renderVisibleRows()
    // for only the visible slice + buffer (#422).
    _lastVisibleStart = -1;
    _lastVisibleEnd = -1;
    // A copy when no filter made one: a live update changes `packets` in place
    // (a new group first, then a sort), and the rows drawn, their counts and
    // the top packet's place (#1609) must stay those of this render until
    // the next one.
    _displayPackets = displayPackets === packets ? packets.slice() : displayPackets;
    _displayGrouped = groupByHash;
    _observerFilterSet = filters.observer ? new Set(filters.observer.split(',')) : null;
    _rowCounts = displayPackets.map(p => _getRowCount(p));
    _rowCountsDirty = false;
    _cumulativeOffsetsCache = null;

    // #1609: where the packet at the top is now. The rows that came in above
    // it are scrolled past before the draw, so it draws the rows around it.
    const liveRows = liveTop ? _liveTopRow(liveTop.entries, liveTop.offsets, liveTop.top, _displayPackets, _cumulativeRowOffsets(), liveMoved) : null;
    if (liveTop) _liveTopRows = liveRows;
    const moved = liveRows !== null && liveRows !== liveTop.top;
    const scrollTo = moved ? savedScrollTop + (liveRows - liveTop.top) * VSCROLL_ROW_HEIGHT : savedScrollTop;
    if (moved) scrollContainer.scrollTop = scrollTo;
    // #1621: the same packets in the same order (hex hashes, full names, the
    // detail opened or closed): the draw with the columns not yet hidden and
    // scroll anchoring moved the list 13 to 20 px. A sort, a filter or a fetch
    // keeps the scroll position, as before.
    const sameRows = !liveTop && keepTop && _sameEntries(keepTop.entries, _displayPackets)
      ? _liveTopRow(keepTop.entries, keepTop.offsets, keepTop.top, _displayPackets, _cumulativeRowOffsets(), new Set()) : null;
    if (sameRows !== null) _liveTopRows = sameRows;
    const keepRows = liveRows !== null ? liveRows : sameRows;

    attachVScrollListener();
    renderVisibleRows();

    // Restore scroll position after re-render (#431)
    if (scrollContainer) scrollContainer.scrollTop = scrollTo;
    // #1627: also when its row number stayed. A packet above it that is heard
    // again goes to the top of the list; the rows are all new then too, and
    // the browser's scroll anchoring follows them as their columns are hidden.
    // Unless another render has drawn other rows by then.
    const drawn = _displayPackets;
    if (keepRows !== null) {
      const queued = _queuedTop = { entries: drawn, offsets: _cumulativeRowOffsets(), top: keepRows };
      queueMicrotask(() => {
        if (_queuedTop === queued) _queuedTop = null;
        if (_displayPackets === drawn) _keepLiveTop(scrollContainer, tbody, keepRows);
      });
    } else {
      _queuedTop = null;
    }
  }

  // #1868 — CONTROL DISCOVER_REQ/RESP node-type + SNR display helpers.
  // node_type (RESP low nibble, single value) and filter (REQ byte, bitmask
  // of these SAME type values -- firmware checks `filter & (1 << ADV_TYPE_x)`)
  // share the ADV_TYPE_* enum already used for ADVERT role labels
  // (cmd/ingestor/decoder.go's advertRole(), firmware/src/helpers/
  // AdvertDataHelpers.h:7-12): 0 NONE, 1 CHAT, 2 REPEATER, 3 ROOM, 4 SENSOR.
  var CTRL_TYPE_LABELS = { 0: 'None', 1: 'Companion', 2: 'Repeater', 3: 'Room Server', 4: 'Sensor' };
  function ctrlTypeLabel(n) {
    return CTRL_TYPE_LABELS[n] != null ? CTRL_TYPE_LABELS[n] : ('Unknown(' + n + ')');
  }
  function ctrlFilterLabels(filter) {
    var labels = [];
    for (var bit = 0; bit <= 4; bit++) {
      if (filter & (1 << bit)) labels.push(ctrlTypeLabel(bit));
    }
    return labels;
  }
  // Firmware sends SNR as a wire-encoded int8 (value * 4); divide by 4.0 for
  // real dB, same conversion already applied to TRACE's snrValues in both
  // decoders (cmd/ingestor/decoder.go:1016, cmd/server/decoder.go:619) --
  // CONTROL's SNR just hasn't had the same conversion applied yet, and doing
  // it here (display-only) avoids any ambiguity with already-stored raw
  // values from packets ingested before this fix.
  function ctrlSnrDb(raw) {
    return (Number(raw) / 4.0).toFixed(2);
  }

  function getDetailPreview(decoded) {
    if (!decoded) return '';
    // Channel messages (GRP_TXT) — show channel name and message text
    if (decoded.type === 'CHAN' && decoded.text) {
      const ch = decoded.channel ? `<span class="chan-tag">${escapeHtml(decoded.channel)}</span> ` : '';
      const t = decoded.text.length > 80 ? decoded.text.slice(0, 80) + '…' : decoded.text;
      return `${ch}<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chat-circle"/></svg> ${escapeHtml(t)}`;
    }
    // Advertisements — show node name and role
    if (decoded.type === 'ADVERT' && decoded.name) {
      const role = decoded.flags?.repeater ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>' : decoded.flags?.room ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-house-line"/></svg>' : decoded.flags?.sensor ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-thermometer"/></svg>' : '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-radio"/></svg>';
      return `${role} <a href="#/nodes/${encodeURIComponent(decoded.pubKey)}" class="hop-link hop-named" data-hop-link="true">${escapeHtml(decoded.name)}</a>`;
    }
    // Undecrypted channel messages — show channel hash and decryption status
    if (decoded.type === 'GRP_TXT' && decoded.channelHash != null) {
      const hashHex = escapeHtml(decoded.channelHashHex || decoded.channelHash.toString(16).padStart(2, '0').toUpperCase());
      const statusLabel = decoded.decryptionStatus === 'no_key' ? 'no key' : 'decryption failed';
      return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> Ch 0x${hashHex} <span class="muted">(${statusLabel})</span>`;
    }
    // Group data (binary datagrams over channels) — #1792.
    // Envelope: channel_hash + MAC + ciphertext. When decrypted, inner is
    // data_type(uint16 LE) + data_len(1) + blob (firmware BaseChatMesh.cpp:382-385).
    if (decoded.type === 'GRP_DATA' && decoded.channelHash != null) {
      const hashHex = escapeHtml(decoded.channelHashHex || decoded.channelHash.toString(16).padStart(2, '0').toUpperCase());
      // #1796 r1 DRY: all three GRP_DATA branches below share the same
      // database-icon + `Ch 0x${hashHex}` prefix. Extract once; behavior is
      // byte-identical with the prior inline form.
      const prefix = `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-database"/></svg> Ch 0x${hashHex}`;
      // Happy path: decrypted with a parsed inner header (dataType present, no parse error).
      // Per firmware/src/helpers/BaseChatMesh.cpp:387 a data_len of 0 is a LEGITIMATE
      // empty datagram (the firmware only drops data_len > available_len). Backend
      // cmd/ingestor/decoder.go:142 marshals DecryptedBlob with `omitempty`, so an
      // empty blob is normal — render the <code> block ONLY when blob is a non-empty
      // string. The 'data_len exceeds buffer' malformed branch sets decoded.error,
      // which falls through to the explicit malformed label below.
      // #1986: name what it holds. A whole MCOimg envelope is a picture: its
      // sender and size, never its bytes (the picture is drawn only in
      // Channels). A readable type the firmware allocates gets its app name.
      const cd = window.ChannelData;
      const pic = cd ? cd.picture(decoded) : null;
      if (pic) {
        const chTag = decoded.channel ? `<span class="chan-tag">${escapeHtml(decoded.channel)}</span> ` : '';
        const from = pic.sender ? ` from ${escapeHtml(pic.sender)}` : '';
        const fmt = pic.supported ? pic.format : pic.format + ', unsupported format';
        return `${chTag}<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-camera"/></svg> Picture${from} <span class="muted">${pic.payloadBytes} bytes · ${escapeHtml(fmt)}</span>`;
      }
      const app = cd && cd.readable(decoded) ? cd.appName(Number(decoded.dataType)) : null;
      const appTag = app ? `${escapeHtml(app)} ` : '';
      if (decoded.decryptionStatus === 'decrypted' && decoded.dataType != null && !decoded.error) {
        const dt = Number(decoded.dataType).toString(16).padStart(4, '0').toUpperCase();
        const dl = decoded.dataLen != null ? Number(decoded.dataLen) : 0;
        const blob = decoded.decryptedBlob || '';
        const blobBlock = blob ? ` <code>${escapeHtml(blob.length > 32 ? blob.slice(0, 32) + '…' : blob)}</code>` : '';
        return `${prefix} ${appTag}<span class="muted">type=0x${dt} len=${dl}</span>${blobBlock}`;
      }
      // #1796 polish: decrypted-but-malformed branch. Backend leaves
      // status='decrypted' for two failure modes (decoder.go:619-654):
      //   (a) inner too short → DataType=nil
      //   (b) inner data_len exceeds buffer → DataType set, blob empty, Error set
      // Without this explicit branch we would either lie ('encrypted') or
      // render a misleading "type=0xNN len=N" header with an empty <code></code>.
      if (decoded.decryptionStatus === 'decrypted') {
        return `${prefix} <span class="muted">(decrypted, malformed)</span>`;
      }
      const statusLabel = decoded.decryptionStatus === 'no_key' ? 'no key'
        : decoded.decryptionStatus === 'decryption_failed' ? 'decryption failed'
        : 'encrypted';
      return `${prefix} <span class="muted">(${statusLabel})</span>`;
    }
    // Direct messages
    if (decoded.type === 'TXT_MSG') return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-envelope"/></svg> ${decoded.srcHash?.slice(0,8) || '?'} → ${decoded.destHash?.slice(0,8) || '?'}`;
    // Path updates
    if (decoded.type === 'PATH') return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-shuffle"/></svg> ${decoded.srcHash?.slice(0,8) || '?'} → ${decoded.destHash?.slice(0,8) || '?'}`;
    // Requests/responses (encrypted)
    if (decoded.type === 'REQ' || decoded.type === 'RESPONSE') return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> ${decoded.srcHash?.slice(0,8) || '?'} → ${decoded.destHash?.slice(0,8) || '?'}`;
    // Anonymous requests
    // #1864/#1866 — ANON_REQ carries the sender's FULL source pubkey (unlike
    // REQ/RESPONSE's 1-byte srcHash), so it's not actually anonymous to us.
    // Row preview stays synchronous -- resolves via HopResolver's already-
    // loaded node index (O(1), no live lookup per row, same reasoning as
    // CONTROL's pubkey in #1868), falling back to a truncated hex prefix.
    // srcPubKey is the current field name (#1866); ephemeralPubKey covers
    // packets decoded before that backend rename.
    if (decoded.type === 'ANON_REQ') {
      const anonKey = decoded.srcPubKey || decoded.ephemeralPubKey || '';
      const anonName = (anonKey && window.HopResolver && HopResolver.nameForKey) ? HopResolver.nameForKey(anonKey) : null;
      const anonSrc = anonName ? escapeHtml(anonName) : (anonKey ? escapeHtml(anonKey.slice(0, 8)) + '…' : 'anon');
      return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> ${anonSrc} → ${decoded.destHash?.slice(0,8) || '?'}`;
    }
    // CONTROL packets (#1802) — DISCOVER_REQ / DISCOVER_RESP body fields,
    // decoded by cmd/ingestor/decoder.go decodeControl(). Wire format:
    //   firmware/src/Mesh.cpp:69
    //   firmware/examples/simple_repeater/MyMesh.cpp:773-820
    // Subtype enum on byte0 high nibble; body fields are length-gated and
    // may be absent on truncated packets, so each is rendered only when set.
    if (decoded.type === 'CONTROL') {
      const subtype = decoded.ctrlSubtype || 'CONTROL';
      const icon = `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>`;
      const parts = [];
      if (subtype === 'DISCOVER_REQ') {
        if (decoded.ctrlFilter != null) {
          const labels = ctrlFilterLabels(Number(decoded.ctrlFilter));
          parts.push(`filter=${labels.length ? labels.join('+') : '0x' + Number(decoded.ctrlFilter).toString(16).padStart(2, '0')}`);
        }
        if (decoded.ctrlTag != null) {
          parts.push(`tag=0x${(Number(decoded.ctrlTag) >>> 0).toString(16).padStart(8, '0')}`);
        }
        if (decoded.ctrlSince != null) {
          parts.push(`since=${Number(decoded.ctrlSince) >>> 0}`);
        }
      } else if (subtype === 'DISCOVER_RESP') {
        if (decoded.ctrlNodeType != null) {
          parts.push(`type=${ctrlTypeLabel(Number(decoded.ctrlNodeType))}`);
        }
        if (decoded.ctrlSNR != null) {
          parts.push(`snr=${ctrlSnrDb(decoded.ctrlSNR)}dB`);
        }
        if (decoded.ctrlTag != null) {
          parts.push(`tag=0x${(Number(decoded.ctrlTag) >>> 0).toString(16).padStart(8, '0')}`);
        }
        if (decoded.ctrlPubKey) {
          // Row preview is synchronous/rendered per-row -- no live node
          // lookup here (that would mean one API call per visible CONTROL
          // row). Truncated to 8 hex chars, matching the same fallback
          // used elsewhere in this file (e.g. srcLabel's pubKey.slice(0,8)
          // in renderDetail) for an unresolved node identifier.
          parts.push(`pubkey=${escapeHtml(decoded.ctrlPubKey.slice(0, 8))}…`);
        }
      } else if (decoded.ctrlFlags) {
        parts.push(`flags=0x${escapeHtml(decoded.ctrlFlags)}`);
      }
      const tail = parts.length ? ` <span class="muted">${parts.join(' ')}</span>` : '';
      return `${icon} ${escapeHtml(subtype)}${tail}`;
    }
    // Companion bridge text
    if (decoded.text) return escapeHtml(decoded.text.length > 80 ? decoded.text.slice(0, 80) + '…' : decoded.text);
    // Bare adverts with just pubkey
    if (decoded.public_key) return `<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg> ${decoded.public_key.slice(0, 16)}…`;
    return '';
  }

  let selectedObservationId = null;
  // Whether the reader picked that observation (a child row, a row of the
  // detail's table, an ?obs= link) or it is only the one the list row shows.
  // Copy Link names it only when picked: the /p share link has no
  // observation (#812 M4, #1547).
  let observationPicked = false;

  // fromRow: obsRowId is the observation the list row shows, not a pick.
  // opts.keepEntry (#2117): opened by a link, a reload or Forward, in the
  // entry that names it already. Otherwise a tap on the list opens a phone's
  // sheet (bottom sheet or slide-over) in an entry of its own, so Back
  // closes it; the computer's pane beside the list keeps replacing the
  // list's entry, as does a packet that replaces one already shown.
  async function selectPacket(id, hash, prefetchedData, obsRowId, fromRow, opts) {
    selectedId = id;
    selectedObservationId = obsRowId || null;
    observationPicked = !!obsRowId && !fromRow;
    const isMobileNow = window.innerWidth <= 640;
    // #1168 review note: this branch is intentionally narrower than nodes.js /
    // observers.js. On packets, ≤640 falls through to the legacy mobile bottom
    // sheet (`isMobileNow` short-circuits before SlideOver), and SlideOver is
    // used only for the 641–1023 range. nodes.js and observers.js route into
    // SlideOver across the full ≤1023 range. Both satisfy AC#4 ("not a
    // separate page"); the per-page split is deliberate — the packets table
    // has heavier per-row affordances (hex breakdown, observations grid)
    // that the bottom sheet handles better at very narrow widths than a
    // side-anchored slide-over. Do NOT "fix" the inconsistency without
    // discussing with the issue author.
    const useSlideOver = !isMobileNow && window.SlideOver && window.SlideOver.shouldUse();
    const ownEntry = !(opts && opts.keepEntry) && (isMobileNow || !!useSlideOver) && !sheetShown();
    updatePacketsUrl({ subpath: '/' + (hash || id), obs: selectedObservationId, rowObs: fromRow ? selectedObservationId : null }, ownEntry);
    // #1662: before the redraw below, which replaces the focused row.
    const opener = useSlideOver ? _openerFocus(document.getElementById('pktBody'), id, hash) : null;
    renderTableRows();
    let panel;
    if (useSlideOver) {
      // #1056 AC#4: narrow viewports (641–1023) — open detail in slide-over
      // overlay rather than the side panel.
      const openSlideOver = () => window.SlideOver.open({
        title: hash ? ('Packet ' + String(hash).slice(0, 12)) : 'Packet detail',
        // After close, the rows are re-rendered (see onClose). Use a resolver
        // to look up the originating row in the post-render DOM by data-hash
        // / data-id, so keyboard focus restores to the actual table row.
        restoreFocus: function () {
          if (opener) return _openerTarget(opener);
          const lookup = hash || id;
          if (!lookup) return null;
          const esc = (window.CSS && CSS.escape) ? CSS.escape(String(lookup)) : String(lookup);
          return document.querySelector('#pktTable tbody tr[data-hash="' + esc + '"]')
              || document.querySelector('#pktTable tbody tr[data-id="' + esc + '"]');
        },
        onClose: function () {
          selectedId = null;
          selectedObservationId = null;
          if (_sheetQuiet === 'teardown') return;
          // #2117: the reader closed it (its close button, a swipe down,
          // Escape, the backdrop) on its own entry: Back, and update()
          // finishes on the list entry.
          if (!_sheetQuiet && sheetHistory && sheetHistory.close()) return;
          updatePacketsUrl({ subpath: '', obs: null });
          renderTableRows();
        }
      });
      // A packet that replaces the one shown closes it without a Back.
      if (window.SlideOver.isOpen()) quietly(() => { panel = openSlideOver(); });
      else panel = openSlideOver();
      panel.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
    } else if (isMobileNow) {
      // Use mobile bottom sheet
      let sheet = document.getElementById('mobileDetailSheet');
      if (!sheet) {
        sheet = document.createElement('div');
        sheet.id = 'mobileDetailSheet';
        sheet.className = 'mobile-detail-sheet';
        sheet.innerHTML = '<div class="mobile-sheet-handle"></div><button class="mobile-sheet-close" id="mobileSheetClose" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button><div class="mobile-sheet-content"></div>';
        document.body.appendChild(sheet);
        sheet.querySelector('#mobileSheetClose').addEventListener('click', closeMobileSheet);
        sheet.querySelector('.mobile-sheet-handle').addEventListener('click', closeMobileSheet);
      }
      panel = sheet.querySelector('.mobile-sheet-content');
      panel.innerHTML = '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
      sheet.classList.add('open');
    } else {
      panel = document.getElementById('pktRight');
      panel.classList.remove('empty');
      var layout = panel.closest('.split-layout');
      if (layout) layout.classList.remove('detail-collapsed');
      panel.innerHTML = '<div class="panel-resize-handle" id="pktResizeHandle"></div>' + PANEL_CLOSE_HTML + '<div class="text-center text-muted" style="padding:40px">Loading…</div>';
      initPanelResize();
    }

    try {
      const data = prefetchedData || await api(hash ? `/packets/${hash}` : `/packets/${id}`);
      // Resolve path hops for detail view
      const pkt = data.packet;
      try {
        await resolveHopsForPackets([pkt]);
      } catch {}
      panel.innerHTML = isMobileNow ? '' : (useSlideOver ? '' : ('<div class="panel-resize-handle" id="pktResizeHandle"></div>' + PANEL_CLOSE_HTML));
      const content = document.createElement('div');
      panel.appendChild(content);
      await renderDetail(content, data, selectedObservationId);
      if (!isMobileNow && !useSlideOver) initPanelResize();
    } catch (e) {
      panel.innerHTML = `<div class="text-muted">Error: ${e.message}</div>`;
    }
  }

  // Message block at the top of the packet detail: the decrypted text with
  // its channel / hops / SNR line, or the channel hash of an undecrypted
  // group message.
  function buildDetailMessageHtml(decoded, snr) {
    if (decoded.text) {
      const chLabel = decoded.channel || (decoded.channel_idx != null ? `Ch ${decoded.channel_idx}` : null) || (decoded.channelHash != null ? `Ch 0x${decoded.channelHash.toString(16)}` : '');
      const hopLabel = decoded.path_len != null ? `${decoded.path_len} hops` : '';
      const snrLabel = snr != null ? `SNR ${snr} dB` : '';
      // Every part can come from packet data, and shared channel names are
      // publicly suggestible (and may contain < > " '), so escape each one.
      const meta = [chLabel, hopLabel, snrLabel].filter(Boolean).map(escapeHtml).join(' · ');
      return `<div class="detail-message" style="padding:12px;margin:8px 0;background:var(--card-bg);border-radius:8px;border-left:3px solid var(--accent)">
        <div style="font-size:1.1em">${escapeHtml(decoded.text)}</div>
        ${meta ? `<div style="font-size:0.85em;color:var(--text-muted);margin-top:4px">${meta}</div>` : ''}
      </div>`;
    }
    if (decoded.type === 'GRP_TXT' && decoded.channelHash != null) {
      const hashHex = escapeHtml(decoded.channelHashHex || decoded.channelHash.toString(16).padStart(2, '0').toUpperCase());
      const statusLabel = decoded.decryptionStatus === 'no_key' ? 'no key' : 'decryption failed';
      return `<div class="detail-message" style="padding:12px;margin:8px 0;background:var(--card-bg);border-radius:8px;border-left:3px solid var(--warning)">
        <div style="font-size:1.1em"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> Channel Hash: 0x${hashHex} <span style="color:var(--text-muted)">(${statusLabel})</span></div>
      </div>`;
    }
    return '';
  }

  // Detail-meta "Hash Size" row for the sender-selected width (null = not
  // encoded, no row). #353: a 1-byte width renders the shared amber
  // recommendation (app.js). The row is gated on the helper's output, so a
  // width the helper rejects (null/0 or an out-of-range value) renders no row
  // at all rather than an empty <dd></dd> (#356 review round 2, finding 2).
  function hashSizeDetailHtml(hashSize) {
    const inner = renderPathHashSize(hashSize, hashSize + ' byte' + (hashSize !== 1 ? 's' : ''), { block: 'detail-hash-size' });
    return inner ? '<dt>Hash Size</dt><dd>' + inner + '</dd>' : '';
  }

  // #480: Scope row. A named/unknown scope keeps its existing display; an
  // unscoped FLOOD GRP_TXT/GRP_DATA gets the shared "no scope" marker.
  function scopeDetailHtml(pkt) {
    if (pkt.scope_name != null) {
      return '<dt>Scope</dt><dd>' + (pkt.scope_name !== '' ? escapeHtml(pkt.scope_name) : '<span style="color:var(--text-muted)">unknown scope</span>') + '</dd>';
    }
    if (pkt.payload_type !== 5 && pkt.payload_type !== 6) return '';
    const marker = renderNoScope(pkt.route_type);
    return marker ? '<dt>Scope</dt><dd>' + marker + '</dd>' : '';
  }

  async function renderDetail(panel, data, chosenObsId) {
    // The latest render of a panel wins: one that waited longer than a later
    // pick must not overwrite it (checked before the HTML is written).
    const renderToken = {};
    detailRenders.set(panel, renderToken);
    const pkt = data.packet;
    const observations = data.observations || [];

    // Per-observation rendering (issue #849):
    // When opened from a packet row (no specific observer), default to first observation.
    // When opened from an observation child row, use that observation.
    // Clicking a different observation row in the detail re-renders with that observation.
    let currentObs = null;
    const targetObsId = chosenObsId || selectedObservationId;
    if (targetObsId && observations.length) {
      currentObs = observations.find(o => String(o.id) === String(targetObsId));
    }
    if (!currentObs && observations.length) {
      currentObs = observations[0]; // fall back to first observation
    }

    // If we have a current observation, build pkt fields from it so summary is per-observation
    const effectivePkt = currentObs ? observationPacket(pkt, currentObs) : pkt;
    const decoded = getParsedDecoded(effectivePkt) || {};
    const pathHops = getParsedPath(effectivePkt) || [];

    // Compute breakdown ranges from the actually-rendered raw_hex (per-observation).
    // Single source of truth — derived from the same bytes we display, so a
    // post-#882 per-obs raw_hex with a different path length than the top-level
    // packet's raw_hex still gets accurate byte highlights.
    // #608: the route comes from THIS raw_hex's own header byte, not
    // pkt.route_type -- observations of one transmission can carry different
    // route types (ObservationResp has no route_type of its own; effectivePkt
    // only inherits pkt.route_type through the {...pkt, ...currentObs} spread
    // in observationPacket()), so pkt.route_type can describe a different
    // frame than obsRawHexForRanges.
    const obsRawHexForRanges = effectivePkt.raw_hex || pkt.raw_hex || '';
    const ranges = obsRawHexForRanges
      ? computeBreakdownRanges(obsRawHexForRanges, routeTypeFromRawHex(obsRawHexForRanges), pkt.payload_type)
      : [];

    // An observation's path_json that is not the path in the bytes shown
    // is said in the byte table (buildFieldTable, #1876), no longer as a
    // console warning: every observation without a frame of its own is
    // shown with the transmission's bytes.

    // Resolve sender GPS — from the packet directly, or from a known node in
    // the DB. #598 r2 F5 — one implementation, shared with the map route view,
    // so hop 0 is anchored on the same point in both.
    const senderPos = await senderPosition(decoded);

    // #1397: a cold link can get here before /api/config/client, and the
    // margin needs its SF threshold. Bounded; settled at once on a warm page.
    if (window.meshConfigReadyWithin) await window.meshConfigReadyWithin(2000);

    // #1868 — CONTROL DISCOVER_RESP carries a responder pubkey (full 32B or
    // 8B prefix) with no name attached. /api/nodes/{pubkey} already handles
    // prefix resolution server-side (issue #772's short-URL fallback), so
    // this works for both lengths the same way. Falls back to null (plain
    // truncated hex in buildFieldTable) when unresolved/unknown/blacklisted.
    let ctrlPubKeyNode = null;
    if (decoded.type === 'CONTROL' && decoded.ctrlPubKey) {
      const nd = await api(`/nodes/${decoded.ctrlPubKey}`, { ttl: 30000 }).catch(() => null);
      if (nd?.node?.public_key) ctrlPubKeyNode = nd.node;
    }

    // #1864/#1866 — ANON_REQ carries the sender's FULL source pubkey (32B,
    // no prefix ambiguity), so it's not actually anonymous -- resolve it to
    // a node the same way CONTROL's DISCOVER_RESP pubkey is resolved above.
    // srcPubKey is the current field name; ephemeralPubKey is the fallback
    // for packets decoded before the backend rename (#1866).
    let anonReqSenderNode = null;
    const anonReqSenderKey = decoded.srcPubKey || decoded.ephemeralPubKey || '';
    if (decoded.type === 'ANON_REQ' && anonReqSenderKey) {
      const nd = await api(`/nodes/${anonReqSenderKey}`, { ttl: 30000 }).catch(() => null);
      if (nd?.node?.public_key) anonReqSenderNode = nd.node;
    }

    // Resolve only holes in THIS selected observation. Canonical entries are
    // read directly at render time, never promoted to prefix-wide certainty.
    // This stays the fallback source for the hop rows: it only ever writes the
    // same context-free global guess the list would compute for that prefix,
    // so the detail pane cannot change what the packets list shows.
    if (pathHops.length) {
      try {
        await resolveHopsForPackets([effectivePkt]);
      } catch {}
    }

    // #598 — infer the shown observation's hops as ONE path, anchored on the
    // observer that heard it, and keep them by position: a prefix seen twice in
    // a path can be two nodes. The aggregate row gets the same for the packet's
    // own (longest) path. Display only — the stored resolved_path is a hint and
    // is never rewritten (#1283).
    //
    // The neighbour graph is evidence, not a prerequisite, and is NOT awaited:
    // until the first one lands the pane renders without it, and the inferred
    // hop rows are redrawn in place when it does (end of this function).
    let pathEntries = null, aggregateEntries = null, inferFor = null, graphLanding = null;
    if (pathHops.length) {
      try {
        await ensureHopResolver();
        const graphLoad = ensureHopAffinity();
        if (!hasHopAffinity()) graphLanding = graphLoad;
        const origin = senderPos;
        // `frame` is where the provenance check reads direction/raw_hex:
        // observationPacket() keeps the aggregate packet's bytes as a display
        // fallback, which is not this observation's own frame (#165/#608).
        inferFor = (row, frame) => {
          const [lat, lon] = observerPosition(row.observer_id);
          return inferObservationPath(row, lat === null ? null : { lat, lon }, origin, frame || row);
        };
        pathEntries = inferFor(effectivePkt, currentObs || pkt);
        if (observations.length > 1) {
          // #598 r2 nit 7 — the aggregate row shows the packet's LONGEST
          // observed path, which one particular observation reported. Its
          // provenance is that observation's frame; the transmission row's
          // raw_hex describes the first-ingested frame, which may be a
          // different observation's, so it is not evidence for this path.
          // #598 r3 C — matched on the observer too: two observers can report
          // the same path, and only the packet row's own observer's frame
          // says anything about the row's path.
          const aggregateFrame = aggregateFrameFor(pkt, observations);
          aggregateEntries = inferFor(pkt, aggregateFrame);
        }
      } catch (e) {
        console.warn('[packets] path inference failed:', e);
      }
    }

    // Sender-selected hash width from the path byte. Read it from the SAME
    // frame the rest of the panel describes (the selected observation's
    // raw_hex, see buildFieldTable's argument below) -- observations of one
    // transmission can carry different route types, so the original frame's
    // header would otherwise contradict the byte breakdown.
    const hashSize = senderPathHashSize(effectivePkt.raw_hex || pkt.raw_hex);

    const size = effectivePkt.raw_hex ? Math.floor(effectivePkt.raw_hex.length / 2) : (pkt.raw_hex ? Math.floor(pkt.raw_hex.length / 2) : 0);
    const typeName = payloadTypeName(pkt.payload_type);
    // #1986: the title names what a channel data packet holds; the Payload
    // Type row below keeps the protocol's own label.
    const titleTypeName = rowTypeName(pkt.payload_type, decoded);

    const snr = effectivePkt.snr ?? decoded.SNR ?? decoded.snr ?? null;
    const rssi = effectivePkt.rssi ?? decoded.RSSI ?? decoded.rssi ?? null;
    const hasRawHex = !!(effectivePkt.raw_hex || pkt.raw_hex);

    const messageHtml = buildDetailMessageHtml(decoded, snr);

    const obsCount = data.observation_count || observations.length || 1;
    const uniqueObservers = new Set(observations.map(o => o.observer_id)).size;

    // Propagation time: spread between first and last observation
    let propagationHtml = '—';
    if (observations.length >= 2) {
      const times = observations.map(o => new Date(o.timestamp).getTime()).filter(t => !isNaN(t));
      if (times.length >= 2) {
        const first = Math.min(...times);
        const last = Math.max(...times);
        const spread = last - first;
        if (spread < 1000) {
          propagationHtml = `${spread}ms`;
        } else if (spread < 60000) {
          propagationHtml = `${(spread / 1000).toFixed(1)}s`;
        } else {
          propagationHtml = `${(spread / 60000).toFixed(1)}m`;
        }
        propagationHtml += ` <span style="color:var(--text-muted);font-size:0.85em">(${obsCount} obs × ${uniqueObservers} observers)</span>`;
      }
    }

    // Location: from ADVERT lat/lon, or from known node via pubkey/sender name.
    // Issue #1281: only render the row when we actually have transmitter GPS.
    // Non-ADVERT packets don't carry GPS in the unencrypted payload, so the row
    // would otherwise render as "—" and waste a slot on ~90% of packet types.
    let locationHtml = '';
    let locationNodeKey = null;
    if (decoded.lat != null && decoded.lon != null && !(decoded.lat === 0 && decoded.lon === 0)) {
      locationNodeKey = decoded.pubKey || decoded.srcPubKey || '';
      const nodeName = decoded.name || '';
      locationHtml = `${decoded.lat.toFixed(5)}, ${decoded.lon.toFixed(5)}`;
      if (nodeName) locationHtml = `${escapeHtml(nodeName)} — ${locationHtml}`;
      if (locationNodeKey) locationHtml += ` <a href="#/map?node=${encodeURIComponent(locationNodeKey)}" class="loc-map-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg>map</a>`;
    } else {
      // Try to resolve sender node location from nodes list
      const senderKey = decoded.pubKey || decoded.srcPubKey;
      const senderName = decoded.sender || decoded.name;
      if (senderKey || senderName) {
        try {
          const nodeData = senderKey ? await api(`/nodes/${senderKey}`, { ttl: 30000 }).catch(() => null) : null;
          if (nodeData && nodeData.node && nodeData.node.lat && nodeData.node.lon) {
            locationNodeKey = nodeData.node.public_key;
            locationHtml = `${nodeData.node.lat.toFixed(5)}, ${nodeData.node.lon.toFixed(5)}`;
            if (nodeData.node.name) locationHtml = `${escapeHtml(nodeData.node.name)} — ${locationHtml}`;
            locationHtml += ` <a href="#/map?node=${encodeURIComponent(locationNodeKey)}" class="loc-map-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg>map</a>`;
          } else if (senderName && !senderKey) {
            // Search by name
            const searchData = await api(`/nodes/search?q=${encodeURIComponent(senderName)}`, { ttl: 30000 }).catch(() => null);
            const match = searchData && searchData.nodes && searchData.nodes[0];
            if (match && match.lat && match.lon) {
              locationNodeKey = match.public_key;
              locationHtml = `${match.lat.toFixed(5)}, ${match.lon.toFixed(5)}`;
              locationHtml = `${escapeHtml(match.name)} — ${locationHtml}`;
              locationHtml += ` <a href="#/map?node=${encodeURIComponent(locationNodeKey)}" class="loc-map-link"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-pin"/></svg>map</a>`;
            }
          }
        } catch {}
      }
    }

    const anomalyBanner = decoded.anomaly
      ? `<div class="anomaly-banner" style="background:var(--warning, #f0ad4e); color:#000; padding:8px 12px; border-radius:4px; margin-bottom:8px; font-weight:600;"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Anomaly: ${escapeHtml(decoded.anomaly)}</div>`
      : '';

    // Hop count display: use pathHops length (= effective observation's path_json).
    // The raw_hex/path_json mismatch warning is logged above for diagnostics; the UI
    // must stay self-consistent — top pill names and byte breakdown rows must agree.
    const displayHopCount = pathHops.length;
    const obsIndicator = currentObs && observations.length > 1
      ? `<span style="font-size:0.8em;color:var(--text-muted);margin-left:6px">(observation ${observations.indexOf(currentObs) + 1} of ${observations.length})</span>`
      : '';

    // #1279 P2 #3 — Transport codes detail row (firmware/src/Packet.h:46,
    // parsed at cmd/server/decoder.go:492-498). Present on TRANSPORT_FLOOD/
    // TRANSPORT_DIRECT routes only.
    var tcCode1 = '—', tcCode2 = '—', tcShow = false;
    if (decoded.transportCodes) {
      tcShow = true;
      if (decoded.transportCodes.code1) tcCode1 = String(decoded.transportCodes.code1).toUpperCase();
      if (decoded.transportCodes.code2) tcCode2 = String(decoded.transportCodes.code2).toUpperCase();
    }
    var transportCodesRow = tcShow
      ? `<dt>Transport Codes</dt><dd class="transport-codes">Code1: <code>${escapeHtml(tcCode1)}</code> · Code2: <code>${escapeHtml(tcCode2)}</code></dd>`
      : '';

    // #1279 P2 #5 — RAW_CUSTOM detail row (firmware/src/Mesh.cpp:577).
    var rawCustomRow = '';
    if (pkt.payload_type === 15 && decoded.type === 'RAW_CUSTOM') {
      var rl = decoded.rawLength != null ? decoded.rawLength + ' byte' + (decoded.rawLength === 1 ? '' : 's') : '—';
      var ft = decoded.firstByteTag ? String(decoded.firstByteTag).toUpperCase() : '—';
      rawCustomRow = `<dt>Raw Custom</dt><dd class="raw-custom-detail">Length: <code>${escapeHtml(rl)}</code> · First byte tag: <code>${escapeHtml(ft)}</code></dd>`;
    }

    // #1458 P0-A — semantic identity header (type badge + decoded summary +
    // src→dst). Replaces the prior byte-count title that buried packet
    // identity behind a byte counter (#1458 P0-A).
    const semanticSummary = getDetailPreview(decoded);
    // #1864/#1866 — ANON_REQ's sender is anonReqSenderNode's resolved name
    // (if known) or its srcPubKey/ephemeralPubKey (not srcHash/pubKey, which
    // it doesn't carry).
    // #1986: a picture's sender is the name in its envelope (untrusted
    // text, escaped below like a channel message's sender).
    const detailPicture = window.ChannelData ? window.ChannelData.picture(decoded) : null;
    const srcLabel = decoded.sender || (detailPicture && detailPicture.sender) || decoded.name || (decoded.srcHash ? decoded.srcHash.slice(0,8) : null) || (decoded.pubKey ? decoded.pubKey.slice(0,8) + '…' : null) || (anonReqSenderNode ? anonReqSenderNode.name || anonReqSenderNode.public_key.slice(0,8) + '…' : null) || (anonReqSenderKey ? anonReqSenderKey.slice(0,8) + '…' : null);
    const dstLabel = decoded.recipient || (decoded.destHash ? decoded.destHash.slice(0,8) : null);
    const srcDstHtml = (srcLabel || dstLabel)
      ? `<div class="detail-srcdst">${escapeHtml(srcLabel || '?')} <span class="arrow">→</span> ${escapeHtml(dstLabel || (decoded.channel ? (String(decoded.channel).startsWith('#') ? decoded.channel : '#' + decoded.channel) : '?'))}</div>`
      : '';

    if (detailRenders.get(panel) !== renderToken) return;
    panel.innerHTML = `
      ${anomalyBanner}
      <div class="detail-title">
        <span class="badge badge-${payloadTypeColor(pkt.payload_type)}">${escapeHtml(titleTypeName)}</span>
        ${semanticSummary ? `<span class="detail-summary">${semanticSummary}</span>` : ''}
        ${displayHopCount > 0 ? `<span class="badge badge-info">${displayHopCount} hop${displayHopCount !== 1 ? 's' : ''}</span>` : ''}
      </div>
      ${srcDstHtml}
      <div class="detail-hash">${pkt.hash || 'Packet #' + pkt.id}${obsIndicator}</div>
      ${messageHtml}
      <dl class="detail-meta">
        <dt>Payload Type</dt><dd><span class="badge badge-${payloadTypeColor(pkt.payload_type)}">${typeName}</span></dd>
        <dt>Path</dt><dd>${displayHopCount > 0 ? `<span class="badge badge-info">${displayHopCount} hop${displayHopCount !== 1 ? 's' : ''}</span> ` + '<span class="detail-path-hops">' + renderPath(pathHops, effectivePkt.observer_id, { packet: effectivePkt, entries: pathEntries }) + '</span>' : '— (direct)'}</dd>
        <dt>Timestamp</dt><dd>${renderTimestampCell(effectivePkt.timestamp)}</dd>
        <dt>Observer</dt><dd>${escapeHtml(obsNameOnly(effectivePkt.observer_id))}${obsIataBadge(effectivePkt)}</dd>
        ${locationHtml ? `<dt>Location</dt><dd>${locationHtml}</dd>` : ''}
        <dt>SNR / RSSI</dt><dd>${snr != null ? snr + ' dB' : '—'} / ${rssi != null ? rssi + ' dBm' : '—'}</dd>
        ${scoreMarginDetailHtml(effectivePkt.score, snr)}
        <dt>Route Type</dt><dd>${routeTypeName(pkt.route_type)}</dd>
        ${scopeDetailHtml(pkt)}
        ${hashSizeDetailHtml(hashSize)}
        <dt>Propagation</dt><dd>${propagationHtml}</dd>
        ${transportCodesRow}
        ${rawCustomRow}
        ${effectivePkt.direction ? `<dt>Direction</dt><dd>${escapeHtml(effectivePkt.direction)}</dd>` : ''}
      </dl>
      <div class="detail-actions">
        <button class="copy-link-btn" data-packet-hash="${pkt.hash || ''}" data-packet-id="${pkt.id}" title="Copy link to this packet"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-link"/></svg> Copy Link</button>
        ${pkt.hash ? `<button class="detail-map-link" data-view-path="${escapeHtml(pkt.hash)}" title="Open the packet-path map for this packet"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-path"/></svg> View Path</button>` : ''}
        ${pathHops.length ? `<button class="detail-map-link" id="viewRouteBtn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-map-trifold"/></svg> View route on map</button>` : ''}
        ${pkt.hash ? `<a href="#/traces/${pkt.hash}" class="detail-map-link" style="text-decoration:none"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-magnifying-glass"/></svg> Trace</a>` : ''}
        <button class="replay-live-btn" title="Replay this packet on the live map"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-play"/></svg> Replay</button>
      </div>

      ${(hasRawHex || Object.keys(decoded).length) ? `<details class="detail-technical"${(typeof window !== 'undefined' && window.innerWidth > 480) ? ' open' : ''}>
        <summary>Show raw bytes</summary>
        ${hasRawHex ? `<div class="hex-legend">${buildHexLegend(ranges)}</div>
        <div class="hex-dump">${createColoredHexDump(effectivePkt.raw_hex || pkt.raw_hex, ranges)}</div>` : ''}

        ${hasRawHex ? buildFieldTable(effectivePkt.raw_hex ? effectivePkt : pkt, decoded, pathHops, ranges, ctrlPubKeyNode, anonReqSenderNode, effectivePkt, pathEntries) : buildDecodedTable(decoded)}
      </details>` : ''}

      ${observations.length > 1 ? `
      <div class="detail-observations" style="margin-top:16px">
        <div style="font-weight:600;margin-bottom:6px">Observations (${observations.length})</div>
        <table class="detail-obs-table" style="width:100%;border-collapse:collapse;font-size:0.9em">
          <thead><tr style="border-bottom:1px solid var(--border)">
            <th>Observer</th>
            <th>Hops</th>
            <th>SNR</th>
            <th>RSSI</th>
            <th title="Firmware packet score, 0-1000">Score</th>
            <th title="${escapeHtml(window.LinkMargin.explain())}">Margin</th>
            <th>Time</th>
          </tr></thead>
          <tbody>${observations.map(o => {
            const oPath = getParsedPath(o);
            const isCurrent = currentObs && String(o.id) === String(currentObs.id);
            return `<tr class="detail-obs-row${isCurrent ? ' observation-current' : ''}" data-obs-id="${o.id}" style="cursor:pointer;${isCurrent ? 'background:var(--accent-bg, rgba(0,122,255,0.1))' : ''}" title="Click to view this observation">
              <td>${escapeHtml(obsNameOnly(o.observer_id))}${obsIataBadge(o)}</td>
              <td>${oPath.length}</td>
              <td>${o.snr != null ? o.snr + ' dB' : '—'}</td>
              <td>${o.rssi != null ? o.rssi + ' dBm' : '—'}</td>
              <td data-col="score">${window.LinkMargin.formatScore(o.score)}</td>
              <td data-col="margin">${window.LinkMargin.formatMargin(window.LinkMargin.marginForSnr(o.snr))}</td>
              <td>${renderTimestampCell(o.timestamp)}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>` : ''}

      ${observations.length > 1 ? (() => {
        // Cross-observer aggregate (Option B): show longest observed path across all observers
        const aggregatePath = getParsedPath(pkt) || [];
        return `<div class="detail-aggregate" style="margin-top:12px;padding:10px;background:var(--card-bg);border-radius:6px;border:1px solid var(--border);font-size:0.9em">
          <div style="font-weight:600;margin-bottom:4px;color:var(--text-muted)">Cross-observer aggregate</div>
          <div>Longest observed path: ${aggregatePath.length ? `${aggregatePath.length} hops — <span class="detail-aggregate-hops">${renderPath(aggregatePath, pkt.observer_id, { packet: pkt, entries: aggregateEntries })}</span>` : '— (direct)'}</div>
          <div style="font-size:0.8em;color:var(--text-muted);margin-top:2px">Longest path seen across all ${uniqueObservers} observer${uniqueObservers !== 1 ? 's' : ''}</div>
        </div>`;
      })() : ''}
    `;

    // Wire up observation row click handlers — re-render detail with clicked observation
    panel.querySelectorAll('.detail-obs-row').forEach(row => {
      row.addEventListener('click', () => {
        const obsId = row.dataset.obsId;
        selectedObservationId = obsId;
        observationPicked = true;
        // Update URL hash to reflect selected observation (deep linking).
        // This detail renders on the packets list and on the standalone
        // #/packet/<id> page; each writer only writes on its own route.
        updatePacketsUrl({ subpath: '/' + (pkt.hash || pkt.id), obs: obsId });
        updatePacketPageUrl(obsId);
        renderDetail(panel, data, obsId);
      });
    });

    // Wire up View Path button -- same modal as the shareable ?viewPath=1
    // deep link (packet-path-map.js), opened in place rather than requiring
    // a URL round-trip. Not gated on pathHops.length: the modal plots every
    // station that heard the packet, not just the deepest relay chain, so a
    // direct-only reception still has a spread worth visualizing.
    const viewPathBtn = panel.querySelector('[data-view-path]');
    if (viewPathBtn) {
      viewPathBtn.addEventListener('click', () => {
        openViewPath(viewPathBtn.dataset.viewPath, false);
        // The modal (or its load-error notice, #978) is in the DOM now: add ?viewPath=1 like a shared link
        // has it, so a reload reopens it (#167). Closing drops it again.
        updatePacketsUrl();
      });
    }

    // Wire up copy link button
    const copyLinkBtn = panel.querySelector('.copy-link-btn');
    if (copyLinkBtn) {
      copyLinkBtn.addEventListener('click', () => {
        // #812 M4: /p?packet=<hash> when packet sharing is on (a chat
        // previews it as the packet card), else the plain link of before;
        // a selected observation keeps the plain ?obs= link.
        const url = window.PacketShare.copyURL(copyLinkBtn.dataset.packetHash, { obs: (observationPicked && selectedObservationId) || null, id: copyLinkBtn.dataset.packetId });
        window.copyToClipboard(url, () => {
          copyLinkBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check-circle"/></svg> Copied!';
          setTimeout(() => { copyLinkBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-link"/></svg> Copy Link'; }, 1500);
        });
      });
    }

    // Wire up replay button
    const replayBtn = panel.querySelector('.replay-live-btn');
    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        sessionStorage.setItem('replay-packet', JSON.stringify(
          buildReplayPackets(pkt, data, { typeName, decoded, pathHops, obsName })));
        window.location.hash = '#/live';
      });
    }

    // Wire up view route on map button
    const routeBtn = panel.querySelector('#viewRouteBtn');
    if (routeBtn && pathHops.length) {
      routeBtn.addEventListener('click', () => {
        try {
          // #598 — nothing is resolved here. This handler used to compute
          // resolvedKeys, origin, destination and allPaths and then throw them
          // away: the navigation below is a URL, and the map page rebuilds the
          // whole payload (and now infers the chosen observation's hops with
          // the same shared helper this pane uses).
          // #1418/#1419: navigate via deep-link URL only. The map page's
          // loadRouteFromDeepLink() re-fetches the packet from the API and
          // builds the full payload (incl. packetContext) consistently.
          // SessionStorage was unreliable — the deep-link path includes
          // packetContext but the sessionStorage payload didn't, leading
          // to missing chip + facts when entered from the packets page.
          const obsId = currentObs ? currentObs.id : (observations[0] && observations[0].id);
          const pkHash = pkt.hash || pkt.packet_hash;
          const obsPart = obsId ? '&obs=' + encodeURIComponent(obsId) : '';
          // Tufte audit fix: close ALL mobile packet panels so operator lands
          // on the route view, not behind a still-visible detail sheet.
          // Three different panels exist depending on viewport + flow:
          //   - #pktRight (desktop split-pane)
          //   - .slide-over-panel (mid-width SlideOver)
          //   - #mobileDetailSheet (small-mobile bottom sheet)
          if (window.innerWidth <= 767) {
            try { closeDetailPanel(); } catch (_) {}
            // The route view is a new entry, not a Back, and the packet's
            // entry keeps its address, so Back from the map returns to it
            // (#2117), as with the bottom sheet.
            try { if (window.SlideOver && window.SlideOver.close) quietly(() => window.SlideOver.close(), 'teardown'); } catch (_) {}
            try {
              const sheet = document.getElementById('mobileDetailSheet');
              if (sheet) sheet.classList.remove('open');
            } catch (_) {}
          }
          window.location.hash = '#/map?packet=' + encodeURIComponent(pkHash) + obsPart;
        } catch {
          window.location.hash = '#/map';
        }
      });
    }

    // #598 — the first neighbour graph landed after this render: redraw its
    // inferred hop rows with the graph, unless the panel has been rendered
    // again since (another observation clicked).
    if (graphLanding && inferFor) {
      graphLanding.then(landed => {
        if (!landed || detailRenders.get(panel) !== renderToken) return;
        refreshDetailHops(panel, {
          pathHops: pathHops, observerId: effectivePkt.observer_id, packet: effectivePkt,
          entries: inferFor(effectivePkt, currentObs || pkt),
          aggregatePath: getParsedPath(pkt), aggregateObserverId: pkt.observer_id, aggregatePacket: pkt,
          aggregateEntries: observations.length > 1
            ? inferFor(pkt, aggregateFrameFor(pkt, observations))
            : null,
        });
      });
    }
  }

  // #598 r2 nit 7 / r3 C — the frame behind the cross-observer aggregate row.
  // That row renders the packet's longest observed path, so its provenance is
  // the observation that reported THAT path for THIS row's observer. Two
  // observers can report the same path, and an observation of another observer
  // says nothing about this row; `{}` when none matches means no anchor.
  function aggregateFrameFor(pkt, observations) {
    return (observations || []).find(o =>
      o.path_json === pkt.path_json && o.observer_id === pkt.observer_id) || {};
  }

  // #598 — redraw the inferred hop rows of an already-rendered detail pane in
  // place: the Path row, the cross-observer aggregate row and the byte
  // breakdown's hop names. Everything else in the pane stays as it is. The
  // candidate popovers keep working because hop-display.js dismisses through
  // one delegated document listener, not listeners bound at render time.
  function refreshDetailHops(panel, v) {
    const path = panel.querySelector('.detail-path-hops');
    if (path) path.innerHTML = renderPath(v.pathHops, v.observerId, { packet: v.packet, entries: v.entries });
    const agg = panel.querySelector('.detail-aggregate-hops');
    if (agg && v.aggregateEntries) {
      agg.innerHTML = renderPath(v.aggregatePath, v.aggregateObserverId, { packet: v.aggregatePacket, entries: v.aggregateEntries });
    }
    panel.querySelectorAll('.detail-hop-name').forEach(el => {
      const i = Number(el.dataset.hopIdx);
      if (v.entries && v.entries[i]) el.innerHTML = renderHop(String(v.pathHops[i] || '').toUpperCase(), v.entries[i]);
    });
  }

  function buildDecodedTable(decoded) {
    let rows = '';
    for (const [k, v] of Object.entries(decoded)) {
      if (v === null || v === undefined) continue;
      rows += `<tr><td style="font-weight:600;padding:4px 8px">${escapeHtml(k)}</td><td style="padding:4px 8px">${escapeHtml(String(v))}</td></tr>`;
    }
    return rows ? `<table class="detail-decoded" style="width:100%;border-collapse:collapse;margin-top:8px">${rows}</table>` : '';
  }

  // #391 — `pathHops` belongs to one observation, but the caller falls back to
  // the aggregate packet's bytes when that observation carries no raw_hex of
  // its own. `hopPkt` keeps the hop rows with the packet that reported the
  // hops, so the byte table can never pair one packet's hops with another's
  // observer and canonical path. It defaults to the byte source.
  // #598 — `hopEntries` are the inferred entries for `pathHops`, aligned by
  // position. When absent (inference unavailable) the per-prefix lookup stands.
  function buildFieldTable(pkt, decoded, pathHops, ranges, ctrlPubKeyNode, anonReqSenderNode, hopPkt, hopEntries) {
    const buf = pkt.raw_hex || '';
    const hopOwner = hopPkt || pkt;
    const size = Math.floor(buf.length / 2);
    let rows = '';
    // #1876: the route of these bytes, from their own header byte, as the hex
    // legend above reads it (#608): an observation's packet carries the
    // transmission's route_type, which need not be these bytes' route.
    const routeType = routeTypeFromRawHex(buf) ?? pkt.route_type;

    // Header section
    rows += sectionRow('Header', 'section-header');
    rows += fieldRow(0, 'Header Byte', '0x' + (buf.slice(0, 2) || '??'), `Route: ${routeTypeName(routeType)}, Payload: ${payloadTypeName(pkt.payload_type)}`);

    // Transport codes come BEFORE path length for transport routes (bytes 1-4)
    let off = 1;
    if (isTransportRoute(routeType)) {
      rows += sectionRow('Transport Codes', 'section-transport');
      rows += fieldRow(off, 'Next Hop', buf.slice(off * 2, (off + 2) * 2), '');
      rows += fieldRow(off + 2, 'Last Hop', buf.slice((off + 2) * 2, (off + 4) * 2), '');
      off += 4;
    }

    // Path length byte is at current offset (byte 1 for non-transport, byte 5 for transport)
    const pathLenOffset = off;
    const pathByte0 = parseInt(buf.slice(off * 2, off * 2 + 2), 16);
    const hashCountVal = isNaN(pathByte0) ? '?' : (pathByte0 & 0x3F);
    const headerByte = parseInt(buf.slice(0, 2), 16);
    const pathBytesAreHops = !isNaN(headerByte) && ((headerByte >> 2) & 0x0F) !== 9;
    // #282 (7): derive the encoded hash size from the SAME path-length byte this
    // row shows -- pathByte0 at offset `off`, taken from routeType. #322
    // (1): the width rules themselves live in one place, pathHashSizeFromByte()
    // in app.js, shared with senderPathHashSize(); this caller just hands it the
    // byte it already read plus routeType, which comes from the same header
    // byte (#1876), so the printed byte and its hash_size label always
    // describe the same bytes. The helper returns null for a non-hop path
    // (TRACE carries SNR), a 0b11 width field (no 4-byte width -- the backend
    // evidence model only knows 1/2/3, see observed_path_hash_sizes.go), and
    // sendZeroHop's 0x00 direct marker; the branches below only pick the wording
    // for each null case.
    const encodedHashSize = pathHashSizeFromByte(pathByte0, routeType, headerByte);
    let pathDescription;
    if (encodedHashSize != null) {
      pathDescription = `hash_size=${encodedHashSize} byte${encodedHashSize !== 1 ? 's' : ''}, hash_count=${hashCountVal}`;
    } else if (!pathBytesAreHops) {
      pathDescription = `hash_count=${hashCountVal} (TRACE: path bytes are SNR, not a hash width)`;
    } else if (!isNaN(pathByte0) && (pathByte0 >> 6) === 3) {
      pathDescription = `hash_count=${hashCountVal} (width bits 7-6 = 3: not a valid hash size, 1-3 bytes only)`;
    } else {
      pathDescription = `hash_count=${hashCountVal} (no encoded hash size)`;
    }
    rows += fieldRow(off, 'Path Length', '0x' + (buf.slice(off * 2, off * 2 + 2) || '??'), pathDescription);
    off += 1;

    // Path — the hops these bytes hold (#1876). When they are the path this
    // observation reported (path_json), its names and inferred entries
    // label them, as before. An observation with no frame of its own is
    // shown with the transmission's raw_hex, whose path can be another
    // observer's: then the rows are the bytes' hops, named only by the
    // per-prefix guess the packets list uses, and one note says the
    // observation reported another path (shown in the summary above). TRACE
    // path bytes are SNR values, not hops: its rows stay path_json's.
    // A frame cut short holds the start of its path (#1877): when its path
    // length byte declares the observation's hops and the hops present are
    // their start, it is the observation's own path, and a hop past the end
    // keeps its row and says it is not in these bytes.
    const hashSize = isNaN(pathByte0) ? 1 : ((pathByte0 >> 6) + 1);
    const hopCount = pathByte0 & 0x3F;
    const byteHops = pathBytesAreHops && !isNaN(pathByte0) ? pathHopsInBytes(buf, off, hopCount, hashSize) : null;
    const ownPath = !byteHops || samePath(buf.slice(off * 2, (off + hopCount * hashSize) * 2), hopCount, hashSize, pathHops);
    const hops = ownPath ? pathHops : byteHops;
    if (hops.length > 0) {
      rows += sectionRow('Path (' + hops.length + ' hops)', 'section-path');
      const hopRp = ownPath ? canonicalPath(hopOwner, hops) : null;
      const entries = ownPath && hopEntries && hopEntries.length === hops.length ? hopEntries : null;
      for (let i = 0; i < hops.length; i++) {
        const hopOff = off + i * hashSize;
        const hex = String(hops[i] || '').toUpperCase();
        // #598 — the span is the redraw target when the neighbour graph
        // lands; that redraw names the observation's hops, so other bytes
        // get none.
        const label = ownPath
          ? `Hop ${i} — <span class="detail-hop-name" data-hop-idx="${i}">${HopDisplay.renderHop(hex, entries ? entries[i] : hopEntryFor(hops[i], hopRp, i))}</span>`
          : `Hop ${i} — ${HopDisplay.renderHop(hex, hopCacheGet(hex))}`;
        rows += fieldRow(hopOff, label, escapeHtml(hex), byteHops && i >= byteHops.length ? 'not in these bytes (cut short)' : '');
      }
      off += hashSize * hops.length;
    }
    if (!ownPath) rows += pathNoteRow(pathHops);

    // TRACE SNR values (from header path bytes, decoded by backend)
    if (decoded.type === 'TRACE' && decoded.snrValues && decoded.snrValues.length > 0) {
      rows += sectionRow('SNR Path (' + decoded.snrValues.length + ' hops completed)', 'section-path');
      for (let i = 0; i < decoded.snrValues.length; i++) {
        const snr = decoded.snrValues[i];
        const snrStr = (snr >= 0 ? '+' : '') + snr.toFixed(2) + ' dB';
        rows += fieldRow('', 'SNR (hop ' + i + ')', snrStr, '');
      }
    }

    // Payload
    rows += sectionRow('Payload — ' + payloadTypeName(pkt.payload_type), 'section-payload');

    if (decoded.type === 'ADVERT') {
      if (encodedHashSize != null) rows += fieldRow(pathLenOffset, 'Advertised Hash Size', encodedHashSize + ' byte' + (encodedHashSize !== 1 ? 's' : ''), 'From path byte 0x' + (buf.slice(pathLenOffset * 2, pathLenOffset * 2 + 2) || '??') + ' — bits 7-6 = ' + (encodedHashSize - 1));
      rows += fieldRow(off, 'Public Key (32B)', truncate(decoded.pubKey || '', 24), '');
      rows += fieldRow(off + 32, 'Timestamp (4B)', decoded.timestampISO || '', 'Unix: ' + (decoded.timestamp || ''));
      rows += fieldRow(off + 36, 'Signature (64B)', truncate(decoded.signature || '', 24), '');
      if (decoded.flags) {
        const _typeLabels = {1:'Companion',2:'Repeater',3:'Room Server',4:'Sensor'};
        const _typeName = _typeLabels[decoded.flags.type] || ('Unknown(' + decoded.flags.type + ')');
        const _boolFlags = [decoded.flags.hasLocation && 'location', decoded.flags.hasName && 'name'].filter(Boolean);
        const _flagDesc = _typeName + (_boolFlags.length ? ' + ' + _boolFlags.join(', ') : '');
        rows += fieldRow(off + 100, 'App Flags', '0x' + (decoded.flags.raw?.toString(16).padStart(2,'0') || '??'), _flagDesc);
        let fOff = off + 101;
        if (decoded.flags.hasLocation) {
          rows += fieldRow(fOff, 'Latitude', decoded.lat?.toFixed(6) || '', '');
          rows += fieldRow(fOff + 4, 'Longitude', decoded.lon?.toFixed(6) || '', '');
          fOff += 8;
        }
        if (decoded.flags.hasName) {
          rows += fieldRow(fOff, 'Node Name', decoded.pubKey ? `<a href="#/nodes/${encodeURIComponent(decoded.pubKey)}" class="hop-link hop-named" data-hop-link="true">${escapeHtml(decoded.name || '')}</a>` : escapeHtml(decoded.name || ''), '');
        }
      }
    } else if (decoded.type === 'GRP_TXT') {
      const hashHex = escapeHtml(decoded.channelHashHex || (decoded.channelHash != null ? decoded.channelHash.toString(16).padStart(2, '0').toUpperCase() : '??'));
      const statusLabel = decoded.decryptionStatus === 'no_key' ? '(no key)' : decoded.decryptionStatus === 'decryption_failed' ? '(decryption failed)' : '';
      rows += fieldRow(off, 'Channel Hash', `0x${hashHex} ${statusLabel}`, '');
      rows += fieldRow(off + 1, 'MAC (2B)', decoded.mac || '', '');
      rows += fieldRow(off + 3, 'Encrypted Data', truncate(decoded.encryptedData || '', 30), '');
    } else if (decoded.type === 'CHAN') {
      rows += fieldRow(off, 'Channel', escapeHtml(decoded.channel || `0x${(decoded.channelHash || 0).toString(16)}`), '');
      rows += fieldRow(off + 1, 'Sender', escapeHtml(decoded.sender || '—'), '');
      if (decoded.sender_timestamp) rows += fieldRow(off + 2, 'Sender Time', escapeHtml(String(decoded.sender_timestamp)), '');
    } else if (decoded.type === 'ACK') {
      rows += fieldRow(off, 'Checksum (4B)', decoded.ackChecksum || '', '');
    } else if (decoded.type === 'TRACE') {
      rows += fieldRow(off, 'Trace Tag (4B)', decoded.tag ? '0x' + decoded.tag.toString(16).toUpperCase().padStart(8, '0') : '—', '');
      rows += fieldRow(off + 4, 'Auth Code (4B)', decoded.authCode ? '0x' + decoded.authCode.toString(16).toUpperCase().padStart(8, '0') : '—', '');
      rows += fieldRow(off + 8, 'Flags', decoded.traceFlags != null ? '0x' + decoded.traceFlags.toString(16).padStart(2, '0') : '—', decoded.traceFlags != null ? 'hash_size=' + (1 << (decoded.traceFlags & 0x03)) + ' byte(s)' : '');
      if (decoded.pathData) {
        rows += fieldRow(off + 9, 'Route Hops', decoded.pathData.toUpperCase(), pathHops.length + ' hop(s)');
      }
    } else if (decoded.type === 'ANON_REQ') {
      // #1864/#1866 — ANON_REQ's layout differs from REQ/RESPONSE: dest hash
      // (1B) + FULL source pubkey (32B, not a 1B srcHash) + MAC (2B) + data.
      // Must be checked before the generic destHash branch below, since
      // ANON_REQ also sets destHash and would otherwise be misread with
      // REQ/RESPONSE's byte offsets (empty Src Hash, MAC/data 31 bytes too
      // early). cmd/ingestor/decoder.go decodeAnonReq(). srcPubKey is the
      // current field name; ephemeralPubKey covers packets decoded before
      // the backend rename (#1866).
      rows += fieldRow(off, 'Dest Hash (1B)', decoded.destHash || '', '');
      const anonKey = decoded.srcPubKey || decoded.ephemeralPubKey || '';
      if (anonKey) {
        const pkValue = anonReqSenderNode
          ? `<a href="#/nodes/${encodeURIComponent(anonReqSenderNode.public_key)}" class="hop-link hop-named" data-hop-link="true">${escapeHtml(anonReqSenderNode.name || anonReqSenderNode.public_key.slice(0, 8) + '…')}</a>`
          : escapeHtml(truncate(anonKey, 24));
        rows += fieldRow(off + 1, 'Src Public Key (32B)', pkValue, anonReqSenderNode ? '' : 'Unknown node');
      }
      rows += fieldRow(off + 33, 'MAC (2B)', decoded.mac || '', '');
      rows += fieldRow(off + 35, 'Encrypted Data', truncate(decoded.encryptedData || '', 30), '');
    } else if (decoded.destHash !== undefined) {
      rows += fieldRow(off, 'Dest Hash (1B)', decoded.destHash || '', '');
      rows += fieldRow(off + 1, 'Src Hash (1B)', decoded.srcHash || '', '');
      rows += fieldRow(off + 2, 'MAC (2B)', decoded.mac || '', '');
      rows += fieldRow(off + 4, 'Encrypted Data', truncate(decoded.encryptedData || '', 30), '');
    } else if (decoded.type === 'CONTROL') {
      // #1868 — CONTROL DISCOVER_REQ/RESP field breakdown, matching decoder
      // layout in cmd/ingestor/decoder.go decodeControl(). Body fields are
      // length-gated there too, so each row is only added when present.
      const subtype = decoded.ctrlSubtype || 'CONTROL';
      rows += fieldRow(off, 'Subtype', escapeHtml(subtype), decoded.ctrlFlags ? 'byte0 high nibble, flags=0x' + escapeHtml(decoded.ctrlFlags) : '');
      if (subtype === 'DISCOVER_REQ') {
        if (decoded.ctrlFilter != null) {
          const labels = ctrlFilterLabels(Number(decoded.ctrlFilter));
          rows += fieldRow(off + 1, 'Filter (1B)', '0x' + Number(decoded.ctrlFilter).toString(16).padStart(2, '0'), labels.length ? 'Requesting: ' + labels.join(', ') : 'No types requested');
        }
        if (decoded.ctrlTag != null) {
          rows += fieldRow(off + 2, 'Tag (4B)', '0x' + (Number(decoded.ctrlTag) >>> 0).toString(16).toUpperCase().padStart(8, '0'), '');
        }
        if (decoded.ctrlSince != null) {
          rows += fieldRow(off + 6, 'Since (4B)', String(Number(decoded.ctrlSince) >>> 0), 'Unix epoch');
        }
      } else if (subtype === 'DISCOVER_RESP') {
        if (decoded.ctrlNodeType != null) {
          rows += fieldRow(off, 'Node Type', escapeHtml(ctrlTypeLabel(Number(decoded.ctrlNodeType))), 'byte0 low nibble');
        }
        if (decoded.ctrlSNR != null) {
          rows += fieldRow(off + 1, 'SNR (1B)', ctrlSnrDb(decoded.ctrlSNR) + ' dB', 'wire value ' + decoded.ctrlSNR + ' ÷ 4.0');
        }
        if (decoded.ctrlTag != null) {
          rows += fieldRow(off + 2, 'Tag (4B)', '0x' + (Number(decoded.ctrlTag) >>> 0).toString(16).toUpperCase().padStart(8, '0'), '');
        }
        if (decoded.ctrlPubKey) {
          const pkLen = decoded.ctrlPubKey.length === 64 ? '32B' : '8B prefix';
          const pkValue = ctrlPubKeyNode
            ? `<a href="#/nodes/${encodeURIComponent(ctrlPubKeyNode.public_key)}" class="hop-link hop-named" data-hop-link="true">${escapeHtml(ctrlPubKeyNode.name || ctrlPubKeyNode.public_key.slice(0, 8) + '…')}</a>`
            : escapeHtml(truncate(decoded.ctrlPubKey, 24));
          rows += fieldRow(off + 6, 'Pubkey (' + pkLen + ')', pkValue, ctrlPubKeyNode ? '' : 'Unknown node');
        }
      }
    } else {
      rows += fieldRow(off, 'Raw', truncate(buf.slice(off * 2), 40), '');
    }

    if (decoded.anomaly) {
      rows += `<tr class="anomaly-row" style="background:var(--warning, #f0ad4e); color:#000; font-weight:600;"><td colspan="2"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Anomaly</td><td colspan="2">${escapeHtml(decoded.anomaly)}</td></tr>`;
    }

    return `<table class="field-table">
      <thead><tr><th scope="col">Offset</th><th scope="col">Field</th><th scope="col">Value</th><th scope="col">Description</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  // #1876: the `count` hops of `size` bytes at byte `off` of `buf`, in
  // upper-case hex; fewer when the frame is cut short.
  function pathHopsInBytes(buf, off, count, size) {
    const hops = [];
    for (let i = 0; i < count; i++) {
      const hex = buf.slice((off + i * size) * 2, (off + (i + 1) * size) * 2);
      if (hex.length < size * 2) break;
      hops.push(hex.toUpperCase());
    }
    return hops;
  }

  // The bytes' path (`count` hops of `size` bytes declared by its length
  // byte; pathHex the part of it present: shorter when the frame is cut
  // short, also in the middle of a hop) and an observation's path_json hops
  // are one path. A whole hop must be the same; a cut one, the start of it.
  function samePath(pathHex, count, size, pathHops) {
    if (count !== pathHops.length) return false;
    const hex = pathHex.toUpperCase();
    for (let i = 0; i * size * 2 < hex.length; i++) {
      const part = hex.slice(i * size * 2, (i + 1) * size * 2);
      const hop = String(pathHops[i] || '').toUpperCase();
      if (part.length === size * 2 ? hop !== part : !hop.startsWith(part)) return false;
    }
    return true;
  }

  // #1876: the one sentence under the byte table's path when the observation
  // reported another path than the bytes shown.
  function pathNoteRow(pathHops) {
    const text = pathHops.length
      ? 'This observation reported the path ' + pathHops.map(h => String(h || '').toUpperCase()).join(' → ') + ', not the one in these bytes.'
      : 'This observation reported no path hops, unlike these bytes.';
    return `<tr class="field-path-note"><td colspan="4" class="text-muted">${escapeHtml(text)}</td></tr>`;
  }

  function sectionRow(label, cls) {
    return `<tr class="section-row${cls ? ' ' + cls : ''}"><td colspan="4">${label}</td></tr>`;
  }
  function fieldRow(offset, name, value, desc) {
    return `<tr><td class="mono">${offset}</td><td>${name}</td><td class="mono">${value}</td><td class="text-muted">${desc || ''}</td></tr>`;
  }

  // BYOP modal — decode only, no DB injection
  function showBYOP() {
    removeAllByopOverlays();
    const triggerBtn = document.querySelector('[data-action="pkt-byop"]');
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay byop-overlay';
    overlay.innerHTML = '<div class="modal byop-modal" role="dialog" aria-label="Decode a Packet" aria-modal="true">'
      + '<div class="byop-header"><h3><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-package"/></svg> Decode a Packet</h3><button class="btn-icon byop-x" title="Close" aria-label="Close dialog"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div>'
      + '<p class="text-muted" style="margin:0 0 12px;font-size:.85rem">Paste raw hex bytes from your radio or MQTT feed:</p>'
      + '<textarea id="byopHex" class="byop-input" aria-label="Packet hex data" placeholder="e.g. 15C31A8D4674FEAE37..." spellcheck="false"></textarea>'
      + '<button class="btn-primary byop-go" id="byopDecode" style="width:100%;margin:8px 0">Decode</button>'
      + '<div id="byopResult" role="status" aria-live="polite"></div>'
      + '</div>';
    document.body.appendChild(overlay);

    const modal = overlay.querySelector('.byop-modal');
    const close = () => { removeAllByopOverlays(); if (triggerBtn) triggerBtn.focus(); };
    overlay.querySelector('.byop-x').onclick = close;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    // Focus trap
    function getFocusable() {
      return modal.querySelectorAll('textarea, button, input, [tabindex]:not([tabindex="-1"])');
    }
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'Tab') {
        const focusable = getFocusable();
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first) { e.preventDefault(); last.focus(); }
        } else {
          if (document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      }
    });

    const textarea = overlay.querySelector('#byopHex');
    textarea.focus();
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        doDecode();
      }
    });

    overlay.querySelector('#byopDecode').onclick = doDecode;

    async function doDecode() {
      const hex = textarea.value.trim().replace(/[\s\n]/g, '');
      const result = overlay.querySelector('#byopResult');
      if (!hex) { result.innerHTML = '<p class="text-muted">Enter hex data</p>'; return; }
      if (!/^[0-9a-fA-F]+$/.test(hex)) { result.innerHTML = '<p class="byop-err" role="alert">Invalid hex — only 0-9 and A-F allowed</p>'; return; }
      result.innerHTML = '<p class="text-muted">Decoding...</p>';
      try {
        const res = await fetch('/api/decode', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hex })
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        result.innerHTML = renderDecodedPacket(data.decoded, hex);
      } catch (e) {
        result.innerHTML = '<p class="byop-err" role="alert"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x-circle"/></svg> ' + e.message + '</p>';
      }
    }
  }

  function renderDecodedPacket(d, hex) {
    const h = d.header || {};
    const p = d.payload || {};
    const path = d.path || {};
    const size = hex ? Math.floor(hex.length / 2) : 0;

    let html = '<div class="byop-decoded">';

    // Anomaly banner
    if (d.anomaly) {
      html += '<div class="anomaly-banner" style="background:var(--warning, #f0ad4e); color:#000; padding:8px 12px; border-radius:4px; margin-bottom:8px; font-weight:600;"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg> Anomaly: ' + escapeHtml(d.anomaly) + '</div>';
    }

    // Header section
    html += '<div class="byop-section">'
      + '<div class="byop-section-title">Header</div>'
      + '<div class="byop-kv">'
      + kv('Route Type', routeTypeName(h.routeType))
      + kv('Payload Type', payloadTypeName(h.payloadType))
      + kv('Version', h.payloadVersion)
      + kv('Size', size + ' bytes')
      + '</div></div>';

    // Path section
    if (path.hops && path.hops.length) {
      html += '<div class="byop-section">'
        + '<div class="byop-section-title">Path (' + path.hops.length + ' hops)</div>'
        + '<div class="byop-path">' + path.hops.map(function(hop) { return '<span class="hop">' + hop + '</span>'; }).join('<span class="arrow">→</span>') + '</div>'
        + '</div>';
    }

    // Payload section
    html += '<div class="byop-section">'
      + '<div class="byop-section-title">Payload — ' + payloadTypeName(h.payloadType) + '</div>'
      + '<div class="byop-kv">';
    for (const [k, v] of Object.entries(p)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'object') {
        html += kv(k, '<pre class="byop-pre">' + JSON.stringify(v, null, 2) + '</pre>');
      } else {
        html += kv(k, String(v));
      }
    }
    // Special handling for advert signature validation
    if (h.payloadType === 4 && p.signatureValid !== undefined) {
      const status = p.signatureValid ? 'Valid' : 'Invalid';
      const badgeClass = p.signatureValid ? 'badge-success' : 'badge-danger';
      html += kv('Signature', `<span class="badge ${badgeClass}">${status}</span>`);
    }
    html += '</div></div>';

    // Raw hex
    html += '<div class="byop-section">'
      + '<div class="byop-section-title">Raw Hex</div>'
      + '<div class="byop-hex mono">' + hex.toUpperCase().match(/.{1,2}/g).join(' ') + '</div>'
      + '</div>';

    html += '</div>';
    return html;
  }

  function kv(key, val) {
    return '<div class="byop-row"><span class="byop-key">' + key + '</span><span class="byop-val">' + val + '</span></div>';
  }

  // Load regions from config API
  (async () => {
    try {
      regionMap = await api('/config/regions', { ttl: 3600 });
    } catch {}
  })();

  // Observation sort modes
  const SORT_OBSERVER = 'observer';
  const SORT_PATH_ASC = 'path-asc';
  const SORT_PATH_DESC = 'path-desc';
  const SORT_CHRONO_ASC = 'chrono-asc';
  const SORT_CHRONO_DESC = 'chrono-desc';
  // The order a packet's observations were heard in, by observation id
  // (#1547). The default: only a choice made in the dropdown is stored, so
  // a user who never chose one gets it.
  const SORT_FIRST_HEARD = 'first-heard';
  let obsSortMode = localStorage.getItem('meshcore-obs-sort') || SORT_FIRST_HEARD;
  let liveObsSeq = 0; // arrival order of live children, for heardBefore (#1517)

  function getPathHopCount(c) {
    try { return getParsedPath(c).length; } catch { return 0; }
  }

  // The time of the reception a live frame reports (#1552): its own
  // observation_timestamp. A frame's `timestamp` is the transmission's first
  // reception; a frame of an older server has only that.
  function liveReceptionTime(p) {
    return p.observation_timestamp || p.timestamp;
  }

  // The observation id a live frame reports (#1552), or undefined for a
  // frame of an older server. Never the frame's `id`: that is the
  // transmission's.
  function frameObservationId(p) {
    const id = p.observation_id;
    return id != null && Number.isFinite(Number(id)) ? Number(id) : undefined;
  }

  // The observation id of a child, or undefined: a fetched child's `id` is
  // its observation's; a live child's is its frame's observation_id.
  function observationIdOf(c) {
    if (c._liveSeq != null) return frameObservationId(c);
    return c.id != null && Number.isFinite(Number(c.id)) ? Number(c.id) : undefined;
  }

  // A row for a packet first heard live: the fields of a grouped API row
  // (groupedTxsToPage in cmd/server/store.go) that the row and the filter
  // read, so `snr > 5` or the Scope cell is the same before a reload (#1470).
  // Its time is the reception's, as `latest` is after a reload (#1552). Its
  // id is the transmission's (a frame's `id`), which orders a tie (#1578).
  function newLiveGroup(p) {
    return {
      id: p.id,
      hash: p.hash,
      count: 1,
      observer_count: 1,
      observation_count: 1,
      first_seen: p.first_seen,
      latest: liveReceptionTime(p),
      observer_id: p.observer_id,
      observer_name: p.observer_name,
      observer_iata: p.observer_iata,
      distinct_iatas: p.observer_iata ? [p.observer_iata] : [],
      path_json: p.path_json,
      resolved_path: p.resolved_path,
      payload_type: p.payload_type,
      route_type: p.route_type,
      scope_name: p.scope_name,
      snr: p.snr,
      rssi: p.rssi,
      raw_hex: p.raw_hex,
      decoded_json: p.decoded_json,
      _headerObsId: frameObservationId(p),
    };
  }

  // The header of a grouped row is the observation with the longest path;
  // on equal length the one that came first keeps it. That is the rule of
  // pickBestObservation in cmd/server/store.go, applied to a transmission
  // whose observations arrive live, in the order the server ingests them.
  // The fields of one observation move together, as groupedTxsToPage
  // writes them (#1497).
  // A live observation wins a tie only when both it and the header have an
  // observation id and its id is lower (#1552): a new transmission's frames
  // come newest first. Without ids (the header is the server's pick, or an
  // older server sent the frame) the header stays, as heardBefore below
  // orders a live child after it, so refreshGroupHeader agrees (#1517).
  function adoptBestObservation(group, obs) {
    const lo = getPathHopCount(obs), lg = getPathHopCount(group);
    if (lo < lg) return;
    if (lo === lg) {
      const io = frameObservationId(obs);
      if (io == null || group._headerObsId == null || io >= group._headerObsId) return;
    }
    group._headerObsId = frameObservationId(obs);
    group.observer_id = obs.observer_id;
    group.observer_name = obs.observer_name;
    group.observer_iata = obs.observer_iata;
    group.path_json = obs.path_json;
    group.resolved_path = obs.resolved_path;
    group.snr = obs.snr;
    group.rssi = obs.rssi;
    clearParsedCache(group);
  }

  function sortGroupChildren(group) {
    if (!group || !group._children || !group._children.length) return;
    const mode = obsSortMode;

    if (mode === SORT_FIRST_HEARD) {
      // Each child's id is read once and kept on it, not per comparison:
      // this runs per live frame on a row with children (up to 200). The
      // row keeps the observation it shows folded (#1547).
      group._children.sort((a, b) => {
        const ia = heardIdOf(a), ib = heardIdOf(b);
        return heardBefore(a, b, ia, ib) ? -1 : heardBefore(b, a, ib, ia) ? 1 : 0;
      });
      takeHeaderFrom(group, bestChild(group));
      return;
    }
    if (mode === SORT_CHRONO_ASC || mode === SORT_CHRONO_DESC) {
      const dir = mode === SORT_CHRONO_ASC ? 1 : -1;
      group._children.sort((a, b) => {
        const tA = a.timestamp || '', tB = b.timestamp || '';
        return tA < tB ? -dir : tA > tB ? dir : 0;
      });
    } else if (mode === SORT_PATH_ASC || mode === SORT_PATH_DESC) {
      const dir = mode === SORT_PATH_ASC ? 1 : -1;
      group._children.sort((a, b) => {
        const lenA = getPathHopCount(a), lenB = getPathHopCount(b);
        if (lenA !== lenB) return (lenA - lenB) * dir;
        const oA = (a.observer_name || '').toLowerCase(), oB = (b.observer_name || '').toLowerCase();
        return oA < oB ? -1 : oA > oB ? 1 : 0;
      });
    } else {
      // Default: group by observer, earliest-observer first, then ascending time within each
      const earliest = {};
      for (const c of group._children) {
        const obs = c.observer_name || c.observer || '';
        const t = c.timestamp || c.rx_at || c.created_at || '';
        if (!earliest[obs] || t < earliest[obs]) earliest[obs] = t;
      }
      group._children.sort((a, b) => {
        const oA = a.observer_name || a.observer || '', oB = b.observer_name || b.observer || '';
        const eA = earliest[oA] || '', eB = earliest[oB] || '';
        if (eA !== eB) return eA < eB ? -1 : 1;
        if (oA !== oB) return oA < oB ? -1 : 1;
        const tA = a.timestamp || a.rx_at || '', tB = b.timestamp || b.rx_at || '';
        return tA < tB ? -1 : tA > tB ? 1 : 0;
      });
    }

    // Update header row to match first sorted child.
    if (group._children[0]) takeHeaderFrom(group, group._children[0]);
  }

  // Copy every field the row and the filter read from the shown
  // observation, region and score included, so `iata == "SJC"` tests the
  // observer the row shows (#1461).
  function takeHeaderFrom(group, obs) {
    group._headerObsId = observationIdOf(obs);
    group.observer_id = obs.observer_id;
    group.observer_name = obs.observer_name;
    group.observer_iata = obs.observer_iata;
    group.score = obs.score;
    group.snr = obs.snr;
    group.rssi = obs.rssi;
    group.path_json = obs.path_json;
    group.resolved_path = obs.resolved_path;
    group.direction = obs.direction;
    clearParsedCache(group);
  }

  // Whether the order keeps a collapsed row on the best observation, as a
  // reload shows it, so its children need not be fetched to head it.
  function sortKeepsBestHeader(mode) {
    return mode === SORT_OBSERVER || mode === SORT_FIRST_HEARD;
  }

  // Whether sortGroupChildren sets the header of a row with children
  // (#1517). An expanded row, or any row under Path or Time, shows its first
  // sorted child. Under First heard every row with children is sorted, and
  // sortGroupChildren keeps the best observation, so the row shows the same
  // one folded and expanded (#1547). A collapsed row under Observer shows
  // what a reload shows: the best observation, as adoptBestObservation
  // keeps it.
  function headerFollowsChildren(group) {
    return !!(group._children && group._children.length) &&
      (expandedHashes.has(group.hash) || obsSortMode !== SORT_OBSERVER);
  }

  // Of two children with equally long paths, whether a was heard before b:
  // the server's rule, the lowest observation id (#1546). A fetched child's
  // `id` is its observation's id; a live child's is its frame's
  // observation_id (#1552). A live child from an older server has none (the
  // `id` of a WebSocket frame is the transmission's), so it comes after
  // every fetched child, and such live children keep their order of
  // arrival (#1517).
  // observationIdOf(c), kept on the child: a child's id does not change.
  function heardIdOf(c) {
    if (c._heardId === undefined) c._heardId = observationIdOf(c);
    return c._heardId;
  }

  // ia and ib, when given, are observationIdOf(a) and observationIdOf(b).
  function heardBefore(a, b, ia = observationIdOf(a), ib = observationIdOf(b)) {
    if (ia != null && ib != null) return ia < ib;
    const aLive = a._liveSeq != null, bLive = b._liveSeq != null;
    if (aLive !== bLive) return bLive;
    if (aLive) return a._liveSeq < b._liveSeq;
    return Number(a.id) < Number(b.id);
  }

  // The id of the observation a list row shows, in a packet's observations
  // (GET /api/packets/{hash}), so a detail opened from the row shows it too
  // (#1547): a flat row is one observation; a grouped row shows its header,
  // which it knows by id once a client sort or a live frame set it, and
  // otherwise by its observer and path. The server lists the observations
  // first heard first, so of several with that observer and path this finds
  // the first heard, the one headerObservationID in cmd/server/store.go
  // names. undefined when nothing matches: the detail then shows the first
  // heard observation.
  function rowObservationId(row, observations) {
    if (!row || !observations || !observations.length) return undefined;
    const known = row._isObservation ? observationIdOf(row) : row._headerObsId;
    let o = known != null ? observations.find(x => Number(x.id) === known) : null;
    if (!o) o = observations.find(x => x.observer_id === row.observer_id && x.path_json === row.path_json);
    return o ? o.id : undefined;
  }

  // Sets the header of a row with children by the rule above. The best
  // observation is the longest path, and of equally long ones the first
  // heard: the children are sorted, so their order no longer tells.
  function refreshGroupHeader(group) {
    if (!group || !group._children || !group._children.length) return;
    if (headerFollowsChildren(group)) { sortGroupChildren(group); return; }
    takeHeaderFrom(group, bestChild(group));
  }

  function bestChild(group) {
    let best = null, bestLen = -1;
    for (const c of group._children) {
      const l = getPathHopCount(c);
      if (l > bestLen || (l === bestLen && heardBefore(c, best))) { best = c; bestLen = l; }
    }
    return best;
  }

  // Children fetched from the server: every observation of the packet, as
  // GET /api/packets/{hash} and POST /api/packets/observations return the
  // whole list (only the score can be withheld). So the row recounts
  // observer_count and distinct_iatas from them as groupedTxsToPage does,
  // and a count that went too high before the fetch does not last (#1517).
  function setFetchedChildren(group, pkt, observations) {
    group._children = observations.map(o => observationPacket(pkt, o));
    group._fetchedData = { packet: pkt, observations };
    if (!group._children.length) return;
    const ids = new Set(), iatas = new Set();
    for (const c of group._children) {
      if (c.observer_id) ids.add(String(c.observer_id));
      if (c.observer_iata) iatas.add(c.observer_iata);
    }
    group._observerIds = ids;
    group._observerIdsOf = group._children;
    if (ids.size) group.observer_count = ids.size;
    group.distinct_iatas = [...iatas].sort();
  }

  // The observer IDs a row is known to count (#1517): its header's observer
  // and its children's. Built once per children list. Fetched children set
  // it themselves (setFetchedChildren). A row loaded without children knows
  // only its header's observer; one that grew live knows every observer it
  // counted.
  function knownObserverIds(group) {
    if (!group._observerIds || group._observerIdsOf !== group._children) {
      const ids = new Set();
      if (group.observer_id) ids.add(String(group.observer_id));
      for (const c of group._children || []) if (c.observer_id) ids.add(String(c.observer_id));
      group._observerIds = ids;
      group._observerIdsOf = group._children;
    }
    return group._observerIds;
  }

  // One live observation of a row already in memory. observer_count and
  // distinct_iatas follow groupedTxsToPage in cmd/server/store.go: distinct
  // observer IDs, and the sorted set of the observations' regions (#1517).
  function mergeLiveObservation(group, obs) {
    group.count = (group.count || 1) + 1;
    group.observation_count = (group.observation_count || 1) + 1;
    const rx = liveReceptionTime(obs);
    group.latest = rx > group.latest ? rx : group.latest;
    const ids = knownObserverIds(group);
    if (obs.observer_id && !ids.has(String(obs.observer_id))) {
      ids.add(String(obs.observer_id));
      group.observer_count = (group.observer_count || 1) + 1;
    }
    if (obs.observer_iata) {
      if (!Array.isArray(group.distinct_iatas)) group.distinct_iatas = group.observer_iata ? [group.observer_iata] : [];
      if (!group.distinct_iatas.includes(obs.observer_iata)) {
        group.distinct_iatas.push(obs.observer_iata);
        group.distinct_iatas.sort();
      }
    }
    // Update decoded_json to latest
    if (obs.decoded_json) {
      group.decoded_json = obs.decoded_json;
      clearParsedCache(group);
    }
    // Children, expanded or not, take every observation, so a row keeps
    // following live packets after it is collapsed again (#1517).
    if (group._children) {
      // Its time is the reception's own, as a fetched child's is (#1552).
      group._children.unshift(clearParsedCache({...obs, timestamp: liveReceptionTime(obs), _isObservation: true, _liveSeq: ++liveObsSeq}));
      if (group._children.length > 200) group._children.length = 200;
    }
    if (headerFollowsChildren(group)) {
      sortGroupChildren(group);
    } else {
      // The header compared so far is the best observation (#1497).
      adoptBestObservation(group, obs);
    }
    // Invalidate row counts — child count changed, so virtual scroll
    // heights are stale until next renderTableRows() (#410)
    if (expandedHashes.has(group.hash) && group._children) _invalidateRowCounts();
  }

  // Global handlers
  async function pktToggleGroup(hash) {
    if (expandedHashes.has(hash)) {
      expandedHashes.delete(hash);
      refreshGroupHeader(hashIndex.get(hash));
      renderTableRows();
      return;
    }
    // Single fetch — gets packet + observations + path
    try {
      const data = await api(`/packets/${hash}`);
      const pkt = data.packet;
      if (!pkt) return;
      const group = hashIndex.get(hash);
      if (group && data.observations) {
        setFetchedChildren(group, pkt, data.observations);
        group._fetchedData = data;
        // Sort children based on current sort mode
        sortGroupChildren(group);
      }
      // Resolve hops from children: prefer server-side resolved_path
      await cacheResolvedPaths(group?._children || []);
      await resolveHopsForPackets(group?._children || []);
      expandedHashes.add(hash);
      renderTableRows();
      // Also open detail panel — no extra fetch needed. It shows the
      // observation the row now heads (#1547).
      selectPacket(pkt.id, hash, data, rowObservationId(group, data.observations), true);
    } catch {}
  }
  // row: the list entry clicked, so the detail shows its observation (#1547).
  async function pktSelectHash(hash, row) {
    // When grouped, select packet — reuse cached detail endpoint
    try {
      const data = await api(`/packets/${hash}`);
      if (data?.packet) selectPacket(data.packet.id, hash, data, rowObservationId(row, data.observations), true);
    } catch {}
  }

  let _lastColorByHash = _isColorByHash();
  function _onStorageChange() {
    var current = _isColorByHash();
    if (_lastColorByHash !== current) {
      _lastColorByHash = current;
      renderVisibleRows();
    }
  }

  let _themeRefreshHandler = null;

  registerPage('packets', {
    init: function(app, routeParam) {
      _themeRefreshHandler = () => { if (typeof renderTableRows === 'function') renderTableRows(); };
      window.addEventListener('theme-refresh', _themeRefreshHandler);
      window.addEventListener('storage', _onStorageChange);
      _groupRowsSelect = groupRowSelectsOnActivate();
      window.addEventListener('resize', _onGroupRowModeResize);
      window.addEventListener('resize', _scheduleRowHeightRemeasure); // #1511
      window.addEventListener('resize', _placePathPopover); // #1597
      var result = init(app, routeParam);
      // Install channel color picker on packets table (M2, #271)
      if (window.ChannelColorPicker) window.ChannelColorPicker.installPacketsTable();
      return result;
    },
    destroy: function() {
      if (_themeRefreshHandler) { window.removeEventListener('theme-refresh', _themeRefreshHandler); _themeRefreshHandler = null; }
      window.removeEventListener('storage', _onStorageChange);
      window.removeEventListener('resize', _onGroupRowModeResize);
      clearTimeout(_groupRowModeTimer);
      window.removeEventListener('resize', _scheduleRowHeightRemeasure);
      window.removeEventListener('resize', _placePathPopover);
      if (_rowHeightRaf) { cancelAnimationFrame(_rowHeightRaf); _rowHeightRaf = null; }
      if (_topRowRaf) { cancelAnimationFrame(_topRowRaf); _topRowRaf = null; }
      // #2117: no sheet outlives the page: it is mounted again by the
      // customizer's redraw, or by Back to a list entry it does not follow
      // in place (after a reload), and the list opens without it.
      if (sheetHistory) sheetHistory.reset();
      quietly(function () {
        if (window.SlideOver && window.SlideOver.isOpen()) window.SlideOver.close();
        const sheet = document.getElementById('mobileDetailSheet');
        if (sheet) sheet.classList.remove('open');
      }, 'teardown');
      return destroy();
    },
    update: update,
  });

  // Standalone packet detail page: #/packet/123 or #/packet/HASH
  // Expose pure functions for unit testing (vm.createContext pattern)
  if (typeof window !== 'undefined') {
    document.addEventListener('channel-colors-changed', function() { renderVisibleRows(); });
    window._packetsTestAPI = {
      typeName,
      obsName,
      reconcileVisibleCols,
      getDetailPreview,
      buildDetailMessageHtml,
      hashSizeDetailHtml,
      scopeDetailHtml,
      sortGroupChildren,
      livePackets,
      liveInWindow,
      holdLiveFrames,
      dropLiveInAnswer,
      LIVE_HOLD_MAX,
      // #1913 E2E: frames held while init loads, or null when not holding.
      _heldLiveCount: function() { return liveHeld ? liveHeld.length : null; },
      _liveResolving: function() { return liveResolving; },
      getPathHopCount,
      adoptBestObservation,
      mergeLiveObservation,
      newLiveGroup,
      refreshGroupHeader,
      setFetchedChildren,
      rowObservationId,
      observationIdOf,
      pktToggleGroup,
      _getPackets: function() { return packets; },
      _setObsSortMode: function(m) { obsSortMode = m; },
      renderDecodedPacket,
      kv,
      buildFieldTable,
      sectionRow,
      fieldRow,
      renderTimestampCell,
      renderPath,
      refreshDetailHops,
      renderDetail,
      observationPacket,
      observerPosition,
      resolveHops,
      resolveHopsForPackets,
      resolveIncomingHops,
      cacheResolvedPaths,
      _finalizePathOverflow,
      _pathPopoverHtml,
      HOP_CACHE_MAX,
      _hopCacheGet: hopCacheGet,
      _hopCacheSize: function() { return hopNameCache.size; },
      _destroy: destroy,
      _getRowCount,
      _cumulativeRowOffsets,
      _invalidateRowCounts,
      _refreshRowCountsIfDirty,
      buildGroupRowHtml,
      buildFlatRowHtml,
      _calcVisibleRange,
      _liveTopRow,
      _evictOldestGroups: evictOldestGroups,
      _sameEntries,
      buildPacketsParams,
      buildPacketsQuery,
      packetsLoadOutcome,
      packetsEmptyText,
      packetsRetryDelayMs,
      normalizeTimeWindow,
      applyObserverFilter,
      readHideControlPref,
      filterHiddenControl,
      packetMatchesChannel,
      filterChannelPackets,
      buildReplayPackets,
      renderTableRows,
      _setPackets: function(p) { packets = p; },
      resortGroupedPackets,
      _setSortState: function(column, direction) { _packetSortColumn = column; _packetSortDirection = direction; },
      _packetHashes: function() { return packets.map(p => p.hash); },
      _displayedIds: function() { return _displayPackets.map(p => p.id); },
      // A copy of one grouped row's data fields, without the caches (#1497).
      _packetRow: function(h) {
        const p = hashIndex.get(h);
        return p ? JSON.parse(JSON.stringify(p, (k, v) => k.startsWith('_') ? undefined : v)) : null;
      },
      _areaMembersReady: function() { return !memberScopes || memberScopes.areaReady(); },
      _dagiMembersReady: function() { return !memberScopes || memberScopes.dagiReady(); },
      _passesMemberFilters: passesMemberFilters,
      _setFilter: function(k, v) { filters[k] = v; },
      _setFullNames: function(on, saved) { showFullNames = !!on; savedFullNames = saved === undefined ? !!on : !!saved; },
      _setObservers: function(list) { observers = list; observerMap = new Map(list.map(o => [o.id, o])); },
      _pathPopoverHtml,
      _setExpanded: function(hash, on) { if (on) expandedHashes.add(hash); else expandedHashes.delete(hash); },
      // #259: at <= 600 px groupIsExpandedInView() renders a hash that *is* in
      // expandedHashes exactly like a collapsed row, so the DOM alone can no
      // longer tell "did not expand" from "expanded invisibly". The mobile E2E
      // assertions read the set itself through this.
      _isExpanded: function(hash) { return expandedHashes.has(hash); },
      _setDisplayGrouped: function(on) { _displayGrouped = !!on; },
      // #1517: the rows the virtual scroll counts, as renderTableRows sets them.
      _setDisplayPackets: function(list) {
        _displayPackets = list;
        _rowCounts = list.map(p => _getRowCount(p));
        _rowCountsDirty = false;
        _cumulativeOffsetsCache = null;
      },
      // #1232 "My packets"
      applyMineFilter,
      _setMinePicker: function(p) { minePicker = p; },
      // E2E: the picked node and whether its namesake check has answered.
      _getMine: function() { return minePicker ? minePicker.state() : null; },
    };
  }

  registerPage('packet-detail', {
    init: async (app, routeParam) => {
      const param = routeParam;
      app.innerHTML = `<div style="max-width:800px;margin:0 auto;padding:20px"><div class="text-center text-muted" style="padding:40px">Loading packet…</div></div>`;
      try {
        await loadObservers();
        const data = await api(`/packets/${param}`);
        if (!data?.packet) { app.innerHTML = `<div style="max-width:800px;margin:0 auto;padding:40px;text-align:center"><h2>Packet not found</h2><p>Packet ${param} doesn't exist.</p><a href="#/packets">← Back to packets</a></div>`; return; }
        await resolveHopsForPackets([data.packet]);
        const container = document.createElement('div');
        container.style.cssText = 'max-width:800px;margin:0 auto;padding:20px';
        container.innerHTML = `<div style="margin-bottom:16px"><a href="#/packets" style="color:var(--link-color);text-decoration:none">← Back to packets</a></div>`;
        const detail = document.createElement('div');
        container.appendChild(detail);
        // #/packet/<id>?obs=<id> selects that observation (#167); without
        // it the first one, not one left over from the packets list.
        selectedObservationId = getHashParams().get('obs');
        observationPicked = !!selectedObservationId;
        await renderDetail(detail, data, selectedObservationId);
        app.innerHTML = '';
        app.appendChild(container);
      } catch (e) {
        app.innerHTML = `<div style="max-width:800px;margin:0 auto;padding:40px;text-align:center"><h2>Error</h2><p>${e.message}</p><a href="#/packets">← Back to packets</a></div>`;
      }
    },
    destroy: () => {}
  });
})();
