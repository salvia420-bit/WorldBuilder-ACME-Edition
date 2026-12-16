// The same level and name can hide radically different XP on this server.
// Learn only from a single observed kill and XP change in the same snapshot.
// Never share estimates across characters, or attach a quest hand-in to a kill.
export function learnYield(rows, wcid, gain) {
  if (!Number.isInteger(wcid) || wcid <= 0 || !(gain > 0 && Number.isSafeInteger(gain))) return;
  const r = rows[wcid] ??= { n: 0, sum: 0 };
  r.n++;
  r.sum += gain;
}

// Reject a choice of destination only through the existing eligibility
// rules. Three pseudo-observations of 800 XP damp small samples.
// Walk cost still matters.
export function yieldBonus(rows, wcid) {
  const r = rows?.[wcid];
  if (!r || r.n < 3) return 0;
  const mean = (2400 + r.sum) / (3 + r.n);
  return Math.min(12, Math.max(-18, 16 * Math.log2(mean / 800)));
}

// Before direct kill observations existed, the journal recorded exact
// matched hunt results. Use just those single, same-tick contacts on replay.
export function replayYields(events) {
  const rows = {};
  let at, xp, hunt, direct, ambiguous;
  function flush() {
    if (direct) learnYield(rows, direct.wcid, direct.gain);
    else if (!ambiguous && hunt?.matched) learnYield(rows, hunt.wcid, xp?.gain);
  }
  for (const { type, data } of events) {
    const e = JSON.parse(data);
    if (e.at !== at || type === "session") {
      flush();
      at = e.at;
      xp = hunt = direct = undefined;
      ambiguous = false;
    }
    if (type === "combat-yield") direct = e;
    if (type === "xp") { if (xp) ambiguous = true; xp = e; }
    if (type === "hunt-result") { if (hunt) ambiguous = true; hunt = e; }
  }
  flush();
  return rows;
}
