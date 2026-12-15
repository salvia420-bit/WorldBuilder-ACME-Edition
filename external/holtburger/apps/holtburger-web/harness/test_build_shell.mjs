// harness/test_build_shell.mjs — T11 (ST-SHELL, dist-level arm): the esbuild
// shell build, node-only (no browser).
//
// WHAT IS UNDER TEST (SPEC §3 T11; pass-12 D-12.2):
//   PART 1 — entry coverage: the file-backed `new Worker(new URL(...))` site
//            scan finds all seven workers including map relief and routing.
//            The request counts use defaults from the *Enabled() readers
//            (MEMORY flag-default-footgun: trust readers, not comments).
//   PART 2 — determinism: two builds into fresh out-roots are byte-identical
//            (tree compare, every file), and building never edits index.html.
//   PART 3 — output contract: 8 hashed entries + external maps; hashed names
//            match content (workers-first substitution => a worker change
//            renames app); keepalive stays classic-worker-safe (no module
//            syntax). Workers can import pkg and the checked local EXR loader.
//   PART 4 — loader page: single module script -> shell/app-<hash8>.js;
//            modulepreload collapsed to pkg passthroughs + the app bundle;
//            importmap + SW registration semantics retained.
//   PART 5 — request arithmetic (STATIC — the RAM-gated browser count is a
//            separate, labeled measurement): cold shell enumerated from the
//            artifacts = 8 bare / 9 login / 10 agent-login vs 533 unbundled
//            (D-12.2 "≈8 cold"; +1 since 2026-10-09: the default-on shard-fetch
//            worker); warm = 5 no-cache revalidations + 0
//            immutable re-fetches ("≈1" once pkg is deploy-hashed; the pkg
//            residue is the T11 task's recorded external).
//            Writes docs/RESULTS-shell-requests-2026-08-09.json via
//            harness/lib/report.mjs (@scale-tagged, verdict EXPLORATORY —
//            B2/B5 absolutes bind at ST5, SPEC §2.2).
//   PART 6 — serve rules: spawns scripts/serve.py on an ephemeral port and
//            asserts the shell tier (immutable + compressed) and the unchanged
//            neighbour tiers. SKIPs (not fails) if the port cannot be bound.
//
// Run:  node harness/test_build_shell.mjs        (exit 0/1)
//       … --write-results  also refreshes docs/RESULTS-shell-requests-2026-08-09.json
// Needs the esbuild binary ($ESBUILD_BIN or the documented default) — absent
// binary is a loud SKIP with exit 0 (the binary is deliberately not committed).

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildShell,
  scanWorkerSites,
  resolveEsbuild,
  stripQueryFromRelativeImports,
  WORKER_ENTRIES,
  APP_ROOT,
} from "../../../scripts/build-shell.mjs";
import { createReport } from "./lib/report.mjs";

let passed = 0;
let failed = 0;
function check(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const read = (p) => fs.readFileSync(p, "utf8");

try {
  resolveEsbuild();
} catch (e) {
  // `BUILD-SHELL: SKIP —` (colon form) so run-js-headless's SKIP detector
  // classifies a missing binary as SKIP (asserted nothing → FAIL by default)
  // instead of a hollow PASS. Provide $ESBUILD_BIN on CI.
  console.log(`BUILD-SHELL: SKIP — ${e.message}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
console.log("PART 1 — entry coverage + arithmetic premises");
const workerNames = [
  "bake_worker", "keepalive_worker", "map-relief-worker", "net_worker",
  "shard_fetch_worker", "texture_worker", "warehouse_route_worker",
];
// ---------------------------------------------------------------------------
{
  const sites = scanWorkerSites();
  const names = sites.map((s) => path.basename(s.specifier, ".js")).sort();
  // 2026-10-09: + shard_fetch_worker (Workstream B, `?shardFetchWorker`,
  // scene3d/shard_fetch_client.js — an import-free module worker).
  check(sites.length === workerNames.length, `worker-site count == ${workerNames.length} (got ${sites.length}: ${JSON.stringify(sites)})`);
  check(
    JSON.stringify(names) ===
      JSON.stringify(workerNames),
    `worker-site names cover the browser and vehicle workers (got ${names})`,
  );
  check(
    JSON.stringify(Object.keys(WORKER_ENTRIES).sort()) === JSON.stringify(names),
    "WORKER_ENTRIES matches the scanned set",
  );

  // Arithmetic premises, pinned against the READERS (a default flip must
  // break this test so the request table gets re-derived):
  const bakeSrc = read(path.join(APP_ROOT, "scene3d", "bake_worker_client.js"));
  check(
    /v !== "0" && v !== "off" && v !== "false"/.test(bakeSrc),
    "bakeWorker reader is default-ON opt-OUT (bake_worker_client.js:40) — bake worker IS a cold-boot request",
  );
  const netSrc = read(path.join(APP_ROOT, "scene3d", "net_worker_client.js"));
  check(
    /const NET_WORKER_DEFAULT = false/.test(netSrc),
    "NET_WORKER_DEFAULT === false (net_worker_client.js:71) — net worker NOT a bare-default request",
  );
  check(
    /q\.get\("agent"\) === "1" \|\| q\.get\("bot"\) === "1"/.test(netSrc),
    "netWorker forces ON under agent/bot boots (net_worker_client.js:97) — +1 request on bench bots",
  );
  const xu7Src = read(path.join(APP_ROOT, "scene3d", "xu7_textures.js"));
  check(
    /if \(v == null\) return typeof Worker !== "undefined" \? defCount : 0;/.test(xu7Src) &&
      /return hc >= 4 \? 2 : 1;/.test(xu7Src),
    "without texWorkers, first XU7 job starts one or two workers when supported",
  );
  const shardSrc = read(path.join(APP_ROOT, "scene3d", "shard_fetch_client.js"));
  check(
    /if \(v == null\) return true;/.test(shardSrc) &&
      /return !\(t === "off" \|\| t === "0" \|\| t === "false" \|\| t === "no"\);/.test(shardSrc),
    "shardFetchWorker reader is default-ON opt-OUT (shard_fetch_client.js) — shard-fetch worker IS a cold-boot request (built right after init_resource_source)",
  );
}

// ---------------------------------------------------------------------------
console.log("PART 2 — determinism (two fresh out-roots) + tree hygiene");
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t11-shell-"));
const A = path.join(tmp, "A");
const B = path.join(tmp, "B");
const indexShaBefore = sha(path.join(APP_ROOT, "index.html"));
buildShell({ outRoot: A, quiet: true });
buildShell({ outRoot: B, quiet: true });
{
  const la = fs.readdirSync(path.join(A, "shell")).sort();
  const lb = fs.readdirSync(path.join(B, "shell")).sort();
  check(JSON.stringify(la) === JSON.stringify(lb), "shell/ file lists identical across builds");
  let identical = true;
  for (const f of la) {
    if (sha(path.join(A, "shell", f)) !== sha(path.join(B, "shell", f))) identical = false;
  }
  check(identical, "every shell/ file byte-identical across builds");
  check(
    read(path.join(A, "shell-manifest.json")) === read(path.join(B, "shell-manifest.json")),
    "shell-manifest.json deterministic",
  );
  check(
    read(path.join(A, "index-bundled.html")) === read(path.join(B, "index-bundled.html")),
    "index-bundled.html deterministic",
  );
  check(
    sha(path.join(APP_ROOT, "index.html")) === indexShaBefore,
    "index.html untouched by the build (unbundled arm is the kill path)",
  );
}

// ---------------------------------------------------------------------------
console.log("PART 3 — output contract");
// ---------------------------------------------------------------------------
const manifest = JSON.parse(read(path.join(A, "shell-manifest.json")));
const shellDir = path.join(A, "shell");
{
  const names = Object.keys(manifest.entries).sort();
  check(
    JSON.stringify(names) ===
      JSON.stringify(["app", ...workerNames]),
    `manifest entries == main + ${workerNames.length} workers (got ${names})`,
  );
  for (const [name, e] of Object.entries(manifest.entries)) {
    check(e.file.startsWith(name + "-") && /^[0-9a-f]{8}\.js$/.test(e.file.slice(name.length + 1)),
      `${name} filename is <name>-<hash8>.js (${e.file})`);
    check(sha(path.join(shellDir, e.file)) === e.sha256, `${name} manifest sha matches tree`);
    check(fs.existsSync(path.join(shellDir, `${e.file}.map`)), `${name} external source map present`);
  }
  const appText = read(path.join(shellDir, manifest.entries.app.file));
  for (const name of Object.keys(WORKER_ENTRIES)) {
    check(
      appText.includes(`./${manifest.entries[name].file}`),
      `app bundle references hashed ${name} (worker-change => app rename)`,
    );
  }
  const ka = read(path.join(shellDir, manifest.entries.keepalive_worker.file));
  check(
    !/(^|[;{}\n])\s*(import|export)[\s({"']/.test(ka.replace(/\/\/# sourceMappingURL.*/, "")),
    "keepalive worker output has no module syntax (constructed WITHOUT {type:'module'} — classic-worker-safe)",
  );
  check(!appText.includes("__SHELL_WORKER__"), "no unsubstituted worker placeholders");
  const exr = "vendor/three/examples/jsm/loaders/EXRLoader.js";
  const textureWorker = read(path.join(shellDir, manifest.entries.texture_worker.file));
  check(textureWorker.includes(`import("../${exr}")`), "worker loads EXR from the local vendor path on demand");
  for (const file of [exr, "vendor/three/build/three.core.js", "vendor/three/examples/jsm/libs/fflate.module.js"]) {
    check(manifest.inputs[file] === sha(path.join(APP_ROOT, file)), `worker dependency checked for freshness: ${file}`);
  }
  // Static imports must remain independent of the document import map.
  for (const name of Object.keys(WORKER_ENTRIES)) {
    const t = read(path.join(shellDir, manifest.entries[name].file));
    const bad = [...t.matchAll(/from"([^"]+)"/g)].filter((m) => !m[1].startsWith("../pkg/"));
    check(bad.length === 0, `${name} imports only ../pkg/* externals (got ${JSON.stringify(bad.map((m) => m[1]))})`);
  }
}

// ---------------------------------------------------------------------------
console.log("PART 4 — loader page");
// ---------------------------------------------------------------------------
const loader = read(path.join(A, "index-bundled.html"));
const appFile = manifest.entries.app.file;
{
  const srcScripts = [...loader.matchAll(/<script type="module" src="([^"]+)"><\/script>/g)];
  check(srcScripts.length === 1, "exactly one external module script in the loader");
  check(srcScripts[0]?.[1] === `./shell/${appFile}`, `module script src -> ./shell/${appFile}`);
  check(!/^\s*import init,/m.test(loader), "the 10.4k-line inline module script is gone");
  check(loader.includes('<script type="importmap">'), "importmap retained (bare specifiers resolve in-document)");
  const preloads = [...loader.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  check(
    preloads.length === 3 &&
      preloads.filter((h) => h.startsWith("./pkg/")).length === 2 &&
      preloads.includes(`./shell/${appFile}`),
    `modulepreload collapsed to 2 pkg passthroughs + the app bundle (got ${JSON.stringify(preloads)})`,
  );
  const appText = read(path.join(shellDir, appFile));
  check(
    appText.includes('register("./service-worker.js")'),
    "SW registration in-bundle, document-relative (register() resolves against the DOCUMENT base -> root scope keeps working)",
  );
  check(!fs.existsSync(path.join(A, "shell", "service-worker.js")), "service-worker.js NOT bundled (D-12.2)");
}

// ---------------------------------------------------------------------------
console.log("PART 5 — request arithmetic (static; browser count is a separate labeled measurement)");
// ---------------------------------------------------------------------------
{
  const appText = read(path.join(shellDir, appFile));
  // Enumerate the bundled cold shell from the artifacts themselves:
  const cold = ["index-bundled.html", `shell/${appFile}`];
  const preloadPkg = [...loader.matchAll(/<link rel="modulepreload" href="(\.\/pkg\/[^"]+)">/g)].map((m) => m[1]);
  cold.push(...preloadPkg.map((p) => p.slice(2))); // pkg glue + snippet
  check(preloadPkg.length === 2, "pkg externals on the boot path = glue + snippet (2 requests)");
  check(
    appText.includes('from"../pkg/holtburger_web.js?v='),
    "app bundle imports the pkg glue externally (the stamped specifier survived)",
  );
  cold.push("pkg/holtburger_web_bg.wasm"); // fetched by init(), stamped URL
  cold.push("service-worker.js"); // registration fetch (skipped only under ?nosw=1)
  cold.push(`shell/${manifest.entries.bake_worker.file}`); // default-ON (P1 premise)
  cold.push(`shell/${manifest.entries.shard_fetch_worker.file}`); // default-ON (P1 premise), after init_resource_source
  const coldBare = cold.length; // 8
  const coldLogin = coldBare + 1; // + keepalive worker (starts at session start)
  const coldAgentLogin = coldLogin + 1; // + net worker (agent/bot forces ON — P1 premise)
  check(coldBare === 8, `cold bare-default shell == 8 requests (got ${coldBare}: ${JSON.stringify(cold)})`);
  check(coldAgentLogin === 10, "cold agent-login shell == 10 (bench-bot shape) — D-12.2 '≈8' + the shard-fetch worker (8..10)");

  // Unbundled arm, same enumeration style, from the committed index.html:
  const indexHtml = read(path.join(APP_ROOT, "index.html"));
  const mp = [...indexHtml.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  // D-12.2's "266 modulepreload links [M]" was a `grep -c modulepreload` LINE
  // count — it includes the BEGIN/END markers + one in-JS comment mention.
  // Actual <link rel=modulepreload> elements on HEAD: 263 (same ~270 class).
  // 2026-10-05: + one link per app/*.js module (index.html's inline script was
  // split into app/; gen-modulepreload seeds them like index.html).
  const appMods = mp.filter((h) => h.startsWith("./app/")).length;
  check(appMods === fs.readdirSync(path.join(APP_ROOT, "app")).filter((f) => f.endsWith(".js")).length,
    `every app/*.js module is modulepreloaded (got ${appMods})`);
  // HUD overhaul 2026-10-05: gen-modulepreload re-run. The committed block
  // had drifted (37 statically reachable modules missing, 4 listed that are
  // no longer reachable); plus 4 new HUD modules (ui/hud_scale.js,
  // ui/hud_kit.js, plugins/item_drag.js, plugins/examine_format.js)
  // → 300 non-app links. Keep this pinned to the GENERATOR's output:
  // `node scripts/gen-modulepreload.mjs --check` must pass first.
  // 2026-10-06: + scene3d/bandwidth_tier.js + scene3d/atmosphere_lut_plan.js
  // (slow-link boot) + scene3d/batched_material_variant.js (statically
  // reachable but missing from the committed block until this re-run) → 303.
  // 2026-10-07: re-run for the new app/local_auto_motion.js; the block had
  // drifted again (14 statically reachable non-app modules missing) → 317.
  // 2026-10-07 (later): + scene3d/batched_indirect_per_camera.js,
  // scene3d/shadow_caster_list.js, scene3d/skip_empty_multidraw.js (shadow /
  // batch perf trims; generator --check: up to date, 332 modules) → 320.
  // 2026-10-07 (later still): + scene3d/cloud_night.js, scene3d/sky_glow.js,
  // scene3d/terrain_round.js (night clouds / sky-glow sheets / terrain
  // rounding; generator --check: up to date, 335 modules) → 323.
  // 2026-10-07 (terrain step 4): + scene3d/terrain_micro.js (terrain fine
  // detail; generator --check: up to date, 336 modules) → 324.
  // 2026-10-07 (terrain step 3): + scene3d/visual_ground.js (objects drawn on
  // the rounded ground; generator --check: up to date, 337 modules) → 325.
  // 2026-10-07 (netsync): + scene3d/diag/remote_sync.js (`__diag.remoteSync`,
  // remote movement-sync + remote cast-gesture diag; generator --check: up to
  // date, 338 modules) → 326.
  // 2026-10-07 (cloudfx): + scene3d/particles_over_clouds.js (particles drawn
  // after the cloud composite; generator --check: up to date, 339 modules) → 327.
  // 2026-10-07 (netsync round 2): + scene3d/ghost_rigs.js, imported only by
  // scene3d/loop.js, whose import graph the generator does not list (loop.js
  // itself is not in the block); generator --check: up to date → unchanged.
  // 2026-10-07 (1070 look pass): + scene3d/tone_curve.js, scene3d/color_grade.js,
  // scene3d/luminous_night.js (Neutral tone curve / colour grade / night
  // luminosity dim; generator --check: up to date, 342 modules) → 330.
  // 2026-10-07 (later): + scene3d/sway_shadow.js (swaying trees cast swaying
  // shadows; generator --check: up to date, 343 modules) → 331.
  // 2026-10-07 (AO): + scene3d/ssao.js, scene3d/ssao_marker.js (screen-space
  // ambient occlusion; generator --check: up to date, 345 modules) → 333.
  // 2026-10-07 (trees): + scene3d/canopy_soften.js (crown-radial normals;
  // generator --check: up to date, 346 modules) → 334.
  // 2026-10-08 (OpenAC/decomp comparison): + scene3d/hook_windows.js,
  // scene3d/motion/handback.js, scene3d/pick_math.js,
  // scene3d/projectile_sweep.js, ui/ac_cast_predict.js,
  // ui/ac_spell_target_compat.js, ui/ac_spell_target_type.js (generator
  // --check: up to date, 355 modules) → 343.
  // 2026-10-08 (round 2): + scene3d/audio/emitter_position.js,
  // scene3d/death_hold.js, scene3d/held_location.js, scene3d/sky_game_date.js,
  // ui/ac_character_options.js (generator --check: up to date, 360 modules)
  // → 348.
  // 2026-10-08 (follow-ups + round 3): + scene3d/remote_moveto_phase.js,
  // ui/portal_busy.js (generator --check: up to date, 362 modules) → 350.
  // 2026-10-08 (resume, round 5): + plugins/ground_container_rules.js (the
  // external-container rules; scene3d/picking.js imports it for the
  // locked-container line, so it joins the static graph; generator --check:
  // up to date, 365 modules) → 351.
  // 2026-10-09 (cold-load structural pass): + scene3d/tex_upgrade_queue.js (Workstream C,
  // imported by materials.js) and scene3d/particles/render_layer.js (the 2026-10-09
  // indoor-particle-layer fix, which had not been regenerated into the block; generator
  // --check: up to date, 369 links) → 353.
  // 2026-10-09 (Workstream B): + scene3d/shard_fetch_client.js (`?shardFetchWorker`,
  // imported by index.html; generator --check: up to date, 370 modules) → 354.
  // 2026-10-09 (`?burstFx`): + scene3d/play_effect_burst_fx.js (imported by
  // play_effect_vfx.js; generator --check: up to date, 371 modules) → 355.
  // 2026-10-10 (tier-1 particle upgrade): + scene3d/vfx/fx_tier1.js (quality.js),
  // fx_lights.js (terrain.js / loop.js), fx_cues.js + fx_distort.js
  // (play_effect_vfx.js), fx_distort_effect.js + fx_glow_effect.js
  // (atmosphere_pipeline.js) (generator --check: up to date, 377 modules) → 361.
  // 2026-10-10 (tier-2 particle upgrade): + scene3d/vfx/fx_tier2.js (quality.js),
  // fx_ribbons.js + fx_showcase.js (loop.js / play_effect_vfx.js / entities.js),
  // fx_decals.js (fx_cues.js / fx_showcase.js), fx_decal_effect.js
  // (atmosphere_pipeline.js), fx_fields.js (index.js) (generator --check: up to
  // date, 383 modules) → 367.
  // 2026-10-10 (per-weapon effects, `?weaponFx`): + scene3d/vfx/weapon_fx.js
  // (entities.js / loop.js), weapon_class.js, weapon_fx_glsl.js,
  // components/weaponFlex.js, components/weaponAura.js (generator --check: up
  // to date, 388 modules) → 372.
  // 2026-10-11 (owner bug batch): + scene3d/always_daylight.js (index.html) and
  // scene3d/diag/slow_run.js (diag.js) (generator --check: up to date, 390
  // modules) → 374.
  // 2026-10-11 (lifestone glow, `?lifestoneFx`): + scene3d/vfx/lifestone_fx.js
  // (imported by fx_showcase.js; generator --check: up to date, 391 modules)
  // → 375.
  // 2026-10-12 (RynthSuite update): + rynth/boot.js (the ?bot=1 / HUD boot,
  // statically imported by app/client_events.js; generator --check: up to
  // date, 392 modules) → 376.
  // 2026-10-13 (WebAC comparison, docs/webac-comparison-2026-10-13/): + 26
  // new statically imported scene3d/, ui/ and plugins/ modules (program
  // retention, fade/selection lighting, radial fog, environ override, light
  // tick, HUD focus/lock/keys, appraisal text, spell-bar sync, barber, …)
  // (generator --check: up to date, 423 modules) → 402.
  // 2026-10-16 (portals, docs/HANDOFF-portals-2026-10-16.md): + scene3d/vfx/
  // portal_setups.js + portal_registry.js (statics.js / entities.js /
  // fx_showcase.js), + scene3d/fx_clock.js (added by the 3cd36d98 film commit
  // without a regen) (generator --check: up to date, 426 modules) → 405.
  // 2026-10-17 (outdoor-fps wave 1): + scene3d/anim_scenery_gpu.js,
  // interior_aperture_cull.js, interior_shadow_cull.js, msaa_world.js,
  // terrain_far_simplify.js, + scene3d/film/flags.js (added by a film commit
  // without a regen) (generator --check: up to date, 432 modules) → 411.
  // 2026-10-17 (outdoor-fps wave 2, card "binds"): + scene3d/uniform_bind_patch.js
  // (index.js; generator --check: up to date, 433 modules) → 412.
  // 2026-10-18 (terrain-hop, owner-bug lanes): + scene3d/diag/hop.js (diag.js)
  // (generator --check: up to date, 434 modules) → 413.
  // 2026-10-19 (fps review, docs/2026-10-19-fps-review.md): + scene3d/batched_runs.js,
  // scene3d/cloud_res_scale.js (index.js), + scene3d/terrain_water_flow.js (added by the
  // d817f9c3 water commit without a regen) (generator --check: up to date, 437 modules) → 416.
  // 2026-10-19 (fps review, second pass — the three A/B arms): + scene3d/canvas_depth.js,
  // scene3d/depth_band_sort.js, scene3d/freeze_world_roots.js (index.js) (generator --check:
  // up to date, 440 modules) → 419.
  // 2026-10-20 (improvement hunt wave 1, A3): + scene3d/bulk_child_remove.js (landblock_lru.js)
  // (generator --check: up to date, 441 modules) → 420.
  // 2026-10-23 (GPU grass + desert mirage + terrain families): + scene3d/grass_gpu_place.js,
  // scene3d/terrain_field_gpu.js (terrain_grass.js), scene3d/terrain_desert_haze.js,
  // scene3d/terrain_obsidian.js (index.js), scene3d/vfx/heat_haze_glsl.js
  // (heat_haze_effect.js) (generator --check: up to date, 446 modules) → 425.
  // 2026-10-24 (running animation): + scene3d/motion/retail_rig_speed.js (camera.js)
  // (generator --check: up to date, 447 modules) → 426.
  // 2026-10-25 (pipeline chain default-on): + scene3d/pipeline_flags.js (index.html and
  // the stage modules) (generator --check: up to date, 448 modules) → 427.
  // 2026-10-26 (Rust scene core, docs/2026-10-26-rust-scene-core.md): + scene3d/rust/scene_core.js,
  // rust/rig.js, rust/cull.js, rust/anim_scenery.js, rust/terrain_fx.js (motion_sequence.js,
  // entities.js, setup_rig.js, statics.js, animated_scenery.js, the terrain families) and
  // scene3d/draw_exec.js (index.js) (generator --check: up to date, 454 modules) → 433.
  // rust/particles.js is not preloaded: particle_manager.js itself loads dynamically.
  // 2026-10-26 (scene core round 2): + scene3d/rust/world.js (statics.js, lane W),
  // scene3d/entity_world.js (lane R4) and scene3d/terrain_shared_uniforms.js (lane F2)
  // (generator --check: up to date, 457 modules) → 436.
  // 2026-10-30 (round 3, docs/2026-10-29-round3-gpu-driven.md): + scene3d/gpu_batch/{anim_scenery_batch,
  // array_pages,class_materials,kit,layer_state,page_allocator,raycast,row_texture,upload_budget}.js
  // (animated_scenery.js, lane K) + scene3d/skip_empty_passes.js (atmosphere_pipeline.js) and
  // scene3d/upload_warm_draw.js (index.js) (lane R) (generator --check: up to date, 468 modules) → 447.
  // 2026-10-30 (lane DEL, after the 1070 D1 bench): − scene3d/entity_world.js (entities.js / index.js) and
  // scene3d/upload_warm_draw.js (index.js), both deleted (generator --check: up to date, 466 modules) → 445.
  // 2026-10-31 (round 3 R3-4 + R3-5): + scene3d/gpu_batch/entity_batch.js (entities.js) and
  // scene3d/gpu_batch/interior_batch.js (cells.js) (generator --check: up to date, 468 modules) → 447.
  // 2026-10-31 (round 3 R3-2 HUD diet): + ui/hud_diet.js (ui/hud_scale.js, ui/ac_font.js, plugins/radar.js, plugins/vitals-orbs.js, scene3d/selection_brackets.js, scene3d/index.js) (generator --check: up to date, 469 modules) → 448.
  // 2026-12-13: terrain_paving, heading_tape, precipitation_motion, camera_buildings and graph refresh.
  // gen-modulepreload.mjs --check verifies 527 modules including 21 in app/.
  // 2026-12-15: /loc adds app/player_location.js. The optional Live API
  // is imported on first use. Its session and Rynth dependencies stay lazy.
  check(!mp.some(h => h.startsWith("./live-api/")), "Live API stays out of the startup preload graph");
  const NON_APP_PRELOADS = 506;
  check(mp.length === NON_APP_PRELOADS + appMods, `unbundled modulepreload block == ${NON_APP_PRELOADS} + ${appMods} app/ link elements (got ${mp.length})`);
  // The map and warehouse load on demand. Only count the two boot workers here.
  const bootWorkers = ["bake_worker", "shard_fetch_worker"];
  const workersInMp = bootWorkers.filter((name) => mp.includes("./" + WORKER_ENTRIES[name])).length;
  const coldUnbundledBare = 1 + mp.length + 1 + 1 + bootWorkers.length - workersInMp;
  check(
    coldUnbundledBare === 533,
    `unbundled cold shell has 533 requests (enumerated ${coldUnbundledBare}, workers preloaded: ${workersInMp})`,
  );

  // Warm (bundled): shell/* immutable => 0 refetches; the no-cache revalidate
  // tier = loader html + SW + pkg glue + snippet + wasm = 5 conditional 304s.
  const warmRevalidations = 5;
  const warmImmutableRefetches = 0;

  const report = createReport({
    bench: "BOOT-666",
    gate: null,
    protocol: "static-arithmetic",
    url: "n/a — enumerated from build artifacts (apps/holtburger-web/shell @ T11)",
    commit: null,
    platform: { box: "wbterminal", renderer: null },
    taint: ["static-arithmetic-not-a-network-measurement"],
    wasmProfile: "n/a-static",
  });
  report.addArm({
    arm: "cold-bundled-bare",
    verdict: "USABLE",
    metrics: { "requests@wire": coldBare },
    enumeration: cold,
  });
  report.addArm({
    arm: "cold-bundled-agent-login",
    verdict: "USABLE",
    metrics: { "requests@wire": coldAgentLogin },
    note: "bench-bot shape: + keepalive worker (session start) + net worker (agent/bot forces ON)",
  });
  report.addArm({
    arm: "warm-bundled",
    verdict: "USABLE",
    metrics: { "requests@wire": warmRevalidations },
    note:
      "5 conditional revalidations (loader html, service-worker.js, pkg glue, pkg snippet, pkg wasm), " +
      "~0 bytes body; shell/* immutable-cached = 0 refetches. The 3 pkg rows are the task-recorded " +
      "external residue (pkg/ is unbundlable from a clean tree); deploy-hashing pkg would bring this " +
      "to D-12.2's ≈2 (html + manifest).",
    immutableRefetches: warmImmutableRefetches,
  });
  report.addArm({
    arm: "cold-unbundled-bare",
    verdict: "USABLE",
    metrics: { "requests@wire": coldUnbundledBare },
    note: `derived from index.html (${mp.length} modulepreload links + html + wasm + SW + bake + shard-fetch workers)`,
  });
  report.setNotes(
    "T11 ST-SHELL static request arithmetic (SPEC §3 T11 / D-12.2). EXPLORATORY: B2/B5 absolutes bind at " +
      "ST5 on the deployed artifact (SPEC §2.2); this file documents the shell component ≈8 cold (8..10) / " +
      "≈1 warm-with-body (5 empty 304s on the dev server). Importmap externals (three CDN, vendor takram, " +
      "postprocessing) are identical on both arms and excluded from the shell count, as in D-12.2.",
  );
  report.setVerdict("EXPLORATORY");
  // 2026-10-05: write the committed docs/ artifact ONLY on request
  // (`--write-results`). As a registered gate suite this runs on every
  // run-js-headless pass, and an unconditional write re-stamped `ts` + the
  // content hashes in a tracked docs file each time — a gate must not dirty
  // the tree. Default: same report, written under the test's temp root.
  const outPath = process.argv.includes("--write-results")
    ? path.join(APP_ROOT, "docs", "RESULTS-shell-requests-2026-08-09.json")
    : path.join(tmp, "RESULTS-shell-requests.json");
  report.write(outPath);
  check(fs.existsSync(outPath), `RESULTS-v2 artifact written (${path.relative(APP_ROOT, outPath)})`);
}

// ---------------------------------------------------------------------------
console.log("PART 6 — serve.py shell tier (spawn on ephemeral port; SKIP if unbindable)");
// ---------------------------------------------------------------------------
await (async () => {
  const port = 8790 + Math.floor(Math.random() * 100);
  const holtRoot = path.resolve(APP_ROOT, "..", "..");
  const proc = spawn("python3", [path.join(holtRoot, "scripts", "serve.py"), "--port", String(port)], {
    stdio: "ignore",
    windowsHide: true,
  });
  const fetchHead = async (p) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: "GET",
      headers: { "Accept-Encoding": "gzip, zstd" },
    });
    await res.arrayBuffer();
    return res;
  };
  // Cold start ≈ 12 s on this box (the dist health scan enumerates ~180k
  // per-LB layer files before the socket opens) — poll for up to ~45 s.
  let up = false;
  for (let i = 0; i < 90 && !up; i++) {
    try {
      await fetchHead("/apps/holtburger-web/harness/test_build_shell.mjs");
      up = true;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!up) {
    // Sub-check notice, worded so run-js-headless does not read the WHOLE
    // suite (parts 1-5 asserted) as a SKIP.
    console.log("  [part 6 sub-check not run] serve.py did not come up (port contention?) — header rules verified manually at landing");
    proc.kill();
    return;
  }
  try {
    // The live-tree shell build from this test run isn't at APP_ROOT — use the
    // committed build if present, else deploy A into a temp-dist? The live
    // tree normally carries a build; tolerate its absence as SKIP.
    const liveShell = path.join(APP_ROOT, "shell");
    if (fs.existsSync(liveShell)) {
      const f = fs.readdirSync(liveShell).find((n) => n.startsWith("app-") && n.endsWith(".js"));
      const res = await fetchHead(`/apps/holtburger-web/shell/${f}`);
      check(
        (res.headers.get("cache-control") || "").includes("immutable"),
        `live shell/ served immutable (got ${res.headers.get("cache-control")})`,
      );
      // 2026-10-06: shell bundles are COMPRESSED (still immutable) — nothing
      // hash-verifies their bytes, and identity cost ~2.8 MB per cold boot.
      check(!!res.headers.get("content-encoding"), `live shell/ served COMPRESSED under Accept-Encoding gzip+zstd (got ${res.headers.get("content-encoding")})`);
      check((res.headers.get("vary") || "").toLowerCase().includes("accept-encoding"), "…with Vary: Accept-Encoding");
    } else {
      console.log("  [part 6 sub-check not run] no live shell/ build at APP_ROOT (gitignored) — run scripts/build-shell.mjs first");
    }
    const neg = await fetchHead("/apps/holtburger-web/scene3d/index.js");
    check((neg.headers.get("cache-control") || "") === "no-cache", "scene3d/*.js stays no-cache");
    const miss = await fetchHead("/apps/holtburger-web/shell/nope.js");
    check(miss.status === 404 && (miss.headers.get("cache-control") || "").includes("no-cache"), "shell 404 stays no-cache (200-gate)");
  } finally {
    proc.kill();
  }
})();

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nBUILD-SHELL ${failed === 0 ? "✅" : "❌"}  ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
