// A pressed sheet follows the crests. Separate boxes above a flat
// panel leave narrow vertical faces which flicker as the camera moves.
// Add eight triangles per rib to the same vertex-coloured mesh. The
// two ends of each rib close against the sheet, including on sidewalls.
//
// Across the sheet, A to B crossed with +Y points outward. This lets
// the roof and both walls share the profile and retain vertical shading.
function sheet(acc, halfLength, a, b, [dx, dz], pattern, ca, cb, pa, pb) {
  const { count, first, pitch, shoulder } = pattern;
  function strip(y0, y1, raised0, raised1) {
    const p = raised0 ? peakA : a, q = raised0 ? peakB : b;
    const r = raised1 ? peakB : b, s = raised1 ? peakA : a;
    acc.quad(
      [p[0], y0, p[1]], [q[0], y0, q[1]], [r[0], y1, r[1]], [s[0], y1, s[1]],
      raised0 ? pa : ca, raised0 ? pb : cb, raised1 ? pb : cb, raised1 ? pa : ca
    );
  }
  const peakA = [a[0] + dx, a[1] + dz], peakB = [b[0] + dx, b[1] + dz];
  let last = -halfLength;
  for (let i = 0; i < count; i++) {
    const y = first + i * pitch, start = y - shoulder, end = y + shoulder;
    strip(last, start, false, false);
    strip(start, y, false, true);
    strip(y, end, true, false);
    acc.tri([b[0], start, b[1]], [b[0], end, b[1]], [peakB[0], y, peakB[1]], cb, cb, pb);
    acc.tri([a[0], end, a[1]], [a[0], start, a[1]], [peakA[0], y, peakA[1]], ca, ca, pa);
    last = end;
  }
  strip(last, halfLength, false, false);
}

function closeEnds(acc, x, y, base, top, lower, upper) {
  acc.quad([-x, y, base], [x, y, base], [x, -y, base], [-x, -y, base], lower);
  acc.quad([-x, -y, base], [x, -y, base], [x, -y, top], [-x, -y, top], lower, lower, upper, upper);
  acc.quad([-x, y, top], [x, y, top], [x, y, base], [-x, y, base], upper, upper, lower, lower);
}

// Walkable containers have a separate roof with a visible underside.
export function addContainerRoof(acc, width, length, top, thickness, count, paint, crest) {
  const x = width / 2, y = length / 2, base = top - thickness;
  closeEnds(acc, x, y, base, top, paint, paint);
  acc.quad([x, -y, base], [x, y, base], [x, y, top], [x, -y, top], paint);
  acc.quad([-x, y, base], [-x, -y, base], [-x, -y, top], [-x, y, top], paint);
  // Keep the original pitch, first rib and height below the corner castings.
  const pattern = { count, first: -y + 0.09, pitch: (length - 0.18) / count, shoulder: 0.082 };
  sheet(acc, y, [-x, top], [x, top], [0, 0.005], pattern, paint, paint, crest, crest);
}

// Cargo seen from the ship and cranes uses a closed shell. The crests
// must stay below the stacking plane and inside the two side decals.
export function addStowedContainer(acc, spec, { ship = false, wallCount, roofCount, upper, lower, ribTop, ribBase }) {
  const inset = ship ? 0.012 : 0.025;
  const x = spec.extW / 2 - inset, y = spec.extL / 2 - inset;
  const base = ship ? 0.008 : 0.015, top = spec.extH - base;
  closeEnds(acc, x, y, base, top, lower, upper);
  const span = spec.extL - (ship ? 0.65 : 0.52);
  function pattern(count, shoulder) {
    const pitch = span / count;
    return { count, first: (pitch - span) / 2, pitch, shoulder };
  }
  const wall = pattern(wallCount, ship ? 0.165 : 0.135);
  const roof = pattern(roofCount, ship ? 0.155 : 0.125);
  const rise = inset - 0.002;
  // Keep the pressed ribs legible on the shaded sides without darkening
  // the roof. Apply the same factor to both ends of the paint gradient.
  const wallTop = ribTop.map(c => c * 0.82);
  const wallBase = ribBase.map(c => c * 0.82);
  sheet(acc, y, [-x, base], [-x, top], [-rise, 0], wall, lower, upper, wallBase, wallTop);
  sheet(acc, y, [x, top], [x, base], [rise, 0], wall, upper, lower, wallTop, wallBase);
  sheet(acc, y, [-x, top], [x, top], [0, base - 0.002], roof, upper, upper, ribTop, ribTop);
}

// The corner post and the two marking faces cannot share a plane.
// Project 4 mm on each face and butt the two bands below the casting.
export function addHighCubeBands(acc, spec, yellow, black) {
  const x = spec.extW / 2 - 0.045, y = spec.extL / 2 - 0.08;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      acc.box(sx * x, sy * y, spec.extH - 0.19, 0.049, 0.084, 0.07, yellow, yellow);
      acc.box(sx * x, sy * y, spec.extH - 0.33, 0.049, 0.084, 0.07, black, black);
    }
  }
}

// Run after instance matrices AND counts are committed. Three caches
// InstancedMesh bounds across setMatrixAt, even if a pool was emptied.
// Keep these in ship/yard space so rolling the hull or rebasing the
// scene only needs one box transform per camera or shadow cascade.
export function refreshCargoBounds(t, mesh) {
  mesh.computeBoundingBox();
  if (mesh.count) mesh.boundingBox.expandByScalar(0.05);
  mesh.boundingSphere ??= new t.Sphere();
  mesh.boundingBox.getBoundingSphere(mesh.boundingSphere);
  if (!mesh.hbIntersectsFrustum) {
    const world = new t.Box3();
    mesh.hbIntersectsFrustum = function (frustum) {
      return this.count > 0 && frustum.intersectsBox(world.copy(this.boundingBox).applyMatrix4(this.matrixWorld));
    };
  }
}
