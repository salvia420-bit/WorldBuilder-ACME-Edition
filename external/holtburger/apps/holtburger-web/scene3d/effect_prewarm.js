// Remember only links between DAT records. A cast still asks for a fresh
// script and emitter so hooks, offsets and particle state stay independent.
import { PLAY_SCRIPT } from "../ui/ac_play_script.js";
import { pickScriptEntry } from "./play_effect_vfx.js";

const SCRIPT_CAP = 16;
const MODEL_CAP = 48;
const MODEL_WAVE = 4;
const FIRST_PLAYER_EFFECTS = [
  PLAY_SCRIPT.LevelUp,
  PLAY_SCRIPT.HealthUpRed, PLAY_SCRIPT.HealthDownRed,
  PLAY_SCRIPT.HealthUpBlue, PLAY_SCRIPT.HealthDownBlue,
  PLAY_SCRIPT.HealthUpYellow, PLAY_SCRIPT.HealthDownYellow,
  PLAY_SCRIPT.VitaeUpWhite, PLAY_SCRIPT.VitaeDownBlack,
  PLAY_SCRIPT.DispelAll, PLAY_SCRIPT.DispelLife, PLAY_SCRIPT.DispelCreature,
  PLAY_SCRIPT.RegenUpRed, PLAY_SCRIPT.RegenUpBlue, PLAY_SCRIPT.RegenUpYellow,
  PLAY_SCRIPT.SkillUpBlue,
];

// Numeric keys put three strengths of the same few attribute changes
// first. Give the player's table a broader first pass at full strength.
// Other tables, and remaining slots, keep the order in the file.
export function warmScriptIds(scripts, player) {
  const dids = new Set();
  if (player) {
    for (const key of FIRST_PLAYER_EFFECTS) {
      const did = pickScriptEntry(scripts[key], 1)?.scriptDid >>> 0;
      if (did) dids.add(did);
      if (dids.size >= SCRIPT_CAP) return dids;
    }
  }
  for (const entries of Object.values(scripts)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const did = entry?.scriptDid >>> 0;
      if (did) dids.add(did);
      if (dids.size >= SCRIPT_CAP) return dids;
    }
  }
  return dids;
}

// Scripts and emitters have distinct DAT prefixes (0x33 and 0x32).
// Concurrent warmers, including a newly promoted player table, can wait
// on just the records they share. Never keep a WASM handle in this map.
function remember(seen, did, read) {
  if (seen.has(did)) return seen.get(did);
  const pending = Promise.resolve()
    .then(() => seen.has(did) ? read() : null)
    .catch(() => null)
    .then(value => {
      if (seen.get(did) !== pending) return null; // disposed
      if (value === null) seen.delete(did); // transient misses can retry
      else seen.set(did, value);
      return value;
    });
  seen.set(did, pending);
  return pending;
}

async function readScript(wasm, did, seen) {
  let script, entries;
  const emitters = [];
  try {
    script = await wasm.fetchPhysicsScript(did);
    if (!script || !seen.has(did)) return null;
    if (typeof wasm.fetchParticleEmitter !== "function") return emitters;
    entries = script.takeEntries();
    if (!Array.isArray(entries)) return null;
    for (const e of entries) {
      if (e.hookType !== 13 && e.hookType !== 26) continue;
      const id = e.createParticleEmitterId >>> 0;
      if (id) emitters.push(id);
    }
    return emitters;
  } finally {
    // takeEntries moves the entries out. Each one and the original
    // script still own a wasm allocation. Release them before the next
    // network operation, including on a partial read.
    if (Array.isArray(entries)) for (const entry of entries) release(entry);
    release(script);
  }
}

async function readEmitter(wasm, did) {
  let record;
  try {
    record = await wasm.fetchParticleEmitter(did);
    return record ? record.hwGfxObjId >>> 0 : null;
  } finally {
    release(record);
  }
}

function release(record) {
  try { record?.free?.(); } catch (_) { /* invalid wrapper */ }
}

// Each caller controls the size of a wave. The active cast path has its
// own priority and never waits for or takes a handle from this set.
export async function warmEffectRecords(wasm, dids, seen) {
  const groups = await Promise.all(dids.map(did =>
    remember(seen, did, () => readScript(wasm, did, seen))));
  if (!seen.size || typeof wasm.fetchParticleEmitter !== "function") return;
  const emitters = new Set(groups.flat().filter(Boolean));
  await Promise.all(Array.from(emitters, did =>
    remember(seen, did, () => readEmitter(wasm, did))));
}

// Limit this to common player effects already in the warm set. Include
// their shared shapes once, never walk another script for a missing link.
export function playerGraphics(scripts, records, firstOnly = false) {
  const ids = new Set();
  const add = key => {
    if (ids.size >= MODEL_CAP) return;
    const script = pickScriptEntry(scripts[key], 1)?.scriptDid >>> 0;
    const emitters = records.get(script);
    if (!Array.isArray(emitters)) return;
    for (const did of emitters) {
      const id = records.get(did);
      if (id && typeof id === "number") ids.add(id);
      if (ids.size >= MODEL_CAP) return;
    }
  };
  for (const key of FIRST_PLAYER_EFFECTS) add(key);
  if (firstOnly) return [...ids];
  for (let key = PLAY_SCRIPT.AttribUpRed; key <= PLAY_SCRIPT.VisionDownBlack; key++) add(key);
  return [...ids];
}

export function yieldForEffects() {
  return new Promise(resolve => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 250 });
    else setTimeout(resolve, 16);
  });
}

// The world material factory shares each model promise with the geometry
// factory. One pass prepares both caches without creating any emitters.
export async function warmPlayerGraphics(ids, materialFor, active) {
  for (let i = 0; i < ids.length; i += MODEL_WAVE) {
    await yieldForEffects();
    if (!active()) return;
    await Promise.allSettled(ids.slice(i, i + MODEL_WAVE).map(async id => materialFor(id)));
  }
}
