"use strict";
/*
 * DEEP FIELD — direction "deepfield" for enhanced.html (v5).
 *
 * v5 draws the ONE seamless skin from js/enhanced/surface.js instead of the raw
 * js/rat.js point cloud. The cloud contains every part shell, including the
 * points buried inside other parts, and that is what produced the "overlapping
 * spheres" seams v4 fought with opposite-pair normal averaging, crease ink, a
 * shade fillet and an ear-suppression hack under the santa hat. The smooth-union
 * surface has none of that: no interior geometry, one smooth normal per vertex,
 * and the ears are simply not built while the hat is on. All four workarounds
 * are gone.
 *
 * Per frame: surface vertices -> z-buffer + shade in an S× finer sub-grid -> per
 * char cell (front-most depth wins, shade is the depth-weighted average of the
 * near-front cluster) -> glyph. What is new besides the geometry:
 *
 *  - form shading over the whole ramp: half lambert against a key light that is
 *    the shared LIGHT pulled toward the side (shading the flank with LIGHT's own
 *    +z leaves the whole side of the body on one tone — the flat '@' mass),
 *    with an 0.18 ambient floor, a soft fill from the opposite shoulder, two
 *    Blinn lobes (h^32 highlight, h^8 sheen) and a fresnel rim. Only specular
 *    and rim reach the top glyphs, so '@' means "highlight", not "body".
 *  - screen-space AO from the depth buffer: the averaged Laplacian of the depth
 *    only goes positive where the surface dips away from the viewer with nearer
 *    cells around it, i.e. in a real pocket (neck, leg roots, under the belly,
 *    the brim over the skull) — a rounded body never darkens just for being
 *    round, and a convex silhouette never darkens at all.
 *  - part identity: hat cap red, hat fur white (both keep their form, fur is
 *    floored bright), eyes near-black with a bright catch-light and a dimmed
 *    socket ring, nose bright, and — in pumpkin season — the carved face cells
 *    as bright amber cells over the head.
 *  - whiskers are thin lines taken from surf.whiskers and drawn in the cell
 *    layer with a slope-chosen glyph (- / \), instead of a point fan.
 *  - framing: the char grid is planned from the stage size and the projected
 *    box, so the text box fills the pane, and the auto-fit still cannot clip at
 *    zoom 2.5 (the fit is the largest scale that keeps the whole rat inside).
 *
 * Per-part colouring is unchanged from the rest of the app: body is the pane's
 * green, carve is amber, hat fur is white and the hat cap is red.
 */
(function () {
  const CHAR_ASPECT = 1 / 0.6;      // cell height / width, same as common.js
  const CELL_BUDGET = 36000;        // char cells at zoom 1, scaled by sqrt(zoom)
  const SUBCELL_CAP = 160000;       // S*S*cols*rows sub-cell budget
  const REALLOC_DELTA = 0.18;       // >18% cell-count change reallocs the grids
  const FIT_PAD = 1.5;              // empty char cells kept around the auto-fit box
  const EPS_SUB = 1.6;              // near-front cluster eps, sub-cell units
  const SPEC_TIGHT_GAIN = 0.28;     // h^32 lobe: the highlight (higher gains outline
                                    // the haunch bulge as a hard oval, reading as a sphere)
  const SPEC_BROAD_GAIN = 0.08;     // h^4 lobe: broad sheen that feathers the highlight
  const RIM_GAIN = 0.15;            // fresnel rim
  const AMBIENT = 0.18, DIFFUSE = 0.80;  // body tone range 0.18..0.98, so only
                                         // specular and rim reach the top glyphs
  const FILL_GAIN = 0.16;           // fill light on the shadow side
  const CONTOUR = 0.7;              // ramp steps added on the silhouette
  const AO_STRENGTH = 0.55;         // share of the shade screen-space AO may remove
  const AO_DEPTH = 1.20;            // world depth that counts as a full pocket
  const OV_EPS = 0.10;              // overlay (whisker / carve) depth tolerance
  const CARVE_BIAS = 0.08;          // lift carved cells over the pumpkin skin
  const FILL_MIN = 7;               // of 8 filled neighbours, to close a pinhole
  const SAMPLE_K = 0;               // 0 = mesh vertices only (cheapest: ~32k),
                                    // 1 = + quad centres, 2 = + edge midpoints
  const MIN_FS = 3;                 // smallest legible glyph, px
  const STRIDE = 2;                 // vertices skipped in the per-frame bounds scan

  // per-point classes
  const C_BODY = 0, C_FUR = 1, C_CAP = 2, C_STEM = 3, C_EYE = 4, C_NOSE = 5, C_CARVE = 6;
  const DITH_AMP = [0.8, 0.6, 0.45, 0.6, 0.2, 0.2, 0.25];
  const TEX_AMP = [1.0, 0.75, 0.3, 0.5, 0.0, 0.0, 0.0];
  const TEX_SCALE = 0.020;          // fur grain, in shade units
  const WCH = ["-", "/", "\\"];     // whisker glyphs by screen slope

  const RAT_KEYS = ["bodyLen", "bodyChunk", "headSize", "earSize", "snoutLen",
    "eyeSize", "legLen", "tailLen", "tailCurl", "whiskerLen"];

  let api = null;
  let pre = null;

  // --- source geometry (rebuilt when the rat or the season changes) ---
  let nSrc = 0, srcPos = null, srcNrm = null, srcCls = null, srcTex = null, srcDim = null;
  let bndPos = null, nBnd = 0;      // exact vertices, for the auto-fit bounds scan
  let whiskSegs = null, nWhiskSeg = 0;
  let carvePos = null, nCarve = 0;
  let haveBuild = false;
  const ratSig = new Float64Array(RAT_KEYS.length);
  let seasonSig = "\u0000";

  // --- char grid + sub-cell buffers ---
  let ready = false;
  let S = 3;                        // sub-cell multiplier, adaptive 1..3
  let cols = 0, rows = 0, fs = 0;
  let sCols = 0, sRows = 0;
  let zbuf = null, sbuf = null, fbuf = null;
  let cZ = null, cS = null, cF = null, cFilled = null;
  let ovZ = null, ovK = null;       // overlay layer: 1 = carve, 2..4 = whisker glyph
  let rowsPlain = null, rowsHtml = null;
  let lastSChange = -1e9;
  let srcH = 0.04;                  // lattice spacing of the surface vertices
  let planZoom = -1;                // shared zoom the current grid was planned for
  let lastBadge = "";
  let failed = false;
  const opt = { spec: true, rim: true, ao: true, dith: true, edge: true, fur: true };

  let HX = 0, HY = 0, HZ = 1;       // Blinn half-vector (light + view), view space
  let KX = 0, KY = 1, KZ = 0;       // key light, pulled toward the side
  let FX = 0, FY = -1, FZ = 0;      // fill light, opposite shoulder
  const plan = { cols: 0, rows: 0, fs: 0 }; // reused grid plan (no per-frame alloc)

  // eye centres + outward normals (2 sides), for the glaze
  const eyeCX = [0, 0], eyeCY = [0, 0], eyeCZ = [0, 0];
  const eyeNX = [0, 0], eyeNY = [0, 0], eyeNZ = [0, 0];
  const eyeOK = [false, false];

  const esc = (ch) => ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;

  function maxS() {
    return Math.max(1, Math.min(3, Math.floor(Math.sqrt(SUBCELL_CAP / Math.max(1, cols * rows)))));
  }

  // ---------- source geometry ----------
  function ensureBuild(a) {
    const st = a.state, r = st && st.rat;
    if (!r || typeof a.surface !== "function") return false;
    const season = typeof festiveSeason === "function" ? festiveSeason() : null;
    let dirty = !haveBuild || season !== seasonSig;
    for (let i = 0; i < RAT_KEYS.length; i++) {
      const v = r[RAT_KEYS[i]];
      if (v !== ratSig[i]) { ratSig[i] = v; dirty = true; }
    }
    if (!dirty) return true;
    seasonSig = season;
    const s = a.surface("fine");
    if (!s || !s.nv) return false;
    srcH = s.h;
    buildFrom(s, a);
    haveBuild = true;
    return true;
  }

  function buildFrom(s, a) {
    bndPos = s.pos;
    nBnd = s.nv * 3;
    // the vertex cloud is the cheapest source with even coverage; samples(k)
    // doubles or quadruples the per-frame projection cost for no visible gain
    const smp = SAMPLE_K > 0 ? s.samples(SAMPLE_K)
      : { n: s.nv, pos: s.pos, nrm: s.nrm, part: s.part };
    nSrc = smp.n;
    srcPos = smp.pos;
    srcNrm = smp.nrm;
    const part = smp.part;
    const P2 = s.P || {};
    const iEye = P2.EYE, iNose = P2.NOSE, iFur = P2.FUR, iCap = P2.CAP, iStem = P2.STEM;

    srcCls = new Uint8Array(nSrc);
    srcTex = new Float32Array(nSrc);
    srcDim = new Float32Array(nSrc);
    srcDim.fill(1);
    eyeOK[0] = eyeOK[1] = false;

    // eye centres, one per side (the rat faces +X, so the sides are ±Z), and
    // the nose centre: the nose is a 0.07 bump on the snout tip, far too small
    // to own whole cells, so its neighbourhood is painted as nose instead
    const exC = [0, 0], eyC = [0, 0], ezC = [0, 0], ec = [0, 0];
    const enX = [0, 0], enY = [0, 0], enZ = [0, 0];
    let nxC = 0, nyC = 0, nzC = 0, nc = 0;
    for (let i = 0, i3 = 0; i < nSrc; i++, i3 += 3) {
      const p = part[i];
      if (p === iNose) { nxC += srcPos[i3]; nyC += srcPos[i3 + 1]; nzC += srcPos[i3 + 2]; nc++; continue; }
      if (p !== iEye) continue;
      const k = srcPos[i3 + 2] >= 0 ? 1 : 0;
      exC[k] += srcPos[i3]; eyC[k] += srcPos[i3 + 1]; ezC[k] += srcPos[i3 + 2]; ec[k]++;
      enX[k] += srcNrm[i3]; enY[k] += srcNrm[i3 + 1]; enZ[k] += srcNrm[i3 + 2];
    }
    for (let k = 0; k < 2; k++) {
      if (!ec[k]) continue;
      exC[k] /= ec[k]; eyC[k] /= ec[k]; ezC[k] /= ec[k];
      eyeCX[k] = exC[k]; eyeCY[k] = eyC[k]; eyeCZ[k] = ezC[k];
      const nl = Math.hypot(enX[k], enY[k], enZ[k]) || 1;
      eyeNX[k] = enX[k] / nl; eyeNY[k] = enY[k] / nl; eyeNZ[k] = enZ[k] / nl;
      eyeOK[k] = true;
    }
    if (nc) { nxC /= nc; nyC /= nc; nzC /= nc; }
    const eyeR = Math.max(0.05, 0.1 * (a.state.rat.eyeSize || 1));
    const sockR = eyeR * 2.6;
    // the eye sits flush in the skull, so its own surface is only a sliver: the
    // disc is widened to ~4 cells so the dark eye and its catch-light resolve
    const eyeDiscR2 = eyeR * eyeR * 2.6;
    const noseR2 = 0.025;             // ~2 cells around the snout tip

    for (let i = 0, i3 = 0; i < nSrc; i++, i3 += 3) {
      const p = part[i];
      let cl = C_BODY;
      if (p === iFur) cl = C_FUR;
      else if (p === iCap) cl = C_CAP;
      else if (p === iStem) cl = C_STEM;
      else if (p === iEye) cl = C_EYE;
      else if (p === iNose) cl = C_NOSE;
      const x = srcPos[i3], y = srcPos[i3 + 1], z = srcPos[i3 + 2];
      if (cl === C_BODY) {
        if (nc) {
          const dx = x - nxC, dy = y - nyC, dz = z - nzC;
          if (dx * dx + dy * dy + dz * dz < noseR2) cl = C_NOSE;
        }
        if (ec[0] || ec[1]) {
          for (let k = 0; k < 2; k++) {
            if (!ec[k]) continue;
            const dx = x - exC[k], dy = y - eyC[k], dz = z - ezC[k];
            if (dx * dx + dy * dy + dz * dz < eyeDiscR2) { cl = C_EYE; break; }
          }
        }
      }
      srcCls[i] = cl;
      // world-space grain: it rides the body instead of shimmering in screen space
      srcTex[i] = Math.sin(x * 5.1 + z * 3.7) * 0.62
                + Math.sin(y * 9.3 - x * 2.9 + z * 1.7) * 0.38;
      // dim a thin ring around each eye so the near-black eye reads at a glance
      if (cl === C_BODY && (ec[0] || ec[1])) {
        let d2 = 1e9;
        for (let k = 0; k < 2; k++) {
          if (!ec[k]) continue;
          const dx = x - exC[k], dy = y - eyC[k], dz = z - ezC[k];
          const q = dx * dx + dy * dy + dz * dz;
          if (q < d2) d2 = q;
        }
        const d = Math.sqrt(d2);
        if (d < sockR && d > eyeR * 0.75) { srcDim[i] = 0.78; srcTex[i] = 0; }
      }
    }

    // whiskers: flat world-space segment list, marched in screen space per frame
    const wl = s.whiskers || [];
    let segs = 0;
    for (let k = 0; k < wl.length; k++) segs += Math.max(0, wl[k].length - 1);
    nWhiskSeg = segs;
    whiskSegs = segs ? new Float32Array(segs * 6) : null;
    let o = 0;
    for (let k = 0; k < wl.length; k++) {
      const line = wl[k];
      for (let i = 0; i + 1 < line.length; i++) {
        const p0 = line[i], p1 = line[i + 1];
        whiskSegs[o++] = p0[0]; whiskSegs[o++] = p0[1]; whiskSegs[o++] = p0[2];
        whiskSegs[o++] = p1[0]; whiskSegs[o++] = p1[1]; whiskSegs[o++] = p1[2];
      }
    }

    // pumpkin season: the carved-face points from the raw model (they are the
    // only thing in that cloud this pane still wants)
    carvePos = null;
    nCarve = 0;
    if (s.pumpkin) {
      const mp = (a.model && a.model.pts) || [];
      const arr = [];
      for (let i = 0; i < mp.length; i++) {
        const p = mp[i];
        if (p.carve) arr.push(p.x, p.y, p.z);
      }
      if (arr.length) { carvePos = new Float32Array(arr); nCarve = arr.length / 3; }
    }
  }

  // ---------- grid planning ----------
  // The rat's on-screen size is the pane fit times the shared zoom, exactly
  // like the wireframe pane: zoom > 1 makes the rat bigger and it crops at the
  // PANE edge (never at a smaller text box). The grid is the rat's box clipped
  // to the pane, at the finest glyph the cell budget allows — so at zoom 1 no
  // stage space is wasted on empty rows, and zooming in grows the grid until
  // it fills the pane.
  function planGrid(a, bx, byMin, byMax) {
    const w = a.w, h = a.h;
    const dx = Math.max(0.4, 2 * bx);
    const dy = Math.max(0.4, byMax - byMin);
    const zoom = a.view.zoom;
    const budget = Math.round(CELL_BUDGET * (0.55 + 0.45 * Math.sqrt(zoom)));
    const minFs = zoom > 1.6 && w > 620 ? 2 : MIN_FS;
    let bestCells = 0;
    plan.cols = 0; plan.rows = 0; plan.fs = 0;
    for (let f = minFs; f <= 11; f++) {
      const cmax = Math.floor(w / (f * 0.6));
      const rmax = Math.floor(h / f);
      if (cmax < 24 || rmax < 8) continue;
      const fit = Math.min((cmax - 2 * FIT_PAD) / (dx * CHAR_ASPECT), (rmax - 2 * FIT_PAD) / dy);
      const s = fit * zoom;
      const c = Math.min(cmax, Math.ceil(dx * CHAR_ASPECT * s + 2 * FIT_PAD));
      const r = Math.min(rmax, Math.ceil(dy * s + 2 * FIT_PAD));
      const cells = c * r;
      if (cells > budget) continue;      // too fine for the cell budget
      // every f renders the rat at the same px size (pane fit x zoom), so take
      // the finest glyph grid that fits the budget
      if (cells > bestCells) { bestCells = cells; plan.cols = c; plan.rows = r; plan.fs = f; }
    }
    if (!plan.cols) {
      // tiny pane or a budget too small for any box: fall back
      const f = minFs + 1;
      plan.fs = f;
      plan.cols = Math.max(24, Math.min(Math.floor(w / (f * 0.6)), Math.round(budget / 12)));
      plan.rows = Math.max(8, Math.floor(h / f));
    }
  }

  function alloc() {
    if (S > maxS()) S = maxS();
    sCols = cols * S;
    sRows = rows * S;
    const n = sCols * sRows;
    zbuf = new Float32Array(n);
    sbuf = new Float32Array(n);
    fbuf = new Uint8Array(n);
    const cells = cols * rows;
    cZ = new Float32Array(cells);
    cS = new Float32Array(cells);
    cF = new Uint8Array(cells);
    cFilled = new Uint8Array(cells);
    ovZ = new Float32Array(cells);
    ovK = new Uint8Array(cells);
    rowsPlain = new Array(rows);
    rowsHtml = new Array(rows);
  }

  function useGrid(p) {
    cols = p.cols; rows = p.rows; fs = p.fs;
    pre.style.fontSize = fs + "px";
    alloc();
  }

  // ---------- shading ----------
  // rnx/rny/rnz are the view-space normal, tex/dim the per-point grain and the
  // eye-socket dim, z the view-space depth
  function shadeAt(cls, rnx, rny, rnz, tex, dim, z) {
    // key term: half lambert, so the body runs bright -> dark instead of
    // sitting on one tone. The curve (0.55 l + 0.45 l^2) opens the mid-tones.
    const dk = rnx * KX + rny * KY + rnz * KZ;
    const l = dk > 0 ? dk : 0;

    if (cls === C_EYE) {
      // near-black with a small bright catch-light: at cell resolution that is
      // the only way the eye reads as an eye and not as a hole
      let s = 0.09;
      if (l > 0.72) { const q = (l - 0.72) * 3.6; s += q * q * 1.35; }
      return s > 1 ? 1 : s;
    }
    if (cls === C_NOSE) return 0.84 + 0.14 * l;

    let s;
    // linear half-lambert with a slight L^2 term: the mid-tones stay open (a
    // pure L^2 curve leaves the whole flank in the dark half of the ramp)
    const base = AMBIENT + DIFFUSE * (0.8 * l + 0.2 * l * l);
    if (cls === C_CAP) s = 0.20 + 0.62 * l;        // cloth: deep red, keeps its form
    else if (cls === C_FUR) s = 0.60 + 0.34 * l;   // white brim / pompom, floored bright
    else if (cls === C_STEM) s = 0.18 + 0.60 * l;
    else s = base;

    // fill from the opposite shoulder so the shadow side still carries form;
    // it fades out where the key already lights the cell, so it can never push
    // the lit flank into a clipped '@' plateau
    const df = rnx * FX + rny * FY + rnz * FZ;
    if (df > 0) s += df * FILL_GAIN * (1 - l);

    if (opt.spec && cls !== C_STEM) {
      const h = rnx * HX + rny * HY + rnz * HZ;
      if (h > 0) {
        const h2 = h * h, h4 = h2 * h2, h8 = h4 * h4, h16 = h8 * h8;
        s += h16 * h16 * SPEC_TIGHT_GAIN + h4 * SPEC_BROAD_GAIN;
      }
    }
    if (opt.rim) {
      // fresnel: grazing normals (the silhouette) pick up light
      const az = rnz < 0 ? -rnz : rnz;
      const fr = 1 - az;
      s += fr * fr * fr * RIM_GAIN;
    }
    if (opt.fur) s += tex * TEX_SCALE * TEX_AMP[cls];
    s *= dim;
    if (s > 1) s = 1;
    if (s < 0) s = 0;
    return s;
  }

  function mount(stage, a) {
    api = a;
    // Blinn half-vector: normalize(LIGHT + (0,0,1)); LIGHT is in view space
    const L = api.LIGHT;
    const hl = Math.hypot(L[0], L[1], L[2] + 1) || 1;
    HX = L[0] / hl; HY = L[1] / hl; HZ = (L[2] + 1) / hl;

    // KEY: the shared light pulled toward the side. The front face of the body
    // points at the camera, so shading it with LIGHT's own +z leaves the whole
    // flank on one tone (the flat '@' mass); with z damped the flank gets a real
    // light-to-shadow gradient and the rim/spec still agree with the other panes.
    const kz = L[2] * 0.7;
    const kl = Math.hypot(L[0], L[1], kz) || 1;
    KX = L[0] / kl; KY = L[1] / kl; KZ = kz / kl;
    // FILL: from the opposite shoulder and below, so the shadow side keeps form
    const fx = 0.5, fy = -0.45, fz = 0.74;
    const fl = Math.hypot(fx, fy, fz) || 1;
    FX = fx / fl; FY = fy / fl; FZ = fz / fl;

    pre = document.createElement("pre");
    pre.className = "chargrid";
    stage.appendChild(pre);
    ready = ensureBuild(a);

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
    mk("SPEC", "spec");
    mk("RIM", "rim");
    mk("AO", "ao");
    mk("DITH", "dith");
    mk("EDGE", "edge");
    mk("FUR", "fur");
    api.badge("…");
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

  function render(now, a) {
    if (!pre) return;
    if (a.w < 24 || a.h < 24) return;      // stage not measured yet
    if (!ready || !ensureBuild(a)) return;

    // the shared view, mirrored from api.rotPoint (one cos/sin pair per frame)
    const cy = Math.cos(a.view.theta), sy = Math.sin(a.view.theta);
    const cp = Math.cos(a.view.pitch), sp = Math.sin(a.view.pitch);

    // --- projected bounds of the surface (+ whiskers): a strided scan of the
    // vertices is the cheapest thing that cannot miss the silhouette ---
    const P = bndPos;
    let bx = 0, byMax = -1e9, byMin = 1e9;
    const end = nBnd;
    for (let i3 = 0; i3 < end; i3 += 3 * STRIDE) {
      const x = P[i3], y = P[i3 + 1], z = P[i3 + 2];
      const x1 = x * cy + z * sy;
      const z1 = -x * sy + z * cy;
      const ry = y * cp - z1 * sp;
      if (ry > byMax) byMax = ry;
      if (ry < byMin) byMin = ry;
      const ax = x1 < 0 ? -x1 : x1;
      if (ax > bx) bx = ax;
    }
    for (let s = 0, o = 0; s < nWhiskSeg; s++, o += 6) {
      for (let e = 0; e < 2; e++) {
        const x = whiskSegs[o + e * 3], y = whiskSegs[o + e * 3 + 1], z = whiskSegs[o + e * 3 + 2];
        const x1 = x * cy + z * sy;
        const z1 = -x * sy + z * cy;
        const ry = y * cp - z1 * sp;
        if (ry > byMax) byMax = ry;
        if (ry < byMin) byMin = ry;
        const ax = x1 < 0 ? -x1 : x1;
        if (ax > bx) bx = ax;
      }
    }
    if (bx < 1e-4) return;
    // the scan strides the vertex cloud, so pad it: an underestimated box is
    // the one way the auto-fit could ever clip
    bx *= 1.02; byMax += 0.02; byMin -= 0.02;

    // --- grid: planned from the stage and the projected box, reallocated only
    // on a material change so the buffers are not rebuilt every frame ---
    planGrid(a, bx, byMin, byMax);
    if (!cols) {
      useGrid(plan);
      planZoom = a.view.zoom;
    } else {
      const curCells = cols * rows;
      const planCells = plan.cols * plan.rows;
      const fitNow = a.fitFont(cols, rows);   // font the current grid can still use
      const tooBig = fitNow < fs;             // the stage shrank under the grid
      const drift = Math.abs(planCells - curCells) / curCells > REALLOC_DELTA;
      const density = plan.fs !== fs && (plan.fs > fs || Math.abs(plan.fs - fs) / fs > 0.26);
      const zoomed = a.view.zoom !== planZoom;
      if (tooBig || drift || density || zoomed) {
        useGrid(plan);
        planZoom = a.view.zoom;
      } else if (fitNow > fs) {
        fs = fitNow;
        pre.style.fontSize = fs + "px";
      }
    }

    // --- adaptive sub-cell multiplier, with a cooldown so it cannot oscillate.
    // Judge by frame ms only: fps is meaningless while the tab is hidden. ---
    if (now - lastSChange > 900) {
      const ms = a.fpsInfo.ms;
      let ns = S;
      if (ms > 9 && S > 1) ns = S - 1;
      else if (ms < 6 && S < maxS()) ns = S + 1;
      if (ns !== S) { S = ns; lastSChange = now; alloc(); }
    }

    // --- scale: pane fit x shared zoom (the wireframe's rule). An axis where
    // the grid is narrower than the pane must still contain the rat, so it
    // caps the scale; an axis where the grid fills the pane crops at its edge,
    // which is the intended zoom-in behaviour. ---
    const cyP = (byMax + byMin) * 0.5;
    const halfH = Math.max(1e-4, (byMax - byMin) * 0.5);
    const halfW = Math.max(1e-4, bx * CHAR_ASPECT);
    const zoom = a.view.zoom;
    const cmaxNow = Math.floor(a.w / (fs * 0.6)), rmaxNow = Math.floor(a.h / fs);
    const paneFit = Math.min((cmaxNow * 0.5 - FIT_PAD) / halfW, (rmaxNow * 0.5 - FIT_PAD) / halfH);
    let scale = paneFit * zoom;
    if (cols < cmaxNow) scale = Math.min(scale, (cols * 0.5 - FIT_PAD) / halfW);
    if (rows < rmaxNow) scale = Math.min(scale, (rows * 0.5 - FIT_PAD) / halfH);

    // char-cell projection constants (the overlay + eye glaze work in cells)
    const kc = scale * CHAR_ASPECT;
    const cc0 = cols * 0.5, cr0 = rows * 0.5;

    const badge = "S" + S + " " + cols + "×" + rows;
    if (badge !== lastBadge) { a.badge(badge); lastBadge = badge; }

    // --- project the surface into the S× finer sub-grid ---
    const ss = scale * S;
    const kx = ss * CHAR_ASPECT;
    const hc = sCols * 0.5, hr = sRows * 0.5;
    const eps = EPS_SUB / ss;
    const N = srcNrm;
    zbuf.fill(-1e9);
    // splat footprint: the surface-nets vertices sit on a regular lattice of
    // spacing srcH; where that spacing projects to more than one sub-cell the
    // lattice leaves empty sub-columns and the far side shows through (speckle
    // and hairline columns). Each point covers its own projected spacing.
    const spC = Math.min(3, Math.max(0, Math.ceil(srcH * kx * 0.75) - 1));
    const spR = Math.min(3, Math.max(0, Math.ceil(srcH * ss * 0.75) - 1));
    for (let i = 0, i3 = 0; i < nSrc; i++, i3 += 3) {
      const x = P[i3], y = P[i3 + 1], z = P[i3 + 2];
      const x1 = x * cy + z * sy;
      const z1 = -x * sy + z * cy;
      const ry = y * cp - z1 * sp;
      const col = Math.round(hc + x1 * kx);
      if (col < 0 || col >= sCols) continue;
      const row = Math.round(hr - (ry - cyP) * ss);
      if (row < 0 || row >= sRows) continue;
      const nx0 = N[i3], ny0 = N[i3 + 1], nz0 = N[i3 + 2];
      const nx1 = nx0 * cy + nz0 * sy;
      const nz1 = -nx0 * sy + nz0 * cy;
      const vnz = ny0 * sp + nz1 * cp;
      if (vnz < -0.12) continue;           // far side of a closed skin: never visible
      const rz = y * sp + z1 * cp;
      let shade = -1;
      const r0 = Math.max(0, row - (spR >> 1)), r1 = Math.min(sRows - 1, r0 + spR);
      const c0 = Math.max(0, col - (spC >> 1)), c1 = Math.min(sCols - 1, c0 + spC);
      for (let rr = r0; rr <= r1; rr++) {
        let idx = rr * sCols + c0;
        for (let cc = c0; cc <= c1; cc++, idx++) {
          if (rz <= zbuf[idx]) continue;
          if (shade < 0) shade = shadeAt(srcCls[i], nx1, ny0 * cp - nz1 * sp, vnz, srcTex[i], srcDim[i], rz);
          zbuf[idx] = rz;
          sbuf[idx] = shade;
          fbuf[idx] = srcCls[i];
        }
      }
    }

    // --- downsample into char cells: front-most depth wins, shade is the
    // depth-weighted average of the cluster sitting just behind it ---
    const cells = cols * rows;
    for (let r = 0; r < rows; r++) {
      const brow = r * S;
      const ro = r * cols;
      for (let c = 0; c < cols; c++) {
        const bcol = c * S;
        const ci = ro + c;
        let front = -1e9, fidx = -1;
        for (let dr = 0; dr < S; dr++) {
          const base = (brow + dr) * sCols + bcol;
          for (let dc = 0; dc < S; dc++) {
            const z = zbuf[base + dc];
            if (z > front) { front = z; fidx = base + dc; }
          }
        }
        if (fidx < 0) { cZ[ci] = -1e9; cS[ci] = 0; cF[ci] = 0; continue; }
        const lim = front - eps;
        let sum = 0, wsum = 0;
        for (let dr = 0; dr < S; dr++) {
          const base = (brow + dr) * sCols + bcol;
          for (let dc = 0; dc < S; dc++) {
            const j = base + dc;
            const z = zbuf[j];
            if (z < lim) continue;
            const w = 1 + (z - lim) / eps;    // the front-most sample counts most
            sum += sbuf[j] * w;
            wsum += w;
          }
        }
        cZ[ci] = front;
        cS[ci] = wsum > 0 ? sum / wsum : sbuf[fidx];
        cF[ci] = fbuf[fidx];
      }
    }

    // --- close pinhole cells: a blank cell enclosed on 7+ of 8 sides takes the
    // neighbour average, so sampling gaps stop reading as swiss cheese while the
    // silhouette cannot grow ---
    cFilled.fill(0);
    for (let i = 0; i < cells; i++) if (cZ[i] > -1e8) cFilled[i] = 1;
    for (let r = 1; r < rows - 1; r++) {
      const ro = r * cols;
      for (let c = 1; c < cols - 1; c++) {
        const ci = ro + c;
        if (cFilled[ci]) continue;
        let cnt = 0, zsum = 0, ssum = 0, cls = C_BODY;
        for (let dr = -1; dr <= 1; dr++) {
          const base = ci + dr * cols;
          for (let dc = -1; dc <= 1; dc++) {
            if (!dr && !dc) continue;
            const j = base + dc;
            if (!cFilled[j]) continue;
            cnt++; zsum += cZ[j]; ssum += cS[j];
            if (cF[j] > cls) cls = cF[j];
          }
        }
        if (cnt >= FILL_MIN) {
          cZ[ci] = zsum / cnt;
          cS[ci] = ssum / cnt;
          cF[ci] = cls;
          cFilled[ci] = 1;
        }
      }
    }

    // --- close one-cell cracks: the surface-nets vertex lattice is regular, so
    // the projection can leave a single empty column (or row) with surface on
    // both sides. The 8-neighbour rule above cannot see those (2 neighbours).
    // Depth and shade must agree across the cell, so a real gap between two
    // limbs or between the tail and the body is never bridged. ---
    for (let r = 1; r < rows - 1; r++) {
      const ro = r * cols;
      for (let c = 1; c < cols - 1; c++) {
        const ci = ro + c;
        if (cFilled[ci]) continue;
        const l = ci - 1, rr = ci + 1, u = ci - cols, d = ci + cols;
        let a = -1, b = -1;
        if (cFilled[l] && cFilled[rr]) { a = l; b = rr; }
        else if (cFilled[u] && cFilled[d]) { a = u; b = d; }
        if (a < 0) continue;
        const dz = cZ[a] - cZ[b];
        if (dz > 0.2 || dz < -0.2) continue;
        const ds = cS[a] - cS[b];
        if (ds > 0.3 || ds < -0.3) continue;
        cZ[ci] = (cZ[a] + cZ[b]) * 0.5;
        cS[ci] = (cS[a] + cS[b]) * 0.5;
        cF[ci] = cF[a] > cF[b] ? cF[a] : cF[b];
        cFilled[ci] = 1;
      }
    }

    // --- screen-space AO: the Laplacian of the depth buffer. A crease (neck,
    // leg roots, under the belly, the brim over the skull) is a local MINIMUM of
    // depth — the surface dips away from the viewer with nearer cells on both
    // sides — while a convex silhouette is a local maximum. So the averaged
    // (neighbour - self) difference only goes positive in the pockets, and a
    // rounded body never darkens just for being round. ---
    if (opt.ao) {
      const k = scale / AO_DEPTH;
      for (let r = 0; r < rows; r++) {
        const ro = r * cols;
        for (let c = 0; c < cols; c++) {
          const ci = ro + c;
          if (!cFilled[ci]) continue;
          const z = cZ[ci];
          let acc = 0, cnt = 0;
          // 4-neighbour Laplacian, with the diagonals at half weight so a
          // single noisy depth sample cannot open a dark speck
          if (c > 0) { const j = ci - 1; if (cFilled[j]) { acc += cZ[j] - z; cnt++; } }
          if (c + 1 < cols) { const j = ci + 1; if (cFilled[j]) { acc += cZ[j] - z; cnt++; } }
          if (r > 0) { const j = ci - cols; if (cFilled[j]) { acc += cZ[j] - z; cnt++; } }
          if (r + 1 < rows) { const j = ci + cols; if (cFilled[j]) { acc += cZ[j] - z; cnt++; } }
          if (r > 0 && c > 0) { const j = ci - cols - 1; if (cFilled[j]) { acc += (cZ[j] - z) * 0.5; cnt += 0.5; } }
          if (r > 0 && c + 1 < cols) { const j = ci - cols + 1; if (cFilled[j]) { acc += (cZ[j] - z) * 0.5; cnt += 0.5; } }
          if (r + 1 < rows && c > 0) { const j = ci + cols - 1; if (cFilled[j]) { acc += (cZ[j] - z) * 0.5; cnt += 0.5; } }
          if (r + 1 < rows && c + 1 < cols) { const j = ci + cols + 1; if (cFilled[j]) { acc += (cZ[j] - z) * 0.5; cnt += 0.5; } }
          if (cnt < 2) continue;
          let o = (acc / cnt) * k;
          if (o <= 0) continue;
          if (o > 1) o = 1;
          o = o * o * (3 - 2 * o);
          cS[ci] *= 1 - AO_STRENGTH * o;
        }
      }
    }

    // --- eye glaze: the eye is a flat disc merged into the skull, so its
    // normals never reach the mirror direction and no specular fires there. The
    // glint is placed instead — one cell up-light from the visible eye centre,
    // only while that eye faces the viewer ---
    for (let k = 0; k < 2; k++) {
      if (!eyeOK[k]) continue;
      const nx1 = eyeNX[k] * cy + eyeNZ[k] * sy;
      const nz1 = -eyeNX[k] * sy + eyeNZ[k] * cy;
      if (eyeNY[k] * sp + nz1 * cp < 0.2) continue;   // eye turned away
      const ex1 = eyeCX[k] * cy + eyeCZ[k] * sy;
      const ez1 = -eyeCX[k] * sy + eyeCZ[k] * cy;
      const ez = eyeCY[k] * sp + ez1 * cp;
      const col = Math.round(cc0 + ex1 * kc) - 1;
      const row = Math.round(cr0 - (eyeCY[k] * cp - ez1 * sp - cyP) * scale) - 1;
      if (col < 0 || col >= cols || row < 0 || row >= rows) continue;
      const ci = row * cols + col;
      if (!cFilled[ci]) continue;
      const dz = cZ[ci] - ez;
      if (dz > 0.3 || dz < -0.3) continue;            // covered by something
      cS[ci] = 1;
      cF[ci] = C_EYE;
    }

    // --- overlay layer: whiskers as thin slope-chosen lines, the pumpkin's
    // carved face as bright cells ---
    ovK.fill(0);
    if (nWhiskSeg) {
      for (let s = 0, o = 0; s < nWhiskSeg; s++, o += 6) {
        const c0 = Math.round(cc0 + (whiskSegs[o] * cy + whiskSegs[o + 2] * sy) * kc);
        const rz0 = -whiskSegs[o] * sy + whiskSegs[o + 2] * cy;
        const y0 = whiskSegs[o + 1];
        const c1 = Math.round(cc0 + (whiskSegs[o + 3] * cy + whiskSegs[o + 5] * sy) * kc);
        const rz1 = -whiskSegs[o + 3] * sy + whiskSegs[o + 5] * cy;
        const y1 = whiskSegs[o + 4];
        const row0 = Math.round(cr0 - (y0 * cp - rz0 * sp - cyP) * scale);
        const row1 = Math.round(cr0 - (y1 * cp - rz1 * sp - cyP) * scale);
        const z0 = y0 * sp + rz0 * cp;
        const z1b = y1 * sp + rz1 * cp;
        const dcx = c1 - c0, dry = row1 - row0;
        const steps = Math.max(Math.abs(dcx), Math.abs(dry));
        let gi = 0;
        if (Math.abs(dry) > 0.6 * Math.abs(dcx)) gi = (dry * dcx >= 0) ? 2 : 1;
        const kind = gi + 2;
        for (let k = 0; k <= steps; k++) {
          const t = steps ? k / steps : 0;
          const cc = Math.round(c0 + dcx * t);
          const rw = Math.round(row0 + dry * t);
          if (cc < 0 || cc >= cols || rw < 0 || rw >= rows) continue;
          const ci = rw * cols + cc;
          const z = z0 + (z1b - z0) * t;
          if (z > ovZ[ci] || ovK[ci] === 0) { ovZ[ci] = z; ovK[ci] = kind; }
        }
      }
    }
    if (nCarve) {
      for (let i = 0, i3 = 0; i < nCarve; i++, i3 += 3) {
        const x = carvePos[i3], y = carvePos[i3 + 1], z = carvePos[i3 + 2];
        const x1 = x * cy + z * sy;
        const z1 = -x * sy + z * cy;
        const col = Math.round(cc0 + x1 * kc);
        if (col < 0 || col >= cols) continue;
        const row = Math.round(cr0 - (y * cp - z1 * sp - cyP) * scale);
        if (row < 0 || row >= rows) continue;
        const ci = row * cols + col;
        const rz = y * sp + z1 * cp + CARVE_BIAS;
        if (rz > ovZ[ci]) { ovZ[ci] = rz; ovK[ci] = 1; }
      }
    }

    // --- character pass: overlay wins in front, then contour, dither, ramp ---
    const ramp = a.getRamp();
    const invSpan = 1 / (ramp.length - 1);
    const B = a.BAYER4;
    let anyMark = false;

    for (let r = 0; r < rows; r++) {
      const ro = r * cols;
      const bayerRow = B[r & 3];
      let line = "", html = "", openCls = -1;
      for (let c = 0; c < cols; c++) {
        const ci = ro + c;
        const ok = ovK[ci];
        if (ok === 1 && ovZ[ci] >= cZ[ci] - OV_EPS) {
          const ch = a.shadeChar(0.9);
          line += ch;
          if (openCls !== C_CARVE) {
            if (openCls > 0) html += "</span>";
            html += '<span class="carve">';
            openCls = C_CARVE;
            anyMark = true;
          }
          html += esc(ch);
          continue;
        }
        if (ok > 1 && ovZ[ci] >= cZ[ci] - OV_EPS) {
          const ch = WCH[ok - 2];
          line += ch;
          if (openCls > 0) { html += "</span>"; openCls = -1; }
          html += ch;
          continue;
        }
        if (!cFilled[ci]) {
          line += " ";
          if (openCls > 0) { html += "</span>"; openCls = -1; }
          html += " ";
          continue;
        }
        const cls = cF[ci];
        let s = cS[ci];
        if (opt.dith) s += (bayerRow[c & 3] * 0.0625 - 0.5) * invSpan * DITH_AMP[cls];
        if (opt.edge) {
          const rim = r === 0 || r === rows - 1 || c === 0 || c === cols - 1 ||
            !cFilled[ci - cols] || !cFilled[ci + cols] ||
            !cFilled[ci - 1] || !cFilled[ci + 1];
          // hat fur reads fluffier with a lighter rim, the body gains a crisp
          // drawn contour
          if (rim) s += (cls === C_FUR ? -0.8 : CONTOUR) * invSpan;
        }
        const ch = a.shadeChar(s);
        line += ch;
        // colour spans are per run, not per cell: one span per part run keeps
        // the innerHTML small enough for the DOM write to stay in the budget
        const spanCls = cls === C_CAP ? C_CAP : cls === C_FUR ? C_FUR : 0;
        if (spanCls !== openCls) {
          if (openCls > 0) html += "</span>";
          if (spanCls === C_CAP) html += '<span class="hatcap">';
          else if (spanCls === C_FUR) html += '<span class="hatfur">';
          openCls = spanCls;
          if (spanCls) anyMark = true;
        }
        html += esc(ch);
      }
      if (openCls > 0) html += "</span>";
      rowsPlain[r] = line;
      rowsHtml[r] = html;
    }

    if (anyMark) pre.innerHTML = rowsHtml.join("\n");
    else pre.textContent = rowsPlain.join("\n");
  }

  window.EnhancedDirs.push({
    id: "deepfield",
    title: "1 · DEEP FIELD",
    mount,
    frame,
  });
})();
