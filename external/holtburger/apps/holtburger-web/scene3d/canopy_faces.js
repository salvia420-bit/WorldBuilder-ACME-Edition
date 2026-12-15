// Some tree setups place multiple canopy parts on the very same triangles.
// For example 0x020002d7 has 25 pairs with equal positions, UVs and cutout
// texture but different surface IDs / normals. Both sides already draw. A
// depth tie picks the lighting of whichever part happens to draw last.
import { BufferAttribute, DoubleSide } from "three";

const variants = new WeakMap();

// Only ordinary opaque, two-sided cutouts with a resolved retail texture.
// A decal, a tinted overlay, a different UV seam or a separate LOD must
// remain independent. The wind displacement is shared by the whole setup.
function candidate(group, materials) {
  if (!group.doubleSided || !group.surfaceDid) return null;
  const g = group.geometry;
  const a = g?.attributes;
  if (!a || a.position?.itemSize !== 3 || a.uv?.itemSize !== 2 ||
      g.groups.length || Object.keys(g.morphAttributes).length ||
      Object.keys(a).some(k => !["position", "uv", "normal"].includes(k) || a[k].isInterleavedBufferAttribute)) return null;
  const count = g.index?.count ?? a.position.count;
  if (!count || count % 3 || count > 6144 || g.drawRange.start || g.drawRange.count < count) return null;
  const m = materials.getCached(group.surfaceDid);
  const tex = m?.userData?.__texRsId;
  if (!tex || !m.map || m.side !== DoubleSide || !m.depthWrite || !m.depthTest || !m.colorWrite ||
      m.transparent || m.opacity !== 1 || !m.alphaTest || m.polygonOffset || m.displacementMap ||
      m.vertexColors || m.map.channel !== 0) return null;
  // Some retail leaves (e.g. 0x08000012) light themselves with their own
  // albedo. This changes the shading of a coincident face, not its coverage.
  // Separate emission textures, overlays and coloured lights stay independent.
  if ((m.emissiveMap || m.emissive?.getHex()) &&
      !(m.userData.__surfaceLuminosity > 0 && m.emissiveMap === m.map &&
        m.emissive?.getHex() === 0xffffff)) return null;
  return { group, count, tex, m };
}

function coversCutout(a, b) {
  const x = a.m, y = b.m;
  // Texture previews and the full clip map can be loaded in either order.
  // Keep a superset of the alpha-tested pixels. Never cut holes in the crown
  // when the larger part uses a stricter threshold than the smaller one.
  return a.tex === b.tex && x.alphaTest <= y.alphaTest && x.color.equals(y.color) &&
    x.userData.surfaceTypeFlags === y.userData.surfaceTypeFlags &&
    x.map.wrapS === y.map.wrapS && x.map.wrapT === y.map.wrapT && x.map.flipY === y.map.flipY &&
    x.map.offset.equals(y.map.offset) && x.map.repeat.equals(y.map.repeat) &&
    x.map.rotation === y.map.rotation && x.map.center.equals(y.map.center);
}

function triangle(g, i) {
  const { position: p, uv } = g.attributes;
  const corners = [];
  for (let j = i; j < i + 3; ++j) {
    const k = g.index ? g.index.array[j] : j;
    corners.push([p.getX(k), p.getY(k), p.getZ(k), uv.getX(k), uv.getY(k)].join(","));
  }
  return corners.sort().join("|");
}

function subset(group, keep, removed) {
  const source = group.geometry;
  // The source belongs to the static geometry cache and may already be
  // attached elsewhere. Keep its buffers, bounds and disposal path intact.
  const g = source.clone();
  if (source.index) {
    const idx = source.index.array;
    g.setIndex(new BufferAttribute(new idx.constructor(keep.map(i => idx[i])), 1));
  } else {
    // Preserve the non-indexed layout of the runtime decoder. BatchedMesh
    // cannot mix indexed and unindexed geometry within a surface bucket.
    for (const [name, attr] of Object.entries(source.attributes)) {
      const n = attr.itemSize, out = new attr.array.constructor(keep.length * n);
      for (let i = 0; i < keep.length; i++) {
        const offset = keep[i] * n;
        out.set(attr.array.subarray(offset, offset + n), i * n);
      }
      g.setAttribute(name, new BufferAttribute(out, n, attr.normalized));
    }
  }
  g.userData = { ...source.userData };
  if (g.userData.__statContentKey) g.userData.__statContentKey += "|trim:" + removed.join(".");
  source.addEventListener("dispose", () => g.dispose());
  return { ...group, geometry: g };
}

/** Called at placement time, after loading the materials. Keep the larger
 * canopy part, breaking ties by surface DID, independent of loading order. */
export function canopyDrawGroups(groups, materials, plan, lods) {
  if (groups.length < 2 || lods?.size || plan?.ids?.length !== 1 || plan.ids[0] !== "deformation.windSwayGpu") return groups;
  const cached = variants.get(groups);
  if (cached) return cached;
  const list = groups.map(g => candidate(g, materials)).filter(Boolean);
  list.sort((a, b) => b.count - a.count || a.group.surfaceDid - b.group.surfaceDid);
  const replacement = new Map();
  for (let i = 1; i < list.length; ++i) {
    const dst = list[i];
    const sources = list.slice(0, i).filter(src => coversCutout(src, dst));
    if (!sources.length) continue;
    for (const src of sources) {
      if (src.keys) continue;
      src.keys = new Set();
      for (let j = 0; j < src.count; j += 3) src.keys.add(triangle(src.group.geometry, j));
    }
    const keep = [], removed = [];
    for (let j = 0; j < dst.count; j += 3) {
      const key = triangle(dst.group.geometry, j);
      if (sources.some(src => src.keys.has(key))) removed.push(j / 3);
      else keep.push(j, j + 1, j + 2);
    }
    if (removed.length) replacement.set(dst.group, keep.length ? subset(dst.group, keep, removed) : null);
  }
  const result = replacement.size ? groups.map(g => replacement.has(g) ? replacement.get(g) : g).filter(Boolean) : groups;
  // A failed or incomplete preload can return the plain fallback material.
  // Retry the next time this geometry is placed after its surfaces resolve.
  if (replacement.size || list.length === groups.length) variants.set(groups, result);
  return result;
}
