import { createWarehouseRouter } from "../scene3d/vehicle/warehouse_routes.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWarehouseManager } from "../scene3d/vehicle/warehouse_manager.js";
import { createRouteClient, WAIT_FOR_ROUTE } from "../scene3d/vehicle/warehouse_route_client.js";
import { planDeparture } from "../scene3d/vehicle/warehouse_route_worker.js";
import { NE_FLATLAND_SITE } from "../scene3d/vehicle/warehouse_specs.js";

const [ox, oy] = NE_FLATLAND_SITE.origin;

function delayed() {
  const requests = [];
  return {
    requests,
    postMessage(data) { requests.push(structuredClone(data)); },
    answer(i = 0, result = null) {
      const { id, request } = requests[i];
      this.onmessage({ data: { id, ...(result ?? { path: planDeparture(request) }) } });
    },
    terminate() { this.stopped = true; },
  };
}

// The same loaded turntable departure as case 43 of the manager suite.
function departure(worker) {
  const containers = new Map();
  for (const [guid, kind, x, y] of [[38145,11,-40,32.5],[38146,12,-24,32.5],[38147,10,-8,29.43]]) {
    containers.set(guid, { guid, kind, wcid: 4000010 + kind, heading: 0, rawPos: [ox + x, oy + y, 0],
      currentDoorProgress: 1, slots: [] });
  }
  const mgr = createWarehouseManager({ containers, createRouteWorker: worker ? () => worker : null });
  mgr.buildHub();
  const agf = mgr.spawnAgf("loaded", { pos: [ox - 46, oy - 15.270, 0], heading: Math.PI / 2, carriedWcid: 4000012 });
  const result = agf.enqueue({ type: "driveTo", waypoints: [[ox - 24, oy + 25.784]] });
  const pose = () => [agf.x, agf.y, agf.heading, agf.carriedWcid, agf.forkHeightM];
  return { mgr, agf, result, pose, containers };
}

test("while the driver waits it stays parked, then follows the synchronous route on every tick", async () => {
  const worker = delayed(), asyncRun = departure(worker), syncRun = departure();
  const { mgr, agf, pose } = asyncRun;
  try {
    const initial = pose();
    for (let i = 0; i < 15; i++) mgr.tick(1 / 60);
    assert.deepEqual(pose(), initial);
    assert.equal(agf.statusMode, "planning");
    assert.equal(worker.requests.length, 1);
    assert.equal(mgr.stats.routePlanning.pending, 1);
    worker.answer();
    assert.deepEqual(pose(), initial);
    for (let i = 0; i < 14000 && (agf.queueLength || syncRun.agf.queueLength); i++) {
      mgr.tick(1 / 60);
      syncRun.mgr.tick(1 / 60);
      assert.deepEqual(pose(), syncRun.pose(), "pose at tick " + i);
      assert.equal(agf.statusMode, syncRun.agf.statusMode);
    }
    assert.equal(mgr.stats.routePlanning.accepted, 1);
    assert.equal(agf.queueLength, 0);
    await Promise.all([asyncRun.result, syncRun.result]);
  } finally {
    mgr.dispose();
    syncRun.mgr.dispose();
  }
  assert.equal(worker.stopped, true);
});

test("clearing the yard rejects the queued task and ignores late replies", async () => {
  const worker = delayed(), { mgr, result, pose } = departure(worker);
  const initial = pose();
  mgr.tick();
  mgr.clearHub();
  await assert.rejects(result, /removed|stopped/);
  worker.answer(0, { path: [{ x: 999, y: 999 }] });
  mgr.tick();
  assert.deepEqual(pose(), initial);
  assert.equal(mgr.stats.routePlanning.pending, 0);
  assert.equal(worker.stopped, true);
  mgr.dispose();
});

test("a moved container invalidates a completed search before the forklift moves", async () => {
  const worker = delayed(), { mgr, result, containers, pose } = departure(worker);
  const ref = departure();
  try {
    mgr.tick();
    for (const run of [{ containers }, ref]) run.containers.get(38147).heading += 0.01;
    worker.answer(0, { error: "this route is stale" });
    const parked = pose();
    for (let i = 0; i < 5; i++) {
      mgr.tick(1 / 60);
      assert.deepEqual(pose(), parked);
    }
    assert.equal(mgr.stats.routePlanning.pending, 1);
    assert.equal(worker.requests.length, 2);
    assert.notDeepEqual(worker.requests[0].request.obstacles, worker.requests[1].request.obstacles);
    worker.answer(1);
    for (let i = 0; i < 40; i++) {
      mgr.tick(1 / 60);
      ref.mgr.tick(1 / 60);
      assert.deepEqual(pose(), ref.pose());
    }
    assert.equal(mgr.stats.routePlanning.stale, 1);
    assert.equal(mgr.stats.routePlanning.accepted, 1);
    assert.equal(worker.requests.length, 2);
  } finally {
    mgr.dispose();
    ref.mgr.dispose();
    await Promise.allSettled([result, ref.result]);
  }
});

test("continuous container movement cannot strand a parked forklift", async () => {
  const worker = delayed(), actual = departure(worker), ref = departure();
  const parked = actual.pose();
  try {
    actual.mgr.tick();
    for (let i = 0; i < 3; i++) {
      assert.equal(worker.requests.length, i + 1);
      assert.deepEqual(actual.pose(), parked);
      for (const run of [actual, ref]) run.containers.get(38147).heading += 0.01;
      worker.answer(i, { error: "obsolete" });
      actual.mgr.tick(1 / 60);
    }
    // The last tick must start on the current yard, like a local departure.
    ref.mgr.tick(1 / 60);
    for (let i = 0; i < 64; i++) {
      actual.mgr.tick(1 / 60);
      ref.mgr.tick(1 / 60);
      assert.deepEqual(actual.pose(), ref.pose());
    }
    assert.notDeepEqual(actual.pose(), parked);
    const stats = actual.mgr.stats.routePlanning;
    assert.equal(stats.stale, 3);
    assert.equal(stats.busyFallbacks, 1);
    assert.equal(stats.pending, 0);
    assert.equal(stats.failures, 0);
    assert.equal(worker.stopped, undefined);
  } finally {
    actual.mgr.dispose();
    ref.mgr.dispose();
    await Promise.allSettled([actual.result, ref.result]);
  }
});

test("retry limits belong to individual trucks sharing a result", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  let obstacles = [];
  const take = id => client.take(id, obstacles, () => ({ to: 1 }));
  for (let i = 0; i < 3; i++) {
    assert.equal(take(1), WAIT_FOR_ROUTE);
    if (i === 2) assert.equal(take(2), WAIT_FOR_ROUTE);
    worker.answer(i, { path: [{ x: 99 }] });
    obstacles = [];
  }
  assert.equal(take(1), null);
  assert.equal(take(2), WAIT_FOR_ROUTE);
  worker.answer(3, { path: [{ x: 1 }] });
  assert.deepEqual(take(2), [{ x: 1 }]);
  assert.equal(client.stats().shared, 1);
  assert.equal(client.stats().busyFallbacks, 1);
  assert.equal(client.stats().pending, 0);
  client.reset();
});

test("mutable layout, pose, load or destination changes invalidate completed routes", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], item = {};
  const state = {
    layout: { graph: { nodes: [{ x: 0 }] } },
    from: [1, 2], to: [3, 4], options: { loaded: false },
  };
  const take = () => client.take(item, obstacles, () => state);
  for (const edit of [
    () => state.layout.graph.nodes[0].x++,
    () => state.from[0]++,
    () => state.to[1]++,
    () => { state.options.loaded = true; },
  ]) {
    assert.equal(take(), WAIT_FOR_ROUTE);
    edit();
    worker.answer(worker.requests.length - 1, { path: [{ x: 3, y: 4 }] });
    assert.equal(take(), WAIT_FOR_ROUTE);
    assert.deepEqual(worker.requests.at(-1).request, { ...state, obstacles });
    worker.answer(worker.requests.length - 1, { path: [{ x: 13, y: 7 }] });
    assert.deepEqual(take(), [{ x: 13, y: 7 }]);
    // The next independent task starts without a cached departure.
    client.reset();
  }
  assert.equal(worker.requests.length, 8);
  assert.equal(client.stats().stale, 4);
  client.reset();
});

test("a reply belongs to its queue item even if a different truck cancels first", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], take = i => client.take(i, obstacles, () => ({ i }));
  for (const i of [1, 2, 3]) assert.equal(take(i), WAIT_FOR_ROUTE);
  client.cancel(1);
  worker.answer(0, { path: [{ x: 99 }] });
  assert.equal(take(3), WAIT_FOR_ROUTE);
  assert.equal(take(2), WAIT_FOR_ROUTE);
  worker.answer(0, { error: "late duplicate" });
  worker.onmessage({ data: { id: 999, path: [{ x: 77 }] } });
  assert.equal(take(2), WAIT_FOR_ROUTE);
  assert.equal(take(3), WAIT_FOR_ROUTE);
  assert.equal(worker.requests.length, 2);
  worker.answer(1, { path: [{ x: 42 }] });
  assert.equal(take(3), WAIT_FOR_ROUTE);
  worker.answer(2, { error: "unreachable" });
  assert.throws(() => take(3), /unreachable/);
  assert.deepEqual(take(2), [{ x: 42 }]);
  assert.equal(client.stats().pending, 0);
  assert.equal(client.stats().cancelled, 1);
  assert.equal(client.stats().accepted, 1);
  client.reset();
});

test("worker startup, clone and asynchronous errors permanently select the local planner", () => {
  for (const mode of ["startup", "clone", "onerror", "onmessageerror"]) {
    const worker = delayed();
    const client = createRouteClient(() => {
      if (mode === "startup") throw new Error("disabled");
      return worker;
    });
    const item = {}, obstacles = [];
    const take = () => client.take(item, obstacles, () => mode === "clone" ? { f() {} } : {});
    if (mode.startsWith("on")) {
      assert.equal(take(), WAIT_FOR_ROUTE);
      worker[mode]();
      worker.answer(0, { path: [{ x: 42 }] });
    }
    assert.equal(take(), null);
    assert.equal(take(), null);
    if (mode !== "startup") assert.equal(worker.stopped, true);
    assert.equal(client.stats().pending, 0);
    assert.equal(client.stats().failures, 1);
    client.reset();
  }
});

test("reuse copies the original path only for an exact departure in the same yard", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  let obstacles = [];
  const state = { from: [0, 1], to: [10, 1], options: { loaded: true, heading: 0 } };
  const take = item => client.take(item, obstacles, () => state);
  assert.equal(take(1), WAIT_FOR_ROUTE);
  worker.answer(0, { path: [{ x: 4, y: 1 }, { x: 10, y: 1 }] });
  take(1).pop();
  take(2)[0].x = 500;
  assert.deepEqual(take(3), [{ x: 4, y: 1 }, { x: 10, y: 1 }]);
  assert.equal(client.stats().reused, 2);
  assert.equal(worker.requests.length, 1);
  state.options.loaded = false;
  assert.equal(take(4), WAIT_FOR_ROUTE);
  state.options.loaded = true;
  state.from[0] = 0.00001;
  assert.equal(take(5), WAIT_FOR_ROUTE);
  state.from[0] = 0;
  state.options.heading = 0.001;
  assert.equal(take(6), WAIT_FOR_ROUTE);
  state.options.heading = 0;
  obstacles = [{ kind: "stand" }];
  assert.equal(take(7), WAIT_FOR_ROUTE);
  assert.equal(client.stats().reused, 2);
  assert.equal(client.stats().pending, 4);
  client.reset();
  assert.equal(client.stats().pending, 0);
});

test("an unreachable speed-limited waypoint cannot pass an arrival check", () => {
  const motion = createWarehouseRouter({});
  const pose = { x: 0, y: 0, heading: 0 };
  const path = [{ x: 0, y: 42, speedLimit: 0.65 }, { x: 0, y: 45 }];
  function clear(options) {
    return motion.isAgfArcClear(pose, path, [], .62, Infinity,
      { maxSteps: 2200, requireArrival: true, ...options });
  }
  assert.equal(clear(), false);
  assert.equal(clear({ requireArrival: false }), true, "a partial sweep only needs clear space");
  const info = {};
  assert.equal(clear({ _failInfo: info }), false);
  assert.equal(info.step, 2200);
  assert.equal(info.wpIdx, 0);
  assert.ok(info.y > 22 && info.y < 24, "diagnostics keep the final simulated position");
});

test("arrival bounds respect large pass-through tolerances, incoming speed and custom runs", () => {
  const motion = createWarehouseRouter({});
  const pose = { x: 0, y: 0, heading: 0 };
  const passes = [
    [{ x: 0, y: 4, speedLimit: 0.02, skipTol: 6 }, { x: 0, y: .4 }],
    [{ x: 0, y: -.1, reverse: true, speedLimit: 0.2 }],
    [{ x: 0, y: 1.8, speedLimit: 1.15 }, { x: 0, y: 1.9, speedLimit: 0.6 }],
  ];
  for (const wps of passes) {
    const args = [pose, wps, [], .62, Infinity];
    for (const speedScales of [[1], [.6], [1, .4]]) {
      const options = { maxSteps: 420, requireArrival: true, initSpeed: 0.12, speedScales };
      const expected = motion.isAgfArcClear(...args, { ...options, _failInfo: {} });
      assert.equal(expected, true);
      assert.equal(motion.isAgfArcClear(...args, options), expected);
    }
  }
});

test("identical departures can share work while preserving cancellation and independent paths", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], take = (item, x = 1) => client.take(item, obstacles, () => ({ from: [x, 2] }));
  for (const id of [1, 2, 3]) assert.equal(take(id), WAIT_FOR_ROUTE);
  assert.equal(take(4, 1.00001), WAIT_FOR_ROUTE);
  assert.equal(worker.requests.length, 1);
  client.cancel(1);
  worker.answer(0, { path: [{ x: 1, y: 2 }] });
  const a = take(2), b = take(3);
  a[0].x = -1;
  assert.deepEqual(b, [{ x: 1, y: 2 }]);
  assert.equal(client.stats().pending, 1);
  assert.equal(client.stats().shared, 2);
  assert.equal(take(4, 1.00001), WAIT_FOR_ROUTE);
  assert.equal(worker.requests.length, 2);
  worker.answer(1, { error: "no route" });
  assert.throws(() => take(4, 1.00001), /no route/);
  assert.equal(client.stats().pending, 0);
  client.reset();
});

test("a stale shared reply can be replaced while the other truck uses the original", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], take = (id, to) => client.take(id, obstacles, () => ({ to }));
  assert.equal(take(1, 10), WAIT_FOR_ROUTE);
  assert.equal(take(2, 10), WAIT_FOR_ROUTE);
  worker.answer(0, { path: [{ x: 10 }] });
  assert.equal(take(1, 20), WAIT_FOR_ROUTE);
  assert.deepEqual(take(2, 10), [{ x: 10 }]);
  worker.answer(1, { path: [{ x: 20 }] });
  assert.deepEqual(take(1, 20), [{ x: 20 }]);
  assert.equal(client.stats().stale, 1);
  assert.equal(client.stats().shared, 1);
  client.reset();
});

test("each search gets its own timeout and a stalled worker still releases the queue", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], take = i => client.take(i, obstacles, () => ({ i }));
  let now = 0;
  const prior = Object.getOwnPropertyDescriptor(performance, "now");
  Object.defineProperty(performance, "now", { value: () => now, configurable: true });
  try {
    for (const id of [1, 2, 3]) assert.equal(take(id), WAIT_FOR_ROUTE);
    now = 25000;
    worker.answer(0, { path: [{ x: 1 }] });
    now = 39800;
    assert.equal(take(2), WAIT_FOR_ROUTE);
    worker.answer(1, { path: [{ x: 2 }] });
    assert.deepEqual(take(2), [{ x: 2 }]);
    now = 68100;
    assert.equal(take(3), WAIT_FOR_ROUTE);
    now = 69801;
    assert.equal(take(3), WAIT_FOR_ROUTE);
    now = 98100;
    assert.equal(take(3), null);
    assert.equal(worker.stopped, true);
    assert.equal(client.stats().failures, 1);
  } finally {
    if (prior) Object.defineProperty(performance, "now", prior);
    else delete performance.now;
    client.reset();
  }
});

test("queued departures see the latest container, pose and goal without spending a retry", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  let obstacles = [{ x: 2 }], pose = [1, 1], goal = [12, 14], copies = 0;
  const take = i => client.take(i, obstacles, () => {
    copies++;
    return { i, from: pose, to: goal };
  });
  for (let i = 1; i <= 4; i++) assert.equal(take(i), WAIT_FOR_ROUTE);
  assert.equal(worker.requests.length, 1);
  client.cancel(2);
  for (let i = 0; i < 20; i++) {
    obstacles = [{ x: i }];
    pose[0] = i;
    goal = [4, i + 3];
    for (const j of [4, 3, 1]) assert.equal(take(j), WAIT_FOR_ROUTE);
  }
  assert.equal(copies, 4);
  // A stale first result goes behind the other trucks. Taking the
  // last truck first on a new tick cannot jump the queue either.
  worker.answer(0, { path: [{ x: 999 }] });
  assert.equal(take(1), WAIT_FOR_ROUTE);
  assert.equal(take(4), WAIT_FOR_ROUTE);
  assert.equal(take(3), WAIT_FOR_ROUTE);
  assert.equal(worker.requests.length, 2);
  assert.deepEqual(worker.requests[1].request, { i: 3, obstacles, from: [19, 1], to: [4, 22] });
  worker.answer(1, { path: [{ x: 30 }] });
  assert.equal(take(4), WAIT_FOR_ROUTE);
  assert.deepEqual(take(3), [{ x: 30 }]);
  worker.answer(2, { path: [{ x: 40 }] });
  assert.deepEqual(take(4), [{ x: 40 }]);
  assert.equal(take(1), WAIT_FOR_ROUTE);
  worker.answer(3, { path: [{ x: 10 }] });
  assert.deepEqual(take(1), [{ x: 10 }]);
  assert.deepEqual(worker.requests.map(r => r.request.i), [1, 3, 4, 1]);
  const stats = client.stats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.queued, 0);
  assert.equal(stats.accepted, 3);
  assert.equal(stats.stale, 1);
  assert.equal(stats.cancelled, 1);
  assert.equal(stats.busyFallbacks, 0);
  client.reset();
});

test("an identical pair in the queue can still share work without sharing its waypoints", () => {
  const worker = delayed(), client = createRouteClient(() => worker);
  const obstacles = [], take = i => client.take(i, obstacles, () => ({ lane: i === 1 ? 0 : 1 }));
  for (const i of [1, 2, 3]) assert.equal(take(i), WAIT_FOR_ROUTE);
  worker.answer(0, { path: [{ x: 1 }] });
  assert.equal(take(2), WAIT_FOR_ROUTE);
  assert.equal(take(3), WAIT_FOR_ROUTE);
  worker.answer(1, { path: [{ x: 2 }] });
  assert.equal(take(3), WAIT_FOR_ROUTE);
  take(2)[0].x = 8;
  assert.deepEqual(take(3), [{ x: 2 }]);
  assert.deepEqual(take(1), [{ x: 1 }]);
  assert.equal(worker.requests.length, 2);
  assert.equal(client.stats().shared, 1);
  assert.equal(client.stats().pending, 0);
  client.reset();
});
