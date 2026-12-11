"use strict";
/*
 * 3 · BLUEPRINT — technical drawing of the rat, built on the shared surface.
 *
 * v5 — ONE SKIN, NOT A STACK OF SHELLS. Everything here is drawn from
 * api.surface("medium"|"coarse") (js/enhanced/surface.js): a single closed,
 * smooth-union skin of the rat with no interior geometry, normals that are
 * smooth across the part joins, and no ears at all under the santa hat. That
 * removes the reason the old version carried repair passes, so they are gone:
 * no normal blending, no ear masking, no burial/cover tests, no per-part
 * contour taming, no depth-hiding of interior shells.
 *
 * Layered into one z-buffered <pre class="chargrid">, ink hierarchy top-down:
 *
 *   1. construction sheet — corner ticks, a horizontal centreline, a ground
 *      line under the rat and the traveling sweep row, all far behind
 *   2. dim shaded solid — surface samples (vertices + quad centres) splatted
 *      with lambert shading, dimmed, with a sparse diagonal hatch that only
 *      appears on the shadow side so the form reads without noise
 *   3. section lines — a handful of x-station slices plus y-waterlines from
 *      surf.contours(): continuous rings of the one skin, drawn only where
 *      they are on the visible side
 *   4. silhouette — the outline of the projected coverage mask (row and
 *      column extremes), plus interior form lines where the surface normal
 *      turns edge-on or the depth steps, so overlaps read as one body
 *   5. annotations — a long dimension (L), a tall dimension (H), the A-A
 *      cutting plane, a framed SECTION A-A of the cut through the head, an
 *      ink/part key and a title block. Few and short: the glyph size is
 *      floored (LEVELS[].minFs) so text stays legible at the pane's size.
 *
 * GLYPH SIZE: the grid is a zoom/quality target, but the glyph size is
 * floored per quality level (LEVELS[].minFs, relaxed slightly when zoomed
 * in) so annotation text is readable at the pane's normal size, and the grid
 * is then expanded to the full stage at that size (capped at SHEET_MAX
 * cells). Zoom still adds cells on large panes and on the zoomed-in level.
 *
 * The surface build (and its denser sample set) is expensive — one-off per
 * rat parameter / level change — so it is prepared in mount() and on rebuild
 * detection (surface identity), never inside a measured frame.
 */
(function () {
  const CHAR_ASPECT = 1 / 0.6;   // char cell height / width, as in js/render.js
  // z sentinels: integers inside float32's exact range so === compares work
  const EMPTY = -16777216;       // cell never written this frame
  const BGZ = -8000000;          // construction sheet (centreline, ground)
  const SWEEPZ = -7999500;       // traveling sweep row (behind all annotation)
  const SECTZ = -7999000;        // A-A cutting plane
  const DIMZ = -7998000;         // dimension lines + labels
  const HUDZ = -7996000;         // key + title block
  // part classes -> coloured spans (see enhanced.css)
  const CLS_CARVE = 1, CLS_FUR = 2, CLS_CAP = 3;
  // adaptive quality: grid target, glyph floor, and the cap on the sheet
  const LEVELS = [
    { c: 126, r: 48, minFs: 8 },
    { c: 106, r: 40, minFs: 9 },
    { c: 88, r: 34, minFs: 10 },
    { c: 72, r: 28, minFs: 12 },
  ];
  const MAXCELLS = 22000;        // cap handed to api.zoomGrid
  const SHEET_MAX = 24000;       // hard cap on the grown sheet (perf)
  const DRIFT = 0.08;            // realloc when the target drifts > 8%
  const COL_MARGIN = 8;          // columns kept free left/right for dimensions
  const ROW_MARGIN = 5;          // rows kept free top/bottom for dimensions
  // shading / linework tuning
  const SOLID_LO = 0.30;         // solid tone band: dim, but a visible form
  const SOLID_HI = 0.36;         // (the ink glyphs sit above the top of the band)
  const HATCH_T = 0.74;          // hatch appears below this tone (shadow side)
  const HATCH_T2 = 0.56;         // ...and doubles in the deepest shadow
  const STEP_Z = 0.40;           // depth step between cells that reads as an edge
  const SECT_TOL = 0.14;         // how far a section point may sit behind the solid
  const X_STEP = 1.7;            // station spacing (x-slices), world units
  const Y_STEP = 2.0;            // waterline spacing (y-slices): one or two only
  const XR_X = 0.9, XR_Y = 0.8, XR_Z = 0.8;   // X-RAY: denser contour families

  // lookup table for pow(s, 0.85), the per-sample lambert curve
  const POW = new Float32Array(256);
  for (let i = 0; i < 256; i++) POW[i] = Math.pow(i / 255, 0.85);
  // flat Bayer 4x4, centred on 0, used to soften ramp banding
  const DITHER = new Float32Array(16);
  {
    const b = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
    for (let r = 0; r < 4; r++)
      for (let c = 0; c < 4; c++) DITHER[r * 4 + c] = (b[r][c] / 15 - 0.5) * 0.016;
  }

  let api = null, pre = null, xrayBtn = null;
  let xray = false, failed = false;
  let level = 0, cols = 0, rows = 0, fs = 8, scale = 1, cellTarget = 0;
  // drawing centre + zoom-fit cap, both rebuilt every frame by measure()
  let ox = 0, oy = 0, fitScale = 1;
  // per-cell frame buffers (reallocated only on a grid change)
  let zbuf = null, nzbuf = null, chars = null, cls = null, solid = null, lines = null;
  // the shared surface + its sample set; identity change == rebuild
  let surf = null, smpPos = null, smpNrm = null, smpPart = null, smpN = 0;
  let FORCE = null, P_CAP = -1, P_FUR = -1, P_HEAD = -1;
  // prepared contour families for the current mode
  let setX = null, setY = null, setZ = null;
  // A-A section view: one station ring through the head, rasterised once and
  // blitted as cells (it does not depend on the shared view at all)
  let headCx = 0, secKey = "";
  let secGlyph = null;
  // per-frame cached shared-view trig + rotated normal-z coefficients
  let cy = 1, sy = 0, cp = 1, sp = 0, nzA = 0, nzB = 0, nzC = 1;
  // shared projection registers (avoids allocating in the sparse passes)
  let pCol = 0, pRow = 0, pZ = 0;
  // per-frame ramp + ink glyphs
  let ramp = " .:-=+*#%@", rampLen = 10;
  let G_SIL = "@", G_FORM = "#", G_SECT = "*";
  let G_SOLID_HATCH = "/";
  // projected bbox of the solid this frame, for the dimension lines
  let bx0 = 0, bx1 = -1, by0 = 0, by1 = -1;
  let anySpan = false;
  let frames = 0, goodStreak = 0;

  function shade(s) {
    let i = (s * (rampLen - 1) + 0.5) | 0;
    if (i < 0) i = 0; else if (i >= rampLen) i = rampLen - 1;
    return ramp[i];
  }

  function updateBadge() {
    if (!api) return;
    api.badge("Q" + level + " " + cols + "x" + rows + " " + fs + "px" + (xray ? " XRY" : ""));
  }

  // ---- grid sizing: zoom/quality target, floored so labels stay readable ----
  function computeGrid() {
    const base = LEVELS[level];
    const t = api.zoomGrid(base.c, base.r, MAXCELLS);
    const zoom = api.view.zoom;
    // zooming in earns a little of the glyph size back (more cells), but never
    // below what keeps a label legible
    const zf = 1 - 0.14 * (Math.log(zoom) / Math.LN2);
    let f = api.fitFont(t.cols, t.rows);
    const floorFs = Math.max(2, Math.round(base.minFs * zf));
    if (f < floorFs) f = floorFs;
    for (let k = 0; k < 48; k++) {
      const g = api.gridFor(f);
      const c = Math.max(40, g.cols), r = Math.max(16, g.rows);
      if (c * r <= SHEET_MAX) return { fs: f, cols: c, rows: r, cells: c * r };
      f++;
    }
    const g = api.gridFor(f);
    const c = Math.max(40, g.cols), r = Math.max(16, g.rows);
    return { fs: f, cols: c, rows: r, cells: c * r };
  }

  function setupTarget(g) {
    fs = g.fs; cols = g.cols; rows = g.rows; cellTarget = g.cells;
    pre.style.fontSize = fs + "px";
    const n = cols * rows;
    zbuf = new Float32Array(n);
    nzbuf = new Float32Array(n);
    chars = new Array(n);
    cls = new Uint8Array(n);
    solid = new Uint8Array(n);
    lines = new Array(rows);
    updateBadge();
  }

  // grid + the surface that fits it: called from mount/resize/quality change so
  // the (expensive) surface build never lands inside a measured frame
  function setup() {
    setupTarget(computeGrid());
    prepareSurface();
  }

  // ---- surface preparation (one-off per rat parameters / level / mode) ------
  // The skin is the whole model now: no clouds are read, so nothing else has to
  // be prepared per frame. Keep the denser sample set and the contour families
  // alive between frames; both are cached on the surface itself.
  function prepareSurface() {
    // keep ~3 surface samples per cell: the denser sample set is what keeps the
    // solid free of pinholes, so the level follows the sheet's cell budget
    const budget = cellTarget || cols * rows;
    const lv = level >= 2 ? "coarse" : budget > 12000 ? "fine" : "medium";
    const s = api.surface(lv);
    if (s === surf && smpN) return;
    surf = s;
    const smp = s.samples(1);
    smpPos = smp.pos; smpNrm = smp.nrm; smpPart = smp.part; smpN = smp.n;
    FORCE = s.FORCE;
    P_CAP = s.P.CAP; P_FUR = s.P.FUR; P_HEAD = s.P.HEAD;
    // centre of the head vertices: the A-A cut runs just behind the skull, so
    // the section shows the head and the hat rather than the barrel
    let cx = 0, cnt = 0;
    for (let i = 0; i < smpN; i++) if (smpPart[i] === P_HEAD) { cx += smpPos[i * 3]; cnt++; }
    headCx = cnt ? cx / cnt : 0;
    setX = setY = setZ = null;
    secKey = "";
    prepareContours();
  }

  // station slices in plain view, a full three-axis cage in X-RAY. surf caches
  // each (axis, step) so toggling is free after the first build.
  function prepareContours() {
    if (!surf) return;
    secKey = "";
    if (xray) {
      setX = surf.contours("x", XR_X);
      setY = surf.contours("y", XR_Y);
      setZ = surf.contours("z", XR_Z);
    } else {
      setX = surf.contours("x", X_STEP);
      setY = surf.contours("y", Y_STEP);
      setZ = null;
    }
  }

  // ---- sheet fit: measure the projected extent ---------------------------------
  // fitScale is the scale at which the rat plus its dimension lines fill the
  // sheet; frame() multiplies it by the shared zoom (zoom also buys density in
  // computeGrid).
  function measure() {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const pos = smpPos, n = smpN;
    for (let i = 0; i < n; i += 3) {
      const o = i * 3;
      const wx = pos[o], wy = pos[o + 1], wz = pos[o + 2];
      const x1 = wx * cy + wz * sy;
      const z1 = -wx * sy + wz * cy;
      const y2 = wy * cp - z1 * sp;
      if (x1 < minX) minX = x1; if (x1 > maxX) maxX = x1;
      if (y2 < minY) minY = y2; if (y2 > maxY) maxY = y2;
    }
    const wl = surf.whiskers;
    for (let l = 0; l < wl.length; l++) {
      const line = wl[l];
      for (let k = 0; k < line.length; k++) {
        const q = line[k];
        const x1 = q[0] * cy + q[2] * sy;
        const z1 = -q[0] * sy + q[2] * cy;
        const y2 = q[1] * cp - z1 * sp;
        if (x1 < minX) minX = x1; if (x1 > maxX) maxX = x1;
        if (y2 < minY) minY = y2; if (y2 > maxY) maxY = y2;
      }
    }
    if (!(maxX > minX) || !(maxY > minY)) return;
    ox = (minX + maxX) * 0.5;
    oy = (minY + maxY) * 0.5;
    const halfX = (maxX - minX) * 0.5 + 0.05;
    const halfY = (maxY - minY) * 0.5 + 0.05;
    const availC = Math.max(10, cols * 0.5 - COL_MARGIN);
    const availR = Math.max(8, rows * 0.5 - ROW_MARGIN);
    const fit = Math.min(availC / (halfX * CHAR_ASPECT), availR / halfY);
    fitScale = fit > 0.01 ? fit : 1;
  }

  // ---- low-level cell writers -------------------------------------------------
  // project a world point into the shared registers pCol/pRow/pZ
  function proj(x, y, z) {
    const x1 = x * cy + z * sy;
    const z1 = -x * sy + z * cy;
    const y2 = y * cp - z1 * sp;
    pZ = y * sp + z1 * cp;
    pCol = Math.round(cols * 0.5 + (x1 - ox) * scale * CHAR_ASPECT);
    pRow = Math.round(rows * 0.5 - (y2 - oy) * scale);
  }

  // write only if the cell is not occupied by the rat (z <= zv)
  function overlayPut(r, c, ch, zv) {
    if (r < 0 || r >= rows || c < 0 || c >= cols) return;
    const idx = r * cols + c;
    if (zbuf[idx] <= zv) { zbuf[idx] = zv; chars[idx] = ch; }
  }

  function overlayText(r, c, s, zv) {
    if (r < 0 || r >= rows) return;
    for (let k = 0; k < s.length; k++) overlayPut(r, c + k, s[k], zv);
  }

  // pass 1: construction sheet — corner ticks, centreline, ground, sweep row
  function backdrop(now) {
    overlayPut(1, 1, "+", BGZ);
    overlayPut(1, cols - 2, "+", BGZ);
    overlayPut(rows - 2, 1, "+", BGZ);
    overlayPut(rows - 2, cols - 2, "+", BGZ);
    // horizontal centreline through the drawing (world y = 0 plane, centre)
    const cr = Math.round(rows * 0.5 + oy * scale);
    if (cr > 1 && cr < rows - 2) {
      for (let c = 3; c < cols - 3; c++) {
        if (c % 10 === 0) overlayPut(cr, c, "+", BGZ);
        else if ((c & 1) === 0) overlayPut(cr, c, ".", BGZ);
      }
    }
    // ground line just under the rat, ticked every 10 columns
    const gr = Math.round(rows * 0.5 + (oy - (surf.yMin - 0.10)) * scale);
    if (gr > cr + 1 && gr < rows - 2) {
      for (let c = 3; c < cols - 3; c++) {
        if (c % 10 === 0) overlayPut(gr, c, "+", BGZ);
        else overlayPut(gr, c, ".", BGZ);
      }
    }
    // one faint dotted sweep row traveling top -> bottom over ~5 s: slow motion
    // on an otherwise static sheet, dim enough not to compete with the drawing
    const sr = Math.floor(((now % 5000) / 5000) * rows);
    if (sr >= 0 && sr < rows) {
      const base = sr * cols;
      for (let c = 0; c < cols; c++) {
        if (c % 3) continue;
        const idx = base + c;
        if (SWEEPZ > zbuf[idx]) {
          zbuf[idx] = SWEEPZ;
          chars[idx] = ".";
        }
      }
    }
  }

  // pass 2: dim shaded solid from the surface samples, with sparse shadow hatch
  function solidPass() {
    const px = smpPos, pn = smpNrm, pp = smpPart, n = smpN;
    const Lx = api.LIGHT[0], Ly = api.LIGHT[1], Lz = api.LIGHT[2];
    const halfC = cols * 0.5, halfR = rows * 0.5;
    const aS = scale * CHAR_ASPECT;
    const cA = cols - 1, rA = rows - 1;
    const lo = xray ? SOLID_LO * 0.6 : SOLID_LO;
    const hi = xray ? SOLID_HI * 0.6 : SOLID_HI;
    let l0 = cols, r0 = -1, t0 = rows, b0 = -1;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const wx = px[o], wy = px[o + 1], wz = px[o + 2];
      const x1 = wx * cy + wz * sy;
      const z1 = -wx * sy + wz * cy;
      const y2 = wy * cp - z1 * sp;
      const z2 = wy * sp + z1 * cp;
      const col = Math.round(halfC + (x1 - ox) * aS);
      if (col < 0 || col > cA) continue;
      const row = Math.round(halfR - (y2 - oy) * scale);
      if (row < 0 || row > rA) continue;
      const idx = row * cols + col;
      if (z2 <= zbuf[idx]) continue;                 // z-test: nearest surface wins
      zbuf[idx] = z2;
      solid[idx] = 1;
      if (col < l0) l0 = col; if (col > r0) r0 = col;
      if (row < t0) t0 = row; if (row > b0) b0 = row;
      const part = pp[i];
      const nx = pn[o], ny = pn[o + 1], nz = pn[o + 2];
      // view-space normal z (horizon/form lines); shading needs only the world dot
      nzbuf[idx] = nx * nzA + ny * nzB + nz * nzC;
      let cc = 0;
      if (part === P_CAP) cc = CLS_CAP;
      else if (part === P_FUR) cc = CLS_FUR;
      if (cc) { cls[idx] = cc; anySpan = true; } else cls[idx] = 0;
      let ch;
      const f = FORCE[part];
      if (f >= 0) {
        ch = shade(f);                               // nose / eyes / hat fur: bright
      } else {
        const d = nx * Lx + ny * Ly + nz * Lz;
        let tt = (0.5 + 0.5 * d) * 255;
        if (tt < 0) tt = 0; else if (tt > 255) tt = 255;
        const s0 = POW[tt | 0];
        // sparse technical hatch, shadow side only, keyed on the cell so it
        // draws as clean diagonal lines instead of speckle
        if (cc === 0 && s0 < HATCH_T && ((col + row * 2) % (s0 < HATCH_T2 ? 3 : 5)) === 0) {
          ch = G_SOLID_HATCH;
        } else {
          const s = part === P_CAP ? 0.72 + 0.28 * s0 : s0;
          ch = shade(lo + s * hi + DITHER[((row & 3) << 2) | (col & 3)]);
        }
      }
      chars[idx] = ch;
    }
    bx0 = l0; bx1 = r0; by0 = t0; by1 = b0;
  }

  // close single-cell pinholes so the solid reads as a filled body
  function closePinholes() {
    for (let r = 1; r < rows - 1; r++) {
      const base = r * cols;
      for (let c = 1; c < cols - 1; c++) {
        const idx = base + c;
        if (solid[idx]) continue;
        const a = idx - 1, b = idx + 1, u = idx - cols, d = idx + cols;
        if (!solid[a] || !solid[b] || !solid[u] || !solid[d]) continue;
        solid[idx] = 1;
        zbuf[idx] = (zbuf[a] + zbuf[b] + zbuf[u] + zbuf[d]) * 0.25;
        nzbuf[idx] = nzbuf[a];
        chars[idx] = chars[a];
        cls[idx] = cls[a];
      }
    }
  }

  // pass 3: section lines from surf.contours — continuous rings of the one skin,
  // kept only where they are on the visible side of the solid
  function drawSet(set, ch, tol) {
    if (!set || !set.n) return;
    const seg = set.seg, n = set.n;
    const cA = cols - 1, rA = rows - 1;
    for (let s = 0; s < n; s++) {
      const o = s * 6;
      proj(seg[o], seg[o + 1], seg[o + 2]);
      const c0 = pCol, r0 = pRow, z0 = pZ;
      proj(seg[o + 3], seg[o + 4], seg[o + 5]);
      const c1 = pCol, r1 = pRow, z1 = pZ;
      if (c0 < 1 && c1 < 1) continue;
      if (c0 > cA - 1 && c1 > cA - 1) continue;
      if (r0 < 1 && r1 < 1) continue;
      if (r0 > rA - 1 && r1 > rA - 1) continue;
      let steps = Math.abs(c1 - c0);
      const dr = Math.abs(r1 - r0);
      if (dr > steps) steps = dr;
      if (steps > 6) steps = 6;
      const inv = steps ? 1 / steps : 1;
      for (let k = 0; k <= steps; k++) {
        const t = k * inv;
        const c = Math.round(c0 + (c1 - c0) * t);
        if (c < 1 || c > cA - 1) continue;
        const r = Math.round(r0 + (r1 - r0) * t);
        if (r < 1 || r > rA - 1) continue;
        const idx = r * cols + c;
        const z = z0 + (z1 - z0) * t;
        if (z >= zbuf[idx] - tol) chars[idx] = ch;
      }
    }
  }

  function drawSections() {
    if (xray) {
      drawSet(setX, G_SECT, 1e9);
      drawSet(setY, G_SECT, 1e9);
      drawSet(setZ, G_SECT, 1e9);
      return;
    }
    // x-stations always: they are the verticals of a profile and the closed
    // cross-section outlines of a front view. Waterlines only when the view
    // looks down on the rat, because a y-slice seen from the side projects to a
    // straight rule across the body and reads as a cut, not as form.
    drawSet(setX, G_SECT, SECT_TOL);
    if (sp > 0.45 || sp < -0.45) drawSet(setY, G_SECT, SECT_TOL);
  }

  // whiskers: polylines of the surface, dotted so they read as thin lines
  function drawWhiskers() {
    const wl = surf.whiskers;
    if (!wl) return;
    for (let l = 0; l < wl.length; l++) {
      const line = wl[l];
      for (let k = 0; k < line.length; k++) {
        const q = line[k];
        proj(q[0], q[1], q[2]);
        if (pCol < 1 || pCol > cols - 2 || pRow < 1 || pRow > rows - 2) continue;
        const idx = pRow * cols + pCol;
        if (pZ >= zbuf[idx] - 0.20) chars[idx] = ".";
      }
    }
  }

  // pass 4: silhouette from the coverage mask + interior form lines, so the
  // single skin reads as one continuous outline with no part seams
  function inkPass() {
    // row extremes: the outer outline, one continuous line per row
    for (let r = 1; r < rows - 1; r++) {
      const base = r * cols;
      let l = -1, rr = -1;
      for (let c = 1; c < cols - 1; c++) {
        if (solid[base + c]) { if (l < 0) l = c; rr = c; }
      }
      if (l < 0) continue;
      chars[base + l] = G_SIL;
      chars[base + rr] = G_SIL;
    }
    // column extremes: closes the flat top / bottom the row scan cannot ink
    for (let c = 1; c < cols - 1; c++) {
      let t = -1, b = -1;
      for (let r = 1; r < rows - 1; r++) {
        if (solid[r * cols + c]) { if (t < 0) t = r; b = r; }
      }
      if (t < 0) continue;
      chars[t * cols + c] = G_SIL;
      chars[b * cols + c] = G_SIL;
    }
    // interior form lines: the normal turning edge-on (a fold) or a depth step
    // (one part of the body in front of another). Both are single lines, and
    // neither can double up, because there is only one surface to cross.
    for (let r = 1; r < rows - 1; r++) {
      const base = r * cols;
      for (let c = 1; c < cols - 1; c++) {
        const idx = base + c;
        if (!solid[idx]) continue;
        if (!solid[idx - 1] || !solid[idx + 1] || !solid[idx - cols] || !solid[idx + cols]) continue;
        const z0 = zbuf[idx], n0 = nzbuf[idx];
        let j = idx + 1;
        let dz = zbuf[j] - z0;
        if (dz > STEP_Z) chars[j] = G_FORM;
        else if (dz < -STEP_Z) chars[idx] = G_FORM;
        else {
          const n1 = nzbuf[j];
          if (n0 * n1 < 0 && n0 - n1 < 0.7 && n1 - n0 < 0.7) chars[idx] = G_FORM;
        }
        j = idx + cols;
        dz = zbuf[j] - z0;
        if (dz > STEP_Z) chars[j] = G_FORM;
        else if (dz < -STEP_Z) chars[idx] = G_FORM;
        else {
          const n1 = nzbuf[j];
          if (n0 * n1 < 0 && n0 - n1 < 0.7 && n1 - n0 < 0.7) chars[idx] = G_FORM;
        }
      }
    }
  }

  // pumpkin season: the carved face is not part of the field, so stamp the
  // carved cloud points back on as marked cells
  function carveOverlay() {
    if (!surf.pumpkin) return;
    const pts = api.model.pts;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.carve !== true) continue;
      proj(p.x, p.y, p.z);
      if (pCol < 1 || pCol > cols - 2 || pRow < 1 || pRow > rows - 2) continue;
      const idx = pRow * cols + pCol;
      if (pZ < zbuf[idx] - 0.15) continue;
      chars[idx] = G_SIL;
      cls[idx] = CLS_CARVE;
      anySpan = true;
    }
  }

  // ---- A-A section view ------------------------------------------------------
  // The station through the head, drawn beside the elevation the way a real
  // sheet does: a hatched cross-section of the ONE skin, so the cut is a set of
  // continuous rings instead of a pile of intersecting ellipses. The cut does
  // not depend on the shared view, so it is rasterised once per surface/plane/
  // size and blitted as cells.
  function sectionPlane() {
    const step = xray ? XR_X : X_STEP;
    return Math.round(headCx / step) * step;
  }

  function buildSection(W, H, plane) {
    const n = W * H;
    if (!secGlyph || secGlyph.length < n) secGlyph = new Array(n);
    for (let i = 0; i < n; i++) secGlyph[i] = "";
    if (!setX || !setX.n) return;
    // the ring: segments of this one station plane, kept as (y, z) pairs
    const seg = setX.seg, ring = [];
    for (let si = 0; si < setX.n; si++) {
      const o = si * 6;
      if (Math.abs(seg[o] - plane) > 0.02) continue;
      ring.push(seg[o + 1], seg[o + 2], seg[o + 4], seg[o + 5]);
    }
    if (ring.length < 4) return;
    let yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
    for (let i = 0; i < ring.length; i += 4) {
      const y0 = ring[i], z0 = ring[i + 1], y1 = ring[i + 2], z1 = ring[i + 3];
      if (y0 < yMin) yMin = y0; if (y0 > yMax) yMax = y0;
      if (y1 < yMin) yMin = y1; if (y1 > yMax) yMax = y1;
      if (z0 < zMin) zMin = z0; if (z0 > zMax) zMax = z0;
      if (z1 < zMin) zMin = z1; if (z1 > zMax) zMax = z1;
    }
    const dz = Math.max(0.2, zMax - zMin), dy = Math.max(0.2, yMax - yMin);
    const pad = 1;
    const sc = Math.min((W - 2 * pad) / (dz * CHAR_ASPECT), (H - 2 * pad) / dy);
    const offC = pad + Math.round((W - 2 * pad - dz * sc * CHAR_ASPECT) * 0.5);
    const offR = pad + Math.round((H - 2 * pad - dy * sc) * 0.5);
    const toC = (z) => offC + Math.round((z - zMin) * sc * CHAR_ASPECT);
    const toR = (y) => offR + Math.round((yMax - y) * sc);
    // outline of the cut, one cell wide
    for (let i = 0; i < ring.length; i += 4) {
      let c0 = toC(ring[i + 1]), r0 = toR(ring[i]);
      const c1 = toC(ring[i + 3]), r1 = toR(ring[i + 2]);
      const dc = c1 - c0, dr = r1 - r0;
      const sx2 = dc < 0 ? -1 : 1, sy2 = dr < 0 ? -1 : 1;
      const ax = Math.abs(dc), ay = Math.abs(dr);
      const steps = (ax > ay ? ax : ay) + 1;
      let err = ax - ay;
      for (let k = 0; k < steps; k++) {
        if (r0 >= 0 && r0 < H && c0 >= 0 && c0 < W) secGlyph[r0 * W + c0] = G_SIL;
        if (!ax && !ay) break;
        const e2 = 2 * err;
        if (e2 > -ay) { err -= ay; c0 += sx2; }
        if (e2 < ax) { err += ax; r0 += sy2; }
        if (c0 < 0 && c1 < 0) break;
        if (c0 >= W && c1 >= W) break;
      }
    }
    // hatch the cut: even-odd spans per row -> 45 degree hatching
    const xs = [];
    for (let r = 1; r < H - 1; r++) {
      const yw = yMax - (r - offR) / sc;
      xs.length = 0;
      for (let i = 0; i < ring.length; i += 4) {
        const y0 = ring[i], y1 = ring[i + 2];
        if ((y0 < yw) === (y1 < yw)) continue;
        const dyv = y1 - y0;
        const t = dyv === 0 ? 0 : (yw - y0) / dyv;
        // insertion sort keeps this allocation-free; a ring has few crossings
        const z = ring[i + 1] + (ring[i + 3] - ring[i + 1]) * t;
        let q = xs.length;
        while (q > 0 && xs[q - 1] > z) { xs[q] = xs[q - 1]; q--; }
        xs[q] = z;
      }
      for (let k = 0; k + 1 < xs.length; k += 2) {
        let c0 = toC(xs[k]) + 1, c1 = toC(xs[k + 1]) - 1;
        if (c0 < 1) c0 = 1;
        if (c1 > W - 2) c1 = W - 2;
        for (let c = c0; c <= c1; c++) {
          const idx = r * W + c;
          if (secGlyph[idx]) continue;
          if ((c + r) % 3 === 0) secGlyph[idx] = G_SOLID_HATCH;
        }
      }
    }
  }

  // place the section in the band above the elevation, framed and labelled
  function drawSection() {
    if (cols < 30) return;
    const bandTop = 4;
    const bandBot = by0 - 4;
    let H = bandBot - bandTop;
    if (H < 9) return;
    if (H > 22) H = 22;
    H = Math.floor(H / 2) * 2;
    const W = Math.min(38, cols - 4);
    const plane = sectionPlane();
    const key = (surf.sig || "s") + "|" + (xray ? 1 : 0) + "|" + W + "|" + H + "|" + plane;
    if (key !== secKey) { secKey = key; buildSection(W, H, plane); }
    const left = Math.round((cols - W) * 0.5);
    const top = bandTop + 1;
    const bot = top + H - 1;
    // light frame with the caption written into the border
    for (let c = 1; c < W - 1; c++) {
      overlayPut(top - 1, left + c, "-", HUDZ);
      overlayPut(bot + 1, left + c, "-", HUDZ);
    }
    for (let r = top; r <= bot; r++) {
      overlayPut(r, left, ".", HUDZ);
      overlayPut(r, left + W - 1, ".", HUDZ);
    }
    overlayPut(top - 1, left, "+", HUDZ);
    overlayPut(top - 1, left + W - 1, "+", HUDZ);
    overlayPut(bot + 1, left, "+", HUDZ);
    overlayPut(bot + 1, left + W - 1, "+", HUDZ);
    const capA = " SECTION A-A ";
    overlayText(top - 1, left + 2, capA, HUDZ);
    const capB = " X " + plane.toFixed(2) + " ";
    overlayText(bot + 1, left + 2, capB, HUDZ);
    // the cut itself
    for (let r = 0; r < H; r++) {
      const rr = top + r;
      if (rr < 0 || rr >= rows) continue;
      for (let c = 0; c < W; c++) {
        // write the blank cells too: the box owns its area, so the sweep row
        // and the backdrop cannot speckle through the section
        overlayPut(rr, left + c, secGlyph[r * W + c] || " ", SECTZ);
      }
    }
  }

  // the A-A cutting plane, aligned with the station the section is cut on
  function sectionMarker() {
    proj(sectionPlane(), 0, 0);
    const c = pCol;
    if (c < 3 || c > cols - 4) return;
    // keep the cutting plane local to the drawing band, not the whole sheet
    const top = Math.max(3, by0 - 3), bot = Math.min(rows - 4, by1 + 3);
    if (bot <= top) return;
    for (let r = top; r <= bot; r++) {
      if (r === top || r === bot) continue;
      overlayPut(r, c, (r & 3) === 0 ? "." : "|", SECTZ);
    }
    overlayPut(top, c, "A", SECTZ);
    overlayPut(top, c - 1, "-", SECTZ);
    overlayPut(top, c + 1, "-", SECTZ);
    overlayPut(bot, c, "A", SECTZ);
    overlayPut(bot, c - 1, "-", SECTZ);
    overlayPut(bot, c + 1, "-", SECTZ);
  }

  // one length dimension and one height dimension, labelled with the true
  // world extents of the surface
  function dimensions() {
    if (bx1 < bx0 || by1 < by0) return;
    const l = Math.max(1, bx0 - 1), rr = Math.min(cols - 2, bx1 + 1);
    const t = Math.max(1, by0 - 1), b = Math.min(rows - 2, by1 + 1);
    const wS = "L " + (surf.xMax - surf.xMin).toFixed(2);
    const hS = "H " + (surf.yMax - surf.yMin).toFixed(2);
    if (rr - l > wS.length + 2) {
      let dr = by1 + 2;
      if (dr > rows - 3) dr = by0 - 2;
      if (dr > 1 && dr < rows - 2) {
        for (let c = l; c <= rr; c++) overlayPut(dr, c, "-", DIMZ);
        overlayPut(dr, l, "+", DIMZ);
        overlayPut(dr, rr, "+", DIMZ);
        const tc = dr < by0 ? dr + 1 : dr - 1;
        overlayPut(tc, l, "'", DIMZ);
        overlayPut(tc, rr, "'", DIMZ);
        let c0 = Math.round((l + rr - wS.length) * 0.5);
        if (c0 < l + 1) c0 = l + 1;
        if (c0 + wS.length > rr) c0 = rr - wS.length;
        overlayText(dr, c0, wS, DIMZ);
      }
    }
    let dc = bx1 + 3;
    if (dc > cols - 4) dc = bx0 - 3;
    if (dc >= 2 && dc < cols - 2 && b - t > 2) {
      for (let r = t; r <= b; r++) overlayPut(r, dc, "|", DIMZ);
      overlayPut(t, dc, "+", DIMZ);
      overlayPut(b, dc, "+", DIMZ);
      const mid = Math.round((t + b) * 0.5);
      let c0 = dc + 2;
      if (c0 + hS.length > cols - 1) c0 = dc - 1 - hS.length;
      if (c0 >= 1) overlayText(mid, c0, hS, DIMZ);
    }
  }

  function padRight(s, w) {
    if (s.length >= w) return s.slice(0, w);
    return s + " ".repeat(w - s.length);
  }

  // ink key + part key bottom-left, title block bottom-right. Nothing else: the
  // sheet identifier, the angles and the zoom all live in the title block.
  function hud() {
    const th = api.view.theta, ph = api.view.pitch, zoom = api.view.zoom;
    const az = ((th * 180 / Math.PI) % 360 + 360) % 360;
    const vdeg = ph * 180 / Math.PI;
    const azS = Math.round(az).toString().padStart(3, "0");
    const elS = (vdeg < 0 ? "-" : "+") + Math.round(Math.abs(vdeg)).toString().padStart(2, "0");
    const zS = zoom.toFixed(2);
    // title block (bottom-right), only where it clears the drawing
    const inner = 24, bw = inner + 2;
    const keyRoom = cols >= bw + 3 && rows >= 16 ? cols - bw - 2 : cols - 2;
    // key (bottom-left), kept clear of the title block's left edge
    if (rows > 8 && keyRoom > 12) {
      const k1 = "INK " + G_SIL + " OUTLINE " + G_SECT + " SECTION " + G_SOLID_HATCH + " HATCH";
      if (k1.length < keyRoom) overlayText(rows - 3, 1, k1, HUDZ);
      const k2 = surf.pumpkin ? "PARTS CARVE AMBER"
        : surf.hasHat ? "PARTS CAP RED FUR WHITE"
          : "PARTS BODY HEAD LIMBS";
      if (k2.length < keyRoom) overlayText(rows - 2, 1, k2, HUDZ);
    }
    if (cols >= bw + 3 && rows >= 16) {
      const left = cols - bw - 1, top = rows - 7;
      if (left >= 1 && top > by1 + 1) {
        const border = "+" + "-".repeat(inner) + "+";
        overlayText(top, left, border, HUDZ);
        overlayText(top + 1, left, "|" + padRight(" BLUEPRINT      SHEET 03", inner) + "|", HUDZ);
        overlayText(top + 2, left, "|" + padRight(" ORTHO AZ " + azS + "  EL " + elS, inner) + "|", HUDZ);
        overlayText(top + 3, left, "|" + padRight(" SCALE 1:1  ZOOM " + zS, inner) + "|", HUDZ);
        overlayText(top + 4, left, "|" + padRight(" QUALITY Q" + level + (xray ? "  X-RAY" : "  SOLID"), inner) + "|", HUDZ);
        overlayText(top + 5, left, border, HUDZ);
      }
    }
  }

  function esc(ch) {
    return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
  }

  function output() {
    if (!anySpan) {
      for (let r = 0; r < rows; r++) {
        let line = "";
        const base = r * cols;
        for (let c = 0; c < cols; c++) {
          const idx = base + c;
          line += zbuf[idx] === EMPTY ? " " : chars[idx];
        }
        lines[r] = line;
      }
      pre.textContent = lines.join("\n");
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
        lines[r] = line;
      }
      pre.innerHTML = lines.join("\n");
    }
  }

  function frame(now, dt) {
    try {
      if (!pre || !zbuf) return;
      // zoom/quality-adaptive grid: realloc when the target drifts > 8%
      const g = computeGrid();
      if (g.fs !== fs || Math.abs(g.cells - cellTarget) > DRIFT * cellTarget) setupTarget(g);
      const th = api.view.theta, ph = api.view.pitch;
      cy = Math.cos(th); sy = Math.sin(th);
      cp = Math.cos(ph); sp = Math.sin(ph);
      // view-space normal z = nzA*nx + nzB*ny + nzC*nz (see solidPass)
      nzA = -sy * cp; nzB = sp; nzC = cy * cp;
      // cache the ramp + the ink glyphs for this frame
      ramp = api.getRamp() || " .:-=+*#%@";
      rampLen = ramp.length;
      if (rampLen < 2) { ramp = " ."; rampLen = 2; }
      G_SIL = ramp[rampLen - 1];
      G_FORM = ramp[rampLen - 2 > 1 ? rampLen - 2 : 1];
      G_SECT = ramp[Math.max(2, Math.round((xray ? 0.60 : 0.80) * (rampLen - 1)))];
      prepareSurface();
      if (!smpN) return;
      // fit the drawing to the sheet for THIS view, then apply the shared zoom
      // exactly like the wireframe pane: zoom 1 = whole rat on the sheet,
      // zoom > 1 = bigger drawing that crops at the sheet edge, < 1 = smaller
      measure();
      scale = fitScale * api.view.zoom;
      zbuf.fill(EMPTY);
      cls.fill(0);
      solid.fill(0);
      anySpan = false;
      bx0 = cols; bx1 = -1; by0 = rows; by1 = -1;
      backdrop(now);
      solidPass();
      closePinholes();
      drawSections();
      drawWhiskers();
      inkPass();
      carveOverlay();
      drawSection();
      sectionMarker();
      dimensions();
      hud();
      output();
      // adaptive quality: drop a level when slow, recover when fast a while
      frames++;
      if (frames % 30 === 0) {
        const ms = api.fpsInfo.ms;
        if (ms > 8.5 && level < LEVELS.length - 1) { level++; setup(); }
        else if (ms < 4.0 && level > 0) {
          if (++goodStreak >= 6) { level--; goodStreak = 0; setup(); }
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
    xrayBtn.title = "X-RAY: contour cage on all three axes, solid dimmed";
    xrayBtn.addEventListener("click", function () {
      xray = !xray;
      xrayBtn.classList.toggle("on", xray);
      prepareContours();      // build the extra families here, not in a frame
      updateBadge();
    });
    api.controls.appendChild(xrayBtn);
    // setup() also builds the surface + its samples + default contours, so that
    // one-off cost lands on page load rather than inside a measured frame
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
