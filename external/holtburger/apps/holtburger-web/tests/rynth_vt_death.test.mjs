import { test } from "node:test";
import assert from "node:assert/strict";
import { DeathRecovery } from "../rynth/vt/death_recovery.js";

function setup(settings) {
  const events = [];
  const player = { objCellId: 0x12340100, x: 21, y: 26, z: 1 };
  const host = {
    TryGetPlayerPoseLive: () => ({ ...player }),
    TryGetPlayerInventory: () => [{ guid: 1, equipMask: 0x01000000 }],
    GetCurrentCombatMode: () => 8,
    TryGetKnownSpells: () => [48],
    CastUntargetedSafe: id => events.push(["cast", id]),
    UseObject: id => events.push(["use", id]),
  };
  const kernel = { running: true, holdForOperator: () => events.push("stop") };
  const bot = { kernel, host, goto: pos => { events.push(pos); return { ok: true }; } };
  const recovery = new DeathRecovery(bot, { getValue: k => settings[k] }, msg => events.push(msg));
  function respawn() {
    recovery.arm(0);
    recovery.portal(true, 50);
    recovery.portal(false, 100);
    recovery.tick(5099);
    assert.deepEqual(events, []);
    recovery.tick(5100);
  }
  return { recovery, player, kernel, host, events, respawn };
}

test("death actions are opt-in and never arm on a stopped or held bot", () => {
  const { recovery } = setup({});
  recovery.arm(0);
  assert.equal(recovery.active, false);
  const s = setup({ DeathRecallMode: 2 });
  s.kernel.running = false;
  s.recovery.arm(0);
  assert.equal(s.recovery.active, false);
  s.kernel.running = s.kernel.operatorHeld = true;
  s.recovery.arm(1);
  assert.equal(s.recovery.active, false);
});

test("spell retries, then portal entry stops firing and landing finishes before stop", () => {
  const { recovery, events, respawn } = setup({ DeathRecallMode: 1, StopMacroOnDeath: true });
  respawn();
  recovery.tick(9099);
  assert.deepEqual(events, [["cast", 48]]);
  recovery.tick(9100);
  recovery.portal(true, 9200);
  recovery.portal(false, 13500);
  recovery.tick(16499);
  assert.deepEqual(events, [["cast", 48], ["cast", 48]]);
  recovery.tick(16500);
  assert.equal(events.at(-1), "stop");
  assert.equal(recovery.active, false);
});

test("wand and mode come before a spell, with a landblock change counting as arrival", () => {
  const s = setup({ DeathRecallMode: 1, TravelBackToMyCorpse: true });
  const wand = { guid: 99, validLocations: 0x01000000 };
  s.host.TryGetPlayerInventory = () => [wand];
  s.host.WieldItem = (id, mask) => { wand.equipMask = mask; s.events.push(id); };
  let mode = 1;
  s.host.GetCurrentCombatMode = () => mode;
  s.host.ChangeCombatMode = m => { mode = m; s.events.push(m); };
  s.respawn();
  s.recovery.tick(6600);
  s.recovery.tick(7800);
  s.player.objCellId = 0x11110001;
  s.recovery.tick(7900);
  s.recovery.tick(10900);
  assert.deepEqual(s.events, [99, 8, ["cast", 48], { lb: 0x12340100, x: 21, y: 26, z: 1 }]);
});

test("item exact match wins, with five attempts at six second intervals", () => {
  const s = setup({ DeathRecallMode: 2, DeathRecallItem: "stone" });
  s.host.TryGetPlayerInventory = () => [{ name: "Magic Stone", guid: 9 }, { name: "Stone", guid: 8 }];
  s.respawn();
  for (let t = 5200; t <= 35100; t += 100) s.recovery.tick(t);
  assert.deepEqual(s.events.slice(0, -1), Array(5).fill(["use", 8]));
  assert.match(s.events.at(-1), /five attempts/);
  assert.equal(s.recovery.active, false);
});

test("no respawn never starts travel. A hold cancels a pending retry", () => {
  const s = setup({ DeathRecallMode: 1, TravelBackToMyCorpse: true });
  s.recovery.arm(0);
  s.recovery.tick(59999);
  assert.deepEqual(s.events, []);
  s.recovery.tick(60000);
  assert.match(s.events.pop(), /timed out/i);
  assert.equal(s.recovery.active, false);
  s.respawn();
  s.kernel.operatorHeld = true;
  s.recovery.tick(9100);
  assert.equal(s.recovery.active, false);
  assert.deepEqual(s.events, [["cast", 48]]);
});
