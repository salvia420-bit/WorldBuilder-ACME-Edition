// The town's anchor can be on a hill or a crease between outdoor cells.
// Drape the walking surfaces over the *same triangles* as the AC ground.
// The root, interaction range and arrival position stay in server space.
import { VERTEX_SPACING_M as STEP, cellSwToNeCut, triangleHeightInCell } from "../terrain_oracle.js";

// A civic footprint is less than a cell wide. Read at most nine heights
// once per placement, even for the compass with thousands of vertices.
function terrainPatch(root, radius, ground) {
  const { x, y, z } = root.position;
  const c = Math.cos(root.rotation.z), s = Math.sin(root.rotation.z);
  const west = Math.floor((x - radius) / STEP), east = Math.floor((x + radius) / STEP);
  const south = Math.floor((y - radius) / STEP), north = Math.floor((y + radius) / STEP);
  const heights = [], cells = [], seams = [];
  for (let i = west; i <= east + 1; i++) {
    const row = [];
    for (let j = south; j <= north + 1; j++) {
      const h = ground(i * STEP, j * STEP);
      if (!Number.isFinite(h)) return null; // streamed terrain may arrive after the fixture
      row.push(h - z);
    }
    heights.push(row);
  }
  // Local line equations a*x+b*y+d=0. The anchor/heading transform is
  // folded into each one; shared edges get the same intersection point.
  if (east > west) seams.push([c, -s, x - east * STEP]);
  if (north > south) seams.push([s, c, y - north * STEP]);
  let flat = true;
  for (let i = west; i <= east; i++) {
    const row = [], lo = heights[i - west], hi = heights[i + 1 - west];
    for (let j = south; j <= north; j++) {
      const k = j - south, a = lo[k], b = hi[k], d = lo[k + 1], e = hi[k + 1];
      const cut = cellSwToNeCut(i, j);
      row.push({ a, b, d, e, cut });
      if (Math.max(a, b, d, e) - Math.min(a, b, d, e) > 1e-5) flat = false;
      if (Math.abs(a + e - b - d) < 1e-5) continue;
      const dx = x - STEP * i, dy = y - STEP * j;
      const line = cut ? [c - s, -s - c, dx - dy] : [c + s, c - s, dx + dy - STEP];
      if (Math.abs(line[2]) < radius * Math.SQRT2) seams.push(line);
    }
    cells.push(row);
  }
  // Record the local height range actually used by the fitted floor.
  // Split vertices include creases inside the footprint. Whole terrain
  // cells would also include hills tens of metres outside the pad.
  const range = { low: 0, high: 0 };
  function height(u, v) {
    const fx = (x + c * u - s * v) / STEP, fy = (y + s * u + c * v) / STEP;
    const i = Math.floor(fx), j = Math.floor(fy);
    const cell = cells[i - west][j - south];
    const h = triangleHeightInCell(cell.a, cell.b, cell.d, cell.e, fx - i, fy - j, cell.cut);
    range.low = Math.min(range.low, h);
    range.high = Math.max(range.high, h);
    return h;
  }
  // Elevated or underground fixtures have their own support. Do not move
  // them down to unrelated terrain.
  const offset = height(0, 0);
  return { seams, height, range, skip: Math.abs(offset) > 0.5 || (flat && Math.abs(offset) < 0.001) };
}

// Split both halves in one walk. A vertex on the line belongs to both
// polygons. A triangle on the line (e.g. a vertical side wall) emits once.
function split(poly, line, emit) {
  const [a, b, d] = line;
  const signed = p => a * p[0] + b * p[1] + d;
  if (!poly.some(p => signed(p) > 1e-7) || !poly.some(p => signed(p) < -1e-7)) return emit(poly);
  const minus = [], plus = [];
  let prev = poly[poly.length - 1], f = signed(prev);
  for (const p of poly) {
    const g = signed(p);
    if ((f < -1e-7 && g > 1e-7) || (f > 1e-7 && g < -1e-7)) {
      const t = f / (f - g);
      const q = prev.map((n, i) => n + t * (p[i] - n));
      minus.push(q);
      plus.push(q);
    }
    if (g <= 1e-7) minus.push(p);
    if (g >= -1e-7) plus.push(p);
    prev = p;
    f = g;
  }
  if (minus.length >= 3) emit(minus);
  if (plus.length >= 3) emit(plus);
}

function drape(grade, attrs, anchors, out) {
  const pos = attrs.position.array, col = attrs.color.array, nor = attrs.normal.array;
  const vertex = i => [pos[i], pos[i + 1], pos[i + 2], col[i], col[i + 1], col[i + 2]];
  function emit(poly, layer) {
    if (layer < grade.seams.length) {
      split(poly, grade.seams[layer], p => emit(p, layer + 1));
      return;
    }
    const points = poly.map(([x, y, z]) => [x, y, z + grade.height(x, y)]);
    const colors = poly.map(p => p.slice(3));
    for (let i = 2; i < poly.length; i++) {
      out.tri(points[0], points[i - 1], points[i], colors[0], colors[i - 1], colors[i]);
    }
  }
  // The hearth has one level sill. Allow the foot to follow the hill,
  // raising the sill only when the uphill edge would bury it.
  const lifts = anchors.map(pin => {
    let z = grade.height(pin.x, pin.y);
    if (pin.levelRadius) {
      for (let i = 0; i < 12; i++) {
        const a = i * Math.PI / 6;
        const edge = grade.height(pin.x + pin.levelRadius * Math.cos(a), pin.y + pin.levelRadius * Math.sin(a));
        z = Math.max(z, edge - 0.12);
      }
    }
    return z;
  });
  let k = 0;
  for (let i = 0; i < pos.length; i += 9) {
    while (k < anchors.length && i >= anchors[k].end) k++;
    const pin = anchors[k];
    if (!pin || i < pin.start) {
      emit([vertex(i), vertex(i + 3), vertex(i + 6)], 0);
      continue;
    }
    // Posts, lights and the kiosk remain upright on the graded foundation.
    const dz = lifts[k];
    for (let j = i; j < i + 9; j += 3) {
      const [x, y, z] = vertex(j);
      const lift = z <= pin.foot ? grade.height(x, y) : dz;
      out.pushVert([x, y, z + lift], nor.subarray(j, j + 3), col.subarray(j, j + 3));
    }
  }
}

export function fitCivicGround(t, model, radius, parts, makeAcc) {
  let pose = null;
  const originals = parts.map(([m]) => m.geometry.attributes);
  model.fitGround = ground => {
    const root = model.root, { x, y, z } = root.position, yaw = root.rotation.z;
    if (pose && pose.x === x && pose.y === y && pose.z === z && pose.yaw === yaw) return true;
    if (![x, y, z, yaw].every(Number.isFinite)) return false;
    const grade = terrainPatch(root, radius, ground);
    if (!grade) return false;
    if (!grade.skip || pose?.fitted) {
      for (let i = 0; i < parts.length; i++) {
        const [mesh, pins] = parts[i];
        const acc = makeAcc();
        if (grade.skip) {
          const a = originals[i];
          acc.pos = a.position.array;
          acc.nor = a.normal.array;
          acc.col = a.color.array;
        } else {
          drape(grade, originals[i], pins, acc);
        }
        const old = mesh.geometry;
        mesh.geometry = acc.toBufferGeometry(t);
        old.dispose();
      }
    }
    model.floorRange = grade.skip ? null : grade.range;
    pose = { x, y, z, yaw, fitted: !grade.skip };
    return true;
  };
  return model;
}
