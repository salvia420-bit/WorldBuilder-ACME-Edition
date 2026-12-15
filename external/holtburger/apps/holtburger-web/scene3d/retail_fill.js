// scene3d/retail_fill.js — `?retailFill` (2026-10-07, DEFAULT gain 4.5;
// `=off` escape, `=<number>` sets the gain).
//
// Owner on the 1070, Holtburg street at noon: "the building on the left is
// frankly too dark". Measured: the shaded wall of a stone cottage displayed at
// sRGB (7,6,6) while the sunlit stall roof beside it was (68,61,54) — a
// shade/sun ratio of ~3.5 %. Retail lit statics as
//   texture * saturate(ambient + sun * N.L)          (D3D fixed function)
// with Dereth's daytime DayGroup ambient around 0.3-0.6, so a wall facing away
// from the sun kept ~40 % of its sunlit brightness, and the TERRAIN here still
// uses exactly that retail Gouraud term — which is why the buildings read far
// darker than the ground they stand on. The physically-derived fills that light
// statics instead (the takram sky probe, muted while IBL owns indirect diffuse,
// and an IBL environment whose horizontal irradiance is half dark planet
// ground) give a vertical wall almost nothing, and the Neutral curve's toe then
// crushes what is left.
//
// THE FIX: drive the scene's hemisphere fill (sky b0c8ff / ground 504030, a
// constant 0.15 until now) from the same retail diurnal ambient the terrain
// uses: intensity = clamp(gain * max(0.2, ambBright), 0.15, 2.0), faded at
// night like the indirect light (night_ramp.js), cut in enclosed cells
// (dungeons keep their authored lighting; SeenOutside building interiors are
// lit like the street outside, the 2026-07-05 lighting.js rule). One uniform
// value per sky tick: no light added or removed (the light list is frozen —
// lighting.js contract), no program change.
// Live A/B on the 1070: gain 4.5 at ambBright 0.28 (~1.25) took the wall from
// (7,6,6) to ~(16,20,25) — stone courses, door and roof planks readable, still
// clearly the shaded side.

import { nightFactorFromAuthoredPitch, nightRampEnabled } from "./night_ramp.js";
import { getDaylightFillPercent } from "./visual_options.js";

export const RETAIL_FILL_GAIN_DEFAULT = 4.5;
/** The pre-2026-10-07 constant (lighting.js HEMI_INTENSITY) — floor + off value. */
export const RETAIL_FILL_BASE = 0.15;
export const RETAIL_FILL_MAX = 2.0;
/** Fraction of the daytime fill left at full night. */
export const RETAIL_FILL_NIGHT_SCALE = 0.12;
const LSCAPE_LIGHT_MINIMUM = 0.2;

/** Gain >= 0; 0 = feature off (the constant 0.15 hemisphere). */
export function retailFillGain(search) {
  try {
    const s = search ?? (typeof window !== "undefined" ? window.location?.search : "") ?? "";
    const v = new URLSearchParams(s).get("retailFill");
    if (v == null || v === "") return RETAIL_FILL_GAIN_DEFAULT;
    const lv = String(v).toLowerCase();
    if (lv === "off" || lv === "false" || lv === "no") return 0;
    if (lv === "on" || lv === "true" || lv === "yes") return RETAIL_FILL_GAIN_DEFAULT;
    const n = Number(lv);
    return Number.isFinite(n) ? Math.min(20, Math.max(0, n)) : RETAIL_FILL_GAIN_DEFAULT;
  } catch (_) {
    return RETAIL_FILL_GAIN_DEFAULT;
  }
}

function fillNight(state, search) {
  return Number.isFinite(state.dirPitch) && nightRampEnabled(search)
    ? nightFactorFromAuthoredPitch(state.dirPitch) : 0;
}

function intensityAt(state, gain, night) {
  const ab = Number.isFinite(+state.ambBright) ? Math.max(LSCAPE_LIGHT_MINIMUM, +state.ambBright) : LSCAPE_LIGHT_MINIMUM;
  const v = gain * ab * (1 + night * (RETAIL_FILL_NIGHT_SCALE - 1));
  return Math.min(RETAIL_FILL_MAX, Math.max(RETAIL_FILL_BASE, v));
}

/** The hemisphere intensity for a SkyState snapshot. Pure. */
export function retailFillIntensity(state, gain = retailFillGain(), indoor = false, search) {
  if (!(gain > 0) || indoor || !state) return RETAIL_FILL_BASE;
  return intensityAt(state, gain, fillNight(state, search));
}

// Vertical surfaces get half sky, half ground from a hemisphere light. The
// old ground was so dark that a brown outfit in shade could lose both its red
// and green channels to the toe of the display curve. Add a more neutral
// bounce in daylight. Interpolate the light colors in linear RGB, keeping the
// same intensity curve, direct sun, light count and material programs.
const palettes = new WeakMap();
function setBounce(light, amount) {
  let p = palettes.get(light);
  if (!p) {
    if (!light.color?.isColor || !light.groundColor?.isColor) return;
    p = {
      sky: light.color.clone(), ground: light.groundColor.clone(),
      fullSky: light.color.clone().setHex(0xcadaff),
      fullGround: light.groundColor.clone().setHex(0xd3c6bc),
      amount: 0,
    };
    palettes.set(light, p);
  }
  if (p.amount === amount) return;
  light.color.copy(p.sky).lerp(p.fullSky, amount);
  light.groundColor.copy(p.ground).lerp(p.fullGround, amount);
  p.amount = amount;
}

let _hemi = null;
const sceneLights = new WeakMap();
let _last = NaN;
let _gain = null; // parsed once (the URL is fixed for the page); setGain overrides

/** Per sky tick, reuse the scene's hemisphere. Lightning has its own light. */
export function tickRetailFill(scene3d, state) {
  if (!scene3d || !state) return null;
  const scene = scene3d.scene;
  let light = scene3d.lighting?.hemisphere || sceneLights.get(scene);
  if (!light?.parent) {
    light = null;
    scene?.traverse?.((o) => {
      if (!light && o.isHemisphereLight && o.name !== "weather-lightning-hemi-light") light = o;
    });
    if (!light) return null;
    sceneLights.set(scene, light);
  }
  if (light !== _hemi) { _hemi = light; _last = NaN; }
  if (_gain === null) _gain = retailFillGain();
  // Enclosed cells only — the same flag that mutes the sun (lighting.js sets it
  // false for SeenOutside building interiors, so stepping through a cottage
  // door is no lighting cut; dungeons keep their authored darkness).
  const indoor = scene3d.atmosphereLights?._indoorMute === true;
  const active = !indoor && _gain > 0;
  const night = active ? fillNight(state) : 1;
  const v = active ? intensityAt(state, _gain, night) : RETAIL_FILL_BASE;
  if (v !== _last) { _hemi.intensity = v; _last = v; }
  const amount = (1 - night) * getDaylightFillPercent() / 100;
  setBounce(_hemi, amount);
  scene3d.atmospherePipeline?.colorGrade?.setDaylightFill?.(amount);
  return v;
}

export function retailFillState() {
  return { gain: _gain ?? retailFillGain(), intensity: _hemi ? _hemi.intensity : null };
}

/** Live A/B: a new gain (clamped like the URL value); the next sky tick applies it. */
export function setRetailFillGain(g) {
  const n = Number(g);
  _gain = Number.isFinite(n) ? Math.min(20, Math.max(0, n)) : RETAIL_FILL_GAIN_DEFAULT;
  _last = NaN;
  return _gain;
}

if (typeof window !== "undefined") {
  window.__retailFill = { state: retailFillState, setGain: setRetailFillGain };
}
