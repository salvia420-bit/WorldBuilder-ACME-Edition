// tests/vehicle_economy_hud_wire.test.mjs — HBV1 v8 Client Wiring, BigInt C2S Coercion & #hb-economy-hud Suite
// Covers:
//   - All 6 S2C v8 message routes in handleMsg() (0x0911..0x0916)
//   - window.__vehicles.economy readouts & status().economy
//   - All 5 C2S SessionHandle wrappers with BigInt coercion on u64 args (convoyId, orderId, rewardPyreals)
//   - deployable_state (Kind 38..61) & container_state (Kind 30..37) instantiation + industry_facility_state visual sync
//   - #hb-economy-hud fake-DOM lifecycle, [id^=hb-] compliance, zero innerHTML, and clean teardown/dispose

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import { installFakeAudio } from "./helpers/fake_audio_context.mjs";
import { CAP_OBSERVE, CAP_PILOT, initVehicles } from "../scene3d/vehicle/index.js";
import { townAtFixture, townName } from "../scene3d/vehicle/town_registry.js";
import { createInteriorMask } from "../scene3d/grass_interior_mask.js";
import { ECONOMY_HUD_ID, ECONOMY_HUD_STYLE_ID } from "../scene3d/vehicle/economy_hud.js";

installFakeAudio();

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [OK] ${name}`);
  } catch (e) {
    failed++;
    console.log(`  [FAIL] ${name}: ${e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e}`);
  }
}

function makeFakeDom() {
  const byId = new Map();
  let innerHtmlSets = 0;
  function makeNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(),
      id: "",
      className: "",
      style: {},
      children: [],
      parentNode: null,
      _textContent: "",
      get textContent() { return this._textContent; },
      set textContent(v) { this._textContent = String(v); },
      set innerHTML(_v) { innerHtmlSets++; },
      appendChild(ch) {
        if (ch.parentNode && ch.parentNode !== this) {
          ch.parentNode.removeChild(ch);
        }
        ch.parentNode = this;
        if (!this.children.includes(ch)) this.children.push(ch);
        if (ch.id) byId.set(ch.id, ch);
        return ch;
      },
      removeChild(ch) {
        const idx = this.children.indexOf(ch);
        if (idx >= 0) this.children.splice(idx, 1);
        ch.parentNode = null;
        if (ch.id) byId.delete(ch.id);
        return ch;
      },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll() { return []; },
    };
    return node;
  }
  const head = makeNode("head");
  const body = makeNode("body");
  const doc = {
    head,
    body,
    createElement(tag) {
      const n = makeNode(tag);
      return new Proxy(n, {
        set(target, prop, val) {
          if (prop === "id") {
            if (target.id) byId.delete(target.id);
            target.id = val;
            if (val) byId.set(val, receiverProxy);
            return true;
          }
          target[prop] = val;
          return true;
        },
      });
    },
    getElementById(id) { return byId.get(id) ?? null; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
  };
  // Fix Proxy receiver self-reference by keeping id registration in appendChild/createElement cleanly:
  const rawCreate = doc.createElement;
  doc.createElement = (tag) => {
    const n = makeNode(tag);
    const p = new Proxy(n, {
      set(target, prop, val) {
        if (prop === "id") {
          if (target.id) byId.delete(target.id);
          target.id = val;
          if (val) byId.set(val, p);
          return true;
        }
        target[prop] = val;
        return true;
      },
    });
    return p;
  };
  return { doc, head, body, byId, getInnerHtmlSets: () => innerHtmlSets };
}

function makeRig() {
  const { doc, head, body, byId, getInnerHtmlSets } = makeFakeDom();
  const inbox = [];
  const calls = {
    siege: [],
    pallet: [],
    prospect: [],
    facility: [],
    convoy: [],
    monarch: [],
    colliders: [],
  };

  const sessionHandle = {
    drainVehicleMessages() {
      const out = JSON.stringify(inbox);
      inbox.length = 0;
      return out;
    },
    vehicleCapabilities() {},
    upsertContainerCollider(...args) { calls.colliders.push(args); },
    removeContainerCollider() {},
    terrainHeightAt() { return 0; },
    economySiegeAction(...args) { calls.siege.push(args); },
    vehiclePalletJackAction(...args) { calls.pallet.push(args); },
    industryProspecting(...args) { calls.prospect.push(args); },
    industryFacilityAction(...args) { calls.facility.push(args); },
    logisticsConvoyOrder(...args) { calls.convoy.push(args); },
    economyMonarchOrder(...args) { calls.monarch.push(args); },
  };

  const keyListeners = new Set();
  const win = {
    document: doc,
    location: { search: "?vehicles=on" },
    __sessionHandle: sessionHandle,
    __bootState: "in-world",
    getLocalPlayerGuid: () => 0x50000001,
    addEventListener(event, cb) { if (event === "keydown") keyListeners.add(cb); },
    removeEventListener(event, cb) { if (event === "keydown") keyListeners.delete(cb); },
    press(code, props = {}) {
      let stopped = false;
      const ev = { code, ...props, preventDefault() {}, stopImmediatePropagation() { stopped = true; } };
      for (const listener of keyListeners) {
        listener(ev);
        if (stopped) break;
      }
      return stopped;
    },
  };

  const liveScene3d = {
    worldRoot: new THREE.Group(),
    csmState: null,
    nullRender: true,
    entityManager: { entityMap: new Map(), setFilmHidden() { return true; } },
  };

  const api = initVehicles({ liveScene3d, THREE, window: win });
  const tick = (dtMs = 16.67) => liveScene3d.vehicles.afterTick(1000, dtMs);
  return { api, win, doc, body, head, byId, getInnerHtmlSets, inbox, calls, liveScene3d, tick };
}

console.log("=== HBV1 v8 Client Wiring & #hb-economy-hud Suite ===");

await check("WIRE_01 All 6 S2C v8 messages populate __vehicles.economy & mount #hb-economy-hud", () => {
  const rig = makeRig();
  try {
    rig.inbox.push(
      {
        type: "economy_town_state",
        townId: 7,
        controlState: 3,
        ownerMonarchId: 101,
        attackerMonarchId: 202,
        flags: 0,
        anchorLandblock: 0xa9b40000,
        holdElapsedSec: 3600,
        supplyMeterSec: 4200,
        starvingSec: 0,
        treasuryPyreals: 250000,
        escrowPyreals: 50000,
        tariffBuyMul: 1.1,
        tariffSellMul: 0.9,
      },
      {
        type: "economy_siege_event",
        townId: 7,
        kind: 1,
        controlState: 2,
        ownerMonarchId: 101,
        attackerMonarchId: 202,
        holdElapsedSec: 0,
        supplyMeterSec: 5400,
        starvingSec: 0,
        treasurySpoils: 12500,
      },
      {
        type: "industry_survey_result",
        depositId: 9001,
        landblockId: 0x12340000,
        toolKind: 38,
        flags: 0x03,
        terrainCode: 4,
        resourceKind: 2,
        depthM: 145.5,
        gradeBps: 420,
        apiGravity: 34.2,
        sulfurBps: 85,
        remainingTonnes: 12000,
      },
      {
        type: "industry_facility_state",
        facilityGuid: 0x70000010,
        kind: 54,
        townId: 7,
        depositId: 9001,
        ownerMonarchId: 101,
        status: 1,
        onlineFlags: 1,
        powerWatts: 150000,
        bufferJoules: 5000,
        progressPct: 65,
        recipeId: 3,
      },
      {
        type: "logistics_convoy_state",
        convoyId: 4294967300,
        ownerMonarchId: 101,
        vehicleGuid: 0x70000020,
        vehicleClass: 3,
        lodState: 1,
        status: 1,
        originTownId: 7,
        destTownId: 12,
        originLandblock: 0xa9b40000,
        splineSM: 512.4,
        fuelLiters: 180.5,
        cell: 0,
        position: [10, 20, 0],
        heading: 0.5,
      },
      {
        type: "economy_monarch_order_state",
        orderId: 4294967305,
        monarchId: 101,
        townId: 7,
        orderType: 1,
        status: 1,
        flags: 0,
        claimedByGuid: 0,
        itemWcid: 4000070,
        quantity: 2,
        rewardPyreals: 45000,
        valueF32: 1.0,
      }
    );

    rig.tick();

    const eco = rig.win.__vehicles.economy;
    assert.equal(eco.towns().length, 1);
    assert.equal(eco.town(7).treasuryPyreals, 250000);
    assert.equal(eco.siegeEvents().length, 1);
    assert.equal(eco.surveys().length, 1);
    assert.equal(eco.facilities().length, 1);
    assert.equal(eco.convoys().length, 1);
    assert.equal(eco.orders().length, 1);

    const st = rig.api.status();
    assert.equal(st.economy.towns, 1);
    assert.equal(st.economy.convoys, 1);

    // HUD compliance: [id^=hb-], zero innerHTML, visible after telemetry
    assert.equal(rig.getInnerHtmlSets(), 0, "Zero innerHTML writes");
    assert.ok(rig.byId.has(ECONOMY_HUD_ID), "HUD root mounted with id #hb-economy-hud");
    assert.ok(rig.byId.has(ECONOMY_HUD_STYLE_ID), "HUD style mounted with id #hb-economy-hud-style");
    assert.equal(eco.hud.isVisible(), true);
    eco.hud.hide();
    assert.equal(eco.hud.isVisible(), false);
    assert.equal(eco.hud.toggle(), true);
  } finally {
    rig.api.dispose();
  }
  assert.equal(rig.byId.has(ECONOMY_HUD_ID), false, "HUD root removed on dispose");
  assert.equal(rig.byId.has(ECONOMY_HUD_STYLE_ID), false, "HUD style removed on dispose");
});

await check("WIRE_02 All 5 C2S economy wrappers forward args & coerce u64 args to BigInt", () => {
  const rig = makeRig();
  try {
    const eco = rig.win.__vehicles.economy;
    assert.equal(eco.siegeAction({ townId: 7, beaconGuid: 0x11, action: 2, flags: 1, supplyPoints: 50, originLandblock: 0xa1b20000 }), true);
    assert.deepEqual(rig.calls.siege[0], [7, 0x11, 2, 1, 50, 0xa1b20000]);

    assert.equal(eco.prospect({ toolGuid: 0x22, toolKind: 38, mode: 1, cell: 0xa1b20001, x: 1, y: 2, z: 3 }), true);
    assert.deepEqual(rig.calls.prospect[0], [0x22, 38, 1, 0xa1b20001, 1, 2, 3]);

    assert.equal(eco.facilityAction({ facilityGuid: 0x33, action: 3, recipeId: 12, param: 4 }), true);
    assert.deepEqual(rig.calls.facility[0], [0x33, 3, 12, 4]);

    assert.equal(eco.convoyOrder({ convoyId: 4294967300, action: 1, vehicleClass: 3, flags: 2, originTownId: 7, destTownId: 9, containerKind: 30, commodityId: 100 }), true);
    assert.equal(typeof rig.calls.convoy[0][0], "bigint");
    assert.equal(rig.calls.convoy[0][0], 4294967300n);

    assert.equal(eco.monarchOrder({ orderId: 9001, townId: 7, action: 1, orderType: 2, flags: 0, targetGuid: 0x44, itemWcid: 4000070, quantity: 3, rewardPyreals: 500000, paramF32: 1.25 }), true);
    assert.equal(typeof rig.calls.monarch[0][0], "bigint");
    assert.equal(rig.calls.monarch[0][0], 9001n);
    assert.equal(typeof rig.calls.monarch[0][8], "bigint");
    assert.equal(rig.calls.monarch[0][8], 500000n);
  } finally {
    rig.api.dispose();
  }
});

await check("WIRE_03 deployable_state (Kind 38..61) & container_state (Kind 30..37) spawn 3D models & sync facility state", () => {
  const rig = makeRig();
  try {
    rig.inbox.push(
      {
        type: "deployable_state",
        deployable: 0x70000101,
        kind: 54,
        onlineFlags: 1,
        cell: 0,
        x: 10,
        y: 20,
        z: 0,
        heading: 0.25,
      },
      {
        type: "deployable_state",
        deployable: 0x70000102,
        kind: 56,
        onlineFlags: 1,
        cell: 0,
        x: 20,
        y: 30,
        z: 0,
        heading: 0,
      },
      {
        type: "container_state",
        containerGuid: 0x70000201,
        containerKind: 30,
        doorState: 2,
        doorProgress: 1.0,
        cell: 0,
        position: [30, 40, 0],
        heading: 0,
        slots: [{ slotIndex: 0, palletSize: 2, cargoWcid: 4000070 }],
      },
      {
        type: "industry_facility_state",
        facilityGuid: 0x70000101,
        kind: 54,
        townId: 1,
        depositId: 10,
        ownerMonarchId: 100,
        status: 1,
        onlineFlags: 1,
        powerWatts: 150000,
        bufferJoules: 0,
        progressPct: 80,
        recipeId: 1,
      }
    );
    rig.tick();

    const deps = rig.api.deployables.list();
    assert.equal(deps.length, 2);
    assert.equal(deps[0].wcid, 4000086);
    assert.equal(deps[1].wcid, 4000090);
    assert.equal(deps[0].last.progressPct, 80);

    const conts = rig.api.containers.list();
    assert.equal(conts.length, 1);
    assert.equal(conts[0].kind, 30);
    assert.equal(rig.api.containers.get(0x70000201).wcid, 4000060);
  } finally {
    rig.api.dispose();
  }
});

function collectHudTexts(node, out = []) {
  if (!node) return out;
  if (typeof node.textContent === "string" && node.textContent) out.push(node.textContent);
  if (Array.isArray(node.children)) {
    for (const ch of node.children) collectHudTexts(ch, out);
  }
  return out;
}

await check("WIRE_04 Malformed S2C payloads (tariffBuyMul: 'bad'/NaN) & null/undefined inbox entries never throw or render NaN", () => {
  const rig = makeRig();
  try {
    rig.inbox.push(
      null,
      undefined,
      42,
      "bad_msg",
      {
        type: "economy_town_state",
        townId: "bad_id",
        controlState: "bad",
        ownerMonarchId: NaN,
        attackerMonarchId: null,
        holdElapsedSec: Infinity,
        supplyMeterSec: "bad",
        treasuryPyreals: "bad",
        escrowPyreals: null,
        tariffBuyMul: "bad",
        tariffSellMul: NaN,
      },
      {
        type: "economy_siege_event",
        townId: "bad",
        kind: NaN,
        treasurySpoils: "bad",
      },
      {
        type: "industry_survey_result",
        depositId: "bad",
        flags: "bad",
        depthM: "bad",
        gradeBps: "bad",
        apiGravity: NaN,
      },
      {
        type: "industry_facility_state",
        facilityGuid: "bad",
        kind: "bad",
        powerWatts: "bad",
        progressPct: "bad",
      },
      {
        type: "logistics_convoy_state",
        convoyId: "bad",
        lodState: "bad",
        originTownId: NaN,
        destTownId: "bad",
      },
      {
        type: "economy_monarch_order_state",
        orderId: "bad",
        itemWcid: "bad",
        quantity: NaN,
        rewardPyreals: "bad",
      }
    );

    assert.doesNotThrow(() => rig.tick());
    const hudRoot = rig.byId.get(ECONOMY_HUD_ID);
    assert.ok(hudRoot, "HUD mounted after malformed S2C batch");
    let texts = collectHudTexts(hudRoot).join("\n");
    assert.equal(texts.includes("NaN"), false, `Unexpected NaN in HUD: ${texts}`);
    assert.equal(texts.includes("Infinity"), false, `Unexpected Infinity in HUD: ${texts}`);
    assert.equal(texts.includes("undefined"), false, `Unexpected undefined in HUD: ${texts}`);
    assert.ok(texts.includes("x1.00"), `Expected tariffBuyMul fallback x1.00 in HUD, got: ${texts}`);

    // Direct NaN tariffBuyMul & valid numeric string check
    rig.inbox.push({
      type: "economy_town_state",
      townId: 7,
      controlState: 1,
      treasuryPyreals: 1000,
      escrowPyreals: 0,
      tariffBuyMul: NaN,
    });
    assert.doesNotThrow(() => rig.tick());
    texts = collectHudTexts(hudRoot).join("\n");
    assert.equal(texts.includes("NaN"), false, `Unexpected NaN on tariffBuyMul=NaN: ${texts}`);
    assert.ok(texts.includes("x1.00"), `Expected x1.00 fallback on tariffBuyMul=NaN, got: ${texts}`);
  } finally {
    rig.api.dispose();
  }
});

await check("WIRE_09 Specialized container_state liveryId=0 preserves defaultLiveryHex, explicit overrides apply & spawnLocal normalizes collider kind", () => {
  const rig = makeRig();
  try {
    // 1. Live ACE wire container_state sends byte LiveryId=0 by default: specialized containers keep their authentic defaultLiveryHex
    rig.inbox.push(
      { type: "container_state", containerGuid: 0x71000001, containerKind: 30, liveryId: 0, position: [10, 10, 0], heading: 0, cell: 0, doorState: 0, doorProgress: 0, serialNumber: 1, slots: [] },
      { type: "container_state", containerGuid: 0x71000002, containerKind: 36, liveryId: 0, position: [20, 10, 0], heading: 0, cell: 0, doorState: 0, doorProgress: 0, serialNumber: 2, slots: [] },
      { type: "container_state", containerGuid: 0x71000003, containerKind: 30, liveryId: 1, position: [30, 10, 0], heading: 0, cell: 0, doorState: 0, doorProgress: 0, serialNumber: 3, slots: [] },
      { type: "container_state", containerGuid: 0x71000004, containerKind: 10, liveryId: 0, position: [40, 10, 0], heading: 0, cell: 0, doorState: 0, doorProgress: 0, serialNumber: 4, slots: [] },
    );
    rig.tick();

    const reeferDefault = rig.api.containers.get(0x71000001);
    const flatRackDefault = rig.api.containers.get(0x71000002);
    const reeferRed = rig.api.containers.get(0x71000003);
    const stdBlue = rig.api.containers.get(0x71000004);
    assert.ok(reeferDefault && flatRackDefault && reeferRed && stdBlue, "All 4 wire containers instantiated");

    // 22R1 default is light white (0xe6ebf0 -> dark decals r < 0.15)
    const r0MarkCol = reeferDefault.model.root.getObjectByName("container-markings").geometry.getAttribute("color");
    assert.ok(r0MarkCol.getX(0) < 0.15, `Wire 22R1 with liveryId=0 keeps default white livery (dark decal r=${r0MarkCol.getX(0).toFixed(3)})`);
    assert.equal(reeferDefault.model.root.userData.livery, "ISO 22R1 Default");

    // 22P1 default is corten oxide (0x854326)
    assert.equal(flatRackDefault.model.root.userData.livery, "ISO 22P1 Default");

    // Explicit non-zero wire liveryId=1 overrides specialized container to Corten Oxide Red
    assert.equal(reeferRed.model.root.userData.livery, "Corten Oxide Red");
    const r1MarkCol = reeferRed.model.root.getObjectByName("container-markings").geometry.getAttribute("color");
    assert.ok(r1MarkCol.getX(0) > 0.70, `Wire 22R1 with explicit liveryId=1 uses light decals (r=${r1MarkCol.getX(0).toFixed(3)})`);

    // Standard 20ft container with liveryId=0 stays Maritime Blue
    assert.equal(stdBlue.model.root.userData.livery, "Maritime Blue");

    // 2. spawnLocal honors explicit { livery: 0 } override AND passes normalized kind (11, not raw WCID 4000021) to upsertContainerCollider
    const forcedBlue = rig.api.containers.spawnLocal(0x71000005, 4000060, [50, 10, 0], 0, { livery: 0 });
    assert.equal(forcedBlue.model.root.userData.livery, "Maritime Blue");

    rig.calls.colliders.length = 0;
    rig.api.containers.spawnLocal(0x71000006, 4000021, [60, 10, 0], 0);
    assert.ok(rig.calls.colliders.length >= 1, "spawnLocal invoked upsertContainerCollider");
    const lastCol = rig.calls.colliders[rig.calls.colliders.length - 1];
    assert.equal(lastCol[6], 11, `spawnLocal(4000021) must pass normalized kind 11 to collider, got ${lastCol[6]}`);
  } finally {
    rig.api.dispose();
  }
});

await check("Public fixtures match all 101 ACE anchors including continent, border and unknown names", () => {
  const patch = readFileSync(new URL(
    "../docs/vehicles-2026-11-01/ace/0026-feat-economy-physicalized-closed-loop-economy-8h-sie.patch", import.meta.url), "utf8");
  const rows = [...patch.matchAll(/^\+\s+New\((\d+), "([^"]+)", "(?:Dereth|Dericost)", \d, (0x\w+)u,/gm)];
  assert.equal(rows.length, 101);
  for (const [, id, name, anchor] of rows) {
    const def = { id: Number(id), name, anchor: Number(anchor) };
    assert.equal(townName(def.id), name);
    assert.deepEqual(townAtFixture(def.anchor + 62), def);
    assert.deepEqual(townAtFixture(0, name + " Town Control Node"), def);
    assert.deepEqual(townAtFixture(0, name + " Public Commons Starter Hearth"), def);
    assert.deepEqual(townAtFixture(0xa9b40019, name + " Town Logistics Depot"), def);
  }
  assert.equal(townAtFixture(0xa9b48019), null);
  assert.equal(townAtFixture(0xa9b40019, "Other Town Control Node"), null);
});

await check("Town inspection only queries, supports observers, isolates delayed replies and closes cleanly", () => {
  const rig = makeRig();
  try {
    const { win, api, inbox, calls, liveScene3d, tick } = rig;
    const eco = api.economy;
    const read = () => collectHudTexts(rig.byId.get(ECONOMY_HUD_ID)).join(" ");
    const root = new THREE.Group();
    root.position.set(32532, 34567.1, 94);
    liveScene3d.entityManager.entityMap.set(0x50000001, { root });
    const place = (kind, cell) => api.deployables.spawnLocal(123, kind, root.position.toArray(), 0, { cell });
    place(56, 0xa9b40019);
    inbox.push({ type: "ack", granted: CAP_OBSERVE });
    tick();
    assert.equal(eco.inspectTown(999), false);
    win.press("KeyR", { repeat: true });
    win.press("KeyR", { ctrlKey: true });
    win.press("KeyR", { target: { tagName: "INPUT" } });
    assert.equal(calls.siege.length, 0);
    assert.equal(win.press("KeyR"), true);
    assert.deepEqual(calls.siege, [[1, 0, 0, 0, 0, 0]]);
    assert.match(read(), /Holtburg.*REQUESTING/);
    win.press("KeyR");
    assert.equal(eco.hud.isVisible(), false);
    inbox.push({ type: "economy_town_state", townId: 1, tariffBuyMul: 1.3, tariffSellMul: 0.92 });
    tick();
    assert.equal(eco.hud.isVisible(), false);
    win.press("KeyR");
    assert.equal(calls.siege.length, 1, "immediate reopen uses cached snapshot");
    assert.match(read(), /Holtburg.*Buy x1.30.*Sell x0.92/);
    assert.equal(win.press("Escape"), true);
    assert.equal(eco.hud.isVisible(), false);
    place(57, 0xda55001d);
    inbox.push({ type: "ack", granted: CAP_OBSERVE | CAP_PILOT });
    tick();
    win.press("KeyR");
    assert.deepEqual(calls.siege.at(-1), [5, 0, 0, 0, 0, 0]);
    inbox.push({ type: "economy_town_state", townId: 5, treasuryPyreals: 8900 },
      { type: "economy_town_state", townId: 1, treasuryPyreals: 12 },
      { type: "economy_siege_event", townId: 1, kind: 5 });
    tick();
    assert.match(read(), /Shoushi.*Treasury 8,900p/);
    assert.doesNotMatch(read(), /Holtburg|COLLAPSED|Hold |0 active/);
    place(61, 0xda55001d);
    assert.equal(win.press("KeyR"), true);
    assert.equal(eco.hud.isVisible(), false);
    place(61, 0x11220001);
    win.press("KeyR");
    assert.equal(calls.siege.length, 2);
    assert.deepEqual(calls.pallet, [], "a public fixture cannot be packed, even at an unknown town");
    place(4000070, 0xa9b40019);
    win.press("KeyR");
    assert.equal(calls.pallet.length, 1, "standard pallet action preserved");
  } finally {
    rig.api.dispose();
  }
});

await check("Fixed facilities show current readings without sending a pallet command", () => {
  const rig = makeRig();
  try {
    const { win, api, inbox, calls, liveScene3d, tick } = rig;
    const root = new THREE.Group();
    liveScene3d.entityManager.entityMap.set(0x50000001, { root });
    const prompt = () => rig.byId.get("hb-vehicle-prompt")?.textContent;
    const guid = 0x70000118;
    const deploy = (kind, state = {}) => ({
      type: "deployable_state", deployable: guid, kind, palletSize: 0, onlineFlags: 1,
      cell: 0, x: 0, y: 0, z: 0, ...state,
    });
    const facility = (kind, state = {}) => ({
      type: "industry_facility_state", facilityGuid: guid, townId: 1, kind, onlineFlags: 1, ...state,
    });
    inbox.push({ type: "ack", granted: CAP_OBSERVE | CAP_PILOT },
      deploy(55, { energyJoules: 9000000, energyCapacity: 18000000 }));
    tick();
    const lamp = liveScene3d.worldRoot.getObjectByName("bess-18mj-soc");
    const vertices = lamp.geometry.getAttribute("position").count;
    const bars = () => 5 * lamp.geometry.drawRange.count / vertices;
    assert.equal(bars(), 2);
    assert.match(prompt(), /18 MJ battery.*50% charged.*9 MJ stored/);
    assert.equal(win.press("KeyR"), false);

    inbox.push(facility(55, { bufferJoules: 17999000 }));
    tick();
    assert.equal(bars(), 4);
    assert.match(prompt(), /99% charged.*17.99 MJ stored/);
    inbox.push(facility(55, { bufferJoules: 2700 }));
    tick();
    assert.equal(bars(), 0);
    assert.match(prompt(), /<1% charged.*2.7 kJ stored/);
    inbox.push(facility(55, { bufferJoules: 18000000 }));
    tick();
    assert.equal(bars(), 5);
    assert.match(prompt(), /100% charged/);
    inbox.push(deploy(55, { energyJoules: 0, energyCapacity: 18000000 }));
    tick();
    assert.equal(bars(), 0);
    assert.equal(lamp.visible, false);
    assert.match(prompt(), /0% charged/);
    inbox.push(facility(55, { bufferJoules: 14000000 }), deploy(55, { energyJoules: 1600000, energyCapacity: 2000000 }));
    tick();
    assert.equal(lamp.visible, true);
    assert.equal(bars(), 4, "the last wire reading and its capacity win");
    assert.match(prompt(), /80% charged/);

    inbox.push(facility(43, { powerWatts: 28000, progressPct: 60 }), deploy(43, { powerWatts: 28000 }));
    tick();
    assert.match(prompt(), /Borehole miner.*28 kW demand.*60% complete/);
    assert.equal(win.press("KeyR"), false);
    inbox.push(deploy(43, { powerWatts: 28000, onlineFlags: 2 }));
    tick();
    assert.match(prompt(), /28 kW demand.*No power/);
    inbox.push(deploy(43, { powerWatts: 0, onlineFlags: 0 }));
    tick();
    assert.match(prompt(), /0 kW demand.*Offline/);
    inbox.push(deploy(54, { powerWatts: 150000, fuelSec: 3473.83 }));
    tick();
    assert.match(prompt(), /generator.*150 kW output.*57 min of fuel/);
    assert.doesNotMatch(prompt(), /complete/);
    inbox.push(deploy(54, { powerWatts: 150000, fuelSec: 3.6 }));
    tick();
    assert.match(prompt(), /4 s of fuel/);
    inbox.push(deploy(54, { powerWatts: 0, fuelSec: 0 }));
    tick();
    assert.match(prompt(), /0 kW output.*Out of fuel/);
    for (const kind of [59, 60]) {
      api.deployables.spawnLocal(guid, kind, [0, 0, 0]);
      tick();
      assert.doesNotMatch(prompt(), /Stow/);
      assert.equal(win.press("KeyR"), false);
    }
    assert.deepEqual(calls.pallet, []);
    inbox.push(deploy(38, { palletSize: 2, powerWatts: 1500, onlineFlags: 2 }));
    tick();
    assert.match(prompt(), /Stow GPR scanner.*1.5 kW demand.*No power/);
    assert.equal(win.press("KeyR"), true);
    assert.equal(calls.pallet[0][5], guid);
    const ack = { type: "event", vehicle: guid, kind: 25, value: calls.pallet[0][1], aux: 0 };
    inbox.push(ack, deploy(38, { palletSize: 2, onlineFlags: 16 }));
    tick();
    assert.equal(prompt(), "[R] Unstow GPR scanner");
    inbox.push(deploy(38, { palletSize: 2, powerWatts: 1500, onlineFlags: 3 }), ack);
    tick();
    assert.equal(prompt(), "[R] Stow GPR scanner · 1.5 kW demand");
    inbox.push({ ...ack, aux: 6 });
    tick();
    assert.match(prompt(), /Move within range/);
  } finally {
    rig.api.dispose();
  }
});

await check("Escape keeps background industry and convoy traffic quiet until an explicit reopen", () => {
  const { api, win, inbox, byId, tick } = makeRig();
  try {
    const eco = api.economy;
    inbox.push({ type: "ack", granted: CAP_OBSERVE });
    tick();
    assert.equal(eco.inspectTown(7), true);
    assert.equal(win.press("Escape"), true);
    inbox.push({ type: "industry_facility_state", townId: 7, kind: 54, facilityGuid: 123, progressPct: 24 },
      { type: "logistics_convoy_state", convoyId: 19, vehicleClass: 3, originTownId: 7, destTownId: 12, fuelLiters: 105 },
      { type: "economy_monarch_order_state", townId: 7, orderId: 17, quantity: 42, itemWcid: 4000070 });
    tick();
    assert.equal(eco.hud.isVisible(), false);
    assert.equal(eco.facilities()[0].progressPct, 24);
    assert.equal(eco.convoys()[0].fuelLiters, 105);
    eco.hud.show();
    const texts = collectHudTexts(byId.get(ECONOMY_HUD_ID)).join(" ");
    assert.match(texts, /24%/);
    assert.match(texts, /Yaraq.*Eastham/);
    assert.match(texts, /105 L/);
    assert.match(texts, /42 × GPR scanner/);
    eco.hud.hide();
    assert.equal(eco.inspectTown(1), true);
    assert.equal(eco.hud.isVisible(), true);
  } finally { api.dispose(); }
});

await check("A repeated order is the latest, and a different town cannot replace it", () => {
  const { api, inbox, byId, tick } = makeRig();
  try {
    const eco = api.economy;
    inbox.push({ type: "ack", granted: CAP_OBSERVE });
    tick();
    eco.inspectTown(7);
    const order = (orderId, townId, quantity) => ({
      type: "economy_monarch_order_state", orderId, townId, quantity, itemWcid: 4000070,
    });
    inbox.push(order(41, 7, 1), order(42, 7, 2), order(41, 7, 36));
    tick();
    const read = () => collectHudTexts(byId.get(ECONOMY_HUD_ID)).join(" ");
    assert.deepEqual(eco.orders().map(o => o.orderId), [42, 41]);
    assert.match(read(), /36 × GPR scanner/);
    inbox.push(order(99, 5, 535), { type: "industry_facility_state", townId: 5, facilityGuid: 2, progressPct: 68 },
      { type: "logistics_convoy_state", convoyId: 91, vehicleClass: 3, originTownId: 5, destTownId: 9, fuelLiters: 732 });
    tick();
    assert.match(read(), /36 × GPR scanner/);
    assert.doesNotMatch(read(), /535|68%|732/);
    eco.inspectTown(5);
    assert.match(read(), /68%.*Shoushi.*Arwic.*732 L.*535 × GPR scanner/);
  } finally { api.dispose(); }
});

await check("Industry signs use ACE magnitudes and the inspected town's latest facilities", () => {
  const { api, inbox, byId, tick } = makeRig();
  try {
    inbox.push({ type: "ack", granted: CAP_OBSERVE });
    tick();
    api.economy.inspectTown(7);
    const read = () => collectHudTexts(byId.get(ECONOMY_HUD_ID)).join(" ");
    const fac = (facilityGuid, kind, powerWatts, extra) => ({
      type: "industry_facility_state", townId: 7, facilityGuid, kind, powerWatts, ...extra,
    });
    inbox.push(fac(1, 54, 150000), fac(2, 43, 28000, { depositId: 41 }),
      fac(3, 55, 0, { bufferJoules: 9000000 }), fac(4, 54, 150000, { townId: 5 }),
      { type: "industry_survey_result", depositId: 41, depthM: 123, apiGravity: 0 },
      { type: "industry_survey_result", depositId: 42, depthM: 375 });
    tick();
    assert.match(read(), /Deposit #41 · 123 m.*18 MJ battery #3.*Net \+122\.0 kW · Battery 50%/);
    assert.doesNotMatch(read(), /#42|°API/);
    inbox.push(fac(1, 54, 0), fac(5, 55, 0, { bufferJoules: 21000000 }),
      { type: "industry_survey_result", depositId: 41, apiGravity: 39.5 });
    tick();
    assert.match(read(), /39\.5°API.*Net -28\.0 kW · Battery 75%/);
    inbox.push(fac(6, 999, 15000));
    tick();
    assert.match(read(), /Net unknown · Battery 75%/);
  } finally { api.dispose(); }
});

await check("Public floors update CPU/GPU footprints only on change and release on replacement/disposal", () => {
  const rig = makeRig();
  const mask = createInteriorMask({ gpu: true, checkFrames: 1 });
  const sync = () => mask.sync(rig.liveScene3d);
  const test = (x, y, z, expected) => {
    assert.equal(mask.contains(x, y, z), expected);
    assert.equal(mask.gpuContainsMirror(x, y, z), expected);
  };
  const put = (x, heading = 0, kind = 57) => rig.api.deployables.spawnLocal(99, kind, [x, 16427, 20], heading);
  try {
    put(41948);
    assert.equal(sync(), true);
    test(41948, 16430, 20, true);
    test(41951, 16427, 20, false);
    test(41948, 16427, 25, false);
    put(41948);
    assert.equal(sync(), false);
    put(41948, Math.PI / 2);
    assert.equal(sync(), true);
    assert.equal(mask.lastChanged().length, 2);
    test(41948, 16430, 20, false);
    test(41951, 16427, 20, true);
    put(41960);
    assert.equal(sync(), true);
    test(41951, 16427, 20, false);
    test(41960, 16427, 20, true);
    put(41960, 0, 4000070);
    assert.equal(sync(), true);
    test(41960, 16427, 20, false);
    put(41960, 0, 56);
    sync();
    test(41960, 16427, 20, true);
  } finally {
    rig.api.dispose();
    sync();
    test(41960, 16427, 20, false);
    mask.dispose();
  }
});

console.log(`\nvehicle_economy_hud_wire: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
