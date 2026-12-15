// Real Takram array shader on three independent cascades. Exercise recovery
// from invalid history beside valid, nontrivially blended texels.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.HB_PLAYWRIGHT_CORE || process.env.PLAYWRIGHT_CORE || 'playwright-core');
const app = fileURLToPath(new URL('../../', import.meta.url));
const importMap = readFileSync(join(app, 'index.html'), 'utf8').match(/<script type="importmap">[^]*?<\/script>/)[0];
const browser = await chromium.launch({
  executablePath: process.env.HB_CHROME || undefined,
  headless: true,
  args: ['--mute-audio', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.route('http://smoke.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: importMap });
    if (!path.startsWith('/vendor/')) return route.fulfill({ status: 204 });
    return route.fulfill({ contentType: 'text/javascript', path: join(app, path) });
  });
  await page.goto('http://smoke.test/');
  const samples = await page.evaluate(async () => {
    const T = await import('three');
    const { CloudsEffect } = await import('@takram/three-clouds');
    const renderer = new T.WebGLRenderer();
    const gl = renderer.getContext();
    const effect = new CloudsEffect();
    const pass = effect.shadowPass;
    const n = 8, layers = 3;
    pass.temporalPass = true;
    pass.setSize(n, n, layers);
    const tex = depth => {
      const t = new T.DataArrayTexture(new Float32Array(n * n * 4 * depth), n, n, depth);
      t.type = T.FloatType;
      t.needsUpdate = true;
      return t;
    };
    // Second half of input holds depth/velocity. No motion in this test.
    const input = tex(2 * layers), history = tex(layers);
    for (let layer = 0; layer < layers; ++layer) {
      for (let i = 0; i < n * n; ++i) {
        const j = 4 * (layer * n * n + i);
        input.image.data.set([1000 + layer * 100 + (i % 2) * 80, 0.125, 5, 3], j);
        history.image.data.set([1020 + layer * 100, 0.125, 5, 3], j);
        if (i === 2 * n + 2) history.image.data[j + layer] = [NaN, Infinity, -Infinity][layer];
      }
    }
    const u = pass.resolveMaterial.uniforms;
    u.inputBuffer.value = input;
    u.historyBuffer.value = history;
    u.varianceGamma.value = 4;
    u.temporalAlpha.value = 0.25;
    const target = pass.resolveRenderTarget;
    pass.resolvePass.render(renderer, null, target);
    const result = [];
    for (let layer = 0; layer < layers; ++layer) {
      const pixels = new Float32Array(n * n * 4);
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + layer);
      gl.readPixels(0, 0, n, n, gl.RGBA, gl.FLOAT, pixels);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('shadow attachment readback failed');
      const at = x => Array.from(pixels.slice((2 * n + x) * 4, (2 * n + x + 1) * 4));
      result.push({ finite: pixels.every(Number.isFinite), seeded: at(2), blended: at(4) });
    }
    renderer.setRenderTarget(null);
    input.dispose();
    history.dispose();
    effect.dispose();
    renderer.dispose();
    return result;
  });
  assert.deepEqual(errors, []);
  for (const [i, s] of samples.entries()) {
    assert.ok(s.finite, 'nonfinite history survived cascade ' + i);
    assert.deepEqual(s.seeded, [1000 + i * 100, 0.125, 5, 3]);
    assert.deepEqual(s.blended, [1015 + i * 100, 0.125, 5, 3]);
  }
  console.log('PASS shadow recovery and valid history blending across', samples.length, 'cascades');
} finally {
  await browser.close();
}
