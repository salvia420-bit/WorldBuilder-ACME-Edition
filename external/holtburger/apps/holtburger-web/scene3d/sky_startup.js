// Both the dynamic import and the atmosphere lookup tables start before
// init3D can subscribe. Attach a rejection handler now. The original
// promises retain their errors for the normal init3D warning and fallback.
export function observeSkyStartup(runtimePromise) {
  runtimePromise.then((runtime) => runtime?.whenReady()).catch(() => {});
}

// A missing sky must not leave audio, textures or auto-login waiting for
// the composer forever. Wait for the rest of scene setup and a successful
// frame after the failure. Protocol-only clients have no frame to present.
export function createSkyFallback(ready, nullRender = false) {
  let reason = null;
  let initialized = false;
  let done = false;

  function complete() {
    if (!initialized || !reason || done) return;
    done = true;
    ready(reason);
  }

  return {
    failed(stage) {
      reason ??= stage;
      if (nullRender) complete();
    },
    initialized() {
      initialized = true;
      if (nullRender) complete();
    },
    presented: complete,
    get pending() { return reason !== null && !done; },
  };
}

// Share the exposure control between the normal composer and the simpler
// fullscreen presentation used after a sky failure.
export function sceneExposure(search, fallback = 5) {
  const raw = new URLSearchParams(search || "").get("exposure");
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(20, Math.max(0.1, value)) : fallback;
}

// Keep the horizon near the landscape fog colour when physical sky
// rendering is unavailable. Use the retail sun brightness to dim the
// backdrop at dusk. The sky pass owns the indoor and portal gates.
export function renderFallbackSky(dome, renderer, camera, dt, state, tint) {
  const sky = dome.skyScene;
  if (!sky || sky.background != null) return dome.renderSkyPass(renderer, camera, dt);

  const sun = state?.dirBright;
  const day = Number.isFinite(sun) ? Math.min(1, Math.max(0, sun * 2)) : 1;
  const fog = (state?.fogColorArgb ?? 0) & 0xffffff;
  // The display pass will apply exposure. A little blue remains at night.
  tint.setHex(fog || 0xc3c8dc).multiplyScalar(0.24 * day);
  tint.r += 0.003;
  tint.g += 0.005;
  tint.b += 0.011;
  sky.background = tint;
  try {
    return dome.renderSkyPass(renderer, camera, dt);
  } finally {
    sky.background = null;
  }
}

// During the direct world draw, fog and background must reach the same
// radiance before exposure. Respect custom skies and AdminEnvirons colours.
// The caller restores the authored colour in the frame's finally block.
export function matchFallbackFog(fog, dome, tint) {
  if (!fog?.color || fog.__environDay || !dome?.skyScene || dome.skyScene.background != null) {
    return null;
  }
  const original = fog.color;
  fog.color = tint;
  return original;
}
