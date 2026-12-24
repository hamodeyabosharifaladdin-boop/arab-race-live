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
    var esc = function (x) { return String(x == null ? '' : x).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
    var ev = document.createElement('div'); ev.className = 'card'; ev.id = 'cEvents';
    var tm = document.createElement('div'); tm.className = 'card'; tm.id = 'cThemeMods';
    host.parentNode.insertBefore(ev, dist.nextSibling); host.parentNode.insertBefore(tm, env.nextSibling);
    V3_MODS.ready.then(function () {
      ev.innerHTML = '<div class="section-title">⚡ مودات الأحداث (جنون)</div><div class="mod-grid">' + V3_MODS.events.map(function (e) {
        return '<button class="mod-btn" data-ev="' + esc(e.id) + '"><span class="ic">' + esc(e.icon || '⚡') + '</span><b>' + esc(e.name) + '</b><small>' + esc(e.desc || '') + '</small></button>'; }).join('') + '</div>';
      ev.querySelectorAll('[data-ev]').forEach(function (b) { b.addEventListener('click', function () { try { sock.emit('mod:run', { id: b.dataset.ev }); } catch (_) {} }); });
      tm.innerHTML = '<div class="section-title">🎭 مودات الأجواء والمواسم</div><div class="mod-grid">' + V3_MODS.themes.map(function (t) {
        return '<button class="mod-btn" data-tm="' + esc(t.id) + '"><span class="ic">' + esc(t.icon || '🎨') + '</span><b>' + esc(t.name) + '</b><small>' + esc(t.desc || '') + '</small></button>'; }).join('') + '</div>';
      tm.querySelectorAll('[data-tm]').forEach(function (b) { b.addEventListener('click', function () { emit({ themeMod: b.dataset.tm === 'default' ? '' : b.dataset.tm }); }); });
      if (S) syncMods();
    });
    // SFX card (settings are synced through the server to the game screen)
    var aiTab = $('tab-ai');
    if (aiTab) {
      var sx = document.createElement('div'); sx.className = 'card'; sx.id = 'cSfx';
      sx.innerHTML = '<div class="section-title">🔊 المؤثرات الصوتية (منفصلة عن القارئ)</div>' +
        '<div style="display:flex;gap:8px;align-items:center"><button class="btn btn-sm btn-green" id="cSfxTg">المؤثرات: --</button><input type="range" id="cSfxVol" min="0" max="1" step="0.05" value="0.7" style="flex:1" /><b id="cSfxV">70%</b></div>' +
        '<button class="btn btn-sm btn-cyan" id="cSfxTest" style="width:100%;margin-top:8px">🔊 تجربة على هذا الجهاز</button>';
      aiTab.insertBefore(sx, aiTab.firstChild);
      $('cSfxTg').addEventListener('click', function () { V3_SFX.unlock(); emit({ audio: { sfxMasterOn: !(S.audio.sfxMasterOn !== false) } }); });
      var tt; $('cSfxVol').addEventListener('input', function (e) { $('cSfxV').textContent = Math.round(e.target.value * 100) + '%'; clearTimeout(tt); tt = setTimeout(function () { emit({ audio: { sfxMasterVol: Number(e.target.value) } }); }, 200); });
      $('cSfxTest').addEventListener('click', function () { V3_SFX.unlock(); V3_SFX.config(true, S && S.audio && S.audio.sfxMasterVol); V3_SFX.play('go', { force: true }); });
    }
    // unified names in the select
    V3.themes.forEach(function (t) { var o = $('themeSelect').querySelector('option[value="' + t.key + '"]'); if (o) o.textContent = t.emoji + ' ' + t.name; });
    var r = $('cDist'), tm;
    r.addEventListener('input', function () { $('cDistVal').textContent = V3.fmtMeters(r.value); clearTimeout(tm); tm = setTimeout(function () { emit({ raceDistanceM: Number(r.value) }); }, 180); });
    dist.querySelectorAll('[data-d]').forEach(function (el) { el.addEventListener('click', function () { r.value = el.dataset.d; $('cDistVal').textContent = V3.fmtMeters(r.value); emit({ raceDistanceM: Number(r.value) }); }); });
    env.querySelectorAll('[data-env]').forEach(function (el) { el.addEventListener('click', function () { emit({ theme: el.dataset.env }); }); });
  }
  function syncMods() {
    var id = S.themeMod || 'default';
    document.querySelectorAll('[data-tm]').forEach(function (b) { b.classList.toggle('on', b.dataset.tm === id); });
  }
  window.__v3c = {
    onSocket: function (s) { sock = s; },
    onState: function (s) {
      S = s; if (!built) { built = true; build(); }
      var r = $('cDist'); if (r && document.activeElement !== r) { r.value = s.raceDistanceM; $('cDistVal').textContent = V3.fmtMeters(s.raceDistanceM); }
      document.querySelectorAll('[data-env]').forEach(function (el) { el.classList.toggle('on', el.dataset.env === s.theme); });
      syncMods();
      if (s.audio && $('cSfxTg')) {
        var on = s.audio.sfxMasterOn !== false, vol = s.audio.sfxMasterVol != null ? s.audio.sfxMasterVol : 0.7;
        $('cSfxTg').textContent = 'المؤثرات: ' + (on ? 'مفعّلة' : 'مكتومة');
        var r = $('cSfxVol'); if (document.activeElement !== r) { r.value = vol; $('cSfxV').textContent = Math.round(vol * 100) + '%'; }
      }
    },
  };
  try { if (typeof socket !== 'undefined' && socket && !sock) window.__v3c.onSocket(socket); } catch (_) {}
})();
