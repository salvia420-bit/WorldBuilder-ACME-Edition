import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { evaluate, observationsCurrent } from "./evaluate.mjs";
import { findings } from "./findings.mjs";
import { progressHistory } from "./evidence.mjs";
import { replayTrail } from "./trail.js";
import { staminaBreak } from "./readiness.js";
import { replayGrounds } from "./grounds.js";
import { replayYields } from "./yields.js";
import { replayProspects, reconsiderInterrupted, restorePrey } from "./prospect.js";
import { observeMarket } from "./economy.js";
import { replayFatigue, replayLoad, bottleChecks } from "./stamina.js";
import { streetCrossing } from "./doors.js";
import { indoorReceipt, withdrawalSample } from "./dungeons.js";
import { travelSpells } from "./item_magic.js";
import { provenReturn } from "./trophies.js";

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
  let name;
  if (config.variant !== "player") {
    const suffix = [...randomBytes(9)].map(n => String.fromCharCode(97 + n % 26)).join("");
    const account = "hbexp" + suffix;
    name = "Dereth " + suffix[0].toUpperCase() + suffix.slice(1);
    writeFileSync(join(dir, "login.json"), JSON.stringify({ account, password: randomBytes(12).toString("hex") }), { mode: 0o600 });
  }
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

// Older campaigns only retained coordinates for outdoor losses. Include
// indoor deaths too, and never spend twice against the same pair.
export function lossesSinceHealth(db) {
  return db.prepare(`SELECT data->>'at' AS at FROM events WHERE type='death' AND seq>
    COALESCE((SELECT seq FROM events WHERE type='confirmed' AND data->>'kind'='raise'
      AND data->>'key'='vitals:1' ORDER BY seq DESC LIMIT 1),0)
    ORDER BY seq DESC LIMIT 2`).all().reverse().map(r=>r.at);
}

// The journal must contain both a specific Hub receipt and the
// controller's matching outdoor position in the same session.
// Earlier clients suppressed all indoor movement during the 120 s
// post-recall shopping pause. When the journal shows the whole stop
// inside that pause without even one route choice, keep the normal
// network backoff but don't mark that particular gate inaccessible.
export function replayIdleHall(state,rows,cooldown) {
  let home,entered,stopped,plan,preparing;
  for (const {type,data} of rows) {
    const e=JSON.parse(data);
    // Older pilots closed the whole network when the wand swap
    // stopped before casting. Require the matching cancellation and
    // exact original timers so later refusals and trips take precedence.
    if (type==="magic-cancel" && preparing && e.at>=preparing.at && e.at-preparing.at<=5500 &&
        e.at-e.duration>=preparing.start && e.at-e.duration<=preparing.at &&
        e.spell===travelSpells[preparing.slot+"Recall"]?.[0] && e.spell>0) {
      const {at,wcid}=preparing,key="portal-recall:"+wcid;
      if (state.townUntil?.[wcid]===at+3600000 && state.transferAfter===at+600000 &&
          state.networkAfter===at+900000 && cooldown?.[key]===at+600000)
        state.transferAfter=state.networkAfter=state.townUntil[wcid]=cooldown[key]=e.at+120000;
    }
    preparing=undefined;
    if (type==="magic-cancel") continue;
    if (type==="session" || type==="death") plan=undefined;
    if (type==="field-transit-plan") plan=e;
    if (type==="field-transit-phase") {
      if (e.phase==="approach" && e.reason==="home") home=e;
      else if (e.phase==="hub" && e.reason==="arrival" && home?.name===e.name && e.at>=home.at)
        entered=e;
      else if (e.phase==="return" && e.reason==="blocked" && entered?.name===e.name &&
               e.at-entered.at>=55000 && e.at-home.at<120000) stopped=e;
      else home=entered=stopped=undefined;
    } else if (type==="field-transit-result") {
      if (plan?.slot && e.reason==="link-unconfirmed" && !e.reached &&
          plan.exit===e.wcid && e.wcid===plan.wcid && e.viaTown===plan.viaTown &&
          plan.lb===e.lb && e.at>=plan.at && e.at-plan.at<=12000) preparing={...e,start:plan.at,slot:plan.slot};
      // On older clients the hall position could beat the arrival
      // event. The result still names the entrance in that case.
      if (plan?.exit && e.wcid===plan.wcid && plan.exit!==e.wcid && plan.lb===e.lb &&
          e.viaTown===plan.viaTown && e.at>=plan.at && !e.reached && e.reason==="unexpected-landing" &&
          state.networkAfter===e.at+900000 && state.townUntil?.[plan.exit]===e.at+3600000)
        state.townUntil[plan.exit]=state.networkAfter;
      plan=undefined;
      if (stopped && stopped.name===e.viaTown && !e.reached && e.reason==="blocked" &&
          e.at>=stopped.at && state.networkAfter===e.at+900000 &&
          state.townUntil?.[e.wcid]===e.at+3600000) state.townUntil[e.wcid]=state.networkAfter;
      home=entered=stopped=undefined;
    } else if (type!=="decision" || entered) home=entered=stopped=undefined;
  }
}

export function replayLandings(rows) {
  const result={};
  let landed;
  for (const {type,data} of rows) {
    if (type==="arrival") {
      const {goal,cell,at}=JSON.parse(data);
      const match=/^portal:(\d+):hub$/.exec(goal);
      landed=match && (cell&65535)>0 && (cell&65535)<=64 ? { wcid:+match[1],cell,at } : undefined;
    } else {
      if (type==="dungeon-phase" && landed) {
        const e=JSON.parse(data);
        if (e.phase==="approach" && e.reason==="near-entrance" && e.at>=landed.at &&
            e.at-landed.at<=10000 && Number.isInteger(e.lb)) result[e.lb]=landed;
      }
      landed=undefined;
    }
  }
  return result;
}

// Earlier visits recorded the character's level on the plan and the
// maxima on the sheet. Join only the last completed entry to a nearby
// sample from this character. A failed transfer is not a new build.
function replayVisit(db,start,end,plan,result) {
  const visit={lb:plan.lb};
  const events=db.prepare(`SELECT type,data FROM events WHERE seq>? AND seq<? AND type IN
    ('dungeon-phase','combat-yield','death','session','run','dungeon-result') ORDER BY seq`);
  for (const {type,data} of events.iterate(start,end)) {
    if (type!=="dungeon-phase" && type!=="combat-yield") return;
    const e=JSON.parse(data);
    if (!(e.at>=plan.at && e.at<=result.at)) return;
    if (type==="combat-yield") indoorReceipt(visit,e);
    else {
      if (e.lb!==plan.lb) return;
      visit.phase=e.phase;
      if (e.phase==="inside") {
        if (visit.entry!=null) return;
        visit.entry=e.at;
      } else if (e.phase==="return") visit.exit=e.at;
    }
  }
  if (visit.exit>=visit.entry && visit.exit-visit.entry===result.indoorMs &&
      visit.encounters?.known<=result.indoorKills) return visit.encounters;
}

export function restoreDungeonBuilds(db, sites) {
  const missing = Object.entries(sites).filter(([,p]) => p.entries && (!p.build || p.recallLoss == null ||
    p.deaths===1 && p.provenReturn==null ||
    p.entries===1 && p.reason==="withdrawal" && !p.withdrawal));
  if (!missing.length) return;
  const results = db.prepare("SELECT seq,data FROM events WHERE type='dungeon-result' ORDER BY seq DESC");
  const plans = db.prepare("SELECT seq,data FROM events WHERE type='dungeon-plan' AND seq<? ORDER BY seq DESC LIMIT 1");
  const sample = db.prepare("SELECT data FROM events WHERE type='sample' AND seq<? ORDER BY seq DESC LIMIT 1");
  const pending = new Set(missing.map(([lb]) => +lb));
  for (const row of results.iterate()) {
    const result = JSON.parse(row.data);
    if (!result.entered || !pending.delete(result.lb)) continue;
    const site = sites[result.lb];
    // Only a confirmed return has landingHp. Old minima from an entire
    // hunt cannot establish how much damage came during the return.
    if (site.recallLoss == null && result.exitHp > 0 && result.landingHp > 0)
      site.recallLoss = result.recallLoss ?? Math.max(0,result.exitHp - result.landingHp);
    const match = plans.get(row.seq);
    if (!match) continue;
    const plan = JSON.parse(match.data);
    if (plan.lb !== result.lb || plan.name !== result.name || !(plan.level > 1)) continue;
    if (site.deaths===1 && site.provenReturn==null && site.build?.level===plan.level)
      site.provenReturn=provenReturn(result,site.build);
    if (site.reason==="withdrawal" && site.entries===1) {
      site.withdrawal=withdrawalSample(result);
      if (site.withdrawal)
        site.encounters ??= result.encounters ?? replayVisit(db,match.seq,row.seq,plan,result);
    }
    if (site.build) {
      if (!pending.size) break;
      continue;
    }
    const sheet = JSON.parse(sample.get(match.seq)?.data ?? "null");
    if (!(sheet?.maxHp >= plan.hp && sheet.maxStamina >= plan.stamina &&
          plan.at >= sheet.at && plan.at - sheet.at <= 15000)) continue;
    site.build = { level:plan.level, hp:sheet.maxHp, stamina:sheet.maxStamina };
    if (!pending.size) break;
  }
}

// The player's append-only journal can span many runs. Keep one row of
// counts at each ordinary checkpoint. Status is read-only, including for
// legacy saves and when another process has written a newer tail.
function interactionCounts(db,checkpoint=false) {
  if (checkpoint) db.exec(`CREATE TABLE IF NOT EXISTS player_receipts(
    id INTEGER PRIMARY KEY CHECK(id=1), through_seq INTEGER NOT NULL,
    objectives TEXT NOT NULL, rewards INTEGER NOT NULL)`);
  const exists=checkpoint || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='player_receipts'").get();
  const saved=exists && db.prepare("SELECT through_seq,objectives,rewards FROM player_receipts WHERE id=1").get();
  const through=db.prepare("SELECT seq FROM events WHERE type='confirmed' ORDER BY seq DESC LIMIT 1").get()?.seq || 0;
  const valid=saved && saved.through_seq<=through;
  const after=valid?saved.through_seq:0;
  const objectives=valid?JSON.parse(saved.objectives):{};
  let rewards=valid?saved.rewards:0;
  if (after<through) {
    // A handover counts toward rewards only with an increase during that
    // order. The preceding XP event may fall on the other side of a save.
    const rows=db.prepare(`
      SELECT a.data->>'kind' AS kind, count(*) AS n,
        sum(CASE WHEN a.data->>'kind'='give' AND EXISTS (
          SELECT 1 FROM events x WHERE x.type='xp' AND x.seq BETWEEN a.seq-64 AND a.seq-1
            AND x.data->>'contact'=1 AND x.data->>'gain'>0
            AND x.data->>'at' BETWEEN a.data->>'sent' AND a.data->>'at'
        ) THEN 1 ELSE 0 END) AS rewarded
      FROM events a WHERE a.type='confirmed' AND a.seq>? AND a.seq<=? AND a.data->>'kind' IN
        ('talk','give','open','take','retrieve','read','unlock')
      GROUP BY a.data->>'kind'`).all(after,through);
    for (const {kind,n,rewarded} of rows) {
      objectives[kind]=(objectives[kind] || 0)+n;
      rewards+=rewarded;
    }
  }
  if (checkpoint && (!valid || after!==through))
    db.prepare("INSERT OR REPLACE INTO player_receipts(id,through_seq,objectives,rewards) VALUES (1,?,?,?)")
      .run(through,JSON.stringify(objectives),rewards);
  return {objectives,rewards};
}

// The live observer already maintains the same counters as replay. Its
// pending action is censored by the next session. Bind only the completed
// model and clock to the code that produced them and the committed sample.
function experienceStamp(memory,revision,seq) {
  return createHash("sha256").update(JSON.stringify([revision,seq,memory.elapsed,
    memory.metrics.lastXpMs,memory.experience])).digest("hex");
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
  playerExperience(revision) {
    if (this.config.variant!=="player" || !revision) throw Error("Expected a player observer revision");
    this.observerRevision=revision;
    this.observedEvents=0;
    const mark=this.memory?.experience && this.db.prepare("SELECT sample->'observer' AS mark FROM campaign").get().mark;
    const saved=mark && JSON.parse(mark);
    if (saved && saved.stamp===experienceStamp(this.memory,revision,saved.seq) &&
        observationsCurrent(this.db,saved.seq)) return this.memory.experience;
    return evaluate(this.db).model;
  }
  get paused() { return !!this.pauseQuery.get().paused; }
  claim(provided) {
    const login = provided ?? JSON.parse(readFileSync(join(this.dir, "login.json")));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { owner, memory } = this.row();
      if (this.config.variant==="player") {
        // PIDs may be namespace-local or recycled. SQLite releases this lease even on a crash.
        if (this.lease) throw Error("Campaign already running");
        const lease=new DatabaseSync(join(this.dir,"lease.sqlite"));
        try { lease.exec("BEGIN EXCLUSIVE"); }
        catch { lease.close(); throw Error("Campaign already running"); }
        this.lease=lease;
      } else if (running(owner)) throw new Error("Campaign already running");
      this.memory = JSON.parse(memory);
      const lastXp = this.memory?.metrics.lastXpMs;
      if (this.config.variant === "adaptive" && this.memory)
        this.memory.lossesSinceHealth ??= lossesSinceHealth(this.db);
      if (this.config.variant === "adaptive" && this.memory?.dungeons?.sites) {
        restoreDungeonBuilds(this.db,this.memory.dungeons.sites);
        if (this.memory.dungeons.townUntil)
          replayIdleHall(this.memory.dungeons,this.db.prepare(`SELECT type,data FROM events WHERE
            type IN ('decision','session','death','field-transit-plan','field-transit-phase','field-transit-result','magic-cancel')
            ORDER BY seq DESC LIMIT 256`).all().reverse(),this.memory.cooldown);
        this.memory.dungeons.landings ??= replayLandings(this.db.prepare(`SELECT type,data FROM events
          WHERE type IN ('arrival','dungeon-phase','death','session','run','dungeon-result') ORDER BY seq`).iterate());
        if (!this.memory.returnPoint) {
          const respawn = this.db.prepare("SELECT data FROM events WHERE type='respawn' ORDER BY seq DESC LIMIT 1").get();
          if (respawn) {
            const { pose, at } = JSON.parse(respawn.data);
            if (pose?.objCellId) this.memory.returnPoint = { ...pose, at };
          }
        }
        const last = this.db.prepare("SELECT data FROM events WHERE type='stamina-rest' ORDER BY seq DESC LIMIT 1").get();
        if (last) this.memory.lastBreak = staminaBreak(JSON.parse(last.data));
        if (!this.memory.staminaDemand)
          replayFatigue(this.memory,this.db.prepare("SELECT data FROM events WHERE type='fatigue' ORDER BY seq DESC LIMIT 64").all().reverse());
        if (!this.memory.loadLows)
          replayLoad(this.memory,this.db.prepare("SELECT data FROM events WHERE type='stamina-demand' ORDER BY seq DESC LIMIT 64").all().reverse());
        // A server restart can restore a dose that the latest client
        // snapshot had already spent. Only the owner can look this up.
        this.memory.bottleChecks=bottleChecks(this.db.prepare(`SELECT memory->'supplied' AS paid
          FROM (SELECT time,memory FROM checkpoints ORDER BY seq DESC LIMIT 8)
          WHERE time BETWEEN ? AND ?`).iterate(Date.now()-7200000,Date.now()));
      }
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
      const previous = this.memory?.prospects;
      if (this.config.variant==="adaptive" && this.memory?.places) {
        let use;
        for (const {type,data} of this.db.prepare(`SELECT type,data FROM events
          WHERE type IN ('session','death','arrival','door-crossed') OR
            (type='issue' AND data->>'kind'='door') ORDER BY seq DESC LIMIT 128`).all().reverse()) {
          if (type==="door-crossed" && use) streetCrossing(this.memory,use,JSON.parse(data));
          use=type==="issue"?JSON.parse(data):undefined;
        }
      }
      if (previous?.cooldowns?.length) {
        reconsiderInterrupted(previous,this.memory.elapsed,this.db.prepare(
          "SELECT data FROM events WHERE type='journey-result' ORDER BY seq DESC LIMIT 64").all(),this.memory.level,
          this.db.prepare("SELECT data FROM events WHERE type='journey' ORDER BY seq DESC LIMIT 64").iterate());
      }
      if (previous?.places && !previous.timedPrey) {
        const rows = this.db.prepare("SELECT type,data FROM events WHERE type='combat-yield' ORDER BY seq").iterate();
        restorePrey(previous,rows);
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
      this.owner = this.lease && Number(process.env.PLAYER_SUPERVISOR) || process.pid;
      this.db.prepare("UPDATE campaign SET owner=?,paused=0").run(this.owner);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return login;
  }
  pause() { this.db.exec("UPDATE campaign SET paused=1"); }
  release() {
    this.db.prepare("UPDATE campaign SET owner=NULL WHERE owner=?").run(this.owner);
    this.lease?.close();
    this.lease=undefined;
  }
  insert(type, data) {
    const time = Date.now();
    const seq = this.db.prepare("INSERT INTO events(time,type,data) VALUES(?,?,?)")
      .run(time, type, JSON.stringify(data)).lastInsertRowid;
    return JSON.stringify({ seq, time, type, data }) + "\n";
  }
  log(type, data) {
    appendFileSync(join(this.dir, "events.jsonl"), this.insert(type, data));
  }
  save({ memory, events, emitted, skillSheet, ...sample }, final = false) {
    const changed = events.length || sample.action !== this.action;
    const checkpoint = final || this.at == null || memory.elapsed - this.at >= this.checkpointMs;
    this.memory = memory;
    if (!changed && !checkpoint && memory.elapsed - this.saved < 5000) return;
    const json = JSON.stringify(memory);
    const lines = [];
    this.db.exec("BEGIN");
    try {
      if (checkpoint) {
        this.db.prepare("INSERT INTO checkpoints(time,memory) VALUES(?,?)").run(Date.now(), json);
      }
      for (const { type, ...data } of events) lines.push(this.insert(type, data));
      lines.push(this.insert("sample", { ...sample, at: memory.elapsed, xp: memory.lastXp, level: memory.level }));
      // A queue overflow or a lost transfer permanently disqualifies
      // this session. Only replay on the next installation can reset it.
      if (this.observerRevision && emitted!==this.observedEvents+events.length)
        this.observerRevision=undefined;
      // Store the marker only on the current row, never per journal event.
      if (this.observerRevision && memory.experience) {
        const {seq}=this.db.prepare("SELECT last_insert_rowid() AS seq").get();
        sample.observer={seq,stamp:experienceStamp(memory,this.observerRevision,seq)};
      }
      if (skillSheet && this.config.variant==="player" && skillSheet.level===memory.level)
        sample.skillSheet=skillSheet;
      this.db.prepare("UPDATE campaign SET memory=?,sample=?").run(json, JSON.stringify(sample));
      if (checkpoint && this.config.variant==="player") interactionCounts(this.db,true);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.saved = memory.elapsed;
    this.observedEvents=emitted;
    this.action = sample.action;
    if (checkpoint) this.at = memory.elapsed;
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
    let objectives=m?.quests;
    if (this.config.variant==="player" && stats) {
      const counts=interactionCounts(this.db);
      objectives=counts.objectives;
      stats.rewards=counts.rewards;
    }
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
    return { ...this.config, running: !!this.lease || running(row.owner), paused: !!row.paused, seconds: Math.round(ms / 1000),
      level: m?.level, ...stats, xpPerHour: ms ? Math.round(stats.xp * 3600000 / ms) : null,
      xpExcludingExit: net, xpPerHourExcludingExit: netMs > 0 ? Math.round(net * 3600000 / netMs) : null,
      stalledPercent: ms ? +(stats.stalledMs * 100 / ms).toFixed(1) : null,
      objectives, gapSeconds: m ? Math.floor((ms - m.progress) / 1000) : null,
      ...(m?.discovery && {learning:{
        open:Object.values(m.discovery.jobs).filter(j=>j.status==="open").length,
        updates:m.discovery.updates,plans:m.discovery.plans,
        confirmedSources:Object.values(m.discovery.sources).filter(e=>e.n>=2).length,
        learnedFrames:Object.values(m.discovery.patterns).filter(p=>p.wins>=2 && p.wins>2*p.misses).length
      }}),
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
