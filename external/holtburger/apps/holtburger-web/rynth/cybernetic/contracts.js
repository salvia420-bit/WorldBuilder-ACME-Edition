// An NPC reply about the quarry, the server's personal counter, and a
// reward receipt are separate observations. A nearby kill alone proves
// none of them. Hold at most one assignment to disambiguate feedback.
import { distance } from "./trail.js";

const words = name => name.toLowerCase().replace(/s$/, "").split(/[^a-z0-9]+/).filter(Boolean);
const mentions = (text, noun) => {
  const tokens = new Set(text.toLowerCase().split(/[^a-z0-9]+/).map(w => w.replace(/s$/, "")));
  return words(noun).every(w => tokens.has(w));
};

export function hearContract(c, text) {
  const m = c.memory, p = m.pending;
  if (p?.contract && text.startsWith(p.name + " tells you,") && mentions(text, p.contract.target))
    p.accepted = true;
  const task = m.assignment;
  if (!task) return;
  const match = /^You have killed (\d+) (.+?)(?:\.|!|$)/i.exec(text);
  if (match && mentions(match[2], task.target) && +match[1] > task.progress && +match[1] <= task.count) {
    task.progress = +match[1];
    task.last = c.now;
    c.emit("contract-count", { subject: task.subject, progress: task.progress });
  }
  if (p?.contract?.report && /^You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
}

export function acceptContract(c, order) {
  if (!order.contract) return;
  const { subject, report } = order.contract, m = c.memory;
  if (report) {
    m.metrics.rewards++;
    c.emit("contract-completed", { subject, gain: m.lastXp - order.before });
    delete m.assignment;
  } else {
    m.assignment = { ...order.contract, progress: 0, at: c.now, last: c.now, deaths: m.metrics.deaths };
    c.emit("contract-accepted", { subject, wcid: order.contract.contact, target: order.contract.target });
  }
}

export function contractSteps(rules, inputs, candidates, actor, add, aims, have) {
  const { memory: m, pose } = inputs;
  for (const r of rules.contracts || []) {
    const { subject, value, refs } = r;
    const task = m.assignment;
    if (m.quests["report:" + subject] || task && task.subject !== subject || m.level < value.minimum ||
        (m.contractAfter?.[subject] > m.elapsed && m.level <= m.contractLevel?.[subject])) continue;
    const start = "accept:" + subject, done = "report:" + subject, complete = "quota:" + subject;
    const npc = actor(p => p.name === value.npc && p.wcid === (task?.contact ?? value.contact));
    const hunts = candidates.filter(g => g.kind === "hunt" && value.quarry.includes(g.wcid) && g.name === value.target);
    if (task) {
      have.add(start);
      if (task.progress >= task.count) have.add(complete);
    }
    if (npc) {
      const talk = (quest, report) => ({
        ...npc, kind: "talk", key: "talk:" + npc.wcid + ":" + quest, quest, refs, distance: distance(pose, npc),
        contract: { subject, contact: npc.wcid, count: value.count, target: value.target, report },
      });
      if (!task) add(talk(start, false), [], start);
      add(talk(done, true), [complete], done);
    }
    if (!have.has(complete)) {
      for (const hunt of hunts) add({ ...hunt, refs }, [start], complete);
      // Re-plan after each receipt. One successful approach cannot replace
      // a missing quota. Continue only while there is evidence of progress.
      if (task && hunts.length) aims.push({ effect: complete, motive: "progression", confidence: .8 });
    }
    if (npc) aims.push({ effect: done, motive: "progression", confidence: task ? .9 : .5,
      xp: value.reward / Math.max(1, value.count - (task?.progress || 0)), bonus: have.has(complete) ? 120 : 0 });
  }
}

export function reviewContract(c) {
  const m = c.memory, task = m.assignment;
  if (!task || m.pending || task.progress >= task.count) return;
  if (c.now - task.last < 180000 && m.metrics.deaths - task.deaths < 2) return;
  (m.contractAfter ??= {})[task.subject] = c.now + 600000;
  (m.contractLevel ??= {})[task.subject] = m.level;
  c.emit("contract-deferred", { subject: task.subject, progress: task.progress, elapsedMs: c.now - task.at });
  delete m.assignment;
}
