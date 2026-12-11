"use strict";
/*
 * 3 · BLUEPRINT — technical drawing of the rat, built on the shared surface.
 *
 * v6 — TWO REGISTERED LAYERS, ENGRAVING TONE, SLOPE-AWARE LINEWORK.
 * Everything is drawn from api.surface("fine"|"medium"|"coarse")
 * (js/enhanced/surface.js): ONE closed smooth-union skin of the rat, no
 * interior geometry, normals smooth across the part joins, no ears under the
 * santa hat.
 *
 * Why two layers: one <pre> forced a single glyph size, so the size had to be
 * floored at what a label needs (8px) and zooming in could only magnify a
 * blocky grid. Now:
 *
 *   drawing layer  <pre class="chargrid bpdraw">  the geometry, on a fine grid
 *                  whose glyph size falls as the zoom rises (about 8px at zoom
 *                  0.5, 6px at 1, 4px at 2.5), so zooming in buys real detail
 *   label layer    <pre class="chargrid bplabel"> the annotations, at a fixed
 *                  legible size (9px), absolutely positioned on the same stage
 *                  origin. label cell = LR drawing cells, LR = labelFs/drawFs,
 *                  so every annotation snaps onto the drawing's own lattice.
 *
 * The drawing layer, bottom to top:
 *   1. construction sheet — corner ticks, a dotted centreline (named WL 0.00
 *      once the sheet is cropped), the ground line, and the sweep row
 *   2. tone, rasterised QUAD BY QUAD from the mesh with back faces culled, as
 *      an engraving hatch rather than a glyph salad: one direction, four
 *      densities, spacing held constant on screen so a zoomed crop keeps its
 *      rhythm instead of turning into moire.
 *          s >= .85  clean (square to the viewer and lit)
 *          s >= .52  one stroke every 4th diagonal
 *          s >= .34  one stroke every other diagonal
 *          else      every cell
 *      s = pow(facing, 1.6) * (0.72 + 0.28 * lambert), i.e. mostly how far the
 *      surface has turned away from the viewer with the light tilting it, so a
 *      backlit view is still a readable drawing. Eye and nose are punched in as
 *      solid ink; the hat uses the same bands in its own colours and never goes
 *      fully clean, because a blank cell carries no colour.
 *   3. section lines — the station family whose axis lies ACROSS the view (x
 *      from the side and from above, z head-on; the other one projects to rings
 *      that only double the outline), dashed with slope-aware glyphs. Station
 *      spacing shrinks with the zoom.
 *   4. whiskers — dashed slope glyphs.
 *   5. outline — every coverage-mask cell with an open side is a boundary cell,
 *      and which of its four sides are open picks the glyph: a flat edge is
 *      ruled, a corner turns into the right diagonal. Concavities (the belly,
 *      between the legs, the tail root) are traced too. Interior form lines
 *      (normal turning edge-on, or a depth step) are dotted, so the legs and
 *      feet read as separate volumes.
 *   6. annotations — SECTION A-A inset, A-A cutting plane, the L and H
 *      dimension lines and their extension ticks; the eye and nose callouts are
 *      leaders here with their text in the label layer.
 *   label layer: dimension values, the section caption, the callout text, the
 *      waterline datum, the ink key and the title block, all at a fixed 9px.
 *
 * Zoom keeps the shared behaviour: scale = fitScale * zoom, so zoom 1 fits the
 * rat on the sheet and zoom > 1 crops at the sheet edge.
 *
 * Cells are Uint16 char codes in reusable buffers — no per-cell strings, no
 * allocation in the per-frame passes. The surface build, its contour families
 * and the A-A cut are one-off per rat parameter / quality level and happen in
 * mount() or on rebuild detection, never inside a measured frame.
 *
 * Both layers are written only when their text changes, so a static view does
 * no DOM work at all and consecutive frames are byte-identical.
 */
(function () {
  const CHAR_ASPECT = 1 / 0.6;   // char cell height / width, as in js/render.js

  // ---- z sentinels: integers inside float32's exact range ------------------
  const EMPTY = -16777216;       // cell never written this frame
  const BGZ = -8000000;          // construction sheet (centreline, ground)
  const SWEEPZ = -7999500;       // traveling sweep row
  const SECTZ = -7999000;        // A-A cutting plane + inset box
  const DIMZ = -7998000;         // dimension lines

  // ---- character codes (cells hold codes, never strings) -------------------
  const SP = 32, DOT = 46, COLON = 58, DASH = 45, BAR = 124, PLUS = 43;
  const SLASH = 47, BSLASH = 92;

  // part classes -> coloured spans in enhanced.css
  const CLS_CARVE = 1, CLS_FUR = 2, CLS_CAP = 3;

  // ---- adaptive quality: a cell budget, not a glyph floor ------------------
  // The glyph size follows from the budget and the pane: fs = sqrt(wh/0.6N).
  // Zoom multiplies the budget (more cells = finer glyphs = more detail), and
  // the budget is capped so a frame stays cheap.
  // density is a COLUMN target (horizontal drawing resolution), not an area
  // budget: in a tall narrow pane an area budget spent most of its cells on
  // the empty sheet above/below the rat and left the drawing at 5-7px glyphs
  const LEVELS = [
    { cols: 170 },
    { cols: 145 },
    { cols: 120 },
    { cols: 100 },
  ];
  const CELL_MAX = 45000;        // hard cap on the drawing grid (binds only in tall panes)
  const FS_MIN = 3, FS_MAX = 9;
  const ZOOM_DENS = 0.85;        // cols ~ zoom^ZOOM_DENS
  const DRIFT = 0.06;            // rebuild the grid when the size drifts > 6%

  // shading / linework tuning
  // tone = mostly facing, a little light: the facing term says how far the
  // surface has turned away from the viewer (that is what engraves a rounded
  // volume), the light only tilts the gradient, so a backlit view is still a
  // readable drawing instead of a black silhouette.
  const TONE_LIGHT = 0.72, TONE_FACE = 0.28;
  // four hatch densities, all the same direction, so the tone reads as an
  // engraving rather than as mixed glyphs: one stroke every 4th diagonal, every
  // other diagonal, every cell, then a cross-hatch for the deepest shadow
  const HATCH_LIT = 0.85;        // above this the body is clean
  const HATCH_SPARSE = 0.52;     // one stroke per 4 diagonals
  const HATCH_HALF = 0.34;       // one stroke per 2 diagonals
  const HATCH_FULL = 0.16;       // every cell (the deepest band)
  const STEP_Z = 0.34;           // depth step between cells that reads as an edge
  const SECT_TOL = 0.16;         // how far a section point may sit behind the solid
  const DASH_DUTY = 4;           // section dashes: 3 on, 1 off
  const STATIONS = [2.1, 1.7, 1.35];   // x-station spacing per zoom bucket
  const FS_REF = 6;              // design glyph size: hatch spacing is held
                                 // constant ON SCREEN, so it re-scales with fs
  const XR_X = 0.9, XR_Y = 0.8, XR_Z = 0.8;   // X-RAY: denser contour families

  // lookup table for pow(s, 0.85), the per-sample lambert curve
  const POW = new Float32Array(256);
  for (let i = 0; i < 256; i++) POW[i] = Math.pow(i / 255, 0.85);
  // facing curve: pow(x, 1.6). The form only counts as clean in a narrow band
  // around the point square to the viewer, so the body carries tone and the
  // highlight reads as a highlight instead of a hole.
  const FPOW = new Float32Array(256);
  for (let i = 0; i < 256; i++) FPOW[i] = Math.pow(i / 255, 1.6);
  // flat Bayer 4x4, centred on 0, to soften the hatch band edges
  const DITHER = new Float32Array(16);
  {
    const b = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
    for (let r = 0; r < 4; r++)
      for (let c = 0; c < 4; c++) DITHER[r * 4 + c] = (b[r][c] / 15 - 0.5) * 0.05;
  }

  let api = null, drawPre = null, labPre = null, xrayBtn = null;
  let xray = false, failed = false;
  let level = 0;
  // drawing grid
  let cols = 0, rows = 0, fs = 6, scale = 1, cellTarget = 0;
  // stage size this grid was built for (the harness caches it too, but the
  // observer can be late, so the pane measures the stage when it looks wrong)
  let paneW = 0, paneH = 0;
  // label grid (registered to the drawing grid: LR drawing cells per label cell)
  let lcols = 0, lrows = 0, lfs = 9, LR = 1.5;
  // drawing centre + zoom-fit cap, rebuilt every frame by measure()
  let ox = 0, oy = 0, fitScale = 1;
  // per-cell frame buffers (reallocated only on a grid change)
  let zbuf = null, nzbuf = null, code = null, cls = null, solid = null;
  let spanRow = null, lines = null, rowScratch = null;
  // label buffers
  let lcode = null, llines = null, labScratch = null;
  let prevDraw = "", prevLabel = "";
  // the shared surface + its mesh; identity change == rebuild
  let surf = null;
  let mPos = null, mNrm = null, mPart = null, mQuads = null, mNQ = 0, mNV = 0;
  let P_CAP = -1, P_FUR = -1, P_HEAD = -1, P_EYE = -1, P_NOSE = -1;
  let eyeIdx = null, noseTip = -1;
  // prepared contour families, per zoom bucket (warmed in prepareSurface):
  // x and z stations are the two "vertical ruler" families, one of them is
  // always the one that projects to lines instead of rings
  let setsX = null, setsY = null, setsZ = null, setZ = null;
  // A-A section view: one station ring through the head, rasterised once and
  // blitted as cells (it does not depend on the shared view at all)
  let headCx = 0, secKey = "";
  let secGlyph = null, secMask = null, secW = 0;
  // per-frame cached shared-view trig + rotated normal-z coefficients
  let cy = 1, sy = 0, cp = 1, sp = 0, nzA = 0, nzB = 0, nzC = 1;
  // shared projection registers (avoids allocating in the sparse passes)
  let pCol = 0, pRow = 0, pZ = 0;
  // per-frame ink glyph + hatch periods (diagonal steps, kept screen-constant)
  let ramp = " .:-=+*#%@", rampLen = 10, G_INK = 64;
  let hatchP4 = 4, hatchP2 = 2;
  // projected bbox of the solid this frame, for the dimension lines
  let bx0 = 0, bx1 = -1, by0 = 0, by1 = -1;
  let frames = 0, goodStreak = 0, slowStreak = 0;
  let anySpan = false;           // any coloured span this frame -> markup output

  function updateBadge() {
    if (!api) return;
    api.badge("Q" + level + " " + cols + "x" + rows + " " + fs.toFixed(1) + "px" +
      (xray ? " XRY" : ""));
  }

  // ---- grid sizing ---------------------------------------------------------
  // One cell budget decides the glyph size: fs = sqrt(area / (0.6 * cells)),
  // which is exactly the size at which the stage holds that many cells.
  function paneSize() {
    let w = api.w, h = api.h;
    if (w < 40 || h < 40) {
      const r = api.stage.getBoundingClientRect();
      if (r.width >= 40) w = r.width;
      if (r.height >= 40) h = r.height;
    }
    return { w: w, h: h };
  }

  function computeGrid() {
    const w = paneW, h = paneH;
    const colsT = LEVELS[level].cols * Math.pow(api.view.zoom, ZOOM_DENS);
    let f = w / (0.6 * colsT);
    if (f < FS_MIN) f = FS_MIN;
    if (f > FS_MAX) f = FS_MAX;
    let c = Math.floor(w / (f * 0.6)), r = Math.floor(h / f);
    while (c * r > CELL_MAX && f < FS_MAX) {
      f = Math.min(FS_MAX, f + 0.2);
      c = Math.floor(w / (f * 0.6)); r = Math.floor(h / f);
    }
    // quarter-pixel ladder: a wheel sweep then rebuilds the grid a few times
    // instead of on every notch
    f = Math.round(f * 4) / 4;
    c = Math.max(24, Math.floor(w / (f * 0.6)));
    r = Math.max(12, Math.floor(h / f));
    return { fs: f, cols: c, rows: r };
  }

  function labelFont() {
    return paneW >= 320 && paneH >= 240 ? 9 : 8;
  }

  function setupTarget(g) {
    fs = g.fs; cols = g.cols; rows = g.rows; cellTarget = cols * rows;
    drawPre.style.fontSize = fs + "px";
    const n = cols * rows;
    zbuf = new Float32Array(n);
    nzbuf = new Float32Array(n);
    code = new Uint16Array(n);
    cls = new Uint8Array(n);
    solid = new Uint8Array(n);
    spanRow = new Uint8Array(rows);
    lines = new Array(rows);
    rowScratch = new Array(cols);
    // label grid: one label cell spans LR drawing cells, both layers share the
    // stage's top-left origin, so annotation cells land on drawing cells
    lfs = labelFont();
    LR = lfs / fs;
    lcols = Math.max(8, Math.ceil(cols / LR));
    lrows = Math.max(6, Math.ceil(rows / LR));
    labPre.style.fontSize = lfs + "px";
    lcode = new Uint16Array(lcols * lrows);
    llines = new Array(lrows);
    labScratch = new Array(lcols);
    prevDraw = ""; prevLabel = "";
    updateBadge();
  }

  // grid + the surface that fits it: called from mount/resize/quality change so
  // the (expensive) surface build never lands inside a measured frame
  function setup() {
    const sz = paneSize();
    paneW = sz.w; paneH = sz.h;
    setupTarget(computeGrid());
    prepareSurface();
  }

  // ---- surface preparation (one-off per rat parameters / level / mode) ------
  function prepareSurface() {
    const lv = level === 0 ? "fine" : level === 1 ? "medium" : level === 2 ? "medium" : "coarse";
    const s = api.surface(lv);
    if (s === surf && mNQ) return;
    surf = s;
    mPos = s.pos; mNrm = s.nrm; mPart = s.part; mQuads = s.quads;
    mNQ = s.nq; mNV = s.nv;
    P_CAP = s.P.CAP; P_FUR = s.P.FUR; P_HEAD = s.P.HEAD;
    P_EYE = s.P.EYE; P_NOSE = s.P.NOSE;
    // head centre: the A-A cut runs just behind the skull, so the section
    // shows the head and the hat rather than the barrel
    let cx = 0, cnt = 0;
    for (let i = 0; i < mNV; i++) if (mPart[i] === P_HEAD) { cx += mPos[i * 3]; cnt++; }
    headCx = cnt ? cx / cnt : 0;
    // eye vertices (pick the visible one per frame) and the nose tip (fixed)
    let ne = 0;
    for (let i = 0; i < mNV; i++) if (mPart[i] === P_EYE) ne++;
    eyeIdx = new Int32Array(ne);
    let k = 0, noseBest = -1e9;
    for (let i = 0; i < mNV; i++) {
      const p = mPart[i];
      if (p === P_EYE) { eyeIdx[k++] = i; }
      else if (p === P_NOSE) {
        const x = mPos[i * 3];
        if (x > noseBest) { noseBest = x; noseTip = i; }
      }
    }
    setsX = setsY = setsZ = null;
    setZ = null;
    secKey = "";
    prepareContours();
  }

  // contour families are cached per (axis, step) on the surface itself, so all
  // zoom buckets are built here, off the measured frame, and switching is free
  function prepareContours() {
    if (!surf) return;
    secKey = "";
    if (xray) {
      setsX = [surf.contours("x", XR_X)];
      setsY = [surf.contours("y", XR_Y)];
      setZ = surf.contours("z", XR_Z);
      return;
    }
    setZ = null;
    const n = STATIONS.length;
    if (!setsX || setsX.length !== n) {
      setsX = new Array(n);
      for (let i = 0; i < n; i++) setsX[i] = surf.contours("x", STATIONS[i]);
    }
    if (!setsZ || setsZ.length !== n) {
      setsZ = new Array(n);
      for (let i = 0; i < n; i++) setsZ[i] = surf.contours("z", STATIONS[i]);
    }
  }

  // which station spacing this zoom wants (0 = coarse, 2 = densest)
  function stationBucket() {
    const z = api.view.zoom;
    return z >= 1.9 ? 2 : z >= 1.25 ? 1 : 0;
  }

  // ---- sheet fit: measure the projected extent ----------------------------
  function measure() {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const pos = mPos, n = mNV;
    for (let i = 0; i < n; i++) {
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
    const colMargin = Math.max(4, Math.round(cols * 0.055));
    const rowMargin = Math.max(3, Math.round(rows * 0.05));
    const availC = Math.max(10, cols * 0.5 - colMargin);
    const availR = Math.max(8, rows * 0.5 - rowMargin);
    const fit = Math.min(availC / (halfX * CHAR_ASPECT), availR / halfY);
    fitScale = fit > 0.01 ? fit : 1;
  }

  // ---- low-level cell writers ---------------------------------------------
  // project a world point into the shared registers pCol/pRow/pZ
  function proj(x, y, z) {
    const x1 = x * cy + z * sy;
    const z1 = -x * sy + z * cy;
    const y2 = y * cp - z1 * sp;
    pZ = y * sp + z1 * cp;
    pCol = Math.round(cols * 0.5 + (x1 - ox) * scale * CHAR_ASPECT);
    pRow = Math.round(rows * 0.5 - (y2 - oy) * scale);
  }

  // write only if the cell is not in front of the mark (z <= zv)
  function putZ(r, c, ch, zv) {
    if (r < 0 || r >= rows || c < 0 || c >= cols) return;
    const idx = r * cols + c;
    if (zbuf[idx] <= zv) { zbuf[idx] = zv; code[idx] = ch; }
  }

  // glyph for a projected segment, from its own slope
  function slopeGlyph(dc, dr) {
    const adc = dc < 0 ? -dc : dc, adr = dr < 0 ? -dr : dr;
    if (adr === 0) return DASH;
    if (adc === 0) return BAR;
    if (adr * 2 < adc) return DASH;
    if (adc * 2 < adr) return BAR;
    return ((dc > 0) === (dr > 0)) ? BSLASH : SLASH;
  }

  // label-layer helpers: place text at DRAWING cell coordinates, snapped onto
  // the label lattice so the two layers stay registered
  function labelRowOf(r) { return Math.round(r / LR); }
  function labelColOf(c) { return Math.round(c / LR); }

  function labelLine(lr, lc, s) {
    if (lr < 0 || lr >= lrows) return;
    for (let k = 0; k < s.length; k++) {
      const c = lc + k;
      if (c < 0 || c >= lcols) continue;
      lcode[lr * lcols + c] = s.charCodeAt(k);
    }
  }

  function labelAt(r, c, s) {
    labelLine(labelRowOf(r), labelColOf(c), s);
  }

  // centred on a drawing column (used for dimension values over their line)
  function labelCentered(r, cCenter, s) {
    const lr = labelRowOf(r);
    const lc0 = Math.round(cCenter / LR - s.length * 0.5);
    labelLine(lr, lc0, s);
  }

  // ---- pass 1: construction sheet -----------------------------------------
  function backdrop(now) {
    putZ(1, 1, PLUS, BGZ);
    putZ(1, cols - 2, PLUS, BGZ);
    putZ(rows - 2, 1, PLUS, BGZ);
    putZ(rows - 2, cols - 2, PLUS, BGZ);
    const tick = Math.max(4, Math.round(cols / 24));
    // horizontal centreline through the drawing (world y = 0 plane)
    const cr = Math.round(rows * 0.5 + oy * scale);
    if (cr > 1 && cr < rows - 2) {
      for (let c = 3; c < cols - 3; c++) {
        if (c % (tick * 2) === 0) putZ(cr, c, PLUS, BGZ);
        else if ((c & 1) === 0) putZ(cr, c, DOT, BGZ);
      }
    }
    // ground line just under the rat, ticked
    const gr = Math.round(rows * 0.5 + (oy - (surf.yMin - 0.10)) * scale);
    if (gr > cr + 1 && gr < rows - 2) {
      for (let c = 3; c < cols - 3; c++) {
        if (c % (tick * 2) === 0) putZ(gr, c, PLUS, BGZ);
        else putZ(gr, c, DOT, BGZ);
      }
    }
    // one faint dotted sweep row traveling top -> bottom over ~5 s: slow motion
    // on an otherwise static sheet, dim enough not to compete with the drawing
    const sr = Math.floor(((now % 5000) / 5000) * rows);
    if (sr >= 0 && sr < rows) {
      const base = sr * cols;
      for (let c = 0; c < cols; c += 3) {
        const idx = base + c;
        if (SWEEPZ > zbuf[idx]) { zbuf[idx] = SWEEPZ; code[idx] = DOT; }
      }
    }
  }

  // ---- pass 2: engraving tone, rasterised quad by quad ---------------------
  // Every quad of the one skin is projected and filled as a convex quad. That
  // gives exact coverage (splatting the sample cloud left holes at high zoom),
  // exact depth (a plane per quad) and correct normals, because back faces are
  // culled: without culling a third of the cells in a zoomed crop ended up
  // showing the FAR side of the body, which is what made the tone read as noise.
  function solidPass() {
    const pos = mPos, nrm = mNrm, part = mPart, Q = mQuads, nq = mNQ;
    const Lx = api.LIGHT[0], Ly = api.LIGHT[1], Lz = api.LIGHT[2];
    const halfC = cols * 0.5, halfR = rows * 0.5;
    const aS = scale * CHAR_ASPECT;
    const cA = cols - 1, rA = rows - 1;
    const lift = xray ? 0.14 : 0;      // X-RAY: solid drops back, cage reads
    let l0 = cols, r0 = -1, t0 = rows, b0 = -1;
    for (let q = 0; q < nq; q++) {
      const o = q * 4;
      const ia = Q[o], ib = Q[o + 1], ic = Q[o + 2], id = Q[o + 3];
      // ---- project the four corners (view z + cell space)
      let k3 = ia * 3;
      let wx = pos[k3], wy = pos[k3 + 1], wz = pos[k3 + 2];
      let x1 = wx * cy + wz * sy, z1 = -wx * sy + wz * cy;
      let vy0 = wy * cp - z1 * sp;
      const az = wy * sp + z1 * cp;
      const ac = halfC + (x1 - ox) * aS, ar = halfR - (vy0 - oy) * scale;
      k3 = ib * 3;
      wx = pos[k3]; wy = pos[k3 + 1]; wz = pos[k3 + 2];
      x1 = wx * cy + wz * sy; z1 = -wx * sy + wz * cy;
      vy0 = wy * cp - z1 * sp;
      const bz = wy * sp + z1 * cp;
      const bc = halfC + (x1 - ox) * aS, br = halfR - (vy0 - oy) * scale;
      k3 = ic * 3;
      wx = pos[k3]; wy = pos[k3 + 1]; wz = pos[k3 + 2];
      x1 = wx * cy + wz * sy; z1 = -wx * sy + wz * cy;
      vy0 = wy * cp - z1 * sp;
      const cz = wy * sp + z1 * cp;
      const cc = halfC + (x1 - ox) * aS, cr = halfR - (vy0 - oy) * scale;
      k3 = id * 3;
      wx = pos[k3]; wy = pos[k3 + 1]; wz = pos[k3 + 2];
      x1 = wx * cy + wz * sy; z1 = -wx * sy + wz * cy;
      vy0 = wy * cp - z1 * sp;
      const dcz = wy * sp + z1 * cp;
      const dc = halfC + (x1 - ox) * aS, dr = halfR - (vy0 - oy) * scale;
      // ---- back-face cull: the quad's normal must point at the viewer.
      // Cell space flips y (rows run down), so a front-facing quad — the mesh
      // winds counter-clockwise seen from outside — has a negative signed area.
      const ux = bc - ac, uy = br - ar;
      const vx = cc - ac, vy = cr - ar;
      const det = ux * vy - uy * vx;
      if (det >= 0) continue;
      // ---- bounding box in cells
      let c0 = ac < bc ? ac : bc, c1 = ac > bc ? ac : bc;
      if (cc < c0) c0 = cc; else if (cc > c1) c1 = cc;
      if (dc < c0) c0 = dc; else if (dc > c1) c1 = dc;
      let rr0 = ar < br ? ar : br, rr1 = ar > br ? ar : br;
      if (cr < rr0) rr0 = cr; else if (cr > rr1) rr1 = cr;
      if (dr < rr0) rr0 = dr; else if (dr > rr1) rr1 = dr;
      c0 = Math.floor(c0); rr0 = Math.floor(rr0);
      c1 = Math.floor(c1) + 1; rr1 = Math.floor(rr1) + 1;
      if (c0 < 0) c0 = 0;
      if (rr0 < 0) rr0 = 0;
      if (c1 > cA) c1 = cA;
      if (rr1 > rA) rr1 = rA;
      if (c1 < c0 || rr1 < rr0) continue;
      // ---- depth plane through a, b, c (a surface-nets quad is near planar)
      const zx = ((bz - az) * vy - (cz - az) * uy) / det;
      const zy = ((cz - az) * ux - (bz - az) * vx) / det;
      // ---- one tone band for the whole quad (they are about a cell across)
      const p4 = part[ia];
      let band = 0, ink = false, cc2 = 0, nzv = 1;
      if (p4 === P_EYE || p4 === P_NOSE) {
        ink = true;                      // eye / nose punched in as solid ink
      } else {
        let nxs = 0, nys = 0, nzs = 0;
        k3 = ia * 3; nxs += nrm[k3]; nys += nrm[k3 + 1]; nzs += nrm[k3 + 2];
        k3 = ib * 3; nxs += nrm[k3]; nys += nrm[k3 + 1]; nzs += nrm[k3 + 2];
        k3 = ic * 3; nxs += nrm[k3]; nys += nrm[k3 + 1]; nzs += nrm[k3 + 2];
        k3 = id * 3; nxs += nrm[k3]; nys += nrm[k3 + 1]; nzs += nrm[k3 + 2];
        const nl = Math.sqrt(nxs * nxs + nys * nys + nzs * nzs) || 1;
        nxs /= nl; nys /= nl; nzs /= nl;
        let facing = nxs * nzA + nys * nzB + nzs * nzC;
        if (facing < 0) facing = 0; else if (facing > 1) facing = 1;
        nzv = nxs * nzA + nys * nzB + nzs * nzC;
        const d = nxs * Lx + nys * Ly + nzs * Lz;
        let tt = (0.5 + 0.5 * d) * 255;
        if (tt < 0) tt = 0; else if (tt > 255) tt = 255;
        // tone = how far the surface has turned away from the viewer, opened up
        // where the light hits it: the form shades by FACE (an engraver's call —
        // it is what makes a side view read as a rounded volume)
        let sv = FPOW[(facing * 255) | 0] * (TONE_LIGHT + TONE_FACE * POW[tt | 0]);
        // the hat is cloth: same bands, its colour comes from the span class.
        // It also never goes fully clean — a blank cell carries no colour, and
        // the cap and the fur band are the shapes that name the season.
        if (p4 === P_CAP || p4 === P_FUR) sv = sv * 1.08 + 0.04;
        sv += lift;
        if (sv >= HATCH_LIT) band = (p4 === P_CAP || p4 === P_FUR) ? 1 : 0;
        else if (sv >= HATCH_SPARSE) band = 1;
        else if (sv >= HATCH_HALF) band = 2;
        else band = 3;
        if (p4 === P_CAP) cc2 = CLS_CAP;
        else if (p4 === P_FUR) cc2 = CLS_FUR;
      }
      // ---- fill the cells whose centre is inside the quad
      for (let row = rr0; row <= rr1; row++) {
        const py = row + 0.5;
        const base = row * cols;
        for (let col = c0; col <= c1; col++) {
          const px = col + 0.5;
          if ((bc - ac) * (py - ar) - (br - ar) * (px - ac) > 0) continue;
          if ((cc - bc) * (py - br) - (cr - br) * (px - bc) > 0) continue;
          if ((dc - cc) * (py - cr) - (dr - cr) * (px - cc) > 0) continue;
          if ((ac - dc) * (py - dr) - (ar - dr) * (px - dc) > 0) continue;
          const idx = base + col;
          const zz = az + (px - ac) * zx + (py - ar) * zy;
          if (zz <= zbuf[idx]) continue;     // z-test: nearest surface wins
          zbuf[idx] = zz;
          solid[idx] = 1;
          let ch;
          if (ink) ch = G_INK;
          else if (band === 0) ch = SP;
          else if (band === 1) ch = ((col + row) % hatchP4 === 0) ? SLASH : SP;
          else if (band === 2) ch = ((col + row) % hatchP2 === 0) ? SLASH : SP;
          else ch = SLASH;
          code[idx] = ch;
          nzbuf[idx] = nzv;
          if (cc2 && ch !== SP) { cls[idx] = cc2; spanRow[row] = 1; anySpan = true; }
          else cls[idx] = 0;
          if (col < l0) l0 = col; if (col > r0) r0 = col;
        }
        if (row < t0) t0 = row; if (row > b0) b0 = row;
      }
    }
    bx0 = l0; bx1 = r0; by0 = t0; by1 = b0;
  }

  // Close the small gaps the sample splat leaves behind. At high zoom the grid
  // is finer than the sample spacing, so an unfilled cell would be traced as
  // part of the outline; runs of one or two empty cells between two covered
  // cells are closed on rows, then on columns.
  function closeGaps() {
    for (let r = by0; r <= by1; r++) {
      const base = r * cols;
      let last = -1;
      for (let c = bx0; c <= bx1; c++) {
        if (!solid[base + c]) continue;
        if (last >= 0 && c - last > 1 && c - last <= 3) {
          const src = base + last;
          for (let k = last + 1; k < c; k++) {
            const idx = base + k;
            solid[idx] = 1;
            zbuf[idx] = zbuf[src];
            nzbuf[idx] = nzbuf[src];
            code[idx] = code[src];
            cls[idx] = cls[src];
          }
        }
        last = c;
      }
    }
    for (let c = bx0; c <= bx1; c++) {
      let last = -1;
      for (let r = by0; r <= by1; r++) {
        const idx = r * cols + c;
        if (!solid[idx]) continue;
        if (last >= 0 && r - last > 1 && r - last <= 3) {
          const src = last * cols + c;
          for (let k = last + 1; k < r; k++) {
            const j = k * cols + c;
            solid[j] = 1;
            zbuf[j] = zbuf[src];
            nzbuf[j] = nzbuf[src];
            code[j] = code[src];
            cls[j] = cls[src];
          }
        }
        last = r;
      }
    }
  }

  // ---- pass 3: section lines ----------------------------------------------
  // continuous rings of the one skin, kept only where they are on the visible
  // side, drawn with the slope glyph of the segment and dashed 2-on 1-off
  function drawSet(set, tol) {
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
      const g = slopeGlyph(c1 - c0, r1 - r0);
      let steps = Math.abs(c1 - c0);
      const dr = Math.abs(r1 - r0);
      if (dr > steps) steps = dr;
      if (steps > 8) steps = 8;
      const inv = steps ? 1 / steps : 1;
      for (let k = 0; k <= steps; k++) {
        if (steps > 1 && k % DASH_DUTY === DASH_DUTY - 1) continue;
        const t = k * inv;
        const c = Math.round(c0 + (c1 - c0) * t);
        if (c < 1 || c > cA - 1) continue;
        const r = Math.round(r0 + (r1 - r0) * t);
        if (r < 1 || r > rA - 1) continue;
        const idx = r * cols + c;
        const z = z0 + (z1 - z0) * t;
        if (z >= zbuf[idx] - tol) code[idx] = g;
      }
    }
  }

  function drawSections() {
    if (xray) {
      drawSet(setsX[0], 1e9);
      drawSet(setsY[0], 1e9);
      drawSet(setZ, 1e9);
      return;
    }
    // Stations are only worth drawing on the axis that lies ACROSS the view: an
    // x-station seen from the side collapses to a vertical station line, but the
    // same ring seen head-on stays a closed loop and just doubles the outline.
    // So pick the family whose axis is not the viewing axis.
    const b = stationBucket();
    const acy = cy < 0 ? -cy : cy, asy = sy < 0 ? -sy : sy;
    drawSet(acy >= asy ? setsX[b] : setsZ[b], SECT_TOL);
  }

  // whiskers: polylines of the surface, dashed slope glyphs so they read thin
  function drawWhiskers() {
    const wl = surf.whiskers;
    if (!wl) return;
    for (let l = 0; l < wl.length; l++) {
      const line = wl[l];
      let pc = 0, pr = 0, pz = 0;
      for (let k = 0; k < line.length; k++) {
        const q = line[k];
        proj(q[0], q[1], q[2]);
        const c = pCol, r = pRow, z = pZ;
        if (k > 0 && (k & 1) === 0) {
          const g = slopeGlyph(c - pc, r - pr);
          if (c >= 1 && c <= cols - 2 && r >= 1 && r <= rows - 2) {
            if (z >= zbuf[r * cols + c] - 0.20) code[r * cols + c] = g;
          }
        }
        pc = c; pr = r; pz = z;
      }
    }
  }

  // ---- pass 4: the outline, traced on the coverage mask ---------------------
  // Every mask cell that has an open side is a boundary cell; which of its four
  // sides are open picks the glyph, so a flat edge is ruled (- or |), a corner
  // turns into the right diagonal and a 45 degree edge becomes a run of the
  // same slope. Concavities (under the belly, between the legs, the tail root)
  // are traced too, which row extremes cannot do.
  function inkPass() {
    if (bx1 < bx0 || by1 < by0) return;
    const cA = cols - 1, rA = rows - 1;
    for (let r = by0; r <= by1; r++) {
      const base = r * cols;
      for (let c = bx0; c <= bx1; c++) {
        const idx = base + c;
        if (!solid[idx]) continue;
        const u = r > 0 && solid[idx - cols];
        const d = r < rA && solid[idx + cols];
        const l = c > 0 && solid[idx - 1];
        const g2 = c < cA && solid[idx + 1];
        if (u && d && l && g2) continue;          // interior cell
        if (!u && !l) code[idx] = SLASH;
        else if (!u && !g2) code[idx] = BSLASH;
        else if (!d && !l) code[idx] = BSLASH;
        else if (!d && !g2) code[idx] = SLASH;
        else if (!u || !d) code[idx] = DASH;
        else code[idx] = BAR;
      }
    }
    // interior form lines: the normal turning edge-on (a fold) or a depth step
    // (one volume in front of another) — the leg, foot and tail-root joins.
    // Dotted, so they read under the outline instead of filling the body.
    for (let r = by0; r <= by1; r++) {
      const base = r * cols;
      for (let c = bx0; c <= bx1; c++) {
        const idx = base + c;
        if (!solid[idx]) continue;
        if (!solid[idx - 1] || !solid[idx + 1] || !solid[idx - cols] || !solid[idx + cols]) continue;
        const z0 = zbuf[idx], n0 = nzbuf[idx];
        let j = idx + 1;
        let dz = zbuf[j] - z0;
        if (dz > STEP_Z) { if ((j + r) % 3 === 0) code[j] = COLON; }
        else if (dz < -STEP_Z) { if ((idx + r) % 3 === 0) code[idx] = COLON; }
        else {
          const n1 = nzbuf[j];
          if (n0 * n1 < 0 && n0 - n1 < 0.7 && n1 - n0 < 0.7 && (idx + r) % 2 === 0) code[idx] = COLON;
        }
        j = idx + cols;
        dz = zbuf[j] - z0;
        if (dz > STEP_Z) { if ((j + r) % 3 === 0) code[j] = COLON; }
        else if (dz < -STEP_Z) { if ((idx + r) % 3 === 0) code[idx] = COLON; }
        else {
          const n1 = nzbuf[j];
          if (n0 * n1 < 0 && n0 - n1 < 0.7 && n1 - n0 < 0.7 && (idx + r) % 2 === 0) code[idx] = COLON;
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
      code[idx] = G_INK;
      cls[idx] = CLS_CARVE;
      spanRow[pRow] = 1;
      anySpan = true;
    }
  }

  // ---- A-A section view ----------------------------------------------------
  // The station through the head, drawn beside the elevation the way a real
  // sheet does: a hatched cross-section of the ONE skin. The cut does not
  // depend on the shared view, so it is rasterised once per surface/plane/size.
  function sectionPlane() {
    const step = xray ? XR_X : STATIONS[stationBucket()];
    return Math.round(headCx / step) * step;
  }

  function buildSection(W, H, plane) {
    const n = W * H;
    if (!secGlyph || secGlyph.length < n) secGlyph = new Uint16Array(n);
    secGlyph.fill(0);
    if (!setsX || !setsX.length) return;
    const set = setsX[stationBucket()] || setsX[0];
    if (!set || !set.n) return;
    // the ring: segments of this one station plane, kept as (y, z) pairs
    const seg = set.seg, ring = [];
    for (let si = 0; si < set.n; si++) {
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
    // a cut is not as wide as its box: the frame is kept tight around it, so the
    // content is centred on that width rather than on the maximum
    const uw = Math.min(W, Math.ceil(dz * sc * CHAR_ASPECT) + 2 * pad);
    secW = uw;
    const offC = pad + Math.round((uw - 2 * pad - dz * sc * CHAR_ASPECT) * 0.5);
    const offR = pad + Math.round((H - 2 * pad - dy * sc) * 0.5);
    const toC = (z) => offC + Math.round((z - zMin) * sc * CHAR_ASPECT);
    const toR = (y) => offR + Math.round((yMax - y) * sc);
    // fill the cut: even-odd spans per row give a solid mask, so the outline
    // can be traced from the mask instead of from a pile of short segments
    const n2 = W * H;
    if (!secMask || secMask.length < n2) secMask = new Uint8Array(n2);
    secMask.fill(0);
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
        let c0 = toC(xs[k]), c1 = toC(xs[k + 1]);
        if (c0 < 0) c0 = 0;
        if (c1 > W - 1) c1 = W - 1;
        const base = r * W;
        for (let c = c0; c <= c1; c++) secMask[base + c] = 1;
      }
    }
    // tone: one hatch direction across the whole cut, even spacing
    for (let r = 0; r < H; r++) {
      const base = r * W;
      for (let c = 0; c < W; c++) {
        if (!secMask[base + c]) continue;
        if ((c + r) % 2 === 0) secGlyph[base + c] = SLASH;
      }
    }
    // outline: trace the mask, slope glyph from the open sides of each cell
    for (let r = 0; r < H; r++) {
      const base = r * W;
      for (let c = 0; c < W; c++) {
        const idx = base + c;
        if (!secMask[idx]) continue;
        const u = r > 0 && secMask[idx - W];
        const d = r < H - 1 && secMask[idx + W];
        const l = c > 0 && secMask[idx - 1];
        const g2 = c < W - 1 && secMask[idx + 1];
        if (u && d && l && g2) continue;
        let g;
        if (!u && !l) g = SLASH;
        else if (!u && !g2) g = BSLASH;
        else if (!d && !l) g = BSLASH;
        else if (!d && !g2) g = SLASH;
        else if (!u || !d) g = DASH;
        else g = BAR;
        secGlyph[idx] = g;
      }
    }
  }

  // place the section in the band above the elevation, framed and labelled
  function drawSection() {
    if (cols < 30) return;
    const bandTop = 3;
    const bandBot = by0 - 3;
    let H = bandBot - bandTop;
    if (H < 11) return;
    if (H > 20) H = 20;
    const W = Math.min(Math.round(cols * 0.3), 38);
    if (W < 12) return;
    const plane = sectionPlane();
    const key = (surf.sig || "s") + "|" + (xray ? 1 : 0) + "|" + W + "|" + H + "|" + plane;
    if (key !== secKey) { secKey = key; secW = W; buildSection(W, H, plane); }
    const bw2 = secW || W;                 // box width, tight around the cut
    const left = Math.round((cols - bw2) * 0.5);
    const top = bandTop + 1;
    const bot = top + H - 1;
    // light frame with the caption written into the border (label layer)
    for (let c = 1; c < bw2 - 1; c++) {
      putZ(top - 1, left + c, DASH, SECTZ);
      putZ(bot + 1, left + c, DASH, SECTZ);
    }
    for (let r = top; r <= bot; r++) {
      putZ(r, left, DOT, SECTZ);
      putZ(r, left + bw2 - 1, DOT, SECTZ);
    }
    putZ(top - 1, left, PLUS, SECTZ);
    putZ(top - 1, left + bw2 - 1, PLUS, SECTZ);
    putZ(bot + 1, left, PLUS, SECTZ);
    putZ(bot + 1, left + bw2 - 1, PLUS, SECTZ);
    // the cut itself
    for (let r = 0; r < H; r++) {
      const rr = top + r;
      if (rr < 0 || rr >= rows) continue;
      const src = r * W;
      for (let c = 0; c < bw2; c++) {
        putZ(rr, left + c, secGlyph[src + c] || SP, SECTZ);
      }
    }
    // captions: fixed size, in the label layer, on the frame's own rows
    labelAt(top - 1, left + 2 * LR, "SECTION A-A");
    labelAt(bot + 1, left + 2 * LR, "X " + plane.toFixed(2));
  }

  // the A-A cutting plane, aligned with the station the section is cut on
  function sectionMarker() {
    proj(sectionPlane(), 0, 0);
    const c = pCol;
    if (c < 3 || c > cols - 4) return;
    const top = Math.max(3, by0 - 3), bot = Math.min(rows - 4, by1 + 3);
    if (bot <= top) return;
    for (let r = top + 1; r < bot; r++) {
      putZ(r, c, (r & 3) === 0 ? DOT : BAR, SECTZ);
    }
    putZ(top, c, PLUS, SECTZ);
    putZ(bot, c, PLUS, SECTZ);
    labelAt(top, c - 1, "A");
    labelAt(bot, c - 1, "A");
  }

  // ---- annotations ---------------------------------------------------------
  // a leader: from a point on the drawing out to where its label sits, drawn on
  // the drawing grid with slope glyphs and depth-tested so it never cuts
  // through the body
  function leader(r0, c0, r1, c1) {
    const g = slopeGlyph(c1 - c0, r1 - r0);
    const dc = c1 - c0, dr = r1 - r0;
    const adc = dc < 0 ? -dc : dc, adr = dr < 0 ? -dr : dr;
    let steps = adc > adr ? adc : adr;
    if (steps < 1) steps = 1;
    const inv = 1 / steps;
    for (let k = 1; k <= steps; k++) {
      putZ(Math.round(r0 + dr * k * inv), Math.round(c0 + dc * k * inv), g, DIMZ);
    }
  }

  // one length dimension and one height dimension; the LINES are drawn on the
  // drawing grid (they meet the geometry exactly) and the VALUES are written on
  // the label grid, centred over their line
  function dimensions() {
    if (bx1 < bx0 || by1 < by0) return;
    const l = Math.max(1, bx0 - 1), rr = Math.min(cols - 2, bx1 + 1);
    const t = Math.max(1, by0 - 1), b = Math.min(rows - 2, by1 + 1);
    const wS = "L " + (surf.xMax - surf.xMin).toFixed(2);
    const hS = "H " + (surf.yMax - surf.yMin).toFixed(2);
    // length: below the drawing when there is room, else above. The bottom two
    // label rows belong to the ink key, so neither the line nor its value may
    // land on them.
    const keyRow = Math.round((lrows - 2) * LR);
    let dr = b + 2;
    if (dr > keyRow - 3 || dr > rows - 3) dr = t - 2;
    if (dr > 1 && dr < rows - 2 && rr - l > 4) {
      for (let c = l + 1; c < rr; c++) putZ(dr, c, DASH, DIMZ);
      putZ(dr, l, PLUS, DIMZ);
      putZ(dr, rr, PLUS, DIMZ);
      // extension ticks back toward the drawing
      const up = dr < t ? 1 : -1;
      for (let k = 1; k <= 2; k++) {
        putZ(dr + up * k, l, BAR, DIMZ);
        putZ(dr + up * k, rr, BAR, DIMZ);
      }
      labelCentered(dr < by0 ? dr - 1 : dr + 1, (l + rr) * 0.5, wS);
    }
    // height: to the right of the drawing, else to the left
    let dc = bx1 + 2;
    if (dc > cols - 3) dc = bx0 - 2;
    if (dc >= 2 && dc < cols - 2 && b - t > 2) {
      for (let r = t + 1; r < b; r++) putZ(r, dc, BAR, DIMZ);
      putZ(t, dc, PLUS, DIMZ);
      putZ(b, dc, PLUS, DIMZ);
      const side = dc > bx1 ? 1 : -1;
      for (let k = 1; k <= 2; k++) {
        const cc = dc - side * k;
        if (cc < 1 || cc > cols - 2) break;
        putZ(t, cc, DASH, DIMZ);
        putZ(b, cc, DASH, DIMZ);
      }
      const mid = Math.round((t + b) * 0.5);
      labelAt(mid, dc + (side > 0 ? 1 : -(hS.length * LR + 1)), hS);
    }
  }

  // eye and nose callouts: a short leader with its text on the label layer.
  // Only at zoom >= ~1.25, where the head is big enough to point at.
  function callouts() {
    if (api.view.zoom < 1.25 || cols < 60 || mNV === 0) return;
    // nose: the fixed tip sample
    if (noseTip >= 0) {
      proj(mPos[noseTip * 3], mPos[noseTip * 3 + 1], mPos[noseTip * 3 + 2]);
      const c = pCol, r = pRow;
      let dr = -2, dc2 = 3;
      if (r + dr < 1 || c + dc2 + 4 * LR > cols - 2) { dr = 2; }
      if (r + dr >= 1 && r + dr < rows - 1 && c + dc2 + 2 < cols - 1) {
        leader(r, c, r + dr, c + dc2);
        leader(r + dr, c + dc2 - 1, r + dr, c + dc2 + 1);
        labelAt(r + dr, c + dc2 + 2, "NOSE");
      }
    }
    // eye: the nearest of the pair that is on the visible side
    let best = -1, bestZ = -1e9;
    for (let k = 0; k < eyeIdx.length; k++) {
      const i = eyeIdx[k], o = i * 3;
      proj(mPos[o], mPos[o + 1], mPos[o + 2]);
      if (pCol < 1 || pCol > cols - 2 || pRow < 1 || pRow > rows - 2) continue;
      const idx = pRow * cols + pCol;
      if (pZ < zbuf[idx] - 0.25) continue;
      if (pZ > bestZ) { bestZ = pZ; best = i; }
    }
    if (best >= 0) {
      const o = best * 3;
      proj(mPos[o], mPos[o + 1], mPos[o + 2]);
      const c = pCol, r = pRow;
      let dr = -3, dc2 = 4;
      if (r + dr < 1) dr = 3;
      if (c + dc2 + 3 * LR * 1.4 > cols - 2) dc2 = -4;
      const c2 = c + dc2;
      if (r + dr >= 1 && r + dr < rows - 1 && c2 >= 1 && c2 < cols - 2) {
        leader(r, c, r + dr, c2);
        leader(r + dr, c2 - (dc2 > 0 ? -1 : 1), r + dr, c2 + (dc2 > 0 ? 1 : -1));
        if (dc2 > 0) labelAt(r + dr, c2 + 2, "EYE");
        else labelAt(r + dr, c2 - Math.round(3 * LR) - 2, "EYE");
      }
    }
  }

  function padRight(s, w) {
    if (s.length >= w) return s.slice(0, w);
    return s + " ".repeat(w - s.length);
  }

  // ink key bottom-left, title block bottom-right, both on the label layer so
  // they stay at one legible size while the drawing underneath changes scale
  function hud() {
    const th = api.view.theta, ph = api.view.pitch, zoom = api.view.zoom;
    const az = ((th * 180 / Math.PI) % 360 + 360) % 360;
    const vdeg = ph * 180 / Math.PI;
    const azS = Math.round(az).toString().padStart(3, "0");
    const elS = (vdeg < 0 ? "-" : "+") + Math.round(Math.abs(vdeg)).toString().padStart(2, "0");
    const zS = zoom.toFixed(2);
    // waterline: at high zoom the sheet is cropped, so the y = 0 datum the
    // centreline draws gets named, the way a section sheet marks a level
    if (zoom >= 1.75 && lrows > 6) {
      const cr = Math.round(rows * 0.5 + oy * scale);
      const lr = labelRowOf(cr) - 1;
      if (lr > 1 && lr < lrows - 3) labelLine(lr, 1, "WL 0.00");
    }
    const inner = 24, bw = inner + 2;
    if (lrows > 5) {
      const k1 = "OUTLINE -|/\\  STATION dashed  HATCH / \\";
      labelLine(lrows - 2, 1, k1);
      const k2 = surf.pumpkin ? "PARTS CARVE AMBER"
        : surf.hasHat ? "PARTS CAP RED FUR WHITE"
          : "PARTS BODY HEAD LIMBS";
      labelLine(lrows - 1, 1, k2);
    }
    // title block, only where it clears the drawing
    const blockRows = 6;
    let lr0 = labelRowOf(by1) + 1;
    if (lr0 + blockRows >= lrows - 2) lr0 = labelRowOf(by0) - blockRows - 1;
    const lc0 = lcols - bw - 1;
    if (lr0 >= 1 && lc0 >= 1 && lr0 + blockRows < lrows - 2) {
      const border = "+" + "-".repeat(inner) + "+";
      labelLine(lr0, lc0, border);
      labelLine(lr0 + 1, lc0, "|" + padRight(" BLUEPRINT      SHEET 03", inner) + "|");
      labelLine(lr0 + 2, lc0, "|" + padRight(" ORTHO AZ " + azS + "  EL " + elS, inner) + "|");
      labelLine(lr0 + 3, lc0, "|" + padRight(" SCALE 1:1  ZOOM " + zS, inner) + "|");
      labelLine(lr0 + 4, lc0, "|" + padRight(" QUALITY Q" + level + (xray ? "  X-RAY" : "  SOLID"), inner) + "|");
      labelLine(lr0 + 5, lc0, border);
    }
  }

  function esc(ch) {
    return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
  }

  function output() {
    for (let r = 0; r < rows; r++) {
      const base = r * cols;
      if (!anySpan || !spanRow[r]) {
        for (let c = 0; c < cols; c++) rowScratch[c] = code[base + c];
        lines[r] = String.fromCharCode.apply(null, rowScratch);
      } else {
        let line = "";
        for (let c = 0; c < cols; c++) {
          const idx = base + c;
          const ch = String.fromCharCode(code[idx]);
          const cl = cls[idx];
          if (cl === CLS_CARVE) line += '<span class="carve">' + esc(ch) + "</span>";
          else if (cl === CLS_FUR) line += '<span class="hatfur">' + esc(ch) + "</span>";
          else if (cl === CLS_CAP) line += '<span class="hatcap">' + esc(ch) + "</span>";
          else line += esc(ch);
        }
        lines[r] = line;
      }
    }
    const draw = lines.join("\n");
    if (draw !== prevDraw) {
      if (anySpan) drawPre.innerHTML = draw;
      else drawPre.textContent = draw;
      prevDraw = draw;
    }
    for (let r = 0; r < lrows; r++) {
      const base = r * lcols;
      for (let c = 0; c < lcols; c++) labScratch[c] = lcode[base + c];
      llines[r] = String.fromCharCode.apply(null, labScratch);
    }
    const lab = llines.join("\n");
    if (lab !== prevLabel) { labPre.textContent = lab; prevLabel = lab; }
  }

  function frame(now, dt) {
    try {
      if (!drawPre || !zbuf) return;
      // the stage can be laid out before the harness reports its size
      const sz = paneSize();
      if (sz.w !== paneW || sz.h !== paneH) { paneW = sz.w; paneH = sz.h; setup(); }
      // zoom-adaptive density: rebuild when the grid or the glyph size moved
      const g = computeGrid();
      if (g.fs !== fs || g.cols !== cols || g.rows !== rows) setupTarget(g);
      const th = api.view.theta, ph = api.view.pitch;
      cy = Math.cos(th); sy = Math.sin(th);
      cp = Math.cos(ph); sp = Math.sin(ph);
      // view-space normal z = nzA*nx + nzB*ny + nzC*nz (see solidPass)
      nzA = -sy * cp; nzB = sp; nzC = cy * cp;
      ramp = api.getRamp() || " .:-=+*#%@";
      rampLen = ramp.length;
      if (rampLen < 2) { ramp = " ."; rampLen = 2; }
      G_INK = ramp.charCodeAt(rampLen - 1);
      // hatch spacing in cells: 4 and 2 diagonals at the design glyph size, one
      // step wider or narrower as the glyph size moves, so a zoomed crop keeps
      // the same rhythm on screen instead of turning into moire
      hatchP4 = Math.round(4 * FS_REF / fs);
      if (hatchP4 < 3) hatchP4 = 3; else if (hatchP4 > 8) hatchP4 = 8;
      hatchP2 = Math.round(2 * FS_REF / fs);
      if (hatchP2 < 2) hatchP2 = 2; else if (hatchP2 > hatchP4 - 1) hatchP2 = hatchP4 - 1;
      prepareSurface();
      if (!mNQ) return;
      // fit the drawing to the sheet for THIS view, then apply the shared zoom
      // exactly like the wireframe pane: zoom 1 = whole rat on the sheet,
      // zoom > 1 = bigger drawing that crops at the sheet edge, < 1 = smaller
      measure();
      scale = fitScale * api.view.zoom;
      zbuf.fill(EMPTY);
      nzbuf.fill(0);
      solid.fill(0);
      cls.fill(0);
      code.fill(SP);
      spanRow.fill(0);
      lcode.fill(SP);
      anySpan = false;
      bx0 = cols; bx1 = -1; by0 = rows; by1 = -1;
      backdrop(now);
      solidPass();
      closeGaps();
      drawSections();
      drawWhiskers();
      inkPass();
      carveOverlay();
      drawSection();
      sectionMarker();
      dimensions();
      callouts();
      hud();
      output();
      // adaptive quality: two slow windows in a row drop a level (one window is
      // a grid rebuild, not a slow frame), six fast ones in a row give it back
      frames++;
      if (frames % 30 === 0) {
        const ms = api.fpsInfo.ms;
        if (ms > 7.5) {
          goodStreak = 0;
          if (++slowStreak >= 2 && level < LEVELS.length - 1) { level++; slowStreak = 0; setup(); }
        } else if (ms < 2.6) {
          slowStreak = 0;
          if (++goodStreak >= 6 && level > 0) { level--; goodStreak = 0; setup(); }
        } else { goodStreak = 0; slowStreak = 0; }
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
    drawPre = document.createElement("pre");
    drawPre.className = "chargrid bpdraw";
    stage.appendChild(drawPre);
    labPre = document.createElement("pre");
    labPre.className = "chargrid bplabel";
    stage.appendChild(labPre);
    xrayBtn = document.createElement("span");
    xrayBtn.className = "pbtn";
    xrayBtn.textContent = "X-RAY";
    xrayBtn.title = "X-RAY: contour cage on all three axes, solid dropped back";
    xrayBtn.addEventListener("click", function () {
      xray = !xray;
      xrayBtn.classList.toggle("on", xray);
      prepareContours();      // build the families here, not in a frame
      updateBadge();
    });
    api.controls.appendChild(xrayBtn);
    // setup() also builds the surface + its samples + every contour family, so
    // those one-off costs land on page load rather than inside a measured frame
    setup();
  }

  function resize() {
    if (api && drawPre) setup();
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
