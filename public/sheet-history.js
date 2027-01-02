/* === #2117: a view opened from a list has its own history entry ===========
 *
 * The packet sheet on a phone and a channel opened from the channel list
 * used to replace the list's entry (history.replaceState), so the browser's
 * Back left the page instead of returning to the list. One helper per page:
 *
 *   var sh = SheetHistory.create('packetsSheet');
 *   sh.open(url, state)  From the list: the list entry is marked and `url`
 *                        becomes a new entry (pushState) with `state`.
 *   sh.owns()            The current entry is a view entry that open()
 *                        made (also after a reload: it lives in
 *                        history.state).
 *   sh.close()           Closed from inside (a close button, a swipe,
 *                        Escape, a back arrow): on such an entry it goes
 *                        Back once and returns true, and the page's
 *                        update() closes the view when the list entry is
 *                        reached. false: the caller writes the list's
 *                        address itself, as before.
 *   sh.reached()         app.js asks the page's update() before it would
 *                        mount it again: 'back' when the entry reached is
 *                        the list entry of the view this page opened,
 *                        'forward' when it is that view's entry again, null
 *                        for anything else (the page is mounted as before).
 *   sh.reset()           The page was destroyed: its pair is not followed
 *                        in place any more.
 *
 * Writers that replace the current entry keep history.state (as the
 * filters, RegionFilter and DagiFilter do), so the marks survive them.
 * A link, a reload and a cold open never push: the first Back from a link
 * leaves the page as before.
 */
(function (root) {
  'use strict';

  function copy(st) {
    var o = {};
    if (st && typeof st === 'object') for (var k in st) if (Object.prototype.hasOwnProperty.call(st, k)) o[k] = st[k];
    return o;
  }

  var seq = 0;

  function create(key, win) {
    win = win || root;
    var listKey = key + 'List';
    var id = null;        // the pair (list entry, view entry) this page opened
    var at = null;        // 'view' or 'list': the one of the two shown
    var leaving = false;  // close() went Back; the browser is not there yet

    function state() {
      var st = win.history.state;
      return st && typeof st === 'object' ? st : null;
    }

    // The traversal close() asked for has happened (or another one): a
    // later close() may go Back again.
    win.addEventListener('popstate', function () { leaving = false; });

    function owns() {
      var st = state();
      return !!(st && st[key]);
    }

    return {
      open: function (url, viewState) {
        var next = key + '.' + Date.now().toString(36) + '.' + (++seq);
        var list = copy(state());
        delete list[key];
        list[listKey] = next;
        win.history.replaceState(list, '');
        var view = copy(viewState);
        delete view[listKey];
        view[key] = next;
        win.history.pushState(view, '', url);
        id = next;
        at = 'view';
        leaving = false;
      },
      owns: owns,
      close: function () {
        if (leaving) return true;
        if (!owns()) return false;
        leaving = true;
        win.history.back();
        return true;
      },
      reached: function () {
        var st = state();
        var r = null;
        if (id && st) {
          if (at === 'view' && st[listKey] === id) r = 'back';
          else if (at === 'list' && st[key] === id) r = 'forward';
        }
        if (r) at = r === 'back' ? 'list' : 'view';
        return r;
      },
      reset: function () {
        id = null;
        at = null;
        leaving = false;
      },
    };
  }

  root.SheetHistory = { create: create };
})(typeof window !== 'undefined' ? window : this);
