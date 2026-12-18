import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {RynthVitals,VITAL_LADDERS} from "../rynth/vitals.js";
import {freshMemory} from "../rynth/cybernetic/memory.js";
import {confirmed,transactions} from "../rynth/cybernetic/actions.js";
import {itemSheet} from "../rynth/cybernetic/item_magic.js";
import {basicFormula,formulaStocked,lifeMagicGuide,lifeStock,lifeSheet,lifeTraining,lifeRank,
  lifeNeeds,lifeInventory,revitalize,lifeRecovery} from "../rynth/cybernetic/life_magic.js";

const read=p=>JSON.parse(readFileSync(new URL("../"+p,import.meta.url)));
const dat={spells:read("data/spells-catalog.json").spells,components:read("data/spell-components.json").components,
  attrs:read("data/spell-table-attrs.json").attrs,ladders:read("rynth/spell_ladders.json"),
  skills:read("data/skill-table.json").skills,xp:read("data/xp-tables-full.json")};
const claims=[
  ["skill","Life Magic","train_cost","12 skill credits"],
  ["skill","Life Magic","formula","(Focus + Self) / 4"],
  ["skill","Mana Conversion","trained_cost","6"],
  ["skill","Mana Conversion","training_cost","6 skill credits"],
  ["skill","Mana Conversion","formula","(Focus + Self) / 6"],
  ["skill","Mana Conversion","effect","can reduce a spell's mana cost"],
  ["item","Foci of Verdancy","school","Life Magic, the School of the Heart"],
].map(([kind,name,property,value],k)=>({kind,name,property,value,refs:["acc-"+k]}));
const guide=lifeMagicGuide(claims,dat);
const stock=(wcid,n=1)=>{
  const r=lifeStock.find(r=>r.wcid===wcid) || Object.values(dat.components).find(p=>p.wcid===wcid);
  return {wcid,name:r.name,itemType:r.type===1 ? 4096:r.type,guid:70000+wcid,stackSize:n,containerId:0};
};
const ordinary=formula=>formula.map(({wcid,name,type})=>({wcid,guid:70000+wcid,name,itemType:type,stackSize:1}));
const pose={objCellId:0x12340001,x:5,y:10,z:0};
const room={main:{free:12}};

test("join the skill table, cited ACC costs, spell catalog and Rynth ladder",()=>{
  assert.deepEqual([guide.skill,guide.cost,guide.conversion.skill,guide.conversion.cost],[33,12,16,6]);
  assert.deepEqual(guide.spells.map(r=>r.id),VITAL_LADDERS.revitalize);
  assert.deepEqual(guide.spells.map(p=>p.power),[1,50,100,150,200,250,300,400]);
  assert.deepEqual(guide.spells.map(p=>p.mana),[15,30,40,50,60,70,70,80]);
  assert.deepEqual(guide.spells.map(p=>p.scarab.wcid),[691,689,686,688,687,690,8897,37155]);
  assert.deepEqual(guide.spells.map(p=>p.tapers),[1,2,3,3,4,4,4,4]);
  assert.deepEqual(guide.formula.map(r=>r.wcid),[691,774,783,755,751]);
  assert.equal(guide.costs.trainedSkills.slice(0,25).reduce((n,v)=>n+v,0),9625);
  assert.equal(guide.costs.trainedSkills.slice(0,35).reduce((n,v)=>n+v,0),20130);
  assert.equal(guide.costs.trainedSkills.reduce((n,v)=>n+v,0),320252);
  assert.equal(guide.costs.specializedSkills.reduce((n,v)=>n+v,0),128101);
  const short={...dat.xp,trainedSkills:dat.xp.trainedSkills.slice(0,36)};
  assert.equal(lifeMagicGuide(claims,{...dat,xp:short}),undefined);
  assert.equal(new Set(guide.refs).size,7);
  for (const i of [0,2,3])
    assert.equal(lifeMagicGuide([...claims,{...claims[i],value:"8"}],dat),undefined);
  for (const i of [0,1,4,5,6])
    assert.equal(lifeMagicGuide(claims.map((p,k)=>k===i ? {...p,refs:[]}:p),dat),undefined);
  const spells={1177:{...dat.spells[1177],mana:1}};
  const skills=dat.skills.map(p=>p.skillIdInt===16 ? {...p,trainedCost:12}:p);
  for (const delta of [{spells},{skills},{attrs:{}},{xp:{}},{ladders:{1177:[81,1,9,50]}},
      {components:{...dat.components,61:{...dat.components[61],wcid:750}}}])
    assert.equal(lifeMagicGuide(claims,{...dat,...delta}),undefined);
});

test("traditional components are exact and require no account-specific taper",()=>{
  for (const [id,liquid] of [[35,759],[1599,762],[1587,764],[49,761]]) {
    const formula=basicFormula(dat,id);
    assert.deepEqual(formula.map(r=>r.wcid),[691,774,792,liquid,750]);
    assert.ok(formulaStocked(ordinary(formula),formula));
    for (const field of [{stackSize:0},{name:"Cinnabar"},{itemType:8192},{wcid:755}]) {
      const items=ordinary(formula);
      Object.assign(items[3],field);
      assert.equal(formulaStocked(items,formula),false);
    }
  }
  assert.equal(basicFormula(dat,1178),undefined);
  for (const changed of [{school:"WarMagic"},{formulaVersion:2},{formula:[1,7,26,63,61]}])
    assert.equal(basicFormula({...dat,attrs:{1177:{...dat.attrs[1177],...changed}}},1177),undefined);
  assert.equal(formulaStocked([],[]),false);
  assert.equal(formulaStocked([],undefined),false);
  assert.equal(formulaStocked(ordinary(guide.formula),Array(5).fill(guide.formula[0])),false);
});

function fixture() {
  const m=freshMemory(1), events=[], casts=[], modes=[], training=[], handlers=[];
  m.quests.earlyExit=true;
  m.elapsed=100000;
  const itemSpell={id:35,tier:1,mana:10,power:1,formula:basicFormula(dat,35)};
  const itemMagic={skill:32,cost:8,travel:{},auras:[{category:154,family:"Blood Drinker",spells:[itemSpell]}]};
  const wand={guid:77,wcid:2472,itemType:32768,validLocations:0x1000000,equipMask:0};
  const items=[wand],book=[];
  const skill=(training=1,n=0)=>({training,current:n,base:n,ranks:0,nextCost:58});
  const skills={16:skill(),32:skill(2,37),33:skill()};
  const vitals={1:{current:95,max:100},3:{current:12,max:100},5:{current:21,max:21,ranks:10,nextCost:110}};
  const host={credits:13,nearbyRangeM:60,snap:{combatMode:1,busy:0,castBusy:0,pose},owner:null,
    s:{playerKnownSpells:()=>book,playerStats:()=>({
      vitals:Object.entries(vitals).flatMap(([id,v])=>[+id,v.current,0,v.max])})},
    IsPlayerReady:()=>true,GetPlayerId:()=>123,TryGetPlayerInventory:()=>items,
    TryGetSkillCredits:()=>host.credits,TryGetKnownSpells:()=>book,TryGetBurden:()=>90,
    TrainSkill:(id,cost)=>{training.push([id,cost]);return true;},releaseItemAction(){},
    TryGetSpellRecord:id=>({id,name:dat.spells[id].name,school:2,category:81,metaSpellType:3,
      power:dat.ladders[id][3],isSelfTargeted:true,isBeneficial:true}),
    GetBusyState:()=>host.snap.busy,GetCastBusyState:()=>host.snap.castBusy,
    GetCurrentCombatMode:()=>host.snap.combatMode,ChangeCombatMode:mode=>modes.push(mode),
    tryClaimCast:owner=>{if (host.owner) return false;host.owner=owner;return true;},
    castOwner:()=>host.owner,onEvent:fn=>handlers.push(fn),CastSpell:(me,id)=>casts.push([me,id])};
  const vt=new RynthVitals(host,{log:()=>{}});
  const c={memory:m,variant:"adaptive",now:m.elapsed,emit:(k,e)=>events.push([k,e]),
    bot:{host,combat:{underAttack:()=>false},vitals:vt},research:{lifeMagic:guide,itemMagic},
    stats:{level:22,unspentXp:120,skills,vitals}};
  const refresh=()=>{c.magic=itemSheet(c,items);return c.life=lifeSheet(c,items);};
  const event=(kind,u32,text)=>handlers.forEach(fn=>fn({kind,u32,text}));
  const pick=(live=[])=>revitalize(c,items,pose,live);
  function prepare() {
    m.staminaDemand={n:2,at:c.now,level:22};
    m.auraAt=c.now-2000;
    skills[16]=skill(2,25);
    items.push(...ordinary(guide.formula));
    refresh();
  }
  function learn() {
    prepare();
    skills[33]=skill(2,35);
    book.push(1177);
    refresh();
  }
  refresh();
  return {c,m,items,book,skills,vitals,training,host,events,refresh,prepare,learn,vt,event,
    pick,wand,casts,modes,itemSpell};
}

test("trained Item and an executable formula unlock Conversion before a focus, scroll or Life purchases",()=>{
  const {c,m,items,skills,host,book,itemSpell,refresh}=fixture();
  for (const balance of [7,9,10,13]) {
    host.credits=balance;
    assert.equal(refresh().plan,"conversion");
    const order=lifeTraining(c);
    assert.deepEqual([order.id,order.cost,order.beforeCredits,order.key],[16,6,balance,"train:16"]);
  }
  m.staminaDemand={at:c.now,n:5,level:22};
  m.auraAt=c.now-5;
  items.push(stock(1785),...ordinary(guide.formula),{wcid:15269,containerId:0});
  book.push(35);
  skills[32].current=55;
  host.credits=18;
  assert.equal(lifeTraining(c,refresh()).id,16);
  assert.deepEqual(lifeNeeds(c,items,room),[]);
  items.pop();
  itemSpell.formula=undefined;
  assert.equal(lifeTraining(c,refresh()),undefined);
  itemSpell.formula=basicFormula(dat,35);
  skills[32].training=1;
  assert.equal(lifeTraining(c,refresh()),undefined);
  skills[32].training=2;
  items.shift();
  assert.equal(lifeTraining(c,refresh()),undefined);
});

test("only live, sufficient credits can be spent, and a skill change plus exact debit confirm training",()=>{
  const {c,m,items,skills,host,training,refresh,events}=fixture();
  const tx=transactions(c);
  for (const credits of [undefined,null,0,5,6.5]) {
    host.credits=credits;
    assert.equal(lifeTraining(c,refresh()),undefined);
  }
  host.credits=13;
  const order=lifeTraining(c,refresh());
  host.credits=12;
  assert.equal(lifeTraining(c),undefined);
  assert.equal(tx.issue(order),false);
  host.credits=13;
  assert.equal(tx.issue(order),true);
  assert.equal(tx.issue(order),false);
  assert.deepEqual(training,[[16,6]]);
  assert.equal(lifeTraining(c),undefined);
  skills[16].training=2;
  assert.equal(confirmed(order,{stats:c.stats,host}),false);
  host.credits=7;
  tx.reconcile(pose,items);
  assert.equal(m.pending,null);
  assert.equal(events.at(-1)[0],"skill-trained");
  assert.equal(lifeTraining(c,refresh()),undefined);
});

test("training defers during combat, another activity, or an unconfirmed prior attempt",()=>{
  const {c,m,host}=fixture();
  for (const [obj,key,value] of [[m,"assignment",{}],[m,"pending",{}],[m,"recoveringSince",0],[m,"fatigue",{}],
      [m,"withdrawing",true],[m,"danger",{until:c.now+100}],[m.quests,"earlyExit",false],
      [m.cooldown,"train:16",c.now+1],[c,"variant","baseline"],[c.bot.combat,"locked",2],
      [c.bot.combat,"underAttack",()=>true],[c.stats,"level",9],[host,"TrainSkill",undefined]]) {
    const old=obj[key];obj[key]=value;
    assert.equal(lifeTraining(c),undefined,key);
    obj[key]=old;
  }
});

test("rank Conversion toward ACE's minimum modified power without chasing penalties or spending speculative XP",()=>{
  const {c,m,skills,refresh}=fixture();
  assert.equal(lifeRank(c),undefined);
  const mc=skills[16];
  Object.assign(mc,{training:2,base:7,current:7});
  refresh();
  assert.deepEqual(lifeRank(c),{group:"skills",key:"skills:16",id:16,cost:58,before:0});
  for (const [obj,key,value] of [[mc,"base",25],[mc,"current",25],[mc,"nextCost",0],[mc,"nextCost",121],
      [mc,"nextCost",1.5],[mc,"nextCost",59],[mc,"ranks",25],[m.cooldown,"skills:16",c.now+1],[m,"creditAfter",c.now+1],
      [c,"health",{pressure:.7}],[c,"health",{deficit:3}],[c,"health",{vitae:{multiplier:.95}}]]) {
    const old=obj[key];obj[key]=value;
    assert.equal(lifeRank(c),undefined,key);
    obj[key]=old;
  }
});

test("an established caster prepares Conversion for travel without chasing a debuff",()=>{
  const {c,m,skills,items,vitals,book,refresh}=fixture();
  Object.assign(skills[16],{training:2,base:25,current:27});
  Object.assign(skills[32],{base:106,current:106});
  c.research.itemMagic.travel={recall:1635};
  items.push({wcid:15269},{wcid:20631,stackSize:6});
  c.kitUses=8;
  vitals[5].max=50;
  c.health={pressure:0,deficit:0};
  refresh();
  assert.equal(lifeRank(c),undefined);
  m.auraAt=c.now;
  assert.equal(lifeRank(c).key,"skills:16");
  skills[16].base=50;
  assert.equal(lifeRank(c),undefined);
  book.push(1635);
  Object.assign(skills[32],{base:136,current:136});
  refresh();
  assert.equal(lifeRank(c).id,16);
  c.health.load={percent:101};
  assert.equal(lifeRank(c),undefined);
  c.health.load.percent=95;
  skills[16].current=80;
  assert.equal(lifeRank(c),undefined);
});

test("a trained recall caster can pay the live price past rank 35 without exceeding the DAT ceiling",()=>{
  const {c,m,skills,items,vitals,book,refresh}=fixture();
  const mc=skills[16];
  Object.assign(mc,{training:2,base:60,current:65,ranks:35,nextCost:89});
  Object.assign(skills[32],{base:133,current:138});
  c.research.itemMagic.travel={recall:1635};
  items.push({wcid:15269},{wcid:20631,stackSize:16});
  c.kitUses=137;
  vitals[5].max=112;
  c.health={pressure:.1,deficit:2,load:{percent:90}};
  m.auraAt=c.now;
  c.stats.unspentXp=1500;
  refresh();
  assert.equal(lifeRank(c),undefined);
  book.push(1635);
  refresh();
  assert.deepEqual(lifeRank(c),{group:"skills",key:"skills:16",id:16,before:35,cost:89});
  mc.nextCost=1379;
  assert.equal(lifeRank(c),undefined);
  mc.nextCost=1378;
  assert.equal(lifeRank(c).cost,1378);
  Object.assign(mc,{current:66,base:61,ranks:36,nextCost:1450});
  c.stats.unspentXp=1449;
  assert.equal(lifeRank(c),undefined);
  c.stats.unspentXp++;
  assert.equal(lifeRank(c).before,36);
  mc.base=80;
  assert.equal(lifeRank(c),undefined);
});

test("Life spending needs a confirmed aura, repeated fatigue, a learned or held scroll and all five components",()=>{
  const {c,m,host,items,skills,vitals,refresh,prepare}=fixture();
  prepare();
  assert.equal(lifeTraining(c),undefined);
  items.push(stock(1785));
  assert.equal(lifeTraining(c,refresh()).id,33);
  for (const [obj,key,value] of [[m,"auraAt",null],[m,"auraAt",c.now+1],[m.staminaDemand,"n",1],
      [m.staminaDemand,"at",c.now+1],[m.staminaDemand,"at",c.now-3600001],[m.staminaDemand,"level",23],
      [skills[16],"training",0],[host,"credits",11],[vitals[5],"max",14],[items[2],"stackSize",0],
      [items.at(-1),"name","Scroll of Revitalize Other"],[items.at(-1),"itemType",128]]) {
    const old=obj[key];obj[key]=value;
    assert.equal(lifeTraining(c,refresh()),undefined,key);
    obj[key]=old;
  }
  host.credits=12;
  const order=lifeTraining(c,refresh());
  assert.deepEqual([order.id,order.key,order.cost],[33,"train:33",12]);
  assert.equal(lifeInventory(c,items),undefined);
  host.credits=0;
  skills[33].training=2;
  refresh();
  assert.equal(lifeTraining(c),undefined);
  assert.deepEqual(lifeInventory(c,items),{kind:"study",item:71785,key:"study:1177",
    wcid:1785,spell:1177,name:"Scroll of Revitalize Self"});
  m.cooldown["study:1177"]=c.now+100;
  assert.equal(lifeInventory(c,items),undefined);
});

test("a real book controls study, XP priorities and the tier I target of 35",()=>{
  const {c,m,items,skills,vitals,host,refresh,book,learn}=fixture();
  learn();
  items.push(stock(1785));
  refresh();
  assert.equal(lifeInventory(c,items),undefined);
  assert.equal(lifeRank(c),undefined);
  skills[33].base=skills[33].current=34;
  refresh();
  assert.equal(lifeRank(c).id,33);
  assert.equal(c.life.tier,0);
  vitals[5].max=14;
  assert.equal(lifeRank(c).key,"vitals:5");
  m.cooldown["vitals:5"]=c.now+1;
  assert.equal(lifeRank(c).key,"skills:33");
  items.pop();
  book.pop();
  refresh();
  assert.equal(lifeRank(c),undefined);
  host.TryGetKnownSpells=()=>null;
  assert.equal(refresh(),undefined);
});

test("shopping distinguishes an owned Verdancy focus from Artifice and preserves pack room",()=>{
  const {c,m,items,host,skills,refresh,prepare}=fixture();
  prepare();
  items.splice(1);
  const wanted=()=>{refresh();return lifeNeeds(c,items,room).map(p=>p.wcid);};
  assert.deepEqual(wanted(),[1785,691,774,783,755,751]);
  items.push({wcid:15269});
  assert.deepEqual(wanted(),[1785,691,774,783,755,751]);
  assert.deepEqual(lifeNeeds(c,items,{main:{free:3}}).map(r=>r.wcid),[1785]);
  items.push(stock(15270));
  assert.deepEqual(wanted(),[1785,691,20631]);
  items.push(stock(691,2),stock(20631,2),stock(1785));
  assert.deepEqual(wanted(),[]);
  assert.equal(lifeTraining(c).id,33);
  items.pop();
  host.credits=11;
  assert.deepEqual(wanted(),[]);
  skills[33].training=2;
  assert.deepEqual(wanted(),[1785]);
  host.TryGetBurden=()=>140;
  assert.deepEqual(wanted(),[]);
  host.TryGetBurden=()=>75;
  m.auraAt=undefined;
  assert.deepEqual(wanted(),[]);
});

test("cast the best fully funded known tier, respecting the current Life skill and active recall reserve",()=>{
  const {c,m,host,items,skills,vitals,book,pick,learn}=fixture();
  learn();
  assert.equal(pick().id,1177);
  skills[33].current=34;
  assert.equal(pick(),undefined);
  skills[33].current=85;
  book.push(1178);
  vitals[5].max=vitals[5].current=100;
  assert.equal(pick().id,1177); // tier II's traditional taper is not known
  items.push(stock(15270),stock(689,2));
  assert.equal(pick(),undefined); // owning the focus forces the foci formula
  items.push(stock(20631,2));
  assert.equal(pick().id,1178);
  vitals[5].current=29;
  assert.equal(pick().id,1177);
  vitals[5].current=14;
  assert.equal(pick(),undefined);
  m.magicLink={at:c.now};
  c.magic.recall=true;
  vitals[5].current=100;
  assert.equal(pick(),undefined);
  items.at(-1).stackSize=5;
  vitals[5].current=64;
  assert.equal(pick(),undefined);
  vitals[5].current=65;
  assert.equal(pick().id,1177);
  vitals[5].current=80;
  assert.equal(pick().id,1178);
  book.push(1179);
  skills[33].current=135;
  vitals[5].current=100;
  items.at(-1).stackSize=6;
  items.push(stock(686));
  assert.equal(pick().id,1178);
  items.at(-1).stackSize=2;
  assert.equal(pick().id,1179);
  const record=host.TryGetSpellRecord;
  host.TryGetSpellRecord=id=>({...record(id),isSelfTargeted:false});
  assert.equal(pick(),undefined);
});

test("Revitalize starts only at a clear, safe, supplied outdoor stop with a valid self spell",()=>{
  const {c,m,host,items,skills,vitals,pick,book,learn}=fixture();
  learn();
  assert.ok(pick());
  m.fatigue={start:c.now};
  assert.ok(pick());
  for (const [obj,key,value] of [[host,"GetPlayerId",()=>0],[host,"IsPlayerReady",()=>false],
      [host,"IsPortalSpaceActive",()=>true],[host,"nearbyRangeM",40],[c.bot.combat,"locked",1],
      [c.bot.combat,"underAttack",()=>true],[m,"pending",{}],[m,"assignment",{}],[c,"goal",{kind:"shop"}],
      [m,"withdrawing",true],[m,"danger",{until:c.now+1}],[m,"recoveringSince",0],
      [c,"supplyAfter",c.now+100],[c.bot.vitals,"enabled",false],[skills[33],"training",1],
      [skills[16],"training",1],[m,"auraAt",null],
      [vitals[1],"current",65],[vitals[3],"current",41],[vitals[3],"current",-1],
      [items[2],"stackSize",0],[items[0],"validLocations",0],[book,0,1183]]) {
    const old=obj[key];obj[key]=value;
    assert.equal(pick(),undefined,key);
    obj[key]=old;
  }
  for (const delta of [{school:3},{power:50},{id:1183},{category:2},{isBeneficial:false},
      {isSelfTargeted:false},{name:"Revitalize Other I"},{metaSpellType:4}]) {
    const original=host.TryGetSpellRecord;
    host.TryGetSpellRecord=id=>({...original(id),...delta});
    assert.equal(pick(),undefined);
    host.TryGetSpellRecord=original;
  }
  assert.equal(pick([{...pose,x:20,kind:"creature"}]),undefined);
  assert.equal(pick([{kind:"creature"}]),undefined);
  assert.equal(revitalize(c,items,{...pose,objCellId:0x12340100},[]),undefined);
  assert.equal(revitalize(c,items,pose,null),undefined);
  assert.ok(pick([{...pose,kind:"vendor"}]));
});

function casting() {
  const f=fixture();
  f.learn();
  const recovery=lifeRecovery(f.c);
  const begin=()=>{
    assert.equal(recovery.start(f.pick(),pose),true);
    f.wand.equipMask=0x1000000;
    f.host.snap.combatMode=8;
  };
  const tick=()=>recovery.tick(pose,[],f.items);
  const observe=(live=[])=>recovery.observe(pose,live,f.items);
  const result=()=>f.events.filter(([k])=>k==="revitalize-result").at(-1)?.[1];
  return {...f,recovery,begin,tick,observe,result};
}

test("use RynthVitals once, leave other axes alone, and require a matching ACE receipt plus observed recovery",()=>{
  const {c,m,host,vt,casts,events,modes,recovery,pick,tick,observe,result,vitals,event,wand}=casting();
  const thresholds=vt.cfg;
  assert.equal(vt.step(false),false);
  assert.equal(recovery.start(pick(),pose),true);
  assert.equal(recovery.start(pick(),pose),false);
  m.pending={kind:"equip"};
  observe();
  assert.equal(recovery.busy,true);
  m.pending=null;
  wand.equipMask=0x1000000;
  assert.equal(tick(),true);
  assert.deepEqual(modes,[8]);
  assert.equal(vt.cfg,thresholds);
  assert.deepEqual(casts,[]);
  host.snap.combatMode=8;
  assert.equal(vt.step(false),false);
  assert.equal(tick(),true);
  assert.deepEqual(casts,[[123,1177]]);
  assert.equal(vt.cfg,thresholds);
  assert.equal(vt.actions,1);
  assert.equal(vt.step(false),false);
  assert.ok(m.cooldown.revitalize>c.now);
  assert.equal(tick(),true);
  assert.deepEqual(casts,[[123,1177]]);
  vitals[3].current+=18;
  vitals[5].current-=8;
  observe();
  assert.equal(result(),undefined);
  const gain="You cast Revitalize Self I and restore 18 points of your stamina.";
  event(2,1,gain);
  event(2,7,gain.replace("Self I","Self II"));
  event(2,7,gain.replace("stamina","health"));
  event(2,7,gain.replace("18","50"));
  host.owner="buff";
  event(2,7,gain);
  observe();
  assert.equal(result(),undefined);
  host.owner="vitals";
  event(2,7,gain);
  observe();
  assert.equal(recovery.busy,false);
  assert.equal(result().ok,true);
  assert.equal(result().gain,18);
  assert.equal(result().remaining,13);
  assert.equal(m.revitalizedAt,c.now);
  assert.deepEqual(events.map(([k])=>k),["revitalize-plan","revitalize-cast","revitalize-result"]);
  assert.equal(pick(),undefined);
  assert.equal(vt.spellOverrides.revitalize,0);
  recovery.dispose();
  assert.equal(vt.spellOverrides.revitalize,undefined);
});

test("a refusal, no response or uncertain gain releases the equipment and parks retries",()=>{
  for (const [code,reason] of [[0x400,"components"],[0x401,"mana"],[0x402,"fizzle"],[0x3fc,"unknown-spell"],[0,"timeout"]]) {
    const {c,m,casts,recovery,begin,tick,observe,event,result}=casting();
    begin();
    assert.ok(tick());
    if (code) event(13,code);
    else {
      event(2,7,"You cast Revitalize Self I and restore 20 points of your stamina.");
      observe();
      assert.equal(result(),undefined);
      c.now+=12001;
    }
    observe();
    assert.equal(recovery.busy,false);
    assert.equal(result().reason,reason);
    assert.equal(result().ok,false);
    assert.equal(m.revitalizedAt,undefined);
    assert.ok(m.cooldown.revitalize>c.now);
    assert.ok(m.cooldown["spell:1177"]>c.now);
    assert.equal(tick(),false);
    assert.deepEqual(casts,[[123,1177]]);
  }
});

test("retreat, movement, component loss or a stalled mode change cancel without a cast",()=>{
  for (const cause of ["retreat","movement","lost-part","lost-wand","threat","busy","session"]) {
    const {c,m,items,casts,recovery,host,wand,begin,tick,observe,result}=casting();
    begin();
    if (cause==="retreat") m.withdrawing=true;
    if (cause==="movement") recovery.observe({...pose,x:pose.x+4},[],items);
    if (cause==="lost-part") items.pop();
    if (cause==="lost-wand") wand.equipMask=0;
    if (cause==="threat") observe([{...pose,x:12,kind:"creature"}]);
    if (cause==="busy") {
      host.snap.combatMode=1;
      tick();
      c.now+=24001;
    }
    if (cause==="session") recovery.stop("session");
    assert.equal(tick(),false,cause);
    assert.equal(recovery.busy,false);
    assert.equal(result().sent,false);
    assert.equal(result().ok,false);
    assert.ok(m.cooldown.revitalize>c.now);
    assert.deepEqual(casts,[]);
  }
});

test("failed preconditions never compete with a different cast owner or restore a stale request",()=>{
  const {c,vt,host,casts,begin,recovery,tick,result}=casting();
  host.owner="recall";
  begin();
  assert.ok(tick());
  assert.deepEqual(casts,[]);
  c.now+=24001;
  assert.equal(tick(),false);
  assert.equal(result().reason,"timeout");
  recovery.dispose();
  vt.spellOverrides.revitalize=1178;
  const next=lifeRecovery(c);
  assert.equal(next.busy,false);
  next.dispose();
  assert.equal(vt.spellOverrides.revitalize,1178);
  c.variant="baseline";
  const baseline=lifeRecovery(c);
  assert.equal(vt.spellOverrides.revitalize,1178);
  assert.equal(baseline.start(guide.spells[0],pose),false);
  baseline.dispose();
});
