'use strict';
// MeshView Wire sound (#1806 part C): the decision with a fake clock, the
// thin player and the tone helper in the shared engine (public/audio.js).
// Both files run in a vm context, as the browser loads them.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
// The page's rule for a new line; the tone asks the same one (#1806 R1, R4).
const { isNew } = require('./public/wire.js');

function fakeAudio(tones, state = 'running', made = []) {
  return function AudioContext() {
    const ctx = {
      state, currentTime: 0, destination: {}, resumed: 0,
      resume() { ctx.resumed++; ctx.state = 'running'; return Promise.resolve(); },
      createGain() {
        return { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
      },
      createOscillator() {
        const osc = { type: '', frequency: { value: 0 }, connect() {}, stop() {},
          start() { tones.push(osc.frequency.value); } };
        return osc;
      },
    };
    made.push(ctx);
    return ctx;
  };
}

function load(tones, storage, audioState, saved = {}, made) {
  const store = new Map(Object.entries(saved));
  const ctx = {
    console, Set, Map, Math, Number, Date, Promise,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { storage.push(k); store.set(k, String(v)); } },
    document: { createElement() { throw new Error('the decision must not touch the DOM'); } },
  };
  ctx.window = ctx;
  ctx.AudioContext = fakeAudio(tones, audioState, made);
  vm.createContext(ctx);
  for (const file of ['audio.js', 'wire-sound.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

const tones = [];
const writes = [];
const win = load(tones, writes);
const S = win.WireSound;
assert.ok(S, 'wire-sound.js exports window.WireSound');
assert.equal(S.GAP_MS, 30000);
assert.ok(S.TONES.big < S.TONES.normal, 'big news has the lower tone');

const line = (id, big = false) => ({ id, big });
// asOf is the answer's server time (#1863): the running hour is 06:00.
const ASOF = Date.UTC(2026, 0, 2, 6, 30);
const live = (now, extra = {}) => ({ now, on: true, live: true, paused: false, hidden: false, asOf: ASOF, isNew, ...extra });

// decide(): the first snapshot is old lines, even when "live".
let r = S.decide(S.initialState(), [line('a'), line('b', true)], live(0));
assert.equal(r.tone, null, 'no tone for the lines already there');
r = S.decide(r.state, [line('a'), line('b', true), line('c')], live(60000));
assert.equal(r.tone, 'normal', 'a fresh line plays the normal tone');
assert.equal(r.state.lastToneAt, 60000);

// At most one tone in 30 seconds; a refused tone is not queued.
let t = S.decide(r.state, [line('a'), line('c'), line('d')], live(60000 + 29999));
assert.equal(t.tone, null, 'second tone within 30 s is refused');
assert.equal(t.state.lastToneAt, 60000);
t = S.decide(t.state, [line('a'), line('c'), line('d')], live(60000 + 30000));
assert.equal(t.tone, null, 'a refused line is old afterwards, not queued');
t = S.decide(t.state, [line('d'), line('e')], live(90000));
assert.equal(t.tone, 'normal', 'a new line 30 s later plays');

// Several fresh lines play one tone; a big one makes it the lower tone.
t = S.decide(t.state, [line('e'), line('f'), line('g', true), line('h')], live(200000));
assert.equal(t.tone, 'big');

// Never while off, paused, hidden or for a reconnect's lines (not live),
// and those lines stay old afterwards.
for (const ctx of [{ on: false }, { paused: true }, { hidden: true }, { live: false }]) {
  const muted = S.decide(t.state, [line('h'), line('x')], live(400000, ctx));
  assert.equal(muted.tone, null, JSON.stringify(ctx));
  assert.equal(S.decide(muted.state, [line('h'), line('x')], live(500000)).tone, null, 'still old: ' + JSON.stringify(ctx));
}

// The remembered lines are only the newest snapshot (bounded by MAX_LINES).
assert.deepEqual(S.decide(t.state, [line('z')], live(0, { on: false })).state.previous.map(l => l.id), ['z']);

// The player: off at every visit, a fake clock, the shared engine.
let now = 0;
const player = S.createPlayer({ clock: () => now, engine: win.MeshAudio, isNew });
assert.equal(player.isOn(), false, 'off at every visit');
player.hear([line('a')], { live: false });
now = 60000;
player.hear([line('a'), line('b')], { live: true });
assert.deepEqual(tones, [], 'no tone before the tap');
assert.equal(win.MeshAudio.getContext(), null, 'no audio context before the tap');
player.setOn(true);
assert.ok(win.MeshAudio.getContext(), 'the tap itself creates the audio context (iPhone rule)');
assert.deepEqual(tones, [], 'turning on plays nothing for the lines already there');
now = 120000;
player.hear([line('a'), line('b'), line('c', true)], { live: true });
assert.deepEqual(tones, [S.TONES.big]);
now = 130000;
player.hear([line('c'), line('d')], { live: true });
assert.deepEqual(tones, [S.TONES.big], 'within 30 s');
now = 200000;
player.hear([line('d'), line('e')], { live: true });
assert.deepEqual(tones, [S.TONES.big, S.TONES.normal]);
player.setOn(false);
now = 300000;
player.hear([line('e'), line('f')], { live: true });
assert.equal(tones.length, 2, 'off again');
assert.deepEqual(writes, [], 'nothing is saved: Wire sound never writes localStorage');
assert.equal(win.MeshAudio.isEnabled(), false, 'Live sonification stays as it was');

// playTone(): Live's engine, without turning Live's sound on.
const t2 = [];
const w2 = load(t2, []);
assert.equal(w2.MeshAudio.playTone(440, 0.3), true);
assert.deepEqual(t2, [440]);
assert.equal(w2.MeshAudio.isEnabled(), false);

// The iPhone rule (review F3): the tap itself starts or resumes the
// context. A context that starts suspended is running after unlock().
const t3 = [];
const made3 = [];
const w3 = load(t3, [], 'suspended', {}, made3);
w3.MeshAudio.unlock();
assert.equal(made3.length, 1, 'unlock() creates the context in the tap');
assert.equal(made3[0].state, 'running', 'unlock() resumes a suspended context');
made3[0].state = 'suspended';
w3.MeshAudio.unlock();
assert.equal(made3.length, 1, 'one context per page');
assert.equal(made3[0].state, 'running', 'a later tap resumes it again');
// Without a tap: a suspended context asks to resume and plays nothing.
const made4 = [];
const w4 = load(t3, [], 'suspended', {}, made4);
assert.equal(w4.MeshAudio.playTone(440, 0.3), false);
assert.deepEqual(t3, []);
assert.equal(made4[0].resumed, 1);
// Safari's third state (a call, a background tab) is treated the same.
made4[0].state = 'interrupted';
assert.equal(w4.MeshAudio.playTone(440, 0.3), false);
assert.equal(made4[0].resumed, 2, 'interrupted asks to resume like suspended');
assert.deepEqual(t3, []);

// Live's saved volume (review F1, F2): read only, never changed by the tone.
const saved = { 'live-audio-volume': '0.8', 'live-audio-enabled': 'true' };
const made5 = [];
const w5writes = [];
const w5 = load([], w5writes, 'running', saved, made5);
w5.MeshAudio.unlock();
assert.equal(w5.MeshAudio.getVolume(), 0.8, 'the tone uses Live saved volume from the first tap');
assert.equal(w5.MeshAudio.isEnabled(), false, 'the tap does not turn Live sound on');
w5.MeshAudio.restore();
assert.equal(w5.MeshAudio.getVolume(), 0.8, 'Live opened after a Wire tap plays its saved volume');
assert.equal(made5.length, 1);
assert.deepEqual(w5writes, [], 'the tone reads the volume and writes nothing');
// Audio Lab first: it creates the context at the default; Live then still
// gets its saved volume.
const w6 = load([], [], 'running', saved);
w6.MeshAudio.setEnabled(true);
w6.MeshAudio.restore();
assert.equal(w6.MeshAudio.getVolume(), 0.8, 'Live after Audio Lab plays its saved volume');
// After Live has set the volume, a Wire tap keeps it.
const w7 = load([], [], 'running', saved);
w7.MeshAudio.restore();
w7.MeshAudio.setVolume(0.5);
w7.MeshAudio.unlock();
assert.equal(w7.MeshAudio.getVolume(), 0.5, 'a tap after Live keeps the volume Live set');

// Review 2 F4: until the page knows the Wire is on, a tap does nothing:
// no tone, no audio context. Turning it unavailable again switches it off.
{
  const made = [];
  const w = load([], [], 'suspended', {}, made);
  const p = w.WireSound.createPlayer({ engine: w.MeshAudio, available: false });
  p.setOn(true);
  assert.equal(p.isOn(), false, 'a tap before the Wire is on turned the tone on');
  assert.equal(made.length, 0, 'a tap before the Wire is on made an audio context');
  p.setAvailable(true);
  p.setOn(true);
  assert.equal(p.isOn(), true);
  assert.equal(made.length, 1);
  p.setAvailable(false);
  assert.equal(p.isOn(), false, 'the Wire turned off keeps the tone on');
}

// Review 2 F1: a saved Live volume of 0 stays 0. Live muted with the
// slider, then another page and back to Live (restore() again) stays
// silent; so does a cold load with "0" saved, with or without Live's sound.
{
  const mute = load([], [], 'running', { 'live-audio-enabled': 'true', 'live-audio-volume': '0.8' });
  mute.MeshAudio.restore();
  mute.MeshAudio.setVolume(0);
  mute.MeshAudio.restore();
  assert.equal(mute.MeshAudio.getVolume(), 0, 'a muted Live came back audible after leaving and returning');
  const coldOn = load([], [], 'running', { 'live-audio-enabled': 'true', 'live-audio-volume': '0' });
  coldOn.MeshAudio.restore();
  assert.equal(coldOn.MeshAudio.getVolume(), 0, 'a saved 0 became audible on a cold load');
  const coldWire = load([], [], 'running', { 'live-audio-volume': '0' });
  coldWire.MeshAudio.unlock();
  assert.equal(coldWire.MeshAudio.getVolume(), 0, 'the Wire tone ignored a saved 0');
  // A broken or out-of-range value still falls back or is clamped.
  const junk = load([], [], 'running', { 'live-audio-volume': 'abc' });
  junk.MeshAudio.unlock();
  assert.equal(junk.MeshAudio.getVolume(), 0.3, 'an invalid saved volume falls back to the default');
  const loud = load([], [], 'running', { 'live-audio-volume': '7' });
  loud.MeshAudio.unlock();
  assert.equal(loud.MeshAudio.getVolume(), 1, 'a saved volume above 1 is clamped');
}

// Review 2 F5: getVolume() gives the same number in every order. With Live's
// sound off and 0.8 saved, no context exists after restore(); the number
// shown is still 0.8, as after a Wire tap.
{
  const off = { 'live-audio-volume': '0.8' };
  const cold = load([], [], 'running', off);
  cold.MeshAudio.restore();
  assert.equal(cold.MeshAudio.getVolume(), 0.8, 'without a context getVolume() showed the default, not the saved volume');
  const tapped = load([], [], 'running', off);
  tapped.MeshAudio.unlock();
  tapped.MeshAudio.restore();
  assert.equal(tapped.MeshAudio.getVolume(), 0.8);
  assert.equal(load([], [], 'running').MeshAudio.getVolume(), 0.3, 'nothing saved: the default');
}

// #1806 F1: a LIFTED line older than the newest line already shown is old
// news (an opening that takes another's place): no tone. A line at or after
// the newest one still plays.
const at = h => new Date(Date.UTC(2026, 0, 2, h)).toISOString();
const timed = (id, h, kind = 'new', big = false) => ({ id, kind, big, at: at(h) });
{
  let s = S.decide(S.initialState(), [timed('a', 3), timed('b', 5)], live(0));
  s = S.decide(s.state, [timed('old', 1, 'lifted', true), timed('a', 3), timed('b', 5)], live(60000));
  assert.equal(s.tone, null, 'an old LIFTED line played a tone');
  s = S.decide(s.state, [timed('old', 1, 'lifted', true), timed('a', 3), timed('b', 5), timed('same', 5)], live(120000));
  assert.equal(s.tone, 'normal', 'a line as new as the newest plays');
}

// #1806 R1 (part B): only LIFTED can be old news. A role line comes half an
// hour after its time and a group line has its quarter's start as its time:
// both play although a newer line is shown, also as the walk ends.
for (const kind of ['role', 'new', 'back']) {
  for (const walked of [false, true]) {
    const s = S.decide(S.decide(S.initialState(), [timed('a', 3), timed('b', 5)], live(0)).state,
      [timed('late', 1, kind), timed('a', 3), timed('b', 5)], live(60000, { walked }));
    assert.equal(s.tone, 'normal', `a late ${kind} line played no tone (walked: ${walked})`);
  }
}

// #1806 R4 (part B): the first answer after the server's history walk brings
// the LIFTED lines the walk found. They are history, also when nothing else
// is shown (only LIFTED chosen); a LIFTED line in a later answer is news.
{
  let s = S.decide(S.initialState(), [], live(0));
  s = S.decide(s.state, [timed('lift', 1, 'lifted', true)], live(60000, { walked: true }));
  assert.equal(s.tone, null, 'an old LIFTED line played a tone as the walk ended');
  s = S.decide(s.state, [timed('lift', 1, 'lifted', true), timed('lift2', 2, 'lifted', true)], live(120000));
  assert.equal(s.tone, 'big', 'a new LIFTED opening after the walk played no tone');
}

// #1863: a LIFTED line of the running hour plays, although a line from
// later in that hour is already shown; the same line once the next hour has
// begun does not. The tone uses the page's rule with the answer's time.
{
  const at0510 = new Date(Date.UTC(2026, 0, 2, 5, 10)).toISOString();
  const shown = [timed('a', 3), { id: 'b', kind: 'new', big: false, at: at0510 }];
  const first = S.decide(S.initialState(), shown, live(0, { asOf: Date.UTC(2026, 0, 2, 5, 20) })).state;
  const lines = [...shown, timed('lift', 5, 'lifted', true)];
  assert.equal(S.decide(first, lines, live(60000, { asOf: Date.UTC(2026, 0, 2, 5, 21) })).tone, 'big', 'a LIFTED line of the running hour played no tone');
  assert.equal(S.decide(first, lines, live(60000, { asOf: Date.UTC(2026, 0, 2, 6, 1) })).tone, null, 'a LIFTED line before the running hour played a tone');
  // The page and the tone agree on the same answer.
  assert.deepEqual(require('./public/wire.js').arrivals(shown, lines, false, Date.UTC(2026, 0, 2, 5, 21)).map(l => l.id), ['lift']);
}

// #1863: page and tone share one baseline: the lines shown and the lines
// held while the reader is scrolled up (or paused), which together are the
// last answer the tone heard. A LIFTED line older than a held line, before
// the running hour, is old for both: no tone and no count. One newer than
// every line is new for both.
{
  const W = require('./public/wire.js');
  const shown = [timed('a', 3)];
  const held = timed('h', 5);
  const first = S.decide(S.initialState(), shown, live(0)).state;
  const second = S.decide(first, [...shown, held], live(60000));
  assert.equal(second.tone, 'normal', 'the held line played no tone');
  const older = [...shown, timed('lift', 4, 'lifted', true), held];
  assert.equal(S.decide(second.state, older, live(120000)).tone, null, 'a LIFTED line older than the held line played a tone');
  assert.deepEqual(W.splitSnapshot(shown, older, true, false, ASOF, [held]),
    { visible: [shown[0], older[1]], waiting: [held] }, 'a LIFTED line older than a held line was counted as new');
  const newer = [...shown, held, { id: 'lift', kind: 'lifted', big: true, at: new Date(Date.UTC(2026, 0, 2, 5, 30)).toISOString() }];
  assert.equal(S.decide(second.state, newer, live(120000)).tone, 'big', 'a LIFTED line newer than every line played no tone');
  assert.deepEqual(W.splitSnapshot(shown, newer, true, false, ASOF, [held]).waiting.map(l => l.id), ['h', 'lift']);
}

// The player hands the page's walk flag and the answer's time to the rule.
{
  let clock = 0;
  const p = S.createPlayer({ clock: () => clock, engine: { unlock() {}, playTone() {} }, isNew });
  p.setOn(true);
  const shown = [timed('a', 3), timed('b', 5)];
  p.hear(shown, { live: false, asOf: ASOF });
  clock = 60000;
  assert.equal(p.hear([timed('old', 4, 'lifted', true), ...shown], { live: true, asOf: ASOF }), null, 'the player dropped asOf');
}

// The player hands the page's walk flag to the rule.
{
  let clock = 0;
  const heard = [];
  const p = S.createPlayer({ clock: () => clock, engine: { unlock() {}, playTone: hz => heard.push(hz) }, isNew });
  p.setOn(true);
  p.hear([], { live: false });
  clock = 60000;
  assert.equal(p.hear([timed('lift', 1, 'lifted', true)], { live: true, walked: true }), null, 'the player dropped walked');
  clock = 120000;
  assert.equal(p.hear([timed('lift', 1, 'lifted', true), timed('role', 0, 'role')], { live: true }), 'normal');
  assert.deepEqual(heard, [S.TONES.normal]);
}

// Review 3 N1: Live's slider moved before any audio context exists. The
// number is kept and saved, no context is made, and the first tap starts
// the context at that volume.
{
  const made = [];
  const writes = [];
  const w = load([], writes, 'running', {}, made);
  w.MeshAudio.setVolume(0.6);
  assert.equal(made.length, 0, 'setVolume() made an audio context');
  assert.equal(w.MeshAudio.getVolume(), 0.6, 'setVolume() before a context was lost');
  assert.deepEqual(writes, ['live-audio-volume']);
  w.MeshAudio.setVolume(3);
  assert.equal(w.MeshAudio.getVolume(), 1, 'a volume above 1 is clamped before a context');
  w.MeshAudio.setVolume(0.25);
  w.MeshAudio.unlock();
  assert.equal(made.length, 1);
  assert.equal(w.MeshAudio.getVolume(), 0.25, 'the first context ignored the volume set before it');
}

// #1863: the user guide names the tone control by its own label and says
// what it does: off at every visit, a lower tone for big news, at most one
// tone per gap, silent on first load and while paused or hidden.
{
  const w = load([], []);
  w.document = { createElement: tag => ({ tag, children: [], append(...n) { this.children.push(...n); }, addEventListener() {} }) };
  let control = null;
  w.WireSound.mount({ appendChild(node) { control = node; } }, isNew);
  const label = control && control.children.map(n => n.textContent).filter(Boolean).join(' ');
  assert.equal(label, 'Tone for new lines');
  const guide = fs.readFileSync(path.join(__dirname, 'docs/user-guide/getting-started.md'), 'utf8');
  const wire = guide.slice(guide.indexOf('## MeshView Wire'), guide.indexOf('\n## ', guide.indexOf('## MeshView Wire') + 1)).replace(/\s+/g, ' ');
  assert.ok(wire.includes('**' + label + '**'), 'the guide does not name the tone control');
  for (const [re, what] of [[/off at every visit/i, 'off at every visit'], [/lower tone/i, 'the lower tone for big news'],
    [new RegExp('one tone every ' + S.GAP_MS / 1000 + ' seconds'), 'the gap between tones'], [/first load/i, 'silent on first load'],
    [/paused/i, 'silent while paused'], [/hidden/i, 'silent while hidden']]) {
    assert.match(wire.slice(wire.indexOf('**' + label + '**')), re, 'the guide does not say ' + what);
  }
}

console.log('MeshView Wire sound unit tests passed');
