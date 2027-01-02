/* === CoreScope — channels.js === */
'use strict';

(function () {
  let channels = [];
  // #251: channels the server leaves out of /channels because their shared
  // channel was revoked (names from its `hiddenChannels`). A live packet for
  // one of them must not create a list row again; replaced on every load.
  let hiddenChannelNames = new Set();
  let selectedHash = null;
  let messages = [];
  let wsHandler = null;
  let airtimeExplainer = null; // #2067: the airtime explanation (message-airtime.js)
  // #428 — refs for document/window listeners that must be removed in
  // destroy(); see the note at their bind sites in init().
  let _chAddModalEscHandler = null;
  let _chShareModalEscHandler = null;
  let _chShowEncryptedChangedHandler = null;
  let _chRowMenuResize = null;
  let _chSidebarDragHandlers = null;

  // Normalize the two API spellings at the browser boundary.  Only the three
  // MeshCore path-hash widths are evidence; direct/zero-hop and malformed
  // values intentionally collapse to an empty set (no badge).
  function normalizeObservedPathHashSizes(source) {
    var values = [];
    if (Array.isArray(source)) {
      values = source;
    } else if (source && typeof source === 'object') {
      if (Array.isArray(source.observedPathHashSizes)) values = values.concat(source.observedPathHashSizes);
      if (Array.isArray(source.observed_path_hash_sizes)) values = values.concat(source.observed_path_hash_sizes);
    }

    var seen = new Set();
    for (var i = 0; i < values.length; i++) {
      var value = values[i];
      if (typeof value !== 'number' && typeof value !== 'string') continue;
      var text = String(value).trim();
      if (!/^[123]$/.test(text)) continue;
      seen.add(Number(text));
    }
    return Array.from(seen).sort(function (a, b) { return a - b; });
  }

  function unionObservedPathHashSizes() {
    var seen = new Set();
    for (var i = 0; i < arguments.length; i++) {
      var sizes = normalizeObservedPathHashSizes(arguments[i]);
      for (var j = 0; j < sizes.length; j++) seen.add(sizes[j]);
    }
    return Array.from(seen).sort(function (a, b) { return a - b; });
  }

  function withObservedPathHashSizes(message, extraEvidence) {
    if (!message || typeof message !== 'object') return message;
    var sizes = unionObservedPathHashSizes(message, extraEvidence);
    var extraSenderSize = Number(extraEvidence && extraEvidence.senderPathHashSize);
    var needsSenderSize = !message.senderPathHashSize && (extraSenderSize === 1 || extraSenderSize === 2 || extraSenderSize === 3);
    if (!sizes.length && !needsSenderSize) return message;
    var copy = Object.assign({}, message);
    if (sizes.length) copy.observedPathHashSizes = sizes;
    if (needsSenderSize) copy.senderPathHashSize = extraSenderSize;
    return copy;
  }

  // #282 (8): renderObservedPathHashBadge() + OBSERVED_PATH_HASH_TOOLTIP used to
  // live here, but the only remaining reader was the test export -- no shipped
  // code rendered the "Observed path hash" badge (renderSenderPathHashBadge is
  // the one wired into renderMessages). Removed with its test so a dead helper
  // cannot drift. normalizeObservedPathHashSizes() stays: the union/merge path,
  // the cached-message merge, the packet -> message mapping and the dedup key
  // still use it. renderSenderPathHashBadge does not -- it reads
  // message.senderPathHashSize directly, not the observed-path list.

  // The header records the sender's choice even before a flood has relayed.
  // Observation-path evidence is retained internally, but is not the label.
  // #353: a 1-byte width renders the shared warning variant (app.js). Guarded
  // like senderSizeFromRawHex below: app.js always loads first in the page.
  function renderSenderPathHashBadge(message) {
    if (typeof renderPathHashSize !== 'function') return '';
    var size = Number(message && message.senderPathHashSize);
    return renderPathHashSize(size, 'Sent with: ' + size + '-byte', {
      block: 'ch-path-hash-badge',
      title: 'Path hash size encoded in the sender’s packet header',
    });
  }

  function senderSizeFromRawHex(rawHex) {
    return typeof senderPathHashSize === 'function' ? senderPathHashSize(rawHex) : null;
  }

  // Client-decrypted messages are cached with their plaintext.  A later API
  // response can carry new path evidence for the same transmission without
  // changing its candidate count or first_seen timestamp, so fold that
  // metadata into the cached row before the delta-fetch early return.  Keep
  // the cached row canonical: replacing it with the packet candidate would
  // discard the locally decrypted sender/text.
  function reconcileCandidateEvidenceIntoCache(cachedMsgs, candidates) {
    if (!Array.isArray(cachedMsgs) || !cachedMsgs.length || !Array.isArray(candidates)) {
      return { messages: cachedMsgs, changed: false };
    }

    var evidenceByHash = new Map();
    var senderByHash = new Map();
    for (var i = 0; i < candidates.length; i++) {
      var packet = candidates[i] && candidates[i].packet;
      var packetHash = packet && packet.hash;
      if (!packetHash) continue;
      evidenceByHash.set(
        packetHash,
        unionObservedPathHashSizes(evidenceByHash.get(packetHash), packet));
      var size = senderSizeFromRawHex(packet.raw_hex);
      if (size && !senderByHash.has(packetHash)) senderByHash.set(packetHash, size);
    }

    var merged = cachedMsgs;
    var changed = false;
    for (var j = 0; j < cachedMsgs.length; j++) {
      var cachedMessage = cachedMsgs[j];
      var candidateEvidence = cachedMessage && evidenceByHash.get(cachedMessage.packetHash);
      var candidateSenderSize = cachedMessage && senderByHash.get(cachedMessage.packetHash);
      if ((!candidateEvidence || !candidateEvidence.length) && !candidateSenderSize) continue;
      var before = normalizeObservedPathHashSizes(cachedMessage);
      var after = unionObservedPathHashSizes(before, candidateEvidence);
      if (before.length === after.length && before.every(function (size, index) { return size === after[index]; }) &&
          (!candidateSenderSize || cachedMessage.senderPathHashSize)) {
        continue;
      }
      if (!changed) merged = cachedMsgs.slice();
      merged[j] = withObservedPathHashSizes(cachedMessage, {
        observedPathHashSizes: candidateEvidence,
        senderPathHashSize: candidateSenderSize,
      });
      changed = true;
    }
    return { messages: merged, changed: changed };
  }

  // #1498: messages appended via the live WebSocket are stamped with
  // _fromWS so a subsequent REST replacement (selectChannel /
  // refreshMessages) can merge them in instead of stomping them.
  // mergeWsAppendedIntoRest() preserves any WS-pushed messages whose
  // packetHash is not already present in the REST response.
  //
  // Takes currentMsgs explicitly (rather than reading the module-global
  // `messages`) so the helper is unit-testable in isolation.
  //
  // Eviction policy (round-1 review finding #1):
  //   - REST contains the same packetHash → REST version wins, survivor
  //     dropped (_fromWS flag effectively cleared because REST entry
  //     has no stamp).
  //   - Survivor with packetHash NOT in REST → preserved as survivor.
  //   - Survivor older than MAX_WS_SURVIVOR_MS → dropped regardless
  //     (defensive cap so a WS message REST never returns can't survive
  //     forever in the array).
  //   - Survivor with null/undefined packetHash (finding #3): preserved
  //     too (no hash → no way to dedup against REST → REST can't
  //     possibly include it). The max-age cap evicts it eventually.
  //   - Ordering: REST first, survivors appended at the end. Caller's
  //     ordering convention is oldest→newest, and survivors arrived
  //     AFTER the REST snapshot, so end-of-array is the correct slot.
  var MAX_WS_SURVIVOR_MS = 5 * 60 * 1000; // 5 minutes
  // #1044: the header says which period its count covers ("Public — 7,681
  // messages since 30 Oct"). Pure: config and timezone are passed in.
  function channelHeaderInfo(name, count, oldestIso, suffix, packetDays, timezone) {
    var text = name + ' \u2014 ' + Number(count || 0).toLocaleString() + ' messages';
    var d = oldestIso ? new Date(oldestIso) : null;
    if (d && isFinite(d.getTime())) {
      var o = { day: 'numeric', month: 'short' };
      if (timezone === 'utc') o.timeZone = 'UTC';
      text += ' since ' + d.toLocaleDateString([], o);
    }
    var days = Number(packetDays);
    var title = days > 0
      ? 'Messages are kept for ' + days + (days === 1 ? ' day' : ' days') + ' on this site'
      : '';
    return { text: text + (suffix || ''), title: title };
  }

  // Earliest message timestamp (ISO strings sort lexically); null when none.
  function oldestTimestamp(msgs) {
    var oldest = null;
    for (var i = 0; i < msgs.length; i++) {
      var t = msgs[i] && msgs[i].timestamp;
      if (t && (oldest === null || t < oldest)) oldest = t;
    }
    return oldest;
  }

  // The one place a channel header is written, so the normal, live, cached
  // and decrypted paths cannot drift apart.
  function setChannelHeader(headerEl, name, count, oldestIso, suffix) {
    var textEl = headerEl && headerEl.querySelector('.ch-header-text');
    if (!textEl) return;
    var days = window.MC_PACKET_RETENTION_DAYS || 0;
    var tz = typeof getTimestampTimezone === 'function' ? getTimestampTimezone() : 'local';
    var info = channelHeaderInfo(plainName(name), count, oldestIso, suffix, days, tz);
    textEl.textContent = info.text;
    textEl.title = info.title; // '' clears it
  }

  function mergeWsAppendedIntoRest(currentMsgs, restMsgs) {
    if (!Array.isArray(restMsgs)) return [];
    if (!Array.isArray(currentMsgs)) currentMsgs = [];
    var currentEvidenceByHash = new Map();
    var currentSenderByHash = new Map();
    var currentRelaysByHash = new Map(); // #2067
    for (var c = 0; c < currentMsgs.length; c++) {
      var current = currentMsgs[c];
      if (!current || !current.packetHash) continue;
      if (typeof current.relayHashCount === 'number') currentRelaysByHash.set(current.packetHash, current.relayHashCount);
      currentEvidenceByHash.set(
        current.packetHash,
        unionObservedPathHashSizes(currentEvidenceByHash.get(current.packetHash), current));
      if (current.senderPathHashSize && !currentSenderByHash.has(current.packetHash)) {
        currentSenderByHash.set(current.packetHash, current.senderPathHashSize);
      }
    }

    var restEvidenceByHash = new Map();
    for (var r = 0; r < restMsgs.length; r++) {
      var restItem = restMsgs[r];
      if (!restItem || !restItem.packetHash) continue;
      restEvidenceByHash.set(
        restItem.packetHash,
        unionObservedPathHashSizes(restEvidenceByHash.get(restItem.packetHash), restItem));
    }

    // slice() deliberately preserves the caller's Array realm.  Besides
    // keeping this helper transparent to consumers, it avoids surprising
    // prototype changes when exercised through the VM-based unit harness.
    var mergedRest = restMsgs.slice();
    var restHashes = new Set();
    for (var i = 0; i < restMsgs.length; i++) {
      var h = restMsgs[i] && restMsgs[i].packetHash;
      if (h) restHashes.add(h);
      mergedRest[i] = withObservedPathHashSizes(
        restMsgs[i],
        h ? {
          observedPathHashSizes: unionObservedPathHashSizes(currentEvidenceByHash.get(h), restEvidenceByHash.get(h)),
          senderPathHashSize: currentSenderByHash.get(h),
        } : null);
      // #2067: a live reception may have counted more repeaters than this
      // response (read before it): the airtime never goes down.
      var liveRelays = h ? currentRelaysByHash.get(h) : undefined;
      if (liveRelays !== undefined && typeof mergedRest[i].relayHashCount === 'number' && liveRelays > mergedRest[i].relayHashCount) {
        if (mergedRest[i] === restMsgs[i]) mergedRest[i] = Object.assign({}, restMsgs[i]);
        mergedRest[i].relayHashCount = liveRelays;
      }
    }
    var now = Date.now();
    var survivors = [];
    for (var j = 0; j < currentMsgs.length; j++) {
      var m = currentMsgs[j];
      if (!m || !m._fromWS) continue;
      // Drop survivors past max age (defensive eviction).
      if (m._wsAt && (now - m._wsAt) > MAX_WS_SURVIVOR_MS) continue;
      // If packetHash present and REST contains it, REST wins (drop).
      if (m.packetHash && restHashes.has(m.packetHash)) continue;
      // Hash absent OR not in REST → preserve.
      survivors.push(withObservedPathHashSizes(m));
    }
    // Always return a fresh array — never alias restMsgs — so callers
    // can mutate freely without leaking changes back to the input.
    return survivors.length ? mergedRest.concat(survivors) : mergedRest;
  }

  // #152: loadChannels() replaces `channels` with the server snapshot, which
  // knows nothing about state that only lives in this tab: unread counts,
  // the user's PSK marks and labels, the preview of user:* rows, and live
  // activity the WS path applied while the request was in flight.
  // mergeWsAppendedIntoRest() above does this job for `messages` (#1498);
  // this is its counterpart for `channels`.
  //
  // Which activity is newer is decided by a local sequence, never by
  // comparing times: the WS path stamps a row with ++wsActivitySeq, and
  // loadChannels() samples wsActivitySeq when its request starts. A
  // browser Date.now() and the server's lastActivity come from different
  // clocks, so comparing them depends on clock skew.
  var wsActivitySeq = 0;

  // #2023: the last /api/channels load failed. The empty list then says so
  // and offers Try again, instead of reading "No channels found".
  var channelsLoadFailed = false;
  // The line and its button sit beside the list, not in it: #chList is a
  // listbox and holds options only. Rendering the list never touches the
  // line, so a live row or an own channel is drawn beside it, and a button
  // waiting for its answer is not replaced; only a load's end redraws it.
  function renderLoadFailure() {
    var box = document.getElementById('chLoadFailure');
    if (!box) return;
    if (!channelsLoadFailed) { box.innerHTML = ''; box.hidden = true; return; }
    box.innerHTML = '<div role="alert">Failed to load channels</div>'
      + '<button type="button" class="ch-retry-btn" data-ch-retry>Try again</button>';
    box.hidden = false;
  }

  // user:* rows exist only in this browser (mergeUserChannels() creates them
  // from stored keys with a placeholder preview), so their activity always
  // comes from the previous list.
  function isClientOnlyChannel(ch) {
    return typeof ch.hash === 'string' && ch.hash.indexOf('user:') === 0;
  }

  // Carries client-only state from prevChannels onto freshChannels by hash.
  // Only enriches rows freshChannels already contains: carrying a missing
  // row over would resurrect channels the region filter just excluded.
  // Returns a fresh array of fresh objects; never aliases or mutates input.
  function mergeClientChannelState(freshChannels, prevChannels, seqAtRequestStart) {
    if (!Array.isArray(freshChannels)) return [];
    var prevByHash = new Map();
    if (Array.isArray(prevChannels)) {
      for (var i = 0; i < prevChannels.length; i++) {
        var p = prevChannels[i];
        if (p && p.hash != null) prevByHash.set(p.hash, p);
      }
    }
    return freshChannels.map(function (c) {
      var out = Object.assign({}, c);
      var prev = out.hash != null ? prevByHash.get(out.hash) : undefined;
      if (!prev) return out;
      // Carried when present, including an explicit 0: undefined is not "read".
      if (Object.prototype.hasOwnProperty.call(prev, 'unread')) out.unread = prev.unread;
      // userAdded/userLabel are NOT carried from prev (F2, #152 follow-up):
      // mergeUserChannels() runs before this, on the same fresh list, and
      // re-derives both from storage on every load, so storage stays the
      // single source of truth. Carrying a stale prev value let a removed
      // key's label (and a stale userAdded) resurrect across a refresh.
      var newerLive = typeof prev._wsSeq === 'number' && prev._wsSeq > seqAtRequestStart;
      if (newerLive || isClientOnlyChannel(out)) {
        // Moved together: a sender without its message reads as another message.
        out.lastActivityMs = prev.lastActivityMs;
        out.lastSender = prev.lastSender;
        out.lastMessage = prev.lastMessage;
        out.messageCount = prev.messageCount;
        if (typeof prev._wsSeq === 'number') out._wsSeq = prev._wsSeq;
      }
      return out;
    });
  }

  let autoScroll = true;
  // #314: the #chMessages scroll handler. A stable module-level reference,
  // not a fresh closure per init(): a repeat addEventListener of the same
  // function is a DOM no-op, so a visit leaves at most one listener, and
  // destroy() can take it off the element it was added to again (the same
  // leak class as #259/#282, scoped to the element instead of `document`).
  // _chScrollEl is only the bookkeeping for add/remove; the handler reads the
  // pane off the event, so it works whether or not that pane is still in the
  // document.
  let _chScrollEl = null;
  function onChMessagesScroll(e) {
    const el = e.currentTarget;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    autoScroll = atBottom;
    // Optional-chained like every other #chScrollBtn call site in this file:
    // a scroll event can reach a detached #chMessages after the page is gone,
    // and the button is no longer in the document by then.
    document.getElementById('chScrollBtn')?.classList.toggle('hidden', atBottom);
  }
  let nodeCache = {};
  let selectedNode = null;
  let observerIataById = {};
  let observerIataByName = {};
  let messageRequestId = 0;
  // N1 (#152 follow-up): the id of the selectChannel() request whose load is
  // still running (0 when none). Lets reconcileSelectionAfterChannelRefresh()
  // know, when it remaps a user:* selection mid-load, that it must restart
  // loading for the remapped hash — otherwise the in-flight request's own
  // staleness check discards its result once selectedHash changes, and
  // nothing else ever re-fetches, leaving the pane stuck on "Decrypting
  // messages…". R4-3: an id rather than a boolean, so a superseded request
  // finishing can't clear the flag of the request that replaced it.
  let messageLoadPending = 0;
  var _nodeCacheTTL = 5 * 60 * 1000; // 5 minutes

  function getSelectedRegionsSnapshot() {
    var rp = RegionFilter.getRegionParam();
    return rp ? rp.split(',').filter(Boolean) : null;
  }

  function normalizeObserverNameKey(name) {
    if (!name) return '';
    return String(name).trim().toLowerCase();
  }

  function shouldProcessWSMessageForRegion(msg, selectedRegions, observerRegionsById, observerRegionsByName) {
    if (!selectedRegions || !selectedRegions.length) return true;
    if (observerRegionsById && observerRegionsById.byId) {
      observerRegionsByName = observerRegionsById.byName || {};
      observerRegionsById = observerRegionsById.byId || {};
    }
    observerRegionsById = observerRegionsById || {};
    observerRegionsByName = observerRegionsByName || {};

    var observerId = msg?.data?.packet?.observer_id || msg?.data?.observer_id || null;
    var observerRegion = observerId ? observerRegionsById[observerId] : null;
    if (!observerRegion) {
      var observerName = msg?.data?.packet?.observer_name || msg?.data?.observer_name || msg?.data?.observer || null;
      var observerNameKey = normalizeObserverNameKey(observerName);
      if (observerName) observerRegion = observerRegionsByName[observerName];
      if (!observerRegion && observerNameKey) observerRegion = observerRegionsByName[observerNameKey];
    }
    if (!observerRegion) return false;
    return selectedRegions.indexOf(observerRegion) !== -1;
  }

  async function loadObserverRegions() {
    try {
      var data = await api('/observers', { ttl: CLIENT_TTL.observers });
      var list = data && data.observers ? data.observers : [];
      var byId = {};
      var byName = {};
      for (var i = 0; i < list.length; i++) {
        var o = list[i];
        var id = o.id || o.observer_id;
        var name = o.name || o.observer_name;
        if (!o.iata) continue;
        if (id) byId[id] = o.iata;
        if (name) {
          byName[name] = o.iata;
          var key = normalizeObserverNameKey(name);
          if (key) byName[key] = o.iata;
        }
      }
      observerIataById = byId;
      observerIataByName = byName;
    } catch {}
  }

  function beginMessageRequest(hash, regionParam) {
    return { id: ++messageRequestId, hash: hash, regionParam: regionParam || '' };
  }

  function isStaleMessageRequest(req) {
    if (!req) return true;
    var currentRegion = RegionFilter.getRegionParam() || '';
    if (req.id !== messageRequestId) return true;
    if (selectedHash !== req.hash) return true;
    if (currentRegion !== req.regionParam) return true;
    return false;
  }

  function reconcileSelectionAfterChannelRefresh() {
    if (!selectedHash || channels.some(ch => ch.hash === selectedHash)) return false;
    // F3 (#152 follow-up): a PSK whose name collides with a server-known or
    // newly-approved shared channel is matched by name in mergeUserChannels()
    // instead of getting its own user:* row, so the user:* hash this
    // conversation opened under disappears from the fresh list even though
    // the conversation is still live. Remap to the row mergeUserChannels()
    // annotated instead of closing the conversation.
    if (selectedHash.indexOf('user:') === 0) {
      var pskName = selectedHash.substring(5);
      var remapped = channels.find(function (ch) { return ch.userAdded === true && ch.name === pskName; });
      if (remapped) {
        // N1 (#152 follow-up): if a decrypt for the old hash was still in
        // flight at the moment of this remap, it will discard its own
        // result (isStaleMessageRequest() sees selectedHash change under
        // it) and nothing else ever restarts the fetch — the pane would be
        // stuck on "Decrypting messages…" forever. Restart loading for the
        // remapped hash in that case. A quiet remap (no decrypt in flight)
        // still leaves messages untouched, as before.
        var hadPendingLoad = messageLoadPending !== 0 && messageLoadPending === messageRequestId;
        selectedHash = remapped.hash;
        history.replaceState(null, '', channelsUrl(`#/channels/${encodeURIComponent(selectedHash)}`));
        renderChannelList();
        if (hadPendingLoad) selectChannel(selectedHash);
        return false;
      }
    }
    selectedHash = null;
    messages = [];
    history.replaceState(null, '', channelsUrl('#/channels'));
    renderChannelList();
    const header = document.getElementById('chHeader');
    if (header) header.querySelector('.ch-header-text').textContent = 'Select a channel';
    const msgEl = document.getElementById('chMessages');
    if (msgEl) msgEl.innerHTML = '<div class="ch-empty">Choose a channel from the sidebar to view messages</div>';
    document.getElementById('chScrollBtn')?.classList.add('hidden');
    return true;
  }

  async function lookupNode(name) {
    var cached = nodeCache[name];
    if (cached !== undefined) {
      if (cached && cached.fetchedAt && (Date.now() - cached.fetchedAt < _nodeCacheTTL)) return cached.data;
      if (cached && !cached.fetchedAt) return cached; // legacy null entries
    }
    try {
      const data = await api('/nodes/search?q=' + encodeURIComponent(name), { ttl: CLIENT_TTL.channelMessages });
      // Try exact match first, then case-insensitive, then contains
      const nodes = data.nodes || [];
      const match = nodes.find(n => n.name === name)
        || nodes.find(n => n.name && n.name.toLowerCase() === name.toLowerCase())
        || nodes.find(n => n.name && n.name.toLowerCase().includes(name.toLowerCase()))
        || nodes[0] || null;
      nodeCache[name] = { data: match, fetchedAt: Date.now() };
      return match;
    } catch { nodeCache[name] = null; return null; }
  }

  async function showNodeTooltip(e, name) {
    const node = await lookupNode(name);
    let existing = document.getElementById('chNodeTooltip');
    if (existing) existing.remove();
    if (!node) return;

    const tip = document.createElement('div');
    tip.id = 'chNodeTooltip';
    tip.className = 'ch-node-tooltip';
    tip.setAttribute('role', 'tooltip');
    const roleKey = node.role || (node.is_repeater ? 'repeater' : node.is_room ? 'room' : node.is_sensor ? 'sensor' : 'companion');
    const role = (ROLE_EMOJI[roleKey] || '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg>') + ' ' + (ROLE_LABELS[roleKey] || roleKey);
    const lastActivity = node.last_heard || node.last_seen;
    const lastSeen = lastActivity ? timeAgo(lastActivity) : 'unknown';
    tip.innerHTML = `<div class="ch-tooltip-name">${escapeHtml(node.name)}</div>
      <div class="ch-tooltip-role">${role}</div>
      <div class="ch-tooltip-meta">Last seen: ${lastSeen}</div>
      <div class="ch-tooltip-key mono">${(node.public_key || '').slice(0, 16)}…</div>`;
    document.body.appendChild(tip);
    var trigger = e.target.closest('[data-node]') || e.target;
    trigger.setAttribute('aria-describedby', 'chNodeTooltip');
    const rect = trigger.getBoundingClientRect();
    tip.style.left = Math.min(rect.left, window.innerWidth - 220) + 'px';
    tip.style.top = (rect.bottom + 4) + 'px';
  }

  function hideNodeTooltip() {
    var trigger = document.querySelector('[aria-describedby="chNodeTooltip"]');
    if (trigger) trigger.removeAttribute('aria-describedby');
    const tip = document.getElementById('chNodeTooltip');
    if (tip) tip.remove();
  }

  let _focusTrapCleanup = null;
  let _nodePanelTrigger = null;

  function trapFocus(container) {
    function handler(e) {
      if (e.key === 'Escape') { closeNodeDetail(); return; }
      if (e.key !== 'Tab') return;
      const focusable = container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus(); }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    container.addEventListener('keydown', handler);
    return function () { container.removeEventListener('keydown', handler); };
  }

  async function showNodeDetail(name) {
    _nodePanelTrigger = document.activeElement;
    if (_focusTrapCleanup) { _focusTrapCleanup(); _focusTrapCleanup = null; }
    var _capturedHash = selectedHash;
    const node = await lookupNode(name);
    selectedNode = name;
    var _chBase = _capturedHash ? '#/channels/' + encodeURIComponent(_capturedHash) : '#/channels';
    history.replaceState(null, '', channelsUrl(_chBase, 'node=' + encodeURIComponent(name)));

    let panel = document.getElementById('chNodePanel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'chNodePanel';
      panel.className = 'ch-node-panel';
      document.querySelector('.ch-main').appendChild(panel);
    }
    panel.classList.add('open');

    if (!node) {
      panel.innerHTML = `<div class="ch-node-panel-header">
          <strong>${escapeHtml(name)}</strong>
          <button class="ch-node-close" data-action="ch-close-node" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
        </div>
        <div class="ch-node-panel-body">
          <div class="ch-node-field" style="color:var(--text-muted)">No node record found — this sender has only been seen in channel messages, not via adverts.</div>
        </div>`;
      _focusTrapCleanup = trapFocus(panel);
      panel.querySelector('.ch-node-close')?.focus();
      return;
    }

    try {
      const detail = await api('/nodes/' + encodeURIComponent(node.public_key), { ttl: CLIENT_TTL.nodeDetail });
      const n = detail.node;
      const adverts = detail.recentAdverts || [];
      const roleKey = n.role || (n.is_repeater ? 'repeater' : n.is_room ? 'room' : n.is_sensor ? 'sensor' : 'companion');
      const role = (ROLE_EMOJI[roleKey] || '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-circle-fill"/></svg>') + ' ' + (ROLE_LABELS[roleKey] || roleKey);
      const lastActivity = n.last_heard || n.last_seen;
      const lastSeen = lastActivity ? timeAgo(lastActivity) : 'unknown';

      panel.innerHTML = `<div class="ch-node-panel-header">
          <strong>${escapeHtml(n.name || 'Unknown')}</strong>
          <button class="ch-node-close" data-action="ch-close-node" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
        </div>
        <div class="ch-node-panel-body">
          <div class="ch-node-field"><span class="ch-node-label">Role</span> ${role}</div>
          <div class="ch-node-field"><span class="ch-node-label">Last Seen</span> ${lastSeen}</div>
          <div class="ch-node-field"><span class="ch-node-label">Adverts</span> ${n.advert_count || 0}</div>
          ${n.lat && n.lon ? `<div class="ch-node-field"><span class="ch-node-label">Location</span> ${Number(n.lat).toFixed(4)}, ${Number(n.lon).toFixed(4)}</div>` : ''}
          <div class="ch-node-field mono" style="font-size:11px;word-break:break-all"><span class="ch-node-label">Key</span> ${n.public_key}</div>
          ${adverts.length ? `<div class="ch-node-adverts"><span class="ch-node-label">Recent Adverts</span>
            ${adverts.slice(0, 5).map(a => `<div class="ch-node-advert">${timeAgo(a.timestamp)} · SNR ${a.snr != null ? a.snr + 'dB' : '?'}</div>`).join('')}
          </div>` : ''}
          <a href="#/nodes/${n.public_key}" class="ch-node-link">View full node detail →</a>
        </div>`;
      _focusTrapCleanup = trapFocus(panel);
      panel.querySelector('.ch-node-close')?.focus();
    } catch (e) {
      panel.innerHTML = `<div class="ch-node-panel-header"><strong>${escapeHtml(name)}</strong><button class="ch-node-close" data-action="ch-close-node"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button></div><div class="ch-node-panel-body ch-empty">Failed to load</div>`;
      _focusTrapCleanup = trapFocus(panel);
      panel.querySelector('.ch-node-close')?.focus();
    }
  }

  function closeNodeDetail() {
    if (_focusTrapCleanup) { _focusTrapCleanup(); _focusTrapCleanup = null; }
    const panel = document.getElementById('chNodePanel');
    if (panel) panel.classList.remove('open');
    selectedNode = null;
    var _chRestoreUrl = selectedHash ? '#/channels/' + encodeURIComponent(selectedHash) : '#/channels';
    history.replaceState(null, '', channelsUrl(_chRestoreUrl));
    if (_nodePanelTrigger && typeof _nodePanelTrigger.focus === 'function') {
      _nodePanelTrigger.focus();
      _nodePanelTrigger = null;
    }
  }

  // WCAG AA compliant colors — ≥4.5:1 contrast on both white and dark backgrounds
  // Channel badge colors (white text on colored background)
  const CHANNEL_COLORS = [
    '#1d4ed8', '#b91c1c', '#15803d', '#b45309', '#7e22ce',
    '#0e7490', '#a16207', '#0f766e', '#be185d', '#1e40af',
  ];
  // Sender name colors — must be readable on --card-bg (light: ~#fff, dark: ~#1e293b)
  // Using CSS vars via inline style would be ideal, but these are reasonable middle-ground
  // Light mode bg ~white: need dark enough. Dark mode bg ~#1e293b: need light enough.
  // Solution: use medium-bright saturated colors that work on both.
  const SENDER_COLORS_LIGHT = [
    '#16a34a', '#2563eb', '#db2777', '#ca8a04', '#7c3aed',
    '#0d9488', '#ea580c', '#c026d3', '#0284c7', '#dc2626',
    '#059669', '#4f46e5', '#e11d48', '#d97706', '#9333ea',
  ];
  const SENDER_COLORS_DARK = [
    '#4ade80', '#60a5fa', '#f472b6', '#facc15', '#a78bfa',
    '#2dd4bf', '#fb923c', '#e879f9', '#38bdf8', '#f87171',
    '#34d399', '#818cf8', '#fb7185', '#fbbf24', '#c084fc',
  ];

  function hashCode(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    return Math.abs(h);
  }
  function formatHashHex(hash) {
    return typeof hash === 'number' ? '0x' + hash.toString(16).toUpperCase().padStart(2, '0') : hash;
  }
  function getChannelColor(hash) { return CHANNEL_COLORS[hashCode(String(hash)) % CHANNEL_COLORS.length]; }
  // Mirrors pingBotReply in cmd/server/db.go -- kept in sync by hand since
  // this is the client-side equivalent for messages that arrive live over
  // the WebSocket (handleWSMessage below), which never round-trips through
  // GetChannelMessages and so never gets the server-computed botReply.
  // Same trigger rule, same reply format. CoreScope-only: see the doc
  // comment on botReplyHtml in renderMessages for why this never reaches
  // the real mesh.
  //
  // Unlike the server version, this one can't show the resolved relay
  // path (repeater names) -- the live WS broadcast doesn't carry a
  // per-packet resolved_path, only REST-loaded history does (via
  // GetChannelMessages). No scope/area either -- both are already shown
  // on the triggering message's own meta line, so repeating them in the
  // reply would just be redundant.
  // pingTriggerWords mirrors pingTriggerWords in cmd/server/db.go -- keep
  // both lists in sync by hand.
  var pingTriggerWords = { 'ping': true, '/ping': true };
  function pingBotReply(text, hops, snr, observer) {
    var trigger = String(text || '').trim().replace(/^@[A-Za-z0-9_-]{1,32}\s+/, '').trim();
    if (!pingTriggerWords[trigger.toLowerCase()]) return null;
    var parts = [hops > 0 ? (hops + ' hop' + (hops === 1 ? '' : 's')) : '0 hops (direct)'];
    if (snr !== null && snr !== undefined) parts.push('SNR ' + Number(snr).toFixed(1) + 'dB');
    if (observer) parts.push('heard by ' + observer);
    return { sender: 'CoreScopeBot', text: '🏓 pong! ' + parts.join(' · '), hops: hops, snr: snr };
  }
  function getSenderColor(name) {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
      (!document.documentElement.getAttribute('data-theme') && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const palette = isDark ? SENDER_COLORS_DARK : SENDER_COLORS_LIGHT;
    return palette[hashCode(String(name)) % palette.length];
  }

  // #1751: the shared escapeHtml and stripDirectionMarks of app.js, which
  // also drop a name's direction marks for display. Pass exact=true for an
  // attribute that is read back and compared (a channel hash is the name of a
  // hashtag channel). The bodies below only run where app.js is not loaded,
  // as in the unit tests that load channels.js alone.
  function escapeHtml(str, exact) {
    if (typeof window.escapeHtml === 'function' && window.escapeHtml !== escapeHtml) return window.escapeHtml(str, exact === true);
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function plainName(str) {
    return typeof window.stripDirectionMarks === 'function' ? window.stripDirectionMarks(str) : (str == null ? '' : String(str));
  }

  function truncate(str, len) {
    if (!str) return '';
    return str.length > len ? str.slice(0, len) + '…' : str;
  }

  function formatSecondsAgo(sec) {
    if (sec < 0) sec = 0;
    if (sec < 60) return sec + 's ago';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
    if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
    return Math.floor(sec / 86400) + 'd ago';
  }

  function highlightMentions(text) {
    if (!text) return '';
    // #1751: escaped with the marks so data-node looks up the exact name;
    // the visible text drops them (data-node is base64, it has none).
    return plainName(escapeHtml(text, true).replace(/@\[([^\]]+)\]/g, function(_, name) {
      const safeId = btoa(encodeURIComponent(name));
      return '<span class="ch-mention ch-sender-link" tabindex="0" role="button" data-node="' + safeId + '">@' + name + '</span>';
    }));
  }

  let regionChangeHandler = null;

  // --- Client-side channel decryption (#725 M2) ---

  // Check if input is a valid hex string (32 hex chars = 16 bytes)
  function isHexKey(val) {
    return /^[0-9a-fA-F]{32}$/.test(val);
  }

  // Show status message in the add-channel form (#759)
  var statusTimer = null;
  function showAddStatus(msg, type) {
    var el = document.getElementById('chAddStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = 'ch-add-status ch-add-status--' + (type || 'info');
    el.style.display = '';
    clearTimeout(statusTimer);
    if (type !== 'loading') {
      statusTimer = setTimeout(function () { el.style.display = 'none'; }, 5000);
    }
  }

  // #1087 Bug 3: single canonical persistence helper. Both the Generate
  // path and the PSK Add path route writes through this function so the
  // localStorage write happens synchronously inside the submit handler —
  // not as a side effect of subsequent UI events.
  //
  // The previous code spread storeKey() calls across multiple branches,
  // and the persistence path could be skipped entirely if the modal was
  // closed before mergeUserChannels() ran. Hence the original symptom:
  // a freshly-added channel disappeared on refresh, then "reappeared"
  // when ANOTHER channel was added (because the second add wrote the
  // entire current state, including #1).
  //
  // Returns true iff the key was successfully stored AND a re-read
  // confirms it landed in localStorage. Returns false on quota / other
  // storage failure so callers can surface an error.
  function persistAddedChannel(channelName, keyHex, label) {
    if (!channelName || !keyHex) return false;
    try {
      ChannelDecrypt.storeKey(channelName, keyHex, label);
    } catch (e) {
      return false;
    }
    // Verify the write by re-reading. localStorage can silently drop
    // writes under quota pressure, and we want callers to know.
    try {
      var keys = (typeof ChannelDecrypt.getStoredKeys === 'function')
        ? ChannelDecrypt.getStoredKeys()
        : JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}');
      if (!keys || keys[channelName] !== keyHex) return false;
      // Polish MINOR-3: also verify the label round-tripped when one was supplied.
      // Labels live in a separate storage bucket and could fail independently
      // of the key write — caller deserves to know if the friendly name didn't land.
      var trimmed = (typeof label === 'string') ? label.trim() : '';
      if (trimmed) {
        var stored = (typeof ChannelDecrypt.getLabel === 'function')
          ? ChannelDecrypt.getLabel(channelName)
          : ((typeof ChannelDecrypt.getLabels === 'function')
              ? (ChannelDecrypt.getLabels()[channelName] || '')
              : '');
        if (stored !== trimmed) return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  // Add a user channel by name (#channelname) or hex key.
  // `label` (#1020) is an optional friendly name shown in the sidebar instead
  // of "psk:<hex8>" — stored alongside the key in localStorage.
  async function addUserChannel(val, label) {
    var displayName = val.startsWith('#') ? val : (isHexKey(val) ? val.substring(0, 8) + '…' : '#' + val);
    showAddStatus('Decrypting ' + displayName + ' messages…', 'loading');
    var channelName, keyHex;
    try {
      if (val.startsWith('#')) {
        channelName = val;
        var keyBytes = await ChannelDecrypt.deriveKey(channelName);
        keyHex = ChannelDecrypt.bytesToHex(keyBytes);
      } else if (isHexKey(val)) {
        keyHex = val.toLowerCase();
        channelName = 'psk:' + keyHex.substring(0, 8);
      } else {
        // Try with # prefix if user forgot
        channelName = '#' + val;
        var keyBytes2 = await ChannelDecrypt.deriveKey(channelName);
        keyHex = ChannelDecrypt.bytesToHex(keyBytes2);
      }

      // #1020/#1087: persist optional user-supplied label alongside the key
      // through the canonical helper (verified read-back).
      if (!persistAddedChannel(channelName, keyHex, label)) {
        showAddStatus('Failed to save channel — browser storage may be full', 'error');
        return;
      }

      // Compute channel hash byte to find matching encrypted channels
      var keyBytes3 = ChannelDecrypt.hexToBytes(keyHex);
      var hashByte = await ChannelDecrypt.computeChannelHash(keyBytes3);

      // Add to sidebar or merge with existing encrypted channel
      mergeUserChannels();
      renderChannelList();

      // Auto-select and start decrypting
      var targetHash = 'user:' + channelName;
      // Check if there's an existing encrypted channel with this hash byte
      var existingEncrypted = channels.find(function (ch) {
        return ch.encrypted && String(ch.hash) === String(hashByte);
      });
      if (existingEncrypted) {
        targetHash = existingEncrypted.hash;
      }
      var selectResult = await selectChannel(targetHash, { userKey: keyHex, channelHashByte: hashByte, channelName: channelName });

      // #1020: derive count from selectChannel's reported result, not from a
      // DOM scrape that can race with rendering.
      var msgCount = (selectResult && typeof selectResult.messageCount === 'number')
        ? selectResult.messageCount
        : (Array.isArray(messages) ? messages.length : 0);
      var displayLabel = (typeof label === 'string' && label.trim()) ? label.trim() :
        (channelName.startsWith('psk:') ? 'Custom channel (' + channelName.substring(4) + ')' : channelName);
      if (selectResult && selectResult.wrongKey) {
        showAddStatus('Key does not match any packets for ' + displayLabel, 'error');
      } else if (msgCount > 0) {
        showAddStatus('Added ' + displayLabel + ' — ' + msgCount + ' messages decrypted', 'success');
      } else {
        showAddStatus('Added ' + displayLabel + ' — no messages found yet', 'warn');
      }
    } catch (err) {
      showAddStatus('Failed to decrypt', 'error');
    }
  }

  // Merge user-stored keys into the channel list.
  // If a stored key matches a server-known channel, mark that channel as
  // userAdded so the close button appears // EMOJI-OK: prior glyph reference — otherwise the user has no way to
  // remove a key they added but that the server already knows about.
  function mergeUserChannels() {
    var keys = ChannelDecrypt.getStoredKeys();
    var labels = (typeof ChannelDecrypt.getLabels === 'function') ? ChannelDecrypt.getLabels() : {};
    var names = Object.keys(keys);
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var label = labels[name] || '';
      var matched = false;
      for (var j = 0; j < channels.length; j++) {
        var ch = channels[j];
        if (ch.name === name || ch.hash === name || ch.hash === ('user:' + name)) {
          ch.userAdded = true;
          if (label) ch.userLabel = label;
          matched = true;
          break;
        }
      }
      if (!matched) {
        channels.push({
          hash: 'user:' + name,
          name: name,
          userLabel: label,
          messageCount: 0,
          lastActivityMs: 0,
          lastSender: '',
          lastMessage: 'Encrypted — click to decrypt',
          encrypted: true,
          userAdded: true
        });
      }
    }
  }

  // Removes a user-stored channel key (and its label) and updates the
  // channel list/selection to match. Extracted from the remove-button click
  // handler so it's directly testable; the handler still owns the confirm()
  // gate.
  function removeUserChannelKey(channelHash) {
    if (!channelHash) return;
    var ch = channels.find(function (c) { return c.hash === channelHash; });
    var chName = channelHash.startsWith('user:')
      ? channelHash.substring(5)
      : (ch && ch.name) || channelHash;
    ChannelDecrypt.removeKey(chName);
    if (channelHash.startsWith('user:')) {
      // Pure user-added channel — drop from the list entirely.
      channels = channels.filter(function (c) { return c.hash !== channelHash; });
      if (selectedHash === channelHash) {
        selectedHash = null;
        messages = [];
        history.replaceState(null, '', channelsUrl('#/channels'));
        var msgEl2 = document.getElementById('chMessages');
        if (msgEl2) msgEl2.innerHTML = '<div class="ch-empty">Choose a channel from the sidebar to view messages</div>';
        var header2 = document.getElementById('chHeader');
        if (header2) header2.querySelector('.ch-header-text').textContent = 'Select a channel';
      }
    } else if (ch) {
      // Server-known channel: keep the row, just unmark as user-added so
      // the close button disappears until they re-add a key. // EMOJI-OK: prior glyph reference
      ch.userAdded = false;
      // F2 (#152 follow-up): also clear the label now. mergeClientChannelState()
      // no longer carries userLabel from the previous list either way, but
      // clearing it here means the UI stops showing it immediately instead
      // of waiting for the next channel-list refresh.
      delete ch.userLabel;
      // If this was the selected channel, clear decrypted messages since
      // the key is gone — they can't be re-decrypted without re-adding it.
      if (selectedHash === channelHash) {
        messages = [];
        var msgEl2 = document.getElementById('chMessages');
        if (msgEl2) msgEl2.innerHTML = '<div class="ch-empty">Key removed — add a key to decrypt messages</div>';
      }
    }
    renderChannelList();
  }

  // Fetch and decrypt GRP_TXT packets client-side (M5: delta fetch + cache)
  async function fetchAndDecryptChannel(keyHex, channelHashByte, channelName, opts) {
    opts = opts || {};
    var keyBytes = ChannelDecrypt.hexToBytes(keyHex);

    // N2 (#152 follow-up): the cache must be region-scoped. A channel's
    // decrypted message set depends on which observers the current region
    // filter includes, so a cache entry primed under one region (e.g. "All"
    // or SJC) must never answer a fetch for a different region (e.g. OAK or
    // MRY). ChannelDecrypt owns the key format so removeKey() can clear
    // every region of a channel.
    var rp = RegionFilter.getRegionParam();
    var cacheKey = ChannelDecrypt.channelCacheKey(channelName || String(channelHashByte), rp);
    // A stale request (superseded by a newer one, or no longer the current
    // selection/region by the time a write below would happen) must not
    // persist its possibly-incomplete evidence into the cache.
    function setCacheIfFresh(key, msgs, ts, count) {
      if (opts.isStale && opts.isStale()) return;
      ChannelDecrypt.setCache(key, msgs, ts, count);
    }

    // M5: Check cache first — serve cached messages immediately
    var cached = ChannelDecrypt.getCache(cacheKey);
    var cachedMsgs = cached ? cached.messages : [];
    var lastTs = cached ? cached.lastTimestamp : '';
    var cachedCount = cached ? (cached.count || 0) : 0;

    // If we have cached messages and caller wants instant render, return them first
    if (cachedMsgs.length > 0 && !opts.forceFullDecrypt) {
      // Signal caller to render cache immediately, then do delta fetch
      if (opts.onCacheHit) opts.onCacheHit(cachedMsgs);
    }

    // Fetch packets from API — get all payload_type=5 (GRP_TXT/CHAN)
    var qs = (rp ? '&region=' + encodeURIComponent(rp) : '');
    var data;
    try {
      data = await api('/packets?limit=1000&type=5' + qs, { ttl: 10000 });
    } catch (e) {
      return { messages: cachedMsgs, error: 'Failed to fetch packets: ' + e.message, fromCache: cachedMsgs.length > 0 };
    }

    var packets = data.packets || [];
    // Filter for GRP_TXT (encrypted) packets matching our channel hash byte
    var candidates = [];
    for (var i = 0; i < packets.length; i++) {
      var p = packets[i];
      var dj;
      try { dj = typeof p.decoded_json === 'string' ? JSON.parse(p.decoded_json) : p.decoded_json; }
      catch (e) { continue; }
      if (!dj) continue;

      if (dj.type === 'CHAN' && dj.channel === channelName) {
        candidates.push({ type: 'already_decrypted', decoded: dj, packet: p });
      } else if (dj.type === 'GRP_TXT' && dj.encryptedData && dj.mac) {
        if (dj.channelHash === channelHashByte) {
          candidates.push({ type: 'encrypted', decoded: dj, packet: p });
        }
      }
    }

    // M5: Cache invalidation — if total candidate count changed, re-decrypt everything
    var totalCandidates = candidates.length;
    var needFullDecrypt = (totalCandidates !== cachedCount) || opts.forceFullDecrypt;

    // M5: Delta fetch — only decrypt packets newer than lastTs
    if (!needFullDecrypt && cachedMsgs.length > 0 && lastTs) {
      var reconciledCache = reconcileCandidateEvidenceIntoCache(cachedMsgs, candidates);
      cachedMsgs = reconciledCache.messages;

      // Filter candidates to only those newer than cached lastTimestamp
      var newCandidates = candidates.filter(function (c) {
        var ts = c.packet.first_seen || c.packet.timestamp || '';
        return ts > lastTs;
      });

      if (newCandidates.length === 0) {
        // Nothing new to decrypt. Persist only when the API enriched the
        // evidence so legacy caches gain the badge on this render.
        if (reconciledCache.changed) {
          setCacheIfFresh(cacheKey, cachedMsgs, lastTs, totalCandidates);
        }
        return { messages: cachedMsgs, fromCache: true };
      }

      // Decrypt only new candidates
      var newDecrypted = await decryptCandidates(keyBytes, newCandidates);
      if (newDecrypted.wrongKey) {
        if (reconciledCache.changed) {
          setCacheIfFresh(cacheKey, cachedMsgs, lastTs, totalCandidates);
        }
        return { messages: cachedMsgs, wrongKey: true };
      }

      // Merge: cached + new, deduplicate by packetHash, sort chronologically
      var merged = deduplicateAndMerge(cachedMsgs, newDecrypted.messages);
      var newLastTs = merged.length ? merged[merged.length - 1].timestamp : lastTs;
      setCacheIfFresh(cacheKey, merged, newLastTs, totalCandidates);
      return { messages: merged, deltaCount: newDecrypted.messages.length };
    }

    if (candidates.length === 0) {
      // N2 (#152 follow-up): zero candidates for the current (region-scoped)
      // fetch must render as empty, never leftover content from a stale or
      // foreign-region cache entry. R4-4: drop this region's entry too, so
      // the next visit doesn't flash the outdated history before its fetch
      // answers — unless a newer request owns the cache by now.
      if (cached && !(opts.isStale && opts.isStale())) ChannelDecrypt.deleteCache(cacheKey);
      return { messages: [], empty: true };
    }

    // Full decrypt
    var result = await decryptCandidates(keyBytes, candidates);
    if (result.wrongKey) {
      return { messages: result.messages, wrongKey: true };
    }

    var decrypted = result.messages;
    // Sort chronologically (oldest first)
    decrypted.sort(function (a, b) {
      var ta = a.timestamp || '';
      var tb = b.timestamp || '';
      return ta.localeCompare(tb);
    });

    // M5: Cache results
    var newLastTimestamp = decrypted.length ? decrypted[decrypted.length - 1].timestamp : '';
    setCacheIfFresh(cacheKey, decrypted, newLastTimestamp, totalCandidates);

    return { messages: decrypted };
  }

  /** Decrypt an array of candidate packets. Returns { messages, wrongKey }. */
  async function decryptCandidates(keyBytes, candidates) {
    // Sort newest first for progressive rendering
    candidates.sort(function (a, b) {
      var ta = a.packet.first_seen || a.packet.timestamp || '';
      var tb = b.packet.first_seen || b.packet.timestamp || '';
      return tb.localeCompare(ta);
    });

    var decrypted = [];
    var macFailCount = 0;
    var macCheckCount = 0;

    for (var j = 0; j < candidates.length; j++) {
      var c = candidates[j];

      if (c.type === 'already_decrypted') {
        var d = c.decoded;
        var sender = d.sender || 'Unknown';
        var text = d.text || '';
        var ci = text.indexOf(': ');
        if (ci > 0 && ci < 50 && text.substring(0, ci) === sender) {
          text = text.substring(ci + 2);
        }
        var alreadyDecObserver = c.packet.observer_name || null;
        decrypted.push({
          sender: sender, text: text,
          timestamp: c.packet.first_seen || c.packet.timestamp,
          sender_timestamp: d.sender_timestamp || null,
          packetHash: c.packet.hash, packetId: c.packet.id,
          hops: d.path_len || 0, snr: c.packet.snr || null,
          observers: c.packet.observer_name ? [c.packet.observer_name] : [],
          scope: c.packet.scope_name || null,
          routeType: c.packet.route_type ?? null,
          observedPathHashSizes: normalizeObservedPathHashSizes(c.packet),
          senderPathHashSize: senderSizeFromRawHex(c.packet.raw_hex),
          repeats: 1,
          botReply: pingBotReply(text, d.path_len || 0, c.packet.snr || null, alreadyDecObserver)
        });
        continue;
      }

      macCheckCount++;
      var result = await ChannelDecrypt.decryptPacket(keyBytes, c.decoded.mac, c.decoded.encryptedData);
      if (result) {
        macFailCount = 0;
        var decObserver = c.packet.observer_name || null;
        decrypted.push({
          sender: result.sender, text: result.message,
          timestamp: c.packet.first_seen || c.packet.timestamp,
          sender_timestamp: result.timestamp || null,
          packetHash: c.packet.hash, packetId: c.packet.id,
          hops: 0, snr: c.packet.snr || null,
          observers: c.packet.observer_name ? [c.packet.observer_name] : [],
          scope: c.packet.scope_name || null,
          routeType: c.packet.route_type ?? null,
          observedPathHashSizes: normalizeObservedPathHashSizes(c.packet),
          senderPathHashSize: senderSizeFromRawHex(c.packet.raw_hex),
          repeats: 1,
          botReply: pingBotReply(result.message, 0, c.packet.snr || null, decObserver)
        });
      } else {
        macFailCount++;
        if (macCheckCount >= 10 && macFailCount >= macCheckCount) {
          return { messages: decrypted, wrongKey: true };
        }
      }
    }

    return { messages: decrypted, wrongKey: false };
  }

  /** Merge cached and new messages, deduplicate by packetHash, sort chronologically. */
  function deduplicateAndMerge(cached, newMsgs) {
    var seen = new Map();
    var merged = [];
    // Add cached first
    for (var i = 0; i < cached.length; i++) {
      var key = cached[i].packetHash || ('idx:' + i);
      if (!seen.has(key)) {
        seen.set(key, merged.length);
        merged.push(withObservedPathHashSizes(cached[i]));
      } else {
        var cachedIndex = seen.get(key);
        merged[cachedIndex] = withObservedPathHashSizes(merged[cachedIndex], cached[i]);
      }
    }
    // Add new
    for (var j = 0; j < newMsgs.length; j++) {
      var key2 = newMsgs[j].packetHash || ('new:' + j);
      if (!seen.has(key2)) {
        seen.set(key2, merged.length);
        merged.push(withObservedPathHashSizes(newMsgs[j]));
      } else {
        var existingIndex = seen.get(key2);
        merged[existingIndex] = withObservedPathHashSizes(merged[existingIndex], newMsgs[j]);
      }
    }
    merged.sort(function (a, b) {
      var ta = a.timestamp || '';
      var tb = b.timestamp || '';
      return ta.localeCompare(tb);
    });
    return merged;
  }

  // #1033: a Channels URL carries the region selection as ?region=, as the
  // Packets URL does, so a copied link or a reload keeps the filter. `query`
  // is the page's own parameters ('node=…'), already encoded.
  function channelsUrl(path, query) {
    var rp = RegionFilter.getRegionParam();
    var parts = query ? [query] : [];
    if (rp) parts.push('region=' + encodeURIComponent(rp));
    return path + (parts.length ? '?' + parts.join('&') : '');
  }

  // #1033: put the current selection in the hash (removed for all regions),
  // keeping the route and any other parameter. Runs on the page's first
  // render and after each change in the control; the route check covers a
  // region load that finishes after the user has left Channels.
  function syncRegionInUrl() {
    if (/^#\/channels(?:[/?]|$)/.test(String(location.hash || ''))) RegionFilter.syncUrlRegion({ add: true });
  }

  function init(app, routeParam) {
    var _initUrlParams = getHashParams();
    var _pendingNode = _initUrlParams.get('node');
    var suggestGen = ++_suggestGen;
    _suggestOn = false;
    _pendingAdd = null;

    app.innerHTML = `<div class="ch-layout">
      <div class="ch-sidebar" aria-label="Channel list">
        <div class="ch-sidebar-header">
          <div class="ch-sidebar-title"><span class="ch-icon"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-chats"/></svg></span> Channels</div>
          <div id="chRegionFilter" class="region-filter-container ch-header-region"></div>
          <button type="button" id="chAddChannelBtn" class="ch-add-channel-btn"
                  aria-label="Add channel" title="Add a channel — generate, paste a key, or monitor a hashtag">+ Add</button>
        </div>
        <div id="chAddStatus" class="ch-add-status" style="display:none"></div>
        <div class="ch-load-failure" id="chLoadFailure" hidden></div>
        <div class="ch-channel-list" id="chList" role="listbox" aria-label="Channels">
          <div class="ch-loading">Loading channels…</div>
        </div>
        <div class="ch-sidebar-resize" aria-hidden="true"></div>
        <div id="chRowMenu" class="ch-row-menu" role="menu" aria-label="Channel actions" hidden></div>
      </div>
      <!-- #1034 PR1: Add Channel modal -->
      <div id="chAddChannelModal" class="modal-overlay ch-modal-overlay hidden" role="dialog" aria-modal="true" aria-labelledby="chModalTitle" hidden>
        <div class="modal ch-modal" role="document">
          <button type="button" class="modal-close ch-modal-close" id="chModalClose" data-action="ch-modal-close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          <h3 id="chModalTitle">Add Channel</h3>
          <div class="ch-modal-callout" role="note">
            <span class="status-warn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span> Channels are saved to <strong>THIS browser only</strong>. They won't appear on other devices or browsers, and clearing browser data will remove them.
          </div>

          <section class="ch-modal-section" aria-labelledby="chSecGenTitle">
            <h4 id="chSecGenTitle" class="ch-modal-section-title">Generate PSK Channel</h4>
            <p class="ch-modal-section-hint">Create a new private channel with a random key. Share the QR code with others to add it.</p>
            <div class="ch-modal-row">
              <input type="text" id="chGenerateName" class="ch-modal-input" placeholder="Channel name (e.g. My Crew)" aria-label="Channel name" spellcheck="false">
              <button type="button" id="chGenerateBtn" class="btn-primary">Generate &amp; Show QR</button>
            </div>
            <div id="qr-output" class="ch-qr-output" aria-live="polite"></div>
          </section>

          <section class="ch-modal-section" aria-labelledby="chSecPskTitle">
            <h4 id="chSecPskTitle" class="ch-modal-section-title">Add Private Channel (PSK)</h4>
            <p class="ch-modal-section-hint">Paste a 32-character hex key someone shared with you, or scan their QR code.</p>
            <div class="ch-modal-row">
              <input type="text" id="chPskKey" class="ch-modal-input ch-modal-input--mono"
                     placeholder="32-char hex key (0-9, a-f)"
                     pattern="[0-9a-fA-F]{32}"
                     maxlength="32"
                     aria-label="32-character hex PSK key" spellcheck="false" autocomplete="off">
              <button type="button" id="scan-qr-btn" class="ch-modal-btn-secondary" title="Scan a meshcore:// channel QR with your camera"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-camera"/></svg> Scan QR</button>
            </div>
            <div class="ch-modal-row">
              <input type="text" id="chPskName" class="ch-modal-input" placeholder="Display name (optional)" aria-label="Optional display name" spellcheck="false">
              <button type="button" id="chPskAddBtn" class="btn-primary">Add</button>
            </div>
            <div id="chPskError" class="ch-modal-error" style="display:none" role="alert"></div>
          </section>

          <section class="ch-modal-section" aria-labelledby="chSecTagTitle">
            <h4 id="chSecTagTitle" class="ch-modal-section-title">Monitor Hashtag Channel</h4>
            <p class="ch-modal-section-hint">Decrypt traffic on a public hashtag channel by deriving the key from its name.</p>
            <div class="ch-modal-row ch-hashtag-row">
              <span class="ch-hashtag-prefix" aria-hidden="true">#</span>
              <input type="text" id="chHashtagName" class="ch-modal-input"
                     placeholder="meshcore"
                     aria-label="Hashtag channel name (without #)" spellcheck="false" autocomplete="off">
              <button type="button" id="chHashtagBtn" class="btn-primary">Monitor</button>
            </div>
            <div class="ch-modal-warn"><span class="status-warn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span> Case-sensitive — <code>#meshcore</code> ≠ <code>#MeshCore</code></div>
          </section>

          <!-- Shared channel proposals: filled by channel-proposals.js only
               when public suggestions are enabled on this server. -->
          <section class="ch-modal-section" id="chSuggestSection" aria-labelledby="chSecSuggestTitle" hidden></section>

          <div class="ch-modal-footer">
            <span class=""><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg></span> Keys stay in your browser — CoreScope is a passive observer that monitors and decrypts traffic but cannot transmit over RF. Use a saved channel's actions menu to share or remove it.
          </div>
        </div>
      </div>

      <!-- #1087 Bug 4: dedicated Share modal — separate from the Add
           Channel modal above. Add = INPUT (paste/scan/generate). Share
           = OUTPUT (display existing key as QR + URL + copyable text).
           Reusing the Add modal for Share confused intent and let the
           QR section bleed into the Add submit flow. -->
      <div id="chShareModal" class="modal-overlay ch-modal-overlay hidden" role="dialog" aria-modal="true" aria-labelledby="chShareModalTitle" hidden>
        <div class="modal ch-modal ch-share-modal" role="document">
          <button type="button" class="modal-close ch-modal-close" id="chShareModalClose" data-action="ch-share-modal-close" aria-label="Close"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></button>
          <h3 id="chShareModalTitle" class="ch-share-modal-title">Share Channel</h3>
          <div class="ch-share-modal-body">
            <div id="chShareQr" class="ch-share-qr" aria-live="polite"></div>
            <div class="ch-share-field-group">
              <label class="ch-share-label" for="chShareKey">Hex Key</label>
              <div class="ch-share-row">
                <input type="text" id="chShareKey" data-share-field="key" class="ch-modal-input ch-modal-input--mono" readonly aria-label="Channel hex key">
                <button type="button" class="ch-modal-btn-secondary" data-share-copy="key" aria-label="Copy hex key"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-clipboard-text"/></svg> Copy</button>
              </div>
            </div>
            <div class="ch-modal-warn" role="note">
              <span class="status-warn"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-warning"/></svg></span> Privacy: only share with trusted people. Anyone with this key can read all messages on this channel.
            </div>
          </div>
        </div>
      </div>
      <div class="ch-main" role="region" aria-label="Channel messages">
        <div class="ch-main-header" id="chHeader">
          <button type="button" class="ch-back" data-action="ch-back"
                  aria-label="Back to channel list" title="Back">‹</button>
          <span class="ch-header-text">Select a channel</span>
        </div>
        <div class="ch-messages" id="chMessages">
          <div class="ch-empty">Choose a channel from the sidebar to view messages</div>
        </div>
        <span id="chAriaLive" class="sr-only" aria-live="polite"></span>
        <button class="ch-scroll-btn hidden" id="chScrollBtn">↓ New messages</button>
      </div>
    </div>`;

    // After the region list loads: it drops saved codes no observer has.
    Promise.resolve(RegionFilter.init(document.getElementById('chRegionFilter'))).then(syncRegionInUrl);

    // #1409: Do NOT force-enable encrypted-channel visibility on init. The
    // operator-facing toggle (read at the includeEncrypted gate in
    // loadChannels) drives whether the API returns the 246+ encrypted
    // placeholders. Default is OFF (hidden); a future user-facing toggle
    // writes the flag explicitly.

    regionChangeHandler = RegionFilter.onChange(function () {
      syncRegionInUrl();
      loadChannels(true).then(async function () {
        if (!selectedHash) return;
        var selCh = channels.find(function (c) { return c.hash === selectedHash; });
        if (selCh && selCh.encrypted) {
          // F1 (#152 follow-up): an encrypted (user:* or key-matched) row has
          // no REST messages for refreshMessages() to refetch — it used to
          // just return, which left an in-flight decrypt stuck on
          // "Decrypting messages…" once its own staleness check discarded
          // the result (the region changed under it), and left a finished
          // decrypt showing the previous region's messages. Re-run the
          // selection instead: it redoes the key lookup and decrypt fetch
          // for the new region without closing the conversation
          // (selectedHash/URL stay put).
          await selectChannel(selectedHash);
          return;
        }
        await refreshMessages({ regionSwitch: true, forceNoCache: true });
      });
    });

    // #1034 PR1: Add Channel modal wiring (replaces inline form)
    var modalEl = document.getElementById('chAddChannelModal');
    function openAddModal() {
      if (!modalEl) return;
      modalEl.classList.remove('hidden');
      modalEl.removeAttribute('hidden');
      var first = document.getElementById('chGenerateName');
      if (first) try { first.focus(); } catch (e) { /* noop */ }
    }
    function closeAddModal() {
      if (!modalEl) return;
      modalEl.classList.add('hidden');
      modalEl.setAttribute('hidden', '');
      var err = document.getElementById('chPskError');
      if (err) { err.style.display = 'none'; err.textContent = ''; }
    }
    var addBtn = document.getElementById('chAddChannelBtn');
    if (addBtn) addBtn.addEventListener('click', openAddModal);

    // Shared channel proposals: the suggest form lives in the Add modal and
    // #/channels?view=proposals opens the admin review dialog.
    if (window.ChannelProposals) {
      window.ChannelProposals.mount({
        root: app,
        suggestSection: document.getElementById('chSuggestSection'),
        view: _initUrlParams.get('view'),
        filter: _initUrlParams.get('filter'),
        // Called once per approval, from the admin decision or, with
        // auto-approval, from the suggest form's poller (#232).
        onApproved: refreshChannelList,
        // #251: the server leaves a revoked channel out of /channels; reload
        // so the list (and an open conversation on it) follows at once.
        onRevoked: refreshChannelList
      });
    }
    if (modalEl) {
      modalEl.addEventListener('click', function (e) {
        // Close on overlay backdrop click or any [data-action=ch-modal-close]
        var closeEl = e.target.closest('[data-action="ch-modal-close"]');
        if (closeEl || e.target === modalEl) {
          e.preventDefault();
          closeAddModal();
        }
      });
      // #428 — Escape must work no matter what's focused, so this stays on
      // document rather than a page container; stored and removed in
      // destroy() so it doesn't keep firing (and stacking) on later pages.
      _chAddModalEscHandler = function (e) {
        if (e.key === 'Escape' && !modalEl.classList.contains('hidden')) {
          closeAddModal();
        }
      };
      document.addEventListener('keydown', _chAddModalEscHandler);
    }

    // #1087 Bug 4: dedicated Share modal wiring.
    // Polish follow-up: focus trap on open + restore focus on close (a11y).
    var shareModalEl = document.getElementById('chShareModal');
    var _shareModalTrigger = null;
    var _shareModalKeyHandler = null;
    // QR capacity bound: qrcode(0,'M') auto-detects smallest version, but
    // very long display labels can overflow. URL = scheme(~30) + 32-char
    // secret + encoded(name). Cap encoded label budget to keep total URL
    // comfortably under the version-10 ECC-M payload (~213 bytes).
    var SHARE_LABEL_MAX = 64;
    function _truncateForQr(name) {
      if (!name) return '';
      var s = String(name);
      // Encode first, then trim — encoded length is what QR sees.
      var enc = encodeURIComponent(s);
      if (enc.length <= SHARE_LABEL_MAX) return s;
      // Walk back until encoded fits; preserves UTF-8 boundaries via
      // encodeURIComponent re-check on each shrink.
      while (s.length > 0 && encodeURIComponent(s).length > SHARE_LABEL_MAX) {
        s = s.slice(0, -1);
      }
      return s;
    }
    function _trapShareModalFocus() {
      if (!shareModalEl) return;
      var focusable = shareModalEl.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      var first = focusable[0], last = focusable[focusable.length - 1];
      _shareModalKeyHandler = function (e) {
        if (e.key !== 'Tab') return;
        if (e.shiftKey) {
          if (document.activeElement === first) { e.preventDefault(); last.focus(); }
        } else {
          if (document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      };
      shareModalEl.addEventListener('keydown', _shareModalKeyHandler);
    }
    // Open the share modal in NORMAL (key present) mode. For the
    // "key not found" path, callers use openShareModalError() — both
    // routes use this same modal so users never see a native alert().
    function openShareModal(displayName, channelName, keyHex) {
      if (!shareModalEl) return;
      _shareModalTrigger = document.activeElement;
      var safeName = _truncateForQr(displayName);
      var title = document.getElementById('chShareModalTitle');
      if (title) title.textContent = 'Share: ' + plainName(safeName);
      var qrHolder = document.getElementById('chShareQr');
      var keyField = document.getElementById('chShareKey');
      var fieldsWrap = shareModalEl.querySelectorAll('.ch-share-field-group');
      for (var i = 0; i < fieldsWrap.length; i++) fieldsWrap[i].hidden = false;
      if (keyField) keyField.value = keyHex;
      if (qrHolder) {
        qrHolder.innerHTML = '';
        if (window.ChannelQR && typeof window.ChannelQR.generate === 'function') {
          // #1087 Bug 2: pass the user-facing displayName, NOT the
          // internal `psk:<hex8>` channelName lookup key.
          // #1101: qrOnly=true — render JUST the QR image. The Share
          // modal has its own dedicated hex key field + Copy button
          // BELOW the QR; an inline URL line + Copy Key button inside
          // the QR box was redundant and visually overlapping.
          window.ChannelQR.generate(safeName, keyHex, qrHolder, { qrOnly: true });
        }
      }
      shareModalEl.classList.remove('hidden');
      shareModalEl.removeAttribute('hidden');
      _trapShareModalFocus();
      var closeBtn = document.getElementById('chShareModalClose');
      if (closeBtn) try { closeBtn.focus(); } catch (e) { /* noop */ }
    }
    // Polish: replace native alert() for missing-key share with the
    // dedicated modal in error mode (no QR/fields, just the message).
    function openShareModalError(displayName, message) {
      if (!shareModalEl) return;
      _shareModalTrigger = document.activeElement;
      var title = document.getElementById('chShareModalTitle');
      if (title) title.textContent = 'Share: ' + plainName(displayName);
      var qrHolder = document.getElementById('chShareQr');
      if (qrHolder) {
        qrHolder.innerHTML = '';
        var msg = document.createElement('div');
        msg.className = 'ch-share-error';
        msg.setAttribute('role', 'alert');
        msg.textContent = message;
        qrHolder.appendChild(msg);
      }
      var fieldsWrap = shareModalEl.querySelectorAll('.ch-share-field-group');
      for (var i = 0; i < fieldsWrap.length; i++) fieldsWrap[i].hidden = true;
      shareModalEl.classList.remove('hidden');
      shareModalEl.removeAttribute('hidden');
      _trapShareModalFocus();
      var closeBtn = document.getElementById('chShareModalClose');
      if (closeBtn) try { closeBtn.focus(); } catch (e) { /* noop */ }
    }
    function closeShareModal() {
      if (!shareModalEl) return;
      shareModalEl.classList.add('hidden');
      shareModalEl.setAttribute('hidden', '');
      if (_shareModalKeyHandler) {
        shareModalEl.removeEventListener('keydown', _shareModalKeyHandler);
        _shareModalKeyHandler = null;
      }
      // Restore focus to the trigger that opened the modal (a11y).
      if (_shareModalTrigger && typeof _shareModalTrigger.focus === 'function') {
        try { _shareModalTrigger.focus(); } catch (e) { /* noop */ }
      }
      _shareModalTrigger = null;
    }
    if (shareModalEl) {
      shareModalEl.addEventListener('click', function (e) {
        var copyBtn = e.target.closest && e.target.closest('[data-share-copy]');
        if (copyBtn) {
          e.preventDefault();
          // #1101: only the hex key is copyable from the share modal;
          // the URL field was removed, so the data-share-copy attribute
          // is informational only — the source is always #chShareKey.
          var src = document.getElementById('chShareKey');
          if (src) {
            try { src.select(); } catch (e2) {}
            var doneCopy = function () {
              var orig = copyBtn.textContent;
              copyBtn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-check"/></svg> Copied';
              setTimeout(function () { copyBtn.textContent = orig; }, 1200);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(src.value).then(doneCopy, doneCopy);
            } else {
              try { document.execCommand('copy'); } catch (e2) {}
              doneCopy();
            }
          }
          return;
        }
        var closeEl = e.target.closest('[data-action="ch-share-modal-close"]');
        if (closeEl || e.target === shareModalEl) {
          e.preventDefault();
          closeShareModal();
        }
      });
      // #428 — see the Add-modal Esc handler note above.
      _chShareModalEscHandler = function (e) {
        if (e.key === 'Escape' && !shareModalEl.classList.contains('hidden')) {
          closeShareModal();
        }
      };
      document.addEventListener('keydown', _chShareModalEscHandler);
    }

    // Section 1: Generate PSK
    var genBtn = document.getElementById('chGenerateBtn');
    if (genBtn) genBtn.addEventListener('click', async function () {
      var nameEl = document.getElementById('chGenerateName');
      var label = nameEl ? (nameEl.value || '').trim() : '';
      // 16 random bytes -> 32-char hex
      var bytes = crypto.getRandomValues(new Uint8Array(16));
      var keyHex = ChannelDecrypt.bytesToHex(bytes);
      var channelName = 'psk:' + keyHex.substring(0, 8);
      // #1087 Bug 3: persist via canonical helper synchronously.
      if (!persistAddedChannel(channelName, keyHex, label)) {
        showAddStatus('Failed to save channel — storage full', 'error');
        return;
      }
      var qrOut = document.getElementById('qr-output');
      if (qrOut) {
        qrOut.innerHTML = '';
        // Render QR + URL + Copy Key inline.
        if (window.ChannelQR && typeof window.ChannelQR.generate === 'function') {
          // #1087 Bug 2: pass the user label (not psk:<hex8>).
          window.ChannelQR.generate(label || channelName, keyHex, qrOut);
        } else {
          qrOut.textContent = 'Key generated: ' + keyHex;
        }
      }
      mergeUserChannels();
      renderChannelList();
      showAddStatus('Generated channel ' + (label || channelName), 'success');
    });

    // Section 2: Add PSK
    var pskBtn = document.getElementById('chPskAddBtn');
    if (pskBtn) pskBtn.addEventListener('click', async function () {
      var keyEl = document.getElementById('chPskKey');
      var nameEl = document.getElementById('chPskName');
      var errEl = document.getElementById('chPskError');
      var raw = keyEl ? (keyEl.value || '').trim() : '';
      var label = nameEl ? (nameEl.value || '').trim() : '';
      if (!isHexKey(raw)) {
        if (errEl) { errEl.textContent = 'Key must be 32 hex characters (0–9, a–f).'; errEl.style.display = ''; }
        return;
      }
      if (errEl) { errEl.textContent = ''; errEl.style.display = 'none'; }
      closeAddModal();
      if (keyEl) keyEl.value = '';
      if (nameEl) nameEl.value = '';
      await addUserChannel(raw.toLowerCase(), label);
    });

    // Section 2 (cont.): Scan QR — populates #chPskKey + #chPskName
    // from a scanned meshcore://channel/add?... URL. Wiring added in
    // PR #1034/PR3 against window.ChannelQR (public/channel-qr.js).
    var scanBtn = document.getElementById('scan-qr-btn');
    if (scanBtn) scanBtn.addEventListener('click', async function () {
      var errEl = document.getElementById('chPskError');
      if (!window.ChannelQR || typeof window.ChannelQR.scan !== 'function') {
        if (errEl) {
          errEl.textContent = 'QR scanning is unavailable in this browser.';
          errEl.style.display = '';
        }
        return;
      }
      try {
        var result = await window.ChannelQR.scan();
        if (!result) return; // user cancelled
        var keyEl = document.getElementById('chPskKey');
        var nameEl = document.getElementById('chPskName');
        if (keyEl && result.secret) keyEl.value = result.secret;
        if (nameEl && result.name) nameEl.value = result.name;
        if (errEl) { errEl.textContent = ''; errEl.style.display = 'none'; }
      } catch (err) {
        if (errEl) {
          errEl.textContent = 'Scan failed: ' + (err && err.message ? err.message : 'unknown error');
          errEl.style.display = '';
        }
      }
    });

    // Section 3: Monitor Hashtag
    var tagBtn = document.getElementById('chHashtagBtn');
    if (tagBtn) tagBtn.addEventListener('click', async function () {
      var tagEl = document.getElementById('chHashtagName');
      var raw = tagEl ? (tagEl.value || '').trim() : '';
      if (!raw) return;
      // Strip a leading '#' if the user typed one — the prefix is implicit.
      if (raw.charAt(0) === '#') raw = raw.substring(1);
      if (!raw) return;
      closeAddModal();
      if (tagEl) tagEl.value = '';
      await addUserChannel('#' + raw, '');
    });

    loadObserverRegions();
    loadChannels().then(async function () {
      // Also load user-added encrypted channels into the sidebar.
      // Since #152 a successful loadChannels() has already merged and
      // rendered them, so this is an idempotent re-render there. It stays
      // for the failure path: when /channels fails, loadChannels() merges
      // nothing, and this is what still lists My Channels (the section
      // test-channel-issue-1111-e2e.js case 2 requires on first load).
      mergeUserChannels();
      renderChannelList();
      if (routeParam) await selectChannel(routeParam);
      if (_pendingNode && _pendingNode.length < 200) await showNodeDetail(_pendingNode);
      // #1326 M4: after the list, so the suggestions never replace "Loading channels…".
      if (suggestGen === _suggestGen) startSuggestions(suggestGen, _initUrlParams.get('add'), _initUrlParams.get('suggest'));
    });

    // #1454 — customizer flips the "show encrypted channels" toggle, which
    // writes localStorage and fires this event. Re-fetch the list live so
    // the operator sees the change without a page reload.
    // #428 — stored (via the assignment expression below) and removed in
    // destroy(): window outlives the page.
    window.addEventListener('mc-channels-show-encrypted-changed', _chShowEncryptedChangedHandler = function () {
      loadChannels(true);
    });

    // #89: Sidebar resize handle
    (function () {
      var sidebar = app.querySelector('.ch-sidebar');
      var handle = app.querySelector('.ch-sidebar-resize');
      var saved = localStorage.getItem('channels-sidebar-width');
      if (saved) { var w = parseInt(saved, 10); if (w >= 180 && w <= 600) { sidebar.style.width = w + 'px'; sidebar.style.minWidth = w + 'px'; } }
      var dragging = false, startX, startW;
      handle.addEventListener('mousedown', function (e) { dragging = true; startX = e.clientX; startW = sidebar.getBoundingClientRect().width; e.preventDefault(); });
      // #428 — the drag can leave the handle/sidebar bounds, so mousemove/up
      // stay on document; stored here and removed in destroy() so they
      // don't keep reacting to the mouse (and stacking) on later pages.
      var onSidebarDragMove = function (e) { if (!dragging) return; var w = Math.max(180, Math.min(600, startW + e.clientX - startX)); sidebar.style.width = w + 'px'; sidebar.style.minWidth = w + 'px'; };
      var onSidebarDragUp = function () { if (!dragging) return; dragging = false; localStorage.setItem('channels-sidebar-width', parseInt(sidebar.style.width, 10)); };
      document.addEventListener('mousemove', onSidebarDragMove);
      document.addEventListener('mouseup', onSidebarDragUp);
      _chSidebarDragHandlers = { mousemove: onSidebarDragMove, mouseup: onSidebarDragUp };
    })();

    // #90: Theme change observer — re-render messages on theme toggle
    var _themeObserver = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        if (muts[i].attributeName === 'data-theme') { if (selectedHash) renderMessages(); break; }
      }
    });
    _themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // #428 — Bind the delegated click handler to the channels page's OWN
    // container, not the shared #app (same pattern #405 used for
    // observers.js). The next page's app.innerHTML rebuild discards this
    // subtree — and the listener with it — instead of leaving it to fire
    // on every later page and stack on each revisit. The chNodePanel
    // appended later under .ch-main (see showNodeDetail) is inside
    // .ch-layout too, so delegation here still catches ch-close-node.
    var pageEl = app.querySelector('.ch-layout');
    // Event delegation for data-action buttons
    pageEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var action = btn.dataset.action;
      if (action === 'ch-close-node') closeNodeDetail();
      if (action === 'ch-back') {
        // Mobile slide-back: return to the channel list view.
        selectedHash = null;
        messages = [];
        if (window.ChannelPicture) window.ChannelPicture.reset(); // #1986
        history.replaceState(null, '', channelsUrl('#/channels'));
        document.querySelector('.ch-layout')?.classList.remove('ch-detail-open');
        var headerT = document.querySelector('#chHeader .ch-header-text');
        if (headerT) headerT.textContent = 'Select a channel';
        var msgEl = document.getElementById('chMessages');
        if (msgEl) msgEl.innerHTML = '<div class="ch-empty">Choose a channel from the sidebar to view messages</div>';
        renderChannelList();
      }
    });

    // Event delegation for channel selection (touch-friendly)
    var chListEl = document.getElementById('chList');
    // Keyboard accessibility for the role="button" remove/share spans
    // (Enter/Space). Single .closest() call with a combined selector.
    var rowMenuEl = document.getElementById('chRowMenu');
    function rowMenuTrigger(hash) {
      var all = chListEl.querySelectorAll('[data-row-menu]');
      for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-row-menu') === hash) return all[i];
      return null;
    }
    function rowMenuItems() { return Array.prototype.slice.call(rowMenuEl.querySelectorAll('[role="menuitem"]')); }
    function closeRowMenu(returnFocus) {
      if (!rowMenuEl || rowMenuEl.hidden) return;
      var hash = openRowMenuHash;
      openRowMenuHash = null;
      rowMenuEl.hidden = true;
      rowMenuEl.textContent = '';
      var trig = hash && rowMenuTrigger(hash);
      if (trig) {
        trig.setAttribute('aria-expanded', 'false');
        if (returnFocus) try { trig.focus(); } catch (e) { /* noop */ }
      }
    }
    function placeRowMenu(trig) {
      // position:fixed, right-aligned under the trigger, flipped above it when
      // there is no room below, kept inside the viewport.
      var r = trig.getBoundingClientRect();
      var vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
      var w = rowMenuEl.offsetWidth, h = rowMenuEl.offsetHeight;
      var left = Math.max(4, Math.min(r.right - w, vw - w - 4));
      var top = r.bottom + 2;
      if (top + h > vh - 4) top = Math.max(4, r.top - h - 2);
      rowMenuEl.style.left = left + 'px';
      rowMenuEl.style.top = top + 'px';
    }
    function openRowMenu(trig, focusIndex) {
      var hash = trig.getAttribute('data-row-menu');
      if (!hash) return;
      closeRowMenu(false);
      rowMenuEl.textContent = '';
      ROW_MENU_ITEMS.forEach(function (item) { rowMenuEl.appendChild(buildRowMenuItem(item, hash)); });
      rowMenuEl.hidden = false;
      openRowMenuHash = hash;
      trig.setAttribute('aria-expanded', 'true');
      placeRowMenu(trig);
      var items = rowMenuItems();
      if (items.length) items[Math.max(0, Math.min(focusIndex, items.length - 1))].focus();
    }
    // Share/Remove run after the menu has closed and focus is back on the
    // trigger, so the share dialog restores focus there and a cancelled
    // Remove leaves the user where they started.
    function shareChannel(shareHash) {
      var sCh = channels.find(function (c) { return c.hash === shareHash; });
      var channelName = shareHash.startsWith('user:')
        ? shareHash.substring(5)
        : (sCh && sCh.name) || shareHash;
      var keys = ChannelDecrypt.getStoredKeys();
      var keyHex = keys[channelName];
      // Resolve display label: explicit user label > channel.userLabel
      // > strip the psk: prefix > raw channelName.
      var labels = (typeof ChannelDecrypt.getLabels === 'function')
        ? ChannelDecrypt.getLabels() : {};
      var labelFromStore = (typeof ChannelDecrypt.getLabel === 'function')
        ? ChannelDecrypt.getLabel(channelName)
        : (labels[channelName] || '');
      var displayName = labelFromStore
        || (sCh && sCh.userLabel)
        || (channelName.indexOf('psk:') === 0
            ? 'Private Channel'
            : channelName);
      if (!keyHex) {
        openShareModalError(displayName, 'No stored key found for "' + displayName + '" — cannot share.');
        return;
      }
      if (typeof openShareModal === 'function') {
        openShareModal(displayName, channelName, keyHex);
      }
    }
    function removeChannel(channelHash) {
      // The localStorage key is the channel name. For user:-prefixed entries
      // strip the prefix; for server-known channels look up the channel
      // object so we use its display name (the hash itself isn't the key).
      var confirmCh = channels.find(function (c) { return c.hash === channelHash; });
      var confirmName = channelHash.startsWith('user:')
        ? channelHash.substring(5)
        : (confirmCh && confirmCh.name) || channelHash;
      if (!confirm('Remove channel "' + confirmName + '"?\n\nThis will permanently remove the key from this browser and clear cached messages. You will need to re-enter the key to decrypt this channel again.')) return;
      removeUserChannelKey(channelHash);
    }
    // #2023: Try again after a failed list load. One request per tap: the
    // button is disabled (same words) until the answer; the focus follows
    // the button when the load fails again.
    var loadFailureEl = document.getElementById('chLoadFailure');
    if (loadFailureEl) loadFailureEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-ch-retry]');
      if (!btn || btn.disabled) return;
      // The keyboard was on the button (the same test as RetryNotice).
      var hadFocus = document.activeElement === btn;
      btn.disabled = true;
      loadChannels(false, { bust: true }).then(function () {
        // Only while the focus is free: a visitor who moved it keeps it.
        var again = loadFailureEl.querySelector('[data-ch-retry]');
        var active = document.activeElement;
        var free = !active || active === document.body || loadFailureEl.contains(active);
        if (again && free) again.focus();
        // The load worked and the button is gone: the focus goes to the list
        // instead of falling to the document (#2023, as Map and Observers).
        else if (!again && hadFocus && free) { chListEl.tabIndex = -1; chListEl.focus({ preventScroll: true }); }
      });
    });
    // Keyboard: Enter/Space/ArrowDown on a row trigger opens the menu.
    chListEl.addEventListener('keydown', function (e) {
      var trig = e.target.closest && e.target.closest('[data-row-menu]');
      if (!trig) return;
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'ArrowUp') openRowMenu(trig, 99);
        else openRowMenu(trig, 0);
      } else if (e.key === 'Escape' && openRowMenuHash) {
        closeRowMenu(true);
      }
    });
    rowMenuEl.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRowMenu(true); return; }
      if (e.key === 'Tab') { closeRowMenu(false); return; }
      var items = rowMenuItems();
      var next = rowMenuNextIndex(e.key, items.indexOf(document.activeElement), items.length);
      if (next >= 0) { e.preventDefault(); items[next].focus(); }
    });
    rowMenuEl.addEventListener('click', function (e) {
      var item = e.target.closest('[role="menuitem"]');
      if (!item) return;
      e.stopPropagation();
      var shareHash = item.getAttribute('data-share-channel');
      var removeHash = item.getAttribute('data-remove-channel');
      closeRowMenu(true);
      if (shareHash) shareChannel(shareHash);
      else if (removeHash) removeChannel(removeHash);
    });
    // Anything outside the menu and its trigger dismisses it.
    pageEl.addEventListener('click', function (e) {
      if (!openRowMenuHash) return;
      if (e.target.closest('#chRowMenu') || e.target.closest('[data-row-menu]')) return;
      closeRowMenu(false);
    });
    chListEl.addEventListener('scroll', function () { closeRowMenu(false); });
    window.addEventListener('resize', _chRowMenuResize = function () { closeRowMenu(false); });
    chListEl.addEventListener('click', (e) => {
      // #354: the overflow trigger opens/closes the menu without selecting the row.
      const menuTrig = e.target.closest('[data-row-menu]');
      if (menuTrig) {
        e.stopPropagation();
        if (menuTrig.getAttribute('aria-expanded') === 'true') closeRowMenu(true);
        else openRowMenu(menuTrig, 0);
        return;
      }
      // Color clear button — remove color without opening picker (#681)
      const clearBtn = e.target.closest('.ch-color-clear');
      if (clearBtn && window.ChannelColors) {
        e.stopPropagation();
        var clearCh = clearBtn.getAttribute('data-channel');
        if (clearCh) { window.ChannelColors.remove(clearCh); renderChannelList(); }
        return;
      }
      // Color dot click — open picker, don't select channel
      const dot = e.target.closest('.ch-color-dot');
      if (dot && window.ChannelColorPicker) {
        e.stopPropagation();
        var ch = dot.getAttribute('data-channel');
        if (ch) ChannelColorPicker.show(ch, e.clientX, e.clientY);
        return;
      }
      const item = e.target.closest('.ch-item[data-hash], .ch-row[data-hash]');
      if (item) selectChannel(item.dataset.hash);
    });

    const msgEl = document.getElementById('chMessages');
    // #314: drop the previous #chMessages before taking the new one, so a
    // re-init cannot leave a live handler on a detached element.
    if (_chScrollEl && _chScrollEl !== msgEl) _chScrollEl.removeEventListener('scroll', onChMessagesScroll);
    _chScrollEl = msgEl;
    msgEl.addEventListener('scroll', onChMessagesScroll);
    document.getElementById('chScrollBtn')?.addEventListener('click', scrollToBottom);

    // Event delegation for node clicks and hovers (click + touchend for mobile reliability)
    function handleNodeTap(e) {
      const el = e.target.closest('[data-node]');
      if (el) {
        e.preventDefault();
        const name = decodeURIComponent(atob(el.dataset.node));
        showNodeDetail(name);
      } else if (selectedNode && !e.target.closest('.ch-node-panel')) {
        closeNodeDetail();
      }
    }
    // Keyboard support for data-node elements (Bug #82)
    msgEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        const el = e.target.closest('[data-node]');
        if (el) {
          e.preventDefault();
          const name = decodeURIComponent(atob(el.dataset.node));
          showNodeDetail(name);
        }
      }
    });

    msgEl.addEventListener('click', handleNodeTap);
    // #1986: Show picture / Hide / Show original text (channel-picture.js).
    if (window.ChannelPicture) window.ChannelPicture.attach(msgEl);
    // #2067: "airtime at least …" and "What does it cost?" explain the figure.
    if (window.MessageAirtime) {
      airtimeExplainer = new window.MessageAirtime.Explainer(msgEl, function (hash) {
        return messages.find(function (m) { return m.packetHash === hash; }) || null;
      }, { following: function () { return autoScroll; }, toBottom: scrollToBottom });
    }
    msgEl.addEventListener('click', function (e) {
      const el = e.target.closest('[data-view-path]');
      if (el && window.PacketPathMap) window.PacketPathMap.open(el.dataset.viewPath);
    });
    // touchend fires more reliably on mobile for non-button elements
    let touchMoved = false;
    msgEl.addEventListener('touchstart', () => { touchMoved = false; }, { passive: true });
    msgEl.addEventListener('touchmove', () => { touchMoved = true; }, { passive: true });
    msgEl.addEventListener('touchend', (e) => {
      if (touchMoved) return;
      const el = e.target.closest('[data-node]');
      if (el) {
        e.preventDefault();
        const name = decodeURIComponent(atob(el.dataset.node));
        showNodeDetail(name);
      } else if (selectedNode && !e.target.closest('.ch-node-panel')) {
        closeNodeDetail();
      }
    });
    let hoverTimeout = null;
    msgEl.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-node]');
      if (el) {
        clearTimeout(hoverTimeout);
        const name = decodeURIComponent(atob(el.dataset.node));
        showNodeTooltip(e, name);
      }
    });
    msgEl.addEventListener('mouseout', (e) => {
      const el = e.target.closest('[data-node]');
      if (el) {
        hoverTimeout = setTimeout(hideNodeTooltip, 100);
      }
    });
    // #86: Show tooltip on focus for keyboard users
    msgEl.addEventListener('focusin', (e) => {
      const el = e.target.closest('[data-node]');
      if (el) {
        clearTimeout(hoverTimeout);
        const name = decodeURIComponent(atob(el.dataset.node));
        showNodeTooltip(e, name);
      }
    });
    msgEl.addEventListener('focusout', (e) => {
      const el = e.target.closest('[data-node]');
      if (el) {
        hoverTimeout = setTimeout(hideNodeTooltip, 100);
      }
    });

    function processWSBatch(msgs, selectedRegions) {
      var dominated = msgs.filter(function (m) {
        // m._channelPicture: a GRP_DATA picture that channel-picture.js
        // rewrote into a channel message (#1986, handleWSBatch).
        return m.type === 'message' || (m.type === 'packet' && (m.data?.decoded?.header?.payloadTypeName === 'GRP_TXT' || m._channelPicture === true));
      });
      if (!dominated.length) return;

      var channelListDirty = false;
      var messagesDirty = false; // a new message: the list is drawn again
      var changedMessages = new Set(); // #2067: only changed, updated in place
      var seenHashes = new Set();

      for (var i = 0; i < dominated.length; i++) {
        var m = dominated[i];
        if (!shouldProcessWSMessageForRegion(m, selectedRegions, observerIataById, observerIataByName)) continue;
        var payload = m.data?.decoded?.payload;
        if (!payload) continue;

        // #1468: drop CHAN messages with no decoded channel name instead of
        // synthesizing a literal "unknown" row that renders as a fake channel
        // in the sidebar. Server-side (#1373/#1377) already filters these from
        // /api/channels; the live WebSocket router was the remaining offender.
        if (!payload.channel) continue;

        var channelName = payload.channel;
        // For live-decrypted user-added (PSK) channels, decryptLivePSKBatch
        // also stamps payload.channelKey ("user:<name>") so we route the
        // message to the correct sidebar row and to the open chat view.
        // Falls back to channelName for server-known CHAN packets.
        var channelKey = payload.channelKey || channelName;
        var rawText = payload.text || '';
        var sender = payload.sender || null;
        var displayText = rawText;

        // Parse "sender: message" format
        if (rawText && !sender) {
          var colonIdx = rawText.indexOf(': ');
          if (colonIdx > 0 && colonIdx < 50) {
            sender = rawText.slice(0, colonIdx);
            displayText = rawText.slice(colonIdx + 2);
          }
        } else if (rawText && sender) {
          var colonIdx2 = rawText.indexOf(': ');
          if (colonIdx2 > 0 && colonIdx2 < 50) {
            displayText = rawText.slice(colonIdx2 + 2);
          }
        }
        if (!sender) sender = 'Unknown';

        var ts = new Date().toISOString();
        var pktHash = m.data?.hash || m.data?.packet?.hash || null;
        var pktId = m.data?.id || null;
        var snr = m.data?.snr ?? m.data?.packet?.snr ?? payload.SNR ?? null;
        var observer = m.data?.packet?.observer_name || m.data?.observer || null;
        var scope = m.data?.scope_name || m.data?.packet?.scope_name || null;
        var routeType = m.data?.route_type ?? m.data?.packet?.route_type ?? null;
        var observedPathHashSizes = unionObservedPathHashSizes(
          m.data,
          m.data?.packet,
          payload);
        var senderSize = senderSizeFromRawHex(m.data?.raw_hex ?? m.data?.packet?.raw_hex);
        // Same path[0]-resolved area as the REST message list (server-side
        // resolveEntryPointArea, see store.go) -- already computed at
        // broadcast time, just read it here.
        var area = m.data?.area || m.data?.packet?.area || null;
        // #2067: the store's repeater count after this reception, and the
        // shortest relayed frame (message-airtime.js).
        // A message this browser decrypted with the reader's own key (a channel
        // added with a key) shows none: the server broadcasts the fields for any
        // channel message, but it cannot read these, and a reload shows none
        // (PR 2068 F4).
        var airLive = window.MessageAirtime && !payload.decryptedLocally ? window.MessageAirtime.liveFields(m.data) : null;

        // #2057: a picture's frame length and reception times, for the lines
        // under it (only while pictures are on and the text is a picture).
        var picFacts = window.ChannelPicture && window.ChannelPicture.enabled() && window.ChannelPicture.detect(displayText)
          ? window.ChannelPicture.factsFromWS(m.data) : null;

        // Update channel list entry — only once per unique packet hash
        var isFirstObservation = pktHash && !seenHashes.has(pktHash + ':' + channelKey);
        if (pktHash) seenHashes.add(pktHash + ':' + channelKey);

        // #1986: a picture text (at most 512 characters) is kept whole, so the
        // list preview can apply the message's strict rule to it.
        var lastText = window.ChannelPicture && window.ChannelPicture.previewLabel(displayText) ? displayText : truncate(displayText, 100);
        var ch = channels.find(function (c) { return c.hash === channelKey; });
        if (ch) {
          if (isFirstObservation) ch.messageCount = (ch.messageCount || 0) + 1;
          ch.lastActivityMs = Date.now();
          ch.lastSender = sender;
          ch.lastMessage = lastText;
          ch._wsSeq = ++wsActivitySeq; // #152: see mergeClientChannelState()
          channelListDirty = true;
        } else if (isFirstObservation && !hiddenChannelNames.has(channelKey)) {
          // New channel we haven't seen (not one the server hides, #251)
          channels.push({
            hash: channelKey,
            name: channelName,
            messageCount: 1,
            lastActivityMs: Date.now(),
            lastSender: sender,
            lastMessage: lastText,
            _wsSeq: ++wsActivitySeq,
          });
          channelListDirty = true;
        }

        // If this message is for the selected channel, append to messages
        if (selectedHash && channelKey === selectedHash) {
          // Deduplicate by packet hash — same message seen by multiple observers
          var existing = pktHash ? messages.find(function (msg) { return msg.packetHash === pktHash; }) : null;
          if (existing) {
            if (!existing.senderPathHashSize && senderSize) existing.senderPathHashSize = senderSize;
            existing.repeats = (existing.repeats || 1) + 1;
            if (observer && existing.observers && existing.observers.indexOf(observer) === -1) {
              existing.observers.push(observer);
              // #2057: a live message counts its own observers.
              if (existing._liveObservers) existing.observerCount = existing.observers.length;
            }
            // #2057: a loaded message has the server's count of observers
            // but not their names, so this reception may or may not come
            // from a new one. Its count is no longer known: a picture's meta
            // line says the plain "N× heard" until the next load brings the
            // server's count back.
            if (!existing._liveObservers) {
              existing.observerCount = undefined;
              existing._observersUnknown = true;
            }
            // #2057: heard again: a picture's "Sent more than once" reads it.
            if (picFacts && picFacts.lastHeard) existing.lastHeard = picFacts.lastHeard;
            existing.observedPathHashSizes = unionObservedPathHashSizes(existing, observedPathHashSizes);
            // #2067: the airtime grows to the store's count.
            if (window.MessageAirtime) window.MessageAirtime.grow(existing, airLive);
            // #1498 round-1 finding #2: a WS-arriving observer update on a
            // REST-loaded message must be stamped so the next REST tick
            // doesn't stomp it. Without this, the new observer disappears.
            existing._fromWS = true;
            existing._wsAt = Date.now();
            changedMessages.add(existing);
          } else {
            var wsHops = payload.path_len || 0;
            var liveMsg = {
              sender: sender,
              text: displayText,
              timestamp: ts,
              sender_timestamp: payload.sender_timestamp || null,
              packetId: pktId,
              packetHash: pktHash,
              repeats: 1,
              observers: observer ? [observer] : [],
              hops: wsHops,
              snr: snr,
              scope: scope,
              routeType: routeType,
              area: area,
              observedPathHashSizes: observedPathHashSizes,
              senderPathHashSize: senderSize,
              botReply: pingBotReply(displayText, wsHops, snr, observer),
              // #1498: mark as WS-pushed so a later REST replacement
              // (selectChannel / refreshMessages) can merge instead of
              // stomp. Without this flag the REST response wipes any
              // live messages that landed during the in-flight fetch.
              _fromWS: true,
              _wsAt: Date.now(),
              // #2057: its observers are the ones this page saw.
              observerCount: observer ? 1 : undefined,
              _liveObservers: true,
            };
            // #2057: a live picture gets the lines a loaded one gets.
            if (picFacts) {
              liveMsg.airBytes = picFacts.airBytes;
              liveMsg.first_seen = picFacts.firstSeen;
              liveMsg.lastHeard = picFacts.lastHeard;
            }
            // #2067: its airtime, from this first reception on.
            if (airLive) {
              liveMsg.relayHashCount = airLive.relayHashCount;
              liveMsg.minFrameBytes = airLive.minFrameBytes;
            }
            messages.push(liveMsg);
            messagesDirty = true;
          }
        }
      }

      if (channelListDirty) {
        channels.sort(function (a, b) { return (b.lastActivityMs || 0) - (a.lastActivityMs || 0); });
        renderChannelList();
      }
      // #2067: receptions of messages already shown change them in place: no
      // redraw, no scroll, no "New message received".
      if (!messagesDirty && changedMessages.size) patchMessages(changedMessages);
      if (messagesDirty) {
        renderMessages();
        // Update header count
        var ch2 = channels.find(function (c) { return c.hash === selectedHash; });
        var header = document.getElementById('chHeader');
        if (header && ch2) {
          setChannelHeader(header, ch2.name || 'Channel ' + selectedHash, messages.length, ch2.oldestMessage || oldestTimestamp(messages), '');
        }
        var msgEl = document.getElementById('chMessages');
        if (msgEl && autoScroll) scrollToBottom();
        else {
          document.getElementById('chScrollBtn')?.classList.remove('hidden');
          var liveEl = document.getElementById('chAriaLive');
          if (liveEl) liveEl.textContent = 'New message received';
        }
      }
    }

    // Every live batch goes through here: the page's own socket handler
    // (wsHandler, with the regions as they were when the batch came) and the
    // tests. #2058: the socket handler used to skip it, so a channel-data
    // picture showed only after a reload.
    function handleWSBatch(msgs, regions) {
      var selectedRegions = regions === undefined ? getSelectedRegionsSnapshot() : regions;
      // #1986: a channel-data picture counts as one message of its channel,
      // like the text message the server lists for it.
      if (window.ChannelPicture) msgs = window.ChannelPicture.rewriteWSBatch(msgs);
      processWSBatch(msgs, selectedRegions);
    }

    // Pre-pass: rewrite encrypted GRP_TXT live packets into decrypted form
    // when a stored PSK key matches their channel hash byte (#1029 — live
    // PSK decrypt). Without this, users viewing a PSK-decrypted channel
    // had to refresh the page to see new messages.
    async function decryptLivePSKBatch(msgs) {
      if (typeof ChannelDecrypt === 'undefined' ||
          typeof ChannelDecrypt.tryDecryptLive !== 'function') {
        return;
      }
      // Quick scan: do any messages look like encrypted GRP_TXT?
      var anyEncrypted = false;
      for (var i = 0; i < msgs.length; i++) {
        var p = msgs[i] && msgs[i].data && msgs[i].data.decoded && msgs[i].data.decoded.payload;
        if (p && p.type === 'GRP_TXT' && p.encryptedData && p.mac) { anyEncrypted = true; break; }
      }
      if (!anyEncrypted) return;
      var keyMap;
      try { keyMap = await ChannelDecrypt.buildKeyMap(); } catch (e) { return; }
      if (!keyMap || keyMap.size === 0) return;
      for (var j = 0; j < msgs.length; j++) {
        var m = msgs[j];
        var payload = m && m.data && m.data.decoded && m.data.decoded.payload;
        if (!payload || payload.type !== 'GRP_TXT' || !payload.encryptedData || !payload.mac) continue;
        var dec;
        try { dec = await ChannelDecrypt.tryDecryptLive(payload, keyMap); } catch (e) { dec = null; }
        if (!dec) continue;
        // Rewrite payload into a CHAN-like shape so processWSBatch picks it
        // up as a real message instead of an encrypted blob. Keep the original
        // hash byte for any downstream consumer that wants it.
        payload.channel = dec.channelName;
        // For user-added PSK channels the sidebar entry & selectedHash use a
        // "user:<name>" key (see addUserChannel). Stamp the canonical key on
        // the payload so processWSBatch routes the live message to the
        // correct sidebar row and to the open chat view instead of dropping
        // it / creating a duplicate plain entry. Falls back to the raw name
        // for non-user channels (server-known CHAN paths still work).
        var userKey = 'user:' + dec.channelName;
        var hasUserCh = false;
        for (var ck = 0; ck < channels.length; ck++) {
          if (channels[ck].hash === userKey) { hasUserCh = true; break; }
        }
        payload.channelKey = hasUserCh ? userKey : dec.channelName;
        payload.sender = dec.sender;
        payload.text = dec.sender ? (dec.sender + ': ' + dec.text) : dec.text;
        payload.decryptedLocally = true;
        if (m.data.decoded.header) {
          // Leave payloadTypeName as GRP_TXT — processWSBatch already
          // accepts both 'message' and GRP_TXT-typed packet messages.
        }
      }
    }

    wsHandler = debouncedOnWS(function (msgs) {
      var selectedRegions = getSelectedRegionsSnapshot();
      var prior = selectedHash;
      decryptLivePSKBatch(msgs).then(function () {
        // Bump unread for live-decrypted channels the user is NOT viewing.
        // Done here (not inside processWSBatch) so the count reflects ONLY
        // newly-decrypted live packets, not historical-fetch path.
        var bumped = false;
        for (var i = 0; i < msgs.length; i++) {
          var p = msgs[i] && msgs[i].data && msgs[i].data.decoded && msgs[i].data.decoded.payload;
          if (!p || !p.decryptedLocally) continue;
          // Use the canonical sidebar key stamped by decryptLivePSKBatch so
          // the comparison against `prior` (= selectedHash) actually matches
          // for user-added (user:*-prefixed) channels.
          var chKey = p.channelKey || p.channel;
          if (!chKey || chKey === prior) continue;
          var ch = channels.find(function (c) { return c.hash === chKey || c.name === chKey || c.hash === ('user:' + chKey); });
          if (ch) {
            ch.unread = (ch.unread || 0) + 1;
            bumped = true;
          }
        }
        handleWSBatch(msgs, selectedRegions);
        if (bumped) renderChannelList();
      });
    });
    window._channelsHandleWSBatchForTest = handleWSBatch;
    window._channelsProcessWSBatchForTest = processWSBatch;

    // #1367: Re-render the channel list when the viewport crosses the
    // mobile/desktop boundary so the layout swaps between flat .ch-row
    // and sectioned .ch-item without a navigation.
    var _chMobileMQ = null;
    try { _chMobileMQ = window.matchMedia('(max-width: 767px)'); } catch (e) { /* noop */ }
    if (_chMobileMQ && typeof _chMobileMQ.addEventListener === 'function') {
      _chMobileMQ.addEventListener('change', function () { renderChannelList(); });
    }

    // Tick relative timestamps every 1s — iterates channels array, updates DOM text only
    timeAgoTimer = setInterval(function () { tickChannelTimes(channels, Date.now()); }, 1000);
  }

  // Updates the relative "last activity" text of every rendered channel row.
  // ch.hash is the channel name for hashtag channels, and shared channel
  // names may contain quotes or backslashes, so it is CSS.escape'd before it
  // goes into a selector (unescaped, a '"' throws and stops the loop).
  function tickChannelTimes(list, now) {
    for (var i = 0; i < list.length; i++) {
      var ch = list[i];
      if (!ch.lastActivityMs) continue;
      var text = formatSecondsAgo(Math.floor((now - ch.lastActivityMs) / 1000));
      var sel = CSS.escape(String(ch.hash));
      var el = document.querySelector('.ch-item-time[data-channel-hash="' + sel + '"]');
      if (el) el.textContent = text;
      // #1367: mobile rows live in a flat list; update those too.
      var rowEl = document.querySelector('.ch-row[data-hash="' + sel + '"] .ch-row-time');
      if (rowEl) rowEl.textContent = text;
    }
  }

  var timeAgoTimer = null;

  function destroy() {
    if (window.ChannelPicture) window.ChannelPicture.reset(); // #1986
    if (airtimeExplainer) airtimeExplainer.destroy(); // #2067
    airtimeExplainer = null;
    if (window.ChannelProposals) window.ChannelProposals.unmount();
    // #1326 M4: the fetched suggestions stay for the page session.
    _suggestGen++;
    _suggestOn = false;
    _pendingAdd = null;
    _suggestArea = '';
    // #314: the message pane's scroll listener goes with the page.
    if (_chScrollEl) _chScrollEl.removeEventListener('scroll', onChMessagesScroll);
    _chScrollEl = null;
    if (wsHandler) offWS(wsHandler);
    wsHandler = null;
    if (timeAgoTimer) clearInterval(timeAgoTimer);
    timeAgoTimer = null;
    if (regionChangeHandler) RegionFilter.offChange(regionChangeHandler);
    regionChangeHandler = null;
    // #428 — undo the document/window listeners from init() that can't be
    // discarded with #app's subtree (Esc handling, the global
    // show-encrypted event, and sidebar-drag tracking that must follow the
    // mouse outside the sidebar's own bounds).
    if (_chAddModalEscHandler) { document.removeEventListener('keydown', _chAddModalEscHandler); _chAddModalEscHandler = null; }
    if (_chShareModalEscHandler) { document.removeEventListener('keydown', _chShareModalEscHandler); _chShareModalEscHandler = null; }
    if (_chShowEncryptedChangedHandler) { window.removeEventListener('mc-channels-show-encrypted-changed', _chShowEncryptedChangedHandler); _chShowEncryptedChangedHandler = null; }
    if (_chRowMenuResize) { window.removeEventListener('resize', _chRowMenuResize); _chRowMenuResize = null; }
    openRowMenuHash = null;
    if (_chSidebarDragHandlers) {
      document.removeEventListener('mousemove', _chSidebarDragHandlers.mousemove);
      document.removeEventListener('mouseup', _chSidebarDragHandlers.mouseup);
      _chSidebarDragHandlers = null;
    }
    channels = [];
    channelsLoadFailed = false; // a new visit starts without the last visit's failure (#2023)
    messages = [];
    selectedHash = null;
    selectedNode = null;
    hideNodeTooltip();
    const panel = document.getElementById('chNodePanel');
    if (panel) panel.remove();
  }

  // #154: overlapping loadChannels() calls (region changes, the
  // show-encrypted toggle, approval, init()) can answer out of order. Only
  // the newest request renders; an older response is dropped without a
  // render or a reconcile. Same idea as messageRequestId above.
  let channelsRequestId = 0;
  let latestChannelsLoad = null;

  // opts.bust: fetch fresh data even if the same request is in flight.
  function loadChannels(silent, opts) {
    latestChannelsLoad = loadChannelsFor(++channelsRequestId, silent, !!(opts && opts.bust));
    return latestChannelsLoad;
  }

  // Reload the list after a shared channel was approved (#232) or revoked
  // (#251). loadChannels() merges the user's PSK rows itself (#152), before
  // it reconciles the selection. bust: a /channels request already in
  // flight may predate the approval or revocation (#243).
  function refreshChannelList() {
    invalidateApiCache('/channels');
    loadChannels(true, { bust: true });
  }

  async function loadChannelsFor(requestId, silent, bust) {
    // #152: WS activity stamped after this point is newer than the snapshot.
    const seqAtRequestStart = wsActivitySeq;
    try {
      const rp = RegionFilter.getRegionParam();
      var showEnc = localStorage.getItem('channels-show-encrypted') === 'true';
      var params = [];
      if (rp) params.push('region=' + encodeURIComponent(rp));
      if (showEnc) params.push('includeEncrypted=true');
      const qs = params.length ? '?' + params.join('&') : '';
      const data = await api('/channels' + qs, { ttl: CLIENT_TTL.channels, bust: bust });
      // #154: a newer request owns the list. Resolve when it is done, so a
      // caller's follow-up (init()'s deep link, the region handler) sees the
      // list that actually renders.
      if (requestId !== channelsRequestId) return latestChannelsLoad;
      const prevChannels = channels;
      hiddenChannelNames = new Set(Array.isArray(data.hiddenChannels) ? data.hiddenChannels : []);
      // Copies: api() hands the same cached objects back on a TTL hit, and
      // mergeUserChannels() below mutates rows.
      channels = (data.channels || []).map(ch => Object.assign({}, ch, {
        lastActivityMs: ch.lastActivity ? new Date(ch.lastActivity).getTime() : 0
      }));
      // Approved shared channels are listed for everyone, even before they
      // carry traffic.
      if (window.ChannelProposals) {
        channels = window.ChannelProposals.mergeApprovedChannels(channels, data.approvedChannels);
      }
      // #152: re-derive the user's PSK rows from storage, then carry the
      // tab's own state over from the previous list. mergeUserChannels()
      // must run first so its user:* rows get their unread and preview back,
      // and both must run before reconcileSelectionAfterChannelRefresh(),
      // which closes the conversation when selectedHash is not listed.
      if (typeof ChannelDecrypt !== 'undefined' && ChannelDecrypt) mergeUserChannels();
      channels = mergeClientChannelState(channels, prevChannels, seqAtRequestStart);
      channels.sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0));
      channelsLoadFailed = false;
      renderLoadFailure();
      renderChannelList();
      reconcileSelectionAfterChannelRefresh();
    } catch (e) {
      if (requestId !== channelsRequestId) return latestChannelsLoad;
      if (!silent) {
        channelsLoadFailed = true;
        renderChannelList();
      }
      // The newest request ended, a silent one too (a region picked while
      // Try again waited): a notice that is shown gets a working button. A
      // button that already works is left as it is (focus, no new alert).
      var shownRetry = document.querySelector('#chLoadFailure [data-ch-retry]');
      if (channelsLoadFailed && !(shownRetry && !shownRetry.disabled)) renderLoadFailure();
    }
  }

  // #1041: single source of truth for the user-facing placeholder shown
  // when a PSK channel has no user-supplied label. Hoisted so the helper
  // and any future call sites stay in sync (i18n / branding-friendly).
  const PRIVATE_CHANNEL_LABEL = 'Private Channel';

  // Display name for a channel — handles PSK channels where the raw
  // "psk:<hex8>" key prefix shouldn't be shown to users. Falls back to
  // userLabel, then a friendly placeholder, then a caller-supplied
  // fallback, then `Channel <hash>`.
  //
  // `fallback` lets row rendering preserve its existing "Unknown" /
  // "Channel <hash>" semantics for encrypted-but-not-user-added channels
  // without duplicating the psk:* check.
  function channelDisplayName(ch, fallback) {
    if (!ch) return '';
    const name = ch.name || '';
    if (ch.userLabel) return ch.userLabel;
    if (name.indexOf('psk:') === 0) return PRIVATE_CHANNEL_LABEL;
    if (name) return name;
    if (fallback) return fallback;
    return 'Channel ' + (typeof formatHashHex === 'function' ? formatHashHex(ch.hash) : ch.hash);
  }

  // Unread badge for a channel row, desktop and mobile (#1029, #155).
  function renderUnreadBadge(ch) {
    if (!(ch.unread && ch.unread > 0)) return '';
    const count = escapeHtml(String(ch.unread));
    return '<span class="ch-unread-badge" data-unread-channel="' + escapeHtml(ch.hash, true) + '" title="' + count + ' new" aria-label="' + count + ' unread">' + (ch.unread > 99 ? '99+' : count) + '</span>';
  }

  // #1034 PR1: render a single channel row (used by all sidebar sections).
  // #354: overflow menu for a saved channel's secondary actions. One shared
  // element (#chRowMenu) is filled for whichever row opened it. Share first,
  // Remove last and styled as destructive; Remove still asks for confirmation.
  let openRowMenuHash = null;
  // The menu is built with createElement from this fixed model (no HTML
  // string), so the node-controlled hash only ever reaches setAttribute on a
  // data-* attribute.
  const ROW_MENU_ITEMS = [
    { attr: 'data-share-channel', label: 'Share', icon: 'ph-share-network', popup: 'dialog', title: '', danger: false },
    { attr: 'data-remove-channel', label: 'Remove', icon: 'ph-trash', popup: '', title: 'Remove channel and clear saved key', danger: true },
  ];
  function buildRowMenuItem(item, hash) {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ch-row-menu-item' + (item.danger ? ' ch-row-menu-danger' : '');
    btn.setAttribute('role', 'menuitem');
    btn.tabIndex = -1;
    btn.setAttribute(item.attr, hash);
    if (item.popup) btn.setAttribute('aria-haspopup', item.popup);
    if (item.title) btn.title = item.title;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#' + item.icon);
    svg.appendChild(use);
    btn.appendChild(svg);
    btn.appendChild(document.createTextNode(' ' + item.label));
    return btn;
  }
  // Roving focus for the menu: index to focus after `key`, or -1 if the key
  // is not a menu-navigation key.
  function rowMenuNextIndex(key, current, count) {
    if (!count) return -1;
    if (key === 'Home') return 0;
    if (key === 'End') return count - 1;
    if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % count;
    if (key === 'ArrowUp') return current < 0 ? count - 1 : (current - 1 + count) % count;
    return -1;
  }

  function renderChannelRow(ch) {
    const isEncrypted = ch.encrypted === true;
    const isUserAdded = ch.userAdded === true;
    // Shared (approved) channels belong to everyone: no local remove/share
    // controls, even when this browser also saved a key for the same name.
    const isShared = ch.shared === true;
    const managesLocalKey = isUserAdded && !isShared;
    // #1041: route through channelDisplayName so the psk:* → "Private
    // Channel" rule lives in one place. Pass an `encryptedFallback` so
    // rows for non-user-added encrypted channels keep showing "Unknown"
    // (their existing behavior) when there's no name at all.
    const encryptedFallback = isEncrypted ? 'Unknown' : '';
    const name = channelDisplayName(ch, encryptedFallback);
    const color = isEncrypted && !isUserAdded ? 'var(--text-muted, #6b7280)' : getChannelColor(ch.hash);
    const time = ch.lastActivityMs ? formatSecondsAgo(Math.floor((Date.now() - ch.lastActivityMs) / 1000)) : '';
    // Preview: show last sender+message when we have one. Otherwise show
    // nothing rather than "0 messages" — the count is misleading for
    // user-added (PSK) channels where messageCount only reflects
    // server-known activity, not actually-decrypted messages.
    let preview;
    if (ch.lastSender && ch.lastMessage) {
      const picLabel = window.ChannelPicture && window.ChannelPicture.previewLabel(ch.lastMessage); // #1986
      preview = `${ch.lastSender}: ${picLabel || truncate(ch.lastMessage, 28)}`;
    } else if (isEncrypted && !isUserAdded) {
      preview = `0x${formatHashHex(ch.hash)}`;
    } else if (typeof ch.messageCount === 'number' && ch.messageCount > 0) {
      preview = `${ch.messageCount} messages`;
    } else if (isShared) {
      preview = 'Shared channel · no messages yet';
    } else {
      preview = '';
    }
    const sel = selectedHash === ch.hash ? ' selected' : '';
    const encClass = managesLocalKey
      ? ' ch-user-added'
      : (isEncrypted ? ' ch-encrypted' : '');
    const badgeIcon = isUserAdded ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock-open"/></svg>' : (isEncrypted ? '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg>' : null);
    const abbr = badgeIcon || (name.startsWith('#') ? name.slice(0, 3) : name.slice(0, 2).toUpperCase());
    const chColor = window.ChannelColors ? window.ChannelColors.get(ch.hash) : null;
    const dotStyle = chColor ? ` style="background:${chColor}"` : '';
    const borderStyle = chColor ? ` style="border-left:3px solid ${chColor}"` : '';
    // #1033: must NOT be a <button> — outer .ch-item is itself a <button>;
    // nested <button> is invalid HTML5 and the parser orphans everything
    // after it. Use <span role="button">; the keydown handler on #chList
    // (Enter/Space/ArrowDown) keeps it keyboard-accessible.
    // #354: Share and Remove no longer render inline. A saved channel gets one
    // compact overflow trigger that opens the shared #chRowMenu.
    const menuOpen = openRowMenuHash === ch.hash;
    const menuBtn = managesLocalKey
      ? '<span class="ch-icon-btn ch-row-menu-btn" role="button" tabindex="0"'
        + ' data-row-menu="' + escapeHtml(ch.hash, true) + '"'
        + ' aria-haspopup="menu" aria-expanded="' + (menuOpen ? 'true' : 'false') + '" aria-controls="chRowMenu"'
        + ' title="Channel actions"'
        + ' aria-label="Actions for ' + escapeHtml(name) + '">'
        + '<svg class="ph-icon" aria-hidden="true" viewBox="0 0 256 256" fill="currentColor"><circle cx="128" cy="60" r="20"/><circle cx="128" cy="128" r="20"/><circle cx="128" cy="196" r="20"/></svg></span>'
      : '';
    const userBadge = isUserAdded ? ' <span class="ch-user-badge" title="You added this key" aria-label="Your key"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg></span>' : '';
    const sharedBadge = isShared ? ' <span class="ch-shared-badge" title="Shared channel approved for everyone on this site">Shared</span>' : '';
    const unreadBadge = renderUnreadBadge(ch);

    return `<button class="ch-item${sel}${encClass}" data-hash="${escapeHtml(ch.hash, true)}"${borderStyle} type="button" role="option" aria-selected="${selectedHash === ch.hash ? 'true' : 'false'}" aria-label="${escapeHtml(name)}"${isEncrypted ? ' data-encrypted="true"' : ''}${managesLocalKey ? ' data-user-added="true"' : ''}${isShared ? ' data-shared="true"' : ''}>
      <div class="ch-badge" style="background:${color}" aria-hidden="true">${badgeIcon ? badgeIcon : escapeHtml(abbr)}</div>
      <div class="ch-item-body">
        <div class="ch-item-top">
          <span class="ch-item-name">${escapeHtml(name)}</span>${sharedBadge}${userBadge}${unreadBadge ? ' ' + unreadBadge : ''}
          <span class="ch-color-dot" data-channel="${escapeHtml(ch.hash, true)}"${dotStyle} title="Change channel color" aria-label="Change color for ${escapeHtml(name)}"></span>${chColor ? '<span class="ch-color-clear" data-channel="' + escapeHtml(ch.hash, true) + '" title="Clear color" aria-label="Clear color for ' + escapeHtml(name) + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-x"/></svg></span>' : ''}
          <span class="ch-item-time" data-channel-hash="${escapeHtml(ch.hash, true)}">${time}</span>
        </div>
        <div class="ch-item-preview">${escapeHtml(preview)}</div>
      </div>${menuBtn}
    </button>`;
  }

  // #1367: mobile chat-app row renderer. Full-width 80px rows with a
  // hash-colored avatar, bold name, ellipsized last-message preview,
  // and right-aligned relative timestamp. No inline action chips.
  function isMobileChannels() {
    try { return window.matchMedia('(max-width: 767px)').matches; } catch (e) { return false; }
  }

  function avatarTextForChannel(ch) {
    const name = ch && ch.name ? String(ch.name) : '';
    if (name.charAt(0) === '#') return name.slice(0, 3); // "#wa"
    if (ch && ch.encrypted && !ch.userAdded) return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg>';
    if (ch && ch.userAdded) return '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg>';
    // Fallback: 2-char uppercase abbreviation.
    return name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() ||
      String(ch && ch.hash || '?').slice(0, 2).toUpperCase();
  }

  function renderChannelRowMobile(ch) {
    const isEncrypted = ch.encrypted === true;
    const isUserAdded = ch.userAdded === true;
    const encryptedFallback = isEncrypted ? 'Unknown' : '';
    const name = channelDisplayName(ch, encryptedFallback);
    const color = (isEncrypted && !isUserAdded)
      ? 'var(--text-muted, #6b7280)'
      : getChannelColor(ch.hash);
    const time = ch.lastActivityMs
      ? formatSecondsAgo(Math.floor((Date.now() - ch.lastActivityMs) / 1000))
      : '';
    let preview = '';
    if (ch.lastSender && ch.lastMessage) {
      const picLabel = window.ChannelPicture && window.ChannelPicture.previewLabel(ch.lastMessage); // #1986
      preview = ch.lastSender + ': ' + (picLabel || ch.lastMessage);
    } else if (isEncrypted && !isUserAdded) {
      preview = '0x' + formatHashHex(ch.hash);
    } else if (typeof ch.messageCount === 'number' && ch.messageCount > 0) {
      preview = ch.messageCount + ' messages';
    } else if (ch.shared === true) {
      preview = 'Shared channel · no messages yet';
    }
    const abbr = avatarTextForChannel(ch);
    // abbr may be a Phosphor sprite (HTML) or plain text — detect & emit raw vs escaped.
    const isHtmlAbbr = typeof abbr === 'string' && abbr.startsWith('<svg');
    const sel = selectedHash === ch.hash ? ' selected' : '';
    return '<button type="button" class="ch-row' + sel + '" data-hash="' + escapeHtml(ch.hash, true) +
      '" role="option" aria-selected="' + (selectedHash === ch.hash ? 'true' : 'false') +
      '" aria-label="' + escapeHtml(name) + '">' +
      '<div class="ch-avatar ch-row-avatar" style="background:' + color +
      '" aria-hidden="true">' + (isHtmlAbbr ? abbr : escapeHtml(abbr)) + '</div>' +
      '<div class="ch-row-body">' +
        '<div class="ch-row-line1">' +
          '<span class="ch-row-name">' + escapeHtml(name) + '</span>' +
          '<span class="ch-row-time">' + escapeHtml(time) + '</span>' +
          renderUnreadBadge(ch) +
        '</div>' +
        '<div class="ch-row-preview">' + escapeHtml(preview) + '</div>' +
      '</div>' +
    '</button>';
  }

  // #1034 PR1: sectioned sidebar — My Channels / Network / Encrypted (N).
  // #1323: Known-channels (catalogue) section — community-maintained
  // hashtag-channels list fetched from /api/known-channels. Lazy: the
  // first render shows a "Loading…" placeholder and kicks off the fetch;
  // when it completes the section is re-rendered with the entries. The
  // section is collapsed by default (persisted via localStorage). Click
  // "+ Add" on a row to invoke the existing addUserChannel() path, which
  // saves the key + decrypts.
  var __knownChannels = null;         // null = not fetched; [] = fetched empty
  var __knownChannelsLoading = false; // single-flight guard
  var __knownChannelsError = null;
  var __knownChannelsErrorAt = 0;     // ms timestamp of last error (for backoff)
  var KNOWN_CHANNELS_ERROR_BACKOFF_MS = 60000;
  function loadKnownChannels() {
    if (__knownChannelsLoading) return;
    // If we already have a snapshot (success or empty), don't refetch.
    if (__knownChannels !== null && !__knownChannelsError) return;
    // Sticky-error backoff: once an error has been recorded, wait
    // KNOWN_CHANNELS_ERROR_BACKOFF_MS before allowing another attempt.
    // This lets transient upstream failures recover without forcing a
    // full page reload.
    if (__knownChannelsError) {
      var now = Date.now();
      if (now - __knownChannelsErrorAt < KNOWN_CHANNELS_ERROR_BACKOFF_MS) return;
      // Clear and retry.
      __knownChannelsError = null;
      __knownChannels = null;
    }
    __knownChannelsLoading = true;
    // Note: region filter intentionally NOT applied — catalogue is small
    // and the user may want to browse other regions even if they're
    // viewing one. Future work: per-section region selector.
    var url = '/api/known-channels';
    fetch(url).then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (snap) {
        __knownChannels = (snap && Array.isArray(snap.entries)) ? snap.entries : [];
        __knownChannelsError = null;
        __knownChannelsErrorAt = 0;
        __knownChannelsLoading = false;
        renderChannelList();
        handlePendingAdd();
      })
      .catch(function (err) {
        __knownChannelsError = String(err && err.message || err);
        __knownChannelsErrorAt = Date.now();
        __knownChannels = [];
        __knownChannelsLoading = false;
        renderChannelList();
        handlePendingAdd();
      });
  }

  // #1326 M4, #1791: suggested channels, on an area link only. On only while
  // the client config says the server has meshguide rows
  // (channelSuggestions); off, nothing below runs and the page is as before.
  // ?suggest=<area> asks /api/known-channels?area= once per page session and
  // the block lists that answer's rows; ?add=<name> loads the full list
  // (loader above) and adds a listed suggestion once. A plain visit asks for
  // neither.
  var _suggestOn = false;
  var _suggestGen = 0;          // bumped by init/destroy: a late config answer is dropped
  var _suggestArea = '';        // the ?suggest= area, as ?area= takes it
  var _suggestAreaState = null; // {area, name, rows, failed} of the last area asked for; rows null while loading
  var _pendingAdd = null;       // the ?add= value, until the suggestions are known

  function startSuggestions(gen, addParam, suggestParam) {
    Promise.resolve(window.MeshConfigReady).then(function () {
      if (gen !== _suggestGen || window.MC_CHANNEL_SUGGESTIONS !== true || !window.ChannelSuggestions) return;
      _suggestOn = true;
      _suggestArea = window.ChannelSuggestions.parseSuggest(suggestParam);
      if (_suggestArea) loadSuggestArea(_suggestArea);
      // A cached area answer shows at once; the catalogue section now leaves
      // the meshguide rows out.
      if ((_suggestArea && _suggestAreaState.rows) || __knownChannels !== null) renderChannelList();
      if (addParam == null) return;
      _pendingAdd = addParam;
      if (__knownChannels !== null && !__knownChannelsError) {
        handlePendingAdd();
      } else {
        loadKnownChannels();
        // In the error backoff no fetch starts: drop add= now.
        if (!__knownChannelsLoading) handlePendingAdd();
      }
    });
  }

  function loadSuggestArea(area) {
    var st = _suggestAreaState;
    if (st && st.area === area && !st.failed) return;
    st = _suggestAreaState = { area: area, name: '', rows: null, failed: false };
    fetch('/api' + window.ChannelSuggestions.areaPath(area))
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (snap) {
        st.name = snap && typeof snap.areaName === 'string' ? snap.areaName : '';
        st.rows = window.ChannelSuggestions.areaRows(snap && snap.entries);
      }, function () { st.failed = true; }) // a later visit asks again
      .then(function () { if (_suggestOn && _suggestAreaState === st && _suggestArea === area) renderChannelList(); });
  }

  // Acts on ?add= once: a name in the suggestion list is added (and opened)
  // through the same path as typing it; anything else is ignored. add= is
  // dropped from the hash either way, so Back and reload do not add again.
  function handlePendingAdd() {
    if (_pendingAdd == null || !Array.isArray(__knownChannels)) return;
    var raw = _pendingAdd;
    _pendingAdd = null;
    var params = getHashParams();
    params.delete('add');
    var q = params.toString();
    var path = String(location.hash || '').split('?')[0];
    history.replaceState(null, '', q ? path + '?' + q : path);
    var name = window.ChannelSuggestions.pickAdd(raw, window.ChannelSuggestions.split(__knownChannels).suggestions);
    if (name) addUserChannel(name, '');
  }

  // The "Suggested for <area>" block, or null: no area link, or its answer
  // is still on its way.
  function buildSuggestedBlock() {
    var st = _suggestAreaState;
    if (!_suggestOn || !_suggestArea || !st || st.area !== _suggestArea || (!st.rows && !st.failed)) return null;
    var added = new Set();
    try {
      var keys = ChannelDecrypt.getStoredKeys() || {};
      Object.keys(keys).forEach(function (k) { added.add(k); });
    } catch (e) { /* no stored keys */ }
    var area = st.name || 'this area';
    return window.ChannelSuggestions.buildBlock(document, {
      title: 'Suggested for ' + area, rows: st.rows || [], added: added, formatAgo: timeAgo,
      empty: st.failed ? 'Suggestions for this area could not be loaded.' : 'No suggested channels for ' + area + '.'
    });
  }

  // After a suggestion's "+ Add", the focus goes to the opened channel: its
  // selected row on desktop, the header on a phone, where the detail view
  // covers the list. Left alone when nothing opened or the visitor has
  // already moved the focus on (#1326 review N1).
  function focusOpenedChannel() {
    var active = document.activeElement;
    if (!selectedHash || (active && active !== document.body && active.isConnected)) return;
    var target = null;
    if (!isMobileChannels()) {
      document.querySelectorAll('#chList [data-hash]').forEach(function (r) {
        if (!target && r.getAttribute('data-hash') === selectedHash) target = r;
      });
    }
    if (!target) {
      target = document.querySelector('#chHeader .ch-header-text');
      if (target && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    }
    if (target) try { target.focus(); } catch (e) { /* noop */ }
  }

  // The catalogue section lists the catalogue alone while suggestions are
  // on (the meshguide rows are only offered on an area link); else every
  // entry.
  function knownCatalogueEntries() {
    if (!Array.isArray(__knownChannels)) return __knownChannels;
    return _suggestOn ? window.ChannelSuggestions.split(__knownChannels).catalogue : __knownChannels;
  }
  function renderKnownChannelsSection() {
    var collapsed = localStorage.getItem('ch-known-collapsed') !== 'false';
    var cat = knownCatalogueEntries();
    var count = (cat && Array.isArray(cat)) ? cat.length : 0;
    // Lazy-render: if collapsed, emit an empty body — the rows are only
    // built when the user expands (toggle handler populates in place).
    // Avoids burning DOM for a 1000+ entry catalogue that's never seen.
    var bodyInner = '';
    if (!collapsed) {
      bodyInner = renderKnownChannelsBodyInner();
    }
    return '' +
      '<div class="ch-section ch-section-catalogue" data-section="catalogue">' +
        '<button type="button" class="ch-section-header ch-section-toggle" id="chCatalogueToggle" aria-expanded="' + (collapsed ? 'false' : 'true') + '" aria-controls="chCatalogueBody">' +
          '<span class="ch-section-caret" aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span>' +
          ' Known channels (catalogue)' + (count ? ' (' + count + ')' : '') +
        '</button>' +
        '<div class="ch-section-body" id="chCatalogueBody"' + (collapsed ? ' hidden' : '') + '>' +
          bodyInner +
        '</div>' +
      '</div>';
  }
  // Renders the inner HTML for the catalogue body (rows or placeholder).
  // Kicks off the fetch on first access. Pure HTML string — no DOM writes.
  function renderKnownChannelsBodyInner() {
    if (__knownChannels === null) {
      setTimeout(loadKnownChannels, 0);
      return '<div class="ch-section-empty">Loading catalogue…</div>';
    }
    if (__knownChannelsError) {
      return '<div class="ch-section-empty">Catalogue unavailable</div>';
    }
    var cat = knownCatalogueEntries();
    if (cat.length === 0) {
      return '<div class="ch-section-empty">No catalogue entries</div>';
    }
    return cat.map(renderKnownChannelRow).join('');
  }
  function renderKnownChannelRow(entry) {
    // entry: {channel, description, region, regionName, key?}
    // The catalogue comes from a third-party URL: every field is escaped.
    // #1751: the name in the data attributes (read back to add the channel)
    // keeps its marks; the visible name drops them.
    var chName = String(entry.channel || '').toLowerCase();
    var safeName = escapeHtml(chName, true);
    var desc = escapeHtml(String(entry.description || ''));
    var region = escapeHtml(String(entry.region || '').toUpperCase());
    return '' +
      '<div class="ch-channel ch-channel-catalogue" data-known-channel="' + safeName + '">' +
        '<div class="ch-channel-info">' +
          '<div class="ch-channel-name">' + escapeHtml(chName) + '</div>' +
          '<div class="ch-channel-sub">' + region + (desc ? ' · ' + desc : '') + '</div>' +
        '</div>' +
        '<button type="button" class="ch-known-add-btn" data-action="ch-known-add" data-channel="' + safeName + '" title="Add to my channels">+ Add</button>' +
      '</div>';
  }
  // Delegated click handler for catalogue "+ Add" buttons + toggle.
  // Bound per-#chList-element (marker stored on the DOM node itself) so a
  // future #chList recreation re-binds automatically instead of leaving a
  // dead listener pinned to a destroyed node.
  function bindKnownChannelsHandlers() {
    var list = document.getElementById('chList');
    if (!list) return;
    if (list.dataset.knownChannelsBound === '1') return;
    list.addEventListener('click', function (e) {
      var t = e.target;
      if (!t) return;
      if (t.id === 'chCatalogueToggle' || (t.closest && t.closest('#chCatalogueToggle'))) {
        // Toggle in place: flip the body's hidden attr and caret, no
        // full renderChannelList() rebuild. On first expand, populate
        // the body lazily so collapsed catalogues never pay DOM cost.
        var wasCollapsed = localStorage.getItem('ch-known-collapsed') !== 'false';
        var nowCollapsed = !wasCollapsed;
        try { localStorage.setItem('ch-known-collapsed', nowCollapsed ? 'true' : 'false'); } catch (er) {}
        var body = document.getElementById('chCatalogueBody');
        var btn = document.getElementById('chCatalogueToggle');
        if (body) {
          if (nowCollapsed) {
            body.setAttribute('hidden', '');
          } else {
            body.removeAttribute('hidden');
            // Populate if empty (lazy first-expand).
            if (!body.firstChild || body.innerHTML === '') {
              body.innerHTML = renderKnownChannelsBodyInner();
            }
          }
        }
        if (btn) {
          btn.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
          var caret = btn.querySelector('.ch-section-caret');
          if (caret) caret.textContent = nowCollapsed ? '▸' : '▾';
        }
        return;
      }
      var addBtn = (t.dataset && t.dataset.action === 'ch-known-add') ? t : (t.closest && t.closest('[data-action="ch-known-add"]'));
      if (addBtn) {
        e.preventDefault();
        var name = addBtn.getAttribute('data-channel');
        if (name && typeof addUserChannel === 'function') {
          var adding = addUserChannel(name, '');
          // #1326 review N1: the list is rebuilt, so the button is gone.
          if (addBtn.classList.contains('ch-suggest-add')) Promise.resolve(adding).then(focusOpenedChannel);
        }
      }
    });
    list.dataset.knownChannelsBound = '1';
  }

  function renderChannelList() {
    const el = document.getElementById('chList');
    if (!el) return;
    if (channels.length === 0) {
      el.innerHTML = channelsLoadFailed ? '' : '<div class="ch-empty">No channels found</div>';
      // #1326 M4: suggestions also show when the list is empty.
      const emptyBlock = buildSuggestedBlock();
      if (emptyBlock) { el.appendChild(emptyBlock); bindKnownChannelsHandlers(); }
      return;
    }

    // #1367: mobile gets a flat chat-app list (no sections, no inline actions).
    if (isMobileChannels()) {
      const sortByActivity = (a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0);
      const sorted = channels.slice().sort(sortByActivity);
      el.innerHTML = sorted.map(renderChannelRowMobile).join('');
      // #1326 M4: the suggestions sit above the flat list on phones.
      const phoneBlock = buildSuggestedBlock();
      if (phoneBlock) { el.insertBefore(phoneBlock, el.firstChild); bindKnownChannelsHandlers(); }
      return;
    }

    const sortByActivity = (a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0);
    const sortByCount = (a, b) => (b.messageCount || 0) - (a.messageCount || 0);

    // Shared (approved) channels are listed under Network for everyone, even
    // when this browser also holds a local key for them.
    const mine = channels.filter(c => c.userAdded === true && c.shared !== true).sort(sortByActivity);
    const network = channels.filter(c => (c.userAdded !== true || c.shared === true) && c.encrypted !== true).sort(sortByActivity);
    const encrypted = channels.filter(c => c.userAdded !== true && c.shared !== true && c.encrypted === true).sort(sortByCount);

    // Encrypted section collapsed by default; user toggle persisted in localStorage.
    const collapsed = localStorage.getItem('ch-encrypted-collapsed') !== 'false';

    const sections = [];
    if (mine.length > 0) {
      sections.push(
        `<div class="ch-section ch-section-mychannels" data-section="mychannels">
        <div class="ch-section-header">My Channels <span class="ch-section-locality" title="Saved only in this browser on this device"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-monitor"/></svg> (this browser)</span></div>
        ${mine.map(renderChannelRow).join('')}
      </div>`
      );
    }
    // #1326 M4: the suggestions sit above Network; the block is built with
    // createElement and put before it after the innerHTML below.
    sections.push(
      `<div class="ch-section ch-section-network" data-section="network">
        <div class="ch-section-header">Network</div>
        ${network.length ? network.map(renderChannelRow).join('') : channelsLoadFailed ? '<div class="ch-section-empty">Public channels could not be loaded.</div>' : '<div class="ch-section-empty">No public channels reported by the server.</div>'}
      </div>`
    );
    sections.push(
      `<div class="ch-section ch-section-encrypted" data-section="encrypted" data-encrypted-collapsed="${collapsed ? 'true' : 'false'}">
        <button type="button" class="ch-section-header ch-section-toggle" id="chEncryptedToggle" aria-expanded="${collapsed ? 'false' : 'true'}" aria-controls="chEncryptedBody">
          <span class="ch-section-caret" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
          Encrypted (${encrypted.length})
        </button>
        <div class="ch-section-body" id="chEncryptedBody"${collapsed ? ' hidden' : ''}>
          ${encrypted.length ? encrypted.map(renderChannelRow).join('') : '<div class="ch-section-empty">No unkeyed encrypted channels seen.</div>'}
        </div>
      </div>`
    );

    // #1323: Known channels (catalogue) section — community-maintained
    // hashtag list, fetched once per page-load from /api/known-channels
    // and rendered with a one-click "Add to my channels" button.
    sections.push(renderKnownChannelsSection());
    el.innerHTML = sections.join('');
    const block = buildSuggestedBlock();
    if (block) el.insertBefore(block, el.querySelector('.ch-section-network'));
    bindKnownChannelsHandlers();

    // Toggle expand/collapse for the Encrypted section.
    const toggle = document.getElementById('chEncryptedToggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        const wasCollapsed = localStorage.getItem('ch-encrypted-collapsed') !== 'false';
        const next = wasCollapsed ? 'false' : 'true';
        try { localStorage.setItem('ch-encrypted-collapsed', next); } catch (e) { /* quota */ }
        renderChannelList();
      });
    }
  }

  async function selectChannel(hash, decryptOpts) {
    const request = beginMessageRequest(hash, RegionFilter.getRegionParam() || '');
    // R4-3: mark this request's load as pending before its first await
    // (computeChannelHash), so a remap at any point of it restarts loading.
    // Only the request that owns the flag may clear it.
    messageLoadPending = request.id;
    try {
      return await loadSelectedChannel(request, decryptOpts);
    } finally {
      if (messageLoadPending === request.id) messageLoadPending = 0;
    }
  }

  async function loadSelectedChannel(request, decryptOpts) {
    const hash = request.hash;
    const rp = request.regionParam;
    // #1498: clear messages BEFORE flipping selectedHash so any WS-pushed
    // messages from the previously-viewed channel can't survive into the
    // new channel's view via mergeWsAppendedIntoRest(). Messages don't
    // carry channel context, so the merge can't distinguish them itself.
    messages = [];
    // #1986: another channel forgets the pictures the reader opened.
    if (selectedHash !== hash && window.ChannelPicture) window.ChannelPicture.reset();
    selectedHash = hash;
    // Clear unread badge on the channel we're about to view (#1029).
    var __selCh = channels.find(function (c) { return c.hash === hash; });
    if (__selCh && __selCh.unread) { __selCh.unread = 0; }
    history.replaceState(null, '', channelsUrl(`#/channels/${encodeURIComponent(hash)}`));
    // #1367: mobile slide-in — flip the layout into detail mode so CSS
    // can swap the visible pane. Desktop is a no-op (rule matches mobile).
    document.querySelector('.ch-layout')?.classList.add('ch-detail-open');
    renderChannelList();
    const ch = channels.find(c => c.hash === hash);
    // #1041: never show raw "psk:<hex>" prefixes in the header — use the
    // user-supplied label or "Private Channel".
    const name = ch ? channelDisplayName(ch) : `Channel ${formatHashHex(hash)}`;
    const header = document.getElementById('chHeader');
    setChannelHeader(header, name, ch?.messageCount || 0, ch?.oldestMessage, '');

    const msgEl = document.getElementById('chMessages');

    // Shared helper: fetch, decrypt, and render messages for a channel key (M5: cache-first)
    async function decryptAndRender(keyHex, channelHashByte, channelName) {
      // R4-3: callers reach this after awaiting computeChannelHash; a
      // superseded request must not paint over the current one's view.
      if (isStaleMessageRequest(request)) return { stale: true };
      msgEl.innerHTML = '<div class="ch-loading">Decrypting messages…</div>';
      var result = await fetchAndDecryptChannel(keyHex, channelHashByte, channelName, {
        onCacheHit: function (cachedMsgs) {
          // M5: Render cached messages immediately while delta fetch runs.
          // #1498 round-1 finding #4: this site is a REST replacement
          // path too — it must merge any WS-pushed messages instead of
          // stomping them, same as the other two sites below.
          messages = mergeWsAppendedIntoRest(messages, cachedMsgs || []);
          if (messages.length > 0) {
            setChannelHeader(header, name, messages.length, oldestTimestamp(messages), ' (cached)');
            renderMessages();
            scrollToBottom();
          }
        },
        // N2 (#152 follow-up): a superseded request must not persist its
        // evidence into the (now region-scoped) decrypt cache.
        isStale: function () { return isStaleMessageRequest(request); }
      });
      if (isStaleMessageRequest(request)) return { stale: true };
      if (result.wrongKey) {
        msgEl.innerHTML = '<div class="ch-empty ch-wrong-key"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> Key does not match — no messages could be decrypted</div>';
        return { wrongKey: true, messageCount: 0 };
      }
      if (result.error) {
        msgEl.innerHTML = '<div class="ch-empty">' + escapeHtml(result.error) + '</div>';
        return { error: result.error, messageCount: 0 };
      }
      // #1498: merge WS-pushed messages that landed during the decrypt fetch.
      messages = mergeWsAppendedIntoRest(messages, result.messages || []);
      if (messages.length === 0) {
        msgEl.innerHTML = '<div class="ch-empty">No encrypted messages found for this channel</div>';
      } else {
        setChannelHeader(header, name, messages.length, oldestTimestamp(messages), ' (decrypted)');
        renderMessages();
        scrollToBottom();
      }
      return { messageCount: messages.length };
    }

    // Client-side decryption path (#725 M2)
    if (decryptOpts && decryptOpts.userKey) {
      return await decryptAndRender(decryptOpts.userKey, decryptOpts.channelHashByte, decryptOpts.channelName);
    }

    // Check if this is a user-added channel that needs decryption
    var storedKeys = typeof ChannelDecrypt !== 'undefined' ? ChannelDecrypt.getStoredKeys() : {};
    if (hash.startsWith('user:')) {
      var chName = hash.substring(5);
      if (storedKeys[chName]) {
        var keyHex = storedKeys[chName];
        var keyBytes = ChannelDecrypt.hexToBytes(keyHex);
        var hashByte = await ChannelDecrypt.computeChannelHash(keyBytes);
        await decryptAndRender(keyHex, hashByte, chName);
        return;
      }
    }

    // Also check if an encrypted channel hash matches a stored key
    if (ch && ch.encrypted) {
      for (var kn in storedKeys) {
        var kh = storedKeys[kn];
        var kb = ChannelDecrypt.hexToBytes(kh);
        var hb = await ChannelDecrypt.computeChannelHash(kb);
        // #163: a newer request owns the pane; stop hashing keys for it.
        if (isStaleMessageRequest(request)) return;
        if (String(hb) === String(hash) || String(ch.hash) === String(hb)) {
          await decryptAndRender(kh, hb, kn);
          return;
        }
      }
      // #781: No matching key found — show lock message instead of fetching gibberish
      msgEl.innerHTML = '<div class="ch-empty"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> This channel is encrypted and no decryption key is configured</div>';
      return;
    }

    // #811: Deep link to a `#`-named channel that's not in the loaded list.
    // If a stored key matches, decrypt. Otherwise we must distinguish an
    // encrypted-no-key channel (show lock) from an unencrypted channel that
    // simply isn't in the toggle-off list (#825 — must fall through to REST).
    if (hash.charAt(0) === '#') {
      if (storedKeys[hash]) {
        var keyHex2 = storedKeys[hash];
        var keyBytes2 = ChannelDecrypt.hexToBytes(keyHex2);
        var hashByte2 = await ChannelDecrypt.computeChannelHash(keyBytes2);
        await decryptAndRender(keyHex2, hashByte2, hash);
        return;
      }
      // #825: confirm encrypted-ness via an encrypted-included channel list
      // before assuming a lock state. Conservative on error — fall through.
      // Show a loading affordance so cold deep links don't display stale content
      // for the duration of the metadata RTT (cached 15s thereafter).
      msgEl.innerHTML = '<div class="ch-loading">Loading messages…</div>';
      try {
        var rpInc = RegionFilter.getRegionParam();
        var paramsInc = ['includeEncrypted=true'];
        if (rpInc) paramsInc.push('region=' + encodeURIComponent(rpInc));
        var allCh = await api('/channels?' + paramsInc.join('&'), { ttl: CLIENT_TTL.channels });
        if (isStaleMessageRequest(request)) return;
        var foundCh = (allCh.channels || []).find(function (c) { return c.hash === hash; });
        if (foundCh && foundCh.encrypted === true) {
          msgEl.innerHTML = '<div class="ch-empty"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-lock"/></svg> This channel is encrypted and no decryption key is configured</div>';
          return;
        }
        // Unencrypted (or unknown) — fall through to the REST fetch below.
      } catch (e) {
        // ignore — fall through to REST fetch
      }
    }

    // #163: the encrypted-ness lookup above falls through here when it
    // fails, which can be after a newer request took over the pane.
    if (isStaleMessageRequest(request)) return;
    msgEl.innerHTML = '<div class="ch-loading">Loading messages…</div>';

    try {
      const regionQs = rp ? '&region=' + encodeURIComponent(rp) : '';
      const data = await api(`/channels/${encodeURIComponent(hash)}/messages?limit=200${regionQs}`, { ttl: CLIENT_TTL.channelMessages });
      if (isStaleMessageRequest(request)) return;
      // #1498: merge so any WS-pushed messages that arrived while the
      // REST fetch was in flight aren't stomped.
      messages = mergeWsAppendedIntoRest(messages, data.messages || []);
      if (messages.length === 0 && rp) {
        msgEl.innerHTML = '<div class="ch-empty">Channel not available in selected region</div>';
      } else {
        renderMessages();
        scrollToBottom();
      }
    } catch (e) {
      if (isStaleMessageRequest(request)) return;
      msgEl.innerHTML = `<div class="ch-empty">Failed to load messages: ${e.message}</div>`;
    }
  }

  async function refreshMessages(opts) {
    if (!selectedHash) return;
    // Skip refresh for encrypted channels — no messages to fetch
    var selCh = channels.find(function (c) { return c.hash === selectedHash; });
    if (selCh && selCh.encrypted) return;
    opts = opts || {};
    const msgEl = document.getElementById('chMessages');
    if (!msgEl) return;
    const wasAtBottom = msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight < 60;
    try {
      const requestHash = selectedHash;
      const rp = RegionFilter.getRegionParam() || '';
      const request = beginMessageRequest(requestHash, rp);
      const regionQs = (rp ? '&region=' + encodeURIComponent(rp) : '');
      const data = await api(`/channels/${encodeURIComponent(requestHash)}/messages?limit=200${regionQs}`, { ttl: CLIENT_TTL.channelMessages, bust: !!opts.forceNoCache });
      if (isStaleMessageRequest(request)) return;
      const newMsgs = data.messages || [];
      if (opts.regionSwitch && rp && newMsgs.length === 0) {
        messages = [];
        msgEl.innerHTML = '<div class="ch-empty">Channel not available in selected region</div>';
        document.getElementById('chScrollBtn')?.classList.add('hidden');
        return;
      }
      // #92: Use message ID/hash for change detection instead of count + timestamp.
      // #1498 round-1 finding #5: REST returns oldest→newest, and the
      // merge appends survivors at the END (newest position), so the
      // last element of `messages` is the newest item — same convention
      // for REST and for the merged array. _getLastId remains correct.
      var _getLastId = function (arr) { var m = arr.length ? arr[arr.length - 1] : null; return m ? (m.id || m.packetId || m.timestamp || '') : ''; };
      // Merge before change detection: a delayed REST row can have the same
      // ID/count as the live row while carrying less path-hash evidence.
      // Comparing the merged evidence prevents REST from erasing it without
      // forcing a needless re-render on every later poll.
      var mergedMessages = mergeWsAppendedIntoRest(messages, newMsgs);
      var _getEvidenceSignature = function (arr) {
        return arr.map(function (m) {
          return String((m && m.packetHash) || '') + ':' + normalizeObservedPathHashSizes(m).join(',') + ':' + String(m && m.relayHashCount); // #2067
        }).join('|');
      };
      if (mergedMessages.length === messages.length &&
          _getLastId(mergedMessages) === _getLastId(messages) &&
          _getEvidenceSignature(mergedMessages) === _getEvidenceSignature(messages)) return;
      var prevLen = messages.length;
      // #1498: merge WS-pushed messages so a refresh that races a live
      // packet doesn't wipe it.
      messages = mergedMessages;
      renderMessages();
      if (wasAtBottom) scrollToBottom();
      else {
        document.getElementById('chScrollBtn')?.classList.remove('hidden');
        var liveEl = document.getElementById('chAriaLive');
        if (liveEl) liveEl.textContent = Math.max(1, newMsgs.length - prevLen) + ' new messages';
      }
    } catch {}
  }

  // #2057: on a picture message, "236× heard by 81 observers" from the
  // server's distinct observerCount (or a live message's own list of
  // observers), kept on one line. Every other message, and a picture
  // without a count, keeps the old "236× heard · 2 observers": on a 360 px
  // phone the longer phrase adds a line to the meta line of some ordinary
  // messages. A loaded picture heard again live says the plain "N× heard":
  // how many observers heard it is not known then (processWSBatch).
  function heardMeta(msg, picture) {
    if (picture && msg._observersUnknown) return msg.repeats > 1 ? [`${Number(msg.repeats)}× heard`] : [];
    const n = msg.observerCount;
    if (picture && msg.repeats > 1 && typeof n === 'number' && isFinite(n) && n >= 1 && Math.floor(n) === n) {
      return [`<span class="ch-meta-heard">${Number(msg.repeats)}× heard by ${n} ${n === 1 ? 'observer' : 'observers'}</span>`];
    }
    const out = [];
    if (msg.repeats > 1) out.push(`${msg.repeats}× heard`);
    if (msg.observers?.length > 1) out.push(`${msg.observers.length} observers`);
    return out;
  }

  // #2057: what channel-picture.js needs for the lines under a picture: the
  // frame's length, the first reception and the latest one.
  function pictureFacts(msg) {
    return { airBytes: msg.airBytes, firstSeen: msg.first_seen, lastHeard: latestHeard(msg), airtime: airtimeFigure(msg) };
  }
  // #2067: a message's "airtime at least" (message-airtime.js), or null.
  function airtimeFigure(msg) {
    return window.MessageAirtime ? window.MessageAirtime.figure(msg) : null;
  }
  // The latest reception by the server's clock: a loaded message's
  // timestamp, or a later live reception of it. A message that came in live
  // has only this page's clock in its timestamp, which first_seen (the
  // server's) must not be compared with.
  function latestHeard(msg) {
    const b = msg.lastHeard || null;
    if (msg._liveObservers) return b;
    const a = msg.timestamp;
    if (!b) return a;
    if (!a) return b;
    return Date.parse(b) > Date.parse(a) ? b : a;
  }

  // A message's meta line (its inner HTML): drawn with the list, and again
  // in place when a live reception changes it (#2067, patchMessages).
  function metaLineHtml(msg, picture) {
    const tsDate = msg.timestamp ? new Date(msg.timestamp) : null;
    const time = tsDate ? tsDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const date = tsDate ? tsDate.toLocaleDateString() : '';

    const meta = [];
    meta.push(date + ' ' + time);
    meta.push(...heardMeta(msg, picture));
    if (msg.hops > 0) meta.push(`${msg.hops} hops`);
    // #2067: what it cost on the air, at least; a picture says it under
    // the picture instead.
    const air = picture ? null : airtimeFigure(msg);
    if (air) meta.push(window.MessageAirtime.metaHtml(air));
    if (msg.snr !== null && msg.snr !== undefined) meta.push(`SNR ${msg.snr}`);
    // Scope only applies to TRANSPORT_FLOOD(0)/TRANSPORT_DIRECT(3) routes.
    // Plain FLOOD(1)/DIRECT(2) never carry a scope — show nothing for those.
    // A transport-eligible message with an empty scope means the region
    // couldn't be determined (no configured region matched, or an
    // HMAC collision made the match ambiguous) — show it as unknown
    // rather than silently omitting the tag.
    const isTransportRoute = msg.routeType === 0 || msg.routeType === 3;
    if (msg.scope) meta.push(`scope: ${escapeHtml(msg.scope)}`);
    else if (isTransportRoute) meta.push('scope: unknown');
    else if (typeof renderNoScope === 'function') {
      // #480: no scope on a plain FLOOD (decided from the route type, not the name).
      const noScopeHtml = renderNoScope(msg.routeType);
      if (noScopeHtml) meta.push(noScopeHtml);
    }
    // msg.area (set server-side from the message's own path[0]
    // entry-point repeater, not from the scope string) is where the
    // SENDER physically was — distinct from the scope-linked area
    // above, since e.g. a sender in Aarhus can still send with the
    // broad #dk scope. Only present when path[0] resolved unambiguously
    // (unique_prefix) to a positioned node; omitted otherwise, not
    // guessed.
    if (msg.area) meta.push(`area: ${escapeHtml(msg.area)}`);
    const pathHashBadgeHtml = renderSenderPathHashBadge(msg);
    return `${pathHashBadgeHtml}${pathHashBadgeHtml && meta.length ? ' · ' : ''}${meta.join(' · ')}${msg.packetHash ? ` · <a href="#/packets/${escapeHtml(msg.packetHash)}" class="ch-analyze-link">View packet →</a> · <button type="button" class="ch-analyze-link" data-view-path="${escapeHtml(msg.packetHash)}" style="background:none;border:none;padding:0;cursor:pointer;font:inherit">View path →</button>` : ''}`;
  }

  function renderMessages() {
    const msgEl = document.getElementById('chMessages');
    if (!msgEl) return;
    if (messages.length === 0) { msgEl.innerHTML = '<div class="ch-empty">No messages in this channel yet</div>'; return; }
    // #1986: a picture text gets a Show picture button instead of its text
    // (channel-picture.js); off, it stays plain text.
    const CP = window.ChannelPicture && window.ChannelPicture.enabled() ? window.ChannelPicture : null;
    if (CP) CP.beginRender();

    msgEl.innerHTML = messages.map((msg, msgIdx) => {
      const sender = msg.sender || 'Unknown';
      const picture = CP ? CP.detect(msg.text) : null;
      const senderColor = getSenderColor(sender);
      const senderLetter = sender.replace(/[^\w]/g, '').charAt(0).toUpperCase() || '?';

      let rawBody = msg.text || '';
      // Detect a leading @TARGET reply prefix and split it out so we can
      // style it in the sender color (#1367 detail-view spec).
      let replyTarget = '';
      const replyMatch = rawBody.match(/^@([A-Za-z0-9_\-]{1,32})\s+/);
      if (replyMatch) {
        replyTarget = replyMatch[1];
        rawBody = rawBody.slice(replyMatch[0].length);
      }
      let displayText = highlightMentions(rawBody);
      if (replyTarget) {
        displayText = '<span class="ch-reply-target" style="color:' + senderColor + '">@' +
          escapeHtml(replyTarget) + '</span> ' + displayText;
      }


      const safeId = btoa(encodeURIComponent(sender));

      // Ping-bot reply (server-synthesized in GetChannelMessages when this
      // message's text matches a trigger word (pingTriggerWords) -- see
      // pingBotReply in db.go).
      // CoreScope-only: never transmitted back onto the mesh, since
      // CoreScope has no publish path to a MeshCore broker/radio. The
      // "Not sent to the mesh" caveat is load-bearing, not decoration --
      // without it this could be misread as a real bot reply the sender's
      // own radio received.
      // "View path" needs a packet hash to look up. Shown even for a
      // 0-hop reply -- the map now plots every station that heard the
      // packet (not just the deepest relay chain), so a direct-only ping
      // still has a spread worth visualizing (see GetPacketPath).
      const viewPathHtml = (msg.botReply && msg.packetHash)
        ? ` · <button type="button" class="ch-analyze-link" data-view-path="${escapeHtml(msg.packetHash)}" style="background:none;border:none;padding:0;cursor:pointer;font:inherit">View path →</button>`
        : '';
      const pingScoresLinkHtml = msg.botReply
        ? ` · <a href="#/ping-scores" style="font:inherit"><svg class="ph-icon" aria-hidden="true" style="width:1em;height:1em;vertical-align:-0.15em"><use href="/icons/phosphor-sprite.svg#ph-trophy"/></svg> Ping Scores</a>`
        : '';
      const botReplyHtml = msg.botReply ? `<div class="ch-msg ch-message ch-bot-message">
        <div class="ch-avatar" aria-hidden="true" style="background:var(--text-muted)">🤖</div>
        <div class="ch-msg-content ch-message-content">
          <div class="ch-msg-sender ch-message-sender" style="color:var(--text-muted)">${escapeHtml(msg.botReply.sender || 'CoreScopeBot')}</div>
          <div class="ch-msg-bubble ch-message-bubble" dir="auto">${escapeHtml(msg.botReply.text || '')}</div>
          <div class="ch-msg-meta ch-message-meta">Not sent to the mesh — CoreScope-only reply${viewPathHtml}${pingScoresLinkHtml}</div>
        </div>
      </div>` : '';

      // #1367: emit BOTH the new chat-app class names (.ch-message /
      // .ch-message-bubble / .ch-message-meta) and the legacy .ch-msg*
      // names so existing tests/themes don't regress.
      return `<div class="ch-msg ch-message">
        <div class="ch-avatar ch-tappable" style="background:${senderColor}" tabindex="0" role="button" data-node="${safeId}">${senderLetter}</div>
        <div class="ch-msg-content ch-message-content"${msg.packetHash ? ` data-msg-hash="${escapeHtml(msg.packetHash)}"` : ''}>
          <div class="ch-msg-sender ch-message-sender ch-sender-link ch-tappable" style="color:${senderColor}" tabindex="0" role="button" data-node="${safeId}">${escapeHtml(sender)}</div>
          <div class="ch-msg-bubble ch-message-bubble${picture ? ' ch-msg-picture' : ''}" dir="auto">${picture ? CP.blockHtml(picture, String(msg.packetHash || msg.packetId || 'i' + msgIdx), msg.sender || '', pictureFacts(msg)) : displayText}</div>
          <div class="ch-msg-meta ch-message-meta">${metaLineHtml(msg, picture)}</div>
        </div>
      </div>${botReplyHtml}`;
    }).join('');
    if (CP) CP.restore(msgEl);
    if (airtimeExplainer) airtimeExplainer.restore(); // #2067
  }

  // #2067: messages a live reception changed (more receptions, a grown
  // airtime), updated where they are: the meta line and a picture's lines,
  // nothing else, so the list keeps its scroll and what the reader opened.
  function patchMessages(changed) {
    const msgEl = document.getElementById('chMessages');
    if (!msgEl) return;
    const CP = window.ChannelPicture && window.ChannelPicture.enabled() ? window.ChannelPicture : null;
    const byHash = new Map();
    msgEl.querySelectorAll('.ch-msg-content[data-msg-hash]').forEach(function (el) { byHash.set(el.getAttribute('data-msg-hash'), el); });
    changed.forEach(function (msg) {
      const el = byHash.get(msg.packetHash);
      if (!el) return;
      const picture = CP ? CP.detect(msg.text) : null;
      const patch = function () {
        const metaEl = el.querySelector(':scope > .ch-msg-meta');
        if (metaEl) metaEl.innerHTML = metaLineHtml(msg, picture);
        const block = picture ? el.querySelector('.ch-pic[data-ch-pic]') : null;
        if (block) CP.updateFacts(block, pictureFacts(msg));
      };
      // The airtime buttons are redrawn with their line: the focus goes back to the one that had it.
      if (airtimeExplainer) { airtimeExplainer.keepFocus(el, patch); airtimeExplainer.refresh(msg.packetHash); } else patch();
    });
  }

  function scrollToBottom() {
    const msgEl = document.getElementById('chMessages');
    if (msgEl) { msgEl.scrollTop = msgEl.scrollHeight; autoScroll = true; document.getElementById('chScrollBtn')?.classList.add('hidden'); }
  }

  window._channelsRenderMessagesForTest = renderMessages;
  window._channelsHeaderInfoForTest = channelHeaderInfo;
  window._channelsOldestTimestampForTest = oldestTimestamp;
  window._channelsPingBotReplyForTest = pingBotReply;
  window._channelsSetStateForTest = function (state) {
    if (!state) return;
    if (Array.isArray(state.channels)) channels = state.channels;
    if (Array.isArray(state.messages)) messages = state.messages;
    if (Object.prototype.hasOwnProperty.call(state, 'selectedHash')) selectedHash = state.selectedHash;
  };
  window._channelsSetObserverRegionsForTest = function (byId, byName) {
    observerIataById = byId || {};
    observerIataByName = byName || {};
  };
  window._channelsSelectChannelForTest = selectChannel;
  window._channelsRefreshMessagesForTest = refreshMessages;
  window._channelsMergeWsAppendedIntoRestForTest = mergeWsAppendedIntoRest;
  window._channelsMergeClientChannelStateForTest = mergeClientChannelState;
  window._channelsNormalizeObservedPathHashSizesForTest = normalizeObservedPathHashSizes;
  window._channelsUnionObservedPathHashSizesForTest = unionObservedPathHashSizes;
  window._channelsRenderSenderPathHashBadgeForTest = renderSenderPathHashBadge;
  window._channelsDeduplicateAndMergeForTest = deduplicateAndMerge;
  window._channelsLoadChannelsForTest = loadChannels;
  window._channelsRenderChannelRowForTest = renderChannelRow;
  window._channelsRenderChannelRowMobileForTest = renderChannelRowMobile;
  window._channelsSetChannelHeaderForTest = setChannelHeader;
  window._channelsRowMenuNextIndexForTest = rowMenuNextIndex;
  window._channelsRowMenuItemsForTest = ROW_MENU_ITEMS;
  window._channelsTickChannelTimesForTest = tickChannelTimes;
  window._channelsRenderKnownChannelRowForTest = renderKnownChannelRow;
  window._channelsBeginMessageRequestForTest = beginMessageRequest;
  window._channelsIsStaleMessageRequestForTest = isStaleMessageRequest;
  window._channelsReconcileSelectionForTest = reconcileSelectionAfterChannelRefresh;
  window._channelsRemoveKeyHandlerForTest = removeUserChannelKey;
  window._channelsGetStateForTest = function () {
    return { channels: channels, messages: messages, selectedHash: selectedHash };
  };
  window._channelsShouldProcessWSMessageForRegion = shouldProcessWSMessageForRegion;
  registerPage('channels', { init, destroy });
})();
