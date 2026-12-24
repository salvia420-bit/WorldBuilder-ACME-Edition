import { defenceStudy, rankStudy } from "./player_growth.js";

// Consider the effects described on the Skills panel. Nothing here
// identifies a build, a character, a particular skill or a price.
const valid=n=>Number.isSafeInteger(n) && n>0 && n<=0xffffffff;
const fraction=(x,scale)=>Math.min(1,Math.max(0,x/scale)) || 0;
const deliveries=["melee","missile","magic"];

function effect(description) {
  const text=description.toLowerCase();
  const spell=/\b(spells?|cast|magic|magical)\b/.test(text);
  if (spell && /\b(reduces?|save[sd]?|less)\b/.test(text) && /\bmana\b/.test(text)) return "conserve";
  if (spell && /\bcast\b/.test(text)) {
    if (/\b(vital|protections?|healing|restore)\b/.test(text)) return "protection";
    if (/\b(abilities|attributes|skills?)\b/.test(text)) return "ability";
    if (/\b(items?|weapons?|armor|equipment)\b/.test(text)) return "equipment";
  }
  if (/\bheal\b/.test(text) && /\b(injuries|wounds?|health)\b/.test(text)) return "care";
  if (/\b(evade|avoid|resist)\b/.test(text))
    return deliveries.find(x=>text.includes(x));
}

// Infer one trained defence per delivery from the live panel. Ambiguous
// descriptions and duplicate rows do not identify a skill to practise.
function defences(panel,skills) {
  const found={}, seen=new Set();
  if (!Array.isArray(panel) || panel.length>256) return {};
  for (const row of panel) {
    const {id,description,disputed}=row || {};
    if (!valid(id) || seen.has(id) || typeof description!=="string" || description.length>2048) return {};
    seen.add(id);
    if (disputed || !(skills?.[id]?.training>=2)) continue;
    const text=description.toLowerCase();
    if (!/\b(evade|avoid|resist)\b/.test(text)) continue;
    const modes=deliveries.filter(k=>k==="magic" ? /\b(magic|magical|spells?)\b/.test(text) :
      k==="missile" ? /\bmissiles?\b/.test(text) : /\bmelee\b/.test(text));
    if (modes.length!==1) continue;
    const mode=modes[0], classified=effect(text);
    if (classified && classified!==mode) continue;
    found[mode]=found[mode]==null?id:0;
  }
  return found;
}

// Apply the same effect vocabulary as the training panel. A current
// series of successful casts can support a new measurement even without
// failures. The smaller trial is shared by every untried support skill.
function supportSkills(panel) {
  const roles=new Map(), seen=new Set();
  if (!Array.isArray(panel) || panel.length>256) return [];
  for (const item of panel) {
    const {id,description,disputed}=item || {};
    if (!valid(id) || seen.has(id) || typeof description!=="string" || description.length>2048) return [];
    seen.add(id);
    const role=effect(description);
    if (!disputed && ["ability","equipment","protection"].includes(role))
      roles.set(role,roles.has(role)?0:id);
  }
  return [...roles.values()].filter(Boolean);
}

const whole=n=>Number.isSafeInteger(n) && n>=0;
// A lifetime payment average can stay near the starting area for
// many levels. Reprice one acknowledged lesson only when both the
// completed level and the new level support it. Each estimate keeps
// 24 fights at the long-run average. The XP account stays unchanged.
function readingPrice(c,key,skill,since,reading) {
  const {memory:m,stats,now}=c, db=m.encounters, mean=db.xp/db.paid;
  const {start,recent:levels}=db.levelPace || {}, last=Array.isArray(levels) && levels.at(-1);
  const ret=m.training?.returns?.[key];
  if (!(ret?.training===skill.training && Number.isFinite(ret.n) && ret.n>=3 &&
        Number.isFinite(ret.gain) && ret.gain>=.5*ret.n &&
        start?.level===stats.level && stats.level===m.level && whole(start.at) &&
        start.at<=since && since<=now &&
        last?.from===m.level-1 && last.to===m.level && whole(last.ms) && last.ms>0 &&
        whole(start.paid) && whole(start.linkedXp) && whole(start.xp) && whole(m.lastXp) &&
        whole(last.paid) && whole(last.linkedXp) && whole(last.xp) &&
        start.at>=last.ms && start.paid>=last.paid && start.xp>=last.xp &&
        start.linkedXp>=last.linkedXp && start.linkedXp<=db.xp && start.linkedXp<=start.xp &&
        last.paid>=24 && last.linkedXp<=last.xp && db.paid-start.paid>=24 &&
        db.xp-start.linkedXp<=m.lastXp-start.xp)) return Math.floor(mean);
  const price=(xp,n)=>(xp+24*mean)/(n+24);
  const recent=price(db.xp-start.linkedXp,db.paid-start.paid);
  const unit=Math.floor(Math.max(mean,Math.min(recent,price(last.linkedXp,last.paid))));
  // The same scroll gave the same answer after its full wait at
  // unchanged proficiency. Let the two observations justify one
  // indivisible rank, without increasing the shared allowance.
  if (!(skill.nextCost>unit && skill.nextCost<=2*unit && reading &&
      Array.isArray(m.training.proficiency))) return unit;
  const repeated=m.training.proficiency.some(r=>r?.id===reading.lesson && r.at===reading.at &&
    (r.repeat===1 || r.repeat===2) && !r.improved && r.skill===reading.id &&
    r.training===skill.training && r.ranks===skill.ranks && r.base===skill.base &&
    whole(r.current) && r.current===skill.current);
  return repeated ? skill.nextCost : unit;
}
function practiceFunds(kind,db,stats,previous,price=db.xp/db.paid) {
  const active=kind==="active", entry=previous ?? {from:db.xp,spent:0,
    initial:Math.floor(Math.min(stats.unspentXp/(active?3:6),db.xp/(active?200:1000)))};
  if (![entry.from,entry.spent,entry.initial].every(whole) || entry.from>db.xp ||
      entry.initial>entry.from/(active?200:1000)) return;
  const available=entry.initial+Math.floor((db.xp-entry.from)/(active?12:60))-entry.spent;
  // Untried support stays cheap relative to one typical paid encounter.
  const cap=active?available:Math.min(available,price);
  return {entry,limit:Math.min(cap,stats.unspentXp),available:Math.min(available,stats.unspentXp)};
}

// Successful casts through a falling penalty prove use of this one
// school. They cannot underwrite a different skill or a claim about
// speed, mana saving or the marginal benefit of another rank.
function recoveredPractice(c,r) {
  const {memory:m,now}=c, a=r.recovery, rows=a?.casts;
  const current=c.lastPenalty;
  if (!whole(current) || current>=15 || m.vitae!==current || m.lossAt!=null || m.level!==r.level ||
      !whole(a?.deaths) || a.deaths!==m.metrics?.deaths || !Array.isArray(rows) || rows.length!==8 ||
      !(rows[0]?.[1]>current && rows[7]?.[1]===current && rows[7][0]===r.at)) return false;
  let last=-1, penalty=100;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length!==2 || !whole(row[0]) || !whole(row[1]) ||
        row[0]<=last || row[0]>now || now-row[0]>=3600000 || row[1]>=100 || row[1]>penalty)
      return false;
    [last,penalty]=row;
  }
  // A partial recovery needs two confirmed casts at the new reading
  // and a record of permanent gains in this school. The usual active
  // allowance and the independent comparison of rank returns remain.
  if (current) {
    const prior=m.training.returns?.["skills:"+r.id], earned=m.economy?.productive;
    return r.n>=2 && rows[6][1]===current && rows[6][0]>=r.start &&
      earned>rows[0][0] && earned<=now && m.recoveringSince==null &&
      prior?.training===r.training && Number.isFinite(prior.n) && prior.n>=3 &&
      Number.isFinite(prior.gain) && prior.gain>=.5*prior.n;
  }
  return true;
}

function schoolOffers(c,roles,owned,reserved,offers,firstLesson,waiting) {
  const {stats,now,memory:{encounters:db,training}}=c;
  if (!whole(stats?.unspentXp) || !stats.unspentXp || !whole(db?.xp) || !db.xp ||
      !whole(db.paid) || db.paid<24 || !training?.productivity) return;
  // A new school's first usable spell can share the untried allowance.
  // Price the gap at today's quote before each single rank. A higher
  // quote, an observed short return or a penalty can stop the trial.
  const pool=stats.vitals?.[5], key="vitals:5", record=training.returns?.[key];
  if (firstLesson && !reserved?.[key] && c.memory.vitae===0 && c.lastPenalty===0 &&
      valid(pool?.nextCost) && whole(pool.ranks) && valid(pool.base) && valid(pool.max) &&
      !(record?.n>=3 && !(record.gain>=.5*record.n))) {
    const funds=practiceFunds("trial",db,stats,training.schoolFunds?.trial);
    if (funds && pool.nextCost<=funds.limit) {
      const lesson=firstLesson();
      if (valid(lesson?.id) && valid(lesson.listed) && lesson.listed>pool.max &&
          lesson.listed<=2*pool.max && (lesson.listed-pool.max)*pool.nextCost<=funds.available)
        offers.set(key,{...funds,kind:"trial",lesson});
    }
  }
  const tried=new Set(), active=new Set(), recovered=new Set();
  for (const {live:r} of Object.values(training.productivity)) {
    if (r?.kind!=="casting" || !valid(r.id)) continue;
    tried.add(r.id);
    const skill=stats.skills?.[r.id];
    if (!(r.n>0 && r.level===stats.level && r.training>=2 && r.training===skill?.training &&
        r.rank===skill.ranks && r.base===skill.base && r.bonus===skill.current-skill.base &&
        r.at>=r.start && r.start>=0 && r.at<=now && now-r.at<3600000 && now-r.start<7200000)) continue;
    let n=0,success=0;
    for (const task of Object.values(r.tasks || {})) {
      if (!(task.at>=r.start && task.at<=r.at && now-task.at<3600000 &&
          task.n>0 && task.xp>=0 && task.xp<=task.n)) continue;
      n+=task.n;
      success+=task.xp;
    }
    if (n>=8 && whole(r.n) && n<=r.n && success>=.75*n) active.add(r.id);
    else if (r.n<8 && whole(r.n) && n===r.n && success===n && recoveredPractice(c,r))
      recovered.add(r.id);
  }
  const reading=training.reading;
  const held=reading && waiting && c.lastPenalty===0 && c.memory.vitae===0 &&
    c.memory.lossAt==null && reading.level===stats.level && !tried.has(reading.id) &&
    whole(reading.at) && reading.at<=now && now-reading.at<1800000 &&
    valid(reading.remaining) && usage(c.memory,now).paid>=8 && waiting(reading);
  if (!active.size && !recovered.size && !held) return;
  const known=active.size && owned();
  for (const id of roles()) {
    const key="skills:"+id, skill=stats.skills?.[id];
    const practiced=active.has(id) || recovered.has(id);
    if (reserved?.[key] || !(skill?.training>=2 && whole(skill.ranks) && whole(skill.base) &&
        valid(skill.nextCost))) continue;
    const studying=!practiced && (!active.size || tried.has(id) || known.has(id));
    if (studying && !(held && reading.id===id && reading.training===skill.training &&
        skill.ranks>=reading.rank && skill.base>=reading.base && reading.remaining>=skill.nextCost)) continue;
    const returns=training.returns?.[key];
    if (returns?.training===skill.training && returns.n>=3 && !(returns.gain>=.5*returns.n)) continue;
    const kind=practiced?"active":"trial";
    const funds=practiceFunds(kind,db,stats,training.schoolFunds?.[kind],
      studying ? readingPrice(c,key,skill,now,reading) : undefined);
    if (funds && studying) {
      funds.limit=Math.min(funds.limit,reading.remaining);
      funds.reading=reading;
    }
    if (funds && skill.nextCost<=funds.limit) offers.set(key,{...funds,kind,recovered:recovered.has(id)});
  }
}

function usage(m,now) {
  let paid=0, mana=0;
  for (const r of Object.values(m.magic?.spells || {})) {
    if (!(r.at<=now && now-r.at<=3600000 && valid(r.paidSamples) &&
        r.paidSamples<=r.success && valid(r.paidMana))) continue;
    paid+=r.paidSamples;
    mana+=r.paidMana;
  }
  return {paid,mana};
}

// Some alternatives meet the same need. Prefer using existing coverage
// before paying again for it. Compare utility before checking the balance.
export function trainingPlan(panel,stats,m,now,equipped,known=new Set()) {
  if (!Array.isArray(panel) || !panel.length || panel.length>256 || !stats?.skills) return;
  const seen=new Set(), covered=new Set(), options=[];
  for (const item of panel) {
    const {id,cost,description}=item || {};
    if (!valid(id) || seen.has(id) || !valid(cost) || typeof description!=="string") return;
    seen.add(id);
    const row=stats.skills[id], kind=effect(description);
    if (row?.training>=2 && kind) covered.add(kind);
    if ((row?.training===0 || row?.training===1) && row.ranks===0 && (kind || known.has(id)))
      options.push({id,cost,kind,before:row.training});
  }
  const {paid,mana}=usage(m,now);
  const pool=stats.vitals?.[5]?.max, hp=stats.vitals?.[1]?.max;
  const db=m.encounters;
  if (!valid(hp) || !db || !(db.paid>=5)) return;
  const skills=Object.values(stats.skills).filter(r=>r.training>=2 && r.ranks>0).length;
  const health=db.pools?.[1];
  const loss=fraction(health?.spent,hp*2)*fraction(health?.drops,8);
  const casts=valid(pool) ? fraction(paid,8) : 0;
  const work=fraction(db.paid,24);
  const strain=casts*fraction(mana,paid*pool*.5);
  const benefits={
    conserve:paid>=4 ? strain : 0,
    ability:work*fraction(skills,4)*casts,
    equipment:work*fraction(equipped,3)*casts,
    protection:loss*casts*(covered.has("care") ? .75 : 1),
    care:covered.has("protection") ? 0 : loss
  };
  let best;
  for (const row of options) {
    const {id,kind,cost}=row;
    if (kind && covered.has(kind) && !known.has(id)) continue;
    const incoming=db.streams?.["in."+kind];
    // Use damage per observed attack. Even trivial hits eventually
    // add up to a full health bar over a long campaign.
    const tested=(incoming?.hit || 0)+(incoming?.evade || 0)+(incoming?.resist || 0)+(incoming?.miss || 0);
    const danger=tested ? fraction(incoming.damage,hp*.1*tested)*fraction(tested,12) : 0;
    const need=known.has(id) ? 1+work*.25 : benefits[kind] ?? danger;
    if (!(need>=.5)) continue;
    const score=need/Math.sqrt(cost);
    if (!best || score>best.score || score===best.score && id<best.id)
      best={id,cost,before:row.before,basis:known.has(id)?"spellbook":kind,score};
  }
  return best;
}

function balance(h) {
  const n=h.TryGetSkillCredits?.();
  // The host can preserve the last positive balance for display after a
  // partial login. Never spend it or accept a placeholder zero as a debit.
  if (Number.isSafeInteger(n) && n>=0 && n<=0xffffffff &&
      (h.skillCreditSource==="property" || h.skillCreditSource==="snapshot" && n>0)) return n;
}

export function skillTraining(c,issue,owned) {
  const {bot:{host:h},memory:m,emit}=c;
  const ranks=rankStudy(c), protection=defenceStudy(c,identify);
  let next=c.now+500, quote, signature, notice;
  function wait(reason) {
    if (notice!==reason) {
      emit("training-wait",{reason});
      signature=undefined;
    }
    if (reason==="credits" || reason==="sheet") next=c.now+1000;
    notice=reason;
  }
  function sheet() {
    const stats=h.TryGetPlayerStats?.();
    if (stats?.level===c.stats?.level && valid(stats?.level) &&
        stats.totalXp===c.stats.totalXp && Number.isSafeInteger(stats.totalXp) && stats.totalXp>0 &&
        stats.skills && Object.keys(stats.skills).length>0) return stats;
  }
  function confirmed(p) {
    if (!valid(p.player) || p.player!==h.GetPlayerId?.()) return false;
    const s=sheet();
    return s?.skills[p.id]?.training===2 && s.level===p.level && balance(h)===p.credits-p.cost;
  }
  function result(p,ok) {
    // A failed reading can make an already trained, unused school
    // worth a small trial. It cannot justify buying a skill, learning
    // a spell or guessing a rank. Never add a second trial budget.
    if (p.kind==="study") {
      const skill=c.stats?.skills?.[p.studySkill], db=m.encounters;
      if (m.training?.reading?.lesson===p.id) delete m.training.reading;
      if (!ok && !p.refused && !p.interrupted && !p.errorCode && p.useDone && p.retained &&
          p.studyNotice && p.mentionsSkill && valid(p.studySkill) && !p.untrained &&
          p.key==="study:"+p.id && valid(p.id) && whole(p.sent) && c.now-p.sent>9000 && c.now-p.sent<=12000 &&
          m.cooldown?.[p.key]===c.now+1800000 && c.lastPenalty===0 && m.vitae===0 && m.lossAt==null &&
          skill?.training>=2 && whole(skill.ranks) && whole(skill.base) && valid(skill.nextCost) &&
          valid(c.stats.level) && whole(db?.xp) && whole(db.paid) && db.paid>=24 && db.xp>=db.paid &&
          usage(m,c.now).paid>=8) {
        const reading={id:p.studySkill,lesson:p.id,at:c.now,level:c.stats.level,
          training:skill.training,rank:skill.ranks,base:skill.base};
        reading.remaining=readingPrice(c,"skills:"+p.studySkill,skill,p.sent,reading);
        (m.training ??= {}).reading=reading;
      }
      return;
    }
    if (p.kind==="raise") {
      const gain=ranks.finish(p,ok);
      if (ok && p.via) {
        // An indirect purchase consumes one opportunity too, even when
        // this particular attribute step added no whole skill point.
        const a=m.training?.practice, goal=m.magic?.goals?.["skills:"+p.via];
        const rank=c.stats.skills?.[p.via]?.ranks;
        if (a?.id===p.via && a.until>rank) a.until--;
        if (goal?.until>rank) goal.until--;
      }
      if (ok) {
        protection.purchase(p,gain);
        c.investment?.bought(p,gain);
      }
      return;
    }
    if (p.kind==="cast") c.investment?.cast(p,ok);
    const a=m.training?.practice;
    if (a && p.kind==="cast" && ok && !p.interrupted && !p.refused && valid(p.debit) &&
        Number.isSafeInteger(p.sent) && p.sent>=a.since && p.sent<=c.now) {
      // Repeating a spell refreshes its lifetime record. Keep the actual
      // post-training costs separately so old full-price casts age out.
      const costs=a.costs ??= [];
      if (!costs.length || p.sent>costs.at(-1)[0]) {
        costs.push([p.sent,p.debit]);
        if (costs.length>16) costs.shift();
        delete a.newCasts;
      }
    }
    if (p.kind!=="train") return;
    const db=m.training ??= {};
    quote=undefined;
    if (!ok) {
      if (!p.unsent) db.awaiting={...p};
      return;
    }
    delete db.awaiting;
    db.last={at:c.now,paid:m.encounters?.paid || 0};
    if (p.basis==="conserve") db.practice={id:p.id,since:c.now};
    m.metrics.trained=(m.metrics.trained || 0)+1;
  }
  // A delayed balance, login or dropped reply must never cause another
  // spend. Reconcile the outstanding debit without blocking self defence.
  function observe(items) {
    if (c.now<next || m.pending || !h.TrainSkill || h.has?.("TrainSkill")===false) return;
    next=c.now+15000;
    const p=m.training?.awaiting;
    if (p) {
      if (confirmed(p)) {
        result(p,true);
        emit("confirmed",{...p,late:true,duration:c.now-p.sent});
      }
      return;
    }
    const last=m.training?.last;
    if (last && (c.now-last.at<60000 || !(m.encounters?.paid>=last.paid+3))) return;
    quote=undefined;
    // A private balance can reappear for only a few seconds. Check
    // the scalar once a second while missing, without reloading prices.
    if (notice==="credits" && balance(h)==null) return wait("credits");
    const plan=read(items);
    if (!plan) return;
    notice=undefined;
    const key=JSON.stringify(plan);
    if (signature!==key) {
      signature=key;
      emit("training-interest",{id:plan.id,basis:plan.basis,credits:plan.credits,
        cost:plan.cost,saving:plan.cost>plan.credits});
    }
    if (plan.cost<=plan.credits && !(m.cooldown[plan.key]>c.now)) {
      quote={key,at:c.now};
      next=c.now+45000;
    }
  }
  function read(items) {
    const player=h.GetPlayerId?.(), s=sheet();
    if (!valid(player) || !s) return wait("sheet");
    const credits=balance(h);
    if (credits==null) return wait("credits");
    const panel=h.TryGetTrainingOptions?.();
    if (!panel?.length) return wait("panel");
    const option=trainingPlan(panel,s,m,c.now,items.filter(i=>i.equipMask).length,owned());
    if (!option) return wait("evidence");
    // Recheck the chosen skill on both reads. A disagreement about it
    // must never redirect the credits to a less useful choice.
    if (panel.some(r=>r.id===option.id && r.disputed)) return wait("price");
    const {id,cost,before,basis}=option;
    if (c.stats.skills?.[id]?.training!==before) return;
    return {kind:"train",key:"train:"+id,player,id,cost,credits,before,basis,level:s.level};
  }
  function step(items) {
    if (!quote || m.pending || m.training?.awaiting || c.now-quote.at<1500) return false;
    const {key,at}=quote;
    quote=undefined;
    next=c.now+10000;
    const p=c.now-at<=45000 && read(items);
    if (!p || key!==JSON.stringify(p) || m.cooldown[p.key]>c.now) return false;
    issue(p,()=>{
      const sent=h.TrainSkill(p.id,p.cost);
      if (sent===false) m.pending.unsent=true;
      return sent;
    });
    return true;
  }
  function conservation() {
    const a=m.training?.practice;
    if (!a?.costs?.length) return;
    const row=c.stats.skills?.[a.id], pool=c.stats.vitals?.[5]?.max;
    if (!(row?.training>=2 && valid(pool))) return;
    let paid=0,mana=0,fresh=0,recent=0,last;
    for (const [at,cost] of a.costs) {
      if (!(at>=a.since && at<=c.now && c.now-at<=3600000 && valid(cost))) continue;
      paid++;mana+=cost;last=at;
      if (a.reviewed==null || at>a.reviewed) {fresh++;recent+=cost;}
    }
    if (paid<2 || mana<paid*pool*.25) return;
    // New ranks require support from both the rolling window and the
    // payments since the last decision. A restart grants no new trial.
    if (row.ranks>=(a.until || 0)) {
      if (fresh<2 || recent<fresh*pool*.25) return;
      a.until=row.ranks+3;
      a.reviewed=last;
    }
    return {["skills:"+a.id]:1+fraction(mana,paid*pool)};
  }
  let defencesAt, available, schools;
  function panelSkills() {
    if (!available || c.now<defencesAt || c.now-defencesAt>=60000) {
      const panel=h.TryGetPracticeSkills ? h.TryGetPracticeSkills() : h.TryGetTrainingOptions?.();
      available=defences(panel,c.stats.skills);
      schools=supportSkills(panel);
      defencesAt=c.now;
    }
    return schools;
  }
  function identify(mode) {
    panelSkills();
    return available[mode];
  }
  // An established defence can earn ordinary upkeep through frequent
  // successful use. This does not give an experimental skill an uncapped
  // path around its review or give every attack equal XP priority.
  function upkeep() {
    const db=m.encounters, result={};
    if (!(db?.paid>=12)) return result;
    for (const mode of deliveries) {
      if (m.training?.defence?.[mode]) continue;
      const prior=m.training?.reviews?.[mode];
      if (prior) {
        // A good outcome can remove the pressure that prompted the
        // purchase. Record its measured value even with no further bids.
        const s=c.stats.skills?.[prior.id];
        if (s?.training>=2) protection.limit(mode,prior.id,s);
        continue;
      }
      const row=db.streams?.["in."+mode];
      const saves=(row?.evade || 0)+(row?.resist || 0), hits=row?.hit || 0, n=saves+hits;
      if (n<32 || saves-hits<=Math.sqrt(n) || !hits) continue;
      const id=identify(mode);
      if (!id || !(c.stats.skills?.[id]?.training>=2)) continue;
      result["skills:"+id]=saves/n*fraction(n*8,db.paid);
    }
    return result;
  }
  const offers=new Map();
  function needs(reserved,firstLesson,waiting) {
    let demand=conservation();
    offers.clear();
    schoolOffers(c,panelSkills,owned,reserved,offers,firstLesson,waiting);
    for (const [key,bid] of offers) (demand ??= {})[key]=bid.kind==="active"?1.25:1;
    const db=m.encounters, now=c.now;
    for (const mode of deliveries) {
      const r=db?.exposure?.[mode], total=db?.streams?.["in."+mode];
      const observed=r?.hits>=3 && r.loss>=500 && r.loss>=50*r.attempts &&
        r.lastHit<=now && now-r.lastHit<600000 && r.at<=now && now-r.start<1800000 &&
        (total?.evade>0 || total?.resist>0);
      let trial=m.training?.defence?.[mode];
      if (trial && (!(trial.at<=now && now-trial.at<1800000) ||
          c.stats.skills?.[trial.id]?.ranks>=trial.until)) {
        delete m.training.defence[mode];
        trial=undefined;
      }
      if (!trial && !observed) continue;
      const id=identify(mode), skill=c.stats.skills?.[id];
      if (!id || !(skill?.training>=2 && Number.isSafeInteger(skill.ranks) &&
          skill.ranks>=0 && Number.isSafeInteger(skill.nextCost) && skill.nextCost>0)) continue;
      if (trial && (!(skill.nextCost<=trial.remaining) || trial.bought>=trial.until-trial.from ||
          trial.level!==c.stats.level || trial.training!==skill.training || trial.nextRank!==skill.ranks ||
          trial.base!==skill.base || !trial.bought && !protection.baseline(mode,id,skill))) {
        delete m.training.defence[mode];
        trial=undefined;
      }
      if (!trial || trial.id!==id) {
        if (!observed) continue;
        const remaining=protection.limit(mode,id,skill);
        if (skill.nextCost>remaining) continue;
        const pressure=fraction(r.loss,200*r.attempts);
        const ranks=Math.ceil(6*pressure);
        const rows=(m.training ??= {}).defence ??= {};
        trial=rows[mode]={id,at:now,from:skill.ranks,until:skill.ranks+ranks,weight:1+pressure,
          remaining,bought:0,level:c.stats.level,training:skill.training,nextRank:skill.ranks,base:skill.base};
        // Consume the short window once, even across a save and reload.
        // Lifetime accounting and untrained skill choices are separate.
        delete db.exposure[mode];
        emit("defence-practice",{id,mode,attempts:r.attempts,hits:r.hits,loss:r.loss,ranks,
          budget:remaining,price:skill.nextCost});
      }
      if (skill.ranks>=trial.from && skill.ranks<trial.until)
        (demand ??= {})["skills:"+id]=trial.weight;
    }
    return demand;
  }
  function beforeRaise(p) {
    ranks.start(p);
    const bid=offers.get(p.via?"skills:"+p.via:p.key);
    offers.clear();
    if (!bid || !valid(p.cost) || p.cost>bid.limit || !["practice","indirect"].includes(p.basis)) return;
    // Commit on issue. An interruption or an ambiguous receipt cannot
    // mint a fresh trial. Only confirmed gains count as a return.
    const funds=m.training.schoolFunds ??= {};
    funds[bid.kind]={...bid.entry,spent:bid.entry.spent+p.cost};
    p.schoolTrial=bid.kind;
    if (bid.reading) {
      bid.reading.remaining-=p.cost;
      p.studyPractice=true;
    }
    if (bid.recovered) {
      p.recoveredPractice=true;
      if (c.lastPenalty) p.practicePenalty=c.lastPenalty;
    }
    if (bid.lesson) p.lesson=bid.lesson;
  }
  return {observe,step,result,confirmed,needs,upkeep,beforeRaise,explore:ranks.explore,
    attack:protection.observe,costly:protection.costly};
}
