'use strict';
// MeshView Wire sound (#1806 part C): the decision with a fake clock, the
// thin player and the tone helper in the shared engine (public/audio.js).
// Both files run in a vm context, as the browser loads them.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeAudio(tones, state = 'running') {
  return function AudioContext() {
    const ctx = {
      state, currentTime: 0, destination: {},
      resume() { ctx.state = 'running'; return Promise.resolve(); },
      createGain() {
        return { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
      },
      createOscillator() {
        const osc = { type: '', frequency: { value: 0 }, connect() {}, stop() {},
          start() { tones.push(osc.frequency.value); } };
        return osc;
      },
    };
    return ctx;
  };
}

function load(tones, storage, audioState) {
  const store = new Map();
  const ctx = {
    console, Set, Map, Math, Number, Date, Promise,
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { storage.push(k); store.set(k, String(v)); } },
    document: { createElement() { throw new Error('the decision must not touch the DOM'); } },
  };
  ctx.window = ctx;
  ctx.AudioContext = fakeAudio(tones, audioState);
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
const live = (now, extra = {}) => ({ now, on: true, live: true, paused: false, hidden: false, ...extra });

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

// The remembered ids are only the newest snapshot (bounded by MAX_LINES).
assert.deepEqual([...S.decide(t.state, [line('z')], live(0, { on: false })).state.seen], ['z']);

// The player: off at every visit, a fake clock, the shared engine.
let now = 0;
const player = S.createPlayer({ clock: () => now, engine: win.MeshAudio });
assert.equal(player.isOn(), false, 'off at every visit');
player.hear([line('a')], { live: false });
now = 60000;
player.hear([line('a'), line('b')], { live: true });
assert.deepEqual(tones, [], 'no tone before the tap');
player.setOn(true);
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
// A suspended context (no gesture yet) asks to resume and plays nothing.
const t3 = [];
const w3 = load(t3, [], 'suspended');
w3.MeshAudio.unlock();
const w4 = load(t3, [], 'suspended');
assert.equal(w4.MeshAudio.playTone(440, 0.3), false);
assert.deepEqual(t3, []);

console.log('MeshView Wire sound unit tests passed');
