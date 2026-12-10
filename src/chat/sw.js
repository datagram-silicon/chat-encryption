// AI Chat app service worker (2026-12-08), served at /chat/sw.js, scope /chat.
// Deliberately caches nothing: chats, pictures and API answers never touch a
// cache here. It exists so the app can be installed, and so opening it with no
// network shows a friendly page instead of the browser's error.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
var OFFLINE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Chat</title>'
  + '<body style="font-family:-apple-system,system-ui,sans-serif;display:flex;min-height:90vh;align-items:center;justify-content:center;text-align:center;color:#101828">'
  + '<div><h1 style="font-size:1.3rem">You\'re offline</h1><p>AI Chat needs the internet. Your chats are safe on this device.</p>'
  + '<p><button onclick="location.reload()" style="font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #ccd">Try again</button></p></div>';
self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate') return; // everything else goes straight to the network
  e.respondWith(fetch(e.request).catch(function () {
    return new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }));
});
