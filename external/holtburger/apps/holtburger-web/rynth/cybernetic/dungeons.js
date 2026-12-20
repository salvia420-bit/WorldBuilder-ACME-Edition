// A trial starts at the decision to leave the field. Only an observed
// arrival in the intended EnvCell starts the indoor measurement. Neither
// a shortcut nor a successful UseDone is an entry receipt.
import { isEnvCellId, worldToOutdoorCell, worldXY } from "../nav_frame.js";
import { distance } from "./trail.js";
import { routeExposure } from "./landscape.js";
import { nearLevel } from "./route_graph.js";
import { selectRoute } from "./route_policy.js";
import { buyerReturn, elixirSellers, focusArrival, focusSellers, healedShopper, localAlternative, localPreparation, paidStall, pawnBuyers } from "./resupply.js";
import { studyTier } from "./item_magic.js";
import { healer, retrySupplier, tradeRoom, paidOffers, repeatedLoad } from "./economy.js";
import { poorAward } from "./yields.js";
import { staminaFraction, supplyBusy } from "./provision.js";
import { needsElixirStop, refillFits, repeatedDepletion } from "./stamina.js";
import { inSection, portalApproach, roomGoals, roomPressure } from "./rooms.js";
import { dungeonRecovery, fasterStaminaRest } from "./recovery.js";
import { gateContact, portalRefusal } from "./access.js";
import { random } from "./memory.js";
import { linkedRecall,passage,portalRecall,recordHunt,sameLanding } from "./recall_magic.js";
import { delivery, finishTrophyFight, provenReturn, trophyChoices, trophyFor } from "./trophies.js";
import { dueBonus } from "./broker.js";
import { testResult, trialWeapon, tuskerTrial } from "./tusker.js";
import { exitAllowed, exitArrival, exitMatch, nearbyExit } from "./surface.js";
import { approachHazards, challengePlan, crossesHazard, encounterReview, productiveGroup, recentPeerGroup, recoveryCapacity, scoutGrounds, townTrial } from "./prospect.js";

const outside = p => !!p?.objCellId && (p.objCellId & 65535) <= 64;
const same = (p,q) => p.wcid === q.wcid && p.name === q.name;

// Higher-tier trials need just one witnessed dangerous landing. Match
// the actual entrance, not the Facility Hub portal of the same name.
function riskyLanding(c,s) {
  const {routes,research,now}=c;
  return research.evidence?.some(e=>e.predicate==="entryCrowd" && e.value===s.lb &&
      e.samples>=1 && s.entrances.some(p=>same(p,e))) ||
    routes?.crowds?.some(e=>now>=routes.at && now-routes.at<=30000 &&
      e.lb===s.lb && e.name===s.name && e.maximum>=4 && s.entrances.some(p=>same(p,e)));
}
const allowed = (limit, level) => (!limit?.min || level >= limit.min) && (!limit?.max || level <= limit.max);
const gemIn = (items, hub) => hub && items.find(i => same(i,hub.gem) && i.guid && !i.equipMask);
const land = p => p.building ? { ...p } :
  { ...p, objCellId: worldToOutdoorCell(...worldXY(p.objCellId,p.x,p.y),p.z).lb };
const atBuilding = (pose,gate) => !!gate?.building && isEnvCellId(pose.objCellId) &&
  pose.objCellId >>> 16 === gate.objCellId >>> 16;
const nearest = (pose, points) => points.slice().sort((a,b) => distance(pose,a) - distance(pose,b))[0];
const rate = (xp, ms) => ms > 0 ? Math.round(xp * 60000 / ms) : 0;

// Longest ACE linked-generator delay at each verified hunting ground.
// 4219 = 7 minutes, 7924 = 5, 7932 = 4. A verified dry search
// already spent 90 seconds waiting for the last group to respawn.
const respawnMinutes={193:7,643:5,644:7,646:5,658:5,22344:5,22345:4,23366:5,23619:5};

// A lone stronger creature cannot justify repeating a room full of
// starter encounters. Weight the residents by ACC placement counts.
export function populationFit(site,level) {
  const near = site.population.reduce((count,p) =>
    count + (p.level >= level*.8 && p.level <= level*1.2 ? p.n : 0),0) / site.n;
  return { near, outgrown:level >= 10 && site.mean < .6 * level && near < 1/3 };
}

// A dungeon whose near band dominates is still a peer destination even
// when a few stronger residents raise the world or wiki peak. The
// population fit governs admission; one strong creature must not veto
// an otherwise near-level starter population (e.g. Rithwic Crypt,
// Banderling Hovel, Seaside Lair).
export function mixedPeerSite(site,level) {
  const fit=populationFit(site,level);
  return !site.alternatePeak && fit.near>=.8 && site.mean<=level*1.2;
}

// A higher wiki estimate increases risk. It cannot create a peer.
// In the Burrow both Female Tusker variants are 15 in the world and
// all 42 placements resolve to those variants. The wiki gives 20.
function knownBelow(site,level,levels) {
  return level>=10 && site?.peak>0 && site.peak<.8*level && site.n>=4 &&
    site.population.every(p=>p.level>0 && p.level<=site.peak && levels?.[p.wcid]===p.level) &&
    site.population.reduce((n,p)=>n+p.n,0)===site.n;
}

function weakSample(site,level,mix,levels) {
  return level>=10 && site?.peak>0 && (Math.max(site.peak,site.alternatePeak || 0)<.8*level ||
    knownBelow(site,level,levels)) &&
    mix?.known>=4 && mix.near===0;
}

// Count matched XP receipts at the live level, including a level-up
// inside the dungeon. Surface fights and hits during recall do not
// belong to the population sample.
export function indoorReceipt(run,e) {
  if (run?.phase!=="inside" || run.entry==null || run.entry>e.at || run.exit!=null ||
      !(e.creatureLevel>0 && e.level>0 && e.gain>0) || !isEnvCellId(e.pose?.objCellId) ||
      e.pose.objCellId>>>16!==run.lb) return;
  const mix=run.encounters ??= {known:0,near:0};
  mix.known++;
  if (e.creatureLevel>=.8*e.level && e.creatureLevel<=1.2*e.level) mix.near++;
  const trial=run.trial;
  if (trial?.residents.includes(e.wcid) && e.creatureLevel===trial.tier && e.gain>=trial.xp) {
    run.testWins=(run.testWins || 0)+1;
    run.testXp=(run.testXp || 0)+e.gain;
    run.slowestMs=Math.max(run.slowestMs || 0,e.at-(run.firstContact ?? run.lastTest ?? run.entry));
    run.lastTest=e.at;
    delete run.firstContact;
  }
}

// A verified kill notification can arrive without an increment in the
// melee loop. These observations overlap. Use the larger count as a
// lower bound, never add the two or count awards during the return.
function indoorCount(run,m) {
  return Math.max(run.encounters?.known ?? 0,(run.exitKills ?? m.metrics.kills)-run.entryKills);
}

// A withdrawal remains a loss. Keep just enough evidence to consider
// one shorter visit after gaining a level. The observed minimum must
// include the return, and the comparison charges all travel and prep.
export function withdrawalSample(result) {
  if (result.reason==="withdrawal" && result.entered && result.closeCall===false &&
      result.minHp>0 && result.landingHp>=result.minHp && result.exitHp>=result.minHp &&
      result.recallLoss>=Math.max(0,result.exitHp-result.landingHp) &&
      result.returnMs>0 && result.returnMs<=30000 && result.comparisonRate>result.previousRate &&
      result.indoorXp>0 && result.indoorKills>=4 && result.crowd<=2)
    return {minHp:result.minHp,exitHp:result.exitHp,rate:result.comparisonRate};
}

function shorterVisit(c,prior,threat,pack,stress) {
  const last=prior?.withdrawal, build=prior?.build, mix=prior?.encounters;
  const {level,vitals}=c.stats, hp=vitals[1];
  return !!(last && prior.reason==="withdrawal" && prior.entries===1 && !prior.deaths &&
    !prior.pathMisses && mix?.known>=4 && mix.near>=2 && 3*mix.near>=mix.known &&
    level>build?.level && threat<=level && hp.max>=build.hp && vitals[3].max>=build.stamina &&
    last.minHp>=.375*build.hp && last.exitHp>=.6*build.hp && prior.recallLoss<=.3*hp.max &&
    stress<=.25 && c.health?.deficit<=2 && hp.current>=.98*hp.max &&
    c.health?.expected>0 && hp.max>=.95*c.health.expected && pack?.kitUses>=10 &&
    c.bot?.host?.RecallToLifestone && !(c.memory.cooldown.recall>c.now));
}

export function nearEntrance(pose, entrances) {
  if (!pose?.objCellId) return false;
  return !!entrances?.some(p => {
    if (p.town) return outside(pose) && (pose.objCellId&65535)>0 &&
      distance({...pose,z:0},{...p,z:0})<=48;
    // An estate exit drops the traveller outside the property, not
    // necessarily at its cellar. Allow one block plus one outdoor cell
    // to reach a unique ACC-linked building (201.8 m observed). Only
    // the subsequent transfer to the dungeon can establish entry.
    if (p.building && entrances.length === 1 && outside(pose) && (pose.objCellId & 65535) > 0)
      return distance(pose,p) <= 192+24;
    return (outside(pose) || atBuilding(pose,p)) && distance(pose,p) <= 144;
  });
}

// A town exit is a surface experiment. Select the population first,
// then the nearest admissible entrance to the common hall. A trip may
// start only outside and never follows an arbitrary visible portal.
function clearForRecall(c,pose,live) {
  return Array.isArray(live) && !c.bot.combat.locked && c.bot.combat.underAttack?.()===false &&
    !live.some(p=>p.kind==="creature" && distance(pose,p)<30);
}

// A first-time buyer can miss both a healer and a shopkeeper without
// seeing either stock list. Verify distinct placements personally
// observed in this area. This is evidence of access trouble only.
function missedShops(m,now,pose,live,home) {
  if (live.some(p=>p.kind==="vendor" && distance(pose,p)<=12)) return false;
  const failed=new Set();
  let medicine=false,attempts=0;
  for (const [key,v] of Object.entries(m.markets||{})) {
    const p=m.seen?.[key.slice(5)];
    if (!(p?.kind==="vendor" && p.wcid && key==="shop:"+p.wcid+":"+p.objCellId &&
        isEnvCellId(p.objCellId) && p.observations>=2 && p.at<=now && now-p.at<=1800000 &&
        v.blocked>=1 && v.failedAt<=now && now-v.failedAt<=1800000 && !v.quote &&
        !(m.noKits?.[p.wcid]?.at>=now-3600000) && distance(home || pose,p)<480 &&
        (healer(p) || /shopkeep|merchant|provisioner/i.test(p.name)))) continue;
    if (home) {
      const door=m.places?.[key]?.failedEntrance;
      if (!(outside(door) && door.at===v.failedAt && door.at>=home.at &&
          door.objCellId>>>16===p.objCellId>>>16 && distance(home,door)<480)) continue;
    }
    failed.add(p.wcid);
    medicine ||= healer(p);
    attempts+=v.blocked;
  }
  return medicine && failed.size>=2 && attempts>=3;
}

// A kitless traveller can spend the whole encounter sample trying
// doors. Ten minutes with only weak or no combat awards is evidence
// for getting supplies, never for a new hunting ground.
function dryField(c) {
  const {memory:m,now,stats,research}=c;
  return !!(now>=600000 && now-m.metrics?.lastXpMs>=60000 && m.prospects?.recent &&
      research?.creatureLevels) && !m.prospects.recent.some(row=>{
    const level=research.creatureLevels[row.wcid];
    return row.at>=now-600000 && !(level>0 && level<.6*stats.level ||
      poorAward(m.yields,row.wcid,stats.level,id=>research.creatureLevels[id]));
  });
}

function strandedBuyer(c,pose) {
  if (!dryField(c)) return false;
  const {memory:m,now}=c;
  const doors=[];
  for (const [key,v] of Object.entries(m.markets || {})) {
    const match=/^shop:(\d+):(\d+)$/.exec(key);
    const p=m.places?.[key]?.failedEntrance;
    if (!match || !v.blocked || !p || p.at!==v.failedAt || !(p.at<=now && now-p.at<=1200000) ||
        !outside(p) || !isEnvCellId(+match[2]) || p.objCellId>>>16!==+match[2]>>>16 ||
        !(distance(pose,p)<=480)) continue;
    if (doors.some(d=>d.wcid!==match[1] && distance(d.p,p)>6)) return true;
    doors.push({p,wcid:match[1]});
  }
  return false;
}

// A failed return to a shop that personally sold a kit can justify a
// second proven supplier even when fewer than six known fights remain.
// Require an actual entrance attempt after the last purchase.
function missedPurchase(m,now) {
  return Object.entries(m.markets || {}).some(([key,v])=>{
    const door=m.places?.[key]?.failedEntrance;
    const cell=Number(/^shop:\d+:(\d+)$/.exec(key)?.[1]);
    return v.blocked>0 && door && outside(door) && door.at===v.failedAt && isEnvCellId(cell) &&
      cell>>>16===door.objCellId>>>16 && v.failedAt<=now && now-v.failedAt<=1800000 &&
      v.kitPaid>0 && v.kitPaid===v.quote?.kitCost && v.bought>=0 && v.bought<v.failedAt &&
      now-v.bought<21600000;
  });
}

// Network trips all need the same first leg. A physical landing is
// usable for two hours. A later, confirmed spell to that same stone
// can use the six-hour window for a repeat cast. Recheck the spell at
// departure and never fall back to a stale physical bind.
function networkHome(c,pose,live) {
  const {memory:m,now}=c,home=m.returnPoint;
  if (!outside(home) || !(home.at<=now) || m.recallAfter>now || m.cooldown.recall>now ||
      !c.bot?.host?.RecallToLifestone) return;
  if (now-home.at<=7200000) return {...home};
  if (m.magicReturnAt>=home.at && m.magicReturnAt>=m.magicLink?.at &&
      m.magicReturnAt<=now && now-m.magicReturnAt<=21600000 &&
      linkedRecall(c,pose,{kind:"recall",network:true},live)) return {...home,spellOnly:true};
}

// An old indoor quote can strand a character that cannot cross the
// threshold. A kit sold to another traveller justifies *visiting*
// a specific accessible stall. It does not establish a price or a buy.
// This trip ends at the town landing, outside the hunting statistics.
export function supplyTown(c,pose,live,admits) {
  const {memory:m,research,stats,now,health}=c;
  const network=research.dungeons?.network, pack=c.pack(), home=m.returnPoint;
  const hp=stats.vitals[1], history=m.dungeons;
  // A death can reduce Strength enough to close every normal transfer.
  // Only a return to a recently paid, outdoor buyer and kit seller is
  // eligible at this load. Never relax the burden limits for hunting.
  const loaded=pack?.burdenPercent>=150;
  const stranded=loaded && !pack.kitUses && strandedBuyer(c,pose);
  // Injury pressure decays for fifteen minutes. A distant death can
  // keep an empty pilot scouting past a town gate throughout that time.
  // Only consider the local gate after the danger interval has elapsed
  // and the new lifestone position is independently confirmed.
  const loss=m.danger;
  const recovering=!loaded && health?.pressure>.4 && outside(home) && outside(loss?.pose) &&
    now>=loss.until && now-loss.until<420000 &&
    home.at>=loss.until-120000 && home.at<=loss.until && home.at<=now &&
    distance(home,loss.pose)>720 && distance(pose,home)<=360 &&
    !(m.injury?.at>home.at || m.burdenHold || m.pending || m.assignment) &&
    pack?.pyreals>=200 && hp.current>=.8*hp.max && hp.max>=.9*health.expected &&
    staminaFraction(stats)>=.8 && (c.bot?.host?.nearbyRangeM>=48 || c.bot?.host?.nearbyRangeM===0) &&
    Array.isArray(live) && !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48) ||
      p.kind==="vendor" && distance(pose,p)<=12);
  if (loaded && !(pack.burdenPercent<165 && !m.burdenHold && pack.pyreals>=200 &&
      pack.spares>=2 && hp.current>=.95*hp.max && hp.max>=.9*health?.expected &&
      staminaFraction(stats)>=.8 && health.deficit<=2 && (stranded || now-m.metrics?.lastXpMs>=180000) &&
      (c.bot?.host?.nearbyRangeM>=48 || c.bot?.host?.nearbyRangeM===0) && Array.isArray(live) &&
      !live.some(p=>p.kind==="creature" && distance(pose,p)<=48))) return;
  if (!network || stats.level<10 || !c.bot?.host?.RecallToLifestone ||
      !outside(pose) || !outside(home) || m.resupply?.until>now ||
      history?.transferAfter>now || history?.networkAfter>now || m.cooldown.recall>now ||
      !(pack?.kits===0 && pack.kitUses===0 && pack.mainFree>=2 && pack.free>=2 &&
        (loaded || pack.burdenPercent<150) && (pack.pyreals>=100 || pack.pyreals>=25 && pack.spares>=2) &&
        hp.current>=.78*hp.max && staminaFraction(stats)>=.5 && health?.deficit<=3 &&
        (recovering || health.pressure<=(loaded ? .5:.4))) || !clearForRecall(c,pose,live)) return;
  const failed=Object.values(m.markets || {}).some(v=>v.blocked && v.quote?.kitCost>0 &&
    v.failedAt<=now && now-v.failedAt<=7200000);
  if (loaded && !failed) return;
  const access=!failed && pack.pyreals>=200 && hp.current>=.9*hp.max && staminaFraction(stats)>=.65 &&
    missedShops(m,now,pose,live);
  const review=failed && encounterReview(c);
  if (recovering && !review?.low) return;
  const replacement=!loaded && failed && !review && pack.pyreals>=200 &&
    hp.current>=.9*hp.max && staminaFraction(stats)>=.65 &&
    !live.some(p=>p.kind==="vendor" && distance(pose,p)<=12) && dryField(c) && missedPurchase(m,now);
  // Recovery can carry a kitless pilot past both of the doors it
  // just tried. Evaluate those visits at the confirmed landing.
  // Only the exact outdoor seller paid by this pilot is eligible.
  const missedDoors=!failed && !access && !loaded && pack.pyreals>=100 &&
    !health.vitae && hp.max>=.95*health.expected && staminaFraction(stats)>=.65 &&
    home.at<=now && now-home.at<1800000 && !(m.injury?.at>home.at) &&
    (c.bot.host.nearbyRangeM>=48 || c.bot.host.nearbyRangeM===0) &&
    !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48)) &&
    dryField(c) && missedShops(m,now,pose,live,home);
  if (!access && !replacement && !missedDoors && !(failed && (stranded || review?.low))) return;
  const gates=network.gates.filter(p=>admits(p,"approach"));
  if (!gates.length) return;
  const local=nearest(pose,gates),metres=distance(pose,local);
  if (recovering && (metres>320 || crossesHazard(worldXY(pose.objCellId,pose.x,pose.y),
      worldXY(local.objCellId,local.x,local.y),approachHazards(c,research.regional || [],live,home)))) return;
  // If the last recall just brought us to a failed shop, a healthy
  // pilot can still walk back to a known gate. Check this approach as
  // well as the walk from the destination to the proven stall.
  const walk=m.recallAfter>now && metres>320 && metres<=640 && !health.vitae &&
    hp.current>=.95*hp.max && staminaFraction(stats)>=.7 && health.pressure<=.25 &&
    !crossesHazard(worldXY(pose.objCellId,pose.x,pose.y),worldXY(local.objCellId,local.x,local.y),
      approachHazards(c,research.regional || [],live));
  const recall=metres>320 && !walk;
  const via=recall ? nearest(home,gates):local;
  const landing=recall ? networkHome(c,pose,live):undefined;
  if (recall && (!landing || distance(home,via)>180)) return;
  const from=recall ? home:pose;
  if (missedDoors && crossesHazard(worldXY(from.objCellId,from.x,from.y),worldXY(via.objCellId,via.x,via.y),
      approachHazards(c,research.regional || [],live,from))) return;
  let best;
  for (const town of network.towns) {
    if (history?.townUntil?.[town.gate.wcid]>now || !admits(town.gate,"hub") ||
        distance({...pose,z:0},town.landing)<1200) continue;
    for (const p of town.shops || []) {
      const site=m.markets?.[p.supplierKey];
      const metres=distance({...p,z:0},town.landing);
      if (missedDoors && !(site?.kitPaid<=pack.pyreals-50 && paidStall(c,p.supplierKey,town.landing)===p)) continue;
      if ((loaded || replacement || recovering) && !(metres<=420 && p.samples>=3 && site?.blocked===0 && site.kitPaid>0 &&
          site.kitPaid===site.quote?.kitCost && site.kitPaid<=pack.pyreals-50 &&
          [site.bought,site.quote.at,...(loaded?[site.sold]:[])].every(t=>t>=0 && t<=now && now-t<21600000))) continue;
      if (p.samples<(access ? 3:2) || !outside(p) || !p.supplierKey || !(metres<=460) ||
          (site?.blocked && !retrySupplier(m,p,pack.pyreals)) ||
          m.cooldown[p.supplierKey]>now || m.noKits?.[p.wcid]?.at>=now-3600000 ||
          crossesHazard(worldXY(town.landing.objCellId,town.landing.x,town.landing.y),
            worldXY(p.objCellId,p.x,p.y),approachHazards(c,town.grounds,live))) continue;
      if (!best || metres<best.plan.metres)
        best={lb:network.lb,gate:via,town,home:landing,
          plan:{supplier:p.supplierKey,viaTown:town.name,metres,samples:p.samples,reserveUses:0,
            ...(loaded && {supplyBurden:pack.burdenPercent}),...(stranded && {stranded:true}),
            ...(replacement && {replacement:true}),...(recovering && {afterDeath:true}),
            ...(missedDoors && {missedDoors:true})}};
    }
  }
  return best;
}

function clearDelivery(c,t,pose,town,live) {
  return town?.gate.wcid===t.gate && town.name===t.town && outside(pose) &&
    distance({...pose,z:0},{...t.npc,z:0})<=280 &&
    !crossesHazard(worldXY(pose.objCellId,pose.x,pose.y),worldXY(t.npc.objCellId,t.npc.x,t.npc.y),
      approachHazards(c,town.grounds,live,town.landing));
}

// Delivery uses the same portal checks as a hunting trip, with a new
// independent arrival check from the actual surface landing.
export function trophyTown(c,pose,t,live,admits,afterRest=false) {
  const {memory:m,now,stats,research}=c, hp=stats.vitals[1];
  const network=research.dungeons.network, history=m.dungeons;
  if (!network || !outside(pose) || history?.networkAfter>now || history?.townUntil?.[t.gate]>now ||
      distance(pose,t.npc)<=320 || !(hp.current>=.9*hp.max) ||
      !afterRest && !(staminaFraction(stats)>=.65)) return;
  const town=network.towns.find(p=>p.gate.wcid===t.gate && p.name===t.town);
  if (!town || !admits(town.gate,"hub") || !clearDelivery(c,t,town.landing,town,live)) return;
  const gates=network.gates.filter(p=>admits(p,"approach"));
  if (!gates.length) return;
  const local=nearest(pose,gates), recall=distance(pose,local)>720;
  const home=recall ? networkHome(c,pose,live):undefined;
  if (recall && !(home && (afterRest || clearForRecall(c,pose,live)))) return;
  const gate=recall ? nearest(home,gates) : local;
  if (recall && distance(home,gate)>180) return;
  return {lb:network.lb,gate,town,home,
    plan:{trophy:t.wcid,broker:t.broker,viaTown:town.name,destination:t.npc.name,
      metres:distance(town.landing,t.npc),reserveUses:0,score:3}};
}

// Every starter town pays the same personal reward. Prefer a local walk.
// Otherwise price both the network gate and the walk from its landing.
export function bonusTown(c,pose,live,admits,afterRest=false) {
  const due=dueBonus(c);
  if (!due) return;
  const offices=c.research.broker.towns.filter(t=>!(c.memory.cooldown["broker:"+t.npc.wcid+":"+due.next]>c.now));
  if (offices.some(t=>distance(pose,t.npc)<=320)) return;
  let best;
  for (const office of offices) {
    const trip=trophyTown(c,pose,{...office,broker:due.next},live,admits,afterRest);
    if (!trip) continue;
    const metres=trip.plan.metres+distance(trip.home || pose,trip.gate)+(trip.home ? 120 : 0);
    if (!best || metres<best.metres) best={trip,metres};
  }
  return best?.trip;
}

// The level mix can stay excellent for a long time after the last fight.
// Measure actual awards per ten minutes outside, including the walk.
// Zero awards can motivate a search, never a claim about the destination.
function sparseHunt(c,pose,live) {
  const {memory:m,research,stats,now}=c;
  const since=m.dungeons?.fieldSince ?? m.metrics?.exitMs;
  const levels=research.creatureLevels, recent=m.prospects?.recent;
  if (!(now-since>=600000 && stats.level>=10 && recent && levels && Array.isArray(live)) ||
      live.some(p=>p.kind==="creature" && nearLevel(stats.level,levels[p.wcid]) && distance(pose,p)<=96))
    return;
  const peers=recent.filter(r=>r.gain>0 && r.at<=now && now-r.at<600000 &&
    nearLevel(stats.level,levels[r.wcid]));
  const gap=now-Math.max(now-600000,...peers.map(p=>p.at));
  if (gap>=240000 || peers.length<3 && gap>=90000) {
    // A single starter kill needn't restart a ten-minute search.
    // Keep a quiet area distinct from one paying only low-level XP.
    const search=gap>=600000 && recent.length && !m.prospects.open;
    const awards=search && recent.filter(p=>p.at>now-600000);
    // Compare the entire ten minutes with one actual recent peer kill.
    const peer=awards?.length && recent.findLast(p=>p.at<=now-600000 && now-p.at<=1800000 &&
      p.gain>0 && nearLevel(stats.level,levels[p.wcid]));
    const outgrown=peer && awards.every(p=>p.at<=now-120000 &&
      levels[p.wcid]>0 && levels[p.wcid]<.6*stats.level && p.gain>0) &&
      awards.reduce((xp,p)=>xp+p.gain,0)<peer.gain;
    return {near:peers.length,gap,empty:awards?.length===0 || undefined,outgrown:outgrown || undefined};
  }
}

// After a death the pressure score remembers the hit for 15 minutes.
// Check the actual reduced capacities and supplies before allowing a
// previously profitable, lower-level dungeon to clear the penalty.
function recoveryStock(c) {
  const {health,stats,memory:m}=c,hp=stats.vitals[1],st=stats.vitals[3];
  if (!(health?.vitae?.multiplier>=Math.fround(.95) && health.expected>0 &&
      health.enduranceReview?.expected>0 && hp.max>=.94*health.expected &&
      st.max>=.94*health.enduranceReview.expected && health.pressure<=.65 && health.deficit<=5 &&
      !(m.injury?.at>c.now-90000) && m.armor?.bare===0)) return false;
  const pack=c.pack(),stock=c.routeStock?.();
  return pack?.kits>0 && pack.kitUses>=20 && pack.burdenPercent<=100 &&
    stock?.active>=3 && stock.elixirs>=3 && stock.quest==="free";
}

// Fresh saw four on a rejected path but faced at most two, spent
// no kit charges and kept 89% health. Allow one more small group on
// a familiar visit. The room search still excludes the crowded path.
function spareGroup(c,run,prior,pack,ms) {
  if (run.trial || run.shorter || run.trophy || run.crowded!=null || run.surrounded!=null ||
      !(prior?.entries && !prior.deaths && !prior.closeCall && run.maxAhead===4 && run.maxPresent>=1 &&
        run.maxPresent<=2 && ms<180000 && run.encounters.near<6 &&
        run.encounters.near>=.8*run.encounters.known && run.lowFraction>=.85 &&
        run.minStamina>=.7*c.stats.vitals[3]?.max && c.health?.pressure<=.35 && !c.health.vitae &&
        pack?.kitUses>=20 && pack.kitUses>=run.entryUses && pack.burdenPercent<=100)) return false;
  const stock=c.routeStock?.();
  return stock?.active>=3 && stock.elixirs>=3 && stock.quest==="free";
}

// Only successful Town Network arrivals set both twenty-minute
// timers and the corresponding thirty-minute exit timer.
function networkArrival(history) {
  const at=history?.networkAfter-1200000;
  if (at>=0 && history.transferAfter===history.networkAfter &&
      Object.values(history.townUntil || {}).includes(at+1800000)) return at;
}

// Long-lived level mix and quiet wilderness are different questions.
// A profitable personal circuit can be worth repeating even after a
// good series of field kills. Compare equal units, including the whole
// trip, and never advance an unverified or dangerous return.
export function payingHunts(c,pose,live) {
  const {routes,now,memory:m,research,stats}=c;
  const history=m.dungeons, levels=research.creatureLevels;
  const ms=Math.min(720000,now-(history?.fieldSince ?? m.metrics?.exitMs));
  const recovering=!!c.health?.vitae;
  if (!routes?.hunts || c.routeStale || !(now>=routes.at && now-routes.at<=30000 && ms>=120000) ||
      !levels || !Array.isArray(live) || c.bot.combat.underAttack?.()!==false ||
      recovering && !(recoveryStock(c) && clearForRecall(c,pose,live)) ||
      live.some(p=>p.kind==="creature" && nearLevel(stats.level,levels[p.wcid]) && distance(pose,p)<=96))
    return;
  const outdoor=m.prospects?.recent;
  if (!outdoor) return;
  const recent=outdoor.filter(r=>r.at<=now && now-r.at<ms && r.gain>0);
  const xp=recent.reduce((sum,r)=>sum+r.gain,0);
  const near=recent.filter(r=>nearLevel(stats.level,levels[r.wcid])).length;
  const fieldRate=rate(xp,ms);
  const arrival=networkArrival(history);
  let paid;
  for (const [lb,row] of Object.entries(routes.hunts)) {
    const prior=history?.sites?.[lb], mix=prior?.encounters;
    // A later network crossing permits reconsidering only the walk.
    const walkOnly=!recovering && (row.missedLinkAt || row.blockedAt)===row.end && row.end>0 &&
      prior?.entries>=2 && arrival>row.end && history.networkAfter<=now;
    const bypass=!recovering && !walkOnly && row.blockedAt>0 && row.blockedAt===row.end &&
      history?.confirmedLink>=0 && history.confirmedLink<=now && now-history.confirmedLink<=21600000;
    if (!(row.safe || bypass || walkOnly) || !(row.ms>0 && row.end<=now && row.near>=3 && row.xp>0) ||
        !prior || prior.until>now || prior.deaths || prior.closeCall || prior.pathMisses ||
        !(mix?.near>=3 && mix.near>=.8*mix.known) || prior.reason==="withdrawal" ||
        !(prior.recallLoss<=.25*stats.vitals[1].max)) continue;
    if (recovering && !(row.attempts>=2 && prior.entries>=2 && mix.near>=8 &&
        prior.recallLoss<=.15*stats.vitals[1].max && prior.spentUses<=c.pack().kitUses/2)) continue;
    const tripRate=rate(row.xp,row.ms);
    if (tripRate<=fieldRate || row.near*ms<near*row.ms) continue;
    (paid ??= {})[lb]={via:row.via,tripRate,fieldRate,attempts:row.attempts,
      ...(bypass && {blockedAt:row.blockedAt}),...(walkOnly && {walkOnly:true}),
      tripMs:row.ms,fieldMs:ms,tripNear:row.near,fieldNear:near,recovering:recovering || undefined};
  }
  return paid;
}

// Bound the estimate, never the live threat scan. An upper-floor
// visit has to qualify on its own, including on the actual landing.
const huntingArea=(site,level)=>site.upper && level<site.peak ? {...site,...site.upper}:site;

function upperReady(c,site) {
  const stock=c.routeStock?.(), pack=c.pack(), hp=c.stats.vitals[1];
  return site.upper && !riskyLanding(c,site) && !c.health?.vitae &&
    c.health?.pressure<=.35 && c.health.deficit<=3 && hp.current>=.95*hp.max &&
    staminaFraction(c.stats)>=.75 && c.bot.host.RecallToLifestone && !(c.memory.cooldown.recall>c.now) &&
    pack?.burdenPercent<=100 && pack.kitUses>=20 && stock?.elixirs>=3 && stock.active>=3;
}

// An observed outdoor exit can put another dungeon within walking
// distance. Keep this a one-hop search. Evaluating the final leg with
// only local sites also applies the normal admission and risk checks
// without allowing a second speculative transfer.
function connectedSite(c,landing,grounds,destination,live,paid) {
  const {research,stats,health,memory:m}=c;
  const hp=stats.vitals[1],level=stats.level,pack=c.pack();
  if (!grounds?.length || !outside(landing) || !c.bot.host.RecallToLifestone ||
      !(hp.current>=.95*hp.max && staminaFraction(stats)>=.75 && pack?.kits>0 && pack.kitUses>=8 &&
        pack.burdenPercent<150 && (health?.vitae ? paid && recoveryStock(c) :
          health?.pressure<=.35 && health.deficit<=3)) ||
      m.withdrawing || m.danger?.until>c.now || m.cooldown.recall>c.now ||
      c.bot.combat.locked || c.bot.combat.underAttack?.()) return;
  const sites=research.dungeons.sites.filter(site=>{
    const s=huntingArea(site,level);
    const fit=populationFit(s,level);
    const mixed=mixedPeerSite(s,level);
    if (paid && !paid[s.lb] || health.vitae && !(paid[s.lb]?.recovering && s.peak<level) ||
        s.shortcut || s.entrances.length!==1 || s.entrances[0].building ||
        destination!=null && s.lb!==destination ||
        distance(landing,s.entrances[0])>(s.minZ!=null || mixed ? 900:600)) return false;
    const prior=m.dungeons?.sites[s.lb];
    return !prior?.closeCall && !prior?.deaths && !prior?.pathMisses && !s.alternatePeak &&
      (s.peak<=Math.min(level+2,level*1.1) || mixed) && fit.near>=.66;
  });
  if (!sites.length) return;
  const local={...c,research:{...research,dungeons:{sites}}};
  const hazards=approachHazards(c,grounds,live);
  const here=worldXY(landing.objCellId,landing.x,landing.y);
  return assessSites(local,landing,[],false).options.find(p=>p.score>=.65 &&
    !(p.peak>level && !p.demonstrated) &&
    !crossesHazard(here,worldXY(p.gate.objCellId,p.gate.x,p.gate.y),hazards));
}

function connectionPlan(c,landing,review,grounds,town,dungeonOnly=false) {
  const surface=dungeonOnly ? undefined : challengePlan(c,landing,review,grounds,town);
  const peer=surface?.target>=.8*c.stats.level;
  if (peer && !surface.exposure?.penalty) return surface;
  const site=connectedSite(c,landing,grounds,undefined,undefined,review?.paid);
  if (!site) return surface;
  const metres=distance(landing,site.gate);
  const exposure=routeExposure(c.research.landscape,worldXY(landing.objCellId,landing.x,landing.y),
    worldXY(site.gate.objCellId,site.gate.x,site.gate.y),c.stats.level);
  const score=3+site.score-metres/1200-(exposure?.penalty ?? 0);
  if (peer && score<=surface.score) return surface;
  return {dungeon:site.lb,destination:site.name,target:site.peak,samples:site.n,nearShare:site.nearShare,
    metres,score,exposure,reserveUses:8};
}

// A completed shop transfer holds ordinary network travel for twenty
// minutes. A real purchase can instead support one onward dungeon leg.
// Keep the original town blocked. Any new trip changes both clocks.
function suppliedTown(c,pose,live) {
  const {memory:m,now,research,stats}=c,history=m.dungeons;
  const refill=m.saleVisit?.elixir===2470 && m.saleVisit.arrivedAt+1200000===history.networkAfter;
  const visit=refill ? m.saleVisit : m.resupply;
  const at=visit?.arrivedAt, stall=visit?.stall, paid=m.markets?.[visit?.key];
  if (!(Number.isFinite(at) && at>=0 && at+120000<=now && now<at+600000 &&
      networkArrival(history)===at &&
      history.after===at+120000 && visit.key && paid?.blocked===0 && stats.level>=10 && !c.health?.vitae &&
      c.bot?.host?.RecallToLifestone && clearForRecall(c,pose,live))) return;
  if (refill) {
    // A Sanamar elixir trip can also replenish the kits. Use the
    // actual exit and receipt, even if the five-minute shop walk ended.
    const stock=c.routeStock?.();
    if (!(visit.until===at+300000 && visit.paidAt>=at && visit.paidAt<=now &&
        visit.paidAt<visit.until && stock?.elixirs>=3 && stock.active>=3 &&
        stock.quest==="free" && c.pack()?.burdenPercent<=100)) return;
    return research.dungeons.network?.towns.find(t=>t.gate.wcid===visit.town &&
      history.townUntil?.[visit.town]===at+1800000 && distance(pose,t.landing)<=600);
  }
  if (!(visit.until===at+600000 && visit.key===stall?.supplierKey && stall.samples>=3 &&
      paid.bought>=at && paid.bought<=now && paid.kitPaid>0 && paid.kitPaid===paid.quote?.kitCost &&
      paid.quote.at>=at && paid.quote.at<=now && !(m.noKits?.[stall.wcid]?.at>=paid.quote.at))) return;
  return research.dungeons.network?.towns.find(t=>history.townUntil?.[t.gate.wcid]===at+1800000 &&
    t.shops?.some(p=>p.supplierKey===visit.key && p.via==="placed" && p.samples>=3) &&
    distance(pose,t.landing)<=600);
}

function townChoice(c,pose,review,admits,live,afterRest,competes,onward) {
  const {memory:m,research,now}=c;
  const network=research.dungeons.network;
  if (!network || m.dungeons?.networkAfter>now && !onward || !(review?.low || review?.sparse || review?.paid) ||
      !(m.returnPoint?.objCellId && outside(m.returnPoint))) return;
  const gates=network.gates.filter(p=>admits(p,"approach"));
  if (!gates.length) return;
  const home=m.returnPoint, local=nearest(pose,gates), nearHome=nearest(home,gates);
  if (onward && (distance(pose,local)>480 || crossesHazard(worldXY(pose.objCellId,pose.x,pose.y),
      worldXY(local.objCellId,local.x,local.y),approachHazards(c,research.regional || [],live,onward.landing)))) return;
  // A previous *confirmed* outdoor recall can save a long walk back
  // through the same camps. Revalidate the actual landing separately
  // from both subsequent portal transfers. No speculative home bind.
  // Recovery already seeks a calm spot. A contact here may preclude a
  // recall now, without precluding the break itself. Recheck at selection
  // and once again immediately before the actual recall order.
  // A 620 m walk back to the network crossed a dangerous group. A
  // measured home landing was 86 m from that same gate. Charge the
  // ordinary recall estimate plus a margin before shortening the walk.
  const homeWalk=distance(home,nearHome);
  const recall=distance(pose,local)>(review.paid ? homeWalk+240 : 720) && homeWalk<=180 &&
    (afterRest || clearForRecall(c,pose,live)) ? networkHome(c,pose,live) : undefined;
  const via=recall ? nearHome : local;
  const approach=recall ? homeWalk+120 : distance(pose,local);
  const entry=!onward && distance(pose,local)>240 && clearForRecall(c,pose,live) &&
    gates.find(p=>p.wcid===m.portalLinks?.last?.wcid);
  const hall=entry && portalRecall(c,pose,entry,live);
  let best,survey;
  const eligible=c.routes && !afterRest ? [] : undefined;
  for (const town of network.towns) {
    if (distance({...pose,z:0},town.landing)<=2400 || !admits(town.gate,"hub")) continue;
    // A blocked walk inside the hall can suppress a town for an hour.
    // After the network cools, only an independently verified spell
    // to the same landing and hunting ground can skip that walk.
    const until=m.dungeons?.townUntil?.[town.gate.wcid],held=until>now;
    const linked=!onward && clearForRecall(c,pose,live) && portalRecall(c,pose,town.gate,live);
    if (held) {
      const step=m.places?.["portal:"+town.gate.wcid+":hub"],failed=until-3600000;
      if (!linked || step?.outcome!=="blocked" || !(step.at<=failed && failed-step.at<=90000 &&
          m.dungeons.networkAfter===failed+900000 && m.dungeons.networkAfter<=now)) continue;
    }
    if (approach>720 && !linked && !hall?.network) continue;
    let plan=connectionPlan(c,town.landing,review,town.grounds,town,!!onward || !!review.sparse || !!review.paid);
    if (review.paid) {
      const paid=review.paid[plan?.dungeon];
      if (paid?.via!==town.name || plan.nearShare<.8 || plan.samples<8 || plan.exposure?.penalty) continue;
      if (paid.blockedAt && !(held && until===paid.blockedAt+3600000)) continue;
      plan.paid=paid;
      plan.score+=Math.min(1,(paid.tripRate-paid.fieldRate)/paid.tripRate);
    }
    if (review.sparse) {
      if (!plan?.dungeon || plan.nearShare<.8 || plan.samples<8 || plan.exposure?.penalty) {
        if (!(plan=scoutGrounds(c,town,review))) continue;
      }
      plan.sparse=review.sparse;
    }
    if (onward) {
      if (!plan?.dungeon || !(plan.nearShare>=.8 && plan.samples>=8)) continue;
      plan.afterSupply=onward.name;
    }
    if (!(plan?.target>=.8*c.stats.level))
      plan=townTrial(c,town.landing,review,town.grounds) || plan;
    if (!onward && !(plan?.target>=.8*c.stats.level))
      plan=scoutGrounds(c,town,review) || plan;
    if (!plan) continue;
    // A familiar lower tier in an isolated pair warrants a shorter
    // reserve than a new peer group. Count every nearby placement,
    // including the neighbours of a different type.
    const known=m.yields?.[plan.wcid];
    if (c.health.vitae) {
      const from=recall ? home:pose;
      if (crossesHazard(worldXY(from.objCellId,from.x,from.y),worldXY(via.objCellId,via.x,via.y),
          approachHazards(c,research.regional || [],live,recall ? home : undefined))) continue;
      plan.recovering=true;
      plan.reserveUses=plan.dungeon ? 20 : 8;
    }
    if (c.health.vitae && !plan.paid?.recovering) {
      // A familiar pair below the character's level may still be in
      // the peer band. Check both walks and require two distinct
      // placements with no nearby extra spawns or generators.
      if (!(plan.target>=.75*c.stats.level && plan.target<c.stats.level &&
          known?.n>=6 && known.sum>0 && plan.metres<=800 && plan.samples===2 &&
          !plan.exposure?.penalty && recoveryCapacity(c))) continue;
      const neighbours=town.grounds.filter(p=>{
        const [x,y]=worldXY(p.objCellId,p.x,p.y);
        return Math.hypot(x-plan.center[0],y-plan.center[1])<=96;
      });
      if (neighbours.length!==2 || !neighbours.every(p=>p.wcid===plan.wcid && p.via==="placed") ||
          distance(neighbours[0],neighbours[1])<1) continue;
    }
    const familiar=plan.target<.8*c.stats.level && known?.n>=6 && known.sum>0 &&
      c.health.pressure<=.2 && plan.metres<=800 && town.grounds.filter(p=>{
        const [x,y]=worldXY(p.objCellId,p.x,p.y);
        return Math.hypot(x-plan.center[0],y-plan.center[1])<=48;
      }).length<=2;
    if (c.pack()?.kitUses<6) {
      if (!familiar) continue;
      plan.reserveUses=5;
    }
    // A no-tie dungeon can still be served by a legal town exit.
    // Only reuse the exact follow-up that earned this connection.
    const direct=!plan.paid?.walkOnly && linked && !plan.trial && m.portalHunts?.[linked.wcid]?.dungeon===plan.dungeon &&
      plan.target>=.8*c.stats.level &&
      nearEntrance(linked.landing,[town.landing]) && linked;
    // A hall recall saves the walk to the network. It cannot bypass
    // a blocked or restricted exit or claim a direct dungeon landing.
    const through=!plan.paid?.walkOnly && !direct && !held && hall?.network && !plan.trial && plan.target>=.8*c.stats.level;
    if ((held || approach>720 && !through) && !direct) continue;
    const score=plan.score+(direct ? .5 : through ? -.1 : -approach/1200);
    if (!eligible && best && best.plan.score>=score) continue;
    const trip={lb:network.lb,gate:direct ? town.gate : through ? entry : via,town,
      direct:direct || (through ? hall : undefined),
      home:!direct && !through ? recall : undefined,
      plan:{...plan,score,viaTown:town.name}};
    // A high scoring trip that fails the local comparison must not
    // hide another exit with a shorter, better-supported route.
    if (!competes(trip)) continue;
    // A survey is a fallback. Preserve every qualified dungeon.
    if (review.sparse && plan.survey) {
      if (!survey || score>survey.plan.score) survey=trip;
      continue;
    }
    eligible?.push(trip);
    if (!best || best.plan.score<score) best=trip;
  }
  if (best && eligible?.length>1) best.alternatives=eligible.filter(t=>t!==best);
  return best || survey;
}

// Compare the observed outdoor return with the populations, accessibility
// and personal history of *all* eligible sites. Spending ten minutes on
// small, reliable kills can still be a reason to test a new hunting ground.
export function dungeonChoices(c, pose, items, inHub = false) {
  return assessSites(c,pose,items,inHub).options;
}

// A starter death can hold a site below the score floor indefinitely.
// Only discount a penalty when both the ACC build estimate and the
// live sheet show substantial growth. This never changes eligibility.
function experienceWeight(prior, stats, health, threat, stress) {
  const old = prior?.build;
  if (!(old?.level > 1 && old.hp > 0 && old.stamina > 0 && prior.value < 0 &&
        prior.deaths <= 1 && stats.level >= old.level + 3 && threat <= .8 * stats.level && stress <= .25)) return 1;
  const growth = Math.min(stats.level / old.level,
    Math.min(health?.expected,stats.vitals[1].max) / old.hp,
    Math.min(health?.enduranceReview?.expected,stats.vitals[3].max) / old.stamina) - 1;
  return growth >= .15 ? Math.max(.25,1 - 1.5 * growth) : 1;
}

// When the local population skips a tier, a mixed site can provide a
// first sample of the next one. Require actual wins against a resident,
// a single low-difficulty melee family and complete placement evidence
// that most of the stronger residents are isolated. Never infer a win
// against the higher tier from the lower one.
function familiarTier(c,site) {
  const { memory:m, facts, stats:{level} }=c;
  if (!facts || !site.spacing || site.peak > Math.min(level+4,level*1.16) ||
      !encounterReview(c)?.low) return;
  const upper=site.spacing.find(p=>p.level===site.peak);
  if (!(upper?.n>=4 && upper.single*2>=upper.n) ||
      site.spacing.reduce((sum,p)=>sum+p.n,0)!==site.n) return;
  const base=site.population.find(p=>p.level<=level && p.level>=.75*level &&
    m.yields?.[p.wcid]?.n>=6 && m.yields[p.wcid].sum>0);
  const family=base && facts.get(base.wcid)?.family;
  if (!family || !site.population.every(p=>{
    const f=facts.get(p.wcid);
    return (p.level===site.peak || p.level===base.level) && f?.level===p.level &&
      f.family===family && f.difficulty==="Low" && f.behavior==="Melee";
  })) return;
  return { family,wcid:base.wcid,level:base.level,receipts:m.yields[base.wcid].n };
}

// Estimate only the HP recovered on the way to a 75% stamina reserve.
// Health observations are per 30s and stamina observations per 20s.
// Use the slowest healing and shortest rest this character measured.
// This estimate may motivate a break, never a departure.
function preparationHealth(c) {
  const {memory:m,stats}=c, hp=stats.vitals[1], st=stats.vitals[3];
  if (!c.research.vitals?.healthRest || hp.current<.85*hp.max || hp.current>=.95*hp.max ||
      st.current>=.75*st.max || c.health?.vitae) return hp.current;
  const records=study=>[study?.standing,study?.lying];
  const health=records(m.healthRestStudy), stamina=records(m.staminaStudy);
  if (![...health,...stamina].every(r=>r?.n>0 && r.rate>0 && Number.isFinite(r.rate))) return hp.current;
  const seconds=Math.min(90,20*(.75*st.max-st.current)/Math.max(...stamina.map(r=>r.rate)));
  return Math.min(hp.max,hp.current+Math.floor(seconds*Math.min(...health.map(r=>r.rate))/30));
}

// A quiet walk to a nearby gate can secure a refill before the last
// charge. During the hunting cooldown only allow the original, confirmed
// dungeon return. In the field prefer an accessible local shop first.
function provenRefill(c,pose,live,admits,pack,afterReturn,items) {
  const {memory:m,now,stats,health}=c, history=m.dungeons, home=m.returnPoint;
  const net=c.research.dungeons.network,hp=stats.vitals[1],host=c.bot?.host;
  const empty=pack?.kits===0 && pack.kitUses===0;
  // A pilot reached 5/189 stamina carrying nine kits. Repeated
  // fatigue and a defense penalty can justify a sale even though
  // another healing kit would be of little use.
  const demand=m.staminaDemand;
  // Even a 7% penalty coincided with five bouts of exhaustion and
  // death at zero stamina. For a smaller penalty require repeated,
  // recent depletion into the emergency band before leaving the field.
  // A trip, the return and the town cooldown together can use the
  // first half hour. Keep the buyer eligible through the full hour
  // after sustained exhaustion if the present ACC load assessment
  // still shows at least a five percent defense loss.
  const impaired=health?.load?.percent===pack?.burdenPercent && health?.load?.modifier<=.95 &&
    demand?.low>=0 && (demand.n>=4 && demand.low<=.12 ||
      demand.n>=3 && demand.low<=.25 && repeatedLoad(m,now)) && demand.at>=0 && demand.at<=now &&
    now-demand.at<3600000;
  const draining=pack?.burdenPercent>100 && (repeatedDepletion(demand,now) || impaired);
  const selling=!afterReturn && items?.length>0 && pack?.kits>0 && pack.kitUses>=6 &&
    (pack.burdenPercent>=120 || draining) && pack.burdenPercent<150 && m.meleeBuild &&
    demand?.at<=now && now-demand.at<3600000 && (demand.n>=2 || demand.low<=.1) &&
    !!host?.TryGetPackRoom && !(m.saleVisit?.until>now);
  // The last charge can last for hours when scouting. A failed
  // entrance at a healer we paid is reason to try the outdoor
  // alternative even while restoring a modest vitae penalty.
  const replacement=!afterReturn && pack?.kitUses===1 && missedPurchase(m,now);
  const sample=encounterReview(c);
  const depleted=!afterReturn && empty && sample?.low;
  // Finish the current kits in the field. A nearby town can still
  // replenish them while trading or buying reagents and elixirs.
  if (c.research.trade && !selling && !empty) return;
  // After healing from 16 to 83 HP the same prior injury still
  // excluded the paid outdoor supplier. Only a measured, uninterrupted
  // recovery qualifies. Keep the route and price checks below.
  const stop=m.supplyRecovery, st=stats.vitals[3];
  const recovered=depleted && stop?.at<=now && now-stop.at<=30000 && stop.gained>=5 &&
    outside(stop.pose) && distance(pose,stop.pose)<=12 && hp.max===stop.max && hp.current>=stop.hp &&
    pack.burdenPercent<120 && pack.pyreals>=200 && hp.max>=.95*health?.expected &&
    health.enduranceReview?.expected>0 && st.max>=.95*health.enduranceReview.expected &&
    staminaFraction(stats)>=.9 && (!health.vitae || health.vitae.multiplier>=Math.fround(.95)) &&
    missedPurchase(m,now);
  if (!(net && history && host && stats.level>=10 && outside(home) && home.at<=now &&
      (selling || empty && !afterReturn || pack?.kits===1 && Number.isInteger(pack.kitUses) && pack.kitUses>=1 && pack.kitUses<=4) &&
      pack.mainFree>=2 && pack.free>=2 && pack.burdenPercent<150 && pack.pyreals>50 &&
      hp.current>=(depleted ? .81:selling ? .9:.95)*hp.max && hp.max>=(replacement ? .90:.95)*health?.expected &&
      health.deficit<=(recovered ? 4:3) && health.pressure<=(recovered ? .9:afterReturn ? .8:selling ? .5:.4) &&
      (recovered || !health.vitae || replacement && health.vitae.multiplier>=Math.fround(.90)) && staminaFraction(stats)>=(selling ? .5:.75) &&
      (host.nearbyRangeM>=48 || host.nearbyRangeM===0)) ||
      history.transferAfter>now || history.networkAfter>now ||
      m.resupply?.until>now-900000 || m.shopAfter>now || !clearForRecall(c,pose,live) ||
      live.some(p=>p.kind==="creature" && !(distance(pose,p)>48) ||
        p.kind==="vendor" && distance(pose,p)<=48 && localAlternative(c,pose,p,pack.pyreals))) return;
  if (afterReturn) {
    if (!(home.at===history.fieldSince && now>=home.at+120000 && now-home.at<480000 &&
        distance(home,pose)<=480 && sample?.low && sample.samples>=6 &&
        sample.near*3<=sample.samples && !sample.leftPeers) || m.injury?.at>home.at) return;
  } else {
    if (!(sample?.low || (empty || replacement) && dryField(c)) || m.prospects?.open || m.cooldown.recall>now ||
        m.injury?.at>now-(selling ? 30000:120000) ||
        [...(c.atlas || []),...live].some(p=>localAlternative(c,pose,p,pack.pyreals))) return;
  }
  const gates=net.gates.filter(p=>admits(p,"approach"));
  const local=nearest(pose,gates);
  if (!local) return;
  // A long retreat can put every gate out of walking range. Only a
  // recent landing close to a gate can shorten the trip. The home
  // phase must confirm the actual landing before the approach starts.
  const recall=distance(pose,local)>480;
  const landing=recall ? networkHome(c,pose,live):undefined;
  if (recall && (!(depleted || replacement || selling) || !landing)) return;
  const from=recall ? home : pose,gate=recall ? nearest(home,gates):local;
  if (recall && distance(home,gate)>180 || crossesHazard(worldXY(from.objCellId,from.x,from.y),
      worldXY(gate.objCellId,gate.x,gate.y),approachHazards(c,c.research.regional || [],live,
        afterReturn || recall ? home : undefined))) return;
  const room=selling && tradeRoom(host,items,m,c.research.trade);
  let best;
  for (const town of net.towns) {
    if (history.townUntil?.[town.gate.wcid]>now || distance(pose,town.landing)<1200 ||
        !admits(town.gate,"hub")) continue;
    for (const stall of town.shops || []) {
      const key=stall.supplierKey;
      if (!key || paidStall(c,key,town.landing)!==stall || !(m.markets[key].kitPaid<=pack.pyreals-50)) continue;
      const offers=selling && paidOffers(m,key,room);
      if (selling && offers<2) continue;
      const metres=distance(town.landing,stall);
      if (!best || metres<best.plan.metres)
        best={lb:net.lb,gate,town,home:landing,
          plan:{supplier:key,viaTown:town.name,metres,samples:stall.samples,reserveUses:0,
            ...(selling ? {offers,supplyBurden:pack.burdenPercent,reserveUses:6}:{refill:pack.kitUses}),
            ...(recovered && {recoveredHp:stop.gained}),
            ...(replacement && {replacement:true})}};
    }
  }
  return best;
}

export function focusTrip(c,pose,items,live,admits,pack) {
  return counterTrip(c,pose,items,live,admits,pack,false);
}

// A hunter with a focus and no usable weapon spell can qualify for
// another dungeon at half stamina, before the first scroll trip is
// possible. Forecast stamina alone. Rebuild the entire route after
// the break, including the price, skill sheet and departure scan.
export function scrollRest(c,pose,items,live,admits,pack) {
  const {memory:m,magic,stats,health}=c,st=stats.vitals[3];
  if (m.auraAt!=null || !magic?.focus || !magic.auras?.length ||
      magic.auras.some(a=>a.spell) || !c.research.trade ||
      !(st?.max>0 && st.current>=.15*st.max && st.current<.7*st.max) ||
      !Array.isArray(live) || productiveGroup(c,pose,live)) return;
  const calm=!health?.vitae && health?.pressure<=.4 && health.deficit<=3;
  const reserve=Math.ceil(st.max*(calm ? .65:.7));
  if (st.current>=reserve || reserve+Math.ceil(st.max*.03)-st.current>recoveryBudget(c,reserve,true).budget)
    return;
  const rested={...c,stats:{...stats,vitals:{...stats.vitals,3:{...st,current:reserve}}}};
  const trip=focusTrip(rested,pose,items,live,admits,pack);
  if (trip?.plan?.scroll) return {lb:trip.lb,name:trip.plan.viaTown,reserve,
    scroll:trip.plan.scroll,metres:trip.plan.metres};
}

// Compare up to five measured 20-second breaks. Only ordinary hunts
// have a starter allowance before the character has a recovery history.
function recoveryBudget(c,reserve,scroll) {
  const {memory:m,stats}=c, hp=stats.vitals[1], st=stats.vitals[3];
  const study=m.staminaStudy, fast=study?.lying, normal=study?.standing;
  const recent=c.now>=m.lastBreak?.at && c.now-m.lastBreak.at<=900000 ? m.lastBreak.rate : 0;
  const measured=Math.max(0,...[recent,fast?.n && fast.rate,normal?.n && normal.rate].filter(Number.isFinite));
  const extended=fasterStaminaRest(study) && st.current>=.15*st.max && hp.current>=.9*hp.max &&
    c.pack()?.kitUses>=6 && reserve>=.65*st.max
    ? Math.floor(Math.min(st.max*.65,4*fast.rate+normal.rate)) : 0;
  const initial=scroll ? 0 : Math.min(72,Math.ceil(st.max*.38));
  return {measured,budget:Math.max(initial,Math.min(90,Math.floor(measured*5)),extended)};
}

export function counterTrip(c,pose,items,live,admits,pack,selling,refillOnly=false) {
  const {memory:m,stats,health,now,bot,research:r}=c;
  const history=m.dungeons,network=r.dungeons.network,hp=stats.vitals[1],st=stats.vitals[3];
  // Pressure remembers the worst injury for fifteen minutes. The deficit
  // measures untrained health ranks. A recovered shopper can still meet
  // both of those warnings while carrying a full health and stamina bar.
  const calm=!health?.vitae && health?.pressure<=.4 && health.deficit<=3;
  const recovered=health?.expected>0 && health.enduranceReview?.expected>0 &&
    hp.max>=.95*health.expected && st?.max>=.95*health.enduranceReview.expected &&
    hp.current>=.95*hp.max && staminaFraction(stats)>=.7 &&
    health.pressure<=.75 && health.deficit<=5 &&
    (!health.vitae || health.vitae.multiplier>=Math.fround(.95)) &&
    !(m.injury?.at>now-90000) && Array.isArray(live) &&
    !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48));
  if (!network || !history || !outside(pose) || !r.trade || !m.meleeBuild || m.prospects?.open && !refillOnly ||
      history.networkAfter>now || history.transferAfter>now || m.cooldown.recall>now ||
      m.shopAfter>now || m.focusVisit?.until>now || m.resupply?.until>now || m.saleVisit?.until>now ||
      m.injury?.at>now-30000 || m.danger?.until>now || m.assignment || m.pending || m.withdrawing ||
      m.fatigue || !(stats.level>=10 && hp.current>=.9*hp.max &&
        staminaFraction(stats)>=.45 && pack?.kitUses>=6 && pack.burdenPercent<=100 &&
        (bot.host.nearbyRangeM>=48 || bot.host.nearbyRangeM===0)) || !clearForRecall(c,pose,live)) return;
  const ordinary=(calm || recovered) && staminaFraction(stats)>=.65;
  const sellers=!ordinary || refillOnly ? [] : selling ? pawnBuyers(c,items) : focusSellers(c,items);
  if (selling && pack.burdenPercent<=95 && needsElixirStop(c,items) &&
      (ordinary || healedShopper(c) && !live.some(p=>p.kind==="creature" && !(distance(pose,p)>48)))) {
    const room=bot.host.TryGetPackRoomCached?.();
    const healers=elixirSellers(c,items,room);
    // Buy enough to warrant a dedicated trip. A known seller near the
    // bind or current position gets the ordinary direct approach first.
    const home=m.returnPoint;
    const bound=outside(home) && home.at<=now && now-home.at<7200000 &&
      bot.host.RecallToLifestone && !(m.recallAfter>now);
    if (!healers.some(s=>distance(pose,s.p)<=200 || bound && distance(home,s.p)<=200) &&
        refillFits(c,items,room))
      sellers.push(...healers.filter(s=>4*s.price+500<=pack.pyreals));
  }
  if (!sellers.length) return;
  // Compare spell tiers only after checking portal access. A closed
  // town must not hide a useful second seller. Walk locally on ties.
  let priority=Infinity;
  for (const s of sellers) if (distance(pose,s.p)<=540) priority=Math.min(priority,s.priority ?? 0);
  if (priority<=0) return;
  const gates=network.gates.filter(p=>admits(p,"approach"));
  const local=nearest(pose,gates);
  if (!local) return;
  const recall=distance(pose,local)>480,home=recall ? networkHome(c,pose,live):undefined;
  if (!ordinary && !recall) return;
  if (recall && !home) return;
  const from=recall ? home:pose,gate=recall ? nearest(home,gates):local;
  const xy=p=>worldXY(p.objCellId,p.x,p.y);
  // Holtburg's gate is 85 m from an October-only Pumpkin Buffer
  // generator. Apply the same seasonal check at the gate as at a
  // landing. Fixed placements and actual sightings always count.
  if (recall && distance(home,gate)>180 || crossesHazard(xy(from),xy(gate),
      approachHazards(c,r.regional || [],live,recall ? home:gate))) return;
  let best;
  for (const town of network.towns) {
    if (!admits(town.gate,"hub") || history.townUntil?.[town.gate.wcid]>now ||
        distance(pose,town.landing)<1200) continue;
    for (const {key,p,price,scroll,component,offers,retry,elixir,priority:rank=0} of sellers) {
      if (rank>priority || rank===priority && !best) continue;
      const metres=distance(town.landing,p);
      if (!(metres<=(elixir ? 200:selling ? 320:240)) || crossesHazard(xy(town.landing),xy(p),
          approachHazards(c,town.grounds || [],[],town.landing))) continue;
      if (rank===priority && metres>=best.plan.metres) continue;
      priority=rank;
      best={lb:network.lb,gate,town,home,
        plan:{viaTown:town.name,metres,reserveUses:6,...(elixir ? {supplier:key,elixir,price} :
          selling ? {pawn:key,offers,...(retry && {retry})}
          : {focusSeller:key,price,...(scroll && {scroll}),...(component && {component})})}};
    }
  }
  return best;
}

// A normal break can end at 30%, below the 45% needed to get back
// to a verified elixir counter. Forecast only stamina. The existing
// shop break requires observed recovery and rechecks the entire trip.
function refillRest(c,pose,items,live,admits,pack) {
  const st=c.stats.vitals[3];
  if (!(st?.max>0 && st.current>=.2*st.max && st.current<.45*st.max) ||
      !needsElixirStop(c,items) || productiveGroup(c,pose,live)) return;
  const reserve=Math.ceil(.45*st.max);
  const rested={...c,stats:{...c.stats,vitals:{...c.stats.vitals,3:{...st,current:reserve}}}};
  const trip=counterTrip(rested,pose,items,live,admits,pack,true,true);
  if (trip?.plan.elixir) return {lb:trip.lb,name:trip.plan.viaTown,reserve,
    elixir:trip.plan.elixir,metres:trip.plan.metres};
}

function shoppingTrip(c,pose,items,live,admits,pack) {
  if (!c.research.trade || !(pack?.kitUses>=6)) return;
  const low=encounterReview(c)?.low;
  const s=c.magic;
  const cap=studyTier(c);
  const travel=s?.focus && cap>=3 && c.stats.vitals[5]?.max>=50 &&
    (!s.tie || !s.recall || c.research.itemMagic?.travel?.lastRecall && !s.lastRecall ||
      cap>=4 && (!s.primaryTie || !s.primaryRecall));
  if (s && (low || s.focus && (!s.tapers || s.auras?.every(a=>!a.spell)) ||
      travel && c.now-c.memory.metrics.lastXpMs>=90000)) {
    const transfer=focusTrip(c,pose,items,live,admits,pack);
    if (transfer) return transfer;
  }
  const ordinary=low && (pack.burdenPercent>=90 || pack.free<12) || needsElixirStop(c,items);
  const loaded=c.routes && pack.burdenPercent>=90 &&
    Object.values(c.routes.counters || {}).some(q=>q.reopenedAfter!=null);
  if (!ordinary && !loaded) return;
  const transfer=counterTrip(c,pose,items,live,admits,pack,true);
  if (!transfer?.plan.retry) return ordinary ? transfer : undefined;
  const {pawn,offers,viaTown}=transfer.plan;
  const selected=selectRoute(c,"buyer",pose,[{key:"continue",plan:"continue"},
    {key:pawn,via:viaTown,offers,retry:true,plan:transfer}]);
  if (selected===transfer) return transfer;
}

function admission(c) {
  const history=c.memory.dungeons,level=c.stats.level;
  return (p,phase) => {
    if (history?.portals?.[p.wcid]?.until > c.now || c.memory.cooldown["portal:" + p.wcid + ":" + phase] > c.now)
      return false;
    const limit = history?.bounds[p.wcid];
    return limit ? allowed(limit,level) : !(c.research.evidence || []).some(e =>
      e.predicate === "admission" && same(p,e) && !allowed(e.value,level));
  };
}

function assessSites(c, pose, items, inHub, afterRest = false, live, supplyOnly=false) {
  const { memory: m, research, stats, health } = c;
  const { hub, sites } = research.dungeons;
  const level = stats.level, pack = c.pack(), hp = stats.vitals[1];
  const history = m.dungeons;
  const stamina = staminaFraction(stats);
  const wait = hold => ({ hold, options: [] });
  if (level < m.level || !(level > 1)) return wait("level");
  if (!(hp?.max > 0 && hp.current >= .78 * hp.max)) return wait("health");
  if (m.burdenHold) return wait("burden");
  if (inHub ? (!isEnvCellId(pose?.objCellId) || pose.objCellId >>> 16 !== hub?.lb) : !outside(pose))
    return wait("location");
  const viaHub = inHub || gemIn(items,hub) && level >= hub.min && !(m.cooldown["hub-gem"] > c.now) &&
    !(history?.hubAfter > c.now);
  const admits = admission(c);
  if (supplyOnly) {
    // The hunt cooldown still applies. A separate shopping trip can
    // follow a safe return without making any hunting sites eligible.
    const transfer=!delivery(c,items) && (pack?.kitUses<=4 ? provenRefill(c,pose,live,admits,pack,true) :
      !productiveGroup(c,pose,live) && shoppingTrip(c,pose,items,live,admits,pack));
    return {options:[],transfer};
  }
  const empty = pack?.kits === 0 || pack?.kitUses === 0;
  if (pack?.burdenPercent>=160) {
    const transfer=empty && !inHub && !afterRest && supplyTown(c,pose,live,admits);
    return transfer ? {options:[],transfer} : wait("burden");
  }
  const lastCharge = pack?.kitUses === 1;
  const stress = Math.max(health?.pressure || 0, Math.min(1,(health?.deficit || 0) / 8),
    health?.vitae ? Math.min(1,6 * (1-health.vitae.multiplier)) : 0,
    empty || !pack?.kits ? .5 : lastCharge ? .35 : 0, hp.max < .9 * health?.expected ? .6 : 0);
  const minimum = .4 + .15 * stress;
  if (!inHub && !afterRest && stamina>=.45 && stamina<minimum && !delivery(c,items) &&
      needsElixirStop(c,items) && !productiveGroup(c,pose,live)) {
    const transfer=counterTrip(c,pose,items,live,admits,pack,true);
    if (transfer?.plan.elixir) return {options:[],transfer};
  }
  if (stamina == null || (!afterRest && stamina < minimum)) return wait("stamina");
  const held=!inHub && delivery(c,items);
  if (held) {
    if (!afterRest && stamina<.65) return wait("stamina");
    const transfer=trophyTown(c,pose,held,live,admits,afterRest);
    return {options:[],transfer,delivery:held.wcid};
  }
  if (!inHub && pack?.kitUses>=5 && pack.burdenPercent<=100 && !m.prospects?.open && dueBonus(c)) {
    const transfer=bonusTown(c,pose,live,admits,afterRest);
    if (transfer) return {options:[],transfer,delivery:transfer.plan.broker};
  }
  const preferred = level * (.8 - .22 * stress);
  const ceiling = level * (1 - .20 * stress);
  // Some ACC ladders skip from 20 straight to 30. For a narrow gap,
  // compare the new population to this character's actual XP receipts.
  // Observing a creature, a quest recommendation or a high listed award
  // does not demonstrate the ability to finish those encounters.
  const demonstrated = Object.entries(m.yields || {}).reduce((best,[wcid,row]) => {
    const observed = research.creatureLevels?.[wcid];
    return row.n >= 3 && row.sum > 0 && observed > best ? observed : best;
  },0);
  const results = [], excluded = {}, transfers=[];
  const group=!inHub && productiveGroup(c,pose,live);
  if (!inHub && !afterRest && !group) {
    const transfer=shoppingTrip(c,pose,items,live,admits,pack);
    if (transfer) return {options:[],transfer};
  }
  const recentGroup=!inHub && health?.vitae && recentPeerGroup(c,pose,live);
  if (!inHub && !group && !afterRest && live && (pack?.kitUses<=4 || pack?.burdenPercent>100)) {
    const transfer=provenRefill(c,pose,live,admits,pack,false,items);
    if (transfer) return {options:[],transfer};
  }
  const onward=!inHub && !group && !afterRest && history?.transferAfter>c.now && pack?.kits>=2 && pack.kitUses>=20 &&
    suppliedTown(c,pose,live);
  const canDepart = (viaHub || research.dungeons.network) && !inHub && c.bot?.host?.RecallToLifestone &&
    hp.current >= .9*hp.max && (afterRest || stamina>=.65) &&
    pack?.kitUses>=(research.dungeons.network ? 5 : 6) && pack.burdenPercent<150 &&
    (onward || !(history?.transferAfter>c.now)) && !(m.cooldown.recall>c.now);
  const readyToTravel=canDepart && stress<=.4 && health?.deficit<=3 &&
    (!health.vitae || research.dungeons.network && recoveryCapacity(c));
  // A failed field search cools down other field searches. A personal
  // dungeon with a better measured rate has its own respawn clock.
  const explore=readyToTravel && !(m.prospects?.challengeAfter>c.now);
  const sample=explore && encounterReview(c);
  const paidHunts=(readyToTravel || canDepart && research.dungeons.network && health?.vitae) &&
    !group && pack.burdenPercent<=100 && pack.kitUses>=8 &&
    payingHunts(c,pose,live);
  const sparse=explore && !group && !onward && research.dungeons.network && !health?.vitae &&
    pack.burdenPercent<=100 && pack.kitUses>=8 && sparseHunt(c,pose,live);
  // A forecast is used only to decide whether to rest. Do not mutate
  // the live vitals or record a destination before the next review.
  const st=stats.vitals[3];
  const restedHp=afterRest ? preparationHealth(c) : hp.current;
  const traveller=(sample?.low || sparse || paidHunts) && afterRest ? {...c,stats:{...stats,vitals:{...stats.vitals,
    3:{...st,current:Math.ceil(.8*st.max)}}}} : c;
  const reject = why => { excluded[why] = (excluded[why] || 0) + 1; };
  for (const site of sites) {
    const s=huntingArea(site,level);
    const prior = history?.sites[s.lb];
    const linked=!inHub && m.portalLinks && clearForRecall(c,pose,live) && populationFit(s,level).near>=.5 &&
      s.entrances.filter(p=>admits(p,"approach")).map(p=>portalRecall(c,pose,p,live))
        .find(p=>p && isEnvCellId(p.landing.objCellId) && p.landing.objCellId>>>16===s.lb);
    // Only count a site's level or population as a constraint if we
    // can approach it. Otherwise remote high-level sites swamp the log.
    if (!linked && !(viaHub && s.shortcut) && (inHub || !s.entrances.some(p => distance(pose,p) <= 1100))) {
      reject("unavailable");
      continue;
    }
    const entrance = nearest(pose,s.entrances.filter(p => admits(p,"approach")));
    const walk = entrance ? distance(pose,entrance) : Infinity;
    const link = viaHub && s.shortcut && !(level < s.shortcut.section) && admits(s.shortcut,"hub") &&
      (!s.entrances.length || entrance);
    const direct=walk>240 && linked || undefined;
    const shortcut = !direct && !!link && (inHub || walk > 420);
    // Compare the outdoor destination independently of the dungeon.
    // A bad result inside says little about creatures on the surface.
    // A name alone never proves where the Hub portal actually leads.
    const previous = history?.landings?.[s.lb];
    if (!onward && sample?.low && !health.vitae && pack.kitUses>=6 && shortcut && walk > 2400 && s.grounds?.length && allowed(s,level) &&
        previous?.wcid === s.shortcut.wcid && c.now >= previous.at && c.now-previous.at<=21600000 &&
        !(history.fieldUntil?.[s.lb] > c.now) && !prior?.pathMisses) {
      const cell=previous.cell;
      const arrival={objCellId:cell,x:(((cell-1)>>3)&7)*24+12,y:((cell-1)&7)*24+12,
        z:s.entrances[0].z};
      if (outside(arrival) && (cell&65535)>0 && nearEntrance(arrival,s.entrances)) {
        const plan=connectionPlan(traveller,arrival,sample,s.grounds);
        if (plan) transfers.push({lb:s.lb,gate:s.shortcut,plan});
      }
    }
    if (!allowed(s,level) || (!direct && !shortcut && (inHub || !(walk <= 1100)))) {
      reject("admission");
      continue;
    }
    // A complete placement set can disprove an older wiki-only peak.
    // Only trust that when the whole mapped population is in the
    // character's near-level band.
    const complete = !!(s.spacing?.length && s.n >= 8 &&
      s.spacing.reduce((sum,p)=>sum+p.n,0) === s.n &&
      s.population.every(p => research.creatureLevels?.[p.wcid] === p.level));
    const allPeer = complete && s.population.every(p => nearLevel(level,p.level));
    const wikiPeak = allPeer ? 0 : (s.alternatePeak || 0);
    const threat = Math.max(s.peak,wikiPeak);
    const fit = populationFit(s,level);
    const upper=s.minZ!=null;
    if (upper && (direct || shortcut || afterRest || group || fit.near<1 || !upperReady(c,site) ||
        prior?.deaths || prior?.closeCall || threat>Math.min(demonstrated,level+2,level*1.1))) {
      reject("section");
      continue;
    }
    // Only the verified Facility Hub route can launch a higher Tusker
    // trial. A projected rest or a redirect in the hall cannot start it.
    if (s.tusker?.trial && threat>level+2 && !group && !inHub && !afterRest && shortcut &&
        !wikiPeak && !riskyLanding(c,s)) {
      const trial=tuskerTrial(c,s,live);
      if (trial) {
        results.push({lb:s.lb,name:s.name,score:trial.score,mean:s.mean,peak:s.peak,n:s.n,
          nearShare:fit.near,gate:s.shortcut,shortcut:true,trial,entries:prior?.entries || 0,
          reserve:Math.ceil(.8*stats.vitals[3].max),returnFloor:Math.ceil((trial.hold ? .72:.8)*hp.max)});
        continue;
      }
    }
    if (group && fit.near<.5) { reject("productiveField"); continue; }
    const shorter = threat>ceiling && shorterVisit(c,prior,threat,pack,stress);
    const ready = threat > ceiling &&
      fit.near >= .66 && !wikiPeak && !prior?.deaths && (shorter || !prior?.closeCall &&
      !["death","withdrawal","recall-failed"].includes(prior?.reason)) &&
      stress <= .35 && !health?.vitae && health?.deficit <= 3 && restedHp >= .95 * hp.max &&
      pack?.kits > 0 && pack.kitUses >= 6 && pack.burdenPercent < 150;
    const proven = ready && threat <= Math.min(level+2,level*1.1,demonstrated);
    // One profitable, short reserve stop can have sampled just the
    // lower tier. Allow one more look if the whole return was measured,
    // the character has lost no capacity and all first-visit checks pass.
    const repeat = prior?.entries===1 && prior.reason==="reserve" && prior.value>0 &&
      prior.recallLoss<=.45*hp.max && prior.staminaPerKill<=.25*stats.vitals[3].max &&
      prior.build?.hp<=hp.max && prior.build.stamina<=stats.vitals[3].max &&
      !(prior.encounters?.near || prior.encounters?.known>=3);
    const firstTier = ready && !proven && threat>level && (!prior?.entries || repeat) &&
      stress<=.2 && hp.current>=.98*hp.max &&
      health?.expected>0 && hp.max>=.95*health.expected && pack.kitUses>=10 &&
      c.bot?.host?.RecallToLifestone && familiarTier(c,s) || undefined;
    // A complete, all-peer hub destination is a measured first sample
    // of the next band. Do not let an older wiki-only peak hide it
    // behind a long search for local peer awards.
    const stablePeer = ready && !!link && allPeer && fit.near >= .9 &&
      s.mean >= .8 * level && s.peak <= 1.2 * level &&
      stress <= .25 && hp.current >= .95 * hp.max &&
      health?.expected > 0 && hp.max >= .95 * health.expected && pack?.kitUses >= 10;
    // A near-band-dominant mixed population is a measured peer sample
    // even when a few stronger residents raise the peak. Keep the same
    // healthy-sheet and spare-charge guards as an all-peer destination.
    const mixedPeer = ready && !prior?.entries && mixedPeerSite(s,level) &&
      stress <= .25 && hp.current >= .95 * hp.max &&
      health?.expected > 0 && hp.max >= .95 * health.expected && pack?.kitUses >= 10;
    const stepUp = proven || !!firstTier || upper || stablePeer || mixedPeer;
    // One stronger creature need not rule out a whole starter dungeon.
    // For a nearby mixed population require corroborating ACC advice,
    // real spare charges, a healthy sheet and a larger return reserve.
    const trial = threat > ceiling && !shortcut && walk <= 550 && !prior?.entries &&
      s.recommended?.level <= level && s.mean <= level * .85 && threat <= level + 1 &&
      !wikiPeak && stress <= .25 && hp.current >= .92 * hp.max &&
      health?.deficit <= 2 && pack?.kitUses >= 5 && pack?.burdenPercent < 155;
    if (threat > ceiling && !trial && !stepUp) { reject("peak"); continue; }
    if ((empty && (stress >= .7 || threat > level * .6)) ||
        (lastCharge && (stress >= .7 || threat > level * .75))) { reject("supplies"); continue; }
    if (s.mean < Math.min(12,level * .35) || s.n < 4) { reject("population"); continue; }
    if (fit.outgrown) { reject("outgrown"); continue; }
    // After a death the site must earn the visit on its own merits.
    // Only attach the objective to a peer-rich visit and protect the exit.
    const trophy=(!prior?.deaths || fit.near>=.5) && trophyFor(c,s,items);
    const incentive=trophy && !prior?.deaths;
    // A first real trophy objective or a recovery hunt can justify
    // the detour. Never use a dangerous sub-level room for recovery.
    const recovery=health?.vitae && !prior?.closeCall && !prior?.deaths &&
      (!wikiPeak || prior?.entries && prior.encounters?.known>=4);
    if (!recovery && (!incentive || prior?.triedTrophy) && knownBelow(s,level,research.creatureLevels)) {
      reject("belowBand");
      continue;
    }
    // The group just reduced vitae in the field. Give it a brief
    // chance before repeating a room with zero paid peers. Still
    // allow refills, first visits and an actual trophy objective.
    const missedPeers=!health?.vitae && prior?.weakUntil>c.now && fit.near>0 && fit.near<1/3;
    if ((!health?.vitae || recentGroup && recentGroup.metres<=96 && c.now-recentGroup.at<=90000) &&
        (!incentive || prior?.triedTrophy) &&
        (missedPeers || weakSample(s,level,prior?.encounters,research.creatureLevels))) {
      reject("weakReceipts");
      continue;
    }
    if (prior?.until > c.now) { reject("cooldown"); continue; }
    // Retrying at the same capacity after a loss of half the bar
    // during recall leaves almost no time for a first kill. Reassess
    // once health improves or the encumbrance penalty is cleared.
    if (prior?.reason==="crowded" && prior.recallLoss>=.5*hp.max && !prior.encounters?.near &&
        pack?.burdenPercent>100) {
      reject("costlyReturn");
      continue;
    }
    // Two pilots normally corroborate the entrance. One observed
    // near-fatal group over twice the three-contact step-up limit is
    // enough to defer an unproven entrance at or above this tier.
    const crowd=research.evidence?.some(e=>e.predicate==="entryCrowd" && e.value===s.lb &&
      (e.samples>=2 || e.samples>=1 && e.maximum>=8 && (stepUp || threat>=level)) &&
      s.entrances.some(p=>same(p,e)));
    if (crowd && (prior?.closeCall || !prior?.entries || prior.deaths) &&
        (threat>=.75*level || prior?.deaths || prior?.closeCall || pack?.kitUses<8)) {
      reject("entryCrowd");
      continue;
    }
    // Older journals recorded the withdrawal before sampling the landing.
    const risk = prior?.closeCall || ["death","withdrawal","recall-failed"].includes(prior?.reason);
    const charges = Math.min(12,Math.max(5,(prior?.spentUses || 0) + 2));
    if (risk && (health?.vitae || hp.current < .95 * hp.max ||
        !pack?.kits || !(pack.kitUses >= charges) || stress > .7)) {
      reject("risk");
      continue;
    }
    // Recovery is slow during a recall. Use this adventurer's observed
    // loss of HP at this site. A larger health pool can absorb the same
    // hit. Leave before a repeat would spend the last 35% of the bar.
    const returnFloor = Math.max(stepUp ? Math.ceil((upper || firstTier || shorter ? .8 : .7) * hp.max) : 0,
      trophy && prior?.deaths ? Math.ceil(.7*hp.max) : 0,
      prior?.recallLoss > hp.max * .15 ? Math.ceil(.35 * hp.max + prior.recallLoss) : 0) || undefined;
    if (returnFloor && hp.current < returnFloor + Math.floor(.05 * hp.max)) {
      reject("return");
      continue;
    }
    const capacity = stats.vitals[3].max;
    const reserve = Math.ceil(Math.max(minimum * capacity, risk ? .75 * capacity : 0,
      upper || firstTier || shorter ? .8 * capacity : stepUp ? .75 * capacity : trial ? .65 * capacity : 0,
      Math.min(.85 * capacity,3 * (prior?.staminaPerKill || 0) + .2 * capacity)));
    if (!afterRest && stats.vitals[3].current < reserve) { reject("reserve"); continue; }
    const seconds = direct ? 10 : inHub ? distance(pose,s.shortcut) / 4 + 20 : shortcut ? 85 : walk / 5;
    const density = Math.min(1, s.n / 45);
    const confidence = prior?.entries || 0;
    const weight = risk ? experienceWeight(prior,stats,health,threat,stress) : 1;
    // Personal receipts supersede the listed yield, which is only a
    // small tie-breaker. Don't borrow another character's earning rate.
    const value = s.population.reduce((sum,p) => {
      const observed = m.yields?.[p.wcid];
      return sum + p.n * (observed?.n ? observed.sum / observed.n : research.listed[p.wcid] || 0);
    },0) / s.n;
    // The character can have receipts for a single stronger creature
    // and still need most of a health bar to recall past a group. For
    // a step up, prefer smaller groups of actual near-level residents.
    const peers = stepUp && s.spacing?.filter(p=>p.level >= .8*level && p.level <= 1.2*level);
    const isolation = peers?.length ? peers.reduce((n,p)=>n+p.single+.5*p.paired,0) /
      peers.reduce((n,p)=>n+p.n,0) : undefined;
    const exposure = isolation == null ? 0 : Math.max(0,.65-isolation);
    const paid=fit.near>=.8 && !stepUp && !paidHunts?.[s.lb]?.blockedAt && paidHunts?.[s.lb] || undefined;
    const score = 1 - Math.abs(s.mean - preferred) / Math.max(5,preferred) + .65 * fit.near - exposure
      - .35 * (threat - s.mean) / level - seconds / 600 + density * .16
      + .10 * Math.min(1,value / 3500) + .32 / Math.sqrt(1 + confidence) + weight * (prior?.value || 0)
      + (incentive ? Math.min(.45,trophy.xp/1500000) : 0) + (paid ? 1-paid.fieldRate/paid.tripRate : 0);
    if (score > .25) results.push({ lb: s.lb, name: s.name, score, mean: s.mean, peak: s.peak, n: s.n,
      alternatePeak:s.alternatePeak, preferred, stress, shortcut,direct, trophy:trophy?.wcid,
      gate:direct ? s.entrances.find(p=>p.wcid===direct.wcid) : shortcut ? s.shortcut : land(entrance), entries: confidence,
      visits: prior?.visits || 0, reserve, staminaPerKill: prior?.staminaPerKill, returnFloor,
      nearShare: fit.near, paid, demonstrated:proven || upper ? demonstrated : undefined, firstTier, isolation, shorter,
      stablePeer: stablePeer || undefined,
      ...(upper && {minZ:s.minZ,fullPeak:site.peak}),
      projectedHp:proven && hp.current<.95*hp.max ? restedHp : undefined,
      previousBuild:weight < 1 ? prior.build : undefined, penaltyWeight:weight < 1 ? weight : undefined,
      recommendation: trial ? s.recommended : undefined });
    else reject("score");
  }
  const provenPeers=results.some(p=>!p.firstTier && p.nearShare>=.5);
  const options=results.filter(p=>!provenPeers || !p.firstTier && (!p.trophy || p.nearShare>=.5))
    .sort((a,b) => b.score - a.score);
  // A good dungeon or a local group avoids the extra leg. Only spend
  // a transfer on a verified gap in the local level distribution.
  let transfer,localPeer;
  const nearby=options.some(p=>p.nearShare>=.5 || p.trial);
  if (paidHunts && !nearby)
    transfer=townChoice(traveller,pose,{paid:paidHunts},admits,live,afterRest,()=>true,onward);
  if (!transfer && sparse && !nearby)
    transfer=townChoice(traveller,pose,{sparse},admits,live,afterRest,()=>true);
  if (!transfer && !group && sample?.low && m.prospects?.places && !nearby) {
    const local=challengePlan(traveller,pose,sample);
    if (local?.target>=level*.8) localPeer=local;
    // A single distant sighting among many low encounters shouldn't
    // veto a peer-rich site a short walk from a verified exit.
    const lone=localPeer && ["sighting","local","atlas"].includes(localPeer.source) &&
      localPeer.samples===1 && !(localPeer.outcomes?.peers>=2) && localPeer.metres>600 &&
      (localPeer.mix.matches*2<localPeer.mix.total || localPeer.metres>1200 && !localPeer.mix.total);
    const sparse=localPeer && localPeer.metres>600 && localPeer.mix.total>=6 &&
      3*localPeer.mix.matches<localPeer.mix.total;
    const outlier=localPeer?.outlier && localPeer.metres>240;
    const singleReport=localPeer?.source==="sighting" && localPeer.samples===1 &&
      !(localPeer.placed>=2) && !localPeer.local && !localPeer.personal &&
      !localPeer.awardNearby && !localPeer.recentPeer;
    const unconfirmed=singleReport && localPeer.metres>=900;
    // A short walk can still keep us hunting the wrong tier indefinitely.
    // Require agreement between our recent fights, the neighbourhood
    // mix and the separate record of fights that actually paid there.
    const weakArea=singleReport && !onward && !sample.leftPeers && sample.samples>=12 && sample.near<=1 &&
      localPeer.metres>=240 && localPeer.metres<=600 && localPeer.mix.total>=12 &&
      localPeer.mix.matches*5<=localPeer.mix.total && localPeer.outcomes?.total>=3 && !localPeer.outcomes.peers;
    if ((!localPeer || sparse || lone || outlier || unconfirmed || weakArea) && (transfers.length || research.dungeons.network)) {
      function competes(t) {
        const p=t.plan;
        if (onward && localPeer) {
          // A distant lead in a sparse region may have several reports
          // yet no paid fight of that type. Protect live and paid leads.
          return p.dungeon && localPeer.source==="sighting" && (unconfirmed || sparse) &&
            !localPeer.local && !localPeer.personal && !localPeer.recentPeer && !localPeer.awardNearby &&
            !(localPeer.placed>=2) && p.target>=localPeer.target && localPeer.metres>=900 &&
            p.metres+distance(pose,t.gate)+120<=.8*localPeer.metres;
        }
        if (!localPeer || sparse && p.dungeon) return true;
        if (!t.town || p.trial) return false;
        const approach=t.direct ? 0 : t.home ? distance(t.home,t.gate)+120 : distance(pose,t.gate);
        const travel=p.metres+approach+120;
        if (p.survey) return singleReport && (lone || weakArea || sparse || outlier) &&
          travel<=Math.min(1400,localPeer.metres+600);
        if (p.target<localPeer.target) return false;
        // The two isolated placements already passed the recovery
        // checks. Prefer them to a distant, uncorroborated sighting
        // only if the whole trip is shorter and the fit is better.
        if (p.recovering) return unconfirmed && p.target>=.8*level &&
          travel<localPeer.metres && p.score>=localPeer.score+.5 &&
          !(p.mix.total>=6 && p.mix.matches*3<p.mix.total);
        if (weakArea) return !!p.dungeon && p.nearShare>=.8 && p.samples>=8 &&
          !p.exposure?.penalty && travel<=Math.min(900,localPeer.metres+600);
        const shorter=unconfirmed && travel<=.8*localPeer.metres;
        if (p.dungeon) return shorter && p.nearShare>=.8 && p.samples>=8;
        if (p.source!=="atlas" || !(p.samples>=2 && p.placed>=2) ||
            p.mix.total>=6 && p.mix.matches*3<p.mix.total) return false;
        // Six nearby awards on a 1.4 km trip all came from other
        // species. Only discount that regional bonus for a paid,
        // uncrowded group at the same tier or better.
        if (shorter && p.awardNearby && p.residents>=2 && p.placed<=5 &&
            p.score>=localPeer.score-Math.max(0,localPeer.outcomes?.adjustment || 0)) return true;
        if (!(lone || outlier) || p.score<localPeer.score+.5) return false;
        // Where both local evidence sets strongly disagree with the
        // report, allow a modest detour to a better-supported pair.
        return travel<=localPeer.metres || outlier && travel<=Math.min(1200,localPeer.metres+600) &&
          p.score>=localPeer.score+1 && !(p.outcomes?.total>=8 && p.outcomes.peers===0);
      }
      const town=townChoice(traveller,pose,sample,admits,live,afterRest,competes,onward);
      // An available lower-tier dungeon that previously exhausted the
      // return reserve is a poor reason to veto a fresh surface test.
      const comparable=town && options.some(p=>{
        const previous=history?.sites[p.lb];
        return p.mean>=town.plan.target && !previous?.closeCall && !previous?.deaths;
      });
      if (town && (town.plan.target>=level*.8 ||
          !(local?.target>=town.plan.target || comparable)))
        transfers.push(town);
      transfer=transfers.filter(competes).sort((a,b)=>b.plan.score-a.plan.score)[0];
      if (transfer && localPeer)
        transfer.plan.replacedSighting={wcid:localPeer.wcid,metres:localPeer.metres,source:localPeer.source,
          personal:localPeer.personal,outlier:localPeer.outlier,awards:localPeer.outcomes,
          awardNearby:localPeer.awardNearby,unconfirmed:unconfirmed || undefined,
          weakArea:weakArea || undefined};
    }
  }
  if (!transfer && empty && !inHub && !afterRest && !localPeer && !options.some(p=>p.nearShare>=.5))
    transfer=supplyTown(c,pose,live,admits);
  return { options, excluded, ceiling, viaHub: !!viaHub, transfer:transfer||undefined, sparse:sparse || undefined,
    localPeer:localPeer?.target,localMetres:localPeer?.metres };
}

export function dungeonStudy(c,field) {
  const guide = c.research?.dungeons;
  if (!guide?.sites.length) return;
  const { memory: m, bot, emit } = c;
  const { hub, sites, network } = guide;
  const state = m.dungeons ??= { sites: {}, bounds: {} };
  const recovery = dungeonRecovery(c);
  const townSite = town => town && {lb:network.lb,name:town.name,shortcut:town.gate,grounds:town.grounds,
    entrances:[town.landing],refs:network.refs};
  let run = state.open, site = run && (run.town
    ? townSite(network?.towns.find(t=>t.gate.wcid===run.town)) : sites.find(s => s.lb === run.lb));
  let check = 0, review = 0, probe, floor, stopped, arrivalAt, poseAt;
  let lastShop;
  const examinedExits=new Set();

  // A difficult return can require minutes of recovery. Don't make a
  // quiet landing look like a bad *outdoor* hunting ground. Keep the
  // original result, then report the observed recovery cost separately.
  function settle(reason) {
    const row = state.recovery;
    if (!row) return;
    const ms = c.now - row.at;
    state.fieldSince = c.now;
    emit("dungeon-recovery", { lb:row.lb, name:row.name, reason, elapsedMs:ms, hp:row.hp,
      endHp:c.stats.vitals[1]?.current, adjustedRate:rate(row.indoorXp,row.duration + ms) });
    delete state.recovery;
  }

  function phase(name, reason) {
    if (run.phase === name) return;
    stopped=undefined;
    poseAt=undefined;
    if (reason === "arrival" || reason === "near-entrance") {
      if (run.phase === "hub" && !run.town) delete state.hubMisses;
      if (run.gate && state.portals && run.phase !== "transit") delete state.portals[run.gate.wcid];
      delete run.missedGate;
      delete run.refusal;
    }
    run.phase = name;
    run.at = c.now;
    run.failures = 0;
    run.moved = c.now;
    delete run.remaining;
    delete run.street;
    delete run.signal;
    delete run.transitCells;
    delete run.noPath;
    probe = undefined;
    emit(run.outdoor ? "field-transit-phase" : "dungeon-phase",
      { lb: run.lb, name: run.name, phase: name, reason, elapsedMs: c.now - run.start });
  }

  function finish(reason) {
    if (!run) {
      if (reason === "death") {
        delete state.preparation;
        settle("death");
      }
      return;
    }
    const duration = c.now - run.start;
    if (reason==="recall-cancelled") {
      // A contact while equipping the wand says nothing about the
      // portal or its destination. Charge the time, retry after the
      // normal spell preparation delay, and leave admission intact.
      m.cooldown[run.direct.key]=c.now+120000;
      state.after=Math.max(state.after || 0,c.now+120000);
      emit(run.outdoor ? "field-transit-result" : "dungeon-result",
        {lb:run.lb,name:run.name,wcid:run.gate.wcid,reason,duration,
          viaTown:run.outdoor?.viaTown,dungeon:run.outdoor?.dungeon,
          reached:false,entered:false,xp:m.lastXp-run.xp});
      delete state.open;
      run=site=probe=undefined;
      return;
    }
    if (run.outdoor) {
      const reached = reason === "arrived";
      state.transferAfter = c.now + (reached ? 1200000 : 600000);
      if (run.town) {
        state.networkAfter=c.now+(reached ? 1200000 : 900000);
        // Neither a missed entrance nor a recall to the wrong place
        // tested the town exit. Preserve any actual block on that walk.
        const towns=state.townUntil ??= {};
        towns[run.town]=!reached && (run.gate.wcid!==run.town || reason==="link-unconfirmed") ?
          Math.max(state.networkAfter,towns[run.town] || 0) : c.now+(reached ? 1800000 : 3600000);
      } else (state.fieldUntil ??= {})[run.lb] = c.now + (reached ? 1800000 : 3600000);
      state.after = Math.max(state.after || 0,c.now + 120000);
      if (run.blockedHub && !run.town) state.hubAfter=Math.max(state.hubAfter||0,c.now+360000);
      emit("field-transit-result",{lb:run.lb,wcid:run.gate.wcid,target:run.outdoor.target,
        supplier:run.outdoor.supplier,trophy:run.outdoor.trophy,broker:run.outdoor.broker,focusSeller:run.outdoor.focusSeller,
        pawn:run.outdoor.pawn,scroll:run.outdoor.scroll,component:run.outdoor.component,
        viaTown:run.outdoor.viaTown,dungeon:run.outdoor.dungeon,reached,reason,duration});
      delete state.open;
      run = site = probe = undefined;
      return;
    }
    if (run.escape) {
      emit("dungeon-escape", { lb:run.lb, name:run.name, reason, duration,
        attempts:run.attempts || 0, hp:c.stats.vitals[1]?.current });
      state.fieldSince = c.now;
      delete state.open;
      run = site = probe = undefined;
      return;
    }
    const xp = m.lastXp - run.xp;
    const entered = run.entry != null;
    const indoorXp = entered ? (run.exitXp ?? m.lastXp) - run.entryXp : 0;
    const indoorKills = entered ? indoorCount(run,m) : 0;
    const indoorMs = entered ? (run.exit ?? c.now) - run.entry : 0;
    const actual = rate(xp,duration);
    const productive = entered && indoorXp > 0 && indoorKills > 0;
    const hp = c.stats.vitals[1];
    // A burst warning can buy a safe return while a hunt is still
    // paying. Require the actual recall receipt and reserves through
    // landing. Keep the stricter withdrawal checks on any future visit.
    const controlled = reason === "withdrawal" && productive && run.returned === true &&
      run.attempts === 1 && run.lowFraction >= .65 && hp.current >= .7 * hp.max &&
      run.minStamina >= .15 * c.stats.vitals[3]?.max && c.pack()?.kitUses >= 3;
    const loss = reason === "death" || reason === "withdrawal" && !controlled || reason === "recall-failed";
    if (entered && reason === "death") run.minHp = run.lowFraction = 0;
    const closeCall = entered && run.lowFraction < .35;
    const comparisonRate = rate(indoorXp,duration);
    const won = productive && !loss && !closeCall && !controlled && comparisonRate > run.baseline;
    // A sparse-field trial has a measured ten-minute comparison. Clean
    // earned 5,874 vs 6,613 XP/min but more than tripled the rate of
    // near-level kills. Let that safe route compete again at respawn.
    // Keep the actual XP loss in the reward and the next live comparison.
    // A few peers on the map kept earning quick returns for lower-tier
    // XP alone. Require two actual indoor samples, and leave each visit
    // free to find the peer group before judging it at the end.
    const previous=state.sites[run.lb]?.encounters;
    const share=entered && site?.population && populationFit(site,run.level).near;
    const missedPeers=share>0 && share<1/3 && (reason==="dry" || reason==="measured") && !run.trophy &&
      !run.trial && !run.paid?.recovering && !c.health?.vitae && run.level>=10 && site.peak<=run.level &&
      previous?.known>=3 && previous.near===0 && run.encounters?.known>=3 && run.encounters.near===0;
    const weak=entered && (missedPeers || weakSample(site,c.stats.level,run.encounters,c.research.creatureLevels));
    const peerGain=!won && productive && !weak && !controlled && !closeCall && !loss &&
      run.sparse?.near>=0 && duration>0 && comparisonRate>=.8*run.baseline &&
      run.encounters?.near>=3 && run.encounters.near>=.8*run.encounters.known &&
      run.encounters.near*600000>2*run.sparse.near*duration;
    const resultAtGate={...run.encounters,level:run.level,gain:indoorXp,duration,baseline:run.baseline,
      safe:productive && !loss && !closeCall && run.returned && run.lowFraction>=.55 && hp.current>=.6*hp.max};
    recordHunt(c,run.passage,resultAtGate);
    // Redspire permits ties but Tumerok Cavern does not. Carry just
    // the observed outdoor landing and charge the entire round trip.
    if (run.viaPassage) recordHunt(c,{...run.viaPassage,dungeon:run.lb},{...resultAtGate,peerGain});
    const prior = state.sites[run.lb] ??= { visits: 0, entries: 0, deaths: 0, value: 0 };
    prior.visits++;
    if (entered) prior.entries++;
    const recallLoss = entered && run.returned && !run.surfaceArrival && run.exitHp > 0 && run.returnLow > 0
      ? Math.max(0,run.exitHp - run.returnLow) : undefined;
    if (recallLoss != null)
      prior.recallLoss = Math.max(recallLoss,Math.floor((prior.recallLoss || 0) / 2));
    if (reason === "death") prior.deaths++;
    const relative = (comparisonRate - run.baseline) / Math.max(1000,run.baseline);
    // A shared obstacle on the way to the Hub says very little about
    // the inhabitants. Learn about that path independently of the hunt.
    const reward = loss ? -1 : closeCall ? -.65 : !entered ? 0 : !productive ? -.7 : weak ? -.25 :
      Math.max(-.6,Math.min(controlled ? .15 : .6,relative));
    if (entered) {
      // Keep the ordinary safety clock independent so recovery and
      // new trophy objectives retain their existing eligibility.
      if (missedPeers) prior.weakUntil=c.now+7200000;
      else if (run.encounters?.near || prior.weakUntil<=c.now) delete prior.weakUntil;
      prior.encounters=run.encounters;
      if (run.build) prior.build = run.build;
      else delete prior.build;
      prior.value = .45 * prior.value + .55 * reward;
      prior.closeCall = closeCall || loss || controlled;
      const remaining = c.pack()?.kitUses;
      if (run.entryUses >= remaining && Number.isInteger(remaining))
        prior.spentUses = run.entryUses - remaining;
    }
    if (closeCall) state.recoverUntil = c.now + 90000;
    if (closeCall && run.exit != null && !["death","recall-failed"].includes(reason) &&
        hp?.current > 0 && hp.current < hp.max * .35)
      state.recovery = { at:c.now, lb:run.lb, name:run.name, duration, indoorXp, xp:m.lastXp, hp:hp.current };
    if (run.minStamina != null && run.entryStamina != null && indoorKills > 0) {
      const drain = Math.max(0,run.entryStamina - run.minStamina) / indoorKills;
      prior.staminaPerKill = Math.round(((prior.staminaPerKill ?? drain) + drain) / 2);
    }
    if (!entered && ["death","withdrawal","recall-failed"].includes(prior.reason)) prior.closeCall = true;
    prior.reason = reason;
    delete prior.escape;
    delete prior.escapeAttempts;
    const missed = !entered && ["blocked","transfer-failed"].includes(reason);
    if (entered || reason === "gate") delete prior.pathMisses;
    if (missed) prior.pathMisses = Math.min(4,(prior.pathMisses || 0)+1);
    const pathDelay = missed ? 600000 * 2 ** (prior.pathMisses-1) : 2700000;
    prior.until = c.now + (loss ? 7200000 : won && !weak ? 900000 : reason === "gate" ? 120000 : pathDelay);
    const respawn=respawnMinutes[run.lb];
    if (respawn && (won || peerGain) && run.returned && !prior.deaths && !weak && !run.collected &&
        run.encounters?.near>=3 && run.encounters.near>=.8*run.encounters.known &&
        run.lowFraction>=.6 && hp.current>=.65*hp.max && recallLoss<=.25*hp.max &&
        run.minStamina>=.2*c.stats.vitals[3].max && c.pack()?.kitUses>=8) {
      const dry=reason==="dry" && m.metrics.lastXpMs>=run.entry && run.exit<=c.now &&
        run.exit-m.metrics.lastXpMs>=90000 && m.lastXp===run.exitXp;
      prior.until=c.now+respawn*60000-(dry ? 90000 : 0);
      // Release only this successful connection. A different town's
      // hold, missed portal or interrupted purchase stays untouched.
      const gate=run.via && network?.towns.find(t=>t.name===run.via)?.gate.wcid;
      if (gate && state.townUntil?.[gate]===state.networkAfter+600000 &&
          state.transferAfter===state.networkAfter && state.networkAfter>prior.until &&
          state.networkAfter-1200000>=run.start) {
        state.transferAfter=state.networkAfter=state.townUntil[gate]=prior.until;
      }
    }
    // Two travellers can miss the same shared door on the same tick.
    // Stagger their next trip and increase the delay after repeated
    // obstructions. A failure at one far gate isn't a shared obstacle.
    if (run.blockedHub) {
      state.hubMisses = Math.min(3,(state.hubMisses || 0)+1);
      state.hubAfter = c.now + 360000 * state.hubMisses + Math.floor(random(m)*120000);
    }
    state.fieldSince = c.now;
    if (entered && run.trophy) prior.triedTrophy=true;
    state.after = c.now + (loss ? 480000 : run.collected ? 10000 : productive && !weak ? 300000 : 120000);
    if (reason==="dry" && productive && !weak && run.returned)
      state.after=Math.min(state.after,prior.until);
    const result = { lb: run.lb, name: run.name, reason, duration, entered, indoorMs, indoorXp, indoorKills,
      trophy:run.trophy,collected:run.collected,
      travelMs: (run.entry ?? c.now) - run.start - (run.prepMs || 0), prepMs:run.prepMs,
      cells: Object.keys(run.cells || {}).length, encounters:run.encounters,
      xp, rate: actual, indoorRate: rate(indoorXp,indoorMs), comparisonRate, previousRate: run.baseline,
      entryUses: run.entryUses, remainingUses: c.pack()?.kitUses, crowd:run.maxCrowd,
      maxPresent:run.maxPresent,maxAhead:run.maxAhead,maxPursuit:run.maxPursuit,crowdSource:run.crowdSource,
      minHp: run.minHp, minStamina: run.minStamina, staminaPerKill: prior.staminaPerKill,
      returnMs: run.exit != null ? c.now - run.exit : undefined, exitHp: run.exitHp,
      landingHp:run.returned ? hp.current : undefined, recallLoss, returnFloor:run.returnFloor,
      surfaceExit:run.surface?.wcid, surfaceArrival:run.surfaceArrival,sheltered:run.sheltered,
      closeCall, controlled, contact:run.contact,
      refusal:run.refusal?.reason, gateAfter:run.gateAfter,
      hubAfter: run.blockedHub ? state.hubAfter : undefined, pathMisses:prior.pathMisses,
      won, peerGain:peerGain || undefined, weak, weakUntil:prior.weakUntil, reward, until: prior.until };
    if (entered) {
      prior.withdrawal=withdrawalSample(result);
      if (prior.deaths) prior.provenReturn=provenReturn(result,prior.build);
    }
    if (run.trial) {
      if (entered) result.test=prior.test=testResult(run,result);
      state.testAfter=c.now+(result.test?.safe ? 300000 : loss || closeCall ? 3600000:900000);
    }
    emit("dungeon-result",result);
    delete state.open;
    run = site = probe = undefined;
  }

  function leave(reason, pose) {
    if (run.phase === "return") return;
    if (run.phase === "hub" && reason === "blocked" && !run.nearGate) run.blockedHub = true;
    if (c.goal?.dungeon && !m.pending) c.finish("superseded");
    if (outside(pose)) return finish(reason);
    run.reason = reason;
    run.exit = c.now;
    run.exitHp = c.stats.vitals[1].current;
    run.exitXp = m.lastXp;
    run.exitKills = m.metrics.kills;
    if (run.phase==="inside" && floor?.pose===pose && floor.at===c.now && floor.lb===run.lb &&
        !run.surface && !run.refusal && run.minZ==null) {
      const {live,graph,excluded}=floor;
      const target=nearbyExit(c,site,pose,live,graph,excluded,reason);
      if (target) {
        run.surface=target;
        phase("surface",reason);
        emit("surface-exit",{lb:run.lb,wcid:target.wcid,reason,metres:target.routeMetres});
        return;
      }
    }
    phase("return",reason);
    recovery.clear(pose,true);
  }

  function redirect(reason,pose,items) {
    if (reason === "gate") {
      // A portal accepted a click without sending us anywhere, or
      // explicitly rejected access. Don't suppress unrelated Hub doors.
      const gates = state.portals ??= {}, wcid = run.gate.wcid;
      const previous = gates[wcid];
      const misses = previous && c.now - previous.at < 10800000 ? previous.misses + 1 : 1;
      run.gateAfter = c.now + Math.min(7200000, (run.refusal ? 1800000 : 600000) * 2 ** (misses-1));
      gates[wcid] = { misses, at:c.now, until:run.gateAfter, reason:run.refusal?.reason || "no-arrival" };
    }
    if (!run.town && run.phase === "hub" && (run.redirects || 0) < 2 && !bot.combat.locked) {
      const alternatives = dungeonChoices(c,pose,items,true).filter(s => s.lb !== run.lb);
      if (alternatives[0]?.score >= .65) {
        const { baseline, redirects = 0 } = run;
        if (c.goal?.dungeon) c.finish("superseded");
        finish(reason);
        return select(alternatives,baseline,.65,redirects + 1);
      }
    }
    leave(reason,pose);
  }

  function select(options,baseline,hurdle,redirects = 0,connection) {
    let best = options[0];
    if (!best || best.score < hurdle) return;
    if (c.routes && !redirects && !connection && !best.trophy && !best.trial) {
      const pose=bot.host.snap?.pose;
      const choices=options.map(p=>({key:"dungeon:"+p.lb,plan:p,
        hub:!p.direct && p.shortcut && p.gate, approach:!p.direct && !p.shortcut && p.gate,
        walkMs:p.direct ? 10000 : p.shortcut ? 85000 : pose && p.gate ? 200*distance(pose,p.gate) : undefined,
        trial:!p.firstTier && p.nearShare>=.5 && p.n>=3,
        excluded:p===best ? undefined : p.score<hurdle ? "hurdle" : p.trophy ? "quest" :
          p.nearShare<Math.min(.5,best.nearShare) ? "lower-fit" :
          !best.firstTier && p.firstTier ? "step-up" : undefined}));
      best=selectRoute(c,"dungeon",pose,choices);
    }
    site = sites.find(s => s.lb === best.lb);
    // Preparing for a visit costs time too. Don't compare to a field
    // rate artificially lowered by the break we just requested.
    const prep = connection || (state.preparation?.until > c.now ? state.preparation : null);
    delete state.preparation;
    const paid=connection?.outdoor?.paid ?? best.paid;
    if (prep) baseline = prep.baseline;
    if (paid) baseline=paid.fieldRate;
    if (best.trial) baseline=best.trial.baseline;
    run = state.open = { lb: site.lb, name: site.name, start: prep?.start ?? c.now, xp: prep?.xp ?? m.lastXp,
      baseline, prepMs: connection ? connection.prepMs : prep ? c.now - prep.start : undefined,
      via:connection?.name,trophy:best.trophy,paid,trial:best.trial,sparse:connection?.outdoor?.sparse,
      viaPassage:connection?.town && connection.outdoor?.dungeon===site.lb ?
        connection.outdoor.passage : undefined,
      gate: best.gate, shortcut: best.shortcut, direct:best.direct, level: c.stats.level, minZ:best.minZ,
      returnFloor:paid?.recovering ? Math.max(best.returnFloor || 0,Math.ceil(.7*c.stats.vitals[1].max)):best.returnFloor,
      stepUp:!!(best.demonstrated || best.firstTier || best.trial || best.stablePeer), shorter:best.shorter, redirects };
    const pack = c.pack();
    emit("dungeon-plan", { ...best, paid, baseline, hurdle, level: c.stats.level, redirects, via:run.via,returnFloor:run.returnFloor,
      hp: c.stats.vitals[1].current, stamina: c.stats.vitals[3].current, targetHp: c.health?.target,
      kits: pack?.kits, kitUses: pack?.kitUses, prepMs:run.prepMs,
      refs: [...site.refs, ...(best.shortcut ? hub.refs : []),
        ...(c.research.trophies?.find(t=>t.wcid===best.trophy)?.refs || [])],
      alternatives: options.slice(1,4).map(p => [p.name,p.score]) });
    phase(best.direct ? "linked" : redirects ? "hub" : best.shortcut ? "prepare" : "approach",
      redirects ? "alternate" : "selected");
    return true;
  }

  function consider(pose, items, live) {
    const supplyOnly=state.after>c.now;
    // A weakly supported peer destination used to take exclusive
    // control for up to ten minutes, even as a proven dungeon came
    // off cooldown. Compare only a faster personal earning route.
    const walk=m.prospects?.open;
    const committed=field?.active && !field.canUpgrade;
    // A single sighting mixed into a low group often costs more in
    // fruitless searching than in walking. A personal portal can skip
    // both, even after the pilot has reached the empty waypoint.
    const thin=walk?.source==="sighting" && walk.samples===1 && !walk.personal &&
      !walk.awardNearby && !walk.recentPeer && !(walk.placed>=2) && !walk.matched && !walk.near &&
      walk.mix?.total>=6 && walk.mix.matches*3<walk.mix.total && c.now-walk.start>=30000;
    // A sparse field claimed a 1.18 km walk two stamina points
    // before a proven dungeon became available. Recheck while the
    // whole trip can still beat the walk to the first encounter.
    const localWalk=walk && !walk.viaTown && !walk.viaHub;
    const sparse=localWalk && walk.sparse===true;
    // Several sightings can describe the same unpaid lead. A recent
    // win against another species alone cost Clean a five-minute search.
    const unpaid=localWalk && walk.source==="sighting" && walk.awardNearby===false &&
      !walk.local && !walk.personal && !(walk.placed>=2);
    const distant=walk?.arrived==null && walk?.remaining>=1000 && (sparse || unpaid || c.now-walk.start>=90000);
    // A recovery group paid four times in a minute, followed by four
    // minutes of circling it. A fresh receipt or a live peer still wins.
    const depleted=walk?.recovering && walk.arrived<=c.now-90000 && walk.left==null;
    const compare=committed && walk?.challenge && !walk.short && !walk.trial && !walk.contract &&
      (depleted || !walk.recovering && !walk.localWins && !walk.corroborated && (thin || distant)) &&
      c.routes?.hunts && !(m.prospects.recent || []).some(p=>p.at>=(depleted?c.now-90000:walk.start) && p.at<=c.now &&
        p.gain>0 && nearLevel(c.stats.level,c.research.creatureLevels?.[p.wcid]));
    if (run || committed && !compare || state.recovery || c.now < check || c.needsGrounds?.(pose) ||
        field && !field.active && c.research.trade && m.shopAfter>c.now && m.shopAfter<=c.now+3000 ||
        supplyOnly && (!field || field.active || !(state.fieldSince<=c.now-120000 &&
          (c.pack()?.kitUses<=4 || c.research.trade && m.meleeBuild && c.pack()?.kitUses>=6))) ||
        !m.quests.earlyExit || !outside(pose) ||
        m.pending || m.assignment || m.recoveringSince != null || m.withdrawing || m.fatigue ||
        m.danger?.until > c.now || m.roaming?.departing || m.research?.pair || bot.combat.locked ||
        supplyBusy(c) ||
        c.now - (m.metrics.exitMs || 0) < 120000) return;
    check = c.now + 15000;
    const { options:eligible, transfer:candidate, ...assessment } = assessSites(c,pose,items,false,false,live,supplyOnly);
    let route=candidate;
    // A single unpaid sighting claimed a 1.6 km walk after the last
    // stamina potion. Compare a verified +65 seller only if no closer
    // peer or proven trip is available. Keep the original walk open
    // until the complete approach, price and remaining time pass.
    if (compare && !route && distant && unpaid && walk.samples===1 && !walk.matched &&
        !walk.recentPeer && !eligible.length && needsElixirStop(c,items) && Array.isArray(live) &&
        !live.some(p=>p.kind==="creature" && nearLevel(c.stats.level,c.research.creatureLevels?.[p.wcid]) &&
          distance(pose,p)<=96))
      route=counterTrip(c,pose,items,live,admission(c),c.pack(),true,true);
    // The physical bind can already be in the destination town. Let
    // the ordinary return order below consider the same counter first.
    if (route?.home && route.plan?.focusSeller &&
        buyerReturn(c,pose,items,live)===route.plan.focusSeller) return;
    if (compare) {
      const plan=route?.plan, paid=plan?.paid;
      // Use the graph's normal 15% margin only for repeated trips
      // returning at least twice as many peers per minute.
      const margin=sparse && paid?.attempts>=2 && paid.tripNear*paid.fieldMs>=2*paid.fieldNear*paid.tripMs ? 1.15 : 1.25;
      if (!plan?.elixir && (!paid || !plan.dungeon || !(plan.target>=.8*c.stats.level) ||
          !(paid.tripRate>=margin*paid.fieldRate)) || !clearForRecall(c,pose,live)) return;
      const approach=route.direct ? 0 : distance(route.home || pose,route.gate);
      // Use the same network estimate as route selection, plus the
      // time for a full ordinary recall when the gate is near home.
      const direct=route.direct && !route.direct.network;
      const transit=(direct ? 10000 : route.home ? 105000 : 85000)+(plan.elixir ? 15000:0);
      if (!depleted && !(thin && direct) && !(distant && (approach+plan.metres)*200+transit<walk.remaining*200)) return;
    }
    const shop=field && !field.active && !route && !assessment.delivery && !eligible[0]?.trophy &&
      (scrollRest(c,pose,items,live,admission(c),c.pack()) || refillRest(c,pose,items,live,admission(c),c.pack()));
    if (supplyOnly && !route && !shop) return;
    // Allow one ordinary decision before a new hunt. A blocked route
    // cannot hold the next review or interrupt a supply or trophy trip.
    if (field && !field.active && !supplyOnly && !route?.plan?.supplier && !route?.plan?.offers &&
        !route?.plan?.focusSeller && !route?.plan?.trophy && !route?.plan?.broker && !eligible[0]?.trophy && !(lastShop>c.now-120000)) {
      const stop=localPreparation(c,pose,items,live);
      if (stop) {
        lastShop=c.now;
        emit("shop-before-hunt",stop);
        return;
      }
    }
    // An intermediate field trip can finish early for a peer-rich
    // destination, including a feasible break to reach its reserve.
    const options = field?.active || field && assessment.localPeer ?
      eligible.filter(p=>p.nearShare>=.5) : eligible;
    let transfer = field?.active && !route?.plan.trophy && !route?.plan.elixir &&
      !(route?.plan.target>=.8*c.stats.level) ? undefined : route;
    if (field && !compare && transfer?.alternatives && !transfer.plan.trial && !transfer.plan.recovering &&
        transfer.plan.target>=.8*c.stats.level) {
      const choices=[transfer,...transfer.alternatives].map(t=>{
        const p=t.plan, direct=t.direct && !t.direct.network;
        return {key:p.dungeon ? "dungeon:"+p.dungeon : "field:"+p.key,via:p.viaTown,plan:t,
          hub:!direct && t.town?.gate,tailMs:200*p.metres,
          walkMs:200*p.metres+(direct ? 10000:85000),trial:!p.trial && p.samples>=2,
          excluded:t===transfer ? undefined : p.trial || p.recovering || p.target<.8*c.stats.level ?
            "different-risk" : p.score<transfer.plan.score-1 ? "weak-lead" : undefined};
      });
      transfer=selectRoute(c,"town",pose,choices);
    }
    const windowMs = Math.min(c.now - (state.fieldSince ?? m.metrics.exitMs ?? 0),720000);
    const receipts = (m.prospects?.receipts || []).filter(p => c.now - p.at < windowMs);
    const baseline = rate(receipts.reduce((sum,r) => sum + r.gain,0),windowMs);
    const gap = c.now - (m.metrics.lastXpMs ?? 0);
    // Meaningful field progress competes with novelty. A quiet minute,
    // return to an old loop or long gap since a trip lowers the hurdle.
    const age = c.now - (state.after || m.metrics.exitMs || 0);
    const hurdle = .85 + Math.min(.3, baseline / 20000) - Math.min(.5, age / 1800000)
      - (gap > 60000 || m.roaming?.avoidUntil > c.now ? .25 : 0);
    const low = assessment.hold === "stamina" || !!assessment.excluded?.reserve || !!assessment.sparse ||
      field && staminaFraction(c.stats)<.75 && !!payingHunts(c,pose,live) ||
      !!field && staminaFraction(c.stats)<.8 && c.pack()?.kitUses>=5 && !!encounterReview(c)?.low;
    let forecast;
    const rested = () => forecast ??= assessSites(c,pose,items,false,true,live);
    const opportunity = () => {
      const {options,transfer:trip,localPeer,localMetres}=rested();
      if (field && !trip && localPeer) {
        // A nearby peer group can become attainable after a break,
        // just as a distant portal can. Recheck from live data after
        // resting. No field coordinates are saved by this forecast.
        if (field.active || assessment.localPeer || !(localMetres<=1800 && c.pack()?.kitUses>=6 &&
            c.health.pressure<=.35 && !c.health.vitae)) return;
        return {surface:true,target:localPeer,metres:localMetres,score:3-localMetres/1800,
          reserve:Math.ceil(.6*c.stats.vitals[3].max)};
      }
      if (field?.active && !(trip?.plan.target>=.8*c.stats.level))
        return options.find(p=>p.nearShare>=.5);
      if (!field || !trip) return options[0];
      const {target,score,viaTown}=trip.plan;
      const minimum=trip.plan.trial ? .8 : target>c.stats.level || trip.plan.dungeon ? .75 : .65;
      return { lb:trip.lb, name:viaTown || sites.find(s=>s.lb===trip.lb)?.name, score,
        nearShare:trip.plan.dungeon && !trip.plan.trial ? trip.plan.nearShare : undefined,
        reserve:Math.ceil(c.stats.vitals[3].max*minimum), target };
    };
    if (c.now >= review || options[0]?.score >= hurdle) {
      review = c.now + 120000;
      // Would restoring stamina *actually* make a trip possible? Keep
      // the other exclusions visible even while the bar is empty.
      const full = low && !options.length && rested();
      const best = full && opportunity();
      const afterRest = full ? { candidates:full.options.length, excluded:full.excluded,
        best:best?.name, reserve:best?.reserve, score:best?.score, fieldTarget:best?.target, projectedHp:best?.projectedHp,
        shortfall:best && Math.max(0,best.reserve - c.stats.vitals[3].current) } : undefined;
      emit("dungeon-review", { ...assessment, level: c.stats.level, baseline, hurdle,
        candidates: options.length, best: options[0]?.name, score: options[0]?.score, afterRest });
    }
    if (field?.active && (transfer || options[0]?.score>=hurdle)) field.finish("upgrade");
    if (field && transfer) {
      site=transfer.town ? townSite(transfer.town) : sites.find(s=>s.lb===transfer.lb);
      const prep=state.preparation?.until>c.now ? state.preparation : null;
      delete state.preparation;
      run=state.open={lb:site.lb,name:site.name,start:prep?.start ?? c.now,xp:prep?.xp ?? m.lastXp,
        gate:transfer.gate,shortcut:true,town:transfer.town?.gate.wcid,home:transfer.home,direct:transfer.direct,
        outdoor:transfer.plan,level:c.stats.level,baseline:prep?.baseline ?? baseline,
        prepMs:prep ? c.now-prep.start : undefined};
      emit("field-transit-plan",{lb:site.lb,wcid:run.gate.wcid,level:run.level,
        supplier:run.outdoor.supplier,elixir:run.outdoor.elixir,refill:run.outdoor.refill,missedDoors:run.outdoor.missedDoors,
        recoveredHp:run.outdoor.recoveredHp,
        supplyBurden:run.outdoor.supplyBurden,stranded:run.outdoor.stranded,offers:run.outdoor.offers,
        replacement:run.outdoor.replacement,afterDeath:run.outdoor.afterDeath,afterSupply:run.outdoor.afterSupply,
        trophy:run.outdoor.trophy,broker:run.outdoor.broker,focusSeller:run.outdoor.focusSeller,pawn:run.outdoor.pawn,
        scroll:run.outdoor.scroll,component:run.outdoor.component,
        target:run.outdoor.target,creature:run.outdoor.wcid,fieldKey:run.outdoor.key,metres:run.outdoor.metres,
        samples:run.outdoor.samples,survey:run.outdoor.survey,viaTown:run.outdoor.viaTown,exit:run.town,recall:!!run.home,
        spellOnly:run.home?.spellOnly,slot:run.direct?.slot,
        prepMs:run.prepMs,dungeon:run.outdoor.dungeon,destination:run.outdoor.destination,
        recovering:run.outdoor.recovering,trial:run.outdoor.trial,replacedSighting:run.outdoor.replacedSighting,
        sparse:run.outdoor.sparse,paid:run.outdoor.paid,
        refs:run.town ? site.refs : [...site.refs,...hub.refs]});
      phase(run.direct ? "linked" : run.home ? "home" : run.town ? "approach":"prepare","selected");
      return true;
    }
    if (!shop && select(options,baseline,hurdle)) return true;
    const fallback=()=>shop ? select(options,baseline,hurdle) : undefined;
    // A field break ends at 20% but even an easy trip needs at least
    // 40%. Ask which sites would pass *all other checks* after a rest.
    // This is only a reason to recover. Reconsider from scratch before
    // choosing a destination, including any changed inventory or risks.
    const rule = c.research.vitals?.rest, hp = c.stats.vitals[1], st = c.stats.vitals[3];
    if (!rule || state.prepareAfter > c.now || m.fatigueAfter > c.now ||
        hp.current < .85 * hp.max || !(c.health?.pressure <= .55) ||
        !low && !shop) return fallback();
    const chance = shop || opportunity();
    if (!chance || !shop && chance.score < hurdle + .05 || !(chance.reserve > st?.current)) return fallback();
    const target = Math.min(st.max,chance.reserve + Math.ceil(st.max * .03));
    const {budget,measured}=recoveryBudget(c,chance.reserve,!!shop);
    if (!(target - st.current <= budget) || m.cooldown["recover::stamina"] > c.now + 10000 &&
        !(m.lastBreak?.at >= c.now - 30000)) return fallback();
    if (field?.active) field.finish("upgrade");
    state.prepareAfter = c.now + 720000;
    state.preparation = { start:c.now, xp:m.lastXp, baseline, until:c.now + 170000, surface:chance.surface };
    m.fatigue = { start:c.now, before:st.current, target, dungeon:chance.lb, surface:chance.surface };
    if (!shop && !chance.trial && chance.nearShare>=.8) m.fatigue.prepDoses=0;
    emit(shop ? "shop-rest" : chance.surface ? "journey-prepare" : chance.target ? "field-transit-rest":"dungeon-rest",
      { lb:chance.lb, name:chance.name, metres:chance.metres, scroll:chance.scroll, elixir:chance.elixir,
      fieldTarget:chance.target, stamina:st.current, target, minimum:chance.reserve,
      max:st.max, budget, measured, score:chance.score, hurdle, projectedHp:chance.projectedHp,
      refs:chance.projectedHp ? [...rule.refs,...c.research.vitals.healthRest.refs] : rule.refs });
    check = 0;
    return true;
  }

  function pressureAt(graph,live,excluded) {
    const hp = c.stats.vitals[1];
    // A recent injury can leave too little margin for the recall cast.
    // Ward walked into four peers at 104/121 and met five before the
    // next choice. Screen the approach while there is still a way out.
    const exposed = site.peak>=.8*c.stats.level && c.health?.pressure>.25;
    const limited = run.stepUp || !(c.pack()?.kitUses >= 3) || hp.current < (exposed ? .9:.8)*hp.max ||
      staminaFraction(c.stats) < (site.peak>=c.stats.level*.9 ? .55:.35) || state.sites[run.lb]?.closeCall ||
      !!run.returnFloor && hp.current < run.returnFloor + .12 * hp.max;
    return roomPressure(graph,live,site,c.stats.level,excluded,limited,run.cells,c.research.landscape?.doorRange,
      run.trial ? run.trial.hold ? 4 : 2 : undefined);
  }

  // An arrival in a crowded cell can leave the very first lock active
  // long after the route has ordered a return. Ask the combat owner to
  // release only that live melee lock. It protects predicted kills and
  // enemies already below the finishing threshold.
  function releaseGroup(pose,live) {
    const {combat,host,loot}=bot, id=combat.locked;
    const urgent=run.trial && ["crowded","reserve","withdrawal","stamina","dry","sampled"].includes(run.reason);
    if (!id || !urgent && (run.reason!=="crowded" || !(run.maxCrowd>=4)) || run.attempts || run.released ||
        run.entry==null || !(c.now-run.exit>=500) || pose.objCellId>>>16!==run.lb ||
        bot.kernel?.action!=="Combat" || !host.RecallToLifestone || m.cooldown.recall>c.now ||
        c.goal || m.pending || c.killPending || loot?.pendingItem || loot?.reservePickup ||
        host.snap?.busy || host.snap?.castBusy || host.itemActionToken || supplyBusy(c)) return;
    const target=live?.find(p=>p.kind==="creature" && p.guid===id && p.objCellId>>>16===run.lb &&
      Math.abs(p.z-pose.z)<=3 && distance(pose,p)<=15);
    if (target && combat.yieldForRetreat?.(id)) {
      run.released=true;
      emit("dungeon-release",{lb:run.lb,state:"Combat",wcid:target.wcid,crowd:run.maxCrowd,
        elapsedMs:c.now-run.exit,hp:c.stats.vitals[1].current});
    }
  }

  // Measure movement even while the support slot is healing. A busy
  // item slot still blocks the order, but a completed heal shouldn't
  // cost a second 1.5 s of immobility. Never persist across sessions.
  function sameStop(pose) {
    return stopped?.run===run && stopped.pose.objCellId===pose.objCellId &&
      c.now>=stopped.last && c.now-stopped.last<=1000 && distance(stopped.pose,pose)<=.3;
  }
  function returnReady(pose) {
    return !!(run?.phase==="return" && pose?.objCellId && !bot.combat.locked && !c.goal &&
      !m.pending && !supplyBusy(c) && sameStop(pose) && c.now-stopped.at>=1500);
  }

  function observe(pose, items, live, graph, excluded) {
    if (state.recovery && pose?.objCellId) {
      const hp = c.stats.vitals[1];
      if (m.recoveringSince != null) settle("death");
      else if (!outside(pose)) settle("interrupted");
      else if (hp?.max > 0 && hp.current >= hp.max * .35) settle("recovered");
      else if (m.lastXp > state.recovery.xp) settle("xp");
    }
    if (m.recoveringSince != null || !pose?.objCellId) { stopped=undefined; return; }
    const block = pose.objCellId >>> 16;
    const indoor = isEnvCellId(pose.objCellId);
    if (!run) {
      // An unsuccessful recall used to end the trial and immediately
      // restart hunting at zero stamina. After the item/recall cooldown,
      // allow one further attempt in that same dungeon. Never turn it
      // into a second visit or credit kills after the retreat decision.
      const prior = state.sites[block];
      if (!indoor || m.pending || prior?.reason !== "recall-failed" || prior.escapeAttempts ||
          !(prior.until > c.now && c.now - state.fieldSince >= (prior.escape ? 90000 : 15000)) ||
          !bot.host.RecallToLifestone || m.assignment || !m.quests.earlyExit) return;
      // A combat lock may have consumed the first window without a
      // single order. Permit just one more window in that case.
      if (prior.escape === 2) return;
      site = sites.find(s => s.lb === block);
      if (!site) return;
      prior.escape = prior.escape ? 2 : 1;
      run = state.open = { lb:block, name:site.name, start:c.now, escape:true, reason:"escaped" };
      phase("return","retry");
    }
    if (!site) return finish("atlas-changed");
    const hp = c.stats.vitals[1], stamina = c.stats.vitals[3];
    const duration = c.now - run.at;
    const landed = run.signal && run.signal >>> 16 === block && isEnvCellId(run.signal) === indoor;
    // A recall may take many hits to complete. Keep sampling through
    // outstanding transactions and include the first landing sample.
    function trackVitals() {
      if (hp.max > 0) {
        run.minHp = Math.min(run.minHp ?? Infinity,hp.current);
        run.lowFraction = Math.min(run.lowFraction ?? 1,hp.current/hp.max);
        if (run.exit != null) run.returnLow = Math.min(run.returnLow ?? Infinity,hp.current);
      }
      if (stamina?.max > 0) run.minStamina = Math.min(run.minStamina ?? Infinity,stamina.current);
    }
    if (run.entry != null) trackVitals();
    if (run.phase!=="return" || m.pending || c.goal || bot.combat.locked || !indoor ||
        bot.router?.state==="WALK" || bot.router?.state==="PORTAL") stopped=undefined;
    else if (sameStop(pose)) stopped.last=c.now;
    else stopped={run,pose:{...pose},at:c.now,last:c.now};
    if (m.pending) return;
    // Collision can publish a new position one observation before
    // TELEPORT_ARRIVED. Hold the old walk briefly for that event only
    // at its expected destination. Neither signal suffices by itself.
    if (run.phase==="approach" || run.phase==="hub") {
      const expected=indoor ?
        block===(run.town ? network.lb : run.lb) && !(run.town && run.phase==="hub") :
        run.phase==="hub" && nearEntrance(pose,site.entrances);
      if (!run.signal && expected) {
        poseAt ??= c.now;
        if (c.now-poseAt<3000) return;
      } else poseAt=undefined;
      if (run.signal && !landed && !expected && c.now-arrivalAt<3000) return;
    }
    if (run.phase==="linked") {
      if (!run.castAt) {
        if (duration<=12000 && clearForRecall(c,pose,live) && portalRecall(c,pose,run.gate,live)) return;
        return finish("recall-cancelled");
      }
      if (!landed || !sameLanding(pose,run.direct.landing) ||
          state.confirmedLink!==run.castAt) {
        m.cooldown[run.direct.key]=c.now+600000;
        return leave("link-unconfirmed",pose);
      }
      if (!run.direct.network) run.passage=m.portalHunts?.[run.gate.wcid];
    }
    if (run.phase==="home") {
      if (run.homeSent && landed && outside(pose) &&
          (m.magicReturnAt>=run.homeSent || !run.home.spellOnly && m.returnPoint?.at>=run.homeSent) &&
          distance(pose,run.home)<=24 && distance(pose,run.gate)<=204 &&
          hp.current>=(run.outdoor.supplier ? .78:.9)*hp.max &&
          staminaFraction(c.stats)>=(run.outdoor.supplier ? .45:.65) &&
          c.pack()?.kitUses>=(run.outdoor.reserveUses ?? 6))
        return phase("approach","home");
      if (run.homeSent || duration>10000 || !clearForRecall(c,pose,live))
        return finish("home-unconfirmed");
      return;
    }
    if (!run.town && run.phase === "approach" && outside(pose) && populationFit(site,c.stats.level).outgrown)
      return leave("outgrown",pose);
    if (run.phase==="surface") {
      const target=run.surface;
      if (!indoor || block!==run.lb) {
        run.surfaceArrival=exitArrival(pose,run.signal,target?.surface);
        run.returned=run.surfaceArrival;
        if (c.goal?.surface) c.finish(run.returned ? "success":"unexpected");
        return finish(run.returned ? run.reason:"unexpected-landing");
      }
      const viable=duration<10000 && !run.failures && !run.refusal && target &&
        nearbyExit(c,site,pose,live,graph,excluded,run.reason);
      if (viable && viable.guid===target.guid) return;
      if (c.goal?.surface) c.finish("superseded");
      phase("return","exit-unavailable");
      recovery.clear(pose,true);
      return;
    }
    if (run.phase === "return") {
      if (!indoor) {
        run.returned = !!landed && !!run.attempts;
        return finish(run.reason);
      }
      if (run.shelterAt!=null && !run.sheltered && block===hub?.lb && landed) {
        run.sheltered=true;
        emit("dungeon-shelter",{lb:run.lb,hp:hp.current,elapsedMs:c.now-run.shelterAt});
      }
      if (duration > 60000 || (run.escape && run.attempts)) return finish("recall-failed");
      if (duration >= 10000 && c.now - (run.waitAt ?? run.at) >= 10000) {
        run.waitAt = c.now;
        const host = bot.host;
        emit("dungeon-wait", { lb:run.lb, elapsedMs:duration, attempts:run.attempts || 0,
          combat:!!bot.combat.locked, supply:supplyBusy(c), busy:!!(host.snap?.busy || host.snap?.castBusy),
          action:bot.kernel?.action, mode:host.snap?.combatMode, goal:c.goal?.kind, item:!!host.itemActionToken,
          stoppedMs:stopped ? c.now-stopped.at : 0, released:run.released,
          cooldown:Math.max(0,(run.recallAfter || 0) - c.now,(m.cooldown.recall || 0) - c.now) });
      }
      releaseGroup(pose,live);
      recovery.clear(pose,true);
      return;
    }
    if (run.town && (run.phase==="approach" || run.phase==="linked" && run.direct.network) &&
        indoor && block===network.lb && landed) {
      if (run.phase==="approach") passage(c,run.gate,probe,pose);
      if (c.goal?.dungeon) c.finish("success");
      phase("hub","arrival");
      run.gate=site.shortcut;
    } else if (indoor && block === site.lb && run.phase !== "inside" && landed) {
      if (run.outdoor) return leave("unexpected-landing",pose);
      run.passage ??= passage(c,run.gate,probe,pose);
      if (c.goal?.dungeon) c.finish("success");
      run.entry = c.now;
      run.build = { level:c.stats.level, hp:hp.max, stamina:stamina?.max };
      run.entryXp = m.lastXp;
      run.entryKills = m.metrics.kills;
      run.entryStamina = stamina?.current;
      const pack = c.pack();
      run.entryKits = pack?.kits;
      run.entryUses = pack?.kitUses;
      trackVitals();
      run.cells = {};
      phase("inside","arrival");
      if (run.minZ!=null && pose.objCellId!==site.upper?.entry) return leave("unexpected-landing",pose);
    } else if (!run.town && indoor && block === hub?.lb && run.phase !== "hub" && run.shortcut && landed) {
      if (run.phase==="transit" && run.gemGuid) run.hubAt=c.now;
      phase("hub","arrival");
    } else if (["hub","transit","linked"].includes(run.phase) &&
        nearEntrance(pose,site.entrances) && landed) {
      if (run.phase==="hub") run.passage=passage(c,run.gate,probe,pose);
      if (run.outdoor && !run.outdoor.supplier && !run.outdoor.trophy && !run.outdoor.broker && !run.outdoor.focusSeller && !run.outdoor.pawn)
        run.outdoor.passage=run.passage;
      if (c.goal?.dungeon) c.finish("success");
      if (!run.town && outside(pose) && run.shortcut && run.gate.wcid===site.shortcut?.wcid)
        (state.landings ??= {})[site.lb]={wcid:run.gate.wcid,cell:pose.objCellId,at:c.now};
      if (run.outdoor?.trophy) {
        const town=network.towns.find(t=>t.gate.wcid===run.town), held=delivery(c,items);
        const valid=held && held.wcid===run.outdoor.trophy && hp.current>=.72*hp.max &&
          clearDelivery(c,held,pose,town,live);
        if (!valid && held) m.trophies[held.wcid].after=c.now+600000;
        return finish(valid ? "arrived" : "reassess");
      }
      if (run.outdoor?.broker) {
        const town=network.towns.find(t=>t.gate.wcid===run.town);
        const office=c.research.broker?.towns.find(t=>t.gate===run.town);
        const valid=office && dueBonus(c)?.next===run.outdoor.broker && hp.current>=.8*hp.max &&
          clearDelivery(c,office,pose,town,live);
        if (!valid && m.broker) m.broker.after=c.now+600000;
        return finish(valid ? "arrived" : "reassess");
      }
      if (run.outdoor?.pawn) {
        const buyer=pawnBuyers(c,items).find(p=>p.key===run.outdoor.pawn);
        if (!buyer || !outside(pose) || !(distance(pose,buyer.p)<=360) ||
            !clearForRecall(c,pose,live) || hp.current<.8*hp.max ||
            staminaFraction(c.stats)<.5 || c.pack()?.burdenPercent>100) return finish("reassess");
        m.saleVisit={key:buyer.key,stall:buyer.p,offers:buyer.offers,arrivedAt:c.now,until:c.now+300000};
        m.shopAfter=c.now;
        return finish("arrived");
      }
      if (run.outdoor?.focusSeller) {
        // Sanamar can have a weak creature on the landing pad. Save
        // the destination through combat. townCounters checks the
        // live threat scan again before allowing a walk or purchase.
        return finish(hp.current>=.75*hp.max && focusArrival(c,items,run.outdoor.focusSeller,pose)
          ? "arrived" : "reassess");
      }
      if (run.outdoor?.elixir) {
        const {supplier:key,elixir,price}=run.outdoor;
        const quote=m.staminaStock?.[key];
        if (!outside(pose) || hp.current<.8*hp.max || staminaFraction(c.stats)<.2 ||
            !needsElixirStop(c,items) || c.pack()?.burdenPercent>95 || m.cooldown[key]>c.now ||
            m.markets[key]?.blocked!==0 || !(quote?.at<=c.now && c.now-quote.at<21600000 &&
              quote.prices[elixir]===price && c.pack()?.pyreals>=4*price+500))
          return finish("reassess");
        // townCounters rechecks the actual pack, distance and threats
        // after the transfer releases control. Only the live quote buys.
        m.saleVisit={key,elixir,town:run.town,arrivedAt:c.now,until:c.now+300000};
        m.shopAfter=c.now;
        return finish("arrived");
      }
      if (run.outdoor?.supplier) {
        const town=network.towns.find(t=>t.gate.wcid===run.town);
        const stall=town?.shops?.find(p=>p.supplierKey===run.outdoor.supplier);
        const pack=c.pack();
        const refill=run.outdoor.refill;
        const selling=run.outdoor.offers>=2;
        const verify=selling || refill!=null || run.outdoor.missedDoors;
        // Spending the last charge en route makes the same stall more
        // urgent. Any newly acquired stock requires a fresh decision.
        const needsKit=pack?.kits===0 && pack.kitUses===0 || refill>0 && pack?.kits===1 &&
          Number.isInteger(pack.kitUses) && pack.kitUses>0 && pack.kitUses<=refill;
        const sale=selling && pack?.kitUses>=6 && pack.burdenPercent>100 &&
          paidOffers(m,run.outdoor.supplier,tradeRoom(c.bot.host,items,m,c.research.trade))>0;
        const valid=verify && (selling ? sale:needsKit) &&
          pack.free>=2 && pack.burdenPercent<150 &&
          stall && paidStall(c,run.outdoor.supplier,pose)===stall &&
          m.markets[run.outdoor.supplier].kitPaid<=pack.pyreals-50;
        if (!stall || !outside(pose) || distance(pose,stall)>480 || (verify ? !valid : pack?.kitUses!==0) ||
            pack.mainFree<2 || hp.current<.7*hp.max || staminaFraction(c.stats)<.35 ||
            crossesHazard(worldXY(pose.objCellId,pose.x,pose.y),worldXY(stall.objCellId,stall.x,stall.y),
              approachHazards(c,town.grounds,live))) return finish("reassess");
        if (selling) m.saleVisit={key:stall.supplierKey,stall,arrivedAt:c.now,until:c.now+600000};
        else m.resupply={key:stall.supplierKey,stall,refill,arrivedAt:c.now,until:c.now+600000};
        m.shopAfter=c.now;
        return finish("arrived");
      }
      if (run.outdoor?.dungeon) {
        // Validate the same destination from the real landing. The new
        // run needs a fresh arrival signal before it can claim entry.
        const transfer=run;
        const {dungeon,paid}=transfer.outdoor;
        const next=transfer.level===c.stats.level &&
          connectedSite(c,pose,site.grounds,dungeon,live,paid && {[dungeon]:paid});
        finish(next ? "arrived" : "reassess");
        if (next) select([next],transfer.baseline,.65,0,transfer);
        return;
      }
      if (run.outdoor) {
        const plan=run.outdoor;
        const checked=plan.trial && townTrial(c,pose,encounterReview(c),site.grounds);
        const ok=(!plan.trial || checked?.key===plan.key && checked?.wcid===plan.wcid) &&
          field?.landed(plan,pose,run.start,run.xp);
        return finish(ok ? "arrived" : "reassess");
      }
      phase("approach","near-entrance");
      run.gate = land(nearest(pose,site.entrances));
    } else if (landed && run.phase !== "inside" && ![site.lb,hub?.lb].includes(block)) {
      return leave("unexpected-landing",pose);
    }
    if (run.phase === "inside") {
      if (!indoor || block !== run.lb) return leave("left",pose);
      floor={pose,live,graph,excluded,lb:block,at:c.now};
      if (site.exits?.length && !bot.combat.locked && !bot.host.snap?.busy && !bot.host.snap?.castBusy &&
          !bot.loot?.pendingItem && !supplyBusy(c)) {
        const target=live?.find(p=>!examinedExits.has(p.guid) && site.exits.some(g=>exitMatch(p,g)) &&
          distance(pose,p)<36 && Math.abs(pose.z-p.z)<1 && bot.host.TryGetObjectIntProperty?.(p.guid,111)==null);
        if (target) {
          examinedExits.add(target.guid);
          bot.host.RequestId?.(target.guid);
        }
      }
      run.cells[pose.objCellId] = true;
      const ms = c.now - run.entry;
      if (run.minZ!=null) {
        if (site.upper?.minZ!==run.minZ || !Number.isFinite(pose.z) || pose.z<run.minZ-.25 ||
            ms>=3000 && !inSection(graph,pose.objCellId,run.minZ) ||
            live?.some(p=>p.kind==="creature" && p.objCellId>>>16===run.lb &&
              p.wcid!==site.upper.population[0].wcid && Math.abs(p.z-pose.z)<=6 && distance(p,pose)<=36))
          return leave("boundary",pose);
        if (c.health?.vitae || !(c.pack()?.burdenPercent<=100 && c.pack().kitUses>=6) ||
            staminaFraction(c.stats)<.5) return leave("reserve",pose);
      }
      const warning = recovery.risk();
      if (warning) return leave(warning,pose);
      if (run.returnFloor && hp.current <= run.returnFloor) return leave("reserve",pose);
      if (run.trial) {
        const pack=c.pack();
        if (!trialWeapon(run,items) || c.health?.vitae || !(pack?.burdenPercent<=100 && pack.kitUses>=6))
          return leave("reserve",pose);
        if (!(run.buffCheck>c.now)) {
          run.buffCheck=c.now+3000;
          if (!(c.routeStock?.()?.active>=4)) return leave("reserve",pose);
        }
        if (bot.combat.locked) run.firstContact ??= c.now;
        const supplied=run.trial.hold && items.some(i=>i.wcid===2470 && i.stackSize>0);
        if (staminaFraction(c.stats)<(supplied ? .30:.55)) return leave("stamina",pose);
        if (run.firstContact && c.now-run.firstContact>=60000) return leave("dry",pose);
        // Let a stocked specialist finish the current group when a
        // second monster locks immediately. Do not walk to a new room.
        if (run.testWins>=run.trial.quota && (!bot.combat.locked || !run.trial.hold ||
            run.testWins>=Math.max(3,run.trial.quota))) {
          const looting=bot.loot && !bot.combat.locked && c.now-run.lastTest<8000 &&
            bot.combat.underAttack?.()===false && (c.now-run.lastTest<1500 || bot.loot.state!=="SCAN");
          if (!looting) return leave("sampled",pose);
        }
      }
      if (run.collected && !bot.combat.locked) return leave("trophy",pose);
      // A combat lock can postpone the next route choice until after a
      // whole group has reached us. Keep observing the occupied room
      // during the lock. The return order still waits for control.
      if (graph?.has(pose.objCellId) && live && !(run.scanAfter>c.now)) {
        run.scanAfter=c.now+500;
        const pressure=pressureAt(graph,live,excluded);
        const present=pressure.present(pose);
        run.maxPresent=Math.max(run.maxPresent || 0,present);
        run.maxCrowd=Math.max(run.maxCrowd || 0,present);
        if (present>pressure.limit || run.trial && present>=pressure.limit) {
          run.surrounded ??= c.now;
          if (run.trial || present>=pressure.limit+2 || c.now-run.surrounded>=1000 &&
              !(present===4 && finishTrophyFight(c,run,site,pose,live))) {
            emit("dungeon-group",{lb:run.lb,maximum:present,limit:pressure.limit,
              present,cell:pose.objCellId,combat:!!bot.combat.locked,uses:c.pack()?.kitUses});
            run.crowdSource="present";
            return leave("crowded",pose);
          }
        } else delete run.surrounded;
      }
      if (run.stall && (distance(run.stall.pose,pose)>1 || m.metrics.lastXpMs>run.stall.at)) delete run.stall;
      if (run.stall?.n>=2 && c.now-run.stall.at>=12000 && !bot.combat.locked) {
        emit("dungeon-stall",{lb:run.lb,cell:pose.objCellId,failures:run.stall.n,ms:c.now-run.stall.at});
        return leave("stalled",pose);
      }
      // The last kit in the Burrow went on a small heal. The next
      // group took most of a full bar before recall could complete.
      const pack = c.pack();
      if ((pack?.kits === 0 || pack?.kitUses === 0) && (hp.current <= hp.max * .8 || (run.entryKits > 0 && items.length)))
        return leave("supplies",pose);
      recovery.clear(pose,false);
      // Leave enough for the current lock to finish before recall. A
      // controlled stamina stop is evidence about endurance, not a death.
      const kills = indoorCount(run,m);
      if (!bot.combat.locked && !c.health?.vitae && (!run.trophy || kills>=8 || ms>=180000) &&
          weakSample(site,c.stats.level,run.encounters,c.research.creatureLevels))
        return leave("below-level",pose);
      // A step up can pay for itself before the next pack. At the
      // first break in combat, bank a productive sample if the live
      // route search has already rejected a group of four or more.
      // The observed crowd, never a placement count, triggers this.
      if (run.shorter && !bot.combat.locked && run.encounters?.near>=2 &&
          m.lastXp>run.entryXp) return leave("peer-reserve",pose);
      if (run.stepUp && !bot.combat.locked && kills>=3 && run.maxCrowd>=4 &&
          run.encounters?.near>=3 && 2*run.encounters.near>=run.encounters.known &&
          m.lastXp>run.entryXp && !spareGroup(c,run,state.sites[run.lb],pack,ms))
        return leave("peer-reserve",pose);
      const spent = kills >= 2 && run.entryStamina != null && run.minStamina != null
        ? (run.entryStamina - run.minStamina) / kills : state.sites[run.lb]?.staminaPerKill || 0;
      const buffer = state.sites[run.lb]?.closeCall ? .35 : .2;
      const reserve = Math.min(.4,Math.max(buffer,1.5 * spent / (stamina?.max || 1)));
      if (staminaFraction(c.stats) <= reserve) return leave("stamina",pose);
      if (c.now - Math.max(run.entry,m.metrics.lastXpMs || 0) > 90000) return leave("dry",pose);
      if (ms >= 720000 || (ms >= 300000 && rate(m.lastXp-run.entryXp,c.now-run.start) <= run.baseline))
        return leave("measured",pose);
      return;
    }
    if (m.withdrawing || m.fatigue || hp.current < .55 * hp.max || staminaFraction(c.stats) < .15)
      return leave("withdrawal",pose);
    if (run.via && (hp.current<.9*hp.max || staminaFraction(c.stats)<.55 ||
        c.pack()?.kitUses<6 || (c.health?.vitae ? !run.paid?.recovering || !recoveryStock(c) : c.health?.pressure>.4)))
      return leave("withdrawal",pose);
    if (["prepare","transit"].includes(run.phase)) {
      if (duration > 25000) leave("transfer-failed",pose);
      return;
    }
    if (run.trial && (riskyLanding(c,site) || !trialWeapon(run,items) || !(c.routeStock?.()?.active>=4) ||
        c.stats.level!==run.level || hp.current<.95*hp.max || staminaFraction(c.stats)<.75 ||
        !(c.pack()?.burdenPercent<=95 && c.pack().kitUses>=20) || c.health?.vitae))
      return leave("preparation",pose);
    if (run.phase === "hub" ? block !== (run.town ? network.lb : hub.lb) || !indoor : indoor && !atBuilding(pose,run.gate))
      return leave("unexpected-landing",pose);
    const gate = run.gate;
    const dist = distance(pose,gate);
    if (run.minZ!=null && dist<=72 && !upperReady(c,site)) return leave("preparation",pose);
    if (run.refusal && c.goal?.kind === "portal" && c.goal.dungeon === run.lb) c.finish("failure");
    if (run.gateFailed || run.refusal && (run.town || run.phase !== "hub" || run.contact ||
        !["quest-expired","quest-required"].includes(run.refusal.reason)) ||
        run.failures >= 2 && run.missedGate) return redirect("gate",pose,items);
    // An indirect route can initially run away from the gate. Count a
    // new cell as progress only once, and keep a hard limit on transit.
    if (indoor && !(run.transitCells ??= {})[pose.objCellId]) {
      run.transitCells[pose.objCellId] = true;
      run.moved = c.now;
    }
    if (run.remaining == null || dist <= run.remaining - 5) {
      run.remaining = dist;
      run.moved = c.now;
    }
    const noPath = run.noPath?.cell === pose.objCellId && run.noPath.checks >= 3 && c.now - run.noPath.at >= 6000;
    if (noPath) {
      emit("dungeon-no-path", { lb:run.lb, cell:pose.objCellId, key:run.noPath.key, checks:run.noPath.checks,
        elapsedMs:c.now-run.noPath.at });
      if (run.noPath.proactive) {
        // An optional conversation cannot establish that this character
        // lacks permission. Let it try the actual portal once.
        run.contact = { wcid:run.noPath.wcid, outcome:"no-path", reason:"learned" };
        emit("dungeon-contact",{ lb:run.lb, portal:run.noPath.inquiry, ...run.contact });
        delete run.noPath;
        return;
      }
      if (run.noPath.inquiry) return redirect("gate",pose,items);
    }
    if (noPath || run.failures >= 2 || c.now - run.moved > 55000 || c.now - run.at > (indoor ? 180000 : 360000)) {
      if (run.phase === "hub" && run.nearGate) return redirect("blocked",pose,items);
      return leave("blocked",pose);
    }
    const target = live.find(p => p.kind === "portal" && same(p,gate) && distance(gate,p) < 8);
    if (!target || !target.guid) return;
    if (run.phase === "hub" && distance(pose,target) <= 8) {
      run.nearGate = true;
      if (!run.town) delete state.hubMisses;
    }
    if (probe?.guid !== target.guid) {
      if (bot.host.snap?.busy || bot.host.snap?.castBusy) return;
      probe = { guid: target.guid, at: c.now };
      bot.host.RequestId?.(target.guid);
    }
    if (probe.checked) return;
    const min = bot.host.TryGetObjectIntProperty?.(target.guid,86);
    const max = bot.host.TryGetObjectIntProperty?.(target.guid,87);
    const mask = bot.host.TryGetObjectIntProperty?.(target.guid,111);
    if (min == null && max == null && mask == null && c.now - probe.at < 3000) return;
    probe.checked = true;
    Object.assign(probe,{wcid:gate.wcid,name:gate.name,min,max,mask});
    emit("dungeon-gate", { lb: site.lb, wcid: gate.wcid, name: gate.name, min, max, mask, level: c.stats.level });
    if (min > 0 || max > 0) state.bounds[gate.wcid] = { min: min > 0 ? min : 1, max: max > 0 ? max : 275 };
    if (!allowed(state.bounds[gate.wcid],c.stats.level)) return redirect("level-limit",pose,items);
  }

  function options(pose, live, choices, graph, excluded) {
    if (!run) return choices;
    if (poseAt!=null && c.now-poseAt<3000) return [];
    if (run.phase==="surface") return run.surface ? [run.surface]:[];
    if (run.phase === "inside") {
      if (run.trial && (!graph?.has(pose.objCellId) || run.testWins>=run.trial.quota)) return [];
      const pressure = pressureAt(graph,live,excluded);
      const goals = roomGoals(graph,pose,trophyChoices(c,pose,choices,graph),run,m,excluded,pressure);
      run.maxAhead=Math.max(run.maxAhead || 0,pressure.maximum);
      if (pressure.pursuit) run.maxPursuit=Math.max(run.maxPursuit || 0,pressure.pursuit);
      run.maxCrowd = Math.max(run.maxCrowd || 0,pressure.maximum);
      if (pressure.blocked && !(run.crowdAfter > c.now)) {
        run.crowdAfter = c.now + 15000;
        emit("dungeon-group",{ lb:run.lb, maximum:pressure.maximum, limit:pressure.limit,
          blocked:pressure.blocked, slope:pressure.guarded, pursuit:pressure.pursuit,
          alternatives:goals.length, uses:c.pack()?.kitUses });
      }
      if (pressure.blocked && !goals.length) {
        run.crowded ??= c.now;
        if (c.now - run.crowded >= 2000) {
          run.crowdSource="route";
          leave("crowded",pose);
        }
      } else delete run.crowded;
      return goals;
    }
    if (run.phase !== "hub" && run.phase !== "approach") return [];
    const gate = run.gate;
    const target = live.find(p => p.kind === "portal" && same(p,gate) && distance(gate,p) < 8);
    const metres = distance(pose,gate);
    if (run.phase === "approach" && outside(pose) && metres > 72) {
      const scouts = choices.filter(g => g.kind === "scout" && outside(g) && !g.investigation && !g.quest);
      return scouts.sort((a,b) => distance(a,gate)-distance(b,gate)).map(g => ({ ...g, dungeon: run.lb }));
    }
    const key = "portal:" + gate.wcid + ":" + run.phase;
    // A point-blank UseDone with no arrival gives no useful heading
    // for a second click. Test one nearby, evidenced quest contact.
    // Conversation is not evidence that access has been granted.
    if (run.phase === "hub" && !run.contact && !run.town) {
      const required = run.refusal || run.missedGate && metres < .75;
      const learned = state.portals?.[gate.wcid]?.reason === "quest-required" ||
        c.research.evidence?.some(e => e.predicate === "questGate" && e.value === true && same(e,gate));
      if (required || learned) {
        const contact = gateContact(hub,gate,graph,live,excluded);
        const talk = contact && "inquiry:" + contact.wcid;
        if (contact && !(m.cooldown[talk] > c.now))
          return [{ ...contact, kind:"talk", key:talk, inquiry:gate.wcid, proactive:!required,
            dungeon:run.lb, hub:hub.lb, score:0, distance:distance(pose,contact), refs:hub.contactRefs }];
        if (required) {
          run.gateFailed = true;
          return [];
        }
      }
    }
    if (m.cooldown[key] > c.now || (metres < 8 && target && !probe?.checked)) return [];
    const retry = run.missedGate;
    let approach;
    if (run.phase === "hub" && retry?.guid && retry.guid === target?.guid &&
        retry.pose.objCellId === pose.objCellId && distance(pose,retry.pose) < .7) {
      approach = portalApproach(graph,pose,target,live);
      if (!approach) {
        run.gateFailed = true;
        return [];
      }
    }
    return [{ ...(target || gate), kind: "portal", dungeon: run.lb, key, score: 0, distance: metres,
      portalApproach:approach, enter:gate.building,
      hub: run.phase === "hub" ? (run.town ? network.lb : hub.lb) : undefined,
      occupied: run.phase === "hub" && run.town ? network.occupied : undefined,
      destination: run.lb, entrances: run.phase === "hub" ? site.entrances : undefined, refs: site.refs }];
  }

  function order(pose, items, ready, live) {
    if (!run) return;
    if (supplyBusy(c)) return;
    if (run.phase==="linked" && !run.castAt && clearForRecall(c,pose,live))
      return portalRecall(c,pose,run.gate,live);
    if (run.phase==="home" && !run.homeSent && !(m.recallAfter>c.now) && outside(pose) &&
        bot.host.RecallToLifestone && clearForRecall(c,pose,live))
      return {kind:"recall",key:"recall",from:pose,network:run.town,...(run.home?.spellOnly && {spellOnly:true})};
    if (run.phase === "prepare") {
      if (run.trial && (riskyLanding(c,site) || !trialWeapon(run,items) || !(c.routeStock?.()?.active>=4) ||
          c.stats.vitals[1].current<run.returnFloor || c.health?.vitae))
        return finish("preparation");
      const gem = gemIn(items,hub);
      if (!gem || c.stats.level < hub.min || !outside(pose)) return finish("no-transfer");
      return { kind: "travel", key: "hub-gem", guid: gem.guid, wcid: gem.wcid, from: pose, expected: hub.lb };
    }
    if (run.phase === "return" && bot.host.RecallToLifestone && !(run.recallAfter > c.now) &&
        !(run.escape && run.attempts)) {
      const back={kind:"recall",key:"recall",from:pose,returnTrip:run.lb};
      // Four Tusker Liberators killed a full-health hunter during
      // the 15 s animation. Without a usable spell, make one short
      // crossing with the very gem that got us here. Its shared
      // cooldown is 30 s. Still require the ordinary trip home.
      if (run.reason==="crowded" && run.entry!=null && !run.attempts && run.shelterAt==null &&
          run.hubAt>=run.start && c.now-run.hubAt>=31000 && hub?.lb===0x8a02 &&
          hub.gem?.wcid===49563 && c.stats.level>=hub.min && bot.host.UseObject &&
          pose?.objCellId>>>16===run.lb && isEnvCellId(pose.objCellId) &&
          !(m.cooldown["hub-gem"]>c.now) && !linkedRecall(c,pose,back,live)) {
        const gem=gemIn(items,hub);
        if (gem && gem.guid===run.gemGuid)
          return {kind:"travel",key:"hub-gem",guid:gem.guid,wcid:gem.wcid,from:pose,
            expected:hub.lb,returnTrip:run.lb};
      }
      return back;
    }
  }
  function sent(p) {
    if (p.kind==="portal-recall") { run.castAt=c.now; return; }
    if (p.kind === "travel") {
      if (p.returnTrip) { run.shelterAt=c.now; return; }
      run.gemGuid=p.guid;
      phase("transit","gem");
    }
    if (p.kind==="recall" && run.phase==="home") { run.homeSent=c.now; return; }
    if (p.kind === "recall") {
      run.attempts = (run.attempts || 0) + 1;
      if (run.escape) state.sites[run.lb].escapeAttempts = run.attempts;
      run.recallAfter = c.now + 30000;
    }
  }
  // In Sanamar the walk to a gate 70 m away had to go around an
  // entire wall. Keep one best path length across all replans. A new
  // route or repeated motion between corners cannot buy more time.
  function streetProgress(g,pose,legs) {
    if (run?.phase!=="approach" || g.kind!=="portal" || g.dungeon!==run.lb ||
        !same(g,run.gate) || !outside(pose) || !outside(run.gate) || run.signal ||
        !legs.length || (!run.street && legs.length<2)) return;
    let p=pose, metres=0;
    for (const leg of legs) {
      if (leg.portal || leg.doorway || (leg.lb&65535)<1 || (leg.lb&65535)>64) return;
      const next={objCellId:leg.lb,x:leg.x,y:leg.y,z:leg.z};
      metres+=distance(p,next);
      p=next;
    }
    if (!(metres>0 && metres<=720 && distance(p,run.gate)<=8)) return;
    const prev=run.street;
    if (prev && !(metres<=prev.metres-5 && distance(prev.pose,pose)>=5)) return;
    run.street={metres,pose:{...pose}};
    if (!prev) return;
    if (c.now-run.moved>=30000)
      emit("portal-approach",{lb:run.lb,wcid:run.gate.wcid,metres,direct:distance(pose,run.gate)});
    run.moved=c.now;
  }
  return { consider, observe, options, order, sent, finish, returnReady, streetProgress,
    // Ask whether HP alone prevents a visit to a known seller. Use
    // the current stamina, purse, cooldowns, admission and scan. Only
    // a new assessment after a real rest can start the journey.
    refillAfterRest(pose,items,live) {
      if (!field || run || field.active || state.recovery || state.after>c.now ||
          m.burdenHold || m.roaming?.departing || m.research?.pair ||
          c.needsGrounds?.(pose) || !outside(pose) || !items.length ||
          !m.quests.earlyExit || m.level>c.stats.level || delivery(c,items) || supplyBusy(c)) return;
      const pack=c.pack(), {stats}=c, hp=stats.vitals[1];
      if (pack?.kits!==0 || pack.kitUses!==0 || !(hp.current<.81*hp.max)) return;
      const vitals={...stats.vitals,1:{...hp,current:Math.ceil(.81*hp.max)}};
      const rested={...c,stats:{...stats,vitals}};
      return provenRefill(rested,pose,live,admission(c),pack,false)?.plan.supplier;
    },
    path(g,pose,found) {
      if (!run || run.lb !== g.dungeon || (run.phase !== "hub" && run.phase !== "approach")) return;
      // Called only after the occupied cell's graph has loaded. Allow
      // a door update or a corrected pose to give us a usable path.
      if (found) { delete run.noPath; return; }
      const cell = pose.objCellId;
      if (run.noPath?.cell !== cell || g.key !== run.noPath.key)
        run.noPath = { cell, key:g.key, at:c.now, inquiry:g.inquiry, proactive:g.proactive, wcid:g.wcid, checks:0 };
      run.noPath.checks++;
    },
    denial(code) {
      const answer = portalRefusal(code,run,m.pending,c.goal,bot.host.snap?.pose,c.now);
      if (!answer) return;
      run.refusal = answer;
      if (m.pending) m.pending.refused = true;
      emit("dungeon-refusal",{ lb:run.lb, ...answer });
    },
    admitted(live) {
      if (run?.phase==="surface") return !!run.surface && live.some(p=>p.guid===run.surface.guid &&
        exitMatch(p,run.surface) && exitAllowed(bot.host,p,c.stats.level));
      return !!run && probe?.checked && allowed(state.bounds[run.gate.wcid],c.stats.level) &&
        live.some(p => p.kind === "portal" && p.guid === probe.guid && same(p,run.gate));
    },
    arrival(cell) {
      if (run && cell) {
        run.signal=cell;
        arrivalAt=c.now;
      }
    },
    // A collision can end the router's walk in the middle of a tick.
    // Let the next observation compare the actual landing and signal
    // before treating the parked router as evidence of a blocked path.
    awaitingLanding(g) {
      const at=run?.signal ? arrivalAt : poseAt;
      return !!(run && g.kind==="portal" && g.dungeon===run.lb &&
        at>=run.at && c.now>=at && c.now-at<3000);
    },
    outcome(g, reason, pose) {
      if (run?.phase==="inside" && g.dungeon===run.lb && pose && ["blocked","timeout"].includes(reason)) {
        if (!run.stall || distance(run.stall.pose,pose)>1)
          run.stall={pose:{...pose},at:c.now,n:0};
        run.stall.n++;
      }
      if (run && g.dungeon === run.lb && g.kind === "portal") {
        // Failed trips already affect admission, site score and delay.
        // Don't count them again as consecutive failed steps on this trip.
        const previous = m.places[g.key];
        if (previous?.at < run.start && !(m.cooldown[g.key] > c.now)) previous.streak = 0;
      }
      if (run?.phase === "hub" && g.dungeon === run.lb && g.inquiry === run.gate.wcid) {
        run.contact = { wcid:g.wcid, outcome:reason, reason:g.proactive ? "learned" : run.refusal?.reason || "no-arrival" };
        emit("dungeon-contact",{ lb:run.lb, portal:g.inquiry, ...run.contact });
        if (reason === "success") {
          delete run.refusal;
          delete run.missedGate;
          probe = undefined;
          run.moved = c.now;
        } else if (!g.proactive) run.gateFailed = true;
        return;
      }
      if (run?.phase === "hub" && g.dungeon === run.lb && g.kind === "portal" &&
          reason === "failure" && bot.host.snap?.pose && g.guid) {
        run.missedGate = { guid:g.guid, pose:{...bot.host.snap.pose} };
      }
      if (run && g.dungeon && ["blocked","timeout","missing","failure","unreachable"].includes(reason)) run.failures++;
    },
    get active() { return !!run; },
    get visited() { return run?.phase === "inside" || run?.phase==="surface" ? run.cells : undefined; },
    get travelling() { return !!run && run.phase !== "inside"; },
    focus: () => !!run && ["prepare","transit","return","home","linked"].includes(run.phase) };
}
