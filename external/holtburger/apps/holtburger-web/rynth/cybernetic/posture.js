import { supplyBusy } from "./provision.js";

// Use the same posture keys as the web client (ui/emote_keys.js).
// These change the movement state without sending an emote or chat.
const READY = 0x10000094, SIT = 0x10000096, LIE = 0x10000097, SITTING = 0x13, LYING = 0x14;

// castArbitrationDiag reports the interpreted forward slot on each
// movement tick. A submitted key alone cannot establish a posture.
function slot(wasm) {
  let word;
  try { word = wasm?.castArbitrationDiag?.(); } catch { return; }
  if (!Number.isInteger(word)) return;
  const kind = (word >>> 4) & 3;
  if (!kind) return "standing";
  if (kind === 3 && word >>> 16 === LYING) return "lying";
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
  function press(session, action, tap = false) {
    try {
      if (session.handleKeyAction(action,true) === false) return false;
      return !tap || session.handleKeyAction(action,false) !== false;
    }
    catch { return false; }
  }
  const grounded = () => host.TryGetPlayerPoseLive?.()?.isOnGround === true &&
    !host.snap.busy && !host.snap.castBusy && !supplyBusy(c);
  // Some clients never reflect a posture input in the interpreted slot.
  // Compare *requests* against doing nothing at the same kind of stop.
  // Never use this as evidence of the posture or of its ACC multiplier.
  function recoveryTrial(goal,health = false) {
    const hold=!(health ? c.research.vitals?.healthRest : c.research.vitals?.rest) ? "rule"
      : !grounded() ? "ground-or-busy" : host.s.canJumpNow?.() !== true ? "movement" : undefined;
    if (hold) { goal.postureHold=hold; return; }
    const key = health ? "healthRestStudy" : "staminaStudy";
    const study = c.memory[key] ??= { standing:{ n:0 }, lying:{ n:0 } };
    const { standing, lying } = study;
    // ACC ranks health postures without a numeric multiplier. When
    // stranded without a kit, start with the best supported input.
    const safer=health && lying.n>=2 && lying.rate>standing.rate*1.2 &&
      (!!c.memory.supplyRest || goal.initialHp<.55*c.stats?.vitals?.[1]?.max);
    const probe = safer || health && !lying.n || standing.n && (lying.n < 2 ?
      lying.n < standing.n : lying.rate > standing.rate * 1.2 && (standing.n + lying.n) % 5 !== 4);
    goal.postureTrial = { study:key, choice:probe ? "lying" : "standing",
      at:c.now, sample:c.now, observedMs:0 };
    if (!probe) return;
    release = { session:host.s, lying:true };
    if (!press(host.s,LIE,true)) {
      interrupt(goal);
      disabled = true;
      c.emit("posture-unavailable", { reason:"input" });
    }
  }
  function begin(goal) {
    if (goal.postureTrial) return;
    // Keep the last live constraint in the short input window. A slow
    // break alone says nothing about whether a faster input was tried.
    if (c.now - goal.start > 3000) { goal.postureHold ??= "late"; return; }
    goal.postureHold=disabled ? "disabled" : !safe ? "clearance" : release ? "release"
      : typeof host.s?.handleKeyAction !== "function" ? "input" : host.snap.combatMode !== 1 ? "combat"
      : slot(wasm)!=="standing" ? "slot" : undefined;
    if (goal.postureHold) return;
    if (goal.initialStamina != null) return recoveryTrial(goal);
    if (goal.initialHp != null && c.research.vitals?.healthRest && c.pack?.()?.kitUses === 0)
      return recoveryTrial(goal,true);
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
    if (release.session !== host.s || current === "other" || (current === "standing" && release.seen) ||
        current === (release.lying ? "sitting" : "lying")) {
      release = null;
      return;
    }
    press(host.s, READY, release.lying);
    release.at = c.now;
  }
  function interrupt(goal,reason="interrupted") {
    if (goal?.postureTrial) {
      goal.postureTrial.invalid = true;
      goal.postureHold ??= reason;
    }
    stand();
  }
  function observe(goal, clear) {
    safe = c.research && clear && !disabled && !c.memory.pending && !c.bot.loot?.pendingItem;
    if (!safe && !release && !goal?.postureTrial) return;
    const current = slot(wasm);
    if (release?.at != null) {
      if (current !== (release.lying ? "lying" : "sitting") || release.session !== host.s) release = null;
      else if (c.now - release.at >= 1500) {
        // One retry only if the interpreted slot still shows our Sit.
        press(host.s, READY, release.lying);
        release = null;
        disabled = true;
        c.emit("posture-unavailable", { reason: "release" });
      }
    }
    const trial = goal?.postureTrial;
    if (!trial || trial.invalid) return;
    if (!safe || host.snap.combatMode !== 1 || (release && release.session !== host.s))
      return interrupt(goal,!safe ? "clearance" : "session-or-combat");
    if (trial.study) {
      if (!grounded()) return interrupt(goal,"ground-or-busy");
      if (!current || (current !== "standing" && current !== trial.choice) ||
          (release?.seen && current !== trial.choice)) return interrupt(goal,"slot");
      const dt = c.now - trial.sample;
      if (dt > 0 && dt <= 2500) trial.observedMs += dt;
      trial.sample = c.now;
      if (current !== trial.choice) return;
    }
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
    if (trial.study) {
      // Reaching the reserve early is common for starters. A shorter
      // baseline still needs continuous evidence of standing. Keep the
      // full input window for an unverified request to lie down.
      const health = trial.study === "healthRestStudy";
      const duration = health ? 30000 : 20000;
      const complete = trial.observedMs >= duration-3000 && elapsed >= duration-1000;
      const early = !health && trial.choice === "standing" && elapsed >= 15000 && verifiedMs >= elapsed * .9;
      const measured = !trial.invalid && (complete || early) && elapsed <= duration+2000 &&
        (!health || c.pack?.()?.kitUses === 0) &&
        ["success","dry"].includes(outcome) && change >= 0;
      if (measured) {
        const row = c.memory[trial.study][trial.choice], rate = change * duration / elapsed;
        row.rate = row.n ? row.rate * .7 + rate * .3 : rate;
        row.n++;
      }
      return { requested:trial.choice, inputMeasured:measured, verifiedMs };
    }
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
