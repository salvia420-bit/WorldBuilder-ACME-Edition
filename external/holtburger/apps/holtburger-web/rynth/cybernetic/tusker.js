// ACC creatures-tusker, table 0. Keep human worshippers, launchers,
// high-level namesakes and other mixed populations out of melee trials.
// PositionType.Destination and MinLevel below are from the placed ACE
// portal templates. Arrival and actual awards are checked separately.
const stages=[
  [30,5000,"Tusker Crimsonback",[1627,22585]],
  [30,5000,"Goldenback Tusker",[235,22591]],
  [60,17500,"Tusker Redeemer",[22520,22600,22601]],
  [60,17500,"Tusker Liberator",[22519,22595]],
  [80,30000,"Tusker Slave",[1628,22604,22605]],
  [80,30000,"Tusker Guard",[1629,22592,22593]],
];
const gates=new Map([
  [23621,[42175,22654,20]],[23367,[42180,22678,25]],
  [23370,[42182,22692,30]],[23112,[42176,22661,40]]
]);

export function tuskerGuide(page,index,conflicts,sites,listed) {
  const rows=page?.tables?.[0]?.rows;
  if (!rows) return;
  const verified=new Map();
  for (const [level,xp,name,ids] of stages) {
    if (!rows.some(r=>r[0]?.split(" / ").includes(name) && r[1]===String(level) &&
        r[2]===xp.toLocaleString("en-US") && r[4]==="Bludgeon / Best: Fire, Pierce")) continue;
    for (const id of ids) {
      const f=index.get(id);
      if (conflicts.has(id) || f?.kind!=="creature" || f.family!=="tusker" || f.behavior!=="Melee" ||
          f.name!==name || f.level!==level || listed[id]!=null && listed[id]!==xp) continue;
      listed[id]=xp;
      verified.set(id,{level,xp});
    }
  }
  for (const s of sites) {
    const gate=gates.get(s.lb);
    if (gate) {
      if (s.shortcut?.wcid!==gate[0] || s.entrances.length!==1 || s.entrances[0].wcid!==gate[1]) continue;
      s.min=Math.max(s.min,gate[2]);
    }
    if (s.alternatePeak || !s.population.length || s.population.some(p=>
        p.level!==s.peak || verified.get(p.wcid)?.level!==s.peak)) continue;
    s.tusker={xp:listed[s.population[0].wcid],trial:!!gate};
  }
}

// Start with one melee encounter. Harder kills keep their real levels.
// Distinct, measured wins at 60 can justify trying 80 later.
export function tuskerTrial(c,site,live) {
  if (!site.tusker?.trial || !site.exits?.length || !Array.isArray(live)) return;
  const {stats,memory:m,now,health,bot}=c, hp=stats.vitals[1],st=stats.vitals[3];
  const history=m.dungeons, last=history?.sites?.[site.lb], pack=c.pack();
  // The first Habitat trip broke a full-health lock on seeing three
  // Liberators. A clean return without a fight permits one further
  // observation after the cooldown. Charge both trips.
  const retry=site.peak===60 && last?.entries===1 && last.reason==="crowded" &&
    last.test?.wins===0 && last.spentUses===0 && last.recallLoss<=.25*hp.max;
  if (!(stats.level>=30 && stats.level<site.peak && site.peak<=80 && hp.max>=145 &&
      hp.current>=.97*hp.max && st.current>=.8*st.max && hp.max>=.95*health?.expected &&
      health.pressure<=.3 && health.deficit<=3 && !health.vitae && m.armor?.bare===0 &&
      stats.skills?.[6]?.current>=205 && stats.skills[44]?.current>=220 &&
      pack?.kits>=2 && pack.kitUses>=20 && pack.mainFree>=2 && pack.burdenPercent<=95 &&
      bot.host.RecallToLifestone && bot.combat.underAttack?.()===false && !bot.combat.locked) ||
      m.huntHand || m.assignment || m.prospects?.open || m.magicSwap || m.headChange ||
      m.cooldown["hunt-equip"]>now || m.cooldown.recall>now || history?.testAfter>now ||
      last?.deaths || last?.closeCall || last?.until>now || last?.entries && !last.test?.safe && !retry ||
      m.prospects?.losses?.some(p=>now-p.at<900000)) return;
  const stock=c.routeStock?.(),hand=c.tuskerWeapon?.();
  if (!hand || !(stock?.active>=4 && stock.elixirs>=2 && stock.conversion>=2)) return;
  if (last?.test && (last.test.damageType!==hand.damageType || last.test.hp>hp.max ||
      last.test.stamina>st.max)) return;
  const wins=Object.entries(m.yields || {}).reduce((n,[id,r])=>{
    const level=c.research.creatureLevels?.[id];
    return n+(level>=50 && r.sum>0 ? r.n:0);
  },0);
  if (wins<2) return;
  const previous=Object.values(history.sites).map(t=>t.test).filter(r=>r?.safe && r.tier===60 &&
    r.damageType===hand.damageType && r.hp<=hp.max && r.stamina<=st.max && r.rate>0);
  const advanced=site.peak===80;
  if (advanced && !(previous.some(t=>t.wins>=2 && t.slowestMs<=60000) &&
      stats.skills[6].current>=225 && stats.skills[44].current>=245)) return;
  const ms=Math.min(720000,now-(history.fieldSince ?? m.metrics.exitMs));
  if (!(ms>=120000)) return;
  const field=(m.prospects?.recent || []).reduce((v,r)=>v+(r.at<=now && now-r.at<ms && r.gain>0?r.gain:0),0);
  const baseline=Math.round(60000*field/ms);
  // Budget a minute in combat and two minutes for both travel legs.
  // A wiki award can motivate a first sample. Only confirmed XP can
  // support a repeat. No trophy, drop or milestone is priced in here.
  const missed=retry ? last.test.duration || 180000 : 0;
  const forecast=last?.test?.rate || Math.round(60000*site.tusker.xp/(180000+missed));
  if (!(forecast>baseline)) return;
  const quota=last?.test?.safe ? Math.min(4,last.test.wins+1) : 1;
  const hold=!advanced && stats.skills[6].current>=220 && stats.skills[44].current>=235 &&
    stock.elixirs>=3 && pack.kitUses>=30 && hp.max>=155;
  return {tier:site.peak,xp:site.tusker.xp,residents:site.population.map(p=>p.wcid),hand,
    hold,missed,
    // Habitat's first same-floor placement is 37.9 m from the
    // landing. Abode starts with a pair within the 20 m awareness
    // radius, so prefer Habitat for an untested entry.
    wins,quota,forecast,baseline,score:2.3+Math.min(.8,(forecast-baseline)/15000)+
      (last?.test?.safe ? .05 : site.lb===23367 ? .02:0)};
}

export function trialWeapon(run,items) {
  const hand=run.trial.hand;
  return items.some(i=>i.guid===hand.item && i.wcid===hand.wcid && i.equipMask===0x100000);
}

export function testResult(run,result) {
  const t=run.trial, p=run.build;
  if (!t || !p || !result.entered) return;
  const ms=run.slowestMs, wins=run.testWins || 0, duration=result.duration+(t.missed || 0);
  const rate=Math.round(60000*(run.testXp || 0)/duration);
  const safe=!!(result.reason==="sampled" && result.landingHp>=.75*p.hp && result.minHp>=.7*p.hp &&
    result.minStamina>=.5*p.stamina && result.recallLoss<=.15*p.hp && result.returnMs<=30000 &&
    result.entryUses-result.remainingUses<=2 && wins>=t.quota && ms>0 && ms<=90000 &&
    rate>t.baseline && !result.closeCall);
  return {tier:t.tier,wcid:t.hand.wcid,damageType:t.hand.damageType,hp:p.hp,stamina:p.stamina,
    wins,slowestMs:ms,duration,rate,safe};
}
