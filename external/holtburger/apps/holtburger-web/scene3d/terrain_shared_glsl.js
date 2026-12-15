// scene3d/terrain_shared_glsl.js — the SHARED terrain lighting + fog tail.
//
// WHY THIS FILE EXISTS (far-terrain design §2.4, "anti-fork guarantee").
// The Far Composite Ring draws distant landblocks with a ~40-line shader that
// samples a pre-baked albedo composite. For the near/far seam to be invisible,
// the far shader's LIGHTING must be the same arithmetic the 2,100-line monolith
// runs — not "the same idea", the same characters. So the load-bearing tail is
// extracted here as GLSL strings and interpolated into BOTH programs. A shader-
// source diff can then prove the tail is character-identical in both consumers,
// which is the checkable form of "don't fork the logic".
//
// Everything here is a pure function of its arguments — no uniforms are read
// except the three.js-injected fog uniforms, which are declared under the
// renderer's own `USE_FOG` define so a scene with `scene.fog === null` compiles
// byte-identically to the pre-feature shader.
//
// ⚠ GLSL rules for anyone editing this file:
//   - NEVER put a backtick inside these template literals (it terminates the
//     string and takes the whole boot down with a syntax error).
//   - The monolith is at 16/16 fragment texture units (the WebGL2 guaranteed
//     minimum). NOTHING added here may declare a sampler.

// ---------------------------------------------------------------------------
// Lighting tail — interpolated into the terrain monolith fragment shader
// (scene3d/terrain.js) and the far-patch fragment shader
// (scene3d/far_terrain.js).
// ---------------------------------------------------------------------------
//
// `terrainSunNdotl`   — the wrap-lit lambert term. The monolith feeds it the
//                       RNM-combined detail normal (which mips to the flat
//                       tangent base (0,0,1) long before the near/far seam) and
//                       the geometry normal for the FU-2 slope relief; the far
//                       shader feeds it exactly the same two normals.
// `terrainAcGouraud`  — retail `CLandBlockStruct::calc_lighting`
//                       (acclient.c:353886-353899). DEFAULT-ON via
//                       ?terrainGouraud, so this — not `terrainApplyLight` — is
//                       where most of the shipped terrain light actually lives.
//                       It multiplies the ALBEDO, which is why the far bake must
//                       run with uAcGouraudEnabled forced to 0 and re-apply this
//                       live (see far_terrain.js "albedo-only" contract).
// `terrainApplyLight` — the final shadowed multiply. Kept as a function purely
//                       so the far shader provably runs the same expression;
//                       cloud shadows cover both rings. Local geometry shadows
//                       stop at uCsmFar (~300 m) so only the near ring samples CSM.
export const TERRAIN_LIGHT_TAIL_GLSL = /* glsl */ `
// ==== SHARED TERRAIN LIGHTING TAIL (scene3d/terrain_shared_glsl.js) ====
// Interpolated character-identically into the terrain monolith and the far
// composite ring. Do not edit one consumer's copy — there is only one copy.

// Wrap-lighting bias so unlit faces do not go pure black: terrain shading is
// otherwise unmodulated, so a pure cosine produces too much contrast at sunset
// orientations. Both n and sunDirAc are AC-space (z-up) unit vectors.
float terrainSunNdotl(vec3 n, vec3 sunDirAc) {
  return mix(0.65, 1.0, clamp(dot(n, sunDirAc), 0.0, 1.0));
}

// Retail Gouraud terrain colour, verbatim CLandBlockStruct::calc_lighting:
//   L = max(0, N . sunlight_vec)                  // |sunlight_vec| == dirBright
//   c = min(1, sun_c * L + amb_c * ambient_level) // per channel, no low clamp
// acLightNormal is the RAW interpolated retail normal (never renormalised —
// dot() must stay linear across each retail triangle so the GPU's Gouraud
// interpolation reproduces retail's per-vertex colour lerp).
vec3 terrainAcGouraud(vec3 albedo, vec3 acLightNormal, vec3 acSunVec,
                      vec3 acSunColor, vec3 acAmbColor, float acAmbLevel) {
  float acL = max(0.0, dot(acLightNormal, acSunVec));
  vec3 acC = min(vec3(1.0), acSunColor * acL + acAmbColor * acAmbLevel);
  return albedo * acC;
}

// 2026-10-08 — PAINTED LIGHT (?paintLight). Owner on the 1070, distant hills:
// "warm light, cool shade". Relative to LEVEL ground (dot(n, sun) - sun.z):
// a slope turned toward the sun warms and lifts, one turned away cools and
// drops — the light/shade split of a painted landscape. Level ground (water
// included) is untouched by construction, the term shrinks with a high sun
// (as real slope contrast does) and params fade it with distance and night.
// params = (strength, startM, endM, nightFactor). Pure: reads no uniform.
vec3 terrainPaintLight(vec3 rgb, vec3 n, vec3 sunDirAc, float viewDepth, vec4 params) {
  float k = params.x * smoothstep(params.y, params.z, viewDepth) * (1.0 - params.w);
  if (k <= 0.0) return rgb;
  float t = clamp((dot(n, sunDirAc) - sunDirAc.z) * 2.5, -1.0, 1.0) * k;
  vec3 tint = t >= 0.0 ? mix(vec3(1.0), vec3(1.12, 1.05, 0.84), t)
                       : mix(vec3(1.0), vec3(0.84, 0.93, 1.12), -t);
  return rgb * tint * (1.0 + 0.25 * t);
}

// The shadowed multiply. Separate from terrainAcGouraud because cloud/CSM
// shadow are screen-driven and must never be baked into a composite.
vec3 terrainApplyLight(vec3 albedo, float ndotl, float cloudShadow, float csmShadow) {
  return albedo * ndotl * cloudShadow * csmShadow;
}
// ==== end SHARED TERRAIN LIGHTING TAIL ====
`;

// ---------------------------------------------------------------------------
// Fog tail — RETAIL RANGE FOG (FARCRIT-2 reconciliation (a)).
// ---------------------------------------------------------------------------
//
// Retail closed its horizon with fixed-function LINEAR fog authored in the DAT
// (`SkyDesc::GetWorldFog`, acclient.c:301602 — min/max/colour lerped between
// bracketing SkyTimeOfDay entries; Dereth clear day = 150 -> 2400 m,
// 0xFFC3C8DC). That mechanism is ~90% plumbed in this repo already:
//   - wasm exposes SkyState.fogMin / fogMax / fogColorArgbLerp,
//   - loop.js::tickDistanceFogColor already writes scene.fog.{near,far,color},
//   - statics/models already compile <fog_fragment>.
// The ONE hole was that the terrain ShaderMaterial had no fog code at all, so
// `scene.fog` has never affected the ground. This closes it.
//
// three's chunk is PLANE-based (`-mvPosition.z`); retail set
// D3DRS_RANGEFOGENABLE (radial). Plane depth leaks under the horizon band:
// facing a diagonal of the square streaming ring, the drawn edge at the frame
// side is only ~14 % fogged by plane depth. `?radialFog` (DEFAULT ON since
// 2026-10-19, ahead of its 1070 eye test; scene3d/radial_fog.js) switches BOTH
// sides together, so terrain and statics cannot disagree with each other at a
// shared silhouette edge: three's fog_vertex chunk becomes
// `length( mvPosition.xyz )`, and the two callers pass a new
// `vFogDist = length(mvPos.xyz)` varying. The `viewDepth` parameter below is
// then the range. `?radialFog=off` restores the plane path: the callers pass the
// matching plane depth (vViewDepth) and the chunk stays stock. The parameter's
// name and this tail's bytes are unchanged on purpose (fingerprint; the =off
// program is byte-identical to the pre-flag build).
//
// The arithmetic below is character-for-character three's <fog_fragment>, hand-
// written because the terrain shader is GLSL3 with a custom `out` (fragColor)
// and the stock chunk targets `gl_FragColor`. The uniforms ARE three's own
// injected ones (`fogColor`/`fogNear`/`fogFar`/`fogDensity`) — the renderer
// drives them via refreshFogUniforms() for any material with `fog === true`,
// in the same colour space as every other material in the frame.
//
// `USE_FOG` / `FOG_EXP2` are renderer-set defines. With `scene.fog === null`
// (the shipped default before this wave) neither is defined, the uniform block
// vanishes and terrainApplyFog() is an identity return — i.e. flag-off is
// provably byte-identical.
export const TERRAIN_FOG_TAIL_GLSL = /* glsl */ `
// ==== SHARED TERRAIN FOG TAIL (scene3d/terrain_shared_glsl.js) ====
// Retail range fog. Same uniforms + same arithmetic as three's <fog_fragment>,
// so terrain, statics and models fog identically at a shared silhouette edge.
#ifdef USE_FOG
  uniform vec3 fogColor;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif

// viewDepth is -mvPos.z (three's vFogDepth) — the terrain shader already
// carries it as vViewDepth, so no new varying is added anywhere.
vec3 terrainApplyFog(vec3 rgb, float viewDepth) {
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * viewDepth * viewDepth );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, viewDepth );
  #endif
  return mix( rgb, fogColor, fogFactor );
#else
  return rgb;
#endif
}
// ==== end SHARED TERRAIN FOG TAIL ====
`;

/**
 * The two shared strings concatenated, in the order both consumers insert them.
 * Exported as one value so a validator can assert equality with a single read
 * (`window.__farTerrainState().sharedTail`).
 */
export const TERRAIN_SHARED_TAIL_GLSL =
  TERRAIN_LIGHT_TAIL_GLSL + TERRAIN_FOG_TAIL_GLSL;

// Same absorption and scatter on both sides of the detailed terrain edge.
// Near water uses the measured shore proxy and slope. The world grid only
// contains terrain codes, so the far shader supplies the open-water depth.
export const TERRAIN_WATER_BODY_GLSL = /* glsl */ `
// World metres in, 24 m cell UVs out. These low-frequency shifts
// break the 12 m repeat without resampling or rotating the flow.
// Keep the phase continuous across landblocks and both drift phases.
vec2 terrainWaterOffset(vec2 p) {
  vec4 wave = sin(p.x * vec4(0.026, 0.121, -0.116, 0.187)
                + p.y * vec4(0.136, -0.036, 0.189, 0.129));
  return 0.080 * wave.xy + 0.046 * wave.zw;
}

vec3 terrainWaterBody(vec3 result, float waterW, float waterDepthProxy, float swampWaterW, float waterfallSlope) {
  float optDepth = max(waterW * 0.45, waterDepthProxy * 0.48) * waterW * (1.0 - 0.85 * waterfallSlope);
  vec3 sigmaClean = vec3(0.52, 0.17, 0.075);
  vec3 sigmaSwamp = vec3(0.62, 0.38, 0.50);
  vec3 sigma = mix(sigmaClean, sigmaSwamp, swampWaterW);
  vec3 waterTrans = exp(-optDepth * sigma);
  float wLuma = dot(result, vec3(0.2126, 0.7152, 0.0722));
  float wPattern = clamp(0.76 + 0.85 * (wLuma - 0.14), 0.62, 1.38);
  vec3 shallowBed = result * mix(vec3(1.10, 1.04, 0.90), vec3(0.88, 0.94, 0.72), swampWaterW);
  float pelagicMix = smoothstep(1.4, 5.4, optDepth);
  vec3 cleanBody = mix(vec3(0.044, 0.168, 0.230), vec3(0.018, 0.062, 0.145), pelagicMix) * wPattern;
  vec3 swampBody = mix(vec3(0.068, 0.105, 0.052), vec3(0.036, 0.062, 0.030), pelagicMix) * wPattern;
  vec3 inScatter = mix(cleanBody, swampBody, swampWaterW);
  vec3 absorbedWater = shallowBed * waterTrans + inScatter * (vec3(1.0) - waterTrans);
  float depthFactor = smoothstep(0.02, 0.88, waterW) * (1.0 - 0.85 * waterfallSlope);
  return mix(result, absorbedWater, depthFactor);
}
`;

export const TERRAIN_VALUE_NOISE_GLSL = /* glsl */ `
float hbValueNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = fract(sin(dot(i, vec2(127.1, 311.7))) * 43758.5453);
  float b = fract(sin(dot(i + vec2(1.0, 0.0), vec2(127.1, 311.7))) * 43758.5453);
  float c = fract(sin(dot(i + vec2(0.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
  float d = fract(sin(dot(i + vec2(1.0, 1.0), vec2(127.1, 311.7))) * 43758.5453);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) - 0.5;
}
`;

// At altitude the detailed landblocks and the world grid can both cover
// a single sand bar. Use the same AC coordinates, wind direction, static
// relief and colours on either side of their boundary.
export const TERRAIN_AERIAL_SAND_GLSL = /* glsl */ `
float hbBeachWeight(vec3 ac, float sand, float road, float amount) {
  if (min(ac.x, ac.y) < 0.0 || max(ac.x, ac.y) > 48960.0) return 0.0;
  return sand * (1.0 - road) * (1.0 - smoothstep(0.15, 3.75, ac.z)) * amount;
}

vec3 hbFlightSand(vec2 xy, vec2 dx, vec2 dy, float water, float weight) {
  if (weight <= 0.0) return vec3(1.0);
  float footprint = max(length(dx), length(dy));
  // Filter the narrow bands first as the footprint grows towards the horizon.
  vec2 crest = vec2(0.456, 0.89);
  vec2 wind = vec2(dot(vec2(crest.y, -crest.x), xy), dot(crest, xy));
  vec2 base = wind * 0.00113;
  float drift = hbValueNoise2D(base);
  float broad = hbValueNoise2D(base * 1.75 + drift);
  float fan = hbValueNoise2D(base * vec2(1.8, 5.2) + drift * 0.95 + broad * 0.35);
  float tint = hbValueNoise2D(base * vec2(5.0, 12.0) + broad * 0.52) * (1.0 - smoothstep(11.0, 50.0, footprint));
  float grain = hbValueNoise2D(base * vec2(14.0, 37.0) + fan * 0.75) * (1.0 - smoothstep(4.0, 16.0, footprint));
  float variation = drift * 0.31 + broad * 0.21 + fan * 0.39 * (1.0 - smoothstep(35.0, 129.0, footprint));
  variation = (variation + tint * 0.22 + grain * 0.11) * (1.0 - smoothstep(150.0, 563.0, footprint));
  float span = max(abs(dot(crest, dx)), abs(dot(crest, dy)));
  float phase = wind.y * (6.2831853 / 113.0) + 5.0 * drift + 5.0 * fan + tint * 2.5;
  float ridge = 0.061 * (sin(phase) - 0.44 * sin(phase * 2.0 + 0.7))
              * (1.0 - smoothstep(7.0, 33.0, max(span, 0.42 * footprint)));
  vec3 dry = vec3(0.423, 0.666, 1.007);
  vec3 wet = vec3(0.139, 0.375, 0.69);
  vec3 tone = (1.0 + variation + ridge) * mix(dry, wet, smoothstep(0.0, 0.28, water));
  return mix(vec3(1.0), max(tone, vec3(0.09)), weight);
}
`;

// Wind and reflected light share one AC frame and phase across all
// three terrain tiers. The sky cube uses Three's Y up.
export const TERRAIN_FILTERED_WATER_GLSL = /* glsl */ `
vec2 hbWindJitter(ivec2 p) {
  uint h = 1597334677u * uint(p.x) + 3812015801u * uint(p.y);
  h = (h ^ (h >> 16u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  h ^= h >> 16u;
  return vec2(h & 65535u, h >> 16u) * (1.0 / 65535.0) - 0.5;
}
vec2 hbWindNoise(vec2 p) {
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hbWindJitter(i), hbWindJitter(i + ivec2(1, 0)), w.x),
             mix(hbWindJitter(i + ivec2(0, 1)), hbWindJitter(i + ivec2(1, 1)), w.x), w.y);
}

// The detailed tiles can still be visible several kilometres below the
// camera. Match the ocean around them. Return the direct highlight
// separately so each caller can apply cloud and cast shadows.
vec3 terrainWaterReflection(vec2 xy, float viewDepth, vec3 incident, vec3 surface,
                            float slope, float footprint, vec3 sunDir,
                            float glintStrength, out vec3 highlight) {
  float gate = smoothstep(200.0, 680.0, viewDepth) * (1.0 - slope);
  float band = 1.0 - smoothstep(4.0, 20.0, footprint);
  float fine = 1.0 - smoothstep(3.0, 10.5, footprint);
  float fade = gate * band;
  vec3 waterN = vec3(0.0, 0.0, 1.0);
  if (fade > 0.001) {
    // Two independent wave fields travel across the AC plane. Vary
    // phase as well as amplitude to break the repeating sun grid.
    vec2 wind = mat2(0.845, 0.535, -0.535, 0.845) * xy;
    vec2 swell = hbWindNoise(wind * vec2(0.048, 0.029) + uTime * vec2(0.136, 0.060));
    vec2 crossWind = mat2(0.941, -0.338, 0.338, 0.941) * xy;
    vec2 ripple = hbWindNoise(crossWind * vec2(0.156, 0.088) + 0.63 * swell + uTime * vec2(-0.159, 0.262));
    vec2 phase = wind * vec2(0.161, 0.084) + uTime * vec2(0.48, 0.29) + 7.1 * swell + 2.2 * ripple;
    vec2 waves = 0.102 * swell + (0.158 * ripple + 0.031 * sin(phase)) * fine;
    waterN = normalize(vec3(waves * fade, 1.0));
  }
  waterN = normalize(mix(waterN, surface, slope));
  float cosTheta = clamp(dot(-incident, waterN), 0.0, 1.0);
  float fres = (0.02 + 0.98 * pow(1.0 - cosTheta, 5.0)) * (1.0 - 0.72 * slope);
  vec3 sky = uAcAmbColor * max(uAcAmbLevel, 0.22) * vec3(0.85, 0.98, 1.25);
  float sparkle = 1.0;
  if (uIblEnabled > 0.5) {
    vec3 refl = reflect(incident, waterN);
    sky = textureLod(uEnvCube, vec3(refl.x, abs(refl.z), -refl.y), 2.5).rgb;
    // The mip includes the sun disc. At altitude that paints a square
    // over the waves and adds a second sun even under a cloud. Limit
    // only the hot texels and leave the glint to the direct light.
    float skyLuma = dot(sky, vec3(0.2126, 0.7152, 0.0722));
    sky *= mix(1.0, min(1.0, 0.155 / max(skyLuma, 0.001)), gate);
    sparkle += (1.85 + 0.89 * band * band) * smoothstep(0.0, 0.33, uWaterReflect);
  }
  highlight = vec3(0.0);
  if (gate > 0.001 && glintStrength > 0.0) {
    float s = clamp(dot(reflect(-sunDir, waterN), -incident), 0.0, 1.0);
    // Unresolved slopes broaden the glint instead of cutting it off.
    // Reduce the peak in proportion to the new lobe exponent.
    float variance = 0.00067 * band * band + 0.0068 * (1.0 - band * band)
                   + 0.0027 * (1.0 - fine * fine) * band * band;
    vec2 lobe = vec2(48.0, 720.0);
    vec2 scale = 1.0 / (1.0 + lobe * variance);
    float glint = dot(vec2(0.10, 2.35) * scale, pow(vec2(s), lobe * scale)) * (0.18 + fres);
    highlight = sparkle * glintStrength * glint * uAcSunColor * max(sunDir.z, 0.0) * gate;
  }
  return sky * fres * uWaterReflect;
}
`;

export const TERRAIN_DISTANT_WATER_GLSL = /* glsl */ `
${TERRAIN_VALUE_NOISE_GLSL}
${TERRAIN_FILTERED_WATER_GLSL}
vec3 terrainWaterLight(vec3 incident, vec3 surface, float slope, float footprint,
                       vec3 sunDir, float glintStrength, float cloudShadow) {
  vec3 highlight;
  vec3 spec = terrainWaterReflection(vWorldXy, vViewDepth, incident, surface, slope,
                                    footprint, sunDir, glintStrength, highlight);
  return spec + highlight * clamp((cloudShadow - 0.3) / 0.7, 0.0, 1.0);
}
`;

// The cloud pass alternates render targets. Reading a near material in
// each terrain tick can pair last frame's texture with this frame's
// projection. Publish all three layers together at the cloud push, even
// when the detailed landblock list is empty.
const cloudReceivers = new WeakMap();
export function terrainCloudReceiver(scene) {
  let slots = cloudReceivers.get(scene);
  if (!slots) {
    slots = {
      uCloudShadowEnabled: { value: 0 },
      uCloudShadowMap: { value: null },
      uCloudShadowStrength: { value: 2 },
      uCloudShadowMatrix0: { value: new Float32Array(16) },
      uCloudShadowMatrix1: { value: new Float32Array(16) },
      uCloudShadowMatrix2: { value: new Float32Array(16) },
    };
    if (scene && typeof scene === "object") cloudReceivers.set(scene, slots);
  }
  return slots;
}

// Detailed materials already receive the inner layer from the renderer.
export function terrainCloudCascades(scene) {
  const { uCloudShadowMatrix1, uCloudShadowMatrix2 } = terrainCloudReceiver(scene);
  return { uCloudShadowMatrix1, uCloudShadowMatrix2 };
}

export function publishTerrainCloud(scene, texture, matrices, strength) {
  if (!scene) return;
  const slots = terrainCloudReceiver(scene);
  if (!texture || !matrices?.[0]?.elements) {
    slots.uCloudShadowEnabled.value = 0;
    slots.uCloudShadowMap.value = null;
    return;
  }
  slots.uCloudShadowEnabled.value = 1;
  slots.uCloudShadowMap.value = texture;
  if (Number.isFinite(strength)) slots.uCloudShadowStrength.value = strength;
  slots.uCloudShadowMatrix0.value.set(matrices[0].elements);
  // A missing projection has w == 0. Clear stale outer layers when
  // switching to a quality setting with fewer shadow cascades.
  const m1 = matrices[1]?.elements;
  const m2 = matrices[2]?.elements;
  if (m1) slots.uCloudShadowMatrix1.value.set(m1);
  else slots.uCloudShadowMatrix1.value.fill(0);
  if (m2) slots.uCloudShadowMatrix2.value.set(m2);
  else slots.uCloudShadowMatrix2.value.fill(0);
}

// At flight altitude a cascade edge can cross an unbroken expanse of
// water. Only sample the next layer when outside the inner map's core.
export const TERRAIN_CLOUD_GLSL = /* glsl */ `
uniform mat4 uCloudShadowMatrix1;
uniform mat4 uCloudShadowMatrix2;
vec2 terrainCloudLayer(highp sampler2DArray shadowMap, vec4 clip, float layer, float strength) {
  if (clip.w <= 0.0) return vec2(1.0, 0.0);
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  vec2 edge = smoothstep(vec2(0.0), vec2(0.08), min(uv, 1.0 - uv));
  float weight = edge.x * edge.y;
  if (weight <= 0.0) return vec2(1.0, 0.0);
  // Takram stores the distance to the cloud front in R. For a receiver
  // below the column the full optical depth is maxDepth (B) + tail (A).
  vec4 sampleDepth = textureLod(shadowMap, vec3(uv, layer), 0.0);
  float depth = max(0.0, sampleDepth.b + sampleDepth.a);
  return vec2(clamp(exp(-depth * strength), 0.3, 1.0), weight);
}
float terrainCloudShadow(highp sampler2DArray shadowMap, mat4 innerMatrix, vec3 worldPos, float strength) {
  vec4 p = vec4(worldPos, 1.0);
  vec2 a = terrainCloudLayer(shadowMap, innerMatrix * p, 0.0, strength);
  if (a.y >= 1.0) return a.x;
  int count = textureSize(shadowMap, 0).z;
  float light = 1.0;
  if (count > 1) {
    vec2 b = terrainCloudLayer(shadowMap, uCloudShadowMatrix1 * p, 1.0, strength);
    if (count > 2 && b.y < 1.0) {
      vec2 c = terrainCloudLayer(shadowMap, uCloudShadowMatrix2 * p, 2.0, strength);
      light = mix(light, c.x, c.y);
    }
    light = mix(light, b.x, b.y);
  }
  return mix(light, a.x, a.y);
}
`;

/**
 * Cheap stable 32-bit hash of a string (FNV-1a). Used only to publish a
 * fingerprint of the shared tail on the probe surface so the validator can
 * confirm both programs carry the same bytes without diffing 2,100 lines.
 * @param {string} s
 * @returns {string} 8-char lowercase hex
 */
export function glslFingerprint(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
