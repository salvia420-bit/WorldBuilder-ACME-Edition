import { Color } from "three";
// Failure after the import, during pre-init or after a real scene frame.
import assert from "node:assert/strict";
import { createSkyFallback, observeSkyStartup, renderFallbackSky, matchFallbackFog, sceneExposure } from "../scene3d/sky_startup.js";

for (const nullRender of [false, true]) {
  for (const early of [false, true]) {
    const signals = [];
    const guard = createSkyFallback((stage) => signals.push(stage), nullRender);
    guard.presented();
    assert.equal(guard.pending, false);
    if (early) guard.failed("module");
    guard.presented();
    assert.deepEqual(signals, []);
    guard.initialized();
    if (!early) {
      guard.presented();
      assert.deepEqual(signals, []);
      guard.failed("tables");
    }
    guard.failed("later");
    assert.equal(guard.pending, !nullRender);
    assert.equal(signals.length, nullRender ? 1 : 0);
    guard.presented();
    guard.initialized();
    guard.failed("duplicate");
    guard.presented();
    assert.deepEqual(signals, [early ? "module" : "tables"]);
    assert.equal(guard.pending, false);
  }
}

const error = new Error("sky test");
const missing = Promise.reject(error);
observeSkyStartup(missing);
const failed = Promise.reject(error);
const runtime = Promise.resolve({ whenReady: () => failed });
observeSkyStartup(runtime);
observeSkyStartup(Promise.resolve(null));
// init3D may start much later. The original promises still report their
// errors without unhandled rejections in the meantime.
await new Promise((resolve) => setTimeout(resolve, 5));
await assert.rejects(missing, (e) => e === error);
await assert.rejects((await runtime).whenReady(), (e) => e === error);
assert.equal(sceneExposure(""), 5);
assert.equal(sceneExposure("?exposure="), 5);
assert.equal(sceneExposure("?exposure=NaN", 3), 3);
assert.equal(sceneExposure("?exposure=3.2"), 3.2);
assert.equal(sceneExposure("?exposure=-1"), 0.1);
assert.equal(sceneExposure("?exposure=100"), 20);
const tint = new Color();
const samples = [];
const dome = {
  skyScene: { background: null },
  renderSkyPass(renderer, camera, dt) {
    samples.push(this.skyScene.background.clone());
    if (dt === 0) throw new Error("fixture");
  },
};
renderFallbackSky(dome, null, null, 0.1, { dirBright: 0.8, fogColorArgb: 0xffc3c8dc }, tint);
assert.equal(dome.skyScene.background, null);
renderFallbackSky(dome, null, null, 0.1, { dirBright: 0 }, tint);
assert.ok(samples[0].r > samples[1].r && samples[1].b > samples[1].r);
assert.throws(() => renderFallbackSky(dome, null, null, 0, null, tint));
assert.equal(dome.skyScene.background, null);
const owned = new Color(0x223344);
dome.skyScene.background = owned;
renderFallbackSky(dome, null, null, 0.1, null, tint);
assert.equal(dome.skyScene.background, owned);
assert.ok(samples.at(-1).equals(owned));
const authored = new Color(0xf0f0f0);
const fog = { color: authored };
assert.equal(matchFallbackFog(fog, dome, tint), null);
assert.equal(fog.color, authored);
dome.skyScene.background = null;
assert.equal(matchFallbackFog(null, dome, tint), null);
assert.equal(matchFallbackFog(fog, null, tint), null);
fog.__environDay = {};
assert.equal(matchFallbackFog(fog, dome, tint), null);
assert.equal(fog.color, authored);
fog.__environDay = null;
const saved = matchFallbackFog(fog, dome, tint);
assert.equal(saved, authored);
assert.equal(fog.color, tint);
fog.color = saved;
assert.equal(fog.color.getHex(), 0xf0f0f0);
console.log("sky_startup passed");
