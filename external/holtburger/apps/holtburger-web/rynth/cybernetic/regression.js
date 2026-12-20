// Regression planning over grounded operators. Regress the desired world
// state through all producers, including their delete effects. A plan is a
// hypothesis. Dispatch only its first action and observe before planning again.
export function solve(have, actions, objective, budget = 256) {
  const queue = [{ need: new Set(objective), steps: [], cost: 0 }];
  const best = new Map();
  // Equivalent prerequisites often arise in every ordering of a
  // collection. Queue each cheapest state once, even before expansion.
  const queued = new Map();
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
      const state=JSON.stringify([...need].sort());
      if (best.has(state) || queued.get(state)<=cost) continue;
      queued.set(state,cost);
      queue.push({ need, steps: [op, ...node.steps], cost });
    }
  }
}
