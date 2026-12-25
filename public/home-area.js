/* === CoreScope — home-area.js (Home "Find your area", #1039 M1) ===
 *
 * The pure half of Home's area lookup: input validation, the one
 * lookup, the card's view-model built from one GET
 * /api/analytics/dagi-area answer, the onward links and the
 * #/home?postnr= / #/home?findKommune= hash. No DOM: home.js renders the
 * view-model with createElement and textContent, so names and codes reach
 * no HTML sink.
 *
 * #1326 M2: the field also takes a kommune or town name. A name is matched
 * on the client (DagiFilter.findByName: the kommune and postnummer layers
 * of /api/config/dagi, the DAGI filter's own spelling rules), so nothing
 * is requested until one area is resolved: a kommune whose whole name is
 * the query, or a single hit. Two or more hits are a pick list (choices),
 * none is a message; neither sends anything. Home's kommune lookup has
 * its own hash param, findKommune: ?kommune= is the site-wide DAGI filter.
 *
 * A code is sent only after it has been checked against /api/config/dagi
 * (DagiFilter.entryFor): short, non-digit and unknown codes never reach the
 * server. A street-postcode member (1200) is its group (1050) on the wire
 * and in every link; the card's title names the member the user typed.
 * #1326 M5: with channel suggestions on, deps.channels is the area's one
 * /api/known-channels?area= request, made alongside the area request; its
 * groups become the card's channel list (view.channels). Without it, or
 * when the list is not in CHANNELS_GRACE_MS after the area answer, the
 * card is as before.
 *
 * Nothing is stored: the lookup lives in the URL only, and it never
 * changes the site-wide DAGI filter (only an onward link does, as every
 * area link does).
 */
'use strict';

(function (root) {
  var PARAM = 'postnr';
  // #1326 M2: Home's own param for a kommune lookup (not a DAGI param, so
  // DagiFilter neither reads nor strips it); the API, the onward links and
  // the share link use the DAGI param kommune=.
  var KOMMUNE_PARAM = 'findKommune';
  var KOMMUNE = 'kommune';
  var CODE = /^[0-9]{4}$/;
  var DIGITS = /^[0-9]{1,3}$/;
  var ALL_DIGITS = /^[0-9]+$/;
  // A name has a letter (Latin, with accents and æ/ø/å).
  var LETTER = /[A-Za-z\u00C0-\u024F]/;
  var NAME_LAYERS = ['kommune', 'postnummer'];
  var MAX_LENGTH = 40;   // the field's maxLength: the longest name is 22
  var CHOICES_CAP = 8;   // rows in the pick list; the rest is "N more"

  // #1326 owner decision 2: English sentences, with the Danish terms
  // "postnummer" (plural "postnumre") and "kommune" used as names (lower
  // case inside a sentence), as the DAGI filter control does with its layer
  // names. Every text the block shows is here; home.js has none of its own.
  var TEXT = {
    heading: 'Find your area',
    label: 'Postnummer or kommune',
    placeholder: 'e.g. 8000 or Roskilde',
    find: 'Find',
    kommune: 'kommune',
    postnummer: 'postnummer',
    // #1326 M5: the card's channel list.
    channels: 'Channels here',
    national: 'Whole country:',
    // #1782: the busiest list ranks by packets another repeater passed on,
    // as on Areas (DAGI), the digest and the kiosk.
    busiestTitle: 'Busiest repeaters (packets passed on, 24 h)',
    busiestNote: 'Only packets that another repeater carried on count, so an end station next to an observer does not come first. Only routes that reached an observer are seen.',
    busiestPending: 'Still counting: this list fills after the first traffic count, within 15 minutes of a server start.',
  };

  var MESSAGES = {
    empty: 'Enter a postnummer (4 digits) or a kommune name',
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
   *  (exactly 4 ASCII digits), 'name' (#1326 M2: anything with a letter,
   *  at most MAX_LENGTH characters; code is the text as typed, trimmed) or
   *  'invalid' (anything else). Trimmed. */
  function parse(raw) {
    var code = String(raw == null ? '' : raw).trim();
    if (!code) return { state: 'empty', code: '' };
    if (CODE.test(code)) return { state: 'ok', code: code };
    if (DIGITS.test(code)) return { state: 'short', code: code };
    if (!ALL_DIGITS.test(code) && LETTER.test(code)) return { state: 'name', code: code.slice(0, MAX_LENGTH) };
    return { state: 'invalid', code: code };
  }

  /** What a state says to the user. */
  function message(p) {
    if (p && p.state === 'unknown') return 'There is no ' + (p.param === KOMMUNE ? 'kommune ' : 'postnummer ') + p.code;
    if (p && p.state === 'none') return 'No kommune or postnummer named \u201c' + p.code + '\u201d';
    if (p && p.state === 'choices') return p.total + ' matches for \u201c' + p.code + '\u201d: pick one';
    return MESSAGES[p && p.state] || MESSAGES.empty;
  }

  /** The pick list's last row when it is cut at CHOICES_CAP. */
  function moreText(n) { return n + ' more: type more letters'; }

  /** The heading of a kommune card's same-named postnumre. */
  function relatedText(name) { return 'Postnumre named ' + name + ':'; }

  /** The hint while a checked area is being looked up: a code (postnummer)
   *  or a resolved area {param, label}. */
  function lookingUp(a) {
    if (a && typeof a === 'object') {
      return 'Looking up ' + (a.param === KOMMUNE ? (a.label || 'kommune ' + a.code) : 'postnummer ' + a.code) + '\u2026';
    }
    return 'Looking up postnummer ' + a + '\u2026';
  }

  /** The hint (a polite live region) once the card shows. */
  function showing(title) { return 'Showing ' + title; }

  function fail(state, code, param) {
    var p = { ok: false, state: state, code: code };
    if (param) p.param = param;
    p.message = message(p);
    return p;
  }

  /** The resolved area of a config entry (DagiFilter's entryFor shape).
   *  typed is the code the user gave (a street-postcode member), else the
   *  entry's code. A kommune's title says it is one: "Roskilde (kommune)". */
  function fromEntry(e, typed) {
    if (e.param === KOMMUNE) {
      var label = e.label !== e.name ? e.label : e.name + ' (' + TEXT.kommune + ')';
      return { ok: true, state: 'ok', param: KOMMUNE, typed: e.code, code: e.code, name: e.name, label: label, related: [] };
    }
    var t = typed || e.code;
    return { ok: true, state: 'ok', param: PARAM, typed: t, code: e.code, name: e.name,
      label: e.label + (e.code !== t ? ' (includes ' + t + ')' : ''), related: [] };
  }

  /** One pick-list row (or related link) for a hit. */
  function choice(h) {
    return { param: h.param === KOMMUNE ? KOMMUNE : PARAM, code: h.code, label: h.label,
      kind: h.param === KOMMUNE ? TEXT.kommune : TEXT.postnummer };
  }

  /** #1326 M2: a name checked against the config (findByName is
   *  DagiFilter.findByName). ok: a kommune whose whole name is the query
   *  (owner decision 3; its same-named postnumre in related), else the one
   *  hit. Two or more hits: {state: 'choices', choices (whole names first,
   *  "Ry" before Rynkeby, then kommuner first, at most CHOICES_CAP), more,
   *  total}; none: {state: 'none'}. Nothing is requested here. */
  function resolveName(raw, findByName) {
    var q = String(raw == null ? '' : raw).trim().slice(0, MAX_LENGTH);
    var hits = typeof findByName === 'function' ? (findByName(q, NAME_LAYERS) || []) : [];
    if (!hits.length) return fail('none', q);
    var whole = hits.filter(function (h) { return h.param === KOMMUNE && h.whole; });
    if (whole.length === 1) {
      var k = whole[0];
      var r = fromEntry(k);
      r.related = hits.filter(function (h) {
        return h.param !== KOMMUNE && (h.whole || h.name.indexOf(k.name + ' ') === 0);
      }).map(choice);
      return r;
    }
    if (hits.length === 1) return fromEntry(hits[0]);
    hits = hits.filter(function (h) { return h.whole; }).concat(hits.filter(function (h) { return !h.whole; }));
    var p = { ok: false, state: 'choices', code: q, total: hits.length,
      choices: hits.slice(0, CHOICES_CAP).map(choice), more: Math.max(0, hits.length - CHOICES_CAP) };
    p.message = message(p);
    return p;
  }

  /** A {param: 'postnr' | 'kommune', code} (a pick, a related link or a
   *  hash) checked against the config. */
  function resolveSel(sel, entryFor) {
    var param = sel && sel.param === KOMMUNE ? KOMMUNE : PARAM;
    var code = String((sel && sel.code) || '').trim();
    if (param === PARAM) return resolve(code, entryFor);
    var e = /^[0-9]{3,4}$/.test(code) && typeof entryFor === 'function' ? entryFor({ param: KOMMUNE, code: code }) : null;
    // The message shows the code from the address: no longer than the field.
    return e ? fromEntry(e) : fail('unknown', code.slice(0, MAX_LENGTH), KOMMUNE);
  }

  /** The input checked against the config (entryFor is
   *  DagiFilter.entryFor). ok: {typed, code (the group key for a street
   *  postcode), name, label}; else {state, code, message}. */
  function resolve(raw, entryFor) {
    var p = parse(raw);
    // A postnummer has digits only: here a name is just not a code.
    if (p.state !== 'ok') return fail(p.state === 'name' ? 'invalid' : p.state, p.code);
    var e = typeof entryFor === 'function' ? entryFor({ param: PARAM, code: p.code }) : null;
    if (!e) return fail('unknown', p.code);
    return fromEntry(e, p.code);
  }

  /** The line shown while typing: the label of a checked 4-digit code, or
   *  for a name (#1326 M2, findByName given) the one area it opens or the
   *  number of matches; '' otherwise (and before the config has loaded).
   *  One findByName pass per keystroke, no request. */
  function preview(raw, entryFor, findByName) {
    var p = parse(raw);
    if (p.state === 'name') {
      if (typeof findByName !== 'function') return '';
      var n = resolveName(p.code, findByName);
      if (n.ok) return n.label;
      return n.state === 'choices' ? n.total + ' matches' : '';
    }
    var r = resolve(raw, entryFor);
    return r.ok ? r.label : '';
  }

  /** The area request's path for api() (a checked code only; param is
   *  'kommune' for a kommune, else postnr). */
  function requestPath(code, param) {
    return '/analytics/dagi-area?' + (param === KOMMUNE ? KOMMUNE : PARAM) + '=' + encodeURIComponent(code);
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
    if (p.state !== 'ok' && p.state !== 'name') return Promise.resolve(fail(p.state, p.code));
    return run(p.code, deps, function () {
      return p.state === 'name' ? resolveName(p.code, deps.findByName) : resolve(p.code, deps.entryFor);
    });
  }

  /** #1326 M2: lookup() for a {param, code} (a pick from the list, a
   *  related postnummer link, a #/home?findKommune= link): the same checks
   *  and the same one request. */
  function lookupSel(sel, deps) {
    var code = String((sel && sel.code) || '');
    return run(code, deps, function () { return resolveSel(sel, deps.entryFor); });
  }

  function run(code, deps, check) {
    return Promise.resolve(deps.ready()).then(function (loaded) {
      if (loaded === false) return fail('error', code);
      var r = check();
      if (!r.ok) return r;
      var area = Promise.resolve(deps.fetchArea(r.code, r.param));
      var channels = areaChannels(deps, r);
      return area.then(function (resp) {
        if (!resp || !resp.row || String(resp.row.code) !== r.code) return fail('error', code);
        return withinGrace(channels).then(function (groups) {
          var links = typeof deps.links === 'function' ? deps.links() : deps.links;
          return { ok: true, resolved: r, view: view(resp, r, links, deps.safeLink, groups) };
        });
      });
    }).then(null, function () { return fail('error', code); });
  }

  /** #1326 M5: the Channels page's ?area= value of a resolved area (a
   *  postnummer as its group key, as on the area request). */
  function channelArea(code, param) {
    return (param === KOMMUNE ? KOMMUNE : PARAM) + ':' + code;
  }

  /** The area's channel groups ({rows, national}) from deps.channels, the
   *  one ?area= request, made alongside the area request; null without
   *  deps.channels (suggestions off) or when it gives nothing or fails, so
   *  the card shows without channels. */
  function areaChannels(deps, r) {
    if (typeof deps.channels !== 'function') return null;
    return Promise.resolve().then(function () { return deps.channels(channelArea(r.code, r.param)); })
      .then(function (g) { return g && typeof g === 'object' ? g : null; }, function () { return null; });
  }

  /** #1326 M5 review F2: how long the card waits for its channel list
   *  once the area answer is in. A slower list is left out of this card
   *  (never drawn later); the card is as without suggestions. Rule 8: a
   *  constant for now. */
  var CHANNELS_GRACE_MS = 1000;

  /** The groups of p (areaChannels, which never rejects), or null when p is
   *  null or has not settled within CHANNELS_GRACE_MS. */
  function withinGrace(p) {
    if (!p) return Promise.resolve(null);
    var timer;
    var late = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve(null); }, CHANNELS_GRACE_MS);
    });
    return Promise.race([p, late]).then(function (g) { clearTimeout(timer); return g; });
  }

  /** The card's channel list from the groups, or null. */
  function channelsView(groups, resolved) {
    if (!groups) return null;
    var rows = Array.isArray(groups.rows) ? groups.rows : [];
    var name = resolved.name || resolved.label;
    return {
      title: TEXT.channels,
      rows: rows,
      national: Array.isArray(groups.national) ? groups.national : [],
      empty: rows.length ? '' : 'No local channel listed for ' + name + ' yet.',
      nationalLabel: TEXT.national,
      allText: 'All channels for ' + name + ' \u2192',
      allHref: '#/channels?suggest=' + encodeURIComponent(channelArea(resolved.code, resolved.param)),
    };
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
   *  passes it (no safeLink: no links). groups (#1326 M5): the area's
   *  channels, {rows, national}, or null for no channel list. */
  function view(resp, resolved, links, safeLink, groups) {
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
      param: resolved.param === KOMMUNE ? KOMMUNE : PARAM,
      title: resolved.label,
      // #1326 M2: a kommune card's same-named postnumre, as Home links.
      related: (resolved.related || []).map(function (c) {
        return { code: c.code, label: c.label, href: '#/home?' + PARAM + '=' + encodeURIComponent(c.code) };
      }),
      relatedTitle: resolved.related && resolved.related.length ? relatedText(resolved.name) : '',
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
        return { name: String((b && b.name) || pk), href: '#/nodes/' + encodeURIComponent(pk), count: fmtInt(b && b.passedOn) + ' passed on' };
      }),
      repeatersPending: resp && resp.busiestPending === true ? TEXT.busiestPending : '',
      nearest: near != null && isFinite(Number(near)) ? 'Nearest repeater: ' + fmtDec(near) + ' km outside the area' : '',
      gaps: gaps,
      unpositioned: Math.max(0, Number(resp && resp.totals && resp.totals.unpositioned) || 0),
      credit: resp && typeof resp.credit === 'string' ? resp.credit : '',
      // The population table's source, for its credit (shown with any
      // population, as on the Areas tab); null without a population.
      populationSource: pop != null && resp && resp.population && typeof resp.population === 'object' ? resp.population : null,
      channels: channelsView(groups, resolved),
    };
  }

  /** The onward links for a checked code (a group key); param 'kommune'
   *  for a kommune (the DAGI param every area link uses), else postnr. */
  function links(code, param) {
    var c = encodeURIComponent(code);
    var k = param === KOMMUNE ? KOMMUNE : PARAM;
    return LINKS.map(function (l) { return { key: l.key, label: l.label, href: l.route + k + '=' + c }; });
  }

  /** The DAGI selection AreaShare.copyURL takes. */
  function shareSel(code, param) { return { param: param === KOMMUNE ? KOMMUNE : PARAM, code: String(code) }; }

  function urlState() { return root.URLState || (root.window && root.window.URLState); }

  function trimmed(v) { return v == null ? '' : String(v).trim(); }

  /** The raw, trimmed postnr of a #/home hash ('' for none). */
  function hashCode(hash) {
    return trimmed(urlState().parseHash(hash).params[PARAM]);
  }

  /** #1326 M2: the lookup a #/home hash names, {param: 'postnr' |
   *  'kommune', code}, or null. postnr wins over findKommune. */
  function hashSel(hash) {
    var params = urlState().parseHash(hash).params;
    var pc = trimmed(params[PARAM]);
    if (pc) return { param: PARAM, code: pc };
    var kc = trimmed(params[KOMMUNE_PARAM]);
    return kc ? { param: KOMMUNE, code: kc } : null;
  }

  /** hash with the lookup set: sel is a postnummer code, a {param, code}
   *  (kommune is written as findKommune) or ''/null to remove it. One of
   *  the two params at a time: the other is removed. */
  function hashWith(hash, sel) {
    var u = {};
    u[PARAM] = '';
    u[KOMMUNE_PARAM] = '';
    if (sel && typeof sel === 'object') u[sel.param === KOMMUNE ? KOMMUNE_PARAM : PARAM] = String(sel.code || '');
    else if (sel != null) u[PARAM] = String(sel);
    return urlState().updateHashParams(u, hash);
  }

  root.HomeArea = {
    TEXT: TEXT,
    MAX_LENGTH: MAX_LENGTH,
    CHOICES_CAP: CHOICES_CAP,
    parse: parse,
    message: message,
    moreText: moreText,
    lookingUp: lookingUp,
    showing: showing,
    resolve: resolve,
    resolveName: resolveName,
    resolveSel: resolveSel,
    preview: preview,
    requestPath: requestPath,
    lookup: lookup,
    lookupSel: lookupSel,
    view: view,
    channelArea: channelArea,
    CHANNELS_GRACE_MS: CHANNELS_GRACE_MS,
    links: links,
    shareSel: shareSel,
    hashCode: hashCode,
    hashSel: hashSel,
    hashWith: hashWith,
  };
})(typeof window !== 'undefined' ? window : this);
