import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  setAdapterTextureDownscale,
  surfacePixelsToNormalTexture,
  surfacePixelsToRoughnessTexture,
} from "../scene3d/adapter.js";

test("packed RGB normals end exactly at the view boundary, including 1-pixel maps", () => {
  for (const [w, h] of [[1, 1], [2, 1], [5, 7], [16, 16], [257, 128]]) {
    for (let offset = 0; offset < 4; offset++) {
      const bytes = new Uint8Array(offset + w * h * 3);
      const src = bytes.subarray(offset);
      for (let i = 0; i < src.length; i++) src[i] = i * 123 + offset;
      const expected = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        expected.set(src.subarray(3 * i, 3 * i + 3), 4 * i);
        expected[i * 4 + 3] = 255;
      }
      const tex = surfacePixelsToNormalTexture(src, w, h);
      src.fill(0);
      assert.deepEqual(tex.image.data, expected);
      assert.equal(tex.format, THREE.RGBAFormat);
      assert.equal(tex.colorSpace, THREE.NoColorSpace);
      assert.equal(tex.generateMipmaps, true);
      tex.dispose();
    }
  }
  assert.equal(surfacePixelsToNormalTexture(new Uint8Array(5), 1, 2), null);
});

test("downscaling samples the same normals from both layouts, including narrow and tiny maps", () => {
  try {
    for (const div of [1, 2, 3, 8]) {
      setAdapterTextureDownscale(div);
      for (const [w, h] of [[1, 1], [5, 3], [11, 9], [1, 50], [128, 2], [129, 257]]) {
        const pixels = w * h;
        const rgb = Uint8Array.from({ length: pixels * 3 }, (_, i) => i * 7);
        const rgba = Uint8Array.from({ length: pixels * 4 }, (_, i) =>
          i % 4 === 3 ? 255 : rgb[(i >>> 2) * 3 + i % 4]);
        const a = surfacePixelsToNormalTexture(rgb, w, h);
        const b = surfacePixelsToNormalTexture(rgba, w, h);
        assert.deepEqual(a.image, b.image);
        assert.equal(a.image.data.length, a.image.width * a.image.height * 4);
        a.dispose();
        b.dispose();
      }
    }
  } finally { setAdapterTextureDownscale(1); }
});

test("all 65,536 AO and contrast pairs match the scalar material curve", () => {
  const n = 256 * 256;
  const rough = Uint8Array.from({ length: n + 1 }, (_, i) => i - 1).subarray(1);
  const ao = Uint8Array.from({ length: n }, (_, i) => i >>> 8);
  const paired = surfacePixelsToRoughnessTexture(rough, 256, 256, ao);
  const solo = surfacePixelsToRoughnessTexture(rough, 256, 256, ao.subarray(1));
  assert.equal(paired.format, THREE.RGFormat);
  assert.equal(solo.format, THREE.RGBAFormat);
  assert.equal(paired.userData.__hbAoRoughness, true);
  const rg = new Uint8Array(n * 2);
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    rg[i * 2] = ao[i];
    rg[i * 2 + 1] = rgba[i * 4 + 1] = 255 - Math.round(rough[i] * 0.2);
    rgba[i * 4 + 3] = 255;
  }
  assert.deepEqual(paired.image.data, rg);
  assert.deepEqual(solo.image.data, rgba);
  paired.dispose();
  solo.dispose();
});
