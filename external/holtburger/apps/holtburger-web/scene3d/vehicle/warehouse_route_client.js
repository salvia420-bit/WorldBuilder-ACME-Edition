// A task waits on its existing spot in the queue. Never mutate a vehicle
// from a worker callback. The next simulation tick either consumes a fresh
// route or queues a replacement against the changed inputs. A busy yard
// can keep moving containers throughout the search. Bound the retries
// per truck so the local planner can still start that departure.
const MAX_ROUTE_RETRIES = 2;
export const WAIT_FOR_ROUTE = Symbol("waiting for warehouse route");

export function createRouteWorker() {
  return new Worker(new URL("./warehouse_route_worker.js", import.meta.url), {
    type: "module", name: "warehouse-routes",
  });
}

export function departureInputs(layout, racks, stands, liftTables, from, to, options) {
  return {
    layout: { origin: layout.origin, aisles: layout.aisles, graph: layout.graph },
    racks: Array.from(racks.values(), r => ({ worldBounds: r.worldBounds })),
    stands: Array.from(stands.values(), s => ({ zone: s.zone, agfApproachPos: s.agfApproachPos })),
    liftTables: Array.from(liftTables.values(), l => ({ agfApproachPos: l.agfApproachPos })),
    from, to, options,
  };
}

export function createRouteClient(factory) {
  const jobs = new Map();
  // The worker runs one search at a time. Leave later trucks in the
  // yard until it is their turn. A cancelled truck needs no search, and
  // a moved container belongs in the next truck's initial snapshot.
  const queue = new Set();
  let inFlight = null;
  // A yard often sends another truck from the same loading spot. Keep
  // only exact departures on the current obstacle snapshot. Neither a
  // nearby position nor a different fork load is interchangeable.
  const routes = new Map();
  let routeObstacles = null;
  let worker = null, serial = 0;
  const stats = { posted: 0, deferred: 0, shared: 0, busyFallbacks: 0, accepted: 0, reused: 0, stale: 0, failures: 0, cancelled: 0, lastMs: 0 };

  function reset() {
    if (worker) worker.terminate();
    worker = null;
    inFlight = null;
    queue.clear();
    jobs.clear();
    routes.clear();
    routeObstacles = null;
  }

  function disable() {
    stats.failures++;
    factory = null;
    reset();
  }

  function start() {
    const w = worker = factory();
    w.onmessage = ({ data }) => {
      if (worker !== w || !inFlight || inFlight.id !== data?.id) return;
      inFlight.result = data;
      inFlight = null;
    };
    w.onerror = w.onmessageerror = () => { if (worker === w) disable(); };
  }

  function cancel(item) {
    if (jobs.delete(item)) {
      queue.delete(item);
      stats.cancelled++;
      if (!jobs.size) reset();
    }
  }

  function take(item, obstacles, makeInputs) {
    if (!factory || !obstacles) return null;
    const waiting = jobs.get(item);
    const job = waiting?.job;
    // Time the search that is actually running, even if its original
    // requester has cancelled. Queueing behind other trucks is free.
    if (!job?.result && inFlight && performance.now() - inFlight.start >= 30000) {
      disable();
      return null;
    }
    if (job && !job.result) return WAIT_FOR_ROUTE;
    const wasQueued = waiting && !job;
    if (wasQueued) {
      // The manager visits all parked trucks every tick. Only the next
      // one needs to copy its live inputs, once the worker is free.
      if (inFlight || queue.values().next().value !== item) return WAIT_FOR_ROUTE;
      queue.delete(item);
    }
    try {
      // The obstacle snapshot retains its identity only while every
      // collision bound is identical. Layout and approach points are
      // mutable, so compare their values at submission and consumption.
      const inputs = makeInputs(), key = JSON.stringify(inputs);
      if (obstacles !== routeObstacles) {
        routes.clear();
        routeObstacles = obstacles;
      }
      if (waiting) jobs.delete(item);
      if (!job || job.obstacles !== obstacles || key !== job.key) {
        if (job) stats.stale++;
        const hit = routes.get(key);
        if (hit) {
          stats.reused++;
          return structuredClone(hit);
        }
        const retries = (waiting?.retries ?? 0) + (job ? 1 : 0);
        if (retries > MAX_ROUTE_RETRIES) {
          stats.busyFallbacks++;
          return null;
        }
        // Concurrent identical requests can share the reply, never the
        // mutable path a driver consumes. Cancellation removes one waiter.
        if (typeof structuredClone === "function") {
          for (const { job: other } of jobs.values()) {
            if (other && other.obstacles === obstacles && other.key === key) {
              jobs.set(item, { job: other, retries });
              stats.shared++;
              return WAIT_FOR_ROUTE;
            }
          }
        }
        if (inFlight || (queue.size > 0 && !wasQueued)) {
          jobs.set(item, { job: null, retries });
          queue.add(item);
          stats.deferred++;
          return WAIT_FOR_ROUTE;
        }
        if (!worker) start();
        const id = ++serial;
        inFlight = { id, key, obstacles, start: performance.now(), result: null };
        jobs.set(item, { job: inFlight, retries });
        worker.postMessage({ id, request: { ...inputs, obstacles } });
        stats.posted++;
        return WAIT_FOR_ROUTE;
      }
    } catch (_) {
      // Module loading, structured cloning or worker construction failed.
      disable();
      return null;
    }
    stats.lastMs = performance.now() - job.start;
    if (job.result.error) throw new Error(job.result.error);
    if (!Array.isArray(job.result.path) || !job.result.path.length) return null;
    stats.accepted++;
    if (typeof structuredClone === "function") {
      // Preserve the original reply. The manager adapts its working
      // copy to the task and checks the live robots before driving.
      if (!routes.has(job.key) && routes.size >= 8) routes.delete(routes.keys().next().value);
      routes.set(job.key, job.result.path);
      return structuredClone(job.result.path);
    }
    return job.result.path;
  }

  return { take, cancel, reset, stats: () => ({ ...stats, pending: jobs.size, queued: queue.size }) };
}
