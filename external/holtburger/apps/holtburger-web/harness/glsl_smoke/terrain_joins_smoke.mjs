// Compare the actual vertex shader outputs where two levels meet.
// HB_CHROME and HB_PLAYWRIGHT_CORE can point at a local browser install.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { selectNodes, WORLD_VERTEX_GLSL } from "../../scene3d/world_terrain.js";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.HB_PLAYWRIGHT_CORE || process.env.PLAYWRIGHT_CORE || "playwright-core");

function sharedEdges(eye, range) {
  const [x, y, z] = eye;
  const nodes = selectNodes({ x, y, z }, { r0: range });
  const rows = [];
  let twoLevels = 0;
  function put(n, x, y) {
    const dx = (x - n.x0) * 32 / n.size;
    const dy = (y - n.y0) * 32 / n.size;
    rows.push(n.x0, n.y0, n.size, n.level, Math.floor(dx), Math.floor(dy));
  }
  for (const a of nodes) for (const b of nodes) {
    if (a.level >= b.level) continue;
    const x = Math.max(a.x0, b.x0), y = Math.max(a.y0, b.y0);
    const w = Math.min(a.x0 + a.size, b.x0 + b.size) - x;
    const h = Math.min(a.y0 + a.size, b.y0 + b.size) - y;
    if (!((w === 0 && h === a.size) || (h === 0 && w === a.size))) continue;
    if (b.level === a.level + 2) twoLevels++;
    for (let j = 0; j <= 32; j++) {
      // Every fine vertex is beyond its own level range on this edge.
      // Odd indices collapse toward the lower shared vertex.
      put(a, x + w * j / 32, y + h * j / 32);
      put(b, x + w * j / 32, y + h * j / 32);
    }
  }
  return { eye, range, rows, twoLevels };
}

const cases = [
  sharedEdges([17707.7, 7835.6, 1798.5], 2304), // mountain pass
  sharedEdges([16215.87, 51745.24, 2480], 2304), // open sea
  sharedEdges([13781, 7839, 1195], 800), // two different parent levels
  sharedEdges([17888, 90472, 650], 1536), // Dericost
];
assert.ok(cases[2].twoLevels > 0);
const browser = await chromium.launch({
  executablePath: process.env.HB_CHROME || undefined,
  headless: true,
  args: ["--mute-audio", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage();
  const stats = await page.evaluate(({ vertex, cases }) => {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) throw Error("WebGL2 is required");
    const program = gl.createProgram();
    function add(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, "#version 300 es\n" + source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    add(gl.VERTEX_SHADER, "uniform mat4 modelViewMatrix, projectionMatrix; in vec3 position;\n" + vertex);
    add(gl.FRAGMENT_SHADER, "precision highp float; out vec4 color; void main(){ color = vec4(1.0); }");
    gl.transformFeedbackVaryings(program, ["vWorldXy", "vWorldZ", "vAcNormal"], gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    // Non-planar terrain gives the two sides different elevations and
    // normals if either vertex uses the wrong spacing or morph factor.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    const data = new Uint8Array(2041 * 2041);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7919 ^ i >>> 8) & 255;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 2041, 2041, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const loc = name => gl.getUniformLocation(program, name);
    gl.uniform1fv(loc("uHeightTable[0]"), Float32Array.from({ length: 256 }, (_, i) => 2 * i));
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    for (const [name, size, offset] of [["aNode", 4, 0], ["position", 2, 16]]) {
      const i = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size, gl.FLOAT, false, 24, offset);
    }
    gl.enable(gl.RASTERIZER_DISCARD);
    const dst = gl.createBuffer();
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, dst);
    return cases.map(({ eye, range, rows }) => {
      gl.uniform3fv(loc("uCamAc"), eye);
      gl.uniform1f(loc("uRange0"), range);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(rows), gl.STATIC_DRAW);
      const out = new Float32Array(rows.length);
      gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, out.byteLength, gl.STREAM_READ);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, rows.length / 6);
      gl.endTransformFeedback();
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
      if (gl.getError()) throw Error("Terrain vertex readback failed");
      let gaps = 0, seams = 0, raised = 0;
      for (let i = 0; i < out.length; i += 12) {
        if (out[i + 2] > 0) raised++;
        for (let j = 0; j < 6; j++) {
          if (out[i + j] === out[i + 6 + j]) continue;
          if (j < 3) gaps++;
          else seams++;
        }
      }
      return { vertices: rows.length / 12, gaps, seams, raised };
    });
  }, { vertex: WORLD_VERTEX_GLSL, cases });
  for (const test of stats) {
    console.log(test);
    assert.ok(test.vertices > 0 && test.raised > 0);
    assert.equal(test.gaps, 0, "shared edge positions");
    assert.equal(test.seams, 0, "shared edge normals");
  }
} finally {
  await browser.close();
}
