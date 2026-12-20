// RynthSuite owns casting and its normal refusal, fizzle and tier
// recovery logic. The campaign supplies one missing weapon aura at a
// time, and restores the actual previous loadout after the attempt.
import { SCHOOL } from "../skill_cap.js";
import { implement } from "./outfit.js";
import { distance } from "./trail.js";
import { isEnvCellId } from "../nav_frame.js";
import { supplyBusy } from "./provision.js";
import { contractQuarry } from "./contracts.js";
import { preparationTier,scarabs,taperCount } from "./item_magic.js";
import { activeLink, formulaStocked, lifeRecovery, revitalize } from "./life_magic.js";
import { linkCandidate,linkedRecall,portalCandidate,portalRecall } from "./recall_magic.js";

const melee=0x100000, shield=0x200000, caster=0x1000000;
const equipped=(items,slot)=>items.find(p=>p.equipMask===slot);
const held=(items,id)=>items.some(p=>p.guid===id && p.equipMask);
const stocked=(items,id)=>items.some(p=>p.wcid===id && p.stackSize>0);
const supplied=(sheet,items,p)=>sheet?.focus ?
  sheet.tapers>=taperCount[p.tier] && stocked(items,scarabs[p.tier]) :
  p.tier===1 && formulaStocked(items,p.formula);

function castable(c,items,aura,entry) {
  const sheet=c.magic,cap=preparationTier(c);
  const spells=entry?.spells.filter(p=>aura.book.includes(p.id) && p.tier<=cap &&
    p.mana>0 && sheet.mana>=p.mana && supplied(sheet,items,p));
  if (!spells?.length) return;
  // Preserve enough for the link and return while a lower aura can
  // do the job. Never give up the only available defensive buff.
  if (sheet.focus && cap>=3 && (sheet.tie && sheet.recall || sheet.lastRecall ||
      sheet.primaryTie && sheet.primaryRecall || sheet.secondaryTie && sheet.secondaryRecall)) {
    const reserve=activeLink(c) ? 1 : 2;
    if (sheet.copper>=reserve && sheet.tapers>=3*reserve)
      return spells.filter(p=>sheet.tapers>=taperCount[p.tier]+3*reserve &&
        (p.tier!==3 || sheet.copper>reserve)).at(-1) || spells.at(-1);
  }
  return spells.at(-1);
}

// The skill ceiling, a known spell, a supplied cast and a current
// enchantment are four different observations. Never infer the last
// one from ownership of the focus or a successful study action.
export function weaponReadiness(c,items) {
  const s=c.magic;
  if (!s) return;
  const registry=c.bot.host.TryGetSelfEnchantments?.();
  // Multiple tiers can coexist until the lower one expires. Report
  // only the highest observed effect per family. A temporary wand
  // cantrip disappears when the weapon goes back on.
  const auraTiers=Array.isArray(registry) ? s.auras.map(a=>{
    const spells=c.research.itemMagic.auras.find(p=>p.category===a.category)?.spells;
    let tier=0;
    for (const e of registry) {
      if (e.family!==a.category || !(e.remainingS>0) || e.permanent && c.memory.magicSwap) continue;
      const observed=spells?.find(p=>p.id===e.spellId)?.tier;
      tier=observed ? Math.max(observed,tier) : tier || -1;
    }
    return tier;
  }) : undefined;
  const ready=s.auras.filter(a=>s.caster && castable(c,items,a,
    c.research.itemMagic.auras.find(e=>e.category===a.category)));
  const cap=preparationTier(c);
  return {tier:s.tier,itemSkill:s.current,manaConversion:c.life?.conversion?.current,
    conversion:c.life?.conversion?.training, focus:s.focus, tapers:s.tapers, lead:s.lead,
    iron:s.iron,copper:s.copper,learned:s.auras.filter(a=>a.book.length).length,
    withinSkill:s.auras.filter(a=>a.spell || c.research.itemMagic.auras.find(p=>p.category===a.category)
      ?.spells.some(p=>p.tier<=cap && a.book.includes(p.id))).length,
    usable:ready.length,active:auraTiers?.filter(Boolean).length,auraTiers};
}

export function missingAura(c,items,registry,renew=false) {
  const sheet=c.magic;
  if (!(sheet?.tier && sheet.caster && sheet.mana>0) ||
      !Array.isArray(registry)) return;
  let expiring;
  for (const aura of sheet.auras) {
    const entry=c.research.itemMagic.auras.find(a=>a.category===aura.category);
    if (!entry || c.memory.cooldown["aura:"+entry.category]>c.now) continue;
    const spell=castable(c,items,aura,entry);
    if (!spell) continue;
    if (c.execution?.auras) {
      const state=c.bot.buff?.castReadiness?.(spell.id,entry.category);
      if (state?.parked || state?.reason) continue;
    }
    const covering=registry.filter(e=>e.family===entry.category && e.remainingS>120 &&
      (entry.spells.find(p=>p.id===e.spellId)?.tier ?? Infinity)>=spell.tier);
    const pick={...spell,family:entry.family,category:entry.category};
    if (!covering.length) return pick;
    // A hunt can run ten minutes with no safe opportunity to unequip.
    // Renew only our own short timers, after missing or higher tiers.
    const old=covering[0];
    if (renew && covering.length===1 && !old.permanent && old.spellId===spell.id &&
        old.remainingS<=420 && old.casterGuid && old.casterGuid===c.bot.host.GetPlayerId?.() &&
        (!expiring || old.remainingS<expiring.renew) && sheet.focus && sheet.mana>=spell.mana+50 &&
        sheet.tapers>=taperCount[spell.tier]+3 && (!activeLink(c) || sheet.copper>(spell.tier===3 ? 1:0)))
      expiring={...pick,renew:old.remainingS};
  }
  return expiring;
}

export function weaponMagic(c,tx,known) {
  const {bot,memory:m,emit}=c,{host:h}=bot;
  const recovery=lifeRecovery(c);
  let job,after=0,modeAt=0,ownLoop;
  // A disconnect may happen in Magic mode. Never retry a spell on the
  // strength of a saved job. Only the previous equipment survives it.
  function quiet(pose,live,{leg=false,tying=false,settling=false}={}) {
    const hp=c.stats.vitals[1],st=c.stats.vitals[3];
    // The first empty scan at a town landing preceded four nearby
    // residents by 1.2 seconds. Let the clients finish loading before
    // swapping out the shield for an optional buff.
    if ([m.resupply,m.saleVisit].some(v=>v?.arrivedAt<=c.now && c.now-v.arrivedAt<3000)) return false;
    // A death can strip auras. The old group's two-minute avoidance
    // interval can last until the next hunt. At a confirmed distant
    // respawn use the stricter scan and refresh before walking away.
    const loss=m.danger,home=m.returnPoint,waiting=loss?.until>c.now;
    if (waiting && !(loss.pose?.objCellId && home?.objCellId && pose?.objCellId &&
        !isEnvCellId(home.objCellId) && !isEnvCellId(loss.pose.objCellId) &&
        home.at>=loss.until-120000 && home.at<=c.now && c.now-home.at<=30000 &&
        distance(home,loss.pose)>=720 && distance(pose,home)<=12 && !(m.injury?.at>home.at) &&
        hp.current>=.95*hp.max && st.current>=.65*st.max)) return false;
    const walk=m.prospects?.open;
    // Field had two clear stops at 43% stamina and no opportunity
    // above half a bar before the next group. Use the full 60 m scan
    // at a quiet stop for a proven caster with a spare healing reserve.
    const tired=!(st.current>=.5*st.max);
    if (tired && !(!tying && !settling && !waiting && !m.assignment && !c.goal &&
        m.auraAt!=null && m.auraAt<=c.now && c.magic?.focus && c.life?.conversion?.current>=50 &&
        hp.current>=.9*hp.max && st.current>=Math.max(80,.4*st.max) && c.kitUses>=12 &&
        !c.health?.vitae && c.pack?.()?.burdenPercent<=100 && !(m.injury?.at>c.now-60000))) return false;
    // Keep the weapon out on final approach. Once on site a quiet
    // interval between spawns can be the first chance to rebuff.
    const lull=walk?.start<=c.now-60000 && m.auraAt!=null && m.auraAt<=c.now &&
      !(m.injury?.at>c.now-60000) && c.kitUses>=12 && walk.left==null;
    if (leg && !(walk?.start<=c.now-15000 &&
        (walk.arrived==null ? walk.remaining>=120 : lull && walk.arrived<=c.now-30000) &&
        !waiting && !(m.injury?.at>c.now-45000) && !c.goal && !m.roaming?.departing &&
        c.kitUses>=6 && (lull || hp.current>=.95*hp.max && st.current>=.65*st.max))) return false;
    const openRoad=leg && lull && walk.arrived==null && walk.remaining>=240 &&
      hp.current>=.95*hp.max && st.current>=.65*st.max;
    const radius=tired ? 60 : openRoad ? 48 : !leg && !waiting && c.kitUses>=6 && hp.current>=.95*hp.max ? 36:60;
    const trip=m.dungeons?.open;
    // Ordinary recall can land next to the stone on the way to
    // the Town Network. Only the tie may use this brief stop.
    const atHome=tying && trip?.phase==="approach" && trip.town && trip.home &&
      trip.homeSent<=home?.at && home.at<=c.now && c.now-home.at<=12000 &&
      !c.goal && !waiting && hp.current>=.95*hp.max && st.current>=.65*st.max;
    const task=m.assignment && !tying && !leg && !c.goal && m.auraAt!=null &&
      c.kitUses>=6 && hp.current>=.95*hp.max && st.current>=.65*st.max &&
      !(m.injury?.at>c.now-45000) && contractQuarry(c);
    return m.quests.earlyExit && !m.withdrawing && !m.fatigue && (!m.assignment || task) && !m.pending &&
      m.recoveringSince==null && (!trip || atHome) && (!walk || leg) &&
      hp.current>=.85*hp.max && !bot.combat.locked &&
      bot.combat.underAttack?.()===settling && !supplyBusy(c) && pose?.objCellId && !isEnvCellId(pose.objCellId) &&
      (h.nearbyRangeM>=radius || h.nearbyRangeM===0) && Array.isArray(live) &&
      !live.some(p=>p.kind==="creature" && !(distance(pose,p)>=radius));
  }
  function release(reason,landed) {
    if (!job) return;
    if (job.life) {
      recovery.stop(reason);
      job=null;
      return;
    }
    if (job.travel) {
      const {travel,start}=job;
      if (reason!=="issued") {
        m.cooldown["spell:"+travel.spell]=c.now+120000;
        emit("magic-cancel",{spell:travel.spell,reason,duration:c.now-start});
      }
      job=null;
      return;
    }
    const {spell,start}=job;
    if (job.requested && bot.buffSpec?.length===1 && bot.buffSpec[0]===spell.id) {
      if (job.upgrade && ownLoop===bot.buff) ownLoop.cancelForceRebuff();
      bot.buff?.setDesired([]);
      bot.buff?.setSkillCap(null);
      bot.buffSpec=[];
    }
    emit("aura-result",{family:spell.family,spell:spell.id,tier:spell.tier,reason,duration:c.now-start,
      ...(c.execution?.auras && {phase:job.phase || "equip",resolved:job.resolved,
        retryMs:job.retryMs,castResult:job.castResult}),
      equipped:!!job.requested,upgrade:job.upgrade,renew:spell.renew,
      observed:landed?.spellId,remaining:landed?.remainingS,mana:c.stats.vitals[5]?.current});
    if (landed) m.auraAt=c.now;
    m.cooldown["aura:"+spell.category]=c.now+(landed ? 60000:180000);
    after=c.now+(landed || reason==="retained" ? 2000:30000);
    job=null;
  }
  function observe(pose,live,items) {
    if (job?.life) {
      recovery.observe(pose,live,items);
      if (!recovery.busy) job=null;
      return;
    }
    if (!job || m.pending) return;
    if (job.travel) {
      if (!pose?.objCellId || c.now-job.start>5500 || distance(pose,job.pose)>1.5 ||
          !c.magic?.focus || bot.combat.locked || m.recoveringSince!=null)
        release("interrupted");
      return;
    }
    if (job.requested) {
      const registry=h.TryGetSelfEnchantments?.();
      const landed=registry?.find(e=>!e.permanent && e.family===job.spell.category &&
        e.remainingS>120 && job.book.includes(e.spellId) &&
        (job.spell.renew ? e.spellId===job.spell.id && e.casterGuid===h.GetPlayerId() &&
          e.remainingS>job.spell.renew+60 : !job.prior.includes(e.spellId)) &&
        (!e.casterGuid || e.casterGuid===h.GetPlayerId()));
      if (landed) return release("active",landed);
      const status=bot.buff?.status;
      const state=c.execution?.auras && job.configured &&
        bot.buff?.castReadiness?.(job.spell.id,job.spell.category);
      if (state) {
        job.resolved=state.resolved;
        const pending=state.pending || status?.pending || state.itemPending || status?.itemPending;
        if (state.last?.spellId===state.resolved && state.last.at>=job.requestedAt)
          job.castResult=state.last.result;
        job.phase=pending ? "casting" : !state.ready ? "registry" :
          job.castResult ? "confirmation" : "submission";
        // A ladder may have just switched tiers. Its in-flight cast and
        // a registry receipt take precedence over an earlier rejection.
        if (!pending && (state.parked || state.reason)) {
          job.retryMs=state.retryMs;
          return release(state.reason || "spell-park");
        }
      }
      if (job.failure || status?.blocked && !status.pending) return release(job.failure || status.blocked);
      if (!held(items,job.wand)) return release("lost-implement");
      // A previous tier can remain active for half an hour. Use one
      // RynthSuite refresh only on our own single-spell loop, never
      // on a user's buff list or a down-ranked or parked spell.
      // An orb can grant Defender III only while it is held. It was
      // absent on the melee loadout and disappears on restoration.
      // Require the live source or an exact appraisal of this wand.
      const onWand=e=>e.permanent && !job.prior.includes(e.spellId) &&
        (e.casterGuid ? e.casterGuid===job.wand : known?.get(job.wand)?.book?.includes(e.spellId));
      if (job.configured && status?.ready && status.desired===1 && status.active===1 &&
          status.pending===0 && registry?.some(e=>e.family===job.spell.category &&
            e.remainingS>120 && (job.prior.includes(e.spellId) || onWand(e)))) {
        if (!job.upgrade && ownLoop && ownLoop===bot.buff && ownLoop.desired?.[0]===job.spell.id &&
            ownLoop.wornArmorEnabled===false && ownLoop.forceRebuff && ownLoop.cancelForceRebuff &&
            status.itemBuffs===0 && !status.itemPending && !(state ? state.parked : status.parked?.includes(job.spell.id)) &&
            c.magic?.focus && preparationTier(c)>=job.spell.tier && c.magic.mana>=job.spell.mana &&
            supplied(c.magic,items,job.spell) && quiet(pose,live,job) &&
            missingAura(c,items,registry.filter(e=>!onWand(e)),!!job.spell.renew)?.id===job.spell.id) {
          job.upgrade=true;
          ownLoop.forceRebuff();
        } else return release("retained");
      }
    }
    if (c.execution?.auras && c.now-job.start>35000) return release("timeout");
    if (!quiet(pose,live,job) || c.now-job.start>35000 || !c.magic || job.focus!==c.magic.focus ||
        !job.requested && !supplied(c.magic,items,job.spell)) return release("interrupted");
  }
  function equip(p,mask,restoring) {
    if (h.snap.combatMode!==1) {
      if (c.now>=modeAt) { h.ChangeCombatMode(1); modeAt=c.now+1000; }
      return;
    }
    return tx.issue({kind:"equip",key:"magic-equip:"+mask,item:p.guid,wcid:p.wcid,mask,restoring});
  }
  function restore(items) {
    if (!m.magicSwap || job) return false;
    const saved=m.magicSwap;
    for (const p of saved) {
      if (held(items,p.guid)) continue;
      const item=items.find(i=>i.guid===p.guid && i.wcid===p.wcid && !i.equipMask);
      if (!item || m.cooldown["magic-equip:"+p.mask]>c.now || c.now-p.at>60000) {
        emit("aura-restore",{ok:false,mask:p.mask,wcid:p.wcid});
        delete m.magicSwap;
        return false;
      }
      equip(item,p.mask,true);
      return true;
    }
    emit("aura-restore",{ok:true});
    delete m.magicSwap;
    return false;
  }
  function prepare(items) {
    if (m.magicSwap || bot.buffSpec?.length || bot.buff?.status?.pending || bot.buff?.status?.desired ||
        !(h.TryGetPackRoomCached?.()?.main?.free>=2)) return;
    const main=equipped(items,melee),guard=equipped(items,shield);
    const wand=implement(items,known,c.stats);
    if (!main || !wand || m.cooldown["magic-equip:"+caster]>c.now ||
        m.cooldown["magic-equip:"+melee]>c.now || equipped(items,caster)) return;
    m.magicSwap=[main,guard].filter(Boolean).map(p=>({guid:p.guid,wcid:p.wcid,mask:p.equipMask,at:c.now}));
    return wand;
  }
  function travel(pose,live,items,order,onSent,check) {
    if (job || !c.magic?.focus || bot.combat.locked || m.pending || supplyBusy(c) ||
        m.recoveringSince!=null || !pose?.objCellId || m.cooldown[order.key]>c.now) return false;
    const verify=check || (order.kind==="recall" ? (p,l)=>linkedRecall(c,p,order,l) :
      order.kind==="portal-recall" ? (p,l)=>portalRecall(c,p,order,l) : undefined);
    const request=verify?.(pose,live);
    if (!request) return false;
    const wand=prepare(items);
    if (!wand) return false;
    job={travel:request,pose:{...pose},start:c.now,wand:wand.guid,verify,onSent};
    emit("magic-plan",{spell:request.spell,wcid:request.wcid,slot:request.slot,skill:c.magic.current,
      mana:c.magic.mana,implement:wand.wcid});
    return true;
  }
  function tiePortal(pose,live,items,goal) {
    if (!c.magic?.focus || !m.portalHunts?.[goal.wcid]) return false;
    return travel(pose,live,items,goal,null,(p,l)=>c.goal===goal &&
      bot.combat.underAttack?.()===false && !m.withdrawing &&
      !l.some(t=>t.kind==="creature" && distance(p,t)<30) && portalCandidate(c,p,l,goal));
  }
  function tieHome(pose,live,items) {
    if (!c.magic?.tie || !c.magic.recall || m.magicLink || !quiet(pose,live,{tying:true})) return false;
    const home=m.returnPoint;
    // A network trip can start walking on the very frame the physical
    // recall lands, before the town's objects have streamed in.
    if (home?.at<=c.now && c.now-home.at<2000 && distance(home,pose)<=8 &&
        c.magic.mana>=50 && c.magic.copper>=2 && c.magic.tapers>=6 &&
        !live.some(p=>p.guid && (h.TryGetObjectDescFlags?.(p.guid)&0x4000))) return true;
    return travel(pose,live,items,{key:"lifestone"},null,
      (p,l)=>quiet(p,l,{tying:true}) && linkCandidate(c,p,l));
  }
  function castTravel(pose,live) {
    const {verify,travel:order,onSent}=job;
    const next=verify(pose,live);
    if (!next || next.spell!==order.spell || next.guid!==order.guid || next.slot!==order.slot ||
        (next.kind==="portal-recall" && (bot.combat.underAttack?.()!==false ||
          live.some(t=>t.kind==="creature" && distance(pose,t)<30)))) return release("changed");
    if (h.snap.combatMode!==8) {
      if (c.now>=modeAt) { h.ChangeCombatMode(8); modeAt=c.now+1000; }
      return;
    }
    tx.issue(next);
    if (m.pending) {
      onSent?.(next);
      release("issued");
    }
  }
  function available() {
    return c.magic?.tier && bot.setBuffs && !bot.buffSpec?.length && !bot.buff?.status?.pending &&
      !bot.buff?.status?.desired && bot.buff?.enabled!==false && h.TryGetPackRoomCached?.()?.main?.free>=2;
  }
  // The fatal swing stays in combat's ten-second history after a
  // distant respawn. Stay armed at the stone for the remaining seconds
  // only if there is an aura to replace. Never clear combat history.
  function settle(pose,live,items) {
    return !job && !m.magicSwap && !m.assignment && !c.urgentHeal && m.auraAt!=null &&
      m.danger?.until>c.now && c.now-m.returnPoint?.at<7000 && after<=c.now &&
      !!available() && quiet(pose,live,{settling:true}) &&
      !!missingAura(c,items,h.TryGetSelfEnchantments?.());
  }
  function tick(pose,live,items,leg=false) {
    if (restore(items)) return true;
    if (!job && !leg && c.life?.tier) {
      const request=revitalize(c,items,pose,live);
      const wand=request && prepare(items);
      if (wand) {
        if (recovery.start(request,pose)) job={life:true,wand:wand.guid};
        else delete m.magicSwap;
      }
    }
    if (!job) {
      if (!available() || !quiet(pose,live,{leg})) return false;
      const renew=(!bot.buff || bot.buff===ownLoop) && !c.goal && !m.assignment &&
        m.auraAt!=null && m.auraAt<=c.now && !(m.injury?.at>c.now-60000) &&
        c.stats.vitals[1].current>=.95*c.stats.vitals[1].max &&
        c.stats.vitals[3].current>=.65*c.stats.vitals[3].max;
      // Finish the short post-cast recovery before choosing a walk if
      // another funded aura is ready. A refusal never holds movement.
      if (after>c.now) return after===m.auraAt+2000 &&
        !!missingAura(c,items,h.TryGetSelfEnchantments?.(),renew);
      if (!leg && tieHome(pose,live,items)) return true;
      const registry=h.TryGetSelfEnchantments?.();
      const spell=missingAura(c,items,registry,renew);
      const wand=spell && prepare(items);
      if (!wand) return false;
      job={spell,wand:wand.guid,start:c.now,focus:c.magic.focus,leg,
        prior:registry.filter(e=>e.family===spell.category && e.remainingS>120).map(e=>e.spellId),
        book:c.magic.auras.find(a=>a.category===spell.category).book};
      emit("aura-plan",{spell:spell.id,family:spell.family,tier:spell.tier,skill:c.magic.current,
        mana:c.magic.mana,implement:wand.wcid,components:job.focus ? "focus":"formula",leg,renew:spell.renew});
    }
    if (job.requested) return true;
    const wand=items.find(p=>p.guid===job.wand);
    if (!wand || m.cooldown["magic-equip:"+caster]>c.now) { release("equip-failed"); return true; }
    if (wand.equipMask!==caster) { equip(wand,caster,false); return true; }
    if (job.travel) { castTravel(pose,live); return true; }
    if (job.life) {
      if (!recovery.tick(pose,live,items)) job=null;
      return true;
    }
    if (!c.magic || job.focus!==c.magic.focus || !supplied(c.magic,items,job.spell) ||
        !(c.magic.mana>=job.spell.mana && preparationTier(c)>=job.spell.tier) ||
        !quiet(pose,live,job)) { release("changed"); return true; }
    const request=job;
    if (c.execution?.auras) {
      const state=bot.buff?.castReadiness?.(request.spell.id,request.spell.category);
      if (state?.parked || state?.reason) { release(state.reason || "spell-park"); return true; }
      request.phase="configuration";
      request.requestedAt=Date.now();
    }
    request.requested=true;
    const creating=!bot.buff;
    bot.setBuffs([request.spell.id]).then(list=>{
      if (job!==request) {
        if (bot.buffSpec?.[0]===request.spell.id) { bot.buff?.setDesired([]); bot.buffSpec=[]; }
      } else if (list?.length && bot.buff) {
        // Default worn spells can cost more than the entire mana bar.
        // One Flame Bane left desired=1 after a confirmed weapon aura,
        // permanently excluding the next swap. Scope this to the loop
        // created here, preserving any existing caster and Items list.
        if (creating && bot.buff.setWornArmorEnabled) {
          ownLoop=bot.buff;
          ownLoop.setWornArmorEnabled(false);
        }
        bot.buff.setSkillCap(school=>school===SCHOOL.Item ? request.spell.tier : 0);
        request.configured=true;
      } else request.failure="unavailable";
    }).catch(()=>{request.failure="unavailable";});
    return true;
  }
  return {tick,observe,restore,travel,tiePortal,tieHome,settle,stop:()=>release("session"),
    dispose(){release("session");recovery.dispose();ownLoop?.setWornArmorEnabled(true);},
    get phase(){return job?.phase || (job ? "equip" : m.magicSwap ? "restore" : undefined);},
    get busy(){return !!job || !!m.magicSwap;}};
}
