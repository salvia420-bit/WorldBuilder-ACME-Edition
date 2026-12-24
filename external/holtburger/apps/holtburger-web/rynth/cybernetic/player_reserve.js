import { canAddWeight } from "./player_weapons.js";

// Keep a small assortment of light valuables above the value of
// equipment this character stands to lose. No death formula or promise
// of protection. Use inventory value for comparisons, not a vendor bid.
export const portableKinds=[1,2,4,8,128,0x100,0x800,0x80000];
export function exposure(items,preference) {
  let highest=0;
  for (const i of items) if ((i.equipMask || preference?.used?.get(i.guid)===i.wcid && i.wcid) &&
      !i.bonded && !i.attuned &&
      Number.isSafeInteger(i.value) && i.value>0) {
    highest=Math.max(highest,i.value);
  }
  return highest ? {highest,margin:preference?.margin ?? 0,limit:preference?.limit ?? 2,
    ...(preference?.comparisons>0 && {compared:true})} : undefined;
}
export const expensive=(value,plan)=>Number.isSafeInteger(value) && value<=0x7fffffff &&
  !!plan && (value-plan.highest)*10000>plan.highest*plan.margin;
const ordinary=r=>!r.conflict && !r.restricted && (!(r.special || r.protectedItem) || r.passive);
function portable(i,r,plan) {
  return !!(r && r.guid===i.guid && r.wcid===i.wcid && i.guid && i.wcid && i.itemType===r.itemType &&
    portableKinds.includes(i.itemType) && !i.equipMask && !i.bonded && !i.attuned &&
    !i.requiresBackpackSlot && !i.itemsCapacity && !i.containersCapacity &&
    i.stackSize===1 && !(i.maxStackSize>1) && r.flags!=null && ordinary(r) &&
    (r.value==null || r.value===i.value) && (r.stackSize==null || r.stackSize===1) && !(r.maxStackSize>1) &&
    !r.lesson && !r.role && !r.charges && !r.boost && Number.isSafeInteger(r.weight) &&
    r.weight>=0 && expensive(i.value,plan));
}
function assortment(rows,known,limit) {
  const keep=new Set(), types=new Set(), copies=new Set();
  rows.sort((a,b)=>b.value/(1+known.get(b.guid).weight)-a.value/(1+known.get(a.guid).weight) ||
    b.value-a.value || a.guid-b.guid);
  // Keep different kinds first. Retain no more than one equivalent
  // copy when other ordinary goods could pay for supplies.
  for (const unique of [true,false]) for (const i of rows) {
    if (keep.size>=limit) break;
    if (unique && types.has(i.itemType) || copies.has(i.wcid)) continue;
    keep.add(i.guid);
    copies.add(i.wcid);
    types.add(i.itemType);
  }
  return keep;
}
export function portableReserve(items,known,preference) {
  const plan=exposure(items,preference);
  return plan ? assortment(items.filter(i=>portable(i,known.get(i.guid),plan)),known,plan.limit) : new Set();
}
export function portableFind(h,row,items,known,plan,check) {
  if (!portable(row,row,plan)) return false;
  if (check) check.eligible=true;
  const total=h.TryGetEncumbrance?.(),load=h.TryGetBurden?.();
  if (!canAddWeight(total,load,row.weight)) return false;
  // A light pack lowers the usual weight allowance even as it frees
  // capacity. After a personal loss comparison, price the first
  // replacement against the upper end of the rounded burden reading.
  const replacement=60*row.weight>total;
  if (replacement) {
    if (!plan.compared) return false;
    const extra=(load+.5)*row.weight/total;
    if (!(extra<=100/60 && 5*plan.limit*extra<=85-(load+.5))) return false;
  } else if (check) check.light=true;
  const held=[];
  let same=0, pending=false;
  for (const i of items) {
    // A previous purchase or pickup may still await appraisal. Reserve
    // space for it now. Do not turn a delayed response into extra loot.
    if (i.equipMask || !portableKinds.includes(i.itemType) || !expensive(i.value,plan) ||
        i.bonded || i.attuned || i.stackSize!==1) continue;
    const r=known.get(i.guid);
    const matched=r && r.guid===i.guid && r.wcid===i.wcid;
    if (matched && !portable(i,r,plan)) continue;
    if (replacement) return false;
    if (i.wcid===row.wcid || i.guid===row.guid || held.length>=plan.limit) return false;
    if (!matched) pending=true;
    held.push(i);
    if (i.itemType===row.itemType && ++same>1) return false;
  }
  if (held.length===plan.limit) {
    // A full reserve of similar finds can miss a better assortment.
    // Allow one spare in the pack only when a new kind would replace
    // a duplicate for more value at no extra weight. Never sell here.
    if (pending || same || held.length<2 || new Set(held.map(i=>i.wcid)).size!==held.length ||
        new Set(held.map(i=>i.itemType)).size===held.length) return false;
    const compared=new Map(held.map(i=>[i.guid,known.get(i.guid)]));
    if (compared.size!==held.length) return false;
    compared.set(row.guid,row);
    const keep=assortment([...held,row],compared,plan.limit);
    const spare=held.find(i=>!keep.has(i.guid));
    if (!spare || !keep.has(row.guid) || row.value<=spare.value ||
        row.weight>compared.get(spare.guid).weight) return false;
    if (check) check.diversified=true;
  }
  if (check) {
    if (replacement) check.capacity=check.light=true;
    check.chosen=true;
  }
  return true;
}

// Personal inventory evidence. Keep the two most recent client views
// in this session only. No creature, server log or item table is used.
// A missing price or an absent receipt never supplies a zero.
const number=n=>Number.isSafeInteger(n) && n>0 && n<=0xffffffff;
const horizon=24;
const premium=(price,reference)=>Math.ceil(10000*(price-reference)/reference);
const upper=values=>values.sort((a,b)=>a-b)[Math.ceil(.9*values.length)-1];

// One vote per death, irrespective of the size of the inventory.
// A protected equipment slot could survive for reasons unrelated to
// price. Compare worn items with worn peers and carried with carried.
function observeLoss(before,missing,at) {
  const lost=[],kept=[];
  for (const p of before) (missing.has(p.guid)?lost:kept).push(p);
  if (!lost.length || !kept.length) return;
  let margin,gear=0,reserved=0;
  for (const p of lost) {
    if (p.worn) gear++;
    if (p.saved) reserved++;
    // Use the closest more expensive survivor as a demonstrated
    // counterexample. An extreme outlier cannot stand for every pair.
    let above,comparison=false;
    for (const r of kept) {
      if (p.worn!==r.worn) continue;
      comparison=true;
      if (r.value>p.value && (!above || r.value<above)) above=r.value;
    }
    if (comparison) margin=Math.max(margin || 0,above ? premium(above,p.value) : 0);
  }
  return {at,lost:lost.length,gear,reserved,...(margin!=null && {margin})};
}

export function reservePreference(rows) {
  if (!Array.isArray(rows)) return;
  const losses=[],gaps=[];
  for (const r of rows.slice(-horizon)) {
    if (!number(r?.lost) || r.lost>512 || !Number.isSafeInteger(r.at) || r.at<0) continue;
    losses.push(r.lost);
    if (Number.isSafeInteger(r.margin) && r.margin>=0 && r.margin<=0xffffffff*10000) gaps.push(r.margin);
  }
  if (!losses.length) return;
  return {samples:losses.length,comparisons:gaps.length,
    margin:upper(gaps) ?? 0,limit:Math.min(6,upper(losses))};
}

function index(items) {
  if (!Array.isArray(items) || !items.length || items.length>512) return;
  const map=new Map();
  for (const i of items) {
    if (!number(i?.guid) || map.has(i.guid)) return;
    map.set(i.guid,i);
  }
  return map;
}
const same=(a,b)=>a && b && a.wcid===b.wcid && a.value===b.value &&
  a.itemType===b.itemType && a.stackSize===b.stackSize && a.equipMask===b.equipMask &&
  a.bonded===b.bonded && a.attuned===b.attuned && a.containerId===b.containerId;

function evidence(i,r,multiuse=false) {
  return number(i.value) && number(i.wcid) && number(i.itemType) && i.stackSize===1 &&
    !(i.maxStackSize>1) && !i.attuned && !i.bonded && !i.requiresBackpackSlot &&
    !i.itemsCapacity && !i.containersCapacity && (portableKinds.includes(i.itemType) || i.equipMask) &&
    r?.guid===i.guid && r.wcid===i.wcid && r.itemType===i.itemType && r.flags!=null &&
    (r.value==null || r.value===i.value) && ordinary(r) && !r.boost && !r.role && !r.lesson &&
    (multiuse ? !i.equipMask && !r.targetedKit && number(r.charges) && r.charges>1 : !r.charges);
}
const changing=p=>p && ["buy","sell","give","merge","take","pickup","drop","study","shop"].includes(p.kind);

// The controller opens this comparison only on the player's own death
// notification. Require a matching arrival, a playable sheet, stable
// inventory identities, and repeated observations after the transition.
export function lossStudy(c) {
  const m=c.memory,host=c.bot.host;
  let earlier,last,pending,preference=reservePreference(m.lossStudy);
  // The most valuable tool can be back in the pack during practice.
  // Keep only exact identities used in this session. The live view
  // still has to show both the item and its value.
  const used=new Map();
  // Classifying and confirming can examine the same find several
  // times. Count it once in this survey, with its latest verdict.
  const finds=new Map();
  function measure(guid,value,above) {
    if (!number(guid) || !finds.has(guid) && finds.size>=64) return;
    const check={value:number(value)?value:0,above};
    finds.set(guid,check);
    return check;
  }
  function screening() {
    if (!finds.size) return;
    const totals={seen:finds.size,priced:0,highest:0,above:0,eligible:0,light:0,chosen:0};
    for (const r of finds.values()) {
      if (r.value>0) totals.priced++;
      totals.highest=Math.max(totals.highest,r.value);
      if (r.above) totals.above++;
      if (r.eligible) totals.eligible++;
      if (r.light) totals.light++;
      if (r.chosen) totals.chosen++;
      if (r.capacity) totals.capacity=(totals.capacity || 0)+1;
      if (r.diversified) totals.diversified=(totals.diversified || 0)+1;
    }
    finds.clear();
    return totals;
  }
  let policy={...preference,used,measure};
  const owner=()=>host.GetPlayerId?.();
  function close(reason) {
    pending=undefined;
    c.emit("loss-review",{reason});
  }
  function died(items,known,busy=false,wall=Date.now()) {
    if (pending) close("interrupted");
    const a=earlier,b=last;
    earlier=last=undefined;
    if (!a || !b || items!==b.items || !number(b.owner) || a.owner!==b.owner || b.owner!==owner() ||
        !Number.isFinite(wall) || !(wall>=b.wall && wall-b.wall<=3000 && b.wall>a.wall &&
        b.wall-a.wall<=2000) || busy || changing(m.pending) || a.busy || b.busy) return close("uncertain");
    const prior=index(a.items),before=index(items);
    if (!prior || !before) return close("inventory");
    const saved=portableReserve(items,known,policy);
    const rows=[];
    for (const i of items) {
      if (!same(prior.get(i.guid),i)) continue;
      const r=known.get(i.guid),previous=a.counts?.get(i.guid),current=b.counts?.get(i.guid);
      const multiuse=!!(previous || current || r?.charges);
      if (!evidence(i,r,multiuse) || multiuse && (previous!==r.charges || current!==r.charges)) continue;
      rows.push({guid:i.guid,value:i.value,worn:!!i.equipMask,saved:saved.has(i.guid),multiuse});
    }
    if (rows.length<2) return close("unmeasured");
    pending={wall,owner:b.owner,before,rows,at:c.now};
  }
  function arrived(cell) {
    earlier=last=undefined;
    if (!pending) return;
    if (!number(cell) || pending.landed) return close("transfer");
    pending.landed=true;
  }
  function compare(items,wall,busy) {
    const p=pending;
    if (owner()!==p.owner || busy || changing(m.pending) ||
        !(wall>=p.wall && wall-p.wall<=90000 && c.now>=p.at && c.now-p.at<=20000))
      return close("uncertain");
    if (!p.landed || m.recoveringSince!=null) return;
    const seen=index(items);
    if (!seen || seen.size<2 || seen.size*2<p.before.size) {
      delete p.stable;
      return;
    }
    // A new inventory identity could be a split, replacement, trade
    // or delayed container. Never infer a loss through that ambiguity.
    for (const i of items) {
      const b=p.before.get(i.guid);
      if (!b || i.wcid!==b.wcid || i.itemType!==b.itemType) return close("changed");
    }
    const missing=new Set();
    for (const r of p.rows) {
      const i=p.before.get(r.guid),q=seen.get(r.guid);
      if (q) {
        if (!same(i,q)) return close("changed");
      } else {
        if (i.containerId && i.containerId!==p.owner && !seen.has(i.containerId))
          return close("container");
        missing.add(i.guid);
      }
    }
    if (missing.size*2>p.rows.length) return close("partial");
    const v=p.stable;
    if (!v || v.size!==seen.size || missing.size!==v.gone.size || [...missing].some(id=>!v.gone.has(id)) ||
        c.now-v.last>2000 || c.now<=v.last) {
      p.stable={at:c.now,last:c.now,count:1,size:seen.size,gone:missing};
      return;
    }
    v.last=c.now;
    if (++v.count<3 || c.now-v.at<2500) return;
    // A surviving charged item could have other protections. Learn
    // only from a complete disappearance, never from a charge spent.
    const peers=p.rows.filter(r=>!r.multiuse || missing.has(r.guid));
    const row=observeLoss(peers,missing,c.now);
    if (!row) return close("no comparison");
    const multiuse=peers.filter(r=>r.multiuse).length;
    m.lossStudy=[...(Array.isArray(m.lossStudy)?m.lossStudy:[]).slice(1-horizon),row];
    preference=reservePreference(m.lossStudy);
    policy={...preference,used,measure};
    c.emit("loss-review",{reason:"observed",lost:row.lost,worn:row.gear,valuables:row.reserved,
      ...(multiuse && {multiuse}),
      ...(row.margin!=null && {gapBps:row.margin}),samples:preference.samples,
      comparisons:preference.comparisons,marginBps:preference.margin,target:preference.limit});
    pending=undefined;
  }
  function view(items,wall=Date.now(),busy=false,continuous=true,known) {
    if (pending) compare(items,wall,busy);
    // Reuse the two regular inventory readings. No extra inspection
    // and no change to the policy for collecting or selling devices.
    let counts;
    if (Array.isArray(items) && items.length<=512) for (const i of items) {
      if (i && !i.equipMask && known) {
        const r=known.get(i.guid);
        if (r?.charges>1 && evidence(i,r,true)) (counts ??= new Map()).set(i.guid,r.charges);
      }
      if (!i?.equipMask || !number(i.wcid) || !number(i.guid) || used.get(i.guid)===i.wcid) continue;
      if (used.size>=32) used.delete(used.keys().next().value);
      used.set(i.guid,i.wcid);
    }
    earlier=continuous ? last : undefined;
    last={items,wall,owner:owner(),busy:!!(busy || changing(m.pending)),counts};
  }
  return {died,arrived,view,screening,preference:()=>preference,policy:()=>policy};
}
