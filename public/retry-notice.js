/* #2038 — one "Try again" for a page that failed to load.
 *
 * RetryNotice.show(host, text, onRetry) draws the plain-words line and the
 * button into `host` (the same words and look as Packets, Wire and Badges:
 * a .btn-secondary of 44 px, theme variables only). The text never carries
 * the error message or a request path.
 *
 * Pressing the button disables it and calls onRetry(). The caller loads
 * again with the request cache bypassed ({ bust: true } for api()). If the
 * keyboard was on the button, the next notice for the same host takes the
 * focus; when the load works instead, the caller asks RetryNotice.took(host)
 * and moves the focus to its content, so it never falls to the document.
 * The focus is only taken while it is still free (on the document body, or
 * inside host): a visitor who moved it elsewhere keeps it there. Reading
 * the flag always clears it, so none is left behind for a later notice.
 *
 * Nothing is drawn into a host that has left the page, so a late answer
 * never paints over another tab's content.
 */
(function (root) {
  'use strict';

  var FOCUS_KEY = '__retryNoticeFocus';

  // The visitor has not put the focus anywhere else since the press: it is
  // on nothing (the pressed button went with the old content) or in host.
  function focusFree(host, doc) {
    doc = doc || host.ownerDocument || root.document;
    var a = doc && doc.activeElement;
    return !a || a === doc.body || a === doc.documentElement ||
      (typeof host.contains === 'function' && host.contains(a));
  }

  function build(doc, text, onRetry, host) {
    var box = doc.createElement('div');
    box.className = 'retry-notice';
    box.setAttribute('role', 'alert');
    var p = doc.createElement('p');
    p.className = 'retry-notice-text';
    p.textContent = text;
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary retry-notice-btn';
    btn.textContent = 'Try again';
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      host[FOCUS_KEY] = doc.activeElement === btn;
      btn.disabled = true;
      onRetry();
    });
    box.appendChild(p);
    box.appendChild(btn);
    return { box: box, btn: btn };
  }

  /** Replaces the content of host; returns the button, or null when host
   *  has left the document. */
  function show(host, text, onRetry, doc) {
    doc = doc || (host && host.ownerDocument) || root.document;
    if (!host || host.isConnected === false) return null;
    var built = build(doc, text, onRetry, host);
    if (typeof host.replaceChildren === 'function') host.replaceChildren(built.box);
    else { host.textContent = ''; host.appendChild(built.box); }
    var want = !!host[FOCUS_KEY];
    host[FOCUS_KEY] = false;
    if (want && focusFree(host, doc)) built.btn.focus();
    return built.btn;
  }

  /** True once if the keyboard was on "Try again" when it was pressed and
   *  the focus has not been moved since. Always clears the flag. */
  function took(host) {
    if (!host || !host[FOCUS_KEY]) return false;
    host[FOCUS_KEY] = false;
    return focusFree(host);
  }

  /** When the load works: if the keyboard was on "Try again" (now gone),
   *  moves the focus to host so it never falls to the document. */
  function landed(host) {
    if (!took(host)) return false;
    host.tabIndex = -1;
    if (typeof host.focus === 'function') host.focus({ preventScroll: true });
    return true;
  }

  /** The keyboard's place follows a retry that redraws a larger host. */
  function moveFocus(from, to) {
    if (from && to && from !== to && took(from)) to[FOCUS_KEY] = true;
  }

  /** show() into `host`, a box inside `outer`, where again() redraws all of
   *  `outer` (and returns its promise). The keyboard's place follows the press
   *  to the next notice, or lands on `outer` when the load works. */
  function showIn(host, outer, text, again) {
    moveFocus(outer, host);
    return show(host, text, function () {
      moveFocus(host, outer);
      Promise.resolve(again()).then(function () { landed(outer); });
    });
  }

  var api = { show: show, took: took, landed: landed, moveFocus: moveFocus, showIn: showIn };
  root.RetryNotice = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
