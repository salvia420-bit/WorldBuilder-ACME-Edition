// These preferences are shared by the Gameplay, Chat and Config pages.
// Existing installations can have individual keys without a graphics blob.
export const DEFAULT_ORB_SCALE = 0.72;
export const HUD_PREFERENCE_KEYS = Object.freeze(["hb_vitals_orbs", "hb_orb_scale", "hb_chat_panel_fade"]);

function urlParam(name) {
  try { return new URLSearchParams(window.location?.search ?? "").get(name); }
  catch (_) { return null; }
}

export function isVitalsOrbsActive() {
  // Default to orbs. A URL override takes priority over saved settings.
  const url = urlParam("vitalsOrbs");
  if (url === "off" || url === "0" || url === "false" || url === "no") return false;
  if (url === "on" || url === "1" || url === "true" || url === "yes") return true;
  try {
    const raw = localStorage.getItem("hb_vitals_orbs");
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
    if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
    const gfx = JSON.parse(localStorage.getItem("holtburger_graphics_v1") || "{}");
    if (gfx?.extras?.vitalsOrbs === false) return false;
    if (gfx?.extras?.vitalsOrbs === true) return true;
  } catch (_) {}
  return true;
}

// Bars and orbs share a single selection. Stop the old display before
// building the new one so only one subscriber handles each update.
const displays = new Set();

export function refreshVitalsStyle() {
  const showOrbs = isVitalsOrbsActive();
  for (const display of displays) {
    if (display.orbs !== showOrbs && display.stop) {
      display.stop();
      display.stop = null;
    }
  }
  for (const display of displays) {
    if (display.orbs === showOrbs && !display.stop) display.stop = display.start();
  }
}

export function bindVitalsStyle(orbs, start) {
  const display = { orbs, start, stop: orbs === isVitalsOrbsActive() ? start() : null };
  displays.add(display);
  return () => {
    if (displays.delete(display)) display.stop?.();
  };
}

export function setVitalsOrbsActive(active) {
  try {
    localStorage.setItem("hb_vitals_orbs", active ? "1" : "0");
  } catch (_) {}
  refreshVitalsStyle();
}

export function setOrbScale(scale) {
  try {
    localStorage.setItem("hb_orb_scale", String(scale));
  } catch (_) {}
}

export function getOrbScale() {
  return orbScale();
}

export function orbScale() {
  const v = parseFloat(urlParam("orbScale") ?? "");
  if (Number.isFinite(v) && v > 0.2 && v <= 2) return v;
  try {
    const raw = parseFloat(localStorage.getItem("hb_orb_scale") ?? "");
    if (Number.isFinite(raw) && raw > 0.2 && raw <= 2) return raw;
    const gfx = JSON.parse(localStorage.getItem("holtburger_graphics_v1") || "{}");
    const s = parseFloat(gfx?.extras?.orbScale);
    if (Number.isFinite(s) && s > 0.2 && s <= 2) return s;
  } catch (_) {}
  return DEFAULT_ORB_SCALE;
}

export function chatFadeEnabled() {
  const value = urlParam("chatFade");
  if (value === "1" || value === "0") return value === "1";
  try {
    const stored = localStorage.getItem("hb_chat_panel_fade");
    if (stored === "1" || stored === "0") return stored === "1";
    return JSON.parse(localStorage.getItem("holtburger_graphics_v1") || "{}")?.extras?.chatFade === true;
  } catch (_) { return false; }
}

export function setChatFade(value) {
  try {
    localStorage.setItem("hb_chat_panel_fade", value ? "1" : "0");
  } catch (_) {}
}
