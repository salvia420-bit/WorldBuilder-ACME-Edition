// The Ithaenc canopy (setup 0x020007D4) has a white matte on both
// surfaces of its trunk-and-leaf texture. In the smaller mip levels and
// between texels the matte tints the RGB even when the alpha is correct.
// Treat low-coverage, nearly white samples as leaf edges. Leave the
// silhouette, solid bark, leaf detail and the independent shadow map alone.
import { registerComponent } from "../registry.js";

// Linear-light RGB of the interior leaves. Fade out before full coverage.
const repair = `
  float hbLeafWhite = min(sampledDiffuseColor.r, min(sampledDiffuseColor.g, sampledDiffuseColor.b));
  float hbLeafMix = smoothstep(0.030, 0.16, hbLeafWhite)
    * (1.0 - smoothstep(0.79, 0.995, sampledDiffuseColor.a));
  sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, vec3(0.125, 0.20, 0.022), hbLeafMix);
`;

export const canopyMatte = registerComponent({
  id: "texture.canopyMatte",
  family: "texture",
  channel: "albedo",
  mech: "frag",
  reads: ["surface"],
  writes: ["materialUniform"],
  deterministic: true,
  lightCountDelta: 0,
  cacheKeyScope: "set",
  defaults: {},
  linkVariant: () => "",

  inject(shader, { material } = {}) {
    let fs = shader.fragmentShader;
    if (!fs || fs.includes("hbLeafWhite")) return;
    const chunk = "#include <map_fragment>";
    const multiply = "diffuseColor *= sampledDiffuseColor;";
    if (fs.includes(chunk)) {
      fs = fs.replace(chunk, `
        vec3 hbLeafBase = diffuseColor.rgb;
        ${chunk}
        #ifdef USE_MAP
          ${repair}
          diffuseColor.rgb = hbLeafBase * sampledDiffuseColor.rgb;
        #endif
      `);
    } else if (fs.includes(multiply)) {
      // Parallax and array materials replace the map chunk with a textureGrad
      // lookup. Run just before the multiply, using that same filtered sample.
      fs = fs.replace(multiply, repair + multiply);
    } else {
      return;
    }
    if (material?.map && material.map === material.emissiveMap) {
      fs = fs.replace("#include <emissivemap_fragment>", `
        #if defined(USE_MAP) && defined(USE_EMISSIVEMAP)
          totalEmissiveRadiance *= sampledDiffuseColor.rgb;
        #endif
      `);
    }
    shader.fragmentShader = fs;
  },
});
