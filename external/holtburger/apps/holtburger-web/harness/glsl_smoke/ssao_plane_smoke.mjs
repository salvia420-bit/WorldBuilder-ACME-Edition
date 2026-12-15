// Run with HB_CHROME and HB_PLAYWRIGHT_CORE or Playwright's bundled browser.
// Read back the actual half-resolution occlusion pass, including its blur.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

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
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  const files = {
    "/three.module.js": "node_modules/three/build/three.module.js",
    "/three.core.js": "node_modules/three/build/three.core.js",
    "/pp.js": "node_modules/postprocessing/build/index.js",
    "/ssao.js": "scene3d/ssao.js",
  };
  await page.route("http://smoke.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body:
      '<script type="importmap">{"imports":{"three":"/three.module.js","postprocessing":"/pp.js"}}</script>' });
    if (path === "/favicon.ico") return route.fulfill({ status: 204 });
    assert.ok(Object.hasOwn(files, path), path);
    return route.fulfill({ contentType: "text/javascript", path: join(app, files[path]) });
  });
  await page.goto("http://smoke.test/");
  const results = await page.evaluate(async () => {
    const THREE = await import("three");
    const { SsaoPass } = await import("/ssao.js");
    const renderer = new THREE.WebGLRenderer();
    const results = [];
    const near = 0.1, far = 16000;
    for (const reversed of [false, true]) {
      for (const [w, h] of [[640, 360], [639, 359]]) {
        const camera = new THREE.PerspectiveCamera(54, w / h, near, far);
        const pass = new SsaoPass(camera, { gtao: true, sscsStrength: 0 });
        if (reversed) pass.saoMat.defines.USE_REVERSED_DEPTH_BUFFER = 1;
        pass.setSize(w, h);
        const data = new Float32Array(w * h);
        const depth = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.FloatType);
        pass.setDepthTexture(depth);
        const { width, height } = pass.rtA;
        const rgba = new Uint16Array(width * height * 4);
        for (const step of [false, true]) {
          // A tilted plane has affine reciprocal depth. Add one raised
          // half of the floor to prove that true contacts remain dark.
          for (let y = 0; y < h; y++) {
            const z = 24 / (1 + 0.58 * ((y + 0.5) / h * 2 - 1));
            for (let x = 0; x < w; x++) {
              const d = z - (step && x < w / 2 ? 0.38 : 0);
              data[y * w + x] = reversed ? (near * far / d - near) / (far - near)
                : Math.log2(d + 1) / Math.log2(far + 1);
            }
          }
          depth.needsUpdate = true;
          pass.render(renderer);
          renderer.readRenderTargetPixels(pass.rtA, 0, 0, width, height, rgba);
          let min = 1, contact = 1;
          for (let i = 0; i < width * height; i++) {
            const ao = THREE.DataUtils.fromHalfFloat(rgba[i * 4]);
            min = Math.min(min, ao);
            if (Math.abs(i % width - width / 2) < 6) contact = Math.min(contact, ao);
          }
          results.push({ reversed, w, h, step, min, contact });
        }
        pass.dispose();
        depth.dispose();
      }
    }
    renderer.dispose();
    return results;
  });
  assert.deepEqual(errors, []);
  for (const result of results) {
    console.log(result);
    assert.ok(result.step ? result.contact < 0.94 : result.min >= 0.99, JSON.stringify(result));
  }
  console.log("PASS");
} finally {
  await browser.close();
}
