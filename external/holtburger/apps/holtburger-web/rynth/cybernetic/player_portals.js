import { isEnvCellId } from "../nav_frame.js";
import { distance } from "./trail.js";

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

export function portalAppraisals(c) {
  const h=c.bot.host, m=c.memory;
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
      const keys=Object.keys(rows);
      if (keys.length>limit) {
        const other=keys.filter(k=>k!==key);
        delete rows[other.reduce((a,b)=>rows[a].at<=rows[b].at?a:b)];
      }
      c.emit("portal-appraisal",facts);
    }
    return s.facts;
  }
  // Two appraised sightings of the same static object with neither
  // a click nor a contact trigger can spare a long optional return.
  // Live access, recovery, and contact decisions remain independent.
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
  return {read,allows,deny,forget,contactEvidence,reset:()=>live.clear()};
}
