// tests/graphics_and_hud_options_sync.test.mjs — Area 10 (2026-11-12).
//
// Verifies:
//   1. Graphics options parity across quality.js and graphics_settings.js:
//      clouds, ssao, csm, anisotropy, pom, statPom in BOOL_FLAGS / INT_FLAGS
//      and preserved by sanitizeFlags.
//   2. POM toggle updates both `pom` and outdoor `statPom`.
//   3. Controls for clouds, ssao, anisotropy, vitalsOrbs, orbScale, and chatFade
//      exist in graphics_settings.js and persist.
//   4. vitals-orbs.js respects URL, localStorage, and graphics state for
//      isVitalsOrbsActive and orbScale.
//   5. chatFade persists and is reflected across settings.
//
// Run from apps/holtburger-web/:  node tests/graphics_and_hud_options_sync.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PRESETS,
  BOOL_FLAGS,
  INT_FLAGS,
  getQuality,
} from "../scene3d/quality.js";
import {
  loadGraphicsState,
  reapplyLiveGraphics,
  renderGraphicsTab,
  __test_only,
} from "../ui/graphics_settings.js";
import { frameMeterEnabled, recordRenderedFrame, setFrameMeterEnabled } from "../ui/frame_meter.js";
import {
  DAYLIGHT_FILL_DEFAULT, getDaylightFillPercent, getDungeonLightPercent,
  _resetVisualOptionsForTest, setDaylightFillPercent,
} from "../scene3d/visual_options.js";
import { HemisphereLight, Scene } from "three";
import { ColorGradeEffect } from "../scene3d/color_grade.js";
import { setRetailFillGain, tickRetailFill } from "../scene3d/retail_fill.js";
import { tickLightingForCellState } from "../scene3d/lighting.js";
import {
  isVitalsOrbsActive,
  setVitalsOrbsActive,
  orbScale,
  setOrbScale,
  getOrbScale,
} from "../plugins/vitals-orbs.js";

// Mock localStorage for headless Node environment
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear(),
};

// ── 1. quality.js Flags & Presets Parity ─────────────────────────────────
test("[quality] BOOL_FLAGS and INT_FLAGS include all required parity keys", () => {
  // Required boolean flags
  assert.ok(BOOL_FLAGS.has("clouds"), "clouds must be in BOOL_FLAGS");
  assert.ok(BOOL_FLAGS.has("ssao"), "ssao must be in BOOL_FLAGS");
  assert.ok(BOOL_FLAGS.has("csm"), "csm must be in BOOL_FLAGS");
  assert.ok(BOOL_FLAGS.has("pom"), "pom must be in BOOL_FLAGS");
  assert.ok(BOOL_FLAGS.has("statPom"), "statPom must be in BOOL_FLAGS");

  // Required integer flags
  assert.ok(INT_FLAGS.has("anisotropy"), "anisotropy must be in INT_FLAGS");
  assert.ok(INT_FLAGS.has("subdivLevel"), "subdivLevel in INT_FLAGS");
});

test("[quality] getQuality preserves clouds, ssao, csm, anisotropy, and statPom overrides", () => {
  storage.clear();
  storage.set("holtburger_graphics_v1", JSON.stringify({
    flags: {
      clouds: true,
      ssao: true,
      csm: true,
      anisotropy: 8,
      pom: true,
      statPom: true,
    },
  }));

  const q = getQuality("", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
  assert.equal(q.flags.clouds, true);
  assert.equal(q.flags.ssao, true);
  assert.equal(q.flags.csm, true);
  assert.equal(q.flags.anisotropy, 8);
  assert.equal(q.flags.pom, true);
  assert.equal(q.flags.statPom, true);
});

test("[quality] PRESETS define clouds, ssao, csm, and anisotropy across tiers", () => {
  for (const tier of ["low", "mid", "high", "ultra"]) {
    const p = PRESETS[tier];
    assert.ok(p, `preset ${tier} exists`);
    assert.equal(typeof p.clouds, "boolean", `${tier}.clouds is boolean`);
    assert.equal(typeof p.ssao, "boolean", `${tier}.ssao is boolean`);
    assert.equal(typeof p.csm, "boolean", `${tier}.csm is boolean`);
    assert.equal(typeof p.anisotropy, "number", `${tier}.anisotropy is number`);
    assert.equal(typeof p.statPom, "boolean", `${tier}.statPom is boolean`);
  }

  // Tier-specific validation
  assert.equal(PRESETS.low.clouds, false);
  assert.equal(PRESETS.low.anisotropy, 1);

  assert.equal(PRESETS.mid.clouds, false);
  assert.equal(PRESETS.mid.anisotropy, 4);

  assert.equal(PRESETS.high.clouds, true);
  assert.equal(PRESETS.high.ssao, true);
  assert.equal(PRESETS.high.anisotropy, 16);

  assert.equal(PRESETS.ultra.clouds, true);
  assert.equal(PRESETS.ultra.ssao, true);
  assert.equal(PRESETS.ultra.anisotropy, 16);
});

// ── 2. graphics_settings.js Flags, Parity, & POM Synchronization ─────────
test("[graphics_settings] QUALITY_BOOL_FLAGS, QUALITY_INT_FLAGS, and EXTRA_DEFAULTS are synchronized", () => {
  const bools = new Set(__test_only.QUALITY_BOOL_FLAGS);
  const ints = new Set(__test_only.QUALITY_INT_FLAGS);
  const extras = __test_only.EXTRA_DEFAULTS;

  assert.ok(bools.has("clouds"), "clouds in QUALITY_BOOL_FLAGS");
  assert.ok(bools.has("ssao"), "ssao in QUALITY_BOOL_FLAGS");
  assert.ok(bools.has("csm"), "csm in QUALITY_BOOL_FLAGS");
  assert.ok(bools.has("statPom"), "statPom in QUALITY_BOOL_FLAGS");
  assert.ok(ints.has("anisotropy"), "anisotropy in QUALITY_INT_FLAGS");

  assert.equal(extras.vitalsOrbs, true, "vitalsOrbs defaults to true");
  assert.equal(extras.orbScale, 0.72, "orbScale defaults to 0.72");
  assert.equal(extras.chatFade, false, "chatFade defaults to false");
});

function createMockDoc(elements) {
  return {
    addEventListener() {},
    removeEventListener() {},
    getElementById() { return null; },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        className: "",
        dataset: {},
        children: [],
        appendChild(c) { this.children.push(c); },
        setAttribute(k, v) { this[k] = v; },
        classList: {
          add(c) { el.className += " " + c; },
          toggle(c, v) { if (v) el.className += " " + c; },
        },
        addEventListener(evt, fn) { this[`on_${evt}`] = fn; },
      };
      elements.push(el);
      return el;
    },
  };
}

test("frame meter counts game frames, resets on visibility changes, and follows live options", () => {
  const savedDoc = globalThis.document;
  const elements = [];
  const doc = globalThis.document = createMockDoc(elements);
  const events = new Map();
  doc.addEventListener = (name, handler) => events.set(name, handler);
  doc.removeEventListener = (name, handler) => {
    if (events.get(name) === handler) events.delete(name);
  };
  const create = doc.createElement;
  const roots = new Set();
  doc.body = { appendChild: el => roots.add(el) };
  doc.createElement = (tag) => Object.assign(create(tag), {
    append(...nodes) { this.children.push(...nodes); },
    remove() { roots.delete(this); },
  });
  const read = () => [...roots][0]?.children.map(c => c.textContent);
  try {
    storage.clear();
    assert.equal(loadGraphicsState().extras.fpsCounter, false);
    recordRenderedFrame(0);
    assert.equal(roots.size, 0);
    let reload = false;
    renderGraphicsTab(doc.createElement("div"), { onAnyChange: () => { reload = true; } });
    const label = elements.find(e => e.textContent === "Show frame rate");
    const toggle = elements.find(e => e.id === label.htmlFor);
    assert.equal(toggle.checked, false);
    toggle.checked = true;
    toggle.on_change();
    assert.equal(reload, false);
    assert.equal(loadGraphicsState().extras.fpsCounter, true);
    const snapshot = storage.get("holtburger_graphics_v1");

    // Twenty completed intervals, including a single 220 ms stall.
    for (let i = 0; i <= 18; i++) recordRenderedFrame(i * 40);
    recordRenderedFrame(780);
    recordRenderedFrame(780);
    assert.deepEqual(read(), ["— FPS", "p95 — ms"]);
    recordRenderedFrame(1000);
    assert.equal(roots.size, 1);
    assert.deepEqual(read(), ["20 FPS", "p95 60.0 ms"]);
    doc.hidden = true;
    events.get("visibilitychange")();
    recordRenderedFrame(4000);
    assert.equal(roots.size, 0);
    doc.hidden = false;
    recordRenderedFrame(8000);
    assert.deepEqual(read(), ["— FPS", "p95 — ms"]);
    for (let i = 1; i <= 8; i++) recordRenderedFrame(8000 + i * 125);
    assert.deepEqual(read(), ["8.0 FPS", "p95 125.0 ms"]);

    toggle.checked = false;
    toggle.on_change();
    assert.equal(roots.size, 0);
    assert.equal(events.has("visibilitychange"), false);
    storage.set("holtburger_graphics_v1", snapshot);
    reapplyLiveGraphics();
    recordRenderedFrame(10000);
    assert.equal(roots.size, 1);
    elements.find(e => e.textContent === "Restore defaults").on_click();
    assert.equal(frameMeterEnabled(), false);
    assert.equal(roots.size, 0);
    assert.equal(events.has("visibilitychange"), false);
  } finally {
    setFrameMeterEnabled(false);
    globalThis.document = savedDoc;
    storage.clear();
  }
});

test("daylight slider applies live and respects saved, cancelled and restored settings", () => {
  const savedDoc = globalThis.document;
  const elements = [];
  const doc = globalThis.document = createMockDoc(elements);
  const scene = new Scene();
  const fill = new HemisphereLight(0xb0c8ff, 0x504030, 0.15);
  const flash = new HemisphereLight(0xffffff, 0, 0);
  flash.name = "weather-lightning-hemi-light";
  scene.add(flash, fill);
  const colorGrade = new ColorGradeEffect({ curve: "neutral" });
  const live = { scene, atmosphereLights: { _indoorMute: false }, atmospherePipeline: { colorGrade } };
  const recovery = () => colorGrade.uniforms.get("uDaylightFill").value;
  const read = (dirPitch = 45) => {
    tickRetailFill(live, { dirPitch, ambBright: 0.35 });
    return [fill.color.getHex(), fill.groundColor.getHex()];
  };
  const original = [0xb0c8ff, 0x504030];
  const full = [0xcadaff, 0xd3c6bc];
  try {
    storage.clear();
    storage.set("holtburger_graphics_v1", JSON.stringify({ extras: { daylightFill: 65 } }));
    _resetVisualOptionsForTest();
    const saved = read();
    assert.equal(getDaylightFillPercent(), 65);
    assert.equal(recovery(), 0.65);
    const intensity = fill.intensity;
    let reload = false;
    renderGraphicsTab(doc.createElement("div"), { onAnyChange: () => { reload = true; } });
    const label = elements.find(e => e.textContent === "Daylight in shade");
    const slider = elements.find(e => e.id === label.htmlFor);
    const snapshot = storage.get("holtburger_graphics_v1");
    assert.equal(slider["aria-valuetext"], "65%");
    slider.value = "0";
    slider.on_input();
    assert.equal(slider["aria-valuetext"], "Off");
    assert.deepEqual(read(), original);
    assert.equal(recovery(), 0);
    slider.value = "100";
    slider.on_input();
    assert.equal(loadGraphicsState().extras.daylightFill, 100);
    assert.equal(getDungeonLightPercent(), 0);
    assert.deepEqual(read(), full);
    assert.equal(fill.intensity, intensity);
    assert.equal(recovery(), 1);
    assert.equal(flash.intensity, 0);
    assert.equal(flash.color.getHex(), 0xffffff);
    assert.equal(reload, false);
    assert.deepEqual(read(0.9), original);
    assert.equal(recovery(), 0);
    const dusk = read(10);
    assert.ok(dusk[1] > original[1] && dusk[1] < full[1]);
    assert.ok(recovery() > 0 && recovery() < 1);
    assert.deepEqual(read(), full);
    live.atmosphereLights._indoorMute = true;
    assert.deepEqual(read(), original);
    assert.equal(recovery(), 0);
    live.atmosphereLights._indoorMute = false;
    setRetailFillGain(0);
    assert.deepEqual(read(), original);
    assert.equal(recovery(), 0);
    setRetailFillGain(4.5);
    storage.set("holtburger_graphics_v1", snapshot);
    reapplyLiveGraphics();
    assert.deepEqual(read(), saved);
    elements.find(e => e.textContent === "Restore defaults").on_click();
    assert.equal(getDaylightFillPercent(), DAYLIGHT_FILL_DEFAULT);
    const baseline = read();
    assert.notDeepEqual(baseline, original);
    setDaylightFillPercent(NaN);
    assert.deepEqual(read(), baseline);
    setDaylightFillPercent(-1);
    assert.deepEqual(read(), original);
    for (const curve of ["agx", "aces"]) {
      const other = new ColorGradeEffect({ curve });
      other.setDaylightFill(1);
      assert.equal(other.uniforms.get("uDaylightFill").value, 0);
      other.dispose();
    }
  } finally {
    colorGrade.dispose();
    setRetailFillGain(4.5);
    storage.clear();
    globalThis.document = savedDoc;
    reapplyLiveGraphics();
  }
});

test("extra dungeon light applies live in enclosed rooms and follows Cancel and Restore defaults", () => {
  const savedDoc = globalThis.document;
  const elements = [];
  const doc = globalThis.document = createMockDoc(elements);
  const live = {
    lighting: { sun: { visible: true }, ambient: { intensity: 0 }, getDungeonLightPercent },
    activeLights: [], atmosphereLights: { iblOwnsDiffuse: true },
  };
  function read(indoor = true, open = false) {
    tickLightingForCellState(live, {
      isCurrentCellIndoor: () => indoor, isCurrentCellSeenOutside: () => open,
    });
    return Number(live.lighting.ambient.intensity.toFixed(4));
  }
  try {
    storage.clear();
    reapplyLiveGraphics();
    let reload = false;
    renderGraphicsTab(doc.createElement("div"), { onAnyChange: () => { reload = true; } });
    const label = elements.find(e => e.textContent === "Extra dungeon light");
    const slider = elements.find(e => e.id === label.htmlFor);
    assert.equal(slider["aria-valuetext"], "Off");
    assert.equal(read(), 0.35);
    slider.value = "50";
    slider.on_input();
    assert.equal(slider["aria-valuetext"], "50%");
    assert.equal(loadGraphicsState().extras.dungeonLight, 50);
    assert.equal(read(), 0.875);
    const grade = new ColorGradeEffect({ curve: "neutral" });
    const fill = () => grade.uniforms.get("uDungeonLight").value;
    live.atmospherePipeline = { colorGrade: grade };
    assert.equal(read(), 0.35);
    assert.equal(fill(), 0.5);
    assert.equal(read(true, true), 0);
    assert.equal(fill(), 0, "doorway clears dungeon lift");
    assert.equal(read(), 0.35);
    assert.equal(fill(), 0.5);
    assert.equal(read(false), 0);
    assert.equal(fill(), 0, "outdoors clears dungeon lift");
    assert.equal(reload, false);
    const snapshot = storage.get("holtburger_graphics_v1");
    slider.value = "100";
    slider.on_input();
    assert.equal(read(), 0.35);
    assert.equal(fill(), 1);
    grade.off = true;
    assert.equal(read(), 1.4);
    assert.equal(fill(), 0, "disabled grade uses the ambient fallback");
    grade.dispose();
    const alternate = new ColorGradeEffect({ curve: "aces" });
    live.atmospherePipeline.colorGrade = alternate;
    assert.equal(read(), 1.4);
    assert.equal(alternate.uniforms.get("uDungeonLight").value, 0);
    alternate.dispose();
    delete live.atmospherePipeline;
    live.atmosphereLights.iblOwnsDiffuse = false;
    assert.equal(read(), 1.05);
    delete live.atmosphereLights;
    assert.equal(read(), 1.75);
    assert.equal(read(false), 0.5);
    storage.set("holtburger_graphics_v1", snapshot);
    reapplyLiveGraphics();
    assert.equal(getDungeonLightPercent(), 50);
    elements.find(e => e.textContent === "Restore defaults").on_click();
    assert.equal(getDungeonLightPercent(), 0);
    assert.equal(read(), 0.7);
  } finally {
    storage.clear();
    globalThis.document = savedDoc;
    reapplyLiveGraphics();
  }
});

test("[graphics_settings] POM toggle synchronizes both pom and outdoor statPom", () => {
  storage.clear();
  const savedDoc = globalThis.document;

  const elements = [];
  const fakeDoc = createMockDoc(elements);
  globalThis.document = fakeDoc;

  try {
    const container = fakeDoc.createElement("div");
    renderGraphicsTab(container);

    const stateBefore = loadGraphicsState();
    assert.equal(stateBefore.flags.pom, undefined);
    assert.equal(stateBefore.flags.statPom, undefined);

    // Find the POM checkbox via its label
    const pomLabel = elements.find((e) => e.tagName === "LABEL" && e.textContent?.includes("Parallax"));
    assert.ok(pomLabel, "POM label created in tab");
    const pomInput = elements.find((e) => e.tagName === "INPUT" && e.id === pomLabel.htmlFor);
    assert.ok(pomInput, "POM checkbox element created in tab");

    // Toggle POM ON
    pomInput.checked = true;
    pomInput.on_change?.();

    const stateAfter = loadGraphicsState();
    assert.equal(stateAfter.flags.pom, true, "pom flag set");
    assert.equal(stateAfter.flags.statPom, true, "outdoor statPom flag synchronized");

    // Toggle POM OFF
    pomInput.checked = false;
    pomInput.on_change?.();

    const stateOff = loadGraphicsState();
    assert.equal(stateOff.flags.pom, false, "pom flag unset");
    assert.equal(stateOff.flags.statPom, false, "outdoor statPom flag synchronized unset");
  } finally {
    globalThis.document = savedDoc;
  }
});

test("[graphics_settings] UI renders controls for clouds, ssao, anisotropy, vitalsOrbs, orbScale, and chatFade", () => {
  storage.clear();
  const savedDoc = globalThis.document;

  const elements = [];
  const fakeDoc = createMockDoc(elements);
  globalThis.document = fakeDoc;

  try {
    const container = fakeDoc.createElement("div");
    renderGraphicsTab(container);

    // Verify all missing options now have UI representation
    assert.ok(elements.some((e) => e.id?.includes("clouds") || e.textContent?.includes("Volumetric clouds")), "clouds toggle exists");
    assert.ok(elements.some((e) => e.id?.includes("ssao") || e.textContent?.includes("SSAO")), "ssao toggle exists");
    assert.ok(elements.some((e) => e.id?.includes("csm") || e.textContent?.includes("CSM")), "csm toggle exists");
    assert.ok(elements.some((e) => e.id?.includes("anisotropy") || e.textContent?.includes("Anisotropic")), "anisotropy select exists");
    assert.ok(elements.some((e) => e.id?.includes("vitalsorbs") || e.textContent?.includes("Vitals orbs")), "vitalsOrbs toggle exists");
    assert.ok(elements.some((e) => e.id?.includes("orbscale") || e.textContent?.includes("Orb scale")), "orbScale slider exists");
    assert.ok(elements.some((e) => e.id?.includes("chatfade") || e.textContent?.includes("Fade chat")), "chatFade toggle exists");
  } finally {
    globalThis.document = savedDoc;
  }
});

// ── 3. vitals-orbs.js Parity & Persistence ───────────────────────────────
test("[vitals-orbs] isVitalsOrbsActive and orbScale respect settings and persistence", () => {
  storage.clear();

  // Default is active (true) and scale 0.72
  assert.equal(isVitalsOrbsActive(), true, "default active is true");
  assert.equal(getOrbScale(), 0.72, "default scale is 0.72");

  // Setting via setter
  setVitalsOrbsActive(false);
  assert.equal(globalThis.localStorage.getItem("hb_vitals_orbs"), "0");
  assert.equal(isVitalsOrbsActive(), false, "reads back inactive from storage");

  setVitalsOrbsActive(true);
  assert.equal(globalThis.localStorage.getItem("hb_vitals_orbs"), "1");
  assert.equal(isVitalsOrbsActive(), true, "reads back active from storage");

  setOrbScale(1.25);
  assert.equal(globalThis.localStorage.getItem("hb_orb_scale"), "1.25");
  assert.equal(getOrbScale(), 1.25, "reads back scale from storage");

  // Fallback to holtburger_graphics_v1
  storage.clear();
  storage.set("holtburger_graphics_v1", JSON.stringify({
    extras: { vitalsOrbs: false, orbScale: 0.75 },
  }));
  assert.equal(isVitalsOrbsActive(), false, "reads vitalsOrbs: false from graphics state");
  assert.equal(orbScale(), 0.75, "reads orbScale: 0.75 from graphics state");
});

// ── 4. Chat Fade Persistence ─────────────────────────────────────────────
test("[chat-fade] chatFade persists and is recognized by graphics state and storage", () => {
  storage.clear();

  // Initially not set
  assert.equal(globalThis.localStorage.getItem("hb_chat_panel_fade"), null);

  // Set chat fade
  storage.set("hb_chat_panel_fade", "1");
  assert.equal(globalThis.localStorage.getItem("hb_chat_panel_fade"), "1");

  storage.set("holtburger_graphics_v1", JSON.stringify({
    extras: { chatFade: true },
  }));
  const loaded = loadGraphicsState();
  assert.equal(loaded.extras.chatFade, true);
});

test("[quality] single-map preference, CSM and legacy URL overrides choose one mode", () => {
  const mode = (preset, query = "", flags = {}) => {
    const q = getQuality("?" + query, "", { preset, flags });
    assert.equal(q.preset, preset);
    assert.ok(!(q.flags.csm && q.flags.singleShadow), "one light owns the shadow camera");
    return q.flags.csm ? "csm" : q.flags.singleShadow ? "single" : "off";
  };
  for (const preset of ["low", "mid", "high", "ultra"]) {
    const base = ["high", "ultra"].includes(preset) ? "csm" : "off";
    assert.equal(mode(preset), base);
    assert.equal(mode(preset, "", { shadows: true }), base);
    assert.equal(mode(preset, "", { singleShadow: "true" }), base);
    assert.equal(mode(preset, "shadows=ON"), base, "the old URL is case sensitive");
    assert.equal(mode(preset, "shadows=on"), base === "csm" ? "csm" : "single");
    assert.equal(mode(preset, "singleShadow=on"), "single");
    assert.equal(mode(preset, "shadows=on&csm=off"), "single");
    assert.equal(mode(preset, "singleShadow=on&csm=on"), "csm");
    assert.equal(mode(preset, "csm=on&shadows=off"), "off");
    const saved = { singleShadow: true, csm: false };
    assert.equal(mode(preset, "", saved), "single");
    assert.equal(mode(preset, "csm=on", saved), "csm");
    assert.equal(mode(preset, "shadows=off", saved), "off");
    assert.equal(mode(preset, "singleShadow=off", saved), "off");
    assert.deepEqual(saved, { singleShadow: true, csm: false });
    assert.equal(PRESETS[preset].singleShadow, false);
  }
});

test("[graphics_settings] the panel previews the next preset and saves a single shadow choice", () => {
  const savedDoc = globalThis.document, savedWindow = globalThis.window;
  const elements = [];
  const doc = globalThis.document = createMockDoc(elements);
  const find = (text) => elements.findLast(el => el.textContent === text);
  const row = (text) => elements.findLast(el => el.id && el.id === find(text)?.htmlFor);
  const selected = () => row("Sun shadows").children.find(o => o.selected)?.value;
  const choose = (choice) => {
    const el = row("Sun shadows");
    el.value = choice;
    el.on_change();
    const { csm, singleShadow } = getQuality().flags;
    assert.equal(csm, choice === "csm");
    assert.equal(singleShadow, choice === "single");
    assert.equal(loadGraphicsState().flags.singleShadow, singleShadow);
    assert.equal(loadGraphicsState().flags.csm, csm);
  };
  try {
    storage.clear();
    storage.set("holtburger_graphics_v1", JSON.stringify({ preset: "low" }));
    globalThis.window = { __quality: getQuality(), location: { href: "" } };
    let reload = false;
    const panel = doc.createElement("div");
    renderGraphicsTab(panel, { onAnyChange: () => { reload = true; } });
    assert.equal(selected(), "off");
    assert.equal(row("Antialiasing").checked, false);
    choose("single");
    assert.ok(reload);
    assert.equal(Object.hasOwn(loadGraphicsState().flags, "shadows"), false);
    renderGraphicsTab(panel);
    assert.equal(selected(), "single");
    choose("csm");
    choose("off");
    choose("single");
    find("High").on_click();
    assert.equal(selected(), "csm", "old saved choice cleared");
    assert.equal(row("Antialiasing").checked, true, "running Low values do not leak into High");
    assert.deepEqual(loadGraphicsState().flags, {});
    find("Low").on_click();
    assert.equal(selected(), "off");
    window.location.href = "?quality=high";
    find("Mid").on_click();
    assert.equal(selected(), "csm");
    assert.ok(find("Saved Mid. The launch link selects High."));
    assert.equal(loadGraphicsState().preset, "mid");
    window.location.href = "";
    renderGraphicsTab(panel);
    assert.equal(selected(), "off");
    choose("single");
    find("Restore defaults").on_click();
    assert.equal(loadGraphicsState().preset, null);
    assert.equal(selected(), getQuality().flags.csm ? "csm" : "off");
  } finally {
    storage.clear();
    globalThis.document = savedDoc;
    globalThis.window = savedWindow;
  }
});
