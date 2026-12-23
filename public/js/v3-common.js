/* v3 common: unified Arabic environment names + 3D quality levels (shared by game.html and control.html) */
(function () {
  'use strict';
  var THEMES = [
    { key: 'classic', name: 'الملعب الليلي', emoji: '🏟️', thumb: '/assets/tracks/track-classic.jpg', desc: 'ملعب مضيء بالأنوار' },
    { key: 'hourglass', name: 'الصحراء والواحة', emoji: '🏜️', thumb: '/assets/tracks/track-hourglass.jpg', desc: 'مضمار ينعطف كالساعة الرملية' },
    { key: 'meadow', name: 'الطريق الساحلي', emoji: '🌊', thumb: '/assets/tracks/track-meadow.jpg', desc: 'شاطئ ومروج خضراء' },
    { key: 'castle', name: 'القلعة الملكية', emoji: '🏰', thumb: '/assets/tracks/track-castle.jpg', desc: 'أسوار وأبراج ملكية' },
    { key: 'ice', name: 'القلعة الجليدية', emoji: '❄️', thumb: '/assets/tracks/track-ice.jpg', desc: 'جليد وشفق قطبي' },
  ];
  var byKey = {};
  THEMES.forEach(function (t) { byKey[t.key] = t; });

  var LEVELS = ['light', 'balanced', 'high'];
  var LEVEL_AR = { light: 'خفيف', balanced: 'متوازن', high: 'عالي' };
  var KEY = 'arab_race_3d_quality';

  function defaultLevel() {
    try {
      var mem = navigator.deviceMemory; // Chrome/Android only (Galaxy A10 reports 2)
      if (mem && mem <= 2) return 'light';
      var cores = navigator.hardwareConcurrency || 4;
      if (cores <= 4 && /Android/i.test(navigator.userAgent)) return 'light';
    } catch (_) {}
    return 'balanced';
  }
  function getLevel() {
    try { var v = localStorage.getItem(KEY); if (LEVELS.indexOf(v) >= 0) return v; } catch (_) {}
    return defaultLevel();
  }
  function setLevel(l) {
    if (LEVELS.indexOf(l) < 0) return;
    try { localStorage.setItem(KEY, l); } catch (_) {}
  }
  // Settings consumed by buildThreeScene / animate
  function cfg(level) {
    level = level || getLevel();
    var dpr = window.devicePixelRatio || 1;
    var c = {
      light:    { level: 'light',    pixelRatio: 1,                   antialias: false, shadows: false, shadowMap: 0,    blob: false, scenery: 0.45, clouds: 0,  dashLines: false, ticks: false, glow: false, fogFar: 150, fpsCap: 30 },
      balanced: { level: 'balanced', pixelRatio: Math.min(dpr, 1.5),  antialias: true,  shadows: false, shadowMap: 0,    blob: true,  scenery: 1,    clouds: 5,  dashLines: true,  ticks: true,  glow: true,  fogFar: 195, fpsCap: 0 },
      high:     { level: 'high',     pixelRatio: Math.min(dpr, 2),    antialias: true,  shadows: true,  shadowMap: 1024, blob: true,  scenery: 1,    clouds: 10, dashLines: true,  ticks: true,  glow: true,  fogFar: 220, fpsCap: 0 },
    }[level];
    return c;
  }
  window.V3 = window.V3 || {};
  window.V3.themes = THEMES;
  window.V3.theme = function (k) { return byKey[k] || THEMES[0]; };
  window.V3.themeLabel = function (k) { var t = byKey[k] || THEMES[0]; return t.emoji + ' ' + t.name; };
  window.V3.quality = { levels: LEVELS, names: LEVEL_AR, get: getLevel, set: setLevel, cfg: cfg };
  window.V3.countriesPhrase = function (n) {
    n = Math.round(Number(n) || 0);
    if (n === 1) return 'دولة واحدة';
    if (n === 2) return 'دولتان';
    return n >= 3 && n <= 10 ? n + ' دول' : n + ' دولة';
  };
  window.V3.fmtMeters = function (m) {
    m = Math.round(Number(m) || 0);
    return (m >= 1000 ? (m / 1000).toFixed(m % 1000 ? 1 : 0) + ' كم' : m + ' م');
  };
})();
