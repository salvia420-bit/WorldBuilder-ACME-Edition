// A read-only, bounded projection for a single on-air character. Never
// forward the campaign, objective, chat, account, or arbitrary event data.
import { readFileSync } from "node:fs";
import { locDegrees, worldXY, isEnvCellId } from "../nav_frame.js";
import { reviewMs } from "./route_graph.js";
import { combatReceipt } from "./route_history.mjs";

const levels=JSON.parse(readFileSync(new URL("../../data/xp-tables-full.json",import.meta.url))).levels;
const number=v=>Number.isFinite(v) ? v : null;
const actions=new Set(["Progression","Combat","Loot","Supplies","Healing","Recovery","Idle","Buffs"]);

export function watchStats(db,world) {
  const log=[],vitals=[],trail=[];
  const find=world?.prepare("SELECT name,level FROM entity WHERE kind='creature' AND wcid=? AND level>0 " +
    "AND NOT EXISTS (SELECT 1 FROM conflict WHERE wcid=entity.wcid)");
  let lastPlace,lastAt=0;
  function observe(type,e) {
    const at=e.at;
    if (!Number.isFinite(at)) return;
    if (type==="sample") {
      if (at-lastAt<1000 && lastAt) return;
      lastAt=at;
      vitals.push([at,...["hp","stamina","mana"].map(k=>number(e[k]))]);
      const p=e.pose;
      if (!p?.objCellId || ![p.x,p.y].every(Number.isFinite)) return;
      const inside=isEnvCellId(p.objCellId);
      const [x,y]=inside ? [p.x,p.y] : worldXY(p.objCellId,p.x,p.y);
      const map=inside ? p.objCellId>>>16 : -1;
      const prev=trail.at(-1);
      if (map!==lastPlace || prev && Math.hypot(prev[1]-x,prev[2]-y)>200) trail.length=0;
      lastPlace=map;
      trail.push([at,x,y]);
    } else if (type==="combat-yield") {
      const q=Number.isInteger(e.wcid) && find?.get(e.wcid);
      const {level,near}=combatReceipt({[e.wcid]:q?.level},e);
      log.push({at,fight:true,name:level ? q.name?.slice(0,36) || "Creature":"Unmatched",
        level:level ?? null,near,gain:number(e.gain)});
    } else if (type==="xp" && e.gain>0) log.push({at,xp:number(e.gain)});
    else if (type==="death") log.push({at,death:true});
  }
  const last=db.prepare("SELECT data FROM events WHERE type='sample' ORDER BY seq DESC LIMIT 1").get();
  if (last) {
    const since=JSON.parse(last.data).at-reviewMs;
    const start=db.prepare("SELECT seq FROM events WHERE type='sample' AND data->>'at'<=? ORDER BY seq DESC LIMIT 1").get(since);
    for (const r of db.prepare("SELECT type,data FROM events NOT INDEXED WHERE seq>? AND type IN ('sample','combat-yield','xp','death') ORDER BY seq").iterate(start?.seq || 0))
      observe(r.type,JSON.parse(r.data));
  }
  return sample=>{
    const {memory:m,events,pack,stock,pose:p,action,fieldContext:context}=sample;
    const now=m.elapsed,ms=Math.min(now,reviewMs);
    for (const e of events || []) observe(e.type,e);
    observe("sample",{...sample,at:now});
    while (log[0]?.at<=now-reviewMs) log.shift();
    for (const series of [vitals,trail]) while (series.length && series[0][0]<now-180000) series.shift();
    const fights=log.filter(e=>e.fight),matched=fights.filter(e=>e.level);
    const near=matched.filter(e=>e.near).length,total=number(m.lastXp),level=number(m.level);
    const bars=Array(25).fill(0);
    for (const e of log) if (e.xp && e.at<=now) bars[24-Math.floor((now-e.at)/60000)]+=e.xp;
    const xp=bars.reduce((a,b)=>a+b,0);
    const pos=p?.objCellId && !isEnvCellId(p.objCellId) && [p.x,p.y].every(Number.isFinite) &&
      locDegrees(p.objCellId,p.x,p.y);
    const current=m.prospects?.open;
    return {level,total,base:levels[level],next:levels[level+1],ms,
      hp:number(sample.hp),maxHp:number(sample.maxHp),stamina:number(sample.stamina),maxStamina:number(sample.maxStamina),
      mana:number(sample.mana),maxMana:number(sample.maxMana),burden:number(pack?.burdenPercent),
      kits:number(pack?.kits),uses:number(pack?.kitUses),free:number(pack?.free),coins:number(pack?.pyreals),
      elixirs:number(stock?.elixirs),potions:number(stock?.potions),tapers:number(stock?.tapers),
      auras:number(stock?.active),tier:number(stock?.tier),kills:number(m.metrics?.kills),
      danger:!!context?.underAttack,creatures:number(context?.creatures),peers:number(context?.peers),
      target:number(current?.target),remaining:number(current?.remaining),
      action:context?.withdrawing ? "Retreat" : context?.resting ? "Resting" :
        action==="Progression" ? current ? "Travelling" : "Exploring" : actions.has(action) ? action : "In world",
      near,matched:matched.length,unknown:fights.length-matched.length,deathsRecent:log.filter(e=>e.death).length,
      recent:fights.slice(-5).reverse(),distribution:matched.map(e=>e.level),xp,bars,
      vitals:vitals.map(([at,...v])=>[now-at,...v]),trail:trail.map(([,x,y])=>[x,y]),
      pos:pos || null,indoor:!!p?.objCellId && isEnvCellId(p.objCellId)};
  };
}
