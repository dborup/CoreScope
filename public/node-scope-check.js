/* node-scope-check.js — #1035 M2: "Recommended scopes here (meshguide.dk)"
 * on the full node page of a repeater or room with an advertised position.
 *
 * Shows the scopes meshguide.dk recommends for where the node stands next
 * to what the node has (its default scope: the firmware's own report, else
 * its newest flood advert, else the ingestor's inference from an older one;
 * and, when an observer reported it, its configured allow-list). Information only: the wording
 * never calls the node wrong (owner decision 5 on #1035).
 *
 * Data: GET /api/nodes/{pubkey}/scope-check (cmd/server/node_scope_check.go,
 * M1's engine), one request per node view, after the DAGI config (one per
 * page session, shared with every DAGI page): it says whether DAGI is on
 * (off: no request, no card) and gives the credit line, however the page
 * was reached. Every value from the API or the node is written with
 * textContent (XSS gate).
 */
(function (root) {
  'use strict';

  var SECTION_ID = 'node-scope-check';

  // applies: repeaters and rooms with an advertised position (never an
  // estimated one), the same rule as the server's.
  function applies(n) {
    if (!n || (n.role !== 'repeater' && n.role !== 'room')) return false;
    var lat = Number(n.lat), lon = Number(n.lon);
    if (n.lat == null || n.lon == null || !isFinite(lat) || !isFinite(lon)) return false;
    return !(lat === 0 && lon === 0);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function chips(names, cls) {
    var box = el('span', 'scope-check-chips');
    (names || []).forEach(function (name) {
      box.appendChild(el('span', 'badge-scope' + (cls ? ' ' + cls : ''), String(name)));
    });
    return box;
  }

  var DEFAULT_TEXT = {
    recommended: 'the recommended default scope',
    in_list: 'in the recommended list for this position',
    other_meshguide: 'a meshguide.dk scope recommended for other positions',
    not_meshguide: 'not among meshguide.dk’s scopes',
    undecoded: 'scoped with a region this instance has no name for',
    none: 'no default scope'
  };

  function defaultText(status) {
    return Object.prototype.hasOwnProperty.call(DEFAULT_TEXT, status) ? DEFAULT_TEXT[status] : DEFAULT_TEXT.none;
  }

  function shortDate(s) {
    if (!s) return '';
    var d = new Date(s);
    return isNaN(d.getTime()) ? String(s) : d.toISOString().slice(0, 10);
  }

  function row(dl, label, value, testid) {
    var dt = el('dt', null, label);
    var dd = el('dd');
    if (testid) dd.setAttribute('data-testid', testid);
    if (typeof value === 'string') dd.textContent = value; else dd.appendChild(value);
    dl.appendChild(dt);
    dl.appendChild(dd);
    return dd;
  }

  /** describeDefault is the wording of a node's default scope, shared by
   *  the node page and the Scope Audit Location view (#1035 M3): the chip
   *  (the scope, "cannot be decoded" or none), how it relates to the
   *  recommendation and where it comes from (data.defaultSource,
   *  cmd/server/node_scope_check.go: the node's own report, its newest
   *  flood advert or an earlier scoped advert). Plain strings only. */
  function describeDefault(data) {
    data = data || {};
    var d = data.default || {};
    var status = d.status;
    var src = data.defaultSource;
    var advertAt = data.defaultAdvertAt ? ' (' + shortDate(data.defaultAdvertAt) + ')' : '';
    var out = { chip: null, unknown: false, text: '', from: '' };
    if (status === 'undecoded') { out.chip = 'cannot be decoded'; out.unknown = true; }
    else if (d.scope) out.chip = String(d.scope);
    if (status === 'none' && !src) {
      out.text = 'Not known: no flood advert from this node is stored here.';
    } else if (status === 'none' && src === 'advert') {
      out.text = 'no default scope: the newest flood advert' + advertAt + ' was not scoped';
    } else if (status === 'undecoded' && src === 'advert') {
      out.text = 'the newest flood advert' + advertAt + ' was scoped with a region this instance has no name for';
    } else {
      out.text = defaultText(status);
      if (src === 'confirmed') out.from = 'reported by the node' + (data.defaultConfirmedAt ? ', ' + shortDate(data.defaultConfirmedAt) : '');
      else if (src === 'advert') out.from = 'newest flood advert' + (data.defaultAdvertAt ? ', ' + shortDate(data.defaultAdvertAt) : '');
      else if (src === 'inferred') out.from = 'from an earlier scoped advert';
    }
    return out;
  }

  function defaultValue(data) {
    var box = el('span');
    var p = describeDefault(data);
    if (p.chip) box.appendChild(el('span', 'badge-scope' + (p.unknown ? ' badge-scope-unknown' : ''), p.chip));
    box.appendChild(el('span', 'scope-check-note', (p.chip ? ' ' : '') + p.text));
    if (p.from) box.appendChild(el('span', 'scope-check-note', ' (' + p.from + ')'));
    return box;
  }

  function scopeNames(list) {
    return (list || []).map(function (s) { return s && s.name; }).filter(Boolean);
  }

  function listValue(l, reportedAt) {
    var box = el('div', 'scope-check-list');
    box.appendChild(el('div', 'scope-check-note', 'From an observer report' + (reportedAt ? ', ' + shortDate(reportedAt) : '') + '.'));
    var listed = l.listed || [], notListed = scopeNames(l.notListed);
    var other = l.otherMeshguide || [], unknown = l.notMeshguide || [];
    if (!listed.length && !other.length && !unknown.length) {
      box.appendChild(el('div', null, l.wildcard ? 'Only * (unscoped floods).' : 'The reported list is empty.'));
    }
    var parts = [
      ['Recommended, in the list', listed, '', 'scope-check-listed'],
      ['Recommended, not in the list', notListed, 'scope-check-chip-muted', 'scope-check-not-listed'],
      ['In the list, recommended elsewhere', other, '', 'scope-check-other'],
      ['In the list, not a meshguide.dk scope', unknown, '', 'scope-check-unknown']
    ];
    parts.forEach(function (p) {
      if (!p[1].length) return;
      var line = el('div', 'scope-check-line');
      line.setAttribute('data-testid', p[3]);
      line.appendChild(el('span', 'scope-check-label', p[0] + ': '));
      line.appendChild(chips(p[1], p[2]));
      box.appendChild(line);
    });
    if (l.wildcard && (listed.length || other.length || unknown.length)) {
      box.appendChild(el('div', 'scope-check-note', 'The list also has * (unscoped floods).'));
    }
    return box;
  }

  /** render builds the section's content from a scope-check answer; null
   *  when there is nothing to show (not applicable). credit is an optional
   *  DAGI credit element. */
  function render(data, credit) {
    if (!data || !data.applicable || !data.recommendation) return null;
    var rec = data.recommendation;
    var frag = el('div', 'scope-check');
    var h = el('h4', null, 'Recommended scopes here ');
    h.appendChild(el('span', 'scope-check-note', '(meshguide.dk)'));
    frag.appendChild(h);

    var place = [rec.postnummer, rec.postnummerName].filter(Boolean).join(' ');
    frag.appendChild(el('p', 'scope-check-lead', 'For the position this node advertises' + (place ? ' (' + place + ')' : '') + ', meshguide.dk recommends:'));
    var recLine = chips(scopeNames(rec.scopes));
    recLine.setAttribute('data-testid', 'scope-check-recommended');
    frag.appendChild(recLine);
    var defLine = el('p', 'scope-check-note', 'Recommended default scope: ' + (rec.default || 'dk') + '.');
    frag.appendChild(defLine);
    if (!rec.postalData) {
      frag.appendChild(el('p', 'scope-check-note', 'meshguide.dk has postal scopes only for Fyn and Sjælland, so none are listed here.'));
    }

    frag.appendChild(el('h5', null, 'This node has'));
    var dl = el('dl', 'scope-check-have');
    row(dl, 'Default scope', defaultValue(data), 'scope-check-default');
    var l = data.list || {};
    row(dl, 'Configured scopes', l.reported ? listValue(l, data.listReportedAt) : 'Not reported by an observer.', 'scope-check-configured');
    frag.appendChild(dl);

    var foot = el('p', 'scope-check-note scope-check-foot');
    foot.appendChild(document.createTextNode('Information only. If the advertised position is wrong, so is this recommendation. '));
    var src = data.source || {};
    var a = el('a', null, 'Open meshguide.dk ↗');
    a.href = /^https:\/\//.test(src.url || '') ? src.url : 'https://meshguide.dk/';
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    foot.appendChild(a);
    if (src.commit) foot.appendChild(document.createTextNode(' Rules at commit ' + String(src.commit).slice(0, 7) + '.'));
    frag.appendChild(foot);
    if (credit) frag.appendChild(credit);
    return frag;
  }

  // The node page renders twice on a cold load (nodes.js), so the last
  // answer (or the request in flight) is reused for REUSE_MS: one request
  // per node view. One entry only; a failed request is not kept.
  var REUSE_MS = 60000;
  var last = null;
  function load(pk) {
    var now = Date.now();
    if (last && last.pk === pk && now - last.at < REUSE_MS) return last.promise;
    var entry = { pk: pk, at: now, promise: null };
    entry.promise = fetch('/api/nodes/' + encodeURIComponent(pk) + '/scope-check', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function (e) { if (last === entry) last = null; throw e; });
    last = entry;
    return entry.promise;
  }

  /** dagiOn resolves whether DAGI is on, with its config (and so its
   *  credit) loaded: DagiFilter.enabled() fetches /api/config/dagi once per
   *  page session, so a cold deep link gets the credit too (review F3 on
   *  #1106) and an instance with DAGI off makes no /scope-check request
   *  (F7). Without DagiFilter the server's 404 decides. */
  function dagiOn() {
    var D = root.DagiFilter;
    if (!D || typeof D.enabled !== 'function') return Promise.resolve(true);
    return D.enabled();
  }

  /** mount fills el (the hidden #node-scope-check card) for node n. It
   *  stays hidden for anything not applicable or on any error. opts.scroll
   *  scrolls to it once filled (the ?section= deep link). Returns a promise. */
  function mount(box, n, opts) {
    opts = opts || {};
    if (!box || !applies(n) || typeof fetch !== 'function') return Promise.resolve(false);
    var pk = n.public_key;
    box.setAttribute('data-pubkey', pk);
    return dagiOn()
      .then(function (on) { return on ? load(pk) : null; })
      .then(function (data) {
        // A re-render for another node replaced or re-keyed the card.
        if (box.getAttribute('data-pubkey') !== pk || box.isConnected === false) return false;
        var credit = root.DagiFilter && typeof root.DagiFilter.creditElement === 'function' ? root.DagiFilter.creditElement() : null;
        var content = render(data, credit);
        if (!content) return false;
        box.textContent = '';
        box.appendChild(content);
        box.hidden = false;
        if (opts.scroll && typeof box.scrollIntoView === 'function') box.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return true;
      })
      .catch(function () { return false; });
  }

  root.NodeScopeCheck = { SECTION_ID: SECTION_ID, applies: applies, render: render, mount: mount, defaultText: defaultText, describeDefault: describeDefault };
})(typeof window !== 'undefined' ? window : this);
