// Magic links belong to one character. Physical binding, a successful
// crossing and a spell link are three distinct observations.
import { distance } from "./trail.js";
import { routeExposure } from "./landscape.js";
import { isEnvCellId, worldXY, worldToOutdoorCell } from "../nav_frame.js";
import { SCHOOL } from "../skill_cap.js";
import { preparationTier, studyTier, travelSpells } from "./item_magic.js";
import { reportRecall } from "./contracts.js";
import { surveyReserve } from "./stamina.js";

const outside=p=>!!p?.objCellId && (p.objCellId & 65535)>0 && (p.objCellId & 65535)<=64;
const matches=(p,q)=>outside(p) && outside(q) && distance(p,q)<=12;
const slots=["primary","secondary"];
const point=({objCellId,x,y,z})=>({objCellId,x,y,z});
// Placed Life Stones can carry a landblock and local coordinates
// without a landcell (e.g. Holtburg A9B40000). Resolve only the
// stone, never a missing player position or an unverified arrival.
function stonePoint(p) {
  if (!p?.objCellId || (p.objCellId&65535)!==0 || !(p.x>=0 && p.x<192 && p.y>=0 && p.y<192)) return p;
  const {lb}=worldToOutdoorCell(...worldXY(p.objCellId,p.x,p.y));
  return {...p,objCellId:lb};
}
const homeStones=(c,home)=>c.research.stones?.filter(p=>
  p.wcid && p.name && matches(stonePoint(p),home)) || [];
const available=(c,gate)=>gate?.wcid>0 && gate.name && Number.isInteger(gate.mask) &&
  gate.mask>0 && !(gate.mask & (0x20|0x40|0x08)) && (!c.health?.vitae || !(gate.mask & 0x100)) &&
  c.stats.level>=(gate.min || 1) && c.stats.level<=(gate.max || 275) &&
  !(c.memory.dungeons?.portals?.[gate.wcid]?.until>c.now);

// A first life stone measurement can start five points sooner.
// Keep a spare cast and physical recall. Never lower an escape cap.
function quietTravel(c,pose,live,{stone,report,repeat}={}) {
  const {memory:m,magic:s,stats,bot:{combat,host},now}=c;
  if (!s || !(preparationTier(c)>s.tier || repeat && s.tier>=3 ||
      stone && s.tier===2 && s.tie && s.recall && m.magicReturnAt==null &&
      s.current>=115 && studyTier(c)===3 && c.life.conversion.current>=50)) return false;
  const hp=stats?.vitals?.[1], st=stats?.vitals?.[3];
  return outside(pose) && (!m.assignment || report) && !m.pending &&
    !m.withdrawing && !m.fatigue && m.recoveringSince==null && !(m.danger?.until>now) &&
    !(m.injury?.at>now-45000) && (!c.health?.vitae || repeat) && !combat.locked &&
    host.RecallToLifestone && combat.underAttack?.()===false &&
    hp?.max>0 && hp.current>=.95*hp.max && st?.max>0 && st.current>=.7*st.max &&
    s.copper>=3 && s.tapers>=9 &&
    (host.nearbyRangeM>=48 || host.nearbyRangeM===0) && Array.isArray(live) &&
    !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48 ||
      repeat && distance(pose,p)>30 && c.research.creatureLevels?.[p.wcid]>0 &&
      c.research.creatureLevels[p.wcid]<.8*stats.level));
}

// A known landing and a previous spell receipt permit a repeat on
// the reduced sheet. Keep the ordinary recall for an emergency exit.
function repeatCast(c,receipt) {
  return receipt>=0 && receipt<=c.now && c.now-receipt<=21600000 &&
    c.health?.vitae?.multiplier>=Math.fround(.95) && c.health.pressure<=.4 &&
    c.magic?.current>=120 && c.life?.conversion?.current>=50 &&
    c.pack()?.kitUses>=12 && c.pack().burdenPercent<=100;
}

export function travelReady(c,kind) {
  return ready(c,kind,false);
}

function ready(c,kind,practice) {
  const {magic:s,bot:{host:h},memory:m,now}=c;
  const [id,,power]=travelSpells[kind] || [];
  const tie=/tie$/i.test(kind),threshold=tie?2:1;
  if (!id || c.research?.itemMagic?.travel?.[kind]!==id || !(s?.training>=2 &&
      (s.tier>=(power===150 ? 4:3) && s.current>=power+35 ||
        practice && s.current>=power+((kind==="tie" || kind==="recall") ? 15:20)) && s.focus && s.caster &&
      s[kind] && s.mana>=50 && s.tapers>=3*threshold && s.copper>=threshold) ||
      m.cooldown["spell:"+id]>now) return;
  const spell=h.TryGetSpellRecord?.(id);
  if (spell?.id!==id || spell.school!==SCHOOL.Item || spell.power!==power ||
      spell.isSelfTargeted!==!tie || !h.TryGetKnownSpells?.()?.includes(id)) return;
  return id;
}

// Do not bind from a forecast. A legal town crossing must already
// have paid for a safe outdoor trip, including the approach time.
function betterStone(c,pose) {
  const {memory:m,research:r,stats,bot:{host:h},now}=c;
  const net=r.dungeons?.network,home=m.returnPoint;
  if (!m.portalHunts || !r.landscape || !net || !r.stones || !h.UseObject || !outside(home) ||
      !outside(pose) || distance(home,pose)<2400 || c.health?.vitae || m.resupply?.until>now ||
      m.saleVisit?.until>now || m.injury?.at>now-60000) return;
  const hp=stats.vitals[1],st=stats.vitals[3],pack=c.pack(),stock=c.routeStock?.();
  // Physical attunement consumes half the current stamina.
  if (!(hp.current>=.95*hp.max && st.current>=.85*st.max && pack.kitUses>=12 &&
      pack.burdenPercent<=100 && surveyReserve(stock) && stock.quest==="free" &&
      (h.nearbyRangeM===0 || h.nearbyRangeM>=48))) return;
  for (const t of net.towns) {
    const row=hunt(c,t.gate.wcid);
    if (!row || row.dungeon || !outside(row.landing) || row.name!==t.gate.name ||
        row.at<home.at || now-row.at>1800000 || distance(row.landing,pose)>1000 ||
        distance({...row.landing,z:0},t.landing)>48) continue;
    const stones=r.stones.filter(p=>p.wcid===509 && p.name==="Life Stone" && distance(p,row.landing)<=240);
    if (stones.length!==1) continue;
    const stone=stonePoint(stones[0]),key="revisit:attune:"+stone.objCellId;
    if (!outside(stone) || m.cooldown[key]>now || m.places?.[key]?.at>=row.at ||
        !net.gates.some(p=>distance(p,stone)<=180) ||
        !r.provisionVendors?.some(p=>distance(p,stone)<=250) ||
        !r.magicVendors?.some(p=>distance(p,stone)<=250) ||
        t.grounds.some(p=>distance(p,stone)<96 && p.level>stats.level+3)) continue;
    const scan=p=>{
      const xy=worldXY(p.objCellId,p.x,p.y);
      return routeExposure(r.landscape,xy,xy,stats.level,850);
    };
    const old=scan(home),area=scan(stone);
    if (!(old?.rolls>=20 && old.peer*10<old.rolls && area?.peer>=12 &&
        area.peer*5>=area.rolls && 4*area.high<=area.peer)) continue;
    return {...stone,kind:"revisit",key,errand:"attune",town:t.name,extended:true,
      distance:distance(stone,pose),score:200};
  }
}

// A scrivener and an archmage can be a short walk from the physical
// bind. Walk to the verified landing once after stocking up. The
// actual spell still requires a single matching live stone in range.
export function stoneGoal(c,pose,live) {
  const {memory:m,bot:{host:h,combat},now}=c,home=m.returnPoint;
  if (!outside(home) || !outside(pose) || !(home.at<=now) || m.pending || m.assignment || m.fatigue ||
      m.withdrawing || m.dungeons?.open || m.prospects?.open || m.danger?.until>now ||
      m.recoveringSince!=null || combat.locked || combat.underAttack?.()!==false ||
      !Array.isArray(live) || live.some(p=>p.kind==="creature" && !(distance(pose,p)>36))) return;
  const move=betterStone(c,pose);
  if (move) return move;
  if (!c.magic?.tie || m.magicLink || !h.CastSpellAt || !(now-home.at<=7200000)) return;
  const key="revisit:tie:"+home.objCellId,metres=distance(pose,home);
  if (!(metres>8 && metres<=320) || m.cooldown[key]>now || m.places?.[key]?.at>=home.at) return;
  const practice=quietTravel(c,pose,live,{stone:true});
  if (!ready(c,"tie",practice) || !ready(c,"recall",practice) ||
      homeStones(c,home).length!==1) return;
  return {...point(home),kind:"revisit",key,name:"Life Stone",errand:"tie",
    distance:metres,score:200};
}

function liveStone(h,pose,live,s) {
  const candidates=live.filter(p=>p.guid && s.wcid===p.wcid && s.name===p.name &&
    (h.TryGetObjectDescFlags?.(p.guid)&0x4000) && distance(s,p)<1 && distance(pose,p)<=10)
    .map(stonePoint).filter(p=>outside(p));
  if (candidates.length===1) return candidates[0];
}

export function attuneOrder(c,pose,live,goal) {
  const stone=stoneGoal(c,pose,live);
  if (stone?.errand!=="attune" || stone.key!==goal.key || stone.distance>5) return;
  const p=liveStone(c.bot.host,pose,live,stone);
  if (p) return {kind:"attune",key:stone.key,guid:p.guid,wcid:p.wcid,stone:point(p),town:stone.town};
}

export function linkCandidate(c,pose,live) {
  const {memory:m,bot:{host:h}}=c, home=m.returnPoint;
  if (m.magicLink || !matches(pose,home) || !(home.at<=c.now && c.now-home.at<=7200000) ||
      !h.CastSpellAt || !Array.isArray(live)) return;
  const practice=quietTravel(c,pose,live,{stone:true});
  const spell=ready(c,"tie",practice);
  if (!spell || !ready(c,"recall",practice)) return;
  const stones=homeStones(c,home);
  if (stones.length!==1) return;
  const p=liveStone(h,pose,live,stones[0]);
  if (!matches(p,home)) return;
  return {kind:"tie",key:"spell:"+spell,spell,guid:p.guid,wcid:p.wcid,stone:point(p)};
}

export function linkedRecall(c,pose,order,live) {
  const {memory:m,bot:{host:h}}=c;
  const link=m.magicLink;
  if (order?.kind!=="recall" || !pose?.objCellId || !h.CastSelf ||
      !matches(link,m.returnPoint) || !(link.at<=c.now) ||
      (!isEnvCellId(pose.objCellId) && distance(link,pose)<=24)) return;
  if (order.report && reportRecall(c,pose,live)!==order.report) return;
  const repeat=order.network && m.dungeons?.open?.outdoor?.paid?.recovering &&
    m.magicReturnAt>=link.at && repeatCast(c,m.magicReturnAt);
  const practice=!order.rescue && !order.returnTrip && (order.buyer || order.supplier || order.network || order.report) &&
    quietTravel(c,pose,live,{stone:true,report:order.report,repeat});
  const spell=ready(c,"recall",practice);
  if (spell) return {...order,spell,landing:point(link)};
}

// The client reports PortalBitmask as assessment property 111. ACE
// uses NoRecall (0x20) for NoTie too. NoSummon (0x10) is independent.
export function passage(c,gate,probe,landing) {
  // Walking into a portal bypasses the explicit UseObject transaction.
  // Only a known NoRecall crossing preserves the prior destination.
  if (c.memory.portalLinks?.last && !(probe?.checked && gate?.wcid===probe.wcid &&
      gate.name===probe.name && (probe.mask&0x20))) delete c.memory.portalLinks.last;
  if (!probe?.checked || gate?.wcid!==probe.wcid || gate.name!==probe.name ||
      !available(c,probe) || !landing?.objCellId) return;
  const {name,wcid,mask,min,max}=probe;
  const link={name,wcid,mask,min,max,landing:point(landing)};
  // ACE tracks one LastPortalDID separately from primary/secondary
  // ties. A successful crossing is still insufficient evidence of XP.
  (c.memory.portalLinks ??= {}).last={...link,at:c.now};
  return link;
}

export function sameLanding(p,q) {
  if (!(p?.objCellId && q?.objCellId)) return false;
  if (outside(p) && outside(q)) return distance(p,q)<=24;
  return isEnvCellId(p.objCellId) && p.objCellId===q.objCellId && distance(p,q)<=12;
}

// Retain only personal, productive trips. Include both travel legs in
// the comparison. Never award a destination for incidental transit XP.
export function recordHunt(c,gate,{near,known,level,gain,duration,baseline,safe,peerGain}) {
  if (!gate?.wcid) return;
  const m=c.memory,book=m.portalHunts ??= {}, rate=Math.round(gain*60000/duration);
  const keep=available(c,gate) && safe && near>=2 && known>=near && 2*near>=known &&
    gain>0 && duration>0 && (rate>=Math.max(1,baseline) || gate.dungeon && peerGain) && level>=1;
  if (keep) book[gate.wcid]={...gate,near,known,level,rate,at:c.now};
  else delete book[gate.wcid];
  c.emit("portal-yield",{wcid:gate.wcid,near,known,rate,baseline,level,peerGain:peerGain || undefined,keep:!!keep});
}

function hunt(c,wcid) {
  const row=c.memory.portalHunts?.[wcid];
  if (available(c,row) && row.wcid===wcid && c.now>=row.at && c.now-row.at<=21600000 &&
      row.level>=.8*c.stats.level && row.level<=1.2*c.stats.level &&
      row.near>=2 && row.near*2>=row.known && row.rate>0) return row;
}

export function portalCandidate(c,pose,live,gate) {
  const {memory:m,bot:{host:h}}=c;
  if (!gate?.wcid || !h.CastSpellAt || !h.CastSelf || !pose?.objCellId || !Array.isArray(live) ||
      m.cooldown["tie:"+gate.wcid]>c.now) return;
  const row=hunt(c,gate.wcid);
  if (!row || row.name!==gate.name || slots.some(k=>m.portalLinks?.[k]?.wcid===gate.wcid)) return;
  const source=live.filter(p=>p.kind==="portal" && p.wcid===row.wcid && p.name===row.name && p.guid &&
    (!gate.guid || gate.guid===p.guid) && distance(p,gate)<3 && distance(pose,p)<=26);
  if (source.length!==1) return;
  const {guid}=source[0],read=k=>h.TryGetObjectIntProperty?.(guid,k);
  const proof={...row,mask:read(111),min:read(86) ?? row.min,max:read(87) ?? row.max};
  if (!available(c,proof)) return;
  // Use an empty slot first. An expired or disqualified hunt may be
  // replaced. A productive existing link survives a marginal upgrade.
  const quiet=quietTravel(c,pose,live);
  const options=slots.filter(k=>ready(c,k+"Tie",quiet) && ready(c,k+"Recall",quiet))
    .map(k=>({k,old:m.portalLinks?.[k],score:hunt(c,m.portalLinks?.[k]?.wcid)?.rate || 0}))
    .sort((a,b)=>a.score-b.score || !!a.old-!!b.old);
  const best=options[0];
  if (!best || best.score*1.25>=row.rate) return;
  const slot=best.k,spell=travelSpells[slot+"Tie"][0];
  return {kind:"tie",key:"tie:"+gate.wcid,spell,guid,wcid:row.wcid,slot,link:proof};
}

export function portalRecall(c,pose,gate,live) {
  const {memory:m,bot:{host:h}}=c;
  if (!outside(pose) || !gate?.wcid || !h.CastSelf || m.cooldown["portal-recall:"+gate.wcid]>c.now ||
      m.withdrawing || m.danger?.until>c.now || m.recoveringSince!=null ||
      !(c.pack()?.kitUses>=6) || c.stats.vitals[1].current<.95*c.stats.vitals[1].max) return;
  // The hall is a transport leg, never evidence of a hunt. Require a
  // personal, recent crossing of this actual entrance into this hall.
  const last=m.portalLinks?.last, network=c.research?.dungeons?.network;
  const hall=last?.wcid===gate.wcid && isEnvCellId(last.landing?.objCellId) &&
    last.landing.objCellId>>>16===network?.lb && c.now-last.at<=21600000 && !c.health?.vitae &&
    network.gates?.some(p=>p.wcid===gate.wcid && p.name===gate.name);
  const row=hall ? last : hunt(c,gate.wcid);
  if (!row || row.name!==gate.name || outside(row.landing) && distance(row.landing,pose)<360) return;
  const repeat=row.dungeon && repeatCast(c,m.dungeons?.confirmedLink);
  const practice=quietTravel(c,pose,live,{repeat});
  if (c.health?.vitae && !(repeat && practice)) return;
  for (const slot of hall ? ["last"] : [...slots,"last"]) {
    const link=m.portalLinks?.[slot];
    if (link?.wcid!==gate.wcid || link.name!==gate.name || !sameLanding(row.landing,link.landing) ||
        !available(c,link) || !(link.at<=c.now)) continue;
    const spell=ready(c,slot+"Recall",practice);
    if (spell) return {kind:"portal-recall",key:"portal-recall:"+gate.wcid,slot,wcid:gate.wcid,
      name:gate.name,spell,from:point(pose),landing:point(link.landing),...(hall && {network:true})};
  }
}
