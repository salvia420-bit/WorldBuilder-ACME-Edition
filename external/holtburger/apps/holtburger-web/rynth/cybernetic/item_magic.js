// Train against the character sheet, then use Rynth's actual Item
// Enchantment thresholds. Knowledge of a family never grants a spell.
import { SCHOOL, SCHOOL_SKILL, TIER_DEFAULTS, tierForSkill } from "../skill_cap.js";
import { AURA_BUFFS } from "../buff_families.js";
import { basicFormula } from "./life_magic.js";

const itemSkill=SCHOOL_SKILL[SCHOOL.Item];
const families=["Blood Drinker","Defender","Heart Seeker","Swift Killer"];
const numerals=["","I","II","III","IV","V","VI","VII","VIII"];
export const foci=15269, taper=20631;
export const scarabs=[0,691,689,686,688,687,690,8897,37155];
// ACE SpellFormula.GetFociFormula uses scarab power. Diamond is a
// special component, regular VII and VIII use Platinum and Mana.
export const taperCount=[0,1,2,3,3,4,4,4,4];
// Portal ties have a higher difficulty than the scarab in their
// formula suggests. Both ties use Copper (3), with power 150.
export const travelSpells={
  tie:[2644,"Lifestone Tie",100],recall:[1635,"Lifestone Recall",100],
  lastRecall:[2645,"Portal Recall",100],
  primaryTie:[47,"Primary Portal Tie",150],primaryRecall:[48,"Primary Portal Recall",100],
  secondaryTie:[2646,"Secondary Portal Tie",150],secondaryRecall:[2647,"Secondary Portal Recall",100]
};
const amount=(items,wcid)=>items.reduce((n,p)=>n+(p.wcid===wcid ? p.stackSize ?? 1 : 0),0);

export function itemMagicGuide(claims,ladders,dat) {
  const find=(name,property)=>claims.filter(p=>p.name===name && p.property===property && p.refs?.length);
  const costs=find("Item Enchantment","train_cost").filter(p=>p.kind==="skill");
  const formula=find("Item Enchantment","formula").find(p=>p.value==="(Focus + Self) / 4");
  const focus=find("Foci of Artifice","school").find(p=>/^Item magic\b/i.test(p.value));
  if (!costs.length || costs.some(p=>!/^8(?: skill credits)?$/.test(p.value)) || !formula || !focus) return;
  const refs=[...costs,formula,focus];
  const auras=[];
  for(const family of families) {
    const name="Aura of "+family;
    const target=find(name+" I","target").find(p=>p.kind==="spell" && p.value==="self weapon aura");
    const category=AURA_BUFFS.find(([n])=>n===name+" Self")?.[1];
    if (!target || !category) continue;
    const spells=Object.entries(ladders).filter(([,a])=>a[0]===category && a[2]===15)
      .map(([id,[,tier,,power]])=>{
        const costs=find(name+" "+numerals[tier],"mana_cost").filter(p=>p.kind==="spell");
        const spell=dat?.spells[id];
        const components=spell?.components?.map(k=>dat.components[k.slice(5)]).filter(p=>p?.name.endsWith(" Scarab"));
        // Named VII and VIII spells can be labelled "1" in the
        // catalog. Use the Rynth ladder and verify the DAT component.
        const ok=!dat || spell?.school===SCHOOL.Item && components?.length===1 &&
          components[0].wcid===scarabs[tier] && Number.isInteger(spell.mana);
        const mana=+(spell?.mana ?? costs[0]?.value);
        const formula=ok && tier===1 && basicFormula(dat,+id);
        return {id:+id,tier,power,mana:ok && mana>0 && costs.every(p=>+p.value===mana) ? mana : undefined,
          ...(formula && {formula})};
      }).sort((a,b)=>a.tier-b.tier);
    if (!spells.length) continue;
    auras.push({family,category,spells});
    refs.push(target,...find(name+" I","effect"),...find(name+" I","mana_cost"));
  }
  if (!auras.length) return;
  const travel={};
  for (const [key,[id,name,power]] of Object.entries(travelSpells)) {
    const ids=find(name,"client_spell_id").filter(p=>p.kind==="spell");
    // The structured ACC extract omits the secondary spell IDs. Join
    // the documented effect to the exact DAT name and type instead.
    const evidence=ids.length ? ids : find(name,"effect").filter(p=>p.kind==="spell" &&
      (key==="secondaryTie" ? /links .*targeted portal/i.test(p.value) :
        key==="secondaryRecall" && /destination .*Secondary Portal Tie/i.test(p.value)));
    const spell=dat?.spells[id];
    if (evidence.length && (ids.length || dat) && ids.every(p=>+p.value===id) &&
        find(name,"power").every(p=>+p.value===power) &&
        (!dat || spell?.name===name && spell.school===SCHOOL.Item && spell.mana===50 &&
          spell.components?.some(k=>dat.components[k.slice(5)]?.wcid===scarabs[3]))) {
      travel[key]=id;
      refs.push(...evidence);
    }
  }
  return {cost:8,skill:itemSkill,auras,travel,refs:[...new Set(refs.flatMap(p=>p.refs))]};
}

export function itemSheet(c,items) {
  const {bot:{host:h},stats}=c, guide=c.research?.itemMagic;
  const row=stats?.skills?.[itemSkill];
  if (guide?.skill!==itemSkill || guide.cost!==8 || !row || !Array.isArray(items) || !items.length) return;
  const known=new Set(h.TryGetKnownSpells?.() || []);
  const tier=row.training>=2 && Number.isFinite(row.current) && row.current>=TIER_DEFAULTS[0] ?
    tierForSkill(row) : 0;
  const auras=guide.auras.map(({family,category,spells})=>{
    const book=spells.filter(s=>known.has(s.id));
    return {family,category,highest:book.at(-1)?.tier,spell:book.filter(s=>s.tier<=tier).at(-1),
      book:book.map(p=>p.id)};
  });
  const has=name=>!!guide.travel?.[name] && known.has(guide.travel[name]);
  return {credits:h.TryGetSkillCredits?.(),creditSource:h.skillCreditSource,training:row.training,current:row.current,base:row.base,
    ranks:row.ranks,tier,auras,...Object.fromEntries(Object.keys(travelSpells).map(k=>[k,has(k)])),
    mana:stats.vitals?.[5]?.current,
    caster:items.some(i=>!!((i.validLocations || i.equipMask) & 0x1000000)),
    focus:items.some(p=>p.wcid===foci && !p.containerId),tapers:amount(items,taper),
    lead:amount(items,691),iron:amount(items,689),copper:amount(items,686)};
}

// ACE permits studying earlier than Rynth recommends casting. A proven
// caster close to the next travel tier can learn it during this town
// visit. Keep the combat and travel caps on the actual character sheet.
export function studyTier(c) {
  const {magic:s,memory:m,life,now}=c;
  return s?.focus && s.tier>=2 && s.tier<4 && s.current>=TIER_DEFAULTS[s.tier]-35 &&
    Math.max(s.current,s.base || 0)>=TIER_DEFAULTS[s.tier]-20 &&
    m.auraAt!=null && m.auraAt<=now && life?.conversion?.training>=2 &&
    life.conversion.current>=40 && c.kitUses>=6 && c.stats?.vitals?.[5]?.max>=50
    ? s.tier+1 : s?.tier;
}

// At Power + 20 ACE's spell check is about 80%. Use a lower threshold
// for quiet preparations with Mana Conversion, leaving combat caps and
// the normal skill target for training alone.
export function preparationTier(c) {
  const {magic:s,life}=c;
  return s?.training>=2 && life?.conversion?.current>=50 &&
    s.current>=TIER_DEFAULTS[s.tier]-15 ? studyTier(c) : s?.tier;
}

export function itemTraining(c,sheet) {
  const {memory:m,stats,bot:{host:h}}=c, guide=c.research?.itemMagic;
  if (!sheet || c.variant!=="adaptive" || !m.quests.earlyExit || stats.level<10 || m.assignment ||
      m.withdrawing || m.fatigue || m.pending || m.recoveringSince!=null || c.bot.combat.locked ||
      !sheet.caster || !Number.isInteger(sheet.credits) || sheet.training!==1 ||
      guide?.skill!==itemSkill || guide.cost!==8 || sheet.credits<guide.cost ||
      m.cooldown["train:"+itemSkill]>c.now || typeof h.TrainSkill!=="function") return;
  return {kind:"train",key:"train:"+itemSkill,id:itemSkill,cost:guide.cost,beforeCredits:sheet.credits,
    before:sheet.training,refs:guide.refs};
}

export function magicRank(c) {
  const m=c.memory, row=c.stats.skills?.[itemSkill], sheet=c.magic;
  if (!sheet?.caster || !m.quests.earlyExit || !(row?.training>=2 && Number.isInteger(row.ranks)) ||
      m.withdrawing || m.fatigue) return;
  const affordable=r=>Number.isSafeInteger(r.nextCost) && r.nextCost>0 && r.nextCost<=c.stats.unspentXp;
  const mana=c.stats.vitals?.[5];
  const travelTier=sheet.primaryTie || sheet.secondaryTie ? 4 :
    sheet.tie || sheet.recall || sheet.lastRecall || sheet.primaryRecall || sheet.secondaryRecall ? 3 : 0;
  const travel=c.research.itemMagic.travel;
  const aim=sheet.focus && (sheet.tapers || studyTier(c)>sheet.tier) && m.auraAt!=null && m.auraAt<=c.now &&
    travel.tie && travel.recall && c.kitUses>=5 && c.stats.level>=7 ?
      (c.stats.level>=18 && travel.primaryTie && travel.primaryRecall ? 4 : c.stats.level>=12 ? 3:2) : 1;
  // A looted tier III scroll in a tier II book used to bypass both
  // attribute pricing and the pace limit until the spell was usable.
  // A proven caster can prepare the mana for a full-cost recall before
  // visiting the scrivener. Urgent health and burden ranks run first.
  const transit=aim>=3 && sheet.tier>=2 && c.kitUses>=6 && c.life?.conversion?.training>=2 &&
    c.health?.pressure<=.3 && c.health.deficit<3 && !c.health.vitae && !(c.health.load?.percent>100);
  const costs=sheet.auras.map(a=>a.spell?.mana || 0);
  const needed=Math.max(0,...costs,travelTier ? 50 : 0);
  // Field could afford two of four tier I casts after dying. Budget
  // the learned set at listed cost, up to the 50 mana of one recall.
  // Conversion savings are uncertain. Preserve the single-spell floor
  // and defer the extra ranks during health or supply recovery.
  const auraBudget=transit && row.current>=travelSpells.recall[2] ? 50 :
    sheet.focus && sheet.tapers>0 && m.auraAt!=null && m.auraAt<=c.now && c.kitUses>=6 &&
    c.life?.conversion?.training>=2 && c.health?.pressure<=.3 && c.health.deficit<3 && !c.health.vitae
    ? Math.min(50,costs.reduce((a,b)=>a+b,0)) : 0;
  if (needed && mana?.max>0 && mana.max<Math.max(needed+10,auraBudget) && Number.isInteger(mana.ranks) &&
      !(m.cooldown["vitals:5"]>c.now) && affordable(mana))
    return {group:"vitals",id:5,key:"vitals:5",before:mana.ranks,cost:mana.nextCost};
  if (m.cooldown["skills:"+itemSkill]>c.now || !Number.isSafeInteger(row.nextCost) ||
      row.nextCost<=0 || !(c.stats.unspentXp>0)) return;
  // Build a usable first tier. Further investment needs a real book
  // or a route to an actual scroll, with health and burden raised first.
  const learned=Math.max(1,...sheet.auras.map(a=>a.highest || 0),travelTier);
  // Reading only at the current tier used to make the next tier
  // unattainable. After a verified cast, start building toward II and
  // the tier III travel spells. Pace that investment alongside melee.
  const tier=Math.max(learned,aim);
  if (!(row.base<TIER_DEFAULTS[tier-1] && row.current<TIER_DEFAULTS[tier-1])) return;
  let order={group:"skills",id:itemSkill,key:"skills:"+itemSkill,before:row.ranks,cost:row.nextCost};
  if (aim>sheet.tier && sheet.tier>=1) {
    if (m.practiceAfter>c.now) return;
    // ACC's (Focus + Self) / 4 also helps Mana Conversion via the
    // same attributes. Compare the marginal cost of four points with
    // one direct skill rank. Reprice after each confirmed increase.
    // Modest vitae can hide an inexpensive Focus or Self rank for an
    // entire hunting trip. Compare those prices as the next tier nears.
    // The existing health reserve still has priority in affordable().
    const hp=c.stats.vitals[1],st=c.stats.vitals[3];
    const preparing=studyTier(c)>sheet.tier && c.kitUses>=20 && c.health?.pressure<.7 &&
      c.health.deficit<=5 && c.health.load?.percent<=95 &&
      (!c.health.vitae || c.health.vitae.multiplier>=Math.fround(.95)) &&
      hp?.max>0 && hp.current>=.85*hp.max && st?.max>0 && st.current>=.35*st.max;
    if (preparing || c.life?.conversion?.training>=2 && c.kitUses>=6 && c.health?.pressure<=.3 &&
        !c.health.vitae && c.health.deficit<3 && !(c.health.load?.percent>100)) {
      for (const id of [6,5]) {
        const a=c.stats.attributes?.[id], key="attributes:"+id;
        if (a?.base>0 && Number.isInteger(a.ranks) && a.ranks>=0 && Number.isSafeInteger(a.nextCost) &&
            a.nextCost>0 && 4*a.nextCost<row.nextCost && a.nextCost<order.cost && !(m.cooldown[key]>c.now))
          order={group:"attributes",id,key,before:a.ranks,cost:a.nextCost,practice:true};
      }
    }
    // Small individual awards never build a double balance while
    // cheaper ranks are available. A stocked caster preparing travel
    // can reserve one rank after earning three times its cost. Stop
    // saving on pressure, a health deficit or a pause in earnings.
    if (order.cost*2>c.stats.unspentXp) {
      if (!(m.lastXp-m.practiceXp>=(transit ? 3:8)*order.cost && c.health?.pressure<.3 &&
            c.health.deficit<3 && !c.health.vitae && c.now-m.metrics.lastXpMs<45000)) return;
      if (c.stats.unspentXp<order.cost) return {saving:true,cost:order.cost};
    }
  }
  if (order.cost<=c.stats.unspentXp) return order;
}
