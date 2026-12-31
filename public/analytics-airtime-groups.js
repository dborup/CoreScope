/* === CoreScope — analytics-airtime-groups.js (#1966) ===
 * Analytics › Airtime, "Where the airtime goes": the first section of the
 * tab, drawn from the `groups` field of /api/analytics/relay-airtime-share
 * (cmd/server/airtime_groups.go), the same answer as What uses the airtime.
 * The server puts every packet into one group, so the groups add up to the
 * total of What uses the airtime; nothing is computed here but shares.
 *
 * Order on the page: three figures (fetching, adverts that spread,
 * readable channels), fetching sent to the whole mesh or along a known
 * route (#1977), the time span, the pairs that ask often, adverts beyond a
 * number a day, wardriving, what cannot be told, a 100 % bar per UTC day
 * (the days that hold packets), what you can do, and How it is counted,
 * which holds the warnings (#1977: a phone's first screen shows figures).
 * Figures shown together are rounded with largest remainders, so they add
 * up. Averages run over the hours with data, the hours of the window that
 * hold packets (coveredHours), and say so in hours: a count of days could
 * disagree with the number of day bars (#1975 P1).
 *
 * Nothing is called automation: asking often is a frequency, and the page
 * says it does not mean a program asks. No names, no message text.
 *
 * The DOM is built with createElement + textContent through the tab's own
 * helpers (AnalyticsAirtime.ui, passed in as opts.ui); colours are CSS
 * variables (style.css .air-g-*, --air-*), and the parts differ by pattern
 * too (solid, hatched, dotted). The graph is aria-hidden and an sr-only
 * table carries every figure.
 */
(function (root) {
  'use strict';

  var KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'];
  var WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  var HOUR_NS = 3.6e12; // nanoseconds in an hour
  var SHORT_HOURS = 24; // under this many covered hours the answer is short

  // #1968's words for a share of relay airtime: share-words.js when the page
  // has it (#1972), the same words otherwise.
  function ofAirtime() { return (root.ShareWords && root.ShareWords.OF_AIRTIME) || 'of airtime'; }

  function num(v) { var n = Number(v); return v != null && v !== '' && isFinite(n) && n >= 0 ? n : 0; }
  function count(n) { return num(n).toLocaleString('en-US'); }
  function words(n) { return n === Math.floor(n) && n >= 0 && n < WORDS.length ? WORDS[n] : count(n); }
  function sum(a) { return a.reduce(function (s, v) { return s + v; }, 0); }

  // Largest remainder: values scaled to whole numbers that add up to target.
  // Ties go to the first value.
  function largestRemainder(values, target) {
    var total = sum(values);
    if (!(total > 0)) return values.map(function () { return 0; });
    var raw = values.map(function (v) { return v / total * target; });
    var out = raw.map(Math.floor);
    var left = target - sum(out);
    raw.map(function (r, i) { return { i: i, rem: r - out[i] }; })
      .sort(function (a, b) { return b.rem - a.rem || a.i - b.i; })
      .slice(0, left)
      .forEach(function (x) { out[x.i]++; });
    return out;
  }

  // How often a pair asks at perDay a day: "half hour", "15 minutes", ...
  function everyText(perDay) {
    var m = 1440 / perDay;
    if (m === 30) return 'half hour';
    if (m === 60) return 'hour';
    if (m <= 1) return 'minute';
    if (m < 60) return Math.round(m) + ' minutes';
    var h = m / 60;
    return (h === Math.round(h) ? String(h) : h.toFixed(1)) + ' hours';
  }

  // Hours of airtime, always in hours: 0 h, <0.1 h, 0.3 h, 12 h.
  function hoursText(ns) {
    var h = num(ns) / HOUR_NS;
    if (h === 0) return '0 h';
    if (h < 0.05) return '<0.1 h';
    if (h < 9.95) return h.toFixed(1) + ' h';
    return Math.round(h) + ' h';
  }

  // The hours the averages run over: "the 168 hours with data". The answer
  // is short under 24 of them, so the sentence never needs one hour.
  function hoursWithData(coveredHours) {
    return 'the ' + count(coveredHours) + ' hours with data';
  }

  // today: the current UTC date (YYYY-MM-DD); a partial day that is today
  // is "so far".
  function dayLabel(date, partial, today) {
    var t = new Date(String(date) + 'T00:00:00Z');
    var s = isNaN(t.getTime()) ? String(date)
      : t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(/,/g, '');
    if (!partial) return s;
    return s + (String(date) === today ? ' (so far)' : ' (part of the day)');
  }

  // #1977: the days the days chart and the period (What does a message
  // cost?) show: the answer's days without those the server marks apart
  // (apart: a stretch of days apart from the newest one with under
  // apartPct % of the busiest day's airtime, agApartDays in
  // airtime_groups.go). One rule, the server's; the hours leave the same
  // days out. A day after today by the server's clock is apart too, and
  // marked ahead (#1992 review F4). An answer without the marks shows
  // every day. days: the answer's days, oldest first. Returns the days
  // shown, how many are apart for being stray (apart) and how many for
  // being ahead (ahead).
  function daysShown(days) {
    var list = Array.isArray(days) ? days.filter(Boolean) : [];
    var out = list.filter(function (d) { return d.apart !== true; });
    var ahead = list.filter(function (d) { return d.apart === true && d.ahead === true; }).length;
    return { days: out, apart: list.length - out.length - ahead, ahead: ahead };
  }

  // A link to another Analytics tab that keeps the time window (window=),
  // so the select does not fall back to All data (#1975 P3).
  function tabHref(tab, windowValue) {
    return '#/analytics?tab=' + tab + (windowValue ? '&window=' + encodeURIComponent(windowValue) : '');
  }

  // A rounded share: "<1" when a part that is there rounds to nothing.
  function pctText(p, raw) { return p === 0 && raw > 0 ? '<1%' : p + '%'; }

  // The answer's groups by key, or null when there are none to read.
  function totalsOf(g) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.keys) || !Array.isArray(g.totals) || g.keys.length !== g.totals.length) return null;
    var t = {};
    KEYS.forEach(function (k) { t[k] = 0; });
    g.keys.forEach(function (k, i) { if (k in t) t[k] = num(g.totals[i]); });
    return t;
  }
  function scoresOf(keys, scores) {
    var t = {};
    KEYS.forEach(function (k) { t[k] = 0; });
    (Array.isArray(scores) ? scores : []).forEach(function (v, i) { if (keys[i] in t) t[keys[i]] = num(v); });
    return t;
  }

  // The graph's seven parts. The two parts of fetching share a hue, as do
  // the two parts of adverts. Wardriving is in the last part.
  function partsOf(advertsPerDay) {
    return [
      { key: 'fetch_often', label: 'Pairs that ask often', cls: 'air-g-fetch-often', of: ['fetch_often'] },
      { key: 'fetch', label: 'Other fetching', cls: 'air-g-fetch', of: ['fetch'] },
      { key: 'adverts_beyond', label: 'Adverts beyond ' + words(advertsPerDay) + ' a day', cls: 'air-g-adverts-beyond', of: ['adverts_beyond'] },
      { key: 'adverts', label: 'Other adverts', cls: 'air-g-adverts', of: ['adverts'] },
      { key: 'readable', label: 'Readable channels', cls: 'air-g-readable', of: ['readable'] },
      { key: 'unknown', label: 'Cannot be told', cls: 'air-g-unknown', of: ['unknown'] },
      { key: 'rest', label: 'Paths, wardriving and the rest', cls: 'air-g-rest', of: ['wardriving', 'paths', 'other'] },
    ];
  }

  // The sr-only table's columns: the graph's parts with wardriving in a
  // column of its own, so each row still adds up to 100.
  function columnsOf(parts) {
    return parts.slice(0, -1).concat([
      { key: 'wardriving', label: 'Wardriving', of: ['wardriving'] },
      { key: 'rest', label: 'Paths and the rest', of: ['paths', 'other'] },
    ]);
  }

  var EXPLAIN_PAIR = 'A pair is one node that asks and one that is asked. The server sees only the first byte of each node\'s key, so one pair can stand for several nodes. Asking often does not mean a program asks.';
  var REPEATER_ADVERT = 'A repeater sends one every 47 hours unless it is set otherwise.';

  function pairsModel(f, t, fetchPct, coveredHours) {
    var perDay = num(f.perDay) || 48;
    var pairs = num(f.pairs), often = num(f.oftenPairs);
    var rule = 'at least every ' + everyText(perDay) + ' on average over ' + hoursWithData(coveredHours) + ' (' + count(perDay) + ' times a day or more)';
    if (!pairs) return { heading: 'Pairs that ask often', text: 'No pair of nodes fetched data in this time window.' };
    if (!often) return { heading: 'Pairs that ask often', text: 'No pair asked ' + rule + ', of ' + count(pairs) + ' pairs. ' + EXPLAIN_PAIR };
    var pts = largestRemainder([t.fetch_often, t.fetch], fetchPct)[0];
    var ptsText = pts === 0 && t.fetch_often > 0 ? 'less than 1' : 'about ' + pts;
    return {
      heading: 'A few pairs do much of the fetching',
      text: 'Pairs that ask ' + rule + ': ' + count(often) + ' of ' + count(pairs) + ' pairs, ' + ptsText + ' of these ' + fetchPct + ' points. ' + EXPLAIN_PAIR,
    };
  }

  // #1977: fetching by route, in counts. No share, of airtime or of
  // packets: both are undercounted along a known route, so a share would
  // read as a fact it is not.
  function routeModel(f) {
    var heading = 'Sent to the whole mesh, or along a known route';
    if (!f || !f.flood || !f.direct || typeof f.flood !== 'object' || typeof f.direct !== 'object') return null;
    var secs = root.AnalyticsAirtime.secondsText;
    var fl = num(f.flood.packets), di = num(f.direct.packets), all = fl + di;
    if (!all) return { heading: heading, text: 'No requests, answers or logins in this time window.' };
    var each = function (p) { return num(p.score) > 0 ? secs(num(p.score) / num(p.packets) / 1e9) : ''; };
    var floodText = each(f.flood) ? 'about ' + each(f.flood) + ' of airtime each.' : 'with no repeater seen.';
    var directText = each(f.direct) ? 'about ' + each(f.direct) + ' each as counted.' : 'with no repeater seen.';
    // #1977, PR#1990 review F3: no share by route, of airtime or of
    // packets: the known-route count is too low for the same reason as its
    // airtime, so a share would lean toward the whole mesh.
    var low = ' The count and the airtime along a known route are both too low: observers hear few packets along a known route.';
    var est = num(f.direct.toaNs) > 0 ? ' If each passed four repeaters, it would be about ' + secs(num(f.direct.toaNs) * 4 / 1e9) + ', an estimate.' : '';
    var text;
    if (!di) text = 'All ' + count(fl) + ' requests, answers and logins were sent to the whole mesh, ' + floodText;
    else if (!fl) text = 'All ' + count(di) + ' requests, answers and logins went along a known route, ' + directText + low + est;
    else {
      text = 'Of ' + count(all) + ' requests, answers and logins the observers heard, ' + count(fl) + ' were sent to the whole mesh, ' + floodText +
        ' ' + count(di) + ' went along a known route, ' + directText + low + est;
    }
    return { heading: heading, text: text };
  }

  // "one advert", "two adverts"
  function advertsText(n) { return words(n) + (n === 1 ? ' advert' : ' adverts'); }

  // Wardriving's share, in tenths: "less than 0.1%" for a share below it.
  function wardrivingModel(t, total) {
    var share = total > 0 ? t.wardriving / total * 100 : 0;
    var tail = ' is messages in #wardriving, from people who measure coverage. Other packets a wardriving app sends in other ways cannot be told apart and are not in this figure.';
    if (!(t.wardriving > 0)) return { pct: 0, text: 'No messages in #wardriving in this time window.' };
    if (share < 0.1) return { pct: share, text: 'Less than 0.1% ' + ofAirtime() + tail };
    return { pct: share, text: share.toFixed(1) + '% ' + ofAirtime() + tail };
  }

  function advertsModel(a, t, advertsPct) {
    var perDay = num(a.perDay) || 2;
    var nodes = num(a.nodes), beyond = num(a.nodesBeyond);
    var heading = 'Adverts beyond ' + words(perDay) + ' a day';
    if (!beyond) {
      return { heading: heading, text: 'No node counted here sent more than ' + advertsText(perDay) + ' that spread in one UTC day, of ' + count(nodes) + ' nodes that sent them. ' + REPEATER_ADVERT };
    }
    var tenths = largestRemainder([t.adverts_beyond, t.adverts], advertsPct * 10)[0];
    var pts = tenths === 0 && t.adverts_beyond > 0 ? 'less than 0.1' : (tenths / 10).toFixed(1);
    return {
      heading: heading,
      text: heading + ' per node: ' + pts + ' of the ' + advertsPct + ' points, from ' + count(beyond) + ' of ' + count(nodes) + ' nodes that sent adverts that spread. ' + REPEATER_ADVERT,
    };
  }

  // One row per listed day: fracs per graph part, pcts per table column.
  function daysModel(g, parts, columns, today) {
    var list = daysShown(g.days).days;
    var valsOf = function (s, of) { return of.map(function (p) { return sum(p.of.map(function (k) { return s[k]; })); }); };
    return list.map(function (d) {
      var s = scoresOf(g.keys, d.scores);
      var vals = valsOf(s, parts);
      var cols = valsOf(s, columns);
      var total = sum(vals);
      var tenths = largestRemainder(cols, 1000);
      return {
        date: String(d.date),
        label: dayLabel(d.date, !!d.partial, today),
        total: total,
        hoursText: hoursText(total),
        fracs: vals.map(function (v) { return total > 0 ? v / total : 0; }),
        pcts: cols.map(function (v, k) { return total > 0 ? (tenths[k] / 10).toFixed(1) : '—'; }),
      };
    });
  }

  // #1977: the hours of the day's five parts, the tiles' groups, in the
  // days chart's colours.
  var HOUR_PARTS = [
    { key: 'fetch', label: 'Fetching data', cls: 'air-g-fetch-often' },
    { key: 'adverts', label: 'Adverts that spread', cls: 'air-g-adverts-beyond' },
    { key: 'readable', label: 'Readable channels', cls: 'air-g-readable' },
    { key: 'unknown', label: 'Cannot be told', cls: 'air-g-unknown' },
    { key: 'rest', label: 'Paths, wardriving and the rest', cls: 'air-g-rest' },
  ];

  function minutesText(ns) {
    var m = num(ns) / 60e9;
    if (m === 0) return '0 min';
    if (m < 0.05) return '<0.1 min';
    if (m < 9.95) return m.toFixed(1) + ' min';
    return Math.round(m).toLocaleString('en-US') + ' min';
  }

  // #1977 review F3: which part follows the time of day and which runs day
  // and night, from each part's busiest and quietest six hours in a row
  // (around midnight too). Limits: every hour needs PATTERN_MIN_DAYS days
  // with data, else nothing is said; a part with under PATTERN_MIN_SHARE of
  // the hours' airtime is not named; a part follows the time of day when
  // its busiest six hours use at least PATTERN_DAY times the airtime of its
  // quietest six, and runs day and night at PATTERN_FLAT times or less.
  var PATTERN_MIN_DAYS = 3;
  var PATTERN_MIN_SHARE = 0.05;
  var PATTERN_DAY = 2;
  var PATTERN_FLAT = 1.5;
  var PATTERN_NAMES = { fetch: 'fetching data', adverts: 'adverts that spread', readable: 'readable channel messages',
    unknown: 'packets whose kind cannot be told', rest: 'paths, wardriving and the rest' };
  // Only "fetching data" is singular; any list of parts is plural (N2).
  var PATTERN_SINGULAR = { fetch: true };
  // The hours are per-day averages, so no sentence reads as one day's burst
  // (N3).
  var PATTERN_AVERAGE = ', on average over these days.';

  function listText(names) {
    if (names.length < 2) return names.join('');
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }
  function timesText(r) { return r >= 10 ? 'over 10 times' : (Math.round(r * 10) / 10).toFixed(1) + ' times'; }
  function atLeastText(r) { return (r >= 10 ? '' : 'at least ') + timesText(r); }
  function capital(t) { return t.charAt(0).toUpperCase() + t.slice(1); }

  // columns: hoursModel's 24 columns (hour, values in HOUR_PARTS order);
  // days: the answer's days per UTC hour. Returns the sentences ('' when the
  // data is too thin or no part is named) and, per part, what was found.
  function hourPattern(columns, days) {
    var thin = days.length !== 24 || days.some(function (d) { return !(num(d) >= PATTERN_MIN_DAYS); });
    var all = sum(columns.map(function (c) { return c.total; }));
    var parts = HOUR_PARTS.map(function (p, i) {
      var v = columns.map(function (c) { return c.values[i]; });
      var windows = [];
      for (var s = 0; s < 24; s++) {
        var w = 0;
        for (var k = 0; k < 6; k++) w += v[(s + k) % 24];
        windows.push(w);
      }
      var busy = Math.max.apply(null, windows), quiet = Math.min.apply(null, windows);
      var from = windows.indexOf(busy);
      var ratio = busy > 0 ? (quiet > 0 ? busy / quiet : Infinity) : 0;
      var share = all > 0 ? sum(v) / all : 0;
      var kind = share < PATTERN_MIN_SHARE ? null : ratio >= PATTERN_DAY ? 'day' : ratio <= PATTERN_FLAT ? 'flat' : null;
      return { key: p.key, ratio: ratio, share: share, kind: kind, from: columns[from].hour, to: columns[(from + 6) % 24].hour };
    });
    if (thin || !(all > 0)) return { text: '', parts: parts, thin: thin };
    var day = parts.filter(function (p) { return p.kind === 'day'; });
    var flat = parts.filter(function (p) { return p.kind === 'flat'; });
    var out = [];
    var names = function (ps) { return capital(listText(ps.map(function (p) { return PATTERN_NAMES[p.key]; }))); };
    // The verb's ending and the pronoun for one part named.
    var one = function (p) { return PATTERN_SINGULAR[p.key] === true; };
    if (day.length === 1) {
      out.push(names(day) + (one(day[0]) ? ' follows' : ' follow') + ' the time of day: ' + (one(day[0]) ? 'its' : 'their') + ' busiest six hours in a row (' + day[0].from + ':00 to ' + day[0].to + ':00) use ' +
        timesText(day[0].ratio) + ' the airtime of ' + (one(day[0]) ? 'its' : 'their') + ' quietest six' + PATTERN_AVERAGE);
    } else if (day.length > 1) {
      out.push(names(day) + ' follow the time of day: in each, the busiest six hours in a row use ' +
        atLeastText(Math.min.apply(null, day.map(function (p) { return p.ratio; }))) + ' the airtime of the quietest six' + PATTERN_AVERAGE);
    }
    if (flat.length === 1) {
      out.push(names(flat) + (one(flat[0]) ? ' runs' : ' run') + ' day and night: ' + (one(flat[0]) ? 'its' : 'their') + ' busiest six hours in a row use only ' + timesText(flat[0].ratio) + ' the airtime of ' + (one(flat[0]) ? 'its' : 'their') + ' quietest six' + PATTERN_AVERAGE);
    } else if (flat.length > 1) {
      out.push(names(flat) + ' run day and night: in each, the busiest six hours in a row use at most ' +
        timesText(Math.max.apply(null, flat.map(function (p) { return p.ratio; }))) + ' the airtime of the quietest six' + PATTERN_AVERAGE);
    }
    return { text: out.join(' '), parts: parts, thin: false };
  }

  // #1977: the airtime per hour of the day, from the answer's 24 UTC hours,
  // each group's sum over the days that hold a packet in that hour, shifted
  // by the Bots tab's hourProfile (one rule): to the offset of today when
  // the site shows local times and it is whole hours, else UTC. offsetMin
  // is minutes east of UTC (negative west); summerTime: this device's zone
  // changes to or from summer time (the Bots tab's summerTime). null
  // without hours.
  function hoursModel(g, offsetMin, summerTime) {
    var hs = g && g.hours;
    if (!hs || !Array.isArray(hs.scores) || hs.scores.length !== 24 || !Array.isArray(hs.days)) return null;
    var keys = Array.isArray(hs.keys) ? hs.keys : [];
    var off = typeof offsetMin === 'number' && isFinite(offsetMin) ? offsetMin : 0;
    var AS = root.AnalyticsAutomaticSenders;
    if (!AS || typeof AS.hourProfile !== 'function') return null;
    var profile = AS.hourProfile;
    var shifted = HOUR_PARTS.map(function (p) {
      var i = keys.indexOf(p.key);
      var perDay = [];
      for (var h = 0; h < 24; h++) {
        var row = Array.isArray(hs.scores[h]) ? hs.scores[h] : [];
        var days = num(hs.days[h]);
        perDay.push(i >= 0 && days > 0 ? num(row[i]) / days : 0);
      }
      return profile(perDay, off);
    });
    var label = shifted[0].label;
    var columns = [];
    for (var c = 0; c < 24; c++) {
      var values = shifted.map(function (s) { return s.hours[c]; });
      var total = sum(values);
      columns.push({ hour: (c < 10 ? '0' : '') + c, values: values, total: total, text: minutesText(total), texts: values.map(minutesText) });
    }
    var max = columns.reduce(function (m, col) { return Math.max(m, col.total); }, 0);
    var busiest = columns.filter(function (col) { return col.total === max; })[0];
    var zone = label === 'UTC'
      ? (off && off % 60 !== 0
        ? 'The hours are in UTC: this device is not a whole number of hours from UTC, and the server counts whole UTC hours.'
        : 'The hours are in UTC.')
      : 'The hours are shifted to ' + label + ', the offset of this device today.' +
        (summerTime === true ? ' Days before a change to or from summer time had another offset, so their hours are one off.' : '');
    var pattern = hourPattern(columns, hs.days);
    var leftOut = num(g.daysLeftOut);
    return {
      label: label,
      parts: HOUR_PARTS,
      columns: columns,
      max: max,
      text: max > 0 ? 'The busiest hour is ' + busiest.hour + ':00, with about ' + busiest.text + ' of airtime on a day with data, added up over the repeaters.' : 'No airtime in this time window.',
      zone: zone,
      // F7: the days chart lists the newest days, the hours older ones too, but
      // never a day apart. daysLeftOut counts those as well, so no number here.
      daysNote: leftOut > 0 ? 'The hours are not limited to the days in the days chart: they can count older days with data too, except days that stand apart from the others.' : '',
      pattern: pattern.text,
      patternParts: pattern.parts,
      scale: max > 0 ? 'Column height: the airtime in that hour on a day with data; the tallest column is ' + busiest.text + '.' : '',
    };
  }

  // Pure: the section from a relay-airtime-share answer. now (ms, default
  // Date.now()) tells which day is today. offsetMin and summerTime: the
  // hours' offset and whether the zone has summer time (hoursModel).
  function model(d, now, offsetMin, summerTime) {
    d = d || {};
    var g = d.groups;
    var t = totalsOf(g);
    if (!t) return { state: 'off' };
    if (!num(d.total_count)) return { state: 'empty' };
    if (!num(d.total_score)) return { state: 'norelay' };
    var f = g.fetch || {}, a = g.adverts || {};
    var advertsPerDay = num(a.perDay) || 2;
    var top = [t.fetch_often + t.fetch, t.adverts_beyond + t.adverts, t.readable, t.unknown, t.wardriving + t.paths + t.other];
    var pct = largestRemainder(top, 100);
    var coveredHours = num(g.coveredHours);
    var short = coveredHours < SHORT_HOURS;
    var parts = partsOf(advertsPerDay);
    var today = new Date(now == null ? Date.now() : now).toISOString().slice(0, 10);
    var notes = {};
    if (g.state === 'counting') notes.counting = 'Still counting after a restart: the oldest days are not all read yet, so their shares can change.';
    var shortWhat = 'how often pairs ask, adverts beyond ' + words(advertsPerDay) + ' a day, the days and the hours of the day';
    // "so far" only when waiting adds hours (shortSpan, #1975 P2); else
    // the packets fall in fewer than 24 hours of a longer time.
    if (short) {
      notes.short = g.shortWindow
        ? 'This time window is shorter than a day. Pick 24 hours or more to see ' + shortWhat + '.'
        : g.shortSpan
          ? 'The server holds less than a day of packets in this time window so far, so ' + shortWhat + ' are not shown yet.'
          : 'The packets in this time window fall in fewer than 24 different hours, so ' + shortWhat + ' are not shown.';
    }
    var leftOut = num(g.daysLeftOut);
    if (!short && leftOut > 0) notes.leftOut = count(leftOut) + (leftOut === 1 ? ' older day' : ' older days') + ' with packets ' + (leftOut === 1 ? 'is' : 'are') + ' left out; only the newest days are shown.';
    var shown = short ? { apart: 0, ahead: 0 } : daysShown(g.days);
    var apart = shown.apart, ahead = shown.ahead;
    var apartNotes = [];
    if (apart > 0) apartNotes.push(count(apart) + (apart === 1 ? ' day' : ' days') + ' apart from the others, with under ' + num(g.apartPct) + '% of the busiest day\'s airtime, ' + (apart === 1 ? 'is not shown; its' : 'are not shown; their') + ' airtime is in the figures above.');
    // #1992 review F4: dated after today, from an observer whose clock is off.
    if (ahead > 0) apartNotes.push(count(ahead) + (ahead === 1 ? ' day' : ' days') + ' after today by the server\'s clock, from observers whose clock is ahead, ' + (ahead === 1 ? 'is not shown; its' : 'are not shown; their') + ' airtime is in the figures above.');
    if (apartNotes.length) notes.apart = apartNotes.join(' ');
    var tiles = [
      { key: 'fetch', label: 'Fetching data and logging in', desc: 'requests to nodes for status, telemetry and the like, their answers, and logins' },
      { key: 'adverts', label: 'Adverts that spread', desc: 'nodes announcing themselves across the mesh' },
      { key: 'readable', label: 'Written in readable channels', desc: 'messages in channels the server can read; bot answers are still in this figure, #wardriving is counted on its own' },
    ].map(function (tile, i) {
      tile.pct = pct[i];
      tile.text = pctText(pct[i], top[i]);
      return tile;
    });
    return {
      state: 'ok',
      short: short,
      notes: notes,
      tiles: tiles,
      unknown: { pct: pct[3], text: pctText(pct[3], top[3]) + ' is private messages, group data and channels the server cannot read. People and programs both send them.' },
      restPct: pct[4],
      wardriving: wardrivingModel(t, sum(KEYS.map(function (k) { return t[k]; }))),
      route: routeModel(f),
      pairs: short ? null : pairsModel(f, t, pct[0], coveredHours),
      adverts: short ? null : advertsModel(a, t, pct[1]),
      parts: parts,
      columns: columnsOf(parts),
      days: short ? [] : daysModel(g, parts, columnsOf(parts), today),
      hours: short ? null : hoursModel(g, offsetMin, summerTime),
      coveredHours: coveredHours,
      askPerDay: num(f.perDay) || 48,
      advertsPerDay: advertsPerDay,
    };
  }

  // ---- DOM ----
  function drawDays(body, m, ui) {
    var h = ui.h;
    var box = h('div', 'air-g-days');
    box.appendChild(h('h5', 'air-an-h5', 'Share ' + ofAirtime() + ' per day'));
    var chart = h('div', 'air-g-chart');
    chart.setAttribute('aria-hidden', 'true');
    m.days.forEach(function (d) {
      var row = h('div', 'air-g-day');
      row.dataset.date = d.date;
      row.appendChild(h('span', 'air-g-day-label', d.label));
      var bar = h('div', 'air-g-bar');
      m.parts.forEach(function (p, i) {
        if (!(d.fracs[i] > 0)) return;
        var seg = h('span', 'air-g-seg ' + p.cls);
        seg.dataset.key = p.key;
        seg.style.flexGrow = String(d.fracs[i]);
        bar.appendChild(seg);
      });
      row.appendChild(bar);
      row.appendChild(h('span', 'air-g-day-hours', d.hoursText));
      chart.appendChild(row);
    });
    box.appendChild(chart);
    var legend = h('p', 'air-g-legend');
    legend.setAttribute('aria-hidden', 'true');
    m.parts.forEach(function (p) {
      var item = h('span', 'air-g-legend-item');
      item.appendChild(h('span', 'air-g-key ' + p.cls));
      item.appendChild(document.createTextNode(p.label));
      legend.appendChild(item);
    });
    box.appendChild(legend);
    // Under the legend, which belongs right under the chart (#1975 P5).
    if (m.notes.leftOut) box.appendChild(h('p', 'air-an-note air-g-left-out', m.notes.leftOut));
    if (m.notes.apart) box.appendChild(h('p', 'air-an-note air-g-apart', m.notes.apart));
    // The table sits in an sr-only box: a table takes its content's width
    // whatever its own, and would widen the page on a phone.
    var srBox = h('div', 'sr-only air-g-sr');
    var t = h('table');
    t.appendChild(ui.caption('Share ' + ofAirtime() + ' per day and group, in percent'));
    ui.headRow(t, [ui.th('Day'), ui.th('Airtime in all')].concat(m.columns.map(function (p) { return ui.th(p.label); })));
    var tbody = h('tbody');
    m.days.forEach(function (d) {
      var tr = h('tr');
      var day = h('th', null, d.label);
      day.setAttribute('scope', 'row');
      tr.appendChild(day);
      tr.appendChild(h('td', null, d.hoursText));
      d.pcts.forEach(function (p) { tr.appendChild(h('td', null, p)); });
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    srBox.appendChild(t);
    box.appendChild(srBox);
    body.appendChild(box);
  }

  // #1977: 24 columns, one per hour, stacked by group, with a table for
  // screen readers.
  function drawHours(body, x, ui) {
    var h = ui.h;
    var box = h('div', 'air-g-hours');
    box.appendChild(h('h5', 'air-an-h5', 'Airtime per hour of the day (' + x.label + ')'));
    box.appendChild(h('p', 'air-g-text', x.text));
    // Read by screen readers too: the chart itself is hidden from them.
    if (x.pattern) box.appendChild(h('p', 'air-g-text air-g-hour-pattern', x.pattern));
    if (x.scale) {
      var scale = h('p', 'air-an-note air-g-hour-scale', x.scale);
      scale.setAttribute('aria-hidden', 'true'); // the table below gives every figure
      box.appendChild(scale);
    }
    var chart = h('div', 'air-g-hour-chart');
    chart.setAttribute('aria-hidden', 'true');
    x.columns.forEach(function (col) {
      var c = h('div', 'air-g-hour');
      c.dataset.hour = col.hour;
      var stack = h('div', 'air-g-hour-stack');
      stack.style.height = (x.max > 0 ? Math.round(col.total / x.max * 1000) / 10 : 0) + '%';
      x.parts.forEach(function (p, i) {
        if (!(col.values[i] > 0)) return;
        var seg = h('span', 'air-g-hour-seg ' + p.cls);
        seg.dataset.key = p.key;
        seg.style.flexGrow = String(col.values[i]);
        stack.appendChild(seg);
      });
      c.appendChild(stack);
      chart.appendChild(c);
    });
    box.appendChild(chart);
    var axis = h('div', 'air-g-hour-axis');
    axis.setAttribute('aria-hidden', 'true');
    // One cell per column, a label under the hours 00, 06, 12 and 18: the
    // last column is 23:00, so no "24".
    x.columns.forEach(function (col, i) { axis.appendChild(h('span', null, i % 6 === 0 ? col.hour : '')); });
    box.appendChild(axis);
    var legend = h('p', 'air-g-legend');
    legend.setAttribute('aria-hidden', 'true');
    x.parts.forEach(function (p) {
      var item = h('span', 'air-g-legend-item');
      item.appendChild(h('span', 'air-g-key ' + p.cls));
      item.appendChild(document.createTextNode(p.label));
      legend.appendChild(item);
    });
    box.appendChild(legend);
    box.appendChild(h('p', 'air-an-note air-g-hour-zone', x.zone));
    if (x.daysNote) box.appendChild(h('p', 'air-an-note air-g-hour-days', x.daysNote));
    var srBox = h('div', 'sr-only air-g-sr');
    var t = h('table');
    t.appendChild(ui.caption('Airtime per hour of the day (' + x.label + ') and group, on a day with data'));
    ui.headRow(t, [ui.th('Hour'), ui.th('Airtime in all')].concat(x.parts.map(function (p) { return ui.th(p.label); })));
    var tbody = h('tbody');
    x.columns.forEach(function (col) {
      var tr = h('tr');
      var hour = h('th', null, col.hour + ':00');
      hour.setAttribute('scope', 'row');
      tr.appendChild(hour);
      tr.appendChild(h('td', null, col.text));
      col.texts.forEach(function (v) { tr.appendChild(h('td', null, v)); });
      tbody.appendChild(tr);
    });
    t.appendChild(tbody);
    srBox.appendChild(t);
    box.appendChild(srBox);
    body.appendChild(box);
  }

  function block(ui, cls, heading, text) {
    var b = ui.h('div', cls);
    b.appendChild(ui.h('h5', 'air-an-h5', heading));
    b.appendChild(ui.h('p', 'air-g-text', text));
    return b;
  }

  // notes: the tab's warnings (#1977), first in the fold.
  function drawHow(body, m, ui, notes) {
    var h = ui.h;
    var det = ui.how(notes);
    det.appendChild(h('p', null, 'Each packet counts once, in one group, with the same airtime as in What uses the airtime below: its time on air times the repeaters identified in its paths. The groups add up to 100% of that total. For most packets the sender cannot be seen, so some figures are estimates and some cannot be told. The Region, Area and Danish area filters do not apply to this part.'));
    var ul = h('ul', 'air-an-members');
    [
      ['Fetching data and logging in', 'REQ, RESPONSE and ANON_REQ. What is asked is encrypted. A pair\'s answers and logins count with it. A pair asks often at ' + count(m.askPerDay) + ' requests or more per 24 hours with data, the hours of the time window that hold at least one packet. It is an estimate, as a pair is two first bytes of keys.'],
      ['Sent to the whole mesh or along a known route', 'by the routes the observers heard for each request, answer and login; one seen both ways counts as sent to the whole mesh. A packet along a known route passes only the repeaters on its path, and observers hear few of them, so its airtime here is too low. The estimate assumes four repeaters.'],
      ['Adverts that spread', 'ADVERT sent by flood or seen both ways. Up to ' + advertsText(m.advertsPerDay) + ' a node sends in a UTC day ' + (m.advertsPerDay === 1 ? 'is' : 'are') + ' within ' + words(m.advertsPerDay) + ' a day; the rest are beyond.'],
      ['Written in readable channels', 'GRP_TXT the server decrypted, except #wardriving, which is counted on its own. Bot answers are still in it.'],
      ['Wardriving', 'GRP_TXT in #wardriving, the channel the Wardriving tab counts. Other packets a wardriving app sends in other ways cannot be told apart. In the graph it is in Paths, wardriving and the rest.'],
      ['Cannot be told', 'TXT_MSG, GRP_DATA, and GRP_TXT it could not decrypt.'],
      ['Paths and the rest', 'PATH, which follows requests or messages and cannot be told apart, and zero-hop adverts, acknowledgements, traces and control packets.'],
      ['Hidden nodes', 'Hidden nodes are in no count of nodes. Their pairs and airtime are counted like any other, as a pair is two first bytes of keys and names no one.'],
      ['Missed', 'packets no observer heard, and repeaters not identified in a path.'],
    ].forEach(function (x) {
      var li = h('li');
      li.appendChild(h('strong', null, x[0] + ': '));
      li.appendChild(document.createTextNode(x[1]));
      ul.appendChild(li);
    });
    det.appendChild(ul);
    body.appendChild(det);
  }

  // draw fills body from a relay-airtime-share answer. opts: span (the
  // time span sentence), requestsLink (the Requests tab exists), windowValue
  // (the time window select's value, '' for All data, which the links
  // keep), ui (the tab's DOM helpers: h, caption, th, headRow, how), howNotes
  // (the tab's warnings, #1977) and now (ms, for tests).
  // Returns false when the answer has no groups (switched off on the
  // server): nothing is drawn.
  function draw(body, d, opts) {
    var ui = opts.ui, h = ui.h;
    var AS = root.AnalyticsAutomaticSenders;
    var off = typeof opts.offsetMin === 'number' ? opts.offsetMin : AS && AS.offsetMinutes ? AS.offsetMinutes() : 0;
    var summer = typeof opts.summerTime === 'boolean' ? opts.summerTime : !!(AS && AS.summerTime && AS.summerTime());
    var m = model(d, opts.now, off, summer);
    if (m.state === 'off') return false;
    var span = h('p', 'air-an-span', (opts.span || '') + ' Days are UTC days.');
    if (m.state === 'empty' || m.state === 'norelay') {
      span.textContent += ' The Region, Area and Danish area filters do not apply to this part.';
      body.appendChild(span);
      body.appendChild(h('p', 'air-an-empty', m.state === 'empty' ? 'No packets in this time window.' : 'No packet in this time window was seen passing a repeater, so there is no airtime to share out.'));
      // The tab's warnings hold for Who and Where, which still show figures.
      if (opts.howNotes) body.appendChild(ui.how(opts.howNotes));
      return true;
    }
    if (m.notes.counting) {
      var c = h('p', 'air-an-note air-g-counting', m.notes.counting);
      c.setAttribute('role', 'status');
      body.appendChild(c);
    }
    var tiles = h('div', 'air-g-tiles');
    m.tiles.forEach(function (t) {
      var tile = h('div', 'air-g-tile');
      tile.dataset.group = t.key;
      tile.appendChild(h('span', 'air-g-tile-label', t.label));
      tile.appendChild(h('span', 'air-g-tile-value', t.text));
      tile.appendChild(h('span', 'air-g-tile-of', ' ' + ofAirtime()));
      tile.appendChild(h('p', 'air-g-tile-desc', t.desc));
      tiles.appendChild(tile);
    });
    body.appendChild(tiles);
    if (m.route) body.appendChild(block(ui, 'air-g-route', m.route.heading, m.route.text));
    body.appendChild(span);
    if (m.short) {
      body.appendChild(h('p', 'air-an-note air-g-short', m.notes.short));
    } else {
      var pairs = block(ui, 'air-g-pairs', m.pairs.heading, m.pairs.text);
      if (opts.requestsLink) {
        var p = pairs.lastChild;
        p.appendChild(document.createTextNode(' See who asks the most under '));
        var link = h('a', null, 'Requests');
        link.href = tabHref('requests', opts.windowValue);
        p.appendChild(link);
        p.appendChild(document.createTextNode('.'));
      }
      body.appendChild(pairs);
      body.appendChild(block(ui, 'air-g-adverts-text', m.adverts.heading, m.adverts.text));
    }
    var wd = block(ui, 'air-g-wardriving', 'Wardriving', m.wardriving.text);
    var wp = wd.lastChild;
    wp.appendChild(document.createTextNode(' See the '));
    var wl = h('a', null, 'Wardriving tab');
    wl.href = tabHref('wardriving', opts.windowValue);
    wp.appendChild(wl);
    wp.appendChild(document.createTextNode('.'));
    body.appendChild(wd);
    body.appendChild(block(ui, 'air-g-unknown-text', 'Cannot be told', m.unknown.text));
    if (m.days.length) drawDays(body, m, ui);
    if (m.hours) drawHours(body, m.hours, ui);
    var advice = h('div', 'air-g-advice');
    advice.appendChild(h('h5', 'air-an-h5', 'What you can do'));
    var ap = h('p', 'air-g-text', 'If a program of yours fetches data from nodes, let it use the known route, and ask less often. If you run a repeater, keep its flood advert interval long (');
    ap.appendChild(h('code', null, 'set flood.advert.interval'));
    ap.appendChild(document.createTextNode('; the default is 47 hours).'));
    advice.appendChild(ap);
    // #1977: one sentence, and the page that compares scopes.
    var cp = h('p', 'air-g-text air-g-cost');
    cp.appendChild(document.createTextNode('A channel message with a small scope costs far less airtime than one to the whole mesh: see '));
    var cl = h('a', 'air-g-cost-link', 'What does a message cost?');
    cl.href = '#/tools/message-cost';
    cp.appendChild(cl);
    advice.appendChild(cp);
    body.appendChild(advice);
    drawHow(body, m, ui, opts.howNotes);
    return true;
  }

  root.AnalyticsAirtimeGroups = {
    KEYS: KEYS,
    largestRemainder: largestRemainder, everyText: everyText, hoursText: hoursText, dayLabel: dayLabel, hoursWithData: hoursWithData,
    tabHref: tabHref, model: model, hoursModel: hoursModel, hourPattern: hourPattern, draw: draw, words: words, daysShown: daysShown, minutesText: minutesText,
  };
})(typeof window !== 'undefined' ? window : this);
