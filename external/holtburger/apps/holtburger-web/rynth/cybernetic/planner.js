// Pure planning. Static rows are hypotheses. Only an observed GUID can become
// the target of an interaction, and a name alone never authorizes a transfer.
import { isEnvCellId, worldX, worldY, worldToOutdoorCell } from "../nav_frame.js";
import { findPath, findExitPath, toLegs, isUprightDoor, walkableExitDoor, edgeKey } from "../indoor_router.js";
import { needsShop, outOfKits, marketRoute } from "./economy.js";
import { utility, random } from "./memory.js";
import { distance } from "./trail.js";
import { productiveAreas } from "./grounds.js";
import { yieldBonus } from "./yields.js";
import { doorCost } from "./doors.js";
export { distance };

// Random outdoor frontiers have no authoritative elevation. The shared
// router evaluates horizontal arrival. NPCs and indoor goals still use Z.
export function distanceToGoal(pose, goal) {
  return distance(pose, goal.kind === "scout" && !isEnvCellId(goal.objCellId)
    ? { ...goal, z: pose.z } : goal);
}

export function tile(p) {
  return isEnvCellId(p.objCellId) ? String(p.objCellId)
    : [Math.floor(worldX(p.objCellId, p.x) / 24), Math.floor(worldY(p.objCellId, p.y) / 24)].join(",");
}

// A short alternative gets its own tile, visit history and utility.
// Never inherit the cooldown or prediction of an unreachable endpoint.
export function shortScout(pose, far, m) {
  const x = worldX(pose.objCellId, pose.x), y = worldY(pose.objCellId, pose.y);
  const dx = worldX(far.objCellId, far.x) - x, dy = worldY(far.objCellId, far.y) - y;
  const metres = Math.hypot(dx,dy);
  if (!(metres > 36)) return;
  const p = worldToOutdoorCell(x + 24*dx/metres, y + 24*dy/metres, pose.z);
  const dest = { ...p, objCellId: p.lb };
  const id = tile(dest);
  if (id === tile(pose)) return;
  const g = { ...dest, kind: "scout", key: "scout::" + id,
    priority: m.visits[id] ? -16 : 6, reward: 10, distance: 24, shortStep: true };
  g.score = utility(g, m, true);
  if (Number.isFinite(g.score)) return g;
}

export function advancement(stats, memory, loadout) {
  // ACE can grant skill XP, then invest it on the next server tick.
  if (memory.elapsed < memory.creditAfter) return;
  const choices = [];
  // A Soldier's Endurance also buys half a point of Health and one of
  // Stamina per rank. Quickness and Coordination both feed Melee Defense.
  // Use observed marginal XP prices, never spend a wiki estimate.
  const geared = loadout && memory.quests.earlyExit && stats.skills?.[44]?.training === 3;
  const shield = stats.skills?.[48];
  const capped = shield && loadout?.shieldAL > 0 &&
    shield.current >= loadout.shieldAL * (shield.training === 3 ? 1 : 2);
  const choicesByBuild = geared ? [
    ["skills", 44, 3], ["skills", 6, 4], ["skills", 48, capped ? 0 : 1],
    ["skills", 52, stats.skills[52]?.current < stats.skills[44].current ? .55 : 0],
    ["vitals", 1, 2.5], ["attributes", 2, 1.8], ["attributes", 3, .8],
    ["attributes", 1, memory.burdenHold ? 4 : 1.5], ["attributes", 4, 1.5],
    ["skills", 21, loadout.kits ? 1 : .4], ["vitals", 3, .35],
  ] : [
    ["skills", 44, 3], ["skills", 6, 3], ["skills", 48, 1], ["vitals", 1, 2],
    ["attributes", 1, memory.burdenHold ? 4 : 1], ["attributes", 4, 1], ["skills", 21, 1], ["vitals", 3, 1],
  ];
  for (const [group, id, weight] of choicesByBuild) {
    if (!weight) continue;
    const row = stats[group]?.[id];
    if (!Number.isFinite(row?.ranks) || (group === "skills" && row.training < 2)) continue;
    const key = group + ":" + id;
    if (memory.cooldown[key] > memory.elapsed) continue;
    if (row.nextCost > 0 && row.nextCost <= stats.unspentXp) {
      choices.push({ key, group, id, before: row.ranks, cost: row.nextCost, price: row.nextCost / weight });
    }
  }
  return choices.sort((a, b) => a.price - b.price)[0];
}

// An indoor vendor can be visible from the street through a wall or a
// low window. Only cross the boundary via a measured, walkable opening.
function street(graph, cell, excludeEdges, approachFrom, avoid) {
  if (!graph) return null;
  // Sanamar has 1.83 m openings with 1.14 m sills. Filter these *before*
  // the search so it can walk through the next room to a real entrance.
  const grounded = new Map(graph);
  for (const [id, node] of graph) {
    if (!node.exits?.length) continue;
    const floor = node.floorZMin ?? node.pos.z;
    const doors = (node.doors || []).filter(d => !node.exits.includes(d.other) ||
      (walkableExitDoor(d) && Number.isFinite(d.height) && Math.abs(d.bottom - floor) <= .45));
    const exits = node.exits.filter(other => doors.some(d => d.other === other));
    grounded.set(id, { ...node, doors, exits });
  }
  const exit = findExitPath(grounded, cell, { bodySized: true, excludeEdges });
  if (!exit?.exitDoor) return null;
  let best;
  const sensed = [...grounded.values()].some(n => n.doors?.some(d => d.passage));
  const exits = sensed ? [...grounded.keys()].filter(id => grounded.get(id).exits?.length) : [exit.exitCell];
  for (const exitCell of exits) {
    const room = grounded.get(exitCell);
    const path = sensed ? findPath(grounded, cell, exitCell, { bodySized: true, excludeEdges,
      edgePenalty: (a,b) => doorCost(grounded,a,b) }) : exit.path;
    if (!path) continue;
    let travel = 0;
    for (let i = 1; i < path.length; i++) {
      const a = grounded.get(path[i-1]).pos, b = grounded.get(path[i]).pos;
      travel += Math.hypot(a.x-b.x,a.y-b.y) + doorCost(grounded,path[i-1],path[i]);
    }
    // The healer's two doors lead to the SAME outdoor cell. Rank the
    // actual openings, preserving the selected polygon for both leg lists.
    for (const door of room.doors) {
      if (!room.exits.includes(door.other)) continue;
      const { at, normal, bottom } = door;
      const scale = 2.5 / Math.hypot(normal.x, normal.y);
      if (!Number.isFinite(scale)) continue;
      const outside = worldToOutdoorCell(at.x + normal.x * scale, at.y + normal.y * scale, bottom);
      const point = { ...outside, objCellId: outside.lb };
      const retry = avoid && distance(avoid, point) < 1;
      const score = travel + (door.passage?.cost ?? 0) +
        (approachFrom ? distance(approachFrom, point) : 0) + (retry ? 1000 : 0);
      if (!best || score < best.score)
        best = { path, exitCell, exitDoor: door, outside: { ...outside, arriveM: 1 }, score };
    }
  }
  return best ?? null;
}

// Prefer the opening we actually crossed, even after a shop transaction
// replaced the original goal. The other door can lead to the same cell.
function wayOut(graph, pose, memory) {
  const p = memory.streetPose, failed = memory.blockedExit;
  const from = p && memory.elapsed - p.at < 600000 && distance(pose, p) < 24 ? p : null;
  const avoid = failed && memory.elapsed - failed.at < 300000 ? failed : null;
  return street(graph, pose.objCellId, null, from, avoid);
}

// A one-way drop can leave the arrival portal visible upstairs. Require
// a known portal with no walkable path, no outdoor exit, and evidence
// that every reachable cell was explored or repeatedly attempted.
export function sealedFloor(graph, pose, memory, live) {
  const cell = pose?.objCellId;
  if (!memory.quests.earlyExit || !isEnvCellId(cell) || !graph?.has(cell) ||
      memory.elapsed - memory.progress < 300000 || memory.recallAfter > memory.elapsed ||
      memory.assignment || memory.pending || memory.recoveringSince != null ||
      live.some(p => p.kind === "creature")) return false;
  const portals = live.filter(p => p.kind === "portal" && p.objCellId >>> 16 === cell >>> 16);
  const path = id => findPath(graph, cell, id, { bodySized: true });
  if (!portals.length || portals.some(p => !graph.has(p.objCellId) || path(p.objCellId)) ||
      wayOut(graph, pose, memory)) return false;
  let tried = false;
  for (const id of graph.keys()) {
    if (id === cell || memory.visits[id]) continue;
    const row = memory.places["scout::" + id];
    if (row && (row.streak >= 3 || row.success >= 3)) {
      if (row.at > memory.progress && memory.elapsed - row.at < 180000 && path(id)) tried = true;
      continue;
    }
    if (path(id)) return false;
  }
  return tried;
}

// A shop can remain physically closed despite an acknowledged use.
// Limit recall to a repeated failure at the current exit.
export function stranded(graph, pose, memory) {
  if (!memory.quests.earlyExit || !isEnvCellId(pose.objCellId) ||
      memory.elapsed - memory.progress < 300000 || memory.recallAfter > memory.elapsed) return false;
  const exit = wayOut(graph, pose, memory);
  if (!exit) return false;
  const point = { ...exit.outside, objCellId: exit.outside.lb };
  const site = memory.places["leave::" + tile(point)];
  return !!site && site.streak >= 3 && ["blocked", "timeout"].includes(site.outcome)
    && site.at > memory.progress && memory.elapsed - site.at <= 300000;
}

// Some merchants stand directly behind an open counter. Stop on the
// pavement and try a normal use from there. Never walk over the sill.
function counter(graph, vendor, pose) {
  const room = graph?.get(vendor.objCellId);
  if (!room?.exits?.length || vendor.skipCounter) return null;
  const floor = room.floorZMin ?? room.pos.z;
  for (const door of room.doors || []) {
    if (!room.exits.includes(door.other) || !isUprightDoor(door)) continue;
    const { normal, at, bottom, height } = door;
    if (!(bottom - floor >= .75 && bottom - floor <= 1.4 && bottom + height > floor + 1.8)) continue;
    const h = Math.hypot(normal.x, normal.y);
    const nx = normal.x / h, ny = normal.y / h;
    const dx = at.x - worldX(vendor.objCellId, vendor.x), dy = at.y - worldY(vendor.objCellId, vendor.y);
    const behind = nx * dx + ny * dy;
    if (!(behind > 0 && Math.abs(nx * dy - ny * dx) < .3)) continue;
    // A deeper counter needs a closer stop. Leave room for the 0.6 m
    // MoveTo stopping distance within the normal 2.7 m shop range.
    const step = behind < 1 ? 1.2 : 2.04 - behind;
    if (step < .4 || (behind >= 1 && Math.abs(vendor.z - floor) > .2)) continue;
    const post = { ...worldToOutdoorCell(at.x + nx * step, at.y + ny * step, floor), counter: true, arriveM: .5 };
    // The street grid is four metres across. Its final diagonal can
    // graze a narrow window. Approach a recessed counter straight on
    // without sending someone already at the sill away again.
    if (behind < 1 || distance(pose, { ...post, objCellId: post.lb }) < 4) return [post];
    const approach = worldToOutdoorCell(at.x + nx * 4.5, at.y + ny * 4.5, floor);
    return [{ ...approach, arriveM: .75 }, post];
  }
  return null;
}

export function route(graph, pose, goal, excludeEdges) {
  const edgePenalty = (a,b) => doorCost(graph,a,b);
  if (goal.kind === "retrace") {
    return goal.trail.slice(0, -1).reverse().map(p =>
      ({ lb: p.objCellId, x: p.x, y: p.y, z: p.z, arriveM: 1.5 }));
  }
  const end = { lb: goal.objCellId, x: goal.x, y: goal.y, z: goal.z, arriveM: goal.destination ? .35 : 1.6 };
  if (!isEnvCellId(pose.objCellId)) {
    if (!isEnvCellId(goal.objCellId)) return [end];
    if (goal.kind !== "shop" && !goal.enter) return null;
    const window = goal.kind === "shop" && counter(graph, goal, pose);
    if (window) return window;
    const entry = street(graph, goal.objCellId, excludeEdges, pose, goal.avoidEntrance);
    if (!entry) return null;
    const path = findPath(graph, entry.exitCell, goal.objCellId, { bodySized: true, excludeEdges, edgePenalty });
    if (!path) return null;
    // Build the doorway sequence together. Two faces of a thin vestibule
    // can be closer together than the router's usual approach distance.
    const inward = toLegs(graph, path.reverse(), { doorways: true, exitDoor: entry.exitDoor }).reverse();
    return [entry.outside, ...inward, end];
  }
  if (!graph) return null;
  if (goal.kind === "leave") {
    const exit = street(graph, pose.objCellId, excludeEdges, goal);
    return exit && [...toLegs(graph, exit.path, { doorways: true, exitDoor: exit.exitDoor }), exit.outside];
  }
  let path = findPath(graph, pose.objCellId, goal.objCellId, { bodySized: true, excludeEdges, edgePenalty });
  // The Hub starts in a loft. Its open shaft connects the upper and
  // lower cells at the same horizontal centre. Never plan its reverse.
  if (!path && pose.objCellId >>> 16 === 0x8a02 && goal.objCellId >>> 16 === 0x8a02 && pose.z > goal.z + 4) {
    const shafts = [[0x8a020211, 0x8a0201c9], [0x8a0201c1, 0x8a02015f]];
    const descent = findPath(graph, pose.objCellId, goal.objCellId,
      { bodySized: true, excludeEdges, edgePenalty, walkableOverrides: new Set(shafts.map(([a, b]) => edgeKey(a, b))) });
    if (descent && shafts.every(([top, below]) =>
        !descent.some((a, k) => a === below && descent[k + 1] === top))) path = descent;
  }
  if (!path) return null;
  if (goal.kind === "shop") return [...toLegs(graph, path, { doorways: true, lastCentre: false }), end];
  if (path.some((id,i) => i && doorCost(graph,path[i-1],id)))
    return [...toLegs(graph, path, { doorways: true, lastCentre: false }),end];
  const legs = toLegs(graph, path).slice(1).map(l => ({ ...l, arriveM: 1.65 }));
  if (goal.kind !== "scout" || !legs.length) legs.push(end);
  return legs;
}

// Move across the line of travel, then resume past the point of contact.
// Samuel in the Academy can block the straight line to an already-open door.
export function sidestep(pose, leg, attempt) {
  const dx = worldX(leg.lb, leg.x) - worldX(pose.objCellId, pose.x);
  const dy = worldY(leg.lb, leg.y) - worldY(pose.objCellId, pose.y);
  const d = Math.hypot(dx, dy) || 1;
  const side = attempt % 2 ? -2.5 : 2.5;
  return { lb: pose.objCellId, x: pose.x - side * dy / d, y: pose.y + side * dx / d,
    z: pose.z, arriveM: 1.4, timeoutMs: 3500 };
}

export function shoppingDelay(memory) {
  let failed = 0, paid = 0;
  const attempts = [];
  for (const [key, row] of Object.entries(memory.places)) {
    if (!key.startsWith("shop:") || memory.elapsed - row.at > 300000) continue;
    if (row.outcome === "success") paid = Math.max(paid, row.at);
    if (["blocked", "timeout", "unreachable"].includes(row.outcome)) attempts.push(row.at);
  }
  for (const at of attempts) if (at > paid) failed++;
  return failed >= 2;
}

export function goals({ pose, live, atlas, memory, graph, items, stats, adaptive, room, academy, exitRefs, facts, nearbyRangeM,
  seekXp = false, limitTravel = false, yields = null }) {
  const result = [];
  const q = memory.quests;
  const indoor = isEnvCellId(pose.objCellId);
  // Scan range is independent of combat acquisition. A moving creature can
  // cross the edge between scans, so leave a margin and cap the inference
  // at the normal scan size even on clients that track a larger area.
  const scanned = Number.isFinite(nearbyRangeM) ? Math.min(60, nearbyRangeM) - 6 : 0;
  const shop = needsShop(items, memory, room) && (!q.training || q.wasp || !indoor);
  // One unreachable merchant can lead straight to a second and third,
  // even with a full supply of kits. Keep observed in-reach stock usable.
  const delayed = shop && adaptive && limitTravel && !indoor && shoppingDelay(memory);
  // The Sanamar lifestone is about 135 m from the healer. A character
  // returning with no kit never saw the shop under the usual 120 m cap.
  const resupply = adaptive && shop && q.earlyExit && outOfKits(room, items);
  const injured = adaptive && q.earlyExit && !indoor && stats.vitals[1]?.current < stats.vitals[1]?.max * .4;
  // The ACC claim suggests a tutorial exit. The offer itself is verified
  // by a new token in inventory. Restrict handoff to the four Academy NPCs.
  const exitToken = items.find(i => i.wcid === 29335);
  const tryExit = indoor && !q.earlyExit && (academy === "exit" ||
    (academy === "auto" && exitRefs?.length && (q.exitOffer || memory.elapsed - memory.progress >= 120000)));
  const token = items.find(i => i.wcid === 12709);
  const wing = items.find(i => i.wcid === 13089);
  const add = (p, kind, priority, reward, extra = {}) => {
    const key = kind + ":" + (p.wcid || "") + ":" + tile(p);
    const g = { ...p, kind, priority, reward, key, distance: distance(pose, p), ...extra };
    if (adaptive && kind === "shop") {
      const last = memory.places[key]?.failedEntrance;
      if (last && memory.elapsed - last.at < 1800000) g.avoidEntrance = last;
    }
    g.score = utility(g, memory, adaptive);
    if (Number.isFinite(g.score)) result.push(g);
  };
  const locations = new Set();
  // Try returning to a nearby productive area during a dry spell. A
  // position is evidence of past activity, never an interaction target.
  if (adaptive && (seekXp || delayed || memory.elapsed - memory.progress >= 120000)) {
    const danger = memory.danger;
    const nearby = productiveAreas(memory.grounds, pose, memory.elapsed);
    const outer = !nearby.length && limitTravel && (delayed || memory.elapsed - memory.progress >= 120000);
    const patches = outer ? productiveAreas(memory.grounds, pose, memory.elapsed, 360) : nearby;
    for (const p of patches) {
      if (danger?.until > memory.elapsed && distance(danger.pose, p) < 35) continue;
      add(p, "revisit", outer ? 62 : 40, 20, outer ? { extended: true } : {});
    }
  }
  const hasReturn = result.some(g => g.kind === "revisit");
  if (adaptive && memory.trail?.length > 1 && memory.elapsed - memory.progress >= 300000 &&
      distance(pose, memory.trail[0]) > 20)
    add(memory.trail[0], "retrace", 130, 20, { trail: memory.trail });
  // Keep the observed location and identity. Attach a prior only on an
  // exact WCID/name join. Memory rows lack the release's provenance tag.
  const local = new Map(atlas.filter(row => row.via).map(row => [row.wcid, row]));
  for (const observation of [...live, ...atlas]) {
    const fact = facts?.get(observation.wcid) || local.get(observation.wcid);
    const match = fact && fact.name === observation.name &&
      (fact.kind === observation.kind || (fact.kind === "npc" && observation.kind === "other"));
    const p = match ? { level: fact.level, difficulty: fact.difficulty, family: fact.family,
      behavior: fact.behavior, via: fact.via, ...observation } : observation;
    const id = p.wcid + ":" + tile(p);
    if (locations.has(id)) continue;
    const market = shop && p.kind === "vendor" && marketRoute(p, "shop:" + id, distance(pose, p), room,
      adaptive ? memory : undefined, items);
    const shopLimit = market?.buyer ? 240 : resupply ? 180 : 120;
    if (indoor !== isEnvCellId(p.objCellId) &&
        (indoor || !market || distance(pose, p) > shopLimit)) continue;
    locations.add(id);
    if (tryExit && [29317, 29324, 29325, 29326].includes(p.wcid) && p.name === "Jonathan") {
      if (exitToken) add(p, "give", 200, 100, { quest: "earlyExit", item: exitToken.guid, refs: exitRefs });
      else if (!q.exitOffer) add(p, "talk", 195, 80, { quest: "exitOffer", refs: exitRefs });
    }
    if (market) {
      const { priority, supplier, buyer } = market;
      // Cap speculative shopping at one minute of estimated travel.
      // A 285 m approach did pay, but longer atlas trips consumed
      // multiple minutes across both towns without a single trade.
      if (priority && (!delayed || (p.guid && distance(pose, p) <= 5)) &&
          !((limitTravel || injured) && !p.guid && distance(pose, p) > 300) &&
          (!hasReturn || priority >= 100 || distance(pose, p) <= 24))
        add(p, "shop", priority, 10, { supplier, buyer, skipCounter: memory.counterAfter?.[p.wcid] > memory.elapsed });
    }
    if (p.wcid === 29320 && token && !q.training)
      add(p, "give", 160, 100, { item: token.guid, quest: "training" });
    if (p.wcid === 31061 && q.training && !q.central) add(p, "portal", 160, 60, { quest: "central" });
    if (p.wcid === 30995 && q.central && !q.wasp) {
      if (wing) add(p, "give", 160, 100, { item: wing.guid, quest: "wasp" });
      else if (!q.foreman) add(p, "talk", 150, 60, { quest: "foreman" });
    }
    if (p.kind === "creature") {
      // A nearby remembered spawn absent from the current scan has no
      // live target. Do not walk back to its old coordinates after combat.
      if (p.wcid === 12704 && (wing || q.wasp)) continue;
      if (p.wcid === 12698 && (q.training || token)) continue;
      const quest = p.wcid === 12698 || (p.wcid === 12704 && q.foreman && !wing && !q.wasp);
      if (adaptive && q.earlyExit && !indoor && !p.guid) {
        const radius = !quest && p.at != null ? Math.max(28, scanned) : 28;
        if (distance(pose, p) < radius) continue;
        // Backing away beyond scan range cannot make an old sighting
        // new again. The same creature type may return to the same
        // tile, so accept a later observation or a live sighting at once.
        const checked = memory.places["hunt:" + id];
        if (!quest && p.at != null && checked && p.at <= checked.at &&
            memory.elapsed - checked.at < 240000 && ["success", "dry"].includes(checked.outcome)) continue;
      }
      // A remembered cow behind a Holtburg shop drew the character
      // through the same doorway repeatedly. Once the player is close
      // enough to see it, require a fresh sighting after a failed walk.
      if (limitTravel && !p.guid && p.at != null && memory.elapsed - p.at > 30000 &&
          distance(pose, p) <= 48 && memory.places["hunt:" + id]?.streak) continue;
      if (p.level && p.level > Math.max(5, stats.level + 3)) continue;
      const expected = p.level || stats.level;
      const need = stats.vitals[1]?.current / stats.vitals[1]?.max;
      const hard = ["Hard", "Elite", "Legendary"].includes(p.difficulty);
      const ranged = ["Magic", "Missile", "Mixed"].includes(p.behavior);
      const hazard = adaptive && memory.danger;
      const recentLoss = hazard && memory.elapsed < hazard.until && distance(hazard.pose, p) < 35;
      const risk = Math.max(0, expected - stats.level) * 5 + (need < .4 ? 40 : 0)
        + (recentLoss ? 35 : 0)
        + (hard ? 20 : 0) + (ranged && need < .7 ? 10 : 0);
      const bonus = q.earlyExit && !quest ? yieldBonus(yields, p.wcid) : 0;
      add(p, "hunt", (quest ? 100 : p.guid ? 40 : 25) - risk + bonus, 14 + expected,
        bonus ? { yieldBonus: bonus } : {});
    }
    if (p.kind === "portal" && p.wcid !== 31061 && /^(Exit to |Outer Courtyard)/i.test(p.name))
      add(p, "portal", q.wasp ? 60 : 10, 22);
  }
  // Wait until eligibility checks have ruled out excessive levels,
  // failed sites and stale targets. Never give up a shop for a
  // creature the character cannot approach.
  if (seekXp && (hasReturn || result.some(g => g.kind === "hunt" && g.guid && g.distance <= 72)))
    for (let i = result.length - 1; i >= 0; i--)
      if (result[i].kind === "shop" && result[i].distance > 72) result.splice(i, 1);
  if (indoor && graph) {
    const exit = q.earlyExit && wayOut(graph, pose, memory);
    if (exit) add({ ...exit.outside, objCellId: exit.outside.lb }, "leave", 32, 10);
    for (const [id, node] of graph) {
      if (memory.visits[id] || id === pose.objCellId) continue;
      const p = { objCellId: id, x: node.pos.x - worldX(id, 0), y: node.pos.y - worldY(id, 0), z: node.pos.z };
      if (distance(p, pose) >= 6) add(p, "scout", 4, 8);
    }
  } else if (!indoor) {
    const angle = random(memory) * Math.PI * 2;
    for (let i = 0; i < 12; i++) {
      const a = angle + i * Math.PI / 6;
      const p = worldToOutdoorCell(worldX(pose.objCellId, pose.x) + 48 * Math.cos(a),
        worldY(pose.objCellId, pose.y) + 48 * Math.sin(a), pose.z);
      const dest = { ...p, objCellId: p.lb };
      add(dest, "scout", memory.visits[tile(dest)] ? -10 : 12, 10);
    }
  }
  return result.sort((a, b) => b.score - a.score);
}
