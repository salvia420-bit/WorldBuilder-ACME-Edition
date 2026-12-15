import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { initVehicles } from "../scene3d/vehicle/index.js";
import { PORT_ORIGIN, QUAY_SPECS, WAREHOUSE_DROP_PADS } from "../scene3d/vehicle/port_specs.js";
import { createShipDispatch } from "../scene3d/vehicle/ship_dispatch.js";
import { freightCamera } from "../scene3d/vehicle/ship_controls.js";
import { createShipCargoStore } from "../scene3d/vehicle/ship_kinematics.js";
import { driveVehiclesPromise, makePortTestRig } from "../harness/port_e2e/e2e_helpers.mjs";

function inventory() {
  const cargo = createShipCargoStore(), pads = new Map(), jobs = [];
  const term = {
    getLayout: () => ({ warehouseDropPads: WAREHOUSE_DROP_PADS }),
    warehouseBridge: { getPad: id => pads.get(id) ?? null },
    runScenario(name, opts) { jobs.push({ name, ...opts }); return { stopped: true }; },
  };
  const ship = { cargo };
  return { cargo, pads, jobs, term, freight: createShipDispatch(id => id === "A" ? ship : null, () => term) };
}

test("the bridge plans in pad order without disturbing deck, BIC serials or suspended lifts", async () => {
  const { cargo, pads, jobs, freight } = inventory();
  const low = cargo.load(2, 2, 82, { wcid: 4000021 }).entry;
  const high = cargo.load(2, 2, 84, { wcid: 4000022 }).entry;
  assert.ok(low && high);
  const v = cargo.revision;
  const plan = freight.preview("A", ["C2", "C1"]);
  assert.deepEqual(plan.moves.map(m => m.box), [high, low]);
  assert.equal(plan, freight.preview("A", ["C2", "C1"]), "reuse an unchanged deck search");
  assert.deepEqual(cargo.list(), [low, high]);
  assert.equal(cargo.revision, v);
  assert.equal(cargo.teuCount(), 4);
  assert.match(plan.text, /^C2\s+40HC/);
  assert.match(freight.preview("A", ["C3"]).blocked, /20 ft/);
  assert.equal(freight.preview("A", ["C1", "C1"]), null);
  assert.equal(freight.preview("A", ["C4"]), null);
  assert.equal(freight.preview("B", ["C1"]), null);
  const ready = freight.preview("A", ["C2", "C1"]);
  assert.equal(cargo.unload(2, 2, 84, high).ok, true);
  await assert.rejects(freight.start(ready), /changed/);
  assert.equal(jobs.length, 0);
  assert.match(freight.preview("A", ["C1"]).blocked, /accessible/);
  const copy = cargo.copyForPlanning();
  assert.equal(copy.load(2, 2, 84, { wcid: high.wcid }).ok, false, "lift has reserved this slot");
  assert.equal(copy.hasBic(high.bic), true);
  assert.equal(cargo.finishLift(high, true), true);
  assert.equal(freight.preview("A", ["C2"]).moves[0].box, high);
  pads.set("C2", high);
  assert.match(freight.preview("A", ["C2"]).blocked, /already aboard/i);
  cargo.clear();
  assert.match(freight.preview("A", ["C1"]).blocked, /empty/i);
  pads.set("C1", low);
  const outbound = freight.preview("A", ["C1", "C2"]);
  assert.equal(new Set(outbound.moves.map(m => m.brt)).size, 2);
  assert.equal(cargo.count(), 0);
  pads.set("C2", { ...high });
  await assert.rejects(freight.start(outbound), /changed/);
  assert.equal(jobs.length, 0);
});

const step = { dtMs: 1000 / 15, maxSteps: 18500 };

test("the next pad cannot use the last open deck slot twice", async () => {
  const { cargo, pads, jobs, freight } = inventory();
  const wcid = 4000021;
  let last;
  for (let slot; (slot = cargo.findFreeDeckSlot(wcid));) {
    const { bay, row, tier } = slot;
    last = cargo.load(bay, row, tier, { wcid }).entry;
    assert.ok(last);
  }
  pads.set("C1", { wcid, bic: "HLT U 500702-4" });
  pads.set("C2", { wcid, bic: "HLT U 500703-0" });
  assert.match(freight.preview("A", ["C1"]).blocked, /No free deck slot/);
  assert.ok(cargo.unload(last.bay, last.row, last.tier).ok);
  const rev = cargo.revision;
  const blocked = freight.preview("A", ["C1", "C2"]);
  assert.match(blocked.blocked, /C2 .*No free deck slot/);
  await assert.rejects(freight.start(blocked), /changed/);
  assert.equal(jobs.length, 0);
  assert.equal(cargo.revision, rev);
  assert.equal(freight.preview("A", ["C1"]).moves[0].brt, last.brt);
  pads.delete("C2");
  assert.match(freight.preview("A", ["C2", "C1"]).blocked, /one direction/);
});

function bridge(t) {
  const rig = makePortTestRig(THREE, initVehicles);
  t.after(() => rig.cleanup());
  const { ship, terminal } = rig.win.__port;
  rig.win.__port.buildPortAndWarehouse({ origin: PORT_ORIGIN, populateYard: true, populateDemoCargo: false });
  const vessel = ship.spawnShip("SECOND", { spawnAtBerth: "B2", moored: true, populateCargo: true });
  assert.ok(ship.board(vessel.id).ok);
  const walk = n => [n, ...n.children.flatMap(walk)];
  const group = walk(rig.doc.getElementById("hb-ship-osd")).find(n => n.className === "hb-ship-dispatch");
  const [c1, c2, c3] = group.children;
  const get = cls => group.children.find(n => n.className === cls);
  const click = btn => {
    assert.ok(!btn.disabled && btn.style.display !== "none");
    const result = btn.onclick();
    rig.tick();
    return result;
  };
  const pad = id => terminal.warehouseBridge.getPad(id);
  return { rig, ship, terminal, vessel, pad, click, c1, c2, c3, more: get("more"), action: get("action"),
    manifest: get("hb-ship-manifest"), stop: get("stop"), watch: get("watch"), notice: get("hb-ship-notice") };
}

test("bridge sends three imports in selection order, then exports the exact boxes at berth 2", async t => {
  const { rig, ship, terminal, vessel, click, c1, c2, c3, more, action, manifest, pad, notice, watch } = bridge(t);
  const list = s => s.cargo.list().map(e => e.bic).sort();
  const first = ship.get("MV-DERETH-1"), before = [list(first), list(vessel)];
  const tour = async loading => {
    click(c3);
    click(more);
    click(c2);
    click(c1);
    assert.equal(action.textContent, loading ? "Load 3 boxes" : "Unload 3 boxes");
    const preview = manifest.textContent.split("\n");
    assert.deepEqual(preview.map(line => line.slice(0, 2)), ["C3", "C2", "C1"]);
    const order = [];
    const eastDepartures = new Set(), returnTractors = new Set();
    const crane = [...terminal.sts.values()].find(c => c.berthId === "B2").state;
    const trip = click(action);
    click(watch);
    assert.equal(action.disabled, true);
    assert.equal(vessel.commandDepart().ok, false);
    await driveVehiclesPromise(rig, trip, {
      ...step, onStep() {
        const job = terminal.activeTransfer;
        if (job && order.at(-1) !== job.padId) order.push(job.padId);
        // Compare the subject and camera after the same game tick. A
        // promise can select the next truck between two rendered frames.
        if (job) {
          const [x, y, z] = freightCamera(terminal, vessel.id).pos;
          const eye = rig.camera.position;
          assert.ok(Math.hypot(eye.x - x, eye.y - z, eye.z + y) < 1e-5, job.label);
        }
        if (loading && job?.step <= 2) returnTractors.add(job.subjectId);
        if (!loading && job?.step === 3) {
          const truck = terminal.shuttles.get(job.subjectId).state;
          // The shortest path to A1 turns through the waterside sill.
          // Leave the portal before turning south down the east ramp.
          if (Math.abs(truck.x - crane.x) < 10 && truck.y > PORT_ORIGIN[1] - 36) {
            assert.ok(Math.abs(truck.y - crane.y) < 7, "stay between the crane rails");
          }
          if (truck.x > PORT_ORIGIN[0] + 164) eastDepartures.add(job.padId);
        }
      },
    });
    rig.tick();
    assert.deepEqual(order, ["C3", "C2", "C1"], notice.textContent);
    if (loading) assert.equal(returnTractors.size, 1, "reuse the empty chassis between picks");
    else assert.deepEqual([...eastDepartures], order);
    assert.equal(notice.textContent, "3 transfers complete");
    assert.equal(ship.getState().viewMode, "bridge");
    assert.equal(terminal.busy, false);
    assert.deepEqual(list(first), before[0]);
    for (const [i, id] of order.entries()) {
      if (loading) assert.equal(pad(id), null);
      else assert.ok(preview[i].endsWith(pad(id).bic));
    }
  };
  await tour(false);
  assert.equal(vessel.cargo.count(), before[1].length - 3);
  await tour(true);
  assert.deepEqual(list(vessel), before[1]);
  assert.ok([...terminal.shuttles.values()].every(tt => !tt.state.cargo && !tt.reservedForLift));
  assert.ok(vessel.unmoor().ok);
});

test("an empty chassis can switch berths without turning through the crane rails", async t => {
  const { rig, ship, terminal, vessel } = bridge(t);
  const first = ship.get("MV-DERETH-1");
  const lane = PORT_ORIGIN[1] + QUAY_SPECS.portalLaneLocalYs[1];
  const crossings = new Set();
  for (const [target, padId] of [[first, "C1"], [vessel, "C2"], [first, "C3"]]) {
    const opts = { shipId: target.id, padId };
    const unload = terminal.runScenario("port-import-to-warehouse", opts);
    const { value } = await driveVehiclesPromise(rig, unload, {
      ...step, onStep() {
        const job = terminal.activeTransfer;
        if (padId === "C1" || job?.step !== 1) return;
        const truck = terminal.shuttles.get(job.subjectId).state;
        assert.ok(Math.abs(truck.y - lane) < 0.3);
        assert.ok(Math.abs(Math.cos(truck.heading)) < 0.05, "stay parallel to the quay");
        if (Math.abs(truck.x - PORT_ORIGIN[0]) < 1 && truck.reversing) crossings.add(padId);
      },
    });
    assert.ok(value.ok);
    const load = terminal.runScenario("port-outbound-to-ship", opts);
    assert.equal((await driveVehiclesPromise(rig, load, step)).value.loadedBic, value.bic);
  }
  assert.deepEqual([...crossings], ["C2", "C3"]);
});

for (const reason of ["stop", "exit", "replacement"]) {
  test(`finish a lift and drop pending moves on ${reason}`, async t => {
    const { rig, ship, terminal, vessel, click, c2, more, action, pad, stop, notice } = bridge(t);
    const n = vessel.cargo.count();
    click(more);
    click(c2);
    const job = click(action);
    let triggered = false, replacement;
    await driveVehiclesPromise(rig, job, {
      ...step, onStep() {
        if (triggered || vessel.cargo.count() === n) return;
        triggered = true;
        assert.equal(terminal.activeTransfer.padId, "C1");
        if (reason === "stop") {
          assert.equal(stop.style.display, "block");
          stop.onclick();
        } else if (reason === "exit") ship.exit();
        else replacement = terminal.deliverToWarehousePad("C2", { wcid: 4000022, slots: [] });
      },
    });
    rig.tick();
    assert.ok(triggered && pad("C1"));
    assert.equal(terminal.busy, false);
    assert.equal(pad("C2"), replacement ?? null);
    assert.equal(vessel.cargo.count(), n - 1);
    if (reason === "stop") assert.match(notice.textContent, /Stopped after 1 of 2/);
    if (reason === "replacement") assert.match(notice.textContent, /C2 changed/);
  });
}
