import { inqTargetType, isFormulaComplete } from "../../ui/ac_spell_target_type.js";
import { getEffectiveSpellFormula } from "../../ui/ac_spell_formula.js";
import { meets } from "./armor.js";
import { inspectItem, supplyTarget } from "./player_policy.js";
import { vendorPurchasePrice } from "../../plugins/commerce_logic.js";

// A silent study timeout does not imply a permanent skill restriction.
// Keep the item and the normal retry. Only this exact attempt can defer
// a carried lesson while looking for one different lesson.
const waitingKey=(i,id)=>"study-wait:"+i.guid+":"+i.wcid+":"+id;
const limitedKey=(i,id)=>"study-limit:"+i.guid+":"+i.wcid+":"+id;
export function delayLesson(cooldown,p,now) {
  if (p.interrupted) return;
  const until=now+1800000;
  cooldown[p.key]=until;
  if (!p.refused && !p.errorCode && p.kind==="study" && p.key==="study:"+p.id &&
      [p.id,p.guid,p.wcid].every(n=>Number.isSafeInteger(n) && n>0) &&
      p.sent>=0 && now-p.sent>9000 && now-p.sent<=12000) {
    cooldown[waitingKey(p,p.id)]=until;
    // Acknowledged use plus a single personal skill shortfall explains
    // why this particular lesson is still here. Retain no skill label
    // or requirement, just the same retry deadline on the exact item.
    const skill=p.studySkill ?? p.untrained;
    if (p.useDone && p.retained && p.studyNotice && p.mentionsSkill &&
        (p.studySkill==null)!==(p.untrained==null) && Number.isSafeInteger(skill) && skill>0)
      cooldown[limitedKey(p,p.id)]=until;
  }
}

function lessonSpace(h,items,known,free,blocked) {
  if (!(free>=8) || !h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false ||
      !h.CanUseObject || !h.UseObject) return false;
  const ids=h.TryGetKnownSpells();
  if (!Array.isArray(ids)) return false;
  const waiting=new Set();
  let explained=true;
  for (const i of items) if (i.itemType===0x2000) {
    const a=known.get(i.guid);
    if (!a || a.wcid!==i.wcid) return false;
    if (!a.lesson || ids.includes(a.lesson)) continue;
    // Preserve four more slots per waiting lesson. One unexplained
    // timeout is tolerable alone. With several scrolls, every one must
    // have its own live evidence, independent of inventory order.
    if (waiting.has(a.lesson) || !(free>8+4*(waiting.size+1)) ||
        i.equipMask || i.attuned || i.bonded || i.stackSize>1 ||
        a.flags==null || a.protectedItem && !a.studyOnly ||
        !blocked?.("study:"+a.lesson) || !blocked(waitingKey(i,a.lesson))) return false;
    explained &&=blocked(limitedKey(i,a.lesson));
    if (waiting.size && !explained) return false;
    waiting.add(a.lesson);
  }
  return {waiting};
}
export function lessonRoom(h,items,known,free,blocked) {
  return !!lessonSpace(h,items,known,free,blocked);
}

export function lessonDrop(h,guid,items,known,stats,free,blocked) {
  const space=lessonSpace(h,items,known,free,blocked);
  if (!space) return "skip";
  const wcid=h.TryGetObjectWcid(guid);
  if (!wcid || h.TryGetObjectIntProperty(guid,1)!==0x2000 ||
      items.some(i=>i.wcid===wcid)) return "skip";
  const row=inspectItem(h,{guid,wcid,itemType:0x2000,equipMask:0});
  if (!row) return "pending";
  if (!eligibleLesson(row,stats,blocked) || space.waiting.has(row.lesson)) return "skip";
  const ids=h.TryGetKnownSpells();
  return Array.isArray(ids) && !ids.includes(row.lesson) ? "pickup":"skip";
}

const eligibleLesson=(row,stats,blocked,stock=false)=>row?.lesson && (!row.protectedItem || row.studyOnly===true) &&
  (row.flags!=null || stock && row.stockReply && row.studyOnly && !row.special) &&
  meets(row.requirements,stats) && !blocked("study:"+row.lesson);

// A full field reserve and personal experience paying for successful
// casts can justify one larger purchase. Never borrow the shop reserve.
function paidPractice(db,now) {
  return Object.values(db?.spells || {}).some(r=>
      r.at>=0 && r.at<=now && now-r.at<3600000 && !r.failStreak &&
      Number.isSafeInteger(r.paidSamples) && r.paidSamples>=4 && r.success>=r.paidSamples &&
      r.paidMana>=r.paidSamples);
}

export function lessonInterest(pack,db,now) {
  return pack.kits>=supplyTarget && pack.staminaDoses>=supplyTarget && pack.kitUses>=supplyTarget &&
    pack.free>12 && pack.main>2 && paidPractice(db,now);
}

// Only from an already open shop. Use ordinary coins, keep a reserve,
// and remember at most two quotes for the lifetime of this window.
// An appraisal can identify a lesson without authorizing its use.
export function lessonOffer(h,v,items,known,stats,pack,money,shop,blocked,due,db,now) {
  if (v.alternateCurrencyWcid!==0 || !(v.sellMultiplier>0 && Number.isFinite(v.sellMultiplier)) ||
      !Number.isSafeInteger(money) || money<=0 || !h.BuyFromVendor ||
      !(pack.kitUses>=12 && pack.main>=2 && pack.free>8)) return;
  const space=lessonSpace(h,items,known,pack.free,blocked);
  if (!space) return;
  const held=new Set(items.map(i=>i.wcid));
  const {lessons:quotes,inspector}=shop, interested=!space.waiting.size && lessonInterest(pack,db,now);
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
    if (!eligibleLesson(row,stats,blocked,true) || row.role || space.waiting.has(row.lesson)) continue;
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
// Re-use the normal inventory checks without sending a use. Only the
// exact object whose silent timeout started this wait can qualify.
export function waitingLesson(h,items,known,stats,wanted,cooldown,reading) {
  const key="study:"+reading.lesson, until=reading.at+1800000;
  if (cooldown?.[key]!==until) return false;
  const order=lessonFromPack(h,items,known,stats,wanted,k=>k!==key);
  return !!(order && order.id===reading.lesson &&
    cooldown[waitingKey(order,order.id)]===until && known.get(order.guid)?.flags!=null &&
    items.some(i=>i.guid===order.guid && i.wcid===order.wcid && !(i.stackSize>1)));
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

// Resolve only the ingredient labels on a known spell's ordinary detail
// card, after a personal component refusal. A prefetch is asynchronous.
// Always read the current book and pack again on a later observation.
const positiveId=n=>Number.isSafeInteger(n) && n>0 && n<=0xffffffff;
const label=s=>typeof s==="string" && s.length<=96 && s.trim()===s &&
  !/[\x00-\x1f\x7f]/.test(s) && s.length>0;

function visibleFormula(record,owned,h) {
  if (!record || !(record.school>0 && record.power>0) ||
      !Array.isArray(record.components) || record.components.length>8 ||
      !record.components.every(positiveId) || !isFormulaComplete(record.components)) return "formula";
  const version=record.formulaVersion;
  if (![1,2,3,4].includes(version)) return "version";
  // An inventory substitution is unambiguous. Otherwise require the
  // connected client's own display for a personalized spell.
  const spell=version===4?record:{...record,formulaVersion:0};
  const ids=getEffectiveSpellFormula({spell,inventoryWcids:owned});
  if (version!==4 && ids.length===spell.components.length &&
      ids.every((x,i)=>x===spell.components[i])) {
    const card=h.TryGetDisplayedSpellFormula?.(record.id,owned);
    if (!Array.isArray(card) || card.length!==record.components.length ||
        !card.every(positiveId) || !isFormulaComplete(card)) return "personal";
    return card;
  }
  return ids.length && ids.length<=8 && ids.every(positiveId) ? ids : "formula";
}

export function componentStudy(h,book,m,emit) {
  let loading=false,prefetched=false,retry=0,next=0,shown="";
  const cards=new Map(), deferred=new Map();
  // Report one fixed reason per affected card per refusal. No raw
  // errors, inventory, account data or speculative ingredient names.
  function report({id,at},reason) {
    if (deferred.get(id)===at) return;
    if (deferred.size>=4 && !deferred.has(id)) deferred.delete(deferred.keys().next().value);
    deferred.set(id,at);
    emit("spell-card-deferred",{id,reason});
  }
  function read(now,items,diagnose) {
    const client=globalThis.__hbSceneWasm;
    if (loading || now<retry ||
        !Array.isArray(items) || !items.length || !book.entries.size) return;
    const needs=[];
    for (const [key,r] of Object.entries(m.magic?.spells || {})) {
      const id=Number(key), at=r.shortage?.at;
      if (at>=0 && now>=at && now-at<7200000 && positiveId(id) && book.entries.has(id))
        needs.push({id,at});
    }
    if (!needs.length || h.has?.("GetKnownSpells")===false) return;
    const known=h.TryGetKnownSpells?.();
    if (!Array.isArray(known) || known.length>4096) return;
    const recent=needs.sort((a,b)=>b.at-a.at).slice(0,4).filter(x=>known.includes(x.id));
    if (!recent.length) return;
    if (typeof client?.getSpellComponentRecord!=="function") return diagnose?.(recent[0],"client");
    const owned=new Set(),held=new Map(),seen=new Set();
    for (const i of items) {
      if (!positiveId(i.guid) || seen.has(i.guid) || !positiveId(i.wcid))
        return diagnose?.(recent[0],"pack");
      owned.add(i.wcid); seen.add(i.guid);
      if (i.itemType!==0x1000) continue;
      if (!label(i.name) || !positiveId(i.stackSize)) return diagnose?.(recent[0],"stack");
      const a=held.get(i.name);
      if (a && a.wcid!==i.wcid) return diagnose?.(recent[0],"ambiguous");
      held.set(i.name,{wcid:i.wcid,count:(a?.count || 0)+i.stackSize});
    }
    const out=[];
    for (const card of recent) {
      const {id,at}=card;
      const r=h.TryGetSpellRecord?.(id), entry=book.entries.get(id);
      if (r?.id!==id || entry.id!==id || r.power!==entry.power || r.school!==entry.school) {
        diagnose?.(card,"record");continue;
      }
      const formula=visibleFormula(r,owned,h);
      if (!Array.isArray(formula)) {diagnose?.(card,formula);continue;}
      const parts=new Map();
      let complete=true;
      for (const n of formula) {
        let v;
        try {v=client.getSpellComponentRecord(n);} catch {return diagnose?.(card,"unavailable");}
        if (v==null) {
          if (prefetched || retry || !client.prefetchSpellComponentsTable) diagnose?.(card,"unavailable");
          if (!prefetched && client.prefetchSpellComponentsTable) {
            loading=true;
            retry=now+60000;
            Promise.resolve().then(()=>client.prefetchSpellComponentsTable())
              .then(()=>{retry=0;prefetched=true;},()=>{}).finally(()=>{loading=false;});
          }
          return;
        }
        const name=v instanceof Map?v.get("name"):v.name, key=v instanceof Map?v.get("id"):v.id;
        if (key!==n || !label(name) || parts.has(name) && parts.get(name).key!==n) {
          complete=false;break;
        }
        const a=parts.get(name) || {key,name,count:0};
        a.count++;
        parts.set(name,a);
      }
      if (!complete) {diagnose?.(card,"label");continue;}
      const missing=[];
      for (const {name,count} of parts.values()) {
        const have=held.get(name);
        if ((have?.count || 0)<count)
          missing.push({name,count,held:have?.count || 0,...(have && {wcid:have.wcid})});
      }
      out.push({id,at,formula:formula.join("/"),missing});
    }
    return out;
  }
  function observe(now,items) {
    if (now<next) return;
    next=now+10000;
    const rows=read(now,items,report);
    if (!rows) return;
    const summary=[];
    for (const x of rows) {
      const old=cards.get(x.id), r=m.magic.spells[x.id];
      // Only a witnessed transition to complete stock for the same
      // formula can shorten its own wait. Keep ordinary gear delays.
      if (old?.at===x.at && old.formula===x.formula && old.missing.length &&
          !x.missing.length && r.next===r.shortage.until && r.next>now) r.next=now;
      summary.push({id:x.id,missing:x.missing.map(({name,count,held})=>({name,count,held}))});
    }
    cards.clear();
    for (const x of rows) cards.set(x.id,x);
    const sig=JSON.stringify(summary);
    if (sig!==shown && summary.length) emit("spell-materials",{spells:summary});
    shown=sig;
  }
  // Only a component actually visible in the existing personal search.
  // Check the formula, pack and answer again on the pickup callback.
  function drop(now,guid,items,free) {
    if (!(free>8 && positiveId(guid)) || !Array.isArray(items) ||
        h.TryGetObjectIntProperty(guid,1)!==0x1000) return "skip";
    const wcid=h.TryGetObjectWcid(guid), name=h.TryGetObjectName?.(guid);
    if (!positiveId(wcid) || !label(name) || items.some(i=>i.guid===guid ||
        i.wcid===wcid && (i.name!==name || i.itemType!==0x1000)) ||
        !read(now,items)?.some(x=>x.missing.some(a=>a.name===name && (!a.wcid || a.wcid===wcid))))
      return "skip";
    const reply=h.TryGetObjectAppraisal(guid);
    if (!reply) return "pending";
    const row=inspectItem(h,{guid,name,wcid,itemType:0x1000,equipMask:0},reply);
    return row?.flags!=null && !row.protectedItem && !row.special && !row.role ? "pickup":"skip";
  }
  function interested(now,items,pack) {
    return !!(cards.size && h.BuyFromVendor && pack.kitUses>=12 && pack.free>8 && pack.main>1 &&
      read(now,items)?.some(x=>x.missing.length>0));
  }
  // Keep one quote for one cast from this open window. A stale listing
  // or changed shortfall invalidates the entire quote. An answer may
  // arrive via the stock inspector or as a normal entity appraisal.
  function offer(now,v,items,pack,money,shop,due,request) {
    if (!h.BuyFromVendor || v.alternateCurrencyWcid!==0 ||
        !(v.sellMultiplier>0 && Number.isFinite(v.sellMultiplier) &&
          Number.isSafeInteger(money) && money>0 && pack.kitUses>=12 &&
          pack.free>8 && pack.main>1 && Number.isSafeInteger(shop.reserve) && shop.reserve>=0)) return;
    const rows=read(now,items);
    if (!rows?.some(x=>x.missing.length)) return;
    // Repeatedly paid casts and ample practical supplies can justify
    // the ordinary one-fifth useful supply allowance for a whole cast.
    const stocked=pack.kitUses>=2*supplyTarget && pack.kits>=supplyTarget/2 &&
      pack.staminaDoses>=supplyTarget/2 && paidPractice(m.magic,now);
    const budget=Math.min(money-shop.reserve,Math.floor(money/(stocked?5:20)));
    if (budget<1) return;
    let best;
    for (const x of rows) {
      const q=materialQuote(x,v,items,pack,budget);
      if (q && (!best || q.cost<best.cost)) best=q;
    }
    if (!best) return;
    const {id,parts,cost,units,signature}=best;
    const live=shop.materials ??= {signature,asked:new Set()};
    if (live.signature!==signature || live.failed) return;
    let ready=true;
    for (const {item,wcid} of parts) {
      const offer=v.items.find(i=>i.itemGuid===item), observed=h.TryGetObjectWcid?.(item);
      if (observed && observed!==wcid) return;
      if (!live.asked.has(item)) {
        if (!due(item)) {ready=false;continue;}
        if (!shop.inspector.ask(offer,request)) {live.failed=true;return;}
        live.asked.add(item);
        shop.stats.materialRequests=(shop.stats.materialRequests || 0)+1;
        shop.stats.requests++;
        return {waiting:true};
      }
      const a=shop.inspector.read(offer,now);
      if (!a) {ready=false;continue;}
      if (a.guid!==item || a.wcid!==wcid || a.name!==offer.name || a.itemType!==0x1000 ||
          a.flags==null && !a.stockReply || a.protectedItem || a.role || a.special || a.lesson) return;
    }
    if (!ready) return {waiting:true};
    return {order:{kind:"buy",currency:0,money,cost,materialSpell:id,parts,units}};
  }
  return {observe,read,drop,offer,interested};
}

// Match a complete missing list against public stock. A name by itself
// cannot resolve conflicting identities. Existing stacks must match too.
function materialQuote(x,v,items,pack,budget) {
  if (!x.missing.length) return;
  const parts=[],labels=[];
  let cost=0,units=0;
  for (const a of x.missing) {
    const matches=v.items.filter(i=>i.itemType===0x1000 && i.name===a.name);
    if (matches.length!==1) return;
    const i=matches[0], {wcid,itemGuid:item}=i,amount=a.count-a.held;
    if (!(positiveId(item) && positiveId(wcid) && positiveId(i.value) && positiveId(amount)) ||
        i.stackSize!==1 || i.packSlot || a.wcid && wcid!==a.wcid ||
        v.items.some(p=>p!==i && (p.itemGuid===item || p.wcid===wcid)) ||
        items.some(p=>p.guid===item || p.wcid===wcid && (p.name!==a.name || p.itemType!==0x1000))) return;
    const price=vendorPurchasePrice(i,v,amount);
    if (!(Number.isSafeInteger(price) && price>0)) return;
    units+=amount;
    cost+=price;
    if (cost>budget || units>8 || units>pack.free-8 || units>=pack.main) return;
    parts.push({item,wcid,amount,count:a.held});
    labels.push([a.name,i.value,price]);
  }
  const signature=JSON.stringify([x.id,x.at,x.formula,v.vendorGuid,v.sellMultiplier,labels,parts]);
  return {id:x.id,parts,cost,units,signature};
}
