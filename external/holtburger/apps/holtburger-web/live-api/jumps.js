import { isEnvCellId } from "../rynth/nav_frame.js";
import { center, triangle, geometry, floorAt } from "./cells.js";
import { distance, globalPoint } from "./spatial.js";
import { bounded, outdoors, sweep, intersection, obstructions } from "./paths.js";
import { invalid } from "./contract.mjs";

function solver(s, from, hypothetical, cells) {
  const profile = s.h.liveJumpProfile?.();
  const a = globalPoint(from), indoor = isEnvCellId(from.landblockId);
  const airborne = !hypothetical && s.host.TryGetPlayerPoseLive()?.isOnGround === false;
  const zones = obstructions(s, { avoidPortals: false });
  const ids = indoor ? [...(cells?.keys() ?? s.h.getRenderSet(1))] : null;
  return p => {
    const target = p.target, b = globalPoint(target);
    let attempts = 0;
    const fail = reason => ({ reachable: false, attempts, reason });
    if (!from.landblockId || !target.landblockId || indoor !== isEnvCellId(target.landblockId) ||
        indoor && (from.landblockId >>> 16) !== (target.landblockId >>> 16)) return fail("invalid-target");
    if (airborne) return fail("airborne");
    if (!profile?.length || !profile[0]) return fail("body-unavailable");
    const [speed, vzMax, burden] = profile;
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, span = Math.hypot(dx, dy);
    if (p.normal && p.normal.z < .66417414 * Math.hypot(p.normal.x, p.normal.y, p.normal.z)) return fail("non-walkable-target");
    if (span < .001 && Math.abs(dz) < .001) return fail("invalid-target");
    if (burden >= 2 || span > 100) return fail("out-of-range");
    if (p.power != null) bounded(p.power, 1, .001, 1);
    if (indoor) {
      const support = floorAt(cells?.get(target.landblockId), target.coords);
      if (support == null) return fail("collision-unavailable");
      if (Math.abs(support - b.z) > .35) return fail("non-walkable-target");
    } else {
      const terrain = s.h.terrainHeightAt(b.x, b.y);
      if (!Number.isFinite(terrain)) return fail("collision-unavailable");
      const deck = s.h.probeContainerSurface?.(b.x, b.y, b.z + .35);
      if (Math.abs(terrain - b.z) > .35 && !(deck && Math.abs(deck.z - b.z) <= .35)) return fail("non-walkable-target");
    }
    let reason = "insufficient-power";
    // ACE's height floor is 0.35 m. The descending root fixes flight time
    // and hence the exact planar velocity required to land at the target.
    for (let i = 0; i <= (p.power == null ? 50 : 0); i++) {
      attempts++;
      const power = p.power ?? Math.max(.001, i / 50);
      const vz = Math.sqrt(Math.max(19.6 * .35, vzMax * vzMax * power));
      const discriminant = vz * vz - 19.6 * dz;
      if (discriminant < 0) continue;
      const duration = (vz + Math.sqrt(discriminant)) / 9.8;
      if (span > speed * duration) { reason = p.power == null ? "out-of-range" : "insufficient-power"; continue; }
      if (duration > 6) return fail("flight-horizon-exhausted");
      const trajectory = [from], steps = Math.ceil(duration * 30);
      let obstructed = false;
      for (let k = 1; k <= steps; k++) {
        const f = k / steps, t = f * duration;
        const x = a.x + dx * f, y = a.y + dy * f, z = a.z + vz * t - 4.9 * t * t;
        const pos = k === steps ? target : indoor ?
          { landblockId: from.landblockId, coords: { x: from.coords.x + dx * f, y: from.coords.y + dy * f, z } } : outdoors(x, y, z);
        if (!indoor) {
          const terrain = s.h.terrainHeightAt(x, y);
          if (!Number.isFinite(terrain)) return fail("collision-unavailable");
          if (z < terrain - .05) { obstructed = true; break; }
        }
        const previous = trajectory.at(-1);
        if (intersection(globalPoint(previous), { x, y, z }, zones, .35) ||
            sweep(s.h, previous, pos, .32, .4, ids).blocked ||
            sweep(s.h, previous, pos, .32, 1.48, ids).blocked) { obstructed = true; break; }
        trajectory.push(pos);
      }
      if (obstructed) { reason = "blocked"; continue; }
      return { reachable: true, attempts, power, apexZ: a.z + vz * vz / 19.6,
        flightDurationMs: Math.round(duration * 1000), landedPosition: target,
        ...(p.includeTrajectory ? { trajectory } : {}) };
    }
    return fail(reason);
  };
}

export function jumpPreview(s, p) {
  const from = p.from ?? s.position();
  const cells = isEnvCellId(from.landblockId) ? geometry(s.h, from.landblockId) : null;
  return { kind: "jump-to", ...solver(s, from, !!p.from, cells)(p) };
}

export class Jump {
  constructor(session) { this.session = session; }
  start(c, id) {
    const s = this.session;
    if (this.status) throw invalid("A jump is in progress");
    const plan = jumpPreview(s, c);
    if (!plan.reachable) throw invalid("Cannot reach landing point (" + plan.reason + ")");
    if (!s.h.canJumpNow()) throw invalid("Cannot jump from this position");
    s.navigation.stop();
    const { x, y, z } = globalPoint(c.target);
    s.h.liveJumpTo(plan.power, x, y, z);
    this.status = { correlationId: id, power: plan.power, target: c.target };
    this.airborne = false;
    this.started = performance.now();
    this.timeout = plan.flightDurationMs + 2500;
  }
  tick(now) {
    if (!this.status) return;
    const ground = this.session.host.TryGetPlayerPoseLive()?.isOnGround;
    if (ground === false) this.airborne = true;
    if (this.airborne && ground) return this.finish("landed");
    if (now - this.started > this.timeout) this.finish(this.airborne ? "timed-out" : "rejected-launch");
  }
  finish(outcome) {
    if (!this.status) return;
    const { correlationId, target, power } = this.status;
    this.status = null;
    const position = this.session.position();
    const finished = { correlationId, power, predictedLanding: target, position, outcome, origin: "automation",
      matchedTarget: outcome === "landed" && !!position && distance(position, target) < 1 };
    this.session.emit("movement", { kind: "jump-finished", finished });
    this.session.settled(correlationId, { kind: "jump", ...finished });
  }
}

function pad(id, points) {
  const boundsMin = {}, boundsMax = {};
  for (const axis of ["x", "y", "z"]) {
    boundsMin[axis] = Math.min(...points.map(v => v[axis]));
    boundsMax[axis] = Math.max(...points.map(v => v[axis]));
  }
  return { position: { landblockId: id, coords: center(points) }, boundsMin, boundsMax, ...triangle(points) };
}

export function surfaces(s, p) {
  const origin = p.center ?? s.position(), ref = globalPoint(origin);
  const radius = bounded(p.radius, 15, 1, 48), clearance = bounded(p.clearanceRadius, .35, .15, 1);
  const limit = bounded(p.limit, 64, 1, 256);
  if (p.minZOffset > p.maxZOffset) throw invalid("Invalid height interval");
  const pads = [], indoor = isEnvCellId(origin.landblockId);
  const cells = indoor || p.cellIds ? geometry(s.h, origin.landblockId) : null;
  const selected = p.cellIds ?? (indoor ? [...cells.keys()] : []);
  if (p.cellIds && (!selected.length || selected.length > 64 || selected.some(id => !cells.has(id)))) throw invalid("Select 1 to 64 resident cells");
  const add = row => {
    const a = row.position, dz = a.coords.z - ref.z, pt = globalPoint(a);
    if (dz < (p.minZOffset ?? -Infinity) || dz > (p.maxZOffset ?? Infinity)) return;
    if (!p.cellIds && Math.hypot(pt.x - ref.x, pt.y - ref.y) > radius) return;
    if (row.area < Math.PI * clearance ** 2 || row.normal.z < .66417414) return;
    pads.push(row);
  };
  for (const id of selected) for (const points of cells.get(id).floors) add(pad(id, points));
  if (!indoor && !p.cellIds) {
    const step = Math.max(2, radius / 10);
    for (let i = -10; i <= 10; i++) for (let j = -10; j <= 10; j++) {
      const x = ref.x + step * i, y = ref.y + step * j;
      if (Math.hypot(i, j) * step > radius) continue;
      const z = s.h.terrainHeightAt(x, y);
      if (!Number.isFinite(z)) continue;
      const position = outdoors(x, y, z), half = step / 2;
      const points = [[-half,-half],[half,-half],[half,half],[-half,half]].map(([dx,dy]) => ({
        x: position.coords.x + dx, y: position.coords.y + dy, z: s.h.terrainHeightAt(x + dx, y + dy),
      }));
      if (points.every(v => Number.isFinite(v.z))) add({ ...pad(position.landblockId, points), position, area: step * step });
      const deck = s.h.probeContainerSurface?.(x, y, ref.z + (p.maxZOffset ?? 20));
      if (deck && deck.z > z + .1) add({ ...pad(position.landblockId, points.map(v => ({ ...v, z: deck.z }))),
        area: step * step, normal: { x: deck.normalX, y: deck.normalY, z: deck.normalZ } });
    }
  }
  pads.sort((a, b) => distance(origin, a.position) - distance(origin, b.position));
  const solve = p.checkJumpReachable && solver(s, p.from ?? s.position(), !!p.from, cells);
  const surfaces = [];
  for (const row of pads) {
    const a = row.position, b = { ...a, coords: { ...a.coords, z: a.coords.z + Math.max(0, 1.8 - 2 * clearance) } };
    if (sweep(s.h, a, b, clearance, clearance + .04, selected).blocked) continue;
    if (surfaces.length === limit) return { kind: p.kind, surfaces, truncated: true };
    if (solve) {
      const { attempts, flightDurationMs, ...jump } = solve({ target: a, normal: row.normal });
      row.jump = jump;
    }
    surfaces.push(row);
  }
  return { kind: p.kind, surfaces, truncated: false };
}
