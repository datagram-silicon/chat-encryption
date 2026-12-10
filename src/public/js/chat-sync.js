// End-to-end encrypted sync for AI Chat (2026-12-08). Server side and the
// design notes: src/utils/chatSync.js. Everything is encrypted here, in the
// browser, before it leaves; the server only ever stores ciphertext.
//
//   vault key (DEK)  32 random bytes, made once at set-up. Stored on the
//                    server only wrapped: by a passkey's PRF secret (HKDF) and
//                    by the recovery code (PBKDF2). On this device it is kept
//                    in IndexedDB only as non-extractable derived keys.
//   items            each chat, each picture and the settings: AES-256-GCM,
//                    with the vault id and item id as associated data. Item ids
//                    are HMAC-SHA256(id key, kind + ':' + local id).
//
// ai-chat.js hands over hooks (state access, apply/remove, pictures, render);
// this file never touches its DOM except the side note and its own panel.
(function () {
  'use strict';
  if (!window.crypto || !crypto.subtle || !window.indexedDB) return;
  var te = new TextEncoder(), td = new TextDecoder();
  var subtle = crypto.subtle;
  var RP = location.hostname.replace(/^www\./, '');

  // ---------- bytes ----------
  function b64(buf) {
    var u = new Uint8Array(buf), s = '';
    for (var i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(s) {
    var bin = atob(s), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  function unb64url(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return unb64(s); }
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
  function rand(n) { return crypto.getRandomValues(new Uint8Array(n)); }
  function cat() { var n = 0, i, parts = arguments; for (i = 0; i < parts.length; i++) n += parts[i].length; var out = new Uint8Array(n), o = 0; for (i = 0; i < parts.length; i++) { out.set(parts[i], o); o += parts[i].length; } return out; }
  // Fast non-crypto hash of plaintext (change detection only; never leaves the browser).
  function hash(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0, ch; i < str.length; i++) { ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
  }

  // ---------- recovery code: 32 Crockford base32 characters (160 bits), shown in groups of 4 ----------
  var ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  function newRecoveryCode() {
    var r = rand(20), bits = 0, val = 0, out = '';
    for (var i = 0; i < r.length; i++) { val = (val << 8) | r[i]; bits += 8; while (bits >= 5) { out += ALPHA[(val >>> (bits - 5)) & 31]; bits -= 5; } }
    return out.match(/.{4}/g).join('-');
  }
  function normCode(s) { return String(s || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V'); }

  // ---------- keys ----------
  var PRF_INPUT = null;
  function prfInput() { return PRF_INPUT || (PRF_INPUT = subtle.digest('SHA-256', te.encode('datagram.net AI Chat vault v1'))); }
  function aesFrom(base, salt, info, usages) {
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: te.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, usages);
  }
  function kekFromPrf(prf, salt) {
    return subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']).then(function (base) { return aesFrom(base, salt, 'dg-chat-kek-v1', ['encrypt', 'decrypt']); });
  }
  function kekFromCode(code, salt) {
    return subtle.importKey('raw', te.encode(normCode(code)), 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: 210000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  function wrap(kek, dek, vaultId) {
    var iv = rand(12);
    return subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: te.encode('dg-chat-wrap-v1|' + vaultId) }, kek, dek).then(function (ct) { return b64(cat(iv, new Uint8Array(ct))); });
  }
  function unwrap(kek, wrapped, vaultId) {
    var u = unb64(wrapped);
    return subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12), additionalData: te.encode('dg-chat-wrap-v1|' + vaultId) }, kek, u.subarray(12)).then(function (b) { return new Uint8Array(b); });
  }
  // The working keys, derived from the DEK. Non-extractable, so they can be kept in IndexedDB.
  function workKeys(dek) {
    return subtle.importKey('raw', dek, 'HKDF', false, ['deriveKey']).then(function (base) {
      var salt = new Uint8Array(32);
      return Promise.all([
        aesFrom(base, salt, 'dg-chat-enc-v1', ['encrypt', 'decrypt']),
        subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: te.encode('dg-chat-id-v1') }, base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
      ]);
    }).then(function (k) { return { enc: k[0], ids: k[1] }; });
  }

  // ---------- passkey PRF ----------
  function prfSupported() {
    if (!window.PublicKeyCredential || !navigator.credentials) return Promise.resolve(false);
    if (PublicKeyCredential.getClientCapabilities) {
      return PublicKeyCredential.getClientCapabilities().then(function (c) { return c['extension:prf'] !== false; }, function () { return true; });
    }
    return Promise.resolve(true); // unknown: try it
  }
  // Ask a passkey (one of credIds) for its PRF secret. Resolves {credId, prf} or {credId, prf: null} if it can't.
  function askPasskey(credIds) {
    return prfInput().then(function (input) {
      return navigator.credentials.get({ publicKey: {
        challenge: rand(32), rpId: RP, userVerification: 'required', timeout: 120000,
        allowCredentials: credIds.map(function (id) { return { type: 'public-key', id: unb64url(id) }; }),
        extensions: { prf: { eval: { first: input } } },
      } });
    }).then(function (cred) {
      var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
      var out = ext && ext.prf && ext.prf.results && ext.prf.results.first;
      return { credId: cred.id, prf: out ? new Uint8Array(out) : null };
    });
  }

  // ---------- local key store (IndexedDB) ----------
  var kdb = (function () {
    var opening = null;
    function open() {
      return opening || (opening = new Promise(function (ok, fail) {
        var r = indexedDB.open('dgchat-vault', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('k'); };
        r.onsuccess = function () { ok(r.result); };
        r.onerror = function () { fail(r.error); };
      }));
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (ok, fail) {
          var t = db.transaction('k', mode), req = fn(t.objectStore('k'));
          t.oncomplete = function () { ok(req && req.result); };
          t.onerror = function () { fail(t.error); };
        });
      });
    }
    return {
      get: function (k) { return run('readonly', function (s) { return s.get(k); }); },
      put: function (k, v) { return run('readwrite', function (s) { return s.put(v, k); }); },
      del: function (k) { return run('readwrite', function (s) { return s.delete(k); }); },
    };
  })();

  // ---------- server ----------
  function api(method, path, body) {
    return fetch('/chat/ai/sync' + path, {
      method: method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('Sync error ' + r.status)); e.status = r.status; e.code = j.code; throw e; }
        return j;
      });
    });
  }

  // =====================================================================
  window.DGChatSync = function (hooks) {
    var uid = hooks.uid;
    var KEYS = 'u:' + uid, META = 'dgchat-sync:v1:' + uid;
    var keys = null;           // { vault, enc, ids } once unlocked
    var dek = null;            // raw vault key: only in memory, only after an unlock or set-up in this tab
    var info = null;           // last GET /vault
    var meta = loadMeta();
    var idCache = {};
    var running = null, again = false, timer = null, failures = 0, loops = 0;
    var note = document.getElementById('chat-sync-note');
    var panel = document.getElementById('chat-sync-panel');

    function loadMeta() { try { var m = JSON.parse(localStorage.getItem(META) || 'null'); if (m && m.items) return m; } catch (e) { /* ignore */ } return { vault: '', since: 0, items: {} }; }
    function saveMeta() { try { localStorage.setItem(META, JSON.stringify(meta)); } catch (e) { /* full: next run re-pulls */ } }
    function resetMeta(vault) { meta = { vault: vault || '', since: 0, items: {} }; saveMeta(); }

    function itemId(kind, localId) {
      var k = kind + ':' + localId;
      if (idCache[k]) return Promise.resolve(idCache[k]);
      return subtle.sign('HMAC', keys.ids, te.encode(k)).then(function (s) { return (idCache[k] = hex(s)); });
    }
    function seal(id, obj, gzip) {
      var iv = rand(12), raw = te.encode(JSON.stringify(obj));
      var packed = gzip && window.CompressionStream
        ? new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then(function (b) { return { flag: 2, b: new Uint8Array(b) }; })
        : Promise.resolve({ flag: 1, b: raw });
      return packed.then(function (p) {
        return subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: te.encode('dg-chat-item-v1|' + keys.vault + '|' + id) }, keys.enc, p.b)
          .then(function (ct) { return b64(cat(new Uint8Array([1, p.flag]), iv, new Uint8Array(ct))); });
      });
    }
    function open(id, data) {
      var u = unb64(data);
      if (u[0] !== 1) return Promise.reject(new Error('unknown item version'));
      return subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(2, 14), additionalData: te.encode('dg-chat-item-v1|' + keys.vault + '|' + id) }, keys.enc, u.subarray(14)).then(function (pt) {
        if (u[1] !== 2) return pt;
        return new Response(new Blob([pt]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      }).then(function (b) { return JSON.parse(td.decode(b)); });
    }

    // ---------- what this device has ----------
    // Returns [{id, kind, localId, json, h}] for chats + settings, and the picture ids chats refer to.
    function localItems() {
      var convs = hooks.convs().filter(function (c) { return c.messages && c.messages.length; });
      var picIds = {};
      convs.forEach(function (c) { c.messages.forEach(function (m) { (m.images || []).forEach(function (p) { picIds[p] = true; }); }); });
      var list = convs.map(function (c) { var j = JSON.stringify(c); return { kind: 'conv', localId: c.id, value: c, h: hash(j) }; });
      var st = hooks.settings(); list.push({ kind: 'set', localId: 'settings', value: st, h: hash(JSON.stringify(st)) });
      Object.keys(picIds).forEach(function (p) { list.push({ kind: 'pic', localId: p, h: 'pic' }); });
      return Promise.all(list.map(function (it) { return itemId(it.kind, it.localId).then(function (id) { it.id = id; return it; }); }));
    }

    // ---------- one sync pass: pull, then push ----------
    function pull() {
      return api('GET', '/items?since=' + meta.since).then(function (r) {
        if (r.vault !== keys.vault) { var ve = new Error('vault changed'); ve.code = 'vault_changed'; throw ve; }
        return localItems().then(function (mine) {
          var byId = {}; mine.forEach(function (it) { byId[it.id] = it; });
          return r.items.reduce(function (p, item) {
            return p.then(function () { return applyOne(item, byId[item.id]); });
          }, Promise.resolve()).then(function () {
            if (r.items.length) hooks.flush();
            meta.since = r.rev; saveMeta();
            if (r.more) return pull();
          });
        });
      });
    }
    function applyOne(item, local) {
      var known = meta.items[item.id];
      if (known && known.rev >= item.rev) return Promise.resolve(); // our own upload, or already seen
      // Changed here since the last sync? Settings never synced before always take the synced copy.
      var dirty = local && local.kind !== 'pic' && (known ? known.h !== local.h : local.kind === 'conv');
      if (!item.data) { // deleted elsewhere
        if (local && dirty) { meta.items[item.id] = { rev: item.rev, h: 'gone' }; return Promise.resolve(); } // changed here: keep it, it goes back up
        delete meta.items[item.id];
        if (local && local.kind === 'conv') hooks.removeConv(local.localId);
        return Promise.resolve();
      }
      return open(item.id, item.data).then(function (o) {
        if (o.k === 'pic') {
          meta.items[item.id] = { rev: item.rev, h: 'pic' };
          return hooks.putPic(o.id, o.v);
        }
        var j = JSON.stringify(o.v), h = hash(j);
        if (dirty && local.h !== h) {
          var keepLocal = o.k === 'conv' ? resolveConflict(local.value, o.v) : true;
          meta.items[item.id] = { rev: item.rev, h: h };
          if (keepLocal) return;
        }
        meta.items[item.id] = { rev: item.rev, h: h };
        if (o.k === 'conv') hooks.applyConv(o.v);
        else if (o.k === 'set') hooks.applySettings(o.v);
      }, function () {
        // Can't open it (damaged, or from a newer version): leave it alone, never delete it.
        meta.items[item.id] = { rev: item.rev, h: 'bad' };
      });
    }
    // Both sides changed one chat. Returns true to keep the local copy as the chat.
    function resolveConflict(mine, theirs) {
      var a = mine.messages.map(function (m) { return JSON.stringify(m); }), b = theirs.messages.map(function (m) { return JSON.stringify(m); });
      var prefix = function (x, y) { return x.length <= y.length && x.every(function (v, i) { return v === y[i]; }); };
      if (prefix(b, a)) return true;            // ours just has more
      if (prefix(a, b)) return false;           // theirs just has more
      // Truly different: theirs takes the chat, ours is kept as a copy.
      var copy = JSON.parse(JSON.stringify(mine));
      copy.id = hooks.newId(); copy.title = (mine.title || 'Chat') + ' (this device)'; copy.updated = Date.now();
      hooks.addConv(copy);
      return false;
    }
    function push() {
      return localItems().then(function (mine) {
        var ids = {}; mine.forEach(function (it) { ids[it.id] = true; });
        var work = mine.filter(function (it) {
          var k = meta.items[it.id];
          return it.kind === 'pic' ? !k : (!k || k.h !== it.h);
        });
        // Gone from this device (deleted here): tell the others. Unreadable items are never deleted.
        Object.keys(meta.items).forEach(function (id) { if (!ids[id] && meta.items[id].h !== 'bad') work.push({ id: id, gone: true }); });
        return work.reduce(function (p, it) { return p.then(function () { return pushOne(it); }); }, Promise.resolve());
      });
    }
    function pushOne(it) {
      var known = meta.items[it.id];
      var body = it.gone ? Promise.resolve(null)
        : it.kind === 'pic' ? hooks.getPic(it.localId).then(function (v) { return v ? seal(it.id, { k: 'pic', id: it.localId, v: v }, false) : undefined; })
        : seal(it.id, { k: it.kind, v: it.value }, true);
      return body.then(function (data) {
        if (data === undefined) return; // picture not on this device
        return api('PUT', '/items/' + it.id, { vault: keys.vault, base: known ? known.rev : 0, data: data }).then(function (r) {
          if (it.gone) delete meta.items[it.id]; else meta.items[it.id] = { rev: r.rev, h: it.h };
          saveMeta();
        }, function (e) {
          if (e.code === 'conflict') { again = true; return; }
          if (e.code === 'too_big') { meta.items[it.id] = { rev: known ? known.rev : 0, h: it.h, big: true }; hooks.notice('One item was too big to sync and stays only on this device.', 'warn'); return; }
          throw e;
        });
      });
    }
    function run() {
      if (!keys) return Promise.resolve();
      if (running) { again = true; return running; }
      if (hooks.busy()) { schedule(3000); return Promise.resolve(); }
      again = false;
      showNote('syncing');
      running = pull().then(push).then(function () {
        failures = 0; showNote('on');
      }, function (e) {
        failures++;
        if (e.status === 401) { showNote('signed-out'); return; }
        if (e.status === 404 || e.code === 'vault_changed') { failures = 0; lockHere(); refreshInfo().then(function (j) { showNote(j.vault ? 'locked' : (j.allowed ? 'off' : 'none')); }); return; }
        if (e.code === 'quota') hooks.notice(hooks.esc(e.message), 'warn');
        showNote('error');
      }).then(function () {
        running = null;
        if (again && failures < 3 && ++loops < 6) return run();
        loops = 0;
        if (failures) schedule(Math.min(300000, 15000 * failures));
      });
      return running;
    }
    function schedule(ms) { clearTimeout(timer); timer = setTimeout(run, ms); }

    // ---------- unlock / lock ----------
    function useDek(raw, vaultId) {
      dek = raw;
      return workKeys(raw).then(function (k) {
        keys = { vault: vaultId, enc: k.enc, ids: k.ids }; idCache = {};
        if (meta.vault !== vaultId) resetMeta(vaultId);
        return kdb.put(KEYS, keys);
      });
    }
    function lockHere() {
      keys = null; dek = null; idCache = {};
      resetMeta('');
      kdb.del(KEYS).catch(function () {});
      showNote('locked');
    }
    function unlockWithPasskey() {
      var v = info.vault;
      var bound = v.keys.filter(function (k) { return k.kind === 'passkey' && !k.gone; });
      return askPasskey(bound.map(function (k) { return k.cred_id; })).then(function (r) {
        var k = bound.filter(function (x) { return x.cred_id === r.credId; })[0];
        if (!k) throw new Error('That passkey is not set up to unlock your chats.');
        if (!r.prf) throw new Error('This browser can\'t use your passkey to unlock encrypted chats. Use your recovery code instead.');
        return kekFromPrf(r.prf, unb64(k.salt)).then(function (kek) { return unwrap(kek, k.wrapped, v.id); })
          .then(function (raw) { api('POST', '/keys/' + k.id + '/used').catch(function () {}); return useDek(raw, v.id); });
      });
    }
    function unlockWithCode(code) {
      var v = info.vault;
      var k = v.keys.filter(function (x) { return x.kind === 'recovery'; })[0];
      if (!k) return Promise.reject(new Error('No recovery code is set.'));
      return kekFromCode(code, unb64(k.salt)).then(function (kek) { return unwrap(kek, k.wrapped, v.id); })
        .then(function (raw) { api('POST', '/keys/' + k.id + '/used').catch(function () {}); return useDek(raw, v.id); }, function () { throw new Error('That recovery code doesn\'t match. Check it and try again.'); });
    }
    // Wrap the in-memory DEK for a passkey (needs a passkey prompt).
    function bindPasskey(credIds, vaultId) {
      return askPasskey(credIds).then(function (r) {
        if (!r.prf) throw new Error('This passkey or browser can\'t unlock encrypted data (no PRF support). Your recovery code still works.');
        var salt = rand(32);
        return kekFromPrf(r.prf, salt).then(function (kek) { return wrap(kek, dek, vaultId); })
          .then(function (w) { return { kind: 'passkey', cred_id: r.credId, wrapped: w, salt: b64(salt) }; });
      });
    }
    function codeKey(code, vaultId) {
      var salt = rand(16);
      return kekFromCode(code, salt).then(function (kek) { return wrap(kek, dek, vaultId); }).then(function (w) { return { kind: 'recovery', wrapped: w, salt: b64(salt) }; });
    }
    function refreshInfo() { return api('GET', '/vault').then(function (j) { info = j; return j; }); }

    // ---------- the side note ----------
    function showNote(s) {
      if (!note) return;
      var t = {
        off: 'Chats are saved only in this browser. <button type="button" class="link-button" data-sync="setup">Sync across your devices</button>',
        locked: '🔒 Your synced chats are locked on this device. <button type="button" class="link-button" data-sync="unlock">Unlock</button>',
        syncing: '🔐 Syncing… <button type="button" class="link-button" data-sync="manage">Sync</button>',
        on: '🔐 Synced, end-to-end encrypted. <button type="button" class="link-button" data-sync="manage">Sync</button>',
        error: '⚠️ Sync is having trouble; your chats are safe in this browser. <button type="button" class="link-button" data-sync="retry">Retry</button>',
        'signed-out': 'Signed out: sync paused.',
      }[s] || '';
      note.innerHTML = t + ' <a href="/ai-api#privacy">Privacy</a>';
    }
    if (note) note.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-sync]'); if (!b) return;
      var a = b.getAttribute('data-sync');
      if (a === 'retry') { failures = 0; run(); return; }
      openPanel(a);
      hooks.closeSide && hooks.closeSide();
    });

    // ---------- the panel ----------
    function esc(s) { return hooks.esc(String(s)); }
    function closePanel() { panel.hidden = true; panel.innerHTML = ''; }
    function render(html) {
      panel.innerHTML = '<div class="chat-sync-box" role="dialog" aria-modal="true" aria-labelledby="sync-h"><button type="button" class="btn btn-ghost btn-small chat-sync-x" data-x aria-label="Close">&times;</button>' + html + '<p class="chat-sync-msg small" aria-live="polite"></p></div>';
      panel.hidden = false;
      var f = panel.querySelector('input, .btn-primary'); if (f) f.focus();
    }
    function say(text, bad) { var m = panel.querySelector('.chat-sync-msg'); if (m) { m.textContent = text || ''; m.className = 'chat-sync-msg small' + (bad ? ' form-error' : ' muted'); } }
    function busyBtn(b, on, label) { if (!b) return; b.disabled = on; if (label) { b.dataset.label = b.dataset.label || b.textContent; b.textContent = on ? label : b.dataset.label; } }
    panel.addEventListener('click', function (ev) {
      if (ev.target === panel || ev.target.closest('[data-x]')) { closePanel(); return; }
      var b = ev.target.closest('[data-act]'); if (!b) return;
      var fn = actions[b.getAttribute('data-act')]; if (fn) fn(b);
    });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !panel.hidden) closePanel(); });

    var setup = null; // { vaultId, code, keys: [] } while setting up
    function openPanel(what) {
      if (what === 'setup') return pageIntro();
      if (what === 'unlock') return pageUnlock();
      return pageManage();
    }
    function pageIntro() {
      render('<h2 id="sync-h">Sync your chats across devices</h2>'
        + '<p>Your chats are <strong>encrypted on this device before they leave it</strong>. Datagram stores only the locked copy and <strong>can\'t read it</strong>: not the titles, not your questions, not the answers or pictures.</p>'
        + '<p>On another device you unlock them with your <strong>passkey</strong> (Face ID, Touch ID or a security key) or your <strong>recovery code</strong>.</p>'
        + '<p class="muted small">If you lose both your passkeys and your recovery code, nobody can open the synced copy, us included. Chats already in a browser stay there.</p>'
        + '<p><button type="button" class="btn btn-primary" data-act="begin" data-track="chat_sync_begin">Turn on sync</button></p>');
    }
    var actions = {
      begin: function () {
        if (window.dgTrack) window.dgTrack('chat_sync_begin');
        var raw = rand(32);
        setup = { vaultId: hex(rand(16)), code: newRecoveryCode(), keys: [] };
        dek = raw;
        render('<h2 id="sync-h">Save your recovery code</h2>'
          + '<p>This code unlocks your chats if you ever lose your passkeys. <strong>Save it somewhere safe</strong> (a password manager is ideal). We can\'t show it again or recover it for you.</p>'
          + '<p class="chat-sync-code" id="sync-code">' + esc(setup.code) + '</p>'
          + '<p><button type="button" class="btn btn-small" data-act="copy">Copy</button> <button type="button" class="btn btn-small" data-act="download">Download as a file</button></p>'
          + '<label class="chat-check"><input type="checkbox" id="sync-saved"> I\'ve saved my recovery code</label>'
          + '<p><button type="button" class="btn btn-primary" data-act="saved">Continue</button></p>');
      },
      copy: function (b) { navigator.clipboard.writeText(setup ? setup.code : (panel.querySelector('#sync-code') || {}).textContent || '').then(function () { b.textContent = 'Copied'; }, function () { say('Copy didn\'t work; select the code and copy it.', true); }); },
      download: function () {
        var code = setup ? setup.code : (panel.querySelector('#sync-code') || {}).textContent;
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob(['Datagram AI Chat recovery code\n\n' + code + '\n\nKeep this safe. It unlocks your synced chats if you lose your passkeys.\nSign in at https://' + location.host + '/chat, choose Unlock, then "Use recovery code".\n'], { type: 'text/plain' }));
        a.download = 'datagram-chat-recovery-code.txt'; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
      },
      saved: function (b) {
        if (!panel.querySelector('#sync-saved').checked) { say('Please save the code first, then tick the box.', true); return; }
        busyBtn(b, true, 'Preparing…');
        codeKey(setup.code, setup.vaultId).then(function (k) {
          setup.keys = [k];
          info = info || {};
          return prfSupported();
        }).then(function (prfOk) {
          var have = (info && info.passkeys) || [];
          if (!prfOk || !have.length) return finishSetup(b, have.length ? 'noprf' : 'nopasskey');
          render('<h2 id="sync-h">Unlock with your passkey</h2>'
            + '<p>Use your passkey now so that, on your other devices, Face ID, Touch ID or your security key is all it takes.</p>'
            + '<p><button type="button" class="btn btn-primary" data-act="setpasskey">Use my passkey</button> <button type="button" class="btn btn-ghost" data-act="skippasskey">Skip</button></p>');
        }).catch(function (e) { busyBtn(b, false, 'Preparing…'); say(e.message, true); });
      },
      setpasskey: function (b) {
        busyBtn(b, true, 'Waiting for your passkey…');
        bindPasskey(info.passkeys, setup.vaultId).then(function (k) { setup.keys.push(k); return finishSetup(b, 'passkey'); }, function (e) {
          busyBtn(b, false, 'Waiting for your passkey…');
          say(e.name === 'NotAllowedError' ? 'The passkey prompt was closed. Try again, or Skip and use the recovery code on other devices.' : e.message, true);
        });
      },
      skippasskey: function (b) { finishSetup(b, 'skipped'); },
      unlockpasskey: function (b) {
        busyBtn(b, true, 'Waiting for your passkey…');
        unlockWithPasskey().then(unlocked, function (e) {
          busyBtn(b, false, 'Waiting for your passkey…');
          say(e.name === 'NotAllowedError' ? 'The passkey prompt was closed. Try again, or use your recovery code.' : e.message, true);
        });
      },
      unlockcode: function (b) {
        var v = panel.querySelector('#sync-code-in').value;
        if (normCode(v).length !== 32) { say('A recovery code has 32 letters and numbers.', true); return; }
        busyBtn(b, true, 'Checking…');
        unlockWithCode(v).then(function () { unlocked('code'); }, function (e) { busyBtn(b, false, 'Checking…'); say(e.message, true); });
      },
      addpasskey: function (b) {
        if (!dek) { say('Unlock with your recovery code first (Lock on this device, then Unlock), then add the passkey.', true); return; }
        busyBtn(b, true, 'Waiting for your passkey…');
        bindPasskey(info.passkeys, info.vault.id).then(function (k) { return api('POST', '/keys', k); }).then(function (j) { info = j; pageManage('Passkey added. It can now unlock your chats on any device where you have it.'); }, function (e) {
          busyBtn(b, false, 'Waiting for your passkey…'); say(e.name === 'NotAllowedError' ? 'The passkey prompt was closed.' : e.message, true);
        });
      },
      removekey: function (b) {
        if (!confirm('Stop this passkey from unlocking your synced chats?')) return;
        api('DELETE', '/keys/' + b.getAttribute('data-id')).then(function (j) { info = j; pageManage('Removed.'); }, function (e) { say(e.message, true); });
      },
      newcode: function (b) {
        if (!dek) { say('Unlock with your passkey or current recovery code in this tab first (Lock on this device, then Unlock).', true); return; }
        if (!confirm('Make a new recovery code? The old one stops working.')) return;
        var code = newRecoveryCode();
        busyBtn(b, true, 'Saving…');
        codeKey(code, info.vault.id).then(function (k) { return api('POST', '/keys', k); }).then(function (j) {
          info = j;
          render('<h2 id="sync-h">Your new recovery code</h2><p>The old code no longer works. Save this one somewhere safe.</p>'
            + '<p class="chat-sync-code" id="sync-code">' + esc(code) + '</p>'
            + '<p><button type="button" class="btn btn-small" data-act="copy">Copy</button> <button type="button" class="btn btn-small" data-act="download">Download as a file</button></p>'
            + '<p><button type="button" class="btn btn-primary" data-x>Done</button></p>');
        }, function (e) { busyBtn(b, false, 'Saving…'); say(e.message, true); });
      },
      lockhere: function () {
        if (!confirm('Lock sync on this device? Your chats stay in this browser; to sync again you\'ll unlock with your passkey or recovery code.')) return;
        lockHere(); closePanel();
      },
      turnoff: function () {
        if (!confirm('Turn off sync and delete the encrypted copy from Datagram\'s servers? Every device keeps the chats it already has, but they stop syncing.')) return;
        api('DELETE', '/vault').then(function () { lockHere(); return refreshInfo(); }).then(function () { showNote('off'); closePanel(); hooks.notice('Sync is off and the server copy is deleted. Your chats in this browser are kept.', 'ok'); }, function (e) { say(e.message, true); });
      },
      startover: function () {
        if (!confirm('Delete the locked server copy and start sync again from this device? Chats only in that copy (and not in any browser) will be lost.')) return;
        api('DELETE', '/vault').then(function () { lockHere(); return refreshInfo(); }).then(function () { showNote('off'); pageIntro(); }, function (e) { say(e.message, true); });
      },
    };
    function finishSetup(b, how) {
      busyBtn(b, true, 'Turning on sync…');
      return api('POST', '/vault', { vault_id: setup.vaultId, keys: setup.keys }).then(function (j) {
        info = j;
        return useDek(dek, setup.vaultId);
      }).then(function () {
        setup = null;
        if (window.dgTrack) window.dgTrack('chat_sync_on');
        var tail = how === 'passkey' ? 'On your other devices, sign in to AI Chat and choose <strong>Unlock</strong>: your passkey is all it takes.'
          : how === 'noprf' ? 'This browser can\'t use passkeys to unlock encrypted data, so on other devices use your recovery code (or set up a passkey there later).'
            : how === 'nopasskey' ? 'Tip: <a href="/account/security">add a passkey</a>, then Sync → "Add a passkey" here, so you won\'t need the code on new devices.'
              : 'On other devices, unlock with your recovery code. You can add a passkey later under Sync.';
        render('<h2 id="sync-h">Sync is on</h2><p>Your chats are being encrypted and uploaded now. ' + tail + '</p><p><button type="button" class="btn btn-primary" data-x>Done</button></p>');
        run();
      }, function (e) { busyBtn(b, false, 'Turning on sync…'); say(e.message, true); });
    }
    function pageUnlock() {
      var v = info && info.vault; if (!v) return pageIntro();
      var hasPk = v.keys.some(function (k) { return k.kind === 'passkey' && !k.gone; });
      render('<h2 id="sync-h">Unlock your synced chats</h2>'
        + '<p>Your chats are end-to-end encrypted. Unlock them once on this device.</p>'
        + (hasPk ? '<p><button type="button" class="btn btn-primary" data-act="unlockpasskey" data-track="chat_sync_unlock_passkey">Unlock with passkey</button></p><p class="muted small">Or use your recovery code:</p>' : '')
        + '<div class="field"><label for="sync-code-in">Recovery code</label><input id="sync-code-in" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"></div>'
        + '<p><button type="button" class="btn ' + (hasPk ? '' : 'btn-primary') + '" data-act="unlockcode">Unlock with code</button></p>'
        + '<details class="small muted"><summary>Lost your passkey and recovery code?</summary><p>Nobody can open the locked copy, us included. You can delete it and start sync again from this device: chats already in this browser are kept and uploaded again.</p><p><button type="button" class="btn btn-small" data-act="startover">Delete the locked copy and start again</button></p></details>');
      var inp = panel.querySelector('#sync-code-in');
      inp.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); actions.unlockcode(panel.querySelector('[data-act=unlockcode]')); } });
    }
    function unlocked(how) {
      if (window.dgTrack) window.dgTrack('chat_sync_unlocked');
      var unbound = (info.passkeys || []).filter(function (id) { return !info.vault.keys.some(function (k) { return k.kind === 'passkey' && k.cred_id === id; }); });
      if (how === 'code' && unbound.length) {
        render('<h2 id="sync-h">Unlocked</h2><p>Your chats are syncing. Next time, unlock with your passkey instead of the code?</p>'
          + '<p><button type="button" class="btn btn-primary" data-act="addpasskey">Use my passkey next time</button> <button type="button" class="btn btn-ghost" data-x>Not now</button></p>');
      } else closePanel();
      hooks.clearNotice();
      run();
    }
    function pageManage(msg) {
      var v = info && info.vault; if (!v) return pageIntro();
      if (!keys) return pageUnlock();
      var pk = v.keys.filter(function (k) { return k.kind === 'passkey'; });
      var unbound = (info.passkeys || []).filter(function (id) { return !pk.some(function (k) { return k.cred_id === id; }); });
      var mb = function (n) { return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB'; };
      render('<h2 id="sync-h">Sync</h2>'
        + '<p>🔐 On and end-to-end encrypted. ' + mb(v.bytes) + ' of ' + mb(v.quota) + ' used.</p>'
        + '<h3 class="small">Unlocks your chats</h3><ul class="chat-sync-keys">'
        + pk.map(function (k) { return '<li>Passkey, added ' + esc(String(k.created_at).slice(0, 10)) + (k.gone ? ' <span class="muted">(removed from your account)</span>' : '') + (k.last_used_at ? ' <span class="muted small">· last used ' + esc(String(k.last_used_at).slice(0, 10)) + '</span>' : '') + ' <button type="button" class="link-button small" data-act="removekey" data-id="' + k.id + '">Remove</button></li>'; }).join('')
        + '<li>Recovery code <button type="button" class="link-button small" data-act="newcode">Make a new one</button></li></ul>'
        + (unbound.length ? '<p><button type="button" class="btn btn-small" data-act="addpasskey">Add a passkey</button></p>' : '<p class="muted small"><a href="/account/security">Add another passkey</a> to your account, then add it here.</p>')
        + '<p class="chat-sync-actions"><button type="button" class="btn btn-small" data-act="lockhere">Lock on this device</button> <a class="btn btn-small" href="/chat/ai/sync/export" download data-track="chat_sync_export" title="Exactly what we store for your sync: only locked (encrypted) data">Download what we store</a> <button type="button" class="btn btn-small btn-danger" data-act="turnoff">Turn off sync</button></p>');
      if (msg) say(msg);
    }

    // ---------- start ----------
    function start() {
      return refreshInfo().then(function (j) {
        if (!j.vault) {
          if (meta.vault) { lockHere(); }
          showNote(j.allowed ? 'off' : 'none');
          if (!j.allowed && note) note.innerHTML = 'Chats are saved only in this browser. <a href="/ai-api#privacy">Privacy</a>';
          return;
        }
        return kdb.get(KEYS).then(function (k) {
          if (k && k.vault === j.vault.id && k.enc && k.ids) {
            keys = k;
            if (meta.vault !== k.vault) resetMeta(k.vault);
            return run();
          }
          if (k) kdb.del(KEYS).catch(function () {});
          showNote('locked');
          hooks.notice('Your chats are synced and end-to-end encrypted. <button type="button" class="link-button" id="chat-sync-unlock-now">Unlock them on this device</button>', 'info');
          var b = document.getElementById('chat-sync-unlock-now');
          if (b) b.addEventListener('click', function () { pageUnlock(); });
        });
      }).catch(function () { showNote('error'); });
    }
    document.addEventListener('visibilitychange', function () { if (!document.hidden && keys) schedule(300); });
    setInterval(function () { if (!document.hidden && keys) run(); }, 45000);

    return {
      start: start,
      changed: function () { if (keys) schedule(1500); },
    };
  };
})();
