import { inqTargetType, isFormulaComplete } from "../../ui/ac_spell_target_type.js";
import { areSpellComponentsRequired, getEffectiveSpellFormula } from "../../ui/ac_spell_formula.js";
import { inqSkillForSchool } from "../../scene3d/spell_range.js";
import { meets } from "./armor.js";
import { inspectItem, supplyTarget } from "./player_policy.js";
import { vendorPurchasePrice } from "../../plugins/commerce_logic.js";

// A personal shortfall can defer another use of this exact scroll.
// No inferred threshold, skill purchase or spellbook change follows.
export function studyWaits(c) {
  const m=c.memory, lists=["unread","proficiency"];
  const whole=x=>Number.isSafeInteger(x) && x>=0;
  const measured=s=>(s?.training===2 || s?.training===3) &&
    whole(s.ranks) && whole(s.base) && whole(s.current);
  const wait=r=>r.repeat===2 ? 28800000 : r.repeat===1 ? 14400000 : 7200000;
  function intact(r,key,grace=0) {
    if (!whole(r?.at) || r.at>c.now || c.now-r.at>=wait(r)+grace ||
        !whole(r.skill) || !r.skill) return false;
    const s=c.stats?.skills?.[r.skill];
    if (key==="unread") return s?.training===0 || s?.training===1;
    return measured(s) && measured(r) && s.training===r.training &&
      s.ranks===r.ranks && s.base===r.base;
  }
  const improved=(r,key)=>key==="proficiency" && c.stats.skills[r.skill].current>r.current;
  const same=(r,i,id)=>r?.guid===i.guid && r.wcid===i.wcid && r.id===id;
  function held(i,id) {
    return lists.some(key=>m.training?.[key]?.some(r=>same(r,i,id) && intact(r,key) && !improved(r,key)));
  }
  function record(p) {
    const skill=p.untrained ?? p.studySkill, s=c.stats?.skills?.[skill];
    if (!whole(p.sent) || !whole(c.now) || !whole(skill) || !skill) return;
    const missing=p.untrained!=null;
    if (missing ? !(s?.training===0 || s?.training===1) : !measured(s)) return;
    const key=missing?"unread":"proficiency", db=m.training ??= {};
    // A lapsed wait never blocks use. A repeat needs a second personal
    // receipt shortly after expiry, with no improvement in between.
    const old=db[key]?.find(r=>same(r,p,p.id) && r.skill===skill &&
      !r.improved && intact(r,key,1800000) && !improved(r,key) && c.now-r.at>=wait(r));
    const row={guid:p.guid,wcid:p.wcid,id:p.id,skill,at:c.now};
    if (old) row.repeat=old.repeat===1 || old.repeat===2 ? 2 : 1;
    if (!missing) Object.assign(row,{training:s.training,ranks:s.ranks,base:s.base,current:s.current});
    const rows=(db[key] || []).filter(r=>intact(r,key,1800000) && r.guid!==p.guid && r.id!==p.id);
    rows.push(row);
    db[key]=rows.slice(-8);
  }
  function review(items,known) {
    for (const key of lists) {
      const rows=m.training?.[key];
      if (!rows?.length) continue;
      for (let n=rows.length-1;n>=0;n--) {
        const r=rows[n];
        if (!intact(r,key,1800000) || !items.some(i=>i.guid===r.guid && i.wcid===r.wcid &&
            i.itemType===0x2000 && !i.equipMask && !i.attuned && !i.bonded && !(i.stackSize>1)) ||
            known.has(r.guid) && known.get(r.guid)?.lesson!==r.id) rows.splice(n,1);
        // Keep a personal shortfall if a temporary improvement wears off.
        // While stronger the player can try again normally. An intervening
        // improvement prevents doubling the wait if the skill falls again.
        else if (improved(r,key)) r.improved=true;
      }
      if (!rows.length) delete m.training[key];
    }
  }
  return {held,record,review};
}

const waitingKey=(i,id)=>"study-wait:"+i.guid+":"+i.wcid+":"+id;
const limitedKey=(i,id)=>"study-limit:"+i.guid+":"+i.wcid+":"+id;
export function delayLesson(cooldown,p,now,waits) {
  if (p.interrupted) return;
  const until=now+1800000;
  cooldown[p.key]=until;
  if (!p.refused && !p.errorCode && p.kind==="study" && p.key==="study:"+p.id &&
      [p.id,p.guid,p.wcid].every(n=>Number.isSafeInteger(n) && n>0) &&
      p.sent>=0 && now-p.sent>9000 && now-p.sent<=12000) {
    cooldown[waitingKey(p,p.id)]=until;
    // Acknowledged use plus a single personal skill shortfall explains
    // why this particular lesson is still here. Missing training can be
    // rechecked from the sheet without guessing the required rank.
    const skill=p.studySkill ?? p.untrained;
    if (p.useDone && p.retained && p.studyNotice && p.mentionsSkill &&
        (p.studySkill==null)!==(p.untrained==null) && Number.isSafeInteger(skill) && skill>0) {
      cooldown[limitedKey(p,p.id)]=until;
      waits?.record(p);
    }
  }
}

function lessonSpace(h,items,known,free,blocked,waits) {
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
    const held=waits?.held(i,a.lesson);
    if (waiting.has(a.lesson) ||
        i.equipMask || i.attuned || i.bonded || i.stackSize>1 ||
        a.flags==null || a.protectedItem && !a.studyOnly ||
        !held && (!blocked?.("study:"+a.lesson) || !blocked(waitingKey(i,a.lesson)))) return false;
    explained &&=held || blocked(limitedKey(i,a.lesson));
    if (waiting.size && !explained) return false;
    waiting.add(a.lesson);
  }
  return {waiting,minimum:waiting.size?9+4*waiting.size:8};
}
export function lessonRoom(h,items,known,free,blocked,waits) {
  const space=lessonSpace(h,items,known,free,blocked,waits);
  return !!space && free>=space.minimum;
}

// Reclaim up to the same reserve used by pickup and trade. Only consider
// ordinary transfers when a carried, checked lesson explains the gap.
export function lessonReserve(h,items,known,free,blocked,waits) {
  if (!Number.isSafeInteger(free) || free<=12 || !items.some(i=>i.itemType===0x2000)) return 12;
  const space=lessonSpace(h,items,known,free,blocked,waits);
  return space && free<space.minimum ? space.minimum-1:12;
}

export function lessonDrop(h,guid,items,known,stats,free,blocked,waits) {
  const space=lessonSpace(h,items,known,free,blocked,waits);
  if (!space || free<space.minimum) return "skip";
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
export function lessonOffer(h,v,items,known,stats,pack,money,shop,blocked,due,db,now,waits) {
  if (v.alternateCurrencyWcid!==0 || !(v.sellMultiplier>0 && Number.isFinite(v.sellMultiplier)) ||
      !Number.isSafeInteger(money) || money<=0 || !h.BuyFromVendor ||
      !(pack.kitUses>=12 && pack.main>=2 && pack.free>8)) return;
  const space=lessonSpace(h,items,known,pack.free,blocked,waits);
  if (!space || pack.free<space.minimum) return;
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
export function lessonFromPack(h,items,known,stats,wanted,blocked,waits) {
  if (!h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false || !h.CanUseObject) return;
  for (const i of items) {
    if (i.itemType!==0x2000 || i.equipMask || !i.guid || !i.wcid || i.bonded || i.attuned) continue;
    const row=known.get(i.guid);
    if (row?.wcid!==i.wcid || !eligibleLesson(row,stats,blocked) ||
        waits?.held(i,row.lesson) || wanted(i)) continue;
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
// card. Use the actual pack, including any focus the display recognizes.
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
  const focus=ids.length!==spell.components.length || ids.some((x,i)=>x!==spell.components[i]);
  if (version!==4 && !focus) {
    const card=h.TryGetDisplayedSpellFormula?.(record.id,owned);
    if (!Array.isArray(card) || card.length!==record.components.length ||
        !card.every(positiveId) || !isFormulaComplete(card)) return "personal";
    return {ids:card,focus:false};
  }
  return ids.length && ids.length<=8 && ids.every(positiveId) ? {ids,focus} : "formula";
}

// Examine the entire book, but only seek supplies in advance for a
// trained, affordable use the character could actually attempt. Neither
// a label nor a new school grants permission to cast or buy anything.
function practical(s,r,sheet,items) {
  const skill=sheet?.skills?.[inqSkillForSchool(s.school)];
  if (!(skill?.training>=2 && s.kind===r.metaSpellType && s.listed===r.baseMana &&
      s.self===(r.isSelfTargeted===true) && s.beneficial===(r.isBeneficial===true) &&
      s.seconds===r.duration && Number.isSafeInteger(s.listed) && s.listed>=0 &&
      s.listed<=sheet.vitals?.[5]?.max)) return false;
  if (s.kind===6) return s.self;
  if (s.kind===5) return !s.self && s.targets===inqTargetType(r.components) && !!(s.targets&0x10000);
  if (!s.beneficial) return false;
  if (s.kind===3) return s.self && s.seconds===0;
  return s.kind===1 && s.seconds>0 && s.seconds<=86400 &&
    (s.self || s.targets===inqTargetType(r.components) &&
      items.some(i=>i.equipMask && (s.targets&i.itemType)));
}

// A label on an unopened stall is never enough. The identified item
// itself must describe its role in spellcasting. Try short phrases in
// the visible text against the personal skill panel, rejecting ambiguity.
function focusSchool(h,name,text) {
  if (!h.TryMatchSkillLabel || !label(name) || typeof text!=="string" || text.length>1536 ||
      !/\bcomponents?\b/i.test(text) || !/\b(?:spell\w*|cast\w*)\b/i.test(text) ||
      !/\b(?:foc(?:us|i)|replace\w*|substitut\w*|reduc\w*|instead|fewer)\b/i.test(text) ||
      /\b(?:not|never|cannot|can't|unable|inert|broken|replica|imitation|except)\b/i.test(text)) return;
  const phrases=new Set(), ids=new Set();
  for (const line of [name,text]) {
    const words=line.split(/[^a-z-]+/i).filter(Boolean);
    for (let i=0;i<words.length;i++) {
      if (!/^(?:focus|foci|spells?|skill|school)$/i.test(words[i])) continue;
      for (let n=1;n<=3 && n<=i;n++) phrases.add(words.slice(i-n,i).join(" "));
      if (/^(?:of|for|in)$/i.test(words[i+1])) {
        const j=i+(/^the$/i.test(words[i+2])?3:2);
        for (let n=1;n<=3 && j+n<=words.length;n++) phrases.add(words.slice(j,j+n).join(" "));
      }
    }
  }
  if (phrases.size>24) return;
  for (const phrase of phrases) {
    const id=h.TryMatchSkillLabel(phrase);
    if (positiveId(id)) ids.add(id);
    if (ids.size>1) return;
  }
  if (ids.size===1) return ids.values().next().value;
}

const wantsFocus=x=>x.usable && !x.focus && x.missing.length>=2;

export function componentStudy(h,book,m,emit,sheet=()=>undefined) {
  let loading=false,prefetched=false,retry=0,next=0,shown="";
  const cards=new Map(), deferred=new Map();
  let page, reportKey, checked, began=false;
  const wanted=new Set();
  // Four more cards per quiet observation. Keep progress local to the
  // open book. Only aggregate counts survive a turn of the page.
  function inspect() {
    if (!page || checked.size!==book.entries.size) {
      page=book.entries.keys();
      checked={size:book.entries.size,read:0,short:0,practical:0,focus:0};
    }
    const ids=[];
    for (let n=0;n<4;n++) {
      const p=page.next();
      if (p.done) break;
      ids.push(p.value);
    }
    return ids;
  }
  function record(ids,rows) {
    for (const id of ids) {
      const x=rows?.find(q=>q.id===id);
      checked.scanned=(checked.scanned || 0)+1;
      if (!x) continue;
      checked.read++;
      if (x.focus) checked.focus++;
      if (x.missing.length) {
        checked.short++;
        if (x.usable || x.at!=null) checked.practical++;
      }
    }
    if (ids.length===4 && checked.scanned<checked.size) return;
    page=undefined;
    const key=JSON.stringify(checked);
    if (key!==reportKey && checked.scanned===checked.size)
      emit("spell-review",{...checked});
    reportKey=key;
  }
  // Report one fixed reason per affected card per refusal. No raw
  // errors, inventory, account data or speculative ingredient names.
  function report({id,at},reason) {
    if (deferred.get(id)===at) return;
    if (deferred.size>=4 && !deferred.has(id)) deferred.delete(deferred.keys().next().value);
    deferred.set(id,at);
    emit("spell-card-deferred",{id,reason});
  }
  function read(now,items,diagnose,ids=[]) {
    const client=globalThis.__hbSceneWasm;
    if (loading || now<retry ||
        !Array.isArray(items) || !items.length || !book.entries.size) return;
    if (h.s && !areSpellComponentsRequired(h.s,h.GetPlayerId?.())) return;
    const needs=[];
    for (const [key,r] of Object.entries(m.magic?.spells || {})) {
      const id=Number(key), at=r.shortage?.at;
      if (at>=0 && now>=at && now-at<7200000 && positiveId(id) && book.entries.has(id))
        needs.push({id,at});
    }
    if (!needs.length && !ids.length && !wanted.size || h.has?.("GetKnownSpells")===false) return;
    const known=h.TryGetKnownSpells?.();
    if (!Array.isArray(known) || known.length>4096) return;
    const heldOnce=id=>known.indexOf(id)>=0 && known.indexOf(id)===known.lastIndexOf(id);
    const recent=needs.sort((a,b)=>b.at-a.at).slice(0,4).filter(x=>heldOnce(x.id));
    for (const id of new Set([...wanted.keys(),...ids])) {
      if (!positiveId(id) || !book.entries.has(id) || !heldOnce(id) ||
          recent.some(x=>x.id===id)) continue;
      recent.push({id});
    }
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
      const displayed=visibleFormula(r,owned,h);
      if (typeof displayed==="string") {diagnose?.(card,displayed);continue;}
      const {ids:formula,focus}=displayed;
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
              // The spell card may finish loading during a walk past a
              // seller. Allow one immediate read when the table arrives.
              .then(()=>{retry=0;next=0;prefetched=true;},()=>{}).finally(()=>{loading=false;});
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
      for (const {key,name,count} of parts.values()) {
        const have=held.get(name);
        if ((have?.count || 0)<count)
          missing.push({key,name,count,held:have?.count || 0,...(have && {wcid:have.wcid})});
      }
      const usable=practical(entry,r,sheet(),items);
      if (at==null && !ids.includes(id) && !usable) continue;
      out.push({id,at,formula:formula.join("/"),missing,school:entry.school,focus,usable});
    }
    return out;
  }
  function observe(now,items,quiet=false) {
    // An unfinished action on the first observation must not consume
    // the first quiet look at the player's loaded book.
    const first=!began && quiet && book.entries.size && !loading && now>=retry && sheet();
    if (now<next && !first) return;
    if (first) began=true;
    next=now+10000;
    const ids=quiet && book.entries.size && sheet() && !loading && now>=retry ? inspect() : [];
    const all=read(now,items,report,ids);
    if (loading) page=undefined;
    else if (ids.length) record(ids,all);
    if (!all) return;
    const rows=all.filter(x=>x.at!=null);
    // Keep a few actionable shortfalls, preferring the ones closest
    // to completion. Refresh them from the current cards at every use.
    wanted.clear();
    const value=x=>((m.magic?.spells?.[x.id]?.success || 0)>0?2:1)/x.missing.length;
    for (const x of all.filter(x=>x.at==null && x.usable && x.missing.length)
        .sort((a,b)=>value(b)-value(a)).slice(0,4)) {
      wanted.add(x.id);
      rows.push(x);
    }
    const summary=[];
    for (const x of rows) {
      const old=cards.get(x.id), r=m.magic?.spells?.[x.id];
      // Only a witnessed transition to complete stock for the same
      // formula can shorten its own wait. Keep ordinary gear delays.
      if (x.at!=null && old?.at===x.at && old.formula===x.formula && old.missing.length &&
          !x.missing.length && r.next===r.shortage.until && r.next>now) r.next=now;
      summary.push({id:x.id,...(x.at==null && {planned:true}),...(x.focus && {focus:true}),
        missing:x.missing.map(({name,count,held})=>({name,count,held}))});
    }
    cards.clear();
    for (const x of rows) cards.set(x.id,x);
    const sig=JSON.stringify(summary);
    if (sig!==shown && summary.length) emit("spell-materials",{spells:summary});
    shown=sig;
  }
  // A second unpaid refusal and a still missing ingredient can save
  // an equipment change. Read the current pack and effective formula
  // again. Never move the retry clock or delay a care or travel spell.
  function stillShort(now,items) {
    let rows,short;
    for (const old of cards.values()) {
      const r=m.magic?.spells?.[old.id], s=r?.shortage;
      if (!s || old.at!==s.at || !(s.n>=2 && s.at>=0 && s.at<s.until && s.until<=now &&
          now-s.at<7200000 && r.next===s.until) || !old.missing.length) continue;
      rows ??= read(now,items) || [];
      const card=rows.find(x=>x.id===old.id && x.at===s.at);
      if (card && card.formula===old.formula && card.focus===old.focus &&
          card.missing.some(a=>old.missing.some(b=>a.key===b.key && a.name===b.name)))
        (short ??= new Set()).add(old.id);
    }
    return short;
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
  // A listing is evidence about where to enquire. It is never a
  // purchase quote. Save component numbers from the matching personal
  // cards only. Keep stock handles, names and prices in this window.
  function listings(now,v,items) {
    if (!cards.size || v.alternateCurrencyWcid!==0 || !v.vendorGuid) return;
    const rows=read(now,items);
    if (!rows?.length) return;
    const keys=new Set(), other=new Set();
    for (const x of rows) for (const a of x.missing) {
      if (stockMatch(a,v,items)) keys.add(a.key);
      else other.add(a.key);
    }
    // Remember which labels were already compared, including misses,
    // so a shelf of components earns another visit only for a new need.
    return {at:now,parts:[...keys].slice(0,32),
      ...(other.size && {checked:[...other].slice(0,32)})};
  }
  function need(now,items,pack) {
    if (!(cards.size && h.BuyFromVendor && pack.kitUses>=12 && pack.free>8 && pack.main>1)) return;
    const rows=read(now,items)?.filter(x=>x.missing.length);
    const space=rows?.some(wantsFocus) && !(m.cooldown?.focusTrial>now) &&
      h.TryMatchSkillLabel && h.TryGetPackRoom?.()?.containers?.free;
    if (rows?.length) return {parts:new Set(rows.flatMap(x=>x.missing.map(a=>a.key))),
      schools:new Set(Number.isSafeInteger(space) && space>0 ? rows.filter(wantsFocus).map(x=>x.school) : []),
      refused:rows.some(x=>x.at!=null),
      repeated:rows.some(x=>x.at!=null && m.magic.spells[x.id].shortage.n>=2)};
  }
  // A complete order must leave space in the main pack. Compare
  // the smallest practical shortfall on the current cards, counting
  // repeated ingredients separately just as a live quote would.
  function needsMainSlot(now,items,pack) {
    if (!h.BuyFromVendor || h.has?.("BuyFromVendor")===false || !cards.size || !(pack.kitUses>=12) ||
        !Number.isSafeInteger(pack.main) || pack.main<0 || pack.main>8 ||
        !Number.isSafeInteger(pack.free) || pack.free<=12) return false;
    let least=Infinity;
    for (const x of read(now,items) || []) {
      if (!x.usable || !x.missing.length) continue;
      const units=x.missing.reduce((n,p)=>n+p.count-p.held,0);
      if (units>0) least=Math.min(least,units);
    }
    return least<=8 && least<=pack.free-8 && least>=pack.main;
  }
  const interested=(now,items,pack)=>!!need(now,items,pack);
  // Inspect a few actual backpack-slot listings when a trained school
  // is missing several ingredients. Never build a hypothetical pack.
  function focusOffer(now,v,rows,items,money,budget,shop,due,request,complete) {
    if (shop.materials || shop.focus || m.cooldown?.focusTrial>now || !h.TryMatchSkillLabel ||
        !h.TryGetPackRoom || !shop.inspector.readPack || !v.vendorGuid || v.vendorGuid!==shop.guid ||
        !rows.some(wantsFocus) || !v.items.some(i=>i.packSlot===true)) return;
    const free=h.TryGetPackRoom()?.containers?.free;
    if (!Number.isSafeInteger(free) || free<1) return;
    const probes=shop.packOffers ??= new Map();
    let order, sample, waiting=false;
    for (const i of v.items) {
      const {itemGuid:id,wcid}=i;
      if (i.packSlot!==true || i.stackSize!==1 || !positiveId(i.value) || !positiveId(i.itemType) ||
          !positiveId(id) || !positiveId(wcid) || !label(i.name) ||
          items.some(p=>p.wcid===wcid || p.guid===id || p.name===i.name) ||
          v.items.some(p=>p!==i && (p.wcid===wcid || p.itemGuid===id || p.name===i.name))) continue;
      const cost=vendorPurchasePrice(i,v,1);
      if (!Number.isSafeInteger(cost) || !(cost>0)) continue;
      const q=probes.get(id);
      if (!q) {
        if (probes.size>=4 || !due(id)) continue;
        const rank=/\bfoc(?:us|i)\b/i.test(i.name)?2:1;
        if (!sample || rank>sample.rank || rank===sample.rank && cost<sample.cost)
          sample={i,rank,cost};
        continue;
      }
      const observed=h.TryGetObjectWcid?.(id);
      if (!q.sent || observed && observed!==wcid || cost!==q.cost || v.sellMultiplier!==q.multiplier) continue;
      const text=shop.inspector.readPack(i,now);
      if (!text) {if (now-q.at<2500) waiting=true;continue;}
      if (q.text==null) {
        q.text=text;
        q.skill=focusSchool(h,i.name,text);
      }
      if (!q.skill || text!==q.text) continue;
      const uses=rows.filter(x=>wantsFocus(x) && inqSkillForSchool(x.school)===q.skill);
      if (!uses.length) continue;
      const stock=m.vendors?.[shop.key]?.materials;
      if (stock && stock.at>=shop.opened && stock.at<=now) {
        const schools=stock.schools ??= [];
        if (!schools.includes(uses[0].school) && schools.length<4) schools.push(uses[0].school);
      }
      // Prefer a complete ordinary cast. A cheaper reusable trial can
      // compete only when at least two useful cards share its school.
      if (cost>budget || complete && (uses.length<2 || cost>=complete.cost) ||
          order && order.cost<=cost) continue;
      const card=uses.find(x=>x.at!=null) || uses[0];
      order={kind:"buy",currency:0,money,item:id,wcid,count:0,cost,
        focusSpell:card.id,focusSchool:card.school,focusType:i.itemType,remaining:budget-cost};
    }
    if (order) return {order};
    if (sample) {
      const {i,cost}=sample, sent=shop.inspector.ask(i,request,true);
      probes.set(i.itemGuid,{at:now,cost,multiplier:v.sellMultiplier,sent});
      if (sent) {
        shop.stats.requests++;
        shop.stats.focusRequests=(shop.stats.focusRequests || 0)+1;
        return {waiting:true};
      }
    }
    if (waiting) return {waiting:true};
  }
  function acquired(now,p,items) {
    const row=read(now,items,undefined,[p.focusSpell])?.find(x=>x.id===p.focusSpell);
    const applied=!!(row?.focus && row.school===p.focusSchool && row.usable);
    // A verified delivery followed by an actual substitution can
    // replace the blocked card. Never release a later or unrelated wait.
    const old=cards.get(p.focusSpell), r=m.magic?.spells?.[p.focusSpell];
    if (applied && row.at!=null && old?.at===row.at && old.missing.length && !old.focus) {
      cards.set(row.id,row);
      if (!row.missing.length && r.next===r.shortage.until && r.next>now) r.next=now;
    }
    emit("focus-review",{id:p.focusSpell,applied,...(applied && {missing:row.missing.length})});
    next=0;
    return applied;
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
    const budget=Math.min(money-shop.reserve,Math.floor(money/(stocked?5:20)),
      shop.focus ? shop.focus.remaining : Infinity);
    if (!(Number.isSafeInteger(budget) && budget>0)) return;
    let best;
    for (const x of rows) {
      if (shop.focus && (!x.focus || !x.usable || x.id!==shop.focus.id)) continue;
      const q=materialQuote(x,v,items,pack,budget);
      if (q && (!best || x.at!=null && !best.refused ||
          (x.at!=null)===best.refused && q.cost<best.cost)) best={...q,refused:x.at!=null};
    }
    const trial=focusOffer(now,v,rows,items,money,budget,shop,due,request,best);
    if (trial) return trial;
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
  return {observe,read,drop,offer,interested,listings,need,acquired,needsMainSlot,stillShort};
}

// Match a complete missing list against public stock. A name by itself
// cannot resolve conflicting identities. Existing stacks must match too.
function stockMatch(a,v,items) {
  const matches=v.items.filter(i=>i.itemType===0x1000 && i.name===a.name);
  if (matches.length!==1) return;
  const i=matches[0], {wcid,itemGuid:item}=i;
  if (!positiveId(item) || !positiveId(wcid) || !positiveId(i.value) ||
      i.stackSize!==1 || i.packSlot || a.wcid && wcid!==a.wcid ||
      v.items.some(p=>p!==i && (p.itemGuid===item || p.wcid===wcid)) ||
      items.some(p=>p.guid===item || p.wcid===wcid && (p.name!==a.name || p.itemType!==0x1000))) return;
  return i;
}

function materialQuote(x,v,items,pack,budget) {
  if (!x.missing.length) return;
  const parts=[],labels=[];
  let cost=0,units=0;
  for (const a of x.missing) {
    const i=stockMatch(a,v,items),amount=a.count-a.held;
    if (!i || !positiveId(amount)) return;
    const {wcid,itemGuid:item}=i;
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
