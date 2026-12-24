/* v3 3D helpers (lighting, sky extras, lane lines, gates, shadows, glow, clamps). Pure functions taking THREE. */
(function () {
  'use strict';
  function canvasTex(THREE, w, h, draw) {
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    var t = new THREE.CanvasTexture(c);
    t.anisotropy = 1;
    return t;
  }
  var cache = {};
  function radialTex(THREE, key, stops) {
    if (cache[key]) return cache[key];
    cache[key] = canvasTex(THREE, 64, 64, function (g, w, h) {
      var gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
      stops.forEach(function (s) { gr.addColorStop(s[0], s[1]); });
      g.fillStyle = gr; g.fillRect(0, 0, w, h);
    });
    return cache[key];
  }

  function blobShadow(THREE) {
    var tex = radialTex(THREE, 'blob', [[0, 'rgba(0,0,0,0.55)'], [0.6, 'rgba(0,0,0,0.25)'], [1, 'rgba(0,0,0,0)']]);
    var m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    m.renderOrder = 1;
    return m;
  }

  function glowSprite(THREE, color, size) {
    var key = 'glow' + color;
    var tex = radialTex(THREE, key, [[0, color], [0.35, color.replace('1)', '0.45)')], [1, color.replace('1)', '0)')]]);
    var s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    s.scale.set(size, size, 1);
    return s;
  }

  function banner(THREE, text, sub, w, h, bg, fg) {
    var tex = canvasTex(THREE, 512, Math.round(512 * h / w), function (g, cw, ch) {
      var gr = g.createLinearGradient(0, 0, cw, 0);
      gr.addColorStop(0, bg[0]); gr.addColorStop(1, bg[1]);
      g.fillStyle = gr; g.fillRect(0, 0, cw, ch);
      g.fillStyle = 'rgba(255,255,255,0.18)'; g.fillRect(0, 0, cw, 6); g.fillRect(0, ch - 6, cw, 6);
      g.fillStyle = fg; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = '900 ' + Math.round(ch * (sub ? 0.46 : 0.6)) + 'px "Segoe UI",Tahoma,Arial,sans-serif';
      g.fillText(text, cw / 2, sub ? ch * 0.38 : ch / 2);
      if (sub) { g.font = '800 ' + Math.round(ch * 0.28) + 'px "Segoe UI",Tahoma,Arial,sans-serif'; g.fillText(sub, cw / 2, ch * 0.76); }
    });
    return new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }));
  }

  function label(THREE, text, scale) {
    var tex = canvasTex(THREE, 128, 48, function (g, w, h) {
      g.fillStyle = 'rgba(10,22,68,0.72)'; g.fillRect(0, 8, w, h - 16);
      g.direction = 'ltr'; g.fillStyle = '#ffe89e'; g.font = '800 26px Tahoma,Arial,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, w / 2, h / 2);
    });
    var m = new THREE.Mesh(new THREE.PlaneGeometry(1.6 * scale, 0.6 * scale), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    return m;
  }

  function dashTexture(THREE) {
    if (cache.dash) return cache.dash;
    var t = canvasTex(THREE, 64, 8, function (g, w, h) {
      g.clearRect(0, 0, w, h); g.fillStyle = '#fff'; g.fillRect(0, 0, w * 0.55, h);
    });
    t.wrapS = THREE.RepeatWrapping; t.repeat.set(1, 1);
    cache.dash = t; return t;
  }

  function niceStep(distanceM, maxTicks) {
    var steps = [50, 100, 250, 500, 1000, 2000, 2500, 5000];
    maxTicks = maxTicks || 8;
    for (var i = 0; i < steps.length; i++) if (distanceM / steps[i] <= maxTicks) return steps[i];
    return 5000;
  }

  /** Lane lines (dashed), edge lines, start/finish gates, distance banner and ticks. */
  function buildTrackDressing(THREE, o) {
    var q = o.q, L = o.TRACK_LEN, W = o.totalW, laneW = o.laneW, cx = o.centerX, D = o.distanceM, g = o.layerTrack;
    var lines = new THREE.Group();
    var len = L + o.LABEL_PAD + 1;
    if (q.dashLines) {
      var dt = dashTexture(THREE).clone(); dt.needsUpdate = true; dt.wrapS = THREE.RepeatWrapping; dt.repeat.set(len / 1.0, 1);
      var dm = new THREE.MeshBasicMaterial({ map: dt, transparent: true, opacity: 0.55, depthWrite: false });
      for (var i = 1; i < o.count; i++) {
        var z = -W / 2 + laneW * i;
        var p = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.06), dm);
        p.rotation.x = -Math.PI / 2; p.position.set(cx, 0.03, z); lines.add(p);
      }
    }
    var edgeMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    [-W / 2, W / 2].forEach(function (z) {
      var e = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.12), edgeMat);
      e.rotation.x = -Math.PI / 2; e.position.set(cx, 0.032, z); lines.add(e);
    });
    g.add(lines);

    // Distance ticks along the track: 0 at start line, D at finish line
    if (q.ticks) {
      var step = niceStep(D);
      for (var d = step; d < D - step * 0.25; d += step) {
        var x = -L / 2 + (d / D) * L;
        var bar = new THREE.Mesh(new THREE.PlaneGeometry(0.1, W), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.35, depthWrite: false }));
        bar.rotation.x = -Math.PI / 2; bar.position.set(x, 0.028, 0); g.add(bar);
        var lb = label(THREE, d >= 1000 ? (d / 1000) + ' كم' : d + ' م', 1);
        lb.position.set(x, 0.16, W / 2 + 1.0); g.add(lb);
      }
    }

    // Finish banner on the arch crossbar + start gate
    var fb = banner(THREE, '🏁 خط النهاية', o.distLabel, W + 1.2, 1.0, ['#111827', '#1f2937'], '#ffe89e');
    fb.rotation.y = Math.PI / 2; fb.position.set(L / 2 + 0.4 - 0.33, 4.0, 0); g.add(fb);
    var fb2 = fb.clone(); fb2.position.x = L / 2 + 0.4 + 0.33; g.add(fb2);

    var gateMat = new THREE.MeshStandardMaterial({ color: '#48a828', flatShading: true, roughness: 0.4, metalness: 0.2 });
    var gx = -L / 2 - 0.55;
    var pl = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3.0, 0.2), gateMat);
    pl.position.set(gx, 1.5, -W / 2 - 0.55);
    var pr = pl.clone(); pr.position.z = W / 2 + 0.55;
    var cb = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.42, W + 1.45), gateMat);
    cb.position.set(gx, 3.0, 0);
    g.add(pl, pr, cb);
    var sb = banner(THREE, 'انطلاق', null, W + 0.9, 0.7, ['#166534', '#22c55e'], '#ffffff');
    sb.rotation.y = Math.PI / 2; sb.position.set(gx - 0.23, 3.0, 0); g.add(sb);
    var sb2 = sb.clone(); sb2.position.x = gx + 0.23; g.add(sb2);
  }

  /** Sun disc + soft drifting clouds. */
  function buildSkyExtras(THREE, layerSky, q, sunDir, envAnims, theme) {
    if (!q.glow) return;
    var sun = glowSprite(THREE, 'rgba(255,240,190,1)', 38);
    sun.material.opacity = theme === 'ice' ? 0.55 : 0.9;
    sun.position.copy(sunDir).normalize().multiplyScalar(150);
    layerSky.add(sun);
    if (!q.clouds) return;
    var ctex = radialTex(THREE, 'cloud', [[0, 'rgba(255,255,255,0.85)'], [0.55, 'rgba(255,255,255,0.35)'], [1, 'rgba(255,255,255,0)']]);
    var clouds = [];
    for (var i = 0; i < q.clouds; i++) {
      var s = new THREE.Sprite(new THREE.SpriteMaterial({ map: ctex, transparent: true, opacity: 0.55, depthWrite: false, fog: false }));
      var sz = 26 + (i * 7) % 18;
      s.scale.set(sz, sz * 0.42, 1);
      s.position.set(-140 + (i * 53) % 280, 48 + (i * 11) % 22, -90 - (i * 17) % 60);
      layerSky.add(s); clouds.push(s);
    }
    envAnims.push(function (t) {
      for (var k = 0; k < clouds.length; k++) {
        clouds[k].position.x += 0.01 + k * 0.0015;
        if (clouds[k].position.x > 160) clouds[k].position.x = -160;
      }
    });
  }

  /** Normalise a loaded GLB so every model has the same footprint and heading. Returns void. */
  function normalizeCarModel(THREE, model, o) {
    o = o || {};
    var targetLen = o.length || 1.35, maxW = o.maxWidth || 0.95, maxH = o.maxHeight || 0.8;
    model.rotation.set(0, Math.PI / 2, 0);   // Kenney forward +Z -> track direction +X
    model.scale.setScalar(1);
    model.position.set(0, 0, 0);
    model.updateMatrixWorld(true);
    var box = new THREE.Box3().setFromObject(model);
    var size = new THREE.Vector3(); box.getSize(size);
    if (!(size.x > 0 && size.y > 0 && size.z > 0)) { model.scale.setScalar(0.66); return; }
    var s = Math.min(targetLen / size.x, maxW / size.z, maxH / size.y);
    model.scale.setScalar(s);
    model.updateMatrixWorld(true);
    box.setFromObject(model);
    var c = new THREE.Vector3(); box.getCenter(c);
    model.position.x -= c.x;
    model.position.z -= c.z;
    model.position.y -= box.min.y;
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }


  function stripeTex(THREE, key, a, b, w, h, n) {
    if (cache[key]) return cache[key];
    var t = canvasTex(THREE, w, h, function (g, cw, ch) {
      var sw = cw / n;
      for (var i = 0; i < n; i++) { g.fillStyle = i % 2 ? b : a; g.fillRect(i * sw, 0, sw + 1, ch); }
    });
    t.wrapS = THREE.RepeatWrapping; cache[key] = t; return t;
  }
  function windowTex(THREE) {
    if (cache.win) return cache.win;
    var t = canvasTex(THREE, 64, 128, function (g, w, h) {
      g.fillStyle = '#d8dee9'; g.fillRect(0, 0, w, h);
      for (var y = 6; y < h - 6; y += 16) for (var x = 6; x < w - 6; x += 14) {
        g.fillStyle = ((x * 7 + y * 3) % 5 === 0) ? '#ffd86b' : '#3b5b8c'; g.fillRect(x, y, 8, 9);
      }
    });
    t.wrapS = t.wrapT = THREE.RepeatWrapping; cache.win = t; return t;
  }
  function rnd(seed) { var x = Math.sin(seed * 127.1) * 43758.5453; return x - Math.floor(x); }

  /** Curbs, sidewalks, side barriers and light background buildings -> one arcade road. */
  function buildRoadside(THREE, o) {
    var q = o.q, L = o.TRACK_LEN, W = o.totalW, cx = o.centerX, g = o.layerTrack;
    var len = L + o.LABEL_PAD + 2;
    var grp = new THREE.Group();
    // curbs (red/white)
    var ct = stripeTex(THREE, 'curb', '#e11d2e', '#ffffff', 128, 8, 16).clone(); ct.needsUpdate = true; ct.repeat.set(len / 1.6, 1);
    var cm = new THREE.MeshBasicMaterial({ map: ct });
    // sidewalks + barriers
    var walkMat = new THREE.MeshLambertMaterial({ color: o.palette.walk, flatShading: true });
    var bt = stripeTex(THREE, 'barrier', o.palette.b1, '#f8fafc', 128, 16, 8).clone(); bt.needsUpdate = true; bt.repeat.set(len / 3, 1);
    var bm = new THREE.MeshLambertMaterial({ map: bt });
    [-1, 1].forEach(function (sd) {
      var curb = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.3), cm);
      curb.rotation.x = -Math.PI / 2; curb.position.set(cx, 0.036, sd * (W / 2 + 0.17)); grp.add(curb);
      var walk = new THREE.Mesh(new THREE.BoxGeometry(len, 0.12, 1.5), walkMat);
      walk.position.set(cx, 0.06, sd * (W / 2 + 1.07)); grp.add(walk);
      var bar = new THREE.Mesh(new THREE.BoxGeometry(len, 0.5, 0.18), bm);
      bar.position.set(cx, 0.37, sd * (W / 2 + 1.95)); grp.add(bar);
      if (q.glow) {
        for (var x = -L / 2 - 4; x < L / 2 + 4; x += 6) {   // posts
          var post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.7, 0.26), walkMat);
          post.position.set(x, 0.35, sd * (W / 2 + 1.95)); grp.add(post);
        }
      }
    });
    // background buildings (few, instanced-free, shared material)
    var n = q.level === 'light' ? 3 : q.level === 'high' ? 11 : 7;
    var wt = windowTex(THREE);
    var shared = {};
    [-1, 1].forEach(function (sd) {
      for (var i = 0; i < n; i++) {
        var seed = i * 3.7 + (sd > 0 ? 11 : 0);
        var near = sd > 0;   // camera side: keep low so cars stay visible
        var w = 2.4 + rnd(seed) * 2.2, h = near ? 1.6 + rnd(seed + 1) * 1.8 : 3 + rnd(seed + 1) * 6, d = 2 + rnd(seed + 2) * 1.6;
        var col = o.palette.buildings[Math.floor(rnd(seed + 3) * o.palette.buildings.length)];
        var key = col + Math.round(h);
        if (!shared[key]) {
          var t = wt.clone(); t.needsUpdate = true; t.repeat.set(Math.max(1, Math.round(w / 1.2)), Math.max(1, Math.round(h / 1.6)));
          shared[key] = new THREE.MeshLambertMaterial({ color: col, map: t, flatShading: true });
        }
        var b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), shared[key]);
        var x = -L / 2 - 3 + (i + rnd(seed + 4) * 0.5) * ((L + 8) / n);
        b.position.set(x, h / 2, sd * (W / 2 + (near ? 7.5 : 5.2) + rnd(seed + 5) * 2.5));
        grp.add(b);
      }
    });
    g.add(grp);
  }

  /** Light white smoke / speed puffs behind boosting cars. Pool size scales with quality. */
  function createTrails(THREE, layer, q) {
    var per = q.level === 'light' ? 2 : q.level === 'high' ? 9 : 5;
    var tex = radialTex(THREE, 'smoke', [[0, 'rgba(255,255,255,0.9)'], [0.5, 'rgba(255,255,255,0.4)'], [1, 'rgba(255,255,255,0)']]);
    var pools = {};
    var api = {
      add: function (code) {
        var arr = [];
        for (var i = 0; i < per; i++) {
          var s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
          s.visible = false; s.userData = { life: 0 }; layer.add(s); arr.push(s);
        }
        pools[code] = { arr: arr, next: 0, last: 0 };
      },
      update: function (code, mesh, boosting, now, dt) {
        var p = pools[code]; if (!p) return;
        if (boosting && now - p.last > (q.level === 'light' ? 220 : 110)) {
          p.last = now;
          var s = p.arr[p.next++ % p.arr.length];
          s.userData.life = 1;
          s.position.set(mesh.position.x - 0.55, 0.22, mesh.position.z + (Math.random() - 0.5) * 0.12);
          s.scale.set(0.25, 0.25, 1); s.visible = true;
        }
        for (var i = 0; i < p.arr.length; i++) {
          var sp = p.arr[i]; if (!sp.visible) continue;
          sp.userData.life -= dt * 1.5;
          if (sp.userData.life <= 0) { sp.visible = false; sp.material.opacity = 0; continue; }
          var k = 1 - sp.userData.life;
          sp.position.x -= dt * 0.9; sp.position.y += dt * 0.35;
          var sc = 0.25 + k * 0.8; sp.scale.set(sc, sc, 1);
          sp.material.opacity = sp.userData.life * 0.55;
        }
      },
    };
    return api;
  }

  window.V3_3D = {
    blobShadow: blobShadow, glowSprite: glowSprite, banner: banner,
    buildTrackDressing: buildTrackDressing, buildRoadside: buildRoadside, createTrails: createTrails, buildSkyExtras: buildSkyExtras,
    normalizeCarModel: normalizeCarModel, clamp: clamp, niceStep: niceStep,
  };
})();
