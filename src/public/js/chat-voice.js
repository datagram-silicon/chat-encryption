// Voice for AI Chat (2026-12-08).
//   Voice typing: record with the microphone, turn it into 16 kHz mono 16-bit
//   PCM here in the browser (Web Audio), send it to /chat/ai/transcribe;
//   Whisper on our own Mac returns the text. Nothing is stored.
//   Read aloud (an option, owner 2026-12-08): the device's own voices
//   (speechSynthesis), so answers are spoken without leaving the device.
(function () {
  'use strict';
  var RATE = 16000, MAX_MS = 5 * 60 * 1000;
  var AC = window.AudioContext || window.webkitAudioContext;

  function toPcm(audioBuf) {
    // Mix to mono, then resample to 16 kHz (linear; fine for speech).
    var ch = audioBuf.numberOfChannels, len = audioBuf.length, mono = new Float32Array(len), c, i;
    for (c = 0; c < ch; c++) { var d = audioBuf.getChannelData(c); for (i = 0; i < len; i++) mono[i] += d[i] / ch; }
    var ratio = audioBuf.sampleRate / RATE, n = Math.floor(len / ratio), out = new Int16Array(n);
    for (i = 0; i < n; i++) {
      var x = i * ratio, j = Math.floor(x), f = x - j;
      var v = mono[j] * (1 - f) + (j + 1 < len ? mono[j + 1] : 0) * f;
      out[i] = Math.max(-1, Math.min(1, v)) * 32767;
    }
    return out.buffer;
  }

  function record(onTick, onAutoStop) {
    var stream, rec, chunks = [], started = Date.now(), tick, cancelled = false, stopping = null;
    function cleanup() { clearInterval(tick); if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); }
    var ready = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).then(function (s) {
      stream = s;
      rec = new MediaRecorder(s);
      rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      rec.start(1000);
      started = Date.now();
      tick = setInterval(function () {
        var ms = Date.now() - started;
        if (onTick) onTick(ms);
        if (ms >= MAX_MS && onAutoStop) onAutoStop();
      }, 250);
    });
    function stop() {
      if (stopping) return stopping;
      stopping = ready.then(function () {
        return new Promise(function (ok) { rec.onstop = ok; rec.stop(); });
      }).then(function () {
        cleanup();
        if (cancelled) return null;
        var blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        return blob.arrayBuffer();
      }).then(function (ab) {
        if (!ab) return null;
        var ctx = new AC();
        return new Promise(function (ok, fail) { ctx.decodeAudioData(ab, ok, fail); }).then(function (buf) {
          if (ctx.close) ctx.close();
          return toPcm(buf);
        });
      });
      return stopping;
    }
    return { ready: ready, stop: stop, cancel: function () { cancelled = true; return stop(); } };
  }

  // ---------- read aloud ----------
  var synth = window.speechSynthesis;
  function plain(md) {
    return String(md || '')
      .replace(/```[\s\S]*?```/g, ' (code shown on screen) ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, 'link')
      .replace(/^\s{0,3}#{1,6}\s*/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, '')
      .replace(/\|/g, ', ')
      .replace(/[*_~>]+/g, '')
      .replace(/\s+/g, ' ').trim();
  }
  function chunks(text) {
    // Some browsers stop long utterances after ~15 s: speak sentence by sentence.
    var parts = text.match(/[^.!?;:]+[.!?;:]*\s*/g) || [text], out = [], cur = '';
    parts.forEach(function (p) { if ((cur + p).length > 220 && cur) { out.push(cur); cur = ''; } cur += p; });
    if (cur.trim()) out.push(cur);
    return out;
  }
  function voices() { return synth ? synth.getVoices() : []; }
  function bestVoice(name) {
    var all = voices(); if (!all.length) return null;
    if (name) { var v = all.filter(function (x) { return x.name === name; })[0]; if (v) return v; }
    var lang = (navigator.language || 'en-US').toLowerCase(), base = lang.split('-')[0];
    var mine = all.filter(function (x) { return x.lang && x.lang.toLowerCase().replace('_', '-').indexOf(base) === 0; });
    var pool = mine.length ? mine : all;
    var good = /premium|enhanced|natural|neural|google|siri/i;
    return pool.filter(function (x) { return good.test(x.name) && x.lang.toLowerCase().replace('_', '-') === lang; })[0]
      || pool.filter(function (x) { return good.test(x.name); })[0]
      || pool.filter(function (x) { return x.lang.toLowerCase().replace('_', '-') === lang && x.default; })[0]
      || pool[0];
  }
  var speakingId = null;
  function speak(md, opts) {
    if (!synth) return;
    synth.cancel();
    var v = bestVoice(opts && opts.voice), list = chunks(plain(md)), id = speakingId = Math.random();
    list.forEach(function (t, n) {
      var u = new SpeechSynthesisUtterance(t);
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = (opts && opts.rate) || 1;
      if (n === list.length - 1) u.onend = u.onerror = function () { if (speakingId === id) { speakingId = null; if (opts && opts.done) opts.done(); } };
      synth.speak(u);
    });
    if (!list.length && opts && opts.done) opts.done();
  }
  function stopSpeaking() { speakingId = null; if (synth) synth.cancel(); }

  window.DGVoice = {
    canRecord: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder && AC && window.isSecureContext),
    canSpeak: !!synth,
    record: record,
    speak: speak, stopSpeaking: stopSpeaking, speaking: function () { return !!speakingId; },
    voices: voices, bestVoice: bestVoice,
    onVoices: function (fn) { if (synth) { synth.addEventListener ? synth.addEventListener('voiceschanged', fn) : (synth.onvoiceschanged = fn); } },
  };
})();
