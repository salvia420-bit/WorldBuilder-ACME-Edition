// Hotbar — the ONE retail toolbar: gmFloatyToolbarUI (layout 0x21000070)
// framing gmToolbarUI (layout 0x21000016).
//
// HUD overhaul 2026-10-05 — unified toolbar. Before this, the toolbar was
// split across two independently positioned plugins: this file drew a
// 310×132 frame with TWO 9-slot rows at bottom:8px, and target-bar.js drew
// the stance / panel buttons / Use-Target-Examine / Pack band as a second
// overlay at bottom:46px with z-index 49 — 36 px out of line and BEHIND
// this frame's background, so the panel buttons and the pack read as a
// blurry strip ("there are seemingly two hotbars"). Retail has one window:
//
//   gmFloatyToolbarUI root 0x10000602  310×100, 8-piece 5-px frame
//     ToolbarField 0x1000001B at (5,5) — the gmToolbarUI content:
//       y=0..58   combat-mode button, 6 panel buttons, Use | Selected
//                 Object | Examine, Inventory backpack   (target-bar.js)
//       y=58..90  ShortcutBar: 6-px spacer, 9 × 32-px slots, 6-px spacer
//       y=90..122 ShortcutBar2 — CLIPPED by the 100-px default height;
//                 retail reveals it only when the player resizes the
//                 floaty (gmFloatyToolbarUI::ResizeTo persists W/H via
//                 PlayerModule::SetChatWindowOption 0x10000088/89).
//
// So the default is now retail's 310×100 with ONE shortcut row; the
// second row is strictly opt-in (drag the bottom edge down / double-click
// it, or `window.__hotbar.setRowCount(2)`), persisted per browser. This
// file owns the single draggable #hb-hotbar root (attachWindowPosition,
// WINDOW_ID.HOTBAR) and mounts target-bar.js's controls into the same
// ToolbarField, so everything moves together.
//
// Shortcut behaviour (unchanged from Wave 3.A 2026-05-28):
//   - Drag a spell (application/x-hb-spell-id) or an item
//     (application/x-hb-inv-guid) onto a slot to bind it; drag slot↔slot
//     to swap (application/x-hb-hotbar-slot). Server-persisted via
//     AddShortcut/RemoveShortcut, cached in localStorage per server +
//     account + character (inventory-session-3, hotbarStorageKey).
//   - The inventory's main pack slot drags on as a shortcut to YOURSELF
//     (usetarget-2: application/x-hb-self-guid, retail's main pack UIItem is
//     the player), drawn with the main-pack icon and saved like any item.
//   - Click a bound slot or press 1-9 / Ctrl+1-9 to fire it, Alt+1-9 for
//     row 2 (retail gmDefaultMap Quickslot 1-18) (decideFireAction):
//       * item, target awaited    → that item is the TARGET (usetarget-4:
//                                   retail UseShortcut's target-mode
//                                   branch; the self shortcut = yourself)
//       * item                    → retail UseObject (inventory.js
//                                   activateItem: wield / wear / target /
//                                   salvage / Use; yourself → main pack)
//       * self-targeted spell     → cast on self
//       * untargeted spell (ring) → CastUntargetedSpell, selection ignored
//       * targeted spell + target → cast on the selected entity
//       * targeted spell, none    → chat hint, no packet
//   - In Magic mode the bare digits belong to the spell bar (retail per-mode
//     input map) and the slot numbers are drawn ghosted
//     (gmToolbarUI::RecvNotice_SetCombatMode → SetShortcutNum _ghosted);
//     Ctrl+1-9 and Alt+1-9 keep firing the slots there.
// Retail click→fire chain: gmToolbarUI::UseShortcut(slot, i_bUse)
// (acclient.c) — armed-spell + selected-target vs ItemHolder::UseObject.

import {
  resolveLocalBinding,
  matchesBinding,
  formatBinding,
  LOCAL_ACTION_IDS,
  quickslotModDefault,
} from "../ui/keymap.js";
import { getInputFunnel, inputFunnelV2On } from "../ui/input-funnel.js";
import { hudKeyActivates, releaseMouseFocus } from "../ui/hud_focus.js";
import { attachWindowPosition, WINDOW_ID } from "../ui/ac_window_position.js";
import { hudRect, hudViewport, toHudPx } from "../ui/hud_scale.js";
import { resolveBindingIcon } from "../ui/ac_entity_icon.js";
import { fetchIconDataUrl as fetchIconDataUrlShared, fetchItemIconDataUrl } from "../ui/ac_icon_cache.js";
import { PLAYER_PACK_ICON, ITEM_TYPE_CONTAINER } from "../ui/ac_icon_compose.js";
import {
  uiEffectBadgesEnabled,
  uiEffectIconsFor,
  uiEffectTintCss,
} from "../scene3d/vfx/ui_effects_registry.js";
import { DropItemFlags, isDropAccepted, SELF_MIME } from "./drop_item_flags.js";
import {
  canBindToHotbar,
  cooldownStep,
  defaultOnUrlFlag,
  matchCooldownEnchantment,
  takeInventoryRows,
  takeInventorySnapshot,
} from "./inventory_helpers.js";
import { castSpellViaHandleResult } from "../ui/ac_cast_spell.js";
import { announceCastRefusal, MSG_NO_SELECTION } from "../ui/ac_spell_target_compat.js";
import { castNeedsNoSelection } from "../ui/ac_spell_target_type.js";
import { mountToolbarControls, lookupObjectName, formatTipLabel } from "./target-bar.js";
import { lastLocationKey } from "../app/spawn_preview.js";

const OVERLAY_ID = "hb-hotbar";
const TIP_ID = "hb-toolbar-tip";
const SP = "./data/ui-sprites";

// gmFloatyToolbarUI 0x21000070: root 0x10000602 is 310×100; the 5-px frame
// pieces 0x1000062B-32 (unlocked) / 0x10000623-2A (locked) wrap the
// ToolbarField 0x1000001B at (5,5). (data/retail-layouts/0x21000070.json)
const WIDTH = 310;
const FRAME = 5;
// gmToolbarUI 0x21000016 (data/retail-layouts/0x21000016.json): the top
// band is 58 px; ShortcutBar slots 0x100001A7-AF sit at y=58, x=6+32·i,
// 32×32; ShortcutBar2 slots 0x100006B7-BF at y=90.
const TOP_BAND = 58;
const SLOT_SIZE = 32;
const SLOT_X0 = 6;
const SLOTS_PER_ROW = 9;
const ROW_COUNT = 2;                 // slots that exist / persist (server indices 0..17)
const SLOT_COUNT = SLOTS_PER_ROW * ROW_COUNT;

const LS_KEY = "holtburger_hotbar_v1";
// inventory-session-3 (2026-10-13): the shortcut cache is kept per server +
// account + character under `${LS_KEY}|…` (hotbarStorageKey). LS_KEY itself
// was one browser-wide cache, so after /logout → another character the last
// character's bindings came back on the new bar. It is now read only under
// `?hotbarPerChar=off`, and once, when it is handed to the first character
// that logs in (this flag marks the hand-over as done).
const LS_PER_CHAR_MIGRATED = "hb.hotbar.perChar.migrated.v1";
const LS_ROWS_KEY = "hb.hotbar.rows.v1";
// One-time reset of the saved toolbar position (HUD overhaul 2026-10-05):
// saves made before unification measured a 132-px frame centred with a
// CSS translateX(-50%) that attachWindowPosition never cleared, so the
// stored x is 155 px off from what the player saw.
const LS_UNIFIED_FLAG = "hb.hotbar.unified.v1";

// Retail frame sprites (element-sprites.txt layout 70) — CSS chrome means
// the frame is correct from the first paint, with no wasm layout fetch.
const FRAME_UNLOCKED = { c: "0x06006129", t: "0x0600612A", l: "0x0600612B", b: "0x0600612C", r: "0x0600612D" };
const FRAME_LOCKED = {
  tl: "0x060074C3", t: "0x060074BF", tr: "0x060074C4", l: "0x060074C0",
  bl: "0x060074C5", b: "0x060074C1", br: "0x060074C6", r: "0x060074C2",
};
const url = (id) => `url("${SP}/${id}.png")`;

// ── Pure helpers (unit-tested in test_toolbar_unified.mjs) ───────────

export const COOLDOWN_SPRITE_IDS = Object.freeze([
  0x060067CF,
  0x060067D0,
  0x060067D1,
  0x060067D2,
  0x060067D3,
  0x060067D4,
  0x060067D5,
  0x060067D6,
  0x060067D7,
  0x060067D8,
  0x060067D9,
  0x060067DA,
]);

export function cooldownStep12(duration, remaining) {
  const d = Number(duration);
  const r = Number(remaining);
  if (!(d > 0) || !(r > 0)) return 0;
  return Math.max(1, Math.min(12, Math.trunc((r / d) * 12 + 1)));
}

/** Clamp a persisted / requested row count to 1 or 2. Anything but 2 is 1. */
export function normalizeRowCount(v) {
  return Number(v) === 2 ? 2 : 1;
}

/** Floaty height for N visible shortcut rows: 5 + 58 + 32·N + 5 — 100 for
 *  one row (= the DAT root's 310×100), 132 for two. */
export function toolbarHeightForRows(rows) {
  return FRAME + TOP_BAND + SLOT_SIZE * normalizeRowCount(rows) + FRAME;
}

/** Retail slot origin inside the ToolbarField for flat index i. */
export function slotRect(i) {
  const row = Math.floor(i / SLOTS_PER_ROW);
  const col = i % SLOTS_PER_ROW;
  return { x: SLOT_X0 + col * SLOT_SIZE, y: TOP_BAND + row * SLOT_SIZE, w: SLOT_SIZE, h: SLOT_SIZE, row, col };
}

/** Bottom-edge grip drag → new row count. Half a row (16 HUD px) of
 *  travel commits; down reveals ShortcutBar2, up hides it. */
export function rowsAfterGripDrag(rows, dyHud) {
  const r = normalizeRowCount(rows);
  if (dyHud >= SLOT_SIZE / 2) return 2;
  if (dyHud <= -SLOT_SIZE / 2) return 1;
  return r;
}

/** `isSelfTargeted` from a getSpellRecord() result. serde-wasm-bindgen
 *  hands back a JS **Map** (spellbook.js spellRecordFromWasm, 2026-07-01),
 *  so the old `rec.isSelfTargeted` read was always undefined and every
 *  hotbar spell defaulted to a self-cast — a bound war bolt went out
 *  untargeted. Returns null when the record doesn't say. */
export function spellIsSelfTargeted(rec) {
  if (!rec) return null;
  const top = (rec instanceof Map) ? rec.get("isSelfTargeted") : rec.isSelfTargeted;
  if (typeof top === "boolean") return top;
  const flags = (rec instanceof Map) ? rec.get("flags") : rec.flags;
  const f = (flags instanceof Map) ? flags.get("selfTargeted") : flags?.selfTargeted;
  return typeof f === "boolean" ? f : null;
}

/** spellcast-2: true when the spell casts without a selection — the
 *  SelfTargeted flag or (?formulaUntargeted, default on) a formula whose
 *  CSpellBase::InqTargetType is 0 (rings, walls; ClientMagicSystem::CastSpell
 *  sends those untargeted). Null when the record doesn't say. */
export function spellNeedsNoSelection(rec, formulaOn) {
  const self = spellIsSelfTargeted(rec);
  if (self == null) return null;
  const components = (rec instanceof Map) ? rec.get("components") : rec.components;
  return castNeedsNoSelection({ selfTargeted: self, components }, formulaOn);
}

/** Spell display name from a getSpellRecord() result (Map or object). */
function spellRecordName(rec) {
  if (!rec) return null;
  const n = (rec instanceof Map) ? rec.get("name") : rec.name;
  return typeof n === "string" && n ? n : null;
}

// Pure decision helper — given a slot binding + spell metadata + soft-
// target GUID, return the fire-action descriptor the caller should
// dispatch. Factored out of fireSlot() so the test suite can exercise
// the spell-vs-item branching without booting wasm / DOM.
//
// Returns one of:
//   { kind: "none" }
//   { kind: "useTarget",       itemGuid }     // target mode: TargetAcquired(item)
//   { kind: "activateItem",    itemGuid }     // retail ItemHolder::UseObject
//   { kind: "castSelf",        spellId }
//   { kind: "castOnTarget",    spellId, targetGuid }
//   { kind: "needTarget",      spellId }      // armed but no selection
//
// `isSelfTargeted` = the spell casts without a selection
// (spellNeedsNoSelection(): SelfTargeted or a type-0 formula); castSelf then
// sends with a null target, which castSpell resolves to our own guid for a
// SelfTargeted spell and to CastUntargetedSpell otherwise.
// When the spell table hasn't loaded yet, pass `true` so the cast
// defaults to self — matches the JSON-catalog default in
// plugins/spellbook.js:165.
export function decideFireAction(bound, { isSelfTargeted, softTargetGuid, useTargetPending = false }) {
  if (!bound) return { kind: "none" };
  if (bound.itemGuid) {
    // usetarget-4: gmToolbarUI::UseShortcut (acclient.c:239995) tests the
    // target mode FIRST — with a use-on-target armed the shortcut's object
    // is the target (ClientUISystem::ExecuteTargetModeForItem → ItemHolder::
    // TargetAcquired) and the mode ends: "kit on 2, main pack on 1, press 2
    // then 1" heals you.
    if (useTargetPending) return { kind: "useTarget", itemGuid: (bound.itemGuid >>> 0) };
    // gmToolbarUI::UseShortcut (acclient.c:239995) → ItemHolder::UseObject:
    // a weapon wields, armour wears, a kit enters target mode, … — not a
    // bare Use event (plugins/inventory.js activateItem).
    return { kind: "activateItem", itemGuid: (bound.itemGuid >>> 0) };
  }
  if (bound.spellId) {
    if (isSelfTargeted) {
      return { kind: "castSelf", spellId: bound.spellId };
    }
    const g = (softTargetGuid ?? 0) >>> 0;
    if (g === 0) {
      return { kind: "needTarget", spellId: bound.spellId };
    }
    return { kind: "castOnTarget", spellId: bound.spellId, targetGuid: g };
  }
  return { kind: "none" };
}

// spellcast-1 (2026-10-08): the "armed spell on an item shortcut" bridge is
// part of the NON-retail click-to-cast mode. Retail has no such path —
// ClientMagicSystem::CastSpell casts only at ACCWeenieObject::selectedID
// (acclient.c:404755) and an item shortcut is ItemHolder::UseObject — so it
// runs only under the same strict `?clickToCast=on` opt-in as
// scene3d/picking.js.
const CLICK_TO_CAST = (() => {
  try {
    return typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("clickToCast") === "on";
  } catch { return false; }
})();

// items-6: `?shortcutRetarget=off` restores the pre-2026-10-08 shortcut
// upkeep — a vanished item's shortcut re-binds to the first stack of the
// same wcid, and a merge leaves the shortcut where it was.
const SHORTCUT_RETARGET = typeof window !== "undefined" ? defaultOnUrlFlag("shortcutRetarget") : true;
// items-5: `?slotCooldown=off` restores the 2.5 s sweep on EVERY slot
// whenever any shared cooldown is active.
const SLOT_COOLDOWN = typeof window !== "undefined" ? defaultOnUrlFlag("slotCooldown") : true;
// usetarget-4 (2026-10-18): `?shortcutTargetMode=off` restores the old press —
// an item shortcut uses its item even while a use-on-target waits for a target.
const SHORTCUT_TARGET_MODE = typeof window !== "undefined" ? defaultOnUrlFlag("shortcutTargetMode") : true;

/** The local player's guid (0 before login). */
function localPlayerGuidNow() {
  try { return (window.getLocalPlayerGuid?.() >>> 0) || (window.__sessionHandle?.playerGuid?.() >>> 0) || 0; } catch (_) { return 0; }
}
/** usetarget-2 — is `binding` a shortcut to yourself (the main pack)? */
function isSelfBinding(binding) {
  const g = (binding?.itemGuid >>> 0) || 0;
  return g !== 0 && g === localPlayerGuidNow();
}
/** usetarget-2 — a shortcut to yourself: the main pack, i.e. the player's
 *  own UIItem. Retail draws the player with the UI-asset player icon as a
 *  Container (IconData::RenderIcons, acclient.c:437953 IsThePlayer →
 *  GetDIDByEnum(0x10000004) + m_itemType 0x200) — the main pack's icon. */
export const SELF_SHORTCUT_ICON = Object.freeze({ iconId: PLAYER_PACK_ICON, itemType: ITEM_TYPE_CONTAINER });
/** The guid a self-shortcut drop carries — only the local player's (never
 *  a stale or foreign one) — or 0. */
export function selfShortcutDropGuid(dataTransfer, playerGuid) {
  let g = 0;
  try { g = (parseInt(dataTransfer?.getData?.(SELF_MIME), 10) >>> 0) || 0; } catch (_) { g = 0; }
  const me = (playerGuid >>> 0) || 0;
  return g && g === me ? g : 0;
}

/** The cast an item shortcut press makes under click-to-cast: the armed
 *  spell at the bound item. null = no cast (flag off, no armed spell, or
 *  not an item binding) — the press is the item's own use. */
export function resolveArmedItemCast(bound, armedSpellId, clickToCastOn) {
  const spellId = (armedSpellId >>> 0) || 0;
  const targetGuid = (bound?.itemGuid >>> 0) || 0;
  if (!clickToCastOn || !spellId || !targetGuid) return null;
  return { spellId, targetGuid };
}

/**
 * Retail gmToolbarUI::RecvNotice_FullMergingItem (acclient.c:241250): after
 * ItemHolder::AttemptMerge(from → to) — partial merges included — a shortcut
 * on `from` moves to `to` in the same slot (RemoveShortcut + CreateShortcut
 * ToItem; the only place a shortcut changes object). Pure: returns the new
 * slot array and the changed indices; wcid is kept.
 */
export function retargetBindings(slots, from, to) {
  const f = (from >>> 0) || 0;
  const t = (to >>> 0) || 0;
  const out = Array.isArray(slots) ? slots.slice() : [];
  const changed = [];
  if (!f || !t || f === t) return { slots: out, changed };
  for (let i = 0; i < out.length; i++) {
    const b = out[i];
    if (!b?.itemGuid || (b.itemGuid >>> 0) !== f) continue;
    out[i] = b.wcid ? { itemGuid: t, wcid: b.wcid } : { itemGuid: t };
    changed.push(i);
  }
  return { slots: out, changed };
}

/**
 * Stale item shortcut: "keep" while its item is in the inventory, or was
 * never seen this session and the post-login grace has not passed; else
 * "clear" (+ RemoveShortCut). Retail never re-binds a shortcut to another
 * stack of the same wcid — RecvNotice_ServerSaysMoveItem (acclient.c:241723)
 * just removes it. usetarget-2: a shortcut to yourself (`selfGuid`, the main
 * pack) is never an inventory item, so it is always kept.
 */
export function staleBindingAction(binding, invGuids, seenGuids, neverSeenMayGo, selfGuid = 0) {
  const g = (binding?.itemGuid >>> 0) || 0;
  if (!g) return "keep";
  if (g === ((selfGuid >>> 0) || 0)) return "keep";
  if (invGuids?.has?.(g)) return "keep";
  if (!seenGuids?.has?.(g) && !neverSeenMayGo) return "keep";
  return "clear";
}

// ── Per-character shortcut cache (inventory-session-3) ───────────────

/** `?hotbarPerChar` — default ON; `off`/`0`/`false` restore the
 *  browser-wide cache read at mount (LS_KEY). */
export function hotbarPerCharEnabled(search) {
  return defaultOnUrlFlag("hotbarPerChar", search);
}

/** Storage key for one character's cached bar on one server + account
 *  (the same normalisation as app/spawn_preview.js lastLocationKey).
 *  null until the character is known. */
export function hotbarStorageKey({ server = "", account = "", charId = 0 } = {}) {
  const id = Number(charId) >>> 0;
  if (!id) return null;
  return `${LS_KEY}|${lastLocationKey({ server, account, charId: id })}`;
}

/** This character's cached bar from `storage` (older 9-slot saves pad to
 *  18). The first character loaded after the switch to per-character keys
 *  is handed the old browser-wide cache (copied to its key); no later
 *  character is. */
export function loadCharacterHotbar(storage, key) {
  if (!storage || !key) return emptyState();
  try {
    let raw = storage.getItem(key);
    if (raw == null && !storage.getItem(LS_PER_CHAR_MIGRATED)) {
      const legacy = storage.getItem(LS_KEY);
      storage.setItem(LS_PER_CHAR_MIGRATED, "1");
      if (legacy != null) {
        storage.setItem(key, legacy);
        raw = legacy;
      }
    }
    return parseState(raw);
  } catch (_) { return emptyState(); }
}

/**
 * Retail gmToolbarUI::UpdateFromPlayerDesc (acclient.c:241958): FlushShortcuts,
 * then AddShortcut for each of the 18 PlayerModule slots — the bar becomes
 * exactly the character's list, nothing kept from before. ACE stores only
 * (index, objectId) per shortcut (Player_Character.HandleActionAddShortcut),
 * so a cached SPELL binding fills a slot the server left empty; a cached item
 * binding the server does not list is flushed.
 *
 * `serverFlat` = playerShortcuts() triples `[index, objectGuid, (layer << 16) |
 * spellId]`. A non-empty list is authoritative; an empty one only once
 * PlayerDescription has landed (`pdReceived`) — before that the wasm returns
 * [] too, so this returns null (nothing to reconcile yet). `wcidOf(guid)`
 * stamps item bindings with their weenie class (0 when unknown).
 */
export function reconcileSlots(serverFlat, cachedSlots, { pdReceived = false, wcidOf = null } = {}) {
  const flat = serverFlat || [];
  if (flat.length === 0 && !pdReceived) return null;
  const serverSlots = Array(SLOT_COUNT).fill(null);
  for (let k = 0; k + 2 < flat.length; k += 3) {
    const idx = flat[k] >>> 0;
    const objectGuid = flat[k + 1] >>> 0;
    const packed = flat[k + 2] >>> 0;
    const spellId = packed & 0xFFFF;
    if (idx >= SLOT_COUNT) continue;
    if (spellId > 0) serverSlots[idx] = { spellId };
    else if (objectGuid > 0) serverSlots[idx] = { itemGuid: objectGuid };
  }
  const merged = Array(SLOT_COUNT).fill(null);
  for (let idx = 0; idx < SLOT_COUNT; idx++) {
    const s = serverSlots[idx];
    const l = cachedSlots?.[idx];
    if (s) {
      // Persist wcid alongside guid so post-restart objectGuid reuse can
      // be validated against the inventory snapshot's wcid.
      if (s.itemGuid) {
        let wcid = 0;
        try { wcid = (typeof wcidOf === "function" ? wcidOf(s.itemGuid) >>> 0 : 0) || 0; } catch (_) {}
        merged[idx] = { itemGuid: s.itemGuid, wcid };
      } else {
        merged[idx] = s;
      }
    } else if (l?.spellId) {
      merged[idx] = l; // preserve local spell binding (server is item-only)
    }
  }
  return merged;
}

/** PlayerDescription has landed: the wasm publishes its shortcut list in the
 *  same playerStats() snapshot as the attributes, which only it fills. */
export function playerDescriptionLanded(handle) {
  if (typeof handle?.playerStats !== "function") return false;
  let snap = null;
  try {
    snap = handle.playerStats();
    const attrs = snap?.attributes;
    return !!attrs && attrs.length > 0;
  } catch (_) {
    return false;
  } finally {
    try { snap?.free?.(); } catch (_) {}
  }
}

export const manifest = {
  id: "hotbar",
  name: "Hotbar",
  icon: "1",
  iconHidden: true,
  version: "0.2.0",
  description: "Unified retail toolbar (gmFloatyToolbarUI 0x21000070 + gmToolbarUI 0x21000016): combat mode, panel buttons, selected object, backpack and the 1-9 shortcut row",
};

// ── Styles ───────────────────────────────────────────────────────────
let stylesInjected = false;
function ensureStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.id = "hb-hotbar-style";
  const L = FRAME_LOCKED;
  const U = FRAME_UNLOCKED;
  style.textContent = `
    #${OVERLAY_ID} {
      position: fixed;
      /* Centred without transform: attachWindowPosition writes left/top
         (or right/bottom) on drag and never clears a translateX(-50%),
         which made the old hotbar jump half its width on first drag.
         left:50% resolves in HUD space under the zoom, so this centres. */
      left: var(--hb-hotbar-left, calc(50% - ${WIDTH / 2}px));
      bottom: 8px;
      z-index: 50;
      width: ${WIDTH}px;
      height: ${toolbarHeightForRows(1)}px;
      box-sizing: border-box;
      background: url("${SP}/0x06004CC2.png") repeat, #0b0c10;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.6);
      font-family: var(--hbk-font, var(--hb-font-serif));
      user-select: none;
      touch-action: none;
      pointer-events: auto;
    }
    #${OVERLAY_ID}.hb-hotbar-rows-2 { height: ${toolbarHeightForRows(2)}px; }
    /* Retail 8-piece frame (gmFloatyToolbarUI 0x1000062B-32 / locked
       0x10000623-2A). Drawn over the field so the backpack's 1-px
       overhang (238 + 63 = 301 > 300) tucks under the right border, as
       in retail. */
    #${OVERLAY_ID}::after {
      content: "";
      position: absolute;
      inset: 0;
      z-index: 4;
      pointer-events: none;
      background:
        url("${SP}/${U.c}.png") left top / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${U.c}.png") right top / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${U.c}.png") left bottom / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${U.c}.png") right bottom / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${U.t}.png") left top / 100% ${FRAME}px no-repeat,
        url("${SP}/${U.b}.png") left bottom / 100% ${FRAME}px no-repeat,
        url("${SP}/${U.l}.png") left top / ${FRAME}px 100% no-repeat,
        url("${SP}/${U.r}.png") right top / ${FRAME}px 100% no-repeat;
    }
    #${OVERLAY_ID}.is-locked::after {
      background:
        url("${SP}/${L.tl}.png") left top / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${L.tr}.png") right top / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${L.bl}.png") left bottom / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${L.br}.png") right bottom / ${FRAME}px ${FRAME}px no-repeat,
        url("${SP}/${L.t}.png") left top / 100% ${FRAME}px no-repeat,
        url("${SP}/${L.b}.png") left bottom / 100% ${FRAME}px no-repeat,
        url("${SP}/${L.l}.png") left top / ${FRAME}px 100% no-repeat,
        url("${SP}/${L.r}.png") right top / ${FRAME}px 100% no-repeat;
    }
    /* Retail frame cursors (0x21000070 Cursor media): top/side borders
       carry the 4-way move cursor 0x06006119, the bottom border the
       vertical resize cursor 0x06005E66 (= the ShortcutBar2 grip). */
    #${OVERLAY_ID}:not(.is-locked) { cursor: url("${SP}/0x06006119.png") 16 16, move; }
    #${OVERLAY_ID}.hb-window-dragging { cursor: grabbing; }
    /* ToolbarField 0x1000001B — gmToolbarUI's origin. */
    #${OVERLAY_ID} .hb-hotbar-field {
      position: absolute;
      left: ${FRAME}px;
      top: ${FRAME}px;
      width: ${WIDTH - 2 * FRAME}px;
      bottom: ${FRAME}px;
      z-index: 2;
    }
    #${OVERLAY_ID}.hb-hotbar-rows-1 .hb-hotbar-slot[data-row="1"] { display: none; }
    #${OVERLAY_ID} .hb-hotbar-slot {
      position: absolute;
      width: ${SLOT_SIZE}px;
      height: ${SLOT_SIZE}px;
      background: url("./sprites/acsprites/icon-slot-bg.png") center/100% 100% no-repeat;
      cursor: pointer;
      user-select: none;
      image-rendering: pixelated;
      outline: none;
    }
    #${OVERLAY_ID} .hb-hotbar-slot:hover { filter: brightness(1.2); }
    #${OVERLAY_ID} .hb-hotbar-slot:focus-visible {
      box-shadow: inset 0 0 0 1px var(--hbk-gold-bright, #f3d27a);
    }
    #${OVERLAY_ID} .hb-hotbar-slot.drag-over {
      filter: drop-shadow(0 0 4px rgba(243, 210, 122, 0.95));
      box-shadow: inset 0 0 0 1px var(--hbk-gold-bright, #f3d27a);
    }
    #${OVERLAY_ID} .hb-hotbar-slot.drag-reject {
      box-shadow: inset 0 0 0 1px rgba(214, 96, 96, 0.95);
    }
    #${OVERLAY_ID} .hb-hotbar-slot-icon {
      position: absolute;
      top: 1px; left: 1px; right: 1px; bottom: 1px;
      background-position: center;
      background-size: contain;
      background-repeat: no-repeat;
      opacity: 0;
      pointer-events: none;
    }
    #${OVERLAY_ID} .hb-hotbar-slot.bound .hb-hotbar-slot-icon { opacity: 1; }
    /* Shortcut number, bottom-right (retail draws 1..9 on the slot). */
    #${OVERLAY_ID} .hb-hotbar-slot-num {
      position: absolute;
      bottom: 0;
      right: 2px;
      line-height: 1;
      pointer-events: none;
      transition: opacity 120ms ease;
    }
    /* gmToolbarUI::RecvNotice_SetCombatMode: numbers ghost in Magic mode
       (the digits drive the spell bar there). */
    #${OVERLAY_ID}.hb-toolbar-magic .hb-hotbar-slot-num { opacity: 0.35; }

    /* Wave C / PR10 (2026-06-06): click-feedback pulse + radial cooldown. */
    #${OVERLAY_ID} .hb-hotbar-slot.firing {
      transform: scale(1.1); filter: brightness(1.4);
      transition: transform 50ms ease-out, filter 50ms ease-out;
    }
    #${OVERLAY_ID} .hb-hotbar-slot:not(.firing) {
      transition: transform 90ms ease-out, filter 90ms ease-out;
    }
    /* Rec #75 — compensating-transaction failure flash. */
    #${OVERLAY_ID} .hb-hotbar-slot.hb-hotbar-swap-fail {
      outline: 2px solid rgba(214, 96, 96, 0.95);
      outline-offset: -2px;
      animation: hb-hotbar-swap-fail-flash 400ms ease-out;
    }
    @keyframes hb-hotbar-swap-fail-flash {
      0%   { background-color: rgba(214, 96, 96, 0.55); }
      100% { background-color: rgba(214, 96, 96, 0.0); }
    }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active::after {
      content: ""; position: absolute; inset: 0; pointer-events: none;
    }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step]::after {
      background-size: 100% 100%;
      background-position: center;
      background-repeat: no-repeat;
      clip-path: none;
      animation: none;
    }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active:not([data-cd-step])::after {
      background: rgba(0,0,0,0.55);
      clip-path: polygon(50% 0, 100% 0, 100% 100%, 0 100%, 0 0, 50% 0);
      /* Per-item cooldowns (refreshSlotCooldowns) set the item's real
         duration and how far in it already is; unset = the 2.5 s sweep. */
      animation: hb-hotbar-cd var(--hb-cd-dur, 2500ms) linear var(--hb-cd-delay, 0s) forwards;
    }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="1"]::after { background-image: url("${SP}/0x060067CF.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="2"]::after { background-image: url("${SP}/0x060067D0.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="3"]::after { background-image: url("${SP}/0x060067D1.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="4"]::after { background-image: url("${SP}/0x060067D2.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="5"]::after { background-image: url("${SP}/0x060067D3.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="6"]::after { background-image: url("${SP}/0x060067D4.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="7"]::after { background-image: url("${SP}/0x060067D5.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="8"]::after { background-image: url("${SP}/0x060067D6.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="9"]::after { background-image: url("${SP}/0x060067D7.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="10"]::after { background-image: url("${SP}/0x060067D8.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="11"]::after { background-image: url("${SP}/0x060067D9.png"); }
    #${OVERLAY_ID} .hb-hotbar-slot.cooldown-active[data-cd-step="12"]::after { background-image: url("${SP}/0x060067DA.png"); }
    @keyframes hb-hotbar-cd {
      0%   { clip-path: polygon(50% 50%, 50% 0, 100% 0, 100% 100%, 0 100%, 0 0, 50% 0); }
      25%  { clip-path: polygon(50% 50%, 100% 50%, 100% 100%, 0 100%, 0 0, 50% 0); }
      50%  { clip-path: polygon(50% 50%, 50% 100%, 0 100%, 0 0, 50% 0); }
      75%  { clip-path: polygon(50% 50%, 0 50%, 0 0, 50% 0); }
      100% { clip-path: polygon(50% 50%, 50% 0); }
    }

    /* Bottom-edge grip — retail resizes the floaty to reveal ShortcutBar2. */
    #${OVERLAY_ID} .hb-hotbar-grip {
      position: absolute;
      left: ${FRAME}px; right: ${FRAME}px; bottom: 0;
      height: ${FRAME}px;
      z-index: 5;
      cursor: url("${SP}/0x06005E66.png") 16 16, ns-resize;
    }
    #${OVERLAY_ID} .hb-hotbar-grip:hover {
      background: linear-gradient(180deg, transparent 1px, rgba(243, 210, 122, 0.6) 1px, rgba(243, 210, 122, 0.6) 3px, transparent 3px);
    }
    #${OVERLAY_ID}.is-locked .hb-hotbar-grip { display: none; }

    /* Add-on column (2026-10-12): non-retail launchers that ride the
       toolbar — today the RynthSuite HUD button (plugins/rynth-hud.js).
       Outside the retail 310-px frame (left:100%), so gmToolbarUI's DAT
       rects are untouched; .flip moves it to the left side when the
       toolbar sits at the right screen edge. */
    #${OVERLAY_ID} .hb-hotbar-addons {
      position: absolute; top: 0; left: 100%; margin-left: 3px;
      display: flex; flex-direction: column; gap: 3px; z-index: 5;
    }
    #${OVERLAY_ID} .hb-hotbar-addons.flip { left: auto; right: 100%; margin-left: 0; margin-right: 3px; }
    #${OVERLAY_ID} .hb-hotbar-addons:empty { display: none; }

    #${OVERLAY_ID} .hb-hotbar-toast {
      position: absolute; left: 50%; bottom: calc(100% + 4px);
      transform: translateX(-50%);
      padding: 3px 8px; font-size: 11px; white-space: nowrap;
      background: rgba(20, 14, 8, 0.92);
      border: 1px solid var(--hbk-gold-dim, #8a7544);
      color: var(--hbk-warn, #ff6a50);
      pointer-events: none; z-index: 6;
    }

    /* Toolbar tooltip — kit .hbk-tooltip, positioned in HUD px. */
    #${TIP_ID} { white-space: nowrap; }
    #${TIP_ID}[hidden] { display: none; }
    #${TIP_ID} .hb-tip-key { color: var(--hbk-gold-bright, #f3d27a); }
    #${TIP_ID} .hb-tip-sub {
      margin-top: 1px; font-size: 11px; color: var(--hbk-text-dim, #a8a090);
      white-space: normal; max-width: 240px;
    }
  `;
  document.head.appendChild(style);
}

function emptyState() {
  return { slots: Array(SLOT_COUNT).fill(null) };
}
function parseState(raw) {
  try {
    const parsed = JSON.parse(raw) || emptyState();
    // Migrate older 9-slot saves to 18 slots — pad with nulls so
    // row 2 starts empty without forcing the user to re-bind row 1.
    if (!Array.isArray(parsed.slots)) parsed.slots = [];
    while (parsed.slots.length < SLOT_COUNT) parsed.slots.push(null);
    return parsed;
  } catch (_) { return emptyState(); }
}
/** The browser-wide cache (`?hotbarPerChar=off`). */
function loadState() {
  try { return parseState(localStorage.getItem(LS_KEY)); } catch (_) { return emptyState(); }
}
function writeState(key, s) {
  try { localStorage.setItem(key, JSON.stringify(s)); } catch (_) {}
}
function browserStorage() {
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (_) { return null; }
}
function loadRowCount() {
  try { return normalizeRowCount(localStorage.getItem(LS_ROWS_KEY)); } catch (_) { return 1; }
}
function saveRowCount(n) {
  try { localStorage.setItem(LS_ROWS_KEY, String(normalizeRowCount(n))); } catch (_) {}
}
function migrateSavedPosition() {
  try {
    if (localStorage.getItem(LS_UNIFIED_FLAG)) return;
    localStorage.removeItem(`hb.window.${(WINDOW_ID.HOTBAR >>> 0).toString(16)}`);
    localStorage.setItem(LS_UNIFIED_FLAG, "1");
  } catch (_) {}
}

// ── Tooltip (one shared kit tooltip for every toolbar control) ───────
// Targets carry `data-tip` and either a text value or an `_hbTip()`
// returning `string | {text, key?, sub?}`. Positioned from hudRect()
// because the tooltip is itself a zoomed `#hb-*` body child: its
// left/top are HUD px, while getBoundingClientRect is screen px.
function createToolbarTooltip(root) {
  let tip = document.getElementById(TIP_ID);
  if (!tip) {
    tip = document.createElement("div");
    tip.id = TIP_ID;
    tip.className = "hbk-tooltip";
    tip.setAttribute("role", "tooltip");
    document.body.appendChild(tip);
  }
  tip.hidden = true;
  let current = null;
  let timer = 0;

  const resolve = (el) => {
    const f = el._hbTip;
    const v = typeof f === "function" ? f() : (el.dataset.tip || "");
    if (!v) return null;
    return typeof v === "string" ? { text: v } : v;
  };
  function render(info) {
    tip.textContent = "";
    const head = document.createElement("div");
    head.appendChild(document.createTextNode(info.text || ""));
    if (info.key) {
      const k = document.createElement("span");
      k.className = "hb-tip-key";
      k.textContent = ` (${info.key})`;
      head.appendChild(k);
    }
    tip.appendChild(head);
    if (info.sub) {
      const s = document.createElement("div");
      s.className = "hb-tip-sub";
      s.textContent = info.sub;
      tip.appendChild(s);
    }
  }
  function place(el) {
    const r = hudRect(el);
    const vp = hudViewport();
    tip.style.left = "0px";
    tip.style.top = "0px";
    const t = hudRect(tip);
    let left = r.left + r.width / 2 - t.width / 2;
    left = Math.max(4, Math.min(left, vp.width - t.width - 4));
    let top = r.top - t.height - 6;
    if (top < 4) top = r.bottom + 6;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }
  function show(el) {
    const info = resolve(el);
    if (!info || !el.isConnected) { hide(); return; }
    render(info);
    tip.hidden = false;
    place(el);
  }
  function hide() {
    clearTimeout(timer);
    timer = 0;
    current = null;
    tip.hidden = true;
  }
  const targetOf = (ev) => ev.target?.closest?.("[data-tip]");
  const onOver = (ev) => {
    const el = targetOf(ev);
    if (!el || !root.contains(el)) return;
    if (el === current) return;
    current = el;
    clearTimeout(timer);
    // Already showing → retarget instantly; first hover waits a beat.
    if (!tip.hidden) show(el);
    else timer = setTimeout(() => { if (current === el) show(el); }, 350);
  };
  const onOut = (ev) => {
    if (!current) return;
    const to = ev.relatedTarget;
    if (to && current.contains(to)) return;
    if (to && targetOf({ target: to }) && root.contains(to)) return; // onOver retargets
    hide();
  };
  const onFocus = (ev) => {
    const el = targetOf(ev);
    if (!el || !el.matches(":focus-visible")) return;
    current = el;
    show(el);
  };
  root.addEventListener("pointerover", onOver);
  root.addEventListener("pointerout", onOut);
  root.addEventListener("pointerdown", hide, true);
  root.addEventListener("dragstart", hide, true);
  root.addEventListener("focusin", onFocus);
  root.addEventListener("focusout", hide);
  return {
    hide,
    /** Re-render the open tooltip (content changed under the pointer). */
    refresh() { if (current && !tip.hidden) show(current); },
    dispose() {
      hide();
      root.removeEventListener("pointerover", onOver);
      root.removeEventListener("pointerout", onOut);
      root.removeEventListener("pointerdown", hide, true);
      root.removeEventListener("dragstart", hide, true);
      root.removeEventListener("focusin", onFocus);
      root.removeEventListener("focusout", hide);
      tip.remove();
    },
  };
}

export function mount(ctx) {
  ensureStyles();
  migrateSavedPosition();
  const existing = document.getElementById(OVERLAY_ID);
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("role", "toolbar");
  overlay.setAttribute("aria-label", "Toolbar");
  // ToolbarField 0x1000001B — controls + shortcut slots share its origin.
  const field = document.createElement("div");
  field.className = "hb-hotbar-field";
  overlay.appendChild(field);
  // Add-on column for non-retail launchers (see the .hb-hotbar-addons CSS).
  // Its buttons are exempt from the drag handle (ignoreSelector: button) and
  // covered by the toolbar tooltip below (root = overlay).
  const addons = document.createElement("div");
  addons.className = "hb-hotbar-addons";
  overlay.appendChild(addons);
  const tooltip = createToolbarTooltip(overlay);

  let rowCount = loadRowCount();
  const applyRowClass = () => {
    overlay.classList.toggle("hb-hotbar-rows-1", rowCount === 1);
    overlay.classList.toggle("hb-hotbar-rows-2", rowCount === 2);
  };
  applyRowClass();

  // gmToolbarUI top band (combat mode, panel buttons, Use | Selected |
  // Examine, backpack) — plugins/target-bar.js.
  const controls = mountToolbarControls(field, { root: overlay });

  // inventory-session-3: per character, the cache is read only once the
  // character is known (already in the world at mount — a re-mount — or
  // when PlayerDescription lands, reconcileWithServer) and saves go nowhere
  // until then. `?hotbarPerChar=off`: the browser-wide cache, read now.
  const perChar = hotbarPerCharEnabled();
  let stateKey = perChar ? characterStorageKey() : LS_KEY;
  const state = !perChar ? loadState()
    : stateKey ? loadCharacterHotbar(browserStorage(), stateKey)
    : emptyState();
  function saveState(s) {
    if (stateKey) writeState(stateKey, s);
    try { window.dispatchEvent(new CustomEvent("hb-hotbar-changed")); } catch (_) {}
  }
  /** This character's cache key, or null before the character is known. */
  function characterStorageKey() {
    let charId = 0;
    try { charId = (window.getLocalPlayerGuid?.() >>> 0) || 0; } catch (_) {}
    if (!charId) {
      try { charId = (window.__sessionHandle?.playerGuid?.() >>> 0) || 0; } catch (_) {}
    }
    return hotbarStorageKey({ ...(window.__hbLoginKey || {}), charId });
  }
  const slotEls = [];

  // P1-6 follow-up: server-side persistence for hotbar bindings.
  // ACE handler `Player_Character.HandleActionAddShortcut` writes
  // `(index, objectId)` to the Character table — bindings survive
  // logout. We mirror retail UX: spell-bind clear → add ordering.
  // No-op when the wasm session isn't logged in or the bundle
  // predates the addShortcut method (older clients).
  // Rec #75 — return boolean so compensating-transaction guards in the
  // swap path can detect partial failures. Missing wasm export is a
  // no-op success (true) so older bundles still let the optimistic
  // local state-save proceed; an exception thrown by the export is the
  // signal a guard would care about.
  function sendAddShortcut(slotIndex, objectGuid, spellId) {
    try {
      const handle = window.__sessionHandle ?? null;
      if (handle && typeof handle.addShortcut === "function") {
        handle.addShortcut(slotIndex >>> 0, objectGuid >>> 0, spellId >>> 0, 0);
      }
      return true;
    } catch (e) {
      console.warn(`[hotbar] addShortcut(idx=${slotIndex}) failed:`, e);
      return false;
    }
  }
  function sendRemoveShortcut(slotIndex) {
    try {
      const handle = window.__sessionHandle ?? null;
      if (handle && typeof handle.removeShortcut === "function") {
        handle.removeShortcut(slotIndex >>> 0);
      }
      return true;
    } catch (e) {
      console.warn(`[hotbar] removeShortcut(idx=${slotIndex}) failed:`, e);
      return false;
    }
  }

  // Rec #75 — pending-swap guard. Keyed by an unordered pair so a
  // retry-during-pending no-ops instead of double-submitting the
  // 4-step RM/ADD sequence. Cleared once the sequence resolves.
  const _pendingSwaps = new Set();
  function _swapKey(a, b) {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    return `${lo}:${hi}`;
  }
  function _flashSwapFail(slotIndex) {
    try {
      const el = slotEls[slotIndex];
      if (!el) return;
      el.classList.add("hb-hotbar-swap-fail");
      setTimeout(() => { try { el.classList.remove("hb-hotbar-swap-fail"); } catch (_) {} }, 400);
    } catch (_) {}
  }
  function _swapToast(text) {
    try {
      const old = overlay.querySelector(".hb-hotbar-toast");
      if (old) old.remove();
      const t = document.createElement("div");
      t.className = "hb-hotbar-toast";
      t.textContent = text;
      overlay.appendChild(t);
      setTimeout(() => { try { t.remove(); } catch (_) {} }, 1800);
    } catch (_) {}
  }

  function renderSlot(idx) {
    const el = slotEls[idx];
    const bound = state.slots[idx];
    el.classList.toggle("bound", !!bound);
    el.setAttribute("aria-label", slotAriaLabel(idx));
    const icon = el.querySelector(".hb-hotbar-slot-icon");
    if (!bound) {
      icon.style.backgroundImage = "";
      icon.dataset.boundKey = "";
      el.querySelector(".hb-hotbar-uifx")?.remove();
      return;
    }
    // P1-23 (cross-find hotbar-slot-icon-placeholder): resolve the
    // bound spell/item to its real DAT icon via the shared resolver.
    // The compass-disk placeholder paints until the async fetch lands
    // — then the data-URL background replaces it. boundKey guards
    // against races where renderSlot is called repeatedly while the
    // promise is still in flight.
    icon.style.backgroundImage = "url('./data/ui-sprites/0x06004CC1.png')";
    // usetarget-2: a shortcut to yourself shows the main pack's icon. Which
    // path drew the slot is part of its key (a fetch started before the
    // player guid was known cannot land over it) and is kept in data-self,
    // so refreshUnresolvedIcons redraws a slot drawn with the wrong identity.
    const self = isSelfBinding(bound);
    const key = bound.spellId
      ? `spell:${bound.spellId}`
      : `${self ? "self" : "item"}:${bound.itemGuid}`;
    icon.dataset.boundKey = key;
    icon.dataset.self = self ? "1" : "0";
    (self ? fetchItemIconDataUrl(SELF_SHORTCUT_ICON, "hotbar:self") : resolveBindingIcon(bound)).then((u) => {
      // Bail if the slot got re-bound while we were fetching.
      if (icon.dataset.boundKey !== key) return;
      icon.dataset.iconOk = u ? "1" : "0";
      if (u) icon.style.backgroundImage = `url("${u}")`;
      // 2026-10-07 — an ITEM binding that can't resolve is an item we don't
      // have (yet): leave the slot blank instead of a permanent compass disk.
      // `refreshUnresolvedIcons` re-resolves it when the item arrives; the
      // prune clears the binding once the item is known to be gone.
      else if (bound.itemGuid) icon.style.backgroundImage = "";
    }).catch(() => { /* shared helper logs; placeholder stays */ });

    // Track A (?uiEffectIcons, default OFF): UiEffects magic-effect badge for an
    // ITEM binding (potions/wands etc.). Same registry + real icon (0x25000009)
    // + tint fallback as inventory/container. Re-render clears the prior badge.
    // DOM-only; flag-off no-op.
    const prevFx = el.querySelector(".hb-hotbar-uifx");
    if (prevFx) prevFx.remove();
    if (uiEffectBadgesEnabled() && bound.itemGuid) {
      const uiFx = uiEffectIconsFor(_itemUiEffects(bound.itemGuid));
      if (uiFx.length) {
        const fxWrap = document.createElement("span");
        fxWrap.className = "hb-hotbar-uifx";
        fxWrap.style.cssText =
          "position:absolute;top:1px;left:1px;display:flex;gap:2px;pointer-events:none;z-index:4;";
        for (const f of uiFx) {
          const dot = document.createElement("span");
          dot.style.cssText =
            "width:11px;height:11px;border-radius:3px;border:1px solid rgba(0,0,0,0.55);" +
            `background:${uiEffectTintCss(f.tint)} center/contain no-repeat;`;
          fxWrap.appendChild(dot);
          if (f.iconDid) {
            fetchIconDataUrlShared(f.iconDid >>> 0).then((u) => {
              if (u && dot.isConnected) dot.style.background = `url("${u}") center/contain no-repeat`;
            }).catch(() => {});
          }
        }
        el.appendChild(fxWrap);
      }
    }
  }

  // UiEffects (PropertyInt 18) bitmask for a hotbar-bound item guid, from the
  // live wasm inventory snapshot (InventoryItem.uiEffects). 0 if not found.
  function _itemUiEffects(guid) {
    // Each playerInventory() row is a wasm box: walk them inside a snapshot
    // that frees every one (2026-10-18 review, the PLUGINS-A-4 class).
    const snap = takeInventorySnapshot(window.__sessionHandle ?? null);
    try {
      const g = guid >>> 0;
      for (const it of snap.inv) {
        if ((it.guid >>> 0) === g) return (it.uiEffects >>> 0) || 0;
      }
    } catch (_) { /* default 0 */ } finally {
      snap.free();
    }
    return 0;
  }

  // ── Slot labels / tooltips ─────────────────────────────────────────
  function slotKeyLabel(idx) {
    const row = Math.floor(idx / SLOTS_PER_ROW);
    const n = (idx % SLOTS_PER_ROW) + 1;
    const b = row === 0
      ? resolveLocalBinding(LOCAL_ACTION_IDS[`HOTBAR_${n}`], `Digit${n}`)
      : resolveLocalBinding(LOCAL_ACTION_IDS[`HOTBAR_R2_${n}`], quickslotModDefault(n, "alt"));
    return b?.code ? formatBinding(b) : "";
  }
  function boundName(bound) {
    if (!bound) return null;
    const handle = window.__sessionHandle ?? null;
    if (bound.spellId) {
      try { return spellRecordName(handle?.getSpellRecord?.(bound.spellId >>> 0)); } catch (_) { return null; }
    }
    if (bound.itemGuid) return lookupObjectName(bound.itemGuid >>> 0);
    return null;
  }
  function slotTip(idx) {
    const bound = state.slots[idx];
    const key = slotKeyLabel(idx);
    const label = `Shortcut ${idx + 1}`;
    if (!bound) return { text: label, key, sub: "Drag a spell or item here" };
    const name = boundName(bound);
    const kind = bound.spellId ? "Spell" : "Item";
    return { text: name || `${kind} shortcut`, key, sub: `${label} · right-click for options` };
  }
  function slotAriaLabel(idx) {
    const key = slotKeyLabel(idx);
    const bound = state.slots[idx];
    const what = bound ? (boundName(bound) || (bound.spellId ? "spell" : "item")) : "empty";
    return formatTipLabel(`Shortcut ${idx + 1}: ${what}`, key);
  }

  // Read the soft-target GUID — the most recently clicked entity in the
  // 3D scene (set by picking.js#onPointerDown → entityManager.set
  // SelectedTarget).
  function getSoftTargetGuid() {
    try {
      const em = window.liveScene3d?.entityManager;
      return (em?.getSelectedTarget?.() ?? 0) >>> 0;
    } catch {
      return 0;
    }
  }

  // Mirror a single visibility line to the existing chat-log overlay (the
  // visible chat panel mirrors it). Failures and "needs a target" hints only:
  // a successful use/cast is silent, like retail (it used to print a debug
  // "Hotbar N: use item 0x…" line into the player's chat on every press).
  // Best-effort — chat-log may not exist pre-login or if chat plugin
  // is unmounted; silently drop in that case.
  function logToChat(text) {
    const src = document.getElementById("chat-log");
    if (!src) return;
    const li = document.createElement("li");
    li.dataset.cat = "0";
    li.className = "cat-0";
    li.textContent = text;
    src.appendChild(li);
  }

  // Migration sweep — clear stale Container bindings from pre-Wave-B saves.
  // Reads the live inventory once on mount; safe to no-op if wasm isn't
  // up yet (we get re-run on reconcile).
  function migrateClearContainerBindings() {
    try {
      const handle = window.__sessionHandle ?? null;
      if (typeof handle?.playerInventory !== "function") return;
      const inv = handle.playerInventory();
      if (!Array.isArray(inv) || inv.length === 0) return;
      let dirty = false;
      for (let i = 0; i < state.slots.length; i++) {
        const b = state.slots[i];
        if (!b?.itemGuid) continue;
        const it = inv.find((x) => (x.guid >>> 0) === (b.itemGuid >>> 0));
        if (!it) continue;
        if (typeof canBindToHotbar === "function") {
          const v = canBindToHotbar(it);
          if (!v.ok) {
            state.slots[i] = null;
            dirty = true;
            sendRemoveShortcut(i);
          }
        }
      }
      // Copy-then-free (2026-08-03): `canBindToHotbar` reads primitives and
      // returns a plain {ok, reason}, and nothing above retains an element,
      // so every box can be released here rather than waiting on the
      // FinalizationRegistry (the wasm high-water mark only ratchets up).
      for (const it of inv) { try { it?.free?.(); } catch (_) {} }
      if (dirty) { saveState(state); for (let i = 0; i < SLOT_COUNT; i++) renderSlot(i); }
    } catch (_) {}
  }
  const migrateTimer = setTimeout(migrateClearContainerBindings, 1500);

  // Armed-spell bridge (click-to-cast mode only — see CLICK_TO_CAST): with
  // a targeted spell armed on the spell bar, an item shortcut casts that
  // spell AT the item and emits hbHotbarItemTargeted so combat-bar clears
  // its armed state. Runs BEFORE the normal decideFireAction dispatch.
  // spellcast-1: the old inline sender called castTargetedSpell(spell,
  // item) against the wasm's (target, spell) signature, so ACE got the
  // spell id as the target; castSpellViaHandle(spell, target) takes the
  // ordinary cast path (combat-mode gate, precheck, gesture).
  // spellcast-3: a cast a client gate refused (it already said why) is still
  // handled — the item is not used instead.
  function tryFireArmedSpellOnItem(idx) {
    const cast = resolveArmedItemCast(state.slots[idx], window.__combatBarState?.armedSpellId, CLICK_TO_CAST);
    if (!cast) return false;
    try {
      const sent = castSpellViaHandleResult(cast.spellId, cast.targetGuid);
      if (sent === "refused") return true;
      if (sent !== "sent") return false;
      try {
        window.dispatchEvent(new CustomEvent("hbHotbarItemTargeted", {
          detail: { slotIndex: idx, itemGuid: cast.targetGuid, spellId: cast.spellId },
        }));
      } catch (_) {}
      return true;
    } catch (e) {
      logToChat(`Hotbar ${idx + 1}: armed-cast failed — ${e?.message ?? e}`);
      return false;
    }
  }

  function fireSlot(idx) {
    const bound = state.slots[idx];
    if (!bound) return;
    const handle = window.__sessionHandle ?? null;

    // Resolve whether the spell needs a selection from the wasm SpellTable
    // accessor. getSpellRecord returns null pre-WorldBootstrap and throws
    // when the SpellTable isn't loaded — fall back to true (self-cast) in
    // both cases (spellbook.js legacy `untargeted` default).
    let isSelfTargeted = true;
    if (bound.spellId) {
      try {
        const v = spellNeedsNoSelection(handle?.getSpellRecord?.(bound.spellId));
        if (v != null) isSelfTargeted = v;
      } catch (_) {
        // getSpellRecord throws if SpellTable not loaded — keep default.
      }
    }
    if (tryFireArmedSpellOnItem(idx)) return;
    const action = decideFireAction(bound, {
      isSelfTargeted,
      softTargetGuid: getSoftTargetGuid(),
      useTargetPending: SHORTCUT_TARGET_MODE && !!window.__useTargeting?.pending,
    });

    switch (action.kind) {
      case "useTarget": {
        // app/hud_panels.js __useTargeting: Rust canUseWith gate →
        // useWithTarget, then the target mode ends (retail SetTargetMode(0)).
        try { window.__useTargeting?.resolve?.(action.itemGuid); }
        catch (e) { logToChat(`Hotbar ${idx + 1}: target failed — ${e?.message ?? e}`); }
        return;
      }
      case "activateItem": {
        if (typeof handle?.useObject !== "function") {
          logToChat(`Hotbar ${idx + 1}: not logged in — useObject unavailable`);
          return;
        }
        try {
          // Retail UseObject for an owned item (inventory.js); anything it
          // does not own (or `?hotbarActivate=off`) is a plain Use — never a
          // Use of yourself (the self shortcut: retail sends none).
          if (window.__inventory?.activateItem?.(action.itemGuid) !== true
              && action.itemGuid !== localPlayerGuidNow()) handle.useObject(action.itemGuid);
          // Successful fire → clear any armed item set by inventory click /
          // context menu. Keyboard 1-7 taps that resolve to needTarget/none
          // do NOT reach this branch, so muscle-memory taps don't nuke
          // armed state.
          try { window.__inventory?.setArmedItem?.(0); } catch (_) {}
        } catch (e) {
          logToChat(`Hotbar ${idx + 1}: useObject failed — ${e?.message ?? e}`);
        }
        return;
      }
      case "castSelf": {
        try {
          // spellcast-3: "refused" = a client gate already showed the reason.
          const sent = castSpellViaHandleResult(action.spellId, null);
          if (sent === "refused") return;
          if (sent !== "sent") {
            logToChat(`Hotbar ${idx + 1}: not logged in — castSpell unavailable`);
            return;
          }
          try { window.__inventory?.setArmedItem?.(0); } catch (_) {}
        } catch (e) {
          logToChat(`Hotbar ${idx + 1}: cast failed — ${e?.message ?? e}`);
        }
        return;
      }
      case "castOnTarget": {
        try {
          // spellcast-3: "refused" = a client gate (combat mode, the retail
          // target-compatibility pre-check) already showed the reason.
          const sent = castSpellViaHandleResult(action.spellId, action.targetGuid);
          if (sent === "refused") return;
          if (sent !== "sent") {
            logToChat(`Hotbar ${idx + 1}: not logged in — castSpell unavailable`);
            return;
          }
          try { window.__inventory?.setArmedItem?.(0); } catch (_) {}
        } catch (e) {
          logToChat(`Hotbar ${idx + 1}: cast failed — ${e?.message ?? e}`);
        }
        return;
      }
      case "needTarget": {
        // Retail ClientMagicSystem::CastSpell with no selection sends nothing
        // and prints "You must select a suitable target before casting this
        // spell" (acclient.c:404766-404772) — spellcast-3 replaced the old
        // "<spell> needs a target — click an entity first" hint.
        announceCastRefusal(MSG_NO_SELECTION, 0);
        return;
      }
      case "none":
      default:
        logToChat(`Hotbar ${idx + 1}: (unbound)`);
    }
  }

  // Reconcile-pause-on-drag — user-driven swaps don't fight server
  // reconcile mid-gesture. 5s cap from last drag.
  let lastDragTs = 0;
  function inDragPauseWindow() {
    return (Date.now() - lastDragTs) < 5000;
  }

  for (let i = 0; i < SLOT_COUNT; i++) {
    const el = document.createElement("div");
    el.className = "hb-hotbar-slot";
    el.dataset.slot = String(i);
    el.setAttribute("role", "button");
    el.tabIndex = 0;
    el.dataset.tip = "";
    el._hbTip = () => slotTip(i);
    const r = slotRect(i);
    el.dataset.row = String(r.row);
    el.style.left = `${r.x}px`;
    el.style.top = `${r.y}px`;

    const icon = document.createElement("div");
    icon.className = "hb-hotbar-slot-icon";
    el.appendChild(icon);

    const num = document.createElement("ac-text");
    num.className = "hb-hotbar-slot-num";
    // Retail draws 1..9 on ShortcutBar. ShortcutBar2's keys are Alt+1..9
    // (retail gmDefaultMap Quickslot 10-18; the tooltip names them). Its
    // number art comes from SetShortcutNum's per-slot DAT image array, not
    // checked yet, so row 2 stays unlabeled.
    num.textContent = r.row === 0 ? String(r.col + 1) : "";
    el.appendChild(num);

    // Click → fire. Suppress synthetic click immediately after dragend.
    el.addEventListener("click", () => {
      if (el._dragging) return;
      fireSlot(i);
    });
    // input-options-1: only a fresh, unconsumed Enter/Space fires a focused
    // slot (the funnel already used Space for the jump), and a mouse click
    // or drag does not leave the slot holding the keyboard (ui/hud_focus.js).
    el.addEventListener("keydown", (ev) => {
      if (!hudKeyActivates(ev)) return;
      ev.preventDefault();
      fireSlot(i);
    });
    releaseMouseFocus(el);

    // Drag-drop MIMEs accepted by hotbar slots:
    //   application/x-hb-spell-id      from spellbook + combat-bar
    //   application/x-hb-inv-guid      from inventory (item bind)
    //   application/x-hb-hotbar-slot   hotbar↔hotbar slot swap
    // The hotbar-slot MIME is the ONLY accepted swap signal — we do NOT
    // also consume inv-guid for swaps, to prevent cross-consume from
    // trade-panel or canvas drag sources.
    function dragHasAcceptedType(types) {
      // Rec #161 (2026-06-16): MIME list centralized in
      // drop_item_flags.js — SHORTCUT flag covers the spell-id /
      // inv-guid / hotbar-slot triple this slot accepts.
      return isDropAccepted(types, DropItemFlags.SHORTCUT);
    }
    // Hotbar slot is itself a drag source for swap.
    el.draggable = true;
    el.addEventListener("dragstart", (ev) => {
      const b = state.slots[i];
      if (!b) { ev.preventDefault(); return; }
      ev.dataTransfer.setData("application/x-hb-hotbar-slot", String(i));
      ev.dataTransfer.effectAllowed = "move";
      el._dragging = true;
      lastDragTs = Date.now();
      // Wave C / PR9 (2026-06-06): icon-driven drag ghost. (Was querying a
      // non-existent `.hb-hotbar-icon`, so the ghost was always the whole
      // slot DOM — HUD overhaul 2026-10-05.)
      try {
        const bg = getComputedStyle(icon).backgroundImage;
        const m = bg && bg !== "none" ? /url\(["']?([^"')]+)["']?\)/.exec(bg) : null;
        if (m && m[1]) {
          const img = new Image();
          img.src = m[1];
          img.width = 32; img.height = 32;
          ev.dataTransfer.setDragImage(img, 16, 16);
        }
      } catch (_) {}
    });
    el.addEventListener("dragend", () => {
      // 50ms post-dragend so the synthetic click that follows is suppressed.
      setTimeout(() => { el._dragging = false; }, 50);
    });
    // Wave C / PR10 (2026-06-06): retail click-feedback pulse.
    el.addEventListener("click", () => {
      el.classList.add("firing");
      setTimeout(() => el.classList.remove("firing"), 90);
    }, true);
    el.addEventListener("dragenter", (ev) => {
      if (dragHasAcceptedType(ev.dataTransfer?.types)) {
        ev.preventDefault();
        el.classList.add("drag-over");
      }
    });
    el.addEventListener("dragover", (ev) => {
      if (dragHasAcceptedType(ev.dataTransfer?.types)) {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "copy";
      }
    });
    el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
    el.addEventListener("drop", (ev) => {
      el.classList.remove("drag-over");
      const sid = ev.dataTransfer?.getData("application/x-hb-spell-id");
      // usetarget-2: the main pack is the player's own UIItem — bound like an
      // item (retail CreateShortcutToItem accepts the player), so ACE saves
      // (index, playerGuid) and PlayerDescription restores it.
      const iguid = ev.dataTransfer?.getData("application/x-hb-inv-guid")
        || String(selfShortcutDropGuid(ev.dataTransfer, localPlayerGuidNow()) || "");
      if (sid) {
        ev.preventDefault();
        const spellId = Number(sid);
        // ACE expects "shortcut on top of existing item" to remove the
        // old binding first then add the new one. We mirror that here.
        const prev = state.slots[i];
        if (prev) sendRemoveShortcut(i);
        state.slots[i] = { spellId };
        saveState(state);
        renderSlot(i);
        sendAddShortcut(i, 0, spellId);
        tooltip.refresh();
        return;
      }
      // Hotbar↔hotbar swap: RM→ADD→RM→ADD per Player_Character.cs:252-258.
      const fromSlotStr = ev.dataTransfer?.getData("application/x-hb-hotbar-slot");
      if (fromSlotStr !== "" && fromSlotStr != null) {
        const fromIdx = parseInt(fromSlotStr, 10);
        if (Number.isInteger(fromIdx) && fromIdx !== i && fromIdx >= 0 && fromIdx < SLOT_COUNT) {
          ev.preventDefault();
          // Rec #75 — compensating-transaction guard. Skip if the
          // same pair is already mid-swap (user double-drop). Track
          // per-step success so a server-side reject rolls the local
          // state back, highlights the failing slot, and toasts.
          const swapKey = _swapKey(fromIdx, i);
          if (_pendingSwaps.has(swapKey)) return;
          _pendingSwaps.add(swapKey);
          const a = state.slots[fromIdx];
          const b = state.slots[i];
          const preSlots = state.slots.slice();
          let ok = true;
          if (a) ok = sendRemoveShortcut(fromIdx) && ok;
          if (b) ok = sendRemoveShortcut(i) && ok;
          state.slots[fromIdx] = b || null;
          state.slots[i] = a || null;
          saveState(state);
          renderSlot(fromIdx);
          renderSlot(i);
          if (state.slots[fromIdx]) {
            ok = sendAddShortcut(fromIdx, state.slots[fromIdx].itemGuid || 0, state.slots[fromIdx].spellId || 0) && ok;
          }
          if (state.slots[i]) {
            ok = sendAddShortcut(i, state.slots[i].itemGuid || 0, state.slots[i].spellId || 0) && ok;
          }
          if (!ok) {
            // Server rejected at least one step — roll the local
            // state back so the visual matches what survived.
            state.slots = preSlots;
            saveState(state);
            renderSlot(fromIdx);
            renderSlot(i);
            _flashSwapFail(fromIdx);
            _flashSwapFail(i);
            _swapToast("Swap failed: server rejected change");
          }
          _pendingSwaps.delete(swapKey);
          return;
        }
      }
      if (iguid) {
        ev.preventDefault();
        const guid = parseInt(iguid, 10) >>> 0;
        if (guid > 0) {
          // Validate against canBindToHotbar — rejects Container + Sigil.
          try {
            // Plain copied rows, boxes freed (canBindToHotbar reads primitives).
            const inv = takeInventoryRows(window.__sessionHandle ?? null);
            const item = inv.find((x) => x.guid === guid) || null;
            if (item && typeof canBindToHotbar === "function") {
              const v = canBindToHotbar(item);
              if (!v.ok) {
                el.classList.add("drag-reject");
                setTimeout(() => el.classList.remove("drag-reject"), 250);
                logToChat(`Hotbar ${i + 1}: ${v.reason}`);
                return;
              }
            }
          } catch (_) {}
          const prev = state.slots[i];
          if (prev) sendRemoveShortcut(i);
          state.slots[i] = { itemGuid: guid };
          saveState(state);
          renderSlot(i);
          sendAddShortcut(i, guid, 0);
          tooltip.refresh();
        }
      }
    });

    // Right-click → polymorphic context menu. Legacy destructive
    // clear is gone — Remove Binding lives in the menu now. clientX/Y
    // are SCREEN px; the menu owner converts (ui/hud_scale.js).
    el.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const b = state.slots[i];
      // Empty slots have no menu actions that make sense — skip rather than
      // surface a useless Examine on guid=0.
      if (!b) return;
      const guid = (b?.itemGuid >>> 0) || 0;
      if (typeof window.__openContextMenuFor === "function") {
        try {
          window.__openContextMenuFor({
            source: "hotbar",
            guid,
            slotIndex: i,
            spellId: (b?.spellId | 0) || 0,
            clientX: ev.clientX,
            clientY: ev.clientY,
          });
        } catch (e) { console.warn("[hotbar-rc] context menu failed:", e); }
        return;
      }
      // Legacy fallback: clear (pre-context-menu behaviour).
      const prev = state.slots[i];
      state.slots[i] = null;
      saveState(state);
      renderSlot(i);
      if (prev) sendRemoveShortcut(i);
    });

    field.appendChild(el);
    slotEls.push(el);
  }
  for (let i = 0; i < SLOT_COUNT; i++) renderSlot(i);

  // ── ShortcutBar2 opt-in: bottom-edge grip ──────────────────────────
  const grip = document.createElement("div");
  grip.className = "hb-hotbar-grip";
  grip.dataset.tip = "";
  grip._hbTip = () => ({
    text: rowCount === 2 ? "Hide the second shortcut row" : "Show a second shortcut row",
    sub: "Drag this edge, or double-click it",
  });
  overlay.appendChild(grip);

  function setRowCount(n) {
    const next = normalizeRowCount(n);
    if (next === rowCount) return rowCount;
    rowCount = next;
    saveRowCount(rowCount);
    applyRowClass();
    // A top-anchored toolbar grows downward — keep it on screen.
    try {
      if (overlay.style.top && overlay.style.top !== "auto") {
        const r = hudRect(overlay);
        const vp = hudViewport();
        if (r.bottom > vp.height) overlay.style.top = `${Math.max(0, vp.height - r.height)}px`;
      }
    } catch (_) {}
    tooltip.refresh();
    return rowCount;
  }
  let gripDrag = null;
  grip.addEventListener("pointerdown", (ev) => {
    if (ev.button != null && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    gripDrag = { y0: ev.clientY, rows0: rowCount };
    try { grip.setPointerCapture(ev.pointerId); } catch (_) {}
  });
  grip.addEventListener("pointermove", (ev) => {
    if (!gripDrag) return;
    setRowCount(rowsAfterGripDrag(gripDrag.rows0, toHudPx(ev.clientY - gripDrag.y0)));
  });
  const endGrip = (ev) => {
    if (!gripDrag) return;
    gripDrag = null;
    try { grip.releasePointerCapture(ev.pointerId); } catch (_) {}
  };
  grip.addEventListener("pointerup", endGrip);
  grip.addEventListener("pointercancel", endGrip);
  grip.addEventListener("dblclick", (ev) => {
    ev.stopPropagation();
    setRowCount(rowCount === 2 ? 1 : 2);
  });

  document.body.appendChild(overlay);
  try {
    document.dispatchEvent(new CustomEvent("hb-hotbar-mounted", { detail: { root: overlay, addons } }));
  } catch (_) { /* a launcher still finds the column via __hotbar.addonSlot() */ }

  // One draggable window: the frame / spacer area is the handle (retail
  // drags a floaty by its border); every control opts out.
  const windowCtl = attachWindowPosition(overlay, {
    windowId: WINDOW_ID.HOTBAR,
    dragHandle: overlay,
    ignoreSelector: "button, [role='button'], .hb-hotbar-grip",
    // gmFloatyToolbarUI::UpdateLockedStatus reads PlayerModule::LockUI.
    obeysGlobalLock: true,
    onLockChange: (locked) => overlay.classList.toggle("is-locked", !!locked),
  });
  // attachWindowPosition stamps an inline `cursor: move` on the handle;
  // let the stylesheet decide (no move cursor while locked).
  overlay.style.cursor = "";

  // Hotbar slot keys = retail gmDefaultMap Quickslot 1-18 (input map
  // 0x1000000C): row 1 = Digit1..9 plus the Ctrl+1..9 aliases, row 2 =
  // Alt+1..9 (input-options-3; `?retailQuickslotMods=off` leaves the Ctrl
  // and Alt rows unbound). Each row is rebindable via Options → Controls.
  // [labelHash, default binding, slot index]
  const slotKeyRows = [];
  for (let slot = 1; slot <= SLOTS_PER_ROW; slot++) {
    slotKeyRows.push([LOCAL_ACTION_IDS[`HOTBAR_${slot}`], `Digit${slot}`, slot - 1]);
  }
  for (let slot = 1; slot <= SLOTS_PER_ROW; slot++) {
    slotKeyRows.push([LOCAL_ACTION_IDS[`HOTBAR_CTRL_${slot}`], quickslotModDefault(slot, "ctrl"), slot - 1]);
  }
  for (let slot = 1; slot <= SLOTS_PER_ROW; slot++) {
    slotKeyRows.push([
      LOCAL_ACTION_IDS[`HOTBAR_R2_${slot}`], quickslotModDefault(slot, "alt"), SLOTS_PER_ROW + slot - 1,
    ]);
  }
  // Retail per-mode input-map partition (Task C v2, 2026-07-02): in MAGIC
  // stance the number row belongs to `UseSpellSlot_1..9` (MagicCombat map
  // 0x10000005 — combat-bar's spell strip), NOT the quickslots. That map
  // binds only the BARE digits, so only an unmodified digit binding yields
  // there; Ctrl/Alt+digit and non-digit hotbar keys work in every stance.
  const isBareDigit = (b) => /^Digit[1-9]$/.test(b?.code || "")
    && !b.shift && !b.ctrl && !b.alt && !b.meta;
  // Legacy listener (`?inputFunnelV2=off`). Suppress while focused on a
  // text input (chat send, etc.).
  function onKey(ev) {
    const tag = ev.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    const inMagicStance = (() => {
      try { return window.__getCurrentStanceLow?.() === 0x49; } catch (_) { return false; }
    })();
    for (const [id, def, idx] of slotKeyRows) {
      const binding = resolveLocalBinding(id, def);
      if (binding && matchesBinding(ev, binding)) {
        if (inMagicStance && isBareDigit(binding)) return; // spell strip owns digits in magic
        // Ctrl/Alt+digit are browser tab-switch combos — keep them ours.
        if (binding.ctrl || binding.alt || binding.meta) ev.preventDefault();
        if (ev.repeat) return; // a held slot key uses the item once
        fireSlot(idx);
        return;
      }
    }
  }
  // P-unification (2026-07-28): each quickslot is its own ACTION on the ONE
  // funnel (rebindable via Options → Controls, per-slot dispatch counters in
  // `__diag.input()`), sharing WASD's gate. The retail per-mode input-map
  // partition survives as the action's `when`: in MAGIC stance a bare-digit
  // binding yields to combat-bar's `UseSpellSlot_N`. A matched action is
  // preventDefault-ed by the funnel (so Ctrl/Alt+digit do not switch browser
  // tabs). `?inputFunnelV2=off` restores the single legacy listener.
  const funnelUnbinds = [];
  if (inputFunnelV2On()) {
    const funnel = getInputFunnel();
    const notBareDigitInMagic = (id, def) => () => {
      const b = resolveLocalBinding(id, def);
      if (!b || !b.code) return false;
      if (!isBareDigit(b)) return true;
      try { return window.__getCurrentStanceLow?.() !== 0x49; } catch (_) { return true; }
    };
    for (const [id, def, idx] of slotKeyRows) {
      funnelUnbinds.push(funnel.bindAction(id, def, () => fireSlot(idx), {
        when: notBareDigitInMagic(id, def),
        source: "hotbar",
      }));
    }
  } else {
    window.addEventListener("keydown", onKey);
  }

  // P1-6 follow-up #2 (task #18): reconcile localStorage cache with the
  // server's authoritative shortcut state once PlayerDescription lands.
  // `playerShortcuts()` returns [] until then; we poll at 1Hz and run
  // exactly one merge on first non-empty result. After reconciliation,
  // per-bind sync (sendAdd/RemoveShortcut) keeps both sides in sync, so
  // no further polling is needed.
  // inventory-session-3: per character, the merge also runs on an EMPTY
  // list once PlayerDescription has landed (a character with no saved
  // shortcuts), against this character's cache only (reconcileSlots —
  // retail gmToolbarUI::UpdateFromPlayerDesc flushes the whole bar).
  function reconcileWithServer() {
    if (inDragPauseWindow()) return false;
    const handle = window.__sessionHandle ?? null;
    if (!handle || typeof handle.playerShortcuts !== "function") return false;
    const flat = handle.playerShortcuts();
    // One copied snapshot per merge (boxes freed), taken only when a server
    // item slot asks — not a fresh unfreed playerInventory() per slot.
    let wcidByGuid = null;
    const wcidOf = (guid) => {
      if (!wcidByGuid) wcidByGuid = new Map(takeInventoryRows(handle).map((r) => [r.guid, r.wcid]));
      return wcidByGuid.get(guid >>> 0);
    };
    let merged = null;
    if (!perChar) {
      merged = reconcileSlots(flat, state.slots, { pdReceived: false, wcidOf });
    } else {
      const pdReceived = (!!flat && flat.length > 0) || playerDescriptionLanded(handle);
      if (!pdReceived) return false;
      const key = characterStorageKey();
      if (!key) return false; // whose cache is unknown yet — retry
      // Already loaded at mount (a re-mount in the world) → keep that
      // state; else this character's cache, never another's.
      const cached = key === stateKey ? state.slots : loadCharacterHotbar(browserStorage(), key).slots;
      stateKey = key;
      merged = reconcileSlots(flat, cached, { pdReceived: true, wcidOf });
    }
    if (!merged) return false;
    state.slots = merged;
    saveState(state);
    for (let i = 0; i < SLOT_COUNT; i++) renderSlot(i);
    return true;
  }

  // Counters hoisted above pruneStaleItemBindings so the bus subscriber
  // can read them without a TDZ risk if the dispatch becomes synchronous.
  let inWorld = false;
  let firstBindAt = 0;
  let reconcileAttempts = 0;
  // 2026-10-07 — "reconcile finished" (merged, or gave up after 30 tries).
  // The prune used to gate on `reconcileAttempts < 30`, but the 1 Hz timer
  // stops counting the moment the merge SUCCEEDS (attempt ~2-5 for any
  // character with server shortcuts). So for exactly those characters the
  // prune never ran. Owner, live: a potion stack used up from slot 1 left its
  // icon in the slot, no RemoveShortCut was sent, and after a reload the
  // server restored the dead shortcut (drawn as the 0x06004CC1 compass-disk
  // placeholder, since its icon can never resolve).
  let reconcileDone = false;
  let reconcileDoneAt = 0;
  // Item guids seen in this session's inventory snapshots. A binding whose
  // item was SEEN and is now gone was used up / dropped / given away, so its
  // shortcut goes at once (retail gmToolbarUI::RemoveShortcut(item, broadcast=1)
  // → Event_RemoveShortCut). One never seen this session (a shortcut restored
  // from the server for an item that no longer exists) is only dropped once
  // the post-login ObjectCreate burst has had NEVER_SEEN_GRACE_MS to land, so a
  // slow login can't delete good shortcuts server-side.
  const seenItemGuids = new Set();
  const NEVER_SEEN_GRACE_MS = 30000;
  // pruneStaleItemBindings: gated. Only sweeps when in_world AND reconcile is
  // finished AND any local binding is old enough AND we have an inventory
  // snapshot to compare against.
  function pruneStaleItemBindings() {
    if (!inWorld) return;
    if (!reconcileDone) return;
    if ((Date.now() - firstBindAt) <= 5000) return;
    // usetarget-2: with no character known (before login, between sessions)
    // a shortcut to yourself cannot be told from a vanished item, and
    // clearing it would delete it server-side (RemoveShortCut) — prune
    // nothing; the next inventory change sweeps again.
    const me = localPlayerGuidNow();
    if (!me) return;
    const handle = window.__sessionHandle ?? null;
    if (typeof handle?.playerInventory !== "function") return;
    const inv = handle.playerInventory();
    if (!Array.isArray(inv) || inv.length === 0) return;
    for (const x of inv) seenItemGuids.add(x.guid >>> 0);
    const neverSeenMayGo = (Date.now() - reconcileDoneAt) >= NEVER_SEEN_GRACE_MS;
    const invGuids = new Set(inv.map((x) => x.guid >>> 0));
    let dirty = false;
    for (let i = 0; i < SLOT_COUNT; i++) {
      const b = state.slots[i];
      if (!b?.itemGuid) continue;
      if (staleBindingAction(b, invGuids, seenItemGuids, neverSeenMayGo, me) === "keep") continue;
      // `?shortcutRetarget=off` only: the old re-bind to another stack of the
      // same wcid ("post-restart objectGuid reuse" — ACE item guids are
      // persistent, and retail never re-binds by class; a merge moves the
      // shortcut instead, see onItemMerge).
      if (!SHORTCUT_RETARGET && b.wcid) {
        const alt = inv.find((x) => (x.wcid >>> 0) === (b.wcid >>> 0));
        if (alt) {
          state.slots[i] = { itemGuid: alt.guid >>> 0, wcid: b.wcid };
          dirty = true;
          // Keep the server in step (same RM→ADD as a fresh bind), or it
          // restores the dead guid on the next login.
          sendRemoveShortcut(i);
          sendAddShortcut(i, alt.guid >>> 0, 0);
          continue;
        }
      }
      state.slots[i] = null;
      dirty = true;
      sendRemoveShortcut(i);
    }
    // Copy-then-free, as in the bind-validity sweep above: only primitives
    // were read, so release the wasm boxes now.
    for (const x of inv) { try { x?.free?.(); } catch (_) {} }
    if (dirty) { saveState(state); for (let i = 0; i < SLOT_COUNT; i++) renderSlot(i); }
  }
  // 2026-10-07 — a slot rendered before its item's ObjectCreate landed (the
  // server shortcut list arrives with PlayerDescription, ahead of the item
  // burst) never re-resolved its icon: nothing re-rendered it. Retry those
  // slots on every inventory change, independent of the prune's gates.
  // usetarget-2: also a self shortcut drawn before the player guid was known
  // (drawn as an item: blank, or the player's own icon), and the reverse.
  function refreshUnresolvedIcons() {
    for (let i = 0; i < SLOT_COUNT; i++) {
      const b = state.slots[i];
      if (!b?.itemGuid) continue;
      const icon = slotEls[i]?.querySelector(".hb-hotbar-slot-icon");
      if (!icon) continue;
      if (icon.dataset.iconOk !== "1" || (icon.dataset.self === "1") !== isSelfBinding(b)) renderSlot(i);
    }
  }
  const onInventoryChanged = () => {
    updateCachedInventoryCooldowns();
    refreshUnresolvedIcons();
    pruneStaleItemBindings();
  };
  // items-6: a merge moves the shortcut with it (retail
  // gmToolbarUI::RecvNotice_FullMergingItem) — item_drag.js dispatches
  // hb:item-merge {from, to} when it sends a StackableMerge.
  const onItemMerge = (ev) => {
    if (!SHORTCUT_RETARGET) return;
    const d = ev?.detail || {};
    const r = retargetBindings(state.slots, d.from, d.to);
    if (r.changed.length === 0) return;
    state.slots = r.slots;
    for (const i of r.changed) {
      sendRemoveShortcut(i);
      sendAddShortcut(i, d.to >>> 0, 0);
    }
    saveState(state);
    for (const i of r.changed) renderSlot(i);
  };
  window.addEventListener("hb:item-merge", onItemMerge);
  // All bus subscriptions use the plugin facade (same channel index.html
  // emits playerInventoryChanged on); previous wave wrongly used the
  // window DOM event bus and the listener never fired.
  const client = ctx?.client ?? window.__pluginClient;
  const onLandblockChanged = () => { inWorld = true; };
  // items-5 — retail UIElement_UIItem::UpdateCooldownDisplay
  // (acclient.c:272052): the overlay goes only on an ITEM whose shared
  // cooldown id is cooling down (CEnchantmentRegistry::OnCooldown on
  // id + 0x8000), for that cooldown's real length; spells never get it.
  // Needs the wasm InventoryItem `sharedCooldown` / `cooldownDuration`
  // getters: a pkg without them (and `?slotCooldown=off`) keeps HUD rec #84's
  // sweep on every slot. A 250 ms timer runs only while a slot is cooling.
  const cdReceivedAt = new Map(); // "spell:layer:start" -> wall-clock s first seen
  let cdTimer = 0;
  let cachedCdByGuid = null;
  function updateCachedInventoryCooldowns() {
    const handle = window.__sessionHandle ?? null;
    let inv = [];
    try { inv = handle?.playerInventory?.() || []; } catch (_) { inv = []; }
    const cdByGuid = new Map();
    let supported = false;
    for (const it of inv) {
      try {
        if (typeof it.sharedCooldown === "number") {
          supported = true;
          cdByGuid.set(it.guid >>> 0, { id: it.sharedCooldown >>> 0, duration: Number(it.cooldownDuration) || 0 });
        }
      } catch (_) {}
      try { it?.free?.(); } catch (_) {}
    }
    cachedCdByGuid = supported ? cdByGuid : null;
    return cachedCdByGuid;
  }
  function clearSlotCooldown(el) {
    if (!el.dataset.cdKey) return;
    el.classList.remove("cooldown-active");
    delete el.dataset.cdKey;
    delete el.dataset.cdStep;
    el.style.removeProperty?.("--hb-cd-dur");
    el.style.removeProperty?.("--hb-cd-delay");
  }
  /** Per-item overlay pass; false = no per-item data (flag off / old pkg). */
  function refreshSlotCooldowns(fromTimer = false) {
    if (!SLOT_COOLDOWN) return false;
    const handle = window.__sessionHandle ?? null;
    let cdByGuid = cachedCdByGuid;
    if (cdByGuid === null && !fromTimer) {
      cdByGuid = updateCachedInventoryCooldowns();
    }
    if (!cdByGuid) return false;
    // Copy-then-free, as buffs-hud.js does: AC start_time is relative
    // (<= 0) at receipt, so remaining = duration + start - time since seen.
    const enchs = [];
    let raw = [];
    try { raw = handle?.playerEnchantments?.() || []; } catch (_) { raw = []; }
    for (const e of raw) {
      try {
        enchs.push({
          spellId: e.spellId >>> 0, layer: e.layer | 0,
          startTime: Number(e.startTime) || 0, duration: Number(e.duration) || 0,
        });
      } catch (_) {}
      try { e?.free?.(); } catch (_) {}
    }
    const nowS = Date.now() / 1000;
    const liveKeys = new Set();
    let anyActive = false;
    for (let i = 0; i < slotEls.length; i++) {
      const el = slotEls[i];
      const b = state.slots[i];
      const cd = b?.itemGuid ? cdByGuid.get(b.itemGuid >>> 0) : null;
      const e = cd ? matchCooldownEnchantment(enchs, cd.id) : null;
      if (!e) { clearSlotCooldown(el); continue; }
      const key = `${e.spellId}:${e.layer}:${e.startTime}`;
      liveKeys.add(key);
      if (!cdReceivedAt.has(key)) cdReceivedAt.set(key, nowS);
      const dur = cd.duration > 0 ? cd.duration : e.duration;
      const remaining = e.duration + e.startTime - (nowS - cdReceivedAt.get(key));
      const step = cooldownStep12(dur, remaining);
      if (step === 0) { clearSlotCooldown(el); continue; }
      anyActive = true;
      el.dataset.cdStep = String(step);
      if (el.dataset.cdKey === key) continue;
      clearSlotCooldown(el);
      el.dataset.cdKey = key;
      el.style.setProperty?.("--hb-cd-dur", `${dur}s`);
      el.style.setProperty?.("--hb-cd-delay", `${-(dur - remaining)}s`);
      el.classList.add("cooldown-active");
    }
    for (const k of Array.from(cdReceivedAt.keys())) if (!liveKeys.has(k)) cdReceivedAt.delete(k);
    if (anyActive && !cdTimer) cdTimer = setInterval(() => refreshSlotCooldowns(true), 250);
    else if (!anyActive && cdTimer) { clearInterval(cdTimer); cdTimer = 0; }
    return true;
  }
  const onSharedCooldown = (e) => {
    updateCachedInventoryCooldowns();
    if (refreshSlotCooldowns(false)) return;
    // HUD rec #84 (2026-06-16) fallback: every slot, fixed 2.5 s sweep.
    const active = ((e?.activeCount ?? e?.detail?.activeCount) ?? 0) >>> 0;
    for (const slot of slotEls) slot.classList.toggle("cooldown-active", active > 0);
  };
  let neverSeenSweepTimer = null;
  let serverMerged = false;
  let statsBus = null;     // per character: the playerStatsUpdated retry (below)
  let itemBus = null;      // inventory / landblock / cooldown listeners
  let disposed = false;
  // 2026-10-18: the bar mounts at page load with ctx.client null and the bus
  // exists only after login, so these bind late through __pluginClientReady
  // (as subscribeStats below). Bound at mount only, they never attached live:
  // a used-up item kept its slot, unresolved icons never re-rendered and no
  // slot showed a cooldown.
  const subscribeItemBus = (c) => {
    if (disposed || itemBus || !c?.events?.on) return;
    itemBus = c.events;
    try {
      itemBus.on("playerInventoryChanged", onInventoryChanged);
      itemBus.on("landblockChanged", onLandblockChanged);
      itemBus.on("sharedCooldownChanged", onSharedCooldown);
    } catch (_) {}
  };
  if (client?.events?.on) subscribeItemBus(client);
  else window.__pluginClientReady?.then?.(subscribeItemBus);
  function finishReconcile(merged) {
    reconcileDone = true;
    reconcileDoneAt = Date.now();
    // PlayerDescription landed, so the player is in the world even if no
    // landblockChanged has been seen by this mount yet.
    if (merged) { inWorld = true; serverMerged = true; unsubscribeStatsReconcile(); }
    pruneStaleItemBindings();
    // One sweep once the never-seen grace has passed: a dead shortcut
    // restored from the server may see no inventory change for minutes.
    if (neverSeenSweepTimer) clearTimeout(neverSeenSweepTimer);
    neverSeenSweepTimer = setTimeout(pruneStaleItemBindings, NEVER_SEEN_GRACE_MS + 500);
  }
  const reconcileTimer = setInterval(() => {
    reconcileAttempts++;
    const merged = reconcileWithServer();
    if (merged || reconcileAttempts > 30) {
      clearInterval(reconcileTimer);
      finishReconcile(merged);
    }
  }, 1000);
  // inventory-session-3: the bar mounts at page load, so a character picked
  // after the 30 s poll gave up never reconciled. Per character, every
  // playerStatsUpdated (PlayerDescription's own among them) retries until
  // one merge lands. The bus exists only after login (__pluginClientReady).
  const onStatsReconcile = () => {
    if (serverMerged || disposed) return;
    if (!reconcileWithServer()) return;
    clearInterval(reconcileTimer);
    finishReconcile(true);
  };
  function unsubscribeStatsReconcile() {
    if (!statsBus) return;
    try { statsBus.off?.("playerStatsUpdated", onStatsReconcile); } catch (_) {}
    statsBus = null;
  }
  if (perChar) {
    const subscribeStats = (c) => {
      if (disposed || serverMerged || statsBus || !c?.events?.on) return;
      statsBus = c.events;
      try { statsBus.on("playerStatsUpdated", onStatsReconcile); } catch (_) { statsBus = null; }
    };
    if (client?.events?.on) subscribeStats(client);
    else window.__pluginClientReady?.then?.(subscribeStats);
  }

  // Opaque API for the context menu (Add To Hotbar flyout) and console.
  // All methods return COPIES of slot data to prevent external mutation;
  // binds go through the same RM→ADD pipeline as the drop path.
  window.__hotbar = Object.freeze({
    getSlot(slotIndex) {
      const i = (slotIndex | 0);
      if (i < 0 || i >= SLOT_COUNT) return null;
      const s = state.slots[i];
      return s ? { ...s } : null;
    },
    bindItemToSlot(slotIndex, guid) {
      const i = (slotIndex | 0);
      const g = (guid >>> 0);
      if (i < 0 || i >= SLOT_COUNT || !g) return false;
      const prev = state.slots[i];
      if (prev) sendRemoveShortcut(i);
      state.slots[i] = { itemGuid: g };
      firstBindAt = Date.now();
      saveState(state);
      renderSlot(i);
      sendAddShortcut(i, g, 0);
      return true;
    },
    bindSpellToSlot(slotIndex, spellId) {
      const i = (slotIndex | 0);
      const s = (spellId | 0);
      if (i < 0 || i >= SLOT_COUNT || !s) return false;
      const prev = state.slots[i];
      if (prev) sendRemoveShortcut(i);
      state.slots[i] = { spellId: s };
      saveState(state);
      renderSlot(i);
      sendAddShortcut(i, 0, s);
      return true;
    },
    removeBinding(slotIndex) {
      const i = (slotIndex | 0);
      if (i < 0 || i >= SLOT_COUNT) return false;
      const prev = state.slots[i];
      state.slots[i] = null;
      saveState(state);
      renderSlot(i);
      if (prev) sendRemoveShortcut(i);
      return true;
    },
    /** First empty VISIBLE slot (row 2 only counts while it is shown),
     *  or null when every visible slot is bound. */
    findFirstEmpty() {
      const n = rowCount * SLOTS_PER_ROW;
      for (let i = 0; i < n; i++) {
        if (!state.slots[i]) return i;
      }
      return null;
    },
    /** Number of slots currently shown (9, or 18 with ShortcutBar2). */
    slotCount() { return rowCount * SLOTS_PER_ROW; },
    getRowCount() { return rowCount; },
    setRowCount(n) { return setRowCount(n); },
    setLocked(locked) { windowCtl.setLocked(!!locked); },
    resetPosition() { windowCtl.resetPosition(); },
    /** The add-on launcher column (outside the retail frame). */
    addonSlot() { return addons; },
  });

  return () => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("hb:item-merge", onItemMerge);
    if (cdTimer) clearInterval(cdTimer);
    for (const un of funnelUnbinds) { try { un?.(); } catch (_) {} }
    clearInterval(reconcileTimer);
    disposed = true;
    unsubscribeStatsReconcile();
    if (neverSeenSweepTimer) clearTimeout(neverSeenSweepTimer);
    clearTimeout(migrateTimer);
    try {
      itemBus?.off?.("playerInventoryChanged", onInventoryChanged);
      itemBus?.off?.("landblockChanged", onLandblockChanged);
      itemBus?.off?.("sharedCooldownChanged", onSharedCooldown);
    } catch (_) {}
    itemBus = null;
    controls.dispose();
    tooltip.dispose();
    overlay.remove();
    try { delete window.__hotbar; } catch (_) { window.__hotbar = undefined; }
  };
}
