// A productive loop never trips the XP watchdog. Use the path actually
// travelled, including motion between fights, to detect a return to it.
import { isEnvCellId, worldX, worldY } from "../nav_frame.js";
import { distance } from "./trail.js";
import { healer } from "./economy.js";

const point = p => [worldX(p.objCellId, p.x), worldY(p.objCellId, p.y)];
const separation = ([x,y], [a,b]) => Math.hypot(x-a, y-b);
const field = g => ["hunt", "scout", "retrace", "revisit"].includes(g?.kind) &&
  !g.quest && !g.search && !g.nest && !g.investigation;
const scout = g => field(g) && g.kind === "scout" && !isEnvCellId(g.objCellId);

// A collision can leave the client turning in place even when preview
// finds a clear path. Require continuous immobility AND independent
// failures. Quiet exploration, successful fights and rest do not qualify.
export function fieldStranded(m, pose, live, hp) {
  if (!m.quests.earlyExit || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      m.assignment || m.withdrawing || m.pending || m.recoveringSince != null ||
      m.recallAfter > m.elapsed || m.elapsed - m.progress < 300000 ||
      !(hp?.max > 0 && hp.current >= hp.max * .55)) return false;
  const recent = m.roaming?.recent;
  if (!recent?.length || live.some(p => p.kind === "creature" && distance(pose, p) <= 24)) return false;
  const here = point(pose);
  let time = m.elapsed;
  for (let i = recent.length - 1; i >= 0 && m.elapsed - time < 180000; --i) {
    const p = recent[i];
    if (time - p.at > 8000 || separation(p.xy, here) > 1) return false;
    time = p.at;
  }
  if (m.elapsed - time < 180000) return false;
  const failed = Object.entries(m.places).filter(([key, row]) =>
    /^(scout|hunt|revisit):/.test(key) && row.at >= time && ["blocked", "timeout"].includes(row.outcome));
  return failed.length >= 4;
}

// The random frontier rotates every decision. A wall can block several
// adjacent destination tiles even when the exact goal is on cooldown.
// Remember a direction only after an actual stall and a failed detour.
function heading([x,y], goal) {
  const [u,v] = point(goal), d = Math.hypot(u-x, v-y);
  if (d >= 6) return [(u-x)/d, (v-y)/d];
}

export function blockedScout(m, pose, goal, outcome) {
  if (!m.roaming || !pose?.objCellId || isEnvCellId(pose.objCellId) || !scout(goal) ||
      !goal.attempts || !["blocked","timeout"].includes(outcome)) return;
  const here = point(pose), unit = heading(here, goal);
  if (!unit) return;
  const recent = (m.roaming.barriers || []).filter(b => m.elapsed < b.until);
  // Sliding along an impassable terrain edge may leave the failed goal
  // almost parallel to it. For a stall right at a 24 m cell boundary,
  // also test a short stretch of that line. Don't generalize inland
  // obstacles or a corner where the blocked side is ambiguous.
  const axes = [0,1].filter(i => Math.abs(here[i] - Math.round(here[i] / 24) * 24) <= .5 &&
    Math.abs(point(goal)[i] - here[i]) > 2);
  const axis = axes.length === 1 ? axes[0] : undefined;
  m.roaming.barriers = [...recent.slice(-3), { here, unit, axis, until: m.elapsed + 75000 }];
}

export function turnScout(options, m, pose) {
  const barriers = m.roaming?.barriers;
  if (!barriers?.length || !scout(options[0]) || !pose?.objCellId || isEnvCellId(pose.objCellId)) return options;
  const here = point(pose);
  const local = barriers.filter(b => m.elapsed < b.until && (separation(here,b.here) <= 14 ||
    (b.axis != null && Math.abs(here[b.axis] - b.here[b.axis]) <= 3 &&
      Math.abs(here[1-b.axis] - b.here[1-b.axis]) <= 36)));
  if (!local.length) return options;
  // Prefer the first equally eligible heading at least 75 degrees
  // from every obstruction. In a corner try the least similar one.
  const limit = Math.cos(75 * Math.PI / 180);
  let best = Infinity, next;
  for (const g of options) {
    if (!scout(g)) continue;
    const dir = heading(here, g);
    if (!dir) continue;
    const p = point(g);
    const similarity = Math.max(...local.map(({unit,axis,here: origin}) => {
      const score = dir[0]*unit[0] + dir[1]*unit[1];
      return axis != null && (p[axis] - origin[axis]) * Math.sign(unit[axis]) > 1 ? 2 + score : score;
    }));
    if (similarity < best) {
      best = similarity;
      next = g;
    }
    if (similarity <= limit) break;
  }
  if (!next || next === options[0]) return options;
  return [next, ...options.filter(g => g !== next)];
}

// At the edge of the wider hunting radius a second creature can draw
// the player away from the selected destination. When that drops the
// lock, navigation runs back into range. Require three actual new locks
// and no useful displacement, damage or target-health progress. Keep
// identities only on the live goal, never in the shared world model.
export function repeatedPull(goal, pose, target, now, hp, health, attacked) {
  if (!field(goal) || goal.kind !== "hunt" || goal.closeApproach) return;
  const metres = distance(pose, target);
  const prior = goal.pull;
  if (!target.guid || !(metres > 5) || attacked) {
    delete goal.pull;
    return;
  }
  if (!prior || prior.guid !== target.guid || now - prior.at > 12000 || distance(pose, prior.pose) > 5 ||
      hp < prior.hp || (health != null && prior.health != null && health < prior.health)) {
    goal.pull = { guid: target.guid, pose: { ...pose }, at: now, count: 1, hp, health };
    return;
  }
  prior.hp = hp;
  if (health != null) prior.health = health;
  if (++prior.count < 3) return;
  goal.closeApproach = true;
  delete goal.pull;
  return { elapsedMs: now - prior.at, metres, displacement: distance(pose, prior.pose),
    selected: goal.guid ? goal.guid === target.guid : undefined };
}

// Shrink only the acquisition perimeter. The VT layer still owns target
// eligibility, lock hysteresis, and the mechanics of an ongoing encounter.
export function fieldRange(normal, pose, goal, roaming, withdrawing = false) {
  if (isEnvCellId(pose?.objCellId)) return Math.min(normal, 3.5);
  if (withdrawing || roaming?.departing) return Math.min(normal, 4);
  if (!goal) return Math.min(normal, 12);
  if (goal.kind === "hunt" && pose && distance(pose, goal) <= 12) return Math.min(normal, 12);
  return Math.min(normal, 5);
}

// A sale trip chosen before a sudden health loss has no higher priority
// than a new one. Keep the counter in reach or an actual supply lead.
export function abandonOnWithdrawal(goal, pose) {
  if (!goal || goal.retreat) return false;
  if (goal.kind === "shop") {
    const d = distance(pose, goal);
    return d > 5 && !(d <= 180 && (goal.supplier || healer(goal)));
  }
  return ["hunt", "revisit", "retrace", "scout"].includes(goal.kind);
}

// At very low health even a familiar easy hunt can end the outing. Keep
// close interactions and nearby resupply available, then favor a heading
// that clears the current group without running into the next one.
export function retreatOptions(options, pose, live, m) {
  const close = options.filter(g => !field(g) && g.kind !== "hunt" && g.kind !== "recover" && g.distance <= 5);
  const supplies = options.filter(g => g.kind === "shop" && g.distance > 5 && g.distance <= 180 && (g.supplier || healer(g)));
  const threats = live.filter(p => p.kind === "creature" && !isEnvCellId(p.objCellId)).map(point);
  const [x, y] = point(pose);
  const scouts = options.filter(g => field(g) && g.kind === "scout" && !isEnvCellId(g.objCellId));
  const safety = new Map();
  for (const g of scouts) {
    const [a, b] = point(g);
    let clearance = 48;
    for (const p of threats) {
      for (const f of [.25, .5, .75, 1])
        clearance = Math.min(clearance, separation(p, [x + (a-x)*f, y + (b-y)*f]));
    }
    safety.set(g, clearance);
  }
  const rest = options.filter(g => g.kind === "recover" && !g.test?.parked);
  scouts.sort((a,b) => safety.get(b) - safety.get(a));
  const priority = [...close, ...supplies, ...rest];
  if (m && !priority.length && scouts.length > 1) {
    // A failed turn should not redirect the character into a group.
    // Only compare paths with almost the same minimum clearance.
    const best = safety.get(scouts[0]);
    const minimum = best < 12 ? best : Math.max(best * .9, best - 3);
    const safe = scouts.filter(g => safety.get(g) >= minimum);
    // A 48 m leg back into the last cluster can appear entirely clear
    // as soon as that cluster leaves the scan. Break close safety ties
    // using recent sightings and the path actually walked.
    if ((m.withdrawalOrigin || m.fatigue) && safe.length > 1) {
      const recent = Object.values(m.seen || {}).filter(p => p.kind === "creature" &&
        m.elapsed - p.at <= 30000 && !isEnvCellId(p.objCellId)).map(point);
      const past = (m.roaming?.recent || []).filter(p => m.elapsed - p.at <= 60000);
      const merit = new Map();
      for (const g of safe) {
        const to = point(g);
        const gap = Math.min(60,...recent.map(p => separation(to,p)),...threats.map(p => separation(to,p)));
        const novelty = Math.min(48,...past.map(p => separation(to,p.xy)));
        merit.set(g,gap + .25 * novelty);
      }
      safe.sort((a,b) => merit.get(b) - merit.get(a));
    }
    const [next] = turnScout(safe, m, pose);
    if (next && next !== scouts[0]) return [{ ...next, turned: next !== safe[0],
      clearance: safe[0] !== scouts[0] }, ...scouts.filter(g => g !== next)];
  }
  return [...priority, ...scouts];
}

export function observeRoaming(m, pose, ready, emit) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || m.recoveringSince != null) {
    delete m.roaming;
    return;
  }
  const s = m.roaming ??= { path: [] }, now = m.elapsed, here = point(pose);
  // The loop detector resets on separation. Preserve a second, bounded
  // history so that the next departure can see an earlier loop too.
  const recent = s.recent ??= [...s.path];
  if (!recent.length || now - recent.at(-1).at >= 5000) {
    recent.push({ at: now, xy: here });
    while (now - recent[0].at > 600000) recent.shift();
  }
  if (s.departing) {
    const metres = separation(s.center, here);
    if (ready && metres < 144 && now - s.started < 90000) return;
    s.departing = false;
    s.avoidUntil = now + 150000;
    if (metres >= 144) s.cleared = { center: s.center, until: now + 300000 };
    const clearance = olderClearance(s, now, here);
    emit("departure-result", { metres, elapsedMs: now - s.started,
      priorPathM: Number.isFinite(clearance) ? clearance : undefined,
      outcome: metres >= 144 ? "separated" : ready ? "timeout" : "interrupted" });
    s.path = [];
  }
  if (s.path.length && now - s.path.at(-1).at < 5000) return;
  s.path.push({ at: now, xy: here });
  while (s.path.length > 36) s.path.shift();
  if (!ready || s.avoidUntil > now || s.path.length < 30) return;
  const old = s.path.slice(0, -12);
  const returns = old.filter(p => separation(p.xy, here) < 32).length;
  if (returns < 2) return;
  const center = [0,1].map(i => s.path.reduce((n,p) => n + p.xy[i], 0) / s.path.length);
  if (s.path.some(p => separation(center, p.xy) > 112)) return;
  Object.assign(s, { center, started: now, departing: true });
  emit("departure", { returns, seconds: (now - s.path[0].at) / 1000 });
}

function olderClearance(s, now, xy) {
  let nearest = Infinity;
  for (const p of s.recent || []) {
    const age = now - p.at;
    if (age >= 150000 && age <= 600000) nearest = Math.min(nearest, separation(p.xy, xy));
  }
  return nearest;
}

function preferRoute(options, next) {
  if (!next || next === options[0]) return options;
  return [{ ...next, avoidedPath: true }, ...options.filter(g => g !== next)];
}

// Test the line to a destination. An endpoint beyond a recently cleared
// loop can send the character directly back through its middle.
function crosses(from, to, center, radius = 96) {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const f = ((center[0] - from[0]) * dx + (center[1] - from[1]) * dy) / (dx * dx + dy * dy);
  if (!(f > 0)) return false;
  return separation([from[0] + Math.min(f, 1) * dx, from[1] + Math.min(f, 1) * dy], center) < radius;
}

// A single hunt leg has a 30 s deadline. A speculative spawn across
// more than one landblock can win the ranking when scouting is parked.
// Retain the original choices if there is no viable local heading.
function fieldLegs(options, m, pose) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || !m.roaming) return options;
  const here = point(pose), cleared = m.roaming.cleared;
  const danger = m.withdrawalOrigin?.until > m.elapsed && point(m.withdrawalOrigin.pose);
  const reason = g => {
    if (!field(g) || g.guid || g.distance <= 12 || !g.objCellId || isEnvCellId(g.objCellId)) return;
    if (danger) {
      // A retrace follows actual corners, not a straight line to the
      // last reward. Spare a safe route passing around a danger zone.
      if (g.kind === "retrace" && g.trail?.length) {
        let from = here;
        for (let i = g.trail.length-2; i >= 0; i--) {
          const to = point(g.trail[i]);
          if (crosses(from,to,danger,48)) return "withdrawal";
          from = to;
        }
      } else if (crosses(here,point(g),danger,48)) return "withdrawal";
    }
    if (g.kind === "hunt" && g.distance > 192) return "long-hunt";
    if (cleared?.until > m.elapsed && g.kind !== "retrace" && crosses(here, point(g), cleared.center))
      return "recent-loop";
  };
  const passable = options.filter(g => !reason(g));
  if (passable.length === options.length || !passable.some(scout)) return options;
  if (passable[0] !== options[0]) passable[0] = { ...passable[0], diverted: reason(options[0]) };
  return passable;
}

export function roamOptions(options, m, pose) {
  options = fieldLegs(options, m, pose);
  const s = m.roaming;
  if (!options.length || !s || (!s.departing && !(s.avoidUntil > m.elapsed))) return options;
  // Do not displace urgent work, handoffs or an accepted assignment.
  const priority = g => !field(g) && (g.kind !== "shop" || g.priority >= 100 || g.distance < 5);
  if (s.departing && !priority(options[0])) {
    const outward = options.filter(scout);
    const value = g => {
      const p = point(g);
      const novelty = Math.min(...s.path.map(r => separation(r.xy, p)));
      return separation(s.center, p) + .6 * novelty + .3 * g.score;
    };
    if (outward.length) {
      outward.sort((a,b) => value(b) - value(a));
      const first = outward[0];
      const prior = olderClearance(s, m.elapsed, point(first));
      if (prior >= 48) return outward;
      // Prefer a comparably useful outward step. Never trade a full
      // step of separation for a detour away from the older trail.
      const radius = separation(s.center, point(first));
      const next = outward.find(g => value(g) >= value(first) - 36 &&
        separation(s.center, point(g)) >= radius - 24 &&
        olderClearance(s, m.elapsed, point(g)) >= prior + 24);
      return preferRoute(outward, next);
    }
  }
  // A nearby live encounter can still be used. Old spawn estimates,
  // past kills and the last-XP trail cannot pull us straight back.
  const away = options.filter(g => !field(g) || separation(s.center, point(g)) >= 112 ||
    (g.guid && g.distance <= 12));
  if (!away.length || !pose || !field(away[0]) || away[0].distance <= 12) return away.length ? away : options;
  const first = away[0], prior = olderClearance(s, m.elapsed, point(first));
  if (prior >= 48 || prior + 12 >= olderClearance(s, m.elapsed, point(pose))) return away;
  const next = away.find(g => field(g) && g.distance <= 120 && g.score >= first.score - 16 &&
    olderClearance(s, m.elapsed, point(g)) >= prior + 12);
  return preferRoute(away, next);
}
