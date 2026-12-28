/* node-relays.js — "Where this node's traffic goes" on the node page
 * (#951 M2).
 *
 * A closed <details> card: GET /api/nodes/{pubkey}/relays?hours=24|168 is
 * asked only when the reader opens it (or arrives on ?section=relays), never
 * with the page itself. One answer per window and visit. The body is
 * ObserverRelays.section in node wording ("Only way out"), so both pages
 * read the server's verdict the same way.
 *
 * The URL holds the state (AGENTS.md deep linking): ?section=relays while
 * the card is open, plus ?relays=7d for the 7-day window and ?relaysGraph=1
 * while the graph is open (#951 M3), written with replaceState (no history
 * entry, no re-route).
 *
 * Pure helpers (isOpen, sectionHash) need no DOM; mount(el, pubkey, deps)
 * builds the card with createElement and textContent only. deps: api (the
 * app's api()), win (window: location, history), doc (document).
 * window.NodeRelays in the browser, module.exports in Node.
 */
(function () {
  'use strict';

  var TITLE = "Where this node's traffic goes";

  function hashParams(hash) {
    var s = String(hash || '');
    var i = s.indexOf('?');
    return { base: i < 0 ? s : s.slice(0, i), params: new URLSearchParams(i < 0 ? '' : s.slice(i + 1)) };
  }

  function isOpen(hash) {
    return hashParams(hash).params.get('section') === 'relays';
  }

  // sectionHash: hash with the card open (section=relays, relays=7d for
  // 168 h) or closed (those and relaysGraph dropped; another section is
  // left alone).
  function sectionHash(hash, open, hours) {
    var h = hashParams(hash);
    if (open) {
      h.params.set('section', 'relays');
      if (hours === 168) h.params.set('relays', '7d'); else h.params.delete('relays');
    } else {
      if (h.params.get('section') === 'relays') h.params.delete('section');
      h.params.delete('relays');
      h.params.delete('relaysGraph');
    }
    var qs = h.params.toString();
    return h.base + (qs ? '?' + qs : '');
  }

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // mount: the card in el for node pubkey. A card already mounted for the
  // same node (a re-render that kept it) is left as it is.
  function mount(el0, pubkey, deps) {
    if (!el0 || !deps) return;
    if (el0.getAttribute('data-node') === pubkey && el0.getAttribute('data-mounted') === 'true') return;
    var R = (deps.win && deps.win.ObserverRelays) || (typeof window !== 'undefined' && window.ObserverRelays);
    var win = deps.win, doc = deps.doc;
    el0.textContent = '';
    el0.setAttribute('data-node', pubkey);
    el0.setAttribute('data-mounted', 'true');

    var details = el(doc, 'details', 'node-relays-details');
    var summary = el(doc, 'summary', 'node-relays-toggle');
    summary.setAttribute('data-testid', 'node-relays-toggle');
    summary.appendChild(el(doc, 'span', 'node-relays-title', TITLE));
    details.appendChild(summary);
    var region = el(doc, 'div', 'node-relays-region');
    region.setAttribute('data-testid', 'node-relays-region');
    details.appendChild(region);
    el0.appendChild(details);

    var cache = {};   // hours -> the answer's promise, for this visit
    var shown = null; // the window drawn or being drawn; null while closed
    var maxHours = 168; // the longest window the server answers, from its last answer

    function hoursNow() { return R.windowFromHash(win.location.hash); }
    function writeHash(next) {
      if (next === win.location.hash) return;
      win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search + next);
    }
    function load(hours) {
      if (!cache[hours]) {
        cache[hours] = deps.api('/nodes/' + encodeURIComponent(pubkey) + '/relays?hours=' + hours)
          .catch(function (e) { delete cache[hours]; throw e; });
      }
      return cache[hours];
    }
    // place draws build(opts) into the region. Focus inside it (a window
    // button, Retry) goes to the window buttons, so a redraw never drops it.
    function place(build) {
      var hadFocus = region.contains(doc.activeElement);
      region.textContent = '';
      region.appendChild(build({
        hours: hoursNow(),
        kind: 'node',
        onWindow: function (hours) {
          writeHash(sectionHash(win.location.hash, true, hours));
          fill();
        },
        onRetry: fill,
        graphOpen: R.graphFromHash(win.location.hash),
        onGraph: function (open) { writeHash(R.graphHash(win.location.hash, open)); },
      }));
      if (hadFocus) {
        var btn = region.querySelector('.obs-relays-win[aria-pressed="true"]:not(:disabled)')
          || region.querySelector('.obs-relays-win:not(:disabled)');
        if (btn) btn.focus();
      }
    }
    function fill() {
      var hours = hoursNow();
      shown = hours;
      if (!cache[hours]) {
        region.textContent = '';
        region.appendChild(el(doc, 'div', 'text-muted obs-dn-note', 'Loading…'));
      }
      // A later window choice, or a closed card, owns the region.
      function stale() { return !details.open || shown !== hours || hoursNow() !== hours; }
      return load(hours).then(function (resp) {
        maxHours = (resp && resp.window && resp.window.max_hours) || maxHours;
        if (stale()) return;
        place(function (opts) { return R.section(resp, opts, doc); });
      }, function (e) {
        if (stale()) return;
        place(function (opts) {
          opts.maxHours = maxHours;
          return R.errorSection(R.errorText(e), opts, doc);
        });
      });
    }

    details.addEventListener('toggle', function () {
      if (!details.open) {
        shown = null;
        writeHash(sectionHash(win.location.hash, false, 24));
        return;
      }
      writeHash(sectionHash(win.location.hash, true, hoursNow()));
      if (shown !== hoursNow()) fill();
    });
    details.open = isOpen(win.location.hash);
    if (details.open) fill();
  }

  var api = { TITLE: TITLE, isOpen: isOpen, sectionHash: sectionHash, mount: mount };
  if (typeof window !== 'undefined') window.NodeRelays = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
