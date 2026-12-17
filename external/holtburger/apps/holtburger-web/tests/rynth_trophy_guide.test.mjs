import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { trophyGuide } from "../rynth/cybernetic/trophy_guide.mjs";

const point = (objCellId,x,y,z) => ({objCellId,x,y,z});
const actor = (wcid,name,...coords) => ({wcid,name,...point(...coords)});

function fixture(t, reverse=false) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE entity(wcid INTEGER PRIMARY KEY,name,kind,level);
    CREATE TABLE extra(wcid,name,weenie_type);
    CREATE TABLE conflict(wcid);
    CREATE TABLE placement(lb,cell,x,y,z,wcid,via);
    CREATE TABLE dungeon(lb,name);`);
  const records = [];
  const place = (kind,p,level=null) => {
    db.prepare("INSERT OR IGNORE INTO entity VALUES(?,?,?,?)").run(p.wcid,p.name,kind,level);
    records.push([p.objCellId >>> 16,p.objCellId,p.x,p.y,p.z,p.wcid,"placed"]);
    return p;
  };
  const gate = (...args) => place("portal",actor(...args));
  const network = {lb:7, gates:[gate(42852,"Portal to Town Network",397541403,77.59,58.69,45.16)],
    towns:[
      {name:"Redspire",gate:gate(42836,"Portal to Redspire",459111,86.61,-130.04,-.06),
        landing:point(397541418,132.624,25.8,0)},
      {name:"Oolutanga's Refuge",gate:gate(43002,"Oolutanga's Refuge",459103,79.99,-176.28,-.05),
        landing:point(4135714867,145.704,49.848,0)},
    ]};
  place("npc",actor(10842,"Behdo Yii",397541666,62.07,84.84,46.01));
  place("npc",actor(22642,"Brighteyes, the Tailor",4135715100,175.99,30.97,63.6));
  // Same-named portal in another hall, plus a different same-name NPC.
  gate(42836,"Portal to Redspire",25821441,93.15,-39.75,-11.99);
  place("npc",actor(27628,"Behdo Yii",397541667,55,82,46));
  function site(lb,name,shortcut,entrance,source,creature,level,pts) {
    db.prepare("INSERT INTO dungeon VALUES(?,?)").run(lb,name);
    const floors = pts.map(([cell,x,y,z]) => {
      const p = place("creature",actor(source,creature,lb*65536+cell,x,y,z),level);
      return [p.objCellId,x,y,z,level];
    });
    return {lb,name,floors,population:[{wcid:source,level,n:pts.length}],refs:["dungeon"],
      shortcut:gate(shortcut[0],name,...shortcut.slice(1)),
      entrances:[gate(entrance[0],name,...entrance.slice(1))]};
  }
  const gardener = site(643,"The Dark Lair",[42155,2315387153,48.3,-31.73,-12.05],
    [10851,699793408,176.61,35.86,22],11726,"Olthoi Gardener",30,
    [[281,70,-130,-18],[304,99.62,-120.22,-18],[307,110.18,-133.73,-18]]);
  // A non-dropping variant shares the very same cell, name and level.
  place("creature",actor(11479,"Olthoi Gardener",42139955,107.48,-130.52,-18),30);
  gardener.population.push({wcid:11479,level:30,n:1});
  gardener.floors.push([42139955,107.48,-130.52,-18,30]);
  const harvester = site(644,"Abandoned Tumerok Site",[42146,2315387154,50,-40,-12.05],
    [10853,414384128,138.59,175.99,20],11727,"Olthoi Harvester",20,
    [[257,244.44,-147.63,-24],[259,254.93,-135.6,-24],[257,239.17,-148.78,-24]]);
  const male = site(22345,"Tusker Lodge",[42181,2315387161,70,-40,-12.05],
    [22688,4202627072,7.6,120.78,45.44],22597,"Male Tusker",20,
    [[638,42.25,-10.45,30.01],[643,46.02,-9.95,30.05],[643,50.99,-9.91,30.01],[646,57.44,-10.17,30.01]]);
  const sites = [gardener,harvester,male];
  if (reverse) {
    records.reverse();
    network.towns.reverse();
    for (const s of sites.reverse()) {
      s.floors.reverse();
      s.population.reverse();
    }
  }
  const insert = db.prepare("INSERT INTO placement VALUES(?,?,?,?,?,?,?)");
  for (const row of records) insert.run(...row);
  return {db,sites,gardener,harvester,male,network,read:() => trophyGuide(db,sites,network)};
}

test("exact drops survive shuffled records, shared cells and lookalike actors", t => {
  const f = fixture(t);
  f.db.exec("PRAGMA query_only=ON");
  const rows = f.read();
  assert.deepEqual(fixture(t,true).read(),rows);
  assert.deepEqual(rows.map(r => r.wcid),[10844,10845,22427]);
  const [g,h,m] = rows;
  assert.equal(g.source,11726);
  assert.equal(g.level,30);
  assert.equal(g.xp,750000);
  assert.deepEqual(g.points,[point(42139929,70,-130,-18),point(42139952,99.62,-120.22,-18),
    point(42139955,110.18,-133.73,-18)]);
  assert.equal(h.xp,500000);
  assert.equal(h.source,11727);
  assert.equal(h.level,20);
  assert.deepEqual(h.points.map(p=>p.x),[239.17,244.44,254.93]);
  for (const row of [g,h]) {
    assert.deepEqual(row.npc,actor(10842,"Behdo Yii",397541666,62.07,84.84,46.01));
    assert.equal(row.gate,42836);
    assert.equal(row.rewards,4);
    assert.equal(row.town,"Redspire");
    assert.equal(row.xpConflict,undefined);
  }
  assert.equal(m.npc.wcid,22642);
  assert.equal(m.gate,43002);
  assert.equal(m.rewards,1);
  assert.equal(m.xp,100000);
  assert.deepEqual(m.xpConflict,{acc:100000,ace:200000});
  for (const row of rows) {
    assert.equal(row.cooldownMs,72000000);
    assert.ok(row.attuned && row.bonded);
    assert.ok(row.refs.includes("first-hours-guide:v2:table:1"));
    assert.ok(row.refs.every(ref => !ref.includes("/")));
  }
});

test("incomplete, generated, duplicated and mislabelled placements fail independently", t => {
  const {db,read} = fixture(t);
  for (const sql of [
    "UPDATE placement SET wcid=11479 WHERE wcid=11726",
    "UPDATE placement SET cell=42139930 WHERE cell=42139929",
    "UPDATE placement SET via='generator' WHERE cell=42139929",
    "UPDATE placement SET x=x+1 WHERE cell=42139929",
    "UPDATE placement SET x=107.48,y=-130.52 WHERE cell=42139955 AND wcid=11726",
    "UPDATE placement SET z=NULL WHERE cell=42139929",
    "DELETE FROM placement WHERE cell=42139929",
    "INSERT INTO placement SELECT * FROM placement WHERE cell=42139929",
    "UPDATE entity SET name='Olthoi Harvester' WHERE wcid=11726",
    "UPDATE entity SET level=20 WHERE wcid=11726",
    "UPDATE entity SET kind='npc' WHERE wcid=11726",
    "UPDATE entity SET name='Different Dungeon' WHERE wcid=42155",
    "DELETE FROM placement WHERE wcid=10851",
    "INSERT INTO dungeon VALUES(999,'The Dark Lair')",
    "INSERT INTO conflict VALUES(11726)",
    "INSERT INTO conflict VALUES(10844)",
    "INSERT INTO extra VALUES(10844,'Harvester Pincer',1)",
    "INSERT INTO entity VALUES(10844,'Gardener Pincer','creature',30)",
  ]) {
    db.exec("SAVEPOINT trial");
    db.exec(sql);
    assert.deepEqual(read().map(r=>r.wcid),[10845,22427],sql);
    db.exec("ROLLBACK TO trial; RELEASE trial");
  }
});

test("site and network prerequisites cannot be replaced by a matching trophy name", t => {
  const {db,sites,network} = fixture(t);
  for (const breakSite of [
    s=>delete s.refs, s=>delete s.shortcut, s=>delete s.floors, s=>delete s.population,
    s=>s.entrances=[], s=>s.shortcut.wcid=42146, s=>s.shortcut.x=0, s=>s.floors.shift(),
    s=>s.population[0].n=1, s=>s.population[0].wcid=11479, s=>s.population[0].level=22,
    s=>s.name="Another Lair", s=>s.lb=644,
  ]) {
    const s = structuredClone(sites[0]);
    breakSite(s);
    assert.deepEqual(trophyGuide(db,[s],network),[]);
  }
  assert.deepEqual(trophyGuide(db,sites,undefined),[]);
  assert.deepEqual(trophyGuide(db,sites,{...network,gates:[]}),[]);
  const ambiguous = structuredClone(network);
  ambiguous.towns[0].gate.wcid = ambiguous.towns[1].gate.wcid;
  assert.deepEqual(trophyGuide(db,sites,ambiguous),[]);
  for (const breakRoute of [
    n=>n.towns.shift(), n=>n.towns.push(n.towns[0]), n=>n.towns[0].gate.wcid=43003,
    n=>n.towns[0].gate.objCellId=25821441, n=>n.towns[0].landing.x+=2,
    n=>n.towns[0].landing.objCellId=4135714867, n=>delete n.towns[0].landing,
  ]) {
    const n = structuredClone(network);
    breakRoute(n);
    assert.deepEqual(trophyGuide(db,sites,n).map(r=>r.wcid),[22427]);
  }
});

test("collector conflict, wrong actor and another building cannot authorize delivery", t => {
  const {db,read} = fixture(t);
  for (const sql of [
    "INSERT INTO conflict VALUES(10842)",
    "INSERT INTO conflict VALUES(42836)",
    "UPDATE placement SET cell=cell+1 WHERE wcid=10842",
    "UPDATE placement SET x=x+15 WHERE wcid=10842",
    "UPDATE placement SET via='generator' WHERE wcid=10842",
    "UPDATE entity SET name='Somebody else' WHERE wcid=10842",
    "UPDATE entity SET kind='vendor' WHERE wcid=10842",
    "INSERT INTO placement SELECT * FROM placement WHERE wcid=10842",
  ]) {
    db.exec("SAVEPOINT trial");
    db.exec(sql);
    assert.deepEqual(read().map(r=>r.wcid),[22427],sql);
    db.exec("ROLLBACK TO trial; RELEASE trial");
  }
});
