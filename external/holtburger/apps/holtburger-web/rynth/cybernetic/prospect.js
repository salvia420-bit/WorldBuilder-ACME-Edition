// Personal evidence for journeys beyond the local planner's horizon.
// A square is a sample of returns, never a target for an interaction.
import { worldXY } from "../nav_frame.js";
import { staminaFraction } from "./provision.js";

const xy = p => worldXY(p.objCellId, p.x, p.y);
const gap = (a,b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const outside = p => (p?.objCellId & 65535) >= 1 && (p.objCellId & 65535) <= 64 &&
  Number.isFinite(p.x) && Number.isFinite(p.y);
const windowMs = 720000;

export function evidence(s, type, e) {
  if (type === "xp" && e.gain > 0) {
    s.receipts.push({ at: e.at, gain: e.gain });
    while (s.receipts.length > 128 || e.at - s.receipts[0].at > windowMs) s.receipts.shift();
    return;
  }
  if (!outside(e.pose)) return;
  const here = xy(e.pose);
  if (type === "death") {
    s.losses.push({ here, at: e.at });
    if (s.losses.length > 48) s.losses.shift();
    return;
  }
  if (type !== "combat-yield" || !(e.wcid > 0 && e.gain > 0 && Number.isSafeInteger(e.gain))) return;
  const key = here.map(x => Math.floor(x / 144)).join(",");
  const r = s.places[key] ??= { n: 0, sum: 0, peak: 0, second: 0, center: [0,0] };
  r.at = e.at;
  r.n++;
  r.sum += e.gain;
  r.second = Math.max(r.second, Math.min(e.gain, r.peak));
  r.peak = Math.max(r.peak, e.gain);
  // Weight the centre toward the better encounters without giving a
  // single exceptional receipt sole control over a destination.
  r.center = here.map((x,i) => r.center[i] + (x - r.center[i]) * e.gain / r.sum);
  if (r.n === 1 && Object.keys(s.places).length > 512) {
    const oldest = Object.keys(s.places).sort((a,b) => s.places[a].at - s.places[b].at)[0];
    delete s.places[oldest];
  }
  s.recent.push({ at: e.at, gain: e.gain });
  if (s.recent.length > 96) s.recent.shift();
}

export function replayProspects(rows) {
  const s = { places: {}, recent: [], receipts: [], losses: [], cooldowns: [] };
  let last;
  for (const { type, data } of rows) {
    if (type === "session" || type === "arrival") { last = null; continue; }
    const e = JSON.parse(data);
    if (type === "sample") {
      if (last && e.hp > 0 && e.at >= last.at && e.at - last.at <= 6000)
        evidence(s, "combat-yield", { ...last, pose: e.pose });
      last = null;
    } else {
      if (type === "death" || type === "combat-yield") last = null;
      if (type === "combat-yield" && !e.pose) last = e;
      else evidence(s, type, e);
    }
  }
  return s;
}

export function destination(s, pose, now) {
  const recent = s.recent.filter(r => now - r.at <= windowMs);
  if (!outside(pose) || recent.length < 8 || now < windowMs) return;
  const typical = recent.reduce((n,r) => n + r.gain, 0) / recent.length;
  const rate = s.receipts.filter(r => now - r.at <= windowMs)
    .reduce((n,r) => n + r.gain, 0) * 60000 / windowMs;
  if (!(rate > 0)) return;
  const here = xy(pose);
  let best;
  for (const [key,r] of Object.entries(s.places)) {
    const metres = gap(here, r.center);
    if (metres < 240 || metres > 2400 || r.second < typical * 1.5 || now - r.at < 300000 ||
        s.cooldowns.some(c => c.until > now && gap(c.center, r.center) < 192)) continue;
    const deaths = s.losses.filter(p => gap(p.here, r.center) < 144);
    if (deaths.some(p => now - p.at < 1800000)) continue;
    // Shrink patch averages toward current earnings. Charge estimated
    // walking time and penalize losses even just across a square edge.
    const lift = (r.sum / typical - r.n) / (r.n + 6 + 4 * deaths.length);
    if (lift < .12) continue;
    const score = lift * 15 - metres / 420 - 5 * deaths.length / (r.n + 1);
    if (score > 0 && (!best || score > best.score)) {
      best = { key, center: [...r.center], metres, score, rate, typical, samples: r.n,
        mean: r.sum / r.n, losses: deaths.length };
    }
  }
  return best;
}

const ordinary = g => !g.quest && !g.search && !g.nest && !g.investigation &&
  (["scout","hunt","retrace","revisit"].includes(g.kind) ||
    (g.kind === "shop" && g.distance > 5 && !(g.priority >= 100)));

export function fieldStudy(c) {
  const { memory: m, emit } = c;
  const s = m.prospects ??= replayProspects([]);
  let run, checkAfter = 0;
  function finish(reason) {
    if (!run) return;
    const duration = c.now - run.start, xp = m.lastXp - run.xp;
    const rate = duration ? xp * 60000 / duration : 0;
    const better = reason === "measured" && rate > run.rate;
    emit("journey-result", { key: run.key, reason, duration, xp, rate, previousRate: run.rate, better,
      travelMs: (run.arrived ?? c.now) - run.start, remaining: run.remaining,
      awayMs: run.left == null ? undefined : c.now - run.left,
      fieldXp: run.arrived == null ? undefined : (run.departureXp ?? m.lastXp) - run.landingXp });
    s.after = c.now + (better ? 1200000 : 600000);
    s.cooldowns.push({ center: run.center, until: c.now + (better ? 1800000 : 7200000) });
    delete s.open;
    run = null;
  }
  function observe(pose) {
    if (!run && s.open) {
      // The new client cannot vouch for continuity during an outage.
      run = s.open;
      return finish("session");
    }
    if (!run) return;
    if (!outside(pose) || m.assignment || m.recoveringSince != null) return finish("interrupted");
    const hp = c.stats.vitals[1];
    if (m.withdrawing || hp.current < hp.max * .45) return finish("withdrawal");
    run.remaining = gap(xy(pose), run.center);
    if (run.arrived != null) {
      // A late departure counts against the full five-minute comparison.
      // Stop steering and freeze the site's own receipts at the boundary.
      if (run.remaining > 240 && run.left == null) {
        if (c.now - run.arrived < 240000) return finish("left");
        run.left = c.now;
        run.departureXp = m.lastXp;
      }
      if (c.now - run.arrived >= 300000) finish("measured");
      return;
    }
    if (run.remaining <= 72) {
      run.arrived = c.now;
      run.landingXp = m.lastXp;
      emit("journey-arrival", { key: run.key, duration: c.now - run.start, remaining: run.remaining });
    } else if (c.now - run.start >= 600000 || c.now - run.moved >= 60000) finish("stalled");
    else if (run.remaining <= run.best - 12) {
      run.best = run.remaining;
      run.moved = c.now;
    }
  }
  function steer(options, pose) {
    if (!options.length || !ordinary(options[0]) || run?.left != null || m.roaming?.departing || m.assignment ||
        m.withdrawing || m.pending || !outside(pose)) return options;
    if (run) {
      // Consider only live, eligible sightings. An encounter in transit
      // must save forward walking and add no more than half a scout leg.
      // The 4 m lock limit remains in force between and during these legs.
      const hp = c.stats.vitals[1];
      const lead = hp.current >= hp.max * .65 && !(m.exploreUntil > c.now) && options.find(g => {
        const r = m.yields?.[g.wcid];
        if (!ordinary(g) || g.kind !== "hunt" || !g.guid || g.distance > 72 ||
            !(g.score >= options[0].score - 40 && r?.n >= 2 && r.sum / r.n >= run.typical * 1.5)) return false;
        if (run.arrived != null) return true;
        const ahead = gap(xy(pose),run.center) - gap(xy(g),run.center);
        return g.distance <= 48 && ahead > 0 && g.distance - ahead <= 24;
      });
      if (lead) return lead === options[0] ? options : [lead, ...options.filter(g => g !== lead)];
      if (run.arrived != null) return options;
    }
    const scouts = options.filter(g => ordinary(g) && g.kind === "scout" && outside(g));
    if (!scouts.length) return options;
    if (!run) {
      const hp = c.stats.vitals[1];
      if (s.after > c.now || checkAfter > c.now || m.danger?.until > c.now || m.exploreUntil > c.now ||
          m.burdenHold || hp.current < hp.max * .75 || !(staminaFraction(c.stats) >= .15) ||
          m.research?.pair || c.bot?.combat?.locked) return options;
      checkAfter = c.now + 30000;
      s.cooldowns = s.cooldowns.filter(row => row.until > c.now);
      const plan = destination(s, pose, c.now);
      if (!plan || !scouts.some(g => gap(xy(g), plan.center) < plan.metres - 12)) return options;
      s.open = run = { ...plan, start: c.now, xp: m.lastXp, best: plan.metres, remaining: plan.metres, moved: c.now };
      emit("journey", plan);
    }
    // A ridge can make the direction of travel temporarily point away
    // from the destination. Avoid a short cycle of individually successful
    // walks without discarding the sole passable way out of a dead end.
    const path = run.path ??= [];
    const here = xy(pose);
    if (!path.length || gap(path.at(-1),here) >= 18) path.push(here);
    if (path.length > 10) path.shift();
    const cost = g => {
      const point = xy(g);
      const clearance = Math.min(36, ...path.map(start => gap(point,start)));
      return gap(point,run.center) + 2.5 * (36 - clearance);
    };
    scouts.sort((a,b) => cost(a) - cost(b));
    return [...scouts.map(g => ({ ...g, journey: run.key })), ...options.filter(g => !scouts.includes(g))];
  }
  return { steer, observe, finish, get active() { return !!run; },
    get travelling() { return !!run && run.arrived == null; } };
}
