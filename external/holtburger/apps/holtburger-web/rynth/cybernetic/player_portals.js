import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";
import { tile } from "./planner.js";

// The origin still identifies the actual portal. For a portal indoors
// an outdoor bearing needs a separate point where the player stood.
export function portalView(p) {
  if (!p?.objCellId) return;
  if (!isEnvCellId(p.objCellId)) return p;
  const v=p.viewpoint, n=v?.objCellId&65535;
  if (n>=1 && n<=64 && v.cellResolved!==false && [v.x,v.y,v.z,p.x,p.y,p.z].every(Number.isFinite) &&
      distance(v,p)<=144) return v;
}

// Client evidence only. An advertised destination is a display hint,
// never a landing, route, label match, or permission to use an entrance.
const limit=128;
export const needsQuest=reason=>reason==="quest-required" || reason==="quest-expired";
// PhysicsState from the visible object, independent of its click action.
// A transparent contact volume must report collisions and cannot ignore
// them. Invisible objects and missing state are not evidence of a walk-in.
const ETHEREAL=0x04, REPORT=0x08, IGNORE=0x10, NO_DRAW=0x20;
export const reportsContact=state=>
  (state&(ETHEREAL|REPORT|IGNORE|NO_DRAW))===(ETHEREAL|REPORT);
function marker(value) {
  if (typeof value!=="string" || !value.trim()) return;
  let n=2166136261;
  for (let i=0;i<Math.min(value.length,256);i++) n=Math.imul(n^value.charCodeAt(i),16777619);
  return n>>>0;
}
function properties(h,p,a) {
  const props=a.properties || {};
  const int=(name,id)=>props.ints?.[name] ?? props.ints?.[id] ?? h.TryGetObjectIntProperty?.(p.guid,id);
  const string=(name,id)=>props.strings?.[name] ?? props.strings?.[id] ?? h.TryGetObjectStringProperty?.(p.guid,id);
  const min=int("MinLevel",86), max=int("MaxLevel",87), use=int("UseRequiresLevel",369);
  const flags=int("PortalBitmask",111);
  if ([min,max,use,flags].some(n=>n!=null && (!Number.isSafeInteger(n) || n<0 || n>0xffffffff)) ||
      max>0 && Math.max(min ?? 0,use ?? 0)>max) return;
  const restriction=string("QuestRestriction",37), quest=string("Quest",33);
  const advertised=marker(string("AppraisalPortalDestination",38));
  return {wcid:p.wcid,...(min!=null && {min}),...(max!=null && {max}),...(use!=null && {use}),
    ...(flags!=null && {flags}),...(quest && {quest:true,questTag:marker(quest)}),
    ...(restriction && {requiresQuest:true,restrictionTag:marker(restriction)}),
    ...(advertised!=null && {advertised})};
}

// A history worth comparing still has to pay for a fresh approach.
// Share the evidence threshold with the expedition price calculation.
export function supportsReturn(s,level) {
  return s.returns>0 && s.paidReturns>=8 && s.paidInside>=120000 && s.paidLevel>0 &&
    Math.abs(level-s.paidLevel)<=Math.max(1,s.paidLevel*.2);
}

// Keep a clean first sample long enough to price one follow-up.
// This does not qualify the visit for the ordinary repeat rate.
export function supportsFollowUp(s,level) {
  return s.history?.n===1 && s.returns===1 && s.paidReturns>=3 && s.paidInside>=120000 &&
    s.lastPaid===s.at && s.paidLevel>0 && level>=s.paidLevel &&
    level-s.paidLevel<=Math.max(1,.1*s.paidLevel) && !s.withdrawals && !s.dry && !s.deaths;
}

export function portalAppraisals(c) {
  const h=c.bot.host, m=c.memory;
  // When one crowded landblock would erase the only local sighting
  // of another type, keep the personal close approach. The grouping
  // key is only for replacement, never for access or destination facts.
  function spareRoom(rows,order,oldest,fresh) {
    const old=rows[oldest];
    if (rows!==m.discovery?.openings || isEnvCellId(old.objCellId) ||
        old.triggerAt!==old.at || !fresh(old.foot?.at) || !old.foot.objCellId ||
        isEnvCellId(old.foot.objCellId) || old.foot.cellResolved===false || !(distance(old.foot,old)<=60)) return;
    function group(key,p) {
      const a=m.portalFacts?.[key];
      if (!Number.isSafeInteger(a?.wcid) || a.wcid<=0 || !Number.isSafeInteger(a.advertised) || a.advertised<=0 ||
          !Number.isSafeInteger(a.flags) || a.flags<0 || a.flags>0xffffffff ||
          a.min || a.max || a.use || p.min || p.max || a.quest || a.requiresQuest ||
          p.inactiveAt!=null || p.delay || p.checked!=null || !fresh(a.at) || !fresh(p.at) ||
          !portalView(p) || key!=="portal:"+a.wcid+":"+tile(p) || m.portals?.[key] ||
          m.places?.[key]?.failures || !allows(key)) return;
      return [p.objCellId>>>16,a.wcid,a.advertised,a.flags].join("/");
    }
    const first=group(oldest,old);
    if (!first) return;
    const rooms=new Map();
    let largest;
    for (const key of order) {
      if (key===oldest) continue;
      const p=rows[key], tag=group(key,p);
      if (!tag) continue;
      if (tag===first) return;
      if (!isEnvCellId(p.objCellId) || p.roomSeen!==p.at) continue;
      if (!rooms.has(tag)) rooms.set(tag,{n:0,key});
      const r=rooms.get(tag);
      if (p.at<rows[r.key].at) r.key=key;
      if (++r.n>=3 && (!largest || r.n>largest.n)) largest=r;
    }
    return largest?.key;
  }
  // A busy room can evict the evidence for a previous hunt or the
  // entrance and exits of another interchange. Reserve space only
  // during eviction. No timestamp, access decision or route changes.
  function trim(rows,size=limit,added) {
    const keys=Object.keys(rows);
    if (keys.length<=size) return;
    const fresh=at=>at>=0 && at<=c.now && c.now-at<86400000;
    const keep=new Set();
    // A cluster can fill the book just before the sought entrance
    // comes into view. Hold one matched sighting and appraisal only
    // for the lifetime of the current walk. Never refresh either one.
    const key=c.voyages?.searchKey?.(), a=m.portalFacts?.[key];
    const record=m.portals?.[key], p=record?.from || m.discovery?.openings?.[key];
    const held=key && rows[key] && fresh(rows[key].at) && fresh(a?.at) &&
      fresh(record?.at ?? p?.at) && a.wcid && portalView(p) && key==="portal:"+a.wcid+":"+tile(p) &&
      (!record || record.wcid===a.wcid) && p.inactiveAt==null && allows(key) ? key : undefined;
    if (held) keep.add(held);
    const halls=Object.entries(m.transfers || {}).filter(([key,b])=>{
      const r=m.portals?.[key], v=r?.visit;
      return r && fresh(b.at) && r.at===b.entered && r.cell===b.cell && fresh(r.at) &&
        v?.at===b.at && v.reason==="returned" && !v.risk && v.lowHp>=90 &&
        b.exits?.length>=3 && !m.portalDenials?.[key];
    }).sort((a,b)=>b[1].at-a[1].at);
    for (const [key,b] of halls.slice(0,2)) {
      keep.add(key);
      if (rows!==m.discovery?.openings)
        for (const [wcid,cell] of b.exits.slice(0,32)) keep.add("portal:"+wcid+":"+cell);
    }
    // A paid destination needs both the witnessed landing and its
    // appraisal. An outdoor sighting is unnecessary for this return.
    if (rows!==m.discovery?.openings) {
      const hunts=Object.entries(m.expeditions || {}).filter(([key,s])=>{
        if (!fresh(s.lastPaid) || m.portalDenials?.[key] ||
            !(supportsReturn(s,m.level) || supportsFollowUp(s,m.level))) return false;
        const r=m.portals?.[key], a=m.portalFacts?.[key];
        return r && a && a.wcid===s.wcid && fresh(a.at) && r.wcid===s.wcid && fresh(r.at) &&
          r.cell===s.cell && r.visit?.at===s.at && fresh(s.at) &&
          s.from?.objCellId && portalView(r.from) && distance(s.from,r.from)<3;
      }).sort((a,b)=>b[1].lastPaid-a[1].lastPaid);
      for (const [key] of hunts.slice(0,4)) keep.add(key);
    }
    // Reaching the displayed minimum is when the player can start
    // testing an entrance. Preserve a few accessible leads as well as
    // the next unlocks. The old sighting can only justify looking again.
    const ready=[], pending=[];
    for (const [key,p] of Object.entries(m.discovery?.openings || {})) {
      const a=m.portalFacts?.[key];
      if (!a?.wcid || !(m.level>0 && p.min>0 && p.min===Math.max(a.min || 0,a.use || 0)) ||
          !p.objCellId || key!=="portal:"+a.wcid+":"+tile(p) || (p.max || 0)!==(a.max || 0) ||
          p.max>0 && p.max<Math.max(m.level,p.min) || m.places?.[key]?.failures ||
          a.requiresQuest || m.portalDenials?.[key] || m.portals?.[key] ||
          p.inactiveAt!=null || !fresh(p.at) || !fresh(a.at)) continue;
      const room=isEnvCellId(p.objCellId);
      if (room ? p.roomSeen!==p.at || !portalView(p) : p.triggerAt!==p.at) continue;
      if (p.min>m.level) pending.push([key,p]);
      else if (allows(key)) ready.push([key,p]);
    }
    ready.sort((a,b)=>b[1].min-a[1].min || b[1].at-a[1].at);
    pending.sort((a,b)=>a[1].min-b[1].min || b[1].at-a[1].at);
    for (const [key] of ready.slice(0,4)) keep.add(key);
    for (const [key] of pending.slice(0,4)) keep.add(key);
    const count=keys.length-size;
    const eligible=keys.filter(k=>k!==added && !(keep.has(k) && fresh(rows[k].at)));
    const order=eligible.length>=count ? eligible : keys.filter(k=>k!==added && (size<2 || k!==held));
    if (count===1) {
      const oldest=order.reduce((a,b)=>rows[a].at<=rows[b].at?a:b);
      delete rows[spareRoom(rows,order,oldest,fresh) ?? oldest];
      return;
    }
    order.sort((a,b)=>rows[a].at-rows[b].at);
    for (const k of order.slice(0,count)) delete rows[k];
  }
  // The client can report a quest requirement only at contact. Keep it
  // apart from the appraisal and from high-turnover movement history.
  function deny(key,reason,at=c.now) {
    if (!needsQuest(reason) || !/^portal:[1-9]\d*:/.test(key) || !(at>=0 && Number.isFinite(at)) ||
        m.portals?.[key]?.cell && m.portals[key].at>=at) return;
    delete m.discovery?.openings?.[key];
    const rows=m.portalDenials ??= {};
    if (rows[key]?.at>=at) return;
    rows[key]={at,reason};
    const keys=Object.keys(rows);
    if (keys.length>limit) delete rows[keys.reduce((a,b)=>rows[a].at<=rows[b].at?a:b)];
  }
  // Object handles live only in this session. Keep a single compact sheet
  // per observed type and location, including inaccessible entrances.
  const live=new Map();
  const forget=guid=>live.delete(guid);
  function read(p,key,request,refresh=false) {
    if (!p?.guid || !Number.isSafeInteger(p.wcid) || p.wcid<=0 || p.wcid>0xffffffff || p.kind!=="portal" ||
        !key || !h.TryGetObjectAppraisal) return false;
    let s=live.get(p.guid);
    const replaced=s && (s.key!==key || s.wcid!==p.wcid);
    if (!s || replaced || c.now<s.last || c.now-s.last>3000) {
      if (live.size>=32) live.delete(live.keys().next().value);
      // A cached response for the previous occupant may still be
      // present until the client signals a fresh ObjectAppraised.
      s={key,wcid:p.wcid,start:c.now,wait:replaced || s?.wait};
      live.set(p.guid,s);
    }
    s.last=c.now;
    if (!refresh && s.facts && m.portalFacts?.[key]===s.facts) return s.facts;
    const a=!s.wait && h.TryGetObjectAppraisal(p.guid);
    if (!a) {
      // The web client issues IdentifyObject on portal creation. Allow
      // that response to arrive before making one fallback request.
      s.facts=undefined;
      delete s.inactive;
      if (request && !s.asked && p.distance<=72 && (!h.autoIdentifiesPortals || c.now-s.start>=2000)) {
        const sent=request(p.guid,"entrance:"+key,30000);
        if (sent!=null) s.asked=true;
      }
      return null;
    }
    s.facts=undefined;
    if (!a.identifySuccess || a.guid!==p.guid || a.wcid!=null && a.wcid!==p.wcid) return false;
    const facts=properties(h,p,a);
    if (!facts) return false;
    const rows=m.portalFacts ??= {}, old=rows[key];
    if (old && Object.keys(old).length===Object.keys(facts).length+1 &&
        Object.keys(facts).every(k=>facts[k]===old[k])) {
      if (c.now-old.at>=30000) old.at=c.now;
      s.facts=old;
    } else {
      rows[key]=s.facts={...facts,at:c.now};
      trim(rows,limit,key);
      c.emit("portal-appraisal",facts);
    }
    return s.facts;
  }
  // Wait out one explicit negative reading while that object is in
  // sight. Only a corroborated observation survives loss of sight.
  // Keep this separate from access, proven routes and known exits.
  function inactive(p,key) {
    if (!p?.objCellId || m.portals?.[key] || p.wcid && key!=="portal:"+p.wcid+":"+tile(p)) return false;
    const seen=m.discovery?.openings?.[key],at=seen?.inactiveAt;
    if (Number.isSafeInteger(at) && at>=0 && at<=c.now && seen.objCellId===p.objCellId &&
        distance(p,seen)<1) return true;
    const s=p.guid && live.get(p.guid), probe=s?.inactive;
    return !!probe && s.last===c.now && s.key===key && s.wcid===p.wcid &&
      probe.facts===s.facts && probe.at<=c.now && c.now-probe.at<=3000 &&
      probe.cell===p.objCellId && probe.x===p.x && probe.y===p.y && probe.z===p.z;
  }
  // Only two consistent observations of a visible, appraised object
  // with neither a click nor a collision trigger count as inactive.
  function contactEvidence(p,key,facts) {
    const s=live.get(p.guid);
    if (!s || s.facts!==facts || s.key!==key || s.wcid!==p.wcid || s.last!==c.now) return;
    const state=h.TryGetObjectState?.(p.guid);
    if (!Number.isSafeInteger(state) || state<0 || state>0xffffffff ||
        state&(NO_DRAW|0x4000) || p.flags&(0x40|0x80)) {
      delete s.inactive;
      return;
    }
    const usable=h.CanUseObject?.(p.guid);
    if (usable===true || reportsContact(state)) {
      delete s.inactive;
      return true;
    }
    if (usable!==false || (state&(ETHEREAL|REPORT|IGNORE))!==(ETHEREAL|IGNORE)) {
      delete s.inactive;
      return;
    }
    const prev=s.inactive;
    if (!prev || prev.facts!==facts || prev.cell!==p.objCellId || prev.x!==p.x || prev.y!==p.y || prev.z!==p.z ||
        c.now-prev.at>3000 || c.now<prev.at) {
      s.inactive={facts,cell:p.objCellId,x:p.x,y:p.y,z:p.z,at:c.now};
    } else if (c.now-prev.at>=500) return false;
  }
  function allows(key,recheck=false) {
    if (m.portalDenials?.[key] && !recheck) return false;
    const r=m.portalFacts?.[key];
    // Absence of a restriction only clears this veto. Entering still
    // needs the controller's own evidence for the action.
    if (!r) return true;
    if (!(m.level>0) || r.min>m.level || r.use>m.level || r.max>0 && r.max<m.level ||
        r.requiresQuest && !recheck) return false;
    // Match the client's inspection flags against the player's current
    // status. A missing or ambiguous status cannot clear a restriction.
    if (!(r.flags&0x0e)) return true;
    const status=h.TryGetPortalTraveller?.()?.pkStatus;
    const block=status===4?2:status===0x40?4:status===2?8:0;
    return !!block && !(r.flags&block);
  }
  return {read,allows,deny,forget,trim,contactEvidence,inactive,reset:()=>live.clear()};
}
