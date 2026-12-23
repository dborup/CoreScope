/* tabs.js — the admin console's tabs.
 *
 * Five tabs under the chosen node, one panel shown at a time: Overview
 * (MeshView's data), Terminal, Settings, Scopes and Access.
 *   - Landing: Access when a node is shown. The first time this browser's key
 *     for it reads a status, Terminal if it is enrolled, unless the user
 *     picked a tab first. Nothing is kept across loads, and the tab is
 *     not in the URL: the console clears the address (§10).
 *   - The command line (the box's field and Send, cli.js, in #console-dock)
 *     stands fixed at the bottom on Terminal, Settings and Scopes while the
 *     box is shown, never on Overview and Access.
 *   - Until the box is shown, the three command tabs say in one line that
 *     commands come after Check access, with a button to Access.
 *   - A WAI-ARIA tablist: a tap, or the arrow keys, Home and End.
 *
 * Only attributes and `hidden` are set: no HTML sink. IIFE attaching
 * window.MVTabs; module.exports under Node.
 */
(function () {
  'use strict';

  var TABS = ['overview', 'terminal', 'settings', 'scopes', 'access'];
  var COMMAND_TABS = ['terminal', 'settings', 'scopes'];
  // Each tab's words, for its name with a count.
  var LABEL = { overview: 'Overview', terminal: 'Terminal', settings: 'Settings', scopes: 'Scopes', access: 'Access' };

  function isCommandTab(name) { return COMMAND_TABS.indexOf(name) >= 0; }

  // landing: the tab for a key's first status on the node shown.
  function landing(status) { return status === 'enrolled' ? 'terminal' : 'access'; }

  // keyMove: the tab a key moves to from current, or '' for any other key.
  function keyMove(current, key) {
    var i = TABS.indexOf(current);
    if (i < 0) return '';
    if (key === 'ArrowRight') return TABS[(i + 1) % TABS.length];
    if (key === 'ArrowLeft') return TABS[(i + TABS.length - 1) % TABS.length];
    if (key === 'Home') return TABS[0];
    if (key === 'End') return TABS[TABS.length - 1];
    return '';
  }

  // mount wires the tabs. deps: {onSelect(name)}: told the tab shown each
  // time it changes, '' with no node. Returns {node(pk), land(pk, status),
  // box({shown, usable}), count(name, n), select(name), current()}.
  function mount(win, deps) {
    var doc = win.document;
    var st = { pk: '', current: 'access', picked: false, landed: false, box: { shown: false, usable: false } };
    function $(id) { return doc.getElementById(id); }
    function hide(id, on) { var e = $(id); if (e) e.hidden = on; }
    function told() { if (typeof deps.onSelect === 'function') deps.onSelect(st.pk ? st.current : ''); }

    function render() {
      var on = st.pk !== '';
      hide('console-tabs', !on);
      TABS.forEach(function (name) {
        var tab = $('console-tab-' + name);
        var sel = name === st.current;
        if (tab) {
          tab.setAttribute('aria-selected', sel ? 'true' : 'false');
          tab.setAttribute('tabindex', sel ? '0' : '-1');
        }
        hide('console-panel-' + name, !on || !sel);
      });
      COMMAND_TABS.forEach(function (name) {
        hide('console-wait-' + name, st.box.shown);
        hide('console-cli-' + name, !st.box.usable);
      });
      hide('console-dock', !(on && st.box.shown && isCommandTab(st.current)));
      var root = $('console-admin');
      if (root) root.setAttribute('data-tab', on ? st.current : '');
    }

    function select(name, byUser) {
      if (TABS.indexOf(name) < 0) return;
      if (byUser) st.picked = true;
      if (name === st.current) return;
      st.current = name;
      render();
      told();
    }

    // setCount: n entries to look at on tab name, shown on the tab and said
    // in its name; anything but a positive number clears it.
    function setCount(name, n) {
      if (TABS.indexOf(name) < 0) return;
      var k = typeof n === 'number' && isFinite(n) && n >= 1 ? Math.floor(n) : 0;
      var badge = $('console-tab-' + name + '-count');
      if (badge) {
        badge.textContent = k ? String(k) : '';
        badge.hidden = !k;
      }
      var tab = $('console-tab-' + name);
      if (!tab) return;
      if (k) tab.setAttribute('aria-label', LABEL[name] + ', ' + k + ' to check');
      else tab.removeAttribute('aria-label');
    }

    function focusTab(name) {
      var tab = $('console-tab-' + name);
      if (tab && typeof tab.focus === 'function') tab.focus();
    }

    TABS.forEach(function (name) {
      var tab = $('console-tab-' + name);
      if (!tab) return;
      tab.addEventListener('click', function () { select(name, true); });
      tab.addEventListener('keydown', function (ev) {
        var to = keyMove(name, ev.key);
        if (!to) return;
        ev.preventDefault();
        select(to, true);
        focusTab(to);
      });
    });
    COMMAND_TABS.forEach(function (name) {
      var go = $('console-wait-' + name + '-go');
      if (go) go.addEventListener('click', function () { select('access', true); focusTab('access'); });
    });
    render();

    return {
      // node: the chosen node's key, '' with none. Another node starts on
      // Access, unpicked and not landed yet.
      node: function (pk) {
        pk = typeof pk === 'string' ? pk : '';
        if (pk === st.pk) return;
        st.pk = pk;
        st.picked = false;
        st.landed = false;
        st.current = 'access';
        TABS.forEach(function (name) { setCount(name, 0); });
        render();
        told();
      },
      // land: the key's status on node pk; the first one decides, unless the
      // user picked a tab.
      land: function (pk, status) {
        if (pk !== st.pk || st.picked || st.landed) return;
        st.landed = true;
        select(landing(status), false);
      },
      // box: whether the command box is shown, and usable (an observer that
      // passes CLI replies on). Anything else reads as hidden.
      box: function (state) {
        var shown = !!state && state.shown === true;
        st.box = { shown: shown, usable: shown && state.usable === true };
        render();
      },
      // count: how many entries on a tab need a look (the access
      // list's marked entries).
      count: setCount,
      select: function (name) { select(name, true); },
      current: function () { return st.current; },
    };
  }

  var api = { TABS: TABS, isCommandTab: isCommandTab, landing: landing, keyMove: keyMove, mount: mount };
  if (typeof window !== 'undefined') {
    window.MVTabs = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
