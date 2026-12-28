/* MeshView Wire sound (#1806 part C). Off at every visit; nothing is saved.
 * decide() is pure: given the remembered ids and the newest snapshot it
 * says whether one tone plays. The player only adds a clock, a button and
 * the shared engine in audio.js. */
'use strict';

(function (root) {
  var GAP_MS = 30000;
  // Hz; big news gets the lower tone.
  var TONES = { normal: 880, big: 440 };
  var TONE_SECONDS = 0.35;

  function initialState() { return { seen: null, newest: -Infinity, lastToneAt: -Infinity }; }

  function newestAt(lines) {
    var newest = -Infinity;
    lines.forEach(function (line) { var at = Date.parse(line.at); if (at > newest) newest = at; });
    return newest;
  }

  // ctx: { now, on, live, paused, hidden }. live is false for the first
  // answer of a visit, after a reconnect, a return to the tab or a filter
  // change: those lines are old. Every snapshot becomes the remembered set,
  // so a muted or refused line never plays later. A line older than the
  // newest one already there is old news too (#1806 F1: a LIFTED opening
  // that takes another's place), as for the page's count and announcement.
  function decide(state, lines, ctx) {
    var seen = state.seen;
    var next = { seen: new Set(lines.map(function (line) { return line.id; })), newest: newestAt(lines), lastToneAt: state.lastToneAt };
    if (!seen || !ctx.live || !ctx.on || ctx.paused || ctx.hidden) return { state: next, tone: null };
    var fresh = lines.filter(function (line) { return !seen.has(line.id) && !(Date.parse(line.at) < state.newest); });
    if (!fresh.length || ctx.now - state.lastToneAt < GAP_MS) return { state: next, tone: null };
    next.lastToneAt = ctx.now;
    return { state: next, tone: fresh.some(function (line) { return line.big; }) ? 'big' : 'normal' };
  }

  function createPlayer(deps) {
    var clock = deps.clock || Date.now;
    var engine = deps.engine;
    var state = initialState();
    var on = false;
    return {
      isOn: function () { return on; },
      // Called from the tap, so the engine may start its audio context.
      setOn: function (value) {
        on = value === true;
        if (on && engine && engine.unlock) engine.unlock();
      },
      hear: function (lines, ctx) {
        var r = decide(state, lines, { now: clock(), on: on, live: ctx.live, paused: ctx.paused, hidden: ctx.hidden });
        state = r.state;
        if (r.tone && engine && engine.playTone) engine.playTone(TONES[r.tone], TONE_SECONDS);
        return r.tone;
      },
    };
  }

  // A checkbox like "Announce new lines" (styled by .wire-option), so on and
  // off show by more than colour. It is added to the page's controls.
  function mount(parent) {
    var player = createPlayer({ engine: root.MeshAudio });
    var doc = root.document;
    var label = doc.createElement('label');
    label.className = 'wire-option wire-sound';
    var box = doc.createElement('input');
    box.type = 'checkbox';
    var text = doc.createElement('span');
    text.textContent = 'Tone for new lines';
    label.append(box, text);
    // click, not change: iOS starts audio only inside the tap's own event.
    box.addEventListener('click', function () { player.setOn(box.checked); });
    parent.appendChild(label);
    return player;
  }

  root.WireSound = { GAP_MS: GAP_MS, TONES: TONES, initialState: initialState, decide: decide, createPlayer: createPlayer, mount: mount };
})(typeof window !== 'undefined' ? window : globalThis);
