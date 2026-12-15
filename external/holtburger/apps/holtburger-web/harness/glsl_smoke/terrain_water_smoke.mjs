// Browser GPU readbacks. Use HB_CHROME and HB_PLAYWRIGHT_CORE when
// Chromium or playwright-core are outside the normal search paths.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.HB_PLAYWRIGHT_CORE || process.env.PLAYWRIGHT_CORE || "playwright-core");
const app = fileURLToPath(new URL("../../", import.meta.url));
const browser = await chromium.launch({
  executablePath: process.env.HB_CHROME || undefined,
  headless: true,
  args: ["--mute-audio", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.stack || e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.route("http://smoke.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", path: join(app, "test_terrain_water_gpu.html") });
    if (!path.endsWith(".js")) return route.fulfill({ status: 204 });
    return route.fulfill({ contentType: "text/javascript", path: join(app, path) });
  });
  await page.goto("http://smoke.test/", { timeout: 120000 });
  assert.deepEqual(errors, []);
  const r = await page.evaluate(() => window.__waterHarness);
  assert.ok(r);
  console.log("Water markers",r.water_marker,"reflected pixels", r.water_pass);
  assert.equal(r.water_marker.land, 0);
  assert.equal(r.water_marker.off, 0);
  assert.ok(r.water_marker.water > 1000);
  for (const [sky, absent, atlas, restored] of r.water_pass) {
    assert.ok(sky > 1500, "wall reflected even when initial steps fall in the same texel");
    assert.equal(absent, 0, "no stale cube");
    assert.equal(atlas, 0, "ignore a 2D PMREM atlas");
    assert.equal(restored, sky, "sky cube can be rebuilt");
  }
  console.log(JSON.stringify(r, null, 2));
  for (const type of ["road", "base", "mixed"]) assert.ok(r.world_roads[type] > 0, type);
  assert.equal(r.world_roads.mismatched, 0, "world atlas layer mismatch");
  assert.equal(r.world_roads.paletteErrors, 0, "world terrain palette weights");
  const edgeLayers = [[15.5, 20], [15.5, 15.5], [10.5, 10.5], [15, 15]];
  for (const [i, edges] of r.ocean_edges.entries()) {
    for (const side of edges) {
      assert.ok(side.every((sample, j) => Math.abs(sample - 7 * edgeLayers[i][j]) <= 1),
        "only an unflagged sea-level border with deep water inland may change");
    }
  }
  assert.ok(r.cloud_edge.shared && r.cloud_edge.feather > 0);
  assert.equal(r.cloud_edge.pixels, 4 * 256 * 256, "shadow cascade quality changes");
  assert.equal(r.cloud_edge.mismatched, 0, "shadow map borders and corners");
  assert.ok(r.cloud_edge.maxStep > 0 && r.cloud_edge.maxStep <= 16);
  const water = r.distant_water;
  assert.ok(water.shared && water.resolved.moved > 0 && water.sky.moved > 0 && water.disabled.moved > 0);
  assert.ok(water.red > water.blue && water.albedo === 8, "live sky cube and unlit composite");
  assert.equal(water.filtered.mean, 0, "filter subpixel wave normals before evaluating Fresnel");
  for (const name of ["scroll_off", "land_no_anim", "sheen_contribution_land",
      "faux22_no_swell", "slime23_static", "marsh_swell", "dry_merge", "merge_skip", "tap_reuse"]) {
    assert.equal(r[name].mean, 0, name);
  }
  for (const name of ["scroll_texmerge_on", "scroll_texmerge_off", "sheen_gouraud", "sheen_contribution_gouraud",
      "swell_only_seg8", "swell_only_seg64", "faux22_scroll", "merge_skip_control", "tap_reuse_control"]) {
    assert.ok(r[name].moved > 0, name);
  }
  assert.ok(r.all_three.mean > Math.max(r.swell_only_seg8.mean, r.sheen_gouraud.mean, r.scroll_texmerge_on.mean));
  // The exact number of outer samples depends on raster subpixel precision.
  for (const key of ["lod_silhouette_t3", "lod_silhouette_flat_baseline"]) {
    assert.equal(r[key].interior, 0, key);
    assert.ok(r[key].maxEdgeShift <= 1, key);
  }
  for (const mode of ["single", "instanced", "batched"]) {
    assert.ok(r.pad_max_error_px[mode] <= 1, mode);
  }
  console.log("PASS terrain water, shoreline overlays and floating scenery");
} finally {
  await browser.close();
}
