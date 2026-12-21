// An opponent's displayed level is an initial caution signal. Only
// recent results from the character's current fighting style let it
// attempt a harder fight. No information about unseen opponents.
import { currentEncounter, metrics, roomToExplore } from "./player_encounters.js";

const clamp=x=>Math.max(0,Math.min(1,x));
const safe=r=>r.paid>=3 && r.wins>=.9*r.bouts && !r.retreats && !r.deaths &&
  !r.danger && r.health<=50*r.bouts && r.landed>=3 && r.effectiveContact>=.7;

export function challengeRange(m,now) {
  const db=m.encounters, level=m.level;
  if (!(level>0) || m.lossAt!=null || m.recentDeaths?.some(t=>now-t<600000) ||
      !roomToExplore(db,now,level)) return;
  const mode=db.mode, base=metrics(db.baselines[mode]);
  const start=Math.max(level+1,Math.floor(1.2*level));
  const reserve=clamp(1-base.health/(40*base.bouts));
  const step=Math.max(1,Math.round(level*.2*reserve*base.effectiveContact));
  const run=m.discovery?.smaller;
  const looking=!!(m.discovery?.outing?.lowCost ||
    run?.lower>=10 && run.at<=now && now-run.at<90000);
  // One extra step after repeatedly outgrowing a field. Further growth
  // requires actual victories, contact, low losses and a worthwhile rate.
  let highest=start;
  const proven=new Set(), avoid=new Set(), paid=new Map(), wins=[];
  for (const [key,row] of Object.entries(db.profiles)) {
    const [id,style]=key.split("/").map(Number);
    if (!currentEncounter(row,now,level) || m.types?.[id]?.variable) continue;
    const r=metrics(row);
    if (r.retreats || r.deaths || r.danger || r.health>150*r.bouts) avoid.add(id);
    if (mode!==style || !(row.enemy>start)) continue;
    if (r.bouts>=2 && (!r.wins || r.lost>=r.bouts/2 || r.effectiveContact!=null && r.effectiveContact<.5))
      avoid.add(id);
    if (r.paid>=3 && r.xpPerSecond<base.xpPerSecond*.8 && r.xp/r.paid<=base.xp/base.paid)
      avoid.add(id);
    if (row.paidMeasured && row.enemy<=2.5*level && r.wins===r.bouts && r.health<=50*r.bouts &&
        r.effectiveContact>=.7 && r.xpPerSecond>=base.xpPerSecond*.8) paid.set(id,row.enemy);
    if (row.paidMeasured>=3 && safe(r) && r.xpPerSecond>0 && r.xpPerSecond>=base.xpPerSecond*.8) wins.push([id,row.enemy]);
  }
  for (const [id,enemy] of wins) if (!avoid.has(id)) {
    proven.add(id);
    highest=Math.max(highest,enemy);
  }
  const limit=Math.min(Math.floor(level*2.5),Math.max(highest+step,start+step*(looking?2:1)));
  return {mode,start,limit,proven,avoid,paid,cooling:m.cooldown?.challenge>now};
}

// A win ends a streak against smaller opponents. Its own type remains
// eligible at exactly the measured level. One success cannot raise the
// limit for unrelated foes, and unproven trials are still paced.
export function canAssess(range,id,level) {
  return !!range && !range.avoid.has(id) && (!range.cooling || range.proven.has(id)) &&
    level>range.start && (level<=range.limit || level===range.paid.get(id));
}

export function challengeFor(range,p,m) {
  if (!range || !p.wcid || !p.guid || p.avoid || m.types?.[p.wcid]?.variable ||
      !Number.isInteger(p.level) || !canAssess(range,p.wcid,p.level)) return;
  return {level:p.level,mode:range.mode,limit:Math.max(p.level,range.limit),proven:range.proven.has(p.wcid)};
}

// Test the particular target that was assessed, never a lookalike.
// A new opponent, serious loss or repeated failures end the trial early.
export function sameChallenge(g,p) {
  return !!(g?.challenge && p && g.guid===p.guid && g.wcid===p.wcid &&
    p.level===g.challenge.level && p.level<=g.challenge.limit && !p.avoid);
}

export function stopChallenge(g,p,hp,stamina,elapsed,exchange,company) {
  if (!sameChallenge(g,p)) return "identity";
  if (company) return "company";
  if (hp<.8 || g.startHp-hp>=.18 || stamina<.5) return "reserves";
  if (exchange) {
    if (exchange.mode && exchange.mode!==g.challenge.mode) return "mode";
    const missed=exchange.failed+exchange.terrain+exchange.fizzles;
    if (missed>=3 && missed>2*exchange.landed) return "contact";
  }
  const progress=p.targetHp>=0 && g.targetHp>=0 && g.targetHp-p.targetHp>=.1;
  if (elapsed>20000 || elapsed>=8000 && !progress && !exchange?.landed) return "duration";
}
