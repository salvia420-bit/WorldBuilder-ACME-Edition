// The release is immutable. Each observation is reduced to a world relation
// before leaving its journal. Sharing is scoped to a local world and source
// hashes, and never transfers eligibility, a character's XP rate or policy.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const signature = sources => (sources || []).map(r => r.sha256).sort().join("/");
const identity = ({ wcid, name, kind }) => ({ wcid, name, kind });

export function collectEvidence(root, atlas, current) {
  const sources = signature(atlas.prepare("SELECT * FROM source").all());
  const entities = new Map(atlas.prepare("SELECT wcid,name,kind FROM entity").all().map(e => [e.wcid, e]));
  const evidence = new Map();
  function note(wcid, predicate, value) {
    const subject = entities.get(wcid);
    if (!subject) return;
    const key = JSON.stringify([wcid, predicate, value]);
    if (!evidence.has(key)) evidence.set(key, { basis: "observation", ...subject, predicate, value, samples: 0 });
    evidence.get(key).samples++;
  }
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === current || !/^[a-z][a-z0-9-]{0,38}$/.test(dir.name)) continue;
    const path = join(root, dir.name, "campaign.sqlite");
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='events' AND type='table'").get()) continue;
      let valid = false, order, stock, approach;
      // Only the last resolved visit per campaign votes on each approach.
      // A failed trade or an empty shelf says nothing about the doorway.
      const visits = new Map();
      const rows = db.prepare(`SELECT type,data FROM events WHERE type IN
        ('run','session','issue','confirmed','unconfirmed','interrupted','shop-skip','inventory','combat-yield','habitat','death','xp','arrival','contract-accepted','door-blocked')
        OR (type IN ('decision','outcome') AND data->>'key' LIKE 'shop:%')
        ORDER BY seq`);
      for (const { type, data } of rows.iterate()) {
        const e = JSON.parse(data);
        if (type === "run") valid = !!sources && sources === signature(e.sources);
        if (!valid) continue;
        if (["death", "run", "session", "interrupted", "unconfirmed"].includes(type)) order = stock = null;
        if (["death", "run", "session", "interrupted"].includes(type)) approach = null;
        if (type === "decision") {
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
              if (approach?.key === e.key) visits.set(e.key, { ...approach, predicate: "openedShop" });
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
        if (type === "habitat" && entities.get(e.wcid)?.kind === "creature" &&
            entities.get(e.wcid).name === e.name && Number.isInteger(e.cell) && e.cell > 0 &&
            e.cell <= 0xffffffff && (e.cell & 65535) > 0 && (e.cell & 65535) <= 64)
          note(e.wcid, "encounteredIn", e.cell);
        // Presence of a rewarding encounter transfers. Its size depends on
        // bonuses, level, group and server conditions so remains private.
        if (type === "combat-yield" && e.gain > 0 && entities.get(e.wcid)?.kind === "creature")
          note(e.wcid, "awardedXp", true);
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

export function worldModel(db, observations = []) {
  const claims = db.prepare("SELECT kind,name,property,value,refs FROM claim").all()
    .map(c => ({ ...c, basis: "claim", value: JSON.parse(c.value), refs: JSON.parse(c.refs) }));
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
  for (const e of edges.filter(e => e.predicate === "contract")) {
    const rows = claims.filter(c => c.kind === "quest" && c.name === e.subject);
    if (rows.some(c => ["removed_in","retired_in"].includes(c.property))) continue;
    const reward = rows.find(c => c.property === "max_xp_reward" && number(c.value));
    const levels = rows.filter(c => ["level_requirement","level_restriction","suggested_level"].includes(c.property));
    const minimum = Math.max(1, ...levels.map(c => c.value === "none" ? 1 : parseInt(c.value, 10)));
    const target = catalog.find(p => p.kind === "creature" && normal(p.name) === normal(e.value.target));
    const contacts = catalog.filter(p => p.kind === "npc" && (p.name === e.value.npc ||
      observations.some(o => o.predicate === "assigned" && o.wcid === p.wcid && o.value === target?.name)));
    if (!reward || !target || contacts.length !== 1 || !Number.isFinite(minimum) || !(e.value.count > 0)) continue;
    const quarry = names.get(target.name).filter(p => p.kind === "creature" && !conflicts.has(p.wcid)).map(p => p.wcid);
    if (quarry.length && !conflicts.has(contacts[0].wcid))
      contracts.push({ ...e, refs: refs(e, reward, ...levels), value: { ...e.value, minimum, quarry, target: target.name,
        contact: contacts[0].wcid, npc: contacts[0].name, reward: number(reward.value) } });
  }
  const listed = {};
  for (const e of edges) if (e.predicate === "listedXp") {
    const entity = unique(e.subject);
    if (entity?.kind === "creature") listed[entity.wcid] = Math.min(listed[entity.wcid] ?? Infinity, e.value);
  }
  const grounds = observations.filter(e => e.predicate === "encounteredIn" && index.has(e.wcid))
    .map(e => ({ ...index.get(e.wcid), objCellId: e.value, x: (((e.value & 65535) - 1) >> 3) * 24 + 12,
      y: ((e.value - 1) & 7) * 24 + 12, via: "observation", samples: e.samples }));
  return {
    // Send only compact planning inputs across the Playwright boundary.
    rules: { offers, contracts, listed, grounds, evidence: observations.filter(o => o.predicate !== "encounteredIn"),
      supplies: edges.filter(e => e.predicate === "sells" && /healing kit/i.test(e.value)).map(e => e.subject) },
    query(name) {
      const matches = s => typeof s === "string" && s.toLowerCase() === name.toLowerCase();
      const related = v => typeof v === "object" && v ? Object.values(v).some(related) : matches(v);
      return { facts: catalog.filter(e => matches(e.name)).map(e => ({ ...e, conflict: conflicts.has(e.wcid) })),
        locations: db.prepare(`SELECT lb,cell,x,y,z,wcid,via FROM placement JOIN entity USING(wcid)
          WHERE name=? COLLATE NOCASE`).all(name),
        dungeons: db.prepare("SELECT * FROM dungeon WHERE name=? COLLATE NOCASE").all(name),
        claims: claims.filter(c => matches(c.name)),
        assumptions: [...edges, ...contracts].filter(e => matches(e.subject) || related(e.value)),
        observations: observations.filter(o => matches(o.name) || related(o.value)) };
    },
  };
}
