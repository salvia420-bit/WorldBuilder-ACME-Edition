// Installed in the focused tab. Paint the margins only when a new
// observation arrives. Every source frame replaces just the 16:9 centre.
export function watchPanel(small=false) {
  const canvas=document.createElement("canvas");
  canvas.width=small?960:1920;
  canvas.height=small?540:1080;
  const g=canvas.getContext("2d",{alpha:false});
  if (small) g.scale(.5,.5);
  const white="#f6f8f4", muted="#a4bdc0", line="#254149", ice="#62e6c4", gold="#f5c36e";
  const ink="#07161e",red="#ff7d79",blue="#73baff", dim="#122c35";
  const nf=new Intl.NumberFormat("en-US");
  const fmt=x=>Number.isFinite(x)?nf.format(Math.round(x)):"–";
  const ratio=x=>Math.min(1,Math.max(0,x||0));
  function text(s,x,y,size=18,color=white,weight=600,align="left",width=210) {
    g.fillStyle=color;
    g.font=weight+" "+size+"px 'Liberation Sans', Arial, sans-serif";
    g.textAlign=align;
    g.textBaseline="middle";
    g.fillText(s,x,y,width);
  }
  function fill(x,y,w,h,c) {g.fillStyle=c;g.fillRect(x,y,w,h);}
  function stroke(points,c,w=2) {
    if (points.length<2) return;
    g.strokeStyle=c;g.lineWidth=w;g.lineJoin="round";
    g.beginPath();
    points.forEach(([x,y],i)=>i?g.lineTo(x,y):g.moveTo(x,y));
    g.stroke();
  }
  function dot(x,y,r,c) {
    g.beginPath();g.arc(x,y,r,0,2*Math.PI);g.fillStyle=c;g.fill();
  }
  function bar(x,y,w,h,v,c) {
    fill(x,y,w,h,line);fill(x,y,w*ratio(v),h,c);
  }
  function label(s,x,y,c=muted) {text(s,x,y,15,c,700);}
  function item(label,x,y,v,c=white) {
    text(label,x,y,18,muted,500);text(v,x+180,y,20,c,700,"right",90);
  }
  function metric(x,k,v,color=white) {
    label(k,x,40);text(v,x,81,34,color,700,"left",162);
  }
  function plot(s,k,i,y,c) {
    const max=s["max"+k[0].toUpperCase()+k.slice(1)],v=s[k];
    label(k.toUpperCase(),22,y,c);
    text(fmt(v)+" / "+fmt(max),202,y,18,white,700,"right",102);
    bar(22,y+21,180,8,v/max,c);
    for (const t of [0,.5,1]) fill(22,y+42+40*t,180,1,line);
    stroke(s.vitals.filter(a=>a[i]!=null && max>0).map(a=>
      [202-a[0]/1000,y+82-40*ratio(a[i]/max)]),c,2.5);
  }
  function update(s) {
    fill(0,0,1920,126,ink);fill(0,954,1920,126,ink);
    fill(0,126,224,828,ink);fill(1696,126,224,828,ink);
    for (const x of [224,1696]) fill(x-1,16,2,94,line);
    fill(0,124,1920,2,line);fill(0,954,1920,2,line);
    // Compass and progression
    const diamond=[[47,26],[67,60],[47,94],[27,60],[47,26]];
    stroke(diamond,gold,2);stroke([[47,36],[40,67],[47,60],[54,67],[47,36]],gold,3);
    dot(47,75,2.5,ice);
    text("DERETH",82,48,27,white,700,"left",125);
    text("FIELD LOG",83,78,16,gold,700);
    const progress=ratio((s.total-s.base)/(s.next-s.base));
    text("LEVEL "+s.level,253,42,30,white,700);
    text(s.next? (100*progress).toFixed(1)+"%  /  LV "+(s.level+1):"XP TARGET UNKNOWN",736,43,19,gold,700,"right");
    bar(254,68,482,10,progress,gold);
    for(let i=1;i<20;i++) fill(254+i*24.1,68,2,10,ink);
    text(fmt(s.total)+" XP",254,99,16,muted);
    if(s.next) text(fmt(s.next-s.total)+" XP TO GO",736,99,16,muted,600,"right");
    for(const x of [765,963,1147,1325,1499]) fill(x,28,1,70,line);
    metric(790,"XP  /  25 MIN",fmt(s.xp),gold);
    metric(988,"XP  /  HR PACE",fmt(s.hourly));
    metric(1172,"FIGHTS  /  25 M",fmt(s.matched+s.unknown));
    metric(1350,"NEAR  /  MIN",s.ms?(s.near*60000/s.ms).toFixed(2):"–",ice);
    metric(1524,"DEATHS  /  25 M",fmt(s.deathsRecent),s.deathsRecent?red:white);
    dot(1732,39,6,ice);text("LIVE",1748,40,17,ice);
    text("UTC",1897,40,16,muted,700,"right");
    text(new Date().toISOString().slice(11,19),1808,81,32,white,700,"center");
    // Left rail
    label("VITALS",22,159);
    text("3 MIN",202,159,15,muted,700,"right");
    plot(s,"hp",1,202,red);plot(s,"stamina",2,320,gold);plot(s,"mana",3,438,blue);
    fill(22,548,180,2,line);
    label("PACK",22,580);
    item("Burden",22,624,fmt(s.burden)+"%",s.burden>100?red:ice);
    bar(22,646,180,7,s.burden/100,s.burden>100?red:ice);
    for(const [i,[k,v]]of [["Free slots",s.free],["Healing kits",s.kits],["Kit charges",s.uses],
      ["Sta. elixirs",s.elixirs],["Sta. potions",s.potions],["Tapers",s.tapers],["Pyreals",s.coins]].entries())
      item(k,22,687+37*i,fmt(v),i===3?gold:white);
    // Right rail
    label("ENCOUNTERS",1718,159);
    text("25 M",1898,159,15,muted,700,"right");
    const ring=s.matched?s.near/s.matched:0;
    function arc(v,color) {
      g.beginPath();g.arc(1808,267,71,-Math.PI/2,Math.PI*(v*2-.5));
      g.lineWidth=12;g.strokeStyle=color;g.stroke();
    }
    arc(1,line);arc(ring,ice);
    text(s.matched?fmt(100*ring)+"%":"–",1808,256,38,white,700,"center");
    text("NEAR LEVEL",1808,292,14,ice,700,"center");
    text(s.near+" of "+s.matched+" matched",1808,376,19,white,700,"center",195);
    text("Level "+Math.ceil(.8*s.level)+"–"+Math.floor(1.2*s.level)+"  ·  "+s.unknown+" unknown",1808,404,16,muted,500,"center",198);
    text(fmt(s.above)+" above band   +"+fmt(s.aboveXp)+" XP",1808,431,16,blue,700,"center",198);
    fill(1718,456,180,2,line);label("LAST FIGHTS",1718,480);
    s.recent.forEach((f,i)=>{
      const y=516+53*i;
      fill(1718,y-12,3,38,f.near?ice:f.above?blue:line);
      text(f.name,1730,y,18,white,700,"left",170);
      text("LV "+fmt(f.level),1730,y+23,15,f.near?ice:f.above?blue:muted);
      text("+"+fmt(f.gain)+" XP",1898,y+23,15,gold,600,"right",108);
    });
    if (!s.recent.length) text("No awards yet",1718,510,18,muted);
    fill(1718,790,180,2,line);
    if (s.indoor) {
      label("LOCATION",1718,822);
      text(s.dungeon || "Indoors",1718,860,20,white,700,"left",184);
      if (s.target) item("Target level",1718,904,fmt(s.target),gold);
      else item("Fights / 25 m",1718,904,fmt(s.matched+s.unknown),gold);
    } else {
      label("NEARBY",1718,822);
      item("Creatures",1718,863,fmt(s.creatures));
      item("Near level",1718,904,fmt(s.peers),ice);
    }
    // Lower strip. Travel resets across transfers, so there is never a
    // fictitious straight line connecting the two sides of a portal.
    for(const x of [224,727,1202,1500]) fill(x,974,1,87,line);
    label("ACTIVITY",22,985);text(s.action,22,1020,26,s.danger?red:white,700,"left",182);
    text(s.danger?"Under attack":s.target?"Target  ·  Lv "+fmt(s.target):s.indoor?"Indoors":"Outdoors",22,1052,17,muted);
    label("XP BY MINUTE",253,985);
    text("25 M AGO",253,1055,14,muted);text("NOW",697,1055,14,muted,600,"right");
    const max=Math.max(1,...s.bars);
    text("Peak  "+fmt(max),697,985,16,gold,600,"right");
    s.bars.forEach((v,i)=>{
      const x=253+i*18,h=40*v/max;
      fill(x,1000,13,40,dim);fill(x,1040-h,13,h,i===24?ice:gold);
    });
    label("CREATURE LEVELS",755,985);
    text("In range",1171,985,16,ice,600,"right");
    const levels=Array(20).fill(0),step=Math.ceil(Math.max(40,...s.distribution,1.2*s.level)/20);
    for (const l of s.distribution) levels[Math.floor((l-1)/step)]++;
    levels.forEach((n,i)=>{
      const x=755+i*21,h=n*40/Math.max(1,...levels);
      fill(x,1000,16,40,dim);fill(x,1040-h,16,h,(i+1)*step>=.8*s.level && i*step+1<=1.2*s.level?ice:blue);
    });
    for(const i of [0,5,10,15,20])text(i*step||1,755+i*21,1055,14,muted,600,"center");
    label("WEAPON AURAS",1228,985);
    text(fmt(s.auras)+" / 4",1473,985,18,ice,700,"right");
    for(let i=0;i<4;i++) {
      const tier=s.auraTiers?.[i];
      if (tier==null) fill(1228+62*i,1009,56,10,i<s.auras?ice:line);
      else {
        fill(1228+62*i,1001,56,24,tier>0?ice:line);
        text(["BD","DEF","HS","SK"][i]+" "+(tier<0?"?":tier||"–"),1256+62*i,1013,15,
          tier>0?ink:white,700,"center",52);
      }
    }
    text("Item "+fmt(s.itemSkill)+"   ·   Mana Conv "+fmt(s.manaConversion),1228,1047,17,white,600,"left",244);
    label("TRAIL  /  3 MIN",1525,985);
    const deg=(v,a,b)=>Math.abs(v).toFixed(1)+(v>=0?a:b);
    text(s.pos?deg(s.pos.ns,"N","S")+"  "+deg(s.pos.ew,"E","W"):s.indoor?"Indoors":"–",1525,1021,19,white);
    text(s.progress ? "Contract   "+s.progress.join(" / ") :
      s.remaining!=null ? fmt(s.remaining)+" m to target" : fmt(s.kills)+" lifetime kills",1525,1050,16,muted);
    fill(1722,971,176,92,dim);
    for(let x=1744;x<1898;x+=22)fill(x,971,1,92,line);
    for(let y=994;y<1063;y+=23)fill(1722,y,176,1,line);
    if (s.trail.length) {
      const xs=s.trail.map(p=>p[0]),ys=s.trail.map(p=>p[1]);
      const a=Math.min(...xs),b=Math.max(...xs),c=Math.min(...ys),d=Math.max(...ys);
      const scale=Math.min(156/Math.max(25,b-a),72/Math.max(25,d-c));
      const path=s.trail.map(([x,y])=>[1810+scale*(x-(a+b)/2),1017-scale*(y-(c+d)/2)]);
      stroke(path,ice,3);dot(...path[0],3,white);dot(...path.at(-1),6,gold);
    }
  }
  fill(0,0,1920,1080,ink);
  return {canvas,update,frame(source) {
    g.drawImage(source,224,126,1472,828);
  }};
}
