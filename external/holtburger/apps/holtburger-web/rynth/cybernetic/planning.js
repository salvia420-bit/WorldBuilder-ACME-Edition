import { isEnvCellId } from "../nav_frame.js";
import { contractSteps } from "./contracts.js";
import { distance } from "./trail.js";
import { supplyKey, trinket } from "./fieldwork.js";

// Regression planning over grounded operators. Regress the desired world
// state through all producers, including their delete effects. A plan is a
// hypothesis. Dispatch only its first action and observe before planning again.
export function solve(have, actions, objective, budget = 256) {
  const queue = [{ need: new Set(objective), steps: [], cost: 0 }];
  const best = new Map();
  while (queue.length && budget-- > 0) {
    queue.sort((a, b) => b.cost - a.cost);
    const node = queue.pop();
    const key = JSON.stringify([...node.need].sort());
    if (best.has(key)) continue;
    best.set(key, node.cost);
    if ([...node.need].every(p => have.has(p))) return node;
    for (const op of actions) {
      if (!op.add.some(p => node.need.has(p)) || op.remove?.some(p => node.need.has(p) && !op.add.includes(p))) continue;
      const cost = node.cost + (op.cost ?? 1);
      if (!Number.isFinite(cost) || cost < node.cost) continue;
      const need = new Set(node.need);
      for (const p of op.add) need.delete(p);
      for (const p of op.need || []) need.add(p);
      queue.push({ need, steps: [op, ...node.steps], cost });
    }
  }
}

const owns = name => "owns:" + name;
const same = (a, b) => a?.wcid === b.wcid && a.name === b.name;
const choice = (p, kind, quest, pose, rule, item) => ({
  ...p, kind, quest, item: item?.guid, key: [kind, p.wcid, quest].join(":"),
  distance: distance(pose, p), refs: rule.refs,
});

// The exchange, unlock, gift and loot actuators retain the identity checks
// of the field trials. An ambiguous name or an unsupported reward only
// supplies a research lead. It cannot authorize an inventory transfer.
export function missions(rules, { pose, memory: m, live, atlas, items, room }, candidates) {
  const have = new Set(items.filter(i => !i.equipMask).map(i => owns(i.name)));
  const actions = [], aims = [];
  const indoor = isEnvCellId(pose.objCellId), q = m.quests;
  const actor = match => {
    const expected = atlas.filter(p => p.kind === "npc" && p.via && match(p) &&
      indoor === isEnvCellId(p.objCellId) && distance(p, pose) <= 260)
      .sort((a, b) => distance(pose, a) - distance(pose, b))[0];
    if (!expected) return;
    return live.find(p => same(p, expected) && p.kind === "other" && distance(p, expected) < 15) || expected;
  };
  function add(g, need, effect, remove = []) {
    if (!g || m.cooldown[g.key] > m.elapsed) return;
    actions.push({ g, need, add: [effect], remove, cost: 1 + g.distance / 25 + (m.places[g.key]?.streak || 0) * 3 });
  }
  for (const r of rules.offers) {
    if (r.predicate === "offersExit" && indoor && !q.earlyExit) {
      const npc = actor(p => p.name === r.subject);
      if (!npc || ![29317, 29324, 29325, 29326].includes(npc.wcid) || r.token.wcid !== 29335) continue;
      const token = items.find(i => same(i, r.token) && !i.equipMask);
      const proven = rules.evidence.some(e => same(e, npc) && e.predicate === "transferWithArrival");
      const precedent = rules.evidence.find(e => same(e, npc) && e.predicate === "xpDuringTransfer");
      if (!q.exitOffer) add(choice(npc, "talk", "exitOffer", pose, r), [], owns(r.value));
      add(choice(npc, "give", "earlyExit", pose, r, token), [owns(r.value)], "arrival", [owns(r.value)]);
      aims.push({ effect: "arrival", motive: "mobility", confidence: proven ? 1 : .55, xp: precedent?.value, bonus: token ? 120 : 0 });
    }
    if (r.predicate === "turnIn") {
      const npc = actor(p => p.name === r.value.npc);
      if (!npc) continue;
      // Bind an existing transfer or a unique, non-wearable trophy.
      const item = items.find(i => !i.equipMask && i.name === r.subject);
      const training = npc.wcid === 29320 && r.subject === "Academy Token";
      if (training && q.training) continue;
      if (!training && (!r.input || (item && (!same(item, r.input) || item.validLocations ||
          item.attuned || item.bonded || m.loot?.[item.guid] !== item.wcid || item.stackSize !== 1)))) continue;
      if (training && item && item.wcid !== 12709) continue;
      const effect = "turnIn:" + r.subject;
      if (q[effect] || m.submitted?.[effect]) continue;
      const g = choice(npc, "give", training ? "training" : effect, pose, r, item);
      if (!training) g.trade = { input: r.input, xp: r.value.xp };
      add(g, [owns(r.subject)], effect, [owns(r.subject)]);
      for (const hunt of candidates.filter(p => p.kind === "hunt" && r.drops.includes(p.name)))
        add({ ...hunt, refs: r.refs }, [], owns(r.subject));
      aims.push({ effect, motive: "progression", confidence: .65, xp: r.value.xp, bonus: item ? 130 : 0 });
    }
    if (!q.earlyExit || indoor || !(room?.main?.free >= 1 && room.freeItemSlots >= 2)) continue;
    if (r.predicate === "exchange" && !q.pathKey) {
      const token = items.find(i => same(i, r.input) && !i.equipMask);
      const npc = actor(p => p.name.startsWith(r.value.role + " "));
      if (!npc || !token || token.wcid !== 33613 || ![33596,33614,33615,33616].includes(npc.wcid)) continue;
      const g = choice(npc, "exchange", "pathKey", pose, r, token);
      g.input = r.input;
      add(g, [owns(r.subject)], owns(r.value.product), [owns(r.subject)]);
      aims.push({ effect: owns(r.value.product), motive: "equipment", confidence:
        rules.evidence.some(e => same(e, npc) && e.predicate === "exchangesFor" && e.value.name === r.value.product) ? .95 : .55 });
    }
    if (r.predicate === "retrieve" && !q.pathLoot && !items.some(trinket) && trinket(r.product)) {
      const chest = live.find(p => p.kind === "other" && r.containers.some(i => same(p, i)));
      const key = items.find(supplyKey);
      if (chest) {
        const g = choice(chest, "chest", "pathLoot", pose, r, q.pathUnlocked ? null : key);
        g.container = { name: chest.name, wcid: chest.wcid };
        add(g, q.pathUnlocked ? [] : [owns(r.value.key)], owns(r.subject));
        aims.push({ effect: owns(r.subject), motive: "equipment", confidence: .95, bonus: 65 });
      }
    }
  }
  if (q.earlyExit) contractSteps(rules, { pose, memory: m }, candidates, actor, add, aims, have);
  const proposals = [];
  for (const aim of aims) {
    const plan = solve(have, actions, [aim.effect]);
    if (!plan?.steps.length) continue;
    const g = plan.steps[0].g;
    if (!g.item && (["give", "exchange"].includes(g.kind) || (g.kind === "chest" && !q.pathUnlocked))) continue;
    proposals.push({ ...g, investigation: { ...aim, cost: plan.cost,
      plan: plan.steps.map(s => ({ action: s.g.kind, name: s.g.name, need: s.need, produces: s.add })) } });
  }
  return proposals;
}
