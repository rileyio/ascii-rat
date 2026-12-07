"use strict";
/*
 * DEEP FIELD — direction "deepfield" for enhanced.html.
 *
 * A higher-fidelity VOLUMETRIC solid rat rendered purely as text characters
 * in a <pre class="chargrid">:
 *  - at mount, interior points are derived from the surface cloud (p - n*d
 *    for two depths, capped at ~pts.length), so the rat reads solid from
 *    every angle instead of a shell;
 *  - each frame renders surface + interior into an internal z+shade grid S
 *    times finer than the char grid (S adaptive 1..3 via api.fpsInfo), then
 *    downsamples per char cell: front-most subcell depth wins, shade is the
 *    average of subcells within a small world-space epsilon of that front;
 *  - shading = main.js lambert (pow 0.85, far side dimmed x0.55, forced f
 *    kept, CAP floor) + Blinn-Phong specular (half-vector vs view (0,0,1),
 *    pow 28, gain 0.5) + fresnel rim (pow(1-|nz|,3) * 0.45), then ordered
 *    dithering with api.BAYER4 scaled to the active ramp span;
 *  - seasonal coloring replicates main.js: carve / hatfur / hatcap spans
 *    only when needed, else the fast pre.textContent path.
 */
(function () {
  const CHAR_ASPECT = 1 / 0.6;      // same convention as js/render.js
  const COLS = 150, ROWS = 56;       // dense char grid
  const DEPTHS = [0.45 * 0.9, 0.85 * 0.9]; // interior offsets along -normal
  const SPEC_POW = 28, SPEC_GAIN = 0.5, RIM_GAIN = 0.45;

  let api = null;
  let pre = null;
  let draw = [];                     // surface point refs + derived interior points
  let S = 2;                         // sub-cell multiplier, adaptive 1..3
  let sCols = 0, sRows = 0;
  let zbuf = null, sbuf = null, fbuf = null;
  let lastSChange = -1e9;
  let failed = false;
  const opt = { vol: true, spec: true, rim: true, dith: true };
  let HX = 0, HY = 0, HZ = 1;        // Blinn half-vector (light + view), view space

  function alloc() {
    sCols = COLS * S;
    sRows = ROWS * S;
    zbuf = new Float32Array(sCols * sRows);
    sbuf = new Float32Array(sCols * sRows);
    fbuf = new Uint8Array(sCols * sRows); // 0 none, 1 carve, 2 hatfur, 3 hatcap
  }

  // derive interior points once: for each surface point, points at p - n*d
  // for each depth, same normal and flags; total interior capped at pts.length
  function buildInterior() {
    const pts = api.model.pts;
    draw = pts.slice();
    const n = pts.length;
    if (!n) return;
    const cap = n; // interior budget ~ one per surface point
    const stride = Math.max(1, Math.round(n / (cap / DEPTHS.length)));
    for (let i = 0; i < n && draw.length < n + cap; i += stride) {
      const p = pts[i];
      for (let k = 0; k < DEPTHS.length && draw.length < n + cap; k++) {
        const d = DEPTHS[k];
        draw.push({
          x: p.x - p.nx * d, y: p.y - p.ny * d, z: p.z - p.nz * d,
          nx: p.nx, ny: p.ny, nz: p.nz,
          f: p.f, carve: p.carve, part: p.part,
        });
      }
    }
  }

  function applyFont() {
    if (!pre || !api) return;
    pre.style.fontSize = api.fitFont(COLS, ROWS) + "px";
  }

  function mount(stage, a) {
    api = a;
    // Blinn half-vector: normalize(LIGHT + (0,0,1)); LIGHT is in view space
    const L = api.LIGHT;
    const hl = Math.hypot(L[0], L[1], L[2] + 1) || 1;
    HX = L[0] / hl; HY = L[1] / hl; HZ = (L[2] + 1) / hl;

    pre = document.createElement("pre");
    pre.className = "chargrid";
    stage.appendChild(pre);
    applyFont();
    buildInterior();
    alloc();

    // per-pane toggle buttons in the header's spare controls row
    const mk = (label, key) => {
      const b = document.createElement("span");
      b.className = "pbtn on";
      b.textContent = label;
      b.addEventListener("click", () => {
        opt[key] = !opt[key];
        b.classList.toggle("on", opt[key]);
      });
      api.controls.appendChild(b);
    };
    mk("VOL", "vol");
    mk("SPEC", "spec");
    mk("RIM", "rim");
    mk("DITH", "dith");
    api.badge("S×" + S);
  }

  function resize() {
    applyFont();
  }

  function frame(now, dt, a) {
    if (failed) return;
    try {
      render(now, a || api);
    } catch (e) {
      // the harness stops calling frame() after one escape; guard ourselves
      failed = true;
      try { api.badge("ERR"); } catch (e2) {}
    }
  }

  function render(now, api) {
    // adaptive sub-cell multiplier with a cooldown so it cannot oscillate
    if (now - lastSChange > 900) {
      const fi = api.fpsInfo;
      if ((fi.ms > 10 || fi.fps < 45) && S > 1) {
        S--; lastSChange = now; alloc();
      } else if (fi.ms < 4.5 && fi.fps > 57 && S < 3) {
        S++; lastSChange = now; alloc();
      }
      api.badge("S×" + S);
    }

    const cs = api.charScale(COLS, ROWS);
    const ss = cs.scale * S;           // sub-grid units per world unit
    const kx = ss * CHAR_ASPECT;
    const hc = sCols / 2, hr = sRows / 2;
    const sceneCy = cs.sceneCy;
    zbuf.fill(-1e9);

    const cloud = opt.vol ? draw : api.model.pts;
    const n = cloud.length;
    const LIGHT = api.LIGHT;
    const rp = { x: 0, y: 0, z: 0 }, rn = { x: 0, y: 0, z: 0 };

    for (let i = 0; i < n; i++) {
      const p = cloud[i];
      api.rotPoint(p, rp);
      const c = Math.round(hc + rp.x * kx);
      if (c < 0 || c >= sCols) continue;
      const r = Math.round(hr - (rp.y - sceneCy) * ss);
      if (r < 0 || r >= sRows) continue;
      const idx = r * sCols + c;
      const z = rp.z;
      if (z <= zbuf[idx]) continue;
      zbuf[idx] = z;

      // shade only for z-winners
      let s;
      if (p.f !== undefined) {
        s = p.f;                       // forced-f points keep f
      } else {
        api.rotNormal(p, rn);
        const d = rn.x * LIGHT[0] + rn.y * LIGHT[1] + rn.z * LIGHT[2];
        s = Math.pow(0.5 + 0.5 * d, 0.85);
        if (z < -0.4) s *= 0.55;       // dim far side, like main.js
        if (opt.spec) {
          const h = rn.x * HX + rn.y * HY + rn.z * HZ;
          if (h > 0) s += Math.pow(h, SPEC_POW) * SPEC_GAIN;
        }
        if (opt.rim) {
          const az = rn.z < 0 ? -rn.z : rn.z;
          const fr = 1 - az;
          if (fr > 0) s += fr * fr * fr * RIM_GAIN;
        }
      }
      if (p.part === "CAP") s = 0.62 + 0.38 * s;
      if (s > 1) s = 1;
      sbuf[idx] = s;
      fbuf[idx] = p.carve ? 1 : p.part === "FUR" ? 2 : p.part === "CAP" ? 3 : 0;
    }

    // downsample the S× finer grid into char cells
    const ramp = api.getRamp();
    const invSpan = 1 / (ramp.length - 1); // one ramp index step in s units
    const eps = 0.8 / ss;                   // world-space epsilon around the front
    const B = api.BAYER4;
    const esc = (ch) => ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    const rowsOut = new Array(ROWS);
    const rowsHtml = new Array(ROWS);
    let anyMark = false;

    for (let r = 0; r < ROWS; r++) {
      const brow = r * S;
      const bayerRow = B[r & 3];
      let line = "", html = "";
      for (let c = 0; c < COLS; c++) {
        const bcol = c * S;
        // pass 1: front-most subcell in this char cell
        let front = -1e9, fidx = -1;
        for (let dr = 0; dr < S; dr++) {
          const base = (brow + dr) * sCols + bcol;
          for (let dc = 0; dc < S; dc++) {
            const z = zbuf[base + dc];
            if (z > front) { front = z; fidx = base + dc; }
          }
        }
        let ch = " ", fl = 0;
        if (front !== -1e9) {
          // pass 2: average shade of subcells within eps of the front
          let sum = 0, cnt = 0;
          for (let dr = 0; dr < S; dr++) {
            const base = (brow + dr) * sCols + bcol;
            for (let dc = 0; dc < S; dc++) {
              const j = base + dc;
              if (zbuf[j] >= front - eps) { sum += sbuf[j]; cnt++; }
            }
          }
          let s = sum / cnt;
          if (opt.dith) s += (bayerRow[c & 3] / 16 - 0.5) * invSpan;
          ch = api.shadeChar(s);
          fl = fbuf[fidx];
        }
        line += ch;
        if (fl) {
          anyMark = true;
          html += fl === 1 ? '<span class="carve">' + esc(ch) + "</span>"
            : fl === 3 ? '<span class="hatcap">' + esc(ch) + "</span>"
            : '<span class="hatfur">' + esc(ch) + "</span>";
        } else {
          html += esc(ch);
        }
      }
      rowsOut[r] = line;
      rowsHtml[r] = html;
    }

    if (anyMark) pre.innerHTML = rowsHtml.join("\n");
    else pre.textContent = rowsOut.join("\n");
  }

  window.EnhancedDirs.push({
    id: "deepfield",
    title: "1 · DEEP FIELD",
    mount,
    resize,
    frame,
  });
})();
