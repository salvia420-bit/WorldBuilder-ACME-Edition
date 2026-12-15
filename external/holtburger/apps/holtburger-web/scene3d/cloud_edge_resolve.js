// scene3d/cloud_edge_resolve.js — `?cloudEdgeResolve` (2026-11-01; DEFAULT ON since the 1070 live A/B the same day, `=off` escapes;
// see the url-flags.md row). Depth-aware temporal upscale of takram clouds.
//
// THE ARTIFACT (owner, 1070 vehicle tour 2026-11-01: "notice artifacts from
// balloon when in front of clouds"; stills 07-cruise-chase / 08-bank-chase): a
// noisy white, 4-px-gridded halo around the balloon wherever it is in front of
// clouds, and a gridded trail on the side it is moving away from.
//
// ROOT CAUSE — takram's temporal upscale (vendor/takram-three-clouds,
// src/shaders/cloudsResolve.frag + src/CloudsPass.ts; its README "Known
// issues": "prone to ghosting ... and disocclusion errors on scene objects").
// The clouds march ONE pixel per 4x4 block per frame (a Bayer slot,
// `ceil(w/4) x ceil(h/4)` texels, CloudsPass.setSize); the resolve writes that
// fresh pixel and fills the other 15 from the reprojected history. Three
// things go wrong at a silhouette:
//   1. velocity: `getClosestFragment` takes the NEAREST depth of the 3x3
//      low-res neighbourhood, so sky pixels up to ~8 px around the balloon
//      reproject with the BALLOON's velocity, and that velocity is a
//      static-world reprojection of a point 20-50 m away while the balloon
//      actually moves with the chase camera — history comes from the wrong
//      place;
//   2. clipping: the variance box is built from neighbourhood texels of BOTH
//      sides (balloon texels hold haze only, alpha ~0; sky texels hold cloud),
//      so it is huge and admits the wrong-side history; this project also runs
//      it at gamma 4 (cloud_volume.js, the 2026-08-01 anti-cycling fix), and
//      `clipAABB` tests rgb only — history ALPHA is never clipped;
//   3. disocclusion: sky pixels the balloon just uncovered keep balloon-era
//      history (haze, alpha ~0 = "no cloud here") until their own Bayer slot
//      comes round, up to 16 frames — the gridded trail.
// In open sky each fresh noisy march used to replace one pixel outright.
// That showed up as crawling grain even while parked under a solid cloud.
//
// THE FIX. The resolve pass learns which side of a silhouette a pixel
// is on, with the same sky test the march itself uses (clouds.frag
// getRayDistanceToScene: scene depth < 1 - 1e-7 after the reversed-Z flip =
// "scene", else "sky"):
//   * a tiny R8 pass records each frame's sky / near / far map after the resolve
//     (`hbPrevSky`, read by the NEXT frame), so the resolve knows the class the
//     history pixel had when it was written. Looking down through clouds
//     from the Hellcat, the wing AND the landscape are scene pixels.
//     Keep their samples and motion vectors separate too.
//   * uniform 3x3 sky → accumulate a jitter-corrected reconstruction every
//     frame, including the fresh Bayer slot. Use the ordinary cloud variance
//     override here and keep the tighter edge setting for silhouettes.
//     From above, a ray can hit both the cloud and distant terrain.
//     Apply the same correction across unobstructed cloud banks. Keep
//     close geometry and clear foreground on takram's path.
//   * uniform neighbourhood, history of the other class (disocclusion) → this
//     frame's samples only (bilinear low-res), no stale history;
//   * neighbourhood straddling the silhouette → velocity and fresh colour
//     from same-side taps only. On the scene side clip all four channels
//     with hbEdgeGamma. On the sky side the sample count can drop to one.
//     Clipping to those moments would stamp one noisy sample across the 4×4
//     block. Blend the sky mean into valid sky history even in the fresh
//     Bayer slot. Check the whole history footprint before interpolating.
// The same-class moments replace the vendor's bilateral and variance loops
// in open sky. Off by URL: nothing is installed.
//
// Live: `window.__cloudEdgeResolve` — `.set(false|true)` (A/B without a
// reload), `.gamma(v)`, `.stats()`.

export const CLOUD_EDGE_GAMMA_DEFAULT = 2;

/** `?cloudEdgeResolve` — DEFAULT ON (owner flip 2026-11-01 after the 1070 live A/B: the gridded fringe around the
 *  balloon against clouds gone, shader compiled clean); `off`/`0`/`false`/`no` turn it off, anything else ON. */
export function cloudEdgeResolveEnabled(search) {
  try {
    const s = search ?? globalThis.location?.search ?? "";
    const v = (new URLSearchParams(s).get("cloudEdgeResolve") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/** `?cloudEdgeGamma=N` (0 < N <= 16) → N, else the default 2. */
export function cloudEdgeGamma(search) {
  try {
    const s = search ?? globalThis.location?.search ?? "";
    const n = Number(new URLSearchParams(s).get("cloudEdgeGamma"));
    if (Number.isFinite(n) && n > 0 && n <= 16) return n;
  } catch (_) { /* default */ }
  return CLOUD_EDGE_GAMMA_DEFAULT;
}

// Anchors in takram's (include-resolved, loop-unrolled) cloudsResolve.frag.
export const ANCHOR_UNIFORM = "uniform vec2 jitterOffset;";
export const ANCHOR_FUNC = "void temporalUpscale(";
export const ANCHOR_CLOSEST = "vec4 depthVelocity = getClosestFragment(lowResCoord);";

// The chase camera can be much closer to the aircraft than one cloud
// march step (84 m on High). Inside a cloud the jittered first step then
// alternates between no cloud and a full sample across adjoining wing
// pixels. Fade the premultiplied overlay on short camera-to-surface rays
// in the full-resolution composite, after its sky return. Leave aerial
// perspective, cloud shadows and the shaft history alone.
export function fadeCloseCloudOverlay(source) {
  const anchor = "if (max(hbCameraHeightM, hbSurfaceHeightM) < 550.0) {";
  const fade = "overlay *= smoothstep(18.0, 65.0, length(viewPosition));";
  if (typeof source !== "string" || source.includes(fade)) return source;
  const i = source.indexOf(anchor);
  if (i < 0 || i !== source.lastIndexOf(anchor) || !source.slice(0, i).includes("vec3 viewPosition = screenToView(")) return source;
  return source.replace(anchor, fade + "\n  " + anchor);
}

const GLSL_UNIFORMS = `
// holtburger ?cloudEdgeResolve (scene3d/cloud_edge_resolve.js)
uniform sampler2D hbSceneDepth;
uniform sampler2D hbPrevSky;
uniform bool hbHistoryValid;
uniform float hbReversedDepth;
uniform float hbCloseDepth;
uniform float hbLogDepth;
uniform float hbCameraNear;
uniform float hbCameraFar;
uniform vec2 hbProjScale;
uniform vec2 hbTargetUvScale;
uniform float hbEdgeGamma;
uniform float hbEdgeEnable;`;

// Close covers the aircraft and chase camera. Split between the 65 m
// overlay fade and the 120 m minimum for filtering over distant terrain.
const CLOSE_VIEW_Z = 90;

// Keep the history test and the march footprint on exactly the same
// boundary. In the R8 pass these classes map to bytes 0, 85 and 255.
const DEPTH_CLASS = `
const int HB_FAR = 0;
const int HB_NEAR = 1;
const int HB_SKY = 3;
int hbDepthClass(const vec2 uv) {
  float d = texture(hbSceneDepth, uv).r;
  if (hbReversedDepth > 0.5) {
    d = 1.0 - d;
  }
  if (d >= 1.0 - 1e-7) return HB_SKY;
  return d < hbCloseDepth ? HB_NEAR : HB_FAR;
}
`;

const GLSL_FUNCS = `${DEPTH_CLASS}

float hbSceneRayDist(const vec2 uv) {
  float d = texture(hbSceneDepth, uv).r;
  if (hbReversedDepth > 0.5) {
    d = 1.0 - d;
  }
  if (d >= 1.0 - 1e-7) {
    return max(hbCameraFar, 1.0);
  }
  float nearZ = max(hbCameraNear, 1e-3);
  float farZ = max(hbCameraFar, nearZ + 1.0);
  if (hbProjScale.x > 0.0) {
    float viewDist;
    if (hbLogDepth > 0.5) {
      viewDist = pow(2.0, d * log2(farZ + 1.0)) - 1.0;
    } else {
      float ndc = d * 2.0 - 1.0;
      viewDist = (2.0 * nearZ * farZ) / max(1e-6, farZ + nearZ - ndc * (farZ - nearZ));
    }
    vec2 ndcXY = uv * 2.0 - 1.0;
    return viewDist * length(vec3(ndcXY * hbProjScale, -1.0));
  }
  return nearZ + d * (farZ - nearZ);
}

ivec2 hbHistoryPixel(const vec2 uv) {
  ivec2 size = textureSize(hbPrevSky, 0);
  return clamp(ivec2(uv * vec2(size)), ivec2(0), size - 1);
}

int hbPreviousClass(const vec2 uv) {
  if (!hbHistoryValid) return -1;
  return int(texelFetch(hbPrevSky, hbHistoryPixel(uv), 0).r * 3.0 + 0.5);
}

// Clip all four channels (alpha too) toward the box centre.
vec4 hbClip4(const vec4 center, const vec4 history, const vec4 extent) {
  vec4 v = history - center;
  vec4 u = abs(v) / (extent + 1e-7);
  float m = max(max(u.x, u.y), max(u.z, u.w));
  return m > 1.0 ? center + v / m : history;
}

// true: wrote color (takram's reprojection is skipped); false: takram's path.
bool hbEdgeResolve(const ivec2 lowResCoord, const vec4 closest, out vec4 color, out vec2 shadowUv) {
  color = vec4(0.0);
  shadowUv = vec2(-1.0);
  if (hbEdgeEnable < 0.5) {
    return false;
  }
  int selfClass = hbDepthClass(vUv);
  bool selfSky = selfClass == HB_SKY;
  float selfRayDist = selfSky ? 1e7 : hbSceneRayDist(vUv);
  ivec2 lowSize = textureSize(colorBuffer, 0);
  ivec2 lowMax = lowSize - 1;
  vec2 uvScale = max(hbTargetUvScale, vec2(1.0));
  vec2 lowUv = clamp(vUv / uvScale, vec2(0.0), vec2(1.0));
  vec2 minUv = 0.5 * texelSize;
  vec2 maxUv = max(minUv, vec2(1.0) - 0.5 * texelSize);
  ivec2 hbFrag = ivec2(gl_FragCoord.xy);
  bool hbCurrent = (bayerIndices[hbFrag.x % 4][hbFrag.y % 4] == (frame % 16));

  int tapClass[9];
  float other = 0.0;
  bool centerMismatch = false;
  bool nearTap = false;
  #ifdef HB_CLOUD_TAPS
  bool activeMarch = false;
  // A cloud can cross the far clip plane without an actual occluder.
  // Keep local silhouettes and the aircraft separate. For remote
  // taps on a long flight view, let either side share the same filter.
  // The stored motion class and the full-resolution history stay exact.
  bool distant = hbCameraFar > 12000.0 && selfRayDist > 7500.0;
  #endif
  for (int i = 0; i < 9; ++i) {
    ivec2 nc = clamp(lowResCoord + neighborOffsets[i], ivec2(0), lowMax);
    #ifdef HB_CLOUD_TAPS
    // The march already sampled the exact jittered depth. Its motion
    // texture is hot from getClosestFragment. Avoid nine full-res reads.
    int code = int(texelFetch(depthVelocityBuffer, nc, 0).a + 0.5);
    activeMarch = activeMarch || (code & 4) != 0;
    tapClass[i] = distant && (code & 8) != 0 ? selfClass : (code & 3);
    #else
    vec2 marchUv = (vec2(nc) + 0.5 + jitterOffset * 0.25) / vec2(lowSize);
    tapClass[i] = hbDepthClass(clamp(marchUv * uvScale, minUv, maxUv));
    #endif
    nearTap = nearTap || tapClass[i] == HB_NEAR;
    if (i == 4) {
      centerMismatch = tapClass[4] != selfClass;
      if (!centerMismatch && (uvScale.x > 1.0001 || uvScale.y > 1.0001)) {
        vec2 lowMarchUv = (vec2(nc) + 0.5 + jitterOffset * 0.25) / vec2(lowSize);
        centerMismatch = hbDepthClass(clamp(lowMarchUv, minUv, maxUv)) != selfClass;
      }
    }
    if (tapClass[i] != selfClass) {
      other += 1.0;
    }
  }

  #ifdef HB_CLOUD_TAPS
  // For a coherent foreground with nine completely empty samples the
  // vendor neighbourhood bounds clamp all four channels to zero. Only
  // the separate shaft history can contribute, with the usual rejection.
  if (!activeMarch && !selfSky && other < 0.5) {
    vec2 prevUv = vUv - closest.gb;
    if (!hbCurrent && all(greaterThanEqual(prevUv, vec2(0.0))) &&
        all(lessThanEqual(prevUv, vec2(1.0))) && hbPreviousClass(prevUv) == selfClass) {
      shadowUv = prevUv;
    }
    return true;
  }
  #endif

  // Runs BEFORE the currentFrame fast-return in cloudsResolve.frag:
  // Keep exact samples on coherent foreground. A raw sky sample here used
  // to make a bright moving dot every fourth pixel around trees and ridges.
  bool openSky = selfSky && other < 0.5;
  bool cloudOverGround = false;
  if (!selfSky && (hbCurrent || other < 0.5)) {
    float alpha = texelFetch(colorBuffer, lowResCoord, 0).a;
    float front = texelFetch(depthVelocityBuffer, lowResCoord, 0).r;
    bool behind = alpha > 1e-4 && front > selfRayDist + 8.0;
    // Keep the plane and nearby scenery exact. Require a clear gap
    // between the bank and the hillside before filtering over terrain.
    cloudOverGround = !centerMismatch && other < 0.5 && selfRayDist > 120.0 &&
      alpha > 1e-4 && front >= 0.0 && front + 24.0 < selfRayDist;
    // A far pixel beside the aircraft must use same-side samples even
    // in the current slot. Otherwise the 4x4 grid reappears on a bank.
    bool farEdge = selfClass == HB_FAR && nearTap;
    if (hbCurrent && !farEdge && !centerMismatch && !behind && !cloudOverGround) {
      return false;
    }
    if (!hbCurrent && behind) {
      return true;
    }
  }

  if (!selfSky && other < 0.5 && !hbCurrent && !cloudOverGround) {
    // Uniform neighbourhood: takram's closest fragment is this side's.
    vec2 prevUv = vUv - closest.gb;
    if (any(lessThan(prevUv, vec2(0.0))) || any(greaterThan(prevUv, vec2(1.0)))) {
      return false; // takram's own rejection path
    }
    if (hbPreviousClass(prevUv) == selfClass) {
      return false; // coherent history: takram's result stands
    }
    color = texture(colorBuffer, lowUv); // disoccluded: this frame's samples only
    if (color.a > 1e-4 && closest.r > selfRayDist + 8.0) {
      color = vec4(0.0);
    }
    return true;
  }
  // Only taps from this side may contribute to velocity and variance.
  vec4 m1 = vec4(0.0);
  vec4 m2 = vec4(0.0);
  float n = 0.0;
  float minAlpha = 1.0, maxAlpha = 0.0;
  vec4 best = openSky ? closest : vec4(1e7, 0.0, 0.0, 0.0);
  for (int i = 0; i < 9; ++i) {
    if (tapClass[i] != selfClass) {
      continue;
    }
    ivec2 nc = clamp(lowResCoord + neighborOffsets[i], ivec2(0), lowMax);
    vec4 c = texelFetch(colorBuffer, nc, 0);
    vec4 dv = openSky ? closest : texelFetch(depthVelocityBuffer, nc, 0);
    if (!selfSky && c.a > 1e-4 && dv.r > selfRayDist + 8.0) {
      // A bilinear fetch here would reach behind the nearer hill.
      cloudOverGround = false;
      c = vec4(0.0);
    }
    minAlpha = min(minAlpha, c.a);
    maxAlpha = max(maxAlpha, c.a);
    m1 += c;
    m2 += c * c;
    n += 1.0;
    if (dv.r < best.r) {
      best = dv;
    }
  }
  if (n < 0.5) {
    if (!selfSky) {
      // Narrow hilltop / ridge crest / spire / tree-top (< 4 px wide) where all 9
      // low-res Bayer samples landed on sky: compare scene ray distance against
      // neighbor cloud frontDepth. Only blend clouds genuinely in front of distant
      // terrain (dv.r + 4.0 < selfRayDist); occlude all clouds behind this hill!
      vec4 fgSum = vec4(0.0);
      float fgCount = 0.0;
      for (int i = 0; i < 9; ++i) {
        ivec2 nc = clamp(lowResCoord + neighborOffsets[i], ivec2(0), lowMax);
        vec4 c = texelFetch(colorBuffer, nc, 0);
        vec4 dv = texelFetch(depthVelocityBuffer, nc, 0);
        if (c.a > 1e-4 && dv.r + 4.0 < selfRayDist) {
          fgSum += c;
          fgCount += 1.0;
        }
      }
      color = fgCount > 0.5 ? (fgSum / fgCount) : vec4(0.0);
      return true;
    }
    return false;
  }
  vec4 mean = m1 / n;
  // Bayer jitter is in pixels of the padded (4 * lowSize) target. Undo it
  // before bilinear reconstruction or the cloud moves with the sample grid.
  // At silhouettes bilinear filtering could reach the opposite side.
  bool smoothCloud = openSky || cloudOverGround;
  vec4 fresh = smoothCloud ? texture(colorBuffer, lowUv - jitterOffset * 0.25 / vec2(lowSize)) : mean;
  vec2 prevUv = vUv - best.gb;
  if (
    any(lessThan(prevUv, vec2(0.0))) ||
    any(greaterThan(prevUv, vec2(1.0))) ||
    hbPreviousClass(prevUv) != selfClass
  ) {
    color = fresh;
    return true;
  }
  if (selfSky && !openSky) {
    // The nearest history texel is sky. A fractional reprojection may also
    // touch a roof, wing or leaf. Only interpolate when all its weight is sky.
    vec4 history = texture(hbPrevSky, prevUv).r > 0.999
      ? texture(colorHistoryBuffer, prevUv)
      : texelFetch(colorHistoryBuffer, hbHistoryPixel(prevUv), 0);
    color = mix(history, mean, 0.16);
    return true;
  }
  float gamma = smoothCloud ? varianceGamma : hbEdgeGamma;
  vec4 extent = sqrt(max(m2 / n - mean * mean, vec4(0.0))) * gamma;
  vec4 history = texture(colorHistoryBuffer, prevUv);
  color = hbClip4(mean, history, extent);
  if (smoothCloud) {
    float alphaBlend = 0.16;
    if (cloudOverGround) {
      // Retain terrain contrast during a turn. Clamp opacity to the
      // current range and give a single noisy march less weight at speed.
      float motion = smoothstep(1.0, 6.0, length(best.gb / texelSize));
      alphaBlend = mix(0.14, 0.065, motion);
      color.a = clamp(history.a, minAlpha, maxAlpha);
    }
    color = mix(color, fresh, vec4(vec3(0.16), alphaBlend));
    shadowUv = prevUv;
  }
  return true;
}

`;

const GLSL_CALL = `
  // holtburger ?cloudEdgeResolve
  vec4 hbColor;
  vec2 hbShadowUv;
  if (hbEdgeResolve(lowResCoord, depthVelocity, hbColor, hbShadowUv)) {
    outputColor = hbColor;
    #ifdef SHADOW_LENGTH
    outputShadowLength = currentShadowLength.r;
    // Preserve takram's separate light-shaft history over coherent clouds.
    if (!currentFrame && hbShadowUv.x >= 0.0) {
      vec4 history = vec4(texture(shadowLengthHistoryBuffer, hbShadowUv).rgb, 1.0);
      outputShadowLength = varianceClipping(shadowLengthBuffer, vUv, currentShadowLength, history, varianceGamma).r;
    }
    #endif // SHADOW_LENGTH
    return;
  }`;

/**
 * Patch takram's resolve fragment source. Returns the patched source, or null
 * when any anchor is missing or not unique (a vendor update) — the caller then
 * installs nothing and the clouds render exactly as before.
 */
export function patchCloudsResolveSource(src) {
  if (typeof src !== "string") return null;
  const once = (a) => {
    const i = src.indexOf(a);
    return i >= 0 && src.indexOf(a, i + a.length) < 0;
  };
  if (!once(ANCHOR_UNIFORM) || !once(ANCHOR_FUNC) || !once(ANCHOR_CLOSEST)) return null;
  if (src.includes("hbEdgeResolve")) return null; // already patched
  return src
    .replace(ANCHOR_UNIFORM, ANCHOR_UNIFORM + GLSL_UNIFORMS)
    .replace(ANCHOR_FUNC, GLSL_FUNCS + ANCHOR_FUNC)
    .replace(ANCHOR_CLOSEST, ANCHOR_CLOSEST + GLSL_CALL);
}

// The classification pass (one R8 write per pixel).
export const CLASS_FRAG = `precision highp float;

uniform sampler2D hbSceneDepth;
uniform float hbReversedDepth;
uniform float hbCloseDepth;

in vec2 vUv;

layout(location = 0) out vec4 outputColor;
${DEPTH_CLASS}
void main() {
  outputColor = vec4(float(hbDepthClass(vUv)) / 3.0, 0.0, 0.0, 1.0);
}
`;

/**
 * Install on a takram CloudsEffect. Returns a handle or null (nothing changed).
 * @param {object} effect  CloudsEffect (needs .cloudsPass with resolveMaterial,
 *   currentMaterial, resolvePass, update)
 * @param {object} THREE   the three namespace
 * @param {{gamma?: number, warn?: Function}} [opts]
 */
export function installCloudEdgeResolve(effect, THREE, opts = {}) {
  const warn = typeof opts.warn === "function"
    ? opts.warn
    : (m) => { try { console.warn(m); } catch (_) { /* no console */ } };
  const cp = effect && effect.cloudsPass;
  const rm = cp && cp.resolveMaterial;
  const cm = cp && cp.currentMaterial;
  const PassCtor = cp && cp.resolvePass && cp.resolvePass.constructor;
  if (!rm || !cm || !cm.uniforms || !cm.uniforms.depthBuffer || typeof PassCtor !== "function" || typeof cp.update !== "function") {
    warn("[clouds] cloudEdgeResolve: takram clouds pass shape not recognised — NOT installed");
    return null;
  }
  const patched = patchCloudsResolveSource(rm.fragmentShader);
  if (!patched) {
    warn("[clouds] cloudEdgeResolve: resolve shader anchors not found — NOT installed");
    return null;
  }
  const gamma = Number.isFinite(opts.gamma) && opts.gamma > 0 ? opts.gamma : CLOUD_EDGE_GAMMA_DEFAULT;
  const depthUniform = cm.uniforms.depthBuffer; // SHARED: setDepthTexture updates both
  const makeVec2 = (x, y) => (typeof THREE.Vector2 === "function"
    ? new THREE.Vector2(x, y)
    : { x, y, set(nx, ny) { this.x = nx; this.y = ny; return this; } });
  const reversed = new THREE.Uniform(0);
  const closeDepth = new THREE.Uniform(0);
  const logDepthU = new THREE.Uniform(0);
  const cameraNearU = new THREE.Uniform(0.1);
  const cameraFarU = new THREE.Uniform(5000);
  const projScaleU = new THREE.Uniform(makeVec2(1, 1));
  const targetUvScaleU = new THREE.Uniform(makeVec2(1, 1));
  const enable = new THREE.Uniform(1);
  const gammaU = new THREE.Uniform(gamma);
  const classRT = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: false,
    type: THREE.UnsignedByteType,
    format: THREE.RedFormat,
    // Linear coverage for the sky history footprint. hbPreviousClass
    // always fetches a single texel to distinguish near and far.
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
  classRT.texture.name = "Clouds.hbPrevSky";
  const classMat = new THREE.RawShaderMaterial({
    name: "HbCloudsSkyClass",
    glslVersion: THREE.GLSL3,
    vertexShader: rm.vertexShader, // takram's fullscreen vert (vUv)
    fragmentShader: CLASS_FRAG,
    uniforms: { hbSceneDepth: depthUniform, hbReversedDepth: reversed, hbCloseDepth: closeDepth },
    depthTest: false,
    depthWrite: false,
  });
  const classPass = new PassCtor(classMat);

  rm.fragmentShader = patched;
  rm.uniforms.hbSceneDepth = depthUniform;
  rm.uniforms.hbPrevSky = new THREE.Uniform(classRT.texture);
  const historyValid = new THREE.Uniform(false);
  rm.uniforms.hbHistoryValid = historyValid;
  rm.uniforms.hbReversedDepth = reversed;
  rm.uniforms.hbCloseDepth = closeDepth;
  rm.uniforms.hbLogDepth = logDepthU;
  rm.uniforms.hbCameraNear = cameraNearU;
  rm.uniforms.hbCameraFar = cameraFarU;
  rm.uniforms.hbProjScale = projScaleU;
  rm.uniforms.hbTargetUvScale = targetUvScaleU;
  rm.uniforms.hbEdgeGamma = gammaU;
  rm.uniforms.hbEdgeEnable = enable;
  // Older vendor builds lack the fourth output. Keep the depth-sampling
  // fallback for those builds, debug views and alternate target formats.
  const motion = cp.currentRenderTarget?.depthVelocity;
  const packedTaps = !!(motion && motion.format === THREE.RGBAFormat &&
    (motion.type === THREE.HalfFloatType || motion.type === THREE.FloatType) &&
    rm.defines && cm.defines && !Object.keys(cm.defines).some(k => k.startsWith("DEBUG_SHOW_")) &&
    cm.fragmentShader?.includes("#ifdef HB_CLOUD_TAPS"));
  if (packedTaps) {
    cm.uniforms.hbCloseDepth = closeDepth;
    cm.defines.HB_CLOUD_TAPS = rm.defines.HB_CLOUD_TAPS = 1;
    cm.needsUpdate = true;
  }
  rm.needsUpdate = true;

  const state = { user: true };
  const stats = {
    installed: true, packedTaps, gamma, frames: 0, classPasses: 0, fullMarchSkips: 0, width: 0, height: 0,
    reversedDepth: false, logDepth: false, packedDepthSkips: 0, nullDepthSkips: 0, lastError: null,
  };
  const RGBA_PACKING = THREE.RGBADepthPacking ?? 3201;
  const origUpdate = cp.update;
  let recorded = false;
  cp.update = function hbCloudEdgeResolveUpdate(renderer, frame, deltaTime) {
    stats.frames += 1;
    // Above the deck takram marches every pixel at half resolution.
    // Its non-upscaling resolve never calls hbEdgeResolve. Skip the R8
    // draw and reject the previous flight's classes on the way down.
    if (rm.temporalUpscale === false) {
      stats.fullMarchSkips += 1;
      enable.value = 0;
      recorded = historyValid.value = false;
      return origUpdate.call(this, renderer, frame, deltaTime);
    }
    // The resolve inside origUpdate reads LAST frame's class map with this
    // frame's depth convention; the class pass after it records this frame's.
    let on = state.user;
    if (cm.depthPacking === RGBA_PACKING) {
      on = false; // packed depth: our raw .r read would be wrong
      stats.packedDepthSkips += 1;
    } else if (depthUniform.value == null) {
      on = false; // unbound depth texture: avoid treating raw 0.0 as foreground scene
      stats.nullDepthSkips += 1;
    }
    let rev = false;
    try { rev = renderer?.state?.buffers?.depth?.getReversed?.() === true; } catch (_) { rev = false; }
    let logD = false;
    try {
      logD = !rev && (
        renderer?.capabilities?.logarithmicDepthBuffer === true ||
        cm.defines?.USE_LOGARITHMIC_DEPTH_BUFFER != null
      );
    } catch (_) { logD = false; }
    reversed.value = rev ? 1 : 0;
    logDepthU.value = logD ? 1 : 0;
    stats.reversedDepth = rev;
    stats.logDepth = logD;

    const cam = this?.mainCamera || effect?.mainCamera || null;
    const nearVal = (cam && Number.isFinite(cam.near) && cam.near > 0)
      ? cam.near
      : ((cm.uniforms?.cameraNear?.value > 0) ? cm.uniforms.cameraNear.value : 0.1);
    const farVal = (cam && Number.isFinite(cam.far) && cam.far > nearVal)
      ? cam.far
      : ((cm.uniforms?.cameraFar?.value > nearVal) ? cm.uniforms.cameraFar.value : 5000);
    cameraNearU.value = nearVal;
    cameraFarU.value = farVal;

    const pm = cam?.projectionMatrix?.elements;
    if (cam?.isOrthographicCamera === true) {
      projScaleU.value.set(0, 0);
    } else if (pm && Math.abs(pm[0]) > 1e-8 && Math.abs(pm[5]) > 1e-8) {
      projScaleU.value.set(1 / Math.abs(pm[0]), 1 / Math.abs(pm[5]));
    } else {
      const ipm = cm.uniforms?.inverseProjectionMatrix?.value?.elements;
      if (ipm && (Math.abs(ipm[0]) > 1e-8 || Math.abs(ipm[5]) > 1e-8)) {
        projScaleU.value.set(Math.abs(ipm[0]), Math.abs(ipm[5]));
      } else {
        projScaleU.value.set(1, 1);
      }
    }

    // Project once, avoiding a depth decode at each of the nine taps.
    // The shader converts reversed depth back to this convention first.
    const z = CLOSE_VIEW_Z;
    closeDepth.value = projScaleU.value.x === 0
      ? (z - nearVal) / (farVal - nearVal)
      : logD ? Math.log2(1 + z) / Math.log2(1 + farVal)
        : farVal * (z - nearVal) / (z * (farVal - nearVal));

    const tus = cm.uniforms?.targetUvScale?.value;
    if (tus && Number.isFinite(tus.x) && Number.isFinite(tus.y) && tus.x > 0 && tus.y > 0) {
      targetUvScaleU.value.set(tus.x, tus.y);
    } else if (this.width > 0 && this.height > 0 && this.temporalUpscale !== false) {
      targetUvScaleU.value.set(
        (Math.ceil(this.width / 4) * 4) / this.width,
        (Math.ceil(this.height / 4) * 4) / this.height,
      );
    } else {
      targetUvScaleU.value.set(1, 1);
    }

    historyValid.value = on && recorded && this.width === classRT.width && this.height === classRT.height;
    recorded = false;
    enable.value = on ? 1 : 0;
    const out = origUpdate.call(this, renderer, frame, deltaTime);
    if (!on) return out;
    try {
      const w = this.width | 0;
      const h = this.height | 0;
      if (w > 0 && h > 0 && (classRT.width !== w || classRT.height !== h)) classRT.setSize(w, h);
      stats.width = classRT.width;
      stats.height = classRT.height;
      const prev = renderer.getRenderTarget();
      try {
        classPass.render(renderer, null, classRT);
        recorded = true;
      } finally {
        renderer.setRenderTarget(prev);
      }
      stats.classPasses += 1;
    } catch (e) {
      stats.lastError = String(e && e.message ? e.message : e);
    }
    return out;
  };

  return {
    stats: () => ({ ...stats, enabled: state.user, gamma: gammaU.value }),
    set(v) { state.user = v !== false && v !== 0 && v !== "off"; return state.user; },
    gamma(v) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0 && n <= 16) gammaU.value = n;
      return gammaU.value;
    },
    dispose() {
      cp.update = origUpdate;
      enable.value = 0;
      try { classRT.dispose(); } catch (_) { /* fail-soft */ }
      try { classMat.dispose(); } catch (_) { /* fail-soft */ }
    },
  };
}
