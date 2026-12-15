import { renderGraphicsTab } from "./graphics_settings.js";
import { renderCameraTab } from "./camera_settings.js";
import { resolveLocalBinding, matchesBinding, LOCAL_ACTION_IDS } from "./keymap.js";
import { escapeHtml } from "./ac_html.js";
import { hudWeatherControlVisible } from "./hud_diet.js";
import {
  isWeatherEnabled,
  toggleWeatherEnabled,
  onWeatherEnabledChange,
} from "../scene3d/visual_options.js";

const STYLE_ID = "hb-bar-style";
const BAR_CLASS = "hb-bar";
const PANEL_CLASS = "hb-panel";
const SETTINGS_CLASS = "hb-settings";
const PILL_CLASS = "hb-pill";
const WEATHER_PILL_ID = "hb-weather-pill";

// localStorage key — versioned (_v1) so future schema changes can reset cleanly.
const LS_KEY = "holtburger_ui_bar_v1";
const SAVE_DEBOUNCE_MS = 150;

const DEFAULTS = Object.freeze({
  left: null,
  top: null,
  iconSize: 36,
  transparency: 0.7,
  color: "#141418",
  // No retail equivalent: holtburger's plugin bar (combat/spellbook/settings) is a
  // modern-MMO graft. Per direction 2026-05-22, each plugin is being folded into
  // its retail-equivalent panel (combat → inventory/equipment, spellbook → Magic
  // Panel, settings → Options Panel). The bar starts minimized. Its restore
  // button sits next to the weather toggle at the top left by default.
  orientation: "v",
  minimized: true,
});

const CSS = `
  .hb-bar {
    --hb-icon-size: 36px;
    position: fixed;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px;
    background: linear-gradient(180deg, var(--hb-bg-stone-top) 0%, var(--hb-bg-stone-bottom) 100%);
    border: 6px solid transparent;
    border-image: url("./sprites/acsprites/panel.png") 6 / 6px / 0 stretch;
    border-radius: 0;
    color: var(--hb-text-cream);
    font-family: var(--hb-font-serif);
    z-index: 100;
    box-shadow: var(--hb-shadow-panel);
    user-select: none;
    cursor: grab;
  }
  .hb-bar.hb-bar-dragging { cursor: grabbing; }
  .hb-bar.hb-bar-vertical {
    flex-direction: column;
  }
  .hb-bar-icon {
    position: relative;
    width: var(--hb-icon-size);
    height: var(--hb-icon-size);
    display: flex;
    align-items: center;
    justify-content: center;
    background: url("./sprites/acsprites/icon-slot-bg.png") center/100% 100% no-repeat;
    border: none;
    border-radius: 0;
    color: var(--hb-text-cream);
    font-size: calc(var(--hb-icon-size) * 0.55);
    cursor: pointer;
    transition: filter 120ms ease;
    padding: 0;
    font-family: var(--hb-font-serif);
    line-height: 1;
    flex: 0 0 auto;
  }
  .hb-bar-icon:hover {
    filter: brightness(1.25);
  }
  .hb-bar-icon.active {
    background-image: url("./sprites/acsprites/icon-slot-bg2.png");
    filter: brightness(1.15);
  }
  .hb-bar-icon:focus { outline: none; }
  .hb-bar-icon:focus-visible {
    outline: 2px solid rgba(120, 170, 255, 0.7);
    outline-offset: 2px;
  }
  .hb-bar-tooltip {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    padding: 3px 8px;
    background: url("./data/ui-sprites/0x06004CC2.png") repeat, #0b0c10;
    border: 1px solid var(--hbk-gold-dim, #8a7544);
    box-shadow: inset 0 1px 0 rgba(243, 210, 122, 0.14), 0 3px 10px rgba(0, 0, 0, 0.82);
    border-radius: 2px;
    color: var(--hbk-text, #e8dfc8);
    font-size: 12px;
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity 100ms ease;
  }
  .hb-bar.hb-bar-vertical .hb-bar-tooltip {
    bottom: auto;
    left: calc(100% + 6px);
    top: 50%;
    transform: translateY(-50%);
  }
  .hb-bar-icon:hover .hb-bar-tooltip,
  .hb-bar-icon:focus-visible .hb-bar-tooltip {
    opacity: 1;
  }
  .hb-bar-sep {
    width: 1px;
    height: 22px;
    margin: 0 4px;
    background: rgba(217, 180, 90, 0.38);
    flex: 0 0 auto;
  }
  .hb-bar.hb-bar-vertical .hb-bar-sep {
    width: 22px;
    height: 1px;
    margin: 4px 0;
  }
  .hb-bar-slot-empty {
    width: var(--hb-icon-size);
    height: var(--hb-icon-size);
    background: url("./sprites/acsprites/icon-slot-bg.png") center/100% 100% no-repeat;
    border: none;
    border-radius: 0;
    opacity: 0.5;
    flex: 0 0 auto;
  }
  .hb-panel {
    position: fixed;
    width: 280px;
    background: url("./data/ui-sprites/0x06004CC2.png") repeat, var(--hbk-ink, #0b0c10);
    color: var(--hbk-text, #e8dfc8);
    border: 1px solid var(--hbk-gold-dim, #8a7544);
    border-radius: 2px;
    font-family: var(--hbk-font, var(--hb-font-serif, Georgia, serif));
    font-size: 12px;
    z-index: 101;
    box-shadow:
      inset 0 0 0 1px #1c160b,
      inset 0 1px 0 1px rgba(243, 210, 122, 0.12),
      0 0 0 1px #000,
      0 10px 28px rgba(0, 0, 0, 0.72);
    overflow: hidden;
    contain: layout style paint;
  }
  .hb-panel-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    background: linear-gradient(180deg, rgba(74, 60, 30, 0.55) 0%, rgba(21, 18, 12, 0.85) 100%);
    border-bottom: 1px solid var(--hbk-gold-dim, #8a7544);
    color: var(--hbk-gold-bright, #f3d27a);
    text-shadow: 0 1px 0 #000;
    cursor: move;
    user-select: none;
  }
  .hb-panel-title-text {
    font-weight: 600;
    font-size: 13px;
    letter-spacing: 0.03em;
  }
  .hb-panel-close {
    width: 22px;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.45);
    border: 1px solid var(--hbk-gold-deep, #4e3f1f);
    border-radius: 2px;
    color: var(--hbk-gold, #d9b45a);
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 0;
    font-family: inherit;
  }
  .hb-panel-close:hover {
    background: rgba(243, 210, 122, 0.12);
    border-color: var(--hbk-gold-dim, #8a7544);
    color: var(--hbk-gold-bright, #f3d27a);
  }
  .hb-panel-body {
    padding: 12px;
    line-height: 1.45;
  }
  .hb-panel-body .hb-panel-note {
    margin-top: 8px;
    font-size: 11px;
    color: var(--hbk-text-faint, #77705f);
    font-style: italic;
  }
  .hb-settings {
    position: fixed;
    width: 240px;
    max-height: 80vh;
    overflow-y: auto;
    background: url("./data/ui-sprites/0x06004CC2.png") repeat, var(--hbk-ink, #0b0c10);
    color: var(--hbk-text, #e8dfc8);
    border: 1px solid var(--hbk-gold-dim, #8a7544);
    border-radius: 2px;
    font-family: var(--hbk-font, var(--hb-font-serif, Georgia, serif));
    font-size: 12px;
    z-index: 102;
    box-shadow:
      inset 0 0 0 1px #1c160b,
      inset 0 1px 0 1px rgba(243, 210, 122, 0.12),
      0 0 0 1px #000,
      0 10px 28px rgba(0, 0, 0, 0.75);
    padding: 10px 12px;
    contain: layout style paint;
  }
  .hb-settings.hb-settings-wide { width: 320px; }
  .hb-settings-tabs {
    display: flex;
    gap: 3px;
    margin: -2px -2px 10px -2px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--hbk-gold-dim, #8a7544);
  }
  .hb-settings-tab {
    flex: 1 1 0;
    padding: 4px 8px;
    background: linear-gradient(180deg, #2a2418 0%, #15120c 100%);
    border: 1px solid #3a2f18;
    border-radius: 2px;
    color: var(--hbk-text-dim, #a8a090);
    cursor: pointer;
    font-family: inherit;
    font-size: 11px;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .hb-settings-tab:hover {
    background: linear-gradient(180deg, #3a3020 0%, #1b170e 100%);
    color: var(--hbk-text, #e8dfc8);
  }
  .hb-settings-tab.active {
    background: linear-gradient(180deg, #4a3c1e 0%, #1d180d 100%);
    border-color: var(--hbk-gold-dim, #8a7544);
    color: var(--hbk-gold-bright, #f3d27a);
    box-shadow: inset 0 1px 0 rgba(243, 210, 122, 0.22);
  }
  .hb-graphics-section {
    margin: 12px 0 6px 0;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--hbk-gold, #d9b45a);
    border-bottom: 1px solid var(--hbk-gold-deep, #4e3f1f);
    padding-bottom: 3px;
  }
  .hb-graphics-section:first-child { margin-top: 2px; }
  .hb-graphics-row label {
    flex: 1 1 auto;
    color: var(--hbk-text, #e8dfc8);
    font-size: 12px;
  }
  .hb-graphics-row input[type="checkbox"] {
    flex: 0 0 auto;
    width: 14px;
    height: 14px;
    margin: 0;
    accent-color: var(--hbk-gold, #d9b45a);
  }
  .hb-graphics-row input[type="range"] {
    flex: 1 1 90px;
    min-width: 0;
    accent-color: var(--hbk-gold, #d9b45a);
  }
  .hb-graphics-select {
    flex: 0 0 auto;
    background: rgba(0, 0, 0, 0.6);
    color: var(--hbk-text, #e8dfc8);
    border: 1px solid var(--hbk-gold-deep, #4e3f1f);
    border-radius: 2px;
    font-size: 12px;
    padding: 2px 4px;
    font-family: inherit;
  }
  .hb-graphics-tag {
    flex: 0 0 auto;
    color: var(--hbk-gold-bright, #f3d27a);
    font-size: 10px;
    margin-left: 4px;
  }
  .hb-graphics-reload {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding: 6px 8px;
    background: rgba(255, 200, 80, 0.12);
    border: 1px solid rgba(255, 200, 80, 0.35);
    border-radius: 4px;
    color: rgba(255, 220, 150, 0.95);
    font-size: 11px;
  }
  .hb-graphics-reload .hb-settings-btn {
    flex: 0 0 auto;
    padding: 3px 10px;
  }
  .hb-settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .hb-settings-row:last-child { margin-bottom: 0; }
  .hb-settings-row label {
    flex: 0 0 auto;
    color: rgba(255, 255, 255, 0.8);
  }
  .hb-settings-row input[type="range"] { flex: 1 1 auto; min-width: 0; }
  .hb-settings-row input[type="color"] {
    width: 32px; height: 22px;
    background: transparent; border: 1px solid rgba(255,255,255,0.2);
    border-radius: 4px; padding: 0; cursor: pointer;
  }
  .hb-settings-row .hb-settings-val {
    flex: 0 0 36px;
    text-align: right;
    color: rgba(255, 255, 255, 0.6);
    font-variant-numeric: tabular-nums;
  }
  .hb-settings-btnrow {
    display: flex;
    gap: 6px;
    margin-top: 4px;
  }
  .hb-settings-btn {
    flex: 1 1 0;
    padding: 4px 8px;
    background: linear-gradient(180deg, #2a2418 0%, #15120c 100%);
    border: 1px solid var(--hbk-gold-deep, #4e3f1f);
    border-radius: 2px;
    color: var(--hbk-text, #e8dfc8);
    cursor: pointer;
    font-family: inherit;
    font-size: 12px;
  }
  .hb-settings-btn:hover {
    background: linear-gradient(180deg, #3a3020 0%, #1b170e 100%);
    border-color: var(--hbk-gold-dim, #8a7544);
    color: var(--hbk-gold-bright, #f3d27a);
  }
  .hb-settings-btn.active {
    background: linear-gradient(180deg, #4a3c1e 0%, #1d180d 100%);
    border-color: var(--hbk-gold, #d9b45a);
    color: var(--hbk-gold-bright, #f3d27a);
  }
  .hb-pill {
    position: fixed;
    width: 20px;
    height: 20px;
    box-sizing: border-box;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: url("./sprites/acsprites/icon-slot-bg.png") center/100% 100% no-repeat;
    border: none;
    color: var(--hb-text-cream, #f0d8a0);
    font-family: var(--hb-font-serif);
    font-size: 11px;
    line-height: 1;
    cursor: pointer;
    z-index: 100;
    user-select: none;
    opacity: 0.9;
    transition: opacity 120ms ease, filter 120ms ease;
  }
  .hb-pill:focus-visible {
    outline: 2px solid var(--hbk-gold-bright, #f3d27a);
    outline-offset: 1px;
  }
  .hb-pill:hover, .hb-pill:focus-visible {
    opacity: 1;
    filter: brightness(1.2);
  }
  .hb-bar-weather svg {
    width: 66%;
    height: 66%;
    display: block;
    pointer-events: none;
  }
  .hb-pill svg {
    width: 16px;
    height: 16px;
    display: block;
    pointer-events: none;
  }
  .hb-bar-weather.is-weather-off {
    opacity: 0.72;
  }
  .hb-weather-pill.is-weather-off {
    color: var(--hb-text-cream-bright, #f0e8d0);
  }
  .hb-bar-weather .hb-weather-slash,
  .hb-weather-pill .hb-weather-slash {
    display: none;
  }
  .hb-bar-weather.is-weather-off .hb-weather-slash,
  .hb-weather-pill.is-weather-off .hb-weather-slash {
    display: inline;
  }
`;

const WEATHER_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 16.5h9.2a3.8 3.8 0 0 0 .5-7.56A5.2 5.2 0 0 0 7.1 7.6 4.1 4.1 0 0 0 7.5 16.5Z"/><line x1="9" y1="19" x2="8" y2="21.2"/><line x1="13" y1="19" x2="12" y2="21.2"/><line x1="17" y1="19" x2="16" y2="21.2"/><line class="hb-weather-slash" x1="4" y1="4" x2="20" y2="20" stroke="#f09070" stroke-width="2.3"/></svg>`;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULTS };
    return { ...DEFAULTS, ...parsed };
  } catch (_e) {
    return { ...DEFAULTS };
  }
}

function makeSaver() {
  let timer = null;
  return function save(state) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(state));
      } catch (_e) { /* quota or disabled — silently ignore */ }
    }, SAVE_DEBOUNCE_MS);
  };
}

function makeIcon(slot) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "hb-bar-icon";
  btn.dataset.pluginId = slot.id;
  btn.setAttribute("aria-label", slot.name);

  // Prefer a retail DAT sprite extract (data/ui-sprites/0x06xxxxxx.png)
  // when the plugin exposes `iconSprite` (a 0x06* DID string). Fall back
  // to the emoji `icon` string so plugins without a mapped sprite still
  // render. The <img> uses pixelated rendering to keep the 32×32 retail
  // sprite crisp at any DPR.
  if (slot.iconSprite) {
    const img = document.createElement("img");
    img.src = `./data/ui-sprites/${slot.iconSprite}.png`;
    img.alt = slot.name;
    img.draggable = false;
    img.style.cssText = "width:100%;height:100%;image-rendering:pixelated;pointer-events:none;";
    img.addEventListener("error", () => {
      // Sprite missing — drop back to the emoji.
      img.remove();
      const t = document.createElement("span");
      t.className = "hb-bar-icon-emoji";
      t.textContent = slot.icon;
      btn.insertBefore(t, btn.firstChild);
    });
    btn.appendChild(img);
  } else {
    btn.textContent = slot.icon;
  }

  const tip = document.createElement("span");
  tip.className = "hb-bar-tooltip";
  tip.textContent = slot.name;
  btn.appendChild(tip);

  return btn;
}

function makePanel(slot, anchorRect, hostState) {
  const panel = document.createElement("div");
  panel.className = PANEL_CLASS;
  panel.dataset.pluginId = slot.id;
  // hostState is currently unused inside makePanel but threaded
  // through so future plugin activate() calls can read host state
  // (selected target, etc) without a global.
  void hostState;

  const title = document.createElement("div");
  title.className = "hb-panel-title";

  const titleText = document.createElement("span");
  titleText.className = "hb-panel-title-text";
  titleText.textContent = slot.name;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "hb-panel-close";
  closeBtn.setAttribute("aria-label", "Close panel");
  closeBtn.textContent = "×";

  title.appendChild(titleText);
  title.appendChild(closeBtn);

  const body = document.createElement("div");
  body.className = "hb-panel-body";
  body.innerHTML = "";
  // Slot may provide either a static `panelBody` string OR an
  // `activate(bodyEl)` function (Phase D plugin pattern). When
  // activate is provided the plugin owns the body's contents;
  // when panelBody is provided we render the legacy stub layout.
  if (typeof slot.activate !== "function") {
    const main = document.createElement("div");
    main.textContent = slot.panelBody ?? slot.name;
    body.appendChild(main);
    const note = document.createElement("div");
    note.className = "hb-panel-note";
    note.textContent =
      "Plugin facade is wired but no plugin logic exists yet.";
    body.appendChild(note);
  }

  panel.appendChild(title);
  panel.appendChild(body);

  const panelW = 280;
  const panelH = 140;
  const margin = 8;
  let left = anchorRect.left + anchorRect.width / 2 + 8;
  let top = anchorRect.top - panelH - 8;
  if (left + panelW > window.innerWidth - margin) {
    left = window.innerWidth - panelW - margin;
  }
  if (left < margin) left = margin;
  if (top < margin) top = anchorRect.bottom + 8;
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;

  return { panel, title, closeBtn };
}

function attachDrag(panel, handle) {
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;
  let dragW = 280;
  let dragH = 140;

  function onDown(ev) {
    if (ev.button !== 0) return;
    if (ev.target.closest(".hb-panel-close")) return;
    dragging = true;
    const rect = panel.getBoundingClientRect();
    originLeft = rect.left;
    originTop = rect.top;
    dragW = rect.width || 280;
    dragH = rect.height || 140;
    startX = ev.clientX;
    startY = ev.clientY;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    ev.preventDefault();
  }
  function onMove(ev) {
    if (!dragging) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    let nl = originLeft + dx;
    let nt = originTop + dy;
    const maxL = window.innerWidth - dragW;
    const maxT = window.innerHeight - dragH;
    if (nl < 0) nl = 0;
    if (nt < 0) nt = 0;
    if (nl > maxL) nl = maxL;
    if (nt > maxT) nt = maxT;
    panel.style.left = `${nl}px`;
    panel.style.top = `${nt}px`;
  }
  function onUp() {
    dragging = false;
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  }

  handle.addEventListener("mousedown", onDown);
  return () => {
    handle.removeEventListener("mousedown", onDown);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  };
}

export function mountBar({ client, root, slots: slotsOpt }) {
  if (!root) throw new Error("mountBar: root required");
  ensureStyle();

  const existing = root.querySelector(`.${BAR_CLASS}`);
  if (existing) existing.remove();
  const existingPanel = root.querySelector(`.${PANEL_CLASS}`);
  if (existingPanel) existingPanel.remove();
  const existingSettings = root.querySelector(`.${SETTINGS_CLASS}`);
  if (existingSettings) existingSettings.remove();
  const existingPill = root.querySelector(`.${PILL_CLASS}`);
  if (existingPill) existingPill.remove();
  const existingWeatherPill = root.querySelector(`#${WEATHER_PILL_ID}`);
  if (existingWeatherPill) existingWeatherPill.remove();

  const state = loadState();
  const save = makeSaver();
  const persist = () => save(state);

  const slots = Array.isArray(slotsOpt) && slotsOpt.length > 0
    ? slotsOpt
    : [
        {
          id: "rynthsuite",
          name: "RynthSuite",
          icon: "⚔",
          panelBody: "RynthSuite — the bot dashboard: ⚒ beside the toolbar or Shift+F12 (plugins/rynth-hud.js).",
        },
      ];

  const bar = document.createElement("div");
  bar.className = BAR_CLASS;
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Holtburger plugin bar");

  const iconButtons = new Map();
  for (const slot of slots) {
    // `iconHidden` slots register through the plugin system (and
    // run their `mount` lifecycle below) but don't take up a bar
    // icon. Used by always-on overlays like the vitals HUD whose
    // presentation is the screen-edge widget itself, not a panel
    // opened from a bar click. Pre-2026-05-17 the vitals HUD was
    // bolted directly into index.html; the `mount` + `iconHidden`
    // hooks let it move under the plugin framework without
    // claiming bar real estate.
    if (slot.iconHidden) continue;
    const btn = makeIcon(slot);
    iconButtons.set(slot.id, btn);
    bar.appendChild(btn);
  }

  // Per-slot mount lifecycle. Runs once at bar init for every slot
  // (including iconHidden ones). Plugins that need an always-on
  // presence — vitals overlay, ambient HUD chrome, compass — wire
  // their DOM here. Activate() still fires later on panel-open for
  // plugins that have an icon. The returned disposer is wired into
  // the bar's teardown path (TODO: bar teardown not yet plumbed —
  // mount-only plugins live for the lifetime of the page).
  const slotMountDisposers = [];
  for (const slot of slots) {
    if (typeof slot.mount !== "function") continue;
    try {
      const dispose = slot.mount({ client, slot, root, bar });
      if (typeof dispose === "function") {
        slotMountDisposers.push(dispose);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(`[bar] slot.mount threw for ${slot.id}:`, e);
    }
  }

  const sep = document.createElement("div");
  sep.className = "hb-bar-sep";
  sep.setAttribute("aria-hidden", "true");
  bar.appendChild(sep);

  const placeholder = document.createElement("div");
  placeholder.className = "hb-bar-slot-empty";
  placeholder.setAttribute("aria-hidden", "true");
  bar.appendChild(placeholder);

  // Weather toggle icon on HUD bar — toggles snow, rain, and lightning effects live.
  const weatherBtn = document.createElement("button");
  weatherBtn.type = "button";
  weatherBtn.id = "hb-bar-weather";
  weatherBtn.className = "hb-bar-icon hb-bar-weather";
  weatherBtn.dataset.action = "toggle-weather";
  weatherBtn.title = "Toggle Weather Effects";
  weatherBtn.setAttribute("aria-label", "Toggle Weather Effects");
  const weatherGlyph = document.createElement("span");
  weatherGlyph.className = "hb-bar-weather-glyph";
  weatherGlyph.style.cssText = "display:flex;align-items:center;justify-content:center;width:100%;height:100%;pointer-events:none;";
  weatherGlyph.innerHTML = WEATHER_ICON_SVG;
  weatherBtn.appendChild(weatherGlyph);
  const weatherTip = document.createElement("span");
  weatherTip.className = "hb-bar-tooltip";
  weatherTip.textContent = "Toggle Weather Effects";
  weatherBtn.appendChild(weatherTip);
  if (!hudWeatherControlVisible()) {
    weatherBtn.style.display = "none";
  }
  bar.appendChild(weatherBtn);

  // Gear icon at end of bar — opens settings popover.
  const gearBtn = document.createElement("button");
  gearBtn.type = "button";
  gearBtn.className = "hb-bar-icon hb-bar-gear";
  gearBtn.setAttribute("aria-label", "Bar settings");
  gearBtn.textContent = "⚙";
  const gearTip = document.createElement("span");
  gearTip.className = "hb-bar-tooltip";
  gearTip.textContent = "Settings";
  gearBtn.appendChild(gearTip);
  bar.appendChild(gearBtn);

  root.appendChild(bar);

  // F6 — Avoid forced sync layout on bar repositioning.
  // Cache the bar's content-box size; refresh via ResizeObserver instead of
  // re-reading getBoundingClientRect() inside a rAF after every style write.
  // One synchronous read at init seeds the cache so applyPosition() (called
  // a few lines below at the initial-apply block) has real numbers; the
  // observer then keeps `cachedBounds` current and drives re-clamps after
  // orientation flips and other size-changing edits without a sync layout.
  const initRect = bar.getBoundingClientRect();
  const cachedBounds = { width: initRect.width, height: initRect.height };
  let observedAtLeastOnce = false;
  const barResizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      // Prefer borderBoxSize so we include padding+border like getBoundingClientRect does.
      const box = entry.borderBoxSize && entry.borderBoxSize[0];
      if (box) {
        cachedBounds.width = box.inlineSize;
        cachedBounds.height = box.blockSize;
      } else {
        cachedBounds.width = entry.contentRect.width;
        cachedBounds.height = entry.contentRect.height;
      }
    }
    // Skip the very first observer fire — it just reports the same bounds
    // we already seeded synchronously, and re-clamping here would race with
    // applyPosition() during init.
    if (!observedAtLeastOnce) {
      observedAtLeastOnce = true;
      return;
    }
    // Bounds changed (e.g. orientation flip, icon count, settings tab swap):
    // re-clamp the explicit position against the new size and keep the
    // settings popover anchored to the bar.
    if (state.left != null && state.top != null) {
      const c = clampToViewport(state.left, state.top, cachedBounds.width, cachedBounds.height);
      if (c.left !== state.left || c.top !== state.top) {
        state.left = c.left;
        state.top = c.top;
        bar.style.left = `${state.left}px`;
        bar.style.top = `${state.top}px`;
        persist();
      }
    }
    if (settingsEl) positionSettings(settingsEl);
  });
  barResizeObserver.observe(bar);

  // Pill (minimized state) — created lazily.
  let pill = null;

  function applyStyleVars() {
    bar.style.setProperty("--hb-icon-size", `${state.iconSize}px`);
    bar.style.gap = `${Math.max(2, Math.round(state.iconSize * 0.11))}px`;
  }

  function applyOrientation() {
    if (state.orientation === "v") {
      bar.classList.add("hb-bar-vertical");
    } else {
      bar.classList.remove("hb-bar-vertical");
    }
  }

  function clampToViewport(left, top, w, h) {
    const m = 4;
    let nl = left;
    let nt = top;
    if (nl < m) nl = m;
    if (nt < m) nt = m;
    if (nl + w > window.innerWidth - m) nl = window.innerWidth - w - m;
    if (nt + h > window.innerHeight - m) nt = window.innerHeight - h - m;
    if (nl < m) nl = m;
    if (nt < m) nt = m;
    return { left: nl, top: nt };
  }

  function applyPosition() {
    // If position has been set explicitly, use top-left; otherwise keep bottom-center default.
    if (state.left != null && state.top != null) {
      bar.style.transform = "none";
      bar.style.left = `${state.left}px`;
      bar.style.top = `${state.top}px`;
      bar.style.bottom = "auto";
      // F6 — re-clamp using cached bounds maintained by the ResizeObserver
      // installed at bar mount. No rAF, no fresh getBoundingClientRect read;
      // a subsequent observer fire will catch any size change that happened
      // between writes (e.g. icon count) and run the re-clamp from there.
      const c = clampToViewport(state.left, state.top, cachedBounds.width, cachedBounds.height);
      if (c.left !== state.left || c.top !== state.top) {
        state.left = c.left;
        state.top = c.top;
        bar.style.left = `${state.left}px`;
        bar.style.top = `${state.top}px`;
        persist();
      }
    } else if (state.orientation === "v") {
      // Retail default: right-edge vertical column (matches the icon
      // column in gamesbeat retail reference 2026-05-22).
      bar.style.transform = "translateY(-50%)";
      bar.style.left = "auto";
      bar.style.right = "12px";
      bar.style.top = "50%";
      bar.style.bottom = "auto";
    } else {
      bar.style.transform = "translateX(-50%)";
      bar.style.left = "50%";
      bar.style.top = "auto";
      bar.style.bottom = "12px";
    }
  }

  function resetPosition() {
    state.left = null;
    state.top = null;
    applyPosition();
    persist();
  }

  // Settings popover -------------------------------------------------------

  let settingsEl = null;
  let settingsCleanup = null;

  function positionSettings(el) {
    const barRect = bar.getBoundingClientRect();
    const elW = el.offsetWidth || 240;
    const elH = el.offsetHeight || 200;
    const m = 8;
    // Prefer above bar; fall back to below if no room.
    let left = barRect.right - elW;
    let top = barRect.top - elH - m;
    if (top < m) top = barRect.bottom + m;
    if (left < m) left = m;
    if (left + elW > window.innerWidth - m) left = window.innerWidth - elW - m;
    if (top + elH > window.innerHeight - m) top = window.innerHeight - elH - m;
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function closeSettings() {
    if (!settingsEl) return;
    if (settingsCleanup) settingsCleanup();
    settingsCleanup = null;
    settingsEl.remove();
    settingsEl = null;
    gearBtn.classList.remove("active");
  }

  function openSettings() {
    if (settingsEl) { closeSettings(); return; }
    const el = document.createElement("div");
    el.className = SETTINGS_CLASS;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Bar settings");

    // Tab strip — defaults to the "Bar" tab so existing UX is unchanged.
    const tabs = document.createElement("div");
    tabs.className = "hb-settings-tabs";
    const tabBar = document.createElement("button");
    tabBar.type = "button";
    tabBar.className = "hb-settings-tab active";
    tabBar.textContent = "Bar";
    const tabGraphics = document.createElement("button");
    tabGraphics.type = "button";
    tabGraphics.className = "hb-settings-tab";
    tabGraphics.textContent = "Graphics";
    const tabCamera = document.createElement("button");
    tabCamera.type = "button";
    tabCamera.className = "hb-settings-tab";
    tabCamera.textContent = "Camera";
    tabs.appendChild(tabBar);
    tabs.appendChild(tabGraphics);
    tabs.appendChild(tabCamera);

    // Content area — holds whichever tab is active. Per-tab subtrees
    // are built lazily on first activation.
    const content = document.createElement("div");
    content.className = "hb-settings-content";

    el.appendChild(tabs);
    el.appendChild(content);
    root.appendChild(el);
    settingsEl = el;
    gearBtn.classList.add("active");

    // --- Bar tab body -----------------------------------------------------
    function buildBarTab() {
      content.innerHTML = `
        <div class="hb-settings-row">
          <label for="hb-set-color">Color</label>
          <input id="hb-set-color" type="color" value="${escapeHtml(state.color)}">
        </div>
        <div class="hb-settings-row">
          <label for="hb-set-size">Icon size</label>
          <input id="hb-set-size" type="range" min="28" max="56" step="1" value="${state.iconSize}">
          <span class="hb-settings-val" data-val="size">${state.iconSize}</span>
        </div>
        <div class="hb-settings-row">
          <label for="hb-set-alpha">Transparency</label>
          <input id="hb-set-alpha" type="range" min="0.3" max="1" step="0.05" value="${state.transparency}">
          <span class="hb-settings-val" data-val="alpha">${state.transparency.toFixed(2)}</span>
        </div>
        <div class="hb-settings-row">
          <label>Orientation</label>
          <div class="hb-settings-btnrow" style="margin-top:0">
            <button type="button" class="hb-settings-btn ${state.orientation === "h" ? "active" : ""}" data-orient="h">Horizontal</button>
            <button type="button" class="hb-settings-btn ${state.orientation === "v" ? "active" : ""}" data-orient="v">Vertical</button>
          </div>
        </div>
        <div class="hb-settings-btnrow">
          <button type="button" class="hb-settings-btn" data-action="minimize">Minimize</button>
          <button type="button" class="hb-settings-btn" data-action="reset-pos">Reset position</button>
        </div>
      `;

      const colorInput = content.querySelector("#hb-set-color");
      const sizeInput = content.querySelector("#hb-set-size");
      const alphaInput = content.querySelector("#hb-set-alpha");
      const sizeVal = content.querySelector('[data-val="size"]');
      const alphaVal = content.querySelector('[data-val="alpha"]');

      const onColor = (e) => { state.color = e.target.value; applyStyleVars(); persist(); };
      const onSize = (e) => {
        state.iconSize = Number(e.target.value);
        sizeVal.textContent = String(state.iconSize);
        applyStyleVars();
        persist();
      };
      const onAlpha = (e) => {
        state.transparency = Number(e.target.value);
        alphaVal.textContent = state.transparency.toFixed(2);
        applyStyleVars();
        persist();
      };
      colorInput.addEventListener("input", onColor);
      sizeInput.addEventListener("input", onSize);
      alphaInput.addEventListener("input", onAlpha);

      const orientBtns = content.querySelectorAll("[data-orient]");
      const onOrient = (e) => {
        const o = e.currentTarget.dataset.orient;
        if (o === state.orientation) return;
        state.orientation = o;
        orientBtns.forEach((b) =>
          b.classList.toggle("active", b.dataset.orient === o));
        applyOrientation();
        // F6 — orientation flip changes the bar's box size; the
        // ResizeObserver installed at mount fires and runs the re-clamp +
        // settings-popover reposition from cached bounds. No rAF + sync
        // layout read here. We still need to persist the new orientation,
        // and the observer only persists when clamping moved the bar.
        persist();
      };
      orientBtns.forEach((b) => b.addEventListener("click", onOrient));

      const minBtn = content.querySelector('[data-action="minimize"]');
      const resetBtn = content.querySelector('[data-action="reset-pos"]');
      const onMinimize = () => { closeSettings(); minimize(); };
      const onResetPos = () => { resetPosition(); positionSettings(el); };
      minBtn.addEventListener("click", onMinimize);
      resetBtn.addEventListener("click", onResetPos);

      return () => {
        // Listeners are on content's children which are about to be
        // wiped by the next innerHTML assignment — nothing to clean up
        // explicitly. Kept as a no-op so the activation contract is
        // uniform across tabs.
      };
    }

    // --- Graphics tab body ------------------------------------------------
    function buildGraphicsTab() {
      content.innerHTML = "";
      const dispose = renderGraphicsTab(content, {
        onAnyChange: () => { positionSettings(el); },
      });
      return dispose;
    }

    // --- Camera tab body --------------------------------------------------
    function buildCameraTab() {
      content.innerHTML = "";
      const dispose = renderCameraTab(content, {
        onAnyChange: () => { positionSettings(el); },
      });
      return dispose;
    }

    let activeTabDispose = null;
    function activate(tab) {
      if (activeTabDispose) {
        try { activeTabDispose(); } catch (_e) {}
        activeTabDispose = null;
      }
      tabBar.classList.toggle("active", tab === "bar");
      tabGraphics.classList.toggle("active", tab === "graphics");
      tabCamera.classList.toggle("active", tab === "camera");
      if (tab === "graphics") {
        el.classList.add("hb-settings-wide");
        activeTabDispose = buildGraphicsTab();
      } else if (tab === "camera") {
        el.classList.add("hb-settings-wide");
        activeTabDispose = buildCameraTab();
      } else {
        el.classList.remove("hb-settings-wide");
        activeTabDispose = buildBarTab();
      }
      positionSettings(el);
    }

    tabBar.addEventListener("click", () => activate("bar"));
    tabGraphics.addEventListener("click", () => activate("graphics"));
    tabCamera.addEventListener("click", () => activate("camera"));
    activate("bar");

    positionSettings(el);

    const onDocDown = (ev) => {
      if (ev.target.closest(`.${SETTINGS_CLASS}`)) return;
      if (ev.target.closest(`.${BAR_CLASS}`)) return;
      closeSettings();
    };
    const onKey = (ev) => {
      if (matchesBinding(ev, resolveLocalBinding(LOCAL_ACTION_IDS.CLOSE, "Escape"))) closeSettings();
    };
    window.addEventListener("mousedown", onDocDown, true);
    window.addEventListener("keydown", onKey);

    settingsCleanup = () => {
      if (activeTabDispose) {
        try { activeTabDispose(); } catch (_e) {}
        activeTabDispose = null;
      }
      window.removeEventListener("mousedown", onDocDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }

  gearBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openSettings();
  });

  // Weather toggle (bar button + minimized HUD status pill) ----------------

  let weatherPill = null;

  function syncWeatherButtonVisuals(enabled) {
    const on = !!enabled;
    const label = on ? "Toggle Weather Effects (On)" : "Toggle Weather Effects (Off)";
    weatherBtn.classList.toggle("active", on);
    weatherBtn.classList.toggle("is-weather-off", !on);
    weatherBtn.setAttribute("aria-pressed", on ? "true" : "false");
    weatherTip.textContent = label;
    if (weatherPill) {
      weatherPill.classList.toggle("active", on);
      weatherPill.classList.toggle("is-weather-off", !on);
      weatherPill.setAttribute("aria-pressed", on ? "true" : "false");
      weatherPill.title = label;
    }
  }

  function onToggleWeatherClick(ev) {
    ev?.stopPropagation?.();
    toggleWeatherEnabled();
  }

  weatherBtn.addEventListener("click", onToggleWeatherClick);
  syncWeatherButtonVisuals(isWeatherEnabled());
  const unsubWeather = onWeatherEnabledChange((enabled) => {
    syncWeatherButtonVisuals(enabled);
  });

  // Minimize / restore -----------------------------------------------------

  function minimize() {
    if (state.minimized) return;
    state.minimized = true;
    closePanel();
    closeSettings();
    bar.style.display = "none";
    if (!pill) {
      pill = document.createElement("button");
      pill.type = "button";
      pill.className = PILL_CLASS;
      pill.setAttribute("aria-label", "Restore bar");
      pill.title = "Restore plugin bar";
      pill.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path stroke="currentColor" stroke-width="1.6" d="M2 4h12M2 8h12M2 12h12"/></svg>';
      pill.addEventListener("click", restore);
      root.appendChild(pill);
    }
    if (!weatherPill && hudWeatherControlVisible()) {
      weatherPill = document.createElement("button");
      weatherPill.type = "button";
      weatherPill.id = WEATHER_PILL_ID;
      weatherPill.className = `${PILL_CLASS} hb-weather-pill`;
      weatherPill.dataset.action = "toggle-weather";
      weatherPill.title = "Toggle Weather Effects";
      weatherPill.setAttribute("aria-label", "Toggle Weather Effects");
      weatherPill.innerHTML = WEATHER_ICON_SVG;
      weatherPill.addEventListener("click", onToggleWeatherClick);
      root.appendChild(weatherPill);
      syncWeatherButtonVisuals(isWeatherEnabled());
    }
    // Pin pill near the bar's last known corner, or top-left by default —
    // joins the retail status-icon cluster (peace/combat indicator etc.)
    // since holtburger's plugin bar has no retail equivalent and the pill
    // is the only access point until plugins fold into their retail panels.
    if (state.left != null && state.top != null) {
      pill.style.left = `${state.left}px`;
      pill.style.top = `${state.top}px`;
      pill.style.bottom = "auto";
      pill.style.right = "auto";
      if (weatherPill) {
        weatherPill.style.left = `${state.left + 24}px`;
        weatherPill.style.top = `${state.top}px`;
        weatherPill.style.bottom = "auto";
        weatherPill.style.right = "auto";
      }
    } else {
      pill.style.left = "4px";
      pill.style.top = "4px";
      pill.style.right = "auto";
      pill.style.bottom = "auto";
      if (weatherPill) {
        weatherPill.style.left = "28px";
        weatherPill.style.top = "4px";
        weatherPill.style.right = "auto";
        weatherPill.style.bottom = "auto";
      }
    }
    pill.style.display = "";
    if (weatherPill) {
      weatherPill.style.display = hudWeatherControlVisible() ? "" : "none";
    }
    persist();
  }

  function restore() {
    state.minimized = false;
    if (pill) pill.style.display = "none";
    if (weatherPill) weatherPill.style.display = "none";
    bar.style.display = "";
    persist();
  }

  // Drag-to-reposition the bar --------------------------------------------

  let barDragging = false;
  let barDragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginLeft = 0;
  let dragOriginTop = 0;
  let dragBarW = 0;
  let dragBarH = 0;
  let lastDragLeft = 0;
  let lastDragTop = 0;

  function onBarMouseDown(ev) {
    if (ev.button !== 0) return;
    // Don't start drag from icons, placeholders, or the gear.
    if (ev.target.closest(".hb-bar-icon")) return;
    if (ev.target.closest(".hb-bar-slot-empty")) return;
    const rect = bar.getBoundingClientRect();
    // Convert current (possibly bottom/transform-anchored) position into explicit left/top.
    dragOriginLeft = rect.left;
    dragOriginTop = rect.top;
    dragBarW = rect.width || cachedBounds.width;
    dragBarH = rect.height || cachedBounds.height;
    lastDragLeft = dragOriginLeft;
    lastDragTop = dragOriginTop;
    bar.style.transform = "none";
    bar.style.bottom = "auto";
    bar.style.left = `${dragOriginLeft}px`;
    bar.style.top = `${dragOriginTop}px`;
    barDragging = true;
    barDragMoved = false;
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    bar.classList.add("hb-bar-dragging");
    window.addEventListener("mousemove", onBarMouseMove);
    window.addEventListener("mouseup", onBarMouseUp);
    ev.preventDefault();
  }

  function onBarMouseMove(ev) {
    if (!barDragging) return;
    const dx = ev.clientX - dragStartX;
    const dy = ev.clientY - dragStartY;
    if (!barDragMoved && Math.hypot(dx, dy) > 2) barDragMoved = true;
    const c = clampToViewport(
      dragOriginLeft + dx,
      dragOriginTop + dy,
      dragBarW,
      dragBarH,
    );
    lastDragLeft = c.left;
    lastDragTop = c.top;
    bar.style.left = `${c.left}px`;
    bar.style.top = `${c.top}px`;
  }

  function onBarMouseUp() {
    if (!barDragging) return;
    barDragging = false;
    bar.classList.remove("hb-bar-dragging");
    window.removeEventListener("mousemove", onBarMouseMove);
    window.removeEventListener("mouseup", onBarMouseUp);
    if (barDragMoved) {
      state.left = Math.round(lastDragLeft);
      state.top = Math.round(lastDragTop);
      persist();
    }
  }

  bar.addEventListener("mousedown", onBarMouseDown);

  // Plugin panel logic (preserved) ----------------------------------------

  let openState = null;

  function closePanel() {
    if (!openState) return;
    const { panel, btn, cleanup } = openState;
    cleanup();
    panel.remove();
    btn.classList.remove("active");
    btn.setAttribute("aria-expanded", "false");
    openState = null;
  }

  function openPanel(slot, btn) {
    if (openState) {
      const sameSlot = openState.slot.id === slot.id;
      closePanel();
      if (sameSlot) return;
    }
    const anchorRect = btn.getBoundingClientRect();
    const { panel, title, closeBtn } = makePanel(slot, anchorRect);
    root.appendChild(panel);

    // Phase D — if the slot provides an activate function, hand it
    // the panel body element so the plugin can populate its own UI.
    let activatedDispose = null;
    if (typeof slot.activate === "function") {
      const bodyEl = panel.querySelector(".hb-panel-body");
      try {
        activatedDispose = slot.activate(bodyEl, { client, slot });
      } catch (e) {
        console.warn(`[bar] slot.activate threw for ${slot.id}:`, e);
      }
    }

    const detachDrag = attachDrag(panel, title);
    const onClose = () => closePanel();
    closeBtn.addEventListener("click", onClose);

    btn.classList.add("active");
    btn.setAttribute("aria-expanded", "true");

    openState = {
      slot,
      panel,
      btn,
      cleanup: () => {
        detachDrag();
        closeBtn.removeEventListener("click", onClose);
        if (typeof activatedDispose === "function") {
          try {
            activatedDispose();
          } catch (e) {
            console.warn(`[bar] slot.activate dispose threw for ${slot.id}:`, e);
          }
        }
      },
    };
  }

  for (const slot of slots) {
    // 2026-05-18 fix: iconHidden slots have no bar button (the
    // earlier loop skipped them), so iconButtons.get() returns
    // undefined here and .setAttribute crashes the whole mount.
    // Skip click-wire for them — they live entirely through their
    // `mount` lifecycle.
    const btn = iconButtons.get(slot.id);
    if (!btn) continue;
    btn.setAttribute("aria-expanded", "false");
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (openState && openState.slot.id === slot.id) {
        closePanel();
      } else {
        openPanel(slot, btn);
      }
    });
  }

  // Initial apply from restored state -------------------------------------
  applyStyleVars();
  applyOrientation();
  applyPosition();
  if (state.minimized) {
    // Defer one frame so initial layout is final before swapping to pill.
    requestAnimationFrame(() => {
      state.minimized = false; // minimize() requires false to flip
      minimize();
    });
  }

  return {
    // P6.1 (2026-07-27): programmatic panel API — the backing for
    // client.ui.openPanel/closePanel (plugins/api.js). openPanel takes
    // the same path as an icon click, including the slot.activate()
    // lifecycle and aria/active state.
    /** Open a loaded plugin's panel by manifest id. False when the id
     *  is unknown or the slot has no bar button (iconHidden slots). */
    openPanel(pluginId) {
      const slot = slots.find((s) => s.id === pluginId);
      const btn = iconButtons.get(pluginId);
      if (!slot || !btn) return false;
      openPanel(slot, btn);
      return true;
    },
    /** Close the open panel. With pluginId, only if that plugin owns
     *  the open panel. False when nothing (matching) was open. */
    closePanel(pluginId) {
      if (!openState) return false;
      if (pluginId && openState.slot.id !== pluginId) return false;
      closePanel();
      return true;
    },
    /** Manifest id of the currently open panel, or null. */
    openPanelId() {
      return openState ? openState.slot.id : null;
    },
    toggleWeather() {
      return toggleWeatherEnabled();
    },
    isWeatherEnabled() {
      return isWeatherEnabled();
    },
    destroy() {
      closePanel();
      closeSettings();
      unsubWeather();
      barResizeObserver.disconnect();
      window.removeEventListener("mousemove", onBarMouseMove);
      window.removeEventListener("mouseup", onBarMouseUp);
      bar.removeEventListener("mousedown", onBarMouseDown);
      if (pill) pill.remove();
      if (weatherPill) weatherPill.remove();
      bar.remove();
    },
  };
}
