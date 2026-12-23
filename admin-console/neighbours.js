/* neighbours.js — a `neighbors` reply as named rows in the command box's
 * history.
 *
 * The repeater firmware (simple_repeater/MyMesh.cpp formatNeighborsReply)
 * answers `neighbors` newest first, one "PREFIX:secs_ago:snr" line per
 * neighbour: the first 4 bytes of its key in upper-case hex, secs_ago a
 * uint32 printed with %d (negative after a clock change), and the SNR
 * times 4 as an int8; "-none-" with no neighbours. It keeps only repeaters
 * as neighbours, so no role is shown.
 *
 *   - A reply that does not read that way stays text, as before.
 *   - The names come from MeshView's /api/resolve-hops through the
 *     console's data door: one read per reply for the prefixes not known
 *     yet, never one per row. It leaves out blacklisted and hidden nodes.
 *   - Names found are kept for the page (NAMES_MAX prefixes, the oldest
 *     let go first); an unknown prefix or a failed read is asked again with
 *     the next reply.
 *   - The rows show at once with their prefixes; the names follow.
 *   - The reply as the repeater sent it stays in a fold under the rows.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVNeighbours; module.exports under Node.
 */
(function () {
  'use strict';

  // A reply is at most about 134 characters (formatNeighborsReply stops
  // there), so about 8 lines; anything much longer is not one.
  var MAX_LINES = 32;
  var NAMES_MAX = 256;
  var MATCHES_SHOWN = 5;
  var LINE = /^([0-9A-F]{8}):(-?\d+):(-?\d+)$/;
  var NONE_TEXT = 'No neighbours yet. discover.neighbors asks the neighbours to answer.';

  function isNeighbours(command) { return command === 'neighbors'; }

  // parse: {rows: [{prefix, shown, secs, snr}]} for a neighbours reply,
  // rows [] for -none-; null for anything else.
  function parse(text) {
    if (typeof text !== 'string') return null;
    if (text === '-none-') return { rows: [] };
    var lines = text.split('\n');
    if (lines.length > MAX_LINES) return null;
    var rows = [];
    for (var i = 0; i < lines.length; i++) {
      var m = LINE.exec(lines[i]);
      if (!m) return null;
      // A uint32 printed with %d, and an int8: anything else is not a reply.
      var secs = Number(m[2]), snr = Number(m[3]);
      if (secs > 2147483647 || secs < -2147483648 || snr < -128 || snr > 127) return null;
      rows.push({ prefix: m[1].toLowerCase(), shown: m[1], secs: secs < 0 ? null : secs, snr: snr / 4 });
    }
    return { rows: rows };
  }

  function heardText(D, secs) {
    return secs === null ? 'time unknown' : D.agoText(0, secs * 1000);
  }

  function lookupPath(prefixes) {
    return '/api/resolve-hops?hops=' + prefixes.join(',');
  }

  // matchesFrom: the names resolve-hops gives for prefix, one per match
  // ('' for a node without a name); [] for none.
  function matchesFrom(data, prefix) {
    var r = data && data.resolved;
    var hop = r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, prefix) ? r[prefix] : null;
    var c = hop && Array.isArray(hop.candidates) ? hop.candidates : [];
    return c.filter(function (x) { return x && typeof x.pubkey === 'string'; })
      .map(function (x) { return typeof x.name === 'string' ? x.name : ''; });
  }

  // nameText: the neighbour's name from its matches, or what the state
  // ('pending', 'failed') says instead.
  function nameText(matches, state) {
    if (state === 'pending') return 'Looking up…';
    if (state === 'failed') return 'Name not read';
    if (matches.length === 0) return 'Unknown node';
    if (matches.length === 1) return matches[0] || 'Unnamed node';
    var shown = matches.slice(0, MATCHES_SHOWN).map(function (n) { return n || 'an unnamed node'; });
    var more = matches.length - shown.length;
    return 'Ambiguous prefix: ' + shown.join(' or ') + (more > 0 ? ', and ' + more + ' more' : '');
  }

  function noteText(n) {
    if (n === 0) return NONE_TEXT;
    return n === 1 ? '1 neighbour.' : n + ' neighbours, newest heard first.';
  }

  // mount adds the view to the command box (cli.js viewReply); data is
  // {reader, D} from the view kit (data.js), without which replies stay
  // text.
  function mount(win, box, data) {
    if (!data || !data.reader || !data.D) return;
    var doc = win.document, D = data.D;
    var names = new Map(); // prefix → matches, oldest first

    // keep is called only for a prefix not kept yet.
    function keep(prefix, matches) {
      names.set(prefix, matches);
      if (names.size > NAMES_MAX) names.delete(names.keys().next().value);
    }

    function read(path) {
      return new Promise(function (resolve) { resolve(data.reader.read(path)); })
        .catch(function () { return { status: 0, data: null }; });
    }

    // name fills the cells of prefixes not known yet with one read.
    function name(cells) {
      var missing = [];
      cells.forEach(function (c) {
        if (names.has(c.prefix)) c.span.textContent = nameText(names.get(c.prefix));
        else if (missing.indexOf(c.prefix) < 0) missing.push(c.prefix);
      });
      if (missing.length === 0) return;
      read(lookupPath(missing)).then(function (r) {
        var ok = r && r.status === 200 && r.data && r.data.resolved && typeof r.data.resolved === 'object';
        cells.forEach(function (c) {
          if (missing.indexOf(c.prefix) < 0) return;
          if (!ok) { c.span.textContent = nameText(null, 'failed'); return; }
          var m = matchesFrom(r.data, c.prefix);
          if (m.length > 0) keep(c.prefix, m);
          c.span.textContent = nameText(m);
        });
      });
    }

    box.viewReply(function (command, text) {
      if (!isNeighbours(command)) return null;
      var parsed = parse(text);
      if (!parsed) return null;
      var root = doc.createElement('div');
      root.className = 'console-neighbours';
      var items = [D.text(doc, 'p', noteText(parsed.rows.length), 'console-note')];
      var cells = [];
      if (parsed.rows.length > 0) {
        var rows = parsed.rows.map(function (r) {
          var span = D.text(doc, 'span', nameText(null, 'pending'));
          cells.push({ prefix: r.prefix, span: span });
          return [span, r.shown, heardText(D, r.secs), D.snrText(r.snr)];
        });
        var scroll = doc.createElement('div');
        scroll.className = 'console-data-scroll';
        scroll.replaceChildren(D.table(doc, ['Neighbour', 'Prefix', 'Heard', 'SNR'], rows, 'console-data-table'));
        items.push(scroll);
      }
      var raw = doc.createElement('details');
      raw.className = 'console-more console-neighbours-raw';
      raw.replaceChildren(D.text(doc, 'summary', 'The reply as sent'), D.text(doc, 'pre', text));
      items.push(raw);
      root.replaceChildren.apply(root, items);
      name(cells);
      return root;
    });
  }

  var api = {
    MAX_LINES: MAX_LINES, NAMES_MAX: NAMES_MAX,
    isNeighbours: isNeighbours, parse: parse, heardText: heardText, lookupPath: lookupPath, matchesFrom: matchesFrom,
    nameText: nameText, mount: mount,
  };
  if (typeof window !== 'undefined') {
    window.MVNeighbours = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
