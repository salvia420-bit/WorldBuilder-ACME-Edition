// The target, exact client release, and selected character own a journal.
// Public campaign configuration contains only a digest. No login data is logged.
import { createHash } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { isIP } from "node:net";

export function playerProfile(profile, login) {
  const { world, revision, manifest, host, port, bridge } = profile;
  const { name, account, password, guid } = login;
  const text = s => typeof s === "string" && s.trim() && s.length <= 256;
  if (![world,revision,name,account,password].every(text) || !/^[a-f0-9]{64}$/.test(manifest)
      || guid != null && (!Number.isSafeInteger(guid) || guid <= 0 || guid > 0xffffffff))
    throw Error("Incomplete player identity or manifest");
  if (isIP(host) !== 4 || !Number.isInteger(port) || port < 1 || port >= 65535
      || !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/.test(bridge) || !new URL(bridge).port)
    throw Error("Invalid player endpoint");
  const digest = createHash("sha256").update(JSON.stringify(
    ["observed-v1",world,revision,manifest,host,port,account,name,guid ?? null])).digest("hex");
  return { id:"player-" + digest.slice(0,32), digest, target:{ host,port,bridge }, manifest };
}

export function readPlayer(profilePath, loginPath) {
  const st = lstatSync(loginPath);
  if (!st.isFile() || st.mode & 0o077 || st.uid !== process.getuid()) throw Error("Private login file required");
  const parse = file => {
    try { return JSON.parse(readFileSync(file,"utf8")); }
    catch { throw Error("Unable to read player settings"); }
  };
  const login = parse(loginPath);
  return { ...playerProfile(parse(profilePath), login), login };
}
