// Bundle the @takram/* packages into single self-contained ESM files under
// vendor/takram/, so index.html's importmap can load them locally (served by
// the laptop no-cache server) instead of as code-split ESM from jsdelivr.
//
// Why: jsdelivr serves these packages code-split (index.js -> shared3.js ->
// shaders.js ...). The 1070 Firefox intermittently fails to fetch the
// sub-chunk graph, which breaks the whole scene3d import (cloud_overlay.js
// statically imports @takram/three-atmosphere). A single bundled file has no
// sub-chunk graph to fail on. (@takram/three-clouds was already vendored this
// way; this extends it to the rest.)
//
// `three`, `postprocessing`, `tiny-invariant` stay external -> resolved by the
// importmap to their single-file CDN builds (reliable; never in the failure
// set). Cross-@takram imports stay external so each vendored file resolves the
// others via the importmap (no duplication, one module instance each).
//
// Reproduce:
//   npm install --no-save esbuild @takram/three-atmosphere@0.19.1 \
//     @takram/three-geospatial@0.9.1 @takram/three-geospatial-effects@0.6.4
//   node scripts/build-vendor-takram.mjs

import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const external = [
  "three",
  "three/*",
  "postprocessing",
  "tiny-invariant",
  "@takram/three-atmosphere",
  "@takram/three-atmosphere/*",
  "@takram/three-geospatial",
  "@takram/three-geospatial/*",
  "@takram/three-geospatial-effects",
  "@takram/three-geospatial-effects/*",
  "@takram/three-clouds",
  "@takram/three-clouds/*",
];

// [importmap specifier, entry file, output file]
const targets = [
  ["@takram/three-atmosphere", "node_modules/@takram/three-atmosphere/build/index.js", "vendor/takram/three-atmosphere.js"],
  ["@takram/three-atmosphere/shaders/bruneton", "node_modules/@takram/three-atmosphere/build/shaders/bruneton.js", "vendor/takram/three-atmosphere-shaders-bruneton.js"],
  ["@takram/three-geospatial", "node_modules/@takram/three-geospatial/build/index.js", "vendor/takram/three-geospatial.js"],
  ["@takram/three-geospatial/shaders", "node_modules/@takram/three-geospatial/build/shaders.js", "vendor/takram/three-geospatial-shaders.js"],
  ["@takram/three-geospatial-effects", "node_modules/@takram/three-geospatial-effects/build/index.js", "vendor/takram/three-geospatial-effects.js"],
];

for (const [spec, entry, out] of targets) {
  await build({
    entryPoints: [resolve(root, entry)],
    outfile: resolve(root, out),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external,
    minify: false,
    sourcemap: false,
    legalComments: "none",
    logLevel: "warning",
  });
  console.log(`  ${spec.padEnd(44)} -> ${out}`);
}

// LOCAL PATCH (2026-10-17, `?reversedZ=on`): readDepthValue hands every takram
// reader CONVENTIONAL depth (1 - d) under a reversed depth buffer, as pmndrs
// readDepth() does — see scene3d/shader_logdepth.js "REVERSED-Z". Fails loudly
// if a new @takram build changed the anchor.
{
  const { readFileSync, writeFileSync } = await import("node:fs");
  const file = resolve(root, "vendor/takram/three-geospatial-shaders.js");
  const src = readFileSync(file, "utf8");
  const anchor = "  #else // DEPTH_PACKING == 3201\n  return texture(depthBuffer, uv).r;\n  #endif // DEPTH_PACKING == 3201\n";
  const patched = "  #else // DEPTH_PACKING == 3201\n" +
    "  #ifdef USE_REVERSED_DEPTH_BUFFER\n" +
    "  // holtburger ?reversedZ=on (2026-10-17, scripts/build-vendor-takram.mjs\n" +
    "  // re-applies this): every takram reader is written for conventional depth\n" +
    "  // (far = 1), so hand it 1 - d, exactly as pmndrs readDepth() does.\n" +
    "  return 1.0 - texture(depthBuffer, uv).r;\n" +
    "  #else // USE_REVERSED_DEPTH_BUFFER\n" +
    "  return texture(depthBuffer, uv).r;\n" +
    "  #endif // USE_REVERSED_DEPTH_BUFFER\n" +
    "  #endif // DEPTH_PACKING == 3201\n";
  if (!src.includes(patched)) {
    if (src.split(anchor).length !== 2) throw new Error("build-vendor-takram: readDepthValue anchor not found — re-derive the reversed-Z patch");
    writeFileSync(file, src.replace(anchor, patched));
    console.log("  patched readDepthValue (reversed-Z) -> vendor/takram/three-geospatial-shaders.js");
  }
}
// Keep the depth-aware cloud overlay in the generated bundle. The
// in-game edge filter in cloud_edge_resolve.js extends this same guard.
// Fail on upstream drift instead of silently losing either correction.
{
  const { readFileSync, writeFileSync } = await import("node:fs");
  const file = resolve(root, "vendor/takram/three-atmosphere.js");
  let src = readFileSync(file, "utf8");
  const replaceOnce = (anchor, replacement) => {
    if (src.split(anchor).length !== 2) {
      throw new Error("Review the atmosphere patch for this dependency version. Expected one " + anchor.slice(0, 60));
    }
    src = src.replace(anchor, replacement);
  };

  // The LUT generator advances one iteration per idle callback. A busy
  // login can keep it waiting for tens of seconds. Limit the wait for
  // this iterator only. Preserve the browser's scheduler and cancellation
  // for the rest of the app, and the library's timer fallback elsewhere.
  replaceOnce(
    "? window.requestIdleCallback : function(a, e2 = {}) {",
    "? (callback) => window.requestIdleCallback(callback, { timeout: 80 }) : function(a, e2 = {}) {"
  );

  // Evaluate depth and derivatives before the optional early return. An
  // opaque cloud can replace the entire pixel only against the sky.
  const overlay = `  #ifdef HAS_OVERLAY
  vec4 overlay = texture(overlayBuffer, uv);
  if (overlay.a == 1.0) {
    outputColor = overlay;
    return;
  }
  #endif // HAS_OVERLAY`;
  const depth = "  float depth = readDepthValue(depthBuffer, uv);";
  replaceOnce(overlay + "\n\n", "");
  replaceOnce(depth + "\n  if (depth >= 1.0 - 1e-8) {", `${depth}
  bool isSkyDepth = depth >= 1.0 - 1e-8;

${overlay.replace("if (overlay.a", "if (isSkyDepth && overlay.a")}

  if (isSkyDepth) {`);
  const position = "  positionECEF = positionECEF * METER_TO_LENGTH_UNIT + vGeometryAltitudeCorrection;";
  replaceOnce(position + "\n\n  vec3 viewNormal;", `${position}

  #ifdef HAS_OVERLAY
  // Sub-cloud terrain silhouette guard: when both camera and surface sit below the
  // lowest cloud base (~600 m storm / 750 m fair), sphere convexity guarantees no
  // cloud can lie on the camera-to-surface segment; suppress bilinear upsample bleed.
  float hbCameraHeightM = (length(vCameraPosition) - ATMOSPHERE.bottom_radius) / METER_TO_LENGTH_UNIT;
  float hbSurfaceHeightM = (length(positionECEF) - ATMOSPHERE.bottom_radius) / METER_TO_LENGTH_UNIT;
  if (max(hbCameraHeightM, hbSurfaceHeightM) < 550.0) {
    overlay = vec4(0.0);
  }
  #endif // HAS_OVERLAY

  vec3 viewNormal;`);

  writeFileSync(file, src);
  console.log("  patched LUT scheduling and cloud occlusion -> vendor/takram/three-atmosphere.js");
}
console.log("done");
