// scene3d/layered_haze.js — `?layerHaze` (2026-10-08, DEFAULT strength 0.4;
// `=off` escape, `=<0..1>` sets the strength).
//
// Owner on the 1070, distant hills: "they should look like something out of
// princess mononoke" -> picked "layered blue haze", then "something in the
// middle" between the 0.3 / 0.5 arms. Painted landscapes separate their ridges
// with atmosphere: each farther range a little lighter and bluer, mist pooling
// in the low ground while crests stand out. Aerial perspective (takram) is the
// physical part of that and stays as it is; this is the painterly part.
//
// A post pass over EVERYTHING the scene drew (terrain, trees, buildings — a
// terrain-only haze left the objects popping out unhazed in front of it). Per
// pixel: decode the view distance from the composer's stable LOG depth
// (w = exp2(d * log2(far + 1)) - 1, as ssao.js), rebuild the world position,
// then
//   haze = strength * (1 - exp(-max(dist - near, 0) / distScale))
//                   * mix(0.3, 1.0, exp(-max(altitude, 0) / heightScale))
// toward the scene's fog colour (the horizon sky radiance loop.js probes — grey
// under overcast, blue under clear sky) shifted toward blue. Sky pixels (depth
// at the far plane) and sky-blocked cells (dungeons) pass through. One
// full-screen pass, no new scene render; sits after the clouds/aerial
// perspective pass and before bloom/tone mapping (HDR in, HDR out).
//
// 2026-10-20 (improvement hunt A7, gpu-shading-5) — `?postFuse` (default on,
// `=off` escape; atmosphere_pipeline.js). On the split chain (high/ultra) the
// haze is no longer a full-screen pass of its own: LayeredHazeEffect runs the
// same math as the LAST effect of the atmosphere EffectPass, which writes the
// late target itself — one RGBA16F read + write and a depth read less per
// frame. The pass object stays the one state owner (strength, params, camera,
// fog / sky-blocked feeds, `window.__layerHaze`); the effect holds the SAME
// uniform objects and refreshes them through `syncUniforms()`, so both paths
// compute identical values. The unsplit chain keeps the pass (bloom shares the
// post EffectPass there and blurs its raw input).

import * as THREE from "three";
import { BlendFunction, Effect, Pass } from "postprocessing";

export const LAYER_HAZE_DEFAULT = 0.4;
export const LAYER_HAZE_DEFAULTS = Object.freeze({
  nearM: 250,          // no haze nearer than this
  distScaleM: 1400,    // e-folding distance beyond nearM
  heightScaleM: 120,   // e-folding altitude (AC metres): low ground hazes more
  blue: 0.85,          // 0 = the fog colour as is, 1 = shifted fully blue
  maxHaze: 0.85,
});

/** Strength in [0, 1]; 0 = off. `?layerHaze=off` / a number. */
export function layerHazeStrength(search) {
  try {
    const s = search ?? (typeof window !== "undefined" ? window.location?.search : "") ?? "";
    const v = new URLSearchParams(s).get("layerHaze");
    if (v == null || v === "") return LAYER_HAZE_DEFAULT;
    const lv = String(v).toLowerCase();
    if (lv === "off" || lv === "false" || lv === "no") return 0;
    if (lv === "on" || lv === "true" || lv === "yes") return LAYER_HAZE_DEFAULT;
    const n = Number(lv);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : LAYER_HAZE_DEFAULT;
  } catch (_) {
    return LAYER_HAZE_DEFAULT;
  }
}

/** JS mirror of the shader's haze amount (tests + live diagnostics). */
export function layerHazeAmount(strength, distM, altitudeM, p = LAYER_HAZE_DEFAULTS) {
  if (!(strength > 0)) return 0;
  const far = 1 - Math.exp(-Math.max(distM - p.nearM, 0) / Math.max(p.distScaleM, 1));
  const low = Math.exp(-Math.max(altitudeM, 0) / Math.max(p.heightScaleM, 1));
  return Math.min(p.maxHaze, Math.max(0, strength * far * (0.3 + 0.7 * low)));
}

export const LAYER_HAZE_FRAG = /* glsl */ `
uniform sampler2D inputBuffer;
uniform sampler2D tDepth;
uniform float uLogFar;
uniform float uSkyM;
uniform vec3 uHazeFlight;
uniform mat4 uInvProj;
uniform mat4 uCamWorld;
uniform vec3 uHazeColor;
uniform vec4 uHaze;      // strength, nearM, distScaleM, heightScaleM
uniform vec2 uHazeTone;  // blue shift, max haze
varying vec2 vUv;
#ifdef USE_REVERSED_DEPTH_BUFFER
uniform vec2 uNearFar;   // ?reversedZ=on: raw reversed depth -> metres
#endif
void main() {
  vec4 src = texture2D(inputBuffer, vUv);
  if (uHaze.x <= 0.0) { gl_FragColor = src; return; }
#ifdef USE_REVERSED_DEPTH_BUFFER
  float rd = texture2D(tDepth, vUv).r;
  float w = (uNearFar.x * uNearFar.y) / (rd * (uNearFar.y - uNearFar.x) + uNearFar.x);
#else
  float w = exp2(texture2D(tDepth, vUv).r * uLogFar) - 1.0;
#endif
  if (w >= uSkyM) { gl_FragColor = src; return; }
  vec4 r = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 ray = r.xyz / r.w;
  vec3 vpos = ray * (w / max(-ray.z, 1e-4));
  vec3 wpos = (uCamWorld * vec4(vpos, 1.0)).xyz;
  float far = 1.0 - exp(-max(length(vpos) - uHaze.y, 0.0) / max(uHaze.z, 1.0));
  float low = exp(-max(wpos.y, 0.0) / max(uHaze.w, 1.0));
  float h = clamp(uHaze.x * far * mix(0.3, 1.0, low), 0.0, uHazeTone.y);
  // Fade the haze with the distant terrain. Otherwise a straight line
  // survives the aerial pass wherever the camera clips the haze.
  if (uHazeFlight.z > 0.0) {
    float endM = min(uSkyM, uHazeFlight.y);
    h *= 1.0 - uHazeFlight.z * smoothstep(0.60 * endM, endM, w);
  }
  vec3 hc = mix(uHazeColor, uHazeColor * vec3(0.80, 0.93, 1.20), uHazeTone.x);
  gl_FragColor = vec4(mix(src.rgb, hc, h), src.a);
}`;

const VERT = "varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }";

/**
 * The pass. `opts.getFogColor()` -> THREE.Color | null (the haze tint source),
 * `opts.isSkyBlocked()` -> boolean (dungeons: no haze).
 */
export class LayeredHazePass extends Pass {
  constructor(camera, opts = {}) {
    super("LayeredHazePass");
    this.needsSwap = true;
    this.needsDepthTexture = true;
    this.camera = camera; // pmndrs Pass.mainCamera is a no-op setter — keep our own
    this.strength = Number.isFinite(opts.strength) ? opts.strength : layerHazeStrength();
    this.params = { ...LAYER_HAZE_DEFAULTS, ...(opts.params || {}) };
    this.getFogColor = typeof opts.getFogColor === "function" ? opts.getFogColor : () => null;
    this.isSkyBlocked = typeof opts.isSkyBlocked === "function" ? opts.isSkyBlocked : () => false;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        inputBuffer: { value: null },
        tDepth: { value: null },
        uLogFar: { value: Math.log2(5001) },
        // ?reversedZ=on only (declared under USE_REVERSED_DEPTH_BUFFER).
        uNearFar: { value: new THREE.Vector2(0.1, 5000) },
        uSkyM: { value: 4500 },
        uHazeFlight: { value: new THREE.Vector3() },
        uInvProj: { value: new THREE.Matrix4() },
        uCamWorld: { value: new THREE.Matrix4() },
        uHazeColor: { value: new THREE.Color(0.6, 0.7, 0.85) },
        uHaze: { value: new THREE.Vector4() },
        uHazeTone: { value: new THREE.Vector2() },
      },
      vertexShader: VERT,
      fragmentShader: LAYER_HAZE_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.quad);
    this.orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.stats = { frames: 0 };
  }

  setDepthTexture(depthTexture /* , depthPacking */) {
    this.material.uniforms.tDepth.value = depthTexture;
  }

  setCamera(cam) { if (cam) this.camera = cam; }

  /**
   * Every uniform except `inputBuffer`, from the live state: the strength 0
   * rule (sky-blocked cell, no depth yet, non-perspective camera), the camera
   * matrices, the fog tint and the params. Shared by render() and
   * LayeredHazeEffect.update() (`?postFuse`), which holds these same objects.
   */
  syncUniforms() {
    const u = this.material.uniforms;
    const cam = this.camera;
    let strength = this.strength;
    try { if (this.isSkyBlocked()) strength = 0; } catch (_) { /* haze on */ }
    // ?flightView (altitude_policy.js): the haze fades out with altitude while flying (1 on foot)
    const fly = globalThis.__hbFlightHazeScale;
    if (Number.isFinite(fly)) strength *= Math.max(0, Math.min(1, fly));
    if (!u.tDepth.value || !cam || !cam.isPerspectiveCamera) strength = 0;
    if (cam) {
      u.uLogFar.value = Math.log2(cam.far + 1.0);
      u.uNearFar.value.set(cam.near, cam.far);
      u.uSkyM.value = cam.far * 0.9;
      u.uInvProj.value.copy(cam.projectionMatrixInverse);
      u.uCamWorld.value.copy(cam.matrixWorld);
    }
    try { const c = this.getFogColor(); if (c && c.isColor) u.uHazeColor.value.copy(c); } catch (_) { /* last colour */ }
    const p = this.params;
    const onDericost = !!(cam && cam.position && -cam.position.z >= 68928);
    const heightScaleM = onDericost ? Math.max(p.heightScaleM, (Number.isFinite(cam.position.y) ? Math.max(0, cam.position.y) : 200) + p.heightScaleM) : p.heightScaleM;
    u.uHaze.value.set(strength, p.nearM, p.distScaleM, heightScaleM);
    u.uHazeTone.value.set(p.blue, p.maxHaze);
  }

  render(renderer, inputBuffer, outputBuffer) {
    this.material.uniforms.inputBuffer.value = inputBuffer ? inputBuffer.texture : null;
    this.syncUniforms();
    renderer.setRenderTarget(this.renderToScreen ? null : outputBuffer);
    renderer.render(this.scene, this.orthoCam);
    this.stats.frames += 1;
  }

  dispose() {
    this.material.dispose();
    this.quad.geometry.dispose();
  }
}

// `?postFuse` (2026-10-20): LAYER_HAZE_FRAG as a pmndrs mainImage, line for
// line (tests/post_fuse.test.mjs compares the two). The only differences are
// the I/O: the colour arrives as inputColor (the finished cloud / aerial / AO
// composite of the same pass, where the pass read it from the composer buffer
// that composite was written to) and the depth is the EffectMaterial's own
// depthBuffer uniform, the stable depth copy the composer hands every
// depth-reading pass (EffectPass.setDepthTexture), so the same texture the
// pass samples as tDepth and NOT a 17th sampler on a pass ANGLE/D3D11 caps at
// 16. Both are sampled at the material's vUv, never the mainUv-warped UV the
// pass hands mainImage, exactly as the standalone quad does. Basic depth
// packing, as the pass assumes (depthBuffer is the raw .r there too).
export const LAYER_HAZE_EFFECT_FRAG = /* glsl */ `
uniform float uLogFar;
uniform float uSkyM;
uniform vec3 uHazeFlight;
uniform mat4 uInvProj;
uniform mat4 uCamWorld;
uniform vec3 uHazeColor;
uniform vec4 uHaze;      // strength, nearM, distScaleM, heightScaleM
uniform vec2 uHazeTone;  // blue shift, max haze
#ifdef USE_REVERSED_DEPTH_BUFFER
uniform vec2 uNearFar;   // ?reversedZ=on: raw reversed depth -> metres
#endif
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec4 src = inputColor;
  if (uHaze.x <= 0.0) { outputColor = src; return; }
#ifdef USE_REVERSED_DEPTH_BUFFER
  float rd = texture2D(depthBuffer, vUv).r;
  float w = (uNearFar.x * uNearFar.y) / (rd * (uNearFar.y - uNearFar.x) + uNearFar.x);
#else
  float w = exp2(texture2D(depthBuffer, vUv).r * uLogFar) - 1.0;
#endif
  if (w >= uSkyM) { outputColor = src; return; }
  vec4 r = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec3 ray = r.xyz / r.w;
  vec3 vpos = ray * (w / max(-ray.z, 1e-4));
  vec3 wpos = (uCamWorld * vec4(vpos, 1.0)).xyz;
  float far = 1.0 - exp(-max(length(vpos) - uHaze.y, 0.0) / max(uHaze.z, 1.0));
  float low = exp(-max(wpos.y, 0.0) / max(uHaze.w, 1.0));
  float h = clamp(uHaze.x * far * mix(0.3, 1.0, low), 0.0, uHazeTone.y);
  // Fade the haze with the distant terrain. Otherwise a straight line
  // survives the aerial pass wherever the camera clips the haze.
  if (uHazeFlight.z > 0.0) {
    float endM = min(uSkyM, uHazeFlight.y);
    h *= 1.0 - uHazeFlight.z * smoothstep(0.60 * endM, endM, w);
  }
  vec3 hc = mix(uHazeColor, uHazeColor * vec3(0.80, 0.93, 1.20), uHazeTone.x);
  outputColor = vec4(mix(src.rgb, hc, h), src.a);
}`;

/** The pass uniforms the effect shares BY REFERENCE (not inputBuffer, not tDepth). */
export const LAYER_HAZE_EFFECT_UNIFORMS = Object.freeze([
  "uLogFar", "uNearFar", "uSkyM", "uHazeFlight", "uInvProj", "uCamWorld", "uHazeColor", "uHaze", "uHazeTone",
]);

/**
 * `?postFuse` — the haze as the trailing effect of the split chain's
 * atmosphere EffectPass. Attribute NONE: pmndrs 6.39.1 EffectPass sorts its
 * effects by attribute DESCENDING (stable), so appended last it runs after
 * every DEPTH effect (clouds, aerial perspective, horizon dissolve) and after
 * the NONE AO composite — today's AP -> AO -> haze order. SRC blend: the
 * output IS the hazed colour (NORMAL would mix(dst, src, 1.0), which is not
 * bit-exact and re-NaNs a NaN dst; wall 93).
 *
 * `haze` is the LayeredHazePass that owns the state; it is never added to the
 * composer, and as an own Pass property pmndrs Effect.dispose disposes it with
 * this effect (EffectPass.dispose -> effect.dispose).
 */
export class LayeredHazeEffect extends Effect {
  constructor(haze) {
    const u = haze.material.uniforms;
    super("LayeredHazeEffect", LAYER_HAZE_EFFECT_FRAG, {
      blendFunction: BlendFunction.SRC,
      // The pass's own uniform objects: one write in syncUniforms() reaches the
      // compound shader (pmndrs merges effect uniforms by reference) and every
      // reader of `haze.material.uniforms` (tests, diag) alike.
      uniforms: new Map(LAYER_HAZE_EFFECT_UNIFORMS.map((k) => [k, u[k]])),
    });
    this.haze = haze;
    haze.stats.fused = true;
  }

  // EffectPass.setDepthTexture hands every effect the stable depth copy it
  // binds as depthBuffer; keeping it on the pass's tDepth too keeps the "no
  // depth yet -> strength 0" rule in syncUniforms() the pass's own.
  setDepthTexture(depthTexture /* , depthPacking */) {
    this.haze.setDepthTexture(depthTexture);
  }

  update(/* renderer, inputBuffer, deltaTime */) {
    this.haze.syncUniforms();
    this.haze.stats.frames += 1;
  }
}

/** `window.__layerHaze` — live A/B: { strength, params, set(o) }. */
export function installLayerHazeHandle(pass) {
  if (typeof window === "undefined") return;
  window.__layerHaze = pass
    ? {
      get strength() { return pass.strength; },
      set strength(v) { pass.strength = Math.min(1, Math.max(0, Number(v) || 0)); },
      params: pass.params,
      stats: () => ({ ...pass.stats, strength: pass.strength, params: { ...pass.params } }),
    }
    : null;
}
