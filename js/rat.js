"use strict";

// ---------- character ramps (light -> dense); preset-pickable in Settings ----------
const RAMPS = {
  MINIMAL: " .:-",
  CLASSIC: " .:-=+*#%@",
  GLYPH: " .':^\"~+-=!*#%$@",
  BLOCKS: " .:\u2591\u2592\u2593\u2588",
};
let ramp = RAMPS.GLYPH;
const shadeChar = (s) => ramp[Math.max(0, Math.min(ramp.length - 1, Math.round(s * (ramp.length - 1))))];

// ---------- 3D point cloud of a rat (faces +X, up is +Y, viewer is +Z) ----------
const pts = []; // {x,y,z, nx,ny,nz, f?} f = forced shade

// ---------- wireframe mesh of the same rat (POLYGON render mode) ----------
// mpts mirrors pts (same fields); medges is a flat list of index pairs into mpts.
const mpts = [];
const medges = [];

// Vertical extent of the last build, in world units. Only a build that emitted
// the santa hat is framed by this instead of the fixed 3.2 span: the hat grows
// the rat upward, and a fixed span clipped the pompom off the top of the stage.
let sceneYMin = -1.6, sceneYMax = 1.6;
// True only when the last build actually emitted the santa hat. The stage and
// previews keep the old fixed 3.2 / y=0 framing for every other build.
let sceneHasHat = false;
// santa hat part -> per-cell hat id, shared by the stage, mesh and previews
const hatId = (part) => part === "FUR" ? 1 : part === "CAP" ? 2 : 0;

// WALK gait contract: legs are indexed FL, FR, BL, BR. Diagonal pairs step
// together, so FL+BR share phase 0 and FR+BL are antiphase. buildRat stamps the
// index/phase on every leg point; the pose evaluator in settings.js reads the
// same table, so the gait has one source of truth.
const WALK_LEG_PHASE = [0, Math.PI, Math.PI, 0];

const rand = (a, b) => a + Math.random() * (b - a);

function ellipsoid(cx, cy, cz, rx, ry, rz, n, opts = {}) {
  for (let i = 0; i < n; i++) {
    const u = Math.random() * 2 * Math.PI;
    const v = Math.acos(rand(-1, 1));
    const dx = Math.sin(v) * Math.cos(u);
    const dy = Math.cos(v);
    const dz = Math.sin(v) * Math.sin(u);
    let nx = dx / rx, ny = dy / ry, nz = dz / rz;
    const nl = Math.hypot(nx, ny, nz) || 1;
    pts.push({
      x: cx + dx * rx, y: cy + dy * ry, z: cz + dz * rz,
      nx: nx / nl, ny: ny / nl, nz: nz / nl,
      f: opts.force,
      tag: opts.tag,
      leg: opts.leg,
      phase: opts.phase,
      foot: opts.foot,
      part: opts.part,
    });
  }
}

// structured lat/long grid over an ellipsoid, with slight jitter so the
// wireframe does not moire; records quad edges (u wraps, v does not)
function meshEllipsoid(cx, cy, cz, rx, ry, rz, nu, nv, opts = {}) {
  const base = mpts.length;
  for (let i = 0; i < nu; i++) {
    const u = (i / nu) * 2 * Math.PI + rand(-0.06, 0.06);
    for (let j = 0; j < nv; j++) {
      const v = (j / (nv - 1)) * Math.PI + rand(-0.04, 0.04);
      const dx = Math.sin(v) * Math.cos(u);
      const dy = Math.cos(v);
      const dz = Math.sin(v) * Math.sin(u);
      let nx = dx / rx, ny = dy / ry, nz = dz / rz;
      const nl = Math.hypot(nx, ny, nz) || 1;
      mpts.push({
        x: cx + dx * rx, y: cy + dy * ry, z: cz + dz * rz,
        nx: nx / nl, ny: ny / nl, nz: nz / nl,
        f: opts.force,
        tag: opts.tag,
        leg: opts.leg,
        phase: opts.phase,
        foot: opts.foot,
        part: opts.part,
      });
    }
  }
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = base + i * nv + j;
      medges.push(a, base + ((i + 1) % nu) * nv + j);
      if (j < nv - 1) medges.push(a, base + i * nv + j + 1);
    }
  }
}

// ridged lat/long grid for the pumpkin: like meshEllipsoid, but the radius is
// modulated by cos(lobes * u) so the wireframe lines ride the lobe crests
function meshPumpkin(cx, cy, cz, rx, ry, rz, nu, nv, lobes, ridgeAmp, opts = {}) {
  const base = mpts.length;
  for (let i = 0; i < nu; i++) {
    const u = (i / nu) * 2 * Math.PI + rand(-0.06, 0.06);
    const ridge = 1 + ridgeAmp * Math.cos(lobes * u);
    for (let j = 0; j < nv; j++) {
      const v = (j / (nv - 1)) * Math.PI + rand(-0.04, 0.04);
      const dx = Math.sin(v) * Math.cos(u);
      const dy = Math.cos(v);
      const dz = Math.sin(v) * Math.sin(u);
      let nx = dx / (rx * ridge), ny = dy / ry, nz = dz / (rz * ridge);
      const nl = Math.hypot(nx, ny, nz) || 1;
      mpts.push({
        x: cx + dx * rx * ridge, y: cy + dy * ry, z: cz + dz * rz * ridge,
        nx: nx / nl, ny: ny / nl, nz: nz / nl,
        f: opts.force,
        tag: opts.tag,
        part: opts.part,
      });
    }
  }
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = base + i * nv + j;
      medges.push(a, base + ((i + 1) % nu) * nv + j);
      if (j < nv - 1) medges.push(a, base + i * nv + j + 1);
    }
  }
}

// ---------- rat construction: fully parametric (character creation) ----------
function buildRat(p) {
  pts.length = 0;
  mpts.length = 0;
  medges.length = 0;
  sceneHasHat = false;
  // point count scales with the render resolution squared so a finer
  // character grid keeps the same coverage per cell
  const res = state.resolution || 1;
  const D = state.density * res * res;
  const n = (base) => Math.max(6, Math.round(base * D));
  const chunk = p.bodyChunk, len = p.bodyLen;
  const bodyRx = 1.55 * len, bodyRy = 0.95 * chunk, bodyRz = 0.85 * chunk;
  const hs = p.headSize;
  const headX = bodyRx + 0.35 * hs, headY = 0.28;

  // Body: plump ellipsoid, slightly tapered rear
  ellipsoid(0, 0, 0, bodyRx, bodyRy, bodyRz, n(2600));
  meshEllipsoid(0, 0, 0, bodyRx, bodyRy, bodyRz, 26, 13);
  ellipsoid(-1.0 * len, 0.05, 0, 1.15 * len, 0.8 * chunk, 0.72 * chunk, n(1100));
  meshEllipsoid(-1.0 * len, 0.05, 0, 1.15 * len, 0.8 * chunk, 0.72 * chunk, 18, 10);

  // Head group for the WALK counter-bob. Everything from here through the
  // santa hat is tagged below, once both head branches and the hat have run.
  const headBasePts = pts.length, headBaseMpts = mpts.length;

  // Halloween mode: the head becomes a jack-o'-lantern pumpkin
  const pumpkinHead = festiveSeason() === "HALLOWEEN";

  if (pumpkinHead) {
    // ---------- pumpkin head: ridged squashed sphere + stem + carved face ----------
    const prx = 0.68 * hs, pry = 0.55 * hs, prz = 0.72 * hs;
    const lobes = 5, ridgeAmp = 0.13;

    // surface X at a given (y, z) on the pumpkin (ellipsoid approx, no ridge)
    const surfX = (y, z) => {
      const ny = (y - headY) / pry, nz = z / prz;
      const r2 = 1 - ny * ny - nz * nz;
      return r2 > 0 ? headX + prx * Math.sqrt(r2) : headX;
    };
    // glowing face point sitting just in front of the surface
    // (carve marks it for negative-color rendering of the eyes/nose/grin)
    const facePt = (y, z) => {
      pts.push({ x: surfX(y, z) + 0.015, y, z, nx: 1, ny: 0, nz: 0, f: 1, carve: true });
    };

    // Pumpkin body: ridged squashed sphere
    for (let i = 0; i < n(1500); i++) {
      const u = Math.random() * 2 * Math.PI;
      const v = Math.acos(rand(-1, 1));
      const ridge = 1 + ridgeAmp * Math.cos(lobes * u);
      const dx = Math.sin(v) * Math.cos(u);
      const dy = Math.cos(v);
      const dz = Math.sin(v) * Math.sin(u);
      let nx = dx / (prx * ridge), ny = dy / pry, nz = dz / (prz * ridge);
      const nl = Math.hypot(nx, ny, nz) || 1;
      pts.push({
        x: headX + dx * prx * ridge,
        y: headY + dy * pry,
        z: dz * prz * ridge,
        nx: nx / nl, ny: ny / nl, nz: nz / nl,
      });
    }

    // Stem: small tapered cylinder on top, slight forward tilt
    const stemH = 0.22 * hs, stemR = 0.08 * hs;
    for (let i = 0; i < n(60); i++) {
      const u = Math.random() * 2 * Math.PI;
      const t = Math.random();
      const r = stemR * (1 - 0.4 * t);
      const dx = Math.cos(u) * r, dz = Math.sin(u) * r;
      const nl = Math.hypot(dx, dz) || 1;
      pts.push({
        x: headX + 0.05 * hs + dx,
        y: headY + pry + stemH * t,
        z: dz,
        nx: dx / nl, ny: 0.3, nz: dz / nl,
      });
    }

    // Carved face: glowing triangle eyes
    for (const side of [-1, 1]) {
      const ez = side * 0.28 * hs, ey = headY + 0.12 * hs;
      const ew = 0.2 * hs, eh = 0.16 * hs;
      for (let i = 0; i < n(30); i++) {
        const t = Math.random();
        const halfW = (ew / 2) * (1 - t * 0.7);
        facePt(ey - eh / 2 + t * eh, ez + rand(-halfW, halfW));
      }
    }

    // Carved face: glowing triangle nose (pointing down)
    {
      const ny2 = headY - 0.06 * hs, nw = 0.14 * hs, nh = 0.12 * hs;
      for (let i = 0; i < n(20); i++) {
        const t = Math.random();
        const halfW = (nw / 2) * (1 - t * 0.7);
        facePt(ny2 + nh / 2 - t * nh, rand(-halfW, halfW));
      }
    }

    // Carved face: jagged grin mouth - wide and deep, corners curving up
    // past the nose, jagged top edge like teeth
    {
      const my = headY - 0.27 * hs, mw = 0.46 * hs, mh = 0.12 * hs;
      for (let i = 0; i < n(75); i++) {
        const t = Math.random();
        const mz = (t - 0.5) * mw;
        const u = 2 * (t - 0.5);                          // -1 .. 1 across the mouth
        const grin = 0.6 * mh * u * u;                    // smile arc: corners rise
        const zig = Math.abs(Math.sin(t * Math.PI * 3)) * 0.5 * mh;
        facePt(my + grin + rand(-mh / 2, mh / 2) + zig, mz);
      }
    }

    // ---------- wireframe mesh (POLYGON render mode) ----------
    // mesh points are only drawn when connected by an edge, so the pumpkin
    // body + stem get surface grids and the carved face gets outline loops
    meshPumpkin(headX, headY, 0, prx, pry, prz, 20, 10, lobes, ridgeAmp);

    // Stem: small ring-stack mesh, like the snout (around + between rings)
    {
      const stemSegs = 3, stemRing = 6;
      for (let i = 0; i <= stemSegs; i++) {
        const t = i / stemSegs;
        const r = stemR * (1 - 0.4 * t);
        const ringBase = mpts.length;
        for (let j = 0; j < stemRing; j++) {
          const a = (j / stemRing) * Math.PI * 2;
          const dx = Math.cos(a) * r, dz = Math.sin(a) * r;
          const nl = Math.hypot(dx, dz) || 1;
          mpts.push({
            x: headX + 0.05 * hs + dx,
            y: headY + pry + stemH * t,
            z: dz,
            nx: dx / nl, ny: 0.3, nz: dz / nl,
          });
        }
        for (let j = 0; j < stemRing; j++) {
          medges.push(ringBase + j, ringBase + (j + 1) % stemRing);
          if (i > 0) medges.push(ringBase - stemRing + j, ringBase + j);
        }
      }
    }

    // Carved face outlines: closed glowing loops just in front of the surface.
    // The pumpkin body's ridged surface bulges up to ~0.09*hs in front of the
    // plain-ellipsoid surfX, and the front crest meridian runs right through
    // the nose/grin center - so the loops sit on the ridged surface + 0.015
    // to stay in front of the body mesh everywhere on the face.
    const faceMeshPt = (y, z) => {
      const ny = (y - headY) / pry, nz = z / prz;
      const r2 = 1 - ny * ny - nz * nz;
      const dx = r2 > 0 ? Math.sqrt(r2) : 0;
      const u = Math.atan2(nz, dx);
      const ridge = 1 + ridgeAmp * Math.cos(lobes * u);
      mpts.push({
        x: headX + dx * prx * ridge + 0.015, y, z,
        nx: 1, ny: 0, nz: 0, f: 1, carve: true,
      });
    };
    const faceLoop = (verts) => {
      const base = mpts.length;
      verts.forEach((v) => faceMeshPt(v[0], v[1]));
      for (let k = 0; k < verts.length; k++) medges.push(base + k, base + (k + 1) % verts.length);
    };

    // Triangle eyes (apex up, like the point-cloud tapers)
    for (const side of [-1, 1]) {
      const ez = side * 0.28 * hs, ey = headY + 0.12 * hs;
      const ew = 0.2 * hs, eh = 0.16 * hs;
      faceLoop([[ey - eh / 2, ez - ew / 2], [ey - eh / 2, ez + ew / 2], [ey + eh / 2, ez]]);
    }

    // Triangle nose (apex down)
    {
      const ny2 = headY - 0.06 * hs, nw = 0.14 * hs, nh = 0.12 * hs;
      faceLoop([[ny2 + nh / 2, -nw / 2], [ny2 + nh / 2, nw / 2], [ny2 - nh / 2, 0]]);
    }

    // Jagged grin: zigzag top edge + smooth smile bottom edge, closed band
    {
      const my = headY - 0.27 * hs, mw = 0.46 * hs, mh = 0.12 * hs;
      const segs = 16, verts = [];
      for (let k = 0; k <= segs; k++) {                  // top edge, left -> right
        const t = k / segs, u = 2 * (t - 0.5);
        const grin = 0.6 * mh * u * u;
        const zig = Math.abs(Math.sin(t * Math.PI * 3)) * 0.5 * mh;
        verts.push([my + grin + zig + mh / 2, (t - 0.5) * mw]);
      }
      for (let k = segs; k >= 0; k--) {                  // bottom edge, right -> left
        const t = k / segs, u = 2 * (t - 0.5);
        verts.push([my + 0.6 * mh * u * u - mh / 2, (t - 0.5) * mw]);
      }
      faceLoop(verts);
    }
  } else {
  // Head + cheeks
  ellipsoid(headX, headY, 0, 0.72 * hs, 0.6 * hs, 0.6 * hs, n(1300));
  meshEllipsoid(headX, headY, 0, 0.72 * hs, 0.6 * hs, 0.6 * hs, 16, 9);
  ellipsoid(headX + 0.25 * hs, 0.1, 0, 0.45 * hs, 0.4 * hs, 0.42 * hs, n(350));
  meshEllipsoid(headX + 0.25 * hs, 0.1, 0, 0.45 * hs, 0.4 * hs, 0.42 * hs, 10, 6);

  // Snout: cone from head to nose tip
  (function snout() {
    const baseX = headX + 0.25 * hs, baseY = 0.18 * hs;
    const tipX = baseX + 0.8 * p.snoutLen * hs, tipY = 0.02;
    const segs = 12, ring = 14;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const cx = baseX + (tipX - baseX) * t;
      const cy = baseY + (tipY - baseY) * t;
      const r = (0.34 * (1 - t) * (1 - t) + 0.03) * hs;
      const ringBase = mpts.length;
      for (let j = 0; j < ring; j++) {
        const a = (j / ring) * Math.PI * 2 + t * 2;
        const dz = Math.cos(a) * r, dy = Math.sin(a) * r;
        const nl = Math.hypot(1, dy, dz) || 1;
        const nx = 1 / nl, ny = dy / nl, nz = dz / nl;
        pts.push({ x: cx, y: cy + dy, z: dz, nx, ny, nz });
        mpts.push({ x: cx, y: cy + dy, z: dz, nx, ny, nz });
      }
      // mesh: around the ring + connect to the previous ring
      for (let j = 0; j < ring; j++) {
        medges.push(ringBase + j, ringBase + (j + 1) % ring);
        if (i > 0) medges.push(ringBase - ring + j, ringBase + j);
      }
    }
    // nose
    ellipsoid(tipX + 0.02, tipY, 0, 0.07 * hs, 0.06 * hs, 0.06 * hs, n(26), { force: 1 });
    meshEllipsoid(tipX + 0.02, tipY, 0, 0.07 * hs, 0.06 * hs, 0.06 * hs, 6, 4, { force: 1 });
  })();

  // Ears: thin discs, slightly cupped forward
  for (const side of [-1, 1]) {
    ellipsoid(headX - 0.05 * hs, headY + 0.64 * hs, side * 0.48 * hs,
      0.16 * p.earSize, 0.34 * p.earSize, 0.1 * p.earSize, n(210));
    meshEllipsoid(headX - 0.05 * hs, headY + 0.64 * hs, side * 0.48 * hs,
      0.16 * p.earSize, 0.34 * p.earSize, 0.1 * p.earSize, 8, 5);
    ellipsoid(headX - 0.05 * hs, headY + 0.64 * hs, side * 0.52 * hs,
      0.2 * p.earSize, 0.4 * p.earSize, 0.06 * p.earSize, n(90));
    meshEllipsoid(headX - 0.05 * hs, headY + 0.64 * hs, side * 0.52 * hs,
      0.2 * p.earSize, 0.4 * p.earSize, 0.06 * p.earSize, 8, 5);
  }

  // Eyes
  for (const side of [-1, 1]) {
    ellipsoid(headX + 0.38 * hs, headY + 0.14 * hs, side * 0.38 * hs,
      0.1 * p.eyeSize, 0.11 * p.eyeSize, 0.1 * p.eyeSize, n(24), { force: 0.95 });
    meshEllipsoid(headX + 0.38 * hs, headY + 0.14 * hs, side * 0.38 * hs,
      0.1 * p.eyeSize, 0.11 * p.eyeSize, 0.1 * p.eyeSize, 6, 4, { force: 0.95 });
  }
  } // end non-pumpkin head

  // ---------- santa hat: additive on the real head, so snout and ears stay ----------
  // Runs after the head block and reads the shared festive gate, so it is never
  // emitted while Halloween is active. Fur and cap are tagged with `part` so the
  // renderer can colour them separately. Everything goes into BOTH clouds: a
  // part that feeds only pts vanishes in POLYGON mode (this bug shipped in v6.1.0).
  if (festiveSeason() === "CHRISTMAS") {
    sceneHasHat = true;
    const brimR = 0.92 * hs;         // must exceed the 0.72 * hs skull
    const bandHalf = 0.17 * hs;      // fur band: short cylinder shell, not a torus
    // Seat the band on the skull: its lower edge (crownY - bandHalf) sits at
    // 0.60 * hs above the head centre, right at the 0.60 * hs skull top, so the
    // brim rests on / slightly overlaps the head instead of hovering. Ears may
    // pierce the brim at large earSize; that is accepted as character, so hat
    // placement does not track earSize.
    const crownY = headY + 0.77 * hs;
    const bandDeep = 0.09 * hs;      // radial thickness
    const coneH = 1.15 * hs;
    const tilt = 0.55;
    // Tip leans back (+Z) and slightly sideways (-X): a pure droop is edge-on and
    // collapses to a line from the back, a pure flop reads as a chef's hat.
    const tipX = headX - 0.62 * tilt;
    const tipY = crownY + coneH;
    const tipZ = 0.55 * tilt;

    // Fur band point cloud: scattered across the shell's height and depth, with
    // the radius scalloped for fluff
    for (let i = 0; i < n(520); i++) {
      const a = Math.random() * 2 * Math.PI;
      const fluff = 0.022 * hs * Math.cos(9 * a + Math.random() * 0.6);
      const r = brimR + fluff + (Math.random() - 0.5) * bandDeep;
      const nx = Math.cos(a), nz = Math.sin(a), ny = (Math.random() - 0.5) * 0.4;
      const nl = Math.hypot(nx, ny, nz) || 1;
      pts.push({
        x: headX + nx * r, y: crownY + (Math.random() - 0.5) * 2 * bandHalf, z: nz * r,
        nx: nx / nl, ny: ny / nl, nz: nz / nl, f: 1, part: "FUR",
      });
    }
    // Fur band mesh: three scalloped rings so the band reads in POLYGON mode
    {
      const ring = 14;
      for (let i = 0; i < 3; i++) {
        const y = crownY + (i - 1) * bandHalf;
        const ringBase = mpts.length;
        for (let j = 0; j < ring; j++) {
          const a = (j / ring) * Math.PI * 2;
          const r = brimR + 0.022 * hs * Math.cos(9 * a);
          const nx = Math.cos(a), nz = Math.sin(a);
          mpts.push({ x: headX + nx * r, y, z: nz * r, nx, ny: 0, nz, f: 1, part: "FUR" });
        }
        for (let j = 0; j < ring; j++) {
          medges.push(ringBase + j, ringBase + (j + 1) % ring);
          if (i > 0) medges.push(ringBase - ring + j, ringBase + j);
        }
      }
    }

    // Cap cone: height rises linearly and the radius tapers linearly - easing
    // both produces a needle, not a hat. The droop easing is on Z only.
    const segs = 26;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const cx = headX + (tipX - headX) * t;
      const cz = tipZ * t * t;
      const cy = crownY + coneH * t;
      const r = brimR * 0.9 * (1 - t) + 0.03 * hs;
      const cnt = Math.max(8, Math.round(n(90) * (1 - t * 0.55)));
      for (let k = 0; k < cnt; k++) {
        const a = Math.random() * 2 * Math.PI;
        const dx = Math.cos(a) * r, dz = Math.sin(a) * r;
        const nl = Math.hypot(dx, 0.35, dz) || 1;
        pts.push({
          x: cx + dx, y: cy, z: cz + dz,
          nx: dx / nl, ny: 0.35 / nl, nz: dz / nl, part: "CAP",
        });
      }
    }
    // Cap mesh: fewer structured rings + meridians for the wireframe
    {
      const msegs = 14, ring = 10;
      for (let i = 0; i <= msegs; i++) {
        const t = i / msegs;
        const cx = headX + (tipX - headX) * t;
        const cz = tipZ * t * t;
        const cy = crownY + coneH * t;
        const r = brimR * 0.9 * (1 - t) + 0.03 * hs;
        const ringBase = mpts.length;
        for (let j = 0; j < ring; j++) {
          const a = (j / ring) * Math.PI * 2;
          const dx = Math.cos(a) * r, dz = Math.sin(a) * r;
          const nl = Math.hypot(dx, 0.35, dz) || 1;
          mpts.push({
            x: cx + dx, y: cy, z: cz + dz,
            nx: dx / nl, ny: 0.35 / nl, nz: dz / nl, part: "CAP",
          });
        }
        for (let j = 0; j < ring; j++) {
          medges.push(ringBase + j, ringBase + (j + 1) % ring);
          if (i > 0) medges.push(ringBase - ring + j, ringBase + j);
        }
      }
    }

    // Pompom: fur ball sitting on the tip
    const pom = 0.19 * hs;
    ellipsoid(tipX, tipY + pom * 0.6, tipZ, pom, pom, pom, n(240), { force: 1, part: "FUR" });
    meshEllipsoid(tipX, tipY + pom * 0.6, tipZ, pom, pom, pom, 8, 5, { force: 1, part: "FUR" });
  }

  // Tag the head group (head/cheeks/pumpkin/ears/eyes/snout plus the santa
  // hat) so WALK can counter-bob it. Flags are additive: no geometry changes.
  for (let i = headBasePts; i < pts.length; i++) pts[i].head = 1;
  for (let i = headBaseMpts; i < mpts.length; i++) mpts[i].head = 1;

  // Legs (tagged FL/FR/BL/BR and indexed for the WALK gait; feet are flagged
  // so they carry the full stride while the leg shaft follows part of it)
  const legRy = 0.55 * p.legLen;
  const legCy = -(0.4 * chunk + legRy);
  for (const [lx, fb] of [[0.75 * bodyRx, "F"], [-0.6 * bodyRx, "B"]]) {
    for (const side of [-1, 1]) {
      const tag = fb + (side < 0 ? "L" : "R");
      const leg = (fb === "F" ? 0 : 2) + (side > 0 ? 1 : 0);
      const phase = WALK_LEG_PHASE[leg];
      ellipsoid(lx, legCy, side * 0.48 * chunk, 0.15, legRy, 0.15, n(170), { tag, leg, phase });
      meshEllipsoid(lx, legCy, side * 0.48 * chunk, 0.15, legRy, 0.15, 7, 8, { tag, leg, phase });
      ellipsoid(lx + 0.12, legCy - legRy + 0.09, side * 0.48 * chunk,
        0.16, 0.09, 0.13, n(60), { tag, leg, phase, foot: 1 }); // foot
      meshEllipsoid(lx + 0.12, legCy - legRy + 0.09, side * 0.48 * chunk,
        0.16, 0.09, 0.13, 6, 4, { tag, leg, phase, foot: 1 }); // foot
    }
  }

  // Tail: long, tapering, with a curl set by TAIL CURL
  (function tail() {
    const segs = 90, ring = 9;
    const x0 = -1.45 * len, span = 2.9 * p.tailLen, curl = p.tailCurl;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const x = x0 - span * t;
      const y = -0.35 * chunk + 0.15 * curl * Math.sin(t * 2.2) + 1.35 * curl * t * t - 0.35 * t;
      const z = 0.28 * Math.sin(t * 4.5) * (1 - t * 0.4);
      const r = (0.13 * (1 - t) + 0.025) * chunk;
      const ringBase = mpts.length;
      for (let j = 0; j < ring; j++) {
        const a = (j / ring) * Math.PI * 2 + t * 3;
        const dy = Math.cos(a) * r, dz = Math.sin(a) * r;
        const nl = Math.hypot(dy, dz) || 1;
        const nx = 0, ny = dy / nl, nz = dz / nl;
        pts.push({ x, y: y + dy, z: z + dz, nx, ny, nz });
        mpts.push({ x, y: y + dy, z: z + dz, nx, ny, nz });
      }
      // mesh: around the ring + connect to the previous ring
      for (let j = 0; j < ring; j++) {
        medges.push(ringBase + j, ringBase + (j + 1) % ring);
        if (i > 0) medges.push(ringBase - ring + j, ringBase + j);
      }
    }
  })();

  // Whiskers (skipped for pumpkin head); they ride the head counter-bob too
  const whiskBasePts = pts.length, whiskBaseMpts = mpts.length;
  if (!pumpkinHead) {
    const whiskX = headX + 0.25 * hs + 0.8 * p.snoutLen * hs - 0.15;
    for (const side of [-1, 1]) {
      for (let w = 0; w < 3; w++) {
        const spread = (0.22 + w * 0.2) * p.whiskerLen;
        const droop = 0.05 - w * 0.08;
        const wBase = mpts.length;
        for (let k = 0; k <= 14; k++) {
          const t = k / 14;
          const wx = whiskX + 1.1 * p.whiskerLen * t;
          const wy = 0.12 + droop * t;
          const wz = side * (0.15 + spread * t);
          pts.push({ x: wx, y: wy, z: wz, nx: 0, ny: 1, nz: side * 0.6 });
          mpts.push({ x: wx, y: wy, z: wz, nx: 0, ny: 1, nz: side * 0.6 });
        }
        // mesh: the whisker is a polyline
        for (let k = 0; k < 14; k++) medges.push(wBase + k, wBase + k + 1);
      }
    }
  }
  for (let i = whiskBasePts; i < pts.length; i++) pts[i].head = 1;
  for (let i = whiskBaseMpts; i < mpts.length; i++) mpts[i].head = 1;

  // vertical extent of the build, so the stage and the previews can frame a
  // tall head and the santa hat instead of clipping the pompom
  sceneYMin = Infinity; sceneYMax = -Infinity;
  for (const cloud of [pts, mpts]) {
    for (let i = 0; i < cloud.length; i++) {
      const y = cloud[i].y;
      if (y < sceneYMin) sceneYMin = y;
      if (y > sceneYMax) sceneYMax = y;
    }
  }

  // staggered birth offsets drive the entrance animations
  for (let i = 0; i < pts.length; i++) pts[i].b = Math.random();
  for (let i = 0; i < mpts.length; i++) mpts[i].b = Math.random();
}
buildRat(state.rat);

