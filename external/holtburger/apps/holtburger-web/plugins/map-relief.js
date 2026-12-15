// Close-up base layer for the world map. All coordinates here are world
// metres, north positive. Use the flight grids already in RAM. No URL
// requests, readbacks, scene mutations or extra work on the render loop.
import { ROAD_PAINT, roadEdgeDistanceInCell, VERTEX_SPACING_M as CELL } from "../scene3d/terrain_road.js";

const SIDE = 2041;
const NORTH = 68928 / CELL;
const WATER = 20;
const LAND = [
  0x817865, 0x536939, 0x8da8ad, 0x446541, 0x425d4b, 0x766042, 0x514948, 0x92754c, 0x807047, 0x707744, 0xc19e65,
  0x9c8a68, 0xa08761, 0x927760, 0x887a56, 0xc4c9c3, 0x386b84, 0x39697c, 0x376778, 0x336071, 0x234357, 0x3a5134,
  0x396b7c, 0x566844, 0x865537, 0x684139, 0x583939, 0x6a98aa, 0x536740, 0x405633, 0x665450, 0x736247,
];

// Send only the vertices in the view, including its east and south
// edges. The worker never receives or detaches a renderer-owned buffer.
export function copyReliefTile(grid, x, y, cols, rows) {
  const stride = cols + 1;
  const types = new Uint8Array(stride * (rows + 1)).fill(WATER);
  const hIdx = new Uint8Array(types.length);
  const start = Math.max(x, 0);
  const length = Math.min(SIDE, x + stride) - start;
  for (let row = 0; length > 0 && row <= rows; row++) {
    const wy = y - rows + row;
    const north = wy >= NORTH;
    const local = north ? wy - NORTH : wy;
    if (local < 0 || local >= SIDE || (north && grid.hasDericost === false)) continue;
    const colors = north ? grid.typesDericost : grid.types;
    const heights = north ? grid.hIdxDericost : grid.hIdx;
    const i = local * SIDE + start;
    if (!colors || !heights || i + length > colors.length || i + length > heights.length) continue;
    const dest = row * stride + start - x;
    types.set(colors.subarray(i, i + length), dest);
    hIdx.set(heights.subarray(i, i + length), dest);
  }
  return { types, hIdx, table: grid.table, cols, rows };
}

// A diagonal 4.9 m from its centreline extends beyond the cell at
// both ends. Continue that stroke into the neighbouring corner cells.
// Two road bits on adjacent edges form an elbow, never a diagonal.
function roadJunction(grid, i, stride, col) {
  if (!col || col === grid.cols || i < stride || i + stride >= grid.types.length) return 0;
  const flags = grid.types;
  const road = (at) => (flags[at] & 224) > 0 && (flags[at] & 128) === 0;
  const west = road(i - 1),
    east = road(i + 1);
  const north = road(i + stride),
    south = road(i - stride);
  // Each bit is an outgoing ray in world coordinates.
  const ne = !north && !east && road(i + stride + 1);
  const sw = !south && !west && road(i - stride - 1);
  const nw = !north && !west && road(i + stride - 1);
  const se = !south && !east && road(i - stride + 1);
  const connected = north || east || south || west;
  return ne | (sw << 1) | (nw << 2) | (se << 3) | (connected << 4);
}

function roadJoin(mask, x, y) {
  if (!mask || Math.abs(x) + Math.abs(y) > 0.5) return Infinity;
  const diag = mask & 15;
  const radius = diag ? ROAD_PAINT.diagHalfWidthM : ROAD_PAINT.edgeHalfWidthM;
  let dist = Math.sqrt(x * x + y * y);
  if (mask & (x + y > 0 ? 1 : 2)) dist = Math.min(dist, Math.abs(x - y) * Math.SQRT1_2);
  if (mask & (y - x > 0 ? 4 : 8)) dist = Math.min(dist, Math.abs(x + y) * Math.SQRT1_2);
  return dist * CELL - radius;
}

function readVertex(out, i, grid) {
  const value = grid.types[i];
  const type = value & 128 ? WATER : value;
  const id = type & 31;
  const color = LAND[id];
  out.kind = id;
  out.red = color >> 16;
  out.green = (color >> 8) & 255;
  out.blue = color & 255;
  out.height = grid.table[value & 128 ? 0 : grid.hIdx[i]];
  out.road = type & 96 ? 1 : 0;
  out.wet = (id >= 16 && id <= 20) || id === 22 ? 1 : 0;
  out.waterRed = out.red * out.wet;
  out.waterGreen = out.green * out.wet;
  out.waterBlue = out.blue * out.wet;
  // Centre the height differences at each vertex. Interpolating the
  // light across the cell keeps the same shade on both sides of a seam.
  const stride = grid.cols + 1;
  const col = i % stride;
  out.rays = out.road ? roadJunction(grid, i, stride, col) : 0;
  const west = col ? i - 1 : i;
  const east = col === grid.cols ? i : i + 1;
  const south = i < stride ? i : i - stride;
  const north = i + stride >= grid.types.length ? i : i + stride;
  const level = grid.table,
    height = grid.hIdx;
  const dx = level[height[east]] - level[height[west]];
  const dy = level[height[south]] - level[height[north]];
  out.light = Math.max(0.54, Math.min(1.34, 1 + (dx + dy) * (0.46 / (2 * CELL))));
}

const mix = (a, b, t) => a + (b - a) * t;

function roadTint(a, b, c, d, u, v, verge, feather) {
  const dist = Math.min(
    roadEdgeDistanceInCell(c.road, d.road, a.road, b.road, u, 1 - v),
    roadJoin(a.rays, u, -v),
    roadJoin(b.rays, u - 1, -v),
    roadJoin(c.rays, u, 1 - v),
    roadJoin(d.rays, u - 1, 1 - v),
  );
  return Math.max(0, Math.min(1, 0.5 + (verge - dist) / feather));
}

function paintCell(a, b, c, d, offset, raster) {
  const { rgba, words, stride, density, shore, feather, verge } = raster;
  const hasRoad = a.road || b.road || c.road || d.road;
  const sloped = a.height !== b.height || a.height !== c.height || a.height !== d.height;
  // Flat terrain and open water often cover most of the map. Store
  // the clamped first pixel once, then copy its bytes in native order.
  if (
    !hasRoad &&
    a.kind === b.kind &&
    a.kind === c.kind &&
    a.kind === d.kind &&
    (a.wet || (!sloped && a.light === b.light && a.light === c.light && a.light === d.light))
  ) {
    const shade = a.wet ? 1 : a.light;
    rgba[offset] = a.red * shade;
    rgba[offset + 1] = a.green * shade;
    rgba[offset + 2] = a.blue * shade;
    rgba[offset + 3] = 255;
    const packed = words[offset / 4];
    for (let y = offset / 4, line = 0; line < density; line++, y += stride / 4) {
      for (let x = y; x < y + density; x++) words[x] = packed;
    }
    return;
  }
  // Interpolate the two edges once for a whole column. Leave the
  // final vertical blend in the same order for stable 8-bit rounding.
  const x0 = b.height - a.height,
    x1 = d.height - c.height;
  const y0 = c.height - a.height,
    y1 = d.height - b.height;
  for (let px = 0; px < density; px++) {
    const u = (px + 0.5) / density;
    const redN = mix(a.red, b.red, u),
      redS = mix(c.red, d.red, u);
    const greenN = mix(a.green, b.green, u),
      greenS = mix(c.green, d.green, u);
    const blueN = mix(a.blue, b.blue, u),
      blueS = mix(c.blue, d.blue, u);
    const levelN = mix(a.height, b.height, u),
      levelS = mix(c.height, d.height, u);
    const wetN = mix(a.wet, b.wet, u),
      wetS = mix(c.wet, d.wet, u);
    const lightN = mix(a.light, b.light, u),
      lightS = mix(c.light, d.light, u);
    const stepY = mix(y0, y1, u);
    let i = offset + px * 4;
    for (let py = 0; py < density; py++, i += stride) {
      const v = (py + 0.5) / density;
      const wet = mix(wetN, wetS, v);
      const light = mix(lightN, lightS, v);
      let shade = mix(light, 1, wet);
      if (wet < 1 && sloped) {
        const z = mix(levelN, levelS, v);
        const stepX = mix(x0, x1, v);
        const step = Math.sqrt(stepX * stepX + stepY * stepY) / density;
        const contour = Math.abs(z - 20 * Math.round(z / 20));
        if (step > 0 && contour < step && contour < 4) {
          shade *= 1 - (1 - wet) * 0.39 * (1 - contour / Math.min(step, 4));
        }
      }
      // Same SW, SE, NW, NE road masks as the terrain and grass.
      // At regional zooms keep even a thin road at least one pixel wide.
      let lane = 0;
      if (hasRoad) lane = roadTint(a, b, c, d, u, v, verge, feather);
      let r = mix(redN, redS, v);
      let g = mix(greenN, greenS, v);
      let bch = mix(blueN, blueS, v);
      if (wet > 0 && wet < 1) {
        // Draw a narrow bank at the same bilinear 0.48 crossing
        // as the terrain oracle. Keep both regional colours.
        const t = Math.max(0, Math.min(1, (wet - 0.48 + shore) / (2 * shore)));
        const mixWater = t * t * (3 - 2 * t);
        const land = (1 - mixWater) / (1 - wet);
        const adjust = mixWater / wet - land;
        shade *= 1 - 0.84 * t * (1 - t);
        r = land * r + adjust * mix(mix(a.waterRed, b.waterRed, u), mix(c.waterRed, d.waterRed, u), v);
        g = land * g + adjust * mix(mix(a.waterGreen, b.waterGreen, u), mix(c.waterGreen, d.waterGreen, u), v);
        bch = land * bch + adjust * mix(mix(a.waterBlue, b.waterBlue, u), mix(c.waterBlue, d.waterBlue, u), v);
      }
      rgba[i] = mix(r * shade, 202, lane);
      rgba[i + 1] = mix(g * shade, 173, lane);
      rgba[i + 2] = mix(bch * shade, 113, lane);
      rgba[i + 3] = 255;
    }
  }
}

// The same vertex order and road bits as world_terrain. A cell is the
// square immediately east and south of the supplied NW corner. Interpolate
// in grid space so a diagonal road survives even on a low resolution map.
export function paintRelief(grid, density) {
  const { cols, rows } = grid;
  const rgba = new Uint8ClampedArray(cols * rows * density * density * 4);
  const words = new Uint32Array(rgba.buffer);
  const stride = cols * density * 4;
  const shore = Math.min(0.42, Math.max(0.075, 0.88 / density));
  const feather = Math.max(1.4, (1.1 * CELL) / density);
  const verge = Math.max(0, (0.65 * CELL) / density - ROAD_PAINT.edgeHalfWidthM);
  const raster = { rgba, words, stride, density, shore, feather, verge };
  let a = {},
    b = {},
    c = {},
    d = {};
  for (let row = 0; row < rows; row++) {
    const i0 = (rows - row) * (cols + 1);
    const i1 = i0 - cols - 1;
    readVertex(b, i0, grid);
    readVertex(d, i1, grid);
    for (let col = 0; col < cols; col++) {
      const spareA = a,
        spareC = c;
      a = b;
      c = d;
      b = spareA;
      d = spareC;
      readVertex(b, i0 + col + 1, grid);
      readVertex(d, i1 + col + 1, grid);
      paintCell(a, b, c, d, (row * stride + col * 4) * density, raster);
    }
  }
  return rgba;
}

// Geometry is shared across placements. Compute its local plan just once,
// without setting bounding boxes or updating matrices in the 3D scene.
function surfacePlan(g, cache) {
  const hit = cache.get(g);
  if (hit) return hit;
  const p = g.attributes?.position;
  if (!p?.count) return null;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const plan = [x0, y0, x1, y1];
  cache.set(g, plan);
  return plan;
}

export function buildingPlan(group, geometryCache = new WeakMap(), bake = null) {
  const result = [];
  const origin = group?.position;
  if (!origin) return result;
  function addPart(part, surfaces) {
    const matrix = part?.matrixWorld?.elements;
    if (!matrix || !surfaces?.length) return;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const { geometry } of surfaces) {
      if (!geometry) continue;
      const b = surfacePlan(geometry, geometryCache);
      if (!b) continue;
      x0 = Math.min(x0, b[0]);
      y0 = Math.min(y0, b[1]);
      x1 = Math.max(x1, b[2]);
      y1 = Math.max(y1, b[3]);
    }
    if (x1 <= x0 || y1 <= y0 || (x1 - x0) * (y1 - y0) < 3) return;
    // Batched buildings retain AC-space placement matrices. Surfaces
    // attached to the scene use Three axes (X east, -Z north).
    const three = Math.abs(-matrix[14] - origin.y) < Math.abs(matrix[13] - origin.y);
    const corner = (x, y) => [
      matrix[0] * x + matrix[4] * y + matrix[12],
      three ? -(matrix[2] * x + matrix[6] * y + matrix[14]) : matrix[1] * x + matrix[5] * y + matrix[13],
    ];
    const shape = [corner(x0, y0), corner(x1, y0), corner(x1, y1), corner(x0, y1)];
    if (shape.every(([x, y]) => Math.abs(x - origin.x) <= 140 && Math.abs(y - origin.y) <= 140)) {
      result.push(shape);
    }
  }
  const parts = group.userData?.partGroups;
  // Some surfaces are moved out of the placement tree into a batch.
  // Read the shared bake when present, without changing its LRU order.
  if (bake?.parts && parts?.length === bake.parts.length) {
    for (let i = 0; i < parts.length; i++) addPart(parts[i], bake.parts[i].groups);
  } else {
    group.traverse?.((mesh) => {
      if (mesh.isMesh) addPart(mesh, [mesh]);
    });
  }
  return result;
}

// Put colour under the route immediately on opening or leaving the
// previous raster. Sample the already copied vertices before transfer.
// The worker handles roads, lighting, shorelines and full resolution.
export function previewRelief({ types, cols, rows }) {
  // At most 256 × 256 samples. Pixel centres correspond to vertices.
  const step = Math.max(1, Math.ceil(Math.max(cols, rows) / 255));
  const width = Math.floor(cols / step) + 1;
  const height = Math.floor(rows / step) + 1;
  const data = new Uint8ClampedArray(width * height * 4);
  let i = 0;
  for (let row = rows; row >= 0; row -= step) {
    const line = row * (cols + 1);
    for (let col = 0; col <= cols; col += step) {
      const v = types[line + col];
      const color = LAND[v & 128 ? WATER : v & 31];
      data[i++] = color >> 16;
      data[i++] = (color >> 8) & 255;
      data[i++] = color & 255;
      data[i++] = 255;
    }
  }
  return { data, width, height, step };
}

export function createMapRelief({
  invalidate,
  unavailable,
  makeCanvas = () => document.createElement("canvas"),
  makeWorker = () => new Worker(new URL("./map-relief-worker.js", import.meta.url), { type: "module" }),
} = {}) {
  const plans = new WeakMap();
  const geometry = new WeakMap();
  const worker = makeWorker();
  let layer = null,
    preview = null,
    pending = null,
    closed = false;

  function dispose() {
    if (closed) return;
    closed = true;
    layer = preview = pending = null;
    worker.terminate();
  }
  function fail() {
    if (closed) return;
    dispose();
    unavailable?.();
  }
  worker.onerror = worker.onmessageerror = fail;
  function upload(data, width, height, canvas = makeCanvas()) {
    canvas.width = width;
    canvas.height = height;
    const target = canvas.getContext("2d", { alpha: false });
    if (!target) throw new Error("No 2D map context");
    target.putImageData(new ImageData(data, canvas.width, canvas.height), 0, 0);
    return canvas;
  }

  worker.onmessage = ({ data }) => {
    if (!pending || closed) return;
    const { cols, rows, density } = pending;
    try {
      const canvas = upload(data, cols * density, rows * density, layer?.canvas);
      layer = { ...pending, canvas };
      preview = pending = null;
      invalidate?.();
    } catch (_) {
      fail();
    }
  };

  function draw(ctx, grid, buildings, x0, north, sx, sy, w, h, bakes) {
    if (closed || !grid?.types || !grid?.hIdx || !grid?.table || !(sx > 0 && sy > 0 && h > 0 && w > 0))
      return false;
    const dx = sx * CELL,
      dy = sy * CELL;
    const left = x0 / CELL,
      top = north / CELL;
    const right = left + w / dx,
      bottom = top - h / dy;
    const pad = Math.ceil(Math.max(w / dx, h / dy) * 0.12);
    const x = Math.floor(left) - pad,
      y = Math.ceil(top) + pad;
    const cols = Math.ceil(right) - x + pad,
      rows = y - Math.floor(bottom) + pad;
    const ideal = Math.min(32, Math.max(2, 2 ** Math.round(Math.log2(dx / 1.3))));
    // Bound a cached view to ~5 MiB. Choose a stable zoom level even
    // when rounding changes the number of visible columns by one.
    const maxCells = (Math.ceil(w / dx) + 2 * pad + 2) * (Math.ceil(h / dy) + 2 * pad + 2);
    const density = Math.min(ideal, Math.floor(Math.sqrt(1400000 / maxCells)));
    if (!density) return false;
    // Don't build a queue of obsolete rasters during a wheel zoom. The
    // worker invalidates the map once, then the newest view is sampled.
    const covered =
      layer?.grid === grid &&
      left >= layer.x &&
      top <= layer.y &&
      right <= layer.x + layer.cols &&
      bottom >= layer.y - layer.rows;
    if (!pending && (!covered || layer.density !== density)) {
      pending = { grid, x, y, cols, rows, density };
      try {
        const tile = copyReliefTile(grid, x, y, cols, rows);
        if (!covered) {
          const { data, width, height, step } = previewRelief(tile);
          const canvas = upload(data, width, height);
          preview = {
            grid,
            x: x - step / 2,
            y: y + step / 2,
            cols: width * step,
            rows: height * step,
            canvas,
          };
        }
        worker.postMessage({ tile, density }, [tile.types.buffer, tile.hIdx.buffer]);
      } catch (_) {
        fail();
        return false;
      }
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.fillStyle = "#384434";
    ctx.fillRect(0, 0, w, h);
    // Keep the sharp part of the previous view until its replacement arrives.
    function place(img) {
      if (img?.grid !== grid) return;
      ctx.drawImage(img.canvas, (img.x - left) * dx, (top - img.y) * dy, img.cols * dx, img.rows * dy);
    }
    if (!covered) place(preview);
    place(layer);
    if (buildings?.size && dx >= 4) {
      ctx.beginPath();
      for (const group of buildings.values()) {
        const p = group.position;
        if (!p || p.x < x0 - 96 || p.x > x0 + w / sx + 96 || p.y > north + 96 || p.y < north - h / sy - 96)
          continue;
        let plan = plans.get(group);
        if (!plan) {
          plan = buildingPlan(group, geometry, bakes?.get(group.userData?.modelId));
          plans.set(group, plan);
        }
        for (const shape of plan) {
          for (let i = 0; i < shape.length; i++) {
            const x = (shape[i][0] - x0) * sx;
            const y = (north - shape[i][1]) * sy;
            if (!i) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.closePath();
        }
      }
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#39281c";
      ctx.stroke();
      ctx.fillStyle = "#9a7554";
      ctx.fill();
    }
    ctx.restore();
    return true;
  }

  return { draw, dispose };
}
