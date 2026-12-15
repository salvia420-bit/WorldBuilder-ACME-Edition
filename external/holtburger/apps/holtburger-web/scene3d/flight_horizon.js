// The sky lookup switches between rays that hit the planet and rays that
// miss it. AC renders a flat landscape with a separate, finite far plane.
// In flight those two boundaries can be several dozen pixels apart.
import { Vector3 } from "three";
import { readSearchParam } from "./search_param.js";

export function flightHorizonEnabled(search = globalThis.location?.search ?? "") {
  return !/^(?:off|no|false|0)$/i.test(readSearchParam(search, "flightHorizon") || "");
}

// Use the continuous flight fog distance. camera.far jumps in 50% steps and
// lingers on descent. Only use it to keep the fade inside the clip plane.
export function syncFlightHorizon(band, camera, flight) {
  const end = Math.min(0.95 * camera?.far, 1.085 * flight?.far);
  if (!camera?.isPerspectiveCamera || !(end > 0) || !Number.isFinite(end) || !(flight?.w > 0)) {
    return band.set(0, 0, 0);
  }
  return band.set(0.55 * end, end, Math.min(flight.w, 1));
}

// At the tangent, blend the two sides of the lookup over about one degree.
// Only the real ray sets transmittance for the sun, moon and stars. A second
// lookup outside this narrow strip would be wasted even high above the sea.
const RADIANCE = `
uniform vec3 hbFlightBand;
vec3 hbFlightSky(vec3 eye, vec3 ray, float shadow, vec3 sun, out vec3 transmission) {
  vec3 light = GetSkyRadiance(eye, ray, shadow, sun, transmission);
  if (hbFlightBand.z > 0.0) {
    float radius = length(eye);
    float mu = dot(eye, ray) / radius;
    float ratio = ATMOSPHERE.bottom_radius / radius;
    float tangent = -sqrt(max(0.0, 1.0 - ratio * ratio));
    float gap = abs(mu - tangent);
    const float width = 0.019;
    if (gap < width) {
      float offset = max(gap, 0.0005);
      float otherMu = tangent + (RayIntersectsGround(ATMOSPHERE, radius, mu) ? offset : -offset);
      vec3 otherRay = normalize(ray + (otherMu - mu) * (eye / radius));
      vec3 unused;
      vec3 other = GetSkyRadiance(eye, otherRay, shadow, sun, unused);
      light = mix(light, other, hbFlightBand.z * smoothstep(-width, width, -gap));
    }
  }
  return light;
}
`;

const SKY = "vec3 getSkyRadiance(";
const LOOKUP = "vec3 radiance = GetSkyRadiance(";
const MAIN = "void mainImage(const vec4 inputColor, const vec2 uv, out vec4 outputColor)";
const SKY_PASSTHROUGH = "outputColor = inputColor;";
const SURFACE = "outputColor = vec4(radiance, inputColor.a);";

// The overlay must be applied exactly once, after both branches agree on
// the colour behind it. Keep the depth test in raw reversed Z. At 57 km
// '1 - depth' rounds to 1 for the last kilometre and the vendor's sky path
// then passes through a row of unlit terrain pixels.
const EDGE = `
uniform float hbAirOpacity;
vec3 hbDistantAir(vec3 colour, vec3 background, vec3 ray, float distanceM) {
  if (hbFlightBand.z > 0.0 && distanceM > hbFlightBand.x) {
    float fade = smoothstep(hbFlightBand.x, hbFlightBand.y, distanceM);
    vec3 unused;
    vec3 sky = hbFlightSky(vCameraPosition, ray, 0.0, sunDirection, unused);
    // With AC fog and no cloud overlay, pmndrs mixes 40% of the
    // input back in after this pass. Cancel that mix at the sky end
    // only. Leave the nearby haze and deliberate opacity pins alone.
    #ifndef HAS_OVERLAY
      if (hbAirOpacity >= 0.5 && hbAirOpacity < 1.0) {
        sky += (sky - background) * ((1.0 - hbAirOpacity) / hbAirOpacity);
      }
    #endif
    return mix(colour, sky, fade * hbFlightBand.z);
  }
  return colour;
}
`;
const ROUNDED = `
  #if defined(USE_REVERSED_DEPTH_BUFFER) && DEPTH_PACKING != 3201
    if (hbFlightBand.z > 0.0 && texture(depthBuffer, uv).r > 0.0) {
      outputColor.rgb = hbDistantAir(outputColor.rgb, inputColor.rgb, rayDirection, cameraFar);
    }
  #endif
`;
const BLEND = `
  if (hbFlightBand.z > 0.0) {
    #if defined(USE_REVERSED_DEPTH_BUFFER) && DEPTH_PACKING != 3201
      float raw = texture(depthBuffer, uv).r;
      float distanceM = cameraNear * cameraFar / (raw * (cameraFar - cameraNear) + cameraNear);
    #else
      float distanceM = -viewPosition.z;
    #endif
    radiance = hbDistantAir(radiance, inputColor.rgb, rayDirection, distanceM);
  }
`;

// Patch the two takram entry points once, before linking the program. Leave
// unfamiliar shaders intact so a library upgrade cannot remove the sky.
export function installFlightSky(material) {
  const src = material?.fragmentShader;
  if (!src?.includes(SKY) || !src.includes(LOOKUP) || src.includes("hbFlightBand")) return;
  material.uniforms.hbFlightBand = { value: new Vector3() };
  material.fragmentShader = src.replace(SKY, RADIANCE + SKY).replace(LOOKUP, "vec3 radiance = hbFlightSky(");
}

export function installFlightAir(effect, search = globalThis.location?.search ?? "") {
  const src = effect?.fragmentShader;
  if (!src || ![MAIN, SKY_PASSTHROUGH, SURFACE].every(k => src.includes(k)) || src.includes("hbFlightBand")) return null;
  const band = new Vector3();
  const pin = readSearchParam(search, "aerialOpacity");
  const opacity = effect.blendMode?.opacity;
  const auto = !(pin && Number.isFinite(Number(pin))) && typeof opacity?.value === "number";
  effect.uniforms.set("hbAirOpacity", auto ? opacity : { value: 1 });
  effect.uniforms.set("hbFlightBand", { value: band });
  effect.fragmentShader = src.replace(MAIN, RADIANCE + EDGE + MAIN)
    .replace(SKY_PASSTHROUGH, SKY_PASSTHROUGH + ROUNDED)
    .replace(SURFACE, BLEND + SURFACE);
  return band;
}
