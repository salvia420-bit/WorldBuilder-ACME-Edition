import { worldCells } from "./cells.js";
import { acHeading, worldPosition } from "../app/player_location.js";
import { isPlayerSummon } from "../rynth/combat_loop.js";
import { areSpellComponentsRequired } from "../ui/ac_spell_formula.js";
import { characterOptions } from "./options.js";
import { hudBars, social, trade, vendor } from "./interactions.js";
import { content, componentTargets } from "./content.js";
import { distance, outdoor, readWaypoint } from "./spatial.js";
import { fault, queries, unsupported } from "./contract.mjs";

export const modes = { peace: 1, melee: 2, missile: 4, magic: 8 };
export const mode = h => Object.keys(modes).find(key => modes[key] === h.combatMode()) ?? "undef";
const slots = ("HeadWear ChestWear AbdomenWear UpperArmWear LowerArmWear HandWear UpperLegWear " +
  "LowerLegWear FootWear ChestArmor AbdomenArmor UpperArmArmor LowerArmArmor UpperLegArmor LowerLegArmor " +
  "NeckWear WristWearLeft WristWearRight FingerWearLeft FingerWearRight MeleeWeapon Shield MissileWeapon " +
  "MissileAmmo Caster TwoHanded TrinketOne Cloak SigilOne SigilTwo SigilThree").split(" ").map(s => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase());

function characters(h) {
  return h.characterList().map((c, slot) => {
    try { return { guid: c.id, name: c.name, deleteTime: c.deleteTime, slot }; }
    finally { c.free(); }
  });
}

function readSnapshot(json) {
  if (!json) throw fault("not_in_world", "Waiting for character data");
  return JSON.parse(json);
}

async function characterSheet({ h, ui }) {
  const sheet = readSnapshot(h.liveCharacterSheet());
  const title = h.playerTitle?.();
  if (!title) return sheet;
  let selectedId, ids;
  try { selectedId = title.currentTitleId; ids = Array.from(title.titleIds); }
  finally { title.free(); }
  const name = await ui.titleName();
  sheet.title = name(selectedId) || null;
  sheet.titleSelection = { selectedId, entries: ids.filter(Boolean).map(id => ({ id, name: name(id) })) };
  return sheet;
}

function self(session) {
  const { h, host, guid } = session;
  const pose = host.TryGetPlayerPoseLive(), position = worldPosition(pose);
  const v = host.TryGetPlayerStats()?.vitals;
  if (!v?.[1] || !v[3] || !v[5]) throw fault("not_in_world", "Waiting for character vitals");
  return { guid, name: h.objectName(guid), position, combatMode: mode(h), navigation: session.navigation.status, jump: session.jump.status,
    confirmation: session.confirmation(), busy: session.busy?.operation, spellCastTarget: session.spellCastTarget,
    airborne: pose?.isOnGround === false, contact: pose?.isOnGround == null ? "unknown" : pose.isOnGround ? "grounded" : "airborne",
    heading: pose?.heading == null ? null : acHeading(pose.heading), outdoorCoords: outdoor(position),
    health: v[1].current, healthMax: v[1].max, stamina: v[3].current, staminaMax: v[3].max,
    mana: v[5].current, manaMax: v[5].max, pyreals: host.TryGetCoins(), burden: h.playerBurden,
    serverTime: h.serverTime(), spellComponentsRequired: areSpellComponentsRequired(h, guid) };
}

// Mirror the native snake_case classes using public description flags and ItemType.
function category(flags, type) {
  if (flags & 8) return "player";
  if (flags & 0x200) return "vendor";
  if (flags & 0x2000) return "corpse";
  if (flags & 0x1000) return "door";
  if (flags & 0x40000 || type & 0x10000) return "portal";
  if (flags & 0x4000 || type & 0x10000000) return "life_stone";
  if (flags & 0x10000) return "healing_kit";
  if (type & 16) return flags & 16 ? "monster" : "npc";
  if (type & 0x200) return flags & 4 ? "chest" : "container";
  if (type & 0x101) return "weapon";
  if (type & 14) return "apparel";
  if (type & 0x40040) return "money";
  if (type & 0x8000) return "wand";
  if (type & 0x4000 || flags & 0x20000) return "key";
  if (type & 0x2000 || flags & 0x100) return "writable";
  if (type & 0x80000) return "mana_stone";
  if (type & 0x1820) return "consumable";
  if (type & 0x20000000) return "tool";
  return flags & 4 ? "static_object" : "item";
}

function useCapability(h, g) {
  if (h.canBeginUseWith(g)) return "targeted";
  return h.canUseObject(g) ? "direct" : "unavailable";
}

function facts({ h, guid: me }, e, flags, owned) {
  const g = e.guid, physics = h.objectPhysicsState(g);
  const worldContainerContent = !!e.container && e.container === h.groundContainerId();
  const player = e.category === "player" && g !== me;
  const isCorpse = e.category === "corpse";
  const lockTool = flags & 0x20000 ? { kind: "lockpick", bonus: h.lockpickBonus?.(e.wcid) ?? null }
    : h.objectIntProperty(g, 1) & 0x4000 ? { kind: "key" } : null;
  return { lockTool, isCorpse, corpseOpen: isCorpse && g === h.groundContainerId(), isHostile: e.isHostile,
    isLocked: h.objectBoolProperty(g, 3), isOpen: flags & 0x1000 && physics != null ? !!(physics & 4) : h.objectBoolProperty(g, 2),
    itemCapacity: h.objectIntProperty(g, 6), packCapacity: h.objectIntProperty(g, 7),
    lockDifficulty: h.objectIntProperty(g, 38), summonOwner: h.objectInstanceIdProperty(g, 44) || null,
    blocksMovement: !(physics & 4), reportsCollisions: !!(physics & 8),
    ownedByPlayer: owned, worldContainerContent, useCapability: useCapability(h, g),
    canOfferTrade: player, canTrade: owned && !e.wielder && !h.objectIntProperty(g, 114),
    canReceiveGive: player || e.category === "npc",
    canPickUp: !owned && !e.wielder && !isCorpse && !(flags & (4 | 8)) && (!e.container || worldContainerContent) };
}

function properties(p = {}) {
  return Object.fromEntries(["bools", "dids", "floats", "iids", "int64s", "ints", "strings"].map(k => [k, p[k] ?? {}]));
}

function inspect(h, guid, withProperties) {
  const raw = h.liveInspection?.(guid, !!withProperties);
  return raw ? JSON.parse(raw) : null;
}

export function appraisal({ host, h }, guid, factsOnly) {
  const event = { kind: "appraisal-completed", guid, factsOnly };
  if (factsOnly) return { ...event, status: "facts-only" };
  const raw = host.TryGetObjectAppraisal(guid);
  if (raw?.identifySuccess === false) return { ...event, status: "rejected" };
  const result = inspect(h, guid, false);
  if (!result) return { ...event, status: "missing" };
  if (result.reason) return { ...event, status: "unavailable", reason: result.reason };
  return { ...event, status: "ready", inspection: result.inspection };
}

function entity(session, guid, pose, owned, includeFacts, detail) {
  const { host, h } = session;
  const inspected = detail && inspect(h, guid, detail.includeProperties);
  const name = h.objectName(guid) ?? inspected?.name;
  const flags = h.objectDescFlags(guid), type = h.objectIntProperty(guid, 1);
  const { container, wielder } = host.TryGetObjectOwnershipInfo(guid);
  const pos = guid === session.guid ? pose : worldPosition(host.TryGetObjectPosition(guid));
  if (name == null && !pos && !owned && !container && !wielder) return null;
  const kind = guid === session.guid ? "player" : category(flags, type);
  const hf = h.objectHealthFraction(guid);
  const e = { guid, name: name ?? "", category: kind, wcid: h.objectWcid(guid) ?? inspected?.wcid,
    scale: h.objectFloatProperty?.(guid, 39),
    position: pos ?? { landblockId: 0, coords: { x: 0, y: 0, z: 0 } },
    distanceToSelf: container || wielder ? null : distance(pose, pos),
    container: container || null, wielder: wielder || null, healthFraction: hf >= 0 ? hf : null,
    stackCount: h.objectIntProperty(guid, 12), isDead: hf === 0, isVendor: kind === "vendor",
    isHostile: kind === "monster" && !isPlayerSummon(host, guid),
    isTargetingSelf: [8, 27].some(key => h.objectInstanceIdProperty(guid, key) === session.guid),
    isRare: h.objectIntProperty(guid, 17) > 0 };
  if (includeFacts || detail) e.facts = facts(session, e, flags, owned);
  if (detail) {
    const app = inspected || host.TryGetObjectAppraisal(guid);
    e.inspection = inspected?.inspection;
    e.weaponProfile = inspected?.weaponProfile;
    e.bodyPosition = !container && !wielder ? pos : null;
    e.spellBook = app?.spellBook ?? [];
    e.armorProfile = app?.armorProfile;
    e.creatureProfile = app?.creatureProfile;
    if (detail.includeProperties) e.properties = properties(app?.properties);
  }
  return e;
}

function entities(session, query) {
  const { host, h } = session;
  const f = query.filter ?? {}, pose = session.position();
  const owned = new Set(f.worldOnly && !f.includeFacts ? [] : host.TryGetPlayerInventory().map(i => i.guid));
  const detail = query.kind === "entity-detail";
  if (detail) {
    const result = entity(session, query.guid, pose, owned.has(query.guid), true, query);
    if (!result) throw fault("not_found", "Unknown entity");
    return result;
  }
  const ids = new Set([session.guid, ...h.nearbyEntityGuids(250)]);
  if (!f.worldOnly) {
    for (const g of owned) ids.add(g);
    const open = h.groundContainerId();
    if (open) for (const g of h.getContainerContents(open)) ids.add(g);
  }
  const cats = f.category?.split(",").map(c => c.trim().toLowerCase());
  const rows = [];
  for (const g of ids) {
    const e = entity(session, g, pose, owned.has(g), f.includeFacts);
    if (!e || (f.worldOnly && (e.wielder || e.container || owned.has(g)))) continue;
    if (f.maxDistance != null && (e.distanceToSelf == null || e.distanceToSelf > f.maxDistance)) continue;
    if (f.name && !e.name.toLowerCase().includes(f.name.toLowerCase())) continue;
    if (cats && !cats.includes(e.category)) continue;
    if (f.wcid != null && e.wcid !== f.wcid || f.container != null && e.container !== f.container) continue;
    rows.push(e);
  }
  rows.sort((a, b) => (a.distanceToSelf ?? Infinity) - (b.distanceToSelf ?? Infinity) || a.guid - b.guid);
  return rows.slice(0, f.limit ?? rows.length);
}

function inventory({ h, host, guid: me }) {
  const rows = host.TryGetPlayerInventory();
  const containers = new Map();
  function pack(guid) {
    if (!containers.has(guid)) containers.set(guid, { guid, name: h.objectName(guid), items: [],
      itemCapacity: h.objectIntProperty(guid, 6), packCapacity: h.objectIntProperty(guid, 7), pendingItemCount: 0 });
    return containers.get(guid);
  }
  function item(guid, container, row) {
    const name = row?.name ?? h.objectName(guid);
    if (!name) { pack(container).pendingItemCount++; return; }
    pack(container).items.push({ guid, name, container, wcid: row?.wcid ?? h.objectWcid(guid),
      stackCount: row?.stackSize ?? h.objectIntProperty(guid, 12),
      maxStackSize: row?.maxStackSize ?? h.objectIntProperty(guid, 11),
      category: category(h.objectDescFlags(guid), row?.itemType ?? h.objectIntProperty(guid, 1)),
      useCapability: useCapability(h, guid), isRare: h.objectIntProperty(guid, 17) > 0 });
  }
  pack(me);
  for (const i of rows) {
    if (i.itemType & 0x200) pack(i.guid);
    if (!i.equipMask) item(i.guid, i.containerId || me, i);
  }
  const openWorldContainer = h.groundContainerId() || null;
  if (openWorldContainer) {
    pack(openWorldContainer);
    for (const guid of h.getContainerContents(openWorldContainer)) item(guid, openWorldContainer);
  }
  const ammo = rows.find(i => i.equipMask & 0x800000);
  const launcher = rows.find(i => i.equipMask & 0x400000);
  const projectileSupply = ammo ? { kind: "finite", count: ammo.stackSize }
    : launcher ? { kind: "pending", appraisal: launcher.guid } : { kind: "not-applicable" };
  return { containers: [...containers.values()], openWorldContainer, projectileSupply,
    burden: h.playerBurden, pyreals: host.TryGetCoins() };
}

export function recalls(h, guid) {
  const olthoi = [12, 13].includes(h.objectIntProperty(guid, 188));
  const pk = h.objectIntProperty(guid, 134);
  const result = ["lifestone"];
  // The web session has no authoritative housing snapshot. ACE verifies
  // ownership, guest permissions and timers on each attempted recall.
  if (!olthoi) result.push("marketplace", "house", "allegiance-housing", "allegiance-hometown");
  if (pk === 4) result.push("pk-arena");
  if (!olthoi && pk === 0x40) result.push("pk-lite-arena");
  return result;
}

export function query(session, q) {
  if (!Object.values(queries).includes(q.kind)) throw unsupported(q.kind);
  const { h, guid, host, ui } = session;
  if (q.kind === "info") {
    return { worldName: session.worldName, accountName: h.accountName, characterGuid: guid || null, characterName: guid ? h.objectName(guid) : null,
      apiVersion: "1.0", client: "holtburger-web", automationPaused: session.paused, latestEventSeq: 0,
      lifecycle: session.lifecycle.kind, lifecycleDetail: session.lifecycle, worldGeneration: session.generation,
      entityCollisionEnabled: ui.collision, capabilities: ["core.session", "core.self", "core.world", "core.inventory",
        "core.combat", "core.magic", "core.crafting", "core.social", "core.trade", "core.movement", "world.spatial", "content.spells", "content.skills", "content.spell-components",
        "ui.print", "web.hud", ...(ui.markers ? ["h3d.hud"] : []), ...(ui.selection ? ["ui.selection"] : [])] };
  }
  if (q.kind === "characters") return characters(h);
  session.assertWorld();
  switch (q.kind) {
    case "world-cells": return worldCells(session, q.landblock);
    case "character-sheet": return characterSheet(session);
    case "enchantments": return readSnapshot(h.liveEnchantments());
    case "self-state": return self(session);
    case "recalls": return recalls(h, guid);
    case "character-options": return characterOptions(h);
    case "component-targets": return componentTargets(session);
    case "social": return social(session);
    case "trade": return trade(session);
    case "vendor": return vendor(session, category);
    case "spellbook": return { knownSpells: Array.from(h.playerKnownSpells()) };
    case "death-locations": {
      const d = h.playerLastOutsideDeath();
      try { return { lastOutdoor: d ? worldPosition({ x: d.x, y: d.y, z: d.z, landblockId: d.cellId }) : null }; }
      finally { d?.free(); }
    }
    case "entities": case "entity-detail": return entities(session, q);
    case "inventory": return inventory(session);
    case "equipment": return { items: host.TryGetPlayerInventory().filter(i => i.equipMask).map(({ name, guid, equipMask }) =>
      ({ name, guid, equipMask, slots: slots.filter((_, i) => equipMask & (1 << i)) })) };
    case "combat": return { combatMode: mode(h), state: session.attack ? "active" : "idle", ...session.attack };
    case "selection": return { guid: host.GetSelectedId() || null };
    case "hud-bars": return hudBars(session);
    case "hud-status": return { status: session.status };
    case "waypoint": return { waypoint: readWaypoint(h, ui.map?.waypoint()) };
    default: return content(session, q);
  }
}
