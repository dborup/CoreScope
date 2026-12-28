/* #789 M3 — the admin-key session the admin tools share (Channels →
 * suggestions, Tools → Antenna Height Claims).
 *
 * The key lives only in the session object's closure: never localStorage,
 * sessionStorage, a cookie, a global or the URL. It is gone after "Lock"
 * (clear) or a page reload. Each page creates its own session, so unlocking
 * one tool does not unlock another.
 *
 * request(method, path, opts) calls /api + path and resolves to the parsed
 * JSON body (null when empty); a non-2xx answer rejects with an Error whose
 * message is the server's {error}, whose status is the HTTP status and
 * whose reason is the server's {reason} ('' when it gave none).
 * opts.admin adds the key as X-API-Key, opts.body is sent as JSON and
 * opts.signal is passed through. #1017 M6: opts.raw is sent as it is (a
 * photo Blob) with opts.contentType, and opts.blob resolves to the body as
 * a Blob (an image fetched with the key, so the key is never in a URL).
 */
(function (root) {
  'use strict';

  function create() {
    var key = null; // memory only

    function request(method, path, opts) {
      opts = opts || {};
      var headers = { 'Accept': opts.blob ? '*/*' : 'application/json' };
      var body;
      if (opts.raw !== undefined) {
        headers['Content-Type'] = opts.contentType;
        body = opts.raw;
      } else if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
      if (opts.admin && key) headers['X-API-Key'] = key;
      return fetch('/api' + path, {
        method: method,
        headers: headers,
        body: body,
        cache: 'no-store',
        signal: opts.signal
      }).then(function (res) {
        if (opts.blob && res.ok) return res.blob();
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
          if (!res.ok) {
            var err = new Error((data && data.error) || ('Request failed (' + res.status + ')'));
            err.status = res.status;
            err.reason = data && typeof data.reason === 'string' ? data.reason : '';
            err.body = data; // the parsed answer, or null (queued: false, MeshSession.notQueued)
            throw err;
          }
          return data;
        });
      });
    }

    return {
      set: function (k) { key = k ? String(k) : null; },
      clear: function () { key = null; },
      has: function () { return key !== null; },
      request: request
    };
  }

  root.MCAdminKey = { create: create };

  // #1033 E — SiteAdmin: whether this tab's visitor has shown the admin key.
  // The customizer's operator tabs (Branding, Home, GeoFilter) and the
  // operator wording of notices (EstimatedPositions in roles.js) follow it.
  // unlock(key) asks GET /api/admin/check, which answers 200 for the admin
  // key only; the key is used for that one request and not kept. The state
  // lives in memory and is gone after Lock or a reload, like the tools' key
  // sessions. A change fires site-admin-changed on window. (Line comments
  // on purpose: test-channel-proposals.js strips block comments with a
  // regex, and the blob Accept value above opens one for it.)
  var siteAdmin = false;
  function setSiteAdmin(v) {
    v = !!v;
    if (v === siteAdmin) return;
    siteAdmin = v;
    if (root.dispatchEvent && typeof CustomEvent === 'function') {
      root.dispatchEvent(new CustomEvent('site-admin-changed', { detail: { admin: v } }));
    }
  }
  root.SiteAdmin = {
    isAdmin: function () { return siteAdmin; },
    unlock: function (key) {
      if (!key) return Promise.resolve(false);
      return fetch('/api/admin/check', {
        method: 'GET',
        headers: { 'Accept': 'application/json', 'X-API-Key': String(key) },
        cache: 'no-store'
      }).then(function (res) {
        setSiteAdmin(res.ok);
        return !!res.ok;
      }, function () { return false; });
    },
    lock: function () { setSiteAdmin(false); }
  };
})(typeof window !== 'undefined' ? window : this);
