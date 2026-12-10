// Customer AI chat (datagram.net/chat, 2026-11-22). History lives only in this
// browser (localStorage, per customer); the server stores nothing but usage
// counts. Answers stream from /chat/ai/complete (OpenAI-style SSE plus our own
// {dg: {...}} summary with cost and balance). Model output is rendered with
// marked and sanitised with DOMPurify before it touches the page.
(function () {
  'use strict';
  var app = document.getElementById('chat-app');
  if (!app) return;
  var $ = function (id) { return document.getElementById(id); };
  var el = {
    side: $('chat-side'), list: $('chat-list'), search: $('chat-search'), newBtn: $('chat-new'),
    sideOpen: $('chat-side-open'), sideClose: $('chat-side-close'),
    model: $('chat-model'), price: $('chat-price'), balance: $('chat-balance'),
    settingsBtn: $('chat-settings-btn'), settings: $('chat-settings'), system: $('chat-system'),
    temp: $('chat-temp'), tempVal: $('chat-temp-val'), max: $('chat-max'), showThinking: $('chat-show-thinking'), tools: $('chat-tools'),
    notice: $('chat-notice'), log: $('chat-log'), empty: $('chat-empty'),
    form: $('chat-compose'), input: $('chat-input'), send: $('chat-send'), file: $('chat-file'), files: $('chat-files'),
    caps: $('chat-caps-list'), compareBtn: $('chat-compare-btn'), compare: $('chat-compare'), compareTable: $('chat-compare-table'),
    clearAll: $('chat-clear-all'), webRow: $('chat-web-row'), web: $('chat-web'), webPrice: $('chat-web-price'), webNote: $('chat-web-note'),
    picMode: $('chat-pic-mode'), imgModel: $('chat-img-model'), imgShape: $('chat-img-shape'), imgNote: $('chat-img-note'),
    // 2026-12-02 redesign: one model button + picker in the composer, mode switch, account menu.
    title: $('chat-title'), modelBtn: $('chat-model-btn'), modelName: $('chat-model-name'), picker: $('chat-picker'),
    pickerList: $('chat-picker-list'), pickerTitle: $('chat-picker-title'), pickerFoot: $('chat-picker-foot'),
    mode: $('chat-mode'), plus: $('chat-plus'), starters: $('chat-starters'), account: $('chat-account'),
    // 2026-12-08 voice: microphone (voice typing) and read aloud.
    mic: $('chat-mic'), micTime: $('chat-mic-time'), voiceSet: $('chat-voice-set'), readAloud: $('chat-read-aloud'), voice: $('chat-voice'),
  };
  var imageInfo = [];      // picture models the server offers [{id, label, note, price, default}]
  var picMode = false;     // composer makes a picture instead of asking the chat model
  var webInfo = null;      // { price } when the server offers web search
  var STORE = 'dgchat:v1:' + app.dataset.cid;
  var MAX_FILE = 2 * 1024 * 1024;
  var MAX_PICTURE = 20 * 1024 * 1024;  // before shrinking
  var MAX_PICTURES = 4;                // per message (the server checks too)
  var PICTURE_SIDE = 1568;             // longest side sent to the model
  var PICTURE_BUDGET = 6 * 1024 * 1024; // picture data re-sent per request (server limit 9 MB)
  var models = [];
  var state = load();
  var current = null;      // conversation object
  var busy = null;         // AbortController while answering
  var pending = [];        // attached files [{name, text}] or pictures [{name, image}]
  var pics = {};           // picture id -> data URL, for the open chat
  var sync = null;         // end-to-end encrypted sync (public/js/chat-sync.js), when offered
  var V = window.DGVoice || {};
  var recording = null;    // DGVoice.record() while the microphone is on

  // ---------- pictures (IndexedDB: localStorage is too small for them) ----------
  var idb = (function () {
    var opening = null;
    function open() {
      if (!opening) opening = new Promise(function (ok, fail) {
        try {
          var r = indexedDB.open('dgchat-pictures', 1);
          r.onupgradeneeded = function () { r.result.createObjectStore('pic'); };
          r.onsuccess = function () { ok(r.result); };
          r.onerror = function () { fail(r.error); };
        } catch (e) { fail(e); }
      });
      return opening;
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (ok, fail) {
          var t = db.transaction('pic', mode); var req = fn(t.objectStore('pic'));
          t.oncomplete = function () { ok(req && req.result); };
          t.onerror = function () { fail(t.error); };
        });
      });
    }
    var k = function (id) { return app.dataset.cid + ':' + id; };
    return {
      put: function (id, v) { return run('readwrite', function (st) { return st.put(v, k(id)); }); },
      get: function (id) { return run('readonly', function (st) { return st.get(k(id)); }); },
      del: function (id) { return run('readwrite', function (st) { return st.delete(k(id)); }); },
    };
  })();
  function loadPictures(c) {
    var ids = [];
    (c ? c.messages : []).forEach(function (m) { (m.images || []).forEach(function (id) { if (!pics[id]) ids.push(id); }); });
    return Promise.all(ids.map(function (id) {
      return idb.get(id).then(function (v) { if (v) pics[id] = v; }, function () {});
    }));
  }
  function dropPictures(msgs) {
    msgs.forEach(function (m) { (m.images || []).forEach(function (id) { delete pics[id]; idb.del(id).catch(function () {}); }); });
  }
  function canSee(id) { var m = modelById(id); return !!(m && m.vision); }
  // Pictures the user sent (made pictures are not sent back to the model).
  function convHasPictures(c) { return !!(c && c.messages.some(function (m) { return m.role === 'user' && m.images && m.images.length; })); }
  // Resize to PICTURE_SIDE and re-encode as JPEG. No blob: URLs: the site's
  // CSP (img-src 'self' data:) blocks them, which made every picture fail
  // with "could not be opened" (fixed 2026-11-24). createImageBitmap decodes
  // the file directly; older browsers fall back to a data: URL.
  function draw(src, sw, sh) {
    var scale = Math.min(1, PICTURE_SIDE / Math.max(sw, sh));
    var w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
    var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    var cx = cv.getContext('2d');
    cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h); // transparent PNGs get a white background
    cx.drawImage(src, 0, 0, w, h);
    return cv.toDataURL('image/jpeg', 0.85);
  }
  function shrinkViaDataUrl(file) {
    return new Promise(function (ok, fail) {
      var r = new FileReader();
      r.onerror = function () { fail(r.error || new Error('read')); };
      r.onload = function () {
        var img = new Image();
        img.onload = function () { try { ok(draw(img, img.naturalWidth, img.naturalHeight)); } catch (e) { fail(e); } };
        img.onerror = function () { fail(new Error('decode')); };
        img.src = r.result;
      };
      r.readAsDataURL(file);
    });
  }
  function shrink(file) {
    if (typeof createImageBitmap !== 'function') return shrinkViaDataUrl(file);
    return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
      var out = draw(bmp, bmp.width, bmp.height);
      if (bmp.close) bmp.close();
      return out;
    }, function () { return shrinkViaDataUrl(file); });
  }
  // PDFs and Word files: our server pulls the text out (and keeps nothing).
  var reading = 0;
  function addDocument(f) {
    if (f.size > 25 * 1024 * 1024) { notice(esc(f.name) + ' is too big (25 MB max).', 'warn'); return; }
    reading++; notice('Reading ' + esc(f.name) + '…', 'info'); el.send.disabled = true;
    fetch('/chat/ai/extract', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name) }, body: f })
      .then(function (r) { return r.json().catch(function () { return { error: r.status === 413 ? 'This file is too big (25 MB max).' : 'This document could not be read.' }; }).then(function (j) { j.status = r.status; return j; }); })
      .then(function (j) {
        if (j.status === 401) { signedOut(); return; }
        if (j.error || typeof j.text !== 'string') { notice(esc(f.name) + ': ' + esc(j.error || 'could not be read.'), 'warn'); return; }
        pending.push({ name: f.name, text: j.text }); renderFiles();
        notice(esc(f.name) + ' is attached' + (j.pages ? ' (' + j.pages + ' page' + (j.pages === 1 ? '' : 's') + ')' : '') + (j.truncated ? '. It is very long, so only the first part (about 100,000 words) was attached.' : '.'), j.truncated ? 'warn' : 'ok');
      }, function () { notice('Could not upload ' + esc(f.name) + '. Check your connection and try again.', 'warn'); })
      .then(function () { reading--; if (!reading) el.send.disabled = false; });
  }
  // Pictures still being converted count too (2026-11-26: Safari converts HEIC
  // slowly, so choosing 5+ at once used to slip past the limit).
  var converting = 0;
  function picturesQueued() { return pending.filter(function (p) { return p.image; }).length + converting; }
  function addPicture(f) {
    if (picturesQueued() >= MAX_PICTURES) { notice('You can attach up to ' + MAX_PICTURES + ' pictures per message. ' + esc(f.name || 'That picture') + ' was not added.', 'warn'); return; }
    if (f.size > MAX_PICTURE) { notice(esc(f.name || 'That picture') + ' is too big (20 MB max).', 'warn'); return; }
    converting++;
    shrink(f).then(function (data) {
      converting--;
      pending.push({ name: f.name || 'pasted picture', image: data }); renderFiles();
      if (!canSee(el.model.value)) notice(esc((modelById(el.model.value) || {}).label || 'This model') + ' can\'t see pictures. Choose a model marked "reads images" before you send.', 'warn');
    }, function () {
      converting--;
      notice(esc(f.name || 'That picture') + ' could not be opened. Use JPEG, PNG, WebP or GIF (on iPhone, HEIC photos are usually converted for you).', 'warn');
    });
  }

  // ---------- storage ----------
  function load() {
    try { var s = JSON.parse(localStorage.getItem(STORE) || 'null'); if (s && Array.isArray(s.convs)) return s; } catch (e) { /* private mode */ }
    return { convs: [], settings: { temperature: 0.7, max_tokens: 4096, showThinking: false, model: '' } };
  }
  function save() {
    if (sync) sync.changed();
    for (var tries = 0; tries < 50; tries++) {
      try { localStorage.setItem(STORE, JSON.stringify(state)); return; } catch (e) {
        // Full: drop the oldest conversation (never the open one) and try again.
        var old = state.convs.filter(function (c) { return c !== current; }).sort(function (a, b) { return a.updated - b.updated; })[0];
        if (!old) { notice('Your browser storage is full, so this chat may not be saved.', 'warn'); return; }
        state.convs.splice(state.convs.indexOf(old), 1);
        notice('Browser storage was full, so your oldest chat was removed to make room.', 'warn');
      }
    }
  }
  var uid = function () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); };

  // ---------- helpers ----------
  function notice(html, kind) {
    el.notice.className = 'chat-notice chat-notice-' + (kind || 'info');
    el.notice.innerHTML = html;
    el.notice.hidden = false;
  }
  function clearNotice() { el.notice.hidden = true; el.notice.innerHTML = ''; }
  function esc(s) { var d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
  var rate = function (n) { return '$' + (Number(n) < 0.1 ? Number(n).toFixed(3).replace(/0$/, '') : Number(n).toFixed(2)); };
  function modelById(id) { return models.filter(function (m) { return m.id === id; })[0]; }
  function md(src) {
    var html = window.marked ? window.marked.parse(String(src || ''), { gfm: true, breaks: false }) : esc(src).replace(/\n/g, '<br>');
    // No images, forms or embedded media from model output: an <img> pointing at
    // another site would tell it this chat was opened (prompt-injection leak).
    return window.DOMPurify ? window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['img', 'picture', 'source', 'video', 'audio', 'form', 'input', 'button', 'select', 'textarea', 'style', 'svg', 'math', 'iframe'] }) : esc(src);
  }
  function enhance(node) {
    node.querySelectorAll('a[href]').forEach(function (a) { a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; });
    node.querySelectorAll('pre').forEach(function (pre) {
      if (pre.querySelector('.chat-copy-code')) return;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'chat-copy-code'; b.textContent = 'Copy';
      b.addEventListener('click', function () { copy(pre.querySelector('code') ? pre.querySelector('code').textContent : pre.textContent, b); });
      pre.appendChild(b);
    });
  }
  function copy(text, btn) {
    var done = function () { if (btn) { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = t; }, 1200); } };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () {}); else done();
  }
  function fmtTokens(n) { return Number(n || 0).toLocaleString('en-US'); }

  // ---------- sharing a picture (2026-11-24) ----------
  // All in the browser: the picture goes straight from this device to the app
  // the person picks (Messages, Mail, AirDrop…). Nothing is sent to or kept by
  // us. Phones and Macs get the share sheet; other browsers copy the image to
  // the clipboard; failing that, it downloads.
  function dataUrlBlob(u) {
    var m = /^data:([^;,]+);base64,(.*)$/.exec(u || '');
    if (!m) return null;
    var bin = atob(m[2]), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
  }
  var SHARE_FILES = false, CAN_COPY_IMAGE = !!(navigator.clipboard && navigator.clipboard.write && window.ClipboardItem);
  try { SHARE_FILES = !!(navigator.canShare && navigator.canShare({ files: [new File([new Uint8Array(1)], 'p.png', { type: 'image/png' })] })); } catch (e) { SHARE_FILES = false; }
  function sharePicture(dataUrl, b) {
    var blob = dataUrlBlob(dataUrl);
    if (!blob) return;
    var label = b.textContent, flash = function (t) { b.textContent = t; setTimeout(function () { b.textContent = label; }, 1500); };
    var download = function () { var a = document.createElement('a'); a.href = dataUrl; a.download = 'picture.png'; document.body.appendChild(a); a.click(); a.remove(); flash('Downloaded'); };
    if (window.dgTrack) window.dgTrack('chat_pic_share');
    if (SHARE_FILES) {
      var file = new File([blob], 'picture.png', { type: blob.type || 'image/png' });
      navigator.share({ files: [file], title: 'Picture made with AI Chat' }).catch(function (e) { if (!e || e.name !== 'AbortError') download(); });
      return;
    }
    if (CAN_COPY_IMAGE) {
      var png = blob.type === 'image/png' ? blob : null;
      if (png) { navigator.clipboard.write([new window.ClipboardItem({ 'image/png': png })]).then(function () { flash('Copied'); }, download); return; }
    }
    download();
  }

  // ---------- models + balance ----------
  function setBalance(b) {
    if (!b) return;
    el.balance.textContent = b.invoice ? 'Billed monthly' : b.text + ' credit';
    el.balance.classList.toggle('chat-balance-low', !b.invoice && b.micros !== null && b.micros < 250000);
  }
  function fillModels() {
    el.model.innerHTML = '';
    var groups = {};
    models.forEach(function (m) { (groups[m.category] = groups[m.category] || []).push(m); });
    ['General', 'Coding', 'Reasoning', 'Vision'].concat(Object.keys(groups)).filter(function (g, i, a) { return groups[g] && a.indexOf(g) === i; }).forEach(function (g) {
      var og = document.createElement('optgroup'); og.label = g;
      groups[g].forEach(function (m) { var o = document.createElement('option'); o.value = m.id; o.textContent = m.label + (m.vision ? ' · reads images' : ''); og.appendChild(o); });
      el.model.appendChild(og);
    });
    var want = (current && current.model) || state.settings.model;
    if (!modelById(want)) want = (modelById('gemma4:26b-nvfp4') || models[0] || {}).id;
    if (want) el.model.value = want;
    showPrice();
    showModelName();
  }
  function showWeb() {
    var m = modelById(el.model.value);
    el.webRow.hidden = !webInfo || picMode;
    el.webNote.hidden = !webInfo;
    if (!webInfo) return;
    el.webPrice.textContent = webInfo.price;
    var can = !!(m && m.tools);
    el.web.disabled = !can;
    el.web.checked = can && state.settings.web !== false; // on by default since 2026-11-25; unticking is remembered
    el.webRow.classList.toggle('chat-web-off', !can);
    el.webRow.classList.toggle('chat-tb-on', el.web.checked);
    el.webRow.title = !can ? 'This model can\'t search the web. Choose another model.'
      : el.web.checked ? 'Web search is on: the model can search when it needs to (' + webInfo.price + ' per search). Click to turn off.'
      : 'Web search is off. Click to let the model search the web (' + webInfo.price + ' per search).';
  }
  // What the chosen model can do: highlighted = on, plain = available but off, dimmed = not this model.
  var CAPS = [
    { key: 'pictures', label: 'Pictures', icon: '\u{1F5BC}\uFE0F', tip: { on: 'This model reads pictures: attach or paste them.', off: 'This model can\'t see pictures. Choose one marked "reads images".' } },
    { key: 'documents', label: 'Documents', icon: '\u{1F4C4}', tip: { on: 'PDFs, Word and text files: their text is added to your message.' } },
    { key: 'tools', label: 'Tools', icon: '\u{1F9EE}', tip: { on: 'Reads web pages you paste a link to (free), plus calculator, DNS, whois, ping, traceroute, certificate checks and your account info.', avail: 'Tools are turned off in Settings.', off: 'This model can\'t use tools.' } },
    { key: 'web', label: 'Web search', icon: '\u{1F310}', tip: { on: 'Web search is on for your messages (a small charge per search).', avail: 'Tick "Search the web" below the message box to let the model search.', off: 'This model can\'t search the web.', none: 'Web search is not available right now.' } },
    { key: 'thinking', label: 'Thinking', icon: '\u{1F4AD}', tip: { on: 'Thinks before answering. Settings → "Show the model\'s thinking" to see it.', off: 'Answers straight away, without a thinking step (usually faster).' } },
  ];
  function capState(m, key) {
    if (!m) return 'off';
    switch (key) {
      case 'pictures': return m.vision ? 'on' : 'off';
      case 'documents': return 'on';
      case 'tools': return !m.tools ? 'off' : state.settings.tools === false ? 'avail' : 'on';
      case 'web': return !webInfo ? 'none' : !m.tools ? 'off' : state.settings.web !== false ? 'on' : 'avail';
      case 'thinking': return m.thinking ? 'on' : 'off';
    }
    return 'off';
  }
  function showCaps() {
    var m = modelById(el.model.value);
    el.caps.innerHTML = '';
    CAPS.forEach(function (c) {
      var st = capState(m, c.key);
      if (st === 'none' && c.key === 'web') st = 'off';
      var chip = document.createElement('span');
      chip.className = 'chat-cap chat-cap-' + st;
      chip.title = c.tip[capState(m, c.key)] || c.tip[st] || c.tip.on;
      chip.setAttribute('aria-label', c.label + ': ' + (st === 'on' ? 'on' : st === 'avail' ? 'available, off' : 'not available') + '. ' + chip.title);
      chip.textContent = c.icon + ' ' + c.label;
      el.caps.appendChild(chip);
    });
    if (!el.compare.hidden) fillCompare();
  }
  function fillCompare() {
    var t = el.compareTable; t.innerHTML = '';
    var head = document.createElement('tr');
    ['Model', 'In / out', 'Pictures', 'Tools', 'Web search', 'Thinking'].forEach(function (h) { var th = document.createElement('th'); th.textContent = h; head.appendChild(th); });
    var thead = document.createElement('thead'); thead.appendChild(head); t.appendChild(thead);
    var tb = document.createElement('tbody');
    models.slice().sort(function (a, b) { return a.label.localeCompare(b.label); }).forEach(function (m) {
      var tr = document.createElement('tr');
      if (m.id === el.model.value) tr.className = 'chat-compare-on';
      var td = function (txt, cls) { var d = document.createElement('td'); d.textContent = txt; if (cls) d.className = cls; tr.appendChild(d); };
      var b = document.createElement('td'); var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'chat-compare-pick'; btn.textContent = m.label; btn.title = 'Use ' + m.label;
      btn.addEventListener('click', function () { el.model.value = m.id; el.model.dispatchEvent(new Event('change')); });
      b.appendChild(btn); tr.appendChild(b);
      td(rate(m.in) + ' / ' + rate(m.out), 'muted small');
      [['pictures'], ['tools'], ['web'], ['thinking']].forEach(function (k) {
        var st = capState(m, k[0]);
        td(st === 'on' ? '✓' : st === 'avail' ? '✓ (off)' : '–', 'chat-cap-cell chat-cap-' + (st === 'none' ? 'off' : st));
      });
      tb.appendChild(tr);
    });
    t.appendChild(tb);
  }
  function showPrice() {
    showWeb();
    showCaps();
    var m = modelById(el.model.value);
    el.price.textContent = picMode ? '' : (m ? m.label + ': ' + rate(m.in) + ' in · ' + rate(m.out) + ' out per million tokens' : '');
    showModelName();
  }

  // ---------- the model button and picker (2026-12-02) ----------
  // One button in the composer; it lists chat models or picture models,
  // following the Chat / Picture switch. The hidden selects stay the source of
  // truth, so everything else reads el.model.value / el.imgModel.value as before.
  function showModelName() {
    var m = picMode ? imageById(el.imgModel.value) : modelById(el.model.value);
    el.modelName.textContent = m ? m.label : (picMode ? 'Picture model' : 'Choose a model');
    el.modelBtn.title = m ? (picMode ? m.label + ': ' + m.price + ' per picture' : m.label + ': ' + rate(m.in) + ' in · ' + rate(m.out) + ' out per million tokens') + '. Click to change.' : '';
  }
  var CAP_ICONS = [['vision', '\u{1F441}\uFE0F', 'reads pictures'], ['tools', '\u{1F9EE}', 'tools and web search'], ['thinking', '\u{1F4AD}', 'thinks first']];
  function pickRow(label, sub, on, pick, icons) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'chat-pick' + (on ? ' chat-pick-on' : '');
    b.setAttribute('aria-pressed', String(!!on));
    var n = document.createElement('span'); n.className = 'chat-pick-name'; n.textContent = label; b.appendChild(n);
    if (icons) { var ic = document.createElement('span'); ic.className = 'chat-pick-icons'; ic.textContent = icons; b.appendChild(ic); }
    var p = document.createElement('span'); p.className = 'chat-pick-sub muted small'; p.textContent = sub; b.appendChild(p);
    b.addEventListener('click', function () { pick(); closePops(); el.input.focus(); });
    return b;
  }
  function renderPicker() {
    var list = el.pickerList; list.innerHTML = '';
    el.pickerTitle.textContent = picMode ? 'Picture models' : 'Chat models';
    el.caps.hidden = picMode;
    el.pickerFoot.hidden = picMode;
    if (picMode) { el.compare.hidden = true; }
    if (picMode) {
      imageInfo.forEach(function (m) {
        list.appendChild(pickRow(m.label, m.price + ' per picture' + (m.note ? ' · ' + m.note : ''), m.id === el.imgModel.value, function () {
          el.imgModel.value = m.id; el.imgModel.dispatchEvent(new Event('change'));
        }));
      });
      return;
    }
    var groups = {};
    models.forEach(function (m) { (groups[m.category] = groups[m.category] || []).push(m); });
    ['General', 'Reasoning', 'Coding', 'Vision'].concat(Object.keys(groups)).filter(function (g, i, a) { return groups[g] && a.indexOf(g) === i; }).forEach(function (g) {
      var h = document.createElement('div'); h.className = 'chat-pick-group'; h.textContent = g; list.appendChild(h);
      groups[g].forEach(function (m) {
        var icons = CAP_ICONS.filter(function (c) { return m[c[0]]; });
        var row = pickRow(m.label, rate(m.in) + ' / ' + rate(m.out), m.id === el.model.value, function () {
          el.model.value = m.id; el.model.dispatchEvent(new Event('change'));
        }, icons.map(function (c) { return c[1]; }).join(' '));
        row.title = icons.length ? 'Can: ' + icons.map(function (c) { return c[2]; }).join(', ') : '';
        list.appendChild(row);
      });
    });
  }
  function closePops(except) {
    [[el.picker, el.modelBtn], [el.settings, el.settingsBtn]].forEach(function (p) {
      if (p[0] === except) return;
      p[0].hidden = true; p[1].setAttribute('aria-expanded', 'false');
    });
  }
  function togglePop(pop, btn, before) {
    var open = pop.hidden;
    closePops(pop);
    if (open && before) before();
    pop.hidden = !open; btn.setAttribute('aria-expanded', String(open));
  }
  el.modelBtn.addEventListener('click', function () { togglePop(el.picker, el.modelBtn, renderPicker); });
  // A click anywhere else closes an open panel (not clicks inside it or on its own button).
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    [[el.picker, el.modelBtn], [el.settings, el.settingsBtn]].forEach(function (p) {
      if (!p[0].hidden && !p[0].contains(t) && !p[1].contains(t)) { p[0].hidden = true; p[1].setAttribute('aria-expanded', 'false'); }
    });
    if (el.account.open && !el.account.contains(t)) el.account.open = false;
  });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { closePops(); el.account.open = false; } });
  function refreshState() {
    return fetch('/chat/ai/state', { credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401) { signedOut(); return null; }
      return r.json();
    }).then(function (s) {
      if (!s) return;
      models = s.models || [];
      webInfo = s.web || null;
      imageInfo = s.images || [];
      fillImages();
      takeTriedExample();
      setBalance(s.balance);
      fillModels();
      if (s.offline || !models.length) notice('The AI chat is offline right now. Please try again soon.', 'warn');
      else offerPasskey(s.signin);
      el.mic.hidden = !(s.voice && V.canRecord);
      if (s.sync && !sync && window.DGChatSync) { sync = window.DGChatSync(syncHooks(s.uid)); sync.start(); }
    }).catch(function () { notice('Could not reach the server. Check your connection and reload.', 'warn'); });
  }
  function signedOut() { notice('You are signed out. <a href="/chat">Sign in again</a> (your chats in this browser are kept).', 'warn'); }
  // Email-code users: one gentle offer of a passkey (2026-12-02). Dismissed for good with "Not now".
  function offerPasskey(method) {
    var KEY = 'dg_passkey_offer';
    try { if (method !== 'email' || localStorage.getItem(KEY) || app.dataset.welcome) return; } catch (e) { return; }
    notice('Sign in faster next time: use a passkey (Touch ID, Face ID or a security key) instead of email codes. <a href="/account/security" data-track="chat_passkey_offer">Set it up</a> <button type="button" class="link-button" id="chat-passkey-later">Not now</button>', 'info');
    var later = $('chat-passkey-later');
    if (later) later.addEventListener('click', function () { try { localStorage.setItem(KEY, String(Date.now())); } catch (e) { /* private mode */ } clearNotice(); });
  }

  // ---------- encrypted sync hooks (2026-12-08) ----------
  // chat-sync.js encrypts and moves the data; these put it into this page.
  function convIndex(id) { for (var i = 0; i < state.convs.length; i++) if (state.convs[i].id === id) return i; return -1; }
  function syncHooks(userId) {
    return {
      uid: userId,
      convs: function () { return state.convs; },
      settings: function () { return state.settings; },
      applyConv: function (c) {
        var i = convIndex(c.id);
        if (i < 0) { state.convs.push(c); return; }
        var old = state.convs[i]; state.convs[i] = c;
        if (current === old) { current = c; el.system.value = c.system || ''; loadPictures(c).then(function () { if (current === c) renderLog(el.log.scrollTop); }); }
      },
      addConv: function (c) { state.convs.push(c); },
      removeConv: function (id) {
        var i = convIndex(id); if (i < 0) return;
        var c = state.convs[i]; state.convs.splice(i, 1); dropPictures(c.messages);
        if (current === c) newConv();
      },
      applySettings: function (st) { if (st && typeof st === 'object') { state.settings = st; showSettings(); } },
      flush: function () { save(); renderList(); if (current && convIndex(current.id) >= 0) renderLog(el.log.scrollTop); },
      getPic: function (id) { return pics[id] ? Promise.resolve(pics[id]) : idb.get(id).catch(function () { return null; }); },
      putPic: function (id, v) {
        return idb.put(id, v).then(function () {
          if (current && current.messages.some(function (m) { return (m.images || []).indexOf(id) >= 0; })) { pics[id] = v; renderLog(el.log.scrollTop); }
        }, function () {});
      },
      newId: uid,
      busy: function () { return !!busy; },
      notice: notice, clearNotice: clearNotice, esc: esc, closeSide: closeSide,
    };
  }

  // ---------- conversation list ----------
  function renderList() {
    var q = el.search.value.trim().toLowerCase();
    el.list.innerHTML = '';
    state.convs.slice().sort(function (a, b) { return b.updated - a.updated; }).forEach(function (c) {
      if (q && (c.title + ' ' + c.messages.map(function (m) { return m.content; }).join(' ')).toLowerCase().indexOf(q) < 0) return;
      var li = document.createElement('li');
      li.className = 'chat-item' + (current === c ? ' chat-item-on' : '');
      var open = document.createElement('button'); open.type = 'button'; open.className = 'chat-item-open'; open.textContent = c.title || 'New chat';
      open.title = new Date(c.updated).toLocaleString();
      open.addEventListener('click', function () { openConv(c); closeSide(); });
      var tools = document.createElement('span'); tools.className = 'chat-item-tools';
      [['Rename', function () { var t = prompt('Name this chat', c.title); if (t !== null && t.trim()) { c.title = t.trim().slice(0, 120); save(); renderList(); showTitle(); } }],
       ['Export', function () { exportConv(c); }],
       ['Delete', function () { if (!confirm('Delete "' + c.title + '"? This can\'t be undone.')) return; state.convs.splice(state.convs.indexOf(c), 1); dropPictures(c.messages); if (current === c) newConv(); save(); renderList(); }],
      ].forEach(function (t) { var b = document.createElement('button'); b.type = 'button'; b.className = 'chat-item-tool'; b.textContent = t[0]; b.addEventListener('click', t[1]); tools.appendChild(b); });
      li.appendChild(open); li.appendChild(tools);
      el.list.appendChild(li);
    });
    el.clearAll.hidden = !state.convs.length;
    if (!el.list.children.length) { var p = document.createElement('li'); p.className = 'muted small chat-list-empty'; p.textContent = q ? 'No chats match.' : 'No saved chats yet.'; el.list.appendChild(p); }
  }
  function exportConv(c) {
    var out = '# ' + c.title + '\n\n' + c.messages.map(function (m) {
      var shots = (m.images || []).map(function (id, n) { return '[picture ' + (n + 1) + ']'; }).join(' ');
      return (m.role === 'user' ? '**You:**' : '**' + (m.meta && m.meta.label ? m.meta.label : 'Assistant') + ':**') + '\n\n' + (shots ? shots + '\n\n' : '') + m.content;
    }).join('\n\n---\n\n') + '\n';
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([out], { type: 'text/markdown' }));
    a.download = (c.title || 'chat').replace(/[^\w.-]+/g, '-').slice(0, 60) + '.md';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }
  // Clear all chats in this browser (2026-11-25): conversations and their pictures.
  function clearAll() {
    if (!state.convs.length) return;
    if (!confirm('Delete all ' + state.convs.length + ' saved chats in this browser, including their pictures? This can\'t be undone.')) return;
    state.convs.forEach(function (c) { dropPictures(c.messages); });
    state.convs = [];
    save(); newConv();
  }
  function newConv() {
    current = { id: uid(), title: 'New chat', model: el.model.value || state.settings.model, system: '', created: Date.now(), updated: Date.now(), messages: [] };
    el.system.value = '';
    renderLog(); renderList();
    el.input.focus();
  }
  function openConv(c) {
    current = c;
    el.system.value = c.system || '';
    if (modelById(c.model)) el.model.value = c.model;
    showPrice(); renderLog(); renderList();
    loadPictures(c).then(function () { if (current === c) renderLog(); });
  }

  // ---------- messages ----------
  // scrollTo: 'answer' = top of the last message (after a reply, 2026-11-26:
  // owner wants to start reading at the top), a number = keep that position,
  // otherwise the bottom.
  function renderLog(scrollTo) {
    el.log.querySelectorAll('.chat-msg').forEach(function (n) { n.remove(); });
    el.empty.hidden = !!(current && current.messages.length);
    app.classList.toggle('chat-is-empty', !el.empty.hidden);
    showTitle();
    if (current) current.messages.forEach(function (m, i) { el.log.appendChild(msgNode(m, i)); });
    if (scrollTo === 'answer' && el.log.lastElementChild) el.log.scrollTop = topInLog(el.log.lastElementChild);
    else if (typeof scrollTo === 'number') el.log.scrollTop = scrollTo;
    else el.log.scrollTop = el.log.scrollHeight;
  }
  function showTitle() {
    var t = current && current.messages.length ? (current.title || 'New chat') : 'New chat';
    el.title.textContent = t; el.title.title = t;
  }
  // Scroll position that puts a message at the top of the chat (a little gap above).
  function topInLog(node) { return node.getBoundingClientRect().top - el.log.getBoundingClientRect().top + el.log.scrollTop - 12; }
  function msgNode(m, i) {
    var div = document.createElement('div');
    div.className = 'chat-msg chat-msg-' + m.role;
    if (m.role === 'assistant' && m.thinking && state.settings.showThinking) {
      var d = document.createElement('details'); d.className = 'chat-thinking';
      var s = document.createElement('summary'); s.textContent = 'Thinking'; d.appendChild(s);
      var p = document.createElement('div'); p.className = 'chat-thinking-body'; p.textContent = m.thinking; d.appendChild(p);
      div.appendChild(d);
    }
    if (m.images && m.images.length) {
      var row = document.createElement('div'); row.className = 'chat-pics';
      m.images.forEach(function (id) {
        if (pics[id]) {
          var a = document.createElement('a'); a.href = pics[id]; a.target = '_blank'; a.rel = 'noopener'; a.className = 'chat-pic';
          var im = document.createElement('img'); im.src = pics[id]; im.alt = m.picture ? 'Picture made from: ' + m.picture.prompt : 'Your picture'; a.appendChild(im);
          a.addEventListener('click', function (ev) { ev.preventDefault(); var w = window.open(); if (w) { w.document.title = 'Picture'; var i2 = w.document.createElement('img'); i2.src = pics[id]; i2.style.maxWidth = '100%'; w.document.body.appendChild(i2); } });
          row.appendChild(a);
        } else {
          var gone = document.createElement('span'); gone.className = 'chat-pic chat-pic-gone muted small'; gone.textContent = 'Picture not saved in this browser'; row.appendChild(gone);
        }
      });
      div.appendChild(row);
    }
    if (m.tools && m.tools.length) div.appendChild(toolsNode(m.tools));
    var body = document.createElement('div'); body.className = 'chat-body';
    if (m.role === 'user') { body.textContent = m.content; if (!m.content) body.hidden = true; } else { body.innerHTML = md(m.content); enhance(body); }
    div.appendChild(body);
    if (m.error) { var e = document.createElement('p'); e.className = 'chat-error'; e.innerHTML = m.error; div.appendChild(e); }
    var tools = document.createElement('div'); tools.className = 'chat-tools';
    if (m.meta) {
      var meta = document.createElement('span'); meta.className = 'chat-meta muted small';
      meta.textContent = [m.meta.label, m.meta.secs ? m.meta.secs + ' s' : '', m.meta.out != null ? fmtTokens(m.meta.in) + ' in + ' + fmtTokens(m.meta.out) + ' out tokens' : '', m.meta.cost ? m.meta.cost + (m.meta.web ? ' (incl. ' + m.meta.web + ' web)' : '') : '', m.meta.tps ? m.meta.tps + ' tok/s' : ''].filter(Boolean).join(' · ');
      tools.appendChild(meta);
    }
    var btn = function (label, fn) { var b = document.createElement('button'); b.type = 'button'; b.className = 'chat-tool'; b.textContent = label; b.addEventListener('click', function () { fn(b); }); tools.appendChild(b); };
    if (m.picture) {
      if (m.images && pics[m.images[0]]) {
        btn(SHARE_FILES ? 'Share' : (CAN_COPY_IMAGE ? 'Copy image' : 'Share'), function (b) { sharePicture(pics[m.images[0]], b); });
        btn('Download', function () { var a = document.createElement('a'); a.href = pics[m.images[0]]; a.download = 'picture-' + (m.images[0] || 'datagram') + '.png'; document.body.appendChild(a); a.click(); a.remove(); });
      }
      btn('Copy prompt', function (b) { copy(m.picture.prompt, b); });
    } else btn('Copy', function (b) { copy(m.content, b); });
    if (m.role === 'assistant' && !m.picture && m.content && V.canSpeak) btn('Read aloud', function (b) {
      if (V.speaking()) { V.stopSpeaking(); b.textContent = 'Read aloud'; return; }
      b.textContent = 'Stop reading';
      V.speak(m.content, { voice: state.settings.voice, done: function () { b.textContent = 'Read aloud'; } });
      if (window.dgTrack) window.dgTrack('chat_read_aloud');
    });
    if (m.role === 'user') btn('Edit', function () { if (busy) return; el.input.value = m.content; (m.images || []).forEach(function (id, n) { if (pics[id]) pending.push({ name: 'picture ' + (n + 1), image: pics[id] }); }); renderFiles(); dropPictures(current.messages.slice(i)); current.messages.splice(i); save(); renderLog(); autosize(); el.input.focus(); });
    if (m.role === 'assistant' && i === current.messages.length - 1) btn(m.picture ? 'Make another' : 'Regenerate', function () { if (busy) return; var p = m.picture; if (p) { makePicture(p.prompt, p.model, p.shape); return; } dropPictures([m]); current.messages.splice(i); save(); renderLog(); ask(); });
    div.appendChild(tools);
    return div;
  }

  function toolsNode(list) {
    var ul = document.createElement('ul'); ul.className = 'chat-used muted small';
    list.forEach(function (t) {
      var li = document.createElement('li');
      if (t.failed) li.className = 'chat-used-failed';
      if (t.kind === 'tool') {
        li.textContent = (t.text || 'Used a tool') + (t.failed ? ' (failed)' : '');
      } else if (t.kind === 'page') {
        li.appendChild(document.createTextNode(t.failed ? 'Could not read ' : 'Read '));
        if (/^https?:\/\//i.test(t.text || '')) { var a = document.createElement('a'); a.href = t.text; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; a.textContent = t.title || t.text; li.appendChild(a); }
        else li.appendChild(document.createTextNode(t.title || t.text || 'a page'));
      } else {
        li.textContent = t.note || ((t.failed ? 'Web search failed: ' : 'Searched the web: ') + '“' + (t.text || '') + '”' + (t.n != null && !t.failed ? ' (' + t.n + ' results)' : ''));
      }
      ul.appendChild(li);
    });
    return ul;
  }

  // ---------- sending ----------
  function setBusy(on) {
    el.send.textContent = on ? 'Stop' : (picMode ? 'Create' : 'Send');
    el.send.classList.toggle('btn-ghost', on);
    el.send.type = on ? 'button' : 'submit';
  }
  el.send.addEventListener('click', function (ev) { if (busy) { ev.preventDefault(); busy.abort(); } });

  el.form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (busy) return;
    var text = el.input.value.trim();
    if (picMode) {
      if (!text) { notice('Describe the picture you want, then press Create.', 'warn'); return; }
      if (pending.length) { notice('Pictures are made from your description only. Remove the attachments, or switch off picture mode to send them to the chat model.', 'warn'); return; }
      if (!current) newConv();
      if (state.convs.indexOf(current) < 0) state.convs.push(current);
      current.messages.push({ role: 'user', content: text });
      if (current.messages.length === 1) current.title = ('Picture: ' + text).replace(/\s+/g, ' ').slice(0, 60);
      el.input.value = ''; autosize();
      save(); renderLog(); renderList();
      makePicture(text, el.imgModel.value, el.imgShape.value);
      return;
    }
    if (!text && !pending.length) return;
    if (!el.model.value) { notice('Choose a model first.', 'warn'); return; }
    var shots = pending.filter(function (f) { return f.image; });
    if (converting) { notice('Still preparing your pictures… send again in a moment.', 'info'); return; }
    if (shots.length > MAX_PICTURES) { notice('You can send up to ' + MAX_PICTURES + ' pictures per message. Remove ' + (shots.length - MAX_PICTURES) + ' (press × on it) and send again.', 'warn'); return; }
    if ((shots.length || convHasPictures(current)) && !canSee(el.model.value)) {
      notice(esc((modelById(el.model.value) || {}).label || 'This model') + ' can\'t see pictures. Choose a model marked "reads images"' + (shots.length ? ', or remove the pictures.' : ', or start a new chat.'), 'warn');
      return;
    }
    if (!current) newConv();
    var content = text;
    pending.forEach(function (f) { if (f.text != null) content += '\n\n```' + f.name + '\n' + f.text.replace(/```/g, '`​``') + '\n```'; });
    if (state.convs.indexOf(current) < 0) state.convs.push(current);
    var um = { role: 'user', content: content };
    if (shots.length) {
      um.images = shots.map(function (f) { var id = uid(); pics[id] = f.image; idb.put(id, f.image).catch(function () { notice('This browser won\'t store pictures, so they will be gone after you reload. The chat text is saved.', 'warn'); }); return id; });
    }
    current.messages.push(um);
    if (current.messages.length === 1) current.title = (text || pending[0].name).replace(/\s+/g, ' ').slice(0, 60);
    pending = []; renderFiles();
    el.input.value = ''; autosize();
    save(); renderLog(); renderList();
    ask();
  });

  function ask() {
    clearNotice();
    if (V.stopSpeaking) V.stopSpeaking();
    var conv = current;
    var model = el.model.value;
    var info = modelById(model) || { label: model };
    conv.model = model; conv.system = el.system.value.trim(); conv.updated = Date.now();
    state.settings.model = model; save();
    var msg = { role: 'assistant', content: '', thinking: '', meta: { label: info.label } };
    conv.messages.push(msg);
    renderLog();
    var node = el.log.lastElementChild;
    var body = node.querySelector('.chat-body');
    body.classList.add('chat-waiting');
    body.textContent = 'Thinking…';
    var thinkBox = null;
    var toolBox = null;
    var started = 0, firstAt = 0, frame = 0;
    // Follow the answer as it streams only until its top reaches the top of
    // the chat, then hold still so it can be read from the start. Scrolling by
    // hand stops the following.
    var follow = true, lastTop = el.log.scrollTop;
    var paint = function () {
      frame = 0;
      if (msg.tools && msg.tools.length) {
        var fresh = toolsNode(msg.tools);
        if (toolBox) node.replaceChild(fresh, toolBox); else node.insertBefore(fresh, body);
        toolBox = fresh;
      }
      if (msg.content) { body.classList.remove('chat-waiting'); body.innerHTML = md(msg.content); enhance(body); }
      if (msg.thinking && state.settings.showThinking) {
        if (!thinkBox) {
          var d = document.createElement('details'); d.className = 'chat-thinking'; d.open = !msg.content;
          var s = document.createElement('summary'); s.textContent = 'Thinking'; d.appendChild(s);
          thinkBox = document.createElement('div'); thinkBox.className = 'chat-thinking-body'; d.appendChild(thinkBox);
          node.insertBefore(d, body);
        }
        thinkBox.textContent = msg.thinking;
      }
      if (follow && Math.abs(el.log.scrollTop - lastTop) > 4) follow = false; // moved by hand
      if (follow) { el.log.scrollTop = Math.min(el.log.scrollHeight, topInLog(node)); lastTop = el.log.scrollTop; }
    };
    var schedule = function () { if (!frame) frame = requestAnimationFrame(paint); };

    busy = new AbortController();
    setBusy(true);
    started = performance.now();
    // Pictures add up: every message re-sends the conversation. Newest pictures
    // first, older ones only while the request stays under PICTURE_BUDGET
    // (the server takes 9 MB); the rest become a short note (2026-11-26).
    var budget = PICTURE_BUDGET;
    var keep = {};
    conv.messages.slice(0, -1).slice().reverse().forEach(function (m, i) {
      if (m.role !== 'user' || !m.images) return;
      // The message being sent now always keeps its pictures; older ones fit the budget.
      m.images.forEach(function (id) { var d = pics[id]; if (d && (i === 0 || d.length <= budget)) { keep[id] = true; budget -= d.length; } });
    });
    var history = conv.messages.slice(0, -1).filter(function (m) { return !m.error || m.content; }).map(function (m) {
      if (m.picture) return { role: 'assistant', content: '(I made a picture of: ' + m.picture.prompt + ')' };
      if (m.role !== 'user' || !m.images || !m.images.length) return { role: m.role, content: m.content };
      var parts = [];
      var lost = 0, skipped = 0;
      // At most MAX_PICTURES per message (older chats could hold more before 2026-11-26).
      m.images.forEach(function (id) {
        if (!pics[id]) lost++;                                            // gone from this browser
        else if (!keep[id] || parts.length >= MAX_PICTURES) skipped++;    // over the budget: not re-sent
        else parts.push({ type: 'image_url', image_url: { url: pics[id] } });
      });
      var t = m.content + (lost ? (m.content ? '\n\n' : '') + '(' + lost + ' earlier picture(s) are no longer available.)' : '')
        + (skipped ? ((m.content || lost) ? '\n\n' : '') + '(' + skipped + ' picture(s) shared here earlier are not re-sent, to keep the chat fast.)' : '');
      if (!parts.length) return { role: 'user', content: t };
      if (t) parts.unshift({ type: 'text', text: t });
      return { role: 'user', content: parts };
    });
    fetch('/chat/ai/complete', {
      method: 'POST', credentials: 'same-origin', signal: busy.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model, messages: history, system: conv.system, temperature: state.settings.temperature, max_tokens: state.settings.max_tokens, web: !!(webInfo && el.web.checked && !el.web.disabled), tools: state.settings.tools !== false }),
    }).then(function (res) {
      if (!res.ok || !res.body) {
        return res.json().catch(function () { return {}; }).then(function (j) {
          if (res.status === 401) { signedOut(); throw new Error('quiet'); }
          var m = esc(j.error || (res.status === 413 ? 'This chat has grown too large to send (pictures and attachments add up). Start a new chat; you can paste a summary of this one.' : 'The model could not answer right now.'));
          if (j.code === 'insufficient_quota') m += ' <a href="/account/api">Add credit</a> to start chatting.';
          msg.error = m;
          throw new Error('quiet');
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      var pump = function () {
        return reader.read().then(function (r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split('\n'); buf = lines.pop();
          lines.forEach(function (line) {
            line = line.trim();
            if (line.indexOf('data: ') !== 0) return;
            var data = line.slice(6);
            if (data === '[DONE]') return;
            var j; try { j = JSON.parse(data); } catch (e) { return; }
            if (j.dg && j.dg.tool) {
              if (j.dg.tool.running) { if (!msg.content) body.textContent = j.dg.tool.kind === 'page' ? 'Reading the page…' : j.dg.tool.kind === 'search' ? 'Searching the web…' : 'Using a tool…'; return; }
              (msg.tools = msg.tools || []).push(j.dg.tool); if (!msg.content) body.textContent = 'Thinking…'; schedule(); return;
            }
            if (j.dg && j.dg.gap) { if (msg.content && !/\n\n$/.test(msg.content)) msg.content += '\n\n'; return; }
            if (j.dg && j.dg.error) { msg.error = esc(j.dg.error); return; }
            if (j.dg) {
              msg.meta.web = j.dg.web_cost_text || '';
              msg.meta.finish = j.dg.finish || ''; msg.meta.full = !!j.dg.full;
              msg.meta.in = j.dg.prompt_tokens; msg.meta.out = j.dg.completion_tokens; msg.meta.cost = j.dg.cost_text;
              setBalance(j.dg.balance);
              return;
            }
            var d = j.choices && j.choices[0] && j.choices[0].delta;
            if (!d) return;
            if (!firstAt && (d.content || d.reasoning || d.reasoning_content)) firstAt = performance.now();
            if (d.reasoning || d.reasoning_content) msg.thinking += d.reasoning || d.reasoning_content;
            if (d.content) msg.content += d.content;
            schedule();
          });
          return pump();
        });
      };
      return pump();
    }).catch(function (e) {
      if (e && e.name === 'AbortError') msg.meta.stopped = true;
      else if (e && e.message !== 'quiet' && !msg.error) msg.error = 'Connection lost. Check your network and press Regenerate.';
    }).then(function () {
      busy = null; setBusy(false);
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      if (firstAt && msg.meta.out) msg.meta.tps = Math.round(msg.meta.out / Math.max(0.1, (performance.now() - firstAt) / 1000));
      if (!msg.content && !msg.error) msg.error = msg.meta.stopped ? 'Stopped.' : (msg.meta.full ? 'This chat is now longer than the model can hold in mind at once. Start a new chat (you can paste a short summary of this one), or attach less.' : msg.meta.finish === 'length' ? (msg.thinking ? 'The model used the whole answer length on thinking. Raise "Longest answer" in Settings and press Regenerate.' : 'The answer reached the "Longest answer" limit in Settings. Raise it and press Regenerate.') : msg.thinking ? 'The model thought it over but stopped without answering. Press Regenerate to try again, or choose another model.' : 'No answer came back. Press Regenerate to try again.');
      else if (msg.meta.stopped) msg.meta.label += ' (stopped)';
      conv.updated = Date.now();
      save();
      if (current === conv && state.settings.readAloud && V.canSpeak && msg.content && !msg.error && !msg.meta.stopped) V.speak(msg.content, { voice: state.settings.voice });
      if (current === conv) {
        var handMoved = !follow || Math.abs(el.log.scrollTop - lastTop) > 4;
        renderLog(handMoved ? el.log.scrollTop : 'answer');
      }
      renderList();
    });
  }

  // ---------- pictures from a description ----------
  function imageById(id) { return imageInfo.filter(function (m) { return m.id === id; })[0]; }
  function fillImages() {
    el.mode.hidden = !imageInfo.length;
    var starter = el.starters.querySelector('[data-start=picture]');
    if (starter) starter.hidden = !imageInfo.length;
    el.imgModel.innerHTML = '';
    imageInfo.forEach(function (m) { var o = document.createElement('option'); o.value = m.id; o.textContent = m.label + ' · ' + m.price + (m.note ? ' · ' + m.note : ''); el.imgModel.appendChild(o); });
    var want = imageById(state.settings.imageModel) ? state.settings.imageModel : ((imageInfo.filter(function (m) { return m.default; })[0] || imageInfo[0] || {}).id);
    if (want) el.imgModel.value = want;
    if (state.settings.imageShape) el.imgShape.value = state.settings.imageShape;
    showImageNote();
    if (!imageInfo.length && picMode) setPicMode(false);
  }
  // "Try this prompt" on the examples page (/ai-pictures, public/js/picture-examples.js)
  // leaves the example in localStorage, even across sign-up. Fill it in, in
  // picture mode, for the person to press Create (nothing is made or charged
  // until they do). Kept for 1 hour.
  function takeTriedExample() {
    var t = null;
    try { t = JSON.parse(localStorage.getItem('dg_try_picture') || 'null'); localStorage.removeItem('dg_try_picture'); } catch (e) { t = null; }
    if (!t || !imageInfo.length || typeof t.prompt !== 'string' || Date.now() - (t.at || 0) > 3600000) return;
    setPicMode(true);
    if (imageById(t.model)) el.imgModel.value = t.model;
    if (/^(square|wide|tall)$/.test(t.shape)) el.imgShape.value = t.shape;
    showImageNote();
    el.input.value = t.prompt.slice(0, 2000);
    autosize();
    el.input.focus();
    notice('Example prompt filled in. Change anything you like, then press Create.', 'info');
  }
  function showImageNote() { var m = imageById(el.imgModel.value); el.imgNote.textContent = picMode && m ? m.label + ': ' + m.price + ' per picture, from your credit. Pictures are kept only in this browser.' : ''; }
  function setPicMode(on) {
    picMode = !!on;
    el.mode.querySelectorAll('.chat-mode-btn').forEach(function (b) {
      var me = (b.getAttribute('data-mode') === 'picture') === picMode;
      b.classList.toggle('chat-mode-on', me); b.setAttribute('aria-pressed', String(me));
    });
    el.imgShape.hidden = !picMode;
    app.classList.toggle('chat-picture-mode', picMode);
    showWeb(); showPrice(); showImageNote();
    if (!el.picker.hidden) renderPicker();
    el.input.placeholder = picMode ? 'Describe the picture you want' : 'Message';
    if (!busy) el.send.textContent = picMode ? 'Create' : 'Send';
  }
  el.mode.querySelectorAll('.chat-mode-btn').forEach(function (b) {
    b.addEventListener('click', function () { setPicMode(b.getAttribute('data-mode') === 'picture'); el.input.focus(); });
  });
  el.imgModel.addEventListener('change', function () { state.settings.imageModel = el.imgModel.value; save(); showImageNote(); showModelName(); });
  el.imgShape.addEventListener('change', function () { state.settings.imageShape = el.imgShape.value; save(); });

  function makePicture(prompt, model, shape) {
    clearNotice();
    var conv = current;
    var info = imageById(model) || { label: model };
    conv.updated = Date.now();
    var msg = { role: 'assistant', content: '', picture: { prompt: prompt, model: model, shape: shape }, meta: { label: info.label } };
    conv.messages.push(msg);
    renderLog();
    var body = el.log.lastElementChild.querySelector('.chat-body');
    body.classList.add('chat-waiting');
    body.textContent = model === 'qwen-image' ? 'Creating the picture… (about a minute)' : 'Creating the picture…';
    busy = new AbortController();
    setBusy(true);
    fetch('/chat/ai/image', {
      method: 'POST', credentials: 'same-origin', signal: busy.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt, model: model, shape: shape }),
    }).then(function (res) {
      if (res.status === 401) { signedOut(); throw new Error('quiet'); }
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (j.balance) setBalance(j.balance);
        if (!res.ok || !j.image) {
          var m = esc(j.error || 'The picture could not be made right now.');
          if (j.code === 'insufficient_quota') m += ' <a href="/account/api">Add credit</a>.';
          msg.error = m;
          return;
        }
        var id = uid();
        pics[id] = j.image;
        idb.put(id, j.image).catch(function () { notice('This browser won\'t store pictures, so this one will be gone after you reload. Use Download to keep it.', 'warn'); });
        msg.images = [id];
        msg.meta.cost = j.cost_text; msg.meta.secs = j.seconds;
      });
    }).catch(function (e) {
      if (e && e.name === 'AbortError') msg.error = 'Stopped.';
      else if (e && e.message !== 'quiet') msg.error = 'Connection lost. Check your network and press Make another.';
    }).then(function () {
      busy = null; setBusy(false);
      conv.updated = Date.now();
      save();
      if (current === conv) renderLog();
      renderList();
    });
  }

  // ---------- attachments ----------
  function renderFiles() {
    el.files.innerHTML = '';
    pending.forEach(function (f, i) {
      var chip = document.createElement('span'); chip.className = 'chat-file';
      if (f.image) { chip.className += ' chat-file-pic'; var th = document.createElement('img'); th.src = f.image; th.alt = ''; chip.appendChild(th); chip.appendChild(document.createTextNode(f.name)); } else chip.textContent = f.name + ' (' + Math.ceil(f.text.length / 1024) + ' KB)';
      var x = document.createElement('button'); x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', 'Remove ' + f.name);
      x.addEventListener('click', function () { pending.splice(i, 1); renderFiles(); });
      chip.appendChild(x); el.files.appendChild(chip);
    });
  }
  el.file.addEventListener('change', function () {
    Array.prototype.forEach.call(el.file.files, function (f) {
      if (/^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(f.name)) { addPicture(f); return; }
      if (/\.(pdf|docx|doc|xlsx|xls|pptx)$/i.test(f.name) || /pdf|officedocument|msword/.test(f.type)) { addDocument(f); return; }
      if (f.size > MAX_FILE) { notice(esc(f.name) + ' is too big (2 MB per file).', 'warn'); return; }
      var r = new FileReader();
      r.onload = function () {
        var t = String(r.result || '');
        if (/\u0000/.test(t.slice(0, 4096))) { notice(esc(f.name) + ' looks like a binary file. Attach pictures or text files (code, Markdown, CSV, JSON, logs). For Excel, save as CSV.', 'warn'); return; }
        pending.push({ name: f.name, text: t }); renderFiles();
      };
      r.readAsText(f);
    });
    el.file.value = '';
  });

  // Paste or drop pictures straight into the message box.
  el.input.addEventListener('paste', function (ev) {
    var items = (ev.clipboardData && ev.clipboardData.files) || [];
    var got = false;
    Array.prototype.forEach.call(items, function (f) { if (/^image\//.test(f.type)) { addPicture(f); got = true; } });
    if (got && !(ev.clipboardData.getData('text') || '').trim()) ev.preventDefault();
  });
  el.form.addEventListener('dragover', function (ev) { if (ev.dataTransfer && Array.prototype.indexOf.call(ev.dataTransfer.types || [], 'Files') >= 0) { ev.preventDefault(); el.form.classList.add('chat-drop'); } });
  el.form.addEventListener('dragleave', function () { el.form.classList.remove('chat-drop'); });
  el.form.addEventListener('drop', function (ev) {
    if (!ev.dataTransfer || !ev.dataTransfer.files.length) return;
    ev.preventDefault(); el.form.classList.remove('chat-drop');
    var dt = new DataTransfer();
    Array.prototype.forEach.call(ev.dataTransfer.files, function (f) { dt.items.add(f); });
    el.file.files = dt.files; el.file.dispatchEvent(new Event('change'));
  });

  // ---------- composer ----------
  function autosize() { el.input.style.height = 'auto'; el.input.style.height = Math.min(240, el.input.scrollHeight) + 'px'; }
  el.input.addEventListener('input', autosize);
  el.input.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); el.form.requestSubmit ? el.form.requestSubmit() : el.form.dispatchEvent(new Event('submit')); }
  });

  // ---------- settings ----------
  function showSettings() {
    el.temp.value = state.settings.temperature; el.tempVal.textContent = '(' + Number(state.settings.temperature).toFixed(1) + ')';
    el.max.value = state.settings.max_tokens; el.showThinking.checked = !!state.settings.showThinking;
    el.tools.checked = state.settings.tools !== false;
    if (V.canSpeak) { el.voiceSet.hidden = false; el.readAloud.checked = !!state.settings.readAloud; fillVoices(); }
  }
  function fillVoices() {
    var list = V.voices(), best = V.bestVoice(state.settings.voice);
    el.voice.innerHTML = '';
    var lang = (navigator.language || 'en').split('-')[0];
    list.filter(function (x) { return !lang || (x.lang || '').toLowerCase().indexOf(lang) === 0; }).concat(list.filter(function (x) { return lang && (x.lang || '').toLowerCase().indexOf(lang) !== 0; }))
      .forEach(function (x) { var o = document.createElement('option'); o.value = x.name; o.textContent = x.name + ' (' + x.lang + ')'; if (best && best.name === x.name) o.selected = true; el.voice.appendChild(o); });
    el.voice.disabled = !list.length;
  }
  if (V.onVoices) V.onVoices(function () { if (!el.voiceSet.hidden) fillVoices(); });
  el.readAloud.addEventListener('change', function () { state.settings.readAloud = el.readAloud.checked; if (!el.readAloud.checked) V.stopSpeaking(); save(); });
  el.voice.addEventListener('change', function () { state.settings.voice = el.voice.value; save(); V.speak('This is how answers will sound.', { voice: el.voice.value }); });

  // ---------- voice typing (2026-12-08) ----------
  function micState(on) {
    el.mic.classList.toggle('chat-mic-on', on);
    el.mic.setAttribute('aria-pressed', String(on));
    el.mic.title = on ? 'Stop and turn into text' : 'Voice typing: tap, talk, tap again';
    if (!on) el.micTime.textContent = '';
  }
  function stopMic() {
    if (!recording) return;
    var r = recording; recording = null; micState(false);
    el.mic.disabled = true; el.micTime.textContent = '…';
    r.stop().then(function (pcm) {
      if (!pcm || pcm.byteLength < 16000) return null;
      return fetch('/chat/ai/transcribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' }, body: pcm })
        .then(function (res) { return res.json().then(function (j) { if (!res.ok) throw new Error(j.error || 'Voice typing failed. Please try again.'); return j; }); });
    }).then(function (j) {
      if (!j) return;
      if (!j.text) { notice('No words were heard. Check the microphone and try again.', 'warn'); return; }
      var v = el.input.value, a = el.input.selectionStart != null ? el.input.selectionStart : v.length, b2 = el.input.selectionEnd != null ? el.input.selectionEnd : v.length;
      var pre = v.slice(0, a), ins = (pre && !/\s$/.test(pre) ? ' ' : '') + j.text;
      el.input.value = pre + ins + v.slice(b2); autosize(); el.input.focus();
      var pos = (pre + ins).length; el.input.setSelectionRange(pos, pos);
    }).catch(function (e) { notice(esc(e && e.message ? e.message : 'Voice typing failed. Please try again.'), 'warn'); })
      .then(function () { el.mic.disabled = false; el.micTime.textContent = ''; });
  }
  el.mic.addEventListener('click', function () {
    if (recording) { stopMic(); return; }
    clearNotice();
    if (V.stopSpeaking) V.stopSpeaking();
    recording = V.record(function (ms) { var s2 = Math.floor(ms / 1000); el.micTime.textContent = Math.floor(s2 / 60) + ':' + ('0' + (s2 % 60)).slice(-2); }, stopMic);
    micState(true);
    recording.ready.catch(function (e) {
      recording = null; micState(false);
      notice(e && e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.' : 'Could not start the microphone on this device.', 'warn');
    });
  });
  el.settingsBtn.addEventListener('click', function () { togglePop(el.settings, el.settingsBtn); });
  el.temp.addEventListener('input', function () { state.settings.temperature = Number(el.temp.value); el.tempVal.textContent = '(' + Number(el.temp.value).toFixed(1) + ')'; save(); });
  el.max.addEventListener('change', function () { state.settings.max_tokens = Math.min(32768, Math.max(256, Number(el.max.value) || 4096)); el.max.value = state.settings.max_tokens; save(); });
  el.tools.addEventListener('change', function () { state.settings.tools = el.tools.checked; save(); showCaps(); });
  el.clearAll.addEventListener('click', clearAll);
  el.web.addEventListener('change', function () { state.settings.web = el.web.checked; save(); showWeb(); showCaps(); if (window.dgTrack) { if (el.web.checked) window.dgTrack('chat_web_on'); else window.dgTrack('chat_web_off'); } });
  el.compareBtn.addEventListener('click', function () { el.compare.hidden = !el.compare.hidden; el.compareBtn.setAttribute('aria-expanded', String(!el.compare.hidden)); if (!el.compare.hidden) fillCompare(); });
  el.showThinking.addEventListener('change', function () { state.settings.showThinking = el.showThinking.checked; save(); renderLog(); });
  el.system.addEventListener('change', function () { if (current) { current.system = el.system.value.trim(); save(); } });
  el.model.addEventListener('change', function () {
    if ((convHasPictures(current) || pending.some(function (f) { return f.image; })) && !canSee(el.model.value)) notice(esc((modelById(el.model.value) || {}).label || 'This model') + ' can\'t see pictures, so it can\'t continue this chat. Choose a model marked "reads images".', 'warn');
    else clearNotice();
    showPrice(); state.settings.model = el.model.value; if (current) current.model = el.model.value; save(); });

  // ---------- sidebar ----------
  function closeSide() { app.classList.remove('chat-side-shown'); }
  el.sideOpen.addEventListener('click', function () { app.classList.add('chat-side-shown'); });
  el.sideClose.addEventListener('click', closeSide);
  el.newBtn.addEventListener('click', function () { if (!busy) { newConv(); closeSide(); } });
  el.search.addEventListener('input', renderList);

  // ---------- new-chat starters and the phone ＋ menu (2026-12-02) ----------
  var STARTS = { write: 'Help me write ', code: 'Help me with this code:\n\n' };
  el.starters.addEventListener('click', function (ev) {
    var b = ev.target.closest('[data-start]');
    if (!b) return;
    var k = b.getAttribute('data-start');
    if (k === 'file') { setPicMode(false); el.file.click(); return; }
    if (k === 'picture') { setPicMode(true); el.input.focus(); return; }
    setPicMode(false);
    if (!el.input.value.trim()) { el.input.value = STARTS[k] || ''; autosize(); }
    el.input.focus();
    el.input.setSelectionRange(el.input.value.length, el.input.value.length);
  });
  el.plus.addEventListener('click', function () {
    var open = !el.form.classList.contains('chat-extras-open');
    el.form.classList.toggle('chat-extras-open', open);
    el.plus.setAttribute('aria-expanded', String(open));
  });

  // ---------- start ----------
  showSettings();
  refreshState().then(newConv);
  if (app.dataset.existing) notice('This email already had a Datagram account (' + esc(app.dataset.existing) + '), so you are signed in to it. No new account was made.', 'info');
  if (app.dataset.welcome) notice('Welcome, ' + esc(app.dataset.name) + '! Your account is ready and your free credit is in. Pick a model and ask anything.', 'ok');
})();
