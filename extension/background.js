// Datagram Code Verify: background. Compares what the chat page loaded with the fingerprints
// published at github.com/datagram-silicon/chat-encryption (fingerprints.json), then sets the icon.
// Sends nothing anywhere: it only downloads that public file and datagram.net's own /chat/sw.js.
if (typeof importScripts === 'function' && typeof DGCheck === 'undefined') importScripts('check.js');
var PUBLISHED = 'https://raw.githubusercontent.com/datagram-silicon/chat-encryption/main/fingerprints.json';
var KEEP = 5; // a page opened just before an update still checks against the release it loaded
var store = chrome.storage.session || chrome.storage.local;

function get(key) { return new Promise(function (r) { store.get(key, function (v) { r(v[key]); }); }); }
function set(obj) { return new Promise(function (r) { store.set(obj, r); }); }

// The page's security policy, as the browser received it (content scripts can't see headers).
chrome.webRequest.onHeadersReceived.addListener(function (d) {
  var h = (d.responseHeaders || []).filter(function (x) { return x.name.toLowerCase() === 'content-security-policy'; }).map(function (x) { return x.value; }).join('; ');
  var o = {}; o['csp:' + d.tabId] = h || ''; set(o);
}, { urls: ['https://datagram.net/chat', 'https://datagram.net/chat?*', 'https://datagram.net/chat/', 'https://datagram.net/chat/?*'], types: ['main_frame'] }, ['responseHeaders']);

var cache = { at: 0, data: null };
function published() {
  if (cache.data && Date.now() - cache.at < 5 * 60 * 1000) return Promise.resolve(cache.data);
  return fetch(PUBLISHED, { cache: 'no-store', credentials: 'omit' }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (j) { cache = { at: Date.now(), data: j }; return j; }).catch(function () { return cache.data; });
}
function sha256(buf) { return crypto.subtle.digest('SHA-256', buf).then(function (h) { return Array.prototype.map.call(new Uint8Array(h), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }); }
function swHash() {
  return fetch('https://datagram.net/chat/sw.js', { cache: 'no-store', credentials: 'omit' }).then(function (r) { return r.ok ? r.arrayBuffer().then(sha256) : null; }).catch(function () { return null; });
}
var LOOK = {
  ok: { text: '✓', color: '#15803d', title: 'Datagram Code Verify: matches the published code' },
  fail: { text: '!', color: '#dc2626', title: 'Datagram Code Verify: does NOT match the published code' },
  unknown: { text: '?', color: '#64748b', title: 'Datagram Code Verify: could not check' },
};
function show(tabId, res) {
  var l = LOOK[res.status] || LOOK.unknown;
  chrome.action.setBadgeText({ tabId: tabId, text: l.text });
  chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: l.color });
  chrome.action.setTitle({ tabId: tabId, title: l.title });
}

chrome.runtime.onMessage.addListener(function (msg, sender) {
  if (!msg || msg.type !== 'page' || !sender.tab || !/^https:\/\/datagram\.net\/chat\/?(\?|$)/.test(sender.tab.url || msg.url || '')) return;
  var tabId = sender.tab.id;
  Promise.all([published(), swHash(), get('csp:' + tabId)]).then(function (a) {
    var pub = a[0], page = { scripts: msg.scripts, resources: msg.resources, handlers: msg.handlers, swSha256: a[1], csp: a[2] == null ? null : a[2] };
    var releases = (pub && pub.releases ? pub.releases : []).slice(0, KEEP), res = null;
    for (var i = 0; i < releases.length; i++) {
      var r = DGCheck.compare(page, releases[i]);
      if (r.status === 'ok') { res = r; res.latest = i === 0; break; }
      if (i === 0) res = r;
    }
    if (!res) res = DGCheck.compare(page, null);
    res.at = new Date().toISOString(); res.latestRelease = releases[0] ? releases[0].release : null;
    var o = {}; o['res:' + tabId] = res; set(o);
    show(tabId, res);
  });
});
chrome.tabs.onRemoved.addListener(function (tabId) { store.remove(['res:' + tabId, 'csp:' + tabId]); });
