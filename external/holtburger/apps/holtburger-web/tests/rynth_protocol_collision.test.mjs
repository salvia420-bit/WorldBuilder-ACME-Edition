import assert from "node:assert/strict";
import test from "node:test";
import { collisionCell, collisionWindow, entityCollision, physicsReport } from "../rynth/cybernetic/protocol_collision.js";

// The web loader installs browser hooks. This suite runs in its own process.
globalThis.location={search:""};
globalThis.window=globalThis;
const {createLandblockStream}=await import("../app/landblock_stream.js");

function ring(cell) {
  const x=cell>>>24,y=(cell>>>16)&255, blocks=[];
  for (const i of [x-1,x,x+1]) for (const j of [y-1,y,y+1])
    if (Math.min(i,j)>=0 && Math.max(i,j)<=255) blocks.push(i*0x1000000+j*0x10000);
  return blocks;
}

test("a carried cell restores a missing portal frame and never replaces a valid pose",()=>{
  let raw=0,released=0,requests=0;
  const session={getLocalPlayerPose:()=>raw==null?null:{landblockId:raw,free(){released++;}},
    getCurrentCellId:()=>{requests++;return 0x92150102;}};
  assert.equal(collisionCell(session),0x92150102);
  raw=0x41510002;
  assert.equal(collisionCell(session),raw);
  raw=null;
  assert.equal(collisionCell(session),0);
  assert.equal(requests,1);
  raw=0;
  session.getCurrentCellId=()=>{throw Error("session closing");};
  assert.equal(collisionCell(session),0);
  delete session.getCurrentCellId;
  assert.equal(collisionCell(session),0);
  assert.equal(released,4);
});

test("protocol collision stays bounded through turns, distant arrivals and unsigned edges",()=>{
  const tracked=new Set(),clears=[],marks=[];
  const visit=collisionWindow(id=>{clears.push(id);tracked.delete(id);},id=>marks.push(id));
  for (const cell of [0x101,0x01020003,0xffff0134,0xfefe0011,0x40000101,0x8000ffff,0xFFFF0100,
    ...Array.from({length:512},(_,i)=>(0x88000005+(i%31)*0x10000)>>>0)]) {
    const current=ring(cell),start=clears.length;
    visit(cell);
    for (const old of clears.slice(start)) assert.ok(!current.includes(old));
    current.forEach(id=>tracked.add(id));
    assert.ok(tracked.size<=25);
    visit(cell);
    visit(0);
    assert.ok(tracked.size<=25);
  }
  assert.ok(clears.length>500 && clears.includes(0) && clears.includes(0xffff0000));
  assert.deepEqual(clears,marks);
});

test("protocol cleanup never invalidates just one cache on an older client",()=>{
  let attempts=0,marks=0;
  const queue=()=>{attempts++;throw Error("unavailable");}, clear=()=>marks++;
  for (const args of [[queue,null],[null,clear],[queue,clear]]) {
    const visit=collisionWindow(...args);
    for (let i=1;i<6;i++) visit(i*0x10000000+0x10001);
    assert.equal(marks,0);
    assert.equal(attempts>0,args.every(Boolean));
  }
});

function fixture(t,hold) {
  t.mock.method(globalThis,"setInterval",()=>0);
  t.mock.method(console,"log",()=>{});
  delete globalThis.__hbInteriorBuildShare;
  const records={building:[],static:[],scenery:[],cell:[],cleared:[],released:[]};
  const first=0x93110000;
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const stage=kind=>async id=>{
    records[kind].push(id);
    if (id===first && hold===kind && records[kind].filter(k=>k===id).length===1) await gate;
    return kind==="cell"?[{free:()=>records.released.push(id)}]:1;
  };
  const stream=createLandblockStream({
    fetch_landblock_heightmaps:async()=>[], populateBuildingAabbsForLandblock:stage("building"),
    populateStaticsAabbsForLandblock:stage("static"), fetchEnvCellsInLandblock:stage("cell"),
    __hbWasmNs:{populateSceneryCollidersForLandblock:stage("scenery")},
    METERS_PER_LANDBLOCK:192,entityMap:new Map(),__UNIFIED_DISPATCH:true
  });
  const retain=collisionWindow(id=>records.cleared.push(id),window.__onLandblockEvicted);
  const step=cell=>{
    retain(cell);
    return Promise.all([stream.ensureCellContainersForLandblock(cell),stream.ensureBuildingAabbsAroundLandblock(cell)]);
  };
  return {first,release,step,count:kind=>records[kind].filter(id=>id===first).length};
}

for (const hold of ["none","cell","building"]) {
  const timing=hold==="none"?"after a complete load":"during a delayed "+hold+" load";
  test("a protocol revisit repopulates the web stream once "+timing,async t=>{
    const {first,release,step,count}=fixture(t,hold);
    const older=step(first+3);
    if (hold==="none") {await older;await step(first+6);}
    else await new Promise(resolve=>setImmediate(resolve));
    assert.equal(count("building"),1);
    assert.equal(count("cell"),1);
    for (const next of [0x86110101,0x76120001,0x51170001]) await step(next);
    assert.equal(count("cleared"),1);
    await step(first+0x105);
    release();
    await older;
    await step(first+1);
    for (const k of ["cell","released","building"]) assert.equal(count(k),2,k);
    for (const k of ["static","scenery"]) assert.equal(count(k),hold==="building"?1:2,k);
  });
}

function visibleShape(guid,model=guid) {
  return {kind:1,guid,modelId:0x02000000+model,landblockId:0x20180001,
    physicsTranslucency:0,x:21,y:31,z:2};
}

test("only visible positioned spawns request setups and no borrowed update survives the tick",async()=>{
  const got=[],h={},q=entityCollision(h,m=>{got.push(m);return true;});
  const spawn=visibleShape(1);
  for (const patch of [{kind:0},{kind:3},{kind:4},{guid:0},{guid:NaN},{landblockId:0},
    {landblockId:0x10110000},{modelId:0x01000001},{physicsTranslucency:1},
    {physicsTranslucency:NaN},{physicsTranslucency:-1},{x:NaN},{z:Infinity}])
    q.observe({...spawn,...patch});
  await q.pump(0);
  assert.deepEqual(got,[]);
  assert.equal(physicsReport(h),undefined);
  const update=Proxy.revocable(spawn,{});
  q.observe(update.proxy);
  update.revoke();
  await q.pump(250);
  assert.deepEqual(got,[spawn.modelId]);
  assert.equal(physicsReport({}),undefined);
  assert.deepEqual(physicsReport(h),{loaded:1,failed:0});
  assert.equal(physicsReport(h),undefined);
  const old=entityCollision({},undefined);
  old.observe(spawn);
  await old.pump(500);
});

test("loading is serial, coalesces visible duplicates and preserves a newer model across a late result",async()=>{
  let finish;
  const got=[],h={},q=entityCollision(h,m=>{
    got.push(m);
    return got.length===1?new Promise(r=>{finish=r;}):true;
  });
  const a=visibleShape(1),b=visibleShape(2),c=visibleShape(3);
  q.observe(a);
  q.observe(b);
  q.observe({kind:2,guid:b.guid});
  q.observe(visibleShape(4));
  q.observe({...visibleShape(4),physicsTranslucency:1});
  q.observe(visibleShape(5,a.guid));
  q.observe({kind:2,guid:a.guid});
  const wait=q.pump(0);
  q.observe(visibleShape(5,c.guid));
  q.observe(visibleShape(6,a.guid));
  assert.equal(q.pump(200),undefined);
  assert.deepEqual(got,[a.modelId]);
  finish(true);
  await wait;
  q.observe(a);
  await q.pump(250);
  q.observe(b);
  assert.equal(q.pump(300),undefined);
  await q.pump(375);
  await q.pump(600);
  assert.deepEqual(got,[a.modelId,c.modelId,b.modelId]);
  assert.deepEqual(physicsReport(h),{loaded:3,failed:0});
});

test("missing setup keeps fallback and retries once while present without starving later work",async()=>{
  const got=[],h={},q=entityCollision(h,m=>{
    got.push(m);
    if (got.length===1) throw Error("late");
    if (got.length===3) return Promise.reject(Error("offline"));
    return got.length===2;
  });
  const a=visibleShape(1),b=visibleShape(2);
  q.observe(a); q.observe(b);
  await q.pump(0);
  await q.pump(130);
  await q.pump(500);
  assert.deepEqual(got,[a.modelId,b.modelId]);
  await q.pump(30000);
  await q.pump(61000);
  assert.deepEqual(got,[a.modelId,b.modelId,a.modelId]);
  q.observe(a);
  await q.pump(62000);
  q.observe({kind:2,guid:1});
  await q.pump(93000);
  assert.deepEqual(physicsReport(h),{loaded:1,failed:3});
});

test("spawn bursts bound outstanding work and the cache resets on reconnect",async()=>{
  const got=[],load=m=>{got.push(m);return true;};
  const q=entityCollision({},load);
  for (let i=1;i<=200;i++) q.observe(visibleShape(i));
  for (let i=1;i<=201;i++) await q.pump(i*150);
  assert.equal(got.length,128);
  assert.equal(got[0],visibleShape(73).modelId);
  for (let i=201;i<=585;i++) {
    q.observe(visibleShape(i));
    await q.pump(1000+i*150);
  }
  q.observe(visibleShape(73));
  q.observe(visibleShape(585));
  await q.pump(90000);
  await q.pump(91000);
  assert.equal(got.length,514);
  assert.equal(got.at(-1),visibleShape(73).modelId);
  const fresh=entityCollision({},load);
  fresh.observe(visibleShape(585));
  await fresh.pump(0);
  assert.equal(got.length,515);
});
