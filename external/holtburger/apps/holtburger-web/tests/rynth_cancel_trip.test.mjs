// Stop moving also applies while a trip has no active leg. Exercise actual
// route state with delayed dependencies, without timers for the races.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RynthRouter } from "../rynth/router.js";
import { GlobalRouter } from "../rynth/global_router.js";
import { composeEgress, composeGoto } from "../rynth/goto_compose.js";

const target = { ns: 40.7391, ew: 47.2032 };
const leg = { lb: 0xa9b40019, x: 120, y: 20, z: 94 };
const plan = { ok: true, legs: [leg], coverage: "detour" };
const quiet = { log() {} };
function fixture(id = leg.lb) {
  const events = [];
  const host = {
    TryGetPlayerPose: () => ({ objCellId: id, x: 84, y: 7, z: 94 }),
    MoveToPosition: () => events.push("move"),
    StopCompletely: () => events.push("stop"),
  };
  return { host, events, router: new RynthRouter(host, quiet), planner: new GlobalRouter(host, quiet) };
}
function gate() {
  let notify, release;
  const entered = new Promise(resolve => { notify = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { entered, release, request: () => { notify(); return wait; } };
}

test("preview and replan preserve the walking option and reject unexpected portal legs", async t => {
  const { planner, host } = fixture();
  const to = Object.freeze({ ...target, noPortals: true });
  const avoid = [{ x: 23, y: 45, r: 6 }];
  const requests = [];
  let response = plan;
  t.mock.method(globalThis, "fetch", async (_url, req) => {
    requests.push(JSON.parse(req.body));
    return { ok: true, json: async () => response };
  });
  assert.deepEqual(await planner.preview(to), plan);
  assert.deepEqual(await planner.route(host.TryGetPlayerPose(), to, avoid), plan);
  for (const req of requests) {
    assert.equal(req.noPortals, true);
    assert.deepEqual(req.to, target);
  }
  assert.deepEqual(requests[1].avoid, avoid);
  for (const result of [{ ...plan, portalsUsed: 1 }, { ...plan, legs: [{ ...leg, portal: true }] }]) {
    response = result;
    const refused = await planner.preview(to);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /included a portal/);
  }
  assert.deepEqual(await planner.preview(target), response);
  assert.ok(!("noPortals" in requests.at(-1)));
});

test("a late plan cannot start movement, publish a plan or affect the next trip", async () => {
  const { router, planner, events } = fixture();
  const g = gate();
  planner.route = g.request;
  const old = router.cancelSignal;
  const result = planner.goto(router, target, { pollMs: 1, stallMs: 100 });
  await g.entered;
  router.cancel();
  g.release(plan);
  assert.equal((await result).state, "CANCELLED");
  assert.equal(planner.busy, false);
  assert.equal(planner.lastPlan, undefined);
  assert.deepEqual(events, ["stop"]);
  assert.ok(old.aborted && !router.cancelSignal.aborted);
  const started = gate();
  router.host.MoveToPosition = started.request;
  const next = planner.goto(router, target, { pollMs: 1, stallMs: 100 });
  await started.entered;
  assert.equal(router.status.state, "WALK");
  router.cancel();
  assert.equal((await next).state, "CANCELLED");
});

test("a stop aborts a pending HTTP body read even with no timeout", async t => {
  const { planner, router } = fixture();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  planner.requestTimeoutMs = 0;
  const g = gate();
  let requestSignal;
  globalThis.fetch = async (_, { signal }) => {
    requestSignal = signal;
    return { ok: true, json: g.request };
  };
  const result = planner.goto(router, target);
  await g.entered;
  router.cancel();
  assert.equal(requestSignal.aborted, true);
  g.release(plan);
  assert.equal((await result).state, "CANCELLED");
});

test("cancel during pose acquisition makes no request", async () => {
  const { planner, router, host } = fixture();
  host.TryGetPlayerPose = () => null;
  let plans = 0;
  planner.route = async () => { plans++; return plan; };
  const result = planner.goto(router, target, { poseTimeoutMs: 1000, pollMs: 1 });
  router.cancel();
  assert.equal((await result).state, "CANCELLED");
  assert.equal(plans, 0);
});

test("a late indoor graph cannot start an indoor leg or an egress retry", async () => {
  for (const exit of [false, true]) {
    const { host, router, events } = fixture(0xa9b40100);
    const g = gate();
    const deps = { host, router, buildGraph: g.request, walk() { events.push("walk"); return { ok: true }; } };
    const result = exit ? composeEgress(deps) : composeGoto(deps, { ...leg, lb: 0xa9b40101 });
    await g.entered;
    router.cancel();
    g.release(new Map());
    assert.equal((await result).state, "CANCELLED");
    assert.deepEqual(events, ["stop"]);
  }
});

test("stop during portal transit prevents a retry from the landing", async () => {
  const { host, router, events } = fixture();
  const touched = gate();
  host.NearbyGuids = () => [15];
  host.TryGetObjectPosition = host.TryGetPlayerPose;
  host.TryGetObjectIntProperty = () => 0x00010000;
  host.UseObject = () => { touched.request(); events.push("use"); return true; };
  const outdoorGoto = async () => {
    events.push("plan");
    return { ok: false, blockedLeg: leg };
  };
  const trip = composeGoto({ host, router, outdoorGoto }, target, { pollMs: 1, portalTeleportMs: 500 });
  await touched.entered;
  router.cancel();
  host.TryGetPlayerPose = () => ({ objCellId: 0xbab2001b, x: 84, y: 69, z: 86 });
  assert.equal((await trip).state, "CANCELLED");
  assert.deepEqual(events, ["plan", "use", "stop"]);
});

test("walking trips skirt known outdoor portals and recheck every segment", async t => {
  const { planner, host } = fixture();
  const from = host.TryGetPlayerPose();
  const at = (x, y = from.y) => ({ lb: leg.lb, x, y, z: from.z });
  const to = { ...at(118), noPortals: true };
  const objects = [
    { ...from, x: 98 }, // portal between two clear endpoints
    { ...from, x: 94, objCellId: (from.objCellId & 0xffff0000) | 0x102 }, // interior
    { ...from, x: 93 }, // held
    { ...from, x: 110, y: 43 }, // off the route
    { ...from, x: 117 }, // destination
  ];
  host.NearbyGuids = () => [1, 2, 3, 4, 5];
  host.TryGetObjectIntProperty = () => 0x10000;
  host.TryGetObjectOwnershipInfo = id => id === 3 ? { container: 5 } : {};
  host.TryGetObjectPosition = id => objects[id - 1];
  const attempts = [];
  let response = { ok: true, legs: [at(118)] };
  t.mock.method(globalThis, "fetch", async (_url, req) => {
    attempts.push(JSON.parse(req.body));
    return { ok: true, json: async () => response };
  });
  const blocked = await planner.preview(to);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /nearby portal/i);
  const x = 0xa9 * 192 + 98, y = 0xb4 * 192 + from.y;
  assert.deepEqual(attempts[0].avoid, [{ x, y, r: 2.3 }]);
  const pos = { ew: ((x + 20) / 24 - 1019.5) / 10, ns: (y / 24 - 1019.5) / 10 };
  const previous = Object.freeze([{ x: x + 14, y: y + 18, r: 6 }]);
  const middle = Object.freeze(at(98, from.y + 5));
  response = { ok: true, legs: [middle, at(118)] };
  const safe = await planner.route(from, { ...pos, noPortals: true }, previous);
  assert.deepEqual(attempts[1].avoid, [...previous, ...attempts[0].avoid]);
  assert.equal(safe.ok, true);
  assert.equal(safe.legs[0].arriveM, 1.5);
  assert.deepEqual(safe.legs[1], at(118));
  assert.equal(middle.arriveM, undefined);
  objects[0].x = 100;
  await planner.preview(to);
  assert.equal(attempts[2].avoid[0].x, x + 2, "scan again at the next preview");
  assert.equal(await planner.preview(pos), response);
  assert.ok(!("avoid" in attempts[3]), "normal travel may include the portal");
});
