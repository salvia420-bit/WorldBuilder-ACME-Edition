// Exercise the actual loopback transports, schema, adapter and Rynth host.
// Run with Node 22+ after npm ci. No ACE account, browser or DAT needed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, createWebSocketStream } from "ws";
import { createRelay } from "../live-api/relay.mjs";
import { queries, commands, previews, topics } from "../live-api/contract.mjs";
import { schemas, validator, checkFrame } from "../live-api/schema.mjs";
import { EventLog } from "../live-api/events.mjs";
import { LiveSession } from "../live-api/engine.js";
import { convert, distance, readWaypoint } from "../live-api/spatial.js";
import { ClientEventKind as K } from "../scene3d/client_event_kinds.js";

function valid(name, value) {
  const v = validator(name);
  assert.ok(v(value), name + " " + JSON.stringify(v.errors?.slice(0, 3)));
}

function setup(send = () => {}) {
  const calls = [], me = 0x50000001, npc = 0x80000010, item = 0x70000003;
  const pose = { landblockId: 0x80800001, x: 4, y: 6, z: 8, heading: 0, isOnGround: true };
  let freed = 0, waypoint = null, combat = 1;
  const box = fields => ({ ...fields, free() { freed++; } });
  const ui = {
    print: msg => calls.push(msg), status() {}, collision: true, selection: false,
    map: { waypoint: () => waypoint, clearWaypoint: () => { waypoint = null; },
      setWaypoint: (ew, ns, label) => { waypoint = { ew, ns, label }; } },
  };
  const h = {
    liveCellGeometry: (...args) => h.cells?.(...args),
    playerGuid: () => me, isPlayerReady: () => true, accountName: "test", playerBurden: .4,
    objectName: g => ({ [me]: "Local", [npc]: "Drudge", [item]: "Gem" })[g],
    objectIntProperty: (g, key) => key === 1 ? (g === item ? 0x800 : 16) : undefined,
    objectInstanceIdProperty: (g, key) => key === 2 && g === item ? me : undefined,
    objectBoolProperty: () => undefined, objectHealthFraction: () => -1,
    objectWcid: g => g === npc ? 31 : 1, objectDescFlags: g => g === npc ? 16 : 0,
    objectPhysicsState: () => 8, canUseObject: () => true, canBeginUseWith: () => false,
    canUseWith: (s, t) => s === item && t === me, groundContainerId: () => 0,
    nearbyEntityGuids: () => Uint32Array.of(npc), objectPosition: g =>
      g === npc ? Float64Array.of(pose.landblockId, 4, 10, 8) : new Float64Array(),
    playerInventory: () => [box({ guid: item, name: "Gem", containerId: me, stackSize: 2, itemType: 0x800 })],
    playerStats: () => box({ vitals: [1, 20, 30, 30, 3, 40, 40, 40, 5, 31, 50, 50] }),
    characterList: () => [box({ id: me, name: "Local", deleteTime: 0 })],
    playerKnownSpells: () => Uint32Array.of(1), playerLastOutsideDeath: () => undefined,
    terrainHeightAt: () => 5, getLocalPlayerPose: () => box(pose), serverTime: () => 32,
    combatMode: () => combat, setCombatMode: m => { combat = m; },
    moveToPosition: (...args) => calls.push(args), cancelPursuit: () => calls.push("cancel"),
    sendChat: msg => calls.push(msg), requestAppraisal: g => calls.push(g),
    getSpellRecord: id => id === 1 ? new Map(Object.entries({ id, name: "Test", description: "Spell",
      components: [1, 2], category: 5, bitfield: 8, baseMana: 5, baseRangeConstant: 5, baseRangeMod: .1,
      schoolName: "Life Magic", iconId: 1, power: 5, isBeneficial: true, isSelfTargeted: true })) : null,
    castTargetedSpell: (target, spell) => calls.push([target, spell]),
  };
  const s = new LiveSession(h, ui, send, () => s.close());
  return { s, calls, me, npc, item, pose, freed: () => freed };
}

test("world queries and previews use upstream wire types and release WASM objects", async t => {
  const { s, pose, npc, item, me, freed } = setup();
  t.after(() => s.close());
  const get = q => s.handle({ kind: "query", query: q });
  const self = await get({ kind: "self-state" });
  valid("SelfView", self);
  assert.equal(self.health, 20);
  assert.equal(self.heading, Math.PI / 2);
  assert.equal(self.position.coords.z, pose.z);
  assert.ok(freed() >= 2);
  const rows = await get({ kind: "entities", filter: { category: "npc,Monster", name: "RUD",
    wcid: 31, includeFacts: true, maxDistance: 4 } });
  assert.deepEqual(rows.map(e => e.guid), [npc]);
  valid("EntitySummary", rows[0]);
  assert.equal(rows[0].distanceToSelf, 4);
  assert.equal(rows[0].facts.isHostile, true);
  const detail = await get({ kind: "entity-detail", guid: npc, includeProperties: true });
  valid("EntityDetail", detail);
  const bag = await get({ kind: "inventory" });
  valid("InventoryView", bag);
  assert.equal(bag.containers[0].items[0].guid, item);
  valid("EquipmentView", await get({ kind: "equipment" }));
  valid("SpellDefinitionView", await get({ kind: "content-spell", id: 1 }));
  const preview = await s.handle({ kind: "preview", preview: { kind: "item-use-target", source: item, target: me } });
  valid("ApiPreviewResponse", preview);
  assert.equal(preview.eligible, true);
  await assert.rejects(get({ kind: "entity-detail", guid: 17 }), { code: "not_found" });
  await assert.rejects(get({ kind: "toString" }), { code: "unsupported_capability" });
});

test("coordinate conversions retain the correct grid and sign across the map boundary", () => {
  const { s } = setup();
  for (const coords of ["12.5S, 8.2W", "42.3N, 15.8E"]) {
    const r = convert(s.h, { coords });
    valid("ApiPreviewResponse", { kind: "outdoor-coords", ...r });
    assert.equal(r.outdoorCoords.label, coords);
    assert.equal(r.position.coords.z, 5);
    assert.equal(r.terrainResident, true);
    const { lat, lon } = r.outdoorCoords;
    const wp = readWaypoint(s.h, { ns: lat + .05, ew: lon + .05 });
    assert.ok(distance(wp.position, r.position) < .00001);
  }
  assert.throws(() => convert(s.h, { coords: "120N 3W" }), { code: "invalid_request" });
  assert.throws(() => convert(s.h, { coords: "1N 1W", position: s.position() }), { code: "invalid_request" });
  s.close();
});

test("settlement follows the matching event and pause cancels only the API pursuit", async t => {
  const frames = [];
  const { s, me, calls, npc } = setup(f => frames.push(f));
  t.after(() => s.close());
  const act = (command, timeoutMs = 800) => s.handle({ kind: "command", command, wait: { until: "settled", timeoutMs } });
  const pending = act({ kind: "request-appraisal", guid: npc });
  s.onEvent({ kind: K.OBJECT_APPRAISED, u32: me });
  assert.equal(s.pending.size, 1);
  s.onEvent({ kind: K.OBJECT_APPRAISED, u32: npc });
  const appraisal = await pending;
  assert.equal(appraisal.outcome.guid, npc);
  valid("CommandResponse", appraisal);
  assert.equal((await act({ kind: "request-appraisal", guid: npc }, 5)).timedOut, true);
  const mode = await act({ kind: "set-combat-mode", mode: "magic" });
  assert.equal(mode.outcome.matched, true);
  const destination = s.position();
  destination.coords.x += 3;
  const nav = act({ kind: "steer", goal: { kind: "move-to", destination } });
  valid("LocalSteeringStatus", s.navigation.status);
  s.pause(true);
  assert.equal((await nav).outcome.outcome, "cancelled");
  assert.equal(calls.at(-1), "cancel");
  const cast = { kind: "cast-spell", spellId: 1, aim: { kind: "normal" } };
  await assert.rejects(s.handle({ kind: "command", command: cast }), { code: "automation_paused" });
  s.pause(false);
  await assert.rejects(act({ kind: "chat", action: { kind: "say", message: "Hello" } }), { code: "unsupported_capability" });
  assert.equal(calls.at(-1), "cancel");
  await s.handle({ kind: "command", command: cast });
  assert.deepEqual(calls.at(-1), [me, 1]);
  await act({ kind: "hud-set-waypoint", waypoint: { coords: "1N 2W" } });
  s.onEvent({ kind: K.PORTAL_SPACE_ENTERED });
  await assert.rejects(s.handle({ kind: "command", command: cast }), { code: "not_in_world" });
  s.tick();
  for (const f of frames) valid("ApiEvent", f.event);
  s.onEvent({ kind: K.DISCONNECTED });
  assert(s.closed);
  assert.equal(s.pending.size, 0);
});

test("a bounded event log exposes gaps and advances filtered cursors", () => {
  const log = new EventLog();
  for (let i = 0; i < 2050; i++) log.publish("vitals", { kind: "vitals-updated" });
  const p = log.page({ since: 1, topics: ["chat"] });
  assert.deepEqual(p, { events: [], droppedBefore: 3, nextSeq: 2050 });
  assert.equal(log.page({ since: 2, limit: 3 }).nextSeq, 5);
});

test("real REST and WS pairing, origin guards, replay, motion, long poll and teardown", { timeout: 12000 }, async t => {
  const origin = "http://127.0.0.1:8765";
  const discoveryDir = mkdtempSync(join(tmpdir(), "hb-test-"));
  t.after(() => rmSync(discoveryDir, { recursive: true, force: true }));
  const relay = createRelay({ origin, discoveryDir });
  t.after(() => relay.close());
  const port = await relay.listen(0);
  const url = "http://127.0.0.1:" + port, ws = url.replace("http", "ws");
  const get = (route, opts) => fetch(url + "/v1/" + route, opts);
  const post = (route, body) => get(route, { method: "POST", body: JSON.stringify(body) });
  assert.equal((await get("info")).status, 503);
  const foreign = new WebSocket(ws + "/game", { origin: "https://invalid.example" });
  assert.match((await once(foreign, "error"))[0].message, /403/);
  const tab = new WebSocket(ws + "/game", { origin });
  await once(tab, "open");
  const record = JSON.parse(readFileSync(join(discoveryDir, process.pid + ".json")));
  assert.equal(record.wsUrl, ws + "/v1/ws");
  assert.equal(record.account, "");
  const send = frame => tab.send(JSON.stringify(frame));
  const { s, calls } = setup(send);
  t.after(() => s.close());
  tab.on("message", async bytes => {
    const f = JSON.parse(bytes);
    if (f.kind === "motion-rate") {
      if (f.hz) send({ kind: "motion", motion: { guid: s.guid, position: s.position(), timestampMs: Date.now() } });
      return;
    }
    try { send({ kind: "result", id: f.id, result: await s.handle(f) }); }
    catch (e) { send({ kind: "result", id: f.id, error: { code: e.code, message: e.message } }); }
  });
  assert.equal((await get("info", { headers: { origin } })).status, 403);
  const dup = new WebSocket(ws + "/game", { origin });
  assert.match((await once(dup, "error"))[0].message, /409/);
  const info = await (await get("info")).json();
  valid("ApiInfo", info);
  assert.equal(info.latestEventSeq, 1);
  const doc = await (await get("openapi.json")).json();
  assert.ok(doc.paths["/v1/self"]);
  assert.ok(doc.paths["/v1/self/sheet"] && doc.paths["/v1/self/enchantments"]);
  for (const path of Object.keys(queries)) assert.ok(doc.paths["/v1/" + path]?.get, path);
  const exposed = doc.components.schemas;
  for (const [name, kinds] of Object.entries({
    ApiCommand: commands, ApiQuery: Object.values(queries), ApiPreviewRequest: previews, ApiPreviewResponse: previews,
  })) {
    assert.deepEqual(exposed[name].oneOf.map(v => v.properties.kind.const).sort(), [...kinds].sort(), name);
  }
  assert.deepEqual(exposed.ApiEventTopic.enum, topics);
  assert.equal((await get("schema/apicommand")).status, 200);
  assert.match(await (await fetch(url)).text(), /holtburger-web/);
  assert.equal((await get("entities?worldOnly=garbage")).status, 400);
  assert.equal((await get("entities/4294967296")).status, 400);
  assert.equal((await get("entities?limit=1&worldOnly=true")).status, 200);
  assert.equal((await post("command", { command: { kind: "chat" } })).status, 400);
  assert.equal((await post("command", { command: { kind: "jump-to", target: s.position() } })).status, 400);
  assert.deepEqual(calls, []);
  const agent = new WebSocket(ws + "/v1/ws");
  await once(agent, "open");
  const stream = createWebSocketStream(agent, { readableObjectMode: true })[Symbol.asyncIterator]();
  const read = async () => {
    const frame = JSON.parse((await stream.next()).value);
    valid("WsServerFrame", frame);
    return frame;
  };
  agent.send("null");
  assert.equal((await read()).error.code, "invalid_request");
  const subscribe = { kind: "subscribe", id: 7, since: 0, topics: ["lifecycle", "automation"], includeMotionHz: 5 };
  checkFrame(subscribe);
  agent.send(JSON.stringify(subscribe));
  assert.equal((await read()).envelope.seq, 1);
  assert.equal((await read()).result.nextSeq, 1);
  assert.equal((await read()).kind, "motion");
  const poll = get("events?topics=automation&since=1&waitMs=2000");
  s.pause(true);
  const page = await (await poll).json();
  valid("EventsPage", page);
  assert.deepEqual((await read()).envelope, page.events[0]);
  const cmd = { command: { kind: "chat", action: { kind: "server-command", command: "/test Case" } } };
  assert.equal((await post("command", cmd)).status, 409);
  s.pause(false);
  assert.equal((await read()).envelope.event.paused, false);
  agent.send(JSON.stringify({ id: 51, kind: "command", ...cmd }));
  const reply = await read();
  assert.equal(reply.id, 51);
  valid("CommandResponse", reply.result);
  assert.deepEqual(calls, ["@test Case"]);
  const closed = once(agent, "close");
  tab.close();
  await closed;
  assert.deepEqual(readdirSync(discoveryDir), []);
  assert.equal((await get("info")).status, 503);
});

test("a local answer dismisses the GUI once and cannot consume a replacement request", async t => {
  const { createServerConfirmController } = await import("../plugins/server-confirm.js");
  const responses = [], callbacks = [], events = [];
  const { s } = setup(f => events.push(f.event));
  t.after(() => s.close());
  const ctl = s.ui.confirmations = createServerConfirmController({
    show(_, cb) { callbacks.push(cb); return { dismiss: () => cb(false) }; },
    respond(...args) { responses.push(args); },
  });
  const reply = id => s.handle({ kind: "command", command: { kind: "respond-confirmation", requestId: id, accepted: true } });
  ctl.onRequest(5, 25, "Craft?");
  s.checkConfirmation();
  const first = s.confirmation();
  valid("ConfirmationView", first);
  assert.equal(first.confirmationType, "CraftInteraction");
  await reply(first.requestId);
  assert.equal(ctl.openCount(), 0);
  ctl.onRequest(5, 25, "Again?");
  callbacks[0](false);
  await assert.rejects(reply(first.requestId), { code: "invalid_request" });
  assert.equal(ctl.openCount(), 1);
  callbacks[1](false);
  s.checkConfirmation();
  assert.deepEqual(responses, [[5, 25, true], [5, 25, false]]);
  for (const e of events) valid("ApiEvent", e);
});

test("trade actions require the current partner and offer revision", async t => {
  const { s, me, npc, calls } = setup();
  t.after(() => s.close());
  let offer = 12;
  s.h.playerTrade = () => ({
    isOpen: true, myAccepted: false, myItems: [], partnerAccepted: false, partnerGuid: npc,
    partnerItems: [{ guid: offer, free() {} }], free() {},
  });
  s.h.acceptTrade = () => calls.push("accept");
  const read = () => s.handle({ kind: "query", query: { kind: "trade" } });
  const accept = (revision, partner) => s.handle({ kind: "command",
    command: { kind: "trade", action: { kind: "accept", revision, partner } } });
  const first = await read();
  valid("TradeView", first);
  await assert.rejects(accept(first.trade.revision, me), { code: "invalid_request" });
  offer = 99;
  await assert.rejects(accept(first.trade.revision, npc), { code: "busy" });
  assert.equal(calls.length, 0);
  await accept((await read()).trade.revision, npc);
  assert.deepEqual(calls, ["accept"]);
});

test("vendor quote uses purchase prices and verifies a sale before buying", async t => {
  const frames = [];
  const { s, npc, item, calls } = setup(f => frames.push(f));
  t.after(() => s.close());
  let rows = [{ guid: item, itemType: 1, value: 400, stackSize: 2, wcid: 44 }];
  let coins = 0;
  s.host.TryGetCoins = () => coins;
  s.host.TryGetPlayerInventory = () => rows;
  s.ui.currentVendor = () => npc;
  s.host.TryGetVendorProfile = () => ({
    stock: [{ itemGuid: 100, buyPrice: 25 }], buyAcceptCategories: 1, alternateCurrencyWcid: 0,
    alternateCurrencyName: "", alternateCurrencyAmount: 0, hasNoMax: true, hasNoMin: true,
  });
  s.host.TryGetVendorState = () => ({ buyMultiplier: .5, sellMultiplier: 2, items: [
    { itemGuid: 100, wcid: 13, name: "Test", value: 25, stackSize: 1, itemType: 32, supply: -1 },
  ] });
  s.h.buyFromVendor = (g, ids, counts) => calls.push([g, ...ids, ...counts]);
  s.h.sellToVendor = (g, ids, counts) => calls.push([g, ...ids, ...counts]);
  const order = (vendor, buys, sells) => s.handle({ kind: "command", command: { kind: "vendor-trade", vendor, buys, sells } });
  const view = await s.handle({ kind: "query", query: { kind: "vendor" } });
  valid("VendorView", view);
  assert.equal(view.items[0].vendorSupply, null);
  assert.equal(view.items[0].unitBuyPrice, 50);
  const buys = [{ item: 100, amount: 4 }];
  await assert.rejects(order(3, buys), { code: "invalid_request" });
  await assert.rejects(order(npc, buys), { code: "invalid_request" });
  await assert.rejects(order(npc, buys, [item, item]), { code: "invalid_request" });
  const lines = { vendor: npc, buys, sells: [item] };
  const result = await s.handle({ kind: "preview", preview: { kind: "vendor", ...lines } });
  valid("ApiPreviewResponse", result);
  assert.equal(result.outcome.quote.currencies[0].projected, 0);
  assert.deepEqual(calls, []);
  const wait = s.handle({ kind: "command", command: { kind: "vendor-trade", ...lines }, wait: { until: "settled", timeoutMs: 300 } });
  s.onEvent({ kind: K.USE_DONE });
  s.tick(100);
  assert.deepEqual(calls, [[npc, item, 2]]);
  rows = [];
  coins = 200;
  s.tick(300);
  assert.deepEqual(calls, [[npc, item, 2], [npc, 100, 4]]);
  rows = [{ guid: 71, wcid: 13, stackSize: 4 }];
  s.tick(500);
  const { outcome } = await wait;
  valid("CommandOutcome", outcome);
  assert.deepEqual(outcome.sold, [item]);
  assert.equal(outcome.outcome.kind, "completed");
  for (const f of frames) valid("ApiEvent", f.event);
});

test("character option masks differ from ordinals and component edits are atomic", async t => {
  const { s, me } = setup();
  t.after(() => s.close());
  const get = kind => s.handle({ kind: "query", query: { kind } });
  let stored = [[691, 3]];
  s.ui.loadTargets = () => stored;
  s.ui.saveTargets = (_, targets) => { stored = targets; };
  s.h.isCharacterOptionEnabled = index => index === 0 || index === 0x32;
  const view = await get("character-options");
  valid("CharacterOptionsView", view);
  assert.equal(view.options1Mask, 2);
  assert.equal(view.options2Mask, 0x00800000);
  const edit = (character, quantities) => s.handle({ kind: "command", command: {
    kind: "set-component-targets", character, changes: { kind: "edit", quantities },
  } });
  await assert.rejects(edit(me + 1, []), { code: "invalid_request" });
  await assert.rejects(edit(me, [[691, 0], [691, 0]]), { code: "invalid_request" });
  assert.deepEqual(stored, [[691, 3]]);
  await edit(me, [[691, 0]]);
  assert.deepEqual(stored, []);
  valid("ComponentTargets", await get("component-targets"));
});

test("the movement core owns pulse expiry, manual cancellation and AC heading snaps", async t => {
  const { s, pose, calls } = setup();
  t.after(() => s.close());
  const act = command => s.handle({ kind: "command", command });
  const pulse = { kind: "drive-pulse", longitudinal: "backward", lateral: "right", turning: "left", durationMs: 9999 };
  valid("ApiCommand", pulse);
  await assert.rejects(act(pulse), { code: "unsupported_capability" });
  s.h.drivePulse = (...args) => calls.push(args);
  s.h.stopMovement = () => calls.push("stop");
  s.h.snapFacing = heading => calls.push(heading);
  await act(pulse);
  assert.deepEqual(calls.pop(), [-1, 1, -1, false, 5000]);
  s.pause(true);
  assert.equal(calls.pop(), "stop");
  await assert.rejects(act(pulse), { code: "automation_paused" });
  s.pause(false);
  await act({ kind: "drive-pulse", turning: "right", gait: "run", durationMs: 0 });
  assert.deepEqual(calls.pop(), [0, 0, 1, true, 50]);
  await act({ kind: "stop-movement" });
  assert.deepEqual(calls.splice(0), ["stop"]);
  const targetPosition = s.position();
  targetPosition.coords.x += 10;
  const snap = s.handle({ kind: "command", command: { kind: "snap-facing", targetPosition }, wait: { until: "settled" } });
  assert.equal(calls.pop(), Math.PI);
  pose.heading = -Math.PI / 2;
  s.tick();
  assert.equal((await snap).outcome.outcome, "arrived");
  assert.deepEqual(calls, []);
});

test("updating an attack stays on the active API target and uses the matching mode", async t => {
  const { s, calls, npc } = setup();
  t.after(() => s.close());
  s.h.attack = (...args) => calls.push(args);
  s.h.cancelAttack = () => calls.push("stop");
  const act = command => s.handle({ kind: "command", command });
  const profile = { kind: "melee", height: "medium", power: .4 };
  const update = { kind: "update-combat-profile", profile };
  valid("ApiCommand", update);
  await act({ kind: "set-combat-mode", mode: "melee" });
  await assert.rejects(act(update), { code: "invalid_request" });
  await act({ kind: "begin-combat", target: npc, profile: { ...profile, height: "low" } });
  await act(update);
  await assert.rejects(act({ ...update, profile: { kind: "missile", height: "high", accuracy: .8 } }), { code: "invalid_request" });
  assert.deepEqual(calls, [[npc, 3, .4], [npc, 2, .4]]);
  s.pause(true);
  assert.equal(calls.at(-1), "stop");
  s.pause(false);
  await assert.rejects(act(update), { code: "invalid_request" });
});

test("sheet, title and effect updates use snapshots and ignore countdown-only changes", async t => {
  const events = [];
  const { s, me } = setup(f => events.push(f));
  t.after(() => s.close());
  let freed = false;
  s.h.liveCharacterSheet = () => JSON.stringify({ character: me, level: { currentXp: "9007199254740993" } });
  s.h.playerTitle = () => ({ currentTitleId: 3, titleIds: [0, 3], free() { freed = true; } });
  s.ui.titleName = async () => id => "Title " + id;
  const sheet = await s.handle({ kind: "query", query: { kind: "character-sheet" } });
  assert.equal(sheet.level.currentXp, "9007199254740993");
  assert.equal(sheet.title, "Title 3");
  assert(freed);
  valid("ClientCharacterTitleSelection", sheet.titleSelection);
  s.h.liveEnchantments = () => JSON.stringify({ instances: [], groups: [], cooldowns: [] });
  s.h.liveEffectSignature = () => "[7,8]";
  valid("ResolvedEnchantments", await s.handle({ kind: "query", query: { kind: "enchantments" } }));
  for (const now of [1000, 2000]) { s.onEvent({ kind: K.PLAYER_STATS_UPDATED }); s.tick(now); }
  assert.equal(events.filter(f => f.topic === "enchantments").length, 1);
  for (const f of events) valid("ApiEvent", f.event);
});

test("published schema includes supported chat, inventory and recall targets", () => {
  const upstream = JSON.parse(readFileSync(new URL("../live-api/upstream.openapi.json", import.meta.url)));
  for (const name of ["ChatCommandSpec", "ChatTellTarget", "InventoryTarget", "RecallDestination"]) {
    assert.deepEqual(schemas[name], upstream.components.schemas[name]);
  }
});

test("housing and marketplace recalls respect heritage, and toasts use the audio bus", async t => {
  for (const destination of ["house", "marketplace", "allegiance-housing"]) {
    const { s, calls } = setup();
    t.after(() => s.close());
    const send = command => s.handle({ kind: "command", command });
    const get = () => s.handle({ kind: "query", query: { kind: "recalls" } });
    s.h.recallDestination = name => calls.push(name);
    s.h.objectIntProperty = (_, key) => key === 188 ? 12 : key === 134 ? 4 : null;
    assert.deepEqual(await get(), ["lifestone", "pk-arena"]);
    await assert.rejects(send({ kind: "recall", destination }), /Unavailable recall/);
    s.h.objectIntProperty = (_, key) => key === 134 ? 0x40 : null;
    assert.ok((await get()).includes(destination));
    assert.ok((await get()).includes("pk-lite-arena"));
    await send({ kind: "recall", destination });
    s.ui.playCue = cue => calls.push(cue);
    s.ui.toast = message => calls.push(message);
    await send({ kind: "hud-toast", message: "Arrived", cue: "info" });
    assert.deepEqual(calls, [destination, "info", "Arrived"]);
  }
});

test("recall distinguishes server refusal, unrelated errors and a confirmed teleport", async t => {
  const { s } = setup();
  t.after(() => s.close());
  s.h.recallDestination = () => {};
  const request = () => s.handle({ kind: "command", command: { kind: "recall", destination: "marketplace" },
    wait: { until: "settled", timeoutMs: 1000 } });
  const denied = request();
  s.onEvent({ kind: K.CHAT_RECEIVED, u32: 0x55d, u32b: 9, text: "Exit the academy." });
  const result = await denied;
  valid("CommandResponse", result);
  assert.equal(result.outcome.succeeded, false);
  assert.equal(result.outcome.error, "Exit the academy.");
  assert.equal(result.outcome.timedOut, false);
  const accepted = request();
  const first = s.busy.deadline;
  s.onEvent({ kind: K.USE_FAILED, u32: 0x410, text: "Unrelated" });
  s.onEvent({ kind: K.CHAT_RECEIVED, u32: 0, u32b: 18, text: "Locality is recalling." });
  assert.equal(s.busy.deadline, first);
  s.onEvent({ kind: K.CHAT_RECEIVED, u32: 0, u32b: 18, text: "Local is recalling." });
  assert.ok(s.busy.deadline > first + 20000);
  s.onEvent({ kind: K.PORTAL_SPACE_ENTERED });
  assert.equal((await accepted).outcome.teleported, true);
  s.tick();
  assert.equal(s.lifecycle.kind, "portal-space");
  let presenting = true;
  s.host.IsPortalSpaceActive = () => presenting;
  s.onEvent({ kind: K.TELEPORT_ARRIVED });
  s.tick();
  assert.equal(s.lifecycle.kind, "portal-space");
  presenting = false;
  s.tick();
  assert.equal(s.lifecycle.kind, "in-world");
});

test("NPC, permissions, held posture and catalog emotes route through existing session commands", async t => {
  const { s, calls, npc } = setup();
  t.after(() => s.close());
  const send = command => s.handle({ kind: "command", command });
  for (const name of ["corpseConsent", "handleKeyAction", "tellNpc", "sendSoulEmote"]) {
    s.h[name] = (...args) => calls.push([name, ...args]);
  }
  s.h.resolveSoulEmote = token => token === "wave" ? { otherEmote: "waves.", free() {} } : null;
  await send({ kind: "corpse-consent", action: { kind: "revoke", playerName: "Test Player" } });
  await send({ kind: "chat", action: { kind: "tell", target: { kind: "npc", name: "Drudge", guid: npc }, message: "hello" } });
  await send({ kind: "set-rest-posture", posture: "sitting" });
  await send({ kind: "cancel-rest-posture" });
  await send({ kind: "chat", action: { kind: "soul-emote", token: "/wave" } });
  assert.deepEqual(calls.slice(0, 7), [["corpseConsent", "Test Player", false], ["tellNpc", npc, "hello"],
    ["handleKeyAction", 0x10000096, true], ["handleKeyAction", 0x10000096, false],
    ["handleKeyAction", 0x10000094, true], ["handleKeyAction", 0x10000094, false], ["sendSoulEmote", "waves."]]);
  s.h.setCombatMode(8);
  await assert.rejects(send({ kind: "set-rest-posture", posture: "lying" }), /Leave combat/);
});

test("salvage preview never submits a batch and dispatch reports changed inputs", async t => {
  const events = [];
  const { s, calls, item } = setup(f => events.push(f.event));
  t.after(() => s.close());
  const preview = { kind: "salvage", items: [item] };
  s.h.liveSalvage = async (tool, ids, submit) => {
    calls.push([tool, ...ids, submit]);
    return JSON.stringify(submit ? { kind: "changed", evaluation: { kind: "pending-details", items: [item], tool: 9 } }
      : { kind: "ready", bags: [{ materialType: "Steel", units: 10, workmanship: 7.25 }], tool: 9 });
  };
  valid("ApiPreviewResponse", await s.handle({ kind: "preview", preview }));
  await assert.rejects(s.handle({ kind: "command", command: preview }), /appraisal/);
  assert.deepEqual(calls, [[undefined, item, false], [undefined, item, true]]);
  assert.equal(events.at(-1).outcome.kind, "changed");
  valid("ApiEvent", events.at(-1));
});

test("use and spell completion track the session target and the server result", async t => {
  const events = [];
  const { s, item, me } = setup(f => events.push(f.event));
  t.after(() => s.close());
  const send = command => s.handle({ kind: "command", command, wait: { until: "settled", timeoutMs: 100 } });
  const cast = send({ kind: "cast-spell", spellId: 1, aim: { kind: "normal" } });
  assert.equal(s.spellCastTarget, me);
  assert.equal(s.busy.operation, "spell-cast");
  s.onEvent({ kind: K.USE_FAILED, text: "Too busy" });
  const answer = await cast;
  valid("CommandOutcome", answer.outcome);
  assert.equal(answer.outcome.succeeded, false);
  assert.equal(s.spellCastTarget, null);
  s.h.useObject = () => {};
  const use = send({ kind: "use-item", source: item });
  s.onEvent({ kind: K.USE_DONE });
  valid("CommandOutcome", (await use).outcome);
  for (const event of events) valid("ApiEvent", event);
});

test("auto merge waits for both stack changes, equipment waits for removal and pause cancels", async t => {
  const events = [];
  const { s, calls, me } = setup(f => events.push(f.event));
  t.after(() => s.close());
  const make = (guid, stackSize) => ({ guid, name: "Gem", wcid: 12, containerId: me, stackSize,
    maxStackSize: 10, validLocations: 0xc0000, equipMask: 0 });
  let rows = [make(1, 7), make(2, 1), make(3, 2)];
  s.host.TryGetPlayerInventory = () => rows;
  for (const name of ["mergeStacks", "wieldFromPack", "unwieldToPack"]) s.h[name] = (...args) => calls.push(args);
  const send = command => s.handle({ kind: "command", command, wait: { until: "settled", timeoutMs: 500 } });
  const pending = send({ kind: "auto-merge-container", container: me });
  assert.deepEqual(calls, [[2, 1, 1]]);
  rows.splice(1, 1);
  s.tick(200);
  assert.equal(calls.length, 1);
  rows[0].stackSize++;
  s.tick(400);
  assert.deepEqual(calls.at(-1), [3, 1, 2]);
  rows.pop();
  rows[0].stackSize = 10;
  s.tick(600);
  const outcome = (await pending).outcome;
  valid("CommandOutcome", outcome);
  assert.equal(outcome.slotsFreed, 2);
  rows[0].equipMask = 0x40000;
  rows.push(make(4, 1));
  const equip = send({ kind: "apply-equipment-set", bindings: [{ equipMask: 0x40000, item: 4 }] });
  assert.deepEqual(calls.at(-1), [1]);
  rows[0].equipMask = 0;
  s.tick(800);
  assert.deepEqual(calls.at(-1), [4, 0x40000]);
  rows[1].equipMask = 0x40000;
  s.tick(1000);
  assert.equal((await equip).outcome.satisfied, 1);
  const next = send({ kind: "inventory", item: 1, target: { kind: "equip-preferred" } });
  assert.deepEqual(calls.at(-1), [1, 0x80000]);
  s.pause(true);
  assert.match((await next).outcome.error, /paused/);
  for (const event of events) valid("ApiEvent", event);
});

function flatScene(s) {
  s.h.sweepSphereAgainstStatics = s.h.sweepSphereAgainstBuildingMesh = s.h.sweepSphereAgainstCellMesh = () => null;
  s.h.terrainHeightAt = () => 8;
  s.h.liveJumpProfile = () => [6, 7, .5];
  s.h.getRenderSet = () => [];
  s.h.cells = () => "[]";
}

test("resident outdoor path avoids a hazard and reports missing ground and jump obstructions", async t => {
  const frames = [];
  const { s, calls, pose } = setup(f => frames.push(f));
  t.after(() => s.close());
  flatScene(s);
  const preview = async p => {
    const answer = await s.handle({ kind: "preview", preview: p });
    valid("ApiPreviewResponse", answer);
    return answer;
  };
  const at = x => ({ landblockId: pose.landblockId, coords: { x, y: pose.y, z: pose.z } });
  const path = await preview({ kind: "outdoor-path", to: at(16), avoidPositions: [{ position: at(10), radius: 1 }] });
  assert(path.reachable && path.reachedGoal && path.totalDistance > 12);
  const surfaces = await preview({ kind: "walkable-surfaces", radius: 5, limit: 2, checkJumpReachable: true });
  assert.equal(surfaces.surfaces.length, 2);
  assert(surfaces.truncated);
  const command = { kind: "jump-to", target: at(7) };
  const flight = await preview({ ...command, includeTrajectory: true });
  assert(flight.reachable && flight.trajectory.length > 2);
  assert.deepEqual(flight.trajectory.at(-1), command.target);
  s.h.sweepSphereAgainstStatics = () => ({ t: .5 });
  assert.equal((await preview(command)).reason, "blocked");
  flatScene(s);
  s.h.canJumpNow = () => true;
  s.h.liveJumpTo = (...args) => calls.push(args);
  const jump = s.handle({ kind: "command", command, wait: { until: "settled", timeoutMs: 200 } });
  pose.isOnGround = false;
  s.tick();
  pose.x = 7;
  pose.isOnGround = true;
  s.tick();
  const { outcome } = await jump;
  valid("CommandOutcome", outcome);
  assert(outcome.matchedTarget);
  assert.equal(calls.length, 1);
  for (const f of frames) valid("ApiEvent", f.event);
  s.h.terrainHeightAt = () => undefined;
  assert.equal((await preview({ kind: "outdoor-path", to: at(8) })).failureReason, "start-unwalkable");
});

test("world cells normalize landblock coordinates, classify openings and honor cell exclusions", async t => {
  const { s, pose } = setup();
  t.after(() => s.close());
  flatScene(s);
  const a = 0x80800100, b = a + 1;
  pose.landblockId = a;
  const v = (x, y, z = 8) => ({ x, y, z });
  function room(cellId, other, x) {
    const corners = [v(x,4),v(x+4,4),v(x+4,8),v(x,8)];
    return { cellId, origin: v(x+2,6), visibleCells: [other], seenOutside: false,
      portals: [{ other, vertices: [v(6,5),v(6,7),v(6,7,11),v(6,5,11)] }],
      floors: [corners.slice(0,3), [corners[0], corners[2], corners[3]]] };
  }
  s.h.cells = () => JSON.stringify([room(a,b,2), room(b,a,6)]);
  const { indoorWalkLengths } = await import("../rynth/indoor_walk.js");
  const walk = indoorWalkLengths(s.host, { ...pose, objCellId: a });
  const offset = 128 * 192;
  assert.equal(walk({ wx: offset + 5, wy: offset + 6, z: 8 }), 1);
  assert.equal(walk({ wx: offset + 8, wy: offset + 6, z: 8 }), 4);
  assert.equal(walk({ wx: offset + 8, wy: offset + 6, z: 22 }), null);
  const graph = await s.handle({ kind: "query", query: { kind: "world-cells" } });
  valid("WorldCellsView", graph);
  assert.equal(graph.cells[0].portals[0].traversal, "walk");
  assert.equal(graph.currentCellId, a);
  const preview = { kind: "indoor-path", to: { landblockId: b, coords: v(8,6) } };
  const result = await s.handle({ kind: "preview", preview });
  valid("ApiPreviewResponse", result);
  assert(result.reachable);
  assert.deepEqual(result.visitedCellIds, [a,b]);
  assert(!(await s.handle({ kind: "preview", preview: { ...preview, avoidCellIds: [b] } })).reachable);
});

test("selection requires an opted-in roster, rejects pending deletes and settles at world entry", async t => {
  const frames = [];
  const { s: example, me } = setup();
  const { h, ui } = example;
  example.close();
  let ready = false, selected;
  h.playerGuid = () => ready ? me : 0;
  h.isPlayerReady = () => ready;
  h.maxCharacterSlots = () => 10;
  assert.throws(() => new LiveSession(h, ui), { code: "not_in_world" });
  ui.selectCharacter = id => { selected = id; return true; };
  const s = new LiveSession(h, ui, f => frames.push(f), () => s.close());
  t.after(() => s.close());
  const info = () => s.handle({ kind: "query", query: { kind: "info" } });
  const choose = guid => s.handle({ kind: "command", command: { kind: "select-character", guid },
    wait: { until: "settled", timeoutMs: 200 } });
  valid("ApiInfo", await info());
  assert.equal((await info()).lifecycleDetail.maxSlots, 10);
  await assert.rejects(choose(me+1), /unavailable/);
  await assert.rejects(s.handle({ kind: "query", query: { kind: "self-state" } }), { code: "not_in_world" });
  const result = choose(me);
  assert.equal(selected, me);
  assert.equal((await info()).lifecycle, "entering-world");
  ready = true;
  ui.entryReady = false;
  s.tick();
  assert.equal((await info()).lifecycle, "entering-world");
  ui.entryReady = true;
  s.tick();
  const { outcome } = await result;
  valid("CommandOutcome", outcome);
  assert.equal(outcome.lifecycle, "in-world");
  await assert.rejects(choose(me), /character screen/);
  for (const f of frames) valid("ApiEvent", f.event);
});

test("keyed scene markers follow entities, expire, and dispose on disconnect", async t => {
  const T = await import("three");
  const { Markers } = await import("../live-api/hud.js");
  const controller = new AbortController(), parent = new T.Group();
  const { s, npc } = setup();
  t.after(() => s.close());
  s.ui.markers = new Markers(controller.signal, () => parent, async () => T);
  const ring = { id: "1", namespace: "a", ttlMs: 1, geometry: { shape: "ring", position: s.position(), spin: true } };
  const entity = { id: "1", namespace: "b", geometry: { shape: "entity", guid: npc } };
  const send = command => s.handle({ kind: "command", command });
  await send({ kind: "hud-upsert-markers", markers: [ring, entity] });
  assert.equal(parent.children.length, 2);
  assert(parent.children[1].visible);
  const old = parent.children[0];
  let disposed = false;
  old.children[0].geometry.addEventListener("dispose", () => { disposed = true; });
  await send({ kind: "hud-upsert-markers", markers: [ring] });
  assert(disposed);
  await send({ kind: "hud-clear-markers", namespace: "b" });
  assert.equal(parent.children.length, 1);
  s.tick(performance.now()+1500);
  assert.equal(parent.children.length, 0);
  await send({ kind: "hud-upsert-markers", markers: [ring] });
  controller.abort();
  assert.equal(parent.children.length, 0);
});

test("component fill respects existing orders, category, finite supply and budget", async () => {
  const { fillDraft } = await import("../plugins/component_restock.js");
  const vendor = { vendorGuid: 1, sellMultiplier: 1 };
  const spec = { vendor, items: [{ itemGuid: 4, wcid: 5, stackSize: 1, value: 20, supply: 6 }],
    components: [{ wcid: 5, name: "Test", category: "herb" }, { wcid: 7, name: "Other", category: "powder" }],
    targets: [[5, 10], [7, 20]], inventory: [{ guid: 17, wcid: 5, stackSize: 2 }], category: "herb",
    buys: [{ item: 4, amount: 2 }], sells: [] };
  const limited = fillDraft({ ...spec, budget: 85 });
  valid("VendorFillView", limited);
  assert(limited.budgetReached);
  assert.deepEqual(limited.shortfalls, [{ name: "Test", quantity: 4 }]);
  assert.equal(limited.draft.buys[0].amount, 4);
  assert.equal(fillDraft(spec).draft.buys[0].amount, 6);
});

test("entity detail and appraisal share inspection data and respect failed or facts-only replies", async t => {
  const frames = [];
  const { s, item } = setup(frame => frames.push(frame));
  t.after(() => s.close());
  const inspection = { guid: item, name: "Gem", kind: "item", details: { status: { retained: true } } };
  const weaponProfile = { damage: 8, damageMod: 1, damageType: 1, damageTypes: ["slash"], damageVariance: .2,
    weaponTime: 10, weaponLength: 1, weaponSkill: 1, maxVelocity: 2, maxVelocityEstimated: 5, weaponOffense: 1 };
  s.h.liveInspection = (guid, props) => JSON.stringify({ inspection, weaponProfile, spellBook: [5],
    properties: props ? { ints: { Value: 6 } } : undefined });
  s.h.objectPhysicsState = () => 16;
  const detail = await s.handle({ kind: "query", query: { kind: "entity-detail", guid: item, includeProperties: true } });
  valid("EntityDetail", detail);
  assert.equal(detail.properties.ints.Value, 6);
  assert.deepEqual(detail.weaponProfile, weaponProfile);
  assert.equal(detail.facts.blocksMovement, true);
  assert.equal(detail.bodyPosition, null);
  const appraise = async (factsOnly = false) => {
    const pending = s.handle({ kind: "command", command: { kind: "request-appraisal", guid: item, factsOnly },
      wait: { until: "settled", timeoutMs: 600 } });
    s.onEvent({ kind: K.OBJECT_APPRAISED, u32: item });
    const event = frames.at(-1).event;
    valid("ApiEvent", event);
    const { outcome } = await pending;
    valid("CommandOutcome", outcome);
    assert.equal(event.status, outcome.status);
    return outcome;
  };
  const ready = await appraise();
  assert.deepEqual(ready.inspection, inspection);
  assert.equal(ready.status, "ready");
  assert.equal((await appraise(true)).status, "facts-only");
  s.host.TryGetObjectAppraisal = () => ({ identifySuccess: false });
  assert.equal((await appraise()).status, "rejected");
});
