import { trinket } from "./fieldwork.js";
import { loadAfter } from "./stamina.js";

// ACC item-mana-mana-stones, single-use table. An empty Mana Stone
// consumes its target in ACE. Only handle these factory-filled charges,
// checking their exact current mana again at the point of use.
export const charges=[
  [9060,"Titan",9000,5000],[20179,"Superb",8000,2000],[4616,"Great",5500,1000],
  [4615,"High",2500,500],[4614,"Moderate",1500,350],[4613,"Small",650,175],[4612,"Tiny",350,100],
].map(([wcid,size,value,mana])=>({wcid,name:size+" Mana Charge",value,mana,type:524288}));

export const chargeType=i=>charges.find(r=>i.wcid===r.wcid && i.itemType===r.type && i.name===r.name);
const target=i=>i.guid && trinket(i) && i.equipMask===0x4000000 && i.validLocations===i.equipMask;

function depleted(c,items) {
  const m=c.memory,a=m.charm;
  if (m.quests.pathLoot && m.meleeBuild && a?.xpSpell && a.active===false && a.equipped &&
      a.difficulty===15 && a.lore>=15 && a.mana===0 && !m.magicSwap && !m.headChange &&
      !m.restoreCharm && !m.withdrawing && !m.fatigue && !(m.cooldown.charge>c.now) &&
      !c.bot.combat?.locked && c.bot.combat?.underAttack?.()===false) return items.find(target);
}

export function refillOffers(c,items,room,coins) {
  if (!(coins>=6350 && room?.main?.free>=3 && c.kitUses>=6 && c.magic?.focus && c.magic.tapers>0) ||
      c.memory.chargeAfter>c.now || !depleted(c,items) || items.some(chargeType) ||
      !(loadAfter(c,50)<=100)) return [];
  return charges.filter(r=>r.value<=coins-6000);
}

export function chargeOrder(c,items) {
  const charm=depleted(c,items),h=c.bot.host;
  if (!charm || !h.RequestId || !h.UseItemOnTarget || !h.TryGetObjectIntProperty ||
      h.TryGetObjectIntProperty(charm.guid,107)!==0 || h.TryGetObjectIntProperty(charm.guid,108)!==6000) return;
  for (const i of items) {
    const r=chargeType(i);
    if (!r || !i.guid || i.guid===charm.guid || i.equipMask || i.stackSize!==1) continue;
    const a=h.TryGetObjectAppraisal?.(i.guid);
    if (a?.identifySuccess && a.guid===i.guid && h.TryGetObjectIntProperty(i.guid,107)===r.mana &&
        h.TryGetObjectIntProperty(i.guid,5)===50)
      return {kind:"charge",key:"charge",item:i.guid,wcid:i.wcid,guid:charm.guid,mana:r.mana};
  }
}

export function sendCharge(c,p) {
  const h=c.bot.host, items=h.TryGetPlayerInventory?.();
  const now=items && chargeOrder(c,items);
  if (!now || now.item!==p.item || now.guid!==p.guid || now.wcid!==p.wcid || now.mana!==p.mana) return false;
  return h.UseItemOnTarget(p.item,p.guid);
}

export function charged(p,items,h) {
  return !!p.sent && !items.some(i=>i.guid===p.item) && items.some(i=>i.guid===p.guid && target(i)) &&
    h.TryGetObjectIntProperty?.(p.guid,107)>=p.mana;
}
