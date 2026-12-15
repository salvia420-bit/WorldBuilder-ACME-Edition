// Horizontal vehicle infrastructure is authored as overlapping rectangles.
// Clip the lower colour at build time so an intersection gets one front
// face at one depth, even in an overhead orthographic view.
export class FloorLayer {
  constructor(z) {
    this.z = z;
    this.faces = [];
  }

  fill(x0, y0, x1, y1, color) {
    // Use the precision of the position buffer for all shared boundaries.
    x0 = Math.fround(x0);
    y0 = Math.fround(y0);
    x1 = Math.fround(x1);
    y1 = Math.fround(y1);
    if (x1 <= x0 || y1 <= y0) return;
    const faces = this.faces;
    for (let i = faces.length - 1; i >= 0; i--) {
      const a = faces[i];
      if (x1 <= a.x0 || x0 >= a.x1 || y1 <= a.y0 || y0 >= a.y1) continue;
      faces[i] = faces[faces.length - 1];
      faces.pop();
      const left = Math.max(x0, a.x0), right = Math.min(x1, a.x1);
      if (a.x0 < left) faces.push({ ...a, x1: left });
      if (a.x1 > right) faces.push({ ...a, x0: right });
      if (a.y0 < y0) faces.push({ ...a, x0: left, x1: right, y1: y0 });
      if (a.y1 > y1) faces.push({ ...a, x0: left, x1: right, y0: y1 });
    }
    faces.push({ x0, y0, x1, y1, color });
  }

  rect(cx, cy, hx, hy, color) {
    this.fill(cx - hx, cy - hy, cx + hx, cy + hy, color);
  }

  outline(cx, cy, width, depth, line, color) {
    const x0 = cx - width / 2, x1 = cx + width / 2;
    const y0 = cy - depth / 2, y1 = cy + depth / 2;
    this.fill(x0, y0, x1, y0 + line, color);
    this.fill(x0, y1 - line, x1, y1, color);
    this.fill(x0, y0 + line, x0 + line, y1 - line, color);
    this.fill(x1 - line, y0 + line, x1, y1 - line, color);
  }

  emit(acc) {
    const z = this.z;
    for (const { x0, y0, x1, y1, color } of this.faces) {
      acc.quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z], color);
    }
  }
}

// The slab covers the whole footprint. In particular, the joints must
// show concrete all the way down the ramp and across the terminal seam.
export function panelGrid({ z, x0, y0, x1, y1, columns, rows, joint, jointColor, tileColor }) {
  const layer = new FloorLayer(z);
  const dx = (x1 - x0) / columns, dy = (y1 - y0) / rows;
  const gap = joint * 0.5;
  layer.fill(x0, y0, x1, y1, jointColor);
  for (let i = 0; i < columns; i++) {
    const left = i === 0 ? x0 : x0 + i * dx + gap;
    const right = i + 1 === columns ? x1 : x0 + (i + 1) * dx - gap;
    for (let j = 0; j < rows; j++) {
      const bottom = j === 0 ? y0 : y0 + j * dy + gap;
      const top = j + 1 === rows ? y1 : y0 + (j + 1) * dy - gap;
      layer.fill(left, bottom, right, top, tileColor(i, j, (bottom + top) / 2));
    }
  }
  return layer;
}
