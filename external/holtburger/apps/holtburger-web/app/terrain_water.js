// Mirror the web client's default open-sea boundary for route previews.
// Reuse the streamed vertex codes. A low elevation, one wet cell, or a
// missing mesh is insufficient evidence. No terrain or physics is changed.
const ocean = new WeakMap();

export function rememberSeaBlock(session, block, codes) {
  if (!session || codes?.length !== 81 || (block & 0x8000)) return;
  const key = block >>> 16;
  if (!codes.every(code => code >= 16 && code <= 20)) {
    ocean.get(session)?.delete(key);
    return;
  }
  if (!ocean.has(session)) ocean.set(session,new Set());
  ocean.get(session).add(key);
}

export function openSea(session, x, y) {
  return x >= 0 && y >= 0 && x < 49152 && y < 49152 &&
    !!ocean.get(session)?.has(Math.floor(x / 192) * 256 + Math.floor(y / 192));
}

// Visit the blocks crossed by a straight line, including a shallow
// diagonal through the corner of a third block. Coordinates are metres.
export function crossesSea(session, x, y, tx, ty) {
  if (!ocean.get(session)?.size || ![x,y,tx,ty].every(v => Number.isFinite(v) && v >= 0 && v < 49152))
    return false;
  const dx = tx - x, dy = ty - y;
  let i = Math.floor(x / 192), j = Math.floor(y / 192);
  const a = Math.floor(tx / 192), b = Math.floor(ty / 192);
  for (;;) {
    if (ocean.get(session).has(i * 256 + j)) return true;
    if (i === a && j === b) return false;
    const u = i === a ? Infinity : ((i + (dx > 0 ? 1 : 0)) * 192 - x) / dx;
    const v = j === b ? Infinity : ((j + (dy > 0 ? 1 : 0)) * 192 - y) / dy;
    if (u <= v) i += Math.sign(dx);
    if (v <= u) j += Math.sign(dy);
  }
}
