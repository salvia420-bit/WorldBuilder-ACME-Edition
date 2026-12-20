// Per-login state. Game deadlines, learning, and rewards remain in played
// milliseconds. Only short dispatch intervals use the host's monotonic clock.
export function executionOptions(disabled = "") {
  const switches = ["metrics","timing","auras","handoff","prepare","recovery"];
  const off = disabled ? disabled.split(",") : [];
  for (const name of off) {
    if (name !== "all" && !switches.includes(name)) throw new Error("Unknown execution switch: " + name);
  }
  return Object.fromEntries(switches.map(name => [name, !off.includes("all") && !off.includes(name)]));
}

// Histograms, not a list of frames. Sample counters are cumulative so a
// skipped store.save, checkpoint, or missed page read can't lose a bucket.
const bounds = [50,100,200,300,500,750,1000,2000,5000,10000];
export class Execution {
  constructor(flags, clock = () => performance.now()) {
    Object.assign(this, flags);
    this.clock = clock;
    this.frame = 0;
    this.lastRun = -1;
    this.due = 0;
    this.counts = {};
    this.time = {};
    this.hist = {};
    this.history = [];
    this.intent = null;
  }

  wake() { this.due = 0; }

  dispatch(immediate = false) {
    if (!this.timing) return true;
    const now = this.clock();
    if (this.lastRun === this.frame || (!immediate && now < this.due)) return false;
    this.lastRun = this.frame;
    this.due = now + 250;
    return true;
  }

  count(key, n = 1) {
    if (this.metrics) this.counts[key] = (this.counts[key] || 0) + n;
  }

  record(key, ms) {
    if (!this.metrics || !(ms >= 0)) return;
    const buckets = this.hist[key] ??= Array(bounds.length + 1).fill(0);
    let ix = 0;
    while (ms > bounds[ix]) ix++;
    buckets[ix]++;
  }

  command(scout = false) {
    const now = this.clock();
    if (this.lastCommand != null) this.record("command", now - this.lastCommand);
    if (scout && this.scoutEnd != null) this.record("scoutGap", now-this.scoutEnd);
    this.scoutEnd = null;
    this.lastCommand = now;
    this.count("commands");
  }

  // Distinct departures are needed for a loop. A level/XP change, hazard,
  // interruption or other goal clears the short history.
  visit(key, at, xp) {
    if (!this.recovery) return;
    const h = this.history;
    if (!key || h.at(-1)?.xp !== xp || at - h[0]?.at > 90000) h.length = 0;
    if (!key) return;
    h.push({key,at,xp});
    if (h.length > 4) h.shift();
    if (h.length === 4 && h[0].key === h[2].key && h[1].key === h[3].key) {
      this.count("cycles");
      const avoid = h[0].key;
      h.length = 0;
      return avoid;
    }
  }

  reset() {
    this.intent = this.lastCommand = this.scoutEnd = this.previous = null;
    this.history.length = 0;
    this.wake();
  }

  heartbeat(phase, pose, moving) {
    this.frame++;
    if (!phase) { this.reset(); return; }
    if (!this.metrics && !this.recovery) return;
    const now = this.clock(), prev = this.previous;
    const dt = prev ? Math.round(now) - prev.at : 0;
    // Long tab stalls, suspension and holds are gaps in evidence.
    if (prev && dt > 0 && dt <= 1000) {
      this.time[prev.phase] = (this.time[prev.phase] || 0) + dt;
      if (prev.cell === pose.objCellId && Math.hypot(pose.x-prev.x,pose.y-prev.y) < .05) {
        this.count("stillMs",dt);
        if (prev.moving) this.count("walkStillMs",dt);
      }
      if (phase === "ready" && prev.phase === "ready" && now - prev.since >= 1000 && !prev.warned) {
        this.count("starvations");
        prev.warned = true;
        if (this.recovery) this.wake();
      }
    } else if (prev && dt > 1000) this.count("gapMs",dt);
    const same = prev?.phase === phase && dt <= 1000;
    this.previous = {at:Math.round(now), phase, cell:pose.objCellId, x:pose.x, y:pose.y, moving,
      since:same ? prev.since : now, warned:same && prev.warned};
  }

  snapshot() {
    if (!this.metrics) return;
    return {v:1, time:{...this.time}, counts:{...this.counts},
      hist:Object.fromEntries(Object.entries(this.hist).map(([k,v]) => [k,v.slice()]))};
  }
}
