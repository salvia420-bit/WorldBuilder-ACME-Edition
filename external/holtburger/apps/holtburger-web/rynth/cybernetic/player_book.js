import { inqTargetType } from "../../ui/ac_spell_target_type.js";
import { meets } from "./armor.js";
import { inspectItem, supplyTarget } from "./player_policy.js";
import { vendorPurchasePrice } from "../../plugins/commerce_logic.js";

// One unfamiliar, appraised lesson at a time. The game can require an
// item to be carried before its use check can succeed. An unopened
// lesson still occupying a slot rules out further optional pickups.
export function lessonRoom(h,items,known,free) {
  if (!(free>=8) || !h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false ||
      !h.CanUseObject || !h.UseObject) return false;
  const ids=h.TryGetKnownSpells();
  if (!Array.isArray(ids)) return false;
  for (const i of items) if (i.itemType===0x2000) {
    const a=known.get(i.guid);
    if (!a || a.wcid!==i.wcid || a.lesson && !ids.includes(a.lesson)) return false;
  }
  return true;
}

export function lessonDrop(h,guid,items,known,stats,free,blocked) {
  if (!lessonRoom(h,items,known,free)) return "skip";
  const wcid=h.TryGetObjectWcid(guid);
  if (!wcid || h.TryGetObjectIntProperty(guid,1)!==0x2000 ||
      items.some(i=>i.wcid===wcid)) return "skip";
  const row=inspectItem(h,{guid,wcid,itemType:0x2000,equipMask:0});
  if (!row) return "pending";
  if (!eligibleLesson(row,stats,blocked)) return "skip";
  const ids=h.TryGetKnownSpells();
  return Array.isArray(ids) && !ids.includes(row.lesson) ? "pickup":"skip";
}

const eligibleLesson=(row,stats,blocked,stock=false)=>row?.lesson && (!row.protectedItem || row.studyOnly===true) &&
  (row.flags!=null || stock && row.stockReply && row.studyOnly && !row.special) &&
  meets(row.requirements,stats) && !blocked("study:"+row.lesson);

// A full field reserve and personal experience paying for successful
// casts can justify one larger purchase. Never borrow the shop reserve.
export function lessonInterest(pack,db,now) {
  return pack.kits>=supplyTarget && pack.staminaDoses>=supplyTarget && pack.kitUses>=supplyTarget &&
    pack.free>12 && pack.main>2 && Object.values(db?.spells || {}).some(r=>
      r.at>=0 && r.at<=now && now-r.at<3600000 && !r.failStreak &&
      Number.isSafeInteger(r.paidSamples) && r.paidSamples>=4 && r.success>=r.paidSamples &&
      r.paidMana>=r.paidSamples);
}

// Only from an already open shop. Use ordinary coins, keep a reserve,
// and remember at most two quotes for the lifetime of this window.
// An appraisal can identify a lesson without authorizing its use.
export function lessonOffer(h,v,items,known,stats,pack,money,shop,blocked,due,db,now) {
  if (v.alternateCurrencyWcid!==0 || !(v.sellMultiplier>0 && Number.isFinite(v.sellMultiplier)) ||
      !Number.isSafeInteger(money) || money<=0 || !h.BuyFromVendor ||
      !(pack.kitUses>=12 && pack.main>=2 && pack.free>8) ||
      !lessonRoom(h,items,known,pack.free)) return;
  const held=new Set(items.map(i=>i.wcid));
  const {lessons:quotes,inspector}=shop, interested=lessonInterest(pack,db,now);
  const budget=Math.min(money-shop.reserve,interested?money/2:money/20);
  let sample, best;
  for (const i of v.items) {
    const {itemGuid:id,wcid}=i;
    if (i.itemType!==0x2000 || i.stackSize!==1 || i.packSlot ||
        !Number.isSafeInteger(id) || id<=0 || !Number.isSafeInteger(wcid) || wcid<=0 ||
        !(Number.isSafeInteger(i.value) && i.value>0) || held.has(wcid)) continue;
    const cost=vendorPurchasePrice(i,v,1);
    if (!(Number.isSafeInteger(cost) && cost>0) || !interested && cost>budget) continue;
    const quote=quotes.get(id);
    if (!quote) {
      if (quotes.size<2 && (!sample || cost<sample.cost) && due(id)) sample={id,wcid,cost,item:i};
      continue;
    }
    if (!quote.sent || quote.wcid!==wcid || quote.cost!==cost ||
        v.items.reduce((n,p)=>n+(p.itemGuid===id),0)!==1) continue;
    const observed=h.TryGetObjectWcid?.(id);
    if (observed && observed!==wcid) continue;
    // The stock namespace can lack entity flags. Accept only our own
    // matching transition to a merged, limited-use single lesson there.
    // The delivered item must pass normal carried-object checks again.
    const row=inspector.read(i,now);
    if (!eligibleLesson(row,stats,blocked,true) || row.role) continue;
    const ids=h.TryGetKnownSpells();
    if (!Array.isArray(ids) || ids.includes(row.lesson) || best && best.cost<=cost) continue;
    shop.stats.lessonPrice=Math.min(shop.stats.lessonPrice || cost,cost);
    if (!(cost<=budget)) continue;
    best={kind:"buy",currency:0,item:id,wcid,cost,count:0,money,lesson:row.lesson};
  }
  return best ? {order:best} : sample && {sample};
}

// A written item alone says nothing about what using it would do. Require
// a verified lesson and exclude protected or requested objects.
// Do not look up an unknown spell. Only a changed live spellbook can
// count as learning it, even when the object disappears.
export function lessonFromPack(h,items,known,stats,wanted,blocked) {
  if (!h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false || !h.CanUseObject) return;
  for (const i of items) {
    if (i.itemType!==0x2000 || i.equipMask || !i.guid || !i.wcid || i.bonded || i.attuned) continue;
    const row=known.get(i.guid);
    if (row?.wcid!==i.wcid || !eligibleLesson(row,stats,blocked) || wanted(i)) continue;
    const ids=h.TryGetKnownSpells();
    if (!Array.isArray(ids) || ids.includes(row.lesson) || h.CanUseObject(i.guid)!==true) continue;
    return {kind:"study",key:"study:"+row.lesson,id:row.lesson,guid:i.guid,wcid:i.wcid};
  }
}
export function learned(h,p) {
  return !p.interrupted && !p.refused && !!h.TryGetKnownSpells?.()?.includes(p.id);
}

// Only ask the client for detail on entries already in this character's
// own spellbook. Ordinary client targeting handles self vs a selected
// object. This controller never guesses targets from a spell's name.
export function spellbook(h,emit) {
  const entries=new Map();
  let next=0,cursor=0,signature;
  function scan(now,items,appraised) {
    if (now<next || !h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false) return;
    next=now+10000;
    const ids=h.TryGetKnownSpells();
    if (!Array.isArray(ids)) return;
    const known=new Set();
    for (const id of ids) {
      if (Number.isSafeInteger(id) && id>0 && id<=0x7fffffff) known.add(id);
      if (known.size>=4096) break;
    }
    for (const id of entries.keys()) if (!known.has(id)) entries.delete(id);
    const list=[...known];
    // Bound work on a single frame, including an older client with no
    // records. Cycle through the whole book without pinning the first page.
    const n=Math.min(32,list.length);
    for (let i=0;i<n;i++) {
      const id=list[cursor++%list.length];
      if (entries.has(id)) continue;
      const r=h.TryGetSpellRecord?.(id);
      if (r?.id!==id) continue;
      entries.set(id,{id,school:r.school,kind:r.metaSpellType,category:r.category,power:r.power,
        listed:r.baseMana ?? null,seconds:r.duration,beneficial:r.isBeneficial===true,
        self:r.isSelfTargeted===true,targets:inqTargetType(r.components)});
    }
    if (n && entries.size<known.size) next=now+2000;
    const inventory={casters:0,components:0,written:0,inspected:0,scrolls:0,unknown:0,toolsRead:0};
    for (const i of items) {
      if (i.itemType===0x8000) {
        inventory.casters++;
        if (appraised?.has(i.guid)) inventory.toolsRead++;
      }
      if (i.itemType===0x1000) inventory.components++;
      if (i.itemType===0x2000) {
        inventory.written++;
        const a=appraised?.get(i.guid);
        if (!a) continue;
        inventory.inspected++;
        if (a.lesson) {
          inventory.scrolls++;
          if (!known.has(a.lesson)) inventory.unknown++;
        }
      }
    }
    const key=JSON.stringify([list,entries.size,inventory]);
    if (key===signature) return;
    signature=key;
    // A bounded display sample for the operator. Labels are not used by
    // the policy, persisted in character memory or matched to actions.
    const sample=[];
    for (const entry of entries.values()) {
      const title=h.TryGetSpellRecord(entry.id)?.name;
      sample.push({...entry,title:typeof title==="string"?title.slice(0,96):undefined});
      if (sample.length===8) break;
    }
    emit("spellbook",{known:ids.length,read:entries.size,inventory,sample});
  }
  return {scan,entries,refresh(){next=0;}};
}
