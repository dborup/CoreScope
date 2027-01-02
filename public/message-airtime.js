/**
 * #2067: what one channel message cost on the air, "at least".
 *
 * The server sends, for a message sent by flood (cmd/server/message_airtime.go):
 *   relayHashCount  the different hop hashes in the paths of its flood copies,
 *                   resolved or not: two different hashes of one width are two
 *                   different repeaters (a hash one observer saw that matches
 *                   no known repeater is left out: it may be a corrupted byte);
 *   minFrameBytes   its frame without any path hash, the shortest any of its
 *                   sendings has.
 * A live reception carries relay_hash_count (the store's count after it) and
 * min_frame_bytes. Only copies received by flood count (#2092): a direct
 * copy's path is the route still to go. The figure is (relayHashCount + 1, the sender's own
 * sending) × the time on air of minFrameBytes from /api/config/client
 * frameAirtimeMs (roles.js puts it in window.MC_FRAME_AIRTIME_MS), the site's
 * one radio setting.
 *
 * Always "at least": repeaters no observer heard are not counted, every
 * sending is taken at the shortest frame, and the table's whole milliseconds
 * are taken at their lower edge and the seconds rounded down. The cost page
 * counts differently (recognised repeaters, the stored frame, no sender). No
 * colours, no ranking.
 *
 * Channels shows it in a message's meta line ("airtime at least 189 s") and
 * under a picture (channel-picture.js); either button opens one explanation,
 * the same text for both, under the message, closed again by the button or
 * Escape.
 */
(function (root) {
  'use strict';

  var COST_HREF = '#/tools/message-cost';
  var PANEL_ID = 'chAirtimeExplain';
  var LABEL_COST = 'What does it cost?';

  function isCount(n) { return typeof n === 'number' && isFinite(n) && n >= 0 && Math.floor(n) === n; }

  /** The time on air of one sending of an n-byte frame in ms, from the server's table, or null. */
  function frameMs(n) {
    var t = root.MC_FRAME_AIRTIME_MS;
    if (!Array.isArray(t) || !isCount(n) || n >= t.length) return null;
    var ms = t[n];
    return typeof ms === 'number' && isFinite(ms) && ms > 0 ? ms : null;
  }

  /**
   * A message's figure, or null when there is none: { relays, frameBytes,
   * perSendMs, totalMs }. totalMs is the lower bound: the sender and each
   * repeater once, each sending at the lower edge of its rounded table entry.
   */
  function figure(msg) {
    if (!msg || !isCount(msg.relayHashCount) || !isCount(msg.minFrameBytes) || msg.minFrameBytes === 0) return null;
    var ms = frameMs(msg.minFrameBytes);
    if (ms == null) return null;
    return { relays: msg.relayHashCount, frameBytes: msg.minFrameBytes, perSendMs: ms, totalMs: (msg.relayHashCount + 1) * (ms - 0.5) };
  }

  /** ms -> "189 s" from 10 s, "4.2 s" below: always rounded down. */
  function secondsAtLeast(ms) {
    var s = Math.max(0, ms) / 1000;
    if (s >= 10) return Math.floor(s) + ' s';
    return (Math.floor(s * 10) / 10).toFixed(1) + ' s';
  }

  /** ms -> "about 1.5 s": one sending, rounded. */
  function secondsAbout(ms) {
    var s = ms / 1000;
    return (s >= 10 ? String(Math.round(s)) : s.toFixed(1)) + ' s';
  }

  function repeaters(n) { return n + (n === 1 ? ' repeater' : ' repeaters'); }

  /** The meta line's words: "airtime at least 189 s". */
  function metaText(fig) {
    return 'airtime at least ' + secondsAtLeast(fig.totalMs);
  }

  /** The line under a picture, without its button. */
  function pictureText(fig) {
    if (fig.relays === 0) return 'Airtime: at least ' + secondsAtLeast(fig.totalMs) + ', no repeater seen sending it on';
    return 'Airtime: at least ' + secondsAtLeast(fig.totalMs) + ' in all, sent on by at least ' + repeaters(fig.relays);
  }

  function buttonHtml(text) {
    return '<button type="button" class="ch-airtime-btn" data-airtime-explain aria-expanded="false" aria-controls="' + PANEL_ID + '">' + text + '</button>';
  }

  /** The meta line's part: a button that explains the figure. Numbers and fixed words only. */
  function metaHtml(fig) { return buttonHtml(metaText(fig)); }

  /** The picture's line: the figure and a "What does it cost?" button. */
  function pictureHtml(fig) {
    return '<div class="ch-pic-facts ch-pic-airtime">' + pictureText(fig) + ' · ' + buttonHtml(LABEL_COST) + '</div>';
  }

  /** The one explanation, for a message's figure. Numbers and fixed words only. */
  function explanationHtml(fig) {
    var total = secondsAtLeast(fig.totalMs);
    var each = secondsAbout(fig.perSendMs);
    var who = fig.relays === 0
      ? 'The sender sent this message, about ' + each + '; no observer saw a repeater send it on.'
      : 'The sender and at least ' + repeaters(fig.relays) + ' sent this message, about ' + each + ' each.';
    return '<p><strong>At least ' + total + ' in all.</strong> ' + who +
      ' Repeaters that no observer heard are not counted, so the real figure is the same or higher.' +
      (fig.relays === 0 ? '' : ' The seconds are added up: the mesh is not busy that long in any one place.') +
      ' <a href="' + COST_HREF + '">What does a message cost?</a></p>';
  }

  /** A live reception's figure fields, or null when it carries none. */
  function liveFields(data) {
    data = data || {};
    var pkt = data.packet || {};
    var c = isCount(data.relay_hash_count) ? data.relay_hash_count : pkt.relay_hash_count;
    var f = isCount(data.min_frame_bytes) ? data.min_frame_bytes : pkt.min_frame_bytes;
    return isCount(c) && isCount(f) && f > 0 ? { relayHashCount: c, minFrameBytes: f } : null;
  }

  /**
   * Another reception of msg: its figure becomes the store's figure after
   * it, lower too: the store corrects a figure when it learns more about a
   * copy's route (#2092), and "at least" must never keep a number that is
   * too high. A reception without the fields may bring repeaters that cannot
   * be counted, so the figure goes until the next load rather than stay too
   * low. Returns whether msg changed.
   */
  function grow(msg, live) {
    if (!live) {
      if (msg.relayHashCount === undefined && msg.minFrameBytes === undefined) return false;
      msg.relayHashCount = undefined;
      msg.minFrameBytes = undefined;
      return true;
    }
    var c = live.relayHashCount;
    var f = live.minFrameBytes;
    if (c === msg.relayHashCount && f === msg.minFrameBytes) return false;
    msg.relayHashCount = c;
    msg.minFrameBytes = f;
    return true;
  }

  // ---- showing the explanation ------------------------------------------

  /**
   * How far a scroller must scroll (px, down positive) so that a panel is
   * whole in view: 0 when it already is. view and panel are { top, bottom }
   * in the same coordinates. A panel taller than the view shows its top.
   */
  function revealDelta(view, panel) {
    if (panel.top >= view.top && panel.bottom <= view.bottom) return 0;
    if (panel.top < view.top || panel.bottom - panel.top > view.bottom - view.top) return panel.top - view.top;
    return panel.bottom - view.bottom;
  }

  /** The bottom of what a reader sees of a list: not below the window, not behind a bottom nav. */
  function visibleBottom(list) {
    var bottom = Math.min(list.getBoundingClientRect().bottom, window.innerHeight || Infinity);
    var nav = document.querySelector('.bottom-nav');
    if (nav && getComputedStyle(nav).display !== 'none') {
      var top = nav.getBoundingClientRect().top;
      if (top > list.getBoundingClientRect().top) bottom = Math.min(bottom, top);
    }
    return bottom;
  }

  // ---- the explanation ---------------------------------------------------

  /**
   * Wires the explanation into a message list. container holds messages as
   * elements with data-msg-hash and is the list that scrolls; lookup(hash)
   * returns the message. One panel, under one message at a time; its state
   * survives a redraw (restore) and a grown figure (refresh). A tap shows the
   * whole panel: the list scrolls only as far as needed, and not at all when
   * the panel is in view. opts.following() says whether the reader follows
   * the newest message, opts.toBottom() scrolls the list to its end the way
   * the page does (it keeps "following" on and the "New messages" button
   * hidden).
   */
  function Explainer(container, lookup, opts) {
    this.container = container;
    this.lookup = lookup;
    this.opts = opts || {};
    this.openHash = null;
    this.trigger = 0; // which of the message's buttons opened it
    var self = this;
    this.onClick = function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-airtime-explain]') : null;
      if (!btn || !self.container.contains(btn)) return;
      var holder = btn.closest('[data-msg-hash]');
      if (!holder) return;
      var hash = holder.getAttribute('data-msg-hash');
      if (self.openHash === hash && btn.getAttribute('aria-expanded') === 'true') self.close(false);
      else self.open(hash, btn);
    };
    this.onKey = function (e) {
      if (e.key !== 'Escape' || self.openHash == null) return;
      var focusIn = self.container.contains(document.activeElement);
      self.close(focusIn || document.activeElement === document.body);
    };
    container.addEventListener('click', this.onClick);
  }

  Explainer.prototype.holder = function (hash) {
    var all = this.container.querySelectorAll('[data-msg-hash]');
    for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-msg-hash') === hash) return all[i];
    return null;
  };

  Explainer.prototype.buttons = function (holder) {
    return holder ? holder.querySelectorAll('[data-airtime-explain]') : [];
  };

  Explainer.prototype.open = function (hash, btn) {
    var holder = this.holder(hash);
    var msg = this.lookup(hash);
    var fig = figure(msg);
    if (!holder || !fig) return;
    this.close(false);
    var btns = this.buttons(holder);
    this.trigger = Math.max(0, Array.prototype.indexOf.call(btns, btn));
    this.openHash = hash;
    var following = !!(this.opts.following && this.opts.following());
    var panel = this.place(holder, fig);
    this.reveal(panel, following);
    document.addEventListener('keydown', this.onKey);
  };

  /** Scrolls the list just enough to show the whole panel (a tap, not a live patch). */
  Explainer.prototype.reveal = function (panel, following) {
    var list = this.container;
    var view = { top: list.getBoundingClientRect().top, bottom: visibleBottom(list) };
    var r = panel.getBoundingClientRect();
    var delta = revealDelta(view, { top: r.top, bottom: r.bottom });
    if (delta === 0) return;
    // A reader who follows the newest message stays at its end when the panel
    // still fits in view there: opening it must not switch that off.
    if (following && this.opts.toBottom && r.top - (list.scrollHeight - list.scrollTop - list.clientHeight) >= view.top) {
      this.opts.toBottom();
      return;
    }
    list.scrollTop += delta;
  };

  Explainer.prototype.place = function (holder, fig) {
    var panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'ch-airtime-explain';
    panel.setAttribute('role', 'note');
    panel.innerHTML = explanationHtml(fig);
    var content = holder.querySelector('.ch-msg-content') || holder;
    content.appendChild(panel);
    var btns = this.buttons(holder);
    for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-expanded', i === this.trigger ? 'true' : 'false');
    return panel;
  };

  Explainer.prototype.close = function (focus) {
    var panel = document.getElementById(PANEL_ID);
    var holder = this.openHash != null ? this.holder(this.openHash) : null;
    var btn = holder ? this.buttons(holder)[this.trigger] : null;
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    if (holder) {
      var btns = this.buttons(holder);
      for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-expanded', 'false');
    }
    this.openHash = null;
    document.removeEventListener('keydown', this.onKey);
    if (focus && btn) btn.focus();
  };

  /**
   * Runs patch(), which may replace a message's meta line or picture line,
   * and gives the focus back to the same airtime button (the n-th of its
   * message) if it had it: a live copy must not drop a keyboard reader to
   * the page (PR 2068 F8).
   */
  Explainer.prototype.keepFocus = function (holder, patch) {
    var btns = this.buttons(holder);
    var at = Array.prototype.indexOf.call(btns, document.activeElement);
    patch();
    if (at < 0) return;
    var now = this.buttons(holder)[at];
    if (now && now !== document.activeElement) now.focus({ preventScroll: true });
  };

  /** After the list was drawn again: the open explanation stays open. */
  Explainer.prototype.restore = function () {
    if (this.openHash == null) return;
    var holder = this.holder(this.openHash);
    var fig = figure(this.lookup(this.openHash));
    if (!holder || !fig) { this.close(false); return; }
    var old = document.getElementById(PANEL_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    this.place(holder, fig);
  };

  /** After message hash's figure changed in place: the panel says the new one. */
  Explainer.prototype.refresh = function (hash) {
    if (this.openHash !== hash) return;
    this.restore();
  };

  Explainer.prototype.destroy = function () {
    this.close(false);
    this.container.removeEventListener('click', this.onClick);
  };

  var api = {
    COST_HREF: COST_HREF,
    PANEL_ID: PANEL_ID,
    figure: figure,
    revealDelta: revealDelta,
    secondsAtLeast: secondsAtLeast,
    metaText: metaText,
    pictureText: pictureText,
    metaHtml: metaHtml,
    pictureHtml: pictureHtml,
    explanationHtml: explanationHtml,
    liveFields: liveFields,
    grow: grow,
    Explainer: Explainer,
  };
  root.MessageAirtime = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
