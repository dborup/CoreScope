/**
 * #2067: what one channel message cost on the air, "at least".
 *
 * The server sends, for a message sent by flood (cmd/server/message_airtime.go):
 *   relayCount       the distinct repeaters identified in the paths of all its
 *                    observations: the count of Relay Airtime Share and Tools ›
 *                    What does a message cost?, the sender's own sending not in it;
 *   relayFrameBytes  the shortest frame a repeater sends for it.
 * A live reception carries relay_count (the store's count after it) and
 * relay_frame_bytes. The figure is relayCount × the time on air of
 * relayFrameBytes from /api/config/client frameAirtimeMs (roles.js puts it in
 * window.MC_FRAME_AIRTIME_MS), the site's one radio setting.
 *
 * Always "at least": repeaters no observer heard, hops the ingestor could not
 * name and the sender's own sending are not counted, the frame is the
 * shortest a repeater sends, and the table's whole milliseconds are taken at
 * their lower edge and the seconds rounded down. No colours, no ranking.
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
   * perSendMs, totalMs }. totalMs is the lower bound: each sending at the
   * lower edge of its rounded table entry.
   */
  function figure(msg) {
    if (!msg || !isCount(msg.relayCount) || !isCount(msg.relayFrameBytes) || msg.relayFrameBytes === 0) return null;
    var ms = frameMs(msg.relayFrameBytes);
    if (ms == null) return null;
    return { relays: msg.relayCount, frameBytes: msg.relayFrameBytes, perSendMs: ms, totalMs: msg.relayCount * (ms - 0.5) };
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
    return fig.relays === 0 ? 'airtime: no repeater identified' : 'airtime at least ' + secondsAtLeast(fig.totalMs);
  }

  /** The line under a picture, without its button. */
  function pictureText(fig) {
    if (fig.relays === 0) return 'Airtime: no repeater identified';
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
    var one = 'One sending of it takes about ' + secondsAbout(fig.perSendMs) + ' on the air: the shortest frame a repeater sends for it, ' +
      fig.frameBytes + ' bytes, with the radio settings of this site.';
    var head = fig.relays === 0
      ? '<p><strong>No repeater identified.</strong> Our observers saw no repeater we could name send this message on. ' + one + '</p>'
      : '<p><strong>Airtime at least ' + secondsAtLeast(fig.totalMs) + '.</strong> Our observers saw at least ' + repeaters(fig.relays) +
        ' send this message on. ' + one + ' Together that is at least ' + secondsAtLeast(fig.totalMs) + '.</p>';
    return head +
      '<p>It is at least: repeaters no observer heard, hops whose repeater the path does not name for certain, and the sender\'s own sending are not counted. ' +
      'The seconds are added up over all the repeaters, so the mesh is not busy that long in any one place.</p>' +
      '<p><a href="' + COST_HREF + '">What does a message cost?</a></p>';
  }

  /** A live reception's figure fields, or null when it carries none. */
  function liveFields(data) {
    data = data || {};
    var pkt = data.packet || {};
    var c = isCount(data.relay_count) ? data.relay_count : pkt.relay_count;
    var f = isCount(data.relay_frame_bytes) ? data.relay_frame_bytes : pkt.relay_frame_bytes;
    return isCount(c) && isCount(f) && f > 0 ? { relayCount: c, relayFrameBytes: f } : null;
  }

  /**
   * Another reception of msg: its figure grows to the store's count. A
   * reception without the fields may bring repeaters that cannot be counted,
   * so the figure goes until the next load rather than stay too low.
   * Returns whether msg changed.
   */
  function grow(msg, live) {
    if (!live) {
      if (msg.relayCount === undefined && msg.relayFrameBytes === undefined) return false;
      msg.relayCount = undefined;
      msg.relayFrameBytes = undefined;
      return true;
    }
    var c = isCount(msg.relayCount) ? Math.max(msg.relayCount, live.relayCount) : live.relayCount;
    var f = isCount(msg.relayFrameBytes) && msg.relayFrameBytes > 0 ? msg.relayFrameBytes : live.relayFrameBytes;
    if (c === msg.relayCount && f === msg.relayFrameBytes) return false;
    msg.relayCount = c;
    msg.relayFrameBytes = f;
    return true;
  }

  // ---- the explanation ---------------------------------------------------

  /**
   * Wires the explanation into a message list. container holds messages as
   * elements with data-msg-hash; lookup(hash) returns the message. One panel,
   * under one message at a time; its state survives a redraw (restore) and a
   * grown figure (refresh).
   */
  function Explainer(container, lookup) {
    this.container = container;
    this.lookup = lookup;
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
    this.place(holder, fig);
    document.addEventListener('keydown', this.onKey);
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
