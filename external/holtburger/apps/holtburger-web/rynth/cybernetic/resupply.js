// At the ordinary loot reserve, the character may already be standing
// beside the next source of supplies. Inspect one accessible corpse
// after a kill. Eligibility, ownership and pickup stay in the VT loop.
import { isEnvCellId, worldXY } from "../nav_frame.js";
import { count, healer, healingKit, lowKit, outOfKits, reserveSlots, kitLimit, kitTarget, marketRoute, retrySupplier, surplus, tradeRoom } from "./economy.js";
import { likelySales } from "./town_trade.js";
import { staminaFraction } from "./provision.js";
import { approachHazards, crossesHazard, encounterReview, hazardDistance } from "./prospect.js";
import { distance } from "./trail.js";
import { tile } from "./planner.js";
import { scrivenerScroll, magicMarket, magicNeeds } from "./magic_shop.js";
import { needsElixirStop, staminaMarket, staminaNeeds } from "./stamina.js";
import { armorMarket } from "./armor.js";
import { foci, preparationTier, taper, scarabs, taperCount } from "./item_magic.js";
import { noteNeeds, noteMarket } from "./trade_notes.js";

// A long trip is worthwhile for a missing cast, not for topping off
// a stack. Keep both halves of a learned lifestone route funded.
function shortOfComponents(c,items) {
  const s=c.magic;
  const tier=Math.max(1,...s.auras.map(a=>a.spell?.tier || 0));
  const pair=s.tie && s.recall && preparationTier(c)>=3;
  const reserve=pair ? (s.tier>=3 ? 2:3) : 0;
  return s.tapers<Math.max(taperCount[tier],reserve*3) || !count(items,scarabs[tier]) ||
    reserve>0 && s.copper<reserve;
}

// A new sale can fund a missing focus. Conversely, a hunter who bought
// a focus from a higher-tier scrivener may still need the apprentice.
export function focusSellers(c,items) {
  const {memory:m,now,magic:s,research:r,bot}=c;
  const proven=s?.focus && s.tier>=2 && m.auraAt!=null && m.auraAt<=now;
  if (!(r?.trade && m.meleeBuild && s?.caster && s.training>=2 && s.tier>=1 &&
      (s.lead>0 && s.tapers>0 || proven) && c.life?.conversion?.training>=2 && c.kitUses>=6 &&
      !!s.focus===items.some(i=>i.wcid===foci))) return [];
  const room=bot.host.TryGetPackRoomCached?.();
  if (!(room?.main?.free>=2 && room.freeItemSlots>=2)) return [];
  if (!s.focus && !(room.containers?.free>=1 &&
      s.auras.some(a=>a.book.some(id=>r.itemMagic.auras.find(p=>p.category===a.category)
        ?.spells.some(spell=>spell.id===id && spell.tier===1))))) return [];
  const needs=s.focus && magicNeeds(c,items,room);
  const components=proven && shortOfComponents(c,items) &&
    needs?.wanted.filter(i=>i.wcid===taper || scarabs.includes(i.wcid));
  if (s.focus && !(components?.length || needs?.wanted.some(i=>i.spell && !i.life))) return [];
  const coins=count(items,273),out=[];
  for (const p of r.magicVendors || []) {
    if (p.kind!=="vendor" || p.via!=="placed" || !p.wcid || !p.name) continue;
    const key="shop:"+p.wcid+":"+tile(p),site=m.markets?.[key],q=m.magicStock?.[key];
    if (m.cooldown[key]>now || site?.blocked) continue;
    if (s.focus) {
      if (components?.length && site?.blocked===0 && q?.at<=now && now-q.at<21600000 &&
          site.quote?.at>=q.at) {
        const row=q.lines?.find(i=>components.some(w=>w.wcid===i.wcid) && i.price>0 && coins-i.price>=100);
        if (row) {
          out.push({p,key,component:row.wcid,price:row.price,priority:-1});
          continue;
        }
      }
      if (!s.tapers) continue;
      const offer=scrivenerScroll(c,p,key,needs);
      if (offer) out.push({p,key,...offer,priority:needs.wanted.findIndex(r=>r.wcid===offer.scroll)});
      continue;
    }
    if (site?.blocked!==0 ||
        !(q?.at<=now && now-q.at<21600000 && site.quote?.at>=q.at)) continue;
    const price=q.lines?.find(i=>i.wcid===foci)?.price;
    if (price>0 && price<=25000 && coins-price>=100) out.push({p,key,price});
  }
  return out;
}

// The same merchant can be reached directly from the lifestone or
// through the Town Network. Check the book and the arrival afresh.
export function focusArrival(c,items,key,pose) {
  if (!pose?.objCellId || isEnvCellId(pose.objCellId) || !c.magic?.caster) return;
  const stall=focusSellers(c,items).find(s=>s.key===key);
  if (!stall || !(distance(pose,stall.p)<=270)) return;
  const {price,scroll,component}=stall;
  c.memory.focusVisit={key,price,...(scroll && {scroll}),...(component && {component}),
    arrivedAt:c.now,until:c.now+300000};
  c.memory.shopAfter=c.now;
  return true;
}

// Field sold twenty gems, missed two doors and left with dozens of
// weapons and scrolls. A different town is worthwhile only for a
// substantial, saleable load and a proven, broad-access counter.
export function pawnBuyers(c,items,wall=Date.now()) {
  const {memory:m,research:r,bot,now}=c;
  if (!r?.trade || !m.meleeBuild || !bot.host.TryGetPackRoom || c.kitUses<6) return [];
  const visits=Object.values(m.markets || {});
  const interrupted=visits.some(v=>v.sold>=0 && v.sold<=now && now-v.sold<=2700000) &&
    visits.some(v=>v.blocked && v.failedAt>=0 && v.failedAt<=now && now-v.failedAt<=1800000);
  if (!interrupted && !Object.values(c.routes?.counters || {}).some(q=>q.reopenedAfter!=null)) return [];
  const room=tradeRoom(bot.host,items,m,r.trade);
  if (!(room?.goods?.length>=8 && room.main.free>=2 && room.freeItemSlots>=2)) return [];
  const light=!(bot.host.TryGetBurden?.()>=90 || room.freeItemSlots<12);
  if (light && !needsElixirStop(c,items)) return [];
  const out=[];
  for (const p of r.townBuyers || []) {
    if (!(p.wcid===12308 && p.name==="Pawn Shopkeep" && p.kind==="vendor" && p.via==="placed" &&
        isEnvCellId(p.objCellId))) continue;
    const key="shop:"+p.wcid+":"+tile(p),site=m.markets?.[key];
    const retry=site?.blocked>0 && site.blocked<=2 && site.failedAt>=0 && now-site.failedAt>=1800000 &&
      c.routes?.counters?.[key]?.reopenedAfter===site.failedAt;
    if (m.cooldown[key]>now || !retry && (!interrupted || site?.blocked)) continue;
    const observed=predicate=>r.evidence?.some(e=>e.predicate===predicate && e.basis==="observation" &&
      e.wcid===p.wcid && e.kind===p.kind && e.name===p.name && e.value===p.objCellId &&
      e.samples>0 && e.until>wall && e.until<=wall+21600000);
    if ((light || retry) && !observed("soldElixirInside")) continue;
    if (!observed("soldKitInside") && !(site?.sold>=0 && site.sold<=now && now-site.sold<21600000)) continue;
    const {n}=likelySales(p,site,room.goods,now);
    if (n>=8 && n>=room.goods.length/2) out.push({p,key,offers:n,...(retry && {retry})});
  }
  // Leave an ordinary proven buyer ahead of an experimental revisit.
  return out.some(row=>!row.retry) ? out.filter(row=>!row.retry) : out;
}

// Share the same actual prices, burden checks and stock evidence for
// a short walk from home and a network exit in a different town.
export function elixirSellers(c,items,room) {
  const {memory:m,now,research:r}=c;
  if (!r.provisionVendors?.length || !needsElixirStop(c,items)) return [];
  const needs=staminaNeeds(c,items,room),id=r.stamina.elixir;
  if (!needs?.wanted.some(i=>i.wcid===id)) return [];
  const sellers=[];
  for (const p of r.provisionVendors) {
    if (p.kind!=="vendor" || p.via!=="placed" || !p.wcid) continue;
    const key="shop:"+p.wcid+":"+tile(p),q=m.staminaStock?.[key],price=q?.prices?.[id];
    if (m.markets?.[key]?.blocked===0 && q?.at>=0 && q.at<=now && now-q.at<21600000 &&
        price>0 && price<=needs.coins-needs.reserve && !(m.cooldown[key]>now))
      sellers.push({key,p,price,elixir:id,priority:-1});
  }
  return sellers;
}

function homeElixir(c,from,items,room) {
  const {memory:m,now}=c;
  if (m.shopAfter>now || m.danger?.until>now) return;
  return elixirSellers(c,items,room).filter(s=>distance(from,s.p)<=200)
    .sort((a,b)=>distance(from,a.p)-distance(from,b.p))[0]?.key;
}

// Reassess the remaining inventory after each transaction. A successful
// gem sale need not end the visit while a shopkeeper still buys weapons.
// Bound unsuccessful approaches so a closed counter cannot starve hunts.
export function townCounters(c,pose,items,live) {
  const {memory:m,now,bot,stats,research:r}=c;
  const hp=stats.vitals[1];
  if (!(r?.trade && m.meleeBuild && m.quests.earlyExit && !m.assignment && !m.withdrawing &&
      !m.fatigue && !m.pending && !m.burdenHold && !m.dungeons?.open && !m.prospects?.open &&
      !(m.danger?.until>now || m.shopAfter>now || m.exploreUntil>now) && m.recoveringSince==null &&
      !isEnvCellId(pose.objCellId) && hp.current>=.75*hp.max && staminaFraction(stats)>=.2 &&
      !bot.combat.locked && bot.combat.underAttack?.()===false && Array.isArray(live) &&
      !live.some(p=>p.kind==="creature" && !(distance(pose,p)>18)))) return;
  const tired=staminaFraction(stats)<.45;
  if (tired && !(m.saleVisit?.until>now && m.saleVisit.key &&
      homeElixir(c,pose,items,bot.host.TryGetPackRoomCached?.())===m.saleVisit.key)) return;
  const sites=Object.values(m.markets || {});
  const failed=sites.filter(s=>s.blocked>0 && s.failedAt<=now && now-s.failedAt<180000).length;
  const places=new Map();
  for (const p of [...live,...(r.townBuyers || []),...(r.magicVendors || []),...(r.provisionVendors || [])]) {
    if (p.kind!=="vendor" || !p.wcid || !p.name || !(p.guid || p.via==="placed")) continue;
    const metres=distance(pose,p);
    const key="shop:"+p.wcid+":"+tile(p),site=m.markets?.[key];
    if (tired && key!==m.saleVisit.key) continue;
    const expected=m.saleVisit?.key===key && m.saleVisit.until>now && m.saleVisit.offers>=8;
    if (!(metres<=(expected ? 360:failed>=2 ? 5:270))) continue;
    if (places.has(key) || m.cooldown[key]>now || metres>5 &&
        (site?.blocked>=2 && now-site.failedAt<1800000 || site?.blocked && now-site.failedAt<180000)) continue;
    places.set(key,{p,key,metres,site,expected});
  }
  if (!places.size) return;
  const room=tradeRoom(bot.host,items,m,r.trade);
  if (!(room?.goods && room.main.free>=1 && room.freeItemSlots>=1)) return;
  const coins=count(items,273),held=items.filter(healingKit).length,burden=bot.host.TryGetBurden?.();
  const magic=c.magic && magicNeeds(c,items,room),bottles=staminaNeeds(c,items,room);
  const notes=noteNeeds(c,items,room);
  const recent=sites.some(s=>s.sold<=now && now-s.sold<120000);
  const stops=new Map();
  for (const {p,key,metres,site,expected} of places.values()) {
    const {n,known}=likelySales(p,site,room.goods,now);
    const supply=staminaMarket(m,bottles,p,key,metres);
    const armor=armorMarket(c,room,site,p,metres,coins);
    const reserved=m.focusVisit?.key===key && m.focusVisit.until>now &&
      magic?.wanted.some(i=>i.wcid===(m.focusVisit.scroll ?? m.focusVisit.component ?? foci)) &&
      m.focusVisit.price<=coins-100;
    const spell=reserved || magicMarket(m,magic,p,key,metres);
    const kits=held<kitTarget && (metres<=90 || !held && metres<=180) &&
      room.main.free>=3 && room.freeItemSlots>(m.auraAt==null ? 8:4) && coins>=120 && burden>0 && burden<=96 &&
      (site?.quote?.kitCost>0 && site.quote.kitCost<=20 && site.quote.at<=now && now-site.quote.at<21600000 ||
        healer(p) && !(m.noKits?.[p.wcid]?.at>=now-3600000) && !site?.quote);
    const sale=n>0 && (expected || n>=3 || known || recent || burden>=95 || metres<=60);
    const note=notes ? noteMarket(m,notes,p,key,metres) : 0;
    if (!(sale || spell || supply || kits || armor || note)) continue;
    const score=Math.max(sale ? (expected ? 260:150)+Math.min(45,n)+(known ? 8:0)+(burden>=95 ? 14:0):0,
      supply ? 169:0,reserved ? 235:spell ? m.auraAt==null ? 176:158:0,kits ? !held ? 199:146:0,
      armor ? 182:0,note);
    stops.set(key,{p,priority:score+(metres<=5 ? 70:0),buyer:sale ? known ? "quote":"title":undefined,
      offers:sale ? n : undefined,
      provisionShop:!!supply,magicShop:!!spell,noteShop:!!note,restock:true,
      errand:sale ? "sell" : supply ? "stamina" : armor ? "armor" : spell ? "magic" : kits ? "kits" : note ? "notes" : undefined});
  }
  if (stops.size) return stops;
}

// The Yaraq scrivener supplied three spells. The next trip started
// only 77 m from an archmage carrying all their ingredients. Give the
// ordinary shop planner a turn before reserving stamina for travel.
export function localPreparation(c,pose,items,live) {
  const {bot,memory:m,now,stats,research:r}=c;
  const hp=stats.vitals[1];
  if (!(c.kitUses>=6 && hp?.max>0 && hp.current>=.75*hp.max && staminaFraction(stats)>=.5 &&
        m.quests.earlyExit && !m.withdrawing && !m.fatigue && !m.pending && !m.assignment &&
        !m.burdenHold && !(m.danger?.until>now) && !(m.shopAfter>now) &&
        !bot.combat.locked && bot.combat.underAttack?.()===false && Array.isArray(live) &&
        !live.some(p=>p.kind==="creature" && !(distance(pose,p)>12)))) return;
  const room=bot.host.TryGetPackRoomCached?.();
  if (!room) return;
  const bottles=staminaNeeds(c,items,room);
  const dry=c.magic?.focus && m.auraAt!=null && shortOfComponents(c,items);
  const magic=(dry || m.auraAt==null && !c.magic?.focus) && magicNeeds(c,items,room);
  const first=magic && magic.coins-magic.reserve>=75 && magic.wanted.some(p=>p.formula ||
    dry && (p.wcid===taper || scarabs.includes(p.wcid)));
  if (!first && !bottles?.strong) return;
  for (const p of [...(bottles?.strong ? r.provisionVendors || [] : []),
       ...(first ? r.magicVendors || [] : [])]) {
    if (p.via!=="placed" || p.kind!=="vendor") continue;
    const metres=distance(pose,p);
    if (!(metres<=180)) continue;
    const key="shop:"+p.wcid+":"+tile(p);
    if (bottles?.strong && staminaMarket(m,bottles,p,key,metres)) return {key,metres,need:"stamina"};
    if (first && (/archmage/i.test(p.name) || dry && m.magicStock?.[key]?.lines?.some(
        i=>i.wcid===taper || scarabs.includes(i.wcid))) && magicMarket(m,magic,p,key,metres))
      return {key,metres,need:"ingredients"};
  }
}

// A solvent traveller kept opening corpses after the last charge.
// At 150% burden the route to a proven supplier is no longer viable.
// Preserve the last two slots for the separate, stationary kit search.
export function protectSupplyRoom(c,pose,items,burden) {
  const {memory:m,bot,stats}=c,loot=bot.loot;
  if (!loot || !m.quests.earlyExit || !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      m.recoveringSince!=null || m.assignment || m.dungeons?.open || m.prospects?.open ||
      m.pending || !items.length || items.some(healingKit) || !(stats?.level>=10) ||
      loot.trophy || loot.reservePickup || loot._ownCorpse || !(count(items,273)>=100)) return false;
  const room=bot.host.TryGetPackRoomCached?.(), hp=stats.vitals?.[1];
  if (!(room?.freeItemSlots>reserveSlots) || !(burden>=(m.limitLoot ? 120:135) ||
      room.main?.free<2 && hp?.current>0 && hp.current<.6*hp.max)) return false;
  if (!loot.pendingItem && !bot.combat?.locked && bot.kernel?.action==="Loot") {
    const state=loot.yieldForRetreat?.(true);
    if (state) c.emit("supply-space",{state,burden,free:room.freeItemSlots,mainFree:room.main?.free});
  }
  return true;
}

// A 411 m supply run reached the shop door in 120 s. Allow time to
// cross that threshold if the actual seller is visible. The original
// clock, normal door exclusions and stuck detection keep running.
export function shopArrival(c,pose,live) {
  const {goal:g,memory:m,now,bot}=c;
  if (g?.kind!=="shop" || !g.restock || !(g.provisionShop || g.magicShop) ||
      !(g.distance>=180 && now-g.start>=105000 && now-g.start<145000) ||
      !g.entrance || !pose?.objCellId || !isEnvCellId(g.objCellId) ||
      g.objCellId>>>16!==pose.objCellId>>>16 || g.key!=="shop:"+g.wcid+":"+g.objCellId ||
      m.cooldown[g.key]>now || m.markets?.[g.key]?.blocked>=2 || m.pending ||
      m.withdrawing || m.fatigue || m.recoveringSince!=null || m.danger?.until>now ||
      bot.combat.locked || bot.combat.underAttack?.()!==false ||
      !(bot.host.nearbyRangeM>=36 || bot.host.nearbyRangeM===0)) return;
  const remaining=distance(pose,g), hp=c.stats.vitals[1], st=c.stats.vitals[3];
  if (!(remaining<=12 && hp.current>=.8*hp.max && st.current>=.4*st.max &&
      (isEnvCellId(pose.objCellId) || distance(pose,g.entrance)<=5) &&
      live?.some(p=>p.kind==="vendor" && p.guid && p.wcid===g.wcid && p.name===g.name &&
        p.objCellId===g.objCellId && distance(p,g)<.5)) ||
      live.some(p=>p.kind==="creature" && !(distance(pose,p)>=36))) return;
  if (!g.arrivalAt) {
    g.arrivalAt=now;
    c.emit("shop-arrival",{key:g.key,remaining,elapsedMs:now-g.start});
  }
  return true;
}

// The XP timer can expire halfway from a town landing to a supplier or
// collector. Keep one moving errand, with the normal route, threat and
// 120 s goal limits. A distant waypoint alone never earns an extension.
export function movingErrand(c,pose,state) {
  const {memory:m,goal:g,now}=c;
  if (!g || !["replan","relocate"].includes(state) || !(g.start<=now && now-g.start<105000) ||
      m.withdrawing || m.fatigue || m.danger?.until>now || m.recoveringSince!=null ||
      !(c.stats.vitals[1]?.current>=.65*c.stats.vitals[1]?.max)) return;
  const refill=g.restock && c.kitUses>0 && c.kitUses<=m.resupply?.refill && m.resupply.until>now;
  const shop=g.kind==="shop" && (!c.kitUses || refill) && g.supplier && g.key===m.resupply?.key &&
    m.resupply.stall?.supplierKey===g.key && m.resupply.stall.samples>=2 &&
    (m.resupply.until>now || g.paidRetry && retrySupplier(m,m.resupply.stall,c.pack()?.pyreals));
  const give=g.kind==="give" && g.trade?.trophy && !m.submitted?.[g.quest] &&
    m.trophies?.[g.trade.trophy]?.item===g.item && m.loot?.[g.item]===g.trade.trophy;
  const task=m.assignment;
  const report=g.kind==="talk" && g.contract?.report && task?.count>0 &&
    task.progress===task.count && task.count===g.contract.count && task.subject===g.contract.subject &&
    task.contact===g.wcid && g.wcid===g.contract.contact && task.target===g.contract.target;
  if (!shop && !give && !report) return;
  const remaining=distance(pose,g);
  const previous=g.lastReviewMetres ?? g.distance;
  // The strategic clock can expire within seconds of a town arrival.
  // A measured 16.7 m approach in 5.2 s was rejected for not reaching
  // 24 m yet. Only the first replan can use the shorter distance.
  const elapsedMs=now-g.start;
  // The five-minute XP boundary fell 2.585 s after a confirmed
  // landing. Restrict this one check to the first walk at that gate.
  // Require actual motion towards the same stall. The next check
  // needs the usual 24 m and the movement timeouts still apply.
  const visit=m.resupply;
  if (shop && g.restock && g.lastReviewMetres==null && elapsedMs>0 && elapsedMs<=4000 &&
      visit.arrivedAt>=0 && g.start>=visit.arrivedAt && g.start-visit.arrivedAt<=1000 &&
      visit.until===visit.arrivedAt+600000 && (c.kitUses===0 || refill) && !m.pending &&
      c.bot?.router?.state==="WALK" && !c.bot.combat?.locked &&
      g.objCellId===visit.stall.objCellId && g.wcid===visit.stall.wcid && distance(g,visit.stall)<.5 &&
      remaining<=420 && previous-remaining>=.5) {
    g.lastReviewMetres=remaining;
    return {remaining,closed:previous-remaining,elapsedMs,arrival:true};
  }
  const minimum=state==="replan" && g.lastReviewMetres==null && elapsedMs<12000
    ? Math.max(12,2*elapsedMs/1000) : 24;
  if (!(remaining>=0 && remaining<=420 && previous-remaining>=minimum &&
      g.distance-remaining>=Math.max(minimum,elapsedMs/1000))) return;
  g.lastReviewMetres=remaining;
  return {remaining,closed:g.distance-remaining,elapsedMs};
}

// A generated vendor in the atlas is a possibility. It cannot supply a
// stranded character from 300 m away, especially after a failed approach.
// Prefer an accessible local lead or a previously used supplier, and
// honour more recent personal evidence about the goods on offer.
export function localAlternative(c,pose,p,coins) {
  if (p.kind!=="vendor") return false;
  const d=distance(p,pose);
  if (!(d<480)) return false;
  const key="shop:"+p.wcid+":"+tile(p);
  const {memory:m,now}=c, site=m.markets?.[key];
  const missing=m.noKits?.[p.wcid];
  if (m.cooldown[key]>now || missing?.name===p.name && missing?.at<=now && now-missing.at<3600000)
    return false;
  const quote=site?.quote;
  if (quote?.at<=now && now-quote.at<3600000 && !(quote.kitCost>0 && quote.kitCost<=coins-50))
    return false;
  // Holtburg's 12 nearby scroll counters, wedding planner and barkeeper
  // used to prevent travel to a paid healer. Keep a counter already in
  // reach and honour fresh positive evidence regardless of the title.
  if (d<=5) return true;
  const reports=(c.research?.evidence || []).filter(e=>e.wcid===p.wcid && e.name===p.name);
  const stocked=quote?.kitCost>0 || c.research?.supplies?.includes(p.name) ||
    reports.some(e=>e.predicate==="stockedKits" && e.value===true ||
      e.predicate==="soldKitAt" || e.predicate==="soldKitInside");
  if (!stocked && !p.kitLead && !healer(p) && !/shopkeep|merchant|provisioner/i.test(p.name)) return false;
  if (p.guid && d<=60) return true;
  if (site?.blocked) return false;
  if (site?.bought<=now && now-site.bought<21600000 &&
      quote?.kitCost>0 && quote.kitCost<=coins-50) return true;
  // A placed shopkeeper repeatedly showed full inventories without
  // a kit. Don't let that map pin veto a personally paid supplier.
  // Keep nearby counters and any contradictory stock evidence.
  if (!stocked && reports.some(e=>e.predicate==="stockedKits" && e.value===false && e.samples>=2)) return false;
  return d<=180 && (p.guid || p.via!=="generator");
}

// A failed walk from a town landing can leave us too close for a
// fresh transfer but beyond the normal 480 m vendor search. Require
// the original, personally paid outdoor stall and the one permitted
// timeout retry. Inspect the corridor before choosing any heading.
export function returningStall(c,pose,live,items) {
  const {memory:m,now,stats,bot}=c;
  const visit=m.resupply, p=visit?.stall;
  if (!p || !(visit.until<=now) || p.via!=="placed" || p.kind!=="vendor" ||
      !(p.samples>=3 && p.supplierKey===visit.key && visit.key==="shop:"+p.wcid+":"+tile(p)) ||
      !(c.kitUses===0 && m.quests.earlyExit && stats.level>=10 && pose?.objCellId &&
        !isEnvCellId(pose.objCellId) && distance(pose,p)<=900) ||
      visit.walkAt!=null && !(visit.walkAt<=now && now-visit.walkAt<120000) ||
      m.recoveringSince!=null || m.withdrawing || m.fatigue || m.pending || m.assignment ||
      m.burdenHold || m.danger?.until>now || m.shopAfter>now || m.prospects?.open || m.dungeons?.open ||
      bot.combat.locked || bot.combat.underAttack?.()!==false ||
      !(bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0)) return;
  const pack=c.pack(),hp=stats.vitals[1],coins=count(items,273);
  if (!(pack?.mainFree>=2 && pack.free>=2 && pack.burdenPercent<150 && coins>=200 &&
      hp.current>=.8*hp.max && staminaFraction(stats)>=.55 && c.health?.pressure<=.25 &&
      c.health.deficit<=3 && retrySupplier(m,p,coins)) || items.some(healingKit) ||
      live.some(q=>q.kind==="creature" && distance(pose,q)<=36 || localAlternative(c,pose,q,coins))) return;
  const town=c.research.dungeons?.network?.towns?.find(t=>t.shops?.some(q=>
    q.supplierKey===visit.key && q.name===p.name && q.objCellId===p.objCellId && distance(q,p)<1));
  if (!town) return;
  const hazards=approachHazards(c,town.grounds || [],live);
  const here=worldXY(pose.objCellId,pose.x,pose.y),there=worldXY(p.objCellId,p.x,p.y);
  const direct=distance(pose,p)<=420 && !crossesHazard(here,there,hazards);
  return {stall:{...p,paidRetry:true},hazards,here,there,direct};
}

// Only reorder an existing terrain-checked scout. Combat, safer
// bearings, a local supplier or a different mission can still win.
export function stallHeading(options,pose,retry) {
  if (!retry || retry.direct || !options.length) return options;
  const {stall,hazards,here,there}=retry;
  const plain=g=>["scout","hunt","retrace","revisit"].includes(g.kind) && !g.quest &&
    !g.journey && !g.dungeon && !g.investigation && !g.search && !g.nest && !g.escape;
  const first=options[0];
  if (!plain(first) || first.kind==="hunt" && first.guid && first.distance<=48 ||
      options.some(g=>g.kind==="shop" && (g.restock || g.distance<=12))) return options;
  const limit=distance(pose,stall)-24;
  let best,score=Infinity;
  for (const g of options) {
    if (g.kind!=="scout" || !plain(g) || !(g.distance>=24 && g.distance<=49) || isEnvCellId(g.objCellId)) continue;
    const remaining=distance(g,stall);
    const point=worldXY(g.objCellId,g.x,g.y);
    if (!(remaining<=limit) || crossesHazard(here,point,hazards)) continue;
    // At Sanamar eight possible bosses sit across the direct line.
    // Prefer a bearing that clears the line ahead. Never dispatch a
    // shop walk until the entire remaining segment is clear.
    const margin=hazards.reduce((a,p)=>Math.min(a,hazardDistance(point,there,p)),108);
    const cost=remaining+2*(108-margin);
    if (cost<score) { best=g; score=cost; }
  }
  return best ? [{...best,stallApproach:stall.supplierKey},...options.filter(g=>g!==best)] : options;
}

// A shop key identifies a tile. Resolve an actual outdoor stall with
// matching personal terms before spending the last kit on the walk.
// Check the route again from the real landing after a recall.
export function paidStall(c,key,from) {
  const {memory:m,research,now}=c,site=m.markets?.[key];
  if (!(from?.objCellId && !isEnvCellId(from.objCellId) &&
      site?.blocked===0 && site.kitPaid>0 && site.quote?.kitCost===site.kitPaid &&
      [site.bought,site.quote.at].every(t=>t>=0 && t<=now && now-t<21600000)) ||
      m.cooldown?.[key]>now || !research?.creatureLevels) return;
  for (const town of research.dungeons?.network?.towns || []) {
    const stall=town.shops?.find(p=>p.supplierKey===key && p.via==="placed" &&
      p.kind==="vendor" && p.samples>=3 && (p.objCellId&65535)>=1 && (p.objCellId&65535)<=64 &&
      key==="shop:"+p.wcid+":"+tile(p) && distance(from,p)<=420);
    if (!stall || !town.grounds || m.noKits?.[stall.wcid]?.at>=site.quote.at) continue;
    if (!crossesHazard(worldXY(from.objCellId,from.x,from.y),worldXY(stall.objCellId,stall.x,stall.y),
        approachHazards(c,town.grounds,[],from))) return stall;
  }
}

// An unexpected transfer can strand an empty pack kilometres from the
// last known shop. Evaluate the shop and the departure independently.
function supplierNearHome(c,pose,items,live,preparing) {
  const { memory:m, now, stats, bot } = c;
  const home = m.returnPoint, hp = stats.vitals[1];
  const room=bot.host.TryGetPackRoomCached?.();
  const coins=count(items,273);
  const empty=outOfKits(room,items,m);
  // After a retreat the field alarm can clear on stamina alone.
  // With no kit, seek a *previously used* outdoor supplier from a
  // quiet position instead of waiting for full health in the old camp.
  const recovering=empty && !preparing && m.withdrawalOrigin?.until>now &&
    stats.level>=10 && hp.current>=.45*hp.max && staminaFraction(stats)>=.45 &&
    (bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0) &&
    !live.some(p=>p.kind==="creature" && distance(p,pose)<=48);
  const fit=staminaFraction(stats)>=(preparing ? .2:.35);
  // Three to five uses can sustain local combat but block a transfer
  // to harder ground. Leave early only after measured low returns,
  // for a stall this traveller recently paid, with no outstanding trip.
  const early=c.kitUses>2 && lowKit(items,c.kitUses) && encounterReview(c);
  const refill=early?.low && early.samples>=6 && early.near*3<=early.samples &&
    !(m.resupply?.until>now-900000) && !m.burdenHold && !(m.danger?.until>now);
  // A pilot with 108 pyreals and two charges could cover its own
  // 17-pyreal price and retain 50. Keep the general 200-pyreal
  // requirement for unverified sellers and earlier top-ups.
  const limited=coins>=100 && coins<200 && stats.level>=10 && c.kitUses>0 && c.kitUses<=2 &&
    room?.freeItemSlots>=2 && !m.burdenHold && !(m.danger?.until>now || m.resupply?.until>now);
  const last=!c.research?.trade && room?.main?.free>=2 && lowKit(items,c.kitUses) && (c.kitUses<=2 || refill) &&
    (coins>=200 || limited) && hp.current>=.85*hp.max && fit;
  // A solvent traveller can spend ten minutes scouting empty hills
  // just outside the merchant's walking radius. Only shorten the trip
  // for a proven source when the return point is materially closer.
  const dry=empty && coins>=200 && stats.level>=10 && hp.current>=.9*hp.max &&
    staminaFraction(stats)>=.55 && now-m.metrics?.lastXpMs>=180000;
  if (!c.research || !m.quests.earlyExit || m.assignment || m.withdrawing || m.fatigue ||
      m.recallAfter > now || m.cooldown.recall > now || m.pending || !items.length ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) ||
      !home?.objCellId || isEnvCellId(home.objCellId) || now-home.at > 7200000 ||
      home.at > now || distance(home,pose) < (dry ? 720 : 1600) || !bot.host.RecallToLifestone ||
      !(hp.current >= hp.max * .7 || recovering) || bot.combat.locked ||
      !(empty || last) ||
      [...(c.atlas || []),...live].some(p=>localAlternative(c,pose,p,coins))) return;
  const [x,y] = worldXY(home.objCellId,home.x,home.y);
  const short=distance(home,pose)<1600;
  for (const [key,p] of Object.entries(m.markets || {})) {
    const tile = /^shop:\d+:(\d+),(\d+)$/.exec(key);
    if (p.blocked>=(tile ? 2 : 3) || m.cooldown[key]>now ||
        !(p.quote?.kitCost>0 && p.quote.kitCost<=kitLimit(m,items,key))) continue;
    if (limited && last && !paidStall(c,key,home)) continue;
    if (refill && !(tile && p.kitPaid===p.quote.kitCost && p.bought<=now &&
        now-p.bought<21600000 && p.quote.at<=now && now-p.quote.at<21600000 &&
        (p.blocked===0 || p.blocked===1 && p.failedAt>=p.bought && now-p.failedAt>=900000 &&
          !m.places?.[key]?.failedEntrance) && !(m.noKits?.[key.split(":")[1]]?.at>=p.quote.at))) continue;
    if (hp.current<hp.max*.7 && (!tile || p.blocked!==0 ||
        !(p.quote.at<=now && now-p.quote.at<21600000) || m.noKits?.[key.split(":")[1]]?.at>=p.quote.at)) continue;
    if (!tile) {
      const vendor=c.research.suppliers?.find(v=>v.supplierKey===key);
      const proven=p.blocked===0 && p.bought<=now && now-p.bought<21600000;
      const lead=vendor?.corroborated && coins>=200 &&
        (p.blocked===0 || p.blocked===1 && now-p.failedAt>=900000 ||
          empty && p.blocked===2 && vendor.retry && now-p.failedAt>=3600000);
      if (vendor && (proven || lead) && fit && distance(home,vendor)<=460 &&
          !(m.noKits?.[vendor.wcid]?.at>=p.quote.at) &&
          (!short || distance(pose,vendor)-distance(home,vendor)>=300)) return key;
      continue;
    }
    if (!(p.bought>=0 && p.bought<=now && now-p.bought<21600000)) continue;
    const ax=+tile[1]*24+12,ay=+tile[2]*24+12,fromHome=Math.hypot(ax-x,ay-y);
    const [px,py]=worldXY(pose.objCellId,pose.x,pose.y);
    if (fromHome<=460 && (!short || Math.hypot(px-ax,py-ay)-fromHome>=300)) return key;
  }
}

export function supplyReturn(c,pose,items,live) {
  if (c.bot.combat.underAttack?.()!==false ||
      live.some(p=>p.kind==="creature" && distance(pose,p)<30)) return;
  return supplierNearHome(c,pose,items,live,false);
}

export function noteReturn(c,pose,items,live) {
  const {memory:m,now,stats,bot,research:r}=c;
  const home=m.returnPoint,hp=stats?.vitals?.[1],st=stats?.vitals?.[3];
  if (!r?.trade || !m.meleeBuild || !m.quests?.earlyExit || m.assignment || m.withdrawing ||
      m.fatigue || m.pending || m.recoveringSince!=null || m.danger?.until>now ||
      m.shopAfter>now || m.recallAfter>now || m.cooldown?.recall>now ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !home?.objCellId || isEnvCellId(home.objCellId) ||
      !(now>=home.at && now-home.at<7200000) || distance(home,pose)<=480 ||
      !bot.host.RecallToLifestone || bot.combat.locked || bot.combat.underAttack?.()!==false ||
      !(bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0) || !Array.isArray(live) ||
      live.some(p=>p.kind==="creature" && distance(pose,p)<=24) ||
      !(hp?.max>0 && hp.current>=.7*hp.max && st?.max>0 && st.current>=.4*st.max)) return;
  const room=bot.host.TryGetPackRoomCached?.() || bot.host.TryGetPackRoom?.();
  const needs=noteNeeds(c,items,room);
  if (needs?.mode!=="buy" || needs.budget<20000) return;
  const places=[...(r.townBuyers||[]),...(r.magicVendors||[]),...(r.provisionVendors||[])];
  let best;
  for (const p of places) {
    if (p.kind!=="vendor" || !p.wcid || !p.name || !(p.guid || p.via==="placed")) continue;
    const metres=distance(home,p),key="shop:"+p.wcid+":"+tile(p);
    if (!(metres<=270) || !noteMarket(m,needs,p,key,metres)) continue;
    if (!best || metres<best.metres) best={key,metres};
  }
  return best?.key;
}

// Pressure and missing ranks can linger for minutes after the wound
// heals. Use measured caps and recent injuries for a depleted shopper.
export function healedShopper(c) {
  const {memory:m,stats,health,now}=c;
  const hp=stats.vitals[1],st=stats.vitals[3];
  return !health?.vitae && health?.expected>0 && health.enduranceReview?.expected>0 &&
    hp.max>=.95*health.expected && st?.max>=.95*health.enduranceReview.expected &&
    hp.current>=.95*hp.max && !(m.injury?.at>now-90000) &&
    m.staminaDemand?.n>=2 && c.kitUses>=12;
}

// Revisit a buyer near a verified recall landing when a loaded hunt
// has dried up or has exhausted its stamina supplies. Quoted terms
// qualify the walk. The live counter must still accept each item.
function homeBuyer(c,items,low) {
  const {memory:m,now,health,research:r,bot:{host}}=c;
  const recent=m.prospects?.recent;
  if (!r?.trade || !m.meleeBuild || !host.TryGetPackRoom ||
      !host.TryGetBurden || m.prospects?.open || m.dungeons?.open || m.research?.pair ||
      m.saleVisit?.until>now || m.resupply?.until>now ||
      m.burdenHold || m.injury?.at>now-30000 || health?.vitae) return;
  const calm=health?.pressure<=.5 && health.deficit<=3;
  if (!calm && !healedShopper(c)) return;
  const burden=host.TryGetBurden(), empty=needsElixirStop(c,items);
  const dry=recent?.length && now>=600000 && !recent.some(p=>p.at>now-600000);
  // A light but full pack can disqualify a pincer trip. Leave a poor
  // hunt only when a proven counter will take several current offers.
  const tight=c.trophySlots>0 && host.TryGetPackRoomCached?.()?.freeItemSlots<c.trophySlots &&
    (dry || encounterReview(c)?.low);
  if (!(burden>0 && burden<150 && (empty || burden>=90 && dry || tight))) return;
  const healer=empty && homeElixir(c,m.returnPoint,items,host.TryGetPackRoomCached?.());
  if (healer) return healer;
  if (m.roaming?.departing || !calm || low || !r.townBuyers?.length) return;
  const room=tradeRoom(host,items,m,r.trade);
  if (!(room?.goods?.length>=6 && room.main.free>=2 && room.freeItemSlots>=2)) return;
  let best;
  for (const p of r.townBuyers) {
    const metres=distance(m.returnPoint,p);
    if (p.via!=="placed" || p.kind!=="vendor" || !p.wcid || !(metres<=200)) continue;
    const key="shop:"+p.wcid+":"+tile(p),site=m.markets?.[key];
    if (!(site?.blocked===0 && site.sold>=0 && now>=site.sold && now-site.sold<21600000) ||
        m.cooldown[key]>now) continue;
    const {n,known}=likelySales(p,site,room.goods,now);
    if (known && n>=4 && (!best || n>best.n || n===best.n && metres<best.metres))
      best={key,n,metres};
  }
  return best?.key;
}

// Holtburg's journeyman is 159 m from the bind. A hunter can be too
// far to see him in the local counter list and too close to justify
// entering the network. Compare the two walks before spending a recall.
function homeSpell(c,pose,items) {
  const {memory:m,now,health,magic:s}=c;
  // Incidental kills on the way out of town should not reset the
  // departure clock forever. Keep a paying hunt or unknown group.
  const recent=m.prospects?.recent?.filter(p=>p.at<=now && now-p.at<=120000 && p.gain>0);
  const weak=recent?.length>=3 && recent.every(p=>{
    const level=c.research.creatureLevels?.[p.wcid];
    return level>0 && level<.8*c.stats.level;
  });
  if (!s?.focus || !(s.tier>=2 && m.auraAt!=null && m.auraAt<=now &&
      (now-m.metrics?.lastXpMs>=90000 || weak) && health?.pressure<=.65 && health.deficit<=5 &&
      (!health.vitae || health.vitae.multiplier>=Math.fround(.95)) &&
      c.bot.host.TryGetBurden?.()<=95) ||
      m.prospects?.open || m.dungeons?.open || m.research?.pair || m.burdenHold ||
      m.saleVisit?.until>now || m.resupply?.until>now || m.focusVisit?.until>now ||
      m.injury?.at>now-30000 || m.magicShopAfter>now) return;
  let best;
  for (const offer of focusSellers(c,items)) {
    const metres=distance(m.returnPoint,offer.p);
    if (!(metres<=200 && distance(pose,offer.p)-metres>=360)) continue;
    if (!best || offer.priority<best.priority || offer.priority===best.priority && metres<best.metres)
      best={key:offer.key,priority:offer.priority,metres};
  }
  return best?.key;
}

// A jewellery duplicate can pay for a kit, but shops selling kits
// often exclude jewellery. Seek terms from a nearby outdoor specialist
// after repeat failures at the indoor counter. Never assume a sale.
export function buyerReturn(c,pose,items,live,prepare=false) {
  const {memory:m,stats,now,bot}=c,home=m.returnPoint,hp=stats.vitals[1];
  const buyers=c.research?.outdoorBuyers;
  if (!m.quests.earlyExit || m.assignment || m.withdrawing || m.fatigue ||
      m.pending || m.recoveringSince!=null || m.danger?.until>now || m.shopAfter>now ||
      m.recallAfter>now || m.cooldown.recall>now || m.saleAfter>now ||
      !pose?.objCellId || isEnvCellId(pose.objCellId) || !home?.objCellId || isEnvCellId(home.objCellId) ||
      !(now>=home.at && now-home.at<7200000 && distance(home,pose)>420 &&
        stats.level>=10 && hp.current>=.9*hp.max && staminaFraction(stats)>=.2) ||
      !bot.host.RecallToLifestone || !(bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0) ||
      bot.combat.locked || !Array.isArray(live) || !prepare && (bot.combat.underAttack?.()!==false ||
        live.some(p=>p.kind==="creature" && !(distance(pose,p)>48)))) return;
  const low=!prepare && staminaFraction(stats)<.55;
  if (c.kitUses>=6) return homeBuyer(c,items,low) || (!low ? homeSpell(c,pose,items) : undefined);
  if (low || prepare || !buyers?.length || count(items,273)>=100 ||
      !(c.kitUses===0 && !items.some(healingKit) || c.kitUses===1 && lowKit(items,1))) return;
  const room=bot.host.TryGetPackRoomCached?.();
  if (!(room?.main?.free>=1 && room.freeItemSlots>=1) ||
      !surplus(items,m).some(i=>i.itemType===8)) return;
  const failed=Object.entries(m.markets || {}).some(([k,v])=>/^shop:\d+:\d+$/.test(k) &&
    v.blocked>=3 && v.failedAt<=now && now-v.failedAt<7200000);
  for(const p of buyers) {
    if(p.kind!=="vendor" || p.via!=="placed" || isEnvCellId(p.objCellId) ||
        !(distance(home,p)<=100 && distance(pose,p)>360)) continue;
    const key="shop:"+p.wcid+":"+tile(p);
    if (m.markets[key]?.blocked || m.cooldown[key]>now) continue;
    const market=marketRoute(p,key,distance(home,p),room,m,items,c.kitUses);
    if (market.funding || failed && room.freeItemSlots<10 && c.kitUses===0 &&
        market.priority && market.buyer) return key;
  }
}

// A dense low-level field can prevent every safe recall while the
// ordinary planner keeps picking another hunt. Try the same clearance
// walk as an early stamina break. It issues no recall and reserves no
// destination. Recheck the shop, pack and departure after the walk.
export function prepareSupply(c,pose,items,live) {
  const {now,memory:m,stats}=c;
  const hp=stats.vitals[1],st=stats.vitals[3];
  const loaded=c.kitUses>=6;
  if (m.fatigue || m.supplyPrepareAfter>now || m.fatigueAfter>now || m.roaming?.departing ||
      m.recoveringSince!=null || !(stats.level>=10 && hp.current>=.8*hp.max && staminaFraction(stats)>=.2) ||
      m.burdenHold || m.research?.pair ||
      !(c.bot.combat.underAttack?.()===true || staminaFraction(stats)<(loaded ? .55:.35) ||
        live.some(p=>p.kind==="creature" && distance(pose,p)<30))) return false;
  const supplier=loaded ? buyerReturn(c,pose,items,live,true) : supplierNearHome(c,pose,items,live,true);
  if (!supplier) return false;
  // With a trained pair, finish the same rest at the threshold for
  // a quiet spell. Stopping at 55% immediately forces the slow recall.
  // The normal recall costs no stamina. With an empty stack and a
  // verified healer, take the first safe opening instead of waiting
  // a minute for spell stamina when there may not even be a tie.
  const elixir=loaded && homeElixir(c,m.returnPoint,items,c.bot.host.TryGetPackRoomCached?.())===supplier;
  const pair=loaded && c.magic?.tie && c.magic.recall && preparationTier(c)>=3;
  const target=Math.ceil(st.max*(elixir ? .2:pair ? .7:loaded ? .55:.35));
  m.supplyPrepareAfter=now+300000;
  m.fatigue={start:now,before:st.current,target,supplier,...(elixir && {elixir:true})};
  c.emit("supply-clear",{key:supplier,stamina:st.current,target,metres:distance(m.returnPoint,pose)});
  return true;
}

export function supplySearch(c) {
  const { bot: { host, loot }, emit, memory: m } = c;
  let kills = m.metrics.kills, until = 0, probe, opportunity, peak, hit;
  return (pose, hp, items, live) => {
    const now = c.now;
    if (m.metrics.kills > kills) {
      kills = m.metrics.kills;
      until = now + 4000;
      peak = hp?.current;
      hit = false;
      const receipt = m.prospects?.recent?.at(-1);
      const level = receipt?.at === now && c.research?.creatureLevels?.[receipt.wcid];
      // A run of empty low-tier corpses should not suppress a first
      // look after a better encounter. The receipt permits a shorter
      // wait, never a claim on a specific corpse or a wider pickup.
      opportunity = m.level >= 10 && level >= m.level * 2/3 && level <= m.level * 1.2
        ? level : undefined;
    }
    if (!loot || (!probe && now >= until)) return;
    if (probe?.started && loot.state === "SCAN") {
      // A request can be refused, and a stack can merge without an
      // inventory event. Require both confirmation and the inventory delta.
      const received = probe.sent && loot.lootedCount > probe.before;
      const kit = !!received && probe.type !== 273 &&
        (!probe.original || items.some(i=>i.guid===probe.original && healingKit(i))) &&
        items.some(i => i.guid === probe.item && i.wcid === probe.type && healingKit(i));
      const coins = received && probe.type === 273 && count(items, 273) - probe.coins === probe.amount
        ? probe.amount : 0;
      m.emptySearches = kit || coins ? 0 : Math.min(8, (m.emptySearches || 0) + 1);
      const wait = 45000 + Math.floor(m.emptySearches / 4) * 45000;
      emit("supply-search", { duration: now - probe.at, sent: !!probe.sent, kit, coins, wait,
        afterLevel:probe.afterLevel, early:probe.early, stranded:probe.stranded, topUp:!!probe.original,
        sawKit: !!probe.sawKit, sawCoins: !!probe.sawCoins, cancelled: !!probe.cancelled });
      m.searchAfter = now + wait;
      m.prioritySearchAfter = now + 25000;
      until = 0;
      loot.reservePickup = probe = null;
      return;
    }
    const room = host.TryGetPackRoomCached?.();
    const load = host.TryGetBurden?.();
    // A poor traveller can get a few seconds of safe access to a kit
    // and then spend the last charges far from the merchant. Keep the
    // existing kit and the payment slot. Never use this exception on coins.
    // The attacker list remembers a defeated opponent for ten seconds,
    // longer than this four-second window. Check the fresh local scan
    // and a full second of unchanged health before relying on it being gone.
    if (hp?.current<peak) hit=true;
    peak=Math.max(peak,hp?.current);
    const attack=c.bot.combat?.underAttack?.();
    const quiet=!hit && (attack===false || (attack===true && until-now<=3000 && hp?.current===peak &&
      Array.isArray(live) && !live.some(p=>p.kind==="creature" && distance(pose,p)<30)));
    const original = m.level>=10 && lowKit(items,c.kitUses) && c.kitUses<=4 &&
      count(items,273)<100 && hp?.current>=.8*hp?.max && staminaFraction(c.stats)>=.35 &&
      !m.fatigue && !c.bot.combat?.locked && quiet &&
      items.find(healingKit).guid;
    const safe = m.quests.earlyExit && !isEnvCellId(pose.objCellId) && !m.pending &&
      !m.assignment && !m.withdrawing && !loot.deferNewCorpses && m.recoveringSince == null &&
      hp?.max > 0 && hp.current >= hp.max * .4 && items.length && (original || !items.some(healingKit)) &&
      (!probe?.original || probe.original===original) &&
      room?.freeItemSlots === reserveSlots && room.main?.free > 0 && Number.isFinite(load) && load < 150;
    if (probe) {
      // Finish confirmations in the normal loop. An interruption must
      // not let the rest of this corpse consume another reserved slot.
      if (!probe.sent && (!safe || now - probe.at >= 6000)) probe.cancelled = true;
      if (!probe.started && (now >= until || !safe)) loot.reservePickup = probe = null;
      return;
    }
    const early = m.searchAfter > now;
    if (!safe || loot.state !== "SCAN" || loot.reservePickup) return;
    // Long runs of blocked shops can leave a solvent character without
    // a single kit. Allow the shorter interval on a quiet, healthy kill
    // too. Still inspect only one permitted corpse without moving.
    const exposed=m.withdrawalOrigin?.until>now && !original && quiet && !hit &&
      Array.isArray(live) && !live.some(p=>p.kind==="creature" && distance(pose,p)<30);
    const stranded=early && !opportunity && m.level>=10 && !m.fatigue && !c.bot.combat?.locked &&
      (exposed || hp.current>=.8*hp.max && c.bot.combat?.underAttack?.()===false &&
      count(items,273)>=200 && Object.values(m.markets || {}).some(v=>
        v.blocked>=2 && v.failedAt<=now && now-v.failedAt<1800000));
    if (early && !((opportunity || stranded) && m.prioritySearchAfter <= now && hp.current >= .5*hp.max)) return;
    probe = loot.reservePickup = {
      at: now, before: loot.lootedCount, afterLevel:opportunity, original, early:early || undefined, stranded:stranded || undefined,
      accept(id) {
        if (this.cancelled || this.sent) return false;
        const type = host.TryGetObjectWcid(id);
        if (type !== 273 && !healingKit({ wcid: type, name: host.TryGetObjectName?.(id) })) return false;
        const held = host.TryGetPlayerInventory();
        if (!held.length) return false;
        if (this.original) {
          if (type===273 || id===this.original || !lowKit(held,c.kitUses) ||
              held.find(healingKit).guid!==this.original) return false;
        } else if (held.some(healingKit)) return false;
        this.type = type;
        this.item = id;
        if (type !== 273) {
          this.sawKit = true;
          return true;
        }
        this.sawCoins = true;
        // The one-item allowance must not go on coins when a kit is
        // already visible later in the same normal pickup queue.
        if (loot.items?.some(other=>other!==id && healingKit({
          wcid:host.TryGetObjectWcid(other),name:host.TryGetObjectName?.(other) }))) return false;
        const amount = host.TryGetObjectIntProperty?.(id, 12);
        this.amount = amount;
        this.coins = count(held, 273);
        return Number.isInteger(amount) && amount > 0 && held.some(i =>
          i.wcid === 273 && i.stackSize > 0 && i.maxStackSize - i.stackSize >= amount);
      },
    };
  };
}
