// 2026-11-01 — FAR FORESTS (scene3d/far_forest.js): the flight-experience Phase 2 impostor tier. Region ranging,
// the 20-byte placement record decode (the bake_far_forest.py layout), the atlas layout / view azimuths, the
// flag grammar and the GLSL shape (one program, presence complement on the shared 4x4 dither, range fade).
//
// Run:
//   cd apps/holtburger-web/
//   node tests/far_forest.test.mjs

import { readFileSync } from "node:fs";
import { InstancedBufferAttribute, InstancedBufferGeometry, Vector3 } from "three";
import {
  farForestEnabled, regionOf, regionsInRange, decodeRegion, atlasCell, viewAzimuth, farForestRegionStride, FF_VERTEX_GLSL, FF_FRAGMENT_GLSL,
  OCTAHEDRAL_VIEWS, OCTAHEDRAL_GRID, dirToHemiOctahedral, hemiOctahedralToDir,
  ForestView, forestCardRadius,
} from "../scene3d/far_forest.js";
import { farForestRangeM } from "../scene3d/altitude_policy.js";

let passed = 0, failed = 0;
function check(label, cond, extra = "") {
  if (cond) { passed++; console.log(`  [OK] ${label}`); }
  else { failed++; console.log(`  [FAIL] ${label} ${extra}`); }
}

console.log("-- F1 flags ----------------------------------------------------------");
check("?farForest: implied by the default-ON ?flightView, =on forces, =off escapes",
  farForestEnabled("") === true && farForestEnabled("?farForest=on") === true && farForestEnabled("?flightView=off") === false
  && farForestEnabled("?flightView=off&farForest=on") === true
  && farForestEnabled("?flightView=on") === true && farForestEnabled("?flightView=on&farForest=off") === false);

console.log("-- F2 regions ----------------------------------------------------------");
check("regionOf: 8x8 landblocks = 1,536 m", JSON.stringify(regionOf(1535, 1536)) === "[0,1]");
{
  const r = regionsInRange(32500, 34600, 4500);
  check("a 4.5 km disc touches ~5x5..7x7 regions", r.length >= 20 && r.length <= 49, String(r.length));
  check("nearest first (the camera's own region leads)", r[0].d === 0 && r[0].rx === Math.floor(32500 / 1536) && r[0].ry === Math.floor(34600 / 1536));
  check("sorted by distance", r.every((x, i) => i === 0 || r[i - 1].d <= x.d));
  check("clamped to the map (no negative region)", regionsInRange(100, 100, 5000).every((x) => x.rx >= 0 && x.ry >= 0));
}

console.log("-- F3 record decode ---------------------------------------------------");
{
  const buf = new ArrayBuffer(40);
  const dv = new DataView(buf);
  const put = (i, x, y, z, s, m, yaw) => { const o = i * 20; dv.setFloat32(o, x, true); dv.setFloat32(o + 4, y, true); dv.setFloat32(o + 8, z, true); dv.setFloat32(o + 12, s, true); dv.setUint8(o + 16, m); dv.setUint8(o + 17, yaw); };
  put(0, 192 * 10 + 5, 192 * 20 + 7, 55.5, 2.0, 3, 64);
  put(1, 192 * 10 + 50, 192 * 20 + 9, 60, 1.0, 0, 0);
  const d = decodeRegion(buf);
  check("two records", d.n === 2);
  check("position + scale + model", d.pos[0] === 1925 && d.pos[2] === 55.5 && d.sy[0] === 2 && d.model[0] === 3);
  check("yaw u8 → radians (64 = π/2)", Math.abs(d.sy[1] - Math.PI / 2) < 1e-6);
  const k = (((10 & 0xff) << 24) | ((20 & 0xff) << 16)) >>> 0;
  check("per-landblock counts (the residency coverage probe)", d.lbCount.get(k) === 2);
  check("region bounds include its actual scaled placements, including height",
    d.bounds.maxScale === 2 && d.bounds.z === 57.75 &&
    Math.abs(d.bounds.radius - Math.hypot(45, 2, 4.5) * 0.5) < 1e-6);
  check("empty regions have no bounding sphere", decodeRegion(new ArrayBuffer(0)).bounds === null);
}

{
  const view = new ForestView();
  const eye = new Vector3(32000, 36000, 270);
  const forward = new Vector3(0, 1, 0);
  const rad = forestCardRadius(3, 7, -3);
  const cone = Math.cos(0.75);
  check("card radius covers the base and the tip", rad === 5 && forestCardRadius(3, 1, -4) === 5);
  check("initial placement pack", view.update(eye, forward, cone, 4000, rad));
  const region = (x, y, z = 0) => ({ x: eye.x + x, y: eye.y + y, z: eye.z + z, radius: 12, maxScale: 3 });
  check("far, rear and lateral regions drop out of the draw",
    !view.accepts(region(0, 5000)) && !view.accepts(region(0, -1700)) && !view.accepts(region(2200, 0)));
  check("near and straddling regions kept", view.accepts(region(0, -12)) && view.accepts(region(0, 4150)));
  check("minor motion, zoom and heading changes reuse a pack",
    !view.update(eye.clone().addScalar(30), new Vector3(Math.sin(0.1), Math.cos(0.1), 0), cone, 4060, rad));
  check("resident changes and newly taller models invalidate a stationary pack",
    view.update(eye, forward, cone, 4000, rad, true) && view.update(eye, forward, cone, 4000, 70));
  check("a snap turn submits trees previously behind the camera",
    view.update(eye, forward.clone().negate(), cone, 4000, 70) && view.accepts(region(0, -1700)));
  check("no cone for orthographic and unavailable camera directions",
    view.update(eye, forward, -1, 4000, 70) && view.accepts(region(0, -3200)) &&
    view.update(eye, new Vector3(), cone, 4000, 70, true) && view.accepts(region(3200, 0)));

  // Trace a climb, a turn through 360 degrees, and a varying zoom and range.
  // Every region whose outermost card could enter the current cone must be
  // present, including on frames that reuse a previously packed buffer.
  let missed = 0, uploads = 0, tested = 0;
  const up = new Vector3(0, 0, 1);
  for (let i = 0; i < 720; ++i) {
    const a = i * Math.PI / 360;
    const origin = eye.clone().add(new Vector3(0, i, i * 0.6));
    const dir = new Vector3(Math.sin(a), Math.cos(a), 0.25 * Math.sin(a * 4)).normalize();
    const side = new Vector3().crossVectors(dir, up).normalize();
    const angle = 0.81 + 0.13 * Math.cos(a * 3), range = 4000 + i;
    if (view.update(origin, dir, Math.cos(angle), range, 60, i === 0)) uploads++;
    for (const offset of [-angle, 0, angle]) {
      const ray = dir.clone().multiplyScalar(Math.cos(offset)).addScaledVector(side, Math.sin(offset));
      const p = origin.clone().addScaledVector(ray, range);
      const q = p.clone().addScaledVector(side, Math.sign(offset) * 279);
      if (!view.accepts({ ...q, radius: 100, maxScale: 3 })) ++missed;
      ++tested;
    }
  }
  check("all swept cone edges stay resident", tested === 2160 && missed === 0, String(missed));
  check("a full turn reuses the pack for most frames", uploads > 20 && uploads < 90, String(uploads));
}

{
  const view = new ForestView(), geo = new InstancedBufferGeometry();
  for (const [k, item] of [["iPos", 3], ["iScaleYaw", 2], ["iModel", 1]]) {
    geo.setAttribute(k, new InstancedBufferAttribute(new Float32Array(3 * item), item));
  }
  const regions = [0, 1500, -1500].map((y, i) => ({
    n: 1, bounds: { x: 0, y, z: 0, radius: 1, maxScale: 1 },
    pos: [i, y, 0], sy: [1, 2 * i], model: [i + 5],
  }));
  const orient = (dir) => view.update(new Vector3(), new Vector3(0, dir, 0), 0.7, 3000, 50);
  const { iPos, iScaleYaw, iModel } = geo.attributes;
  orient(1);
  check("pack submits the near region and the one in front", view.pack(regions, geo, true) === 2 &&
    geo.instanceCount === 2 && iPos.getY(1) === 1500 && iModel.getX(1) === 6);
  const version = iPos.version;
  check("rechecking an unchanged region list costs no upload",
    view.pack(regions, geo) === 0 && iPos.version === version);
  orient(-1);
  check("about face leaves the first region in place and replaces the second",
    view.pack(regions, geo) === 1 && iPos.updateRanges.at(-1).start === 3 &&
    iScaleYaw.updateRanges.at(-1).count === 2 && iModel.getX(1) === 7 && iScaleYaw.getY(1) === 4);
  orient(1);
  check("re-entry restores the original attributes even at the old offset",
    view.pack(regions, geo) === 1 && iPos.getY(1) === 1500 && iModel.getX(1) === 6);
  view.update(new Vector3(7000, 0, 0), new Vector3(), -1, 3000, 50);
  check("empty view drops the draw without rewriting buffers", view.pack(regions, geo) === 0 && geo.instanceCount === 0);
  orient(1);
  check("camera teleport restores every region that re-enters", view.pack(regions, geo) === 2 && geo.instanceCount === 2);
}

console.log("-- F4 atlas + views ----------------------------------------------------");
check("8 views per model, 16 cells per row", JSON.stringify(atlasCell(0, 0)) === "[0,0]" && JSON.stringify(atlasCell(1, 7)) === "[15,0]" && JSON.stringify(atlasCell(2, 0)) === "[0,1]");
check("view azimuths: k / 8 of a turn", viewAzimuth(0) === 0 && Math.abs(viewAzimuth(2) - Math.PI / 2) < 1e-9);
check("range: 5.5 km low (<= 150 m), linear ramp to 10 km at 2.5 km AGL",
  farForestRangeM(0) === 5500 && farForestRangeM(150) === 5500 && farForestRangeM(1325) === 7750 && farForestRangeM(2500) === 10000 && farForestRangeM(1e5) === 10000);
check("region stride by distance",
  farForestRegionStride(3000) === 1 && farForestRegionStride(3800) === 1 && farForestRegionStride(5000) === 2
  && farForestRegionStride(7000) === 3 && farForestRegionStride(9000) === 4);

console.log("-- F5 GLSL shape ------------------------------------------------------");
check("vertex: cylindrical card + per-instance view pick + range cull", /vec2 right = vec2\(-dir\.y, dir\.x\)/.test(FF_VERTEX_GLSL) && /iScaleYaw\.y/.test(FF_VERTEX_GLSL) && /uRange\.y/.test(FF_VERTEX_GLSL));
check("fragment: presence complement on the shared Bayer dither", /HB_FF_PRESENCE/.test(FF_FRAGMENT_GLSL) && /1\.0 - texelFetch\(hbLbPresence/.test(FF_FRAGMENT_GLSL) && /hbBayer\[16\]/.test(FF_FRAGMENT_GLSL));
check("fragment: un-premultiplied atlas + alpha test", /t\.rgb \/ max\(t\.a/.test(FF_FRAGMENT_GLSL) && /t\.a < 0\.35/.test(FF_FRAGMENT_GLSL));
check("no backticks inside the GLSL", !FF_VERTEX_GLSL.slice(1).includes("`") && !FF_FRAGMENT_GLSL.slice(1).includes("`"));
check("two nearest views cross-dithered (no 45-degree card flips in a turn): both fetched, picked per pixel",
  /vUv1 =/.test(FF_VERTEX_GLSL) && /vViewF = v - k/.test(FF_VERTEX_GLSL)
  && /texture\(uAtlas, vUv\)/.test(FF_FRAGMENT_GLSL) && /texture\(uAtlas, vUv1\)/.test(FF_FRAGMENT_GLSL) && /< vViewF\) \? tB : tA/.test(FF_FRAGMENT_GLSL));

// --- the impostor bake's surface fetcher (2026-11-02): surfacePixelsFetcher is a FACTORY ---
{
  const src = readFileSync(new URL("../scene3d/far_forest.js", import.meta.url), "utf8");
  check("FF-SRC the bake passes the fetcher instance (surfacePixelsFetcher(wasm)), never the factory, to the material cache",
    /const fetchPixels = surfacePixelsFetcher\(wasm\)/.test(src) && /mc\.get\(sid, fetchPixels\)/.test(src)
      && !/mc\.get\(sid, surfacePixelsFetcher\)/.test(src));
  check("FF-SRC a part whose surface fell back to the grey material is left out of the bake (no grey cards)",
    /src === mc\.fallbackMaterial\) \{ fallbackParts \+= 1; continue; \}/.test(src));
  check("FF-SRC _compileAhead routes fallback through guardedCompileAsync with no raw .compileAsync call",
    /guardedCompileAsync\(r,\s*mesh,\s*cam,\s*scene\)/.test(src) && !/\.compileAsync(?:\?\.)?\s*\(/.test(src));
}

console.log("-- F6 hemi-octahedral impostors --------------------------------------");
{
  check("OCTAHEDRAL_VIEWS = 16 (4x4 upper-hemisphere grid)", OCTAHEDRAL_VIEWS === 16 && OCTAHEDRAL_GRID === 4);
  const up = { x: 0, y: 0, z: 1 };
  const [uUp, vUp] = dirToHemiOctahedral(up);
  check("straight up maps to center (0.5, 0.5)", Math.abs(uUp - 0.5) < 1e-4 && Math.abs(vUp - 0.5) < 1e-4);
  const dirRound = hemiOctahedralToDir(uUp, vUp);
  check("center round-trip produces straight up vector", Math.abs(dirRound.z - 1) < 1e-4 && Math.hypot(dirRound.x, dirRound.y) < 1e-4);

  check("16 views per model atlas cell", JSON.stringify(atlasCell(0, 0, 16)) === "[0,0]" && JSON.stringify(atlasCell(1, 15, 16)) === "[15,1]");

  check("vertex: 4x4 octahedral barycentric calculations present",
    /uOctahedral/.test(FF_VERTEX_GLSL) && /vBaryWeights/.test(FF_VERTEX_GLSL) && /vUv2/.test(FF_VERTEX_GLSL));
  check("fragment: 3-view barycentric mix present",
    /vBaryWeights\.x \* tA \+ vBaryWeights\.y \* tB \+ vBaryWeights\.z \* tC/.test(FF_FRAGMENT_GLSL)
    && /mix\(tDither, tBary/.test(FF_FRAGMENT_GLSL));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
