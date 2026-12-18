// An NPC reply about the quarry, the server's personal counter, and a
// reward receipt are separate observations. A nearby kill alone proves
// none of them. Hold at most one assignment to disambiguate feedback.
import { distance } from "./trail.js";

const words = name => name.toLowerCase().replace(/s$/, "").split(/[^a-z0-9]+/).filter(Boolean);
const mentions = (text, noun) => {
  const tokens = new Set(text.toLowerCase().split(/[^a-z0-9]+/).map(w => w.replace(/s$/, "")));
  return words(noun).every(w => tokens.has(w));
};

// This guard can pay a counter started in an earlier session or tell
// the player to come back later. Both replies mention the quarry.
// Checked against local ACE emotes 53791, 53793, 53795 and 53796.
const guardTask="Small Fledgling Mukkir Kill Task";
const guard=p=>p.name==="Royal Guard" && p.contract?.subject===guardTask &&
  p.contract.contact===33805 && p.contract.target==="Small Fledgling Mukkir" && p.contract.count===15;

export function hearContract(c, text,channel) {
  const m = c.memory, p = m.pending;
  if (p?.contract && guard(p)) {
    if (p.sent && p.kind==="talk") {
      const reply=text.startsWith(p.name+" tells you,");
      if (!p.deferred && reply && text.includes("You have killed enough Small Mukkir Fledglings for now.")) {
        p.deferred=true;
        (m.contractWait??={})[guardTask]=Math.max(m.contractWait[guardTask] || 0,c.now+1800000);
        if(m.assignment?.subject===guardTask) delete m.assignment;
        c.emit("contract-wait",{subject:guardTask});
        return;
      }
      if (p.deferred) return;
      if (reply && text.includes("Excellent! The Queen will be most pleased.") &&
          text.includes("local infestation of Mukkir")) p.guardPayment=true;
      if (reply && (/kill 15 of the Small Mukkir Fledglings/i.test(text) ||
          /Return to me after you have killed 15 Small Mukkir Fledglings/i.test(text))) p.accepted=true;
      const partial=/^You've killed (\d+) out of 15 Small Fledgling Mukkir\.$/.exec(text.trim());
      if(partial && +partial[1]<15) p.reportedKills=+partial[1];
      const paid=channel===0 && /^You['’]ve earned ([\d,]+) experience\.$/.exec(text.trim());
      if (paid) {
        const amount=Number(paid[1].replaceAll(",",""));
        if (Number.isSafeInteger(amount) && amount>0) p.guardAward=amount;
      }
    }
  } else if (p?.contract && text.startsWith(p.name + " tells you,") && mentions(text, p.contract.target))
    p.accepted = true;
  const task = m.assignment;
  if (!task) return;
  const match = /^You have killed (\d+) (.+?)(?:\.|!|$)/i.exec(text);
  if (match && mentions(match[2], task.target) && +match[1] > task.progress && +match[1] <= task.count) {
    task.progress = +match[1];
    task.last = c.now;
    c.emit("contract-count", { subject: task.subject, progress: task.progress });
  }
  if (p?.contract?.report && !guard(p) && /^You.ve earned [\d,]+ experience/i.test(text)) p.rewarded = true;
}

export function guardConfirmed(order,stats) {
  if (!guard(order)) return;
  if (!order.sent || order.deferred) return false;
  if (order.guardPayment || order.contract.report)
    return !!order.guardPayment && !!order.answered && !!order.guardAward &&
      stats?.totalXp-order.before===order.guardAward;
  return !!order.accepted;
}

export function acceptContract(c, order) {
  if (!order.contract) return;
  const { subject, report } = order.contract, m = c.memory;
  if (report || guard(order) && order.guardPayment) {
    if (guard(order)) {
      // Local KillTaskSmallFledglingMukkirCompleted0806, 72,000 s.
      (m.contractWait??={})[subject]=c.now+72000000;
      order.quest="report:"+subject;
    }
    m.metrics.rewards++;
    c.emit("contract-completed", { subject, gain: m.lastXp - order.before });
    delete m.assignment;
  } else {
    m.assignment = { ...order.contract, progress: order.reportedKills || 0, at: c.now, last: c.now, deaths: m.metrics.deaths };
    c.emit("contract-accepted", { subject, wcid: order.contract.contact, target: order.contract.target });
  }
}

export function contractSteps(rules, inputs, candidates, actor, add, aims, have) {
  const { memory: m, pose } = inputs;
  for (const r of rules.contracts || []) {
    const { subject, value, refs } = r;
    const task = m.assignment;
    if (m.contractWait?.[subject]>m.elapsed ||
        (m.quests["report:" + subject] && !(subject===guardTask && m.contractWait?.[subject]<=m.elapsed)) ||
        task && task.subject !== subject || m.level < value.minimum ||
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

// Only an unfinished assignment corroborated by its ACC record may
// change which bystanders the pilot passes or when it can rebuff.
export function contractQuarry(c) {
  const task=c.memory.assignment;
  if (!task || !(task.progress<task.count) || task.report) return;
  return assignmentRule(c,task)?.quarry;
}

function assignmentRule(c,task) {
  return c.research.contracts?.find(({subject,value:r})=>subject===task.subject &&
    r.contact===task.contact && r.count===task.count && r.target===task.target &&
    r.minimum<=c.stats.level && r.quarry?.length)?.value;
}

export function reportLocations(c) {
  const {memory:m,now}=c,task=m.assignment;
  if (!task || task.report || !(task.count>0 && task.progress===task.count && task.last<=now) ||
      m.contractWait?.[task.subject]>now || m.cooldown["talk:"+task.contact+":report:"+task.subject]>now) return;
  return assignmentRule(c,task)?.locations;
}

// The last kill can leave the player well outside the 260 m contact
// search. Return to an observed bind near the collector. Only the
// normal conversation and reward checks can retire the assignment.
export function reportRecall(c,pose,live) {
  const {memory:m,now,stats,bot:{host,combat}}=c,task=m.assignment,home=m.returnPoint;
  const outside=p=>p?.objCellId && (p.objCellId&65535)>0 && (p.objCellId&65535)<=64;
  if (!task || !outside(home) || !outside(pose) || !(now>=home.at && now-home.at<=7200000) ||
      !m.quests.earlyExit || m.recallAfter>now || m.cooldown.recall>now ||
      m.pending || m.withdrawing || m.fatigue || m.recoveringSince!=null || m.danger?.until>now ||
      m.dungeons?.open || m.prospects?.open || m.injury?.at>now-45000 || !host.RecallToLifestone ||
      combat.locked || combat.underAttack?.()!==false || !(host.nearbyRangeM>=48 || host.nearbyRangeM===0) ||
      !Array.isArray(live) || live.some(p=>p.kind==="creature" && !(distance(pose,p)>48))) return;
  const hp=stats.vitals[1],st=stats.vitals[3];
  if (!(hp.current>=.9*hp.max && st.current>=.55*st.max)) return;
  const places=reportLocations(c);
  if (places?.filter(p=>distance(home,p)<=200).length===1 &&
      places.every(p=>distance(pose,p)>420)) return task.subject;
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
