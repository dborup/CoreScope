/* === CoreScope — table-focus.js ===
 * Keep the keyboard focus in a table through a redraw that replaces its rows
 * (#1581, #1596 Packets) or the whole table (#1632 Observers), and tell a
 * clickable row's own key from a key on a control inside it (#1644).
 *
 *   TableFocus.focusables(root)        -> the controls Tab visits in root,
 *                                         in tab order (also SlideOver's).
 *   TableFocus.capture(root, keyOf, rowSelector, from)
 *                                      -> a snapshot of the focus, or null
 *                                         when the focus is not in a row of
 *                                         root (keyOf(tr) == null is not one).
 *                                         from: the control to snapshot in
 *                                         place of the focused element, such
 *                                         as the pill of an open popover.
 *   TableFocus.target(tr, f, rows)     -> what to focus in tr, the row now
 *                                         drawn for f.key, or null. rows:
 *                                         the rows now in f's section; when
 *                                         tr is gone, the row now in f's
 *                                         place stands in (#1662).
 *   TableFocus.focus(el)               -> focus el without scrolling.
 *   TableFocus.rowKey(e, row)          -> true when the key event e is the
 *                                         clickable row's own: pressed on
 *                                         row, not on a control inside it
 *                                         (#1644).
 *
 * A snapshot holds no element: the row by its key and its place in its
 * section (thead or tbody), the cell by its index in the row, the control by
 * its place among the cell's controls. Finding the new row is the caller's:
 * one lookup by key.
 */
(function () {
  'use strict';
  if (window.TableFocus) return;

  // What is hidden, or held by a closed <details>, is in the DOM but cannot
  // take focus.
  function focusables(root) {
    return Array.prototype.filter.call(root.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    ), function (el) {
      var shut = el.closest('details:not([open])');
      return el.getClientRects().length > 0 && (!shut || el.parentElement === shut && el.matches('summary'));
    });
  }

  function capture(root, keyOf, rowSelector, from) {
    var el = from || document.activeElement;
    if (!el || el === root || !root.contains(el)) return null;
    var tr = el.closest(rowSelector || 'tr');
    if (!tr || !root.contains(tr)) return null;
    var key = keyOf(tr);
    if (key == null) return null;
    var cell = el === tr ? null : el.closest('td, th');
    return {
      key: key,
      section: tr.parentNode ? String(tr.parentNode.tagName).toLowerCase() : '',
      row: tr.sectionRowIndex,
      cell: cell ? Array.prototype.indexOf.call(tr.cells, cell) : -1,
      // -1 with a cell: the cell itself had the focus (a sortable header).
      control: cell && cell !== el ? focusables(cell).indexOf(el) : -1,
    };
  }

  function canFocus(el) {
    return !!el && el.tabIndex >= 0 && el.getClientRects().length > 0;
  }

  // The same control while it is still shown, else the cell when it takes
  // focus, else the row when it does. With no row (its key is gone) and the
  // section's rows: the row now in its place, or the last; one that takes no
  // focus (a spacer) gives the nearest before it that does.
  function target(tr, f, rows) {
    if (!f) return null;
    if (!tr) {
      for (var i = rows ? Math.min(f.row, rows.length - 1) : -1; i >= 0; i--) {
        var el = target(rows[i], f);
        if (el) return el;
      }
      return null;
    }
    var cell = f.cell >= 0 ? tr.cells[f.cell] : null;
    var control = cell && f.control >= 0 ? focusables(cell)[f.control] : null;
    if (control) return control;
    if (canFocus(cell)) return cell;
    return canFocus(tr) ? tr : null;
  }

  function focus(el) {
    if (el) el.focus({ preventScroll: true });
  }

  // #1644: a key pressed on a control inside a clickable row belongs to that
  // control (Space ticks a compare box, Enter follows a link); only a key on
  // the row itself, or on what in it takes no focus, opens the row. A key
  // event's target is the element that has the focus, so anything on the way
  // up to the row that takes focus is a control.
  function rowKey(e, row) {
    var el = e && e.target;
    if (!row || !el || !row.contains(el)) return false;
    for (; el && el !== row; el = el.parentElement) {
      if (el.tabIndex >= 0 || el.hasAttribute('tabindex')) return false;
    }
    return true;
  }

  window.TableFocus = { focusables: focusables, capture: capture, target: target, focus: focus, rowKey: rowKey };
})();
