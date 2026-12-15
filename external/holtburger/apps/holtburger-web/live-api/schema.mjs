import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { queries, commands, previews, topics, invalid } from "./contract.mjs";

// Keep the upstream artifact byte-identical for future comparisons. Publish
// only the routes and tagged variants the adapter implements.
const spec = JSON.parse(readFileSync(new URL("./upstream.openapi.json", import.meta.url)));
const ajv = new Ajv({ strict: false, strictNumbers: true, ownProperties: true, logger: false });
for (const [format, min, max] of [
  ["uint", 0, Number.MAX_SAFE_INTEGER], ["uint64", 0, Number.MAX_SAFE_INTEGER],
  ["uint32", 0, 0xffffffff], ["uint16", 0, 65535], ["uint8", 0, 255],
]) {
  ajv.addFormat(format, { type: "number", validate: n => Number.isSafeInteger(n) && n >= min && n <= max });
}
const base = "https://localhost/holtburger";
ajv.addSchema({ $id: base, components: spec.components });
export function validator(type) {
  return ajv.getSchema(base + "#/components/schemas/" + type);
}
const validateFrame = validator("WsClientFrame");
export function checkFrame(frame) {
  if (!validateFrame(frame)) throw invalid("Expected a Live API v1 " + (frame?.kind || "request") + " frame. Check /v1/schema/WsClientFrame.");
}

export const api = structuredClone(spec);
api.info.description = "Browser adapter for Holtburger Live API 1.0. GET / lists runtime limitations.";
const keep = new Set([...Object.keys(queries), "events", "ws", "schemas", "schema/{name}", "preview", "command", "screenshot"]);
for (const path of Object.keys(api.paths)) if (!keep.has(path.slice(4))) delete api.paths[path];
export const schemas = api.components.schemas;
for (const [name, variants] of Object.entries({
  ApiCommand: commands, ApiQuery: Object.values(queries),
  ApiPreviewRequest: previews, ApiPreviewResponse: previews,
})) {
  const schema = schemas[name];
  schema.oneOf = schema.oneOf.filter(v => variants.includes(v.properties.kind.const));
}
schemas.ApiEventTopic.enum = topics;
schemas.CharacterOption.enum = schemas.CharacterOption.enum.filter(name => !name.endsWith("Default"));

export function guide(info) {
  return `# Holtburger Live API 1.0 · holtburger-web
${info.lifecycle} · automation ${info.automationPaused ? "paused" : "enabled"} · sequence ${info.latestEventSeq}
Capabilities: ${info.capabilities.join(", ")}

GET /v1/{${Object.keys(queries).join(", ")}}. GET /v1/screenshot returns a JPEG when rendering.
GET /v1/schemas, /v1/schema/{name}, /v1/openapi.json. Inspect ApiCommand, ApiPreviewRequest and WsClientFrame.
POST /v1/preview with {"kind":"outdoor-coords","coords":"42.3N, 15.8E"} for a read-only conversion.
POST /v1/command with {"command":{"kind":"ui-print","message":"Connected"}}. Commands affect the running character.
Commands: ${commands.join(", ")}. Previews: ${previews.join(", ")}.
GET /v1/events?since=${info.latestEventSeq}&waitMs=5000 or WS /v1/ws (subscribe with topics, since, includeMotionHz).
Topics: ${topics.join(", ")}. Local user messages arrive on automation.

Check info.lifecycle before acting. Use characters and select-character at character selection. GUIDs are unsigned decimal and positions use AC cell-local metres.
Use wait.until=settled for character selection, logout, inventory, vendor orders, spellcasting, use, recalls, jump-to, steering, facing, combat mode, closing a container or appraisal. Check outcome and timedOut.
Filter spells by known, ids, school, search and hasComponents. Spatial probes use resident collision data and have incomplete coverage. The entity scan covers 250 m plus inventory and open containers.
Preview vendor orders before submitting them. Trade revisions belong to the current pairing. Combat updates affect API-started attacks.
Component targets are saved locally for this character. Browser screenshots contain the 3D scene and omit HTML panels.
Unsupported operations return unsupported_capability. Pause API actions in chat with /api pause. Rynth has separate controls. /api off disconnects all subscribers.
`;
}
