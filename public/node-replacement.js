/* #1340 M3 — the replaced-hardware hint on the node pages.
 *
 * GET /api/nodes/{pubkey} carries an optional `replacement`
 * ({ replacedBy?, replaces? }, each { publicKey, name, oldLastSeen,
 * newFirstSeen }; docs/api-spec.md "Replaced hardware hint"). The server
 * decides the pair; this module only shows it, worded as a likelihood: a
 * hint, not a confirmed link.
 *
 *   render(hint, opts) -> a <div class="node-replacement"> or null when
 *     there is nothing to show. opts.doc is the document, opts.formatDate
 *     formats an ISO time (default: its YYYY-MM-DD).
 *
 * Names and keys come from strangers: the DOM is built with createElement
 * and textContent, never HTML strings, and a link's key must be hex.
 */
(function () {
  'use strict';

  var KEY_RE = /^[0-9a-f]{8,64}$/i;
  var WHY = 'Same name and role, within 100 m. The old key has been silent for at least 3 days; the new key was first heard within 24 h after it went silent. Not confirmed by the owner.';

  function defaultFormatDate(iso) {
    return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : '—';
  }

  // One line: prefix, a link to the other key's page, " on <date>".
  function line(doc, kind, prefix, link, formatDate) {
    if (!link || typeof link.publicKey !== 'string' || !KEY_RE.test(link.publicKey)) return null;
    var key = link.publicKey.toLowerCase();
    var row = doc.createElement('div');
    row.className = 'node-replacement-line';
    row.setAttribute('data-kind', kind);
    row.appendChild(doc.createTextNode(prefix + ' '));
    var a = doc.createElement('a');
    a.className = 'mono node-replacement-link';
    a.setAttribute('href', '#/nodes/' + encodeURIComponent(key));
    a.setAttribute('title', (link.name ? String(link.name) + ' · ' : '') + key);
    a.textContent = key.slice(0, 8) + '…';
    row.appendChild(a);
    row.appendChild(doc.createTextNode(' on ' + formatDate(link.newFirstSeen)));
    return row;
  }

  function render(hint, opts) {
    opts = opts || {};
    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    if (!doc || !hint || typeof hint !== 'object') return null;
    var formatDate = typeof opts.formatDate === 'function' ? opts.formatDate : defaultFormatDate;
    var lines = [
      line(doc, 'replacedBy', 'Probably replaced by', hint.replacedBy, formatDate),
      line(doc, 'replaces', 'Probably replaced', hint.replaces, formatDate)
    ].filter(Boolean);
    if (!lines.length) return null;
    var box = doc.createElement('div');
    box.className = 'node-replacement';
    box.setAttribute('role', 'note');
    lines.forEach(function (l) { box.appendChild(l); });
    var why = doc.createElement('div');
    why.className = 'node-replacement-why';
    why.textContent = WHY;
    box.appendChild(why);
    return box;
  }

  var api = { render: render };
  if (typeof window !== 'undefined') window.NodeReplacement = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
