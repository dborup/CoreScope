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
 *
 * Nothing is drawn into a host that has left the page, so a late answer
 * never paints over another tab's content.
 */
(function (root) {
  'use strict';

  var FOCUS_KEY = '__retryNoticeFocus';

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
    if (host[FOCUS_KEY]) { host[FOCUS_KEY] = false; built.btn.focus(); }
    return built.btn;
  }

  /** True once if the keyboard was on "Try again" when it was pressed. */
  function took(host) {
    if (!host || !host[FOCUS_KEY]) return false;
    host[FOCUS_KEY] = false;
    return true;
  }

  var api = { show: show, took: took };
  root.RetryNotice = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
