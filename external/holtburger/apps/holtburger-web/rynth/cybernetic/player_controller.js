import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { portalSpaceActive } from "../portal_gate.js";
import { freshMemory, observe, progress, stage } from "./memory.js";
import { newExperience, observer } from "./learning.js";
import { drivePlayer } from "./player.js";
import { stalledReview } from "./player_economy.js";
import { examineDoor } from "./doors.js";

// UseDone carries an error as USE_FAILED. Standalone WeenieError packets
// instead arrive as system, magic or transient chat with the code in u32.
// Never infer a refusal from free text, player chat or an NPC's dialogue.
const portalErrors=new Map([
  [0x0474,"quest-required"],[0x0446,"quest-expired"],
  [0x04ab,"level-low"],[0x04ac,"level-high"],[0x04a7,"travel-delay"],
  [0x045c,"pk-restricted"],[0x045d,"pk-restricted"],[0x04f3,"pk-restricted"],
  [0x04aa,"access-restricted"],[0x04c4,"guest-required"],[0x04a8,"advocate-required"],
  [0x0466,"account-restricted"],[0x0554,"account-restricted"],[0x0592,"account-restricted"],
  [0x058f,"character-restricted"],[0x0590,"character-restricted"],[0x0591,"vitae-restricted"]
]);

// The web client sends the wire message type and the rendered category
// separately. See chat_category_for_message_type and TransientString.
// Neither a chat channel nor a speaker can authorize a study receipt.
function lessonLine(e) {
  if (e.kind!==K.CHAT_RECEIVED || typeof e.text!=="string" || e.text.length>384 ||
      /[\r\n]/.test(e.text) || !/^(?:you|your|this)\b/i.test(e.text) ||
      !/\b(?:learn|learning|study|read|scroll|spell)\b/i.test(e.text) &&
      !/^you are not trained in [a-z -]{1,64}[!.]?$/i.test(e.text)) return false;
  switch (e.u32b) {
    case 0: return e.u32===0 || e.u32===5;  // system
    case 7: return e.u32===7 || e.u32===17; // magic, spellcasting
    case 8: return e.u32===13;              // advancement
    case 9: return e.u32===0 || e.u32===9;  // transient
    default: return false;
  }
}

// An explicit first-person shortfall can identify a skill on the
// character's own panel. No spell record, minimum rank or price is
// inferred from the line. Missing training can explain a wait in
// the pack but can never authorize a skill purchase.
function studyNotice(c,h,p,e) {
  const first=!p.studyNotice;
  p.studyNotice=true;
  if (/\b(?:skills?|skilled|training|trained|ability|proficient)\b/i.test(e.text)) p.mentionsSkill=true;
  if (/\blevel\b/i.test(e.text)) p.mentionsLevel=true;
  if (!first) {
    delete p.studySkill;
    delete p.untrained;
    return;
  }
  if (!p.mentionsSkill || e.u32b!==0 || c.now-p.sent>4000) return;
  const level=/^you are not (?:skilled|proficient) enough (?:in|with|at) ([a-z -]{1,64}) to (?:learn|study|read) (?:this |the |that )?(?:spell|scroll)[.!]?$/i.exec(e.text);
  const missing=!level && /^you are not trained in ([a-z -]{1,64})[.!]?$/i.exec(e.text);
  if (!level && !missing) return;
  const id=h.TryMatchSkillLabel?.((level || missing)[1]), skill=c.stats?.skills?.[id];
  if (!(Number.isSafeInteger(id) && id>0 && skill)) return;
  if (level && skill.training>=2) p.studySkill=id;
  else if (missing && (skill.training===0 || skill.training===1)) p.untrained=id;
}

// Link one isolated kill to one sheet increment in either packet order.
// Never combine increments. When there are two, a separate balance on
// the same sheet can sometimes distinguish the one matching the kill.
export function awards(commit) {
  let pending, balance, level;
  return (now, count, target, gain, reset=false, sheet, foe, tracked=false) => {
    if (reset || now<pending?.at || count<0 || count>1 || count===1 && !target?.wcid) {
      pending=balance=level=undefined;
      return;
    }
    if (pending && now-pending.at>2500) pending=undefined;
    const next=sheet?.unspentXp;
    const moved=level>0 && level===sheet?.level && Number.isSafeInteger(balance) &&
      balance>=0 && Number.isSafeInteger(next) && next>=0 ? next-balance : undefined;
    balance=next;
    level=sheet?.level;
    // Keep the identity only until the other packet arrives. A different
    // actor breaks attribution even on a tick with no new gain or kill.
    const actor=Number.isSafeInteger(foe) && foe>0 ? foe : undefined;
    if (pending?.nextSheet) {
      // A tracked kill separated two updates. The actor often disappears
      // on death. Another lock or even one intervening read ends the claim.
      const prior=pending;
      pending=undefined;
      if (!count && (!actor || actor===prior.actor) && now>prior.at && now-prior.at<=1000 &&
          gain>0 && moved===gain)
        commit({...prior.kill,gain,at:now,balanceMatch:true,nextSheet:true});
      return;
    }
    if (pending) {
      pending.actor ??= actor;
      if (actor && actor!==pending.actor) pending.changed=true;
      if (!actor || !gain && moved!==0) pending.partial=false;
    }
    if (!count && !gain) return;
    const prior=pending;
    pending=undefined;
    if (prior?.changed) return;
    if (prior?.kill) {
      if (!count && gain>0) commit({...prior.kill,gain,at:now});
      return;
    }
    if (prior && count && (gain>0 || prior.mismatch)) {
      // Only an uninterrupted lock, a separately tracked win and a
      // matching balance change can distinguish the second payment. A
      // known mismatch before the kill cannot stand in for that payment.
      if (tracked && prior.partial && now>prior.at) {
        if (gain>0 && moved===gain) commit({...target,gain,at:now,balanceMatch:true});
        else if (!gain && moved===0) pending={kill:{...target},actor,at:now,nextSheet:true};
      }
      return;
    }
    if (count) {
      const amount=prior?.gain ?? gain;
      if (amount>0) commit({...target,gain:amount,at:now});
      else pending={kill:{...target},actor,at:now};
    } else if (!prior && gain>0) {
      pending={gain,actor,at:now,mismatch:moved!=null && moved!==gain,
        partial:!!actor && moved>0 && moved<gain};
    }
  };
}

// Private character sheet, sampled on change. Keep bulky skill rows out of
// the frequent movement samples, and distinguish a missing spellbook API.
export function sheetObserver(h,emit) {
  let next=0, signature;
  return (now,sheet)=>{
    if (now<next || !sheet?.skills) return;
    next=now+15000;
    const skills=[];
    for (const [id,row] of Object.entries(sheet.skills)) {
      if (skills.length===128) break;
      if (!(+id>0 && Number.isSafeInteger(+id) && Number.isInteger(row?.training))) continue;
      skills.push([+id,row.training,row.base,row.current,row.ranks]);
    }
    if (!skills.length) return;
    const credits=h.TryGetSkillCredits?.() ?? null;
    const known=h.has?.("GetKnownSpells")===false ? null : h.TryGetKnownSpells?.()?.length ?? null;
    const key=JSON.stringify([sheet.level,credits,known,skills.map(([id,t])=>[id,t])]);
    if (key!==signature) {
      signature=key;
      emit("capabilities",{level:sheet.level,credits,known,skills});
    }
    // Keep current ranks and temporary bonuses in the latest save only.
    return {level:sheet.level,credits,known,skills,at:now};
  };
}

export function installController(bot, options) {
  const {host:h,kernel,combat}=bot;
  const m=options.memory || freshMemory(options.seed);
  // Old saves could contain duplicate notices in one played tick.
  // Normalize only the short safety window. Historical life numbers
  // still identify previous crossings, claims and expedition results.
  if (Array.isArray(m.recentDeaths) && m.recentDeaths.length>1)
    m.recentDeaths=[...new Set(m.recentDeaths)];
  const events=[];
  let emitted=0, skillSheet;
  let stats, hold="login", last, next=0, disposed=false, kills=0, loot=0, teach, landing, errors=0;
  const emit=(type,data={})=>{
    const e={...data,type,at:m.elapsed};
    events.push(e);
    emitted++;
    if (events.length>1000) events.shift();
    if (type!=="feedback") teach?.(type,e);
  };
  m.experience=options.experience || newExperience();
  teach=observer(m.experience,feedback=>emit("feedback",feedback),m.metrics.lastXpMs);
  const c={
    bot,memory:m,emit,get stats(){return stats;},get now(){return m.elapsed;},
    get suspended(){return !!(disposed || hold || kernel.operatorHeld);},
    sample(){
      const v=stats?.vitals || {},state=stage(m);
      const fieldContext=c.fieldContext();
      const refresh=state==="diagnose" && stalledReview(m,m.economy?.last,
        !c.suspended && !c.exiting && !combat.locked && !combat.underAttack() &&
        !c.goal && fieldContext?.creatures===0 && !fieldContext.peerGroup &&
        bot.router.state!=="WALK" && bot.router.state!=="PORTAL" &&
        typeof h.GetBusyState==="function" && !h.GetBusyState());
      if (refresh) m.lastRefresh=m.elapsed;
      return {memory:m,events:events.splice(0),emitted,state,action:kernel.action,hold,refresh,skillSheet,
        held:!!kernel.operatorHeld,goal:c.goal?.key,pose:h.snap?.pose,
        hp:v[1]?.current,maxHp:v[1]?.max,stamina:v[3]?.current,maxStamina:v[3]?.max,
        mana:v[5]?.current,maxMana:v[5]?.max,unspent:stats?.unspentXp,
        pack:c.pack(),fieldContext,router:bot.router.status,combat:combat.status};
    },
    dispose(){disposed=true; c.detach();}
  };
  drivePlayer(c);
  const recordSheet=sheetObserver(h,emit);
  const pay=awards(e=>{emit("combat-yield",e); c.award(e);});
  let reliable=false, beforeHold;
  const lastContact=at=>{
    const sight=c.lastSight(at);
    return {...c.encounters.lastExchange(),...(sight && {sight})};
  };
  const suspend=reason=>{
    // A zero-health sheet or loss of the pose can precede the death
    // notice by a tick. Keep only an anonymous summary for that gap.
    if (reason!=="vitals" && reason!=="player") beforeHold=undefined;
    else if (!hold) {
      const at=Date.now();
      beforeHold={at,summary:lastContact(at)};
    }
    last=null; hold=reason; pay(0,0,null,0,true); c.encounters.reset();
  };
  h.onEvent(e=>{
    if (disposed) return;
    const personalDeath=e.kind===K.DEATH && e.u32 && e.u32===h.GetPlayerId();
    // Multiple personal notifications can describe one death. The
    // first opens recovery and the first playable sheet closes it.
    // Run no second cost, encounter or safety update in between.
    if (personalDeath && m.recoveringSince!=null) return;
    if (e.kind===K.OBJECT_APPRAISED) c.portalBook.forget(e.u32);
    if (portalErrors.has(e.u32) && (e.kind===K.USE_FAILED ||
        e.kind===K.CHAT_RECEIVED && [0,7,9].includes(e.u32b))) {
      c.portalRefusal(e.u32,portalErrors.get(e.u32));
      return;
    }
    c.interactions.event(e);
    c.practice.event(e);
    if (!c.suspended) c.encounters.event(e);
    if (personalDeath) {
      m.metrics.deaths++; m.lossAt=m.elapsed;
      const at=Date.now(),gap=beforeHold && at-beforeHold.at;
      const exchange=beforeHold && gap>=0 && gap<=1500 ?
        {...beforeHold.summary,holdMs:gap} : hold?c.encounters.lastExchange():lastContact(at);
      if (exchange.sight && gap>0) {
        exchange.sight.agoMs+=gap;
        if (exchange.sight.agoMs>1500) delete exchange.sight;
      }
      emit("death",{pose:h.snap?.pose,goal:c.goal?.key,...exchange,...c.flightSummary()});
      c.died(); suspend("death");
    }
    if (e.kind===K.TELEPORT_ARRIVED) {
      landing=e.u32; suspend("landing");
      if (m.pending?.kind==="recall") m.pending.destination=landing;
      emit("arrival",{cell:landing,goal:c.goal?.key});
      c.arrived(landing);
    }
    const p=m.pending;
    // A use acknowledgement can precede an unrelated system line.
    // Keep only bounded observations for a study attempt, never text,
    // learned status, a refusal or a change in the retry schedule.
    if (p?.kind==="study" && !p.interrupted && !p.refused && !c.suspended &&
        c.now>=p.sent && c.now-p.sent<=9000) {
      if (e.kind===K.USE_DONE) p.useDone=true;
      if (lessonLine(e)) studyNotice(c,h,p,e);
    }
    // Only the server's personal attunement receipt can change home.
    // A use acknowledgement and a player repeating the text cannot.
    if (p?.kind==="attune" && !p.interrupted && !p.refused && !c.suspended &&
        e.kind===K.CHAT_RECEIVED && e.u32===7 && e.u32b===7 &&
        c.now>=p.sent && c.now-p.sent<=9000 && typeof e.text==="string" &&
        e.text.trim()==="You have attuned your spirit to this Lifestone. You will resurrect here after you die.")
      p.attuned=true;
    if (e.kind===K.INVENTORY_ACTION_FAILED && p && !p.interrupted &&
        (["equip","unwear","repack"].includes(p.kind) && p.guid===(e.u32>>>0) ||
          p.kind==="merge" && (p.src===(e.u32>>>0) || p.dst===(e.u32>>>0)) ||
          p.kind==="heal" && p.item===(e.u32>>>0))) {
      p.refused=true;
      p.errorCode=e.u32b;
    }
    if (p?.kind==="door" && !p.interrupted) {
      if (e.kind===K.USE_DONE) p.acknowledged=true;
      if (e.kind===K.USE_FAILED) p.errorCode=e.u32;
      if (e.kind===K.DOOR_STATE_CHANGED && p.guid===e.u32) p.open=!!e.u32b;
      if (e.kind===K.OBJECT_APPRAISED && h.TryGetObjectWcid(p.guid)===p.wcid) {
        const reply=examineDoor(h,p,e.u32);
        if (reply) {
          p.locked=reply.locked===true;
          p.appraisedOpen=reply.open===true;
        }
      }
    }
    if (e.kind===K.VENDOR_OPENED && m.pending?.kind==="shop" && m.pending.guid===e.u32)
      m.pending.opened=true;
    if (e.kind===K.USE_FAILED && m.pending) m.pending.refused=true;
  });
  h.onTick(()=>{
    if (disposed) return;
    if (!h.snap?.pose || !h.IsPlayerReady() || kernel.operatorHeld || portalSpaceActive(h)) return suspend("player");
    if (!hold && c.goal?.kind==="portal") c.observeContact();
    const now=Date.now();
    if (now<next) return;
    next=now+500;
    const pose=h.snap.pose;
    if (landing && (Math.abs((pose.objCellId>>>24)-(landing>>>24))>1 ||
        Math.abs((pose.objCellId>>>16&255)-(landing>>>16&255))>1)) return suspend("landing");
    landing=null;
    const sheet=h.TryGetPlayerStats();
    if (!(sheet?.vitals?.[1]?.current>0 && sheet.vitals[3]?.max>0)) return suspend("vitals");
    if (!sheet.level || sheet.totalXp==null) return suspend("level");
    if (m.lastXp>sheet.totalXp || m.level>sheet.level) {
      // Login can publish a fallback sheet for several minutes.
      stats={...sheet,level:m.level,totalXp:m.lastXp,unspentXp:0};
    } else stats=sheet;
    hold=beforeHold=undefined;
    const before=m.lastXp ?? stats.totalXp, previousLevel=m.level;
    m.initialXp ??=stats.totalXp;
    observe(m,stats,last==null?0:Math.min(2000,Math.max(0,now-last)),emit);
    const discontinuity=!reliable || last==null || now<last || now-last>2500;
    reliable=stats===sheet;
    last=now;
    const count=combat.kills-kills, taken=kernel.status.looted-loot;
    const guid=combat.lastKillGuid, wcid=count===1 && c.killed(guid);
    const win=count && c.encounters.kill(guid,count);
    const actor=count ? guid : combat.locked;
    pay(m.elapsed,count,count===1 && {wcid,creatureLevel:c.measured(guid),
      level:stats.level,pose},m.lastXp-before,discontinuity || !reliable ||
        !!m.pending || m.recoveringSince!=null,sheet,actor,!!win && win===wcid);
    if (count || taken) {
      m.metrics.kills+=count; m.metrics.loot+=taken;
      kills=combat.kills; loot=kernel.status.looted;
      emit("activity",{kills,loot}); progress(m,false);
    }
    if (previousLevel!==m.level || discontinuity && m.lastXp>before)
      c.encounters.levelChange(previousLevel,reliable && !discontinuity);
    try {
      if (stats===sheet) skillSheet=recordSheet(m.elapsed,sheet) ?? skillSheet;
      c.observe({continuous:reliable && !discontinuity,wall:now}); errors=0;
    }
    catch (e) {
      suspend("observation");
      emit("error",{reason:"observation",operation:e.name});
      if (++errors>=3) kernel.holdForOperator();
    }
  });
  emit("session",{variant:"player",learning:"active",trained:m.experience.count});
  return c;
}
