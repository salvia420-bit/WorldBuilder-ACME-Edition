// scene3d/color_grade.js — display-referred colour grade, after the tone curve.
//
// `?grade` (2026-10-07, DEFAULT ON; `?grade=off` escape). Owner-directed look
// pass on the GTX 1070. The tone curve (tone_curve.js, Neutral by default) only
// maps radiance to the screen; the LOOK — how much contrast the frame has, how
// warm noon is, how blue and readable night is — is this effect's job, so it
// can be tuned without touching a single light or material.
//
// Placement: inside the final EffectPass, AFTER ToneMapping and BEFORE
// Dithering. pmndrs merges every effect of a pass into ONE fragment shader, so
// this costs a handful of ALU per pixel and no extra pass, render target or
// texture fetch.
//
// Maths (all in sRGB-encoded "display" space, where the eye judges contrast):
//   1. white balance  — linear per-channel multiply (warmth / moonlight tint)
//   2. lift/gain      — ASC-CDL style: g' = g * gain + lift * (1 - g)
//   3. gamma          — per-channel mid power
//   4. contrast       — S-free linear contrast about a pivot
//   5. saturation + vibrance — vibrance boosts low-chroma pixels more than
//      already-vivid ones (so painted sky and grass lift without the cloaks
//      and spell effects turning neon)
//   6. tint — display-space multiply AFTER saturation. The night moonlight
//      cast lives here: a white-balance shift before a desaturation is
//      mostly averaged straight back out by it (measured on the 1070 — the
//      first night grade barely moved the olive ground).
// Day and night are two parameter sets blended every frame by the same night
// fraction the sky, moons and ground dim use (night_ramp.js), so the grade
// follows the clock with no new state.
//
// Live tuning: `window.__grade` — `.day` / `.night` param objects (mutate, the
// next frame picks them up), `.off = true` bypasses, `.state()` reports.

import { BlendFunction, Effect } from "postprocessing";
import * as THREE from "three";
import { nightFactorFromAuthoredPitch } from "./night_ramp.js";
import { toneCurveName } from "./tone_curve.js";

/** `?grade` — default ON; `=off`/`0`/`false` disables. */
export function colorGradeEnabled(search) {
  try {
    const s = search ?? (typeof window !== "undefined" ? window.location?.search : "") ?? "";
    const v = new URLSearchParams(s).get("grade");
    if (v == null) return true;
    const lv = String(v).toLowerCase();
    return !(lv === "off" || lv === "0" || lv === "false");
  } catch (_) {
    return true;
  }
}

// Shipped looks. Tuned live on the 1070 (Holtburg, quality=ultra, Neutral).
export const GRADE_DAY = Object.freeze({
  wb: [1.03, 1.0, 0.96],
  tint: [1.0, 1.0, 1.0],
  lift: [0.0, 0.0, 0.01],
  gain: [1.0, 1.0, 1.0],
  gamma: [1.0, 1.0, 1.0],
  contrast: 1.08,
  pivot: 0.42,
  saturation: 1.04,
  vibrance: 0.18,
});
export const GRADE_NIGHT = Object.freeze({
  wb: [0.94, 0.97, 1.06],
  tint: [0.76, 0.90, 1.20],
  lift: [0.004, 0.008, 0.022],
  gain: [1.06, 1.06, 1.06],
  gamma: [1.0, 1.0, 1.0],
  contrast: 1.08,
  pivot: 0.25,
  saturation: 0.55,
  vibrance: 0.0,
});

const GRADE_FRAG = /* glsl */ `
uniform vec3 uWB;
uniform vec3 uTint;
uniform vec3 uLift;
uniform vec3 uGain;
uniform vec3 uGammaInv;
uniform float uContrast;
uniform float uPivot;
uniform float uSat;
uniform float uVib;
uniform float uMix;
uniform float uDaylightFill;
uniform float uDungeonLight;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 lin = max(inputColor.rgb, vec3(0.0));
  if (uDungeonLight > 0.0) {
    // Neutral takes up to 0.04 out of every channel (see below). Lift
    // the missing component and scale the remaining colour together.
    // A little of the peak helps saturated walls whose lowest channel
    // is already zero. Black stays black. The fourth power rolls the
    // lift off well before lit ice, lamps and spell highlights.
    float peak = max(lin.r, max(lin.g, lin.b));
    float toe = min(0.04, min(lin.r, min(lin.g, lin.b)));
    float neutral = 0.37 * sqrt(toe) + 0.03 * sqrt(peak) - toe;
    float fade = max(0.0, 1.0 - 1.8 * peak);
    fade *= fade;
    lin += (3.0 * lin + neutral) * (uDungeonLight * fade * fade);
  } else if (uDaylightFill > 0.0) {
    // Neutral subtracts the same offset from all channels. At the dark
    // end the lowest channel x becomes 6.25*x*x (tone_curve.js), so
    // 0.4*sqrt(lo) - lo is the missing neutral component. Restore a share
    // of it, tapering out in the midtones. A black texel stays black.
    float hi = max(lin.r, max(lin.g, lin.b));
    float lo = min(lin.r, min(lin.g, lin.b));
    float weight = 1.0 - smoothstep(0.01, 0.26, hi);
    float loss = max(0.4 * sqrt(lo) - lo, 0.0);
    lin += loss * weight * uDaylightFill;
  }
  lin *= uWB;
  vec3 g = pow(lin, vec3(1.0 / 2.2));
  g = g * uGain + uLift * (1.0 - g);
  g = pow(max(g, vec3(0.0)), uGammaInv);
  g = (g - uPivot) * uContrast + uPivot;
  float luma = dot(g, vec3(0.2126, 0.7152, 0.0722));
  float chroma = max(max(g.r, g.g), g.b) - min(min(g.r, g.g), g.b);
  float s = uSat * (1.0 + uVib * (1.0 - clamp(chroma * 2.0, 0.0, 1.0)));
  g = mix(vec3(luma), g, s) * uTint;
  vec3 graded = pow(clamp(g, 0.0, 1.0), vec3(2.2));
  outputColor = vec4(mix(inputColor.rgb, graded, uMix), inputColor.a);
}
`;

const lerp = (a, b, t) => a + (b - a) * t;
const ONE3 = Object.freeze([1, 1, 1]);
const lerp3 = (out, a, b, k) => {
  out[0] = lerp(a[0], b[0], k);
  out[1] = lerp(a[1], b[1], k);
  out[2] = lerp(a[2], b[2], k);
  return out;
};
const gradeOut = () => ({
  wb: [0, 0, 0], tint: [0, 0, 0], lift: [0, 0, 0], gain: [0, 0, 0], gamma: [0, 0, 0],
  contrast: 0, pivot: 0, saturation: 0, vibrance: 0,
});

/**
 * Blend two grade param sets at night fraction `t` into plain numbers. `out`
 * (a previous result) is filled in place: the effect blends every frame and
 * passes its own, so the per-frame path allocates nothing.
 */
export function blendGrade(day, night, t, out = gradeOut()) {
  const k = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  lerp3(out.wb, day.wb, night.wb, k);
  lerp3(out.tint, day.tint ?? ONE3, night.tint ?? ONE3, k);
  lerp3(out.lift, day.lift, night.lift, k);
  lerp3(out.gain, day.gain, night.gain, k);
  lerp3(out.gamma, day.gamma, night.gamma, k);
  out.contrast = lerp(day.contrast, night.contrast, k);
  out.pivot = lerp(day.pivot, night.pivot, k);
  out.saturation = lerp(day.saturation, night.saturation, k);
  out.vibrance = lerp(day.vibrance, night.vibrance, k);
  return out;
}

export class ColorGradeEffect extends Effect {
  constructor({ day = GRADE_DAY, night = GRADE_NIGHT, nightSource = null, curve = toneCurveName() } = {}) {
    super("ColorGradeEffect", GRADE_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([
        ["uWB", new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ["uTint", new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ["uLift", new THREE.Uniform(new THREE.Vector3(0, 0, 0))],
        ["uGain", new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ["uGammaInv", new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ["uContrast", new THREE.Uniform(1)],
        ["uPivot", new THREE.Uniform(0.42)],
        ["uSat", new THREE.Uniform(1)],
        ["uVib", new THREE.Uniform(0)],
        ["uMix", new THREE.Uniform(1)],
        ["uDaylightFill", new THREE.Uniform(0)],
        ["uDungeonLight", new THREE.Uniform(0)],
      ]),
    });
    // Mutable copies: `__grade.day.contrast = 1.1` takes effect next frame.
    this.day = structuredClone({ ...day });
    this.night = structuredClone({ ...night });
    this.off = false;
    this._neutral = curve === "neutral";
    // Night fraction source; default reads the sky controller's authored pitch
    // through the same remap the sky / moons / ground dim use.
    this._nightSource = nightSource;
    this._night = null;
    // The per-frame blend result, reused (blendGrade fills it in place).
    this._blend = gradeOut();
  }

  setDaylightFill(amount) {
    this.uniforms.get("uDaylightFill").value = this._neutral ? amount : 0;
  }

  // Return false when the light itself needs to supply the extra fill.
  setDungeonLight(amount) {
    const active = this._neutral && !this.off;
    this.uniforms.get("uDungeonLight").value = active ? amount : 0;
    return active;
  }

  _nightNow() {
    try {
      if (typeof this._nightSource === "function") return this._nightSource();
      const st = globalThis.window?.liveScene3d?.skyLightingController?._lastState;
      if (!st || !Number.isFinite(st.dirPitch)) return 0;
      return nightFactorFromAuthoredPitch(st.dirPitch);
    } catch (_) {
      return 0;
    }
  }

  update(_renderer, _inputBuffer, deltaTime) {
    const target = this._nightNow();
    // Light smoothing so a time-pin jump or the dawn ramp never pops the grade.
    if (this._night == null) this._night = target;
    else {
      const a = 1 - Math.exp(-Math.max(0, deltaTime || 0) * 4);
      this._night += (target - this._night) * a;
    }
    const p = blendGrade(this.day, this.night, this._night, this._blend);
    const u = this.uniforms;
    u.get("uWB").value.fromArray(p.wb);
    u.get("uTint").value.fromArray(p.tint);
    u.get("uLift").value.fromArray(p.lift);
    u.get("uGain").value.fromArray(p.gain);
    u.get("uGammaInv").value.set(1 / Math.max(0.05, p.gamma[0]), 1 / Math.max(0.05, p.gamma[1]), 1 / Math.max(0.05, p.gamma[2]));
    u.get("uContrast").value = p.contrast;
    u.get("uPivot").value = p.pivot;
    u.get("uSat").value = p.saturation;
    u.get("uVib").value = p.vibrance;
    u.get("uMix").value = this.off ? 0 : 1;
  }

  state() {
    return { off: this.off, night: this._night, day: this.day, nightParams: this.night };
  }
}

/** The effect, or null when `?grade=off` (dropped by the caller's filter). */
export function createColorGradeEffect(opts = {}) {
  const on = typeof opts.enabled === "boolean" ? opts.enabled : colorGradeEnabled();
  if (!on) return null;
  return new ColorGradeEffect(opts);
}

/** `window.__grade` live-tuning handle. No-op without a window or effect. */
export function installColorGradeHandle(effect) {
  if (typeof window === "undefined" || !effect) return null;
  const handle = {
    get day() { return effect.day; },
    set day(v) { effect.day = { ...effect.day, ...v }; },
    get night() { return effect.night; },
    set night(v) { effect.night = { ...effect.night, ...v }; },
    get off() { return effect.off; },
    set off(v) { effect.off = !!v; },
    reset() { effect.day = structuredClone({ ...GRADE_DAY }); effect.night = structuredClone({ ...GRADE_NIGHT }); },
    state: () => effect.state(),
    effect,
  };
  window.__grade = handle;
  return handle;
}
