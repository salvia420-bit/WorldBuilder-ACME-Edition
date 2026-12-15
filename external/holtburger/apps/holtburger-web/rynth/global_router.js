// GlobalRouter — JS client for the RynthNav sidecar (report 09's global
// navmesh router, served by apps/rynthnav-sidecar on :8767). The sidecar
// owns the offline navmesh bake + Detour query + portal Dijkstra; this
// class owns the HTTP contract and the plan->walk->replan loop over the
// in-page leg executor (router.js RynthRouter).
//
// Contract (both sides must match EXACTLY — see rynthnav-sidecar):
//   GET  /health -> {ok, tiles, portals}
//   POST /route {from:{lb,x,y,z}, to:{lb,x,y,z}|{ns,ew}, avoid?:[{x,y,r}],
//                traveller?:{level?,pkStatus?,vitae?,olthoi?}}
//     -> {ok:true, legs:[{lb,x,y,z,portal,stitch,label}], estUnits, portalsUsed,
//         coverage, stitchedLegs, partial, avoidApplied} | {ok:false, error}
//         (planning failure is still HTTP 200; from==to yields ok:true + one
//         zero-distance arrival leg). Malformed or out-of-world requests are
//         HTTP 400, an oversized body 413, a non-POST 405 — this client treats
//         any non-200 as {ok:false} (route()). `avoid` is world-frame circles
//         the sidecar routes around; omitted/empty => byte-identical to v1.
//         goto() uses it to replan around a blocked stitch leg (avoidRetries).
//         Explicit walking-only plans also skirt nearby outdoor portals.
// Legs are already in router.js's frame (full 32-bit objCellId, landblock-
// local AC Z-up metres). Approach corners near an exclusion more closely.
//
// goto() lifecycle hardening:
// - ONE goto at a time: a second goto() while one is active returns
//   {ok:false, error:"goto already active"} immediately (no follow()
//   clobber). The latch clears on completion AND on every error/throw
//   path (try/finally) — it can never stick.
// - The pose is null before the host's first tick and for a few ticks
//   mid-teleport (incl. replans right after a portal): goto() waits up to
//   poseTimeoutMs for a pose instead of failing outright.
// - The walk poll carries a stall deadline (stallMs, must exceed the
//   router's per-leg timeout): if the router's observable status stops
//   changing (host stopped ticking / tab killed), goto() cancels the
//   route and returns instead of leaking the poll loop forever. An
//   external cancel()/re-follow (state leaves WALK/PORTAL without a
//   DONE/FAILED) aborts the goto too — no replan on a cancelled route.
// - legsWalked sums router.status.walked (legs actually completed) across
//   re-follows; portal-skipped stale legs don't inflate it.

const DEFAULT_ENDPOINT = "http://127.0.0.1:8767";
// Per sidecar request: a Detour query plus the portal Dijkstra answers in well
// under a second on the live bake; 20 s only catches a wedged sidecar.
const REQUEST_TIMEOUT_MS = 20_000;

// Off-mesh classification (2026-07-24, stream-soak diagnosis): a plan is
// "off-mesh" — the GOAL cannot be cleanly reached over the navmesh — when the
// sidecar fell all the way back to a straight line, or a partial plan is mostly
// stitch legs (straight-line fallback). A normal cross-landblock route carries
// 1–2 seam stitches in a long detour plan (low ratio) and is NOT off-mesh; the
// live wedge target at Shoushi was 54/55 stitch (0.98). Consumers use this to
// stop re-picking a frontier the mesh can't route to (bot.js onPlan -> markWedge).
const OFFMESH_STITCH_RATIO = 0.6;
function classifyOffMesh({ coverage, stitchedLegs, partial, legCount }) {
  if (coverage === "straight") return true;
  if (partial === true && Number.isFinite(stitchedLegs) && legCount > 0) {
    return stitchedLegs / legCount >= OFFMESH_STITCH_RATIO;
  }
  return false;
}

// World-frame (metres) from a full objCellId + landblock-local x,y — the ONE
// copy now lives in nav_frame.js (avoid circles are placed at a blocked leg's
// world pose). C3 Stage-0 dedup.
import { worldXY, isIndoorCell } from "./nav_frame.js";
import { degToWorld } from "./nav_file.js";
import { portalHazards, sidecarAvoidCircles, crossesPortalCircle, SIDE_STEP_ARRIVE_M } from "./portal_hazards.js";

// Look only on an explicit walk without portal shortcuts. An ordinary
// plan may deliberately pass through one of these portals.
function walkingHazards(host, pose, to) {
  if (!pose.objCellId || isIndoorCell(pose.objCellId)) return [];
  const [wx, wy] = worldXY(pose.objCellId, pose.x, pose.y);
  const from = { wx, wy };
  let goal;
  if (Number.isFinite(to.ns) && Number.isFinite(to.ew)) goal = degToWorld(to.ew, to.ns);
  else if (to.lb && !isIndoorCell(to.lb)) {
    const [x, y] = worldXY(to.lb, to.x, to.y);
    goal = { wx: x, wy: y };
  } else return [];
  const disks = portalHazards(host, { center: from, outdoorsOnly: true });
  return sidecarAvoidCircles(disks, from, goal);
}

function approachTurns(legs, circles) {
  return legs.map((leg, i) => {
    if (i === legs.length - 1 || leg.portal || leg.stitch || Number.isFinite(leg.arriveM)) return leg;
    const [x, y] = worldXY(leg.lb, leg.x, leg.y);
    // Include both corners of the sidestep box plus the walker's
    // usual arrival allowance. Distant strides retain their tolerance.
    if (circles.some(c => Math.hypot(x - c.x, y - c.y) <= Math.SQRT2 * (c.r + 2) + 3))
      return { ...leg, arriveM: SIDE_STEP_ARRIVE_M };
    return leg;
  });
}
// Portal-space hold liveness for the walk poll's stall deadline (router.js).
import { holdIsAlive, portalSpaceActive } from "./portal_gate.js";

// Two plans are "identical" (=> a v1 sidecar ignored our "avoid") when they have
// the same leg count and each leg's lb + x/y agree within epsilon. Used to abort
// avoid-replanning against a sidecar that can't route around the blockage.
function plansIdentical(a, b, eps = 0.5) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if ((a[i].lb >>> 0) !== (b[i].lb >>> 0)) return false;
    if (Math.abs(a[i].x - b[i].x) > eps || Math.abs(a[i].y - b[i].y) > eps) return false;
  }
  return true;
}

export class GlobalRouter {
  /** @param host RynthWebHost (pose source); opts { endpoint, log } */
  constructor(host, { endpoint = DEFAULT_ENDPOINT, log, onPlan, previewExit, requestTimeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.host = host;
    this.endpoint = endpoint.replace(/\/+$/, "");
    this.previewExit = previewExit;
    this.requestTimeoutMs = requestTimeoutMs; // per sidecar request (0 = none)
    this.log = log || ((m) => console.log(`[gnav] ${m}`));
    this._active = false; // the one-goto-at-a-time busy latch
    // Optional per-plan hook: called once per accepted plan with
    // { to, offMesh, coverage, stitchedLegs, legCount, partial }. bot.js uses it
    // to mark an off-mesh GOAL avoid so the explorer stops re-picking it. Never
    // throws into the walk loop (guarded at the call site).
    this.onPlan = typeof onPlan === "function" ? onPlan : null;
  }

  /** True while a goto() is planning/walking — a second goto() is refused. */
  get busy() {
    return this._active;
  }

  // Match the composer's carried cell. Wait across a landblock change
  // until the per-tick local coordinates belong to the new block too.
  _previewPose() {
    try {
      const pose = this.host.TryGetPlayerPose();
      if (!pose?.objCellId || ![pose.x, pose.y, pose.z].every(Number.isFinite) || portalSpaceActive(this.host)) return null;
      const cell = this.host.s?.getCurrentCellId?.() >>> 0;
      if (!cell || cell === pose.objCellId) return pose;
      if ((cell >>> 16) !== (pose.objCellId >>> 16)) return null;
      return { ...pose, objCellId: cell };
    } catch {
      return null;
    }
  }

  /** Plan without touching the active walk, lastPlan, onPlan, or the goto
   *  latch. A later goto always replans. Outdoor coverage and distances
   *  describe only the sidecar route, after the optional indoor walk. */
  async preview(to, { includeOrigin = false } = {}) {
    const pose = this._previewPose();
    if (!pose) return { ok: false, error: "Wait for your position to settle and try again." };
    const { objCellId, x, y, z } = pose;
    const moved = () => {
      const p = this._previewPose();
      return !p || p.objCellId !== objCellId || Math.hypot(p.x - x, p.y - y, p.z - z) > 2;
    };
    const stale = { ok: false, error: "Your starting point changed. Preview again." };
    let exit;
    if (isIndoorCell(objCellId)) {
      if (!this.previewExit) return { ok: false, error: "Step outside to preview an overland route." };
      exit = await this.previewExit({ objCellId, x, y, z });
      if (moved()) return stale;
      if (!exit.ok) return exit;
    }
    const from = exit ? exit.from : pose;
    const origin = includeOrigin && { lb: from.objCellId >>> 0, x: from.x, y: from.y };
    const plan = await this.route(from, to);
    if (moved()) return stale;
    if (!plan.ok || (!origin && !exit)) return plan;
    return {
      ...plan,
      ...(exit && { exitWalkMetres: exit.metres }),
      ...(origin && { origin }),
    };
  }

  /** GET /health -> {ok, tiles, portals} (throws on network failure or on
   *  the request timeout). */
  async health() {
    return this._withTimeout(async (signal) => {
      const r = await fetch(`${this.endpoint}/health`, signal ? { signal } : undefined);
      return r.json();
    });
  }

  /** Run `fn(signal)` under an abort deadline of this.requestTimeoutMs
   *  (2026-10-12 review: route() had none — a sidecar that accepted the
   *  connection but never answered left goto() awaiting forever with the busy
   *  latch set and the kernel stopped, so every later goto was refused and the
   *  bot stood still until a reload). The deadline covers the body read too. */
  async _withTimeout(fn, cancelSignal) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const ms = this.requestTimeoutMs;
    const timer = ctl && ms > 0 ? setTimeout(() => ctl.abort(), ms) : null;
    const stop = () => ctl?.abort();
    if (cancelSignal?.aborted) stop();
    else cancelSignal?.addEventListener("abort", stop, { once: true });
    try {
      return await fn(ctl ? ctl.signal : undefined);
    } finally {
      cancelSignal?.removeEventListener("abort", stop);
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * POST /route per the contract. fromPose = host.TryGetPlayerPose() shape
   * ({objCellId,x,y,z}); to = {lb,x,y,z} or {ns,ew} (/loc degrees). Optional
   * `avoid` = [{x,y,r}] world-frame circles the sidecar routes around (contract
   * v2). Omit empty avoid lists and unknown portal eligibility fields.
   * Never throws — network/HTTP failures come back as {ok:false, error}.
   */
  async route(fromPose, to, avoid = null, cancelSignal) {
    const body = {
      from: { lb: fromPose.objCellId >>> 0, x: fromPose.x, y: fromPose.y, z: fromPose.z },
      to,
    };
    if (Array.isArray(avoid) && avoid.length) body.avoid = avoid;
    const portals = to?.noPortals === true ? walkingHazards(this.host, fromPose, to) : [];
    if (portals.length) body.avoid = (body.avoid || []).concat(portals);
    if (to?.noPortals === true) {
      body.noPortals = true;
      body.to = { ...to };
      delete body.to.noPortals;
    }
    // Re-read on a replan. A level or vitae change can open a different route.
    const traveller = this.host.TryGetPortalTraveller?.();
    if (traveller) body.traveller = traveller;
    const timedOut = (e) => e && (e.name === "AbortError" || e.name === "TimeoutError");
    return this._withTimeout(async (signal) => {
      let r;
      try {
        r = await fetch(`${this.endpoint}/route`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        });
      } catch (e) {
        if (timedOut(e)) return { ok: false, error: `sidecar timed out after ${this.requestTimeoutMs}ms at ${this.endpoint}` };
        // In-page this is usually the sidecar being down (or CORS, if the
        // sidecar ever stops sending its Access-Control-* headers).
        return { ok: false, error: `sidecar unreachable at ${this.endpoint} (${e.message})` };
      }
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
      try {
        const plan = await r.json();
        // A sidecar that ignores the option must not send a walking trip
        // into a portal. Check every response, including replans.
        if (body.noPortals && plan?.ok &&
            (plan.portalsUsed > 0 || (Array.isArray(plan.legs) && plan.legs.some(l => l?.portal)))) {
          return { ok: false, error: "Planner included a portal. Update RynthNav or allow portal shortcuts." };
        }
        if (body.avoid && plan?.ok && Array.isArray(plan.legs)) {
          // A missing tile can produce a straight stitch through a portal.
          // Check older sidecars too, including when both endpoints are clear.
          if (portals.length && crossesPortalCircle(plan.legs, body.from, portals))
            return { ok: false, error: "Walk crosses a nearby portal. Pick a different waypoint or allow portal shortcuts." };
          return { ...plan, legs: approachTurns(plan.legs, body.avoid) };
        }
        return plan;
      } catch (e) {
        if (timedOut(e)) return { ok: false, error: `sidecar timed out after ${this.requestTimeoutMs}ms at ${this.endpoint}` };
        return { ok: false, error: `bad JSON from sidecar (${e.message})` };
      }
    }, cancelSignal);
  }

  /** Wait up to timeoutMs for the host to produce a pose (null during boot
   *  and for a few ticks mid-teleport). Returns the pose or null. */
  async _awaitPose(timeoutMs, pollMs, cancelSignal) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cancelSignal?.aborted) return null;
      const pose = this.host.TryGetPlayerPose();
      if (pose) return pose;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Plan from the CURRENT pose to `to`, walk it via `router` (RynthRouter,
   * already ticked off the host heartbeat), and on a FAILED leg re-query
   * from the current pose (a fresh route, not a resume) up to `retries`
   * times. Resolves {ok, state, legsWalked, replans}; never throws on
   * route failure — returns {ok:false, error, ...} instead.
   *
   * One goto at a time (see header): a concurrent call gets
   * {ok:false, error:"goto already active"}. stallMs must exceed the
   * router's per-leg timeout (default 45s vs the router's 30s).
   */
  async goto(router, to, opts = {}) {
    if (this._active) return { ok: false, error: "goto already active", legsWalked: 0, replans: 0 };
    this._active = true;
    try {
      return await this._goto(router, to, opts);
    } finally {
      this._active = false; // clears on completion AND every error/throw path
    }
  }

  async _goto(router, to, { retries = 2, pollMs = 500, poseTimeoutMs = 15_000, stallMs = 45_000, avoidRetries = 1, avoidRadiusM = 6, portalAssist = false } = {}) {
    let replans = 0;
    let legsWalked = 0;
    // Avoid-list replanning (task #12): when a stitch leg is physically blocked,
    // push a world-frame circle at the blockage and re-query so the sidecar's
    // Detour routes AROUND it (instead of the terminal fail-fast). Accumulated
    // across the goto and carried out as `avoidTried`. Empty while nothing blocks,
    // except for nearby portals on explicit walking-only requests.
    const avoid = [];
    let avoidUsed = 0;
    // Set right after we push an avoid circle: holds the just-failed plan so the
    // next iteration can detect a v1 sidecar that ignored "avoid" (identical plan).
    let pendingAvoid = null;
    // Route quality of the plan currently being walked, surfaced into every
    // resolution of goto() so the decision layer (W3 journal/mission line)
    // learns WITHOUT a wiki lookup that a fallback is straight-line-through-
    // unbaked-terrain. Null until the first successful plan (no-pose path).
    // `coverage: "straight"` = blind fallback (the soak-14 Arwic-wall class);
    // "mixed" = some walk segments unbaked; "detour" = fully obstacle-aware.
    let coverage = null, estUnits = null, portalsUsed = null;
    // Contract v2 (sidecar): per-leg {stitch:true} + top-level stitchedLegs/
    // partial. Absent on a v1 sidecar -> null, all new behavior inert.
    let stitchedLegs = null, partial = null;
    const signal = router.cancelSignal;
    const cancelled = () => ({
      ok: false, state: "CANCELLED", error: "route cancelled", legsWalked, replans,
      coverage, estUnits, portalsUsed, stitchedLegs, partial,
    });
    for (let attempt = 0; ; attempt++) {
      const pose = await this._awaitPose(poseTimeoutMs, pollMs, signal);
      if (signal?.aborted) return cancelled();
      if (!pose) return { ok: false, error: "no player pose", legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial };
      const res = await this.route(pose, to, avoid, signal);
      // A late response (including a provider which ignored abort) cannot
      // publish a plan or start a walk after the operator stopped movement.
      if (signal?.aborted) return cancelled();
      if (!res || res.ok !== true || !Array.isArray(res.legs) || !res.legs.length) {
        return { ok: false, error: (res && res.error) || "empty route", legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial };
      }
      // v1-ignore guard: if we just added an avoid circle but the fresh plan is
      // identical to the one that failed, the sidecar didn't honor "avoid" —
      // replanning is futile, so surface the blocked error (as the fail-fast did).
      if (pendingAvoid) {
        if (plansIdentical(res.legs, pendingAvoid.legs)) {
          this.log("avoid ignored by sidecar (plan unchanged) — returning blocked error");
          return {
            ok: false,
            state: "FAILED",
            error: "blocked stitch leg",
            blockedLeg: pendingAvoid.blockedLeg,
            avoidTried: avoid.slice(),
            legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial,
          };
        }
        pendingAvoid = null; // sidecar honored avoid — walk the detour plan
      }
      coverage = res.coverage ?? null;
      estUnits = Number.isFinite(res.estUnits) ? res.estUnits : null;
      portalsUsed = Number.isFinite(res.portalsUsed) ? res.portalsUsed : null;
      stitchedLegs = Number.isFinite(res.stitchedLegs) ? res.stitchedLegs : null;
      partial = typeof res.partial === "boolean" ? res.partial : null;
      // First-class plan state for the W3 mission line (bot.globalRouter.lastPlan);
      // refreshed on the initial plan AND every replan. Read defensively downstream.
      const legCount = res.legs.length;
      const offMesh = classifyOffMesh({ coverage, stitchedLegs, partial, legCount });
      this.lastPlan = {
        estUnits, coverage, portalsUsed, stitchedLegs, partial, offMesh,
        legCount,
        plannedAt: Date.now(),
        replan: replans,
      };
      // Off-mesh feedback: tell the consumer (bot.js) so it can mark this GOAL
      // avoid — the mesh can't route here, so re-picking it just re-wedges.
      // Guarded: a throwing hook must never break the walk loop.
      if (offMesh && this.onPlan) {
        // Recover the goal's world (metres) position for a {lb,x,y} target so the
        // consumer can avoid-mark it. A {ns,ew} target is a far-travel town goal,
        // not a frontier tile — leave goalWorld null (nothing to mark).
        let goalWorld = null;
        if (to && Number.isFinite(to.lb) && Number.isFinite(to.x) && Number.isFinite(to.y)) {
          const [gwx, gwy] = worldXY(to.lb >>> 0, to.x, to.y);
          goalWorld = { wx: gwx, wy: gwy };
        }
        try { this.onPlan({ to, goalWorld, offMesh, coverage, stitchedLegs, legCount, partial }); }
        catch (e) { this.log(`onPlan hook threw (ignored): ${(e && e.message) || e}`); }
      }
      const straight = coverage === "straight";
      this.log(
        `route: ${res.legs.length} legs, ~${Math.round(res.estUnits)}u, ` +
          `portals=${res.portalsUsed}, coverage=${res.coverage}` +
          (straight ? " — STRAIGHT-LINE (unbaked region), expect obstacles" : "")
      );
      if (signal?.aborted) return cancelled();
      router.follow(res.legs, { portalAssist });
      // Walk poll with a stall deadline + external-cancel detection. A
      // portal-space hold the router is still ticking through counts as
      // progress (holdIsAlive) — it can outlast stallMs on a slow build.
      let lastSig = "";
      let lastChangeAt = Date.now();
      let lastTicks = null;
      for (;;) {
        const st = router.status;
        if (signal?.aborted) return { ...cancelled(), legsWalked: legsWalked + (st.walked ?? 0) };
        if (st.state === "DONE" || st.state === "FAILED") break;
        if (st.state !== "WALK" && st.state !== "PORTAL") {
          // cancel()ed or re-follow()ed out from under us — abort, no replan.
          return {
            ok: false,
            state: st.state,
            error: "route cancelled",
            legsWalked: legsWalked + (st.walked ?? 0),
            replans,
            coverage, estUnits, portalsUsed, stitchedLegs, partial,
          };
        }
        const sig = `${st.state}:${st.leg}:${st.walked}`;
        const holdAlive = holdIsAlive(st, lastTicks);
        lastTicks = st.ticks;
        if (sig !== lastSig || holdAlive) {
          lastSig = sig;
          lastChangeAt = Date.now();
        } else if (Date.now() - lastChangeAt > stallMs) {
          router.cancel();
          return {
            ok: false,
            state: "STALLED",
            error: "walk stalled (host stopped ticking?)",
            legsWalked: legsWalked + (router.status.walked ?? 0),
            replans,
            coverage, estUnits, portalsUsed, stitchedLegs, partial,
          };
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      legsWalked += router.status.walked ?? router.status.leg;
      if (router.status.state === "DONE") return { ok: true, state: "DONE", legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial, avoidTried: avoid.slice() };
      // A FAILED stitch leg is a physical obstacle inside a straight-line fallback
      // segment. A plain replan from the same pose reproduces the same stitch
      // (deterministic plan), so instead push an AVOID circle at the blocked
      // world position and re-query — the sidecar's Detour then routes around it
      // (task #12). Bounded by avoidRetries; a v1 sidecar that ignores "avoid" is
      // caught by the plansIdentical guard above and falls through to the error.
      if (router.status.stitchBlocked) {
        const bl = router.route ? router.route[router.status.leg] : null;
        const blockedLeg = bl ? { index: router.status.leg, lb: bl.lb, x: bl.x, y: bl.y, z: bl.z } : null;
        // First portal leg at/after the blockage: the right transit TARGET when
        // the blocked leg is a mid-dungeon waypoint (live: Town Network hallway
        // waypoint blocked -> the assist must aim at the exit portal 2 legs on,
        // not at the hallway point, or it finds no portal entity there).
        const npIdx = router.route ? router.route.findIndex((l, i) => i >= router.status.leg && l && l.portal) : -1;
        const np = npIdx >= 0 ? router.route[npIdx] : null;
        const nextPortalLeg = np ? { index: npIdx, lb: np.lb, x: np.x, y: np.y, z: np.z, label: np.label || "" } : null;
        // No avoid-replan while parked in an EnvCell: the sidecar has no indoor
        // mesh and 400s an EnvCell `from` — replanning would mask the blocked
        // error (goto_compose's portal-transit assist triggers on it) with a
        // raw "HTTP 400". Surface the honest blocked error instead.
        const curPose = this.host.TryGetPlayerPose();
        const indoorNow = !!curPose && ((curPose.objCellId & 0xffff) >= 0x100);
        if (!indoorNow && bl && avoidUsed < avoidRetries) {
          const [bwx, bwy] = worldXY(bl.lb >>> 0, bl.x, bl.y);
          avoid.push({ x: bwx, y: bwy, r: avoidRadiusM });
          avoidUsed += 1;
          pendingAvoid = { legs: router.route.slice(), blockedLeg };
          this.log(
            `stitch leg ${router.status.leg + 1} blocked — replanning AROUND it ` +
              `(avoid ${avoidUsed}/${avoidRetries}, r=${avoidRadiusM}m @ ${bwx.toFixed(0)},${bwy.toFixed(0)})`
          );
          continue; // re-query with the avoid list; the top-of-loop guard vets the result
        }
        this.log(`stitch leg ${router.status.leg + 1} blocked — not replanning (avoid retries exhausted)`);
        return {
          ok: false,
          state: "FAILED",
          error: "blocked stitch leg",
          blockedLeg,
          nextPortalLeg,
          avoidTried: avoid.slice(),
          legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial,
        };
      }
      // Portal leg arrived but the hop never fired (router portalContactMs):
      // deterministic — replanning walks back to the same portal. Surface the
      // blocked leg so goto_compose's portal-touch assist USEs the portal.
      if (router.status.portalBlocked) {
        const pbl = router.route ? router.route[router.status.leg] : null;
        const pblLeg = pbl ? { index: router.status.leg, lb: pbl.lb, x: pbl.x, y: pbl.y, z: pbl.z } : null;
        this.log(`portal leg ${router.status.leg + 1} blocked (no hop) — not replanning; touch assist takes over`);
        return {
          ok: false,
          state: "FAILED",
          error: "blocked portal leg",
          blockedLeg: pblLeg,
          nextPortalLeg: pblLeg, // the blocked leg IS the portal
          avoidTried: avoid.slice(),
          legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial,
        };
      }
      if (attempt >= retries) {
        return { ok: false, state: "FAILED", error: "retries exhausted", legsWalked, replans, coverage, estUnits, portalsUsed, stitchedLegs, partial };
      }
      replans += 1;
      this.log(`leg failed — replanning from current pose (${replans}/${retries})`);
    }
  }
}

export default GlobalRouter;
