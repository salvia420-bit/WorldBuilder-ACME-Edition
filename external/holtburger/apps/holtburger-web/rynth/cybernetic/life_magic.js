// Campaign recovery is a deliberate, single RynthVitals cast. Mana
// Conversion is a passive saving on successful rolls, never a mana source.
import { SKILL } from "../buff_families.js";
import { SCHOOL, SCHOOL_SKILL, TIER_DEFAULTS, tierForSkill } from "../skill_cap.js";
import { VITAL_LADDERS, parseVitalGainLine } from "../vitals.js";
import { castRefusalClass } from "../buff_loop.js";
import { portalSpaceActive } from "../portal_gate.js";
import { distance } from "./trail.js";
import { staminaFraction, supplyBusy } from "./provision.js";

const life=SCHOOL_SKILL[SCHOOL.Life], conversion=SKILL.ManaConversion, caster=0x1000000;
const recallConversion=80;
const schools={WarMagic:SCHOOL.War,LifeMagic:SCHOOL.Life,ItemEnchantment:SCHOOL.Item,
  CreatureEnchantment:SCHOOL.Creature,VoidMagic:SCHOOL.Void};
const lead=691, taper=20631;
const component=(wcid,name)=>({wcid,name,type:4096});
const basic=[component(lead,"Lead Scarab"),component(774,"Hyssop"),component(783,"Powdered Amber"),
  component(755,"Cinnabar"),component(751,"Willow Talisman")];
const prism=component(taper,"Prismatic Taper");
const focus={wcid:15270,name:"Foci of Verdancy",type:128};
// ACE weenie_properties_d_i_d (Spell 28) maps scroll 1785 to 1177.
// The two same-named tier I apprentices are 20217 and 30011.
const scroll={wcid:1785,name:"Scroll of Revitalize Self",type:8192,spell:1177,tier:1,life:true};
export const lifeStock=[scroll,focus,...basic,prism];
const matches=(i,r)=>i.wcid===r.wcid && i.name===r.name && i.itemType===r.type &&
  !i.equipMask && Number.isInteger(i.stackSize) && i.stackSize>0;
const amount=(items,r)=>items.reduce((n,i)=>n+(matches(i,r) ? i.stackSize:0),0);

// ACE.DatLoader SpellTable.RandomizeVersion1 only changes taper slots.
// In a five-part formula there are none. Never guess another version's
// components or ask the pilot for account data.
export function basicFormula(dat,id) {
  const a=dat?.attrs?.[id], s=dat?.spells?.[id];
  if (a?.formulaVersion!==1 || !Array.isArray(a.formula) || a.formula.length!==5 ||
      a.formula[0]!==1 || !s?.school || schools[a.school]!==s.school ||
      !Array.isArray(s.components) || s.components.length!==5) return;
  const rows=[];
  for (const [k,key] of a.formula.entries()) {
    const p=dat.components?.[key];
    if (!Number.isInteger(key) || s.components[k]!=="Comp_"+key || p?.type!==k+1 ||
        !p.name || !Number.isInteger(p.wcid) || p.wcid<=0 || rows.some(r=>r.wcid===p.wcid)) return;
    rows.push(component(p.wcid,p.name));
  }
  if (rows[0].wcid===lead && rows[0].name==="Lead Scarab") return rows;
}

export function verifiedFormula(formula) {
  return Array.isArray(formula) && formula.length===5 &&
    formula[0]?.wcid===lead && new Set(formula.map(p=>p?.wcid)).size===5 &&
    formula.every(r=>r?.type===4096 && r.name && r.wcid>0);
}

export function formulaStocked(items,formula) {
  return Array.isArray(items) && verifiedFormula(formula) && formula.every(r=>amount(items,r)>0);
}

// The ACC skill and foci relations supply provenance. The structured
// world extract has no Revitalize rows. Cross-check its ACC formula
// (spell-words-formulas-20261104a-1147) with both DAT exports and Rynth.
export function lifeMagicGuide(claims,dat) {
  if (!Array.isArray(claims) || !Array.isArray(dat?.skills)) return;
  const cited=claims.filter(p=>Array.isArray(p.refs) && p.refs.length);
  const refs=new Set();
  function verify(name,id,cost,divisor) {
    const row=dat.skills.find(p=>p.skillIdInt===id), f=row?.formula;
    const proof=cited.filter(p=>p.kind==="skill" && p.name===name);
    const prices=proof.filter(p=>["train_cost","trained_cost","training_cost"].includes(p.property));
    const formula=proof.find(p=>p.property==="formula" && p.value==="(Focus + Self) / "+divisor);
    if (row?.name!==name || row.trainedCost!==cost || f?.divisor!==divisor ||
        f.attribute1Int!==5 || f.attribute2Int!==6 || f.attribute1Multiplier!==1 ||
        f.attribute2Multiplier!==1 || f.additiveBonus!==0 || !formula || !prices.length ||
        prices.some(p=>p.value!==String(cost) && p.value!==cost+" skill credits")) return;
    for (const p of [formula,...prices]) p.refs.forEach(r=>refs.add(r));
    return true;
  }
  const school=cited.find(p=>p.kind==="item" && p.name===focus.name &&
    p.property==="school" && /^Life Magic\b/i.test(p.value));
  const saving=cited.find(p=>p.kind==="skill" && p.name==="Mana Conversion" &&
    p.property==="effect" && /reduce.*(?:spell.*mana|mana.*spell)/i.test(p.value));
  if (!school || !saving || !verify("Life Magic",life,12,4) ||
      !verify("Mana Conversion",conversion,6,6)) return;
  for (const p of [school,saving]) p.refs.forEach(r=>refs.add(r));
  const formula=basicFormula(dat,scroll.spell);
  if (!formula?.every((r,i)=>r.name===basic[i].name && r.wcid===basic[i].wcid) ||
      VITAL_LADDERS.revitalize[0]!==scroll.spell || dat.components[188]?.wcid!==taper) return;
  const spells=[];
  for (const [k,id] of VITAL_LADDERS.revitalize.entries()) {
    const s=dat.spells[id], a=dat.attrs[id], parts=a?.formula;
    const [category,tier,,power]=dat.ladders?.[id] ?? [];
    const gain=/^Restores (\d+)-(\d+) points of the caster's Stamina\.$/.exec(s?.desc);
    const scarab=dat.components[parts?.[0]];
    // Named VII and VIII are labelled level 1 in the catalog. The
    // ladder and scarab give the real tier. Power is the ACE skill roll.
    if (category!==81 || tier!==k+1 || power!==[1,50,100,150,200,250,300,400][k] ||
        s?.school!==SCHOOL.Life || a?.school!=="LifeMagic" || (a.bitfield&12)!==12 ||
        !Array.isArray(parts) || parts.length!==s.components?.length ||
        !parts.every((n,i)=>s.components[i]==="Comp_"+n) ||
        !gain || !(+gain[2]>=+gain[1] && +gain[1]>0) || !(s.mana>0 && Number.isInteger(s.mana)) ||
        scarab?.type!==1 || parts[0]!==[1,2,3,4,5,6,112,193][k] ||
        !parts.slice(1).every(n=>dat.components[n]?.type>1 && n!==111)) continue;
    spells.push({id,name:s.name,tier,power,mana:s.mana,min:+gain[1],max:+gain[2],
      scarab:component(scarab.wcid,scarab.name),tapers:[1,2,3,3,4,4,4,4][k]});
  }
  const first=spells[0];
  if (first?.id!==1177 || first.name!=="Revitalize Self I" || first.mana!==15 ||
      first.min!==15 || first.max!==35) return;
  // Marginal sheet prices may be smaller after natural proficiency
  // gains. Keep the DAT ceilings for only the ranks this policy buys.
  const costs={};
  if (dat.xp) for (const [key,n] of [["trainedSkills",recallConversion],
      ["specializedSkills",recallConversion],["vitals",65]]) {
    const table=dat.xp[key]?.slice(0,n+1);
    if (!Array.isArray(table) || table.length!==n+1 || table[0]!==0 ||
        !table.every((x,i)=>Number.isSafeInteger(x) && (!i || x>table[i-1]))) return;
    costs[key]=table.slice(1).map((x,i)=>x-table[i]);
  }
  return {skill:life,cost:12,conversion:{skill:conversion,cost:6},spells,formula,
    refs:[...refs],...(dat.xp && {costs})};
}

const trained=row=>row?.training===2 || row?.training===3;
const recent=(now,at)=>Number.isFinite(at) && at>=0 && now>=at && now-at<=3600000;
const implement=i=>i.guid>0 && i.itemType===32768 && (i.equipMask===caster ||
  !i.equipMask && i.validLocations===caster);
const scrollItem=items=>items.find(i=>matches(i,scroll) && i.guid && i.stackSize===1);
const liveGuide=g=>g?.skill===life && g.cost===12 && g.conversion?.skill===conversion &&
  g.conversion.cost===6 && g.spells?.[0]?.id===1177 && g.refs?.length;
export const activeLink=c=>!!(c.memory.magicLink && c.magic?.recall ||
  c.memory.portalLinks?.last && c.magic?.lastRecall ||
  c.memory.portalLinks?.primary && c.magic?.primaryRecall ||
  c.memory.portalLinks?.secondary && c.magic?.secondaryRecall);
const established=c=>Number.isFinite(c.memory.auraAt) && c.memory.auraAt>=0 && c.memory.auraAt<=c.now;

// These four client ids have a known tier I scroll in magic_shop.js.
// Conversion can be trained while the pilot is still acquiring its
// first scroll. An observed aura is required for further Life spending.
function itemPath(c) {
  const g=c.research?.itemMagic;
  return g?.skill===SKILL.ItemEnchantment && g.cost===8 && g.auras?.some(a=>a.spells.some(p=>
    p.tier===1 && p.power===1 && p.mana===10 && [35,1599,1587,49].includes(p.id) &&
    (c.magic?.focus || verifiedFormula(p.formula))));
}

function components(sheet,guide,spell,items,reserve=false) {
  if (!sheet.focus) return spell.tier===1 && formulaStocked(items,guide.formula);
  return amount(items,spell.scarab)>=(reserve && spell.scarab.wcid===686 ? 2:1) &&
    amount(items,prism)>=spell.tapers+(reserve ? 3:0);
}

export function lifeSheet(c,items) {
  const {stats,magic:item,memory:m,bot:{host:h},now}=c, g=c.research?.lifeMagic;
  const row=stats?.skills?.[life] || {}, mc=stats?.skills?.[conversion], mana=stats?.vitals?.[5];
  if (!liveGuide(g) || !mc || !Array.isArray(items) || !items.length) return;
  const book=h.TryGetKnownSpells?.();
  if (!Array.isArray(book)) return;
  const demand=m.staminaDemand;
  const need=!!(demand?.n>=2 && demand.level>0 && demand.level<=stats.level && recent(now,demand.at));
  const sheet={credits:h.TryGetSkillCredits?.(),training:row.training,base:row.base,current:row.current,
    ranks:row.ranks,conversion:{training:mc.training,base:mc.base,current:mc.current,ranks:mc.ranks},
    tier:trained(row) && Number.isFinite(row.current) && row.current>=TIER_DEFAULTS[0] ? tierForSkill(row):0,
    caster:items.some(implement),mana:mana?.current,maxMana:mana?.max,need,
    focus:items.some(i=>i.wcid===focus.wcid && !i.containerId),scroll:!!scrollItem(items),
    known:book.includes(scroll.spell),book:g.spells.filter(p=>book.includes(p.id)).map(p=>p.id)};
  sheet.components=components(sheet,g,g.spells[0],items);
  sheet.conversion.useful=!!(sheet.caster && trained(item) && itemPath(c));
  if (!sheet.conversion.useful || !Number.isInteger(sheet.credits)) return sheet;
  if (mc.training===1) sheet.plan=sheet.credits>=g.conversion.cost ? "conversion":"reserve";
  else if (trained(mc) && established(c) && row.training===1 && need)
    sheet.plan=sheet.credits>=g.cost && mana?.max>=15 && (sheet.known || sheet.scroll) &&
      sheet.components ? "life":"reserve";
  return sheet;
}

function free(c,s) {
  const {memory:m,bot,stats}=c;
  return c.variant==="adaptive" && liveGuide(c.research?.lifeMagic) && s?.caster &&
    trained(c.magic) && trained(stats.skills?.[SKILL.ItemEnchantment]) && m.quests.earlyExit && stats.level>=10 &&
    !m.assignment && !m.withdrawing && !m.fatigue && !m.pending && m.recoveringSince==null &&
    !bot.combat.locked && bot.combat.underAttack?.()===false && !(m.danger?.until>c.now);
}

export function lifeTraining(c,s=c.life) {
  const {memory:m,bot:{host:h}}=c,g=c.research?.lifeMagic;
  if (!free(c,s) || typeof h.TrainSkill!=="function" || !Number.isSafeInteger(s.credits) ||
      !["conversion","life"].includes(s.plan) || s.credits!==h.TryGetSkillCredits?.()) return;
  const choice=s.plan==="life" && s.need && (s.known || s.scroll) && s.components &&
    established(c) && trained(c.stats.skills[conversion]) ? g :
    s.plan==="conversion" && s.conversion.useful && itemPath(c) ? g.conversion : null;
  if (!choice || c.stats.skills[choice.skill]?.training!==1 || s.credits<choice.cost) return;
  const key="train:"+choice.skill;
  if (m.cooldown[key]>c.now) return;
  // A purchase, hand-in or death may have changed the pack after the
  // initial observation. Recheck before spending the credits.
  if (h.TryGetPlayerInventory && lifeSheet(c,h.TryGetPlayerInventory())?.plan!==s.plan) return;
  return {kind:"train",key,id:choice.skill,cost:choice.cost,
    before:1,beforeCredits:s.credits,refs:g.refs};
}

export function lifeInventory(c,items) {
  const s=c.life, key="study:"+scroll.spell;
  if (!free(c,s) || !trained(s) || !trained(s.conversion) || !established(c) ||
      s.known || !s.scroll || c.memory.cooldown[key]>c.now ||
      c.bot.host.TryGetKnownSpells?.()?.includes(scroll.spell)!==false) return;
  const held=scrollItem(items);
  if (held) return {kind:"study",item:held.guid,key,wcid:scroll.wcid,spell:scroll.spell,name:scroll.name};
}

// Health, burden and the first usable Item tier take priority.
export function lifeRank(c) {
  const {life:s,stats,memory:m}=c;
  if (!free(c,s) || c.health?.vitae || c.health?.pressure>=.7 || c.health?.deficit>=3 ||
      !Number.isSafeInteger(stats.unspentXp) || !(stats.unspentXp>0) || m.creditAfter>c.now) return;
  function rank(group,id,target) {
    const r=stats[group]?.[id],key=group+":"+id;
    if (group==="skills" ? !trained(r) || !(r.base>=0 && r.current>=0 && r.base<target && r.current<target) :
        !(r?.max>0 && r.max<target)) return;
    const costs=c.research.lifeMagic.costs;
    const table=group==="vitals" ? "vitals":r.training===2 ? "trainedSkills":"specializedSkills";
    if (costs && !(r.nextCost<=costs[table]?.[r.ranks])) return;
    if (!(m.cooldown[key]>c.now) && Number.isInteger(r.ranks) && r.ranks>=0 && r.ranks<target &&
        Number.isSafeInteger(r.nextCost) && r.nextCost>0 && r.nextCost<=stats.unspentXp)
      return {group,id,key,before:r.ranks,cost:r.nextCost};
  }
  // ACE rolls against half and full PowerMod. Start at the floor of
  // 25. After a confirmed weapon cast, prepare for the 100 power
  // recall. Keep the full-cost mana check on every actual order.
  if (s.conversion.useful && c.magic.tier>=1) {
    const ready=established(c) && c.magic.tier>=2 && c.magic.focus && c.magic.tapers>=3 &&
      c.research.itemMagic.travel?.recall===1635 && c.kitUses>=6 && c.health?.pressure<=.3 &&
      c.health.deficit<=2 && !(c.health.load?.percent>100) && stats.vitals?.[5]?.max>=50;
    const target=ready ? c.magic.recall || c.magic.lastRecall || c.magic.primaryRecall || c.magic.secondaryRecall ?
      recallConversion : 50 : 25;
    const order=rank("skills",conversion,target);
    if (order) return order;
  }
  if (trained(s) && trained(s.conversion) && established(c) && (s.known || s.scroll) && s.components) {
    const order=rank("vitals",5,15+(activeLink(c) ? 50:0)) || rank("skills",life,TIER_DEFAULTS[0]);
    if (order) return order;
  }
}

// The caller prices these at the actual stall and protects kit funds.
// A conventional tier I kit can cost less than a hundred pyreals.
// Never divert a 25,000-pyreal Item focus budget to a Life focus.
export function lifeNeeds(c,items,room) {
  const s=c.life;
  if (!free(c,s) || !trained(s.conversion) || !established(c) || !s.need ||
      !(room?.main?.free>=2) || c.bot.host.TryGetBurden?.()>=140 ||
      !(trained(s) || s.training===1 && s.credits>=12 && s.maxMana>=15)) return [];
  const wanted=[];
  if (!s.known && !scrollItem(items)) wanted.push(scroll);
  const formula=s.focus ? [basic[0],prism] : basic;
  const parts=formula.map(r=>({...r,amount:2-amount(items,r)})).filter(r=>r.amount>0);
  if (room.main.free>=2+wanted.length+parts.filter(r=>r.amount===2).length) wanted.push(...parts);
  return wanted;
}

function clear(c,pose,live) {
  const {memory:m,bot,stats}=c, h=bot.host, hp=stats.vitals?.[1];
  return c.variant==="adaptive" && m.quests.earlyExit && !m.assignment && !m.withdrawing &&
    m.recoveringSince==null && !m.dungeons?.open && !m.prospects?.open && !c.goal &&
    !(m.danger?.until>c.now) && !bot.combat.locked && bot.combat.underAttack?.()===false &&
    !supplyBusy(c) && !portalSpaceActive(h) && !bot.kernel?.operatorHeld && h.IsPlayerReady?.() &&
    hp?.max>0 && hp.current>=.7*hp.max && hp.current<=hp.max &&
    (pose?.objCellId&65535)>=1 && (pose.objCellId&65535)<=64 && pose.cellResolved!==false &&
    [pose.x,pose.y,pose.z].every(Number.isFinite) &&
    (h.nearbyRangeM===0 || h.nearbyRangeM>=48) && Array.isArray(live) &&
    live.every(p=>p.kind!=="creature" || distance(pose,p)>=48);
}

// Re-run on both sides of the equipment change, using the current
// spellbook, live self-target flag, buffed skill and complete formula.
export function revitalize(c,items,pose,live) {
  const {memory:m,bot,stats}=c, h=bot.host, g=c.research?.lifeMagic;
  const st=stats.vitals?.[3];
  if (!liveGuide(g) || !bot.vitals || bot.vitals.enabled===false || !h.GetPlayerId?.() ||
      m.pending || m.cooldown.revitalize>c.now || !(staminaFraction(stats)<=.4) ||
      !clear(c,pose,live)) return;
  const s=lifeSheet(c,items), reserve=activeLink(c);
  if (!s?.caster || !s.tier || !trained(s.conversion) || !established(c) ||
      !(s.mana>0 && s.mana<=s.maxMana)) return;
  for (const p of [...g.spells].reverse()) {
    if (!s.book.includes(p.id) || p.tier>s.tier || m.cooldown["spell:"+p.id]>c.now ||
        st.max-st.current<p.min || s.mana<p.mana+(reserve ? 50:0) ||
        !components(s,g,p,items,reserve)) continue;
    const r=h.TryGetSpellRecord?.(p.id);
    if (r?.id===p.id && r.name===p.name && r.school===SCHOOL.Life && r.power===p.power &&
        r.category===81 && r.metaSpellType===3 && r.isSelfTargeted===true && r.isBeneficial===true) return p;
  }
}

// RynthVitals runs ahead of the equipment and buff loops. Pin just its
// Revitalize role to an absent id between campaign requests. Changing
// the global stamina thresholds would also silence VTank food and kits.
export function lifeRecovery(c) {
  const {bot,memory:m,emit}=c, {host:h,vitals:v}=bot;
  const enabled=c.variant==="adaptive" && liveGuide(c.research?.lifeMagic) &&
    !!v?.spellOverrides && typeof v.step==="function";
  const prior=v?.spellOverrides?.revitalize;
  if (enabled) v.spellOverrides.revitalize=0;
  let job,disposed=false;
  function stop(reason="interrupted") {
    if (!job) return;
    const {spell,start,sent,before,mana,gain}=job, ok=reason==="restored";
    const vitals=c.stats?.vitals;
    if (ok) m.revitalizedAt=c.now;
    m.cooldown.revitalize=c.now+(ok ? 30000:120000);
    if (sent!=null && !ok) m.cooldown["spell:"+spell.id]=c.now+180000;
    job=null;
    emit("revitalize-result",{spell:spell.id,tier:spell.tier,ok,reason,duration:c.now-start,
      sent:sent!=null,before,mana,stamina:vitals?.[3]?.current,remaining:vitals?.[5]?.current,
      gain:ok ? gain:undefined});
  }
  function start(request,pose) {
    const spell=c.research?.lifeMagic?.spells?.find(p=>p.id===request?.id);
    if (!enabled || disposed || job || !spell || !pose?.objCellId || !h.GetPlayerId?.() ||
        m.cooldown.revitalize>c.now || v.enabled===false) return false;
    job={spell,pose:{...pose},start:c.now,session:h.s,player:h.GetPlayerId()};
    emit("revitalize-plan",{spell:spell.id,tier:spell.tier,mana:spell.mana,
      stamina:c.stats.vitals[3].current,skill:c.stats.skills[life].current});
    return true;
  }
  if (enabled) h.onEvent?.(e=>{
    if (job?.sent==null || job.failure || c.now-job.sent>12000 ||
        h.castOwner && h.castOwner()!=="vitals") return;
    if (e.kind===13) job.failure=castRefusalClass(e.u32);
    if (e.kind!==2 || e.u32!==7) return;
    const g=parseVitalGainLine(e.text);
    if (g?.axis==="stam" && g.spellName===job.spell.name && g.pts>0 && g.pts<=job.spell.max)
      job.gain=g.pts;
  });
  function observe(pose,live,items) {
    if (!job) return;
    const {spell,start,sent,before,failure,gain}=job;
    if (h.s!==job.session || h.GetPlayerId()!==job.player || c.now<start) return stop("session");
    if (failure) return stop(failure);
    if (c.now-(sent ?? start)>=12000) return stop("timeout");
    if (sent!=null && gain && c.stats.vitals[3]?.current>before) return stop("restored");
    if (!clear(c,pose,live) || !(distance(pose,job.pose)<=1.5) ||
        v.enabled===false || bot.vitals!==v) return stop();
    if (sent!=null || m.pending?.kind==="equip") return;
    if (revitalize(c,items,pose,live)?.id!==spell.id) stop("changed");
  }
  function tick(pose,live,items) {
    observe(pose,live,items);
    if (!job || job.sent!=null || m.pending) return !!job;
    if (!items.some(i=>implement(i) && i.equipMask===caster)) {
      stop("lost-implement");
      return false;
    }
    const cfg=v.cfg, actions=v.actions;
    // A synchronous step may request Magic mode or wait for another
    // claim. Only an incremented action count means it tried a spell.
    v.cfg={...cfg,topOffHp:0,topOffMana:0,topOffStam:100};
    v.spellOverrides.revitalize=job.spell.id;
    try {
      if (!v.step(false,false)) stop("unavailable");
      else if (v.actions>actions) {
        job.sent=c.now;
        job.before=c.stats.vitals[3].current;
        job.mana=c.stats.vitals[5].current;
        // A lost session retains a cooldown and the saved gear only.
        m.cooldown.revitalize=c.now+120000;
        emit("revitalize-cast",{spell:job.spell.id,stamina:job.before,mana:job.mana});
      }
    } catch (error) {
      stop("error");
      throw error;
    } finally {
      v.cfg=cfg;
      v.spellOverrides.revitalize=0;
    }
    return !!job;
  }
  function dispose() {
    stop("session");
    disposed=true;
    if (!enabled || v.spellOverrides.revitalize!==0) return;
    if (prior==null) delete v.spellOverrides.revitalize;
    else v.spellOverrides.revitalize=prior;
  }
  return {start,observe,tick,stop,dispose,get busy(){return !!job;}};
}
