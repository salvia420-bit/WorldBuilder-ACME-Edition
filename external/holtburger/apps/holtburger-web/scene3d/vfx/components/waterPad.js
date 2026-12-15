// Retail lily pads and their flowers are placed at still-water height.
// Reuse the terrain's clock, corner weights and 24 m lattice so the surface
// cannot alternately bury the pads and leave them hovering over a trough.
import { registerComponent } from "../registry.js";
import { WATER_AUX_COL, WATER_FLOW, WATER_SWELL_GLSL, WATER_TYPES_COLS } from "../../terrain_water_flow.js";

// One byte per vertex. Seven nearby landblocks across fit without collisions
// in eight slots. Use the actual packed bytes even for hidden batch proxies.
// No texture or terrain listeners in scenes that never render these models.
const SIDE = 8 * 9;
const banks = { value: null };
let requested = false;
let lastState = null;

export function tickWaterPads(scene, THREE) {
  const group = scene?.terrainGroup;
  const eye = scene?.camera?.position;
  if (!requested || !group || !eye) return;
  const x = Math.floor(eye.x / 192), y = Math.floor(-eye.z / 192);
  let state = group.userData.waterPads;
  if (!state) {
    state = group.userData.waterPads = { dirty: true, x, y };
    const invalidate = ({ child }) => {
      const ud = child.userData;
      if (Math.abs(ud.lbX - state.x) <= 3 && Math.abs(ud.lbY - state.y) <= 3) state.dirty = true;
    };
    group.addEventListener("childadded", invalidate);
    group.addEventListener("childremoved", invalidate);
  }
  if (state === lastState && !state.dirty && state.x === x && state.y === y) return;
  lastState = state;
  state.dirty = false;
  state.x = x;
  state.y = y;
  if (!banks.value) {
    banks.value = new THREE.DataTexture(new Uint8Array(SIDE * SIDE), SIDE, SIDE, THREE.RedFormat);
    banks.value.name = "water-pad-banks";
  }
  const out = banks.value.image.data;
  out.fill(0);
  for (const { userData: u } of group.children) {
    const img = u.vertexTypesTexture?.image;
    if (!u.displacementEnabled || !img?.data ||
        Math.abs(u.lbX - x) > 3 || Math.abs(u.lbY - y) > 3) continue;
    if (WATER_FLOW.bank && img.width < WATER_TYPES_COLS) continue;
    const start = ((u.lbY & 7) * SIDE + (u.lbX & 7)) * 9;
    for (let j = 0; j < 9; j++) {
      const src = (j * img.width + WATER_AUX_COL) * 4;
      for (let i = 0; i < 9; i++) {
        out[start + j * SIDE + i] = WATER_FLOW.bank ? img.data[src + i * 4] : 255;
      }
    }
  }
  banks.value.needsUpdate = true;
}

const lift = `
{
  mat4 padWorld = modelMatrix;
  #ifdef USE_INSTANCING
    padWorld *= instanceMatrix;
  #endif
  #ifdef USE_BATCHING
    padWorld *= batchingMatrix;
  #endif
  vec3 p = (padWorld * vec4(transformed, 1.0)).xyz;
  float range = length(p.xz - cameraPosition.xz);
  if (range < 528.0) {
    vec2 xy = vec2(p.x, -p.z);
    vec2 g = xy / 24.0;
    ivec2 cell = ivec2(floor(g));
    ivec2 uv = ((cell >> 3) & 7) * 9 + (cell & 7);
    vec4 k = vec4(texelFetch(uPadBanks, uv, 0).r,
                  texelFetch(uPadBanks, uv + ivec2(1,0), 0).r,
                  texelFetch(uPadBanks, uv + ivec2(0,1), 0).r,
                  texelFetch(uPadBanks, uv + ivec2(1,1), 0).r);
    // One centimetre of clearance for leaf edges at grazing angles. Fade
    // out long before unwritten or aliased texture slots can be read.
    float dz = 0.01 + waterSwellWeighted(vec2(cell) * 24.0, fract(g), k);
    dz *= 1.0 - smoothstep(384.0, 528.0, range);
    // Convert world up back into the model's rotated, uniformly scaled frame.
    vec3 up = vec3(padWorld[0].y, padWorld[1].y, padWorld[2].y);
    transformed += up * (dz / max(dot(up, up), 0.000001));
  }
}`;

export const waterPad = {
  id: "deformation.waterPad", family: "deformation", mech: "B", channel: "transform",
  deterministic: true, lightCountDelta: 0, cacheKeyScope: "set",
  reads: ["geometry", "clock"], writes: ["materialUniform"], defaults: {},
  linkVariant() { return ""; },
  declareUniforms(shader, config, globals) {
    requested = true;
    shader.uniforms.uTime = globals?.uTime || shader.uniforms.uTime || { value: 0 };
    shader.uniforms.uPadBanks = banks;
  },
  inject(shader) {
    const vs = shader.vertexShader || "";
    const seam = "#include <project_vertex>";
    if (!vs.includes(seam) || !vs.includes("void main()") || vs.includes("uPadBanks")) return;
    const clock = vs.includes("uniform float uTime;") ? "" : "uniform float uTime;\n";
    shader.vertexShader = clock + "uniform highp sampler2D uPadBanks;\n" +
      vs.replace("void main()", WATER_SWELL_GLSL + "\nvoid main()").replace(seam, lift + "\n" + seam);
  },
};
registerComponent(waterPad);
