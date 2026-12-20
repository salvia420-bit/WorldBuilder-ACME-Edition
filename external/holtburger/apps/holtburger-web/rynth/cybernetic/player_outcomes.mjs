// Read-only, single-row diagnostics. The running player never imports this module.
// Work depends on the bounded counters, not the length of the event journal.
import { DatabaseSync } from "node:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { advantage, metrics, PROFILE_LIMIT, currentEncounter } from "./player_encounters.js";

const fraction=(n,d)=>d>0 ? n/d : null;
const amount=x=>Number.isFinite(x) && x>=0 ? x : 0;
const modes={2:"melee",4:"missile",8:"magic"};
const fields=["hit","evade","miss","resist","terrain","fizzle","critical","damage","peak"];

function stream(row,incoming) {
  const r=Object.fromEntries(fields.map(key=>[key,amount(row[key])]));
  const resolved=r.hit+r.evade+r.miss+r.resist;
  const measured=resolved+r.terrain+r.fizzle;
  if (incoming) return {...r,resolved,avoidance:fraction(resolved-r.hit,resolved),
    damagePerAttack:fraction(r.damage,resolved),
    healthSamples:amount(row.samples),meanHealthFraction:fraction(amount(row.pressure),1000*row.samples),
    peakHealthFraction:row.samples>0 ? amount(row.worst)/1000 : null,
    meanMaxHealthFraction:fraction(amount(row.ofMax),1000*row.maxSamples)};
  return {...r,resolved,measured,contact:fraction(r.hit,resolved),
    effectiveContact:fraction(r.hit,measured),damagePerOutcome:fraction(r.damage,measured)};
}

function recent(row,base) {
  const r=metrics(row);
  return {bouts:r.bouts,wins:r.wins,retreats:r.retreats,deaths:r.deaths,lost:r.lost,
    paid:r.paid,xp:r.xp,paidSeconds:r.paidMs/1000,xpPerPaidSecond:r.xpPerSecond,
    xpPerFightSecond:fraction(r.xp*1000,r.ms),winRate:fraction(r.wins,r.bouts),
    contact:r.contact,effectiveContact:r.effectiveContact,avoidance:r.avoidance,
    healthCostPerBout:fraction(r.health,r.bouts*1000),staminaCostPerBout:fraction(r.stamina,r.bouts*1000),
    manaCostPerBout:fraction(r.mana,r.bouts*1000),meanHealthFraction:r.meanPressure,
    incoming:r.incoming,...(base && {preference:advantage(row,base)})};
}

export function outcomeReport(state,level,now) {
  if (!state) return {available:false};
  if (state.version!==1) throw Error("Unknown encounter version");
  const totals={},pools={},baselines={},opponents=[];
  for (const [key,row] of Object.entries(state.streams)) {
    if (/^(in|out)\.(melee|missile|magic|physical|unknown)$/.test(key)) totals[key]=stream(row,key.startsWith("in."));
  }
  for (const [id,name] of [[1,"health"],[3,"stamina"],[5,"mana"]]) {
    const row=state.pools[id];
    if (row) pools[name]=Object.fromEntries(["spent","restored","drops","gains","peak"].map(k=>[k,amount(row[k])]));
  }
  for (const [id,mode] of Object.entries(modes)) {
    const base=state.baselines[id];
    if (currentEncounter(base,now,level)) baselines[mode]=recent(base);
  }
  for (const [code,row] of Object.entries(state.profiles)) {
    const match=/^([1-9]\d{0,9})\/([248])$/.exec(code);
    if (!match || !currentEncounter(row,now,level)) continue;
    const [,type,id]=match;
    opponents.push({type:Number(type),mode:modes[id],observedLevel:row.enemy || null,
      ageSeconds:(now-row.at)/1000,...recent(row,baselines[modes[id]] && state.baselines[id])});
    if (opponents.length===PROFILE_LIMIT) break;
  }
  opponents.sort((a,b)=>a.ageSeconds-b.ageSeconds);
  return {available:true,level,bouts:state.bouts,paid:state.paid,xp:state.xp,unmatched:state.unmatched,
    totals,pools,baselines,opponents};
}

export function readOutcomes(path) {
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
    const row=db.prepare("SELECT memory->'encounters' ledger,memory->>'level' level,"+
      "memory->>'elapsed' elapsed FROM campaign WHERE config->>'variant'='player' LIMIT 1").get();
    if (!row) throw Error("Missing player campaign");
    return outcomeReport(JSON.parse(row.ledger),row.level,row.elapsed);
  } finally {db.close();}
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length!==3) throw Error("One journal path required");
    console.log(JSON.stringify(readOutcomes(process.argv[2]),null,2));
  } catch {
    console.error("Use player_outcomes.mjs with one readable player campaign.sqlite file.");
    process.exitCode=1;
  }
}
