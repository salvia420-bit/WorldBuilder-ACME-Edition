// scene3d/vehicle/civic_models.js — Town Control & Civic Structures (WCID 4000090..4000095)
// AGX HDR PBR MeshStandardMaterial + 3-cascade CSM shader patch, 0 dynamic THREE.Light instances,
// draw calls <= 10, deterministic animations, Set-deduped disposal.

import * as THREE_DEFAULT from "three";
import { RETAIL_ZOOM_MAX_RADIUS } from "../camera_math.js";
import { installCsmShaderPatch } from "../materials.js";
import { CIVIC_WCID } from "./economy_specs.js";
import { fitCivicGround } from "./civic_ground.js";
import {
  GeomAcc,
  makeLinearPalette,
  makeDeployablePbrMaterial,
  makeLampsMaterial,
  disposeRootResources,
} from "./deployable_models.js";

function makeBodyMesh(t, acc, opts, name) {
  const mat = makeDeployablePbrMaterial(t, opts);
  const mesh = new t.Mesh(acc.toBufferGeometry(t), mat);
  mesh.name = name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return { mesh, mat };
}

function makeLampMesh(t, acc, emissiveIntensity, csmState, name) {
  const mat = makeLampsMaterial(t, { emissiveIntensity, roughness: 0.25 });
  mat.userData.__vfxSetKey = "lamps";
  if (csmState) installCsmShaderPatch(mat, csmState);
  const mesh = new t.Mesh(acc.toBufferGeometry(t), mat);
  mesh.name = name;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return { mesh, mat };
}

function makePalette(t) {
  return makeLinearPalette(t, {
    stone: 0x6f7378,
    darkStone: 0x45494e,
    concrete: 0x83888d,
    steel: 0x353c44,
    iron: 0x22262a,
    brass: 0xc2993c,
    gold: 0xdcb53a,
    yellow: 0xe6aa18,
    crimson: 0xa62c28,
    teal: 0x28768c,
    wood: 0x6b4c30,
    lampCyan: 0x4ae8ff,
    lampAmber: 0xffb830,
    lampCrimson: 0xff3b2f,
    lampEmber: 0xff6218,
    lampGreen: 0x35e878,
  });
}

function makeCivicController(root, wcid, lampMat, animFn) {
  let stowed = false;
  return {
    root,
    wcid,
    palletSize: "civic",
    get stowed() { return stowed; },
    setStowed(v) { stowed = Boolean(v); },
    setDeployed(v) { stowed = !Boolean(v); },
    update(state = null) {
      const s = state && typeof state === "object" ? state : {};
      const tSec = Number.isFinite(s.simTimeSec) ? s.simTimeSec : 0;
      if (lampMat) {
        lampMat.emissiveIntensity = 0.85 + 0.20 * Math.sin(tSec * 2.5);
      }
      if (animFn) animFn(s, tSec, stowed);
    },
    dispose() {
      disposeRootResources(root);
    },
  };
}

// One continuous faceted band. Shared segment endpoints avoid overlapped
// trim faces when viewed from the air.
function band(acc, radius, width, z, height, color, n = 32) {
  const ring = (i, r, h) => [Math.cos(2 * Math.PI * i / n) * r, Math.sin(2 * Math.PI * i / n) * r, h];
  for (let i = 0; i < n; i++) {
    const a = ring(i, radius, z), b = ring(i + 1, radius, z);
    const c = ring(i + 1, radius - width, z), d = ring(i, radius - width, z);
    const e = ring(i, radius, z - height), f = ring(i + 1, radius, z - height);
    const g = ring(i + 1, radius - width, z - height), h = ring(i, radius - width, z - height);
    acc.quad(a, b, c, d, color);
    acc.quad(e, f, b, a, color);
    acc.quad(g, h, d, c, color);
    acc.quad(h, g, f, e, color);
  }
}

// Does the view from the camera to the avatar pass through the marker?
// The actor and node are Z-up. The camera is Y-up, with north on -Z.
// Clip the horizontal sightline to each cylinder, then check the heights
// of the rays to the character's head and feet over the remaining segment.
function crownInSightline(node, player, eye, hidden) {
  if (!player || !eye) return false;
  const x = player.x - node.x, y = player.y - node.y;
  const dx = eye.x - player.x, dy = -eye.z - player.y;
  const eyeZ = eye.y - node.z, feet = player.z - node.z, head = feet + 1.85;
  // At a town arrival the follow camera can crop the crown to a
  // spinning sliver behind the vitals. Within the inner brass circle
  // the compass and lit posts already mark the site. Leave some slack
  // on exit so a step or a small camera correction won't flash it.
  const inside = hidden ? 1.66 : 1.46;
  // Follow distance is measured from one metre above the feet.
  const radius = RETAIL_ZOOM_MAX_RADIUS + (hidden ? 0.55 : 0.05);
  if (x * x + y * y <= inside * inside && feet >= -1 && feet <= 2.62 &&
      dx * dx + dy * dy + (eyeZ - feet - 1) ** 2 <= radius * radius) return true;
  if (Math.max(eyeZ, head) < 2.62 || Math.min(eyeZ, feet) > 4.31) return false;
  const distance2 = dx * dx + dy * dy;
  const cross = x * dy - y * dx;
  const dot = x * dx + y * dy;
  // Allow for the width of the avatar. Require a little extra clearance
  // before showing the marker again as the character or camera moves.
  const pad = hidden ? 0.38 : 0.22;
  function intersects(radius, bottom, top) {
    let near = 0, far = 1;
    if (distance2 < 1e-8) {
      if (x * x + y * y > radius * radius) return false;
    } else {
      const discriminant = radius * radius * distance2 - cross * cross;
      if (discriminant < 0) return false;
      const half = Math.sqrt(discriminant);
      near = Math.max(0, (-dot - half) / distance2);
      far = Math.min(1, (-dot + half) / distance2);
      if (near > far) return false;
    }
    const highest = head + (eyeZ - head) * (eyeZ > head ? far : near);
    const lowest = feet + (eyeZ - feet) * (eyeZ < feet ? far : near);
    return highest >= bottom && lowest <= top;
  }
  return intersects(1.04 + pad, 2.96, 3.70) || intersects(0.4 + pad, 2.62, 4.31);
}

// 4000090 — TownControlNode (Kind 56). The server anchor may also be
// the exact player arrival point. Keep the centre walkable below the crown.
function buildTownControlNode(t, csmState) {
  const root = new t.Group();
  root.name = "civic-town-control-node-root";
  const P = makePalette(t);
  const body = new GeomAcc();
  const lamps = new GeomAcc();
  const posts = [], lights = [];
  body.cone(0, 0, -0.054, 2.22, 2.09, 0.14, 32, P.darkStone);
  band(body, 2.07, 0.055, 0.028, 0.024, P.brass);
  band(body, 1.46, 0.038, 0.028, 0.024, P.brass);
  band(lamps, 1.92, 0.022, 0.03, 0.02, P.teal);

  for (let i = 0; i < 8; i++) {
    const angle = i * Math.PI / 4;
    const c = Math.cos(angle), s = Math.sin(angle);
    const along = (r, offset, z) => [c * r - s * offset, s * r + c * offset, z];
    // Eight points of a compass rose, with differently coloured facets.
    const tip = along(i % 2 ? 0.96 : 1.36, 0, 0.029);
    body.tri([0, 0, 0.029], along(0.44, -0.174, 0.029), tip, P.brass);
    body.tri([0, 0, 0.029], tip, along(0.44, 0.174, 0.029), P.teal);
    if (!(i % 2)) continue;
    // Four carved corner posts leave the cardinal paths and sightlines open.
    const x = 1.72 * c, y = 1.72 * s;
    const start = body.pos.length, light = lamps.pos.length;
    body.cone(x, y, 0.095, 0.27, 0.21, 0.19, 8, P.stone);
    body.cylinder(x, y, 0.217, 0.22, 0.055, 8, P.brass, "z");
    body.cone(x, y, 0.63, 0.181, 0.105, 0.78, 8, P.teal);
    body.cone(x, y, 1.053, 0.125, 0.184, 0.08, 8, P.brass);
    body.cylinder(x, y, 1.13, 0.156, 0.076, 8, P.steel, "z");
    lamps.cone(x, y, 1.25, 0.12, 0.015, 0.17, 8, P.lampCyan);
    posts.push({ start, end: body.pos.length, x, y, foot: 0.001 });
    lights.push({ start: light, end: lamps.pos.length, x, y });
  }
  const base = makeBodyMesh(t, body, { roughness: 0.62, metalness: 0.33, csmState }, "tcn-compass").mesh;
  root.add(base);

  const crown = new t.Group();
  crown.position.z = 3.33;
  const trim = new GeomAcc();
  band(trim, 0.94, 0.079, 0.04, 0.08, P.brass);
  for (const i of [-1, 1]) {
    trim.cone(0, i * 0.9, 0, 0.13, 0.034, 0.26, 6, P.gold);
    trim.cone(i * 0.9, 0, 0, 0.13, 0.034, 0.26, 6, P.gold);
  }
  crown.add(makeBodyMesh(t, trim, { roughness: 0.34, metalness: 0.66, csmState }, "tcn-transponder-ring").mesh);
  root.add(crown);

  // Two pyramids sharing a waist. The crystal and post lights share one draw.
  const crystalStart = lamps.pos.length;
  lights.push({ start: lamps.pos.length, end: Infinity, x: 0, y: 0 });
  const waist = (i) => [Math.cos(i * Math.PI / 3) * 0.4, Math.sin(i * Math.PI / 3) * 0.4, 3.48];
  for (let i = 0; i < 6; i++) {
    const shade = i % 2 ? P.teal : P.lampCyan;
    lamps.tri(waist(i), waist(i + 1), [0, 0, 4.31], shade, shade, P.lampCyan);
    lamps.tri(waist(i + 1), waist(i), [0, 0, 2.62], shade, shade, P.teal);
  }
  const crystalVertices = (lamps.pos.length - crystalStart) / 3;
  const { mesh, mat } = makeLampMesh(t, lamps, 0.95, csmState, "tcn-sovereign-lamps");
  root.add(mesh);
  const model = makeCivicController(root, CIVIC_WCID.TownControlNode, mat, (_s, tSec) => {
    crown.rotation.set(0.24, 0, tSec * 0.47, "ZXY");
  });
  model.setSightline = (player, eye) => {
    const hide = crownInSightline(root.position, player, eye, !crown.visible);
    crown.visible = !hide; // vfx-lint-allow: this group contains only the brass ring mesh, no lights
    // The ground ring gains triangles at terrain seams. The crystal
    // stays at the end, after all four lamps, even after refitting.
    const count = hide ? mesh.geometry.attributes.position.count - crystalVertices : Infinity;
    if (mesh.geometry.drawRange.count !== count) mesh.geometry.setDrawRange(0, count);
  };
  return fitCivicGround(t, model, 2.23, [[base, posts], [mesh, lights]], () => new GeomAcc());
}

// The kiosk stands to one side of the apron. Test the segment from
// the camera to the player's torso in the kiosk's local coordinates.
// The independently levelled sign can be well above or below the
// apron centre, so use its fitted lift when testing the height.
function kioskInSightline(root, offsetX, offsetY, lift, player, eye, hidden) {
  if (!player || !eye) return false;
  const { x, y, z } = root.position;
  // Most ticked depots are a town block away. Skip the transformed
  // tests when both endpoints are outside the pad on the same side.
  if ((player.x < x - 4 && eye.x < x - 4) || (player.x > x + 4 && eye.x > x + 4) ||
      (player.y < y - 4 && -eye.z < y - 4) || (player.y > y + 4 && -eye.z > y + 4)) return false;
  const dx = eye.x - player.x, dy = -eye.z - player.y;
  const px = player.x - x, py = player.y - y;
  const c = Math.cos(root.rotation.z), s = Math.sin(root.rotation.z);
  const ex = c * px + s * py - offsetX, ey = c * py - s * px - offsetY;
  const vx = c * dx + s * dy, vy = c * dy - s * dx;
  const bx = ex + vx, by = ey + vy;
  const base = z + lift;
  // Project shoulder width onto the kiosk's horizontal axes. A nearly
  // vertical view may see either side of the avatar.
  const arm = Math.hypot(vx, vy);
  const rx = arm < 0.15 ? 0.14 : Math.abs(vy) * 0.14 / arm;
  const ry = arm < 0.15 ? 0.14 : Math.abs(vx) * 0.14 / arm;
  // Clip the segment from the torso to the eye against the six sides.
  // Its half-width shrinks from the shoulders to zero at the camera.
  let lo, hi;
  function clip(start, end) {
    if (start > 0) {
      if (end > 0) return false;
      lo = Math.max(lo, start / (start - end));
    } else if (end > 0) {
      hi = Math.min(hi, start / (start - end));
    }
    return lo <= hi;
  }
  function intersects(w, d, low, high) {
    lo = 0;
    hi = 1;
    return clip(ex - w - rx, bx - w) && clip(-ex - w - rx, -bx - w) &&
      clip(ey - d - ry, by - d) && clip(-ey - d - ry, -by - d) &&
      clip(player.z + 0.94 - base - high, eye.y - base - high) &&
      clip(base + low - player.z - 1.74, base + low - eye.y);
  }
  // Keep a small margin while hidden to prevent flicker at the roof.
  const m = hidden ? 0.03 : 0;
  return intersects(0.41 + m, 0.67 + m, 1.846 - m, 2.061 + m) ||
    intersects(0.37 + m, 0.58 + m, 0.22, 1.12) ||
    intersects(0.16 + m, 0.565 + m, 1.09, 1.91) ||
    intersects(0.14 + m, 0.14 + m, 2.061, 2.28 + m);
}

// 4000091 — TownDepotApron (Kind 57): Logistics Marshalling Apron & Tally Kiosk
function buildTownDepotApron(t, csmState) {
  const root = new t.Group();
  root.name = "civic-town-depot-apron-root";
  const P = makePalette(t);

  const acc = new GeomAcc();
  // Keep the 20 ft bay free. The apron follows the node's height, so
  // extend the foundation below grade for small variations in the terrain.
  acc.bevelBox(0, 0, -0.106, 2.2, 3.6, 0.136, 0.17, P.darkStone);
  for (let row = 0; row < 12; row++) {
    acc.box(0, (row - 5.5) * 0.58, 0.031, 2.07, 0.284, 0.021, row % 2 ? P.stone : P.concrete);
  }
  for (const side of [-1, 1]) {
    const x = side * 1.22;
    acc.box(side * 1.34, 0, 0.048, 0.032, 2.88, 0.015, P.brass);
    for (const y of [-3.03, 3.03]) {
      acc.bevelBox(x, y, 0.071, 0.17, 0.17, 0.035, 0.033, P.iron);
      acc.bevelBox(x, y, 0.114, 0.10, 0.08, 0.036, 0.028, P.yellow);
    }
    acc.box(side * 0.75, 3.30, 0.13, 0.45, 0.09, 0.085, P.brass);
    for (const dx of [-0.28, 0, 0.28]) {
      acc.box(side * 0.75 + dx, 3.30, 0.14, 0.061, 0.095, 0.082, P.iron);
    }
  }
  // Keep the roof inside the pad and clear of Al-Jalima's gate post.
  const x = -1.77, y = -2.68;
  const kiosk = { start: acc.pos.length, end: Infinity, x, y, foot: 0.04 };
  acc.bevelBox(x, y, 0.145, 0.36, 0.6, 0.11, 0.06, P.iron);
  const apronEnd = acc.pos.length;
  acc.bevelBox(x, y, 0.65, 0.29, 0.50, 0.43, 0.05, P.wood);
  for (const d of [-1, 1]) {
    acc.box(x, y + d * 0.47, 1.05, 0.14, 0.075, 0.855, P.steel);
    acc.box(x, y + d * 0.47, 1.76, 0.16, 0.095, 0.043, P.brass);
  }
  acc.bevelBox(x, y, 1.06, 0.37, 0.58, 0.054, 0.043, P.brass);
  acc.box(x, y, 1.41, 0.075, 0.39, 0.26, P.iron);
  acc.bevelBox(x, y, 1.90, 0.41, 0.67, 0.053, 0.075, P.brass);
  acc.bevelBox(x, y, 2.00, 0.34, 0.60, 0.061, 0.055, P.teal);
  acc.cylinder(x, y, 2.09, 0.14, 0.077, 10, P.steel, "z");
  const base = makeBodyMesh(t, acc, { roughness: 0.72, metalness: 0.25, csmState }, "town-depot-apron-body").mesh;
  root.add(base);

  const lampAcc = new GeomAcc();
  lampAcc.cone(x, y, 2.20, 0.11, 0.065, 0.16, 8, P.lampAmber);
  for (let i = 0; i < 4; i++) {
    lampAcc.box(x + 0.08, y - 0.038 * i, 1.56 - i * 0.096, 0.01, 0.31 - i * 0.038, 0.018, P.lampCyan);
  }
  const { mesh: lampMesh, mat: lampMat } = makeLampMesh(t, lampAcc, 0.85, csmState, "town-depot-lamps");
  root.add(lampMesh);

  const model = makeCivicController(root, CIVIC_WCID.TownDepotApron, lampMat, null);
  // Fitting may split floor triangles. The upright kiosk is always the
  // final contiguous set of vertices, with its lights in a separate draw.
  const upperVertices = (acc.pos.length - apronEnd) / 3;
  const lampZ = lampMesh.geometry.attributes.position.getZ(0);
  model.setSightline = (player, eye) => {
    const lift = lampMesh.geometry.attributes.position.getZ(0) - lampZ;
    const hide = kioskInSightline(root, x, y, lift, player, eye, !lampMesh.visible);
    lampMesh.visible = !hide; // vfx-lint-allow: the kiosk sign mesh contains no lights
    const g = base.geometry;
    const count = hide ? g.attributes.position.count - upperVertices : Infinity;
    if (g.drawRange.count !== count) g.setDrawRange(0, count);
  };
  return fitCivicGround(t, model, 4.23, [
    [base, [kiosk]], [lampMesh, [{ start: 0, end: Infinity, x, y }]],
  ], () => new GeomAcc());
}

// 4000092 — ForwardSiegeBeacon (Kind 58): Tactical Field Siege Transponder
function buildForwardSiegeBeacon(t, csmState) {
  const root = new t.Group();
  root.name = "civic-forward-siege-beacon-root";
  const P = makePalette(t);

  const acc = new GeomAcc();
  // Tripod armored base & ground anchor spikes
  acc.cylinder(0, 0, 0.12, 0.75, 0.24, 6, P.steel, "z");
  for (let i = 0; i < 3; i++) {
    const a = (i * Math.PI * 2) / 3;
    const lx = Math.cos(a) * 0.95;
    const ly = Math.sin(a) * 0.95;
    acc.box(lx * 0.6, ly * 0.6, 0.28, 0.18, 0.18, 0.14, P.iron);
    acc.cone(lx, ly, 0.20, 0.04, 0.10, 0.40, 8, P.crimson, "z");
  }
  // Telescoping armored mast
  acc.cylinder(0, 0, 1.35, 0.16, 2.20, 10, P.steel, "z");
  acc.box(0, 0, 0.85, 0.36, 0.36, 0.32, P.crimson);
  root.add(makeBodyMesh(t, acc, { roughness: 0.44, metalness: 0.58, csmState }, "siege-beacon-mast").mesh);

  // Rotating directional transponder dish
  const dishPivot = new t.Group();
  dishPivot.position.set(0, 0, 2.55);
  const dishAcc = new GeomAcc();
  dishAcc.cone(0, 0.18, 0, 0.45, 0.14, 0.22, 14, P.brass, "y");
  dishAcc.cylinder(0, 0.40, 0, 0.05, 0.25, 8, P.iron, "y");
  dishPivot.add(makeBodyMesh(t, dishAcc, { roughness: 0.38, metalness: 0.65, csmState }, "siege-beacon-dish").mesh);
  root.add(dishPivot);

  const lampAcc = new GeomAcc();
  lampAcc.cylinder(0, 0, 2.90, 0.10, 0.18, 10, P.lampCrimson, "z");
  lampAcc.box(0, -0.37, 0.85, 0.22, 0.02, 0.08, P.lampAmber);
  const { mesh: lampMesh, mat: lampMat } = makeLampMesh(t, lampAcc, 1.05, csmState, "siege-beacon-lamps");
  root.add(lampMesh);

  return makeCivicController(root, CIVIC_WCID.ForwardSiegeBeacon, lampMat, (_s, tSec) => {
    dishPivot.rotation.z = tSec * 1.4;
  });
}

// The two powered town facilities ride on the same 20 ft skid. Recessed
// pockets, corner fittings and a raised deck fit inside the ISO footprint.
function machineDeck(body, P) {
  body.bevelBox(0, 0, 0.113, 1.201, 3.029, 0.113, 0.087, P.steel);
  body.box(0, 0, 0.23, 1.139, 2.964, 0.018, P.darkStone);
  for (const s of [-1, 1]) {
    body.box(s * 1.145, 0, 0.236, 0.037, 2.79, 0.025, P.iron);
    for (const end of [-1, 1]) {
      body.box(s * 1.062, end * 2.87, 0.239, 0.103, 0.115, 0.034, P.yellow);
      body.box(s * 1.201, end * 0.56, 0.111, 0.018, 0.157, 0.062, P.iron);
    }
  }
}

function poweredFacility(t, root, wcid, csmState, name, lamps, wheel = null) {
  const { mesh, mat } = makeLampMesh(t, lamps, 0.9, csmState, name);
  mesh.visible = false; // vfx-lint-allow: unpowered indicator mesh until the first reading
  root.add(mesh);
  return makeCivicController(root, wcid, null, (s, tSec, stowed) => {
    const online = s.online ?? ((s.onlineFlags ?? 0) & 1);
    const active = Boolean(online) && !stowed && !s.stowed && !(s.onlineFlags & 0x10);
    mesh.visible = active; // vfx-lint-allow: omit an unlit surface, no light count changes
    if (!active) return;
    mat.emissiveIntensity = 0.92 + 0.08 * Math.sin(tSec * 3.0);
    if (wheel) wheel.rotation.x = tSec * 5.5;
  });
}

// 4000093 — Town mint. An open coining press, a guarded feed tray and
// the vault door. The axle, spokes and rim turn as one draw.
function buildTownMint(t, csmState) {
  const root = new t.Group();
  root.name = "civic-town-mint-root";
  const P = makePalette(t);
  const body = new GeomAcc(), lamps = new GeomAcc();
  machineDeck(body, P);

  const y = 0.36;
  for (const x of [-0.72, 0.72]) {
    body.bevelBox(x, y, 1.255, 0.181, 0.328, 1.025, 0.073, P.teal);
    for (const z of [0.347, 2.108]) {
      body.box(x, y, z, 0.224, 0.386, 0.111, P.brass);
    }
    body.cylinder(x, y, 2.568, 0.114, 0.105, 8, P.iron, "z", false);
  }
  body.bevelBox(0, y, 2.373, 0.963, 0.42, 0.186, 0.047, P.brass);
  body.box(0, y, 0.531, 0.613, 0.377, 0.298, P.steel);
  body.cylinder(0, y, 0.91, 0.341, 0.185, 12, P.iron, "z", false);
  body.cylinder(0, y, 1.017, 0.216, 0.059, 12, P.gold, "z", false);
  body.cylinder(0, y, 1.889, 0.227, 0.63, 12, P.steel, "z", false, false);
  body.cone(0, y, 1.502, 0.298, 0.323, 0.191, 12, P.brass, "z");
  body.cylinder(0.9, y, 1.644, 0.117, 0.319, 10, P.iron, "x", false, false);
  // Stacks of blanks at the open end of the feed chute.
  body.box(0, 1.897, 0.606, 0.583, 0.822, 0.373, P.teal);
  for (const x of [-0.557, 0.557]) {
    body.box(x, 1.896, 1.032, 0.057, 0.853, 0.107, P.brass);
    for (let j = 0; j < 3; j++) {
      const h = 0.164 + j * 0.064;
      body.cylinder(x * 0.429, 1.389 + j * 0.457, 0.96 + h / 2, 0.175, h, 10, P.gold, "z", false);
    }
  }
  body.bevelBox(0, -1.621, 0.928, 0.908, 0.945, 0.69, 0.121, P.steel);
  for (const x of [-0.664, 0.664]) body.box(x, -1.617, 0.949, 0.084, 0.991, 0.738, P.brass);
  body.cylinder(0, -2.594, 0.915, 0.551, 0.133, 16, P.brass, "y", true, false);
  body.cylinder(0, -2.679, 0.915, 0.456, 0.103, 16, P.iron, "y", true, false);
  body.cylinder(0, -2.761, 0.915, 0.115, 0.138, 8, P.gold, "y", true, false);
  for (const s of [-1, 1]) {
    body.tube([0, -2.765, 0.915], [s * 0.27, -2.765, 1.185], 0.034, 0.039, 6, P.brass, P.gold, false);
    body.tube([0, -2.765, 0.915], [s * 0.27, -2.765, 0.645], 0.034, 0.039, 6, P.brass, P.gold, false);
  }
  body.box(0, -2.545, 1.544, 0.313, 0.088, 0.068, P.iron);
  lamps.box(0, -2.635, 1.544, 0.272, 0.024, 0.038, P.lampAmber);
  for (const side of [-1, 1]) {
    body.box(side * 0.91, -1.621, 1.341, 0.025, 0.342, 0.085, P.iron);
    lamps.box(side * 0.931, -1.621, 1.341, 0.027, 0.286, 0.045, P.lampAmber);
  }
  root.add(makeBodyMesh(t, body, { roughness: 0.48, metalness: 0.53, csmState }, "town-mint-body").mesh);

  const wheel = new t.Group(), rim = new GeomAcc();
  wheel.position.set(1.052, y, 1.644);
  band(rim, 0.601, 0.076, 0.087, 0.174, P.brass, 24);
  rim.cylinder(0, 0, 0, 0.148, 0.203, 12, P.teal, "z");
  rim.cylinder(0, 0, 0.105, 0.096, 0.071, 8, P.gold, "z", false);
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    rim.tube([0, 0, 0], [0.561 * Math.cos(a), 0.561 * Math.sin(a), 0], 0.059, 0.042, 6, P.brass, P.gold, false, false);
  }
  const flywheel = makeBodyMesh(t, rim, { roughness: 0.36, metalness: 0.65, csmState }, "town-mint-flywheel").mesh;
  flywheel.rotation.y = Math.PI / 2;
  wheel.add(flywheel);
  root.add(wheel);
  return poweredFacility(t, root, CIVIC_WCID.TownMint, csmState, "town-mint-lamps", lamps, wheel);
}

// 4000094 — Workshop. The rail webs sit inside the flanges, clear of
// the columns. A single lamp group covers the hoist and furnace.
function buildTownWorkshop(t, csmState) {
  const root = new t.Group();
  root.name = "civic-town-workshop-root";
  const P = makePalette(t);
  const body = new GeomAcc(), lamps = new GeomAcc();
  machineDeck(body, P);

  for (const x of [-1.02, 1.02]) {
    for (const y of [-2.55, 2.55]) {
      body.box(x, y, 1.355, 0.104, 0.118, 1.121, P.steel);
      body.bevelBox(x, y, 0.36, 0.171, 0.179, 0.135, 0.028, P.iron);
      for (const z of [0.53, 0.721, 2.397]) body.box(x, y, z, 0.115, 0.13, 0.053, P.yellow);
    }
    for (const z of [2.497, 2.717]) body.box(x, 0, z, 0.148, 2.786, 0.04, P.yellow);
    body.box(x, 0, 2.61, 0.046, 2.764, 0.113, P.brass);
  }
  body.box(0, 0.316, 2.605, 1.088, 0.138, 0.106, P.teal);
  body.bevelBox(0, 0.316, 2.431, 0.282, 0.215, 0.109, 0.033, P.iron);
  for (const y of [0.098, 0.534]) lamps.box(0, y, 2.369, 0.201, 0.027, 0.031, P.lampCyan);
  for (const x of [-0.116, 0.116]) body.cylinder(x, 0.316, 1.987, 0.021, 0.705, 6, P.steel, "z", false, false);
  body.cylinder(0, 0.316, 1.615, 0.151, 0.154, 12, P.yellow);
  body.cylinder(0, 0.316, 1.615, 0.073, 0.17, 8, P.iron);
  // Workbench with vice, drawers and a lathe.
  body.box(-0.539, -1.219, 0.639, 0.416, 1.003, 0.415, P.teal);
  body.bevelBox(-0.539, -1.219, 1.075, 0.457, 1.064, 0.064, 0.038, P.wood);
  for (let j = 0; j < 3; j++) {
    const z = 0.397 + j * 0.229;
    body.box(-0.112, -1.227, z, 0.027, 0.878, 0.101, P.steel);
    body.box(-0.073, -1.227, z, 0.029, 0.179, 0.022, P.brass);
  }
  for (const y of [-1.964, -1.726]) body.box(-0.502, y, 1.228, 0.204, 0.071, 0.101, P.iron);
  for (const y of [1.041, 2.262]) body.box(-0.494, y, 0.615, 0.332, 0.231, 0.38, P.iron);
  body.box(-0.494, 1.656, 1.014, 0.396, 0.932, 0.075, P.teal);
  body.box(-0.494, 1.03, 1.26, 0.23, 0.179, 0.19, P.steel);
  body.box(-0.494, 2.291, 1.219, 0.174, 0.144, 0.184, P.steel);
  body.cylinder(-0.494, 1.66, 1.305, 0.074, 1.15, 10, P.concrete, "y", false, false);
  body.cylinder(-0.494, 1.264, 1.305, 0.136, 0.171, 10, P.brass, "y", true, false);
  // Recess the hot lining so that the opening goes dark without power.
  body.bevelBox(0.569, -1.339, 0.64, 0.388, 0.683, 0.411, 0.076, P.iron);
  body.box(0.569, -1.022, 1.31, 0.372, 0.212, 0.28, P.darkStone);
  for (const x of [0.259, 0.879]) body.box(x, -1.52, 1.316, 0.077, 0.421, 0.291, P.steel);
  body.bevelBox(0.569, -1.351, 1.594, 0.414, 0.667, 0.063, 0.083, P.iron);
  body.cone(0.569, -1.255, 1.826, 0.348, 0.144, 0.364, 8, P.steel);
  body.cylinder(0.569, -1.255, 2.142, 0.153, 0.319, 8, P.iron, "z", false);
  lamps.box(0.569, -1.256, 1.303, 0.241, 0.057, 0.191, P.lampEmber);
  lamps.box(0.569, -1.558, 1.065, 0.246, 0.359, 0.029, P.lampAmber);
  // The gantry can hide the mouth of the furnace from the chase camera.
  // Side vents keep the power state legible from either long edge.
  for (const x of [0.176, 0.962]) {
    body.box(x, -1.52, 1.306, 0.027, 0.326, 0.145, P.iron);
    for (const z of [1.246, 1.366]) lamps.box(x, -1.52, z, 0.038, 0.268, 0.027, P.lampEmber);
  }
  root.add(makeBodyMesh(t, body, { roughness: 0.56, metalness: 0.39, csmState }, "town-workshop-body").mesh);
  return poweredFacility(t, root, CIVIC_WCID.TownWorkshop, csmState, "town-workshop-lamps", lamps);
}

// The vault is open from the front, with separate stone faces on the
// underside. A warmer colour on those faces suggests reflected firelight
// without allocating a point light at every settlement.
function hearthArch(body, P) {
  const blocks = [P.sandstone, P.ash, P.sandstone, P.fieldstone];
  // A dark backing fills the mortar joints. The jambs carry the arch.
  body.box(0, 0.81, 0.84, 0.67, 0.21, 0.60, P.soot);
  for (let j = 0; j < 4; j++) {
    body.box(0, 0.985, 0.4 + j * 0.28, 0.77 - 0.022 * j, 0.141 + j * 0.008, 0.136, blocks[j]);
  }
  body.bevelBox(0, 0.91, 1.44, 0.741, 0.285, 0.06, 0.074, P.sandstone);
  for (const side of [-1, 1]) {
    body.box(side * 0.74, 0.26, 0.55, 0.158, 0.53, 0.32, P.soot);
    for (let row = 0; row < 3; row++) {
      const col = blocks[row + (side > 0 ? 1 : 0)];
      body.bevelBox(side * 0.74, 0.26, 0.353 + row * 0.2, 0.184, 0.59, 0.096, 0.041, col);
    }
    body.bevelBox(side * 0.74, 0.26, 0.878, 0.212, 0.65, 0.034, 0.052, P.sandstone);
  }
  const front = i => i === 5 ? -0.432 : -0.351 - (i % 3) * 0.016;
  const at = (a, r, y) => [r * Math.cos(a), y, 0.91 + r * Math.sin(a)];
  for (let i = 0; i < 11; i++) {
    const key = i === 5;
    const a = Math.PI * i / 11, b = Math.PI * (i + 1) / 11;
    const r = key ? 0.982 : 0.92;
    const face = y => [at(a, 0.56, y), at(a, r, y), at(b, r, y), at(b, 0.56, y)];
    const f = face(front(i));
    const back = face(0.762);
    const stone = key ? P.keystone : blocks[i % blocks.length];
    body.quad(...f, P.firedClay, stone, stone, P.firedClay);
    body.quad(back[3], back[2], back[1], back[0], P.fieldstone);
    body.quad(f[1], back[1], back[2], f[2], stone);
    body.quad(f[3], back[3], back[0], f[0], P.burnt, P.soot, P.soot, P.burnt);
    // Only close the exposed lip between consecutive stones, never the
    // full common face. Opposing faces there would compete for depth.
    if (i > 0) {
      const y = front(i), prev = front(i - 1);
      body.quad(at(a, 0.56, y), at(a, 0.56, prev), at(a, 0.92, prev), at(a, 0.92, y), P.fieldstone);
    }
    if (key) {
      body.quad(f[1], at(a, 0.92, f[1][1]), at(a, 0.92, 0.762), back[1], stone);
      body.quad(back[2], at(b, 0.92, 0.762), at(b, 0.92, f[2][1]), f[2], stone);
    }
  }
}

// 4000095 — PublicCommonsStarterHearth. Keep the fire, fuel and fittings
// in the same two material groups at every camera distance.
function buildPublicCommonsStarterHearth(t, csmState) {
  const root = new t.Group();
  root.name = "civic-starter-hearth-root";
  const P = { ...makePalette(t), ...makeLinearPalette(t, {
    fieldstone: 0x736259, ash: 0x958882, sandstone: 0xafa18c, keystone: 0xcdb89b,
    soot: 0x302524, firedClay: 0xb56c42, burnt: 0x994018, bark: 0x54311b,
    grain: 0xca8844, coal: 0xa7220d, flame: 0xff6b08,
  }) };
  const body = new GeomAcc(), glow = new GeomAcc();
  // The stone apron has a deep skirt below the sill.
  body.cone(0, 0, 0.015, 1.65, 1.60, 0.35, 12, P.fieldstone, "z", false, true, P.soot);
  body.cone(0, 0, 0.22, 1.59, 1.514, 0.076, 12, P.ash, "z", false);
  hearthArch(body, P);
  // Flared chimney, iron straps and a blackened lip.
  body.cone(0, 0.41, 1.814, 0.764, 0.46, 0.71, 8, P.sandstone);
  body.cone(0, 0.41, 2.47, 0.46, 0.374, 0.624, 8, P.fieldstone, "z", false, false);
  body.cylinder(0, 0.41, 2.17, 0.485, 0.069, 8, P.steel, "z");
  body.cylinder(0, 0.41, 2.69, 0.42, 0.055, 8, P.steel, "z");
  body.cone(0, 0.41, 2.815, 0.386, 0.462, 0.108, 8, P.sandstone);
  body.cylinder(0, 0.41, 2.883, 0.32, 0.042, 8, P.iron, "z", false);
  // Low crucible and its iron frame.
  body.cylinder(0, -0.14, 0.96, 0.034, 1.29, 6, P.iron, "x", false, false);
  for (const side of [-1, 1]) {
    body.tube([0, -0.14, 0.959], [side * 0.228, -0.14, 0.77], 0.019, 0.017, 5, P.steel);
  }
  body.cone(0, -0.14, 0.67, 0.145, 0.239, 0.223, 10, P.iron, "z", true, true, P.burnt);
  body.cylinder(0, -0.14, 0.768, 0.253, 0.048, 10, P.steel, "z");
  // Split logs, stacked with the cut ends toward the square.
  for (let j = 0; j < 3; j++) {
    for (let k = 0; k < 3 - j; k++) {
      const x = 0.837 + (k - 1 + j / 2) * 0.19, z = 0.35 + j * 0.161;
      body.tube([x, -0.982, z], [x, -0.314, z], 0.092, 0.089, 7, P.bark);
      body.cylinder(x, -0.982, z, 0.074, 0.019, 7, P.grain, "y", true, false);
    }
  }
  // Iron work surface on a banded stump.
  body.cylinder(-0.86, -0.75, 0.482, 0.26, 0.46, 9, P.wood, "z", false);
  for (const z of [0.364, 0.65]) body.cylinder(-0.86, -0.75, z, 0.269, 0.042, 9, P.iron, "z");
  body.bevelBox(-0.86, -0.75, 0.74, 0.203, 0.148, 0.046, 0.048, P.steel);
  body.box(-0.86, -0.75, 0.84, 0.105, 0.1, 0.09, P.iron);
  body.bevelBox(-0.86, -0.75, 0.966, 0.268, 0.12, 0.063, 0.022, P.steel);
  body.cone(-1.192, -0.75, 0.964, 0.012, 0.082, 0.196, 7, P.steel, "x");
  const base = makeBodyMesh(t, body, { roughness: 0.78, metalness: 0.14, csmState }, "starter-hearth-masonry").mesh;
  root.add(base);
  // Glow comes from vertex colours, with no light added to the scene.
  glow.cone(0, -0.14, 0.296, 0.455, 0.386, 0.091, 11, P.coal);
  for (let i = 0; i < 10; i++) {
    const a = i * Math.PI / 5, x = 0.26 * Math.cos(a), y = 0.24 * Math.sin(a) - 0.14;
    glow.tube([x, y, 0.317], [x * 0.74, y + 0.04, 0.467 + 0.085 * (i % 3)],
      0.111, 0.009, 5, P.lampAmber, i % 2 ? P.flame : P.coal);
  }
  const { mesh, mat } = makeLampMesh(t, glow, 1.15, csmState, "starter-hearth-embers");
  root.add(mesh);
  const model = makeCivicController(root, CIVIC_WCID.PublicCommonsStarterHearth, mat, (_s, tSec) => {
    const flare = 0.17 * Math.sin(tSec * 5.2) + 0.08 * Math.sin(tSec * 11.7);
    mat.emissiveIntensity = 1.1 + flare;
    // Keep the bottom of the coal bed fixed, including when the ground
    // fit replaced the geometry and raised the stone sill.
    mesh.scale.z = 1 + flare * 0.65;
    mesh.position.z = (1 - mesh.scale.z) * mesh.geometry.boundingBox.min.z;
  });
  const footing = [{ start: 0, end: Infinity, x: 0, y: 0, foot: -0.1, levelRadius: 1.65 }];
  return fitCivicGround(t, model, 1.66, [[base, footing], [mesh, footing]], () => new GeomAcc());
}

export function buildCivicDeployable(three, wcid, options = {}) {
  const t = three || THREE_DEFAULT;
  const csmState = options.csmState ?? null;
  switch (wcid) {
    case CIVIC_WCID.TownControlNode:
      return buildTownControlNode(t, csmState);
    case CIVIC_WCID.TownDepotApron:
      return buildTownDepotApron(t, csmState);
    case CIVIC_WCID.ForwardSiegeBeacon:
      return buildForwardSiegeBeacon(t, csmState);
    case CIVIC_WCID.TownMint:
      return buildTownMint(t, csmState);
    case CIVIC_WCID.TownWorkshop:
      return buildTownWorkshop(t, csmState);
    case CIVIC_WCID.PublicCommonsStarterHearth:
      return buildPublicCommonsStarterHearth(t, csmState);
    default:
      return null;
  }
}

export const manifest = Object.freeze({
  id: "vfx-civic-models",
  channel: "vehicleModel",
  deterministic: true,
  lightCountDelta: 0,
  cacheKeyScope: "set",
  reads: Object.freeze(["geometry", "serverPose", "clock"]),
  writes: Object.freeze(["renderTransform", "partTransform", "materialUniform"]),
});
