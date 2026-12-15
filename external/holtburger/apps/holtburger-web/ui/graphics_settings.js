// Graphics settings — rendered by the Options view's Config tab
// (plugins/options-panel.js) and the legacy bar gear popover (ui/bar.js).
//
// Reads/writes a `holtburger_graphics_v1` localStorage payload and
// mirrors changes onto `window.__quality.flags` so any consumer that
// re-reads them (or any consumer that re-initializes) picks up the new
// value. Most consumers cache at init, so a "Reload" pill appears after
// the first persisted change in a session.

import { displayPreferences } from "../scene3d/display_preferences.js";
import { adaptiveResEnabled } from "../scene3d/adaptive_render_scale.js";
import { textureWarmupMode } from "../scene3d/texture_warmup.js";
import { getQuality } from "../scene3d/quality.js";
import { refreshVitalDocks } from "./hud_scale.js";
import {
  DEFAULT_ORB_SCALE, HUD_PREFERENCE_KEYS, chatFadeEnabled, isVitalsOrbsActive, orbScale,
  refreshVitalsStyle, setChatFade, setOrbScale, setVitalsOrbsActive,
} from "./hud_preferences.js";
import { mountFullscreenControl } from "./fullscreen_toggle.js";
import { frameMeterEnabled, setFrameMeterEnabled } from "./frame_meter.js";
import { bandwidthSetting, setBandwidthSetting, bandwidthTier } from "../scene3d/bandwidth_tier.js";
import {
  isWeatherEnabled,
  setWeatherEnabled,
  onWeatherEnabledChange,
  DAYLIGHT_FILL_DEFAULT,
  getDaylightFillPercent,
  setDaylightFillPercent,
  getDungeonLightPercent,
  setDungeonLightPercent,
} from "../scene3d/visual_options.js";

const LS_KEY = "holtburger_graphics_v1";
const QUALITY_EVENT = "hb-quality-changed";

// Controls that write renderer flags. Tests check these against quality.js.
const QUALITY_BOOL_FLAGS = [
  "antialias",
  "singleShadow",
  "csm",
  "normalMaps",
  "detailFlag",
  "triplanar",
  "pom",
  "statPom",
  "terrainDetailNormal",
  "bloom",
  "vignette",
  "lightShafts",
  "clouds",
  "ssao",
];
const QUALITY_INT_FLAGS = ["subdivLevel", "anisotropy"];

// Non-quality extras persisted alongside the flags. Keep unused legacy
// keys to preserve older saved settings. Controls need a live consumer.
const EXTRA_DEFAULTS = Object.freeze({
  renderScale: 1.0,
  autoResolution: true,
  textureWarmup: "auto",
  daylightFill: DAYLIGHT_FILL_DEFAULT,
  dungeonLight: 0,
  toneMapping: "default",
  exposure: 1.0,
  shadowMapSize: 2048,
  entityTickDistance: 120,
  nameplateDistance: 60,
  maxParticles: 256,
  maxDynamicLights: 64,
  targetFps: 0,         // 0 = unlimited
  fpsCounter: false,
  showRenderStats: false,
  wireframe: false,
  // Combat aids (consumed by scene3d/spell_shape_preview.js, not the renderer).
  // Cast-stability ring: a 6 m ground circle frozen where you begin a cast
  // (ACE Windup_MaxMove; leaving it fizzles the cast for PK chars). Off by
  // default — an opt-in aid, no retail equivalent (retail only toasted the
  // server's "You have moved too far!" WeenieError, drew no circle).
  castStabilityRing: false,
  // HUD & Interface options (Area 10 parity)
  vitalsOrbs: true,
  orbScale: DEFAULT_ORB_SCALE,
  chatFade: false,
  // Live cloud-associated weather effects toggle (snow, rain, lightning)
  weatherEffects: true,
});

export function loadGraphicsState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyState();
    return {
      preset: typeof parsed.preset === "string" ? parsed.preset : null,
      flags: (parsed.flags && typeof parsed.flags === "object") ? parsed.flags : {},
      extras: { ...EXTRA_DEFAULTS, ...(parsed.extras || {}), ...displayPreferences(parsed.extras) },
    };
  } catch (_e) {
    return emptyState();
  }
}

function emptyState() {
  return { preset: null, flags: {}, extras: { ...EXTRA_DEFAULTS } };
}

function saveGraphicsState(state) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
  } catch (_e) {
    /* quota — silent */
  }
}

function dispatchQualityChanged(detail) {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(QUALITY_EVENT, { detail }));
  } catch (_e) {
    /* CustomEvent unsupported — silent */
  }
}

// Mutate window.__quality.flags so non-reloading consumers see the new
// value. The reload pill still appears because most consumers cache
// the flag at init, but for any that re-read (or new consumers added)
// this keeps the mirror coherent.
function mirrorOntoWindowQuality(flag, value) {
  if (typeof window === "undefined") return;
  const q = window.__quality;
  if (!q || !q.flags) return;
  q.flags[flag] = value;
}

function setQualityFlag(state, flag, value) {
  state.flags[flag] = value;
  saveGraphicsState(state);
  mirrorOntoWindowQuality(flag, value);
  dispatchQualityChanged({ kind: "flag", flag, value });
}

function setPreset(state, preset) {
  state.preset = preset;
  state.flags = {}; // a preset switch clears per-flag overrides
  saveGraphicsState(state);
  if (typeof window !== "undefined" && window.__quality) {
    window.__quality.preset = preset;
  }
  dispatchQualityChanged({ kind: "preset", preset });
}

function setExtra(state, key, value) {
  state.extras[key] = value;
  saveGraphicsState(state);
  dispatchQualityChanged({ kind: "extra", key, value });
}

function clearOverrides(state) {
  state.preset = null;
  state.flags = {};
  state.extras = { ...EXTRA_DEFAULTS };
  saveGraphicsState(state);
  try {
    for (const key of HUD_PREFERENCE_KEYS) localStorage.removeItem(key);
  } catch (_) {}
  setBandwidthSetting("auto");
  applyChatFade();
  refreshVitalsStyle();
  refreshVitalDocks();
  dispatchQualityChanged({ kind: "clear" });
}

// Live-applyable changes — these don't require reload.
function applyRenderScaleLive(extras) {
  if (typeof window === "undefined") return;
  try {
    window.__displayResolution?.set(displayPreferences(extras, window.location?.search));
  } catch (_) { /* the renderer may still be starting */ }
}

/**
 * Re-apply the live-applicable extras from the persisted blob. The Options
 * view's Cancel button restores `holtburger_graphics_v1` to its on-open
 * snapshot and then calls this so render scale + the cast ring snap back
 * without a reload (HUD overhaul 2026-10-05).
 */
export function reapplyLiveGraphics() {
  const s = loadGraphicsState();
  applyRenderScaleLive(s.extras);
  setFrameMeterEnabled(s.extras.fpsCounter);
  setDaylightFillPercent(s.extras.daylightFill);
  setDungeonLightPercent(s.extras.dungeonLight);
  try {
    if (typeof localStorage !== "undefined" && localStorage) {
      const rawW = localStorage.getItem("holtburger_weather_enabled_v1");
      if (rawW === "true" || rawW === "1" || rawW === "false" || rawW === "0") {
        setWeatherEnabled(rawW === "true" || rawW === "1", { syncServer: false, persist: false });
      }
    }
  } catch (_) {}
  applyChatFade();
  refreshVitalsStyle();
  refreshVitalDocks();
  dispatchQualityChanged({ kind: "restore" });
}

// ---------------------------------------------------------------------------
// Gameplay and Chat use these same controls. Write both the shared
// options blob and the individual preferences read by older clients.
function applyChatFade() {
  if (typeof document === "undefined") return;
  const panel = document.getElementById("hb-chat-panel");
  if (panel) panel.dataset.fade = chatFadeEnabled() ? "1" : "0";
}

export function appendVitalsControls(container, state) {
  container.appendChild(boolRow("Vitals orbs", isVitalsOrbsActive(), (v) => {
    setVitalsOrbsActive(v);
    setExtra(state, "vitalsOrbs", v);
  }, { hint: "Show health, stamina and mana as orbs. Turn off for classic bars." }));
  container.appendChild(rangeRow({
    label: "Orb scale",
    min: 0.5, max: 1.5, step: 0.01,
    value: orbScale(),
    format: (v) => `${Math.round(v * 100)}%`,
    hint: "Adjusts the three orbs together. Narrow windows limit their maximum size.",
    onInput: (v) => {
      setOrbScale(v);
      setExtra(state, "orbScale", v);
      refreshVitalDocks();
    },
  }));
}

export function chatFadeRow(state, label = "Fade chat window") {
  return boolRow(label, chatFadeEnabled(), (v) => {
    setChatFade(v);
    setExtra(state, "chatFade", v);
    applyChatFade();
  }, { hint: "Fades chat to 45% opacity at rest. Hover or type to bring it back." });
}

// ---------------------------------------------------------------------------
// Rendering ------------------------------------------------------------------
//
// HUD overhaul 2026-10-05 — every control is a shared-kit control
// (`input.hbk-check` retail orb checkbox, `input.hbk-range`,
// `select.hbk-select`, `hbk-btn-brass` preset tags, `hbk-btn-small`),
// labels are real <label for> elements so clicking the text toggles the
// box, and the controls that NOTHING reads were removed (R9 / #153
// precedent — "removal is the no-op"): Tone mapping, Exposure, Shadow map
// size, the five "Entities & particles" caps and the three "Debug"
// toggles were persisted into `extras` but no consumer ever read them
// (`?exposure=` / `?targetFps=` / `?wireframe=` are URL-only gates in
// scene3d), so the panel advertised settings that silently did nothing.
// EXTRA_DEFAULTS keeps their keys so saved blobs stay well-formed. The
// frame counter now samples completed game renders and can be used live.

const SUBDIV_OPTIONS = [1, 2, 4, 8];

export function renderGraphicsTab(containerEl, { onAnyChange, onWeatherEdit } = {}) {
  // A preset click / reset re-renders in place — dispose the previous
  // render's document-level listeners (fullscreenchange) first so they
  // don't stack up one per re-render.
  try { containerEl.__hbGraphicsDispose?.(); } catch (_e) { /* stale */ }
  const state = loadGraphicsState();
  // The running renderer still has the previous preset. Resolve the
  // pending settings with the same defaults and URL overrides as startup.
  const preview = getQuality(undefined, undefined, state);
  const activePreset = preview.preset;
  let dirty = false;
  const markDirty = () => {
    if (dirty) return;
    dirty = true;
    reloadBanner.style.display = "";
    if (typeof onAnyChange === "function") onAnyChange();
  };

  containerEl.innerHTML = "";
  containerEl.classList.add("hb-graphics");

  // --- Preset row ----------------------------------------------------------
  // Retail-familiar brass tags (gmCombatUI High/Medium/Low 0x06004D1C/1D).
  containerEl.appendChild(makeSectionHeader("Preset"));
  const presetRow = document.createElement("div");
  presetRow.className = "hb-settings-btnrow hb-graphics-presets";
  presetRow.setAttribute("role", "radiogroup");
  presetRow.setAttribute("aria-label", "Graphics preset");
  for (const p of ["low", "mid", "high", "ultra"]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hbk-btn-brass hb-graphics-preset";
    const on = p === activePreset;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", on ? "true" : "false");
    btn.textContent = capitalize(p);
    btn.dataset.preset = p;
    btn.addEventListener("click", () => {
      setPreset(state, p);
      // Re-render the controls so toggles reflect the new preset defaults.
      renderGraphicsTab(containerEl, { onAnyChange, onWeatherEdit });
      containerEl.__hbGraphicsMarkDirty?.();
    });
    presetRow.appendChild(btn);
  }
  containerEl.appendChild(presetRow);

  // Snapshot the effective flag values (preset+overrides) so toggles
  // start in the right position even when nothing is in localStorage yet.
  const effective = preview.flags;
  if (preview.source === "url" && state.preset && state.preset !== activePreset) {
    const note = document.createElement("div");
    note.className = "hb-graphics-note";
    note.textContent = `Saved ${capitalize(state.preset)}. The launch link selects ${capitalize(activePreset)}.`;
    containerEl.appendChild(note);
  }

  // --- Renderer ------------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Renderer"));
  containerEl.appendChild(boolRow("Show frame rate", frameMeterEnabled(), (v) => {
    setFrameMeterEnabled(v);
    setExtra(state, "fpsCounter", v);
  }, { hint: "Shows frames per second and p95. During each sample, 95% of frame times were at or below the displayed value." }));
  containerEl.appendChild(boolRow("Antialiasing", effective.antialias, (v) => {
    setQualityFlag(state, "antialias", v);
    markDirty();
  }));
  const scaled = rangeRow({
    label: "Render scale",
    min: 0.5, max: 1.5, step: 0.05,
    value: state.extras.renderScale,
    format: (v) => `${Math.round(v * 100)}%`,
    hint: "Applies immediately",
    onInput: (v) => {
      setExtra(state, "renderScale", v);
      applyRenderScaleLive(state.extras);
    },
  });
  const refreshScale = () => { scaled.style.display = state.extras.autoResolution ? "none" : ""; };
  containerEl.appendChild(selectRow({
    label: "Resolution",
    options: [["auto", "Automatic"], ["fixed", "Fixed scale"]],
    value: state.extras.autoResolution ? "auto" : "fixed",
    onChange: (mode) => {
      setExtra(state, "autoResolution", mode === "auto");
      refreshScale();
      applyRenderScaleLive(state.extras);
    },
    hint: "Automatic adapts to GPU load. Fixed scale holds the percentage you choose.",
  }));
  refreshScale();
  containerEl.appendChild(scaled);
  const search = typeof window !== "undefined" ? window.location?.search : "";
  const link = displayPreferences({}, search);
  if (!link.autoResolution || !adaptiveResEnabled()) {
    const note = document.createElement("div");
    note.className = "hb-graphics-note";
    note.textContent = !link.autoResolution
      ? `This link keeps render scale at ${Math.round(link.renderScale * 100)}%.`
      : "Automatic resolution is off for this link.";
    containerEl.appendChild(note);
  }
  containerEl.appendChild(selectRow({
    label: "Texture uploads",
    options: [["auto", "Automatic"], ["on", "While idle"], ["off", "On demand"]],
    value: state.extras.textureWarmup,
    onChange: (v) => {
      setExtra(state, "textureWarmup", v);
      markDirty();
    },
    hint: "Preparing textures while idle can smooth camera turns. On demand uses less graphics memory. Reload to apply.",
  }));
  if (new URLSearchParams(search).has("textureWarmup")) {
    const note = document.createElement("div");
    note.className = "hb-graphics-note";
    const mode = textureWarmupMode(link.textureWarmup);
    note.textContent = mode === "on" ? "This link uploads textures while idle."
      : mode === "off" ? "This link loads textures on demand."
      : "This link selects automatic texture uploads.";
    containerEl.appendChild(note);
  }

  // --- Shadows -------------------------------------------------------------
  // Store the mode in one write so observers never see both paths on
  // or a transient Off. Do not consult the retired flags.shadows key.
  containerEl.appendChild(makeSectionHeader("Shadows"));
  containerEl.appendChild(selectRow({
    label: "Sun shadows",
    options: [["off", "Off"], ["single", "Nearby"], ["csm", "Cascaded (CSM)"]],
    value: effective.csm ? "csm" : effective.singleShadow ? "single" : "off",
    hint: "Nearby uses one shadow map. Cascaded covers a wider area with three maps. Reload to apply.",
    onChange: (mode) => {
      state.flags.csm = mode === "csm";
      state.flags.singleShadow = mode === "single";
      saveGraphicsState(state);
      for (const flag of ["csm", "singleShadow"]) mirrorOntoWindowQuality(flag, state.flags[flag]);
      for (const flag of ["csm", "singleShadow"]) {
        dispatchQualityChanged({ kind: "flag", flag, value: state.flags[flag] });
      }
      markDirty();
    },
  }));

  // --- Materials -----------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Materials"));
  containerEl.appendChild(boolRow("Normal maps", effective.normalMaps, (v) => {
    setQualityFlag(state, "normalMaps", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Detail textures", effective.detailFlag, (v) => {
    setQualityFlag(state, "detailFlag", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Triplanar mapping", effective.triplanar, (v) => {
    setQualityFlag(state, "triplanar", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Parallax relief (POM)", effective.pom, (v) => {
    setQualityFlag(state, "pom", v);
    setQualityFlag(state, "statPom", v);
    markDirty();
  }));
  containerEl.appendChild(selectRow({
    label: "Anisotropic filtering",
    options: [
      ["1", "1× (Off)"],
      ["2", "2×"],
      ["4", "4×"],
      ["8", "8×"],
      ["16", "16×"],
    ],
    value: String(effective.anisotropy || 1),
    onChange: (v) => { setQualityFlag(state, "anisotropy", Number(v)); markDirty(); },
  }));
  // "Hero models" checkbox REMOVED 2026-08: `hero` was a preset key with zero
  // consumers repo-wide (never read by any render path), so the checkbox
  // toggled nothing. See external/holtburger/docs/quality-presets.md.

  // --- Terrain -------------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Terrain"));
  containerEl.appendChild(boolRow("Terrain detail normals", effective.terrainDetailNormal, (v) => {
    setQualityFlag(state, "terrainDetailNormal", v); markDirty();
  }));
  containerEl.appendChild(selectRow({
    label: "Terrain subdivision",
    options: SUBDIV_OPTIONS.map((n) => [String(n), `${n}×`]),
    value: String(effective.subdivLevel),
    onChange: (v) => { setQualityFlag(state, "subdivLevel", Number(v)); markDirty(); },
  }));

  // --- Environment ---------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Environment"));
  containerEl.appendChild(boolRow("Volumetric clouds", effective.clouds, (v) => {
    setQualityFlag(state, "clouds", v); markDirty();
  }, { hint: "Enables volumetric cloud raymarching (required for light shafts)." }));
  const weatherRow = boolRow("Weather effects", isWeatherEnabled(), (v) => {
    onWeatherEdit?.(isWeatherEnabled());
    setExtra(state, "weatherEffects", v);
    setWeatherEnabled(v);
  }, { hint: "Snow, rain, lightning, and storm effects (applies immediately)." });
  const weatherCb = typeof weatherRow.querySelector === "function"
    ? weatherRow.querySelector('input[type="checkbox"]')
    : (weatherRow.children || []).find((c) => c && c.tagName === "INPUT");
  const unsubWeather = onWeatherEnabledChange((enabled) => {
    if (weatherCb) weatherCb.checked = !!enabled;
  });
  containerEl.appendChild(weatherRow);
  containerEl.appendChild(rangeRow({
    label: "Daylight in shade",
    min: 0, max: 100, step: 5,
    value: getDaylightFillPercent(),
    format: v => v ? `${v}%` : "Off",
    hint: "Brings out detail on shaded characters and buildings. Fades at dusk and stays off in dungeons.",
    onInput: v => {
      setDaylightFillPercent(v);
      setExtra(state, "daylightFill", getDaylightFillPercent());
    },
  }));
  containerEl.appendChild(rangeRow({
    label: "Extra dungeon light",
    min: 0, max: 100, step: 5,
    value: getDungeonLightPercent(),
    format: v => v ? `${v}%` : "Off",
    hint: "Reveals detail in dark rooms. The default tone curve preserves bright lights. Areas open to daylight stay unchanged.",
    onInput: v => {
      setDungeonLightPercent(v);
      setExtra(state, "dungeonLight", getDungeonLightPercent());
    },
  }));

  // --- Post-processing -----------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Post-processing"));
  containerEl.appendChild(boolRow("Bloom", effective.bloom, (v) => {
    setQualityFlag(state, "bloom", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Vignette", effective.vignette, (v) => {
    setQualityFlag(state, "vignette", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Light shafts", effective.lightShafts, (v) => {
    setQualityFlag(state, "lightShafts", v); markDirty();
  }));
  containerEl.appendChild(boolRow("Screen-space ambient occlusion (SSAO)", effective.ssao, (v) => {
    setQualityFlag(state, "ssao", v); markDirty();
  }, { hint: "Adds contact darkening at corners, recesses, and ground seams." }));

  // --- Interface -----------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Interface"));
  appendVitalsControls(containerEl, state);
  containerEl.appendChild(chatFadeRow(state));

  // --- Combat --------------------------------------------------------------
  // Cast-stability ring applies live (no reload) — spell_shape_preview.js
  // re-reads the persisted value on the hb-quality-changed event.
  containerEl.appendChild(makeSectionHeader("Combat aids"));
  containerEl.appendChild(boolRow("Cast-stability ring", state.extras.castStabilityRing, (v) => {
    setExtra(state, "castStabilityRing", v);
  }, { hint: "Draws the 6 m circle you must stay inside while casting." }));

  // --- Downloads ------------------------------------------------------------
  // `?bandwidth` (2026-10-06). "Small" skips the optional detail downloads
  // (upscaled statics textures, 1024² terrain, roughness/AO sidecars,
  // detail/macro maps, atmosphere LUTs) — ~250 MB on a fresh visit to a busy
  // town; "Auto" measures this page's own download rate. Reload to apply.
  containerEl.appendChild(makeSectionHeader("Downloads"));
  let tierNote = "";
  try {
    const r = bandwidthTier();
    tierNote = `This session: ${r.tier === "low" ? "small" : "full"}` +
      (r.bps ? ` (measured ${(r.bps / 1024).toFixed(0)} KB/s)` : ` (${r.source})`);
  } catch (_e) { /* tier unresolvable: no note */ }
  containerEl.appendChild(selectRow({
    label: "Download size",
    options: [
      ["auto", "Auto (match my connection)"],
      ["low", "Small (slow connection)"],
      ["high", "Full detail"],
    ],
    value: bandwidthSetting(),
    hint: tierNote || undefined,
    onChange: (v) => { setBandwidthSetting(v); markDirty(); },
  }));

  // --- Display ---------------------------------------------------------------
  containerEl.appendChild(makeSectionHeader("Display"));
  const fullscreenRow = document.createElement("div");
  fullscreenRow.className = "hb-graphics-row hb-graphics-fullscreen";
  const disposeFullscreen = mountFullscreenControl(fullscreenRow);
  // ui/fullscreen_toggle.js styles its button/status inline (glass-era
  // chrome); swap those for the kit so the row matches the panel.
  restyleFullscreenControl(fullscreenRow);
  containerEl.appendChild(fullscreenRow);

  // --- Reload banner + reset ----------------------------------------------
  const reloadBanner = document.createElement("div");
  reloadBanner.className = "hb-graphics-reload";
  reloadBanner.style.display = "none";
  const reloadText = document.createElement("span");
  reloadText.textContent = "Some changes take effect after a reload.";
  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "hbk-btn-small hb-graphics-reload-btn";
  reloadBtn.textContent = "Reload";
  reloadBtn.addEventListener("click", () => {
    if (typeof window !== "undefined") window.location.reload();
  });
  reloadBanner.appendChild(reloadText);
  reloadBanner.appendChild(reloadBtn);
  containerEl.appendChild(reloadBanner);
  // A preset click re-renders (new closure) — let it re-show the banner.
  containerEl.__hbGraphicsMarkDirty = markDirty;

  const resetRow = document.createElement("div");
  resetRow.className = "hb-settings-btnrow hb-graphics-resetrow";
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "hbk-btn-small hbk-brown";
  resetBtn.textContent = "Restore defaults";
  resetBtn.addEventListener("click", () => {
    onWeatherEdit?.(isWeatherEnabled());
    clearOverrides(state);
    applyRenderScaleLive(state.extras);
    setFrameMeterEnabled(EXTRA_DEFAULTS.fpsCounter);
    setDaylightFillPercent(EXTRA_DEFAULTS.daylightFill);
    setDungeonLightPercent(EXTRA_DEFAULTS.dungeonLight);
    setWeatherEnabled(EXTRA_DEFAULTS.weatherEffects);
    renderGraphicsTab(containerEl, { onAnyChange, onWeatherEdit });
    containerEl.__hbGraphicsMarkDirty?.();
  });
  resetRow.appendChild(resetBtn);
  containerEl.appendChild(resetRow);

  function dispose() {
    // Event listeners on the rows above are attached to DOM nodes inside
    // containerEl; they're garbage-collected when the container is emptied
    // or removed. The fullscreen control attaches a document-level
    // `fullscreenchange` listener that outlives containerEl, so it needs
    // an explicit dispose to avoid stacking listeners on every re-render.
    unsubWeather();
    disposeFullscreen();
    if (containerEl.__hbGraphicsDispose === dispose) containerEl.__hbGraphicsDispose = null;
  }
  containerEl.__hbGraphicsDispose = dispose;
  return dispose;
}

// ---------------------------------------------------------------------------
// Row widgets — shared with ui/camera_settings.js (and styled by both the
// Options view (plugins/options-panel.js) and the legacy bar popover).
// HUD overhaul 2026-10-05: kit classes + <label for> association.

let _rowSeq = 0;
function nextRowId() {
  _rowSeq += 1;
  return `hb-set-${_rowSeq}`;
}

export function makeSectionHeader(text) {
  const h = document.createElement("div");
  h.className = "hb-graphics-section hbk-section-title";
  h.textContent = text;
  return h;
}

export function boolRow(label, value, onChange, { hint } = {}) {
  const row = document.createElement("div");
  row.className = "hb-settings-row hb-graphics-row hb-graphics-bool";
  const id = nextRowId();
  const lbl = document.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "hbk-check";
  cb.id = id;
  cb.checked = !!value;
  cb.addEventListener("change", () => onChange(!!cb.checked));
  if (hint) row.title = hint;
  row.appendChild(lbl);
  row.appendChild(cb);
  return row;
}

export function rangeRow({ label, min, max, step, value, format, onInput, onChange, hint }) {
  const row = document.createElement("div");
  row.className = "hb-settings-row hb-graphics-row hb-graphics-range";
  const id = nextRowId();
  const lbl = document.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const input = document.createElement("input");
  input.type = "range";
  input.className = "hbk-range";
  input.id = id;
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  const val = document.createElement("span");
  val.className = "hb-settings-val";
  const show = (v) => {
    const text = format ? format(Number(v)) : String(v);
    val.textContent = text;
    input.setAttribute("aria-valuetext", text);
  };
  show(value);
  input.addEventListener("input", () => {
    const v = Number(input.value);
    show(v);
    if (typeof onInput === "function") onInput(v);
  });
  if (typeof onChange === "function") {
    input.addEventListener("change", () => onChange(Number(input.value)));
  }
  if (hint) row.title = hint;
  row.appendChild(lbl);
  row.appendChild(input);
  row.appendChild(val);
  return row;
}

export function selectRow({ label, options, value, onChange, hint }) {
  const row = document.createElement("div");
  row.className = "hb-settings-row hb-graphics-row hb-graphics-selectrow";
  const id = nextRowId();
  const lbl = document.createElement("label");
  lbl.htmlFor = id;
  lbl.textContent = label;
  const sel = document.createElement("select");
  sel.className = "hb-graphics-select hbk-select";
  sel.id = id;
  for (const [v, text] of options) {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = text;
    if (v === value) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener("change", () => onChange(sel.value));
  if (hint) row.title = hint;
  row.appendChild(lbl);
  row.appendChild(sel);
  return row;
}

function restyleFullscreenControl(rowEl) {
  for (const child of Array.from(rowEl.children || [])) {
    if (child.tagName === "BUTTON") {
      child.style.cssText = "";
      child.className = "hbk-btn hb-graphics-fullscreen-btn";
    } else {
      child.style.cssText = "";
      child.className = "hb-graphics-note";
    }
  }
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Exposed so bar.js (or anywhere else) can re-read the persisted
// state if needed.
export const __test_only = {
  QUALITY_BOOL_FLAGS,
  QUALITY_INT_FLAGS,
  EXTRA_DEFAULTS,
  effectiveFlags: (state) => getQuality(undefined, undefined, state).flags,
};
