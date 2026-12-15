// Route search and swept pose checks are shared by the synchronous
// manager and its planning worker. Keep this module free of scene objects.
import {
  AGF_SPECS, CHARGER_SPECS, NE_FLATLAND_SITE, RACK_SPECS, STAND_SPECS,
  headingForward, headingRight, localToWorld2D,
} from "./warehouse_specs.js";
import { advanceAgfProjection, wrapHeading, wrapPi } from "./warehouse_kinematics.js";

export const AGF_CARRIED_TRANSIT_FORK_Z = 0.085;
export const AGF_EMPTY_TRANSIT_FORK_Z = AGF_SPECS.forkMinZ;
export const AGF_HULL_CORNERS = Object.freeze([
  Object.freeze([-0.57, -1.93]),
  Object.freeze([0.57, -1.93]),
  Object.freeze([-0.57, 0.15]),
  Object.freeze([0.57, 0.15]),
  Object.freeze([-0.34, 1.30]),
  Object.freeze([0.34, 1.30]),
]);
export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function finiteOr(v, fb) {
  return typeof v === "number" && Number.isFinite(v) ? v : fb;
}

export function worldToLocalPoint(wx, wy, cx, cy, heading = 0) {
  const dx = wx - cx;
  const dy = wy - cy;
  const c = Math.cos(heading);
  const s = Math.sin(heading);
  return {
    x: dx * c - dy * s,
    y: dx * s + dy * c,
  };
}

export function segmentIntersectsAabb2D(ax, ay, bx, by, box, pad = 0) {
  const minX = box.x0 - pad;
  const maxX = box.x1 + pad;
  const minY = box.y0 - pad;
  const maxY = box.y1 + pad;
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const checks = [
    [-dx, ax - minX],
    [dx, maxX - ax],
    [-dy, ay - minY],
    [dy, maxY - ay],
  ];
  for (let i = 0; i < 4; i++) {
    const p = checks[i][0];
    const q = checks[i][1];
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

export function pointToObstacleDist(px, py, b) {
  if (b.obb) {
    const o = b.obb;
    const lp = worldToLocalPoint(px, py, o.cx, o.cy, o.heading);
    const cx = clamp(lp.x, -o.halfW, o.halfW);
    const cy = clamp(lp.y, -o.halfL, o.halfL);
    return Math.hypot(lp.x - cx, lp.y - cy);
  }
  const cx = clamp(px, b.x0, b.x1);
  const cy = clamp(py, b.y0, b.y1);
  return Math.hypot(px - cx, py - cy);
}

export function segmentIntersectsObstacle2D(ax, ay, bx, by, b, pad = 0) {
  if (b.obb) {
    const o = b.obb;
    const la = worldToLocalPoint(ax, ay, o.cx, o.cy, o.heading);
    const lb = worldToLocalPoint(bx, by, o.cx, o.cy, o.heading);
    return segmentIntersectsAabb2D(
      la.x, la.y, lb.x, lb.y,
      { x0: -o.halfW, x1: o.halfW, y0: -o.halfL, y1: o.halfL },
      pad,
    );
  }
  return segmentIntersectsAabb2D(ax, ay, bx, by, b, pad);
}

export function pointToSegDist2D(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const OBS_META_CACHE = new WeakMap();
export const EMPTY_ARC_CTX = Object.freeze({});
const AGF_CORNER_LX = new Float64Array([-0.57, 0.57, -0.57, 0.57, -0.34, 0.34]);
const AGF_CORNER_LY = new Float64Array([-1.93, -1.93, 0.15, 0.15, 1.30, 1.30]);

export function buildObsMeta(obstacles) {
  if (!Array.isArray(obstacles)) return [];
  let cached = OBS_META_CACHE.get(obstacles);
  if (cached) return cached;
  const n = obstacles.length;
  const meta = new Array(n);
  for (let i = 0; i < n; i++) {
    const b = obstacles[i];
    if (!b) { meta[i] = null; continue; }
    if (b.obb) {
      const o = b.obb;
      const c = Math.cos(o.heading);
      const s = Math.sin(o.heading);
      const ac = Math.abs(c);
      const asv = Math.abs(s);
      const rx = o.halfW * ac + o.halfL * asv;
      const ry = o.halfW * asv + o.halfL * ac;
      const rawHw = finiteOr(o.rawHalfW, o.halfW);
      const rawHl = finiteOr(o.rawHalfL, o.halfL);
      const hasRawBounds = rawHw < o.halfW - 1e-6 || rawHl < o.halfL - 1e-6;
      const obMaxZ = finiteOr(
        b.maxZ,
        b.kind === "rack"
          ? RACK_SPECS.uprightHeightM
          : (b.kind === "stand" || b.kind === "liftTable")
            ? STAND_SPECS.railHeightM
            : b.kind === "charger"
              ? CHARGER_SPECS.heightM
              : b.kind === "container"
                ? 2.896
                : Infinity,
      );
      let rawMeta = null;
      if (hasRawBounds) {
        const rawRx = rawHw * ac + rawHl * asv;
        const rawRy = rawHw * asv + rawHl * ac;
        rawMeta = {
          isObb: true,
          id: b.id,
          cx: o.cx,
          cy: o.cy,
          h: o.heading,
          hw: rawHw,
          hl: rawHl,
          uX: c,
          uY: -s,
          vX: s,
          vY: c,
          minX: o.cx - rawRx,
          maxX: o.cx + rawRx,
          minY: o.cy - rawRy,
          maxY: o.cy + rawRy,
          kind: b.kind,
          maxZ: obMaxZ,
        };
      }
      meta[i] = {
        isObb: true,
        id: b.id,
        cx: o.cx,
        cy: o.cy,
        h: o.heading,
        hw: o.halfW,
        hl: o.halfL,
        uX: c,
        uY: -s,
        vX: s,
        vY: c,
        minX: o.cx - rx,
        maxX: o.cx + rx,
        minY: o.cy - ry,
        maxY: o.cy + ry,
        kind: b.kind,
        maxZ: obMaxZ,
        rawMeta,
      };
    } else {
      const obMaxZ = finiteOr(
        b.maxZ,
        b.kind === "rack"
          ? RACK_SPECS.uprightHeightM
          : (b.kind === "stand" || b.kind === "liftTable")
            ? STAND_SPECS.railHeightM
            : b.kind === "charger"
              ? CHARGER_SPECS.heightM
              : b.kind === "container"
                ? 2.896
                : Infinity,
      );
      meta[i] = {
        isObb: false,
        id: b.id,
        cx: (b.x0 + b.x1) * 0.5,
        cy: (b.y0 + b.y1) * 0.5,
        h: 0,
        hw: (b.x1 - b.x0) * 0.5,
        hl: (b.y1 - b.y0) * 0.5,
        uX: 1,
        uY: 0,
        vX: 0,
        vY: 1,
        minX: b.x0,
        maxX: b.x1,
        minY: b.y0,
        maxY: b.y1,
        kind: b.kind,
        maxZ: obMaxZ,
      };
    }
  }
  OBS_META_CACHE.set(obstacles, meta);
  return meta;
}

function pointToMetaDist(px, py, m) {
  if (!m.isObb) {
    const dx = px < m.minX ? m.minX - px : (px > m.maxX ? px - m.maxX : 0);
    const dy = py < m.minY ? m.minY - py : (py > m.maxY ? py - m.maxY : 0);
    // On a side of an axis-aligned obstacle the other component is
    // exactly zero. Reserve the norm for points beyond a corner.
    return dx === 0 ? dy : dy === 0 ? dx : Math.hypot(dx, dy);
  }
  const dx = px - m.cx;
  const dy = py - m.cy;
  const lx = dx * m.uX + dy * m.uY;
  const ly = dx * m.vX + dy * m.vY;
  const clx = lx < -m.hw ? -m.hw : (lx > m.hw ? m.hw : lx);
  const cly = ly < -m.hl ? -m.hl : (ly > m.hl ? m.hl : ly);
  if (lx === clx) return Math.abs(ly - cly);
  if (ly === cly) return Math.abs(lx - clx);
  return Math.hypot(lx - clx, ly - cly);
}

// The running corner checks only compare distances up to 4 cm. Keep
// a 5 cm band around each box for rounding and the exact radial check.
// Test the physical and padded bounds independently for turned containers.
function cornerDistance(x, y, ob) {
  if (x < ob.minX - 0.05 || x > ob.maxX + 0.05 ||
      y < ob.minY - 0.05 || y > ob.maxY + 0.05) return Infinity;
  return pointToMetaDist(x, y, ob);
}

function satOverlap2DPre(ax, ay, aUx, aUy, aVx, aVy, ahw, ahl, ob) {
  const dx = ob.cx - ax;
  const dy = ob.cy - ay;
  const bUx = ob.uX;
  const bUy = ob.uY;
  const bVx = ob.vX;
  const bVy = ob.vY;
  const bhw = ob.hw;
  const bhl = ob.hl;
  const dotAU_BU = Math.abs(aUx * bUx + aUy * bUy);
  const dotAU_BV = Math.abs(aUx * bVx + aUy * bVy);
  if (Math.abs(dx * aUx + dy * aUy) >= ahw + bhw * dotAU_BU + bhl * dotAU_BV - 1e-4) return false;
  const dotAV_BU = Math.abs(aVx * bUx + aVy * bUy);
  const dotAV_BV = Math.abs(aVx * bVx + aVy * bVy);
  if (Math.abs(dx * aVx + dy * aVy) >= ahl + bhw * dotAV_BU + bhl * dotAV_BV - 1e-4) return false;
  if (Math.abs(dx * bUx + dy * bUy) >= ahw * dotAU_BU + ahl * dotAV_BU + bhw - 1e-4) return false;
  if (Math.abs(dx * bVx + dy * bVy) >= ahw * dotAU_BV + ahl * dotAV_BV + bhl - 1e-4) return false;
  return true;
}

export function isAgfPoseObbClear(
  wx,
  wy,
  heading,
  obstacles,
  margin = 0.002,
  obsMetaPre = null,
  carriedWcid = 0,
  forkHeightM = AGF_EMPTY_TRANSIT_FORK_Z,
  ignoreId = null,
) {
  const meta = obsMetaPre || buildObsMeta(obstacles);
  const s = Math.sin(heading);
  const c = Math.cos(heading);
  const chX = wx - 0.89 * s;
  const chY = wy - 0.89 * c;
  const fkX = wx + 0.725 * s;
  const fkY = wy + 0.725 * c;
  const hasPallet = Boolean(carriedWcid);
  const palX = hasPallet ? wx + AGF_SPECS.cargoCenterY * s : 0;
  const palY = hasPallet ? wy + AGF_SPECS.cargoCenterY * c : 0;
  const palZ = finiteOr(forkHeightM, hasPallet ? AGF_CARRIED_TRANSIT_FORK_Z : AGF_EMPTY_TRANSIT_FORK_Z);
  const aUx = c;
  const aUy = -s;
  const aVx = s;
  const aVy = c;
  const chHw = 0.57 + margin;
  const chHl = 1.04 + margin;
  const fkHw = 0.34 + margin;
  const fkHl = 0.575 + margin;
  const palHw = 0.55 + margin;
  const palHl = 0.55 + margin;
  const boundR = 2.02 + margin;
  const hasIgnore = ignoreId !== null && ignoreId !== undefined;
  const ignoreNum = typeof ignoreId === "number" ? (ignoreId >>> 0) : null;
  for (let i = 0; i < meta.length; i++) {
    const ob = meta[i];
    if (!ob) continue;
    if (hasIgnore && (ob.id === ignoreId || (ignoreNum !== null && typeof ob.id === "number" && (ob.id >>> 0) === ignoreNum))) {
      continue;
    }
    if (wx + boundR < ob.minX || wx - boundR > ob.maxX || wy + boundR < ob.minY || wy - boundR > ob.maxY) continue;
    if (satOverlap2DPre(chX, chY, aUx, aUy, aVx, aVy, chHw, chHl, ob)) return false;
    if (satOverlap2DPre(fkX, fkY, aUx, aUy, aVx, aVy, fkHw, fkHl, ob)) return false;
    if (
      hasPallet &&
      palZ <= (ob.maxZ ?? Infinity) + 0.005
    ) {
      const palOb = (ob.kind === "container" && ob.rawMeta) ? ob.rawMeta : ob;
      const palExtra = (ob.kind === "container" && ob.rawMeta) ? 0.004 : 0;
      if (satOverlap2DPre(palX, palY, aUx, aUy, aVx, aVy, palHw + palExtra, palHl + palExtra, palOb)) {
        return false;
      }
    }
  }
  return true;
}

// The required 60 Hz run must reach each waypoint before its horizon.
// Until the truck gets to a waypoint, its speed cannot exceed its
// initial magnitude or the largest command limit so far. Later, faster
// commands cannot help it reach that point. Allow the largest skip
// tolerance (including the driver's 0.45 m advance) and rounding room.
function outsideTravelRange(st, wps, initialSpeed, steps) {
  let speed = Math.abs(initialSpeed);
  const seconds = Math.ceil(steps) / 60;
  for (const wp of wps) {
    if (!Number.isFinite(wp.speedLimit) || wp.speedLimit < 0 ||
        !Number.isFinite(wp.x) || !Number.isFinite(wp.y)) break;
    speed = Math.max(speed, wp.speedLimit);
    const skip = Math.max(1.25, AGF_SPECS.dockPosTolM, Number.isFinite(wp.skipTol) ? wp.skipTol : 0);
    if (Math.hypot(wp.x - st.x, wp.y - st.y) > speed * seconds + skip + 0.001) return true;
  }
  return false;
}

export function createWarehouseRouter({ getLayout, getStaticObstacles, racks, stands, liftTables }) {
  function minDistanceToObstacles(px, py, obstacles, ignoreId = null) {
    let minDist = Infinity;
    const hasIgnore = ignoreId !== null && ignoreId !== undefined;
    const ignoreNum = typeof ignoreId === "number" ? (ignoreId >>> 0) : null;
    for (let i = 0; i < obstacles.length; i++) {
      const b = obstacles[i];
      if (!b) continue;
      if (hasIgnore && (b.id === ignoreId || (ignoreNum !== null && typeof b.id === "number" && (b.id >>> 0) === ignoreNum))) {
        continue;
      }
      const d = pointToObstacleDist(px, py, b);
      if (d < minDist) minDist = d;
    }
    return minDist;
  }

  // Most projected poses are well outside the next waypoint. Keep the
  // radial test at the boundary, including the custom skip tolerance.
  function withinTarget(wp, pose, tolerance) {
    const dx = wp.x - pose.x, dy = wp.y - pose.y;
    return Math.abs(dx) <= tolerance && Math.abs(dy) <= tolerance && Math.hypot(dx, dy) <= tolerance;
  }

  function isAgfArcClear(st, targetWps, obstacles, minArcClear, startMinDist, opts = {}) {
    function blocked(pose, step, wpIdx) {
      const info = opts._failInfo;
      if (info) {
        info.x = pose.x;
        info.y = pose.y;
        info.step = step;
        info.wpIdx = wpIdx;
      }
      return false;
    }
    const checkCorners = opts.checkCorners !== false;
    const wps = Array.isArray(targetWps) ? targetWps.filter(Boolean) : (targetWps ? [targetWps] : []);
    if (wps.length === 0) return true;
    const horizon = Number.isFinite(opts.maxSteps) ? opts.maxSteps : 270;
    const speedScales = Array.isArray(opts.speedScales) && opts.speedScales.length > 0
      ? opts.speedScales
      : [1.0];
    const initialSpeed = Number.isFinite(opts.initSpeed) ? opts.initSpeed : 0;
    // Keep the ordinary simulation when the caller needs the failure
    // pose, only requested a clear prefix or omitted the normal-speed run.
    if (opts.requireArrival && !opts._failInfo && speedScales.includes(1) &&
        outsideTravelRange(st, wps, initialSpeed, horizon)) return false;
    const nObs = Array.isArray(obstacles) ? obstacles.length : 0;
    const obsMeta = nObs > 0 ? buildObsMeta(obstacles) : null;
    const cornerCount = AGF_HULL_CORNERS.length;
    const checkSatObb = checkCorners && opts.checkSatObb !== false && nObs > 0;
    const startCornerFloor = (checkCorners && nObs > 0) ? new Float64Array(nObs * cornerCount) : null;
    const startCornerObsCleared = (checkCorners && nObs > 0) ? new Uint8Array(nObs) : null;
    const startCornerZeroObs = (checkCorners && nObs > 0) ? new Uint8Array(nObs) : null;
    const rawStartCornerClear = (checkCorners && nObs > 0) ? new Uint8Array(nObs * cornerCount) : null;
    const rawStartSatClear = (checkSatObb && nObs > 0) ? new Uint8Array(nObs) : null;
    let initAllCornersCleared = true;
    if (startCornerFloor) {
      const s0 = Math.sin(st.heading);
      const c0 = Math.cos(st.heading);
      var tightStartObs = new Uint8Array(nObs);
      for (let oi = 0; oi < nObs; oi++) {
        const ob = obsMeta[oi];
        if (!ob || st.x + 2.06 < ob.minX || st.x - 2.06 > ob.maxX || st.y + 2.06 < ob.minY || st.y - 2.06 > ob.maxY) {
          const base = oi * cornerCount;
          for (let ci = 0; ci < cornerCount; ci++) {
            startCornerFloor[base + ci] = 0.01;
            if (ob?.rawMeta) rawStartCornerClear[base + ci] = 1;
          }
          startCornerObsCleared[oi] = 1;
          continue;
        }
        let all01 = true;
        const base = oi * cornerCount;
        const rawOb = ob.rawMeta;
        const obTight = pointToMetaDist(st.x, st.y, ob) < (ob.kind === "rack" ? 0.70 : (checkSatObb ? 0.75 : AGF_SPECS.hullRadiusM + 0.06));
        const flCap = obTight ? 0.004 : 0.01;
        let minDc0 = Infinity;
        for (let ci = 0; ci < cornerCount; ci++) {
          const lx = AGF_CORNER_LX[ci];
          const ly = AGF_CORNER_LY[ci];
          const wx0 = st.x + lx * c0 + ly * s0;
          const wy0 = st.y - lx * s0 + ly * c0;
          const dc0 = pointToMetaDist(wx0, wy0, ob);
          if (dc0 < minDc0) minDc0 = dc0;
          if (dc0 <= 1e-4) startCornerZeroObs[oi] = 1;
          if (rawOb && pointToMetaDist(wx0, wy0, rawOb) > 1e-4) {
            rawStartCornerClear[base + ci] = 1;
            if (dc0 <= 0.04) startCornerZeroObs[oi] = 1;
          }
          const fl0 = (rawOb && dc0 <= 0.04) ? 0 : (dc0 > 0.015 ? flCap : dc0 > 0.004 ? Math.min(0.005, dc0 * 0.5) : 0);
          startCornerFloor[base + ci] = fl0;
          if (fl0 < flCap) all01 = false;
        }
        if (obTight || (checkSatObb && minDc0 < 0.12)) tightStartObs[oi] = 1;
        if (all01) startCornerObsCleared[oi] = 1;
        else initAllCornersCleared = false;
      }
    }
    let startSatOverlapObs = null;
    let startSatStraddleObs = null;
    let anyStartSatOverlap = false;
    if (checkSatObb) {
      startSatOverlapObs = new Uint8Array(nObs);
      startSatStraddleObs = new Uint8Array(nObs);
      const s0 = Math.sin(st.heading);
      const c0 = Math.cos(st.heading);
      const chX0 = st.x - 0.89 * s0;
      const chY0 = st.y - 0.89 * c0;
      const fkX0 = st.x + 0.725 * s0;
      const fkY0 = st.y + 0.725 * c0;
      const stCarried = Boolean(st.carriedWcid || st.loaded);
      const stForkZ = finiteOr(st.forkHeightM, stCarried ? AGF_CARRIED_TRANSIT_FORK_Z : AGF_EMPTY_TRANSIT_FORK_Z);
      const palX0 = st.x + AGF_SPECS.cargoCenterY * s0;
      const palY0 = st.y + AGF_SPECS.cargoCenterY * c0;
      for (let oi = 0; oi < nObs; oi++) {
        const ob = obsMeta[oi];
        if (!ob) continue;
        const rawOb = ob.rawMeta;
        const palOb0 = (ob.kind === "container" && rawOb) ? rawOb : ob;
        const palPad0 = (ob.kind === "container" && rawOb) ? 0.556 : 0.55;
        const palHit0 = stCarried && stForkZ <= (ob.maxZ ?? Infinity) + 0.005 && satOverlap2DPre(palX0, palY0, c0, -s0, s0, c0, palPad0, palPad0, palOb0);
        if (
          !(st.x + 2.02 < ob.minX || st.x - 2.02 > ob.maxX || st.y + 2.02 < ob.minY || st.y - 2.02 > ob.maxY) &&
          (satOverlap2DPre(chX0, chY0, c0, -s0, s0, c0, 0.57, 1.04, ob) ||
           satOverlap2DPre(fkX0, fkY0, c0, -s0, s0, c0, 0.34, 0.575, ob) ||
           palHit0)
        ) {
          startSatOverlapObs[oi] = 1;
          anyStartSatOverlap = true;
          if (
            rawOb &&
            !satOverlap2DPre(chX0, chY0, c0, -s0, s0, c0, 0.57, 1.04, rawOb) &&
            !satOverlap2DPre(fkX0, fkY0, c0, -s0, s0, c0, 0.34, 0.575, rawOb) &&
            !(stCarried && stForkZ <= (rawOb.maxZ ?? Infinity) + 0.005 && satOverlap2DPre(palX0, palY0, c0, -s0, s0, c0, 0.55, 0.55, rawOb))
          ) {
            rawStartSatClear[oi] = 1;
          } else if (
            ob.kind === "stand" &&
            (pointToMetaDist(chX0, chY0, ob) === 0 || pointToMetaDist(fkX0, fkY0, ob) === 0)
          ) {
            startSatStraddleObs[oi] = 1;
          }
        } else if (rawOb) {
          rawStartSatClear[oi] = 1;
          if (
            !(st.x + 2.04 < ob.minX || st.x - 2.04 > ob.maxX || st.y + 2.04 < ob.minY || st.y - 2.04 > ob.maxY) &&
            !satOverlap2DPre(chX0, chY0, c0, -s0, s0, c0, 0.57, 1.04, rawOb) &&
            !satOverlap2DPre(fkX0, fkY0, c0, -s0, s0, c0, 0.34, 0.575, rawOb) &&
            !(stCarried && stForkZ <= (rawOb.maxZ ?? Infinity) + 0.005 && satOverlap2DPre(palX0, palY0, c0, -s0, s0, c0, 0.55, 0.55, rawOb)) &&
            (satOverlap2DPre(chX0, chY0, c0, -s0, s0, c0, 0.61, 1.08, ob) ||
             satOverlap2DPre(fkX0, fkY0, c0, -s0, s0, c0, 0.38, 0.615, ob) ||
             (stCarried && stForkZ <= (ob.maxZ ?? Infinity) + 0.005 && satOverlap2DPre(palX0, palY0, c0, -s0, s0, c0, 0.59, 0.59, ob)))
          ) {
            startSatOverlapObs[oi] = 1;
            anyStartSatOverlap = true;
          }
        }
      }
    }
    const lastWpTarget = wps[wps.length - 1];
    let endMinDist = Infinity;
    if (Number.isFinite(opts.endMinDist)) {
      endMinDist = opts.endMinDist;
    } else if (lastWpTarget && nObs > 0) {
      for (let oi = 0; oi < nObs; oi++) {
        const ob = obsMeta[oi];
        if (!ob) continue;
        const dEnd = pointToMetaDist(lastWpTarget.x, lastWpTarget.y, ob);
        if (dEnd < endMinDist) endMinDist = dEnd;
      }
    }
    const effMinArcClear =
      (minArcClear === AGF_SPECS.hullRadiusM &&
        startMinDist >= AGF_SPECS.hullRadiusM + 0.003 &&
        endMinDist >= AGF_SPECS.hullRadiusM + 0.003)
        ? AGF_SPECS.hullRadiusM + 0.003
        : minArcClear;
    const rawTightWindow = effMinArcClear + 0.05;
    let hasRawPaddedTightStart = false;
    if (nObs > 0 && startMinDist < rawTightWindow) {
      for (let oi = 0; oi < nObs; oi++) {
        const ob = obsMeta[oi];
        if (!ob?.rawMeta) continue;
        const dPad = pointToMetaDist(st.x, st.y, ob);
        if (dPad >= rawTightWindow) continue;
        const rawClear = rawStartSatClear
          ? rawStartSatClear[oi] === 1
          : pointToMetaDist(st.x, st.y, ob.rawMeta) >= 0.568;
        if (rawClear) {
          hasRawPaddedTightStart = true;
          break;
        }
      }
    }
    const tightStart = startMinDist < effMinArcClear || hasRawPaddedTightStart || (checkSatObb && startMinDist < 0.70);
    const veryTightStart = startMinDist < 0.55 || (tightStart && hasRawPaddedTightStart);
    const startTightObs = nObs > 0 ? new Uint8Array(nObs) : null;
    let anyStartTightObs = false;
    if (startTightObs && tightStart && (startMinDist >= 0.572 || hasRawPaddedTightStart)) {
      for (let oi = 0; oi < nObs; oi++) {
        const ob = obsMeta[oi];
        if (!ob) continue;
        const dOb = pointToMetaDist(st.x, st.y, ob);
        if (
          (dOb < effMinArcClear && (startMinDist >= 0.572 || rawStartSatClear?.[oi] === 1)) ||
          (checkSatObb && dOb < 0.70 && startMinDist >= 0.572) ||
          (dOb < rawTightWindow && ob.rawMeta && rawStartSatClear?.[oi] === 1)
        ) {
          startTightObs[oi] = 1;
          anyStartTightObs = true;
        }
      }
    }
    const startTightClearFloor = hasRawPaddedTightStart
      ? Math.max(0.532, startMinDist - 0.008)
      : (checkSatObb && startMinDist >= 0.572 ? 0.572 : Math.max(0.568, startMinDist - 0.055));
    const allowFloor = startMinDist < 0.36
      ? Math.max(0, startMinDist - 0.055)
      : veryTightStart
        ? Math.max(0.36, startMinDist - 0.055)
        : (tightStart
          ? (checkSatObb && startMinDist >= 0.572
            ? 0.572
            : Math.min(effMinArcClear, Math.max(0.42, startMinDist - 0.055)))
          : effMinArcClear);
    const clearTimeFloor = (veryTightStart || tightStart) ? 1.85 : 0.30;
    const firstIsReverse = Boolean(wps[0]?.reverse);
    const checkReverseLocY = Boolean(opts.checkReverseLocY);
    const checkTurnRunout = Boolean(opts.checkTurnRunout);
    const simRuns = speedScales.map((s) => ({ speedScale: s, pauseWindow: null }));
    if (checkTurnRunout) {
      simRuns.push({ speedScale: 1.0, pauseWindow: [45, 52] });
    }
    const proxR = Math.max(2.06, effMinArcClear + 0.05);
    // Most consecutive simulated poses are centimetres apart. Gather a
    // superset with a one-metre margin, rebuilding before the centre can
    // move that far on either axis. Keep the exact proximity, clearance,
    // SAT and corner checks below, including their original ordering.
    const candidates = nObs > 0 ? new Int32Array(nObs) : null;
    const gatherR = proxR + 1.0;
    const nearObsIdx = nObs > 0 ? new Int32Array(nObs) : null;
    const cornerWx = new Float64Array(cornerCount);
    const cornerWy = new Float64Array(cornerCount);
    const stopCtx = {
      agentId: st.agentId ?? "agf-sim",
      grid: { queryProximity: () => ({ yieldLevel: "stop", stop: true, slow: false, speedScale: 0 }) },
    };
    for (const dtSim of [1 / 60, 1 / 30]) {
      for (const { speedScale, pauseWindow } of simRuns) {
        const maxSteps = Math.ceil((dtSim < 0.025 ? horizon : Math.ceil(horizon * 0.5)) / Math.max(speedScale, 0.45));
        const cornerFloor = startCornerFloor ? new Float64Array(startCornerFloor) : null;
        const cornerObsCleared = startCornerObsCleared ? new Uint8Array(startCornerObsCleared) : null;
        let allCornersCleared = initAllCornersCleared;
        const satClearedObs = anyStartSatOverlap ? new Uint8Array(nObs) : null;
        let allSatCleared = !anyStartSatOverlap;
        const runStartTightObs = anyStartTightObs ? new Uint8Array(startTightObs) : null;
        let anyRunStartTight = anyStartTightObs;
        let gatheredX = Infinity, gatheredY = Infinity, candidateCount = 0;
        let arrivedThisRun = false;
        const sim = {
          arrived: false,
          waypointIndex: 0,
          agentId: st.agentId ?? "agf-sim",
          x: st.x,
          y: st.y,
          heading: st.heading,
          speed: initialSpeed,
          steerAngleRad: st.steerAngleRad ?? 0,
          forkHeightM: st.forkHeightM ?? AGF_EMPTY_TRANSIT_FORK_Z,
          sideShiftM: st.sideShiftM ?? 0,
          mastTiltRad: st.mastTiltRad ?? 0,
          carriedWcid: st.carriedWcid ?? 0,
          loaded: Boolean(st.loaded || st.carriedWcid),
        };
        const slowCtx = speedScale < 1.0
          ? {
            agentId: sim.agentId,
            grid: { queryProximity: () => ({ yieldLevel: "slow", stop: false, slow: true, speedScale }) },
          }
          : EMPTY_ARC_CTX;
        const simCmd = {
          waypoints: wps,
          waypointIndex: 0,
          targetForkHeightM: st.forkHeightM,
        };
        const pStart = pauseWindow ? (dtSim < 0.025 ? pauseWindow[0] : Math.floor(pauseWindow[0] * 0.5)) : -1;
        const pEnd = pauseWindow ? (dtSim < 0.025 ? pauseWindow[1] : Math.ceil(pauseWindow[1] * 0.5)) : -1;
        let wpIdx = 0;
        for (let step = 0; step < maxSteps; step++) {
          const paused = pauseWindow !== null && step >= pStart && step <= pEnd;
          const simContext = paused ? stopCtx : slowCtx;
          if (checkReverseLocY) {
            const activeWp = wps[wpIdx];
            if (activeWp?.reverse && !activeWp?.docking) {
              const locY = (activeWp.x - sim.x) * Math.sin(sim.heading) + (activeWp.y - sim.y) * Math.cos(sim.heading);
              const revTol = Math.max(activeWp.skipTol ?? 0.45, 0.45);
              if (locY > 0.15 && Math.hypot(activeWp.x - sim.x, activeWp.y - sim.y) > revTol) {
                return false;
              }
            }
          }
          const curSimWp = wps[wpIdx];
          const isStopWp = Boolean(curSimWp?._stopAtWaypoint && wpIdx < wps.length - 1);
          const effSimCmd = isStopWp
            ? {
                targetPose: {
                  x: curSimWp.x,
                  y: curSimWp.y,
                  ...(Number.isFinite(curSimWp.heading) ? { heading: curSimWp.heading } : {}),
                },
                reverse: curSimWp.reverse,
                docking: curSimWp.docking,
                speedLimit: curSimWp.speedLimit,
                targetForkHeightM: st.forkHeightM,
              }
            : (simCmd.waypointIndex = wpIdx, simCmd);
          advanceAgfProjection(sim, effSimCmd, dtSim, simContext);
          if (isStopWp) {
            if (sim.arrived) {
              sim.speed = 0;
              wpIdx++;
            }
          } else {
            wpIdx = sim.waypointIndex;
            while (wpIdx < wps.length - 1) {
              const wp = wps[wpIdx];
              if (wp?._stopAtWaypoint) break;
              const skipTol = Number.isFinite(wp?.skipTol) ? wp.skipTol : (wp?.speedLimit ? 0.50 : 1.25);
              if (wp && withinTarget(wp, sim, skipTol) && !wp.docking) {
                wpIdx++;
              } else {
                break;
              }
            }
          }
          let d = Infinity;
          let dNonStartTight = Infinity;
          let nearCount = 0;
          if (nObs > 0) {
            const sx = sim.x;
            const sy = sim.y;
            if (Math.abs(sx - gatheredX) >= 0.95 || Math.abs(sy - gatheredY) >= 0.95) {
              gatheredX = sx;
              gatheredY = sy;
              candidateCount = 0;
              for (let oi = 0; oi < nObs; oi++) {
                const ob = obsMeta[oi];
                if (!ob) continue;
                if (sx + gatherR < ob.minX || sx - gatherR > ob.maxX ||
                    sy + gatherR < ob.minY || sy - gatherR > ob.maxY) {
                  if (anyRunStartTight) runStartTightObs[oi] = 0;
                  continue;
                }
                candidates[candidateCount++] = oi;
              }
            }
            for (let k = 0; k < candidateCount; k++) {
              const oi = candidates[k];
              const ob = obsMeta[oi];
              if (sx + proxR < ob.minX || sx - proxR > ob.maxX || sy + proxR < ob.minY || sy - proxR > ob.maxY) {
                if (anyRunStartTight && runStartTightObs[oi]) runStartTightObs[oi] = 0;
                continue;
              }
              nearObsIdx[nearCount++] = oi;
              const dOi = pointToMetaDist(sx, sy, ob);
              if (dOi < d) d = dOi;
              if (anyRunStartTight && runStartTightObs[oi]) {
                if (dOi >= effMinArcClear) {
                  runStartTightObs[oi] = 0;
                }
              }
              if (!(anyRunStartTight && runStartTightObs[oi]) && dOi < dNonStartTight) {
                dNonStartTight = dOi;
              }
            }
          }
          if (nearCount > 0) {
            let onAlignedFinalTight = false;
            if (
              endMinDist >= 0.572 &&
              endMinDist < effMinArcClear &&
              lastWpTarget &&
              wps.length >= 2 &&
              withinTarget(lastWpTarget, sim, 7.2)
            ) {
              const segTo = wps[wpIdx];
              const segFrom = wps[Math.max(0, wpIdx - 1)];
              const segLen = segTo && segFrom ? Math.hypot(segTo.x - segFrom.x, segTo.y - segFrom.y) : 0;
              if (segLen >= 1.0) {
                const ux = (segTo.x - segFrom.x) / segLen;
                const uy = (segTo.y - segFrom.y) / segLen;
                const lat = Math.abs((sim.x - segTo.x) * uy - (sim.y - segTo.y) * ux);
                const tgtLat = Math.abs((lastWpTarget.x - segTo.x) * uy - (lastWpTarget.y - segTo.y) * ux);
                const tgtAlong = (lastWpTarget.x - sim.x) * ux + (lastWpTarget.y - sim.y) * uy;
                const segH = Math.atan2(ux, uy);
                if (lat <= 0.08 && tgtLat <= 0.08 && tgtAlong >= -0.25 && Math.abs(wrapPi(sim.heading - segH)) <= 0.06) {
                  onAlignedFinalTight = true;
                }
              }
            }
            const nearTightEnd = (endMinDist < effMinArcClear &&
              lastWpTarget &&
              withinTarget(lastWpTarget, sim, 2.35)) || onAlignedFinalTight;
            const stepAllowFloor = nearTightEnd ? Math.min(allowFloor, Math.max(0.42, endMinDist - 0.015)) : allowFloor;
            const stepMinClear = nearTightEnd ? Math.min(effMinArcClear, Math.max(0.42, endMinDist - 0.015)) : effMinArcClear;
            if (d < stepAllowFloor) return blocked(sim, step, wpIdx);
            if ((step + 1) * dtSim >= clearTimeFloor) {
              if (dNonStartTight < stepMinClear) return blocked(sim, step, wpIdx);
              if (anyRunStartTight && d < Math.min(stepMinClear, startTightClearFloor)) return blocked(sim, step, wpIdx);
            }
          }
          if (nearCount === 0) {
            if (anyRunStartTight) {
              runStartTightObs.fill(0);
              anyRunStartTight = false;
            }
            if (cornerFloor && !allCornersCleared) {
              for (let oi = 0; oi < nObs; oi++) {
                if (!cornerObsCleared[oi]) {
                  const base = oi * cornerCount;
                  for (let ci = 0; ci < cornerCount; ci++) {
                    if (cornerFloor[base + ci] < 0.01) cornerFloor[base + ci] = 0.01;
                  }
                  cornerObsCleared[oi] = 1;
                }
              }
              allCornersCleared = true;
            }
            if (satClearedObs && !allSatCleared) {
              for (let oi = 0; oi < nObs; oi++) {
                if (startSatOverlapObs[oi]) satClearedObs[oi] = 1;
              }
              allSatCleared = true;
            }
          } else if (cornerFloor || checkSatObb) {
            const sH = Math.sin(sim.heading);
            const cH = Math.cos(sim.heading);
            if (cornerFloor) {
              for (let ci = 0; ci < cornerCount; ci++) {
                const lx = AGF_CORNER_LX[ci];
                const ly = AGF_CORNER_LY[ci];
                cornerWx[ci] = sim.x + lx * cH + ly * sH;
                cornerWy[ci] = sim.y - lx * sH + ly * cH;
              }
              const withinStartTime = (step + 1) * dtSim < 1.85;
              if (!allCornersCleared) {
                let remainingUnclear = false;
                for (let oi = 0; oi < nObs; oi++) {
                  if (cornerObsCleared[oi]) continue;
                  const ob = obsMeta[oi];
                  if (!ob || sim.x + 2.06 < ob.minX || sim.x - 2.06 > ob.maxX || sim.y + 2.06 < ob.minY || sim.y - 2.06 > ob.maxY) {
                    const base = oi * cornerCount;
                    for (let ci = 0; ci < cornerCount; ci++) {
                      if (cornerFloor[base + ci] < 0.01) cornerFloor[base + ci] = 0.01;
                    }
                    cornerObsCleared[oi] = 1;
                  } else {
                    remainingUnclear = true;
                  }
                }
                if (!remainingUnclear) allCornersCleared = true;
              }
              for (let k = 0; k < nearCount; k++) {
                const oi = nearObsIdx[k];
                const ob = obsMeta[oi];
                const base = oi * cornerCount;
                const exemptZero = withinStartTime && (startCornerZeroObs[oi] || (startSatStraddleObs && startSatStraddleObs[oi] && ob.kind !== "rack"));
                const flCap = tightStartObs && tightStartObs[oi] ? 0.004 : 0.01;
                let obsClearedNow = cornerObsCleared[oi] === 1;
                let all01 = true;
                const rawObC = ob.rawMeta;
                for (let ci = 0; ci < cornerCount; ci++) {
                  const idx = base + ci;
                  if (rawObC && rawStartCornerClear[idx] && cornerDistance(cornerWx[ci], cornerWy[ci], rawObC) <= 1e-4) {
                    return blocked(sim, step, wpIdx);
                  }
                  const fl = cornerFloor[idx];
                  const dc = cornerDistance(cornerWx[ci], cornerWy[ci], ob);
                  if (fl === 0) {
                    if (!firstIsReverse && ob.kind === "rack" && dc <= 0.005) {
                      return blocked(sim, step, wpIdx);
                    }
                    if (dc > 0.04) cornerFloor[idx] = flCap;
                    else all01 = false;
                  } else {
                    const effFl = (tightStartObs && tightStartObs[oi] && checkSatObb && (step + 1) * dtSim <= 1.25) ? Math.min(fl, ob.kind === "rack" ? 0.0055 : 0.0015) : fl;
                    if (!exemptZero && dc <= effFl) return blocked(sim, step, wpIdx);
                    if (fl < flCap) {
                      if (dc > 0.04) cornerFloor[idx] = flCap;
                      else all01 = false;
                    }
                  }
                }
                if (!obsClearedNow && all01) cornerObsCleared[oi] = 1;
              }
            }
            if (checkSatObb) {
              if (d >= 2.02) {
                if (satClearedObs && !allSatCleared) {
                  for (let oi = 0; oi < nObs; oi++) {
                    if (startSatOverlapObs[oi]) satClearedObs[oi] = 1;
                  }
                  allSatCleared = true;
                }
              } else {
                const chX = sim.x - 0.89 * sH;
                const chY = sim.y - 0.89 * cH;
                const fkX = sim.x + 0.725 * sH;
                const fkY = sim.y + 0.725 * cH;
                const exitWindow = 5.0;
                if (satClearedObs && !allSatCleared) {
                  let anyRem = false;
                  for (let oi = 0; oi < nObs; oi++) {
                    if (startSatOverlapObs[oi] && !satClearedObs[oi]) {
                      const ob = obsMeta[oi];
                      if (!ob || sim.x + 2.02 < ob.minX || sim.x - 2.02 > ob.maxX || sim.y + 2.02 < ob.minY || sim.y - 2.02 > ob.maxY) {
                        satClearedObs[oi] = 1;
                      } else {
                        anyRem = true;
                      }
                    }
                  }
                  if (!anyRem) allSatCleared = true;
                }
                for (let k = 0; k < nearCount; k++) {
                  const oi = nearObsIdx[k];
                  const ob = obsMeta[oi];
                  const nearObs = !(sim.x + 2.02 < ob.minX || sim.x - 2.02 > ob.maxX || sim.y + 2.02 < ob.minY || sim.y - 2.02 > ob.maxY);
                  const simCarried = Boolean(sim.carriedWcid || sim.loaded);
                  const simForkZ = finiteOr(sim.forkHeightM, simCarried ? AGF_CARRIED_TRANSIT_FORK_Z : AGF_EMPTY_TRANSIT_FORK_Z);
                  const palX = sim.x + AGF_SPECS.cargoCenterY * sH;
                  const palY = sim.y + AGF_SPECS.cargoCenterY * cH;
                  const rawObS = ob.rawMeta;
                  if (
                    nearObs && rawObS && rawStartSatClear[oi] &&
                    !(sim.x + 2.02 < rawObS.minX || sim.x - 2.02 > rawObS.maxX || sim.y + 2.02 < rawObS.minY || sim.y - 2.02 > rawObS.maxY) &&
                    (satOverlap2DPre(chX, chY, cH, -sH, sH, cH, 0.57, 1.04, rawObS) ||
                     satOverlap2DPre(fkX, fkY, cH, -sH, sH, cH, 0.34, 0.575, rawObS) ||
                     (simCarried && simForkZ <= (rawObS.maxZ ?? Infinity) + 0.005 && satOverlap2DPre(palX, palY, cH, -sH, sH, cH, 0.55, 0.55, rawObS)))
                  ) {
                    return blocked(sim, step, wpIdx);
                  }
                  const palOb = (ob.kind === "container" && rawObS) ? rawObS : ob;
                  const palPad = (ob.kind === "container" && rawObS) ? 0.556 : 0.55;
                  const palHit = simCarried && nearObs && simForkZ <= (ob.maxZ ?? Infinity) + 0.005 &&
                    satOverlap2DPre(palX, palY, cH, -sH, sH, cH, palPad, palPad, palOb);
                  const hitSat = nearObs && (
                    satOverlap2DPre(chX, chY, cH, -sH, sH, cH, 0.57, 1.04, ob) ||
                    satOverlap2DPre(fkX, fkY, cH, -sH, sH, cH, 0.34, 0.575, ob) ||
                    palHit
                  );
                  if (!hitSat) {
                    if (satClearedObs && startSatOverlapObs[oi] && (!rawObS || pointToMetaDist(sim.x, sim.y, ob) >= effMinArcClear)) {
                      satClearedObs[oi] = 1;
                    }
                  } else {
                    const obsExitWindow = (rawStartSatClear && rawStartSatClear[oi] ? 9.5 : exitWindow) / Math.max(speedScale, 0.45);
                    const exempt = satClearedObs && startSatOverlapObs[oi] && !satClearedObs[oi] && (step + 1) * dtSim < obsExitWindow;
                    if (!exempt) return blocked(sim, step, wpIdx);
                  }
                }
              }
            }
          }
          const lastWp = wps[wps.length - 1];
          const midTurnFast = checkTurnRunout && Math.abs(sim.speed) > 1.2 && Math.abs(sim.steerAngleRad) > 0.25;
          if (
            !isStopWp &&
            !midTurnFast &&
            (sim.arrived ||
              (!opts.requireArrival &&
                wpIdx >= wps.length - 1 &&
                withinTarget(lastWp, sim, Math.min(lastWp.skipTol ?? 0.35, 0.25))))
          ) {
            arrivedThisRun = true;
            break;
          }
        }
        if (opts.requireArrival && !arrivedThisRun) return blocked(sim, maxSteps, wpIdx);
      }
    }
    return true;
  }

  function pathIsClear(ax, ay, bx, by, obstacles, pad = 0.75, ignoreSet = null, cornerTransitPad = 0) {
    for (let i = 0; i < obstacles.length; i++) {
      const b = obstacles[i];
      if (ignoreSet && ignoreSet.has(b)) continue;
      let effPad = pad;
      if (cornerTransitPad > pad && (b.kind === "rack" || b.kind === "charger" || b.kind === "stand")) {
        if (b.kind === "charger" && ay <= b.y0 - 0.85 && by <= b.y0 - 0.85) {
          effPad = pad;
        } else if (b.kind === "stand") {
          const da = pointToObstacleDist(ax, ay, b);
          const db = pointToObstacleDist(bx, by, b);
          effPad = (da >= 1.30 && db >= 1.30)
            ? Math.min(cornerTransitPad, Math.max(pad, Math.min(da, db) - 0.15))
            : cornerTransitPad;
        } else {
          const da = pointToObstacleDist(ax, ay, b);
          const db = pointToObstacleDist(bx, by, b);
          effPad = Math.min(cornerTransitPad, Math.max(pad, Math.min(da, db) - 0.15));
        }
      }
      if (segmentIntersectsObstacle2D(ax, ay, bx, by, b, effPad)) {
        if (effPad <= 0.05 || effPad > 0.76) return false;
        let laX = ax, laY = ay, lbX = bx, lbY = by;
        let x0 = b.x0, x1 = b.x1, y0 = b.y0, y1 = b.y1;
        if (b.obb) {
          const o = b.obb;
          const pa = worldToLocalPoint(ax, ay, o.cx, o.cy, o.heading);
          const pb = worldToLocalPoint(bx, by, o.cx, o.cy, o.heading);
          laX = pa.x; laY = pa.y; lbX = pb.x; lbY = pb.y;
          x0 = -o.halfW; x1 = o.halfW; y0 = -o.halfL; y1 = o.halfL;
        }
        const inCapA = (laX < x0 || laX > x1) && (laY < y0 || laY > y1) && pointToObstacleDist(ax, ay, b) > effPad;
        const inCapB = (lbX < x0 || lbX > x1) && (lbY < y0 || lbY > y1) && pointToObstacleDist(bx, by, b) > effPad;
        if (!inCapA && !inCapB) return false;
        const hitCross =
          segmentIntersectsAabb2D(laX, laY, lbX, lbY, { x0: x0 - effPad, x1: x1 + effPad, y0, y1 }, 0) ||
          segmentIntersectsAabb2D(laX, laY, lbX, lbY, { x0, x1, y0: y0 - effPad, y1: y1 + effPad }, 0);
        if (hitCross) return false;
        if (
          pointToSegDist2D(x0, y0, laX, laY, lbX, lbY) <= effPad ||
          pointToSegDist2D(x1, y0, laX, laY, lbX, lbY) <= effPad ||
          pointToSegDist2D(x0, y1, laX, laY, lbX, lbY) <= effPad ||
          pointToSegDist2D(x1, y1, laX, laY, lbX, lbY) <= effPad
        ) {
          return false;
        }
      }
    }
    return true;
  }

  function subdivideWaypoints(fx, fy, wps, maxSeg = 4.5) {
    const sub = [];
    let prevX = fx;
    let prevY = fy;
    for (let i = 0; i < wps.length; i++) {
      const w = wps[i];
      const segD = Math.hypot(w.x - prevX, w.y - prevY);
      if (segD > maxSeg + 0.5) {
        const steps = Math.ceil(segD / maxSeg);
        for (let s = 1; s < steps; s++) {
          const frac = s / steps;
          sub.push({
            x: prevX + (w.x - prevX) * frac,
            y: prevY + (w.y - prevY) * frac,
            ...(w.reverse !== undefined ? { reverse: w.reverse } : {}),
            ...(!(w._turnThrottle || w._noSubdivideSpeed) && Number.isFinite(w.speedLimit) ? { speedLimit: w.speedLimit } : {}),
          });
        }
      }
      sub.push(w);
      prevX = w.x;
      prevY = w.y;
    }
    return sub;
  }

  // Keep the exact coordinates and all controls used by the projection.
  // Rounding to a millimetre can merge distinct approaches along a rack.
  function waypointKey(wp) {
    return `${wp.x},${wp.y},${wp.heading ?? ""},${wp.reverse ?? ""},${wp.skipTol ?? ""},${wp.speedLimit ?? ""},` +
      `${+!!wp.docking}${+!!wp._stopAtWaypoint}${+!!wp._rackPivot}${+!!wp._standPivot}`;
  }

  function findPath(fromPos, toPos, mode = "agf", opts = {}, turnSets = new WeakMap()) {
    const layout = getLayout();
    const fx = finiteOr(fromPos?.[0] ?? fromPos?.x, 0);
    const fy = finiteOr(fromPos?.[1] ?? fromPos?.y, 0);
    const tx = finiteOr(toPos?.[0] ?? toPos?.x, 0);
    const ty = finiteOr(toPos?.[1] ?? toPos?.y, 0);
    const distDirect = Math.hypot(tx - fx, ty - fy);
    if (distDirect <= 0.05) return [{ x: tx, y: ty }];

    const rawStaticObs = getStaticObstacles({
      includeStands: opts.ignoreStandObstacles !== true,
      includeLiftTables: opts.ignoreLiftTableObstacles !== true,
      includeContainers: opts.ignoreContainerObstacles !== true,
      ignoreContainerGuid: opts.ignoreContainerGuid ?? null,
    });
    const obstacles = (Array.isArray(opts.extraObstacles) && opts.extraObstacles.length > 0)
      ? [...rawStaticObs, ...opts.extraObstacles]
      : rawStaticObs;
    const pad = opts.obstaclePad ?? (mode === "amr" ? 0.42 : 0.72);
    const cornerTransitPad = (mode === "agf" && opts.obstaclePad == null) ? 1.55 : pad;
    const pointInsideObs = (px, py, b) => pointToObstacleDist(px, py, b) <= pad;
    const startObs = new Set();
    const endObs = new Set();
    for (let i = 0; i < obstacles.length; i++) {
      const b = obstacles[i];
      if (pointInsideObs(fx, fy, b) || (mode === "agf" && segmentIntersectsObstacle2D(fx, fy, fx, fy, b, pad))) startObs.add(b);
      if (pointInsideObs(tx, ty, b)) endObs.add(b);
    }
    const ox = layout?.origin?.[0] ?? NE_FLATLAND_SITE.origin[0];
    const oy = layout?.origin?.[1] ?? NE_FLATLAND_SITE.origin[1];
    const zoneCStandBarrier = (mode === "agf" && opts.ignoreStandObstacles !== true && stands.size >= 6)
      ? { x0: ox + 13.43, x1: ox + 14.57, y0: oy - 10.84, y1: oy + 4.84 }
      : null;
    const barrierClearAtEndpoints = zoneCStandBarrier &&
      pointToObstacleDist(fx, fy, zoneCStandBarrier) > pad &&
      pointToObstacleDist(tx, ty, zoneCStandBarrier) > pad;
    let isZoneDStandTarget = false;
    if (
      mode === "agf" &&
      opts.ignoreStandObstacles !== true &&
      stands.size >= 18 &&
      ty <= oy - 20.5 &&
      ty >= oy - 23.5
    ) {
      for (const st of stands.values()) {
        if (st.zone === "zoneD" && st.agfApproachPos && Math.hypot(tx - st.agfApproachPos[0], ty - st.agfApproachPos[1]) <= 0.50) {
          isZoneDStandTarget = true;
          break;
        }
      }
    }
    let isZoneCStandTarget = false;
    if (
      mode === "agf" &&
      opts.ignoreStandObstacles !== true &&
      stands.size >= 6 &&
      tx >= ox + 10.5 &&
      tx <= ox + 12.055 &&
      ty >= oy - 11.5 &&
      ty <= oy + 5.5
    ) {
      for (const st of stands.values()) {
        if (st.zone === "zoneC" && st.agfApproachPos && Math.hypot(tx - st.agfApproachPos[0], ty - st.agfApproachPos[1]) <= 0.50) {
          isZoneCStandTarget = true;
          break;
        }
      }
    }
    const isZoneDStandStart =
      mode === "agf" &&
      opts.ignoreStandObstacles !== true &&
      stands.size >= 18 &&
      fy <= oy - 20.5 &&
      fy >= oy - 23.45 &&
      fx >= ox - 18.0 &&
      fx <= ox + 18.0;
    const isZoneDTarget =
      mode === "agf" &&
      ty < oy - 23.5 &&
      !isZoneDStandTarget;
    const zoneDHwyY = oy - 29.0;
    const isSouthOfChargers =
      isZoneDTarget &&
      (ty < oy - 39.5 ||
        (ty < oy - 38.5 &&
          Math.abs(tx - ox) <= 18.0 &&
          !pathIsClear(tx, zoneDHwyY, tx, ty, obstacles, 0.72, null, 0.72)));
    const isSouthOfChargersStart =
      mode === "agf" &&
      fy < oy - 38.5 &&
      Math.abs(fx - ox) <= 18.0;
    const zoneDStandApproachBand =
      mode === "agf" && opts.ignoreStandObstacles !== true && stands.size >= 18
        ? { x0: ox - 17.5, x1: ox + 17.5, y0: oy - 24.6, y1: oy - 20.2 }
        : null;
    const zoneDStartClearOrValid =
      !zoneDStandApproachBand || isZoneDStandStart || pointToObstacleDist(fx, fy, zoneDStandApproachBand) > 0.05;
    const zoneDTargetClearOrValid =
      !zoneDStandApproachBand || isZoneDStandTarget || pointToObstacleDist(tx, ty, zoneDStandApproachBand) > 0.05;
    let standDepartInfo = null;
    const bandPathClear = (x0, y0, x1, y1) => {
      let ig = null;
      if (startObs.size > 0 && Math.hypot(x0 - fx, y0 - fy) < 0.15) {
        ig = new Set();
        for (const b of startObs) {
          if (!pointInsideObs(x1, y1, b)) ig.add(b);
        }
        for (const b of ig) {
          if (pointToObstacleDist(x0, y0, b) > 0.05 && pointToObstacleDist(x1, y1, b) > 0.05 && segmentIntersectsObstacle2D(x0, y0, x1, y1, b, 0.05)) {
            return false;
          }
        }
      }
      return pathIsClear(x0, y0, x1, y1, obstacles, ig ? Math.min(pad, 0.55) : pad, ig && ig.size > 0 ? ig : null);
    };
    const checkZoneDBandSeg = (ax, ay, bx, by) => {
      if (!zoneDStandApproachBand || !zoneDStartClearOrValid || !zoneDTargetClearOrValid) return true;
      if (!segmentIntersectsAabb2D(ax, ay, bx, by, zoneDStandApproachBand, 0.05)) return true;
      const isVerticalStartLeg =
        isZoneDStandStart &&
        ay >= oy - 23.45 &&
        by >= oy - 23.45 &&
        ((Math.abs(ax - fx) < 0.15 && Math.abs(bx - fx) < 0.15) ||
          (Math.hypot(ax - fx, ay - fy) < 0.15 &&
            by > ay + 0.15 &&
            Math.abs(bx - fx) <= Math.max(0.25, (by - ay) * 2.5) &&
            bandPathClear(ax, ay, bx, by)) ||
          (standDepartInfo &&
            Math.hypot(ax - fx, ay - fy) < 0.15 &&
            ((by >= ay - 0.10 && Math.hypot(bx - ax, by - ay) <= 4.5) ||
              (Math.abs(by - ay) <= 0.15 && Math.hypot(bx - ax, by - ay) <= 2.25) ||
              Math.hypot(bx - ax, by - ay) <= 1.65) &&
            bandPathClear(ax, ay, bx, by)) ||
          (standDepartInfo &&
            ay >= oy - 23.45 &&
            by >= ay + 0.15 &&
            Math.abs(bx - ax) <= Math.max(1.5, (by - ay) * 4.0) &&
            bandPathClear(ax, ay, bx, by)) ||
          (Math.abs(bx - ax) < 0.15 &&
            by >= oy - 19.0 &&
            by > ay + 0.2 &&
            bandPathClear(ax, ay, bx, by)));
      const isSouthboundStartLeg =
        isZoneDStandStart &&
        ((ay >= oy - 23.45 && by < ay - 0.15 && Math.hypot(ax - fx, ay - fy) < 0.15 && Math.abs(bx - ax) <= Math.max(0.45, (ay - by) * 1.25)) ||
          (ay <= oy - 23.45 && by < ay - 0.15 && Math.abs(bx - ax) <= Math.max(0.45, (ay - by) * 1.25))) &&
        bandPathClear(ax, ay, bx, by);
      const isZoneDCloseTarget =
        isZoneDStandTarget &&
        minDistanceToObstacles(tx, ty, obstacles) < 1.35 &&
        ay >= oy - 23.1 &&
        by >= oy - 23.1;
      const isVerticalTargetLeg =
        isZoneDStandTarget &&
        Math.abs(ax - tx) < 0.15 &&
        Math.abs(bx - tx) < 0.15 &&
        ay >= oy - 23.1 &&
        by >= oy - 23.1;
      const isHorizontalCloseTargetLeg =
        isZoneDCloseTarget &&
        Math.abs(ay - ty) < 0.15 &&
        Math.abs(by - ty) < 0.15 &&
        pathIsClear(ax, ay, bx, by, obstacles, Math.min(pad, Math.max(0.55, minDistanceToObstacles(tx, ty, obstacles) - 0.02)));
      const isOffsetDropCloseTargetLeg =
        isZoneDCloseTarget &&
        Math.abs(ax - bx) < 0.15 &&
        Math.abs(bx - tx) >= 2.0 &&
        bandPathClear(ax, ay, bx, by);
      return isVerticalStartLeg || isSouthboundStartLeg || isVerticalTargetLeg || isHorizontalCloseTargetLeg || isOffsetDropCloseTargetLeg;
    };
    const segClearCache = new Map();
    const checkSegClear = (ax, ay, bx, by, isFirst, isLast) => {
      const sKey = `${ax},${ay},${bx},${by},${+!!isFirst}${+!!isLast}`;
      const cached = segClearCache.get(sKey);
      if (cached !== undefined) return cached;
      const res = (() => {
        if (barrierClearAtEndpoints && !pathIsClear(ax, ay, bx, by, [zoneCStandBarrier], pad)) {
          return false;
        }
        if (!checkZoneDBandSeg(ax, ay, bx, by)) {
          return false;
        }
        if (!isFirst && !isLast) {
          const departingStandNorth =
            standDepartInfo &&
            ((isZoneDStandStart && ay >= oy - 23.1 && ay <= oy - 21.2 && by > ay + 0.3) ||
              (fy <= oy - 20.5 && ay <= oy - 23.45 && by < ay - 0.1));
          const departingChargerHorizMid =
            mode === "agf" &&
            fy <= oy - 36.5 &&
            fy >= oy - 39.25 &&
            Math.abs(fx - ox) <= 18.0 &&
            ay >= oy - 40.5 &&
            by >= oy - 40.5 &&
            ay <= oy - 34.4 &&
            by <= oy - 34.4;
          return pathIsClear(ax, ay, bx, by, obstacles, pad, null, (departingStandNorth || departingChargerHorizMid) ? pad : cornerTransitPad);
        }
        let ignore = null;
        if (isFirst && startObs.size > 0) {
          ignore = new Set();
          for (const b of startObs) {
            if (!pointInsideObs(bx, by, b)) ignore.add(b);
          }
        }
        if (isLast && endObs.size > 0) {
          if (!ignore) ignore = new Set();
          for (const b of endObs) {
            if (!pointInsideObs(ax, ay, b)) ignore.add(b);
          }
        }
        if (ignore && ignore.size > 0) {
          for (const b of ignore) {
            if (
              pointToObstacleDist(ax, ay, b) > 0.05 &&
              pointToObstacleDist(bx, by, b) > 0.05 &&
              segmentIntersectsObstacle2D(ax, ay, bx, by, b, 0.05)
            ) {
              return false;
            }
          }
        }
        const isChargerRowHorizExit =
          mode === "agf" &&
          Math.abs(fx - ox) <= 18.0 &&
          startMinDist >= 0.572 &&
          ((fy <= oy - 36.5 && fy >= oy - 37.05 && ay <= oy - 36.0 && by <= oy - 36.0 && ay >= oy - 37.05 && by >= oy - 37.05 && Math.hypot(bx - ax, by - ay) <= 5.0) ||
           (fy <= oy - 38.85 && fy >= oy - 39.25 && ay >= oy - 40.0 && by >= oy - 40.0 && ay <= oy - 38.85 && by <= oy - 38.85) ||
           (isFirst && fy > oy - 38.5 && fy <= oy - 36.5 && Math.abs(ax - bx) <= 0.05 && Math.abs(headingForward(opts.heading)[1]) >= 0.85));
        const segPad = isChargerRowHorizExit ? Math.min(pad, Math.max(0.57, startMinDist - 0.004)) : pad;
        const segCornerPad = (isFirst && (standDepartInfo || startMinDist < 2.2)) || (isLast && (needCloseTargetAlign || isSouthOfChargers)) ? segPad : cornerTransitPad;
        return pathIsClear(ax, ay, bx, by, obstacles, segPad, ignore && ignore.size > 0 ? ignore : null, segCornerPad);
      })();
      segClearCache.set(sKey, res);
      return res;
    };

    // Fast direct corridor bypass candidates (avoids outer-perimeter detours when only 1-2 obstacles intervene)
    let rackMinX = Infinity;
    let rackMaxX = -Infinity;
    let rackMinY = Infinity;
    let rackMaxY = -Infinity;
    for (const r of racks.values()) {
      const b = r.worldBounds;
      if (!b) continue;
      if (b.minX < rackMinX) rackMinX = b.minX;
      if (b.maxX > rackMaxX) rackMaxX = b.maxX;
      if (b.minY < rackMinY) rackMinY = b.minY;
      if (b.maxY > rackMaxY) rackMaxY = b.maxY;
    }
    const hasRackBounds = rackMinX < Infinity && rackMaxX > -Infinity && rackMinY < Infinity && rackMaxY > -Infinity;
    const westX = hasRackBounds ? rackMinX - 5.0 : ox - 21.0;
    const eastX = hasRackBounds ? rackMaxX + 4.20 : ox + 10.70;
    const northY = hasRackBounds ? rackMaxY + 2.1 : oy + 8.0;
    const southY = hasRackBounds ? rackMinY - 2.6 : oy - 14.5;
    const zoneDBufY = oy - 18.5;
    const eastBypassX = hasRackBounds ? Math.max(eastX + 8.8, ox + 19.5) : ox + 19.5;
    const aisleList = layout?.aisles?.length
      ? layout.aisles
      : [{ y: oy + 3.0 }, { y: oy - 3.0 }, { y: oy - 9.0 }];

    let targetAisleY = null;
    if (
      mode === "agf" &&
      hasRackBounds &&
      tx >= rackMinX - 0.5 &&
      tx <= rackMaxX + 0.5 &&
      ty >= rackMinY &&
      ty <= rackMaxY
    ) {
      let bestDy = (tx >= rackMinX && tx <= rackMaxX) ? 1.51 : 0.35;
      for (let i = 0; i < aisleList.length; i++) {
        const dy = Math.abs(ty - aisleList[i].y);
        if (dy < bestDy) {
          bestDy = dy;
          targetAisleY = aisleList[i].y;
        }
      }
    }
    const enteringAisleFromOutside =
      targetAisleY !== null &&
      !(fx >= rackMinX - 2.0 && fx <= rackMaxX + 2.0 && Math.abs(fy - targetAisleY) <= 1.5);
    let mouthAisleY = targetAisleY;
    if (
      mouthAisleY === null &&
      mode === "agf" &&
      hasRackBounds &&
      ty >= rackMinY &&
      ty <= rackMaxY &&
      ((tx >= rackMaxX - 0.5 && tx <= eastX - 0.2) || (tx >= westX + 0.2 && tx <= rackMinX + 0.5))
    ) {
      let bestMouthDy = 1.51;
      for (let i = 0; i < aisleList.length; i++) {
        const dy = Math.abs(ty - aisleList[i].y);
        if (dy < bestMouthDy) {
          bestMouthDy = dy;
          mouthAisleY = aisleList[i].y;
        }
      }
    }
    const isEastMouthTarget =
      mode === "agf" &&
      hasRackBounds &&
      !enteringAisleFromOutside &&
      mouthAisleY !== null &&
      tx >= rackMaxX - 0.5 &&
      tx <= eastX - 0.2;
    const isWestMouthTarget =
      mode === "agf" &&
      hasRackBounds &&
      !enteringAisleFromOutside &&
      mouthAisleY !== null &&
      tx >= westX + 0.2 &&
      tx <= rackMinX + 0.5;
    const isNearRackEndAisleEntry =
      targetAisleY !== null &&
      hasRackBounds &&
      Math.abs(fy - targetAisleY) <= 1.5 &&
      ((fx < rackMinX - 0.5 && tx > fx + 2.0) || (fx > rackMaxX + 0.5 && tx < fx - 2.0));

    const checkAgfDeparture = mode === "agf" && Number.isFinite(opts.heading);
    const directTurn = checkAgfDeparture
      ? Math.abs(wrapPi(Math.atan2(tx - fx, ty - fy) - opts.heading))
      : 0;
    const startMinDist = checkAgfDeparture ? minDistanceToObstacles(fx, fy, obstacles) : Infinity;
    const nearContainerStart =
      checkAgfDeparture &&
      obstacles.some((b) => b.kind === "container" && pointToObstacleDist(fx, fy, b) < 3.6);
    const nearContainerSideStart =
      nearContainerStart &&
      fy > oy + 25.0 &&
      Math.abs(wrapPi(opts.heading)) > 0.35 &&
      Math.abs(wrapPi(opts.heading - Math.PI)) > 0.35;
    const needArcCheck =
      checkAgfDeparture &&
      (startMinDist < 3.6 ||
        enteringAisleFromOutside ||
        isNearRackEndAisleEntry ||
        (startMinDist < 6.5 && directTurn > 0.35));
    // A rescue can retry a departure at its precise simulated exit pose.
    // Share only across the nested searches for this request. A different
    // obstacle snapshot, load, heading or clearance starts a separate set.
    let byPose = turnSets.get(obstacles);
    if (!byPose) turnSets.set(obstacles, byPose = new Map());
    const poseKey = `${fx},${fy},${opts.heading},${opts.carriedWcid ?? 0},${+!!opts.loaded},${startMinDist}`;
    let arcCache = byPose.get(poseKey);
    if (!arcCache) byPose.set(poseKey, arcCache = new Map());
    const arcFailedFirstWp = new Set();
    const arcClearFor = (wpsOrWp, multiWp = false) => {
      if (!needArcCheck || !wpsOrWp) return true;
      const list = Array.isArray(wpsOrWp) ? wpsOrWp.filter(Boolean) : [wpsOrWp];
      if (list.length === 0) return true;
      const arcMaxSteps = list[0]?._rackPivot ? (list.length === 1 ? 240 : 600) : list[0]?._standPivot ? (list.length === 1 ? 240 : 420) : (standDepartInfo || multiWp) ? 420 : 270;
      const rawCheckList =
        (multiWp || standDepartInfo || (list.length >= 2 && (list[0].reverse || list[0]._rackPivot || list[0]._standPivot)))
          ? list.slice(0, 6)
          : [list[0]];
      const checkList = [rawCheckList[0]];
      if (rawCheckList.length > 1) {
        const reachDist = (arcMaxSteps / 60) * 2.8 + 1.5;
        let cumD = Math.hypot(rawCheckList[0].x - fx, rawCheckList[0].y - fy);
        for (let ci = 1; ci < rawCheckList.length; ci++) {
          if (ci >= 2 && cumD >= reachDist) break;
          cumD += Math.hypot(rawCheckList[ci].x - rawCheckList[ci - 1].x, rawCheckList[ci].y - rawCheckList[ci - 1].y);
          checkList.push(rawCheckList[ci]);
        }
      }
      const isChargerRowRev = Boolean(list[0]?.reverse && mode === "agf" && ((fy <= oy - 36.5 && fy >= oy - 37.05) || (fy <= oy - 38.85 && fy >= oy - 39.25)) && Math.abs(fx - ox) <= 18.0);
      const moveHeading = isChargerRowRev ? wrapPi(opts.heading + Math.PI) : opts.heading;
      const firstTurn = Math.abs(wrapPi(Math.atan2(list[0].x - fx, list[0].y - fy) - moveHeading));
      const tightTurnCheck = !list[0]?._rackPivot && !list[0]?._standPivot && startMinDist < 2.8 && ((isChargerRowRev ? firstTurn > 1.2 : (directTurn > 1.2 || firstTurn > 1.2)) || nearContainerSideStart);
      const wp0 = checkList[0];
      const firstWpKey = (tightTurnCheck ? "T:" : "") + waypointKey(wp0);
      if (checkList.length > 1 && arcFailedFirstWp.has(firstWpKey)) return false;
      let key = arcMaxSteps + ":" + firstWpKey;
      for (let i = 1; i < checkList.length; i++) key += "|" + waypointKey(checkList[i]);
      const hit = arcCache.get(key);
      if (hit) {
        if (hit.failedFirst) arcFailedFirstWp.add(firstWpKey);
        return hit.ok;
      }
      const arcSimState = {
        x: fx,
        y: fy,
        heading: opts.heading,
        speed: 0,
        steerAngleRad: 0,
        forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
        sideShiftM: 0,
        mastTiltRad: 0,
        wheelSpinRad: 0,
        lidarSpinRad: 0,
        carriedWcid: opts.carriedWcid ?? 0,
        loaded: Boolean(opts.loaded || opts.carriedWcid),
      };
      const arcMinClear = startMinDist < AGF_SPECS.hullRadiusM + 0.04 ? AGF_SPECS.hullRadiusM : AGF_SPECS.hullRadiusM + 0.04;
      const arcFail = checkList.length > 1 ? { x: fx, y: fy, step: 0, wpIdx: -1 } : null;
      let ok = isAgfArcClear(arcSimState, checkList, obstacles, arcMinClear, startMinDist, {
        maxSteps: arcMaxSteps,
        speedScales: [1.0],
        ...(arcFail ? { _failInfo: arcFail } : {}),
      });
      if (!ok && arcFail && arcFail.wpIdx === 0 && Math.hypot(wp0.x - arcFail.x, wp0.y - arcFail.y) > 1.30 && Math.hypot(wp0.x - fx, wp0.y - fy) > 1.30) {
        arcFailedFirstWp.add(firstWpKey);
      }
      if (ok && tightTurnCheck) {
        const arcFailT = checkList.length > 1 ? { x: fx, y: fy, step: 0, wpIdx: -1 } : null;
        ok = isAgfArcClear(arcSimState, checkList, obstacles, arcMinClear, startMinDist, {
          maxSteps: Math.min(arcMaxSteps, 180),
          speedScales: [0.45],
          checkTurnRunout: true,
          ...(arcFailT ? { _failInfo: arcFailT } : {}),
        });
        if (!ok && arcFailT && arcFailT.wpIdx === 0 && Math.hypot(wp0.x - arcFailT.x, wp0.y - arcFailT.y) > 1.30 && Math.hypot(wp0.x - fx, wp0.y - fy) > 1.30) {
          arcFailedFirstWp.add(firstWpKey);
        }
      }
      arcCache.set(key, { ok, failedFirst: checkList.length > 1 && arcFailedFirstWp.has(firstWpKey) });
      return ok;
    };

    let rackDepartInfo = null;
    let aisleAxisExitInfo = null;
    if (checkAgfDeparture && hasRackBounds && fx >= rackMinX - 0.8 && fx <= rackMaxX + 0.8) {
      let closestAisleY = null;
      let bestAisleDy = 1.75;
      for (let i = 0; i < aisleList.length; i++) {
        const dy = Math.abs(fy - aisleList[i].y);
        if (dy < bestAisleDy) {
          bestAisleDy = dy;
          closestAisleY = aisleList[i].y;
        }
      }
      if (closestAisleY !== null) {
        const [fHx, fHy] = headingForward(opts.heading);
        const facingNorthRack = fHy > 0.70;
        const facingSouthRack = fHy < -0.70;
        if (facingNorthRack || facingSouthRack) {
          let faceDist = Infinity;
          for (const r of racks.values()) {
            const b = r.worldBounds;
            if (!b || fx < b.minX - 0.8 || fx > b.maxX + 0.8) continue;
            if (facingNorthRack && b.minY >= fy - 0.35) {
              faceDist = Math.min(faceDist, b.minY - fy);
            } else if (facingSouthRack && b.maxY <= fy + 0.35) {
              faceDist = Math.min(faceDist, fy - b.maxY);
            }
          }
          if (faceDist < 2.65) {
            rackDepartInfo = {
              aisleY: closestAisleY,
              fHx,
              fHy,
              faceDist,
              facingNorthRack,
            };
          }
        } else if (
          bestAisleDy <= 1.65 &&
          fx >= rackMinX - 0.5 &&
          fx <= rackMaxX + 0.5 &&
          Math.abs(fHx) > 0.65 &&
          (targetAisleY !== closestAisleY || (fHx > 0 ? tx < fx - 0.5 : tx > fx + 0.5))
        ) {
          const isEast = fHx > 0;
          const exitX = isEast ? eastX : westX;
          const oppExitX = isEast ? westX : eastX;
          const leadX = isEast ? Math.min(eastX - 1.2, fx + 2.2) : Math.max(westX + 1.5, fx - 2.2);
          const oppLeadX = isEast ? Math.max(westX + 1.5, fx - 2.2) : Math.min(eastX - 1.2, fx + 2.2);
          const dyAxisExit = isEast && Math.abs(ty - closestAisleY) > 1.5 ? (ty < closestAisleY ? -1.2 : 1.2) : 0;
          const axisEnd = isEast
            ? [
              { x: eastX - 1.2, y: closestAisleY, skipTol: 0.35, speedLimit: 0.90, _turnThrottle: true },
              { x: eastX, y: closestAisleY, skipTol: 0.25, speedLimit: 0.70, _turnThrottle: true },
              ...(dyAxisExit !== 0 ? [{ x: eastX, y: closestAisleY + dyAxisExit, skipTol: 0.35, speedLimit: 0.95, _turnThrottle: true }] : []),
            ]
            : [
              { x: westX + 1.5, y: closestAisleY, skipTol: 0.35, speedLimit: 1.1 },
              { x: westX, y: closestAisleY, skipTol: 0.35, speedLimit: 1.0 },
            ];
          const oppAxisEnd = isEast
            ? [
              { x: westX + 1.5, y: closestAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.85 },
              { x: westX, y: closestAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.85 },
            ]
            : [
              { x: eastX - 1.2, y: closestAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.85 },
              { x: eastX, y: closestAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.85 },
            ];
          const skewedAislePrefix = [];
          const altPrefixes = [];
          if (Math.abs(fy - closestAisleY) > 0.40 && startMinDist < 0.65) {
            const oppEdgeX = isEast ? rackMinX - 0.5 : rackMaxX + 0.5;
            const oppEaseY = fy + (closestAisleY - fy) * 0.28;
            altPrefixes.push(
              [{ x: exitX, y: fy, skipTol: 0.35, speedLimit: 1.35, _turnThrottle: true }, { x: exitX, y: closestAisleY, skipTol: 0.35, speedLimit: 1.0, _turnThrottle: true }],
              [{ x: oppExitX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, { x: oppExitX, y: closestAisleY, skipTol: 0.35, speedLimit: 1.0 }],
              [{ x: oppEdgeX, y: oppEaseY, reverse: true, skipTol: 0.35, speedLimit: 0.85 }, { x: oppExitX, y: closestAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.85 }],
            );
          }
          if (Math.abs(fHy) > 0.25 || Math.abs(fy - closestAisleY) > 0.25) {
            const rx = fx - fHx * 0.90;
            const ry = fy - fHy * 0.90;
            if (Math.abs(ry - closestAisleY) <= 0.85 && pathIsClear(fx, fy, rx, ry, obstacles, 0.55)) {
              skewedAislePrefix.push({ x: rx, y: ry, reverse: true, skipTol: 0.18, speedLimit: 0.35 });
            }
            skewedAislePrefix.push({ x: leadX, y: closestAisleY, skipTol: 0.25, speedLimit: 0.45 });
            const wideLeadX = isEast ? Math.min(eastX - 1.2, fx + 4.2) : Math.max(westX + 1.5, fx - 4.2);
            for (const dRev of [0.45, 0.70, 1.05, 1.55]) {
              const rx2 = fx - fHx * dRev;
              const ry2 = fy - fHy * dRev;
              if (pathIsClear(fx, fy, rx2, ry2, obstacles, 0.50)) {
                altPrefixes.push([
                  { x: rx2, y: ry2, reverse: true, skipTol: 0.18, speedLimit: 0.35 },
                  { x: leadX, y: closestAisleY, skipTol: 0.25, speedLimit: 0.45 },
                  ...axisEnd,
                ]);
                if (dRev >= 1.0 && Math.abs(wideLeadX - leadX) > 0.6) {
                  altPrefixes.push([
                    { x: rx2, y: ry2, reverse: true, skipTol: 0.22, speedLimit: 0.45 },
                    { x: wideLeadX, y: closestAisleY, skipTol: 0.30, speedLimit: 0.65 },
                    ...axisEnd,
                  ]);
                }
                if (Math.abs(fHy) > 0.25) {
                  altPrefixes.push([
                    { x: rx2, y: ry2, reverse: true, skipTol: 0.22, speedLimit: 0.55 },
                    { x: oppLeadX, y: closestAisleY, reverse: true, skipTol: 0.30, speedLimit: 0.75 },
                    ...oppAxisEnd,
                  ]);
                }
              }
            }
            const sgnY = fHy >= 0 ? 1 : -1;
            const sideSign = isEast ? 1 : -1;
            const turnSign = sideSign * sgnY;
            const revAlignX2 = isEast ? Math.min(eastX - 0.6, fx + 2.80) : Math.max(westX + 0.6, fx - 2.80);
            const pivAlignX2 = isEast ? Math.min(eastX - 0.6, fx + 4.0) : Math.max(westX + 0.6, fx - 4.0);
            if (Math.abs(fy - closestAisleY) > 0.40) {
              const curveX = isEast ? Math.min(eastX - 1.2, fx + 3.8) : Math.max(westX + 1.5, fx - 3.8);
              altPrefixes.push([
                { x: curveX, y: closestAisleY, skipTol: 0.35, speedLimit: 0.75, _rackPivot: true },
                ...axisEnd,
              ]);
              const curveMidX = isEast ? Math.min(eastX - 1.2, fx + 1.6) : Math.max(westX + 1.5, fx - 1.6);
              altPrefixes.push([
                { x: curveMidX, y: (fy + closestAisleY) * 0.5, skipTol: 0.25, speedLimit: 0.55, _rackPivot: true },
                { x: curveX, y: closestAisleY, skipTol: 0.35, speedLimit: 0.85 },
                ...axisEnd,
              ]);
              for (const dRevAxis of [1.6, 2.4, 3.2]) {
                const arx = fx - fHx * dRevAxis;
                const ary = clamp(fy - fHy * dRevAxis + (closestAisleY - fy) * 0.25, Math.min(fy, closestAisleY), Math.max(fy, closestAisleY));
                if (pathIsClear(fx, fy, arx, ary, obstacles, 0.52)) {
                  altPrefixes.push([
                    { x: arx, y: ary, reverse: true, skipTol: 0.25, speedLimit: 0.55, _rackPivot: true },
                    { x: curveX, y: closestAisleY, skipTol: 0.35, speedLimit: 0.75 },
                    ...axisEnd,
                  ]);
                }
              }
            }
            altPrefixes.push([
              { x: fx - sideSign * 0.55, y: fy - sgnY * 0.02, reverse: true, skipTol: 0.25, speedLimit: 0.14, _rackPivot: true },
              { x: fx + sideSign * 1.20, y: fy - sgnY * 0.02, skipTol: 0.25, speedLimit: 0.40 },
              { x: revAlignX2, y: closestAisleY, skipTol: 0.35, speedLimit: 0.70 },
              ...axisEnd,
            ]);
            for (const [dPiv, angPiv] of [[0.85, 0.75], [0.55, 0.85], [0.65, 1.10], [0.55, 1.35], [0.45, 0.55], [0.45, -0.55]]) {
              altPrefixes.push([
                {
                  x: fx + Math.sin(opts.heading + turnSign * angPiv) * dPiv,
                  y: fy + Math.cos(opts.heading + turnSign * angPiv) * dPiv,
                  skipTol: 0.18,
                  speedLimit: 0.35,
                  _rackPivot: true,
                },
                { x: leadX, y: closestAisleY, skipTol: 0.30, speedLimit: 0.55 },
                ...(Math.abs(pivAlignX2 - leadX) > 0.6 ? [{ x: pivAlignX2, y: closestAisleY, skipTol: 0.35, speedLimit: 0.85 }] : []),
                ...axisEnd,
              ]);
            }
          }
          aisleAxisExitInfo = {
            aisleY: closestAisleY,
            isEast,
            fHx,
            exitX,
            prefix: [
              ...skewedAislePrefix,
              ...axisEnd,
            ],
            altPrefixes,
          };
        }
      }
    }
    const buildRackDepartPrefixes = () => {
      const aisleY = rackDepartInfo.aisleY;
      const sgn = Math.sign(rackDepartInfo.fHy);
      const rackFaceY = fy + sgn * rackDepartInfo.faceDist;
      const anchorY = rackDepartInfo.faceDist < 1.38
        ? rackFaceY - sgn * 1.40
        : fy;
      const revBase = rackDepartInfo.faceDist < 1.38
        ? [{ x: fx, y: anchorY, reverse: true, skipTol: 0.15, speedLimit: 0.45 }]
        : [];
      const wp0Y = rackDepartInfo.faceDist < 1.38 ? anchorY - sgn * 0.02 : anchorY;
      const westPrefix = [
        ...revBase,
        { x: fx + 0.55, y: wp0Y, reverse: true, skipTol: 0.25, speedLimit: 0.14 },
        { x: fx - 1.20, y: anchorY - sgn * 0.02, skipTol: 0.25, speedLimit: 0.40 },
      ];
      const eastPrefix = [
        ...revBase,
        { x: fx - 0.55, y: wp0Y, reverse: true, skipTol: 0.25, speedLimit: 0.14 },
        { x: fx + 1.20, y: anchorY - sgn * 0.02, skipTol: 0.25, speedLimit: 0.40 },
      ];
      const dyExit = Math.abs(ty - aisleY) > 1.5 ? (ty < aisleY ? -1.2 : 1.2) : 0;
      const westAisleExit = [{ x: westX, y: aisleY, skipTol: 0.45, speedLimit: 1.35, _turnThrottle: true }];
      const eastAisleExit = dyExit !== 0
        ? [
          { x: eastX - 0.9, y: aisleY, skipTol: 0.35, speedLimit: 1.0, _turnThrottle: true },
          { x: eastX, y: aisleY + dyExit, skipTol: 0.45, speedLimit: 1.1, _turnThrottle: true },
        ]
        : [{ x: eastX, y: aisleY, skipTol: 0.45, speedLimit: 1.35, _turnThrottle: true }];
      const obliquePrefixes = [];
      const sideSigns = Math.abs(rackDepartInfo.fHx) > 0.20
        ? [rackDepartInfo.fHx >= 0 ? 1 : -1]
        : (rackDepartInfo.faceDist >= 1.38 ? [1, -1] : []);
      if (fx < rackMinX + 0.25 && rackDepartInfo.facingNorthRack && rackDepartInfo.fHx <= 0.05) {
        const fwdClr = { x: fx + rackDepartInfo.fHx * 4.0, y: fy + rackDepartInfo.fHy * 4.0, skipTol: 0.35, speedLimit: 1.0 };
        obliquePrefixes.push({
          side: "west",
          pref: [fwdClr],
          revOppExit: [{ x: westX, y: northY, skipTol: 0.45 }],
        });
      }
      if (fx > rackMaxX - 0.25 && rackDepartInfo.facingNorthRack && rackDepartInfo.fHx >= -0.05) {
        const fwdClr = { x: fx + rackDepartInfo.fHx * 4.0, y: fy + rackDepartInfo.fHy * 4.0, skipTol: 0.35, speedLimit: 1.0 };
        obliquePrefixes.push({
          side: "east",
          pref: [fwdClr],
          revOppExit: [{ x: eastX, y: northY, skipTol: 0.45 }],
        });
      }
      if (fx < rackMinX + 0.25 && !rackDepartInfo.facingNorthRack && rackDepartInfo.fHx <= 0.05) {
        const fwdClr = { x: fx + rackDepartInfo.fHx * 4.0, y: fy + rackDepartInfo.fHy * 4.0, skipTol: 0.35, speedLimit: 1.0 };
        obliquePrefixes.push({
          side: "west",
          pref: [fwdClr],
          revOppExit: [{ x: westX, y: southY, skipTol: 0.45 }],
        });
      }
      if (fx > rackMaxX - 0.25 && !rackDepartInfo.facingNorthRack && rackDepartInfo.fHx >= -0.05) {
        const fwdClr = { x: fx + rackDepartInfo.fHx * 4.0, y: fy + rackDepartInfo.fHy * 4.0, skipTol: 0.35, speedLimit: 1.0 };
        obliquePrefixes.push({
          side: "east",
          pref: [fwdClr],
          revOppExit: [{ x: eastX, y: southY, skipTol: 0.45 }],
        });
      }
      for (const sideSign of sideSigns) {
        const turnSign = sideSign * sgn;
        const h0 = opts.heading;
        const alignX1 = sideSign > 0 ? Math.min(eastX - 1.2, fx + 1.5) : Math.max(westX + 1.2, fx - 1.5);
        const alignX2 = sideSign > 0 ? Math.min(eastX - 0.6, fx + 3.2) : Math.max(westX + 0.6, fx - 3.2);
        const align1Y = Math.abs(rackDepartInfo.fHx) <= 0.20 ? fy + sgn * 0.15 : aisleY;
        for (const dRev of [0.85, 1.35, 2.10, 2.70]) {
          const rx = fx - rackDepartInfo.fHx * dRev;
          const ry = fy - rackDepartInfo.fHy * dRev;
          if (Math.abs(ry - aisleY) <= 1.55 && pathIsClear(fx, fy, rx, ry, obstacles, 0.50)) {
            const revWp = { x: rx, y: ry, reverse: true, skipTol: 0.20, speedLimit: 0.45, _rackPivot: true };
            obliquePrefixes.push({
              side: sideSign > 0 ? "east" : "west",
              pref: [
                revWp,
                { x: alignX1, y: aisleY, skipTol: 0.25, speedLimit: 0.45 },
                ...(Math.abs(alignX2 - alignX1) > 0.6 ? [{ x: alignX2, y: aisleY, skipTol: 0.35, speedLimit: 0.75 }] : []),
              ],
              revOppExit: sideSign > 0
                ? [{ x: westX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 0.90 }]
                : [{ x: eastX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 0.90 }],
            });
            obliquePrefixes.push({
              side: sideSign > 0 ? "west" : "east",
              pref: [revWp],
              revOppExit: sideSign > 0
                ? [{ x: westX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 0.90 }]
                : [{ x: eastX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 0.90 }],
            });
          }
        }
        for (const [dPiv, angPiv] of [[0.42, 1.25], [0.55, 1.45], [0.70, 1.30], [0.65, 1.40]]) {
          const pivWp = {
            x: fx + Math.sin(h0 + turnSign * angPiv) * dPiv,
            y: fy + Math.cos(h0 + turnSign * angPiv) * dPiv,
            skipTol: 0.15,
            speedLimit: 0.25,
            _rackPivot: true,
          };
          const fwdPref = [
            pivWp,
            { x: alignX1, y: align1Y, skipTol: 0.25, speedLimit: 0.40 },
            ...(Math.abs(alignX2 - alignX1) > 0.6 ? [{ x: alignX2, y: aisleY, skipTol: 0.35, speedLimit: 0.75 }] : []),
          ];
          obliquePrefixes.push({
            side: sideSign > 0 ? "east" : "west",
            pref: fwdPref,
            revOppExit: sideSign > 0
              ? [{ x: westX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 1.0 }]
              : [{ x: eastX, y: aisleY, reverse: true, skipTol: 0.45, speedLimit: 1.0 }],
          });
        }
      }
      return { aisleY, westPrefix, eastPrefix, westAisleExit, eastAisleExit, obliquePrefixes };
    };

    if (checkAgfDeparture && !rackDepartInfo) {
      const [fHx, fHy] = headingForward(opts.heading);
      let minStandDist = 1.85;
      for (let i = 0; i < obstacles.length; i++) {
        const b = obstacles[i];
        if (!b || b.kind !== "stand") continue;
        const dStand = pointToObstacleDist(fx, fy, b);
        if (dStand >= minStandDist) continue;
        const scx = (b.x0 + b.x1) * 0.5;
        const scy = (b.y0 + b.y1) * 0.5;
        const sd = Math.hypot(scx - fx, scy - fy);
        const dot = sd > 1e-4 ? ((scx - fx) * fHx + (scy - fy) * fHy) / sd : 0;
        minStandDist = dStand;
        standDepartInfo = { fHx, fHy, faceDist: dStand, dot };
      }
    }

    const crossAisleY = oy + 20.0;
    const isZoneAPadApproachTarget =
      mode === "agf" &&
      ty >= oy + 20.5 &&
      ty <= oy + 24.85 &&
      tx >= ox - 45.0 &&
      tx <= ox - 4.0 &&
      !obstacles.some((b) => b?.kind === "container" && pointToObstacleDist(tx, ty, b) <= 1.35);
    const isAlignedZoneASouthApproach =
      isZoneAPadApproachTarget &&
      Math.abs(fx - tx) <= 0.35 &&
      fy <= ty &&
      fy >= crossAisleY - 1.5;

    let isLiftTableAgfTarget = false;
    if (mode === "agf" && opts.ignoreLiftTableObstacles !== true) {
      for (const lt of liftTables.values()) {
        if (lt.agfApproachPos && Math.hypot(tx - lt.agfApproachPos[0], ty - lt.agfApproachPos[1]) <= 0.15) {
          isLiftTableAgfTarget = true;
          break;
        }
      }
    }
    let closeTargetObs = null;
    let closeTargetDist = Infinity;
    const minTargetObsDist = (mode === "agf" && opts.docking !== true) ? minDistanceToObstacles(tx, ty, obstacles) : Infinity;
    const offCenterCloseAisle = targetAisleY !== null && Math.abs(ty - targetAisleY) > 0.40 && minTargetObsDist < 1.35;
    const hasTargetHeading = mode === "agf" && Number.isFinite(opts.targetHeading);
    const hasTargetDocking = mode === "agf" && Boolean(opts.targetDocking);
    const closeAlignMaxDist = (hasTargetHeading && hasTargetDocking) ? 2.15 : 2.08;
    if (
      mode === "agf" &&
      opts.docking !== true &&
      (targetAisleY === null || offCenterCloseAisle) &&
      ((hasTargetHeading && hasTargetDocking) ||
        ((!isSouthOfChargers || minTargetObsDist < 1.35) &&
          (!isZoneDStandTarget || minTargetObsDist < 1.32) &&
          (!isZoneCStandTarget || minTargetObsDist < 1.32))) &&
      !isLiftTableAgfTarget &&
      (!enteringAisleFromOutside || offCenterCloseAisle) &&
      !isZoneAPadApproachTarget
    ) {
      for (let i = 0; i < obstacles.length; i++) {
        const b = obstacles[i];
        if (!b) continue;
        const dObs = pointToObstacleDist(tx, ty, b);
        if (dObs < closeTargetDist) {
          closeTargetDist = dObs;
          closeTargetObs = b;
        }
      }
    }
    const needCloseTargetAlign = Boolean(closeTargetObs && closeTargetDist >= 0.42 && closeTargetDist <= closeAlignMaxDist);
    const isMidAisleBehind =
      mode === "agf" &&
      checkAgfDeparture &&
      targetAisleY !== null &&
      hasRackBounds &&
      fx >= rackMinX - 0.5 &&
      fx <= rackMaxX + 0.5 &&
      Math.abs(fy - targetAisleY) <= 1.2 &&
      Math.abs(ty - fy) <= 0.5 &&
      directTurn > 2.0 &&
      checkSegClear(fx, fy, tx, ty, true, true);
    if (isMidAisleBehind) {
      const revSub = subdivideWaypoints(fx, fy, [{ x: tx, y: ty, reverse: true }], 4.5);
      const midSteps = Math.min(2400, Math.max(600, Math.ceil(distDirect * 150)));
      const midClear = (wps) => {
        const sub = subdivideWaypoints(fx, fy, wps, 4.5);
        for (let i = 0; i < sub.length; i++) {
          const a = i === 0 ? { x: fx, y: fy } : sub[i - 1];
          const b = sub[i];
          if (!checkSegClear(a.x, a.y, b.x, b.y, i === 0, i === sub.length - 1)) return false;
        }
        return isAgfArcClear(
          {
            x: fx,
            y: fy,
            heading: opts.heading,
            speed: 0,
            steerAngleRad: 0,
            forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
            sideShiftM: 0,
            mastTiltRad: 0,
            wheelSpinRad: 0,
            lidarSpinRad: 0,
            carriedWcid: opts.carriedWcid ?? 0,
            loaded: Boolean(opts.loaded || opts.carriedWcid),
          },
          sub,
          obstacles,
          AGF_SPECS.hullRadiusM,
          startMinDist,
          { maxSteps: midSteps + 600, speedScales: [1.0], requireArrival: true },
        );
      };
      if (Math.abs(ty - fy) <= 0.08 && midClear(revSub)) {
        return revSub;
      }
      const [fHxMid] = headingForward(opts.heading);
      const aisleDirX = Math.abs(fHxMid) >= 0.35 ? Math.sign(fHxMid) : Math.sign(fx - tx || 1);
      const midCands = [];
      for (const dShift of [2.6, 3.2, 3.8]) {
        midCands.push([
          { x: tx - aisleDirX * dShift, y: targetAisleY, reverse: true, skipTol: 0.25, speedLimit: 0.85 },
          { x: tx, y: ty, speedLimit: 0.85 },
        ]);
        midCands.push([
          { x: tx + aisleDirX * dShift, y: targetAisleY, skipTol: 0.25, speedLimit: 0.90 },
          { x: tx, y: ty, reverse: true, speedLimit: 0.85 },
        ]);
      }
      if (midClear(revSub)) return revSub;
      for (const mc of midCands) {
        if (midClear(mc)) {
          return subdivideWaypoints(fx, fy, mc, 4.5);
        }
      }
    }
    const [fHxDirect, fHyDirect] = checkAgfDeparture ? headingForward(opts.heading) : [0, 0];
    const isAlignedSouthCharger =
      isSouthOfChargersStart &&
      isSouthOfChargers &&
      Math.abs(ty - fy) < 0.25 &&
      (!checkAgfDeparture || (Math.abs(fHyDirect) < 0.25 && (tx - fx) * fHxDirect > 0));
    const directSub = mode === "agf" ? subdivideWaypoints(fx, fy, [{ x: tx, y: ty }], 4.5) : [{ x: tx, y: ty }];
    const needDirectArrivalCheck = Boolean(
      checkAgfDeparture &&
      distDirect <= 3.0 &&
      (Number.isFinite(opts.targetHeading) || opts.targetDocking || distDirect <= 1.5 || startMinDist < 2.2),
    );
    const directArcSub = needDirectArrivalCheck && directSub.length > 0 && (Number.isFinite(opts.targetHeading) || opts.targetDocking)
      ? [
          ...directSub.slice(0, -1),
          {
            ...directSub[directSub.length - 1],
            ...(Number.isFinite(opts.targetHeading) ? { heading: opts.targetHeading } : {}),
            ...(opts.targetDocking ? { docking: true } : {}),
          },
        ]
      : directSub;
    if (
      !needCloseTargetAlign &&
      !isZoneCStandTarget &&
      !(isZoneAPadApproachTarget && !isAlignedZoneASouthApproach) &&
      !(enteringAisleFromOutside && directTurn > 0.35) &&
      !(isNearRackEndAisleEntry && directTurn > 0.35) &&
      !(rackDepartInfo && directTurn > 0.35) &&
      !(standDepartInfo && directTurn > 0.35) &&
      !(isSouthOfChargers && !isAlignedSouthCharger) &&
      !(isSouthOfChargersStart && fy > oy - 41.5 && ty > oy - 39.0) &&
      checkSegClear(fx, fy, tx, ty, true, true) &&
      arcClearFor(directSub.slice(0, 6), true) &&
      (!checkAgfDeparture ||
        opts.validateFullRoute === false ||
        isAgfArcClear(
          {
            x: fx,
            y: fy,
            heading: opts.heading,
            speed: 0,
            steerAngleRad: 0,
            forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
            sideShiftM: 0,
            mastTiltRad: 0,
            wheelSpinRad: 0,
            lidarSpinRad: 0,
            carriedWcid: opts.carriedWcid ?? 0,
            loaded: Boolean(opts.loaded || opts.carriedWcid),
          },
          directArcSub,
          obstacles,
          AGF_SPECS.hullRadiusM + 0.02,
          startMinDist,
          {
            maxSteps: needDirectArrivalCheck
              ? Math.min(2400, Math.max(600, Math.ceil(distDirect * 150)))
              : Math.min(2400, Math.max(420, Math.ceil(distDirect * 32))),
            speedScales: [1.0],
            ...(needDirectArrivalCheck ? { requireArrival: true } : {}),
          },
        ))
    ) {
      return directSub;
    }

    const buildAisleEntrySuffix = (side, arrX, arrY) => {
      const isWest = side === "west";
      const spineX = isWest ? westX : eastX;
      const aisleTurnSpeedLimit = 1.15;
      const turnExitX = isWest ? spineX + 1.25 : spineX - 1.25;
      const rawMouthX = isWest
        ? (hasRackBounds ? rackMinX - 1.6 : ox - 17.6)
        : (hasRackBounds ? rackMaxX + 1.1 : ox + 7.6);
      const mouthX = isWest ? Math.min(rawMouthX, tx) : Math.max(rawMouthX, tx);
      const pts = [];
      if (!isWest) {
        if (arrY > targetAisleY + 7.5 && Math.abs(arrX - spineX) > 1.5) {
          const highY = Math.min(arrY - 1.5, Math.max(northY + 3.0, targetAisleY + 6.5));
          if (highY > targetAisleY + 3.8) {
            pts.push({ x: spineX, y: highY, skipTol: 0.75 });
          }
        }
        if (arrY < targetAisleY - 3.2) {
          pts.push({ x: spineX, y: targetAisleY - 3.0, skipTol: 0.45 });
        } else if (arrY <= targetAisleY - 1.0) {
          pts.push({ x: spineX, y: targetAisleY - 2.6, skipTol: 0.45 });
        } else if (arrY > targetAisleY + 3.2) {
          pts.push({ x: spineX, y: targetAisleY + 3.0, skipTol: 0.45 });
        } else if (arrY >= targetAisleY + 1.0) {
          pts.push({ x: spineX, y: targetAisleY + 2.6, skipTol: 0.45 });
        }
      } else if (
        arrX < westX - 4.0 ||
        arrX > eastX + 4.0 ||
        arrY < southY - 2.0
      ) {
        if (arrY < targetAisleY - 3.2) {
          pts.push({ x: spineX, y: targetAisleY - 3.0, skipTol: 0.45 });
        } else if (arrY < targetAisleY - 1.2 && Math.abs(arrX - spineX) > 2.0) {
          pts.push({ x: spineX, y: targetAisleY - 2.6, skipTol: 0.45 });
        } else if (arrY > targetAisleY + 3.2) {
          pts.push({ x: spineX, y: targetAisleY + 3.0, skipTol: 0.45 });
        } else if (arrY > targetAisleY + 1.2 && Math.abs(arrX - spineX) > 2.0) {
          pts.push({ x: spineX, y: targetAisleY + 2.6, skipTol: 0.45 });
        }
      }
      const aisleNavY = targetAisleY;
      if ((!isWest && arrY <= aisleNavY - 1.0) || (isWest && arrY < aisleNavY - 1.2)) {
        pts.push({ x: spineX, y: aisleNavY - 0.85, skipTol: 0.35 });
      } else if ((!isWest && arrY >= aisleNavY + 1.0) || (isWest && arrY > aisleNavY + 1.2)) {
        pts.push({ x: spineX, y: aisleNavY + 0.85, skipTol: 0.35 });
      } else if (isWest && arrX < spineX - 1.2) {
        pts.push({ x: spineX - 0.85, y: aisleNavY, skipTol: 0.35 });
      } else if (!isWest && arrX > spineX + 1.2) {
        pts.push({ x: spineX + 0.85, y: aisleNavY, skipTol: 0.35 });
      }
      pts.push({ x: spineX, y: aisleNavY, skipTol: 0.30, speedLimit: aisleTurnSpeedLimit });
      if (!offCenterCloseAisle || (isWest ? tx - turnExitX >= 3.8 : turnExitX - tx >= 3.8)) {
        pts.push({ x: turnExitX, y: aisleNavY, skipTol: 0.35, speedLimit: isWest ? 1.15 : 1.20 });
      }
      if (!offCenterCloseAisle || (isWest ? tx - mouthX >= 3.8 : mouthX - tx >= 3.8)) {
        const mouthNearTgt = Math.hypot(mouthX - tx, aisleNavY - ty) < 0.85;
        pts.push({
          x: mouthX,
          y: aisleNavY,
          skipTol: mouthNearTgt ? 0.20 : 0.40,
          speedLimit: mouthNearTgt ? 0.75 : 1.25,
        });
      }
      if (isWest ? tx > mouthX + 1.5 : tx < mouthX - 1.5) {
        const alignBack = offCenterCloseAisle
          ? ((isWest ? tx - 5.4 > mouthX + 1.8 : tx + 5.4 < mouthX - 1.8) ? 5.4 : 3.6)
          : 0;
        const alignInX = offCenterCloseAisle
          ? (isWest
            ? Math.min(tx - alignBack, hasRackBounds ? rackMaxX - 1.2 : tx - alignBack)
            : Math.max(tx + alignBack, hasRackBounds ? rackMinX + 1.2 : tx + alignBack))
          : (isWest
            ? Math.min(tx, hasRackBounds ? rackMinX + 0.2 : ox - 15.8)
            : Math.max(tx, hasRackBounds ? rackMaxX - 0.2 : ox + 6.3));
        if (
          (isWest ? (alignInX > mouthX + 0.5 && alignInX < tx - 0.35) : (alignInX < mouthX - 0.5 && alignInX > tx + 0.35)) &&
          (!offCenterCloseAisle || Math.abs(alignInX - mouthX) >= 1.8)
        ) {
          pts.push({ x: alignInX, y: targetAisleY, skipTol: offCenterCloseAisle ? 0.35 : 0.45, speedLimit: offCenterCloseAisle ? 1.15 : 1.95 });
        }
      }
      return pts;
    };

    const rankedShortcuts = [];
    let bestShortcut = null;
    let bestShortcutScore = Infinity;
    let bestCorridorScore = Infinity;
    let corridorShortcutCount = 0;
    const [fHxStart, fHyStart] = checkAgfDeparture ? headingForward(opts.heading) : [0, 0];
    const useMultiWpArc = Boolean(
      (!nearContainerStart || nearContainerSideStart || (isZoneAPadApproachTarget && fy > oy + 23.0)) &&
        (enteringAisleFromOutside ||
          isNearRackEndAisleEntry ||
          isSouthOfChargersStart ||
          nearContainerSideStart ||
          (isZoneAPadApproachTarget && fy > oy + 23.0) ||
          (startMinDist < 2.8 && directTurn > 1.2))
    );
    const scoreSeqCache = new Map();
    const scoreTarget = { x: tx, y: ty };
    const scoreSeq = (seq) => {
      const pts = [{ x: fx, y: fy }];
      let seqKey = "";
      for (const p of seq) {
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const nearStart = p.reverse ? 0.05 : 0.35;
        if (withinTarget(p, pts[0], nearStart) || withinTarget(p, scoreTarget, 0.35)) continue;
        pts.push(p);
        // Subdivision can drop a speed limit before the first arc.
        seqKey += waypointKey(p) + (+!!(p._turnThrottle || p._noSubdivideSpeed)) + "|";
      }
      const cached = scoreSeqCache.get(seqKey);
      if (cached !== undefined) return cached;
      pts.push(scoreTarget);
      for (let i = 0; i < pts.length - 1; i++) {
        if (!checkSegClear(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, i === 0, i === pts.length - 2)) {
          scoreSeqCache.set(seqKey, Infinity);
          return Infinity;
        }
      }
      if ((rackDepartInfo || standDepartInfo) && !pts[1]?.reverse && !pts[1]?._rackPivot && !pts[1]?._standPivot) {
        const firstTurn = Math.abs(wrapPi(Math.atan2(pts[1].x - fx, pts[1].y - fy) - opts.heading));
        if (firstTurn > 0.35) {
          scoreSeqCache.set(seqKey, Infinity);
          return Infinity;
        }
      }
      if (aisleAxisExitInfo && !pts[1]?.reverse && !(pts[1]?._rackPivot && Math.abs(fy - aisleAxisExitInfo.aisleY) > 0.40 && startMinDist < 0.65)) {
        const firstTurn = Math.abs(wrapPi(Math.atan2(pts[1].x - fx, pts[1].y - fy) - opts.heading));
        if (firstTurn > 0.35 || (pts[1].x > rackMinX - 0.5 && pts[1].x < rackMaxX + 0.5 && Math.abs(pts[1].y - aisleAxisExitInfo.aisleY) > 0.40)) {
          scoreSeqCache.set(seqKey, Infinity);
          return Infinity;
        }
      }
      let d = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        d += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
      }
      if (pts[1]?.reverse) {
        d += 2.5;
      } else if (Number.isFinite(opts.heading)) {
        const firstTurn = Math.abs(wrapPi(Math.atan2(pts[1].x - fx, pts[1].y - fy) - opts.heading));
        d += firstTurn * 3.0;
      }
      if (
        mode === "agf" &&
        !isZoneCStandTarget &&
        stands.size >= 6 &&
        tx > ox + 14.57 &&
        ty >= oy - 10.84 &&
        ty <= oy + 4.84 &&
        fx <= ox + 13.43
      ) {
        const lastWp = pts[pts.length - 2];
        if (lastWp && lastWp.x < ox + 14.0) {
          d += 25.0;
        }
      }
      if (isEastMouthTarget && fx < rackMinX - 0.5 && Math.abs(ty - mouthAisleY) > 0.35) {
        const entersFromEast = pts.slice(1, -1).some((p) => p.x >= rackMaxX + 2.0);
        if (!entersFromEast) d += 18.0;
      }
      if (isWestMouthTarget && fx > rackMaxX + 0.5 && Math.abs(ty - mouthAisleY) > 0.35) {
        const entersFromWest = pts.slice(1, -1).some((p) => p.x <= rackMinX - 2.0);
        if (!entersFromWest) d += 18.0;
      }
      if (
        mode === "agf" &&
        needCloseTargetAlign &&
        closeTargetObs?.kind === "rack" &&
        closeTargetDist < 0.62 &&
        pts.length >= 4 &&
        Math.abs((pts[pts.length - 2]?.y ?? 0) - ty) < 0.25 &&
        Math.abs((pts[pts.length - 2]?.x ?? 0) - tx) > 6.0 &&
        Math.abs((pts[pts.length - 3]?.y ?? 0) - ty) > 1.5
      ) {
        d += 10.0;
      }
      const keepEastApronBypass =
        mode === "agf" &&
        !isZoneCStandTarget &&
        tx >= ox + 13.4 &&
        ty >= oy - 13.0 &&
        ty <= oy + 7.5 &&
        pts.some((p) => p.x >= ox + 17.0);
      const isZoneACloseContainerFlank =
        mode === "agf" &&
        fy > oy + 38.5 &&
        ty > oy + 24.0 &&
        needCloseTargetAlign &&
        closeTargetObs?.kind === "container" &&
        ty <= closeTargetObs.y1;
      const keepZoneABypass = isZoneACloseContainerFlank && pts.some((p) => Math.abs(p.y - crossAisleY) <= 0.5);
      if (isZoneACloseContainerFlank && !keepZoneABypass) {
        d += 45.0;
      } else if (
        keepZoneABypass &&
        (opts.carriedWcid || opts.loaded) &&
        pts.some((p) => Math.abs(p.y - (crossAisleY + 5.7)) <= 0.25)
      ) {
        d = Math.max(1.0, d - 28.0);
      }
      const isZoneANorthContainer =
        mode === "agf" &&
        ty > oy + 38.0 &&
        needCloseTargetAlign &&
        closeTargetObs?.kind === "container" &&
        ty > closeTargetObs.y1;
      const usesZoneANorthCorridor = isZoneANorthContainer && pts.some((p) => p.y >= oy + 40.0 && p.y <= oy + 42.5);
      if (isZoneANorthContainer && !usesZoneANorthCorridor) {
        d += 20.0;
      }
      const keepShortContainerStage =
        mode === "agf" &&
        distDirect < 8.0 &&
        fy > oy + 24.0 &&
        fy <= oy + 38.5 &&
        ty > oy + 24.0 &&
        needCloseTargetAlign &&
        closeTargetObs?.kind === "container" &&
        closeTargetDist < 0.85 &&
        pts.some((p) => Math.abs(p.y - crossAisleY) <= 0.5 || Math.abs(p.y - (oy + 40.5)) <= 0.5);
      if (usesZoneANorthCorridor) {
        if (corridorShortcutCount >= 10 && Number.isFinite(bestCorridorScore) && d >= bestCorridorScore * 1.45) {
          scoreSeqCache.set(seqKey, Infinity);
          return Infinity;
        }
      } else if (!keepEastApronBypass && !keepZoneABypass && !keepShortContainerStage && rankedShortcuts.length >= 20 && Number.isFinite(bestShortcutScore) && d >= bestShortcutScore * 1.45) {
        scoreSeqCache.set(seqKey, Infinity);
        return Infinity;
      }
      if (
        needArcCheck &&
        !arcClearFor(
          subdivideWaypoints(fx, fy, pts.slice(1), 4.5).slice(0, useMultiWpArc ? 6 : 4),
          useMultiWpArc,
        )
      ) {
        scoreSeqCache.set(seqKey, Infinity);
        return Infinity;
      }
      if (usesZoneANorthCorridor) {
        corridorShortcutCount++;
        if (d < bestCorridorScore) bestCorridorScore = d;
      }
      scoreSeqCache.set(seqKey, d);
      return d;
    };

    if (mode === "amr") {
      const amrGapX = Math.max(ox - 15.0, Math.min(ox + 15.0, Math.round((fx - (ox - 16.5)) / 3) * 3 + (ox - 16.5) + 1.5));
      const cands = [
        [{ x: fx, y: oy - 11.8 }, { x: ox - 18.2, y: oy - 20.5 }],
        [{ x: ox + 15.6, y: oy - 11.8 }, { x: ox - 18.2, y: oy - 20.5 }],
        [{ x: fx, y: oy - 20.5 }],
        [{ x: fx, y: oy - 20.5 }, { x: tx, y: oy - 20.5 }],
        [{ x: ox + 16.2, y: oy - 20.5 }],
        [{ x: fx, y: oy - 20.5 }, { x: ox + 16.2, y: oy - 20.5 }],
        [{ x: amrGapX, y: oy - 20.5 }, { x: tx, y: oy - 20.5 }],
        [{ x: amrGapX, y: oy - 20.5 }, { x: ox + 16.2, y: oy - 20.5 }],
        [{ x: fx, y: oy - 26.5 }, { x: ox + 18.5, y: oy - 26.5 }, { x: ox + 18.5, y: ty }],
        [{ x: fx, y: oy - 27.5 }, { x: ox + 17.5, y: oy - 27.5 }],
      ];
      for (const seq of cands) {
        const sc = scoreSeq(seq);
        if (sc < bestShortcutScore) {
          bestShortcutScore = sc;
          bestShortcut = seq;
        }
      }
    } else if (mode === "agf") {
      const zoneDBufTarget = { x: tx, y: zoneDBufY, skipTol: 0.35 };
      const zoneAPadPre = { x: tx, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 };
      const padFromSouth = fy < crossAisleY - 4.5;
      const northWestTurnY = hasRackBounds ? Math.max(northY, oy + 8.65) : oy + 8.65;
      const southChargerLaneY = isSouthOfChargers ? Math.min(ty, (needCloseTargetAlign && ty > oy - 39.25) ? oy - 39.85 : oy - 39.45) : ty;
      const zoneDHwyPullOff = (needCloseTargetAlign && closeTargetDist < 0.85) ? 7.5 : 3.8;
      const westZoneDTail = isSouthOfChargers
        ? (tx <= ox - 13.5 && needCloseTargetAlign && Math.abs(ty - (oy - 39.03)) <= 0.35
          ? [
            { x: westX, y: ty, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
            { x: ox - 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70, _noSubdivideSpeed: true },
          ]
          : [
          { x: westX, y: southChargerLaneY + 3.0, skipTol: 0.45 },
          { x: westX, y: southChargerLaneY + 1.8, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
          { x: westX, y: southChargerLaneY, skipTol: 0.22, speedLimit: 0.60, _noSubdivideSpeed: true },
          ...(tx > ox - 18.5 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox - 18.5 <= tx - 3.6) ? [{ x: ox - 18.5, y: southChargerLaneY, skipTol: 0.22, speedLimit: 0.75, _noSubdivideSpeed: true }] : []),
          ...(tx > ox - 16.0 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox - 16.2 <= tx - 3.6) ? [{ x: ox - 16.2, y: southChargerLaneY, skipTol: 0.25, speedLimit: 1.0, _noSubdivideSpeed: true }] : []),
          ...(southChargerLaneY < ty - 0.05
            ? (needCloseTargetAlign
              ? (tx - 4.2 > westX + 0.5 ? [{ x: tx - 4.2, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }] : [])
              : [{ x: tx, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }])
            : []),
        ])
        : (ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0)
          ? (tx <= ox - 13.5
            ? [
              { x: westX, y: zoneDHwyY, skipTol: 0.45 },
              { x: westX, y: oy - 34.5, skipTol: 0.45 },
              { x: ox - 17.5, y: oy - 34.5, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
              { x: ox - 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70, _noSubdivideSpeed: true },
            ]
            : tx >= ox + 13.5
              ? [
                { x: westX, y: zoneDHwyY, skipTol: 0.45 },
                { x: westX, y: oy - 34.5, skipTol: 0.45 },
                { x: ox + 17.5, y: oy - 34.5, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
                { x: ox + 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70, _noSubdivideSpeed: true },
              ]
              : [
                { x: westX, y: zoneDHwyY, skipTol: 0.45 },
                { x: westX, y: oy - 32.0, skipTol: 0.30, speedLimit: 0.80, _noSubdivideSpeed: true },
                { x: westX, y: oy - 34.5, skipTol: 0.16, speedLimit: 0.60, _noSubdivideSpeed: true },
                { x: tx - 5.2 >= westX ? tx - 5.2 : westX, y: oy - 34.5, skipTol: 0.18, speedLimit: 0.65, _noSubdivideSpeed: true },
              ])
          : [
            { x: westX, y: zoneDHwyY, skipTol: 0.45 },
            { x: (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0 && ty < oy - 24.6) ? Math.max(westX + 0.5, tx - zoneDHwyPullOff) : tx, y: zoneDHwyY, skipTol: 0.45 },
          ];
      const eastZoneDTail = isSouthOfChargers
        ? (tx >= ox + 13.5 && needCloseTargetAlign && Math.abs(ty - (oy - 39.03)) <= 0.35
          ? [
            { x: eastX, y: zoneDBufY, skipTol: 0.45 },
            { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
            { x: eastBypassX, y: ty, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
            { x: ox + 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70, _noSubdivideSpeed: true },
          ]
          : [
          { x: eastX, y: zoneDBufY, skipTol: 0.45 },
          { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
          { x: eastBypassX, y: southChargerLaneY + 3.0, skipTol: 0.45 },
          { x: eastBypassX, y: southChargerLaneY + 1.8, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
          { x: eastBypassX, y: southChargerLaneY, skipTol: 0.22, speedLimit: 0.60, _noSubdivideSpeed: true },
          ...(tx < ox + 17.5 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox + 17.8 >= tx + 3.6) ? [{ x: ox + 17.8, y: southChargerLaneY, skipTol: 0.22, speedLimit: 0.75, _noSubdivideSpeed: true }] : []),
          ...(tx < ox + 16.0 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox + 16.2 >= tx + 3.6) ? [{ x: ox + 16.2, y: southChargerLaneY, skipTol: 0.25, speedLimit: 1.0, _noSubdivideSpeed: true }] : []),
          ...(southChargerLaneY < ty - 0.05
            ? (needCloseTargetAlign
              ? (tx + 4.2 < eastBypassX - 0.5 ? [{ x: tx + 4.2, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }] : [])
              : [{ x: tx, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }])
            : []),
        ])
        : (ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0)
          ? (tx >= ox + 13.5
            ? [
              { x: eastX, y: zoneDBufY, skipTol: 0.45 },
              { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
              { x: eastBypassX, y: oy - 34.5, skipTol: 0.45 },
              { x: ox + 17.5, y: oy - 34.5, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true },
              { x: ox + 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70, _noSubdivideSpeed: true },
            ]
            : [
              { x: eastX, y: zoneDBufY, skipTol: 0.45 },
              { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
              { x: eastBypassX, y: oy - 32.0, skipTol: 0.30, speedLimit: 0.80, _noSubdivideSpeed: true },
              { x: eastBypassX, y: oy - 34.5, skipTol: 0.16, speedLimit: 0.60, _noSubdivideSpeed: true },
              { x: tx + 5.2 <= eastBypassX ? tx + 5.2 : eastBypassX, y: oy - 34.5, skipTol: 0.18, speedLimit: 0.65, _noSubdivideSpeed: true },
            ])
          : [
            { x: eastX, y: zoneDBufY, skipTol: 0.45 },
            { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
            { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 },
            { x: (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0 && ty < oy - 24.6) ? Math.min(eastBypassX - 0.5, tx + zoneDHwyPullOff) : tx, y: zoneDHwyY, skipTol: 0.45 },
          ];
      const isTightNorthRackFlank = hasRackBounds && needCloseTargetAlign && closeTargetObs?.kind === "rack" && closeTargetDist < 0.85 && ty > rackMaxY && ty <= northY;
      const isTightSouthRackFlank = hasRackBounds && needCloseTargetAlign && closeTargetObs?.kind === "rack" && closeTargetDist < 0.85 && ty < rackMinY && ty >= southY;
      const isZoneDNorthBandNonApproach = !isZoneDStandTarget && !isZoneDTarget && stands.size >= 18 && ty >= oy - 23.45 && ty <= oy - 20.2 && Math.abs(tx - ox) <= 18.0;
      const westTargetSeq = isZoneDStandTarget
        ? [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget]
        : isZoneCStandTarget
          ? [{ x: westX, y: northY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: ty, skipTol: 0.35, speedLimit: 1.5 }]
        : isZoneDTarget
          ? westZoneDTail
          : isZoneDNorthBandNonApproach
            ? [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }]
          : isZoneAPadApproachTarget
            ? [
              ...(padFromSouth ? [{ x: westX, y: crossAisleY - 4.0, skipTol: 0.45 }] : []),
              { x: westX, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 },
              zoneAPadPre,
            ]
            : isTightNorthRackFlank && tx > westX + 6.0
              ? [{ x: westX, y: northY, skipTol: 0.45 }, { x: Math.max(westX + 2.0, tx - 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }]
              : isTightSouthRackFlank && tx > westX + 6.0
                ? [{ x: westX, y: southY, skipTol: 0.45 }, { x: Math.max(westX + 2.0, tx - 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }]
                : (hasRackBounds && tx > rackMaxX && tx < eastX && ty > southY && ty < northY)
                  ? [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.35 }]
                  : [{ x: westX, y: ty }];
      const eastTargetSeq = isZoneDStandTarget
        ? [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget]
        : isZoneCStandTarget
          ? [{ x: eastX, y: ty, skipTol: 0.35, speedLimit: 1.5 }]
        : isZoneDTarget
          ? eastZoneDTail
          : isZoneDNorthBandNonApproach
            ? [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }]
          : isZoneAPadApproachTarget
            ? [
              ...(padFromSouth ? [{ x: eastX, y: crossAisleY - 4.0, skipTol: 0.45 }] : []),
              { x: eastX, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 },
              zoneAPadPre,
            ]
            : isTightNorthRackFlank && tx < eastX - 6.0
              ? [{ x: eastX, y: northY, skipTol: 0.45 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }]
              : isTightSouthRackFlank && tx < eastX - 6.0
                ? [{ x: eastX, y: southY, skipTol: 0.45 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }]
                : [{ x: eastX, y: ty }];
      const nearSideRevSeqs = [];
      if (nearContainerSideStart) {
        if (fHyStart > 0.35) {
          for (const northEscY of [oy + 40.5, oy + 41.5]) {
            const dNorth = (northEscY - fy) / fHyStart;
            if (dNorth > 0.5 && dNorth < 20.0) {
              const nxEsc = fx + fHxStart * dNorth;
              if (checkSegClear(fx, fy, nxEsc, northEscY, true, false)) {
                const fwdNorthPt = { x: nxEsc, y: northEscY, skipTol: 0.45 };
                if (isZoneAPadApproachTarget) {
                  nearSideRevSeqs.push(
                    [fwdNorthPt, { x: westX, y: northEscY, skipTol: 0.45 }, ...westTargetSeq],
                    [fwdNorthPt, { x: eastBypassX, y: northEscY, skipTol: 0.45 }, ...eastTargetSeq],
                  );
                } else {
                  nearSideRevSeqs.push(
                    [fwdNorthPt, { x: westX, y: northEscY, skipTol: 0.45 }, ...westTargetSeq],
                    [fwdNorthPt, { x: eastBypassX, y: northEscY, skipTol: 0.45 }, ...eastTargetSeq],
                    ...(isZoneDTarget ? [
                      [fwdNorthPt, { x: eastBypassX, y: northEscY, skipTol: 0.45 }, { x: eastBypassX, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }, ...westTargetSeq],
                      [fwdNorthPt, { x: eastBypassX, y: northEscY, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                    ] : []),
                    [fwdNorthPt, { x: westX, y: northEscY, skipTol: 0.45 }, { x: westX, y: ty }],
                    [fwdNorthPt, { x: eastX, y: northEscY, skipTol: 0.45 }, { x: eastX, y: ty }],
                  );
                }
              }
            }
          }
        }
        for (const revDist of [2.8, 3.6, 2.2]) {
          const revPt = { x: fx - fHxStart * revDist, y: fy - fHyStart * revDist, reverse: true, skipTol: 0.35 };
          if (!pathIsClear(fx, fy, revPt.x, revPt.y, obstacles, pad)) continue;
          if (isZoneAPadApproachTarget) {
            nearSideRevSeqs.push(
              [revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, zoneAPadPre],
              [revPt, zoneAPadPre],
              [revPt, ...westTargetSeq],
              [revPt, ...eastTargetSeq],
            );
          } else {
            const eastApronStageSeqs = [];
            if (tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget) {
              const targetEdgeX = Math.max(tx + 1.4, ox + 17.5);
              const standN = Math.max(northY, oy + 8.6);
              const standS = Math.min(southY, oy - 14.5);
              for (const sy of [standN, standS]) {
                for (const ex of [targetEdgeX, eastBypassX]) {
                  if (ty + 4.8 <= northY - 0.5) {
                    eastApronStageSeqs.push([revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }]);
                  }
                  if (ty - 4.8 >= southY + 0.5) {
                    eastApronStageSeqs.push([revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }]);
                  }
                }
              }
            }
            nearSideRevSeqs.push(
              ...eastApronStageSeqs,
              [revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, { x: tx, y: crossAisleY, skipTol: 0.45 }],
              ...(fy > oy + 35.0 ? [[revPt, { x: revPt.x, y: fy - 2.5, skipTol: 0.35, speedLimit: 1.0 }, { x: revPt.x, y: crossAisleY, skipTol: 0.45, speedLimit: 1.25 }, { x: tx, y: crossAisleY, skipTol: 0.45 }]] : []),
              [revPt, { x: westX, y: revPt.y, skipTol: 0.45 }, { x: westX, y: ty }],
              [revPt, { x: eastX, y: revPt.y, skipTol: 0.45 }, { x: eastX, y: ty }],
              ...(isZoneDTarget ? [
                [revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }, ...westTargetSeq],
                [revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.45 }, ...eastTargetSeq],
              ] : []),
              [revPt, ...westTargetSeq],
              [revPt, ...eastTargetSeq],
            );
          }
        }
      } else if (nearContainerStart && fy > oy + 23.0 && fHyStart > 0.35 && ty < fy + 0.5) {
        if (Math.abs(wrapPi(opts.heading)) <= 0.35) {
          for (const northEscY of [oy + 40.5, oy + 41.5]) {
            const dNorth = (northEscY - fy) / fHyStart;
            if (dNorth > 0.5 && dNorth < 20.0) {
              const nxEsc = fx + fHxStart * dNorth;
              if (checkSegClear(fx, fy, nxEsc, northEscY, true, false)) {
                const fwdNorthPt = { x: nxEsc, y: northEscY, skipTol: 0.45 };
                nearSideRevSeqs.push(
                  [fwdNorthPt, { x: westX, y: northEscY, skipTol: 0.45 }, ...westTargetSeq],
                  [fwdNorthPt, { x: eastBypassX, y: northEscY, skipTol: 0.45 }, ...eastTargetSeq],
                  [fwdNorthPt, { x: westX, y: northEscY, skipTol: 0.45 }, { x: westX, y: ty }],
                  [fwdNorthPt, { x: eastX, y: northEscY, skipTol: 0.45 }, { x: eastX, y: ty }],
                );
              }
            }
          }
        }
        if (isZoneAPadApproachTarget) {
          nearSideRevSeqs.push(
            [{ x: fx, y: crossAisleY, reverse: true, skipTol: 0.45 }, zoneAPadPre],
          );
          for (const revDist of [4.5, 6.0, 3.2]) {
            const revPt = { x: fx - fHxStart * revDist, y: fy - fHyStart * revDist, reverse: true, skipTol: 0.45 };
            if (!pathIsClear(fx, fy, revPt.x, revPt.y, obstacles, pad)) continue;
            nearSideRevSeqs.push(
              [revPt, zoneAPadPre],
              [revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }, zoneAPadPre],
            );
          }
        } else {
          nearSideRevSeqs.push(
            [{ x: fx, y: crossAisleY, reverse: true, skipTol: 0.45 }, { x: tx, y: crossAisleY, skipTol: 0.45 }],
          );
          for (const revDist of [4.5, 6.0]) {
            const revPt = { x: fx - fHxStart * revDist, y: fy - fHyStart * revDist, reverse: true, skipTol: 0.45 };
            if (!checkSegClear(fx, fy, revPt.x, revPt.y, true, false)) continue;
            nearSideRevSeqs.push([revPt, { x: revPt.x, y: crossAisleY, skipTol: 0.45 }]);
          }
        }
      }
      const isChargerCloseFlank = checkAgfDeparture && Math.abs(fx - ox) <= 18.0 && ((fy <= oy - 36.5 && fy >= oy - 37.05) || (fy <= oy - 38.85 && fy >= oy - 39.25)) && Math.abs(fHxStart) > 0.35;
      const needEastLimit = Math.abs(fx - eastX) > 2.0;
      const cands = isSouthOfChargersStart
        ? []
        : enteringAisleFromOutside
        ? [
          ...(nearContainerSideStart ? [
            [{ x: fx, y: crossAisleY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", fx, crossAisleY)],
            [{ x: fx, y: crossAisleY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", fx, crossAisleY)],
            [{ x: fx - Math.sin(opts.heading) * 2.8, y: fy - Math.cos(opts.heading) * 2.8, reverse: true, skipTol: 0.35 }, { x: fx - Math.sin(opts.heading) * 2.8, y: crossAisleY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", fx - Math.sin(opts.heading) * 2.8, crossAisleY)],
            [{ x: fx - Math.sin(opts.heading) * 2.8, y: fy - Math.cos(opts.heading) * 2.8, reverse: true, skipTol: 0.35 }, { x: fx - Math.sin(opts.heading) * 2.8, y: crossAisleY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", fx - Math.sin(opts.heading) * 2.8, crossAisleY)],
          ] : []),
          buildAisleEntrySuffix("west", fx, fy),
          buildAisleEntrySuffix("east", fx, fy),
          ...(!(nearContainerStart && fy > oy + 25.0) ? [
            [{ x: westX, y: fy, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, fy)],
            [{ x: eastX, y: fy, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, fy)],
          ] : []),
          ...(Math.abs(fy - targetAisleY) <= 1.5 ? [
            [{ x: westX, y: targetAisleY + 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX, targetAisleY + 2.2)],
            [{ x: westX, y: targetAisleY - 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX, targetAisleY - 2.2)],
            [{ x: westX - 2.2, y: targetAisleY, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX - 2.2, targetAisleY)],
            [{ x: eastX, y: targetAisleY + 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX, targetAisleY + 2.2)],
            [{ x: eastX, y: targetAisleY - 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX, targetAisleY - 2.2)],
            [{ x: eastX + 2.2, y: targetAisleY, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX + 2.2, targetAisleY)],
          ] : []),
          [{ x: westX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, northY)],
          [{ x: eastX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, northY)],
          [{ x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)],
          [{ x: eastX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, southY)],
        ]
        : isZoneDStandTarget
          ? [
            ...(minDistanceToObstacles(tx, ty, obstacles) < 1.35 ? [
              [{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
              [{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
              [{ x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
              [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
              ...(tx - 3.5 >= westX ? [[{ x: tx - 3.5, y: zoneDBufY, skipTol: 0.45 }, { x: tx - 3.5, y: ty, skipTol: 0.45 }]] : []),
              ...(tx + 3.5 <= eastBypassX ? [[{ x: tx + 3.5, y: zoneDBufY, skipTol: 0.45 }, { x: tx + 3.5, y: ty, skipTol: 0.45 }]] : []),
            ] : []),
            ...(isZoneDStandStart
              ? [[{ x: fx, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget]]
              : []),
            [zoneDBufTarget],
            [{ x: westX, y: fy, skipTol: 0.45 }, ...westTargetSeq],
            [{ x: eastX, y: fy, skipTol: 0.45 }, ...eastTargetSeq],
            [{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget],
            westTargetSeq,
            eastTargetSeq,
            [{ x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget],
            [{ x: westX, y: northY, skipTol: 0.45, speedLimit: 1.5 }, { x: westX, y: northY - 2.5, skipTol: 0.45 }, ...westTargetSeq],
            [{ x: eastX, y: northY, skipTol: 0.45, speedLimit: 1.5 }, { x: eastX, y: northY - 2.5, skipTol: 0.45 }, ...eastTargetSeq],
            [{ x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
            [{ x: eastX, y: southY, skipTol: 0.45 }, ...eastTargetSeq],
          ]
        : isZoneCStandTarget
          ? [
            ...nearSideRevSeqs,
            ...(fy > crossAisleY ? [
              [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.35, speedLimit: 1.35 }, ...eastTargetSeq],
              [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }, ...westTargetSeq],
            ] : []),
            [{ x: eastX, y: fy, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, ...eastTargetSeq],
            eastTargetSeq,
            [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, ...eastTargetSeq],
            [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, ...eastTargetSeq],
            [{ x: westX, y: fy, skipTol: 0.45 }, ...westTargetSeq],
            westTargetSeq,
            [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.35 }, ...eastTargetSeq],
          ]
          : isZoneDTarget
            ? [
              ...nearSideRevSeqs,
              ...(fy > oy + 38.5 ? (() => {
                const zoneDExits = [];
                const corrXsD = [ox - 45.0, ox - 32.0, ox - 16.0, ox + 0.0, eastBypassX];
                for (const lx of corrXsD) {
                  if (Math.abs(lx - fx) <= 22.0) {
                    const outA = [{ x: lx, y: fy, skipTol: 0.45 }, { x: lx, y: crossAisleY, skipTol: 0.45 }];
                    if (lx >= eastBypassX - 0.5) {
                      zoneDExits.push([...outA, ...eastTargetSeq.slice(1)]);
                    } else {
                      zoneDExits.push([...outA, { x: westX, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...westTargetSeq]);
                    }
                  }
                }
                return zoneDExits;
              })() : []),
              ...(fy > crossAisleY ? [
                [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }, { x: westX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...westTargetSeq],
                [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 }, ...eastTargetSeq],
              ] : []),
              [{ x: westX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...westTargetSeq],
              [{ x: eastX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...eastTargetSeq],
              ...(isChargerCloseFlank ? [] : [
                [{ x: westX, y: fy, skipTol: 0.45 }, ...westTargetSeq],
                ...(fy > oy + 3.5 ? [
                  [{ x: eastX - 1.5, y: fy, skipTol: 0.25, speedLimit: 0.95 }, { x: eastX - 1.5, y: oy + 2.0, skipTol: 0.35, speedLimit: 1.2 }, ...eastTargetSeq],
                  [{ x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.0 }, ...eastTargetSeq],
                ] : []),
                [{ x: eastX, y: fy, skipTol: fy > oy + 3.5 ? 0.25 : 0.35, ...(fy > oy + 3.5 ? { speedLimit: 0.90 } : (needEastLimit ? { speedLimit: 1.35 } : {})) }, ...eastTargetSeq],
              ]),
              [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
              ...(fx > westX + 1.0 ? [
                [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                ...(fx >= rackMaxX - 0.5 && fy > oy - 18.0 ? [
                  [{ x: fx, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                  [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.0 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                  ...(fy > oy + 3.5 ? [
                    [{ x: eastX, y: oy + 2.0, skipTol: 0.35, speedLimit: 1.0 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                  ] : []),
                ] : []),
              ] : []),
              westTargetSeq,
              eastTargetSeq,
              [{ x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
              [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, ...eastTargetSeq],
              ...(tx > ox + 14.2 && !isSouthOfChargers ? (() => {
                const eastOuterX = Math.max(eastBypassX + 2.5, tx + 4.5);
                return [
                  ...(fy > oy - 14.0 ? [
                    [{ x: eastX, y: fy, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                    [{ x: eastX, y: fy, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastOuterX, y: zoneDBufY, skipTol: 0.45 }, { x: eastOuterX, y: ty, skipTol: 0.45 }],
                    [{ x: eastBypassX, y: northWestTurnY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                    [{ x: eastOuterX, y: northWestTurnY, skipTol: 0.45 }, { x: eastOuterX, y: ty, skipTol: 0.45 }],
                    ...(fy <= northWestTurnY + 0.5 ? [
                      [{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                      [{ x: eastOuterX, y: fy, skipTol: 0.45 }, { x: eastOuterX, y: ty, skipTol: 0.45 }],
                    ] : []),
                  ] : []),
                  [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                  [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastOuterX, y: zoneDBufY, skipTol: 0.45 }, { x: eastOuterX, y: ty, skipTol: 0.45 }],
                  [{ x: eastOuterX, y: zoneDBufY, skipTol: 0.45 }, { x: eastOuterX, y: ty, skipTol: 0.45 }],
                ];
              })() : []),
              ...(!isSouthOfChargers && ty <= oy - 37.3 && Math.abs(tx - ox) <= 18.0 && closeTargetObs?.kind === "charger" && (tx <= closeTargetObs.x0 - 0.35 || tx >= closeTargetObs.x1 + 0.35) ? (() => {
                const obsCx = (closeTargetObs.x0 + closeTargetObs.x1) * 0.5;
                const dirX = tx >= obsCx ? 1 : -1;
                const gapX = tx + dirX * 0.78;
                const gapTail = [
                  { x: gapX, y: zoneDHwyY, skipTol: 0.25, speedLimit: 0.95 },
                  { x: gapX, y: oy - 32.2, skipTol: 0.22, speedLimit: 0.80 },
                  { x: tx, y: oy - 34.0, skipTol: 0.18, speedLimit: 0.65 },
                  { x: tx, y: oy - 35.8, skipTol: 0.14, speedLimit: 0.55 },
                ];
                let nearRackAisleY = null;
                if (hasRackBounds && fy >= rackMinY - 1.0 && fy <= rackMaxY + 1.0) {
                  let bestDy = Infinity;
                  for (const al of aisleList) {
                    const dy = Math.abs(fy - al.y);
                    if (dy < bestDy) { bestDy = dy; nearRackAisleY = al.y; }
                  }
                }
                return [
                  [{ x: westX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  [{ x: eastX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  [{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  ...(nearRackAisleY !== null ? [
                    [{ x: westX, y: nearRackAisleY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                    [{ x: eastX, y: nearRackAisleY, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  ] : []),
                  [{ x: westX, y: southY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  [{ x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                  [{ x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...gapTail],
                ];
              })() : []),
              ...(ty >= oy - 24.6 && Math.abs(tx - ox) <= 18.0 ? [
                [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
                [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
                [{ x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
              ] : []),
              ...(ty < oy - 29.5 && ty > oy - 37.5 && Math.abs(tx - ox) <= 18.0 ? [
                [{ x: eastBypassX, y: ty + 3.0, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: ty + 3.0, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(isSouthOfChargers
                ? [[
                  { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
                  { x: eastBypassX, y: southChargerLaneY + 3.0, skipTol: 0.45 },
                  { x: eastBypassX, y: southChargerLaneY + 1.8, skipTol: 0.45, speedLimit: 1.0, _noSubdivideSpeed: true },
                  { x: eastBypassX, y: southChargerLaneY, skipTol: 0.45, speedLimit: 0.70, _noSubdivideSpeed: true },
                  ...(tx < ox + 17.5 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox + 17.8 >= tx + 3.6) ? [{ x: ox + 17.8, y: southChargerLaneY, skipTol: 0.35, speedLimit: 0.85, _noSubdivideSpeed: true }] : []),
                  ...(tx < ox + 16.0 && (!(southChargerLaneY < ty - 0.05 && needCloseTargetAlign) || ox + 16.2 >= tx + 3.6) ? [{ x: ox + 16.2, y: southChargerLaneY, skipTol: 0.35, speedLimit: 1.35, _noSubdivideSpeed: true }] : []),
                  ...(southChargerLaneY < ty - 0.05
                    ? (needCloseTargetAlign
                      ? (tx + 4.2 < eastBypassX - 0.5 ? [{ x: tx + 4.2, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }] : [])
                      : [{ x: tx, y: southChargerLaneY, skipTol: 0.30, speedLimit: 0.85, _noSubdivideSpeed: true }])
                    : []),
                ]]
                : [[{ x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }]]),
              ...(fx < westX - 0.5 && fy > oy - 29.0 ? [
                ...(!checkAgfDeparture || fHyStart <= 0.35 ? [
                  [{ x: fx, y: isSouthOfChargers ? southChargerLaneY + 3.0 : zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
                  ...(isSouthOfChargers ? [[{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail]] : []),
                ] : []),
                ...(checkAgfDeparture && fHyStart > 0.35 && fy > oy - 24.0 ? [
                  [{ x: fx - fHxStart * 3.0, y: fy - fHyStart * 3.0, reverse: true, skipTol: 0.35 }, { x: fx, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
                  [{ x: fx, y: fy + 3.0, skipTol: 0.45 }, { x: westX, y: fy + 3.0, skipTol: 0.45 }, ...westZoneDTail],
                ] : []),
              ] : []),
            ]
          : isZoneAPadApproachTarget
            ? [
              ...nearSideRevSeqs,
              [{ x: fx, y: crossAisleY, skipTol: 0.45 }, zoneAPadPre],
              [zoneAPadPre],
              [{ x: westX, y: fy, skipTol: 0.45 }, ...westTargetSeq],
              [{ x: eastX, y: fy, skipTol: 0.45 }, ...eastTargetSeq],
              westTargetSeq,
              eastTargetSeq,
              [{ x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
              [{ x: eastX, y: northY, skipTol: 0.45 }, ...eastTargetSeq],
              [{ x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
              [{ x: eastX, y: southY, skipTol: 0.45 }, ...eastTargetSeq],
              ...(hasRackBounds && fx >= eastX - 1.0 && tx <= westX + 1.0
                ? [
                  ...aisleList.map((a) => [{ x: eastX, y: a.y, skipTol: 0.45 }, { x: westX, y: a.y, skipTol: 0.45 }, ...westTargetSeq]),
                  [{ x: eastX, y: northY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
                  [{ x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
                ]
                : []),
            ]
            : [
              ...nearSideRevSeqs,
              ...(isChargerCloseFlank
                ? []
                : [
                  [{ x: westX, y: fy }],
                  [{ x: eastX, y: fy, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }],
                  [{ x: westX, y: fy }, { x: westX, y: ty }],
                  [{ x: eastX, y: fy, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: ty }],
                  ...(checkAgfDeparture && !rackDepartInfo && startMinDist < 0.65 && hasRackBounds && fx >= rackMinX - 0.5 && fx <= rackMaxX + 0.5 && Math.abs(fHxStart) > 0.65 ? (() => {
                    const eastMidX = Math.min(eastX - 1.2, rackMaxX + 2.7);
                    return fHxStart > 0 ? [
                      [{ x: eastMidX, y: fy, skipTol: 0.30, speedLimit: 0.90 }, { x: eastMidX, y: northY, skipTol: 0.35, speedLimit: 1.15 }, ...(tx < eastX - 6.0 && ty >= northY - 3.5 && ty <= northY ? [{ x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }] : eastTargetSeq)],
                      [{ x: eastMidX, y: fy, skipTol: 0.30, speedLimit: 0.90 }, { x: eastMidX, y: northY, skipTol: 0.35, speedLimit: 1.15 }],
                      [{ x: eastMidX, y: fy, skipTol: 0.30, speedLimit: 0.90 }, { x: eastMidX, y: southY, skipTol: 0.35, speedLimit: 1.15 }, ...(tx < eastX - 6.0 && ty >= southY && ty <= southY + 3.5 ? [{ x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }] : eastTargetSeq)],
                      [{ x: eastMidX, y: fy, skipTol: 0.30, speedLimit: 0.90 }, { x: eastMidX, y: southY, skipTol: 0.35, speedLimit: 1.15 }],
                      [{ x: eastMidX, y: fy, skipTol: 0.30, speedLimit: 0.90 }, { x: eastMidX, y: ty, skipTol: 0.35, speedLimit: 1.0 }],
                      [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: northY, skipTol: 0.45 }, ...eastTargetSeq],
                      [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: northY, skipTol: 0.45 }, { x: tx, y: northY, skipTol: 0.45 }],
                      ...(tx < eastX - 6.0 && ty >= northY - 3.5 && ty <= northY ? [
                        [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
                      ] : []),
                      [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: northY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
                      [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: southY, skipTol: 0.45 }, ...eastTargetSeq],
                      ...(tx < eastX - 6.0 && ty >= southY && ty <= southY + 3.5 ? [
                        [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }],
                        [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
                      ] : []),
                      [{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
                      ...(tx <= rackMaxX || tx >= eastX ? [[{ x: eastX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: eastX, y: southY, skipTol: 0.45 }, { x: tx, y: southY, skipTol: 0.45 }]] : []),
                      [{ x: westX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }],
                      [{ x: westX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, ...westTargetSeq],
                    ] : [
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: northY, skipTol: 0.45 }, { x: tx, y: northY, skipTol: 0.45 }],
                      ...(tx > westX + 6.0 && ty >= northY - 3.5 && ty <= northY ? [
                        [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: northY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.max(westX + 2.0, tx - 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
                      ] : []),
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: northY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.45 }, ...eastTargetSeq],
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
                      ...(tx > westX + 6.0 && ty >= southY && ty <= southY + 3.5 ? [
                        [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: southY, skipTol: 0.35, speedLimit: 1.25 }],
                        [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.max(westX + 2.0, tx - 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
                      ] : []),
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, ...eastTargetSeq],
                      [{ x: westX, y: fy, skipTol: 0.35, speedLimit: 1.35 }, { x: westX, y: southY, skipTol: 0.45 }, { x: tx, y: southY, skipTol: 0.45 }],
                      [{ x: eastX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }],
                      [{ x: eastX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, ...eastTargetSeq],
                    ];
                  })() : []),
                ]),
              ...(fx > rackMaxX + 0.5 && ty > oy - 23.5 ? [
                [{ x: eastBypassX, y: fy, skipTol: 0.35 }, { x: eastBypassX, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
              ] : []),
              ...(ty > oy + 24.0 ? (() => {
                const zoneANorthY = (ty > oy + 38.0 && needCloseTargetAlign && closeTargetObs?.kind === "container" && ty > closeTargetObs.y1)
                  ? Math.max(oy + 40.5, ty + 1.95)
                  : oy + 40.5;
                const zoneBSpineX = ox - 45.0;
                const corrXs = [];
                if (tx < ox - 39.0 || ty > oy + 38.0) corrXs.push(zoneBSpineX);
                if (tx >= ox - 41.0 && tx <= ox - 23.0) corrXs.push(ox - 32.0);
                if (tx >= ox - 25.0 && tx <= ox - 7.0) corrXs.push(ox - 16.0);
                if (tx >= ox - 9.0) corrXs.push(ox + 0.0, eastX);
                if (ty > oy + 38.0) corrXs.push(westX, eastBypassX);
                const crossPrefixes = [];
                if (fy >= oy + 15.0 && fy <= oy + 24.5) {
                  crossPrefixes.push([]);
                } else if (fy > oy + 24.5) {
                  const sCx = fx < ox - 41.0 ? zoneBSpineX : fx < ox - 24.0 ? ox - 32.0 : fx < ox - 8.0 ? ox - 16.0 : ox + 0.0;
                  crossPrefixes.push([{ x: sCx, y: crossAisleY, skipTol: 0.45 }]);
                  if (fx > ox - 7.0) crossPrefixes.push([{ x: eastBypassX, y: crossAisleY, skipTol: 0.45 }]);
                  if (fy > oy + 38.5) {
                    for (const lx of [zoneBSpineX, ox - 32.0, ox - 16.0, ox + 0.0, eastBypassX]) {
                      if (Math.abs(lx - fx) <= 22.0 || Math.abs(lx - tx) <= 22.0) {
                        crossPrefixes.push([{ x: lx, y: fy, skipTol: 0.45 }, { x: lx, y: crossAisleY, skipTol: 0.45 }]);
                      }
                    }
                  }
                } else if (fx > ox + 14.2) {
                  crossPrefixes.push([{ x: eastBypassX, y: crossAisleY, skipTol: 0.45 }]);
                  if (fy < oy - 23.5) {
                    crossPrefixes.push([{ x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: crossAisleY, skipTol: 0.45 }]);
                  }
                  crossPrefixes.push([{ x: fx, y: crossAisleY, skipTol: 0.45 }]);
                } else {
                  if (fx <= ox - 40.0 && fy >= oy - 12.0) {
                    crossPrefixes.push([{ x: zoneBSpineX, y: crossAisleY, skipTol: 0.45 }]);
                  }
                  crossPrefixes.push([{ x: westX, y: crossAisleY, skipTol: 0.45 }]);
                  crossPrefixes.push([{ x: eastX, y: crossAisleY, skipTol: 0.45 }]);
                  if (fy < oy - 20.0) {
                    crossPrefixes.push([{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }]);
                    crossPrefixes.push([{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.45 }]);
                  }
                }
                const outZoneA = [];
                if (fx <= ox - 40.0 && fy >= oy - 12.0 && tx < ox - 41.0) {
                  outZoneA.push([{ x: zoneBSpineX, y: ty, skipTol: 0.45 }]);
                }
                for (const cp of crossPrefixes) {
                  for (const cx of corrXs) {
                    outZoneA.push([...cp, { x: cx, y: crossAisleY, skipTol: 0.45 }, { x: cx, y: ty, skipTol: 0.45 }]);
                    if (!(needCloseTargetAlign && closeTargetObs?.kind === "container" && ty <= closeTargetObs.y1)) {
                      outZoneA.push([...cp, { x: cx, y: crossAisleY, skipTol: 0.45 }, { x: cx, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }]);
                    }
                  }
                  if (Math.abs(tx - ox) <= 50.0) {
                    if (needCloseTargetAlign && closeTargetObs?.kind === "container") {
                      const offX = tx < closeTargetObs.x0 ? -1.5 : (tx > closeTargetObs.x1 ? 1.5 : 0);
                      if (offX !== 0) {
                        outZoneA.push([...cp, { x: tx + offX, y: crossAisleY, skipTol: 0.45 }]);
                      }
                    }
                    if (needCloseTargetAlign && closeTargetObs?.kind === "container") {
                      const sideOffX = tx < closeTargetObs.x0 ? -1 : (tx > closeTargetObs.x1 ? 1 : 0);
                      if (sideOffX !== 0 && (opts.carriedWcid || opts.loaded) && ty > crossAisleY + 6.5 && ty <= closeTargetObs.y1) {
                        outZoneA.push([
                          ...cp,
                          { x: tx + sideOffX * 1.4, y: crossAisleY, skipTol: 0.40, speedLimit: 0.85 },
                          { x: tx + sideOffX * 0.25, y: crossAisleY + 2.7, skipTol: 0.35, speedLimit: 0.70 },
                          { x: tx, y: crossAisleY + 5.7, skipTol: 0.35, speedLimit: 0.65 },
                        ]);
                      }
                      outZoneA.push([...cp, { x: tx, y: crossAisleY, skipTol: 0.18, speedLimit: 0.65 }, { x: tx, y: crossAisleY + 2.5, skipTol: 0.25, speedLimit: 0.85 }]);
                    }
                    outZoneA.push([...cp, { x: tx, y: crossAisleY, skipTol: 0.45 }]);
                  }
                }
                if (fy > oy + 24.5 && !(needCloseTargetAlign && closeTargetObs?.kind === "container" && ty <= closeTargetObs.y1)) {
                  outZoneA.push([{ x: zoneBSpineX, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }]);
                  outZoneA.push([{ x: eastBypassX, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }]);
                }
                if (fy > oy + 24.0 && needCloseTargetAlign && closeTargetObs?.kind === "container" && closeTargetDist < 0.85) {
                  const outOffX = fx < closeTargetObs.x0 ? -0.4 : (fx > closeTargetObs.x1 ? 0.4 : 0);
                  const stageX = fx + outOffX;
                  outZoneA.push(
                    [{ x: stageX, y: crossAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: tx, y: crossAisleY, skipTol: 0.25, speedLimit: 0.85 }, { x: tx, y: crossAisleY + 2.5, skipTol: 0.25, speedLimit: 0.85 }],
                    [{ x: stageX, y: crossAisleY, reverse: true, skipTol: 0.35, speedLimit: 0.90 }, { x: tx, y: crossAisleY, skipTol: 0.25, speedLimit: 0.85 }, { x: tx, y: crossAisleY + 2.5, skipTol: 0.25, speedLimit: 0.85 }],
                    [{ x: stageX, y: zoneANorthY, skipTol: 0.35, speedLimit: 1.15 }, { x: tx, y: zoneANorthY, skipTol: 0.25, speedLimit: 0.85 }],
                    [{ x: stageX, y: zoneANorthY, reverse: true, skipTol: 0.35, speedLimit: 0.90 }, { x: tx, y: zoneANorthY, skipTol: 0.25, speedLimit: 0.85 }],
                  );
                }
                return outZoneA;
              })() : []),
              ...(ty < oy - 19.0 && ty >= oy - 24.5 ? [
                [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
                [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
              ] : []),
              ...(tx < rackMinX - 0.5 || ty > rackMaxY + 0.5 ? [
                [{ x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }],
              ] : []),
              ...(fx > rackMaxX + 0.5 && fx < eastX ? [
                [{ x: ox + 12.2, y: fy, skipTol: 0.35 }, { x: ox + 12.2, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
                [{ x: ox + 12.2, y: southY, skipTol: 0.35 }, { x: ox + 12.2, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
              ] : []),
              ...(isZoneDNorthBandNonApproach ? [
                westTargetSeq,
                eastTargetSeq,
                [{ x: westX, y: northY }, ...westTargetSeq],
                [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, ...eastTargetSeq],
              ] : [
                [{ x: westX, y: ty }],
                [{ x: eastX, y: ty }],
                [{ x: westX, y: northY }, { x: westX, y: ty }],
              ]),
              ...(tx > eastX && needCloseTargetAlign && closeTargetDist < 0.85 ? [
                [{ x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.25 }],
                [{ x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }],
              ] : []),
              ...(isZoneDNorthBandNonApproach ? [] : [
                [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: ty }],
                [{ x: eastX, y: northY, skipTol: 0.25, speedLimit: 0.85 }, { x: eastX, y: ty, skipTol: 0.25, speedLimit: 0.85 }],
              ]),
              [{ x: westX, y: northY }, { x: tx, y: northY }],
              [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: tx, y: northY }],
              [{ x: westX, y: southY }, { x: westX, y: ty }],
              [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: ty }],
              ...(tx <= rackMaxX || tx >= eastX
                ? [[{ x: westX, y: southY }, { x: tx, y: southY, skipTol: 0.35, speedLimit: 1.25 }]]
                : [[{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.35 }]]),
              [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: tx, y: southY, skipTol: 0.35, speedLimit: 1.25 }],
              ...(tx < eastX - 6.0 && ty >= southY && ty <= southY + 3.5 ? [
                [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(tx > westX + 6.0 && ty >= southY && ty <= southY + 3.5 ? [
                [{ x: westX, y: northY }, { x: westX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.max(westX + 2.0, tx - 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: southY }, { x: Math.max(westX + 2.0, tx - 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(tx < eastX - 6.0 && ty >= northY - 3.5 && ty <= northY ? [
                [{ x: eastX, y: southY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(tx > westX + 6.0 && ty >= northY - 3.5 && ty <= northY ? [
                [{ x: westX, y: southY }, { x: westX, y: northY, skipTol: 0.35, speedLimit: 1.25 }, { x: Math.max(westX + 2.0, tx - 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: northY }, { x: Math.max(westX + 2.0, tx - 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              [{ x: eastX, y: northY, skipTol: 0.35, ...(needEastLimit ? { speedLimit: 1.35 } : {}) }, { x: eastX, y: southY - 1.5, skipTol: 0.35, speedLimit: 1.25 }, { x: tx, y: southY - 1.5, skipTol: 0.35, speedLimit: 1.25 }],
              [{ x: westX, y: northY }, { x: westX, y: southY - 1.5, skipTol: 0.35, speedLimit: 1.25 }, { x: tx, y: southY - 1.5, skipTol: 0.35, speedLimit: 1.25 }],
              ...(hasRackBounds && tx > rackMaxX && fx <= rackMaxX ? [
                ...(fy > southY + 0.5 ? [[{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.35, speedLimit: 1.0 }]] : []),
                [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(hasRackBounds && tx < rackMinX && fx >= ox + 4.0 ? [
                ...(fy > southY + 0.5 ? [[{ x: eastX, y: fy, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: westX, y: ty, skipTol: 0.35, speedLimit: 1.0 }]] : []),
                [{ x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: westX, y: ty, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(tx >= eastX - 1.0 && (fx <= westX + 1.0 || (aisleAxisExitInfo && !aisleAxisExitInfo.isEast)) ? [
                ...(fy <= oy - 19.0 ? [[{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.25, speedLimit: 0.85 }]] : []),
                [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }, { x: eastX, y: ty, skipTol: 0.25, speedLimit: 0.85 }],
                ...(tx > eastX && needCloseTargetAlign && closeTargetDist < 0.85 ? [
                  [{ x: westX, y: northY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.35, speedLimit: 1.25 }],
                  [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.25 }],
                ] : []),
                ...(hasRackBounds ? aisleList.map((a) => [{ x: westX, y: a.y, skipTol: 0.45 }, { x: eastX, y: a.y, skipTol: 0.45 }, { x: eastX, y: ty, skipTol: 0.25, speedLimit: 0.85 }]) : []),
              ] : []),
              ...(isEastMouthTarget ? [
                [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: northY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: fy, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: southY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: northY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(isWestMouthTarget ? [
                [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: eastX, y: northY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: southY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
                [{ x: westX, y: northY, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
              ] : []),
              ...(isNearRackEndAisleEntry ? [
                ...(fx < rackMinX - 0.5 ? [
                  [{ x: westX, y: fy, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, fy)],
                  [{ x: westX, y: targetAisleY + 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX, targetAisleY + 2.2)],
                  [{ x: westX, y: targetAisleY - 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX, targetAisleY - 2.2)],
                  [{ x: westX - 2.2, y: targetAisleY, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("west", westX - 2.2, targetAisleY)],
                ] : []),
                ...(fx > rackMaxX + 0.5 ? [
                  [{ x: eastX, y: fy, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, fy)],
                  [{ x: eastX, y: targetAisleY + 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX, targetAisleY + 2.2)],
                  [{ x: eastX, y: targetAisleY - 2.2, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX, targetAisleY - 2.2)],
                  [{ x: eastX + 2.2, y: targetAisleY, skipTol: 0.45, speedLimit: 1.15 }, ...buildAisleEntrySuffix("east", eastX + 2.2, targetAisleY)],
                ] : []),
              ] : []),
              ...(hasRackBounds && fx >= eastX - 1.0 && tx <= westX + 1.0
                ? [
                  ...aisleList.map((a) => [{ x: eastX, y: a.y, skipTol: 0.45 }, { x: westX, y: a.y, skipTol: 0.45 }]),
                  [{ x: eastX, y: northY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }],
                  [{ x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }],
                ]
                : []),
            ];
      if (fy < oy - 23.5) {
        const westPrefs = isSouthOfChargersStart
          ? []
          : [[{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]];
        const eastPrefs = isSouthOfChargersStart
          ? []
          : [[
            { x: fx, y: zoneDHwyY, skipTol: 0.45 },
            { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 },
            { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
          ]];
        if (isSouthOfChargersStart) {
          const [fHx, fHy] = checkAgfDeparture ? headingForward(opts.heading) : [0, 0];
          const isChargerRowTarget = ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0;
          const addWestFrom = (prefix, curY) => {
            if (isChargerRowTarget) {
              westPrefs.push([...prefix, { x: westX, y: curY, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.90 }]);
            }
            westPrefs.push([...prefix, { x: westX, y: curY, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
          };
          const addEastFrom = (prefix, curY) => {
            if (isChargerRowTarget) {
              eastPrefs.push([...prefix, { x: eastBypassX, y: curY, skipTol: 0.35, speedLimit: 0.90 }, { x: eastBypassX, y: oy - 36.2, skipTol: 0.25, speedLimit: 0.70 }, { x: eastBypassX, y: oy - 34.5, skipTol: 0.25, speedLimit: 0.75 }]);
              eastPrefs.push([...prefix, { x: eastBypassX, y: curY, skipTol: 0.35, speedLimit: 0.90 }, { x: eastBypassX, y: oy - 36.2, skipTol: 0.25, speedLimit: 0.70 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.25, speedLimit: 0.70 }]);
            }
            eastPrefs.push([...prefix, { x: eastBypassX, y: curY, skipTol: 0.45, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
            if (ty < oy - 23.5) {
              eastPrefs.push([...prefix, { x: eastBypassX, y: curY, skipTol: 0.45, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }]);
            }
          };
          if (fy <= oy - 41.5) {
            addWestFrom([], fy);
            addEastFrom([], fy);
          } else {
            if (checkAgfDeparture && Math.abs(fx - ox) <= 18.0 && fy >= oy - 39.25 && Math.abs(fHx) > 0.35 && Math.abs(fHy) < 0.45) {
              const dirSign = fHx >= 0 ? 1 : -1;
              const gapCx = clamp(ox + Math.round((fx - ox) / 4) * 4, ox - 12.0, ox + 12.0);
              const pivS = { x: clamp(fx + dirSign * 0.21, ox - 17.5, ox + 17.5), y: fy - 0.55, skipTol: 0.12, speedLimit: 0.45, _standPivot: true };
              const revGap = { x: gapCx, y: oy - 37.5, reverse: true, skipTol: 0.25, speedLimit: 0.65 };
              const clearGapS = { x: gapCx, y: oy - 41.5, skipTol: 0.35, speedLimit: 1.0 };
              if (pathIsClear(fx, fy, pivS.x, pivS.y, obstacles, pad) && pathIsClear(pivS.x, pivS.y, revGap.x, revGap.y, obstacles, pad)) {
                addWestFrom([pivS, revGap, clearGapS], clearGapS.y);
                addEastFrom([pivS, revGap, clearGapS], clearGapS.y);
              }
              for (const [dxS, yS] of [[1.1, oy - 40.35], [1.5, oy - 40.35], [1.6, oy - 39.85], [2.2, oy - 40.35]]) {
                const fwdSouth = { x: clamp(fx + dirSign * dxS, ox - 17.5, ox + 17.5), y: yS, skipTol: 0.25, speedLimit: 0.55 };
                if (pathIsClear(fx, fy, fwdSouth.x, fwdSouth.y, obstacles, pad)) {
                  addWestFrom([fwdSouth], fwdSouth.y);
                  addEastFrom([fwdSouth], fwdSouth.y);
                }
              }
              for (const dPullS of [1.0, 1.6, 2.4]) {
                const revSX = clamp(fx - dirSign * dPullS, ox - 18.0, ox + 18.0);
                const revSY = oy - 39.65;
                const revS1 = { x: revSX, y: revSY, reverse: true, skipTol: 0.30, speedLimit: 0.75 };
                if (pathIsClear(fx, fy, revSX, revSY, obstacles, pad)) {
                  const sClearS = { x: revSX, y: oy - 40.5, skipTol: 0.40, speedLimit: 0.90 };
                  addWestFrom([revS1], revSY);
                  addEastFrom([revS1], revSY);
                  addWestFrom([revS1, sClearS], sClearS.y);
                  addEastFrom([revS1, sClearS], sClearS.y);
                }
              }
              for (const dPull of [2.0, 2.5, 3.0, 1.5, 3.5]) {
                const revX = fx - dirSign * dPull;
                const revY = Math.max(oy - 39.32, fy - 0.25);
                const outY = oy - 39.85;
                const outX = dirSign > 0 ? ox - 17.5 : ox + 17.5;
                const rev1 = { x: revX, y: revY, reverse: true, skipTol: 0.35, speedLimit: 1.2 };
                const sClear = { x: revX, y: oy - 40.5, skipTol: 0.40, speedLimit: 0.90 };
                if ((Math.abs(revX - ox) < 14.5 || Math.abs(revX - ox) >= 17.5) && pathIsClear(revX, revY, sClear.x, sClear.y, obstacles, pad)) {
                  addWestFrom([rev1, sClear], sClear.y);
                  addEastFrom([rev1, sClear], sClear.y);
                }
                const rev2 = { x: outX, y: outY, reverse: true, skipTol: 0.40, speedLimit: 1.2 };
                if (dirSign > 0) {
                  if (isChargerRowTarget) {
                    westPrefs.push([rev1, rev2, { x: westX, y: outY, skipTol: 0.45 }, { x: westX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.90 }]);
                  }
                  westPrefs.push([rev1, rev2, { x: westX, y: outY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                  eastPrefs.push([rev1, rev2, { x: westX, y: outY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                } else {
                  if (isChargerRowTarget) {
                    eastPrefs.push([rev1, rev2, { x: eastBypassX, y: outY, skipTol: 0.45 }, { x: eastBypassX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.90 }]);
                    westPrefs.push([rev1, rev2, { x: westX, y: outY, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.90 }]);
                  }
                  eastPrefs.push([rev1, rev2, { x: eastBypassX, y: outY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                  westPrefs.push([rev1, rev2, { x: eastBypassX, y: outY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                }
              }
            }
            if (!(checkAgfDeparture && Math.abs(fx - ox) <= 18.0 && fy >= oy - 39.25 && Math.abs(fHx) > 0.35 && Math.abs(fHy) < 0.35) && (!checkAgfDeparture || fHx >= 0.45)) {
              const outEY = (checkAgfDeparture && fHy > 0.05 && fy > oy - 39.85) ? oy - 39.85 : fy;
              const outE = { x: ox + 16.8, y: outEY, skipTol: 0.35, speedLimit: 1.35 };
              const bypE = { x: eastBypassX, y: outEY, skipTol: 0.35, speedLimit: 1.0 };
              eastPrefs.push([outE, bypE, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              if (ty < oy - 23.5) {
                eastPrefs.push([outE, bypE, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }]);
              }
              westPrefs.push([outE, bypE, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
              const revW = { x: ox - 16.8, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 };
              if (pathIsClear(fx, fy, revW.x, revW.y, obstacles, pad)) {
                westPrefs.push([revW, { x: westX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
              }
            }
            if (!(checkAgfDeparture && Math.abs(fx - ox) <= 18.0 && fy >= oy - 39.25 && Math.abs(fHx) > 0.35 && Math.abs(fHy) < 0.35) && (!checkAgfDeparture || fHx <= -0.45)) {
              const outWY = (checkAgfDeparture && fHy > 0.05 && fy > oy - 39.85) ? oy - 39.85 : fy;
              const outW = { x: ox - 16.8, y: outWY, skipTol: 0.35, speedLimit: 1.35 };
              const bypW = { x: westX, y: outWY, skipTol: 0.35, speedLimit: 1.0 };
              westPrefs.push([outW, bypW, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
              eastPrefs.push([outW, bypW, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              const revE = { x: ox + 16.8, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 };
              if (pathIsClear(fx, fy, revE.x, revE.y, obstacles, pad)) {
                eastPrefs.push([revE, { x: eastBypassX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                if (ty < oy - 23.5) {
                  eastPrefs.push([revE, { x: eastBypassX, y: fy, reverse: true, skipTol: 0.35, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }]);
                }
              }
            }
            if (!checkAgfDeparture || fHy <= -0.30) {
              const sDist = Math.min(6.5, Math.max(1.8, (fy - (oy - 42.0)) / Math.max(-fHy, 0.35)));
              const pullS = { x: fx + fHx * sDist, y: fy + fHy * sDist, skipTol: 0.35, speedLimit: 1.0 };
              if (pullS.y >= oy - 44.2 && checkSegClear(fx, fy, pullS.x, pullS.y, true, false)) {
                addWestFrom([pullS], pullS.y);
                addEastFrom([pullS], pullS.y);
              }
            }
            if (!checkAgfDeparture || fHy >= 0.30) {
              const revD = Math.min(6.5, Math.max(1.8, (fy - (oy - 42.2)) / Math.max(fHy, 0.35)));
              for (const revDist of [2.6, 3.6, revD]) {
                const revS = { x: fx - fHx * revDist, y: fy - fHy * revDist, reverse: true, skipTol: 0.25, speedLimit: 0.85 };
                if (revS.y >= oy - 44.2 && checkSegClear(fx, fy, revS.x, revS.y, true, false)) {
                  addWestFrom([revS], revS.y);
                  addEastFrom([revS], revS.y);
                }
              }
            }
            if (checkAgfDeparture) {
              const pivDists = (westPrefs.length > 0 && eastPrefs.length > 0) ? [0.45] : [0.45, 0.90, 1.50];
              for (const revFlag of [true, false]) {
                for (const dPiv of pivDists) {
                  for (const ang of [0, -0.75, 0.75, -1.25, 1.25]) {
                    const dir = revFlag ? opts.heading + Math.PI + ang : opts.heading + ang;
                    const piv = {
                      x: fx + Math.sin(dir) * dPiv,
                      y: fy + Math.cos(dir) * dPiv,
                      ...(revFlag ? { reverse: true } : {}),
                      skipTol: 0.25,
                      speedLimit: dPiv < 0.7 ? 0.50 : 0.80,
                      _standPivot: true,
                    };
                    if (minDistanceToObstacles(piv.x, piv.y, obstacles) < 0.66 || !checkSegClear(fx, fy, piv.x, piv.y, true, false) || !arcClearFor([piv], false)) continue;
                    const clearS = { x: piv.x, y: oy - 42.0, skipTol: 0.35, speedLimit: 1.0 };
                    addWestFrom([piv], piv.y);
                    addEastFrom([piv], piv.y);
                    if (pathIsClear(piv.x, piv.y, clearS.x, clearS.y, obstacles, pad)) {
                      addWestFrom([piv, clearS], clearS.y);
                      addEastFrom([piv, clearS], clearS.y);
                    }
                  }
                }
              }
            }
          }
        } else if (fy < oy - 30.0) {
          if (fy <= oy - 36.5 && Math.abs(fx - ox) <= 18.0) {
            const [fHxG, fHyG] = checkAgfDeparture ? headingForward(opts.heading) : [0, 0];
            const laneY = oy - 34.5;
            const gapEdgePad = (checkAgfDeparture && startMinDist >= 0.572 && Math.abs(fHyG) >= 0.85) ? Math.min(pad, Math.max(0.57, startMinDist - 0.004)) : pad;
            if (!checkAgfDeparture || fHyG <= -0.35) {
              const sDist = Math.min(6.5, Math.max(1.8, (fy - (oy - 41.8)) / Math.max(-fHyG, 0.5)));
              const pullS = { x: fx + fHxG * sDist, y: fy + fHyG * sDist, skipTol: 0.35, speedLimit: 1.1 };
              if (pathIsClear(fx, fy, pullS.x, pullS.y, obstacles, gapEdgePad)) {
                westPrefs.push([pullS, { x: westX, y: pullS.y, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                eastPrefs.push([pullS, { x: eastBypassX, y: pullS.y, skipTol: 0.45, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              }
              const rLane = Math.min(5.5, Math.max(1.4, (laneY - fy) / Math.max(-fHyG, 0.35)));
              const revN = { x: fx - fHxG * rLane, y: fy - fHyG * rLane, reverse: true, skipTol: 0.35, speedLimit: 0.90 };
              if (pathIsClear(fx, fy, revN.x, revN.y, obstacles, gapEdgePad)) {
                westPrefs.push([revN, { x: westX, y: revN.y, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                eastPrefs.push([revN, { x: eastBypassX, y: revN.y, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              }
            }
            if (!checkAgfDeparture || fHyG >= 0.35) {
              for (const rDist of [1.6, 2.4, Math.min(6.5, Math.max(1.8, (fy - (oy - 41.8)) / Math.max(fHyG, 0.5)))]) {
                const revS = { x: fx - fHxG * rDist, y: fy - fHyG * rDist, reverse: true, skipTol: 0.35, speedLimit: 0.90 };
                if (revS.y >= oy - 44.2 && pathIsClear(fx, fy, revS.x, revS.y, obstacles, gapEdgePad)) {
                  const sLaneY = Math.min(revS.y, oy - 39.8);
                  const stepS = sLaneY < revS.y - 0.1 ? [{ x: revS.x, y: sLaneY, reverse: true, skipTol: 0.35, speedLimit: 0.90 }] : [];
                  westPrefs.push([revS, ...stepS, { x: westX, y: sLaneY, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                  eastPrefs.push([revS, ...stepS, { x: eastBypassX, y: sLaneY, skipTol: 0.45, speedLimit: 1.0 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                }
              }
              const fLane = Math.min(5.5, Math.max(1.4, (laneY - fy) / Math.max(fHyG, 0.35)));
              const fwdN = { x: fx + fHxG * fLane, y: fy + fHyG * fLane, skipTol: 0.35, speedLimit: 1.0 };
              if (pathIsClear(fx, fy, fwdN.x, fwdN.y, obstacles, gapEdgePad)) {
                westPrefs.push([fwdN, { x: westX, y: fwdN.y, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                eastPrefs.push([fwdN, { x: eastBypassX, y: fwdN.y, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              }
            }
            if ((!checkAgfDeparture || fHyG >= -0.35) && pathIsClear(fx, fy, fx, laneY, obstacles, gapEdgePad)) {
              westPrefs.push([{ x: fx, y: laneY, skipTol: 0.45 }, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
              eastPrefs.push([{ x: fx, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
            }
            if ((!checkAgfDeparture || fHyG <= -0.35) && pathIsClear(fx, fy, fx, laneY, obstacles, gapEdgePad)) {
              westPrefs.push([{ x: fx, y: laneY, reverse: true, skipTol: 0.45, speedLimit: 1.0 }, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
              eastPrefs.push([{ x: fx, y: laneY, reverse: true, skipTol: 0.45, speedLimit: 1.0 }, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
            }
            if (Math.abs(fHxG) > 0.35 || !checkAgfDeparture) {
              if (checkAgfDeparture && Math.abs(fHxG) > 0.35) {
                const dirSign = fHxG >= 0 ? 1 : -1;
                if (Math.abs(fHyG) < 0.35) {
                  for (const dPull of [2.0, 2.5, 3.0, 3.5, 1.5]) {
                    const revX = fx - dirSign * dPull;
                    const revY = Math.min(laneY, fy + 0.25);
                    const outY = Math.min(laneY, Math.max(fy + 0.45, oy - 36.15));
                    const outX = dirSign > 0 ? ox - 17.5 : ox + 17.5;
                    const rev1 = { x: revX, y: revY, reverse: true, skipTol: 0.35, speedLimit: 1.2 };
                    if ((Math.abs(revX - ox) < 14.5 || Math.abs(revX - ox) >= 17.5) && pathIsClear(revX, revY, revX, laneY, obstacles, pad)) {
                      const pLane = { x: revX, y: laneY, skipTol: 0.40, speedLimit: 0.90 };
                      westPrefs.push([rev1, pLane, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                      eastPrefs.push([rev1, pLane, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                    }
                    const rev2 = { x: outX, y: outY, reverse: true, skipTol: 0.40, speedLimit: 1.2 };
                    if (dirSign > 0) {
                      westPrefs.push([rev1, rev2, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                      eastPrefs.push([rev1, rev2, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                    } else {
                      eastPrefs.push([rev1, rev2, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                      westPrefs.push([rev1, rev2, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                    }
                  }
                } else {
                  for (const dPull of [1.8, 2.5, 3.2]) {
                    const isFwdN = fHyG > 0;
                    const pX = isFwdN ? fx + fHxG * dPull : fx - fHxG * dPull;
                    const pY = isFwdN ? fy + fHyG * dPull : fy - fHyG * dPull;
                    if (pathIsClear(pX, pY, pX, laneY, obstacles, pad)) {
                      const pGap = { x: pX, y: pY, ...(isFwdN ? {} : { reverse: true }), skipTol: 0.30, speedLimit: 0.90 };
                      const pLane = { x: pX, y: laneY, skipTol: 0.40, speedLimit: 0.95 };
                      westPrefs.push([pGap, pLane, { x: westX, y: laneY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                      eastPrefs.push([pGap, pLane, { x: eastBypassX, y: laneY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
                    }
                  }
                }
              }
              if (!(checkAgfDeparture && fy >= oy - 37.05 && Math.abs(fHxG) > 0.35)) {
                westPrefs.push([{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
                eastPrefs.push([{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
              }
            }
          } else {
            westPrefs.push([{ x: westX, y: fy, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
            eastPrefs.push([{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
          }
        } else if (fy >= oy - 30.0) {
          westPrefs.push([{ x: westX, y: fy, skipTol: 0.45 }]);
          westPrefs.push([{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }]);
          eastPrefs.push([{ x: eastBypassX, y: fy, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
          eastPrefs.push([{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }]);
        }
        for (const wp of westPrefs) {
          if (enteringAisleFromOutside) {
            cands.push([...wp, { x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)]);
          } else if (isZoneDStandTarget) {
            cands.push([...wp, ...westTargetSeq]);
          } else if (isZoneCStandTarget) {
            cands.push(
              [...wp, { x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.35 }, ...eastTargetSeq],
              [...wp, ...westTargetSeq],
            );
          } else if (isZoneAPadApproachTarget) {
            cands.push(
              [...wp, ...westTargetSeq],
              [...wp, { x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
            );
          } else if (isSouthOfChargers) {
            cands.push([...wp, ...westZoneDTail]);
          } else if (isZoneDTarget) {
            const wHwyEndX = (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0) ? Math.max(westX + 0.5, tx - zoneDHwyPullOff) : tx;
            cands.push(
              ...(ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0 ? [
                ...(wp.some((p) => Math.abs(p.y - (oy - 34.5)) < 0.25) ? [
                  [...wp, ...westZoneDTail.slice(2)],
                  ...(closeTargetObs?.kind === "charger" ? [
                    [...wp, { x: closeTargetObs.x1 + 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                    [...wp, { x: closeTargetObs.x0 - 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                  ] : []),
                ] : [[...wp, ...westZoneDTail]]),
              ] : []),
              [...wp, { x: wHwyEndX, y: zoneDHwyY, skipTol: 0.45 }],
              ...(wHwyEndX !== tx ? [[...wp, { x: tx, y: zoneDHwyY, skipTol: 0.45 }]] : []),
              [...wp, { x: westX, y: ty }],
            );
          } else {
            cands.push(
              [...wp, { x: westX, y: ty }],
              [...wp, { x: westX, y: zoneDBufY }, { x: tx, y: zoneDBufY }],
              [...wp, { x: westX, y: northY }, { x: tx, y: northY }],
              ...(isEastMouthTarget ? [[...wp, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }]] : []),
            );
          }
        }
        for (const ep of eastPrefs) {
          if (enteringAisleFromOutside) {
            cands.push(
              [...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, southY)],
              [...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, zoneDBufY)],
              ...(isSouthOfChargersStart ? [
                [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)],
              ] : []),
            );
          } else if (isZoneDStandTarget) {
            cands.push([...ep, zoneDBufTarget]);
          } else if (isZoneCStandTarget) {
            cands.push([...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq]);
          } else if (isZoneAPadApproachTarget) {
            cands.push(
              [...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq],
              [...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.45 }, ...eastTargetSeq],
              ...(isSouthOfChargersStart ? [
                [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...westTargetSeq],
              ] : []),
            );
          } else if (isSouthOfChargers) {
            cands.push(
              [...ep, ...eastZoneDTail.slice(2)],
              ...(isSouthOfChargersStart ? [
                [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
              ] : []),
            );
          } else {
            cands.push(
              [...ep, { x: eastX, y: zoneDBufY }, { x: eastX, y: ty }],
              [...ep, { x: eastX, y: zoneDBufY }, { x: eastX, y: northY }, { x: tx, y: northY }],
              [...ep, { x: tx, y: zoneDBufY }],
              ...(tx >= ox + 13.4 ? [[...ep, { x: eastBypassX, y: ty, skipTol: 0.45 }]] : []),
              ...(ty < oy - 23.5 ? (() => {
                const eHwyEndX = (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0) ? Math.min(eastBypassX - 0.5, tx + zoneDHwyPullOff) : tx;
                return [
                  [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eHwyEndX, y: zoneDHwyY, skipTol: 0.45 }],
                  ...(eHwyEndX !== tx ? [[...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }]] : []),
                ];
              })() : []),
              ...(isEastMouthTarget ? [[...ep, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }]] : []),
              ...(ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0 ? [
                ...(ep[ep.length - 1]?.y === zoneDHwyY ? [[...ep.slice(0, -1), { x: eastBypassX, y: oy - 36.2, skipTol: 0.28, speedLimit: 0.75 }, ...eastZoneDTail.slice(3)]] : []),
                ...(Math.abs((ep[ep.length - 1]?.y ?? 0) - (oy - 34.5)) < 0.25 ? [
                  [...ep, ...eastZoneDTail.slice(4)],
                  ...(closeTargetObs?.kind === "charger" ? [
                    [...ep, { x: closeTargetObs.x0 - 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                    [...ep, { x: closeTargetObs.x1 + 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                  ] : []),
                ] : []),
                ...(ep[ep.length - 1]?.y <= oy - 39.2 ? [
                  [...ep, { x: eastBypassX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.95 }, ...eastZoneDTail.slice(4)],
                  ...(closeTargetObs?.kind === "charger" ? [
                    [...ep, { x: eastBypassX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.95 }, { x: closeTargetObs.x0 - 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                    [...ep, { x: eastBypassX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.95 }, { x: closeTargetObs.x1 + 2.5, y: closeTargetObs.y1 + 2.5, skipTol: 0.35, speedLimit: 1.25 }],
                  ] : []),
                ] : []),
                [...ep, ...eastZoneDTail.slice(2)],
              ] : []),
              ...(isSouthOfChargersStart ? [
                ...(ty >= oy - 38.5 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0 ? [
                  [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
                  ...(ep[ep.length - 1]?.y <= oy - 39.2 ? [
                    [...ep, { x: westX, y: ep[ep.length - 1].y, skipTol: 0.35, speedLimit: 0.95 }, { x: westX, y: oy - 34.5, skipTol: 0.35, speedLimit: 0.95 }, ...westZoneDTail.slice(2)],
                  ] : []),
                ] : []),
                [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: ty }],
                [...ep, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...westTargetSeq],
              ] : []),
            );
          }
        }
        if (isSouthOfChargers && !isSouthOfChargersStart) {
          const eastTailDirect = eastZoneDTail.slice(2);
          cands.push(
            eastTailDirect,
            [{ x: eastBypassX, y: fy, skipTol: 0.45 }, ...eastTailDirect],
            westZoneDTail,
            [{ x: westX, y: fy, skipTol: 0.45 }, ...westZoneDTail],
            [{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...eastTailDirect],
          );
        }
        if (ty < oy - 23.5 && !isSouthOfChargers && !isSouthOfChargersStart && fy <= oy - 36.5 && Math.abs(fx - ox) <= 18.0) {
          const laneY = oy - 34.5;
          const [fHxG, fHyG] = checkAgfDeparture ? headingForward(opts.heading) : [0, 0];
          const gapEntry = (!checkAgfDeparture || fHyG >= -0.35)
            ? [{ x: fx, y: laneY, skipTol: 0.45 }]
            : [{ x: fx, y: laneY, reverse: true, skipTol: 0.45, speedLimit: 1.0 }];
          const hwyXWest = (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0) ? Math.max(westX + 0.5, tx - zoneDHwyPullOff) : tx;
          const hwyXEast = (needCloseTargetAlign && Math.abs(tx - ox) <= 18.0 && ty > oy - 29.0) ? Math.min(eastBypassX - 0.5, tx + zoneDHwyPullOff) : tx;
          const gapPadN = (checkAgfDeparture && startMinDist >= 0.572) ? Math.min(pad, Math.max(0.57, startMinDist - 0.004)) : pad;
          if (pathIsClear(fx, fy, fx, laneY, obstacles, gapPadN)) {
            cands.push(
              ...((ty >= oy - 37.1 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0) ? [
                ...(tx <= ox - 13.5 ? [[...gapEntry, { x: ox - 17.5, y: laneY, skipTol: 0.30, speedLimit: 0.85 }, { x: ox - 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70 }]] : []),
                ...(tx >= ox + 13.5 ? [[...gapEntry, { x: ox + 17.5, y: laneY, skipTol: 0.30, speedLimit: 0.85 }, { x: ox + 17.5, y: ty, skipTol: 0.20, speedLimit: 0.70 }]] : []),
                ...(tx - 5.2 >= westX ? [[...gapEntry, { x: tx - 5.2, y: laneY, skipTol: 0.22, speedLimit: 0.75 }]] : []),
                ...(tx + 5.2 <= eastBypassX ? [[...gapEntry, { x: tx + 5.2, y: laneY, skipTol: 0.22, speedLimit: 0.75 }]] : []),
                ...(tx - 3.5 >= westX ? [[...gapEntry, { x: tx - 3.5, y: laneY, skipTol: 0.35, speedLimit: 1.0 }]] : []),
                ...(tx + 3.5 <= eastBypassX ? [[...gapEntry, { x: tx + 3.5, y: laneY, skipTol: 0.35, speedLimit: 1.0 }]] : []),
              ] : []),
              [...gapEntry, { x: hwyXWest, y: zoneDHwyY, skipTol: 0.45 }],
              [...gapEntry, { x: hwyXEast, y: zoneDHwyY, skipTol: 0.45 }],
              [...gapEntry, { x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: hwyXWest, y: zoneDHwyY, skipTol: 0.45 }],
              [...gapEntry, { x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: hwyXEast, y: zoneDHwyY, skipTol: 0.45 }],
            );
          }
        }
        if (ty < oy - 23.5 && !isSouthOfChargers && !isSouthOfChargersStart) {
          cands.push([{ x: fx, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }]);
          if (ty <= oy - 37.3 && Math.abs(tx - ox) <= 18.0 && closeTargetObs?.kind === "charger" && (tx <= closeTargetObs.x0 - 0.35 || tx >= closeTargetObs.x1 + 0.35)) {
            const obsCx = (closeTargetObs.x0 + closeTargetObs.x1) * 0.5;
            const dirX = tx >= obsCx ? 1 : -1;
            const gapX = tx + dirX * 0.78;
            cands.push([
              { x: fx, y: zoneDHwyY, skipTol: 0.45 },
              { x: gapX, y: zoneDHwyY, skipTol: 0.25, speedLimit: 0.95 },
              { x: gapX, y: oy - 32.2, skipTol: 0.22, speedLimit: 0.80 },
              { x: tx, y: oy - 34.0, skipTol: 0.18, speedLimit: 0.65 },
              { x: tx, y: oy - 35.8, skipTol: 0.14, speedLimit: 0.55 },
            ]);
          }
        }
      }
      if (fx > ox + 14.2 && fy >= oy - 13.0 && fy <= oy + 7.5) {
        const standN = tx <= ox + 10.5 ? Math.max(northY, oy + 8.6) : oy + 6.8;
        const standS = tx <= ox + 10.5 ? Math.min(southY, oy - 14.5) : oy - 12.8;
        const edgeX = Math.max(fx, ox + 16.5);
        const wideEdgeX = Math.max(fx + 1.8, ox + 18.0);
        const standBypassStarts = [
          [{ x: fx, y: standN, skipTol: 0.45 }],
          [{ x: fx, y: standS, skipTol: 0.45 }],
          ...(Math.abs(edgeX - fx) > 0.25 ? [
            [{ x: edgeX, y: standN, skipTol: 0.45 }],
            [{ x: edgeX, y: standS, skipTol: 0.45 }],
          ] : []),
          [{ x: wideEdgeX, y: standN, skipTol: 0.45 }],
          [{ x: wideEdgeX, y: standS, skipTol: 0.45 }],
        ];
        for (const sb of standBypassStarts) {
          const sy = sb[0].y;
          if (enteringAisleFromOutside) {
            cands.push([...sb, { x: eastX, y: sy, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, sy)]);
          } else if (isZoneDStandTarget) {
            cands.push(
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, ...eastTargetSeq],
              [...sb, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, zoneDBufTarget],
              [...sb, { x: tx, y: sy, skipTol: 0.45 }, zoneDBufTarget],
            );
          } else if (isZoneCStandTarget) {
            cands.push([...sb, { x: eastX, y: sy, skipTol: 0.35, speedLimit: 1.35 }, ...eastTargetSeq]);
          } else if (isZoneDTarget) {
            cands.push(
              [...sb, { x: eastBypassX, y: sy, skipTol: 0.45 }, ...eastTargetSeq.slice(1)],
              [...sb, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }],
            );
          } else if (isZoneAPadApproachTarget) {
            cands.push(
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, ...eastTargetSeq],
              [...sb, { x: westX, y: sy, skipTol: 0.45 }, ...westTargetSeq],
            );
          } else if (isWestMouthTarget) {
            cands.push(
              [...sb, { x: westX, y: sy, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, { x: westX, y: sy, skipTol: 0.45 }, { x: westX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: westX + 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
            );
          } else if (isEastMouthTarget) {
            cands.push(
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, { x: eastX, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.15 }, { x: eastX - 1.2, y: mouthAisleY, skipTol: 0.35, speedLimit: 1.0 }],
            );
          } else if (isZoneDNorthBandNonApproach) {
            cands.push(
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, ...eastTargetSeq],
              [...sb, { x: westX, y: sy, skipTol: 0.45 }, ...westTargetSeq],
            );
          } else {
            cands.push(
              [...sb, { x: eastX, y: sy, skipTol: 0.45 }, { x: eastX, y: ty }],
              [...sb, { x: tx, y: sy, skipTol: 0.35, ...(Math.abs(tx - fx) > 4.0 ? { speedLimit: 1.35 } : {}) }],
            );
          }
        }
      }
      if (tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget) {
        const standN = Math.max(northY, oy + 8.6);
        const standS = Math.min(southY, oy - 14.5);
        const targetEdgeX = Math.max(tx + 1.4, ox + 17.5);
        const stageYs = [];
        if (ty + 4.8 <= northY - 0.5) stageYs.push(ty + 4.8);
        if (ty - 4.8 >= southY + 0.5) stageYs.push(ty - 4.8);
        for (const sy of [standN, standS]) {
          for (const ex of [targetEdgeX, eastBypassX]) {
            for (const stgY of stageYs) {
              cands.push(
                ...(fy > crossAisleY + 2.0 ? [
                  [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: stgY, skipTol: 0.35, speedLimit: 1.25 }],
                  [{ x: ox - 16.0, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: stgY, skipTol: 0.35, speedLimit: 1.25 }],
                ] : []),
                [{ x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: stgY, skipTol: 0.35, speedLimit: 1.25 }],
                [{ x: westX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: stgY, skipTol: 0.35, speedLimit: 1.25 }],
                [{ x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: stgY, skipTol: 0.35, speedLimit: 1.25 }],
              );
            }
            cands.push(
              ...(fy > crossAisleY + 2.0 ? [
                [{ x: fx, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
                [{ x: ox - 16.0, y: crossAisleY, skipTol: 0.45 }, { x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
              ] : []),
              [{ x: eastX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
              [{ x: westX, y: sy, skipTol: 0.45 }, { x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
              [{ x: ex, y: sy, skipTol: 0.35, speedLimit: 1.35 }, { x: ex, y: ty, skipTol: 0.35, speedLimit: 1.25 }],
            );
          }
        }
      }
      if (fy >= oy - 21.0 && fy <= southY + 0.5) {
        if (enteringAisleFromOutside) {
          cands.push(
            [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)],
            [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, southY)],
          );
        } else if (isZoneCStandTarget) {
          cands.push([{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq]);
        } else if (isZoneAPadApproachTarget) {
          cands.push(
            [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
            [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq],
          );
        } else if (!isZoneDStandTarget) {
          cands.push(
            [{ x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: ty }],
            [{ x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: ty }],
          );
        }
      }
      if (fy < southY - 4.0) {
        const pullY = Math.min(fy + 4.0, southY - 2.2);
        if (enteringAisleFromOutside) {
          cands.push(
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, ...buildAisleEntrySuffix("west", westX, southY)],
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, ...buildAisleEntrySuffix("east", eastX, southY)],
          );
        } else if (isZoneCStandTarget) {
          cands.push([{ x: fx, y: pullY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.2 }, ...eastTargetSeq]);
        } else if (isZoneAPadApproachTarget) {
          cands.push(
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, ...westTargetSeq],
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, ...eastTargetSeq],
          );
        } else if (!isZoneDStandTarget) {
          cands.push(
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, { x: westX, y: ty }],
            [{ x: fx, y: pullY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45, speedLimit: 1.2 }, { x: eastX, y: ty }],
          );
        }
      }
      if (fy > northY + 4.0 && enteringAisleFromOutside) {
        cands.push(
          [{ x: fx, y: fy - 4.0 }, { x: westX, y: northY }, ...buildAisleEntrySuffix("west", westX, northY)],
          [{ x: fx, y: fy - 4.0 }, { x: eastX, y: northY }, ...buildAisleEntrySuffix("east", eastX, northY)],
        );
      }
      for (let i = 0; i < obstacles.length; i++) {
        const b = obstacles[i];
        if (!segmentIntersectsObstacle2D(fx, fy, tx, ty, b, pad) && b.kind !== "container") continue;
        if (
          (enteringAisleFromOutside || isZoneDStandTarget || isZoneCStandTarget || isZoneDTarget || isZoneAPadApproachTarget) &&
          (b.kind === "rack" ||
            (isZoneDTarget && (fy >= oy - 23.5 || ty > oy - 36.5 || isSouthOfChargers) && b.kind === "charger") ||
            (isZoneAPadApproachTarget && fy < oy - 23.5 && b.kind === "stand"))
        ) {
          continue;
        }
        if (isSouthOfChargersStart) {
          continue;
        }
        if (
          b.kind === "rack" &&
          hasRackBounds &&
          Math.min(fx, tx) >= rackMaxX - 1.0 &&
          Math.max(fx, tx) <= rackMaxX + 2.5 &&
          Math.abs(ty - fy) > 1.5
        ) {
          continue;
        }
        const m = b.kind === "container"
          ? (Number.isFinite(opts.containerCornerPad) ? opts.containerCornerPad : (enteringAisleFromOutside ? 1.6 : 2.05))
          : b.kind === "stand"
            ? 2.05
            : (!enteringAisleFromOutside && (b.kind === "rack" || b.kind === "charger"))
              ? 2.5
              : 1.6;
        const cornerSpeedOpts = (!enteringAisleFromOutside && (b.kind === "rack" || b.kind === "charger"))
          ? { skipTol: 0.35, speedLimit: 1.35, _turnThrottle: true }
          : {};
        const cornerW = (lx, ly) => {
          if (b.obb) {
            const [wx, wy] = localToWorld2D(lx, ly, b.obb.cx, b.obb.cy, b.obb.heading);
            return { x: wx, y: wy, ...cornerSpeedOpts };
          }
          return { x: lx, y: ly, ...cornerSpeedOpts };
        };
        const minLx = b.obb ? -b.obb.halfW - m : b.x0 - m;
        const maxLx = b.obb ? b.obb.halfW + m : b.x1 + m;
        const minLy = b.obb ? -b.obb.halfL - m : b.y0 - m;
        const maxLy = b.obb ? b.obb.halfL + m : b.y1 + m;
        const cNW = cornerW(minLx, maxLy);
        const cNE = cornerW(maxLx, maxLy);
        const cSW = cornerW(minLx, minLy);
        const cSE = cornerW(maxLx, minLy);
        const allowMidCorner =
          b.obb ||
          ((fy >= (b.y0 ?? 0) - 4.0 && fy <= (b.y1 ?? 0) + 4.0) &&
            !(hasRackBounds && minLx >= rackMinX - 3.5 && maxLx <= rackMaxX + 3.5 && fy >= rackMinY - 2.0 && fy <= rackMaxY + 3.2));
        const cWmid = b.obb ? cornerW(minLx, 0) : { x: minLx, y: fy, skipTol: 0.45, speedLimit: 1.35, _turnThrottle: true };
        const cEmid = b.obb ? cornerW(maxLx, 0) : { x: maxLx, y: fy, skipTol: 0.45, speedLimit: 1.35, _turnThrottle: true };
        const cNWwide = cornerW(minLx - 0.6, maxLy - 1.6);
        const cNEwide = cornerW(maxLx + 0.6, maxLy - 1.6);
        if (enteringAisleFromOutside) {
          const cSWs = { ...cSW, skipTol: 0.90 };
          const cSEs = { ...cSE, skipTol: 0.90 };
          const cNWs = { ...cNW, skipTol: 0.90 };
          const cNEs = { ...cNE, skipTol: 0.90 };
          cands.push(
            [cSWs, cNWs, ...buildAisleEntrySuffix("west", cNW.x, cNW.y)],
            [cSEs, cNEs, ...buildAisleEntrySuffix("west", cNE.x, cNE.y)],
            [cSWs, cNWs, ...buildAisleEntrySuffix("east", cNW.x, cNW.y)],
            [cSEs, cNEs, ...buildAisleEntrySuffix("east", cNE.x, cNE.y)],
            [cSWs, cNWs, { x: westX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, northY)],
            [cSEs, cNEs, { x: westX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, northY)],
            [cSWs, cNWs, { x: eastX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, northY)],
            [cSEs, cNEs, { x: eastX, y: northY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, northY)],
            [cNWs, cSWs, ...buildAisleEntrySuffix("west", cSW.x, cSW.y)],
            [cNEs, cSEs, ...buildAisleEntrySuffix("east", cSE.x, cSE.y)],
            [cNWs, cSWs, ...buildAisleEntrySuffix("east", cSW.x, cSW.y)],
            [cNEs, cSEs, ...buildAisleEntrySuffix("west", cSE.x, cSE.y)],
            [{ ...cSW, skipTol: 1.05 }, ...buildAisleEntrySuffix("west", cSW.x, cSW.y)],
            [{ ...cSE, skipTol: 1.05 }, ...buildAisleEntrySuffix("east", cSE.x, cSE.y)],
            [{ ...cSW, skipTol: 1.05 }, ...buildAisleEntrySuffix("east", cSW.x, cSW.y)],
            [{ ...cSE, skipTol: 1.05 }, ...buildAisleEntrySuffix("west", cSE.x, cSE.y)],
            [cNWs, ...buildAisleEntrySuffix("west", cNW.x, cNW.y)],
            [cNEs, ...buildAisleEntrySuffix("east", cNE.x, cNE.y)],
            [cNWs, ...buildAisleEntrySuffix("east", cNW.x, cNW.y)],
            [cNEs, ...buildAisleEntrySuffix("west", cNE.x, cNE.y)],
          );
          if (b.kind === "container") {
            const cSWwide = cornerW(minLx - 0.6, minLy + 1.6);
            const cSEwide = cornerW(maxLx + 0.6, minLy + 1.6);
            const cSWout = { ...cornerW(minLx - 0.5, minLy + 1.5), skipTol: 0.90 };
            const cSEout = { ...cornerW(maxLx + 0.5, minLy + 1.5), skipTol: 0.90 };
            cands.push(
              [cNWwide, cSW, { x: westX, y: northY }, ...buildAisleEntrySuffix("west", westX, northY)],
              [cNEwide, cSE, { x: eastX, y: northY }, ...buildAisleEntrySuffix("east", eastX, northY)],
              [cSEwide, cNE, ...buildAisleEntrySuffix("west", cNE.x, cNE.y)],
              [cSWwide, cNW, ...buildAisleEntrySuffix("west", cNW.x, cNW.y)],
              [cSEout, ...buildAisleEntrySuffix("west", cSEout.x, cSEout.y)],
              [cSWout, ...buildAisleEntrySuffix("east", cSWout.x, cSWout.y)],
              [cSEout, cNE, ...buildAisleEntrySuffix("west", cNE.x, cNE.y)],
              [cSWout, cNW, ...buildAisleEntrySuffix("east", cNW.x, cNW.y)],
            );
          }
          continue;
        }
        const padEnd = isZoneAPadApproachTarget ? [zoneAPadPre] : [];
        cands.push(
          [cNW, ...padEnd],
          [cNE, ...padEnd],
          [cSW, ...padEnd],
          [cSE, ...padEnd],
          [cNW, cSW, ...padEnd],
          [cNE, cSE, ...padEnd],
          [cSW, cNW, ...padEnd],
          [cSE, cNE, ...padEnd],
          ...(allowMidCorner ? [
            [cWmid, cSW, ...padEnd],
            [cEmid, cSE, ...padEnd],
            [cWmid, cNW, ...padEnd],
            [cEmid, cNE, ...padEnd],
          ] : []),
          [cSW, cNW, { x: westX, y: northY }, ...westTargetSeq],
          [cSE, cNE, { x: westX, y: northY }, ...westTargetSeq],
          [cSW, cNW, { x: eastX, y: northY }, ...eastTargetSeq],
          [cSE, cNE, { x: eastX, y: northY }, ...eastTargetSeq],
          [{ x: westX, y: fy }, cSW, ...padEnd],
          [{ x: westX, y: fy }, cSE, ...padEnd],
          [{ x: eastX, y: fy }, cSW, ...padEnd],
          [{ x: eastX, y: fy }, cSE, ...padEnd],
          ...(b.kind !== "rack" ? [
            [{ x: westX, y: northY }, cSW, ...padEnd],
            [{ x: westX, y: northY }, cSE, ...padEnd],
            [{ x: westX, y: northY }, cNW, ...padEnd],
            [{ x: westX, y: northY }, cNE, ...padEnd],
            [{ x: eastX, y: northY }, cSW, ...padEnd],
            [{ x: eastX, y: northY }, cSE, ...padEnd],
            [{ x: eastX, y: northY }, cNW, ...padEnd],
            [{ x: eastX, y: northY }, cNE, ...padEnd],
          ] : []),
          [cNW, cSW, ...westTargetSeq],
          [cNE, cSE, ...westTargetSeq],
          [cSW, cNW, ...westTargetSeq],
          [cSE, cNE, ...westTargetSeq],
          [cNW, cSW, ...eastTargetSeq],
          [cNE, cSE, ...eastTargetSeq],
          [cSW, cNW, ...eastTargetSeq],
          [cSE, cNE, ...eastTargetSeq],
          [{ x: westX, y: fy }, cSW, cNW, ...padEnd],
          [{ x: westX, y: fy }, cSE, cNE, ...padEnd],
          [{ x: eastX, y: fy }, cSW, cNW, ...padEnd],
          [{ x: eastX, y: fy }, cSE, cNE, ...padEnd],
        );
        if (b.kind === "container") {
          cands.push(
            [cNWwide, cSW, { x: westX, y: northY }, ...westTargetSeq],
            [cNEwide, cSE, { x: eastX, y: northY }, ...eastTargetSeq],
            [cNW, cSW, { x: westX, y: northY }, ...westTargetSeq],
            [cNE, cSE, { x: eastX, y: northY }, ...eastTargetSeq],
            [{ x: westX, y: northY }, cNE, cSE, ...padEnd],
            [{ x: westX, y: northY }, cNW, cSW, ...padEnd],
            [{ x: eastX, y: northY }, cNE, cSE, ...padEnd],
            [{ x: eastX, y: northY }, cNW, cSW, ...padEnd],
          );
          if (b.obb) {
            cands.push(
              [{ ...cSW, skipTol: 0.45, speedLimit: 1.25 }, { ...cSE, skipTol: 0.45, speedLimit: 1.25 }, ...padEnd],
              [{ ...cSE, skipTol: 0.45, speedLimit: 1.25 }, { ...cSW, skipTol: 0.45, speedLimit: 1.25 }, ...padEnd],
              [{ ...cNW, skipTol: 0.45, speedLimit: 1.25 }, { ...cNE, skipTol: 0.45, speedLimit: 1.25 }, ...padEnd],
              [{ ...cNE, skipTol: 0.45, speedLimit: 1.25 }, { ...cNW, skipTol: 0.45, speedLimit: 1.25 }, ...padEnd],
            );
            if (checkAgfDeparture && pointToObstacleDist(fx, fy, b) < 0.75) {
              const dEnd = b.obb.halfL + 1.8;
              const [fHxC, fHyC] = headingForward(opts.heading);
              const fwdEnd = { x: fx + fHxC * dEnd, y: fy + fHyC * dEnd, skipTol: 0.35, speedLimit: 1.15 };
              const revEnd = { x: fx - fHxC * dEnd, y: fy - fHyC * dEnd, reverse: true, skipTol: 0.35, speedLimit: 0.90 };
              const c1SW = { ...cSW, skipTol: 0.45, speedLimit: 1.25 };
              const c1SE = { ...cSE, skipTol: 0.45, speedLimit: 1.25 };
              const c1NW = { ...cNW, skipTol: 0.45, speedLimit: 1.25 };
              const c1NE = { ...cNE, skipTol: 0.45, speedLimit: 1.25 };
              const tails = fy < oy - 18.5
                ? [
                  padEnd,
                  [{ x: westX, y: zoneDBufY, skipTol: 0.45 }],
                  [{ x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }],
                  westTargetSeq,
                  eastTargetSeq,
                ]
                : [padEnd, westTargetSeq, eastTargetSeq];
              for (const endPt of [fwdEnd, revEnd]) {
                for (const cPt of [c1SW, c1SE, c1NW, c1NE]) {
                  for (const tl of tails) {
                    cands.push([endPt, cPt, ...tl]);
                  }
                }
                cands.push(
                  [endPt, c1SW, c1SE, ...padEnd],
                  [endPt, c1SE, c1SW, ...padEnd],
                  [endPt, c1NW, c1NE, ...padEnd],
                  [endPt, c1NE, c1NW, ...padEnd],
                );
              }
            }
          }
        }
      }
      for (const seq of cands) {
        const sc = scoreSeq(seq);
        if (sc < Infinity) rankedShortcuts.push({ seq, score: sc });
        if (sc < bestShortcutScore) {
          bestShortcutScore = sc;
          bestShortcut = seq;
        }
      }
      if (aisleAxisExitInfo) {
        const { aisleY, isEast, exitX, prefix, altPrefixes = [] } = aisleAxisExitInfo;
        const oppExitX = isEast ? westX : eastX;
        const allAxisPrefixes = [prefix, ...altPrefixes];
        const validAxisPrefixes = [];
        for (const ap of allAxisPrefixes) {
          const ptsAp = [{ x: fx, y: fy }, ...ap];
          if (aisleAxisExitInfo && !ap[0]?.reverse && !(ap[0]?._rackPivot && Math.abs(fy - aisleY) > 0.40 && startMinDist < 0.65)) {
            const ft = Math.abs(wrapPi(Math.atan2(ap[0].x - fx, ap[0].y - fy) - opts.heading));
            if (ft > 0.35 || (ap[0].x > rackMinX - 0.5 && ap[0].x < rackMaxX + 0.5 && Math.abs(ap[0].y - aisleY) > 0.40)) {
              continue;
            }
          }
          let segOk = true;
          for (let i = 0; i < ptsAp.length - 1; i++) {
            if (!checkSegClear(ptsAp[i].x, ptsAp[i].y, ptsAp[i + 1].x, ptsAp[i + 1].y, i === 0, false)) {
              segOk = false;
              break;
            }
          }
          if (!segOk) continue;
          if (needArcCheck && !arcClearFor(subdivideWaypoints(fx, fy, ap, 4.5).slice(0, useMultiWpArc ? 6 : 4), useMultiWpArc)) {
            continue;
          }
          let apLen = 0;
          for (let i = 0; i < ptsAp.length - 1; i++) apLen += Math.hypot(ptsAp[i + 1].x - ptsAp[i].x, ptsAp[i + 1].y - ptsAp[i].y);
          validAxisPrefixes.push({ ap, len: apLen, opp: ap.some((p) => Math.abs(p.x - oppExitX) < 0.5) });
        }
        const pickedAxis = validAxisPrefixes.map((itemAp) => itemAp.ap);
        const axisExtras = [];
        for (const ap of pickedAxis) {
          const exitedOpp = ap.some((p) => Math.abs(p.x - oppExitX) < 0.5);
          const sameSeq = isEast ? eastTargetSeq : westTargetSeq;
          const oppSeq = isEast ? westTargetSeq : eastTargetSeq;
          axisExtras.push(
            [...ap, ...sameSeq],
            ...(exitedOpp ? [[...ap, ...oppSeq]] : []),
            [...ap, { x: exitX, y: northY, skipTol: 0.45 }, ...sameSeq],
            [...ap, { x: exitX, y: southY, skipTol: 0.45 }, ...sameSeq],
            ...(isZoneDTarget ? [
              [...ap, { x: exitX, y: zoneDBufY, skipTol: 0.45 }, ...(isEast ? eastTargetSeq.slice(1) : westTargetSeq)],
              [...ap, { x: exitX, y: southY, skipTol: 0.45 }, ...oppSeq],
              [...ap, { x: exitX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...westTargetSeq],
            ] : []),
            ...(isZoneDTarget && ty >= oy - 24.6 && Math.abs(tx - ox) <= 18.0 ? [
              [...ap, { x: exitX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
              [...ap, { x: oppExitX, y: zoneDBufY, skipTol: 0.45 }, { x: tx, y: zoneDBufY, skipTol: 0.35 }],
            ] : []),
            ...(isZoneAPadApproachTarget ? [[...ap, { x: exitX, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 }, { x: tx, y: crossAisleY, skipTol: 0.45, speedLimit: 1.5 }]] : []),
            ...(enteringAisleFromOutside ? [
              [...ap, ...buildAisleEntrySuffix(isEast ? "east" : "west", exitX, aisleY)],
              ...(exitedOpp ? [[...ap, ...buildAisleEntrySuffix(isEast ? "west" : "east", oppExitX, aisleY)]] : []),
            ] : []),
          );
        }
        for (const ap of pickedAxis) {
          for (const seq of cands) {
            const comb = [...ap, ...seq];
            const sc = scoreSeq(comb);
            if (sc < Infinity) rankedShortcuts.push({ seq: comb, score: sc });
            if (sc < bestShortcutScore) {
              bestShortcutScore = sc;
              bestShortcut = comb;
            }
          }
        }
        for (const seq of axisExtras) {
          const sc = scoreSeq(seq);
          if (sc < Infinity) rankedShortcuts.push({ seq, score: sc });
          if (sc < bestShortcutScore) {
            bestShortcutScore = sc;
            bestShortcut = seq;
          }
        }
      }
      if (rackDepartInfo) {
        const { aisleY, westPrefix, eastPrefix, westAisleExit, eastAisleExit, obliquePrefixes } = buildRackDepartPrefixes();
        const westTail = enteringAisleFromOutside
          ? buildAisleEntrySuffix("west", westX, aisleY)
          : westTargetSeq;
        const eastTail = enteringAisleFromOutside
          ? buildAisleEntrySuffix("east", eastX, eastAisleExit[eastAisleExit.length - 1].y)
          : eastTargetSeq;
        const departExtra = isZoneAPadApproachTarget
          ? [
            [...westPrefix, ...westAisleExit, ...westTail],
            [...eastPrefix, ...eastAisleExit, ...eastTail],
          ]
          : [
            ...(tx <= fx + 1.0 ? [westPrefix, [...westPrefix, ...westAisleExit], [...westPrefix, ...westAisleExit, ...westTail]] : []),
            ...(tx >= fx - 1.0 ? [eastPrefix, [...eastPrefix, ...eastAisleExit], [...eastPrefix, ...eastAisleExit, ...eastTail]] : []),
            ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? [
              [...westPrefix, ...westAisleExit, { x: westX, y: southY, skipTol: 0.45 }, { x: eastBypassX, y: southY, skipTol: 0.45 }, ...(ty - 4.8 >= southY + 0.5 ? [{ x: eastBypassX, y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }] : []), { x: eastBypassX, y: ty, skipTol: 0.45 }],
              [...westPrefix, ...westAisleExit, { x: westX, y: northY, skipTol: 0.45 }, { x: eastBypassX, y: northY, skipTol: 0.45 }, ...(ty + 4.8 <= northY - 0.5 ? [{ x: eastBypassX, y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }] : []), { x: eastBypassX, y: ty, skipTol: 0.45 }],
            ] : []),
            [...westPrefix, ...westAisleExit, ...westTail],
            [...eastPrefix, ...eastAisleExit, ...eastTail],
          ];
        for (const ob of obliquePrefixes) {
          const sameSideExit = ob.side === "east" ? eastAisleExit : westAisleExit;
          const sameSideTail = ob.side === "east" ? eastTail : westTail;
          const oppSideTail = ob.side === "east" ? westTail : eastTail;
          departExtra.push(
            ob.pref,
            [...ob.pref, ...sameSideExit],
            [...ob.pref, ...sameSideExit, ...sameSideTail],
            [...ob.pref, ...ob.revOppExit],
            [...ob.pref, ...ob.revOppExit, ...oppSideTail],
            ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? [
              [...ob.pref, ...sameSideExit, { x: westX, y: southY, skipTol: 0.45 }, { x: eastBypassX, y: southY, skipTol: 0.45 }, ...(ty - 4.8 >= southY + 0.5 ? [{ x: eastBypassX, y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }] : [{ x: eastBypassX, y: ty, skipTol: 0.45 }])],
              [...ob.pref, ...sameSideExit, { x: westX, y: northY, skipTol: 0.45 }, { x: eastBypassX, y: northY, skipTol: 0.45 }, ...(ty + 4.8 <= northY - 0.5 ? [{ x: eastBypassX, y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }] : [{ x: eastBypassX, y: ty, skipTol: 0.45 }])],
              [...ob.pref, ...sameSideExit, { x: westX, y: southY, skipTol: 0.45 }, { x: eastBypassX, y: southY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: southY, skipTol: 0.45 }, ...(ty - 4.8 >= southY + 0.5 ? [{ x: Math.max(tx + 1.4, ox + 17.5), y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }] : [])],
              [...ob.pref, ...sameSideExit, { x: westX, y: northY, skipTol: 0.45 }, { x: eastBypassX, y: northY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: northY, skipTol: 0.45 }, ...(ty + 4.8 <= northY - 0.5 ? [{ x: Math.max(tx + 1.4, ox + 17.5), y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }] : [])],
            ] : []),
          );
        }
        for (const seq of departExtra) {
          const sc = scoreSeq(seq);
          if (sc < Infinity) rankedShortcuts.push({ seq, score: sc });
          if (sc < bestShortcutScore) {
            bestShortcutScore = sc;
            bestShortcut = seq;
          }
        }
        for (const seq of cands) {
          const firstPt = seq[0];
          const prefs = !firstPt
            ? [westPrefix, eastPrefix]
            : firstPt.x < fx - 0.5
              ? [westPrefix]
              : firstPt.x > fx + 0.5
                ? [eastPrefix]
                : [westPrefix, eastPrefix];
          for (const pref of prefs) {
            const comb = [...pref, ...seq];
            const sc = scoreSeq(comb);
            if (sc < Infinity) rankedShortcuts.push({ seq: comb, score: sc });
            if (sc < bestShortcutScore) {
              bestShortcutScore = sc;
              bestShortcut = comb;
            }
          }
          for (const ob of obliquePrefixes) {
            const sameSideExit = ob.side === "east" ? eastAisleExit : westAisleExit;
            const obCombs = (!firstPt || (ob.side === "east" ? firstPt.x >= fx - 0.5 : firstPt.x <= fx + 0.5))
              ? [[...ob.pref, ...sameSideExit, ...seq], [...ob.pref, ...ob.revOppExit, ...seq]]
              : [[...ob.pref, ...ob.revOppExit, ...seq], [...ob.pref, ...sameSideExit, ...seq]];
            for (const comb of obCombs) {
              const sc = scoreSeq(comb);
              if (sc < Infinity) rankedShortcuts.push({ seq: comb, score: sc });
              if (sc < bestShortcutScore) {
                bestShortcutScore = sc;
                bestShortcut = comb;
              }
            }
          }
        }
      }
      if (standDepartInfo) {
        const { fHx, fHy, dot = 1 } = standDepartInfo;
        const escCands = [];
        if (dot <= 0.70 || (isZoneDStandStart && fy > oy - 23.2)) {
          if (isZoneDStandStart && fHy > 0.35) {
            const fwdToBuf = (zoneDBufY - fy) / fHy;
            if (fwdToBuf >= 1.2 && fwdToBuf <= 5.5) {
              escCands.push({ x: fx + fHx * fwdToBuf, y: zoneDBufY, reverse: false, skipTol: 0.25, speedLimit: 0.85 });
            }
          }
          for (const fwdDist of [1.50, 1.85, 2.55, 3.20, 1.40, 0.90]) {
            escCands.push({ x: fx + fHx * fwdDist, y: fy + fHy * fwdDist, reverse: false, skipTol: 0.25, speedLimit: 0.85 });
          }
        }
        if (isZoneDStandStart) {
          const gapCenterX = clamp(ox - 18.0 + Math.round((fx - (ox - 18.0)) / 3.0) * 3.0, ox - 18.0, ox + 18.0);
          const northRev = fHy < -0.25;
          escCands.push(
            { x: gapCenterX, y: oy - 20.0, reverse: northRev, skipTol: 0.25, speedLimit: 0.85 },
            { x: gapCenterX, y: zoneDBufY, reverse: northRev, skipTol: 0.25, speedLimit: 0.85 },
            { x: fx, y: oy - 20.0, reverse: northRev, skipTol: 0.25, speedLimit: 0.85 },
            { x: fx, y: zoneDBufY, reverse: northRev, skipTol: 0.25, speedLimit: 0.85 },
            { x: gapCenterX, y: zoneDHwyY, reverse: fHy > 0.25, skipTol: 0.25, speedLimit: 0.85 },
            ...(fHy <= 0.05 ? [
              { x: fx, y: zoneDBufY, reverse: true, skipTol: 0.25, speedLimit: 0.8 },
              { x: fx, y: oy - 20.0, reverse: true, skipTol: 0.25, speedLimit: 0.8 },
            ] : []),
          );
        }
        for (const revDist of [2.80, 4.50, 5.00, 2.15, 1.65, 1.95, 2.45, 3.20, 4.00, 1.45, 0.95]) {
          escCands.push({ x: fx - fHx * revDist, y: fy - fHy * revDist, reverse: true, skipTol: 0.20, speedLimit: (!isZoneDStandStart && standDepartInfo.faceDist >= 0.90) ? 1.15 : 0.8 });
        }
        if (isZoneDStandStart && Math.abs(fHy) < 0.50) {
          for (const dAng of [-0.10, 0.10]) {
            const hRevN = opts.heading + Math.PI + dAng;
            if (Math.cos(hRevN) > 0.05) {
              escCands.push({
                x: fx + Math.sin(hRevN) * 1.85,
                y: fy + Math.cos(hRevN) * 1.85,
                reverse: true,
                skipTol: 0.25,
                speedLimit: 0.80,
                _standPivot: true,
              });
            }
          }
        }
        for (const ang of [-0.40, 0.40, -0.80, 0.80, -1.10, 1.10, -1.20, 1.20]) {
          for (const dPiv of (fy < oy - 24.5 ? [0.45, 0.85, 1.15, 1.85] : [0.45, 0.85, 1.15])) {
            const hPiv = opts.heading + ang;
            escCands.push({
              x: fx + Math.sin(hPiv) * dPiv,
              y: fy + Math.cos(hPiv) * dPiv,
              reverse: false,
              skipTol: 0.20,
              speedLimit: dPiv < 0.6 ? 0.55 : (dPiv > 1.5 ? 0.80 : 0.25),
              _standPivot: true,
            });
          }
        }
        for (const ang of [-0.40, 0.40, -0.85, 0.85, -1.15, 1.15]) {
          for (const dPiv of [0.55, 0.95, 1.35]) {
            const hPiv = opts.heading + Math.PI + ang;
            escCands.push({
              x: fx + Math.sin(hPiv) * dPiv,
              y: fy + Math.cos(hPiv) * dPiv,
              reverse: true,
              skipTol: 0.20,
              speedLimit: 0.45,
              _standPivot: true,
            });
          }
        }
        const recordStandSeq = (seq) => {
          const sc = scoreSeq(seq);
          if (sc < Infinity) rankedShortcuts.push({ seq, score: sc });
          if (sc < bestShortcutScore) {
            bestShortcutScore = sc;
            bestShortcut = seq;
          }
          return sc < Infinity;
        };
        let standPivotSuccesses = 0;
        let zoneDRevSuccesses = 0;
        for (const revPt of escCands) {
          if (revPt._standPivot && standPivotSuccesses >= 1 && bestShortcut) continue;
          if (!checkSegClear(fx, fy, revPt.x, revPt.y, true, false)) continue;
          let foundForRevPt = false;
          if (distDirect <= 3.5) {
            if (recordStandSeq([revPt])) foundForRevPt = true;
          }
          if (!isZoneDStandStart && distDirect <= 4.5 && Math.abs(revPt.y - fy) >= 1.8) {
            if (recordStandSeq([revPt, { x: tx, y: revPt.y, skipTol: 0.35 }])) foundForRevPt = true;
            const sideOutX = fx + (tx >= fx ? 2.0 : -2.0);
            if (recordStandSeq([revPt, { x: sideOutX, y: revPt.y, skipTol: 0.35 }])) foundForRevPt = true;
          }
          const bufPts = revPt._standPivot
            ? [
                ...(revPt.reverse && revPt.y > fy ? [[
                  { x: revPt.x, y: zoneDBufY, reverse: true, skipTol: 0.25, speedLimit: 0.80 },
                ]] : []),
                [
                  { x: revPt.x, y: zoneDBufY, skipTol: 0.45 },
                ],
                [
                  { x: revPt.x, y: revPt.y + 1.2, skipTol: 0.30, speedLimit: 0.65 },
                  { x: revPt.x, y: zoneDBufY, skipTol: 0.45 },
                ],
                [
                  {
                    x: revPt.x + Math.sign(revPt.x - fx || -1) * 1.4,
                    y: revPt.y + 0.45,
                    skipTol: 0.30,
                    speedLimit: 0.45,
                  },
                  {
                    x: revPt.x + Math.sign(revPt.x - fx || -1) * 1.4,
                    y: zoneDBufY,
                    skipTol: 0.45,
                  },
                ],
              ]
            : (Math.abs(revPt.x - fx) > 0.1
              ? [[{ x: revPt.x, y: zoneDBufY, skipTol: 0.45 }], [{ x: fx, y: zoneDBufY, skipTol: 0.45 }]]
              : [[{ x: fx, y: zoneDBufY, skipTol: 0.45 }]]);
          if (enteringAisleFromOutside) {
            const stepY = Math.abs(targetAisleY - fy) > 2.5 ? (targetAisleY > fy ? 2.2 : -2.2) : 0;
            const standAisleSeqs = isZoneDStandStart
              ? bufPts.flatMap((startBuf) => [
                [revPt, ...startBuf, ...buildAisleEntrySuffix("east", startBuf[startBuf.length - 1].x, zoneDBufY)],
                [revPt, ...startBuf, ...buildAisleEntrySuffix("west", startBuf[startBuf.length - 1].x, zoneDBufY)],
                [revPt, ...startBuf, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, zoneDBufY)],
                [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, zoneDBufY)],
              ])
              : [
                ...(stepY !== 0 ? [
                  [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 0.85 }, ...buildAisleEntrySuffix("east", eastX, revPt.y + stepY)],
                  [revPt, { x: westX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 0.85 }, ...buildAisleEntrySuffix("west", westX, revPt.y + stepY)],
                ] : []),
                [revPt, ...buildAisleEntrySuffix("east", revPt.x, revPt.y)],
                [revPt, ...buildAisleEntrySuffix("west", revPt.x, revPt.y)],
                [revPt, { x: eastX, y: revPt.y, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, revPt.y)],
                [revPt, { x: westX, y: revPt.y, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, revPt.y)],
              ];
            for (const seq of standAisleSeqs) {
              if (recordStandSeq(seq)) foundForRevPt = true;
            }
          } else if (isZoneDStandTarget) {
            const stepY = Math.abs(ty - fy) > 2.5 ? (ty > fy ? 1.8 : -1.8) : 0;
            const zSpineSeqs = [
              ...(isZoneDStandStart
                ? bufPts.map((startBuf) => [revPt, ...startBuf, zoneDBufTarget])
                : []),
              ...(stepY !== 0 && !isZoneDStandStart ? [
                [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...eastTargetSeq],
                [revPt, { x: westX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...westTargetSeq],
              ] : []),
              [revPt, ...eastTargetSeq],
              [revPt, ...westTargetSeq],
            ];
            for (const spinePt of zSpineSeqs) {
              if (recordStandSeq(spinePt)) foundForRevPt = true;
            }
          } else if (isZoneDStandStart) {
            const zoneANorthY = (ty > oy + 38.0 && needCloseTargetAlign && closeTargetObs?.kind === "container" && ty > closeTargetObs.y1)
              ? Math.max(oy + 40.5, ty + 1.95)
              : oy + 40.5;
            let bufHitForRevPt = false;
            for (const startBuf of bufPts) {
              let thisBufHit = false;
              for (const spinePt of [
                [revPt, ...startBuf, { x: tx, y: zoneDBufY, skipTol: 0.45 }],
                [revPt, ...startBuf, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: ty, skipTol: 0.45 }],
                [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
                ...(ty > oy + 38.0 && !(needCloseTargetAlign && closeTargetObs?.kind === "container" && ty <= closeTargetObs.y1) ? [
                  ...(Math.abs(tx - westX) <= 4.5 ? [[revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneANorthY, skipTol: 0.45 }]] : []),
                  [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }],
                  [revPt, ...startBuf, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }],
                  [revPt, ...startBuf, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: zoneANorthY, skipTol: 0.45 }, { x: tx, y: zoneANorthY, skipTol: 0.45 }],
                ] : []),
                ...(ty >= northY - 3.5 && ty <= northY ? [
                  [revPt, ...startBuf, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: northY, skipTol: 0.45 }, ...(tx < eastX - 6.0 ? [{ x: Math.min(eastX - 2.0, tx + 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }] : [])],
                  [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }, ...(tx > westX + 6.0 ? [{ x: Math.max(westX + 2.0, tx - 6.5), y: northY, skipTol: 0.35, speedLimit: 1.0 }] : [])],
                ] : []),
                ...(ty >= southY && ty <= southY + 3.5 ? [
                  [revPt, ...startBuf, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, ...(tx < eastX - 6.0 ? [{ x: Math.min(eastX - 2.0, tx + 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }] : [])],
                  [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...(tx > westX + 6.0 ? [{ x: Math.max(westX + 2.0, tx - 6.5), y: southY, skipTol: 0.35, speedLimit: 1.0 }] : [])],
                ] : []),
                [revPt, ...startBuf, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? [
                  [revPt, ...startBuf, { x: Math.max(tx + 1.4, ox + 17.5), y: zoneDBufY, skipTol: 0.45 }, ...(ty - 4.8 >= southY + 0.5 ? [{ x: Math.max(tx + 1.4, ox + 17.5), y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }] : []), { x: Math.max(tx + 1.4, ox + 17.5), y: ty, skipTol: 0.45 }],
                ] : []),
                ...(hasRackBounds && tx > rackMaxX && tx < eastX && ty > southY && ty < northY ? [
                  [revPt, ...startBuf, ...westTargetSeq],
                  [revPt, ...startBuf, ...eastTargetSeq],
                ] : []),
                ...(ty < oy - 23.5 ? [
                  ...(isSouthOfChargers ? [
                    [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westZoneDTail],
                    [revPt, ...startBuf, ...eastZoneDTail],
                  ] : [
                    [revPt, ...startBuf, ...westZoneDTail],
                    [revPt, ...startBuf, ...eastZoneDTail],
                    [revPt, ...startBuf, { x: westX, y: zoneDBufY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }],
                    [revPt, ...startBuf, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }],
                  ]),
                ] : []),
              ]) {
                if (recordStandSeq(spinePt)) {
                  thisBufHit = true;
                  bufHitForRevPt = true;
                  foundForRevPt = true;
                }
              }
              if (thisBufHit && bufHitForRevPt) break;
            }
            if (revPt.y < fy - 0.15) {
              const southEscPts = [
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq],
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDBufY, skipTol: 0.45 }, ...westTargetSeq],
                ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? [
                  [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                  [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: zoneDHwyY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: ty, skipTol: 0.45 }],
                ] : []),
              ];
              for (const sSeq of southEscPts) {
                if (recordStandSeq(sSeq)) foundForRevPt = true;
              }
            }
          } else if (isZoneAPadApproachTarget) {
            const stepY = Math.abs(crossAisleY - fy) > 2.5 ? (crossAisleY > fy ? 1.8 : -1.8) : 0;
            for (const spinePt of [
              ...(stepY !== 0 ? [
                [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...eastTargetSeq],
                [revPt, { x: westX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...westTargetSeq],
              ] : []),
              [revPt, ...eastTargetSeq],
              [revPt, ...westTargetSeq],
            ]) {
              if (recordStandSeq(spinePt)) foundForRevPt = true;
            }
          } else if (isZoneCStandTarget) {
            const stepY = Math.abs(ty - fy) > 2.5 ? (ty > fy ? 1.8 : -1.8) : 0;
            for (const spinePt of [
              ...(stepY !== 0 ? [
                [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.35, speedLimit: 1.2 }, ...eastTargetSeq],
              ] : []),
              [revPt, ...eastTargetSeq],
              [revPt, ...westTargetSeq],
            ]) {
              if (recordStandSeq(spinePt)) foundForRevPt = true;
            }
          } else if (isZoneDTarget) {
            const stepY = Math.abs(zoneDBufY - fy) > 2.5 ? (zoneDBufY > fy ? 1.8 : -1.8) : 0;
            for (const spinePt of [
              ...(fx > ox + 14.2 ? [
                [revPt, { x: eastBypassX, y: revPt.y, skipTol: 0.45 }, ...eastTargetSeq.slice(1)],
                [revPt, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: tx, y: zoneDHwyY, skipTol: 0.45 }],
              ] : []),
              ...(stepY !== 0 ? [
                [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...eastTargetSeq],
                [revPt, { x: westX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, ...westTargetSeq],
              ] : []),
              [revPt, ...eastTargetSeq],
              [revPt, ...westTargetSeq],
              [revPt, { x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...westTargetSeq],
              [revPt, { x: eastX, y: northWestTurnY, skipTol: 0.45 }, { x: westX, y: northWestTurnY, skipTol: 0.45, speedLimit: 1.5 }, ...westTargetSeq],
            ]) {
              if (recordStandSeq(spinePt)) foundForRevPt = true;
            }
          } else {
            const stepY = Math.abs(ty - fy) > 2.5 ? (ty > fy ? 1.8 : -1.8) : 0;
            for (const spinePt of [
              ...(fy < oy - 24.5 ? [
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
                [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                [revPt, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
                [revPt, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? [
                  [revPt, { x: revPt.x, y: zoneDHwyY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: zoneDHwyY, skipTol: 0.45 }, { x: Math.max(tx + 1.4, ox + 17.5), y: ty, skipTol: 0.45 }],
                ] : []),
              ] : []),
              ...(fHy < -0.25 && fx > ox + 8.0 ? [
                [revPt, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 }, { x: eastBypassX, y: ty, skipTol: 0.45 }],
                [revPt, { x: eastX, y: southY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, { x: westX, y: ty, skipTol: 0.45 }],
              ] : []),
              ...(ty > oy + 24.0 ? [
                [revPt, { x: eastX, y: revPt.y, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.45 }, { x: tx, y: crossAisleY, skipTol: 0.45 }],
                [revPt, { x: eastX, y: revPt.y, skipTol: 0.45 }, { x: eastX, y: crossAisleY, skipTol: 0.45 }, { x: eastBypassX, y: crossAisleY, skipTol: 0.45 }, { x: eastBypassX, y: oy + 40.5, skipTol: 0.45 }, { x: tx, y: oy + 40.5, skipTol: 0.45 }],
                [revPt, { x: eastX, y: crossAisleY, skipTol: 0.45 }, { x: tx, y: crossAisleY, skipTol: 0.45 }],
                [revPt, { x: eastX, y: crossAisleY, skipTol: 0.45 }, { x: eastBypassX, y: crossAisleY, skipTol: 0.45 }, { x: eastBypassX, y: oy + 40.5, skipTol: 0.45 }, { x: tx, y: oy + 40.5, skipTol: 0.45 }],
                [revPt, { x: eastX, y: northY, skipTol: 0.45 }, { x: westX, y: northY, skipTol: 0.45 }, { x: westX, y: crossAisleY, skipTol: 0.45 }, { x: tx, y: crossAisleY, skipTol: 0.45 }],
              ] : []),
              ...(stepY !== 0 ? [
                [revPt, { x: eastX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, { x: eastX, y: ty, skipTol: 0.45 }],
                [revPt, { x: westX, y: revPt.y + stepY, skipTol: 0.45, speedLimit: 1.2 }, { x: westX, y: ty, skipTol: 0.45 }],
              ] : []),
              ...(tx >= ox + 13.4 && ty >= oy - 13.0 && ty <= oy + 7.5 && !isZoneCStandTarget ? (() => {
                const eastApronEx = Math.max(tx + 1.4, ox + 17.5);
                const eastApronSeqs = [];
                for (const ex of [eastBypassX, eastApronEx]) {
                  if (ty - 4.8 >= southY + 0.5) {
                    eastApronSeqs.push(
                      [revPt, { x: ex, y: revPt.y, skipTol: 0.45 }, { x: ex, y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }],
                      [revPt, { x: ex, y: zoneDBufY, skipTol: 0.45 }, { x: ex, y: ty - 4.8, skipTol: 0.35, speedLimit: 1.25 }],
                    );
                  }
                  if (ty + 4.8 <= northY - 0.5) {
                    eastApronSeqs.push(
                      [revPt, { x: ex, y: revPt.y, skipTol: 0.45 }, { x: ex, y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }],
                      [revPt, { x: ex, y: zoneDBufY, skipTol: 0.45 }, { x: ex, y: ty + 4.8, skipTol: 0.35, speedLimit: 1.25 }],
                    );
                  }
                  eastApronSeqs.push(
                    [revPt, { x: ex, y: revPt.y, skipTol: 0.45 }, { x: ex, y: ty, skipTol: 0.45 }],
                    [revPt, { x: ex, y: zoneDBufY, skipTol: 0.45 }, { x: ex, y: ty, skipTol: 0.45 }],
                  );
                }
                return eastApronSeqs;
              })() : []),
              [revPt, ...eastTargetSeq],
              [revPt, ...westTargetSeq],
              [revPt, { x: eastX, y: ty, skipTol: 0.45 }],
              [revPt, { x: westX, y: ty, skipTol: 0.45 }],
            ]) {
              if (recordStandSeq(spinePt)) foundForRevPt = true;
            }
          }
          if (!revPt._standPivot && !opts._noRescue && (!isZoneDStandStart || !foundForRevPt)) {
            for (const seq of cands) {
              if (recordStandSeq([revPt, ...seq])) foundForRevPt = true;
            }
          }
          if (foundForRevPt && revPt._standPivot) standPivotSuccesses++;
          if (foundForRevPt && isZoneDStandStart && !revPt._standPivot) zoneDRevSuccesses++;
          if (bestShortcut && (opts._noRescue || dot > 0.70 || (!revPt.reverse && !revPt._standPivot && rankedShortcuts.length >= 6) || (isZoneDStandStart && zoneDRevSuccesses >= 3 && rankedShortcuts.length >= 10))) break;
        }
      } else if (needArcCheck && !rackDepartInfo) {
        const [fHx, fHy] = headingForward(opts.heading);
        const isTightOuterRackFlank = hasRackBounds && startMinDist < 1.0 && fx >= rackMinX - 1.5 && fx <= rackMaxX + 1.5 && (fy > rackMaxY || fy < rackMinY);
        const revDists = isSouthOfChargersStart
          ? [1.8, 2.3, 2.8]
          : isTightOuterRackFlank
            ? [2.5, 3.2, 4.0, 4.8, 1.8, 1.2, 0.8]
            : (startMinDist < 0.72
              ? [2.2, 1.8, 2.5, 1.2, 3.2, 0.8]
              : (targetAisleY === null && directTurn > 1.5 && startMinDist < 2.8 && fx < rackMinX - 0.5 && Math.abs(tx - fx) < 2.0 ? [1.2, 1.8, 2.5, 3.2, 0.8] : [0.8, 1.2, 1.8, 2.5, 3.2]));
        for (const revDist of revDists) {
          const revPt = { x: fx - fHx * revDist, y: fy - fHy * revDist, reverse: true, skipTol: 0.35 };
          if (!checkSegClear(fx, fy, revPt.x, revPt.y, true, false)) continue;
          if (!(isSouthOfChargersStart && isSouthOfChargers && !isAlignedSouthCharger)) {
            const revDirect = scoreSeq([revPt]);
            if (revDirect < bestShortcutScore) {
              bestShortcutScore = revDirect;
              bestShortcut = [revPt];
            }
          }
          if (isSouthOfChargersStart && revPt.y <= oy - 41.5) {
            const safeSouthY = revPt.y;
            const wCorridor = [
              revPt,
              { x: westX, y: safeSouthY, skipTol: 0.35, speedLimit: 1.0 },
              { x: westX, y: zoneDHwyY, skipTol: 0.45 },
            ];
            const eCorridor = [
              revPt,
              { x: eastBypassX, y: safeSouthY, skipTol: 0.35, speedLimit: 1.0 },
              { x: eastBypassX, y: zoneDBufY, skipTol: 0.45 },
            ];
            const revCorridors = enteringAisleFromOutside
              ? [
                [...wCorridor, { x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)],
                [...eCorridor, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("east", eastX, southY)],
                [...eCorridor, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: southY, skipTol: 0.45 }, ...buildAisleEntrySuffix("west", westX, southY)],
              ]
              : isZoneAPadApproachTarget
                ? [
                  [...wCorridor, ...westTargetSeq],
                  [...wCorridor, { x: westX, y: northY, skipTol: 0.45 }, ...westTargetSeq],
                  [...eCorridor, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq],
                  [...eCorridor, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...westTargetSeq],
                ]
                : isZoneDStandTarget
                  ? [
                    [...wCorridor, ...westTargetSeq],
                    [...eCorridor, zoneDBufTarget],
                  ]
                  : isZoneCStandTarget
                    ? [
                      [...wCorridor, { x: westX, y: southY, skipTol: 0.45 }, { x: eastX, y: southY, skipTol: 0.35, speedLimit: 1.35 }, ...eastTargetSeq],
                      [...wCorridor, ...westTargetSeq],
                      [...eCorridor, { x: eastX, y: zoneDBufY, skipTol: 0.45 }, ...eastTargetSeq],
                    ]
                  : isSouthOfChargers
                    ? [
                      [...wCorridor, ...westZoneDTail],
                      [...eCorridor, ...eastZoneDTail.slice(2)],
                      [...eCorridor, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
                    ]
                    : [
                      ...(ty >= oy - 37.1 && ty <= oy - 36.75 && Math.abs(tx - ox) <= 18.0 ? [
                        [...wCorridor, ...westZoneDTail],
                        [...eCorridor, ...eastZoneDTail.slice(2)],
                        [...eCorridor, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, ...westZoneDTail],
                      ] : []),
                      [...wCorridor, { x: westX, y: ty }],
                      [...wCorridor, { x: westX, y: northY }, { x: tx, y: northY }],
                      [...eCorridor, { x: eastX, y: zoneDBufY }, { x: eastX, y: ty }],
                      [...eCorridor, { x: eastBypassX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: zoneDHwyY, skipTol: 0.45 }, { x: westX, y: ty }],
                    ];
            for (const rc of revCorridors) {
              const sc = scoreSeq(rc);
              if (sc < Infinity) rankedShortcuts.push({ seq: rc, score: sc });
              if (sc < bestShortcutScore) {
                bestShortcutScore = sc;
                bestShortcut = rc;
              }
            }
          }
          if (!isSouthOfChargersStart) {
            for (const seq of cands) {
              const sc = scoreSeq([revPt, ...seq]);
              if (sc < Infinity) rankedShortcuts.push({ seq: [revPt, ...seq], score: sc });
              if (sc < bestShortcutScore) {
                bestShortcutScore = sc;
                bestShortcut = [revPt, ...seq];
              }
            }
          }
          if (bestShortcut && rankedShortcuts.length >= 6 && (startMinDist >= 0.72 || revDist >= 2.4)) break;
        }
        if (Array.isArray(opts.extraObstacles) && opts.extraObstacles.length > 0) {
          for (const fwdDist of [1.2, 1.8, 2.5]) {
            const fwdPt = { x: fx + fHx * fwdDist, y: fy + fHy * fwdDist, skipTol: 0.35 };
            if (!checkSegClear(fx, fy, fwdPt.x, fwdPt.y, true, false)) continue;
            const fwdSc = scoreSeq([fwdPt]);
            if (fwdSc < Infinity) rankedShortcuts.push({ seq: [fwdPt], score: fwdSc });
            if (fwdSc < bestShortcutScore) {
              bestShortcutScore = fwdSc;
              bestShortcut = [fwdPt];
            }
          }
        }
      }
    }

    if (!layout?.graph?.nodes?.length) {
      return [{ x: tx, y: ty }];
    }

    const modeNodes = new Map();
    const adj = new Map();
    for (const n of layout.graph.nodes) {
      if (Array.isArray(n.allowedModes) && n.allowedModes.includes(mode)) {
        modeNodes.set(n.id, n);
        adj.set(n.id, []);
      }
    }
    for (const e of layout.graph.edges) {
      if (!Array.isArray(e.allowedModes) || !e.allowedModes.includes(mode)) continue;
      if (!modeNodes.has(e.from) || !modeNodes.has(e.to)) continue;
      adj.get(e.from).push({ to: e.to, len: e.lengthM, laneWidthM: e.laneWidthM });
      adj.get(e.to).push({ to: e.from, len: e.lengthM, laneWidthM: e.laneWidthM });
    }

    let startId = null;
    let startBest = Infinity;
    let endId = null;
    let endBest = Infinity;
    const isZoneCStandStart =
      mode === "agf" &&
      opts.ignoreStandObstacles !== true &&
      stands.size >= 6 &&
      fx >= ox + 10.5 &&
      fx <= ox + 13.5 &&
      fy >= oy - 11.5 &&
      fy <= oy + 5.5;
    const skipAisleStart =
      mode === "agf" &&
      !enteringAisleFromOutside &&
      hasRackBounds &&
      (fx < rackMinX - 0.5 || fx > rackMaxX + 0.5);
    const skipAisleEnd =
      mode === "agf" &&
      !enteringAisleFromOutside &&
      hasRackBounds &&
      (tx < rackMinX - 0.5 || tx > rackMaxX + 0.5);
    for (const n of modeNodes.values()) {
      const ds = Math.hypot(n.x - fx, n.y - fy);
      const de = Math.hypot(n.x - tx, n.y - ty);
      const bandOkStart = checkZoneDBandSeg(fx, fy, n.x, n.y);
      const bandOkEnd = checkZoneDBandSeg(n.x, n.y, tx, ty);
      const clearStart = pathIsClear(fx, fy, n.x, n.y, obstacles, 0.55) && bandOkStart;
      const clearEnd = pathIsClear(n.x, n.y, tx, ty, obstacles, 0.55) && bandOkEnd;
      const skipAmrStart =
        mode === "amr" &&
        (n.kind === "charger" || (n.kind === "stand_amr" && ds > 0.55));
      const skipAmrEnd =
        mode === "amr" &&
        (n.kind === "charger" || (n.kind === "stand_amr" && de > 0.55));
      const skipStartStand =
        mode === "agf" &&
        n.kind === "stand_agf" &&
        ((n.zone === "zoneD" && !isZoneDStandStart) || (n.zone === "zoneC" && !isZoneCStandStart));
      const skipEndStand =
        mode === "agf" &&
        n.kind === "stand_agf" &&
        ((n.zone === "zoneD" && !isZoneDStandTarget) || (n.zone === "zoneC" && !isZoneCStandTarget));
      if (!skipAmrStart && !skipStartStand && !(skipAisleStart && n.kind === "aisle")) {
        const scoreStart = ds + (clearStart ? 0 : bandOkStart ? 80 : 500);
        if (scoreStart < startBest) {
          startBest = scoreStart;
          startId = n.id;
        }
      }
      if (!skipAmrEnd && !skipEndStand && !(skipAisleEnd && n.kind === "aisle")) {
        const scoreEnd = de + (clearEnd ? 0 : bandOkEnd ? 80 : 500);
        if (scoreEnd < endBest) {
          endBest = scoreEnd;
          endId = n.id;
        }
      }
    }

    if (!startId || !endId) return [{ x: tx, y: ty }];

    const dist = new Map();
    const prev = new Map();
    const unvisited = new Set(modeNodes.keys());
    for (const id of unvisited) dist.set(id, Infinity);
    dist.set(startId, 0);

    while (unvisited.size > 0) {
      let u = null;
      let uDist = Infinity;
      for (const id of unvisited) {
        const d = dist.get(id);
        if (d < uDist) {
          uDist = d;
          u = id;
        }
      }
      if (u === null || u === endId || !Number.isFinite(uDist)) break;
      unvisited.delete(u);

      const neighbors = adj.get(u) || [];
      for (let i = 0; i < neighbors.length; i++) {
        const nb = neighbors[i];
        if (!unvisited.has(nb.to)) continue;
        const alt = uDist + nb.len;
        if (alt < dist.get(nb.to)) {
          dist.set(nb.to, alt);
          prev.set(nb.to, u);
        }
      }
    }

    const nodePath = [];
    let cur = endId;
    while (cur) {
      nodePath.unshift(modeNodes.get(cur));
      if (cur === startId) break;
      cur = prev.get(cur);
    }
    if (nodePath.length === 0 || nodePath[0].id !== startId) {
      return [{ x: tx, y: ty }];
    }

    const eastGraphX = ox + 10.0;
    const isAisleEntryNode = (pt) =>
      enteringAisleFromOutside &&
      Math.abs(pt.y - targetAisleY) < 0.25 &&
      (Math.abs(pt.x - westX) < 0.25 || Math.abs(pt.x - eastX) < 0.25 || Math.abs(pt.x - eastGraphX) < 0.25);
    const isZoneDBufNode = (pt) =>
      ((isZoneDStandTarget && Math.abs(pt.x - tx) < 0.25) ||
        (isZoneDStandStart && Math.abs(pt.x - fx) < 0.25)) &&
      Math.abs(pt.y - zoneDBufY) < 0.25;
    const isZoneAPadCrossNode = (pt) =>
      isZoneAPadApproachTarget &&
      Math.abs(pt.x - tx) < 0.25 &&
      Math.abs(pt.y - crossAisleY) < 0.25;
    const isZoneDHwyNode = (pt) =>
      isZoneDTarget &&
      Math.abs(pt.x - westX) < 0.25 &&
      Math.abs(pt.y - zoneDHwyY) < 0.25;

    const isZoneCStandPreNode = (pt) =>
      isZoneCStandTarget &&
      Math.abs(pt.x - eastX) < 0.25 &&
      Math.abs(pt.y - ty) < 0.25;
    const closeAlignMemo = new Map();
    const tailClear = new Map();
    const applyCloseTargetAlign = (rawIn, alignOpts = null) => {
      const useSweep32 = Boolean(opts._candSweep32 || alignOpts?._candSweep32);
      const route = rawIn.map((w) => ({ ...w }));
      if (needCloseTargetAlign && closeTargetObs && route.length >= 1) {
        const prevIdxMemo = route.length - 2;
        const prevPtMemo = prevIdxMemo >= 0 ? route[prevIdxMemo] : { x: fx, y: fy };
        const prev2Memo = prevIdxMemo >= 1 ? route[prevIdxMemo - 1] : { x: fx, y: fy };
        const dPrev2Memo = Math.hypot(prevPtMemo.x - prev2Memo.x, prevPtMemo.y - prev2Memo.y);
        const tailHMemo = prevIdxMemo >= 0 && dPrev2Memo > 0.05
          ? Math.atan2(prevPtMemo.x - prev2Memo.x, prevPtMemo.y - prev2Memo.y)
          : (Number.isFinite(opts.heading) ? opts.heading : 0);
        const memoKey = `${prevIdxMemo >= 0 ? 1 : 0}|${prevPtMemo.x.toFixed(2)},${prevPtMemo.y.toFixed(2)}|${tailHMemo.toFixed(2)}|${dPrev2Memo >= 4.0 ? 1 : 0}|${useSweep32 ? 1 : 0}|${alignOpts?._altAlign ? 1 : 0}`;
        const excludeTailKeys = alignOpts?._excludeTailKeys || null;
        const allowMemo = !excludeTailKeys && !alignOpts?._forcePullBack;
        if (allowMemo && closeAlignMemo.has(memoKey)) {
          const cached = closeAlignMemo.get(memoKey);
          if (!cached) return route;
          if (cached.adjPrev && prevIdxMemo >= 0) {
            route[prevIdxMemo] = { ...route[prevIdxMemo], ...cached.adjPrev };
          }
          if (cached.insertPts?.length) {
            route.splice(route.length - 1, 0, ...cached.insertPts.map((p) => ({ ...p })));
          }
          if (cached.revFinal) {
            route[route.length - 1] = { ...route[route.length - 1], reverse: true };
          }
          return route;
        }
        let cx = clamp(tx, closeTargetObs.x0, closeTargetObs.x1);
        let cy = clamp(ty, closeTargetObs.y0, closeTargetObs.y1);
        if (closeTargetObs.obb) {
          const o = closeTargetObs.obb;
          const lp = worldToLocalPoint(tx, ty, o.cx, o.cy, o.heading);
          const lx = clamp(lp.x, -o.halfW, o.halfW);
          const ly = clamp(lp.y, -o.halfL, o.halfL);
          const [wx, wy] = localToWorld2D(lx, ly, o.cx, o.cy, o.heading);
          cx = wx;
          cy = wy;
        }
        const dClose = Math.hypot(tx - cx, ty - cy);
        if (dClose > 1e-4) {
          const nx = (tx - cx) / dClose;
          const ny = (ty - cy) / dClose;
          const prevIdx = route.length - 2;
          const prevPt = prevIdx >= 0 ? route[prevIdx] : { x: fx, y: fy };
          const incomingH = Math.atan2(tx - prevPt.x, ty - prevPt.y);
          const reqTargetH = Number.isFinite(opts.targetHeading) ? wrapHeading(opts.targetHeading) : null;
          const rawCandHeadings = reqTargetH !== null
            ? [
              reqTargetH,
              Math.atan2(-ny, nx),
              Math.atan2(ny, -nx),
              0,
              Math.PI * 0.5,
              Math.PI,
              -Math.PI * 0.5,
            ]
            : [
              Math.atan2(-ny, nx),
              Math.atan2(ny, -nx),
              0,
              Math.PI * 0.5,
              Math.PI,
              -Math.PI * 0.5,
            ];
          if (dClose >= 1.38) rawCandHeadings.push(Math.atan2(-nx, -ny));
          const arrivalCheckPts = [
            ...AGF_HULL_CORNERS,
            [-0.57, -0.90], [0.57, -0.90],
            [-0.45, 0.72], [0.45, 0.72],
            [0, -1.93], [0, 1.30],
          ];
          const isArrivalPoseClear = (hTest) => {
            for (let ci = 0; ci < arrivalCheckPts.length; ci++) {
              const [lx, ly] = arrivalCheckPts[ci];
              const [wx, wy] = localToWorld2D(lx, ly, tx, ty, hTest);
              const cTol = dClose < 0.65 ? 0.002 : (dClose < 0.72 ? 0.010 : 0.02);
              if (minDistanceToObstacles(wx, wy, obstacles) <= cTol) return false;
            }
            if (!isAgfPoseObbClear(tx, ty, hTest, obstacles, 0.002, null, opts.carriedWcid ?? 0, AGF_CARRIED_TRANSIT_FORK_Z)) return false;
            return true;
          };
          let candHeadings = (reqTargetH !== null && isArrivalPoseClear(reqTargetH) && !useSweep32)
            ? [reqTargetH]
            : rawCandHeadings.filter(isArrivalPoseClear);
          if (candHeadings.length === 0) {
            candHeadings = [Math.PI * 0.25, -Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75].filter(isArrivalPoseClear);
          }
          if ((candHeadings.length === 0 || useSweep32) && dClose < 0.85) {
            for (let ai = 0; ai < 32; ai++) {
              const ah = -Math.PI + (ai / 32) * Math.PI * 2;
              if (isArrivalPoseClear(ah) && !candHeadings.some((h0) => Math.abs(wrapPi(h0 - ah)) < 0.15)) {
                candHeadings.push(ah);
              }
            }
          } else if (dClose < 0.72) {
            for (let ai = 0; ai < 32; ai++) {
              const ah = -Math.PI + (ai / 32) * Math.PI * 2;
              if (isArrivalPoseClear(ah) && !candHeadings.some((h0) => Math.abs(wrapPi(h0 - ah)) < 0.35)) {
                candHeadings.push(ah);
              }
            }
          }
          if (dClose < 0.85) {
            const basePar = [Math.atan2(-ny, nx), Math.atan2(ny, -nx)];
            for (const hb of basePar) {
              for (const dAng of [-0.09, 0.09, -0.14, 0.14]) {
                const ah = wrapPi(hb + dAng);
                if (isArrivalPoseClear(ah) && !candHeadings.some((h0) => Math.abs(wrapPi(h0 - ah)) < 0.05)) {
                  candHeadings.push(ah);
                }
              }
            }
          }
          const noClearArrivalHeading = candHeadings.length === 0;
          if (noClearArrivalHeading && dClose >= 0.572) candHeadings = rawCandHeadings;
          const preMinPad = Math.min(0.72, Math.max(0.43, Math.min(AGF_SPECS.hullRadiusM - 0.01, dClose * 0.82)));
          const segTargetPad = dClose < 1.30 ? Math.min(pad, Math.max(0.32, dClose * 0.64)) : pad;
          const closeSegClear = (ax, ay, bx, by) => {
            if (!checkZoneDBandSeg(ax, ay, bx, by)) return false;
            if (pathIsClear(ax, ay, bx, by, obstacles, pad)) return true;
            if (dClose >= 1.30) return false;
            if (!pathIsClear(ax, ay, bx, by, obstacles, segTargetPad)) return false;
            const bothLocal = Math.hypot(ax - tx, ay - ty) <= 4.5 && Math.hypot(bx - tx, by - ty) <= 4.5;
            for (let i = 0; i < obstacles.length; i++) {
              const ob = obstacles[i];
              if (!ob) continue;
              const dOb = pointToObstacleDist(tx, ty, ob);
              const obPad = dOb < 1.30
                ? Math.min(pad, Math.max(0.32, dOb * 0.64, segTargetPad))
                : (bothLocal ? Math.min(pad, Math.max(0.58, dClose * 0.90)) : pad);
              if (segmentIntersectsObstacle2D(ax, ay, bx, by, ob, obPad)) return false;
            }
            return true;
          };
          const preCands = [];
          if (ty < oy - 20.2 && ty > oy - 24.6 && tx >= ox - 18.0 && tx <= ox + 18.0 && isArrivalPoseClear(Math.PI)) {
            preCands.push({ preX: tx, preY: Math.max(ty + 1.50, oy - 20.65), hSafe: Math.PI, penalty: -2.0 });
            preCands.push({ preX: tx, preY: Math.max(ty + 1.50, oy - 20.35), hSafe: Math.PI, penalty: -1.5 });
            preCands.push({ preX: tx, preY: zoneDBufY, hSafe: Math.PI, penalty: -1.0 });
          }
          const hasParallelClear = dClose < 0.72 && (isArrivalPoseClear(Math.atan2(-ny, nx)) || isArrivalPoseClear(Math.atan2(ny, -nx)));
          const preDistsClose = reqTargetH !== null ? [1.85, 1.40, 1.05, 0.75] : [1.85, 1.40, 1.05];
          for (const preDist of preDistsClose) {
            for (const hSafe of candHeadings) {
              const parDot = hasParallelClear ? Math.abs(Math.sin(hSafe) * nx + Math.cos(hSafe) * ny) : 0;
              const parPen = parDot > 0.10 ? parDot * 3.0 : 0;
              preCands.push({
                preX: tx - Math.sin(hSafe) * preDist,
                preY: ty - Math.cos(hSafe) * preDist,
                hSafe,
                penalty: (preDist < 1.3 ? (dClose < 0.85 ? 0.5 : 2.5) : (preDist < 1.8 ? 0.2 : 0)) + parPen,
              });
              if (dClose < 0.90 && preDist <= 1.45 && dClose >= 0.635) {
                preCands.push({
                  preX: tx - Math.sin(hSafe) * preDist + nx * 0.08,
                  preY: ty - Math.cos(hSafe) * preDist + ny * 0.08,
                  hSafe,
                  penalty: (preDist < 1.3 ? 2.5 : 0.5) + 0.2,
                  nudgeSlow: true,
                });
              } else if (dClose < 0.635 && preDist === 1.85 && parDot <= 0.10) {
                const isCloseStandOut = closeTargetObs.kind === "stand";
                preCands.push({
                  preX: tx - Math.sin(hSafe) * preDist + nx * (isCloseStandOut ? 0.03 : 0.05),
                  preY: ty - Math.cos(hSafe) * preDist + ny * (isCloseStandOut ? 0.03 : 0.05),
                  hSafe,
                  penalty: (isCloseStandOut ? 0.05 : 1.5) + parPen,
                  outNudge: isCloseStandOut ? 0.06 : 0.05,
                });
              }
            }
          }
          if (reqTargetH !== null && isArrivalPoseClear(reqTargetH)) {
            for (const preDist of [1.85, 1.40, 1.05]) {
              preCands.push({
                preX: tx + Math.sin(reqTargetH) * preDist,
                preY: ty + Math.cos(reqTargetH) * preDist,
                hSafe: reqTargetH,
                penalty: 1.8,
                revFinal: true,
              });
            }
          }
          const validPres = [];
          const seenPreKey = new Set();
          for (const { preX, preY, hSafe, penalty, nudgeSlow, outNudge, revFinal } of preCands) {
            if (minDistanceToObstacles(preX, preY, obstacles) < preMinPad) continue;
            const segToTargetOk = dClose < 1.30
              ? closeSegClear(preX, preY, tx, ty)
              : checkSegClear(preX, preY, tx, ty, false, true);
            if (!segToTargetOk) continue;
            const dPrevToPre = Math.hypot(preX - prevPt.x, preY - prevPt.y);
            const entryInH = dPrevToPre > 0.10
              ? Math.atan2(preX - prevPt.x, preY - prevPt.y)
              : (Number.isFinite(opts.heading) ? opts.heading : incomingH);
            const turnDelta = Math.abs(wrapPi(hSafe - entryInH));
            const leadSeqs = [];
            if (!revFinal && (turnDelta > 0.30 || dPrevToPre > 3.5 || dClose < 1.0)) {
              const leadDists = dClose < 1.0 ? [1.20, 2.20, 3.60] : [1.65, 3.40, 5.40];
              for (const ld of leadDists) {
                const lx = preX - Math.sin(hSafe) * ld;
                const ly = preY - Math.cos(hSafe) * ld;
                if (minDistanceToObstacles(lx, ly, obstacles) >= preMinPad && closeSegClear(lx, ly, preX, preY)) {
                  leadSeqs.push([{
                    x: lx,
                    y: ly,
                    skipTol: dClose < 1.0 ? 0.20 : 0.30,
                    speedLimit: dClose < 1.0 ? 0.70 : 1.0,
                  }]);
                  if (
                    ty < oy - 20.2 && ty > oy - 24.6 && tx >= ox - 18.0 && tx <= ox + 18.0 &&
                    Math.abs(Math.sin(hSafe)) > 0.7 && Math.abs(lx - tx) >= 2.0 &&
                    minDistanceToObstacles(lx, zoneDBufY, obstacles) >= 0.72 &&
                    closeSegClear(lx, zoneDBufY, lx, ly)
                  ) {
                    leadSeqs.push([
                      { x: lx, y: zoneDBufY, skipTol: 0.25, speedLimit: 0.85 },
                      { x: lx, y: ly, skipTol: dClose < 1.0 ? 0.20 : 0.30, speedLimit: dClose < 1.0 ? 0.70 : 0.85 },
                    ]);
                  }
                }
                if (dClose < 1.0) {
                  for (const lat of [0.65, 1.35]) {
                    const oxL = lx + nx * lat;
                    const oyL = ly + ny * lat;
                    if (minDistanceToObstacles(oxL, oyL, obstacles) >= 0.72 && closeSegClear(oxL, oyL, preX, preY)) {
                      leadSeqs.push([{ x: oxL, y: oyL, skipTol: 0.20, speedLimit: 0.70 }]);
                    }
                  }
                }
              }
              if (ty < oy - 20.2 && ty > oy - 24.6 && tx >= ox - 18.0 && tx <= ox + 18.0 && Math.abs(wrapPi(hSafe - Math.PI)) < 0.15) {
                const lxZ = tx;
                const lyZ = Math.max(preY + 1.0, oy - 19.60);
                if (minDistanceToObstacles(lxZ, lyZ, obstacles) >= 0.72 && closeSegClear(lxZ, lyZ, preX, preY)) {
                  leadSeqs.push([{ x: lxZ, y: lyZ, skipTol: 0.16, speedLimit: 0.55, _zoneDStandLead: true }]);
                  if (minDistanceToObstacles(lxZ, zoneDBufY, obstacles) >= 0.72 && closeSegClear(lxZ, zoneDBufY, lxZ, lyZ)) {
                    leadSeqs.push([
                      { x: lxZ, y: zoneDBufY, skipTol: 0.14, speedLimit: 0.60 },
                      { x: lxZ, y: lyZ, skipTol: 0.16, speedLimit: 0.55 },
                    ]);
                  }
                  if (minDistanceToObstacles(lxZ, zoneDBufY + 2.0, obstacles) >= 0.72 && closeSegClear(lxZ, zoneDBufY + 2.0, lxZ, lyZ)) {
                    leadSeqs.push([
                      { x: lxZ, y: zoneDBufY + 2.0, skipTol: 0.20, speedLimit: 0.65 },
                      { x: lxZ, y: lyZ, skipTol: 0.16, speedLimit: 0.50 },
                    ]);
                  }
                }
              }
              if (dClose <= 1.65 && !nudgeSlow) {
                const preBack = Math.hypot(preX - tx, preY - ty);
                const fSx = Math.sin(hSafe);
                const fSy = Math.cos(hSafe);
                if (preBack >= 0.9 && preBack <= 1.95) {
                  const ax = tx - fSx * 2.20 + nx * (outNudge || 0);
                  const ay = ty - fSy * 2.20 + ny * (outNudge || 0);
                  if (minDistanceToObstacles(ax, ay, obstacles) >= preMinPad && closeSegClear(ax, ay, preX, preY)) {
                    for (const gLat of [0.0, 0.22, 0.60]) {
                      const gx = tx - fSx * 3.85 + nx * gLat;
                      const gy = ty - fSy * 3.85 + ny * gLat;
                      const gxMinPad = (dClose < 0.65 && gLat === 0.0 && isAgfPoseObbClear(gx, gy, hSafe, obstacles, 0.002, null, opts.carriedWcid ?? 0, AGF_CARRIED_TRANSIT_FORK_Z))
                        ? Math.min(0.66, preMinPad + 0.08)
                        : 0.66;
                      if (minDistanceToObstacles(gx, gy, obstacles) >= gxMinPad && closeSegClear(gx, gy, ax, ay)) {
                        leadSeqs.push([
                          { x: gx, y: gy, skipTol: 0.22, speedLimit: 0.65, _alignedTangent: true },
                          { x: ax, y: ay, skipTol: 0.16, speedLimit: 0.55, _alignedTangent: true },
                        ]);
                      }
                    }
                    for (const [stFwd, stLat, swFwd, swLat] of [
                      [6.2, 2.2, 4.0, 0.45],
                      [5.6, 1.8, 3.6, 0.35],
                      [7.8, 2.5, 4.8, 0.55],
                      [4.8, 1.5, 3.2, 0.25],
                      [2.4, 2.0, 4.3, 0.25],
                      [2.4, 2.0, 4.4, 0.70],
                      [1.0, 2.3, 4.1, 0.45],
                      [0.6, 2.5, 3.9, 1.15],
                      [1.8, 1.5, 3.8, 0.15],
                      [3.1, 0.65, 2.45, 0.12],
                      [3.3, 0.78, 2.6, 0.30],
                      [4.8, 0.75, 3.2, 0.12],
                      [3.8, 0.78, 2.5, 0.20],
                      ...(closeTargetObs?.kind === "stand" ? [[4.8, 1.6, 3.1, 0.15]] : []),
                      [4.8, 0.78, 3.2, 0.18],
                    ]) {
                      const sx2 = tx - fSx * stFwd + nx * stLat;
                      const sy2 = ty - fSy * stFwd + ny * stLat;
                      const wx2 = tx - fSx * swFwd + nx * swLat;
                      const wy2 = ty - fSy * swFwd + ny * swLat;
                      if (
                        minDistanceToObstacles(sx2, sy2, obstacles) >= 0.72 &&
                        minDistanceToObstacles(wx2, wy2, obstacles) >= 0.66 &&
                        closeSegClear(sx2, sy2, wx2, wy2) &&
                        closeSegClear(wx2, wy2, ax, ay)
                      ) {
                        leadSeqs.push([
                          { x: sx2, y: sy2, skipTol: 0.30, speedLimit: 0.85, _alignedTangent: true },
                          { x: wx2, y: wy2, skipTol: 0.22, speedLimit: 0.65, _alignedTangent: true },
                          { x: ax, y: ay, skipTol: 0.16, speedLimit: 0.55, _alignedTangent: true },
                        ]);
                      }
                    }
                    const isCornerYTurn = prevIdx >= 0 && dClose < 0.65 && dPrevToPre < 16.0 && Math.abs(wrapPi(hSafe - tailHMemo)) > 0.75;
                    if ((dPrevToPre < 10.5 && turnDelta > 0.75 && prevIdx < 0) || isCornerYTurn) {
                      for (const [fArm, fOut] of (isCornerYTurn ? [[11.0, 3.6], [7.2, 2.8]] : [
                        [5.8, 2.6],
                        [7.2, 2.8],
                        [11.0, 3.6],
                        [9.0, 3.8],
                      ])) {
                        const pxF = tx - fSx * fArm + nx * fOut;
                        const pyF = ty - fSy * fArm + ny * fOut;
                        const gxF = tx - fSx * 3.85 + nx * 0.22;
                        const gyF = ty - fSy * 3.85 + ny * 0.22;
                        if (
                          minDistanceToObstacles(pxF, pyF, obstacles) >= 0.75 &&
                          minDistanceToObstacles(gxF, gyF, obstacles) >= 0.72 &&
                          pathIsClear(prevPt.x, prevPt.y, pxF, pyF, obstacles, pad) &&
                          pathIsClear(pxF, pyF, gxF, gyF, obstacles, pad) &&
                          closeSegClear(gxF, gyF, ax, ay)
                        ) {
                          leadSeqs.push([
                            { x: pxF, y: pyF, skipTol: 0.45, speedLimit: 1.25, ...(!isCornerYTurn ? { _alignedTangent: true, _yTurn: true } : {}) },
                            { x: gxF, y: gyF, skipTol: 0.22, speedLimit: 0.65, ...(!isCornerYTurn ? { _alignedTangent: true } : {}) },
                            { x: ax, y: ay, skipTol: 0.16, speedLimit: 0.55, ...(!isCornerYTurn ? { _alignedTangent: true } : {}) },
                          ]);
                        }
                      }
                    }
                  }
                }
              }
              if (dClose <= 1.65 && turnDelta > 0.45) {
                const preBack = Math.hypot(preX - tx, preY - ty);
                for (const standLat of [2.10, 1.45, 0.95]) {
                  const sx1 = preX - Math.sin(hSafe) * 2.9 + nx * standLat;
                  const sy1 = preY - Math.cos(hSafe) * 2.9 + ny * standLat;
                  const lx1 = preX - Math.sin(hSafe) * 1.35 + nx * 0.14;
                  const ly1 = preY - Math.cos(hSafe) * 1.35 + ny * 0.14;
                  if (
                    preBack >= 0.9 &&
                    minDistanceToObstacles(sx1, sy1, obstacles) >= 0.72 &&
                    minDistanceToObstacles(lx1, ly1, obstacles) >= preMinPad &&
                    closeSegClear(sx1, sy1, lx1, ly1) &&
                    closeSegClear(lx1, ly1, preX, preY)
                  ) {
                    leadSeqs.push([
                      { x: sx1, y: sy1, skipTol: 0.30, speedLimit: 0.85 },
                      { x: lx1, y: ly1, skipTol: 0.20, speedLimit: 0.65 },
                    ]);
                  }
                }
              }
            }
            leadSeqs.push([]);
            for (const leadList of leadSeqs) {
              const entryPt = leadList.length > 0 ? leadList[0] : { x: preX, y: preY };
              const prevClear = closeSegClear(prevPt.x, prevPt.y, entryPt.x, entryPt.y);
              const chargerSouthDivePenalty =
                closeTargetObs.kind === "charger" && ty >= closeTargetObs.y1 && (preY < ty - 0.10 || leadList.some((lp) => lp.y < ty - 0.10))
                  ? 20
                  : 0;
              const noLeadPenalty = (leadList.length === 0 && turnDelta > 0.45) ? 2.5 : 0;
              const alignedBonus = leadList.some((lp) => lp._alignedTangent) ? (dClose < 0.85 ? -4.0 : -1.2) : 0;
              const twoStageBonus = leadList.length === 2 ? -0.4 : 0;
              const sc = (prevClear ? 0 : 100) + penalty + chargerSouthDivePenalty + noLeadPenalty + twoStageBonus + alignedBonus + turnDelta;
              const pushCand = (skipTol, speedLimit, extraSc) => {
                const key = `${preX.toFixed(2)},${preY.toFixed(2)},${speedLimit},${revFinal ? 1 : 0}|${leadList.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(";")}`;
                if (seenPreKey.has(key)) return;
                seenPreKey.add(key);
                validPres.push({
                  prePt: revFinal
                    ? { x: preX, y: preY, heading: hSafe, _stopAtWaypoint: true, skipTol: 0.16, speedLimit: 0.70 }
                    : { x: preX, y: preY, skipTol, speedLimit },
                  leadList,
                  leadPt: leadList[0] ?? null,
                  hSafe,
                  prevClear,
                  revFinal: Boolean(revFinal),
                  sc: sc + extraSc,
                });
              };
              pushCand(nudgeSlow ? 0.16 : (dClose < 0.85 ? 0.16 : 0.25), nudgeSlow ? 0.55 : (dClose < 0.85 ? 0.60 : 0.85), 0);
              if (dClose < 0.90 && leadList.length !== 1) {
                pushCand(0.12, 0.45, 1.5);
              }
            }
          }
          validPres.sort((a, b) => a.sc - b.sc);
          if (validPres.length > 8) {
            const byBucket = new Map();
            for (const v of validPres) {
              const bkTag = v.leadList.some((lp) => lp._yTurn) ? "Y" : (v.leadList.some((lp) => lp._alignedTangent) ? "A" : v.leadList.length);
              const bk = `${Math.round(v.hSafe * 2)}_${bkTag}_${v.prevClear ? 1 : 0}`;
              if (!byBucket.has(bk)) byBucket.set(bk, []);
              byBucket.get(bk).push(v);
            }
            const diverse = [];
            if (dClose < 0.85) {
              const topYTurn = validPres.filter((v) => v.prevClear && v.leadList.some((lp) => lp._yTurn)).slice(0, 4);
              for (const v of topYTurn) diverse.push(v);
              const topAligned = validPres.filter((v) => v.prevClear && v.leadList.some((lp) => lp._alignedTangent)).slice(0, 8);
              for (const v of topAligned) diverse.push(v);
            }
            const seenDiv = new Set(diverse);
            let added = true;
            let round = 0;
            while (added) {
              added = false;
              for (const arr of byBucket.values()) {
                if (round < arr.length) {
                  if (!seenDiv.has(arr[round])) {
                    diverse.push(arr[round]);
                    seenDiv.add(arr[round]);
                  }
                  added = true;
                }
              }
              round++;
            }
            validPres.splice(0, validPres.length, ...diverse);
          }
          const targetEndWp = {
            x: tx,
            y: ty,
            ...(Number.isFinite(opts.targetHeading) ? { heading: opts.targetHeading } : {}),
            ...(opts.targetDocking ? { docking: true } : {}),
          };
          const tailMaxStepsFor = (sx, sy, tailWps) => {
            let len = 0;
            let px = sx;
            let py = sy;
            for (const w of tailWps) {
              len += Math.hypot(w.x - px, w.y - py);
              px = w.x;
              py = w.y;
            }
            return Math.min(2200, Math.max(900, Math.ceil(len * 190)));
          };
            const isAgfTailObbClear = (sx, sy, sh, sSpeed, tailWps, maxS) => {
              if (dClose >= 0.85 && !(Number.isFinite(opts.targetHeading) && opts.targetDocking)) return true;
              const tailObsMeta = buildObsMeta(obstacles);
              for (const dtSim of [1 / 60, 1 / 30]) {
                const sim = {
                  agentId: "agf-tail-obb",
                  x: sx, y: sy, heading: sh, speed: sSpeed, steerAngleRad: 0,
                  forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
                  wheelSpinRad: 0, lidarSpinRad: 0,
                  carriedWcid: opts.carriedWcid ?? 0,
                  loaded: Boolean(opts.loaded || opts.carriedWcid),
                };
                let wpIdx = 0;
                const stepsLim = dtSim < 0.025 ? maxS : Math.ceil(maxS * 0.5);
                for (let s = 0; s < stepsLim; s++) {
                  const curTailWp = tailWps[wpIdx];
                  const isStopTailWp = Boolean(curTailWp?._stopAtWaypoint && wpIdx < tailWps.length - 1);
                  const effTailCmd = isStopTailWp
                    ? {
                        targetPose: {
                          x: curTailWp.x,
                          y: curTailWp.y,
                          ...(Number.isFinite(curTailWp.heading) ? { heading: curTailWp.heading } : {}),
                        },
                        reverse: curTailWp.reverse,
                        docking: curTailWp.docking,
                        speedLimit: curTailWp.speedLimit,
                        targetForkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
                      }
                    : { waypoints: tailWps, waypointIndex: wpIdx, targetForkHeightM: AGF_EMPTY_TRANSIT_FORK_Z };
                  advanceAgfProjection(sim, effTailCmd, dtSim, EMPTY_ARC_CTX);
                  if (isStopTailWp) {
                    if (sim.arrived) {
                      sim.speed = 0;
                      wpIdx++;
                    }
                  } else {
                    wpIdx = sim.waypointIndex;
                    while (wpIdx < tailWps.length - 1) {
                      const wp = tailWps[wpIdx];
                      if (wp?._stopAtWaypoint) break;
                      const sk = Number.isFinite(wp?.skipTol) ? wp.skipTol : (wp?.speedLimit ? 0.50 : 1.25);
                      if (wp && withinTarget(wp, sim, sk) && !wp.docking) wpIdx++;
                      else break;
                    }
                  }
                  if (!isAgfPoseObbClear(sim.x, sim.y, sim.heading, obstacles, 0.001, tailObsMeta, sim.carriedWcid, sim.forkHeightM)) return false;
                  if (!isStopTailWp && sim.arrived) break;
                }
              }
              return true;
            };
          // Alternate approaches can revisit the same last few metres.
          // Both passes use this search's fixed obstacles, load and target.
          const canFinish = (x, y, heading, speed, startMin, tail) => {
            let key = `${x},${y},${heading},${speed},${startMin},${dClose}`;
            for (const wp of tail) key += "|" + waypointKey(wp);
            const cached = tailClear.get(key);
            if (cached !== undefined) return cached;
            const maxSteps = tailMaxStepsFor(x, y, tail);
            const clear = isAgfArcClear(
              {
                x, y, heading, speed, steerAngleRad: 0,
                forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
                carriedWcid: opts.carriedWcid ?? 0, loaded: Boolean(opts.loaded || opts.carriedWcid),
              },
              tail, obstacles, AGF_SPECS.hullRadiusM, startMin,
              { maxSteps, speedScales: [1.0], requireArrival: true, endMinDist: dClose },
            ) && isAgfTailObbClear(x, y, heading, speed, tail, maxSteps);
            tailClear.set(key, clear);
            return clear;
          };
          let chosen = null;
          let chosenAdjPrev = null;
          if (validPres.length > 0) {
            const prev2 = prevIdx >= 1 ? route[prevIdx - 1] : { x: fx, y: fy };
            const tailH = prevIdx >= 0 && Math.hypot(prevPt.x - prev2.x, prevPt.y - prev2.y) > 0.05
              ? Math.atan2(prevPt.x - prev2.x, prevPt.y - prev2.y)
              : (Number.isFinite(opts.heading) ? opts.heading : incomingH);
            const tailStartMin = prevIdx < 0
              ? startMinDist
              : Math.min(AGF_SPECS.hullRadiusM, Math.max(0.05, minDistanceToObstacles(prevPt.x, prevPt.y, obstacles) - 0.02));

            const loop1PrevSpeed = prevIdx >= 0 ? (dClose < 1.0 ? 0.95 : 1.25) : 0;
            const isZoneDStandBufTurn = prevIdx >= 0 &&
              ty < oy - 20.2 && ty > oy - 24.6 && tx >= ox - 18.0 && tx <= ox + 18.0 &&
              Math.abs(prevPt.y - zoneDBufY) < 0.25 && Math.abs(prevPt.x - tx) < 0.35 &&
              Math.hypot(prevPt.x - prev2.x, prevPt.y - prev2.y) >= 2.2 &&
              Math.abs(wrapPi(Math.atan2(tx - prevPt.x, ty - prevPt.y) - tailH)) > 0.45;
            if (isZoneDStandBufTurn) {
              const bufTurnX = tx + Math.sign(prev2.x - prevPt.x) * 1.10;
              if (minDistanceToObstacles(bufTurnX, zoneDBufY, obstacles) >= 0.72 && pathIsClear(prev2.x, prev2.y, bufTurnX, zoneDBufY, obstacles, pad)) {
                const zdCand = validPres.find((c) => c.leadList.some((lp) => lp._zoneDStandLead));
                const zdTail = zdCand ? [...zdCand.leadList, zdCand.prePt, targetEndWp] : null;
                const okZd = zdTail && isAgfArcClear(
                  {
                    x: bufTurnX, y: zoneDBufY, heading: tailH, speed: 0.65, steerAngleRad: 0,
                    forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
                    wheelSpinRad: 0, lidarSpinRad: 0, carriedWcid: opts.carriedWcid ?? 0,
                    loaded: Boolean(opts.loaded || opts.carriedWcid),
                  },
                  zdTail, obstacles, AGF_SPECS.hullRadiusM,
                  Math.min(AGF_SPECS.hullRadiusM, Math.max(0.05, minDistanceToObstacles(bufTurnX, zoneDBufY, obstacles) - 0.02)),
                  { maxSteps: tailMaxStepsFor(bufTurnX, zoneDBufY, zdTail), speedScales: [1.0], requireArrival: true, endMinDist: dClose },
                );
                if (okZd) {
                  chosenAdjPrev = { x: bufTurnX, y: zoneDBufY, speedLimit: 0.65, skipTol: 0.16, _turnThrottle: true };
                  route[prevIdx] = { ...route[prevIdx], ...chosenAdjPrev };
                  chosen = { ...zdCand, prevClear: true };
                }
              }
            }
            const maxLoop1 = alignOpts?._altAlign ? 10 : 24;
            let loop1Tried = 0;
            for (let vi = 0; !alignOpts?._forcePullBack && !chosen && vi < validPres.length && loop1Tried < maxLoop1; vi++) {
              const cand = validPres[vi];
              if (!cand.prevClear) continue;
              const candTailKey = [...cand.leadList, cand.prePt].map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)}`).join("|");
              if (excludeTailKeys && excludeTailKeys.has(candTailKey)) continue;
              loop1Tried++;
              const tailWps = [...cand.leadList, cand.prePt, cand.revFinal ? { ...targetEndWp, reverse: true } : targetEndWp];
              const entry0 = tailWps[0];
              const dToEntry0 = Math.hypot(entry0.x - prevPt.x, entry0.y - prevPt.y);
              let simX = prevPt.x;
              let simY = prevPt.y;
              let simH = tailH;
              let simMin = tailStartMin;
              const trimThresh = useSweep32 ? 12.5 : 6.5;
              const trimBack = useSweep32 ? 10.5 : 5.5;
              if (dToEntry0 > trimThresh) {
                const uxE = (entry0.x - prevPt.x) / dToEntry0;
                const uyE = (entry0.y - prevPt.y) / dToEntry0;
                simX = entry0.x - uxE * trimBack;
                simY = entry0.y - uyE * trimBack;
                simH = Math.atan2(uxE, uyE);
                simMin = Math.min(AGF_SPECS.hullRadiusM, Math.max(0.05, minDistanceToObstacles(simX, simY, obstacles) - 0.02));
              }
              if (canFinish(simX, simY, simH, loop1PrevSpeed, simMin, tailWps)) {
                chosen = cand;
                break;
              }
            }
          }
          if (!chosen && validPres.length > 0 && prevIdx >= 0 && (!alignOpts?._altAlign || dClose < 0.80)) {
            const prev2 = prevIdx >= 1 ? route[prevIdx - 1] : { x: fx, y: fy };
            const dPrev2 = Math.hypot(prevPt.x - prev2.x, prevPt.y - prev2.y);
            const tailH = dPrev2 > 0.05
              ? Math.atan2(prevPt.x - prev2.x, prevPt.y - prev2.y)
              : (Number.isFinite(opts.heading) ? opts.heading : incomingH);
            const ux = Math.sin(tailH);
            const uy = Math.cos(tailH);
            const loop2Limit = Math.min(validPres.length, dClose < 0.85 ? 6 : 4);
            const pullBacks = [1.05, 2.4, 4.8, -2.2];
            for (const pullBack of pullBacks) {
              if (pullBack > 0 && dPrev2 < pullBack + 1.0) continue;
              const adjX = prevPt.x - ux * pullBack;
              const adjY = prevPt.y - uy * pullBack;
              if (minDistanceToObstacles(adjX, adjY, obstacles) < 0.72) continue;
              if (!pathIsClear(prev2.x, prev2.y, adjX, adjY, obstacles, pad) || !checkZoneDBandSeg(prev2.x, prev2.y, adjX, adjY)) continue;
              const adjStartMin = Math.min(AGF_SPECS.hullRadiusM, Math.max(0.05, minDistanceToObstacles(adjX, adjY, obstacles) - 0.02));
              for (let vi = 0; vi < loop2Limit; vi++) {
                const cand = validPres[vi];
                const entryPt = cand.leadList[0] || cand.prePt;
                const candTailKey2 = [...cand.leadList, cand.prePt].map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)}`).join("|");
                if (excludeTailKeys && excludeTailKeys.has(candTailKey2)) continue;
                const dToEntry = Math.hypot(entryPt.x - prevPt.x, entryPt.y - prevPt.y);
                const leadVariants = [];
                if (closeSegClear(adjX, adjY, entryPt.x, entryPt.y)) {
                  leadVariants.push([]);
                }
                if (dClose < 0.85 && pullBack > 0 && dToEntry > 5.0) {
                  const uEx = (entryPt.x - prevPt.x) / dToEntry;
                  const uEy = (entryPt.y - prevPt.y) / dToEntry;
                  const m1 = { x: prevPt.x + uEx * 1.4 + nx * 0.55, y: prevPt.y + uEy * 1.4 + ny * 0.55, skipTol: 0.22, speedLimit: 0.60 };
                  const m2 = { x: prevPt.x + uEx * 3.4 + nx * 0.14, y: prevPt.y + uEy * 3.4 + ny * 0.14, skipTol: 0.22, speedLimit: 0.65 };
                  const m3 = { x: prevPt.x + uEx * 5.6 + nx * 0.10, y: prevPt.y + uEy * 5.6 + ny * 0.10, skipTol: 0.25, speedLimit: 0.75 };
                  if (
                    minDistanceToObstacles(m1.x, m1.y, obstacles) >= 0.72 &&
                    minDistanceToObstacles(m2.x, m2.y, obstacles) >= 0.66 &&
                    minDistanceToObstacles(m3.x, m3.y, obstacles) >= 0.66 &&
                    closeSegClear(adjX, adjY, m1.x, m1.y) &&
                    closeSegClear(m1.x, m1.y, m2.x, m2.y) &&
                    closeSegClear(m2.x, m2.y, m3.x, m3.y) &&
                    closeSegClear(m3.x, m3.y, entryPt.x, entryPt.y)
                  ) {
                    leadVariants.unshift([m1, m2, m3]);
                  }
                }
                for (const extraLeads of leadVariants) {
                  const tailWps = [...extraLeads, ...cand.leadList, cand.prePt, cand.revFinal ? { ...targetEndWp, reverse: true } : targetEndWp];
                  const adjSpeed = extraLeads.length > 0 ? 0.65 : 0.90;
                  if (canFinish(adjX, adjY, tailH, adjSpeed, adjStartMin, tailWps)) {
                    chosenAdjPrev = {
                      x: adjX,
                      y: adjY,
                      speedLimit: extraLeads.length > 0 ? 0.65 : 0.90,
                      skipTol: extraLeads.length > 0 ? 0.20 : 0.25,
                      _turnThrottle: true,
                    };
                    route[prevIdx] = { ...route[prevIdx], ...chosenAdjPrev };
                    chosen = { ...cand, leadList: [...extraLeads, ...cand.leadList], prevClear: true };
                    break;
                  }
                }
                if (chosen) break;
              }
              if (chosen) break;
            }
          }
          if (chosen) {
            const { prePt: bestPre, leadList: bestLeadList, prevClear: bestPrevClear } = chosen;
            const insertPts = [...bestLeadList, bestPre].map((p) => (
              Number.isFinite(p.speedLimit) ? { ...p, _noSubdivideSpeed: true } : p
            ));
            const firstIns = insertPts[0];
            const prev2 = prevIdx >= 1 ? route[prevIdx - 1] : { x: fx, y: fy };
            const turnAtPrev = prevIdx >= 0
              ? Math.abs(wrapPi(Math.atan2(firstIns.x - prevPt.x, firstIns.y - prevPt.y) - Math.atan2(prevPt.x - prev2.x, prevPt.y - prev2.y)))
              : 0;
            if (prevIdx >= 0 && (Math.hypot(tx - prevPt.x, ty - prevPt.y) <= 10.0 || turnAtPrev > 0.35)) {
              const isZoneDStandEntry = ty < oy - 20.2 && ty > oy - 24.6 && tx >= ox - 18.0 && tx <= ox + 18.0 && turnAtPrev > 0.35;
              const prevCap = isZoneDStandEntry ? 0.65 : (dClose < 1.0 ? 0.95 : 1.25);
              const capPatch = {
                speedLimit: Math.min(route[prevIdx].speedLimit ?? Infinity, prevCap),
                skipTol: Math.min(route[prevIdx].skipTol ?? 0.45, isZoneDStandEntry ? 0.14 : 0.25),
                _noSubdivideSpeed: true,
              };
              chosenAdjPrev = chosenAdjPrev ? { ...chosenAdjPrev, ...capPatch } : capPatch;
              route[prevIdx] = { ...route[prevIdx], ...capPatch };
            }
            if (!bestPrevClear && Math.hypot(firstIns.x - prevPt.x, firstIns.y - prevPt.y) > 0.5) {
              const bridge = findPath([prevPt.x, prevPt.y], [firstIns.x, firstIns.y], "agf", {
                docking: true,
                validateFullRoute: false,
                obstaclePad: pad,
              }, turnSets);
              if (bridge.length > 0) {
                bridge[bridge.length - 1] = { ...bridge[bridge.length - 1], skipTol: firstIns.skipTol, speedLimit: firstIns.speedLimit };
                const finalIns = [...bridge, ...insertPts.slice(1)];
                if (allowMemo) closeAlignMemo.set(memoKey, { adjPrev: chosenAdjPrev, insertPts: finalIns, revFinal: Boolean(chosen.revFinal) });
                route.splice(route.length - 1, 0, ...finalIns);
              } else {
                if (allowMemo) closeAlignMemo.set(memoKey, { adjPrev: chosenAdjPrev, insertPts, revFinal: Boolean(chosen.revFinal) });
                route.splice(route.length - 1, 0, ...insertPts);
              }
            } else {
              if (allowMemo) closeAlignMemo.set(memoKey, { adjPrev: chosenAdjPrev, insertPts, revFinal: Boolean(chosen.revFinal) });
              route.splice(route.length - 1, 0, ...insertPts);
            }
            if (chosen.revFinal) {
              route[route.length - 1] = { ...route[route.length - 1], reverse: true };
            }
            route._tailKey = insertPts.map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)}`).join("|");
          } else {
            if (allowMemo) closeAlignMemo.set(memoKey, null);
          }
        }
      }
      return route;
    };
    const finalizeAgfRoute = (rawOut) => {
      if (mode !== "agf") return rawOut;
      if (checkAgfDeparture && opts.validateFullRoute !== false && opts.docking !== true && !opts._returnEmptyOnFail && minDistanceToObstacles(tx, ty, obstacles) < 0.40) {
        if (opts._rejectOnFail) {
          throw new Error(`AGF route unreachable from (${fx.toFixed(2)}, ${fy.toFixed(2)}) to (${tx.toFixed(2)}, ${ty.toFixed(2)})`);
        }
        return [{ x: fx, y: fy }];
      }
      // All rescue stages try the same offset from the original target.
      // A successful search returns immediately. Remember failure for
      // this call only, so a later departure still sees a moved load.
      let triedEdgeNudge = false;
      const tryTargetEdgeNudge = () => {
        if (triedEdgeNudge) return null;
        triedEdgeNudge = true;
        if (mode !== "agf" || opts.docking === true || opts._noRescue || opts._fromEdgeNudge) return null;
        const endObsDist = minDistanceToObstacles(tx, ty, obstacles);
        if (endObsDist < 0.40 || endObsDist >= 0.625) return null;
        let bestOb = null;
        let bestD = Infinity;
        for (let i = 0; i < obstacles.length; i++) {
          const b = obstacles[i];
          if (!b) continue;
          const d = pointToObstacleDist(tx, ty, b);
          if (d < bestD) { bestD = d; bestOb = b; }
        }
        if (!bestOb) return null;
        let cx = tx;
        let cy = ty;
        if (bestOb.obb) {
          const { cx: ocx, cy: ocy, heading: oh, halfW, halfL } = bestOb.obb;
          const padO = bestOb.pad ?? 0;
          const dx = tx - ocx;
          const dy = ty - ocy;
          const sh = Math.sin(oh);
          const ch = Math.cos(oh);
          const lx = dx * ch - dy * sh;
          const ly = dx * sh + dy * ch;
          const clx = Math.max(-(halfW + padO), Math.min(halfW + padO, lx));
          const cly = Math.max(-(halfL + padO), Math.min(halfL + padO, ly));
          [cx, cy] = localToWorld2D(clx, cly, ocx, ocy, oh);
        } else {
          cx = Math.max(bestOb.x0, Math.min(bestOb.x1, tx));
          cy = Math.max(bestOb.y0, Math.min(bestOb.y1, ty));
        }
        const dN = Math.hypot(tx - cx, ty - cy);
        if (dN <= 1e-4) return null;
        const edgeGoalD = (opts.carriedWcid || opts.loaded) ? 0.650 : 0.605;
        const pushD = dN < edgeGoalD
          ? Math.min(0.132, Math.max(0.02, edgeGoalD - dN))
          : Math.min(0.132, Math.max(0.04, 0.680 - dN));
        const ntx = tx + ((tx - cx) / dN) * pushD;
        const nty = ty + ((ty - cy) / dN) * pushD;
        const nudgePlan = findPath([fx, fy], [ntx, nty], "agf", {
          ...opts,
          validateFullRoute: true,
          _fromEdgeNudge: true,
          _candSweep32: true,
          _returnEmptyOnFail: true,
        }, turnSets);
        if (
          nudgePlan.length > 0 &&
          Math.hypot(nudgePlan[nudgePlan.length - 1].x - ntx, nudgePlan[nudgePlan.length - 1].y - nty) <= 0.05 &&
          isAgfArcClear(
            {
              x: fx, y: fy, heading: opts.heading, speed: 0, steerAngleRad: 0,
              forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
              wheelSpinRad: 0, lidarSpinRad: 0,
              carriedWcid: opts.carriedWcid ?? 0,
              loaded: Boolean(opts.loaded || opts.carriedWcid),
            },
            nudgePlan, obstacles, AGF_SPECS.hullRadiusM, startMinDist,
            { maxSteps: 14000, speedScales: [1.0], requireArrival: true, endMinDist: minDistanceToObstacles(ntx, nty, obstacles) },
          )
        ) {
          nudgePlan[nudgePlan.length - 1] = { ...nudgePlan[nudgePlan.length - 1], _clampedClearTarget: true };
          return nudgePlan;
        }
        return null;
      };
      if (checkAgfDeparture && opts.validateFullRoute !== false && opts.docking !== true && !(Number.isFinite(opts.targetHeading) && opts.targetDocking) && (!opts._noRescue || opts._allowTargetRescues)) {
        const endObsD = minDistanceToObstacles(tx, ty, obstacles);
        if (endObsD >= 0.40 && endObsD < 0.575) {
          let anyObbClear = false;
          for (let ai = 0; ai < 32; ai++) {
            const ah = -Math.PI + (ai / 32) * Math.PI * 2;
            if (isAgfPoseObbClear(tx, ty, ah, obstacles, 0.002, null, opts.carriedWcid ?? 0, AGF_CARRIED_TRANSIT_FORK_Z)) {
              anyObbClear = true;
              break;
            }
          }
          if (!anyObbClear) {
            const nudged = tryTargetEdgeNudge();
            if (nudged) return nudged;
          }
        }
      }
      const route = opts._skipCloseAlign ? rawOut : applyCloseTargetAlign(rawOut);
      if (!checkAgfDeparture || opts.validateFullRoute === false) {
        return opts._skipSubdivide ? route : subdivideWaypoints(fx, fy, route, 4.5);
      }
      const seenFullKeys = new Set();
      let lastFullFailInfo = null;
      const isFullRouteClear = (wps) => {
        const sub = subdivideWaypoints(fx, fy, wps, 4.5);
        if (sub.length > 0 && (Number.isFinite(opts.targetHeading) || opts.targetDocking)) {
          const lastSub = sub[sub.length - 1];
          sub[sub.length - 1] = {
            ...lastSub,
            ...(Number.isFinite(opts.targetHeading) ? { heading: opts.targetHeading } : {}),
            ...(opts.targetDocking ? { docking: true } : {}),
          };
        }
        const fKey = sub.map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)},${w.reverse ? 1 : 0},${Number.isFinite(w.speedLimit) ? w.speedLimit.toFixed(2) : ""},${w.skipTol ?? ""}`).join("|");
        if (seenFullKeys.has(fKey)) return false;
        seenFullKeys.add(fKey);
        let totalLen = 0;
        let px = fx;
        let py = fy;
        for (let i = 0; i < sub.length; i++) {
          totalLen += Math.hypot(sub[i].x - px, sub[i].y - py);
          px = sub[i].x;
          py = sub[i].y;
        }
        const maxSteps = Math.min(14000, Math.max(600, Math.ceil(totalLen * 150)));
        const failInfo = { x: fx, y: fy, step: 0 };
        const ok = isAgfArcClear(
          {
            x: fx,
            y: fy,
            heading: opts.heading,
            speed: 0,
            steerAngleRad: 0,
            forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
            sideShiftM: 0,
            mastTiltRad: 0,
            wheelSpinRad: 0,
            lidarSpinRad: 0,
            carriedWcid: opts.carriedWcid ?? 0,
            loaded: Boolean(opts.loaded || opts.carriedWcid),
          },
          sub,
          obstacles,
          AGF_SPECS.hullRadiusM,
          startMinDist,
          { maxSteps, speedScales: [1.0], requireArrival: true, endMinDist: minDistanceToObstacles(tx, ty, obstacles), _failInfo: failInfo },
        );
        if (!ok) lastFullFailInfo = failInfo;
        return ok;
      };
      const throttleTurns = (wps, turnSpeed = 1.25, turnSkipTol = 0.35) => {
        const throttled = wps.map((w) => ({ ...w }));
        for (let i = 0; i < throttled.length - 1; i++) {
          const pCur = throttled[i];
          if (pCur.reverse) continue;
          const pPrev = i === 0 ? { x: fx, y: fy } : throttled[i - 1];
          const pNext = throttled[i + 1];
          const hIn = (i === 0 && Number.isFinite(opts.heading))
            ? opts.heading
            : Math.atan2(pCur.x - pPrev.x, pCur.y - pPrev.y);
          const hOut = Math.atan2(pNext.x - pCur.x, pNext.y - pCur.y);
          if (Math.abs(wrapPi(hOut - hIn)) > 0.35) {
            pCur.speedLimit = Math.min(pCur.speedLimit ?? Infinity, turnSpeed);
            pCur.skipTol = Math.min(pCur.skipTol ?? 0.45, turnSkipTol);
            pCur._turnThrottle = true;
          }
        }
        return throttled;
      };
      if (isFullRouteClear(route)) {
        return subdivideWaypoints(fx, fy, route, 4.5);
      }
      const throttled = throttleTurns(route, 1.25, 0.35);
      if (isFullRouteClear(throttled)) {
        return subdivideWaypoints(fx, fy, throttled, 4.5);
      }
      const tightThrottled = throttleTurns(route, 0.80, 0.25);
      if (isFullRouteClear(tightThrottled)) {
        return subdivideWaypoints(fx, fy, tightThrottled, 4.5);
      }
      if (mode === "agf" && opts.docking !== true && !(Number.isFinite(opts.targetHeading) && opts.targetDocking) && (!opts._noRescue || opts._allowTargetRescues)) {
        const endObsD = minDistanceToObstacles(tx, ty, obstacles);
        if (endObsD >= 0.40 && endObsD < 0.595) {
          const nudged = tryTargetEdgeNudge();
          if (nudged) return nudged;
        }
      }
      if (needCloseTargetAlign && rawOut.length > 1 && checkSegClear(fx, fy, tx, ty, true, true)) {
        const directAligned = applyCloseTargetAlign([{ x: tx, y: ty }], { _candSweep32: true });
        if (isFullRouteClear(directAligned)) {
          return subdivideWaypoints(fx, fy, directAligned, 4.5);
        }
        const directAlignedTight = throttleTurns(directAligned, 0.80, 0.25);
        if (isFullRouteClear(directAlignedTight)) {
          return subdivideWaypoints(fx, fy, directAlignedTight, 4.5);
        }
      }
      const failedNearStartGate = lastFullFailInfo && Math.hypot(lastFullFailInfo.x - fx, lastFullFailInfo.y - fy) < 4.5 && Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty) > 12.0;
      const tailReachR = Math.max(8.0, (route.length >= 2 ? Math.hypot(route[route.length - 2].x - tx, route[route.length - 2].y - ty) : 0) + 4.0);
      if (!failedNearStartGate && needCloseTargetAlign && lastFullFailInfo && (closeTargetDist < 0.85 || Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty) < tailReachR) && (!opts._noRescue || opts._allowTargetRescues)) {
        const excludeTailKeys = new Set();
        for (let retry = 0; retry < (closeTargetDist < 0.90 ? 1 : 4); retry++) {
          const prevTail = route._tailKey || route.slice(Math.max(0, route.length - 4), -1).map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)}`).join("|");
          if (prevTail) excludeTailKeys.add(prevTail);
          const altTailRoute = applyCloseTargetAlign(rawOut, { _candSweep32: true, _excludeTailKeys: excludeTailKeys, ...(closeTargetDist < 0.85 && retry === 0 ? { _forcePullBack: true } : {}) });
          const newTail = altTailRoute._tailKey || altTailRoute.slice(Math.max(0, altTailRoute.length - 4), -1).map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)}`).join("|");
          if (!newTail || excludeTailKeys.has(newTail)) break;
          excludeTailKeys.add(newTail);
          if (isFullRouteClear(altTailRoute)) return subdivideWaypoints(fx, fy, altTailRoute, 4.5);
          const altTailTight = throttleTurns(altTailRoute, 0.80, 0.25);
          if (isFullRouteClear(altTailTight)) return subdivideWaypoints(fx, fy, altTailTight, 4.5);
        }
      }
      const nearTargetAltRaws = [];
      const failedStartSeqs = new Set();
      if (rankedShortcuts.length > 1) {
        const sorted = [...rankedShortcuts].sort((a, b) => a.score - b.score);
        const seenAlt = new Set();
        const tailCounts = new Map();
        let tried = 0;
        for (let ri = 0; ri < sorted.length && tried < ((needCloseTargetAlign && closeTargetDist < 0.85 && nearTargetAltRaws.length >= 2 && !opts._candSweep32) ? 6 : 24); ri++) {
          const seq = sorted[ri].seq;
          if (seq === bestShortcut) continue;
          const tailKey = seq.slice(-2).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("|");
          if ((tailCounts.get(tailKey) ?? 0) >= 2) continue;
          const altRaw = [];
          for (const p of seq) {
            const dStart = Math.hypot(p.x - fx, p.y - fy);
            if ((p.reverse ? dStart > 0.05 : dStart > 0.35) && Math.hypot(p.x - tx, p.y - ty) > 0.35) {
              altRaw.push({
                x: p.x,
                y: p.y,
                skipTol: p.skipTol ?? 0.45,
                ...(p.reverse !== undefined ? { reverse: p.reverse } : {}),
                ...(Number.isFinite(p.speedLimit) ? { speedLimit: p.speedLimit } : {}),
                ...(p._turnThrottle ? { _turnThrottle: true } : {}),
                ...(p._noSubdivideSpeed ? { _noSubdivideSpeed: true } : {}),
              });
            }
          }
          altRaw.push({ x: tx, y: ty });
          if (needArcCheck && !arcClearFor(subdivideWaypoints(fx, fy, altRaw, 4.5).slice(0, useMultiWpArc ? 6 : 4), useMultiWpArc)) {
            failedStartSeqs.add(seq);
            continue;
          }
          const altOut = applyCloseTargetAlign(altRaw, { _altAlign: true });
          const altKey = altOut.map((w) => `${w.x.toFixed(2)},${w.y.toFixed(2)},${w.reverse ? 1 : 0}`).join("|");
          if (seenAlt.has(altKey)) continue;
          seenAlt.add(altKey);
          tailCounts.set(tailKey, (tailCounts.get(tailKey) ?? 0) + 1);
          tried++;
          if (isFullRouteClear(altOut)) {
            return subdivideWaypoints(fx, fy, altOut, 4.5);
          }
          const altTight = throttleTurns(altOut, 0.80, 0.25);
          if (isFullRouteClear(altTight)) {
            return subdivideWaypoints(fx, fy, altTight, 4.5);
          }
          if (lastFullFailInfo) {
            const dFStart = Math.hypot(lastFullFailInfo.x - fx, lastFullFailInfo.y - fy);
            const dFTgt = Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty);
            if (dFStart < 4.5 && dFTgt > 12.0) {
              failedStartSeqs.add(seq);
            } else if (dFTgt < 12.0 && nearTargetAltRaws.length < 4) {
              nearTargetAltRaws.push({ seq, altRaw });
            }
          }
          if (needCloseTargetAlign && closeTargetDist < 0.65 && !opts._noRescue && tried <= 6 && altOut._tailKey) {
            const exAlt = new Set([altOut._tailKey]);
            for (let ar = 0; ar < 2; ar++) {
              const altRetry = applyCloseTargetAlign(altRaw, { _altAlign: true, _excludeTailKeys: exAlt });
              if (!altRetry._tailKey || exAlt.has(altRetry._tailKey)) break;
              exAlt.add(altRetry._tailKey);
              if (isFullRouteClear(altRetry)) return subdivideWaypoints(fx, fy, altRetry, 4.5);
              const altRetryTight = throttleTurns(altRetry, 0.80, 0.25);
              if (isFullRouteClear(altRetryTight)) return subdivideWaypoints(fx, fy, altRetryTight, 4.5);
            }
          }
        }
      }
      const failedNearStartOnly = lastFullFailInfo && Math.hypot(lastFullFailInfo.x - fx, lastFullFailInfo.y - fy) < 4.5 && Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty) > 12.0;
      if (!failedNearStartOnly && needCloseTargetAlign && mode === "agf" && opts.docking !== true && (!opts._noRescue || opts._allowTargetRescues) && !opts._candSweep32) {
        if (!failedNearStartGate) {
          const sweepRoute = applyCloseTargetAlign(rawOut, { _candSweep32: true });
          if (isFullRouteClear(sweepRoute)) {
            return subdivideWaypoints(fx, fy, sweepRoute, 4.5);
          }
          const sweepTight = throttleTurns(sweepRoute, 0.80, 0.25);
          if (isFullRouteClear(sweepTight)) {
            return subdivideWaypoints(fx, fy, sweepTight, 4.5);
          }
        }
        const triedSeqs = new Set();
        let triedSw = 0;
        for (let ti = 0; ti < nearTargetAltRaws.length && triedSw < 4; ti++) {
          const { seq, altRaw } = nearTargetAltRaws[ti];
          triedSeqs.add(seq);
          triedSw++;
          const swAlt = applyCloseTargetAlign(altRaw, { _candSweep32: true, _altAlign: true });
          if (isFullRouteClear(swAlt)) {
            return subdivideWaypoints(fx, fy, swAlt, 4.5);
          }
          const swAltTight = throttleTurns(swAlt, 0.80, 0.25);
          if (isFullRouteClear(swAltTight)) {
            return subdivideWaypoints(fx, fy, swAltTight, 4.5);
          }
        }
        if (rankedShortcuts.length > 1 && triedSw < 4) {
          const sortedSw = [...rankedShortcuts].sort((a, b) => a.score - b.score);
          for (let ri = 0; ri < sortedSw.length && triedSw < 4; ri++) {
            const seq = sortedSw[ri].seq;
            if (seq === bestShortcut || triedSeqs.has(seq) || failedStartSeqs.has(seq)) continue;
            const altRaw = [];
            for (const p of seq) {
              const dStart = Math.hypot(p.x - fx, p.y - fy);
              if ((p.reverse ? dStart > 0.05 : dStart > 0.35) && Math.hypot(p.x - tx, p.y - ty) > 0.35) {
                altRaw.push({
                  x: p.x,
                  y: p.y,
                  skipTol: p.skipTol ?? 0.45,
                  ...(p.reverse !== undefined ? { reverse: p.reverse } : {}),
                  ...(Number.isFinite(p.speedLimit) ? { speedLimit: p.speedLimit } : {}),
                  ...(p._turnThrottle ? { _turnThrottle: true } : {}),
                  ...(p._noSubdivideSpeed ? { _noSubdivideSpeed: true } : {}),
                });
              }
            }
            altRaw.push({ x: tx, y: ty });
            if (needArcCheck && !arcClearFor(subdivideWaypoints(fx, fy, altRaw, 4.5).slice(0, useMultiWpArc ? 6 : 4), useMultiWpArc)) {
              continue;
            }
            triedSw++;
            const swAlt = applyCloseTargetAlign(altRaw, { _candSweep32: true, _altAlign: true });
            if (isFullRouteClear(swAlt)) {
              return subdivideWaypoints(fx, fy, swAlt, 4.5);
            }
            const swAltTight = throttleTurns(swAlt, 0.80, 0.25);
            if (isFullRouteClear(swAltTight)) {
              return subdivideWaypoints(fx, fy, swAltTight, 4.5);
            }
          }
        }
      }
      if (mode === "agf" && opts.docking !== true && !(Number.isFinite(opts.targetHeading) && opts.targetDocking) && (!opts._noRescue || opts._allowTargetRescues)) {
        const endObsD2 = minDistanceToObstacles(tx, ty, obstacles);
        if (endObsD2 >= 0.40 && endObsD2 < 0.625) {
          const nudged = tryTargetEdgeNudge();
          if (nudged) return nudged;
        }
      }
      if (!opts._noRescue) {
        let rescueVerifyCount = 0;
        const MAX_RESCUE_VERIFY = 20;
        if (needCloseTargetAlign && startMinDist >= 1.5 && arcClearFor(subdivideWaypoints(fx, fy, route, 4.5).slice(0, 3), true)) {
          const shiftedStarts = [];
          if (fy > oy + 24.0 && ty > oy + 24.0 && closeTargetObs?.kind === "container") {
            shiftedStarts.push(
              { sx: fx, sy: crossAisleY, reverse: fHyStart > 0, shiftH: fHyStart > 0 ? 0 : Math.PI },
              { sx: fx, sy: oy + 40.5, reverse: fHyStart < 0, shiftH: fHyStart < 0 ? Math.PI : 0 },
            );
          }
          for (const dBack of [2.2, 3.6, 5.5]) {
            shiftedStarts.push(
              { sx: fx - fHxStart * dBack, sy: fy - fHyStart * dBack, reverse: true, shiftH: opts.heading },
              { sx: fx + dBack, sy: fy, reverse: false, shiftH: Math.PI * 0.5 },
              { sx: fx - dBack, sy: fy, reverse: false, shiftH: -Math.PI * 0.5 },
              { sx: fx, sy: fy + dBack, reverse: false, shiftH: 0 },
              { sx: fx, sy: fy - dBack, reverse: false, shiftH: Math.PI },
            );
          }
          let shiftedTried = 0;
          for (const { sx, sy, reverse, shiftH } of shiftedStarts) {
            if (shiftedTried >= 8) break;
            if (minDistanceToObstacles(sx, sy, obstacles) < 0.72) continue;
            if (!pathIsClear(fx, fy, sx, sy, obstacles, pad) || !checkZoneDBandSeg(fx, fy, sx, sy)) continue;
            const shiftPt = {
              x: sx,
              y: sy,
              ...(reverse ? { reverse: true } : {}),
              skipTol: 0.30,
              speedLimit: reverse ? 0.8 : 1.0,
            };
            if (!arcClearFor([shiftPt], false)) continue;
            shiftedTried++;
            const subPlan = findPath([sx, sy], [tx, ty], "agf", {
              ...opts,
              heading: shiftH,
              validateFullRoute: false,
              _skipCloseAlign: true,
              _skipSubdivide: true,
              _noRescue: true,
            }, turnSets);
            const alignedShift = applyCloseTargetAlign([shiftPt, ...subPlan]);
            if (isFullRouteClear(alignedShift)) {
              return subdivideWaypoints(fx, fy, alignedShift, 4.5);
            }
            const alignedShiftTight = throttleTurns(alignedShift, 1.0, 0.25);
            if (isFullRouteClear(alignedShiftTight)) {
              return subdivideWaypoints(fx, fy, alignedShiftTight, 4.5);
            }
            if (needCloseTargetAlign && closeTargetDist < 0.85 && !opts._candSweep32) {
              const alignedShiftSw = applyCloseTargetAlign([shiftPt, ...subPlan], { _candSweep32: true });
              if (isFullRouteClear(alignedShiftSw)) {
                return subdivideWaypoints(fx, fy, alignedShiftSw, 4.5);
              }
              const alignedShiftSwTight = throttleTurns(alignedShiftSw, 0.80, 0.25);
              if (isFullRouteClear(alignedShiftSwTight)) {
                return subdivideWaypoints(fx, fy, alignedShiftSwTight, 4.5);
              }
            }
          }
        }
        const simEscapePose = (escWps, maxSBase = 600) => {
          let endPose = null;
          for (const dtSim of [1 / 60, 1 / 30]) {
            const sim = {
              agentId: "agf-esc",
              x: fx,
              y: fy,
              heading: opts.heading,
              speed: 0,
              steerAngleRad: 0,
              forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z,
              sideShiftM: 0,
              mastTiltRad: 0,
              wheelSpinRad: 0,
              lidarSpinRad: 0,
              carriedWcid: opts.carriedWcid ?? 0,
              loaded: Boolean(opts.loaded || opts.carriedWcid),
            };
            let wpIdx = 0;
            let arrived = false;
            const maxS = dtSim < 0.025 ? maxSBase : Math.ceil(maxSBase * 0.5);
            for (let s = 0; s < maxS; s++) {
              advanceAgfProjection(sim, { waypoints: escWps, waypointIndex: wpIdx, targetForkHeightM: AGF_EMPTY_TRANSIT_FORK_Z }, dtSim, EMPTY_ARC_CTX);
              wpIdx = sim.waypointIndex;
              while (wpIdx < escWps.length - 1 && Math.hypot(escWps[wpIdx].x - sim.x, escWps[wpIdx].y - sim.y) <= (escWps[wpIdx].skipTol ?? 0.25)) {
                wpIdx++;
              }
              if (sim.arrived) {
                arrived = true;
                break;
              }
            }
            if (!arrived) return null;
            endPose = { x: sim.x, y: sim.y, heading: sim.heading };
          }
          if (!endPose || minDistanceToObstacles(endPose.x, endPose.y, obstacles) < 0.66) return null;
          if (!isAgfArcClear(
            {
              x: fx, y: fy, heading: opts.heading, speed: 0, steerAngleRad: 0,
              forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
              wheelSpinRad: 0, lidarSpinRad: 0,
              carriedWcid: opts.carriedWcid ?? 0,
              loaded: Boolean(opts.loaded || opts.carriedWcid),
            },
            escWps,
            obstacles,
            AGF_SPECS.hullRadiusM,
            startMinDist,
            { maxSteps: Math.max(600, maxSBase), speedScales: [1.0], requireArrival: true },
          )) {
            return null;
          }
          return endPose;
        };
        const rescueSpecs = [];
        for (const dRev of [1.6, 2.4, 3.2, 0.90, 0.60]) {
          rescueSpecs.push({
            wp: {
              x: fx - fHxStart * dRev,
              y: fy - fHyStart * dRev,
              reverse: true,
              skipTol: 0.22,
              speedLimit: dRev < 1.0 ? 0.55 : 0.80,
            },
          });
        }
        for (const ang of [0, -0.40, 0.40, -0.75, 0.75, -0.95, 0.95, -1.15, 1.15]) {
          const hFwd = opts.heading + ang;
          const hRev = opts.heading + Math.PI + ang;
          for (const dSide of [0.60, 0.80, 1.35, 1.5, 2.2, 3.2]) {
            if (ang !== 0 || dSide >= 0.85) {
              rescueSpecs.push({
                wp: {
                  x: fx + Math.sin(hFwd) * dSide,
                  y: fy + Math.cos(hFwd) * dSide,
                  skipTol: dSide < 1.0 ? 0.22 : 0.32,
                  speedLimit: dSide < 1.0 ? 0.65 : 1.0,
                },
              });
            }
            if (ang !== 0) {
              rescueSpecs.push({
                wp: {
                  x: fx + Math.sin(hRev) * dSide,
                  y: fy + Math.cos(hRev) * dSide,
                  reverse: true,
                  skipTol: dSide < 1.0 ? 0.22 : 0.30,
                  speedLimit: dSide < 1.0 ? 0.50 : 0.80,
                },
              });
            }
          }
        }
        const rescueOverBudget = () => rescueVerifyCount >= MAX_RESCUE_VERIFY;
        const tryVerifiedCandFast = (candRaw) => {
          const cand = applyCloseTargetAlign(candRaw);
          if (isFullRouteClear(cand)) return subdivideWaypoints(fx, fy, cand, 4.5);
          const candTight = throttleTurns(cand, 0.80, 0.25);
          if (isFullRouteClear(candTight)) return subdivideWaypoints(fx, fy, candTight, 4.5);
          if (lastFullFailInfo && Math.hypot(lastFullFailInfo.x - fx, lastFullFailInfo.y - fy) < 4.5 && Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty) > 12.0) {
            return null;
          }
          if (needCloseTargetAlign && closeTargetDist < 0.85 && !opts._candSweep32) {
            const candSw = applyCloseTargetAlign(candRaw, { _candSweep32: true });
            if (isFullRouteClear(candSw)) return subdivideWaypoints(fx, fy, candSw, 4.5);
            const candSwTight = throttleTurns(candSw, 0.80, 0.25);
            if (isFullRouteClear(candSwTight)) return subdivideWaypoints(fx, fy, candSwTight, 4.5);
          }
          return null;
        };
        const firstGoal = route[0] ?? { x: tx, y: ty };
        const goalBearH = Math.atan2(firstGoal.x - fx, firstGoal.y - fy);
        const tightClearStraightStart = startMinDist < 0.85;
        const rescueGoalScore = (wp) => {
          const d = Math.hypot(wp.x - fx, wp.y - fy);
          const dir = Math.atan2(wp.x - fx, wp.y - fy);
          const dObsWp = minDistanceToObstacles(wp.x, wp.y, obstacles);
          const isStraightFwd = !wp.reverse && Math.abs(wrapPi(dir - opts.heading)) < 0.05;
          const isStraightRev = Boolean(wp.reverse) && Math.abs(wrapPi(dir - (opts.heading + Math.PI))) < 0.05;
          const clearExitBonus = (tightClearStraightStart && (isStraightFwd || isStraightRev) && d >= 1.45 && d <= 3.25 && dObsWp >= 0.85)
            ? (isStraightFwd ? -250 : -240)
            : (standDepartInfo && !wp.reverse && d >= 2.0 && dObsWp >= 1.4)
              ? -25
              : (startMinDist < 0.85 && nearContainerStart && dObsWp < 1.25 ? 105 : 0);
          return Math.round(d * 10) * 10 + clearExitBonus + (wp.reverse ? 3.5 : 0) + Math.abs(wrapPi(dir - goalBearH));
        };
        rescueSpecs.sort((a, b) => rescueGoalScore(a.wp) - rescueGoalScore(b.wp));
        const openStartSkip2Step = startMinDist >= 3.5 && arcClearFor(subdivideWaypoints(fx, fy, route, 4.5).slice(0, 4), true);
        const max1StepVerify = openStartSkip2Step ? 12 : 20;
        const seenEndPose1 = new Set();
        const seenSubKey = new Set();
        const valid1Step = [];
        let rescueFullSubCount = 0;
        for (const { wp: escWp } of rescueSpecs) {
          if (rescueOverBudget() || valid1Step.length >= max1StepVerify) break;
          if (minDistanceToObstacles(escWp.x, escWp.y, obstacles) < 0.64) continue;
          const escSegOk = startMinDist < 0.55
            ? checkSegClear(fx, fy, escWp.x, escWp.y, true, false)
            : (pathIsClear(fx, fy, escWp.x, escWp.y, obstacles, Math.min(pad, 0.55), startObs.size > 0 ? startObs : null) && checkZoneDBandSeg(fx, fy, escWp.x, escWp.y));
          if (!escSegOk) continue;
          const endPose = simEscapePose([escWp]);
          if (!endPose) continue;
          const poseKey1 = `${Math.round(endPose.x * 2)},${Math.round(endPose.y * 2)},${Math.round(wrapHeading(endPose.heading) * 4)}`;
          if (seenEndPose1.has(poseKey1)) continue;
          seenEndPose1.add(poseKey1);
          valid1Step.push({ escWp, endPose });
          const subPlan = findPath([endPose.x, endPose.y], [tx, ty], "agf", {
            ...opts,
            heading: endPose.heading,
            validateFullRoute: false,
            _skipCloseAlign: true,
            _skipSubdivide: needCloseTargetAlign,
            _noRescue: true,
          }, turnSets);
          const subKey = `${escWp.x.toFixed(1)},${escWp.y.toFixed(1)}|${subPlan.map((w) => `${w.x.toFixed(1)},${w.y.toFixed(1)}`).join(";")}`;
          if (seenSubKey.has(subKey)) continue;
          seenSubKey.add(subKey);
          rescueVerifyCount++;
          const verified = tryVerifiedCandFast([escWp, ...subPlan]);
          if (verified) return verified;
          const escDir = Math.atan2(escWp.x - fx, escWp.y - fy);
          const escDist = Math.hypot(escWp.x - fx, escWp.y - fy);
          const isClearStraightEsc = tightClearStraightStart &&
            escDist >= 1.45 &&
            escDist <= 3.25 &&
            Math.abs(wrapPi(escDir - (escWp.reverse ? opts.heading + Math.PI : opts.heading))) < 0.05 &&
            minDistanceToObstacles(escWp.x, escWp.y, obstacles) >= 0.85;
          if (
            rescueFullSubCount < 2 &&
            lastFullFailInfo &&
            (Math.hypot(lastFullFailInfo.x - fx, lastFullFailInfo.y - fy) >= 4.5 || isClearStraightEsc) &&
            (!needCloseTargetAlign || Math.hypot(lastFullFailInfo.x - tx, lastFullFailInfo.y - ty) < 20.0) &&
            !opts._candSweep32
          ) {
            rescueFullSubCount++;
            const fullSub = findPath([endPose.x, endPose.y], [tx, ty], "agf", {
              ...opts,
              heading: endPose.heading,
              validateFullRoute: true,
              _noRescue: true,
              _returnEmptyOnFail: true,
            }, turnSets);
            if (fullSub.length > 0) {
              const fullComb = [escWp, ...fullSub];
              if (isFullRouteClear(fullComb)) return subdivideWaypoints(fx, fy, fullComb, 4.5);
              const fullCombT = throttleTurns(fullComb, 0.80, 0.25);
              if (isFullRouteClear(fullCombT)) return subdivideWaypoints(fx, fy, fullCombT, 4.5);
            }
          }
        }
        if (!openStartSkip2Step && !rescueOverBudget()) {
          valid1Step.sort((a, b) => (a.escWp.reverse ? 0 : 1) - (b.escWp.reverse ? 0 : 1) || Math.hypot(a.escWp.x - fx, a.escWp.y - fy) - Math.hypot(b.escWp.x - fx, b.escWp.y - fy));
          const seenEndPose2 = new Set();
          for (let i = 0; i < Math.min(valid1Step.length, 5) && !rescueOverBudget(); i++) {
            const { escWp: w1, endPose: p1 } = valid1Step[i];
            for (const rev2 of [true, false]) {
              if (rescueOverBudget()) break;
              for (const ang2 of [0, -0.55, 0.55]) {
                if (rescueOverBudget()) break;
                const dir2 = rev2 ? p1.heading + Math.PI + ang2 : p1.heading + ang2;
                const w2 = {
                  x: p1.x + Math.sin(dir2) * 1.25,
                  y: p1.y + Math.cos(dir2) * 1.25,
                  ...(rev2 ? { reverse: true } : {}),
                  skipTol: 0.25,
                  speedLimit: 0.70,
                };
                if (minDistanceToObstacles(w2.x, w2.y, obstacles) < 0.72) continue;
                if (!pathIsClear(p1.x, p1.y, w2.x, w2.y, obstacles, Math.min(pad, 0.55)) || !checkZoneDBandSeg(p1.x, p1.y, w2.x, w2.y)) continue;
                const p2 = simEscapePose([w1, w2]);
                if (!p2) continue;
                const poseKey2 = `${Math.round(p2.x * 2)},${Math.round(p2.y * 2)},${Math.round(wrapHeading(p2.heading) * 4)}`;
                if (seenEndPose2.has(poseKey2)) continue;
                seenEndPose2.add(poseKey2);
                const subPlan2 = findPath([p2.x, p2.y], [tx, ty], "agf", {
                  ...opts,
                  heading: p2.heading,
                  validateFullRoute: false,
                  _skipCloseAlign: true,
                  _skipSubdivide: needCloseTargetAlign,
                  _noRescue: true,
                }, turnSets);
                const subKey2 = `${w1.x.toFixed(1)},${w1.y.toFixed(1)}|${w2.x.toFixed(1)},${w2.y.toFixed(1)}|${subPlan2.map((w) => `${w.x.toFixed(1)},${w.y.toFixed(1)}`).join(";")}`;
                if (seenSubKey.has(subKey2)) continue;
                seenSubKey.add(subKey2);
                rescueVerifyCount++;
                const verified2 = tryVerifiedCandFast([w1, w2, ...subPlan2]);
                if (verified2) return verified2;
              }
            }
          }
        }
        for (const revFine of [false, true]) {
          for (const angFine of [-0.10, 0.10, -0.20, 0.20]) {
            for (const dFine of [0.80, 1.35, 1.85]) {
              const hFine = revFine ? (opts.heading + Math.PI + angFine) : (opts.heading + angFine);
              const escWp = {
                x: fx + Math.sin(hFine) * dFine,
                y: fy + Math.cos(hFine) * dFine,
                ...(revFine ? { reverse: true } : {}),
                skipTol: dFine < 1.0 ? 0.22 : 0.30,
                speedLimit: revFine ? 0.80 : (dFine < 1.0 ? 0.65 : 0.90),
              };
              if (minDistanceToObstacles(escWp.x, escWp.y, obstacles) < 0.64) continue;
              const escSegOk = startMinDist < 0.55
                ? checkSegClear(fx, fy, escWp.x, escWp.y, true, false)
                : (pathIsClear(fx, fy, escWp.x, escWp.y, obstacles, Math.min(pad, 0.55), startObs.size > 0 ? startObs : null) && checkZoneDBandSeg(fx, fy, escWp.x, escWp.y));
              if (!escSegOk) continue;
              const endPose = simEscapePose([escWp]);
              if (!endPose) continue;
              const subPlan = findPath([endPose.x, endPose.y], [tx, ty], "agf", {
                ...opts,
                heading: endPose.heading,
                validateFullRoute: false,
                _skipCloseAlign: true,
                _skipSubdivide: needCloseTargetAlign,
                _noRescue: true,
              }, turnSets);
              const verified = tryVerifiedCandFast([escWp, ...subPlan]);
              if (verified) return verified;
            }
          }
        }
        if (checkAgfDeparture && startMinDist < 0.72 && !opts._noStandDrift) {
          const [rxS, ryS] = headingRight(opts.heading);
          const standDriftSeqs = [
            [{ x: fx - fHxStart * 2.6, y: fy - fHyStart * 2.6, reverse: true, skipTol: 0.15, speedLimit: 0.70, _stopAtWaypoint: true }],
            [{ x: fx - fHxStart * 3.0, y: fy - fHyStart * 3.0, reverse: true, skipTol: 0.15, speedLimit: 0.75, _stopAtWaypoint: true }],
          ];
          for (const latSign of [1, -1]) {
            standDriftSeqs.push([
              { x: fx - fHxStart * 2.6 + rxS * latSign * 0.05, y: fy - fHyStart * 2.6 + ryS * latSign * 0.05, reverse: true, skipTol: 0.15, speedLimit: 0.70, _stopAtWaypoint: true },
            ]);
            standDriftSeqs.push([
              { x: fx - fHxStart * 2.0 + rxS * latSign * 0.05, y: fy - fHyStart * 2.0 + ryS * latSign * 0.05, reverse: true, skipTol: 0.25, speedLimit: 0.70 },
              { x: fx - fHxStart * 4.0 + rxS * latSign * 0.30, y: fy - fHyStart * 4.0 + ryS * latSign * 0.30, reverse: true, skipTol: 0.25, speedLimit: 0.70 },
              { x: fx - fHxStart * 5.6 + rxS * latSign * 1.00, y: fy - fHyStart * 5.6 + ryS * latSign * 1.00, reverse: true, skipTol: 0.25, speedLimit: 0.80 },
            ]);
            standDriftSeqs.push([
              { x: fx - fHxStart * 2.0, y: fy - fHyStart * 2.0, reverse: true, skipTol: 0.20, speedLimit: 0.70 },
              { x: fx - fHxStart * 3.0, y: fy - fHyStart * 3.0, reverse: true, skipTol: 0.25, speedLimit: 0.70 },
              { x: fx - fHxStart * 3.6 + rxS * latSign * 1.30, y: fy - fHyStart * 3.6 + ryS * latSign * 1.30, reverse: true, skipTol: 0.25, speedLimit: 0.80 },
            ]);
          }
          for (let di = 0; di < standDriftSeqs.length; di++) {
            const seqD = standDriftSeqs[di];
            let segOk = true;
            let pxD = fx;
            let pyD = fy;
            for (let wi = 0; wi < seqD.length; wi++) {
              const wp = seqD[wi];
              if (minDistanceToObstacles(wp.x, wp.y, obstacles) < (wi === 0 ? 0.575 : 0.68)) {
                segOk = false;
                break;
              }
              const segClearD = wi === 0
                ? pathIsClear(pxD, pyD, wp.x, wp.y, obstacles, Math.min(pad, 0.55), startObs.size > 0 ? startObs : null)
                : pathIsClear(pxD, pyD, wp.x, wp.y, obstacles, Math.min(pad, 0.575));
              if (!segClearD) {
                segOk = false;
                break;
              }
              pxD = wp.x;
              pyD = wp.y;
            }
            if (!segOk) continue;
            const endPose = simEscapePose(seqD, 1000);
            if (!endPose) continue;
            const subPlan = findPath([endPose.x, endPose.y], [tx, ty], "agf", {
              ...opts,
              heading: endPose.heading,
              validateFullRoute: false,
              _skipCloseAlign: true,
              _skipSubdivide: needCloseTargetAlign,
              _noRescue: true,
              _allowTargetRescues: true,
            }, turnSets);
            const verified = tryVerifiedCandFast([...seqD, ...subPlan]);
            if (verified) return verified;
            const fullSub = findPath([endPose.x, endPose.y], [tx, ty], "agf", {
              ...opts,
              heading: endPose.heading,
              validateFullRoute: true,
              _noRescue: opts._noRescue || seqD.length > 1,
              _noStandDrift: true,
              _allowTargetRescues: true,
              _returnEmptyOnFail: true,
            }, turnSets);
            if (fullSub.length > 0) {
              const comb = [...seqD, ...fullSub];
              if (isFullRouteClear(comb)) return subdivideWaypoints(fx, fy, comb, 4.5);
              const combT = throttleTurns(comb, 0.80, 0.25);
              if (isFullRouteClear(combT)) return subdivideWaypoints(fx, fy, combT, 4.5);
            }
          }
        }
      }
      for (const fbCand of [tightThrottled, throttled, route]) {
        const fbSub = subdivideWaypoints(fx, fy, fbCand, 4.5);
        if (fbSub.length > 0 && (Number.isFinite(opts.targetHeading) || opts.targetDocking)) {
          const lastFb = fbSub[fbSub.length - 1];
          fbSub[fbSub.length - 1] = {
            ...lastFb,
            ...(Number.isFinite(opts.targetHeading) ? { heading: opts.targetHeading } : {}),
            ...(opts.targetDocking ? { docking: true } : {}),
          };
        }
        if (isAgfArcClear(
          {
            x: fx, y: fy, heading: opts.heading, speed: 0, steerAngleRad: 0,
            forkHeightM: AGF_EMPTY_TRANSIT_FORK_Z, sideShiftM: 0, mastTiltRad: 0,
            wheelSpinRad: 0, lidarSpinRad: 0,
            carriedWcid: opts.carriedWcid ?? 0,
            loaded: Boolean(opts.loaded || opts.carriedWcid),
          },
          fbSub, obstacles, AGF_SPECS.hullRadiusM, startMinDist,
          { maxSteps: 14000, speedScales: [1.0], requireArrival: true, endMinDist: minDistanceToObstacles(tx, ty, obstacles) },
        )) {
          return fbSub;
        }
      }
      if (!needCloseTargetAlign && mode === "agf" && opts.docking !== true && !opts._noRescue && !opts._candSweep32) {
        const sweepPlan = findPath([fx, fy], [tx, ty], "agf", {
          ...opts,
          validateFullRoute: true,
          _noRescue: true,
          _candSweep32: true,
          _returnEmptyOnFail: true,
        }, turnSets);
        if (sweepPlan.length > 0) return sweepPlan;
      }
      const nudged = tryTargetEdgeNudge();
      if (nudged) return nudged;
      if (!opts._rejectOnFail || opts._returnEmptyOnFail) return [];
      throw new Error(`AGF route unreachable from (${fx.toFixed(2)}, ${fy.toFixed(2)}) to (${tx.toFixed(2)}, ${ty.toFixed(2)})`);
    };

    // String-pull / shortcut clear corners from start and end
    let startIdx = 0;
    while (
      startIdx + 1 < nodePath.length &&
      !isAisleEntryNode(nodePath[startIdx]) &&
      !isZoneDBufNode(nodePath[startIdx]) &&
      !isZoneAPadCrossNode(nodePath[startIdx]) &&
      !isZoneDHwyNode(nodePath[startIdx]) &&
      !isZoneCStandPreNode(nodePath[startIdx]) &&
      checkZoneDBandSeg(fx, fy, nodePath[startIdx + 1].x, nodePath[startIdx + 1].y) &&
      pathIsClear(fx, fy, nodePath[startIdx + 1].x, nodePath[startIdx + 1].y, obstacles, pad, null, cornerTransitPad)
    ) {
      startIdx++;
    }
    let endIdx = nodePath.length - 1;
    while (
      endIdx - 1 >= startIdx &&
      !isAisleEntryNode(nodePath[endIdx]) &&
      !isZoneDBufNode(nodePath[endIdx]) &&
      !isZoneAPadCrossNode(nodePath[endIdx]) &&
      !isZoneDHwyNode(nodePath[endIdx]) &&
      !isZoneCStandPreNode(nodePath[endIdx]) &&
      checkZoneDBandSeg(nodePath[endIdx - 1].x, nodePath[endIdx - 1].y, tx, ty) &&
      pathIsClear(nodePath[endIdx - 1].x, nodePath[endIdx - 1].y, tx, ty, obstacles, pad, null, cornerTransitPad)
    ) {
      endIdx--;
    }

    const trimmed = nodePath.slice(startIdx, endIdx + 1);

    // Compare Dijkstra path length vs direct shortcut
    if (bestShortcut) {
      const dijkPts = [{ x: fx, y: fy }, ...trimmed.map((n) => ({ x: n.x, y: n.y })), { x: tx, y: ty }];
      let dijkLen = 0;
      for (let i = 0; i < dijkPts.length - 1; i++) {
        dijkLen += Math.hypot(dijkPts[i + 1].x - dijkPts[i].x, dijkPts[i + 1].y - dijkPts[i].y);
      }
      if (dijkPts.length >= 2 && Number.isFinite(opts.heading)) {
        const dijkTurn = Math.abs(wrapPi(Math.atan2(dijkPts[1].x - fx, dijkPts[1].y - fy) - opts.heading));
        dijkLen += dijkTurn * 3.0;
      }
      if (
        needArcCheck &&
        dijkPts.length >= 2 &&
        !arcClearFor(
          subdivideWaypoints(fx, fy, dijkPts.slice(1), 4.5).slice(0, useMultiWpArc ? 6 : 2),
          useMultiWpArc,
        )
      ) {
        dijkLen += 100.0;
      }
      if (enteringAisleFromOutside && trimmed.some(isAisleEntryNode)) {
        dijkLen += 2.5;
      }
      if (
        bestShortcutScore <= dijkLen ||
        trimmed.length === 0 ||
        !checkZoneDBandSeg(fx, fy, trimmed[0].x, trimmed[0].y) ||
        !checkZoneDBandSeg(trimmed[trimmed.length - 1].x, trimmed[trimmed.length - 1].y, tx, ty) ||
        !pathIsClear(fx, fy, trimmed[0].x, trimmed[0].y, obstacles, pad, null, cornerTransitPad) ||
        !pathIsClear(trimmed[trimmed.length - 1].x, trimmed[trimmed.length - 1].y, tx, ty, obstacles, pad, null, cornerTransitPad)
      ) {
        const scOut = [];
        for (let bi = 0; bi < bestShortcut.length; bi++) {
          const p = bestShortcut[bi];
          const dStart = Math.hypot(p.x - fx, p.y - fy);
          if ((p.reverse ? dStart > 0.05 : dStart > 0.35) && Math.hypot(p.x - tx, p.y - ty) > 0.35) {
            scOut.push({
              x: p.x,
              y: p.y,
              skipTol: p.skipTol ?? 0.45,
              ...(p.reverse !== undefined ? { reverse: p.reverse } : {}),
              ...(Number.isFinite(p.speedLimit) ? { speedLimit: p.speedLimit } : {}),
              ...(p._turnThrottle && Number.isFinite(p.speedLimit) ? { _turnThrottle: true } : {}),
              ...(p._noSubdivideSpeed && Number.isFinite(p.speedLimit) ? { _noSubdivideSpeed: true } : {}),
            });
          }
        }
        if (mode === "agf" && opts.laneOffset !== false && scOut.length >= 2) {
          for (let si = 0; si < scOut.length - 1; si++) {
            const a = scOut[si];
            const b = scOut[si + 1];
            if (
              Math.abs(a.x - westX) < 0.25 &&
              Math.abs(b.x - westX) < 0.25 &&
              !Number.isFinite(a.speedLimit) &&
              !Number.isFinite(b.speedLimit) &&
              a.y >= northY &&
              b.y >= northY &&
              Math.abs(b.y - a.y) > 4.0
            ) {
              const dir = b.y < a.y ? -1 : +1; // southbound -> west (-0.75), northbound -> east (+0.75)
              const shiftedX = westX + dir * 0.75;
              if (
                pathIsClear(si === 0 ? fx : scOut[si - 1].x, si === 0 ? fy : scOut[si - 1].y, shiftedX, a.y, obstacles, 0.55, null, cornerTransitPad) &&
                pathIsClear(shiftedX, a.y, shiftedX, b.y, obstacles, 0.55, null, cornerTransitPad)
              ) {
                a.x = shiftedX;
                if (!enteringAisleFromOutside) b.x = shiftedX;
              }
            }
          }
        }
        for (let si = 0; si < scOut.length; si++) {
          const p = scOut[si];
          if (p._turnThrottle && !p.reverse && Number.isFinite(p.speedLimit) && p.speedLimit >= 1.25) {
            const pA = si === 0 ? { x: fx, y: fy } : scOut[si - 1];
            const pB = si + 1 < scOut.length ? scOut[si + 1] : { x: tx, y: ty };
            const l1 = Math.hypot(p.x - pA.x, p.y - pA.y);
            const l2 = Math.hypot(pB.x - p.x, pB.y - p.y);
            if (l1 > 0.25 && l2 > 0.25) {
              const tr = Math.abs(wrapPi(Math.atan2(pB.x - p.x, pB.y - p.y) - Math.atan2(p.x - pA.x, p.y - pA.y)));
              if (tr < 0.45 && (si + 1 < scOut.length || l2 > 2.5)) {
                delete p.speedLimit;
                delete p._turnThrottle;
              }
            }
          }
        }
        scOut.push({ x: tx, y: ty });
        return finalizeAgfRoute(scOut);
      }
    }

    // Prepend 1- or 2-point corner-clearance bypass if first segment from (fx, fy) intersects an obstacle
    const rawPts = [{ x: fx, y: fy }];
    if (trimmed.length > 0 && !pathIsClear(fx, fy, trimmed[0].x, trimmed[0].y, obstacles, 0.55)) {
      const targetPt = trimmed[0];
      for (let i = 0; i < obstacles.length; i++) {
        const b = obstacles[i];
        if (!segmentIntersectsObstacle2D(fx, fy, targetPt.x, targetPt.y, b, 0.55)) continue;
        const margin = (mode === "agf" && (b.kind === "rack" || b.kind === "charger")) ? 2.4 : 1.6;
        const wideX = (mode === "agf" && (b.kind === "rack" || b.kind === "charger")) ? 2.8 : 2.4;
        const curH = Number.isFinite(opts.heading) ? opts.heading : null;
        const cw = (lx, ly) => (b.obb ? (() => { const [wx, wy] = localToWorld2D(lx, ly, b.obb.cx, b.obb.cy, b.obb.heading); return { x: wx, y: wy }; })() : { x: lx, y: ly });
        const xL = b.obb ? -b.obb.halfW : b.x0;
        const xR = b.obb ? b.obb.halfW : b.x1;
        const yB = b.obb ? -b.obb.halfL : b.y0;
        const yT = b.obb ? b.obb.halfL : b.y1;
        const singleCands = [
          [ cw(xL - margin, yB - margin) ],
          [ cw(xR + margin, yB - margin) ],
          [ cw(xL - margin, yT + margin) ],
          [ cw(xR + margin, yT + margin) ],
          [ cw(xL - wideX, yT - 1.2), cw(xL - margin, yB - margin) ],
          [ cw(xR + wideX, yT - 1.2), cw(xR + margin, yB - margin) ],
          [ cw(xL - wideX, yB + 1.2), cw(xL - margin, yT + margin) ],
          [ cw(xR + wideX, yB + 1.2), cw(xR + margin, yT + margin) ],
          [ cw(xL - margin, yT + margin), cw(xL - margin, yB - margin) ],
          [ cw(xR + margin, yT + margin), cw(xR + margin, yB - margin) ],
        ];
        let bestSeq = null;
        let bestScore = Infinity;
        const fallbackPad = Math.min(pad, 0.62);
        for (const seq of singleCands) {
          let ok = pathIsClear(fx, fy, seq[0].x, seq[0].y, obstacles, fallbackPad);
          if (ok && seq.length === 2) {
            ok = pathIsClear(seq[0].x, seq[0].y, seq[1].x, seq[1].y, obstacles, fallbackPad) &&
              pathIsClear(seq[1].x, seq[1].y, targetPt.x, targetPt.y, obstacles, fallbackPad);
          } else if (ok) {
            ok = pathIsClear(seq[0].x, seq[0].y, targetPt.x, targetPt.y, obstacles, fallbackPad);
          }
          if (!ok) continue;
          let len = Math.hypot(seq[0].x - fx, seq[0].y - fy);
          if (seq.length === 2) len += Math.hypot(seq[1].x - seq[0].x, seq[1].y - seq[0].y);
          const last = seq[seq.length - 1];
          len += Math.hypot(targetPt.x - last.x, targetPt.y - last.y);
          if (curH !== null) {
            const turn = Math.abs(wrapPi(Math.atan2(seq[0].x - fx, seq[0].y - fy) - curH));
            len += turn * 4.0;
          }
          if (len < bestScore) {
            bestScore = len;
            bestSeq = seq;
          }
        }
        if (bestSeq) {
          for (let si = 0; si < bestSeq.length; si++) {
            const pt = bestSeq[si];
            const dPt = Math.hypot(pt.x - fx, pt.y - fy);
            if (dPt > 0.6) {
              const turnFromStart = si === 0 && curH !== null
                ? Math.abs(wrapPi(Math.atan2(pt.x - fx, pt.y - fy) - curH))
                : 0;
              rawPts.push(dPt < 3.8 && turnFromStart > 1.1 ? { ...pt, speedLimit: 1.2 } : pt);
            }
          }
          break;
        }
      }
    }
    for (const n of trimmed) rawPts.push({ x: n.x, y: n.y });
    if (
      isZoneDTarget &&
      trimmed.length > 0 &&
      isZoneDHwyNode(trimmed[trimmed.length - 1]) &&
      Math.abs(tx - trimmed[trimmed.length - 1].x) > 0.35
    ) {
      if (isSouthOfChargers) {
        rawPts.push({ x: trimmed[trimmed.length - 1].x, y: ty, skipTol: 0.45 });
      } else {
        rawPts.push({ x: tx, y: zoneDHwyY, skipTol: 0.45 });
      }
    }
    if (rawPts.length > 1) {
      const endFrom = rawPts[rawPts.length - 1];
      if (!pathIsClear(endFrom.x, endFrom.y, tx, ty, obstacles, 0.55)) {
        for (let i = 0; i < obstacles.length; i++) {
          const b = obstacles[i];
          if (endObs.has(b)) continue;
          if (!segmentIntersectsObstacle2D(endFrom.x, endFrom.y, tx, ty, b, 0.55)) continue;
          const margin = (mode === "agf" && (b.kind === "rack" || b.kind === "charger")) ? 2.4 : 1.6;
          const wideX = (mode === "agf" && (b.kind === "rack" || b.kind === "charger")) ? 2.8 : 2.4;
          const cw = (lx, ly) => (b.obb ? (() => { const [wx, wy] = localToWorld2D(lx, ly, b.obb.cx, b.obb.cy, b.obb.heading); return { x: wx, y: wy }; })() : { x: lx, y: ly });
          const xL = b.obb ? -b.obb.halfW : b.x0;
          const xR = b.obb ? b.obb.halfW : b.x1;
          const yB = b.obb ? -b.obb.halfL : b.y0;
          const yT = b.obb ? b.obb.halfL : b.y1;
          const endCands = [
            [ cw(xL - margin, yB - margin) ],
            [ cw(xR + margin, yB - margin) ],
            [ cw(xL - margin, yT + margin) ],
            [ cw(xR + margin, yT + margin) ],
            [ cw(xL - wideX, yT - 1.2), cw(xL - margin, yB - margin) ],
            [ cw(xR + wideX, yT - 1.2), cw(xR + margin, yB - margin) ],
            [ cw(xL - wideX, yB + 1.2), cw(xL - margin, yT + margin) ],
            [ cw(xR + wideX, yB + 1.2), cw(xR + margin, yT + margin) ],
            [ cw(xL - margin, yT + margin), cw(xL - margin, yB - margin) ],
            [ cw(xR + margin, yT + margin), cw(xR + margin, yB - margin) ],
          ];
          let bestEndSeq = null;
          let bestEndScore = Infinity;
          const fallbackPad = Math.min(pad, 0.62);
          for (const seq of endCands) {
            let ok = pathIsClear(endFrom.x, endFrom.y, seq[0].x, seq[0].y, obstacles, fallbackPad);
            if (ok && seq.length === 2) {
              ok = pathIsClear(seq[0].x, seq[0].y, seq[1].x, seq[1].y, obstacles, fallbackPad) &&
                pathIsClear(seq[1].x, seq[1].y, tx, ty, obstacles, fallbackPad);
            } else if (ok) {
              ok = pathIsClear(seq[0].x, seq[0].y, tx, ty, obstacles, fallbackPad);
            }
            if (!ok) continue;
            let len = Math.hypot(seq[0].x - endFrom.x, seq[0].y - endFrom.y);
            if (seq.length === 2) len += Math.hypot(seq[1].x - seq[0].x, seq[1].y - seq[0].y);
            const last = seq[seq.length - 1];
            len += Math.hypot(tx - last.x, ty - last.y);
            if (len < bestEndScore) {
              bestEndScore = len;
              bestEndSeq = seq;
            }
          }
          if (bestEndSeq) {
            for (const pt of bestEndSeq) {
              if (Math.hypot(pt.x - endFrom.x, pt.y - endFrom.y) > 0.6 && Math.hypot(tx - pt.x, ty - pt.y) > 0.6) {
                rawPts.push(pt);
              }
            }
            break;
          }
        }
      }
    }
    rawPts.push({ x: tx, y: ty });
    // String-pull intermediate vertices to eliminate unnecessary zig-zags while staying clear of obstacles
    for (let iter = 0; iter < rawPts.length; iter++) {
      let removed = false;
      for (let i = 1; i < rawPts.length - 1; i++) {
        if (isAisleEntryNode(rawPts[i]) || isZoneDBufNode(rawPts[i]) || isZoneAPadCrossNode(rawPts[i]) || isZoneDHwyNode(rawPts[i]) || isZoneCStandPreNode(rawPts[i])) continue;
        if (i === 1 && needArcCheck && !arcClearFor(rawPts.slice(2, 4))) continue;
        if (
          checkZoneDBandSeg(rawPts[i - 1].x, rawPts[i - 1].y, rawPts[i + 1].x, rawPts[i + 1].y) &&
          pathIsClear(rawPts[i - 1].x, rawPts[i - 1].y, rawPts[i + 1].x, rawPts[i + 1].y, obstacles, pad, null, cornerTransitPad)
        ) {
          rawPts.splice(i, 1);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
    if (enteringAisleFromOutside) {
      for (let i = 1; i < rawPts.length - 1; i++) {
        if (!isAisleEntryNode(rawPts[i])) continue;
        const side = Math.abs(rawPts[i].x - westX) < 0.25 ? "west" : "east";
        const suffix = buildAisleEntrySuffix(side, rawPts[i - 2]?.x ?? rawPts[i - 1].x, rawPts[i - 1].y);
        const chain = [rawPts[i - 1], ...suffix, rawPts[i + 1]];
        let ok = true;
        for (let ci = 0; ci < chain.length - 1; ci++) {
          if (!checkSegClear(chain[ci].x, chain[ci].y, chain[ci + 1].x, chain[ci + 1].y, i - 1 === 0 && ci === 0, i + 1 === rawPts.length - 1 && ci === chain.length - 2)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          rawPts[i - 1] = { ...rawPts[i - 1], skipTol: rawPts[i - 1].skipTol ?? 0.45 };
          rawPts.splice(i, 1, ...suffix);
          i += suffix.length - 1;
        }
      }
    }
    if (
      needArcCheck &&
      rawPts.length >= 2 &&
      !arcClearFor(
        subdivideWaypoints(fx, fy, rawPts.slice(1), 4.5).slice(0, useMultiWpArc ? 6 : 2),
        useMultiWpArc,
      )
    ) {
      if (rackDepartInfo) {
        const { westPrefix: westPref, eastPrefix: eastPref, westAisleExit, eastAisleExit, obliquePrefixes } = buildRackDepartPrefixes();
        const prefPairs = rawPts[1].x < fx - 0.5
          ? [[westPref, westAisleExit]]
          : rawPts[1].x > fx + 0.5
            ? [[eastPref, eastAisleExit]]
            : [[westPref, westAisleExit], [eastPref, eastAisleExit]];
        for (const ob of obliquePrefixes) {
          const sameSideExit = ob.side === "east" ? eastAisleExit : westAisleExit;
          if (ob.side === "east" ? rawPts[1].x < fx - 0.5 : rawPts[1].x > fx + 0.5) {
            prefPairs.push([ob.pref, ob.revOppExit], [ob.pref, sameSideExit]);
          } else {
            prefPairs.push([ob.pref, sameSideExit], [ob.pref, ob.revOppExit]);
          }
        }
        for (const [pref, aisleExit] of prefPairs) {
          const last = pref[pref.length - 1];
          if (!pathIsClear(fx, fy, pref[0].x, pref[0].y, obstacles, pad)) continue;
          if (
            pathIsClear(last.x, last.y, rawPts[1].x, rawPts[1].y, obstacles, pad) &&
            arcClearFor([...pref, rawPts[1]])
          ) {
            rawPts.splice(1, 0, ...pref);
            break;
          }
          const exitChain = [last, ...aisleExit, rawPts[1]];
          let exitClear = true;
          for (let ei = 0; ei < exitChain.length - 1; ei++) {
            if (!pathIsClear(exitChain[ei].x, exitChain[ei].y, exitChain[ei + 1].x, exitChain[ei + 1].y, obstacles, pad)) {
              exitClear = false;
              break;
            }
          }
          if (exitClear && arcClearFor([...pref, ...aisleExit, rawPts[1]])) {
            rawPts.splice(1, 0, ...pref, ...aisleExit);
            break;
          }
        }
      } else {
        const [fHx, fHy] = headingForward(opts.heading);
        for (const revDist of [1.8, 2.5, 1.2]) {
          const revPt = { x: fx - fHx * revDist, y: fy - fHy * revDist, reverse: true, skipTol: 0.35 };
          if (
            pathIsClear(fx, fy, revPt.x, revPt.y, obstacles, pad) &&
            checkSegClear(revPt.x, revPt.y, rawPts[1].x, rawPts[1].y, false, rawPts.length <= 2) &&
            arcClearFor([revPt, rawPts[1]])
          ) {
            rawPts.splice(1, 0, revPt);
            break;
          }
        }
      }
    }
    // Apply subtle right-hand lane offset on long multi-edge corridors (> 8 m from destination) to prevent head-on deadlocks
    const out = [];
    for (let i = 1; i < rawPts.length - 1; i++) {
      const pPrev = rawPts[i - 1];
      const pCur = rawPts[i];
      const pNext = rawPts[i + 1];
      const segLen = Math.hypot(pNext.x - pPrev.x, pNext.y - pPrev.y);
      const distToDest = Math.hypot(tx - pCur.x, ty - pCur.y);
      let px = pCur.x;
      let py = pCur.y;
      const keepOnEntrySpine = enteringAisleFromOutside && (
        Number.isFinite(pNext.speedLimit) ||
        (Math.abs(pCur.y - targetAisleY) <= 5.5 && Math.abs(pCur.x - pNext.x) < 0.25 && (Math.abs(pCur.x - westX) < 0.25 || Math.abs(pCur.x - eastX) < 0.25))
      );
      if (
        segLen > 4.0 &&
        distToDest > 8.0 &&
        opts.laneOffset !== false &&
        !Number.isFinite(pCur.speedLimit) &&
        !pCur.reverse &&
        !keepOnEntrySpine &&
        !isZoneAPadCrossNode(pCur) &&
        !(isSouthOfChargers && (Math.abs(pCur.y - ty) < 0.35 || Math.abs(pCur.x - westX) < 0.5 || Math.abs(pCur.x - eastBypassX) < 0.5)) &&
        !(isSouthOfChargersStart && (pCur.y <= oy - 38.5 || Math.abs(pCur.x - westX) < 0.5 || Math.abs(pCur.x - eastBypassX) < 0.5))
      ) {
        const h = Math.atan2(pNext.x - pPrev.x, pNext.y - pPrev.y);
        const [rx, ry] = headingRight(h);
        const offset = mode === "agf" ? 0.75 : 0.55;
        const cx = px + rx * offset;
        const cy = py + ry * offset;
        if (
          pathIsClear(pPrev.x, pPrev.y, cx, cy, obstacles, 0.55, null, cornerTransitPad) &&
          pathIsClear(cx, cy, pNext.x, pNext.y, obstacles, 0.55, null, cornerTransitPad)
        ) {
          px = cx;
          py = cy;
        }
      }
      const dStartOut = Math.hypot(px - fx, py - fy);
      if ((pCur.reverse ? dStartOut > 0.05 : dStartOut > 0.35) && Math.hypot(px - tx, py - ty) > 0.35) {
        const padTurnLimit = isZoneAPadCrossNode(pCur) ? 1.5 : pCur.speedLimit;
        out.push({
          x: px,
          y: py,
          skipTol: pCur.skipTol ?? 0.45,
          ...(pCur.reverse !== undefined ? { reverse: pCur.reverse } : {}),
          ...(Number.isFinite(padTurnLimit) ? { speedLimit: padTurnLimit } : {}),
          ...(pCur._turnThrottle && Number.isFinite(padTurnLimit) ? { _turnThrottle: true } : {}),
          ...(pCur._noSubdivideSpeed && Number.isFinite(padTurnLimit) ? { _noSubdivideSpeed: true } : {}),
        });
      }
    }
    for (let oi = 0; oi < out.length; oi++) {
      const p = out[oi];
      if (p._turnThrottle && !p.reverse && Number.isFinite(p.speedLimit) && p.speedLimit >= 1.25) {
        const pPrevOut = oi === 0 ? { x: fx, y: fy } : out[oi - 1];
        const pNextOut = oi + 1 < out.length ? out[oi + 1] : { x: tx, y: ty };
        const l1 = Math.hypot(p.x - pPrevOut.x, p.y - pPrevOut.y);
        const l2 = Math.hypot(pNextOut.x - p.x, pNextOut.y - p.y);
        if (l1 > 0.25 && l2 > 0.25) {
          const tr = Math.abs(wrapPi(Math.atan2(pNextOut.x - p.x, pNextOut.y - p.y) - Math.atan2(p.x - pPrevOut.x, p.y - pPrevOut.y)));
          if (tr < 0.45 && (oi + 1 < out.length || l2 > 2.5)) {
            delete p.speedLimit;
            delete p._turnThrottle;
          }
        }
      }
    }
    out.push({ x: tx, y: ty });

    // Subdivide segments > 5 m so pure-pursuit lookahead stays <= 5 m and turns tightly around corners
    if (mode === "agf") {
      return finalizeAgfRoute(out);
    }
    return out;
  }

  function findStrictAgfPath(fromPos, toPos, opts = {}) {
    const fx = finiteOr(fromPos?.[0] ?? fromPos?.x, 0);
    const fy = finiteOr(fromPos?.[1] ?? fromPos?.y, 0);
    const tx = finiteOr(toPos?.[0] ?? toPos?.x, 0);
    const ty = finiteOr(toPos?.[1] ?? toPos?.y, 0);
    const legDist = Math.hypot(tx - fx, ty - fy);
    const fp = findPath([fx, fy], [tx, ty], "agf", { ...opts, _rejectOnFail: true });
    if (
      !Array.isArray(fp) ||
      fp.length === 0 ||
      (fp.length === 1 && Math.hypot(fp[0].x - fx, fp[0].y - fy) <= 0.05 && legDist > 0.5)
    ) {
      throw new Error(`AGF route unreachable from (${fx.toFixed(2)}, ${fy.toFixed(2)}) to (${tx.toFixed(2)}, ${ty.toFixed(2)})`);
    }
    if (fp.length === 1 && Math.hypot(fp[0].x - tx, fp[0].y - ty) > 0.5 && !fp[0]._clampedClearTarget) {
      throw new Error(`AGF route unreachable from (${fx.toFixed(2)}, ${fy.toFixed(2)}) to (${tx.toFixed(2)}, ${ty.toFixed(2)})`);
    }
    return fp;
  }

  return { minDistanceToObstacles, isAgfArcClear, pathIsClear, subdivideWaypoints, findPath, findStrictAgfPath };
}
