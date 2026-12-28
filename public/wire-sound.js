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

  function initialState() { return { seen: null, lastToneAt: -Infinity }; }

  // ctx: { now, on, live, paused, hidden }. live is false for the first
  // answer of a visit, after a reconnect, a return to the tab or a filter
  // change: those lines are old. Every snapshot becomes the remembered set,
  // so a muted or refused line never plays later.
  function decide(state, lines, ctx) {
    var seen = state.seen;
    var next = { seen: new Set(lines.map(function (line) { return line.id; })), lastToneAt: state.lastToneAt };
    if (!seen || !ctx.live || !ctx.on || ctx.paused || ctx.hidden) return { state: next, tone: null };
    var fresh = lines.filter(function (line) { return !seen.has(line.id); });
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

  // The 44 px toggle (styled by .wire-button) appended to the page's
  // controls. Its text never changes; aria-pressed carries the state.
  function mount(parent) {
    var player = createPlayer({ engine: root.MeshAudio });
    var toggle = root.document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'wire-button wire-sound';
    toggle.textContent = 'Tone for new lines';
    toggle.setAttribute('aria-pressed', 'false');
    toggle.addEventListener('click', function () {
      player.setOn(!player.isOn());
      toggle.setAttribute('aria-pressed', String(player.isOn()));
    });
    parent.appendChild(toggle);
    return player;
  }

  root.WireSound = { GAP_MS: GAP_MS, TONES: TONES, initialState: initialState, decide: decide, createPlayer: createPlayer, mount: mount };
})(typeof window !== 'undefined' ? window : globalThis);
