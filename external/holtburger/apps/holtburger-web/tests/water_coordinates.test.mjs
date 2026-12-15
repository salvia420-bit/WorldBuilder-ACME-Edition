// node tests/water_coordinates.test.mjs
import assert from "node:assert/strict";
import { _terrainGlslForTest } from "../scene3d/terrain.js";
import { TERRAIN_WATER_BODY_GLSL } from "../scene3d/terrain_shared_glsl.js";
import { WORLD_FRAGMENT_GLSL } from "../scene3d/world_terrain.js";

const near = _terrainGlslForTest().fragment;
const far = WORLD_FRAGMENT_GLSL;
const definition = TERRAIN_WATER_BODY_GLSL.match(/vec2 terrainWaterOffset\(vec2 p\) \{[^}]+\}/)?.[0];
assert.ok(definition);
for (const shader of [near, far]) {
  assert.equal(shader.split(definition).length, 2, "the same offset function is shared by both grids");
  assert.ok(shader.indexOf(definition) < shader.indexOf("vec2 offsetUv = terrainWaterOffset("));
}

const drift = near.match(/if \(uWaterScrollEnabled > 0.5 && cellTouchesWater\) \{[^}]+terrainWaterOffset[^}]+\}/)?.[0];
assert.ok(drift);
assert.match(drift, /terrainWaterOffset\(vec2\(vWorldPos.x, -vWorldPos.z\)\)/);
assert.match(drift, /waterCellUv \+= offsetUv;/);
assert.match(drift, /waterCellUvB \+= offsetUv;/);
assert.doesNotMatch(drift, /\b(?:cellUv|waterOff[AB]|waterPhaseW)\s*[+*/-]?=/);
assert.ok(near.indexOf(drift) < near.indexOf("vec2 uv00 = wc00"));
assert.match(far, /if \(c >= 16u && c <= 20u && uWaterScrollEnabled > 0.5\) \{\s*vec2 offsetUv = terrainWaterOffset\(vWorldXy\);/);
assert.match(far, /vec2 wUvA = cellUv \+ offsetUv \+/);
assert.match(far, /vec2 wUvB = \(vWorldXy \/ 24.0 \+ offsetUv\) \* 1.37/);

// Bound the distortion for all phases, including combinations between the
// sample points. Water cell UVs repeat every 24 m. A perturbation with a
// derivative norm strictly below 1 cannot fold a cell over itself.
const waves = [...definition.matchAll(/vec4\(([-., 0-9]+)\)/g)].map(m => m[1].split(",").map(Number));
const gains = [...definition.matchAll(/([.0-9]+) \* wave\./g)].map(m => Number(m[1]));
assert.deepEqual(waves.map(a => a.length), [4, 4]);
assert.equal(gains.length, 2);
const [a, b] = gains;
let bound2 = 0;
for (const axis of waves) {
  for (let i = 0; i < 2; i++) {
    bound2 += (24 * (Math.abs(a * axis[i]) + Math.abs(b * axis[i + 2]))) ** 2;
  }
}
assert.ok(bound2 < 1, "the offset never reverses cell orientation");

function offset(x, y, i) {
  const at = k => Math.sin(x * waves[0][k] + y * waves[1][k]);
  return a * at(i) + b * at(i + 2);
}

const phaseDistance = (x, y) => Math.abs(x - y - Math.round(x - y));
for (const [x, y] of [[5608, 34570], [34949, 31360], [44880, 47888], [32000, 68928]]) {
  for (let i = 0; i < 2; i++) {
    const get = (z) => i ? offset(x, z, i) : offset(z, y, i);
    const edge = 24 * Math.round((i ? y : x) / 24);
    const u = z => (z / 24 + get(z)) * 1.37;
    assert.ok(phaseDistance(u(edge - 1e-4), u(edge + 1e-4)) < 3e-5, "the secondary layer crosses a cell boundary continuously");
    const magnitude = [12, 24, 48].map(d => Math.abs(get(edge) - get(edge + d)));
    assert.ok(Math.max(...magnitude) > 0.01, "the offset breaks the short axis repeats");
  }
}
// Read the constants from the assembled shader. The crest term
// should rise towards its limit and leave dim or flat water alone.
const knee = near.match(/waterSpec \+= cascadeBounce \* \(1\.0 \/ \(1\.0 \+ ([\d.]+) \* max\(0\.0, cascadeLuma - ([\d.]+)\)/);
assert.ok(knee);
assert.ok(near.includes("cascadeLight * vec3(0.42, 0.56, 0.62) * waterfallSlope"));
const scale = Number(knee[1]), start = Number(knee[2]);
const response = y => y / (1 + scale * Math.max(0, y - start));
assert.equal(response(0), 0);
assert.equal(response(0.012), 0.012);
let last = 0;
for (let i = 1; i <= 2000; i++) {
  const y = i * 0.001;
  const corrected = response(y);
  assert.ok(corrected > last && corrected <= y && corrected < 0.05);
  last = corrected;
}

console.log("Water coordinates agree across terrain grids and cell boundaries");
