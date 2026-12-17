// The first draw at an outdoor generator is a prior for a route. It cannot
// establish a target, override a contact or tell us which camps are alive.
// Only simple cumulative tables with single draws have a model. ACE also
// has fixed, linked, mixed and nested generators. Leave that mass unknown.
export function landscape(tsv,levels) {
  const tables=new Map(), blocks={}, profiles={}, doorRange={};
  const lines=tsv.trimEnd().split(/\r?\n/);
  const invalid=()=>{throw new Error("Incomplete or invalid ACE encounter export");};
  if (lines.pop()!=="end") invalid();
  let points=0;
  for (const line of lines) {
    const [tag,...values]=line.split("\t");
    if (!values.every(v=>v && Number.isFinite(+v))) invalid();
    if (tag==="generator" && values.length===7) {
      const [id,wcid,p,initial,max,where,type]=values.map(Number);
      if (!Number.isInteger(id) || id<=0 || !Number.isInteger(wcid) || wcid<=0) invalid();
      if (!tables.has(id)) tables.set(id,{last:0,mass:{}});
      const table=tables.get(id);
      if (table.skip) continue;
      if (p<table.last || initial!==1 || max!==1 || where!==2 || wcid===3666) {
        table.skip=true;
        continue;
      }
      // Preserve the interval even for a missing or disputed ACC identity.
      const tier=type===10 && levels[wcid]>0 ? levels[wcid] : 0;
      table.mass[tier]=(table.mass[tier] || 0)+p-table.last;
      table.last=p;
    } else if (tag==="opener" && values.length===3) {
      const [wcid,level,range]=values.map(Number);
      if (!Number.isInteger(wcid) || wcid<=0 || !Number.isInteger(level) || level<=0 || range<=0) invalid();
      if (levels[wcid]===level) doorRange[wcid]=range;
    } else if (tag==="point" && values.length===4) {
      const [lb,x,y,id]=values.map(Number);
      if (![lb,x,y,id].every(Number.isInteger) || lb<0 || lb>65535 ||
          x<0 || x>8 || y<0 || y>8 || id<=0) invalid();
      (blocks[lb] ??= []).push(x,y,id);
      points++;
    } else invalid();
  }
  if (!points || !tables.size) invalid();
  for (const [id,{skip,last,mass}] of tables) {
    if (!skip && last>0) profiles[id]=Object.entries(mass).map(([tier,p])=>[+tier,p/last]);
  }
  return {points,blocks,profiles,doorRange};
}

// Landblock.PlaceEncounter uses grid intersections, clamped inside the
// block. Count each point once even on a long approach passing its edge.
const offset=n=>Math.max(.5,Math.min(191.5,24*n));
export function routeExposure(map,from,to,level) {
  if (!map) return;
  const [x,y]=from, dx=to[0]-x, dy=to[1]-y, length=dx*dx+dy*dy;
  const radius=80, first=(a,b)=>Math.max(0,Math.floor((Math.min(a,b)-radius)/192));
  const last=(a,b)=>Math.min(255,Math.floor((Math.max(a,b)+radius)/192));
  let rolls=0, high=0, peer=0, unknown=0;
  for (let i=first(x,to[0]);i<=last(x,to[0]);i++) {
    for (let j=first(y,to[1]);j<=last(y,to[1]);j++) {
      const points=map.blocks[i*256+j];
      if (!points) continue;
      for (let n=0;n<points.length;n+=3) {
        const ex=i*192+offset(points[n])-x, ey=j*192+offset(points[n+1])-y;
        const t=length ? Math.min(1,Math.max(0,(ex*dx+ey*dy)/length)) : 0;
        if (Math.hypot(ex-t*dx,ey-t*dy)>radius) continue;
        rolls++;
        const draw=map.profiles[points[n+2]];
        if (!draw) { unknown++; continue; }
        for (const [tier,weight] of draw) {
          if (!tier) unknown+=weight;
          else if (tier>Math.max(level+6,level*1.5)) high+=weight;
          else if (tier>=level*.8 && tier<=level*1.2) peer+=weight;
        }
      }
    }
  }
  // Ignore one isolated draw. A hostile region can lose to a safer peer
  // group, but can never disqualify the only lead or promote a lower tier.
  if (rolls) return {rolls,high,peer,unknown,penalty:Math.min(2.5,Math.max(0,high-1)*.5)};
}
