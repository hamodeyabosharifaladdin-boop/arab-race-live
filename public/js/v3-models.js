/* v3.1 model registry — add free .glb packs (e.g. Kenney CC0) WITHOUT touching game code.
   1. Drop the .glb files into /assets/models/ (textures into /assets/models/Textures/).
   2. List them in /assets/models/manifest.json (see assets/models/README.md).
   The defaults below are used when the manifest is missing or fails to load. */
(function () {
  'use strict';
  var DEFAULT_FILES = [
    'race.glb', 'race-future.glb', 'sedan-sports.glb', 'hatchback-sports.glb', 'sedan.glb', 'suv-luxury.glb', 'suv.glb',
    'taxi.glb', 'police.glb', 'kart-oobi.glb', 'kart-oodi.glb', 'kart-ooli.glb', 'kart-oopi.glb', 'kart-oozi.glb',
  ];
  var M = {
    dir: '/assets/models/',
    cars: { files: DEFAULT_FILES.slice(), defaults: { length: 1.5, maxWidth: 1.0, maxHeight: 0.85 }, overrides: {} },
    props: [],
    loaded: false,
    carOpts: function (file) {
      return Object.assign({}, M.cars.defaults, (M.cars.overrides || {})[file] || {});
    },
    carFile: function (idx) {
      var f = M.cars.files; return f[idx % f.length];
    },
  };
  function isSafeFile(f) { return typeof f === 'string' && /^[\w.\-\/]+\.(glb|gltf)$/i.test(f) && f.indexOf('..') < 0; }
  M.ready = fetch(M.dir + 'manifest.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      if (!j) return;
      if (j.dir && /^\/[\w\-\/]*\/$/.test(j.dir)) M.dir = j.dir;
      if (j.cars) {
        var files = (j.cars.files || []).filter(isSafeFile);
        if (files.length) M.cars.files = files;
        M.cars.defaults = Object.assign(M.cars.defaults, j.cars.defaults || {});
        M.cars.overrides = j.cars.overrides || {};
      }
      if (Array.isArray(j.props)) M.props = j.props.filter(function (p) { return p && isSafeFile(p.file); }).slice(0, 12);
      M.loaded = true;
    })
    .catch(function () { /* defaults stay */ });

  /** Place optional roadside props from the manifest (each: file, side, every, scale, offset, rotY, themes[]). */
  M.placeProps = function (THREE, group, o) {
    if (!M.props.length || !THREE.GLTFLoader || o.q.level === 'light') return;
    var loader = new THREE.GLTFLoader();
    M.props.forEach(function (p) {
      if (p.themes && p.themes.indexOf(o.theme) < 0) return;
      loader.load(M.dir + p.file, function (g) {
        var every = Math.max(2, Number(p.every) || 8), scale = Number(p.scale) || 1, off = Number(p.offset) || 3;
        var sides = p.side === 'left' ? [-1] : p.side === 'right' ? [1] : [-1, 1];
        var n = 0;
        for (var x = -o.TRACK_LEN / 2; x <= o.TRACK_LEN / 2 && n < 40; x += every, n++) {
          sides.forEach(function (sd) {
            var m = g.scene.clone(true);
            m.scale.setScalar(scale);
            m.rotation.y = (Number(p.rotY) || 0) + (sd < 0 ? Math.PI : 0);
            m.position.set(x, Number(p.y) || 0, sd * (o.totalW / 2 + off));
            group.add(m);
          });
        }
      }, undefined, function () { /* missing prop file: ignore */ });
    });
  };
  window.V3_MODELS = M;
})();
