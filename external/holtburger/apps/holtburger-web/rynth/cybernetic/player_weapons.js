// Only the damage labels emitted by the client. Mixed labels, unknown
// flags and health/stamina changes have no single weapon attribution.
import { meets } from "./armor.js";

const flags=new Map([["slashing",1],["piercing",2],["bludgeoning",4],["cold",8],
  ["fire",16],["acid",32],["electric",64],["nether",1024]]);
const hand=0x100000, kinds=0x47f, life=6*3600000;
const integer=n=>Number.isSafeInteger(n) && n>0;
const mask=n=>integer(n) && n<=kinds && !(n&~kinds) ? n : 0;
export const hitType=label=>flags.get(label);

// Scale the item's disclosed burden against the actual carried load.
// Reserve room for healing and later changes in strength.
export function lightEnough(h,weight) {
  return canAddWeight(h.TryGetEncumbrance?.(),h.TryGetBurden?.(),weight);
}
export function canAddWeight(total,load,weight) {
  if (!Number.isSafeInteger(weight) || weight<0) return false;
  return integer(total) && Number.isFinite(load) && load>0 && (load+.5)*(1+weight/total)<=85;
}

export function meanDamage(row,stats) {
  return row?.itemType===1 && row.validLocations&hand && stats?.skills?.[row.skill]?.training>=2 &&
    row.damage>0 && Number.isFinite(row.damage) && row.variance>=0 && row.variance<=1 ?
    row.damage*(1-row.variance/2) : 0;
}

function trialReady(row,stats,restored=false) {
  return row?.flags!=null && (!row.protectedItem || restored) && !row.role && !row.lesson && !!mask(row.damageType) &&
    integer(row.guid) && integer(row.wcid) && meanDamage(row,stats)>0 && meets(row.requirements,stats) &&
    integer(stats.skills[row.skill].current);
}

// A different damage option can be worth carrying even if it is not
// a general upgrade. Compare with what this character can use now.
// Keep the search finite even when every find rolls a different mix.
export function addsCoverage(row,items,known,stats) {
  if (!trialReady(row,stats)) return false;
  let covered=0, top=0, carried=0;
  for (const item of items) {
    if (item.itemType!==1) continue;
    const w=known.get(item.guid);
    if (!item.equipMask && ++carried>=5) return false;
    if (!w || w.guid!==item.guid || w.wcid!==item.wcid) return false;
    if (w.skill!==row.skill || !meanDamage(w,stats)) continue;
    if (!item.equipMask && !trialReady(w,stats)) continue;
    covered|=mask(w.damageType);
    top=Math.max(top,meanDamage(w,stats));
  }
  return top>0 && !!(row.damageType&~covered) && meanDamage(row,stats)>=.55*top;
}

function sameBand(r,s,now) {
  return r && now>=r.at && now-r.at<life && r.skill===s.id && r.power===s.power && integer(s.value) &&
    Math.abs(s.value-r.value)<=Math.max(2,r.value*.12);
}

// Save one observation per engagement, irrespective of swing count.
// Clip the upper tail, cap history and let the older fights expire.
// A small neutral prior keeps a lone protection effect from deciding
// future fights. These ratios measure results, never immunity.
function add(table,key,s,now,ratio,hits) {
  let r=table[key];
  if (!sameBand(r,s,now)) table[key]=r={skill:s.id,value:s.value,n:0,total:0,
    ...(s.power!=null && {power:s.power})};
  if (r.n>=6) {
    r.n=3;
    r.total=Math.round(r.total/2);
  }
  r.n++;
  r.total+=ratio;
  r.hits=hits;
  r.last=ratio;
  r.at=now;
  return r;
}

export function weaponStudy(c,held) {
  const recent=new Map();
  let prepared, restore, lastView;
  let contacts=0, bouts=0, zeros=0, modified=0;
  const power=()=>c.bot?.combat?.meleePower;
  let proven, filtered;
  // Gear protected from ordinary replacement can still be a usable
  // main hand. Only trust the exact piece re-equipped after practice
  // in this session and recheck requirements. Never relax sale rules.
  const restored=w=>!!(proven && proven.guid===w?.guid && proven.wcid===w.wcid &&
    proven.skill===w.skill && proven.type===w.damageType && c.now>=proven.at && c.now-proven.at<life);
  const usableNow=w=>trialReady(w,c.stats,restored(w));
  function rejected(reason) {
    filtered ??= {};
    filtered[reason]=Math.min(65535,(filtered[reason] || 0)+1);
  }
  // Count ordinary contacts in place. Send one compact summary per
  // survey when something changed, without recording every swing.
  function summary(items,known) {
    const w=held();
    let carried=0, usable=0, kinds=0;
    for (const i of items) if (i.itemType===1) {
      carried++;
      const row=known.get(i.guid);
      if (row?.wcid!==i.wcid || !usableNow(row)) continue;
      usable++;
      kinds|=row.damageType;
    }
    const view={carried,usable,kinds,...(w?.itemType===1 && {
      type:mask(w.damageType),skill:w.skill,mean:Math.round(10*meanDamage(w,c.stats))/10,
      ready:usableNow(w),...(w.protectedItem && {protected:true}),...(restored(w) && {restored:true})})};
    const key=JSON.stringify(view);
    if (!contacts && !filtered && key===lastView) return;
    lastView=key;
    const report={...view,contacts,bouts,zeros,...(modified && {modified}),...(filtered && {filtered})};
    filtered=undefined;
    contacts=bouts=zeros=modified=0;
    return report;
  }
  function opponent(p) {
    const old=c.memory.types?.[p?.wcid];
    if (old?.variable || !integer(p?.wcid)) return;
    if (integer(p.level)) return p.level;
    if (integer(p.estimate) && p.estimate===old?.level &&
        old.at<=c.now && c.now-old.at<86400000) return p.estimate;
  }
  function start(p,mode) {
    if (mode!==2 || !opponent(p)) return;
    const w=held(), seen=meanDamage(w,c.stats);
    if (!seen || w.equipMask!==hand || !mask(w.damageType) || !integer(w.guid) || !integer(w.wcid)) return;
    const value=c.stats.skills[w.skill].current;
    if (integer(value)) return {id:w.skill,value,guid:w.guid,wcid:w.wcid,mean:seen,mask:w.damageType,
      foe:opponent(p),power:power(),hits:0,total:0};
  }
  function current(s) {
    const w=held();
    return w && w.guid===s.guid && w.wcid===s.wcid && w.equipMask===hand &&
      w.damageType===s.mask && w.skill===s.id && meanDamage(w,c.stats)===s.mean &&
      c.stats.skills[s.id]?.current===s.value && power()===s.power;
  }
  function hit(f,a) {
    const s=f.weapon;
    if (a.mode!=="melee" || a.critical || !Number.isSafeInteger(a.damage) || a.damage<0) return;
    if (!s) return rejected("unread");
    if (s.skip) return;
    if (!a.element) return rejected("untyped");
    if (c.bot.combat.locked!==f.guid) return rejected("unlocked");
    if (!(a.element&s.mask) || s.element && s.element!==a.element ||
        s.hits && s.condition!==a.condition || !current(s)) {
      s.skip=true; return rejected("changed");
    }
    if (s.hits>=12) return;
    s.element=a.element;
    s.condition=a.condition;
    s.hits++;
    s.total+=a.damage;
  }
  function finish(f,result,row,base) {
    const s=f.weapon,now=c.now;
    if (!s?.hits || s.skip) return;
    if (f.switched || f.split || f.openingGroup!==1 || f.group!==1 ||
        f.mode!==2 || (f.enemy || row.enemy || s.foe)!==s.foe || f.level!==c.stats?.level || !current(s) ||
        c.memory.types?.[f.wcid]?.variable || !(result==="wins" || result==="retreats") ||
        recent.get(f.guid)>now-120000) return rejected("mixed");
    if (recent.size>=64) recent.delete(recent.keys().next().value);
    recent.set(f.guid,now);
    const ratio=Math.min(400,Math.round(100*s.total/(s.mean*s.hits)));
    // A persistent attack effect can accompany every clean swing for
    // a whole session. Compare only like with like. No damage formula
    // or assumed bonus enters either baseline.
    const key=s.condition ? "modifiedStrikes" : "strikes";
    const r=add(row[key] ??= {},s.element,s,now,ratio,s.hits);
    r.enemy=s.foe;
    add(base[key] ??= {},s.element,s,now,ratio,s.hits);
    if (s.condition) {
      base.lastModified=true;
      modified+=s.hits;
    } else delete base.lastModified;
    contacts+=s.hits;
    bouts++;
    if (!s.total) zeros++;
  }

  function choice(p,items,known,blocked) {
    const now=c.now,stats=c.stats,db=c.memory.encounters;
    const foe=opponent(p);
    if (!foe ||
        !db || blocked("wear:"+hand) || blocked("compare-weapon")) return;
    const row=db.profiles?.[p.wcid+"/2"], w=held();
    const base=db.baselines?.[2], key=base?.lastModified ? "modifiedStrikes" : "strikes";
    const strikes=row?.[key];
    if (!strikes || row.enemy && row.enemy!==foe || !usableNow(w) || w.equipMask!==hand ||
        !items.some(i=>i.guid===w.guid && i.wcid===w.wcid && i.equipMask===hand) ||
        items.some(i=>i.guid!==w.guid && (i.equipMask&hand || i.itemType===1 && i.equipMask))) return;
    const skill={id:w.skill,value:stats.skills[w.skill].current,power:power()};
    const typical=base?.[key];
    let sum=0,n=0;
    for (const r of Object.values(typical || {})) if (sameBand(r,skill,now)) {
      sum+=r.total;
      n+=r.n;
    }
    // Compare damage per printed point to the character's recent
    // returns. Seed with one neutral fight for a new character.
    const prior=(sum+100)/(n+1);
    function estimate(item) {
      const type=item.damageType;
      let least, most, count=0, attempts=0, weak=false;
      for (const bit of flags.values()) if (type&bit) {
        const r=strikes[bit];
        const seen=sameBand(r,skill,now) && (r.enemy || row.enemy)===foe;
        const value=seen ? (r.total+prior)/(r.n+1) : prior;
        least=Math.min(least ?? value,value); most=Math.max(most ?? value,value);
        if (seen) {
          attempts++;
          count+=r.n;
          if (r.n>=2 && r.total/r.n<.58*prior || r.hits>=2 && r.last===0) weak=true;
        }
      }
      return {item,count,weak,attempts,score:meanDamage(item,stats)*(least+most)/2};
    }
    const worn=estimate(w);
    if (!worn.count) return;
    let best=worn, reason;
    for (const item of items) {
      if (item.equipMask || item.itemType!==1 || blocked("equip:"+item.guid)) continue;
      const next=known.get(item.guid);
      if (next?.skill!==w.skill || next.wcid!==item.wcid || next.guid!==item.guid ||
          next.equipMask || next.damageType===w.damageType || !usableNow(next)) continue;
      const alt=estimate(next);
      // A promising first alternative gets a second independent
      // comparison even if ordinary upkeep re-equipped the old weapon.
      const explore=worn.weak && !(next.damageType&w.damageType) && (!alt.attempts ||
        alt.count===1 && alt.score>1.2*worn.score && !alt.weak);
      const better=alt.count>=2 && worn.count>=2 && alt.score>=1.20*worn.score;
      if (!(explore || better) || best!==worn && alt.score<=best.score ||
          explore && meanDamage(next,stats)<.55*meanDamage(w,stats)) continue;
      best=alt; reason=better?"measured":"trial";
    }
    if (best!==worn) return {guid:best.item.guid,wcid:best.item.wcid,mask:hand,comparison:reason,
      forType:p.wcid,fromType:w.damageType,toType:best.item.damageType};
  }
  function sent(order) {
    const w=held();
    prepared={guid:order.guid,at:c.now,before:w && {guid:w.guid,wcid:w.wcid}};
    c.memory.cooldown["compare-weapon"]=c.now+30000;
  }
  // A native wear command can first stow a conflicting piece. If
  // interrupted between those receipts, never leave the slot empty
  // just because the new candidate is cooling down. One local attempt,
  // still requiring the original item in the pack and no new weapon.
  function result(p,ok) {
    if (p.magic && p.kind==="equip" && p.step==="restore" && p.mask===hand) {
      const w=held();
      proven=ok && !p.interrupted && w?.guid===p.guid && w?.wcid===p.wcid &&
        w?.equipMask===hand && trialReady(w,c.stats,true) ?
        {guid:w.guid,wcid:w.wcid,skill:w.skill,type:w.damageType,at:c.now} : undefined;
    }
    if (!p.comparison || p.guid!==prepared?.guid || ok) return;
    if (prepared.before && !p.interrupted) restore={...prepared.before,at:c.now};
    prepared=undefined;
  }
  function recover(items,known) {
    if (!restore) return;
    const target=restore;
    if (c.now<target.at || c.now-target.at>15000 || items.some(i=>i.equipMask&0x2500000)) {
      restore=undefined; return;
    }
    const w=known.get(target.guid);
    if (w?.wcid!==target.wcid || w.equipMask || !usableNow(w) ||
        !items.some(i=>i.guid===target.guid && i.wcid===target.wcid && !i.equipMask)) return;
    restore=undefined;
    return {kind:"equip",key:"equip:"+w.guid,guid:w.guid,wcid:w.wcid,mask:hand,change:"restore"};
  }
  function holdUpgrade() {
    return !!prepared && c.now>=prepared.at && c.now-prepared.at<=45000 && held()?.guid===prepared.guid;
  }
  return {start,hit,finish,choice,sent,holdUpgrade,result,recover,summary};
}
