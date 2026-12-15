import assert from "node:assert/strict";
import * as THREE from "three";
import { GeomAcc } from "../scene3d/vehicle/deployable_models.js";
import { addContainerRoof, addStowedContainer } from "../scene3d/vehicle/container_panels.js";
import { buildIsoContainer } from "../scene3d/vehicle/container_models.js";
import { ISO_CONTAINERS } from "../scene3d/vehicle/port_specs.js";
import { buildCompactIsoContainer, createContainerStackPool } from "../scene3d/vehicle/port_yard_crane_model.js";
import { buildContainerShip } from "../scene3d/vehicle/ship_model.js";

const paint = [0.1, 0.2, 0.3], crest = [0.09, 0.18, 0.27];
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-5, `${a} should be near ${b}`);
const triangles = g => (g.index ?? g.attributes.position).count / 3;
function bounds(g) {
  g.computeBoundingBox();
  return g.boundingBox;
}

// A ray must cross exactly one face of the pressed sheet, including
// between the original rib and the main panel. Test front faces only.
function sample(geometry, from, direction, axis, expected) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  const ray = new THREE.Raycaster(new THREE.Vector3(...from), new THREE.Vector3(...direction));
  const hits = ray.intersectObject(mesh);
  assert.equal(hits.length, 1, `shell from ${from}`);
  close(hits[0].point[axis], expected);
  mesh.material.dispose();
}

for (const wcid of [4000020, 4000021, 4000022]) {
  const spec = ISO_CONTAINERS[wcid];
  const { extW: width, extL: length, extH: h } = spec;
  const short = spec.sizeFt === 20;
  const count = short ? 20 : 40;
  const acc = new GeomAcc(3);
  addContainerRoof(acc, width - 0.12, length - 0.12, h - 0.006, 0.035, count, paint, crest);
  const roof = acc.toBufferGeometry(THREE);
  assert.equal(triangles(roof), 12 + 8 * count);
  close(bounds(roof).max.z, h - 0.001);
  const first = -length / 2 + 0.15;
  const pitch = (length - 0.3) / count;
  for (const i of [0, count / 2, count - 1]) {
    const y = first + i * pitch;
    for (const side of [-1, 1]) {
      sample(roof, [0.21, y + side * 0.041, h + 1], [0, 0, -1], "z", h - 0.0035);
    }
    sample(roof, [0.21, y + 0.1, h + 1], [0, 0, -1], "z", h - 0.006);
  }
  sample(roof, [0.21, -1, 0], [0, 0, 1], "z", h - 0.041);
  roof.dispose();

  for (const ship of [false, true]) {
    const shell = new GeomAcc();
    addStowedContainer(shell, spec, {
      ship, wallCount: short ? 12 : 24, roofCount: short ? 8 : 16,
      upper: paint, lower: crest, ribTop: crest, ribBase: paint,
    });
    const g = shell.toBufferGeometry(THREE);
    const box = bounds(g);
    close(box.max.z, h - 0.002);
    for (const side of [-1, 1]) {
      close(side > 0 ? box.max.x : box.min.x, side * (width / 2 - 0.002));
      sample(g, [side * 2, 0.01, 1], [-side, 0, 0], "x", side * (width / 2 - (ship ? 0.012 : 0.025)));
      sample(g, [0.23, side * 8, 1], [0, -side, 0], "y", side * (length / 2 - (ship ? 0.012 : 0.025)));
    }
    g.dispose();
  }
  const walkable = buildIsoContainer(THREE, wcid);
  const body = walkable.root.getObjectByName("container-body").geometry;
  assert.ok(triangles(body) <= (short ? 1110 : 1790));
  close(bounds(body).max.z, h - 0.001);
  walkable.dispose();
}

const ship = buildContainerShip(THREE);
const yard = createContainerStackPool(THREE, { useLocalPos: true, maxInstances: 4 });
for (const wcid of [4000020, 4000021, 4000022, 4000060, 4000061]) {
  const spec = ISO_CONTAINERS[wcid];
  const hc = wcid === 4000022 || wcid === 4000061;
  const short = spec.sizeFt === 20;
  const entry = { id: "slot", wcid, x: 0, y: 0, z: 0 };
  const carried = buildCompactIsoContainer(THREE, entry);
  const carriedBox = bounds(carried.mesh.geometry);
  close(carriedBox.min.z, 0);
  close(carriedBox.max.z, spec.extH);
  assert.equal(carried.isReefer, wcid >= 4000060);
  carried.dispose();

  assert.equal(ship.setContainers([entry]), 1);
  const pool = ship.containerPools[hc ? "40hc" : short ? "20ft" : "40ft"];
  assert.equal(pool.bodyInst.count, 1);
  assert.equal(pool.trimInst.count, 1);
  assert.ok(triangles(pool.bodyGeom) <= (short ? 270 : 445));
  // In particular the rods on the doors must fit between stacked boxes.
  for (const geom of [pool.bodyGeom, pool.trimGeom]) {
    const b = bounds(geom);
    assert.ok(b.min.z >= -1e-5 && b.max.z <= spec.extH + 1e-5);
    close(b.max.z, spec.extH);
  }

  yard.syncFromEntries([entry]);
  assert.equal(yard.meshes.chev40HcMesh.count, Number(hc));
  assert.equal(yard.meshes.reeferMesh.count, Number(wcid >= 4000060));
  const body = short ? yard.meshes.body20Mesh : yard.meshes.body40Mesh;
  assert.equal(body.count, 1);
  assert.ok(triangles(body.geometry) <= (short ? 365 : 605));
  const matrix = new THREE.Matrix4();
  body.getMatrixAt(0, matrix);
  close(bounds(body.geometry).clone().applyMatrix4(matrix).max.z, spec.extH);
}

// Independently check a tight view around the centre of every nonempty
// instance after a commit. The previous view may retain only empty space.
function viewAt(p) {
  const camera = new THREE.OrthographicCamera(-0.1, 0.1, 0.1, -0.1, 0.01, 6);
  camera.position.copy(p).z += 3;
  camera.updateMatrixWorld();
  return new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
}
function checkBounds(root, meshes) {
  root.updateMatrixWorld(true);
  const away = viewAt(new THREE.Vector3(-300, -50, 100));
  for (const mesh of meshes) {
    assert.ok(mesh.frustumCulled);
    assert.equal(mesh.hbIntersectsFrustum(away), false);
    assert.equal(mesh.boundingBox.isEmpty(), mesh.count === 0);
    for (let i = 0; i < mesh.count; ++i) {
      const local = new THREE.Matrix4();
      mesh.getMatrixAt(i, local);
      const box = bounds(mesh.geometry).clone().applyMatrix4(local);
      assert.ok(mesh.boundingBox.containsBox(box));
      const point = box.getCenter(new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
      const near = viewAt(point);
      assert.ok(near.intersectsObject(mesh));
      assert.ok(mesh.hbIntersectsFrustum(near));
      assert.equal(mesh.hbIntersectsFrustum(away), false);
    }
  }
}
const allYard = Object.values(yard.meshes);
const allShip = Object.values(ship.containerPools).flatMap(p => [p.bodyInst, p.trimInst]);
yard.clear();
ship.setContainers([]);
checkBounds(yard.root, allYard);
checkBounds(ship.root, allShip);
const loads = [4000020, 4000021, 4000061].map((wcid, i) => ({
  wcid, id: i, x: i * 9, y: -26, z: i * 4, heading: 0.7, localHeading: 0.7,
}));
yard.syncFromEntries(loads);
ship.setContainers(loads);
for (const angle of [0, Math.PI / 2, 2.3]) {
  for (const root of [ship.root, yard.root]) {
    root.position.set(angle * 50, -angle, 3);
    root.rotation.set(0.07, -0.12, angle, "ZYX");
  }
  checkBounds(yard.root, allYard);
  checkBounds(ship.root, allShip);
}
yard.update(1, { x: 106, heading: -1 });
yard.remove(2);
ship.setContainers([{ ...loads[0], x: 84 }]);
assert.equal(yard.meshes.reeferMesh.count, 0);
assert.ok(yard.meshes.body40Mesh.boundingBox.min.x > 90);
checkBounds(yard.root, allYard);
checkBounds(ship.root, allShip);
ship.dispose();
yard.dispose();
console.log("Container panels, door bars, stacked and refrigerated cargo passed");
