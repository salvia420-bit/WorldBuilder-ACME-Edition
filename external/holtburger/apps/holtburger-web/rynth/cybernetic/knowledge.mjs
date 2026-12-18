// The release is immutable. Each observation is reduced to a world relation
// before leaving its journal. Sharing is scoped to a local world and source
// hashes, and never transfers eligibility, a character's XP rate or policy.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dungeonGuide, lookupGrounds, vitalGuide } from "./guide.mjs";
import { passiveLevels } from "./awareness.js";
import { surfaceGuide } from "./surface.js";
import { networkGuide } from "./network.mjs";
import { trophyGuide } from "./trophy_guide.mjs";
import { tuskerGuide } from "./tusker.js";
import { brokerGuide } from "./broker_guide.mjs";
import { staffGuide } from "./itinerary.mjs";
import { itemMagicGuide } from "./item_magic.js";
import { townGuide } from "./town_trade.js";
import { lifeMagicGuide } from "./life_magic.js";
import { rationGuide, rationVendorIds } from "./rations.js";
import { staminaGuide, staminaVendorIds } from "./stamina.js";
import { distance } from "./trail.js";
import { tile } from "./planner.js";

// A release date alone says nothing about the spawn schedule. Accept
// only an exact month with a matching creature event and one identity.
// The client still checks every sighting and every fixed placement.
export function seasonalSpawns(claims,creatures) {
  const months="January February March April May June July August September October November December".split(" ");
  const result={};
  for (const season of claims.filter(p=>p.property==="season" && months.includes(p.value) && p.refs?.length)) {
    const rows=claims.filter(p=>p.name===season.name);
    const ids=creatures.filter(p=>p.name===season.name);
    if (ids.length!==1 || rows.some(r=>r.property==="season" && r.value!==season.value)) continue;
    const event=rows.find(r=>r.kind==="creature" && r.property==="source" && r.value && r.refs?.length);
    const intro=event && rows.find(r=>r.kind==="creature" && r.property==="introduced_in" && r.refs?.length &&
      typeof r.value==="string" && r.value.startsWith(event.value+" event ("+season.value+" "));
    if (intro) result[ids[0].wcid]={month:months.indexOf(season.value)+1,
      refs:[...new Set([...season.refs,...event.refs,...intro.refs])]};
  }
  return result;
}

export const signature = sources => (sources || []).map(r => r.sha256).sort().join("/");
const identity = ({ wcid, name, kind }) => ({ wcid, name, kind });

// Startup research and the incremental feed must agree on the exact
// entrance. A death can precede its result on the same tick. Only the
// witnessed arrival survives it. Callers resolve the gate in their atlas.
export function crowdObserver() {
  let gate,entry;
  return (type,e)=>{
    if (type==="dungeon-gate") {
      gate=Number.isInteger(e.wcid) && e.wcid>0 && e.name && Number.isInteger(e.lb) ? e : null;
      entry=undefined;
    } else if (type==="arrival") {
      if (gate && Number.isInteger(e.cell) && e.cell>0 && e.cell<=0xffffffff &&
          e.cell>>>16===gate.lb && (e.cell&65535)>=256 && e.at>=gate.at && e.at-gate.at<=180000)
        entry={...gate,arrived:e.at};
      gate=undefined;
    } else if (type==="death") gate=undefined;
    else if (type==="dungeon-result") {
      const p=entry;
      gate=entry=undefined;
      if (!p || !e.entered || e.name!==p.name || e.lb!==p.lb || !(e.indoorMs>0 && e.indoorMs<=30000 &&
          e.at>=p.arrived && e.at-p.arrived<=90000 && Number.isInteger(e.crowd) && e.crowd>=4)) return;
      // A successful recall can hide a loss of half the starting health.
      // Require an unpaid visit and a matching measured loss in that case.
      const costly=e.reason==="crowded" && e.indoorKills===0 && e.indoorXp===0 &&
        e.exitHp>0 && e.landingHp>0 && e.landingHp<=.5*e.exitHp &&
        e.recallLoss>=e.exitHp-e.landingHp && e.returnMs>0;
      if (e.closeCall===true || costly) return {wcid:p.wcid,name:p.name,lb:p.lb,maximum:e.crowd};
    } else if (type==="run" || type==="session" || type==="end" || type==="disconnect" ||
        type==="dungeon-plan" || type==="dungeon-refusal") gate=entry=undefined;
  };
}

// A cursor held while comparing other pilots or consulting the world
// database can block a live writer for seconds. Finish each bounded read
// before yielding. The append-only prefix stays fixed for the whole scan.
export function* journalPages(page,after,end) {
  while (after<end) {
    const through=Math.min(end,after+512);
    yield* page.all(after,through);
    after=through;
  }
}

export function collectEvidence(root, atlas, current) {
  const now=Date.now();
  const sources = signature(atlas.prepare("SELECT * FROM source").all());
  const entities = new Map(atlas.prepare("SELECT wcid,name,kind,level FROM entity").all().map(e => [e.wcid, e]));
  const evidence = new Map();
  function note(wcid, predicate, value) {
    const subject = entities.get(wcid);
    if (!subject) return;
    const key = JSON.stringify([wcid, predicate, value]);
    if (!evidence.has(key)) evidence.set(key, { basis: "observation", ...subject, predicate, value, samples: 0 });
    evidence.get(key).samples++;
    return evidence.get(key);
  }
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === current || !/^[a-z][a-z0-9-]{0,38}$/.test(dir.name)) continue;
    const path = join(root, dir.name, "campaign.sqlite");
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='events' AND type='table'").get()) continue;
      let valid = false, order, stock, approach, gate, shop;
      const crowded=new Map(),fights=new Set(),observeCrowd=crowdObserver();
      // Only the last resolved visit per campaign votes on each approach.
      // A failed trade or an empty shelf says nothing about the doorway.
      const visits = new Map();
      const dated=db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name='time'").get();
      const end=db.prepare("SELECT MAX(seq) AS last FROM events").get().last;
      const rows = db.prepare(`SELECT type,data,${dated?"time":"NULL"} stamp FROM events NOT INDEXED
        WHERE seq>? AND seq<=? AND (type IN
        ('run','session','end','disconnect','issue','confirmed','unconfirmed','interrupted','shop-skip','inventory','combat-yield','habitat','death','xp','arrival','contract-accepted','door-blocked','dungeon-gate','dungeon-plan','dungeon-result','dungeon-refusal')
        OR (type IN ('decision','outcome') AND data->>'key' LIKE 'shop:%'))
        ORDER BY seq`);
      for (const { type, data, stamp } of journalPages(rows,0,end)) {
        const e = JSON.parse(data);
        if (type === "run") valid = !!sources && sources === signature(e.sources);
        if (!valid) continue;
        const entry=observeCrowd(type,e);
        if (entry) {
          const portal=entities.get(entry.wcid);
          if (portal?.kind==="portal" && portal.name===entry.name &&
              atlas.prepare("SELECT 1 FROM dungeon WHERE lb=? AND name=?").get(e.lb,e.name)) {
            const key=entry.wcid+":"+e.lb;
            const hazard=crowded.get(key) || note(entry.wcid,"entryCrowd",e.lb);
            crowded.set(key,hazard);
            hazard.maximum=Math.max(hazard.maximum || 0,e.crowd);
          }
        }
        if (["run","session","death","dungeon-plan","dungeon-result","arrival"].includes(type)) gate = null;
        if (["death", "run", "session", "interrupted", "unconfirmed"].includes(type)) order = stock = shop = null;
        if (["death", "run", "session", "interrupted"].includes(type)) approach = null;
        if (type === "decision") {
          shop=null;
          const id = Number(e.key.split(":")[1]), vendor = entities.get(id);
          approach = e.kind === "shop" && vendor?.kind === "vendor" && e.name === vendor.name &&
            e.key === "shop:" + id + ":" + e.objCellId &&
            atlas.prepare("SELECT 1 FROM placement WHERE wcid=? AND cell=?").get(id, e.objCellId)
            ? { id, key: e.key, cell: e.objCellId, at: e.at } : null;
        }
        if (approach && type === "door-blocked") approach.blocked = e.at;
        if (approach && type === "outcome" && e.key === approach.key) {
          if (e.outcome === "blocked" && approach.blocked === e.at && e.at >= approach.at)
            visits.set(e.key, { ...approach, predicate: "blockedApproach" });
          approach = null;
        }
        if (type === "issue") { order = e; stock = null; }
        if (type === "xp" && order && e.gain > 0) order.xp = (order.xp || 0) + e.gain;
        if (type === "arrival" && order) order.landed = true;
        if (type === "inventory" && order && e.amount === 1 && e.wcid > 0 && e.name)
          order.received = order.received === undefined ? { name: e.name, wcid: e.wcid } : null;
        if (type === "confirmed" && order) {
          const id = Number(e.key?.split(":")[1]);
          const actor = entities.get(id);
          if (e.key === order.key && e.kind === order.kind && order.sent && actor && e.at - order.at <= 20000) {
            // Migration of the two old, separately verified dialogue
            // receipts. The old journal had no structured target field.
            const legacy = { polarStart: "Polardillo", mukkirStart: "Small Fledgling Mukkir" };
            if (order.kind === "talk" && actor.kind === "npc" && Object.hasOwn(legacy, order.quest))
              note(id, "assigned", legacy[order.quest]);
            if (order.kind === "shop" && actor.kind === "vendor") {
              stock = { id, at: e.at };
              if (order.name===actor.name && order.guid && order.from?.objCellId && e.at>=order.at)
                shop={id,key:e.key,guid:order.guid,from:order.from,at:e.at};
              if (approach?.key === e.key) visits.set(e.key, { ...approach, predicate: "openedShop" });
              else if (shop?.key===e.key && shop.guid===order.guid && shop.at===e.at &&
                  shop.from.cellResolved!==false && /^shop:\d+:\d+,\d+$/.test(e.key) &&
                  /Scrivener of Item/.test(actor.name)) {
                // Outdoor counters are keyed by tile. Resolve the
                // actual interaction to a single placed scrivener.
                const placed=atlas.prepare(`SELECT cell objCellId,x,y,z FROM placement
                  WHERE wcid=? AND via='placed' AND (cell & 65535) BETWEEN 1 AND 64`).all(id)
                  .filter(p=>e.key==="shop:"+id+":"+tile(p) && distance(shop.from,p)<=6);
                if (placed.length===1)
                  visits.set(e.key,{id,cell:placed[0].objCellId,predicate:"openedShop"});
              }
            }
            // A receipt proves this counter has supplied a particular
            // item. A new visitor must get a fresh price and stock list.
            const elixir=order.wcid===2470 && e.wcid===2470 && order.stamina && e.stamina &&
              Number.isInteger(order.amount) && order.amount>0 && order.amount===e.amount &&
              order.quoted===e.quoted && e.quoted===e.spent;
            if (order.kind==="buy" && (order.wcid===628 || elixir) && e.spent>0 && shop?.key===e.key &&
                shop.id===id && shop.guid===order.guid && order.at>=shop.at &&
                e.at>=order.at && e.at-shop.at<=15000 && actor.kind==="vendor") {
              const matches=atlas.prepare(`SELECT cell objCellId,x,y,z FROM placement
                WHERE wcid=? AND via='placed' AND ((cell & 65535) BETWEEN 1 AND 64 OR cell=?)`).all(id,shop.from.objCellId)
                .filter(p=>e.key==="shop:"+id+":"+tile(p) && distance(shop.from,p)<=6);
              if (matches.length===1) {
                const cell=matches[0].objCellId;
                if ((cell&65535)>=256 && cell===shop.from.objCellId && shop.from.cellResolved!==false &&
                    Number.isSafeInteger(stamp) && stamp>0 && stamp<=now &&
                    Math.floor(stamp/3600000)+6>Math.floor(now/3600000)) {
                  const report=note(id,elixir ? "soldElixirInside":"soldKitInside",cell);
                  report.until=Math.min(report.until??Infinity,(Math.floor(stamp/3600000)+6)*3600000);
                } else if (!elixir && (cell&65535)>=1 && (cell&65535)<=64) note(id,"soldKitAt",cell);
              }
            }
            if (actor.kind === "npc" && actor.name === order.name && order.received &&
                ["exchange", "talk"].includes(order.kind))
              note(id, order.kind === "talk" ? "offers" : "exchangesFor", order.received);
            if (actor.kind === "npc" && order.kind === "give" && actor.name === order.name && e.at >= order.at) {
              if (order.landed) note(id, "transferWithArrival", true);
              if (order.xp > 0) note(id, "xpDuringTransfer", order.xp);
            }
          }
          order = null;
        }
        if (type === "shop-skip" && stock && e.at - stock.at < 5000 && e.stock > 0 &&
            entities.get(stock.id)?.name === e.name && (!e.wcid || stock.id === e.wcid) && Array.isArray(e.kits))
          note(stock.id, "stockedKits", !!e.kits.length);
        if (type === "contract-accepted" && entities.get(e.wcid)?.kind === "npc" && typeof e.target === "string")
          note(e.wcid, "assigned", e.target);
        // A level restriction belongs to a portal, not to the character
        // who appraised it. An outside entrance can have a different one.
        if (type === "dungeon-gate") {
          const portal = entities.get(e.wcid);
          gate = portal?.kind === "portal" && e.name === portal.name && Number.isInteger(e.lb) ? e : null;
          const min = e.min > 0 ? e.min : 1, max = e.max > 0 ? e.max : 275;
          if (portal?.kind === "portal" && (!e.name || e.name === portal.name) &&
              Number.isInteger(min) && Number.isInteger(max) && min <= max && (min > 1 || max < 275) &&
              atlas.prepare("SELECT 1 FROM dungeon WHERE lb=? AND name=?").get(e.lb,portal.name))
            note(e.wcid,"admission",{ min, max });
        }
        // A quest flag belongs to the individual. A matched gate check
        // and explicit refusal can suggest asking a local Warden first.
        // Never propagate a character's eligibility or a failed click.
        if (type === "dungeon-refusal" && gate && e.lb === gate.lb && e.wcid === gate.wcid &&
            e.at >= gate.at && e.at-gate.at <= 180000 && e.code === 0x474 && e.reason === "quest-required") {
          note(gate.wcid,"questGate",true);
          gate = null;
        }
        if (type === "habitat" && entities.get(e.wcid)?.kind === "creature" &&
            entities.get(e.wcid).name === e.name && Number.isInteger(e.cell) && e.cell > 0 &&
            e.cell <= 0xffffffff && (e.cell & 65535) > 0 && (e.cell & 65535) <= 64)
          note(e.wcid, "encounteredIn", e.cell);
        // Presence of a rewarding encounter transfers. Its size depends on
        // bonuses, level, group and server conditions so remains private.
        if (type === "combat-yield" && Number.isSafeInteger(e.gain) && e.gain > 0 &&
            entities.get(e.wcid)?.kind === "creature") {
          note(e.wcid, "awardedXp", true);
          // A reward can be at the end of a chase. Keep only a coarse
          // outdoor cell, with one vote per journal, creature and cell.
          // Transfer neither the XP amount nor the character's level.
          const cell=e.pose?.objCellId, key=e.wcid+"/"+cell;
          if (Number.isInteger(cell) && cell>0 && cell<=0xffffffff &&
              (cell&65535)>=1 && (cell&65535)<=64 && e.pose.cellResolved!==false &&
              Number.isSafeInteger(e.level) && e.level>0 && e.creatureLevel>0 &&
              e.creatureLevel===entities.get(e.wcid).level && !fights.has(key)) {
            note(e.wcid,"defeatedIn",cell);
            fights.add(key);
          }
        }
      }
      for (const { id, predicate, cell } of visits.values()) note(id, predicate, cell);
    } finally { db.close(); }
  }
  return [...evidence.values()];
}

const number = s => /^\d[\d,]*(?: xp| experience)?$/i.test(s) ? parseInt(s.replaceAll(",", ""), 10) : null;
const normal = s => s.toLowerCase().replaceAll("_", " ").replace(/s$/, "");
const refs = (...claims) => [...new Set(claims.flatMap(c => c.refs))];

// Compile typed edges from exact structured properties. Free text never
// becomes a command. A lead must bind to live identities at execution.
export function relationships(claims) {
  const edges = [];
  const byKind = kind => claims.filter(c => c.kind === kind && c.refs.length && typeof c.value === "string");
  const items = byKind("item"), quests = byKind("quest"), creatures = byKind("creature");
  const add = (subject, predicate, value, ...sources) =>
    edges.push({ subject, predicate, value, refs: refs(...sources), basis: "assumption" });
  for (const c of creatures) {
    if (["drops", "drop", "trophy"].includes(c.property)) add(c.name, "drops", c.value, c);
    if (["experience", "experience_world_db", "xp"].includes(c.property) && number(c.value))
      add(c.name, "listedXp", number(c.value), c);
  }
  for (const c of items) {
    if (c.property === "source" && / corpse$/.test(c.value)) add(c.value.slice(0, -7), "drops", c.name, c);
    if (c.property === "dropped_by") add(c.value, "drops", c.name, c);
    if (c.property === "sold_by") add(c.value, "sells", c.name, c);
    if (["skill", "weapon_skill", "wield_requirement", "requires", "level_requirement"].includes(c.property))
      add(c.name, "requires", c.value, c);
    if (c.property === "use") {
      const match = /^turn in to (.+?) greeter for (?:an? )?(.+)$/i.exec(c.value);
      if (match) add(c.name, "exchange", { role: match[1], product: match[2] }, c);
    }
    if (c.property === "found_in") {
      const lock = items.find(i => normal(i.name) === normal(c.value) && i.property === "opened_by");
      if (lock) add(c.name, "retrieve", { container: c.value, key: lock.value }, c, lock);
    }
    if (["returned_to", "turn_in_npc"].includes(c.property)) {
      const reward = items.find(i => i.name === c.name && i.property === "turn_in_xp") ||
        quests.find(q => normal(q.property) === normal(c.name + " to " + c.value + " xp"));
      if (reward && number(reward.value)) add(c.name, "turnIn", { npc: c.value, xp: number(reward.value) }, c, reward);
    }
  }
  for (const c of byKind("npc")) {
    const gift = /^gives (?:an? )?(.+? token) to new characters .*skip/i.exec(c.value);
    if (!gift || c.property !== "role") continue;
    const offer = items.filter(i => i.name.toLowerCase().endsWith(gift[1].toLowerCase()) &&
      i.property === "effect" && /skip the tutorial/i.test(i.value));
    if (offer.length === 1) add(c.name, "offersExit", offer[0].name, c, offer[0]);
  }
  for (const c of byKind("vendor"))
    if (["sells", "stocks", "stock"].includes(c.property)) add(c.name, "sells", c.value, c);
  for (const c of byKind("skill"))
    if (c.property === "formula") add(c.name, "dependsOn", c.value, c);
  for (const c of quests) {
    if (["start_npc", "offered_by", "given_by", "end_npc", "start_location", "requires",
      "level_restriction", "max_xp_reward", "reward", "objective", "task"].includes(c.property))
      add(c.name, c.property, c.value, c);
    const hunt = c.property === "task" && /^Kill (\d+) (.+?) and report (?:back )?to (.+)$/i.exec(c.value);
    if (hunt) add(c.name, "contract", { count: +hunt[1], target: hunt[2], npc: hunt[3] }, c);
    const count = c.property === "kill_count" ? number(c.value) :
      c.property === "task" && /^Kill (\d+) [^.]+$/i.exec(c.value)?.[1];
    if (!hunt && count && / kill task$/i.test(c.name))
      add(c.name, "contract", { count: +count, target: c.name.replace(/ kill task$/i, "") }, c);
  }
  return edges;
}

// A surface building can contain pairs on different floors. Count
// unique placements in one room, never the whole landblock or a
// generated population. The client still needs both live identities.
export function indoorPairs(db) {
  const rooms={};
  const pairs=db.prepare(`SELECT cell,e.wcid,e.name,e.level,count(*) n FROM
    (SELECT DISTINCT lb,cell,wcid,x,y,z FROM placement
      WHERE via='placed' AND (cell & 65535)>=256) p
    JOIN entity e USING(wcid) LEFT JOIN dungeon d USING(lb)
    WHERE d.name IS NULL AND e.kind='creature' AND e.level>=10 AND
      NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=e.wcid)
    GROUP BY p.cell,e.wcid HAVING count(*)>=2 ORDER BY p.cell,e.wcid`);
  for (const {cell,...row} of pairs.iterate()) (rooms[cell]??=[]).push(row);
  return rooms;
}

// Older atlases contain claims only. Look up the requested release
// page on the host without sending the entire handbook to each pilot.
export function handbook(db, slug) {
  if (!slug || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handbook'").get()) return;
  const rows=db.prepare("SELECT part,data FROM handbook WHERE slug=?").all(slug);
  if (rows.length) return Object.fromEntries(rows.map(r=>[r.part,JSON.parse(r.data)]));
}

const decodeClaim=c=>({ ...c, basis: "claim", value: JSON.parse(c.value), refs: JSON.parse(c.refs) });

export function worldModel(db, observations = []) {
  // Keep unrelated categories out of the inference rules. Exact world
  // queries below can still retrieve claims from every ACC category.
  const claims = db.prepare(`SELECT kind,name,property,value,refs FROM claim WHERE kind IN
    ('quest','vendor','item','creature','npc','skill','spell','recipe','dungeon','attribute','mechanic')`)
    .all().map(decodeClaim);
  const edges = relationships(claims);
  const catalog = db.prepare(`SELECT wcid,name,kind,level,family,difficulty,behavior FROM entity
    UNION ALL SELECT wcid,name,CASE WHEN weenie_type=20 THEN 'container' ELSE 'item' END,NULL,NULL,NULL,NULL FROM extra`).all();
  const index = new Map(catalog.map(c => [c.wcid, c]));
  const conflicts = new Set(db.prepare("SELECT wcid FROM conflict").all().map(r => r.wcid));
  const names = new Map();
  for (const entry of catalog) {
    if (!names.has(entry.name)) names.set(entry.name, []);
    names.get(entry.name).push(entry);
  }
  const unique = name => {
    const rows = (names.get(name) || []).filter(e => !conflicts.has(e.wcid));
    if (rows.length === 1) return identity(rows[0]);
  };
  const offers = [];
  for (const e of edges) {
    if (e.predicate === "exchange") {
      const input = unique(e.subject);
      if (input?.kind === "item") offers.push({ ...e, input });
    }
    if (e.predicate === "retrieve") {
      const product = unique(e.subject);
      const containers = catalog.filter(c => c.kind === "container" && c.name.endsWith(e.value.container)
        && !conflicts.has(c.wcid)).map(identity);
      if (product?.kind === "item" && containers.length) offers.push({ ...e, product, containers });
    }
    if (e.predicate === "offersExit") {
      const token = unique(e.value);
      if (token?.kind === "item") offers.push({ ...e, token });
    }
    if (e.predicate === "turnIn") {
      const input = unique(e.subject);
      const drops = edges.filter(d => d.predicate === "drops" && d.value === e.subject);
      offers.push({ ...e, refs: refs(e,...drops), input: input?.kind === "item" ? input : undefined,
        drops: [...new Set(drops.map(d => d.subject))] });
    }
  }
  const contracts = [];
  // Only confirmed assignments identify quest contacts. The shared
  // field observations can outnumber them by several thousand to one.
  const assignments=observations.filter(o=>o.predicate==="assigned");
  for (const e of edges.filter(e => e.predicate === "contract")) {
    const rows = claims.filter(c => c.kind === "quest" && c.name === e.subject);
    if (rows.some(c => ["removed_in","retired_in"].includes(c.property))) continue;
    const reward = rows.find(c => c.property === "max_xp_reward" && number(c.value));
    const levels = rows.filter(c => ["level_requirement","level_restriction","suggested_level"].includes(c.property));
    const minimum = Math.max(1, ...levels.map(c => c.value === "none" ? 1 : parseInt(c.value, 10)));
    const target = catalog.find(p => p.kind === "creature" && normal(p.name) === normal(e.value.target));
    const contacts = catalog.filter(p => p.kind === "npc" && (p.name === e.value.npc ||
      assignments.some(o => o.wcid === p.wcid && o.value === target?.name)));
    if (!reward || !target || contacts.length !== 1 || !Number.isFinite(minimum) || !(e.value.count > 0)) continue;
    const quarry = names.get(target.name).filter(p => p.kind === "creature" && !conflicts.has(p.wcid)).map(p => p.wcid);
    if (quarry.length && !conflicts.has(contacts[0].wcid))
      contracts.push({ ...e, refs: refs(e, reward, ...levels), value: { ...e.value, minimum, quarry, target: target.name,
        contact: contacts[0].wcid, npc: contacts[0].name, reward: number(reward.value),
        locations:db.prepare(`SELECT cell objCellId,x,y,z FROM placement
          WHERE wcid=? AND via='placed' AND (cell&65535) BETWEEN 1 AND 64`).all(contacts[0].wcid) } });
  }
  const listed = {};
  for (const e of edges) if (e.predicate === "listedXp") {
    const entity = unique(e.subject);
    if (entity?.kind === "creature") listed[entity.wcid] = Math.min(listed[entity.wcid] ?? Infinity, e.value);
  }
  const grounds = observations.filter(e => e.predicate === "encounteredIn" && index.has(e.wcid))
    .map(e => ({ ...index.get(e.wcid), objCellId: e.value, x: (((e.value & 65535) - 1) >> 3) * 24 + 12,
      y: ((e.value - 1) & 7) * 24 + 12, via: "observation", samples: e.samples }));
  const results=observations.filter(e=>e.predicate==="defeatedIn" && index.get(e.wcid)?.kind==="creature" &&
    !conflicts.has(e.wcid) && e.samples>0 && (e.value&65535)>=1 && (e.value&65535)<=64)
    .map(e=>({wcid:e.wcid,objCellId:e.value,x:(((e.value&65535)-1)>>3)*24+12,
      y:((e.value-1)&7)*24+12,samples:Math.min(e.samples,3)}));
  const creatures = catalog.filter(p => p.kind === "creature" &&
    Number.isInteger(p.level) && p.level > 0 && !conflicts.has(p.wcid));
  const dungeons = dungeonGuide(db, claims, conflicts);
  // A town's outdoor pair can be on top of a populated cellar whose
  // block has no separate dungeon name. Keep those forecasts separate.
  const indoorGroups={};
  const occupied=db.prepare(`SELECT p.lb,e.wcid,e.name,e.level,count(*) n
    FROM placement p JOIN entity e USING(wcid) LEFT JOIN dungeon d USING(lb)
    WHERE d.name IS NULL AND e.kind='creature' AND e.level>=10 AND p.via='placed'
    AND (p.cell & 65535)>=256 AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=e.wcid)
    GROUP BY p.lb,e.wcid HAVING count(*)>=4 ORDER BY p.lb,e.level DESC,e.wcid`);
  for (const row of occupied.all()) (indoorGroups[row.lb]??=[]).push(row);
  const stones=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name FROM placement JOIN entity USING(wcid)
    WHERE kind='lifestone' AND via='placed' AND (cell & 65535)<=64
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  const magicVendors=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid) WHERE kind='vendor' AND via='placed'
    AND (name LIKE '%Scrivener%Item%' OR name LIKE '%Archmage%' OR name LIKE '%Shopkeeper%' OR wcid IN (20217,30011))
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  const provisionVendors=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid) WHERE kind='vendor' AND via='placed'
    AND (name LIKE '%Healer%' OR name LIKE '%Apothecary%' OR wcid IN (${[...rationVendorIds,...staminaVendorIds].join(",")}))
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  const outdoorBuyers=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid) WHERE kind='vendor' AND via='placed'
    AND (cell & 65535)<=64 AND (name LIKE '%Gem Seller%' OR name LIKE '%Jeweler%' OR name LIKE '%Jeweller%')
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  const townBuyers=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid) WHERE kind='vendor' AND via='placed'
    AND (name LIKE '%Shopkeep%' OR name LIKE '%Jeweler%' OR name LIKE '%Jeweller%' OR
         name LIKE '%Gem Seller%' OR name LIKE '%Blacksmith%' OR name LIKE '%Armorer%')
    AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  dungeons.network=networkGuide(db,claims,conflicts,undefined,observations);
  // Several variants share a display name. Resolve these awards by
  // the exact template, family, level and handbook row.
  tuskerGuide(handbook(db,"creatures-tusker")?.guide,index,conflicts,dungeons.sites,listed);
  const exits=db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,via
    FROM placement JOIN entity USING(wcid) WHERE kind='portal' AND via='placed'
    AND name IN ('Surface','Surface Exit') AND NOT EXISTS(SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)`).all();
  // A Hub exit can lead to open country as well as a dungeon. Preserve
  // the stronger residents in the surrounding buffer for risk checks.
  // Planning still requires a personal, confirmed outdoor arrival.
  for (const s of dungeons.sites) {
    const [gate] = s.entrances;
    if (!s.shortcut || s.entrances.length !== 1 || gate.building) continue;
    const paths=surfaceGuide(s,exits);
    if (paths.length) s.exits=paths;
    const rows = lookupGrounds(db,2,gate).filter(p=>distance(gate,p)<=1500);
    if (rows.length) s.grounds=rows;
  }
  const dat = {
    ladders:JSON.parse(readFileSync(new URL("../spell_ladders.json",import.meta.url),"utf8")),
    spells:JSON.parse(readFileSync(new URL("../../data/spells-catalog.json",import.meta.url),"utf8")).spells,
    components:JSON.parse(readFileSync(new URL("../../data/spell-components.json",import.meta.url),"utf8")).components,
    attrs:JSON.parse(readFileSync(new URL("../../data/spell-table-attrs.json",import.meta.url),"utf8")).attrs,
    xp:JSON.parse(readFileSync(new URL("../../data/xp-tables-full.json",import.meta.url),"utf8")),
    skills:JSON.parse(readFileSync(new URL("../../data/skill-table.json",import.meta.url),"utf8")).skills
  };
  return {
    // Send only compact planning inputs across the Playwright boundary.
    rules: { offers, contracts, listed, grounds, fieldResults:results, dungeons,
      indoorGroups,indoorPairs:indoorPairs(db),
      trophies:trophyGuide(db,dungeons.sites,dungeons.network),
      staff:staffGuide(db),
      broker:brokerGuide(db,slug=>handbook(db,slug)?.guide,dungeons.network),
      stones,magicVendors,outdoorBuyers,itemMagic:itemMagicGuide(claims,dat.ladders,dat),
      trade:townGuide(dat.spells),townBuyers,
      lifeMagic:lifeMagicGuide(claims,dat),
      provisionVendors,stamina:staminaGuide(claims),rations:rationGuide(claims,dat.xp,dat.skills),
      creatureLevels:Object.fromEntries(creatures.map(p => [p.wcid,p.level])),
      passiveLevels:passiveLevels(claims,conflicts),
      creatureFacts:creatures, seasonal:seasonalSpawns(claims,creatures),
      vitals: vitalGuide(claims), evidence: observations.filter(o => !["encounteredIn","defeatedIn"].includes(o.predicate)),
      supplies: edges.filter(e => e.predicate === "sells" && /healing kit/i.test(e.value)).map(e => e.subject) },
    query(name) {
      const matches = s => typeof s === "string" && s.toLowerCase() === name.toLowerCase();
      const related = v => typeof v === "object" && v ? Object.values(v).some(related) : matches(v);
      return { facts: catalog.filter(e => matches(e.name)).map(e => ({ ...e, conflict: conflicts.has(e.wcid) })),
        locations: db.prepare(`SELECT lb,cell,x,y,z,wcid,via FROM placement JOIN entity USING(wcid)
          WHERE name=? COLLATE NOCASE`).all(name),
        dungeons: db.prepare("SELECT * FROM dungeon WHERE name=? COLLATE NOCASE").all(name),
        claims: db.prepare("SELECT * FROM claim WHERE name=? COLLATE NOCASE").all(name).map(decodeClaim),
        handbook: handbook(db,name),
        assumptions: [...edges, ...contracts].filter(e => matches(e.subject) || related(e.value)),
        observations: observations.filter(o => matches(o.name) || related(o.value)) };
    },
  };
}
