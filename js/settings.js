"use strict";

// ---------- idle-motion clock + shared pose (stage and settings preview) ----
// One evaluator for both renderers so the preview cannot drift from the stage.
// Each mode's phase accumulates clamped dt, so a stalled/dropped frame advances
// the animation by one bounded step instead of teleporting to the wall clock.
const POSE_FADE = 0.25;        // seconds to ease between motion modes

// WALK gait: one stride cycle per 2*PI/9 s, diagonal pairs in antiphase.
// Each foot is planted for WALK_STANCE of the cycle and slides backward under
// the body; the swing then carries it forward and up on a smoothstep arc.
// Offsets are world units along the body's +X. The leg pose is evaluated once
// per leg per frame, never per point.
const WALK_RATE = 9;           // rad/s: 18 is the rate of diagonal footfalls
const WALK_STRIDE = 0.34;      // full planted stride (foot travels +/- half)
const WALK_LIFT = 0.20;        // foot rise at mid-swing
const WALK_STANCE = 0.62;      // share of the cycle the foot stays planted
const WALK_FOLLOW = 0.45;      // leg shaft follows this much of the foot
const WALK_BOB = 0.035;        // body bob amplitude
const WALK_BOB_RATE = 36;      // body bob at 2x the 18 rad/s step rate

function idlePose(mode, t) {
  let ph = 0, xOff = 0, yOff = 0, zoom = 1;
  if (mode === "SCUTTLE") {
    yOff = 0.22 * Math.abs(Math.sin(t * 7));   // hop, hop
    ph = 0.05 * Math.sin(t * 14);              // body lean
  } else if (mode === "WALK") {
    // body bob at 2x the step rate; walkPose counter-bobs the head by the same
    // amount so the skull stays level over the chest
    yOff = WALK_BOB * Math.sin(t * WALK_BOB_RATE);
    ph = 0.03 * Math.sin(t * 18);              // slight stride lean
  } else if (mode === "TUMBLE") {
    ph = 0.55 * Math.sin(t * 1.2);             // slow full-body tumble
  } else if (mode === "ORBIT") {
    zoom = 0.72;                               // back off so the drift fits
    xOff = 1.4 * Math.cos(t * 0.6);            // lazy lissajous wander
    yOff = 0.9 * Math.sin(t * 1.1);
  } else if (mode === "BREATH") {
    zoom = 1 + 0.09 * Math.sin(t * 1.4);       // slow loom in and out
  }
  return { ph, xOff, yOff, zoom };
}

// Scratch buffers for walkPose: two sets so a crossfade can hold the incoming
// and outgoing strides at once. Each is consumed synchronously within the
// frame that produced it - no per-frame allocation.
const WALK_BUF_A = { dx: new Float32Array(4), dy: new Float32Array(4), fx: new Float32Array(4), fy: new Float32Array(4), head: 0 };
const WALK_BUF_B = { dx: new Float32Array(4), dy: new Float32Array(4), fx: new Float32Array(4), fy: new Float32Array(4), head: 0 };

// One stride's leg offsets, computed per leg into `out`. Feet carry the full
// stride, the leg shaft a fraction so the leg leans rather than floats.
function walkPose(t, out) {
  const dx = out.dx, dy = out.dy, fx = out.fx, fy = out.fy;
  for (let i = 0; i < 4; i++) {
    let u = (t * WALK_RATE + WALK_LEG_PHASE[i]) / (Math.PI * 2);
    u -= Math.floor(u);
    let ox, oy;
    if (u < WALK_STANCE) {
      // planted: slide from front (+) to back (-) under the body
      ox = WALK_STRIDE * (0.5 - u / WALK_STANCE);
      oy = 0;
    } else {
      // swing: smoothstep forward, arc up and land softly
      const q = (u - WALK_STANCE) / (1 - WALK_STANCE);
      const e = q * q * (3 - 2 * q);
      ox = WALK_STRIDE * (e - 0.5);
      oy = WALK_LIFT * Math.sin(Math.PI * e);
    }
    fx[i] = ox; fy[i] = oy;
    dx[i] = ox * WALK_FOLLOW; dy[i] = oy * WALK_FOLLOW;
  }
  out.head = -WALK_BOB * Math.sin(t * WALK_BOB_RATE);
  return out;
}

function waveDy(t, x1, z1) {
  return 0.14 * Math.sin(x1 * 2.5 + t * 4 + z1 * 2);
}

// Per-frame idle state for the point loops. WALK's four legs are evaluated
// once here; WAVE stays per-point because its phase depends on the point's
// rotated position. `walkOld`/`waveOld` exist only while a crossfade runs.
function idleFramePose(pose) {
  const blending = pose.blend < 1;
  const walkNew = pose.mode === "WALK";
  const walkOld = blending && pose.fromMode === "WALK";
  const waveNew = pose.mode === "WAVE";
  const waveOld = blending && pose.fromMode === "WAVE";
  if (!walkNew && !walkOld && !waveNew && !waveOld) return null;
  return {
    blend: pose.blend,
    t: pose.t, oldT: pose.fromT,
    waveNew, waveOld,
    walkNew: walkNew ? walkPose(pose.t, WALK_BUF_A) : null,
    walkOld: walkOld ? walkPose(pose.fromT, WALK_BUF_B) : null,
  };
}

// WALK displacement along the body's +X, applied before the yaw rotation.
// O(1) per point: tag -> leg index -> precomputed offset.
function idlePointX(f, p) {
  if (p.leg === undefined) return 0;
  const nx = f.walkNew ? (p.foot ? f.walkNew.fx[p.leg] : f.walkNew.dx[p.leg]) : 0;
  if (f.blend >= 1) return nx;
  const ox = f.walkOld ? (p.foot ? f.walkOld.fx[p.leg] : f.walkOld.dx[p.leg]) : 0;
  return ox + (nx - ox) * f.blend;
}

// WAVE undulation + WALK leg/foot/head offsets, eased across a mode change.
function idlePointDy(f, p, x1, z1) {
  let n = 0;
  if (f.waveNew) n = waveDy(f.t, x1, z1);
  else if (f.walkNew) {
    if (p.leg !== undefined) n = p.foot ? f.walkNew.fy[p.leg] : f.walkNew.dy[p.leg];
    else if (p.head) n = f.walkNew.head;
  }
  if (f.blend >= 1) return n;
  let o = 0;
  if (f.waveOld) o = waveDy(f.oldT, x1, z1);
  else if (f.walkOld) {
    if (p.leg !== undefined) o = p.foot ? f.walkOld.fy[p.leg] : f.walkOld.dy[p.leg];
    else if (p.head) o = f.walkOld.head;
  }
  return o + (n - o) * f.blend;
}

function createPoseClock(mode) {
  const m = mode || "SPIN";
  return { mode: m, from: null, fromMode: m, fade: 1, last: null, phase: { [m]: 0 } };
}

// Advance the clock and ease toward the incoming mode. Each mode keeps its own
// phase, so returning to one resumes its cycle; a switch starts at blend 0
// holding the pose actually on screen (the last blended result), then settles
// over POSE_FADE - so interrupting an in-flight crossfade does not teleport.
// Per-frame dt comes from the caller's clamped delta.
function stepPose(clock, mode, dt) {
  const m = mode || "SPIN";
  clock.phase[m] = (clock.phase[m] || 0) + dt;
  if (m !== clock.mode) {
    clock.from = clock.last || idlePose(clock.mode, clock.phase[clock.mode] || 0);
    clock.fromMode = clock.mode;
    clock.fromT = clock.phase[clock.mode] || 0;
    clock.mode = m;
    clock.fade = 0;
  } else if (clock.fade < 1) {
    clock.fade = Math.min(1, clock.fade + dt / POSE_FADE);
  }
  const next = idlePose(m, clock.phase[m]);
  const u = clock.fade, e = u * u * (3 - 2 * u);
  const from = clock.from || next;
  const pose = {
    t: clock.phase[m],
    fromT: clock.fromT || 0,
    mode: m,
    fromMode: clock.fromMode,
    blend: u,
    ph: from.ph + (next.ph - from.ph) * e,
    xOff: from.xOff + (next.xOff - from.xOff) * e,
    yOff: from.yOff + (next.yOff - from.yOff) * e,
    zoom: from.zoom + (next.zoom - from.zoom) * e,
  };
  clock.last = pose;
  return pose;
}

// ---------- settings: categories, sliders, toggles ----------
const setOverlay = document.getElementById("setOverlay");
const setTabsEl = document.getElementById("setTabs");
const setPanelsEl = document.getElementById("setPanels");
const fpsEl = document.getElementById("fps");
const glowEl = document.getElementById("cursorGlow");
let fpsFrames = 0, fpsT = performance.now();
let cgx = innerWidth / 2, cgy = innerHeight / 2, cgtx = cgx, cgty = cgy;

const MOTIONS = ["SPIN", "WAVE", "WALK", "SCUTTLE", "TUMBLE", "ORBIT", "BREATH"];
const MOTION_DESC = {
  SPIN: "classic cruise around the vertical axis",
  WAVE: "jelly undulation rippling along the body",
  WALK: "sewer-treadmill strut: diagonal-gait leg pumps, body bob, in place",
  SCUTTLE: "nervous little hops with a body lean",
  TUMBLE: "slow full-body somersault",
  ORBIT: "lazy lissajous drift around the screen",
  BREATH: "slow looming in and out",
};
const RAMPS_LIST = ["MINIMAL", "CLASSIC", "GLYPH", "BLOCKS"];
const RENDER_MODES = ["POINTS", "POLYGON"];
const RENDER_MODE_DESC = {
  POINTS: "shaded point cloud - the classic slop",
  POLYGON: "wireframe mesh - the rat drawn as polygon edges",
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function sliderRow(label, min, max, step, get, set, fmt) {
  const row = el("div", "srow");
  const top = el("div", "srowtop");
  top.append(el("span", "slabel", label));
  const val = el("span", "sval", fmt(get()));
  top.append(val);
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(get());
  input.addEventListener("input", () => {
    set(parseFloat(input.value));
    val.textContent = fmt(get());
  });
  row.append(top, input);
  return row;
}
function toggleRow(label, get, set) {
  const row = el("div", "trow");
  row.append(el("span", "slabel", label));
  const btn = el("button", "tab tgl");
  btn.type = "button";
  const sync = () => {
    btn.textContent = "[ " + (get() ? "ON" : "OFF") + " ]";
    btn.classList.toggle("active", get());
  };
  btn.addEventListener("click", () => { set(!get()); sync(); });
  sync();
  row.append(btn);
  return row;
}
function renderOptions(container, values, cur, onPick, descEl, descMap) {
  container.innerHTML = "";
  values.forEach((name) => {
    const b = el("button", "tab" + (cur() === name ? " active" : ""), "[ " + name + " ]");
    b.type = "button";
    if (descEl) {
      b.addEventListener("mouseenter", () => { descEl.textContent = descMap[name]; });
      b.addEventListener("mouseleave", () => { descEl.textContent = descMap[cur()]; });
    }
    b.addEventListener("click", () => {
      onPick(name);
      renderOptions(container, values, cur, onPick, descEl, descMap);
      if (descEl) descEl.textContent = descMap[name];
    });
    container.appendChild(b);
  });
  if (descEl) descEl.textContent = descMap[cur()];
}

// ---------- pixel-dot cursor trail ----------
const cursorFxEl = document.getElementById("cursorFx");
const cursorDots = [];
const trail = []; // breadcrumb history: {x, y, t} - dots pin to past positions, no springing
(function buildCursorDots() {
  for (let i = 0; i < 12; i++) {
    const node = el("div", "cdot");
    const s = Math.max(2, 7 - Math.round(i * 0.5));
    node.style.width = s + "px";
    node.style.height = s + "px";
    cursorFxEl.appendChild(node);
    cursorDots.push({
      node,
      ph: Math.random() * Math.PI * 2,
      baseOp: Math.max(0.12, 0.95 - i * 0.07),
    });
  }
})();
const CURSORS = ["PIXEL DOTS", "PIXEL SCATTER", "GLOW", "OFF"];
const scatterDots = [];
(function buildScatterDots() {
  for (let i = 0; i < 24; i++) {
    const node = el("div", "cdot");
    const s = i % 3 === 0 ? 3 : 2;
    node.style.width = s + "px";
    node.style.height = s + "px";
    cursorFxEl.appendChild(node);
    scatterDots.push({ node, ph: Math.random() * Math.PI * 2 });
  }
})();
function applyCursorMode() {
  glowEl.style.display = state.cursor === "GLOW" ? "" : "none";
  cursorFxEl.style.display =
    state.cursor === "PIXEL DOTS" || state.cursor === "PIXEL SCATTER" ? "" : "none";
  // park unused pools until the active mode drives them again
  cursorDots.concat(scatterDots).forEach((d) => { d.node.style.opacity = "0"; });
}

const ENTRANCES = ["MATERIALIZE", "RAIN", "POP", "NONE"];
const ENTRANCE_DESC = {
  MATERIALIZE: "pixels assemble out of the static, whisker by whisker",
  RAIN: "the rat rains in from above, every point staggered",
  POP: "scale-up with a springy overshoot",
  NONE: "no ceremony - straight to business",
};
const BGS = ["CLASSIC", "PIXEL GRID", "STARFIELD", "PIXEL RAIN", "FALL LEAVES"];
const BG_CLASSES = {
  "PIXEL GRID": "bg-grid",
  STARFIELD: "bg-stars",
  "PIXEL RAIN": "bg-rain",
  "FALL LEAVES": "bg-fall",
};

const SEASONS = ["NONE", "SPRING", "SUMMER", "FALL", "WINTER"];
// Season preview: AUTO follows the calendar, the other two force a skin in
// any month so the other seasonal mode stays viewable year round.
const SEASON_PREVIEWS = ["AUTO", "HALLOWEEN", "CHRISTMAS"];
const SEASON_PREVIEW_DESC = {
  AUTO: "the calendar decides - Halloween in October, Christmas in December",
  HALLOWEEN: "force the Halloween skin in any month: pumpkin head, orange sky",
  CHRISTMAS: "force the Christmas skin in any month: pine palette, red glyphs",
};
const SEASON_DESC = {
  NONE: "Use automatic season detection",
  SPRING: "Spring - Woodland + Evergreen packs",
  SUMMER: "Summer - Woodland + Evergreen packs",
  FALL: "Fall - Autumn + Evergreen packs",
  WINTER: "Winter - Evergreen pack only",
};
function applyBg() {
  Object.values(BG_CLASSES).forEach((c) => document.body.classList.remove(c));
  if (BG_CLASSES[state.bg]) document.body.classList.add(BG_CLASSES[state.bg]);
}

// ---------- builder preview: pixel-dot rat silhouette (no spin) ----------
// polygon-mode scratch for the mini preview: projected cell + rotated normal per mesh point
let pvcol = new Int32Array(0), pvrow = new Int32Array(0), pvz = new Float32Array(0);
let pvnx = new Float32Array(0), pvny = new Float32Array(0), pvnz = new Float32Array(0);
let previewRot = 0;
let previewAutoSpin = false;
let previewSpinT = 0;
let previewZoom = 1; // I02: wheel-zoom level for the interactive previews
let previewZoomTarget = 1; // PR1-10: eased toward by the preview loop when smooth zoom is on
let zoomDemoT = 0; // PR1-10: phase of the PREFERENCES-tab zoom-speed demo
let zoomDemoOn = false; // PR1-10: demo re-armed whenever the PREFERENCES tab renders
function drawRatPreview() {
  drawPreviewTo(document.getElementById("ratPreview"));
  drawPreviewTo(document.getElementById("setPreview"));
}
function updatePreviewSpin(dt) {
  if (previewAutoSpin) {
    previewSpinT += dt;
    // PR1-3: Use the configured spin speed from state
    previewRot = previewSpinT * state.spin;
  }
}

// ---------- mini preview animation loop ----------
// The mini preview is the single visual feedback while Settings is open:
// - every tab: optional auto-spin rotation
// - ANIMATION tab: previews the selected idle motion
// - ANIMATION + STYLE tabs: replays the selected entrance effect
// - RAT tab: rotation only (sculpting preview)
let previewEntT = -1;   // entrance preview start time; -1 = idle
let previewEntNext = 0; // when to auto-replay the entrance next
let previewNow = 0;     // shared clock for the motion previews
// idle-motion pose, stepped by previewLoop with the same clock/pose helpers as
// the stage (main.js); lazily created once those helpers are loaded
let previewPoseClock = null;
let previewPoseNow = null;
function previewPose(motion) {
  const mode = motion || "SPIN";
  if (!previewPoseClock) previewPoseClock = createPoseClock(mode);
  if (!previewPoseNow || previewPoseNow.mode !== mode) {
    previewPoseNow = stepPose(previewPoseClock, mode, 0);
  }
  return previewPoseNow;
}
function replayPreviewEntrance() {
  previewEntT = performance.now();
  previewEntNext = 0;
}
function previewEntValue(now) {
  if (state.entrance === "NONE") return 1;
  if (!setOverlay.classList.contains("show")) return 1;
  // PR1-4: Only show entrance animation on ANIMATION or STYLE tabs
  if (curTab !== "ANIMATION" && curTab !== "STYLE") return 1;
  if (previewEntT < 0) return 1;
  const ent = Math.min(1, (now - previewEntT) / 1400);
  if (ent >= 1) { previewEntT = -1; return 1; }
  return ent;
}
function previewLoop(now) {
  const dt = Math.min(0.05, (now - (previewLoop.last || now)) / 1000);
  previewLoop.last = now;
  updatePreviewSpin(dt);
  previewNow = now;
  const setShown = setOverlay.classList.contains("show");
  const createShown = document.getElementById("createOverlay")?.classList.contains("show");
  // advance the shared idle pose once per tick; the canvas redraws below just
  // read it, so the two preview canvases cannot double-step the clock
  const previewMotion = setShown && curTab === "ANIMATION" ? state.motion : "SPIN";
  if (!previewPoseClock) previewPoseClock = createPoseClock(previewMotion);
  previewPoseNow = stepPose(previewPoseClock, previewMotion, dt);
  // only redraw when something actually animates; static draws are
  // triggered by the tab/slider/palette handlers
  const entAnimating = setShown ? previewEntValue(now) < 1 : false;
  const motionAnimating = setShown && curTab === "ANIMATION" &&
    (state.motion !== "SPIN" || previewPoseNow.blend < 1);
  // PR1-6: background effects animate continuously on the STYLE tab
  const effBg = state.halloween ? "HALLOWEEN" : state.bg;
  const bgAnimating = setShown && curTab === "STYLE" &&
    (effBg === "STARFIELD" || effBg === "PIXEL RAIN" || effBg === "FALL LEAVES" || effBg === "HALLOWEEN");
  // PR1-6: the falling-leaves preview animates on the STYLE tab too
  const leavesAnimating = setShown && curTab === "STYLE" && state.leafEnabled && state.leafAnimation !== "NONE";
  // PR1-10: on the PREFERENCES tab the mini preview demonstrates the
  // configured zoom speed by breathing between 0.72x and 1.57x (only
  // while smooth zoom is on; any manual wheel input cancels the demo).
  const zoomDemoActive = zoomDemoOn && setShown && curTab === "PREFERENCES" && state.smoothZoom;
  if (zoomDemoActive) {
    zoomDemoT += dt * state.zoomSpeed * 1.5;
    previewZoomTarget = 1.145 + 0.425 * Math.sin(zoomDemoT);
  }
  // PR1-10: with smooth zoom on, wheel targets ease in at the same rate
  // as the main renderer; the loop keeps redrawing until the zoom lands.
  let zoomAnimating = false;
  if ((setShown || createShown) && state.smoothZoom && Math.abs(previewZoomTarget - previewZoom) > 0.0004) {
    previewZoom += (previewZoomTarget - previewZoom) * Math.min(1, dt * 6 * state.zoomSpeed);
    zoomAnimating = true;
  }
  if ((setShown || createShown) && (previewAutoSpin || entAnimating || motionAnimating || bgAnimating || leavesAnimating || zoomAnimating)) {
    drawRatPreview();
  }
  requestAnimationFrame(previewLoop);
}
requestAnimationFrame(previewLoop);
// PR1-6: deterministic pseudo-random positions for the preview background layers
function previewHash(n) {
  const x = Math.sin(n * 127.1) * 43758.5453;
  return x - Math.floor(x);
}
// PR1-6: canvas-drawn miniatures of the full-screen background effects so
// the STYLE tab preview shows what the main screen will look like. The
// full-screen effect itself is paused while Settings is open (PR1-5) -
// the mini preview is the live one until the window closes.
function drawPreviewBg(ctx, W, H, pal) {
  const t = previewNow / 1000;
  let bg = state.halloween ? "HALLOWEEN" : state.bg; // body.halloween overrides, like the CSS cascade
  if (bg === "PIXEL GRID") {
    ctx.globalAlpha = 0.18;
    ctx.strokeStyle = pal.mid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 12; x < W; x += 12) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
    for (let y = 12; y < H; y += 12) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
    ctx.stroke();
    ctx.globalAlpha = 1;
  } else if (bg === "STARFIELD") {
    for (let i = 0; i < 64; i++) {
      const layer = i < 40 ? 0 : 1;
      const sp = layer === 0 ? 5 : 9;                 // slow drift, like bgStars
      const y = (previewHash(i + 99) * H + t * sp) % H;
      const x = previewHash(i) * W;
      const tw = 0.25 + 0.75 * Math.abs(Math.sin(t * 1.4 + i * 2.1)); // twinkle
      ctx.globalAlpha = tw * (layer === 0 ? 0.8 : 0.5);
      ctx.fillStyle = pal.fg;
      const sz = layer === 0 ? 2 : 1;
      ctx.fillRect(x, y, sz, sz);
    }
    ctx.globalAlpha = 1;
  } else if (bg === "PIXEL RAIN") {
    for (let i = 0; i < 34; i++) {
      const sp = 26 + previewHash(i + 7) * 34;
      const len = 4 + Math.floor(previewHash(i + 31) * 5);
      const y = (previewHash(i + 55) * (H + len) + t * sp) % (H + len) - len;
      const x = Math.floor(previewHash(i) * W);
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = pal.mid;
      ctx.fillRect(x, y, 1, len);
    }
    ctx.globalAlpha = 1;
  } else if (bg === "FALL LEAVES") {
    const leafCols = ["#c96a2a", "#a83b28", "#d9a441"]; // same tints as body.bg-fall
    for (let i = 0; i < 24; i++) {
      const layer = i % 3;
      const sp = 9 + layer * 6 + previewHash(i) * 5;
      const y = (previewHash(i + 41) * (H + 4) + t * sp) % (H + 4) - 4;
      const x = ((previewHash(i + 13) * W + 12 * Math.sin(t * 0.8 + i * 1.9)) % W + W) % W;
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = leafCols[layer];
      const sz = layer === 2 ? 2 : 3;
      ctx.fillRect(x, y, sz, sz);
    }
    ctx.globalAlpha = 1;
  } else if (bg === "HALLOWEEN") {
    // moon + purple/orange sparkles, like body.halloween
    ctx.globalAlpha = 0.25;
    ctx.fillStyle = "#d2b4ff";
    ctx.beginPath();
    ctx.arc(W * 0.8, H * 0.22, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = "#f4e7c8";
    ctx.beginPath();
    ctx.arc(W * 0.8, H * 0.22, 9, 0, Math.PI * 2);
    ctx.fill();
    const sparkCols = ["rgba(148, 90, 220, 0.7)", "rgba(255, 120, 40, 0.55)"];
    for (let i = 0; i < 40; i++) {
      const x = previewHash(i + 5) * W;
      const y = (previewHash(i + 77) * H + t * 3) % H;
      ctx.globalAlpha = 0.5 + 0.5 * Math.abs(Math.sin(t + i));
      ctx.fillStyle = sparkCols[i % 2];
      ctx.fillRect(x, y, 1, 1);
    }
    ctx.globalAlpha = 1;
  }
}
// PR1-6: cached species list for the per-frame leaf preview; reset by applyLeafSettings
let previewLeavesCache = null;

// PR1-6: miniature of the falling-leaves system - count, species colors,
// size, speed and animation style all follow the live STYLE tab settings.
// The main screen's leaves are paused while Settings is open (PR1-5).
function drawPreviewLeaves(ctx, W, H) {
  if (!state.leafEnabled) return;
  if (typeof leavesAllowed === "function" && !leavesAllowed()) return; // winter rests
  if (typeof getActiveLeaves !== "function") return; // leaves.js not loaded yet
  // cache the species list; applyLeafSettings invalidates it on leaf changes
  const leaves = previewLeavesCache || (previewLeavesCache = getActiveLeaves());
  if (!leaves.length) return;
  const t = previewNow / 1000;
  const anim = state.leafAnimation || "GENTLE";
  const count = state.leafCount || 15;
  const dur = Math.max(1, state.leafSpeed || 8); // seconds per full fall, like the CSS
  for (let i = 0; i < count; i++) {
    const leaf = leaves[i % leaves.length];
    const colors = leaf.colors;
    const color = colors[Math.floor(previewHash(i + 2) * colors.length)];
    // main leaves run 12-28px on a full screen; scale down for the miniature
    const size = Math.max(2, Math.round(((state.leafSize || 16) * 0.3) * (0.8 + previewHash(i + 3) * 0.5)));
    if (anim === "NONE") {
      ctx.globalAlpha = 0.7; // static scatter, like animation: none
      ctx.fillStyle = color;
      ctx.fillRect(previewHash(i) * (W - size), previewHash(i + 21) * (H - size), size, size);
      continue;
    }
    const d = Math.max(1, dur * (0.8 + previewHash(i + 5) * 0.4)); // per-leaf jitter, like the DOM leaves
    const phase = (t / d + previewHash(i + 9)) % 1;                // negative-delay equivalent: start mid-fall
    const y = phase * (H + 2 * size) - size;
    // sway/rotation profiles mirror the leaf keyframes: GENTLE is subtle,
    // SWAY is wide, DRIFT is wild with big rotations
    let amp = 0, rot = 0;
    if (anim === "GENTLE") { amp = 0.012 * W; rot = 8 * Math.sin(phase * Math.PI * 2); }
    else if (anim === "SWAY") { amp = 0.04 * W; rot = 15 * Math.sin(phase * Math.PI * 2); }
    else { amp = 0.06 * W; rot = 120 * Math.sin(phase * Math.PI * 2 + previewHash(i) * 2); }
    const x = previewHash(i) * W + amp * Math.sin(phase * Math.PI * 2 + previewHash(i + 7) * 2);
    // fade in/out like the keyframe opacity curve (0 -> 0.7 -> 0)
    const a = phase < 0.08 ? (phase / 0.08) * 0.7 : phase > 0.92 ? ((1 - phase) / 0.08) * 0.7 : 0.7;
    ctx.save();
    ctx.translate(x + size / 2, y + size / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.fillRect(-size / 2, -size / 2, size, size);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}
function drawPreviewTo(cv) {
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const pal = curPalObj || PALETTES[0];
  const palCols = [pal.dim, pal.mid, pal.fg, pal.bright];
  // PR1-6/PR1-8: the mini preview is a miniature of the main screen: a
  // coarse character grid where every occupied cell is drawn as the real
  // ramp glyph in its palette shade, with the background effect behind it.
  // The cell size follows the render resolution so the preview shows the
  // same detail scale as the main screen.
  const res = state.resolution || 1;
  const cellW = 6 / res, cellH = 10 / res; // char cell - same 0.6 aspect as the main screen
  const gcols = Math.floor(W / cellW);
  const grows = Math.floor(H / cellH);
  drawPreviewBg(ctx, W, H, pal);
  drawPreviewLeaves(ctx, W, H);
  const depth = new Float32Array(gcols * grows).fill(-1e9);
  const shade = new Float32Array(gcols * grows);
  const carve = new Uint8Array(gcols * grows); // 1 = carved-face cell (drawn negative)
  const hat = new Uint8Array(gcols * grows);   // 1 = hat fur, 2 = hat cap
  const theta = previewRot;
  let scale = previewZoom; // let: motion/entrance previews rescale this below
  // per-tab preview behaviour: each tab previews only the aspects it controls
  const motion = setOverlay.classList.contains("show") && curTab === "ANIMATION" ? state.motion : null;
  const ent = previewEntValue(previewNow);
  // shared idle pose: same offsets/frequencies as the stage, and a direct
  // redraw only syncs a pending mode change (dt 0), it does not advance time
  const pose = previewPose(motion);
  let ph = 0.14 + pose.ph, xOff = pose.xOff, yOff = pose.yOff;
  scale *= pose.zoom;
  if (ent < 1 && state.entrance === "POP") {
    const c1 = 1.70158, c3 = c1 + 1, u = ent - 1;
    scale *= 1 + c3 * u * u * u + c1 * u * u;
  }
  const cy2 = Math.cos(theta), sy2 = Math.sin(theta);
  const cp2 = Math.cos(ph), sp2 = Math.sin(ph);
  // project onto the character grid exactly like the main screen:
  // columns get scale*CHAR_ASPECT, rows get scale
  // Only a build with the santa hat re-frames in both axes; every other build
  // keeps the original width-only fit so off-season previews are unchanged.
  let sceneCy = 0;
  if (sceneHasHat) {
    const sceneH = Math.max(3.2, sceneYMax - sceneYMin);
    sceneCy = (sceneYMax + sceneYMin) / 2;
    scale *= Math.min((grows * 0.9) / sceneH, gcols * 0.9 / (9 * CHAR_ASPECT));
  } else {
    scale = (gcols * 0.9 * scale) / (9 * CHAR_ASPECT);
  }
  // POLYGON mode draws the wireframe mesh instead of the shaded point cloud
  const polygon = state.renderMode === "POLYGON";
  const cloud = polygon ? mpts : pts;
  const idle = idleFramePose(pose);
  if (polygon && pvcol.length < cloud.length) {
    pvcol = new Int32Array(cloud.length); pvrow = new Int32Array(cloud.length);
    pvz = new Float32Array(cloud.length);
    pvnx = new Float32Array(cloud.length); pvny = new Float32Array(cloud.length); pvnz = new Float32Array(cloud.length);
  }
  for (let i = 0; i < cloud.length; i++) {
    const p = cloud[i];
    if (polygon) pvcol[i] = -1; // stale projections must not draw
    if (ent < 1 && state.entrance === "MATERIALIZE" && p.b > ent) continue;
    const x0 = idle && p.leg !== undefined ? p.x + idlePointX(idle, p) : p.x;
    const x1 = x0 * cy2 + p.z * sy2;
    const z1 = -x0 * sy2 + p.z * cy2;
    let y2 = p.y * cp2 - z1 * sp2;
    const z2 = p.y * sp2 + z1 * cp2;
    if (idle && (idle.waveNew || idle.waveOld || p.leg !== undefined || p.head)) {
      y2 += idlePointDy(idle, p, x1, z1);
    }
    if (ent < 1 && state.entrance === "RAIN") {
      const ep = Math.min(1, Math.max(0, (ent - p.b * 0.4) / 0.6));
      y2 += (1 - ep) * (1 - ep) * 3.6;
    }
    const c2 = Math.round(gcols / 2 + (x1 + xOff) * scale * CHAR_ASPECT);
    if (c2 < 0 || c2 >= gcols) continue;
    const r2 = Math.round(grows / 2 - (y2 - sceneCy + yOff) * scale);
    if (r2 < 0 || r2 >= grows) continue;
    if (polygon) {
      // stash the projection + rotated normal; edges are drawn below
      pvcol[i] = c2; pvrow[i] = r2; pvz[i] = z2;
      const nx1 = p.nx * cy2 + p.nz * sy2;
      const nz1 = -p.nx * sy2 + p.nz * cy2;
      pvnx[i] = nx1; pvny[i] = p.ny * cp2 - nz1 * sp2; pvnz[i] = p.ny * sp2 + nz1 * cp2;
      continue;
    }
    const idx = r2 * gcols + c2;
    if (z2 <= depth[idx]) continue;
    depth[idx] = z2;
    let s;
    if (p.f !== undefined) {
      s = p.f;
    } else {
      const nx1 = p.nx * cy2 + p.nz * sy2;
      const nz1 = -p.nx * sy2 + p.nz * cy2;
      const ny2 = p.ny * cp2 - nz1 * sp2;
      const nz2 = p.ny * sp2 + nz1 * cp2;
      s = 0.5 + 0.5 * (nx1 * LIGHT[0] + ny2 * LIGHT[1] + nz2 * LIGHT[2]);
      // cap cells keep the same brightness floor as the stage
      if (p.part === "CAP") s = 0.62 + 0.38 * s;
    }
    shade[idx] = Math.max(0.05, Math.min(1, s));
    carve[idx] = p.carve ? 1 : 0;
    hat[idx] = hatId(p.part);
  }
  // POLYGON: draw the mesh edges into the cell grid, z-buffered per cell
  if (polygon) {
    for (let e = 0; e < medges.length; e += 2) {
      const ia = medges[e], ib = medges[e + 1];
      const x0 = pvcol[ia], y0 = pvrow[ia], x1 = pvcol[ib], y1 = pvrow[ib];
      if (x0 < 0 || x1 < 0) continue;
      const z0 = pvz[ia], z1 = pvz[ib];
      const fa = cloud[ia].f, fb = cloud[ib].f;
      const ca = cloud[ia].carve, cb = cloud[ib].carve;
      const pa = cloud[ia].part, pb = cloud[ib].part;
      const hatCell = pa === pb ? hatId(pa) : 0;
      const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
      const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
      const steps = Math.max(dx, dy) || 1;
      let err = dx - dy, x = x0, y = y0;
      for (let k = 0; k <= steps; k++) {
        const z = z0 + (z1 - z0) * (k / steps);
        const idx = y * gcols + x;
        if (z > depth[idx]) {
          depth[idx] = z;
          let s;
          if (fa !== undefined && fb !== undefined) {
            s = (fa + fb) * 0.5;
          } else {
            const d = ((pvnx[ia] + pvnx[ib]) * 0.5) * LIGHT[0] +
                      ((pvny[ia] + pvny[ib]) * 0.5) * LIGHT[1] +
                      ((pvnz[ia] + pvnz[ib]) * 0.5) * LIGHT[2];
            s = 0.5 + 0.5 * d;
            if (pa === "CAP" && pb === "CAP") s = 0.62 + 0.38 * s;
          }
          shade[idx] = Math.max(0.05, Math.min(1, s));
          carve[idx] = ca && cb ? 1 : 0;
          hat[idx] = hatCell;
        }
        if (k === steps) break;
        const e2 = 2 * err;
        if (e2 > -dy) { err -= dy; x += sx; }
        if (e2 < dx) { err += dx; y += sy; }
      }
    }
  }
  ctx.font = cellH + "px monospace";
  ctx.textBaseline = "top";
  for (let r2 = 0; r2 < grows; r2++) {
    for (let c2 = 0; c2 < gcols; c2++) {
      const idx = r2 * gcols + c2;
      if (depth[idx] <= -1e8) continue;
      // PR1-8: pass each cell's shade through the selected character ramp;
      // cells that land on the ramp's space char are left undrawn, mirroring
      // the main renderer (MINIMAL hides shades < ~0.16, GLYPH hides none).
      const ch = shadeChar(shade[idx]);
      if (ch === " ") continue;
      if (carve[idx]) {
        // carved face renders in negative color: bright cell, dark glyph
        ctx.fillStyle = pal.bright;
        ctx.fillRect(c2 * cellW, r2 * cellH, cellW, cellH);
        ctx.fillStyle = pal.deep;
      } else if (hat[idx]) {
        // match the stage's .hatfur / .hatcap palette tokens, with the same
        // fallbacks every non-holiday palette relies on
        ctx.fillStyle = hat[idx] === 2 ? (pal.hatCap || pal.fg) : (pal.hatFur || pal.bright);
      } else {
        const ci = Math.min(3, Math.max(0, Math.round(shade[idx] * 3)));
        ctx.fillStyle = palCols[ci];
      }
      ctx.fillText(ch, c2 * cellW, r2 * cellH);
    }
  }
}

const PALETTES = [
  { name: "PHOSPHOR", fg: "#8effa5", bright: "#b6ffc6", mid: "#6fdc8b", dim: "#5da873", border: "#2f7a4b", panel: "#071009", deep: "#06120b", bg0: "#0d1a12", bg1: "#050807", glow: "rgba(70, 255, 130, 0.45)" },
  { name: "AMBER", fg: "#ffc46e", bright: "#ffe3ab", mid: "#d9a355", dim: "#a87a45", border: "#8a6428", panel: "#140d04", deep: "#120b04", bg0: "#1c1305", bg1: "#0a0603", glow: "rgba(255, 190, 90, 0.4)" },
  { name: "ICE", fg: "#9fdcff", bright: "#d8f2ff", mid: "#74b5da", dim: "#5585a3", border: "#33627f", panel: "#04101a", deep: "#030d15", bg0: "#081a26", bg1: "#040a10", glow: "rgba(120, 210, 255, 0.4)" },
  { name: "VAPOR", fg: "#ff9ad5", bright: "#ffd4f2", mid: "#d874b5", dim: "#a05a8c", border: "#964a88", panel: "#150618", deep: "#120416", bg0: "#1e0a24", bg1: "#0b0410", glow: "rgba(255, 150, 220, 0.4)" },
  { name: "BLOOD", fg: "#ff8f8f", bright: "#ffd0d0", mid: "#d87070", dim: "#a86060", border: "#963a3a", panel: "#150404", deep: "#110303", bg0: "#1e0808", bg1: "#0a0303", glow: "rgba(255, 120, 120, 0.4)" },
  { name: "MONO", fg: "#e8e8e8", bright: "#ffffff", mid: "#b3b3b3", dim: "#808080", border: "#7c7c7c", panel: "#0e0e0e", deep: "#0b0b0b", bg0: "#151515", bg1: "#060606", glow: "rgba(230, 230, 230, 0.35)" },
  { name: "HALLOWEEN", fg: "#ff9a3c", bright: "#ffd9a0", mid: "#d97b2a", dim: "#b07030", border: "#6d3fa0", panel: "#140a04", deep: "#0e0803", bg0: "#1a0e05", bg1: "#0a0503", glow: "rgba(255, 150, 50, 0.45)" },
  // v7: Frozen Pine. hatCap / hatFur are hat-only tokens - a palette without
  // them falls back to fg for the cap and bright for the fur.
  { name: "CHRISTMAS", fg: "#e8483f", bright: "#ffe9c9", mid: "#cf5b52", dim: "#b06f67", border: "#2f6b6b", panel: "#071210", deep: "#030a0a", bg0: "#0a1a1c", bg1: "#030a0c", glow: "rgba(150, 220, 255, 0.34)", hatCap: "#c81027", hatFur: "#eef6ff" },
];

function swatchBg(p) {
  return "linear-gradient(90deg, " + p.bright + " 0 25%, " + p.fg + " 25% 50%, " +
    p.mid + " 50% 75%, " + p.dim + " 75% 100%)";
}
let curPalObj = null;
let prevFestivePalette = null;
function applyPalette(p) {
  curPalObj = p;
  const r = document.documentElement.style;
  r.setProperty("--fg", p.fg);
  r.setProperty("--fg-bright", p.bright);
  r.setProperty("--fg-mid", p.mid);
  r.setProperty("--fg-dim", p.dim);
  r.setProperty("--border", p.border);
  r.setProperty("--panel", p.panel);
  r.setProperty("--deep", p.deep);
  r.setProperty("--bg0", p.bg0);
  r.setProperty("--bg1", p.bg1);
  r.setProperty("--glow", p.glow);
  // hat-only tokens, with a fallback so no other palette has to declare them
  r.setProperty("--fg-hat-fur", p.hatFur || p.bright);
  r.setProperty("--fg-hat-cap", p.hatCap || p.fg);
  // keep the log's dot-matrix readout in step with the new palette
  drawVerSegs(0, verAnim);
  drawChevrons();
  // the wind glyph tint is resolved from the palette here, once per change
  if (typeof windPaletteChanged === "function") windPaletteChanged();
}
// Applying a season: festiveSeason() itself lives in state.js, next to the
// date gates, so the rat, the maze and the snow all resolve it the same way.
const isFestivePalette = (name) => name === "HALLOWEEN" || name === "CHRISTMAS";
function applyFestive() {
  const season = festiveSeason();
  document.body.classList.toggle("halloween", season === "HALLOWEEN");
  document.body.classList.toggle("christmas", season === "CHRISTMAS");
  // Snow answers the same resolver: any season change mounts or clears the
  // layer here, so the December toggle and the season preview both work live.
  if (typeof applySnowSettings === "function") applySnowSettings();
  // Wind rides the same resolver: it mounts and clears beside the snow.
  if (typeof applyWindSettings === "function") applyWindSettings();
  if (season) {
    if (!isFestivePalette(state.palette)) prevFestivePalette = state.palette;
    state.palette = season;
  } else if (isFestivePalette(state.palette)) {
    state.palette = prevFestivePalette || "PHOSPHOR";
  }
  applyPalette(PALETTES.find((p) => p.name === state.palette) || PALETTES[0]);
}
function renderRamps(container) {
  container.innerHTML = "";
  RAMPS_LIST.forEach((name) => {
    const b = el("button", "tab" + (state.ramp === name ? " active" : ""), "[ " + name + " ]");
    b.type = "button";
    b.addEventListener("click", () => {
      state.ramp = name;
      ramp = RAMPS[name];
      saveState();
      renderRamps(container);
      // PR1-8: re-shade the mini preview through the new ramp immediately
      drawRatPreview();
    });
    container.appendChild(b);
  });
  // PR1-8: live legend of the selected ramp - space (the "empty" cell)
  // is shown as a centered dot so the hidden shades are visible.
  const legend = el("div", "palname",
    "RAMP CHARS [ " + ramp.split("").map((c) => (c === " " ? "\u00B7" : c)).join("") + " ]");
  container.appendChild(legend);
}
function renderMotions(container, descEl) {
  container.innerHTML = "";
  MOTIONS.forEach((name) => {
    const b = el("button", "tab" + (state.motion === name ? " active" : ""), "[ " + name + " ]");
    b.type = "button";
    b.addEventListener("mouseenter", () => { descEl.textContent = MOTION_DESC[name]; });
    b.addEventListener("mouseleave", () => { descEl.textContent = MOTION_DESC[state.motion]; });
    b.addEventListener("click", () => {
      state.motion = name;
      motion = name;
      saveState();
      renderMotions(container, descEl);
      descEl.textContent = MOTION_DESC[name];
    });
    container.appendChild(b);
  });
  descEl.textContent = MOTION_DESC[state.motion];
}
function renderPalettes(container, nameEl) {
  container.innerHTML = "";
  PALETTES.filter((p) =>
    (p.name !== "HALLOWEEN" || isOctober || state.seasonPreview === "HALLOWEEN") &&
    (p.name !== "CHRISTMAS" || isDecember || state.seasonPreview === "CHRISTMAS")
  ).forEach((p) => {
    const b = el("button", "swatch" + (state.palette === p.name ? " active" : ""));
    b.type = "button";
    b.title = p.name;
    b.setAttribute("aria-label", p.name);
    b.style.background = swatchBg(p);
    b.addEventListener("click", () => {
      applyPalette(p);
      state.palette = p.name;
      saveState();
      renderPalettes(container, nameEl);
      nameEl.textContent = p.name;
      drawRatPreview(); // recolor the builder preview if visible
    });
    b.addEventListener("mouseenter", () => { nameEl.textContent = p.name; });
    b.addEventListener("mouseleave", () => { nameEl.textContent = state.palette; });
    container.appendChild(b);
  });
  nameEl.textContent = state.palette;
}
function renderRatSliders(container) {
  container.innerHTML = "";
  const fmt = (v) => v.toFixed(2) + "x";
  RAT_DEFS.forEach((d) => {
    container.appendChild(sliderRow(d.label, d.min, d.max, 0.01,
      () => state.rat[d.k],
      (v) => { state.rat[d.k] = v; buildRat(state.rat); drawRatPreview(); saveState(); },
      fmt));
  });
  // Add reset rat button (skip in the create overlay, which has its own footer reset)
  if (container.id !== "createSliders") {
    const resetRow = el("div", "srow");
    // PR1-16: Reset button gets red styling
    const resetBtn = el("button", "tab reset-btn", "[ RESET RAT ]");
    resetBtn.type = "button";
    resetBtn.addEventListener("click", () => {
      state.rat = JSON.parse(JSON.stringify(DEFAULTS.rat));
      buildRat(state.rat);
      drawRatPreview();
      saveState();
      renderRatSliders(container);
    });
    resetRow.append(resetBtn);
    container.appendChild(resetRow);
  }
}
function updateSculpt() {
  // while Settings is open at all, the main rat does not render:
  // the mini preview is the single source of visual feedback
  const open = setOverlay.classList.contains("show");
  document.getElementById("stage").style.visibility = open ? "hidden" : "";
  if (open) drawRatPreview();
}

// ---------- settings: category tabs + panels ----------
const SET_TABS = ["RAT", "ANIMATION", "STYLE", "PREFERENCES", "PERFORMANCE", "SHARE", "ABOUT"];
let curTab = "RAT";

function sectionHead(text) { return el("div", "shead", text); }
// Leaf type picker: a dropdown with the species grouped by pack
function leafSpeciesRow() {
  const row = el("div", "srow");
  const sel = document.createElement("select");
  sel.className = "asciiSelect";
  sel.title = "Leaf species (grouped by pack)";
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "AUTO (season packs)";
  sel.appendChild(auto);
  Object.keys(LEAF_PACKS).forEach((packName) => {
    const group = document.createElement("optgroup");
    group.label = packName;
    LEAF_PACKS[packName].forEach((def) => {
      const opt = document.createElement("option");
      opt.value = def.id;
      opt.textContent = def.name;
      group.appendChild(opt);
    });
    sel.appendChild(group);
  });
  sel.value = state.leafSpecies || "";
  sel.addEventListener("change", () => {
    state.leafSpecies = sel.value || null;
    applyLeafSettings();
    saveState();
  });
  row.append(sel);
  return row;
}
function renderSetTabs() {
  setTabsEl.innerHTML = "";
  setTabsEl.style.display = "flex";
  SET_TABS.forEach((name) => {
    const active = curTab === name;
    // [ ] braces are CSS overlays so tab width never changes on selection
    const b = el("button", "tab" + (active ? " active" : ""), name);
    b.type = "button";
    b.dataset.tab = name;
    b.addEventListener("click", () => {
      curTab = name;
      renderSettings();
      updateSculpt();
    });
    setTabsEl.appendChild(b);
  });
  // Add overflow dropdown
  const dropdown = el("button", "tab tabDropdown");
  dropdown.innerHTML = "\u25bc";
  dropdown.type = "button";
  dropdown.style.display = "none";
  dropdown.id = "tabDropdownBtn";
  dropdown.addEventListener("click", () => {
    let menu = document.querySelector(".tabDropdownMenu");
    if (menu) { menu.remove(); return; }
    const rect = dropdown.getBoundingClientRect();
    menu = el("div", "tabDropdownMenu");
    menu.style.cssText = "position:fixed;left:" + rect.left + "px;top:" + rect.bottom + "px;background:var(--panel);border:2px solid var(--border);z-index:100;min-width:120px;";
    SET_TABS.filter((name) => hiddenTabs().includes(name)).forEach((name) => {
      const active = curTab === name;
      const item = el("button", "tab" + (active ? " active" : ""), name);
      item.type = "button";
      item.addEventListener("click", () => {
        curTab = name;
        renderSettings();
        updateSculpt();
        menu.remove();
      });
      menu.appendChild(item);
    });
    document.body.appendChild(menu);
    // close on any click outside the menu
    setTimeout(() => {
      document.addEventListener("pointerdown", function closer(e) {
        if (!menu.contains(e.target) && e.target !== dropdown) {
          menu.remove();
          document.removeEventListener("pointerdown", closer);
        }
      });
    }, 0);
  });
  setTabsEl.appendChild(dropdown);
  // tabs were rebuilt: re-measure overflow for the new DOM
  // PR1-13: Check immediately to avoid momentary display of overflowed tabs
  checkTabOverflow();
  scheduleTabOverflowCheck();
}
function hiddenTabs() {
  const hidden = [];
  setTabsEl.querySelectorAll(".tab:not(.tabDropdown)").forEach((b) => {
    if (b.style.display === "none") hidden.push(b.dataset.tab);
  });
  return hidden;
}
function checkTabOverflow() {
  const container = setTabsEl;
  if (!container) return;
  const dropdown = container.querySelector(".tabDropdown");
  if (!dropdown) return;
  const tabs = Array.from(container.querySelectorAll(".tab:not(.tabDropdown)"));
  // reset, then hide tabs from the end until everything (incl. the dropdown btn) fits
  tabs.forEach((t) => { t.style.display = ""; });
  dropdown.style.display = "none";
  const fits = () => {
    let w = dropdown.offsetWidth + 4;
    tabs.forEach((t) => { if (t.style.display !== "none") w += t.offsetWidth + 2; });
    return w <= container.offsetWidth;
  };
  if (fits()) return;
  dropdown.style.display = "block";
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (fits()) break;
    tabs[i].style.display = "none";
  }
}

// Check overflow on resize and initial render
let tabOverflowCheck = null;
function scheduleTabOverflowCheck() {
  if (tabOverflowCheck) clearTimeout(tabOverflowCheck);
  tabOverflowCheck = setTimeout(checkTabOverflow, 50);
}
window.addEventListener("resize", scheduleTabOverflowCheck);
function shareLink(code) {
  // location.origin is "null" on file:// pages; build from the current URL instead
  return location.href.split(/[?#]/)[0] + "?rat=" + code;
}
function shareRow() {
  const row = el("div", "srow");
  // F06: short alphanumeric share code (?r=CODE); the legacy word code
  // is only a fallback if the share module hasn't loaded
  const code = window.encodeShareCode ? encodeShareCode() : ratCode();
  const link = window.generateShareURL ? generateShareURL() : shareLink(code);
  const top = el("div", "srowtop");
  top.append(el("span", "slabel", "SHARE YOUR SETUP"));
  // PR1-16: Copy button gets blue styling
  const btn = el("button", "tab copy-btn", "[ COPY LINK ]");
  btn.type = "button";
  btn.addEventListener("click", () => {
    try {
      navigator.clipboard.writeText(link);
      btn.textContent = "[ LINK COPIED ]";
    } catch (e) {
      btn.textContent = "[ " + code + " ]";
    }
    setTimeout(() => { btn.textContent = "[ COPY LINK ]"; }, 1400);
  });
  top.append(btn);
  row.append(top, el("div", "palname", code));
  // v2 share codes carry the full setup: rat body, animations, style, preferences
  row.append(el("div", "palname", "includes rat body, animations, style & preferences"));
  return row;
}
function renderSettings() {
  // PR1-10: leaving the PREFERENCES tab ends the zoom-speed demo and
  // resets the preview to its neutral 1x zoom level
  if (renderSettings.lastTab === "PREFERENCES" && curTab !== "PREFERENCES") {
    zoomDemoOn = false;
    previewZoom = previewZoomTarget = 1;
  }
  renderSettings.lastTab = curTab;
  renderSetTabs();
  setPanelsEl.innerHTML = "";
  const panel = el("div");
  if (curTab === "RAT") {
    // the mini preview lives in the modal header on every tab; no second canvas here
    panel.append(sectionHead("SCULPT YOUR RAT"));
    const sliders = el("div");
    panel.append(sliders);
    renderRatSliders(sliders);
    // PR1-11: Single Share button that navigates to Share tab
    const shareBtnRow = el("div", "srow");
    const shareBtn = el("button", "tab", "[ SHARE SETUP ]");
    shareBtn.type = "button";
    shareBtn.addEventListener("click", () => { curTab = "SHARE"; renderSettings(); });
    shareBtnRow.append(shareBtn);
    panel.append(shareBtnRow);
  } else if (curTab === "ANIMATION") {
    panel.append(sectionHead("IDLE MOTION"));
    const cm = el("div", "optrow"), dm = el("div", "palname");
    panel.append(cm, dm);
    renderMotions(cm, dm);
    panel.append(sectionHead("SPIN"));
    panel.append(sliderRow("SPIN SPEED", 0, 2, 0.05, () => state.spin,
      (v) => { state.spin = v; saveState(); }, (v) => Number(v).toFixed(2)));
    panel.append(toggleRow("MOMENTUM ON RELEASE", () => state.momentum,
      (v) => { state.momentum = v; saveState(); }));
    panel.append(sliderRow("GLIDE WINDOW", 0.2, 3, 0.1, () => state.glide,
      (v) => { state.glide = v; saveState(); }, (v) => Number(v).toFixed(1) + "s"));
  } else if (curTab === "STYLE") {
    // PR1-7: Rename Character Ramp to Rat Composition
    panel.append(sectionHead("RAT COMPOSITION"));
    const cr = el("div", "optrow");
    panel.append(cr);
    renderRamps(cr);
    // render mode: shaded point cloud vs polygon wireframe
    const rm = el("div", "optrow"), rmd = el("div", "palname");
    panel.append(rm, rmd);
    renderOptions(rm, RENDER_MODES, () => state.renderMode,
      (n) => { state.renderMode = n; saveState(); drawRatPreview(); }, rmd, RENDER_MODE_DESC);
    panel.append(sliderRow("RENDER RESOLUTION", 0.5, 2, 0.05, () => state.resolution,
      (v) => { state.resolution = v; setResolution(v); buildRat(state.rat); drawRatPreview(); saveState(); },
      (v) => Number(v).toFixed(2) + "x"));
    panel.append(sectionHead("ENTRANCE"));
    const ce = el("div", "optrow"), de = el("div", "palname");
    panel.append(ce, de);
    renderOptions(ce, ENTRANCES, () => state.entrance,
      (n) => { state.entrance = n; saveState(); replayPreviewEntrance(); }, de, ENTRANCE_DESC);
    // PR1-4: Trigger entrance animation when navigating to Style tab
    replayPreviewEntrance();
    panel.append(sectionHead("PALETTE"));
    const cp = el("div", "optrow"), np = el("div", "palname");
    panel.append(cp, np);
    renderPalettes(cp, np);
    panel.append(sectionHead("BACKGROUND"));
    const cb = el("div", "optrow");
    panel.append(cb);
    renderOptions(cb, BGS, () => state.bg,
      (n) => { state.bg = n; applyBg(); saveState(); }, null, null);

    // Falling leaves belong with the other background/style settings
    panel.append(sectionHead("FALLING LEAVES"));
    panel.append(toggleRow("ENABLE FALLING LEAVES", () => state.leafEnabled,
      (v) => { state.leafEnabled = v; applyLeafSettings(); saveState(); }));
    // Winter rests the leaf layer, so say why nothing falls instead of leaving
    // a toggle that looks broken
    if (typeof leavesAllowed === "function" && !leavesAllowed()) {
      panel.append(el("div", "palname",
        "WINTER SKY: SNOW INSTEAD - SET A SEASON OVERRIDE TO BRING LEAVES BACK"));
    }
    panel.append(sectionHead("LEAF TYPE"));
    panel.append(leafSpeciesRow());
    panel.append(sectionHead("LEAF ANIMATION"));
    const la = el("div", "optrow"), lda = el("div", "palname");
    panel.append(la, lda);
    renderOptions(la, LEAF_ANIMATIONS, () => state.leafAnimation,
      (n) => { state.leafAnimation = n; applyLeafSettings(); saveState(); }, lda, LEAF_ANIMATION_DESC);
    panel.append(sliderRow("LEAF SIZE", 8, 32, 1, () => state.leafSize,
      (v) => { state.leafSize = v; applyLeafSettings(); saveState(); }, (v) => v + "px"));
    panel.append(sliderRow("ANIMATION SPEED", 2, 20, 1, () => state.leafSpeed,
      (v) => { state.leafSpeed = v; applyLeafSettings(); saveState(); }, (v) => v + "s"));
    panel.append(sliderRow("LEAF COUNT", 5, 50, 1, () => state.leafCount,
      (v) => { state.leafCount = v; applyLeafSettings(); saveState(); }, (v) => v));
    panel.append(sectionHead("SEASON OVERRIDE"));
    const ls = el("div", "optrow"), lsd = el("div", "palname");
    panel.append(ls, lsd);
    renderOptions(ls, SEASONS, () => state.leafSeasonOverride || "NONE",
      (n) => { state.leafSeasonOverride = n === "NONE" ? null : n; applyLeafSettings(); saveState(); }, lsd, SEASON_DESC);

    // Snow is its own layer, but its switches belong with the other weather.
    panel.append(sectionHead("SNOWFLAKES"));
    panel.append(toggleRow("ENABLE SNOWFALL", () => state.snowEnabled,
      (v) => { state.snowEnabled = v; applySnowSettings(); saveState(); }));
    // Snow only falls in Christmas mode; say so instead of leaving three
    // controls that appear to do nothing out of season.
    if (typeof snowAllowed === "function" && !snowAllowed()) {
      panel.append(el("div", "palname", isDecember
        ? "CHRISTMAS MODE: SNOW FALLS - TURN CHRISTMAS MODE ON BELOW"
        : "CHRISTMAS MODE: SNOW FALLS - PREVIEW CHRISTMAS OR WAIT FOR DECEMBER"));
    }
    panel.append(sliderRow("SNOW AMOUNT", 5, 50, 1, () => state.snowAmount,
      (v) => { state.snowAmount = v; applySnowSettings(); saveState(); }, (v) => v));
    panel.append(sliderRow("SNOWFALL SPEED", 4, 20, 1, () => state.snowSpeed,
      (v) => { state.snowSpeed = v; applySnowSettings(); saveState(); }, (v) => v + "s"));

    // SEASONAL is always present: the preview is how you look at a season out
    // of its month, and the toggles are each month's own opt-out.
    panel.append(sectionHead("SEASONAL"));
    const sp = el("div", "optrow"), spd = el("div", "palname");
    panel.append(sp, spd);
    renderOptions(sp, SEASON_PREVIEWS, () => state.seasonPreview || "AUTO",
      (n) => {
        state.seasonPreview = n === "AUTO" ? null : n;
        applyFestive(); buildRat(state.rat); drawRatPreview(); saveState(); renderSettings();
      }, spd, SEASON_PREVIEW_DESC);
    if (isOctober) {
      panel.append(toggleRow("HALLOWEEN MODE", () => state.halloween,
        (v) => { state.halloween = v; applyFestive(); buildRat(state.rat); drawRatPreview(); saveState(); renderSettings(); }));
    }
    if (isDecember) {
      panel.append(toggleRow("CHRISTMAS MODE", () => state.christmas,
        (v) => { state.christmas = v; applyFestive(); buildRat(state.rat); drawRatPreview(); saveState(); renderSettings(); }));
    }
  } else if (curTab === "PREFERENCES") {
    // PR1-10: the zoom-speed demo runs only while PREFERENCES is the
    // active tab; re-arm it on every render so each visit starts fresh
    zoomDemoOn = state.smoothZoom;
    zoomDemoT = 0;
    panel.append(sectionHead("CURSOR"));
    const cc = el("div", "optrow");
    panel.append(cc);
    renderOptions(cc, CURSORS, () => state.cursor,
      (n) => { state.cursor = n; applyCursorMode(); saveState(); }, null, null);
    panel.append(sectionHead("ZOOM"));
    panel.append(toggleRow("SMOOTH ZOOM", () => state.smoothZoom,
      (v) => { state.smoothZoom = v; if (!v) zoom = zoomTarget; saveState(); }));
    panel.append(sliderRow("ZOOM SPEED", 0.25, 3, 0.05, () => state.zoomSpeed,
      (v) => { state.zoomSpeed = v; saveState(); }, (v) => Number(v).toFixed(2) + "x"));
  } else if (curTab === "SHARE") {
    panel.append(sectionHead("SHARE YOUR SETUP"));
    panel.append(shareRow());
  } else if (curTab === "ABOUT") {
    // PR1-12: Move Diagnostics to About tab
    panel.append(sectionHead("ABOUT ASCII RAT"));
    panel.append(el("div", "palname", "A 3D rat rendered as pure ASCII in your browser."));
    panel.append(sectionHead("DIAGNOSTICS"));
    const diag = el("div", "srow");
    diag.append(el("span", "slabel", "Version: v" + (state.setupDone ? "7.0.0" : "5.x.x")));
    diag.append(el("span", "sval", " | LocalStorage: " + (store.get(SAVE_KEY) ? "active" : "empty")));
    panel.append(diag);
  } else if (curTab === "PERFORMANCE") {
    panel.append(sectionHead("POINT DENSITY"));
    panel.append(sliderRow("DENSITY", 0.3, 2, 0.05, () => state.density,
      (v) => { state.density = v; buildRat(state.rat); drawRatPreview(); saveState(); },
      (v) => Number(v).toFixed(2) + "x"));
    panel.append(sectionHead("AUDIO"));
    // PR1-14: Chip-Tune SFX with speaker button
    const sfxRow = el("div", "srow");
    const sfxTop = el("div", "srowtop");
    sfxTop.append(el("span", "slabel", "CHIP-TUNE SFX"));
    
    // Toggle button
    const sfxToggle = el("button", "tab tgl");
    sfxToggle.type = "button";
    const syncSfxToggle = () => {
      const enabled = state.soundEnabled !== false;
      sfxToggle.textContent = "[ " + (enabled ? "ON" : "OFF") + " ]";
      sfxToggle.classList.toggle("active", enabled);
    };
    sfxToggle.addEventListener("click", () => {
      const v = !(state.soundEnabled !== false);
      state.soundEnabled = v;
      setSoundEnabled(v);
      syncMuteUI();
      syncSfxToggle();
      updateSpeakerBtn();
      saveState();
    });
    syncSfxToggle();
    sfxTop.append(sfxToggle);
    
    // Speaker/Test button - to the left of SFX toggle, 10px spacing
    const speakerBtn = el("button", "sfxSpeakerBtn");
    speakerBtn.type = "button";
    speakerBtn.textContent = "Test";
    speakerBtn.title = "Test sound";
    
    // Update button state based on SFX enabled
    const updateSpeakerBtn = () => {
      const sfxEnabled = state.soundEnabled !== false;
      speakerBtn.disabled = !sfxEnabled;
      speakerBtn.style.textDecoration = sfxEnabled ? 'none' : 'line-through';
      speakerBtn.style.opacity = sfxEnabled ? '1' : '0.5';
      speakerBtn.style.cursor = sfxEnabled ? 'pointer' : 'not-allowed';
    };
    
    speakerBtn.addEventListener("click", () => {
      if (state.soundEnabled !== false && window.playSound) {
        window.playSound("move", { volume: 0.3 });
      }
    });
    
    // Insert speaker 10px to the left of toggle button
    sfxTop.insertBefore(speakerBtn, sfxToggle);
    sfxTop.insertBefore(document.createTextNode(' '), sfxToggle);
    sfxRow.append(sfxTop);
    panel.append(sfxRow);
    
    // Initialize button state
    updateSpeakerBtn();
    
    // PR1-15: SFX volume slider
    panel.append(sliderRow("SFX VOLUME", 0, 1, 0.01, () => state.soundVolume || 0.5,
      (v) => { 
        state.soundVolume = v; 
        setSoundVolume(v); 
        saveState(); 
      }, 
      (v) => Math.round(v * 100) + "%"
    ));
    panel.append(sectionHead("OVERLAYS"));
    panel.append(toggleRow("PHOSPHOR FX", () => state.fx,
      (v) => { state.fx = v; applyFx(); saveState(); }));
    panel.append(toggleRow("FPS COUNTER", () => state.fps,
      (v) => { state.fps = v; fpsEl.classList.toggle("on", v); if (!v) fpsEl.textContent = ""; saveState(); }));
  }
  setPanelsEl.append(panel);
  if (curTab === "RAT") drawRatPreview();
}
function applyFx() {
  const on = state.fx;
  document.querySelector(".scanlines").style.display = on ? "" : "none";
  document.querySelector(".vignette").style.display = on ? "" : "none";
}
// ---------- modal focus trap (WCAG 2.1) ----------
// Keeps keyboard focus inside the modal while it's open
function trapFocus(modal) {
  if (!modal) return;
  const focusable = modal.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];

  const handler = (e) => {
    if (e.key !== "Tab") return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  modal.addEventListener("keydown", handler);
  // focus first element on open
  setTimeout(() => first?.focus(), 100);
  return () => modal.removeEventListener("keydown", handler);
}

function openSettings() {
  setOverlay.classList.add("show");
  setOverlay.setAttribute("aria-hidden", "false");
  // PR1-5: while Settings is open the full-screen background effects hold
  // still; the mini preview shows them live until the window closes
  document.body.classList.add("set-open");
  const m = setOverlay.querySelector(".modal");
  // F07: fill the screen on mobile; desktop keeps the fixed-height modal
  if (isMobileDevice()) {
    m.classList.add("mobile-full");
    m.style.height = "";
  } else {
    m.classList.remove("mobile-full");
    if (!m.style.height) m.style.height = Math.round(Math.min(innerHeight * 0.8, 560)) + "px";
  }
  renderSettings();
  updateSculpt();
  setPreviewSpinUI();
  trapFocus(m);
}
function closeSettings() {
  setOverlay.classList.remove("show");
  setOverlay.setAttribute("aria-hidden", "true");
  // PR1-5: release the full-screen background effects on close
  document.body.classList.remove("set-open");
  updateSculpt();
  // PR1-4: Trigger main rat entrance animation when closing Settings
  if (state.entrance !== "NONE") {
    entranceT = performance.now();
  }
}
function toggleSettings() {
  if (setOverlay.classList.contains("show")) closeSettings();
  else openSettings();
}
document.getElementById("setBtn").addEventListener("click", toggleSettings);
document.getElementById("setClose").addEventListener("click", closeSettings);
setOverlay.addEventListener("click", (e) => {
  if (e.target === setOverlay) {
    // Don't close on mobile (F07)
    const isMobile = 'ontouchstart' in window || window.innerWidth < 768;
    if (!isMobile) closeSettings();
  }
});

// ---------- wallpaper mode (press W): every scrap of UI fades away ----------
let zen = false;
function toggleZen() {
  zen = !zen;
  ["h1", "readout", "fps"].forEach((id) => {
    const e2 = document.getElementById(id);
    if (e2) e2.style.display = zen ? "none" : "";
  });
  document.querySelector(".controls").style.display = zen ? "none" : "";
  document.querySelector(".hint").style.display = zen ? "none" : "";
}

// ---------- cursor tracking (glow + pixel trails chase the pointer) ----------
addEventListener("pointermove", (e) => { cgtx = e.clientX; cgty = e.clientY; });

// ---------- draggable + resizable modals ----------
function makeDraggable(modal) {
  const head = modal.querySelector(".mhead");
  if (!head) return;
  let dragging = false, sx = 0, sy = 0, cx = 0, cy = 0;
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".mclose")) return;
    dragging = true;
    const r = modal.getBoundingClientRect();
    cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    modal.style.left = cx + "px";
    modal.style.top = cy + "px";
    modal.style.transform = "translate(-50%, -50%)";
    sx = e.clientX; sy = e.clientY;
    head.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  head.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    modal.style.left = cx + (e.clientX - sx) + "px";
    modal.style.top = cy + (e.clientY - sy) + "px";
  });
  const end = () => { dragging = false; };
  head.addEventListener("pointerup", end);
  head.addEventListener("pointercancel", end);
}
function makeResizable(handle, modal) {
  let on = false, sx = 0, sy = 0, sw = 0, sh = 0;
  handle.addEventListener("pointerdown", (e) => {
    on = true;
    sx = e.clientX; sy = e.clientY;
    const r = modal.getBoundingClientRect();
    sw = r.width; sh = r.height;
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!on) return;
    modal.style.width = Math.max(320, sw + (e.clientX - sx)) + "px";
    modal.style.height = Math.max(220, sh + (e.clientY - sy)) + "px";
  });
  const end = () => { on = false; };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
makeDraggable(document.querySelector("#overlay .modal"));
makeDraggable(document.querySelector("#setOverlay .modal"));
makeResizable(document.getElementById("logResize"), document.querySelector("#overlay .modal"));
makeResizable(document.getElementById("resizeHandle"), document.querySelector("#setOverlay .modal"));

// ---------- v5: pixel ripple on press + shimmer on hover ----------
function pixelBurst(x, y, n, spread, dist) {
  for (let i = 0; i < n; i++) {
    const d = document.createElement("div");
    const a = Math.random() * Math.PI * 2;
    const r = 2 + Math.random() * spread;
    d.style.cssText =
      "position:fixed;pointer-events:none;z-index:99;width:3px;height:3px;" +
      "background:var(--fg-bright);left:" + (x + Math.cos(a) * r).toFixed(1) + "px;" +
      "top:" + (y + Math.sin(a) * r).toFixed(1) + "px;" +
      "transition:transform .4s ease-out,opacity .4s ease-out;opacity:0.9;";
    document.body.appendChild(d);
    requestAnimationFrame(() => {
      d.style.transform = "translate(" + (Math.cos(a) * dist).toFixed(1) + "px," + (Math.sin(a) * dist).toFixed(1) + "px) scale(0.4)";
      d.style.opacity = "0";
    });
    setTimeout(() => d.remove(), 450);
  }
}
document.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button")) pixelBurst(e.clientX, e.clientY, 6, 10, 24);
}, true);
// NOTE: no hover/pointerover burst anymore — hovering an option now draws
// attention by fading the saturation of its siblings (see styles.css)

// ---------- boot: apply the persisted look ----------
applyFestive();
applyBg();
applyCursorMode();
applyFx();
drawChevrons();

// Respect reduced motion preferences: disable phosphor FX and cursor effects
const prefersReducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
if (prefersReducedMotion) {
  state.fx = false;
  applyFx();
  if (state.cursor !== "OFF") {
    state.cursor = "OFF";
    applyCursorMode();
  }
}


// Schedule initial tab overflow check
scheduleTabOverflowCheck();

// Auto-spin toggle buttons
function setPreviewSpinUI() {
  [document.getElementById("previewSpinBtn"), document.getElementById("setPreviewSpinBtn")].forEach((b) => {
    if (!b) return;
    b.classList.toggle("active", previewAutoSpin);
    // [ ] braces come from CSS overlays (class-toggled), so the button
    // never changes width when auto-spin turns on/off
    b.title = previewAutoSpin ? "Auto-spin: on" : "Auto-spin: off";
  });
}
function togglePreviewSpin() {
  previewAutoSpin = !previewAutoSpin;
  if (previewAutoSpin) {
    // PR1-1: When resuming, sync previewSpinT to match current previewRot
    // so rotation continues smoothly from the paused position
    previewSpinT = previewRot / state.spin;
  }
  // When pausing (previewAutoSpin = false), we don't touch previewSpinT or previewRot
  // They stay at their current values, so rotation is frozen in place
  setPreviewSpinUI();
}
document.getElementById("previewSpinBtn")?.addEventListener("click", togglePreviewSpin);
document.getElementById("setPreviewSpinBtn")?.addEventListener("click", togglePreviewSpin);
// sync the [ A ] buttons with the restored saved state on boot
setPreviewSpinUI();

// ---------- interactive previews (I02): drag to rotate, wheel to zoom ----------
function attachPreviewInteractivity(cv) {
  if (!cv) return;
  let dragging = false, lastX = 0;
  cv.style.cursor = "grab";
  cv.addEventListener("pointerdown", (e) => {
    dragging = true;
    lastX = e.clientX;
    cv.setPointerCapture?.(e.pointerId);
    // manual drag takes over from auto-spin
    if (previewAutoSpin) { 
      previewAutoSpin = false; 
      setPreviewSpinUI();
    }
    cv.style.cursor = "grabbing";
    e.preventDefault();
  });
  cv.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    previewRot += (e.clientX - lastX) * 0.012;
    lastX = e.clientX;
    drawRatPreview();
  });
  const endDrag = () => { dragging = false; cv.style.cursor = "grab"; };
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);
  cv.addEventListener("wheel", (e) => {
    e.preventDefault();
    // PR1-10: manual wheel input cancels the PREFERENCES zoom demo; with
    // smooth zoom on the new level eases in at the configured zoom speed,
    // otherwise it snaps immediately.
    zoomDemoOn = false;
    // compound from the target like the main renderer so fast ticks aren't damped
    const next = Math.max(0.5, Math.min(3, previewZoomTarget * (e.deltaY < 0 ? 1.12 : 0.9)));
    if (state.smoothZoom) {
      previewZoomTarget = next;
    } else {
      previewZoom = previewZoomTarget = next;
      drawRatPreview();
    }
  }, { passive: false });
}
attachPreviewInteractivity(document.getElementById("ratPreview"));
attachPreviewInteractivity(document.getElementById("setPreview"));

// boot sync: FPS badge visibility follows the saved setting (I10)
fpsEl.classList.toggle("on", state.fps);


