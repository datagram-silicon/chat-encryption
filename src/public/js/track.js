// Counts clicks on buttons marked data-track="name" (and window.dgTrack(name)
// from other scripts). One small beacon to our own server; no cookies, no
// third parties. Unknown names are ignored server-side.
(function () {
  'use strict';
  function send(name) {
    try {
      var body = JSON.stringify({ e: name, p: location.pathname });
      var blob = new Blob([body], { type: 'application/json' });
      if (!(navigator.sendBeacon && navigator.sendBeacon('/m/e', blob))) {
        fetch('/m/e', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true, credentials: 'same-origin' });
      }
    } catch (e) { /* stats only */ }
  }
  window.dgTrack = send;
  document.addEventListener('click', function (ev) {
    var t = ev.target.closest && ev.target.closest('[data-track]');
    if (t) send(t.getAttribute('data-track'));
  }, true);
})();

// Real-visitor count: tell the server once that a person is using this page
// (scrolled, moved the mouse, tapped, typed, or kept it open 8 seconds).
// Bots that never run JavaScript never send it. No cookies; the server
// counts each visitor once a day.
(function () {
  'use strict';
  var sent = false, timer;
  var events = ['scroll', 'pointermove', 'pointerdown', 'keydown', 'touchstart'];
  function human() {
    if (sent) return;
    sent = true;
    clearTimeout(timer);
    events.forEach(function (t) { window.removeEventListener(t, human, true); });
    try {
      var body = JSON.stringify({ p: location.pathname });
      var blob = new Blob([body], { type: 'application/json' });
      if (!(navigator.sendBeacon && navigator.sendBeacon('/m/h', blob))) {
        fetch('/m/h', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true, credentials: 'same-origin' });
      }
    } catch (e) { /* stats only */ }
  }
  events.forEach(function (t) { window.addEventListener(t, human, { capture: true, passive: true }); });
  function arm() { if (document.visibilityState === 'visible') timer = setTimeout(human, 8000); }
  arm();
  document.addEventListener('visibilitychange', function () { clearTimeout(timer); if (!sent) arm(); });
})();
