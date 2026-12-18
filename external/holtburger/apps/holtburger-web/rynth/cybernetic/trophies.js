// A drop is a reason to explore, never an XP receipt. Keep the entire
// chain personal to this journal, including the exact item picked up.
import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";

const matches=(i,t)=>i.wcid===t.wcid && i.name===t.name && i.guid &&
  i.itemType===128 && !i.equipMask && !i.validLocations && i.stackSize===1 &&
  i.attuned===1 && i.bonded===1;
const guide=(c,wcid)=>c.research?.trophies?.find(t=>t.wcid===wcid);
const key=(t,row)=>"trophy:"+t.wcid+":"+row.at;
const room=(pack,t)=>pack?.free>=t.rewards && pack.mainFree>=1 && pack.burdenPercent<155;

// A return after a past death can establish that a normal visit now
// leaves time to get out. A heal in transit can hide the damage in a
// landing delta, so check the entire visit and the charges it consumed.
export function provenReturn(r,build) {
  return !!(build?.hp>0 && build.stamina>0 && r.entered && !r.trophy && r.closeCall===false &&
    (r.controlled===true && r.reason==="withdrawal" || r.won===true && !r.weak) &&
    r.indoorKills>=3 && r.indoorXp>0 && r.comparisonRate>r.previousRate &&
    r.returnMs>0 && r.returnMs<=30000 && r.exitHp>=r.minHp && r.landingHp>=.75*build.hp &&
    r.minHp>=.65*build.hp && r.minStamina>=.5*build.stamina &&
    r.entryUses>=r.remainingUses && r.entryUses-r.remainingUses<=2 && r.remainingUses>=6);
}

function retry(c,site,prior,pack) {
  const {level,vitals}=c.stats, hp=vitals[1], st=vitals[3], build=prior.build;
  return prior.deaths===1 && prior.entries>=2 && prior.provenReturn && !prior.triedTrophy &&
    !(prior.until>c.now) && !prior.pathMisses && site.exits?.length && site.peak<=level &&
    level>=build?.level && hp.max>=build.hp && st?.max>=build.stamina &&
    hp.current>=.98*hp.max && st.current>=.8*st.max && c.health?.pressure<=.2 &&
    c.health.deficit<=1 && hp.max>=.95*c.health.expected && pack?.kitUses>=12 &&
    prior.recallLoss<=.2*hp.max && c.bot?.host?.RecallToLifestone && !(c.memory.cooldown.recall>c.now);
}

function available(c,t) {
  const level=c.stats?.level;
  return level>=10 && t.level>=.7*level && t.level<=1.15*level &&
    !(c.memory.trophies?.[t.wcid]?.until>c.now) && t.points?.length &&
    c.research.dungeons?.network?.towns.some(p=>p.name===t.town && p.gate.wcid===t.gate);
}

// Budget a single eligible pickup and its reward before ordinary loot
// fills the pack. After pickup, keep only the spaces needed at hand-in.
export function trophySlots(c,items) {
  let slots=0;
  for (const t of c.research?.trophies || []) {
    const row=c.memory.trophies?.[t.wcid];
    if (row && !row.paid && items.some(i=>i.guid===row.item && matches(i,t)))
      return t.rewards;
    if (available(c,t) && !items.some(i=>i.wcid===t.wcid))
      slots=Math.max(slots,t.rewards+1);
  }
  return slots;
}

export function trophyFor(c,site,items) {
  const {stats,memory:m}=c, hp=stats.vitals[1];
  if (!c.research?.trophies?.length || !(stats.level>=10 && hp?.current>=.9*hp.max) ||
      c.health?.vitae || m.burdenHold) return;
  const pack=c.pack(), prior=m.dungeons?.sites?.[site.lb];
  if (prior?.deaths && !retry(c,site,prior,pack)) return;
  return c.research.trophies.find(t=>t.lb===site.lb && available(c,t) &&
    site.population.some(p=>p.wcid===t.source && p.level===t.level) && !items.some(i=>i.wcid===t.wcid) &&
    pack?.kitUses>=5 && pack.burdenPercent<150 && pack.mainFree>=2 &&
    pack.free>=Math.max(3,t.rewards+1));
}

function pursuit(c,pose) {
  const run=c.memory.dungeons?.open;
  if (run?.phase!=="inside" || !run.trophy || run.collected || !isEnvCellId(pose?.objCellId) ||
      pose.objCellId>>>16!==run.lb || !Number.isFinite(run.entry)) return;
  const t=guide(c,run.trophy);
  if (t?.lb===run.lb && !(c.memory.trophies?.[t.wcid]?.until>c.now)) return t;
}

// The fourth melee opponent can join a fight already in progress.
// Give the current target one short finishing window. This cannot
// authorize a new pull, a walk into a group or a second target.
export function finishTrophyFight(c,run,site,pose,live) {
  const {stats,memory:m,now,bot:{combat}}=c, hp=stats.vitals[1],st=stats.vitals[3];
  const prior=m.dungeons.sites[run.lb],id=combat.locked;
  if (!id || run.trial || !run.stepUp || !run.trophy || run.collected || !m.meleeBuild ||
      site.peak>stats.level+2 || c.health?.vitae || m.withdrawing || m.armor?.bare!==0 ||
      prior?.deaths || prior?.closeCall || !(prior?.recallLoss<=.4*hp.max) ||
      !(hp.max>=140 && hp.current>=.9*hp.max && hp.current>run.returnFloor+.12*hp.max &&
        st.current>=.65*st.max && stats.skills?.[6]?.current>=200 && stats.skills[44]?.current>=220) ||
      run.hold && (run.hold.guid!==id || now-run.hold.at>=8000)) return false;
  const pack=c.pack(), stock=c.routeStock?.();
  if (!(pack?.burdenPercent<=95 && pack.kitUses>=20 && stock?.active>=4 && stock.elixirs>=3))
    return false;
  const group=live.filter(p=>p.kind==="creature" && p.objCellId>>>16===site.lb &&
    Math.abs(p.z-pose.z)<=3 && distance(pose,p)<=13);
  if (group.length!==4 || !group.some(p=>p.guid===id && distance(pose,p)<=5) ||
      !group.every(p=>{
        const fact=c.facts?.get(p.wcid);
        return fact?.behavior==="Melee" && fact.level>0 && fact.level<=stats.level+2 &&
          site.population.some(q=>q.wcid===p.wcid && q.level===fact.level);
      })) return false;
  if (!run.hold) {
    run.hold={guid:id,at:now};
    c.emit("trophy-fight",{lb:site.lb,trophy:run.trophy,hp:hp.current,stamina:st.current,uses:pack.kitUses});
  }
  return true;
}

// An ordinary trip may already have killed the exact source. Keep a
// short-lived observation of this kill only. It cannot create a room
// goal, change the decision to leave or survive a new visit or login.
export function observeTrophyKill(c,pose,live,items,guid) {
  delete c.trophyDrop;
  const run=c.memory.dungeons?.open;
  if (!guid || run?.phase!=="inside" || run.trophy || run.collected || !(run.entry<=c.now) ||
      !isEnvCellId(pose?.objCellId) || pose.objCellId>>>16!==run.lb) return;
  const victim=live.find(p=>p.kind==="creature" && p.guid===guid && p.objCellId===pose.objCellId);
  if (!victim || !(distance(pose,victim)<=5 && Math.abs(victim.z-pose.z)<=.6)) return;
  const t=c.research?.trophies?.find(t=>t.lb===run.lb && t.source===victim.wcid && t.creature===victim.name);
  if (!t || c.memory.trophies?.[t.wcid]?.until>c.now || items.some(i=>i.wcid===t.wcid) ||
      !c.research.dungeons?.network?.towns.some(p=>p.name===t.town && p.gate.wcid===t.gate)) return;
  c.trophyDrop={run,cell:pose.objCellId,victim:guid,wcid:t.wcid,at:c.now};
}

function incidental(c,pose) {
  const drop=c.trophyDrop, run=c.memory.dungeons?.open;
  if (drop && run===drop.run && run.phase==="inside" && !run.trophy && !run.collected &&
      drop.cell===pose?.objCellId && c.now>=drop.at && c.now-drop.at<=15000 &&
      !(c.memory.trophies?.[drop.wcid]?.until>c.now)) return guide(c,drop.wcid);
}

export function trophyLoot(c,pose,items) {
  const planned=pursuit(c,pose), t=planned || incidental(c,pose);
  if (!t || items.some(i=>i.wcid===t.wcid)) return;
  const pack=c.pack();
  if (!planned) {
    const hp=c.stats.vitals[1], st=c.stats.vitals[3];
    if (c.bot.combat.locked || c.bot.combat.underAttack?.()!==false || c.memory.pending ||
        !(hp?.current>=.8*hp.max && st?.current>=.35*st.max && pack?.free>=t.rewards+1)) return;
    if (pack.mainFree>=2 && pack.burdenPercent<150)
      return {source:t.source,creature:t.creature,wcid:t.wcid,name:t.name,only:true,victim:c.trophyDrop.victim};
    return;
  }
  if (pack?.free>=3 && pack.mainFree>=2 && pack.burdenPercent<155)
    return {source:t.source,creature:t.creature,wcid:t.wcid,name:t.name,only:true};
}

// Never turn an unobserved placement into a live target. Rank real
// candidates after the normal hunt checks. A missing map gives no
// authority to start a cross-floor walk.
export function trophyChoices(c,pose,choices,graph) {
  const t=pursuit(c,pose);
  if (!t || !graph?.has(pose.objCellId)) return choices;
  const {memory:m,now}=c, run=m.dungeons.open;
  const options=choices.map(g=>g.kind==="hunt" && g.guid && g.wcid===t.source &&
      g.name===t.creature && graph.has(g.objCellId) ?
    {...g,trophy:t.wcid,score:g.score+175} : g);
  for (const p of t.points) {
    const key="scout::"+p.objCellId;
    if (!graph.has(p.objCellId) || run.cells[p.objCellId] || m.cooldown[key]>now) continue;
    options.push({...p,kind:"scout",key,trophy:t.wcid,score:245,distance:distance(pose,p)});
  }
  return options;
}

export function recordTrophy(c,pose,item) {
  const planned=pursuit(c,pose), t=planned || incidental(c,pose), m=c.memory;
  if (!t || m.loot?.[item.guid]!==t.wcid || !matches(item,t)) return;
  (m.trophies??={})[t.wcid]={item:item.guid,at:c.now,lb:t.lb,until:c.now+t.cooldownMs};
  m.dungeons.open.collected=t.wcid;
  c.emit("trophy-pickup",{lb:t.lb,wcid:t.wcid,source:t.source,name:t.name,
    town:t.town,recipient:t.npc.wcid,listedXp:t.xp,incidental:!planned || undefined,refs:t.refs});
  return true;
}

export function delivery(c,items) {
  const {memory:m,now}=c;
  if (!m.trophies || !items.length) return;
  for (const t of c.research?.trophies || []) {
    const row=m.trophies[t.wcid];
    if (!row || row.lb!==t.lb || row.at>now || row.paid || row.after>now ||
        m.loot?.[row.item]!==t.wcid || m.submitted?.[key(t,row)] || m.quests?.[key(t,row)] ||
        m.cooldown["give:"+key(t,row)]>now || !items.some(i=>i.guid===row.item && matches(i,t)) ||
        !room(c.pack(),t)) continue;
    return {...t,item:row.item,quest:key(t,row)};
  }
}

export function trophyGoal(c,pose,items) {
  const t=delivery(c,items);
  if (!t || c.memory.dungeons?.open || c.memory.pending || c.memory.burdenHold ||
      c.bot.combat.locked || c.memory.danger?.until>c.now) return;
  const hp=c.stats.vitals[1], metres=distance(pose,t.npc);
  if (!(hp?.current>=.72*hp.max && metres<=320)) return;
  return {...t.npc,kind:"give",enter:true,key:"give:"+t.quest,quest:t.quest,
    item:t.item,score:250,distance:metres,trade:{trophy:t.wcid,input:{wcid:t.wcid,name:t.name},xp:t.xp}};
}

// This is the only exception to the ordinary trade rule for bonded
// items. Revalidate in the NPC's actual cell immediately before giving.
export function canDeliver(c,pose,items,goal,target) {
  const t=delivery(c,items);
  return !!(t && goal.kind==="give" && goal.trade?.trophy===t.wcid &&
    goal.trade.xp===t.xp && goal.trade.input?.wcid===t.wcid && goal.trade.input.name===t.name &&
    goal.item===t.item && goal.quest===t.quest && goal.key==="give:"+t.quest &&
    target?.kind==="other" && target.guid && target.wcid===t.npc.wcid && target.name===t.npc.name &&
    target.objCellId===t.npc.objCellId && target.objCellId===pose.objCellId &&
    distance(pose,target)<3 && distance(target,t.npc)<=2 &&
    !c.bot.combat.locked && c.bot.host.CanUseObject?.(target.guid)===true);
}

// Behdo's ACE emote 47104 grants one bonded trade note after the
// experience award. Never claim a pre-existing note or merged stack.
export function expectedNote(c,goal,items) {
  const t=delivery(c,items);
  if (t?.wcid===10844 && t.lb===643 && t.npc.wcid===10842 && t.xp===750000 &&
      goal.trade?.trophy===t.wcid && goal.item===t.item && !items.some(i=>i.wcid===2626))
    return 2626;
}

function singleNote(items) {
  const notes=items.filter(i=>i.wcid===2626);
  const i=notes[0];
  if (notes.length===1 && i.guid && i.name==="Trade Note (50,000)" && i.value===50000 &&
      i.stackSize===1 && i.itemType===0x40000 && i.bonded===1 && !i.attuned &&
      !i.equipMask && !i.validLocations && !i.requiresBackpackSlot) return i;
}

export function focusNote(c,items) {
  const m=c.memory,row=m.trophies?.[10844],t=guide(c,10844);
  if (!t || !row?.note || row.redeemSent || row.lb!==643 || !(row.at<=row.paid && row.paid<=c.now) ||
      !m.submitted?.[key(t,row)] || !m.quests?.[key(t,row)]) return;
  const note=singleNote(items);
  if (note?.guid===row.note) return note;
}

export function trophyResult(c,order,ok,items) {
  const wcid=order.trade?.trophy;
  if (!wcid) return;
  const row=c.memory.trophies?.[wcid];
  if (!row || row.item!==order.item) return;
  if (ok) {
    row.paid=c.now;
    row.until=Math.max(row.until,c.now+(guide(c,wcid)?.cooldownMs || 0));
    if (wcid===10844 && order.wcid===10842 && order.expectedNote===2626) {
      const note=singleNote(items);
      if (note) row.note=note.guid;
    }
  } else if (!order.sent) row.after=c.now+120000;
  c.emit("trophy-result",{wcid,recipient:order.wcid,confirmed:ok,submitted:!!order.sent,
    consumed:items.length>0 && !items.some(i=>i.guid===order.item),
    listedXp:order.trade.xp,xp:ok ? order.award : 0,elapsed:c.now-row.at,
    note:ok && row.note ? 2626 : undefined});
}
