import { RynthWebHost } from "../rynth/webhost.js";
import { ClientEventKind as K } from "../scene3d/client_event_kinds.js";
import { CHAT_CATEGORY } from "../app/chat_log.js";
import { worldPosition } from "../app/player_location.js";
import { fault, unsupported, invalid, previews } from "./contract.mjs";
import { query, mode, appraisal } from "./views.js";
import { spatialPreview, readWaypoint } from "./spatial.js";
import { inspectSpell } from "./content.js";
import { command } from "./actions.js";
import { InventoryOrders, current, changes } from "./inventory.js";
import { VendorOrders, previewVendor } from "./vendor.js";
import { Jump, jumpPreview, surfaces } from "./jumps.js";
import { path, obstructions, intersection } from "./paths.js";
import { Navigation } from "./navigation.js";

const channels = new Map(Object.entries(CHAT_CATEGORY).map(([key, value]) => [value, key.toLowerCase()]));
// Match ACE recall errors explicitly. A collision can report a separate
// quest denial mid-recall, and channel notifications also use WeenieError.
const recallErrors = new Set([
  0x001d, 0x0498, 0x04cc, 0x055d, 0x0593, // busy, moved, PK timer, academy, Olthoi
  0x047f, 0x0414, 0x054c, 0x0480, 0x0481, 0x0482, // house and allegiance
  0x055f, 0x0560, // PK and PK Lite
]);
const confirmationTypes = ["Undefined", "SwearAllegiance", "AlterSkill", "AlterAttribute",
  "Fellowship", "CraftInteraction", "Augmentation", "YesNo"];
const social = new Map([[K.FELLOWSHIP_UPDATED, "fellowship"], [K.ALLEGIANCE_UPDATED, "allegiance"],
  [K.FRIENDS_UPDATED, "friends"], [K.CONTRACTS_UPDATED, "contracts"], [K.SQUELCH_UPDATED, "squelch"]]);

// Exactly one instance per opt-in pairing. No Rynth heartbeat, inventory
// reservation, input hook or second drain of the client's event queue.
export class LiveSession {
  serial = 0;
  generation = 1;
  closed = false;
  paused = false;
  status = null;
  attack = null;
  pending = new Set();
  appraisals = new Map();
  navigation = new Navigation(this);
  vendorSequence = 0;
  vendorOrders = new VendorOrders(this);
  orders = new InventoryOrders(this);
  jump = new Jump(this);
  lifecycle = { kind: "in-world" };
  lastScan = 0;

  constructor(h, ui, send, disconnect) {
    this.h = h;
    this.ui = ui;
    this.send = send;
    this.disconnect = disconnect;
    this.guid = h.playerGuid();
    const selecting = !this.guid || !h.isPlayerReady();
    if (selecting && !ui.selectCharacter) throw fault("not_in_world", "Enter the world first");
    if (selecting) {
      this.guid = 0;
      this.generation = 0;
      this.lifecycle = this.roster();
    }
    const server = h.serverInfo?.();
    try { this.worldName = server?.name; } finally { server?.free(); }
    this.host = new RynthWebHost(h);
    if (!selecting && this.host.IsPortalSpaceActive()) this.lifecycle = { kind: "portal-space", cause: "initial-entry", worldGeneration: 1 };
    this.host.onEvent(e => this.onEvent(e));
    this.selection = this.host.GetSelectedId();
    this.combatMode = selecting ? "undef" : mode(h);
    this.spells = selecting ? [] : h.playerKnownSpells();
    this.effects = h.liveEffectSignature?.();
    this.waypoint = JSON.stringify(ui.map?.waypoint() ?? null);
    this.emit("lifecycle", { kind: "lifecycle-changed", lifecycle: this.lifecycle });
  }

  roster(rejection) {
    const characters = query(this, { kind: "characters" });
    return { kind: "character-selection", characters,
      maxSlots: this.h.maxCharacterSlots?.() ?? characters.length, rejection };
  }

  phase(lifecycle) {
    this.lifecycle = lifecycle;
    this.emit("lifecycle", { kind: "lifecycle-changed", lifecycle });
    if (this.transition && (lifecycle.kind === "in-world" || lifecycle.kind === "character-selection")) {
      this.settled(this.transition, { kind: "lifecycle", lifecycle: lifecycle.kind, rejection: lifecycle.rejection });
      this.transition = null;
    }
  }

  select(guid, id) {
    if (this.lifecycle.kind !== "character-selection" || !this.ui.selectCharacter) throw invalid("Use the character screen to select a character");
    const row = this.roster().characters.find(c => c.guid === guid);
    if (!row || row.deleteTime || !this.ui.selectCharacter(guid)) throw invalid("Character unavailable");
    this.transition = id;
    this.phase({ kind: "entering-world", characterGuid: guid });
  }

  logout(id) {
    if (this.host.TryGetPlayerPoseLive()?.isOnGround === false) throw invalid("Land before logging out");
    const result = this.ui.logout ? this.ui.logout() : this.h.logOffCharacter();
    this.transition = id;
    this.phase({ kind: "logging-out" });
    this.orders.stop("Logging out");
    this.vendorOrders.finish("Logging out");
    Promise.resolve(result).then(ok => {
      if (ok === false && this.transition === id) this.phase({ kind: "in-world" });
    }, () => { if (this.transition === id) this.phase({ kind: "in-world" }); });
  }

  assertWorld() {
    if (this.closed || this.lifecycle.kind !== "in-world" || this.host.IsPortalSpaceActive() ||
        !this.h.isPlayerReady() || this.h.playerGuid() !== this.guid) throw fault("not_in_world", "Character is outside the world");
  }

  position() { return worldPosition(this.host.TryGetPlayerPoseLive()); }

  async handle(frame) {
    if (this.closed) throw fault("runtime_unavailable", "Game session ended");
    if (frame.kind === "query") return query(this, frame.query);
    if (frame.kind === "command") return command(this, frame.command, frame.wait);
    this.assertWorld();
    if (frame.kind === "screenshot") return this.ui.screenshot(frame);
    if (frame.kind !== "preview") throw invalid("Unknown request");
    const p = frame.preview;
    if (!previews.includes(p.kind)) throw unsupported(p.kind);
    if (p.kind === "vendor") return previewVendor(this, p);
    if (p.kind === "salvage") return { kind: p.kind, outcome: JSON.parse(
      await this.h.liveSalvage(p.tool ?? undefined, Uint32Array.from(p.items), false)) };
    if (p.kind === "spell-inspection") return { kind: p.kind, outcome: await inspectSpell(this, p.spellId) };
    if (p.kind === "item-use-target") return { kind: p.kind, eligible: this.h.canUseWith(p.source, p.target) };
    if (p.kind === "outdoor-path" || p.kind === "indoor-path") return path(this, p);
    if (p.kind === "jump-to") return jumpPreview(this, p);
    if (p.kind === "walkable-surfaces") return surfaces(this, p);
    const doors = p.includeDynamicDoors && obstructions(this, { avoidPortals: false, includeDynamicDoors: true });
    return spatialPreview(this.h, this.position(), p, doors && ((a,b) => intersection(a,b,doors,0)));
  }

  emit(topic, event) {
    if (this.closed) return;
    this.send({ kind: "event", topic, event });
    for (const listener of this.pending) listener(event);
  }

  settled(id, outcome) {
    for (const check of this.pending) check({ correlationId: id, outcome });
  }

  wait(c, response, ms) {
    let finish;
    const promise = new Promise(resolve => {
      finish = outcome => {
        clearTimeout(timer);
        this.pending.delete(check);
        resolve({ ...response, settled: !!outcome, timedOut: !outcome, outcome });
      };
    });
    const check = e => {
      if (e === null) return finish();
      if (e?.correlationId === response.correlationId) return finish(e.outcome);
      if (e?.kind === "navigation-finished" && e.finished.correlationId === response.correlationId) {
        return finish({ kind: "navigation", ...e.finished });
      }
      if (c.kind === "set-combat-mode" && mode(this.h) === c.mode) {
        return finish({ kind: "combat-mode", matched: true, mode: c.mode });
      }
      if (c.kind === "close-container" && (this.h.groundContainerId() !== c.guid ||
          e?.kind === "world-container-closed" && e.guid === c.guid)) {
        return finish({ kind: "close-container", guid: c.guid, settledBy: e?.kind ?? "snapshot" });
      }
      if (c.kind === "request-appraisal" && e?.kind === "appraisal-completed" && e.guid === c.guid) {
        finish({ ...e, kind: "appraisal" });
      }
    };
    const timer = setTimeout(finish, ms);
    this.pending.add(check);
    return { promise, cancel: finish };
  }

  checkConditions() {
    for (const check of this.pending) check();
  }

  pause(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.vendorOrders.finish("Automation paused");
      this.orders.stop("Automation paused");
      this.jump.finish("cancelled");
      this.navigation.finish("cancelled");
      this.stopAttack();
    }
    this.emit("automation", { kind: "automation-paused-changed", paused });
  }

  stopAttack(force = false) {
    if (!force && !this.attack) return;
    this.attack = null;
    this.h.cancelAttack();
    this.emit("combat", { kind: "combat-status-updated", state: "idle" });
  }

  castTarget(target) {
    if (target === this.spellCastTarget) return;
    this.spellCastTarget = target;
    this.emit("magic", { kind: "spell-cast-target-updated", target });
  }

  beginUse(operation, id, item) {
    this.busy = { operation, id, before: item ? current(this) : null, deadline: performance.now() + (operation === "recall" ? 3000 : 15000) };
    this.emit("busy", { kind: "busy-state-changed", busy: operation });
  }

  endUse(error, timedOut = false, teleported = false) {
    if (!this.busy) return;
    const { operation, id, before } = this.busy;
    this.busy = null;
    const result = { operation, succeeded: !error && !timedOut, timedOut, error };
    this.emit("busy", { kind: "busy-operation-finished", ...result });
    this.emit("busy", { kind: "busy-state-changed", busy: null });
    if (operation === "spell-cast") this.castTarget(null);
    if (before) {
      const completion = timedOut ? { kind: "timed-out" } : { kind: "completed", errorMessage: error };
      this.emit("crafting", { kind: "item-use-finished", sequence: id, outcome: completion });
      this.settled(id, { kind: "item-use", sequence: id, completion, ...changes(before, current(this)) });
    } else this.settled(id, { kind: "busy", ...result, teleported });
  }

  onEvent({ kind, u32: guid, u32b, text, f32 }) {
    if (this.closed) return;
    if (social.has(kind)) return this.emit("social", { kind: "social-updated", section: social.get(kind) });
    switch (kind) {
      case K.DISCONNECTED: return this.disconnect();
      case K.CHARACTER_LIST_RECEIVED:
        if (!this.guid) return this.phase(this.roster());
        if (this.lifecycle.kind === "logging-out") {
          this.phase(this.roster());
          // Let the settlement reply flush before the normal logout reload.
          setTimeout(() => this.disconnect(), 100);
          return;
        }
        return this.disconnect();
      case K.JUMP_REFUSED: return this.jump.finish("rejected-launch");
      case K.PORTAL_SPACE_ENTERED: {
        if (!this.guid) return;
        this.waitingForArrival = true;
        this.jump.finish("teleported");
        this.vendorOrders.finish("Portal transition");
        this.orders.stop("Portal transition");
        this.endUse(null, false, true);
        this.navigation.finish("teleported");
        this.stopAttack();
        this.lifecycle = { kind: "portal-space", cause: "teleport", worldGeneration: ++this.generation };
        return this.emit("lifecycle", { kind: "lifecycle-changed", lifecycle: this.lifecycle });
      }
      case K.TELEPORT_ARRIVED:
        this.waitingForArrival = false;
        return;
      case K.VITAL_HEALTH: case K.VITAL_STAMINA: case K.VITAL_MANA:
        return this.emit("vitals", { kind: "vitals-updated" });
      case K.TITLE_UPDATED: return this.emit("character_sheet", { kind: "character-sheet-updated" });
      case K.SHARED_COOLDOWNS: case K.ENTITY_ENCHANTMENTS_UPDATED:
        this.statsDirty = true;
        break;
      case K.PLAYER_STATS_UPDATED:
        this.statsDirty = true;
        return this.emit("character_sheet", { kind: "character-sheet-updated" });
      case K.CHAT_RECEIVED:
        if (this.busy?.operation === "recall") {
          // The web session mirrors WeenieError into chat, with its numeric
          // code in u32. Listen for our own recall before extending the wait.
          if (recallErrors.has(guid) || (u32b === CHAT_CATEGORY.SYSTEM && /has not been attuned/i.test(text))) {
            this.endUse(text || "Recall refused");
          } else if (u32b === CHAT_CATEGORY.RECALL) {
            const name = this.h.objectName(this.guid);
            if (!name || text === name || text?.startsWith(name + " ")) this.busy.deadline = performance.now() + 24000;
          }
        }
        return this.emit("chat", { kind: "chat", channel: channels.get(u32b) ?? "system", message: text ?? "" });
      case K.USE_DONE:
        if (!this.vendorOrders.active && this.busy?.operation !== "recall") this.endUse(null);
        return;
      case K.DOOR_STATE_CHANGED: case K.CONTAINER_OPENED: case K.ENTITY_VISIBILITY_CHANGED:
      case K.ENTITY_DETACHED: case K.ENTITY_ATTACHED: case K.INVENTORY_UPDATED:
        if (guid) this.emit("entities_facts", { kind: "entity-facts-changed", upserted: [guid], removed: [] });
        return;
      case K.USE_FAILED: case K.CHARACTER_ERROR: case K.INVENTORY_ACTION_FAILED:
        if (kind === K.CHARACTER_ERROR && !this.guid) this.phase(this.roster(text || "World entry refused"));
        if (this.vendorOrders.active && kind !== K.CHARACTER_ERROR) this.vendorOrders.finish(text || "Vendor action failed");
        if (kind === K.USE_FAILED && (this.busy?.operation !== "recall" || recallErrors.has(guid))) {
          this.endUse(text || "Action failed");
        }
        if (kind === K.INVENTORY_ACTION_FAILED) this.orders.fail(guid, text);
        return this.emit("errors", { kind: "error-notice", source: "client", message: text || "Action failed" });
      case K.TRADE_UPDATED: {
        this.tradeSignature = null;
        const trade = query(this, { kind: "trade" });
        if (!trade.trade) this.tradeInitiator = null;
        return this.emit("trade", { kind: "trade-updated", trade });
      }
      case K.VENDOR_OPENED:
        this.vendorChanged = true;
        break;
      case K.CONTAINER_CLOSED: return this.emit("inventory", { kind: "world-container-closed", guid });
      case K.OBJECT_APPRAISED: {
        const request = this.appraisals.get(guid);
        this.appraisals.delete(guid);
        this.emit("entities_facts", { kind: "entity-facts-changed", upserted: [guid], removed: [] });
        return this.emit("appraisal", appraisal(this, guid,
          !!(request?.factsOnly && request.expires > performance.now())));
      }
      case K.SOUND_TRIGGERED: return this.emit("audio", { kind: "sound-cue", guid, soundId: u32b, volume: f32 ?? 1 });
      case K.ENTITY_HEALTH:
        if (f32 === 0 && this.attack?.target === guid) this.stopAttack();
        if (f32 != null) this.emit("entities_health", { kind: "entity-health-updated", guid, healthFraction: f32 });
        break;
    }
  }

  confirmation() {
    const pending = this.ui.confirmations?.current();
    if (!pending) return null;
    const { type, ...view } = pending;
    return { ...view, confirmationType: confirmationTypes[type] ?? "Undefined" };
  }

  checkConfirmation() {
    const confirmation = this.confirmation();
    if (this.requestId === confirmation?.requestId) return;
    this.requestId = confirmation?.requestId;
    this.emit("confirmations", { kind: "confirmation-changed", confirmation });
  }

  checkSelection() {
    const guid = this.host.GetSelectedId();
    if (this.selection === guid) return;
    this.selection = guid;
    this.emit("selection", { kind: "selection-changed", guid: guid || null });
  }

  checkWaypoint() {
    const wp = this.ui.map?.waypoint() ?? null;
    const key = JSON.stringify(wp);
    if (key === this.waypoint) return;
    this.waypoint = key;
    this.emit("hud", { kind: "waypoint-changed", waypoint: readWaypoint(this.h, wp) });
  }

  tick(now = performance.now()) {
    if (this.closed || this.lifecycle.kind === "logging-out") return;
    if (!this.guid) {
      if (!this.h.isPlayerReady() || !this.h.playerGuid() || this.ui.entryReady === false ||
          this.host.IsPortalSpaceActive()) return;
      this.guid = this.h.playerGuid();
      this.generation = 1;
      this.statsDirty = true;
      this.phase({ kind: "in-world" });
    }
    for (const [g, job] of this.appraisals) if (now >= job.expires) this.appraisals.delete(g);
    this.ui.markers?.tick(now, this);
    if (this.waitingForArrival || this.host.IsPortalSpaceActive()) return;
    if (this.h.playerGuid() !== this.guid || !this.h.isPlayerReady()) return this.disconnect();
    if (this.lifecycle.kind === "portal-space") {
      this.lifecycle = { kind: "in-world" };
      this.emit("lifecycle", { kind: "lifecycle-changed", lifecycle: this.lifecycle });
    }
    const vendorGuid = this.ui.currentVendor?.() ?? 0;
    if (this.vendorChanged || vendorGuid !== (this.vendorGuid ?? 0)) {
      this.vendorChanged = false;
      this.vendorGuid = vendorGuid;
      this.emit("vendor", { kind: "vendor-updated", vendor: query(this, { kind: "vendor" }) });
    }
    this.vendorOrders.tick(now);
    if (!this.vendorOrders.active && this.busy && now >= this.busy.deadline) this.endUse("Operation timed out", true);
    this.orders.tick(now);
    this.jump.tick(now);
    this.navigation.tick(now);
    this.checkConditions();
    this.checkSelection();
    this.checkConfirmation();
    const current = mode(this.h);
    if (current !== this.combatMode) {
      this.combatMode = current;
      if (this.attack && current !== this.attack.profile.kind) this.stopAttack();
      this.emit("combat", { kind: "combat-mode-updated", mode: current });
    }
    if (now - this.lastScan < 500) return;
    this.lastScan = now;
    this.checkWaypoint();
    if (this.statsDirty) {
      this.statsDirty = false;
      const effects = this.h.liveEffectSignature?.();
      if (effects !== undefined && effects !== this.effects) {
        this.effects = effects;
        this.emit("enchantments", { kind: "enchantments-updated" });
      }
      const spells = this.h.playerKnownSpells();
      if (spells.length !== this.spells.length || spells.some((id, i) => id !== this.spells[i])) {
        this.spells = spells;
        this.emit("spellbook", { kind: "spellbook-updated", spellIds: Array.from(spells) });
      }
    }
    const next = new Set(this.h.nearbyEntityGuids(250));
    if (this.nearby) {
      for (const guid of next) if (!this.nearby.has(guid)) {
        this.emit("entities_lifecycle", { kind: "entity-spawned", guid, name: this.h.objectName(guid) ?? "", wcid: this.h.objectWcid(guid) });
      }
      for (const guid of this.nearby) if (!next.has(guid)) {
        this.emit("entities_lifecycle", { kind: "entity-despawned", guid });
        this.emit("entities_facts", { kind: "entity-facts-changed", upserted: [], removed: [guid] });
        if (this.attack?.target === guid) this.stopAttack();
      }
    }
    this.nearby = next;
  }

  close() {
    if (this.closed) return;
    try {
      this.vendorOrders.finish("Session ended");
      this.orders.stop("Session ended");
      this.jump.finish("cancelled");
      this.navigation.finish("cancelled");
      this.stopAttack();
    } finally {
      this.closed = true;
      for (const check of this.pending) check(null);
      this.host.dispose();
    }
  }
}
