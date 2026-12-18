import { vendorLineCost, vendorRemaining } from "../../plugins/commerce_logic.js";
import { count, healingKit, kitTarget, recentTrade, reserveSlots } from "./economy.js";
import { distance } from "./trail.js";
import { isEnvCellId } from "../nav_frame.js";

// ACC identifies the inexpensive potion. ACE weenie_properties_int
// (5, 19, 89, 90) supplies burden, value and boost for both bottles.
const potion={wcid:378,name:"Stamina Potion",weight:15,value:75,boost:25,type:128};
const elixir={wcid:2470,name:"Stamina Elixir",weight:75,value:150,boost:65,type:128};

// Keep two fast doses for contact. Walking to scout a town allows time
// for the smaller bottles to provide the remaining reserve.
export function surveyReserve(stock) {
  return stock?.elixirs>=3 || stock?.elixirs===2 && stock.potions*potion.boost>=elixir.boost;
}
const rations={wcid:23329,name:"Simple Field Rations",boost:75,type:32};
const matches=(p,r)=>p.wcid===r.wcid && p.name===r.name && p.itemType===r.type;
const supplies=[potion,elixir,rations];

export function staminaGuide(claims) {
  const refs=new Set();
  for (const [property,value] of [["base_value","75"],["burden","15"],
      ["effect","restores 25 Stamina via boost property pair"]]) {
    const rows=claims.filter(p=>p.name===potion.name && p.kind==="item" && p.property===property);
    if (!rows.length || rows.some(p=>p.value!==value || !p.refs?.length)) return;
    for (const p of rows) for (const ref of p.refs) refs.add(ref);
  }
  return {potion:potion.wcid,elixir:elixir.wcid,refs:[...refs]};
}

// A low plateau is one incident, even across a login. A subsequent
// incident requires both a recovery and a minute of actual play.
function incident(m,level,at,fraction) {
  const prev=m.staminaDemand,age=at-prev?.at;
  if (prev && !(age>=60000)) return;
  return m.staminaDemand={level,at,n:age<=3600000 ? prev.n+1:1,low:fraction};
}
export function replayFatigue(m,rows) {
  if (m.staminaDemand || !(m.level>=10 && m.quests?.earlyExit)) return;
  for (const {data} of rows) {
    const e=JSON.parse(data);
    if (e.hp>0 && e.at>=0 && e.at<=m.elapsed && m.elapsed-e.at<=3600000 &&
        e.fraction>=0 && e.fraction<=.25) incident(m,m.level,e.at,e.fraction);
  }
}
function loadLow(m,e) {
  if (!(e.at>=0 && e.hp>0 && e.fraction>=0 && e.fraction<=.25 && e.burden>=105)) return;
  const lows=(m.loadLows || []).filter(at=>at<=e.at && e.at-at<3600000);
  if (!lows.length || e.at-lows.at(-1)>=60000) lows.push(e.at);
  m.loadLows=lows.slice(-3);
}
export function replayLoad(m,rows) {
  if (m.loadLows || !(m.level>=10 && m.quests?.earlyExit)) return;
  m.loadLows=[];
  for (const {data} of rows) {
    const e=JSON.parse(data);
    if (e.at<=m.elapsed && m.elapsed-e.at<3600000) loadLow(m,e);
  }
}
export function observeStamina(c,fraction) {
  const {memory:m,stats,now}=c;
  if (!(stats.level>=10 && m.quests.earlyExit && stats.vitals[1]?.current>0 &&
      m.recoveringSince==null && Number.isFinite(fraction))) return;
  if (fraction>=.45) m.staminaLow=false;
  if (fraction>.25) return;
  if (!m.staminaLow) {
    const event=incident(m,stats.level,now,fraction);
    if (event) {
      const record={n:event.n,fraction,hp:stats.vitals[1].current,burden:c.bot.host.TryGetBurden?.()};
      loadLow(m,{...record,at:now});
      c.emit("stamina-demand",record);
    }
  }
  m.staminaLow=true;
  if (m.staminaDemand) m.staminaDemand.low=Math.min(m.staminaDemand.low,fraction);
}

// Use current burden, rounded up, and never rely on buffed Strength.
export function loadAfter(c,added) {
  const strength=c.stats?.attributes?.[1], burden=c.bot.host.TryGetBurden?.();
  if (!(strength?.base>0 && strength.current>0 && burden>0 && added>=0)) return;
  return ((burden+.5)*strength.current+100*added/150)/Math.min(strength.current,strength.base);
}

// Two funded pilots lost 20 Strength in the field. Leave that space
// free when collecting ordinary loot. A kit, reagent or elixir purchase
// can still spend the reserve. Earlier builds need loot for their focus.
export function lootCeiling(c,items) {
  const base=c.stats?.attributes?.[1]?.base;
  if (!(base>=100 && c.memory.auraAt!=null && c.kitUses>=6 && count(items,273)>=5000)) return 98;
  return Math.min(98,100*(base-20)/base);
}

// Bottles can use some of the room set aside for shopping. Keep the
// same load limit and room for a weapon swap or a quest item.
export function elixirRoom(c,items,n=1) {
  return !!(items?.length && Number.isInteger(n) && n>0 &&
    count(items,elixir.wcid)+n<=12 && c.bot.host.TryGetPackRoomCached?.()?.freeItemSlots>reserveSlots &&
    loadAfter(c,n*elixir.weight)<=98);
}

// Burden can change several times while a single corpse is open.
// Check the current reading before sending each new pickup. Keep a
// margin for a bottle, a quest award or a stale inventory update.
export function lootFits(c,item) {
  const {memory:m,bot:{host:h}}=c;
  if (!m.quests?.earlyExit) return true;
  const wcid=h.TryGetObjectWcid?.(item);
  if (wcid===1481 && m.trip?.id==="staff" && m.trip.phase==="hunt") {
    const weight=h.TryGetObjectIntProperty?.(item,5);
    return h.TryGetObjectName?.(item)==="Quarter Staff of Fire" && weight===200 &&
      h.TryGetPackRoomCached?.()?.main?.free>=1 && loadAfter(c,weight)<=98;
  }
  const name=wcid===elixir.wcid && h.TryGetObjectName?.(item);
  if (name) {
    const prop=k=>h.TryGetObjectIntProperty?.(item,k), weight=prop(5);
    const n=prop(12) ?? (weight===elixir.weight ? 1 : 0);
    return name===elixir.name && prop(1)===elixir.type &&
      !(weight>n*elixir.weight) && elixirRoom(c,h.TryGetPlayerInventory?.(),n);
  }
  if (m.limitLoot || c.trophySlots>0 && h.TryGetPackRoomCached?.()?.freeItemSlots<=c.trophySlots) return false;
  // Loot and town purchases share the same target. A free thirteenth
  // kit still takes a slot and competes with the next elixir refill.
  if (wcid && healingKit({wcid,name:h.TryGetObjectName?.(item)}) &&
      h.TryGetPlayerInventory?.()?.filter(healingKit).length>=kitTarget) return false;
  const burden=h.TryGetBurden?.(), weight=h.TryGetObjectIntProperty?.(item,5);
  const ceiling=c.lootCeiling ?? 98;
  if (burden>=ceiling) return false;
  const after=Number.isSafeInteger(weight) && weight>0 ? loadAfter(c,weight):undefined;
  return after==null ? !(burden>=ceiling-8) : after<=ceiling;
}

// A refill may arrive as a new stack or be merged into one paid stack.
// Require the complete, unchanged set of other stacks on the receipt.
export function rememberSupply(m,order,items) {
  const spec=supplies.find(r=>r.wcid===order.wcid);
  if (!spec || !order.sent || !(order.kind==="cook" && spec===rations ||
      order.kind==="buy" && order.stamina && spec!==rations)) return;
  const previous=new Map(order.paidStacks || []);
  if (order.before!==[...previous.values()].reduce((a,b)=>a+b,0) ||
      count(items,spec.wcid)!==order.before+order.amount) return;
  let row;
  for (const i of items.filter(i=>i.wcid===spec.wcid)) {
    if (!i.guid || !matches(i,spec) || i.attuned || i.bonded || i.equipMask || i.requiresBackpackSlot) return;
    const before=previous.get(i.guid) || 0;
    previous.delete(i.guid);
    if (i.stackSize===before) continue;
    if (row || i.stackSize!==before+order.amount) return;
    row=i;
  }
  if (row && !previous.size) {
    (m.supplied ??= {})[row.guid]={wcid:spec.wcid,remaining:row.stackSize};
    if (order.lightReserve && spec===potion && order.amount===1) m.lightReserveAt=m.elapsed;
  }
}
export function recordedSupply(m,i) {
  const own=m.supplied?.[i.guid];
  if (own && own.wcid===i.wcid && i.stackSize>0 && i.stackSize<=own.remaining) {
    const spec=supplies.find(r=>matches(i,r));
    if (spec) {own.remaining=i.stackSize;return spec;}
  }
}

// A looted +25 potion and a purchased +65 elixir have different
// templates and cannot merge. Keep the purchase ledger independent.
const smallBottle=(m,i)=>recordedSupply(m,i)===potion || !!(i.guid && matches(i,potion) &&
  m.loot?.[i.guid]===potion.wcid && !m.supplied?.[i.guid] && !i.equipMask && !i.attuned && !i.bonded &&
  i.stackSize>0 && !i.requiresBackpackSlot);

// Prior paid quantities are ceilings for identification on login.
// They are never carried into the current stock or counted as a purchase.
export function bottleChecks(rows) {
  const checks={};
  for (const {paid} of rows) {
    for (const [id,p] of Object.entries(JSON.parse(paid) || {})) {
      if (!Number.isSafeInteger(+id) || !(+id>0) || ![potion.wcid,elixir.wcid].includes(p?.wcid) ||
          !Number.isInteger(p.remaining) || p.remaining<1 || p.remaining>12) continue;
      if (!checks[id] || checks[id].wcid===p.wcid && checks[id].remaining<p.remaining) checks[id]=p;
    }
  }
  return checks;
}

export function repeatedDepletion(d,now) {
  return d?.n>=2 && d.low>=0 && d.low<=.12 && d.at>=0 && d.at<=now && now-d.at<=1800000;
}

function atSeller(c,seller) {
  const pose=c.bot.host.snap?.pose;
  return seller?.guid && seller.guid===c.vendor && seller.kind==="vendor" &&
    pose?.objCellId && pose.objCellId===seller.objCellId && pose.cellResolved!==false &&
    seller.cellResolved!==false && distance(pose,seller)<3.8;
}

// A danger mark belongs to the field where the pilot died. At the
// other end of a confirmed respawn the healer may already be trading
// before that mark expires. Only finish the transaction at hand.
function homeCounter(c,seller) {
  const {memory:m,now,stats}=c, home=m.returnPoint, loss=m.danger;
  const pose=c.bot.host.snap?.pose,hp=stats.vitals[1],st=stats.vitals[3];
  return atSeller(c,seller) && isEnvCellId(pose.objCellId) &&
    home?.objCellId && loss?.pose?.objCellId && !isEnvCellId(home.objCellId) &&
    !isEnvCellId(loss.pose.objCellId) && home.at>=loss.until-120000 && home.at<=now &&
    !(m.injury?.at>home.at) && distance(home,loss.pose)>=720 && distance(home,pose)<=240 &&
    hp?.current>=.9*hp?.max && st?.current>=.65*st?.max;
}

export function staminaNeeds(c,items,room,seller,atCounter=false) {
  const {memory:m,bot,now,stats}=c,d=m.staminaDemand,g=c.research?.stamina;
  const town=!!c.research?.trade;
  const observed=d?.n>=1 && d.level<=stats.level && d.at>=0 && d.at<=now && now-d.at<=3600000;
  // A sale just freed weight and cash. Finish this supply run even
  // when the last low-stamina fight was over an hour ago.
  const sold=town && Object.values(m.markets || {}).some(s=>s.blocked===0 &&
    s.sold>=0 && s.sold<=now && now-s.sold<=120000);
  // A light pack can reach town without a recent sale. With only a
  // couple of rescue doses left, include a nearby, known +65 counter.
  const topUp=town && !sold && !atCounter && count(items,elixir.wcid)<=2 &&
    Object.values(m.staminaStock || {}).some(q=>q.at<=now && now-q.at<21600000 && q.prices[elixir.wcid]>0);
  // A kill task still rules out a supply detour. If a sale has already
  // opened this healer's shop, buy the rescue doses before leaving.
  if (c.variant!=="adaptive" || c.expedition || !m.quests.earlyExit || m.withdrawing ||
      m.assignment && !(town && atCounter && atSeller(c,seller)) ||
      m.dungeons?.open || m.fatigue || m.pending || m.recoveringSince!=null ||
      (m.danger?.until>now && !homeCounter(c,seller)) ||
      !(g?.potion===378 && g.elixir===2470 && g.refs?.length && stats.level>=10 &&
        (observed || sold || town && atCounter || topUp) && c.kitUses>=6 &&
        room?.main?.free>=2 && room.freeItemSlots>reserveSlots &&
        bot.combat.underAttack?.()===false && !bot.combat.locked)) return;
  const held=items.filter(i=>supplies.some(r=>r.wcid===i.wcid));
  // Some healers only stock +25 potions. Keep those for lighter
  // deficits and still buy +65 elixirs at a subsequent counter.
  if (held.length && !(town && (atCounter || sold || topUp) &&
      held.every(i=>i.wcid===elixir.wcid ? recordedSupply(m,i)===elixir : smallBottle(m,i)) &&
      count(held,elixir.wcid)<12)) return;
  const coins=count(items,273), reserve=100;
  const strong=town || d.low<=.1 || d.n>=2;
  // Avoid walking to refill a paid stack if even one more dose at
  // face value would consume the kit or casting reserve.
  if (held.length) {
    const kits=kitReserve(items,room);
    if (!(elixir.value+20*kits+200<=coins && loadAfter(c,elixir.weight+50*kits)<=98)) return;
  }
  const wanted=(held.length ? [elixir] : strong ? [elixir,potion] : [potion,elixir]).filter(r=>
    coins>=reserve+r.value && loadAfter(c,r.weight)<=100);
  if (wanted.length) return {coins,reserve,wanted,strong,...(topUp && (held.length || !observed) &&
    {nearby:true,depleted:needsElixirStop(c,items) || undefined})};
  // A pilot died at 107% with six kit charges and no stamina.
  // shopOrder offers eligible excess gear first. If still above
  // capacity after sales, allow one 15-burden dose per 15 minutes
  // at a marginal cost of at most 0.1 percentage point. Never cross
  // 100% to do this or count temporary Strength toward capacity.
  const burden=bot.host.TryGetBurden?.(), base=loadAfter(c,0);
  if (!held.length && burden>100 && !m.burdenHold && repeatedDepletion(d,now) && !(m.lightReserveAt>now-900000) &&
      coins>=reserve+potion.value && loadAfter(c,potion.weight)<=Math.min(150,base+.1))
    return {coins,reserve,wanted:[potion],strong,lightReserve:true};
}

// These local ACE merchants list both bottles without "Healer" in
// their title. A template is a lead only. Recheck the live stock.
const traders=new Map([[12308,"Pawn Shopkeep"],[24595,"Thimrin Woodsetter"],[5835,"Provisioner Murdo"]]);
export const staminaVendorIds=[...traders.keys()];

function kitReserve(items,room) {
  return Math.min(Math.max(0,kitTarget-items.filter(healingKit).length),
    Math.max(0,room.freeItemSlots-8));
}

// A dedicated network trip should leave room for several rescue doses
// even if the healer replenishes the kits first.
export function refillFits(c,items,room) {
  return room?.main?.free>=2 && room.freeItemSlots>reserveSlots &&
    loadAfter(c,4*elixir.weight+50*kitReserve(items,room))<=98;
}

// Field left the first two buyers at 48% burden, still carrying 22
// ordinary offers. Recent exhaustion and no reserve can make a final
// sale at a known elixir supplier worthwhile even after unloading.
export function needsElixirStop(c,items) {
  const {memory:m,now,stats}=c, d=m.staminaDemand, g=c.research?.stamina;
  return g?.elixir===elixir.wcid && !!g.refs?.length && d?.level<=stats.level &&
    d.at>=0 && d.at<=now && now-d.at<3600000 && d.n>=1 && d.low>=0 &&
    (d.low<=.12 || d.n>=2 && d.low<=.25) && count(items,273)>=500 &&
    items.filter(i=>supplies.some(r=>i.wcid===r.wcid)).every(i=>smallBottle(m,i));
}

export function staminaMarket(m,needs,shop,key,metres) {
  const site=m.markets?.[key];
  if (!needs || shop.kind!=="vendor" || !(metres<=450) || m.cooldown[key]>m.elapsed ||
      m.shopAfter>m.elapsed || m.danger?.until>m.elapsed ||
      site?.blocked>=2 && !(site.failedAt>=0 && m.elapsed-site.failedAt>=1800000 &&
        Object.values(m.markets).some(s=>recentTrade(s,m.elapsed)))) return;
  // Sanamar's outdoor buyer is 412 m from its healer. Extend only
  // the initial search after an actual transaction in town.
  if (metres>240 && !(needs.strong && shop.via==="placed" &&
      Object.values(m.markets || {}).some(s=>recentTrade(s,m.elapsed)))) return;
  const q=m.staminaStock?.[key];
  if (needs.nearby) {
    const price=q?.prices[elixir.wcid];
    // Sanamar's proven +65 seller is 119 m from the network and
    // 135 m from the bind. A remaining +25 dose is not an elixir.
    const range=needs.depleted && shop.via==="placed" && site?.blocked===0 ? 200 : 90;
    if (metres<=range && q?.at<=m.elapsed && m.elapsed-q.at<21600000 && price>0 &&
        price<=needs.coins-needs.reserve && needs.wanted.includes(elixir)) return 164;
    return;
  }
  if (q && q.at<=m.elapsed && m.elapsed-q.at<3600000)
    return needs.wanted.some(r=>q.prices[r.wcid]>0 && q.prices[r.wcid]<=needs.coins-needs.reserve) ? 164:0;
  // A healer's title permits an inquiry. Only the live stock and
  // price can authorize a purchase.
  if ((/\bhealer\b|apothecary/i.test(shop.name) || shop.name && traders.get(shop.wcid)===shop.name) &&
      (needs.strong || metres<=60)) return 145;
}

export function staminaOrder(c,vendor,items,room,key,target) {
  const seller=target?.guid && target.guid===vendor?.vendorGuid && key==="shop:"+target.wcid+":"+target.objCellId
    ? target:undefined;
  const needs=staminaNeeds(c,items,room,seller,true), h=c.bot.host;
  if (!needs || !vendor?.vendorGuid || !vendor.items?.length || !(vendor.sellMultiplier>0 &&
      vendor.sellMultiplier<=1.900001) || c.memory.cooldown[key]>c.now ||
      !key.startsWith("shop:"+h.TryGetObjectWcid?.(vendor.vendorGuid)+":") ||
      h.TryGetObjectDataIdProperty?.(vendor.vendorGuid,57)) return;
  const prices={},stock=new Map();
  for (const r of [potion,elixir]) {
    const row=vendor.items.find(i=>i.itemGuid && matches(i,r) && i.stackSize===1 &&
      !i.packSlot && i.value===r.value && vendorRemaining(i)>0);
    if (!row) continue;
    const price=vendorLineCost(row,vendor,1);
    if (!(price>0)) continue;
    prices[r.wcid]=price;
    stock.set(r.wcid,row);
  }
  (c.memory.staminaStock ??= {})[key]={at:c.now,prices};
  c.emit("stamina-quote",{key,prices});
  for (const r of needs.wanted) {
    const row=stock.get(r.wcid);
    if (!row) continue;
    const before=count(items,r.wcid);
    const town=c.research?.trade && !needs.lightReserve;
    const limit=town ? 12-before : needs.strong && r===potion && !needs.lightReserve ? 2:1;
    const kits=kitReserve(items,room);
    for(let amount=Math.min(limit,vendorRemaining(row));amount>=1;amount--) {
      const quoted=vendorLineCost(row,vendor,amount), projected=loadAfter(c,r.weight*amount);
      if (!(quoted>0 && quoted<=needs.coins-needs.reserve &&
          (needs.lightReserve ? projected<=Math.min(150,loadAfter(c,0)+.1) : projected<=100))) continue;
      // Keep the first rescue dose affordable. Further doses have to
      // leave room for kits, change and the first tier of reagents.
      if (town && amount+before>1 && !(quoted+20*kits+200<=needs.coins &&
          loadAfter(c,r.weight*amount+50*kits)<=98)) continue;
      return {kind:"buy",guid:vendor.vendorGuid,item:row.itemGuid,amount,wcid:r.wcid,stamina:true,
        coins:needs.coins,before,quoted,projected:Math.ceil(projected),
        ...(before && {paidStacks:items.filter(i=>i.wcid===r.wcid).map(i=>[i.guid,i.stackSize])}),
        ...(needs.lightReserve && {lightReserve:true})};
    }
  }
}
