import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import guard from "../pi/rynth-budget.js";

function setup(t) {
  const home = mkdtempSync(join(tmpdir(),"rynth-review-"));
  const previous = [process.cwd(), process.env.HOME, process.env.RYNTH_REVIEW_DIR];
  const dir = join(home,"review");
  mkdirSync(dir);
  process.chdir(dir);
  process.env.HOME = home;
  process.env.RYNTH_REVIEW_DIR = dir;
  t.after(()=>{
    process.chdir(previous[0]);
    for (const [i,key] of ["HOME","RYNTH_REVIEW_DIR"].entries()) {
      if (previous[i+1] === undefined) delete process.env[key];
      else process.env[key]=previous[i+1];
    }
    rmSync(home,{recursive:true,force:true});
  });
  const handlers = {};
  guard({on:(name,fn)=>{handlers[name]=fn;}});
  return {home, dir, ...handlers};
}

test("Pi has only the local review files, with no shell or symlink access",t=>{
  const {home,tool_call} = setup(t);
  const call=(toolName,path)=>tool_call({toolName,input:{path}});
  writeFileSync("player.js","source");
  writeFileSync("HANDOFF.md","proposed review");
  writeFileSync(join(home,"private"),"sentinel");
  symlinkSync(join(home,"private"),"player_ranking.js");
  assert.equal(call("read","player.js"), undefined);
  assert.equal(call("write","HANDOFF.md"),undefined);
  for (const [tool,file] of [["write","player.js"],["edit","player_ranking.js"],
    ["read","../private"],["read","auth.json"],["read","~/.openrouter_api_key"],
    ["read","./player.js"],["bash","HANDOFF.md"]]) {
    assert.equal(call(tool,file).block,true);
  }
});

test("Pi denies uncertain prices, unavailable guards and overspending before a request",t=>{
  const {home,before_provider_request} = setup(t);
  const bin = join(home,".local/bin");
  mkdirSync(bin,{recursive:true});
  const model = {id:"test",provider:"openrouter",api:"openai-completions",cost:{input:1,output:2,
    cacheRead:1,cacheWrite:1},contextWindow:8192,maxTokens:4096};
  function pass(overrides={},extra={}) {
    const state = {model:"test",remainingUsd:"0.020",reviewReady:true,reviewCapped:true,...overrides};
    writeFileSync(join(bin,"wb-pi-tick"),"#!/bin/sh\n[ \"$1\" = --budget ] || exit 1\nprintf '%s' '"+
      JSON.stringify(state)+"'\n",{mode:0o700});
    let abort = false;
    const result = before_provider_request({payload:{max_tokens:4096}},
      {model:{...model,...extra},abort(){abort=true;}});
    return {abort, result};
  }
  assert.equal(pass().abort,false);
  assert.equal(pass({reviewCapped:false}).abort,true);
  assert.equal(pass({reviewReady:false}).abort,true);
  assert.equal(pass({remainingUsd:"0"}).abort,true);
  assert.equal(pass({remainingUsd:"bad"}).abort,true);
  assert.equal(pass({remainingUsd:"0.000002"}).abort,true);
  assert.equal(pass({},{cost:null}).abort,true);
  assert.equal(pass({},{provider:"other"}).abort,true);
  const capped=pass({remainingUsd:"0.006"});
  assert.equal(capped.abort,false);
  assert.ok(capped.result.max_tokens>0 && capped.result.max_tokens<4096);
});
