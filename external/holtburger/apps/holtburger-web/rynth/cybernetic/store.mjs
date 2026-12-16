import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { findings } from "./findings.mjs";
import { progressHistory } from "./evidence.mjs";
import { replayTrail } from "./trail.js";
import { replayGrounds } from "./grounds.js";
import { replayYields } from "./yields.js";
import { replayProspects } from "./prospect.js";
import { observeMarket } from "./economy.js";

export function campaignFolder(root, id) {
  if (!/^[a-z][a-z0-9-]{0,38}$/.test(id)) throw new Error("Use a lowercase campaign ID");
  return join(root, id);
}

// A fixed tutorial choice still constrains a fresh character. Once the
// journal confirms the one-way exit it has no bearing on field decisions.
export function supportsAutonomy(config, memory) {
  return config.variant === "adaptive" &&
    (config.academy === "auto" || (config.academy === "exit" && memory?.quests?.earlyExit === true));
}

export function createCampaign(root, id, config) {
  const dir = campaignFolder(root, id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 }); // refuse reuse, including concurrent starts
  const suffix = [...randomBytes(9)].map(n => String.fromCharCode(97 + n % 26)).join("");
  const account = "hbexp" + suffix;
  const name = "Dereth " + suffix[0].toUpperCase() + suffix.slice(1);
  writeFileSync(join(dir, "login.json"), JSON.stringify({ account, password: randomBytes(12).toString("hex") }), { mode: 0o600 });
  const db = new DatabaseSync(join(dir, "campaign.sqlite"));
  db.exec(`
    CREATE TABLE campaign(config TEXT, memory TEXT, sample TEXT, owner INTEGER, paused INTEGER DEFAULT 0);
    CREATE TABLE events(seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, data TEXT);
    CREATE INDEX event_type ON events(type,seq);
    CREATE TABLE checkpoints(seq INTEGER PRIMARY KEY, time INTEGER, memory TEXT);
  `);
  db.prepare("INSERT INTO campaign(config) VALUES(?)").run(JSON.stringify({ ...config, id, name }));
  db.close();
}

function running(owner) {
  if (!owner) return false;
  try { process.kill(owner, 0); return true; }
  catch (e) { if (e.code === "ESRCH") return false; throw e; }
}

export function checkpointInterval(minutes) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60)
    throw new Error("Use --checkpoint-minutes with a whole number from 1 to 60");
  return minutes;
}

export class Store {
  constructor(root, id, checkpointMinutes = 1) {
    this.checkpointMs = checkpointInterval(checkpointMinutes) * 60000;
    this.dir = campaignFolder(root, id);
    const path = join(this.dir, "campaign.sqlite");
    statSync(path); // a typo on inspect/resume must never create an empty database
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000");
    this.pauseQuery = this.db.prepare("SELECT paused FROM campaign");
    const row = this.row();
    this.config = JSON.parse(row.config);
    this.memory = JSON.parse(row.memory);
  }
  row() { return this.db.prepare("SELECT * FROM campaign").get(); }
  get paused() { return !!this.pauseQuery.get().paused; }
  claim() {
    const login = JSON.parse(readFileSync(join(this.dir, "login.json")));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { owner, memory } = this.row();
      if (running(owner)) throw new Error("Campaign already running");
      this.memory = JSON.parse(memory);
      const lastXp = this.memory?.metrics.lastXpMs;
      if (this.config.variant === "adaptive" && this.memory && !this.memory.markets) {
        this.memory.markets = {};
        for (const { type, data } of this.db.prepare(`SELECT type, data FROM events
          WHERE type IN ('confirmed','shop-quote','outcome') AND data->>'key' LIKE 'shop:%'
          ORDER BY seq`).iterate()) observeMarket(this.memory, type, JSON.parse(data));
      }
      if (this.config.variant === "adaptive" && this.memory && this.memory.withdrawing == null) {
        // A client restart midway through recovery must not clear the
        // low-health threshold. Older controllers recorded just the edges.
        const edge = this.db.prepare(`SELECT type FROM events
          WHERE type IN ('retreat','retreat-end','death','arrival') ORDER BY seq DESC LIMIT 1`).get();
        this.memory.withdrawing = edge?.type === "retreat";
      }
      if (this.config.variant === "adaptive" && this.memory && !this.memory.yields) {
        this.memory.yields = replayYields(this.db.prepare(`SELECT type,data FROM events
          WHERE type IN ('session','xp','hunt-result','combat-yield') ORDER BY seq`).iterate());
      }
      if (this.config.variant === "adaptive" && this.memory?.quests?.earlyExit && !this.memory.prospects) {
        const rows = this.db.prepare(`SELECT type, CASE WHEN type='sample'
          THEN json_object('at',data->>'at','pose',data->'pose','hp',data->>'hp')
          ELSE data END data FROM events
          WHERE type IN ('sample','combat-yield','xp','session','death','arrival') ORDER BY seq`).iterate();
        this.memory.prospects = replayProspects(rows);
      }
      if (this.config.variant === "adaptive" && this.memory?.quests?.earlyExit && !("streetPose" in this.memory)) {
        // Recover a pre-existing shop entrance from observations. A
        // teleport or death ends continuity even in the same landblock.
        const row = this.db.prepare(`SELECT type,data->'pose' pose,data->>'at' atMs FROM events
          WHERE data->>'at'>=? AND (type IN ('death','arrival') OR (type='sample'
            AND (json_extract(data,'$.pose.objCellId') & 65535) BETWEEN 1 AND 64))
          ORDER BY seq DESC LIMIT 1`).get(this.memory.elapsed - 600000);
        this.memory.streetPose = row?.type === "sample" ? { ...JSON.parse(row.pose), at: row.atMs } : null;
      }
      if (this.config.variant === "adaptive" && this.memory && !this.memory.grounds) {
        // Migrate pre-existing checkpoints from this character's own
        // observations, keeping full snapshots out of the working set.
        const rows = this.db.prepare(`SELECT type, CASE WHEN type='sample'
          THEN json_object('at',data->>'at','pose',data->'pose','hp',data->>'hp')
          ELSE data END data FROM events WHERE type IN ('sample','activity','session','death','arrival')
          AND data->>'at'>=? ORDER BY seq`).iterate(this.memory.elapsed - 3600000);
        this.memory.grounds = replayGrounds(rows);
      }
      if (this.config.variant === "adaptive" && this.memory && !this.memory.noKits) {
        // Old stock observations have the name but lack the WCID. Pair
        // them with the immediately preceding confirmed shop opening.
        this.memory.noKits = {};
        let opened;
        for (const { type, data } of this.db.prepare(`SELECT type,data FROM events
          WHERE (type='shop-skip' OR (type='confirmed' AND data->>'kind'='shop'))
          AND data->>'at'>=? ORDER BY seq`).iterate(this.memory.elapsed - 3600000)) {
          const e = JSON.parse(data);
          if (type === "confirmed") { opened = e; continue; }
          const wcid = Number(opened?.key?.split(":")[1]);
          if (wcid && e.at - opened.at <= 5000 && e.stock && e.name && Array.isArray(e.kits)) {
            if (e.kits.length) delete this.memory.noKits[wcid];
            else this.memory.noKits[wcid] = { name: e.name, at: e.at };
          }
          opened = null;
        }
      }
      if (this.config.variant === "adaptive" && lastXp != null && !("trail" in this.memory)) {
        const rows = this.db.prepare(`SELECT type,data FROM events
          WHERE type IN ('sample','arrival','death') AND data->>'at'>=? ORDER BY seq DESC LIMIT 1025`).all(lastXp);
        this.memory.trail = rows.length > 1024 ? null : replayTrail(rows.reverse(), lastXp);
      }
      // Old journals predate the exit metric. Bring the overlay and future
      // checkpoints into agreement with the report when resuming one.
      if (this.memory?.quests.earlyExit && !this.memory.metrics.exitXp) {
        const { exitMs, exitXp } = this.summary();
        if (exitXp) Object.assign(this.memory.metrics, { exitMs, exitXp });
      }
      this.db.prepare("UPDATE campaign SET owner=?,paused=0").run(process.pid);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return login;
  }
  pause() { this.db.exec("UPDATE campaign SET paused=1"); }
  release() { this.db.prepare("UPDATE campaign SET owner=NULL WHERE owner=?").run(process.pid); }
  insert(type, data) {
    const time = Date.now();
    const seq = this.db.prepare("INSERT INTO events(time,type,data) VALUES(?,?,?)")
      .run(time, type, JSON.stringify(data)).lastInsertRowid;
    return JSON.stringify({ seq, time, type, data }) + "\n";
  }
  log(type, data) {
    appendFileSync(join(this.dir, "events.jsonl"), this.insert(type, data));
  }
  save({ memory, events, ...sample }, final = false) {
    const changed = events.length || sample.action !== this.action;
    const checkpoint = final || this.at == null || memory.elapsed - this.at >= this.checkpointMs;
    this.memory = memory;
    if (!changed && !checkpoint && memory.elapsed - this.saved < 5000) return;
    this.saved = memory.elapsed;
    this.action = sample.action;
    const json = JSON.stringify(memory);
    const lines = [];
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE campaign SET memory=?,sample=?").run(json, JSON.stringify(sample));
      if (checkpoint) {
        this.at = memory.elapsed;
        this.db.prepare("INSERT INTO checkpoints(time,memory) VALUES(?,?)").run(Date.now(), json);
      }
      for (const { type, ...data } of events) lines.push(this.insert(type, data));
      lines.push(this.insert("sample", { ...sample, at: memory.elapsed, xp: memory.lastXp, level: memory.level }));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    appendFileSync(join(this.dir, "events.jsonl"), lines.join(""));
  }
  report() {
    // Restrict output to aggregate evidence. Full diagnostics stay local.
    const query = sql => this.db.prepare(sql).all();
    const m = JSON.parse(this.row().memory);
    return {
      ...this.summary(),
      ...(m?.research && { research: findings(this.db) }),
      ...progressHistory(m?.elapsed || 0, m?.initialXp || 0, query(`SELECT type,
        CASE WHEN type='sample' THEN json_object('at',data->>'at','action',data->>'action') ELSE data END AS data
        FROM events WHERE type IN ('session','activity','xp','death','respawn','sample') ORDER BY seq`)),
      runs: query(`SELECT time, data->>'revision' revision, data->>'policy' policy,
        data->>'duration' budgetMs,data->>'budget' clock FROM events WHERE type='run' ORDER BY seq`),
      sessions: query(`SELECT type,count(*) n FROM events WHERE type IN
        ('session','disconnect','error','death','respawn','door-blocked','diagnostic') GROUP BY type`),
      decisions: query(`SELECT data->>'source' source,data->>'kind' kind,count(*) n,
        count(data->>'prior') enriched FROM events WHERE type='decision' GROUP BY source,kind`),
      actions: query(`SELECT data->>'kind' kind,type result,count(*) n FROM events WHERE
        type IN ('confirmed','unconfirmed') GROUP BY kind,type`),
      obstacles: query(`SELECT data->>'key' target, data->>'outcome' result, count(*) n,
        sum(data->>'duration') ms FROM events WHERE type='outcome' AND data->>'outcome'!='success'
        GROUP BY target,result ORDER BY ms DESC LIMIT 10`),
    };
  }
  summary() {
    const row = this.row();
    const m = JSON.parse(row.memory);
    const sample = JSON.parse(row.sample);
    const ms = m?.elapsed || 0;
    const stats = m?.metrics;
    // Recover the exit boundary from pre-metric journals as well.
    if (m?.quests.earlyExit && !stats.exitXp) {
      const order = this.db.prepare(`SELECT seq,data->>'before' xp,data->>'key' k FROM events
        WHERE type='issue' AND data->>'quest'='earlyExit' ORDER BY seq DESC LIMIT 1`).get();
      if (order) {
        const arrival = this.db.prepare(`SELECT seq,data->>'at' ms FROM events WHERE type='confirmed'
          AND seq>? AND data->>'key'=? ORDER BY seq LIMIT 1`).get(order.seq, order.k);
        const xp = arrival && this.db.prepare(`SELECT data->>'total' total FROM events
          WHERE type='xp' AND seq>? AND data->>'at'<=? ORDER BY seq LIMIT 1`).get(order.seq, arrival.ms + 3000);
        if (xp) Object.assign(stats, { exitMs: arrival.ms, exitXp: xp.total - order.xp });
      }
    }
    const net = stats && stats.xp - (stats.exitXp || 0);
    const netMs = ms - (stats?.exitMs || 0);
    return { ...this.config, running: running(row.owner), paused: !!row.paused, seconds: Math.round(ms / 1000),
      level: m?.level, ...stats, xpPerHour: ms ? Math.round(stats.xp * 3600000 / ms) : null,
      xpExcludingExit: net, xpPerHourExcludingExit: netMs > 0 ? Math.round(net * 3600000 / netMs) : null,
      stalledPercent: ms ? +(stats.stalledMs * 100 / ms).toFixed(1) : null,
      objectives: m?.quests, gapSeconds: m ? Math.floor((ms - m.progress) / 1000) : null,
      state: sample?.state, action: sample?.action, goal: sample?.goal, pose: sample?.pose, hp: sample?.hp,
      unspent: sample?.unspent, pack: sample?.pack };
  }
}

export function lookupFacts(db, ids) {
  if (!ids.length) return [];
  return db.prepare(`SELECT wcid,name,kind,level,family,difficulty,behavior,'entity' via
    FROM entity WHERE wcid IN (${ids.map(() => "?").join(",")})`).all(...ids);
}

export function localAtlas(db, cell) {
  const lb = cell >>> 16;
  const indoor = (cell & 65535) >= 256;
  const blocks = [lb];
  const adjacent = [lb];
  if (!indoor) {
    for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) {
      const bx = (lb >>> 8) + x, by = (lb & 255) + y;
      if ((x || y) && bx >= 0 && bx < 256 && by >= 0 && by < 256) {
        const id = bx * 256 + by;
        blocks.push(id);
        if (Math.abs(x) <= 1 && Math.abs(y) <= 1) adjacent.push(id);
      }
    }
  }
  return db.prepare(`SELECT cell objCellId,x,y,z,wcid,name,kind,level,family,difficulty,behavior,via
    FROM placement JOIN entity USING(wcid) WHERE lb IN (${blocks.map(() => "?").join(",")})
    AND (((cell & 65535) >= 256) = ? OR (? = 0 AND kind = 'vendor'
      AND lb IN (${adjacent.map(() => "?").join(",")})))
    ORDER BY cell,wcid,x,y`).all(...blocks, +indoor, +indoor, ...adjacent);
}
