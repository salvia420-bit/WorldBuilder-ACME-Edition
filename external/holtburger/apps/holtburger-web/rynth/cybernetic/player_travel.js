import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { isEnvCellId } from "../nav_frame.js";
import { distance, tile } from "./planner.js";

// Client SpellType and WeenieError enums. No spell identifiers or names.
const LINK=5, RECALL=6, PORTAL=0x10000;
const NEEDS_PORTAL=0x04a3, LINKED=0x04a1;
const failures=new Set([0x043d,0x049b,0x049c,0x049e,0x049f,0x04a0,0x04a2,NEEDS_PORTAL,0x04ad]);

export function travelSpells(c,book,db) {
  const {host:h}=c.bot, m=c.memory;
  let crossing,missing;

  // Keep the landing tied to this trip only. A payment on another map,
  // a further teleport, a restart or a death interrupts the observation.
  function arrived(key) {crossing=key;}
  function paid(e) {
    const trip=crossing && m.portals[crossing];
    if (!trip || !e.pose?.objCellId || !(e.gain>0)) return;
    if (trip.life!==m.metrics.deaths || c.now-trip.at>180000 ||
        trip.cell>>>16!==e.pose.objCellId>>>16) {crossing=undefined;return;}
    trip.paid=(trip.paid || 0)+1;
    trip.xp=(trip.xp || 0)+e.gain;
  }
  function affordable(s) {
    const pool=c.stats?.vitals?.[5];
    return pool?.current>0 && pool.current>=.8*pool.max && Number.isSafeInteger(s.listed) &&
      s.listed>=0 && s.listed<=pool.current && !(db.spells[s.id]?.next>c.now);
  }
  function canRecall(s) {
    if (s.kind!==RECALL || !s.self || !affordable(s)) return false;
    const dest=db.spells[s.id]?.destination;
    return !dest || dest!==h.snap?.pose?.objCellId && !(m.danger?.[dest]>c.now) &&
      !(m.deathSite?.objCellId===dest && c.now-m.recentDeaths?.at(-1)<3600000);
  }
  // Called only for an already justified recovery, never for practice.
  function recall() {
    const me=h.GetPlayerId?.();
    if (!me) return;
    let best,score=-Infinity;
    for (const s of book.entries.values()) {
      if (!canRecall(s)) continue;
      const r=db.spells[s.id];
      const value=((r?.success || 0)+1)/((r?.attempts || 0)+2)-s.listed/c.stats.vitals[5].max;
      if (value>score) {best=s;score=value;}
    }
    if (best) return {spell:best,target:{self:true,guid:me},travel:"recall"};
  }
  // Never assume a vacant binding. Require a specific refusal from our
  // own attempted recall and exactly one matching pair in a fully read
  // book. Any ambiguity about the spell family keeps the action closed.
  function pair() {
    if (!missing || c.now-missing.at>1800000 || missing.life!==m.metrics?.deaths) return;
    const ids=h.TryGetKnownSpells?.();
    if (!Array.isArray(ids) || !ids.length || ids.length!==book.entries.size || new Set(ids).size!==ids.length ||
        !ids.every(id=>book.entries.has(id))) return;
    const family=ids.map(id=>book.entries.get(id)).filter(s=>s.category===missing.category);
    const links=family.filter(s=>s.kind===LINK), recalls=family.filter(s=>s.kind===RECALL);
    const link=links[0];
    if (recalls.length!==1 || recalls[0].id!==missing.id || !recalls[0].self ||
        links.length!==1 || link.self || !(link.targets&PORTAL) || db.spells[link.id]?.lastLink ||
        db.spells[link.id]?.uncertain || !affordable(link)) return;
    return link;
  }
  function useful(t) {
    const trip=m.portals?.[t.portal], pose=h.snap?.pose;
    if (!pose || !(trip?.paid>=3) || !trip.cell || trip.life!==m.metrics.deaths ||
        c.now-trip.at>3600000 || m.danger?.[trip.cell]>c.now || m.cooldown?.[t.portal]>c.now ||
        !trip.from?.objCellId || m.danger?.[tile(trip.from)]>c.now ||
        !(h.TryGetObjectDescFlags?.(t.guid)&0x40000) || h.TryGetObjectWcid?.(t.guid)!==t.wcid ||
        h.TryGetObjectIntProperty?.(t.guid,1)!==PORTAL) return false;
    const p=h.TryGetObjectPosition?.(t.guid);
    if (!p?.objCellId || !(distance(p,trip.from)<3) || Math.abs(p.z-pose.z)>3) return false;
    // The client displays the same prohibition bit for recall and ties.
    // Inspect the live portal again before spending mana or binding it.
    if (c.portalBook) {
      const facts=c.portalBook.read({...t,kind:"portal"},t.portal,undefined,true);
      if (!facts || facts.flags&0x20 || !c.portalBook.allows(t.portal)) return false;
    }
    // Early rewards behind an outdoor entrance do not establish that
    // the player can get back alive or afford the round trip.
    if (isEnvCellId(trip.cell) && !isEnvCellId(trip.from.objCellId) &&
        !c.voyages?.profitable(t.portal,p)) return false;
    const range=distance(pose,p);
    return range>=3 && range<=8;
  }
  function link() {
    const spell=pair();
    if (!spell) return;
    for (const target of c.visiblePortals?.() || []) {
      if (useful(target)) return {spell,target,travel:"link"};
    }
  }
  function valid(t,s) {
    return t.travel==="recall" ? canRecall(s) && t.target.self && t.target.guid===h.GetPlayerId() :
      t.travel==="link" && pair()?.id===s.id && useful(t.target);
  }
  function event(p,e) {
    if (!p.travel || c.now<p.sent || c.now-p.sent>15000 || p.refused) return;
    if (p.travel==="recall" && e.kind===K.TELEPORT_ARRIVED && e.u32 && p.ack && p.debit>0)
      p.destination=e.u32;
    if (e.kind===K.USE_FAILED || e.kind===K.CHAT_RECEIVED && [0,7,9].includes(e.u32b)) {
      if (p.travel==="link" && e.u32===LINKED) {p.linked=true;return true;}
      if (failures.has(e.u32)) {p.refused=true;p.code=e.u32;return true;}
    }
  }
  function result(p,ok,r) {
    if (p.travel==="link") {
      missing=undefined;
      if (ok) r.lastLink=c.now;
    }
    if (p.travel!=="recall") return;
    if (ok) {
      r.destination=p.destination;
      missing=undefined;
    } else if (p.code===NEEDS_PORTAL) {
      const s=book.entries.get(p.id);
      if (s?.kind===RECALL && s.self && Number.isSafeInteger(s.category) && s.category>0)
        missing={at:c.now,id:s.id,category:s.category,life:m.metrics?.deaths};
    }
  }
  return {arrived,paid,recall,link,valid,event,result};
}
