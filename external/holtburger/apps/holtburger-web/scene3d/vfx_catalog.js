// VFX descriptor catalog — client fetch + descriptor-by-mech router
// (Visual-Behavior Suite, Phase 0 / commit 3, 2026-06-23).
//
// Loads the per-DID visual-behavior descriptors the WorldBuilder.Terminal
// classifier emits (visual_descriptors.jsonl, same JSONL shape as the C#
// VisualDescriptorIndex), and routes each DID's components to the right runtime
// mechanism. Gated by ?visual (default OFF); when off OR the catalog is absent,
// nothing is consulted → byte-identical frozen render. ?treeWind keeps its own
// hardcoded path; the two coexist (statics.js peels a placement to the wind
// player if EITHER selects it).
//
// Import-cycle-safe: imports nothing from the scene3d graph.
import { isTreeDid, isPalmOrCoastalWindDid } from "./tree_wind.js";

function _strFlag(name) {
  try {
    if (typeof window !== "undefined" && window.location) {
      return new URLSearchParams(window.location.search).get(name);
    }
  } catch (_) { /* default */ }
  return null;
}

let _flag;
/** ?visual enables the descriptor-catalog-driven VFX path. DEFAULT-ON (2026-06-24:
 *  the validated suite ships on; ?visual=off is the master kill-switch). Accepts
 *  off|0|false|no|"" to disable; any other value (or absent) keeps it on. */
export function visualEnabled() {
  if (_flag !== undefined) return _flag;
  let on = true; // default-on (master); ?visual=off disables the whole suite
  const v = _strFlag("visual");
  if (v != null) {
    const s = v.toLowerCase();
    on = s !== "off" && s !== "0" && s !== "false" && s !== "no" && s !== "";
  }
  return (_flag = on);
}

// Component-id → runtime mechanism (the router). MECH-A = the animated_scenery
// shared-mixer keyframe player; B = GPU begin_vertex displacement; frag =
// fragment material patch; particle = synthesized emitter. Extended per commit.
export const COMPONENT_MECH = {
  "deformation.windBend": "A",
  "deformation.windSwayGpu": "B",        // + 2026-06-29 GPU instanced tree sway (rides the frag/B install path)
  "deformation.tipFlex": "B",
  "emissive.glint": "frag",
  "emissive.magicGlow": "frag",          // + slice 06 (P1.7)
  "emissive.enchantShimmer": "frag",     // + slice 07 (P1.8)
  "weathering.tarnish": "frag",
  "weathering.wetness": "frag",          // + slice 09 (P1.10)
  "weathering.frost": "frag",            // + slice 10 (P1.11)
  "particle.gemSparkle": "particle",     // + Phase 3 (P3.3) synthesized additive emitter
  "particle.brazierEmbers": "particle",  // + Phase 3 (P3.6) embers+smoke flame-bowl
  "particle.foliagePollen": "particle",  // + Phase 3 (P3.7) daytime motes
  "particle.foliageFireflies": "particle", // + Phase 3 (P3.7) dusk additive swarm
  "particle.foliageLeaves": "particle",  // + Phase 3 (P3.7) canopy falling leaves
  "particle.breathFog": "particle",      // + Phase 3 (P3.7) creature head cold-breath
};

const DEFAULT_CATALOG_URL = "../../dist/vfx/visual_descriptors.jsonl";
let _catalogUrl = DEFAULT_CATALOG_URL;
let _catalog = new Map(); // didNum -> { archetype, componentIds:Set<string>, config, raw }
let _loadPromise = null;

/** Override the catalog URL (runtime wiring); call before the first bake. */
export function initVfxCatalogUrl(url) {
  if (typeof url === "string" && url) _catalogUrl = url;
}

function _didToNum(d) {
  if (typeof d === "number") return d >>> 0;
  if (typeof d === "string") return (parseInt(d, d.startsWith("0x") || d.startsWith("0X") ? 16 : 10) >>> 0);
  return 0;
}

/**
 * Normalize `signals` from `visual_descriptors.jsonl` (`Array<{name, value, weight}>`)
 * or a pre-parsed plain object into a clean `{ [name]: number | string | boolean }` map.
 * Finite numeric strings (e.g. `"14.20"`, `"1"`) are parsed to `Number` so callers can
 * read `descriptor.signals.partCount` / `descriptor.signals.maxDimension` directly.
 */
export function parseDescriptorSignals(rawSignals) {
  const out = {};
  if (Array.isArray(rawSignals)) {
    for (let i = 0; i < rawSignals.length; i += 1) {
      const s = rawSignals[i];
      if (!s || typeof s !== "object" || typeof s.name !== "string" || !s.name) continue;
      const v = s.value;
      if (typeof v === "number" && Number.isFinite(v)) {
        out[s.name] = v;
      } else if (typeof v === "string") {
        const trimmed = v.trim();
        const num = trimmed !== "" ? Number(trimmed) : NaN;
        out[s.name] = Number.isFinite(num) ? num : v;
      } else if (typeof v === "boolean") {
        out[s.name] = v;
      }
    }
    return out;
  }
  if (rawSignals && typeof rawSignals === "object") {
    for (const k of Object.keys(rawSignals)) {
      const v = rawSignals[k];
      if (typeof v === "string") {
        const trimmed = v.trim();
        const num = trimmed !== "" ? Number(trimmed) : NaN;
        out[k] = Number.isFinite(num) ? num : v;
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

/**
 * Parse a visual_descriptors.jsonl text into a Map(didNum -> descriptor). Pure.
 * Tolerant — a strict superset of every shape we have ever emitted:
 *   • `did` — hex string ("0x02001063") or number.
 *   • `components[]` — id-strings, `{id}` objects, OR `{name}` objects (the shape
 *     the live C# classifier emits). [S0 fix, P4.0c]
 *   • config — top-level `o.config` (canonical, keyed by component-id) merged with
 *     any legacy nested `components[].config` (hoisted to config[id]); top-level
 *     wins on collision. The merged object is what `_splitConfig` consumes. [S0 fix]
 *   • `sidecars` / `schemaVersion` — recorded when present (P4 bake-migration).
 *   • a leading UTF-8 BOM is stripped (the C# emit writes one; the browser's
 *     res.text() strips it, a raw node read does not). [P4.0a finding]
 * Before P4.0c the parser read only `c.id` + top-level `o.config`, so the served
 * `{name}`+nested catalog parsed to componentIds=∅/config={} and the suite rendered
 * NOTHING — see docs/phase4-bake/P4.0a-preflight-findings.md.
 */
export function parseDescriptorsJsonl(text) {
  const map = new Map();
  if (typeof text !== "string") return map;
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // strip a leading BOM
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s || s[0] === "#") continue;
    let o;
    try { o = JSON.parse(s); } catch (_) { continue; }
    const did = _didToNum(o.did);
    if (!did) continue;
    const componentIds = new Set();
    let config = {};
    const comps = o.components;
    if (Array.isArray(comps)) {
      for (const c of comps) {
        if (typeof c === "string") { componentIds.add(c); continue; }
        if (!c || typeof c !== "object") continue;
        const id = (typeof c.id === "string" && c.id) || (typeof c.name === "string" && c.name) || "";
        if (!id) continue;
        componentIds.add(id);
        if (c.config && typeof c.config === "object") config[id] = c.config; // hoist legacy nested
      }
    }
    if (o.config && typeof o.config === "object") config = { ...config, ...o.config }; // top-level canonical wins
    map.set(did, {
      did,
      archetype: o.archetype || "",
      componentIds,
      config,
      signals: parseDescriptorSignals(o.signals),
      sidecars: (o.sidecars && typeof o.sidecars === "object") ? o.sidecars : {},
      schemaVersion: (typeof o.schemaVersion === "number") ? o.schemaVersion : 0,
      raw: o,
    });
  }
  return map;
}

/** Test/runtime hook: install a pre-built catalog Map (skips fetch). */
export function setVfxCatalog(map) { _catalog = map instanceof Map ? map : new Map(); _loadPromise = Promise.resolve(_catalog); }

/** Reset (tests). */
export function _resetVfxCatalog() { _catalog = new Map(); _loadPromise = null; _flag = undefined; }

/**
 * Fetch + parse the catalog ONCE (cached promise). Fail-soft: a missing/unreadable
 * catalog leaves an empty Map → the VFX path selects nothing → byte-identical
 * frozen. Safe to await from the (async) statics bake.
 */
export function ensureVfxCatalog() {
  if (_loadPromise) return _loadPromise;
  _loadPromise = (async () => {
    try {
      if (typeof fetch !== "function") return _catalog;
      const res = await fetch(_catalogUrl);
      if (!res || !res.ok) return _catalog;
      _catalog = parseDescriptorsJsonl(await res.text());
      // eslint-disable-next-line no-console
      console.log(`[vfx] loaded ${_catalog.size} descriptors from ${_catalogUrl}`);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(`[vfx] catalog load failed (${_catalogUrl}); VFX path inert:`, e?.message || e);
    }
    return _catalog;
  })();
  return _loadPromise;
}

// The automatic rules infer foliage from Scenery + part count + bounding
// box. Even gates and wall segments qualify. GPU sway opens gaps at their
// joints, and pollen at every column also costs a particle emitter. These
// are full Setup DIDs checked against the rendered DAT meshes (Dec 2026).
// A cutout test would lose cacti and keep banners. Leave unknown models,
// explicit classifications and composed effects alone.
const RIGID_SCENERY = new Set([
  // Single-effect pollen predictions on props, walls, floors and columns.
  0x020001ec, 0x02000202, 0x02000208, 0x0200020e, 0x02000228, 0x02000232, 0x02000241,
  0x02000248, 0x02000255, 0x02000279, 0x0200034e, 0x02000376, 0x02000377, 0x02000378,
  0x020003a5, 0x020003c7, 0x020003c8, 0x020003e0, 0x020003e3, 0x0200040b, 0x02000410,
  0x02000411, 0x02000412, 0x02000413, 0x02000415, 0x02000429, 0x0200043f, 0x02000451,
  0x02000493, 0x02000494, 0x020004b0, 0x020004bf, 0x0200059e, 0x0200059f, 0x020005a1,
  0x020005a4, 0x020005a5, 0x020005a9, 0x020005ac, 0x020005c9, 0x020005ce, 0x020005d0,
  0x02000623, 0x0200068b, 0x0200068f, 0x020006c8, 0x020006c9, 0x020006ca, 0x020006cb,
  0x020006cd, 0x020006ce, 0x020006d0, 0x020006d1, 0x020006d7, 0x020006d9, 0x020006da,
  0x020006db, 0x020006dc, 0x020006dd, 0x020006df, 0x020006f7, 0x02000724, 0x020007a7,
  0x020007e1, 0x020007e2, 0x020007e3, 0x020007e4, 0x0200083d, 0x02000841, 0x02000842,
  0x02000843, 0x02000851, 0x0200085d, 0x0200085e, 0x02000861, 0x02000862, 0x02000865,
  0x0200088d, 0x02000898, 0x0200098d, 0x020009a8, 0x020009b3, 0x02000a42, 0x02000a50,
  0x02000a51, 0x02000a56, 0x02000abc, 0x02000abd, 0x02000abe, 0x02000b06, 0x02000b07,
  0x02000b08, 0x02000b09, 0x02000b0a, 0x02000b0b, 0x02000b0c, 0x02000b0d, 0x02000b5b,
  0x02000b68, 0x02000bbf, 0x02000bcc, 0x02000be0, 0x02000be1, 0x02000bf4, 0x02000c2d,
  0x02000d54, 0x02000d66, 0x02000d67, 0x02000d68, 0x02000d71, 0x02000d72, 0x02000d73,
  0x02000d83, 0x02000d84, 0x02000d85, 0x02000da5, 0x02000de1, 0x02000e15, 0x02000e63,
  0x02000e6e, 0x02000e77, 0x02000ea7, 0x02000f54, 0x02000f66, 0x02000f71, 0x02000f75,
  0x02000f7d, 0x02000f84, 0x02000f85, 0x02000f91, 0x02000fb2, 0x02000fb6, 0x02001046,
  0x02001048, 0x02001049, 0x0200104d, 0x0200106e, 0x0200106f, 0x02001076, 0x0200107b,
  0x020010a7, 0x020010c8, 0x020010c9, 0x020010ce, 0x020010cf, 0x020010df, 0x020010ff,
  0x02001100, 0x02001102, 0x0200112a, 0x02001147, 0x020011ae, 0x02001227, 0x02001340,
  0x020014b5, 0x020015e6, 0x02001600, 0x0200161f, 0x02001671, 0x020016be, 0x020016bf,
  0x020016c0, 0x020016c3, 0x0200172a, 0x0200172b, 0x0200172c, 0x0200172d, 0x02001741,
  0x02001871, 0x0200187c, 0x02001898, 0x020018ad, 0x020018ae, 0x020018b1, 0x020018b3,
  0x020018c5, 0x020018d4, 0x02001904, 0x0200190f, 0x02001968, 0x0200196b, 0x0200196c,
  0x02001a1e, 0x02001a39, 0x02001a3a, 0x02001a42, 0x02001c01, 0x02001c04,
  // Multipart gates, docks, ramps and masonry classified as tree canopies.
  0x02000222, 0x02000224, 0x02000225, 0x0200024c, 0x02000306, 0x0200086e, 0x02000897,
  0x0200091d, 0x02000a7e, 0x02000c2e, 0x02000c7e, 0x02000e56, 0x02000e58, 0x02000fee,
  0x020010ad, 0x02001215, 0x020016f6, 0x02001745, 0x02001a54, 0x02001a55, 0x02001a56,
  0x02001a57, 0x02001a58, 0x02001a59, 0x02001a5a, 0x02001a5b, 0x02001a60, 0x02001a62,
  0x02001a63, 0x02001a64, 0x02001a65, 0x02001a66, 0x02001a67, 0x02001a68, 0x02001a69,
  0x02001a6a, 0x02001a6b, 0x02001a6c, 0x02001a6d, 0x02001a72, 0x02001a74, 0x02001a75,
  0x02001a76, 0x02001a77, 0x02001a94, 0x02001b8b, 0x02001b91, 0x02001b93, 0x02001b94,
]);

function isSpuriousFoliage(d) {
  const source = d.raw?.source;
  if ((source !== "classifier" && source !== "classifier-low") ||
      d.componentIds?.size !== 1 || d.raw.modifiers?.length ||
      (d.sidecars && Object.keys(d.sidecars).length)) return false;
  return (d.archetype === "foliage-pollen" && d.componentIds.has("particle.foliagePollen")) ||
    (d.archetype === "trunk-canopy" && d.componentIds.has("deformation.windBend"));
}

/** The runtime descriptor for a DID, or null. The parsed catalog stays intact for audits. */
export function vfxDescriptorFor(did) {
  const id = did >>> 0;
  const d = _catalog.get(id);
  if (d) return RIGID_SCENERY.has(id) && isSpuriousFoliage(d) ? null : d;
  if (isTreeDid(did)) {
    return {
      archetype: "trunk-canopy",
      componentIds: new Set(["deformation.windBend"]),
      config: { ampDeg: 7, fps: 30, loopSeconds: 4, dirDeg: 135, strength: 1, cycles1: 3, cycles2: 11, flutter: 0.3, trunkSuppress: 0.3 },
      sidecars: {},
      schemaVersion: 1,
      raw: { did: "0x" + (did >>> 0).toString(16), archetype: "trunk-canopy" }
    };
  }
  return null;
}

/** The set of runtime mechanisms a descriptor's components need (the router). */
export function descriptorMechs(descriptor) {
  const out = new Set();
  if (descriptor?.componentIds) {
    for (const id of descriptor.componentIds) {
      const m = COMPONENT_MECH[id];
      if (m) out.add(m);
    }
  }
  return out;
}

/** True if the descriptor carries the MECH-A deformation.windBend component
 *  (the only one wired to the animated_scenery player in Phase 0).
 *
 *  DUCK-TYPED on purpose (2026-08-03). `?.componentIds?.has(...)` only guards
 *  `componentIds` being NULLISH — if it is present but not a Set (e.g. the plain
 *  ARRAY `item_fx.itemFxPlanFor` used to build), `.has` is undefined and CALLING
 *  it throws a TypeError. That threw out of `frag_attach.fragEntriesForDescriptor`
 *  (which calls this via `windResponds`) and the caller's catch nulled the whole
 *  plan, killing `?itemFx` outright with no console evidence. The producer now
 *  hands a Set, but a membership predicate must never be the thing that throws:
 *  anything without a usable `.has` is simply "not wind-bent". */
export function hasWindBend(descriptor) {
  const ids = descriptor?.componentIds;
  if (!ids) return false;
  if (typeof ids.has === "function") return !!ids.has("deformation.windBend");
  if (Array.isArray(ids)) return ids.indexOf("deformation.windBend") !== -1;
  return false;
}

/** True if a DID SHOULD sway in the wind. Superset of hasWindBend (2026-06-26, user:
 *  "include many more species"): the classifier's "trunk-canopy" rule only tags foliage that
 *  is multi-part AND ≥4m tall; shorter multi-part foliage falls through to "foliage-pollen".
 *  But those bushes/shrubs/saplings have ≥2 articulable parts, so they CAN be wind-rigged — we
 *  synth a clip from their live rig (animated_scenery's synth fallback). Single-part pollen
 *  plants (no parts to bend) correctly stay out. Adds ~42 species (103→~145) with no re-bake. */
export function windResponds(descriptor) {
  if (hasWindBend(descriptor)) return true;
  if (descriptor?.archetype !== "foliage-pollen") return false;
  const sig = descriptor.signals && typeof descriptor.signals === "object" && !Array.isArray(descriptor.signals)
    ? descriptor.signals
    : parseDescriptorSignals(descriptor.raw?.signals ?? descriptor.signals);
  return Number(sig.partCount) >= 2;
}

/**
 * GPU vertex-shader wind-sway selector (`deformation.windSwayGpu`, Item 6B).
 * Unlike the legacy CPU MECH-A `hasWindBend` / `windResponds` peel (which needs >=2
 * articulable SetupModel parts and stays unchanged), GPU vertex shear + frond-tip
 * flutter works on single-part (`partCount >= 1`) AND multi-part flora alike:
 *   • explicit palm / coastal flora allowlist (`isPalmOrCoastalWindDid`, including
 *     unclassified palms and `0x02001065` claimed by `creature-breath`) + `isTreeDid`
 *   • any descriptor carrying `deformation.windBend` or `deformation.windSwayGpu`
 *   • all `foliage-pollen` Scenery flora with `partCount >= 1` and `maxDimension >= 0.8m`
 */
export function windRespondsGpu(descriptor, did = 0) {
  const id = (did >>> 0) || _didToNum(descriptor?.did ?? descriptor?.raw?.did);
  if (id && (isPalmOrCoastalWindDid(id) || isTreeDid(id))) return true;
  if (!descriptor) return false;
  if (hasWindBend(descriptor) || windResponds(descriptor)) return true;
  const ids = descriptor.componentIds;
  if (ids && typeof ids.has === "function" && ids.has("deformation.windSwayGpu")) return true;
  if (Array.isArray(ids) && ids.indexOf("deformation.windSwayGpu") !== -1) return true;
  if (descriptor.archetype !== "foliage-pollen") return false;
  const sig = descriptor.signals && typeof descriptor.signals === "object" && !Array.isArray(descriptor.signals)
    ? descriptor.signals
    : parseDescriptorSignals(descriptor.raw?.signals ?? descriptor.signals);
  const cat = sig.category;
  if (typeof cat === "string" && cat && cat !== "Scenery") return false;
  const pc = sig.partCount !== undefined ? Number(sig.partCount) : 1;
  if (!(pc >= 1)) return false;
  const maxDim = sig.maxDimension !== undefined ? Number(sig.maxDimension) : NaN;
  if (Number.isFinite(maxDim) && maxDim < 0.8) return false;
  return true;
}
