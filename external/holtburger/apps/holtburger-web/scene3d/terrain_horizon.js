// The live sun travels due east/west. Keep the elevation of the steepest
// rise in each direction in the unused B/A channels of the normal strip.
// Compute from actual loaded landblocks, even when flight data is disabled.
// Both tiles at a shared edge use the same row in world coordinates.
const grids = new WeakMap();
const owners = new WeakMap();
const CELL_M = 24;
const CELLS = 8;
const SAMPLE_COUNT = CELLS + 1;
const strip = new Float32Array(3 * CELLS + 1);

function block(rows, x, y) {
  return x < 0 || x > 255 || y < 0 || y > 255 ? null : rows.get(x * 256 + y);
}

// At a north/south seam either side can supply a shared vertex. Prefer
// the north tile regardless of arrival order. X and Y never wrap.
function readRow(rows, x, worldY) {
  const y = Math.floor(worldY / CELLS);
  const local = worldY - y * CELLS;
  strip.fill(-Infinity);
  for (let dx = -1; dx <= 1; dx++) {
    let src = block(rows, x + dx, y);
    let row = local;
    if (!src && row === 0) {
      src = block(rows, x + dx, y - 1);
      row = CELLS;
    }
    if (!src) continue;
    const start = (dx + 1) * CELLS;
    for (let i = 0; i <= CELLS; i++) strip[start + i] = src.heights[i * SAMPLE_COUNT + row];
  }
}

function elevation(i, step) {
  let slope = 0;
  for (let d = 1; d <= CELLS; d++) {
    const rise = strip[i + d * step] - strip[i];
    if (rise > slope * d) slope = rise / d;
  }
  // sin(elevation) compares directly to the sun's unit Z component.
  return Math.round(255 * slope / Math.sqrt(CELL_M * CELL_M + slope * slope));
}

function update(rows, tile) {
  const { texture, x, y } = tile;
  const { width, data } = texture.image;
  let changed = false;
  for (let row = 0; row <= CELLS; row++) {
    readRow(rows, x, y * CELLS + row);
    let dst = (row * width + SAMPLE_COUNT) * 4 + 2;
    for (let i = CELLS; i <= 2 * CELLS; i++, dst += 4) {
      const east = elevation(i, 1);
      const west = elevation(i, -1);
      if (data[dst] === east && data[dst + 1] === west) continue;
      data[dst] = east;
      data[dst + 1] = west;
      changed = true;
    }
  }
  if (changed) {
    texture.needsUpdate = true;
    tile.refresh?.(x, y, texture);
  }
}

function refreshNeighbours(rows, x, y) {
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const tile = block(rows, x + dx, y + dy);
      if (tile) update(rows, tile);
    }
  }
}

export function trackTerrainHorizon(group, data, refresh) {
  const { lbX: x, lbY: y, vertexTypesTexture: texture, heights } = data;
  const width = texture?.image?.width;
  if (!group || !(width >= 18) || heights?.length !== 81) return;
  if (texture.image.data?.length !== width * SAMPLE_COUNT * 4) return;
  if (!(x >= 0 && x <= 255 && y >= 0 && y <= 255)) return;
  let rows = grids.get(group);
  if (!rows) grids.set(group, rows = new Map());
  const tile = { x, y, heights, texture, refresh };
  const key = x * 256 + y;
  const previous = owners.get(texture);
  if (previous && (previous.rows !== rows || previous.key !== key)) {
    untrackTerrainHorizon(texture);
  }
  const old = rows.get(key);
  if (old) owners.delete(old.texture);
  rows.set(key, tile);
  owners.set(texture, { rows, key });
  refreshNeighbours(rows, x, y);
}

// Pooled textures can be reused immediately at an unrelated landblock.
export function untrackTerrainHorizon(texture) {
  const owner = owners.get(texture);
  if (!owner) return;
  owners.delete(texture);
  const { rows, key } = owner;
  if (rows.get(key)?.texture !== texture) return;
  rows.delete(key);
  refreshNeighbours(rows, key >>> 8, key & 255);
}
