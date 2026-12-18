// Candidate mappings from the Facility Hub walkthrough. Require an exact
// match in the user's installed world release before offering any of them.
// The Warden reward tier can be stricter than the dungeon entrance.
const trips = {
  lodge: { portal: 42181, entrance: 22688, name: "Tusker Lodge", dungeon: "Tusker Lodge", tier: 17, hunt: "Male Tusker" },
  // The Burrow itself has no minimum, but the Hub's shortcut is listed as 15+.
  burrow: { portal: 42177, entrance: 22663, name: "Tusker Burrow", dungeon: "Tusker Burrow", tier: 15, hunt: "Female Tusker" },
  helm: { portal: 42171, name: "Halls of Helm", warden: 42143, dungeon: "Halls of the Helm",
    tier: 15, target: 1465, proof: { wcid: 1517, name: "Fiery Shield" } },
  staff: { portal:42149, name:"Banderling Camp", warden:42124, tier:35, target:1484,
    proof:{wcid:1481,name:"Quarter Staff of Fire"},
    landing:{objCellId:0x9eb60029,x:132,y:12,z:112.005} },
  "green-mire": { portal: 42160, name: "Green Mire Grave", warden: 42133, dungeon: "Green Mire Grave", tier: 15 },
  folthid: { portal: 42158, name: "Folthid Estate", warden: 42130, dungeon: "Folthid Cellar", tier: 10 },
};
export const expeditionNames = [...Object.keys(trips), "necklace"];

// Several camps have the same name. This shortcut goes outdoors.
// Demand the matching ACC coordinates, exact population and Warden
// before adding it as an optional route to an autonomous campaign.
export function staffGuide(db) {
  try { return itinerary(db,"staff"); }
  catch (e) {
    if (!/^(Missing |Ambiguous |Unexpected )/.test(e.message)) throw e;
  }
}

function necklace(db) {
  const one = (sql, ...params) => {
    const rows = db.prepare(sql).all(...params);
    if (rows.length !== 1) throw new Error("Missing or ambiguous necklace evidence");
    return rows[0];
  };
  const place = (wcid, name, kind) => one(`SELECT cell objCellId,x,y,z,name,wcid,kind,via
    FROM placement JOIN entity USING(wcid) WHERE lb=0x33d9 AND wcid=? AND name=? AND kind=?`, wcid, name, kind);
  const refs = [];
  for (const [name, property, expected] of [
    ["The Missing Necklace", "end_npc", "Lorca Sammel"],
    ["The Missing Necklace", "start_npc_landblock", "0x33D9"], ["Missing Necklace", "max_xp_reward", "30,000"]]) {
    const row = one("SELECT value,refs FROM claim WHERE kind='quest' AND name=? AND property=?", name, property);
    if (JSON.parse(row.value) !== expected || !JSON.parse(row.refs).length) throw new Error("Unexpected necklace claim");
    refs.push(...JSON.parse(row.refs));
  }
  const destination = one("SELECT lb FROM dungeon WHERE name='Penguin Den'").lb;
  const population = one(`SELECT name,wcid,level,count(*) n FROM placement JOIN entity USING(wcid)
    WHERE kind='creature' AND lb=? GROUP BY wcid`, destination);
  if (population.name !== "Aggressive Penguin" || population.level > 10) throw new Error("Unexpected den population");
  const extra = (wcid, name, type) => one(
    "SELECT name,wcid FROM extra WHERE wcid=? AND name=? AND weenie_type=?", wcid, name, type);
  return { id: "necklace", destination, population: [population], refs: [...new Set(refs)], listedXp: 30000,
    gate: place(28793, "Penguin Den", "portal"), owner: place(28704, "Lorca Sammel", "npc"),
    chest: extra(28813, "Chest", 20), relic: extra(28763, "Lorca Sammel's Necklace", 1) };
}

export function localWork(db, town) {
  const path = {
    Sanamar: { person: 33615, name: "Pathwarden Thierra Molanti", chest: 33612, chestName: "Viamontian Pathwarden Chest" },
    Holtburg: { person: 33596, name: "Pathwarden Thorolf", chest: 33609, chestName: "Aluvian Pathwarden Chest" },
  }[town];
  if (!path?.person) throw new Error("Local tasks require a known starter town");
  const locate = (wcid, name, block = null) => {
    const rows = db.prepare("SELECT cell objCellId,x,y,z,wcid,name,via FROM placement JOIN entity USING(wcid) WHERE kind='npc' AND wcid=? AND name=? AND (? IS NULL OR lb=?)").all(wcid, name, block, block);
    if (rows.length !== 1) throw new Error("Missing unique NPC placement for " + name);
    return rows[0];
  };
  const sources = (name, property, pattern) => {
    const row = db.prepare("SELECT value,refs FROM claim WHERE name=? AND property=?").all(name, property)
      .find(r => pattern.test(JSON.parse(r.value)));
    if (!row || !JSON.parse(row.refs).length) throw new Error("Missing task evidence for " + name);
    return JSON.parse(row.refs);
  };
  const work = { greeter: locate(path.person, path.name), chest: path.chest, chestName: path.chestName,
    refs: [...sources("Pathwarden Token", "use", /Pathwarden Supply Key/),
      ...sources("Pathwarden Trinket", "effect", /4 percent/)] };
  if (town === "Sanamar") {
    work.contact = locate(31655, "Alessandro Mardor");
    work.quarry = db.prepare("SELECT wcid,name,level FROM entity WHERE name='Polardillo' AND wcid=29352 AND kind='creature'").get();
    if (!work.quarry) throw new Error("Missing Polardillo record");
    work.taskRefs = [...sources("Polardillo Kill Task", "task", /Kill 10 Polardillos/),
      ...sources("Polardillo Kill Task", "starts_in", /Sanamar/)];
  } else {
    // Three towns share an NPC template. The Holtburg contact and
    // the open nest northeast of it must come from the same release.
    const guard = locate(33805, "Royal Guard", 0xaab3);
    const spawns = db.prepare("SELECT cell objCellId,x,y,z,wcid,name,level,via FROM placement JOIN entity USING(wcid) WHERE kind='creature' AND wcid=33804 AND name='Small Fledgling Mukkir' AND lb=0xacb5 ORDER BY cell,x").all();
    const outside = spawns.filter(row => (row.objCellId & 65535) < 256);
    if (!outside.length || spawns.length < 15) throw new Error("Missing nest population");
    const task = "Small Fledgling Mukkir Kill Task";
    work.nest = { guard, spawns, outside, refs: [
      ...sources(task, "kill_count", /^15$/), ...sources(task, "max_xp_reward", /^150,000$/),
      ...sources(spawns[0].name, "level_world_db", /^30$/)] };
  }
  return work;
}

export function itinerary(db, id) {
  if (id === "necklace") return necklace(db);
  if (!Object.hasOwn(trips, id)) throw new Error("Unknown Hub destination");
  const plan = trips[id];
  const refs = new Set();
  function need(kind, name, property, pattern) {
    const rows = db.prepare("SELECT value,refs FROM claim WHERE kind=? AND name=? AND property=?")
      .all(kind, name, property);
    const row = rows.find(r => pattern.test(JSON.parse(r.value)));
    if (!row || !JSON.parse(row.refs).length) throw new Error("Missing ACC evidence for " + name + " " + property);
    for (const ref of JSON.parse(row.refs)) refs.add(ref);
    return JSON.parse(row.value);
  }
  need("item", "Facility Hub Portal Gem", "destination", /^Facility Hub$/);
  need("item", "Facility Hub Portal Gem", "uses", /unlimited/i);
  need("quest", "Facility Hub", "required_level", /^10 or higher/);
  const listed = plan.warden ? need("quest", "Facility Hub", plan.tier + "+_reward", /^[0-9,]+ experience$/) : null;
  if (plan.hunt) need("creature", plan.hunt, id === "lodge" ? "experience" : "experience_world_db", /^[0-9,]+$/);
  const portal = db.prepare("SELECT lb FROM placement JOIN entity USING(wcid) WHERE wcid=? AND name=? AND kind='portal'")
    .all(plan.portal, plan.name);
  const rooms = plan.landing ? [{lb:plan.landing.objCellId>>>16}] :
    db.prepare("SELECT lb FROM dungeon WHERE name=?").all(plan.dungeon);
  if (portal.length !== 1 || rooms.length !== 1) throw new Error("Ambiguous or missing ACC route");
  const hub = portal[0].lb, destination = rooms[0].lb;
  const warden = !plan.warden || db.prepare("SELECT 1 FROM placement JOIN entity USING(wcid) WHERE lb=? AND wcid=? AND name='Warden' AND kind='npc'")
    .get(hub, plan.warden);
  if (!warden) throw new Error("Missing Warden placement");
  const population = db.prepare("SELECT name,wcid,level,count(*) n FROM placement JOIN entity USING(wcid) WHERE lb=? AND kind='creature' GROUP BY wcid ORDER BY n DESC")
    .all(destination);
  if (!population.length || (plan.target && !population.some(p => p.wcid === plan.target)))
    throw new Error("Missing ACC dungeon population");
  let camp;
  if (id==="staff") {
    need("location",plan.name,"landblock",/^0x9EB6$/i);
    need("location",plan.name,"coordinates",/^43\.9 N, 25\.1 E$/);
    need("item",plan.proof.name,"turn_in",/^show to Warden of the Banderling Camp via Facility Hub for 1,650,000 experience \(level 35\+\)$/);
    const bandits=db.prepare(`SELECT cell objCellId,x,y,z,wcid FROM placement JOIN entity USING(wcid)
      WHERE lb=? AND kind='creature' AND name='Banderling Bandit' AND level=50 AND via='placed'`).all(destination);
    camp=bandits.find(p=>p.wcid===plan.target);
    if (hub!==0x8a02 || listed!=="1,650,000 experience" || population.length!==2 ||
        population.reduce((n,p)=>n+p.n,0)!==4 || bandits.length!==4 || !camp ||
        bandits.filter(p=>p.wcid===22809).length!==3 ||
        bandits.some(p=>Math.hypot(p.x-157,p.y-69)>10))
      throw new Error("Unexpected Banderling Camp");
  }
  if (plan.hunt && population.some(p => p.name !== plan.hunt || p.level > plan.tier + 3))
    throw new Error("Unexpected hunt population");
  const exterior = plan.entrance && db.prepare("SELECT lb FROM placement JOIN entity USING(wcid) WHERE wcid=? AND name=? AND kind='portal'")
    .get(plan.entrance, plan.name);
  if (plan.entrance && !exterior) throw new Error("Missing exterior entrance");
  return { id, ...plan, hub, destination, exterior: exterior?.lb, population, ...(camp && {camp}),
    listedXp: listed ? Number.parseInt(listed.replaceAll(",", ""), 10) : undefined, refs: [...refs] };
}
