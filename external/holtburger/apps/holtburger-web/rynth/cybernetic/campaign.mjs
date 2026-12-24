// Run from the web app with Node >= 22.13. No account or model keys on argv.
import { chromium } from "playwright-core";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readPlayer } from "./profile.mjs";
import { finishPlayerLogout } from "./player_logout.js";
import supervisor from "../supervisor.cjs";
import { Store, createCampaign, checkpointInterval } from "./store.mjs";
import { evaluate, switchbacks } from "./evaluate.mjs";
import { openViewer, browserOptions, browserReserve, awaitHost } from "./watch.mjs";
import { watchStats } from "./watch_stats.mjs";
const { positionals: [command, ...ids], values } = parseArgs({ allowPositionals: true, options: {
  minutes: { type: "string", default: "10" },
  profile: { type: "string" }, login: { type: "string" },
  watch: { type: "boolean" }, headed: { type: "boolean" }, "watch-port": { type: "string", default: "8770" },
  focus: { type: "boolean" },
  dashboard: { type: "boolean" },
  wire: { type: "boolean" },
  protocol: { type: "boolean" },
  "checkpoint-minutes": { type: "string", default: "1" },
  inset: { type: "boolean" },
  through: { type: "string" },
}});
if (values.wire) {
  values.watch = values.focus = values.dashboard = true;
  if (values.headed || values.inset || values.protocol) throw new Error("Wire uses a single headless camera");
}
const root = process.env.DERETH_HOME || join(homedir(), ".local", "share", "dereth");
const duration = Number(values.minutes) * 60000;
const checkpointMinutes = checkpointInterval(Number(values["checkpoint-minutes"]));
const render = !!(values.watch || values.headed);
const watchPort = Number(values["watch-port"]);
const viewport = values.wire ? { width: 736, height: 414 } :
  values.dashboard ? { width: 1472, height: 828 } : values.focus ? { width: 1920, height: 1080 } :
  values.inset ? { width: 640, height: 360 } : { width: 1280, height: 720 };
class ElevatedAccount extends Error {}

function observerRevision() {
  const hash=createHash("sha256");
  for (const file of ["learning.js","evaluate.mjs","player_controller.js"])
    hash.update(file).update(readFileSync(new URL(file,import.meta.url)));
  return hash.digest("hex");
}

function policyDigest() {
  const base = fileURLToPath(new URL(".", import.meta.url));
  const hash = createHash("sha256");
  const files = ["../bot.js","../webhost.js","../loot_loop.js","../combat_loop.js",
    "player_training.js","player_growth.js","player_treatment.js","player_economy.js","player_risk.js",
    "player_expeditions.js","player_supply.js","player_strategy.js","player_costs.js","player_returns.js",
    "player_challenge.js","player_path.js","protocol_collision.js",
    "../indoor_router.js","../supervisor.cjs","../router.js","../kernel.js","../nav_frame.js",
    "player_signals.js","player_weapons.js","player_reserve.js","player_motion.js","player_encounters.js","player_field.js","player_visits.js","player_portals.js",
    "player_transfers.js","../../plugins/stance-toggle.js",
    "player_book.js","player_magic.js","player_travel.js","../../ui/ac_spell_target_type.js","../../ui/ac_spell_target_compat.js","../../ui/ac_spell_formula.js","../../scene3d/spell_range.js",
    "../../scene3d/target_cycle.js",
    "player.js","player_discovery.js","regression.js","player_stairs.js","player_passage.js","player_interactions.js","player_logout.js","player_ranking.js","player_policy.js","player_equipment.js","player_controller.js","protocol.js","profile.mjs","campaign.mjs",
    "memory.js","planner.js","trail.js","learning.js","evaluate.mjs","outdoor.js","terrain.js","doors.js","streets.js","../../plugins/commerce_logic.js"];
  for (const file of files) hash.update(file).update(readFileSync(join(base,file)));
  return hash.digest("hex");
}

async function enter(page, { login, target, manifest }) {
  const url = new URL(supervisor.bootUrl({ account: "", password: "", autoSpawn: "0" }));
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Campaigns require a local web client");
  const resource = await page.request.get(new URL("/dist/manifest.json",url).href,
    { maxRedirects:0, timeout:10000 });
  try {
    if (!resource.ok() || createHash("sha256").update(await resource.body()).digest("hex") !== manifest)
      throw new Error("Manifest mismatch");
  } finally { await resource.dispose(); }
  if (values.protocol) url.pathname = new URL("rynth/cybernetic/protocol.html", url).pathname;
  // Supply the login to the client after navigation so it cannot appear
  // in the HTTP server's request log. No persistent browser profile.
  url.searchParams.delete("account");
  url.searchParams.delete("password");
  await page.addInitScript(({ destination, account, password }) => {
    if (window !== top || location.origin + location.pathname !== destination) return;
    localStorage.setItem("holtburger.lastAccount", account);
    sessionStorage.setItem("hbAutoLoginPassword", password);
  }, { destination: url.origin + url.pathname, account: login.account, password: login.password });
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
        // Loading the hall and two dense towns in succession took
        // over 6 GiB at radius two. Keep all eight neighbouring
        // blocks for diagonal crossings and terrain at the horizon.
        url.searchParams.set("pvsRingRadius", "1");
        url.searchParams.set("objRadius", "1");
        url.searchParams.set("lbCap", "16");
        url.searchParams.set("entityReapRadius", "3");
        url.searchParams.set("maxLiveGeom", "3000");
        url.searchParams.set("warmParkBudgetMb", "32");
        url.searchParams.set("farRadius", "4");
      }
    }
    url.searchParams.set("adaptiveRes", "off");
    url.searchParams.set("renderScale", "1");
    if (values.wire) {
      const flags = {
        wireframe:1, wireFill:1, quality:"low", agentic:"low", bandwidth:"low",
        aceObjMaint:"on", placementId:"on", worldLifecycle:"on",
        targetFps:12, warmParkBudgetMb:8, lbCap:12, farRadius:1, maxLiveGeom:1500 };
      for (const [key,value] of Object.entries(flags)) url.searchParams.set(key, String(value));
    }
  } else url.searchParams.set("renderOnDemand", "1");
  for (const [k,v] of Object.entries({bridge_url:target.bridge, server_host:target.host, server_port:target.port}))
    url.searchParams.set(k,String(v));
  await page.routeWebSocket(url => url.href !== target.bridge &&
    !(values.wire && url.origin === "ws://127.0.0.1:" + watchPort), ws => ws.close());
  await page.route("**/*", route => {
    const target = new URL(route.request().url());
    if (target.origin !== url.origin) return route.abort();
    const headers = route.request().headers();
    delete headers.referer;
    return route.continue({ headers });
  });
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  if (values.protocol) await page.evaluate(async target => {
    const client = await import("/apps/holtburger-web/rynth/cybernetic/protocol.js");
    await client.connect(localStorage.getItem("holtburger.lastAccount"), sessionStorage.getItem("hbAutoLoginPassword"), target);
  }, target);
  await page.waitForFunction(() => window.__sessionHandle?.characterList &&
    ["char-list-ready", "ready"].includes(window.__bootState), null, { timeout: 60000 });
  const selected = await page.evaluate(async ({name,guid}) => {
    const list = window.__sessionHandle.characterList().map(c => {
      try { return { id:c.id, name:c.name }; } finally { c.free(); }
    }).filter(c => c.name === name && (guid == null || guid === c.id));
    if (list.length !== 1) throw Error("Existing character mismatch");
    const { observeLoginSkills } = await import("/apps/holtburger-web/rynth/webhost.js");
    const handle = window.__sessionHandle;
    const read = observeLoginSkills(handle);
    const until = performance.now() + 15000;
    const id = setInterval(() => {
      if (window.__rh || window.__sessionHandle !== handle || performance.now() > until) clearInterval(id);
      else read();
    }, 50);
    window.__sessionHandle.selectCharacter(list[0].id);
    return list[0].id;
  }, {name: login.name, guid: login.guid});
  for (let i = 0; i < 120; i++) {
    if ((await supervisor.pollTrulyInWorld(page)).ok) {
      const {elevated, guid} = await page.evaluate(() => {
        const h = window.__sessionHandle;
        const guid=h.playerGuid?.();
        return {guid,elevated:[44,46,47].some(id=>h.objectBoolProperty?.(guid,id))};
      });
      if (elevated) throw new ElevatedAccount("Campaign account is privileged. Player login refused.");
      if (!guid || guid!==selected) throw Error("Existing character mismatch");
      return createHash("sha256").update(String(guid)).digest("hex");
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

async function closePlayer(page, store, orderly) {
  const urgent=()=>existsSync(join(store.dir,"stop-urgent"));
  let deadline=performance.now()+47000;
  // Bound even a hung page.evaluate. The outer laptop supervisor also
  // enforces its own deadline independently of this renderer.
  const watchdog=setInterval(()=>{
    if (urgent()) deadline=Math.min(deadline,performance.now()+3500);
    if (performance.now()>=deadline) {
      clearInterval(watchdog);
      page.close().catch(()=>{});
    }
  },250);
  let saved=false;
  async function checkpoint() {
    if (saved || page.isClosed()) return;
    const sample=await readSample(page,true).catch(()=>null);
    if (sample) {
      store.save(sample,true);
      saved=true;
    }
  }
  try {
    if (orderly) {
      const result=await finishPlayerLogout(page,checkpoint,urgent).catch(()=>null);
      store.log("logout",result || {outcome:"unavailable"});
    }
    await checkpoint();
  } finally {
    try { if (!page.isClosed()) await supervisor.retirePage(page); }
    finally { clearInterval(watchdog); }
  }
}

async function run(store, player) {
  if (store.config.variant !== "player" || store.config.profile !== player.digest)
    throw Error("Incompatible journal");
  store.claim(player.login);
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const deadline = Date.now() + duration;
  const done = () => stopping || store.paused || existsSync(join(store.dir,"stop")) || Date.now() >= deadline;
  let browser, viewer;
  try {
    if (values.watch) {
      const origin = new URL(supervisor.bootUrl({ account: "", password: "" })).origin;
      viewer = await openViewer(watchPort, origin, values.inset, values.focus,
        values.dashboard ? watchStats(store.db) : undefined, !!values.wire);
      console.error("Local gameplay viewer " + viewer.url);
    }
    const learningStart = store.memory?.elapsed || 0;
    store.log("run", { policy:policyDigest(), duration, budget:"wall", learning:"active", learningStart,
      autonomous:true, routes:"observed", render, protocol:!!values.protocol, checkpointMinutes,
      watch:!!viewer, config:store.config, sources:[{sha256:player.digest}] });
    let failures = 0;
    while (!done()) {
      let page, watchdog, phase="launch", orderly=false;
      try {
        const preparing = values.protocol && process.env.PLAYER_SUPERVISOR && existsSync("/relay/prepare");
        if (!browser?.isConnected()) {
          if (preparing && !browserReserve(readFileSync("/proc/meminfo", "utf8"))) {
            console.warn("Browser launch held for RAM reserve");
            break;
          }
          browser = await chromium.launch(browserOptions(render, values.headed, values.focus, values.wire));
        }
        if (preparing) {
          phase = "host";
          if (!await awaitHost(() => existsSync("/relay/ready"), done, sleep)) break;
        }
        page = await browser.newPage({ serviceWorkers: "block", viewport });
        if (values.focus) await page.bringToFront();
        phase="enter";
        const identity = await enter(page, player);
        const first = store.db.prepare("SELECT data->>'identity' pin FROM events WHERE type='character-pin' ORDER BY seq LIMIT 1").get();
        if (first && first.pin!==identity) throw Error("Existing character mismatch");
        if (!first) store.log("character-pin",{identity});
        if (done()) break;
        phase="install";
        const experience=store.playerExperience(observerRevision());
        const restored=experience===store.memory?.experience;
        await supervisor.installBot(page, { controller:"cybernetic", vt:false, vitals:false, buffs:[],
          campaign:{ ...store.config, memory:store.memory ?? undefined, learning:"active", learningStart,
            experience } });
        phase="ready";
        // installBot returns before the first 10 Hz snapshot. Health checks
        // are meaningful only after the host has observed the player.
        await page.waitForFunction(() => window.__rh?.snap?.pose && window.__rh.snap.isPlayerReady,
          null, { polling: 250, timeout: 30000 });
        await page.evaluate(() => {
          if (window.__bot.ai || !window.__bot.cybernetic || window.__bot.vt)
            throw new Error("Unexpected controller");
        });
        // Long trials can reload after a source change. Record the
        // controller at each successful installation, including retries.
        store.log("controller-build", { at: store.memory?.elapsed || 0, policy: policyDigest(),
          observer:restored?"saved":"replay", manifest:player.manifest });
        phase="play";
        let lastLog = 0, lastHealth = 0, nextCapture = 0;
        let played = -1, advanced = Date.now();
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
          const sample = await readSample(page);
          store.save(sample);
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
        orderly=true;
      } catch (e) {
        // Never persist login URLs, credentials or arbitrary client chat.
        const reason = e instanceof ElevatedAccount ? "privileged account" :
          /Existing character mismatch/.test(e.message) ? "character mismatch" :
          /Manifest mismatch/.test(e.message) ? "manifest mismatch" :
          /Timeout/i.test(e.message) ? "timeout" : "client failure";
        store.log("disconnect", { reason,phase });
        console.warn(phase,reason);
        if (e instanceof ElevatedAccount || reason.endsWith("mismatch")) {
          store.pause();
          throw Error(reason);
        }
        if (++failures >= 4) throw new Error("Repeated boot failures. Resume after fixing the local stack.");
      } finally {
        clearTimeout(watchdog);
        if (page && !page.isClosed()) await closePlayer(page,store,orderly);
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

  }
  return stopping || store.paused;
}

if (command === "identify") {
  console.log(readPlayer(values.profile, values.login).id);
  process.exit(0);
}
if (!["init","resume","pause","inspect","report","evaluate"].includes(command) || ids.length !== 1)
  throw Error("Use identify, init|resume|pause|inspect|report|evaluate ID");
if (!(duration>0 && Number.isFinite(duration))) throw Error("Invalid duration");
if (!Number.isInteger(watchPort) || watchPort < 1 || watchPort > 65535) throw new Error("Invalid watch port");
if (!render) values.protocol = true;
if (values.protocol && render) throw new Error("Protocol mode cannot render video");
if (values.inset && !values.watch) throw new Error("--inset requires --watch");
if (values.focus && (!values.watch || values.inset)) throw new Error("--focus requires --watch without --inset");
if (values.dashboard && !values.focus) throw new Error("--dashboard requires --watch --focus");
const through = values.through == null ? Infinity : Number(values.through) * 1000;
if (values.through != null && (command !== "evaluate" || !Number.isFinite(through) || through < 0))
  throw new Error("Use --through with a nonnegative number of played seconds on evaluate");
const id = ids[0];
const player = ["init","resume"].includes(command) && readPlayer(values.profile, values.login);
if (player && player.id !== id) throw Error("Profile changed. Select a fresh journal.");
if (command === "init")
  createCampaign(root, id, {variant:"player", profile:player.digest, autonomous:true, seed:1});
const store = new Store(root, id, checkpointMinutes);
try {
  if (command === "pause") store.pause();
  if (command === "resume") await run(store,player);
  else if (command === "evaluate") console.log(JSON.stringify({ ...evaluate(store.db, through).summary,
        switchbacks: through === Infinity ? switchbacks(store.db) : undefined }));
  else console.log(JSON.stringify(command === "report" ? store.report() : store.summary()));
} finally { store.db.close(); }
