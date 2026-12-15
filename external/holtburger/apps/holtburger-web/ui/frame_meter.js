// Sample the end of the actual game render, including portal frames. A
// separate requestAnimationFrame loop would also count callbacks skipped
// by the frame limiter. No animation loop or renderer diagnostics required.
let enabled;
let meter = null;

export function frameMeterEnabled() {
  if (enabled === undefined) {
    try {
      const raw = globalThis.localStorage?.getItem("holtburger_graphics_v1");
      enabled = !!raw && JSON.parse(raw)?.extras?.fpsCounter === true;
    } catch (_) { enabled = false; }
  }
  return enabled;
}

export function setFrameMeterEnabled(value) {
  enabled = value === true;
  if (!enabled) removeFrameMeter();
}

export function removeFrameMeter() {
  if (!meter) return;
  meter.doc.removeEventListener("visibilitychange", removeFrameMeter);
  meter.root.remove();
  meter = null;
}

function mount(doc, now) {
  const root = doc.createElement("div");
  root.id = "hb-frame-meter";
  const fps = doc.createElement("strong");
  const p95 = doc.createElement("span");
  fps.textContent = "— FPS";
  p95.textContent = "p95 — ms";
  root.append(fps, p95);
  doc.body.appendChild(root);
  // Start a fresh window after background throttling, even when the
  // browser suspended all callbacks while the document was hidden.
  doc.addEventListener("visibilitychange", removeFrameMeter);
  return { root, doc, fps, p95, start: now, last: now, count: 0, times: new Float32Array(512) };
}

export function recordRenderedFrame(timestamp) {
  if (!frameMeterEnabled()) return;
  const doc = globalThis.document;
  if (!doc?.body || doc.hidden) return;
  const now = timestamp ?? performance.now();
  if (!meter) { meter = mount(doc, now); return; }
  const m = meter;
  if (now <= m.last) return;
  m.times[m.count++] = now - m.last;
  m.last = now;
  const span = now - m.start;
  if (span < 1000 && m.count < m.times.length) return;

  const rate = 1000 * m.count / span;
  const p95 = m.times.subarray(0, m.count).sort()[Math.ceil(0.95 * m.count) - 1];
  const fpsText = `${rate < 10 ? rate.toFixed(1) : Math.round(rate)} FPS`;
  const msText = `p95 ${p95.toFixed(1)} ms`;
  if (m.fps.textContent !== fpsText) m.fps.textContent = fpsText;
  if (m.p95.textContent !== msText) m.p95.textContent = msText;
  m.count = 0;
  m.start = now;
}
