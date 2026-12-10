// Runs on https://datagram.net/chat: lists the scripts the page has, and reports them to the extension.
// It reads only script tags and resource URLs; never your chats.
(function () {
  'use strict';
  function snapshot() {
    var scripts = Array.prototype.map.call(document.querySelectorAll('script'), function (s) {
      return { src: s.getAttribute('src') ? s.src : '', integrity: s.getAttribute('integrity') || '', type: s.getAttribute('type') || '' };
    });
    var resources = [];
    try { resources = performance.getEntriesByType('resource').filter(function (e) { return e.initiatorType === 'script'; }).map(function (e) { return e.name; }); } catch (e) {}
    var handlers = 0;
    Array.prototype.forEach.call(document.querySelectorAll('*'), function (el) {
      for (var i = 0; i < el.attributes.length; i++) { var a = el.attributes[i]; if (/^on/i.test(a.name) || (/^(href|src|action|formaction)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) handlers++; }
    });
    chrome.runtime.sendMessage({ type: 'page', url: location.href, scripts: scripts, resources: resources, handlers: handlers });
  }
  snapshot();
  var t = null;
  new MutationObserver(function (muts) {
    var relevant = muts.some(function (m) { return m.type === 'attributes' || Array.prototype.some.call(m.addedNodes, function (n) { return n.nodeType === 1; }); });
    if (relevant) { clearTimeout(t); t = setTimeout(snapshot, 400); }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'integrity', 'onclick', 'onload', 'onerror', 'onmouseover', 'href'] });
})();
