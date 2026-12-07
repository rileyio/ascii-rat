"use strict";
/*
 * 3 · BLUEPRINT — technical-drawing hybrid pane for enhanced.html.
 *
 * One z-buffered <pre class="chargrid"> per frame, four passes into the same
 * grid:
 *   1. construction backdrop (horizon line, ground grid, scene bounding box,
 *      traveling sweep row) at a z sentinel far below the rat, so the rat
 *      always wins the z-test
 *   2. dim shaded solid — the shipped projection + lambert, s *= 0.45
 *   3. wireframe edge overlay (Bresenham into the same z-buffer); silhouette
 *      or crease edges draw bright, every other edge faint
 *   4. HUD text written only into cells that are still blank
 * X-RAY toggle (api.controls) hides viewer-facing surface points so the
 * interior mesh shows through. Adaptive quality drops the grid a level when
 * api.fpsInfo.ms stays high; the level is reported via api.badge().
 */
(function () {
  const CHAR_ASPECT = 1 / 0.6;   // char cell height / width, as in js/render.js
  // z sentinels: integers inside float32's exact range so === compares work
  const EMPTY = -16777216;       // cell never written this frame
  const HUDZ = -9000000;         // HUD text (below backdrop, above empty)
  const BGZ = -8000000;          // construction backdrop
  const SWEEPZ = -7999998;       // sweep row: beats backdrop, still loses to rat
  const LEVELS = [               // adaptive quality targets (cols x rows)
    { c: 150, r: 56 },
    { c: 120, r: 44 },
    { c: 100, r: 36 },
    { c: 80, r: 28 },
  ];
  const CLS_CARVE = 1, CLS_FUR = 2, CLS_CAP = 3;

  // lookup table for pow(s, 0.85), the per-point lambert curve
  const POW = new Float32Array(256);
  for (let i = 0; i < 256; i++) POW[i] = Math.pow(i / 255, 0.85);

  let api = null, pre = null, xrayBtn = null;
  let xray = false, failed = false;
  let level = 0, cols = 0, rows = 0, scale = 1, sceneCy = 0;
  let zbuf = null, chars = null, cls = null, spanDirty = false;
  const tp = { x: 0, y: 0, z: 0 }, tn = { x: 0, y: 0, z: 0 }, wk = { x: 0, y: 0, z: 0 };
  // per-frame projection cache for the wireframe mesh points
  let mcol = null, mrow = null, mz = null, mnx = null, mny = null, mnz = null;
  let frames = 0, goodStreak = 0;

  function setup() {
    const t = LEVELS[level];
    const g = api.gridFor(api.fitFont(t.c, t.r));
    cols = g.cols; rows = g.rows;
    pre.style.fontSize = g.fs + "px";
    zbuf = new Float32Array(cols * rows);
    chars = new Array(cols * rows);
    cls = new Uint8Array(cols * rows);
    api.badge("Q" + level + " " + cols + "x" + rows);
  }

  // project one world point and stamp a char if its z wins the cell
  function plot(wx, wy, wz, ch, zv) {
    wk.x = wx; wk.y = wy; wk.z = wz;
    api.rotPoint(wk, tp);
    const col = Math.round(cols / 2 + tp.x * scale * CHAR_ASPECT);
    if (col < 0 || col >= cols) return;
    const row = Math.round(rows / 2 - (tp.y - sceneCy) * scale);
    if (row < 0 || row >= rows) return;
    const idx = row * cols + col;
    if (zv > zbuf[idx]) { zbuf[idx] = zv; chars[idx] = ch; }
  }

  function backdrop(now, model) {
    // horizon: the world x-axis at y = 0, projected across all cols
    for (let x = -9; x <= 9.001; x += 0.2) plot(x, 0, 0, ".", BGZ);
    // ground grid on the y = sceneYMin - 0.02 plane, '+' at intersections
    const gy = model.sceneYMin - 0.02;
    for (let x = -6; x <= 6.001; x += 1)
      for (let z = -3.5; z <= 3.501; z += 0.2) plot(x, gy, z, ".", BGZ);
    for (let z = -3.5; z <= 3.501; z += 0.5)
      for (let x = -6; x <= 6.001; x += 0.2) plot(x, gy, z, ".", BGZ);
    for (let x = -6; x <= 6.001; x += 1)
      for (let z = -3.5; z <= 3.501; z += 0.5) plot(x, gy, z, "+", BGZ);
    // scene bounding box as a faint dotted box
    const xs = [-4.6, 4.6], ys = [model.sceneYMin, model.sceneYMax], zs = [-2.4, 2.4];
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 2; j++) {
        for (let k = 0; k <= 24; k += 2) {
          const t = k / 24;
          plot(xs[0] + (xs[1] - xs[0]) * t, ys[i], zs[j], ":", BGZ); // along x
          plot(xs[i], ys[0] + (ys[1] - ys[0]) * t, zs[j], ":", BGZ); // along y
          plot(xs[i], ys[j], zs[0] + (zs[1] - zs[0]) * t, ":", BGZ); // along z
        }
      }
    }
    // one sweep row of '=' traveling top -> bottom over ~5 s
    const sr = Math.floor(((now % 5000) / 5000) * rows);
    if (sr >= 0 && sr < rows) {
      const base = sr * cols;
      for (let c = 0; c < cols; c++) {
        const idx = base + c;
        if (SWEEPZ > zbuf[idx]) { zbuf[idx] = SWEEPZ; chars[idx] = "="; }
      }
    }
  }

  // pass 2: dim shaded solid, projected exactly like the shipped renderer
  function surface(model) {
    const pts = model.pts, L = api.LIGHT;
    const halfC = cols / 2, halfR = rows / 2;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      api.rotPoint(p, tp);
      api.rotNormal(p, tn);
      if (xray && tn.z > 0.15) continue;      // x-ray: drop viewer-facing shell
      const col = Math.round(halfC + tp.x * scale * CHAR_ASPECT);
      if (col < 0 || col >= cols) continue;
      const row = Math.round(halfR - (tp.y - sceneCy) * scale);
      if (row < 0 || row >= rows) continue;
      const idx = row * cols + col;
      const z = tp.z;
      if (z <= zbuf[idx]) continue;
      zbuf[idx] = z;
      let s;
      if (p.f !== undefined) {
        s = p.f;
      } else {
        const d = tn.x * L[0] + tn.y * L[1] + tn.z * L[2];
        s = POW[Math.max(0, Math.min(255, ((0.5 + 0.5 * d) * 255) | 0))];
        if (z < -0.4) s *= 0.55;              // dim far side, like main.js
        if (p.part === "CAP") s = 0.62 + 0.38 * s;
      }
      s *= 0.45;                              // dim so the edge overlay reads
      chars[idx] = api.shadeChar(s);
      const cl = p.carve ? CLS_CARVE : p.part === "FUR" ? CLS_FUR : p.part === "CAP" ? CLS_CAP : 0;
      cls[idx] = cl;
      if (cl) spanDirty = true;
    }
  }

  // pass 3: wireframe edge overlay into the same z-buffer
  function edges(model) {
    const mpts = model.mpts, medges = model.medges;
    const n = mpts.length;
    if (!mcol || mcol.length < n) {
      mcol = new Int32Array(n); mrow = new Int32Array(n); mz = new Float32Array(n);
      mnx = new Float32Array(n); mny = new Float32Array(n); mnz = new Float32Array(n);
    }
    const halfC = cols / 2, halfR = rows / 2;
    for (let i = 0; i < n; i++) {
      const p = mpts[i];
      api.rotPoint(p, tp);
      api.rotNormal(p, tn);
      const col = Math.round(halfC + tp.x * scale * CHAR_ASPECT);
      const row = Math.round(halfR - (tp.y - sceneCy) * scale);
      if (col < 0 || col >= cols || row < 0 || row >= rows) { mcol[i] = -1; continue; }
      mcol[i] = col; mrow[i] = row; mz[i] = tp.z;
      mnx[i] = tn.x; mny[i] = tn.y; mnz[i] = tn.z;
    }
    const BRIGHT = api.shadeChar(1), FAINT = api.shadeChar(0.22);
    for (let e = 0; e < medges.length; e += 2) {
      const ia = medges[e], ib = medges[e + 1];
      const x0 = mcol[ia], x1 = mcol[ib];
      if (x0 < 0 || x1 < 0) continue;
      const y0 = mrow[ia], y1 = mrow[ib];
      // silhouette: rotated normal z straddles 0; crease: normals differ enough
      const sil = (mnz[ia] > 0) !== (mnz[ib] > 0);
      const crease = (mnx[ia] * mnx[ib] + mny[ia] * mny[ib] + mnz[ia] * mnz[ib]) < 0.90;
      const ch = (sil || crease) ? BRIGHT : FAINT;
      const pa = mpts[ia].part, pb = mpts[ib].part;
      let cl = 0;
      if (mpts[ia].carve && mpts[ib].carve) cl = CLS_CARVE;
      else if (pa === pb) cl = pa === "FUR" ? CLS_FUR : pa === "CAP" ? CLS_CAP : 0;
      const z0 = mz[ia], z1 = mz[ib];
      const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
      const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
      const steps = Math.max(dx, dy) || 1;
      let err = dx - dy, x = x0, y = y0;
      for (let k = 0; k <= steps; k++) {
        const z = z0 + (z1 - z0) * (k / steps);
        const idx = y * cols + x;
        if (z > zbuf[idx]) {
          zbuf[idx] = z; chars[idx] = ch; cls[idx] = cl;
          if (cl) spanDirty = true;
        }
        if (k === steps) break;
        const e2 = 2 * err;
        if (e2 > -dy) { err -= dy; x += sx; }
        if (e2 < dx) { err += dx; y += sy; }
      }
    }
  }

  // pass 4: HUD text into cells that are still blank (never over the rat)
  function putText(r, c, s) {
    if (r < 0 || r >= rows) return;
    for (let k = 0; k < s.length; k++) {
      const col = c + k;
      if (col < 0 || col >= cols) continue;
      const idx = r * cols + col;
      if (zbuf[idx] === EMPTY) { zbuf[idx] = HUDZ; chars[idx] = s[k]; }
    }
  }
  function hud(v) {
    const hdeg = (((v.theta * 180 / Math.PI) % 360) + 360) % 360;
    const vdeg = v.pitch * 180 / Math.PI;
    putText(1, 1, "H " + hdeg.toFixed(1).padStart(5, "0") + "° V " +
      (vdeg < 0 ? "-" : "+") + Math.abs(vdeg).toFixed(1).padStart(4, "0") + "°");
    putText(rows - 2, 1, "3 · BLUEPRINT");
    putText(rows - 2, Math.max(1, cols - 11), "BLUEPRINT");
  }

  function esc(ch) {
    return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
  }

  function output() {
    const parts = new Array(rows);
    if (!spanDirty) {
      for (let r = 0; r < rows; r++) {
        let line = "";
        const base = r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = base + c;
          line += zbuf[idx] === EMPTY ? " " : chars[idx];
        }
        parts[r] = line;
      }
      pre.textContent = parts.join("\n");
    } else {
      for (let r = 0; r < rows; r++) {
        let line = "";
        const base = r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = base + c;
          const ch = zbuf[idx] === EMPTY ? " " : chars[idx];
          const cl = cls[idx];
          if (cl === CLS_CARVE) line += '<span class="carve">' + esc(ch) + "</span>";
          else if (cl === CLS_FUR) line += '<span class="hatfur">' + esc(ch) + "</span>";
          else if (cl === CLS_CAP) line += '<span class="hatcap">' + esc(ch) + "</span>";
          else line += esc(ch);
        }
        parts[r] = line;
      }
      pre.innerHTML = parts.join("\n");
    }
  }

  function frame(now, dt) {
    try {
      if (!pre || !zbuf) return;
      const cs = api.charScale(cols, rows);   // zoom can change without resize
      scale = cs.scale; sceneCy = cs.sceneCy;
      const model = api.model;
      zbuf.fill(EMPTY); cls.fill(0); spanDirty = false;
      backdrop(now, model);
      surface(model);
      edges(model);
      hud(api.view);
      output();
      // adaptive quality: drop a level when slow, recover when fast for a while
      frames++;
      if (frames % 30 === 0) {
        const ms = api.fpsInfo.ms;
        if (ms > 10 && level < LEVELS.length - 1) { level++; setup(); }
        else if (ms < 5.5 && level > 0) {
          if (++goodStreak >= 5) { level--; goodStreak = 0; setup(); }
        } else goodStreak = 0;
      }
    } catch (err) {
      if (!failed) {
        failed = true;
        try { api.badge("ERR " + (err && err.message || err)); } catch (e2) {}
      }
    }
  }

  function mount(stage, a) {
    api = a;
    pre = document.createElement("pre");
    pre.className = "chargrid";
    stage.appendChild(pre);
    xrayBtn = document.createElement("span");
    xrayBtn.className = "pbtn";
    xrayBtn.textContent = "X-RAY";
    xrayBtn.title = "X-RAY: hide viewer-facing surface points so the mesh shows through";
    xrayBtn.addEventListener("click", function () {
      xray = !xray;
      xrayBtn.classList.toggle("on", xray);
    });
    api.controls.appendChild(xrayBtn);
    setup();
  }

  function resize() {
    if (api && pre) setup();
  }

  window.EnhancedDirs = window.EnhancedDirs || [];
  window.EnhancedDirs.push({
    id: "blueprint",
    title: "3 · BLUEPRINT",
    mount: mount,
    resize: resize,
    frame: frame,
  });
})();
