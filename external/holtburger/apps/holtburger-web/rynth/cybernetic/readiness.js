// ACC supplies the level thresholds, Endurance contribution and cumulative
// vital costs. The fraction to invest is a policy hypothesis. Check it
// against actual injuries and the character's own sheet, never spend an
// interpolated price or chase a temporary penalty to maximum Health.
function affordableRank(guide, allowed) {
  const upper = guide.costs.findIndex(c => c.xp >= allowed);
  const high = upper < 0 ? guide.costs.at(-1) : guide.costs[upper];
  const low = upper > 0 ? guide.costs[upper-1] : high;
  // Interpolate between published ranks on the log XP scale.
  const fraction = low === high ? 0 : Math.log(allowed / low.xp) / Math.log(high.xp / low.xp);
  const target = allowed < low.xp ? 0 : Math.floor(low.rank + fraction * (high.rank - low.rank));
  return { target, refs: [low.ref,high.ref] };
}

// This estimates the load modifier, not metres per second. Capacity can
// be augmented. Use the client's percentage for all go/no-go decisions.
export function loadAssessment(rule, strength, percent) {
  if (!rule || !Number.isFinite(percent) || percent <= 0 || !(strength?.current > 0)) return;
  const current = strength.current;
  return { percent, strength:current, unaugmentedCapacity:current * rule.perStrength,
    modifier:Math.max(0,Math.min(100,200-percent)) / 100,
    ranksToTravel:Math.max(0, Math.ceil(current * percent / 159) - current) };
}

// A quiet break can end before the posture trial is complete. The net
// stamina gained is still observable, independently of the input used.
export function staminaBreak({at,outcome,change,elapsedMs}) {
  if (outcome === "success" && change > 0 && Number.isFinite(change) && elapsedMs >= 12000 &&
      elapsedMs <= 22000 && Number.isFinite(at)) return { at, rate:20000*change/elapsedMs };
}

export function healthAssessment(guide, stats, pressure = 0, fatigue = 0, burden, multiplier) {
  const health = stats.vitals?.[1], endurance = stats.attributes?.[2]?.base;
  if (!guide || !(health?.max > 0 && endurance > 0 && Number.isInteger(health.ranks) &&
      health.ranks >= 0 && stats.level > 1 && stats.totalXp > 0)) return;
  const levelXp = guide.levels[stats.level];
  // Never extrapolate future earnings or assume the installed world
  // follows the retail curve when the character hasn't earned that much.
  const budget = Math.min(levelXp || stats.totalXp, stats.totalXp);
  const share = .10 + .08 * Math.min(1, Math.max(0, pressure));
  const { target: targetRank, refs } = affordableRank(guide,budget * share);
  const base = Math.round(endurance / 2);
  const expected = base + health.ranks;
  const stamina = stats.vitals[3];
  let enduranceReview;
  if (guide.stamina && stamina?.max > 0 && Number.isInteger(stamina.ranks) && stamina.ranks >= 0) {
    const fraction = .07 + .07 * Math.min(1, Math.max(0, fatigue));
    const planned = affordableRank(guide,budget * fraction);
    enduranceReview = { expected: endurance + stamina.ranks, max: stamina.max, rank: stamina.ranks,
      target: endurance + planned.target, deficit: Math.max(0,planned.target - stamina.ranks), share: fraction, fatigue };
    refs.push(...guide.stamina,...planned.refs);
  }
  const skill = stats.skills?.[21], rule = guide.healing;
  let healing;
  if (rule && skill?.training >= 2 && skill.current > 0 && health.current >= 0 && health.current <= health.max) {
    // The difficulty is based on missing points. Preserve a margin for
    // damage between observations. Do not assume an unappraised kit bonus
    // or treat a skill check below the listed skill as a certain success.
    const missing = health.max - health.current;
    healing = { skill:skill.current, missing, peace:Math.round(missing * rule.peace),
      combat:Math.round(missing * rule.combat),
      topOffBelow:Math.floor(Math.min(.2 * health.max, .5 * skill.current / rule.combat)) };
    refs.push(...rule.refs);
  }
  const load = loadAssessment(guide.burden,stats.attributes[1],burden);
  if (load) refs.push(...guide.burden.refs);
  // The live enchantment distinguishes a temporary reduction from an
  // under-trained vital. Don't infer it from the size of a discrepancy.
  // Retain the permanent build estimate for the spending decision.
  let vitae;
  if (guide.vitae && Number.isFinite(multiplier) && multiplier > 0 && multiplier < 1) {
    vitae = { multiplier, health:Math.round(expected*multiplier),
      stamina:enduranceReview && Math.round(enduranceReview.expected*multiplier) };
    refs.push(...guide.vitae.refs);
  }
  return { level: stats.level, levelXp, budget, share, pressure, endurance, rank: health.ranks, targetRank,
    expected, target: base + targetRank, max: health.max, deficit: Math.max(0, targetRank - health.ranks),
    enduranceReview, healing, load, vitae, refs: [...new Set([...guide.refs,...refs])] };
}

// Keep this purchasing experiment separate from admission, load and
// retreat checks. Two recent deaths may warrant one permanent rank even
// once the acute pressure has passed. A confirmed raise consumes both.
function healthReserve(guide,review,m) {
  const [first,last]=m.lossesSinceHealth || [];
  if (!(review.level>=10 && Number.isFinite(first) && first>=0 && last-first>=60000 &&
      m.elapsed-first<=2700000 && m.elapsed>=last && m.elapsed-last<=1800000)) return;
  const share=.15;
  const {target,refs}=affordableRank(guide,review.budget*share);
  if (target>review.rank) return {share,targetRank:target,lossAt:last,refs:[...new Set(refs)]};
}

// Local ACE Player_Xp.UpdateXpVitae. Use the level at death, not a
// later level on the sheet. The server stores the multiplier as a
// float, rounds each point separately and carries the remaining pool.
export function vitaeCost(multiplier,deathLevel,pool) {
  const points=Math.round(100*(1-multiplier));
  if (!(Number.isFinite(multiplier) && points>=1 && points<=40 &&
      Math.abs(100*(1-multiplier)-points)<.001 &&
      Number.isInteger(deathLevel) && deathLevel>=1 && deathLevel<=275 &&
      Number.isSafeInteger(pool) && pool>=0)) return;
  const scale=deathLevel**2.5*2.5+20;
  let m=Math.fround(multiplier), nextXp, remainingXp=0;
  for (let i=0;i<points;i++) {
    const cost=Math.floor(scale*m**5+.5);
    if (!i) {
      if (pool>=cost) return;
      nextXp=cost-pool;
    }
    remainingXp+=cost;
    m=Math.fround(m+Math.fround(.01));
  }
  return {deathLevel,nextXp,remainingXp:remainingXp-pool};
}

export function readiness(c) {
  const m = c.memory;
  if (!c.research?.vitals) return;
  const recent = [];
  let next = 0, level, threshold, risk, tired, vitae;
  function observe() {
    const hp = c.stats.vitals[1];
    if (!m.quests.earlyExit || m.recoveringSince != null || hp?.current <= 0 || !(hp?.max > 0)) {
      recent.length = 0;
      return;
    }
    while (recent.length && c.now - recent[0].at > 30000) recent.shift();
    const drop = Math.max(0, ...recent.filter(p => c.now - p.at <= 10000).map(p => p.hp - hp.current));
    const stamina = c.stats.vitals[3];
    if (stamina?.max > 0 && stamina.current >= 0) {
      const drain = Math.max(0, ...recent.map(p => (p.stamina ?? 0) - stamina.current)) / stamina.max;
      if (drain >= .25 || stamina.current < .2 * stamina.max) m.tiredAt = c.now;
    }
    recent.push({ at: c.now, hp: hp.current, stamina: stamina?.current });
    // Track the worst net drop, decaying over fifteen played minutes.
    // A series of quiet ticks should not immediately erase a close call.
    const last = m.injury;
    const remaining = last ? Math.max(0, 1 - (c.now - last.at) / 900000) : 0;
    if (drop >= hp.max * .15 && (!last || drop > last.amount * remaining))
      m.injury = { at: c.now, amount: drop };
    const damage = m.injury ? m.injury.amount * Math.max(0,1 - (c.now - m.injury.at) / 900000) : 0;
    const loss = m.danger?.until == null ? 0 : Math.max(0, Math.min(1, (m.danger.until + 780000 - c.now) / 900000));
    const pressure = Math.max(loss, Math.min(1, damage / (.60 * hp.max)));
    const fatigue = m.tiredAt == null ? 0 : Math.max(0,1 - (c.now - m.tiredAt) / 900000);
    // A transient zero during login is not a new spending budget.
    // The last earned total is usable for planning, never as unspent XP.
    const restored = !c.stats.totalXp && c.stats.level === m.level && m.lastXp > 0;
    const sheet = restored ? { ...c.stats, totalXp: m.lastXp } : c.stats;
    c.health = healthAssessment(c.research.vitals,sheet,pressure,fatigue,c.bot.host.TryGetBurden?.(),
      c.research.vitals.vitae && c.bot.host.TryGetVitae?.());
    if (!c.health) return;
    c.health.reserve=healthReserve(c.research.vitals,c.health,m);
    // The supervisor can see the level-up a tick later. Record the
    // refreshed ACC budget as soon as that SQL result arrives.
    if (c.now >= next || level !== c.health.level || threshold !== c.health.levelXp ||
        risk !== (pressure >= .75) || tired !== (fatigue >= .75) || vitae !== c.health.vitae?.multiplier) {
      next = c.now + 120000;
      level = c.health.level;
      threshold = c.health.levelXp;
      vitae = c.health.vitae?.multiplier;
      risk = pressure >= .75;
      tired = fatigue >= .75;
      const player=c.bot.host.GetPlayerId?.();
      const deaths=player && c.bot.host.TryGetObjectIntProperty?.(player,43);
      const prop=k=>c.bot.host.TryGetObjectIntProperty?.(player,k);
      const deathLevel=player && vitae && prop(139);
      const cost=deathLevel && deathLevel<=level && vitaeCost(vitae,deathLevel,prop(129));
      c.emit("health-review", { ...c.health, hp: hp.current, stamina: c.stats.vitals[3]?.current,
        ...(cost && {vitae:{...c.health.vitae,...cost}}),
        serverDeaths:player && Number.isInteger(deaths) && deaths>=0 ? deaths : undefined,
        restored, recentDrop: Math.round(damage), defense: c.stats.skills?.[6]?.base });
    }
  }
  return { observe };
}
