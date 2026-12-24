/* v3 SFX: Web Audio synthesized effects (zero downloads) + optional external files from /assets/sfx/manifest.json.
   Separate from the TTS reader. Respects Safari autoplay policy (context is created/resumed on first user gesture). */
(function () {
  'use strict';
  var ctx = null, master = null, cfg = { on: true, vol: 0.7 };
  var ext = {}, extBuf = {}, manifestLoaded = false;
  var lastAt = {}, active = 0;
  var NAMES = ['tick', 'countdown', 'go', 'turbo', 'shield', 'slow', 'hit', 'storm', 'last10', 'win', 'applause', 'firework', 'coin', 'whoosh', 'cheer', 'horn', 'boom'];

  function light() { try { return window.V3 && V3.quality.get() === 'light'; } catch (_) { return false; } }
  function ensure(fromGesture) {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
      if (!fromGesture && !window.__v3Unlocked) return null;      // never create before a user gesture (Safari)
      try { ctx = new AC(); master = ctx.createGain(); master.gain.value = cfg.vol; master.connect(ctx.destination); } catch (_) { ctx = null; return null; }
    }
    if (ctx.state === 'suspended') { try { ctx.resume(); } catch (_) {} }
    return ctx;
  }
  function unlock() {
    window.__v3Unlocked = true;
    var c = ensure(true);
    if (c && !manifestLoaded) loadManifest();
  }
  ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'].forEach(function (ev) {
    window.addEventListener(ev, unlock, { passive: true, capture: true });
  });

  function loadManifest() {
    manifestLoaded = true;
    fetch('/assets/sfx/manifest.json', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.files) return;
      Object.keys(j.files).forEach(function (k) {
        var f = j.files[k];
        if (NAMES.indexOf(k) < 0 || typeof f !== 'string' || !/^[\w.\-]+\.(ogg|mp3|wav|m4a)$/i.test(f)) return;
        ext[k] = '/assets/sfx/' + f;
      });
    }).catch(function () {});
  }
  function playExternal(name, vol) {
    var url = ext[name]; if (!url || !ctx) return false;
    if (extBuf[name] === 'bad') return false;
    if (extBuf[name]) { src(extBuf[name], vol); return true; }
    if (extBuf[name] === 'loading') return false;
    extBuf[name] = 'loading';
    fetch(url).then(function (r) { if (!r.ok) throw 0; return r.arrayBuffer(); })
      .then(function (ab) { return new Promise(function (ok, no) { ctx.decodeAudioData(ab, ok, no); }); })
      .then(function (buf) { extBuf[name] = buf; src(buf, vol); })
      .catch(function () { extBuf[name] = 'bad'; });
    return false;   // first call falls back to the synth sound
  }
  function src(buf, vol) {
    var s = ctx.createBufferSource(), g = ctx.createGain(); g.gain.value = vol || 1;
    s.buffer = buf; s.connect(g); g.connect(master); s.start();
  }

  function tone(f, dur, type, vol, slideTo, delay) {
    var t0 = ctx.currentTime + (delay || 0), o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(f, t0);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol || 0.3), t0 + Math.min(0.02, dur / 3));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(master); o.start(t0); o.stop(t0 + dur + 0.03);
  }
  var noiseBuf = null;
  function noise(dur, vol, ftype, f0, f1, delay) {
    if (!noiseBuf) {
      noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 1, ctx.sampleRate);
      var d = noiseBuf.getChannelData(0); for (var i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    var t0 = ctx.currentTime + (delay || 0), s = ctx.createBufferSource(), fl = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = noiseBuf; s.loop = true;
    fl.type = ftype || 'lowpass'; fl.frequency.setValueAtTime(f0 || 1000, t0);
    if (f1) fl.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol), t0 + Math.min(0.05, dur / 3)); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    s.connect(fl); fl.connect(g); g.connect(master); s.start(t0); s.stop(t0 + dur + 0.05);
  }

  var SYNTH = {
    tick: function () { tone(1000, 0.05, 'square', 0.12); },
    countdown: function () { tone(660, 0.14, 'square', 0.2); },
    go: function () { tone(880, 0.16, 'square', 0.22); tone(1320, 0.4, 'square', 0.22, null, 0.12); noise(0.3, 0.12, 'highpass', 3000, 6000, 0.1); },
    turbo: function () { tone(180, 0.55, 'sawtooth', 0.2, 900); noise(0.55, 0.18, 'bandpass', 500, 3000); },
    shield: function () { tone(620, 0.35, 'sine', 0.22, 1240); tone(1860, 0.3, 'triangle', 0.1, null, 0.1); tone(930, 0.4, 'sine', 0.12, null, 0.05); },
    slow: function () { tone(420, 0.6, 'sawtooth', 0.2, 110); noise(0.4, 0.08, 'lowpass', 600, 120); },
    hit: function () { noise(0.22, 0.4, 'lowpass', 1800, 150); tone(140, 0.25, 'square', 0.3, 45); },
    storm: function () { noise(light() ? 0.9 : 1.6, 0.3, 'bandpass', 300, 1400); noise(light() ? 0.9 : 1.6, 0.15, 'bandpass', 1500, 400, 0.2); },
    last10: function () { tone(1200, 0.08, 'square', 0.2); tone(1200, 0.08, 'square', 0.2, null, 0.16); },
    win: function () { [523, 659, 784, 1047].forEach(function (f, i) { tone(f, 0.22, 'square', 0.18, null, i * 0.13); tone(f / 2, 0.22, 'triangle', 0.12, null, i * 0.13); }); tone(1047, 0.7, 'square', 0.18, null, 0.55); tone(1319, 0.7, 'triangle', 0.14, null, 0.55); },
    applause: function () {
      var n = light() ? 12 : 26;
      for (var i = 0; i < n; i++) noise(0.06 + Math.random() * 0.05, 0.12 + Math.random() * 0.1, 'highpass', 1200 + Math.random() * 2500, null, Math.random() * (light() ? 1.2 : 1.8));
    },
    firework: function () { tone(900, 0.4, 'sine', 0.1, 2600); noise(0.4, 0.35, 'lowpass', 2500, 200, 0.4); if (!light()) { noise(0.3, 0.2, 'highpass', 2000, 5000, 0.5); } },
    coin: function () { tone(1320, 0.07, 'square', 0.16); tone(1760, 0.18, 'square', 0.16, null, 0.07); },
    whoosh: function () { noise(0.35, 0.22, 'bandpass', 400, 2600); },
    cheer: function () { tone(660, 0.1, 'triangle', 0.18); tone(880, 0.12, 'triangle', 0.18, null, 0.1); tone(1040, 0.2, 'triangle', 0.18, null, 0.22); },
    horn: function () { tone(330, 0.3, 'sawtooth', 0.2); tone(415, 0.3, 'sawtooth', 0.16); },
    boom: function () { noise(0.35, 0.4, 'lowpass', 900, 80); tone(90, 0.35, 'sine', 0.35, 40); },
  };

  function play(name, opts) {
    opts = opts || {};
    if (!SYNTH[name]) return false;
    if (!cfg.on && !opts.force) return false;
    var c = ensure(false); if (!c) return false;
    var now = performance.now();
    if (now - (lastAt[name] || 0) < (name === 'tick' ? 60 : 140)) return false;   // anti-spam
    if (active >= (light() ? 4 : 7)) return false;                                // voice limit (weak devices)
    lastAt[name] = now; active++; setTimeout(function () { active = Math.max(0, active - 1); }, name === 'applause' ? 1500 : 700);
    try {
      master.gain.value = cfg.vol;
      if (!playExternal(name, 1)) SYNTH[name]();
    } catch (_) {}
    return true;
  }
  function countdown() { play('countdown'); setTimeout(function () { play('countdown'); }, 350); setTimeout(function () { play('countdown'); }, 700); setTimeout(function () { play('go'); }, 1050); }

  window.V3_SFX = {
    names: NAMES, play: play, countdown: countdown, unlock: unlock,
    config: function (on, vol) {
      cfg.on = on !== false; cfg.vol = Math.max(0, Math.min(1, vol == null ? 0.7 : Number(vol)));
      if (master) master.gain.value = cfg.vol;
    },
    get: function () { return { on: cfg.on, vol: cfg.vol }; },
  };
})();
