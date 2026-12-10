// AI Chat as an installable app (2026-12-08). Registers the offline-only
// service worker (/chat/sw.js) and drives the "Install the app" button:
//   Chrome / Edge / Android: the browser's own install prompt.
//   iPhone / iPad Safari:    there is no prompt, so we show how (Share → Add to Home Screen).
// Hidden when already running as the installed app.
(function () {
  'use strict';
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/chat/sw.js', { scope: '/chat' }).catch(function () {});
  }
  var btn = document.getElementById('chat-install'), how = document.getElementById('chat-install-how');
  var wrap = document.getElementById('chat-install-wrap') || btn;
  if (!btn) return;
  var standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  if (standalone) { if (window.dgTrack && /source=app/.test(location.search)) window.dgTrack('chat_app_opened'); return; }
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; wrap.hidden = false; btn.hidden = false; });
  window.addEventListener('appinstalled', function () { wrap.hidden = true; if (window.dgTrack) window.dgTrack('chat_app_installed'); });
  if (ios) { wrap.hidden = false; btn.hidden = false; }
  btn.addEventListener('click', function () {
    if (deferred) { deferred.prompt(); deferred.userChoice.then(function () { deferred = null; }); return; }
    if (how) { how.hidden = !how.hidden; return; }
  });
})();
