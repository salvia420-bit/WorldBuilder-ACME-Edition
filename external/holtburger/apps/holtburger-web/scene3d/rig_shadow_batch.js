// AC rigs have separate meshes under independently animated part groups.
// Leave picking and colour draws alone. To cast a directional shadow a
// solid surface needs only positions and the index of the current pose.
import * as THREE from "three";

const MAX_PARTS = 32;
const MIN_SURFACES = 4;

function solid(o) {
  if (o.userData?.partIndex == null || !o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.isSkinnedMesh ||
      o.customDepthMaterial !== undefined || o.morphTargetInfluences !== undefined ||
      o.onBeforeShadow !== THREE.Object3D.prototype.onBeforeShadow ||
      o.onAfterShadow !== THREE.Object3D.prototype.onAfterShadow) return false;
  const m = o.material;
  if (!m || !m.visible || m.side !== THREE.DoubleSide || m.shadowSide != null ||
      m.transparent || m.alphaTest || m.alphaToCoverage || m.alphaHash || m.wireframe ||
      m.displacementMap || m.clipShadows || m.clippingPlanes?.length) return false;
  const g = o.geometry, p = g?.attributes.position;
  if (o.boundingSphere !== undefined || !p || !p.count || p.itemSize !== 3 || p.isInterleavedBufferAttribute ||
      !(p.array instanceof Float32Array) || p.normalized || g.isInstancedBufferGeometry ||
      g.drawRange.start !== 0 || g.drawRange.count !== Infinity) return false;
  const count = g.index ? g.index.count : p.count;
  return count > 0 && count <= 32768 && count % 3 === 0;
}

function build(parts) {
  let length = 0;
  const sources = parts.map(o => {
    const g = o.geometry, { index } = g, position = g.attributes.position;
    length += index ? index.count : position.count;
    return { o, g, position, index, version: position.version, indexVersion: index?.version };
  });
  // Source geometry can be shared by multiple characters.
  const xyz = new Float32Array(length * 3), part = new Uint8Array(length);
  let cursor = 0;
  for (let k = 0; k < sources.length; ++k) {
    const { index, position } = sources[k];
    const src = position.array;
    if (index) {
      for (let i = 0; i < index.count; ++i) {
        const offset = index.getX(i) * 3;
        xyz[cursor * 3] = src[offset];
        xyz[cursor * 3 + 1] = src[offset + 1];
        xyz[cursor * 3 + 2] = src[offset + 2];
        part[cursor++] = k;
      }
    } else {
      xyz.set(src, cursor * 3);
      part.fill(k, cursor, cursor + position.count);
      cursor += position.count;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(xyz, 3));
  geometry.setAttribute("hbPart", new THREE.BufferAttribute(part, 1));
  const pose = new Float32Array(16 * MAX_PARTS);
  const mat = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide });
  mat.onBeforeCompile = shader => {
    shader.uniforms.hbView = { value: pose };
    shader.vertexShader = `attribute float hbPart;
      uniform mat4 hbView[${MAX_PARTS}];
    ` + shader.vertexShader.replace("#include <project_vertex>", `
      vec4 mvPosition = hbView[int(hbPart)] * vec4(transformed, 1.0);
      gl_Position = projectionMatrix * mvPosition;
    `);
  };
  const mesh = new THREE.Mesh(geometry, mat);
  mesh.name = "rig-solid-shadow";
  mesh.castShadow = true;
  mesh.customDepthMaterial = mat;
  mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
  mesh.boundingSphere = new THREE.Sphere();
  const mv = new THREE.Matrix4();
  mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => {
    // Match WebGLShadowMap's CPU multiply. Subtracting world coordinates
    // on the GPU loses precision at 48 km from the origin.
    for (let k = 0; k < sources.length; ++k) {
      mv.multiplyMatrices(shadowCamera.matrixWorldInverse, sources[k].o.matrixWorld);
      pose.set(mv.elements, k * 16);
    }
  };
  return { sources, mesh };
}

function matches(entry, parts) {
  const a = entry.sources;
  if (a.length !== parts.length) return false;
  for (let i = 0; i < a.length; ++i) {
    const s = a[i], g = parts[i].geometry;
    if (s.o !== parts[i] || g !== s.g || g.attributes.position !== s.position ||
        s.position.version !== s.version || g.index !== s.index || g.index?.version !== s.indexVersion) return false;
  }
  return true;
}

function dispose(entry) {
  entry.mesh.geometry.dispose();
  entry.mesh.material.dispose();
}

// Compact the layer-tested list before three renders the shadow maps.
// Cutouts, swaying meshes, held items and custom depth keep their draws.
export function createRigShadowBatch() {
  const cache = new Map();
  const parts = [], other = [], sphere = new THREE.Sphere();
  let frame = 0;

  function group() {
    const first = parts[0];
    let entry = cache.get(first);
    if (!entry || !matches(entry, parts)) {
      if (entry) {
        cache.delete(first);
        dispose(entry);
      }
      entry = build(parts);
      cache.set(first, entry);
    }
    entry.frame = frame;
    const mesh = entry.mesh;
    mesh.layers.mask = first.layers.mask;
    mesh.frustumCulled = true;
    mesh.boundingSphere.makeEmpty();
    for (let i = 0; i < parts.length; ++i) {
      const o = parts[i];
      if (!o.frustumCulled) { mesh.frustumCulled = false; break; }
      if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
      sphere.copy(o.geometry.boundingSphere).applyMatrix4(o.matrixWorld);
      mesh.boundingSphere.union(sphere);
    }
    return mesh;
  }

  function compact(list) {
    // The caster walk falls back to three on exceptions. Never carry the
    // previous walk's partially collected parts into the next shadow map.
    parts.length = other.length = 0;
    frame++;
    let write = 0;
    const n = list.length;
    for (let i = 0; i < n;) {
      const o = list[i];
      const root = o.userData?.partIndex != null && o.parent?.parent;
      if (!root || !root.userData?.__entityInst) {
        list[write++] = o;
        i++;
        continue;
      }
      const start = i;
      do {
        const p = list[i++];
        if (solid(p)) parts.push(p);
        else other.push(p);
      } while (i < n && list[i].parent?.parent === root && parts.length < MAX_PARTS);
      if (parts.length < MIN_SURFACES) {
        for (let j = start; j < i; ++j) list[write++] = list[j];
      } else {
        list[write++] = group();
        for (let j = 0; j < other.length; ++j) list[write++] = other[j];
      }
      parts.length = other.length = 0;
    }
    list.length = write;
    // Permit brief occlusion without allocating and uploading again.
    for (const [first, entry] of cache) {
      if (entry.frame === frame || (entry.frame + 30 >= frame && first.parent?.parent?.parent)) continue;
      dispose(entry);
      cache.delete(first);
    }
    return n - write;
  }

  function clear() {
    for (const entry of cache.values()) dispose(entry);
    cache.clear();
    parts.length = other.length = 0;
  }

  return { compact, clear };
}
