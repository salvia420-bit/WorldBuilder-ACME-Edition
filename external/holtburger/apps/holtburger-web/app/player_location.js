// publish_local_player_pose extracts Z yaw from the quaternion. Heading
// on the Live API wire uses AC radians (west zero, increasing clockwise).
export function acHeading(yaw) {
  return (Math.PI * 2.5 - yaw) % (2 * Math.PI);
}

export function worldPosition(pose) {
  if (!pose) return null;
  const landblockId = (pose.landblockId ?? pose.objCellId) >>> 0;
  const { x, y, z } = pose;
  if (!landblockId || ![x, y, z].every(Number.isFinite)) return null;
  const position = { landblockId, coords: { x, y, z } };
  if (Number.isFinite(pose.heading)) {
    const half = pose.heading / 2;
    const w = Math.cos(half);
    position.rotation = { w: Math.abs(w), x: 0, y: 0, z: Math.sin(half) * (w < 0 ? -1 : 1) };
  }
  return position;
}

export function playerLocation(handle) {
  const pose = handle.getLocalPlayerPose?.();
  try {
    const p = worldPosition(pose);
    if (!p?.rotation) return "Player location is unavailable.";
    const vector = (values, n) => "(" + Object.values(values).map(v => Number(v.toFixed(n))).join(", ") + ")";
    return "Player(AC) cell=0x" + p.landblockId.toString(16).padStart(8, "0")
      + " pos=" + vector(p.coords, 3) + " quat(wxyz)=" + vector(p.rotation, 4);
  } finally {
    pose?.free?.();
  }
}
