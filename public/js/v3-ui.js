/* v3 UI: distance, environments preview, 3D quality, gift grid, voices, AI panel, commentary. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var S = null;           // latest app state
  var sock = null;
  var built = false;
  var FX_LABEL = { boost: '⚡ دفعة', shield: '🛡️ درع', slow_rivals: '🐢 إبطاء', turbo2: '🚀 تيربو×2', sound: '🔊 صوت', media: '🎬 وسائط' };
  var SFX_AR = { cheer: 'تشجيع', horn: 'بوق', boom: 'انفجار', coin: 'عملة', whoosh: 'اندفاع' };
  function emit(patch) { try { sock && sock.emit('settings:update', patch); } catch (_) {} }
  function authHeaders() { var t = ''; try { t = authToken; } catch (_) {} return Object.assign({ 'Content-Type': 'application/json' }, t ? { 'x-control-token': t } : {}); }
  function lsGet(k, d) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (_) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }

  /* ---------------- 2D: ruler + car fit ---------------- */
  var rulerTimer = null;
  function scheduleRuler() { clearTimeout(rulerTimer); rulerTimer = setTimeout(function () { fitCars2D(); drawRuler(); }, 60); }
  function fitCars2D() {
    var layer = $('lanesLayer'); if (!layer) return;
    var n = layer.querySelectorAll('.lane').length || 1;
    var laneH = layer.clientHeight / n;
    if (!laneH) return;
    var h = Math.max(8, Math.min(26, Math.floor(laneH * 0.82)));
    layer.style.setProperty('--v3-car-h', h + 'px');
    try { refreshAllCarCurves2D(); } catch (_) {}
  }
  function drawRuler() {
    var layer = $('lanesLayer'); if (!layer || !S) return;
    var old = $('v3Ruler'); if (old) old.remove();
    var road = layer.querySelector('.lane-road'); var car = layer.querySelector('.car');
    if (!road) return;
    var lr = layer.getBoundingClientRect(), rr = road.getBoundingClientRect();
    if (!rr.width) return;
    var carW = car ? car.offsetWidth : 40;
    var off = rr.left - lr.left, W = rr.width, D = S.raceDistanceM || 2000;
    var xOf = function (f) { return off + 0.94 * f * W + 0.9 * carW; };   // car front at progress f
    var box = document.createElement('div'); box.id = 'v3Ruler';
    var step = V3_3D.niceStep(D), html = '<div class="start" style="left:' + xOf(0).toFixed(1) + 'px"></div>';
    for (var d = step; d < D - step * 0.25; d += step) {
      html += '<div class="tick" style="left:' + xOf(d / D).toFixed(1) + 'px"><b>' + (d >= 1000 ? d / 1000 + ' كم' : d + ' م') + '</b></div>';
    }
    html += '<div class="finish" style="left:' + xOf(1).toFixed(1) + 'px"><b>🏁 ' + V3.fmtMeters(D) + '</b></div>';
    box.innerHTML = html; layer.appendChild(box);
  }

  function updateBadge() {
    if (!S) return;
    var tb = $('timerBadge'); if (!tb) return;
    var b = $('v3DistBadge');
    if (!b) { b = document.createElement('span'); b.id = 'v3DistBadge'; tb.parentNode.insertBefore(b, tb.nextSibling); }
    var lead = 0; (S.activeCountries || []).forEach(function (c) { lead = Math.max(lead, Number(S.progress[c]) || 0); });
    b.textContent = '📏 ' + Math.round(lead / 100 * S.raceDistanceM) + ' / ' + V3.fmtMeters(S.raceDistanceM);
  }

  /* ---------------- cards ---------------- */
  function buildDistanceCard() {
    var c = $('v3DistanceCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">📏 مسافة المضمار (2D و3D)</div>' +
      '<div class="v3-row"><span class="v3-big" id="distVal">2000 م</span><span class="muted">من 500 م إلى 10,000 م</span></div>' +
      '<input class="v3-slider" type="range" id="distRange" min="500" max="10000" step="100" value="2000" />' +
      '<div class="chip-row" style="margin-top:6px">' + [500, 1000, 2000, 5000, 10000].map(function (m) { return '<span class="chip" data-dist="' + m + '">' + V3.fmtMeters(m) + '</span>'; }).join('') + '</div>' +
      '<div class="v3-note">المسافة الأطول = تقدّم أبطأ لكل دفعة (المعيار 2000 م). تنعكس فوراً على خط النهاية والمسطرة في 2D و3D.</div>';
    var r = $('distRange'), t;
    r.addEventListener('input', function () { $('distVal').textContent = V3.fmtMeters(r.value); clearTimeout(t); t = setTimeout(function () { emit({ raceDistanceM: Number(r.value) }); }, 180); });
    c.querySelectorAll('[data-dist]').forEach(function (el) { el.addEventListener('click', function () { r.value = el.dataset.dist; $('distVal').textContent = V3.fmtMeters(r.value); emit({ raceDistanceM: Number(r.value) }); }); });
  }
  function buildEnvCard() {
    var c = $('v3EnvCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">🖼️ معاينة البيئات الخمس</div><div class="env-grid">' + V3.themes.map(function (t) {
      return '<button class="env-item" data-env="' + t.key + '"><img loading="lazy" src="' + t.thumb + '" alt="" /><span>' + t.emoji + ' ' + t.name + '</span><small>' + t.desc + '</small></button>';
    }).join('') + '</div>';
    c.querySelectorAll('[data-env]').forEach(function (el) { el.addEventListener('click', function () { emit({ theme: el.dataset.env }); try { applyTheme(el.dataset.env); } catch (_) {} }); });
  }
  function buildQualityCard() {
    var c = $('v3QualityCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">🎚️ جودة الرسومات 3D</div><div class="seg" id="qSeg">' +
      V3.quality.levels.map(function (l) { return '<button data-q="' + l + '">' + V3.quality.names[l] + '</button>'; }).join('') + '</div>' +
      '<div class="v3-note" id="qNote"></div>';
    c.querySelectorAll('[data-q]').forEach(function (b) { b.addEventListener('click', function () { V3.quality.set(b.dataset.q); syncQuality(); maybeRebuild3D(); }); });
    syncQuality();
  }
  var Q_NOTE = {
    light: 'خفيف: بدون ظلال حقيقية، 30 إطاراً/ث، دقة 1x، عناصر أقل — لـ Galaxy A10 (2GB).',
    balanced: 'متوازن: ظلال سيارات ناعمة، سماء وغيوم، خطوط متقطعة، بوابات — مناسب لـ iPad 9.',
    high: 'عالي: ظلال حقيقية من الشمس + دقة أعلى. استخدمه على الأجهزة القوية فقط.',
  };
  function syncQuality() {
    var l = V3.quality.get();
    document.querySelectorAll('#qSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.q === l); });
    var n = $('qNote'); if (n) n.textContent = Q_NOTE[l];
  }
  var rebuildT = null;
  function maybeRebuild3D() {
    clearTimeout(rebuildT);
    rebuildT = setTimeout(function () {
      try {
        if (!is3DMode || !window.THREE || !S) return;
        var key = S.theme + '|' + S.raceDistanceM + '|' + V3.quality.get() + '|' + (S.activeCountries || []).length;
        if (window.__v3Key3D !== key) rebuildThreeIfThemeChanged(S.theme, true);
      } catch (e) { console.warn('v3 rebuild', e); }
    }, 250);
  }

  /* ---------------- gifts ---------------- */
  var gSel = -1, gFilter = 'all', gSearch = '';
  function rules() { return (S && S.giftRules) || []; }
  function buildGiftCard() {
    var c = $('v3GiftCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">🎁 شبكة الهدايا وقواعدها</div>' +
      '<div class="v3-row"><input type="search" id="gSearch" class="v3-grow" placeholder="🔎 ابحث بالاسم أو الاسم الإنجليزي..." />' +
      '<button class="btn btn-green btn-sm" id="gNew">+ جديدة</button></div>' +
      '<div class="chip-row" id="gChips" style="margin-top:6px"></div>' +
      '<div class="gift-grid" id="gGrid"></div><div id="gEdit"></div>' +
      '<div class="v3-row" style="margin-top:8px"><button class="btn btn-cyan btn-sm v3-grow" id="gExport">⬇️ تصدير JSON</button>' +
      '<button class="btn btn-gold btn-sm v3-grow" id="gImport">⬆️ استيراد JSON</button>' +
      '<input type="file" id="gFile" accept="application/json,.json" style="display:none" /></div>' +
      '<div class="v3-note">اسم تيك توك الإنجليزي (مثل Rose) يُضاف في خانة «المطابقة» لتعمل الهدية الحقيقية.</div>';
    $('gSearch').addEventListener('input', function (e) { gSearch = e.target.value.trim().toLowerCase(); renderGifts(); });
    $('gNew').addEventListener('click', function () {
      var next = rules().concat([{ id: 'g_' + Date.now(), name: 'هدية جديدة', match: '', coins: 1, boost: 5, tag: 'مخصص', icon: '🎁', durationSec: 8, effects: ['boost'], sfx: 'cheer', mediaId: '' }]);
      gSel = next.length - 1; emit({ giftRules: next });
    });
    $('gExport').addEventListener('click', function () {
      var blob = new Blob([JSON.stringify({ version: 3, giftRules: rules() }, null, 2)], { type: 'application/json' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'gift-rules.json'; document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    });
    $('gImport').addEventListener('click', function () { $('gFile').click(); });
    $('gFile').addEventListener('change', function (e) {
      var f = e.target.files[0]; if (!f) return;
      if (f.size > 200000) { alert('الملف كبير جداً'); return; }
      f.text().then(function (t) {
        var j = JSON.parse(t); var list = Array.isArray(j) ? j : j.giftRules;
        if (!Array.isArray(list) || !list.length) throw new Error('صيغة غير صحيحة');
        emit({ giftRules: list.slice(0, 40) }); toast('✅ تم استيراد ' + Math.min(40, list.length) + ' قاعدة');
      }).catch(function (err) { alert('تعذّر الاستيراد: ' + err.message); });
      e.target.value = '';
    });
  }
  function renderGifts() {
    var grid = $('gGrid'); if (!grid) return;
    var tags = ['all']; rules().forEach(function (g) { if (g.tag && tags.indexOf(g.tag) < 0) tags.push(g.tag); });
    $('gChips').innerHTML = tags.map(function (t) { return '<span class="chip ' + (t === gFilter ? 'on' : '') + '" data-tag="' + esc(t) + '">' + (t === 'all' ? 'الكل' : esc(t)) + '</span>'; }).join('');
    $('gChips').querySelectorAll('[data-tag]').forEach(function (el) { el.addEventListener('click', function () { gFilter = el.dataset.tag; renderGifts(); }); });
    var html = '';
    rules().forEach(function (g, i) {
      if (gFilter !== 'all' && g.tag !== gFilter) return;
      var hay = (g.name + ' ' + (g.match || '') + ' ' + g.id).toLowerCase();
      if (gSearch && hay.indexOf(gSearch) < 0) return;
      var fx = (g.effects || ['boost']).map(function (e) { return (FX_LABEL[e] || '').split(' ')[0]; }).join('');
      html += '<div class="gift-tile ' + (i === gSel ? 'sel' : '') + '" data-gi="' + i + '"><div class="ic">' + esc(g.icon || '🎁') + '</div><div class="nm">' + esc(g.name) + '</div><div class="mt">' + esc(g.coins) + '🪙 · +' + esc(g.boost) + '</div><div class="fx">' + fx + '</div></div>';
    });
    grid.innerHTML = html || '<div class="muted" style="grid-column:1/-1">لا توجد نتائج</div>';
    grid.querySelectorAll('[data-gi]').forEach(function (el) { el.addEventListener('click', function () { gSel = Number(el.dataset.gi); renderGifts(); }); });
    renderGiftEdit();
  }
  function renderGiftEdit() {
    var box = $('gEdit'); if (!box) return;
    var g = rules()[gSel];
    if (!g) { box.innerHTML = ''; return; }
    var media = (S.relayMedia || []);
    box.innerHTML = '<div class="gift-edit"><div class="v3-row">' +
      '<label class="v3-grow">الاسم<input id="geName" value="' + esc(g.name) + '" /></label>' +
      '<label style="width:60px">الأيقونة<input id="geIcon" value="' + esc(g.icon) + '" /></label></div>' +
      '<label>مطابقة تيك توك (أسماء إنجليزية مفصولة بفاصلة)<input id="geMatch" value="' + esc(g.match || '') + '" placeholder="Rose, Finger Heart" /></label>' +
      '<div class="v3-row"><label class="v3-grow">العملات<input type="number" id="geCoins" value="' + esc(g.coins) + '" /></label>' +
      '<label class="v3-grow">الدفعة<input type="number" id="geBoost" value="' + esc(g.boost) + '" /></label>' +
      '<label class="v3-grow">المدة (ث)<input type="number" id="geDur" value="' + esc(g.durationSec || 8) + '" min="3" max="60" /></label></div>' +
      '<div class="fx-checks">' + Object.keys(FX_LABEL).map(function (k) { return '<label><input type="checkbox" data-fx="' + k + '" ' + ((g.effects || ['boost']).indexOf(k) >= 0 ? 'checked' : '') + ' />' + FX_LABEL[k] + '</label>'; }).join('') + '</div>' +
      '<div class="v3-row"><label class="v3-grow">الصوت<select id="geSfx">' + Object.keys(SFX_AR).map(function (k) { return '<option value="' + k + '"' + (g.sfx === k ? ' selected' : '') + '>' + SFX_AR[k] + '</option>'; }).join('') + '</select></label>' +
      '<label class="v3-grow">الوسائط<select id="geMedia"><option value="">— بدون —</option>' + media.map(function (m) { return '<option value="' + esc(m.id) + '"' + (g.mediaId === m.id ? ' selected' : '') + '>' + esc(m.name) + '</option>'; }).join('') + '</select></label></div>' +
      '<div class="v3-row" style="margin-top:6px"><button class="btn btn-green btn-sm v3-grow" id="geSave">حفظ</button><button class="btn btn-cyan btn-sm" id="geTest">تجربة</button><button class="btn btn-danger btn-sm" id="geDel">حذف</button></div></div>';
    $('geSave').addEventListener('click', function () {
      var next = rules().slice();
      var fx = Array.prototype.map.call(box.querySelectorAll('[data-fx]:checked'), function (x) { return x.dataset.fx; });
      next[gSel] = Object.assign({}, g, { name: $('geName').value.trim() || g.name, icon: $('geIcon').value.trim() || '🎁', match: $('geMatch').value.trim(), coins: Number($('geCoins').value) || 1, boost: Number($('geBoost').value) || 1, durationSec: Number($('geDur').value) || 8, effects: fx.length ? fx : ['boost'], sfx: $('geSfx').value, mediaId: $('geMedia').value });
      emit({ giftRules: next }); toast('تم الحفظ');
    });
    $('geTest').addEventListener('click', function () { try { sock.emit('simulate:gift', { name: 'تجربة', giftName: g.name, coins: g.coins }); } catch (_) {} });
    $('geDel').addEventListener('click', function () { var next = rules().slice(); next.splice(gSel, 1); gSel = -1; emit({ giftRules: next }); });
  }

  /* ---------------- voices / TTS ---------------- */
  var VOICES = {
    'ar-SA-HamedNeural': { label: 'حامد — رجل (سعودي)', icon: '👨', gender: 'm', pitch: 0.85, rate: 0.98 },
    'ar-EG-ShakirNeural': { label: 'شاكر — رجل (مصري)', icon: '🧔', gender: 'm', pitch: 0.7, rate: 1.06 },
    'ar-SA-ZariyahNeural': { label: 'زارية — امرأة (سعودية)', icon: '👩', gender: 'f', pitch: 1.25, rate: 1.0 },
    'ar-EG-SalmaNeural': { label: 'سلمى — امرأة (مصرية)', icon: '👩‍🦰', gender: 'f', pitch: 1.4, rate: 1.1 },
  };
  var prefs = lsGet('v3_voice_prefs', {});
  var serverFailUntil = 0;
  function pref(id) { return Object.assign({ rate: 1, mute: false }, prefs[id] || {}); }
  function savePref(id, p) { prefs[id] = Object.assign(pref(id), p); lsSet('v3_voice_prefs', prefs); }
  function currentVoice() { var v = S && S.audio && S.audio.voiceId; return VOICES[v] ? v : 'ar-SA-HamedNeural'; }

  var q = [], speaking = false, curAudio = null;
  function say(text, voiceId, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var p = pref(voiceId);
      if (p.mute && !opts.force) return resolve();
      var engine = (S && S.audio && S.audio.ttsEngine) || 'auto';
      var vol = S && S.audio && S.audio.volume != null ? S.audio.volume : 0.9;
      var maxMs = ((S && S.audio && S.audio.ttsMaxSec) || 6) * 1000 + 2500;
      var baseRate = ((S && S.audio && S.audio.ttsRate) || 1.05) / 1.05;
      var rate = Math.max(0.6, Math.min(1.6, p.rate * baseRate));
      var done = false, kill;
      function fin() { if (done) return; done = true; clearTimeout(kill); resolve(); }
      function viaWebSpeech() {
        if (!('speechSynthesis' in window)) return fin();
        var prof = VOICES[voiceId];
        var u = new SpeechSynthesisUtterance(text);
        u.lang = (voiceId.indexOf('ar-EG') === 0) ? 'ar-EG' : 'ar-SA';
        var vs = speechSynthesis.getVoices().filter(function (v) { return /^ar/i.test(v.lang); });
        if (vs.length) {
          var wantF = prof.gender === 'f';
          var guess = vs.filter(function (v) { return wantF ? /female|zariyah|salma|laila|maged.*f|hoda/i.test(v.name) : /male|hamed|shakir|maged|tarik|naayf/i.test(v.name) && !/female/i.test(v.name); });
          var pickList = guess.length ? guess : vs;
          u.voice = pickList.filter(function (v) { return v.lang.toLowerCase() === u.lang.toLowerCase(); })[0] || pickList[0];
        }
        u.rate = Math.max(0.5, Math.min(2, prof.rate * rate));
        u.pitch = Math.max(0, Math.min(2, prof.pitch));
        u.volume = vol;
        u.onend = u.onerror = fin;
        kill = setTimeout(function () { try { speechSynthesis.cancel(); } catch (_) {} fin(); }, maxMs);
        try { speechSynthesis.speak(u); } catch (_) { fin(); }
      }
      if (engine === 'browser' || Date.now() < serverFailUntil) return viaWebSpeech();
      var a = new Audio('/api/tts?voice=' + encodeURIComponent(voiceId) + '&rate=' + rate.toFixed(2) + '&text=' + encodeURIComponent(text.slice(0, 220)));
      curAudio = a; a.volume = Math.max(0, Math.min(1, vol));
      var started = false;
      kill = setTimeout(function () { try { a.pause(); } catch (_) {} if (!started) { serverFailUntil = Date.now() + 60000; viaWebSpeech(); } else fin(); }, 12000);
      a.onplaying = function () { started = true; clearTimeout(kill); kill = setTimeout(function () { try { a.pause(); } catch (_) {} fin(); }, maxMs + 3000); };
      a.onended = fin;
      a.onerror = function () { clearTimeout(kill); if (engine === 'server') return fin(); serverFailUntil = Date.now() + 60000; viaWebSpeech(); };
      var pr = a.play(); if (pr && pr.catch) pr.catch(function () { clearTimeout(kill); if (engine === 'server') return fin(); viaWebSpeech(); });
    });
  }
  function pump() {
    if (speaking || !q.length) return;
    speaking = true;
    say(q.shift(), currentVoice()).then(function () { speaking = false; setTimeout(pump, 150); });
  }
  window.enqueueSpeech = function (text) {
    if (!S || !S.audio || !S.audio.ttsEnabled) return;
    text = String(text || '').trim(); if (!text) return;
    if (q.length > 5) q.shift();
    q.push(text); pump();
  };

  function buildVoiceCard() {
    var c = $('v3VoiceCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">🎙️ القارئ الصوتي (4 أصوات عربية مجانية)</div><div id="vList"></div>' +
      '<div class="v3-row"><label class="v3-grow">المحرّك<select id="vEngine"><option value="auto">تلقائي (خادم ثم المتصفح)</option><option value="server">خادم فقط</option><option value="browser">المتصفح فقط</option></select></label>' +
      '<button class="btn btn-sm btn-green" id="vTts">الصوت: --</button></div>' +
      '<div class="v3-note">إن تعذّر صوت الخادم تنتقل اللعبة تلقائياً لصوت المتصفح بنبرة وسرعة مضبوطة لكل صوت.</div>';
    $('vList').innerHTML = Object.keys(VOICES).map(function (id) {
      var v = VOICES[id];
      return '<div class="voice-item" data-v="' + id + '"><span style="font-size:24px">' + v.icon + '</span><span class="vname" data-pick="' + id + '">' + v.label + '</span>' +
        '<div class="vctl"><span class="muted">سرعة</span><input type="range" min="0.7" max="1.4" step="0.05" data-rate="' + id + '" value="' + pref(id).rate + '" /><b data-rv="' + id + '">' + pref(id).rate + '</b>' +
        '<button class="btn btn-sm" data-mute="' + id + '"></button><button class="btn btn-cyan btn-sm" data-test="' + id + '">🔊 اختبار</button></div></div>';
    }).join('');
    c.querySelectorAll('[data-pick]').forEach(function (el) { el.addEventListener('click', function () { emit({ audio: { voiceId: el.dataset.pick } }); }); });
    c.querySelectorAll('[data-rate]').forEach(function (el) { el.addEventListener('input', function () { savePref(el.dataset.rate, { rate: Number(el.value) }); c.querySelector('[data-rv="' + el.dataset.rate + '"]').textContent = el.value; }); });
    c.querySelectorAll('[data-mute]').forEach(function (el) { el.addEventListener('click', function () { savePref(el.dataset.mute, { mute: !pref(el.dataset.mute).mute }); syncVoices(); }); });
    c.querySelectorAll('[data-test]').forEach(function (el) { el.addEventListener('click', function () { say('مرحباً بكم في سباق الدول العربية! انطلقوا!', el.dataset.test, { force: true }); }); });
    $('vEngine').addEventListener('change', function (e) { emit({ audio: { ttsEngine: e.target.value } }); });
    $('vTts').addEventListener('click', function () { emit({ audio: { ttsEnabled: !(S.audio && S.audio.ttsEnabled) } }); });
  }
  function syncVoices() {
    if (!S || !$('vList')) return;
    var cur = currentVoice();
    document.querySelectorAll('.voice-item').forEach(function (el) {
      var id = el.dataset.v; el.classList.toggle('on', id === cur);
      var m = el.querySelector('[data-mute]'); m.textContent = pref(id).mute ? '🔇 مكتوم' : '🔈 يعمل';
    });
    $('vEngine').value = S.audio.ttsEngine || 'auto';
    $('vTts').textContent = 'القراءة الصوتية: ' + (S.audio.ttsEnabled ? 'مفعّلة' : 'متوقفة');
  }

  /* ---------------- AI card ---------------- */
  function buildAiCard() {
    var c = $('v3AiCard'); if (!c) return;
    c.innerHTML = '<div class="section-title">✨ الذكاء الاصطناعي الشامل</div><div id="aiStat" class="muted"></div>' +
      '<div class="v3-row" style="margin-top:6px"><button class="btn btn-sm btn-cyan" id="aiCommTg">التعليق الحي: --</button>' +
      '<button class="btn btn-sm btn-gold v3-grow" id="aiSugGift">🎁 اقترح قواعد هدايا</button><button class="btn btn-sm btn-gold v3-grow" id="aiSugRound">💡 أفكار جولات</button></div>' +
      '<div id="aiSugOut" class="ai-list"></div><div id="aiSummary" class="v3-note" style="color:#ffe28a"></div>' +
      '<div class="v3-note">التعليق الحي: بداية، تصدّر مفاجئ، هدية قوية، آخر 10 ثوانٍ، الفائز. عند غياب المفتاح أو نفاد الحد تُستخدم جمل محلية تلقائياً.</div>';
    $('aiCommTg').addEventListener('click', function () { emit({ audio: { aiCommentary: !(S.audio && S.audio.aiCommentary) } }); });
    function suggest(kind) {
      $('aiSugOut').innerHTML = '<div>⏳ جاري التفكير...</div>';
      fetch('/api/ai/suggest', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ kind: kind }) })
        .then(function (r) { return r.json(); }).then(function (d) {
          if (!d.ok) { $('aiSugOut').innerHTML = '<div>' + esc(d.error || 'تعذّر الجلب') + '</div>'; return; }
          var items = d.items || [];
          $('aiSugOut').innerHTML = items.map(function (it, i) {
            return kind === 'gifts'
              ? '<div><span>' + esc(it.icon || '🎁') + ' <b>' + esc(it.name) + '</b> ' + esc(it.coins) + '🪙 +' + esc(it.boost) + '</span><button class="btn btn-green btn-sm" data-add="' + i + '">إضافة</button></div>'
              : '<div><span><b>' + esc(it.title) + '</b> — ' + esc(it.idea) + '</span></div>';
          }).join('') + '<div class="muted">المصدر: ' + (d.source === 'ai' ? 'Gemini' : 'اقتراحات محلية') + '</div>';
          $('aiSugOut').querySelectorAll('[data-add]').forEach(function (b) {
            b.addEventListener('click', function () { var it = items[Number(b.dataset.add)]; emit({ giftRules: rules().concat([Object.assign({ id: 'g_' + Date.now(), tag: 'مقترح', durationSec: 8 }, it)]).slice(0, 40) }); b.disabled = true; b.textContent = '✔'; });
          });
        }).catch(function () { $('aiSugOut').innerHTML = '<div>تعذّر الاتصال</div>'; });
    }
    $('aiSugGift').addEventListener('click', function () { suggest('gifts'); });
    $('aiSugRound').addEventListener('click', function () { suggest('rounds'); });
  }
  function syncAi() {
    if (!S || !$('aiStat')) return;
    var a = S.ai || {};
    function bar(u, l) { return '<div class="ai-meter"><i style="width:' + Math.min(100, Math.round(u / Math.max(1, l) * 100)) + '%"></i></div>'; }
    $('aiStat').innerHTML = (a.hasKey ? (a.breaker ? '⏸️ متوقف مؤقتاً (' + a.breaker + ' ث) — يعمل الاحتياطي المحلي' : '✅ Gemini يعمل') : '⚠️ لا يوجد GEMINI_API_KEY — الوضع المحلي') +
      (a.hasKey ? '<br/>اليوم: ' + a.usedDay + '/' + a.limitDay + bar(a.usedDay, a.limitDay) + 'الساعة: ' + a.usedHour + '/' + a.limitHour + bar(a.usedHour, a.limitHour) : '');
    $('aiCommTg').textContent = 'التعليق الحي: ' + (S.audio.aiCommentary ? 'مفعّل' : 'متوقف');
    var sm = $('aiSummary'); if (sm && S.lastSummary) sm.textContent = '📝 ملخص الجولة ' + S.lastSummary.round + ': ' + S.lastSummary.text;
  }

  /* ---------------- misc ---------------- */
  function toast(m) { try { showToast(m); } catch (_) {} }
  function commentary(text) {
    var el = $('v3Commentary');
    if (!el) { el = document.createElement('div'); el.id = 'v3Commentary'; document.body.appendChild(el); }
    el.textContent = '🎙️ ' + text; el.classList.add('show');
    clearTimeout(el._t); el._t = setTimeout(function () { el.classList.remove('show'); }, 6000);
  }
  var SFX = { cheer: [[660, .08], [880, .1], [1040, .14]], horn: [[330, .25]], boom: [[110, .3]], coin: [[1320, .06], [1760, .1]], whoosh: [[900, .05], [500, .08], [250, .12]] };
  function playSfx(name) {
    var seq = SFX[name] || SFX.cheer, t = 0;
    seq.forEach(function (n) { setTimeout(function () { try { playBeep(n[0], n[1], name === 'boom' ? 'sawtooth' : 'triangle'); } catch (_) {} }, t); t += n[1] * 1000 + 20; });
  }

  function syncAll() {
    if (!S) return;
    var r = $('distRange'); if (r && document.activeElement !== r) { r.value = S.raceDistanceM; $('distVal').textContent = V3.fmtMeters(S.raceDistanceM); }
    document.querySelectorAll('[data-env]').forEach(function (el) { el.classList.toggle('on', el.dataset.env === S.theme); });
    syncVoices(); syncAi(); updateBadge();
  }

  var lastGiftKey = '', lastDist = 0;
  window.__v3 = {
    onState: function (s) {
      S = s;
      if (!built) { built = true; buildDistanceCard(); buildEnvCard(); buildQualityCard(); buildGiftCard(); buildVoiceCard(); buildAiCard(); }
      var gk = JSON.stringify(s.giftRules) + (s.relayMedia || []).length;
      if (gk !== lastGiftKey) { lastGiftKey = gk; renderGifts(); }
      syncAll();
      if (s.raceDistanceM !== lastDist) { lastDist = s.raceDistanceM; scheduleRuler(); }
      maybeRebuild3D();
    },
    onSocket: function (s) {
      sock = s;
      s.on('ai:commentary', function (d) { if (d && d.text) commentary(d.text); });
      s.on('ai:summary', function (d) { if (S) S.lastSummary = d; syncAi(); });
      s.on('fx:sound', function (d) { playSfx(d && d.sfx); });
      s.on('fx:status', function (d) {
        var lbl = d.kind === 'turbo2' ? '🚀 تيربو مضاعف' : '🐢 إبطاء المنافسين';
        toast(lbl + ' — ' + (d.actor || '') + ' (' + d.durationSec + ' ث)');
      });
    },
  };
  window.addEventListener('resize', scheduleRuler);
  document.addEventListener('DOMContentLoaded', function () {
    var layer = $('lanesLayer');
    if (layer) new MutationObserver(function (m) {
      if (m.some(function (x) { return Array.prototype.some.call(x.addedNodes, function (n) { return n.classList && n.classList.contains('lane'); }); })) scheduleRuler();
    }).observe(layer, { childList: true });
    scheduleRuler();
  });
  if ('speechSynthesis' in window) try { speechSynthesis.getVoices(); } catch (_) {}
})();
