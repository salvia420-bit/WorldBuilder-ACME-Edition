import { acHeading, worldPosition } from "../app/player_location.js";
import { delta, distance } from "./spatial.js";
import { invalid, fault, unsupported } from "./contract.mjs";

function bearing(from, to) {
  const { x, y } = delta(from, to);
  return acHeading(Math.atan2(-x, y));
}

// Use the game's pursuit driver for the actual motion. Its status accessor
// consumes completions also used by picking and Rynth, so observe the pose.
export class Navigation {
  status = null;
  constructor(session) { this.session = session; }

  pulseUntil = 0;

  pulse({ longitudinal, lateral, turning, gait, durationMs }) {
    const { h } = this.session;
    if (!h.drivePulse || !h.stopMovement) throw unsupported("Timed drive (rebuild holtburger-web WASM)");
    this.finish("superseded");
    const duration = Math.min(5000, Math.max(50, durationMs));
    const axis = (value, positive) => value == null ? 0 : value === positive ? 1 : -1;
    h.drivePulse(axis(longitudinal, "forward"), axis(lateral, "right"), axis(turning, "right"), gait === "run", duration);
    // Rust owns expiry. This deadline only scopes cancellation to a pulse
    // that could still be active when the user pauses or disconnects.
    this.pulseUntil = performance.now() + duration;
  }

  stop() {
    this.pulseUntil = 0;
    this.finish("cancelled");
    this.session.h.stopMovement?.();
  }

  start({ goal, stuckTimeoutMs, maxDurationMs }, correlationId, snap = false) {
    const { h, host } = this.session;
    const path = goal.kind === "follow-path" ? goal.waypoints : goal.destination ? [goal.destination] : [];
    if (goal.kind === "follow-path" && !path.length || path.length > 512 || path.some(p => !p.landblockId)) {
      throw invalid("Use 1 to 512 waypoints with non-null cells");
    }
    if (goal.target != null && !host.TryGetObjectPosition(goal.target)) throw fault("not_found", "No target pose");
    if ([goal.arrivalDistance, goal.waypointRadius, goal.followDistance].some(d => d != null && d < 0)) {
      throw invalid("Distances must be non-negative");
    }
    if (!this.session.position()) throw invalid("Player pose unavailable");
    this.finish("superseded");
    const now = performance.now();
    this.status = { correlationId, goal, origin: "automation", settled: false };
    if (path.length) Object.assign(this.status, { waypointIndex: 0, waypointCount: path.length });
    this.path = path;
    this.snap = snap && !!h.snapFacing;
    this.deadline = maxDurationMs != null ? now + maxDurationMs : Infinity;
    this.stuckMs = stuckTimeoutMs ?? 5000;
    this.finalTurn = false;
    this.issued = false;
    this.best = Infinity;
    this.progress = now;
    try { this.tick(now); }
    catch (error) { this.status = null; throw error; }
  }

  face({ heading, target, targetPosition }, id) {
    if ([heading, target, targetPosition].filter(v => v != null).length !== 1) throw invalid("Specify one facing target");
    if (targetPosition) {
      const p = this.session.position();
      if (!p || !targetPosition.landblockId) throw invalid("Missing position");
      heading = bearing(p, targetPosition);
    }
    this.start({ goal: target != null ? { kind: "face-entity", target } : { kind: "face-heading", heading } }, id, true);
  }

  finish(outcome) {
    if (performance.now() < this.pulseUntil) this.session.h.stopMovement();
    this.pulseUntil = 0;
    if (!this.status) return;
    const { correlationId } = this.status;
    this.status = null;
    if (this.issued && !this.snap) this.session.h.cancelPursuit();
    this.session.emit("movement", { kind: "navigation-finished", finished: { correlationId, outcome } });
  }

  tick(now = performance.now()) {
    if (!this.status) return;
    if (now >= this.deadline) return this.finish("timed-out");
    const { h, host } = this.session;
    const { goal, waypointIndex: index } = this.status;
    const pose = host.TryGetPlayerPoseLive(), from = worldPosition(pose);
    if (!from) return this.finish("interrupted-by-server");
    const to = this.path[index] ?? (goal.target ? worldPosition(host.TryGetObjectPosition(goal.target)) : null);
    if (goal.target && !to) return this.finish("target-lost");
    const turn = this.finalTurn || goal.kind.startsWith("face-");
    const intermediate = index < this.path.length - 1;
    const radius = intermediate ? goal.waypointRadius ?? 1 :
      goal.followDistance ?? goal.arrivalDistance ?? (goal.target ? 1.5 : 1);
    const heading = turn ? goal.heading ?? goal.finalHeading ?? bearing(from, to) : null;
    const angle = turn ? acHeading(pose.heading) - heading : 0;
    const remaining = turn ? Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))) : distance(from, to);
    if (!turn) this.status.remainingDistance = remaining;
    if (remaining <= (turn ? .06 : radius)) {
      if (intermediate || (!turn && goal.finalHeading != null)) {
        if (intermediate) this.status.waypointIndex++;
        else this.finalTurn = true;
        if (this.issued) h.cancelPursuit();
        this.issued = false;
        this.best = Infinity;
        this.progress = now;
        return;
      }
      if (goal.kind !== "follow") return this.finish("arrived");
      if (this.issued) h.cancelPursuit();
      this.status.settled = true;
      this.issued = false;
      this.progress = now;
      this.best = Infinity;
      return;
    }
    this.status.settled = false;
    if (remaining < this.best - .025) { this.best = remaining; this.progress = now; }
    if (this.stuckMs && now - this.progress > this.stuckMs) return this.finish("stuck");
    if (this.issued) return;
    const run = goal.gait !== "walk";
    if (this.snap) h.snapFacing(heading);
    else if (goal.kind === "face-entity") h.turnToEntity(goal.target);
    else if (turn) h.turnToHeading(heading);
    else if (goal.target) h.pursueEntity(goal.target, .5, 1.8, run);
    else h.moveToPosition(to.landblockId, to.coords.x, to.coords.y, to.coords.z, run);
    this.issued = true;
  }
}
