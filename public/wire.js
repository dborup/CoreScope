/* MeshView Wire — the read-only news feed (#1806 PR A; status line, wall
 * display and LIFTED: PR B). */
'use strict';

(function (root) {
  var KINDS = ['new', 'back', 'role', 'lifted'];
  var LABEL = { new: 'New', back: 'Back', role: 'Role', lifted: 'Lifted' };
  var ROLES = { repeater: 'repeater', room: 'room server', sensor: 'sensor' };
  var POLL_MS = 60000;
  var REQUEST_MS = 10000;
  var MAX_LINES = 500;
  var PULSE_MS = 1000;
  var STATS_TTL_MS = 15000;
  var mount = null;

  function isKommune(code) { return typeof code === 'string' && /^\d{4}$/.test(code); }

  function parseState(hash) {
    var sep = hash.indexOf('?');
    var p = new URLSearchParams(sep === -1 ? '' : hash.slice(sep + 1));
    var kinds = (p.get('kinds') || '').split(',');
    if (kinds.some(function (kind) { return KINDS.indexOf(kind) === -1; })) kinds = KINDS;
    return {
      window: p.get('window') === '7d' ? '7d' : '24h',
      kommune: isKommune(p.get('kommune')) ? p.get('kommune') : '',
      kinds: KINDS.filter(function (kind) { return kinds.indexOf(kind) !== -1; }),
      big: p.get('big') === '1',
      wall: p.get('wall') === '1',
    };
  }

  function query(state) {
    var p = new URLSearchParams();
    p.set('window', state.window);
    if (state.kommune) p.set('kommune', state.kommune);
    p.set('kinds', state.kinds.join(','));
    if (state.big) p.set('big', '1');
    return p;
  }

  function stateHash(state) {
    var p = query(state);
    if (state.window === '24h') p.delete('window');
    if (state.kinds.length === KINDS.length) p.delete('kinds');
    if (state.wall) p.set('wall', '1'); // the page's, never the server's
    return '#/wire' + (p.toString() ? '?' + p.toString() : '');
  }

  // Filters off their default, for the phone's "Filters · n" button.
  function filterCount(state) {
    return (state.window !== '24h' ? 1 : 0) + (state.kommune ? 1 : 0) +
      (state.kinds.length !== KINDS.length ? 1 : 0) + (state.big ? 1 : 0);
  }

  function describe(event, state, now) {
    if (!event || KINDS.indexOf(event.kind) === -1 || typeof event.id !== 'string' ||
        !event.id || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) return null;
    var kind = event.kind;
    var text, href;
    if (kind === 'lifted') return describeLifted(event, now);
    if (Number.isInteger(event.count) && event.count > 5) {
      var words = kind === 'new' ? ' nodes heard for the first time' :
        kind === 'back' ? ' nodes are back' : ' nodes changed role';
      text = event.count + words;
      if (isKommune(event.kommune)) {
        href = '#/analytics?tab=dagi-areas&kommune=' + event.kommune;
      } else {
        text += ' (kommune unknown)';
        href = stateHash({ window: state.window, kinds: [kind], kommune: '', big: state.big });
      }
    } else {
      if (typeof event.publicKey !== 'string' || !/^[0-9a-f]{64}$/i.test(event.publicKey)) return null;
      var name = typeof event.name === 'string' ? event.name : '';
      if (root && typeof root.stripDirectionMarks === 'function') name = root.stripDirectionMarks(name);
      name = name.trim();
      name = name || event.publicKey.slice(0, 8) + '…';
      href = '#/nodes/' + event.publicKey.toLowerCase();
      if (kind === 'role') {
        if (!Object.prototype.hasOwnProperty.call(ROLES, event.role)) return null;
        text = name + ' is now a ' + ROLES[event.role];
      } else if (kind === 'back') {
        text = name + ' is back';
        if (Number.isInteger(event.awayDays) && event.awayDays >= 0) {
          text += ' after ' + event.awayDays + (event.awayDays === 1 ? ' day' : ' days');
        }
      } else {
        text = name + ' heard for the first time';
      }
    }
    return { id: event.id, at: event.at, kind: kind, big: event.big === true, text: text, href: href };
  }

  // LIFTED is about the whole network: no node, always big, and a link to
  // its opening on the Propagation tab (popen is the opening's first hour).
  // The tab's 7-day window starts 167 hours before the running hour; an
  // opening that started earlier would be clipped there, so it opens the
  // 30-day window.
  var HOUR_MS = 3600000;
  function describeLifted(event, now) {
    var n = event.links;
    if (!Number.isInteger(n) || n < 1) return null;
    var since = typeof event.since === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}/.test(event.since) ? Date.parse(event.since) : NaN;
    var href = '#/analytics?tab=propagation';
    if (Number.isFinite(since)) {
      var firstHour = (Math.floor((now == null ? Date.now() : now) / HOUR_MS) - 167) * HOUR_MS;
      href += (since < firstHour ? '&pwin=30d' : '&pwin=7d') + '&popen=' + event.since.slice(0, 13);
    }
    return {
      id: event.id, at: event.at, kind: 'lifted', big: true,
      text: 'Lifted conditions: ' + n + (n === 1 ? ' unusually long link' : ' unusually long links'),
      href: href,
    };
  }

  function count(n, one, many) {
    return Number.isInteger(n) && n >= 0 ? n.toLocaleString('en') + ' ' + (n === 1 ? one : many) : '— ' + many;
  }

  function ago(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + ' s ago';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    return Math.floor(s / 3600) + ' h ago';
  }

  // The status line: /api/stats (the cache the navigation already reads)
  // and the time of the last packet on the socket. It is redrawn once a
  // second, never per packet. short is the phone's form beside the title.
  // packetsLastHour counts rows in observations: a packet heard by 25
  // observers counts 25 times, so the line says receptions (#1863). The
  // phone's form must fit beside the title (360 px, real numbers): it says
  // rx and leaves the observers out, as "obs" reads as both observers and
  // observations.
  function pulseText(stats, lastPacket, now, short) {
    stats = stats || {};
    var heard = Number.isFinite(lastPacket);
    if (short) {
      return count(stats.packetsLastHour, 'rx/h', 'rx/h') + ' · ' + (heard ? ago(now - lastPacket) : 'no packet yet');
    }
    return count(stats.packetsLastHour, 'reception', 'receptions') + ' last hour · ' +
      count(stats.totalObservers, 'observer', 'observers') + ' · ' +
      (heard ? 'last packet ' + ago(now - lastPacket) : 'waiting for a packet');
  }

  // A line is new when its id is not shown. A LIFTED line can also turn up
  // late although it is old news (#1806 F1): when an opening takes another's
  // place it is older than the newest line shown, and when the server's
  // history walk has just ended (walked) every LIFTED line is history. The
  // other kinds may be older than the newest line and still be new: a role
  // line comes half an hour after its time, a group at its quarter's start.
  // A LIFTED line's time is the end of its opening's second lifted hour, so
  // fresh news has the running hour's start as its time, and lines from
  // later in that hour may already be shown (#1863). It is old only when it
  // is also before the running hour. asOf is the server's time of the
  // answer (ms), so the page and the tone (wire-sound.js) judge alike;
  // without one no LIFTED line is ruled old by its time.
  // held: the lines held back while the reader is scrolled up or paused.
  // With the lines shown they are the last answer, the tone's baseline, so
  // their times count as the newest line too (#1863). A held line was new
  // when it came and stays new until it is shown.
  function isNew(previous, walked, asOf, held) {
    var known = new Set(), waiting = new Set(), newest = -Infinity;
    var runningHour = Math.floor(asOf / HOUR_MS) * HOUR_MS;
    function seen(line) {
      var at = Date.parse(line.at);
      if (at > newest) newest = at;
    }
    previous.forEach(function (line) { known.add(line.id); seen(line); });
    (held || []).forEach(function (line) { waiting.add(line.id); seen(line); });
    return function (line) {
      if (known.has(line.id)) return false;
      if (waiting.has(line.id) || line.kind !== 'lifted') return true;
      var at = Date.parse(line.at);
      return !(walked || (at < newest && at < runningHour));
    };
  }

  function arrivals(previous, lines, walked, asOf, held) { return lines.filter(isNew(previous, walked, asOf, held)); }

  // Freezing arrivals must not freeze removals or changes to visible labels.
  function splitSnapshot(previous, snapshot, hold, walked, asOf, held) {
    if (!hold) return { visible: snapshot, waiting: [] };
    var fresh = isNew(previous, walked, asOf, held);
    var visible = [], waiting = [];
    snapshot.forEach(function (line) { (fresh(line) ? waiting : visible).push(line); });
    return { visible: visible, waiting: waiting };
  }

  // While the server's history walk runs it cannot judge LIFTED yet
  // (liftedPending): keep the LIFTED lines already shown, in time order.
  function keepLifted(previous, snapshot, pending) {
    if (!pending) return snapshot;
    var ids = new Set(snapshot.map(function (line) { return line.id; }));
    var kept = previous.filter(function (line) { return line.kind === 'lifted' && !ids.has(line.id); });
    if (!kept.length) return snapshot;
    return snapshot.concat(kept).sort(function (x, y) { return Date.parse(x.at) - Date.parse(y.at); });
  }

  function element(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function button(text, fn) {
    var node = element('button', 'wire-button', text);
    node.type = 'button';
    node.addEventListener('click', fn);
    return node;
  }

  function labelled(parent, text, control) {
    var label = element('label', 'wire-option');
    label.append(control, element('span', '', text));
    parent.appendChild(label);
    return label;
  }

  function selectOption(select, value, text) {
    var option = element('option', '', text);
    option.value = value;
    select.appendChild(option);
  }

  function timeLabel(at, full) {
    var when = new Date(at);
    return full ? when.toLocaleString() : when.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

  function setStatus(v, message, retry, longer) {
    setText(v.status, message);
    if (!retry && document.activeElement === v.retry) v.status.focus({ preventScroll: true });
    v.retry.hidden = !retry;
    v.longer.hidden = !longer;
    v.longer.href = stateHash(Object.assign({}, v.state, { window: '7d' }));
  }

  function isAtEnd(v) {
    return v.scroller.scrollHeight - v.scroller.scrollTop - v.scroller.clientHeight <= 8;
  }

  // Keep the newest line in view. A later scroll event that finds the
  // same position means the layout moved under the reader, not the reader.
  function followEnd(v) {
    v.scroller.scrollTop = v.scroller.scrollHeight;
    v.pinned = true;
    v.autoTop = v.scroller.scrollTop;
  }

  function mountLine() {
    var row = element('li', 'wire-row');
    var link = element('a', 'wire-line');
    var time = element('time');
    var badge = element('span', 'wire-kind');
    var message = element('span', 'wire-message');
    link.append(time, badge, message);
    row.appendChild(link);
    return { row: row, link: link, time: time, badge: badge, message: message, line: null };
  }

  function patchLine(item, line) {
    var prev = item.line;
    if (!prev || prev.at !== line.at) {
      item.time.dateTime = line.at;
      item.time.textContent = timeLabel(line.at, false);
      item.time.title = timeLabel(line.at, true);
    }
    if (!prev || prev.kind !== line.kind || prev.big !== line.big) {
      item.badge.textContent = LABEL[line.kind] + (line.big ? ' · Big' : '');
      item.row.classList.toggle('wire-big', line.big);
    }
    if (!prev || prev.text !== line.text) item.message.textContent = line.text;
    if (!prev || prev.href !== line.href) item.link.href = line.href;
    item.line = line;
  }

  // Keep only opaque IDs and geometry across failures. A removed anchor
  // can fall back to the next surviving row without retaining any labels.
  function readingPosition(v) {
    var top = v.scroller.getBoundingClientRect().top;
    return v.visible.map(function (line) {
      var rect = v.rows.get(line.id).row.getBoundingClientRect();
      return { id: line.id, offset: rect.bottom > top ? rect.top - top : null };
    });
  }

  function patchList(v, lines, follow, position) {
    var keep = new Set(lines.map(function (line) { return line.id; }));
    var anchor = follow || !lines.length ? null : (position || readingPosition(v)).find(function (line) {
      return line.offset !== null && keep.has(line.id);
    });
    var focused = document.activeElement;
    var hadFocus = v.list.contains(focused);
    v.rows.forEach(function (item, id) {
      if (!keep.has(id)) { item.row.remove(); v.rows.delete(id); }
    });
    var cursor = v.list.firstElementChild;
    lines.forEach(function (line) {
      var item = v.rows.get(line.id);
      if (!item) { item = mountLine(); v.rows.set(line.id, item); }
      patchLine(item, line);
      if (item.row !== cursor) v.list.insertBefore(item.row, cursor);
      cursor = item.row.nextElementSibling;
    });
    v.visible = lines;
    if (hadFocus && document.activeElement !== focused) {
      (focused.isConnected ? focused : v.scroller).focus({ preventScroll: true });
    }
    if (follow) followEnd(v);
    else if (anchor) v.scroller.scrollTop += v.rows.get(anchor.id).row.getBoundingClientRect().top - v.scroller.getBoundingClientRect().top - anchor.offset;
  }

  function draw(v, force) {
    var recovery = v.recovery;
    v.recovery = null;
    var previous = recovery ? recovery.position : v.visible;
    var scrolledAway = recovery ? recovery.away : (v.visible.length ? !isAtEnd(v) : v.holding);
    var hold = !v.seedSnapshot && (v.paused || (!force && scrolledAway));
    v.seedSnapshot = false;
    var held = recovery ? [] : v.waiting;
    var next = splitSnapshot(previous, v.snapshot, hold, v.walked, v.asOf, held);
    var arriving = arrivals(previous, next.visible, v.walked, v.asOf, held);
    v.waiting = next.waiting;
    v.holding = hold && next.waiting.length > 0;
    if (!next.waiting.length && document.activeElement === v.arrivals) v.scroller.focus({ preventScroll: true });
    v.arrivals.hidden = !next.waiting.length || v.paused;
    if (next.waiting.length) setText(v.arrivals, next.waiting.length + (next.waiting.length === 1 ? ' new line' : ' new lines'));
    if (v.snapshot.length) {
      setText(v.status, v.paused && !next.visible.length && next.waiting.length ? 'New lines are waiting' : '');
    }
    patchList(v, next.visible, !hold, recovery && recovery.position);
    if (v.announce.checked && v.hasHistory && arriving.length) {
      v.announcement.textContent = arriving.slice(0, 5).map(function (line) { return line.text; }).join('. ') +
        (arriving.length > 5 ? '. And ' + (arriving.length - 5) + ' more new lines.' : '');
    } else setText(v.announcement, '');
  }

  function clearLines(v) {
    v.recovery = null;
    v.snapshot = [];
    v.lifted = [];
    v.waiting = [];
    patchList(v, [], false);
    if (document.activeElement === v.arrivals) v.scroller.focus({ preventScroll: true });
    v.arrivals.hidden = true;
    v.announcement.textContent = '';
    v.truncated.hidden = true;
    v.hasHistory = false;
    v.holding = false;
  }

  function stopTimer(v) { clearTimeout(v.timer); v.timer = null; }

  function writeState(v) {
    var hash = stateHash(v.state);
    if (root.location.hash === hash) return;
    try { root.history.replaceState(root.history.state, '', hash); } catch (_) { /* Safari throttles replaceState */ }
  }

  function syncControls(v) {
    v.window.value = v.state.window;
    v.big.checked = v.state.big;
    v.kind.forEach(function (input, i) { input.checked = v.state.kinds.indexOf(KINDS[i]) !== -1; });
    if (v.state.kommune && !Array.from(v.kommune.options).some(function (o) { return o.value === v.state.kommune; })) {
      selectOption(v.kommune, v.state.kommune, v.state.kommune);
    }
    v.kommune.value = v.state.kommune;
    var n = filterCount(v.state);
    setText(v.filtersToggle, n ? 'Filters · ' + n : 'Filters');
    applyWall(v);
  }

  // The phone's form in words, for a screen reader: "rx/h" is not spoken well.
  function pulseSpoken(stats, lastPacket, now) {
    return count((stats || {}).packetsLastHour, 'reception', 'receptions') + ' last hour, ' +
      (Number.isFinite(lastPacket) ? 'last packet ' + ago(now - lastPacket) : 'no packet yet');
  }

  function renderPulse(v) {
    var now = Date.now();
    setText(v.pulseLong, pulseText(v.stats, v.lastPacket, now));
    setText(v.pulseShort, pulseText(v.stats, v.lastPacket, now, true));
    setText(v.pulseSpoken, pulseSpoken(v.stats, v.lastPacket, now));
  }

  // #1908: the dot beside the status line (wire.css) is green only while
  // the news comes in: the last answer arrived, the socket is open and the
  // reader has not paused.
  function setLive(v) {
    v.pulse.dataset.state = v.paused ? 'paused' : v.live && !v.socketDown ? 'live' : 'lost';
  }

  function stopPulse(v) { clearInterval(v.pulseTimer); v.pulseTimer = null; }

  function startPulse(v) {
    stopPulse(v);
    if (document.hidden) return;
    renderPulse(v);
    v.pulseTimer = setInterval(function () { renderPulse(v); }, PULSE_MS);
  }

  // Shares the navigation's /api/stats cache: no extra request per reader
  // in most minutes, and none per packet.
  function refreshStats(v) {
    if (typeof root.api !== 'function') return;
    root.api('/stats', { ttl: STATS_TTL_MS, retry503: false }).then(function (stats) {
      if (mount !== v || !stats) return;
      v.stats = stats;
      renderPulse(v);
    }, function () { /* the line keeps the last numbers */ });
  }

  // The screen stays on in wall display where the browser allows it (a
  // secure context). The browser drops the lock when the page is hidden;
  // it is taken again when the page is shown.
  function wakeLock(v, on) {
    var wl = root.navigator && root.navigator.wakeLock;
    if (!on) {
      var held = v.lock;
      v.lock = null;
      if (held) Promise.resolve().then(function () { return held.release(); }).catch(function () {});
      return;
    }
    if (v.lock || v.lockPending || document.hidden || !wl || typeof wl.request !== 'function') return;
    v.lockPending = true;
    Promise.resolve().then(function () { return wl.request('screen'); }).then(function (lock) {
      v.lockPending = false;
      if (mount !== v || !v.state.wall) { lock.release().catch(function () {}); return; }
      v.lock = lock;
      lock.addEventListener('release', function () { if (v.lock === lock) v.lock = null; });
    }, function () { v.lockPending = false; });
  }

  // Wall display is the CSS layout (the whole viewport, larger text, an
  // exit that stays in view) with the Fullscreen API on top when a tap
  // allows it. A direct link with wall=1 gets the CSS layout.
  function applyWall(v) {
    var on = v.state.wall;
    v.page.classList.toggle('wire-wall', on);
    v.wallButton.hidden = on;
    v.exitWall.hidden = !on;
    wakeLock(v, on);
    if (!on && document.fullscreenElement === v.page && document.exitFullscreen) {
      Promise.resolve().then(function () { return document.exitFullscreen(); }).catch(function () {});
    }
  }

  function setWall(v, on) {
    if (v.state.wall === on) return;
    if (on && v.page.requestFullscreen && !document.fullscreenElement) {
      try { Promise.resolve(v.page.requestFullscreen()).catch(function () {}); } catch (_) { /* the CSS layout is enough */ }
    }
    v.state = Object.assign({}, v.state, { wall: on });
    writeState(v);
    applyWall(v);
    (on ? v.exitWall : v.wallButton).focus({ preventScroll: true });
  }

  function setDagi(v, enabled) {
    v.kommuneLabel.hidden = !enabled;
    v.credit.hidden = !enabled;
    if (!enabled) return;
    if (v.dagiLoaded) return;
    v.dagiLoaded = true;
    root.fetch('/api/config/dagi').then(function (response) {
      if (!response.ok) throw new Error('DAGI directory unavailable');
      return response.json();
    }).then(function (config) {
      if (mount !== v || v.kommuneLabel.hidden) { v.dagiLoaded = false; return; }
      var layer = config.enabled && Array.isArray(config.layers) && config.layers.find(function (l) { return l && l.param === 'kommune'; });
      if (!layer || !Array.isArray(layer.areas)) return;
      // The credit and wider choices can shrink the feed. Check the
      // reader's position at response time, before changing the layout.
      var follow = !v.paused && isAtEnd(v);
      v.kommune.replaceChildren();
      selectOption(v.kommune, '', 'All kommuner');
      var sort = new Intl.Collator('da');
      layer.areas.filter(function (area) { return area && isKommune(area.code) && typeof area.name === 'string'; })
        .sort(function (a, b) { return sort.compare(a.name, b.name); })
        .forEach(function (area) { selectOption(v.kommune, area.code, area.name); });
      if (typeof config.credit === 'string') setText(v.credit, config.credit);
      syncControls(v);
      if (follow) followEnd(v);
    }).catch(function () { v.dagiLoaded = false; });
  }

  function settle(v, page) {
    if (!page || typeof page.enabled !== 'boolean') throw new Error('Invalid Wire answer');
    if (!page.enabled) {
      v.enabled = false;
      v.controls.hidden = true;
      if (v.sound) v.sound.setAvailable(false);
      v.scroller.hidden = true;
      v.pulse.hidden = true;
      if (v.state.wall) setWall(v, false);
      stopPulse(v);
      clearLines(v);
      setStatus(v, 'The operator has not turned on MeshView Wire.');
      return;
    }
    if (!Array.isArray(page.events)) throw new Error('Invalid Wire events');
    v.enabled = true;
    v.controls.hidden = false;
    if (v.sound) v.sound.setAvailable(true);
    v.scroller.hidden = false;
    v.pulse.hidden = false;
    v.live = true;
    setLive(v);
    v.scroller.classList.remove('wire-revalidating');
    v.lastContact = Date.now();
    v.hasDagi = page.dagi === true;
    setDagi(v, v.hasDagi);
    if (page.dagi !== true && v.state.kommune) {
      v.state.kommune = '';
      writeState(v);
      syncControls(v);
    }
    var seen = new Set();
    var now = Date.now();
    var asOf = Date.parse(page.asOf);
    v.asOf = Number.isFinite(asOf) ? asOf : now; // the running hour for LIFTED (#1863)
    var pending = page.liftedPending === true;
    v.walked = v.pending === true && !pending;
    v.pending = pending;
    v.snapshot = keepLifted(v.lifted, page.events.slice(-MAX_LINES).map(function (event) { return describe(event, v.state, now); }).filter(function (line) {
      if (!line || seen.has(line.id)) return false;
      seen.add(line.id);
      return true;
    }), pending).slice(-MAX_LINES);
    v.lifted = v.snapshot.filter(function (line) { return line.kind === 'lifted'; });
    if (v.sound) v.sound.hear(v.snapshot, { live: v.hasHistory, walked: v.walked, asOf: v.asOf, paused: v.paused, hidden: document.hidden });
    v.truncated.hidden = page.truncated !== true;
    setStatus(v, v.snapshot.length ? '' : 'Nothing new in this window.', false, !v.snapshot.length && v.state.window === '24h');
    draw(v, false);
    v.hasHistory = true;
  }

  function fail(v, unreachable) {
    var recovery = v.recovery || { position: readingPosition(v), away: v.visible.length ? !isAtEnd(v) : v.holding };
    var lifted = v.lifted; // a restart can answer with errors before its walk
    clearLines(v);
    v.lifted = lifted;
    v.recovery = recovery;
    v.live = false;
    setLive(v);
    v.scroller.classList.remove('wire-revalidating');
    setStatus(v, unreachable && v.lastContact ? 'No contact since ' + timeLabel(v.lastContact, true) + '.' :
      'Could not load MeshView Wire.', true);
  }

  async function load(v, reason) {
    if (mount !== v || document.hidden || !v.started || v.enabled === false) return;
    stopTimer(v);
    if (v.request) {
      if (v.request.signal.aborted) {
        v.queued = true;
        return;
      }
      // Reconnect needs a new response. A resume started in this same
      // turn already covers a simultaneous signal, not a later reconnect.
      if (reason === 'replace' ||
          ((reason === 'reconnect' || reason === 'online') && !v.coalesceResume)) {
        v.queued = true;
        v.request.abort();
      }
      return;
    }
    if (!root.navigator.onLine) { fail(v, true); return; }
    refreshStats(v);
    var request = new AbortController();
    v.request = request;
    v.coalesceResume = reason === 'resume' || reason === 'online';
    if (v.coalesceResume) Promise.resolve().then(function () {
      if (v.request === request) v.coalesceResume = false;
    });
    var timeout = setTimeout(function () { request.abort(); }, REQUEST_MS);
    var arrived = false;
    try {
      var response = await root.fetch('/api/wire?' + query(v.state), { cache: 'no-store', signal: request.signal });
      arrived = true;
      // The server can retire a municipality or switch DAGI off. Reset a
      // rejected code and use the next, unfiltered answer as the snapshot.
      if (response.status === 400 && v.state.kommune && !request.signal.aborted && mount === v) {
        useState(v, Object.assign({}, v.state, { kommune: '' }), true);
        return;
      }
      if (!response.ok) throw new Error('Wire HTTP ' + response.status);
      var page = await response.json();
      if (mount === v && !request.signal.aborted && !document.hidden) settle(v, page);
    } catch (error) {
      if (mount === v && !v.queued && !document.hidden) fail(v, !arrived || request.signal.aborted);
    } finally {
      clearTimeout(timeout);
      v.request = null;
      if (mount === v && !document.hidden) {
        if (v.queued) { v.queued = false; load(v, 'resume'); }
        else if (v.enabled !== false && root.navigator.onLine) v.timer = setTimeout(function () { load(v); }, POLL_MS);
      }
    }
  }

  function useState(v, state, write) {
    if (v.hasDagi === false) state.kommune = '';
    if (query(state).toString() === query(v.state).toString()) {
      v.state = state; // the same news; only the page's own state (wall) can differ
      if (write) writeState(v);
      syncControls(v);
      return;
    }
    v.state = state;
    if (write) writeState(v);
    syncControls(v);
    if (v.enabled === false) return;
    clearLines(v);
    v.seedSnapshot = true;
    setStatus(v, 'Loading news…');
    load(v, 'replace');
  }

  // Phone (up to 640 px): the filters sit behind one button and open as a
  // panel. On the desktop the panel is display: contents (wire.css), so the
  // row is as before. Open or closed is not part of the address.
  function setFilters(v, open) {
    v.filtersOpen = open;
    v.filterPanel.classList.toggle('wire-open', open);
    v.filtersToggle.setAttribute('aria-expanded', String(open));
  }

  function buildControls(v) {
    var bar = v.controls;
    var c = v.filterPanel = element('div', 'wire-filter-panel');
    c.id = 'wire-filter-panel';
    v.filtersToggle = button('Filters', function () { setFilters(v, !v.filtersOpen); });
    v.filtersToggle.classList.add('wire-filters-toggle');
    v.filtersToggle.setAttribute('aria-controls', c.id);
    bar.append(v.filtersToggle, c);
    setFilters(v, false);
    function change(next) { useState(v, Object.assign({}, v.state, next), true); }
    v.window = element('select', 'wire-select');
    selectOption(v.window, '24h', '24 hours');
    selectOption(v.window, '7d', '7 days');
    var windowLabel = labelled(c, 'Window', v.window);
    windowLabel.classList.add('wire-select-option');
    v.window.addEventListener('change', function () { change({ window: v.window.value }); });

    v.kommune = element('select', 'wire-select');
    selectOption(v.kommune, '', 'All kommuner');
    v.kommuneLabel = labelled(c, 'Kommune', v.kommune);
    v.kommuneLabel.classList.add('wire-select-option');
    v.kommuneLabel.hidden = true;
    v.kommune.addEventListener('change', function () { change({ kommune: v.kommune.value }); });

    var kinds = element('fieldset', 'wire-kinds');
    kinds.appendChild(element('legend', 'sr-only', 'Kinds of news'));
    v.kind = KINDS.map(function (kind) {
      var input = element('input');
      input.type = 'checkbox';
      labelled(kinds, LABEL[kind], input);
      input.addEventListener('change', function () {
        var checked = KINDS.filter(function (_kind, i) { return v.kind[i].checked; });
        if (!checked.length) { input.checked = true; return; }
        change({ kinds: checked });
      });
      return input;
    });
    c.appendChild(kinds);

    v.big = element('input');
    v.big.type = 'checkbox';
    labelled(c, 'Big news only', v.big);
    v.big.addEventListener('change', function () { change({ big: v.big.checked }); });

    var pause = button('Pause', function () {
      v.paused = !v.paused;
      pause.setAttribute('aria-pressed', String(v.paused));
      setText(pause, v.paused ? 'Resume' : 'Pause');
      setLive(v);
      if (!v.paused && !v.recovery) draw(v, true);
      else v.arrivals.hidden = true;
    });
    pause.setAttribute('aria-pressed', 'false');
    pause.classList.add('wire-pause');
    bar.appendChild(v.pause = pause);

    v.wallButton = button('Wall display', function () { setWall(v, true); });
    v.wallButton.classList.add('wire-wall-open');
    bar.appendChild(v.wallButton);

    v.announce = element('input');
    v.announce.type = 'checkbox';
    labelled(c, 'Announce new lines', v.announce).classList.add('wire-announce');
    v.announce.addEventListener('change', function () { v.announcement.textContent = ''; });
  }

  function init(app) {
    var v = mount = { state: parseState(root.location.hash), rows: new Map(), snapshot: [], lifted: [], visible: [], waiting: [], paused: false, seedSnapshot: true };
    var page = v.page = element('section', 'wire-page');
    var title = element('h2', '', 'MeshView Wire');
    v.exitWall = button('Exit wall display', function () { setWall(v, false); });
    v.exitWall.classList.add('wire-exit');
    v.exitWall.hidden = true;
    v.pulse = element('p', 'wire-pulse');
    v.pulseLong = element('span', 'wire-pulse-long', pulseText(null, null, 0));
    v.pulseShort = element('span', 'wire-pulse-short', pulseText(null, null, 0, true));
    v.pulseShort.setAttribute('aria-hidden', 'true');
    v.pulseSpoken = element('span', 'wire-pulse-spoken sr-only', pulseSpoken(null, null, 0));
    v.pulse.append(v.pulseLong, v.pulseShort, v.pulseSpoken);
    v.pulse.hidden = true;
    var head = element('div', 'wire-head');
    head.append(title, v.pulse);
    v.controls = element('div', 'wire-controls');
    v.status = element('p', 'wire-status', 'Loading news…');
    v.status.tabIndex = -1;
    v.retry = button('Try again', function () { load(v); });
    v.retry.hidden = true;
    v.longer = element('a', 'wire-button', 'View 7 days');
    v.longer.hidden = true;
    v.arrivals = button('New lines', function () { draw(v, true); });
    v.arrivals.hidden = true;
    v.truncated = element('p', 'wire-truncated', 'Showing the latest 500 lines. Earlier lines were omitted.');
    v.truncated.hidden = true;
    v.scroller = element('div', 'wire-scroll');
    v.scroller.tabIndex = 0;
    v.scroller.setAttribute('role', 'region');
    v.scroller.setAttribute('aria-label', 'Mesh news');
    v.list = element('ol', 'wire-list');
    v.scroller.appendChild(v.list);
    v.credit = element('small', 'wire-credit');
    v.announcement = element('div', 'sr-only');
    v.announcement.setAttribute('aria-live', 'polite');
    buildControls(v);
    v.sound = root.WireSound ? root.WireSound.mount(v.controls, isNew) : null;
    syncControls(v);
    var actions = element('div', 'wire-actions');
    actions.append(v.status, v.retry, v.longer, v.arrivals);
    page.append(v.exitWall, head, v.controls, actions, v.truncated, v.scroller, v.credit, v.announcement);
    app.replaceChildren(page);
    // Phone (up to 640 px): the DAGI credit is the last thing in the feed,
    // so its two lines do not take the feed's height (#1806 F3). The tone
    // control stands before Pause in the DOM as on the screen, so Tab goes
    // Filters, Tone, Pause; on the desktop it is the last control (#1806 N2).
    v.phone = typeof root.matchMedia === 'function' ? root.matchMedia('(max-width: 640px)') : null;
    v.placeByWidth = function () {
      var phone = !!(v.phone && v.phone.matches);
      if (phone) { if (v.credit.parentNode !== v.scroller) v.scroller.appendChild(v.credit); }
      else if (v.credit.parentNode !== page) v.scroller.after(v.credit);
      if (!v.sound || !v.sound.element) return;
      // Moving a node drops the focus inside it; put it back (#1863).
      var tone = v.sound.element, focused = document.activeElement;
      var hadFocus = tone.contains(focused);
      if (phone) { if (tone.nextSibling !== v.pause) v.pause.before(tone); }
      else if (v.controls.lastChild !== tone) v.controls.appendChild(tone);
      if (hadFocus && document.activeElement !== focused) focused.focus({ preventScroll: true });
    };
    v.placeByWidth();
    if (v.phone) v.phone.addEventListener('change', v.placeByWidth);

    v.reconnect = function (event) {
      // Reconnects can replay a backlog. Skip automatic announcements
      // here. Manually revealing deferred lines still announces them.
      v.hasHistory = false;
      if (event.type !== 'online') v.socketDown = false;
      load(v, event.type === 'online' ? 'online' : 'reconnect');
    };
    v.socketClosed = function () { v.socketDown = true; setLive(v); };
    // The socket can already be down when the page opens (a proxy without
    // upgrades, an outage that began on another page): no green dot then.
    v.socketDown = typeof root.isWSOpen === 'function' && !root.isWSOpen();
    v.offline = function () {
      stopTimer(v);
      if (v.request) v.request.abort();
      if (v.started && v.enabled !== false) fail(v, true);
    };
    v.visibility = function () {
      if (document.hidden) {
        stopTimer(v);
        stopPulse(v);
        v.scroller.classList.add('wire-revalidating');
        setText(v.announcement, '');
        if (v.request) v.request.abort();
      } else {
        v.hasHistory = false;
        if (v.enabled !== false) startPulse(v);
        if (v.state.wall) wakeLock(v, true);
        load(v, 'resume');
      }
    };
    // One timestamp per socket message; the line is redrawn by the timer.
    v.onSocket = function (msg) { if (msg && msg.type === 'packet') v.lastPacket = Date.now(); };
    v.fullscreen = function () {
      var full = document.fullscreenElement === v.page;
      // Leaving the browser's full screen (Esc) leaves wall display too.
      if (v.wasFullscreen && !full && v.state.wall) setWall(v, false);
      v.wasFullscreen = full;
    };
    v.keydown = function (event) {
      if (event.key === 'Escape' && v.filtersOpen) {
        setFilters(v, false);
        if (v.filtersToggle.getClientRects().length) v.filtersToggle.focus();
        return;
      }
      if (event.key === 'Escape' && v.state.wall && !document.fullscreenElement) setWall(v, false);
    };
    v.pageshow = function (event) { if (event.persisted) v.visibility(); };
    // The feed can still change size after the lines are drawn (the shell
    // settles, lines wrap). A reader at the newest line stays there; a
    // reader who scrolled up or paused keeps their place.
    v.pinned = true;
    v.scroller.addEventListener('scroll', function () {
      if (v.scroller.scrollTop !== v.autoTop) v.pinned = isAtEnd(v);
    }, { passive: true });
    if (typeof root.ResizeObserver === 'function') {
      v.resize = new root.ResizeObserver(function () {
        if (v.pinned && !v.paused && !isAtEnd(v)) followEnd(v);
      });
      v.resize.observe(v.scroller);
      v.resize.observe(v.list);
    }
    document.addEventListener('visibilitychange', v.visibility);
    document.addEventListener('fullscreenchange', v.fullscreen);
    document.addEventListener('keydown', v.keydown);
    if (typeof root.onWS === 'function') root.onWS(v.onSocket);
    root.addEventListener('corescope:ws-open', v.reconnect);
    root.addEventListener('corescope:ws-close', v.socketClosed);
    root.addEventListener('online', v.reconnect);
    root.addEventListener('offline', v.offline);
    root.addEventListener('pageshow', v.pageshow);
    Promise.resolve(root.MeshConfigReady).then(function () {
      if (mount !== v) return;
      v.started = true;
      v.hasDagi = root.MC_DAGI === true;
      if (root.MC_WIRE_ENABLED === false) { settle(v, { enabled: false }); return; }
      v.pulse.hidden = false;
      startPulse(v);
      if (!v.hasDagi && v.state.kommune) { v.state.kommune = ''; writeState(v); syncControls(v); }
      load(v, 'resume');
    });
  }

  function destroy() {
    var v = mount;
    mount = null;
    if (!v) return;
    stopTimer(v);
    if (v.request) v.request.abort();
    if (v.resize) v.resize.disconnect();
    if (v.phone) v.phone.removeEventListener('change', v.placeByWidth);
    stopPulse(v);
    wakeLock(v, false);
    if (document.fullscreenElement === v.page && document.exitFullscreen) {
      Promise.resolve().then(function () { return document.exitFullscreen(); }).catch(function () {});
    }
    if (typeof root.offWS === 'function') root.offWS(v.onSocket);
    document.removeEventListener('fullscreenchange', v.fullscreen);
    document.removeEventListener('keydown', v.keydown);
    document.removeEventListener('visibilitychange', v.visibility);
    root.removeEventListener('corescope:ws-open', v.reconnect);
    root.removeEventListener('corescope:ws-close', v.socketClosed);
    root.removeEventListener('online', v.reconnect);
    root.removeEventListener('offline', v.offline);
    root.removeEventListener('pageshow', v.pageshow);
  }

  if (typeof registerPage === 'function') registerPage('wire', {
    init: init,
    destroy: destroy,
    update: function () { if (!mount) return false; useState(mount, parseState(root.location.hash), true); return true; },
  });
  if (typeof module !== 'undefined') module.exports = { pulseSpoken: pulseSpoken, parseState: parseState, isNew: isNew, stateHash: stateHash, query: query, describe: describe, splitSnapshot: splitSnapshot, arrivals: arrivals, keepLifted: keepLifted, pulseText: pulseText, filterCount: filterCount };
})(typeof window !== 'undefined' ? window : null);
