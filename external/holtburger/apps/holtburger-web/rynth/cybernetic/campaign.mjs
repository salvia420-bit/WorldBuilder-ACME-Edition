// Run from the web app with Node >= 22.13. No account or model keys on argv.
import { chromium } from "playwright-core";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import supervisor from "../supervisor.cjs";
import { campaignFolder, Store, createCampaign, localAtlas, lookupFacts, supportsAutonomy, checkpointInterval } from "./store.mjs";
import { formatTrials, trialEvidence } from "./evidence.mjs";
import { evaluate, switchbacks } from "./evaluate.mjs";
import { openViewer, browserOptions } from "./watch.mjs";
import { watchStats } from "./watch_stats.mjs";
import { collectEvidence, worldModel } from "./knowledge.mjs";
import { routeBusy, routeFeed, routeSnapshot, routeWorld, campaigns } from "./route_feed.mjs";
import { routeModes } from "./route_policy.js";
import { landscape } from "./landscape.js";
import { lookupVitals, lookupGrounds, lookupSuppliers } from "./guide.mjs";
import { expeditionNames, itinerary, localWork } from "./itinerary.mjs";

const { positionals: [command, ...ids], values } = parseArgs({ allowPositionals: true, options: {
  minutes: { type: "string", default: "10" }, seed: { type: "string", default: "1" },
  variant: { type: "string", default: "adaptive" }, town: { type: "string", default: "Holtburg" },
  one: { type: "boolean" }, "settle-seconds": { type: "string", default: "360" },
  watch: { type: "boolean" }, headed: { type: "boolean" }, "watch-port": { type: "string", default: "8770" },
  focus: { type: "boolean" },
  dashboard: { type: "boolean" },
  autonomous: { type: "boolean" },
  protocol: { type: "boolean" },
  "checkpoint-minutes": { type: "string", default: "1" },
  inset: { type: "boolean" },
  wasm: { type: "string" },
  learning: { type: "string", default: "off" },
  routes: { type: "string" },
  "route-epoch": { type: "string", default:"1" },
  outfit: { type: "string", default: "off" },
  expedition: { type: "string" },
  "town-tasks": { type: "boolean" },
  through: { type: "string" },
  profession: { type: "string" }, academy: { type: "string", default: "auto" },
}});
const root = process.env.DERETH_HOME || join(homedir(), ".local", "share", "dereth");
const duration = Number(values.minutes) * 60000;
const checkpointMinutes = checkpointInterval(Number(values["checkpoint-minutes"]));
const settle = Number(values["settle-seconds"]) * 1000;
const render = !!(values.watch || values.headed);
const watchPort = Number(values["watch-port"]);
const viewport = values.dashboard ? { width: 1472, height: 828 } : values.focus ? { width: 1920, height: 1080 } :
  values.inset ? { width: 640, height: 360 } : { width: 1280, height: 720 };
const variants = ["baseline", "explore", "atlas", "adaptive"];
const git = args => execFileSync("git", args, { encoding: "utf8" }).trim();

class ElevatedAccount extends Error {}

function policyDigest() {
  const base = fileURLToPath(new URL(".", import.meta.url));
  const hash = createHash("sha256");
  const dependencies = ["../bot.js", "../webhost.js", "../loot_loop.js", "../combat_loop.js", "../indoor_router.js", "../supervisor.cjs",
    "../spell_ladders.json", "../skill_cap.js", "../buff_families.js", "../buff_loop.js",
    "../../data/spells-catalog.json", "../../data/spell-components.json", "../../plugins/character-creation.js",
    "../../data/spell-table-attrs.json", "../../data/skill-table.json", "../../data/xp-tables-full.json",
    "../../plugins/commerce_logic.js", "../vt/support/inventory_mgr.js", "../vt/support/consumables.js",
    "../vt/support/supplies.js", "../../app/landblock_stream.js", "../../app/terrain_water.js"];
  for (const file of [...readdirSync(base).filter(f => /\.(m?js|py)$/.test(f) || f === "protocol.html").sort(), ...dependencies])
    hash.update(file).update(readFileSync(join(base, file)));
  return hash.digest("hex");
}

function revision() {
  const policy = policyDigest();
  try { return { revision: git(["rev-parse", "HEAD"]), dirty: !!git(["status", "--porcelain"]), policy }; }
  catch { return { policy }; }
}

async function enter(page, login, config) {
  const url = new URL(supervisor.bootUrl({ account: "", password: "", autoSpawn: "0" }));
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Campaigns require a local web client");
  const modulePath = new URL("pkg/holtburger_web_bg.wasm", url).pathname;
  if (values.protocol) url.pathname = new URL("rynth/cybernetic/protocol.html", url).pathname;
  // Supply the login to the client after navigation so it cannot appear
  // in the HTTP server's request log. No persistent browser profile.
  url.searchParams.delete("account");
  url.searchParams.delete("password");
  await page.addInitScript(({ destination, account, password }) => {
    if (window !== top || location.origin + location.pathname !== destination) return;
    localStorage.setItem("holtburger.lastAccount", account);
    sessionStorage.setItem("hbAutoLoginPassword", password);
  }, { destination: url.origin + url.pathname, ...login });
  if (render) {
    url.searchParams.delete("nullRender");
    url.searchParams.set("renderer", "3d");
    url.searchParams.set("quality", values.inset ? "low" : values.focus ? "mid" : "high");
    if (values.watch) {
      // Bound rendering work to the video rate and keep the scene readable
      // through the server's night cycle. Only the client sky is pinned.
      // Use the foreground refresh clock for the 60 Hz capture. A
      // second 60 Hz timer can unnecessarily skip every other refresh.
      url.searchParams.set("targetFps", values.focus ? "0" : values.inset ? "12" : "30");
      url.searchParams.set("skytime", "10");
      if (values.dashboard) {
        // Four concurrent campaigns share the machine. A long outdoor
        // walk followed by the hall used over 6 GiB in two Chrome
        // processes. Retain the visible neighbourhood plus a perimeter
        // for diagonal motion, and let distant terrain fill the horizon.
        url.searchParams.set("pvsRingRadius", "2");
        url.searchParams.set("lbCap", "48");
        url.searchParams.set("entityReapRadius", "4");
        url.searchParams.set("maxLiveGeom", "4200");
        url.searchParams.set("warmParkBudgetMb", "64");
        url.searchParams.set("farRadius", "5");
      }
    }
    url.searchParams.set("adaptiveRes", "off");
    url.searchParams.set("renderScale", "1");
  } else url.searchParams.set("renderOnDemand", "1");
  // An isolated, offline browser context for every experiment.
  let servedModule = false;
  await page.route("**/*", route => {
    const target = new URL(route.request().url());
    if (target.origin !== url.origin) return route.abort();
    if (wasm && target.pathname === modulePath && route.request().method() === "GET") {
      servedModule = true;
      return route.fulfill({ contentType: "application/wasm", body: wasm });
    }
    const headers = route.request().headers();
    delete headers.referer;
    return route.continue({ headers });
  });
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  if (values.protocol) await page.evaluate(async () => {
    const client = await import("/apps/holtburger-web/rynth/cybernetic/protocol.js");
    await client.connect(localStorage.getItem("holtburger.lastAccount"), sessionStorage.getItem("hbAutoLoginPassword"));
  });
  await page.waitForFunction(() => window.__sessionHandle?.canCreateCharacter &&
    ["char-list-ready", "ready"].includes(window.__bootState), null, { timeout: 60000 });
  if (wasm && !servedModule) throw new Error("The selected WebAssembly module was not requested");
  await page.evaluate(async cfg => {
    const h = window.__sessionHandle;
    window.__roster = () => h.characterList().map(c => {
      try { return { id: c.id, name: c.name }; } finally { c.free(); }
    });
    if (!window.__roster().length) {
      const mod = await import("/apps/holtburger-web/rynth/cybernetic/character.js");
      mod.createStarter(h, cfg.name, cfg);
    }
  }, config);
  await page.waitForFunction(() => window.__roster().length);
  await page.evaluate(async name => {
    const list = window.__roster();
    if (list.length !== 1 || list[0].name !== name) throw new Error("Unexpected character on campaign account");
    const { observeLoginSkills } = await import("/apps/holtburger-web/rynth/webhost.js");
    const handle = window.__sessionHandle;
    const read = observeLoginSkills(handle);
    const until = performance.now() + 15000;
    const id = setInterval(() => {
      if (window.__rh || window.__sessionHandle !== handle || performance.now() > until) clearInterval(id);
      else read();
    }, 50);
    window.__sessionHandle.selectCharacter(list[0].id);
  }, config.name);
  for (let i = 0; i < 120; i++) {
    if ((await supervisor.pollTrulyInWorld(page)).ok) {
      const elevated = await page.evaluate(() => {
        const h = window.__sessionHandle;
        return [44, 46, 47].some(id => h.objectBoolProperty?.(h.playerGuid?.(), id));
      });
      if (elevated) throw new ElevatedAccount("Campaign account is privileged. Check the local ACE bootstrap.");
      return;
    }
    await sleep(500);
  }
  throw new Error("No in-world pose");
}

// Campaign memory can contain ten thousand visited places. Transport
// the same JSON the store persists in one string so Playwright need
// not walk and annotate every nested object on every observation.
async function readSample(page,final=false) {
  const json=await page.evaluate(stop=>{
    if (stop) window.__bot?.control?.stop({persist:false});
    return JSON.stringify(window.__bot?.cybernetic?.sample());
  },final);
  return json && JSON.parse(json);
}

async function run(store) {
  const autonomous = values.autonomous || store.config.autonomous;
  if (autonomous && (!supportsAutonomy(store.config, store.memory) ||
      values.expedition || values["town-tasks"])) throw new Error("Autonomous campaigns choose their own tasks");
  const learning = autonomous ? "active" : values.learning;
  const routeMode = values.routes || (autonomous ? "shadow" : "off");
  const routeEpoch = values["route-epoch"];
  if (!routeModes.includes(routeMode) || !autonomous && routeMode!=="off" || !/^[a-zA-Z0-9_-]{1,32}$/.test(routeEpoch))
    throw new Error("Use --routes "+routeModes.join("|")+" with an autonomous campaign and a short --route-epoch");
  const outfit = autonomous ? "auto" : values.outfit;
  if (values.outfit !== "off" && store.config.variant !== "adaptive")
    throw new Error("Outfit assessment requires the adaptive variant");
  if (learning !== "off" && store.config.variant !== "adaptive")
    throw new Error("Learning requires the adaptive variant");
  const atlas = ["atlas", "adaptive"].includes(store.config.variant)
    ? new DatabaseSync(join(root, "world.sqlite"), { readOnly: true }) : null;
  if (values.expedition && store.config.variant !== "adaptive") throw new Error("Expeditions require adaptive");
  if (values.expedition === "necklace" && store.config.town !== "Sanamar")
    throw new Error("The Missing Necklace starts in Sanamar");
  const expedition = values.expedition && { ...itinerary(atlas, values.expedition), run: Date.now() };
  if (values["town-tasks"] && store.config.variant !== "adaptive") throw new Error("Town tasks require adaptive");
  const townTasks = values["town-tasks"] && localWork(atlas, store.config.town);
  const exitClaim = atlas?.prepare(`SELECT value,refs FROM claim
    WHERE kind='item' AND name='Academy Exit Token' COLLATE NOCASE AND property='effect'`).get();
  const exitRefs = exitClaim && /skip the tutorial/i.test(JSON.parse(exitClaim.value))
    ? JSON.parse(exitClaim.refs) : null;
  const research = autonomous ? worldModel(atlas, collectEvidence(root, atlas, store.config.id)).rules : null;
  const encounters=join(root,"encounters.tsv");
  if (research && existsSync(encounters))
    research.landscape=landscape(readFileSync(encounters,"utf8"),research.creatureLevels);
  const routeFeedMs=12*3600000;
  let feed;
  if (routeMode!=="off") {
    try {
      feed=routeFeed(root,campaigns(root),{...routeWorld(atlas),detail:false});
      feed.refresh(Date.now()-routeFeedMs);
    } catch (e) {
      console.error("Route history unavailable. Continuing with ordinary choices.");
      if (!routeBusy(e)) feed=undefined;
    }
  }
  const login = store.claim();
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const deadline = Date.now() + duration;
  // A single run budgets wall time, including boot. A series gives
  // each variant the same measured in-world budget across resumptions.
  const series = command === "series";
  const done = () => stopping || store.paused || (series
    ? (store.memory?.elapsed || 0) >= duration : Date.now() >= deadline);
  let browser, viewer;
  try {
    if (values.watch) {
      const origin = new URL(supervisor.bootUrl({ account: "", password: "" })).origin;
      viewer = await openViewer(watchPort, origin, values.inset, values.focus,
        values.dashboard ? watchStats(store.db,atlas) : undefined);
      console.error("Local gameplay viewer " + viewer.url);
    }
    const learningStart = store.memory?.elapsed || 0;
    store.log("run", { ...revision(), duration, budget: series ? "played" : "wall", learning, learningStart, outfit, autonomous: !!autonomous,
      routes:feed ? routeMode : "off",routeEpoch,
      knowledge: research && { offers: research.offers.length, contracts: research.contracts.length,
        observations: research.evidence.length, grounds: research.grounds.length, encounters: research.landscape?.points,
        doorOpeners: research.landscape && Object.keys(research.landscape.doorRange).length,
        dungeons: research.dungeons?.sites.length, vitalCosts: research.vitals?.costs.length },
      expedition: expedition?.id, townTasks: !!townTasks,
      render, protocol: !!values.protocol, checkpointMinutes, watch: !!viewer, config: store.config, sources: atlas?.prepare("SELECT * FROM source").all() });
    let failures = 0;
    while (!done()) {
      let page, watchdog;
      try {
        if (!browser?.isConnected()) browser = await chromium.launch(browserOptions(render, values.headed, values.focus));
        page = await browser.newPage({ serviceWorkers: "block", viewport });
        if (values.focus) await page.bringToFront();
        const magic=research?.itemMagic;
        const starterMagic=store.config.adaptiveStarter && magic ? {skill:magic.skill,cost:magic.cost} : undefined;
        await enter(page, login, {...store.config,starterMagic});
        if (done()) break;
        const initialCell = await page.evaluate(() => {
          const pose = window.__sessionHandle.getLocalPlayerPose();
          try { return pose.landblockId >>> 0; } finally { pose.free(); }
        });
        await supervisor.installBot(page, { controller: "cybernetic", campaign: {
          atlas: atlas && initialCell ? localAtlas(atlas, initialCell) : [],
          ...store.config, exitRefs, outfit, research, refreshGrounds: !!research?.vitals,
          routeMode:feed ? routeMode : "off",
          expedition, townTasks, memory: store.memory ?? undefined,
          // Rebuild from this character's completed observations only.
          // Also covers time played with an earlier controller or learning off.
          learning, learningStart, experience: learning === "off" ? undefined : evaluate(store.db).model,
        } });
        // installBot returns before the first 10 Hz snapshot. Health checks
        // are meaningful only after the host has observed the player.
        await page.waitForFunction(() => window.__rh?.snap?.pose && window.__rh.snap.isPlayerReady,
          null, { polling: 250, timeout: 30000 });
        await page.evaluate(() => {
          if (window.__bot.ai || !window.__bot.cybernetic || !window.__bot.vt)
            throw new Error("Controller or VT layer missing");
        });
        // Long trials can reload after a source change. Record the
        // controller at each successful installation, including retries.
        store.log("controller-build", { at: store.memory?.elapsed || 0, policy: policyDigest(), wasmSha256 });
        let region, lastLog = 0, lastHealth = 0, nextCapture = 0, assessedLevel, nextCheck = 0;
        let played = -1, advanced = Date.now(), lastRoutes=-Infinity, revisionSeen;
        // page.evaluate has no timeout. A wedged renderer must not prevent
        // the supervisor from closing the page and resuming the checkpoint.
        watchdog = setTimeout(() => page.close().catch(() => {}), 60000);
        while (!done()) {
          watchdog.refresh();
          if (viewer && !viewer.connected && Date.now() >= nextCapture) {
            nextCapture = Date.now() + 30000;
            try {
              const video = await viewer.attach(page);
              store.log("video", video);
              console.error("Gameplay renderer " + video.renderer);
            } catch {
              // An encoder failure should not disconnect a healthy player.
              console.error("Canvas capture unavailable, retrying in 30 seconds");
              store.log("video-unavailable", {});
            }
          }
          const { query, needsGrounds, routeRevision, ...sample } = await readSample(page);
          if (atlas && query.length) {
            await page.evaluate(({ query, facts }) => window.__bot.cybernetic.setFacts(query, facts),
              { query, facts: lookupFacts(atlas, query) });
          }
          const { level, elapsed } = sample.memory;
          const cell = sample.pose?.objCellId;
          if (research?.vitals && level > 1) {
            const due = level !== assessedLevel || elapsed >= nextCheck ||
              sample.events.some(e => e.type === "dungeon-result" || e.type === "death");
            if (due || needsGrounds) {
              const guide = due ? lookupVitals(atlas,level) : undefined;
              const grounds = lookupGrounds(atlas,level,sample.pose);
              const suppliers = guide ? lookupSuppliers(atlas,sample.memory,research.evidence) : undefined;
              await page.evaluate(payload => window.__bot.cybernetic.setVitals(payload),
                { level, cell, guide, grounds, suppliers });
            }
            if (due) {
              assessedLevel = level;
              nextCheck = elapsed + 120000;
            }
          }
          store.save(sample);
          if (feed && level>1 && (elapsed-lastRoutes>=15000 || routeRevision!==revisionSeen)) {
            let routes;
            try {
              const time=Date.now();
              const journals=feed.refresh(time-routeFeedMs,time);
              routes=routeSnapshot(journals,store.config.id,{time:time+1,epoch:routeEpoch,at:elapsed});
            } catch (e) {
              // Clear the snapshot now. A busy journal can resume at
              // its last processed sequence on the next normal refresh.
              const retry=routeBusy(e);
              store.log("route-unavailable",{at:elapsed,retry});
              if (!retry) feed=undefined;
            }
            await page.evaluate(payload=>window.__bot.cybernetic.setRoutes(payload),{routes,revision:routeRevision});
            lastRoutes=elapsed;
            revisionSeen=routeRevision;
          }
          viewer?.update(sample);
          if (sample.held) { store.pause(); break; }
          if (played !== sample.memory.elapsed) {
            played = sample.memory.elapsed;
            advanced = Date.now();
          } else if (Date.now() - advanced > (["level", "vitals"].includes(sample.hold) ? 30000 : 120000))
            throw new Error("Controller clock stopped during " + (sample.hold || "play"));
          if (sample.refresh) {
            store.log("refresh", { at: played, reason: sample.refreshReason || "persistent stagnation" });
            break;
          }
          const next = (cell >>> 16) * 2 + Number((cell & 65535) >= 256);
          if (atlas && cell && next !== region) {
            await page.evaluate(rows => window.__bot.cybernetic.setAtlas(rows), localAtlas(atlas, cell));
            region = next;
          }
          if (Date.now() - lastLog >= 30000) {
            console.log(JSON.stringify(store.summary()));
            lastLog = Date.now();
          }
          if (Date.now() - lastHealth >= 5000) {
            lastHealth = Date.now();
            const h = await supervisor.health(page);
            if (!h.alive || h.snapAge > 8000 || h.linkAgeMs > 45000 || h.reattached)
              throw new Error("Stale or replaced game session");
            failures = 0;
          }
          await sleep(1000);
        }
      } catch (e) {
        // Never persist login URLs, credentials or arbitrary client chat.
        const reason = e.message.split("\n")[0].split("?")[0].slice(0, 180);
        store.log("disconnect", { reason });
        console.warn(reason);
        if (e instanceof ElevatedAccount) {
          store.pause();
          throw e;
        }
        if (++failures >= 4) throw new Error("Repeated boot failures. Resume after fixing the local stack.");
      } finally {
        clearTimeout(watchdog);
        if (page && !page.isClosed()) {
          const sample = await readSample(page,true).catch(() => null);
          if (sample) store.save(sample, true);
          await supervisor.retirePage(page);
        }
      }
      if (!done()) for (let i = 0; i < 20 && !done(); i++) await sleep(1000);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await browser?.close().catch(() => {});
    viewer?.close();
    store.release();
    store.log("end", store.summary());
    console.log(JSON.stringify(store.summary()));
    atlas?.close();
  }
  return stopping || store.paused;
}

const commands = ["world", "start", "resume", "pause", "inspect", "report", "evaluate", "compare", "evidence", "series"];
if (!ids.length || !commands.includes(command) || (!["compare", "evidence"].includes(command) && ids.length !== 1)) {
  throw new Error("campaign.mjs world NAME, start|resume|pause|inspect|report|evaluate ID, series PREFIX, or compare|evidence ID ID ...");
}
if (!["off", "shadow", "active", "switchback"].includes(values.learning) ||
    (values.learning !== "off" && (command === "series" || (command === "start" && values.variant !== "adaptive"))))
  throw new Error("Use --learning off|shadow|active|switchback on an adaptive campaign");
if (!Number.isInteger(watchPort) || watchPort < 1 || watchPort > 65535) throw new Error("Invalid watch port");
if (values.autonomous && (!["start","resume"].includes(command) || values.expedition || values["town-tasks"] ||
    values.variant !== "adaptive" || values.academy !== "auto"))
  throw new Error("Use --autonomous on an adaptive start or resume without a prescribed route");
if (values.protocol && render) throw new Error("Protocol mode cannot render video");
if (values.inset && !values.watch) throw new Error("--inset requires --watch");
if (values.focus && (!values.watch || values.inset)) throw new Error("--focus requires --watch without --inset");
if (values.dashboard && !values.focus) throw new Error("--dashboard requires --watch --focus");
if (values["town-tasks"] && (values.expedition || !["start", "resume"].includes(command) ||
    (command === "start" && (values.variant !== "adaptive" || !["Sanamar", "Holtburg"].includes(values.town)))))
  throw new Error("Use --town-tasks on an adaptive Sanamar or Holtburg run without an expedition");
if (values.expedition != null && (!expeditionNames.includes(values.expedition) ||
    !["start", "resume"].includes(command) || (command === "start" && values.variant !== "adaptive")))
  throw new Error("Choose a known expedition on an adaptive start or resume");
if (!["off", "survey", "auto"].includes(values.outfit) || (values.outfit !== "off" &&
    (!["start", "resume"].includes(command) || (command === "start" && values.variant !== "adaptive"))))
  throw new Error("Use --outfit off|survey|auto on an adaptive campaign");
const through = values.through == null ? Infinity : Number(values.through) * 1000;
if (values.through != null && (command !== "evaluate" || !Number.isFinite(through) || through < 0))
  throw new Error("Use --through with a nonnegative number of played seconds on evaluate");
if (!Number.isFinite(settle) || settle < 0 || !["auto", "train", "exit"].includes(values.academy) || !variants.includes(values.variant) ||
    !(duration > 0 && Number.isFinite(duration)) || !Number.isSafeInteger(+values.seed))
  throw new Error("Invalid academy, variant, duration or seed");

// A single browser can try a compatible rebuilt module without changing
// the served package or disrupting another character in the same world.
const wasm = values.wasm && readFileSync(values.wasm);
if (wasm && !WebAssembly.validate(wasm)) throw new Error("Invalid WebAssembly module");
const wasmSha256 = wasm ? createHash("sha256").update(wasm).digest("hex") : undefined;
const config = { seed: +values.seed, variant: values.variant, town: values.town,
  profession: values.profession ?? "Soldier", academy: values.academy,
  ...(values.autonomous && { autonomous: true }),
  ...(values.autonomous && values.profession==null && {adaptiveStarter:true}) };
if (command === "world") {
  const atlas = new DatabaseSync(join(root, "world.sqlite"), { readOnly: true });
  try { console.log(JSON.stringify(worldModel(atlas, collectEvidence(root, atlas)).query(ids[0]), null, 2)); }
  finally { atlas.close(); }
} else if (command === "evidence") {
  const sources = [];
  const trials = ids.map(id => {
    const store = new Store(root, id);
    try { return trialEvidence(store, sources); }
    finally { store.db.close(); }
  });
  console.log(formatTrials(sources, trials));
} else if (command === "series") {
  const prefix = ids[0];
  campaignFolder(root, prefix + "-adaptive");
  if (!existsSync(join(root, "world.sqlite"))) throw new Error("Compile world.sqlite before a series");
  // Rotate the order across seeds. No simultaneous characters compete for
  // the same spawns. Repeating a series resumes only its unfinished trials.
  let previousEnd = 0;
  for (let i = 0; i < variants.length; i++) {
    const variant = variants[((config.seed - 1 + i) >>> 0) % variants.length];
    const id = prefix + "-" + variant;
    const expected = { ...config, variant, series: prefix };
    if (!existsSync(campaignFolder(root, id))) createCampaign(root, id, expected);
    const store = new Store(root, id, checkpointMinutes);
    try {
      if (Object.keys(expected).some(k => store.config[k] !== expected[k]))
        throw new Error("Campaign settings differ. Use a new series prefix.");
      if ((store.memory?.elapsed || 0) >= duration) {
        console.log(JSON.stringify(store.summary()));
      } else {
        // ACE can retain a previous observer on indoor doors until the
        // landblock unloads. Separate accounts alone did not isolate trials.
        const waitMs = previousEnd + settle - Date.now();
        if (previousEnd && waitMs > 0 && !store.memory) {
          console.log(JSON.stringify({ waitingFor: id, waitMs }));
          store.claim();
          try {
            while (Date.now() < previousEnd + settle && !store.paused)
              await sleep(Math.min(1000, previousEnd + settle - Date.now()));
            if (store.paused) break;
          } finally { store.release(); }
        }
        if (await run(store) || values.one) break;
      }
      previousEnd = store.db.prepare("SELECT max(time) t FROM events WHERE type='end'").get().t || 0;
    } finally { store.db.close(); }
  }
} else {
  if (command === "start") createCampaign(root, ids[0], config);
  for (const id of ids) {
    const store = new Store(root, id, checkpointMinutes);
    try {
      if (command === "pause") store.pause();
      if (command === "start" || command === "resume") await run(store);
      else if (command === "evaluate") console.log(JSON.stringify({ ...evaluate(store.db, through).summary,
        switchbacks: through === Infinity ? switchbacks(store.db) : undefined }));
      else console.log(JSON.stringify(command === "report" ? store.report() : store.summary()));
    } finally { store.db.close(); }
  }
}
