"use strict";
/*
 * RAT-ENHANCED MODE — unified rat surface (shared by all three panes).
 *
 * Why this exists: js/rat.js builds the rat as ~20 independent ellipsoid /
 * tube shells and emits EVERY point of every shell, including the ones buried
 * inside other parts. Any renderer that draws that cloud shows the "overlapping
 * spheres" (head shell visible through the body, leg tops inside the belly,
 * ears through the hat). Per-pane fixes (burial tests, normal smoothing) only
 * hide the seams. This module removes them at the source:
 *
 *   1. Rebuild the SAME rat (same state.rat parameters, same formulas as
 *      buildRat) as a signed distance field: one primitive per part,
 *      combined with a polynomial smooth-min so parts blend into one skin
 *      (neck, haunch, leg roots, tail root, cheeks).
 *   2. Mesh that field with surface nets: one closed quad mesh, evenly spaced
 *      vertices, no interior geometry at all.
 *   3. Newton-project every vertex onto the exact field and take the analytic
 *      field gradient as its normal — smooth shading across part joins.
 *   4. Label every vertex with the part it belongs to (nearest primitive), so
 *      panes can still colour the hat, eyes, nose, etc.
 *
 * Santa hat: the hat is hard-unioned (cloth, not flesh) and the ears are NOT
 * built while the hat is on — no ear can poke through the brim. Whiskers are
 * too thin for a field and are returned as polylines.
 *
 * API: window.RatSurface.get(level) -> surface (cached; rebuilt only when
 * state.rat / festive season / level change). level: "fine" (char panes,
 * cell 0.04), "medium" (0.055) or "coarse" (wireframe, cell 0.08). Also api.surface(level) in
 * the harness. Surface fields:
 *   h, nv, nq
 *   pos   Float32Array(3*nv)   vertex positions (world, rat faces +X, up +Y)
 *   nrm   Float32Array(3*nv)   unit outward normals
 *   part  Uint8Array(nv)       index into PARTS
 *   quads Uint32Array(4*nq)    quad vertex indices (consistent winding)
 *   tris  Uint32Array(6*nq)    the quads split into triangles
 *   edges Uint32Array(2*ne)    unique quad edges (for wireframes)
 *   whiskers  [[x,y,z]...][]   polylines, same geometry as rat.js
 *   yMin, yMax, xMin, xMax     bounds of the surface (+ whiskers)
 *   hasHat, pumpkin, buildMs
 *   samples(k) -> {n, pos, nrm, part}  denser surface samples: vertices +
 *                 quad centres (+ edge midpoints when k >= 2), all projected
 *                 onto the field. Cached per k.
 */
(function () {
  const PARTS = ["BODY", "HEAD", "SNOUT", "NOSE", "EAR", "EYE", "LEG", "FOOT", "TAIL", "FUR", "CAP", "STEM"];
  const P = {}; PARTS.forEach((n, i) => (P[n] = i));
  // forced shade per part, mirroring rat.js `f` (nose 1, eyes 0.95, hat fur 1)
  const FORCE = new Float32Array(PARTS.length).fill(-1);
  FORCE[P.NOSE] = 1; FORCE[P.EYE] = 0.95; FORCE[P.FUR] = 1;
  const LEVELS = { fine: 0.04, medium: 0.055, coarse: 0.08 };
  const BIG = 1e9;

  // ---------- primitive distance functions ----------
  // All are bounded approximations (exact sign, near-exact magnitude near the
  // surface), which is all surface nets + Newton projection need.
  function sdEllipsoid(pr, x, y, z) {
    const px = x - pr.cx, py = y - pr.cy, pz = z - pr.cz;
    const k0 = Math.hypot(px / pr.rx, py / pr.ry, pz / pr.rz);
    const k1 = Math.hypot(px / (pr.rx * pr.rx), py / (pr.ry * pr.ry), pz / (pr.rz * pr.rz));
    return k1 > 1e-9 ? (k0 * (k0 - 1)) / k1 : -Math.min(pr.rx, pr.ry, pr.rz);
  }
  // tapered capsule a->b, radius ra -> rb (round-cone approximation)
  function sdTaper(pr, x, y, z) {
    const pax = x - pr.ax, pay = y - pr.ay, paz = z - pr.az;
    let t = (pax * pr.bx + pay * pr.by + paz * pr.bz) * pr.inv;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = Math.hypot(pax - pr.bx * t, pay - pr.by * t, paz - pr.bz * t);
    let r = d - (pr.ra + (pr.rb - pr.ra) * t);
    if (pr.clipY !== undefined) r = Math.max(r, pr.clipY - y); // hat cone: no bulge below the band
    return r;
  }
  // fur band: rounded, scalloped capped cylinder around the head (Y axis)
  function sdBand(pr, x, y, z) {
    const dx = x - pr.cx, dz = z - pr.cz;
    const a = Math.atan2(dz, dx);
    const R = pr.R + pr.scallop * Math.cos(9 * a);
    const dr = Math.hypot(dx, dz) - (R - pr.round);
    const dy = Math.abs(y - pr.cy) - (pr.H - pr.round);
    const mx = dr > 0 ? dr : 0, my = dy > 0 ? dy : 0;
    return Math.min(Math.max(dr, dy), 0) + Math.hypot(mx, my) - pr.round;
  }
  // pumpkin: squashed ellipsoid with cos(5u) lobes around Y
  function sdPumpkin(pr, x, y, z) {
    const px = x - pr.cx, py = y - pr.cy, pz = z - pr.cz;
    const ridge = 1 + pr.amp * Math.cos(pr.lobes * Math.atan2(pz, px));
    const rx = pr.rx * ridge, rz = pr.rz * ridge, ry = pr.ry;
    const k0 = Math.hypot(px / rx, py / ry, pz / rz);
    const k1 = Math.hypot(px / (rx * rx), py / (ry * ry), pz / (rz * rz));
    return k1 > 1e-9 ? (k0 * (k0 - 1)) / k1 : -Math.min(rx, ry, rz);
  }
  const SD = { ell: sdEllipsoid, taper: sdTaper, band: sdBand, pumpkin: sdPumpkin };

  // polynomial smooth min (k = blend radius); k <= 0 is a hard union
  function smin(a, b, k) {
    if (k <= 0) return a < b ? a : b;
    const h = k - Math.abs(a - b);
    if (h <= 0) return a < b ? a : b;
    return (a < b ? a : b) - (h * h) / (4 * k);
  }

  // ---------- primitives from state.rat (mirrors buildRat in js/rat.js) ----------
  function ell(list, part, k, cx, cy, cz, rx, ry, rz) {
    list.push({ kind: "ell", part, k, cx, cy, cz, rx, ry, rz,
      lo: [cx - rx, cy - ry, cz - rz], hi: [cx + rx, cy + ry, cz + rz] });
  }
  function taper(list, part, k, a, b, ra, rb, extra) {
    const bx = b[0] - a[0], by = b[1] - a[1], bz = b[2] - a[2];
    const L2 = bx * bx + by * by + bz * bz || 1e-9;
    const r = Math.max(ra, rb);
    const pr = { kind: "taper", part, k, ax: a[0], ay: a[1], az: a[2], bx, by, bz, inv: 1 / L2, ra, rb,
      lo: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.min(a[2], b[2]) - r],
      hi: [Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r, Math.max(a[2], b[2]) + r] };
    if (extra) Object.assign(pr, extra);
    list.push(pr);
  }
  // a polyline of tapered capsules through points pts[i] with radii rs[i]
  function chain(list, part, k, ptsArr, rs, extra) {
    for (let i = 0; i + 1 < ptsArr.length; i++) taper(list, part, k, ptsArr[i], ptsArr[i + 1], rs[i], rs[i + 1], extra);
  }

  function buildPrims(p, h, season) {
    const prims = [];
    const whiskers = [];
    const chunk = p.bodyChunk, len = p.bodyLen, hs = p.headSize;
    const bodyRx = 1.55 * len, bodyRy = 0.95 * chunk, bodyRz = 0.85 * chunk;
    const headX = bodyRx + 0.35 * hs, headY = 0.28;
    const rMin = 0.75 * h; // thinner tubes would fall between grid samples
    const pumpkin = season === "HALLOWEEN";
    const hasHat = season === "CHRISTMAS";

    // torso: body + rear haunch, generously blended into one bean
    ell(prims, P.BODY, 0, 0, 0, 0, bodyRx, bodyRy, bodyRz);
    ell(prims, P.BODY, 0.35, -1.0 * len, 0.05, 0, 1.15 * len, 0.8 * chunk, 0.72 * chunk);

    if (pumpkin) {
      const prx = 0.68 * hs, pry = 0.55 * hs, prz = 0.72 * hs;
      const amp = 0.13;
      prims.push({ kind: "pumpkin", part: P.HEAD, k: 0.18, cx: headX, cy: headY, cz: 0,
        rx: prx, ry: pry, rz: prz, amp, lobes: 5,
        lo: [headX - prx * (1 + amp), headY - pry, -prz * (1 + amp)],
        hi: [headX + prx * (1 + amp), headY + pry, prz * (1 + amp)] });
      const stemH = 0.22 * hs, stemR = 0.08 * hs;
      taper(prims, P.STEM, 0.03, [headX + 0.05 * hs, headY + pry - 0.05 * hs, 0],
        [headX + 0.05 * hs, headY + pry + stemH, 0], Math.max(stemR, rMin), Math.max(stemR * 0.6, rMin));
    } else {
      // head + cheek: the head blends into the torso as a neck
      ell(prims, P.HEAD, 0.32, headX, headY, 0, 0.72 * hs, 0.6 * hs, 0.6 * hs);
      ell(prims, P.HEAD, 0.16, headX + 0.25 * hs, 0.1, 0, 0.45 * hs, 0.4 * hs, 0.42 * hs);
      // snout: same quadratic taper as rat.js, sampled into capsule segments
      const baseX = headX + 0.25 * hs, baseY = 0.18 * hs;
      const tipX = baseX + 0.8 * p.snoutLen * hs, tipY = 0.02;
      const sp = [], sr = [];
      for (let i = 0; i <= 6; i++) {
        const t = i / 6;
        sp.push([baseX + (tipX - baseX) * t, baseY + (tipY - baseY) * t, 0]);
        sr.push(Math.max((0.34 * (1 - t) * (1 - t) + 0.03) * hs, rMin));
      }
      chain(prims, P.SNOUT, 0.1, sp, sr);
      ell(prims, P.NOSE, 0.03, tipX + 0.02, tipY, 0, 0.07 * hs, 0.06 * hs, 0.06 * hs);
      // ears: only without the hat (they would pierce the brim / show under it)
      if (!hasHat) {
        for (const side of [-1, 1]) {
          const e = p.earSize;
          ell(prims, P.EAR, 0.06, headX - 0.05 * hs, headY + 0.64 * hs, side * 0.48 * hs,
            0.16 * e, 0.34 * e, Math.max(0.1 * e, rMin));
          ell(prims, P.EAR, 0.04, headX - 0.05 * hs, headY + 0.64 * hs, side * 0.52 * hs,
            0.2 * e, 0.4 * e, Math.max(0.06 * e, rMin));
        }
      }
      for (const side of [-1, 1]) {
        const e = p.eyeSize;
        ell(prims, P.EYE, 0.02, headX + 0.38 * hs, headY + 0.14 * hs, side * 0.38 * hs,
          0.1 * e, 0.11 * e, 0.1 * e);
      }
      // whiskers: polylines (identical to rat.js), not part of the field
      const whiskX = headX + 0.25 * hs + 0.8 * p.snoutLen * hs - 0.15;
      for (const side of [-1, 1]) {
        for (let w = 0; w < 3; w++) {
          const spread = (0.22 + w * 0.2) * p.whiskerLen;
          const droop = 0.05 - w * 0.08;
          const line = [];
          for (let k = 0; k <= 14; k++) {
            const t = k / 14;
            line.push([whiskX + 1.1 * p.whiskerLen * t, 0.12 + droop * t, side * (0.15 + spread * t)]);
          }
          whiskers.push(line);
        }
      }
    }

    // legs + feet
    const legRy = 0.55 * p.legLen;
    const legCy = -(0.4 * chunk + legRy);
    for (const lx of [0.75 * bodyRx, -0.6 * bodyRx]) {
      for (const side of [-1, 1]) {
        ell(prims, P.LEG, 0.14, lx, legCy, side * 0.48 * chunk, 0.15, legRy, 0.15);
        ell(prims, P.FOOT, 0.06, lx + 0.12, legCy - legRy + 0.09, side * 0.48 * chunk, 0.16, 0.09, 0.13);
      }
    }

    // tail: same spine + taper as rat.js, as a capsule chain
    {
      const segs = 24;
      const x0 = -1.45 * len, span = 2.9 * p.tailLen, curl = p.tailCurl;
      const tp = [], tr = [];
      for (let i = 0; i <= segs; i++) {
        const t = i / segs;
        tp.push([
          x0 - span * t,
          -0.35 * chunk + 0.15 * curl * Math.sin(t * 2.2) + 1.35 * curl * t * t - 0.35 * t,
          0.28 * Math.sin(t * 4.5) * (1 - t * 0.4),
        ]);
        tr.push(Math.max((0.13 * (1 - t) + 0.025) * chunk, rMin));
      }
      // only the root segment blends into the haunch; the rest stay crisp
      taper(prims, P.TAIL, 0.12, tp[0], tp[1], tr[0], tr[1]);
      chain(prims, P.TAIL, 0.02, tp.slice(1), tr.slice(1));
    }

    // santa hat: hard union (cloth sits ON the head, it does not melt into it)
    if (hasHat) {
      const brimR = 0.92 * hs, bandHalf = 0.17 * hs, crownY = headY + 0.77 * hs;
      const coneH = 1.15 * hs, tilt = 0.55;
      const tipX = headX - 0.62 * tilt, tipY = crownY + coneH, tipZ = 0.55 * tilt;
      const R = brimR + 0.03 * hs;
      prims.push({ kind: "band", part: P.FUR, k: 0, cx: headX, cy: crownY, cz: 0,
        R, H: bandHalf, round: 0.07 * hs, scallop: 0.022 * hs,
        lo: [headX - R - 0.03, crownY - bandHalf, -R - 0.03], hi: [headX + R + 0.03, crownY + bandHalf, R + 0.03] });
      const cp = [], cr = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        cp.push([headX + (tipX - headX) * t, crownY + coneH * t, tipZ * t * t]);
        cr.push(Math.max(brimR * 0.9 * (1 - t) + 0.03 * hs, rMin));
      }
      chain(prims, P.CAP, 0, cp, cr, { clipY: crownY - 0.5 * bandHalf });
      const pom = 0.19 * hs;
      ell(prims, P.FUR, 0, tipX, tipY + pom * 0.6, tipZ, pom, pom, pom);
    }
    return { prims, whiskers, hasHat, pumpkin };
  }

  // ---------- field evaluation ----------
  // Exactly the combination the grid uses: primitives in order, each folded in
  // with smin inside its (k-padded) box. Also reports the nearest primitive.
  function makeField(prims, pad) {
    for (const pr of prims) {
      const m = pr.k + pad;
      pr.blo = [pr.lo[0] - m, pr.lo[1] - m, pr.lo[2] - m];
      pr.bhi = [pr.hi[0] + m, pr.hi[1] + m, pr.hi[2] + m];
      pr.fn = SD[pr.kind];
    }
    let lastPart = 0;
    function field(x, y, z) {
      let d = BIG, best = BIG;
      for (let i = 0; i < prims.length; i++) {
        const pr = prims[i];
        if (x < pr.blo[0] || y < pr.blo[1] || z < pr.blo[2] || x > pr.bhi[0] || y > pr.bhi[1] || z > pr.bhi[2]) continue;
        const di = pr.fn(pr, x, y, z);
        d = smin(d, di, pr.k);
        // eyes/nose win ties so they keep their identity where they blend
        const score = pr.part === P.EYE || pr.part === P.NOSE ? di - 0.01 : di;
        if (score < best) { best = score; lastPart = pr.part; }
      }
      return d;
    }
    return { field, part: () => lastPart };
  }

  // ---------- surface nets ----------
  function mesh(build, h) {
    const t0 = performance.now();
    const { prims } = build;
    const pad = 2 * h;
    const F = makeField(prims, pad);
    // grid bounds = union of primitive boxes + padding
    const lo = [BIG, BIG, BIG], hi = [-BIG, -BIG, -BIG];
    for (const pr of prims) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], pr.lo[a] - pad); hi[a] = Math.max(hi[a], pr.hi[a] + pad);
    }
    const nx = Math.ceil((hi[0] - lo[0]) / h) + 1, ny = Math.ceil((hi[1] - lo[1]) / h) + 1, nz = Math.ceil((hi[2] - lo[2]) / h) + 1;
    const sx = 1, sy = nx, sz = nx * ny;
    const D = new Float32Array(nx * ny * nz).fill(BIG);
    // splat each primitive into its own box only (cheap: most of the grid is air)
    for (const pr of prims) {
      const i0 = Math.max(0, Math.floor((pr.blo[0] - lo[0]) / h)), i1 = Math.min(nx - 1, Math.ceil((pr.bhi[0] - lo[0]) / h));
      const j0 = Math.max(0, Math.floor((pr.blo[1] - lo[1]) / h)), j1 = Math.min(ny - 1, Math.ceil((pr.bhi[1] - lo[1]) / h));
      const k0 = Math.max(0, Math.floor((pr.blo[2] - lo[2]) / h)), k1 = Math.min(nz - 1, Math.ceil((pr.bhi[2] - lo[2]) / h));
      const fn = pr.fn, k = pr.k;
      for (let kk = k0; kk <= k1; kk++) {
        const z = lo[2] + kk * h;
        for (let j = j0; j <= j1; j++) {
          const y = lo[1] + j * h;
          let idx = kk * sz + j * sy + i0;
          for (let i = i0; i <= i1; i++, idx++) {
            const x = lo[0] + i * h;
            if (x < pr.blo[0] || y < pr.blo[1] || z < pr.blo[2] || x > pr.bhi[0] || y > pr.bhi[1] || z > pr.bhi[2]) continue;
            D[idx] = smin(D[idx], fn(pr, x, y, z), k);
          }
        }
      }
    }

    // one vertex per sign-changing cell: mean of its edge crossings
    const cx = nx - 1, cy = ny - 1, cz = nz - 1;
    const cellV = new Int32Array(cx * cy * cz).fill(-1);
    const vx = [];
    const CORNER = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const cv = new Float32Array(8);
    for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
      let mask = 0;
      for (let c = 0; c < 8; c++) {
        const o = CORNER[c];
        const v = D[(k + o[2]) * sz + (j + o[1]) * sy + i + o[0]];
        cv[c] = v;
        if (v < 0) mask |= 1 << c;
      }
      if (mask === 0 || mask === 255) continue;
      let ax = 0, ay = 0, az = 0, cnt = 0;
      for (const [a, b] of EDGES) {
        const va = cv[a], vb = cv[b];
        if ((va < 0) === (vb < 0)) continue;
        const t = va / (va - vb);
        const A = CORNER[a], B = CORNER[b];
        ax += A[0] + (B[0] - A[0]) * t; ay += A[1] + (B[1] - A[1]) * t; az += A[2] + (B[2] - A[2]) * t;
        cnt++;
      }
      cellV[k * cx * cy + j * cx + i] = vx.length / 3;
      vx.push(lo[0] + (i + ax / cnt) * h, lo[1] + (j + ay / cnt) * h, lo[2] + (k + az / cnt) * h);
    }

    // one quad per sign-changing grid edge, joining the 4 cells around it
    const quads = [];
    const cell = (i, j, k) => cellV[k * cx * cy + j * cx + i];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const v0 = D[k * sz + j * sy + i];
      const in0 = v0 < 0;
      // +X edge: cells (i, j-1..j, k-1..k)
      if (i < cx && j > 0 && k > 0 && j < cy && k < cz) {
        if (in0 !== (D[k * sz + j * sy + i + 1] < 0)) {
          const a = cell(i, j - 1, k - 1), b = cell(i, j, k - 1), c = cell(i, j, k), d = cell(i, j - 1, k);
          if (a >= 0 && b >= 0 && c >= 0 && d >= 0) in0 ? quads.push(a, b, c, d) : quads.push(a, d, c, b);
        }
      }
      // +Y edge: cells (i-1..i, j, k-1..k)
      if (j + 1 < ny && i > 0 && k > 0 && i < cx && k < cz && j < cy) {
        if (in0 !== (D[k * sz + (j + 1) * sy + i] < 0)) {
          const a = cell(i - 1, j, k - 1), b = cell(i - 1, j, k), c = cell(i, j, k), d = cell(i, j, k - 1);
          if (a >= 0 && b >= 0 && c >= 0 && d >= 0) in0 ? quads.push(a, b, c, d) : quads.push(a, d, c, b);
        }
      }
      // +Z edge: cells (i-1..i, j-1..j, k)
      if (k + 1 < nz && i > 0 && j > 0 && i < cx && j < cy && k < cz) {
        if (in0 !== (D[(k + 1) * sz + j * sy + i] < 0)) {
          const a = cell(i - 1, j - 1, k), b = cell(i, j - 1, k), c = cell(i, j, k), d = cell(i - 1, j, k);
          if (a >= 0 && b >= 0 && c >= 0 && d >= 0) in0 ? quads.push(a, b, c, d) : quads.push(a, d, c, b);
        }
      }
    }

    // project onto the exact field + analytic normals + part labels
    const nv = vx.length / 3;
    const pos = new Float32Array(vx);
    const nrm = new Float32Array(nv * 3);
    const part = new Uint8Array(nv);
    const e = h * 0.25;
    const grad = (x, y, z, out) => {
      out[0] = F.field(x + e, y, z) - F.field(x - e, y, z);
      out[1] = F.field(x, y + e, z) - F.field(x, y - e, z);
      out[2] = F.field(x, y, z + e) - F.field(x, y, z - e);
      const l = Math.hypot(out[0], out[1], out[2]) || 1;
      out[0] /= l; out[1] /= l; out[2] /= l;
    };
    const g = [0, 0, 0];
    for (let v = 0; v < nv; v++) {
      let x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      for (let it = 0; it < 2; it++) {
        const d = F.field(x, y, z);
        if (Math.abs(d) > h) break; // far from the surface: keep the net vertex
        grad(x, y, z, g);
        x -= g[0] * d; y -= g[1] * d; z -= g[2] * d;
      }
      pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
      grad(x, y, z, g);
      nrm[v * 3] = g[0]; nrm[v * 3 + 1] = g[1]; nrm[v * 3 + 2] = g[2];
      F.field(x, y, z);
      part[v] = F.part();
    }

    const nq = quads.length / 4;
    const Q = new Uint32Array(quads);
    const tris = new Uint32Array(nq * 6);
    for (let q = 0; q < nq; q++) {
      const a = Q[q * 4], b = Q[q * 4 + 1], c = Q[q * 4 + 2], d = Q[q * 4 + 3];
      tris.set([a, b, c, a, c, d], q * 6);
    }
    // unique edges
    const seen = new Set();
    const edges = [];
    for (let q = 0; q < nq; q++) for (let s = 0; s < 4; s++) {
      let a = Q[q * 4 + s], b = Q[q * 4 + ((s + 1) & 3)];
      if (a > b) { const t = a; a = b; b = t; }
      const key = a * 1048576 + b;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(a, b);
    }

    let yMin = BIG, yMax = -BIG, xMin = BIG, xMax = -BIG;
    for (let v = 0; v < nv; v++) {
      const x = pos[v * 3], y = pos[v * 3 + 1];
      if (y < yMin) yMin = y; if (y > yMax) yMax = y;
      if (x < xMin) xMin = x; if (x > xMax) xMax = x;
    }
    for (const line of build.whiskers) for (const [x, y] of line) {
      if (y < yMin) yMin = y; if (y > yMax) yMax = y;
      if (x < xMin) xMin = x; if (x > xMax) xMax = x;
    }

    const surf = {
      h, nv, nq, pos, nrm, part, quads: Q, tris, edges: new Uint32Array(edges),
      whiskers: build.whiskers, hasHat: build.hasHat, pumpkin: build.pumpkin,
      yMin, yMax, xMin, xMax, PARTS, P, FORCE,
      grid: [nx, ny, nz], buildMs: 0,
    };
    const sampleCache = {};
    // denser, still exactly-on-surface samples for the char panes
    surf.samples = function (k) {
      k = k >= 2 ? 2 : 1;
      if (sampleCache[k]) return sampleCache[k];
      const xs = Array.from(pos), ns = Array.from(nrm), ps = Array.from(part);
      const add = (x, y, z) => {
        for (let it = 0; it < 2; it++) {
          const d = F.field(x, y, z);
          grad(x, y, z, g);
          x -= g[0] * d; y -= g[1] * d; z -= g[2] * d;
        }
        grad(x, y, z, g);
        F.field(x, y, z);
        xs.push(x, y, z); ns.push(g[0], g[1], g[2]); ps.push(F.part());
      };
      for (let q = 0; q < nq; q++) {
        let x = 0, y = 0, z = 0;
        for (let s = 0; s < 4; s++) { const v = Q[q * 4 + s]; x += pos[v * 3]; y += pos[v * 3 + 1]; z += pos[v * 3 + 2]; }
        add(x / 4, y / 4, z / 4);
      }
      if (k === 2) {
        const E = surf.edges;
        for (let i = 0; i < E.length; i += 2) {
          const a = E[i], b = E[i + 1];
          add((pos[a * 3] + pos[b * 3]) / 2, (pos[a * 3 + 1] + pos[b * 3 + 1]) / 2, (pos[a * 3 + 2] + pos[b * 3 + 2]) / 2);
        }
      }
      return (sampleCache[k] = {
        n: ps.length, pos: new Float32Array(xs), nrm: new Float32Array(ns), part: new Uint8Array(ps),
      });
    };
    // iso-contour slices of the ONE surface: planes axis = m * step. Rings run
    // continuously across part joins (there is only one skin), so they read as a
    // 3D-scan wireframe with no per-part hoops. Returns segment endpoints,
    // interpolated normals and a part id per segment. Cached per axis+step.
    const contourCache = {};
    surf.contours = function (axis, step) {
      const key = axis + ":" + step;
      if (contourCache[key]) return contourCache[key];
      const ax = axis === "x" ? 0 : axis === "y" ? 1 : 2;
      const seg = [], sn = [], sp = [];
      const T = tris;
      const cross = (a, b, c, out) => {
        const fa = pos[a * 3 + ax] - c, fb = pos[b * 3 + ax] - c;
        if ((fa < 0) === (fb < 0)) return false;
        const t = fa / (fa - fb);
        for (let i = 0; i < 3; i++) {
          out.p[i] = pos[a * 3 + i] + (pos[b * 3 + i] - pos[a * 3 + i]) * t;
          out.n[i] = nrm[a * 3 + i] + (nrm[b * 3 + i] - nrm[a * 3 + i]) * t;
        }
        out.part = t < 0.5 ? part[a] : part[b];
        return true;
      };
      const e0 = { p: [0, 0, 0], n: [0, 0, 0], part: 0 }, e1 = { p: [0, 0, 0], n: [0, 0, 0], part: 0 }, e2 = { p: [0, 0, 0], n: [0, 0, 0], part: 0 };
      for (let t = 0; t < T.length; t += 3) {
        const a = T[t], b = T[t + 1], c = T[t + 2];
        const va = pos[a * 3 + ax], vb = pos[b * 3 + ax], vc = pos[c * 3 + ax];
        const m0 = Math.ceil(Math.min(va, vb, vc) / step), m1 = Math.floor(Math.max(va, vb, vc) / step);
        for (let m = m0; m <= m1; m++) {
          const cv = m * step;
          const hits = [];
          if (cross(a, b, cv, e0)) hits.push(e0);
          if (cross(b, c, cv, e1)) hits.push(e1);
          if (hits.length < 2 && cross(c, a, cv, e2)) hits.push(e2);
          if (hits.length < 2) continue;
          const [p, q] = hits;
          seg.push(p.p[0], p.p[1], p.p[2], q.p[0], q.p[1], q.p[2]);
          const l0 = Math.hypot(p.n[0], p.n[1], p.n[2]) || 1, l1 = Math.hypot(q.n[0], q.n[1], q.n[2]) || 1;
          sn.push(p.n[0] / l0, p.n[1] / l0, p.n[2] / l0, q.n[0] / l1, q.n[1] / l1, q.n[2] / l1);
          sp.push(p.part);
        }
      }
      return (contourCache[key] = { n: sp.length, seg: new Float32Array(seg), nrm: new Float32Array(sn), part: new Uint8Array(sp) });
    };
    surf.field = F.field;
    surf.buildMs = performance.now() - t0;
    return surf;
  }

  // ---------- cache ----------
  const cache = {};
  function seasonNow() {
    try { return typeof festiveSeason === "function" ? festiveSeason() : null; } catch (_) { return null; }
  }
  function get(level) {
    const h = LEVELS[level] || (typeof level === "number" ? level : LEVELS.fine);
    const p = (typeof state !== "undefined" && state.rat) || {};
    const season = seasonNow();
    const sig = JSON.stringify(p) + "|" + season + "|" + h;
    const c = cache[h];
    if (c && c.sig === sig) return c.surf;
    const surf = mesh(buildPrims(p, h, season), h);
    surf.sig = sig;
    cache[h] = { sig, surf };
    return surf;
  }

  window.RatSurface = { get, PARTS, P, FORCE, LEVELS };
})();
