import {
  noteTerrainRoundNormals, stitchTerrainRoundNormals, untrackTerrainRoundLandblock,
  _resetTerrainRoundNormalsForTest, writeTerrainRoundNormals, encodeNormalByte,
} from "../scene3d/terrain_round.js";
import assert from "node:assert/strict";
const vectors = [[-3,2,4],[1,-1,3],[2,3,2],[3,-1,2]].map(v => v.map(r => Math.fround(r/Math.hypot(...v))));
function orders(ids) {
  if(!ids.length)return [[]];
  return ids.flatMap(n => orders(ids.filter(i=>i!==n)).map(t=>[n,...t]));
}
function resident(i, x = 4 + (i & 1), y = 7 + (i >> 1)) {
  const cols = i%2 ? 18 : 36;
  const bytes=new Uint8Array(9*cols*4);
  const normals=new Float32Array(81*3);
  for(let j=0;j<81;j++)normals.set(vectors[i],3*j);
  noteTerrainRoundNormals(x,y,normals,9,1);
  writeTerrainRoundNormals(bytes,cols,normals,9,1);
  for(let k=0;k<bytes.length;k+=4){bytes[k+2]=k%251;bytes[k+3]=(k+19)%241;}
  const a={x,y,i,bytes,cols,dirty:0,needsUpdate:false};
  stitchTerrainRoundNormals(x,y,bytes,cols,a,(bx,by,tex)=>{
    assert.equal(tex,a);assert.equal(x,bx);assert.equal(y,by);a.dirty++;
  });
  return a;
}
function get(t,x,y) {
  const idx=(y*t.cols+9+x)*4;
  assert.equal(t.bytes[idx+2],idx%251);assert.equal(t.bytes[idx+3],(idx+19)%241);
  return [t.bytes[idx],t.bytes[idx+1]].join('/');
}
function expected(ids) {
 const sum=[0,0,0];
 for(const id of ids)vectors[id].forEach((v,k)=>sum[k]+=v);
 const mag=ids.length===1?1:Math.hypot(...sum);
 return sum.slice(0,2).map(v=>encodeNormalByte(v/mag)).join('/');
}
let mismatches=0,failures=0,pairs=0;
const failuresByStep=[0,0,0,0,0,0,0,0];
for(const order of orders([0,1,2,3])) {
  _resetTerrainRoundNormalsForTest();
  const blocks=new Map();
  let step=0;
  function check() {
    const actual=[...blocks.values()].map(t=>get(t,(t.i&1)?0:8,(t.i&2)?0:8));
    if(new Set(actual).size!==1){mismatches++;failuresByStep[step]++;}
    step++;
    const value=expected([...blocks.keys()]);
    for(const v of actual) {pairs++;if(value!==v)failures++;}
  }
  for(const i of order){blocks.set(i,resident(i));check();}
  for(const i of order.slice(0,3)){
    const t=blocks.get(i);
    untrackTerrainRoundLandblock(t.x,t.y,t);blocks.delete(i);check();
  }
}
_resetTerrainRoundNormalsForTest();
const old=resident(0),next=resident(0);
untrackTerrainRoundLandblock(old.x,old.y,old);
resident(1);
const reuse=get(next,8,3)===expected([0,1])&&next.dirty>0&&!old.dirty;
_resetTerrainRoundNormalsForTest();
const x0=resident(0,0,9),x1=resident(1,255,9),y0=resident(2,5,0),y1=resident(3,5,255);
const wrapped=[x0,x1,y0,y1].filter(t=>t.needsUpdate);
_resetTerrainRoundNormalsForTest();
console.log(JSON.stringify({mismatches,failures,pairs,failuresByStep,reuse,wrapped:wrapped.length}));
assert.equal(failures,0);
assert.ok(reuse);
assert.equal(wrapped.length,0);
