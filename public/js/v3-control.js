/* v3 additions for control.html: race distance slider + 5-environment preview (names shared via v3-common.js) */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var S = null, sock = null, built = false;
  function emit(p) { try { sock && sock.emit('settings:update', p); } catch (_) {} }
  function build() {
    var host = $('themeSelect') && $('themeSelect').closest('.card');
    if (!host) return;
    var dist = document.createElement('div'); dist.className = 'card';
    dist.innerHTML = '<div class="section-title">📏 مسافة المضمار (2D و3D)</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:center"><b id="cDistVal" style="font-size:20px;color:#ffe89e">2 كم</b><span class="muted">500 م — 10,000 م</span></div>' +
      '<input type="range" id="cDist" min="500" max="10000" step="100" value="2000" style="width:100%" />' +
      '<div class="chip-row" style="margin-top:6px">' + [500, 1000, 2000, 5000, 10000].map(function (m) { return '<span class="chip" data-d="' + m + '">' + V3.fmtMeters(m) + '</span>'; }).join('') + '</div>';
    var env = document.createElement('div'); env.className = 'card';
    env.innerHTML = '<div class="section-title">🖼️ معاينة البيئات الخمس</div><div class="env-grid">' + V3.themes.map(function (t) {
      return '<button class="env-item" data-env="' + t.key + '"><img loading="lazy" src="' + t.thumb + '" alt="" /><span>' + t.emoji + ' ' + t.name + '</span><small>' + t.desc + '</small></button>';
    }).join('') + '</div>';
    host.parentNode.insertBefore(dist, host); host.parentNode.insertBefore(env, host.nextSibling);
    // unified names in the select
    V3.themes.forEach(function (t) { var o = $('themeSelect').querySelector('option[value="' + t.key + '"]'); if (o) o.textContent = t.emoji + ' ' + t.name; });
    var r = $('cDist'), tm;
    r.addEventListener('input', function () { $('cDistVal').textContent = V3.fmtMeters(r.value); clearTimeout(tm); tm = setTimeout(function () { emit({ raceDistanceM: Number(r.value) }); }, 180); });
    dist.querySelectorAll('[data-d]').forEach(function (el) { el.addEventListener('click', function () { r.value = el.dataset.d; $('cDistVal').textContent = V3.fmtMeters(r.value); emit({ raceDistanceM: Number(r.value) }); }); });
    env.querySelectorAll('[data-env]').forEach(function (el) { el.addEventListener('click', function () { emit({ theme: el.dataset.env }); }); });
  }
  window.__v3c = {
    onSocket: function (s) { sock = s; },
    onState: function (s) {
      S = s; if (!built) { built = true; build(); }
      var r = $('cDist'); if (r && document.activeElement !== r) { r.value = s.raceDistanceM; $('cDistVal').textContent = V3.fmtMeters(s.raceDistanceM); }
      document.querySelectorAll('[data-env]').forEach(function (el) { el.classList.toggle('on', el.dataset.env === s.theme); });
    },
  };
})();
