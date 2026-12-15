// Check response shapes on a running, already paired game without sending
// any commands. Log schema paths only, never the player's data.
import { queries, DEFAULT_PORT } from "./contract.mjs";
import { api, validator } from "./schema.mjs";

const port = Number(process.argv[2] ?? DEFAULT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Expected a loopback port");
const base = "http://127.0.0.1:" + port + "/v1/";
const checked = new Set();

function check(schema, value) {
  if (schema.anyOf) {
    if (value === null && schema.anyOf.some(s => s.type === "null")) return;
    return check(schema.anyOf.find(s => s.$ref), value);
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) throw Error("Expected array");
    for (const row of value) check(schema.items, row);
    return;
  }
  const name = schema.$ref.split("/").pop();
  const validate = validator(name);
  if (!validate(value)) {
    const err = validate.errors[0];
    throw Error(name + " " + err.instancePath + " " + err.message);
  }
}

async function get(route, path = route) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(35000), redirect: "error" });
  if (!response.ok) throw Error("HTTP " + response.status + " for " + route);
  const body = await response.json();
  const schema = api.paths["/v1/" + route].get.responses["200"].content["application/json"].schema;
  check(schema, body);
  checked.add(route);
  return body;
}

const info = await get("info");
await get("characters");
if (info.lifecycle !== "in-world") throw Error("Enter the world to check the remaining routes.");
for (const route of Object.keys(queries)) {
  if (checked.has(route)) continue;
  const path = {
    entities: "entities?limit=100&includeFacts=true",
    "entities/{guid}": "entities/" + info.characterGuid + "?properties=true",
    "content/spells": "content/spells?ids=1,2,3",
    "content/spells/{id}": "content/spells/1",
  }[route];
  try { await get(route, path); }
  catch (error) { console.error(route, error.message); process.exitCode = 1; }
}
console.log(checked.size + "/" + Object.keys(queries).length + " query responses matched the upstream schemas.");
await get("events", "events?since=" + info.latestEventSeq);
console.log("Event page validated.");
