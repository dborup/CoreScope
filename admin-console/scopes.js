/* scopes.js — the admin console's scope tools.
 *
 * Scopes are the firmware's regions: which flood packets a repeater
 * forwards. Under the command box (cli.js): reads that run at once, one
 * scope name (and a parent, for Add) with a button per change, and Clear
 * default and Save scopes. Every change only fills in its command, so Send
 * stays the one step that changes the node.
 *
 * Firmware v1.19.0, CommonCLI.cpp handleRegionCmd and RegionMap.cpp:
 *   - a name is 1 to 30 bytes (name[31]) that is_name_char takes byte by
 *     byte: - $ # digits, and every byte from 'A' up;
 *   - * is the wildcard, packets without a scope: allowf, denyf and home
 *     take it; remove would answer a misleading "not empty", and put and
 *     default would make it a scope or open its flood, so they refuse it;
 *   - put, remove, allowf, denyf, home and region def live in RAM until
 *     region save; default saves the whole map itself. The tools say so
 *     after a change that answered, per node, until a save or a default
 *     answers;
 *   - region load would make the node take every later command as a scope
 *     line, so commandProblem (session.js) refuses it.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVScopes; module.exports under Node.
 */
(function () {
  'use strict';

  var NAME_MAX_BYTES = 30;
  var RULE = '1 to 30 bytes of letters, digits, - $ or #';
  var NAME_TEXT = 'Scope: ' + RULE + ', without spaces.';
  var NAME_WILD_TEXT = 'Scope: ' + RULE + ', without spaces, or * for packets without a scope.';
  var PARENT_TEXT = 'Parent: empty or * for the top level, or a scope name of ' + RULE + '.';
  var UNSAVED_TEXT = 'This node has scope changes that are not saved yet. Fill in Save scopes and press Send, or the node loses them at its next reboot.';

  function item(o) { return Object.freeze(o); }
  var READS = Object.freeze([
    item({ label: 'Show scopes', command: 'region' }),
    item({ label: 'Home scope', command: 'region home' }),
    item({ label: 'Default scope', command: 'region default' }),
  ]);
  var ACTIONS = Object.freeze([
    item({ key: 'put', label: 'Add', wildcard: false }),
    item({ key: 'remove', label: 'Remove', wildcard: false }),
    item({ key: 'allowf', label: 'Allow flood', wildcard: true }),
    item({ key: 'denyf', label: 'Block flood', wildcard: true }),
    item({ key: 'home', label: 'Set as home', wildcard: true }),
    item({ key: 'default', label: 'Set as default', wildcard: false }),
  ]);
  var CLEAR_DEFAULT = 'region default <null>';
  var SAVE = 'region save';

  // is_name_char: '-', '$', '#', '0'-'9', or any byte from 'A' up (UTF-8
  // too); DEL is a control character, which no command carries.
  function nameByte(b) {
    return b === 0x2d || b === 0x24 || b === 0x23 || (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b !== 0x7f);
  }

  function nameOk(name, wildcard) {
    if (typeof name !== 'string') return false;
    if (name === '*') return !!wildcard;
    var bytes = new TextEncoder().encode(name);
    if (bytes.length < 1 || bytes.length > NAME_MAX_BYTES) return false;
    for (var i = 0; i < bytes.length; i++) if (!nameByte(bytes[i])) return false;
    return true;
  }

  function trimmed(v) { return typeof v === 'string' ? v.trim() : ''; }

  // commandFor(action, name, parent) → { command } or { problem }.
  function commandFor(a, name, parent) {
    var n = trimmed(name);
    if (!nameOk(n, a.wildcard)) return { problem: a.wildcard ? NAME_WILD_TEXT : NAME_TEXT };
    if (a.key !== 'put') return { command: 'region ' + a.key + ' ' + n };
    var p = trimmed(parent);
    if (p === '') return { command: 'region put ' + n };
    if (!nameOk(p, true)) return { problem: PARENT_TEXT };
    return { command: 'region put ' + n + ' ' + p };
  }

  // changes(command, reply) → 'unsaved' after a change the node took,
  // 'saved' after a save or a default it took, else ''. CommonCLI hands
  // handleRegionCmd any command that starts with the six letters region,
  // which reads region def <tree> whole and splits the rest at every single
  // space (parseTextParts: two spaces make an empty word). The reply tells a
  // change from a read or a refusal: a read of home or default never says
  // "is now", and a command without its name gets "Err - ??". region def may
  // put some scopes before it fails, so any reply to it counts.
  function changes(command, reply) {
    var c = String(command).trim();
    var w = c.split(' ');
    var t = String(reply);
    if (c.indexOf('region def ') === 0) return 'unsaved';
    if (w[0].slice(0, 6) !== 'region') return '';
    if (['put', 'remove', 'allowf', 'denyf'].indexOf(w[1]) >= 0 && /^\s*OK\b/.test(t)) return 'unsaved';
    if (w[1] === 'home' && /^\s*home is now /.test(t)) return 'unsaved';
    if (w[1] === 'save' && /^\s*OK\s*$/.test(t)) return 'saved';
    if (w[1] === 'default' && /^\s*default scope is now /.test(t)) return 'saved';
    return '';
  }

  // mount wires the tools for box (cli.js mount's run, fill, problem, track,
  // onReply and onShow).
  function mount(win, box) {
    var doc = win.document;
    function $(id) { return doc.getElementById(id); }
    function button(kind, label, onClick) {
      var b = doc.createElement('button');
      b.setAttribute('type', 'button');
      b.className = 'console-button console-cli-preset';
      b.setAttribute('data-testid', 'console-scopes-button');
      b.setAttribute('data-kind', kind);
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    }
    function fillOrSay(out) { if (out.command) box.fill(out.command); else box.problem(out.problem); }

    var reads = READS.map(function (r) { return button('read', r.label, function () { box.run(r.command); }); });
    var actions = ACTIONS.map(function (a) {
      return button('action', a.label, function () {
        fillOrSay(commandFor(a, $('console-scopes-name').value, $('console-scopes-parent').value));
      });
    });
    var more = [
      button('action', 'Clear default', function () { box.fill(CLEAR_DEFAULT); }),
      button('action', 'Save scopes', function () { box.fill(SAVE); }),
    ];
    var r = $('console-scopes-reads'), a = $('console-scopes-actions'), m = $('console-scopes-more');
    r.replaceChildren.apply(r, reads);
    a.replaceChildren.apply(a, actions);
    m.replaceChildren.apply(m, more);
    box.track(reads.concat(actions, more));

    // The note about saving, per node this page talked to.
    var unsaved = Object.create(null);
    var current = '';
    function render() {
      var note = $('console-scopes-unsaved');
      note.textContent = UNSAVED_TEXT;
      note.hidden = !(current && unsaved[current]);
    }
    box.onShow(function (node) { current = node; render(); });
    box.onReply(function (command, reply, node) {
      var c = changes(command, reply);
      if (c === 'unsaved') unsaved[node] = true;
      else if (c === 'saved') delete unsaved[node];
      render();
    });
    render();
  }

  var api = { READS: READS, ACTIONS: ACTIONS, CLEAR_DEFAULT: CLEAR_DEFAULT, SAVE: SAVE, nameOk: nameOk, commandFor: commandFor,
    changes: changes, mount: mount };
  if (typeof window !== 'undefined') {
    window.MVScopes = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
