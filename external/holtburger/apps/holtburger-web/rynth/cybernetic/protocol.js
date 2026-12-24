// Low-memory local campaigns share the ordinary browser WASM session,
// collision streaming and Rynth event tap. No scene, HUD or frame capture.
import * as wasm from "../../pkg/holtburger_web.js";
import { createLandblockStream } from "../../app/landblock_stream.js";
import { ClientEventKind as K } from "../../scene3d/client_event_kinds.js";
import { motion } from "./player_motion.js";
import { collisionCell, collisionWindow, entityCollision } from "./protocol_collision.js";
import { bindSpellDisplay } from "../webhost.js";
import { getEffectiveSpellFormula } from "../../ui/ac_spell_formula.js";

// Use the same client display as the spellbook. This closure has no
// access to the password and lives only as long as this connection.
function spellDisplay(accountName) {
  return (spell,inventoryWcids)=>getEffectiveSpellFormula({spell,inventoryWcids,accountName});
}

export async function connect(account, password, {bridge, host, port}) {
  await wasm.default();
  await wasm.init_resource_source("../../dist/manifest.json");
  window.__hbSceneWasm = window.__hbWasm = wasm;
  const h = window.__sessionHandle = await wasm.start_session(bridge, host, port, account, password);
  if (typeof account==="string" && account.length && account.trim()===account)
    bindSpellDisplay(h,spellDisplay(account));
  // start_session resolves only after receiving the character list.
  window.__bootState = "char-list-ready";
  const stream = createLandblockStream({ ...wasm, __hbWasmNs: wasm, METERS_PER_LANDBLOCK: 192, entityMap: new Map() });
  const retain=collisionWindow(wasm.enqueueClearLandblockCollision, window.__onLandblockEvicted);
  const objects=entityCollision(h,wasm.cacheEntityPhysics);
  let region, retry = 0;
  function pump() {
    for (const event of h.poll_events()) {
      try {
        if (event.kind === K.ENTERED_WORLD) window.__bootState = "in-world";
        window.__rynthOnEvent?.(event);
      } finally { event.free(); }
    }
    for (const update of h.pollEntityUpdates()) {
      try { motion(h,update); objects.observe(update); } finally { update.free(); }
    }
    objects.pump();
    h.tickMovement();
    const cell = collisionCell(h);
    if (!cell || (cell >>> 16 === region && performance.now() < retry)) return;
    region = cell >>> 16;
    retry = performance.now() + 10000;
    retain(cell);
    for (const load of [stream.ensureCellContainersForLandblock, stream.ensureTerrainAroundLandblock,
      stream.ensureBuildingAabbsAroundLandblock]) load(cell).catch(() => { retry = performance.now() + 2000; });
  }
  window.__netFramePump = pump;
  setInterval(pump, 1000 / 30);
  setInterval(() => h.sendKeepalive(), 2500);
}
