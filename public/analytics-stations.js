/* === CoreScope — analytics-stations.js (#1017 M7) ===
 * The Analytics "Hardware" and "Power cut" tabs, from one cached answer of
 * GET /api/analytics/stations.
 *
 *   Hardware   ESP32 / nRF52 / other by role, then by device, for the
 *              approved station claims and the observers, kept apart.
 *   Power cut  which approved stations keep running when the mains fails:
 *              classes from the owner's power sources only, no runtime.
 *
 * The view models (hardwareView, powerView, segments) are pure and tested
 * in Node (test-issue-1017-m7-analytics-stations.js); render() only turns
 * them into elements with textContent, never HTML from data. Colours are
 * CSS variables (--hw-*, --power-*) mapped in the customizer. */
(function (root) {
  'use strict';

  var TABS = ['hardware', 'power'];

  var GROUPS = [
    { key: 'esp', label: 'ESP32', cssVar: '--hw-esp' },
    { key: 'nrf', label: 'nRF52', cssVar: '--hw-nrf' },
    { key: 'other', label: 'Other', cssVar: '--hw-other' },
    { key: 'unknown', label: 'Not given', cssVar: '--hw-unknown' },
  ];

  var CLASSES = [
    { key: 'independent', field: 'independent', label: 'Independent', hint: 'Solar and battery', cssVar: '--power-independent' },
    { key: 'rides-through', field: 'ridesThrough', label: 'Rides through', hint: 'Mains and battery', cssVar: '--power-rides-through' },
    { key: 'battery-only', field: 'batteryOnly', label: 'Battery only', hint: 'Battery, no mains or solar', cssVar: '--power-battery-only' },
    { key: 'daylight-only', field: 'daylightOnly', label: 'Daylight only', hint: 'Solar without a battery', cssVar: '--power-daylight-only' },
    { key: 'goes-down', field: 'goesDown', label: 'Goes down', hint: 'Mains only', cssVar: '--power-goes-down' },
    { key: 'unknown', field: 'unknown', label: 'Unknown', hint: 'No power sources given', cssVar: '--power-unknown' },
  ];

  var ROLE_PLURAL = { repeater: 'Repeaters', room: 'Room servers', companion: 'Companions', sensor: 'Sensors' };
  var ROLE_ONE = { repeater: 'Repeater', room: 'Room server', companion: 'Companion', sensor: 'Sensor', unknown: 'Unknown role' };

  var SOURCES = {
    claims: {
      title: 'Owner-confirmed stations',
      note: 'The hardware owners gave in approved station claims.',
      unknownLabel: 'Not given', unknownRole: 'Unknown role',
    },
    observers: {
      title: 'Observers',
      note: 'The model each observer reports, matched to the MeshCore device list. Counted apart from the claims: a node can be in both.',
      unknownLabel: 'Model not in the list', unknownRole: 'Not a known node',
    },
  };

  function count(v) { return typeof v === 'number' && isFinite(v) && v > 0 ? Math.floor(v) : 0; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function list(v) { return Array.isArray(v) ? v : []; }

  function sourceInfo(kind) { return SOURCES[kind] || SOURCES.claims; }

  // segments are the non-zero parts of a bar, in defs order; pct sums to 100.
  function segments(counts, defs, field) {
    var c = counts || {};
    var parts = [];
    var total = 0;
    defs.forEach(function (d) {
      var n = count(c[field ? d.field : d.key]);
      if (n) { parts.push({ key: d.key, label: d.label, count: n, cssVar: d.cssVar }); total += n; }
    });
    parts.forEach(function (p) { p.pct = Math.round(p.count / total * 10000) / 100; });
    return parts;
  }

  function roleLabel(role, kind) {
    if (role === 'unknown') return sourceInfo(kind).unknownRole;
    return ROLE_PLURAL[role] || str(role);
  }

  function groupsFor(kind) {
    var unk = sourceInfo(kind).unknownLabel;
    return GROUPS.map(function (g) { return g.key === 'unknown' ? { key: g.key, label: unk, cssVar: g.cssVar } : g; });
  }

  function groupOf(key) {
    for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i].key === key) return GROUPS[i];
    return GROUPS[2];
  }

  // hardwareView is one source's rows: roles with bar segments and a counts
  // line, then the devices.
  function hardwareView(src, kind) {
    var s = src && typeof src === 'object' ? src : {};
    var defs = groupsFor(kind);
    var roles = list(s.byRole).filter(function (r) { return r && count(r.total); }).map(function (r) {
      var segs = segments(r, defs);
      return {
        role: str(r.role), label: roleLabel(str(r.role), kind), total: count(r.total), segs: segs,
        text: segs.map(function (p) { return p.label + ' ' + p.count; }).join(' · '),
      };
    });
    var devices = list(s.devices).filter(function (d) { return d && count(d.count) && str(d.key); }).map(function (d) {
      var g = groupOf(d.group);
      return { key: d.key, name: str(d.name) || d.key, groupLabel: g.label, cssVar: g.cssVar, count: count(d.count) };
    });
    var total = count(s.total);
    return { total: total, empty: !roles.length, roles: roles, devices: devices };
  }

  function fmtUnit(v, unit) {
    // As the station card: AntennaClaims.fmtAmount, no trailing ".0".
    return typeof v === 'number' && isFinite(v) && v > 0 ? root.AntennaClaims.fmtAmount(v) + ' ' + unit : '—';
  }

  function classOf(key) {
    for (var i = 0; i < CLASSES.length; i++) if (CLASSES[i].key === key) return CLASSES[i];
    return CLASSES[CLASSES.length - 1];
  }

  // powerView is the classes in total and by role, and the station list.
  function powerView(p) {
    var s = p && typeof p === 'object' ? p : {};
    var totals = CLASSES.map(function (c) {
      return { key: c.key, label: c.label, hint: c.hint, cssVar: c.cssVar, count: count((s.totals || {})[c.field]) };
    });
    var roles = list(s.byRole).filter(Boolean).map(function (r) {
      var segs = segments(r, CLASSES, true);
      return { role: str(r.role), label: roleLabel(str(r.role), 'claims'), segs: segs,
        total: segs.reduce(function (a, x) { return a + x.count; }, 0) };
    }).filter(function (r) { return r.total; });
    var stations = list(s.stations).filter(function (x) { return x && str(x.pubkey); }).map(function (x) {
      var c = classOf(x.class);
      return {
        name: str(x.name) || x.pubkey.slice(0, 8),
        href: '#/nodes/' + encodeURIComponent(x.pubkey),
        roleLabel: ROLE_ONE[x.role] || str(x.role),
        classKey: c.key, classLabel: c.label, cssVar: c.cssVar,
        battery: fmtUnit(x.batteryWh, 'Wh'), solar: fmtUnit(x.solarW, 'W'),
      };
    });
    var total = count(s.total);
    return {
      total: total, empty: !total, totals: totals, bar: segments(s.totals, CLASSES, true), roles: roles, stations: stations,
      truncatedNote: s.truncated === true ? 'Showing the first ' + stations.length + ' of ' + total + ' stations.' : '',
    };
  }

  // ── DOM (browser only) ────────────────────────────────────────────────

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function bar(segs, label) {
    var b = h('div', 'st-an-bar');
    b.setAttribute('role', 'img');
    b.setAttribute('aria-label', label + ': ' + segs.map(function (s) { return s.label + ' ' + s.count; }).join(', '));
    segs.forEach(function (s) {
      var seg = h('span', 'st-an-seg');
      seg.dataset.key = s.key;
      seg.style.width = s.pct + '%';
      seg.style.background = 'var(' + s.cssVar + ')';
      seg.title = s.label + ': ' + s.count;
      b.appendChild(seg);
    });
    return b;
  }

  function legend(defs) {
    var l = h('ul', 'st-an-legend');
    defs.forEach(function (d) {
      var li = h('li', 'st-an-chip');
      li.dataset.key = d.key;
      var sw = h('span', 'st-an-swatch');
      sw.style.background = 'var(' + d.cssVar + ')';
      li.appendChild(sw);
      li.appendChild(document.createTextNode(d.count != null ? d.label + ' ' + d.count : d.label));
      if (d.hint) li.appendChild(h('span', 'st-an-hint', d.hint));
      l.appendChild(li);
    });
    return l;
  }

  function roleRows(roles) {
    var wrap = h('div', 'st-an-roles');
    roles.forEach(function (r) {
      var row = h('div', 'st-an-row');
      row.dataset.role = r.role;
      var head = h('div', 'st-an-row-head');
      head.appendChild(h('span', 'st-an-role', r.label));
      head.appendChild(h('span', 'st-an-n', String(r.total)));
      row.appendChild(head);
      row.appendChild(bar(r.segs, r.label));
      if (r.text != null) row.appendChild(h('div', 'st-an-counts', r.text));
      wrap.appendChild(row);
    });
    return wrap;
  }

  function hardwareSection(src, kind) {
    var info = sourceInfo(kind);
    var v = hardwareView(src, kind);
    var sec = h('section', 'analytics-card st-an-src');
    sec.dataset.src = kind;
    var title = h('h3', 'st-an-title', info.title + ' ');
    title.appendChild(h('span', 'st-an-total', String(v.total)));
    sec.appendChild(title);
    sec.appendChild(h('p', 'st-an-note', info.note));
    if (v.empty) {
      sec.appendChild(h('p', 'st-an-empty', kind === 'claims' ? 'No approved station claims give hardware yet.' : 'No observers yet.'));
      return sec;
    }
    sec.appendChild(legend(groupsFor(kind)));
    sec.appendChild(roleRows(v.roles));
    if (v.devices.length) {
      sec.appendChild(h('h4', 'st-an-sub', 'By device'));
      var t = h('table', 'st-an-devices');
      var head = t.createTHead().insertRow();
      ['Device', 'Chip', 'Count'].forEach(function (x) { var th = h('th', null, x); th.scope = 'col'; head.appendChild(th); });
      var body = t.createTBody();
      v.devices.forEach(function (d) {
        var tr = body.insertRow();
        tr.dataset.key = d.key;
        tr.appendChild(h('td', 'st-an-dev', d.name));
        var chip = h('td', 'st-an-group');
        var sw = h('span', 'st-an-swatch');
        sw.style.background = 'var(' + d.cssVar + ')';
        chip.appendChild(sw);
        chip.appendChild(document.createTextNode(d.groupLabel));
        tr.appendChild(chip);
        tr.appendChild(h('td', 'st-an-num', String(d.count)));
      });
      sec.appendChild(t);
    }
    return sec;
  }

  function renderHardware(el, d) {
    var wrap = h('div', 'st-an');
    wrap.dataset.stTab = 'hardware';
    wrap.appendChild(h('p', 'st-an-intro', 'What the network runs on: ESP32 boards (WiFi, often observers) and nRF52 boards (low power, often solar repeaters), by role and by device. Hidden nodes are not counted.'));
    wrap.appendChild(hardwareSection(d && d.hardware && d.hardware.claims, 'claims'));
    wrap.appendChild(hardwareSection(d && d.hardware && d.hardware.observers, 'observers'));
    el.appendChild(wrap);
  }

  function renderPower(el, d) {
    var v = powerView(d && d.power);
    var wrap = h('div', 'st-an');
    wrap.dataset.stTab = 'power';
    wrap.appendChild(h('p', 'st-an-intro', 'Which owner-confirmed stations keep running when the mains fails, from the power sources the owner gave. Classes only: CoreScope measures no consumption, so there is no runtime estimate. Hidden nodes are not counted.'));
    var sec = h('section', 'analytics-card st-an-src');
    sec.dataset.src = 'power';
    var title = h('h3', 'st-an-title', 'Stations ');
    title.appendChild(h('span', 'st-an-total', String(v.total)));
    sec.appendChild(title);
    if (v.empty) {
      sec.appendChild(h('p', 'st-an-empty', 'No approved station claims yet.'));
      wrap.appendChild(sec);
      el.appendChild(wrap);
      return;
    }
    sec.appendChild(legend(v.totals));
    sec.appendChild(bar(v.bar, 'All stations'));
    sec.appendChild(h('h4', 'st-an-sub', 'By role'));
    sec.appendChild(roleRows(v.roles.map(function (r) { return { role: r.role, label: r.label, total: r.total, segs: r.segs, text: r.segs.map(function (p) { return p.label + ' ' + p.count; }).join(' · ') }; })));
    sec.appendChild(h('h4', 'st-an-sub', 'Stations'));
    var t = h('table', 'st-an-stations');
    var head = t.createTHead().insertRow();
    ['Station', 'Class', 'Battery', 'Solar'].forEach(function (x) { var th = h('th', null, x); th.scope = 'col'; head.appendChild(th); });
    var body = t.createTBody();
    v.stations.forEach(function (s) {
      var tr = body.insertRow();
      tr.dataset.class = s.classKey;
      var name = h('td', 'st-an-dev');
      var a = h('a', null, s.name);
      a.href = s.href;
      name.appendChild(a);
      if (s.roleLabel) name.appendChild(h('span', 'st-an-hint', s.roleLabel));
      tr.appendChild(name);
      var cls = h('td', 'st-an-group');
      var sw = h('span', 'st-an-swatch');
      sw.style.background = 'var(' + s.cssVar + ')';
      cls.appendChild(sw);
      cls.appendChild(document.createTextNode(s.classLabel));
      tr.appendChild(cls);
      tr.appendChild(h('td', 'st-an-num', s.battery));
      tr.appendChild(h('td', 'st-an-num', s.solar));
    });
    sec.appendChild(t);
    if (v.truncatedNote) sec.appendChild(h('p', 'st-an-note', v.truncatedNote));
    wrap.appendChild(sec);
    el.appendChild(wrap);
  }

  // render draws tab ('hardware' | 'power') into el from fetchJSON(path),
  // the app's cached api() in the page. An answer that arrives after the
  // user left the tab (current() false) is dropped.
  function render(el, tab, fetchJSON, current) {
    var live = function () { return el.isConnected && (!current || current()); };
    el.textContent = '';
    el.appendChild(h('div', 'text-center text-muted st-an-loading', 'Loading…'));
    return Promise.resolve().then(function () { return fetchJSON('/analytics/stations', { ttl: 30000 }); }).then(function (d) {
      if (!live()) return;
      el.textContent = '';
      if (tab === 'power') renderPower(el, d); else renderHardware(el, d);
    }, function () {
      if (!live()) return;
      el.textContent = '';
      var box = h('div', 'text-center text-muted st-an-error', 'Could not load the station analytics.');
      el.appendChild(box);
      // #2038: a failed load can be tried again.
      if (root.RetryNotice) root.RetryNotice.showIn(box, el, 'Could not load the station analytics.', function () { return render(el, tab, fetchJSON, current); });
    });
  }

  root.AnalyticsStations = {
    TABS: TABS, GROUPS: GROUPS, CLASSES: CLASSES,
    segments: segments, sourceInfo: sourceInfo, hardwareView: hardwareView, powerView: powerView,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
