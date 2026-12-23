/* overview.js — the admin console's overview of the chosen node
 * (docs/specs/gateway-downlink.md §10).
 *
 * Under the node picker, a folded section shows what MeshView knows of the
 * chosen node: the node itself (role, when it was heard, firmware, position,
 * battery, temperature, clock, relaying), the neighbours MeshView knows,
 * the observers that hear it directly and its recent packets, with
 * a link to the node's page in MeshView. It reads through the console's own
 * listener with the view kit's reader (data.js), only once it is
 * opened, and again on Refresh.
 * Everything is set as text: the console's CSP requires Trusted Types.
 *
 * IIFE attaching window.MVOverview; module.exports under Node.
 */
(function () {
  'use strict';

  var DASH = '—';
  // How many neighbours the section lists, the most certain first. A
  // customizer value later (rule 8).
  var MAX_NEIGHBOURS = 10;
  // How many of MeshView's recent packets of the node the section lists,
  // the newest first (MeshView's health answer holds up to 20). A proposal
  // for the owner, and a customizer value later (rule 8).
  var MAX_PACKETS = 10;
  // Code points shown of the firmware version the gateway read.
  var MAX_VERSION = 40;
  var UNREAD = 'Could not read MeshView\'s data. Try Refresh.';

  function num(v) {
    if (typeof v === 'string') {
      if (v.trim() === '') return null;
      v = Number(v);
    }
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  function str(v) { return typeof v === 'string' && v !== '' ? v : null; }

  function tempText(c) {
    var n = num(c);
    return n === null || n < -60 || n > 120 ? DASH : n.toFixed(1) + ' °C';
  }

  // offsetText: how far a clock n seconds off is from MeshView's.
  function offsetText(n) {
    var a = Math.abs(n);
    if (a < 1) return 'in step with MeshView\'s clock';
    var amount;
    if (a < 60) amount = Math.round(a) + ' s';
    else if (a < 3600) amount = Math.round(a / 60) + ' min';
    else if (a < 172800) amount = Math.round(a / 3600) + ' h';
    else amount = Math.round(a / 86400) + ' days';
    return amount + (n < 0 ? ' behind' : ' ahead of') + ' MeshView\'s clock';
  }

  // Beyond this offset (s) a node's advert time is an RTC reset, a clock
  // not set: MeshView's rtcResetOutlierThresholdSec (clock_skew.go).
  var SKEW_UNSET_SEC = 86400;

  // skewText: how far the node's clock is from MeshView's, from its recent
  // median skew (advert time minus the time it was heard), with MeshView's
  // severity word when it is one. Two of MeshView's words are states, said
  // in words. no_clock: almost none of the recent adverts were within 1 h,
  // whatever the offset, so it is "not set" beyond SKEW_UNSET_SEC and "far
  // off" up to it; bimodal_clock: some recent adverts had
  // times far off.
  function skewText(sec, severity) {
    var n = num(sec);
    if (severity === 'no_clock') {
      if (n === null) return 'not set';
      return (Math.abs(n) > SKEW_UNSET_SEC ? 'not set (' : 'far off (') + offsetText(n) + ')';
    }
    if (n === null) return DASH;
    if (severity === 'bimodal_clock') return offsetText(n) + ' (unsteady: some recent adverts had times far off)';
    var sev = typeof severity === 'string' && /^[a-z_]{1,20}$/.test(severity) ? ' (' + severity.replace(/_/g, ' ') + ')' : '';
    return offsetText(n) + sev;
  }

  function coord(lat, lon) {
    var la = num(lat), lo = num(lon);
    if (la === null || lo === null || Math.abs(la) > 90 || Math.abs(lo) > 180 || (la === 0 && lo === 0)) return null;
    return la.toFixed(5) + ', ' + lo.toFixed(5);
  }

  // positionText: the node's own position, else MeshView's estimate from
  // its positioned neighbours.
  function positionText(node) {
    var own = coord(node.lat, node.lon);
    if (own) return own;
    var est = coord(node.estimated_lat, node.estimated_lon);
    return est ? est + ' (MeshView\'s estimate from its neighbours)' : DASH;
  }

  // firmwareText: the version the gateway last read from the node
  // (telemetry), and when.
  function firmwareText(D, telemetry, nowMs) {
    var f = telemetry && telemetry.firmware;
    var v = f && str(f.version);
    if (!v) return DASH;
    return Array.from(v).slice(0, MAX_VERSION).join('') + ', read ' + D.agoText(D.timeMs(f.at), nowMs);
  }

  // firmwareWarning: MeshSession's line for a version the gateway read that
  // is before 1.14.0, which cannot answer anything the console sends;
  // '' for any other, or without MeshSession (MS).
  function firmwareWarning(MS, telemetry) {
    var f = telemetry && telemetry.firmware;
    return f && MS && typeof MS.oldFirmwareText === 'function' ? MS.oldFirmwareText(f.version) : '';
  }

  // relayText: what MeshView saw the node relay. relay_active false only
  // means no packet relayed by it was seen in MeshView's window
  // (relay_window_hours), not that its forwarding is off.
  function relayText(node) {
    if (node.relay_active === false) {
      var h = num(node.relay_window_hours);
      return h !== null && h > 0 && h <= 8760 ? 'no relayed packets seen in ' + Math.round(h * 10) / 10 + ' h' :
        'no relayed packets seen recently';
    }
    var n = num(node.relay_count_24h);
    return node.relay_active === true && n !== null ? n + ' packets in 24 h' : DASH;
  }

  // readText: when the overview was read, on this device's clock; the
  // "… ago" texts are as of then.
  function readText(D, atMs) {
    var t = D.clockText(atMs);
    return t ? 'Read at ' + t + '.' : '';
  }

  // summaryRows: the node as [label, text] pairs.
  function summaryRows(D, node, skew, telemetry, nowMs) {
    return [
      ['Name', str(node.name) || DASH],
      ['Role', D.roleText(node.role)],
      ['Public key', D.pubKeyOk(node.public_key) ? node.public_key.toLowerCase() : DASH],
      ['Last heard', D.agoText(D.timeMs(node.last_heard || node.last_seen), nowMs)],
      ['First heard', D.agoText(D.timeMs(node.first_seen), nowMs)],
      ['Firmware', firmwareText(D, telemetry, nowMs)],
      ['Position', positionText(node)],
      ['Battery', D.batteryText(node.battery_mv)],
      ['Temperature', tempText(node.temperature_c)],
      ['Clock', skew ? skewText(skew.recentMedianSkewSec, skew.severity) : DASH],
      ['Relayed', relayText(node)],
    ];
  }

  // neighbourRows: MeshView's neighbours of the node, the most certain
  // (score) first, at most max of them; total counts them all.
  function neighbourRows(D, data, nowMs, max) {
    var list = data && Array.isArray(data.neighbors) ? data.neighbors.filter(function (n) { return n && typeof n === 'object'; }) : [];
    var sorted = list.slice().sort(function (a, b) { return (num(b.score) || 0) - (num(a.score) || 0); });
    return {
      total: list.length,
      rows: sorted.slice(0, max).map(function (n) {
        var name = str(n.name) || (str(n.prefix) ? n.prefix + '…' : DASH);
        return [n.ambiguous === true ? name + ' (ambiguous)' : name, D.roleText(n.role), D.snrText(n.avg_snr),
          D.agoText(D.timeMs(n.last_seen), nowMs)];
      }),
    };
  }

  function neighbourNote(total, shown) {
    if (shown < total) return 'The ' + shown + ' most certain of ' + total + ' neighbours.';
    return total === 1 ? '1 neighbour.' : total + ' neighbours, the most certain first.';
  }

  // observerRows: the observers that hear the node directly, in the
  // server's order (most packets first).
  function observerRows(D, data) {
    var list = data && Array.isArray(data.observers) ? data.observers.filter(function (o) { return o && typeof o === 'object'; }) : [];
    return list.map(function (o) {
      var n = num(o.packetCount);
      return [str(o.observer_name) || (str(o.observer_id) ? o.observer_id.slice(0, 8) + '…' : DASH), n === null ? DASH : String(n),
        D.snrText(o.avgSnr)];
    });
  }

  // typeText: a packet's payload type by the firmware's name (names: the
  // number to name map, MeshRemote.PAYLOAD_NAMES), else its number.
  function typeText(t, names) {
    var n = num(t);
    if (n === null || n < 0 || n > 15 || n !== Math.floor(n)) return 'Unknown type';
    return names && Object.prototype.hasOwnProperty.call(names, n) && str(names[n]) ? names[n] : 'Type ' + n;
  }

  // hopsText: how many hops a packet's path_json lists.
  function hopsText(pathJson) {
    if (typeof pathJson !== 'string') return DASH;
    var p;
    try { p = JSON.parse(pathJson); } catch (e) { return DASH; }
    return Array.isArray(p) ? String(p.length) : DASH;
  }

  // packetRows: MeshView's recent packets of the node (its health answer,
  // the newest first, without their observations), at most max, and total:
  // how many MeshView has for the node in its window (stats.totalPackets;
  // recentPackets stops at 20). A row: the type,
  // linked to the packet's page in MeshView at origin; when MeshView first
  // heard it; the observer MeshView keeps on it, and how often it was heard
  // in all; SNR; hops.
  function packetRows(D, doc, data, nowMs, max, origin, names) {
    var list = data && Array.isArray(data.recentPackets) ? data.recentPackets.filter(function (p) { return p && typeof p === 'object'; }) : [];
    var all = data && data.stats && typeof data.stats === 'object' ? num(data.stats.totalPackets) : null;
    return {
      total: all > list.length ? Math.round(all) : list.length,
      rows: list.slice(0, max).map(function (p) {
        var type = typeText(p.payload_type, names);
        var by = str(p.observer_name) || (str(p.observer_id) ? p.observer_id.slice(0, 8) + '…' : null);
        var n = num(p.observation_count);
        return [D.packetLink(doc, origin, p.hash, type) || type, D.agoText(D.timeMs(p.timestamp), nowMs),
          by ? by + (n !== null && n > 1 ? ' (heard ' + Math.round(n) + ' times)' : '') : DASH, D.snrText(p.snr), hopsText(p.path_json)];
      }),
    };
  }

  function packetNote(total, shown) {
    if (shown < total) return 'The ' + shown + ' newest of ' + total + ' packets MeshView has for this node.';
    return total === 1 ? '1 packet MeshView has for this node.' : total + ' packets MeshView has for this node, the newest first.';
  }

  // The node header's mark is worded again this often from the node's
  // last read, so it does not stand still.
  var HEARD_TICK_MS = 10000;
  // Every this many ticks (a minute) the node is read again for the mark,
  // while the page is shown: MeshView hears the node through its adverts
  // and relays, not through the console's replies, so on a tab one stays on
  // only a read can bring a newer time. One small read
  // a minute, through the reader's 30 s cache.
  var HEARD_READ_TICKS = 6;

  // mount(win, deps): deps.reader is the view kit's reader, deps.D the view
  // kit, deps.now() the time in ms, deps.meshViewOrigin MeshView's origin
  // for the link ('' for none), deps.setInterval and deps.clearInterval the
  // clock for the header's mark (without them the mark stays as read),
  // deps.MS MeshSession, for the line on firmware before 1.14.
  // Returns {show(pubKey), hide(), visible(on)}: visible tells it whether its
  // tab is shown, and it reads only then; any other tab picked reads
  // the node again for the mark, as does the mark's clock every minute.
  // The node header's mark: 'Heard … ago' from last_heard, else
  // last_seen; '' when the node or its time is not known.
  function heardText(D, node, nowMs) {
    if (!node || typeof node !== 'object') return '';
    var ago = D.agoText(D.timeMs(node.last_heard || node.last_seen), nowMs);
    return ago === 'time unknown' ? '' : 'Heard ' + ago;
  }

  function mount(win, deps) {
    var doc = win.document;
    var D = deps.D;
    // state: idle, loading or loaded; heardNode: the node read for the
    // header's mark; clock: the mark's interval while it has a time, ticks
    // its ticks since it started.
    var st = { pk: '', gen: 0, state: 'idle', visible: false, heardNode: null, clock: null, ticks: 0 };
    function $(id) { return doc.getElementById(id); }
    var section = $('console-overview');

    function status(t) {
      var e = $('console-overview-status');
      e.textContent = t || '';
      e.hidden = !t;
    }

    // heard: the node header's mark for node (null for none), worded now
    // and every HEARD_TICK_MS while there is a time to word.
    function heard(node) {
      st.heardNode = node;
      var t = wordHeard();
      if (t && st.clock === null && typeof deps.setInterval === 'function') {
        st.ticks = 0;
        st.clock = deps.setInterval(tick, HEARD_TICK_MS);
      }
      if (!t && st.clock !== null) {
        deps.clearInterval(st.clock);
        st.clock = null;
      }
    }

    // tick: the mark worded again, and every HEARD_READ_TICKS the node read
    // again, unless the page is hidden.
    function tick() {
      wordHeard();
      st.ticks++;
      if (st.ticks % HEARD_READ_TICKS === 0 && doc.hidden !== true) readHeard(st.pk);
    }

    // heardFrom: the mark from a read of the node. A read that failed (a
    // blip, a 429) keeps the last mark, which is still true; only MeshView
    // saying it has no such node takes it away.
    function heardFrom(r) {
      var node = nodeOf(r);
      if (node || r.status === 404) heard(node);
    }

    function wordHeard() {
      var t = heardText(D, st.heardNode, deps.now());
      var e = $('console-node-heard');
      if (e) {
        e.textContent = t;
        e.hidden = !t;
      }
      return t;
    }

    function nodeOf(r) { return part(r) && r.data.node && typeof r.data.node === 'object' ? r.data.node : null; }

    // readHeard: the chosen node's mark, from the node's read, which the
    // reader keeps for the overview's own read. A late answer for another
    // node is dropped.
    async function readHeard(pk) {
      var r = await read('/api/nodes/' + pk);
      if (st.pk !== pk) return;
      heardFrom(r);
    }

    function clear() {
      $('console-overview-body').replaceChildren();
      $('console-overview-link').replaceChildren();
      $('console-overview-read').textContent = '';
      status('');
    }

    // read: a part's answer; a read that throws counts as unreachable.
    function read(path) {
      return new Promise(function (resolve) { resolve(deps.reader.read(path)); }).catch(function () { return { status: 0, data: null }; });
    }

    function part(r) { return r.status === 200 && r.data && typeof r.data === 'object' ? r.data : null; }

    function scrolled(t) {
      var d = doc.createElement('div');
      d.className = 'console-data-scroll';
      d.replaceChildren(t);
      return d;
    }

    function render(pk, node, parts) {
      var now = deps.now();
      var items = [D.details(doc, summaryRows(D, node, part(parts[1]), part(parts[2]), now), 'console-data-details')];
      var old = firmwareWarning(deps.MS, part(parts[2]));
      if (old) {
        var warn = D.text(doc, 'p', old, 'console-warning');
        warn.setAttribute('data-testid', 'console-overview-firmware-old');
        items.push(warn);
      }
      items.push(D.text(doc, 'h3', 'Neighbours MeshView knows'));
      var nb = part(parts[0]);
      if (!nb) {
        items.push(D.text(doc, 'p', 'Could not be read.', 'console-note'));
      } else {
        var n = neighbourRows(D, nb, now, MAX_NEIGHBOURS);
        if (n.total === 0) {
          items.push(D.text(doc, 'p', 'None known yet.', 'console-note'));
        } else {
          items.push(D.text(doc, 'p', neighbourNote(n.total, n.rows.length), 'console-note'));
          items.push(scrolled(D.table(doc, ['Neighbour', 'Role', 'SNR', 'Last heard'], n.rows, 'console-data-table')));
        }
      }
      items.push(D.text(doc, 'h3', 'Observers that hear it directly'));
      var ob = part(parts[3]);
      var rows = ob ? observerRows(D, ob) : null;
      if (!rows) items.push(D.text(doc, 'p', 'Could not be read.', 'console-note'));
      else if (rows.length === 0) items.push(D.text(doc, 'p', 'None in MeshView\'s recent packets.', 'console-note'));
      else items.push(scrolled(D.table(doc, ['Observer', 'Packets', 'SNR'], rows, 'console-data-table')));
      items.push(D.text(doc, 'h3', 'Recent packets'));
      var he = part(parts[4]);
      var pr = he ? packetRows(D, doc, he, now, MAX_PACKETS, deps.meshViewOrigin, deps.payloadNames) : null;
      if (!pr) items.push(D.text(doc, 'p', 'Could not be read.', 'console-note'));
      else if (pr.rows.length === 0) items.push(D.text(doc, 'p', 'None in MeshView\'s data yet.', 'console-note'));
      else {
        items.push(D.text(doc, 'p', packetNote(pr.total, pr.rows.length), 'console-note'));
        items.push(scrolled(D.table(doc, ['Packet', 'When', 'Heard by', 'SNR', 'Hops'], pr.rows, 'console-data-table console-packets')));
      }
      $('console-overview-body').replaceChildren.apply($('console-overview-body'), items);
      $('console-overview-read').textContent = readText(D, now);
      var a = D.meshViewLink(doc, deps.meshViewOrigin, pk, 'Open in MeshView');
      if (a) $('console-overview-link').replaceChildren(a);
      else $('console-overview-link').replaceChildren();
    }

    async function load() {
      var gen = ++st.gen;
      var pk = st.pk;
      st.state = 'loading';
      status('Reading MeshView\'s data…');
      var base = '/api/nodes/' + pk;
      var got = await Promise.all([read(base), read(base + '/neighbors'), read(base + '/clock-skew'),
        read('/api/gateway/telemetry/' + pk), read('/api/console/nodes/' + pk + '/direct-observers'), read(base + '/health')]);
      if (gen !== st.gen) return;
      var r = got[0];
      var node = nodeOf(r);
      heardFrom(r);
      if (!node) {
        st.state = 'idle';
        clear();
        // A 401 is the reader's: the console signs out.
        if (r.status !== 401) status(r.status === 404 ? 'MeshView has no data for this node yet.' : UNREAD);
        return;
      }
      st.state = 'loaded';
      status('');
      render(pk, node, got.slice(1));
    }

    // It reads only while its tab is shown, as it read only while
    // its fold was open: nothing is fetched for a tab nobody looks at.
    function maybeLoad() {
      if (st.visible && st.pk && st.state === 'idle') load();
    }

    // Each tab picked comes here. The overview reads when its tab
    // is shown; otherwise the node is read again for the header's mark,
    // through the reader's 30 s cache.
    function visible(on) {
      st.visible = on === true;
      if (st.visible && st.pk && st.state === 'idle') load();
      else if (st.pk) readHeard(st.pk);
    }
    // Back from the background: the node is read at once, so the mark is
    // not hours old for up to a minute when someone looks; nothing is read
    // while the page is hidden.
    doc.addEventListener('visibilitychange', function () {
      if (doc.hidden !== true && st.pk) readHeard(st.pk);
    });
    $('console-overview-refresh').addEventListener('click', function () {
      deps.reader.clear();
      st.state = 'idle';
      maybeLoad();
    });

    function hide() {
      st.gen++;
      st.pk = '';
      st.state = 'idle';
      clear();
      heard(null);
      section.hidden = true;
    }

    function show(pk) {
      if (!D.pubKeyOk(pk)) {
        hide();
        return;
      }
      section.hidden = false;
      if (pk === st.pk) return;
      st.gen++;
      st.pk = pk;
      st.state = 'idle';
      clear();
      heard(null);
      readHeard(pk);
      maybeLoad();
    }

    return { show: show, hide: hide, visible: visible };
  }

  var api = {
    MAX_NEIGHBOURS: MAX_NEIGHBOURS, HEARD_TICK_MS: HEARD_TICK_MS, HEARD_READ_TICKS: HEARD_READ_TICKS,
    tempText: tempText, skewText: skewText, SKEW_UNSET_SEC: SKEW_UNSET_SEC, packetRows: packetRows, packetNote: packetNote, MAX_PACKETS: MAX_PACKETS, positionText: positionText, firmwareText: firmwareText, firmwareWarning: firmwareWarning, relayText: relayText, readText: readText,
    heardText: heardText, summaryRows: summaryRows, neighbourRows: neighbourRows, neighbourNote: neighbourNote, observerRows: observerRows, mount: mount,
  };
  if (typeof window !== 'undefined') {
    window.MVOverview = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
