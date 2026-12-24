import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { classifyStance } from "../../plugins/stance-toggle.js";
import { recentStance } from "./player_motion.js";
import { hitType } from "./player_weapons.js";

// The same physical hit is printed to chat and delivered as a combat
// record. Only read physical hits from the latter. AttackDone can end a
// repeat chain, so it never counts as an attempt or a miss.
const physical=new Map([
  ["damageTaken",["in","hit"]], ["damageDealt",["out","hit"]],
  ["evadedAttacker",["in","evade"]], ["evadedTarget",["out","evade"]]
]);
export function physicalMode(mode) {
  return mode===2 ? "melee" : mode===4 ? "missile" : "physical";
}
export function observedStance(h,guid) {
  const stance=classifyStance((h.entityMap?.getStance?.(guid) || recentStance(h.s,guid))&0xffff);
  return stance==="ranged" ? "missile" : stance==="melee" ? "melee" : "physical";
}

function event(dir,outcome,mode,label,damage=0,critical=false) {
  if (!Number.isSafeInteger(damage) || damage<0 || damage>0xffffffff) return;
  if (label!=null && (typeof label!=="string" || !label.trim() || label.length>128)) return;
  return {dir,outcome,mode,label:label?.trim().toLowerCase(),damage,critical};
}

export function combatSignal(e,mode) {
  if (e.kind===K.USE_FAILED && e.u32===0x0402) return event("out","fizzle","magic");
  if (typeof e.text!=="string" || !e.text || e.text.length>1024) return;
  if (e.kind===K.COMBAT_EVENT) {
    let d;
    try { d=JSON.parse(e.text); } catch { return; }
    const pair=physical.get(d?.type);
    if (!pair) return;
    const [dir,outcome]=pair;
    const incoming=dir==="in";
    if (outcome==="hit" && !Number.isSafeInteger(d.damage)) return;
    const result=event(dir,outcome,incoming?"physical":physicalMode(mode),
      incoming?d.attackerName:d.defenderName,outcome==="hit"?d.damage:0,d.criticalHit===true);
    if (result && !incoming && outcome==="hit" && mode===2 && d.criticalHit===false &&
        (d.attackConditions===0 || d.attackConditions===0x2) && hitType(d.damageType)) {
      result.element=hitType(d.damageType);
      // Only the protocol's single Recklessness flag can form a
      // separate power-bar sample. Never fold it into ordinary hits.
      if (d.attackConditions===0x2) result.condition=d.attackConditions;
    }
    return result;
  }

  // Only game combat/magic messages. Never inspect tells, speech or NPC
  // dialogue. Keep the name just long enough to match a visible actor.
  if (e.kind!==K.CHAT_RECEIVED || (e.u32b!==5 && e.u32b!==7) || /[\r\n]/.test(e.text)) return;
  const line=e.text.replace(/^(?:(?:Critical hit|Overpower|Sneak Attack)! ){1,3}/i,"");
  const crit=/^Critical hit! /i.test(e.text);
  let r;
  if ((r=/^You \w+ (.{1,128}?) for (\d+) points? with .+/.exec(line)))
    return event("out","hit","magic",r[1],Number(r[2]),crit);
  if ((r=/^(.{1,128}?) \w+ you for (\d+) points? with .+/.exec(line)))
    return event("in","hit","magic",r[1],Number(r[2]),crit);
  if ((r=/^(.{1,128}?) resists your spell[.!]?$/i.exec(line)))
    return event("out","resist","magic",r[1]);
  if ((r=/^You resist (?:the spell cast by (.{1,128}?)|(.{1,128}?)'s spell)[.!]?$/i.exec(line)))
    return event("in","resist","magic",r[1] || r[2]);
  if ((r=/^Your (spell|missile|projectile|arrow|bolt) (?:has )?hits? the (?:environment|wall|ground)[.!]?$/i.exec(line))) {
    const word=r[1].toLowerCase();
    const channel=word==="spell"?"magic":word==="missile"||word==="arrow"?"missile":
      mode===8?"magic":mode===4?"missile":"unknown";
    return event("out","terrain",channel);
  }
  if ((r=/^You miss (.{1,128}?)[.!]?$/i.exec(line)))
    return event("out","miss",mode===8?"magic":physicalMode(mode),r[1]);
  if ((r=/^(.{1,128}?) misses you[.!]?$/i.exec(line)))
    return event("in","miss","physical",r[1]);
}
