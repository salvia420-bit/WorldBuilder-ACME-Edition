// node tests/flight_horizon.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { PerspectiveCamera, Vector3 } from "three";
import {
  flightHorizonEnabled, installFlightAir, installFlightSky, syncFlightHorizon,
} from "../scene3d/flight_horizon.js";
import { LAYER_HAZE_EFFECT_FRAG, LAYER_HAZE_FRAG } from "../scene3d/layered_haze.js";

assert.equal(flightHorizonEnabled(""), true);
for (const off of ["off", "false", "0", "NO"]) assert.equal(flightHorizonEnabled("?flightHorizon=" + off), false);

const camera = new PerspectiveCamera(54, 16 / 9, 0.1, 56953);
const band = new Vector3();
const fog = { far: 32000, w: 1 };
const sync = f => syncFlightHorizon(band, camera, f).toArray();
const expected = sync(fog);
assert.ok(expected[0] > fog.far / 2 && expected[0] < fog.far);
assert.ok(expected[1] > fog.far && expected[1] < camera.far);
camera.far *= 1.5;
assert.deepEqual(sync(fog), expected, "far plane step has no effect on visible range");
assert.equal(sync({ ...fog, w: 0.35 })[2], 0.35);
assert.deepEqual(sync(null), [0, 0, 0], "no flight override on foot or in a dungeon");
assert.deepEqual(sync({ ...fog, far: NaN }), [0, 0, 0]);
assert.deepEqual(sync({ ...fog, w: 0 }), [0, 0, 0]);

camera.far = 56953;
const d = 56500;
const raw = Math.fround(camera.near * (camera.far / d - 1) / (camera.far - camera.near));
assert.ok(raw > 0 && Math.fround(1 - raw) === 1, "far terrain falsely labelled sky by subtraction");
assert.ok(camera.near * camera.far / (raw * (camera.far - camera.near) + camera.near) > sync(fog)[1]);

// Use the same takram sources the browser imports, including the local
// reversed-Z changes. Preserve the normal three and postprocessing loaders.
const index = new URL("../index.html", import.meta.url);
const html = readFileSync(index, "utf8");
const { imports } = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]);
const map = Object.fromEntries(Object.entries(imports)
  .filter(([id]) => id.startsWith("@takram/")).map(([id, path]) => [id, new URL(path, index).href]));
register("data:text/javascript," + encodeURIComponent(`
  const map = ${JSON.stringify(map)};
  export function resolve(name, context, next) {
    return map[name] ? { url: map[name], shortCircuit: true } : next(name, context);
  }
`));
const { SkyMaterial, AerialPerspectiveEffect } = await import("@takram/three-atmosphere");
const sky = new SkyMaterial();
const air = new AerialPerspectiveEffect(camera);
const before = sky.fragmentShader;
installFlightSky(sky);
assert.ok(sky.uniforms.hbFlightBand);
const installed = installFlightAir(air);
assert.equal(air.uniforms.get("hbFlightBand").value, installed);
assert.ok(installed.isVector3);
assert.equal(air.uniforms.get("hbAirOpacity"), air.blendMode.opacity);
const pinned = new AerialPerspectiveEffect(camera);
installFlightAir(pinned, "?aerialOpacity=0.6");
pinned.blendMode.opacity.value = 0.6;
assert.equal(pinned.uniforms.get("hbAirOpacity").value, 1, "explicit opacity pins still take effect");
pinned.dispose();
for (const k of [0.6, 1]) {
  for (const background of [0.02, 0.31]) {
    const skyL = 0.13;
    const target = skyL + (skyL - background) * ((1 - k) / k);
    assert.ok(Math.abs(k * target + (1 - k) * background - skyL) < 1e-6);
  }
}
assert.match(sky.fragmentShader, /hbFlightSky\(\s*cameraPosition,[\s\S]*?transmittance\s*\)/);
assert.match(sky.fragmentShader, /GetSkyRadiance\(eye, otherRay, shadow, sun, unused\)/);
const celestial = "  // Rendering celestial objects";
assert.ok(before.includes(celestial));
assert.equal(sky.fragmentShader.split(celestial)[1], before.split(celestial)[1]);
assert.match(air.fragmentShader, /outputColor\.rgb = hbDistantAir\(outputColor.rgb, inputColor.rgb, rayDirection, cameraFar\)/);
assert.match(air.fragmentShader, /raw \* \(cameraFar - cameraNear\)/);
assert.ok(air.fragmentShader.indexOf("radiance = hbDistantAir") < air.fragmentShader.lastIndexOf("overlay.rgb"));
for (const shader of [LAYER_HAZE_FRAG, LAYER_HAZE_EFFECT_FRAG]) {
  assert.match(shader, /smoothstep\(0\.60 \* endM, endM, w\)/);
}
const original = [sky.fragmentShader, air.fragmentShader];
installFlightSky(sky);
installFlightAir(air);
assert.deepEqual([sky.fragmentShader, air.fragmentShader], original, "no duplicate patch");
const unsupported = { fragmentShader: "void main() {}" };
assert.equal(installFlightAir(unsupported), null);
installFlightSky(unsupported);
assert.deepEqual(unsupported, { fragmentShader: "void main() {}" });
sky.dispose();
air.dispose();
console.log("PASS flight horizon, sky transmittance, raw depth and haze");
