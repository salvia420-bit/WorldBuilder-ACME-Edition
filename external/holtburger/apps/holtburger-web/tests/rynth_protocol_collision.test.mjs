import assert from "node:assert/strict";
import test from "node:test";
import { collisionCell, collisionWindow } from "../rynth/cybernetic/protocol_collision.js";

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
