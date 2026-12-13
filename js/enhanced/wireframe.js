"use strict";
/*
 * 2 · WIREFRAME GLASS — v5: one skin, no seams.
 *
 * Geometry now comes from js/enhanced/surface.js (api.surface(level)): ONE
 * closed, smooth-union skin of the rat, meshed with surface nets. There is no
 * interior geometry, no per-shell rim, no ears under the hat — so the v4
 * workarounds (unionSolve, burial test, ear matching, adjacency normal
 * smoothing) are gone: the seams they papered over do not exist any more.
 *
 * Per frame: project the skin's vertices once (perspective, camD 6.5), shade
 * its triangles as layered glass (fresnel alpha, refraction tint, two specular
 * lobes, depth fog), bucket-sort them far -> near and scanline-fill them.
 * ImageData is the framebuffer; a downscale bloom pass afterwards makes the
 * bright ink glow, and the floor keeps its additive light pool + fading grid.
 *
 * Ink is the skin's own wire: the unique quad edges of the surface nets. With
 * one continuous surface the mesh runs over the belly, the haunch and the legs
 * as a single scan, so there are no per-part hoops and no double lines at a
 * join (the v3 lat/long rings, and even the x/z iso-contours that replaced
 * them, read as a striped cage next to this). Front ink is bright and z-tested,
 * back ink is faint and drawn through the glass, silhouette crossings get a
 * wide halo. The INK button A/Bs the mesh against the iso-contour rings
 * (surf.contours: x cross-sections + a sparser z family).
 *
 * See-through is depth-aware (v6). A reduced-resolution buffer holds the
 * nearest FRONT-surface view depth per pixel; everything hidden is dimmed by
 * how far it sits behind that surface, Beer-Lambert style (alpha *= e^-d/TAU).
 * A few mm behind a thin part — ear, leg, tail, hat brim — still reads, while
 * the far wall of the body seen through the head is gone, and a per-cell budget
 * of hidden alpha stops stacked layers from piling into moiré. The front skin,
 * its rim, its specular and its ink are untouched, so the silhouette stays
 * crisp. The X-RAY button (off by default) restores the old full see-through.
 *
 * Colour by part (surf.part / surf.FORCE): phosphor body, #c81027 hat cap,
 * #eef6ff hat fur, bright accents on eyes and nose, amber on carved pumpkin
 * marks (overlaid from api.model.pts, they are not in the surface). Whiskers
 * come from surf.whiskers as thin lines. Glyphs are sparse and only on the
 * silhouette band, so they read as a text field rather than noise.
 *
 * Framing is computed from the skin's own projected bounds with a margin, so
 * the rat fills this tall pane at every angle and zoom without hugging an edge.
 * Hot loops allocate nothing. Adaptive quality (api.fpsInfo.ms) falls back to
 * Q1 (0.8x, no bloom) and Q2 (0.68x, no back ink, no glyphs) when a frame costs
 * too much. The coarse skin is deliberate: it is the finest level that fits the
 * 5 ms budget at this window size (medium measured 8-10 ms), and the wire is
 * already denser than the pane can resolve at a wide fit.
 */
(function () {
  const BG = [5, 8, 7]; // page bg #050807 (fog target)
  const BG_PACK = (255 << 24) | (BG[2] << 16) | (BG[1] << 8) | BG[0]; // LE ABGR

  // material palette: core = lit glass, alt = refraction bend, deep = shadow,
  // rim = grazing-angle fresnel. 0 body, 1 carved amber, 2 hat fur, 3 hat cap,
  // 4 eye/nose accent (1 is only referenced by the amber carve overlay). On-brand: phosphor, amber carve, #eef6ff, #c81027.
  const MAT = [
    { core: [96, 222, 140], alt: [56, 190, 178], deep: [14, 62, 48], rim: [198, 255, 216] },
    { core: [255, 176, 0], alt: [255, 118, 42], deep: [98, 44, 0], rim: [255, 238, 164] },
    { core: [226, 242, 255], alt: [184, 220, 255], deep: [88, 116, 146], rim: [255, 255, 255] },
    { core: [214, 20, 46], alt: [244, 66, 96], deep: [62, 4, 14], rim: [255, 138, 148] },
    { core: [255, 246, 216], alt: [255, 176, 96], deep: [92, 74, 40], rim: [255, 255, 255] },
  ];
  const MAT_BODY = 0, MAT_FUR = 2, MAT_CAP = 3, MAT_ACC = 4;
  const GLYPH_MINT = [156, 255, 194];

  // lambert curve lookup: pow(s, 0.85), the shipped renderer's curve
  const POW = new Float32Array(256);
  for (let i = 0; i < 256; i++) POW[i] = Math.pow(i / 255, 0.85);

  const GRID_MAJ = [48, 110, 70];
  const GRID_MIN = [20, 50, 34];
  const POOL_C = [34, 116, 72];
  const POOL_A = [46, 34]; // additive alpha per nested ring

  const NB = 96; // painter depth buckets
  const A_BASE = 13; // glass face alpha floor (of 255)
  const A_RIM = 132; // extra alpha at grazing angles
  const A_SOLID = 18; // extra front-skin alpha at face-on angles (more occlusion)
  const BACK_A = 84; // back-ink blend
  const FOG_MAX = 0.34;

  // See-through absorption. TAU is a WORLD length (the view z below is a plain
  // rotation, so depths are world units): a layer a few mm behind the nearest
  // front surface keeps most of its alpha, half a body thickness is gone.
  const TAU = 0.24;
  const ATT_MAX = 1.5; // depth behind the front surface that counts as "gone"
  const ATT_MINK = 0.05; // residual hint of the deepest layers (keeps texture)
  const HID_CAP = 128; // per-cell budget of stacked hidden alpha (anti-moiré)
  const DEP_SHIFT = 2; // front-depth buffer runs at 1/4 device resolution
  const NO_DEP = -1e9; // "no front surface at this cell"
  const ATT_N = 256;
  const ATT_SCALE = ATT_N / ATT_MAX;
  // depth-behind -> alpha factor (0..255), with the deep floor baked in
  const ATT = new Uint8Array(ATT_N + 1);
  {
    const fl = Math.round(ATT_MINK * 255);
    for (let i = 0; i <= ATT_N; i++) {
      const a = Math.exp(-(i / ATT_SCALE) / TAU) * 255;
      ATT[i] = a < fl ? fl : a | 0;
    }
  }

  // per quality level: ink spacing (0 = family off) and glyph budget
  const STEP_X = [0.1, 0.14, 0.19];
  const STEP_Z = [0.3, 0.44, 0];
  const GLYPH_CAP = [40, 22, 0];
  // The skin level. Coarse (cell 0.08, ~16k faces) is what this pane can fill
  // inside the 5 ms budget; medium (0.055, ~34k faces) measured 8-10 ms at the
  // same window size, so it stays out of the default path.
  const SKIN = "coarse";

  // rat parameters that change the model (the surface rebuilds on these)
  const RAT_KEYS = ["bodyLen", "bodyChunk", "headSize", "earSize", "snoutLen",
    "eyeSize", "legLen", "tailLen", "tailCurl", "whiskerLen"];

  let apiRef = null;
  let canvas = null;
  let ctx = null;
  let cssW = 1;
  let cssH = 1;
  let cssDpr = 1;
  let W = 0; // internal (device) pixel size
  let H = 0;
  let resMul = 1; // adaptive internal-resolution multiplier
  let zbuf = null;
  let img = null;
  let buf32 = null;
  let pix8 = null;

  // front-surface depth (device px >> DEP_SHIFT) + the hidden-alpha budget
  let dep = null, hid = null, depW = 0, depH = 0;
  let depOn = false; // is `dep` valid for this frame?
  let xray = false; // X-RAY: the old full see-through, for comparison

  // bloom buffers (1/4 and 1/8 of the framebuffer)
  let glowA = null, glowActx = null, glowB = null, glowBctx = null;
  let gaW = 0, gaH = 0, gbW = 0, gbH = 0;

  // the skin + per-vertex scratch, grown to surf.nv
  let surf = null;
  let surfSig = 0; // state signature the skin was built for
  let n = 0;
  let sx, sy, vz, rnx, rny, rnz, lam; // Float32Array(n); sx/sy become screen px

  // triangles (surf.tris) and their per-frame state
  let triV = null;
  let triCount = 0;
  let triMat = null;
  let triOrder = null, triBack = null;
  let triR = null, triG = null, triB = null, triA = null;
  let bOf = null, bStart = null, bCur = null, bCount = null;

  // part id -> material
  const PM = new Uint8Array(12);

  // ink: either iso-contours (x + z families) or the raw quad edges
  let inkMode = 1; // 0 contour rings, 1 surface-nets mesh (reads better)
  let inkX = null, inkZ = null;
  let edgeSet = null;

  // whiskers (world points + segment index pairs), projected per frame
  let wpw = null, wsi = null, wpx = null, wpy = null, wpz = null;

  // carved pumpkin marks (world points), overlaid only in pumpkin season
  let carveW = null, carveN = 0, carveOn = false;

  // per-frame projection state (shared by proj() for the floor / carve marks)
  const T = { cy: 1, sy: 0, cp: 1, sp: 0 };
  let pScale = 1, pMidX = 0, pMidY = 0, pCamD = 6.5;
  let halfW = 0, halfH = 0;
  const tmpP = { x: 0, y: 0, z: 0 };

  // per-frame constants shared by the ink passes (no per-segment args bloat)
  const F = {
    minZ: 0, zInv: 1, wantBack: false, wReg: 1, wSil: 2, glow: false,
    Lx: 0, Ly: 0, Lz: 0,
    w: 255, // how much of this ink survives the see-through absorption
  };

  // glyph lattice
  let cellZ = null, cellI = null, cellCap = 0, cellList = null;

  // scratch polygon (floor light pool)
  const polyX = new Float32Array(32);
  const polyY = new Float32Array(32);

  let glyphsOn = true;
  let gridOn = true;
  let level = 0; // 0 = full, 1 = 0.8x no bloom, 2 = 0.68x lite
  let levelT = 0; // last adaptive-quality change (cooldown)
  let dead = 0; // frame errors; stop rendering after repeats
  let badgeText = "";
  let builtAt = -1e9; // last skin build: its hitch must not skew the quality ladder

  function setBadge(t) {
    if (t !== badgeText) {
      badgeText = t;
      if (apiRef) apiRef.badge(t);
    }
  }

  function qualityLabel() {
    const skin = surf && surf.h < 0.07 ? "MED " : "CRS ";
    const t = (triCount / 1000).toFixed(1) + "kF";
    return (level === 0 ? "Q0 FULL " : level === 1 ? "Q1 0.8x " : "Q2 LITE ") +
      skin + t + (xray ? " XRAY" : "");
  }

  function applySize() {
    if (!canvas || !ctx) return;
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
    pix8 = new Uint8Array(img.data.buffer);

    // front-depth + hidden-alpha buffers: one cell per 4x4 device pixels
    depW = Math.max(4, (W + (1 << DEP_SHIFT) - 1) >> DEP_SHIFT);
    depH = Math.max(4, (H + (1 << DEP_SHIFT) - 1) >> DEP_SHIFT);
    if (!dep || dep.length < depW * depH) {
      dep = new Float32Array(depW * depH);
      hid = new Uint8Array(depW * depH);
    }

    // glyph cell map: cell size never drops below 7 device px
    cellCap = Math.max(8, Math.ceil(W / 6)) * Math.max(8, Math.ceil(H / 6));
    cellZ = new Float32Array(cellCap);
    cellI = new Int32Array(cellCap);
    cellList = new Int32Array(cellCap);

    // bloom: two small canvases, reused
    gaW = Math.max(8, W >> 2);
    gaH = Math.max(8, H >> 2);
    gbW = Math.max(8, gaW >> 1);
    gbH = Math.max(8, gaH >> 1);
    glowA = document.createElement("canvas");
    glowA.width = gaW;
    glowA.height = gaH;
    glowActx = glowA.getContext("2d");
    glowB = document.createElement("canvas");
    glowB.width = gbW;
    glowB.height = gbH;
    glowBctx = glowB.getContext("2d");
    for (const c of [glowActx, glowBctx]) {
      if (c) c.imageSmoothingEnabled = true;
    }
  }

  function applyLevel(now) {
    resMul = level === 0 ? 1 : level === 1 ? 0.8 : 0.68;
    applySize();
    setBadge(qualityLabel());
    levelT = now;
    surfSig = 0; // force the rebuild gate: mesh level and ink spacing changed
  }

  // ---------- skin -> drawable buffers (once per skin / quality change) ----------
  function partMaterials(s) {
    // 0 body / 1 amber / 2 fur / 3 cap / 4 accent, by part id
    PM.fill(MAT_BODY);
    PM[s.P.NOSE] = MAT_ACC;
    PM[s.P.EYE] = MAT_ACC;
    PM[s.P.FUR] = MAT_FUR;
    PM[s.P.CAP] = MAT_CAP;
  }

  function buildGeometry(s) {
    surf = s;
    n = s.nv;
    if (!sx || sx.length < n) {
      sx = new Float32Array(n);
      sy = new Float32Array(n);
      vz = new Float32Array(n);
      rnx = new Float32Array(n);
      rny = new Float32Array(n);
      rnz = new Float32Array(n);
      lam = new Float32Array(n);
    }
    partMaterials(s);

    triV = s.tris;
    triCount = triV.length / 3;
    const part = s.part, P = s.P;
    if (!triMat || triMat.length < triCount) {
      triMat = new Uint8Array(triCount);
      triOrder = new Uint32Array(triCount);
      triBack = new Uint8Array(triCount);
      triR = new Uint8Array(triCount);
      triG = new Uint8Array(triCount);
      triB = new Uint8Array(triCount);
      triA = new Uint8Array(triCount);
      bOf = new Int32Array(triCount);
      bStart = new Int32Array(NB);
      bCur = new Int32Array(NB);
      bCount = new Int32Array(NB);
    }
    // accents win over the surrounding skin so eyes and nose stay readable,
    // otherwise the majority part of the triangle decides
    for (let t = 0; t < triCount; t++) {
      const a = triV[t * 3], b = triV[t * 3 + 1], c = triV[t * 3 + 2];
      const pa = part[a], pb = part[b], pc = part[c];
      let mm;
      if (pa === P.EYE || pb === P.EYE || pc === P.EYE ||
          pa === P.NOSE || pb === P.NOSE || pc === P.NOSE) {
        mm = MAT_ACC;
      } else {
        const ma = PM[pa], mb = PM[pb], mc = PM[pc];
        mm = ma === mb || ma === mc ? ma : mb === mc ? mb : ma;
      }
      triMat[t] = mm;
    }

    // whiskers: world points + index pairs, projected every frame
    const wl = s.whiskers || [];
    let np = 0, ns = 0;
    for (let i = 0; i < wl.length; i++) {
      np += wl[i].length;
      if (wl[i].length > 1) ns += wl[i].length - 1;
    }
    wpw = new Float32Array(np * 3);
    wpx = new Float32Array(np);
    wpy = new Float32Array(np);
    wpz = new Float32Array(np);
    wsi = new Uint32Array(ns * 2);
    let o = 0, k = 0, base = 0;
    for (let i = 0; i < wl.length; i++) {
      const line = wl[i];
      for (let j = 0; j < line.length; j++) {
        wpw[o++] = line[j][0];
        wpw[o++] = line[j][1];
        wpw[o++] = line[j][2];
        if (j > 0) { wsi[k++] = base + j - 1; wsi[k++] = base + j; }
      }
      base += line.length;
    }

    // carved pumpkin face: not part of the field, so overlay the model points
    carveOn = !!s.pumpkin;
    carveN = 0;
    if (carveOn && apiRef && apiRef.model) {
      const pts = apiRef.model.pts;
      let cn = 0;
      for (let i = 0; i < pts.length; i++) if (pts[i].carve) cn++;
      carveW = new Float32Array(cn * 3);
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (!p.carve) continue;
        carveW[carveN * 3] = p.x;
        carveW[carveN * 3 + 1] = p.y;
        carveW[carveN * 3 + 2] = p.z;
        carveN++;
      }
    }

    buildInk();
    setBadge(qualityLabel());
    if (canvas && canvas.dataset) {
      canvas.dataset.skin = s.nv + "v " + s.nq + "q " + triCount + "t " +
        (s.hasHat ? "HAT" : s.pumpkin ? "PMPK" : "PLAIN");
    }
  }

  // ink source for the current level / mode (contour families are cached by
  // surface.js, so a level flip back and forth costs nothing)
  function buildInk() {
    if (!surf) return;
    if (inkMode === 1) {
      edgeSet = surf.edges;
      inkX = null;
      inkZ = null;
    } else {
      edgeSet = null;
      inkX = surf.contours("x", STEP_X[level]);
      inkZ = STEP_Z[level] > 0 ? surf.contours("z", STEP_Z[level]) : null;
    }
  }

  // cheap numeric signature: rebuilt only when the rat, season or level change
  function stateSig() {
    let h = 0x811c9dc5 | 0;
    const st = apiRef && apiRef.state;
    const r = st && st.rat;
    if (r) {
      for (let i = 0; i < RAT_KEYS.length; i++) {
        h ^= (r[RAT_KEYS[i]] * 1024) | 0;
        h = Math.imul(h, 16777619);
      }
    }
    let se = 3;
    if (typeof festiveSeason === "function") {
      const s = festiveSeason();
      se = s === "HALLOWEEN" ? 1 : s === "CHRISTMAS" ? 2 : 3;
    }
    h ^= se;
    h = Math.imul(h, 16777619);
    h ^= level;
    h = Math.imul(h, 16777619);
    return h | 0;
  }

  function mount(stage, api) {
    apiRef = api;
    pCamD = api.camScale().camD || 6.5;

    canvas = document.createElement("canvas");
    canvas.className = "wire";
    // smooth downscale for AA + the bloom blit (the pane still reads as text
    // because the glyph stamping is drawn at device resolution)
    canvas.style.imageRendering = "auto";
    stage.appendChild(canvas);
    ctx = canvas.getContext("2d", { alpha: false });
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "medium";
    }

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
    // A/B: iso-contour rings of the skin vs the raw surface-nets quad edges
    const iBtn = document.createElement("span");
    iBtn.className = "pbtn on";
    iBtn.textContent = "INK MESH";
    iBtn.addEventListener("click", () => {
      inkMode = inkMode === 0 ? 1 : 0;
      iBtn.textContent = inkMode === 0 ? "INK RINGS" : "INK MESH";
      buildInk();
    });
    // see-through: depth-absorbed glass (default) vs the old full x-ray look
    const xBtn = document.createElement("span");
    xBtn.className = "pbtn";
    xBtn.textContent = "X-RAY";
    xBtn.title = "see through every layer, as before the depth absorption";
    xBtn.addEventListener("click", () => {
      xray = !xray;
      xBtn.classList.toggle("on", xray);
      setBadge(qualityLabel());
    });
    api.controls.append(gBtn, rBtn, iBtn, xBtn);
    setBadge(qualityLabel());
  }

  function resize(w, h, dpr) {
    cssW = w;
    cssH = h;
    cssDpr = dpr;
    applySize();
  }

  // ---------- framebuffer helpers ----------
  // opaque write, depth tested (grid, edge cores)
  function plotPack(x, y, z, packed) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const idx = y * W + x;
    if (z < zbuf[idx] - 1e-4) return;
    zbuf[idx] = z;
    buf32[idx] = packed;
  }

  // alpha blend, depth tested (AA fringes / halos)
  function plotMixZ(x, y, z, r, g, b, a) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const idx = y * W + x;
    if (z < zbuf[idx] - 1e-4) return;
    if (a > 200) zbuf[idx] = z;
    const o = idx << 2;
    const ia = 255 - a;
    pix8[o] = (r * a + pix8[o] * ia) >> 8;
    pix8[o + 1] = (g * a + pix8[o + 1] * ia) >> 8;
    pix8[o + 2] = (b * a + pix8[o + 2] * ia) >> 8;
  }

  // alpha blend, no depth test (back ink, whiskers)
  function plotMix(x, y, r, g, b, a) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const o = (y * W + x) << 2;
    const ia = 255 - a;
    pix8[o] = (r * a + pix8[o] * ia) >> 8;
    pix8[o + 1] = (g * a + pix8[o + 1] * ia) >> 8;
    pix8[o + 2] = (b * a + pix8[o + 2] * ia) >> 8;
  }

  // flat 1px line, packed opaque colour, depth tested (grid, edge cores). When
  // the segment sits behind the visible skin it is blended at F.w instead, so
  // hidden ink fades into the glass rather than cutting through it.
  function linePack(x0, y0, z0, x1, y1, z1, packed) {
    const w = F.w;
    if (w < 4) return;
    const blend = w < 252;
    const cr = packed & 255, cg = (packed >> 8) & 255, cb = (packed >>> 16) & 255;
    let x = Math.round(x0), y = Math.round(y0);
    const xb = Math.round(x1), yb = Math.round(y1);
    const dx = Math.abs(xb - x), dy = Math.abs(yb - y);
    const stx = x < xb ? 1 : -1, sty = y < yb ? 1 : -1;
    const steps = Math.max(dx, dy);
    if (steps === 0) {
      if (blend) plotMixZ(x, y, z0, cr, cg, cb, w);
      else plotPack(x, y, z0, packed);
      return;
    }
    const inv = 1 / steps;
    let err = dx - dy;
    for (let k = 0; k <= steps; k++) {
      const zi = z0 + (z1 - z0) * k * inv;
      if (blend) plotMixZ(x, y, zi, cr, cg, cb, w);
      else plotPack(x, y, zi, packed);
      if (k === steps) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x += stx; }
      if (e2 < dx) { err += dx; y += sty; }
    }
  }

  // attenuation (0..255) for geometry at view depth z under device pixel x,y:
  // exp(-dBehind / TAU) against the nearest front surface. 255 = unaffected.
  function att8(x, y, z) {
    if (!depOn) return 255; // no depth map this frame (Q2, or X-RAY)
    const cx = Math.round(x) >> DEP_SHIFT, cy = Math.round(y) >> DEP_SHIFT;
    if (cx < 0 || cy < 0 || cx >= depW || cy >= depH) return 255;
    const fd = dep[cy * depW + cx];
    if (fd < -1e8) return 255; // no skin over this pixel
    const d = fd - z;
    if (d <= 0) return 255; // in front of the skin (or on it)
    const li = d * ATT_SCALE;
    return ATT[li >= ATT_N ? ATT_N : li | 0];
  }

  // flat 1px line, alpha blended, drawn BEHIND the glass (back ink, whiskers):
  // per-pixel depth attenuation plus a per-cell budget, so a stack of hidden
  // layers cannot pile up into moiré. X-RAY skips both (the old look).
  function lineBehind(x0, y0, z0, x1, y1, z1, r, g, b, a) {
    let x = Math.round(x0), y = Math.round(y0);
    const xb = Math.round(x1), yb = Math.round(y1);
    const dx = Math.abs(xb - x), dy = Math.abs(yb - y);
    const stx = x < xb ? 1 : -1, sty = y < yb ? 1 : -1;
    const steps = Math.max(dx, dy);
    const inv = steps === 0 ? 0 : 1 / steps;
    let err = dx - dy;
    for (let k = 0; k <= steps; k++) {
      let aa = a;
      if (depOn) {
        const cx = x >> DEP_SHIFT, cy = y >> DEP_SHIFT;
        if (cx >= 0 && cy >= 0 && cx < depW && cy < depH) {
          const ci = cy * depW + cx;
          const fd = dep[ci];
          if (fd > -1e8) {
            const d = fd - (z0 + (z1 - z0) * k * inv);
            if (d > 0) {
              const li = d * ATT_SCALE;
              aa = (a * ATT[li >= ATT_N ? ATT_N : li | 0] + 128) >> 8;
              const spent = hid[ci];
              if (spent >= HID_CAP) aa = 0;
              else if (spent + aa > HID_CAP) aa = HID_CAP - spent;
              if (aa > 0) hid[ci] = spent + aa;
            }
          }
        }
      }
      if (aa > 1) plotMix(x, y, r, g, b, aa);
      if (k === steps) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x += stx; }
      if (e2 < dx) { err += dx; y += sty; }
    }
  }

  // Wu-antialiased line with interpolated z: dominant pixel packed, fringe
  // blended. thick > 1 adds faint perpendicular neighbours (silhouettes).
  function lineAA(x0, y0, z0, x1, y1, z1, packed, r, g, b, thick) {
    // integer endpoints: fractional coordinates would push every typed-array
    // index through V8's slow canonical-index path (measured 10x slower)
    let xa = Math.round(x0), ya = Math.round(y0), xb = Math.round(x1), yb = Math.round(y1);
    const steep = Math.abs(yb - ya) > Math.abs(xb - xa);
    if (steep) {
      let t = xa; xa = ya; ya = t;
      t = xb; xb = yb; yb = t;
    }
    if (xa > xb) {
      let t = xa; xa = xb; xb = t;
      t = ya; ya = yb; yb = t;
      t = z0; z0 = z1; z1 = t;
    }
    const dx = xb - xa;
    const grad = dx > 0 ? (yb - ya) / dx : 0;
    const inv = dx > 0 ? 1 / dx : 0;
    const ox = steep ? 1 : 0; // perpendicular neighbour
    const oy = steep ? 0 : 1;
    const w = F.w;
    if (w < 4) return;
    const blend = w < 252;
    let yy = ya;
    for (let x = xa; x <= xb; x++) {
      const zi = z0 + (z1 - z0) * ((x - xa) * inv);
      const yi = Math.floor(yy);
      const f = yy - yi;
      const px = steep ? yi : x;
      const py = steep ? x : yi;
      if (f < 0.5) {
        if (blend) plotMixZ(px, py, zi, r, g, b, w);
        else plotPack(px, py, zi, packed);
        const a1 = (((f * 300) | 0) * w) >> 8;
        if (a1 > 6) plotMixZ(px + ox, py + oy, zi, r, g, b, a1);
      } else {
        if (blend) plotMixZ(px + ox, py + oy, zi, r, g, b, w);
        else plotPack(px + ox, py + oy, zi, packed);
        const a0 = ((((1 - f) * 300) | 0) * w) >> 8;
        if (a0 > 6) plotMixZ(px, py, zi, r, g, b, a0);
      }
      if (thick > 1) {
        const a2 = (118 * w) >> 8;
        if (a2 > 4) {
          plotMixZ(px - ox, py - oy, zi, r, g, b, a2);
          plotMixZ(px + ox * 2, py + oy * 2, zi, r, g, b, a2);
        }
      }
      yy += grad;
    }
  }

  // soft wide halo for silhouettes: blended only, no packed core
  function lineGlow(x0, y0, z0, x1, y1, z1, r, g, b, spread, a) {
    const aw = (a * F.w) >> 8;
    if (aw < 3) return;
    let xa = Math.round(x0), ya = Math.round(y0), xb = Math.round(x1), yb = Math.round(y1);
    const steep = Math.abs(yb - ya) > Math.abs(xb - xa);
    if (steep) {
      let t = xa; xa = ya; ya = t;
      t = xb; xb = yb; yb = t;
    }
    if (xa > xb) {
      let t = xa; xa = xb; xb = t;
      t = ya; ya = yb; yb = t;
      t = z0; z0 = z1; z1 = t;
    }
    const dx = xb - xa;
    const grad = dx > 0 ? (yb - ya) / dx : 0;
    const inv = dx > 0 ? 1 / dx : 0;
    const ox = steep ? 1 : 0;
    const oy = steep ? 0 : 1;
    let yy = ya;
    for (let x = xa; x <= xb; x++) {
      const zi = z0 + (z1 - z0) * ((x - xa) * inv);
      const yi = Math.floor(yy);
      const px = steep ? yi : x;
      const py = steep ? x : yi;
      for (let s2 = -spread; s2 <= spread; s2++) {
        const aa = s2 === 0 ? aw * 2 : aw;
        plotMixZ(px + ox * s2, py + oy * s2, zi, r, g, b, aa > 255 ? 255 : aa);
      }
      yy += grad;
    }
  }

  function fillTri(x0, y0, x1, y1, x2, y2, r, g, b, a) {
    if (y1 < y0) { let t = y0; y0 = y1; y1 = t; t = x0; x0 = x1; x1 = t; }
    if (y2 < y0) { let t = y0; y0 = y2; y2 = t; t = x0; x0 = x2; x2 = t; }
    if (y2 < y1) { let t = y1; y1 = y2; y2 = t; t = x1; x1 = x2; x2 = t; }
    const hTot = y2 - y0;
    if (hTot < 0.5) return;
    const yLo = Math.max(0, Math.ceil(y0 - 0.5));
    const yHi = Math.min(H - 1, Math.floor(y2 - 0.5));
    if (yLo > yHi) return;
    const ia = 255 - a;
    for (let y = yLo; y <= yHi; y++) {
      const yc = y + 0.5;
      const xL = x0 + (x2 - x0) * ((yc - y0) / hTot);
      let xS;
      if (yc <= y1) {
        const h = y1 - y0;
        xS = h > 1e-4 ? x0 + (x1 - x0) * ((yc - y0) / h) : x0;
      } else {
        const h = y2 - y1;
        xS = h > 1e-4 ? x1 + (x2 - x1) * ((yc - y1) / h) : x1;
      }
      const xa = xL < xS ? xL : xS;
      const xb = xL < xS ? xS : xL;
      const xLo = Math.max(0, Math.ceil(xa - 0.5));
      const xHi = Math.min(W - 1, Math.floor(xb - 0.5));
      if (xLo > xHi) continue;
      let o = (y * W + xLo) << 2;
      const oEnd = (y * W + xHi) << 2;
      for (; o <= oEnd; o += 4) {
        pix8[o] = (r * a + pix8[o] * ia) >> 8;
        pix8[o + 1] = (g * a + pix8[o + 1] * ia) >> 8;
        pix8[o + 2] = (b * a + pix8[o + 2] * ia) >> 8;
      }
    }
  }

  // Rasterise one FRONT face's view depth into the reduced front-depth buffer
  // (nearest wins). Device px in, view z (world units) in; no allocations. This
  // is what everything hidden is measured against.
  function rasterZ(ax, ay, az, bx, by, bz, cx, cy, cz) {
    const s = 1 / (1 << DEP_SHIFT);
    ax *= s; ay *= s; bx *= s; by *= s; cx *= s; cy *= s;
    if (ay > by) {
      let t = ax; ax = bx; bx = t; t = ay; ay = by; by = t; t = az; az = bz; bz = t;
    }
    if (ay > cy) {
      let t = ax; ax = cx; cx = t; t = ay; ay = cy; cy = t; t = az; az = cz; cz = t;
    }
    if (by > cy) {
      let t = bx; bx = cx; cx = t; t = by; by = cy; cy = t; t = bz; bz = cz; cz = t;
    }
    const yLo = Math.max(0, Math.ceil(ay - 0.5));
    const yHi = Math.min(depH - 1, Math.floor(cy - 0.5));
    if (yLo > yHi) return;
    const h02 = cy - ay, h01 = by - ay, h12 = cy - by;
    const i02 = h02 > 1e-6 ? 1 / h02 : 0;
    const i01 = h01 > 1e-6 ? 1 / h01 : 0;
    const i12 = h12 > 1e-6 ? 1 / h12 : 0;
    for (let y = yLo; y <= yHi; y++) {
      const yc = y + 0.5;
      let t = (yc - ay) * i02;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const xL = ax + (cx - ax) * t;
      const zL = az + (cz - az) * t;
      let xS, zS;
      if (yc <= by) {
        let u = (yc - ay) * i01;
        if (u < 0) u = 0; else if (u > 1) u = 1;
        xS = ax + (bx - ax) * u;
        zS = az + (bz - az) * u;
      } else {
        let u = (yc - by) * i12;
        if (u < 0) u = 0; else if (u > 1) u = 1;
        xS = bx + (cx - bx) * u;
        zS = bz + (cz - bz) * u;
      }
      let xa, za, xb, zb;
      if (xL <= xS) { xa = xL; za = zL; xb = xS; zb = zS; }
      else { xa = xS; za = zS; xb = xL; zb = zL; }
      let i0 = Math.ceil(xa - 0.5);
      let i1 = Math.floor(xb - 0.5);
      if (i0 < 0) i0 = 0;
      if (i1 > depW - 1) i1 = depW - 1;
      if (i0 > i1) continue;
      const span = xb - xa;
      const dz = span > 1e-6 ? (zb - za) / span : 0;
      let idx = y * depW + i0;
      for (let x = i0; x <= i1; x++, idx++) {
        const zv = za + dz * (x + 0.5 - xa);
        if (zv > dep[idx]) dep[idx] = zv;
      }
    }
  }

  // additive scanline fill (floor light pool)
  function addPoly(px, py, count, r, g, b, a) {
    let yMin = 1e9, yMax = -1e9;
    for (let i = 0; i < count; i++) {
      const v = py[i];
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
    let y0 = Math.ceil(yMin);
    let y1 = Math.floor(yMax);
    if (y0 < 0) y0 = 0;
    if (y1 > H - 1) y1 = H - 1;
    const aR = (r * a) >> 8, aG = (g * a) >> 8, aB = (b * a) >> 8;
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5;
      let xa = 1e9, xb = -1e9;
      for (let i = 0; i < count; i++) {
        const j = i + 1 === count ? 0 : i + 1;
        const yi = py[i], yj = py[j];
        if ((yi <= yc && yj > yc) || (yj <= yc && yi > yc)) {
          const xx = px[i] + (px[j] - px[i]) * ((yc - yi) / (yj - yi));
          if (xx < xa) xa = xx;
          if (xx > xb) xb = xx;
        }
      }
      if (xa > xb) continue;
      let l = Math.ceil(xa - 0.5);
      let rr = Math.floor(xb - 0.5);
      if (l < 0) l = 0;
      if (rr > W - 1) rr = W - 1;
      if (l > rr) continue;
      let o = (y * W + l) << 2;
      const oEnd = (y * W + rr) << 2;
      for (; o <= oEnd; o += 4) {
        let v = pix8[o] + aR;
        pix8[o] = v > 255 ? 255 : v;
        v = pix8[o + 1] + aG;
        pix8[o + 1] = v > 255 ? 255 : v;
        v = pix8[o + 2] + aB;
        pix8[o + 2] = v > 255 ? 255 : v;
      }
    }
  }

  // project one world point through the current frame's fit (floor, carve)
  function proj(x, y, z, out) {
    const x1 = x * T.cy + z * T.sy;
    const z1 = -x * T.sy + z * T.cy;
    const y2 = y * T.cp - z1 * T.sp;
    const z2 = y * T.sp + z1 * T.cp;
    const f = pCamD / (pCamD - z2);
    out.x = halfW + (x1 * f - pMidX) * pScale;
    out.y = halfH - (y2 * f - pMidY) * pScale;
    out.z = z2;
  }

  const g0 = { x: 0, y: 0, z: 0 };
  const g1 = { x: 0, y: 0, z: 0 };

  // ---------- floor: light pool + fading grid ----------
  function drawFloor(yG, zoom) {
    F.w = 255; // the floor is in front of nothing
    const pn = 24;
    for (let ring = 0; ring < 2; ring++) {
      const k = 1 - ring * 0.42;
      const rx = 3.25 * k, rz = 1.7 * k;
      for (let i = 0; i < pn; i++) {
        const ang = (i / pn) * Math.PI * 2;
        proj(0.2 + Math.cos(ang) * rx, yG - 0.012, Math.sin(ang) * rz, tmpP);
        polyX[i] = tmpP.x;
        polyY[i] = tmpP.y;
      }
      addPoly(polyX, polyY, pn, POOL_C[0], POOL_C[1], POOL_C[2], POOL_A[ring]);
    }

    const step = zoom >= 1.6 ? 0.5 : 1;
    const ext = 5;
    for (let i = -ext; i <= ext + 1e-6; i += step) {
      const major = Math.abs(i - Math.round(i / 5) * 5) < 1e-6;
      const c = major ? GRID_MAJ : GRID_MIN;
      const fade = 1 - Math.min(0.68, Math.abs(i) * 0.1);
      const packed = (255 << 24) |
        (((c[2] * fade) | 0) << 16) |
        (((c[1] * fade) | 0) << 8) |
        ((c[0] * fade) | 0);
      proj(i, yG, -ext, g0);
      proj(i, yG, ext, g1);
      linePack(g0.x, g0.y, g0.z, g1.x, g1.y, g1.z, packed);
      proj(-ext, yG, i, g0);
      proj(ext, yG, i, g1);
      linePack(g0.x, g0.y, g0.z, g1.x, g1.y, g1.z, packed);
    }
  }

  // ---------- ink ----------
  // one ink segment: classify against this pass, colour by part, draw. Both ink
  // sources (contours, quad edges) go through here so they read the same.
  function inkSeg(xa, ya, za, xb, yb, zb, anz, bnz, sAvg, mat) {
    if (xa < 0 && xb < 0) return;
    if (xa >= W && xb >= W) return;
    if (ya < 0 && yb < 0) return;
    if (ya >= H && yb >= H) return;
    const sil = (anz < 0) !== (bnz < 0);
    const back = !sil && anz + bnz <= 0.04;
    if (back !== F.wantBack) return;
    // how much of this segment survives the see-through absorption. The near
    // surface sits at d ~ 0 and stays crisp; a hidden part's own wire and its
    // silhouette (the worst offenders) fade with the skin in front of them.
    F.w = xray ? 255 : att8((xa + xb) * 0.5, (ya + yb) * 0.5, (za + zb) * 0.5);
    const m = MAT[mat];
    let zf = ((za + zb) * 0.5 - F.minZ) * F.zInv;
    if (zf < 0) zf = 0; else if (zf > 1) zf = 1;
    const base = sil ? m.rim : back ? m.alt : m.core;
    let br = sil ? 1 : back ? 0.26 + 0.34 * sAvg : 0.36 + 0.74 * sAvg;
    const fog = (1 - zf) * FOG_MAX * 0.9;
    const fk = 1 - fog;
    let r = BG[0] + (base[0] * br - BG[0]) * fk;
    let g = BG[1] + (base[1] * br - BG[1]) * fk;
    let b = BG[2] + (base[2] * br - BG[2]) * fk;
    const ri = r > 255 ? 255 : r | 0;
    const gi = g > 255 ? 255 : g | 0;
    const bi = b > 255 ? 255 : b | 0;
    if (back) {
      lineBehind(xa, ya, za, xb, yb, zb, ri, gi, bi, BACK_A);
      return;
    }
    const packed = (255 << 24) | (bi << 16) | (gi << 8) | ri;
    // silhouette and the zoomed-in wire get the full Wu pass; the interior
    // grid stays on the cheap packed path (it is < 1px apart on screen anyway)
    if (sil || F.wReg > 1) {
      if (sil && F.glow) lineGlow(xa, ya, za, xb, yb, zb, ri, gi, bi, 1, 54);
      lineAA(xa, ya, za, xb, yb, zb, packed, ri, gi, bi, sil ? F.wSil : F.wReg);
    } else {
      linePack(xa, ya, za, xb, yb, zb, packed);
    }
  }

  // iso-contours: world-space segments, so project them here
  function inkContours(c) {
    if (!c) return;
    const seg = c.seg, nrmA = c.nrm, part = c.part, cnt = c.n;
    const cy = T.cy, syw = T.sy, cp = T.cp, sp = T.sp;
    const Lx = F.Lx, Ly = F.Ly, Lz = F.Lz;
    const sc = pScale, mx = pMidX, my = pMidY, hw = halfW, hh = halfH, camD = pCamD;
    for (let i = 0, o = 0; i < cnt; i++, o += 6) {
      const x0 = seg[o], y0 = seg[o + 1], z0 = seg[o + 2];
      const x1 = seg[o + 3], y1 = seg[o + 4], z1 = seg[o + 5];
      const axw = x0 * cy + z0 * syw, azw = -x0 * syw + z0 * cy;
      const ayw = y0 * cp - azw * sp, azv = y0 * sp + azw * cp;
      const bxw = x1 * cy + z1 * syw, bzw = -x1 * syw + z1 * cy;
      const byw = y1 * cp - bzw * sp, bzv = y1 * sp + bzw * cp;
      const fA = camD / (camD - azv), fB = camD / (camD - bzv);
      const pax = hw + (axw * fA - mx) * sc;
      const pay = hh - (ayw * fA - my) * sc;
      const pbx = hw + (bxw * fB - mx) * sc;
      const pby = hh - (byw * fB - my) * sc;
      // rotated normal z decides front / back / silhouette
      const nx0 = nrmA[o], ny0 = nrmA[o + 1], nz0 = nrmA[o + 2];
      const nxw = nx0 * cy + nz0 * syw, nzw = -nx0 * syw + nz0 * cy;
      const nyv = ny0 * cp - nzw * sp;
      const naz = ny0 * sp + nzw * cp;
      const nx1 = nrmA[o + 3], ny1 = nrmA[o + 4], nz1 = nrmA[o + 5];
      const nxw1 = nx1 * cy + nz1 * syw, nzw1 = -nx1 * syw + nz1 * cy;
      const nyv1 = ny1 * cp - nzw1 * sp;
      const nbz = ny1 * sp + nzw1 * cp;
      const sAvg = 0.5 + 0.25 * ((nxw * Lx + nyv * Ly + naz * Lz) +
        (nxw1 * Lx + nyv1 * Ly + nbz * Lz));
      inkSeg(pax, pay, azv, pbx, pby, bzv, naz, nbz, sAvg, PM[part[i]]);
    }
  }

  // raw surface-nets quad edges
  function inkMesh() {
    const E = edgeSet;
    const back = F.wantBack;
    const part = surf.part;
    for (let e = 0, k = 0; e < E.length; e += 2, k++) {
      if (back && (k & 1)) continue; // faint through-glass pass: every other edge
      const a = E[e], b = E[e + 1];
      inkSeg(sx[a], sy[a], vz[a], sx[b], sy[b], vz[b], rnz[a], rnz[b],
        (lam[a] + lam[b]) * 0.5, PM[part[a]]);
    }
  }

  function inkWhiskers() {
    const r = 196, g = 255, b = 220;
    for (let i = 0; i < wsi.length; i += 2) {
      const a = wsi[i], bb = wsi[i + 1];
      lineBehind(wpx[a], wpy[a], wpz[a], wpx[bb], wpy[bb], wpz[bb], r, g, b, 62);
    }
  }

  // carved pumpkin face: glowing amber points just off the real skin
  function inkCarve() {
    if (!carveOn || carveN === 0) return;
    const c = carveW;
    for (let i = 0; i < carveN; i++) {
      proj(c[i * 3], c[i * 3 + 1], c[i * 3 + 2], tmpP);
      const x = tmpP.x | 0, y = tmpP.y | 0;
      plotMix(x, y, 255, 192, 64, 216);
      plotMix(x + 1, y, 255, 150, 30, 96);
      plotMix(x - 1, y, 255, 150, 30, 96);
      plotMix(x, y + 1, 255, 150, 30, 96);
      plotMix(x, y - 1, 255, 150, 30, 96);
    }
  }

  // sparse glyphs, silhouette band only: a text field, not noise
  function drawGlyphs(api) {
    const capN = GLYPH_CAP[level];
    if (!capN || !cellZ) return;
    const fs = Math.max(9, Math.min(18, pScale * 0.13));
    const cell = fs * 1.6;
    const cols = Math.max(1, (W / cell) | 0);
    const rows = Math.max(1, (H / cell) | 0);
    const used = cols * rows;
    if (used > cellCap) return;
    cellZ.fill(-1e9, 0, used);
    for (let i = 0; i < n; i++) {
      const nz = rnz[i];
      if (nz < 0 || nz > 0.16) continue; // front side, silhouette band only
      const x = sx[i], y = sy[i];
      if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
      const k = ((y / cell) | 0) * cols + ((x / cell) | 0);
      if (vz[i] > cellZ[k]) { cellZ[k] = vz[i]; cellI[k] = i; }
    }
    let occ = 0;
    for (let k = 0; k < used; k++) if (cellZ[k] > -1e8) cellList[occ++] = k;
    if (occ === 0) return;
    const stride = occ > capN ? Math.ceil(occ / capN) : 1;

    ctx.font = fs.toFixed(1) + "px ui-monospace, Menlo, Consolas, 'Courier New', monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgb(" + GLYPH_MINT[0] + "," + GLYPH_MINT[1] + "," + GLYPH_MINT[2] + ")";
    ctx.globalAlpha = 0.7;
    for (let q = 0; q < occ; q += stride) {
      const k = cellList[q];
      const i = cellI[k];
      const mat = PM[surf.part[i]];
      if (mat === MAT_FUR || mat === MAT_CAP) continue; // hat stays crisp
      const gx = (k % cols) * cell + cell * 0.5;
      const gy = ((k / cols) | 0) * cell + cell * 0.55;
      // a front-side vertex can still sit behind the near skin (the body in the
      // FRONT preset): such a glyph would read through the glass as noise
      if (depOn && att8(gx, gy, vz[i]) < 96) continue;
      const s = lam[i] > 1 ? 1 : lam[i];
      ctx.fillText(api.shadeChar(s), gx, gy);
    }
    ctx.globalAlpha = 1;
  }

  // ---------- the frame ----------
  function render(api, now) {
    if (!img) return;
    if (!api.surface) {
      setBadge("NO SURFACE");
      return;
    }

    // rebuild gate: the skin is expensive to build, so only on a real change
    const sig = stateSig();
    if (sig !== surfSig || !surf) {
      const s = api.surface(SKIN);
      if (!s || s.nv === 0) return;
      if (s !== surf) buildGeometry(s);
      else buildInk();
      surfSig = sig;
      builtAt = now;
      setBadge(qualityLabel());
    }
    if (triCount === 0 || surf.nv !== n) return;

    const view = api.view;
    T.cy = Math.cos(view.theta);
    T.sy = Math.sin(view.theta);
    T.cp = Math.cos(view.pitch);
    T.sp = Math.sin(view.pitch);
    pCamD = api.camScale().camD || 6.5;
    const L = api.LIGHT;
    const Lx = L[0], Ly = L[1], Lz = L[2];
    const hL = Math.hypot(Lx, Ly, Lz + 1) || 1;
    const blinnX = Lx / hL, blinnY = Ly / hL, blinnZ = (Lz + 1) / hL;
    const cy = T.cy, syw = T.sy, cp = T.cp, sp = T.sp;
    F.Lx = Lx; F.Ly = Ly; F.Lz = Lz;

    zbuf.fill(-1e9);
    buf32.fill(BG_PACK);
    // hidden geometry is only drawn at Q0/Q1, so the depth prepass is skipped
    // at Q2 (and in X-RAY mode, where nothing is attenuated)
    const needDep = !xray && level < 2;
    depOn = needDep;
    if (needDep) {
      dep.fill(NO_DEP);
      hid.fill(0);
    }

    // --- project the skin's vertices once, rotate its normals, measure bounds
    const pos = surf.pos, nrm = surf.nrm;
    let minPX = 1e9, maxPX = -1e9, minPY = 1e9, maxPY = -1e9;
    let minZ = 1e9, maxZ = -1e9;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const px = pos[o], py = pos[o + 1], pz = pos[o + 2];
      const x1 = px * cy + pz * syw;
      const z1 = -px * syw + pz * cy;
      const y2 = py * cp - z1 * sp;
      const z2 = py * sp + z1 * cp;
      const f = pCamD / (pCamD - z2);
      const ax = x1 * f, ay = y2 * f;
      sx[i] = ax;
      sy[i] = ay;
      vz[i] = z2;
      if (ax < minPX) minPX = ax;
      if (ax > maxPX) maxPX = ax;
      if (ay < minPY) minPY = ay;
      if (ay > maxPY) maxPY = ay;
      if (z2 < minZ) minZ = z2;
      if (z2 > maxZ) maxZ = z2;

      const nx = nrm[o], ny = nrm[o + 1], nz = nrm[o + 2];
      const nx1 = nx * cy + nz * syw;
      const nz1 = -nx * syw + nz * cy;
      const ny2 = ny * cp - nz1 * sp;
      const nz2 = ny * sp + nz1 * cp;
      rnx[i] = nx1;
      rny[i] = ny2;
      rnz[i] = nz2;
      let d = nx1 * Lx + ny2 * Ly + nz2 * Lz;
      let li = ((0.5 + 0.5 * d) * 255) | 0;
      if (li < 0) li = 0; else if (li > 255) li = 255;
      lam[i] = POW[li];
    }

    // whisker points share the fit (same transform), so they are measured too
    if (wpw) {
      const nwp = wpx.length;
      for (let i = 0; i < nwp; i++) {
        const o = i * 3;
        const px = wpw[o], py = wpw[o + 1], pz = wpw[o + 2];
        const x1 = px * cy + pz * syw;
        const z1 = -px * syw + pz * cy;
        const y2 = py * cp - z1 * sp;
        const z2 = py * sp + z1 * cp;
        const f = pCamD / (pCamD - z2);
        const ax = x1 * f, ay = y2 * f;
        wpx[i] = ax;
        wpy[i] = ay;
        wpz[i] = z2;
        if (ax < minPX) minPX = ax;
        if (ax > maxPX) maxPX = ax;
        if (ay < minPY) minPY = ay;
        if (ay > maxPY) maxPY = ay;
      }
    }

    // framing: fit the skin's projected bounds into the pane with a margin, so
    // the rat fills this tall pane at every angle and zoom without an edge hug
    const zoom = view.zoom;
    const spanX = Math.max(1e-3, maxPX - minPX);
    const spanY = Math.max(1e-3, maxPY - minPY);
    pScale = zoom * Math.min((W * 0.86) / spanX, (H * 0.84) / spanY);
    pMidX = (minPX + maxPX) * 0.5;
    pMidY = (minPY + maxPY) * 0.5;
    halfW = W * 0.5;
    halfH = H * 0.5;
    for (let i = 0; i < n; i++) {
      sx[i] = halfW + (sx[i] - pMidX) * pScale;
      sy[i] = halfH - (sy[i] - pMidY) * pScale;
    }
    for (let i = 0; i < wpx.length; i++) {
      wpx[i] = halfW + (wpx[i] - pMidX) * pScale;
      wpy[i] = halfH - (wpy[i] - pMidY) * pScale;
    }

    const yG = api.model.sceneYMin - 0.02;
    if (gridOn) drawFloor(yG, zoom);

    // 2. faces: shade, bucket-sort far -> near, alpha-fill as layered glass
    const zSpan = Math.max(1e-4, maxZ - minZ);
    const zInv = 1 / zSpan;
    const FORCE = surf.FORCE, part = surf.part, matTab = MAT;
    bCount.fill(0);
    for (let t = 0; t < triCount; t++) {
      const i0 = t * 3;
      const a = triV[i0], b = triV[i0 + 1], c = triV[i0 + 2];
      const zAvg = (vz[a] + vz[b] + vz[c]) * (1 / 3);

      let nx = rnx[a] + rnx[b] + rnx[c];
      let ny = rny[a] + rny[b] + rny[c];
      let nz = rnz[a] + rnz[b] + rnz[c];
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const inv = 1 / nl;
      nx *= inv; ny *= inv; nz *= inv;
      const front = nz >= 0;
      if (!front) { nx = -nx; ny = -ny; nz = -nz; }
      // the nearest front surface, at reduced resolution: what everything
      // hidden is measured against this frame
      if (front && needDep) {
        rasterZ(sx[a], sy[a], vz[a], sx[b], sy[b], vz[b], sx[c], sy[c], vz[c]);
      }

      const mat = triMat[t];
      const m = matTab[mat];
      // forced shade (nose / eyes / hat fur) comes from the surface itself
      const fa = FORCE[part[a]], fb2 = FORCE[part[b]], fc = FORCE[part[c]];
      let s;
      if (fa >= 0 || fb2 >= 0 || fc >= 0) {
        let acc = 0, cnt = 0;
        if (fa >= 0) { acc += fa; cnt++; }
        if (fb2 >= 0) { acc += fb2; cnt++; }
        if (fc >= 0) { acc += fc; cnt++; }
        s = acc / cnt;
      } else {
        const d = nx * Lx + ny * Ly + nz * Lz;
        let li = ((0.5 + 0.5 * d) * 255) | 0;
        if (li < 0) li = 0;
        else if (li > 255) li = 255;
        s = POW[li];
        if (!front) s *= 0.72;
      }
      if (mat === MAT_CAP) s = 0.62 + 0.38 * s;

      const rimD = 1 - (nz < 0 ? -nz : nz);
      const fres = rimD * rimD * rimD;
      const zf = (zAvg - minZ) * zInv; // 0 far .. 1 near

      // tone: deep -> core, bent toward the refraction tone by rotated nx,
      // then lifted toward the fresnel rim
      let r = m.deep[0] + (m.core[0] - m.deep[0]) * s;
      let g = m.deep[1] + (m.core[1] - m.deep[1]) * s;
      let bc = m.deep[2] + (m.core[2] - m.deep[2]) * s;
      const refr = 0.5 + 0.5 * nx;
      const k = front ? 0.24 * refr : 0.42 + 0.3 * refr;
      r += (m.alt[0] - r) * k;
      g += (m.alt[1] - g) * k;
      bc += (m.alt[2] - bc) * k;
      const rk = fres * 0.9;
      r += (m.rim[0] - r) * rk;
      g += (m.rim[1] - g) * rk;
      bc += (m.rim[2] - bc) * rk;

      let alpha = A_BASE + A_RIM * fres;
      if (front) {
        // face-on the skin is the thickest barrier it ever is: occlude a little
        // more there, so a front view is not a clear window into the body
        if (!xray) alpha += A_SOLID * nz * nz;
        const nd = nx * blinnX + ny * blinnY + nz * blinnZ;
        if (nd > 0) {
          const n2 = nd * nd, n4 = n2 * n2, n8 = n4 * n4;
          const n16 = n8 * n8, n32 = n16 * n16, n64 = n32 * n32;
          const spec = n8 * 34 + n64 * 210;
          r += spec; g += spec; bc += spec;
          alpha += n8 * 26;
        }
      } else {
        alpha *= 0.68;
      }

      const fog = (1 - zf) * FOG_MAX;
      const fk = 1 - fog;
      r = BG[0] + (r - BG[0]) * fk;
      g = BG[1] + (g - BG[1]) * fk;
      bc = BG[2] + (bc - BG[2]) * fk;
      alpha *= 0.62 + 0.38 * zf;
      if (alpha > 236) alpha = 236;
      if (r > 255) r = 255; else if (r < 0) r = 0;
      if (g > 255) g = 255; else if (g < 0) g = 0;
      if (bc > 255) bc = 255; else if (bc < 0) bc = 0;
      triR[t] = r;
      triG[t] = g;
      triB[t] = bc;
      triA[t] = alpha < 4 ? 4 : alpha;

      let bk = (((zAvg - minZ) * zInv) * NB) | 0;
      if (bk >= NB) bk = NB - 1;
      else if (bk < 0) bk = 0;
      triBack[t] = front ? 0 : 1;
      bOf[t] = bk;
      bCount[bk]++;
    }

    // bucket sort: O(n + buckets), no comparator / no allocation
    let acc = 0;
    for (let b = 0; b < NB; b++) {
      bStart[b] = acc;
      bCur[b] = acc;
      acc += bCount[b];
    }
    for (let t = 0; t < triCount; t++) triOrder[bCur[bOf[t]]++] = t;

    const frontOnly = level >= 1;
    for (let b = 0; b < NB; b++) {
      const end = bStart[b] + bCount[b];
      for (let q = bStart[b]; q < end; q++) {
        const t = triOrder[q];
        // the far side is a dim interior tint: half of it is plenty
        if (triBack[t] && (frontOnly || (t & 1))) continue;
        const i0 = t * 3;
        const a = triV[i0], bb = triV[i0 + 1], c = triV[i0 + 2];
        const xa = sx[a], ya = sy[a], xb = sx[bb], yb = sy[bb], xc = sx[c], yc = sy[c];
        if ((xa < 0 && xb < 0 && xc < 0) || (xa >= W && xb >= W && xc >= W)) continue;
        if ((ya < 0 && yb < 0 && yc < 0) || (ya >= H && yb >= H && yc >= H)) continue;
        let av = triA[t];
        if (triBack[t] && needDep) {
          // hidden face: fade by how far it sits behind the front skin
          av = (av * att8((xa + xb + xc) * (1 / 3), (ya + yb + yc) * (1 / 3),
            (vz[a] + vz[bb] + vz[c]) * (1 / 3)) + 128) >> 8;
          if (av < 3) continue;
        }
        fillTri(xa, ya, xb, yb, xc, yc, triR[t], triG[t], triB[t], av);
      }
    }

    // 3. ink. Back lines first (seen through the glass), then the z-tested
    //    front wire; silhouette crossings get a wide halo.
    F.minZ = minZ;
    F.zInv = zInv;
    F.wReg = zoom >= 1.7 ? 2 : 1;
    F.wSil = zoom >= 1.7 ? 3 : 2;
    F.glow = level === 0;
    for (let pass = 0; pass < 2; pass++) {
      const wantBack = pass === 0;
      if (wantBack && level >= 2) continue;
      F.wantBack = wantBack;
      if (inkMode === 1) inkMesh();
      else { inkContours(inkX); inkContours(inkZ); }
    }
    inkWhiskers();
    inkCarve();

    ctx.putImageData(img, 0, 0);

    // 4. bloom: downscale, self-multiply to threshold the highlights, add back
    if (level === 0 && glowActx && glowBctx) {
      glowActx.globalCompositeOperation = "source-over";
      glowActx.clearRect(0, 0, gaW, gaH);
      glowActx.drawImage(canvas, 0, 0, gaW, gaH);
      glowActx.globalCompositeOperation = "multiply";
      glowActx.drawImage(glowA, 0, 0, gaW, gaH);
      glowActx.globalCompositeOperation = "source-over";
      glowBctx.clearRect(0, 0, gbW, gbH);
      glowBctx.drawImage(glowA, 0, 0, gbW, gbH);
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = 0.5;
      ctx.drawImage(glowA, 0, 0, W, H);
      ctx.globalAlpha = 0.42;
      ctx.drawImage(glowB, 0, 0, W, H);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }

    if (glyphsOn && GLYPH_CAP[level] > 0) drawGlyphs(api);

    // adaptive quality: harness-smoothed pane ms drives the level (cooldown)
    // a build is a one-off 100-300 ms hitch: give the average time to forget it
    const ms = api.fpsInfo.ms;
    if (now - builtAt < 1600) levelT = now;
    if (now > 2200 && now - levelT > 900) {
      if (ms > 9 && level < 2) { level++; applyLevel(now); }
      else if (ms < 5.5 && level > 0) { level--; applyLevel(now); }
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
    title: "2 · WIREFRAME GLASS",
    mount,
    resize,
    frame,
  });
})();
