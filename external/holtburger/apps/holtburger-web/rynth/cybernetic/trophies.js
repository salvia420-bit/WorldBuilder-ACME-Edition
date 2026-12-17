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

export function trophyFor(c,site,items) {
  const {stats,memory:m,now}=c, hp=stats.vitals[1];
  if (!c.research?.trophies?.length || !(stats.level>=10 && hp?.current>=.9*hp.max) ||
      m.dungeons?.sites?.[site.lb]?.deaths || c.health?.vitae || m.burdenHold) return;
  const pack=c.pack();
  return c.research.trophies.find(t=>t.lb===site.lb && t.level>=.7*stats.level &&
    t.level<=1.15*stats.level && site.population.some(p=>p.wcid===t.source && p.level===t.level) &&
    !(m.trophies?.[t.wcid]?.until>now) && !items.some(i=>i.wcid===t.wcid) &&
    pack?.kitUses>=5 && pack.burdenPercent<150 && pack.mainFree>=2 &&
    pack.free>=Math.max(3,t.rewards+1) && t.points?.length &&
    c.research.dungeons.network?.towns.some(p=>p.name===t.town && p.gate.wcid===t.gate));
}

function pursuit(c,pose) {
  const run=c.memory.dungeons?.open;
  if (run?.phase!=="inside" || !run.trophy || run.collected || !isEnvCellId(pose?.objCellId) ||
      pose.objCellId>>>16!==run.lb || !Number.isFinite(run.entry)) return;
  const t=guide(c,run.trophy);
  if (t?.lb===run.lb && !(c.memory.trophies?.[t.wcid]?.until>c.now)) return t;
}

export function trophyLoot(c,pose,items) {
  const t=pursuit(c,pose);
  if (!t || items.some(i=>i.wcid===t.wcid)) return;
  const pack=c.pack();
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
  const t=pursuit(c,pose), m=c.memory;
  if (!t || m.loot?.[item.guid]!==t.wcid || !matches(item,t)) return;
  (m.trophies??={})[t.wcid]={item:item.guid,at:c.now,lb:t.lb,until:c.now+t.cooldownMs};
  m.dungeons.open.collected=t.wcid;
  c.emit("trophy-pickup",{lb:t.lb,wcid:t.wcid,source:t.source,name:t.name,
    town:t.town,recipient:t.npc.wcid,listedXp:t.xp,refs:t.refs});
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

export function trophyResult(c,order,ok,items) {
  const wcid=order.trade?.trophy;
  if (!wcid) return;
  const row=c.memory.trophies?.[wcid];
  if (!row || row.item!==order.item) return;
  if (ok) {
    row.paid=c.now;
    row.until=Math.max(row.until,c.now+(guide(c,wcid)?.cooldownMs || 0));
  } else if (!order.sent) row.after=c.now+120000;
  c.emit("trophy-result",{wcid,recipient:order.wcid,confirmed:ok,submitted:!!order.sent,
    consumed:items.length>0 && !items.some(i=>i.guid===order.item),
    listedXp:order.trade.xp,xp:ok ? order.award : 0,elapsed:c.now-row.at});
}
