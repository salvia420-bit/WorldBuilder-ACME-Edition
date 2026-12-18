// Reconstruct the controller's receipts. Keep proof of each stage separate
// from the outcome of the whole trip. An interrupted order has no label.
import { area, doorSide, shopSide } from "./route_graph.js";
import { isEnvCellId, landblockOf } from "../nav_frame.js";

const trades=["buy","sell"];
const transport=["portal","travel","recall","portal-recall"];
const orderKinds=new Set([...trades,...transport,"shop","door","study","tie","attune","give","equip"]);

function receipt(p,e) {
  if (!p.sent || !p.wcid || !Number.isInteger(e.at) || e.at<p.at || e.at-p.at>20000) return;
  if (p.kind==="buy") {
    const amount=p.amount ?? 1;
    if (e.wcid===p.wcid && Number.isInteger(amount) && amount>0 && amount===(e.amount ?? 1) &&
        p.quoted>0 && p.quoted===e.spent && (e.quoted==null || e.quoted===p.quoted) &&
        (e.added ?? amount)===amount)
      return {wcid:p.wcid, amount, coins:-e.spent};
  } else if (p.kind==="sell" && e.received>0) {
    if (!p.batch) {
      if (p.wcid===e.wcid && e.received===(p.focusNote ? 50000 : p.quoted))
        return {wcid:p.wcid, amount:1, coins:e.received};
      return;
    }
    // A partial order can contain two copies with different values.
    // Only the server-confirmed removal subtotal resolves that ambiguity.
    const ids=p.batch.map(line=>line.wcid);
    if (!e.sold?.length || e.sold.length+e.rejected!==ids.length) return;
    for (const wcid of e.sold) {
      const i=ids.indexOf(wcid);
      if (i<0) return;
      ids.splice(i,1);
    }
    const total=p.batch.reduce((sum,b)=>sum+b.price,0);
    if (total===p.quoted && (e.rejected ? e.subtotal : total)===e.received)
      return {amount:e.sold.length,coins:e.received,rejected:e.rejected};
  }
}

export function actions(begin,finish) {
  let order, door, aura, shop, walk;
  const waiting=new Map();
  function stop(slot,ok,result,extra) {
    const attempt=waiting.get(slot);
    if (!attempt) return;
    waiting.delete(slot);
    finish(attempt,ok,result,extra);
  }
  function start(slot,action,target,origin) {
    stop(slot,null,"interrupted");
    const a=begin(action,target,origin);
    waiting.set(slot,a);
    return a;
  }
  function endDoor(result,end) {
    if (!door) return;
    const {locked,open,delivery}=door;
    stop("door",result==="crossed",result || (locked ? "locked" : delivery && !open ?
      "delivery" : open ? "open-no-crossing" : "unopened"),
      {physics:!!open,appraised:!!delivery,locked:!!locked,end});
    door=undefined;
  }
  function reset(reason) {
    if (walk?.reachedAt!=null) stop("walk",true,"reached",{end:walk.reachedAt});
    for (const slot of waiting.keys()) stop(slot,null,reason);
    order=door=aura=shop=walk=undefined;
  }
  function observe(type,e,at) {
    if (door && (at-door.at>15000 || door.failedAt<at)) endDoor(undefined,door.failedAt ?? door.at+15000);
    if (type==="decision") {
      if (walk?.reachedAt!=null) stop("walk",true,"reached",{end:walk.reachedAt});
      walk={...e};
      // Selling eight items and reopening the counter for the next
      // batch does not establish another route into the building.
      const action=e.kind==="shop" ? e.distance<=5 && !e.entrance ? "reopen":"approach" :
        e.kind==="portal" ? "portal" : "walk";
      const a=start("walk",action,e.key,e.from);
      a.placement=e.objCellId;
      a.distance=e.distance;
      if (e.kind==="shop") a.entrance=shopSide(e.entrance);
    }
    if (type==="shop-reroute" && walk?.kind==="shop" && walk.key===e.key && walk.reachedAt==null) {
      walk.entrance=e.to;
      waiting.get("walk").entrance=shopSide(e.to);
    }
    if (type==="outcome" && walk?.key===e.key) {
      const success=e.outcome==="success";
      if (walk.kind==="portal") {
        // Most gates fire by collision without an explicit Use. An
        // arrival notice alone (sometimes duplicated) is insufficient.
        const {cell,landedAt}=walk, actual=e.pose?.objCellId;
        const landed=success && !!cell && !!actual && e.at>=landedAt && e.at-landedAt<=10000 &&
          landblockOf(cell)===landblockOf(actual) && isEnvCellId(cell)===isEnvCellId(actual);
        stop("walk",landed ? true : success ? null : false,
          landed ? "landed" : success ? "unknown-landing" : e.outcome,{cell});
      } else if (walk.kind==="shop" && shopSide(walk.entrance)) {
        // Only a stall at the building is evidence about the last
        // approach. A missed gate 200 m away cannot condemn this side.
        const p=walk.entrance, q=e.pose, cell=q?.objCellId;
        const close=!!cell && !isEnvCellId(cell) && landblockOf(cell)===landblockOf(p.objCellId ?? p.lb) &&
          Math.hypot(q.x-p.x,q.y-p.y,q.z-p.z)<=12;
        const reached=walk.reachedAt!=null;
        const inside=(success || reached) && isEnvCellId(cell) && cell===walk.objCellId;
        stop("walk",success || reached,reached ? "reached":e.outcome,{close,inside,end:walk.reachedAt});
      } else stop("walk",success,e.outcome);
      walk=undefined;
    }
    if (type==="issue") {
      if (e.kind==="door") {
        endDoor();
        const side=doorSide(e);
        door={...e};
        const a=start("door","door",side || e.key,e.pose);
        a.verifiedSide=!!side && !side.endsWith("?");
        return;
      }
      if (!orderKinds.has(e.kind)) return;
      // An intended spell landing is a position. Only the separate
      // arrival event can supply the observed destination cell.
      order={...e,landing:undefined};
      if (e.kind==="shop" || transport.includes(e.kind)) shop=undefined;
      const action=e.kind==="portal" && walk?.key===e.key ? "portal-use" : e.kind;
      const a=start("order",action,e.key,e.from);
      if (e.wcid) a.wcid=e.wcid;
      if (e.expected) a.expected=e.expected;
      if (e.kind==="attune" || e.kind==="tie" || e.kind==="recall" || e.kind==="portal-recall") {
        a.destination=area(e.landing || e.stone || e.link?.landing);
        if (e.spell) a.spell=e.spell;
      }
    }
    if ((type==="magic-link" || type==="magic-recall") && order?.sent && order.spell &&
        order.spell===e.spell && e.wcid===order.wcid && e.slot===order.slot &&
        (type==="magic-link" ? order.kind==="tie" : ["recall","portal-recall"].includes(order.kind))) {
      const a=waiting.get("order");
      if (a && e.fallback) a.fallback=true;
      if (a && e.ok && !e.fallback && Number.isInteger(e.manaBefore) && Number.isInteger(e.manaAfter) &&
          e.manaBefore-e.manaAfter===e.manaDrop && e.manaDrop>0 && e.manaAfter>=0) {
        a.manaDrop=e.manaDrop;
        a.conversion=e.conversion;
      }
    }
    if (type==="arrival") {
      shop=undefined;
      if (walk?.kind==="portal" && walk.key===e.goal) Object.assign(walk,{cell:e.cell,landedAt:e.at});
      if (order && transport.includes(order.kind)) order.landing=e.cell;
      if (door) endDoor();
    }
    if (type==="interrupted") {
      if (door && e.key===door.key) {stop("door",null,"interrupted");door=undefined;}
      if (order && e.key===order.key) {stop("order",null,"interrupted");order=undefined;}
    }
    if (door && e.guid===door.guid) {
      if (type==="door-state") door.open=!!e.open;
      if (type==="door-appraisal") {
        door.locked ||= e.locked;
        door.delivery ||= e.open && !(e.state&4);
      }
      if (type==="door-crossed" && door.sent && e.source==="physics" && e.confirmed &&
          e.duration===e.at-door.at && door.open) endDoor("crossed");
    }
    if (door && type==="door-blocked" && e.key===door.key) {
      door.locked ||= e.locked;
      endDoor();
    }
    if (type==="confirmed" || type==="unconfirmed") {
      const ok=type==="confirmed";
      if (e.kind==="door" && door && door.key===e.key) {
        // A confirmed Use means open. The separate crossing can still
        // fail. A lock notice can follow an unconfirmed use on this tick.
        if (!ok) door.failedAt=at;
      } else if (order && e.kind===order.kind && e.key===order.key) {
        const p=order;
        order=undefined;
        if (!ok || !p.sent) stop("order",false,"unconfirmed");
        else if (trades.includes(p.kind)) {
          const sale=receipt(p,e);
          const counter=shop && shop.key===p.key && shop.guid===p.guid && p.at>=shop.at && p.at-shop.at<=20000;
          stop("order",sale ? true : null,sale ? "paid" : "unverified",
            {...sale,counter:!!counter});
        } else if (transport.includes(p.kind)) {
          const cell=p.landing;
          const landed=Number.isInteger(cell) && cell>0 && (!p.expected || landblockOf(cell)===p.expected) &&
            (!p.dungeon || isEnvCellId(cell));
          stop("order",landed ? true : cell ? false : null,
            landed ? waiting.get("order")?.fallback ? "fallback":"landed" :
              cell ? "unexpected-landing" : "unknown-landing",{cell});
        } else {
          if (p.kind==="shop") {
            shop={key:p.key,guid:p.guid,at:e.at};
            if (walk?.key===e.key) {
              // Preserve time to first contact. The following outcome
              // supplies the actual room, even if checkout fails.
              if (walk.entrance) walk.reachedAt ??= at;
              else {
                stop("walk",true,"reached");
                walk=undefined;
              }
            }
          }
          stop("order",true,p.kind==="study" ? "learned" : "confirmed",{spell:e.spell ?? p.spell});
        }
      }
    }
    if (type==="shop-quote" && shop?.key===e.key && e.stock>0) {
      const mask=e.terms?.buyAcceptCategories;
      if (Number.isInteger(mask)) {
        const a=begin("quote",e.key);
        finish(a,true,"quoted",{mask,declined:e.declined,accepted:e.accepted,kitCost:e.kitCost});
      }
    }
    if (type==="aura-plan") {
      aura=e;
      start("aura","aura","spell:"+e.spell);
    }
    if (type==="aura-result" && aura && e.spell===aura.spell) {
      const active=e.reason==="active" && e.observed>0 && e.remaining>0 && e.equipped!==false;
      stop("aura",active,active ? "active" : e.reason,
        {observed:e.observed,implement:aura.implement,equipped:e.equipped,spell:e.spell});
      aura=undefined;
    }
    if (type==="aura-restore") finish(begin("restore","weapon"),!!e.ok,e.ok ? "restored" : "failed");
    if (type==="death") {
      for (const slot of waiting.keys()) stop(slot,false,"death");
      reset("death");
    }
  }
  return {observe,reset,pending:()=>[...waiting.values()]};
}
