"use strict";
/*
 * RAT-ENHANCED MODE — shared harness (enhanced.html).
 *
 * Owns: pane layout, one shared rAF loop, ONE SHARED ROTATION VIEW (all panes
 * always show the same theta/pitch — dragging any pane or picking an angle
 * preset turns every pane in sync), shared zoom (wheel on any pane zooms
 * all three), per-pane FPS +
 * frame-ms meters, resize handling, and the model/light/projection helpers
 * every direction module gets through `api`.
 *
 * On-screen controls (in #viewbar): angle presets 1 SIDE / 2 FRONT / 3 BACK /
 * 4 TOP / 5 3-4, and a SPIN toggle. Keys: Digit1..Digit5 = presets, Space =
 * spin on/off. Default: SIDE view, spin OFF.
 *
 * CONTRACT for direction modules (js/enhanced/<id>.js), loaded after this file:
 *
 *   window.EnhancedDirs.push({
 *     id:    "deepfield",            // must match an EXPECTED id below
 *     title: "1 · DEEP FIELD",       // pane header label
 *     mount(stage, api) {},          // build renderer DOM inside `stage`; called once
 *     resize(w, h, dpr) {},          // optional; stage CSS size changed
 *     frame(now, dt, api) {},        // render one frame (budget: keep ms low)
 *   });
 *
 * api (one object per pane, mutated in place by the harness):
 *   stage, header, controls  DOM elements (controls: spare row for your own buttons)
 *   w, h, dpr                stage size in CSS px + devicePixelRatio
 *   view                     {theta, pitch, zoom} — ALL SHARED (getters into shared
 *                            state; every pane agrees). frame() reads them; don't write.
 *   state                    persisted app state (state.rat drives the model)
 *   model                    {pts, mpts, medges, sceneYMin, sceneYMax, sceneHasHat}
 *   surface(level)           ONE seamless skin of the rat (js/enhanced/surface.js):
 *                            {pos, nrm, part, quads, tris, edges, whiskers, samples(k),
 *                            contours(axis, step), yMin, yMax, ...}; level "fine" |
 *                            "medium" | "coarse". Cached; prefer it over model.* —
 *                            the raw clouds contain every buried part shell.
 *   shadeChar(s), RAMPS, getRamp(), setRamp(name)
 *   LIGHT                    normalized light dir [x, y, z]
 *   rotPoint(p, out), rotNormal(n, out)   // rotate by the shared view into out={x,y,z}
 *   charScale(cols, rows)    // -> {scale, sceneCy, sceneH} to project into a char grid
 *   camScale()               // -> {scale, sceneCy, sceneH, camD} for canvas/perspective
 *   fitFont(cols, rows)      // max monospace font px fitting the stage for cols x rows
 *   zoomGrid(baseCols, baseRows, maxCells) // zoom-adaptive target cols/rows
 *   gridFor(fs)              // -> {fs, cw, ch, cols, rows} char-cell metrics at font size fs
 *   BAYER4                   4x4 ordered dither matrix, values 0..15
 *   fpsInfo                  {fps, ms} live harness numbers (use for adaptive quality)
 *   badge(text)              set a small header badge (e.g. current quality level)
 */
window.EnhancedDirs = window.EnhancedDirs || [];

(function () {
  const CHAR_ASPECT = 1 / 0.6; // char cell height / width, as in js/render.js
  const LIGHT = (() => {
    const l = [-0.45, 0.75, 0.6];
    const n = Math.hypot(l[0], l[1], l[2]);
    return [l[0] / n, l[1] / n, l[2] / n];
  })();
  const BAYER4 = [
    [0, 8, 2, 10],
    [12, 4, 14, 6],
    [3, 11, 1, 9],
    [15, 7, 13, 5],
  ];

  // panes are created in this order; a missing module shows a placeholder
  const EXPECTED = [
    { id: "deepfield", title: "1 · DEEP FIELD" },
    { id: "wireframe", title: "2 · WIREFRAME GLASS" },
    { id: "blueprint", title: "3 · BLUEPRINT" },
  ];

  // ---------- one shared view for every pane ----------
  // theta=0 is a side profile (rat faces +X, viewer at +Z). Spin OFF by default.
  // zoom is shared too: wheel on any pane zooms all three, like drag rotates all.
  const shared = { theta: 0, pitch: 0.12, zoom: 1 };
  let spinning = false;
  let tween = null; // {fromT, dT, fromP, toP, t0, dur}
  const PRESETS = [
    { key: "Digit1", label: "1 SIDE", t: 0, p: 0.12 },
    { key: "Digit2", label: "2 FRONT", t: -Math.PI / 2, p: 0.12 },
    { key: "Digit3", label: "3 BACK", t: Math.PI / 2, p: 0.12 },
    { key: "Digit4", label: "4 TOP", t: 0, p: 0.85 },
    { key: "Digit5", label: "5 3-4", t: 0.55, p: 0.3 },
  ];
  function applyPreset(pr) {
    let d = pr.t - shared.theta;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    tween = {
      fromT: shared.theta, dT: d,
      fromP: shared.pitch, toP: Math.max(-0.9, Math.min(0.9, pr.p)),
      t0: performance.now(), dur: 550,
    };
  }

  // measurement surface for the T3 preview browser (preview_evaluate)
  const probe = { ready: false, errors: [], panes: [], view: shared, spinning: false };
  window.__enhanced = probe;
  addEventListener("error", (e) => probe.errors.push(String(e.message || e)));

  const panesRoot = document.getElementById("panes");
  const panes = []; // {id,title,dir,section,stage,header,fpsEl,badgeEl,controls,trig,api,w,h,dpr,ms,fps,frames,lastFpsT,drag}
  let dragging = 0; // active pointer drags across all panes
  let last = performance.now();

  function makeApi(pane) {
    const api = {
      stage: pane.stage,
      header: pane.header,
      controls: pane.controls,
      // theta/pitch/zoom are shared by every pane (getters into shared state)
      view: {
        get theta() { return shared.theta; },
        get pitch() { return shared.pitch; },
        get zoom() { return shared.zoom; },
      },
      state,
      model: {
        get pts() { return pts; },
        get mpts() { return mpts; },
        get medges() { return medges; },
        get sceneYMin() { return sceneYMin; },
        get sceneYMax() { return sceneYMax; },
        get sceneHasHat() { return sceneHasHat; },
      },
      // unified smooth-union surface (js/enhanced/surface.js), cached per level
      surface: (level) => window.RatSurface.get(level),
      shadeChar,
      RAMPS,
      getRamp: () => ramp,
      setRamp: (name) => { if (RAMPS[name]) ramp = RAMPS[name]; },
      LIGHT,
      BAYER4,
      get w() { return pane.w; },
      get h() { return pane.h; },
      get dpr() { return pane.dpr; },
      get fpsInfo() { return { fps: pane.fps, ms: pane.ms }; },
      badge(text) { pane.badgeEl.textContent = text; },
      rotPoint(p, out) {
        const { cy, sy, cp, sp } = pane.trig;
        const x1 = p.x * cy + p.z * sy;
        const z1 = -p.x * sy + p.z * cy;
        out.x = x1;
        out.y = p.y * cp - z1 * sp;
        out.z = p.y * sp + z1 * cp;
        return out;
      },
      rotNormal(n, out) {
        const { cy, sy, cp, sp } = pane.trig;
        const nx1 = n.nx * cy + n.nz * sy;
        const nz1 = -n.nx * sy + n.nz * cy;
        out.x = nx1;
        out.y = n.ny * cp - nz1 * sp;
        out.z = n.ny * sp + nz1 * cp;
        return out;
      },
      charScale(cols, rows) {
        const sceneH = Math.max(3.2, sceneYMax - sceneYMin);
        const sceneCy = (sceneYMax + sceneYMin) / 2;
        const scale = shared.zoom * Math.min((rows * 0.88) / sceneH, (cols * 0.96) / (9 * CHAR_ASPECT));
        return { scale, sceneCy, sceneH };
      },
      camScale() {
        const sceneH = Math.max(3.2, sceneYMax - sceneYMin);
        const sceneCy = (sceneYMax + sceneYMin) / 2;
        const scale = shared.zoom * Math.min((pane.h * 0.88) / sceneH, (pane.w * 0.92) / 9);
        return { scale, sceneCy, sceneH, camD: 6.5 };
      },
      fitFont(cols, rows) {
        // floor 2px (not 4): zoomed-in panes need sub-4px glyphs so the
        // zoom-adaptive density actually changes the rendered grid
        return Math.max(2, Math.floor(Math.min(pane.w / (cols * 0.6), pane.h / rows)));
      },
      // zoom-adaptive grid density: zooming in renders MORE glyphs (finer
      // grid, higher fidelity), zooming out renders fewer (holds performance).
      // Returns the target cols/rows to pass to fitFont/gridFor.
      zoomGrid(baseCols, baseRows, maxCells) {
        const f = Math.sqrt(shared.zoom); // density grows with zoom, sub-linear
        let cols = Math.round(baseCols * (0.7 + 0.6 * f));
        let rows = Math.round(baseRows * (0.7 + 0.6 * f));
        const cap = maxCells || 30000;
        if (cols * rows > cap) {
          const k = Math.sqrt(cap / (cols * rows));
          cols = Math.round(cols * k);
          rows = Math.round(rows * k);
        }
        return { cols: Math.max(40, cols), rows: Math.max(14, rows) };
      },
      gridFor(fs) {
        return {
          fs,
          cw: fs * 0.6,
          ch: fs,
          cols: Math.max(8, Math.floor(pane.w / (fs * 0.6))),
          rows: Math.max(6, Math.floor(pane.h / fs)),
        };
      },
    };
    return api;
  }

  function buildPanes() {
    const byId = {};
    for (const d of window.EnhancedDirs) byId[d.id] = d;
    const order = EXPECTED.map((e) => e.id).concat(
      window.EnhancedDirs.map((d) => d.id).filter((id) => !EXPECTED.some((e) => e.id === id))
    );
    const titles = {};
    for (const e of EXPECTED) titles[e.id] = e.title;
    for (const d of window.EnhancedDirs) if (!titles[d.id]) titles[d.id] = d.title || d.id;

    for (const id of order) {
      const section = document.createElement("section");
      section.className = "pane pane-" + id;
      const header = document.createElement("header");
      const name = document.createElement("span");
      name.className = "pname";
      name.textContent = titles[id] || id;
      const badgeEl = document.createElement("span");
      badgeEl.className = "pbadge";
      const controls = document.createElement("span");
      const fpsEl = document.createElement("span");
      fpsEl.className = "pfps";
      fpsEl.textContent = "FPS --";
      header.append(name, badgeEl, controls, fpsEl);
      const stage = document.createElement("div");
      stage.className = "stage";
      section.append(header, stage);
      panesRoot.appendChild(section);

      const pane = {
        id,
        title: titles[id] || id,
        dir: byId[id] || null,
        section, stage, header, fpsEl, badgeEl, controls,
        trig: { cy: 1, sy: 0, cp: 1, sp: 0 },
        w: 1, h: 1, dpr: 1,
        ms: 0, fps: 0, frames: 0, lastFpsT: performance.now(),
        api: null,
        drag: null,
      };
      pane.api = makeApi(pane);
      panes.push(pane);
      probe.panes.push({ id, fps: 0, ms: 0, theta: shared.theta, pitch: shared.pitch, zoom: shared.zoom });

      if (!pane.dir) {
        const miss = document.createElement("div");
        miss.className = "missing";
        miss.textContent = "module js/enhanced/" + id + ".js not loaded yet";
        stage.appendChild(miss);
      } else {
        try {
          pane.dir.mount(stage, pane.api);
        } catch (err) {
          probe.errors.push(id + " mount: " + (err && err.message));
          const miss = document.createElement("div");
          miss.className = "missing";
          miss.textContent = "mount error: " + (err && err.message);
          stage.appendChild(miss);
        }
      }

      attachInput(pane);
      observeSize(pane);
    }
    wireViewbar();
    probe.ready = true;
    // test hook: pump one frame manually (headless/hidden tabs starve rAF)
    probe.pump = (now) => frame(now || performance.now());
  }

  // on-screen angle presets + spin toggle (keys 1-5 and Space work too)
  function wireViewbar() {
    const bar = document.getElementById("viewbar");
    if (!bar) return;
    for (const pr of PRESETS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "vbtn";
      b.textContent = pr.label;
      b.addEventListener("click", () => applyPreset(pr));
      bar.appendChild(b);
    }
    const spinBtn = document.createElement("button");
    spinBtn.type = "button";
    spinBtn.className = "vbtn";
    spinBtn.id = "spinBtn";
    spinBtn.textContent = "SPIN OFF";
    spinBtn.addEventListener("click", () => setSpinning(!spinning));
    bar.appendChild(spinBtn);
  }

  function setSpinning(on) {
    spinning = on;
    probe.spinning = on;
    const b = document.getElementById("spinBtn");
    if (b) {
      b.textContent = on ? "SPIN ON" : "SPIN OFF";
      b.classList.toggle("on", on);
    }
  }

  function attachInput(pane) {
    const stage = pane.stage;
    stage.addEventListener("pointerdown", (e) => {
      pane.drag = { x: e.clientX, y: e.clientY };
      dragging++;
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener("pointermove", (e) => {
      if (!pane.drag) return;
      // SHARED rotation: dragging any one pane turns every pane in sync
      shared.theta += (e.clientX - pane.drag.x) * 0.008;
      shared.pitch = Math.max(-0.9, Math.min(0.9, shared.pitch + (e.clientY - pane.drag.y) * 0.006));
      tween = null;
      pane.drag.x = e.clientX;
      pane.drag.y = e.clientY;
    });
    const end = () => {
      if (pane.drag) dragging--;
      pane.drag = null;
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      // SHARED zoom: wheel on any one pane zooms every pane in sync
      shared.zoom = Math.max(0.5, Math.min(2.5, shared.zoom * (e.deltaY > 0 ? 0.92 : 1.08)));
    }, { passive: false });
  }

  function observeSize(pane) {
    // measure once now: ResizeObserver only delivers on a rendering frame, so a
    // pane mounted in a hidden/minimized window would otherwise stay unsized
    const measure = () => {
      const r = pane.stage.getBoundingClientRect();
      pane.w = Math.max(40, r.width);
      pane.h = Math.max(40, r.height);
      pane.dpr = window.devicePixelRatio || 1;
      if (pane.dir && pane.dir.resize) {
        try { pane.dir.resize(pane.w, pane.h, pane.dpr); } catch (err) {
          probe.errors.push(pane.id + " resize: " + (err && err.message));
        }
      }
    };
    measure();
    new ResizeObserver(measure).observe(pane.stage);
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    // angle-preset tween (shortest arc on theta, smoothstep)
    if (tween) {
      const k = Math.min(1, (now - tween.t0) / tween.dur);
      const e = k * k * (3 - 2 * k);
      shared.theta = tween.fromT + tween.dT * e;
      shared.pitch = tween.fromP + (tween.toP - tween.fromP) * e;
      if (k >= 1) tween = null;
    } else if (spinning && dragging === 0) {
      shared.theta += 0.55 * dt; // spin is global and OFF by default
    }

    // one shared rotation -> every pane's trig is identical
    const cy = Math.cos(shared.theta), sy = Math.sin(shared.theta);
    const cp = Math.cos(shared.pitch), sp = Math.sin(shared.pitch);

    for (const pane of panes) {
      pane.trig.cy = cy; pane.trig.sy = sy; pane.trig.cp = cp; pane.trig.sp = sp;

      if (pane.dir && pane.dir.frame) {
        const t0 = performance.now();
        try {
          pane.dir.frame(now, dt, pane.api);
        } catch (err) {
          if (!pane.failed) {
            pane.failed = true;
            probe.errors.push(pane.id + " frame: " + (err && err.message));
          }
        }
        const ms = performance.now() - t0;
        pane.ms = pane.ms ? pane.ms * 0.9 + ms * 0.1 : ms;
      }
      pane.frames++;
      const el = now - pane.lastFpsT;
      if (el >= 500) {
        pane.fps = Math.round((pane.frames * 1000) / el);
        pane.frames = 0;
        pane.lastFpsT = now;
        pane.fpsEl.textContent = "FPS " + pane.fps + " · " + pane.ms.toFixed(1) + "ms";
        const p = probe.panes.find((q) => q.id === pane.id);
        if (p) {
          p.fps = pane.fps; p.ms = +pane.ms.toFixed(2);
          p.theta = +shared.theta.toFixed(3);
          p.pitch = +shared.pitch.toFixed(3);
          p.zoom = +shared.zoom.toFixed(3);
        }
      }
    }

    requestAnimationFrame(frame);
  }

  addEventListener("keydown", (e) => {
    const pr = PRESETS.find((p) => p.key === e.code);
    if (pr) { e.preventDefault(); applyPreset(pr); return; }
    if (e.code === "Space") { e.preventDefault(); setSpinning(!spinning); }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { buildPanes(); requestAnimationFrame(frame); });
  } else {
    buildPanes();
    requestAnimationFrame(frame);
  }
})();
