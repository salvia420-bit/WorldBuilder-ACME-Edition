import { readSquelch, SQUELCH_ALL } from "../app/social_commands.js";
import { CHANNEL_MAP, TURBINE_CMDS, runSoulEmote, predictLocalEmote } from "../app/slash_commands.js";
import { commands, fault, invalid, unsupported } from "./contract.mjs";
import { tradeAction } from "./interactions.js";
import { setOption } from "./options.js";
import { spellRecord, setTargets } from "./content.js";
import { convert } from "./spatial.js";
import { modes, mode, recalls } from "./views.js";

function text(value) {
  const line = value.trim();
  if (!line || /[\0\r\n]/.test(line)) throw invalid("Expected a nonempty single line");
  return line;
}

// Use the same input actions as the game keyboard. The movement interpreter
// sends a forward substate and releases the held pose on the next movement.
const postures = ["standing", "crouching", "sitting", "lying"];
function posture(s, name) {
  const index = postures.indexOf(name);
  if (index < 0) throw invalid("Unknown posture");
  if (s.ui.commandInterpreter === false) throw unsupported("Rest with cmdInterp=off");
  if (index && mode(s.h) !== "peace") throw invalid("Leave combat before resting");
  if (index && s.host.TryGetPlayerPoseLive()?.isOnGround === false) throw invalid("Land before resting");
  if (index) s.navigation.stop();
  const action = 0x10000094 + index;
  s.h.handleKeyAction(action, true);
  s.h.handleKeyAction(action, false);
  predictLocalEmote(index ? 0x41000011 + index : 0x41000003, true);
}

function chat(h, a, ui) {
  if (a.kind === "server-command") return h.sendChat("@" + text(a.command.trim().replace(/^[@/]/, "")));
  if (a.kind === "soul-emote") {
    const token = text(a.token).replace(/^\//, "").toLowerCase();
    const entry = h.resolveSoulEmote(token);
    if (!entry) throw invalid("Unknown soul emote");
    try {
      const result = runSoulEmote(h, entry, token);
      if (result.error) throw invalid(result.error);
      if (result.echo) ui.print(result.echo);
    } finally { entry.free?.(); }
    return;
  }
  const msg = text(a.message);
  switch (a.kind) {
    case "say": return h.sendChat(msg);
    case "tell":
      if (a.target.kind === "npc") return h.tellNpc(a.target.guid, msg);
      return h.sendTell(text(a.target.name), msg);
    case "emote": return h.sendEmote(msg);
    case "channel": {
      const key = ({ allegiance: "a", "allegiance-broadcast": "ab" })[a.channel] ?? a.channel;
      if (Object.hasOwn(CHANNEL_MAP, key)) return h.sendChannel(CHANNEL_MAP[key], msg);
      if (Object.hasOwn(TURBINE_CMDS, key)) return h.sendTurbineChannel(TURBINE_CMDS[key].type, msg);
      throw unsupported(a.channel);
    }
    default: throw unsupported(a.kind);
  }
}

function fellowship(h, a) {
  switch (a.kind) {
    case "create": return h.fellowshipCreate(text(a.name), true);
    case "invite": return h.fellowshipRecruit(a.target);
    case "uninvite": return h.fellowshipDismiss(a.target);
    case "promote-leader": return h.fellowshipAssignNewLeader(a.target);
    case "leave": case "disband": return h.fellowshipQuit(a.kind === "disband");
    case "set-open": return h.fellowshipChangeOpenness(a.open);
    default: throw unsupported(a.kind);
  }
}


function cast(s, { spellId, aim }) {
  const { h, host, guid } = s;
  const spell = spellRecord(h, spellId);
  if (!spell || !h.playerKnownSpells().includes(spellId)) throw invalid("Unknown spell");
  if (aim.kind === "untargeted" && !spell.isUntargeted) throw invalid("This spell requires a target");
  if (spell.isSelfTargeted) { h.castTargetedSpell(guid, spellId); return s.castTarget(guid); }
  if (spell.isUntargeted) return h.castUntargetedSpell(spellId);
  const target = aim.selection ?? host.GetSelectedId();
  if (!target) throw invalid("Select a spell target");
  h.castTargetedSpell(target, spellId);
  s.castTarget(target);
}

function attack(session, { target, profile }) {
  const { h } = session;
  const height = { high: 1, medium: 2, low: 3 }[profile.height];
  const level = profile.kind === "melee" ? profile.power : profile.accuracy;
  if (!target || !(level >= 0 && level <= 1)) throw invalid("Invalid attack target or level");
  if (mode(h) !== profile.kind) throw invalid("Set the matching combat mode before attacking");
  if (profile.kind === "melee") h.attack(target, height, level);
  else h.missileAttack(target, height, level);
  session.attack = { target, profile };
  session.emit("combat", { kind: "combat-status-updated", state: "active", target });
}

function dispatch(s, c, id) {
  const { h, host, ui } = s;
  const a = c.action;
  switch (c.kind) {
    case "select-character": return s.select(c.guid, id);
    case "respond-confirmation":
      if (!ui.confirmations?.answer(c.requestId, c.accepted)) throw invalid("Confirmation expired or already answered");
      return s.checkConfirmation();
    case "set-component-targets": return setTargets(s, c);
    case "set-character-option": return setOption(h, c);
    case "vendor-trade": return s.vendorOrders.start(c, id);
    case "trade": return tradeAction(s, a);
    case "chat": return chat(h, a, ui);
    case "corpse-consent": return h.corpseConsent(text(a.playerName), a.kind === "grant");
    case "set-rest-posture": return posture(s, c.posture);
    case "cancel-rest-posture": return posture(s, "standing");
    case "fellowship": return fellowship(h, a);
    case "squelch": {
      if (a.kind === "add") return h.modifyCharacterSquelch(0, text(a.name), true, SQUELCH_ALL);
      const row = readSquelch(h).characters.find(row => row.guid === a.guid);
      if (!row) throw invalid("No such squelch");
      return h.modifyCharacterSquelch(a.guid, row.name, false, SQUELCH_ALL);
    }
    case "friends": return a.kind === "add" ? h.addFriend(text(a.name)) : h.removeFriend(a.guid);
    case "allegiance":
      if (a.kind === "query") return h.allegianceUpdateRequest(true);
      return a.kind === "swear" ? h.swearAllegiance(a.target) : h.breakAllegiance(a.target);
    case "abandon-contract": return h.abandonContract(c.id);
    case "logout": return s.logout(id);
    case "recall":
      if (!recalls(h, s.guid).includes(c.destination)) throw invalid("Unavailable recall");
      if (c.destination === "pk-arena") return h.teleToPkArena();
      if (c.destination === "pk-lite-arena") return h.teleToPklArena();
      if (c.destination === "lifestone") return h.teleToLifestone();
      if (c.destination === "allegiance-hometown") return h.recallAllegianceHometown();
      return h.recallDestination(c.destination);
    case "set-combat-mode": return h.setCombatMode(modes[c.mode]);
    case "begin-combat": return attack(s, c);
    case "update-combat-profile":
      if (!s.attack || s.attack.profile.kind !== c.profile.kind) throw invalid("No matching Live API attack");
      return attack(s, { target: s.attack.target, profile: c.profile });
    case "stop-combat": return s.stopAttack(true);
    case "cast-spell": return cast(s, c);
    case "salvage": return h.liveSalvage(c.tool ?? undefined, Uint32Array.from(c.items), true).then(json => {
      const outcome = JSON.parse(json);
      s.emit("crafting", { kind: "salvage-submitted", sequence: id, outcome });
      if (outcome.kind !== "dispatched") throw invalid(outcome.reason ?? "Salvage inputs changed or require appraisal");
    });
    case "inventory": case "auto-merge-container": case "apply-equipment-set":
      return s.orders.start(c, id);
    case "use-entity":
      if (!c.unrestricted && !h.canUseObject(c.guid)) throw invalid("Entity is unavailable for direct use");
      return h.useObject(c.guid);
    case "use-item":
      if (c.target != null) {
        if (!h.canUseWith(c.source, c.target)) throw invalid("Ineligible item target");
        return h.useWithTarget(c.source, c.target);
      }
      if (!h.canUseObject(c.source)) throw invalid("Item is unavailable for direct use");
      return h.useObject(c.source);
    case "query-health": return h.queryHealth(c.guid);
    case "read-book-page": return h.bookPageData(c.book, c.pageIndex);
    case "request-appraisal": {
      if (s.appraisals.has(c.guid)) throw invalid("Another appraisal for this object is pending");
      s.appraisals.set(c.guid, { factsOnly: !!c.factsOnly, expires: performance.now() + 30000 });
      try { return h.requestAppraisal(c.guid); }
      catch (error) { s.appraisals.delete(c.guid); throw error; }
    }
    case "close-container": return h.noLongerViewingContents(c.guid);
    case "jump-to": return s.jump.start(c, id);
    case "steer": return s.navigation.start(c, id);
    case "snap-facing": return s.navigation.face(c, id);
    case "drive-pulse": return s.navigation.pulse(c);
    case "stop-movement": return s.navigation.stop();
    case "set-selection":
      if (!host.SelectObject(c.guid ?? 0)) throw unsupported("Selection");
      return s.checkSelection();
    case "ui-print": return ui.print(c.message, c.style);
    case "hud-upsert-markers": return ui.markers.upsert(c.markers, s);
    case "hud-clear-markers": return ui.markers.clear(c.namespace);
    case "hud-play-cue": return ui.playCue(c.cue);
    case "hud-toast":
      if (c.cue != null) ui.playCue(c.cue);
      return ui.toast(c.message, c.level);
    case "hud-set-status":
      s.status = c.content ? { title: c.title, content: c.content } : null;
      ui.status(s.status);
      return s.emit("hud", { kind: "status-changed", status: s.status });
    case "hud-set-waypoint": {
      if (!ui.map) throw unsupported("World map");
      if (!c.waypoint) ui.map.clearWaypoint();
      else {
        const { outdoorCoords: p } = convert(h, c.waypoint);
        ui.map.setWaypoint(p.lon + .05, p.lat + .05, c.waypoint.label);
      }
      return s.checkWaypoint();
    }
    default: throw unsupported(c.kind);
  }
}

const immediate = new Set(["hud-upsert-markers", "hud-clear-markers", "hud-play-cue", "set-component-targets", "ui-print", "set-selection", "hud-set-status", "hud-toast", "hud-set-waypoint", "stop-movement"]);
const waitable = new Set(["select-character", "logout", "vendor-trade", "jump-to", "inventory", "apply-equipment-set", "auto-merge-container",
  "cast-spell", "recall", "use-item", "use-entity", "steer", "snap-facing", "set-combat-mode", "close-container", "request-appraisal"]);

export async function command(session, c, wait = {}) {
  if (c.kind !== "select-character") session.assertWorld();
  if (!commands.includes(c.kind)) throw unsupported(c.kind);
  if (session.paused && !["ui-print", "hud-toast", "hud-set-status"].includes(c.kind)) {
    throw fault("automation_paused", "Resume automation in the game with /api resume");
  }
  const settle = wait.until === "settled";
  if (settle && !immediate.has(c.kind) && !waitable.has(c.kind)) throw unsupported("Settlement for " + c.kind);
  const correlationId = ++session.serial;
  const response = { accepted: true, settled: immediate.has(c.kind), timedOut: false, latestEventSeq: 0, correlationId };
  // A turn or move can complete synchronously when already at the goal.
  const pending = settle && !response.settled && session.wait(c, response, Math.min(wait.timeoutMs ?? 10000, 30000));
  try {
    if (["inventory", "apply-equipment-set", "auto-merge-container", "vendor-trade", "salvage"].includes(c.kind) && (session.orders.active || session.vendorOrders.active)) throw invalid("Inventory order in progress");
    const operation = { "cast-spell": "spell-cast", "use-entity": "use",
      "use-item": c.target ? "use-with-target" : "use", recall: "recall" }[c.kind];
    if (operation && session.busy) throw invalid("Another use or cast is in progress");
    const result = dispatch(session, c, correlationId);
    if (operation) session.beginUse(operation, correlationId, c.kind === "use-item");
    await result;
    if (pending) session.checkConditions();
  } catch (error) {
    pending?.cancel?.();
    if (typeof error === "string") throw invalid(error);
    throw error;
  }
  return pending ? pending.promise : response;
}
