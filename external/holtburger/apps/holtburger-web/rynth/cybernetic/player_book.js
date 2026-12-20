import { inqTargetType } from "../../ui/ac_spell_target_type.js";
import { meets } from "./armor.js";
import { inspectItem } from "./player_policy.js";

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
  if (!row.lesson || row.protectedItem || row.flags==null || !meets(row.requirements,stats) ||
      blocked("study:"+row.lesson)) return "skip";
  const ids=h.TryGetKnownSpells();
  return Array.isArray(ids) && !ids.includes(row.lesson) ? "pickup":"skip";
}

// A written item alone says nothing about what using it would do. Require
// the appraised spell field and exclude protected or requested objects.
// Do not look up an unknown spell. Only a changed live spellbook can
// count as learning it, even when the object disappears.
export function lessonFromPack(h,items,known,stats,wanted,blocked) {
  if (!h.TryGetKnownSpells || h.has?.("GetKnownSpells")===false || !h.CanUseObject) return;
  for (const i of items) {
    if (i.itemType!==0x2000 || i.equipMask || !i.guid || !i.wcid || i.bonded || i.attuned) continue;
    const row=known.get(i.guid);
    if (!row?.lesson || row.wcid!==i.wcid || row.flags==null || row.protectedItem ||
        !meets(row.requirements,stats) || wanted(i) || blocked("study:"+row.lesson)) continue;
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
