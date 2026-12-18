import test from "node:test";
import assert from "node:assert/strict";
import { area, bands, comparable, components, doorSide, edgeWeight, nearLevel, rate }
  from "../rynth/cybernetic/route_graph.js";

const full={level:25,hp:132,maxHp:133,stamina:190,maxStamina:193,burden:75,kits:12,kitUses:153,
  elixirs:5,tier:1,learned:2,withinSkill:0,usable:0,active:0,quest:"free"};

test("ordered door sides, elevation and field squares retain independent histories",()=>{
  const a={objCellId:0x7e640101,x:24,y:22,z:0}, b={...a,objCellId:a.objCellId+1};
  const door={guid:77,edge:a.objCellId+":"+b.objCellId};
  assert.notEqual(doorSide({...door,pose:a}),doorSide({...door,pose:b}));
  assert.notEqual(doorSide({guid:77,pose:a,bearing:{nx:1,ny:0}}),
    doorSide({guid:77,pose:a,bearing:{nx:-1,ny:0}}));
  assert.equal(area(a),area(b));
  assert.notEqual(area(a),area({...b,z:6}));
  assert.equal(area({...a,objCellId:0x01010003}),"field:1,1");
  assert.equal(area({objCellId:0}),undefined);
});

test("similar readiness tolerates a single stamina point without losing meaningful differences",()=>{
  assert.deepEqual(bands(full),bands({...full,stamina:189}));
  for (const change of [{level:35},{hp:20},{stamina:0},{kitUses:0},{elixirs:0},{burden:101},
      {usable:1},{withinSkill:1},{active:1},{quest:"deliver"}])
    assert.equal(comparable(full,{...full,...change}),false);
  assert.equal(comparable(full,{...full,level:26,burden:99}),true);
  assert.equal(nearLevel(25,20),true);
  assert.equal(nearLevel(25,30),true);
  assert.equal(nearLevel(25,31),false);
  assert.equal(rate(0,0),null);
});

test("a 2/8 crossing needs 140s per success, including failed attempts but excluding a disconnect",()=>{
  const rows=Array.from({length:8},(_,i)=>({ok:i<2,ms:i<2 ? 20000 : 40000,pilot:i%2,time:9000+i,
    before:full,after:{...full,kitUses:full.kitUses-i}}));
  rows.push({ok:null,ms:60000,pilot:2,time:9010});
  const edge=edgeWeight(rows);
  assert.deepEqual([edge.successes,edge.resolved,edge.attempts,edge.pilots],[2,8,9,2]);
  assert.equal(edge.elapsed,280000);
  assert.equal(edge.success,.25);
  assert.equal(edge.medianMs,40000);
  assert.equal(edge.costMs,140000);
  assert.equal(edge.deltas.kitUses,-3.5);
  assert.equal(edge.lastSuccess,9001);
  assert.equal(edgeWeight(rows.slice(2)).costMs,null);
  assert.equal(edgeWeight(rows.slice(8)).success,null);
});

test("two cycles connected by a one way trip remain separate components",()=>{
  const pairs=["ab","bc","ca","cd","de","ed","ef"].map(([from,to])=>({from,to}));
  assert.deepEqual(components(pairs).map(c=>[...c].sort().join("")).sort(),["abc","de","f"]);
});

import { history } from "../rynth/cybernetic/route_history.mjs";

const field={objCellId:0x7e640001,x:25,y:50,z:2};
const floor={objCellId:0x57490111,x:0,y:0,z:0};
function replay(pilot="a",opts={}) {
  const j=history(pilot,{world:"one",levels:{11:20,12:31,13:30},...opts});
  let seq=0;
  const send=(at,type,e={},time=at+1000000)=>j.read({time,seq:++seq,type,data:{at,...e}});
  function sample(at,pose=field,stock={},more={}) {
    const {hp,maxHp,stamina,maxStamina,kitUses,kits,level,burden}=full;
    send(at,"sample",{level,pose,hp,maxHp,stamina,maxStamina,pack:{kits,kitUses,burdenPercent:burden},
      stock:{elixirs:0,...stock},...more});
  }
  send(0,"run",{sources:[{sha256:"one"}],policy:"test"});
  send(0,"session");
  sample(0);
  return {j,send,sample};
}
const total=(rows,k)=>rows.reduce((v,r)=>v+r[k],0);

test("no level substitution, forgery, duplicate receipts or re-imported session",()=>{
  const {j,send,sample}=replay();
  send(100,"journey",{key:"1,1",level:25});
  const award={wcid:11,level:25,gain:225};
  send(200,"combat-yield",award);
  j.read({seq:j.cursor,time:1000300,type:"combat-yield",data:{...award,at:300}});
  send(300,"combat-yield",{...award,level:26});
  send(400,"combat-yield",{...award,wcid:70,creatureLevel:20});
  send(500,"combat-yield",{...award,wcid:13,creatureLevel:20});
  send(600,"combat-yield",{...award,level:undefined});
  send(700,"journey-result",{key:"1,1",reason:"measured"});
  sample(800);
  const [t]=j.trips;
  assert.deepEqual([t.near,t.matched,t.unmatched,t.combatXp],[1,2,3,1125]);
  assert.equal(t.ready.level,25);
  send(800,"run",{sources:[{sha256:"other"}]});
  send(900,"combat-yield",award);
  assert.equal(j.receipts.length,5);
});

test("roaming follows the receipt and observed boundaries including dry visits",()=>{
  const {j,send,sample}=replay();
  const a=field, b={...a,x:185}, c={...a,objCellId:0x80330102};
  assert.notEqual(area(a),area(b));
  const kill=(at,pose,gain)=>{
    send(at,"xp",{gain});
    send(at,"combat-yield",{wcid:11,level:25,gain,pose});
  };
  kill(1000,a,123);
  kill(1800,b,477);
  sample(2100,b);
  sample(2400,a);
  sample(2600,c);
  kill(2800,c,840);
  send(3100,"journey",{key:"2,2"});
  sample(3600,b);
  kill(3700,a,9);
  sample(3800,c);
  send(4200,"journey-result",{key:"2,2",reason:"measured"});
  assert.deepEqual(j.trips.map(t=>[t.route,t.ms,t.near,t.xp,t.combatXp]),[
    [area(a),1800,1,123,123],[area(b),600,1,477,477],[area(a),200,0,0,0],
    [area(c),500,1,840,840],["field:2,2",1100,1,9,9]]);
  assert.equal(total(j.segments,"ms"),4200);
  assert.equal(new Set(j.trips.map(t=>t.id)).size,5);
  for (const r of j.receipts.slice(0,3)) assert.equal(j.trips.find(t=>t.id===r.trip).route,r.area);
});

test("a shopping kill never becomes evidence for the next undeclared hunt",()=>{
  const {j,send,sample}=replay(),b={...field,x:185};
  send(10,"decision",{kind:"shop",key:"shop:12:34"});
  send(100,"xp",{gain:99});
  send(100,"combat-yield",{wcid:11,level:25,gain:99,pose:field});
  sample(130,b);
  send(150,"decision",{kind:"scout",key:"scout::123,345"});
  send(200,"xp",{gain:5});
  send(200,"combat-yield",{wcid:11,level:25,gain:5,pose:b});
  sample(300,b);
  assert.deepEqual(j.trips.map(t=>[t.reason,t.xp,t.near,t.ms]),[["prepared",99,1,200]]);
  assert.deepEqual([j.open.local,j.open.route,j.open.xp,j.open.near,j.open.ms],[true,area(b),5,1,100]);
});

test("physics, passage, lock, missed delivery and interruption are distinct",()=>{
  const {j,send,sample}=replay();
  const use={kind:"door",guid:45,key:"door:45",pose:field,bearing:{nx:1,ny:0},source:"physics",sent:true};
  const through={guid:45,confirmed:true,source:"physics",duration:2000};
  send(10,"issue",use);
  send(100,"door-appraisal",{guid:45,open:true,state:65544});
  send(2010,"door-crossed",through);
  send(2300,"unconfirmed",use);
  send(2500,"issue",use);
  send(3600,"unconfirmed",use);
  send(3600,"door-blocked",{key:use.key,locked:true});
  send(4000,"issue",use);
  send(4400,"door-state",{guid:45,open:true});
  send(4600,"confirmed",use);
  send(6000,"door-crossed",through);
  send(6100,"door-crossed",through);
  send(7000,"issue",use);
  send(7200,"door-state",{guid:45,open:true});
  send(7500,"confirmed",use);
  sample(23000);
  send(24000,"issue",use);
  sample(24100);
  send(24100,"disconnect");
  assert.deepEqual(j.attempts.map(a=>a.result),["delivery","locked","crossed","open-no-crossing","disconnect"]);
  const count=edgeWeight(j.attempts);
  assert.deepEqual([count.attempts,count.resolved,count.successes],[5,4,1]);
  assert.equal(j.trips[0].partial,true);
  assert.equal(j.attempts.at(-1).ok,null);
  assert.equal(j.attempts[2].ms,2000);
});

test("a landing by collision needs a matching observed pose and one successful outcome",()=>{
  const {j,send}=replay();
  const portal={key:"portal:5:approach",kind:"portal",dungeon:22345,objCellId:field.objCellId};
  for (const [at,pose] of [[0,floor],[5000,field],[10000,floor]]) {
    send(at,"decision",portal);
    if (at<10000) for (let i=0;i<2;i++) send(at+3000,"arrival",{goal:portal.key,cell:floor.objCellId});
    send(at+4000,"outcome",{key:portal.key,outcome:"success",pose});
  }
  assert.deepEqual(j.attempts.map(a=>a.ok),[true,null,null]);
  assert.equal(j.attempts[0].cell,floor.objCellId);
  const g=routeSnapshot(new Map([["a",j]]),"a",{time:1016000,here:area(field)});
  const option={key:"dungeon:22345",approach:{wcid:5,objCellId:field.objCellId},walkMs:3000};
  assert.equal(compareRoutes(g,[option],j.state).rows[0].estimatedMs,4000);
  assert.equal(compareRoutes({...g,here:area(floor)},[option],j.state).rows[0].estimatedMs,3000);
});

test("price the planned gate from its observed side without adding the same walk twice",()=>{
  const {j,send,sample}=replay();
  const gate={objCellId:floor.objCellId,wcid:55},key="portal:55:hub";
  const enter=(at,from,ok)=>{
    send(at,"arrival",{cell:from.objCellId});
    send(at,"decision",{key,kind:"portal",objCellId:gate.objCellId,from});
    if (ok) send(at+19000,"arrival",{goal:key,cell:field.objCellId});
    send(at+20000,"outcome",{key,outcome:ok?"success":"blocked",pose:ok?field:from});
    sample(at+20100,field);
  };
  enter(10,floor,false);
  enter(21000,floor,true);
  const choice={key:"field:5,5",via:"Town",hub:gate,walkMs:30000,tailMs:8000};
  const estimate=(extra={})=>{
    const g=routeSnapshot(new Map([["a",j]]),"a",{time:1120000,here:area(field)});
    return compareRoutes(g,[{...choice,...extra}],j.state,{scope:"town"}).rows[0];
  };
  assert.equal(j.attempts[0].origin,area(floor));
  assert.equal(estimate().edgeCostMs,40000);
  assert.equal(estimate().estimatedMs,48000);
  assert.equal(estimate({walkMs:80000}).estimatedMs,80000);
  assert.equal(estimate({hub:{...gate,objCellId:gate.objCellId+1}}).edgeCostMs,null);
  assert.equal(estimate({hub:undefined}).edgeCostMs,null);
  enter(43000,{...floor,z:6},true);
  assert.equal(estimate().edgeCostMs,null);
});

test("sell, restock and learn require their own receipts at that counter",()=>{
  const {j,send,sample}=replay();
  const counter={key:"shop:12308:2120483097",guid:867};
  const opened={...counter,kind:"shop",sent:true};
  send(100,"issue",opened);
  send(200,"confirmed",opened);
  send(300,"shop-quote",{...counter,stock:8,accepted:2,terms:{buyAcceptCategories:8},declined:[4]});
  const sale={...counter,kind:"sell",sent:true,wcid:1,batch:[{wcid:1,price:9},{wcid:2,price:11}],quoted:20};
  send(400,"issue",sale);
  send(500,"confirmed",{...sale,sold:[1,2],rejected:0,received:19});
  send(600,"issue",sale);
  send(700,"confirmed",{...sale,sold:[2],rejected:1,received:11,subtotal:11});
  const buy={...counter,kind:"buy",sent:true,wcid:2470,amount:4,quoted:1020,stamina:true};
  send(800,"issue",buy);
  send(900,"confirmed",{...buy,spent:1020,added:3});
  send(1000,"issue",buy);
  send(1100,"confirmed",{...buy,spent:1020,added:4});
  sample(1200,field,{elixirs:4});
  assert.deepEqual(j.attempts.map(a=>a.ok),[true,true,null,true,null,true]);
  assert.deepEqual(j.attempts[1].declined,[4]);
  assert.equal(j.attempts[3].coins,11);
  assert.equal(j.attempts[5].coins,-1020);
  assert.equal(j.attempts[5].after.elixirs,4);
  assert.equal(j.open.sales,1);
  assert.equal(j.open.purchases,4);
});

test("one clock from first-scroll preparation to a safe return and critical recovery",()=>{
  const {j,send,sample}=replay();
  send(1000,"field-transit-plan",{focusSeller:"shop:20215:2103705956",scroll:1588,viaTown:"Yaraq"});
  send(10000,"field-transit-result",{reached:true,reason:"arrived"});
  const study={kind:"study",key:"study:35",wcid:1588,spell:35,sent:true};
  send(12000,"issue",study);
  send(12500,"confirmed",study);
  send(14000,"aura-plan",{spell:35,implement:2366});
  send(16000,"aura-result",{spell:35,reason:"active",observed:35,remaining:1800,equipped:true});
  sample(17000,field,{active:1});
  send(18000,"dungeon-plan",{lb:22345,name:"Tusker Lodge",level:25});
  send(38000,"dungeon-phase",{phase:"inside",lb:22345});
  sample(40000,floor,{}, {action:"Combat"});
  send(44000,"combat-yield",{wcid:11,level:25,gain:3640,pose:floor});
  send(45000,"dungeon-phase",{phase:"return",lb:22345});
  sample(45000,floor);
  send(60000,"dungeon-result",{lb:22345,reason:"crowded",entered:true,landingHp:30,
    recallLoss:60,closeCall:true,returnMs:15000,indoorXp:4000});
  assert.equal(j.trips.length,0);
  send(81000,"dungeon-recovery",{lb:22345,elapsedMs:21000,reason:"recovered"});
  sample(83000);
  const [t]=j.trips;
  assert.equal(t.route,"dungeon:22345");
  assert.equal(t.preparing,"shop:20215:2103705956");
  assert.equal(t.firstAura,16000);
  assert.equal(t.auras,1);
  assert.equal(t.safeExit,true);
  assert.equal(t.recoveryMs,21000);
  assert.equal(t.combatXp,3640);
  assert.equal(t.near,1);
  assert.equal(t.ms,81000);
  assert.equal(j.open.ms,2000);
  assert.equal(total(j.segments,"ms"),83000);
  assert.equal(total(j.segments.filter(s=>s.kind==="Recover"),"ms"),21000);
});

test("a Tusker Cave preparation belongs to the next trip, including a crowded zero-kill exit",()=>{
  for (const rest of ["dungeon-rest","shop-rest","field-transit-rest","journey-prepare"]) {
    const {j,send,sample}=replay();
    send(30000,"combat-yield",{wcid:11,level:25,gain:750});
    send(54000,rest,{lb:23366});
    send(128498,"stamina-rest",{outcome:"success"});
    send(128498,"dungeon-plan",{lb:23366,level:25,prepMs:74498});
    sample(181290,floor);
    send(190198,"dungeon-phase",{phase:"return"});
    send(207398,"arrival",{cell:field.objCellId});
    send(207915,"dungeon-result",{lb:23366,reason:"crowded",entered:true,landingHp:122,returnMs:17717});
    sample(208521);
    const [local,trip]=j.trips;
    assert.equal(local.near,1);
    assert.equal(local.ms,54000);
    assert.equal(trip.ms,153915);
    assert.equal(trip.near,0);
    assert.ok(trip.safeExit);
    assert.equal(j.open.origin,area(field));
    assert.equal(total(j.segments.filter(s=>s.kind==="Recover"),"ms"),74498);
    assert.equal(total(j.segments,"ms"),208521);
    assert.equal(local.ms+trip.ms+j.open.ms,208521);
  }
});

test("resuming midway through preparation does not produce a short completed trip",()=>{
  const {j,send,sample}=replay();
  send(100,"dungeon-rest",{lb:315});
  sample(102301);
  send(102301,"disconnect");
  send(102301,"session");
  sample(102301);
  send(165969,"dungeon-plan",{lb:315,prepMs:165869});
  send(266460,"dungeon-result",{lb:315,reason:"blocked",duration:266360});
  assert.equal(j.trips.length,2);
  assert.ok(j.trips.every(t=>t.partial));
  assert.equal(j.trips.at(-1).ms,164159);
  assert.equal(total(j.trips,"ms"),266460);
  assert.equal(tripWeight(j.trips).resolved,0);
});

test("server quota progress breaks a dry loop without creating a combat receipt",()=>{
  const {j,send}=replay();
  const before=j.progress;
  send(1,"contract-count",{subject:"Patrol",progress:15});
  assert.equal(j.progress,before+1);
  assert.equal(j.open.combatXp,0);
  assert.equal(j.open.matched,0);
});

test("a portal recall has one measured debit and requires a real arrival",()=>{
  const {j,send,sample}=replay();
  const landing={objCellId:0x17b2002a,x:132,y:26,z:44};
  const spell={spell:2645,slot:"last",wcid:42836};
  const order={kind:"portal-recall",key:"portal-recall:42836"};
  const cast={...spell,ok:true,manaBefore:111,manaAfter:94,manaDrop:17,conversion:64};
  send(1,"issue",{...order,...spell,landing,sent:true});
  send(3301,"magic-recall",cast);
  send(3301,"confirmed",order);
  assert.equal(j.attempts.length,1);
  assert.equal(j.attempts[0].ok,null);
  assert.equal(edgeWeight(j.attempts).deltas.mana,undefined);
  send(3400,"issue",{...order,...spell,landing,sent:true});
  send(3500,"magic-recall",{...cast,spell:1635,manaAfter:70,manaDrop:41});
  send(3600,"arrival",{cell:landing.objCellId});
  send(6700,"magic-recall",cast);
  send(6700,"confirmed",order);
  sample(6800,landing,{},{mana:96});
  const a=j.attempts[1];
  assert.equal(a.ok,true);
  assert.equal(a.ms,3300);
  assert.equal(a.spell,2645);
  assert.equal(a.conversion,64);
  assert.equal(a.destination,area(landing));
  assert.equal(edgeWeight(j.attempts).deltas.mana,-17);
});

test("a confirmed ordinary fallback does not count as a paid spell cast",()=>{
  const {j,send}=replay();
  const order={kind:"recall",key:"recall"};
  send(1,"issue",{...order,spell:1635,sent:true});
  send(15100,"arrival",{cell:field.objCellId});
  send(15120,"magic-recall",{spell:1635,fallback:true,ok:false,manaBefore:86,manaAfter:43,manaDrop:43});
  send(15120,"confirmed",order);
  assert.equal(j.attempts[0].result,"fallback");
  assert.equal(edgeWeight(j.attempts).deltas.mana,undefined);
});

test("a Warden quest occupies one route through the Hub and back",()=>{
  const {j,send,sample}=replay();
  send(1,"expedition",{id:"staff"});
  for(const [i,phase]of ["travel","hub","hunt","return","travel","hub","leave"].entries()){
    send(i*1000+2,"journey",{id:"staff",phase});
    if (phase==="hunt") send(i*1000+3,"combat-yield",{pose:field,level:25,wcid:11,gain:5000});
  }
  sample(6500);
  send(7001,"journey",{id:"staff",phase:"done",reason:"back"});
  const quest=j.trips.find(t=>t.route==="quest:staff");
  assert.equal(quest.near,1);
  assert.equal(quest.safeExit,true);
  assert.equal(quest.partial,false);
  assert.ok(quest.ms>=7000);
  assert.ok(!j.trips.some(t=>t.route==="field:undefined"));
  assert.ok(!j.choices.some(t=>t.actual==="field:undefined"));
});

test("giving control back to field recovery is not a successful Warden exit",()=>{
  for (const death of [true,false]) {
    const {j,send,sample}=replay();
    send(1,"expedition",{id:"staff"});
    send(2,"journey",{id:"staff",phase:"hunt"});
    send(500,"journey",{id:"staff",phase:"done",reason:"withdrawal"});
    sample(5900,field,{}, {hp:55,fieldContext:{underAttack:true,within12:10}});
    assert.equal(j.open.route,"quest:staff");
    if (death) send(7000,"death");
    else sample(7000,field,{}, {fieldContext:{underAttack:false,within12:0}});
    const q=j.trips.find(t=>t.route==="quest:staff");
    assert.equal(q.reason,death?"death":"withdrawal");
    assert.equal(!!q.safeExit,!death);
  }
});

test("a Warden can inspect and return a staff without consuming it",()=>{
  const {j,send}=replay();
  const trophy={wcid:1481,recipient:42124,listedXp:1650000};
  send(1,"trophy-pickup",{...trophy,show:true});
  const result={...trophy,submitted:true,confirmed:true,xp:trophy.listedXp};
  send(2,"trophy-result",{...result,consumed:true});
  assert.equal(j.open.trophyXp,0);
  send(3,"trophy-result",{...result,shown:true,recipient:42123});
  assert.equal(j.open.trophyXp,0);
  for(let i=4;i<=5;i++)send(i,"trophy-result",{...result,shown:true});
  assert.equal(j.open.trophyXp,1650000);
  assert.equal(j.open.combatXp,0);
  assert.deepEqual(j.attempts.filter(a=>a.ok).map(a=>a.action),["pickup","delivery","reward"]);
});

test("a pincer has a pickup, a separate delivery and at most one paid reward",()=>{
  const {j,send}=replay();
  const trophy={wcid:10844,recipient:10842,listedXp:750000};
  send(1,"trophy-pickup",trophy);
  assert.equal(j.open.trophyXp,0);
  send(2,"trophy-result",{...trophy,submitted:true,confirmed:false,consumed:false,xp:0});
  assert.equal(j.open.trophyXp,0);
  for (let at=3;at<5;at++) send(at,"trophy-result",
    {...trophy,submitted:true,confirmed:true,consumed:true,xp:750000});
  assert.equal(j.open.trophyXp,750000);
  assert.equal(j.open.combatXp,0);
  assert.equal(j.open.matched,0);
  assert.deepEqual(j.attempts.filter(a=>a.ok).map(a=>a.action),["pickup","delivery","reward"]);
});

import { compareRoutes, publicTrip, repeatedRoutes, reviewMs, tripWeight } from "../rynth/cybernetic/route_graph.js";
import { huntReturns, routeSnapshot } from "../rynth/cybernetic/route_feed.mjs";

test("personal hunt rates include failed approaches and preparation, never listed XP or another pilot's rewards",()=>{
  const state={level:34,hp:161,maxHp:161,stamina:184,maxStamina:229,elixirs:6,active:4,kitUses:100,burden:90};
  const trip={route:"dungeon:658",via:"Redspire",time:950,end:81000,ms:507810,ready:state,safeExit:true,
    combatXp:40000,xp:1040000,near:8};
  const failure={...trip,ms:100000,failedEntry:true,safeExit:false,near:0,combatXp:0};
  const prior=huntReturns([{...trip,time:800},failure,{...trip,partial:true},{...trip,route:"field:2,2"},
    {...trip,ready:{...state,level:15}},{...trip,ready:{...state,elixirs:0}},trip,
    {...trip,time:1000}],state,900,1000);
  assert.deepEqual(prior,{658:{attempts:2,ms:607810,xp:40000,near:8,safe:true,via:"Redspire",end:81000}});
  const blocked={...failure,reason:"blocked",end:307000};
  const result=(last,before=[trip,trip])=>huntReturns([...before,last],state,900,1000)[658];
  assert.deepEqual(result(blocked),{attempts:3,ms:1115620,xp:80000,near:16,safe:false,
    via:"Redspire",end:307000,blockedAt:307000});
  for(const change of [{partial:true},{via:"Elsewhere"},{entered:23},{deaths:1},{overload:1},
      {exhausted:1},{closeCall:true},{failedEntry:false},{reason:"link-unconfirmed"}])
    assert.equal(result({...blocked,...change}).blockedAt,undefined);
  for(const before of [[trip],[trip,trip,blocked],[trip,failure]])
    assert.equal(result(blocked,before).blockedAt,undefined);
  const miss={...blocked,reason:"link-unconfirmed",end:328000,ms:21000};
  assert.deepEqual(result(miss,[trip,trip,blocked]),{attempts:4,ms:1136620,xp:80000,near:16,safe:false,
    via:"Redspire",end:328000,missedLinkAt:328000});
  for (const change of [{partial:true},{via:"Elsewhere"},{entered:20},{deaths:1},{overload:1},
      {exhausted:1},{closeCall:true},{failedEntry:false}])
    assert.equal(result({...miss,...change}).missedLinkAt,undefined);
  for (const before of [[trip],[trip,trip,blocked,miss],[trip,trip,miss],[trip,failure]])
    assert.equal(result(miss,before).missedLinkAt,undefined);
  assert.equal(result(blocked,[trip,trip,miss]).missedLinkAt,undefined);
  for(const last of [failure,{...trip,near:2},{...trip,exhausted:100},{...trip,overload:500},
    {...trip,closeCall:true},{...trip,partial:true},{...trip,deaths:1},{...trip,safeExit:false}])
    assert.equal(huntReturns([trip,last],state,900,1000)[658].safe,false);
  const other={trips:[trip],attempts:[]}, own={trips:[],attempts:[],receipts:[],moves:[],active:500};
  assert.deepEqual(routeSnapshot(new Map([["b",other],["a",own]]),"a",{state,time:1000}).hunts,{});
});
test("a cancelled wand swap costs time, but only an issued spell can fail the approach",()=>{
  for (const issued of [false,true]) {
    const {j,send}=replay();
    send(100,"field-transit-plan",{wcid:42836,exit:42836,dungeon:658,slot:"last",viaTown:"Redspire"});
    send(200,"field-transit-phase",{phase:"linked"});
    if (issued) send(500,"issue",{kind:"portal-recall",key:"portal-recall:42836",spell:2645});
    send(2000,"field-transit-result",{wcid:42836,dungeon:658,reason:"link-unconfirmed",reached:false});
    const stop=j.trips.at(-1);
    assert.equal(stop.reason,issued?"link-unconfirmed":"recall-cancelled");
    const trip={...stop,time:1000100,reason:"safe",ms:500000,safeExit:true,near:8,combatXp:40000,failedEntry:false};
    const r=huntReturns([trip,stop],trip.ready,1000000,1003000)[658];
    assert.equal(r.ms,500000+stop.ms);
    assert.equal(r.attempts,issued?2:1);
    assert.equal(r.safe,!issued);
  }
});
function circuits(count=3) {
  const a="field:1,1/"+bands(full).join("."), b="field:2,2/"+bands(full).join(".");
  return Array.from({length:count*2},(_,i)=>{
    const [from,to]=i%2 ? [b,a] : [a,b];
    return {from,to,at:100000*(i+1),progress:0,near:0,session:1,route:to.split("/")[0],
      fromArea:from.split("/")[0],area:to.split("/")[0]};
  });
}
const base={key:"field:2,2",walkMs:90000}, alt={key:"field:3,3",walkMs:32000};
function observed(key,near,pilot,extra={}) {
  return publicTrip({launch:"field:1,1",ready:full,ms:120000,time:1,route:key,near,...extra},pilot);
}
function graph() {
  return {here:"field:1,1",at:620000,time:2000,edges:{},recent:.35,loops:[],
    trips:{[base.key]:[observed(base.key,0,1),observed(base.key,0,1)],
      [alt.key]:[observed(alt.key,2,1),observed(alt.key,1,2)]}};
}

test("gradual recovery resets a dry circuit just once even when the rest spans many samples",()=>{
  const {j,sample,send}=replay();
  const other={...field,x:185};
  for (let i=1;i<=6;i++) sample(i*4000,i%2 ? other:field);
  const loops=()=>repeatedRoutes(j.moves,j.now,j.progress);
  assert.equal(loops().length,1);
  for (const [i,hp] of [60,80,100,110].entries()) sample(25000+1000*i,field,{}, {hp,stamina:40});
  assert.equal(j.progress,0);
  sample(30000,field,{}, {stamina:80});
  assert.equal(j.progress,1);
  assert.equal(loops().length,0);
  for (const [i,stamina] of [90,110,125,130,135,134,131].entries())
    sample(32000+1000*i,field,{}, {stamina});
  assert.equal(j.progress,2);
  sample(40000,field,{}, {hp:60});
  send(41000,"disconnect");
  send(42000,"session");
  sample(43000);
  assert.equal(j.progress,2);
});

test("SCC alone is insufficient, and progress or expiration releases a repeated transition",()=>{
  const moves=circuits();
  assert.deepEqual(repeatedRoutes(moves.slice(1),620000,0),[]);
  assert.deepEqual(repeatedRoutes(moves,620000,1),[]);
  assert.deepEqual(repeatedRoutes(moves,620000,0,{returns:4}),[]);
  assert.deepEqual(repeatedRoutes(moves,620000+reviewMs,0),[]);
  const g=graph();
  g.loops=repeatedRoutes(moves,620000,0);
  assert.equal(g.loops.length,1);
  const decision=compareRoutes(g,[base,alt],full);
  assert.equal(decision.index,1);
  assert.equal(decision.discount,true);
  assert.equal(decision.reason,"repeated-low-yield");
  assert.equal(decision.rows[1].pilots,2);
  const productive=moves.map((r,i)=>({...r,near:i*2}));
  g.loops=repeatedRoutes(productive,620000,0);
  g.trips[base.key]=[observed(base.key,4,1),observed(base.key,4,1)];
  assert.equal(compareRoutes(g,[base,alt],full).index,0);
  assert.equal(compareRoutes(g,[base,alt],full).discount,false);
});

test("declined, dangerous, incomparable or single-success alternatives cannot win on yield",()=>{
  const g=graph();
  assert.equal(compareRoutes(g,[base,{...alt,excluded:"reserve"}],full).index,0);
  assert.equal(compareRoutes(g,[base,{...alt,safe:false}],full).index,0);
  g.trips[alt.key][1].deaths=1;
  assert.equal(compareRoutes(g,[base,alt],full).index,0);
  g.trips[alt.key][1].level=41;
  assert.equal(compareRoutes(g,[base,alt],full).index,0);
  g.trips[alt.key][1]=observed(alt.key,5,2,{ready:{...full,burden:125}});
  assert.equal(compareRoutes(g,[base,alt],full).index,0);
});

test("without a safe comparison log uncertainty and bound exploration by the review clock",()=>{
  const g=graph();
  g.trips={};
  g.loops=repeatedRoutes(circuits(),620000,0);
  const result=compareRoutes(g,[base,alt],full);
  assert.equal(result.missing,true);
  assert.equal(result.discount,false);
  assert.equal(result.trial,true);
  assert.equal(result.index,1);
  assert.equal(compareRoutes(g,[base,alt],full,{canTrial:false}).index,0);
  assert.equal(compareRoutes(g,[base,{...alt,excluded:"threat"}],full).index,0);
  assert.equal(compareRoutes(g,[base,{...alt,trial:false}],full).index,0);
});

test("a dry field can shorten one untested walk without overriding a measured or protected plan",()=>{
  const g=graph();
  g.trips={};
  g.recent=.08;
  g.activity={ms:reviewMs,matched:22,near:2};
  const pick=(b={},p={},flags={})=>compareRoutes({...g,...b},[base,{...alt,trial:true,...p}],full,
    {scope:"field",...flags});
  const change=pick();
  assert.equal(change.index,1);
  assert.equal(change.reason,"shorter-trial");
  assert.equal(change.trial,true);
  assert.equal(pick({}, {}, {canTrial:false}).reason,"trial-cooldown");
  for (const scope of ["dungeon","town","scout",undefined]) assert.equal(pick({}, {}, {scope}).index,0);
  for (const p of [{walkMs:85000},{trial:false},{trial:undefined},{safe:false},{excluded:"threat"}])
    assert.equal(pick({},p).index,0);
  for (const b of [{recent:.4},{recent:null},{activity:{matched:3,near:0,ms:reviewMs}},
      {activity:{matched:8,near:0,ms:400000}},{activity:{matched:8,near:4,ms:reviewMs}},
      {trips:{[base.key]:[observed(base.key,1,1)]}},
      {trips:{[alt.key]:[observed(alt.key,0,1,{partial:true})]}}])
    assert.equal(pick(b).index,0);
  g.trips[base.key]=[observed(base.key,5,2,{ready:{...full,active:4}}),
    observed(base.key,0,3,{via:"Yaraq"}),observed(base.key,3,4,{ready:{...full,level:36}})];
  const row=pick().rows[0];
  assert.deepEqual(row.omitted,{direction:1,level:1,readiness:1,origin:0});
  assert.equal(row.resolved,0);
  assert.equal(row.rate,null);
});

test("pool time once including failures, never count a pending trip or add timed edges again",()=>{
  const first=observed(base.key,3,1,{ms:60000,epoch:"now"});
  const failed=observed(base.key,0,2,{ms:540000,epoch:"old",failedEntry:true});
  const open=observed(base.key,4,1,{ms:1000000,partial:true});
  const row=tripWeight([first,failed,open]);
  assert.equal(row.rate,.3);
  assert.equal(row.forecast,.3);
  assert.equal(row.pilots,2);
  const newer=tripWeight([first,failed,open],{epoch:"now"});
  assert.ok(newer.forecast>.3 && newer.forecast<3);
  assert.equal(newer.ms,600000);
  const g=graph();
  g.edges.threshold={costMs:140000};
  g.trips[base.key]=[first,failed,open];
  const route={...base,edges:["threshold"]};
  const assess=()=>compareRoutes(g,[route],full).rows[0];
  assert.equal(assess().estimatedMs,300000);
  g.trips={};
  assert.equal(assess().estimatedMs,230000);
});

import { buyerEntrance, buyerOrder, recordRoute, scoutOrder, selectRoute } from "../rynth/cybernetic/route_policy.js";
import { shopSide } from "../rynth/cybernetic/route_graph.js";
const home={objCellId:0x01010003,x:35,y:30,z:0};
function planner() {
  const rows=[], g=graph();
  const c={routes:g,routeMode:"shadow",now:g.at,memory:{},bot:{combat:{underAttack:()=>false}},
    emit:(kind,e)=>rows.push({kind,...e}),stats:{level:25,vitals:{1:{current:full.hp,max:full.maxHp},
      3:{current:full.stamina,max:full.maxStamina},5:{current:10,max:20}}},
    pack:()=>({kitUses:full.kitUses,burdenPercent:full.burden}),
    routeStock:()=>({elixirs:5,active:0,withinSkill:0,quest:"free"})};
  return {c,g,rows};
}

test("shadow, bounded trials, live changes and stale evidence preserve the existing controller",()=>{
  const {c,g,rows}=planner();
  const run=()=>selectRoute(c,"field",home,[{...base,plan:"A"},{...alt,plan:"B"}]);
  assert.equal(run(),"A");
  assert.equal(rows.at(-1).suggested,alt.key);
  assert.equal(rows.at(-1).actual,base.key);
  c.routeMode="town";
  assert.equal(run(),"A");
  c.routeMode="field";
  assert.equal(run(),"B");
  assert.equal(rows.at(-1).applied,true);
  for (const protectedState of [{withdrawing:true},{pending:{}},{fatigue:{}},{assignment:{}},
      {burdenHold:true},{danger:{until:c.now+500}}]) {
    c.memory=protectedState;
    assert.equal(run(),"A");
  }
  c.memory={};
  c.routeStale=true;
  assert.equal(run(),"A");
  c.routeStale=false;
  c.stats.vitals[3].current=0;
  assert.equal(run(),"A");
  c.stats.vitals[3].current=190;
  c.bot.combat.underAttack=()=>true;
  assert.equal(run(),"A");
  c.bot.combat.underAttack=()=>false;
  g.trips[alt.key]=[];
  assert.equal(run(),"B");
  assert.equal(rows.at(-1).trial,true);
  assert.equal(run(),"A");
  c.now=g.at+=reviewMs;
  assert.equal(run(),"B");
});

test("short visits cannot substitute for field journeys and vice versa",()=>{
  const g=graph();
  g.trips[base.key].push(observed(base.key,3,1,{local:true}),observed(base.key,4,2,{local:true}));
  const run=scope=>compareRoutes(g,[base,alt],full,{scope,canTrial:false});
  assert.deepEqual(run("scout").rows.map(r=>r.near),[7,0]);
  assert.deepEqual(run("field").rows.map(r=>r.near),[0,3]);
  assert.equal(run("scout").index,0);
  assert.equal(run("field").index,1);
});

test("ordinary lab forecasts allow scouting comparisons without displacing a paired trial",()=>{
  const {c,g,rows}=planner();
  const pose={...home,x:90,y:90};
  const a={...pose,kind:"scout",x:56,y:56,score:80,distance:48,test:{name:"scout",ctx:"field/dry"}};
  const b={...a,x:124,y:124,score:70};
  g.trips[area(a)]=g.trips[base.key].map(t=>({...t,local:true}));
  g.trips[area(b)]=g.trips[alt.key].map(t=>({...t,local:true}));
  const opts=[a,b];
  assert.equal(scoutOrder(c,pose,opts),opts);
  assert.equal(rows.at(-1).suggested,area(b));
  assert.equal(rows.at(-1).actual,area(a));
  c.routeMode="scout";
  for (const override of [{comparison:{phase:1}},{test:{name:"depart"}},{test:{name:"scout",parked:true}},
      {stallApproach:true},{retreat:true},{journey:"x"},{quest:"first"},{score:10}]) {
    const steps=[a,{...b,...override}];
    assert.equal(scoutOrder(c,pose,steps),steps);
  }
  c.memory.research={pair:{id:1}};
  assert.equal(scoutOrder(c,pose,opts),opts);
  delete c.memory.research;
  g.trips[area(b)]=[];
  let event;
  const selected=scoutOrder(c,pose,opts,(_,e)=>{event=e;});
  assert.equal(selected[0],b);
  assert.equal(rows.length,1);
  assert.equal(c.memory.routeTrialUntil,undefined);
  recordRoute(c,event);
  assert.equal(rows.at(-1).actual,area(b));
  assert.equal(c.memory.routeTrialUntil,c.now+reviewMs);
  assert.equal(scoutOrder(c,pose,opts),opts);
});

test("the same vendor type at a different counter can accept the unsold armor",()=>{
  const {c,g}=planner();
  const a={errand:"sell",buyer:"title",key:"shop:9:123",priority:180,distance:30,offers:2};
  const b={...a,key:"shop:9:124",distance:50};
  const room={goods:[{itemType:4},{itemType:4}]};
  g.counters={[a.key]:{mask:8,declined:[4]},[b.key]:{mask:4,sales:2}};
  const choose=()=>buyerOrder(c,home,[a,b],room);
  assert.deepEqual(choose(),[a,b]);
  c.routeMode="buyer";
  assert.deepEqual(choose(),[b,a]);
  room.goods=[{itemType:8}];
  assert.deepEqual(choose(),[a,b]);
  a.priority=260;
  assert.deepEqual(choose(),[a,b]);
});

test("a paid buyer on a new approach gets one actual trial and cannot hide prior failures",()=>{
  const {c,g,rows}=planner();
  const a={errand:"sell",buyer:"title",key:"shop:1:1",objCellId:1,priority:180,distance:40,offers:3};
  const b={...a,key:"shop:2304:2847146267",objCellId:2847146267,distance:243,offers:26};
  const room={goods:Array.from({length:26},()=>({itemType:4}))};
  g.counters={[b.key]:{mask:4,sales:3,sold:21}};
  c.routeMode="buyer";
  let event;
  const order=()=>buyerOrder(c,home,[a,b],room,(_,e)=>{event=e;})[0];
  assert.equal(order(),b);
  assert.equal(event.reason,"buyer-access-trial");
  assert.equal(c.memory.routeTrialUntil,undefined);
  assert.equal(order(),b);
  recordRoute(c,event);
  assert.equal(rows.length,1);
  assert.equal(order(),a);
  c.now=g.at+=reviewMs;
  c.memory.markets={[b.key]:{blocked:7,failedAt:c.now-2100000}};
  assert.equal(order(),a);
  assert.equal(event.options[1].excluded,"No successful approach");
  g.edges[["approach",area(home),b.key,b.objCellId].join("|")]={resolved:2,successes:1,costMs:65000};
  assert.equal(order(),b);
  assert.equal(event.reason,"verified-buyer");
  assert.equal(event.trial,false);
});

test("counter reopens do not erase the cost of failed walks",()=>{
  const {j,send}=replay();
  const key="shop:718:123",objCellId=123;
  for (const at of [100,5100]) {
    send(at,"decision",{kind:"shop",key,objCellId,distance:24});
    send(at+3000,"outcome",{key,outcome:"blocked"});
  }
  send(9000,"decision",{kind:"shop",key,objCellId,distance:1.8});
  send(9500,"outcome",{key,outcome:"success"});
  const snapshot=routeSnapshot(new Map([["a",j]]),"a",{time:1010000});
  const edge=Object.values(snapshot.edges)[0];
  assert.deepEqual([edge.resolved,edge.successes,edge.failedMs],[2,0,6000]);
  const {c,g,rows}=planner();
  c.routeMode="buyer";
  g.edges=snapshot.edges;
  g.counters={[key]:{sales:3,mask:4}};
  const good={key:"shop:712:456",errand:"sell",priority:160,distance:33,offers:1};
  const bad={...good,key,objCellId,distance:12,offers:6};
  const plan=buyerOrder(c,field,[good,bad],{goods:[{itemType:4}]});
  assert.equal(plan[0],good);
  assert.equal(rows[0].options[1].estimatedMs,13400);
});

test("a reroute after contact cannot relocate the completed walk or interrupt the journal",()=>{
  const {j,send}=replay();
  const shop={kind:"shop",key:"shop:2304:"+floor.objCellId,objCellId:floor.objCellId};
  send(10,"decision",{...shop,distance:7});
  send(20,"issue",{...shop,guid:9,sent:true});
  send(30,"confirmed",shop);
  send(40,"shop-reroute",{key:shop.key,to:field});
  send(50,"outcome",{key:shop.key,outcome:"blocked",pose:field});
  send(60,"combat-yield",{wcid:11,level:25,gain:225});
  const legs=j.attempts.filter(a=>a.action==="approach");
  assert.deepEqual(legs.map(a=>[a.end,a.ok,a.entrance]),[[30,true,undefined]]);
  assert.equal(j.open.near,1);
});

test("a paid counter can be reached through another street entrance on the live map",()=>{
  const {j,send}=replay();
  const key="shop:2304:"+floor.objCellId, goal={kind:"shop",key,objCellId:floor.objCellId,
    errand:"sell",distance:90,offers:8};
  const east={lb:field.objCellId,x:161.5,y:135.7,z:66};
  const west={...east,x:146.8,y:129.9};
  for (const [at,x] of [[10,155],[400,32],[800,154]]) {
    send(at,"decision",{...goal,entrance:east});
    send(at+150,"outcome",{key,outcome:"blocked",pose:{...field,x,y:139,z:66}});
  }
  send(1000,"decision",{...goal,entrance:east});
  send(1020,"shop-reroute",{key,from:east,to:west});
  send(1080,"issue",{kind:"shop",key,guid:9,sent:true});
  send(1100,"confirmed",{kind:"shop",key});
  send(1200,"outcome",{key,outcome:"success",pose:floor});
  const snapshot=(time,epoch)=>routeSnapshot(new Map([["a",j]]),"a",{time:1000000+time,epoch}).counters;
  assert.equal(snapshot(1300,"new")[key],undefined);
  const {c,g,rows}=planner();
  g.counters=snapshot(1150);
  const legs=[east,{}],alternative=[west,{}];
  const pick=()=>buyerEntrance(c,field,goal,legs,a=>a.avoidEntrance ? alternative:null);
  assert.equal(pick(),legs);
  assert.equal(rows.length,0);
  g.counters=snapshot(1300);
  assert.equal(g.counters[key].sides[shopSide(east)].resolved,2);
  assert.equal(pick(),legs);
  assert.equal(rows[0].suggestedVia,shopSide(west));
  c.routeMode="buyer";
  assert.equal(buyerEntrance(c,field,goal,legs,()=>null),legs);
  assert.equal(pick(),alternative);
  assert.equal(goal.avoidEntrance.x,east.x);
  assert.equal(pick(),legs);
});

test("pooled evidence respects the decision time and does not copy a pilot's resources",()=>{
  const a=replay("a"), b=replay("b");
  a.sample(2000);
  b.send(10,"journey",{key:"2,2",level:25});
  b.send(300,"combat-yield",{level:25,wcid:11,gain:22});
  b.sample(800,field,{elixirs:12,quest:"assigned"});
  b.send(1000,"journey-result",{key:"2,2",reason:"measured"});
  const journals=new Map([["a",a.j],["b",b.j]]);
  const read=(time,opts)=>routeSnapshot(journals,"a",{time,...opts}).trips;
  assert.equal(read(1001000)[base.key],undefined);
  assert.equal(read(1001001)[base.key][0].near,1);
  assert.equal(read(1001001,{localOnly:true})[base.key],undefined);
  assert.doesNotMatch(JSON.stringify(read(1001001)),/pyreals|elixirs|portalLinks|trophyXp|kitUses|cooldown/);
});

test("Fresh's failed approach stays open through the lethal withdrawal outside Folthid Cellar",()=>{
  const {j,send,sample}=replay();
  send(0,"dungeon-plan",{lb:315,level:25});
  send(75000,"dungeon-result",{lb:315,reason:"withdrawal",entered:false});
  sample(75000,field,{}, {hp:56,action:"Combat"});
  assert.equal(j.trips.length,0);
  send(79000,"retreat",{hp:13});
  send(86000,"death");
  send(86000,"retreat-end",{hp:0});
  assert.equal(j.trips.length,1);
  const [t]=j.trips;
  assert.equal(t.route,"dungeon:315");
  assert.equal(t.reason,"death");
  assert.equal(t.safeExit,false);
  assert.equal(t.deaths,1);
  assert.equal(t.failedEntry,true);
  assert.equal(t.ms,86000);
});

test("only a later sale and paid elixir at the failed placement warrant one buyer trial",()=>{
  const owner=replay("owner"), merchant=replay("merchant");
  const key="shop:12308:2120483097", other="shop:12308:2120483098";
  const journals=new Map([["merchant",merchant.j],["owner",owner.j]]);
  const fail=(key,at)=>{
    owner.send(at,"decision",{kind:"shop",key});
    owner.send(at+20,"outcome",{key,outcome:"blocked"});
  };
  fail(key,10);
  fail(other,50);
  const tx=(kind,at,order={},paid={})=>{
    const line={kind,key,sent:true,guid:27,...order};
    merchant.send(at,"issue",line);
    merchant.send(at+5,"confirmed",{...line,...paid});
  };
  tx("shop",100);
  tx("sell",200,{wcid:1,quoted:51},{received:51});
  tx("buy",300,{wcid:2470,quoted:255},{added:1,spent:255});
  const shop=time=>routeSnapshot(journals,"owner",{time:1000000+time}).counters;
  assert.equal(shop(305)[key].reopenedAfter,undefined);
  const observed=shop(306);
  assert.equal(observed[key].reopenedAfter,30);
  assert.equal(observed[other],undefined);
  const {c,g,rows}=planner();
  g.counters=observed;
  const choose=()=>selectRoute(c,"buyer",home,[{key:"continue",plan:"stay"},
    {key,via:"Holtburg",offers:12,retry:true,plan:"go"}]);
  assert.equal(choose(),"stay");
  assert.equal(rows.at(-1).reason,"buyer-reopened");
  c.routeMode="buyer";
  c.memory.pending={};
  assert.equal(choose(),"stay");
  assert.equal(c.memory.routeTrialUntil,undefined);
  delete c.memory.pending;
  assert.equal(choose(),"go");
  assert.equal(choose(),"stay");
  fail(key,410);
  assert.equal(shop(450)[key].reopenedAfter,undefined);
});

import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { routeBusy, routeFeed, routeWorld } from "../rynth/cybernetic/route_feed.mjs";
import { replayRoutes } from "../rynth/cybernetic/route_replay.mjs";
import { journalPages } from "../rynth/cybernetic/knowledge.mjs";

test("a journal reader releases SQLite before yielding and excludes concurrent appends",t=>{
  const root=mkdtempSync(join(tmpdir(),"evidence-page-")),path=join(root,"campaign.sqlite");
  const writer=new DatabaseSync(path),reader=new DatabaseSync(path,{readOnly:true});
  t.after(()=>{reader.close();writer.close();rmSync(root,{recursive:true});});
  writer.exec("PRAGMA busy_timeout=0; CREATE TABLE events(seq INTEGER PRIMARY KEY);"+
    "INSERT INTO events VALUES (1),(512),(513),(1024),(1600)");
  const page=reader.prepare("SELECT seq FROM events WHERE seq>? AND seq<=? ORDER BY seq");
  const seen=[];
  for (const e of journalPages(page,0,1600)) {
    writer.exec("INSERT INTO events DEFAULT VALUES");
    seen.push(e.seq);
  }
  assert.deepEqual(seen,[1,512,513,1024,1600]);
  assert.deepEqual([...journalPages(page,1600,1605)].map(e=>e.seq),[1601,1602,1603,1604,1605]);
});

function journalFixture(t) {
  const root=mkdtempSync(join(tmpdir(),"route-"));
  mkdirSync(join(root,"solo"));
  const events=new DatabaseSync(join(root,"solo","campaign.sqlite"));
  const db=new DatabaseSync(":memory:");
  t.after(()=>{events.close();db.close();rmSync(root,{recursive:true});});
  events.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, data TEXT)");
  db.exec(`CREATE TABLE source(sha256 TEXT); INSERT INTO source VALUES ('one');
    CREATE TABLE dungeon(lb INTEGER,name TEXT); INSERT INTO dungeon VALUES (12,'Cellar');
    CREATE TABLE conflict(wcid INTEGER);
    CREATE TABLE entity(wcid INTEGER,kind TEXT,level INTEGER);
    INSERT INTO entity VALUES (11,'creature',20),(12,'creature',20);
    INSERT INTO conflict VALUES (12)`);
  const add=events.prepare("INSERT INTO events(time,type,data) VALUES(?,?,?)");
  const send=(at,type,data={})=>add.run(1000000+at,type,JSON.stringify({at,...data}));
  send(0,"run",{sources:[{sha256:"one"}],policy:"test",routes:"shadow"});
  send(0,"session");
  send(0,"sample",{...full,pose:field});
  return {db,events,root,send};
}

test("a peer learns an entrance hazard on the next refresh without restarting or sharing its own character",t=>{
  const {db,root,send}=journalFixture(t);
  const f=routeFeed(root,["solo"],{...routeWorld(db),detail:false});
  const journals=f.refresh(0,1000000);
  const self=replay("other").j;
  const risks=(time,localOnly=false)=>routeSnapshot(new Map([...journals,["other",self]]),
    "other",{time:1000000+time,localOnly}).crowds;
  const gate={wcid:22654,lb:23621,name:"Tusker Abode"};
  const arrival={cell:gate.lb*65536+260};
  const result={...gate,crowd:5,entered:true,closeCall:true,indoorMs:599};
  send(1000,"dungeon-gate",gate);
  send(1300,"arrival",arrival);
  send(1300,"arrival",arrival);
  send(18500,"death");
  f.refresh(0,1018500);
  assert.deepEqual(risks(18501),[]);
  send(18500,"dungeon-result",result);
  f.refresh(0,1018500);
  const hazard={...gate,maximum:5,time:1018500};
  assert.deepEqual(risks(18500),[]);
  assert.deepEqual(risks(18501),[hazard]);
  assert.deepEqual(risks(18501,true),[]);
  assert.deepEqual(routeSnapshot(journals,"solo",{time:1018501}).crowds,[]);
  send(20000,"dungeon-gate",gate);
  send(20100,"arrival",arrival);
  send(20110,"session");
  send(21200,"dungeon-result",result);
  send(22000,"dungeon-gate",gate);
  send(22100,"dungeon-refusal",gate);
  send(22110,"arrival",arrival);
  send(24000,"dungeon-result",result);
  f.refresh(0,1024000);
  assert.deepEqual(risks(24001),[hazard]);
  f.refresh(1018501,1024000);
  assert.deepEqual(risks(24001),[]);
});

test("a busy journal clears a decision window and can resume without replaying earlier awards",t=>{
  const {db,root,send,events}=journalFixture(t);
  const f=routeFeed(root,["solo"],{...routeWorld(db),detail:false});
  const award={gain:200,wcid:11,level:25};
  send(1,"controller-build",{policy:"test"});
  send(10,"combat-yield",award);
  const j=f.refresh(0,1000100).get("solo");
  events.exec("BEGIN EXCLUSIVE");
  send(120,"combat-yield",award);
  try {
    assert.throws(()=>f.refresh(0,1000300),routeBusy);
    assert.equal(j.receipts.length,1);
    assert.equal(routeBusy(new Error("bad journal")),false);
  } finally {events.exec("COMMIT");}
  send(200,"route-unavailable",{retry:true});
  f.refresh(0,1000300);
  assert.equal(j.receipts.length,2);
  assert.equal(projectWindow(j,1000002,1000300).mode,"mixed");
  assert.equal(projectWindow(j,1000300,1000400).mode,"shadow");
});

test("a fixed paged prefix releases the writer and refresh never reimports a receipt",t=>{
  const {db,root,send,events}=journalFixture(t);
  const award={gain:200,wcid:11,level:25};
  const f=routeFeed(root,["solo","solo"],{...routeWorld(db),onChoice:()=>send(900,"combat-yield",award)});
  send(5,"journey",{key:"1,1"});
  events.exec("BEGIN");
  for (let at=10;at<800;at++) send(at,"sample",{...full,pose:field});
  events.exec("COMMIT");
  send(850,"combat-yield",{...award,wcid:12});
  const j=f.refresh(0,1001000).get("solo");
  assert.equal(j.receipts.length,1);
  assert.equal(j.receipts[0].matched,false);
  f.refresh(0,1001000);
  f.refresh(0,1001000);
  assert.equal(j.receipts.length,2);
  assert.equal(j.open.near,1);
  assert.equal(j.open.unmatched,1);
});

test("one departure owns its sale, even after loading twice or transferring towns",t=>{
  const {db,root,send}=journalFixture(t);
  const key="shop:12308:2120483097";
  const choice={scope:"buyer",mode:"buyer",actual:key,suggested:key,baseline:"shop:712:1",
    applied:true,options:[{key:"shop:712:1"},{key}]};
  send(100,"route-choice",choice);
  send(700,"route-choice",choice);
  send(700,"decision",{key,kind:"shop",distance:45});
  send(820,"outcome",{key,outcome:"blocked"});
  send(950,"route-choice",{...choice,baseline:"continue",actualVia:"Yaraq",suggestedVia:"Yaraq",
    options:[{key:"continue"},{key,via:"Yaraq"}]});
  send(950,"field-transit-plan",{pawn:key,viaTown:"Yaraq"});
  send(1150,"field-transit-result",{reached:true});
  send(1250,"decision",{key,kind:"shop",distance:228});
  const paid=(at,kind,order={},result={})=>{
    const e={kind,key,sent:true,guid:9,...order};
    send(at,"issue",e);
    send(at+10,"confirmed",{...e,...result});
  };
  paid(1350,"shop");
  paid(1400,"sell",{wcid:42,quoted:200},{received:200});
  send(1410,"outcome",{key,outcome:"success"});
  send(1450,"decision",{key,kind:"shop",distance:1});
  paid(1460,"shop");
  paid(1490,"buy",{wcid:2470,quoted:750,amount:3},{spent:750,added:3});
  send(1500,"outcome",{key,outcome:"success"});
  send(1650,"decision",{key:"leave:1",kind:"leave"});
  paid(1700,"shop");
  paid(1750,"buy",{wcid:2470,quoted:250},{spent:250,added:1});
  const rows=replayRoutes(root,["solo"],db,{start:1000000,end:1002000}).reviews;
  assert.deepEqual(rows.map(r=>r.applied),[false,true,true]);
  assert.equal(rows[0].options[1].observed,undefined);
  assert.equal(rows[1].options[1].observed.reached,false);
  // 410 ms to verified contact, before the sale itself.
  assert.deepEqual(rows[2].options[1].observed,{reached:true,ms:410,sold:1,elixirs:3});
  assert.equal(rows[2].options[0].observed,undefined);
});

test("a scout comparison owns the chosen walk outcome and never claims a hunt",t=>{
  const {db,root,send}=journalFixture(t);
  const choice={scope:"scout",mode:"shadow",actual:base.key,suggested:alt.key,baseline:base.key,
    options:[base,alt]};
  const key="scout::15,13";
  send(100,"route-choice",choice);
  send(100,"decision",{key,kind:"scout",distance:48});
  send(250,"outcome",{key,outcome:"blocked"});
  send(260,"combat-yield",{wcid:11,level:25,gain:400});
  send(300,"route-choice",choice);
  send(300,"decision",{key,kind:"scout",distance:48});
  send(350,"disconnect");
  const run=ms=>replayRoutes(root,["solo"],db,{start:1000000,end:1000000+ms}).reviews;
  assert.equal(run(210)[0].options[0].observed,undefined);
  const [attempt,partial]=run(400);
  assert.deepEqual(attempt.options[0].observed,{walk:"blocked",ms:150});
  assert.equal(attempt.options[1].observed,undefined);
  assert.equal(partial.options[0].observed,undefined);
});

test("a generator survey includes both portal legs without awarding forecast kills",()=>{
  const {j,send}=replay();
  send(100,"field-transit-plan",{viaTown:"Uziz",fieldKey:"91,30",survey:{peer:6.8}});
  send(45000,"field-transit-result",{reached:true});
  send(45000,"journey",{key:"91,30",viaTown:"Uziz"});
  send(130000,"journey-result",{key:"91,30",reason:"no-match"});
  const trips=j.trips.filter(t=>t.route);
  assert.equal(trips.length,1);
  assert.equal(trips[0].route,"field:91,30");
  assert.equal(trips[0].via,"Uziz");
  assert.equal(trips[0].near,0);
  assert.ok(trips[0].ms>=129900);
});

test("replay labels only the chosen connection, after the trip resolves",t=>{
  const {db,root,send}=journalFixture(t);
  const key="dungeon:12";
  const choice={baseline:key,actual:key,suggested:key,baselineVia:"B",actualVia:"B",suggestedVia:"A",
    options:[{key,via:"A"},{key,via:"B"}],scope:"town",mode:"shadow"};
  send(100,"route-choice",choice);
  send(100,"field-transit-plan",{viaTown:"B",dungeon:12});
  send(200,"field-transit-result",{reached:true});
  send(210,"dungeon-plan",{lb:12});
  send(300,"combat-yield",{wcid:11,level:25,gain:15});
  send(400,"dungeon-result",{lb:12,reason:"safe",entered:true,landingHp:100,returnMs:99});
  const run=ms=>replayRoutes(root,["solo"],db,{start:1000000,end:1000000+ms}).reviews[0];
  assert.equal(run(350).options[1].observed,undefined);
  const result=run(450);
  assert.equal(result.disagreement,true);
  assert.equal(result.options[0].observed,undefined);
  assert.equal(result.options[1].observed.near,1);
  assert.equal(result.options[1].observed.ms,400);
});

import { projectWindow, rollout, render } from "../rynth/cybernetic/route_report.mjs";

test("geography and Sankey paths each conserve time across a window cut and an unfinished exit",()=>{
  const {j,sample,send}=replay();
  const plan={lb:22345,gate:field};
  send(200,"dungeon-plan",plan);
  send(800,"dungeon-result",{lb:22345,reason:"blocked",entered:false});
  sample(1000);
  send(1100,"dungeon-plan",plan);
  send(1400,"dungeon-phase",{phase:"inside"});
  sample(1500,floor,{}, {action:"Combat"});
  send(1800,"combat-yield",{wcid:11,gain:600,level:25,pose:floor});
  send(2000,"death");
  sample(2100,field);
  sample(2300,field);
  const windows=[projectWindow(j,1000000,1001000),projectWindow(j,1001000,1002300)];
  assert.deepEqual(windows.map(w=>w.ms),[1000,1300]);
  for(const w of windows) {
    assert.equal(total(w.cells,"ms"),w.ms);
    assert.equal(total(w.flows,"ms"),w.ms);
    assert.equal(total(w.cells,"near"),w.near);
  }
  assert.equal(windows[0].cells.find(c=>c.key===area(field)).failed,1);
  assert.equal(windows[1].cells.find(c=>c.key===area(floor)).deaths,1);
  assert.equal(windows[1].flows.find(f=>f.path[1]==="Fight").path[2],"Death");
  assert.equal(total(windows[1].flows.filter(f=>f.path[2]==="In progress"),"ms"),300);
});

test("trial comparisons need observed, comparable, same-build windows plus a real change and no added risk",()=>{
  const make=(mode,near,overrides={})=>({campaigns:{a:{playedSec:1500,near,death:0,exhaustedSec:0,
    overCapacitySec:0,burdenObservedSec:1400,staminaObservedSec:1450}},routes:{a:{
    mode,level:25,applied:mode==="buyer"?1:0,covered:true,builds:[{build:"abc",mode,epoch:"x"}],...overrides}}});
  const run=(trial,control)=>rollout([make("buyer",5),make("buyer",5),trial,make("shadow",3),
    make("shadow",3),control||make("shadow",3)],"a");
  assert.equal(run(make("buyer",5)).state,"review");
  for (const v of [{level:36},{covered:false},{builds:[{mode:"shadow",build:"def",epoch:"x"}]}])
    assert.equal(run(make("buyer",5),make("shadow",2,v)).state,"collecting");
  for (const k of ["death","exhaustedSec","overCapacitySec"]) {
    const worse=make("buyer",8);
    worse.campaigns.a[k]=1;
    assert.equal(run(worse).state,"hold");
  }
  const rows=Array.from({length:3},()=>[make("shadow",1),make("buyer",4,{applied:0})]).flat();
  assert.equal(rollout(rows,"a").state,"collecting");
  assert.equal(rollout([make("mixed",1,{builds:[{mode:"buyer",build:"abc"}]})],"a").state,"collecting");
});

test("a single productive run and a failed attempt are insufficient support",()=>{
  const g=graph();
  g.trips[alt.key][1].near=0;
  assert.equal(compareRoutes(g,[base,alt],full).index,0);
});

test("the local dashboard embeds data without allowing markup to close its data element",()=>{
  const label="</script><script>test()</script>";
  const html=render({label});
  assert.equal(html.includes(label),false);
  assert.deepEqual(JSON.parse(html.match(/type="application\/json">(.+?)<\/script>/)[1]),{label});
});
