// Only the autonomous Heavy build uses this list. A sale starts with
// the current inventory, a witnessed pickup and a fresh vendor profile.
// Money, components, consumables, packs, quest trophies and two casters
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
const shields=new Map([[44,"Buckler"],[91,"Kite Shield"],[92,"Large Kite Shield"],
  [93,"Round Shield"],[94,"Large Round Shield"],[95,"Tower Shield"]]);
const shield=i=>i.itemType===2 && i.validLocations===0x200000 && i.name && shields.get(i.wcid)===i.name;
// Ordinary low-tier cuts and one-handed loot from ACE Factories/Tables/Wcids.
// Match the world template's skill to the live appraisal. Only the
// trained Heavy subset also goes through the spare comparison below.
const armor=new Set([35,37,38,40,41,42,43,45,46,48,51,52,53,54,55,57,58,59,61,62,63,64,66,67,68,69,
  71,72,73,75,76,77,78,80,82,83,84,85,87,88,89,90,96,98,99,101,103,104,105,106,107,108,110,111,112,
  113,114,115,116,413,414,415,416,550,552,554,723,793,7897,25636,25637,25638,25639,25640,25641,25642,
  25643,25644,25645,25646,25647,25648,25649,25650,25651,25652,25661,28621]);
const hand={
  44:new Set([331,344,351,353,354,3751,3822,3824,3835,3883,4190,4192,4195,4196,4197,7772,22162,
  22163,30580,30581,30582,30584,30587,30591,30601,31763,31764,31788,31790,45109]),
  45:new Set([303,309,314,324,325,326,328,336,340,348,350,359,362,3754,3755,3756,3757,3766,3767,
  3768,3769,3778,3779,3780,3781,3810,3811,3812,3813,3814,3815,3816,3817,3818,3819,3820,3821,3826,
  3827,3828,3829,3842,3843,3844,3845,3853,3854,3855,3856,3873,3874,3875,3876,3877,3878,3879,3880,
  3905,3906,3907,3908,3913,3914,3915,3916,7768,7787,7788,7789,7790,22164,22165,22166,22167,22168,
  30561,30562,30563,30564,30565,30571,30572,30573,30574,30575,30611,30612,30613,30614,30615,31758,
  31759,31760,31761,31762,45099,45100,45101,45102,45103]),
  46:new Set([308,313,321,329,339,342,345,352,356,357,361,3762,3763,3764,3765,3774,3775,3776,3777,
  3802,3803,3804,3805,3830,3831,3832,3833,3849,3850,3851,3852,3857,3858,3859,3860,3869,3870,3871,
  3872,3885,3886,3887,3888,3897,3898,3899,3900,3901,3902,3903,3904,3909,3910,3911,3912,6853,7771,
  7795,7796,7797,7798,22154,22155,22156,22157,22158,30556,30557,30558,30559,30560,30566,30567,
  30568,30569,30570,30596,30597,30598,30599,30600,30606,30607,30608,30609,30610,31773,31774,31775,
  31776,31777,31783,31784,31785,31786,31787,31793,31794,31795,31796,31797,45104,45105,45106,45107,
  45118,45119,45120,45121,45122]),
};

// ACE slot 0x2000000, Two Handed Combat. Each ordinary template has
// four elemental variants in the same order in the world database.
const twoHanded=new Map();
for (const [base,name] of [[40618,"Spadone"],[40623,"Quadrelle"],[40635,"Tetsubo"],[40760,"Nodachi"],[40818,"Corsesca"],
  [41036,"Assagai"],[41041,"Magari Yari"],[41046,"Pike"],[41052,"Greataxe"],[41057,"Great Star Mace"],
  [41062,"Khanda-handled Mace"],[41067,"Shashqa"]])
  ["","Acid ","Lightning ","Flaming ","Frost "].forEach((prefix,k)=>twoHanded.set(base+k,prefix+name));
const twoHand=i=>i.itemType===1 && i.validLocations===0x2000000 &&
  twoHanded.has(i.wcid) && twoHanded.get(i.wcid)===i.name;

export function townGuide(spells) {
  const scrolls={},effects={},weaponEffects={},wearable={},enchantment={};
  for(const [id,s] of Object.entries(spells)) {
    // Wearable spells need their own check. Ordinary scroll tiers also
    // occur on rings, necklaces and the clothing under a suit of armor.
    const buff=s.name?.match(/^(.+) Self (?:I|II|III|IV|V|VI|VII|VIII)$/)?.[1];
    if ([2,4].includes(s.school) && s.level>0 &&
        /^(?:(?:Blade|Bludgeoning|Piercing|Fire|Cold|Acid|Lightning) Protection|Armor|Regeneration|Rejuvenation|Mana Renewal|Invulnerability|Magic Resistance|Missile Defense|Strength|Endurance|Quickness|Coordination|Focus|Willpower|Arcane Enlightenment|(?:Healing|Heavy Weapon|Mana Conversion|Item Enchantment|Shield) Mastery)$/.test(buff))
      wearable[id]={family:buff,tier:s.level};
    if (s.school===3 && s.level>0 &&
        /^(?:Impenetrability|(?:Blade|Bludgeon|Piercing|Flame|Frost|Acid|Lightning) Bane|Aura of (?:Heart Seeker|Defender|Blood Drinker|Swift Killer) Self) [IV]+$/.test(s.name))
      enchantment[id]=true;
    // An untrained Frost Spear carried Defender V. Keep a very narrow
    // extension for ordinary weapon auras, separate from scroll offers.
    if (+id>0 && +id<2500 && s.school===3 && s.level===5 &&
        /^Aura of (?:Heart Seeker|Defender|Blood Drinker|Swift Killer) Self V$/.test(s.name))
      weaponEffects[id]=true;
    // Exclude cantrips, special spells and unknown effects. Keep all
    // Item and Life scrolls, including travel and recovery spells.
    if (!(s.level>=1 && s.level<=4 && / (?:I|II|III|IV)$/.test(s.name))) continue;
    if (+id>0 && +id<2500) effects[id]=true;
    const skill=({1:34,4:31,5:43})[s.school];
    if (skill) scrolls["Scroll of "+s.name.replace(/ I$/,"")]=skill;
  }
  return {effects,scrolls,weaponEffects,wearable,enchantment};
}

export function tradeAppraisal(i) {
  return twoHand(i) || i.itemType===8 && jewelry.get(i.wcid)===i.name ||
    i.itemType===256 && missile.get(i.wcid)===i.name;
}

function identified(host,i) {
  const a=host.TryGetObjectAppraisal?.(i.guid);
  if (a?.identifySuccess && a.guid===i.guid && Array.isArray(a.spellBook)) return a;
}
const implementsById=new Map([[2366,"Orb"],[2472,"Wand"],[2547,"Staff"],[2548,"Sceptre"]]);
// Require an identified pair of usable alternatives even after selling
// every other proposed copy. Zero conversion can be absent in ACE's
// appraisal. Defense is always required for a comparison.
function casterSurplus(host,items) {
  const rows=new Map(),sale=new Set();
  if (!host.TryGetObjectDoubleProperty) return sale;
  for (const i of items) {
    if (!i.guid || i.itemType!==32768 || i.equipMask || i.validLocations!==0x1000000 ||
        implementsById.get(i.wcid)!==i.name || !i.name) continue;
    const a=identified(host,i);
    if (!a || [158,270,273,276,188,257,259].some(k=>host.TryGetObjectIntProperty(i.guid,k))) continue;
    const defense=host.TryGetObjectDoubleProperty(i.guid,29);
    const conversion=host.TryGetObjectDoubleProperty(i.guid,144) ?? 0;
    if (defense>0 && conversion>=0 && Number.isFinite(defense+conversion))
      rows.set(i.guid,{defense,conversion,plain:!a.spellBook.length});
  }
  for (const [id,a] of rows) {
    if (!a.plain) continue;
    let n=0;
    for (const [key,b] of rows)
      if (b.defense>=a.defense && b.conversion>=a.conversion &&
          (b.defense>a.defense || b.conversion>a.conversion || key<id)) n++;
    if (n>=2) sale.add(id);
  }
  return sale;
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
  const casters=casterSurplus(host,items);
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
    // Keep a wearable fallback for each vulnerable area. Rebuild the
    // reservation from the current loadout after every swap and loss.
    if (m.armor?.keep?.[i.guid]===i.wcid || m.level>=34 && [2,4].includes(i.itemType) &&
        (!m.armor || m.armor.check || m.armor.examining)) continue;
    if ([17,171,179,265].some(k=>prop(i,k)>0) || host.TryGetObjectBoolProperty?.(i.guid,108)) continue;
    const id=i.wcid;
    if (i.itemType===32768 && casters.has(i.guid)) offer(i);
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
    if (!a || a.spellBook.length>3) continue;
    if ((i.itemType===8 || i.itemType===4 && !prop(i,28)) &&
        a.spellBook.some(spell=>guide.wearable?.[spell])) continue;
    const skill=a.weaponProfile?.weapon_skill;
    const untrained=i.itemType===1 && [41,45,46].includes(skill) && stats.skills[skill]?.training===1;
    if (!a.spellBook.every(id=>guide.effects[id]===true ||
        untrained && guide.weaponEffects?.[id]===true)) continue;
    if (i.itemType===256 && i.validLocations===0x400000 && missile.get(id)===i.name &&
        (!i.weaponSkill || i.weaponSkill===47)) offer(i);
    if (i.itemType===8 && jewelry.get(id)===i.name) offer(i);
    if (shield(i) && !a.spellBook.length) {
      // A lighter shield can save stamina even at lower AL. Only sell a
      // plain drop if the worn shield or a usable spare covers both costs.
      const al=prop(i,28), weight=prop(i,5);
      if (al>0 && weight>0 && items.some(p=>{
        if (p.guid===i.guid || !shield(p) || !identified(host,p)) return false;
        const worn=p.equipMask===0x200000;
        if (!worn && (p.equipMask || [158,270,273,276].some(k=>prop(p,k)))) return false;
        const other=prop(p,28), burden=prop(p,5);
        return other>=al && burden>0 && burden<=weight &&
          (worn || other>al || burden<weight || p.guid<i.guid);
      })) offer(i);
    }
    if (twoHand(i) && stats.skills[41]?.training===1 && a.weaponProfile?.weapon_skill===41 &&
        (!i.weaponSkill || i.weaponSkill===41)) offer(i);
    if (i.itemType===1 && i.validLocations===0x100000 && hand[skill]?.has(id) &&
        (!i.weaponSkill || i.weaponSkill===skill) && spareWeapon(a,old,stats)) {
      if (skill===44) offer(i,"heavy",1,a.weaponProfile.damage);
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
