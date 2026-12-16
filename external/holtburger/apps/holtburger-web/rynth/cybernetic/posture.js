// Use the same posture keys as the web client (ui/emote_keys.js).
// These change the movement state without sending an emote or chat.
const READY = 0x10000094, SIT = 0x10000096, SITTING = 0x13;

// castArbitrationDiag reports the interpreted forward slot on each
// movement tick. A submitted key alone cannot establish a posture.
function slot(wasm) {
  let word;
  try { word = wasm?.castArbitrationDiag?.(); } catch { return; }
  if (!Number.isInteger(word)) return;
  const kind = (word >>> 4) & 3;
  if (!kind) return "standing";
  return kind === 3 && word >>> 16 === SITTING ? "sitting" : "other";
}

// Compare complete health rests on this character. Alternate until
// each has two observations. Keep checking the other posture every
// fifth trial and return to standing if sitting has no clear benefit.
export function choosePosture({ standing, sitting }) {
  const n = standing.n + sitting.n;
  if (Math.min(standing.n, sitting.n) < 2)
    return standing.n > sitting.n ? "sitting" : "standing";
  const faster = sitting.rate > standing.rate * 1.2;
  return faster !== (n % 5 === 4) ? "sitting" : "standing";
}

export function postureStudy(c, wasm = globalThis.__hbSceneWasm) {
  const { host } = c.bot;
  let safe, disabled, release;
  function press(session, action) {
    try { return session.handleKeyAction(action, true) !== false; }
    catch { return false; }
  }
  function begin(goal) {
    if (!safe || disabled || release || goal.postureTrial || goal.initialStamina != null ||
        c.now - goal.start > 3000 || typeof host.s?.handleKeyAction !== "function" ||
        host.snap.combatMode !== 1 || slot(wasm) !== "standing") return;
    const study = c.memory.restStudy ??= { standing: { n: 0 }, sitting: { n: 0 } };
    const choice = choosePosture(study);
    const trial = goal.postureTrial = { choice, at: c.now };
    if (choice === "standing") trial.lastSeen = c.now;
    else {
      if (!press(host.s, SIT)) {
        trial.invalid = disabled = true;
        c.emit("posture-unavailable", { reason: "input" });
        return;
      }
      release = { session: host.s };
    }
  }
  function stand() {
    if (!release || release.at != null) return;
    // The slot may already belong to a new movement or cast. Never
    // replace it. If the Sit key is still queued, queue Ready after it.
    const current = slot(wasm);
    if (release.session !== host.s || current === "other" || (current === "standing" && release.seen)) {
      release = null;
      return;
    }
    press(host.s, READY);
    release.at = c.now;
  }
  function interrupt(goal) {
    if (goal?.postureTrial) goal.postureTrial.invalid = true;
    stand();
  }
  function observe(goal, clear) {
    safe = c.research && clear && !disabled && !c.memory.pending && !c.bot.loot?.pendingItem;
    if (!safe && !release && !goal?.postureTrial) return;
    const current = slot(wasm);
    if (release?.at != null) {
      if (current !== "sitting" || release.session !== host.s) release = null;
      else if (c.now - release.at >= 1500) {
        // One retry only if the interpreted slot still shows our Sit.
        press(host.s, READY);
        release = null;
        disabled = true;
        c.emit("posture-unavailable", { reason: "release" });
      }
    }
    const trial = goal?.postureTrial;
    if (!trial || trial.invalid) return;
    if (!safe || host.snap.combatMode !== 1 || (release && release.session !== host.s))
      return interrupt(goal);
    if (current === trial.choice) {
      if (release) release.seen = true;
      // Two samples around a paused tab cannot verify the missing time.
      const dt = c.now - trial.lastSeen;
      if (dt > 0 && dt <= 2500) trial.verifiedMs = (trial.verifiedMs || 0) + dt;
      trial.lastSeen = c.now;
    } else if (trial.lastSeen != null || current === "other") interrupt(goal);
    else if (c.now - trial.at >= 2500) {
      interrupt(goal);
      disabled = true;
      c.emit("posture-unavailable", { reason: "unconfirmed" });
    }
  }
  function finish(goal, outcome, change) {
    const trial = goal.postureTrial;
    if (!trial) return;
    stand();
    const elapsed = c.now - goal.start;
    const verifiedMs = trial.verifiedMs || 0;
    const measured = !trial.invalid && verifiedMs >= 25000 && elapsed >= 29000 && elapsed <= 32000 &&
      ["success", "dry"].includes(outcome) && change >= 0;
    if (measured) {
      const row = c.memory.restStudy[trial.choice];
      const rate = change * 30000 / elapsed;
      row.rate = row.n ? row.rate * .7 + rate * .3 : rate;
      row.n++;
    }
    return { requested: trial.choice, verifiedMs, measured };
  }
  return { begin, observe, finish, interrupt };
}
