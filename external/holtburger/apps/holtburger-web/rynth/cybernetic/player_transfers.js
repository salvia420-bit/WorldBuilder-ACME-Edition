import { isEnvCellId } from "../nav_frame.js";
import { tile, distance } from "./planner.js";
import { portalView } from "./player_portals.js";
import { groundQuote } from "./player_strategy.js";
import { REVIEW_MS } from "./player_economy.js";

// A useful interchange can pay no XP at all. Remember the entrance
// only after a confirmed trip in AND a different confirmed trip out.
// Count options, not sightings or names. Unknown exits are experiments,
// never edges to their advertised destinations.
const DAY=86400000, MIN=3, LIMIT=32;
const fresh=(at,now)=>at>=0 && at<=now && now-at<DAY;
const id=(wcid,cell)=>"portal:"+wcid+":"+cell;
export function transferBook(c,outdoorLanding,slowProgress) {
  const m=c.memory;

  // The landing itself can be a quiet patch of ground. Follow one
  // continuous outdoor interval from a witnessed connection. Keep
  // its receipts separate from the room, spell and ground ledgers.
  let field, pendingExit;
  function interrupt() {field=pendingExit=undefined;}
  function startField(t,out,result) {
    if (!m.level || m.level!==result.level || result.paid || !Number.isSafeInteger(result.inside) ||
        !(result.inside>0 && result.inside<REVIEW_MS && c.now>=out.at && c.now-out.at<=120000) ||
        out.life!==m.metrics.deaths) return;
    field={key:t.exit.key,out,level:m.level,inside:result.inside,seen:c.now,
      xp:0,paid:0,best:0,retreats:0};
  }
  // A short walk through a building by the landing still costs time.
  // Require a continuous local round trip before the first outdoor
  // receipt. Discard the trial on another transfer or an uncertain step.
  function localStop(f,p,outside,age) {
    if (!f.stop && (age>=120000 || f.paid || f.retreats || f.buildingMs!=null)) return outside;
    const cell=p?.objCellId;
    const local=Number.isSafeInteger(cell) && cell>0 && cell<=0xffffffff &&
      cell>>>16===f.out.cell>>>16 && p.cellResolved===true &&
      Number.isFinite(p.x) && p.x>=0 && p.x<192 && Number.isFinite(p.y) && p.y>=0 && p.y<192 &&
      Number.isFinite(p.z);
    if (!outside || f.stop) {
      if (!local || !f.step || c.now-f.seen>2000 || f.retreats || !(distance(f.step,p)<=12)) return false;
      f.stop ??= {from:f.step,at:c.now};
      const elapsed=c.now-f.stop.at, range=distance(f.stop.from,p);
      if (elapsed>(f.stop.shopping && !f.stop.paid ? 120000 : 60000) || !(range<=24)) return false;
      if (outside) {
        if (!(range<=12 && elapsed>0)) return false;
        f.buildingMs=elapsed;
        delete f.stop;
      } else {
        if (!isEnvCellId(cell)) return false;
        f.stop.cell=cell;
      }
    }
    // Snapshot the coordinates, since a client may reuse its pose object.
    f.step=local && f.buildingMs==null ?
      {objCellId:cell,x:p.x,y:p.y,z:p.z} : undefined;
    return true;
  }
  // A confirmed shop can occupy a short side trip. It earns no XP
  // and the same continuity, range and return checks still apply.
  function shopped(p,pose) {
    const f=field, stop=f?.stop;
    if (stop && !stop.paid && p?.kind==="shop" && p.guid && p.opened && !p.refused && !p.interrupted &&
        p.sent>=stop.at && p.sent<=c.now && c.now-stop.at<=60000 && pose?.cellResolved===true &&
        pose.objCellId===stop.cell && c.now>=f.seen && c.now-f.seen<=2000) stop.shopping=true;
  }
  // An unexplained arrival cannot create an entrance. A later witnessed
  // crossing can still test one exit from a previously surveyed room.
  // Recheck the actual crossing record and landing on the next survey.
  function directExit(g,cell,local) {
    if (!local || local.risk || local.unsure || local.paid || !m.level || local.level!==m.level ||
        local.life!==m.metrics.deaths || !g?.wcid || !isEnvCellId(g.objCellId) ||
        local.cell>>>16!==g.objCellId>>>16 || g.key!==id(g.wcid,g.objCellId) ||
        !outdoorLanding(cell) || !(local.entered>=0 && local.entered<=g.start && g.start<=c.now &&
        local.seen>local.entered && c.now-local.entered<REVIEW_MS && c.now>=local.seen &&
        c.now-local.seen<=2000) || m.danger[tile(outdoorLanding(cell))]>c.now ||
        !available(g.key,g.wcid,g.objCellId)) return;
    const observed=Object.entries(m.transfers || {}).some(([key,t])=>{
      const entry=m.portals[key];
      return entry && t && entry.at===t.entered && entry.cell===t.cell && entry.visit?.at===t.at &&
        entry.visit?.reason==="returned" && !entry.visit.risk && entry.visit.lowHp>=90 &&
        fresh(t.at,c.now) && t.cell>>>16===g.objCellId>>>16 &&
        Array.isArray(t.exits) && t.exits.some(p=>p?.[0]===g.wcid && p[1]===g.objCellId);
    });
    if (observed) pendingExit={key:g.key,from:g.objCellId,wcid:g.wcid,cell,at:c.now,
      inside:c.now-local.entered,level:m.level,life:local.life};
  }
  function follow(pose,hp) {
    if (pendingExit) {
      const p=pendingExit, out=m.portals[p.key];
      pendingExit=undefined;
      if (out?.at===p.at && out.cell===p.cell && out.wcid===p.wcid && out.from?.objCellId===p.from &&
          p.life===m.metrics.deaths && p.level===m.level && hp>=.9 && pose?.cellResolved===true &&
          pose?.objCellId===p.cell && c.now>=p.at && c.now-p.at<=5000) {
        startField({exit:p},out,p);
        if (field) field.exitOnly=true;
      }
    }
    const f=field;
    if (!f) return;
    const out=f.out, age=c.now-out.at;
    if (!(age>=0 && c.now>=f.seen && c.now-f.seen<=10000 && m.level===f.level &&
        m.portals[f.key]===out && out.life===m.metrics.deaths && hp>=.6 &&
        pose?.cellResolved!==false)) return interrupt();
    const outside=!!outdoorLanding(pose?.objCellId);
    if (!localStop(f,pose,outside,age)) return interrupt();
    f.seen=c.now;
    f.hp=hp;
    f.here=outside ? pose.objCellId : undefined;
    if (age<REVIEW_MS) return;
    interrupt();
    saveField(f,false);
  }
  function saveField(f,departed) {
    const out=f.out,age=c.now-out.at;
    if (!(f.mixed && f.paid>=6 && f.last>=c.now-REVIEW_MS/2)) return;
    // A second withdrawal is useful evidence only when play recovered
    // after both. Require a full interval and six further paid fights.
    const resumed=f.retreats===2 ? f.paid-f.before : 0;
    if (f.retreats===2 && (departed || f.paid<18 || resumed<6 || !(f.hp>=.9))) return;
    const rows=m.transferFields ??= {};
    const row=rows[f.key]={at:c.now,arrival:out.at,cell:out.cell,level:f.level,...(f.exitOnly && {exitOnly:true}),
      ms:age+f.inside,paid:f.paid,xp:f.xp,best:f.best,last:f.last,retreats:f.retreats,
      ...(f.retreats===2 && {resumed}),...(departed && {departed:true})};
    const keys=Object.keys(rows);
    if (keys.length>16) delete rows[keys.reduce((a,b)=>rows[a].at<=rows[b].at?a:b)];
    c.emit("transfer-field",{ms:row.ms,paid:row.paid,linked:row.xp,retreats:row.retreats,
      ...(departed && {departed:true}),
      ...(f.exitOnly && {exitOnly:true}),
      ...(f.buildingMs && {buildingMs:f.buildingMs})});
  }
  function receipt(e) {
    pendingExit=undefined;
    detour=undefined;
    const f=field;
    if (f?.stop) {
      f.stop.paid=true;
      return;
    }
    if (!f || !(e?.wcid && Number.isSafeInteger(e.gain) && e.gain>0 &&
        Number.isSafeInteger(f.xp+e.gain) && c.now-f.out.at<REVIEW_MS && c.now>=f.seen &&
        c.now-f.seen<=2000 && f.here && e.pose?.objCellId===f.here && e.pose.cellResolved!==false &&
        (e.level==null || e.level===f.level))) return;
    const block=f.here>>>16;
    f.first ??=block;
    if (block!==f.first) f.mixed=true;
    f.paid++;
    f.xp+=e.gain;
    f.best=Math.max(f.best,e.gain);
    f.last=c.now;
  }
  function caution(death) {
    pendingExit=undefined;
    detour=undefined;
    if (!field) return;
    if (death || field.retreats>=2 || field.retreats && !(field.paid>field.before &&
        c.now-field.warning>=120000 && field.last>field.warning)) return interrupt();
    field.retreats++;
    field.before=field.paid;
    field.warning=c.now;
  }
  // Discount the best single win and the whole time in transit. A
  // change of landing, level or crossing retires the comparison.
  function fieldPays(key,out,prior) {
    const r=m.transferFields?.[key];
    if (!r || ![r.xp,r.best,r.paid,r.retreats,r.cell,r.level,r.at,r.ms,r.arrival,r.last].every(Number.isSafeInteger))
      return false;
    const age=r.at-out.at, cut=r.departed===true;
    if (r.retreats===2 && !(r.paid>=18 && Number.isSafeInteger(r.resumed) &&
        r.resumed>=6 && r.resumed<r.paid)) return false;
    if (cut && !(age>=REVIEW_MS/2 && age<REVIEW_MS && !r.retreats && r.last>=out.at+age/2)) return false;
    if (!(prior>0 && r.arrival===out.at && r.cell===out.cell && r.level===m.level &&
        r.at<=c.now && (cut || age>=REVIEW_MS) && age<=REVIEW_MS+10000 &&
        r.ms>age && r.ms-age<REVIEW_MS && r.paid>=6 && r.xp>r.best && r.best>0 &&
        r.best>=r.xp/r.paid && r.retreats>=0 && r.retreats<=2 && r.last<=r.at &&
        r.last>=r.at-REVIEW_MS/2)) return false;
    // A voluntary early departure can preserve measured value but never
    // inflate a rate. Price the unobserved tail as idle time for ranking
    // only. The journal and the XP ledger retain actual time throughout.
    const q=groundQuote({...r,xp:r.xp-r.best,ms:r.ms+(cut?REVIEW_MS-age:0)},prior,c.now);
    return !!q && q.confidence>=.5 && q.value>prior;
  }

  function available(key,wcid,cell) {
    const a=m.portalFacts?.[key];
    return a?.wcid===wcid && fresh(a.at,c.now) && c.portalBook.allows(key) &&
      !(m.cooldown[key]>c.now || m.danger[cell]>c.now || m.places[key]?.streak);
  }
  function option(wcid,cell,origin) {
    const key=id(wcid,cell);
    if (!available(key,wcid,cell)) return;
    const known=m.portals[key];
    if (!known) return {key,unknown:true};
    const land=outdoorLanding(known.cell);
    if (!land || known.wcid!==wcid || known.from?.objCellId!==cell ||
        !fresh(known.at,c.now) || m.danger[tile(land)]>c.now) return;
    const d=distance(origin,{...land,z:origin.z});
    if (!Number.isFinite(d)) return;
    const block=land.objCellId>>>16;
    const row=m.strategy?.blocks?.[block], prior=m.strategy?.plan?.reference;
    const current=row && row.level===m.level && fresh(row.at,c.now);
    const quote=prior>0 && current && groundQuote(row,prior,c.now);
    if (current && (row.deaths || row.retreats>=2 && row.retreats>row.paid) ||
        quote && row.retreats && quote.risk>=.5*quote.estimate) return;
    const paid=!!(quote && quote.confidence>=.5 && quote.value>prior && !row.dry) ||
      fieldPays(key,known,prior);
    return {key,block,paid,back:d<120,d,at:known.at};
  }
  // A newly tried exit can lead to another enclosed room. Keep a
  // comparison only in this session and only for an unbroken, quiet
  // trip back to the exact cell. Charge the whole excursion. The
  // remote room cannot supply a reward, a useful exit or a route.
  let detour;
  function onward(g,cell) {
    const f=field;
    if (!f || !g?.wcid || !Number.isSafeInteger(cell) || cell<=0 || cell>0xffffffff ||
        cell===g.objCellId || !f.here || f.retreats || f.stop || f.level!==m.level ||
        m.portals[f.key]!==f.out || f.out.life!==m.metrics.deaths || !(f.hp>=.9) ||
        !outdoorLanding(g.objCellId) || f.here>>>16!==g.objCellId>>>16 || g.cellResolved===false ||
        g.key!==id(g.wcid,tile(g)) || !available(g.key,g.wcid,tile(g))) return;
    const age=c.now-f.out.at;
    if (age>=REVIEW_MS/2 && age<REVIEW_MS && c.now>=f.seen && c.now-f.seen<=2000 &&
        g.start>=f.out.at && g.start<=c.now && f.last>=f.out.at+age/2) saveField(f,true);
  }
  function crossing(t,g,cell,local) {
    const prev=detour;
    detour=undefined;
    if (!t && !prev) onward(g,cell);
    interrupt();
    if (!t && !prev) directExit(g,cell,local);
    if ((!t?.hub && !prev) || !g || !isEnvCellId(cell) || !isEnvCellId(g.objCellId) ||
        g.key!==id(g.wcid,g.objCellId) || !g.wcid || g.objCellId>>>16===cell>>>16 ||
        c.lastPenalty || m.lossAt!=null || !available(g.key,g.wcid,g.objCellId) ||
        m.danger[cell]>c.now) return;
    const leg={key:g.key,wcid:g.wcid,from:g.objCellId,at:c.now,cell};
    if (t) {
      const entry=m.portals[t.key];
      if (g.departure!=="connections" || !ready(t) || t.exits.get(g.wcid)!==g.objCellId ||
          !entry || entry.at!==t.entered || entry.cell!==t.cell ||
          entry.life!==m.metrics.deaths || t.loops>=2) return;
      detour={t,entry,out:leg,last:c.now};
    } else if (prev.seen && !prev.back && cell===prev.t.cell && c.now>=prev.last &&
        c.now-prev.last<=10000 && witnessed(prev.out) &&
        g.objCellId>>>16===prev.out.cell>>>16 && g.start>=prev.out.at && g.start<=c.now)
      detour={...prev,back:leg,seen:false,last:c.now};
  }
  function witnessed(leg) {
    const r=m.portals[leg.key];
    return r && r.at===leg.at && r.wcid===leg.wcid && r.from?.objCellId===leg.from &&
      r.cell===leg.cell && r.life===m.metrics.deaths && !(m.danger[leg.cell]>c.now) &&
      m.portalFacts?.[leg.key]?.at>=leg.at-40000 && available(leg.key,leg.wcid,leg.from);
  }
  function rejoin(pose,hp,quiet) {
    if (!detour) return;
    const {t,entry,out,back,last,seen}=detour, leg=back || out;
    if (!quiet || !(hp>=.9) || c.lastPenalty || m.lossAt!=null || m.level!==t.level ||
        c.now<last || c.now-last>10000 || c.now-t.entered>=120000 ||
        m.portals[t.key]!==entry || entry.life!==m.metrics.deaths || entry.visit?.at!==out.at ||
        entry.visit.reason!=="interrupted" || entry.cell!==t.cell || entry.at!==t.entered ||
        !available(t.key,entry.wcid,tile(entry.from)) || !witnessed(out) || back && !witnessed(back) ||
        !isEnvCellId(pose?.objCellId) || m.danger[pose.objCellId]>c.now) {
      detour=undefined;
      return;
    }
    // The arrival notification can precede the first updated pose.
    // Never count a stale origin as having stood in the next room.
    if (!seen && c.now-leg.at<=5000 && pose.objCellId===leg.from) return;
    if (pose.cellResolved===false || (seen ? pose.objCellId>>>16!==leg.cell>>>16 :
        pose.objCellId!==leg.cell || c.now-leg.at>5000)) {
      detour=undefined;
      return;
    }
    detour.last=c.now;
    detour.seen=true;
    t.low=Math.min(t.low,hp);
    if (!back) return;
    detour=undefined;
    // Keep the original start, not the age of this landing. Inspect
    // the connected floor afresh before ranking any of its options.
    const loops=(t.loops || 0)+1;
    c.emit("transfer-rejoined",{loops,ms:c.now-out.at});
    return {...t,loops,rejoined:back.at,compared:false,exits:new Map(),hub:false,viable:false,checkedAt:undefined};
  }

  // A new handle for the same portal type does not make a new choice.
  // Two observed exits to the same landblock count as one known route.
  function count(exits,origin) {
    let unknown=0, paid=0;
    const blocks=new Set(), types=new Set();
    for (const [wcid,cell] of exits) {
      const q=option(wcid,cell,origin);
      if (!q || q.back || types.has(wcid)) continue;
      types.add(wcid);
      if (q.unknown) unknown++;
      else if (!blocks.has(q.block)) {
        blocks.add(q.block);
        if (q.paid) paid++;
      }
    }
    return {options:unknown+blocks.size,unknown,paid};
  }
  function survey(t,pose,live,reachable) {
    if (!t?.seen || t.exit || t.risk || t.paid || pose.cellResolved===false ||
        t.cell>>>16!==pose.objCellId>>>16 || !reachable?.has(pose.objCellId)) return;
    const source=m.portals[t.key], origin=portalView(source?.from);
    if (!origin || source.at!==t.entered || source.cell!==t.cell) return;
    let changed=false;
    for (const p of live) {
      if (p.kind!=="portal" || !p.guid || !p.wcid || p.at!==c.now || !(p.distance>=0 && p.distance<=60) ||
          !isEnvCellId(p.objCellId) || p.objCellId>>>16!==t.cell>>>16 || !reachable.has(p.objCellId)) continue;
      const key=id(p.wcid,p.objCellId);
      const a=c.portalBook.read(p,key);
      if (!a || !available(key,p.wcid,p.objCellId) || c.portalBook.contactEvidence(p,key,a)!==true) continue;
      const exits=t.exits ??= new Map();
      if (exits.has(p.wcid) || exits.size>=LIMIT) continue;
      exits.set(p.wcid,p.objCellId);
      changed=true;
    }
    if (!changed || t.exits.size<MIN) return;
    const q=count(t.exits,origin);
    t.checkedAt=c.now;
    t.viable=q.options>=MIN;
    if (!t.viable) return;
    if (!t.hub) c.emit("transfer-options",q);
    t.hub=true;
  }
  function comparing(t,pending=false) {
    if (!(t?.seen && !t.exit && !t.paid && !t.risk && t.low>=.9 &&
        c.now>=t.entered && c.now-t.entered<120000 && !c.goal?.objective)) return false;
    // The old route may be in memory before the scene streams in.
    // Share the original eight seconds with the survey. The wait by
    // itself establishes neither a usable door nor an interchange.
    const age=c.now-(t.rejoined ?? t.entered);
    if (pending && age<8000) {
      if (!t.compared) c.emit("transfer-wait",{remaining:Math.min(8000-age,t.entered+120000-c.now)});
      t.compared=true;
      return true;
    }
    if (!t.hub) return false;
    // Access can change after the first appraisal. Recheck once per
    // observation even when no additional doors have appeared.
    if (t.checkedAt!==c.now) {
      const origin=portalView(m.portals[t.key]?.from);
      t.checkedAt=c.now;
      t.viable=!!origin && count(t.exits,origin).options>=MIN;
    }
    return t.viable;
  }
  function ready(t) {
    return comparing(t) && c.now-(t.rejoined ?? t.entered)>=8000;
  }
  // Keep the ordinary exit checks. Among eligible doors favour
  // productive landings, then new opportunities, then older crossings.
  function rank(t,p) {
    if (!ready(t) || t.exits.get(p.wcid)!==p.objCellId) return;
    const origin=portalView(m.portals[t.key]?.from);
    if (!origin) return;
    const q=option(p.wcid,p.objCellId,origin);
    if (!q) return;
    if (q.back) return 0;
    if (q.paid) return 80;
    if (q.unknown) return 60;
    return 20*Math.min(1,(c.now-q.at)/REVIEW_MS);
  }
  function finish(t,result,entry) {
    const x=t.exit, out=x?.key && m.portals[x.key], origin=portalView(entry.from);
    if (!t.hub || !origin || result.reason!=="returned" || result.risk || result.lowHp<90 ||
        !x?.resolved || !out || out.cell!==x.cell || out.at!==x.at || !outdoorLanding(out.cell) ||
        !out.from?.objCellId || t.exits.get(out.wcid)!==out.from.objCellId ||
        x.key!==id(out.wcid,out.from.objCellId)) return;
    const exits=[...t.exits];
    const q=count(exits,origin);
    if (q.options<MIN) return;
    const rows=m.transfers ??= {};
    rows[t.key]={cell:t.cell,entered:t.entered,at:c.now,exits,
      ...(t.signature!=null && {signature:t.signature})};
    const keys=Object.keys(rows);
    if (keys.length>12) delete rows[keys.reduce((a,b)=>rows[a].at<=rows[b].at?a:b)];
    c.emit("transfer-learned",{...q,inside:result.inside});
    startField(t,out,result);
  }
  // Price exploration in walking time. A paid hunt has its own quote
  // and always outranks an optional search. A long approach, a busy
  // field or an exhausted set of doors can remove the incentive.
  function value(key,p,walk=0,budget,advancing=false) {
    const b=m.transfers?.[key];
    const idle=c.now-m.economy?.productive;
    if (!b || !fresh(b.at,c.now) || c.now-b.at<300000 || !(walk>=0) ||
        !(idle>=0) || c.lastPenalty>5 && !(budget>0) ||
        m.cooldown["seek:"+key]>c.now || m.cooldown[key]>c.now || m.places[key]?.streak) return;
    const r=m.portals[key], v=r?.visit, origin=portalView(r?.from);
    if (!origin || r.at!==b.entered || r.cell!==b.cell || v?.at!==b.at || v.reason!=="returned" ||
        key!==id(r.wcid,tile(r.from)) || m.portalFacts?.[key]?.wcid!==r.wcid ||
        !fresh(m.portalFacts[key].at,c.now) ||
        b.signature!=null && b.signature!==m.portalFacts[key].advertised ||
        v.risk || !(v.lowHp>=90 && v.inside>0) || m.danger[tile(origin)]>c.now ||
        m.danger[r.cell]>c.now || m.danger[tile(r.from)]>c.now || !c.portalBook.allows(key) ||
        p && !(distance(p,r.from)<3)) return;
    const q=count(b.exits,origin);
    if (q.options<MIN || !q.unknown && !q.paid) return;
    // A trickle of receipts can keep resetting the idle clock. With
    // no penalty an established interchange can compete when both
    // outdoor windows trail the player's own sustained pace. Keep
    // ordinary trials, recovery and returns on their original terms.
    const pace=idle<120000 && m.vitae===0 && c.lastPenalty===0 && budget==null &&
      (q.unknown>=MIN || q.paid>0) && slowProgress?.();
    // A single fight after setting out can restart the idle clock.
    // Charge the remaining wait against the same exploration allowance.
    // Another payment or an exhausted set of choices cancels this bid.
    const reserved=!pace && idle<120000 ? 120000-idle : 0;
    if (reserved && (!advancing || budget!=null || q.unknown<MIN && !q.paid)) return;
    const allowance=Math.min(REVIEW_MS/2,60000*Math.log2(1+q.unknown)+
      30000*Math.log2(1+q.options)+120000*Math.min(2,q.paid));
    const cost=walk+v.inside+v.recovery+reserved;
    // A trial during recovery must cover the outward walk with its
    // usual contingency as well as the last observed visit and rest.
    if (budget!=null && !(cost+.3*walk<budget)) return;
    if (!(cost<allowance)) return;
    return {...q,net:Math.round(allowance-cost),...(pace && {pace}),...(reserved && {reserved})};
  }
  // Different portal types can lead into different rooms in one
  // interior. For a third type, require two independent crossings,
  // matching observed properties, and agreement at the landblock
  // level. This can raise interest only. No exits or routes transfer.
  function corroborated(p,a,other,b,first) {
    const flags=a.flags;
    if (!Number.isSafeInteger(flags) || flags<0 || m.portalFacts[other]?.flags!==flags ||
        isEnvCellId(p.objCellId) || isEnvCellId(first.from.objCellId) || !isEnvCellId(b.cell) ||
        !fresh(first.at,c.now)) return false;
    let found=false;
    for (const k in m.portals) {
      if (k===other) continue;
      const r=m.portals[k], facts=m.portalFacts[k];
      if (r.wcid!==a.wcid && r.wcid!==first.wcid && facts?.advertised!==b.signature) continue;
      if (!isEnvCellId(r.cell) || r.cell>>>16!==b.cell>>>16) return false;
      if (r.wcid===first.wcid && r.cell!==b.cell) return false;
      const v=r.visit;
      if (r.wcid===a.wcid || r.wcid===first.wcid || !r.from?.objCellId || isEnvCellId(r.from.objCellId) ||
          !facts || facts.wcid!==r.wcid || facts.flags!==flags || facts.advertised!==b.signature ||
          k!==id(r.wcid,tile(r.from)) || !(distance(r.from,first.from)>=120 && distance(r.from,p)>=3) ||
          !fresh(r.at,c.now) || !fresh(facts.at,c.now) || !(facts.at<=r.at && r.at-facts.at<=40000) ||
          !available(k,r.wcid,r.cell) || m.danger[tile(r.from)]>c.now || m.places[k]?.failures ||
          v?.reason!=="returned" || v.paid!==0 || v.risk || !(v.inside>0 && v.lowHp>=90 &&
            v.at>=r.at && fresh(v.at,c.now))) continue;
      found=true;
    }
    return found;
  }
  // A second entrance can be interesting before it has a destination.
  // An exact type and marker match gets more weight. Reject conflicting
  // observations of that type even if the marker appears to match.
  function resemblance(key,p,walk=0,budget) {
    if (!m.transfers || !p?.objCellId || m.portals[key] || !(walk>=0) || m.places[key]?.failures ||
        m.cooldown[key]>c.now || m.cooldown["seek:"+key]>c.now || m.danger[tile(p)]>c.now) return;
    const a=m.portalFacts?.[key];
    if (a?.advertised==null || p.wcid!=null && p.wcid!==a.wcid ||
        key!==id(a.wcid,tile(p)) || !fresh(a.at,c.now) ||
        !c.portalBook.allows(key)) return;
    let best;
    for (const other in m.transfers) {
      const b=m.transfers[other], first=m.portals[other];
      if (b.signature!==a.advertised || !first?.from || !(distance(first.from,p)>=3)) continue;
      const exact=first.wcid===a.wcid;
      const offer=value(other,first.from,0,budget==null?undefined:budget-1.3*walk);
      if (!offer) continue;
      const net=Math.floor(offer.net/(exact?2:4))-walk;
      if (!(net>0) || best?.net>=net) continue;
      if (exact) {
        for (const k in m.portals) {
          const r=m.portals[k];
          if (r.wcid===a.wcid && r.cell!==b.cell) return;
        }
      } else if (!corroborated(p,a,other,b,first)) continue;
      best={options:offer.options,net,...(!exact && {corroborated:true})};
    }
    return best;
  }
  return {survey,ready,comparing,rank,finish,value,resemblance,follow,receipt,caution,crossing,rejoin,shopped};
}
