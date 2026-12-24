/* v3 mods: JSON theme mods (/assets/mods/themes.json) + event mods (/assets/mods/events.json) + light visual effects. */
(function () {
  'use strict';
  var M = { themes: [], events: [], activeId: '', ready: null };
  var COLOR_KEYS = ['sky', 'fog', 'ground', 'road', 'curb', 'curb2', 'ambient', 'sun'];
  var HEX = /^#[0-9a-fA-F]{6}$/;
  var SAFE_FILTER = /^[a-z0-9\s.,()%\-]*$/i;
  var SAFE_TINT = /^(transparent|rgba?\([\d\s.,%]+\))$/i;
  function light() { try { return V3.quality.get() === 'light'; } catch (_) { return false; } }
  function get(id) { return M.themes.filter(function (t) { return t.id === id; })[0] || null; }
  function cur() { return M.activeId && M.activeId !== 'default' ? get(M.activeId) : null; }

  function fetchJson(u) { return fetch(u, { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }); }
  M.ready = Promise.all([fetchJson('/assets/mods/themes.json'), fetchJson('/assets/mods/events.json')]).then(function (r) {
    if (r[0] && Array.isArray(r[0].themes)) M.themes = r[0].themes.filter(function (t) { return t && /^[a-z0-9_-]{1,30}$/.test(t.id); }).slice(0, 24);
    if (r[1] && Array.isArray(r[1].events)) M.events = r[1].events.filter(function (e) { return e && /^[a-z0-9_-]{1,40}$/.test(e.id); }).slice(0, 24);
    return M;
  });

  M.mergeColors = function (base) {
    var t = cur(); if (!t || !t.colors) return base;
    var out = Object.assign({}, base);
    COLOR_KEYS.forEach(function (k) { if (HEX.test(t.colors[k] || '')) out[k] = t.colors[k]; });
    return out;
  };
  M.mergePalette = function (pal) {
    var t = cur(); if (!t || !t.colors) return pal;
    var out = Object.assign({}, pal);
    if (HEX.test(t.colors.barrier || '')) out.b1 = t.colors.barrier;
    if (HEX.test(t.colors.walk || '')) out.walk = t.colors.walk;
    return out;
  };
  M.sunIntensity = function () { var t = cur(); return t && Number(t.sunIntensity) > 0 ? Math.min(2, Number(t.sunIntensity)) : 1; };

  /** Apply the 2D look (filter/tint). Returns true if the active mod id changed. */
  M.apply = function (id) {
    id = id || '';
    var changed = id !== M.activeId; M.activeId = id;
    var board = document.getElementById('trackBoard'); if (!board) return changed;
    var t = cur(), css = (t && t.css) || {};
    var f = typeof css.filter === 'string' && SAFE_FILTER.test(css.filter) ? css.filter : 'none';
    var tint = typeof css.tint === 'string' && SAFE_TINT.test(css.tint) ? css.tint : 'transparent';
    board.style.setProperty('--v3-filter', light() ? 'none' : f);
    board.style.setProperty('--v3-tint', tint);
    return changed;
  };

  /* ---------- light visual effects ---------- */
  function layer(id, cls) {
    var el = document.getElementById(id);
    if (!el) { el = document.createElement('div'); el.id = id; el.className = cls || ''; var b = document.getElementById('trackBoard') || document.body; b.appendChild(el); }
    return el;
  }
  M.sandstorm = function (sec) {
    var el = layer('v3Storm', 'v3-storm'); el.classList.remove('static'); if (light()) el.classList.add('static');
    el.classList.add('on'); clearTimeout(el._t); el._t = setTimeout(function () { el.classList.remove('on'); }, sec * 1000);
  };
  M.flash = function (cls, ms) { var b = document.getElementById('trackBoard') || document.body; b.classList.add(cls); setTimeout(function () { b.classList.remove(cls); }, ms || 900); };
  M.hitLane = function (code, sec) {
    try { var l = laneEls[code] && laneEls[code].lane; if (!l) return; l.classList.add('v3-hit'); setTimeout(function () { l.classList.remove('v3-hit'); }, sec * 1000); } catch (_) {}
  };
  var fwRaf = 0;
  M.fireworks = function (sec) {
    var board = document.getElementById('trackBoard') || document.body;
    var cv = document.getElementById('v3Fireworks');
    if (!cv) { cv = document.createElement('canvas'); cv.id = 'v3Fireworks'; board.appendChild(cv); }
    var scale = light() ? 0.5 : 1;                    // half resolution on weak devices
    cv.width = Math.max(120, Math.round(board.clientWidth * scale)); cv.height = Math.max(120, Math.round(board.clientHeight * scale));
    var g = cv.getContext('2d'), parts = [], end = performance.now() + sec * 1000, lastBurst = 0, last = 0;
    var perBurst = light() ? 14 : 28, gap = light() ? 650 : 380, cap = light() ? 60 : 160, minDt = light() ? 50 : 0;
    cancelAnimationFrame(fwRaf);
    function burst() {
      var x = cv.width * (0.15 + Math.random() * 0.7), y = cv.height * (0.12 + Math.random() * 0.45), hue = Math.floor(Math.random() * 360);
      for (var i = 0; i < perBurst && parts.length < cap; i++) { var a = Math.random() * 6.283, sp = (1 + Math.random() * 2.6) * scale * 1.4; parts.push({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, l: 1, h: hue }); }
    }
    (function frame(now) {
      if (now - last < minDt) { fwRaf = requestAnimationFrame(frame); return; }
      last = now;
      g.clearRect(0, 0, cv.width, cv.height);
      if (now < end && now - lastBurst > gap) { lastBurst = now; burst(); if (window.V3_SFX && Math.random() < 0.6) V3_SFX.play('firework'); }
      parts = parts.filter(function (p) { return p.l > 0; });
      parts.forEach(function (p) { p.x += p.vx; p.y += p.vy; p.vy += 0.04 * scale; p.l -= 0.018; g.fillStyle = 'hsla(' + p.h + ',100%,60%,' + Math.max(0, p.l) + ')'; g.fillRect(p.x, p.y, 2.5 * scale + 1, 2.5 * scale + 1); });
      if (now < end || parts.length) fwRaf = requestAnimationFrame(frame); else g.clearRect(0, 0, cv.width, cv.height);
    })(performance.now());
  };

  /** Visual + sound reaction to a server `mod:fx` event. */
  M.onFx = function (d) {
    if (!d) return;
    if (window.V3_SFX && d.sfx) V3_SFX.play(d.sfx);
    if (d.type === 'sandstorm') M.sandstorm(d.durationSec || 8);
    else if (d.type === 'fireworks') M.fireworks(d.durationSec || 5);
    else if (d.type === 'hit_leader') { M.hitLane(d.code, d.durationSec || 5); M.flash('v3-flash-red', 700); }
    else if (d.type === 'team_turbo') M.flash('v3-flash-gold', 900);
    else if (d.type === 'shuffle') M.flash('v3-flash-blue', 700);
    try { showToast((d.icon || '⚡') + ' ' + d.name + (d.actor ? ' — ' + d.actor : '')); } catch (_) {}
  };
  window.V3_MODS = M;
})();
