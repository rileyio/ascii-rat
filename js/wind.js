"use strict";

// ---------- Wind System: travelling glyph field behind the stage ----------
//
// A canvas, not CSS: one full-viewport grid of sparse ticks whose brightness
// rides two travelling waves, so the field slides sideways like wind instead
// of pulsing in place. Ticks blit from a baked atlas (glyph x intensity
// bucket), so a frame costs one drawImage per tick rather than a fillText.
//
// The loop itself lives in frame(): this file never schedules its own rAF.
// One gate expression lives here: festiveSeason() is the shared seasonal
// resolver in state.js, so the wind, the snow, the palette and the rat all
// answer the same December / season-preview switch.
const WIND_GLYPHS = ["\u00B7", "'", ",", "\u02D9"];
const WIND_CELL_W = 11;          // cells sit on a fixed grid, not the stage's
const WIND_CELL_H = 15;
// Baked alpha per intensity bucket: four base levels the wave can pick, then
// two brighter ones the pointer reveal uses.
const WIND_LEVELS = [0.02, 0.05, 0.08, 0.12, 0.26, 0.42];
const WIND_BASE_LEVELS = 4;
const WIND_HOVER = 0.30;         // alpha lift at the pointer centre
const WIND_RADIUS = 80;          // hover radius, CSS px
const WIND_HZ = 30;              // draw rate, throttled from frame()
const WIND_PRIMARY = 0.55;       // rad/s, slow primary wave
const WIND_SECONDARY = 1.9;      // rad/s, faster low-amplitude wave

let windCanvas = null;
let windCtx = null;
let windDpr = 1;
let windW = 0, windH = 0;
let windCols = 0, windRows = 0;
let windPhase1 = null, windPhase2 = null, windGlyph = null;
let windAtlas = null, windAtlasW = 0, windAtlasH = 0;
let windTint = "";
let windAcc = 0;
let windHover = false;
let windPointer = false;
let windTX = 0, windTY = 0;      // pointer target
let windPX = 0, windPY = 0;      // eased pointer position

function windAllowed() {
  return festiveSeason() === "CHRISTMAS";
}

function windReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Ice-blue tint, resolved from the active palette once per palette change
// (applyPalette notifies us), never per frame. The palette's glow token carries
// the ice blue; its alpha is stripped because cell alpha is baked into the
// atlas separately.
function resolveWindTint() {
  const pal = typeof curPalObj !== "undefined" ? curPalObj : null;
  let tint = pal && pal.glow ? pal.glow : null;
  if (tint) {
    const m = /rgba?\(([^)]*)\)/.exec(tint);
    if (m) tint = "rgb(" + m[1].split(",").slice(0, 3).join(",") + ")";
  }
  windTint = tint || (pal && (pal.bright || pal.fg)) || "#9fdcff";
}

// The glyph takes its font family from the stage's own monospace face, but the
// cell pitch is a fixed 11x15: the field is its own grid, not the stage's
// character grid. The stage type shrinks to 6px on a narrow screen, where a
// tick that small would vanish, so the glyph keeps a legible 10px floor.
function windFont() {
  const screenEl = document.getElementById("screen");
  const cs = screenEl ? getComputedStyle(screenEl) : null;
  const family = cs ? cs.fontFamily : "ui-monospace, monospace";
  let screenPx = cs ? parseFloat(cs.fontSize) : WIND_CELL_H * 0.8;
  if (!isFinite(screenPx) || screenPx <= 0) screenPx = WIND_CELL_H * 0.8;
  return {
    family,
    px: Math.min(WIND_CELL_H * 0.9, Math.max(10, screenPx * 0.8)),
  };
}

// Bake every (glyph x intensity bucket) once per mount / DPR / palette change.
function bakeWindAtlas() {
  const font = windFont();
  windAtlasW = Math.max(1, Math.ceil(WIND_CELL_W * windDpr));
  windAtlasH = Math.max(1, Math.ceil(WIND_CELL_H * windDpr));
  const atlas = document.createElement("canvas");
  atlas.width = windAtlasW * WIND_GLYPHS.length * WIND_LEVELS.length;
  atlas.height = windAtlasH;
  const ctx = atlas.getContext("2d");
  ctx.font = (font.px * windDpr).toFixed(1) + "px " + font.family;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = windTint;
  for (let l = 0; l < WIND_LEVELS.length; l++) {
    ctx.globalAlpha = WIND_LEVELS[l];
    for (let g = 0; g < WIND_GLYPHS.length; g++) {
      const x = (l * WIND_GLYPHS.length + g) * windAtlasW + windAtlasW / 2;
      ctx.fillText(WIND_GLYPHS[g], x, windAtlasH / 2);
    }
  }
  windAtlas = atlas;
}

// Coalesce resize events through a one-shot rAF: a drag-resize would otherwise
// rebuild the phase arrays and rebake the atlas on every event.
let windResizeRaf = 0;
function resizeWindSoon() {
  if (windResizeRaf) return;
  windResizeRaf = requestAnimationFrame(() => {
    windResizeRaf = 0;
    resizeWind();
  });
}

// Rebuild the canvas backing store and the per-cell wave phases.
function resizeWind() {
  if (!windCanvas) return;
  windW = window.innerWidth;
  windH = window.innerHeight;
  windDpr = Math.min(1.5, Math.max(1, window.devicePixelRatio || 1));
  windCanvas.width = Math.round(windW * windDpr);
  windCanvas.height = Math.round(windH * windDpr);
  windCanvas.style.width = windW + "px";
  windCanvas.style.height = windH + "px";

  windCols = Math.ceil(windW / WIND_CELL_W);
  windRows = Math.ceil(windH / WIND_CELL_H);
  const n = windCols * windRows;
  windPhase1 = new Float32Array(n);
  windPhase2 = new Float32Array(n);
  windGlyph = new Uint8Array(n);
  for (let r = 0; r < windRows; r++) {
    for (let c = 0; c < windCols; c++) {
      const i = r * windCols + c;
      // Plane-wave phase per cell. The two waves travel at different speeds
      // and angles, so the field drifts in one direction like a gust rather
      // than breathing around a centre.
      windPhase1[i] = c * 0.055 + r * 0.018;
      windPhase2[i] = c * 0.115 - r * 0.047;
      // cheap per-cell hash: neighbouring ticks don't march in step. Only one
      // cell in four carries a tick - a sparse field reads as wind, and the
      // skipped cells keep the per-frame cost near the stage grid's size.
      const h = ((c * 73856093) ^ (r * 19349663)) >>> 0;
      windGlyph[i] = h % 4 === 0 ? (h >>> 5) % WIND_GLYPHS.length : 255;
    }
  }
  bakeWindAtlas();
}

// Create the field. Rebuilt from scratch when the season or palette changes.
function createWind() {
  cleanupWind();

  const canvas = document.createElement("canvas");
  canvas.id = "windLayer";
  canvas.className = "wind-layer";
  canvas.setAttribute("aria-hidden", "true");
  document.body.appendChild(canvas);
  windCanvas = canvas;
  windCtx = canvas.getContext("2d", { alpha: true });
  windAcc = 0;
  windPointer = false;
  resolveWindTint();
  resizeWind();

  window.addEventListener("resize", resizeWindSoon);
  // Touch-only devices skip the reveal entirely: no listener, no hover pass.
  windHover = !(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  if (windHover) {
    window.addEventListener("pointermove", windPointerMove, { passive: true });
    window.addEventListener("pointerout", windPointerOut, { passive: true });
  }
}

// Passive pointer tracking: it only records a target and never prevents or
// claims the event, so drag-to-spin on the stage above keeps working.
function windPointerMove(e) {
  windTX = e.clientX;
  windTY = e.clientY;
  if (!windPointer) {
    windPX = windTX;
    windPY = windTY;
    windPointer = true;
  }
}

// Leaving the window drops the reveal; moving between elements does not.
function windPointerOut(e) {
  if (!e.relatedTarget) windPointer = false;
}

// Drawn from frame() on a 30 Hz accumulator. `suspended` is frame()'s own
// settings/log-open condition, so the field holds still behind a modal.
function drawWind(now, dt, suspended) {
  if (!windCtx || suspended) return;
  windAcc += dt;
  if (windAcc < 1 / WIND_HZ) return;
  windAcc = Math.min(windAcc - 1 / WIND_HZ, 1 / WIND_HZ);

  const ctx = windCtx;
  const t = now * 0.001;
  const p1 = t * WIND_PRIMARY;
  const p2 = t * WIND_SECONDARY;
  ctx.setTransform(windDpr, 0, 0, windDpr, 0, 0);
  ctx.clearRect(0, 0, windW, windH);

  // Hover reveal: ease toward the pointer, then only test the cells that can
  // fall inside the radius.
  let hc0 = 0, hc1 = -1, hr0 = 0, hr1 = -1;
  if (windHover && windPointer) {
    windPX += (windTX - windPX) * 0.25;
    windPY += (windTY - windPY) * 0.25;
    hc0 = Math.max(0, Math.floor((windPX - WIND_RADIUS) / WIND_CELL_W));
    hc1 = Math.min(windCols - 1, Math.floor((windPX + WIND_RADIUS) / WIND_CELL_W));
    hr0 = Math.max(0, Math.floor((windPY - WIND_RADIUS) / WIND_CELL_H));
    hr1 = Math.min(windRows - 1, Math.floor((windPY + WIND_RADIUS) / WIND_CELL_H));
  }
  const r2 = WIND_RADIUS * WIND_RADIUS;
  const topLevel = WIND_LEVELS.length - 1;

  for (let r = 0; r < windRows; r++) {
    const y = r * WIND_CELL_H;
    const rowHover = r >= hr0 && r <= hr1;
    for (let c = 0; c < windCols; c++) {
      const i = r * windCols + c;
      const g = windGlyph[i];
      if (g === 255) continue;   // sparse cell: no tick to blit
      const wave = 0.5 + 0.5 *
        (0.82 * Math.sin(windPhase1[i] - p1) + 0.18 * Math.sin(windPhase2[i] - p2));
      let level = (wave * WIND_BASE_LEVELS) | 0;
      if (level >= WIND_BASE_LEVELS) level = WIND_BASE_LEVELS - 1;

      if (rowHover && c >= hc0 && c <= hc1) {
        const dx = c * WIND_CELL_W + WIND_CELL_W / 2 - windPX;
        const dy = y + WIND_CELL_H / 2 - windPY;
        const d2 = dx * dx + dy * dy;
        if (d2 < r2) {
          const f = 1 - Math.sqrt(d2) / WIND_RADIUS;
          // linear falloff: the reveal spans most of the 80px radius, not just
          // its centre
          const lift = WIND_HOVER * f;
          if (lift > 0.16) level = topLevel;
          else if (lift > 0.055) level = topLevel - 1;
        }
      }

      ctx.drawImage(
        windAtlas,
        (level * WIND_GLYPHS.length + g) * windAtlasW, 0, windAtlasW, windAtlasH,
        c * WIND_CELL_W, y, WIND_CELL_W, WIND_CELL_H
      );
    }
  }
}

// Apply the season: mount, refresh the palette tint, or clear the layer.
function applyWindSettings() {
  if (!windAllowed() || windReducedMotion()) {
    cleanupWind();
    return;
  }
  if (!windCanvas) createWind();
  else windPaletteChanged();
}

// applyPalette calls this: the tint is rebaked once per palette change.
function windPaletteChanged() {
  resolveWindTint();
  if (windCanvas) bakeWindAtlas();
}

// Cleanup: drop the canvas, listeners and scratch arrays.
function cleanupWind() {
  window.removeEventListener("resize", resizeWindSoon);
  if (windResizeRaf) {
    cancelAnimationFrame(windResizeRaf);
    windResizeRaf = 0;
  }
  window.removeEventListener("pointermove", windPointerMove);
  window.removeEventListener("pointerout", windPointerOut);
  if (windCanvas) windCanvas.remove();
  windCanvas = null;
  windCtx = null;
  windAtlas = null;
  windPhase1 = windPhase2 = windGlyph = null;
  windCols = windRows = 0;
  windAcc = 0;
  windPointer = false;
  windHover = false;
}

// A live reduced-motion switch removes the layer (reduced motion is not a
// pause: the CSS rule hides it too, but the canvas must not keep drawing).
const windRM = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
if (windRM && windRM.addEventListener) windRM.addEventListener("change", applyWindSettings);
