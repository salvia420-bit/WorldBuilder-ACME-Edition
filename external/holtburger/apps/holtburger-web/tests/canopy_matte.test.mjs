import { test } from "node:test";
import assert from "node:assert/strict";
import * as T from "three";
import { canopyMatte } from "../scene3d/vfx/components/index.js";
import { fragEntriesForDescriptor } from "../scene3d/vfx/frag_attach.js";
import { makeArrayMaterial } from "../scene3d/static_atlas.js";
import { __setStatArrayMergeForTest, rememberStatArrayVariant, statArrayVariantToken } from "../scene3d/static_array_pool.js";
import { installVfxComponentPatch } from "../scene3d/materials.js";

const tree = { componentIds: new Set(["deformation.windBend"]) };
const entries = fragEntriesForDescriptor(tree, 0x020007d4);
const shader = () => ({
  vertexShader: T.ShaderLib.standard.vertexShader,
  fragmentShader: T.ShaderLib.standard.fragmentShader,
  uniforms: {},
});

test("only the white-matte tree receives the colour correction, alongside its wind", () => {
  assert.deepEqual(entries.map(e => e.comp.id), ["deformation.windSwayGpu", "texture.canopyMatte"]);
  assert.equal(fragEntriesForDescriptor(tree, 0x020007d9).some(e => e.comp === canopyMatte), false);
  assert.equal(fragEntriesForDescriptor(tree, 0x02000842).some(e => e.comp === canopyMatte), false);
});

test("colour and emission share a corrected sample without changing alpha", () => {
  const map = new T.Texture();
  const material = new T.MeshStandardMaterial({ map, emissiveMap: map });
  const src = shader();
  canopyMatte.inject(src, { material });
  const first = src.fragmentShader;
  assert.match(first, /hbLeafWhite/);
  assert.match(first, /totalEmissiveRadiance \*= sampledDiffuseColor.rgb/);
  assert.doesNotMatch(first, /sampledDiffuseColor.a\s*=/);
  assert.match(first, /#include <alphatest_fragment>/);
  canopyMatte.inject(src, { material });
  assert.equal(src.fragmentShader, first);
  const separate = shader();
  material.emissiveMap = new T.Texture();
  canopyMatte.inject(separate, { material });
  assert.match(separate.fragmentShader, /#include <emissivemap_fragment>/);
});

test("the array material applies the repair after its layer sample", () => {
  __setStatArrayMergeForTest(true);
  try {
    for (const nra of [null, new T.DataArrayTexture()]) {
      const mat = makeArrayMaterial(new T.DataArrayTexture(), "0|0.5|1|1|w", nra);
      mat.userData.__vfxSetKey = entries.map(e => e.comp.id).join("+");
      rememberStatArrayVariant(mat, entries);
      const token = statArrayVariantToken(mat);
      assert.equal(token.setKey, mat.userData.__vfxSetKey);
      for (const { comp, config } of token.entries) installVfxComponentPatch(mat, comp, config, {});
      const src = shader();
      mat.onBeforeCompile(src);
      const f = src.fragmentShader;
      assert.match(f, /vec4 sampledDiffuseColor = textureGrad[\s\S]*hbLeafWhite[\s\S]*diffuseColor \*= sampledDiffuseColor;/);
      assert.match(src.vertexShader, /uWindAmp/);
      assert.equal((f.match(/float hbLeafWhite/g) ?? []).length, 1);
    }
  } finally {
    __setStatArrayMergeForTest(undefined);
  }
});
