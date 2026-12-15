// Exercise the shared controls through the mounted Options pages, including
// the legacy keys, the in-game docks and the server-side weather option.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, typeInto } from "./helpers/social_fake_dom.mjs";

globalThis.window = globalThis;
const { document, FakeEvent } = installFakeDom(window);
window.location = { href: "", search: "" };
globalThis.CustomEvent = FakeEvent;
const panel = await import("../plugins/options-panel.js");
const { installHudScale, computeHudDocks } = await import("../ui/hud_scale.js");
const { loadGraphicsState, renderGraphicsTab } = await import("../ui/graphics_settings.js");
const { getQuality } = await import("../scene3d/quality.js");
const { bandwidthSetting } = await import("../scene3d/bandwidth_tier.js");
const { isWeatherEnabled } = await import("../scene3d/visual_options.js");
const { chatFadeEnabled, isVitalsOrbsActive, orbScale } = await import("../ui/hud_preferences.js");

const host = document.body.appendChild(document.createElement("div"));
const chat = document.body.appendChild(document.createElement("div"));
chat.id = "hb-chat-panel";
const row = (label, tag = "input") => {
  const el = host.querySelectorAll("label").find((l) => l.textContent === label);
  assert.ok(el, `row ${label}`);
  const control = el.parentNode.querySelector(tag);
  assert.ok(control, `${tag} for ${label}`);
  return control;
};
const select = (name, value) => {
  const el = row(name, "select");
  el.value = value;
  el.dispatchEvent(new FakeEvent("change"));
};
const click = (label) => {
  const b = host.querySelectorAll("button").find((el) => el.textContent === label);
  assert.ok(b, `button ${label}`);
  b.click();
};
const style = document.documentElement.style;
const dock = (name) => parseFloat(style.getPropertyValue("--hb-vitals-" + name));

test("orb size changes the default pitch without crowding the radar or status strip", () => {
  for (let width = 518; width <= 2500; width += 17) {
    for (const wanted of [0.21, 0.5, 0.72, 0.73, 1, 1.25, 1.5, 2]) {
      const { left, top, scale, step } = computeHudDocks(width, wanted);
      assert.ok(left >= 8 && (left >= 202 || top >= 40));
      assert.ok(left + step * 2 + 196 * scale <= width - 135);
      assert.ok(scale <= wanted && scale > 0);
      assert.ok(196 * scale <= step + 0.13, "allow the default 141.12px pitch to round");
      if (width >= 1500) assert.equal(scale, wanted);
    }
  }
});

test("Gameplay, Chat and Config share edits, Apply commits, Cancel restores the last Apply", () => {
  installHudScale();
  const prefs = new Map();
  const changes = [];
  window.__sessionHandle = {
    isCharacterOptionEnabled: (i) => !!prefs.get(i),
    setCharacterOption: (i, value) => { changes.push([i, value]); prefs.set(i, value); },
  };
  window.__quality = getQuality();
  localStorage.setItem("hb_orb_scale", "1.25");
  localStorage.setItem("hb_vitals_orbs", "0");
  localStorage.setItem("hb_chat_panel_fade", "1");
  let invalidations = 0;
  document.addEventListener("hb-vitals-scale-changed", () => invalidations++);
  const cleanup = panel.view.mount(host, { tab: "gameplay" });
  try {
    assert.equal(row("Vitals orbs").checked, false);
    assert.equal(Number(row("Orb scale").value), 1.25);
    row("Vitals orbs").click();
    typeInto(row("Orb scale"), "0.83");
    assert.equal(dock("scale"), 0.83);
    assert.equal(dock("step"), 163);
    assert.equal(invalidations, 1);
    click("Chat");
    assert.equal(row("Fade chat at rest").checked, true);
    row("Fade chat at rest").click();
    assert.equal(chat.dataset.fade, "0");
    click("Config");
    assert.equal(row("Vitals orbs").checked, true);
    assert.equal(Number(row("Orb scale").value), 0.83);
    assert.equal(row("Fade chat window").checked, false);
    assert.equal(loadGraphicsState().extras.orbScale, 0.83);
    assert.equal(loadGraphicsState().extras.autoResolution, true);
    const modes = [];
    window.__displayResolution = { set: mode => modes.push(mode) };
    select("Resolution", "fixed");
    assert.equal(modes.at(-1).autoResolution, false);
    assert.equal(modes.at(-1).renderScale, 1);
    typeInto(row("Render scale"), "0.8");
    assert.equal(modes.at(-1).renderScale, 0.8);
    select("Resolution", "auto");
    assert.equal(modes.at(-1).autoResolution, true);
    select("Texture uploads", "off");
    select("Sun shadows", "single");
    select("Download size", "low");
    click("Apply");
    const saved = localStorage.getItem("holtburger_graphics_v1");
    row("Weather effects").click();
    assert.equal(isWeatherEnabled(), false);
    row("Fade chat window").click();
    assert.equal(chat.dataset.fade, "1");
    row("Vitals orbs").click();
    typeInto(row("Orb scale"), "1.42");
    assert.equal(dock("scale"), 1.42);
    assert.equal(loadGraphicsState().extras.textureWarmup, "off");
    select("Resolution", "fixed");
    assert.equal(modes.at(-1).renderScale, 0.8);
    select("Texture uploads", "on");
    assert.equal(loadGraphicsState().extras.textureWarmup, "on");
    select("Download size", "high");
    click("Chat");
    assert.equal(row("Fade chat at rest").checked, true);
    click("Gameplay");
    assert.equal(row("Vitals orbs").checked, false);
    assert.equal(Number(row("Orb scale").value), 1.42);
    click("Cancel");
    assert.equal(isWeatherEnabled(), true);
    assert.equal(modes.at(-1).autoResolution, true);
    assert.equal(loadGraphicsState().extras.textureWarmup, "off");
    delete window.__displayResolution;
    assert.deepEqual(changes, [[4, true], [4, false]]);
    assert.equal(localStorage.getItem("holtburger_weather_enabled_v1"), null);
    assert.equal(chat.dataset.fade, "0");
    assert.equal(orbScale(), 0.83);
    assert.equal(dock("scale"), 0.83);
    assert.ok(isVitalsOrbsActive());
    assert.equal(bandwidthSetting(), "low");
    assert.equal(localStorage.getItem("holtburger_graphics_v1"), saved);
  } finally {
    cleanup?.();
    host.textContent = "";
  }
  const cleanupNext = panel.view.mount(host, { tab: "config" });
  try {
    click("Restore defaults");
    assert.equal(dock("scale"), 0.72);
    assert.equal(dock("step"), 141);
    assert.equal(orbScale(), 0.72);
    assert.equal(chatFadeEnabled(), false);
    assert.equal(bandwidthSetting(), "auto");
    click("OK");
  } finally {
    cleanupNext?.();
    host.textContent = "";
  }
});

test("only the current vitals display subscribes if login completes after a style change", async () => {
  const { setVitalsOrbsActive } = await import("../ui/hud_preferences.js");
  const { mount: mountBars } = await import("../plugins/vitals-hud.js");
  const { bindVitalsStyle } = await import("../ui/hud_preferences.js");
  const listeners = new Set();
  const events = {
    on(name, fn) { if (name === "playerStatsUpdated") listeners.add(fn); },
    off(name, fn) { if (name === "playerStatsUpdated") listeners.delete(fn); },
  };
  let ready, removeBars, removeOrbs;
  window.__pluginClientReady = new Promise((resolve) => { ready = resolve; });
  window.__hbWasm = { fetch_layout: async () => '{"elements":[]}' };
  try {
    setVitalsOrbsActive(false);
    removeBars = mountBars({});
    // This DOM doesn't parse the orb canvas markup. Use a single subscriber
    // to simulate that display while exercising the real bars plugin.
    removeOrbs = bindVitalsStyle(true, () => {
      assert.equal(listeners.size, 0);
      const update = () => {};
      events.on("playerStatsUpdated", update);
      return () => events.off("playerStatsUpdated", update);
    });
    setVitalsOrbsActive(true);
    setVitalsOrbsActive(false);
    window.__pluginClient = { player: {}, events };
    ready();
    await window.__pluginClientReady;
    assert.equal(listeners.size, 1);
    const [original] = listeners;
    setVitalsOrbsActive(true);
    assert.ok(!listeners.has(original));
    assert.equal(listeners.size, 1);
    const [current] = listeners;
    window.location.search = "?vitalsOrbs=on";
    setVitalsOrbsActive(false);
    assert.ok(listeners.has(current));
    assert.equal(listeners.size, 1);
    setVitalsOrbsActive(true);
    assert.ok(listeners.has(current));
  } finally {
    window.location.search = "";
    removeBars?.();
    removeOrbs?.();
    delete window.__pluginClientReady;
    delete window.__pluginClient;
    delete window.__hbWasm;
  }
  assert.equal(listeners.size, 0);
});

test("Config explains what a launch link forces without changing the saved choices", () => {
  const search = window.location.search;
  const saved = loadGraphicsState().extras;
  for (const [override, text] of [["false", "on demand"], ["1", "while idle"], ["auto", "automatic texture uploads"]]) {
    window.location.search = `?renderScale=0.55&textureWarmup=${override}`;
    const box = document.createElement("div");
    const dispose = renderGraphicsTab(box);
    try {
      const notes = [...box.querySelectorAll(".hb-graphics-note")].map(n => n.textContent).join(" ");
      assert.match(notes, /55%/);
      assert.ok(notes.includes(text), notes);
      assert.deepEqual(loadGraphicsState().extras, saved);
    } finally {
      dispose();
      window.location.search = search;
    }
  }
});
