(function () {
  var out = document.getElementById('out');
  var store = chrome.storage.session || chrome.storage.local;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    var tab = tabs[0];
    if (!tab || !/^https:\/\/datagram\.net\/chat\/?(\?|$)/.test(tab.url || '')) return;
    store.get('res:' + tab.id, function (v) {
      var r = v['res:' + tab.id];
      if (!r) return;
      out.textContent = '';
      var head = { ok: 'Matches the published code', fail: 'Does NOT match the published code', unknown: 'Could not check' }[r.status] || 'Could not check';
      out.appendChild(el('div', 'state ' + r.status, head));
      if (r.release) out.appendChild(el('p', null, 'Code release ' + r.release + (r.status === 'ok' && !r.latest ? ' (an earlier release; reload the page for the latest, ' + r.latestRelease + ')' : '')));
      if (r.problems && r.problems.length) { var ul = el('ul'); r.problems.forEach(function (p) { ul.appendChild(el('li', null, p)); }); out.appendChild(ul); }
      if (r.status === 'fail') out.appendChild(el('p', null, 'Don’t type anything sensitive on this page. Reload it; if this stays red, please tell Datagram.'));
      if (r.checked && r.checked.length) out.appendChild(el('p', 'muted', r.checked.length + ' files checked' + (r.cspSeen ? ', plus the page’s security policy' : '') + '. Checked ' + new Date(r.at).toLocaleTimeString() + '.'));
    });
  });
})();
