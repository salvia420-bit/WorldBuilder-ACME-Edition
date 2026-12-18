// Join the release once, then let the browser re-query these compact
// hypotheses with each new position, level, inventory and field result.
// A dungeon's map coordinates describe its private block, not its entrance.
const number = value => typeof value === "string" && /^\d[\d,]*$/.test(value)
  ? Number(value.replaceAll(",", "")) : undefined;
const refs = rows => [...new Set(rows.flatMap(r => r.refs))];

function healingGuide(claims) {
  const rule = (property,value) => claims.find(c => c.kind === "skill" && c.name === "Healing" &&
    c.property === property && c.value === value && c.refs.length);
  const peace = rule("out_of_combat_difficulty","twice the amount of health missing");
  const combat = rule("combat_difficulty","twice the missing health multiplied by 1.1 combat modifier");
  if (peace && combat) return { peace:2, combat:2.2, refs:refs([peace,combat]) };
}

function burdenGuide(claims) {
  const rule = (property,value) => claims.find(c => c.kind === "mechanic" && c.name === "Burden" &&
    c.property === property && c.value === value && c.refs.length);
  const capacity = rule("carrying_capacity_formula","150 x current Strength");
  const penalty = rule("movement_modifier","1.0 below 100%, linear 1.0 to 0.0 between 100% and 200%, 0.0 at 200%+");
  if (capacity && penalty) return { perStrength:150, refs:refs([capacity,penalty]) };
}

function vitaeGuide(claims) {
  const rows = claims.filter(c => c.kind === "mechanic" && c.name === "Vitae" && c.refs.length);
  const effects = rows.filter(c => c.property === "effect");
  const recovery = rows.find(c => c.property === "recovery" && c.value === "gaining experience points");
  const indicator = rows.find(c => c.property === "indicator" && c.value === "shown only while multiplier below 1.0");
  if (recovery && indicator && effects.length && effects.every(c =>
      /^skills and max health, stamina, mana reduced by (?:same percentage as vitae loss|vitae loss percentage)$/.test(c.value)))
    return { refs:refs([...effects,recovery,indicator]) };
}

export function vitalGuide(claims) {
  const levels = {}, levelRefs = {}, costs = [];
  const formula = claims.find(c => c.kind === "attribute" && c.name === "Health" &&
    c.property === "formula" && c.value === "Endurance / 2" && c.refs.length);
  if (!formula) return;
  const rule = (name, value) => claims.find(c => c.kind === "mechanic" && c.property === "formula" &&
    c.name === name && c.value === value && c.refs.length);
  const rounding = rule("Health","Endurance x1 / 2, no additive bonus, rounded half up");
  const stamina = rule("Stamina","Endurance x1 / 1, no additive bonus");
  const endurance = claims.find(c => c.kind === "attribute" && c.name === "Stamina" &&
    c.property === "endurance" && c.value === "each point of Endurance adds one point of maximum Stamina" && c.refs.length);
  const rest = claims.find(c => c.kind === "attribute" && c.name === "Stamina" &&
    c.property === "regeneration" && c.value === "doubles crouching, triples lying down" && c.refs.length);
  const healthRest = claims.find(c => c.kind === "attribute" && c.name === "Health" &&
    c.property === "regeneration" && c.value === "slow; faster crouching, fastest lying down" && c.refs.length);
  for (const c of claims) {
    const xp = number(c.value);
    if (!Number.isSafeInteger(xp) || !c.refs.length) continue;
    if (c.kind === "mechanic") {
      const level = /^level_(\d+)_cumulative_(?:xp|experience)$/.exec(c.property);
      if (level) {
        levels[level[1]] = xp;
        levelRefs[level[1]] = c.refs;
      }
    }
    if (c.kind !== "attribute") continue;
    const rank = c.property === "total_experience_cost" ? /^Vital rank (\d+)$/.exec(c.name) :
      c.name === "secondary attribute (a vital)" && /^rank_(\d+)_total_experience$/.exec(c.property);
    if (rank && xp > 0) costs.push({ rank: +rank[1], xp, ref: c.refs[0] });
  }
  costs.sort((a,b) => a.rank - b.rank);
  if (costs.length < 2 || costs.some((r,i) => i && (r.xp <= costs[i-1].xp || r.rank <= costs[i-1].rank))) return;
  return { levels, levelRefs, costs, refs: refs([formula,rounding].filter(Boolean)),
    stamina: stamina && refs([stamina,endurance].filter(Boolean)), healing:healingGuide(claims),
    burden:burdenGuide(claims), vitae:vitaeGuide(claims), rest: rest && { refs:rest.refs },
    healthRest:healthRest && { refs:healthRest.refs } };
}

// Refresh just the rows relevant to this level at the next build review.
// The full atlas remains on the supervisor side of the page boundary.
export function lookupVitals(db, level) {
  if (!(Number.isInteger(level) && level > 1 && level <= 275)) return;
  const rows = db.prepare(`SELECT kind,name,property,value,refs FROM claim WHERE kind='attribute' OR
    (kind='skill' AND name='Healing') OR
    (kind='mechanic' AND (name IN ('Health','Stamina','Burden','Vitae') OR property IN (?,?)))`)
    .all("level_" + level + "_cumulative_xp","level_" + level + "_cumulative_experience");
  return vitalGuide(rows.map(c => ({ ...c, value: JSON.parse(c.value), refs: JSON.parse(c.refs) })));
}

// The normal scene query covers seven blocks. A character outgrowing
// its neighbourhood also needs evidence beyond that horizon. Limit this
// lookup to outdoor placements, including block-only coordinate stamps.
// The ordinary local view only includes indoor shops in immediately
// adjacent blocks. Look up exact personally verified suppliers again
// after travelling. A shop cell alone does not give us its street door.
export function lookupSuppliers(db,memory,evidence=[],now=Date.now()) {
  const rows=[];
  const query=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid)
    WHERE kind='vendor' AND via='placed' AND wcid=? AND cell=?
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`);
  for (const [key,v] of Object.entries(memory.markets || {})) {
    const match=/^shop:(\d+):(\d+)$/.exec(key);
    if (!match || !(+match[2]>0 && +match[2]<=0xffffffff && (+match[2]&65535)>=256) ||
        !(v.quote?.kitCost>0)) continue;
    const bought=v.bought>=0 && v.bought<=memory.elapsed && memory.elapsed-v.bought<21600000 && v.blocked===0;
    // A previous quote can become a lead again after another campaign
    // verifies access at this exact placement and observes kit stock.
    // Do not transfer anybody's price, route or purchase eligibility.
    const reports=evidence.filter(e=>e.wcid===+match[1] && e.basis==="observation" && e.kind==="vendor");
    const votes=k=>reports.filter(e=>e.predicate===k && e.value===+match[2]).reduce((n,e)=>n+e.samples,0);
    const retry=v.blocked===2 && v.failedAt>=v.quote.at && memory.elapsed-v.failedAt>=3600000;
    const corroborated=!bought && v.quote.at<=memory.elapsed && memory.elapsed-v.quote.at<=86400000 &&
      (v.blocked===0 || v.blocked===1 && memory.elapsed-v.failedAt>=900000 || retry) &&
      votes("openedShop")>0 && votes("openedShop")>=votes("blockedApproach") &&
      reports.some(e=>e.predicate==="stockedKits" && e.value===true) &&
      !reports.some(e=>e.predicate==="stockedKits" && e.value===false);
    if (!(bought || corroborated)) continue;
    const found=query.all(+match[1],+match[2]);
    if (found.length===1) rows.push({...found[0],supplierKey:key,corroborated,retry:retry || undefined});
  }
  // Two real purchases in an indoor shop can justify a local look
  // even when this traveller has never got through the door. Retain
  // the distinction from a personal quote or a destination for recall.
  for (const e of evidence) {
    if (!(e.predicate==="soldKitInside" && e.basis==="observation" && e.kind==="vendor" &&
        e.samples>=2 && e.until>now && e.until<=now+21600000 &&
        Number.isInteger(e.value) && e.value>0 && e.value<=0xffffffff && (e.value&65535)>=256)) continue;
    const key="shop:"+e.wcid+":"+e.value;
    const local=memory.markets?.[key];
    if (local?.quote || local?.bought!=null || local?.blocked>2 ||
        local?.blocked && !(memory.elapsed-local.failedAt>=3600000) ||
        memory.noKits?.[e.wcid]?.at>=memory.elapsed-3600000) continue;
    const found=query.all(e.wcid,e.value);
    if (found.length===1 && found[0].name===e.name)
      rows.push({...found[0],supplierKey:key,kitLead:true});
  }
  return rows;
}

export function lookupGrounds(db,level,pose) {
  if (!(level > 1 && pose?.objCellId && (pose.objCellId & 65535) <= 64)) return [];
  const x = pose.objCellId >>> 24, y = (pose.objCellId >>> 16) & 255;
  return db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,level,via FROM placement JOIN entity USING(wcid)
    WHERE kind='creature' AND level>=? AND (cell & 65535)<=64
    AND lb BETWEEN ? AND ? AND (lb & 255) BETWEEN ? AND ? AND x>=0 AND x<192 AND y>=0 AND y<192
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)
    ORDER BY lb,wcid,x,y`).all(Math.ceil(.6*level),(x-13)*256,(x+14)*256-1,y-13,y+13);
}

// Reject conflicting or unparsed admission claims. Never treat a count
// of floors, a reward tier or a quest's suggested level as a portal limit.
export function admission(rows) {
  let min = 1, max = 275;
  for (const { property, value } of rows) {
    if (property === "quest_flag_required" && /^none$/i.test(value)) continue;
    if (["removed_in","retired_in","quest_flag_required","requires","requirement"].includes(property)) return;
    if (!["level_restriction","level_requirement","min_level","max_level"].includes(property)) continue;
    if (/^(?:none|none set)$/i.test(value)) continue;
    // A historical minimum is not a second admission band. Require an
    // independent plain requirement agreeing with the current figure.
    const change = /^(\d+\+) \(lowered from (\d+)\+ in [^()]+; \2\+ added in [^()]+\)$/i.exec(value);
    if (change && property === "level_restriction" && parseInt(change[1],10) < +change[2] &&
        rows.some(c => c.property === "level_requirement" && c.value === change[1])) continue;
    const range = /^(\d+)(?:\s*(?:-|to)\s*(\d+)|\+| or higher)?$/i.exec(value);
    if (!range) return;
    if (property === "max_level") max = Math.min(max, +range[1]);
    else min = Math.max(min, +range[1]);
    if (range[2]) max = Math.min(max, +range[2]);
  }
  if (min <= max) return { min, max };
}

// Some Hub portals name an estate, not its cellar. Join the two only
// when the guide names the transfer and both placed endpoints are unique.
// A building EnvCell is a waypoint, never proof of dungeon arrival.
function buildingAccess(name, evidence, portals, hub, blocks) {
  if (!hub) return;
  const access = evidence.filter(c => c.property === "alternate_access");
  if (!access.length) return;
  const matches = access.map(c =>
    /^(.+) portal in (?:the )?([1-9]\d*)\+ section of (?:the )?(.+)$/i.exec(c.value));
  if (!matches.every(p => p && p[3] === hub.name && p[1] === matches[0][1] && p[2] === matches[0][2])) return;
  const links = portals.filter(p => p.name === matches[0][1] && p.objCellId >>> 16 === hub.lb &&
    (p.objCellId & 65535) >= 256);
  const gates = portals.filter(p => p.name === name + " Portal");
  if (links.length !== 1 || gates.length !== 1) return;
  const [gate] = gates;
  const cell = gate.objCellId & 65535;
  if (cell < 256 || cell > 65533 || blocks.has(gate.objCellId >>> 16) ||
      !(gate.x >= 0 && gate.x < 192 && gate.y >= 0 && gate.y < 192 && gate.z > 0)) return;
  return { shortcut:{ ...links[0], section:+matches[0][2] }, entrance:{ ...gate, building:true }, access };
}

export function dungeonGuide(db, claims, conflicts) {
  const guide = new Map();
  const suggestions = new Map();
  for (const c of claims) {
    if (c.kind === "quest" && c.refs.length && c.property === "suggested_level") {
      if (!suggestions.has(c.name)) suggestions.set(c.name,[]);
      suggestions.get(c.name).push(c);
    }
    if (c.kind !== "dungeon" || !c.refs.length) continue;
    if (!guide.has(c.name)) guide.set(c.name, []);
    guide.get(c.name).push(c);
  }
  // Without admission data an older atlas can still run its original
  // campaigns. Recompile it before proposing new autonomous transfers.
  if (!guide.size) return;
  const rows = db.prepare("SELECT lb,name FROM dungeon WHERE name<>''").all();
  const blocks = new Set(rows.map(r => r.lb));
  const counts = new Map();
  for (const r of rows) counts.set(r.name, (counts.get(r.name) || 0) + 1);
  const portals = db.prepare("SELECT cell objCellId,x,y,z,name,wcid,via FROM placement JOIN entity USING(wcid) WHERE kind='portal' AND via='placed' ORDER BY cell,wcid")
    .all().filter(p => !conflicts.has(p.wcid));
  const population = db.prepare("SELECT lb,wcid,name,level,count(*) n FROM placement JOIN entity USING(wcid) WHERE kind='creature' AND (cell & 65535) BETWEEN 256 AND 65533 GROUP BY lb,wcid");
  const residents = db.prepare(`SELECT cell,x,y,z,level,via FROM placement JOIN entity USING(wcid)
    WHERE lb=? AND kind='creature' AND (cell & 65535) BETWEEN 256 AND 65533`);
  // Some guides give distinct wiki and world levels. Use the world
  // placements for expected yield and the higher figure for caution
  // only when the claim explicitly identifies the same world level.
  const levels = new Map();
  for (const c of claims) {
    if (c.kind !== "creature" || !["level_world_database","level_wiki"].includes(c.property) ||
        !c.refs.length || !(number(c.value) > 0)) continue;
    if (!levels.has(c.name)) levels.set(c.name,[]);
    levels.get(c.name).push(c);
  }
  const groups = new Map();
  for (const p of population.iterate()) {
    if (!groups.has(p.lb)) groups.set(p.lb, []);
    groups.get(p.lb).push(p);
  }
  // This gem is a supported UseObject actuator, verified in both starter
  // inventories. Its WCID isn't in the ACC bot pack. Bind the *destination*
  // from claims and confirm it in game before using any of its shortcuts.
  const gem = { wcid: 49563, name: "Facility Hub Portal Gem" };
  const item = claims.filter(c => c.kind === "item" && c.name === gem.name && c.refs.length);
  const destinations = item.filter(c => c.property === "destination");
  const usage = item.find(c => c.property === "uses" && /^unlimited\b/i.test(c.value));
  const hubName = destinations.length === 1 && destinations[0].value;
  const block = (guide.get(hubName) || []).filter(c => c.property === "landblock" && /^(?:0x)?[\da-f]{4}$/i.test(c.value));
  const required = claims.find(c => c.kind === "quest" && c.name === hubName && c.property === "required_level" &&
    /^\d+ or higher\b/.test(c.value) && c.refs.length);
  const hub = block.length === 1 && usage && required ? {
    lb: parseInt(block[0].value, 16), name: hubName, min: parseInt(required.value, 10), gem,
    refs: refs([...destinations, ...block, usage, required]),
  } : null;
  const wardens = hub && guide.get(hub.name).find(c => c.property === "wardens" &&
    c.value === "Wardens give an experience bonus for each completed quest");
  if (wardens) {
    // This is evidence of a quest contact, not permission to use a
    // particular portal. The room graph and live NPC must agree too.
    hub.contacts = db.prepare(`SELECT cell objCellId,x,y,z,wcid,name FROM placement JOIN entity USING(wcid)
      WHERE lb=? AND kind='npc' AND name='Warden' AND via='placed' AND (cell & 65535) BETWEEN 256 AND 65533`)
      .all(hub.lb).filter(p => !conflicts.has(p.wcid));
    hub.contactRefs = refs([wardens]);
  }

  // Three identical display names but separate inbound portals. The
  // position type 2 destinations in ACE are 01030375, 01040375 and
  // 01050375 respectively. Each portal also has MinLevel 20.
  const blackSpawn=new Map([[0x103,7246],[0x104,7244],[0x105,7242]]);
  const sites = [];
  for (const { lb, name } of rows) {
    if (!guide.has(name) || lb === hub?.lb) continue;
    const evidence = guide.get(name);
    const den=name==="Black Spawn Den" && blackSpawn.get(lb) && counts.get(name)===3 &&
      evidence.some(p=>p.property==="landblocks" && p.value==="0103, 0104, 0105");
    if (counts.get(name)!==1 && !den) continue;
    const limits = admission(evidence);
    const group = groups.get(lb);
    if (!limits || !group?.length || group.some(p => !Number.isInteger(p.level) || p.level <= 0 || conflicts.has(p.wcid))) continue;
    const gates = portals.filter(p => p.name === name && (!den || p.wcid===blackSpawn.get(lb)));
    if (den) {
      if (gates.length!==1 || limits.max<20) continue;
      limits.min=Math.max(20,limits.min);
    }
    // In this release many placements carry only the high 16 bits.
    // Keep the original stamp for evidence. Navigation derives a real
    // LandCell from the local position before dispatching a walk.
    const entrances = gates.filter(p => (p.objCellId & 65535) <= 64 && p.x >= 0 && p.x < 192 && p.y >= 0 && p.y < 192);
    const links = gates.filter(p => p.objCellId >>> 16 === hub?.lb && (p.objCellId & 65535) >= 256);
    const indirect = !gates.length && buildingAccess(name,evidence,portals,hub,blocks);
    if (indirect) entrances.push(indirect.entrance);
    const shortcut = links.length === 1 ? links[0] : indirect?.shortcut;
    if (!entrances.length && !shortcut) continue;
    const n = group.reduce((sum,p) => sum + p.n, 0);
    const peak = Math.max(...group.map(p => p.level));
    // A linked quest can give context for a mixed population. Keep
    // this advice separate from hard admission bounds. Reject ranges
    // with multiple difficulties or incompatible recommendations.
    const related = evidence.filter(c => ["related_quest","quest"].includes(c.property));
    const advice = related.length === 1 && suggestions.get(related[0].value);
    const suggestion = advice?.length === 1 && /^([1-9]\d*)(?:\+| or higher)$/i.exec(advice[0].value);
    const recommended = suggestion ? { level:+suggestion[1], quest:advice[0].name,
      refs:refs([...related,...advice]) } : undefined;
    const differences = group.flatMap(p => {
      const rows = levels.get(p.name) || [];
      return rows.some(c => c.property === "level_world_database" && number(c.value) === p.level) &&
        rows.some(c => c.property === "level_wiki" && number(c.value) > peak)
        ? rows.filter(c => c.property === "level_wiki" || number(c.value) === p.level) : [];
    });
    const positions = n >= 4 && n <= 512 ? residents.all(lb) : [];
    const spacing = positions.length ? placementSpacing(positions) : undefined;
    // ACE portal 38154 lands at 00C1037C (z=0). The first 26 Rank
    // Moarsmen are above the descent to -42. Ves is at -54. Keep the
    // whole population for danger checks and invalidate this section
    // if the fixed placements, entrance or admission evidence changes.
    let upper;
    if (lb===0xc1 && name==="Blighted Rank Moarsman Tunnels" && gates.length===1 &&
        entrances[0]?.wcid===38154 && limits.min===15 && !differences.length && spacing &&
        positions.length===133 && group.length===2 &&
        group.some(p=>p.wcid===37421 && p.level===40 && p.n===132) &&
        group.some(p=>p.wcid===38146 && p.level===80 && p.n===1) &&
        positions.every(p=>p.level===40 || p.z<=-53)) {
      const rooms=positions.filter(p=>p.z>=-30);
      if (rooms.length===26) upper={entry:0xc1037c,minZ:-30,n:rooms.length,mean:40,peak:40,
        population:[{wcid:37421,level:40,n:rooms.length}],spacing:placementSpacing(rooms)};
    }
    sites.push({ lb, name, ...limits, n, peak, recommended, spacing, upper,
      // Keep only complete fixed groups spanning different floors. No
      // object IDs or attack targets are obtained from this estimate.
      floors: spacing && Math.max(...positions.map(p=>p.z))-Math.min(...positions.map(p=>p.z)) >= 4
        ? positions.map(p=>[p.cell,p.x,p.y,p.z,p.level]) : undefined,
      alternatePeak: differences.length ? Math.max(...differences.map(c => number(c.value))) : undefined,
      mean: group.reduce((sum,p) => sum + p.level * p.n, 0) / n,
      population: group.map(({ wcid, level, n }) => ({ wcid, level, n })),
      entrances, shortcut, refs: refs([...differences,...(indirect?.access || []),...evidence.filter(c => ["landblock","landblocks","level_restriction","min_level",
        "max_level","level_requirement","map_id","access"].includes(c.property))]) });
  }
  return { hub, sites };
}

// A static estimate for comparing destinations only. Don't interpret
// overlapping generator alternatives as a group, or an incomplete
// neighbourhood as evidence of isolation. Live rooms govern movement.
function placementSpacing(rows) {
  if (rows.some(p=>p.via !== "placed" || ![p.x,p.y,p.z].every(Number.isFinite))) return;
  const scale = new Map();
  for (const p of rows) {
    let count = 0;
    for (const q of rows) {
      if (Math.abs(p.z-q.z) > 3 || (p.x-q.x)**2+(p.y-q.y)**2 > 13**2) continue;
      if (++count >= 3) break;
    }
    const r = scale.get(p.level) ?? {level:p.level, n:0, single:0, paired:0};
    r.n++;
    if (count===1) r.single++;
    if (count===2) r.paired++;
    scale.set(p.level,r);
  }
  return [...scale.values()];
}
