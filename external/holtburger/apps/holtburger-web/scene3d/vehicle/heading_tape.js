// Shared aircraft and ship compass. Four ticks of padding on either end
// keep windows up to 280 px wide filled when passing north.
const DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const HALF_TURN_TICKS = 6;
const PAD = 4;
const TICK_DEG = 180 / HALF_TURN_TICKS;
const TICK_PX = 36;

function headingDegrees(rad) {
  return Number.isFinite(rad) ? ((rad * 180 / Math.PI) % 360 + 360) % 360 : 0;
}

export function compass(rad) {
  const deg = headingDegrees(rad);
  return `${String(Math.round(deg) % 360).padStart(3, "0")}° ${DIRECTIONS[Math.round(deg / 45) % 8]}`;
}

export function createHeadingTicks(doc, strip) {
  if (typeof strip?.appendChild !== "function") return;
  for (let i = -PAD; i <= 2 * HALF_TURN_TICKS + PAD; i++) {
    const deg = (i * TICK_DEG + 360) % 360;
    const tick = doc.createElement("span");
    tick.style.flex = `0 0 ${TICK_PX}px`;
    tick.textContent = DIRECTIONS[deg / 45] ?? String(deg).padStart(3, "0");
    strip.appendChild(tick);
  }
}

export function headingOffset(rad) {
  return -Math.round((PAD + 0.5 + headingDegrees(rad) / TICK_DEG) * TICK_PX);
}
