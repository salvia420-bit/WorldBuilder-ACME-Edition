// The checked-in navigation table supplies approximate exit coordinates.
// Require an independent join to ACC placements at both gates. A route
// discovered here still needs two live transfers before travel can begin.
import { existsSync, readFileSync } from "node:fs";
import { isEnvCellId, worldXY, worldToOutdoorCell } from "../nav_frame.js";
import { lookupGrounds } from "./guide.mjs";
import { tile } from "./planner.js";

const routes=new URL("../../../rynthnav-sidecar/data/portals.tsv",import.meta.url);
const metres=(ns,ew)=>[(Number(ew)*10+1019.5)*24,(Number(ns)*10+1019.5)*24];
const point=p=>worldXY(p.objCellId,p.x,p.y);
const gap=(p,[x,y])=>{const [a,b]=point(p);return Math.hypot(a-x,b-y);};

export function networkGuide(db,claims,conflicts,lines,observations=[]) {
  const evidence=claims.filter(c=>c.kind==="dungeon" && c.name==="Town Network" &&
    c.refs.length && ["description","restriction","logout"].includes(c.property));
  if (!evidence.some(c=>c.property==="description")) return;
  if (lines==null) {
    if (!existsSync(routes)) return;
    lines=readFileSync(routes,"utf8");
  }
  const portals=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name FROM placement JOIN entity USING(wcid)
    WHERE kind='portal' AND via='placed'`).all().filter(p=>!conflicts.has(p.wcid));
  const approaches=portals.filter(p=>p.name==="Portal to Town Network" &&
    (p.objCellId&65535)>0 && (p.objCellId&65535)<=64);
  const halls=portals.filter(p=>isEnvCellId(p.objCellId));
  const exits=[],gates=[];
  for (const line of lines.split(/\r?\n/)) {
    const [ns,ew,north,east,label]=line.split("\t");
    if (!label || ![ns,ew,north,east].every(v=>v && Number.isFinite(+v) && Math.abs(+v)<102.5)) continue;
    const source=metres(ns,ew);
    if (/^Town Network Portal\([^)]+\)$/.test(label)) {
      const matches=approaches.filter(p=>gap(p,source)<.5);
      if (matches.length===1) gates.push(matches[0]);
      continue;
    }
    const name=/^Town Network \([^()]+\) to (.+)$/.exec(label)?.[1];
    if (!name) continue;
    const matches=halls.filter(p=>[name,name+" Portal","Portal to "+name].includes(p.name) && gap(p,source)<.5);
    if (matches.length!==1) continue;
    const dest=metres(north,east);
    if (!dest.every(v=>v>=0 && v<255*192)) continue;
    const {lb:objCellId,x,y}=worldToOutdoorCell(...dest,0);
    const landing={objCellId,x,y,z:0,town:true};
    exits.push({name,gate:matches[0],landing});
  }
  // Some historical dungeon names disagree with the placed doors.
  // Trust only a common hall of uniquely aligned town portals without
  // any recorded creature placements, and check its cell on arrival.
  const blocks=new Set(exits.map(p=>p.gate.objCellId>>>16));
  if (!gates.length || blocks.size!==1 || new Set(exits.map(p=>p.gate.wcid)).size<4) return;
  const [lb]=blocks;
  if (db.prepare("SELECT 1 FROM placement JOIN entity USING(wcid) WHERE lb=? AND kind='creature'").get(lb)) return;
  // Clusters of fixed actors can obstruct an otherwise valid doorway.
  // Keep the cell available when it is the only path to the portal.
  const occupied=db.prepare(`SELECT cell FROM placement JOIN entity USING(wcid)
    WHERE lb=? AND via='placed' AND kind IN ('vendor','npc')
    GROUP BY cell HAVING count(DISTINCT wcid)>=2`).all(lb).map(r=>r.cell);
  const suppliers=[];
  for (const e of observations) {
    if (e.basis!=="observation" || e.predicate!=="soldKitAt" || !(e.samples>0) ||
        e.kind!=="vendor" || conflicts.has(e.wcid)) continue;
    const found=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via FROM placement JOIN entity USING(wcid)
      WHERE wcid=? AND cell=? AND name=? AND via='placed' AND kind='vendor'
      AND (cell & 65535) BETWEEN 1 AND 64`).all(e.wcid,e.value,e.name);
    if (found.length!==1) continue;
    const p=found[0];
    suppliers.push({...p,supplierKey:"shop:"+p.wcid+":"+tile(p),samples:e.samples});
  }
  const towns=[];
  for (const town of exits) {
    if (exits.filter(e=>e.name===town.name || e.gate.wcid===town.gate.wcid).length!==1) continue;
    const dest=point(town.landing);
    const grounds=lookupGrounds(db,2,town.landing).filter(p=>gap(p,dest)<=1500);
    const shops=suppliers.filter(p=>gap(p,dest)<=460);
    // A quiet settlement can be a delivery destination without a
    // proven kit seller or a resident hunting ground.
    towns.push({...town,grounds,shops});
  }
  if (towns.length) return {lb,gates,towns,occupied,refs:[...new Set(evidence.flatMap(c=>c.refs)),"rynthnav-sidecar/data/portals.tsv"]};
}
