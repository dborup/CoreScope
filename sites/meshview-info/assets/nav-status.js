// LIVE/OFFLINE dot in the top menu of the info pages (velkommen sets it from its own data).
// One /api/health call at load, then once a minute while the tab is visible.
(function () {
  'use strict';
  var dot = document.getElementById('api-dot');
  var txt = document.getElementById('api-status-text');
  if (!dot || !txt) return;
  function set(ok) {
    dot.classList.toggle('offline', !ok);
    txt.textContent = ok ? 'LIVE' : 'OFFLINE';
    txt.style.color = ok ? 'var(--accent)' : 'var(--danger)';
  }
  function check() {
    if (document.hidden) return;
    fetch('/api/health', { cache: 'no-store' })
      .then(function (r) { set(r.ok); })
      .catch(function () { set(false); });
  }
  check();
  setInterval(check, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
})();
