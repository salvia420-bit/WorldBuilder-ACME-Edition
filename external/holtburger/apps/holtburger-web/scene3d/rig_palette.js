// Batch adjacent opaque character surfaces AFTER three sorts and culls them.
// Each draw keeps the original full-resolution texture objects, their samplers,
// the Standard shader and the exact draw order. Leave all gameplay meshes in
// place for selection, attachments, effects, depth passes and shadow casting.
import * as THREE from "three";
import { rustFlag } from "./rust/scene_core.js";

const PARTS = 16, MAPS = 8, MIN_PARTS = 3;
const MAX_VERTICES = 262144; // 9 MiB of packed attribute + index data per copy
const MAX_BUILDS = 4, RETAIN = 300;
const objectDefaults = THREE.Object3D.prototype, materialDefaults = THREE.Material.prototype;

function plain(attribute, size) {
  return attribute?.itemSize === size && attribute.array instanceof Float32Array &&
    !attribute.normalized && !attribute.isInterleavedBufferAttribute &&
    !attribute.isInstancedBufferAttribute && attribute.usage === THREE.StaticDrawUsage;
}

function eligible(item, guard) {
  const m = item.material, o = item.object;
  if (!m?.userData?.__paletteKey || o.userData?.partIndex == null ||
      !o.parent?.parent?.userData?.__entityInst || item.group !== null ||
      !o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh ||
      o.morphTargetInfluences !== undefined || o.receiveShadow || o.__hbWantCastShadow ||
      o.onBeforeRender !== objectDefaults.onBeforeRender || o.onAfterRender !== objectDefaults.onAfterRender ||
      !(o.matrixWorld.determinant() > 0)) return false;
  // Let the source draw finish its own asynchronous first link. This also
  // ensures that falling back to it during an effect cannot hide a part.
  if (guard && (m.__hbLinkOkOwner !== m || m.__hbLinkOk !== m.version || m.__hbLinkOkCombo !== guard.comboEpoch)) return false;
  if (!m.isMeshStandardMaterial || m.isMeshPhysicalMaterial || m.transparent || !m.visible ||
      m.onBeforeCompile !== materialDefaults.onBeforeCompile || m.onBeforeRender !== materialDefaults.onBeforeRender ||
      m.customProgramCacheKey !== materialDefaults.customProgramCacheKey ||
      m.side !== THREE.DoubleSide || m.flatShading || m.vertexColors || m.wireframe ||
      m.alphaTest || m.alphaToCoverage || m.alphaHash || m.polygonOffset || m.stencilWrite ||
      m.premultipliedAlpha || m.dithering || !m.colorWrite || !m.toneMapped || !m.fog ||
      !m.depthTest || !m.depthWrite || m.depthFunc !== THREE.LessEqualDepth ||
      m.clippingPlanes?.length || m.blending !== THREE.NormalBlending || m.opacity !== 1 ||
      m.color.r !== 1 || m.color.g !== 1 || m.color.b !== 1 ||
      m.emissive.r !== 0 || m.emissive.g !== 0 || m.emissive.b !== 0 || m.envMapIntensity !== 1 ||
      m.alphaMap || m.normalMap || m.roughnessMap || m.metalnessMap || m.aoMap ||
      m.displacementMap || m.lightMap || m.emissiveMap || m.bumpMap || m.envMap) return false;
  for (const name in m.defines) if (name !== "STANDARD") return false;
  const t = m.map;
  if (!t?.isDataTexture || t.channel !== 0 || !t.matrixAutoUpdate || t.rotation !== 0 ||
      t.offset.x !== 0 || t.offset.y !== 0 || t.repeat.x !== 1 || t.repeat.y !== 1) return false;
  const g = item.geometry, a = g.attributes;
  return !g.index && !g.isInstancedBufferGeometry && !g.morphAttributes.position &&
    !g.morphAttributes.normal && !g.morphAttributes.color &&
    g.drawRange.start === 0 && g.drawRange.count === Infinity &&
    plain(a.position, 3) && plain(a.normal, 3) && plain(a.uv, 2) &&
    a.position.count > 0 && a.position.count <= 4095 && a.position.count % 3 === 0 &&
    a.position.count === a.normal.count && a.position.count === a.uv.count;
}

// Keep texture derivatives defined across primitive boundaries. An implicit
// texture lookup in a non-uniform switch is undefined, and textureGrad changed
// the filtered texels in close-ups. Use constant sampler indices and select
// the result. The original sRGB decode, mipmaps and anisotropy still apply.
const sampleMaps = Array.from({ length: MAPS }, (_, i) => i === 0
  ? "vec4 texel = texture2D(hbMaps[0], vMapUv);"
  : `texel = mix(texel, texture2D(hbMaps[${i}], vMapUv), bvec4(vHbLayer == ${i}));`
).join("\n");
const programKey = () => `hb-rig-palette-${PARTS}-${MAPS}`;

function makeMesh(geometry, sources, maps) {
  const view = new Float32Array(PARTS * 16), world = new Float32Array(PARTS * 16);
  const normal = new Float32Array(PARTS * 9), surface = new Float32Array(PARTS * 2);
  const material = new THREE.MeshStandardMaterial({ map: maps[0], side: THREE.DoubleSide });
  material.customProgramCacheKey = programKey;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, {
      hbMaps: { value: maps }, hbView: { value: view }, hbWorld: { value: world },
      hbNorm: { value: normal }, hbRM: { value: surface },
    });
    shader.vertexShader = shader.vertexShader.replace("void main() {", `
      attribute float hbPart, hbLayer;
      uniform mat4 hbView[${PARTS}], hbWorld[${PARTS}];
      uniform mat3 hbNorm[${PARTS}];
      flat varying int vHbPart, vHbLayer;
      void main() {
        int hbI = int(hbPart);
        vHbPart = hbI;
        vHbLayer = int(hbLayer);
        #define modelViewMatrix hbView[hbI]
        #define modelMatrix hbWorld[hbI]
        #define normalMatrix hbNorm[hbI]
    `);
    shader.fragmentShader = shader.fragmentShader.replace("void main() {", `
      flat varying int vHbPart, vHbLayer;
      uniform sampler2D hbMaps[${MAPS}];
      uniform vec2 hbRM[${PARTS}];
      void main() {
    `).replace("#include <map_fragment>", `${sampleMaps}\n diffuseColor *= texel;`)
      .replace("#include <roughnessmap_fragment>", "float roughnessFactor = hbRM[vHbPart].x;")
      .replace("#include <metalnessmap_fragment>", "float metalnessFactor = hbRM[vHbPart].y;");
  };
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = material.name = "rig-palette";
  mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = mesh.frustumCulled = false;
  mesh.layers.enableAll();
  mesh.raycast = () => {};
  mesh.boundingSphere = new THREE.Sphere();
  const mv = new THREE.Matrix4(), nm = new THREE.Matrix3();
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    for (let i = 0; i < sources.length; ++i) {
      const { object, material } = sources[i];
      // Form the view-relative translation in JS double precision as three
      // does. A float multiply on the GPU wobbles at world coordinates ~49 km.
      mv.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
      nm.getNormalMatrix(mv);
      view.set(mv.elements, 16 * i);
      world.set(object.matrixWorld.elements, 16 * i);
      normal.set(nm.elements, 9 * i);
      surface[2 * i] = material.roughness;
      surface[2 * i + 1] = material.metalness;
    }
  };
  return mesh;
}

function build(rows, length, staging) {
  const xyz = new Float32Array(3 * length), normals = new Float32Array(3 * length);
  const uv = new Float32Array(2 * length), parts = new Uint8Array(length), layers = new Uint8Array(length);
  // PARTS * 4095 < 65535, including WebGL's reserved primitive restart index.
  const index = new Uint16Array(length), maps = [], sources = [];
  let first = 0;
  for (let i = 0; i < rows.length; ++i) {
    const { object, material, geometry } = rows[i], a = geometry.attributes;
    const last = first + a.position.count;
    let layer = maps.indexOf(material.map);
    if (layer === -1) layer = maps.push(material.map) - 1;
    xyz.set(a.position.array, first * 3);
    normals.set(a.normal.array, first * 3);
    uv.set(a.uv.array, first * 2);
    layers.fill(layer, first, last);
    parts.fill(i, first, last);
    for (let j = first; j < last; ++j) index[j] = j;
    sources.push({
      object, geometry, material, map: material.map, first, last,
      p: a.position, n: a.normal, t: a.uv,
      pv: a.position.version, nv: a.normal.version, tv: a.uv.version,
    });
    first = last;
  }
  while (maps.length < MAPS) maps.push(maps[maps.length - 1]);
  const g = new THREE.BufferGeometry();
  g.setIndex(new THREE.BufferAttribute(index, 1).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute("position", new THREE.BufferAttribute(xyz, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setAttribute("hbPart", new THREE.BufferAttribute(parts, 1));
  g.setAttribute("hbLayer", new THREE.BufferAttribute(layers, 1));
  const mesh = makeMesh(g, sources, maps);
  const item = { object: mesh, geometry: g, material: mesh.material, group: null };
  const batch = { item, mesh, order: sources.slice(), sources, length };
  // r184 uploads attributes in projectObject, before checking material.visible.
  // Wait for an actual upload before inserting this draw into a sorted list.
  mesh.material.visible = false;
  g.attributes.position.onUpload(() => { mesh.userData.uploaded = true; });
  staging.add(mesh);
  return batch;
}

function matches(source, item) {
  const g = item.geometry, a = g.attributes;
  return source && source.object === item.object && source.material === item.material &&
    source.map === item.material.map && source.geometry === g &&
    source.p === a.position && source.pv === a.position.version &&
    source.n === a.normal && source.nv === a.normal.version &&
    source.t === a.uv && source.tv === a.uv.version;
}

function matchOrder(batch, rows, stats) {
  if (!batch || batch.sources.length !== rows.length) return false;
  let changed = false;
  for (let i = 0; i < rows.length; ++i) {
    const src = batch.order[i], item = rows[i];
    if (src.object !== item.object) changed = true;
    else if (!matches(src, item)) return false;
  }
  if (!changed) return true;
  // A turn or pose can swap surfaces that share a material. Re-index the
  // triangles in three's new order, even if the switch seems harmless.
  for (const row of rows) {
    if (!matches(batch.sources.find(s => s.object === row.object), row)) return false;
  }
  const index = batch.item.geometry.index;
  let k = 0;
  for (let i = 0; i < rows.length; ++i) {
    const src = batch.sources.find(s => s.object === rows[i].object);
    batch.order[i] = src;
    for (let j = src.first; j < src.last; ++j) index.array[k++] = j;
  }
  index.needsUpdate = true;
  stats.reorders += 1;
  return true;
}

export function installRigPalette(renderer, scene) {
  const caps = renderer?.capabilities;
  if (!scene || !renderer?.__hbDepthBand || !(caps?.maxVertexUniforms >= 384) || !rustFlag("rigPalette", true)) return null;
  // index.js raises three's texture unit allocator to the combined limit.
  // Check the fragment limit itself. Leave room for the environment, DFG
  // lookup and directional shadow cascades alongside the eight character maps.
  const gl = renderer.getContext?.();
  const units = gl?.getParameter?.(gl.MAX_TEXTURE_IMAGE_UNITS) ?? caps.maxTextures;
  if (!(units >= MAPS + 8)) return null;
  if (renderer.__hbRigPalette) return renderer.__hbRigPalette;
  const cache = new Map(), owned = new WeakSet(), staging = new THREE.Group();
  const run = [], maps = [], replacements = [];
  const stats = { frames: 0, builds: 0, disposed: 0, reorders: 0, vertices: 0, waits: 0, last: 0, errors: 0 };
  let builds = 0, vertices = 0, hash = 0;
  let off = false;
  const enabled = (target, camera) => !off && target === scene && !scene.overrideMaterial &&
    camera?.isPerspectiveCamera && !camera.isArrayCamera && !renderer.xr?.isPresenting;
  function free(batch) {
    if (!batch) return;
    const { mesh, length } = batch;
    owned.delete(mesh);
    renderer.__hbAsyncLink?.cancelReplacement(mesh.material);
    mesh.removeFromParent();
    mesh.material.dispose();
    mesh.geometry.dispose();
    stats.vertices -= length;
    stats.disposed += 1;
  }
  function clear() {
    for (const entry of cache.values()) free(entry.batch);
    cache.clear();
    stats.last = 0;
  }
  function resetRun() {
    vertices = hash = maps.length = run.length = 0;
  }
  function expire(entry, key) {
    // Keep previously seen subsets through a camera turn. A despawn ends
    // their lifetime immediately. Under pressure release hidden runs sooner.
    const age = stats.frames - entry.last;
    const limit = stats.vertices > MAX_VERTICES * 0.75 ? 30 : RETAIN;
    if (age > 0 && (entry.owner._disposed || entry.owner._leftWorld || age > (entry.batch ? limit : 1))) {
      free(entry.batch);
      cache.delete(key);
    }
  }
  function replacement(camera) {
    const frame = stats.frames;
    let entry = cache.get(hash);
    if (!entry) {
      const owner = run[0].object.parent.parent.userData.__entityInst;
      entry = { batch: null, owner, last: frame, since: frame, next: 0 };
      cache.set(hash, entry);
      return null;
    }
    // A hash collision must never free or reuse a batch already submitted
    // this frame. All draws also require a full source match below.
    if (entry.last === frame || entry.owner !== run[0].object.parent.parent.userData.__entityInst) return null;
    if (entry.last !== frame - 1) entry.since = frame;
    entry.last = frame;
    let batch = entry.batch;
    if (!matchOrder(batch, run, stats)) {
      if (entry.since + 3 > frame || frame < entry.next || builds >= MAX_BUILDS ||
          stats.vertices + vertices - (batch?.length || 0) > MAX_VERTICES) return null;
      free(batch);
      entry.batch = null;
      batch = entry.batch = build(run, vertices, staging);
      owned.add(batch.mesh);
      stats.vertices += vertices;
      stats.builds += 1;
      builds += 1;
      entry.next = frame + 12;
    }
    const ready = renderer.__hbAsyncLink?.prepareReplacement(batch.mesh, camera, scene) ?? true;
    if (!ready || !batch.mesh.userData.uploaded) {
      stats.waits += 1;
      return null;
    }
    return batch.item;
  }
  function flush(camera, end) {
    if (!run.length) return;
    const item = run.length >= MIN_PARTS && replacement(camera);
    if (item) replacements.push(end - run.length, end, item);
    resetRun();
  }
  function compact(target, camera, opaque) {
    if (!enabled(target, camera)) return;
    stats.frames += 1;
    builds = 0;
    const asyncLink = renderer.__hbAsyncLink;
    const guard = asyncLink?.off ? null : asyncLink;
    try {
      for (let i = staging.children.length - 1; i >= 0; --i) {
        const o = staging.children[i];
        if (!o.userData.uploaded) continue;
        o.removeFromParent();
        o.material.visible = true;
      }
      for (let i = 0; i < opaque.length; ++i) {
        const item = opaque[i];
        if (!eligible(item, guard)) {
          if (run.length) flush(camera, i);
          continue;
        }
        const o = item.object, map = item.material.map;
        if (run.length && (run.length >= PARTS || run[0].object.parent.parent !== o.parent.parent ||
            run[0].groupOrder !== item.groupOrder || run[0].renderOrder !== item.renderOrder ||
            (maps.length === MAPS && !maps.includes(map)))) flush(camera, i);
        if (!maps.includes(map)) maps.push(map);
        // Sum mixed object IDs so a new sort order finds the same buffers.
        const id = Math.imul(o.id, 0x9e3779b1);
        hash = (hash + Math.imul(id ^ (id >>> 16), 0x85ebca6b)) | 0;
        vertices += item.geometry.attributes.position.count;
        run.push(item);
      }
      flush(camera, opaque.length);
      cache.forEach(expire);
      // Commit only after a complete, successful walk. On a failure the
      // renderer still has the untouched list for this and subsequent frames.
      stats.last = 0;
      if (replacements.length) {
        let read = replacements[0], write = read;
        for (let i = 0; i < replacements.length; i += 3) {
          while (read < replacements[i]) opaque[write++] = opaque[read++];
          opaque[write++] = replacements[i + 2];
          read = replacements[i + 1];
        }
        while (read < opaque.length) opaque[write++] = opaque[read++];
        stats.last = opaque.length - write;
        opaque.length = write;
      }
    } catch (error) {
      off = true;
      stats.errors += 1;
      clear();
      console.warn("[rigPalette] falling back to individual draws", error);
    } finally {
      replacements.length = 0;
      resetRun();
    }
  }
  const api = {
    stage(target, camera) {
      if (!staging.children.length || staging.parent || !enabled(target, camera)) return null;
      scene.add(staging);
      return staging;
    },
    compact, clear, stats,
    owns: mesh => owned.has(mesh),
    get off() { return off; },
    set off(value) { off = !!value; if (off) clear(); },
    dispose() {
      clear();
      renderer.domElement?.removeEventListener?.("webglcontextrestored", clear);
      if (renderer.__hbRigPalette === api) delete renderer.__hbRigPalette;
      if (globalThis.window?.__rigPalette === api) delete window.__rigPalette;
    },
  };
  renderer.__hbRigPalette = api;
  renderer.domElement?.addEventListener?.("webglcontextrestored", clear);
  if (typeof window !== "undefined") window.__rigPalette = api;
  return api;
}
