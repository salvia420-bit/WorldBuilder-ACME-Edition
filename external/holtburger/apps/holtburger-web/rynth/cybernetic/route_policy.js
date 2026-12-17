// The bridge between existing feasibility checks and route estimates.
// Only reorder the actual alternatives supplied by the planner. No host
// commands, automatic override of safety rules or persisted peer state.
import { area, compareRoutes, readiness, reviewMs, shopSide } from "./route_graph.js";
import { fieldStep } from "./awareness.js";

export const routeModes=["off","shadow","field","dungeon","town","buyer","scout"];

export function liveReadiness(c) {
  const {vitals,level}=c.stats;
  return readiness({level,hp:vitals[1]?.current,maxHp:vitals[1]?.max,stamina:vitals[3]?.current,
    maxStamina:vitals[3]?.max,mana:vitals[5]?.current,maxMana:vitals[5]?.max,
    pack:c.pack(),stock:c.routeStock?.()});
}

// Compare buyers by reachable offers per estimated second. A specialist
// declining this cargo has no bearing on the contents of another pack.
// Observed terms can lower expectations, never authorize a sale.
function buyers(g,choices,canTrial) {
  if (choices[0]?.side) {
    const rows=choices.map(({key,via,side,offers})=>({key,via,offers,...side}));
    const trial=rows[1].successes<2;
    const use=!trial || canTrial;
    return {rows,index:use ? 1:0,trial:trial && use,uncertain:trial,
      reason:use ? "buyer-entrance":"trial-cooldown"};
  }
  if (choices[1]?.retry) {
    const {key,via,offers}=choices[1], shop=g.counters[key];
    const trial=canTrial && shop?.reopenedAfter!=null;
    return {index:trial ? 1:0,reason:trial ? "buyer-reopened":"trial-cooldown",trial,uncertain:true,
      rows:[{key:choices[0].key},{key,via,offers,sales:shop?.sales,sold:shop?.sold}]};
  }
  const rows=choices.map(c=>{
    const shop=g.counters[c.key];
    const edge=g.edges[["approach",g.here,c.key,c.cell].join("|")];
    const offers=c.known || !Number.isInteger(shop?.mask) ? c.offers :
      Math.min(c.offers,c.categories.filter(k=>k & shop.mask).length);
    // A sale can prove what a shop buys even when all approaches
    // from this direction failed. Include those minutes in the cost.
    const seconds=Math.max(c.walkMs,edge?.costMs ?? c.walkMs+(edge?.failedMs || 0))/1000;
    const supported=!!shop?.sales && (c.known || Number.isInteger(shop.mask)) &&
      (!edge?.resolved || edge.successes>0);
    return {key:c.key,offers,supported,sales:shop?.sales,refused:shop?.declined,score:offers/seconds,
      resolved:edge?.resolved,
      estimatedMs:seconds*1000,attempts:edge?.attempts,successes:edge?.successes,pilots:edge?.pilots};
  });
  const best=rows.reduce((a,b)=>b.supported && b.offers>0 &&
    b.score>a.score*1.2 && b.offers>=a.offers ? b : a);
  return {rows,index:rows.indexOf(best),reason:best===rows[0] ? "retain-buyer":"verified-buyer",
    uncertain:rows.some(r=>!r.supported)};
}

export function selectRoute(c,scope,pose,choices,emit=c.emit) {
  const first=choices[0]?.plan, here=area(pose), snapshot=c.routes;
  if (!first || !snapshot || !here || c.routeMode==="off") return first;
  const m=c.memory,state=liveReadiness(c);
  const fresh=c.now>=snapshot.at && c.now-snapshot.at<=30000 && !c.routeStale;
  const guard=!fresh ? "stale" :
    m.pending || m.assignment || m.recoveringSince!=null || m.withdrawing || m.fatigue ||
    m.danger?.until>c.now || m.burdenHold || c.bot.combat.locked ||
    c.bot.combat.underAttack?.()!==false ? "protected" :
    !(state.hp>=.75*state.maxHp && state.stamina>=.35*state.maxStamina &&
      state.burden>0 && state.burden<=100 && state.kitUses>=3) ? "reserve" : undefined;
  const g={...snapshot,here,at:c.now};
  const canTrial=!(m.routeTrialUntil>c.now);
  const result=scope==="buyer" ? buyers(g,choices,canTrial) : compareRoutes(g,choices,state,{canTrial,scope});
  if (!result) return first;
  const {index,reason,rows,missing,discount,trial,uncertain}=result;
  const use=c.routeMode===scope && !guard && index>0;
  if (use && trial) m.routeTrialUntil=c.now+reviewMs;
  const actual=use ? index : 0;
  // Limit the diagnostic payload without hiding either of the two
  // compared choices. Unchosen options have no observed outcome.
  const options=rows.flatMap((r,i)=>i<6 || i===index ? [r] : []);
  emit("route-choice",{scope,mode:c.routeMode,baseline:choices[0].key,actual:choices[actual].key,
    baselineVia:choices[0].via,actualVia:choices[actual].via,suggestedVia:choices[index].via,
    suggested:choices[index].key,applied:use,reason,guard,trial,missing,discount,uncertain,
    count:rows.length,options,level:state.level,here,reference:g.recent});
  return choices[actual].plan;
}

export function buyerOrder(c,pose,options,room,emit) {
  const [head]=options;
  if (!c.routes || head?.errand!=="sell" || head.distance<=5 || head.priority>=250 ||
      !room?.goods?.length) return options;
  const choices=[];
  for (const p of options) {
    if (p.errand!=="sell" || p.distance<=5 || p.priority>=250 || !p.offers || p.priority<head.priority-20) break;
    choices.push({key:p.key,cell:p.objCellId,offers:p.offers,known:p.buyer==="quote",
      categories:room.goods.map(i=>i.itemType),walkMs:1000*(5+p.distance/5),plan:p});
  }
  if (choices.length<2) return options;
  const selected=selectRoute(c,"buyer",pose,choices,emit);
  return selected===head ? options : [selected,...options.filter(o=>o!==selected)];
}

// Try one other legal street approach to this same buyer. A later
// success can supersede an old preference, never a locked door, an
// edge exclusion, a hazard check or a missing path.
export function buyerEntrance(c,pose,goal,legs,replan) {
  const {key,offers}=goal,sides=c.routes?.counters?.[key]?.sides;
  if (!sides || goal.errand!=="sell" || !offers || goal.distance<=5 || legs.at(-1)?.counter ||
      goal.magicShop && c.memory.markets?.[key]?.blocked>=4) return legs;
  const via=shopSide(legs[0]),side=sides[via];
  if (!side || side.resolved-side.successes<2 || side.lastFailure<=side.lastSuccess) return legs;
  const avoidEntrance={...legs[0],objCellId:legs[0].lb};
  const alternate=replan({...goal,avoidEntrance});
  if (!alternate?.length || alternate.at(-1).counter) return legs;
  const other=shopSide(alternate[0]),next=sides[other];
  if (!next || next.lastSuccess<=next.lastFailure || other===via) return legs;
  const chosen=selectRoute(c,"buyer",pose,[{key,via,side,offers,plan:legs},
    {key,via:other,side:next,offers,plan:alternate}]);
  if (chosen===alternate) goal.avoidEntrance=avoidEntrance;
  return chosen;
}

// At the boundary between prospect squares compare short, ordinary
// steps only. The live obstacle and threat filters still have final say.
export function scoutOrder(c,pose,options) {
  const first=options[0],m=c.memory;
  if (!c.routes || !fieldStep(first) || m.roaming?.departing || m.exploreUntil>c.now ||
      m.prospects?.open || m.research?.pair || first.test || first.stallApproach) return options;
  const choices=new Map();
  for (const step of options) {
    if (!fieldStep(step) || step.test || step.stallApproach || step.score<first.score-36) break;
    const key=area(step);
    if (key && !choices.has(key)) choices.set(key,{key,plan:step,walkMs:200*step.distance});
  }
  if (choices.size<2) return options;
  const selected=selectRoute(c,"scout",pose,[...choices.values()]);
  return selected===first ? options : [selected,...options.filter(o=>o!==selected)];
}
