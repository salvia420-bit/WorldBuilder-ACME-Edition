// tests/rynth_hud_dom.test.mjs — RynthSuite HUD DOM smoke (2026-10-12).
//
// Mounts plugins/rynth-hud.js on the small fake DOM (tests/helpers/
// social_fake_dom.mjs) with a fake bot whose OperatorControl is the REAL
// rynth/ai/operator_stop.js one, and drives the real handlers:
//   • the ⚒ launcher lands in the toolbar's add-on column (plugins/hotbar.js
//     `.hb-hotbar-addons`), carries the kit tooltip, re-attaches after a
//     toolbar remount, floats when there is no toolbar;
//   • the window builds with kit controls only, shows RUNNING / state /
//     activity / target / vitals, and RUNNING → STOPPED → RUNNING drives the
//     real stop/resume;
//   • toggles, force rebuff, loot floor, every launcher section (Monsters,
//     Settings, Navigation, AI panel embed, Log), minimize, opacity, Escape;
//   • ?rynthHud=off mounts nothing; dispose removes everything.
// Pixels are the orchestrator's 1070 look-check, not this test's job.
//
// Run from apps/holtburger-web/:  node tests/rynth_hud_dom.test.mjs

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installFakeDom, FakeEvent } from "./helpers/social_fake_dom.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, "..");

globalThis.window = globalThis;
const { document } = installFakeDom(globalThis);
// file:// so the HUD's location-relative dynamic imports (rynth/…) load the
// real modules under node.
globalThis.location = { href: pathToFileURL(path.join(APP, "index.html")).href, search: "" };
// The fake DOM assigns ev.target, which node's native CustomEvent forbids.
class FakeCustomEvent extends FakeEvent { constructor(t, i = {}) { super(t, i); this.detail = i.detail; } }

const opStop = await import("../rynth/ai/operator_stop.js");
const hud = await import("../plugins/rynth-hud.js");

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split("\n").slice(0, 4).join("\n       ") : e}`);
  }
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new FakeEvent("click"));
const q = (sel, root = document) => root.querySelector(sel);
const qa = (sel, root = document) => root.querySelectorAll(sel);

// ── fakes ──────────────────────────────────────────────────────────────
function makeHotbar() {
  document.getElementById("hb-hotbar")?.remove();
  const hb = document.createElement("div");
  hb.id = "hb-hotbar";
  const addons = document.createElement("div");
  addons.className = "hb-hotbar-addons";
  hb.appendChild(addons);
  document.body.appendChild(hb);
  window.__hotbar = { addonSlot: () => addons };
  return { hb, addons };
}
const names = { 0x80001234: "Drudge Skulker" };
window.__sessionHandle = {
  isPlayerReady: () => true,
  playerStats: () => ({ vitals: [1, 75, 100, 150, 3, 180, 200, 200, 5, 40, 90, 120] }),
  objectName: (g) => names[g] ?? null,
  objectHealthFraction: () => -1,
  playerKnownSpells: () => [2],
};
function makeBot() {
  const calls = [];
  const combat = { enabled: true, priorities: { olthoi: 10 }, locked: 0x80001234, kills: 3 };
  const loot = { enabled: true, minValue: 0, state: "SCAN", lootedCount: 1 };
  const buff = {
    enabled: true, pending: null, status: { ready: true, desired: 2, active: 2, pending: 0, blocked: null, lastRefusal: null },
    forceRebuff() { calls.push("forceRebuff"); }, cancelForceRebuff() { calls.push("cancelForceRebuff"); },
  };
  const vitals = { cfg: { healAtCombat: 60, getManaAtCombat: 40, restamAtCombat: 30, emergencyHp: 30, topOffHp: 95, topOffStam: 95, topOffMana: 95 }, status: { spells: { healSelf: 6 } } };
  const kernel = {
    action: "Combat", running: true, operatorHeld: false, combat, loot, buff, vitals,
    start() { if (this.operatorHeld) return false; this.running = true; return true; },
    stop() { this.running = false; },
    holdForOperator() { this.operatorHeld = true; this.stop(); },
    releaseOperatorHold() { this.operatorHeld = false; },
    get status() { return { action: this.action, running: this.running, operatorHeld: this.operatorHeld, kills: combat.kills, looted: loot.lootedCount, buffs: buff.status, combat: { locked: combat.locked, mode: 2 } }; },
  };
  const director = {
    enabled: true, start() { this.enabled = true; }, stop() { this.enabled = false; }, isBusy: () => false,
    intervalMinutes: 5, client: { model: "openai/gpt-oss-120b" }, journal: { tail: () => [{ kind: "plan", text: "hunt" }] },
    get status() { return { enabled: this.enabled, running: false, nextCheckAt: Date.now() + 60_000, calls: 2, consecutiveErrors: 0, lastSummary: "hunting" }; },
  };
  const bot = {
    host: {
      TryGetObjectName: (g) => names[g] ?? null,
      TryGetTargetHealthFraction: (g) => (g === 0x80001234 ? 0.42 : -1),
      StopStick: () => calls.push("StopStick"), StopCompletely: () => calls.push("StopCompletely"),
    },
    kernel, combat, loot, buff, vitals,
    router: { status: { state: "IDLE" }, cancel() { calls.push("router.cancel"); } },
    globalRouter: { busy: false },
    startedAt: Date.now() - 600_000,
    mission: null,
    ai: { director, journal: director.journal },
    followRoute: async (legs, o) => { calls.push(["followRoute", legs.length, o.label]); return { ok: true }; },
    goto: async () => ({ ok: true, legsWalked: 1 }),
    egress: async () => ({ ok: true }),
    calls,
  };
  opStop.getOperatorControl(bot); // bot.js attaches bot.control at boot
  return bot;
}
window.__atlas = {
  listRoutes: () => [{ id: "r1", name: "Holtburg loop", legs: [{}, {}, {}], portalsUsed: 1 }],
  getRoute: (k) => (k === "r1" ? { id: "r1", name: "Holtburg loop", legs: [{ lb: 1 }, { lb: 1 }, { lb: 1 }] } : null),
};

// ── tests ──────────────────────────────────────────────────────────────
await check("?rynthHud=off mounts nothing", () => {
  globalThis.location.search = "?rynthHud=off";
  makeHotbar();
  const dispose = hud.mount();
  assert.equal(document.getElementById("hb-rynth-hud-launcher"), null);
  assert.equal(typeof window.__toggleRynthHud, "undefined");
  dispose();
  globalThis.location.search = "";
  assert.equal(hud.rynthHudDisabled("?rynthHud=0"), false, "only the exact string off disables");
});

const bot = makeBot();
window.__bot = bot;
let { addons } = makeHotbar();
let dispose = hud.mount();

await check("launcher lands in the toolbar add-on column with the kit tooltip", () => {
  const b = document.getElementById("hb-rynth-hud-launcher");
  assert.ok(b, "launcher exists");
  assert.equal(b.parentNode, addons, "inside .hb-hotbar-addons");
  assert.equal(b.tagName, "BUTTON", "a <button> — exempt from the toolbar's drag handle");
  assert.equal(b.getAttribute("data-tip"), "");
  const tip = b._hbTip();
  assert.equal(tip.text, "RynthSuite");
  assert.equal(tip.key, "Shift+F12", "manifest default before bindings register");
  assert.match(tip.sub, /dashboard/);
  assert.equal(b.dataset.state, "running", "green dot for a running bot");
});

await check("the window opens with kit controls only", async () => {
  window.__toggleRynthHud();
  const root = document.getElementById("hb-rynth-hud");
  assert.ok(root, "window built");
  assert.equal(root.dataset.open, "1");
  assert.ok(root.classList.contains("hbk-window"));
  assert.ok(q(".hbk-titlebar", root) && q(".hbk-close", root));
  assert.equal(qa(".rhud-tgl", root).length, 6, "Combat/Buff/Nav/Loot/AI + FR");
  assert.equal(qa(".rhud-launch .hbk-btn-brass", root).length, 5);
  for (const s of qa("select", root)) assert.ok(s.classList.contains("hbk-select"), "kit select");
  for (const i of qa("input", root)) assert.ok(i.classList.contains("hbk-input") || i.classList.contains("hbk-check"), `kit input (${i.className})`);
  await tick(320);
});

await check("RUNNING / state / activity / target / vitals / stats render", () => {
  const root = document.getElementById("hb-rynth-hud");
  assert.equal(q(".rhud-body .rhud-run", root).textContent, "RUNNING");
  const kv = qa(".rhud-head .rhud-kv", root);
  assert.equal(kv[0].lastChild.textContent, "Combat");
  assert.equal(kv[1].lastChild.textContent, "Fighting Drudge Skulker (42%)");
  assert.equal(q(".rhud-target", root).firstChild.textContent, "Drudge Skulker");
  assert.equal(qa(".rhud-seg i.on", root).length, 5, "42% → 5 of 10 segments"); // (fake DOM: no `>` combinator)
  const labels = qa(".rhud-vital .hbk-meter-label", root).map((e) => e.textContent);
  assert.deepStrictEqual(labels, ["75/150", "180/200", "40/120"]);
  assert.ok(q(".rhud-stats", root).textContent.includes("Kills 3"));
});

await check("a loaded bot with every loop off shows IDLE and retains its stop control", async () => {
  const root = document.getElementById("hb-rynth-hud");
  const run = q(".rhud-body .rhud-run", root);
  const locked = bot.combat.locked;
  bot.combat.locked = 0;
  bot.kernel.stop();
  bot.ai.director.stop();
  await tick(320);
  assert.equal(run.textContent, "IDLE");
  assert.equal(run.disabled, false);
  assert.equal(run.getAttribute("aria-label"), "Stop bot");
  bot.mission = { kind: "goto", label: "Holtburg" };
  await tick(320);
  assert.equal(run.textContent, "RUNNING");
  bot.mission = null;
  bot.combat.locked = locked;
  bot.ai.director.start();
  bot.kernel.start();
  await tick(320);
});

await check("RUNNING → STOPPED → RUNNING drives the real OperatorControl", async () => {
  const root = document.getElementById("hb-rynth-hud");
  const run = q(".rhud-body .rhud-run", root);
  click(run);
  await tick(20);
  assert.equal(bot.kernel.operatorHeld, true);
  assert.equal(bot.ai.director.enabled, false);
  assert.ok(bot.calls.includes("StopCompletely"));
  await tick(300);
  assert.equal(run.textContent, "STOPPED");
  click(run);
  await tick(20);
  assert.equal(bot.kernel.operatorHeld, false);
  assert.equal(bot.kernel.running, true);
  assert.equal(bot.ai.director.enabled, true);
  await tick(300);
  assert.equal(run.textContent, "RUNNING");
});

await check("toggles, FR (+ right-click cancel) and the loot floor reach the bot", async () => {
  const root = document.getElementById("hb-rynth-hud");
  const [combatBtn] = qa(".rhud-tgl", root);
  click(combatBtn);
  await tick(20);
  assert.equal(bot.combat.enabled, false);
  click(combatBtn);
  await tick(20);
  assert.equal(bot.combat.enabled, true);
  const fr = q(".rhud-fr", root);
  click(fr);
  fr.dispatchEvent(new FakeEvent("contextmenu"));
  assert.deepStrictEqual(bot.calls.filter((c) => typeof c === "string" && /Rebuff/.test(c)), ["forceRebuff", "cancelForceRebuff"]);
  const loot = q(".rhud-selectors input", root);
  loot.value = "250";
  loot.dispatchEvent(new FakeEvent("change"));
  assert.equal(bot.loot.minValue, 250);
});

await check("Monsters: rows from combat.priorities; add from the inputs and from the target", async () => {
  const root = document.getElementById("hb-rynth-hud");
  click(qa(".rhud-launch .hbk-btn-brass", root)[0]);
  await tick(5);
  const sec = q('.rhud-section[data-section="monsters"]', root);
  assert.equal(sec.hidden, false);
  assert.ok(sec.textContent.includes("olthoi"));
  const [name, prio] = qa(".rhud-row input", sec).slice(-2);
  name.value = "Mosswart";
  prio.value = "7";
  click(qa("button", sec).find((b) => b.textContent === "Add"));
  assert.equal(bot.combat.priorities.mosswart, 7);
  await tick(300);
  click(qa("button", sec).find((b) => b.textContent === "Add current target"));
  assert.equal(bot.combat.priorities["drudge skulker"], 7);
});

await check("Settings: 7 vitals thresholds drive vitals.cfg; Auto buffs; recovery spells", async () => {
  const root = document.getElementById("hb-rynth-hud");
  click(qa(".rhud-launch .hbk-btn-brass", root)[1]);
  await tick(5);
  const sec = q('.rhud-section[data-section="settings"]', root);
  const inputs = qa(".rhud-grid2 input", sec);
  assert.equal(inputs.length, 7);
  inputs[0].value = "66";
  inputs[0].dispatchEvent(new FakeEvent("change"));
  assert.equal(bot.vitals.cfg.healAtCombat, 66);
  assert.ok(qa("button", sec).some((b) => b.textContent === "Auto"));
  await tick(300);
  assert.match(sec.textContent, /Recovery spells — heal:/);
  // The buff picker (2026-10-19): one row per scroll-ladder family, under its
  // group heading, label + best known tier; the box carries the spell id.
  const list = q(".rhud-buff-list", sec);
  assert.deepStrictEqual(qa(".rhud-buff-group", list).map((g) => g.textContent), ["Attributes"]);
  const rows = qa("label", list);
  assert.equal(rows.length, 1);
  assert.equal(q(".rhud-grow", rows[0]).textContent, "Strength");
  assert.equal(q(".rhud-buff-tier", rows[0]).textContent, "I");
  assert.equal(q("input", rows[0]).value, "2");
  // Tick + Apply: the saved list is the row's ladder spell, and the list is
  // re-filled from it (a fresh, checked row).
  q("input", rows[0]).checked = true;
  click(qa("button", sec).find((b) => b.textContent === "Apply buff list"));
  await tick(50);
  const after = qa("label", q(".rhud-buff-list", sec));
  assert.equal(after.length, 1);
  assert.notEqual(after[0], rows[0], "re-rendered after Apply");
  assert.equal(q("input", after[0]).checked, true, "checked from the saved list");
});

await check("Navigation: saved routes list + Follow; goto inputs", async () => {
  const root = document.getElementById("hb-rynth-hud");
  click(qa(".rhud-launch .hbk-btn-brass", root)[2]);
  await tick(20);
  const sec = q('.rhud-section[data-section="nav"]', root);
  const navButton = qa(".rhud-launch .hbk-btn-brass", root)[2];
  assert.equal(navButton.getAttribute("aria-controls"), sec.id);
  assert.equal(navButton.getAttribute("aria-expanded"), "true");
  assert.ok(sec.textContent.includes("Holtburg loop — 3 legs, 1 portal(s)"), sec.textContent);
  click(qa("button", sec).find((b) => b.textContent === "Follow"));
  await tick(20);
  assert.deepStrictEqual(bot.calls.find((c) => Array.isArray(c) && c[0] === "followRoute"), ["followRoute", 3, "Holtburg loop"]);
  const routeSel = qa(".rhud-selectors select", root)[1];
  assert.ok(routeSel.textContent.includes("Holtburg loop"), "header route selector filled");
  const preview = qa("button", sec).find(b => b.textContent === "Preview");
  const result = q(".rhud-preview", sec);
  const [ns, ew, walk] = qa("input", sec);
  assert.equal(ns.step, "any");
  assert.equal(ew.step, "any");
  assert.ok(sec.textContent.indexOf("Go to (/loc)") < sec.textContent.indexOf("Saved routes"));
  click(preview);
  await tick();
  assert.match(result.textContent, /Enter both/);
  let finish;
  bot.globalRouter.preview = () => new Promise(resolve => { finish = resolve; });
  ns.value = "0"; ew.value = "-4";
  click(preview);
  assert.equal(preview.disabled, true);
  ns.value = "1"; ns.dispatchEvent(new FakeEvent("input"));
  assert.equal(result.hidden, true);
  const plan = { ok: true, legs: [{ lb: 0xa9b40001, x: 1, y: 1, z: 0, portal: true, label: "Twin Gate", stitch: true }],
    walkMetres: 1300, straightMetres: 28, partial: true, coverage: "mixed" };
  finish(plan);
  await tick();
  assert.equal(result.textContent, "", "edited coordinates invalidate the pending response");
  bot.globalRouter.preview = async () => plan;
  click(preview);
  await tick();
  assert.equal(preview.disabled, false);
  assert.match(result.textContent, /1.30 km on foot · 1 leg · 1 portal/);
  assert.match(result.textContent, /Twin Gate/);
  assert.match(result.textContent, /28 m outside mapped paths/);
  assert.ok(result.classList.contains("is-caution"));
  bot.globalRouter.preview = async () => ({ ...plan, legs: [{ ...plan.legs[0], stitch: false }],
    straightMetres: 0, partial: false, coverage: "detour", lastBakeGeometry: "terrain-only" });
  click(preview);
  await tick();
  assert.match(result.textContent, /Terrain only.*Buildings/);
  assert.ok(result.classList.contains("is-caution"));
  bot.globalRouter.preview = async () => ({ ...plan, exitWalkMetres: 27.9 });
  click(preview);
  await tick();
  assert.match(result.textContent, /About 28 m to the exit.\nOutdoors · 1.30 km on foot/);
  assert.match(result.textContent, /Twin Gate/);
  bot.globalRouter.preview = async () => ({
    ...plan, exitWalkMetres: 14, walkMetres: 0, legs: [{ ...plan.legs[0], portal: false }],
  });
  click(preview);
  await tick();
  assert.match(result.textContent, /14 m to the exit at your destination/);
  assert.doesNotMatch(result.textContent, /Already/);
  assert.equal(walk.type, "checkbox");
  assert.ok(!walk.checked);
  walk.checked = true;
  walk.dispatchEvent(new FakeEvent("change"));
  assert.equal(result.hidden, true, "changing portal policy invalidates the preview");
  let previewTo, goTo;
  bot.globalRouter.preview = async to => {
    previewTo = to;
    return { ok: true, legs: [{ ...plan.legs[0], portal: false, stitch: false }], walkMetres: 26 };
  };
  const oldGoto = bot.goto;
  bot.goto = async to => { goTo = to; return { ok: true, legsWalked: 1 }; };
  const repeat = new FakeEvent("keydown", { key: "Enter" });
  repeat.repeat = true;
  ns.dispatchEvent(repeat);
  await tick();
  assert.equal(previewTo, undefined);
  ew.dispatchEvent(new FakeEvent("keydown", { key: "Enter" }));
  await tick();
  assert.equal(goTo, undefined, "Enter previews without moving");
  assert.deepStrictEqual(previewTo, { ns: 1, ew: -4, noPortals: true });
  assert.match(result.textContent, /26 m on foot/);
  click(qa("button", sec).find(b => b.textContent === "Go"));
  await tick();
  assert.deepStrictEqual(goTo, previewTo);
  goTo = previewTo = undefined;
  let wp, opened = false;
  const worldMap = window.__worldMap;
  window.__worldMap = { waypoint: () => wp, open: () => { opened = true; } };
  try {
    ns.dispatchEvent(new FakeEvent("input"));
    const pin = qa("button", sec).find(b => b.textContent === "Pin on map");
    click(pin);
    assert.ok(opened);
    assert.equal(previewTo, undefined);
    wp = { ns: -23.125624, ew: 0, label: "Harbour" };
    ns.dispatchEvent(new FakeEvent("input"));
    assert.equal(pin.textContent, "Preview pin");
    assert.match(pin.title, /Harbour/);
    click(pin);
    await tick();
    assert.equal(goTo, undefined);
    assert.deepStrictEqual(previewTo, { ns: wp.ns, ew: wp.ew, noPortals: true });
    const map = qa("button", sec).find(b => b.textContent === "Map route");
    assert.ok(map.hidden);
    let drawn = null;
    window.__worldMap.showRoutePreview = route => { drawn = route; return true; };
    window.__worldMap.clearRoutePreview = () => { drawn = null; };
    const origin = { lb: 0xa9b40001, x: 10, y: 20 };
    const legs = [{ lb: 0xa9b40002, x: 18, y: 22, z: 24 }];
    bot.globalRouter.preview = async (to, options) => {
      assert.equal(options.includeOrigin, true);
      previewTo = to;
      return { ok: true, origin, legs };
    };
    click(preview);
    await tick();
    assert.equal(map.hidden, false);
    click(map);
    assert.deepStrictEqual(drawn.legs, legs);
    assert.equal(goTo, undefined);
    ns.dispatchEvent(new FakeEvent("input"));
    assert.equal(drawn, null);
    assert.ok(map.hidden);
    wp = { ns: 295, ew: 15, label: "Vasm" };
    assert.equal(Number(ns.value), previewTo.ns);
    click(qa("button", sec).find(b => b.textContent === "Go"));
    await tick();
    assert.deepStrictEqual(goTo, previewTo, "a newer pin must not retarget Go");
    goTo = previewTo = undefined;
    click(pin);
    await tick();
    assert.match(result.textContent, /102/);
    assert.equal(previewTo, undefined);
    assert.equal(goTo, undefined);
  } finally {
    window.__worldMap = worldMap;
  }
  bot.goto = oldGoto;
});

await check("A newer file wins and only Save writes the selected route", async () => {
  const sec = q('.rhud-section[data-section="nav"]');
  const panel = q(".rhud-file", sec);
  const rows = q(".rhud-route-list", sec);
  const pick = qa("input", sec).find(b => b.type === "file");
  const save = qa("button", panel).find(b => b.textContent === "Save route");
  const cancel = qa("button", panel).find(b => b.textContent === "Cancel");
  const name = q("input", panel);
  const source = new TextEncoder().encode("uTank2 NAV 1.2\n1\n1\n0\n3\n4\n5\n0\n");
  const select = (name, read = () => source.buffer) => {
    pick.files = [{ name, size: source.length, arrayBuffer: read }];
    pick.dispatchEvent(new FakeEvent("change"));
  };
  const old = window.__atlas, oldMap = window.__worldMap;
  const oldBot = window.__bot;
  let recording = null;
  window.__worldMap = {
    showRoutePreview(data) { recording = data; return true; },
    clearRoutePreview(data) { if (!data || recording === data) recording = null; },
  };
  window.__bot = null;
  const saved = [];
  window.__atlas = {
    listRoutes() { return saved; },
    saveRoute(route) {
      saved.push({ ...route, id: "new" });
      return saved[0];
    },
  };
  const before = bot.calls.filter(c => Array.isArray(c) && c[0] === "followRoute").length;
  try {
    let finish;
    select("first.nav", () => new Promise(resolve => { finish = resolve; }));
    select("chosen.nav");
    // The first preview dynamically imports nav_import.js. A busy
    // headless host can still be reading it after 30 ms. Keep the
    // older file unresolved until the newer selection is visible.
    for (let i=0; i<100 && name.value!=="chosen"; i++) await tick(10);
    assert.equal(name.value, "chosen");
    finish(source.buffer);
    await tick(20);
    assert.equal(name.value, "chosen");
    click(qa("button", panel).find(b => b.textContent === "Map"));
    await tick(320); // The refresh tick disables travel, even with a recording open.
    assert.ok(recording?.recorded, "a file preview must work without the bot");
    click(cancel);
    assert.equal(recording, null);
    assert.equal(panel.hidden, true);
    assert.equal(saved.length, 0);
    select("chosen.nav");
    await tick(20);
    assert.equal(panel.hidden, false);
    name.value = "East path";
    click(save);
    click(save);
    await tick(20);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, "East path");
    assert.equal(panel.hidden, true);
    assert.ok(rows.textContent.includes("East path"));
    assert.equal(bot.calls.filter(c => Array.isArray(c) && c[0] === "followRoute").length, before);
  } finally {
    window.__atlas = old;
    window.__worldMap = oldMap;
    window.__bot = oldBot;
    click(qa("button", sec).find(b => b.textContent === "Refresh routes"));
    await tick();
  }
});

await check("AI: the director panel (rynth/ai/ui.js) mounts INSIDE the section", async () => {
  const root = document.getElementById("hb-rynth-hud");
  click(qa(".rhud-launch .hbk-btn-brass", root)[3]);
  await tick(150);
  const sec = q('.rhud-section[data-section="ai"]', root);
  const host = q(".rhud-ai-host", sec);
  assert.ok(host.childNodes.length > 0, "panel mounted");
  assert.ok(host.textContent.includes("AI DIRECTOR") || host.textContent.length > 0);
  assert.ok(!document.body.childNodes.some((n) => n !== root && /AI DIRECTOR/.test(n.textContent || "")), "not left on <body>");
});

await check("Log: bridge transitions + AI journal", async () => {
  const root = document.getElementById("hb-rynth-hud");
  click(qa(".rhud-launch .hbk-btn-brass", root)[4]);
  await tick(300);
  const sec = q('.rhud-section[data-section="log"]', root);
  assert.match(sec.textContent, /STOP/);
  assert.match(sec.textContent, /\[plan\] hunt/);
  click(qa(".rhud-launch .hbk-btn-brass", root)[4]); // toggles closed
  assert.equal(sec.hidden, true);
});

await check("minimize, opacity, lock button text, Escape closes", async () => {
  const root = document.getElementById("hb-rynth-hud");
  const hdr = qa(".rhud-hdr-btn", q(".hbk-titlebar", root));
  const [lockB, fadeB, solidB, minB] = hdr;
  assert.equal(lockB.textContent, "Lock");
  click(fadeB);
  assert.equal(root.style.getPropertyValue("--rhud-alpha"), "0.85");
  click(solidB);
  assert.equal(root.style.getPropertyValue("--rhud-alpha"), "0.95");
  click(minB);
  assert.equal(root.dataset.min, "1");
  click(minB);
  assert.equal(root.dataset.min, "0");
  root.dispatchEvent(new FakeEvent("keydown", { key: "Escape" }));
  assert.equal(root.dataset.open, "0");
  assert.equal(JSON.parse(localStorage.getItem("rynth.hud.ui.v1")).open, false);
});

await check("toolbar remount → the launcher re-attaches to the new column", () => {
  ({ addons } = makeHotbar());
  document.dispatchEvent(new FakeCustomEvent("hb-hotbar-mounted", { detail: { addons } }));
  assert.equal(document.getElementById("hb-rynth-hud-launcher").parentNode, addons);
});

await check("dispose removes the window, launcher and globals", () => {
  dispose();
  assert.equal(document.getElementById("hb-rynth-hud"), null);
  assert.equal(document.getElementById("hb-rynth-hud-launcher"), null);
  assert.equal(window.__toggleRynthHud, undefined);
});

await check("no toolbar → the launcher floats so the HUD stays reachable; reopen restores", () => {
  document.getElementById("hb-hotbar")?.remove();
  delete window.__hotbar;
  localStorage.setItem("rynth.hud.ui.v1", JSON.stringify({ open: true }));
  dispose = hud.mount();
  const b = document.getElementById("hb-rynth-hud-launcher");
  assert.equal(b.parentNode.id, "hb-rynth-hud-launcher-float");
  assert.equal(document.getElementById("hb-rynth-hud").dataset.open, "1", "persisted open state");
  dispose();
});

console.log(fail === 0 ? `rynth_hud_dom: all ${pass} checks passed` : `rynth_hud_dom: ${fail} FAILED (${pass} passed)`);
process.exit(fail === 0 ? 0 : 1);
