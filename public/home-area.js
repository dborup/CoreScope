/* === CoreScope — home-area.js (Home "Find your area", #1039 M1) ===
 *
 * The pure half of Home's postnummer lookup: input validation, the one
 * lookup, the card's view-model built from one GET
 * /api/analytics/dagi-area answer, the onward links and the
 * #/home?postnr= hash. No DOM: home.js renders the view-model with
 * createElement and textContent, so names and codes reach no HTML sink.
 *
 * A code is sent only after it has been checked against /api/config/dagi
 * (DagiFilter.entryFor): short, non-digit and unknown codes never reach the
 * server. A street-postcode member (1200) is its group (1050) on the wire
 * and in every link; the card's title names the member the user typed.
 * Nothing is stored: the lookup lives in the URL only, and it never
 * changes the site-wide DAGI filter (only an onward link does, as every
 * area link does).
 */
'use strict';

(function (root) {
  var PARAM = 'postnr';
  var CODE = /^[0-9]{4}$/;
  var DIGITS = /^[0-9]{1,3}$/;

  // #1326 M1 (owner decision 2): English sentences, with the Danish term
  // "postnummer" used as a name (lower case inside a sentence), as the DAGI
  // filter control does with its layer names. The field takes 4 digits
  // only, so no text promises a kommune. Every text the block shows is here;
  // home.js has none of its own.
  var TEXT = {
    heading: 'Find your area',
    label: 'Postnummer',
    placeholder: 'e.g. 8000',
    find: 'Find',
  };

  var MESSAGES = {
    empty: 'Enter a postnummer (4 digits)',
    short: 'Enter a postnummer (4 digits)',
    invalid: 'A postnummer is 4 digits, like 8000',
    error: 'Could not load this area. Try again.',
  };

  // The gap flags of GET /api/analytics/dagi-area (dagiAreaGaps, #1034) as
  // sentences, in the server's order; link names the dagi.gapLinks key
  // that recruits for it.
  var GAPS = {
    'no-nodes': { text: 'No nodes here yet', link: null },
    'no-repeater': { text: 'No repeater here yet', link: ['hardwareUrl', 'Recommended hardware'] },
    'no-observer': { text: 'No observer here yet', link: ['observerGuideUrl', 'Set up an observer'] },
    'nothing-heard': { text: 'Nothing heard or relayed here in the last 24 h', link: null },
  };

  // Onward links: the pages that already take ?postnr= (#740 M3, #1055).
  var LINKS = [
    { key: 'map', label: 'Map', route: '#/map?' },
    { key: 'live', label: 'Live', route: '#/live?' },
    { key: 'nodes', label: 'Nodes', route: '#/nodes?' },
    { key: 'analytics', label: 'Area analytics', route: '#/analytics?tab=dagi-areas&' },
  ];

  /** The input as {state, code}: 'empty', 'short' (1-3 digits), 'ok'
   *  (exactly 4 ASCII digits) or 'invalid' (anything else). Trimmed. */
  function parse(raw) {
    var code = String(raw == null ? '' : raw).trim();
    if (!code) return { state: 'empty', code: '' };
    if (CODE.test(code)) return { state: 'ok', code: code };
    if (DIGITS.test(code)) return { state: 'short', code: code };
    return { state: 'invalid', code: code };
  }

  /** What a state says to the user. */
  function message(p) {
    if (p && p.state === 'unknown') return 'There is no postnummer ' + p.code;
    return MESSAGES[p && p.state] || MESSAGES.empty;
  }

  /** The hint while a checked code is being looked up. */
  function lookingUp(code) { return 'Looking up postnummer ' + code + '\u2026'; }

  /** The hint (a polite live region) once the card shows. */
  function showing(title) { return 'Showing ' + title; }

  function fail(state, code) {
    var p = { ok: false, state: state, code: code };
    p.message = message(p);
    return p;
  }

  /** The input checked against the config (entryFor is
   *  DagiFilter.entryFor). ok: {typed, code (the group key for a street
   *  postcode), name, label}; else {state, code, message}. */
  function resolve(raw, entryFor) {
    var p = parse(raw);
    if (p.state !== 'ok') return fail(p.state, p.code);
    var e = typeof entryFor === 'function' ? entryFor({ param: PARAM, code: p.code }) : null;
    if (!e) return fail('unknown', p.code);
    var label = e.label + (e.code !== p.code ? ' (includes ' + p.code + ')' : '');
    return { ok: true, state: 'ok', typed: p.code, code: e.code, name: e.name, label: label };
  }

  /** The name shown while typing: the label of a checked 4-digit code, ''
   *  otherwise (and before the config has loaded). */
  function preview(raw, entryFor) {
    var r = resolve(raw, entryFor);
    return r.ok ? r.label : '';
  }

  /** The area request's path for api() (a checked code only). */
  function requestPath(code) {
    return '/analytics/dagi-area?' + PARAM + '=' + encodeURIComponent(code);
  }

  /** One lookup. deps: ready() resolves once the config has loaded (false
   *  when it did not: an error, so a reload retries, never "unknown"),
   *  entryFor checks a code, fetchArea(code) is the one area request, links
   *  are dagi.gapLinks (or a function that returns them, read once the
   *  config has loaded) and safeLink the URL check every gap link passes
   *  (AnalyticsDagiAreas.safeLink, the Areas tab's). Resolves to
   *  {ok: true, resolved, view} or a failure {ok: false, state, code,
   *  message}; never rejects. Nothing is requested for a code the config
   *  does not know. */
  function lookup(raw, deps) {
    var p = parse(raw);
    if (p.state !== 'ok') return Promise.resolve(fail(p.state, p.code));
    return Promise.resolve(deps.ready()).then(function (loaded) {
      if (loaded === false) return fail('error', p.code);
      var r = resolve(p.code, deps.entryFor);
      if (!r.ok) return r;
      return Promise.resolve(deps.fetchArea(r.code)).then(function (resp) {
        if (!resp || !resp.row || String(resp.row.code) !== r.code) return fail('error', p.code);
        var links = typeof deps.links === 'function' ? deps.links() : deps.links;
        return { ok: true, resolved: r, view: view(resp, r, links, deps.safeLink) };
      });
    }).then(null, function () { return fail('error', p.code); });
  }

  function fmtInt(n) {
    n = Number(n) || 0;
    return n.toLocaleString('en-US');
  }
  function fmtDec(v) {
    return Number(v).toFixed(1);
  }
  function ofText(a, b) { return fmtInt(a) + ' of ' + fmtInt(b); }

  /** The card's view-model from one dagi-area answer. links: dagi.gapLinks
   *  ({observerGuideUrl, hardwareUrl}); a link is shown only when safeLink
   *  passes it (no safeLink: no links). */
  function view(resp, resolved, links, safeLink) {
    var row = (resp && resp.row) || {};
    var l = links || {};
    var pop = row.population;
    var gaps = (Array.isArray(row.gaps) ? row.gaps : []).filter(function (g) { return GAPS[g]; }).map(function (g) {
      var G = GAPS[g];
      var href = G.link && typeof safeLink === 'function' ? safeLink(l[G.link[0]]) : '';
      // external: a link off the site opens in a new tab.
      return { key: g, text: G.text, link: href ? { text: G.link[1], href: href, external: /^https?:/i.test(href) } : null };
    });
    var near = row.nearestRepeaterKm;
    return {
      code: resolved.code,
      title: resolved.label,
      population: pop != null && isFinite(Number(pop)) ? 'Population ' + fmtInt(pop) : '',
      window: 'Last 24 h' + (resp && resp.partialWindow ? ' (partial: ' + fmtDec(resp.coveredHours || 0) + ' h of data)' : ''),
      stats: [
        { key: 'repeaters', label: 'Repeaters active', value: ofText(row.activeRepeaters, row.repeaters) },
        { key: 'companions', label: 'Companions', value: fmtInt(row.companions) },
        { key: 'rooms', label: 'Rooms', value: fmtInt(row.rooms) },
        { key: 'observers', label: 'Observers heard', value: ofText(row.observers, row.observersListed) },
        { key: 'heard', label: 'Heard, 24 h', value: fmtInt(row.heard) },
        { key: 'relayed', label: 'Relayed, 24 h', value: fmtInt(row.relayed) },
      ],
      repeaters: (Array.isArray(resp && resp.busiestRepeaters) ? resp.busiestRepeaters : []).slice(0, 5).map(function (b) {
        var pk = String((b && b.publicKey) || '');
        return { name: String((b && b.name) || pk), href: '#/nodes/' + encodeURIComponent(pk), relayed: fmtInt(b && b.relayed) + ' relayed' };
      }),
      nearest: near != null && isFinite(Number(near)) ? 'Nearest repeater: ' + fmtDec(near) + ' km outside the area' : '',
      gaps: gaps,
      unpositioned: Math.max(0, Number(resp && resp.totals && resp.totals.unpositioned) || 0),
      credit: resp && typeof resp.credit === 'string' ? resp.credit : '',
      // The population table's source, for its credit (shown with any
      // population, as on the Areas tab); null without a population.
      populationSource: pop != null && resp && resp.population && typeof resp.population === 'object' ? resp.population : null,
    };
  }

  /** The onward links for a checked code (a group key). */
  function links(code) {
    var c = encodeURIComponent(code);
    return LINKS.map(function (k) { return { key: k.key, label: k.label, href: k.route + PARAM + '=' + c }; });
  }

  /** The DAGI selection AreaShare.copyURL takes. */
  function shareSel(code) { return { param: PARAM, code: String(code) }; }

  function urlState() { return root.URLState || (root.window && root.window.URLState); }

  /** The raw, trimmed postnr of a #/home hash ('' for none). */
  function hashCode(hash) {
    var v = urlState().parseHash(hash).params[PARAM];
    return v == null ? '' : String(v).trim();
  }

  /** hash with postnr set to code ('' or null removes it). */
  function hashWith(hash, code) {
    var u = {};
    u[PARAM] = code == null ? '' : String(code);
    return urlState().updateHashParams(u, hash);
  }

  root.HomeArea = {
    TEXT: TEXT,
    parse: parse,
    message: message,
    lookingUp: lookingUp,
    showing: showing,
    resolve: resolve,
    preview: preview,
    requestPath: requestPath,
    lookup: lookup,
    view: view,
    links: links,
    shareSel: shareSel,
    hashCode: hashCode,
    hashWith: hashWith,
  };
})(typeof window !== 'undefined' ? window : this);
