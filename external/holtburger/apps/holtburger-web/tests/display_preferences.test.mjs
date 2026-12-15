import assert from "node:assert/strict";
import test from "node:test";
import {
  displayPreferences,
  readDisplayPreferences,
  resizeSceneTargets,
  resolutionSession,
} from "../scene3d/display_preferences.js";

const automatic = { autoResolution: true, renderScale: 1, textureWarmup: "auto" };
const fixed = { ...automatic, autoResolution: false };
test("old HUD edits leave resolution automatic and keep non-default scales fixed", () => {
  assert.deepEqual(displayPreferences(), automatic);
  assert.deepEqual(displayPreferences({ renderScale: 1, chatFade: true }), automatic);
  assert.deepEqual(displayPreferences({ renderScale: "0.75" }), { ...fixed, renderScale: 0.75 });
  assert.deepEqual(displayPreferences(fixed), fixed);
  assert.deepEqual(displayPreferences({ ...automatic, renderScale: 0.8 }), {
    ...automatic,
    renderScale: 0.8,
  });
  for (const renderScale of [null, NaN, -1, 0, 2.001, ".8junk", true, [0.5]]) {
    assert.deepEqual(displayPreferences({ renderScale, textureWarmup: "junk" }), automatic);
  }
});

test("launch overrides are local to this session, even with blocked storage", () => {
  const prefs = { ...automatic, textureWarmup: "off" };
  assert.deepEqual(displayPreferences(prefs, "?renderScale=0.6&textureWarmup=on"), {
    ...fixed,
    renderScale: 0.6,
    textureWarmup: "on",
  });
  assert.deepEqual(displayPreferences(prefs, "?renderScale=1x"), prefs);
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key) => (key === "holtburger_graphics_v1" ? JSON.stringify({ extras: prefs }) : null),
      },
    });
    assert.deepEqual(readDisplayPreferences(), prefs);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw Error("blocked");
      },
    });
    assert.deepEqual(readDisplayPreferences(), automatic);
    assert.deepEqual(readDisplayPreferences("?renderScale=1"), fixed);
  } finally {
    if (old) Object.defineProperty(globalThis, "localStorage", old);
    else delete globalThis.localStorage;
  }
});

function trial(enabled = true, fail = false) {
  const state = { scale: 1, changes: [], frames: 0, starts: 0, stops: 0, deletes: 0, live: null };
  const session = resolutionSession({
    enabled,
    readScale: () => state.scale,
    initialScale: () => 0.67,
    applyScale: (n) => {
      state.scale = n;
      state.changes.push(n);
    },
    create: () => ({
      controller: {
        start() {
          state.starts++;
          if (fail) throw Error("no frame loop");
        },
        stop() {
          state.stops++;
        },
      },
      probe: {
        frameEnd() {
          state.frames++;
        },
        dispose() {
          state.deletes++;
        },
      },
    }),
    onController: (c) => {
      state.live = c;
    },
  });
  return { state, session };
}

test("automatic previews never double-start, fixed 100% frees its fence and Cancel restores the adapted scale", () => {
  const { state, session } = trial();
  session.set(automatic);
  assert.ok(session.active);
  const original = state.live;
  assert.ok(original);
  state.scale = 0.52; // GPU feedback
  session.set(automatic); // unrelated Cancel
  assert.equal(state.live, original);
  session.frameEnd();
  session.set(fixed);
  assert.equal(state.live, null);
  assert.equal(session.active, false);
  assert.equal(state.scale, 1);
  session.frameEnd();
  session.set({ ...fixed, renderScale: 0.9 });
  assert.deepEqual([state.starts, state.stops, state.deletes, state.frames], [1, 1, 1, 1]);
  session.set(automatic);
  session.frameEnd();
  assert.notEqual(state.live, original);
  assert.deepEqual(state.changes, [0.67, 1, 0.9, 0.52]);
  session.dispose();
  session.dispose();
  session.frameEnd();
  assert.deepEqual([state.starts, state.stops, state.deletes, state.frames], [2, 2, 2, 2]);
});

test("a fixed launch can opt into automatic, disabled loops and failed starts leave no probes", () => {
  for (const [enabled, fail] of [
    [true, false],
    [false, false],
    [true, true],
  ]) {
    const { state, session } = trial(enabled, fail);
    session.set(fixed);
    assert.equal(state.starts, 0);
    session.set(automatic);
    assert.equal(state.scale, 0.67);
    assert.equal(session.active, enabled && !fail);
    assert.equal(state.starts, Number(enabled));
    session.dispose();
    assert.equal(state.starts, state.deletes);
  }
});

test("fixed resolution restores the cloud setting, including on descent from a Hellcat flight", async () => {
  const { AdaptiveRenderScaleController } = await import("../scene3d/adaptive_render_scale.js");
  const old = globalThis.window,
    raf = globalThis.requestAnimationFrame;
  const effect = { resolutionScale: 0.93 };
  const volume = { effect };
  const c = new AdaptiveRenderScaleController({ getScale: () => 0.64, applyScale() {} });
  try {
    globalThis.window = { location: { search: "" }, liveScene3d: { cloudOverlay: { volume } } };
    globalThis.requestAnimationFrame = () => 28;
    c.start();
    assert.equal(effect.resolutionScale, 0.75);
    c.stop();
    assert.equal(effect.resolutionScale, 0.93);
    c.start();
    volume._hbFull = true;
    volume._hbBaseRes = effect.resolutionScale;
    effect.resolutionScale = 0.5;
    c._syncCloudResolutionScale(0.85);
    assert.equal(volume._hbBaseRes, 0.75);
    c._syncCloudResolutionScale(0.9);
    assert.equal(volume._hbBaseRes, 0.93);
    assert.equal(effect.resolutionScale, 0.5);
    c._syncCloudResolutionScale(0.6);
    assert.equal(volume._hbBaseRes, 0.75);
    c.stop();
    assert.equal(effect.resolutionScale, 0.5);
    assert.equal(volume._hbBaseRes, 0.93);
    volume._hbFull = false;
    effect.resolutionScale = volume._hbBaseRes;
    window.location.search = "?cloudResScale=0.93";
    c.start();
    assert.equal(effect.resolutionScale, 0.93);
    c.stop();
    window.location.search = "";
    c.start();
    effect.resolutionScale = 0.66;
    c.stop();
    assert.equal(effect.resolutionScale, 0.66);
    effect.resolutionScale = 1;
    c.start();
    volume.effect = { resolutionScale: 0.75 };
    c.stop();
    assert.equal(volume.effect.resolutionScale, 0.75);
  } finally {
    if (old === undefined) delete globalThis.window;
    else globalThis.window = old;
    if (raf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = raf;
  }
});

test("clouds sample the new depth texture after a scale or viewport change", () => {
  const log = [];
  let depth = null;
  const pipeline = {
    setSize(w, h) { log.push(["depth", w, h]); depth = {}; },
    getSceneDepthTexture() { return depth; },
  };
  const scene = {
    cloudOverlay: {
      setSceneDepthTexture(d) { assert.equal(d, depth); log.push(["bind", d]); },
      setSize(w, h) { log.push(["clouds", w, h]); },
    },
    underwaterSubmersion: { setSize(w, h) { log.push(["water", w, h]); } },
  };
  resizeSceneTargets(scene, pipeline, 1920, 1080);
  assert.deepEqual(log, [["depth", 1920, 1080], ["bind", depth], ["clouds", 1920, 1080]]);
  const old = depth;
  resizeSceneTargets(scene, pipeline, 1920, 1080);
  assert.notEqual(depth, old);
  assert.equal(log[4][1], depth);
  resizeSceneTargets(scene, null, 1280, 720);
  assert.deepEqual(log.slice(-2), [["clouds", 1280, 720], ["water", 1280, 720]]);
});
