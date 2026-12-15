// test_a1_o4_single_frame_driver.mjs — A1-O4 (`?singleDriver`) headless
// acceptance gate (S2 spec §4; pattern: the behavioral + static style of
// test_a15_q4_renderer_neutral_core.mjs).
//
//   PART 1 — behavioral: scene3d/loop.js#tickPerFrame imported as ESM
//            with a stubbed `globalThis.window`; assert the CRITICAL
//            phase #0 pump (`window.__netFramePump`) fires iff
//            `scene3d.singleDriverOn` is set AND the pump exists, that a
//            throwing pump is swallowed with a ONE-SHOT warn (no rethrow
//            into the frame, no warn spam), and that the pump keeps
//            firing on subsequent frames after a throw.
//   PART 2 — static: read index.html + scene3d/index.js +
//            scene3d/loop.js as text; O4-a extraction shape
//            (pumpNetFrame owns the old body incl. the heartbeat stamp,
//            `upd.free()` + the syncOwned tickMovement gate unmoved;
//            `__rafTickCount++` lives in the drainEvents WRAPPER so it
//            freezes when the 2D driver parks), O4-b gate + exposures +
//            claim rule / claim point / un-claim + re-claim paths, O4-c
//            watchdog (setTimeout chain, 4 s staleness, disarm on
//            released claim), and loop.js phase #0 placement ABOVE the
//            RP3 frame-budget stamp (never budget-gated).
//
// Run: node test_a1_o4_single_frame_driver.mjs   (no browser, no build)

import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { readFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

let failed = 0;
let passed = 0;
function check(name, ok, detail) {
  const status = ok ? "OK" : "FAIL";
  console.log(`  [${status}] ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed += 1;
  else passed += 1;
}

// Import BEFORE installing the window stub so module-scope URL-flag
// parses take their node fail-soft branches (same as every other
// headless loop.js consumer in this repo).
const { tickPerFrame } = await import("./scene3d/loop.js");

// ---------------------------------------------------------------------
// PART 1 — behavioral: tickPerFrame CRITICAL phase #0
// ---------------------------------------------------------------------
console.log("PART 1: tickPerFrame phase #0 (single-driver net/input pump)");

const warns = [];
const realWarn = console.warn;
console.warn = (...args) => { warns.push(args.map(String).join(" ")); };

let pumpCalls = 0;
globalThis.window = {
  __netFramePump: () => { pumpCalls += 1; },
};
// tickPerFrame's later phases (cells/lighting/...) operate on a real
// scene; with a bare stub they may throw AFTER phase #0 — that is fine
// for this gate (the production caller try/catches tickPerFrame), so
// every call below is wrapped and only pump behavior is asserted.
function runTick(scene3d) {
  try { tickPerFrame(scene3d, null, 0.016); } catch (_) { /* post-#0 phases on stubs */ }
}

// 1. claim armed → pump fires once per tick
let scene = { singleDriverOn: true };
runTick(scene);
check("pump fires when scene3d.singleDriverOn is set", pumpCalls === 1, `calls=${pumpCalls}`);
runTick(scene);
check("pump fires once per tickPerFrame call", pumpCalls === 2, `calls=${pumpCalls}`);

// 2. flag off (default scene3d shape) → pump never fires
pumpCalls = 0;
runTick({});
runTick({ singleDriverOn: false });
check("pump does NOT fire without singleDriverOn (default off = byte-path-identical)", pumpCalls === 0, `calls=${pumpCalls}`);

// 3. null scene3d → no crash in phase #0 (optional-chaining guard)
//
// 2026-08-03 review (F10): this used to read
//     let threwAtPhase0 = false;
//     try { tickPerFrame(null, null, 0.016); } catch (_) { threwAtPhase0 = false; }
//     check("...", !threwAtPhase0);
// — the catch assigned the SAME value as the initialiser, so `!threwAtPhase0`
// was true on every path and the check passed even with the guard deleted.
//
// A plain `= true` would be wrong in the other direction: tickPerFrame's LATER
// phases legitimately throw against this bare stub scene (see runTick above),
// so the assertion has to identify phase #0 as the thrower rather than merely
// observe that something threw. Removing the `?.` from
// `scene3d?.singleDriverOn` produces "Cannot read properties of null (reading
// 'singleDriverOn')", which is what this pattern pins.
let phase0Err = null;
try { tickPerFrame(null, null, 0.016); } catch (e) { phase0Err = e; }
const phase0Crashed = !!phase0Err &&
  /singleDriverOn|__netFramePump/.test(String((phase0Err && (phase0Err.stack || phase0Err.message)) || ""));
check("null scene3d does not crash the phase #0 guard", !phase0Crashed,
  phase0Err ? `later-phase throw (not #0): ${String(phase0Err.message).slice(0, 60)}` : "no throw at all");
check("null scene3d does not pump", pumpCalls === 0, `calls=${pumpCalls}`);

// 4. missing pump (2D loop not booted yet) → skipped, no warn
warns.length = 0;
delete globalThis.window.__netFramePump;
runTick({ singleDriverOn: true });
check("missing __netFramePump is skipped silently", warns.length === 0, `warns=${warns.length}`);

// 5. throwing pump → swallowed, ONE-SHOT warn, pump keeps being called
warns.length = 0;
let throwCalls = 0;
globalThis.window.__netFramePump = () => { throwCalls += 1; throw new Error("synthetic pump failure"); };
scene = { singleDriverOn: true };
runTick(scene);
runTick(scene);
runTick(scene);
check("throwing pump is still invoked every frame (no latch-off)", throwCalls === 3, `calls=${throwCalls}`);
const pumpWarns = warns.filter((w) => w.includes("[singleDriver] __netFramePump threw"));
check("pump throw warns exactly once (_netPumpWarned one-shot)", pumpWarns.length === 1, `warns=${pumpWarns.length}`);
// F10: a `check(..., true)` literal used to sit here. It printed [OK] and
// incremented `passed` unconditionally, and the property it named is exactly
// what runTick's own catch had just swallowed — so it asserted nothing. The
// real probe for that property is the rethrow test immediately below, which
// is why the literal is simply deleted rather than repaired.
let phase0Rethrew = false;
try {
  // A scene with ONLY singleDriverOn — if phase #0 rethrew, the synthetic
  // error would surface here before any later-phase stub error.
  tickPerFrame({ singleDriverOn: true }, null, 0.016);
} catch (e) {
  phase0Rethrew = String(e && e.message).includes("synthetic pump failure");
}
check("rethrow probe: caught error is never the pump's", !phase0Rethrew);

console.warn = realWarn;
delete globalThis.window;

// ---------------------------------------------------------------------
// PART 2 — static source shape
// ---------------------------------------------------------------------
console.log("PART 2: static source checks");

const htmlSrc = readFileSync(`${__dirname}/index.html`, "utf8");
const loopSrc = readFileSync(`${__dirname}/scene3d/loop.js`, "utf8");
const idxSrc = readFileSync(`${__dirname}/scene3d/index.js`, "utf8");

// -- index.html: O4-a extraction --------------------------------------
// 2026-10-05: `singleDriver` was promoted DEFAULT-ON (docs/url-flags.md
// "Now default-ON" list) — both readers are the `!== "off"` escape idiom.
check("index.html parses ?singleDriver (default-ON, =off escape) into __SINGLE_DRIVER_ON",
  /__SINGLE_DRIVER_ON = \(\(\) => \{[\s\S]{0,200}get\("singleDriver"\)\s*!==\s*"off"/.test(htmlSrc));
check("index.html defines pumpNetFrame (extracted drainEvents body)",
  htmlSrc.includes("function pumpNetFrame()"));
const pumpStart = htmlSrc.indexOf("function pumpNetFrame()");
const wrapperStart = htmlSrc.indexOf("function drainEvents()", pumpStart);
check("drainEvents wrapper defined AFTER pumpNetFrame", pumpStart > 0 && wrapperStart > pumpStart);
// 2026-10-05: pumpNetFrame delegates its entity-drain / tickMovement / input
// tail to app/frame_pump.js (moved verbatim out of index.html), so "the pump
// body" is the index.html function plus that delegate.
const framePumpSrc = readFileSync(`${__dirname}/app/frame_pump.js`, "utf8");
check("pumpNetFrame delegates its tail to app/frame_pump.js",
  htmlSrc.slice(pumpStart, wrapperStart).includes("pumpEntityUpdatesAndInput(__framePumpDeps);"));
const pumpBody = htmlSrc.slice(pumpStart, wrapperStart) + "\n" + framePumpSrc;
check("pumpNetFrame stamps the __lastPumpMs heartbeat",
  /window\.__lastPumpMs\s*=\s*performance\.now\(\)/.test(pumpBody));
check("pumpNetFrame still owns the wasm-bindgen lifetime (upd.free())",
  pumpBody.includes("upd.free()"));
check("pumpNetFrame keeps the O3 syncOwned tickMovement gate (one swap point, owned by O3)",
  pumpBody.includes("__syncTickOwned") && pumpBody.includes("handle.tickMovement()"));
check("pumpNetFrame keeps the 3D-only input side-effects (setMotion + setSidestepLayer)",
  pumpBody.includes("em.setMotion") && pumpBody.includes("em.setSidestepLayer"));
check("pumpNetFrame does NOT increment __rafTickCount (wrapper-only — must freeze when parked)",
  !pumpBody.includes("__rafTickCount++"));
check("pumpNetFrame does NOT rAF-re-arm (the wrapper owns the cadence)",
  !pumpBody.includes("requestAnimationFrame(drainEvents)"));

// -- index.html: O4-b wrapper gate + exposures -------------------------
const wrapperEnd = htmlSrc.indexOf("requestAnimationFrame(drainEvents);", wrapperStart);
const wrapperRegion = htmlSrc.slice(wrapperStart, wrapperEnd + 200);
check("wrapper increments __rafTickCount (2D rAF tick counter)",
  wrapperRegion.includes("window.__rafTickCount++"));
check("wrapper claim-checks EVERY frame (singleDriver && 3D && claim flag)",
  /__SINGLE_DRIVER_ON\s*&&\s*__USE_RENDERER_3D\s*&&\s*window\.__scene3dFrameDriverActive/.test(wrapperRegion));
check("parked wrapper arms the watchdog and returns (no pump, no re-arm)",
  /_arm2dWatchdog\(\);[\s\S]{0,200}?return;/.test(wrapperRegion));
check("unparked wrapper pumps then re-arms",
  /pumpNetFrame\(\);\s*\n\s*requestAnimationFrame\(drainEvents\);/.test(wrapperRegion));
check("one-shot handoff log (__singleDriverHandoffLogged)",
  wrapperRegion.includes("__singleDriverHandoffLogged"));
check("window.__netFramePump exposure",
  htmlSrc.includes("window.__netFramePump = pumpNetFrame"));
check("window.__resume2dFrameDriver exposure (queue-deduped resume)",
  htmlSrc.includes("window.__resume2dFrameDriver =") && htmlSrc.includes("__resume2dQueued"));
check("boot arm retained (requestAnimationFrame(drainEvents) outside the wrapper)",
  (htmlSrc.match(/requestAnimationFrame\(drainEvents\);/g) || []).length >= 2);

// -- index.html: O4-c watchdog -----------------------------------------
check("watchdog is a setTimeout chain (hidden tabs), 2 s cadence",
  /_arm2dWatchdog[\s\S]{0,800}setTimeout\(/.test(htmlSrc) && /__check2dHeartbeat,?\s*2000\)/.test(htmlSrc));
check("watchdog staleness threshold is two missed beats (4000 ms)",
  /__lastPumpMs[\s\S]{0,200}?>\s*4000/.test(htmlSrc));
check("watchdog disarms when the claim flag is off",
  /if\s*\(!window\.__scene3dFrameDriverActive\)\s*return;/.test(htmlSrc));
// 2026-06-20 regression fix (index.html __check2dHeartbeat): the 2D driver
// was RETIRED, so un-claim + resume-2D ORPHANED the pump on any >4 s stall.
// The watchdog now HOLDS the 3D claim and keeps monitoring.
check("stale heartbeat HOLDS the 3D claim (post-2D-retire) and re-arms the watchdog",
  /pump heartbeat stale[\s\S]{0,300}__scene3dFrameDriverActive\s*=\s*true;[\s\S]{0,120}setTimeout\(__check2dHeartbeat/.test(htmlSrc) &&
    !/pump heartbeat stale[\s\S]{0,400}__scene3dFrameDriverActive\s*=\s*false;/.test(htmlSrc));

// -- scene3d/index.js: claim lifecycle ----------------------------------
check("index.js parses ?singleDriver (default-ON, =off escape)",
  /get\("singleDriver"\)\s*!==\s*"off"/.test(idxSrc));
check("claim rule excludes renderOnDemand-without-netDrainHz",
  /singleDriverRequested\s*&&\s*!\(renderOnDemand\s*&&\s*!\(netDrainHz\s*>\s*0\)\)/.test(idxSrc));
check("refused-claim combo warns and leaves the 2D loop driving",
  idxSrc.includes("?renderOnDemand=1 without ?netDrainHz — 2D loop remains the net driver"));
const hookIdx = idxSrc.indexOf("installSharedDrainHook(liveScene3d);");
// (the onResume re-claim also assigns `= true`, earlier in the file —
// the claim POINT is the singleDriverOn block right after the hook)
const claimIdx = idxSrc.indexOf("window.__scene3dFrameDriverActive = true", hookIdx);
check("claim point is AFTER installSharedDrainHook (no dropped updates during handoff)",
  hookIdx > 0 && claimIdx > hookIdx &&
  /installSharedDrainHook\(liveScene3d\);[\s\S]{0,800}?liveScene3d\.singleDriverOn\s*=\s*true;/.test(idxSrc));
check("claim arms loop.js phase #0 via liveScene3d.singleDriverOn",
  /liveScene3d\.singleDriverOn\s*=\s*true;/.test(idxSrc));
check("stop() releases the claim and removes the frame meter",
  /stop\(\)\s*\{[^}]*_releaseFrameDriverClaim\(\);\s*removeFrameMeter\(\);\s*\}/.test(idxSrc));
check("onPause releases the claim",
  /onPause:\s*\(\)\s*=>\s*\{[^}]*_releaseFrameDriverClaim\(\);\s*\}/.test(idxSrc));
check("onResume re-claims",
  /onResume:[\s\S]{0,400}__scene3dFrameDriverActive\s*=\s*true/.test(idxSrc));
{
  // Post-2D-retire the release helper ONLY un-claims; resuming the retired
  // net-only 2D driver collapsed PVS/scenery streaming (scene3d/index.js
  // _releaseFrameDriverClaim header). onResume re-claims.
  const a = idxSrc.indexOf("function _releaseFrameDriverClaim() {");
  // A declaration inside preInit3D passes the call-site checks above
  // but throws when the later init3D callbacks run in the browser.
  const init = idxSrc.indexOf("export async function init3D(");
  check("stop and context loss can reach the release helper",
    init > 0 && a > init && a < idxSrc.indexOf("stop() { running = false;"));
  const body = a >= 0 ? idxSrc.slice(a, idxSrc.indexOf("\n  }\n", a) + 4) : "";
  check("release helper un-claims and does NOT resume the retired 2D driver",
    /__scene3dFrameDriverActive\s*=\s*false;/.test(body) && !body.includes("__resume2dFrameDriver"));
}

// -- scene3d/loop.js: phase #0 placement ---------------------------------
const tickIdx = loopSrc.indexOf("export function tickPerFrame(");
const pumpIdx = loopSrc.indexOf("window.__netFramePump", tickIdx);
const rp3StampIdx = loopSrc.indexOf("_rp3State(scene3d)", tickIdx);
check("phase #0 lives inside tickPerFrame", tickIdx > 0 && pumpIdx > tickIdx);
check("phase #0 runs BEFORE the RP3 frame-budget stamp (never budget-gated)",
  rp3StampIdx > 0 && pumpIdx < rp3StampIdx);
check("phase #0 guarded on scene3d?.singleDriverOn + window + typeof function",
  /scene3d\?\.singleDriverOn\s*&&\s*typeof window !== "undefined"\s*\n?\s*&&\s*typeof window\.__netFramePump === "function"/.test(loopSrc));
check("phase #0 one-shot warn flag (_netPumpWarned)",
  loopSrc.includes("_netPumpWarned"));

// -- docs ---------------------------------------------------------------
const flagsDoc = readFileSync(`${__dirname}/docs/url-flags.md`, "utf8");
check("docs/url-flags.md documents ?singleDriver", /\|\s*`singleDriver`\s*\|/.test(flagsDoc));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
