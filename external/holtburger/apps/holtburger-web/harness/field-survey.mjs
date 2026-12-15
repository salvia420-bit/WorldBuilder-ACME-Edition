#!/usr/bin/env node
// Measure a running harness/ingame-driver.mjs session with HB_RENDER_DIAG=on.
// With no --travel or --turns, capture the current view without moving or sending chat.
// With --travel, use the named, fixed locations on a local ACE test shard.
// Add --follow to keep the live camera and wall collision at those stops.
// --zoomSweep probes the loaded dungeon shell at eight boom lengths.
// --turns captures two 105-frame orbits after each still. It releases
// the debug camera at the end and can pass through walls indoors.
// stdout is JSON. PNGs go to the driver's OUT directory.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const nanto = "0xE63E0022 96.96 37.72 74.58";
const views = {
  sanamar: ["0x33D90015 59.1 100.3 52.005", [9863, 41792, 84, 9842, 41715, 53]],
  market: ["0x33D90015 59.1 100.3 52.005", [9848, 41748, 58.5, 9825, 41705, 54.5]],
  holtburg: ["0xA9B40019 84 7.1 94"],
  flatland: ["0xE9F40025 96 96 0.005", [44769, 46921, 9, 44792, 46929, 1]],
  marsh: ["0xA9B40019 84 7.1 94", [32320, 34751, 54, 32315, 34777, 27]],
  overlook: ["0xA9B40019 84 7.1 94", [32532, 34567, 178, 32320, 34850, 66]],
  shoushi: ["0xDA55001D 84.8 99 20"],
  arwic: ["0xC6A90009 46.805 4.219 42.005"],
  fiun: ["0x38F7001B 91 54 0.01"],
  yaraq: ["0x7D64000D 31.9 104.6 11.9517"],
  kara: ["0xBA170039 181.2 3.2 167.61"],
  yanshi: ["0xB46F001E 74.2 126.1 35.0267"],
  glendenWood: ["0xA0A40025 96.3 119.8 59.96"],
  hebianTo: ["0xE64E002F 138.3 161.9 20.0433"],
  alJalima: ["0x8588002C 120.4 95.5 90.0517"],
  khayyaban: ["0x9F44001A 90 24.6 36.56"],
  eastham: ["0xCE940035 151.1 112.6 17.4183"],
  plateauVillage: ["0x49B70021 100.1 20.8 238.6183"],
  westwatch: ["0x23DA002C 140.9 86 2.01"],
  westBeach: ["0xE1F40025 96 96 0.005"],
  nanto: [nanto],
  // Keep the long view down the valley without dropping the player 200 m.
  nantoVista: [nanto, [44256.96, 11935.99, 277.32, 44256.96, 11941.72, 275.55]],
  // The scripted six-metre orbit bypasses collision and lands in the
  // eaves. Use the clear side of the roof for the depot view.
  nantoSouth: ["0xE3370037 163.1 144.2 104.0267", [43747.1, 10700, 106.45, 43747.1, 10704.2, 105.03]],
  highlands: ["0x7ACA0012 48.5 25.6 200.01"],
  rithwic: ["0xC98C0028 113.7 188.8 22.01"],
  cragTown: ["0xBB9F003F 169.4 166.8 54.21"],
  cragstone: ["0xB6A30011 56 1.1 2.01", [35010, 31314, 11, 34949, 31360, 10]],
  sabella: ["0x22E60029 132 12 117", [6600, 44409, 89, 6600, 44335, 98]],
  timaru: ["0x1DB40009 40 10 0.01"],
  ghost: ["0xE43D0025 102 98 116.1767"],
  ithaenc: ["0xF4190035 150 24 100.01"],
  drudge: ["0x019E0114 10 -40 0"],
  robber: ["0x019E011E 20 -33.7 0.015", [211.5, 30301.75, 1.93, 212, 30306, 0.8]],
  nest: ["0x02FD03A6 90 -650 0.005"],
  olthoi: ["0x02FD03C8 107.7 -612.1 0.015", [492.1, 47963.65, 1.55, 494.07, 47963.06, 1.34]],
  catacombs: ["0x5E4502D6 41.8 -77.3 0.005"],
  network: ["0x00070145 70 -80 0.005"],
  // Same ground point in three elemental lairs. Check arrival placement
  // before changing these. A one-metre shift can put the eye inside rock.
  fire: ["0x5843013A 50.252 -9.506 0.03"],
  frost: ["0x5743013A 50.252 -9.506 0.03"],
  acid: ["0x5943013A 50.252 -9.506 0.03"],
  storm: ["0x5A43013D 48.095 -19.435 0.0285"],
  crystal: ["0x58610164 69.467 -201.075 0.0245"],
  wisp: ["0x00C703C9 119.603 -149.478 0.02"],
  mud: ["0x614902B6 37.247 -21.204 -5.925"],
  bones: ["0x011301B5 29.333 -11.413 0.023"],
  tusker: ["0x5C4601C1 40.088 -126.196 0.005"],
  lich: ["0x01FA034C 80 -59 6"],
  moar: ["0x02B702D1 78.407 -76.569 -5.9252"],
  moss: ["0x02B40240 71.311 -99.429 0.0266"],
  penguins: ["0x02DD01AA 109.161 -211.756 0.025"],
  spiral: ["0x00CF055F 68.4116 -97.5995 0.005"],
};

export function summarizeFrames(samples) {
  const frames = samples.slice(1).filter((s, i) => s[0] > samples[i][0]);
  if (frames.length < 2 || frames.length + 1 !== samples.length) throw new Error("Missing or non-monotone render samples");
  const ms = frames.map((f, i) => f[0] - samples[i][0]).sort((a, b) => a - b);
  const at = p => ms[Math.floor(p * ms.length)];
  const median = index => frames.map(f => f[index]).sort((a, b) => a - b)[Math.floor(frames.length / 2)];
  const duration = frames.at(-1)[0] - samples[0][0];
  return {
    duration, frames: ms.length, fps: 1000 * ms.length / duration,
    p50: at(0.5), p95: at(0.95), p99: at(0.99), max: ms.at(-1),
    over50: ms.filter(t => t > 50).length, calls: median(1), triangles: median(2),
    subDraws: median(3), programsAdded: frames.at(-1)[4] - samples[0][4],
    texturesAdded: frames.at(-1)[5] - samples[0][5],
  };
}

async function driver(path, body) {
  const response = await fetch("http://127.0.0.1:8799/" + path, {
    method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(180000),
  });
  const msg = await response.json();
  if (!response.ok || !msg.ok) throw new Error(msg.error || msg.err || "In-game driver failed");
  return body ? msg.r : msg.f;
}
const evaluate = (fn, ...args) => driver("eval", "return (" + fn.toString() + ")(..." + JSON.stringify(args) + ")");

// The viewer cell follows the camera. In the Xarabydun field run it was
// across the block boundary even with the player at the expected point.
// Read the player's landblock and local pose, including negative dungeon Y.
export function atStop(p, position) {
  if (!p) return false;
  const [cell, x, y, z] = position.split(" ").map(Number);
  return (p.cell >>> 16) === (cell >>> 16) && Math.hypot(p.x - x, p.y - y, p.z - z) < 5;
}

// Serialised into the page. Outdoor survey stops are on the terrain. A
// successful teleport alone also accepts a point high above or under it.
export function playerLanding() {
  const session = window.__sessionHandle;
  const p = session.getLocalPlayerPose();
  if (!p) return null;
  try {
    const cell = p.landblockId >>> 0, { x, y, z } = p;
    const wx = (cell >>> 24) * 192 + x;
    const wy = ((cell >>> 16) & 255) * 192 + y;
    const ground = (cell & 0xffff) < 0x100 ? session.terrainHeightAt(wx, wy) : null;
    return { cell, x, y, z, ground: Number.isFinite(ground) ? ground : null };
  } finally { p.free?.(); }
}

export function checkLanding(p, position) {
  if (!atStop(p, position)) throw new Error("Player moved away from " + position);
  if ((Number(position.split(" ")[0]) & 0xffff) >= 0x100) return;
  if (!Number.isFinite(p.ground)) throw new Error("Terrain still loading at " + position);
  if (Math.abs(p.z - p.ground) > 0.5)
    throw new Error("Player is " + (p.z - p.ground).toFixed(2) + " m from the terrain at " + position);
}

async function visit([position, eye], follow) {
  await evaluate(locationString => {
    const q = new URLSearchParams(location.search);
    if (location.hostname !== "127.0.0.1" || q.get("server_host") !== "127.0.0.1" ||
        new URL(q.get("bridge_url")).hostname !== "127.0.0.1") throw new Error("Travel requires the local test driver");
    window.__cam.release();
    window.__sessionHandle.sendChat("@teleloc " + locationString + " 1 0 0 0");
  }, position);
  const start = Date.now();
  while (Date.now() - start < 45000) {
    await delay(500);
    const pose = await evaluate(playerLanding);
    if (atStop(pose, position)) {
      await delay(1800);
      if (follow) return; // leave the camera released, including on fixed-eye routes
      await evaluate((eye, indoor) => {
        if (eye) window.__cam.set(...eye);
        // Debug orbits bypass camera collision. At the Olthoi drop, a
        // six-metre orbit places the eye behind the wall of a 10 m room.
        else window.__cam.player(indoor ? 4 : 6, 180, 17, 1);
      }, eye, (pose.cell & 0xffff) >= 0x100);
      return;
    }
  }
  throw new Error("Did not reach " + position);
}

// Serialised into the live page. Keep the frame loop free of network trips,
// scene traversals, screenshots and GPU readbacks.
export async function collect(ms) {
  const live = window.liveScene3d, query = new URLSearchParams(location.search);
  const frames = [], begin = performance.now(), camera = window.__cam.info();
  do {
    await new Promise(requestAnimationFrame);
    const r = window.__diag?.render;
    if (!Number.isFinite(r?.ts) || !Number.isFinite(r.calls)) throw new Error("Use HB_RENDER_DIAG=on and wait for the world");
    if (r.ts !== frames.at(-1)?.[0]) {
      frames.push([r.ts, r.calls, r.triangles, r.issuedSubDraws ?? 0, r.programs, r.textures]);
    }
  } while (performance.now() - begin < ms);
  const canvas = live.renderer.domElement, eb = window.__entityBatch?.stats?.();
  // Count simulation work after timing. Active particles can still be
  // outside the frustum or occluded. These are not pixel visibility tests.
  function census(manager) {
    let emitters = 0, active = 0, total = 0, hiddenByCell = 0;
    const byId = {};
    for (const p of manager?.particleTable?.values() ?? []) {
      if (!p) continue;
      emitters++;
      const n = p.numParticles || 0;
      total += n;
      if (p._emitterCellHidden) hiddenByCell += n;
      if (!n || p._rp6Culled || p._emitterCellHidden || p.filmHidden) continue;
      const id = "0x" + ((p.info?.id ?? p.emitterId) >>> 0).toString(16);
      byId[id] = (byId[id] || 0) + n;
      active += n;
    }
    return { emitters, total, active, hiddenByCell, byId };
  }
  const host = live.staticsGroup?.userData?.__staticsHost;
  const particles = {
    static: census(host?._staticParticleManager ?? live._staticParticleManager),
    world: census(live.entityManager._worldParticleManager),
  };
  const actorSetups = {};
  const player = window.__cam.world();
  for (const actor of live.entityManager.entityMap.values()) {
    const p = actor.root?.position;
    if (!player || !p || !(actor.meta?.itemType & 16) || !actor.root.visible ||
        actor._culledByCell || actor._leftWorld || actor._attachedParentGuid != null ||
        Math.hypot(player.x - p.x, player.y - p.y, player.z - p.z) > 40) continue;
    const id = "0x" + (actor.meta.setupId >>> 0).toString(16);
    actorSetups[id] = (actorSetups[id] || 0) + 1;
  }
  return {
    viewport: [canvas.width, canvas.height], camera, finalCamera: window.__cam.info(),
    cell: (live._viewerCell >>> 0).toString(16), entities: live.entityManager.entityMap.size,
    effects: particles.static.byId, particles, actorSetups,
    settings: Object.fromEntries(["quality", "entityBatch", "rigPalette", "clouds", "adaptiveRes", "skytime",
      "lightClamp", "camCellSight", "cellStaticGroups"].map(k => [k, query.get(k)])),
    propGroups: live._cellStaticGroups && {
      landblock: live._cellStaticGroups.lb, bytes: live._cellStaticGroups.bytes,
      draws: live._cellStaticGroups.draws.size,
      members: Array.from(live._cellStaticGroups.draws, draw => draw.members.length),
    },
    rigPalette: window.__rigPalette && { off: window.__rigPalette.off, ...window.__rigPalette.stats },
    batch: eb && { actors: eb.byStatus, plannedDraws: eb.draws, leaves: eb.leaves,
      reserved: eb.footprint?.reservedBytes, live: eb.footprint?.liveBytes, verify: window.__entityBatch.verify() },
    frames,
  };
}

// Compare both branches of the live follow camera against the same player
// pose. This runs after timing and capture. Restore the camera state before
// each yield, including when a sweep throws. Coordinates are AC metres.
export async function sweepFollowCamera() {
  const scene = window.liveScene3d, c = scene.cameraSwitcher;
  const ctx = c._camClipContext(), p = window.__cam.world();
  if (!p || !ctx?.landblockId) throw new Error("Camera sweep needs a player pose");
  const inside = (ctx.landblockId & 0x7fff) >= 0x100;
  const flag = inside ? "_camCellSightOn" : "_camBuildingSightOn";
  const map = inside ? "cellContainers3d" : "buildingMap3d";
  if (!scene[map] || scene[map] !== c.scene3d?.[map] || typeof c[flag] !== "boolean")
    throw new Error(inside ? "Follow camera has no live dungeon map" : "Follow camera has no live building map");
  if (inside && !(ctx.indoor && c._camIndoorObjectsOn))
    throw new Error("Indoor sweep needs indoor camera and object collision enabled");
  const changed = [];
  let tested = 0;
  for (const distance of inside ? [4, 6, 9] : [6, 9, 12]) {
    for (const pitch of [0, 0.15, 0.3, 0.5, 0.75, 1.1]) {
      const enabled = c[flag], terrain = c._clipTerrainBound;
      try {
        const d = distance * Math.cos(pitch);
        for (let degrees = 0; degrees < 360; degrees += 5) {
          const yaw = degrees * Math.PI / 180;
          const eye = [p.x - d * Math.sin(yaw), p.y - d * Math.cos(yaw), p.z + 1 + distance * Math.sin(pitch)];
          c[flag] = false;
          const a = c._clipCameraAgainstWorld(p, ...eye, ctx);
          c[flag] = true;
          const b = c._clipCameraAgainstWorld(p, ...eye, ctx);
          if (Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) > 0.0001)
            changed.push({ distance, pitch, degrees, before: a, after: b });
          tested++;
        }
      } finally {
        c[flag] = enabled;
        c._clipTerrainBound = terrain;
      }
      await new Promise(requestAnimationFrame);
    }
  }
  return { player: p, inside, tested, changed };
}

// A longer boom on the same ray must stop at the same wall. Probe the
// collision mesh directly, before furniture, smoothing or fade can hide
// a miss. Keep the pivot, render set and grid-aligned directions fixed.
export async function sweepDungeonZoom() {
  const scene = window.liveScene3d, p = window.__cam.world();
  const ctx = scene.cameraSwitcher._camClipContext();
  const cells = ctx?.indoor && ctx.handle.getRenderSet(1);
  if (!p || !cells?.length || !cells.includes(ctx.landblockId >>> 0))
    throw new Error("Zoom sweep needs a loaded indoor player cell");
  const start = [p.x, p.y, p.z + 1.5].map(Math.fround);
  const lengths = [1, 2, 3, 4, 5, 6, 8, 10];
  const grid = v => Math.round(v * 256) / 256;
  const rows = [], ms = [];
  let inconsistent = 0, blocked = 0, maxError = 0;
  for (const pitch of [-0.3, 0, 0.15, 0.3, 0.5, 0.75, 1.1]) {
    const d = Math.cos(pitch);
    const rays = [];
    for (let degrees = 0; degrees < 360; degrees += 5) {
      const yaw = degrees * Math.PI / 180;
      rays.push([grid(-Math.sin(yaw) * d), grid(-Math.cos(yaw) * d), grid(Math.sin(pitch))]);
    }
    const begin = performance.now();
    for (const [dx, dy, dz] of rays) {
      const unit = Math.hypot(dx, dy, dz), hits = [];
      for (const k of lengths) {
        const hit = ctx.handle.sweepSphereAgainstCellMesh(
          ...start, start[0] + k * dx, start[1] + k * dy, start[2] + k * dz, 0.3, cells,
        );
        if (!hit) hits.push(null);
        else {
          try {
            const t = hit.t;
            if (!(t >= 0 && t <= 1)) throw new Error("Invalid camera contact");
            hits.push(Math.round(t * unit * k * 1e5) / 1e5);
          } finally { hit.free(); }
        }
      }
      rows.push([unit, hits]);
    }
    ms.push(performance.now() - begin);
    await new Promise(requestAnimationFrame);
  }
  for (const [unit, hits] of rows) {
    const first = hits.find(x => x !== null);
    if (first == null) continue;
    blocked++;
    let error = 0;
    for (let i = 0; i < hits.length; i++) {
      const end = unit * lengths[i];
      error = Math.max(error, Math.abs((hits[i] ?? end) - Math.min(first, end)));
    }
    if (error >= 0.01) inconsistent++;
    maxError = Math.max(maxError, error);
  }
  if (!blocked) throw new Error("No wall contacts in the render set");
  return { start, lengths, cells: cells.length, blocked, inconsistent, maxError, ms, rows };
}

// Render a complete turn twice. A capped client can skip rAF callbacks,
// so advance the angle only when a new render sample actually arrives.
export async function sampleTurns() {
  const cam = window.__cam;
  const position = cam.world();
  const snapshot = () => {
    const r = window.__diag?.render;
    if (!Number.isFinite(r?.ts) || !Number.isFinite(r.calls)) {
      throw new Error("Use HB_RENDER_DIAG=on and wait for the world");
    }
    return [r.ts, r.calls, r.triangles, r.issuedSubDraws ?? 0, r.programs, r.textures];
  };
  const rounds = [];
  cam.player(6, 180, 17, 1);
  await new Promise(resolve => setTimeout(resolve, 750));
  const before = window.__diag?.textureWarmup?.() ?? null;
  for (const name of ["first", "repeat"]) {
    const samples = [snapshot()];
    for (let i = 0; i < 105; i++) {
      cam.orbit(position.x, position.y, position.z + 1, 7, 180 + 360 * i / 105, 22);
      const start = performance.now();
      for (;;) {
        await new Promise(requestAnimationFrame);
        const frame = snapshot();
        if (frame[0] > samples.at(-1)[0]) {
          samples.push(frame);
          break;
        }
        if (performance.now() - start > 5000) throw new Error("Render clock stalled during turn");
      }
    }
    rounds.push({ name, samples });
  }
  return { before, after: window.__diag.textureWarmup?.() ?? null, rounds };
}

export async function survey(argv) {
  const { values: { travel, warmup, duration, label, windows, turns, cameraSweep, zoomSweep, follow } } = parseArgs({ args: argv, options: {
    travel: { type: "string" }, label: { type: "string", default: "survey-" + Date.now() },
    turns: { type: "boolean" }, cameraSweep: { type: "boolean" }, zoomSweep: { type: "boolean" }, follow: { type: "boolean" },
    windows: { type: "string", default: "1" },
    warmup: { type: "string" }, duration: { type: "string", default: "6000" },
  } });
  const wait = Number(warmup ?? (travel ? 18000 : 0));
  const stops = travel === undefined ? ["current"] : travel.split(",");
  if (travel !== undefined && stops.some(key => !Object.hasOwn(views, key)))
    throw new Error("Choose --travel from " + Object.keys(views).join(", "));
  if (follow && !travel) throw new Error("--follow needs --travel, otherwise the current camera is left alone");
  if (!/^[a-zA-Z0-9_-]+$/.test(label)) throw new Error("Use letters, numbers, underscores or dashes in --label");
  if (!(+duration >= 500 && +duration <= 120000 && wait >= 0 && wait <= 300000)) throw new Error("Invalid duration or warmup in milliseconds");
  if (!Number.isInteger(+windows) || +windows < 1 || +windows > 12) throw new Error("Choose 1 to 12 windows");
  const result = [];
  try {
    for (const key of stops) {
      if (travel) await visit(views[key], follow);
      await delay(wait);
      const landing = travel ? await evaluate(playerLanding) : null;
      if (travel) checkLanding(landing, views[key][0]);
      const start = result.length;
      for (let i = 0; i < +windows; i++) {
        const { frames, ...detail } = await evaluate(collect, +duration);
        result.push({ key, window: i + 1, landing, counters: summarizeFrames(frames), ...detail, samples: frames });
      }
      const png = await driver("shot?name=" + label + "-" + key + "-" + (start / +windows + 1));
      for (let i = start; i < result.length; i++) result[i].png = png;
      if (turns) {
        const data = await evaluate(sampleTurns);
        for (const round of data.rounds) round.counters = summarizeFrames(round.samples);
        result[start].turns = data;
      }
      if (cameraSweep) result[start].sweep = await evaluate(sweepFollowCamera);
      if (zoomSweep) result[start].zoom = await evaluate(sweepDungeonZoom);
    }
  } finally {
    if (travel || turns) await evaluate(() => { window.__cam.release(); });
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await survey(process.argv.slice(2))));
}
