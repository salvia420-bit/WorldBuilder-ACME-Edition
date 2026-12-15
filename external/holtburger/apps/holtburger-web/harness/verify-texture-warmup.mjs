// Run on an idle outdoor test client. Use fresh array objects and an
// isolated WebGL context. Nothing is written back to the live scene.
import * as THREE from "three";
import { bc7LayerStagingSafe, makeBc7ArrayTexture } from "../scene3d/bc7_textures.js";
import { staticArraysForMaterial } from "../scene3d/static_atlas.js";
import { createTextureWarmup } from "../scene3d/texture_warmup.js";

function copyArray(source) {
  const { width, height, depth, data } = source.image;
  let tex;
  if (source.isCompressedArrayTexture) {
    tex = makeBc7ArrayTexture(width, height, depth, {
      mipChain: source.mipmaps.length > 1,
      colorSpace: source.colorSpace,
    });
    for (const [i, mip] of tex.mipmaps.entries()) {
      mip.data = source.mipmaps[i].data;
    }
  } else {
    tex = new THREE.DataArrayTexture(data, width, height, depth);
    tex.needsUpdate = true;
  }
  for (let k = 0; k < depth; k++) tex.addLayerUpdate(k);
  return tex;
}

// Sample every level of every layer, including those smaller than a block.
const TILE = 32;
function sampler() {
  return new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: { atlas: { value: null } },
    vertexShader: `
      in vec3 position;
      void main() { gl_Position = vec4(position, 1.); }
    `,
    fragmentShader: `
      precision highp float;
      precision highp int;
      uniform highp sampler2DArray atlas;
      out vec4 color;
      void main() {
        ivec2 tile = ivec2(gl_FragCoord.xy) / ${TILE};
        vec2 uv = fract(gl_FragCoord.xy / ${TILE}.0);
        vec2 dims = vec2(textureSize(atlas, tile.x).xy);
        color = texelFetch(atlas, ivec3(ivec2(uv * dims), tile.y), tile.x);
      }
    `,
  });
}

function compare(renderer, source) {
  const { width, height, depth } = source.image;
  const mips = Math.max(source.mipmaps.length, 1);
  const w = TILE * mips,
    h = TILE * depth;
  const camera = new THREE.PerspectiveCamera();
  const scene = new THREE.Scene();
  const target = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), sampler());
  quad.frustumCulled = false;
  scene.add(quad);
  const roots = { staticsGroup: new THREE.Group() };
  const dummy = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial());
  roots.staticsGroup.add(dummy);
  function capture(stop) {
    const tex = copyArray(source);
    try {
      let now = 0;
      const job = createTextureWarmup(renderer, roots, {
        minimum: 4096,
        now: () => now,
        startMs: 500,
        limit: 256 * 1024 * 1024,
        maxTexture: width * height * (tex.isCompressedArrayTexture ? 2 : 4),
        arraysForMaterial: () => ({ diff: tex }),
        canSlice: bc7LayerStagingSafe,
      });
      for (let i = 0; i < 25 + stop; i++) {
        job.tick(camera);
        now += 20;
      }
      if (job.stats.slices !== stop || job.stats.errors)
        throw new Error("Unexpected staged layer count");
      // Bind for an ordinary draw while the remaining layers are still dirty.
      quad.material.uniforms.atlas.value = tex;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      const bytes = new Uint8Array(w * h * 4);
      renderer.readRenderTargetPixels(target, 0, 0, w, h, bytes);
      if (renderer.getContext().getError() !== 0 || tex.layerUpdates.size)
        throw new Error("Incomplete upload");
      return bytes;
    } finally {
      tex.dispose();
    }
  }
  try {
    const baseline = capture(0);
    const colors = new Set(new Uint32Array(baseline.buffer));
    if (colors.size < 2) throw new Error("Empty sample");
    const checks = [];
    for (const stop of new Set([1, depth - 1, depth])) {
      const after = capture(stop);
      const first = baseline.findIndex((v, i) => v !== after[i]);
      if (first !== -1) throw new Error(`First changed channel ${first} after layer ${stop}`);
      checks.push({ stop, pixels: after.length / 4 });
    }
    return {
      width,
      height,
      depth,
      mips,
      colors: colors.size,
      compressed: !!source.isCompressedArrayTexture,
      checks,
    };
  } finally {
    renderer.setRenderTarget(null);
    target.dispose();
    dummy.material.dispose();
    dummy.geometry.dispose();
    quad.material.dispose();
    quad.geometry.dispose();
  }
}

export function verifyTextureWarmup(live) {
  const sources = new Map();
  live.scene.traverse((o) => {
    const list = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of list) {
      const pair = staticArraysForMaterial(m);
      for (const tex of [pair?.diff, pair?.nra]) {
        if (!tex || tex.generateMipmaps || !(tex.isCompressedArrayTexture || tex.isDataArrayTexture))
          continue;
        const { width, height, depth } = tex.image;
        if (depth < 2 || depth > 6 || width < 512 || height < 512) continue;
        const key = [!!tex.isCompressedArrayTexture, width, height, depth].join("-");
        if (!sources.has(key)) sources.set(key, tex);
      }
    }
  });
  const renderer = new THREE.WebGLRenderer();
  try {
    const results = [];
    for (const compressed of [true, false]) {
      const part = [...sources.values()]
        .filter((t) => !!t.isCompressedArrayTexture === compressed)
        .sort((a, b) => b.image.width - a.image.width || b.image.depth - a.image.depth);
      for (const tex of part.slice(0, 4)) results.push(compare(renderer, tex));
    }
    if (!results.length) throw new Error("No test arrays loaded");
    if (renderer.info.memory.textures !== 0) throw new Error("Temporary textures still allocated");
    return results;
  } finally {
    renderer.dispose();
    renderer.forceContextLoss();
  }
}
