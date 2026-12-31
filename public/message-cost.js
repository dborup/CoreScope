/* === CoreScope — message-cost.js (Tools › What does a message cost?, #1977) ===
 * What one message costs in airtime, by what you send and, for a channel
 * message, by scope: no scope, the widest scope, a region and a local scope
 * side by side. Every figure is the server's: the `costs` field of the
 * groups in GET /api/analytics/relay-airtime-share (cmd/server/
 * airtime_costs.go), the cached answer the Airtime tab reads, over All
 * data. Nothing is computed here but which scopes to show, words and dots.
 *
 * Which scopes: nothing in this file knows a country. The widest is the
 * listed scope whose messages typically pass the most repeaters; the region
 * and the local scope come from the scopes named under it (its name, a
 * hyphen, more), else from every other listed scope: the local one passes
 * the fewest repeaters, the region is the one nearest the geometric middle
 * of the two that lies clearly between them (regionOf), else none. The
 * server leaves out scopes with fewer than costs.minMessages messages and
 * channel messages in #wardriving.
 *
 * Deep link: #/tools/message-cost?send=advert|fetch&scope=<name>. send
 * picks what you send (a channel message by default), scope the scope in
 * the last card, the local one by default. Values are only compared with
 * ===; one that does not apply leaves the URL.
 *
 * Dots: one per repeater a message typically passes, up to MAX_DOTS, drawn
 * as one SVG per card (a pattern and two rectangles), with a label for
 * screen readers. The DOM is built with createElement + textContent; no
 * server value goes into markup. Colours are CSS variables (style.css
 * .mc-*).
 */
(function (root) {
  'use strict';

  var PATH = '/analytics/relay-airtime-share';
  var TTL = 60000;
  var SENDS = ['channel', 'advert', 'fetch'];
  var SEND_LABEL = { channel: 'Channel message', advert: 'Advert', fetch: 'Fetch data' };
  var MAX_DOTS = 200;
  var PER_ROW = 25; // dots per row in the SVG's own units
  var PITCH = 12; // units between dots
  var ESTIMATE_REPEATERS = 4; // a packet along a known route, as the Airtime tab estimates
  var SVG = 'http://www.w3.org/2000/svg';

  function num(v) { var n = Number(v); return v != null && v !== '' && isFinite(n) && n >= 0 ? n : 0; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function count(n) { return num(n).toLocaleString('en-US'); }
  function words(n) { return root.AnalyticsAirtimeGroups.words(n); }
  function seconds(s) { return root.AnalyticsAirtime.secondsText(s); }
  function median(q) { return q ? num(q.median) : 0; }

  // ---- the view in the URL ----
  function hashParams(hash) {
    var hs = String(hash || '');
    var q = hs.indexOf('?') >= 0 ? hs.slice(hs.indexOf('?') + 1) : '';
    var out = {};
    if (q && typeof URLSearchParams !== 'undefined') new URLSearchParams(q).forEach(function (v, k) { out[k] = v; });
    return out;
  }
  function parseView(params) {
    params = params || {};
    return { send: SENDS.indexOf(params.send) > 0 ? params.send : 'channel', scope: typeof params.scope === 'string' ? params.scope : '' };
  }
  // The hash for a view; defaults are left out. scope applies to a channel
  // message only.
  function viewHash(view) {
    var q = [];
    if (view.send !== 'channel') q.push('send=' + encodeURIComponent(view.send));
    if (view.send === 'channel' && view.scope) q.push('scope=' + encodeURIComponent(view.scope));
    return '#/tools/message-cost' + (q.length ? '?' + q.join('&') : '');
  }

  // ---- the model ----
  // The answer's caps: a median at or above them is its top bucket's, which
  // holds everything from there up, so it is said with "or more" (PR#1991
  // review F5). An older answer has none.
  function capsOf(costs) {
    return { repeaters: num(costs && costs.repeatersCap) || Infinity, airtimeNs: num(costs && costs.airtimeCapNs) || Infinity };
  }
  function airtimeCapped(cost, caps) { return median(cost.airtimeNs) >= caps.airtimeNs; }

  function cardOf(key, title, role, cost, cls, caps, noun) {
    var reps = median(cost.repeaters);
    caps = caps || capsOf(null);
    var capped = airtimeCapped(cost, caps);
    return {
      key: key, title: title, role: role, cls: cls,
      messages: num(cost.messages),
      // What the count counts: a fetch is a request or its answer (N6).
      noun: noun || 'messages',
      seconds: median(cost.airtimeNs) / 1e9,
      secondsText: median(cost.airtimeNs) === 0 ? '0 s' : seconds(median(cost.airtimeNs) / 1e9) + (capped ? ' or more' : ''),
      repeaters: reps,
      repeatersCapped: reps >= caps.repeaters,
      // The upper quartile can sit in the top bucket under a lower median.
      highCapped: cost.repeaters ? num(cost.repeaters.high) >= caps.repeaters : false,
      low: cost.repeaters ? num(cost.repeaters.low) : 0,
      high: cost.repeaters ? num(cost.repeaters.high) : 0,
      dots: Math.min(reps, MAX_DOTS),
      more: Math.max(0, reps - MAX_DOTS),
      estimate: false,
    };
  }

  function scopeTitle(s) { return s.kind === 'none' ? 'No scope' : s.kind === 'other' ? 'Other scopes' : s.name; }

  // The region: of the scopes left (the widest and the local one taken
  // out), the one whose typical number of repeaters lies nearest the
  // geometric middle of the widest's and the local one's, in ratios (ties:
  // more messages, then the name). It must lie clearly between them: at
  // least REGION_APART times the local one's and at most the widest's
  // divided by REGION_APART; else there is no region card. A local scope
  // that typically passes no repeater counts as one.
  var REGION_APART = 1.5;
  function regionOf(cands, wide, local) {
    var hi = median(wide.repeaters), lo = Math.max(1, median(local.repeaters));
    var mid = Math.sqrt(hi * lo);
    var off = function (s) { return Math.abs(Math.log(median(s.repeaters) / mid)); };
    var fits = cands.filter(function (s) { var r = median(s.repeaters); return r >= lo * REGION_APART && r * REGION_APART <= hi; });
    fits.sort(function (a, b) {
      var d = off(a) - off(b);
      return (Math.abs(d) > 1e-9 ? d : 0) || b.messages - a.messages || (a.name < b.name ? -1 : 1);
    });
    return fits[0] || null;
  }

  // The widest, a region and the local scope among the listed ones.
  function pickScopes(named) {
    if (!named.length) return {};
    var wide = named.slice().sort(function (a, b) { return median(b.repeaters) - median(a.repeaters) || b.messages - a.messages || (a.name < b.name ? -1 : 1); })[0];
    var rest = named.filter(function (s) { return s !== wide; });
    var under = rest.filter(function (s) { return s.name.indexOf(wide.name + '-') === 0; });
    var pool = under.length ? under : rest;
    if (!pool.length) return { wide: wide };
    var local = pool.slice().sort(function (a, b) { return median(a.repeaters) - median(b.repeaters) || b.messages - a.messages || (a.name < b.name ? -1 : 1); })[0];
    var region = regionOf(pool.filter(function (s) { return s !== local; }), wide, local);
    return { wide: wide, region: region, local: local };
  }

  // "about ten", "about 25": how many times one costs the other, rounded
  // to a whole number up to 10, to 5 up to 100, then to 10.
  function timesText(r) {
    var n = r < 10.5 ? Math.round(r) : r < 100 ? Math.round(r / 5) * 5 : Math.round(r / 10) * 10;
    return 'about ' + (n <= 10 ? words(n) : count(n));
  }

  // "3.8–4.1 s": a range with one unit.
  function rangeText(a, b) {
    var x = seconds(a), y = seconds(b);
    if (x === y) return y;
    return x.replace(/ s$/, '') + '–' + y;
  }

  // The same range for a picture: from 100 s on in minutes, as the Airtime
  // tab says its large figures (AnalyticsAirtimeGroups.minutesText), one
  // unit for both ends, chosen by the upper one.
  var MINUTES_FROM = 100;
  function longRangeText(a, b) {
    if (b < MINUTES_FROM) return rangeText(a, b);
    var x = root.AnalyticsAirtimeGroups.minutesText(a * 1e9).replace(/ min$/, ''), y = root.AnalyticsAirtimeGroups.minutesText(b * 1e9).replace(/ min$/, '');
    return (x === y ? y : x + '–' + y) + ' min';
  }

  // The summary in parts (text, and scope names kept whole): how one
  // message to the widest scope compares with one to the last card's, the
  // dearer named first whichever it is (PR#1991 review F2). A median of no
  // repeater is said as such, never a ratio against it (F1); a median in
  // the top bucket is a lower bound (F5).
  var SAME = 1.5;
  function summaryOf(wide, last, caps) {
    var name = function (s) { return { name: scopeTitle(s) }; };
    var zero = [last, wide].filter(function (s) { return median(s.repeaters) === 0 || median(s.airtimeNs) === 0; })[0];
    if (zero) {
      var other = zero === last ? wide : last;
      return [{ text: 'Our observers saw no repeater pass on a typical message to ' }, name(zero), { text: ', so it is not compared with ' }, name(other), { text: '.' }];
    }
    var a = median(wide.airtimeNs), b = median(last.airtimeNs);
    var capA = airtimeCapped(wide, caps), capB = airtimeCapped(last, caps);
    if (capA && capB) {
      return [{ text: 'Messages to ' }, name(wide), { text: ' and to ' }, name(last), { text: ' both typically cost ' + seconds(caps.airtimeNs / 1e9) + ' or more, so these figures cannot tell them apart.' }];
    }
    var r = a / b;
    // One side at the cap is the dearer one (a median at the cap is the
    // largest the answer holds), and its figure is a lower bound: under
    // 1.5 times it is "at least as much as", never "about as much" (N2).
    if (r < SAME && r > 1 / SAME) {
      if (capA || capB) {
        var top = capA ? wide : last, low = capA ? last : wide;
        return [{ text: 'One message to ' }, name(top), { text: ' costs at least as much airtime as one to ' }, name(low), { text: '.' }];
      }
      return [{ text: 'One message to ' }, name(wide), { text: ' costs about as much airtime as one to ' }, name(last), { text: '.' }];
    }
    var dear = r >= SAME ? wide : last, cheap = dear === wide ? last : wide;
    if (dear !== wide) r = 1 / r;
    // From 1.5 up to two times: "about two" would sit right beside "about
    // as much" at 1.49, and a lower bound of 1 is no bound (N4). An estimate
    // is rounded to the nearer of the two, a lower bound down.
    var oneHalf = r < 2;
    if (dear === wide ? capA : capB) {
      return [{ text: 'One message to ' }, name(dear), { text: oneHalf ? ' costs at least one and a half times the airtime of one to ' : ' costs at least as much airtime as ' + count(Math.floor(r)) + ' to ' }, name(cheap), { text: '.' }];
    }
    if (r < 1.75) return [{ text: 'One message to ' }, name(dear), { text: ' costs about one and a half times the airtime of one to ' }, name(cheap), { text: '.' }];
    return [{ text: 'One message to ' }, name(dear), { text: ' costs as much airtime as ' + timesText(r) + ' to ' }, name(cheap), { text: '.' }];
  }

  function channelModel(costs, view) {
    var scopes = list(costs.scopes).filter(Boolean);
    var named = scopes.filter(function (s) { return s.kind === 'named' && typeof s.name === 'string'; });
    var none = scopes.filter(function (s) { return s.kind === 'none'; })[0] || null;
    var other = scopes.filter(function (s) { return s.kind === 'other'; })[0] || null;
    var caps = capsOf(costs);
    var p = pickScopes(named);
    // The widest is never the one compared with it (PR#1991 review F7).
    var comparable = named.filter(function (s) { return s !== p.wide; });
    var picked = null;
    if (view.scope) {
      picked = comparable.filter(function (s) { return s.name === view.scope; })[0] || null;
      if (!picked && view.scope === 'other') picked = other;
    }
    // Without a listed scope to compare, Other scopes is the last card
    // (PR#1991 review F4).
    var last = picked || p.local || (named.length ? null : other);
    var cards = [];
    if (p.wide) cards.push(cardOf(p.wide.name, p.wide.name, 'the widest scope here', p.wide, 'mc-wide', caps));
    if (none) cards.push(cardOf('none', 'No scope', 'as far as repeaters allow', none, 'mc-none', caps));
    if (p.region && p.region !== last) cards.push(cardOf(p.region.name, p.region.name, 'a region', p.region, 'mc-region', caps));
    if (last && last !== p.wide) {
      var role = last === p.local ? 'a local area' : last.kind === 'other' ? 'scopes this server does not list' : 'the scope you picked';
      cards.push(cardOf(last.kind === 'other' ? 'other' : last.name, scopeTitle(last), role, last, 'mc-local', caps));
    }
    var summary = p.wide && last && last !== p.wide ? summaryOf(p.wide, last, caps) : [];
    var missing = '';
    if (!named.length && other) {
      missing = 'No scope this server lists had ' + count(costs.minMessages) + ' readable messages or more in the period; ' + count(other.messages) +
        ' went to scopes it does not list, shown as Other scopes.';
    } else if (!named.length && !none) missing = 'Too few readable channel messages to tell: a scope is shown from ' + count(costs.minMessages) + ' messages in the period.';
    else if (!named.length) missing = 'No scope listed by this server had ' + count(costs.minMessages) + ' readable messages or more in the period, so there is nothing to compare with.';
    var choices = comparable.map(function (s) { return { value: s.name, label: s.name + ' (' + count(s.messages) + ' messages)' }; })
      .sort(function (a, b) { return a.value < b.value ? -1 : 1; });
    if (other) choices.push({ value: 'other', label: 'Scopes this server does not list (' + count(other.messages) + ' messages)' });
    return {
      cards: cards, summary: summary, missing: missing, choices: choices,
      chosen: last ? (last.kind === 'other' ? 'other' : last.name) : '',
      // The scopes a picture is priced for: the widest, no scope and the
      // local one under Compare with (#2060).
      pictureScopes: [p.wide, none, last && last !== p.wide ? last : null].filter(Boolean),
      advice: 'Use the smallest scope that reaches the people you write to.',
    };
  }

  function fetchDirect(costs) {
    var d = costs.fetchDirect;
    if (!d || !num(d.packets) || !num(d.toaNs)) return null;
    var s = num(d.toaNs) * ESTIMATE_REPEATERS / 1e9;
    return { seconds: s, secondsText: 'about ' + seconds(s) };
  }

  // Pure: the page from the answer and the view.
  function model(d, view) {
    var g = d && d.groups;
    if (!g) return { state: 'off' };
    var costs = g.costs;
    if (!costs || typeof costs !== 'object') return { state: 'old' };
    var out = { state: 'ok', send: view.send, cards: [], summary: [], advice: '', missing: '', choices: [], chosen: '' };
    var est = fetchDirect(costs);
    var c = channelModel(costs, view);
    if (view.send === 'channel') {
      Object.keys(c).forEach(function (k) { out[k] = c[k]; });
    } else if (view.send === 'advert') {
      if (costs.advert) out.cards.push(cardOf('advert', 'Advert that spreads', 'sent by flood, across the mesh', costs.advert, 'mc-wide', capsOf(costs)));
      out.cards.push({ key: 'zero', title: 'Advert to neighbours', role: 'zero-hop: no repeater passes it on', cls: 'mc-local', seconds: 0, secondsText: '0 s', repeaters: 0, dots: 0, more: 0, estimate: false, zero: true });
      out.advice = 'If you run a repeater, keep its flood advert interval long; the default is 47 hours.';
      if (!costs.advert) out.missing = 'Too few adverts that spread to tell: a figure is shown from ' + count(costs.minMessages) + ' in the period.';
    } else {
      if (costs.fetchFlood) out.cards.push(cardOf('flood', 'Sent to the whole mesh', 'every repeater that hears it passes it on', costs.fetchFlood, 'mc-wide', capsOf(costs), 'requests and answers'));
      if (est) out.cards.push({ key: 'direct', title: 'Along a known route', role: 'only the repeaters on its path', cls: 'mc-local', seconds: est.seconds, secondsText: est.secondsText, repeaters: ESTIMATE_REPEATERS, dots: ESTIMATE_REPEATERS, more: 0, estimate: true });
      out.advice = 'Let a program that fetches data use the known route, and ask less often.';
      if (!costs.fetchFlood) out.missing = 'Too few requests sent to the whole mesh to tell: a figure is shown from ' + count(costs.minMessages) + ' in the period.';
    }
    // The picture: for the scope a channel message would have.
    var oth = othersModel(costs, est, c.pictureScopes || []);
    out.others = oth.rows;
    out.picture = oth.picture;
    return out;
  }

  // The scope a channel message is compared with, or '' (no costs).
  function channelChosen(d, view) {
    var costs = d && d.groups && d.groups.costs;
    return costs && typeof costs === 'object' ? channelModel(costs, view).chosen : '';
  }

  // "Other things you send": the measured medians, the estimate for a
  // known route, and a picture sent as channel data, calculated for each
  // of the scopes given (#2060). One scale for every bar.
  function othersModel(costs, est, scopes) {
    var rows = [];
    var caps = capsOf(costs);
    var add = function (label, cost) { if (cost) rows.push({ label: label, seconds: median(cost.airtimeNs) / 1e9, text: seconds(median(cost.airtimeNs) / 1e9) + (airtimeCapped(cost, caps) ? ' or more' : '') }); };
    add('Advert that spreads', costs.advert);
    add('Private message, route not known', costs.private);
    add('Fetch data, sent to the whole mesh', costs.fetchFlood);
    if (est) rows.push({ label: 'Fetch data, known route', seconds: est.seconds, text: est.secondsText + ' (estimate)' });
    var pic = costs.channelData, picture = null;
    if (pic && num(pic.minNs)) {
      var prows = scopes.filter(function (s) { return median(s.repeaters) > 0; }).map(function (s) {
        var n = median(s.repeaters);
        var lo = num(pic.minNs) * n / 1e9, hi = num(pic.maxNs) * n / 1e9;
        var to = s.kind === 'none' ? 'without a scope' : 'to ' + scopeTitle(s);
        return {
          label: to + ', ' + count(n) + (n >= capsOf(costs).repeaters ? ' or more' : '') + (n === 1 ? ' repeater' : ' repeaters'),
          scope: scopeTitle(s), seconds: hi,
          text: 'about ' + longRangeText(lo, hi),
          repeaters: n,
        };
      });
      if (prows.length) {
        picture = {
          title: 'A picture (IM3 or IM4) as channel data',
          rows: prows,
          note: count(pic.minBytes) + '–' + count(pic.maxBytes) + ' bytes, about ' + rangeText(num(pic.minNs) / 1e9, num(pic.maxNs) / 1e9) +
            ' for each repeater, times the number of repeaters a message to that scope typically passes. Calculated, not measured.',
        };
      }
    }
    var top = rows.concat(picture ? picture.rows : []).reduce(function (m, r) { return Math.max(m, r.seconds); }, 0);
    rows.concat(picture ? picture.rows : []).forEach(function (r) { r.frac = top > 0 ? r.seconds / top : 0; });
    return { rows: rows, picture: picture };
  }

  // "Measured 23–29 December", from the days the answer holds, as the
  // Airtime tab's days chart shows them: without stray days apart from the
  // rest (AnalyticsAirtimeGroups.daysShown: the days the server marks apart).
  // The costs cover every packet the server holds, while the answer lists
  // only its newest days: with older days left out the period says so
  // (PR#1991 review F8).
  function periodText(d) {
    var days = root.AnalyticsAirtimeGroups.daysShown(d && d.groups && d.groups.days).days;
    var older = num(d && d.groups && d.groups.daysLeftOut);
    if (!days.length) return 'Measured over the packets the server holds now.';
    var fmt = function (date, opts) {
      var t = new Date(String(date) + 'T00:00:00Z');
      return isNaN(t.getTime()) ? String(date) : t.toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC' }, opts));
    };
    var a = days[0].date, b = days[days.length - 1].date;
    var sameMonth = String(a).slice(0, 7) === String(b).slice(0, 7);
    var span = a === b ? fmt(a, { day: 'numeric', month: 'long' }) : (sameMonth ? fmt(a, { day: 'numeric' }) : fmt(a, { day: 'numeric', month: 'long' })) + '–' + fmt(b, { day: 'numeric', month: 'long' });
    if (older > 0) return 'Measured over every packet the server holds: ' + span + ', and ' + count(older) + (older === 1 ? ' older day' : ' older days') + ' with packets.';
    if (a === b) return 'Measured on ' + span + '.';
    return 'Measured ' + span + '.';
  }

  // ---- DOM ----
  function el(tag, cls, text) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var dotsId = 0;
  // One picture: a pattern of dots, full rows and the rest of a row.
  function dots(card) {
    var svg = root.document.createElementNS(SVG, 'svg');
    var rows = Math.ceil(card.dots / PER_ROW);
    svg.setAttribute('viewBox', '0 0 ' + PER_ROW * PITCH + ' ' + Math.max(1, rows) * PITCH);
    svg.setAttribute('class', 'mc-dots' + (card.estimate ? ' mc-dots-estimate' : ''));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', card.estimate
      ? card.dots + ' dots, an estimate of ' + card.dots + ' repeaters'
      : card.dots + ' dots, one for each repeater' + (card.more ? ', and ' + count(card.more) + ' more not drawn' : ''));
    var id = 'mc-dot-' + (++dotsId);
    var defs = root.document.createElementNS(SVG, 'defs');
    var pat = root.document.createElementNS(SVG, 'pattern');
    pat.setAttribute('id', id);
    pat.setAttribute('width', String(PITCH));
    pat.setAttribute('height', String(PITCH));
    pat.setAttribute('patternUnits', 'userSpaceOnUse');
    var c = root.document.createElementNS(SVG, 'circle');
    c.setAttribute('cx', String(PITCH / 2));
    c.setAttribute('cy', String(PITCH / 2));
    c.setAttribute('r', String(PITCH / 2 - 2));
    pat.appendChild(c);
    defs.appendChild(pat);
    svg.appendChild(defs);
    var full = Math.floor(card.dots / PER_ROW), rest = card.dots % PER_ROW;
    var rect = function (y, n, h) {
      var r = root.document.createElementNS(SVG, 'rect');
      r.setAttribute('x', '0');
      r.setAttribute('y', String(y));
      r.setAttribute('width', String(n * PITCH));
      r.setAttribute('height', String(h));
      r.setAttribute('fill', 'url(#' + id + ')');
      svg.appendChild(r);
    };
    if (full) rect(0, PER_ROW, full * PITCH);
    if (rest) rect(full * PITCH, rest, PITCH);
    return svg;
  }

  function drawCard(card) {
    var box = el('div', 'mc-card ' + card.cls);
    box.dataset.card = card.key;
    var head = el('div', 'mc-card-head');
    var name = el('div', 'mc-card-name');
    name.appendChild(el('bdi', 'mc-card-title', card.title));
    name.appendChild(el('span', 'mc-card-role', ' ' + card.role));
    head.appendChild(name);
    head.appendChild(el('span', 'mc-card-secs', card.secondsText));
    box.appendChild(head);
    if (card.dots > 0) box.appendChild(dots(card));
    var line;
    if (card.zero) line = 'only the nodes in range hear it';
    else if (card.estimate) line = 'an estimate: ' + words(card.repeaters) + ' repeaters; observers hear too few of these to measure';
    else if (card.repeaters === 0) line = 'our observers saw no repeater pass it on, from ' + count(card.messages) + ' ' + card.noun;
    else {
      line = 'typically ' + count(card.repeaters) + (card.repeatersCapped ? ' or more repeaters' : card.repeaters === 1 ? ' repeater' : ' repeaters');
      if (card.high > card.low) line += ' (middle half ' + count(card.low) + '–' + count(card.high) + (card.highCapped ? ' or more' : '') + ')';
      line += ', from ' + count(card.messages) + ' ' + card.noun;
    }
    box.appendChild(el('p', 'mc-card-line', line));
    return box;
  }

  function bar(frac) {
    var b = el('div', 'mc-bar');
    b.setAttribute('aria-hidden', 'true');
    var fill = el('span', 'mc-bar-fill');
    fill.style.width = Math.max(2, Math.round(frac * 100)) + '%';
    b.appendChild(fill);
    return b;
  }

  function drawOthers(body, rows, picture) {
    if (!rows.length && !picture) return;
    body.appendChild(el('h3', 'mc-h3', 'Other things you send'));
    var ul = el('ul', 'mc-others');
    var line = function (parent, label, text) {
      var top = el('div', 'mc-other-top');
      top.appendChild(el('bdi', 'mc-other-label', label));
      top.appendChild(el('strong', 'mc-other-secs', text));
      parent.appendChild(top);
    };
    rows.forEach(function (r) {
      var li = el('li', 'mc-other');
      line(li, r.label, r.text);
      li.appendChild(bar(r.frac));
      ul.appendChild(li);
    });
    if (picture) {
      var g = el('li', 'mc-other mc-picture');
      g.dataset.picture = 'true';
      var h = el('p', 'mc-picture-title', picture.title);
      h.id = 'mc-picture-title';
      g.appendChild(h);
      var sub = el('ul', 'mc-picture-rows');
      sub.setAttribute('aria-labelledby', 'mc-picture-title');
      picture.rows.forEach(function (r) {
        var li = el('li', 'mc-picture-row');
        li.dataset.scope = r.scope;
        line(li, r.label, r.text);
        li.appendChild(bar(r.frac));
        sub.appendChild(li);
      });
      g.appendChild(sub);
      g.appendChild(el('p', 'mc-other-note', picture.note));
      ul.appendChild(g);
    }
    body.appendChild(ul);
  }

  var view = null;

  function draw(st) {
    var v = st.view, body = st.body;
    var m = model(st.data, v);
    body.textContent = '';
    st.buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.send === v.send)); });
    if (m.state === 'off') { body.appendChild(el('p', 'mc-message', 'This server does not count airtime by group (analytics.airtimeGroups is switched off), so there is nothing to show.')); return; }
    if (m.state === 'old') { body.appendChild(el('p', 'mc-message', 'This server does not count what a message costs yet.')); return; }
    var cards = el('div', 'mc-cards');
    m.cards.forEach(function (c) { cards.appendChild(drawCard(c)); });
    body.appendChild(cards);
    if (v.send === 'channel' && m.choices.length > 1) {
      var pick = el('div', 'mc-pick');
      var lab = el('label', 'mc-pick-label', 'Compare with');
      lab.setAttribute('for', 'mc-scope');
      pick.appendChild(lab);
      var sel = el('select', 'mc-select');
      sel.id = 'mc-scope';
      m.choices.forEach(function (c) {
        var o = el('option', null, c.label);
        o.value = c.value;
        if (c.value === m.chosen) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () { setView({ scope: sel.value }); });
      pick.appendChild(sel);
      body.appendChild(pick);
    }
    if (m.missing) body.appendChild(el('p', 'mc-message mc-missing', m.missing));
    if (m.summary.length || m.advice) {
      var tip = el('div', 'mc-tip');
      if (m.summary.length) {
        var main = el('p', 'mc-tip-main');
        m.summary.forEach(function (part) { main.appendChild(part.name != null ? el('bdi', 'mc-name', part.name) : root.document.createTextNode(part.text)); });
        tip.appendChild(main);
      }
      if (m.advice) tip.appendChild(el('p', 'mc-tip-advice', m.advice));
      body.appendChild(tip);
    }
    drawOthers(body, m.others || [], m.picture);
    var foot = el('div', 'mc-foot');
    foot.appendChild(el('p', null, 'One dot is one repeater we saw pass it on; there may be more. Scopes far from our observers look smaller than they are. The seconds are added up over all the repeaters, so the mesh is not silent for that long in any one place. ' + periodText(st.data)));
    foot.appendChild(el('p', null, 'Typically is the median: half of the messages cost more, half less; the middle half lies between the two numbers in brackets. A scope is shown from ' + count(((st.data.groups || {}).costs || {}).minMessages || 50) + ' readable messages in the period. Channel messages in #wardriving are left out of the message counts, so a scope used mostly by wardriving can be missing from the list. Why one scope reaches more repeaters than another is not shown by these figures.'));
    var more = el('a', 'mc-more', 'The figures behind this: Analytics › Airtime');
    more.href = '#/analytics?tab=airtime';
    foot.appendChild(more);
    body.appendChild(foot);
  }

  function setHash(hs) {
    try { root.history.replaceState(root.history.state, '', hs); } catch (e) { /* Safari throttles replaceState */ }
  }

  function setView(patch) {
    if (!view) return;
    Object.keys(patch).forEach(function (k) { view.view[k] = patch[k]; });
    var hs = viewHash(view.view);
    if (root.location && root.location.hash !== hs) setHash(hs);
    draw(view);
  }

  // init draws the page into app. deps (tests): fetchJSON, hash.
  function init(app, deps) {
    deps = deps || {};
    var fetchJSON = deps.fetchJSON || root.api;
    var v = parseView(hashParams(deps.hash != null ? deps.hash : root.location && root.location.hash));
    var page = el('div', 'tools-landing mc-page');
    var head = el('div', 'tools-header');
    head.appendChild(el('h2', null, 'What does a message cost?'));
    head.appendChild(el('p', 'help-text', 'Every repeater that passes your message on uses airtime. Choose what you send, and see how far it goes.'));
    page.appendChild(head);
    var seg = el('div', 'mc-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'What you send');
    var buttons = SENDS.map(function (k) {
      var b = el('button', 'mc-seg-btn', SEND_LABEL[k]);
      b.type = 'button';
      b.dataset.send = k;
      b.setAttribute('aria-pressed', String(k === v.send));
      b.addEventListener('click', function () { setView({ send: k }); });
      seg.appendChild(b);
      return b;
    });
    page.appendChild(seg);
    var body = el('div', 'mc-body');
    body.appendChild(el('p', 'mc-message', 'Loading…'));
    page.appendChild(body);
    app.textContent = '';
    app.appendChild(page);
    var st = { view: v, body: body, buttons: buttons, data: null };
    view = st;
    return Promise.resolve().then(function () { return fetchJSON(PATH, { ttl: TTL }); }).then(function (d) {
      if (view !== st) return;
      st.data = d || {};
      // A scope the answer does not hold leaves the address.
      if (st.view.scope && channelChosen(st.data, st.view) !== st.view.scope) st.view.scope = '';
      var hs = viewHash(st.view);
      if (deps.hash == null && root.location && root.location.hash !== hs) setHash(hs);
      draw(st);
    }, function () {
      if (view !== st) return;
      body.textContent = '';
      body.appendChild(el('p', 'mc-message mc-error', 'The figures could not be loaded.'));
    });
  }

  function destroy() { view = null; }

  root.MessageCost = {
    PATH: PATH, MAX_DOTS: MAX_DOTS,
    parseView: parseView, viewHash: viewHash, hashParams: hashParams, pickScopes: pickScopes, timesText: timesText, rangeText: rangeText, longRangeText: longRangeText,
    model: model, periodText: periodText, init: init, destroy: destroy,
  };
  if (typeof root.registerPage === 'function') root.registerPage('message-cost-tool', { init: function (app) { return init(app); }, destroy: destroy });
})(typeof window !== 'undefined' ? window : this);
