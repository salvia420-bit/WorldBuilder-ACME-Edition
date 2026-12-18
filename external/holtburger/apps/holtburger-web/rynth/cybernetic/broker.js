import { vendorLineCost, vendorRemaining } from "../../plugins/commerce_logic.js";
import { count } from "./economy.js";
import { distance } from "./trail.js";

// Gem 44386 creates contract 61. ACE ContractTracker.Init overrides
// ProgressCounter + solves (4 + n) with DoneOrPendingRepeat (3) when
// the final assistant quest is stamped. The ordinary jobs are separate.
const itemId=44386, title="Contract for Broker Contracts";
export function brokerStatus(host) {
  const rows=host.TryGetContracts?.();
  if (!Array.isArray(rows)) return;
  const entries=rows.filter(r=>r.contractId===61);
  if (!entries.length) return {active:false,room:rows.length<100};
  const stage=entries[0].stage;
  if (entries.length!==1 || !Number.isInteger(stage) || stage<1 || stage===4 || stage>45) return;
  if (stage===3) return {active:true,done:true};
  return {active:true,solves:Math.max(0,stage-4)};
}

export function observeBroker(c) {
  if (!c.research?.broker || !c.memory.quests.earlyExit || c.brokerCheck>c.now) return;
  c.brokerCheck=c.now+5000;
  const status=brokerStatus(c.bot.host);
  c.broker=status;
  if (!status?.active) return;
  const row=c.memory.broker??={};
  if (status.done && !row.done) {
    row.done=true;
    c.emit("broker-finished",{});
  } else if (status.solves!=null && status.solves>(row.solves??-1)) {
    row.solves=status.solves;
    c.emit("broker-progress",{solves:row.solves});
  }
}

export function dueBonus(c) {
  const row=c.memory.broker, status=c.broker;
  if (!status?.active || !row || row.done || status.solves!==row.solves || row.after>c.now) return;
  const next=(row.paidThrough || 0)+5;
  const xp=c.research.broker.rewards[next/5-1];
  if (xp && status.solves>=next) return {next,xp};
}

const gem=i=>i.wcid===itemId && i.name===title && i.itemType===2048 && i.stackSize===1 && !i.equipMask;
const ready=c=>c.memory.quests.earlyExit && !c.memory.pending && !c.memory.burdenHold &&
  c.memory.recoveringSince==null && !c.memory.assignment && !c.memory.dungeons?.open &&
  !(c.memory.danger?.until>c.now) && !c.bot.combat.locked && c.bot.combat.underAttack?.()===false;

function needsTracker(c,items,status) {
  if (!status?.room || c.memory.broker?.bought || c.memory.broker?.done ||
      c.memory.broker?.solves!=null || c.stats.level<20 || count(items,itemId)) return false;
  const p=c.pack();
  // Pay at most the listed 150 pyreals. Keep 2,000 for supplies,
  // plus room for the gem and change. Never commission a special trip.
  return p?.kitUses>=6 && p.mainFree>=3 && p.burdenPercent<=98 && count(items,273)>=2150;
}

export function brokerGoal(c,pose,items) {
  const guide=c.research?.broker;
  if (!guide || !c.broker || !ready(c)) return;
  const due=dueBonus(c);
  if (!due && !needsTracker(c,items,c.broker)) return;
  const hp=c.stats.vitals[1], m=c.memory;
  if (!(hp.current>=.8*hp.max) || !due && m.shopAfter>c.now) return;
  let best;
  for (const office of guide.towns) {
    const p=due ? office.npc : office.vendor;
    const key=due ? "broker:"+p.wcid+":"+due.next : "shop:"+p.wcid+":"+p.objCellId;
    const metres=distance(pose,p);
    if (!(metres<=(due?320:150)) || m.cooldown[key]>c.now || m.places[key]?.avoidUntil>c.now ||
        best && best.distance<=metres) continue;
    best={...p,key,kind:due?"talk":"shop",enter:true,broker:due?.next || "tracker",
      quest:due ? "broker:"+due.next : undefined,distance:metres,score:due?290:100};
  }
  return best;
}

export function brokerContact(c,pose,items,goal,target) {
  const p=brokerGoal(c,pose,items);
  return p && goal.key===p.key && goal.kind===p.kind && goal.broker===p.broker &&
    target?.guid && target.wcid===p.wcid && target.name===p.name &&
    target.kind===(p.kind==="shop"?"vendor":"other") && target.objCellId===p.objCellId &&
    distance(target,p)<=2 && distance(pose,target)<3 &&
    (p.kind==="shop" || pose.objCellId===p.objCellId) && c.bot.host.CanUseObject?.(target.guid)===true;
}

export function trackerOrder(c,target,items,key) {
  const h=c.bot.host, vendor=h.TryGetVendorState(target.guid);
  if (vendor?.vendorGuid!==target.guid || !c.research.broker.towns.some(t=>t.vendor.wcid===target.wcid) ||
      h.TryGetObjectWcid?.(target.guid)!==target.wcid || h.TryGetObjectDataIdProperty?.(target.guid,57) ||
      !needsTracker(c,items,brokerStatus(h)) || vendor.sellMultiplier!==1.5) return;
  const row=vendor.items?.find(p=>gem(p) && p.itemGuid && !p.packSlot && p.value===100 && vendorRemaining(p)>0);
  if (row && vendorLineCost(row,vendor,1)===150)
    return {kind:"buy",key,guid:target.guid,item:row.itemGuid,wcid:itemId,broker:"tracker",
      coins:count(items,273),before:0,quoted:150};
}

export function trackerUse(c,items) {
  if (!c.research?.broker || !c.broker?.room || c.memory.cooldown["broker-use"]>c.now ||
      c.memory.broker?.done || !ready(c)) return;
  const item=items.find(i=>i.guid && gem(i));
  if (item && count(items,itemId)===1 && brokerStatus(c.bot.host)?.room)
    return {kind:"journal",key:"broker-use",item:item.guid,wcid:itemId,broker:"tracker"};
}

// The assistant can issue consecutive tiers in one conversation.
// Pair each line with a system award, then require the total XP delta.
// The last line says 25 instead of 35 at three offices (ACE 44207–9).
export function hearBonus(c,text,channel) {
  const p=c.memory.pending;
  if (p?.kind!=="talk" || !p.broker || !p.sent) return;
  const prefix=p.name+" tells you,";
  if (text.startsWith(prefix)) {
    const n=/^\s*["“]?You have completed (\d+) contracts, excellent work\. I shall reward you for your efforts/.exec(text.slice(prefix.length));
    if (n) (p.replies??=[]).push(+n[1]);
  }
  const award=channel===0 && /^You['’]ve earned ([\d,]+) experience\.$/.exec(text.trim());
  if (award) (p.amounts??=[]).push(Number(award[1].replaceAll(",","")));
}

export function bonusReceipt(p,stats) {
  if (!p.sent || !p.answered || !p.amounts?.length || p.replies?.length!==p.amounts.length ||
      stats.totalXp-p.before!==p.amounts.reduce((a,b)=>a+b,0)) return false;
  let previous=p.broker-5;
  for (const [i,amount] of p.amounts.entries()) {
    const tier=5*(1+p.rewards.indexOf(amount));
    if (!(tier>previous && tier<=p.solves) || p.replies[i]!==tier &&
        !(tier===35 && p.replies[i]===25 && [44207,44208,44209].includes(p.wcid))) return false;
    previous=tier;
  }
  return previous===Math.min(35,Math.floor(p.solves/5)*5);
}

export function brokerResult(c,p,ok) {
  const row=c.memory.broker??={};
  if (p.kind==="talk") {
    if (!ok) { row.after=c.now+900000; return; }
    row.paidThrough=Math.min(35,Math.floor(p.solves/5)*5);
    c.memory.metrics.rewards+=p.amounts.length;
    c.emit("broker-payout",{wcid:p.wcid,through:row.paidThrough,awards:p.amounts,
      gain:p.amounts.reduce((a,b)=>a+b,0)});
  }
  if (p.kind==="buy" && ok) row.bought=true;
  if (p.kind==="journal") c.brokerCheck=0;
}
