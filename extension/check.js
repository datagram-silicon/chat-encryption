// Datagram Code Verify: the comparison, kept pure so it can be tested outside a browser.
// Published list: fingerprints.json in github.com/datagram-silicon/chat-encryption (main branch).
(function (root) {
  'use strict';
  var ORIGIN = 'https://datagram.net';
  var SAFE_TYPES = ['application/ld+json', 'application/json', 'importmap-none'];
  function pathOf(u) { try { var x = new URL(u, ORIGIN + '/chat'); return x.origin === ORIGIN ? x.pathname : null; } catch (e) { return null; } }
  function cspOk(csp) {
    if (csp == null) return null; // not seen
    var m = /(?:^|;)\s*script-src\s+([^;]*)/i.exec(csp) || /(?:^|;)\s*default-src\s+([^;]*)/i.exec(csp);
    if (!m) return false;
    var v = ' ' + m[1].toLowerCase() + ' ';
    return v.indexOf(" 'self' ") >= 0 && !/unsafe-inline|unsafe-eval|unsafe-hashes|strict-dynamic|\*|https:|http:|data:|blob:/.test(v);
  }
  // page: { scripts:[{src, integrity, type}], resources:[url], handlers:n, swSha256, csp }
  // published: { release, files:[{url, sha256, sri}] }
  function compare(page, published) {
    var problems = [], checked = [], byUrl = {};
    if (!published || !published.files || !published.files.length) return { status: 'unknown', release: null, checked: [], problems: ['Could not read the published fingerprints from GitHub.'] };
    published.files.forEach(function (f) { byUrl[f.url] = f; });
    (page.scripts || []).forEach(function (s) {
      if (!s.src) {
        var t = String(s.type || '').toLowerCase();
        if (SAFE_TYPES.indexOf(t) < 0) problems.push('An inline script is on the page (code not in the published list).');
        return;
      }
      var p = pathOf(s.src), f = p && byUrl[p];
      if (!p) { problems.push('A script from another site: ' + s.src); return; }
      if (!f) { problems.push('A script that is not in the published list: ' + p); return; }
      var integ = String(s.integrity || '').split(/\s+/).filter(Boolean);
      if (integ.length !== 1 || integ[0] !== f.sri) { problems.push('The fingerprint the page gave your browser for ' + p + ' is not the published one.'); return; }
      checked.push(p);
    });
    (page.resources || []).forEach(function (u) {
      var p = pathOf(u);
      if (!p) problems.push('The page loaded a script from another site: ' + u);
      else if (!byUrl[p]) problems.push('The page loaded a script that is not in the published list: ' + p);
    });
    if (page.handlers) problems.push(page.handlers + ' inline event handler(s) on the page.');
    var sw = byUrl['/chat/sw.js'];
    if (page.swSha256 != null && sw) { if (page.swSha256 !== sw.sha256) problems.push('The offline helper (/chat/sw.js) is not the published one.'); else checked.push('/chat/sw.js'); }
    var c = cspOk(page.csp);
    if (c === false) problems.push('The page\'s security policy would allow scripts that aren\'t checked.');
    if (!checked.length && !problems.length) return { status: 'unknown', release: published.release, checked: [], problems: ['No chat code on this page (sign in to AI Chat to check it).'] };
    var dedup = problems.filter(function (x, i) { return problems.indexOf(x) === i; });
    return { status: dedup.length ? 'fail' : 'ok', release: published.release, checked: checked, problems: dedup, cspSeen: c !== null };
  }
  var api = { compare: compare, cspOk: cspOk, pathOf: pathOf };
  root.DGCheck = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
