// Same format as holtburger-live-api/src/server/discovery.rs. Leave account
// and character fields empty on disk. Native discovery merges GET /v1/info.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export function instancesDirectory() {
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "holtburger", "data", "instances");
  }
  const base = process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
    : process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(base, "holtburger", "instances");
}

export function registerInstance(dir, port) {
  if (!dir) return () => {};
  const address = "127.0.0.1:" + port;
  const record = { schemaVersion: 1, pid: process.pid, client: "holtburger-web", baseUrl: "http://" + address,
    wsUrl: "ws://" + address + "/v1/ws", openApiUrl: "http://" + address + "/v1/openapi.json",
    world: null, account: "", character: null, lifecycle: "in-world", startedAtMs: Date.now() };
  const path = join(dir, process.pid + ".json"), tmp = path + "." + randomUUID();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  function cleanup() {
    process.off("exit", cleanup);
    try { rmSync(path, { force: true }); } catch (e) { console.warn("Discovery cleanup failed", e.message); }
  }
  process.once("exit", cleanup);
  return cleanup;
}
