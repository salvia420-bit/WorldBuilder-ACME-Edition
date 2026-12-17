import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RynthWebHost } from "../rynth/webhost.js";
import { freshMemory } from "../rynth/cybernetic/memory.js";
import { skillChance } from "../rynth/vt/support/supplies.js";
import { rationGuide, rationNeeds, rationVendorIds, rationMarket, rationOrder, rationTraining, rationRank,
  rationCraft, sendRation, rationPrompt, rationConfirmed } from "../rynth/cybernetic/rations.js";

const dat = name => JSON.parse(readFileSync(new URL("../data/"+name+".json",import.meta.url),"utf8"));
const xp = dat("xp-tables-full");
const claims = [
  ["skill","Cooking","skill_id","0x27 (39)"],
  ["skill","Cooking","train_cost","4 skill credits"],
  ["skill","Cooking","usable_untrained","no"],
  ["skill","Cooking","formula","(Coordination + Focus) / 3"],
  ["recipe","Simple Field Rations","recipe_id","4277"],
  ["recipe","Simple Field Rations","tool","Cooking Pot"],
  ["recipe","Simple Field Rations","target","Simple Dried Rations"],
  ["recipe","Simple Field Rations","yield","25"],
  ["recipe","Simple Field Rations","difficulty","100"],
].map(([kind,name,property,value],i) => ({ kind,name,property,value,refs:["ref"+i] }));
const skills = dat("skill-table").skills;
const guide = rationGuide(claims,xp,skills);
const pot = { guid:11, name:"Cooking Pot", wcid:4759, itemType:4194304, value:50, stackSize:1 };
const dried = { guid:12, name:"Simple Dried Rations", wcid:23327, itemType:4194304, value:1500, stackSize:1 };
const food = { guid:13, name:"Simple Field Rations", wcid:23329, itemType:32, stackSize:25 };
const shop = { kind:"vendor", wcid:4551, name:"Jo Gau the Grocer", guid:900 };
const key = "shop:4551:3862757640";
const dialog = { confirmType:5, context:18, text:"You determine that you have a 75 percent chance to succeed." };

// Run the real host's inventory, vendor, skill, item and dialog projections
// over an in-memory session. There is no connection to a running character.
function fixture({ training=2, current=137, held=[pot,dried] }={}) {
  const m = freshMemory(3), events = [], calls = [], prompts = [];
  m.elapsed = 2200000;
  m.quests.earlyExit = true;
  m.auraAt = m.elapsed-40000;
  m.staminaDemand = { n:2, at:m.elapsed-10000, level:32 };
  const inv = [{ guid:10, name:"Pyreal", wcid:273, stackSize:4000 },...held.map(i => ({...i}))];
  const vendor = { vendorGuid:shop.guid, vendorName:shop.name, sellMultiplier:1.35,
    items:[pot,dried].map(i => ({...i,itemGuid:i.guid+100,supply:-1})) };
  const type = training === 3 ? xp.specializedSkills : xp.trainedSkills;
  const ranks = training < 2 ? 0 : current-70;
  const stats = { levelInfo:[32,xp.levels[32],0,20000,0], attributes:[1,100,100,0,4,150,150,50,5,60,60,50],
    skills:[16,20,20,0,2,58,32,90,90,68,2,10000,39,current,current,ranks,training,
      training < 2 ? 0 : type[ranks+1]-type[ranks]], vitals:[1,180,180,180,3,150,150,150] };
  const session = {
    playerInventory:() => inv, playerBurden:.75, playerSkillCredits:4, playerStats:() => stats,
    objectWcid:id => id === shop.guid ? shop.wcid : inv.find(i => i.guid === id)?.wcid,
    getVendorState:id => id === shop.guid && vendor,
    canUseWith:(a,b) => a === pot.guid && b === dried.guid,
    useWithTarget:(...args) => calls.push(["use",...args]),
    pendingConfirmations:() => prompts.splice(0),
    sendConfirmationResponse:(...args) => calls.push(["answer",...args]),
    raiseSkill:(...args) => calls.push(["raise",...args]),
    trainSkill:(...args) => calls.push(["train",...args]),
  };
  const h = new RynthWebHost(session);
  h.snap = { combatMode:1, playerGuid:80 };
  const c = { memory:m, variant:"adaptive", now:m.elapsed, research:{rations:guide}, stats:h.TryGetPlayerStats(),
    kitUses:12, bot:{ host:h, combat:{ underAttack:() => false } }, emit:(...args) => events.push(args) };
  const state = () => [c,h.TryGetPlayerInventory(),h.TryGetPackRoom()];
  const order = () => rationOrder(c,h.TryGetVendorState(shop.guid),h.TryGetPlayerInventory(),h.TryGetPackRoom(),key);
  const issue = () => {
    const request = rationCraft(...state());
    assert.ok(h.tryClaimItemAction("cybernetic"));
    assert.equal(sendRation(c,request),true);
    return m.pending = { ...request, at:c.now, sent:true };
  };
  return { c,m,h,session,stats,inv,vendor,state,order,issue,calls,events,prompts };
}

test("cooking guide joins the four-credit skill to only the ordinary 25-serving recipe",() => {
  const skill = skills.find(i => i.skillIdInt === guide.skill);
  assert.deepEqual([skill.name,skill.trainedCost,skill.minLevel,skill.formula.attribute1Int,
    skill.formula.attribute2Int,skill.formula.divisor],["Cooking",4,2,4,5,3]);
  assert.deepEqual([guide.cost,guide.recipe,guide.tool,guide.target,guide.wcid,guide.amount,guide.difficulty,guide.stamina],
    [4,4277,4759,23327,23329,25,100,75]);
  assert.equal(guide.refs.length,claims.length);
  for (const claim of claims)
    assert.equal(rationGuide(claims.map(q => q === claim ? {...q,refs:[]} : q),xp),undefined,claim.property);
  for (const i of [0,1,4,5,6,7,8])
    assert.equal(rationGuide([...claims,{...claims[i],value:"999"}],xp),undefined);
  assert.equal(rationGuide([...claims,{...claims[3],value:"(Coordination + Focus) / 2"}],xp,skills),undefined);
  assert.equal(rationGuide(claims,xp,[{...skill,trainedCost:8}]),undefined);
  assert.equal(rationGuide(claims,xp,[{...skill,formula:{...skill.formula,divisor:4}}]),undefined);
});

test("both ingredients and a full cash reserve must fit the live counter before buying the pot",() => {
  const {c,m,inv,vendor,state,order,events} = fixture({held:[]});
  assert.ok(rationVendorIds.includes(shop.wcid));
  const needs = rationNeeds(...state());
  assert.deepEqual(needs.wanted.map(i => i.wcid),[4759,23327]);
  assert.ok(rationMarket(m,needs,shop,key,300));
  for (const wcid of [24595,34839,99999])
    assert.equal(rationMarket(m,needs,{...shop,wcid},key,10),undefined);
  assert.equal(rationMarket(m,needs,shop,key,361),undefined);
  inv[0].stackSize = 68+2025+400-1;
  assert.equal(rationMarket(m,rationNeeds(...state()),shop,key,10),undefined);
  assert.equal(order(),undefined);
  inv[0].stackSize++;
  vendor.items[1].value = 1499;
  assert.equal(order(),undefined);
  assert.equal(rationMarket(m,rationNeeds(...state()),shop,key,10),undefined);
  vendor.items[1].value = 1500;
  const first = order();
  assert.deepEqual(first,{ kind:"buy", guid:900, item:111, amount:1, wcid:4759, before:0, coins:2493,
    quoted:68, ration:true });
  assert.equal(events.at(-1)[0],"ration-quote");
  assert.equal(c.memory.markets,undefined);
  m.pending = first;
  assert.equal(order(),undefined);
  m.pending = null;
  inv.push({...pot});
  inv[0].stackSize -= 68;
  const second = order();
  assert.deepEqual([second.wcid,second.item,second.amount,second.quoted,second.coins],[23327,112,1,2025,2425]);
  inv.push({...dried});
  assert.equal(order(),undefined);
  assert.equal(rationNeeds(...state()),undefined);
});

test("cash and credit investments wait for fatigue, Mana Conversion, an Item aura and safe conditions",() => {
  for (const method of [rationTraining,rationRank,rationNeeds]) {
    const f = fixture(method === rationRank ? {current:136} :
      { training:1, current:0, held:method === rationNeeds ? [] : [pot,dried] });
    const { c,m,h,session,state } = f;
    assert.ok(method(...state()));
    for (const [obj,k,value] of [
      [c,"variant","control"],[c,"expedition",{}],[m.quests,"earlyExit",false],
      [m,"staminaDemand",undefined],[m.staminaDemand,"level",33],[m.staminaDemand,"n",1],
      [m.staminaDemand,"at",1],[m.staminaDemand,"at",c.now+1],
      [m,"withdrawing",true],[m,"assignment",{}],[m,"dungeons",{open:{}}],[m,"fatigue",{}],[m,"recoveringSince",0],
      [m,"danger",{until:c.now+1}],[m,"pending",{}],[m.cooldown,"cook:23329",c.now+1],
      [m,"auraAt",null],[m,"auraAt",c.now+1],[c.stats.skills[16],"training",1],[c.stats.skills[32],"training",1],
      [c,"kitUses",5],[c,"health",{vitae:{}}],[c,"health",{deficit:3}],[c.stats,"unspentXp",0],
      [c.stats,"totalXp",100000],[c.bot.combat,"locked",true],[c.bot.combat,"underAttack",() => true],
      [h.snap,"castBusy",true],[c.stats.vitals[3],"current",45],[c.stats.vitals[1],"current",20],
      [session,"playerItemsCapacity",3],[session,"playerBurden",.89],[session,"playerBurden",0],
    ]) {
      const old = obj[k];
      obj[k] = value;
      assert.equal(method(...state()),undefined,method.name+" "+k);
      obj[k] = old;
    }
    f.inv.push({wcid:2470,stackSize:4});
    assert.equal(method(...state()),undefined);
    assert.deepEqual(f.calls,[]);
  }
});

test("an unknown counter, alternate currency or substituted ingredient cannot authorize purchases",() => {
  for (const change of [
    f => f.h.TryGetObjectWcid = () => 0,
    f => f.h.TryGetObjectWcid = () => 734,
    f => f.h.TryGetObjectDataIdProperty = (guid,id) => guid === shop.guid && id === 57 ? 6000 : 0,
    f => f.vendor.items[1].name = "Elaborate Dried Rations",
    f => f.vendor.items[1].itemType = 32,
    f => f.vendor.items[1].itemGuid = 0,
    f => f.vendor.items[1].wcid = 23326,
    f => f.vendor.items[1].stackSize = 2,
    f => f.vendor.sellMultiplier = 2,
    f => f.m.cooldown[key] = f.c.now+1,
  ]) {
    const f = fixture({held:[]});
    change(f);
    assert.equal(f.order(),undefined,String(change));
  }
});

test("untrained Cooking needs both usable ingredients, four credits and a feasible rank budget",() => {
  const { c,m,session,state,inv } = fixture({training:1,current:0});
  const order = rationTraining(...state());
  assert.deepEqual([order.kind,order.id,order.cost,order.before,order.beforeCredits],["train",39,4,1,4]);
  for (const credits of [null,0,3]) {
    session.playerSkillCredits = credits;
    assert.equal(rationTraining(...state()),undefined);
  }
  session.playerSkillCredits = 4;
  c.stats.unspentXp = 57;
  assert.equal(rationTraining(...state()),undefined);
  c.stats.unspentXp = 58;
  assert.ok(rationTraining(...state()));
  c.research.rations = rationGuide(claims,{});
  assert.equal(rationTraining(...state()),undefined);
  c.research.rations = guide;
  m.cooldown["train:39"] = c.now+2;
  assert.equal(rationTraining(...state()),undefined);
  delete m.cooldown["train:39"];
  inv.pop();
  assert.equal(rationTraining(...state()),undefined);
  assert.equal(rationRank(...state()),undefined);
  assert.equal(rationCraft(...state()),undefined);
});

test("use the next live price and stop at the first skill with a 75 percent chance",() => {
  assert.ok(skillChance(136,100) < .75 && skillChance(137,100) >= .75);
  for (const training of [2,3]) {
    const {c,state} = fixture({training,current:136});
    const row = c.stats.skills[39];
    assert.equal(rationCraft(...state()),undefined);
    row.nextCost -= 32;
    c.stats.unspentXp = row.nextCost-1;
    assert.equal(rationRank(...state()),undefined);
    c.stats.unspentXp++;
    assert.deepEqual(rationRank(...state()),{ key:"skills:39", group:"skills", id:39, cost:row.nextCost, before:66 });
    row.current = 135;
    assert.equal(rationRank(...state()),undefined);
    row.current = 137;
    assert.equal(rationRank(...state()),undefined);
    assert.ok(rationCraft(...state()));
  }
});

test("the full post-cook stack and the missing pot must fit below the burden penalty",() => {
  const f = fixture({held:[]});
  // 100 Strength, capacity 15000, missing pot and stack add 2025.
  f.session.playerBurden = .86;
  assert.ok(rationNeeds(...f.state()));
  f.session.playerBurden = .87;
  assert.equal(rationNeeds(...f.state()),undefined);
  const {c,session,state} = fixture();
  // With the pot and one package already held only 1800 more is needed.
  session.playerBurden = .87;
  assert.equal(rationCraft(...state()).projected,100);
  session.playerBurden = .88;
  assert.equal(rationCraft(...state()),undefined);
  session.playerBurden = .75;
  c.stats.attributes[1].current = 130;
  assert.equal(rationCraft(...state()),undefined);
});

test("only an ordinary, exact item pair can be applied, never a protected package or another recipe",() => {
  const {state,h,inv,c} = fixture();
  for (const changes of [{attuned:1},{bonded:1},{equipMask:8},{wcid:23326},{name:"Infinite Simple Dried Rations"},
    {itemType:32},{requiresBackpackSlot:true},{guid:pot.guid},{stackSize:0},{stackSize:101},{value:10000}]) {
    inv[2] = {...dried,...changes};
    assert.equal(rationCraft(...state()),undefined);
  }
  inv[2] = {...dried};
  for (const [method,fn] of [
    ["TryGetObjectDescFlags",() => 0x1000000],["TryGetObjectBoolProperty",() => true],
    ["TryGetObjectStringProperty",() => "quest"],["CanUseWith",() => false],
    ["TryGetObjectAppraisal",() => ({spellBook:[111]})],
  ]) {
    const original = h[method];
    h[method] = fn;
    assert.equal(rationCraft(...state()),undefined,method);
    h[method] = original;
  }
  c.memory.auraAt = undefined;
  assert.ok(rationCraft(...state()));
  inv.push({...food,stackSize:1});
  assert.equal(rationCraft(...state()),undefined);
});

test("only a fresh, matching ACE crafting prompt can receive one answer",() => {
  const {c,h,prompts,issue,calls} = fixture();
  const p = issue();
  assert.deepEqual(calls,[["use",11,12]]);
  h.releaseItemAction("cybernetic");
  prompts.push(dialog);
  c.now += 600;
  assert.equal(rationPrompt(c,p,h.TryGetPlayerInventory()),true);
  prompts.push(dialog);
  rationPrompt(c,p,h.TryGetPlayerInventory());
  assert.deepEqual(calls,[["use",11,12],["answer",5,18,true]]);
  assert.equal(rationConfirmed(p,h.TryGetPlayerInventory()),false);
});

test("stale, unrelated, ambiguous and post-reconnect dialogs receive no automated answer",() => {
  for (const change of [
    f => f.prompts.push({...dialog,context:19}),
    f => f.prompts[0] = {...dialog,confirmType:7},
    f => f.prompts[0] = {...dialog,text:dialog.text.replace("75","74")},
    f => f.prompts[0] = {...dialog,text:"Craft this?"},
    f => f.c.now += 5001,
    f => f.h.snap.combatMode = 2,
    f => f.c.bot.combat.locked = true,
    f => f.stats.skills[13] = 136,
    f => f.inv[2] = {...dried,guid:60},
    f => f.h.attach({...f.session}),
    f => f.session.playerBurden = .99,
    f => f.h.tryClaimItemAction("supplies"),
  ]) {
    const f = fixture(), p = f.issue();
    f.h.releaseItemAction("cybernetic");
    f.prompts.push(dialog);
    change(f);
    rationPrompt(f.c,p,f.h.TryGetPlayerInventory());
    assert.deepEqual(f.calls,[["use",11,12]],String(change));
  }
});

test("dispatch rechecks the actual host before using a perishable ingredient",() => {
  for (const change of [f => f.h.snap.combatMode = 2, f => f.inv.pop(), f => f.stats.skills[13] = 130,
    f => f.prompts.push(dialog), f => f.session.playerBurden = .9]) {
    const f = fixture(), p = rationCraft(...f.state());
    assert.equal(sendRation(f.c,p),false);
    assert.ok(f.h.tryClaimItemAction("cybernetic"));
    change(f);
    assert.equal(sendRation(f.c,p),false);
    assert.deepEqual(f.calls,[]);
  }
});

test("success requires the pot, the exact package decrement and 25 new stamina servings",() => {
  for (const n of [1,3]) {
    const f = fixture({held:[pot,{...dried,stackSize:n}]});
    const p = f.issue(), after = n === 1 ? [pot] : [pot,{...dried,stackSize:n-1}];
    assert.equal(rationConfirmed(p,after),false);
    assert.equal(rationConfirmed(p,[...f.inv,food]),false);
    assert.equal(rationConfirmed(p,[...after,{...food,stackSize:24}]),false);
    assert.equal(rationConfirmed(p,[...after,{...food,wcid:23328}]),false);
    assert.equal(rationConfirmed(p,[...after.slice(1),food]),false);
    assert.equal(rationConfirmed({...p,sent:false},[...after,food]),false);
    assert.equal(rationConfirmed(p,[...after,food]),true);
  }
});
