// The same level and name can hide radically different XP on this server.
// Learn only from a single observed kill and XP change in the same snapshot.
// Never share estimates across characters, or attach a quest hand-in to a kill.
export function learnYield(rows, wcid, gain) {
  if (!Number.isInteger(wcid) || wcid <= 0 || !(gain > 0 && Number.isSafeInteger(gain))) return;
  const r = rows[wcid] ??= { n: 0, sum: 0 };
  r.n++;
  r.sum += gain;
}

// ACE can replace a dying monster with its corpse before Combat sees
// zero HP. The private KillerNotification is category 6 with payload 0.
// Broadcasts have a killer GUID. Never match a name from ordinary chat,
// carry a message across sheet samples, or use the amount on its own.
export function noticeYield(target,notice,pose,at,gain,listed,earned,previous) {
  if (!target?.guid || !target.wcid || !target.name || !pose?.objCellId ||
      target.objCellId>>>16!==pose.objCellId>>>16 || !(at>=target.at && at-target.at<=2000) ||
      notice?.u32b!==6 || notice.u32!==0 || typeof notice.text!=="string" ||
      !Number.isSafeInteger(gain) || gain<=0) return;
  const name=target.name, line=notice.text;
  const i=line.indexOf(name), end=i+name.length;
  // Require a full victim name. Similar names can pay the same XP.
  if (i<0 || i>0 && !/^(?:You \w+|Your (?:assault sends|attack stops|killing blow nearly turns|lightning coruscates over)|Blistered by lightning,|Electricity tears|The thunder of crushing|The deadly force of your attack is so strong that) $/.test(line.slice(0,i))) return;
  if (!/^(?:!|'s | (?:apart|catches|cold|died|falls|in|inside-out|into|is|mightily|suffers|through|to|viciously)\b)/.test(line.slice(end))) return;
  if (gain===listed || gain*100===104*listed || gain===previous ||
      earned?.n>=2 && earned.sum===earned.n*gain) return target.wcid;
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

// Some common targets have no agreed ACC level. Do not invent one.
// For voluntary pulls only, compare repeat direct awards against the
// least lucrative proven group in the character's current range.
export function poorAward(rows,wcid,level,lookup) {
  const row=rows?.[wcid];
  if (!(level>=10 && row?.n>=5 && row.sum>0 && !lookup(+wcid))) return false;
  let floor=Infinity;
  for (const [id,p] of Object.entries(rows)) {
    if (!(p.n>=5 && p.sum>0)) continue;
    const tier=lookup(+id);
    if (tier>=.75*level && tier<=1.2*level) floor=Math.min(floor,p.sum/p.n);
  }
  return Number.isFinite(floor) && row.sum/row.n<.4*floor;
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
