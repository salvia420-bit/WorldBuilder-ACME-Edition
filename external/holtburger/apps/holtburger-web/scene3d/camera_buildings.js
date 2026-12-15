// A building's visible shell can extend beyond its AC physics polygons.
// For example, the north eaves of 01000bfe cover the Nanto South depot
// camera even after the normal viewer sphere sweep. Only shorten an eye
// when an opaque face actually crosses the remaining pivot-to-eye line.
import { BackSide, Box3, DoubleSide, FrontSide, Matrix4, Ray, Raycaster, Vector3 } from "three";

// Batching detaches surface meshes and the material LRU can evict a
// surface while its building is still in view (e.g. Rithwic). Record
// the render side before that happens, without retaining any materials.
// The live placement map owns membership, including park and unpark.
const shells = new WeakMap();
const ray = new Ray();
const a = new Vector3(), b = new Vector3(), c = new Vector3(), hit = new Vector3();

function opaque(mat) {
  return mat?.visible && mat.colorWrite && !mat.transparent && !(mat.alphaTest > 0) &&
    !mat.alphaHash && mat.opacity >= 1 && !mat.wireframe;
}

export function registerBuildingShell(group) {
  // Only static single GfxObjs have identity part transforms. Keep
  // articulated setups, doors and interiors on the physics path.
  if ((group.userData.modelId >>> 24) !== 1 || group.children.length !== 1) return;
  const faces = [];
  let radius = 0;
  for (const { geometry, material: mat, visible } of group.children[0].children) {
    if (!visible || !opaque(mat)) continue;
    if (!geometry?.attributes?.position?.array?.length) continue;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const sphere = geometry.boundingSphere;
    if (!sphere || !Number.isFinite(sphere.radius)) continue;
    radius = Math.max(radius, sphere.center.length() + sphere.radius);
    faces.push({ geometry, side: mat.side });
  }
  if (faces.length) shells.set(group, { faces, radius });
}

// Props in a cell-static merge occur in runs of adjacent triangles. Skip
// whole runs on a miss. Cache only for these immutable non-indexed streams
// and only after the camera ray reaches the mesh.
const RUN = 24 * 3;
const bounds = new WeakMap();
function runBounds(pos) {
  let boxes = bounds.get(pos);
  if (boxes) return boxes;
  boxes = [];
  for (let i = 0; i < pos.count; i += RUN) {
    const box = new Box3();
    for (let j = i, n = Math.min(pos.count, i + RUN); j < n; j++) {
      box.expandByPoint(a.fromBufferAttribute(pos, j));
    }
    boxes.push(box);
  }
  bounds.set(pos, boxes);
  return boxes;
}

function nearestCrossing(geometry, side, limitSq, merged = false) {
  if (!geometry?.attributes?.position?.array?.length) return limitSq;
  const sphere = geometry.boundingSphere;
  if (sphere && !ray.intersectsSphere(sphere)) return limitSq;
  const pos = geometry.attributes.position, index = geometry.index;
  if (index && !index.array?.length) return limitSq;
  const count = index ? index.count : pos.count;
  const boxes = merged && count > RUN ? runBounds(pos) : null;
  for (let i = 0; i + 2 < count; i += 3) {
    if (boxes && i % RUN === 0 && !ray.intersectsBox(boxes[i / RUN])) {
      i += RUN - 3;
      continue;
    }
    a.fromBufferAttribute(pos, index ? index.getX(i) : i);
    b.fromBufferAttribute(pos, index ? index.getX(i + 1) : i + 1);
    c.fromBufferAttribute(pos, index ? index.getX(i + 2) : i + 2);
    const found = side === BackSide
      ? ray.intersectTriangle(c, b, a, true, hit)
      : ray.intersectTriangle(a, b, c, side !== DoubleSide, hit);
    if (!found) continue;
    const d2 = ray.origin.distanceToSquared(hit);
    if (d2 > 1e-8 && d2 < limitSq) limitSq = d2;
  }
  return limitSq;
}

/** AC world coordinates in metres. Returns the segment fraction or null. */
export function buildingSightlineT(scene, x, y, z, ex, ey, ez, radius) {
  const sites = scene?.buildingMap3d;
  if (!sites?.size || scene.buildingsGroup?.visible === false) return null;
  const dx = ex - x, dy = ey - y, dz = ez - z;
  const lenSq = dx * dx + dy * dy + dz * dz;
  if (!(lenSq > 1e-6)) return null;
  const len = Math.sqrt(lenSq);
  let nearestSq = lenSq;
  for (const group of sites.values()) {
    const shell = shells.get(group);
    if (!shell || !group.visible) continue;
    const bound = shell.radius + len;
    const px = x - group.position.x, py = y - group.position.y, pz = z - group.position.z;
    if (px * px + py * py + pz * pz > bound * bound) continue;
    // Placements in buildings.js are translated and rotated about AC Z.
    // Invert the yaw once per candidate, retaining model-local precision.
    const q = group.quaternion;
    const cos = q.w * q.w - q.z * q.z, sin = 2 * q.w * q.z;
    ray.origin.set(px * cos + py * sin, py * cos - px * sin, pz);
    ray.direction.set(dx * cos + dy * sin, dy * cos - dx * sin, dz).multiplyScalar(1 / len);
    for (const { geometry, side } of shell.faces) {
      nearestSq = nearestCrossing(geometry, side, nearestSq);
    }
  }
  return nearestSq < lenSq ? Math.max(0, Math.sqrt(nearestSq) - radius) / len : null;
}

// Crystals and dungeon furniture can extend past their physics BSP. Check
// the rendered sides from the eye back to the player, including the lower
// edge of the viewer sphere. Parallel segments keep the distance to the
// pivot valid when we shorten the camera boom. The indoor layer and the
// batcher's object-level culling sentinel must not filter these triangles.
const sight = new Raycaster();
const crossings = [];
const toLocal = new Matrix4();
export function cellSightlineT(scene, cellIds, x, y, z, ex, ey, ez, radius) {
  const cells = scene?.cellContainers3d;
  if (!cellIds?.length || !cells?.size || scene.cellsGroup?.visible === false) return null;
  const dir = sight.ray.direction.set(x - ex, z - ez, ey - y);
  const len = dir.length();
  if (!(len > radius)) return null;
  dir.multiplyScalar(1 / len);
  sight.far = len - 1e-4;
  let back = 0;
  for (let i = 0; i < cellIds.length; i++) {
    const cell = cells.get(cellIds[i] >>> 0);
    if (!cell?.visible) continue;
    for (const mesh of cell.children) {
      if (!mesh.isMesh || !mesh.visible ||
          !(mesh.userData.isCellStaticMerged || mesh.userData.isCellStatic)) continue;
      const geom = mesh.geometry;
      if (!geom?.attributes?.position?.array?.length || (geom.index && !geom.index.array?.length)) continue;
      const mats = mesh.material, multi = Array.isArray(mats);
      if (!multi && !opaque(mats)) continue;
      if (!multi && geom.userData.__cellStaticMerged && !geom.index && geom.boundingBox &&
          geom.drawRange.start === 0 && geom.drawRange.count === Infinity) {
        // Work from the pivot toward the eye and reverse face selection.
        // This finds the nearest blocker without computing a UV, normal,
        // face and world point for every hit along the boom.
        const side = mats.side === DoubleSide ? DoubleSide : mats.side === FrontSide ? BackSide : FrontSide;
        toLocal.copy(mesh.matrixWorld).invert();
        for (let k = 0; k < 2; k++) {
          ray.origin.set(x, z - k * radius, -y).applyMatrix4(toLocal);
          ray.direction.set(ex, ez - k * radius, -ey).applyMatrix4(toLocal).sub(ray.origin);
          const size = ray.direction.length();
          if (!size) continue;
          ray.direction.multiplyScalar(1 / size);
          if (!ray.intersectsBox(geom.boundingBox)) continue;
          const limit = size * (1 - back / len);
          const sq = nearestCrossing(geom, side, limit * limit, true);
          if (sq < limit * limit) back = len * (1 - Math.sqrt(sq) / size);
        }
        continue;
      }
      for (let k = 0; k < 2; k++) {
        sight.ray.origin.set(ex, ez - k * radius, -ey);
        mesh.raycast(sight, crossings);
        for (const contact of crossings) {
          if (contact.distance <= back || (multi && !opaque(mats[contact.face.materialIndex]))) continue;
          back = contact.distance;
        }
        crossings.length = 0;
      }
    }
  }
  return back > 0 ? Math.max(0, len - back - radius) / len : null;
}
