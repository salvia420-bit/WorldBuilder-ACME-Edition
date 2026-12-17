// Only the autonomous Heavy build uses this list. A sale starts with
// the current inventory, a witnessed pickup and a fresh vendor profile.
// Money, components, consumables, packs, quest trophies and the caster
// stay out of the list. All item comparisons use the actual copy.
import {vendorAcceptability, vendorSaleCredit, VENDOR_ACCEPT} from "../../plugins/commerce_logic.js";

const gems=["Green Jade","Jet","Red Garnet","Tourmaline","White Jade","Yellow Garnet","Zircon",
  "Black Opal","Fire Opal","Imperial Topaz","Lavender Jade","Red Jade","Sunstone","White Sapphire",
  "Diamond","Emerald","Ruby","Sapphire","Agate","Azurite","Lapis Lazuli","Malachite","Smoky Quartz",
  "Tiger Eye","Turquoise","White Quartz","Aquamarine","Green Garnet","Opal","Peridot","Yellow Topaz",
  "Amber","Bloodstone","Carnelian","Citrine","Hematite","Moonstone","Onyx","Rose Quartz"];
const missile=new Map([[141,"Bowl"],[148,"Cup"],[149,"Ewer"],[150,"Flagon"],[154,"Goblet"],
  [161,"Mug"],[168,"Tankard"],[243,"Dinner Plate"],[254,"Stoup"],[306,"Longbow"],[307,"Shortbow"],
  [311,"Heavy Crossbow"],[312,"Light Crossbow"],[334,"Nayin"],[341,"Shouyumi"],[363,"Yumi"],
  [12463,"Atlatl"],[20640,"Royal Atlatl"],[30616,"Arbalest"],[30625,"War Bow"]]);
const jewelry=new Map([[294,"Amulet"],[295,"Bracelet"],[297,"Ring"],[621,"Heavy Bracelet"],
  [622,"Necklace"],[624,"Ring"],[41483,"Compass"],[41484,"Goggles"],[41486,"Puzzle Box"],
  [41487,"Mechanical Scarab"],[41488,"Top"]]);
const cloth=new Set([121,124,127,128,130,132,133,134,2587,2589,2590,2591,2592,2593,2594,2595,2596,2597,
  2598,2600,2601,2602,28606,28607,28609]);
const armor=new Set([42,44,45,46,55,59,63,67,68,80,84,85,89,92,93,96,101,108,112,115,413,414,415,554,7897,
  25637,25643,25646,25647,25648,25650,25651,25652,25661,28621]);
const hand=new Set([303,313,314,321,325,326,328,331,336,340,342,344,351,352,353,354,359,361,362,
  3751,3754,3815,3816,3821,3822,3824,3826,3830,3835,3852,3870,3872,3875,3883,3886,3887,3901,3905,
  4190,4192,4195,4196,4197,7772,7788,7790,7797,22162,22163,22164,22168,30556,30557,30561,30562,30566,
  30567,30580,30581,30582,30584,30587,30591,30596,30599,30601,30606,30615,31759,31763,31764,31785,
  31787,31788,31790,31794,45109]);

// ACE slot 0x2000000, Two Handed Combat. Each ordinary template has
// four elemental variants in the same order in the world database.
const twoHanded=new Map();
for (const [base,name] of [[40618,"Spadone"],[40623,"Quadrelle"],[40635,"Tetsubo"],[40818,"Corsesca"],
  [41036,"Assagai"],[41041,"Magari Yari"],[41046,"Pike"],[41052,"Greataxe"],[41057,"Great Star Mace"],
  [41062,"Khanda-handled Mace"],[41067,"Shashqa"]])
  ["","Acid ","Lightning ","Flaming ","Frost "].forEach((prefix,k)=>twoHanded.set(base+k,prefix+name));
const twoHand=i=>i.itemType===1 && i.validLocations===0x2000000 &&
  twoHanded.has(i.wcid) && twoHanded.get(i.wcid)===i.name;

export function townGuide(spells) {
  const scrolls={},effects={};
  for(const [id,s] of Object.entries(spells)) {
    // Exclude cantrips, special spells and unknown effects. Keep all
    // Item and Life scrolls, including travel and recovery spells.
    if (!(s.level>=1 && s.level<=4 && / (?:I|II|III|IV)$/.test(s.name))) continue;
    if (+id>0 && +id<2500) effects[id]=true;
    const skill=({1:34,4:31,5:43})[s.school];
    if (skill) scrolls["Scroll of "+s.name.replace(/ I$/,"")]=skill;
  }
  return {effects,scrolls};
}

export function tradeAppraisal(i) {
  return twoHand(i) || i.itemType===8 && jewelry.get(i.wcid)===i.name ||
    i.itemType===256 && missile.get(i.wcid)===i.name;
}

function identified(host,i) {
  const a=host.TryGetObjectAppraisal?.(i.guid);
  if (a?.identifySuccess && a.guid===i.guid && Array.isArray(a.spellBook)) return a;
}
function spareWeapon(a,held,stats) {
  const w=a.weaponProfile,skill=w?.weapon_skill;
  if (![44,45,46].includes(skill)) return false;
  if (skill!==44) return stats.skills[skill]?.training===1;
  // Retain any possible upgrade in damage, speed or accuracy, and
  // the strongest spare of the trained type.
  const roll=p=>p?.damage>0 && p.damage_variance>=0 && p.damage_variance<=1 ?
    p.damage*(1-p.damage_variance/2):undefined;
  return held?.weapon_skill===44 && roll(w)<=roll(held) && w.weapon_time>=held.weapon_time &&
    w.weapon_offense<=held.weapon_offense;
}

// A group reserve is selected before sorting by burden or sale price.
// Equipping a better item later cannot authorize a sale of a worn item.
export function townGoods(host,items,m,guide,eligible) {
  if (!guide || !m.meleeBuild || !m.quests?.earlyExit || m.level<10 || m.magicSwap ||
      m.headChange || m.restoreCharm || !host.TryGetObjectIntProperty) return;
  const stats=host.TryGetPlayerStats?.();
  const held=items.find(i=>i.itemType===1 && i.equipMask===0x100000);
  if (!held || stats?.skills?.[44]?.training!==3 || !(stats.skills[47]?.training<3) ||
      items.some(i=>i.equipMask&0x400000)) return;
  const old=identified(host,held)?.weaponProfile;
  const sale=[],groups=new Map();
  const prop=(i,k)=>host.TryGetObjectIntProperty(i.guid,k);
  function offer(i,group,keep=0,score=i.value) {
    if (!group) return sale.push(i);
    if (!groups.has(group)) groups.set(group,{keep,rows:[]});
    groups.get(group).rows.push({i,score});
  }
  for (const i of items) {
    if (!(i.guid && i.wcid && i.name && Number.isSafeInteger(i.value) && i.value>0 &&
          i.value<=10000 && !i.itemsCapacity && !i.containersCapacity &&
          ![m.magic?.caster,m.restoreCharm,m.pending?.item].includes(i.guid) && eligible(i))) continue;
    if ([17,171,179,265].some(k=>prop(i,k)>0) || host.TryGetObjectBoolProperty?.(i.guid,108)) continue;
    const id=i.wcid;
    if (i.itemType===2048 && !i.validLocations && gems[id-2395]===i.name.trim()) offer(i);
    if (i.itemType===524288 && (id===27331 && i.name==="Minor Mana Stone" ||
        id===2434 && i.name==="Lesser Mana Stone")) offer(i,"stones",3);
    if (i.itemType===16384 && (id===513 && i.name==="Plain Lockpick" ||
        id===545 && i.name==="Reliable Lockpick")) offer(i,"picks",2);
    if (i.itemType===8192 && !i.validLocations && i.value<=250 &&
        guide.scrolls[i.name] && stats.skills[guide.scrolls[i.name]]?.training===1) offer(i);
    if (i.itemType===128 && id>=48972 && id<=49552 && i.value===4000 &&
        /^(?:Acid|Lightning|Fire|Frost) .+ Essence \(50\)$/.test(i.name) &&
        stats.skills[54]?.training===1) offer(i);
    if (![1,2,4,8,256].includes(i.itemType)) continue;
    const a=identified(host,i);
    if (!a || a.spellBook.length>3 || !a.spellBook.every(id=>guide.effects[id]===true)) continue;
    if (i.itemType===256 && i.validLocations===0x400000 && missile.get(id)===i.name &&
        (!i.weaponSkill || i.weaponSkill===47)) offer(i);
    if (i.itemType===8 && jewelry.get(id)===i.name) offer(i);
    if (twoHand(i) && stats.skills[41]?.training===1 && a.weaponProfile?.weapon_skill===41 &&
        (!i.weaponSkill || i.weaponSkill===41)) offer(i);
    if (i.itemType===1 && i.validLocations===0x100000 && hand.has(id) &&
        (!i.weaponSkill || i.weaponSkill===a.weaponProfile?.weapon_skill) && spareWeapon(a,old,stats)) {
      if (a.weaponProfile.weapon_skill===44) offer(i,"heavy",1,a.weaponProfile.damage);
      else offer(i);
    }
    if ((i.itemType===2 && armor.has(id) || i.itemType===4 && cloth.has(id)) &&
        i.validLocations>0 && !(i.validLocations&~0x7fff)) {
      const al=prop(i,28);
      if (!(al>=0) || al==null && i.itemType!==4) continue;
      // A cuirass and a pair of sleeves can already cover a whole
      // shirt. Check armor level on every covered location before
      // giving up the best spare of this cut.
      let missing=i.validLocations;
      for (const p of items)
        if (p.equipMask&missing && prop(p,28)>=al) missing&=~p.equipMask;
      if (!al || !missing) offer(i);
      else offer(i,"armor:"+i.validLocations,1,al);
    }
  }
  for (const {keep,rows} of groups.values()) {
    rows.sort((a,b)=>b.score-a.score || a.i.guid-b.i.guid);
    for(const {i} of rows.slice(keep)) sale.push(i);
  }
  const weights=new Map(sale.map(i=>[i.guid,prop(i,5) || 0]));
  return sale.sort((a,b)=>weights.get(b.guid)-weights.get(a.guid) || b.value-a.value || a.guid-b.guid);
}

export function accepts(terms,i) {
  return Number.isInteger(terms?.buyAcceptCategories) && !!(terms.buyAcceptCategories&i.itemType) &&
    Number.isFinite(terms.buyMultiplier) && terms.buyMultiplier>0 &&
    vendorAcceptability(terms,i)===VENDOR_ACCEPT.OK && vendorSaleCredit(i,terms)>0;
}

// ACE property 74 on the local vendor templates. Names are leads for
// an initial visit only. A personal quote supersedes the template and
// checkout still requires the vendor's live profile for every item.
function likelyMask(p) {
  if (p.wcid===12308 && p.name==="Pawn Shopkeep") return 0x602cffaf;
  if (/\bshopkeep(?:er)?\b/i.test(p.name)) return 0x480467a7;
  if (/\b(?:gem seller|jewell?er)\b/i.test(p.name)) return 0x808;
  if (/\barchmage\b/i.test(p.name)) return 0xcb000;
  if (/\bblacksmith\b/i.test(p.name)) return 0x40040787;
  if (/\barmorer\b/i.test(p.name)) return 0x40040707;
  if (/\bhealer\b/i.test(p.name)) return 0x40080;
  return 0;
}

export function likelySales(p,site,goods,now) {
  const quote=site?.quote;
  const terms=quote?.at<=now && now-quote.at<21600000 && quote.terms;
  const known=Number.isInteger(terms?.buyAcceptCategories) && Number.isFinite(terms.buyMultiplier);
  const mask=known ? 0:likelyMask(p);
  const offered=goods.filter(i=>!(site?.refused?.[i.guid]>now) &&
    (known ? accepts(terms,i) : !!(mask&i.itemType)));
  return {n:offered.length,known};
}
