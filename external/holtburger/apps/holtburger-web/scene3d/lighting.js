// Phase 7.6 + 7.6.1 (3D port follow-on #1) — scene lighting.
//
// Module exports:
//
//   - `setupSceneLighting(scene, opts)` — attaches sun + ambient
//     (+ optional hemisphere) to the Scene. Returns the handles
//     stashed on `liveScene3d.lighting`.
//   - `tickLightingForCellState(scene3d, sessionHandle)` — per-frame
//     hook that:
//       (a) flips sun.visible + boosts ambient.intensity when the
//           wasm cell BFS reports `isCurrentCellIndoor() === true`.
//       (b) sorts `scene3d.activeLights` by squared distance to the
//           active camera and flips `.visible` so only the closest
//           `MAX_ACTIVE_LIGHTS` (32) render — the rest stay parented
//           but contribute nothing.
//   - `attachSetupModelLights(scene3d, wasmExports)` — Phase 7.6.1
//     (follow-on #1) per-SetupModel point/spot lights. Walks every
//     unique setup id used by Holtburg's buildings/statics/entities/
//     cells, calls `wasmExports.fetchSetupModelLights(setupId)`, and
//     parents one `THREE.PointLight` (when `cone_angle == 0`) or
//     `THREE.SpotLight` (when `cone_angle > 0`) per `SetupLight` under
//     the matching part `Object3D` (so the light moves with the rig).
//
// Direction convention: the sun is positioned in three.js WORLD space
// at +x east, +y up, +z south (three.js is Y-up). The
// `setupSceneLighting` API takes the light at the scene root (NOT under
// `worldRoot` which carries the AC-Z-up→three-Y-up rotation), so the
// caller passes a sun position that already lives in the three.js
// Y-up frame. We pick a 45° down-east vector for a 3 PM-ish AC
// daylight feel.
//
// Per-SetupModel lights ARE children of part `Object3D`s — which are
// children of `worldRoot` — so the AC→three rotation is applied to
// them automatically. Their LightInfo.viewer_space_location.origin is
// part-LOCAL in AC coords, which is exactly what
// `Object3D.position.set(x, y, z)` consumes when the Object3D's parent
// is a per-part group in AC coords. No special transform.
//
// Indoor toggle: `tickLightingForCellState` reads
// `sessionHandle.isCurrentCellIndoor()` once per frame. When true,
// `sun.visible = false` and `ambient.intensity` is raised to 0.7 so
// dungeon corridors stay legible without being daylight-bright. When
// false (outdoors), `sun.visible = true` and ambient drops back to
// the outdoor baseline of 0.5. Hard switch (no lerp) — adequate for
// portal-graph transitions which already have a brief async pause
// while EnvCell groups load.
//
// Per-light cap: `MAX_ACTIVE_LIGHTS = 32`. WebGL2's uniform array
// limit varies by GPU (typically 64-256), but three.js
// MeshStandardMaterial recompiles its shader when light counts
// change, so a deterministic cap keeps shader variance low and
// frame-time stable even on dense dungeon scenes. Sort-by-squared-
// distance is one Vector3.distanceToSquared() per light per tick;
// for the few-hundred light count Holtburg's dungeon decorations
// produce, this is sub-microsecond.

import * as THREE from "three";
import { setupCsm, updateCsm, refreshCsmUniforms, MID_CSM_MAP_SIZES } from "./csm.js";
import { lbKeyOf } from "./landblock_lru.js";

// Default sun direction in three.js world space (Y-up). 45° down +
// east-ish so hillshading on the south-facing slopes of Holtburg
// reads as bright while north-facing crannies stay shaded — matches
// the static-site RenderPreviewRenderer baseline.
const DEFAULT_SUN_POS = { x: 60, y: 80, z: 30 };

// Outdoor + indoor ambient intensities. Indoor is higher because the
// sun goes off when isCurrentCellIndoor() flips true; without the
// boost, dungeon corridors would crush to near-black.
const AMBIENT_INTENSITY_OUTDOOR = 0.5;
const AMBIENT_INTENSITY_INDOOR = 0.7;
// From the 0.35 IBL baseline up to 1.4 in the darkest caves.
const MAX_DUNGEON_LIGHT_BOOST = 1.05;

// Warm tint on the ambient — matches AC's pre-lit terrain textures
// which carry a faintly warm bias. 0xfff0e0 is roughly Kelvin ~5500K
// (afternoon sun) with the chroma pulled back so it reads as ambient,
// not directional. Used only as the fail-soft fallback when no
// SkyState snapshot is available (L1 below drives color from the
// snapshot once one exists).
const AMBIENT_COLOR = 0xfff0e0;

// =============================================================================
// Milestone 1 — Clustered Forward+ Froxels (16 x 9 x 24 Logarithmic-Z Clusters)
// =============================================================================
export const FROXEL_CLUSTERS_X = 16;
export const FROXEL_CLUSTERS_Y = 9;
export const FROXEL_CLUSTERS_Z = 24;
export const TOTAL_FROXELS = FROXEL_CLUSTERS_X * FROXEL_CLUSTERS_Y * FROXEL_CLUSTERS_Z; // 3,456
export const MAX_FORWARD_LIGHTS = 256;
export const MAX_LIGHT_INDICES = 4096;

export class FroxelLightGrid {
  constructor() {
    // tClusterHeader: 16 x 216 RG32UI (offset, count per froxel)
    this.clusterHeaderData = new Uint32Array(FROXEL_CLUSTERS_X * (FROXEL_CLUSTERS_Y * FROXEL_CLUSTERS_Z) * 2);
    this.tClusterHeader = new THREE.DataTexture(
      this.clusterHeaderData,
      FROXEL_CLUSTERS_X,
      FROXEL_CLUSTERS_Y * FROXEL_CLUSTERS_Z,
      THREE.RGIntegerFormat,
      THREE.UnsignedIntType
    );
    this.tClusterHeader.internalFormat = "RG32UI";
    this.tClusterHeader.minFilter = THREE.NearestFilter;
    this.tClusterHeader.magFilter = THREE.NearestFilter;
    this.tClusterHeader.generateMipmaps = false;

    // tLightIndices: 64 x 64 R16UI (array of uint16 light indices)
    this.lightIndicesData = new Uint16Array(64 * 64);
    this.tLightIndices = new THREE.DataTexture(
      this.lightIndicesData,
      64,
      64,
      THREE.RedIntegerFormat,
      THREE.UnsignedShortType
    );
    this.tLightIndices.internalFormat = "R16UI";
    this.tLightIndices.minFilter = THREE.NearestFilter;
    this.tLightIndices.magFilter = THREE.NearestFilter;
    this.tLightIndices.generateMipmaps = false;

    // tLightData: 256 x 2 RGBA32F
    // Row 0: pos.xyz, radius
    // Row 1: color.rgb, intensity/decay
    this.lightData = new Float32Array(MAX_FORWARD_LIGHTS * 2 * 4);
    this.tLightData = new THREE.DataTexture(
      this.lightData,
      MAX_FORWARD_LIGHTS,
      2,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    this.tLightData.internalFormat = "RGBA32F";
    this.tLightData.minFilter = THREE.NearestFilter;
    this.tLightData.magFilter = THREE.NearestFilter;
    this.tLightData.generateMipmaps = false;

    this.textures = {
      tClusterHeader: this.tClusterHeader,
      tLightIndices: this.tLightIndices,
      tLightData: this.tLightData,
    };

    this._bins = Array.from({ length: TOTAL_FROXELS }, () => []);
    this._lightWorldPos = new THREE.Vector3();
    this._lightViewPos = new THREE.Vector3();
  }

  update(camera, activeLights) {
    if (!camera || !camera.isPerspectiveCamera) return;
    const near = Math.max(0.1, camera.near || 0.1);
    const far = Math.max(near + 1.0, Math.min(camera.far || 5000, 2000));
    const logFarNear = Math.log(far / near);
    const pm = camera.projectionMatrix.elements;
    const viewMat = camera.matrixWorldInverse;

    for (let f = 0; f < TOTAL_FROXELS; f++) {
      this._bins[f].length = 0;
    }

    const nLights = Math.min(activeLights ? activeLights.length : 0, MAX_FORWARD_LIGHTS);
    let validLightCount = 0;

    for (let i = 0; i < nLights; i++) {
      const l = activeLights[i];
      if (!l || l.visible === false) continue;

      if (typeof l.getWorldPosition === "function") {
        l.getWorldPosition(this._lightWorldPos);
      } else if (l.position) {
        this._lightWorldPos.copy(l.position);
      } else {
        continue;
      }

      const radius = Number.isFinite(l.distance) && l.distance > 0 ? l.distance : 15.0;
      const intensity = Number.isFinite(l.intensity) ? l.intensity : 1.0;
      const color = l.color || { r: 1, g: 1, b: 1 };

      this._lightViewPos.copy(this._lightWorldPos).applyMatrix4(viewMat);
      const w = -this._lightViewPos.z;

      if (w + radius < near || w - radius > far) continue;

      const lightIdx = validLightCount++;

      const row0Offset = lightIdx * 4;
      this.lightData[row0Offset + 0] = this._lightWorldPos.x;
      this.lightData[row0Offset + 1] = this._lightWorldPos.y;
      this.lightData[row0Offset + 2] = this._lightWorldPos.z;
      this.lightData[row0Offset + 3] = radius;

      const row1Offset = (MAX_FORWARD_LIGHTS + lightIdx) * 4;
      this.lightData[row1Offset + 0] = color.r !== undefined ? color.r : 1.0;
      this.lightData[row1Offset + 1] = color.g !== undefined ? color.g : 1.0;
      this.lightData[row1Offset + 2] = color.b !== undefined ? color.b : 1.0;
      this.lightData[row1Offset + 3] = intensity;

      const zMin = Math.max(near, w - radius);
      const zMax = Math.min(far, w + radius);
      const kZ0 = Math.max(0, Math.min(FROXEL_CLUSTERS_Z - 1, Math.floor(24.0 * Math.log(zMin / near) / logFarNear)));
      const kZ1 = Math.max(0, Math.min(FROXEL_CLUSTERS_Z - 1, Math.floor(24.0 * Math.log(zMax / near) / logFarNear)));

      const safeW = Math.max(w, near);
      const projScaleX = pm[0] / safeW;
      const projScaleY = pm[5] / safeW;
      const ndcX0 = (this._lightViewPos.x - radius) * projScaleX;
      const ndcX1 = (this._lightViewPos.x + radius) * projScaleX;
      const ndcY0 = (this._lightViewPos.y - radius) * projScaleY;
      const ndcY1 = (this._lightViewPos.y + radius) * projScaleY;

      const kX0 = Math.max(0, Math.min(FROXEL_CLUSTERS_X - 1, Math.floor((ndcX0 * 0.5 + 0.5) * FROXEL_CLUSTERS_X)));
      const kX1 = Math.max(0, Math.min(FROXEL_CLUSTERS_X - 1, Math.floor((ndcX1 * 0.5 + 0.5) * FROXEL_CLUSTERS_X)));
      const kY0 = Math.max(0, Math.min(FROXEL_CLUSTERS_Y - 1, Math.floor((ndcY0 * 0.5 + 0.5) * FROXEL_CLUSTERS_Y)));
      const kY1 = Math.max(0, Math.min(FROXEL_CLUSTERS_Y - 1, Math.floor((ndcY1 * 0.5 + 0.5) * FROXEL_CLUSTERS_Y)));

      for (let kz = kZ0; kz <= kZ1; kz++) {
        for (let ky = kY0; ky <= kY1; ky++) {
          for (let kx = kX0; kx <= kX1; kx++) {
            const froxelIdx = (kz * FROXEL_CLUSTERS_Y + ky) * FROXEL_CLUSTERS_X + kx;
            this._bins[froxelIdx].push(lightIdx);
          }
        }
      }
    }

    let indexOffset = 0;
    for (let f = 0; f < TOTAL_FROXELS; f++) {
      const bin = this._bins[f];
      const count = Math.min(bin.length, MAX_LIGHT_INDICES - indexOffset);
      this.clusterHeaderData[f * 2 + 0] = indexOffset;
      this.clusterHeaderData[f * 2 + 1] = count;
      for (let j = 0; j < count; j++) {
        this.lightIndicesData[indexOffset + j] = bin[j];
      }
      indexOffset += count;
    }

    this.tClusterHeader.needsUpdate = true;
    this.tLightIndices.needsUpdate = true;
    this.tLightData.needsUpdate = true;
  }

  dispose() {
    this.tClusterHeader.dispose();
    this.tLightIndices.dispose();
    this.tLightData.dispose();
  }
}

// === L1 (render-completeness waves-2, 2026-05-29) — AC diurnal ambient ===
// Retail per-channel lit is `sun·NdotL + ambColor·ambient_level`, clamped
// [0,1], with `ambient_level` floored at LSCAPE_LIGHT_MINIMUM = 0.2
// (acclient.c:40344 constant; floor applied in LScape::set_landscape_lighting
// acclient.c:307024; per-channel combine acclient.c:353860-353899). Holtburg
// already parses + time-lerps the snapshot to SkyState.ambBright /
// ambColorArgb (lib.rs:9645-9699; snapshot in sky_lighting.js:52), but until
// now NOTHING consumed it — legacy ambient was a flat 0.5/0.7 constant and
// the atmosphere SkyLightProbe had no amb term. This drives the legacy
// AmbientLight intensity + color from the snapshot. (Atmosphere/probe path
// is driven in atmosphere_lights.js's tick().) Default-on, fail-soft: with
// no snapshot we keep the prior constant 0.5/0.7 + AMBIENT_COLOR.
const LSCAPE_LIGHT_MINIMUM = 0.2;

/**
 * Unpack AC's ARGB u32 ambient color (0xAARRGGBB) into a normalized
 * {r,g,b} triple in [0,1]. Alpha is ignored (THREE.AmbientLight.color is
 * RGB only). Mirrors lib.rs collect_setup_model_lights ARGB unpack +
 * sky_lighting.js decodeArgb. Returns null on a non-finite / zero input
 * so the caller can fail-soft to the constant tint.
 */
function ambColorFromArgb(argb) {
  const u = argb >>> 0;
  if (!Number.isFinite(u) || u === 0) return null;
  return {
    r: ((u >>> 16) & 0xff) / 255,
    g: ((u >>> 8) & 0xff) / 255,
    b: (u & 0xff) / 255,
  };
}

/**
 * L1 — resolve the AC-faithful ambient (intensity floored at 0.2, color
 * from the ARGB snapshot) for the OUTDOOR case. Indoor keeps the legacy
 * 0.7 boost (the sun goes off indoors, so the snapshot ambient alone
 * would crush dungeon corridors — the indoor boost is a deliberate
 * legibility lever, not a retail value). Returns null when no usable
 * snapshot exists so the caller leaves the constant behavior intact.
 *
 * @param {Object|null} skyState - the cached SkyState snapshot
 *   (`skyLightingController._lastState`); camelCase ambBright/ambColorArgb.
 * @returns {{intensity:number, color:{r,g,b}|null}|null}
 */
function resolveDiurnalAmbient(skyState) {
  if (!skyState) return null;
  const ambBright = +skyState.ambBright;
  if (!Number.isFinite(ambBright)) return null;
  const intensity = Math.max(LSCAPE_LIGHT_MINIMUM, ambBright);
  const color = ambColorFromArgb(skyState.ambColorArgb);
  return { intensity, color };
}

// Sun colour — slightly cooler than the ambient so the directional
// vs. ambient contrast doesn't read as "two warm lights stacked".
const SUN_COLOR = 0xfff2cc;

// Hemisphere light (optional) — adds a sky/ground tint to props that
// don't catch the direct sun. Outdoor scenes only — turned off when
// `setupSceneLighting`'s caller opts out via `includeHemisphere:
// false` (e.g. dungeon-first capture flows).
const HEMI_SKY = 0xb0c8ff;
const HEMI_GROUND = 0x504030;
const HEMI_INTENSITY = 0.15;

/**
 * Attach a directional sun + ambient (+ optional hemisphere) to the
 * Scene's root. The lights live OUTSIDE `worldRoot` (i.e. directly
 * under `scene`) so the AC-Z-up→three-Y-up rotation doesn't apply to
 * them — sun.position is already specified in three.js world space.
 *
 * @param {THREE.Scene} scene - the root scene from `init3D`.
 * @param {Object} opts
 * @param {boolean} [opts.castShadow=false] - whether the directional
 *   light should cast shadows. False by default; enabling this also
 *   requires the renderer's `shadowMap.enabled = true` flag and
 *   tagging every mesh with `castShadow`/`receiveShadow`.
 *   Phase 7.6 ships without shadows enabled (frame-budget headroom
 *   audit lives in Phase 7.7).
 * @param {number} [opts.sceneSize=600] - approximate scene radius in
 *   metres. Sizes the shadow camera's orthographic frustum (only
 *   used when `castShadow === true`). Holtburg's 9-LB neighbourhood
 *   is roughly 576 m square, so 600 m is the natural default.
 * @param {boolean} [opts.includeHemisphere=true] - whether to add a
 *   HemisphereLight. Defaults true. Set false for dungeon-only test
 *   harnesses.
 * @param {Object} [opts.sunPos] - override the default sun position.
 *   `{ x, y, z }` in three.js world space (Y-up).
 *
 * @returns {{
 *   sun: THREE.DirectionalLight,
 *   ambient: THREE.AmbientLight,
 *   hemisphere: THREE.HemisphereLight | null,
 *   lightsGroup: THREE.Group,
 *   dispose: () => void,
 * }}
 */
export function setupSceneLighting(scene, opts = {}) {
  const {
    castShadow = false,
    sceneSize = 600,
    includeHemisphere = true,
    sunPos = DEFAULT_SUN_POS,
    // Visual-fidelity Phase 3.3 — opt into Cascaded Shadow Maps. When
    // true, the sun light's own `castShadow` is forced OFF and three
    // shadow-only DirectionalLights are constructed via `setupCsm` to
    // render per-cascade shadow maps. The two paths are mutually
    // exclusive: when csm:true is passed, the Phase 0.1 single-shadow
    // wiring (sun.castShadow=true) is bypassed entirely.
    csm = false,
  } = opts;

  if (!scene || typeof scene.add !== "function") {
    throw new Error(
      "setupSceneLighting: `scene` must be a THREE.Scene (or .add-able root)"
    );
  }

  const lightsGroup = new THREE.Group();
  lightsGroup.name = "lights";

  // Directional sun. Position is in three.js world space (Y-up).
  // The default is 45° down + east-ish so south-facing Holtburg
  // slopes read bright.
  const sun = new THREE.DirectionalLight(SUN_COLOR, 1.0);
  sun.position.set(sunPos.x, sunPos.y, sunPos.z);
  sun.target.position.set(0, 0, 0);
  sun.name = "sun";

  // CSM mode: the sun's own shadow is OFF; the 3 cascade lights
  // (constructed below) generate shadow maps. CSM and the Phase 0.1
  // single-shadow path are mutually exclusive — picking CSM here means
  // we do NOT run the Phase 0.1 single-shadow setup, regardless of
  // `castShadow` opt-in.
  // On `mid` quality under the atmosphere pipeline, `lighting.sun` has
  // intensity=0 (atmosphere owns direct sun), so the single-shadow pass
  // rasterised an invisible shadow map. Promote `mid` + `castShadow` to
  // lightweight 3-cascade CSM ([1024, 1024, 512], far cascade every 2nd frame)
  // unless `?csm=off` or `?atmosphere=off` explicitly opts out.
  const isMidTier = (() => {
    try {
      const ps = _rp5ReadParams();
      const q = (ps?.get("quality") || "").toLowerCase();
      if (q) return q === "mid";
      return globalThis.window?.liveScene3d?.quality?.preset === "mid";
    } catch (_) {
      return false;
    }
  })();
  const midPromoteCsm = !csm && castShadow && isMidTier && (() => {
    try {
      const ps = _rp5ReadParams();
      const c = (ps?.get("csm") || "").toLowerCase();
      const a = (ps?.get("atmosphere") || "").toLowerCase();
      const cOff = c === "off" || c === "0" || c === "false" || c === "no";
      const aOff = a === "off" || a === "0" || a === "false" || a === "no";
      return !cOff && !aOff;
    } catch (_) {
      return false;
    }
  })();
  const csmEnabled = !!csm || midPromoteCsm;
  if (castShadow && !csmEnabled) {
    sun.castShadow = true;
    // The standalone viewer controls the extent. Gameplay uses a
    // 256 m square for the single map on both lighting paths.
    const halfSize = sceneSize;
    const shadowCam = sun.shadow.camera;
    shadowCam.left = -halfSize;
    shadowCam.right = halfSize;
    shadowCam.top = halfSize;
    shadowCam.bottom = -halfSize;
    shadowCam.near = 0.1;
    shadowCam.far = sceneSize * 4;
    shadowCam.updateProjectionMatrix();
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.00008;
    // Soft-shadow bleed reduction — PCFSoftShadowMap reads radius=4
    // texels by default; nudging the normalBias keeps the shadow
    // tight against the caster's silhouette so building corners don't
    // float over their own shadow.
    sun.shadow.normalBias = 0.05;
  }

  // Ambient — outdoor baseline. `tickLightingForCellState` raises
  // this to AMBIENT_INTENSITY_INDOOR when indoor.
  const ambient = new THREE.AmbientLight(AMBIENT_COLOR, AMBIENT_INTENSITY_OUTDOOR);
  ambient.name = "ambient";

  lightsGroup.add(sun);
  lightsGroup.add(sun.target);
  lightsGroup.add(ambient);

  let hemisphere = null;
  if (includeHemisphere) {
    hemisphere = new THREE.HemisphereLight(HEMI_SKY, HEMI_GROUND, HEMI_INTENSITY);
    hemisphere.name = "hemisphere";
    lightsGroup.add(hemisphere);
  }

  // Problem-A fix — allocate the fixed light pool BEFORE the first render so
  // its per-type count is the constant the renderer compiles against from frame
  // 0. ALWAYS-ON since 2026-06-15; lightPool stays null only under the
  // `?lightPool=off` escape hatch (see getLightPoolConfig).
  let lightPool = null;
  const lpCfg = getLightPoolConfig();
  if (lpCfg.enabled) {
    lightPool = allocateLightPool(lightsGroup, lpCfg);
  }

  // Enable RENDER_LAYER_INDOOR (1) on every scene light so interiors are lit in
  // the ?portalPunch cells pass (camera masked to layer 1; three drops
  // layer-mismatched lights in projectObject) — interior lighting matches the
  // outdoor view (open-door buildings lit by the same sun/sky in or out; see
  // tickLightingForCellState's SeenOutside gate). Layer 0 stays on → the default
  // combined pass is unchanged. (RENDER_LAYER_INDOOR = 1; see index.js.)
  lightsGroup.traverse((o) => {
    if (o.isLight) o.layers.enable(1);
  });
  scene.add(lightsGroup);

  // Visual-fidelity Phase 3.3 — when caller opts into CSM, instantiate
  // the three cascade shadow lights. They share the sun's direction
  // (derived from sunPos.minus(target=origin) = sunPos itself, since
  // the sun targets world origin by default). `refreshCsmUniforms` pushes
  // fresh shadow-map textures + matrices each tick into the bundle's shared
  // `uniforms` (bound by every MaterialCache receiver) and into the terrain
  // materials registered on `patchedMaterials`.
  let csmState = null;
  if (csmEnabled) {
    // RP5 — pass through the optional CSM refit-threshold overrides
    // (?csmCamEps / ?csmSunEps). When absent (null), setupCsm falls back
    // to its own validated CAM/SUN_DELTA_SQ_EPS defaults, so this is a
    // no-op on the default URL.
    const rp5 = getRp5Config();
    const csmOpts = { sunDir: { x: sunPos.x, y: sunPos.y, z: sunPos.z } };
    if (isMidTier && !opts.mapSizes) {
      csmOpts.mapSizes = MID_CSM_MAP_SIZES;
      csmOpts.farCascadeEvery = 2;
    }
    if (rp5.csmCamEps !== null) csmOpts.camDeltaSqEps = rp5.csmCamEps;
    if (rp5.csmSunEps !== null) csmOpts.sunDeltaSqEps = rp5.csmSunEps;
    // 2026-10-20 (improvement hunt shadows-restore-1) — `?csmStable`, default
    // ON: camera-centred cascades with per-cascade slack and staggered sun
    // refits (csm.js header), so a moving / turning camera stops refitting all
    // three and the static cache can overlay. `=off` keeps the view-slice fit.
    csmOpts.stable = rp5.csmStable === true;
    // 2026-10-20 (improvement hunt shadows-restore-5) — `?csmDirectOnly`,
    // default ON: receivers shade the sun's direct term only (csm.js header);
    // `?csmShade` overrides the full-shadow darkness. Fixed for the bundle's
    // life: the receivers compile it in.
    csmOpts.directOnly = rp5.csmDirectOnly === true;
    if (rp5.csmShade !== null && rp5.csmShade !== undefined) csmOpts.shade = rp5.csmShade;
    // 2026-10-20 (improvement hunt shadows-restore-7) — `?csmBias`, default ON:
    // per-cascade depth range (the far cascade's sun-side cap in range) and a
    // texel-scaled receiver bias folded into the cascade matrices (csm.js
    // header); `?csmBiasTexels` sets the texel count. `=legacy` keeps both fixed.
    csmOpts.depthFit = rp5.csmDepthFit === true;
    if (rp5.csmBiasTexels !== null && rp5.csmBiasTexels !== undefined) csmOpts.biasTexels = rp5.csmBiasTexels;
    csmState = setupCsm(scene, csmOpts);
  }

  function dispose() {
    bundle.singleShadow?.dummy.dispose();
    if (sun.shadow && sun.shadow.map && typeof sun.shadow.map.dispose === "function") {
      sun.shadow.map.dispose();
    }
    if (csmState && typeof csmState.dispose === "function") {
      csmState.dispose();
    }
    scene.remove(lightsGroup);
    // RP5 (review fix) — restore three's default per-frame raster cadence
    // on the renderer the static-shadow gate took over. The renderer is
    // owned outside this bundle and can outlive a lighting dispose (soft
    // 3D→2D→3D re-init reusing the same WebGLRenderer); leaving it at
    // autoUpdate=false would freeze a reused renderer's shadows until the
    // next gated session re-warmed them. The gate stashes the renderer it
    // gated on `bundle._rp5GatedRenderer`; restore autoUpdate=true there.
    const gatedRenderer = bundle._rp5GatedRenderer;
    if (gatedRenderer?.shadowMap && gatedRenderer.shadowMap.autoUpdate === false) {
      gatedRenderer.shadowMap.autoUpdate = true;
    }
    bundle._rp5GatedRenderer = null;
  }

  const bundle = { sun, ambient, hemisphere, lightsGroup, csmState, lightPool, dispose };
  if (sun.castShadow && !csmState) bundle.singleShadow = makeSingleShadow(sun);
  if (typeof opts.getDungeonLightPercent === "function") {
    bundle.getDungeonLightPercent = opts.getDungeonLightPercent;
  }
  return bundle;
}

/**
 * Centre the fixed-direction light on the player (three.js world space).
 * The old target at y=0 put high terrain behind the light. Preserve the
 * direction, leave depth for nearby hills and snap the projection, just
 * as we do with the atmospheric sun. Return whether to redraw the map.
 */
export function updateShadowCameraTarget(lighting, targetThreePos) {
  const sun = lighting?.sun;
  if (!sun?.castShadow || !targetThreePos || !sun.target) return false;
  const { x, y, z } = targetThreePos;
  if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
  if (!lighting._shadowSunDir) {
    const offset = new THREE.Vector3().subVectors(sun.position, sun.target.position);
    if (!offset.lengthSq()) return false;
    if (offset.lengthSq() < 400 * 400) offset.setLength(400);
    lighting._shadowSunDir = offset;
  }
  sun.target.position.set(x, Number.isFinite(y) ? y : 0, z);
  sun.position.copy(sun.target.position).add(lighting._shadowSunDir);
  sun.target.updateMatrixWorld();
  return lighting.singleShadow ? fitSingleSun(lighting.singleShadow) : true;
}

// ?shadows=on with cascades disabled. The direct sun can change during
// boot, after the ground receivers have been created. Keep their uniform
// objects stable across this handoff and bind only one depth comparison.
function makeSingleShadow(sun) {
  const dummy = new THREE.DepthTexture(1, 1);
  dummy.compareFunction = THREE.LessEqualCompare;
  dummy.minFilter = dummy.magFilter = THREE.LinearFilter;
  dummy.generateMipmaps = false;
  dummy.needsUpdate = true;
  return {
    sun, dummy, faded: false, dirty: true,
    half: (sun.shadow.camera.right - sun.shadow.camera.left) * 0.5,
    axis: new THREE.Vector3(),
    right: new THREE.Vector3(),
    up: new THREE.Vector3(),
    previous: new THREE.Vector3(),
    terrainUniforms: {
      uCsmShadowMap0: { value: dummy },
      uCsmMatrix0: { value: sun.shadow.matrix },
      uCsmStrength: { value: 0 },
      uCsmShade: { value: 0.55 },
      uSingleShadowBias: { value: 0.0007 },
    },
  };
}

function useAtmosphereShadow(state, sun) {
  // Keep the physical light's own shadow. Sharing the legacy map or
  // camera would let retiring one light invalidate the other.
  const sh = sun.shadow;
  sh.mapSize.copy(state.sun.shadow.mapSize);
  sh.normalBias = 0.05;
  sh.bias = -0.00008;
  state.sun = sun;
  state.dirty = true;
  sun.castShadow = true;
  sh.needsUpdate = true;
}

// The atmosphere's light uses the eye position for the transmittance
// lookup. Leave both it and the target alone. Snap the projection in
// the shadow camera's own axes so a stationary wall stays on the same
// texels as the eye moves, including under a slanted sun.
function fitSingleSun(state) {
  const { sun, axis, right, up } = state;
  const target = sun.target.position;
  const sh = sun.shadow;
  const cam = sh.camera;
  axis.subVectors(sun.position, target);
  const distance = axis.length();
  if (!(distance > 0) || !Number.isFinite(distance)) return false;
  axis.multiplyScalar(1 / distance);
  right.crossVectors(cam.up, axis);
  if (right.lengthSq() < 1e-12) right.set(1, 0, 0);
  else right.normalize();
  up.crossVectors(axis, right);
  // Static receivers are gated at 80 m. Leave room for the follow
  // camera and nearby casters, with 12.5 cm per texel at 2048.
  const { half } = state;
  const texel = 2 * half / sh.mapSize.x;
  const px = right.dot(target);
  const py = up.dot(target);
  const x = Math.round(px / texel);
  const y = Math.round(py / texel);
  const z = Math.round(axis.dot(target) / texel);
  const dx = x * texel - px;
  const dy = y * texel - py;
  const near = Math.max(0.1, distance - 384);
  const far = distance + 384;
  if (cam.left !== dx - half || cam.bottom !== dy - half || cam.near !== near || cam.far !== far) {
    cam.left = dx - half;
    cam.right = dx + half;
    cam.bottom = dy - half;
    cam.top = dy + half;
    cam.near = near;
    cam.far = far;
    cam.updateProjectionMatrix();
  }
  if (state.x === x && state.y === y && state.z === z &&
      axis.distanceToSquared(state.previous) < 1e-10) return false;
  state.previous.copy(axis);
  state.x = x;
  state.y = y;
  state.z = z;
  return true;
}

function refreshSingleShadow(scene3d, state) {
  const { sun, terrainUniforms: u } = state;
  const sh = sun.shadow;
  const depth = sh.map?.depthTexture;
  const muted = sun.visible === false || sun.intensity <= 0 ||
    scene3d._poolSunIndoor === true || scene3d.atmosphereLights?._indoorMute === true;
  const pitch = _csmSunPitchDeg(scene3d);
  const strength = Number.isFinite(pitch) ? csmSunStrength(pitch) : 1;
  u.uCsmShadowMap0.value = depth ?? state.dummy;
  // three updates this matrix in place before drawing the ground.
  u.uCsmMatrix0.value = sh.matrix;
  u.uCsmStrength.value = muted || !depth ? 0 : strength;
  u.uSingleShadowBias.value = 0.10 / (sh.camera.far - sh.camera.near);
  const wasFaded = state.faded;
  state.faded = muted && !!depth;
  return wasFaded && !state.faded;
}

// The sky tick writes the sun direction, intensity and anchor after the
// cell tick. Finish the single map here even on held sky frames.
export function tickAtmosphereShadow(scene3d) {
  const lighting = scene3d?.lighting;
  const state = lighting?.singleShadow;
  if (!state || state.sun === lighting.sun || lighting.csmState) return;
  const moved = fitSingleSun(state);
  const resume = refreshSingleShadow(scene3d, state);
  applyStaticShadowGate(scene3d, lighting, state.dirty || moved || resume);
  state.dirty = false;
}

// Maximum number of per-SetupModel lights allowed to render in any
// one frame. Lights beyond this are kept in the graph but their
// `.visible` flag is flipped off; sorting by distance ensures the
// closest ones always win. 32 is a defensive cap — WebGL2's uniform
// array headroom is well above this on every modern GPU, but
// MeshStandardMaterial recompiles its shader when light counts
// change, so a fixed cap keeps shader-variance low.
const MAX_ACTIVE_LIGHTS = 32;

// Perf C6 — throttle the per-frame light distance sort. We only re-
// sort `scene3d.activeLights` every Nth call to `capActiveLightsByDistance`
// (unless the active light count has changed, in which case we sort
// immediately so a fresh light doesn't sit invisible behind the cap).
// N=4 trades up to 3 frames of staleness on the .visible top-32 set
// for ~75% fewer sorts (a 0.5–1 ms win at ~200-light dungeon density).
// The trade-off: a light that crosses the cap boundary by moving (player
// or light translating) may pop in/out one tick late, visible only at
// the very edge of the 32-light radius. The cap-cross handler (light
// count delta) is always honoured so genuine spawn/despawn isn't
// throttled. Bump higher (8) if frametime audits show more headroom
// is wanted at the cost of more boundary pop.
const LIGHT_SORT_INTERVAL = 4;

// === RP5 (lighting/shadow perf, 2026-06-08) — config knobs ===========
// All parsed ONCE at module load (mirrors the ?fogLerp / ?frameBudget /
// ?netDrainHz pattern used across this stack) and fail-soft to the
// defaults in the Node harness (no `window`). Every lever is reversible
// via URL flag; the static-shadow gate is the only one that touches the
// renderer, and it does so as a PURE raster-skip control (see below).
//
//   ?shadowStaticGate=off   disable the static-scene shadow-raster skip
//                           entirely (renderer.shadowMap.autoUpdate stays
//                           true → three rasters all 3 cascade maps every
//                           frame, pre-RP5 behaviour).
//   ?lightSortInterval=<n>  override LIGHT_SORT_INTERVAL (1..240). Default
//                           4 (PARITY-PRESERVING — same as the prior
//                           hard-coded LIGHT_SORT_INTERVAL). The cap-cross
//                           guard re-sorts immediately on any active-light
//                           count change, so a longer interval only delays
//                           the rare same-count move-across-the-32-boundary
//                           pop, not genuine spawn/despawn — operators who
//                           want the extra headroom can opt INTO 8 via
//                           ?lightSortInterval=8 (was briefly the default;
//                           reverted to 4 to keep the default cap-boundary
//                           pop behaviour byte-identical to pre-RP5).
//   ?shadowMaxStale=<n>     RP5 staleness ceiling: a SECONDARY bound (the
//                           per-caster movement scan re-rasters moving rigs
//                           immediately) that forces a re-raster at least
//                           every N frames so the residual cases (in-place
//                           limb animation, geometry streaming in while
//                           stationary, context restore) can't freeze a
//                           shadow. Default 12 (~200 ms @60fps, ~400 ms
//                           @30fps). `0`/`off` does NOT fully drop the
//                           ceiling — it's CLAMPED to a 60-frame (~1 s)
//                           floor so a permanent freeze is impossible (RED
//                           LINE). An explicit small N (e.g. 1 = every
//                           frame) is honoured as-is (only raises raster
//                           frequency, always safe).
//   ?shadowMoverScope=off   (fps wave 1, 2026-10-17; DEFAULT ON) revert the
//                           per-cascade mover scope (see
//                           applyMoverScopedShadowGate) to the RP5 global
//                           caster hash: ANY rig root moving anywhere — hidden,
//                           off-screen, 300 m away — re-rasters all 3 cascades.
//   ?csmCamEps=<m2> ?csmSunEps=<v2>  override the CSM refit thresholds
//                           (squared metres / squared unit-vector). Larger
//                           = fewer refits + (because the static-shadow
//                           gate reuses the refit decision) fewer rasters,
//                           at the cost of shadow swim on slow pans. Omit
//                           to keep csm.js's validated defaults.
//                           (Stable cascades ignore ?csmCamEps — they refit on
//                           their slack zone — and take ?csmSunEps as the near
//                           cascades' sun epsilon, ×4 for the far one.)
//   ?csmStable=off          (improvement hunt shadows-restore-1, 2026-10-20;
//                           DEFAULT ON under ?csm) back to the view-slice cascade
//                           fit. Stable cascades: camera-centred spheres with
//                           5/10/28 m slack, refit one at a time (csm.js
//                           `refitMask`), so the gate marks only refit cascades
//                           FRUSTUM and the rest overlay their static cache; and
//                           per-cascade ceilings ?shadowMaxStale ×1/×2/×5.
//   ?csmSunFade=off         (improvement hunt shadows-restore-5, 2026-10-20;
//                           DEFAULT ON under ?csm) keep the cascades at full
//                           strength all night. On: csmState.strength = the sky's
//                           time-of-day direct factor (cloud_night.js
//                           cloudDirectFactor of the art elevation, through
//                           ?cloudShadowFadeDeg): 1 by day, 0 for the night block,
//                           and at 0 the gate below rasters no cascade at all.
//   ?csmDirectOnly=off      (shadows-restore-5; DEFAULT ON under ?csm) back to the
//                           whole-colour ×0.45 multiply (after emissive / IBL /
//                           fog). On: the shadow shades the sun's direct term only.
//   ?csmShade=<0..1>        (shadows-restore-5) how much of the shaded term a full
//                           shadow removes. Default 1 with ?csmDirectOnly, 0.55
//                           (the old 0.45 floor) without.
//   ?csmBias=legacy         (improvement hunt shadows-restore-7, 2026-10-20;
//                           DEFAULT ON under ?csm; `off`/`0`/`false`/`no` too) back to
//                           the fixed cascade depth range (light 200 m back, far =
//                           400 m + radius) and the receivers' fixed 0.0007 depth
//                           bias. On: per-cascade back / far (the far cascade's
//                           sun-side cap in range) and a bias of ?csmBiasTexels
//                           texels (ground; casters ×2), capped at the old metres
//                           (csm.js header "DEPTH FIT + TEXEL BIAS").
//   ?csmBiasTexels=<k>      (shadows-restore-7) the ground receivers' bias in texels
//                           of each cascade, 0.25..16, default 2 (eye-test knob).
//   ?csmOffscreenCasters=on (improvement hunt shadows-restore-8, 2026-10-20; DEFAULT
//                           OFF) rigs the render cull hid only because they sit
//                           outside the camera frustum still cast when their
//                           shadow can reach the view (see selectOffscreenCasters).

const RP5_DEFAULT_SHADOW_MAX_STALE = 12;
// RP5 (review fix) — hard floor for the staleness ceiling. `?shadowMaxStale=off`
// / `=0` is clamped to this instead of fully dropping the ceiling, so even the
// residual cases the per-caster movement scan can't see (WebGL context restore
// on the single-shadow path, geometry streaming in while stationary, in-place
// limb animation) ALWAYS self-heal within ~1 s. The gate must never produce a
// permanently-stale shadow (RED LINE), so a true zero ceiling is not offered.
const SHADOW_MAX_STALE_FLOOR = 60;
// PARITY: default == the prior hard-coded LIGHT_SORT_INTERVAL (4). Bumping
// the default to 8 doubled the worst-case same-count cap-boundary pop on the
// DEFAULT URL (3→7 frames) without an opt-in, so the default is held at 4;
// ?lightSortInterval=8 opts into the longer interval for more headroom.
const RP5_DEFAULT_LIGHT_SORT_INTERVAL = 4;

function _rp5ReadParams() {
  if (typeof window === "undefined" || !window.location) return null;
  try {
    return new URLSearchParams(window.location.search);
  } catch (_) {
    return null;
  }
}

/** `?shadowMoverScope` (fps wave 1, 2026-10-17) — default ON; `off`/`0`/`false`/`no` disables. */
function _shadowMoverScopeFlag() {
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get("shadowMoverScope") || "").toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/** `?csmStable` (shadows-restore-1, 2026-10-20) — default ON; `off`/`0`/`false`/`no` disables. */
function _csmStableFlag() {
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get("csmStable") || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/**
 * `?csmSunFade` / `?csmDirectOnly` (shadows-restore-5, 2026-10-20) — default ON;
 * `off`/`0`/`false`/`no` disables. Read once through getRp5Config.
 */
function _csmDefaultOnFlag(name) {
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get(name) || "").trim().toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/**
 * `?csmBias` (shadows-restore-7, 2026-10-20) — default ON (depth fit + texel
 * bias); `legacy` (the documented escape) or `off`/`0`/`false`/`no` disables.
 */
function _csmDepthFitFlag() {
  try {
    const v = (new URLSearchParams(globalThis.location?.search || "").get("csmBias") || "").trim().toLowerCase();
    return !(v === "legacy" || v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}

/** `?csmOffscreenCasters` (shadows-restore-8, 2026-10-20) — OPT-IN, exact `on`. */
function _csmOffscreenCastersFlag() {
  try {
    return (new URLSearchParams(globalThis.location?.search || "").get("csmOffscreenCasters") || "").trim().toLowerCase() === "on";
  } catch (_) {
    return false;
  }
}

// shadows-restore-5 — cloud_night.js CLOUD_SHADOW_FADE_DEG_DEFAULT and the
// [0.5, 45] clamp of its `?cloudShadowFadeDeg` reader (night_ramp.js
// nightNumFlag): the cascades fade on the very knob the cloud shadows use.
const CSM_SUN_FADE_DEG_DEFAULT = 6.0;
const _CSM_DEG_TO_RAD = Math.PI / 180;

/**
 * shadows-restore-5 — the CSM shadow strength for a sun at `artPitchDeg`: 1 at
 * or above `fadeDeg`, linear in sin(elevation) down to 0 at the horizon, 0 below.
 * This IS cloud_night.js `cloudDirectFactor` (same expression, same 0.5 deg
 * floor on the fade); it is restated rather than imported because legacy suites
 * evaluate lighting.js with only its three / csm.js / landblock_lru.js imports
 * stripped. tests/csm_sun_fade.test.mjs pins the two equal.
 * @param {number} artPitchDeg the sky's art elevation (night_ramp.js)
 * @param {number} [fadeDeg=6]
 */
export function csmSunStrength(artPitchDeg, fadeDeg = CSM_SUN_FADE_DEG_DEFAULT) {
  const e = Number.isFinite(artPitchDeg) ? artPitchDeg : 0;
  const f = Math.max(0.5, Number.isFinite(fadeDeg) ? fadeDeg : CSM_SUN_FADE_DEG_DEFAULT);
  const t = Math.sin(e * _CSM_DEG_TO_RAD) / Math.sin(f * _CSM_DEG_TO_RAD);
  return Math.min(1, Math.max(0, t));
}

/**
 * shadows-restore-5 — the elevation the cascades fade on: the sky's ART pitch
 * (atmosphere_sky.js `_artPitchDeg` = night_ramp.js artSunPitchDeg of the same
 * SkyState snapshot — what cloud_night.js feeds cloudDirectFactor), else the
 * raw authored pitch (no atmosphere sky yet / at all: night_ramp's identity
 * arm), else NaN (no sky state: the caller keeps full strength).
 */
function _csmSunPitchDeg(scene3d) {
  const art = scene3d?.atmosphereSky?._artPitchDeg;
  if (Number.isFinite(art)) return art;
  const raw = scene3d?.skyLightingController?._lastState?.dirPitch;
  return Number.isFinite(raw) ? raw : NaN;
}

let _rp5Config;
function getRp5Config() {
  if (_rp5Config !== undefined) return _rp5Config;
  const cfg = {
    shadowStaticGate: true,
    // fps wave 1 (2026-10-17) — per-cascade mover scope; `?shadowMoverScope=off`
    // restores the RP5 global caster hash.
    shadowMoverScope: _shadowMoverScopeFlag(),
    // shadows-restore-1 — stable CSM cascades; read at setupSceneLighting.
    csmStable: _csmStableFlag(),
    // shadows-restore-5 — time-of-day cascade strength (per tick) and the
    // sun-term shade (read at setupSceneLighting); csmShade null ⇒ csm.js's
    // per-mode default; csmFadeDeg = ?cloudShadowFadeDeg.
    csmSunFade: _csmDefaultOnFlag("csmSunFade"),
    csmDirectOnly: _csmDefaultOnFlag("csmDirectOnly"),
    csmShade: null,
    csmFadeDeg: CSM_SUN_FADE_DEG_DEFAULT,
    // shadows-restore-7 — per-cascade depth range + texel bias (read at
    // setupSceneLighting); csmBiasTexels null ⇒ csm.js's default (2).
    csmDepthFit: _csmDepthFitFlag(),
    csmBiasTexels: null,
    // shadows-restore-8 — off-screen rig shadow casters (per gate tick).
    csmOffscreenCasters: _csmOffscreenCastersFlag(),
    lightSortInterval: RP5_DEFAULT_LIGHT_SORT_INTERVAL,
    shadowMaxStaleFrames: RP5_DEFAULT_SHADOW_MAX_STALE,
    csmCamEps: null, // null ⇒ use csm.js's validated default
    csmSunEps: null,
  };
  const ps = _rp5ReadParams();
  if (ps) {
    const gate = ps.get("shadowStaticGate");
    if (typeof gate === "string" && gate.toLowerCase() === "off") {
      cfg.shadowStaticGate = false;
    }
    const lsi = ps.get("lightSortInterval");
    if (lsi !== null) {
      const n = parseInt(lsi, 10);
      // Clamp to a sane band: 1 = sort every frame (pre-throttle), 240 =
      // ~4 s @60fps worst-case boundary-pop lag. The count-delta guard in
      // capActiveLightsByDistance still forces an immediate re-sort on any
      // spawn/despawn regardless of this interval.
      if (Number.isFinite(n) && n >= 1) cfg.lightSortInterval = Math.min(240, n);
    }
    const sms = ps.get("shadowMaxStale");
    if (sms !== null) {
      if (sms.toLowerCase() === "off" || sms === "0") {
        // RP5 (review fix) — `off`/`0` does NOT fully drop the ceiling.
        // The per-caster movement scan (scanDynamicCasterMovement) already
        // re-rasters on any moving rig, but a handful of residual cases
        // (WebGL context restore on the single-shadow path, geometry
        // streaming in while the player is stationary, in-place limb
        // animation) have no explicit signal. Clamp to a 60-frame floor
        // (~1 s @60fps) so those cases ALWAYS self-heal within a second —
        // the gate must never produce a permanently-stale shadow (RED
        // LINE). 60 frames is still ~98% fewer rasters than autoUpdate.
        cfg.shadowMaxStaleFrames = SHADOW_MAX_STALE_FLOOR;
      } else {
        // An explicit numeric N is the operator deliberately choosing the
        // ceiling. Small N (e.g. ?shadowMaxStale=1 = re-raster every frame)
        // only INCREASES raster frequency, so it's safe and left as-is —
        // the floor only guards the "drop the ceiling entirely" (off/0)
        // case above, which is the only way to reach a permanent freeze.
        const n = parseInt(sms, 10);
        if (Number.isFinite(n) && n >= 1) cfg.shadowMaxStaleFrames = Math.min(600, n);
      }
    }
    const camEps = parseFloat(ps.get("csmCamEps"));
    if (Number.isFinite(camEps) && camEps >= 0) cfg.csmCamEps = camEps;
    const sunEps = parseFloat(ps.get("csmSunEps"));
    if (Number.isFinite(sunEps) && sunEps >= 0) cfg.csmSunEps = sunEps;
    // shadows-restore-5 — numeric knobs: out-of-range clamps, garbage = default
    // (night_ramp.js nightNumFlag semantics for the shared fade knob).
    const shadeRaw = ps.get("csmShade");
    if (shadeRaw !== null && shadeRaw !== "") {
      const k = Number(shadeRaw);
      if (Number.isFinite(k)) cfg.csmShade = Math.min(1, Math.max(0, k));
    }
    const fadeRaw = ps.get("cloudShadowFadeDeg");
    if (fadeRaw !== null && fadeRaw !== "") {
      const f = Number(fadeRaw);
      if (Number.isFinite(f)) cfg.csmFadeDeg = Math.min(45, Math.max(0.5, f));
    }
    // shadows-restore-7 — same semantics: out-of-range clamps (csm.js clamps
    // to 0.25..16 as well), garbage / absent = csm.js's default.
    const btRaw = ps.get("csmBiasTexels");
    if (btRaw !== null && btRaw !== "") {
      const bt = Number(btRaw);
      if (Number.isFinite(bt)) cfg.csmBiasTexels = Math.min(16, Math.max(0.25, bt));
    }
  }
  _rp5Config = cfg;
  return _rp5Config;
}

/** Test seam: `undefined` re-reads the URL on next use; an object merges over the defaults. */
export function __resetRp5ConfigForTest(next) {
  _rp5Config = undefined;
  if (next && typeof next === "object") _rp5Config = { ...getRp5Config(), ...next };
}

// === Problem-A fix (2026-06-15) — fixed light POOL (always-on; ?lightPool=off) =====
// THE FREEZE: three.js bakes the per-type COUNT of *visible* lights into every
// lit material's shader program cache key (WebGLPrograms numPointLights/
// numSpotLights/…; a `.visible=false` light is skipped in projectObject so it
// is NOT counted — confirmed in three r184 WebGLPrograms.js / WebGLLights.js).
// So ANY change to the visible point/spot count forces three to RELINK the
// program of EVERY lit material in the scene on the next frame. Two sites churn
// that count: `capActiveLightsByDistance` flips a source light's `.visible` to
// enforce the 32-cap whenever the nearest-set shifts, and the entity SetLight
// (hook 25) flips a creature's lights `.visible` on every spell cast. At high
// quality (POM/CSM/normal maps) each program link is multi-ms and AC scenes
// hold hundreds–thousands of unique materials, so one count change = the
// multi-second main-thread seize the user sees when a monster casts.
//
// THE FIX (retail-faithful — D3D had a HARD 8 fixed light slots
// [acclient.h FFLightEnable[8]] and SetLightHook just toggled a STATE BIT, the
// light COUNT never changed [acclient.c set_lights @317037]): keep a
// FIXED-COUNT pool of point + spot lights allocated once at setup, ALWAYS
// `.visible=true`, never added/removed/visibility-toggled → the per-type count
// is constant forever → three compiles each lit program exactly once and never
// relinks. The real per-part "source" lights stay PERMANENTLY `.visible=false`
// (uncounted, constant 0 contribution) and serve only as live world-position +
// colour + intensity carriers; each frame the nearest `pointCount`/`spotCount`
// of them are copied into the pool slots and unused slots driven to intensity 0.
// Zero recompiles, zero visual change (same nearest-N selection + identical
// params). ALWAYS-ON (2026-06-15, live-validated); `?lightPool=off` reverts to
// the byte-identical legacy `.visible`-cap path. The sun's indoor/outdoor flip
// is the same bug class (a DirectionalLight count change on dungeon entry) and
// gets the same intensity-swap treatment.
//
//   ?lightPool=off       revert to the legacy .visible cap (escape hatch)
//   ?lightPoolSize=<n>   point-pool size (default 16 = LIGHT_POOL_DEFAULT_POINT —
//                        8 after the 2026-06-22 shader-compile-trim, raised to 16
//                        2026-07-05, see below; =32 restores the prior 32-slot
//                        selection exactly)
//   ?lightPoolSpot=<n>   spot-pool size (default 2; spots are ~absent in the
//                        shipped base DAT so this is headroom, not real cost)
//
// 2026-06-22 (shader-compile-trim) — default pool shrunk 32/8 → 8/2. Each lit
// MeshStandardMaterial fragment UNROLLS the physical BRDF over the fixed pool
// (6 dir + N point + M spot `RE_Direct` sites); at 32/8 that is 46 sites ≈ half of the
// ~4.4k-line surface fragment, and the 1070 ANGLE/D3D11 backend links each surface
// program SYNCHRONOUSLY at first use — measured ~59.6 s of the cold first-load
// draw-distance stall (`pvsRingRadius=10`, 72 programs). 8/2 = 16 sites cut surface
// link −76 % (4334 → 1058 ms on the heaviest program) with NO visible change: daytime
// is byte-identical (entityLights is default-OFF → the point pool is ~empty), and the
// dusk + `?entityLights=on` dense-light worst case is visually identical (the pool keeps
// the NEAREST sources, which dominate; the sun + ambient carry building light) —
// human-verified 2026-06-22. Retail had 8 fixed HW light slots. Still a FIXED count, so
// it compiles ONCE and never relinks (the spell-freeze fix holds). The exact prior look
// is one flag away: `?lightPoolSize=32&lightPoolSpot=8`.
// 2026-07-05 (torch-immersion) — point default raised 8 → 16. With the
// nearest-set now sorted against the PLAYER instead of the orbiting camera
// (capActiveLightsByDistance) PLUS selection hysteresis (below), torches no
// longer pop as you turn the view / step, but a small pool still leaves a
// torch-dense corridor with only the nearest few lit at once; 16 roughly
// doubles the simultaneously-lit props. Cost is real on a COLD gpu — each slot
// unrolls one more RE_Direct site into every lit-surface fragment, lengthening
// first-load shader link on the 1070: 6 dir + 16 pt + 2 spot = 24 sites vs the
// prior 16. `?lightPoolSize=8` restores the perf-min; `=32` restores full
// retail-era density.
const LIGHT_POOL_DEFAULT_POINT = 16;
const LIGHT_POOL_DEFAULT_SPOT = 2;
// Selection hysteresis (0 < h ≤ 1): an already-selected source's squared sort
// distance is scaled by `h`, so a challenger must be ~√h closer to evict it.
// Kills the boundary flicker where the Nth / (N+1)th torch trade the last slot
// as you move. 1.0 disables. 0.64 → challenger must be within 0.8× the
// incumbent's distance (a ~20 % stick band). Tunable via `?lightHysteresis=`.
const LIGHT_POOL_HYSTERESIS_DEFAULT = 0.64;

let _lightPoolConfig;
function getLightPoolConfig() {
  if (_lightPoolConfig !== undefined) return _lightPoolConfig;
  const cfg = {
    // ALWAYS-ON since 2026-06-15 — LIVE-VALIDATED on the Dell (headless
    // SwiftShader + live ace-server, four @create-12 Red Phyntos Wasps casting):
    // entityLights spell casts went from a 30.8 s main-thread freeze (+14 shader
    // relinks, programs 37→51) to a perfectly FLAT program count with ZERO stalls
    // — same wasps, same spells, pool on. The legacy `.visible`-cap path stays
    // reachable via `?lightPool=off` (debug / A-B escape hatch).
    enabled: true,
    pointCount: LIGHT_POOL_DEFAULT_POINT,
    spotCount: LIGHT_POOL_DEFAULT_SPOT,
    hysteresis: LIGHT_POOL_HYSTERESIS_DEFAULT,
  };
  const ps = _rp5ReadParams();
  if (ps) {
    const v = (ps.get("lightPool") || "").toLowerCase();
    // Opt-out only — on/true/1/yes are accepted no-ops (it's the default now).
    if (v === "off" || v === "false" || v === "0" || v === "no") cfg.enabled = false;
    const sz = parseInt(ps.get("lightPoolSize"), 10);
    if (Number.isFinite(sz) && sz >= 1) cfg.pointCount = Math.min(128, sz);
    const sp = parseInt(ps.get("lightPoolSpot"), 10);
    if (Number.isFinite(sp) && sp >= 0) cfg.spotCount = Math.min(32, sp);
    // `?lightHysteresis=1` disables the stick band (pure nearest-N); lower
    // values stick harder. Clamp to (0, 1].
    const hy = parseFloat(ps.get("lightHysteresis"));
    if (Number.isFinite(hy) && hy > 0 && hy <= 1) cfg.hysteresis = hy;
  }
  _lightPoolConfig = cfg;
  return _lightPoolConfig;
}

// Test seam — let the headless harness reset the module-cached config so each
// case can exercise a different `?lightPool*` combination (mirrors how the RP5
// tests would reset `_rp5Config` if they needed to).
export function __resetLightPoolConfigForTest(next) {
  _lightPoolConfig = next === undefined ? undefined : next;
}

// === RND-05/03 (2026-07-27) — CELL-SCOPED light selection (?cellLights) ====
// RQ-05 ("lamps light the nearest thing to the CAMERA, not their own room") /
// RQ-07 ("walking behind benches turns off lights") root fix. Retail NEVER
// selects lights by camera or per frame:
//   - the STATIC pool is rebuilt only when the viewer's CELL ID changes
//     (`CellManager::ChangePosition` acclient.c:146717 zeroes the pools and
//     calls `CEnvCell::flush_cells` acclient.c:349880, which walks the loaded
//     visible-cell table calling `CObjCell::add_static_to_global_lights`
//     acclient.c:346859);
//   - ranking inside the pool is squared distance from the VIEWER's global
//     position (`Render::insert_light` acclient.c:380524, insertion sort,
//     caps 40 static / 7 dynamic, acclient.c:45530);
//   - camera ORIENTATION appears nowhere in selection.
// Port: scope the pool candidates to the player's current cell + its
// portal/PVS-visible cells (`sessionHandle.getRenderSet(1)` — the same
// camera-independent BFS set the cell-visibility tick consumes), rebuild the
// selection ONLY when that set (or the source count) changes, and rank
// overflow by player distance² (retail's insert_light rule). Selection churn
// disappears STRUCTURALLY, so the per-light hysteresis stick-band is not
// needed on this path. The fixed pool slot count is untouched (relink-freeze
// rule: slot COUNT never changes; unused slots idle at intensity 0).
//
//   ?cellLights=off        escape hatch → the 2026-07-05 player-distance +
//                          hysteresis selection (byte-identical legacy path).
//                          OPT-OUT ONLY: absent/any-other-value = ON (the
//                          shipped default), and ONLY the explicit off-family
//                          disables — mind the `!== "off"` footgun.
//   ?viewerLight=on        OPT-IN: retail's hidden always-on player light
//                          (SmartBox viewer_light: point, WHITE, falloff 10.0
//                          [acclient.c:44837], default intensity 0.5*4.5=2.25
//                          [acclient.c:765774], carried 2 m above the player
//                          origin [SmartBox::set_viewer acclient.c:144016]).
//                          Added to the candidate list at distance² = -1 so it
//                          always wins slot 0 (retail adds it to the DYNAMIC
//                          pool first on every viewer move, and dynamics get
//                          HW slots before statics — minimize_object_lighting
//                          acclient.c:380659). Default OFF until eye-tested.
//   ?viewerLightIntensity=<f>  override the 2.25 (clamped to the LG1 cap).
const VIEWER_LIGHT_FALLOFF = 10.0; // acclient.c:44837 SmartBox::s_fViewerLightFalloff
const VIEWER_LIGHT_INTENSITY = 2.25; // acclient.c:765774 (0.5 * 4.5)

let _cellLightsConfig;
function getCellLightsConfig() {
  if (_cellLightsConfig !== undefined) return _cellLightsConfig;
  const cfg = {
    // DEFAULT ON (explicit opt-out only). Requires the light pool — the
    // legacy `.visible`-cap path keeps its historic behavior untouched.
    enabled: true,
    viewerLight: false,
    viewerIntensity: VIEWER_LIGHT_INTENSITY,
  };
  const ps = _rp5ReadParams();
  if (ps) {
    const v = (ps.get("cellLights") || "").toLowerCase();
    if (v === "off" || v === "false" || v === "0" || v === "no") cfg.enabled = false;
    // Viewer light is a strict OPT-IN (only the on-family enables) so the
    // bare default URL renders byte-identically until it's eye-tested.
    const vl = (ps.get("viewerLight") || "").toLowerCase();
    if (vl === "on" || vl === "1" || vl === "true" || vl === "yes") cfg.viewerLight = true;
    const vi = parseFloat(ps.get("viewerLightIntensity"));
    if (Number.isFinite(vi) && vi >= 0) {
      cfg.viewerIntensity = Math.min(LIGHT_INTENSITY_CLAMP, vi);
    }
  }
  _cellLightsConfig = cfg;
  return _cellLightsConfig;
}

// Test seam — mirrors __resetLightPoolConfigForTest for the ?cellLights knobs.
export function __resetCellLightsConfigForTest(next) {
  _cellLightsConfig = next === undefined ? undefined : next;
}

// === RND-04 (2026-07-27) — baked statics leave the pool ====================
// Once a cell's static lights are burned into its mesh vertices (Rust bake in
// lib.rs, consumed by the materials.js emissive-add), keeping the same lights
// live is a DOUBLE count of the same photons AND re-creates exactly the slot
// competition RND-05/03 exists to kill. Retail's `Render::minimize_envcell_lighting`
// (acclient.c:379652) enables dynamic lights ONLY for an EnvCell draw for the
// same reason. So: interior cell statics stop being recorded at all — no
// THREE.PointLight is constructed, nothing enters `scene3d.activeLights`, and
// the pool is left to dynamics (entity SetLight, spell glows, viewer light),
// which is under the slot budget by construction.
//
// SCOPE — this drops cell statics ONLY. Outdoor building/static lamps
// (`__lbKey`-stamped) and entity lights are untouched.
//
// KNOWN DELTA, deliberately not papered over: retail's OBJECT draw path
// (`Render::minimize_object_lighting` / `remove_object_light` @0x0054C1B0)
// still walks the static pool, so retail's interior PROPS are lit by the same
// lamps that the walls have baked. We bake the room mesh only, so props fall
// back to ambient. `?vertexBakePool=keep` restores those lights to the pool
// (props lit, walls double-lit) as the A/B arm until the prop bake lands.
//
// GATE — `scene3d._acVertexBakeActive` is set by cells.js only when a cell
// mesh ACTUALLY carried the `acBakedLight` attribute. A wasm bundle that
// predates the bake therefore leaves this path completely dormant instead of
// darkening every dungeon.
//
// Reader semantics: `?vertexBake=off` (the off-family) and
// `?vertexBakePool=keep` are the only strings that disable this; an ABSENT
// param is ON.
let _vertexBakePoolConfig;
function getVertexBakePoolConfig() {
  if (_vertexBakePoolConfig !== undefined) return _vertexBakePoolConfig;
  const cfg = { dropCellStatics: true };
  const ps = _rp5ReadParams();
  if (ps) {
    const bake = (ps.get("vertexBake") || "").toLowerCase();
    if (bake === "off" || bake === "false" || bake === "0" || bake === "no") {
      cfg.dropCellStatics = false;
    }
    const keep = (ps.get("vertexBakePool") || "").toLowerCase();
    if (keep === "keep" || keep === "on" || keep === "1") cfg.dropCellStatics = false;
  }
  _vertexBakePoolConfig = cfg;
  return _vertexBakePoolConfig;
}

// Test seam — mirrors the two above.
export function __resetVertexBakePoolConfigForTest(next) {
  _vertexBakePoolConfig = next === undefined ? undefined : next;
}

// FNV-1a over a sorted Uint32Array — the cell-set identity key. getRenderSet
// returns sorted-ascending ids, so equal sets hash equal without re-sorting.
function hashCellSet(arr) {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < arr.length; i += 1) {
    h = (h ^ (arr[i] | 0)) | 0;
    h = (h + ((h << 1) | 0) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) | 0;
  }
  // Mix the length so {} and {0} can't collide at 0.
  return (h ^ (arr.length + 1)) | 0;
}

// Item 5 — Holtburg night-lighting test-area & indoor-bleed constants:
//   - Fix 5.1: 0x02000364 is Turbine's 100%-translucent 3-vertex dummy test-light
//     marker floating 2.51 m in mid-air above the Holtburg Lifestone.
//   - Fix 5.2: 0x020005D8 / 0x020005D9 / 0x02000706 are early hearth/campfire/bonfire
//     Setups whose DAT LightInfo is displaced to (-2.0, -2.0, +2.0) while the fire
//     sits at (0, 0, +1.8..+2.15), pushing 12 m orange lights 2.83 m outside solid
//     cottage chimney walls onto empty grass.
//   - Fix 5.5: cap indoor SeenOutside light bleed radius to <= 8 m when the player
//     is outdoors (`playerCell < 0x0100`), and require indoor EnvCell containers in
//     `scene3d.cellContainers3d` to actually be drawn (`container.visible === true`).
export const SUPPRESSED_SETUP_LIGHT_MODELS = new Set([0x02000364]);
export const RECENTERED_HEARTH_SETUP_IDS = new Set([0x020005d8, 0x020005d9, 0x02000706]);
export const HEARTH_ENCLOSED_MAX_RANGE_M = 5.5;
export const OUTDOOR_SEEN_OUTSIDE_BLEED_MAX_M = 8.0;

/**
 * Fix 5.5: When `scene3d.cellContainers3d` is populated, an indoor `EnvCell`
 * (`(cellId & 0xffff) >= 0x0100`) is eligible to contribute lights ONLY if its
 * rendered cell container is actually visible (`container.visible === true`),
 * rather than relying solely on `getRenderSet(1)`'s unclipped multi-room PVS closure.
 */
export function isIndoorCellDrawn(scene3d, cellId) {
  if (cellId == null) return true;
  const cid = cellId >>> 0;
  if ((cid & 0xffff) < 0x0100) return true;
  const containers = scene3d?.cellContainers3d;
  if (containers instanceof Map && containers.size > 0) {
    const c = containers.get(cid);
    return Boolean(c && c.visible === true && c.parent !== null);
  }
  return true;
}

/**
 * Fix 5.5: True when the local player/viewer is outdoors (`playerCell < 0x0100`).
 */
export function isPlayerOutdoorsForLights(scene3d, sessionHandle = null) {
  if (sessionHandle) {
    if (typeof sessionHandle.currentCellId === "function") {
      try {
        const pc = sessionHandle.currentCellId() >>> 0;
        if (pc !== 0) return (pc & 0xffff) < 0x0100;
      } catch (_) {}
    }
    if (typeof sessionHandle.isCurrentCellIndoor === "function") {
      try {
        return !sessionHandle.isCurrentCellIndoor();
      } catch (_) {}
    }
  }
  if (typeof scene3d?._playerCellId === "number" && (scene3d._playerCellId >>> 0) !== 0) {
    return ((scene3d._playerCellId >>> 0) & 0xffff) < 0x0100;
  }
  if (typeof scene3d?._playerCellIndoorRaw === "boolean") {
    return !scene3d._playerCellIndoorRaw;
  }
  if (typeof scene3d?._currentCellIndoor === "boolean") {
    return !scene3d._currentCellIndoor;
  }
  return false;
}

/**
 * Fix 5.3: Dynamically synchronize an entity-owned light's indoor `__cellId`
 * (leaving outdoor entities `userData.__cellId === undefined`) and check
 * whether its owning entity / ancestor chain is hidden or cell-culled.
 */
export function syncAndCheckLightOwnerHidden(light, scene3d = null) {
  if (!light) return true;
  if (light.emitter && light.emitter._emitterCellHidden === true) return true;
  const ud = light.userData;
  const ownerInst = (ud && ud.__ownerInst) || light._ownerInst || null;
  if (ownerInst) {
    // A wielded item's position is hand-local. Its cell can be zero (Ember's
    // Ball of fire) or the room it occupied before pickup. Only the carrier
    // participates in cell culling. Follow live mounts on every pool feed so
    // a portal crossing or handoff also takes effect between selection passes.
    let carrier = ownerInst;
    let hidden = false;
    for (let depth = 0; ; depth++) {
      if (carrier._disposed || carrier._leftWorld || carrier._stateVisible === false ||
          carrier._noDrawWeenie || (carrier.root?.visible === false &&
          !carrier._renderCullHidden && !carrier._filmHidden)) hidden = true;
      if (carrier._attachedParentGuid == null) break;
      const entities = scene3d?.entityManager?.entityMap;
      if (!entities) break;
      if (depth >= 8) return true; // malformed mount cycle
      carrier = entities.get(carrier._attachedParentGuid >>> 0);
      if (!carrier) return true;
    }
    const rawCid = (carrier._wireCellId ?? carrier._spawnCellId ?? carrier.meta?.landblockId ?? 0) >>> 0;
    if (ud) {
      if ((rawCid & 0xffff) >= 0x0100) {
        ud.__cellId = rawCid;
      } else if (ud.__cellId !== undefined) {
        delete ud.__cellId;
      }
    }
    if (hidden || carrier._culledByCell === true) return true;
  }
  for (let o = light.parent; o; o = o.parent) {
    if (ownerInst && o === ownerInst.root) continue;
    if (o.visible === false) return true;
  }
  if (scene3d && ud && ud.__cellId != null && ((ud.__cellId >>> 0) & 0xffff) >= 0x0100) {
    if (!isIndoorCellDrawn(scene3d, ud.__cellId >>> 0)) return true;
  }
  return false;
}

function hashCellSetAndVisibility(arr, scene3d, playerOutdoors) {
  let h = hashCellSet(arr);
  const containers = scene3d?.cellContainers3d;
  if (containers instanceof Map && containers.size > 0) {
    for (let i = 0; i < arr.length; i += 1) {
      const cid = arr[i] >>> 0;
      if ((cid & 0xffff) < 0x0100) continue;
      const c = containers.get(cid);
      const drawn = c && c.visible === true && c.parent !== null ? 1 : 0;
      h = (h ^ ((i + 1) * 131 + drawn)) | 0;
      h = Math.imul(h, 0x01000193) | 0;
    }
  }
  h = (h ^ (playerOutdoors ? 0x5a5a : 0x1111)) | 0;
  return h;
}

// Monotone per-light identity stamp. `activeLights` is spliced from THREE
// places (releaseLight here, entities.js remove(), landblock_lru evict()), so
// the cell-scoped selection cannot key on a mutation counter it owns.
let _lightIdSeq = 0;

/**
 * FNV-1a over the IDENTITY of every entry in `activeLights` — the cell-scoped
 * selection's invalidation key. `lights.length` alone is NOT sufficient: a
 * count-preserving churn (an LB evicting N lights while the next LB attaches N,
 * between two ticks) leaves `pool.selPoint` holding released, detached lights
 * whose stale `matrixWorld` keeps feeding a ghost light into the pool while the
 * freshly-attached ones stay dark. Integer-only, zero-allocation, no
 * getWorldPosition — the expensive parts (resolve + sort) stay behind the
 * rebuild gate.
 */
function hashLightIdentities(lights) {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < lights.length; i += 1) {
    const l = lights[i];
    let id = l.__lightSeqId;
    if (id === undefined) {
      _lightIdSeq = (_lightIdSeq + 1) | 0;
      id = _lightIdSeq;
      l.__lightSeqId = id;
    }
    h = (h ^ id) | 0;
    h = (h + ((h << 1) | 0) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) | 0;
  }
  return (h ^ (lights.length + 1)) | 0;
}

/**
 * RND-05/03 — lazily build the synthetic VIEWER-LIGHT source (retail
 * SmartBox viewer_light). It is NOT a THREE light and is never added to the
 * scene graph — it's a plain source-carrier (the same duck-type
 * `feedSelectedIntoPool` consumes) whose `getWorldPosition` reads the LIVE
 * player reference point each frame (`scene3d._lightRefPos`, refreshed in
 * `capActiveLightsByDistance`) + 2 m up (three.js Y-up; retail carries the
 * light at z+2.0 in AC space — acclient.c:144016).
 */
function ensureViewerLightSource(scene3d, cfg) {
  let v = scene3d._viewerLightSource;
  if (!v) {
    v = {
      isViewerLightSource: true,
      color: new THREE.Color(1, 1, 1),
      intensity: cfg.viewerIntensity,
      // Same falloff→distance convention as every other source in this file
      // (the single L2 STATIC_LIGHT_FACTOR site multiplies DAT falloff by
      // 1.3). NOTE: retail's LIVE hardware lights use rangeAdjust = 1.5
      // (acclient.c:45742, config_hardware_light acclient.c:453178) — we
      // keep the client-wide 1.3 for consistency; documented divergence.
      distance: VIEWER_LIGHT_FALLOFF * STATIC_LIGHT_FACTOR,
      decay: LIGHT_DECAY,
      __lightPoolSel: false,
      getWorldPosition(target) {
        const ref = scene3d._lightRefPos;
        if (ref) target.set(ref.x, ref.y + 2.0, ref.z);
        else target.set(0, 2.0, 0);
        return target;
      },
    };
    scene3d._viewerLightSource = v;
  }
  v.intensity = cfg.viewerIntensity;
  return v;
}

/**
 * Allocate the fixed light pool under `lightsGroup` (scene-root space — the
 * same three.js world frame the sun/ambient live in, so source world-positions
 * copy straight in). Every pool light starts visible + OFF (intensity 0) +
 * non-shadowing; the per-type COUNT they establish here is the constant the
 * renderer compiles against and never sees change. Returns the pool descriptor
 * stored on the lighting bundle as `lightPool`.
 */
function allocateLightPool(lightsGroup, cfg) {
  const point = [];
  const spot = [];
  for (let i = 0; i < cfg.pointCount; i += 1) {
    const pl = new THREE.PointLight(0xffffff, 0, 0, 2);
    pl.visible = true; // CONSTANT — never toggled (this is the count discipline)
    pl.castShadow = false; // CONSTANT — shadow counts are ALSO in the cache key
    pl.name = `lightpool-point-${i}`;
    lightsGroup.add(pl);
    point.push(pl);
  }
  for (let i = 0; i < cfg.spotCount; i += 1) {
    const sl = new THREE.SpotLight(0xffffff, 0, 0, Math.PI / 6, 0, 2);
    sl.visible = true;
    sl.castShadow = false;
    sl.name = `lightpool-spot-${i}`;
    lightsGroup.add(sl);
    lightsGroup.add(sl.target);
    spot.push(sl);
  }
  // LIGHT-GUARD — park every slot at the safe idle pose from frame 0 (see
  // parkPoolSlot).
  for (let i = 0; i < point.length; i += 1) parkPoolSlot(point[i]);
  for (let i = 0; i < spot.length; i += 1) parkPoolSlot(spot[i]);
  return {
    enabled: true,
    pointCount: cfg.pointCount,
    spotCount: cfg.spotCount,
    point,
    spot,
    selPoint: [], // nearest point sources, re-picked at the sort cadence
    selSpot: [], // nearest spot sources, re-picked at the sort cadence
    // LIGHT-GUARD (2026-10-05) — per-slot verdict of the last write ("ok" |
    // "idle" | a reject reason) for window.__diag.lights, plus cumulative
    // reject counters.
    pointStatus: new Array(cfg.pointCount).fill("idle"),
    spotStatus: new Array(cfg.spotCount).fill("idle"),
    guard: newLightGuardCounters(),
    _tmp: new THREE.Vector3(),
  };
}

// Drive every pool slot to OFF (intensity 0) and forget the selected sources.
// Used when the scene has zero active source lights so the pool goes dark
// without a count change.
function zeroLightPool(pool) {
  for (let i = 0; i < pool.point.length; i += 1) {
    parkPoolSlot(pool.point[i]);
    if (pool.pointStatus) pool.pointStatus[i] = "idle";
  }
  for (let i = 0; i < pool.spot.length; i += 1) {
    parkPoolSlot(pool.spot[i]);
    if (pool.spotStatus) pool.spotStatus[i] = "idle";
  }
  // Clear the hysteresis tags BEFORE forgetting the selection (same order
  // pickSelectedSources uses). INVARIANT: `__lightPoolSel` is true only while a
  // source actually holds a slot — a stale tag biases every later sort by
  // √hysteresis forever, which is the flicker the band exists to prevent.
  for (let i = 0; i < pool.selPoint.length; i += 1) pool.selPoint[i].__lightPoolSel = false;
  for (let i = 0; i < pool.selSpot.length; i += 1) pool.selSpot[i].__lightPoolSel = false;
  pool.selPoint.length = 0;
  pool.selSpot.length = 0;
}

// Re-pick which source lights occupy the pool slots: walk the distance-sorted
// scratch and take the nearest `pointCount` point sources + nearest `spotCount`
// spot sources. Type-separated budgets (vs the legacy combined 32-cap) are
// identical on shipped data where spots are absent. Throttled (sort cadence).
function pickSelectedSources(pool, scratch) {
  // Hysteresis bookkeeping: clear last cycle's stickiness tags before we
  // re-select, then re-tag the new selection. `capActiveLightsByDistance`
  // reads `__lightPoolSel` to bias a currently-lit source's sort distance so a
  // marginally-closer challenger can't evict it (anti-flicker). Tagging is a
  // no-op on selection itself — it only affects the NEXT sort's ordering.
  for (let i = 0; i < pool.selPoint.length; i += 1) pool.selPoint[i].__lightPoolSel = false;
  for (let i = 0; i < pool.selSpot.length; i += 1) pool.selSpot[i].__lightPoolSel = false;
  pool.selPoint.length = 0;
  pool.selSpot.length = 0;
  for (let i = 0; i < scratch.length; i += 1) {
    // LIGHT-GUARD — a candidate whose world position was non-finite / absurd,
    // or whose rig is detached, sorts as +Infinity; it must never be picked.
    // (A NaN distSq used to poison Array.sort — a NaN comparator result gives
    // an arbitrary, call-varying order, so slots "bounce" between sources.)
    if (!(scratch[i].distSq < Infinity)) continue;
    const src = scratch[i].light;
    if (src.isSpotLight) {
      if (pool.selSpot.length < pool.spotCount) pool.selSpot.push(src);
    } else if (pool.selPoint.length < pool.pointCount) {
      pool.selPoint.push(src);
    }
    if (
      pool.selPoint.length >= pool.pointCount &&
      pool.selSpot.length >= pool.spotCount
    ) {
      break;
    }
  }
  for (let i = 0; i < pool.selPoint.length; i += 1) pool.selPoint[i].__lightPoolSel = true;
  for (let i = 0; i < pool.selSpot.length; i += 1) pool.selSpot[i].__lightPoolSel = true;
}

// Copy the currently-selected sources' LIVE world-position + colour + intensity
// into the pool slots, parking the unused tail. Runs EVERY frame (not just on a
// re-sort) so a light riding a moving creature never lags — the source light is
// parented under the rig part, so getWorldPosition tracks it exactly.
//
// LIGHT-GUARD (2026-10-05): every value goes through writePoolSlot, which
// validates/clamps it. A pool slot feeds EVERY lit material's light uniforms,
// so one NaN/Infinity here turns every lit fragment NaN — and the bloom mip
// chain then smears that NaN over the whole frame (the near-full-screen
// black). Returns true when a SELECTED source was rejected this frame (the
// cell-scoped path uses it to force a re-selection so the slot isn't wasted).
function feedSelectedIntoPool(pool, scene3d = null, playerOutdoors = false) {
  const tmp = pool._tmp;
  let rejected = false;
  for (let i = 0; i < pool.point.length; i += 1) {
    const src = i < pool.selPoint.length ? pool.selPoint[i] : null;
    const st = writePoolSlot(pool.point[i], src, tmp, pool.guard, scene3d, playerOutdoors);
    if (pool.pointStatus) pool.pointStatus[i] = st;
    if (src && st !== "ok") rejected = true;
  }
  for (let i = 0; i < pool.spot.length; i += 1) {
    const src = i < pool.selSpot.length ? pool.selSpot[i] : null;
    const st = writePoolSlot(pool.spot[i], src, tmp, pool.guard, scene3d, playerOutdoors);
    if (pool.spotStatus) pool.spotStatus[i] = st;
    if (src && st !== "ok") rejected = true;
  }
  return rejected;
}

// === LIGHT-GUARD (2026-10-05) — pool-slot parameter validation =============
// Owner report: an intermittent near-full-screen black, correlated with a
// flickering green light in the distance. The green light is almost surely a
// green dungeon portal (Setup 0x020005D3 — 139 portal weenies; LightInfo
// ARGB(255,0,150,0), intensity 100, falloff 6) or a green-lit creature /
// Acid Stream projectile (0x020003F6, light at the part origin). Those are
// ENTITY rigs, and their lights ride animated / ballistic transforms.
//
// Every pool slot is uploaded into EVERY lit material's light uniforms; GLSL
// has no NaN firewall, so one bad slot value poisons every lit fragment, and
// the HalfFloat bloom mip chain spreads even a single NaN pixel across the
// screen. Intensity 0 does NOT save a slot: color*0 = 0, but the
// attenuation/direction terms are computed from position/distance first and
// NaN*0 = NaN. So every write is validated here:
//   - position: finite and |c| <= LIGHT_POS_LIMIT, else the slot is parked;
//   - intensity: finite, clamped to [0, LIGHT_INTENSITY_CLAMP];
//   - distance: clamped to [0, LIGHT_DISTANCE_MAX] (the DAT carries one
//     FLT_MAX falloff — Setup 0x02001096 — and ×1.3 overflows float32 → Inf);
//   - decay / color / spot angle+penumbra: finite and in range;
//   - a source whose rig is detached from the scene (a despawned entity
//     whose light was never spliced out of activeLights) is parked.
// Idle slots are PARKED far below the world with intensity 0 and a finite
// cutoff, so no fragment ever sits exactly on an idle light (normalize(0) =
// NaN) and the physical-falloff branch never sees distance 0.
const LIGHT_POS_LIMIT = 1.0e6; // m — Dereth is ~49 km across; beyond is garbage
const LIGHT_DISTANCE_MAX = 1000.0; // m — ~65x the largest finite DAT falloff×1.3
const LIGHT_COLOR_MAX = 16.0; // linear; DAT colours decode to [0,1]
const LIGHT_PARK_Y = -1.0e5; // idle-slot park point (three Y-up, under the world)
const LIGHT_PARK_DISTANCE = 1.0;
// Cell-scoped path: frames between re-checks while any candidate is rejected.
const LIGHT_REJECT_RECHECK_FRAMES = 60;

function newLightGuardCounters() {
  return {
    nonFinitePos: 0,
    farPos: 0,
    detached: 0,
    nonFiniteIntensity: 0,
    clampedIntensity: 0,
    nonFiniteDistance: 0,
    clampedDistance: 0,
    badColor: 0,
    badDecay: 0,
    badSpot: 0,
    lastReject: null,
  };
}

function _finite3(v) {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

/**
 * True when `obj` hangs under a parent chain that does NOT end at a
 * THREE.Scene — its owning rig/placement was removed from the scene graph
 * (entity despawn, disposed LOD rig) while the light stayed in
 * `scene3d.activeLights`. A parentless object is NOT considered detached
 * (free-standing carriers: the synthetic viewer light, test mocks).
 *
 * Only armed when the live scene3d carries a real `scene` (THREE.Scene) —
 * set per tick by capActiveLightsByDistance via `_detachCheckArmed`. Headless
 * harnesses that hang sources under a bare Group (never added to a Scene)
 * keep the historic behaviour.
 */
let _detachCheckArmed = false;
function isLightSourceDetached(obj) {
  if (!_detachCheckArmed || !obj || !obj.parent) return false;
  let o = obj;
  for (let depth = 0; depth < 64 && o.parent; depth += 1) o = o.parent;
  return o.isScene !== true;
}

/**
 * Resolve a source's world position into `out`; returns null when usable or
 * the reject reason ("nonFinitePos" | "farPos"). Never throws.
 */
function resolveSourcePosition(src, out) {
  try {
    if (typeof src.getWorldPosition === "function") src.getWorldPosition(out);
    else if (src.position) out.set(src.position.x, src.position.y, src.position.z);
    else out.set(0, 0, 0);
  } catch (_) {
    return "nonFinitePos";
  }
  if (!_finite3(out)) return "nonFinitePos";
  if (
    Math.abs(out.x) > LIGHT_POS_LIMIT ||
    Math.abs(out.y) > LIGHT_POS_LIMIT ||
    Math.abs(out.z) > LIGHT_POS_LIMIT
  ) {
    return "farPos";
  }
  return null;
}

/**
 * Candidate sort key for the selection passes: squared distance to the
 * reference point, or +Infinity for an unusable source (non-finite / absurd
 * position, detached rig) so pickSelectedSources skips it.
 */
function candidateDistSq(light, tmp, refX, refY, refZ, scene3d = null, ownerChecked = false) {
  if (isLightSourceDetached(light)) return Infinity;
  if (!ownerChecked && syncAndCheckLightOwnerHidden(light, scene3d)) return Infinity;
  if (resolveSourcePosition(light, tmp)) return Infinity;
  const dx = tmp.x - refX;
  const dy = tmp.y - refY;
  const dz = tmp.z - refZ;
  const d = dx * dx + dy * dy + dz * dz;
  return Number.isFinite(d) ? d : Infinity;
}

/** Sanitize a light intensity. NaN/±Inf/negative → 0; cap LIGHT_INTENSITY_CLAMP. */
export function sanitizeLightIntensity(v) {
  const n = +v;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > LIGHT_INTENSITY_CLAMP ? LIGHT_INTENSITY_CLAMP : n;
}

/**
 * Sanitize a three `distance` cutoff. NaN/negative/0 → 0 (three: infinite
 * reach); +Inf or > LIGHT_DISTANCE_MAX → LIGHT_DISTANCE_MAX.
 */
export function sanitizeLightDistance(v) {
  const n = +v;
  if (Number.isNaN(n) || n <= 0) return 0;
  return n > LIGHT_DISTANCE_MAX ? LIGHT_DISTANCE_MAX : n;
}

// Park an idle slot: dark, finite, far below the world, finite cutoff. Each
// field is only written when it differs (no per-frame churn).
function parkPoolSlot(dst) {
  if (dst.intensity !== 0) dst.intensity = 0;
  const p = dst.position;
  if (p.x !== 0 || p.y !== LIGHT_PARK_Y || p.z !== 0) p.set(0, LIGHT_PARK_Y, 0);
  if (dst.distance !== LIGHT_PARK_DISTANCE) dst.distance = LIGHT_PARK_DISTANCE;
  if (!(Number.isFinite(dst.decay) && dst.decay >= 0)) dst.decay = LIGHT_DECAY;
  const c = dst.color;
  if (c && !(Number.isFinite(c.r) && Number.isFinite(c.g) && Number.isFinite(c.b))) {
    c.setRGB(1, 1, 1);
  }
  if (dst.isSpotLight && dst.target) {
    const t = dst.target.position;
    if (t.x !== 0 || t.y !== LIGHT_PARK_Y - 1 || t.z !== 0) t.set(0, LIGHT_PARK_Y - 1, 0);
  }
}

function _guardReject(guard, reason, src) {
  if (!guard) return;
  if (typeof guard[reason] === "number") guard[reason] += 1;
  let at = 0;
  try {
    at = typeof performance !== "undefined" && performance.now ? performance.now() : 0;
  } catch (_) {}
  guard.lastReject = { reason, source: describeLightSource(src), at };
}

/**
 * Write one source into one pool slot with full validation. Returns "ok",
 * "idle" (no source; slot parked) or the reject reason (slot parked).
 * Exported for the headless tests.
 */
export function writePoolSlot(dst, src, tmp, guard, scene3d = null, playerOutdoors = false) {
  if (!src) {
    parkPoolSlot(dst);
    return "idle";
  }
  if (isLightSourceDetached(src) || syncAndCheckLightOwnerHidden(src, scene3d)) {
    parkPoolSlot(dst);
    _guardReject(guard, "detached", src);
    return "detached";
  }
  const posErr = resolveSourcePosition(src, tmp);
  if (posErr) {
    parkPoolSlot(dst);
    _guardReject(guard, posErr, src);
    return posErr;
  }
  const rawI = src.intensity == null ? 0 : +src.intensity;
  if (!Number.isFinite(rawI)) {
    // A non-finite intensity is a malformed source — park, don't guess.
    parkPoolSlot(dst);
    _guardReject(guard, "nonFiniteIntensity", src);
    return "nonFiniteIntensity";
  }
  const sc = src.color;
  if (sc && !(Number.isFinite(sc.r) && Number.isFinite(sc.g) && Number.isFinite(sc.b))) {
    parkPoolSlot(dst);
    _guardReject(guard, "badColor", src);
    return "badColor";
  }
  dst.position.copy(tmp);
  if (dst.color && sc) {
    dst.color.setRGB(
      Math.min(LIGHT_COLOR_MAX, Math.max(0, sc.r)),
      Math.min(LIGHT_COLOR_MAX, Math.max(0, sc.g)),
      Math.min(LIGHT_COLOR_MAX, Math.max(0, sc.b))
    );
  }
  let effI = rawI;
  if (src.userData && src.userData.__cellWeenieTorch === true && effI > 0) {
    let nowSec = 0;
    try {
      nowSec = typeof performance !== "undefined" && performance.now
        ? performance.now() * 0.001
        : 0;
    } catch (_) {}
    const phase = (((src.id | 0) * 1.61803398875) % 6.2831853);
    const flicker =
      1.0 +
      0.05 * Math.sin(nowSec * 7.1 + phase) +
      0.03 * Math.sin(nowSec * 13.3 + phase * 1.7);
    effI = rawI * flicker;
  }
  if (guard && effI > LIGHT_INTENSITY_CLAMP) guard.clampedIntensity += 1;
  dst.intensity = sanitizeLightIntensity(effI);
  const rawD = src.distance == null ? 0 : +src.distance;
  if (guard && !Number.isFinite(rawD)) guard.nonFiniteDistance += 1;
  else if (guard && rawD > LIGHT_DISTANCE_MAX) guard.clampedDistance += 1;
  let effDist = sanitizeLightDistance(rawD);
  // Fix 5.5: when the player is outdoors (`playerCell < 0x0100`), cap indoor
  // `SeenOutside` light bleed radius (`<= 8 m`) so open cottage doorways glow
  // warmly inside without blasting 30 m across Holtburg streets.
  const srcCid = src.userData && src.userData.__cellId != null ? (src.userData.__cellId >>> 0) : 0;
  if (playerOutdoors && (srcCid & 0xffff) >= 0x0100) {
    effDist = effDist > 0
      ? Math.min(effDist, OUTDOOR_SEEN_OUTSIDE_BLEED_MAX_M)
      : OUTDOOR_SEEN_OUTSIDE_BLEED_MAX_M;
  }
  dst.distance = effDist;
  if (src.decay != null) {
    const dk = +src.decay;
    if (Number.isFinite(dk) && dk >= 0 && dk <= 8) dst.decay = dk;
    else {
      dst.decay = LIGHT_DECAY;
      if (guard) guard.badDecay += 1;
    }
  }
  if (dst.isSpotLight) {
    if (src.angle != null) {
      const a = +src.angle;
      if (Number.isFinite(a) && a > 0 && a <= Math.PI / 2) dst.angle = a;
      else {
        dst.angle = Math.PI / 6;
        if (guard) guard.badSpot += 1;
      }
    }
    if (src.penumbra != null) {
      const pn = +src.penumbra;
      dst.penumbra = Number.isFinite(pn) ? Math.min(1, Math.max(0, pn)) : 0;
    }
    let aimed = false;
    if (src.target && typeof src.target.getWorldPosition === "function") {
      try {
        const tp = dst.target.position;
        src.target.getWorldPosition(tp);
        // A target ON the light gives a zero-length cone axis (normalize(0)
        // = NaN in the shader) — fall through and aim straight down.
        if (_finite3(tp) && tp.distanceToSquared(tmp) > 1e-12) aimed = true;
      } catch (_) {}
    }
    if (!aimed) dst.target.position.set(tmp.x, tmp.y - 1, tmp.z);
  }
  return "ok";
}

/**
 * Compact, JSON-safe identity of a light source for diagnostics: what it is
 * (entity rig / outdoor static / cell static / viewer) plus the stamps the
 * attach paths leave on userData.
 */
function describeLightSource(src) {
  if (!src) return null;
  const ud = src.userData || {};
  let kind = "dynamic";
  if (src.isViewerLightSource) kind = "viewer";
  else if (ud.__entityLight) kind = "entityLight";
  else if (ud.__ownerGuid != null) kind = "entityRig";
  else if (ud.__cellId != null) kind = "cellStatic";
  else if (ud.__lbKey != null) kind = "outdoorStatic";
  const hex = (n) => (n == null ? null : "0x" + (n >>> 0).toString(16).padStart(8, "0"));
  return {
    kind,
    name: src.name || null,
    guid: hex(ud.__ownerGuid),
    setupId: hex(ud.__setupId),
    lbKey: hex(ud.__lbKey),
    cellId: hex(ud.__cellId),
    seq: src.__lightSeqId ?? null,
  };
}

/**
 * LIGHT-GUARD (2026-10-05) — `window.__diag.lights(opts)` snapshot.
 *
 * What three is ACTUALLY uploading as light uniforms, slot by slot, plus the
 * selected source behind each slot and every visible scene light (sun, sky
 * probe, hemisphere, ambient, CSM casters). Paste-able JSON; `bad` lists every
 * non-finite / out-of-range value found. Cheap enough to call from a console
 * while the black screen is up (no allocation outside the call).
 *
 *   opts.all     — also list every activeLights source (default: only bad ones)
 *   opts.limit   — cap for that list (default 400)
 */
export function lightPoolSnapshot(scene3d, opts = {}) {
  const round = (n, d = 3) =>
    typeof n === "number" ? (Number.isFinite(n) ? +n.toFixed(d) : String(n)) : n;
  const vec = (v) => (v ? [round(v.x), round(v.y), round(v.z)] : null);
  const col = (c) => (c ? [round(c.r), round(c.g), round(c.b)] : null);
  const fin = (...xs) => xs.every((x) => typeof x !== "number" || Number.isFinite(x));
  const bad = [];
  const out = {
    t: (() => {
      try { return typeof performance !== "undefined" ? round(performance.now(), 1) : 0; } catch (_) { return 0; }
    })(),
    mode: null,
    pool: null,
    cell: null,
    sceneLights: [],
    sources: null,
    bad,
  };
  if (!scene3d) return out;
  const lighting = scene3d.lighting;
  const pool = lighting && lighting.lightPool;
  const clCfg = getCellLightsConfig();
  out.mode = !pool || !pool.enabled ? "legacy-visible-cap" : clCfg.enabled ? "pool+cellLights" : "pool+hysteresis";
  const tmp = new THREE.Vector3();
  if (pool && pool.enabled) {
    const slots = [];
    const dump = (arr, sel, status, type) => {
      for (let i = 0; i < arr.length; i += 1) {
        const l = arr[i];
        const src = i < sel.length ? sel[i] : null;
        const row = {
          slot: `${type}${i}`,
          status: status ? status[i] : null,
          intensity: round(l.intensity),
          distance: round(l.distance),
          decay: round(l.decay),
          color: col(l.color),
          pos: vec(l.position),
          src: describeLightSource(src),
        };
        if (src) {
          row.srcIntensity = round(src.intensity);
          row.srcDistance = round(src.distance);
          row.srcColorHex = src.color && src.color.getHexString ? "#" + src.color.getHexString() : null;
          try {
            if (typeof src.getWorldPosition === "function") {
              src.getWorldPosition(tmp);
              row.srcPos = vec(tmp);
            }
          } catch (e) {
            row.srcPos = "threw: " + (e && e.message);
          }
          row.detached = isLightSourceDetached(src);
        }
        if (type === "spot") {
          row.angle = round(l.angle);
          row.penumbra = round(l.penumbra);
          row.target = vec(l.target && l.target.position);
        }
        const p = l.position;
        const c = l.color;
        row.finite = fin(l.intensity, l.distance, l.decay, p.x, p.y, p.z, c.r, c.g, c.b) &&
          (type !== "spot" || fin(l.angle, l.penumbra));
        if (!row.finite || l.intensity < 0 || l.distance < 0) bad.push({ where: row.slot, row });
        slots.push(row);
      }
    };
    dump(pool.point, pool.selPoint, pool.pointStatus, "point");
    dump(pool.spot, pool.selSpot, pool.spotStatus, "spot");
    out.pool = {
      pointCount: pool.pointCount,
      spotCount: pool.spotCount,
      lit: slots.filter((r) => r.status === "ok").length,
      guard: pool.guard ? { ...pool.guard } : null,
      hysteresis: getLightPoolConfig().hysteresis,
      slots,
    };
  }
  const st = scene3d._cellLightsStats;
  if (st) out.cell = { ...st };
  // Every VISIBLE light in the scene graph — exactly the set three counts and
  // uploads (sun, probe, ambient, hemisphere, CSM, pool slots, and — on the
  // legacy path — the visible sources themselves).
  const root = scene3d.scene || (lighting && lighting.lightsGroup && lighting.lightsGroup.parent) || null;
  if (root && typeof root.traverseVisible === "function") {
    root.traverseVisible((o) => {
      if (!o.isLight || (pool && pool.enabled && o.name && o.name.startsWith("lightpool-"))) return;
      const row = {
        type: o.type,
        name: o.name || null,
        intensity: round(o.intensity),
        color: col(o.color),
        castShadow: !!o.castShadow,
      };
      const nums = [o.intensity, o.color && o.color.r, o.color && o.color.g, o.color && o.color.b];
      try {
        o.getWorldPosition(tmp);
        row.pos = vec(tmp);
        nums.push(tmp.x, tmp.y, tmp.z);
      } catch (_) {}
      if (o.isDirectionalLight && o.target) {
        try {
          const tp = new THREE.Vector3();
          o.target.getWorldPosition(tp);
          row.dir = vec(tp.sub(tmp));
          nums.push(tp.x, tp.y, tp.z);
          if (tp.lengthSq() === 0) bad.push({ where: "dirlight-zero-direction", row });
        } catch (_) {}
      }
      if (o.sunDirection) {
        row.sunDirection = vec(o.sunDirection);
        nums.push(o.sunDirection.x, o.sunDirection.y, o.sunDirection.z);
      }
      if (o.isLightProbe && o.sh && Array.isArray(o.sh.coefficients)) {
        for (const c of o.sh.coefficients) nums.push(c.x, c.y, c.z);
        row.sh0 = vec(o.sh.coefficients[0]);
      }
      if (o.isPointLight || o.isSpotLight) {
        row.distance = round(o.distance);
        row.decay = round(o.decay);
        nums.push(o.distance, o.decay);
      }
      row.finite = fin(...nums);
      if (!row.finite) bad.push({ where: "scene:" + (o.name || o.type), row });
      out.sceneLights.push(row);
    });
  }
  // Sources: by default only the bad ones (non-finite pose, detached rig).
  const lights = Array.isArray(scene3d.activeLights) ? scene3d.activeLights : [];
  const limit = Number.isFinite(opts.limit) ? opts.limit : 400;
  const rows = [];
  let nBad = 0;
  let nDetached = 0;
  for (let i = 0; i < lights.length; i += 1) {
    const l = lights[i];
    const det = isLightSourceDetached(l);
    const posErr = resolveSourcePosition(l, tmp);
    const iOk = Number.isFinite(+l.intensity) && Number.isFinite(+l.distance);
    if (det) nDetached += 1;
    const isBad = !!posErr || !iOk;
    if (isBad) nBad += 1;
    if ((opts.all || isBad || det) && rows.length < limit) {
      rows.push({
        i,
        src: describeLightSource(l),
        detached: det,
        posErr,
        pos: vec(tmp),
        intensity: round(l.intensity),
        distance: round(l.distance),
        colorHex: l.color && l.color.getHexString ? "#" + l.color.getHexString() : null,
        selected: !!l.__lightPoolSel,
      });
    }
  }
  out.sources = { total: lights.length, bad: nBad, detached: nDetached, rows };
  return out;
}

// Install / re-install `window.__diag.lights` (diag.js rebuilds the
// window.__diag object on init and merges prior keys; anything that replaces
// it wholesale would drop ours, so this is re-checked every tick — one
// property read).
function installLightDiag(scene3d) {
  if (typeof window === "undefined") return;
  try {
    const d = window.__diag || (window.__diag = {});
    if (d.lights && d.lights.__scene3d === scene3d) return;
    const fn = (opts) => lightPoolSnapshot(scene3d, opts || {});
    fn.__scene3d = scene3d;
    // One-liner for the owner: JSON on the clipboard-friendly console.
    fn.json = (opts) => JSON.stringify(lightPoolSnapshot(scene3d, opts || {}), null, 1);
    d.lights = fn;
  } catch (_) { /* never let diagnostics break the light tick */ }
}

// === LG1 (render-completeness waves-3, 2026-05-29) — intensity clamp ===
// Upper bound on per-light intensity. The previous cap of 8.0 guarded
// against a feared "rogue 9999.0" entry, but a full census of all 608
// SetupModel (0x02) light tables in client_portal.dat shows that fear
// is unfounded: intensity min=20, p50=100, p90=100, max=100 — 608/608
// (100%) of authored lights EXCEED 8.0. Clamping to 8 crushed every
// lantern/brazier/torch/candelabra to <=8–40% of authored brightness,
// turning retail's "lit-to-warm-color across the radius" into a dim
// inverse-square pool.
//
// Retail (acclient.c:454615-454627, calc_point_light): the contribution
// is `(1 - dist/range) * intensity` with the RAW intensity (20–100),
// then per-channel-clamped at the light's own color via
// `min(v12*color_c, color_c)`. That high intensity is precisely what
// saturates a torch to its color across most of its radius before the
// linear falloff — clamping to 8 made that saturation impossible (and
// also defeated the shipped ?lightClamp=retail (R2.B) per-channel clamp
// in materials.js:1086, which needs high intensity to reach saturation).
//
// Option (a): raise the cap to a safe bound that admits real data with
// headroom (max=100 → 120) while still flooring a pathological value.
// Simpler than passing raw + relying on R2.B, and safe on the legacy
// (non-?lightClamp) path too. Default-on, fail-soft (a non-finite or
// negative intensity still floors at 0 below).
const LIGHT_INTENSITY_CLAMP = 120.0;

// SpotLight penumbra (soft-edge falloff) + decay (physical inverse-
// square falloff) constants. AC's `LightInfo.cone_angle` carries the
// angle directly; penumbra is a three.js artefact (no AC field), so
// we pick a constant 0.3 which gives a soft but legible edge.
const SPOTLIGHT_PENUMBRA = 0.3;
const LIGHT_DECAY = 2.0;

// === L2 (render-completeness waves-2, 2026-05-29) — static_light_factor ===
// Retail `range = falloff * static_light_factor`, static_light_factor = 1.3
// (constant acclient.c:45774; applied in calc_point_light acclient.c:454605).
// Module-level so capture scripts can assert it via LIGHTING_CONSTANTS; the
// SINGLE multiply happens at the `safeFalloff` site in
// makeThreeLightForSetupLight below (no double-multiply: lib.rs surfaces RAW
// falloff and the C7 template path reads back the already-multiplied .distance).
const STATIC_LIGHT_FACTOR = 1.3;

/**
 * Per-frame: read the wasm cell BFS to decide whether the player is
 * indoors, and toggle `sun.visible` + adjust `ambient.intensity`
 * accordingly. Also caps `scene3d.activeLights` to the closest
 * `MAX_ACTIVE_LIGHTS` (32) via distance-sort + `.visible` flip.
 *
 * Indoor: `sun.visible = false` + `ambient.intensity =
 *   AMBIENT_INTENSITY_INDOOR (0.7)`.
 * Outdoor: `sun.visible = true` + `ambient.intensity =
 *   AMBIENT_INTENSITY_OUTDOOR (0.5)`.
 *
 * Hard switch (no lerp). Portal-graph transitions have a brief async
 * pause while EnvCell groups load; the visible flash would not be
 * noticeable inside that pause.
 *
 * Cheap when `sessionHandle` is missing or its methods throw — the
 * per-light cap still runs in that case, so capture scripts without
 * a real session can still verify the cap behaviour.
 *
 * @param {Object} scene3d - the `liveScene3d` shape from `init3D`.
 * @param {Object} sessionHandle - wasm `SessionHandle` (may be null).
 */
export function tickLightingForCellState(scene3d, sessionHandle) {
  if (!scene3d) return;

  // RP5 — accumulate "shadows changed this frame → must re-raster" across
  // the indoor/outdoor flip, the single-shadow frustum recentre, and the
  // CSM refit below. Combined + bounded by the static-shadow gate at the
  // end of this tick (applyStaticShadowGate). Starts false; any of the
  // contributing levers flips it true.
  let shadowDirty = false;
  // shadows-restore-1 — stable CSM cascades refit one at a time: the cascades
  // csm.js refit this tick (its `refitMask`), re-rastered alone. The view-slice
  // fit still raises shadowDirty (all three) as before.
  let csmRefitMask = 0;

  // === Indoor/outdoor toggle (sun + ambient) ==========================
  const lighting = scene3d.lighting;
  if (lighting) {
    const { sun, ambient } = lighting;
    if (sun && ambient && sessionHandle && typeof sessionHandle.isCurrentCellIndoor === "function") {
      let isIndoor = null;
      try {
        isIndoor = !!sessionHandle.isCurrentCellIndoor();
      } catch (_) {
        // Swallow — keep last-frame state. Don't return yet; the
        // per-light cap still needs to run.
      }
      if (isIndoor !== null) {
        scene3d._playerCellIndoorRaw = isIndoor;
        // 2026-07-05 — interior lighting must MATCH the outdoor view: an
        // open-door building is lit by the same sun/sky whether the camera is
        // inside or outside it, so stepping through a big doorway isn't a
        // jarring dark cut. Retail marks exactly those cells `SeenOutside`
        // (every building interior cell is SeenOutside; enclosed dungeon cells
        // are not). So treat a SeenOutside indoor cell as OUTDOOR for lighting —
        // keep the sun on — and mute the sun only for genuinely enclosed
        // (non-SeenOutside) cells where no daylight reaches. Fail-soft: a stale
        // pkg without the export leaves the prior indoor-mute behaviour.
        let seenOutside = false;
        try {
          if (typeof sessionHandle.isCurrentCellSeenOutside === "function") {
            seenOutside = !!sessionHandle.isCurrentCellSeenOutside();
          }
        } catch (_) {}
        if (seenOutside) isIndoor = false;
        // Atmosphere path: the legacy `lighting.sun` toggled below is zeroed at
        // boot (index.js — atmosphere owns lighting), so the indoor/outdoor
        // logic here only moves a dead light. The REAL directional sun is
        // atmosphere_lights.js's SunDirectionalLight, which re-sets its own
        // intensity every tick and had no indoor handling — so dungeons were lit
        // by a sun leaking through the ceiling. Mute it via this flag (read back
        // in AtmosphereLights.tick); leave the sky probe / ambient alone so
        // interiors keep their legibility fill.
        if (scene3d.atmosphereLights) scene3d.atmosphereLights._indoorMute = isIndoor;
        const lightPool = scene3d.lighting?.lightPool;
        if (lightPool && lightPool.enabled) {
          // Pool mode: NEVER flip sun.visible — a DirectionalLight count change
          // relinks every lit material (the same freeze the pool kills, here on
          // dungeon entry). Keep the sun permanently visible and zero its
          // CONTRIBUTION via intensity. Edge-triggered (only on an indoor↔outdoor
          // transition) so we never fight a per-frame sky/diurnal intensity
          // driver: capture the outdoor intensity going in, restore it coming out.
          if (sun.visible !== true) sun.visible = true;
          if (scene3d._poolSunIndoor !== isIndoor) {
            if (isIndoor) {
              // Capture the LIVE outdoor contribution unconditionally (edge-
              // triggered, so this IS the outdoor value — including 0). The old
              // `if (sun.intensity > 0)` guard refused to record a zero, which
              // is exactly the atmosphere-path case.
              if (!sun.userData) sun.userData = {};
              sun.userData.__poolOutdoorIntensity = sun.intensity;
              sun.intensity = 0;
            } else if (Number.isFinite(sun.userData?.__poolOutdoorIntensity)) {
              // INVARIANT: only ever restore an intensity we captured — never
              // invent one. The old `: 1.0` fallback fired on the FIRST tick
              // (`_poolSunIndoor` starts undefined ⇒ !== false), resurrecting
              // the legacy sun that index.js:4973 zeroes on the atmosphere
              // path, double-lighting the world from the frozen boot heading.
              sun.intensity = sun.userData.__poolOutdoorIntensity;
            }
            scene3d._poolSunIndoor = isIndoor;
            shadowDirty = true;
          }
        } else {
          // sun.visible flip — single comparison gate so we don't repeatedly
          // dirty the GL state every frame for an already-correct value. (This
          // flip changes numDirectional → relinks every lit material; the pool
          // branch above avoids it.)
          const wantSunVisible = !isIndoor;
          if (sun.visible !== wantSunVisible) {
            sun.visible = wantSunVisible;
            // RP5 — the sun (and thus its shadow contribution) just turned
            // on/off; force a shadow re-raster this frame so the cached
            // shadow map doesn't lag the indoor/outdoor transition.
            shadowDirty = true;
          }
        }
        // With Neutral, lift shadows in the existing colour pass so the
        // slider doesn't overexpose already bright crystals and lamps.
        // Keep the ambient fallback for other curves and disabled grading.
        // Always send zero on leaving, including SeenOutside doorways.
        const indoorFill = isIndoor ? (lighting.getDungeonLightPercent?.() ?? 0) / 100 : 0;
        const graded = scene3d.atmospherePipeline?.colorGrade?.setDungeonLight?.(indoorFill);
        const extra = graded ? 0 : indoorFill * MAX_DUNGEON_LIGHT_BOOST;
        // The sky probe is muted when IBL owns diffuse. In enclosed cells
        // the sun is also off and the environment alone crushes dark textures.
        // Reuse the existing warm light at half the legacy indoor fill.
        // SeenOutside rooms retain the outdoor lighting at their doorways.
        if (scene3d.atmosphereLights) {
          ambient.intensity = extra + (isIndoor && scene3d.atmosphereLights.iblOwnsDiffuse
            ? AMBIENT_INTENSITY_INDOOR * 0.5 : 0);
        } else {
          // Outdoor: drive ambient.intensity (floored at 0.2) + ambient.color
          // from the SkyState snapshot so dawn/dusk tint the scene the way
          // retail's ambColor·ambient_level term does. Indoor: keep the legacy
          // 0.7 legibility boost (sun is off indoors, so the diurnal ambient
          // alone would crush corridors) and leave the warm-tint color alone.
          // Fail-soft: no/garbage snapshot ⇒ resolveDiurnalAmbient() returns
          // null and we fall back to the prior 0.5/0.7 constants + AMBIENT_COLOR.
          // Compare against thresholds so a third-party override (e.g. capture
          // script poking ambient.intensity = 0.42) doesn't ping-pong.
          const skyState = scene3d.skyLightingController?._lastState ?? null;
          const diurnal = isIndoor ? null : resolveDiurnalAmbient(skyState);
          const wantIntensity = diurnal
            ? diurnal.intensity
            : isIndoor
              ? AMBIENT_INTENSITY_INDOOR + extra
              : AMBIENT_INTENSITY_OUTDOOR;
          if (Math.abs(ambient.intensity - wantIntensity) > 1e-4) {
            ambient.intensity = wantIntensity;
          }
          if (diurnal && diurnal.color && ambient.color) {
            const c = diurnal.color;
            // #16 (2026-06-07) — the ARGB ambient snapshot is authored in
            // sRGB; decode to linear so the tint matches retail (parity
            // with the SetupLight color fix below). Decode the target
            // into a reusable scratch Color FIRST so the change gate
            // still compares linear-vs-linear (otherwise the stored
            // linear ambient.color.r would never equal the sRGB c.r and
            // we'd re-set every frame).
            let want = scene3d._ambientColorScratch;
            if (!want || typeof want.setRGB !== "function") {
              want = new THREE.Color();
              scene3d._ambientColorScratch = want;
            }
            want.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);
            if (
              Math.abs(ambient.color.r - want.r) > 1e-4 ||
              Math.abs(ambient.color.g - want.g) > 1e-4 ||
              Math.abs(ambient.color.b - want.b) > 1e-4
            ) {
              ambient.color.copy(want);
            }
          }
        }
      }
    }
  }

  // Retire the legacy shadow when cascades or the physical sun take
  // over. The explicit single-map option follows the active light.
  if (
    lighting &&
    lighting.sun?.castShadow &&
    (lighting.csmState || (scene3d.atmosphereLights && lighting.sun.intensity === 0))
  ) {
    if (lighting.singleShadow && !lighting.csmState && scene3d.atmosphereLights?.sun?.shadow) {
      useAtmosphereShadow(lighting.singleShadow, scene3d.atmosphereLights.sun);
    }
    lighting.sun.castShadow = false;
    if (lighting.sun.shadow?.map && typeof lighting.sun.shadow.map.dispose === "function") {
      lighting.sun.shadow.map.dispose();
      lighting.sun.shadow.map = null;
    }
  }

  // Visual-fidelity Phase 0.1 — recentre the sun's shadow frustum on
  // the player each frame so casters near the player are always
  // covered. Reads the local player world pos from the entity manager
  // (post-AC→three transform). No-op when the lighting bundle's sun
  // isn't shadow-casting (the common case pre-Phase-0.1).
  if (lighting && lighting.sun?.castShadow) {
    const playerThreePos = resolvePlayerThreePos(scene3d);
    if (playerThreePos) {
      // RP5 — the recentre returns true when the texel-snapped frustum
      // actually moved (i.e. the player/camera moved enough to shift the
      // shadow camera), which is the single-shadow path's "camera moved →
      // re-raster" signal.
      if (updateShadowCameraTarget(lighting, playerThreePos)) {
        shadowDirty = true;
      }
    }
  }

  // Visual-fidelity Phase 3.3 — when the lighting bundle carries a
  // csmState, fit each cascade's shadow frustum to the camera's view
  // sub-slice for this frame, then push fresh shadow-map textures +
  // matrices into every patched receiver's uniforms. Runs AFTER
  // Phase 0.1's `updateShadowCameraTarget` so the two paths share the
  // same player-position resolver (they're mutually exclusive in
  // practice — `setupSceneLighting` only attaches one or the other).
  if (lighting && lighting.csmState) {
    // Sealed underground dungeon (`!SeenOutside` indoor cell): direct sun is
    // muted, so skip CSM frustum refits and zero `cs5.strength` so receivers
    // skip PCF shadow taps and `applyStaticShadowGate` rasters 0 cascades.
    const inSealedDungeon =
      scene3d._poolSunIndoor === true ||
      (scene3d.atmosphereLights?._indoorMute === true) ||
      (!lighting.lightPool?.enabled && lighting.sun?.visible === false);
    // 2026-10-20 (improvement hunt shadows-restore-5, `?csmSunFade`, default on
    // under ?csm) — the cascades follow the RAW authored sun, which sits 0.9 deg
    // up for the whole night block, so every caster threw a ~200 m streak at
    // full strength all night. Scale the shadow by the sky's time-of-day direct
    // factor (csmSunStrength); refreshCsmUniforms below pushes it to every
    // receiver as uCsmStrength. A plain uniform value: no light count,
    // castShadow or program-key change. At 0 the receivers skip their taps and
    // applyStaticShadowGate rasters no cascade; coming back from 0 every map is
    // as old as the night, so all of them re-raster before anything samples.
    {
      const cs5 = lighting.csmState;
      const cfg5 = getRp5Config();
      const prev = Number.isFinite(cs5.strength) ? cs5.strength : 1;
      let next = 1;
      if (inSealedDungeon) {
        next = 0;
      } else if (cfg5.csmSunFade) {
        const pitch = _csmSunPitchDeg(scene3d);
        if (Number.isFinite(pitch)) next = csmSunStrength(pitch, cfg5.csmFadeDeg);
      }
      cs5.strength = next;
      if (prev === 0 && next > 0) shadowDirty = true;
    }
    if (inSealedDungeon) {
      lighting.csmState.didRefitThisTick = false;
      lighting.csmState.refitMask = 0;
      refreshCsmUniforms(lighting.csmState);
    } else {
      const cam = scene3d?.cameraSwitcher?.activeCamera ?? scene3d?.camera ?? null;
      if (cam) {
        try {
          // Feed the LIVE sun direction so cascade shadows track the sun across
          // the AC day. Without the 3rd arg, updateCsm falls back to csmState.sunDir
          // — seeded once from DEFAULT_SUN_POS at setup and never rewritten — so
          // shadows stayed frozen at the boot heading while the visible sun disc
          // (atmosphere_lights.js, driven by SkyState.dirHeading/Pitch) moved.
          // The atmosphere sun already holds that live direction; reuse it. Falls
          // back to the seeded sunDir on the non-atmosphere / low-quality path.
          const liveSunDir = scene3d?.atmosphereLights?.sun?.sunDirection ?? undefined;
          updateCsm(lighting.csmState, cam, liveSunDir);
          refreshCsmUniforms(lighting.csmState);
          // RP5 — updateCsm set `didRefitThisTick` true iff it actually
          // refit the cascades (camera/sun moved past threshold). That IS
          // the CSM-path "shadows changed → re-raster" signal. Skipped
          // refits leave the previous frame's shadow maps valid, so we can
          // skip the raster (subject to the staleness bound below).
          // shadows-restore-1: stable cascades say WHICH cascades refit; only
          // those re-raster their statics (a refit with no mask errs to all).
          const cs = lighting.csmState;
          if (cs.didRefitThisTick) {
            const rm = cs.stable === true ? cs.refitMask & 0b111 : 0;
            if (rm) csmRefitMask |= rm;
            else shadowDirty = true;
          }
        } catch (e) {
          if (!scene3d._csmTickWarned) {
            scene3d._csmTickWarned = true;
            // eslint-disable-next-line no-console
            console.warn("[visfid-p33] CSM tick failed:", e);
          }
          // RP5 — a thrown CSM tick leaves the cascade fit ambiguous; err
          // toward correctness and re-raster this frame.
          shadowDirty = true;
        }
      }
    }
  }

  // RP5 — STATIC-SCENE SHADOW GATE (the big win). Drive the three.js
  // shadow-map RASTER off `shadowDirty` so a provably-static scene skips
  // re-rendering all (1 or 3) shadow maps. Runs AFTER both shadow paths
  // have updated their frusta this frame. See applyStaticShadowGate (and,
  // per cascade by default, applyMoverScopedShadowGate).
  const single = lighting?.singleShadow;
  if (single && single.sun !== lighting.sun) {
    // AtmosphereLights updates the physical sun later in this frame.
    single.dirty ||= shadowDirty;
  } else {
    if (single && refreshSingleShadow(scene3d, single)) shadowDirty = true;
    applyStaticShadowGate(scene3d, lighting, shadowDirty, csmRefitMask);
  }

  // === Per-SetupModel light cap (top-32 by squared distance) ==========
  // We cap regardless of whether the indoor toggle ran (capture scripts
  // can validate the cap with a sessionHandle that has no
  // isCurrentCellIndoor — the cap exists on its own merits).
  // RND-05/03 — the sessionHandle rides along so the ?cellLights path can
  // read the camera-independent BFS cell set (getRenderSet). Legacy callers/
  // tests that omit it fall through to the historic selection unchanged.
  capActiveLightsByDistance(scene3d, sessionHandle);
}

/**
 * RP5 — STATIC-SCENE SHADOW GATE.
 *
 * Three.js re-rasters every enabled shadow map on EVERY `renderer.render`
 * (because `renderer.shadowMap.autoUpdate` defaults true). For our
 * directional shadows (1 map on the single-shadow path, 3 on the CSM
 * path) the geometry is overwhelmingly STATIC — buildings/statics/terrain
 * never move and the sun/camera are often still. Re-rasterising identical
 * shadow maps every frame is pure waste.
 *
 * This gate flips `renderer.shadowMap.autoUpdate = false` (once) and then
 * sets `renderer.shadowMap.needsUpdate = true` ONLY on frames where
 * something shadow-relevant changed. three.js consumes `needsUpdate` on
 * the next render and clears it itself, so this is a pure one-shot raster
 * trigger — when shadows DO render, the output is byte-identical to today
 * (we never touch frustum/bias/map-size/caster tagging; only WHEN the
 * raster fires).
 *
 * Correctness contract (SAFE-with-RED-LINES): we re-raster whenever
 *   - the camera or sun moved (CSM `didRefitThisTick` / single-shadow
 *     frustum recentre returned true), OR
 *   - the indoor/outdoor sun.visible flipped, OR
 *   - ANY DYNAMIC SHADOW CASTER MOVED — every entity rig (NPC / player /
 *     projectile; all tagged `castShadow` in entities.js and rastered into
 *     the directional/CSM shadow map) is scanned each tick via
 *     `scanDynamicCasterMovement` and a change in any rig's world
 *     position/orientation forces an immediate re-raster. This is the
 *     RED-LINE guarantee: a walking NPC or a flying projectile's shadow
 *     tracks at the render cadence (≤1 frame lag), NOT only at the
 *     staleness ceiling. (The scan compares the entity-rig ROOT transform;
 *     pure in-place limb animation that never moves the root is bounded by
 *     the staleness ceiling below — a far subtler shadow change.) OR
 *   - the staleness ceiling (?shadowMaxStale, default 12 frames) elapsed
 *     since the last raster — a secondary BOUND that catches the residual
 *     cases the explicit signals miss (in-place limb animation, geometry
 *     streaming in while the player stands still, a freed/reattached
 *     caster). With the ceiling at 12 frames an in-place-animating NPC's
 *     shadow refreshes ~5×/s @60fps even if its root never translates; set
 *     `?shadowMaxStale=1` to re-raster every frame (functionally pre-RP5).
 *     `?shadowMaxStale=off`/`=0` is CLAMPED to a 60-frame floor (never a
 *     true zero) so the ceiling can never permanently freeze a shadow even
 *     in the residual cases the per-caster scan doesn't cover.
 *
 * fps wave 1 (2026-10-17): by default the decision above is made PER
 * CASCADE (applyMoverScopedShadowGate + scanShadowMovers): a rig change marks
 * only the cascades whose shadow frustum holds it, hidden rigs are not
 * casters, and the ceiling counts per cascade. The all-or-nothing RP5 body
 * below is the `?shadowMoverScope=off` escape.
 *
 * No-op (leaves three's default per-frame raster) when:
 *   - `?shadowStaticGate=off`, OR
 *   - no renderer / no shadowMap reachable, OR
 *   - shadows aren't enabled (`renderer.shadowMap.enabled === false`) —
 *     in which case there's nothing to gate.
 *
 * Reached entirely through `scene3d.renderer` (the renderer is stashed on
 * `liveScene3d` in index.js); no index.js edit required.
 *
 * @param {Object} scene3d - the live `liveScene3d` shape.
 * @param {Object|null} lighting - the lighting bundle (sun + csmState).
 * @param {boolean} shadowDirty - accumulated "shadows changed this frame".
 * @param {number} [csmRefitMask=0] - shadows-restore-1: the stable CSM
 *   cascades refit this tick (bit i = cascade i); only those re-raster.
 */
function applyStaticShadowGate(scene3d, lighting, shadowDirty, csmRefitMask = 0) {
  const cfg = getRp5Config();
  if (!cfg.shadowStaticGate) {
    // RP5 (review fix) — renderer-state-leak heal. The renderer is owned
    // outside the lighting bundle and can outlive a lighting dispose (e.g.
    // a 3D→2D→3D soft re-init reusing the same WebGLRenderer). A PRIOR
    // gated session may have left `shadowMap.autoUpdate = false`; if THIS
    // session has the gate disabled we'd otherwise never restore three's
    // default per-frame raster, leaving the new session's shadows frozen.
    // Restore autoUpdate=true once if we find it left false while the gate
    // is off (idempotent; only touches the renderer when it's stale).
    const r = scene3d?.renderer;
    const sm = r?.shadowMap;
    if (sm && sm.enabled && sm.autoUpdate === false && !scene3d._rp5ShadowGateActive) {
      sm.autoUpdate = true;
    }
    return;
  }

  const renderer = scene3d?.renderer;
  const shadowMap = renderer?.shadowMap;
  // Nothing to gate if there's no renderer, no shadowMap, or shadows are
  // disabled (index.js only sets `enabled = true` on the shadow/CSM path).
  if (!shadowMap || !shadowMap.enabled) return;

  // Is there actually a shadow caster wired this session? Single-shadow
  // path = sun.castShadow; CSM path = a csmState. If neither, there are
  // no shadow maps to raster, so leave three's defaults untouched.
  const sun = lighting?.singleShadow?.sun ?? lighting?.sun;
  const hasSingleShadow = !!sun?.castShadow;
  const hasCsm = !!(lighting && lighting.csmState);
  if (!hasSingleShadow && !hasCsm) return;
  // 2026-10-20 (improvement hunt shadows-restore-5, ?csmSunFade) — the CSM sun
  // has faded out (csmState.strength exactly 0, the night block): no receiver
  // samples a cascade, so none rasters — the whole shadow cost goes for ~20% of
  // the AC day. Skipped through THIS gate only (needsUpdate never armed), never
  // by toggling castShadow (that relinks every lit material). The lighting tick
  // forces a full raster the frame the strength leaves 0.
  const csmFaded = hasCsm ? lighting.csmState.strength === 0 : !!lighting.singleShadow?.faded;

  // fps wave 1 (2026-10-17) — per-cascade mover scope (default). The RP5
  // body below stays as the `?shadowMoverScope=off` escape, byte-identical.
  if (cfg.shadowMoverScope) {
    const lights = hasCsm ? lighting.csmState.lights : [sun];
    applyMoverScopedShadowGate(scene3d, lighting, shadowDirty, renderer, lights, cfg, hasCsm ? csmRefitMask : 0, csmFaded);
    return;
  }
  // The all-or-nothing RP5 body: a stable cascade's refit is a refit.
  if (csmRefitMask) shadowDirty = true;

  // One-time: take manual control of the raster. We flip autoUpdate off
  // exactly once (guarded so a third party flipping it back on mid-session
  // is respected on the NEXT detection — we only force-disable when WE own
  // it). The first frame after taking control force-renders so the maps
  // are warm regardless of camera/sun state.
  if (!scene3d._rp5ShadowGateActive) {
    scene3d._rp5ShadowGateActive = true;
    shadowMap.autoUpdate = false;
    scene3d._rp5ShadowStaleFrames = 0;
    shadowDirty = true; // warm the maps on the first gated frame.
    // RP5 (review fix) — stash the renderer we gated on the lighting
    // bundle so its dispose() can restore autoUpdate=true when this scene3d
    // tears down (the renderer can outlive the lighting bundle on a soft
    // re-init). No-op when there's no lighting bundle (gate still works via
    // the scene3d-keyed state above).
    if (lighting) lighting._rp5GatedRenderer = renderer;
  }
  // shadows-restore-5 — faded CSM sun: arm nothing (see csmFaded above).
  if (csmFaded) return;

  // RED-LINE — re-raster whenever ANY DYNAMIC CASTER MOVED. Entity rigs
  // (NPCs / local player / projectiles) are tagged castShadow and DO get
  // rastered into the directional/CSM shadow map, so a moving rig whose
  // shadow only refreshed at the staleness ceiling would show a laggy /
  // detached shadow (worst on fast projectiles). Scan the live entity-rig
  // root transforms and force an immediate re-raster on any change. This
  // runs BEFORE the staleness ceiling so a moving caster always wins.
  // Skipped (returns false) when the gate isn't reading dynamic casters —
  // e.g. no entityManager. NOTE on ordering: this lighting tick runs
  // BEFORE entityManager.tick(dt) in loop.js, so we sample each rig's
  // PREVIOUS-frame transform; a change vs. two-frames-ago means the rig is
  // moving, so we arm needsUpdate and the post-entityManager.tick raster
  // captures the freshest pose (≤1 frame lag — the render-cadence bound
  // the RED LINE asks for, not the staleness bound).
  if (!shadowDirty && scanDynamicCasterMovement(scene3d)) {
    shadowDirty = true;
  }

  // Staleness ceiling — a SECONDARY bound that catches the residual cases
  // the explicit signals miss (in-place limb animation that never moves a
  // rig root, geometry streaming in while stationary, a reattached caster).
  // `?shadowMaxStale=off`/`=0` is clamped to a 60-frame floor (see
  // getRp5Config) so the ceiling can never be a true zero — it must never
  // permanently freeze a shadow even when the per-caster scan doesn't cover
  // a case.
  const maxStale = cfg.shadowMaxStaleFrames | 0;
  let stale = scene3d._rp5ShadowStaleFrames | 0;
  if (!shadowDirty && maxStale > 0 && stale + 1 >= maxStale) {
    shadowDirty = true;
  }

  if (shadowDirty) {
    // One-shot raster trigger. three.js renders all enabled shadow maps
    // on the next `renderer.render` and resets needsUpdate to false.
    shadowMap.needsUpdate = true;
    scene3d._rp5ShadowStaleFrames = 0;
  } else {
    scene3d._rp5ShadowStaleFrames = stale + 1;
  }
}

/**
 * RP5 RED-LINE — detect whether any DYNAMIC SHADOW CASTER (entity rig:
 * NPC, local player, projectile) moved since the previous tick, so the
 * static-shadow gate can force an immediate re-raster (rather than waiting
 * for the staleness ceiling). Entity meshes are tagged `castShadow` on the
 * shadow/CSM path (entities.js), so they ARE rastered into the directional/
 * CSM shadow map; a moving rig whose shadow only refreshed at the ceiling
 * would show a laggy/detached shadow.
 *
 * Cheap, zero-allocation, fail-soft:
 *   - Reads `scene3d.entityManager.entityMap` (a Map<guid, EntityInstance>).
 *   - For each rig, hashes its ROOT world position + quaternion into a
 *     single rolling FNV-ish accumulator. The rig root is what translates
 *     when an NPC walks or a projectile flies; comparing it catches the
 *     dominant, most-visible moving-caster cases. (Pure in-place limb
 *     animation that never moves the root is left to the staleness ceiling
 *     — a far subtler shadow change.)
 *   - Compares this frame's accumulated hash against the value stored on
 *     `scene3d._rp5CasterHash`; returns true (and updates the stored hash)
 *     when they differ.
 *
 * Uses the rig root's LOCAL position/quaternion (root is parented directly
 * under worldRoot, so its local transform IS its world transform up to the
 * fixed worldRoot rotation — a change in local transform is a change in
 * world transform, which is all we need to detect "it moved"). This avoids
 * forcing a getWorldPosition matrix recompute per entity per frame.
 *
 * @param {Object} scene3d - the live `liveScene3d` shape.
 * @returns {boolean} true when a caster moved since the last call.
 */
function scanDynamicCasterMovement(scene3d) {
  const em = scene3d?.entityManager;
  const map = em?.entityMap;
  if (!map || typeof map.forEach !== "function") return false;
  // Rolling 32-bit accumulator over every rig root's transform. Mixes guid
  // so a despawn+spawn that lands a new rig at the same transform still
  // changes the hash (the SET of casters changed). Integer math only — no
  // allocation, no sqrt.
  let hash = 0x811c9dc5 | 0; // FNV offset basis
  map.forEach((inst, guid) => {
    const root = inst && inst.root;
    if (!root) return;
    const p = root.position;
    const q = root.quaternion;
    // Quantize floats to ~1mm / ~1e-3 rad so sub-visible jitter (or
    // float noise from the integrator) doesn't churn the raster every
    // frame; a genuine walk/fly easily clears these steps each frame.
    // `| 0` truncates to int32 — wrap is fine, we only compare equality.
    const acc =
      (guid | 0) ^
      ((p.x * 1000) | 0) ^
      (((p.y * 1000) | 0) * 3) ^
      (((p.z * 1000) | 0) * 7) ^
      (((q.x * 1000) | 0) * 11) ^
      (((q.y * 1000) | 0) * 13) ^
      (((q.z * 1000) | 0) * 17) ^
      (((q.w * 1000) | 0) * 19);
    // FNV-style mix so order-independent collisions are unlikely.
    hash = (hash ^ acc) | 0;
    hash = (hash + ((hash << 1) | 0) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24)) | 0;
  });
  const prev = scene3d._rp5CasterHash;
  scene3d._rp5CasterHash = hash;
  // First call (prev === undefined): treat as "no change" — the gate's
  // own first-frame warm-up already forced a raster, and the entity map
  // is typically empty at gate-activation time anyway. Returning false
  // here avoids a spurious re-raster the frame the hash is first seeded.
  if (prev === undefined) return false;
  return hash !== prev;
}

// === fps wave 1 (2026-10-17) — per-cascade mover scope (`?shadowMoverScope`,
// DEFAULT ON, `=off` restores the RP5 global hash above) ======================
//
// MEASURED (1070, quality ultra, LB 0xE632, player standing still): the RP5
// gate re-rastered ALL 3 cascades on 46% of frames — ~1,260 casters, 390
// draws, ~12 ms of main thread each time. Of 180 frames' triggers, 60 were
// "an entity moved", 9 the 12-frame staleness ceiling, 0 sun/camera; one
// chicken walking 68 m away re-rendered every cascade. The global hash above
// cannot say WHERE a rig moved, nor whether it draws into a shadow map at all.
//
// WHAT CHANGES (per rig, per tick — `scanShadowMovers`):
//   * A change is: the root transform moved (the RP5 quantisation) while the
//     rig is DRAWN, a visibility flip, a spawn or a despawn. A hidden rig
//     (the per-entity frustum cull, ?occlusionCull, a hidden ancestor) puts
//     nothing in any shadow map — three's WebGLShadowMap.renderObject returns
//     at `visible === false` — so its walking is not a change. (A flip IS: the
//     RP5 hash never saw one, the ceiling picked it up ≤12 frames late.)
//   * A change dirties exactly the cascades whose shadow frustum — the one
//     three culls that light's casters against, `LightShadow.getFrustum()`,
//     set when that map last rendered — holds the rig's bounding sphere at its
//     PREVIOUS pose (its old shadow must be erased) or its NEW pose grown by
//     the step it just took (where its next shadow lands).
//   * Only dirty cascades re-raster. three r184 skips a light whose
//     `shadow.autoUpdate === false && shadow.needsUpdate === false`
//     (WebGLShadowMap.render), so every managed light runs with
//     autoUpdate=false and gets a one-shot `needsUpdate`, which three clears
//     when that map renders (a mark not consumed this frame stays pending).
//   * The staleness ceiling is PER CASCADE (frames since that map last
//     re-rastered its static casters — a full or ceiling raster), so every
//     cascade still refreshes every ?shadowMaxStale frames for in-place limb
//     animation, tree sway and streaming, mover or no mover.
// Camera/sun refits, the indoor flip, the single-shadow recentre and a thrown
// CSM tick still mark every cascade at once, exactly as before — except a
// stable cascade's refit (?csmStable, shadows-restore-1, default on under
// ?csm), which marks that cascade alone.
//
// LAG — the RP5 bound, per cascade. This tick runs BEFORE entityManager.tick,
// so it compares a rig's previous-frame pose (P[t-1]) with the one before
// (P[t-2]); the raster later this frame draws P[t]. Cascade c's map holds the
// rig as it was at c's last raster. If that old pose touched c, the first step
// away from it touches c at the old sphere and re-rasters c the next frame; if
// the rig walks INTO c, the first scan that sees it inside c re-rasters c.
// Either way ≤1 frame, and the step growth usually closes even that.
//
// WHAT COULD LOOK DIFFERENT: nothing a raster draws. What changes is which
// frames raster: a far or hidden walker no longer re-renders the near
// cascades, so effects that rode on those free re-rasters — tree-sway shadows,
// an idle NPC's limb shadows — refresh at the ?shadowMaxStale cadence (every
// 12 frames) while someone walks out of range, the cadence they already had
// whenever nobody walked.

// Raster reasons left on `light.userData.hbShadowReason` for the shadow pass
// (?shadowStaticCache, scene3d/shadow_caster_list.js — same values there;
// lighting.js keeps no import of it: composite-eval tests load this file with
// its imports stripped). MOVER: only rigs changed. STATIC: the ceiling fired.
// FRUSTUM: refit / indoor flip / recentre / CSM error / warm.
const SHADOW_REASON_MOVER = 1;
const SHADOW_REASON_STATIC = 2;
const SHADOW_REASON_FRUSTUM = 4;

const SHADOW_MOVER_DEFAULT_RADIUS_M = 4; // a rig whose meshes have not loaded yet
const SHADOW_MOVER_PAD_M = 0.75; // limb swing beyond the measured pose
const SHADOW_MOVER_STEP_CAP_M = 8; // growth cap (a teleport is two spheres, not a smear)
const SHADOW_MOVER_REMEASURE_SCANS = 120; // re-measure a moving rig's radius (equip, scale)
const SHADOW_MOVER_RETRY_SCANS = 15; // ...sooner while it has no measurable mesh

/** Largest axis scale of a column-major Matrix4 `elements` array. */
function _maxAxisScale(e) {
  const sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
  const sy = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
  const sz = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
  return Math.sqrt(Math.max(sx, sy, sz));
}

/**
 * Radius about (wx,wy,wz) enclosing every mesh under `root` (held items
 * included — they hang off the rig's part nodes). -1 when nothing is
 * measurable yet. Refreshes the rig's world matrices first: a rig spawned
 * since the last render still has identity matrices on its parts (which
 * would measure its distance to the world origin), and the renderer
 * recomputes the same matrices from the same local transforms anyway.
 */
function _measureRigRadius(root, wx, wy, wz) {
  if (typeof root.updateWorldMatrix === "function") {
    try {
      root.updateWorldMatrix(false, true);
    } catch (_) {
      return -1;
    }
  }
  let best = -1;
  const stack = [root];
  while (stack.length) {
    const o = stack.pop();
    if (o.isMesh || o.isLine || o.isPoints) {
      let bs = null;
      try {
        if (o.isInstancedMesh || o.isBatchedMesh) {
          if (o.boundingSphere == null && typeof o.computeBoundingSphere === "function") o.computeBoundingSphere();
          bs = o.boundingSphere;
        } else if (o.geometry) {
          const g = o.geometry;
          if (g.boundingSphere == null && typeof g.computeBoundingSphere === "function") g.computeBoundingSphere();
          bs = g.boundingSphere;
        }
      } catch (_) {
        bs = null;
      }
      if (bs && bs.center && o.matrixWorld && bs.radius >= 0) {
        const e = o.matrixWorld.elements;
        const c = bs.center;
        const x = e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12];
        const y = e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13];
        const z = e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14];
        const d = Math.hypot(x - wx, y - wy, z - wz) + bs.radius * _maxAxisScale(e);
        if (d > best) best = d; // NaN compares false — skipped
      }
    }
    const ch = o.children;
    if (ch) for (let i = 0; i < ch.length; i += 1) stack.push(ch[i]);
  }
  return best;
}

/**
 * Bitmask of the managed shadow lights whose current shadow frustum holds
 * the sphere. A light never rastered (no map yet) counts — its frustum is
 * three's placeholder, and it needs its first raster anyway. A non-finite
 * sphere counts for every light (err toward drawing).
 */
function _shadowLightMask(lights, n, cx, cy, cz, r) {
  const all = (1 << n) - 1;
  if (!(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz) && Number.isFinite(r))) return all;
  let m = 0;
  for (let i = 0; i < n; i += 1) {
    const sh = lights[i].shadow;
    const f = sh && sh.map ? (typeof sh.getFrustum === "function" ? sh.getFrustum() : sh._frustum) : null;
    const planes = f && f.planes;
    if (!planes || planes.length < 6) {
      m |= 1 << i;
      continue;
    }
    let inside = true;
    for (let k = 0; k < 6; k += 1) {
      const p = planes[k];
      const nn = p.normal;
      if (nn.x * cx + nn.y * cy + nn.z * cz + p.constant < -r) {
        inside = false;
        break;
      }
    }
    if (inside) m |= 1 << i;
  }
  return m;
}

function _remeasureMover(rec, root, cx, cy, cz, epoch) {
  const since = epoch - rec.measuredAt;
  if (since < (rec.measured ? SHADOW_MOVER_REMEASURE_SCANS : SHADOW_MOVER_RETRY_SCANS)) return;
  rec.measuredAt = epoch;
  const r = _measureRigRadius(root, cx, cy, cz);
  if (r >= 0) {
    rec.r = r + SHADOW_MOVER_PAD_M;
    rec.measured = true;
  } else {
    rec.measured = false;
  }
}

/**
 * Per-rig change scan for the mover-scoped gate (see the block comment
 * above). Returns the bitmask of `lights` whose shadow map a rig change made
 * stale. Allocation-free per tick apart from a record per new rig.
 *
 * @param {Object} scene3d - the live `liveScene3d` shape (reads
 *   `entityManager.entityMap`; keeps its records on `scene3d._shadowMovers`).
 * @param {THREE.Light[]} lights - the managed shadow lights (cascades or sun).
 * @param {Set<THREE.Object3D>|null} [shadowOnly] - shadows-restore-8
 *   (?csmOffscreenCasters): rig roots the render cull hid that still cast
 *   (selectOffscreenCasters) — counted as drawn. Absent: unchanged.
 * @returns {number}
 */
export function scanShadowMovers(scene3d, lights, shadowOnly = null) {
  const n = lights.length;
  let st = scene3d._shadowMovers;
  if (!st) {
    st = scene3d._shadowMovers = {
      recs: new Map(),
      epoch: 0,
      stats: { scans: 0, changes: 0, hiddenMoves: 0, spawns: 0, despawns: 0, lastMask: 0 },
    };
  }
  const epoch = (st.epoch = (st.epoch + 1) | 0);
  const recs = st.recs;
  const stats = st.stats;
  stats.scans += 1;
  let mask = 0;
  const map = scene3d?.entityManager?.entityMap;
  if (map && typeof map.forEach === "function") {
    map.forEach((inst, guid) => {
      const root = inst && inst.root;
      if (!root || !root.position || !root.quaternion) return;
      const p = root.position;
      const q = root.quaternion;
      const px = (p.x * 1000) | 0;
      const py = (p.y * 1000) | 0;
      const pz = (p.z * 1000) | 0;
      const qx = (q.x * 1000) | 0;
      const qy = (q.y * 1000) | 0;
      const qz = (q.z * 1000) | 0;
      const qw = (q.w * 1000) | 0;
      let vis = true;
      for (let o = root; o; o = o.parent) {
        if (o.visible === false) {
          // shadows-restore-8: a shadow-only rig's hidden root still casts
          // (its ancestors must be drawn, as for any other rig).
          if (o === root && shadowOnly !== null && shadowOnly.has(root)) continue;
          vis = false;
          break;
        }
      }
      // World centre = parent.matrixWorld × local position: valid for a rig
      // that has never rendered, and for a held item (parented under its
      // wielder's part, whose matrix is the last render's — the pose the
      // local position belongs to).
      let cx = p.x;
      let cy = p.y;
      let cz = p.z;
      const par = root.parent;
      if (par && par.matrixWorld) {
        const e = par.matrixWorld.elements;
        cx = e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12];
        cy = e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13];
        cz = e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14];
      }
      let rec = recs.get(guid);
      if (rec && rec.inst !== inst) {
        // guid reused by a new instance: the old rig's shadow goes.
        if (rec.vis) mask |= _shadowLightMask(lights, n, rec.cx, rec.cy, rec.cz, rec.r);
        rec = undefined;
      }
      if (!rec) {
        rec = {
          inst, px, py, pz, qx, qy, qz, qw, vis, cx, cy, cz,
          r: SHADOW_MOVER_DEFAULT_RADIUS_M, measured: false, measuredAt: -Infinity, seen: epoch,
        };
        recs.set(guid, rec);
        if (vis) {
          _remeasureMover(rec, root, cx, cy, cz, epoch);
          mask |= _shadowLightMask(lights, n, cx, cy, cz, rec.r);
          stats.spawns += 1;
        }
        return;
      }
      rec.seen = epoch;
      const moved =
        px !== rec.px || py !== rec.py || pz !== rec.pz ||
        qx !== rec.qx || qy !== rec.qy || qz !== rec.qz || qw !== rec.qw;
      if (vis !== rec.vis || (vis && moved)) {
        stats.changes += 1;
        // Old shadow out (the sphere it was drawn at).
        if (rec.vis) mask |= _shadowLightMask(lights, n, rec.cx, rec.cy, rec.cz, rec.r);
        // New shadow in, grown by the step just taken (next frame's pose).
        if (vis) {
          _remeasureMover(rec, root, cx, cy, cz, epoch);
          let step = Math.hypot(cx - rec.cx, cy - rec.cy, cz - rec.cz);
          if (!(step >= 0)) step = 0;
          if (step > SHADOW_MOVER_STEP_CAP_M) step = SHADOW_MOVER_STEP_CAP_M;
          mask |= _shadowLightMask(lights, n, cx, cy, cz, rec.r + step);
        }
      } else if (moved) {
        stats.hiddenMoves += 1;
      }
      rec.px = px; rec.py = py; rec.pz = pz;
      rec.qx = qx; rec.qy = qy; rec.qz = qz; rec.qw = qw;
      rec.vis = vis;
      rec.cx = cx; rec.cy = cy; rec.cz = cz;
    });
  }
  // Despawned (or entity map gone): its last drawn shadow goes.
  for (const [guid, rec] of recs) {
    if (rec.seen === epoch) continue;
    if (rec.vis) mask |= _shadowLightMask(lights, n, rec.cx, rec.cy, rec.cz, rec.r);
    recs.delete(guid);
    stats.despawns += 1;
  }
  stats.lastMask = mask;
  return mask;
}

// === shadows-restore-8 (2026-10-20, improvement hunt; `?csmOffscreenCasters=on`,
// DEFAULT OFF) — rigs off the screen keep casting onto it =====================
//
// WHY. The per-entity render cull (entities.js tickEntityRenderVisibility: a
// fixed 6 m sphere at the rig root against the camera frustum, then the
// distance horizon, ?rigCellGate and ?occlusionCull) hides the rig ROOT, and a
// hidden root puts nothing in any shadow map (shadow_caster_list.js collect and
// three's renderObject both stop at `visible === false`). A shadow is h / tan(e)
// long: it leaves the 6 m pad below ~17 deg of sun for a 1.8 m human and below
// 34-53 deg for 4-8 m creatures, so the shadows of rigs beside or behind the
// camera popped in and out of the view as it turned.
//
// WHAT. Each gate tick on the CSM path (sun not faded), `selectOffscreenCasters`
// picks the rigs whose root the cull hid and nothing else hid (state-visible,
// not film-hidden, not attached, every ancestor drawn), whose own 6 m sphere is
// OUTSIDE the camera frustum (one hidden with its sphere on screen was hidden by
// the distance horizon, the cell gate or the occlusion test: its shadow stays
// behind the same wall, so it is left out), and whose shadow volume — a sphere
// half a shadow length down-sun of the root, radius h + L/2 with L = min(h /
// tan e, the last cascade split) — meets the frustum within the cascades'
// reach of the camera. h is the mover record's measured radius (the 6 m cull
// radius until the rig has been measured). At most OFFSCREEN_MAX_RIGS, nearest
// first.
//   * shadow_caster_list.js draws them as dynamic casters (the gate stamps
//     `shadowMap.__hbShadowOnlyRoots` every tick): the meshes below each hidden
//     root, with its world matrices refreshed first (the per-frame matrix walk
//     skips hidden roots, ?skipHiddenMatrix). The main pass never draws them —
//     root.visible stays the cull's.
//   * scanShadowMovers counts them as drawn: a shadow-only rig walking dirties
//     the cascades it touches; entering or leaving the set is a visibility flip.
// COST: depth draws for the selected rigs' parts in each raster that draws
// rigs, mostly at low sun, plus two sphere tests per hidden rig per tick.
// Without the flag nothing is stamped and the scan is unchanged.
const OFFSCREEN_CULL_RADIUS_M = 6; // entities.js ENTITY_CULL_RADIUS
const OFFSCREEN_MAX_RIGS = 32;
// sin(elevation) below which nothing is selected (~2.9 deg; ?csmSunFade has
// faded the cascades out by then, and every shadow would be the reach cap).
const OFFSCREEN_MIN_SIN = 0.05;
const _offFrustum = new THREE.Frustum();
const _offViewProj = new THREE.Matrix4();
const _offSphere = new THREE.Sphere();
const _offCand = [];
const _offPool = [];
const _offByDist = (a, b) => a.d2 - b.d2;

/**
 * shadows-restore-8 — fill `outRoots` / `outSet` with the rig roots that are
 * hidden only for being off the screen but whose shadow can reach it (see the
 * block comment above). Reads the camera matrices updateCsm refreshed this tick.
 * @param {Object} scene3d - live scene3d (entityManager.entityMap, the camera,
 *   `_shadowMovers` records for measured radii)
 * @param {Object} csmState - csm.js bundle (sunDir toward the sun, splits)
 * @param {THREE.Object3D[]} outRoots - cleared and filled
 * @param {Set<THREE.Object3D>} outSet - cleared and filled (same roots)
 * @returns {number} roots selected
 */
export function selectOffscreenCasters(scene3d, csmState, outRoots, outSet) {
  outRoots.length = 0;
  outSet.clear();
  const map = scene3d?.entityManager?.entityMap;
  const cam = scene3d?.cameraSwitcher?.activeCamera ?? scene3d?.camera ?? null;
  if (!map || typeof map.forEach !== "function" || !cam || !cam.isPerspectiveCamera || !csmState) return 0;
  const sd = csmState.sunDir;
  const sl = sd ? Math.hypot(sd.x, sd.y, sd.z) : 0;
  if (!(sl > 0)) return 0;
  const lx = sd.x / sl;
  const ly = sd.y / sl;
  const lz = sd.z / sl;
  if (!(ly > OFFSCREEN_MIN_SIN)) return 0;
  const horiz = Math.hypot(lx, lz);
  // Down-sun on the ground, and tan(elevation).
  const gx = horiz > 1e-6 ? -lx / horiz : 0;
  const gz = horiz > 1e-6 ? -lz / horiz : 0;
  const tanE = horiz > 1e-6 ? ly / horiz : Infinity;
  const reach = Array.isArray(csmState.splits) && csmState.splits[2] > 0 ? csmState.splits[2] : 300;
  _offViewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  _offFrustum.setFromProjectionMatrix(_offViewProj, cam.coordinateSystem, cam.reversedDepth === true);
  const ce = cam.matrixWorld.elements;
  const camX = ce[12];
  const camY = ce[13];
  const camZ = ce[14];
  const recs = scene3d._shadowMovers ? scene3d._shadowMovers.recs : null;
  let used = 0;
  map.forEach((inst, guid) => {
    const root = inst && inst.root;
    if (!root || root.visible !== false || !root.position) return;
    if (inst._renderCullHidden !== true || inst._stateVisible === false || inst._filmHidden === true) return;
    if (inst._attachedParentGuid != null) return;
    const par = root.parent;
    if (!par || !par.matrixWorld) return;
    for (let o = par; o; o = o.parent) if (o.visible === false) return;
    const p = root.position;
    const e = par.matrixWorld.elements;
    const cx = e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12];
    const cy = e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13];
    const cz = e[2] * p.x + e[6] * p.y + e[10] * p.z + e[14];
    if (!(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz))) return;
    _offSphere.center.set(cx, cy, cz);
    _offSphere.radius = OFFSCREEN_CULL_RADIUS_M;
    // On screen yet hidden: another cull hid it (horizon, cell gate, occlusion).
    if (_offFrustum.intersectsSphere(_offSphere)) return;
    const rec = recs ? recs.get(guid) : null;
    const h = rec && rec.measured === true && rec.r > 0 ? rec.r : OFFSCREEN_CULL_RADIUS_M;
    const half = 0.5 * Math.min(h / tanE, reach);
    const sx = cx + gx * half;
    const sz = cz + gz * half;
    const sr = h + half;
    const dx = sx - camX;
    const dy = cy - camY;
    const dz = sz - camZ;
    const d2 = dx * dx + dy * dy + dz * dz;
    // Past the last cascade no receiver samples a shadow.
    if (Math.sqrt(d2) - sr > reach) return;
    _offSphere.center.set(sx, cy, sz);
    _offSphere.radius = sr;
    if (!_offFrustum.intersectsSphere(_offSphere)) return;
    let c = _offPool[used];
    if (!c) c = _offPool[used] = { root: null, d2: 0 };
    used += 1;
    c.root = root;
    c.d2 = d2;
    _offCand.push(c);
  });
  if (_offCand.length > OFFSCREEN_MAX_RIGS) _offCand.sort(_offByDist);
  const n = Math.min(_offCand.length, OFFSCREEN_MAX_RIGS);
  for (let i = 0; i < n; i += 1) {
    outRoots.push(_offCand[i].root);
    outSet.add(_offCand[i].root);
  }
  // Hold no scene references between ticks.
  for (let i = 0; i < _offCand.length; i += 1) _offCand[i].root = null;
  _offCand.length = 0;
  return n;
}

/**
 * The mover-scoped static-shadow gate (default; `?shadowMoverScope=off` runs
 * the RP5 body of applyStaticShadowGate instead). Same contract as RP5 — the
 * raster OUTPUT is three's, untouched; only which maps raster on which frame
 * changes — but per managed light (the 3 CSM cascades, or the single-shadow
 * sun) instead of all-or-nothing. See the block comment above scanShadowMovers.
 *
 * @param {Object} scene3d
 * @param {Object|null} lighting
 * @param {boolean} shadowDirty - refit / indoor flip / recentre / CSM error:
 *   every managed light re-rasters.
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Light[]} lightsIn - csmState.lights, or [sun].
 * @param {Object} cfg - getRp5Config().
 * @param {number} [refitMask=0] - shadows-restore-1: stable CSM cascades refit
 *   this tick — those (only) re-raster with the FRUSTUM reason.
 * @param {boolean} [faded=false] - shadows-restore-5: the CSM sun's strength
 *   is 0 — nothing rasters (applyStaticShadowGate `csmFaded`).
 */
function applyMoverScopedShadowGate(scene3d, lighting, shadowDirty, renderer, lightsIn, cfg, refitMask = 0, faded = false) {
  const shadowMap = renderer.shadowMap;
  let st = scene3d._shadowScope;
  // `st.shadowMap` (2026-10-18 review follow-up): a WebGL context restore gives
  // the renderer a NEW WebGLShadowMap (three r184 initGLContext). Re-taking
  // control re-rasters every map at once; without it the single-shadow path
  // (?shadows=on without CSM, whose light set survives the restore) drew an
  // empty sun map until the staleness ceiling. The CSM path rebuilt csmState.
  let same = !!st && st.renderer === renderer && st.shadowMap === shadowMap &&
    st.src.length === lightsIn.length;
  if (same) {
    for (let i = 0; i < lightsIn.length; i += 1) {
      if (st.src[i] !== lightsIn[i]) {
        same = false;
        break;
      }
    }
  }
  // Take control: first gated frame, or the managed light set changed (a new
  // csmState after a quality flip). Warm every map once.
  if (!scene3d._rp5ShadowGateActive || !same) {
    scene3d._rp5ShadowGateActive = true;
    shadowMap.autoUpdate = false;
    const lights = [];
    for (let i = 0; i < lightsIn.length; i += 1) {
      const l = lightsIn[i];
      if (l && l.shadow) {
        l.shadow.autoUpdate = false;
        // ?shadowStaticCache (scene3d/shadow_caster_list.js) only caches the
        // lights this gate manages — it needs the reasons below.
        l.userData.hbShadowManaged = true;
        lights.push(l);
      }
    }
    st = scene3d._shadowScope = {
      renderer,
      shadowMap,
      src: lightsIn.slice(),
      lights,
      stale: new Array(lights.length).fill(0),
      stats: {
        ticks: 0, rasterTicks: 0, fullTicks: 0, moverTicks: 0, staleTicks: 0,
        cascadeMarks: new Array(lights.length).fill(0), lastMask: 0,
        // shadows-restore-1 — ticks whose only frustum reason was a stable
        // cascade's own refit, and how often each cascade was marked so.
        refitTicks: 0,
        refitMarks: new Array(lights.length).fill(0),
        // shadows-restore-5 — ticks the faded CSM sun skipped outright.
        fadedTicks: 0,
      },
    };
    shadowDirty = true;
    scene3d._rp5ShadowStaleFrames = 0;
    if (lighting) lighting._rp5GatedRenderer = renderer;
  }
  const lights = st.lights;
  const n = lights.length;
  const all = (1 << n) - 1;
  const stats = st.stats;
  stats.ticks += 1;

  // shadows-restore-5 — the CSM sun has faded out: arm no cascade and disarm a
  // mark three has not consumed yet (no receiver samples a map at strength 0),
  // skip the mover scan and hold the ceilings. The lighting tick forces a full
  // raster the frame the strength leaves 0, so nothing stale is ever sampled.
  if (faded) {
    for (let i = 0; i < n; i += 1) {
      const sh = lights[i].shadow;
      if (sh.needsUpdate === true) sh.needsUpdate = false;
    }
    // shadows-restore-8: nothing rasters; drop the off-screen set too.
    if (st.offscreen) {
      st.offscreen.roots.length = 0;
      st.offscreen.set.clear();
    }
    stats.fadedTicks = (stats.fadedTicks | 0) + 1;
    stats.lastMask = 0;
    scene3d._rp5ShadowStaleFrames = (scene3d._rp5ShadowStaleFrames | 0) + 1;
    return;
  }

  // 2026-10-20 (improvement hunt shadows-restore-8, `?csmOffscreenCasters=on`,
  // DEFAULT OFF) — rigs the render cull hid for being off the screen whose
  // shadow can still reach it (selectOffscreenCasters). Selected BEFORE the
  // scan, which counts them as drawn; shadow_caster_list.js draws them in the
  // dynamic pass from `shadowMap.__hbShadowOnlyRoots` (never stamped without
  // the flag). CSM only: the cascades are what reach the view.
  let shadowOnly = null;
  const csmLive = lighting && lighting.csmState;
  if (cfg.csmOffscreenCasters === true && csmLive && lightsIn === csmLive.lights) {
    if (!st.offscreen) st.offscreen = { roots: [], set: new Set() };
    const picked = selectOffscreenCasters(scene3d, csmLive, st.offscreen.roots, st.offscreen.set);
    shadowOnly = st.offscreen.set;
    if (shadowMap.__hbShadowOnlyRoots !== st.offscreen.roots) shadowMap.__hbShadowOnlyRoots = st.offscreen.roots;
    stats.offscreenCasters = picked;
    if (!(stats.offscreenMax >= picked)) stats.offscreenMax = picked;
  } else if (shadowMap.__hbShadowOnlyRoots && shadowMap.__hbShadowOnlyRoots.length) {
    // The CSM bundle went away (quality flip to the single shadow): a set
    // stamped by an earlier tick must not keep drawing into the sun's map.
    shadowMap.__hbShadowOnlyRoots.length = 0;
  }

  // Always scan, so each rig's record holds last frame's pose even across a
  // run of full rasters (a camera pan) — the next scan then compares
  // neighbouring frames, not a pose from before the pan.
  // Milestone 1: with static CSM decoupling, dynamic entity movement does not mark cascades dirty.
  const rawMoverMask = scanShadowMovers(scene3d, lights, shadowOnly) & all;
  const cs = lighting && lighting.csmState;
  const csmStaticOnly = (cs && (cs.csmStaticOnly === true || cs.staticOnly === true)) ||
    (lightsIn && lightsIn.length > 0 && lightsIn.every((l) => l.userData?.csmStaticOnly === true));
  const moverMask = rawMoverMask;
  // shadows-restore-1: a stable cascade's refit marks that cascade alone.
  const refitOnly = shadowDirty ? 0 : refitMask & all;
  const fullMask = shadowDirty ? all : refitOnly;
  // The ceiling counts frames since a cascade last re-rastered its STATIC
  // casters (a full or ceiling raster). A mover's raster does not reset it:
  // under ?shadowStaticCache that raster redraws only the rigs over cached
  // statics, so sway / streaming / animated scenery still need the ceiling.
  // (Without the cache, a ceiling mark landing on a mover frame merges into
  // the same raster.)
  // shadows-restore-1: stable CSM cascades keep their cache while the camera
  // moves, so their ceilings scale per cascade (csm.js
  // DEFAULT_CSM_STABLE_STALE_SCALE: ×1 / ×2 / ×5 = 12 / 24 / 60 frames).
  const maxStale = cfg.shadowMaxStaleFrames | 0;
  const staleScale = cs && cs.stable === true && lightsIn === cs.lights ? cs.stableStaleScale : null;
  let staleMask = 0;
  if (maxStale > 0) {
    for (let i = 0; i < n; i += 1) {
      const ceil = staleScale && staleScale[i] > 0 ? maxStale * staleScale[i] : maxStale;
      if (!(fullMask & (1 << i)) && st.stale[i] + 1 >= ceil) staleMask |= 1 << i;
    }
  }
  const mask = fullMask | staleMask | moverMask;

  // The dynamic root ?shadowStaticCache redraws over the cached statics.
  const dynRoot = scene3d.entitiesGroup || null;
  if (shadowMap.__hbShadowDynamicRoot !== dynRoot) shadowMap.__hbShadowDynamicRoot = dynRoot;

  let pending = false;
  for (let i = 0; i < n; i += 1) {
    const l = lights[i];
    const sh = l.shadow;
    const bit = 1 << i;
    if (mask & bit) {
      sh.needsUpdate = true;
      // Why this map rasters — OR'd until a raster consumes it (the shadow
      // pass reads + clears it; see shadow_caster_list.js shadowStaticCacheRender).
      l.userData.hbShadowReason =
        (l.userData.hbShadowReason | 0) |
        (fullMask & bit ? SHADOW_REASON_FRUSTUM : 0) |
        (staleMask & bit ? SHADOW_REASON_STATIC : 0) |
        (moverMask & bit ? SHADOW_REASON_MOVER : 0);
      stats.cascadeMarks[i] += 1;
      if ((refitOnly & bit) && stats.refitMarks) stats.refitMarks[i] += 1;
    }
    // A full raster restarts every cascade's ceiling at once; stagger the
    // restart (cascade i starts i/n of the way in) so the ceiling rasters of
    // a still scene land on different frames — three ~1/3-cost spikes per
    // ceiling period instead of one full one. Earlier, never later.
    if (fullMask & bit) st.stale[i] = maxStale > 0 ? Math.floor((i * maxStale) / n) : 0;
    else if (staleMask & bit) st.stale[i] = 0;
    else st.stale[i] += 1;
    // A mark three has not consumed yet (no world render since) stays armed.
    if (sh.needsUpdate === true) pending = true;
  }
  if (pending) shadowMap.needsUpdate = true;

  if (mask) {
    stats.rasterTicks += 1;
    if (shadowDirty) stats.fullTicks += 1;
    else if (refitOnly) stats.refitTicks = (stats.refitTicks | 0) + 1;
    else if (moverMask) stats.moverTicks += 1;
    else stats.staleTicks += 1;
  }
  stats.lastMask = mask;
  // RP5 probe compatibility: 0 on a frame that arms a raster.
  scene3d._rp5ShadowStaleFrames = mask ? 0 : (scene3d._rp5ShadowStaleFrames | 0) + 1;
}

/**
 * Resolve the local player's three.js-world XYZ for the shadow-frustum
 * tick. Reads through `entityManager.getLocalPlayerWorldPos()` (which
 * returns AC-coords), then applies the same AC→three transform that
 * worldRoot's `rotation.x = -π/2` applies to scene geometry.
 *
 * Falls back to the active camera's world position when no player is
 * spawned. Pre-spawn flows (capture scripts, login screen idle, dev
 * harness with mock session) need a reasonable shadow frustum centre
 * or the shadow map captures empty space at world origin while the
 * camera sits 32 km away over Holtburg. The camera is always a valid
 * three.js-world point and the player will inevitably land near where
 * the camera is looking (init3D frames the camera on the Holtburg LB
 * centre), so this is a safe default.
 *
 * Returns `null` only when neither path resolves (truly headless
 * harness with no camera at all) — caller skips the recentre.
 */
function resolvePlayerThreePos(scene3d) {
  if (!scene3d) return null;
  const em = scene3d.entityManager;
  if (em && typeof em.getLocalPlayerWorldPos === "function") {
    let acPos = null;
    try { acPos = em.getLocalPlayerWorldPos(); } catch (_) { acPos = null; }
    if (acPos) {
      // AC (x, y, z) maps to three.js (x, z, -y) under the worldRoot
      // rotation. Mirrors `adapter.js#acToThree`.
      return { x: acPos.x, y: acPos.z, z: -acPos.y };
    }
  }
  // Fallback: active camera position. Already in three.js world space.
  const cam =
    scene3d.cameraSwitcher?.activeCamera ?? scene3d.camera ?? null;
  if (cam?.position) {
    return { x: cam.position.x, y: cam.position.y, z: cam.position.z };
  }
  return null;
}

/**
 * RND-05/03 — refresh the player reference point (`scene3d._lightRefPos`)
 * every cell-mode call. The viewer-light source and the overflow sort both
 * read it; the camera is only the PRE-SPAWN fallback (the player point is
 * rotation-invariant — the RQ-07 guarantee).
 */
function refreshCellLightRef(scene3d, camera) {
  let refPos = scene3d._lightRefPos;
  if (!refPos || typeof refPos.set !== "function") {
    refPos = new THREE.Vector3();
    scene3d._lightRefPos = refPos;
  }
  const switcher = scene3d?.cameraSwitcher ?? null;
  let haveRef = false;
  if (switcher && typeof switcher.getPlayerWorldPosition === "function") {
    haveRef = switcher.getPlayerWorldPosition(refPos) != null;
  }
  // LIGHT-GUARD — a non-finite player pose must not become the ranking origin
  // (every candidate would rank NaN → nothing lit, or garbage order).
  if (haveRef && !_finite3(refPos)) haveRef = false;
  if (!haveRef) {
    const cam = camera ?? scene3d?.cameraSwitcher?.activeCamera ?? scene3d?.camera ?? null;
    if (cam && cam.position && _finite3(cam.position)) refPos.copy(cam.position);
    else if (!_finite3(refPos)) refPos.set(0, 0, 0);
  }
  return refPos;
}

/**
 * RND-05/03 — the cell-scoped selection rebuild. Scope rule (retail
 * `flush_cells` over the visible-cell table, acclient.c:349880):
 *
 *   - a source stamped `userData.__cellId` (EnvCell interior prop light) is
 *     in scope iff its cell is in the current render set (own room + its
 *     portal/PVS-visible rooms). A room the player cannot see contributes
 *     NOTHING — this kills both RQ-05 (nearest-to-camera lamps in other
 *     rooms stealing slots) and the through-wall leak.
 *   - a source stamped `userData.__lbKey` only (outdoor building / static
 *     lamp) is in scope unless the player is in a genuinely-ENCLOSED cell
 *     (`scene3d._poolSunIndoor` — the same enclosed-indoor state the sun
 *     mute uses; SeenOutside interiors keep outdoor lamps, mirroring retail
 *     where building interiors see the outdoor light set).
 *   - an unstamped source (entity/dynamic SetLight — spell glows etc.) is
 *     always in scope (retail re-adds dynamics per viewer move).
 *
 * Overflow beyond the fixed pool budget ranks by player distance²
 * (Render::insert_light's key). NO hysteresis — the selection is only
 * rebuilt on set/count changes, so slot-boundary flicker cannot happen.
 */
// PROJ-VIS (2026-10-05): a source tagged `userData.__dynamicPriority` (a spell /
// missile projectile's Setup light, entities.js `_attachEntityLights` opts.
// projectile) sorts AHEAD of every ordinary source but BEHIND the viewer light
// (-1), nearest-first among themselves. Retail: dynamic (object) lights claim
// hardware slots before static lights (minimize_object_lighting,
// acclient.c:380659), so a bolt flying down a torch-lit street keeps its glow
// instead of losing the last pool slot to a nearer brazier. Slot COUNT is
// untouched (relink-freeze rule) — this only reorders the candidates.
// Beyond this radius a projectile light competes on plain distance (its ~10 m
// falloff can't reach the player's surroundings, so it must not starve a torch).
const DYNAMIC_PRIORITY_RADIUS_SQ = 48 * 48;
export function lightSelectionSortKey(distSq, userData) {
  if (userData && userData.__dynamicPriority === true && distSq < DYNAMIC_PRIORITY_RADIUS_SQ) {
    const d = distSq > 0 ? distSq : 0;
    return -1 + d / (1 + d); // ∈ [-1, 0): after the viewer, before statics
  }
  return distSq;
}

function selectCellScopedSources(scene3d, pool, lights, renderSetArr, viewerSrc) {
  let cellSet = scene3d._cellLightsSet;
  if (!cellSet) {
    cellSet = new Set();
    scene3d._cellLightsSet = cellSet;
  }
  cellSet.clear();
  for (let i = 0; i < renderSetArr.length; i += 1) cellSet.add(renderSetArr[i] >>> 0);
  const enclosed = scene3d._poolSunIndoor === true;

  const refPos = scene3d._lightRefPos;
  const refX = refPos ? refPos.x : 0;
  const refY = refPos ? refPos.y : 0;
  const refZ = refPos ? refPos.z : 0;

  let tmp = scene3d._lightTmpPos;
  if (!tmp || typeof tmp.setFromMatrixPosition !== "function") {
    tmp = new THREE.Vector3();
    scene3d._lightTmpPos = tmp;
  }

  let scratch = scene3d._cellLightScratch;
  if (!scratch) {
    scratch = [];
    scene3d._cellLightScratch = scratch;
  }
  scratch.length = 0;
  if (viewerSrc) {
    // Slot-0 priority: retail adds viewer_light to the DYNAMIC pool first
    // and dynamics claim HW slots before statics (minimize_object_lighting).
    scratch.push({ light: viewerSrc, distSq: -1 });
  }
  const hysteresis = getLightPoolConfig().hysteresis ?? 1;
  let scoped = 0;
  let rejected = 0;
  for (let i = 0; i < lights.length; i += 1) {
    const light = lights[i];
    if (syncAndCheckLightOwnerHidden(light, scene3d)) {
      rejected += 1;
      continue;
    }
    const ud = light.userData;
    const cellId = ud && ud.__cellId != null ? ud.__cellId >>> 0 : null;
    if (cellId != null) {
      if (!cellSet.has(cellId)) continue; // undrawn rooms rejected by owner check above
    } else if (ud && ud.__lbKey != null) {
      if (enclosed) continue; // outdoor lamp can't reach an enclosed cell
    }
    // else: entity/dynamic source — always a candidate.
    // LIGHT-GUARD — unusable sources (non-finite / absurd position, detached
    // rig) are counted and dropped here so they can neither be selected nor
    // scramble the sort (a NaN key made Array.sort order arbitrary).
    let distSq = candidateDistSq(light, tmp, refX, refY, refZ, scene3d, true);
    if (!(distSq < Infinity)) {
      rejected += 1;
      continue;
    }
    scoped += 1;
    // LIGHT-GUARD — selection stick band on this path too (same factor as the
    // legacy path, ?lightHysteresis). "Rebuild only on set change" removed the
    // per-frame churn, but every rebuild (LB stream-in, entity spawn/despawn,
    // cell crossing) still re-ranked purely by distance, so the source at the
    // N/N+1 boundary — typically a distant portal — flipped in and out as you
    // walked: the "flickering light off in the distance".
    if (hysteresis !== 1 && light.__lightPoolSel) distSq *= hysteresis;
    // Projectile lights outrank static torches within range (retail gives
    // moving lights priority). Applied AFTER the stick band: the priority key
    // is negative, and scaling a negative key would DEMOTE a held light.
    distSq = lightSelectionSortKey(distSq, ud);
    scratch.push({ light, distSq });
  }
  scratch.sort(sortByDistSq);
  // Retain at most the nearest 4–6 baked-room weenie torches (`__cellWeenieTorch`)
  // within 28 m so players, NPCs, signs, and portals inside Town Network & taverns
  // receive warm flickering torchlight without crowding out dynamic entity lights.
  const maxWeenieTorches = Math.min(6, Math.max(4, (pool.point.length - 2) | 0));
  let weenieTorchesKept = 0;
  let writeIdx = 0;
  for (let i = 0; i < scratch.length; i += 1) {
    const item = scratch[i];
    if (item.light.userData && item.light.userData.__cellWeenieTorch === true) {
      if (weenieTorchesKept >= maxWeenieTorches || item.distSq > 784) continue;
      weenieTorchesKept += 1;
    }
    scratch[writeIdx] = item;
    writeIdx += 1;
  }
  scratch.length = writeIdx;
  pickSelectedSources(pool, scratch);
  const stats = scene3d._cellLightsStats;
  if (stats) {
    stats.scoped = scoped;
    stats.candidates = lights.length;
    stats.rejected = rejected;
  }
}

/**
 * Cap `scene3d.activeLights` to `MAX_ACTIVE_LIGHTS` by squared
 * distance to the active camera. Lights beyond the cap stay in the
 * scene graph but `.visible = false` so they contribute zero work.
 *
 * Camera position is read from `scene3d.cameraSwitcher?.activeCamera`
 * (Phase 7.5). If the switcher isn't available, falls back to
 * `scene3d.camera`. With neither, no cap is applied (the lights stay
 * at whatever .visible they had).
 *
 * Distance is measured in three.js WORLD space (i.e. AFTER
 * `worldRoot.rotation.x = -π/2`). Lights live as children of the
 * per-part `Object3D` inside `worldRoot`, so their `getWorldPosition`
 * gives the post-rotation world position — the same frame the camera
 * lives in. No coord-transform needed.
 */
function capActiveLightsByDistance(scene3d, sessionHandle) {
  if (scene3d) installLightDiag(scene3d);
  _detachCheckArmed = !!(scene3d && scene3d.scene && scene3d.scene.isScene === true);
  const lights = scene3d?.activeLights;
  const lightPool = scene3d?.lighting?.lightPool;
  // RND-05/03 — cell-scoped selection is only meaningful in pool mode (the
  // legacy `.visible`-cap path stays byte-identical), and only once the wasm
  // session can report the camera-independent BFS cell set. Pre-spawn / test
  // harnesses without a session fall through to the historic path.
  const clCfg = getCellLightsConfig();
  const cellMode = !!(lightPool && lightPool.enabled && clCfg.enabled);
  let renderSetArr = null;
  if (cellMode && sessionHandle && typeof sessionHandle.getRenderSet === "function") {
    try {
      renderSetArr = sessionHandle.getRenderSet(1);
    } catch (_) {
      renderSetArr = null;
    }
    if (renderSetArr && renderSetArr.length === 0) renderSetArr = null;
  }
  const viewerSrc =
    cellMode && renderSetArr && clCfg.viewerLight
      ? ensureViewerLightSource(scene3d, clCfg)
      : null;
  const playerOutdoors = isPlayerOutdoorsForLights(scene3d, sessionHandle);
  if (!Array.isArray(lights) || lights.length === 0) {
    // Pool mode: no source lights → drive every pool slot dark (intensity 0),
    // which is NOT a count change (the slots stay visible). Legacy: nothing.
    // Cell mode with the viewer light on: the player light still occupies
    // slot 0 (retail's viewer_light exists with zero world lights too).
    if (lightPool && lightPool.enabled) {
      if (viewerSrc) {
        refreshCellLightRef(scene3d);
        selectCellScopedSources(scene3d, lightPool, [], renderSetArr, viewerSrc);
        feedSelectedIntoPool(lightPool, scene3d, playerOutdoors);
      } else {
        zeroLightPool(lightPool);
      }
    }
    return;
  }

  // Resolve camera (Phase 7.5 switcher; fall back to .camera).
  const camera =
    scene3d?.cameraSwitcher?.activeCamera ?? scene3d?.camera ?? null;
  if (!camera || !camera.position) {
    // No camera to sort against. Leave .visible flags as-is.
    return;
  }

  // Milestone 1 — Clustered Forward+ Froxel Grid update (16x9x24 logarithmic-Z clusters)
  if (!scene3d._froxelGrid) {
    scene3d._froxelGrid = new FroxelLightGrid();
  }
  scene3d._froxelGrid.update(camera, lights);
  if (scene3d.lighting) {
    scene3d.lighting.froxelGrid = scene3d._froxelGrid;
    scene3d.lighting.froxelTextures = scene3d._froxelGrid.textures;
  }

  // === RND-05/03 cell-scoped path ====================================
  // Retail parity: rebuild the selection ONLY when the visible-cell set or
  // the source inventory changes (CellManager::ChangePosition semantics) —
  // never per frame, never on camera motion. Between rebuilds the pool is
  // still FED every frame so lights riding moving rigs track exactly.
  if (cellMode && renderSetArr) {
    refreshCellLightRef(scene3d, camera);
    const key = hashCellSetAndVisibility(renderSetArr, scene3d, playerOutdoors);
    // Identity key, not just the count — see hashLightIdentities. A
    // same-count add/remove pair MUST invalidate or the pool keeps feeding
    // released lights (ghost glow) and starves the fresh ones.
    const srcKey = hashLightIdentities(lights);
    let stats = scene3d._cellLightsStats;
    if (!stats) {
      stats = {
        rebuilds: 0, key: 0, count: -1, srcKey: 0,
        scoped: 0, candidates: 0, built: false,
        rejected: 0, framesSinceBuild: 0, dirty: false,
      };
      scene3d._cellLightsStats = stats;
    }
    stats.framesSinceBuild = (stats.framesSinceBuild | 0) + 1;
    // LIGHT-GUARD — two extra (cheap, rare) rebuild triggers on top of the
    // retail set/inventory key: (a) a SELECTED source went bad mid-hold
    // (feed parked it → `dirty`), so its slot is handed to the next-best
    // source on the very next frame instead of sitting dark until an
    // unrelated set change; (b) candidates were rejected at the last build
    // (NaN pose / detached rig) — re-check them at a slow cadence so a
    // transiently-bad source (or a rig re-attached to the scene) comes back.
    const recheck =
      (stats.rejected | 0) > 0 &&
      stats.framesSinceBuild >= LIGHT_REJECT_RECHECK_FRAMES;
    if (
      stats.built && !stats.dirty && !recheck &&
      key === stats.key && stats.srcKey === srcKey
    ) {
      if (feedSelectedIntoPool(lightPool, scene3d, playerOutdoors)) stats.dirty = true;
      return;
    }
    selectCellScopedSources(scene3d, lightPool, lights, renderSetArr, viewerSrc);
    stats.dirty = false;
    if (feedSelectedIntoPool(lightPool, scene3d, playerOutdoors)) stats.dirty = true;
    stats.rebuilds += 1;
    stats.key = key;
    stats.count = lights.length;
    stats.srcKey = srcKey;
    stats.built = true;
    stats.framesSinceBuild = 0;
    return;
  }

  // Perf C6 — throttle: increment per-scene3d frame counter, then
  // decide whether to skip the sort + .visible toggle this tick. We
  // skip when both (a) we sorted recently (< sortInterval frames ago)
  // AND (b) the active light count is unchanged since the last sort.
  // Any count delta (a spawn / despawn from `attachSetupModelLights` or
  // cell unload) forces a fresh sort so a newly-attached light doesn't
  // sit invisible behind the cap. The previous-frame .visible flags
  // survive untouched, which IS the win — the toggle loop also gets
  // skipped, not just the sort.
  //
  // RP5 — `sortInterval` is the configurable LIGHT_SORT_INTERVAL
  // (?lightSortInterval, default 4 — parity with the prior hard-coded value).
  // The count-unchanged guard (a) above is the REQUIRED cap-boundary
  // anti-pop safeguard: it re-sorts immediately whenever the active light
  // SET changes (spawn/despawn), so a longer interval only delays the
  // rare same-count move-across-the-32-boundary case by a few frames,
  // never a genuine light appearing/disappearing.
  const sortInterval = getRp5Config().lightSortInterval || LIGHT_SORT_INTERVAL;
  const frameCounter = (scene3d._lightSortFrameCounter ?? 0) + 1;
  scene3d._lightSortFrameCounter = frameCounter;
  const lastSortFrame = scene3d._lightSortLastFrame ?? 0;
  const lastSortCount = scene3d._lightSortLastCount ?? -1;
  const throttled =
    lastSortCount === lights.length &&
    frameCounter - lastSortFrame < sortInterval;
  if (throttled) {
    // Sort throttled this tick. Legacy: nothing to do — stale `.visible` flags
    // survive (the perf win). Pool: still re-feed every frame so a light riding
    // a moving creature tracks exactly, then return without re-picking sources.
    if (lightPool && lightPool.enabled) feedSelectedIntoPool(lightPool, scene3d, playerOutdoors);
    return;
  }

  // Reference point for the nearest-light sort. Prefer the followed PLAYER's
  // world position over the camera's: in third-person the camera ORBITS the
  // player, so sorting against `camera.position` reshuffles the nearest-N set
  // every time the view rotates → torches pop on/off as you merely turn
  // (reported 2026-07-05). The player point is rotation-invariant. Falls back
  // to the camera position pre-spawn / when no switcher is present (e.g. the
  // headless test harness and editor cameras) so that path stays unchanged.
  const switcher = scene3d?.cameraSwitcher ?? null;
  let refPos = scene3d._lightRefPos;
  if (!refPos || typeof refPos.set !== "function") {
    refPos = new THREE.Vector3();
    scene3d._lightRefPos = refPos;
  }
  let haveRef = false;
  if (switcher && typeof switcher.getPlayerWorldPosition === "function") {
    haveRef = switcher.getPlayerWorldPosition(refPos) != null;
  }
  if (haveRef && !_finite3(refPos)) haveRef = false; // LIGHT-GUARD
  if (!haveRef) {
    if (_finite3(camera.position)) refPos.copy(camera.position);
    else if (!_finite3(refPos)) refPos.set(0, 0, 0);
  }
  const refX = refPos.x;
  const refY = refPos.y;
  const refZ = refPos.z;

  // Selection hysteresis factor (pool mode only — the legacy `.visible`-cap
  // path never tags sources, so `__lightPoolSel` is always falsy there and the
  // bias is inert → byte-identical legacy selection). <1 scales an already-lit
  // source's squared distance down so it keeps its slot until a challenger is
  // √factor closer, killing last-slot flicker as you walk a torch-dense hall.
  const hysteresis =
    lightPool && lightPool.enabled ? getLightPoolConfig().hysteresis ?? 1 : 1;

  // Build a small scratch array of { light, distSq } for sorting.
  // Reuses an existing scratch buffer when length matches to keep
  // per-frame GC pressure to zero.
  let scratch = scene3d._lightDistScratch;
  if (!scratch || scratch.length !== lights.length) {
    scratch = new Array(lights.length);
    scene3d._lightDistScratch = scratch;
  }
  // Cache a real THREE.Vector3 for getWorldPosition (which requires
  // `.setFromMatrixPosition`). Falls back to a plain xyz triplet when
  // a Light isn't a THREE.Object3D (e.g. test mocks).
  let tmp = scene3d._lightTmpPos;
  if (!tmp || typeof tmp.setFromMatrixPosition !== "function") {
    tmp = new THREE.Vector3();
    scene3d._lightTmpPos = tmp;
  }
  for (let i = 0; i < lights.length; i += 1) {
    const light = lights[i];
    // Reach for getWorldPosition. Light is parented under a part
    // Object3D inside worldRoot, so we need its WORLD position (the
    // local position is part-relative, not world-relative).
    // LIGHT-GUARD — unusable sources (non-finite / absurd position, detached
    // rig) key as +Infinity: they sort last, are never picked into a pool
    // slot, and can't scramble the sort the way a NaN key did.
    let distSq = candidateDistSq(light, tmp, refX, refY, refZ, scene3d);
    // Stick band: a source that held a pool slot last cycle sorts as if it
    // were `√hysteresis` nearer, so it isn't kicked out by a barely-closer
    // rival. Inert when hysteresis === 1 or the source was unselected.
    if (hysteresis !== 1 && light.__lightPoolSel) distSq *= hysteresis;
    // PROJ-VIS: projectile lights first (pool mode only — the legacy
    // `.visible`-cap path never attaches them; see lightSelectionSortKey).
    if (lightPool && lightPool.enabled) distSq = lightSelectionSortKey(distSq, light.userData);
    let slot = scratch[i];
    if (!slot) {
      slot = { light, distSq };
      scratch[i] = slot;
    } else {
      slot.light = light;
      slot.distSq = distSq;
    }
  }
  scratch.sort(sortByDistSq);
  if (lightPool && lightPool.enabled) {
    // Pool mode: pick the nearest sources for the fixed slots, then feed them
    // in. Sources are never made visible (they're permanent `.visible=false`
    // carriers), so the renderer's per-type light count NEVER changes → no
    // shader relink → no freeze. Same nearest-N selection as legacy below.
    pickSelectedSources(lightPool, scratch);
    feedSelectedIntoPool(lightPool, scene3d, playerOutdoors);
  } else {
    // Legacy: the top MAX_ACTIVE_LIGHTS slots get .visible = true; the rest
    // .visible = false. Single-comparison gate so we don't dirty already-
    // correct flags. (This `.visible` churn is exactly the per-type COUNT
    // change that relinks every lit material — see the ?lightPool note above.)
    for (let i = 0; i < scratch.length; i += 1) {
      const want = i < MAX_ACTIVE_LIGHTS && scratch[i].distSq < Infinity;
      const light = scratch[i].light;
      if (light.visible !== want) {
        light.visible = want;
      }
    }
  }

  // Perf C6 — record this sort so the next LIGHT_SORT_INTERVAL-1
  // frames can early-out at the gate above.
  scene3d._lightSortLastFrame = frameCounter;
  scene3d._lightSortLastCount = lights.length;
}

function sortByDistSq(a, b) { return a.distSq - b.distSq; }

/**
 * C3 #6 — release a SetupModel light: splice it out of
 * `scene3d.activeLights` (so next frame's `capActiveLightsByDistance`
 * never sorts/sees a stale detached light), detach it from its parent
 * Object3D, and dispose it. Fail-soft + idempotent (releasing a light
 * already absent from activeLights / already detached is a no-op).
 *
 * Exported so `entities.js` (entity-attached SetLight lights) can adopt
 * the same release path on `remove()`. The landblock LRU keeps a
 * zero-import leaf and INLINES the equivalent splice/detach/dispose in
 * its `evict()` (it must not import this module — cycle avoidance).
 *
 * @param {Object} scene3d - the live `liveScene3d` shape (may be null).
 * @param {THREE.Light} light - the light to release (may be null).
 */
export function releaseLight(scene3d, light) {
  if (!light) return;
  try {
    const lights = scene3d?.activeLights;
    if (Array.isArray(lights)) {
      const idx = lights.indexOf(light);
      if (idx !== -1) lights.splice(idx, 1);
    }
  } catch (_) { /* fail-soft */ }
  try {
    if (light.parent && typeof light.parent.remove === "function") {
      light.parent.remove(light);
    } else if (typeof light.removeFromParent === "function") {
      light.removeFromParent();
    }
  } catch (_) { /* fail-soft */ }
  // B10b (likely:spotlight-target): an oriented SpotLight's `.target`
  // was added as a sibling under the same part Object3D, so detach it
  // here too. No-op for PointLights and for SpotLights that never
  // wired a target (the common/shipped case — target.parent is null).
  try {
    const tgt = light.isSpotLight ? light.target : null;
    if (tgt && tgt.parent && typeof tgt.parent.remove === "function") {
      tgt.parent.remove(tgt);
    } else if (tgt && typeof tgt.removeFromParent === "function") {
      tgt.removeFromParent();
    }
  } catch (_) { /* fail-soft */ }
  try {
    if (typeof light.dispose === "function") light.dispose();
  } catch (_) { /* fail-soft */ }
}

/**
 * Phase 7.6.1 (3D port follow-on #1) — per-SetupModel point/spot
 * lights.
 *
 * Walks every loaded building / static / cell / entity model, collects
 * the unique setup_ids, and calls `wasmExports.fetchSetupModelLights`
 * for each. For each `SetupLight` returned, creates a
 * `THREE.PointLight` (when `cone_angle == 0`) or `THREE.SpotLight`
 * (when `cone_angle > 0`), parents it under the matching part
 * `Object3D` (so the light moves with the part rig), and pushes it
 * into `scene3d.activeLights` for the per-tick distance cap.
 *
 * Pre-scan strategy — walks the post-build scene graph rather than
 * adding wiring to each per-phase builder. This keeps the change
 * surface small (lighting.js + index.js only; buildings.js /
 * statics.js / cells.js untouched). The walker maps every Object3D
 * whose `userData.modelId` matches a Setup id back to its part-group
 * children (named `part-${i}` per buildings.js convention).
 *
 * No-light SetupModels return `partCount == 0` from the wasm side —
 * which is the COMMON case for retail Holtburg (most buildings are
 * raw 0x01 GfxObjs with no Setup; the wasm returns empty for those).
 * The summary's `noLightModels` count surfaces this for capture
 * scripts.
 *
 * @param {Object} scene3d - the live `liveScene3d` shape.
 * @param {Object} wasmExports - the wasmExports passed into `init3D`.
 *   Must carry `fetchSetupModelLights`.
 * @returns {Promise<{
 *   lightCount: number,        // total PointLight + SpotLight count
 *   pointLightCount: number,
 *   spotLightCount: number,
 *   modelsScanned: number,      // unique setup_ids walked
 *   modelsWithLights: number,   // setup_ids that returned ≥1 light
 *   noLightModels: number,      // setup_ids that returned 0 lights
 *   wasmExportMissing: boolean, // true if fetchSetupModelLights absent
 * }>}
 */
// ?lightObjectFrame (2026-10-16, DEFAULT ON; `=off` escape). A Setup's
// LightInfo lives in the OBJECT frame: retail CPartArray::SetFrame hands every
// light the object's own frame (LIGHTLIST::set_frame, acclient.c:325029) and
// the hardware light is Frame::combine(object frame, LightInfo.offset)
// (:380601) — the LightInfo key is never a part index. Entity rigs parented
// each light under `parts[key]`, so a light rode its part's pose and motion:
// every portal's purple / coloured light sat on part 0 (posed 1.415 m up and
// spun 360° every 4 s by MotionTable 0x09000003), 3.7 m up at rest, orbiting
// a 2.3 m circle that dipped ~0.9 m into the ground — and froze at a random
// phase beyond the 120 m animation gate, so the glow "popped" as the player
// walked toward or away from the portal. ON: an entity's lights hang off its
// rig ROOT at the LightInfo offset (unscaled by the object scale, as retail's
// frame carries no scale). Buildings / statics / cell props keep their entries
// (a fused static mesh IS the object frame). `=off`: per-part, as before.
export function lightObjectFrameEnabled(search) {
  try {
    const s = search ?? globalThis.location?.search ?? "";
    const v = (new URLSearchParams(s).get("lightObjectFrame") || "").toLowerCase();
    return !(v === "off" || v === "0" || v === "false" || v === "no");
  } catch (_) {
    return true;
  }
}
let _lightObjectFrameFlag;
export function _lightObjectFrameOn() {
  if (_lightObjectFrameFlag === undefined) _lightObjectFrameFlag = lightObjectFrameEnabled();
  return _lightObjectFrameFlag;
}
/** Test seam (`undefined` re-reads the URL). */
export function __setLightObjectFrameForTest(v) { _lightObjectFrameFlag = v; }

/**
 * Hang a Setup light off an object-frame parent: the LightInfo offset in that
 * frame, undoing a uniform parent scale (retail's object frame has none).
 */
export function placeLightInObjectFrame(light, parent) {
  if (!objectFrameScaled(parent)) return light;
  const sx = parent.scale.x;
  // From the authored offset (never the live position: a template built from
  // this light later must still read the unscaled offset).
  const o = light.userData?.setupLightOrigin;
  if (o && Number.isFinite(o.x)) light.position.set(o.x / sx, o.y / sx, o.z / sx);
  else light.position.divideScalar(sx);
  const tgt = light.userData?.spotTargetLocal;
  if (tgt && light.target?.position) light.target.position.set(tgt.x / sx, tgt.y / sx, tgt.z / sx);
  return light;
}
/** True when an object-frame parent carries a (uniform) non-unit scale. */
export function objectFrameScaled(parent) {
  const sx = parent?.scale?.x;
  return Number.isFinite(sx) && sx > 1e-6 && Math.abs(sx - 1) > 1e-6;
}

/** Setup ids whose LightInfo table is empty (the entity spawn hook skips them). */
const _noLightSetups = new Set();
const _NO_LIGHT_SETUPS_CAP = 8192;
globalThis.__hbNoLightSetups = _noLightSetups;

/**
 * `opts.entities` (2026-10-16): attach the lights of just these entity
 * instances — the spawn-commit hook (entities.js), so an entity that spawns in
 * an area already baked is lit at once instead of at the next landblock bake.
 */
export async function attachSetupModelLights(scene3d, wasmExports, opts = undefined) {
  const summary = {
    lightCount: 0,
    pointLightCount: 0,
    spotLightCount: 0,
    modelsScanned: 0,
    modelsWithLights: 0,
    noLightModels: 0,
    wasmExportMissing: false,
    // C3 #6 — per-lb-key bucket of the light instances attached on this
    // pass, so the caller (index.js `_rescanSetupLights`) can fan them
    // into `landblockLru.track(lbKey, { lights })` for synchronous
    // splice/detach/dispose on eviction. Entity-rig lights get NO lbKey
    // (owned by entities.js remove()) so they never land here.
    /** @type {Map<number, THREE.Light[]>} */
    lightsByLbKey: new Map(),
    // RND-04 — interior prop lights skipped because their cell's mesh
    // carries the burned-in static lighting. Non-zero here plus a zero
    // `__cellId` count in the pool is what the headless smoke asserts on.
    cellStaticsBaked: 0,
  };

  if (!scene3d) return summary;
  if (
    !wasmExports ||
    typeof wasmExports.fetchSetupModelLights !== "function"
  ) {
    summary.wasmExportMissing = true;
    return summary;
  }

  // Ensure activeLights array exists on scene3d. The per-tick cap
  // reads from it.
  if (!Array.isArray(scene3d.activeLights)) {
    scene3d.activeLights = [];
  }

  // Pre-scan: collect (setup_id → list of part-rooted Object3D groups
  // keyed by part index). The Holtburg builder's convention (see
  // `buildings.js` `buildOneBuilding`):
  //   placementGroup (carries `userData.modelId`, modelId == setup_id)
  //     ├─ hingeWrapper "part-0"  (the per-part Object3D)
  //     ├─ hingeWrapper "part-1"
  //     └─ ...
  //
  // Statics (`statics.js`) build a single fused Mesh per modelId —
  // no per-part subdivision, so they have a single "part 0" wrapper
  // (the Mesh itself). We treat the Mesh as part-0 for light
  // attachment when it carries `userData.modelId`.
  //
  // EnvCells (`cells.js`) use `meshGroup` parented under the cell
  // container. We don't currently surface per-cell setup ids the same
  // way (cells reference Environment, not Setup); skip them for the
  // first cut. Capture script asserts `lightCount >= 0` which covers
  // the empty case.
  //
  // Entities (`entities.js`) — each entity rig has per-part Group
  // children. Same convention as buildings; we'd reach them via
  // `scene3d.entityManager.entityMap` (Map<guid, { root, parts: [Group, ...] }>).
  // C3 #6 — each entry also carries the resolved `lbKey` (16-bit packed
  // landblock key) of the placement it belongs to, so the attach loop
  // can stamp `inst.userData.__lbKey` and bucket the instance into
  // `summary.lightsByLbKey` for eviction. `lbKey === null` means the
  // owner manages the light's lifecycle itself (entity rigs).
  /** @type {Map<number, Array<{ partIndex: number, object3D: any, lbKey: number|null }>>} */
  const partsBySetupId = new Map();

  function recordBuildingTree(buildingsGroup) {
    if (!buildingsGroup || !Array.isArray(buildingsGroup.children)) return;
    for (const placementGroup of buildingsGroup.children) {
      const ud = placementGroup.userData || {};
      const modelId = (ud.modelId >>> 0);
      if (!modelId) continue;
      // Render-completeness audit (2026-05-29): idempotency tag so this
      // function is safe to re-run as landblocks stream in (GAP 2). A
      // placement already scanned at boot or on a prior LB load keeps its
      // attached lights and is skipped here; only freshly-baked geometry is
      // processed. Without this, each per-LB re-run would re-attach a fresh
      // light to every existing placement and pile up duplicates.
      if (ud.__setupLightScanned) continue;
      ud.__setupLightScanned = true;
      // Fix 5.1: Suppress Turbine's invisible floating point-light test marker (0x02000364).
      if (SUPPRESSED_SETUP_LIGHT_MODELS.has(modelId)) continue;
      // C3 #6 — resolve the placement's lb-key off its userData
      // landblockId (full 32-bit; mask via lbKeyOf) so eviction can
      // splice this placement's lights.
      const lbKey = ud.landblockId != null ? lbKeyOf(ud.landblockId >>> 0) : null;
      // partGroups is an array of hingeWrappers (Phase 7.2 stash);
      // their `.userData.partIndex` is dense from 0.
      const partGroups =
        ud.partGroups ||
        placementGroup.children.filter((c) =>
          /^part-\d+$/.test(c.name || "")
        );
      if (!partGroups || partGroups.length === 0) continue;
      let entry = partsBySetupId.get(modelId);
      if (!entry) {
        entry = [];
        partsBySetupId.set(modelId, entry);
      }
      for (const partGroup of partGroups) {
        // `x >>> 0 >= 0` parsed as `(x >>> 0) >= 0`, which is unconditionally
        // true for an unsigned operand — the clamp never ran and a negative /
        // non-integer partIndex flowed through to the `partIndex !== targetPartIndex`
        // compare below, silently dropping that Setup's light.
        const rawPi = partGroup.userData?.partIndex;
        const pi = Number.isInteger(rawPi) && rawPi >= 0 ? rawPi : 0;
        entry.push({ partIndex: pi, object3D: partGroup, lbKey });
      }
    }
  }

  function recordStatics(staticsGroup) {
    if (!staticsGroup || !Array.isArray(staticsGroup.children)) return;
    for (const mesh of staticsGroup.children) {
      const ud = mesh.userData || {};
      const modelId = (ud.modelId >>> 0);
      if (!modelId) continue;
      // Idempotency tag (GAP 2) — see recordBuildingTree.
      if (ud.__setupLightScanned) continue;
      ud.__setupLightScanned = true;
      if (SUPPRESSED_SETUP_LIGHT_MODELS.has(modelId)) continue;
      // C3 #6 — resolve the static's lb-key (walk-up off userData
      // landblockId) so eviction can splice this static's lights.
      const lbKey = ud.landblockId != null ? lbKeyOf(ud.landblockId >>> 0) : null;
      // Fused mesh — treat as part 0. Capture-script side asserts
      // `light.parent === mesh` for statics with lights.
      let entry = partsBySetupId.get(modelId);
      if (!entry) {
        entry = [];
        partsBySetupId.set(modelId, entry);
      }
      entry.push({ partIndex: 0, object3D: mesh, lbKey });
    }
  }

  function recordEntities(entityManager, only = null) {
    const map = only ? null : entityManager?.entityMap;
    if (!only && (!map || typeof map.forEach !== "function")) return;
    const visit = (inst) => {
      const root = inst?.root;
      if (!root) return;
      const setupId =
        ((inst?.meta?.modelId ?? inst?.meta?.setupId ?? 0) >>> 0);
      if (!setupId) return;
      // Idempotency tag (GAP 2) — see recordBuildingTree. Entities that
      // spawn after a rescan are caught by the next per-LB rescan.
      if (inst._setupLightScanned) return;
      inst._setupLightScanned = true;
      if (SUPPRESSED_SETUP_LIGHT_MODELS.has(setupId)) return;
      if (inst._noDrawWeenie === true) return;
      if (only && _noLightSetups.has(setupId)) return; // known: no lights
      const parts = inst.parts || [];
      let entry = partsBySetupId.get(setupId);
      if (!entry) {
        entry = [];
        partsBySetupId.set(setupId, entry);
      }
      // C3 #6 — entity-rig lights are owned by entities.js `remove()`
      // (it detaches/disposes per-rig lights), so they get NO __lbKey
      // and are NEVER bucketed into lightsByLbKey. Pass lbKey: null.
      // LIGHT-GUARD — carry the owning instance + guid so the attach loop can
      // (a) skip a rig that despawned while the fetch was in flight and
      // (b) stamp `__ownerGuid` for window.__diag.lights.
      const ownerGuid = (inst.guid ?? 0) >>> 0;
      // ?lightObjectFrame — one object-frame entry (partIndex -1 takes every
      // light of the Setup) on the rig root.
      if (_lightObjectFrameOn()) {
        entry.push({ partIndex: -1, object3D: root, lbKey: null, ownerInst: inst, ownerGuid, objectFrame: true });
        return;
      }
      for (let pi = 0; pi < parts.length; pi += 1) {
        const p = parts[pi];
        if (p) entry.push({ partIndex: pi, object3D: p, lbKey: null, ownerInst: inst, ownerGuid });
      }
      // If no per-part groups were tracked, fall back to attaching at
      // the rig root as part 0.
      if (parts.length === 0) {
        entry.push({ partIndex: 0, object3D: root, lbKey: null, ownerInst: inst, ownerGuid });
      }
    };
    if (only) {
      for (const inst of only) visit(inst);
    } else {
      map.forEach(visit);
    }
  }

  // Render-completeness audit (2026-05-29) — GAP 1: EnvCell interior static
  // props (lanterns / braziers / candelabra) carry SetupModel LightInfo just
  // like outdoor statics, but were never scanned ("skip them for the first
  // cut" — the comment block above). That left every dungeon and building
  // interior lit only by the flat indoor AmbientLight, with no local torch
  // glow. Cell statics are fused meshes added directly to each cellContainer
  // under `cellsGroup`, tagged `userData.isCellStatic` with `modelId = so.did`
  // (cells.js). Walk two levels deep and record each as part 0 (same as
  // outdoor statics). `0x01` raw-GfxObj modelIds yield no lights (the wasm
  // getter early-returns), so only genuine `0x02` Setups with a light table
  // contribute — exactly the lanterns we want.
  function recordCellStatics(cellsGroup) {
    if (!cellsGroup || !Array.isArray(cellsGroup.children)) return;
    // RND-04 seam: the bake already carries these photons in the cell mesh's
    // vertices, so the live twins never get constructed. Gated on the bake
    // having actually produced an attribute (see getVertexBakePoolConfig).
    const dropBaked =
      getVertexBakePoolConfig().dropCellStatics &&
      scene3d._acVertexBakeActive === true;
    const retainWeenieTorches = dropBaked && getLightPoolConfig().enabled;
    for (const cellContainer of cellsGroup.children) {
      if (!cellContainer || !Array.isArray(cellContainer.children)) continue;
      for (const mesh of cellContainer.children) {
        const ud = mesh.userData || {};
        if (!ud.isCellStatic) continue;
        const modelId = (ud.modelId >>> 0);
        if (!modelId) continue;
        if (ud.__setupLightScanned) continue;
        ud.__setupLightScanned = true;
        if (SUPPRESSED_SETUP_LIGHT_MODELS.has(modelId)) continue;
        if (dropBaked) {
          summary.cellStaticsBaked += 1;
          if (!retainWeenieTorches) continue;
          // Only 0x02 Setups can carry LightInfo; skip raw 0x01 GfxObjs and
          // known no-light Setups immediately when retaining weenie torches.
          if ((modelId >>> 24) !== 0x02 || _noLightSetups.has(modelId)) continue;
        }
        // C3 #6 — resolve the cell static's lb-key from its cellId
        // (cellId & 0xffff_0000 === lbKey) so eviction can splice this
        // interior prop's lights.
        const lbKey = ud.cellId != null ? lbKeyOf(ud.cellId >>> 0) : null;
        let entry = partsBySetupId.get(modelId);
        if (!entry) {
          entry = [];
          partsBySetupId.set(modelId, entry);
        }
        // RND-05/03 — carry the OWNING EnvCell id so the attach loop can
        // stamp `userData.__cellId` on every light instance; the cell-scoped
        // selection keys on it (own room + visible rooms only).
        entry.push({
          partIndex: 0,
          object3D: mesh,
          lbKey,
          cellId: ud.cellId >>> 0,
          weenieTorch: retainWeenieTorches,
        });
      }
    }
  }

  const onlyEntities = opts && Array.isArray(opts.entities) ? opts.entities : null;
  if (onlyEntities) {
    recordEntities(scene3d.entityManager, onlyEntities);
  } else {
    recordBuildingTree(scene3d.buildingsGroup);
    recordStatics(scene3d.staticsGroup);
    recordEntities(scene3d.entityManager);
    recordCellStatics(scene3d.cellsGroup);
  }

  if (partsBySetupId.size === 0) {
    return summary;
  }

  // Fetch lights for every unique setup id, in parallel.
  const setupIds = [...partsBySetupId.keys()];
  summary.modelsScanned = setupIds.length;
  const bundles = await Promise.all(
    setupIds.map(async (sid) => {
      try {
        const b = await wasmExports.fetchSetupModelLights(sid);
        return { setupId: sid, bundle: b };
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(
          `[phase7.6.1] fetchSetupModelLights(0x${sid.toString(16)}) failed:`,
          e
        );
        return { setupId: sid, bundle: null };
      }
    })
  );

  // For each setup id that has lights, instantiate per-part lights.
  for (const { setupId, bundle } of bundles) {
    if (!bundle) {
      summary.noLightModels += 1;
      continue;
    }
    const lightCount = bundle.partCount | 0;
    if (lightCount === 0) {
      const sidU = setupId >>> 0;
      if (_noLightSetups.size >= _NO_LIGHT_SETUPS_CAP) _noLightSetups.clear();
      _noLightSetups.add(sidU);
      const carriersByLb = scene3d._setupLightCarriersByLb;
      if (carriersByLb instanceof Map) {
        const carrierRoot = scene3d._setupLightCarrierRoot || null;
        for (const bucket of carriersByLb.values()) {
          for (const list of [bucket.buildings, bucket.statics]) {
            if (!Array.isArray(list) || list.length === 0) continue;
            for (let ci = list.length - 1; ci >= 0; ci -= 1) {
              const c = list[ci];
              if ((c?.userData?.modelId >>> 0) === sidU) {
                if (carrierRoot && c.parent === carrierRoot) {
                  try { carrierRoot.remove(c); } catch (_) {}
                }
                list.splice(ci, 1);
              }
            }
          }
        }
      }
      summary.noLightModels += 1;
      if (typeof bundle.free === "function") {
        try { bundle.free(); } catch (_) {}
      }
      continue;
    }
    summary.modelsWithLights += 1;
    const setupLights = bundle.takeLights();
    if (typeof bundle.free === "function") {
      try { bundle.free(); } catch (_) {}
    }
    const partEntries = partsBySetupId.get(setupId) || [];

    for (const sl of setupLights) {
      const lightObj = makeThreeLightForSetupLight(sl, setupId);
      if (lightObj === null) {
        if (typeof sl.free === "function") {
          try { sl.free(); } catch (_) {}
        }
        continue;
      }
      // Find every matching part Object3D for this setup id. Each
      // placement of the building/static gets its own light copy so
      // two instances of the same building light independently.
      const targetPartIndex = sl.partIndex >>> 0;
      const isHearthSetup = RECENTERED_HEARTH_SETUP_IDS.has(setupId >>> 0);
      let attachedAny = false;
      // Perf C7 — template is built lazily on the first 2nd-placement
      // (i.e. when we'd otherwise call `lightObj.clone()`). One-
      // placement setups never pay the template cost.
      /** @type {ReturnType<typeof getOrBuildLightTemplate>|null} */
      let template = null;
      for (const { partIndex, object3D, lbKey, cellId, ownerInst, ownerGuid, objectFrame, weenieTorch } of partEntries) {
        if (partIndex !== targetPartIndex && partIndex !== -1) continue;
        // LIGHT-GUARD — the entity despawned (or was LOD-respawned under the
        // same guid) while `fetchSetupModelLights` was awaited: attaching
        // would parent a light to a disposed rig and push it into
        // activeLights with no owner left to release it (a ghost light that
        // never moves again).
        if (ownerInst) {
          const em = scene3d.entityManager;
          const map = em && em.entityMap;
          if (ownerInst._disposed || ownerInst._noDrawWeenie === true) continue;
          if (map && typeof map.get === "function" && map.get(ownerGuid) !== ownerInst) continue;
        }
        // Per-placement instance. First placement reuses the source
        // light (zero allocation beyond what `makeThreeLightForSetupLight`
        // already paid); subsequent placements construct a fresh
        // Light from the shared template — drops the `Light.clone()`
        // recursive-structured-clone cost without breaking C6's
        // per-light `.visible` (each placement still owns its own
        // Object3D + parent) or three.js's one-parent-per-Object3D
        // rule.
        let inst;
        if (!attachedAny) {
          inst = lightObj;
        } else {
          if (template === null) template = getOrBuildLightTemplate(lightObj);
          inst = createLightFromTemplate(template, null);
        }
        attachedAny = true;
        if (objectFrame && objectFrameScaled(object3D)) {
          // build the template from the UNSCALED source before it is moved
          if (template === null && inst === lightObj) template = getOrBuildLightTemplate(lightObj);
          placeLightInObjectFrame(inst, object3D);
        }
        // Fix 5.2: When an early hearth/campfire/bonfire Setup (0x020005D8 / 0x020005D9 /
        // 0x02000706) sits inside a cottage/building footprint or indoor EnvCell, clamp
        // its reach so chimney hearths don't illuminate exterior backyards through solid
        // windowless stone walls. Capture `template` BEFORE mutating `lightObj` so open-air
        // campfires sharing the setup retain their full authored range.
        if (isHearthSetup && isEnclosedInBuildingFootprint(scene3d, object3D, cellId)) {
          if (template === null && inst === lightObj) template = getOrBuildLightTemplate(lightObj);
          inst.distance =
            inst.distance > 0
              ? Math.min(inst.distance, HEARTH_ENCLOSED_MAX_RANGE_M)
              : HEARTH_ENCLOSED_MAX_RANGE_M;
          if (!inst.userData) inst.userData = {};
          inst.userData.hearthEnclosedClamped = true;
          inst.userData.falloff = inst.distance;
        }
        object3D.add(inst);
        if (scene3d._setupLightCarrierRoot) {
          let top = object3D;
          while (top.parent && top.parent !== scene3d._setupLightCarrierRoot) top = top.parent;
          if (top?.userData?.isSetupLightCarrier && top.parent !== scene3d._setupLightCarrierRoot) {
            scene3d._setupLightCarrierRoot.add(top);
            top.updateMatrixWorld(true);
          }
        }
        // B10b (likely:spotlight-target): an oriented SpotLight aims at
        // its `.target`; parent the target as a sibling under the SAME
        // part Object3D so it tracks the rig. `releaseLight`/evict
        // detaches it. DORMANT on shipped data (PointLights have no
        // `spotTargetLocal`), so this branch never runs today.
        if (inst.isSpotLight && inst.userData && inst.userData.spotTargetLocal) {
          object3D.add(inst.target);
        }
        // Pool mode: every source light must be a PERMANENT `.visible=false`
        // carrier (the fixed pool, not the source, is what the renderer counts).
        // THREE lights default to visible=true, so force it off here BEFORE the
        // first render — otherwise a freshly-attached source is counted for a
        // frame and triggers the very relink the pool exists to prevent.
        if (getLightPoolConfig().enabled) inst.visible = false;
        scene3d.activeLights.push(inst);
        summary.lightCount += 1;
        if (inst.isPointLight) summary.pointLightCount += 1;
        else if (inst.isSpotLight) summary.spotLightCount += 1;
        // C3 #6 — stamp the per-light-instance lb-key (NEVER the shared
        // template params) and bucket into lightsByLbKey so the caller
        // can hand this LB's lights to `landblockLru.track(lbKey,
        // {lights})` for splice/detach/dispose on eviction. Entity-rig
        // lights carry lbKey === null and are skipped (owned by
        // entities.js remove()).
        if (lbKey != null) {
          if (!inst.userData) inst.userData = {};
          inst.userData.__lbKey = lbKey >>> 0;
          let bucket = summary.lightsByLbKey.get(lbKey >>> 0);
          if (!bucket) {
            bucket = [];
            summary.lightsByLbKey.set(lbKey >>> 0, bucket);
          }
          bucket.push(inst);
        }
        // RND-05/03 — interior (EnvCell) prop lights carry their owning cell
        // id; the ?cellLights selection scopes on it. Non-cell entries
        // (buildings / outdoor statics / outdoor entity rigs) leave it undefined.
        if (cellId != null) {
          if (!inst.userData) inst.userData = {};
          inst.userData.__cellId = cellId >>> 0;
          if (inst.layers && typeof inst.layers.enable === "function") {
            inst.layers.enable(1); // RENDER_LAYER_INDOOR
          }
          if (weenieTorch) {
            inst.userData.__cellWeenieTorch = true;
          }
        }
        // LIGHT-GUARD — provenance stamps for window.__diag.lights.
        if (!inst.userData) inst.userData = {};
        inst.userData.__setupId = setupId >>> 0;
        if (ownerInst) {
          inst.userData.__ownerGuid = ownerGuid >>> 0;
          Object.defineProperty(inst.userData, "__ownerInst", {
            value: ownerInst,
            configurable: true,
            writable: true,
          });
          // Fix 5.3: Stamp indoor/dungeon entity cellId (`>= 0x0100`) so underground
          // and closed-room portals/entities (Mannikin Foundry Portal 0xA9B40176,
          // Meeting Hall Portal 0xA9B4017A, Underground Passage 0xAAB30101) cannot
          // bleed outdoors; leave outdoor entities (`< 0x0100`) with `__cellId === undefined`.
          const rawEntityCell =
            (ownerInst._wireCellId ?? ownerInst._spawnCellId ?? ownerInst.meta?.landblockId ?? 0) >>> 0;
          if ((rawEntityCell & 0xffff) >= 0x0100) {
            inst.userData.__cellId = rawEntityCell;
            if (inst.layers && typeof inst.layers.enable === "function") {
              inst.layers.enable(1);
            }
          }
        }
      }
      if (!attachedAny) {
        // No matching part for this light's partIndex — possible
        // when a Setup's lights table references a part index that
        // got skipped (0-tri parts are still slotted in the JS
        // building bake, so this is rare). Drop the original light.
        // (It's still in JS heap until GC; nothing else holds it.)
      }
      if (typeof sl.free === "function") {
        try { sl.free(); } catch (_) {}
      }
    }
  }

  return summary;
}

// Perf C7 — per-source light template cache. Keyed off the source
// THREE.Light returned by `makeThreeLightForSetupLight`. Each unique
// source builds its template once; every placement past the first
// reads from the cached template + constructs a fresh Light instance
// via `createLightFromTemplate` (cheap direct property copy) instead
// of `Object.clone()` (recursive structured clone, JSON deep-copies
// `userData`, walks the children array, etc.).
//
// Why a WeakMap on the source light? The source is itself an
// allocation we already pay for (the first placement uses it
// directly); keying templates off it lets us GC both together when
// the attach pass finishes. We never need to look up by setup id —
// the call site already has the source light in scope from the outer
// `for (const sl of setupLights)` loop.
//
// Why one template per source (not one per setupId)? Each `sl` in a
// setup's lights table is its own distinct light (different position,
// possibly different color/intensity/cone). One source → one
// template; multiple placements of the same building → multiple
// instances of that template.
//
// Why is "Option A" safe here? Each `sl` produces a single source
// light via `makeThreeLightForSetupLight`. EVERY placement of that
// setup (matching `partIndex`) uses that exact same `sl` — so color,
// intensity, distance, decay, angle, penumbra, and the part-local
// position are constant across placements. Only the parent (and
// therefore the world-space position) varies. That makes the
// "shared parameters, separate instances" precondition true.
/** @type {WeakMap<any, { type: string, color: any, intensity: number, distance: number, decay: number, angle: number, penumbra: number, posX: number, posY: number, posZ: number, userData: any }>} */
const lightTemplateCache = new WeakMap();

/**
 * Build (or return cached) per-source-light template carrying the
 * constant render parameters + part-local position. Used by
 * `createLightFromTemplate` to allocate fresh Light Object3Ds
 * without paying `Object3D.clone()`'s deep-copy cost.
 *
 * The template's `userData` is the source light's `userData` by
 * reference — every placement shares the same diagnostic bag. Safe
 * because the only consumer (capture scripts) treats it as
 * read-only.
 */
function getOrBuildLightTemplate(sourceLight) {
  let template = lightTemplateCache.get(sourceLight);
  if (template) return template;
  // SpotLight has angle + penumbra; PointLight doesn't. We carry
  // both fields anyway and `createLightFromTemplate` picks based on
  // `type` — keeps the template shape uniform.
  template = {
    type: sourceLight.isSpotLight ? "SpotLight" : "PointLight",
    color: sourceLight.color,
    intensity: sourceLight.intensity,
    distance: sourceLight.distance,
    decay: sourceLight.decay,
    angle: sourceLight.isSpotLight ? sourceLight.angle : 0,
    penumbra: sourceLight.isSpotLight ? sourceLight.penumbra : 0,
    posX: sourceLight.position.x,
    posY: sourceLight.position.y,
    posZ: sourceLight.position.z,
    userData: sourceLight.userData,
  };
  lightTemplateCache.set(sourceLight, template);
  return template;
}

/**
 * Perf C7 — construct a fresh `THREE.PointLight` / `THREE.SpotLight`
 * from a shared `lightInfo` template. Replaces `Object3D.clone()` at
 * the per-placement hot path.
 *
 * Each call yields its OWN Object3D (its own `.parent`, its own
 * `.visible`, its own `getWorldPosition` chain), so:
 *   - C6's distance-sort still toggles `.visible` per-Light.
 *   - Three.js's one-parent-per-Object3D rule is satisfied (every
 *     placement parents its own instance).
 *   - C6's throttle state (`_lightSortFrameCounter`,
 *     `_lightSortLastFrame`, `_lightSortLastCount`) is untouched.
 *
 * @param {Object} template - from `getOrBuildLightTemplate`.
 * @param {{x: number, y: number, z: number}|null} transform - part-
 *   local position. `null` to use the template's cached position
 *   (the common case — all placements of one `sl` share its
 *   part-local origin).
 */
function createLightFromTemplate(template, transform) {
  let light;
  if (template.type === "SpotLight") {
    light = new THREE.SpotLight(
      template.color,
      template.intensity,
      template.distance,
      template.angle,
      template.penumbra,
      template.decay
    );
  } else {
    light = new THREE.PointLight(
      template.color,
      template.intensity,
      template.distance,
      template.decay
    );
  }
  const px = transform ? transform.x : template.posX;
  const py = transform ? transform.y : template.posY;
  const pz = transform ? transform.z : template.posZ;
  light.position.set(px, py, pz);
  // Shallow-copy userData so each placement carries its own bag
  // (mirrors three.js `Object3D.clone()`'s JSON deep-copy semantics
  // without the JSON cost — userData is one nested object deep here).
  const srcUd = template.userData;
  if (srcUd) {
    const ud = {};
    for (const k in srcUd) {
      // LIGHT-GUARD — `__`-prefixed keys are PER-INSTANCE stamps
      // (__lbKey / __cellId / __ownerGuid / __setupId / __vfxFlamePhase ...)
      // written onto the FIRST placement, whose userData object IS the
      // template's. Copying them leaked placement #1's scope onto every
      // later placement (e.g. an outdoor lantern inheriting an interior
      // `__cellId` and going dark whenever that room left the render set,
      // or an entity rig light inheriting a static's `__lbKey`).
      if (k.charCodeAt(0) === 95 && k.charCodeAt(1) === 95) continue;
      if (Object.prototype.hasOwnProperty.call(srcUd, k)) {
        ud[k] = srcUd[k];
      }
    }
    light.userData = ud;
  }
  // B10b (likely:spotlight-target): re-aim a templated SpotLight's
  // target from the (part-local) `spotTargetLocal` the source carried.
  // All placements of one `sl` share the same part-local origin +
  // orientation, so the target position is identical per template. The
  // attach loop adds `light.target` under the part Object3D. DORMANT on
  // shipped data (no SpotLights → `spotTargetLocal` absent).
  if (
    light.isSpotLight &&
    light.userData &&
    light.userData.spotTargetLocal
  ) {
    const t = light.userData.spotTargetLocal;
    light.target.position.set(t.x, t.y, t.z);
  }
  // Enable RENDER_LAYER_INDOOR (1) so these setup-model / cell accent lights
  // (forge glows, torches) survive the ?portalPunch / indoor cells-pass camera
  // mask and illuminate the interior EnvCells drawn there — three drops
  // layer-mismatched lights in projectObject, so a layer-0-only accent light
  // would leave night interiors dim/black in that pass. Layer 0 stays on → the
  // default combined pass and the outdoor world pass are unchanged.
  light.layers.enable(1);
  return light;
}

/**
 * Build a single `THREE.PointLight` or `THREE.SpotLight` from a wasm
 * `SetupLight` getter struct (or a plain JS object with the same
 * field shape). Position is set from `(x, y, z)` in the source's
 * native AC coords; caller parents the result under a part `Object3D`
 * which is itself under `worldRoot` (which carries the AC→three
 * rotation).
 *
 * Returns `null` if the input doesn't have the minimum field shape.
 *
 * === Wave R2.A divergence (linear vs inverse-square falloff) ===
 * Retail's `calc_point_light` (`~/ac-headers/acclient.c:454579`) uses a
 * LINEAR distance falloff `attenuation = clamp(1 - dist/range, 0, 1)` (with
 * `range = falloff * static_light_factor`) plus a per-RGB clamp
 * `contrib_c = min(intensity·dot·atten·color_c, color_c)`
 * (`acclient.c:454616-454627`). three.js PointLight/SpotLight instead use a
 * PHYSICAL inverse-square falloff (`LIGHT_DECAY = 2.0`), and standard PBR
 * clamps the accumulated contribution to `[0,1]` (not per-channel against the
 * light's own color). Matching retail exactly needs an `onBeforeCompile`
 * shader patch in `materials.js`, which is owned by the SIBLING wave R2.B
 * (`?lightClamp=retail`). For R2.A we accept three.js's decay/penumbra and
 * the standard clamp; the visual delta is a slightly tighter falloff and
 * colored lights that can wash toward white at high intensity until R2.B
 * lands. `falloff` maps to three.js `distance` (max reach), which IS a
 * faithful proxy for AC's `range` cutoff.
 */
const _hearthEnclosurePos = new THREE.Vector3();

/**
 * Fix 5.2: True when a hearth/campfire placement (`object3D`) is inside an
 * `EnvCell` (`cellId >= 0x0100`), carries an explicit `enclosedInBuilding`
 * marker, or falls horizontally/vertically inside a building placement's
 * world bounding box in `scene3d.buildingsGroup` (such as Holtburg cottage
 * chimneys). Open-air campfires on grass return `false` and keep full range.
 */
export function isEnclosedInBuildingFootprint(scene3d, object3D, cellId = null) {
  if (cellId != null && ((cellId >>> 0) & 0xffff) >= 0x0100) return true;
  if (!object3D) return false;
  let cur = object3D;
  while (cur) {
    if (cur.userData?.enclosedInBuilding === true) return true;
    if (cur.userData?.enclosedInBuilding === false) return false;
    cur = cur.parent;
  }
  const bGroup = scene3d?.buildingsGroup;
  if (!bGroup || !Array.isArray(bGroup.children) || bGroup.children.length === 0) {
    return false;
  }
  try {
    if (typeof object3D.updateWorldMatrix === "function") {
      object3D.updateWorldMatrix(true, false);
    } else if (typeof object3D.updateMatrixWorld === "function") {
      object3D.updateMatrixWorld(true);
    }
    object3D.getWorldPosition(_hearthEnclosurePos);
  } catch (_) {
    return false;
  }
  const wx = _hearthEnclosurePos.x;
  const wy = _hearthEnclosurePos.y;
  const wz = _hearthEnclosurePos.z;
  if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) return false;

  for (const bldg of bGroup.children) {
    if (!bldg || bldg === object3D) continue;
    const bUd = bldg.userData || {};
    const bSid = (bUd.modelId ?? 0) >>> 0;
    if (RECENTERED_HEARTH_SETUP_IDS.has(bSid)) continue;
    // Skip if `bldg` is an ancestor of `object3D` AND itself has no geometry other than the hearth.
    let box = bUd.worldBounds || bUd.__footprintBox3 || null;
    if (!box) {
      try {
        if (typeof bldg.updateMatrixWorld === "function") bldg.updateMatrixWorld(true);
        const computed = new THREE.Box3().setFromObject(bldg);
        if (!bldg.userData) bldg.userData = {};
        Object.defineProperty(bldg.userData, "__footprintBox3", {
          value: computed,
          configurable: true,
          writable: true,
        });
        box = computed;
      } catch (_) {
        box = null;
      }
    }
    if (!box || !box.min || !box.max) continue;
    if (typeof box.isEmpty === "function" && box.isEmpty()) continue;
    // Require a real structure footprint (> 3 m across) so small decorative props never match.
    const spanX = box.max.x - box.min.x;
    const spanY = box.max.y - box.min.y;
    const spanZ = box.max.z - box.min.z;
    if (Math.max(spanX, spanZ) < 3.0 && Math.max(spanX, spanY) < 3.0) continue;
    if (
      wx >= box.min.x - 0.35 &&
      wx <= box.max.x + 0.35 &&
      wy >= box.min.y - 0.75 &&
      wy <= box.max.y + 1.5 &&
      wz >= box.min.z - 0.35 &&
      wz <= box.max.z + 0.35
    ) {
      return true;
    }
  }
  return false;
}

function makeThreeLightForSetupLight(sl, setupId = 0) {
  if (!sl) return null;
  const sid = ((setupId || sl?.setupId || 0) >>> 0);
  // Fix 5.1: Never instantiate a THREE.Light for Turbine's dummy point-light test marker.
  if (sid !== 0 && SUPPRESSED_SETUP_LIGHT_MODELS.has(sid)) {
    return null;
  }
  // Read defensively — wasm-bindgen getters can throw if the handle
  // has been freed, and tests pass plain objects with identical shape.
  let x, y, z, r, g, b, intensity, falloff, coneAngle;
  // B10b (likely:spotlight-target): orientation quaternion (AC wire
  // order w,x,y,z). ABSENT on the currently-shipped wasm pkg (these
  // getters were added in this batch but the committed pkg predates a
  // wasm-pack rebuild) → reading them yields `undefined` → `+undefined`
  // === NaN, so the `Number.isFinite` guard below leaves the SpotLight
  // target wiring DORMANT until a rebuild activates the feature.
  let qx, qy, qz, qw;
  try {
    x = +sl.x;
    y = +sl.y;
    z = +sl.z;
    r = +sl.colorR;
    g = +sl.colorG;
    b = +sl.colorB;
    intensity = +sl.intensity;
    falloff = +sl.falloff;
    coneAngle = +sl.coneAngle;
    qx = +sl.qx;
    qy = +sl.qy;
    qz = +sl.qz;
    qw = +sl.qw;
  } catch (_) {
    return null;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  // Fix 5.2: Early hearth / campfire / bonfire Setups (0x020005D8, 0x020005D9,
  // 0x02000706 — 32 placements across Holtburg) carry a hardcoded DAT LightInfo
  // offset at (-2.0, -2.0, +2.0) while the fire mesh & particle emitter sit at
  // (0, 0, +1.8..+2.15), pushing 12 m orange lights 2.83 m outside solid cottage
  // chimney walls onto empty grass. Recenter horizontal XY (x, y) to (0, 0) while
  // preserving vertical z.
  const rawX = x;
  const rawY = y;
  const hearthRecentered = sid !== 0 && RECENTERED_HEARTH_SETUP_IDS.has(sid);
  if (hearthRecentered) {
    x = 0;
    y = 0;
  }
  // LG1 (waves-3): floor at 0 (negative/non-finite = malformed; AC's
  // LightInfo.intensity is unsigned-physical) and cap at LIGHT_INTENSITY_CLAMP
  // (=120, admits the real-data max of 100 with headroom — see the constant's
  // census note). Passing the RAW authored intensity (20–100) is what lets a
  // torch saturate to its warm color across most of its radius per retail
  // calc_point_light (acclient.c:454615-454627), before the linear 1-dist/range
  // falloff; the old cap of 8 crushed that to a dim pool.
  //
  // TODO(LG2): the half-Lambert wrap term (acclient.c:454608) is the remaining
  // retail-fidelity refinement; it lives in the ?lightClamp=retail SHADER in
  // materials.js (Agent C's file) — NOT here.
  const safeIntensity = Math.max(
    0,
    Math.min(LIGHT_INTENSITY_CLAMP, Number.isFinite(intensity) ? intensity : 0)
  );
  // Distance attenuation — falloff IS the distance metric in AC.
  // three.js PointLight / SpotLight use `distance` for max reach;
  // 0 means infinite. Negative/NaN → 0 (infinite) for safety.
  //
  // === L2 (render-completeness waves-2, 2026-05-29) — static_light_factor ===
  // Retail `range = falloff * static_light_factor`, where
  // static_light_factor = 1.3 (constant acclient.c:45774; applied in
  // calc_point_light acclient.c:454605). Without it every lantern/brazier/
  // torch reaches ~30% short. Applied here EXACTLY ONCE (the SINGLE site):
  // `safeFalloff` is what we pass to three's PointLight/SpotLight `distance`,
  // and the C7 template path reads back this already-multiplied `.distance`,
  // so all placements inherit it with no double-multiply. lib.rs's
  // `collect_setup_model_lights` deliberately surfaces RAW `falloff` (it does
  // NOT pre-multiply), so this is the only 1.3× in the chain (STATIC_LIGHT_FACTOR
  // is the module-level const). Default-on, fail-soft (0/NaN falloff ⇒ 0 =
  // infinite reach, unchanged).
  //
  // LIGHT-GUARD (2026-10-05): capped at LIGHT_DISTANCE_MAX. The base DAT has
  // exactly one non-physical falloff — Setup 0x02001096, falloff = FLT_MAX
  // (3.4028235e38) — and FLT_MAX*1.3 overflows the float32 uniform to +Inf.
  // Census of all 608 Setup lights (client_portal.dat, 2026-10-05): every
  // other falloff is 1..15 m, so the cap never touches real data.
  const safeFalloff =
    Number.isFinite(falloff) && falloff > 0
      ? Math.min(LIGHT_DISTANCE_MAX, falloff * STATIC_LIGHT_FACTOR)
      : 0;
  // #16 (2026-06-07) — AC's LightInfo color channels are authored in
  // gamma/sRGB space (the same space the DAT textures live in). With
  // three.js ColorManagement enabled (the renderer's default), a bare
  // `new THREE.Color(r,g,b)` treats the triple as already-linear and
  // skips the sRGB→linear decode, over-brightening + desaturating every
  // lantern/brazier tint. `setRGB(r,g,b, SRGBColorSpace)` does the
  // decode so the linear color the shader sees matches the authored hue.
  const color = new THREE.Color().setRGB(
    Number.isFinite(r) ? r : 1,
    Number.isFinite(g) ? g : 1,
    Number.isFinite(b) ? b : 1,
    THREE.SRGBColorSpace
  );
  let lightObj;
  // B10b (likely:spotlight-target): SpotLight cone aim. Computed ONLY
  // when this is a SpotLight AND the bridged orientation quaternion is
  // present + finite. On the currently-shipped pkg the qx/qy/qz/qw
  // getters are absent (→ NaN) AND all shipped LightInfo descriptors
  // have cone_angle<=0 (→ PointLight), so `spotTargetLocal` stays null
  // and the attach/release path is byte-identical to today. A SpotLight
  // with no orientation falls back to three.js's default downward aim.
  let spotTargetLocal = null;
  // LIGHT-GUARD: a cone wider than a hemisphere is not a spotlight three can
  // express (the shipped DAT's cone_angle is uninitialised garbage, always
  // about -2.3e23, so every shipped light is a PointLight); clamp a real one
  // to (0, pi/2].
  if (Number.isFinite(coneAngle) && coneAngle > 0) {
    coneAngle = Math.min(coneAngle, Math.PI / 2);
    // SpotLight. `angle` is the cone's half-angle in radians;
    // `penumbra` is the soft-edge fraction; `decay` is physical
    // inverse-square falloff.
    lightObj = new THREE.SpotLight(
      color,
      safeIntensity,
      safeFalloff,
      coneAngle,
      SPOTLIGHT_PENUMBRA,
      LIGHT_DECAY
    );
    if (
      Number.isFinite(qx) &&
      Number.isFinite(qy) &&
      Number.isFinite(qz) &&
      Number.isFinite(qw)
    ) {
      // The light + its target are siblings under the per-part
      // Object3D (which itself carries the AC→three rotation via
      // worldRoot), so both stay in the AC-native part frame — the
      // same frame the rest-pose path applies its raw AC quat in
      // (entities.js `partGroup.quaternion.set(qx,qy,qz,qw)`). AC's
      // canonical forward is +Y; rotate it by the orientation quat to
      // get the cone direction, then place the target one unit ahead
      // of the light's local origin.
      const aim = new THREE.Vector3(0, 1, 0).applyQuaternion(
        new THREE.Quaternion(qx, qy, qz, qw)
      );
      spotTargetLocal = { x: x + aim.x, y: y + aim.y, z: z + aim.z };
      lightObj.target.position.set(
        spotTargetLocal.x,
        spotTargetLocal.y,
        spotTargetLocal.z
      );
    }
  } else {
    // PointLight.
    lightObj = new THREE.PointLight(
      color,
      safeIntensity,
      safeFalloff,
      LIGHT_DECAY
    );
  }
  lightObj.position.set(x, y, z);
  lightObj.userData = {
    fromSetupModelLight: true,
    setupLightOrigin: { x, y, z },
    coneAngle,
    falloff: safeFalloff,
    // B10b: non-null only for an oriented SpotLight; the attach loop
    // reads it to add `light.target` as a sibling under the same part
    // Object3D, and `releaseLight` detaches it on eviction.
    spotTargetLocal,
  };
  if (hearthRecentered) {
    lightObj.userData.hearthRecentered = true;
    lightObj.userData.rawSetupLightOrigin = { x: rawX, y: rawY, z };
  }
  // RENDER_LAYER_INDOOR (1) so setup-model accent lights survive the
  // ?portalPunch / indoor cells-pass camera mask (see createLightFromTemplate);
  // layer 0 stays on → default + world pass unchanged.
  lightObj.layers.enable(1);
  return lightObj;
}

// === Wave R2.A (2026-05-28) — public entry point onto the same
// `makeThreeLightForSetupLight` constructor the static-light path uses, so
// `entities.js` builds entity-attached SetLight lights with IDENTICAL color/
// intensity/falloff/cone math (PointLight when `cone_angle == 0`, SpotLight
// when `> 0`; the LIGHT_INTENSITY_CLAMP, SPOTLIGHT_PENUMBRA, and LIGHT_DECAY
// constants apply uniformly). Additive — the private helper is unchanged and
// still drives `attachSetupModelLights`. Returns `null` on malformed input.
export function buildLightForSetupLight(sl, setupId = 0) {
  return makeThreeLightForSetupLight(sl, setupId);
}

// Expose canonical intensities + the per-light cap so capture
// scripts can assert the exact values without re-deriving them.
export const LIGHTING_CONSTANTS = Object.freeze({
  AMBIENT_INTENSITY_OUTDOOR,
  AMBIENT_INTENSITY_INDOOR,
  MAX_ACTIVE_LIGHTS,
  LIGHT_INTENSITY_CLAMP,
  SPOTLIGHT_PENUMBRA,
  LIGHT_DECAY,
  // waves-2 (2026-05-29): L1 ambient floor + L2 light-range factor.
  LSCAPE_LIGHT_MINIMUM,
  STATIC_LIGHT_FACTOR,
  // RND-05/03: retail viewer-light params (SmartBox viewer_light).
  VIEWER_LIGHT_FALLOFF,
  VIEWER_LIGHT_INTENSITY,
});
