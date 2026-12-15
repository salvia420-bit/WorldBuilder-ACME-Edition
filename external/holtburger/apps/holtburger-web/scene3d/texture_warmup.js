// Shader compilation leaves material images on the CPU. A turn can
// otherwise put hundreds of texture transfers in a single visible frame.
// Only stage existing material maps. The scene still owns their lifetimes.
const MB = 1024 * 1024;
const MAX_PER_FRAME = 6 * MB;
const CHANNELS = [
  "diff",
  "nra",
  "map",
  "normalMap",
  "aoMap",
  "roughnessMap",
  "emissiveMap",
  "metalnessMap",
];
const GROUPS = ["staticsGroup", "buildingsGroup", "entitiesGroup", "cellsGroup"];

export function textureWarmupMode(value) {
  switch (
    String(value ?? "")
      .trim()
      .toLowerCase()
  ) {
    case "off":
    case "0":
    case "false":
    case "no":
      return "off";
    case "on":
    case "1":
    case "true":
      return "on";
    default:
      return "auto";
  }
}

// The measurements for the automatic policy are from the High BC7
// path. Other clients can opt in. A device reporting little system
// memory should keep on-demand uploads even with a high preset.
export function textureWarmupEnabled(value, preset, compressed, deviceMemory) {
  const mode = textureWarmupMode(value);
  if (mode !== "auto") return mode === "on";
  return (
    !!compressed &&
    (preset === "high" || preset === "ultra") &&
    !(deviceMemory > 0 && deviceMemory <= 4)
  );
}

// The stream scheduler has first claim on the post-render slot. A
// busy frame can still invalidate an old camera pose, but never
// dispatches a transfer.
export function textureSlotFree(scheduler, elapsed) {
  const caps = scheduler?.capStats;
  return (
    elapsed >= 0 &&
    elapsed < 38 &&
    scheduler?.mode === "NORMAL" &&
    !caps?.allocsLastSlot &&
    !caps?.bytesLastSlot &&
    !scheduler.hasPending()
  );
}

function cost(texture) {
  if (
    !texture?.isTexture ||
    texture.isRenderTargetTexture ||
    texture.isCubeTexture ||
    texture.isData3DTexture ||
    texture.source?.dataReady === false ||
    !(texture.version > 0)
  )
    return 0;
  if (texture.isCompressedTexture) {
    const levels = texture.mipmaps;
    if (!levels?.length) return 0;
    let bytes = 0;
    for (const level of levels) {
      if (!level?.data?.byteLength) return 0;
      bytes += level.data.byteLength;
    }
    return bytes;
  }
  if ((!texture.isDataTexture && !texture.isDataArrayTexture) || texture.mipmaps?.length) return 0;
  return texture.image?.data?.byteLength || 0;
}

// For an atlas array over the single-upload budget, send just one dirty
// layer per frame. The material stays renderable at every boundary.
// Between slots, leave the ORIGINAL dirty set and a fresh version in
// place. A camera turn, scene change or context restore can still use
// Three's ordinary complete upload. A successful last slice is the
// only point at which this helper consumes dirty marks.
function stageLayer(renderer, texture, cursor, layers) {
  const index = cursor?.index ?? 0;
  const last = index + 1 === layers.length;
  const dirty = texture.layerUpdates;
  texture.layerUpdates = new Set([layers[index]]);
  let done = false;
  try {
    renderer.initTexture(texture);
    done = texture.layerUpdates.size === 0;
  } finally {
    texture.layerUpdates = dirty;
    if (done && last) dirty.clear();
    else texture.needsUpdate = true;
  }
  if (!done || last) return null;
  return {
    index: index + 1,
    layers,
    version: texture.version,
    handle: renderer.properties.get(texture).__webglTexture,
  };
}

export function createTextureWarmup(
  renderer,
  roots,
  {
    now = () => performance.now(),
    limit = 448 * MB,
    startMs = 2400,
    arraysForMaterial,
    maxUploads = 4,
    maxTexture = MAX_PER_FRAME,
    minimum = 4 * 1024,
    slices = true,
    canSlice,
  } = {},
) {
  if (
    typeof renderer?.initTexture !== "function" ||
    !renderer.properties?.get ||
    !roots ||
    !(limit > 0)
  )
    return null;
  const stats = {
    limit,
    maxUploads,
    minimum,
    frames: 0,
    visits: 0,
    uploads: 0,
    bytes: 0,
    scans: 0,
    milliseconds: 0,
    worst: 0,
    slices: 0,
    cancelled: 0,
    errors: 0,
  };
  const path = [];
  const partial = new WeakMap();
  let active = false;
  let last = 0,
    since = 0,
    next = 0,
    left = 0,
    start = 0;
  let x, y, z, qx, qy, qz, qw, originX, originY, originZ;
  let root = 0;
  function enter(node) {
    path.push({ node, index: 0, material: 0, channel: 0 });
    stats.visits++;
  }

  function scan(available) {
    if (!active) {
      root = 0;
      active = true;
      stats.scans++;
    }
    // Streaming may have replaced the current branch between frames.
    // Never re-upload a disposed texture through a stale material list.
    for (let i = 0; i < path.length; i++) {
      const node = path[i].node;
      if (i === 0 ? roots[GROUPS[root - 1]] !== node : node.parent !== path[i - 1].node) {
        path.length = i;
        break;
      }
    }
    const stop = start + available;
    let count = 0,
      bytes = 0;
    for (let steps = 0; steps < 450; steps++) {
      if (!(steps % 16) && now() >= stop) return;
      if (!path.length) {
        if (root === GROUPS.length) {
          active = false;
          next = start + 9000;
          return;
        }
        const group = roots[GROUPS[root++]];
        if (group) enter(group);
        continue;
      }
      const frame = path[path.length - 1],
        node = frame.node;
      const list = node.isMesh && node.material;
      const mat = !list
        ? null
        : Array.isArray(list)
          ? list[frame.material]
          : frame.material
            ? null
            : list;
      if (mat && frame.channel < CHANNELS.length) {
        if (!mat.isMeshStandardMaterial) {
          frame.channel = CHANNELS.length;
          continue;
        }
        const channel = frame.channel++;
        const source = channel < 2 ? arraysForMaterial?.(mat) : mat;
        const tex = source?.[CHANNELS[channel]];
        const full = cost(tex);
        if (!full || full < minimum) continue;
        const props = renderer.properties.get(tex);
        const cursor = partial.get(tex);
        if (
          cursor &&
          (cursor.version !== tex.version ||
            cursor.handle !== props.__webglTexture ||
            props.__version === tex.version ||
            !tex.layerUpdates?.size)
        ) {
          partial.delete(tex);
          stats.cancelled++;
          continue;
        }
        if (!cursor && props.__webglTexture) continue;
        let layers;
        let n = full;
        if (full > maxTexture) {
          if (
            !slices ||
            channel > 1 ||
            !tex.layerUpdates?.size ||
            !tex.image?.depth ||
            tex.generateMipmaps ||
            !((tex.isDataArrayTexture && !tex.onUpdate) || canSlice?.(tex))
          )
            continue;
          n = full / tex.image.depth;
          if (n > maxTexture || !Number.isSafeInteger(n)) continue;
          layers = cursor?.layers ?? Array.from(tex.layerUpdates);
          if (!cursor && n * layers.length > left) continue;
        }
        if (n > left) continue;
        if (bytes && bytes + n > MAX_PER_FRAME) {
          frame.channel--;
          return;
        }
        if (layers) {
          const progress = stageLayer(renderer, tex, cursor, layers);
          if (progress) {
            partial.set(tex, progress);
            frame.channel--;
          } else partial.delete(tex);
          stats.slices++;
        } else renderer.initTexture(tex);
        stats.uploads++;
        stats.bytes += n;
        bytes += n;
        left -= n;
        if (layers || ++count >= maxUploads || bytes >= MAX_PER_FRAME || now() >= stop) return;
        continue;
      }
      if (Array.isArray(list) && frame.material + 1 < list.length) {
        frame.material++;
        frame.channel = 0;
        continue;
      }
      const child = node.children?.[frame.index++];
      if (child) enter(child);
      else path.pop();
    }
  }

  function tick(camera, eligible = true, available = 0.6) {
    if (stats.errors || !camera) return;
    const p = camera.position,
      q = camera.quaternion;
    start = now();
    const dt = start - last;
    last = start;
    const arrived =
      originX === undefined ||
      (p.x - originX) ** 2 + (p.y - originY) ** 2 + (p.z - originZ) ** 2 > 64 ** 2;
    if (arrived) {
      originX = p.x;
      originY = p.y;
      originZ = p.z;
      left = limit;
      next = start + startMs;
      path.length = 0;
      active = false;
    }
    const moving =
      arrived ||
      (p.x - x) ** 2 + (p.y - y) ** 2 + (p.z - z) ** 2 > 0.015 ** 2 ||
      Math.abs(q.x * qx + q.y * qy + q.z * qz + q.w * qw) < 0.999999;
    x = p.x;
    y = p.y;
    z = p.z;
    qx = q.x;
    qy = q.y;
    qz = q.z;
    qw = q.w;
    if (!eligible || moving || dt > 180 || left < minimum) {
      // A stopped scan must not hold on to a detached landblock.
      since = start;
      active = false;
      path.length = 0;
      return;
    }
    if (start < next || start - since < 450 || dt > 42 || available <= 0) return;
    try {
      scan(available);
      stats.frames++;
      const ms = now() - start;
      stats.milliseconds += ms;
      stats.worst = Math.max(stats.worst, ms);
    } catch (_) {
      stats.errors++;
      path.length = 0;
    }
  }
  return { tick, stats };
}
