// A title suggests where to look. The current stock, the spellbook and
// the vendor's own price decide whether to spend any pyreals.
import { vendorLineCost, vendorRemaining, vendorAcceptability, vendorSaleCredit, VENDOR_ACCEPT } from "../../plugins/commerce_logic.js";
import { planCram } from "../vt/support/inventory_mgr.js";
import { isEnvCellId } from "../nav_frame.js";
import { count } from "./economy.js";
import { foci, taper, scarabs, taperCount, studyTier } from "./item_magic.js";
import { focusNote } from "./trophies.js";
import { verifiedFormula, lifeNeeds, lifeStock } from "./life_magic.js";
import { charges, refillOffers } from "./mana_charge.js";

// Spell ids and scroll template ids are different namespaces. Scrolls
// are learned with UseObject. Only a changed book confirms the effect.
const scrolls=[
  [1588,35,"Aura of Blood Drinker Self",1],[1880,1599,"Aura of Defender Self",1],
  [1885,1587,"Aura of Heartseeker Self",1],[1895,49,"Aura of Swift Killer Self",1],
  [2782,1612,"Aura of Blood Drinker Self II",2],[2807,1601,"Aura of Defender Self II",2],
  [2832,1588,"Aura of Heartseeker Self II",2],[2882,1623,"Aura of Swift Killer Self II",2],
  [2783,1613,"Aura of Blood Drinker Self III",3],[2808,1602,"Aura of Defender Self III",3],
  [2833,1589,"Aura of Heartseeker Self III",3],[2883,1624,"Aura of Swift Killer Self III",3],
  ...["IV","V","VI"].flatMap((n,i)=>[
    [2784+i,1614+i,"Aura of Blood Drinker Self "+n,4+i],[2809+i,1603+i,"Aura of Defender Self "+n,4+i],
    [2834+i,1590+i,"Aura of Heartseeker Self "+n,4+i],[2884+i,1625+i,"Aura of Swift Killer Self "+n,4+i]]),
  [20406,2096,"Aura of Infected Caress",7],[20411,2101,"Aura of Cragstone's Will",7],
  [20416,2106,"Aura of Elysa's Sight",7],[20426,2116,"Aura of Atlan's Alacrity",7],
  [37665,5183,"Inscription of Aura of Blood Drinker Self",8],[37711,4400,"Inscription of Aura of Defender Self",8],
  [37811,4405,"Inscription of Aura of Heart Seeker Self",8],[37959,4417,"Inscription of Swift Killer Self",8],
  [2903,1635,"Scroll of Lifestone Recall",3],[20618,2644,"Scroll of Lifestone Tie",3],
  [1564,2645,"Scroll of Portal Recall",3],
  [20620,48,"Scroll of Primary Portal Recall",3],[1565,47,"Scroll of Primary Portal Tie",4],
  [20621,2647,"Scroll of Secondary Portal Recall",3],[20619,2646,"Scroll of Secondary Portal Tie",4]
].map(([wcid,spell,name,tier])=>({wcid,spell,name,tier,type:8192}));
const pack={wcid:136,name:"Pack",type:512};
const focus={wcid:foci,name:"Foci of Artifice",type:128};
const components=[
  ...["Lead","Iron","Copper","Silver","Gold","Pyreal","Platinum","Mana"].map((metal,i)=>
    ({wcid:scarabs[i+1],name:metal+" Scarab",tier:i+1,type:4096})),
  {wcid:taper,name:"Prismatic Taper",type:4096}
];
const matches=(i,r)=>i.wcid===r.wcid && i.name===r.name && i.itemType===r.type;

// A tier I spell without a focus uses five ordinary ingredients, not
// the prismatic recipe. Only consider a complete, known DAT formula.
// Work through the families in combat order. Shared ingredients use
// one stack each. Each additional family needs just one new stack.
function recipes(c) {
  if (c.magic.focus) return [];
  return c.research.itemMagic.auras.flatMap(a=>a.spells.filter(p=>p.tier===1 && p.power===1 &&
    p.mana===10 && verifiedFormula(p.formula) && c.magic.auras.some(r=>r.category===a.category &&
      r.book.includes(p.id))));
}
function ingredients(c,items,room,budget) {
  const wanted=new Map();
  let slots=0;
  for (const spell of recipes(c)) {
    const add=spell.formula.filter(p=>!wanted.has(p.wcid));
    if (add.some(r=>items.some(i=>i.wcid===r.wcid && !matches(i,r)))) continue;
    const missing=add.filter(r=>!count(items,r.wcid)).length;
    // One spare slot for change, another for the equipment swap.
    if (slots+missing+2>Math.min(room.main.free,room.freeItemSlots)) continue;
    for (const r of add) wanted.set(r.wcid,r);
    slots+=missing;
  }
  const target=budget>=400 ? 4 : budget>=180 ? 2:1;
  return [...wanted.values()].map(r=>({...r,amount:target-count(items,r.wcid),formula:true}))
    .filter(r=>r.amount>0).sort((a,b)=>b.amount-a.amount);
}

function readable(c) {
  const guide=c.research.itemMagic, sheet=c.magic;
  const known=new Set(c.bot.host.TryGetKnownSpells?.() || []);
  const cap=studyTier(c);
  return scrolls.filter(r=>r.tier<=cap && !known.has(r.spell) &&
    (guide.auras.some(a=>a.spells.some(p=>p.id===r.spell && p.tier===r.tier) &&
      !a.spells.some(p=>p.tier>r.tier && p.tier<=sheet.tier && known.has(p.id))) ||
      Object.values(guide.travel).includes(r.spell))).sort((a,b)=>
        travelPriority(b)-travelPriority(a) || b.tier-a.tier);
}

// Buy each link with its return spell before optional aura upgrades.
// Secondary links can wait until a primary pair is affordable.
function travelPriority(r) {
  return [2903,20618,1564].includes(r.wcid) ? 3 : [20620,1565].includes(r.wcid) ? 2 :
    [20621,20619].includes(r.wcid) ? 1 : 0;
}

export function magicInventory(c,items,room) {
  const {memory:m,magic}=c;
  if (!magic?.caster || !magic.tier || !room || c.bot.combat.locked || m.withdrawing ||
      m.fatigue || m.pending || !m.quests.earlyExit) return;
  for (const r of readable(c)) {
    const held=items.find(i=>i.guid && matches(i,r) && i.stackSize===1 && !i.equipMask);
    const key="study:"+r.spell;
    if (held && !(m.cooldown[key]>c.now))
      return {kind:"study",item:held.guid,key,wcid:r.wcid,spell:r.spell,name:r.name};
  }
  const spells=recipes(c);
  const missing=new Set(spells.flatMap(p=>p.formula.filter(r=>!count(items,r.wcid)).map(r=>r.wcid)));
  const goal=Math.max(6,missing.size+2);
  if (room.main?.free>=goal || m.cooldown.cram>c.now || !room.packs?.length) return;
  // The last spaces can be split across two packs. Use a final slot
  // only to finish making room for a known first recipe. Keep both
  // main slots for change and the wand swap even in this case.
  const first=Math.min(...spells.map(p=>2+p.formula.filter(r=>!count(items,r.wcid)).length));
  const close=m.auraAt==null && room.main?.free<first && first<=room.freeItemSlots &&
    c.kitUses>=6 && count(items,273)>=85;
  const packs=room.packs.filter(p=>p.free>=2 || close && p.free===1 && p.cap>0 &&
    p.guid && items.some(i=>i.guid===p.guid && matches(i,pack) && !i.containerId));
  if (!packs.length) return;
  // Store ordinary scrolls intact. Keep spell components on the
  // character and never move equipped items, foci or pending orders.
  const move=planCram(items.filter(i=>!i.bonded && !i.attuned && !i.requiresBackpackSlot &&
    (i.itemType===8192 && !scrolls.some(r=>r.wcid===i.wcid) && i.wcid!==1785 ||
      (spells.length || room.main.free<2) && (m.loot?.[i.guid]===i.wcid &&
        [1,2,4,8,256].includes(i.itemType) || i.wcid===628 && c.kitUses>=40))),
    {...room,packs},{minFree:close ? 1:2});
  if (move?.pack) return {kind:"cram",key:"cram",item:move.item,pack:move.pack,
    wcid:items.find(p=>p.guid===move.item).wcid};
}

export function magicNeeds(c,items,room) {
  const {magic:s,memory:m}=c;
  if (!s?.caster || s.training<2 || !(s.tier>=1) || !room?.main || room.main.free<1 ||
      !m.quests.earlyExit || m.assignment || m.withdrawing || m.fatigue ||
      c.bot.host.TryGetBurden?.()>=140) return;
  const coins=count(items,273);
  // A timeout between the two coin updates is not a complete payment.
  // Across a relog, wait for the full balance and removal of that note.
  // A failed sale with the note still in hand leaves normal funds usable.
  const reward=m.trophies?.[10844];
  if (reward?.redeemSent && !reward.credited && !s.focus &&
      (!items.some(i=>i.guid===reward.note) || coins>reward.redeemBase)) {
    if (coins!==reward.redeemBase+50000 || items.some(i=>i.guid===reward.note)) return;
    reward.credited=true;
  }
  const reserve=c.kitUses>=6 ? 50 : 100;
  const wanted=[];
  const bag=room.containers?.free;
  // The 50,000-pyreal payout creates two separate stacks before we
  // can buy anything. Count the note only for the missing focus.
  const note=!s.focus && bag>=1 && room.main.free>=3 && room.freeItemSlots>=3 &&
    c.kitUses>=6 && coins-reserve<25000 && focusNote(c,items);
  if (coins-reserve<1 && !note) return;
  // The purchase flag survives relog. Require a matching capacity
  // reading for every existing Pack. The last expansion is only for
  // a complete known recipe that still cannot fit before a first cast.
  const owned=items.filter(i=>i.wcid===pack.wcid);
  const formulaRoom=owned.length===2 && !s.focus && m.auraAt==null && c.kitUses>=6 &&
    recipes(c).some(p=>p.formula.filter(r=>!count(items,r.wcid)).length+2>room.freeItemSlots);
  const expand=m.magicPack && (owned.length===1 || formulaRoom) &&
    new Set(owned.map(i=>i.guid)).size===owned.length &&
    owned.every(i=>matches(i,pack) && i.guid && room.packs?.some(p=>
      p.guid===i.guid && p.cap>0 && p.free>=0 && p.free<=2)) &&
    room.packs.length<=owned.length+1 && Number.isInteger(bag) && coins-reserve>=200;
  if (bag>=(s.focus ? 1 : 2) && room.freeItemSlots<7 &&
      !room.packs?.some(p=>p.free>=6) && (!m.magicPack || expand) && coins-reserve>=65) wanted.push(pack);
  if (!s.focus && bag>=1 && (coins-reserve>=500 || note)) wanted.push(focus);
  const tiers=new Set(s.auras.filter(a=>a.spell).map(a=>a.spell.tier));
  const cap=studyTier(c);
  const preparing=cap>s.tier && coins-reserve>=4000 && room.main.free>=3 &&
    c.bot.host.TryGetBurden?.()<=95;
  const travel=s.tie || s.recall || s.lastRecall || s.primaryTie || s.primaryRecall || s.secondaryTie || s.secondaryRecall;
  if (travel) tiers.add(3);
  if (!tiers.size) tiers.add(1);
  if (room.main.free>=2) {
    const classic=!s.focus && c.research.itemMagic.auras.some(a=>a.spells.some(p=>verifiedFormula(p.formula)));
    if (classic && coins-reserve>=35) wanted.push(...ingredients(c,items,room,coins-reserve));
    for (const r of readable(c)) {
      if (items.some(i=>matches(i,r))) continue;
      // Keep enough cash for the scarabs, tapers and healing supplies.
      // Only primary and secondary recalls require a corresponding tie.
      if (r.tier>s.tier && (!preparing || coins-reserve<scrollPrice[r.tier]+2000 ||
          [20620,20621].includes(r.wcid))) continue;
      if (!s.focus && coins-reserve<(classic && r.tier===1 ? 50:500)) continue;
      wanted.push(r);
    }
    if (s.focus || !classic && coins-reserve>=540) {
      // Stock the next cast while already at an archmage. The
      // scrivener who sells the spell cannot supply the components.
      if (s.focus && m.auraAt!=null && m.auraAt<=c.now && s.tier>=2 && coins-reserve>=1000 &&
          c.kitUses>=6 && c.life?.conversion?.training>=2 && room.main.free>=3 &&
          c.bot.host.TryGetBurden?.()<=95) {
        if (cap>=3 && c.research.itemMagic.travel?.recall && (s.tier>=3 || preparing)) tiers.add(3);
        if (preparing && cap===4 && (s.auras.some(a=>a.highest===cap) ||
            wanted.some(r=>r.tier===cap && !travelScroll.has(r.wcid)))) tiers.add(cap);
        if (s.tier<=4 && wanted.some(r=>r.tier===s.tier && r.spell && !r.life &&
            !travelScroll.has(r.wcid))) tiers.add(s.tier);
      }
      for (const r of components) {
        if (r.tier && !tiers.has(r.tier)) continue;
        const reserve=(travel || preparing && tiers.has(3)) && (r.tier===3 || !r.tier) ? (r.tier ? 2:6) : 0;
        const goal=(r.tier ? 4 : 4*taperCount[Math.max(...tiers)])+reserve;
        const n=goal-count(items,r.wcid);
        // Keep buying the full set at the counter, but a single
        // missing cast should not send a stocked hunter 500 m back.
        if (n>0) wanted.push({...r,amount:n,...(s.focus && m.auraAt!=null &&
          n<=(r.tier ? 1:taperCount[Math.max(...tiers)]) && {topOff:true})});
      }
    }
    for (const r of lifeNeeds(c,items,room)) if (!wanted.some(p=>p.wcid===r.wcid)) wanted.push(r);
    wanted.push(...refillOffers(c,items,room,coins));
  }
  if (wanted.length) return {wanted,coins,reserve,empty:c.kitUses===0,...(note && {note})};
}

// The two apprentices have identical titles but disjoint spell tiers.
// ACC towns-gharundim-20261104g-13 identifies the pair. The local ACE
// vendor lists, sale multipliers and base values distinguish the sellers.
// These estimates are for choosing a walk only. A live quote wins and
// every transaction still checks the actual scroll, price and book.
const scribes=[
  ["Apprentice Scrivener of Item and War Magic",[20215,30009]],
  ["Apprentice Scrivener of Item and War Magic",[20216,30010]],
  ["Journeyman Scrivener of Item Magic",[20213,30029]],
  ["Scrivener of Item Magic",[20214,30030,49599]],
  ["Master Scrivener of Item Magic",[20211,30027]],
  ["Grand Master Scrivener of Item Magic",[20212,30028]]
];
const scrollPrice=[0,50,250,1000,5000,10000,50000];
const travelScroll=new Set([2903,20618,1564,20620,1565,20621,20619]);

// We cache only recognized items. An absence on an older list (for
// example Portal Recall before it was tracked) cannot rule out a stop.
// Keep actual prices and require a fresh quote before spending.
const recheck=(quote,offer)=>offer.spell && !offer.life && quote?.formula &&
  quote.scrolls!==scrolls.length && !quote.lines.some(l=>l.wcid===offer.wcid);

// A verified visit by another hunter identifies an accessible counter.
// The ACE template distinguishes the two apprentices with the same name.
// Only a live quote can authorize a purchase at the end of the walk.
export function scrivenerScroll(c,shop,key,needs) {
  const tier=1+scribes.findIndex(([title,ids])=>shop.name===title && ids.includes(shop.wcid));
  const {memory:m,research:r,now}=c;
  if (!(tier>=1 && tier<=4) || !needs ||
      !r.evidence?.some(p=>p.basis==="observation" && p.predicate==="openedShop" &&
        p.kind==="vendor" && p.name===shop.name && p.wcid===shop.wcid &&
        p.value===shop.objCellId && p.samples>0)) return;
  const q=m.magicStock?.[key];
  for (const scroll of needs.wanted) {
    if (!scroll.spell || scroll.life || (travelScroll.has(scroll.wcid) ? 3:scroll.tier)!==tier ||
        tier>1 && !(m.auraAt!=null && m.auraAt<=now && c.magic.auras.some(a=>a.spell)) ||
        m.cooldown["study:"+scroll.spell]>now) continue;
    const price=q?.at<=now && now-q.at<3600000 && !recheck(q,scroll)
      ? q.lines?.find(p=>p.wcid===scroll.wcid)?.price : scrollPrice[scroll.tier];
    if (price>0 && price<=needs.coins-100) return {scroll:scroll.wcid,price};
  }
}

// Earlier walks stopped below both archmages and at the foot of the
// scrivener's stairs. Reconsider a fourth failure once, only for a
// needed recipe or spell and only with an actual route up the stairs.
function stairCandidate(m,site,needs,shop,key) {
  return site.blocked===4 && site.stairTrial==null && site.failedAt>=0 &&
    m.elapsed-site.failedAt>=3600000 && shop.via==="placed" &&
    isEnvCellId(shop.objCellId) && key==="shop:"+shop.wcid+":"+shop.objCellId &&
    !needs.empty && needs.wanted.some(r=>r.formula || r.spell && !r.life);
}

export function tryShopStairs(m,g,legs) {
  const site=m.markets?.[g.key];
  if (!g.magicShop || !(g.distance>5 && site?.blocked>=4)) return true;
  if (site.blocked!==4 || site.stairTrial!=null || g.via!=="placed" ||
      !(legs.length>=5 && g.objCellId===legs.at(-1).lb)) return false;
  const steps=legs.filter(l=>l.stair);
  if (!(steps.length===4 && steps[0].lb===steps[1].lb && steps[2].lb===steps[3].lb &&
      steps[2].lb!==steps[0].lb && steps[2].lb>>>16===g.objCellId>>>16 &&
      steps[0].z<steps[1].z && steps[1].z<steps[2].z &&
      Math.abs(steps[3].z-g.z)<=.3 && Math.abs(steps[2].z-steps[3].z)<=.1 &&
      steps[3].z-steps[0].z>=2.9 && steps[3].z-steps[0].z<=4.1)) return false;
  site.stairTrial=m.elapsed;
  return true;
}

export function magicMarket(m,needs,shop,key,metres) {
  const site=m.markets?.[key];
  // Retry a surveyed approach after a cooling-off period. A third
  // failed visit takes this placement out of the short retry cycle.
  if (!needs || shop.kind!=="vendor" || !(metres<=540) || m.shopAfter>m.elapsed ||
      needs.empty && metres>5 && site?.bought==null ||
      m.magicShopAfter>m.elapsed && metres>5 ||
      m.cooldown[key]>m.elapsed || site?.blocked>=2 && metres>5 &&
      !(shop.via==="placed" && site.blocked<4 &&
        m.elapsed-site.failedAt>=(site.blocked===2 ? 300000 : 3600000)) &&
      !stairCandidate(m,site,needs,shop,key)) return;
  // Filter before checking quotes so a distant merchant carrying
  // only the last taper cannot win a trip for a missing scroll.
  if (metres>90 && needs.wanted.some(r=>r.mana || r.topOff)) {
    needs={...needs,wanted:needs.wanted.filter(r=>!r.mana && !r.topOff)};
    if (!needs.wanted.length) return;
  }
  const quote=m.magicStock?.[key];
  if (quote && m.elapsed-quote.at<3600000 && (quote.formula || !needs.wanted.some(r=>r.formula || r.life))) {
    if (needs.wanted.some(r=>quote.lines.some(l=>l.wcid===r.wcid &&
        (l.price<=needs.coins-needs.reserve || needs.note && r.wcid===foci && l.price<=25000)))) return 168;
    const missing=needs.wanted.filter(r=>recheck(quote,r));
    if (!missing.length || !scribes.some(([title,ids])=>title===shop.name && ids.includes(shop.wcid))) return;
    needs={...needs,wanted:missing};
  }
  const title=shop.name || "";
  if (title==="Apprentice Scrivener of Life Magic" && [20217,30011].includes(shop.wcid) &&
      needs.coins-needs.reserve>=50 && needs.wanted.some(r=>r.life)) return 154;
  const tier=1+scribes.findIndex(([name,ids])=>name===title && ids.includes(shop.wcid));
  if (tier) {
    const budget=needs.coins-needs.reserve;
    const learnable=needs.wanted.filter(r=>!r.life && r.spell && scrollPrice[r.tier]<=budget &&
      (travelScroll.has(r.wcid) ? tier===3 : tier===r.tier));
    if (learnable.length) return 155+Math.max(...learnable.map(r=>r.tier));
    if (needs.wanted.some(r=>r.wcid===foci) && (budget>=25000 || needs.note || metres<=5)) return 128;
    return;
  }
  if (/scrivener.*item/i.test(title) && needs.wanted.some(r=>!r.life && r.spell || r.wcid===foci)) {
    if (needs.wanted.some(r=>r.spell && r.tier<=2) && /apprentice/i.test(title)) return 156;
    if (needs.wanted.some(r=>r.spell && [3,4].includes(r.tier)) && /journeyman/i.test(title)) return 157;
    return 128;
  }
  if (/archmage|\bmage\b/i.test(title) && needs.wanted.some(r=>r.type===4096 || r.mana && metres<=90 ||
      r.wcid===136 && shop.wcid!==2304 ||
      r.wcid===foci && ![2304,30038].includes(shop.wcid) && (needs.coins-needs.reserve>=25000 || needs.note))) return 150;
  if (/\b(shopkeeper|merchant|grocer)\b/i.test(title) && needs.wanted.some(r=>r.wcid===136))
    return site?.bought!=null ? 182 : 115;
}

export function magicOrder(c,vendor,items,room,key) {
  const needs=magicNeeds(c,items,room);
  if (!vendor?.vendorGuid || !needs || !vendor.items?.length) return;
  const {wanted,coins,reserve}=needs;
  const rows=[pack,focus,...scrolls,...components,...lifeStock,...charges,
    ...c.research.itemMagic.auras.flatMap(a=>a.spells.flatMap(p=>p.formula || []))];
  const stock=vendor.items.filter(i=>i.itemGuid && vendorRemaining(i)>0 && rows.some(r=>matches(i,r)));
  const lines=stock.map(i=>({wcid:i.wcid,price:vendorLineCost(i,vendor,1)})).filter(l=>l.price>0);
  (c.memory.magicStock ??= {})[key]={at:c.now,lines,formula:true,scrolls:scrolls.length};
  c.emit("magic-quote",{key,lines});
  const note=needs.note, price=lines.find(l=>l.wcid===foci)?.price;
  if (note && price>coins-reserve && price<=25000 && !c.bot.combat?.locked &&
      c.bot.combat?.underAttack?.()===false) {
    const profile=c.bot.host.TryGetVendorProfile?.(vendor.vendorGuid);
    if (profile?.vendorGuid===vendor.vendorGuid && (profile.buyAcceptCategories & note.itemType) &&
        vendorAcceptability(profile,note)===VENDOR_ACCEPT.OK && vendorSaleCredit(note,vendor)===50000)
      return {kind:"sell",guid:vendor.vendorGuid,item:note.guid,wcid:note.wcid,coins,focusNote:true};
  }
  for (const r of wanted) {
    const item=stock.find(i=>matches(i,r));
    if (!item) continue;
    if (r.formula && (item.stackSize!==1 || ![5,10].includes(item.value) ||
        !(vendor.sellMultiplier>0 && vendor.sellMultiplier<=1.900001))) continue;
    for (let amount=Math.min(r.amount ?? 1,vendorRemaining(item));amount>=1;amount--) {
      const cost=vendorLineCost(item,vendor,amount);
      if (!(cost>0 && cost<=coins-reserve)) continue;
      if (r.mana && (item.stackSize!==1 || item.value!==r.value ||
          cost>coins-6000 || cost>2*r.value)) continue;
      return {kind:"buy",guid:vendor.vendorGuid,item:item.itemGuid,amount,wcid:item.wcid,coins,
        before:count(items,item.wcid),magic:r.name,quoted:cost,...(r.mana && {refill:r.mana})};
    }
  }
}
