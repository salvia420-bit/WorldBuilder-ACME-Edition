import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { inqSkillForSchool } from "../../scene3d/spell_range.js";
import { meets } from "./armor.js";
import { inspectItem } from "./player_policy.js";
import { checkSpellTarget } from "../../ui/ac_spell_target_compat.js";
import { travelSpells } from "./player_travel.js";

const PEACE=1, MAGIC=8;
const HELD=0x1000000, SECONDARY=0x200000, CASTER=0x8000;
const PRIMARY=0x100000|0x400000|0x2000000;
const OWNER="player-practice";
const pin=i=>({guid:i.guid,wcid:i.wcid,mask:i.equipMask,type:i.itemType});
const find=(items,p)=>p && items.find(i=>i.guid===p.guid && i.wcid===p.wcid && i.itemType===p.type);
const rowsOf=(h,target)=>target.self?h.TryGetSelfEnchantments?.():h.TryGetEntityEffects?.(target.guid);
const key=(s,t)=>s.id+"/"+(t.self?"self":t.guid);
const sameEffect=(row,s)=>row.spellId===s.id || s.category>0 && row.family===s.category;
function appraisedEffect(h,t,id,reply) {
  if (t.self) return false;
  const a=reply ?? h.TryGetObjectAppraisal?.(t.guid);
  // The inspection UI distinguishes intrinsic spells from current
  // enchantments by the high bit. A spell carried by an item is never
  // proof that a cast modified it.
  return !!(a?.identifySuccess && a.guid===t.guid && (a.identifyFlags&0x10) &&
    Array.isArray(a.spellBook) && a.spellBook.some(raw=>
      Number.isInteger(raw) && (raw&0x80000000) && (raw&0x7fffffff)===id));
}
const cap=(obj,n)=>{
  const keys=Object.keys(obj);
  if (keys.length<=n) return;
  const touched=k=>Math.max(obj[k].at,obj[k].shortage?.at ?? 0);
  keys.sort((a,b)=>touched(a)-touched(b));
  for (let i=0;i<keys.length-n;i++) delete obj[keys[i]];
};

function usable(i,known,stats) {
  const a=i && known.get(i.guid);
  return a?.flags!=null && i.wcid && a.wcid===i.wcid && meets(a.requirements,stats) && a;
}

// Loot rolls of the same type need not have the same displayed modifier.
// Keep cost experience separate without saving a character's item GUID.
const toolKey=(type,modifier)=>Number.isFinite(modifier)?type+"/"+modifier:type;

// An ordinary find can replace a missing or weaker casting option.
// Applying an item or spending currency is a different decision.
export function castingDrop(h,guid,items,known,stats,free,book,history,now) {
  if (!(free>8) || !book.entries.size || h.TryGetObjectIntProperty(guid,1)!==CASTER) return "skip";
  const wcid=h.TryGetObjectWcid(guid);
  const tools=items.filter(i=>i.itemType===CASTER);
  if (!wcid || tools.length>=3 || tools.some(i=>i.equipMask || known.get(i.guid)?.wcid!==i.wcid))
    return "skip";
  if (free<=12) {
    // Spend one of the ordinary gear slots only after repeated personal
    // casts at close to full cost. Keep space for gear changes and study.
    const tool=tools.length===1 && usable(tools[0],known,stats);
    const log=tool && history?.[toolKey(tool.wcid,tool.conversion)];
    if (!(log?.metered>=3 && log.listed>0 && log.spent>=.9*log.listed &&
        now>=log.at && now-log.at<3600000 && h.TryGetPackRoom?.()?.main?.free>=3)) return "skip";
  }
  const row=inspectItem(h,{guid,wcid,itemType:CASTER,equipMask:0});
  if (!row) return "pending";
  if (row.flags==null || row.protectedItem || !(row.validLocations&HELD) ||
      free<=12 && !(row.conversion>0) ||
      !meets(row.requirements,stats)) return "skip";
  for (const i of tools) {
    const current=usable(i,known,stats);
    if (current && current.validLocations&HELD &&
        (current.conversion || 0)>=(row.conversion || 0)) return "skip";
  }
  return "pickup";
}

// Compare like costs and difficulties. If either school or difficulty is
// missing, compare only repeated observations of the very same spell.
const costGroup=s=>Number.isSafeInteger(s?.listed) && s.listed>0 &&
  (Number.isSafeInteger(s.school) && Number.isSafeInteger(s.power)
    ? s.school+"/"+s.power+"/"+s.listed : "spell/"+s.id+"/"+s.listed);
const costWindow=2*3600000;
function recordCost(tool,p,ok,since,now) {
  const group=costGroup(p);
  if (!group || p.travel || p.interrupted || p.unsent ||
      !Number.isSafeInteger(p.sent) || p.sent<since || p.sent>now) return;
  const costs=tool.costs ??= {};
  const row=costs[group] ??= {samples:[]};
  if (p.sent<=row.at) return;
  // Zero marks a refusal. A missing receipt or an unmetered success
  // consumes a trial but never votes for a cheaper or less reliable tool.
  const debit=p.refused?0:ok && Number.isFinite(p.debit) && p.debit>0?p.debit:null;
  row.at=p.sent;
  row.samples.push([p.sent,debit]);
  if (row.samples.length>12) row.samples.shift();
  cap(costs,4);
}

// Split only existing practice opportunities between the two strongest
// appraised alternatives. Old full-price casts before conservation
// training can still establish familiarity, but cannot decide the price.
function compareTools(options,spell,since,now) {
  const group=costGroup(spell);
  if (!group || options.length<2) return;
  const pair=options.sort((a,b)=>b.benefit-a.benefit || b.value-a.value).slice(0,2);
  const start=Math.max(since,now-costWindow);
  for (const o of pair) {
    const samples=o.log?.costs?.[group]?.samples || [];
    let n=0,paid=0,failed=0,total=0,hold=false;
    for (const [at,debit] of samples) {
      if (at<start || at>now) continue;
      n++;
      hold=debit===0 ? now-at<600000 : debit===null && now-at<120000;
      if (debit===0) failed++;
      else if (debit>0) {paid++; total+=debit;}
    }
    Object.assign(o,{n,paid,failed,total,hold});
  }
  const [a,b]=pair;
  let pick,reason;
  if (a.hold!==b.hold) {pick=a.hold?b:a; reason="defer";}
  else if (Math.min(a.n,b.n)<4) {
    pick=a.n<=b.n?a:b; reason="sample";
  } else {
    // Shrink small samples toward their shared mean. The displayed
    // modifier breaks ties even before the first cost is known.
    const mean=(a.total+b.total)/(a.paid+b.paid || 1);
    const score=o=>o.benefit+((o.paid*mean-o.total)/spell.listed-o.failed)/(o.paid+o.failed+4);
    pick=score(a)>=score(b)?a:b;
    reason="observed";
  }
  return {...pick,comparison:{reason,attempts:pick.n,measured:pick.paid,other:(pick===a?b:a).paid}};
}

// Never select a different tool over an occupied hand. New tools need
// to pass the same requirements as old ones. Travel does not run trials.
function chooseTool(items,known,stats,history,spell,since,now) {
  const held=items.find(i=>i.equipMask&HELD);
  const options=new Map();
  for (const i of items) {
    if (i.itemType!==CASTER || held && held.guid!==i.guid || i.equipMask && i.equipMask!==HELD) continue;
    const a=usable(i,known,stats);
    if (!a || !(a.validLocations&HELD)) continue;
    const k=toolKey(i.wcid,a.conversion);
    if (options.has(k)) continue;
    const r=history?.[k], trials=(r?.attempts || 0)-(r?.uncertain || 0);
    const savings=r?.listed>0 ? 1-r.spent/r.listed:0;
    const benefit=Math.max(-1,Math.min(1,a.conversion || 0));
    const value=benefit+((savings*(r?.success || 0)-(r?.failures || 0))/(trials+4));
    options.set(k,{item:i,log:r,benefit,value});
  }
  const rows=[...options.values()];
  return compareTools(rows,spell,since,now) || rows.sort((a,b)=>b.value-a.value)[0];
}
export function castingTool(items,known,stats,history) {
  return chooseTool(items,known,stats,history)?.item;
}

// A duration estimate protects equipment whose effects may be absent from
// the registry. For self, two complete readings can also reveal a lost
// enchantment. Never infer a missing effect from an unavailable registry.
function windowFor(h,s,t,db,now,cache,missing,review) {
  const effect=db.effects[key(s,t)], live=effect?.until>now;
  if (live && (!t.self || effect.uncertain || !(now>=effect.at))) return;
  if (appraisedEffect(h,t,s.id)) {
    // A completed timer can justify another look. The last positive
    // inspection still rules out a cast, including on this very tick.
    if (review && effect && !effect.uncertain && Number.isSafeInteger(effect.at) && effect.at>=0 &&
        effect.until===effect.at+s.seconds*1000 && now>=effect.until+5000)
      review(s,t,effect.until);
    return;
  }
  if (!cache.has(t.guid)) cache.set(t.guid,rowsOf(h,t));
  const rows=cache.get(t.guid);
  if (!Array.isArray(rows) || t.self && rows.some(row=>!Number.isInteger(row?.spellId) || row.spellId<=0)) {
    if (t.self) missing?.delete(s.id);
    return t.self?undefined:{};
  }
  if (!t.self) return rows.some(row=>!row.isCooldown && sameEffect(row,s))?undefined:{};
  const matches=rows.filter(row=>!row.isCooldown && sameEffect(row,s));
  if (!matches.length && live) {
    if (!effect.seen || !missing) return;
    const old=missing.get(s.id);
    if (!old || old.effect!==effect || now<old.at || now-old.at>30000) {
      if (missing.size>=128) missing.delete(missing.keys().next().value);
      missing.set(s.id,{effect,at:now});
      return;
    }
    if (now-old.at<10000) return;
    return {lost:true};
  }
  missing?.delete(s.id);
  if (!matches.length) return {};
  const row=matches[0], r=db.spells[s.id];
  if (matches.length!==1 || row.spellId!==s.id || row.casterGuid!==t.guid ||
      !row.isBeneficial || row.permanent || !Number.isFinite(row.durationS) || !(row.durationS>0)) return;
  // A direct cast message can arrive while the host still displays
  // the previous countdown. Its expiry cannot prove a second loss.
  if (live && Number.isFinite(row.remainingS) && row.remainingS>0 &&
      Math.abs(row.remainingS*1000-(effect.until-now))<=5000) effect.seen=true;
  // Use the delay this player experienced on an earlier renewal. Trust
  // the visible timer only for a single personal, reliable self spell.
  if (!live || !r || !(r.forms?.[0]>=3 && r.success>=.9*r.attempts && r.leadMs>0) || r.failStreak) return;
  const lead=Math.min(r.leadMs/1000,s.seconds/10,row.durationS/10,180);
  if (Number.isFinite(row.remainingS) && row.remainingS>0 && row.remainingS<=lead &&
      effect.until-now<=lead*1000+5000)
    return {renew:row.remainingS};
}

// Power is only a reason to experiment within the same displayed
// family, school and target shape. Never query an unfamiliar spell.
function family(s) {
  if (s?.kind!==1 || !s.beneficial || !(s.seconds>0 && s.seconds<=86400) ||
      !Number.isSafeInteger(s.power) || !(s.power>0) || !Number.isSafeInteger(s.category) ||
      !(s.category>0) || !Number.isSafeInteger(s.school) || !inqSkillForSchool(s.school) ||
      !Number.isSafeInteger(s.listed) || !(s.listed>0) || !s.self &&
      !(Number.isSafeInteger(s.targets) && s.targets>0)) return;
  return s.school+"/"+s.category+"/"+(s.self?"self":s.targets);
}
function progress(book,db,stats,now) {
  const groups=new Map(), max=stats.vitals?.[5]?.max;
  for (const [id,r] of Object.entries(db.spells)) {
    const s=book.entries.get(+id), k=family(s);
    if (!k || s.id!==+id || !(stats.skills?.[inqSkillForSchool(s.school)]?.training>=2) ||
        !(r.success>0 && r.at<=now && r.at>=0 && r.success>=.75*r.attempts) || r.failStreak) continue;
    const g=groups.get(k) || {known:[]};
    g.known.push(s);
    if (!g.proven || s.power>g.proven.power) g.proven=s;
    groups.set(k,g);
  }
  if (!groups.size) return groups;
  for (const s of book.entries.values()) {
    const g=groups.get(family(s));
    if (!g || s.power<=g.proven.power) continue;
    const r=db.spells[s.id];
    if (r?.next>now || r?.attempts && (!(r.at<=now) || now-r.at<3600000)) continue;
    if (!g.next || s.power<g.next.power || s.power===g.next.power && s.listed<g.next.listed) g.next=s;
  }
  for (const g of groups.values()) {
    const r=db.spells[g.proven.id];
    g.capacity=!!(g.next && g.next.listed>max && g.next.listed<=2*max &&
      now-r.at<3600000 && r.success>=3 && r.paidSamples>=3 && r.paidMana>=r.paidSamples);
  }
  return groups;
}

function canPractice(h) {
  return !!(h.CastSpellAt && h.tryClaimCast && h.ChangeCombatMode && h.WieldItem && h.UnwieldItem &&
    h.has?.("CastSpell")!==false);
}

// A trained school may have no affordable way to start practicing.
// Check the cheapest personal or wearable lesson in each untouched
// school. A partial book or a different player's spell proves nothing.
export function firstLesson(book,h,items,known,stats,db,now) {
  const pool=stats.vitals?.[5], max=pool?.max;
  if (!(Number.isSafeInteger(max) && max>0 && pool.current===max) || !book.entries.size ||
      db.next>now || !h.GetPlayerId?.() || !canPractice(h) ||
      !castingTool(items,known,stats,db.tools)) return;
  const ids=h.TryGetKnownSpells?.();
  if (!Array.isArray(ids) || ids.length>4096 || ids.length!==book.entries.size) return;
  const seen=new Set(), tried=new Set(), cheapest=new Map();
  let mask=0, practiced=false;
  for (const i of worn(items,known)) mask|=i.itemType;
  for (const id of ids) {
    const s=book.entries.get(id);
    if (!(Number.isSafeInteger(id) && id>0) || seen.has(id) || s?.id!==id) return;
    seen.add(id);
    const skill=inqSkillForSchool(s.school), r=db.spells[id];
    if (!skill || !(stats.skills?.[skill]?.training>=2)) continue;
    if (r) tried.add(skill);
    if (!family(s) || !(s.self || s.targets&mask)) continue;
    if (r && r.at>=0 && r.at<=now && now-r.at<3600000 && !r.failStreak &&
        r.success>=.75*r.attempts && r.success<=r.attempts && r.paidSamples>=3 &&
        r.paidSamples<=r.success && r.paidMana>=r.paidSamples) practiced=true;
    const old=cheapest.get(skill);
    if (!old || s.listed<old.listed) cheapest.set(skill,s);
  }
  if (!practiced) return;
  let best;
  for (const [skill,s] of cheapest) {
    if (tried.has(skill) || s.listed<=max || s.listed>2*max) continue;
    if (!best || s.listed<best.listed) best=s;
  }
  if (best?.self) {
    const effects=h.TryGetSelfEnchantments?.();
    if (!Array.isArray(effects) || effects.some(e=>!Number.isInteger(e?.spellId) ||
        e.spellId<=0 || !e.isCooldown && sameEffect(e,best))) return;
  }
  if (best) return {id:best.id,listed:best.listed};
}

function worn(items,known) {
  return items.filter(i=>i.equipMask && i.wcid && known.get(i.guid)?.wcid===i.wcid &&
    [1,2,4,0x100,CASTER].includes(i.itemType));
}

// A formula can accept the caster as well as the selected equipment.
// Only compare those choices on an already due cast with two distinct,
// previously successful items. Never assume which items it will affect.
function coverageTrial(c,book,s,t,items,known,db) {
  const {now}=c,h=c.bot.host,me=h.GetPlayerId?.(),r=db.spells[s.id];
  if (!me || t.target.self || t.travel || t.boost || t.lost || t.renew || s.self ||
      s.kind!==1 || !s.beneficial || !(s.targets>0 && s.seconds>0 && s.seconds<=86400) ||
      !(r?.success>=2) || r.coverage?.until>now || c.bot.combat?.underAttack?.() ||
      checkSpellTarget(h.s,s.id,me,me).verdict!=="pass") return;
  const title=h.TryGetSpellRecord?.(s.id)?.name;
  if (!title || typeof title!=="string" || title.length>120) return;
  const names=new Map();
  const other=[...book.entries.values()].filter(o=>o.id!==s.id && s.category>0 && o.category===s.category);
  for (const item of worn(items,known)) {
    if (!(item.itemType&s.targets) || item.equipMask&(HELD|PRIMARY|SECONDARY)) continue;
    const effects=rowsOf(h,item);
    if (other.some(o=>db.effects[key(o,item)]?.until>now || appraisedEffect(h,item,o.id)) ||
        Array.isArray(effects) && effects.some(e=>e && !e.isCooldown && e.spellId!==s.id && sameEffect(e,s))) return;
    const name=h.TryGetObjectName?.(item.guid) || item.name;
    if (!name || typeof name!=="string" || name.length>120 || /[,\r\n]/.test(name)) continue;
    if (names.has(name)) {names.set(name,null);continue;}
    const prior=db.effects[key(s,item)],p=pin(item);
    const seen=prior && !prior.uncertain && prior.at>=0 && prior.at<=now &&
      prior.until===prior.at+s.seconds*1000 && r.forms?.[p.type]>0 && !waitingOnItem(s,r,p,now);
    names.set(name,seen?p:null);
  }
  const candidates=[...names.values()].filter(Boolean);
  if (candidates.length<2 || !candidates.some(i=>i.guid===t.target.guid && i.wcid===t.target.wcid)) return;
  return {me,spell:s.id,at:now,title,names,seen:new Set()};
}

function coveredMessage(trial,p,e,now) {
  if (!trial || trial.me!==p.target || trial.spell!==p.id || trial.at!==p.sent || p.refused ||
      now<p.sent || now-p.sent>12000 || e.u32!==7 || e.u32b!==7) return;
  const prefix="You cast "+trial.title+" on ";
  if (!e.text.startsWith(prefix)) return;
  const name=e.text.slice(prefix.length).replace(/[.!]$/,"").replace(/^(?:the|your) /i,"");
  const refresh=", refreshing "+trial.title;
  const part=trial.names.get(name.endsWith(refresh)?name.slice(0,-refresh.length):name);
  if (part) trial.seen.add(part);
}

// A cast that timed out on one item says little about a different
// piece of the same type. Keep the longer wait specific to the actual
// spell, target and power, and only after successes on other forms.
function waitingOnItem(s,r,t,now) {
  const form=t.type || 0;
  if (r?.blocked?.[form]>now) return true;
  const row=r?.unverified?.[form], probe=row?.probe;
  return !!(probe && !t.self && !r.forms?.[form] && probe.guid===t.guid && probe.wcid===t.wcid &&
    probe.power===s.power && row.at<=now && probe.until>now && probe.until-row.at<=86400000);
}
function repeatProbe(r,prior,p,target,now) {
  if (!target || target.self || !target.wcid || !target.guid || p.target!==target.guid ||
      p.form!==target.type || !p.ack || p.unsent || p.boost || !(p.power>0) ||
      !(now-p.sent>=12000 && now-p.sent<=20000) || r.forms[p.form] || !(r.success>=3)) return;
  const old=prior?.probe;
  const same=old && old.guid===target.guid && old.wcid===target.wcid && old.power===p.power &&
    prior.at<=now && old.until<=now && now-old.until<10800000;
  const n=same ? Math.min(6,old.n+1) : 1;
  const wait=n<3?0:Math.min(86400000,14400000*2**(n-3));
  return {guid:target.guid,wcid:target.wcid,power:p.power,n,until:now+wait};
}

// Curiosity about personally known beneficial, finite effects only.
// Never infer usefulness from a spell ID, title, target name or school.
// Keep coverage, cost and sampling frequency comparable across builds.
export function practiceChoice(book,h,items,known,stats,db,now,missing,review,short) {
  const mana=stats?.vitals?.[5], me=h.GetPlayerId?.();
  if (!me || !(mana?.current>0 && mana.current>=.8*mana.max)) return;
  let best,high=-Infinity;
  const equipped=worn(items,known);
  const cache=new Map(), groups=progress(book,db,stats,now);
  for (const s of book.entries.values()) {
    if (s.kind!==1 || !s.beneficial || !(s.seconds>0 && s.seconds<=86400) ||
        !Number.isSafeInteger(s.listed) || s.listed<0 || s.listed>mana.current) continue;
    const r=db.spells[s.id];
    if (r?.next>now || short?.has(s.id)) continue;
    const targets=s.self?[{self:true,guid:me}]:equipped.filter(i=>i.itemType&s.targets).map(pin);
    for (const t of targets) {
      const form=t.type || 0;
      if (waitingOnItem(s,r,t,now)) continue;
      const g=groups.get(family(s));
      const ready=other=>other && !short?.has(other.id) && other.listed<=mana.current &&
        !(db.spells[other.id]?.next>now) && !waitingOnItem(other,db.spells[other.id],t,now);
      const preferred=ready(g?.next)?g.next:ready(g?.proven)?g.proven:undefined;
      // A different item enchantment may be absent from the registry.
      // Keep our own duration estimate across versions of the same effect.
      if (g && g.known.some(other=>other.id!==s.id && db.effects[key(other,t)]?.until>now)) continue;
      const window=windowFor(h,s,t,db,now,cache,missing,review);
      // Do not start a tool change if the timer will run out mid-swap.
      if (!window || window.renew && window.renew<10) continue;
      if (window.renew && preferred?.power>s.power) continue;
      const n=r?.attempts || 0;
      const reliable=((r?.success || 0)+1)/(n-(r?.uncertain || 0)+2);
      const familiar=r?.forms?.[form] || 0;
      // Changing the held implement can also empty a second hand. Prefer
      // compatible pieces whose location stays stable across that switch.
      const stable=!(t.mask&(HELD|PRIMARY|SECONDARY));
      const priority=preferred?.id===s.id && (g.next===s || g.known.length>1)?3:0;
      const utility=priority+2*reliable+2/(1+n)+(s.self?1:0)+Math.min(1,familiar*.5)+
        Math.min(1,s.seconds/1800)-s.listed/Math.max(1,mana.max)-(stable?0:.75);
      if (utility>high) {high=utility; best={spell:s,target:t,...window};}
    }
  }
  return best;
}

// Boost is the client's immediate vital-change type. The beneficiary,
// price and kind must be explicit. A transfer, group cast or timed
// effect cannot qualify. Only an actual receipt tells us which vital.
function restoration(book,h,stats,db,now) {
  const v=stats?.vitals, health=v?.[1], stamina=v?.[3], mana=v?.[5];
  if (![health,stamina,mana].every(p=>p?.max>0 && p.current>0 && p.current<=p.max) ||
      health.current<.8*health.max || stamina.current<.35*stamina.max || mana.current<.8*mana.max) return;
  const need=slot=>slot===1 ? health.current<=.9*health.max && stamina.current>=.45*stamina.max :
    slot===3 && stamina.current<=.6*stamina.max;
  const want=need(1)?1:need(3)?3:0;
  if (!want) return;
  const me=h.GetPlayerId?.();
  if (!me) return;
  let best,high=-Infinity;
  for (const s of book.entries.values()) {
    if (s.kind!==3 || !s.self || !s.beneficial || s.seconds!==0 ||
        !Number.isSafeInteger(s.listed) || !(s.listed>0 && mana.current-s.listed>=.2*mana.max)) continue;
    const r=db.spells[s.id], known=r?.restored;
    if (r?.next>now || (known ? !need(known.vital) : stamina.current<.45*stamina.max)) continue;
    if (stamina.current<.45*stamina.max && !(known?.vital===3 &&
        stamina.current+known.points/known.samples>=.45*stamina.max)) continue;
    // Below the ordinary supply threshold, only a demonstrated match
    // can take a turn. Compare effective points per mana, including
    // failed attempts and capping the possible benefit by the deficit.
    const vital=known?.vital || want, pool=v[vital];
    const cost=r?.paidSamples ? r.paidMana/r.paidSamples : s.listed;
    const score=known ? 1+Math.min(pool.max-pool.current,known.points/known.samples)*
      (known.samples+1)/((r.attempts+2)*Math.max(1,cost)) : 1/(1+(r?.attempts || 0)+s.listed/mana.max);
    if (score>high) {best={spell:s,target:{self:true,guid:me},boost:vital};high=score;}
  }
  return best;
}

// Making main-pack room never sells or drops anything. Only an identified
// ordinary spare goes into a side pack in the player's own inventory.
function space(items,known,room) {
  const pack=room?.packs?.find(p=>p.guid && p.free>0 && items.some(i=>i.guid===p.guid &&
    i.requiresBackpackSlot && i.itemsCapacity>0 && i.containerId===0 && !i.equipMask));
  if (!pack) return;
  for (const i of items) {
    const a=known.get(i.guid);
    if (!i.containerId && !i.equipMask && i.wcid && !i.requiresBackpackSlot &&
        a?.wcid===i.wcid && a.flags!=null && !a.protectedItem && [1,2,4].includes(i.itemType) &&
        a.validLocations && !a.role) return {spare:pin(i),pack:pack.guid};
  }
}

// A shortage opens a bounded opportunity for ordinary XP investment.
// The standard client associates a spell school with a sheet skill.
// Only recent, personally attempted spells can support a request, and
// only trained skills can receive XP. This path cannot train a skill.
export function practiceNeeds(db,book,stats,now) {
  const weights={}, samples=new Map();
  let costly=0, debt=0;
  for (const [id,r] of Object.entries(db.spells)) {
    if (now<r.at || now-r.at>3600000) continue;
    const s=book.entries.get(+id);
    if (!s) continue;
    const skill=inqSkillForSchool(s.school), row=stats.skills?.[skill];
    if (skill && row?.training>=2) {
      const a=samples.get(skill) || {miss:0,success:0,latest:0};
      a.miss+=r.fizzles || 0; a.success+=r.success;
      if (r.fizzles) {
        r.lastFizzle ??=r.at;
        a.latest=Math.max(a.latest,r.lastFizzle);
      }
      samples.set(skill,a);
    }
    if (r.success && s.listed>0 && stats.vitals?.[5]?.max>0) {
      const use=r.paidSamples>0?r.paidMana/r.paidSamples:s.listed;
      if (use>.5*stats.vitals[5].max) {costly+=r.success; debt=Math.max(debt,use);}
    }
  }
  const goals=db.goals ??= {};
  for (const [skill,a] of samples) {
    if (!a.miss || a.miss+a.success<2 || now-a.latest>3600000) continue;
    const row=stats.skills[skill], key="skills:"+skill;
    // Observe again after a few ranks. Old misses cannot fund an
    // unlimited number of raises, including across a restart.
    if (!goals[key] || goals[key].at<a.latest) {
      const pressure=a.miss/(a.miss+a.success);
      goals[key]={at:a.latest,until:row.ranks+Math.ceil(pressure*10),priority:1+pressure};
    }
    if (row.ranks<goals[key].until) weights[key]=goals[key].priority;
  }
  if (costly>=2 && stats.vitals[5].max<debt*2 ||
      [...progress(book,db,stats,now).values()].some(g=>g.capacity)) weights["vitals:5"]=1;
  return weights;
}

export function magicPractice(c,book,issue,request,materials) {
  const {memory:m,emit}=c, {host:h}=c.bot;
  const db=m.magic ??= {spells:{},effects:{},tools:{},next:0};
  const travel=travelSpells(c,book,db);
  let inspectAfter=c.now+12000, modeAt=-Infinity, modeCount=0, desired, lastBlock;
  let stowAt=-Infinity, stowSlots=0;
  const busy=()=>!!m.practice;
  const abort=reason=>{
    if (!m.practice) return;
    m.practice.stop ??=reason;
    m.practice.returning=true;
  };
  abort("interrupted");
  function end(reason) {
    const t=m.practice;
    if (!t) return;
    emit("practice-end",{reason,stop:t.stop,ms:c.now-t.at,changed:!!t.changed});
    delete m.practice;
    db.next=Math.max(db.next,c.now+(reason==="restored"?45000:300000));
    inspectAfter=db.next;
  }
  function block(reason) {
    if (lastBlock!==reason) {emit("practice-deferred",{reason}); lastBlock=reason;}
    return false;
  }
  // When walking keeps reserves just short, allow a quiet recovery. This
  // owns no gear or combat slot. Discard the candidate and look again
  // from scratch once rested, or let an interruption cancel the pause.
  const missing=new Map();
  // Object identifications are snapshots. A login during an enchantment
  // can leave the last positive reading in the client past its duration.
  // Share the normal assessment channel and keep this throttle local.
  const rechecked=new Map();
  let trial;
  let checking;
  function refresh(check) {
    const {spell,target}=check, guid=target.guid;
    const ids=h.TryGetKnownSpells?.();
    if (!Array.isArray(ids) || !ids.includes(spell.id)) return;
    const sent=request(guid,"effect:"+guid,60000);
    if (sent==null) return;
    rechecked.set(guid,c.now);
    if (sent) checking={...check,at:c.now};
  }
  let recovery, restAfter=0, refillAfter=inspectAfter;
  // Only the quiet wait owns this time. A stale plan, gear change or
  // actual cast cannot extend the passive regeneration sample.
  const waiting=()=>!!(recovery && !busy() && !m.pending && recovery.last<=c.now &&
    c.now-recovery.last<=2000);
  function replenish(items,known) {
    if (busy() || m.pending || c.now<refillAfter || c.now<db.next) return false;
    refillAfter=c.now+5000;
    const care=restoration(book,h,c.stats,db,c.now);
    return !!care && !!h.TryGetKnownSpells?.()?.includes(care.spell.id) && plan(items,known,true,false,care);
  }
  function plan(items,known,rested=true,recalling=false,care) {
    if (recovery && !recalling && !care) {
      const stamina=c.stats?.vitals?.[3]?.current;
      if (stamina>recovery.high) {recovery.high=stamina; recovery.gain=c.now;}
      const ended=c.now-recovery.last>2000 || c.now-recovery.at>=24000 || c.now-recovery.gain>=10000;
      recovery.last=c.now;
      if (!ended && !rested) return true;
      emit("practice-rest",{ms:c.now-recovery.at,before:recovery.before,after:stamina,rested});
      recovery=undefined; inspectAfter=c.now;
    }
    if (busy() || !recalling && !care && c.now<inspectAfter || c.now<db.next || !book.entries.size || m.pending ||
        !canPractice(h)) return false;
    inspectAfter=c.now+10000;
    for (const [id,at] of rechecked) if (c.now-at>=300000) rechecked.delete(id);
    let check;
    function consider(spell,target,until) {
      if (!request || !rested || check || rechecked.size>=32 || rechecked.has(target.guid) ||
          !(db.spells[spell.id]?.success>0) || !Number.isSafeInteger(target.guid) || target.guid<=0) return;
      const rows=rowsOf(h,target);
      if (Array.isArray(rows) && rows.every(e=>Number.isSafeInteger(e?.spellId) &&
          e.spellId>0 && !sameEffect(e,spell)))
        check={spell,target,until};
    }
    const choice=recalling ? travel.recall() : care || travel.link() ||
      practiceChoice(book,h,items,known,c.stats,db,c.now,missing,consider,materials?.stillShort(c.now,items));
    if (!choice && check) refresh(check);
    if (!choice) return !recalling && block("no-ready-effect");
    if (choice.renew && !rested) return false;
    const selected=chooseTool(items,known,c.stats,db.tools,choice.travel?null:choice.spell,
      m.training?.practice?.since ?? 0,c.now);
    const tool=selected?.item;
    if (!tool) return block("no-ready-tool");
    const primary=items.filter(i=>i.equipMask&PRIMARY);
    if (!tool.equipMask && (primary.length>1 || items.some(i=>i.itemType===1 && i.equipMask===SECONDARY)))
      return block("multiple-weapons");
    const old=primary[0];
    if (!tool.equipMask && old && (!usable(old,known,c.stats) ||
        !(known.get(old.guid).validLocations&old.equipMask))) return block("restore-uncertain");
    const original=tool.equipMask?null:old && pin(old);
    const extra=!tool.equipMask && items.find(i=>i.equipMask===SECONDARY);
    if (extra && (!usable(extra,known,c.stats) || !(known.get(extra.guid).validLocations&SECONDARY)))
      return block("second-hand-uncertain");
    const companion=extra?pin(extra):null;
    const room=h.TryGetPackRoom?.();
    const slots=tool.equipMask?0:(old?1:0)+(companion?1:0)+(tool.containerId?1:0);
    if (slots>0 && (!(room?.freeItemSlots>=slots) || room.main?.free==null ||
        room.main.free<slots && (!space(items,known,room) || !h.MoveItemToContainer))) {
      // The ordinary pack manager can merge on this tick only. Do not
      // reserve a spell or save an equipment change across the transfer.
      if (rested && !care && !recalling && !choice.travel && room?.freeItemSlots>=slots &&
          Number.isSafeInteger(room.main?.free) && room.main.free>=0 && room.main.free<slots) {
        stowAt=c.now;
        stowSlots=slots;
      }
      return block("no-space");
    }
    if (!rested) {
      if (c.now<restAfter) return false;
      const stamina=c.stats?.vitals?.[3]?.current;
      restAfter=c.now+300000;
      recovery={at:c.now,last:c.now,gain:c.now,high:stamina,before:stamina};
      return true;
    }
    const {spell:s,target}=choice;
    if (care) recovery=undefined;
    const timing=care?{boost:care.boost}:choice.renew?{renew:choice.renew}:choice.lost?{lost:true}:{};
    m.practice={at:c.now,id:s.id,target,original,companion,tool:pin(tool),slots,stage:"prepare",...timing,
      ...(choice.travel && {travel:choice.travel})};
    modeCount=0; modeAt=-Infinity; desired=undefined; lastBlock=undefined;
    emit("practice-start",{spell:s.id,listed:s.listed,self:!!target.self,form:target.type,mask:target.mask,...timing,
      equipped:!!tool.equipMask,slots,modifier:known.get(tool.guid)?.conversion,
      ...(selected.comparison && {comparison:selected.comparison}),
      ...(choice.travel && {travel:choice.travel})});
    return true;
  }
  function changeMode(mode,t) {
    if (h.GetCurrentCombatMode()===mode) {desired=undefined; modeCount=0; return true;}
    if (desired!==mode) {desired=mode; modeCount=0; modeAt=-Infinity;}
    if (c.now-modeAt<2200) return false;
    if (modeCount>=2) {
      if (t.returning) end("mode-unconfirmed");
      else abort("mode-unconfirmed");
      return false;
    }
    modeAt=c.now; modeCount++;
    h.ChangeCombatMode(mode);
    return false;
  }
  function change(kind,p,mask,stage,send,extra={}) {
    const t=m.practice;
    t.stage=stage;
    issue({kind,magic:true,change:"practice",step:stage,guid:p.guid,wcid:p.wcid,mask,
      key:"practice:"+stage,...extra},send);
  }
  function restore(t,items,known) {
    if (!changeMode(PEACE,t)) return;
    const tool=find(items,t.tool), old=find(items,t.original);
    if (t.retryAt>c.now) return;
    if (!t.tool.mask && tool?.equipMask===HELD) {
      if (!(h.TryGetPackRoom?.()?.main?.free>0)) return end("no-restore-space");
      return change("unwear",t.tool,HELD,"put-back",()=>h.UnwieldItem(tool.guid));
    }
    const first=t.original && old?.equipMask!==t.original.mask;
    const expected=first?t.original:t.companion;
    const piece=find(items,expected);
    if (!expected || piece?.equipMask===expected.mask) return end("restored");
    if (piece?.equipMask || items.some(i=>i.equipMask&(first?PRIMARY|HELD:SECONDARY|HELD))) return end("occupied");
    if (!piece || !usable(piece,known,c.stats)) {
      t.checkAt ??= c.now;
      if (c.now-t.checkAt>=8000) end("restore-unavailable");
      return;
    }
    change("equip",expected,expected.mask,first?"restore":"restore-secondary",
      ()=>h.WieldItem(piece.guid,expected.mask));
  }
  function step(items,known,safe) {
    const t=m.practice;
    if (!t || m.pending) return;
    if (!safe) abort("pressure");
    if (c.now-t.at>30000) abort("deadline");
    if (t.returning) return restore(t,items,known);
    const s=book.entries.get(t.id), tool=find(items,t.tool), old=find(items,t.original);
    if (!s || !tool || !usable(tool,known,c.stats) || t.original && !old) return abort("changed");
    if (t.travel && !travel.valid(t,s)) return abort("travel-changed");
    if (t.boost) {
      const current=restoration(book,h,c.stats,db,c.now);
      if (current?.spell!==s || current.boost!==t.boost) return abort("no-longer-needed");
    }
    if (tool.equipMask!==HELD) {
      if (!changeMode(PEACE,t)) return;
      if (tool.equipMask || items.some(i=>i.equipMask&HELD)) return abort("occupied");
      const room=h.TryGetPackRoom?.();
      if (t.stage==="prepare" || t.stage==="space") {
        if (!(room?.main?.free>=t.slots)) {
          const more=space(items,known,room);
          if (!more || (t.moves || 0)>=t.slots) return abort("no-space");
          t.moves=(t.moves || 0)+1;
          return change("repack",more.spare,0,"space",
            ()=>h.MoveItemToContainer(more.spare.guid,more.pack,0),{pack:more.pack});
        }
      }
      if (old?.equipMask===t.original?.mask && old) {
        if (!(room?.main?.free>0) || !usable(old,known,c.stats)) return abort("restore-uncertain");
        return change("unwear",t.original,t.original.mask,"stow",()=>h.UnwieldItem(old.guid));
      }
      if (items.some(i=>i.equipMask&PRIMARY)) return abort("occupied");
      if (tool.containerId && !(room?.main?.free>0)) return abort("no-space");
      return change("equip",t.tool,HELD,"ready",()=>h.WieldItem(tool.guid,HELD));
    }
    if (!changeMode(MAGIC,t)) return;
    const mana=c.stats?.vitals?.[5]?.current, target=t.target;
    if (!(mana>=s.listed) || !h.TryGetKnownSpells?.()?.includes(s.id)) return abort("no-longer-needed");
    if (!t.travel && !t.boost) {
      const current=windowFor(h,s,target,db,c.now,new Map(),missing);
      if (!current || !!current.renew!==!!t.renew || current.renew>t.renew ||
          !!current.lost!==!!t.lost) return abort("no-longer-needed");
    }
    const piece=!target.self && find(items,target);
    const stowed=piece && !piece.equipMask &&
      (piece.guid===old?.guid || piece.guid===find(items,t.companion)?.guid);
    if (!t.travel && (target.self ? target.guid!==h.GetPlayerId() :
        !piece || !(piece.itemType&s.targets) ||
        piece.equipMask!==target.mask && !stowed)) return abort("target-changed");
    trial=coverageTrial(c,book,s,t,items,known,db);
    if (!h.tryClaimCast(OWNER)) return abort("busy");
    t.stage="cast";
    const recipient=trial?.me ?? target.guid;
    issue({kind:"cast",key:"practice:cast",magic:true,id:s.id,target:recipient,self:!!target.self,
      ...(trial && {coverage:true}),
      tool:t.tool.wcid,modifier:known.get(t.tool.guid)?.conversion,
      form:target.type || 0,before:mana,listed:s.listed,seconds:s.seconds,
      ...(t.boost && {boost:t.boost,pools:{1:c.stats.vitals[1].current,3:c.stats.vitals[3].current}}),
      school:s.school,power:s.power,...(t.travel && {travel:t.travel}),...(t.renew && {renew:t.renew})},
      ()=>h.CastSpellAt(recipient,s.id));
    if (!m.pending) h.releaseCast?.(OWNER);
  }
  function event(e) {
    if (checking && (c.now<checking.at || c.now-checking.at>5000)) checking=undefined;
    if (checking && e.kind===K.OBJECT_APPRAISED && e.u32===checking.target.guid) {
      const {spell,target,at,until}=checking;
      checking=undefined;
      const a=h.TryGetObjectAppraisal?.(target.guid);
      if (a?.identifySuccess && a.guid===target.guid && (a.wcid==null || a.wcid===target.wcid))
        emit("equipment-review",{spell:spell.id,form:target.type,lateMs:at-until,
          listed:appraisedEffect(h,target,spell.id,a)});
    }
    const p=m.pending;
    if (p?.kind!=="cast" || p.interrupted || !m.practice) return;
    if (e.kind===K.OBJECT_APPRAISED && p.examined && p.target===e.u32 &&
        appraisedEffect(h,m.practice.target,p.id)) p.appraised=true;
    // Arrival can follow release of the cast claim. Travel still requires
    // a debit and acknowledgement recorded under this exact claim.
    if (p.travel && e.kind===K.TELEPORT_ARRIVED) return travel.event(p,e);
    if (h.castOwner?.()!==OWNER) return;
    if (p.travel && travel.event(p,e)) return;
    if (e.kind===K.USE_DONE) p.ack=true;
    if (e.kind===K.USE_FAILED) {p.refused=true; p.code=e.u32;}
    if (e.kind===K.VITAL_MANA && Number.isFinite(e.f32) && e.u32<e.f32)
      p.debit=(p.debit || 0)+e.f32-e.u32;
    if (p.travel) return;
    if (p.boost) {
      if (p.refused || !(p.sent<=c.now && c.now-p.sent<=12000)) return;
      const slot=e.kind===K.VITAL_HEALTH?1:e.kind===K.VITAL_STAMINA?3:0;
      if (slot && e.u32>e.f32 && e.f32>=p.pools[slot] && e.u32<=c.stats.vitals[slot].max) {
        const rise=p.rise ??= {};
        rise[slot]=Math.max(rise[slot] || 0,e.u32-e.f32);
      }
    }
    if (e.kind===K.CHAT_RECEIVED && [0,7].includes(e.u32b) && typeof e.text==="string" &&
        e.text.length<=512 && !/[\r\n]/.test(e.text)) {
      // A first-person system receipt may identify an enchanted item
      // before the inventory refresh. Compare only this pending cast.
      const title=h.TryGetSpellRecord?.(p.id)?.name;
      if (p.boost) {
        if (e.u32!==7 || e.u32b!==7) return;
        const line=/^You cast (.+) and restore ([1-9]\d{0,6}) points? of your (health|stamina)\.?$/.exec(e.text);
        if (line && line[1]===title)
          p.restored ??= {vital:line[3]==="health"?1:3,points:Number(line[2])};
        return;
      }
      if (p.coverage) return coveredMessage(trial,p,e,c.now);
      const recipient=p.self?"yourself":h.TryGetObjectName?.(p.target) ||
        find(h.TryGetPlayerInventory?.() || [],m.practice.target)?.name;
      if (title && recipient) {
        const prefix="You cast "+title+" on ";
        if (e.text.startsWith(prefix)) {
          const label=e.text.slice(prefix.length).replace(/^(?:the|your) /i,"");
          if (label.startsWith(recipient) && /^(?:[.!]?|, .+| and .+)$/.test(label.slice(recipient.length)))
            p.message=true;
        }
      }
    }
  }
  function receipt(p,items) {
    if (!m.practice || p.interrupted || p.refused || p.id!==m.practice.id) return false;
    if (p.travel) return p.travel===m.practice.travel &&
      (p.travel==="recall"?!!p.destination:p.travel==="link" && !!p.linked);
    const target=m.practice.target;
    if (p.coverage) {
      if (!trial || trial.spell!==p.id || trial.me!==p.target || p.target!==h.GetPlayerId() ||
          p.sent!==trial.at || c.now<p.sent || c.now-p.sent>12000 || !(p.debit>0) ||
          !(p.ack || c.now-p.sent>=1500) || !Array.isArray(items)) return false;
      trial.confirmed=[...trial.seen].filter(q=>find(items,q)?.equipMask===q.mask);
      return trial.confirmed.some(q=>q.guid===target.guid && q.wcid===target.wcid);
    }
    if (p.boost || m.practice.boost) {
      const v=p.restored, pool=c.stats?.vitals?.[v?.vital];
      return !!(p.boost===m.practice.boost && p.self && target.self && p.target===target.guid &&
        target.guid===h.GetPlayerId() && p.debit>0 && p.sent<=c.now && c.now-p.sent<=12000 &&
        (p.ack || c.now-p.sent>=1500) && v?.points>0 && p.rise?.[v.vital]===v.points &&
        pool?.current>=p.pools[v.vital]+v.points);
    }
    if (!target.self && items && !find(items,target)) return false;
    const rows=rowsOf(h,target);
    const present=Array.isArray(rows) && rows.some(row=>row?.spellId===p.id && !row.isCooldown &&
      (p.renew ? row.casterGuid===h.GetPlayerId() && p.debit>0 && row.isBeneficial &&
        !row.permanent && Number.isFinite(row.remainingS) && row.remainingS>p.renew+5 :
        !row.casterGuid || row.casterGuid===h.GetPlayerId()));
    if (present) p.effect=true;
    if (p.effect || p.message || p.appraised) return !!(p.ack || c.now-p.sent>=1500);
    // An item effect can be absent from the character's registry. Request
    // one post-cast appraisal through the same channel as other inspections.
    if (!target.self && request && !p.examined && (p.ack || p.debit) &&
        c.now-p.sent>=1500 && c.now-p.sent<8500 && !c.bot.combat?.underAttack?.())
      p.examined=!!request(target.guid,"effect:"+target.guid,12000);
    return false;
  }
  function result(p,ok) {
    if (!p.magic) return;
    const t=m.practice;
    if (p.kind==="cast") h.releaseCast?.(OWNER);
    if (!t) return;
    if (p.interrupted) {trial=undefined;return abort("interrupted");}
    if (p.kind!=="cast") {
      if (ok) {t.changed=true; t.retries=0;}
      else if (!t.returning) abort("gear-refused");
      else {
        t.retries=(t.retries || 0)+1; t.retryAt=c.now+1500;
        if (t.retries>=3) end("restore-refused");
      }
      return;
    }
    const r=db.spells[p.id] ??= {attempts:0,success:0,forms:{},blocked:{}};
    // An explicit, unpaid component refusal is evidence about this
    // formula alone. It cannot measure the tool, skill or mana cost,
    // refresh an old success, or prevent other practice after restore.
    if (!ok && p.refused && p.code===0x0400 && !p.unsent && !p.debit && p.id===t.id) {
      const n=Math.min(4,(r.shortage?.n || 0)+1);
      r.at ??=c.now;
      r.next=Math.max(r.next || 0,c.now+Math.min(3600000,600000*2**(n-1)));
      r.shortage={at:c.now,n,until:r.next};
      if (p.travel) travel.result(p,false,r);
      cap(db.spells,96);
      return abort("components");
    }
    if (ok || p.debit>0 || p.refused && !p.unsent) delete r.shortage;
    if (p.coverage && trial?.at===p.sent && trial.me===p.target && trial.spell===p.id) {
      const hits=ok && trial.confirmed || [];
      p.covered=hits.length;
      const q=r.coverage ??= {attempts:0,covered:0};
      q.attempts++;
      q.covered+=hits.length;
      q.until=hits.length>1?c.now:c.now+Math.max(3600000,4*p.seconds*1000);
      for (const piece of hits) if (piece.guid!==t.target.guid)
        db.effects[key(p,piece)]={at:c.now,until:c.now+p.seconds*1000};
      trial=undefined;
    }
    const implement=db.tools[toolKey(p.tool,p.modifier)] ??= {attempts:0,success:0,failures:0,listed:0,spent:0};
    r.at=implement.at=c.now;
    r.attempts++; implement.attempts++;
    recordCost(implement,p,ok,m.training?.practice?.since ?? 0,c.now);
    if (p.travel) travel.result(p,ok,r);
    if (p.debit>0) {
      r.mana=(r.mana || 0)+p.debit;
      r.metered=(r.metered || 0)+1;
    }
    if (ok) {
      r.success++; implement.success++;
      r.forms[p.form]=(r.forms[p.form] || 0)+1;
      if (r.unverified) delete r.unverified[p.form];
      delete r.blocked[p.form];
      r.failStreak=0;
      r.next=c.now+60000;
      if (p.debit>0) {
        implement.listed+=p.listed; implement.spent+=p.debit;
        implement.metered=(implement.metered || 0)+1;
        r.paidMana=(r.paidMana || 0)+p.debit;
        r.paidSamples=(r.paidSamples || 0)+1;
      }
      if (p.boost) {
        const {vital,points}=p.restored;
        if (r.restored?.vital!==vital) r.restored={vital,points:0,samples:0};
        r.restored.points+=points;
        r.restored.samples++;
      } else if (!p.travel) {
        const k=key(p,t.target), previous=db.effects[k];
        if (p.self && previous && !previous.uncertain && c.now>=previous.until) {
          const late=Math.min(180000,p.seconds*100,c.now-previous.until);
          r.leadMs=Math.round(r.leadMs>0 ? .75*r.leadMs+.25*late : late);
        }
        db.effects[k]={at:c.now,until:c.now+p.seconds*1000,...(p.self && p.effect && {seen:true})};
        if (p.self) missing.delete(p.id);
      }
    } else {
      const uncertain=!p.refused && (p.ack || p.debit>0);
      if (p.debit>0 && r.unverified?.[p.form]) delete r.unverified[p.form].probe;
      if (uncertain) implement.uncertain=(implement.uncertain || 0)+1;
      else implement.failures++;
      // An acknowledgement without a target effect or observable cost
      // says little about the spell on other equipment. Back off on that
      // form after repeated inconclusive trials. Never assume it landed.
      if (p.coverage && p.code!==0x0402) {
        // The alternate target failed. Leave the ordinary item eligible.
        r.next=c.now+60000;
      } else if (uncertain && !p.travel && !p.self && p.form && !p.debit) {
        const forms=r.unverified ??= {};
        const last=forms[p.form];
        const count=last && c.now-last.at<10800000 ? Math.min(4,last.count+1) : 1;
        const probe=p.id===t.id && repeatProbe(r,last,p,t.target,c.now);
        forms[p.form]={at:c.now,count,...(probe && {probe})};
        if (count>=2) r.blocked[p.form]=c.now+Math.min(7200000,Math.max(p.seconds*1000,300000)*2**(count-1));
        r.next=c.now+60000;
      } else {
        r.failStreak=Math.min(6,(r.failStreak || 0)+1);
        r.next=c.now+Math.min(1800000,90000*2**(r.failStreak-1));
      }
      if (p.code===0x0402) {r.fizzles=(r.fizzles || 0)+1; r.lastFizzle=c.now;}
      if (p.code===0x0400) r.next=Math.max(r.next,c.now+600000);
      if (!p.travel && !p.coverage && p.refused && p.form && ![0x400,0x401,0x402,0x1d].includes(p.code))
        r.blocked[p.form]=c.now+300000;
      if (uncertain) {
        r.uncertain=(r.uncertain || 0)+1;
        if (!p.travel && !p.renew && !p.boost && !p.coverage)
          db.effects[key(p,t.target)]={at:c.now,until:c.now+p.seconds*1000,uncertain:true};
      }
    }
    cap(db.spells,96); cap(db.tools,16); cap(db.effects,128);
    abort(ok?"confirmed":p.refused?"refused":"unconfirmed");
  }
  return {plan,replenish,step,busy,waiting,event,receipt,result,abort,travel,
    needsMainSlot:main=>stowAt===c.now && Number.isSafeInteger(main) && main>=0 && main<stowSlots,
    first:(items,known)=>firstLesson(book,h,items,known,c.stats,db,c.now),
    needs:()=>practiceNeeds(db,book,c.stats,c.now)};
}
