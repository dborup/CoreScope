/* #2129: Tools > New Nodes and Node Changes ask the server for the newest N
 * rows. When the answer is that full the list may go further back than what
 * is shown, so the status line has to say "the newest N, since <date>". */
(function () {
  'use strict';
  // The date (YYYY-MM-DD) of the oldest row when rows fill the limit, else
  // null (the list is complete). field names the ISO timestamp on each row.
  function listCapSince(rows, limit, field) {
    if (!Array.isArray(rows) || rows.length === 0 || rows.length < limit) return null;
    var oldest = null;
    for (var i = 0; i < rows.length; i++) {
      var v = rows[i] && rows[i][field];
      if (typeof v === 'string' && v && (oldest === null || v < oldest)) oldest = v;
    }
    return oldest === null ? null : oldest.slice(0, 10);
  }
  window.listCapSince = listCapSince;
})();
