// Browser adapter for merklejerk/holtburger 0.27.2, API v1.0.
// Validate the request shape at the relay and check live capabilities in the tab.
export const DEFAULT_PORT = 8769;
export const queries = {
  info: "info", characters: "characters", self: "self-state",
  "self/sheet": "character-sheet", "self/enchantments": "enchantments",
  "self/recalls": "recalls", "self/options": "character-options", "self/component-targets": "component-targets",
  "world/cells": "world-cells", trade: "trade", vendor: "vendor", social: "social",
  "self/spells": "spellbook", "self/death-locations": "death-locations",
  entities: "entities", "entities/{guid}": "entity-detail", inventory: "inventory",
  equipment: "equipment", combat: "combat", selection: "selection",
  "hud/bars": "hud-bars", "hud/status": "hud-status", "hud/waypoint": "waypoint",
  "content/skills": "content-skills", "content/spell-components": "content-spell-components",
  "content/spells": "content-spells", "content/spells/{id}": "content-spell",
};
export const commands = [
  "select-character", "hud-upsert-markers", "hud-clear-markers", "hud-play-cue",
  "respond-confirmation", "set-component-targets", "set-character-option", "vendor-trade", "trade",
  "set-rest-posture", "cancel-rest-posture", "corpse-consent", "chat", "squelch", "fellowship", "friends", "allegiance", "abandon-contract", "logout",
  "set-combat-mode", "begin-combat", "update-combat-profile", "stop-combat", "cast-spell", "recall",
  "use-entity", "request-appraisal", "query-health", "read-book-page", "use-item",
  "salvage", "apply-equipment-set", "auto-merge-container", "inventory", "close-container", "jump-to", "steer", "drive-pulse", "stop-movement", "snap-facing",
  "set-selection", "ui-print", "hud-toast", "hud-set-status", "hud-set-waypoint",
];
export const previews = ["vendor", "outdoor-path", "indoor-path", "jump-to", "walkable-surfaces", "salvage", "item-use-target", "spell-inspection", "outdoor-coords", "sphere-sweep", "raycast"];
export const topics = [
  "lifecycle", "crafting", "entities_facts", "magic", "busy", "spellbook", "confirmations", "errors", "vitals", "character_sheet", "enchantments", "entities_lifecycle", "entities_health", "inventory", "trade", "vendor",
  "appraisal", "combat", "chat", "social", "movement", "selection", "hud", "audio", "automation",
];


export function fault(code, message) {
  return Object.assign(new Error(message), { code });
}
export function invalid(message) { return fault("invalid_request", message); }
export function unsupported(feature) { return fault("unsupported_capability", feature + " is unavailable in this web session"); }
