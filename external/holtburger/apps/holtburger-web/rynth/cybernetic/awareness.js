import { worldXY } from "../nav_frame.js";

// The most common participants in observed outdoor encounters. Checked
// against the ACC creature index and ACE world template properties 67
// (Tolerance) and 31 (VisualAwarenessRange), December 2026. Zero is
// aggressive, 64 retaliates. The local world uses mob_awareness_range=1.
// Match the live identity AND the unambiguous ACC level before use.
const profiles=new Map([
  [6,["Banderling Scout",8,0,22]],
  [7,["Drudge Skulker",8,0,10]],
  [10,["Mite Scamp",8,0,18]],
  [11,["Male Tusker",20,0,24]],
  [12,["Red Phyntos Wasp",8,0,10]],
  [13,["White Rat",8,0,16]],
  [16,["Undead",8,0,18]],
  [18,["Reedshark Elder",15,0,24]],
  [20,["Auroch Bull",9,64,22]],
  [178,["Brown Armoredillo",8,0,22]],
  [179,["Spikey Armoredillo",8,0,22]],
  [181,["Auroch Cow",9,64,22]],
  [182,["Auroch Yearling",4,64,22]],
  [192,["Drudge Prowler",8,0,12]],
  [209,["Mite Squib",15,0,18]],
  [211,["Mudlurk Mosswart",15,0,24]],
  [215,["Blue Phyntos Wasp",8,0,10]],
  [216,["Green Phyntos Wasp",8,0,10]],
  [221,["Adult Reedshark",15,0,22]],
  [222,["Veteran Reedshark",15,0,24]],
  [223,["Reedshark Pup",8,0,22]],
  [233,["Tumerok Warrior",30,0,15]],
  [236,["Female Tusker",15,0,24]],
  [937,["Banderling Guard",15,0,22]],
  [940,["Drudge Sneaker",8,0,10]],
  [944,["Mite Digger",8,0,16]],
  [946,["Mite Squire",20,0,18]],
  [948,["Mosswart Feeder",8,0,25]],
  [1612,["Azure Gromnie",15,0,23]],
  [1614,["Jade Gromnie",15,0,24]],
  [1625,["Mountain Rat",20,0,25]],
  [1631,["Drudge Servant",15,0,17]],
  [1632,["Drudge Slave",15,0,18]],
  [2564,["Freshwater Armoredillo",30,0,22]],
  [2566,["Black Rabbit",4,64,8]],
  [2612,["Outcast Monouga",8,0,17]],
  [4108,["Gnawer Shreth",8,0,8]],
  [4109,["Carrion Shreth",8,0,8]],
  [4110,["Blood Shreth",8,0,8]],
  [4111,["Hunter Shreth",15,0,10]],
  [7087,["Banderling Ogre",20,0,22]],
  [7332,["Banderling Blade",20,0,22]],
  [7989,["Scavenger Ursuin",8,0,24]],
  [7990,["Field Ursuin",8,0,24]],
  [19256,["Young Banderling",8,64,20]],
  [19257,["Drudge Skulker",8,64,10]],
  [19258,["Drudge Slinker",8,64,10]],
  [19259,["Mite Scion",8,64,16]],
  [19260,["Mite Snippet",8,64,10]],
  [19261,["Creeper Mosswart",8,64,24]],
  [19262,["Young Mosswart",8,64,10]],
  [19263,["Gnawer Shreth",8,64,8]],
  [24937,["Chicken",4,64,10]],
  [24938,["Olthoi Nettler",20,0,28]],
  [28677,["Thrungus",8,0,12]],
  [29298,["Morel Thrungus",8,0,12]],
  [33804,["Small Fledgling Mukkir",30,0,17]],
]);

export function awareness(p,levels) {
  const row=profiles.get(p.wcid);
  const level=levels?.[p.wcid] ?? p.level;
  if (!row || p.kind!=="creature" || !p.guid || p.name!==row[0] || level!==row[1]) return;
  return row[2]===64 ? 0 : row[3];
}

// These live IDs and exact names match ACE. They are absent from
// ACC's bot entity index, but its family table gives a cited level.
// Keep this supplement limited to route decisions. Combat awards
// keep using the original index so baseline windows stay comparable.
export function passiveLevels(claims,conflicts) {
  const values={};
  for (const id of [20,181,182]) {
    const [name,level]=profiles.get(id);
    const rows=claims.filter(p=>p.kind==="creature" && p.name===name && p.property==="level");
    if (!conflicts.has(id) && rows.length && rows.every(p=>p.refs?.length && Number(p.value)===level))
      values[id]=level;
  }
  return values;
}

const xy=p=>worldXY(p.objCellId,p.x,p.y);

// Price a heading only against actual sightings. A monster behind us
// or one we are leaving should not draw us back toward the group.
export function weakContacts(c,pose,live,includeUnknown=false) {
  const [x,y]=xy(pose), levels=c.research.creatureLevels;
  const rows=new Map();
  for (const p of live) {
    const cell=p.objCellId&65535, level=levels[p.wcid];
    if (p.kind!=="creature" || !p.guid || cell<1 || cell>64 ||
        !(level>0 && level<.6*c.stats.level && Math.abs(p.z-pose.z)<8)) continue;
    const alert=awareness(p,levels);
    if (alert===0 || alert==null && !includeUnknown) continue;
    const [a,b]=xy(p);
    if (Math.hypot(a-x,b-y)<85)
      rows.set(p.guid,{dx:a-x,dy:b-y,radius:alert==null ? 16:alert+4});
  }
  return [...rows.values()];
}

export function exposure(here,point,rows) {
  const dx=point[0]-here[0],dy=point[1]-here[1],length=Math.hypot(dx,dy);
  let total=0;
  if (!(length>0)) return 0;
  for (const r of rows) {
    const ahead=(r.dx*dx+r.dy*dy)/length;
    if (ahead<=0 || ahead>length+r.radius) continue;
    const t=Math.min(1,ahead/length);
    total+=Math.max(0,r.radius-Math.hypot(r.dx-t*dx,r.dy-t*dy));
  }
  return Math.min(38,total*1.5);
}

// Adjust an ordinary scout by at most one diagonal. Preserve terrain,
// trial steering, retreats, selected hunts and obstruction handling.
export function passCamp(c,pose,live,options) {
  const first=options[0], m=c.memory;
  const walk=g=>g?.kind==="scout" && !g.quest && !g.search && !g.nest &&
    !g.investigation && !g.escape && !g.avoidLevel && !g.dungeon && !g.journey &&
    !g.retreat && !g.conserve && g.distance>=18 && g.distance<=54 &&
    (g.objCellId&65535)>=1 && (g.objCellId&65535)<=64;
  if (!walk(first) || m.roaming?.departing || m.danger?.until>c.now ||
      m.prospects?.open || m.assignment || m.exploreUntil>c.now) return options;
  const rows=weakContacts(c,pose,live);
  if (!rows.length) return options;
  const here=xy(pose), goal=xy(first);
  const initial=exposure(here,goal,rows);
  if (initial<8) return options;
  let best,lowest=initial-8;
  const x=goal[0]-here[0],y=goal[1]-here[1];
  for (const g of options.slice(1)) {
    if (!walk(g) || g.score<first.score-36 || g.distance<.7*first.distance) continue;
    const point=xy(g), dx=point[0]-here[0],dy=point[1]-here[1];
    if (dx*x+dy*y<.65*Math.hypot(dx,dy)*Math.hypot(x,y)) continue;
    const extra=exposure(here,point,rows);
    if (extra<lowest) { best=g; lowest=extra; }
    if (lowest===0) break;
  }
  if (!best) return options;
  c.emit("field-detour",{seen:rows.length,before:initial,after:lowest});
  return [best,...options.filter(g=>g!==best)];
}
