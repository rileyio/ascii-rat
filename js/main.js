"use strict";

// ---------- first visit: rat character creation before anything else ----------
function initMain() {
  const createOverlay = document.getElementById("createOverlay");
  document.getElementById("createGo").addEventListener("click", () => {
    state.setupDone = true;
    saveState();
    createOverlay.classList.remove("show");
    createOverlay.setAttribute("aria-hidden", "true");
    document.body.classList.remove("setup");
    // main rat reveals now, with its entrance animation
    if (state.entrance !== "NONE") entranceT = performance.now();
  });
  document.getElementById("createReset").addEventListener("click", () => {
    state.rat = JSON.parse(JSON.stringify(DEFAULTS.rat));
    buildRat(state.rat);
    drawRatPreview();
    renderRatSliders(document.getElementById("createSliders"));
  });
  if (!state.setupDone) {
    document.body.classList.add("setup");
    // F07: fill the screen on mobile
    createOverlay.querySelector(".modal")?.classList.toggle("mobile-full", isMobileDevice());
    createOverlay.classList.add("show");
    createOverlay.setAttribute("aria-hidden", "false");
    renderRatSliders(document.getElementById("createSliders"));
    renderPalettes(document.getElementById("createPal"), document.getElementById("createPalName"));
    drawRatPreview();
    trapFocus(createOverlay.querySelector(".modal"));
  }
}

// Initialize leaf system (leaves.js has loaded by now)
initLeaves();

// Initialize snow system (snow.js has loaded by now). No render loop: the
// flakes are CSS animations, and applySnowSettings() is a no-op off-season.
applySnowSettings();

// Initialize wind system (wind.js has loaded by now). The canvas is drawn from
// frame() below on a 30 Hz accumulator; applyWindSettings() is a no-op off-season.
applyWindSettings();

// Run after all scripts are loaded
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initMain);
} else {
  initMain();
}


// polygon-mode scratch: projected cell + rotated normal per mesh point
let pcol = new Int32Array(0), prow = new Int32Array(0), pz = new Float32Array(0);
let pnx = new Float32Array(0), pny = new Float32Array(0), pnz = new Float32Array(0);

// A geometry rebuild starts a genuinely new rat, so the previous build's cells
// must not ghost into it. buildRat lives in rat.js; wrap it here (every caller
// resolves the global name after load) to drop the frame hysteresis with it.
const buildRatCore = buildRat;
buildRat = function (p) {
  buildRatCore(p);
  resetHysteresis();
};
let frameHystMode = state.renderMode;

// shared idle-motion state (pose helpers live in settings.js, loaded first)
const idleClock = createPoseClock(motion);

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  // settings open: main rat stays de-rendered, skip the heavy per-frame work
  const settingsOpen = setOverlay.classList.contains("show");

  // entrance animation progress (1 = settled)
  const ent = entranceT >= 0 ? Math.min(1, (now - entranceT) / 1400) : 1;
  if (ent >= 1) entranceT = -1;

  // momentum: after the cursor lets go, angular velocity keeps
  // adjusting for the glide window on a smoothstep curve back to normal speed
  if (!dragging) {
    const targetH = spinOn && motion !== "WALK" && ent >= 1 ? state.spin : 0;
    if (releaseT >= 0) {
      const t = (now - releaseT) / (state.glide * 1000);
      if (t >= 1) {
        velH = targetH; velV = 0; releaseT = -1;
      } else {
        const f = t * t * (3 - 2 * t);
        velH = releaseFromH + (targetH - releaseFromH) * f;
        velV = releaseFromV * (1 - f);
      }
    } else {
      // Spin down immediately (entering WALK should not coast on), but ease it
      // back up when leaving WALK: snapping the cruise speed back on rotates
      // the rat on the first frame and undercuts the pose crossfade.
      velH = targetH > velH ? velH + (targetH - velH) * Math.min(1, dt / POSE_FADE) : targetH;
      velV = 0;
    }
    theta += velH * dt;
    pitch = Math.max(-0.9, Math.min(0.9, pitch + velV * dt));
  }

  // party mode: keep the beat (a gentle bob while spinning)
  const bob = party ? 0.07 * Math.sin(now * 0.006) : 0;
  // ambient motion modes stack on top of drag/momentum state; the idle pose
  // rides the accumulated clock and eases across a mode change
  const pose = stepPose(idleClock, motion, dt);
  const idle = idleFramePose(pose);
  let ph = pitch + bob + pose.ph, dynZoom = zoom * pose.zoom, xOff = pose.xOff, yOff = pose.yOff;
  // POP entrance: springy scale-up overshoot
  if (ent < 1 && state.entrance === "POP") {
    const c1 = 1.70158, c3 = c1 + 1, u = ent - 1;
    dynZoom *= 1 + c3 * u * u * u + c1 * u * u;
  }
  const cy = Math.cos(theta), sy = Math.sin(theta);
  const cp = Math.cos(ph), sp = Math.sin(ph);
  // rows per world unit. Only a build with the santa hat follows its own
  // vertical extent (sceneHasHat): the hat grows the rat upward, so the old
  // fixed 3.2 span clipped the pompom off the top. Every other build keeps the
  // exact 3.2 / y=0 framing it had before the hat landed. Width is unchanged:
  // ~9 units incl. tail.
  const sceneH = sceneHasHat ? Math.max(3.2, sceneYMax - sceneYMin) : 3.2;
  const sceneCy = sceneHasHat ? (sceneYMax + sceneYMin) / 2 : 0;
  const scale = dynZoom * Math.min((ROWS * 0.88) / sceneH, COLS * 0.96 / (9 * CHAR_ASPECT));

  // smooth zoom eases toward the wheel target
  if (state.smoothZoom) zoom += (zoomTarget - zoom) * Math.min(1, dt * 6 * state.zoomSpeed);

  // party mode: cycle the global hue
  if (party) {
    partyHue = (partyHue + 150 * dt) % 360;
    document.body.style.setProperty("--party-hue", partyHue.toFixed(1));
  }

  if (!settingsOpen) {
    // clear
    grid.fill(-1e9);
    carveMask.fill(0);
    hatMask.fill(0);

    // POLYGON mode draws the wireframe mesh instead of the shaded point cloud
    const polygon = state.renderMode === "POLYGON";
    // a mode switch swaps geometry semantics (cells vs mesh edges), so the old
    // frame's cells cannot act as the incumbent for the new one
    if (state.renderMode !== frameHystMode) {
      frameHystMode = state.renderMode;
      resetHysteresis();
    }
    const cloud = polygon ? mpts : pts;
    if (polygon && pcol.length < cloud.length) {
      pcol = new Int32Array(cloud.length); prow = new Int32Array(cloud.length);
      pz = new Float32Array(cloud.length);
      pnx = new Float32Array(cloud.length); pny = new Float32Array(cloud.length); pnz = new Float32Array(cloud.length);
    }

    for (let i = 0; i < cloud.length; i++) {
      const p = cloud[i];
      if (polygon) pcol[i] = -1; // stale projections must not draw
      // WALK shifts the leg along the body X axis, so apply it before yaw
      const x0 = idle && p.leg !== undefined ? p.x + idlePointX(idle, p) : p.x;
      // yaw around Y
      const x1 = x0 * cy + p.z * sy;
      const z1 = -x0 * sy + p.z * cy;
      // pitch around X
      let y2 = p.y * cp - z1 * sp;
      const z2 = p.y * sp + z1 * cp;
      // WAVE undulation + WALK gait, eased across a mode change. Body/tail
      // points get no WALK offset, so skip the lookup unless WAVE is involved.
      if (idle && (idle.waveNew || idle.waveOld || p.leg !== undefined || p.head)) {
        y2 += idlePointDy(idle, p, x1, z1);
      }
      // entrance animation point effects
      if (ent < 1) {
        if (state.entrance === "MATERIALIZE" && p.b > ent) continue;
        if (state.entrance === "RAIN") {
          const ep = Math.min(1, Math.max(0, (ent - p.b * 0.4) / 0.6));
          y2 += (1 - ep) * (1 - ep) * 3.6;
        }
      }

      const col = Math.round(COLS / 2 + (x1 + xOff) * scale * CHAR_ASPECT);
      if (col < 0 || col >= COLS) continue;
      const row = Math.round(ROWS / 2 - (y2 - sceneCy + yOff) * scale);
      if (row < 0 || row >= ROWS) continue;

      if (polygon) {
        // stash the projection + rotated normal; edges are drawn below
        pcol[i] = col; prow[i] = row; pz[i] = z2;
        const nx1 = p.nx * cy + p.nz * sy;
        const nz1 = -p.nx * sy + p.nz * cy;
        pnx[i] = nx1; pny[i] = p.ny * cp - nz1 * sp; pnz[i] = p.ny * sp + nz1 * cp;
        continue;
      }

      const idx = row * COLS + col;
      // strict greater-than: on an exact depth tie the first (lowest-index)
      // point keeps the cell, so a tie resolves the same way every frame; the
      // mesh-edge pass below uses the same rule
      if (z2 <= grid[idx]) continue;
      grid[idx] = z2;

      let s;
      if (p.f !== undefined) {
        s = p.f;
      } else {
        // rotate normal the same way
        const nx1 = p.nx * cy + p.nz * sy;
        const nz1 = -p.nx * sy + p.nz * cy;
        const ny2 = p.ny * cp - nz1 * sp;
        const nz2 = p.ny * sp + nz1 * cp;
        const d = nx1 * LIGHT[0] + ny2 * LIGHT[1] + nz2 * LIGHT[2];
        s = 0.5 + 0.5 * d;                 // lambert 0..1
        s = Math.pow(s, 0.85);
        // smooth depth falloff: no change in front of the old -0.4 band edge,
        // then eases to the same 0.55 floor by the back of the body instead of
        // popping as a surface crosses a hard threshold
        if (z2 < -0.4) {
          const u = Math.min(1, (-0.4 - z2) * 1.1);
          s *= 1 - 0.45 * u * u * (3 - 2 * u);
        }
        // cap cells keep a brightness floor, so the cone does not flicker dark
        // as the rat spins; fur and body are untouched
        if (p.part === "CAP") s = 0.62 + 0.38 * s;
      }
      chars[idx] = shadeChar(s);
      carveMask[idx] = p.carve ? 1 : 0;
      hatMask[idx] = hatId(p.part);
    }

    // POLYGON: draw the mesh edges, z-buffered per cell
    if (polygon) {
      for (let e = 0; e < medges.length; e += 2) {
        const ia = medges[e], ib = medges[e + 1];
        const x0 = pcol[ia], y0 = prow[ia], x1 = pcol[ib], y1 = prow[ib];
        if (x0 < 0 || x1 < 0) continue;
        const z0 = pz[ia], z1 = pz[ib];
        const fa = cloud[ia].f, fb = cloud[ib].f;
        const ca = cloud[ia].carve, cb = cloud[ib].carve;
        const pa = cloud[ia].part, pb = cloud[ib].part;
        const hat = pa === pb ? hatId(pa) : 0;
        const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
        const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
        const steps = Math.max(dx, dy) || 1;
        let err = dx - dy, x = x0, y = y0;
        for (let k = 0; k <= steps; k++) {
          const z = z0 + (z1 - z0) * (k / steps);
          const idx = y * COLS + x;
          // strict greater-than on a depth tie keeps the first edge, matching
          // the point pass
          if (z > grid[idx]) {
            grid[idx] = z;
            let s;
            if (fa !== undefined && fb !== undefined) {
              s = (fa + fb) * 0.5;
            } else {
              const d = ((pnx[ia] + pnx[ib]) * 0.5) * LIGHT[0] +
                        ((pny[ia] + pny[ib]) * 0.5) * LIGHT[1] +
                        ((pnz[ia] + pnz[ib]) * 0.5) * LIGHT[2];
              s = Math.pow(0.5 + 0.5 * d, 0.85);
              // same smooth falloff as the point cloud
              if (z < -0.4) {
                const u = Math.min(1, (-0.4 - z) * 1.1);
                s *= 1 - 0.45 * u * u * (3 - 2 * u);
              }
              if (pa === "CAP" && pb === "CAP") s = 0.62 + 0.38 * s;
            }
            chars[idx] = shadeChar(s);
            carveMask[idx] = ca && cb ? 1 : 0;
            hatMask[idx] = hat;
          }
          if (k === steps) break;
          const e2 = 2 * err;
          if (e2 > -dy) { err -= dy; x += sx; }
          if (e2 < dx) { err += dx; y += sy; }
        }
      }
    }

    // build frame, clearing unused cells (outHtml escapes and wraps carved-face
    // cells in negative-color spans and hat cells in their own tone; out stays
    // plain for the fast textContent path)
    const escCh = (ch) => ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    let out = "", outHtml = "", anyCarve = false, anyHat = false;
    // Frame hysteresis: a cell keeps the reference glyph until the new winner
    // beats the reference depth by HYST (is clearly in front of it). The
    // reference refreshes every HYST_TICKS nominal 60 Hz ticks rather than
    // every frame, so the retained glyph does not depend on how many frames
    // were drawn (30 vs 60 fps stay identical) and retention is bounded.
    // Rounding to the tick grid, not a float wall-time quotient, keeps a
    // boundary from falling on one side for one rate and the other side for
    // the other. Only runs while the view turns: a settled pose is already
    // deterministic and must match the pre-T13 renderer exactly.
    const win = Math.floor(Math.round(now / (1000 / 60)) / HYST_TICKS);
    const refresh = win !== hystWin;
    if (refresh) hystWin = win;
    const hyst = !refresh && (dragging || Math.abs(velH) > 1e-3 || Math.abs(velV) > 1e-3);
    for (let r = 0; r < ROWS; r++) {
      const start = r * COLS;
      for (let c = 0; c < COLS; c++) {
        const idx = start + c;
        if (grid[idx] === -1e9) {
          // hold the reference through empty frames too, so a silhouette cell
          // cannot blink off for one frame while the real edge is still there
          // (points only: a polygon edge is already continuous)
          if (hyst && !polygon && hystChars[idx] !== " ") {
            chars[idx] = hystChars[idx];
            carveMask[idx] = hystCarve[idx];
            hatMask[idx] = hystHat[idx];
          } else {
            chars[idx] = " ";
            // the reference only moves on a refresh frame, so an empty frame
            // seen at 60 fps but not at 30 fps cannot change what is retained
            if (!hyst) {
              hystChars[idx] = " ";
              hystDepth[idx] = -1e9;
              hystCarve[idx] = 0;
              hystHat[idx] = 0;
            }
          }
        } else if (hyst && hystChars[idx] !== " " &&
                   grid[idx] <= hystDepth[idx] + HYST) {
          // the challenger is not clearly in front of the reference: keep the
          // reference glyph (and its masks) instead of flickering between them
          chars[idx] = hystChars[idx];
          carveMask[idx] = hystCarve[idx];
          hatMask[idx] = hystHat[idx];
        } else if (!hyst) {
          hystChars[idx] = chars[idx];
          hystDepth[idx] = grid[idx];
          hystCarve[idx] = carveMask[idx];
          hystHat[idx] = hatMask[idx];
        }
        const ch = chars[idx];
        out += ch;
        if (carveMask[idx]) {
          anyCarve = true;
          outHtml += '<span class="carve">' + escCh(ch) + "</span>";
        } else if (hatMask[idx]) {
          anyHat = true;
          outHtml += '<span class="' + (hatMask[idx] === 2 ? "hatcap" : "hatfur") + '">' +
            escCh(ch) + "</span>";
        } else {
          outHtml += escCh(ch);
        }
      }
      if (r < ROWS - 1) { out += "\n"; outHtml += "\n"; }
    }

    if (party) {
      // rainbow waves: each line rides its own hue (carved-face and hat cells
      // keep their own colors via the nested spans)
      pre.innerHTML = outHtml
        .split("\n")
        .map((ln, r) => {
          const h = (partyHue + r * 13) % 360;
          return '<span style="color:hsl(' + h + ', 95%, 68%)">' + ln + "</span>";
        })
        .join("\n");
    } else if (anyCarve || anyHat) {
      pre.innerHTML = outHtml;
    } else {
      pre.textContent = out;
    }

    // live orientation readout (H = yaw, V = pitch)
    const hdeg = (((theta * 180 / Math.PI) % 360) + 360) % 360;
    const vdeg = (pitch * 180) / Math.PI;
    readout.textContent =
      "H " + hdeg.toFixed(1).padStart(5, "0") + "\u00B0" +
      "   V " + (vdeg < 0 ? "-" : "+") + Math.abs(vdeg).toFixed(1).padStart(4, "0") + "\u00B0";
  }


  // fps counter (toggled in PERFORMANCE)
  fpsFrames++;
  if (now - fpsT >= 500) {
    if (state.fps) fpsEl.textContent = "FPS " + Math.round((fpsFrames * 1000) / (now - fpsT));
    fpsFrames = 0;
    fpsT = now;
  }

  // v5: per-digit odometer slide in the Rat-Slop Log
  if (verAnim) {
    const vp = Math.min(1, (now - verAnim.t0) / 320);
    drawVerSegs(vp, verAnim);
    if (vp >= 1) { verAnim = null; drawVerSegs(0, null); }
  }

  // cursor fx: lagged glow or pixel-dot trail with glitch flicker
  cgx += (cgtx - cgx) * Math.min(1, dt * 14);
  cgy += (cgty - cgy) * Math.min(1, dt * 14);
  glowEl.style.transform = "translate(" + cgx.toFixed(1) + "px, " + cgy.toFixed(1) + "px) translate(-50%, -50%)";
  if (state.cursor === "PIXEL DOTS" || state.cursor === "PIXEL SCATTER") {
    // breadcrumb trail: drop a crumb only while the cursor moves,
    // so the trail stays exactly where the path was and evaporates in place
    if (!trail.length) trail.push({ x: cgtx, y: cgty, t: now });
    const lastCrumb = trail[trail.length - 1];
    if (Math.hypot(cgtx - lastCrumb.x, cgty - lastCrumb.y) > 0.6) {
      trail.push({ x: cgtx, y: cgty, t: now });
    }
    if (trail.length > 48) trail.shift();
  }
  if (state.cursor === "PIXEL DOTS") {
    for (let i = 0; i < cursorDots.length; i++) {
      const d = cursorDots[i];
      const crumb = trail[Math.max(0, trail.length - 1 - i * 3)];
      const fade = Math.max(0, 1 - (now - crumb.t) / 650);
      let gx = crumb.x, gy = crumb.y;
      let op = d.baseOp * fade;
      // glitch: brief jitter + near-fade on rolling beats
      if (Math.sin(now * 0.02 + d.ph) > 0.93) {
        gx += (Math.random() - 0.5) * 7;
        op = 0.12 * fade;
      }
      d.node.style.left = gx.toFixed(1) + "px";
      d.node.style.top = gy.toFixed(1) + "px";
      d.node.style.opacity = op.toFixed(3);
    }
  } else if (state.cursor === "PIXEL SCATTER") {
    // scatter: three small pixels huddle at each crumb, gently orbiting
    // a couple of px so the cluster reads as one chunky trail, not confetti
    for (let i = 0; i < 8; i++) {
      const crumb = trail[Math.max(0, trail.length - 1 - i * 3)];
      const fade = Math.max(0, 1 - (now - crumb.t) / 650);
      for (let j = 0; j < 3; j++) {
        const d = scatterDots[i * 3 + j];
        const a = crumb.t * 0.008 + j * 2.1 + i * 0.7;
        const r = 2 + (j % 2) * 1.5;
        let gx = crumb.x + Math.cos(a) * r;
        let gy = crumb.y + Math.sin(a * 1.3) * r;
        let op = (0.85 - i * 0.1) * fade;
        if (Math.sin(now * 0.02 + d.ph) > 0.94) {
          gx += (Math.random() - 0.5) * 6;
          op *= 0.3;
        }
        d.node.style.left = gx.toFixed(1) + "px";
        d.node.style.top = gy.toFixed(1) + "px";
        d.node.style.opacity = op.toFixed(3);
      }
    }
  }

  // wind field: the same rAF clock, throttled to 30 Hz inside drawWind. Held
  // still while a modal covers the stage, like the stage render above.
  drawWind(now, dt, settingsOpen || overlay.classList.contains("show"));

  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
