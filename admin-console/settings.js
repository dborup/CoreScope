/* settings.js — the admin console's settings rows.
 *
 * Under the command box (cli.js): one small form per setting, in groups,
 * each showing its command name. Read sends the setting's get through the
 * box, as a read button does; its reply puts the node's value in the row's
 * field and under its name, with when it was read, until another node is
 * shown. What was typed in the field since its last Read stays; the line
 * still says the node's value. A set the node took (OK) says so there
 * instead, until a Read. Fill in (the form's submit, so Enter too) builds the set command
 * within the firmware's own bounds and only fills it in, so Send stays the
 * one step that changes the node. A value out of bounds is said on the box's
 * error line. The help texts are in one closed group after the rows.
 *
 * Firmware v1.19.0, CommonCLI.cpp handleSetCmd and handleGetCmd and
 * CommonRadioPrefs.cpp handleCommand; none of these is serial-only, and each
 * is saved at once. A get answers "> " and the value as a set takes it
 * (advert.interval in minutes; the delays from StrHelper::ftoa, up to seven
 * decimals):
 *   - advert.interval: minutes, 0 (off) or MIN_LOCAL_ADVERT_INTERVAL (60)
 *     to 240, kept as minutes / 2;
 *   - flood.advert.interval: hours, 0 (off) or 3 to 168;
 *   - path.hash.mode: 0, 1 or 2 (3 is reserved), a uint8_t from atoi, so
 *     256 would wrap to 0: a choice here;
 *   - repeat: off, else on; with off the node still answers the CLI;
 *   - flood.max and flood.max.unscoped: a uint8_t from atoi, refused above
 *     64, so a value above 255 would wrap round: refused here first;
 *   - flood.max.unscoped starts at 64 on a repeater and a room server
 *     (MyMesh's constructor) and stays 64 when the saved settings lack it
 *     (a prefs.json without f_max_uns, or a /com_prefs from older firmware
 *     that ends before byte 291), so a get answers 64 until it is set; the
 *     node drops an unscoped flood at the lower of it and flood.max
 *     (RoutingPolicy.h, firmware v1.19.0);
 *   - loop.detect: off, minimal, moderate or strict;
 *   - txdelay and direct.txdelay 0 to 2, rxdelay 0 to 20: floats from atof,
 *     which stops at a comma ("1,2" would be 1), so only a point is taken;
 *   - name: isValidName refuses [ ] \ : , ? and *; node_name is 32 bytes
 *     with its terminator;
 *   - owner.info: owner_info is 120 bytes with its terminator; | becomes a
 *     new line on the node.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVSettings; module.exports under Node.
 */
(function () {
  'use strict';

  var NAME_MAX_BYTES = 31;
  var NAME_BAD = /[[\]\\:,?*\u0000-\u001f\u007f]/;
  var CONTROL = /[\u0000-\u001f\u007f]/;

  var GROUPS = Object.freeze(['Adverts', 'Forwarding', 'Timing', 'Node']);
  function setting(o) { return Object.freeze(o); }
  var SETTINGS = Object.freeze([
    setting({ group: 'Adverts', key: 'advert.interval', label: 'Zero-hop advert interval', kind: 'number', unit: 'minutes', min: 60, max: 240, off: true,
      hint: 'Minutes, 60 to 240, or 0 for off. The node keeps it in steps of 2 minutes.' }),
    setting({ group: 'Adverts', key: 'flood.advert.interval', label: 'Flood advert interval', kind: 'number', unit: 'hours', min: 3, max: 168, off: true,
      hint: 'Hours, 3 to 168, or 0 for off.' }),
    setting({ group: 'Adverts', key: 'path.hash.mode', label: 'Path hash size', kind: 'choice', choices: Object.freeze(['0', '1', '2']),
      names: Object.freeze({ 0: '0: 1 byte', 1: '1: 2 bytes', 2: '2: 3 bytes' }),
      hint: 'Only how this node\'s own adverts carry its ID. Firmware 1.13 and older drops packets with 2- or 3-byte path hashes.' }),
    setting({ group: 'Forwarding', key: 'repeat', label: 'Repeat (forward packets)', kind: 'choice', choices: Object.freeze(['on', 'off']),
      hint: 'Off: the node stops forwarding packets for others, but still answers you.' }),
    setting({ group: 'Forwarding', key: 'flood.max', label: 'Max flood hops', kind: 'number', unit: 'hops', min: 0, max: 64, off: false,
      hint: 'Hops, 0 to 64.' }),
    setting({ group: 'Forwarding', key: 'flood.max.unscoped', label: 'Max flood hops without a scope', kind: 'number', unit: 'hops', min: 0, max: 64,
      off: false, hint: 'Hops, 0 to 64, for packets without a scope. A new node starts at 64, so it counts only when it is lower than Max flood hops.' }),
    setting({ group: 'Forwarding', key: 'loop.detect', label: 'Loop detection', kind: 'choice',
      choices: Object.freeze(['off', 'minimal', 'moderate', 'strict']),
      hint: 'Drops flood packets that already carry this node\'s ID: minimal at 4 times, moderate at 2, strict at 1 (with 1-byte hashes).' }),
    setting({ group: 'Timing', key: 'txdelay', label: 'Flood retransmit delay', kind: 'decimal', min: 0, max: 2,
      hint: 'A factor from 0 to 2 (default 0.5) for the random wait before forwarding a flood packet. Higher: fewer collisions, more delay. 0: no wait.' }),
    setting({ group: 'Timing', key: 'direct.txdelay', label: 'Direct retransmit delay', kind: 'decimal', min: 0, max: 2,
      hint: 'A factor from 0 to 2 (default 0.3) for the same wait before forwarding a direct packet.' }),
    setting({ group: 'Timing', key: 'rxdelay', label: 'Receive delay (experimental)', kind: 'decimal', min: 0, max: 20,
      hint: 'A base from 0 to 20 (default 0). Flood packets heard weakly wait before they are handled, so strong paths forward first.' }),
    setting({ group: 'Node', key: 'name', label: 'Name', kind: 'name',
      hint: 'Up to 31 bytes, without [ ] \\ : , ? or *. Other nodes see the new name with its next advert.' }),
    setting({ group: 'Node', key: 'owner.info', label: 'Owner info', kind: 'text', maxBytes: 119,
      hint: 'Up to 119 bytes. | starts a new line.' }),
  ]);

  // "a or b", "a, b or c": every choice list has two or more.
  function either(list) { return list.slice(0, -1).join(', ') + ' or ' + list[list.length - 1]; }

  function problemFor(s) {
    if (s.kind === 'number') return s.label + ': a whole number of ' + s.unit + ' from ' + s.min + ' to ' + s.max + (s.off ? ', or 0 for off.' : '.');
    if (s.kind === 'decimal') return s.label + ': a number from ' + s.min + ' to ' + s.max + '; use a point for decimals, as in 0.5.';
    if (s.kind === 'choice') return s.label + ': choose ' + either(s.choices) + '.';
    if (s.kind === 'text') return s.label + ': 1 to ' + s.maxBytes + ' bytes on one line.';
    return s.label + ': 1 to ' + NAME_MAX_BYTES + ' bytes, without [ ] \\ : , ? or *.';
  }

  function bytes(t) { return new TextEncoder().encode(t).length; }

  // valueFor is the value as the set command carries it, or null.
  function valueFor(s, raw) {
    var t = typeof raw === 'string' ? raw : '';
    if (s.kind === 'choice') return s.choices.indexOf(t) >= 0 ? t : null;
    t = t.trim();
    if (s.kind === 'number') {
      if (!/^[0-9]{1,3}$/.test(t)) return null;
      var n = parseInt(t, 10);
      return (s.off && n === 0) || (n >= s.min && n <= s.max) ? String(n) : null;
    }
    if (s.kind === 'decimal') {
      if (!/^[0-9]{1,2}(\.[0-9]{1,3})?$/.test(t)) return null;
      var f = parseFloat(t);
      return f >= s.min && f <= s.max ? String(f) : null;
    }
    if (s.kind === 'text') return t !== '' && !CONTROL.test(t) && bytes(t) <= s.maxBytes ? t : null;
    return t !== '' && !NAME_BAD.test(t) && bytes(t) <= NAME_MAX_BYTES ? t : null;
  }

  // commandFor(setting, raw) → { command } for the set command, or
  // { problem } saying what the value must be.
  function commandFor(s, raw) {
    var v = valueFor(s, raw);
    return v === null ? { problem: problemFor(s) } : { command: 'set ' + s.key + ' ' + v };
  }

  // readValue(setting, reply) → the value a get reply gives, as the
  // setting's field takes it, or null when the reply is not one: an error,
  // or a value the field cannot hold. Only the line end is dropped from a
  // text; a decimal is rounded to the three places a set takes.
  function readValue(s, reply) {
    if (typeof reply !== 'string' || reply.slice(0, 2) !== '> ') return null;
    var v = reply.slice(2).replace(/[\r\n]+$/, '');
    if (s.kind === 'name' || s.kind === 'text') return v;
    v = v.trim();
    if (s.kind === 'choice') return s.choices.indexOf(v) >= 0 ? v : null;
    if (s.kind === 'number') return /^[0-9]{1,3}$/.test(v) ? String(parseInt(v, 10)) : null;
    return /^[0-9]{1,2}(\.[0-9]+)?$/.test(v) ? String(Math.round(parseFloat(v) * 1000) / 1000) : null;
  }

  // valueText: a value the row holds, in the setting's unit or by name.
  function valueText(s, v) {
    if (s.kind === 'number') return s.off && v === '0' ? '0 (off)' : v + ' ' + (v === '1' ? s.unit.slice(0, -1) : s.unit);
    if (s.names) return s.names[v];
    return v === '' ? '(empty)' : v;
  }

  // nowText(setting, value, clock) → the line under the row's name: the
  // node's value in the setting's unit, and when it was read ('' for no
  // time).
  function nowText(s, v, clock) {
    return 'On the node: ' + valueText(s, v) + (clock ? ' · read ' + clock : '');
  }

  // setText(setting, value sent, clock) → the line after a set the node
  // took: the value sent and when, or "Changed" for a value the rows would
  // not send (one typed on Terminal). The node may keep another value
  // (advert.interval in steps of 2 minutes), so Read checks it.
  function setText(s, raw, clock) {
    var v = valueFor(s, raw);
    return (v === null ? 'Changed' : 'Set to ' + valueText(s, v)) + (clock ? ' at ' + clock : '') + ' · Read to check';
  }

  // mount draws the rows into console-cli-settings-rows for box (cli.js
  // mount's run, fill, problem, track, onShow and onReply). data, when
  // given, is the console's view kit (D) and clock (now) for the read time.
  function mount(win, box, data) {
    var doc = win.document;
    var clock = data && data.D && typeof data.now === 'function' ? function () { return data.D.clockText(data.now()); } : function () { return ''; };
    function el(tag, testid, text) {
      var e = doc.createElement(tag);
      if (testid) e.setAttribute('data-testid', testid);
      if (text != null) e.textContent = text;
      return e;
    }
    function button(type, testid, text) {
      var b = el('button', testid, text);
      b.setAttribute('type', type);
      b.className = 'console-button';
      return b;
    }
    function field(s, id) {
      var f;
      if (s.kind === 'choice') {
        f = el('select', 'console-setting-value');
        f.replaceChildren.apply(f, [''].concat(s.choices).map(function (c) {
          var o = doc.createElement('option');
          o.value = c;
          o.textContent = c === '' ? 'Choose…' : s.names ? s.names[c] : c;
          return o;
        }));
      } else {
        f = el('input', 'console-setting-value');
        f.setAttribute('type', 'text');
        f.setAttribute('autocomplete', 'off');
        f.setAttribute('spellcheck', 'false');
        // Whole numbers get the number pad. A decimal does not: a phone's
        // decimal pad shows the locale's comma, which atof cannot read.
        if (s.kind === 'number') f.setAttribute('inputmode', 'numeric');
      }
      f.setAttribute('id', id);
      return f;
    }
    var buttons = [];
    var shown = new Map(); // key → { s, value, now }
    function setNow(r, text) {
      r.now.textContent = text;
      r.now.hidden = !text;
    }
    function row(s) {
      var id = 'console-setting-' + s.key.replace(/\./g, '-');
      var form = el('form', 'console-setting');
      form.className = 'console-setting';
      form.setAttribute('data-key', s.key);
      var label = el('label', 'console-setting-label', s.label);
      label.setAttribute('for', id);
      var key = el('code', 'console-setting-key', s.key);
      key.className = 'console-setting-key';
      var now = el('p', 'console-setting-now');
      now.className = 'console-setting-now';
      now.setAttribute('id', id + '-now');
      now.hidden = true;
      var value = field(s, id);
      value.setAttribute('aria-describedby', id + '-now');
      var read = button('button', 'console-setting-read', 'Read');
      var fill = button('submit', 'console-setting-fill', 'Fill in');
      var controls = el('span');
      controls.className = 'console-setting-controls';
      controls.replaceChildren(value, read, fill);
      form.replaceChildren(label, key, now, controls);
      // typed: the field was changed by hand since its last Read, so a
      // reply leaves it and only says the node's value under the name.
      var r = { s: s, value: value, now: now, typed: false };
      shown.set(s.key, r);
      function changed() { r.typed = true; }
      value.addEventListener('input', changed);
      value.addEventListener('change', changed);
      read.addEventListener('click', function () {
        r.typed = false;
        box.run('get ' + s.key);
      });
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var out = commandFor(s, value.value);
        if (out.command) box.fill(out.command); else box.problem(out.problem);
      });
      buttons.push(read, fill);
      return form;
    }
    // help: every setting's help text, in one closed group.
    function help() {
      var group = el('details', 'console-settings-help');
      group.className = 'console-more console-settings-help';
      var terms = el('dl');
      var items = [];
      SETTINGS.forEach(function (s) { items.push(el('dt', null, s.label + ' (' + s.key + ')'), el('dd', null, s.hint)); });
      terms.replaceChildren.apply(terms, items);
      group.replaceChildren(el('summary', null, 'What each setting does and its limits'), terms);
      return group;
    }
    var parts = [];
    GROUPS.forEach(function (g) {
      var heading = el('h4', 'console-settings-group', g);
      heading.className = 'console-settings-group';
      parts.push(heading);
      SETTINGS.forEach(function (s) { if (s.group === g) parts.push(row(s)); });
    });
    parts.push(help());
    var list = doc.getElementById('console-cli-settings-rows');
    list.replaceChildren.apply(list, parts);
    box.track(buttons);

    // The node's values belong to the node shown: another node, or none,
    // clears every row, what was typed too.
    var current = '';
    box.onShow(function (node) {
      if (node === current) return;
      current = node;
      shown.forEach(function (r) {
        r.value.value = '';
        r.typed = false;
        setNow(r, '');
      });
    });
    // A get's reply is the node's value; an OK to a set says it was taken.
    function got(r, reply) {
      var v = r ? readValue(r.s, reply) : null;
      if (v === null) return;
      if (!r.typed) r.value.value = v;
      setNow(r, nowText(r.s, v, clock()));
    }
    function taken(command) {
      shown.forEach(function (r, key) {
        var head = 'set ' + key + ' ';
        if (command.slice(0, head.length) === head) setNow(r, setText(r.s, command.slice(head.length), clock()));
      });
    }
    box.onReply(function (command, reply, node) {
      if (node !== current) return;
      if (command.slice(0, 4) === 'get ') got(shown.get(command.slice(4)), reply);
      else if (/^OK\b/.test(reply)) taken(command);
    });
  }

  var api = { GROUPS: GROUPS, SETTINGS: SETTINGS, commandFor: commandFor, readValue: readValue, nowText: nowText, setText: setText, mount: mount };
  if (typeof window !== 'undefined') {
    window.MVSettings = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
