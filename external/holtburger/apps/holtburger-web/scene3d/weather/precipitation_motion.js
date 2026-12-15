// One drift vector per effect. Its X/Z store metres travelled, its Y stores
// fall time. Integrating the prevailing wind keeps old drops in place when
// the weather changes instead of applying the new velocity back to time zero.
export function advanceDrift(drift, wind, dt, snow, gust) {
  const scale = dt * (snow ? 0.78 : 0.82);
  // Common multiples of the repeating box widths (28,64,130 and 44,72).
  const period = snow ? 29120 : 792;
  drift.x = (drift.x + wind.x * scale) % period;
  drift.z = (drift.z + wind.z * scale) % period;
  drift.y = (drift.y + dt * (snow ? 1 + 0.32 * gust : 1)) % 4096;
}

// Each seed's speed is rounded to whole box crossings per clock cycle.
// This keeps the pattern continuous when the fall clock wraps.
export const PRECIPITATION_FALL_GLSL = /* glsl */ `
uniform vec3 uDrift;
float fallDistance(float speed, float span) {
  float crossings = floor(speed * (4096.0 / span) + 0.5);
  return fract(uDrift.y * (crossings / 4096.0)) * span;
}
`;
