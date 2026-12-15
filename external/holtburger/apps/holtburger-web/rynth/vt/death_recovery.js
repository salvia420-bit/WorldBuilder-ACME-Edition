// RynthSuite's DeathRecallRun, driven by the existing VT heartbeat. Wall
// time is injected so retries, portal edges and operator holds are testable.
const OWNER = "death-recall";
const CASTER = 0x01000000;
const lb = pose => (pose?.objCellId ?? pose?.landblockId ?? 0) >>> 16;
export class DeathRecovery {
  constructor(bot, options, report) {
    this.bot = bot;
    this.host = bot.host;
    this.options = options;
    this.report = report;
  }
  get active() { return !!this.run; }
  pose() { return this.host.TryGetPlayerPoseLive?.() ?? this.host.TryGetPlayerPose?.(); }
  arm(now) {
    this.cancel();
    const kernel = this.bot.kernel;
    if (!kernel?.running || kernel.operatorHeld) return;
    const get = key => this.options.getValue(key);
    const mode = Number(get("DeathRecallMode")) || 0;
    const leave = Number(get("LeaveGameOnDeath")) || 0;
    const stop = !!get("StopMacroOnDeath");
    const travel = !!get("TravelBackToMyCorpse");
    if (!mode && !stop && !travel && !leave) return;
    this.run = { mode, leave, stop, travel, origin: this.pose(), spell: get("DeathRecallSpellId") || 48,
      item: String(get("DeathRecallItem") ?? "").trim().toLowerCase(), phase: "dead", since: now, attempts: 0 };
    this.bot.router?.cancel?.();
    this.host.StopStick?.();
    this.bot.combat?.disengage?.();
  }
  portal(inside, now) {
    const r = this.run;
    if (!r) return;
    if (inside) {
      if (r.phase === "recall" && r.attempts > 0) r.phase = "teleport";
      r.entered = true;
    } else if (r.phase === "teleport" || r.phase === "dead") {
      r.phase = r.phase === "dead" ? "respawn" : "landing";
      r.since = now;
      r.entered = false;
    }
  }
  cancel() {
    if (!this.run) return;
    this.run = null;
    this.host.releaseCast?.(OWNER);
    this.host.releaseItemAction?.(OWNER);
  }
  finish(reason) {
    const r = this.run;
    this.cancel();
    if (reason) this.report("Recall on death — " + reason);
    if (r.stop || r.leave) this.bot.kernel.holdForOperator?.();
    if (r.leave) {
      const logout = globalThis.window?.__logOutToCharacterSelect;
      if (logout) void logout();
      else this.report("Logout unavailable on this host.");
      return;
    }
    if (r.stop) return;
    if (r.travel && r.origin && this.bot.goto) {
      const { objCellId, landblockId, x, y, z } = r.origin;
      Promise.resolve(this.bot.goto({ lb: objCellId ?? landblockId, x, y, z })).then(
        result => { if (!result?.ok) this.report("Corpse trip failed. " + (result?.error ?? "Route unavailable")); },
        e => this.report("Corpse trip failed. " + e.message));
    }
  }
  tick(now) {
    const r = this.run, h = this.host;
    if (!r) return;
    if (this.bot.kernel?.operatorHeld || !this.bot.kernel?.running) return this.cancel();
    if (now - r.since >= 60000) {
      // A stale pose or a lost portal exit must never initiate travel or logout.
      this.cancel();
      if (r.stop || r.leave) this.bot.kernel.holdForOperator?.();
      this.report("Recall on death timed out waiting for " + r.phase);
      return;
    }
    if (h.IsPortalSpaceActive?.()) { this.portal(true, now); return; }
    if (h.IsPlayerReady?.() === false) return;
    const pose = this.pose();
    const health = h.TryGetPlayerStats?.()?.vitals?.[1]?.current;
    if (health === 0) { r.sawDead = true; return; }
    if (r.phase === "dead" && (r.entered || (r.sawDead && health > 0) ||
        (lb(pose) && lb(r.origin) && lb(pose) !== lb(r.origin)))) this.portal(false, now);
    if (r.phase === "teleport") this.portal(false, now);
    if (r.phase === "dead") return;
    if (r.phase === "landing") {
      if (now - r.since >= 3000) this.finish();
      return;
    }
    if (r.phase === "respawn") {
      if (now - r.since < 5000 || !pose) return;
      if (!r.mode || r.leave) return this.finish();
      Object.assign(r, { phase: "recall", since: now, next: now, start: lb(pose) });
    }
    if (r.attempts && lb(pose) && lb(pose) !== r.start) {
      Object.assign(r, { phase: "landing", since: now });
      return;
    }
    if (now < r.next) return;
    if (r.attempts >= 5) return this.finish("No teleport after five attempts.");
    if (h.GetBusyState?.()) return;
    const items = h.TryGetPlayerInventory?.() ?? [];
    if (r.mode === 2) {
      if (!r.item || !h.UseObject) return this.finish("Set a usable recall item.");
      const name = i => String(i.name ?? "").toLowerCase();
      const item = items.find(i => name(i) === r.item) ?? items.find(i => name(i).includes(r.item));
      if (!item) return this.finish("Recall item missing from inventory.");
      if (h.tryClaimItemAction?.(OWNER) === false) return;
      r.next = now + 6000;
      r.attempts++;
      if (h.UseObject(item.guid) === false) h.releaseItemAction?.(OWNER);
    } else {
      const known = h.TryGetKnownSpells?.();
      if (!h.CastUntargetedSafe || known && !known.includes(r.spell)) return this.finish("Recall spell unavailable.");
      if (!items.some(i => i.equipMask & CASTER)) {
        const wand = items.find(i => i.validLocations & CASTER);
        if (!wand || !h.WieldItem) return this.finish("No caster available.");
        if (h.tryClaimItemAction?.(OWNER) === false) return;
        r.next = now + 1500;
        if (h.WieldItem(wand.guid, CASTER) === false) h.releaseItemAction?.(OWNER);
        return;
      }
      if (h.GetCurrentCombatMode?.() !== 8 && h.ChangeCombatMode) {
        r.next = now + 1200;
        h.ChangeCombatMode(8);
        return;
      }
      if (h.tryClaimCast?.(OWNER) === false) return;
      r.next = now + 4000;
      r.attempts++;
      if (h.CastUntargetedSafe(r.spell) === false) h.releaseCast?.(OWNER);
    }
  }
}
