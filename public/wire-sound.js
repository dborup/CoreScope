/* MeshView Wire sound (#1806 part C). Off at every visit; nothing is saved.
 * decide() is pure: given the remembered snapshot and the newest one it
 * says whether one tone plays. The player only adds a clock, a button and
 * the shared engine in audio.js. */
'use strict';

(function (root) {
  var GAP_MS = 30000;
  // Hz; big news gets the lower tone.
  var TONES = { normal: 880, big: 440 };
  var TONE_SECONDS = 0.35;

  function initialState() { return { previous: null, lastToneAt: -Infinity }; }

  // ctx: { now, on, live, walked, asOf, paused, hidden, isNew }. live is
  // false for the first answer of a visit, after a reconnect or a failed
  // poll, a return to the tab or a filter change: those lines are old. Every
  // snapshot becomes the remembered one, so a muted or refused line never
  // plays later. Which line is new is the page's own rule,
  // isNew(previous, walked, asOf) from wire.js, the one that counts and
  // announces lines (#1806 F1, R1, R4, #1863): an old LIFTED line that turns
  // up when the history walk ends is not new; a role or group line that
  // comes late is, and so is a LIFTED line of the running hour (asOf is the
  // answer's server time, the same the page uses). The remembered snapshot
  // is the page's baseline too: the lines it shows and those it holds while
  // the reader is scrolled up or paused (#1863).
  function decide(state, lines, ctx) {
    var next = { previous: lines, lastToneAt: state.lastToneAt };
    if (!state.previous || !ctx.live || !ctx.on || ctx.paused || ctx.hidden) return { state: next, tone: null };
    var fresh = lines.filter(ctx.isNew(state.previous, ctx.walked === true, ctx.asOf));
    if (!fresh.length || ctx.now - state.lastToneAt < GAP_MS) return { state: next, tone: null };
    next.lastToneAt = ctx.now;
    return { state: next, tone: fresh.some(function (line) { return line.big; }) ? 'big' : 'normal' };
  }

  function createPlayer(deps) {
    var clock = deps.clock || Date.now;
    var engine = deps.engine;
    var isNew = deps.isNew;
    var state = initialState();
    var on = false;
    var available = deps.available !== false;
    return {
      isOn: function () { return on; },
      // False until the page knows the Wire is on (#1806 review 2 F4): no
      // tone and no audio context while the config is still loading or off.
      setAvailable: function (value) {
        available = value === true;
        if (!available) on = false;
      },
      // Called from the tap, so the engine may start its audio context.
      setOn: function (value) {
        on = value === true && available;
        if (on && engine && engine.unlock) engine.unlock();
      },
      hear: function (lines, ctx) {
        var r = decide(state, lines, { now: clock(), on: on, live: ctx.live, walked: ctx.walked, asOf: ctx.asOf, paused: ctx.paused, hidden: ctx.hidden, isNew: isNew });
        state = r.state;
        if (r.tone && engine && engine.playTone) engine.playTone(TONES[r.tone], TONE_SECONDS);
        return r.tone;
      },
    };
  }

  // A checkbox like "Announce new lines" (styled by .wire-option), so on and
  // off show by more than colour. It is added to the page's controls.
  // Hidden until setAvailable(true): the page calls it once the Wire is on.
  // isNew is the page's rule for a new line (wire.js).
  function mount(parent, isNew) {
    var player = createPlayer({ engine: root.MeshAudio, available: false, isNew: isNew });
    var doc = root.document;
    var label = doc.createElement('label');
    label.className = 'wire-option wire-sound';
    label.hidden = true;
    var box = doc.createElement('input');
    box.type = 'checkbox';
    var text = doc.createElement('span');
    text.textContent = 'Tone for new lines';
    label.append(box, text);
    // click, not change: iOS starts audio only inside the tap's own event.
    box.addEventListener('click', function () {
      player.setOn(box.checked);
      box.checked = player.isOn();
    });
    parent.appendChild(label);
    player.element = label; // the page may move it (Tab order on phones)
    var setAvailable = player.setAvailable;
    player.setAvailable = function (value) {
      setAvailable(value);
      label.hidden = value !== true;
      box.checked = player.isOn();
    };
    return player;
  }

  root.WireSound = { GAP_MS: GAP_MS, TONES: TONES, initialState: initialState, decide: decide, createPlayer: createPlayer, mount: mount };
})(typeof window !== 'undefined' ? window : globalThis);
