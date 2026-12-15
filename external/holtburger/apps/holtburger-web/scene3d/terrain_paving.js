// AC-space bounds of the two runtime slabs. Keep the arrays stable so a
// field created before a hub is built sees the change on its next draw.
const worlds = new WeakMap();

export function terrainPaving(world) {
  let areas = worlds.get(world);
  if (!areas) {
    areas = { terminal: new Float32Array(4), warehouse: new Float32Array(4) };
    if (world) worlds.set(world, areas);
  }
  return areas;
}

export function setPavingBounds(world, area, bounds) {
  if (!world) return;
  const box = terrainPaving(world)[area];
  if (bounds) box.set([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]);
  else box.fill(0);
}

function contains(box, x, y, margin) {
  return box[2] > box[0] && x >= box[0] + margin && x <= box[2] - margin
    && y >= box[1] + margin && y <= box[3] - margin;
}

export function onPavement(areas, x, y, margin = 0) {
  return contains(areas.terminal, x, y, margin) || contains(areas.warehouse, x, y, margin);
}
