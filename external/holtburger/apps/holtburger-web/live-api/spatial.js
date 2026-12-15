import { worldX, worldY, worldToOutdoorCell, isEnvCellId } from "../rynth/nav_frame.js";
import { probeFromSession, probeSegment } from "../rynth/sweep_probe.js";
import { invalid, unsupported } from "./contract.mjs";

export function globalPoint({ landblockId, coords }) {
  return { x: worldX(landblockId, coords.x), y: worldY(landblockId, coords.y), z: coords.z };
}

export function delta(from, to) {
  const a = globalPoint(from), b = globalPoint(to);
  return { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
}

export function distance(from, to) {
  if (!from?.landblockId || !to?.landblockId) return null;
  const { x, y, z } = delta(from, to);
  return Math.hypot(x, y, z);
}

// Upstream stores signed degrees from 102.0 and prints the edge of the
// 24 m cell. The web map uses the centre convention (101.95) on both axes.
export function outdoor(position) {
  if (!position?.landblockId || isEnvCellId(position.landblockId)) return null;
  const { x, y, z } = globalPoint(position);
  const lat = y / 240 - 102, lon = x / 240 - 102;
  const magnitude = d => Math.max(0, Math.abs(d) - 0.05).toFixed(1);
  const label = magnitude(lat) + (lat < 0 ? "S" : "N") + ", " + magnitude(lon) + (lon < 0 ? "W" : "E");
  return { lat, lon, alt: z, label };
}

function fromDegrees(h, lat, lon) {
  const wx = (lon + 102) * 240, wy = (lat + 102) * 240;
  if (!(Math.min(wx, wy) >= 0 && Math.max(wx, wy) < 255 * 192)) throw invalid("Coordinates outside Dereth");
  const height = h.terrainHeightAt(wx, wy);
  const terrainResident = Number.isFinite(height);
  const { lb, x, y, z } = worldToOutdoorCell(wx, wy, terrainResident ? height : 0);
  const position = { landblockId: lb, coords: { x, y, z } };
  return { position, outdoorCoords: outdoor(position), terrainResident };
}

export function convert(h, { position, coords }) {
  if ((coords == null) === (position == null)) throw invalid("Specify either coords or position");
  if (position) {
    const outdoorCoords = outdoor(position);
    if (!outdoorCoords) throw invalid("Expected an outdoor cell");
    return { position, outdoorCoords, terrainResident: false };
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*([ns])\s*,?\s*(\d+(?:\.\d+)?)\s*([ew])\s*$/i.exec(coords);
  if (!m) throw invalid("Expected outdoor coordinates such as 42.3N, 15.8E");
  return fromDegrees(h, (Number(m[1]) + .05) * (/s/i.test(m[2]) ? -1 : 1),
    (Number(m[3]) + .05) * (/w/i.test(m[4]) ? -1 : 1));
}

export function readWaypoint(h, wp) {
  if (!wp) return null;
  const { position, outdoorCoords: { lat, lon, label } } = fromDegrees(h, wp.ns - .05, wp.ew - .05);
  return { position, lat, lon, coords: label, label: wp.label || label };
}

function probe(h, pose, spec, ray, doors) {
  const { to, radius = .35, heightOffset } = spec;
  const from = spec.from ?? pose;
  if (!from?.landblockId || !to.landblockId) throw invalid("A non-null cell is required");
  if (isEnvCellId(from.landblockId) !== isEnvCellId(to.landblockId)) throw unsupported("Mixed indoor and outdoor probes");
  if (!ray && (radius != null && (radius < .01 || radius > 5) || heightOffset < -5 || heightOffset > 10)) {
    throw invalid("Invalid sphere radius or height offset");
  }
  const origin = { lb: from.landblockId, ...from.coords };
  const end = { lb: to.landblockId, ...to.coords };
  if (!spec.from && heightOffset == null) origin.z += ray ? 1.5 : .5;
  const cellIds = h.getRenderSet(1);
  const hit = probeSegment(probeFromSession(h), origin, end, {
    radius: ray ? .001 : (radius ?? .35), zOffset: heightOffset ?? 0, cellIds,
  });
  const anchor = (origin.lb | 0xffff) >>> 0;
  const door = doors && doors(globalPoint(from), globalPoint(to));
  const doorHit = door && (!hit.blocked || door.t * hit.segMeters < hit.atMeters);
  const fraction = doorHit ? door.t : hit.blocked && hit.segMeters > 0 ? hit.atMeters / hit.segMeters : 1;
  const d = delta(from, to);
  const point = { x: origin.x + d.x * fraction, y: origin.y + d.y * fraction,
    z: origin.z + (heightOffset ?? 0) + (end.z - origin.z) * fraction };
  // The browser exposes resident meshes but no coverage proof for the
  // whole segment. A miss cannot certify a traversable corridor.
  const common = { anchor, uncovered: true, normal: hit.normal };
  if (doorHit) return { anchor, uncovered: true, entityGuid: door.door, hit: true, point, distance: fraction * hit.segMeters };
  return ray ? { ...common, hit: hit.blocked, point: hit.blocked ? point : null, distance: hit.atMeters }
    : { ...common, blocked: hit.blocked, point, fraction };
}

export function spatialPreview(h, pose, spec, doors) {
  const { kind } = spec;
  if (kind === "outdoor-coords") return { kind, ...convert(h, spec) };
  if (kind === "sphere-sweep") return { kind, ...probe(h, pose, spec, false) };
  if (kind !== "raycast") throw unsupported("Preview " + kind + " with these options");
  if (!spec.rays.length || spec.rays.length > 64) throw invalid("Send 1 to 64 rays");
  return { kind, results: spec.rays.map(ray => probe(h, pose, ray, true, doors)) };
}
