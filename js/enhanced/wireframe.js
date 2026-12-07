"use strict";
/*
 * 2 · TRUE WIREFRAME — the rat's mesh (mpts/medges) through a real 3D pipeline
 * onto a <canvas class="wire">, not a char grid:
 *   rotate (api.rotPoint) -> perspective f = camD/(camD - z) -> Bresenham into a
 *   Float32Array z-buffer backing an ImageData, then an ASCII glyph stamped at
 *   each vertex that owns its pixel (ctx.fillText), to stay on brand.
 * Silhouette edges (rotated nz straddling 0) draw brighter + thicker; hat parts
 * and carved-face edges take their theme colors; a faint ground grid and scene
 * bounding box sit in the same z-buffer. Adaptive quality drops internal
 * resolution / glyphs when the harness reports ms > ~10.
 */
(function () {
  const BG = [5, 8, 7];          // page bg #050807 (fog target)
  const BG_PACK = (255 << 24) | (BG[2] << 16) | (BG[1] << 8) | BG[0]; // LE ABGR
  const GREEN = [142, 255, 165];  // --fg
  const AMBER = [255, 176, 0];    // carve
  const FUR = [238, 246, 255];    // hatfur #eef6ff
  const CAP = [200, 16, 39];      // hatcap #c81027
  const GRIDC = [34, 74, 48];     // ground grid
  const BOXC = [24, 52, 36];      // bounding box

  let apiRef = null;
  let canvas = null, ctx = null;
  let cssW = 1, cssH = 1, cssDpr = 1;
  let W = 0, H = 0;               // internal (device) pixel size
  let resMul = 1;                 // adaptive internal-resolution multiplier
  let zbuf = null, img = null, buf32 = null;

  // per-vertex scratch, grown to mpts.length
  let n = 0;
  let sx, sy, vz, rnz, lam;       // Float32Array(n): screen x/y, rotated z, lambert
  const tmp = { x: 0, y: 0, z: 0 };
  const tmpN = { x: 0, y: 0, z: 0 };

  let glyphsOn = true, gridOn = true;
  let level = 0;                  // 0 = full, 1 = 0.75x, 2 = 0.75x + no glyphs
  let levelT = 0;                 // last adaptive-quality change (ms cooldown)
  let dead = 0;                   // frame errors; stop rendering after repeats
  let badgeText = "";

  function setBadge(t) {
    if (t !== badgeText) { badgeText = t; if (apiRef) apiRef.badge(t); }
  }

  function qualityLabel() {
    return level === 0 ? "Q0 FULL" : level === 1 ? "Q1 0.75x" : "Q2 0.75x LITE";
  }

  function applySize() {
    if (!canvas) return;
    const dprEff = Math.min(cssDpr || 1, 1.5) * resMul;
    W = Math.max(8, Math.round(cssW * dprEff));
    H = Math.max(8, Math.round(cssH * dprEff));
    canvas.width = W;
    canvas.height = H;
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";
    zbuf = new Float32Array(W * H);
    img = ctx.createImageData(W, H);
    buf32 = new Uint32Array(img.data.buffer);
  }

  function applyLevel(now) {
    resMul = level === 0 ? 1 : 0.75;
    applySize();
    setBadge(qualityLabel());
    levelT = now;
  }

  function pack(r, g, b) {
    return (255 << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255);
  }

  function mount(stage, api) {
    apiRef = api;
    canvas = document.createElement("canvas");
    canvas.className = "wire";
    stage.appendChild(canvas);
    ctx = canvas.getContext("2d", { alpha: false });

    const gBtn = document.createElement("span");
    gBtn.className = "pbtn on";
    gBtn.textContent = "GLYPHS";
    gBtn.addEventListener("click", () => {
      glyphsOn = !glyphsOn;
      gBtn.classList.toggle("on", glyphsOn);
    });
    const rBtn = document.createElement("span");
    rBtn.className = "pbtn on";
    rBtn.textContent = "GRID";
    rBtn.addEventListener("click", () => {
      gridOn = !gridOn;
      rBtn.classList.toggle("on", gridOn);
    });
    api.controls.append(gBtn, rBtn);
    setBadge(qualityLabel());
  }

  function resize(w, h, dpr) {
    cssW = w; cssH = h; cssDpr = dpr;
    applySize();
  }

  function render(api, now) {
    const mpts = api.model.mpts, medges = api.model.medges;
    const count = mpts.length;
    if (count === 0 || !img) return;
    if (count !== n) {
      n = count;
      sx = new Float32Array(n); sy = new Float32Array(n); vz = new Float32Array(n);
      rnz = new Float32Array(n); lam = new Float32Array(n);
    }

    const cs = api.camScale();
    const scale = cs.scale * (W / Math.max(1, cssW)); // CSS scale -> device px
    const cx = W / 2, cy = H / 2, camD = cs.camD, sceneCy = cs.sceneCy;
    const L = api.LIGHT;

    zbuf.fill(-1e9);
    buf32.fill(BG_PACK);

    // project + shade every mesh point
    for (let i = 0; i < n; i++) {
      const p = mpts[i];
      api.rotPoint(p, tmp);
      const f = camD / (camD - tmp.z);
      sx[i] = cx + tmp.x * f * scale;
      sy[i] = cy - (tmp.y - sceneCy) * f * scale;
      vz[i] = tmp.z;
      api.rotNormal(p, tmpN);
      rnz[i] = tmpN.z;
      let s;
      if (p.f !== undefined) {
        s = p.f;
      } else {
        const d = tmpN.x * L[0] + tmpN.y * L[1] + tmpN.z * L[2];
        s = Math.pow(0.5 + 0.5 * d, 0.85);   // lambert 0..1, like main.js
        if (tmp.z < -0.4) s *= 0.55;          // dim far side
        if (p.part === "CAP") s = 0.62 + 0.38 * s;
      }
      lam[i] = s;
    }

    // z-buffered pixel plot
    function plot(x, y, z, packed) {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const idx = y * W + x;
      if (z > zbuf[idx]) { zbuf[idx] = z; buf32[idx] = packed; }
    }

    // Bresenham with interpolated z
    function line(x0, y0, z0, x1, y1, z1, packed, thick) {
      const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
      const stx = x0 < x1 ? 1 : -1, sty = y0 < y1 ? 1 : -1;
      const steps = Math.max(dx, dy);
      if (steps === 0) {
        plot(x0, y0, z0, packed);
        if (thick) plot(x0 + 1, y0, z0, packed);
        return;
      }
      let err = dx - dy, x = x0, y = y0;
      for (let k = 0; k <= steps; k++) {
        const z = z0 + (z1 - z0) * (k / steps);
        plot(x, y, z, packed);
        if (thick) plot(x + 1, y, z, packed);
        if (k === steps) break;
        const e2 = 2 * err;
        if (e2 > -dy) { err -= dy; x += stx; }
        if (e2 < dx) { err += dx; y += sty; }
      }
    }

    // project a world point through the same pipeline (for ground/box lines)
    const g0 = { x: 0, y: 0, z: 0 }, g1 = { x: 0, y: 0, z: 0 };
    function proj(px, py, pz, out) {
      tmp.x = px; tmp.y = py; tmp.z = pz;
      api.rotPoint(tmp, tmpN);
      const f = camD / (camD - tmpN.z);
      out.x = Math.round(cx + tmpN.x * f * scale);
      out.y = Math.round(cy - (tmpN.y - sceneCy) * f * scale);
      out.z = tmpN.z;
    }

    // per-edge color: category tint, lambert brightness, depth fog toward bg
    function edgePack(pa, pb, s, zAvg, sil) {
      let base;
      if (pa.carve && pb.carve) base = AMBER;
      else if (pa.part === pb.part && pa.part === "FUR") base = FUR;
      else if (pa.part === pb.part && pa.part === "CAP") base = CAP;
      else base = GREEN;
      let br = 0.25 + 0.75 * s;
      if (sil) br = Math.min(1.7, br * 1.6);
      const fog = Math.max(0, Math.min(0.75, (1.5 - zAvg) * 0.14));
      const m = (1 - fog) * br;
      const r = Math.max(0, Math.min(255, Math.round(BG[0] + (base[0] - BG[0]) * m)));
      const g = Math.max(0, Math.min(255, Math.round(BG[1] + (base[1] - BG[1]) * m)));
      const b = Math.max(0, Math.min(255, Math.round(BG[2] + (base[2] - BG[2]) * m)));
      return pack(r, g, b);
    }

    // ground grid on y = sceneYMin + faint scene bounding box
    if (gridOn) {
      const yG = api.model.sceneYMin - 0.02;
      const gp = pack(GRIDC[0], GRIDC[1], GRIDC[2]);
      const bp = pack(BOXC[0], BOXC[1], BOXC[2]);
      for (let i = -5; i <= 5; i++) {
        proj(i, yG, -5, g0); proj(i, yG, 5, g1);
        line(g0.x, g0.y, g0.z, g1.x, g1.y, g1.z, gp, false);
        proj(-5, yG, i, g0); proj(5, yG, i, g1);
        line(g0.x, g0.y, g0.z, g1.x, g1.y, g1.z, gp, false);
      }
      const x0 = -4.6, x1 = 3.6, z0 = -2.3, z1 = 2.3;
      const y0 = api.model.sceneYMin, y1 = api.model.sceneYMax;
      const c = [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1],
                 [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
      const be = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4],
                  [0, 4], [1, 5], [2, 6], [3, 7]];
      for (let e = 0; e < be.length; e++) {
        const a = c[be[e][0]], b = c[be[e][1]];
        proj(a[0], a[1], a[2], g0); proj(b[0], b[1], b[2], g1);
        line(g0.x, g0.y, g0.z, g1.x, g1.y, g1.z, bp, false);
      }
    }

    // mesh edges
    for (let e = 0; e < medges.length; e += 2) {
      const ia = medges[e], ib = medges[e + 1];
      const xa = sx[ia], ya = sy[ia], xb = sx[ib], yb = sy[ib];
      if ((xa < 0 && xb < 0) || (xa >= W && xb >= W) ||
          (ya < 0 && yb < 0) || (ya >= H && yb >= H)) continue;
      const za = vz[ia], zb = vz[ib];
      const sil = (rnz[ia] < 0) !== (rnz[ib] < 0);
      const packed = edgePack(mpts[ia], mpts[ib], (lam[ia] + lam[ib]) * 0.5, (za + zb) * 0.5, sil);
      line(Math.round(xa), Math.round(ya), za, Math.round(xb), Math.round(yb), zb, packed, sil);
    }

    ctx.putImageData(img, 0, 0);

    // vertex glyphs: a text char at each mesh point that owns its pixel
    if (glyphsOn && level < 2) {
      const fs = Math.max(6, scale * 0.12);
      ctx.font = fs + "px ui-monospace, Menlo, Consolas, 'Courier New', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const buckets = [];
      const colors = [];
      for (let i = 0; i < n; i++) {
        const x = Math.round(sx[i]), y = Math.round(sy[i]);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const idx = y * W + x;
        if (vz[i] <= zbuf[idx]) continue; // occluded
        const p = mpts[i];
        let cat = 0, base = GREEN;
        if (p.carve) { cat = 1; base = AMBER; }
        else if (p.part === "FUR") { cat = 2; base = FUR; }
        else if (p.part === "CAP") { cat = 3; base = CAP; }
        const s = lam[i];
        const q = Math.min(9, (s * 10) | 0);
        const key = cat * 10 + q;
        let arr = buckets[key];
        if (!arr) {
          arr = buckets[key] = [];
          const br = 0.35 + 0.65 * (q / 9);
          colors[key] = "rgb(" + Math.round(base[0] * br) + "," +
            Math.round(base[1] * br) + "," + Math.round(base[2] * br) + ")";
        }
        arr.push(x, y, api.shadeChar(s));
      }
      for (let key = 0; key < buckets.length; key++) {
        const arr = buckets[key];
        if (!arr) continue;
        ctx.fillStyle = colors[key];
        for (let k = 0; k < arr.length; k += 3) ctx.fillText(arr[k + 2], arr[k], arr[k + 1]);
      }
    }

    // adaptive quality: harness-smoothed pane ms drives the level (with cooldown)
    const ms = api.fpsInfo.ms;
    if (now - levelT > 600) {
      if (ms > 10 && level < 2) { level++; applyLevel(now); }
      else if (ms < 4.5 && level > 0) { level--; applyLevel(now); }
    }
  }

  function frame(now, dt, api) {
    if (dead > 2 || !img) return;
    try {
      render(api, now);
    } catch (err) {
      dead++;
      setBadge("ERR");
    }
  }

  window.EnhancedDirs.push({
    id: "wireframe",
    title: "2 · TRUE WIREFRAME",
    mount,
    resize,
    frame,
  });
})();
