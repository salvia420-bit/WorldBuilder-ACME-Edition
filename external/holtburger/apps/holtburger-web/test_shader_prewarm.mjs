// test_shader_prewarm.mjs (2026-08-01) — `?shaderPrewarm` / `?linkProbe`.
//
// The claim under test (shader_prewarm.js): three keys shader-program
// variants on the render target bound AT COMPILE TIME (null → tone-mapped
// sRGB canvas variant; non-null → the composer-path variant the world
// actually renders with). With `?shaderPrewarm=on`, every warm site must
// compile WITH the 1×1 HalfFloat warm target bound and restore the previous
// target on every exit path; with the flag absent (or any value but the
// exact string "on") behaviour must be byte-identical legacy.
//
//   PART 1 — flag readers are exact-match opt-ins ("on" only; "1" ≠ on)
//   PART 2 — withWarmTarget bind/restore semantics (mock renderer)
//   PART 3 — guardedCompileAsync compiles while the warm target is bound
//   PART 4 — link probe bucketing (LINK_STATUS vs COMPLETION_STATUS_KHR)
//   PART 5 — wiring + docs source-text checks
//   PART 6 — match the late particle and glow program variants
//
// Runs under plain node (no GPU): `node test_shader_prewarm.mjs`.

import { fileURLToPath } from "node:url";
import { dirname, join as joinPath } from "node:path";
import { readFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(name, ok) {
  if (ok) {
    passed += 1;
    console.log(`  PASS ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}`);
  }
}

// Flags are read once at module load from globalThis.location, so each arm
// re-imports the module with a cache-busting query (the world_stream.mjs
// test pattern).

// ── PART 1: exact-match opt-in ──────────────────────────────────────────────
globalThis.location = { search: "?shaderPrewarm=1&linkProbe=true" };
{
  const m = await import("./scene3d/shader_prewarm.js?arm=notOn");
  // DEFAULT FLIPPED 2026-08-06: shaderPrewarm is default-ON, `=off` escapes, and
  // a typo keeps the default (a mistyped flag must not cost a 2 s stall in
  // silence). `=1` is not an off-form, so it resolves ON.
  check("PART1: shaderPrewarm=1 resolves ON (typo keeps the default)", m.SHADER_PREWARM_ON === true);
  check("PART1: linkProbe=true is NOT on (exact-match idiom)", m.LINK_PROBE_ON === false);
}
// The shipped default, and every off-form spelling, pinned explicitly.
globalThis.location = { search: "" };
{
  const m = await import("./scene3d/shader_prewarm.js?arm=absent");
  check("PART1: flag ABSENT resolves ON (DEFAULT-ON 2026-08-06)", m.SHADER_PREWARM_ON === true);
}
for (const [q, want] of [["off", false], ["0", false], ["false", false], ["no", false], ["on", true], ["wat", true]]) {
  globalThis.location = { search: `?shaderPrewarm=${q}` };
  const m = await import(`./scene3d/shader_prewarm.js?arm=sp_${q}`);
  check(`PART1: ?shaderPrewarm=${q} -> ${want ? "ON" : "OFF"}`, m.SHADER_PREWARM_ON === want);
}

// ── PART 2 (off half): the ESCAPE → passthrough, no target churn ───────────
// Was "flag absent"; absent is now ON, so the off-half is driven by ?=off.
globalThis.location = { search: "?shaderPrewarm=off" };
{
  const m = await import("./scene3d/shader_prewarm.js?arm=off");
  check("PART2: ?shaderPrewarm=off resolves OFF (the escape)", m.SHADER_PREWARM_ON === false);
  const calls = [];
  const renderer = {
    getRenderTarget: () => null,
    setRenderTarget: (t) => calls.push(t),
  };
  const out = m.withWarmTarget(renderer, () => "ret");
  check("PART2: OFF — fn return value propagated", out === "ret");
  check("PART2: OFF — setRenderTarget never called", calls.length === 0);
  check("PART2: OFF — installLinkProbe returns null", m.installLinkProbe({ getContext: () => ({ getProgramParameter() {} }) }) === null);
}

// ── PART 2/3/4 (on arm) ────────────────────────────────────────────────────
globalThis.location = { search: "?shaderPrewarm=on&linkProbe=on" };
const sp = await import("./scene3d/shader_prewarm.js");
const bp = await import("./scene3d/bake_prewarm.js");
check("PART2: shaderPrewarm=on resolves ON", sp.SHADER_PREWARM_ON === true);

function mockRenderer() {
  const state = { current: null, calls: [] };
  return {
    state,
    getRenderTarget: () => state.current,
    setRenderTarget(t) {
      state.calls.push(t);
      state.current = t;
    },
  };
}

{
  const r = mockRenderer();
  let seenDuring = "unset";
  const out = sp.withWarmTarget(r, () => {
    seenDuring = r.state.current;
    return 42;
  });
  check("PART2: ON — fn return value propagated", out === 42);
  check(
    "PART2: ON — warm target bound during fn (1×1 named RT)",
    !!seenDuring && seenDuring.texture?.name === "shader-prewarm-warm-target"
  );
  check("PART2: ON — previous target restored after fn", r.state.current === null);
  check("PART2: ON — exactly bind + restore, no extra churn", r.state.calls.length === 2);

  // Same shared target across calls (programs must land in one variant, and
  // the RT must never be disposed while its programs live).
  let second = null;
  sp.withWarmTarget(r, () => {
    second = r.state.current;
  });
  check("PART2: ON — warm target is a shared singleton", second === seenDuring);

  // Throw path: error propagates, target still restored.
  let threw = false;
  try {
    sp.withWarmTarget(r, () => {
      throw new Error("boom");
    });
  } catch (e) {
    threw = e.message === "boom";
  }
  check("PART2: ON — fn throw propagates", threw);
  check("PART2: ON — target restored on the throw path", r.state.current === null);

  // Unusable renderer → plain passthrough, no crash.
  check("PART2: ON — null renderer falls through to fn()", sp.withWarmTarget(null, () => "ok") === "ok");
}

{
  // PART 3: guardedCompileAsync must run renderer.compile UNDER the warm
  // target (the actual wiring the flag exists for).
  const r = mockRenderer();
  let compiledUnder = "unset";
  r.compile = () => {
    compiledUnder = r.state.current;
    return new Set(); // no materials → resolves immediately
  };
  await bp.guardedCompileAsync(r, {}, {}, {});
  check(
    "PART3: guardedCompileAsync compiles with the warm target bound",
    !!compiledUnder && compiledUnder.texture?.name === "shader-prewarm-warm-target"
  );
  check("PART3: guardedCompileAsync restores the previous target", r.state.current === null);

  // Ready-poll still works with a material that reports ready.
  const mat = {};
  const r2 = mockRenderer();
  r2.compile = () => new Set([mat]);
  r2.properties = { get: () => ({ currentProgram: { isReady: () => true } }) };
  let resolved = false;
  await bp.guardedCompileAsync(r2, {}, {}, {}).then(() => {
    resolved = true;
  });
  check("PART3: ready-poll resolves for a linked program", resolved);

  // Mid-poll disposal (properties.has / delete): tick 1 not ready, disposed before tick 2.
  // Must resolve cleanly and never call properties.get(mat) after deletion (avoids WeakMap `{}` re-insertion).
  {
    const matA = { id: "disposed-has" };
    const map = new Map([[matA, { currentProgram: { isReady: () => { map.delete(matA); return false; } } }]]);
    let getCallsAfterDelete = 0;
    const rA = mockRenderer();
    rA.compile = () => new Set([matA]);
    rA.properties = {
      has: (m) => map.has(m),
      get: (m) => {
        if (!map.has(m)) {
          getCallsAfterDelete += 1;
          map.set(m, {});
        }
        return map.get(m);
      },
    };
    let resolvedA = false;
    await bp.guardedCompileAsync(rA, {}, {}, {}).then(() => {
      resolvedA = true;
    });
    check("PART3: disposed mid-poll (properties.has/delete) resolves without WeakMap re-insert", resolvedA && getCallsAfterDelete === 0);
  }

  // Mid-poll disposal (mock without .has): properties.get(mat).currentProgram becomes undefined on tick 2.
  {
    const matB = { id: "disposed-undef" };
    let tickB = 0;
    const rB = mockRenderer();
    rB.compile = () => new Set([matB]);
    rB.properties = {
      get: () => {
        tickB += 1;
        if (tickB === 1) return { currentProgram: { isReady: () => false } };
        return { currentProgram: undefined };
      },
    };
    let resolvedB = false;
    await bp.guardedCompileAsync(rB, {}, {}, {}).then(() => {
      resolvedB = true;
    });
    check("PART3: disposed mid-poll (currentProgram undefined on tick 2) resolves cleanly", resolvedB && tickB === 2);
  }

  // Mid-poll disposal: properties.get(mat) throws on tick 2.
  {
    const matC = { id: "disposed-throw" };
    let tickC = 0;
    const rC = mockRenderer();
    rC.compile = () => new Set([matC]);
    rC.properties = {
      get: () => {
        tickC += 1;
        if (tickC === 1) return { currentProgram: { isReady: () => false } };
        throw new TypeError("disposed material");
      },
    };
    let resolvedC = false;
    await bp.guardedCompileAsync(rC, {}, {}, {}).then(() => {
      resolvedC = true;
    });
    check("PART3: disposed mid-poll (properties.get throws on tick 2) resolves cleanly", resolvedC && tickC === 2);
  }
}

{
  // PART 4: link probe bucketing on a fake GL context.
  const LINK_STATUS = 0x8b82;
  const COMPLETION = 0x91b1;
  const gl = {
    LINK_STATUS,
    getExtension: (n) => (n === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: COMPLETION } : null),
    linkProgram() {},
    getProgramParameter() {
      return true;
    },
  };
  const renderer = { getContext: () => gl };
  const probe = sp.installLinkProbe(renderer);
  check("PART4: probe installs with linkProbe=on", !!probe);
  gl.linkProgram({});
  gl.linkProgram({});
  gl.getProgramParameter({}, LINK_STATUS);
  gl.getProgramParameter({}, COMPLETION);
  gl.getProgramParameter({}, COMPLETION);
  gl.getProgramParameter({}, 0x1234);
  const s = probe.stats;
  check("PART4: linkProgram calls counted", s.linkProgramCalls === 2);
  check("PART4: LINK_STATUS reads bucketed", s.linkStatus.calls === 1);
  check("PART4: COMPLETION_STATUS_KHR reads bucketed", s.completion.calls === 2);
  check("PART4: other pnames bucketed", s.other.calls === 1);
  check("PART4: wrapped getProgramParameter preserves return", gl.getProgramParameter({}, LINK_STATUS) === true);
  check("PART4: summary() reports all buckets", /linkProgram=2 .*LINK_STATUS 2 reads.*COMPLETION_STATUS_KHR 2 reads/.test(probe.summary()));
  probe.reset();
  check("PART4: reset() zeroes stats", probe.stats.linkProgramCalls === 0 && probe.stats.linkStatus.calls === 0);
  check("PART4: install is idempotent per context", sp.installLinkProbe(renderer) === probe);
}

// ── PART 5: wiring + docs ──────────────────────────────────────────────────
{
  const indexJs = readFileSync(joinPath(__dirname, "scene3d", "index.js"), "utf8");
  check(
    "PART5: index.js doCompile routes through withWarmTarget",
    indexJs.includes("withWarmTarget(renderer, () => renderer.compile(scene, camera))")
  );
  check(
    "PART5: index.js doCompile uses guardedCompileAsync with no raw renderer.compileAsync(",
    indexJs.includes("guardedCompileAsync(renderer, scene, camera)") && !/\brenderer\.compileAsync\s*\(/.test(indexJs)
  );
  check("PART5: index.js installs the link probe after renderer creation", indexJs.includes("installLinkProbe(renderer)"));

  const cloudVolJs = readFileSync(joinPath(__dirname, "scene3d", "cloud_volume.js"), "utf8");
  check(
    "PART5: cloud_volume.js uses guardedCompileAsync with no raw r.compileAsync(",
    /guardedCompileAsync\(r,\s*mesh/.test(cloudVolJs) && !/\br\.compileAsync\s*\(/.test(cloudVolJs)
  );

  const farForestJs = readFileSync(joinPath(__dirname, "scene3d", "far_forest.js"), "utf8");
  check(
    "PART5: far_forest.js uses guardedCompileAsync with no raw r.compileAsync(",
    /guardedCompileAsync\(r,\s*mesh,\s*cam,\s*scene\)/.test(farForestJs)
      && !/\br\.compileAsync(?:\?\.)?\s*\(/.test(farForestJs)
  );

  const bpSrc = readFileSync(joinPath(__dirname, "scene3d", "bake_prewarm.js"), "utf8");
  check(
    "PART5: guardedCompileAsync routes through withWarmTarget",
    /materials = withWarmTarget\(renderer, \(\) => renderer\.compile\(object, camera, targetScene\)\)/.test(bpSrc)
  );

  const urlFlags = readFileSync(joinPath(__dirname, "docs", "url-flags.md"), "utf8");
  check("PART5: docs/url-flags.md documents shaderPrewarm", urlFlags.includes("`shaderPrewarm`"));
  check("PART5: docs/url-flags.md documents linkProbe", urlFlags.includes("`linkProbe`"));
}

{
  const THREE = await import("three");
  const fx = await import("./scene3d/play_effect_burst_fx.js");
  const { prepareShowcaseMaterials, fxShowcaseStats } = await import("./scene3d/vfx/fx_showcase.js");
  const { setFxTier2Flag } = await import("./scene3d/vfx/fx_tier2.js");
  const timeout = globalThis.setTimeout;
  try {
    for (const mode of ["late", "noFog", "world", "flat", "low"]) {
      const arm = await import(`./scene3d/bake_prewarm.js?case=${mode}`);
      const renderer = mockRenderer(), scene = new THREE.Scene(), camera = new THREE.Camera();
      if (mode !== "noFog") scene.fog = new THREE.Fog(0xffffff, 10, 100);
      scene.add(new THREE.DirectionalLight());
      const host = { renderer, scene, camera, atmospherePipeline: {
        particlesOverCloudsPass: mode === "world" ? null : {},
        fxGlow: mode === "world" ? null : {},
      } };
      const enabled = mode !== "low";
      fx.setBurstFxFlag(mode !== "flat" && enabled);
      setFxTier2Flag("fxShowcase", enabled);
      const calls = [], pieces = [];
      renderer.compileAsync = async () => {};
      renderer.compile = (group, cam, target) => {
        const bursts = group.children.filter(m => m.material?.userData.__burstFx);
        if (bursts.length) calls.push({ target, bursts });
        for (const m of group.children) {
          if (m.material?.name.startsWith("fx-showcase")) pieces.push({ target, mesh: m });
        }
        return new Set();
      };
      // Dispatch the login warm, leaving unrelated blood pool retry timers idle.
      globalThis.setTimeout = (cb, ms) => { if (ms === 0) queueMicrotask(cb); return 1; };
      arm.scheduleArchetypeWarm(host, 0);
      await new Promise(setImmediate);
      const parked = host._archetypeWarmGroup?.children || [];
      check(`PART6: ${mode} compiles and retains the right number of burst proxies`,
        calls.length === (mode === "late" ? 2 : mode === "flat" || !enabled ? 0 : 1) &&
        parked.length > 0 && calls.every(c => c.bursts.length === 3 && c.bursts.every((mesh, i) =>
          parked.includes(mesh) && mesh.material.userData.__burstFx.shape === i)));
      const shared = prepareShowcaseMaterials();
      check(`PART6: ${mode} warms only the enabled showcase passes without creating a live effect`,
        pieces.length === (!enabled ? 0 : mode === "world" ? 1 : 2) &&
        !!shared === enabled && fxShowcaseStats().drawn === 0 &&
        pieces.every(({ target, mesh }, i) => mesh.geometry === shared.geometry &&
          mesh.material === (i ? shared.glow : shared.world) &&
          target.fog === (i ? null : scene.fog) && !scene.children.includes(mesh)));
      if (mode === "late") {
        check("PART6: late burst uses world fog, glow does not, neither target has lights",
          calls[0]?.target.fog === scene.fog && calls[1]?.target.fog === null &&
          calls.every(c => c.target.children.length === 0));
      }
      if (mode === "world") check("PART6: unsplit opaque scene retains its lights", calls[0]?.target === scene);
    }
  } finally {
    fx.setBurstFxFlag(null);
    setFxTier2Flag("fxShowcase", null);
    globalThis.setTimeout = timeout;
  }
}

console.log("");
console.log(`shader_prewarm: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
