// Static joins from the ACC Facility Hub table to ACE world content.
// drop = weenie_properties_create_list.id on the exact creature template.
// handIn = weenie_properties_emote.id on the collector for that trophy.
// timer = quest.id from the item's Quest string. Each has min_Delta 72000s.
// These are leads. Only an observed pickup and a confirmed hand-in count.
const table = "first-hours-guide:v2:table:1";
const behdo = {
  wcid:10842, name:"Behdo Yii", cell:397541666, position:[62.0743,84.845,46.005], town:"Redspire",
  gate:42836, portal:"Portal to Redspire", gateCell:459111, landing:[397541418,132.623,25.809],
};
const brighteyes = {
  wcid:22642, name:"Brighteyes, the Tailor", cell:4135715100, position:[175.994,30.9674,63.605], town:"Oolutanga's Refuge",
  gate:43002, portal:"Oolutanga's Refuge", gateCell:459103, landing:[4135714867,145.7,49.855],
};

// Origins are ACE [cell suffix,x,y,z]. A different Olthoi Gardener
// (11479) in the very same room carries no pincer.
// Behdo's Refuse emotes take exactly one pincer via TakeItems, then award
// the rewards. Brighteyes uses Give. Always verify the actual exchange.
// Reward slots count individual Give actions, including both healing kits.
// Soldier and Legionary include AwardNoShareXP as well as AwardXP.
const trophies = [
  {lb:643, dungeon:"The Dark Lair", hub:42155, entrance:10851,
    source:11726, creature:"Olthoi Gardener", level:30,
    origins:[[281,70,-130,-17.995],[304,99.6151,-120.222,-17.995],[307,110.177,-133.734,-17.995]],
    wcid:10844, name:"Gardener Pincer", xp:750000, rewards:4, drop:55173, handIn:47104, timer:4038},
  {lb:644, dungeon:"Abandoned Tumerok Site", hub:42146, entrance:10853,
    source:11727, creature:"Olthoi Harvester", level:20,
    origins:[[257,239.174,-148.78,-23.995],[257,244.443,-147.629,-23.995],[259,254.932,-135.605,-23.995]],
    wcid:10845, name:"Harvester Pincer", xp:500000, rewards:4, drop:55175, handIn:47103, timer:4037},
  {lb:26233, dungeon:"Crumbling Empyrean Mansion", hub:42154, entrance:27587,
    source:27573, creature:"Olthoi Worker", level:50,
    origins:[[273,150.63,-561.756,-35.995],[275,148.295,-583.31,-35.995],[286,170.507,-581.957,-35.995]],
    wcid:27591, name:"Worker Pincer", xp:850000, rewards:4, drop:55358, handIn:47105, timer:4042},
  {lb:642, dungeon:"An Olthoi Soldier Nest", hub:42170, entrance:10857,
    source:11729, creature:"Olthoi Soldier", level:60,
    origins:[[341,71.5378,-119.038,-11.995],[354,81.1799,-121.443,-11.995],[365,100.758,-67.6027,-11.995]],
    wcid:10847, name:"Soldier Pincer", xp:1000000, rewards:4, drop:55179, handIn:47106, timer:4039},
  {lb:636, dungeon:"Ancient Empyrean Grotto", hub:42148, entrance:10855,
    source:11728, creature:"Olthoi Legionary", level:60,
    origins:[[350,221.05,-172.311,-5.995],[350,224.651,-171.823,-5.995]],
    wcid:10846, name:"Legionary Pincer", xp:2500000, rewards:6, drop:55177, handIn:47107, timer:4040},
  // The guide reverses these two caps relative to the ACE hand-in actions.
  {lb:22345, dungeon:"Tusker Lodge", hub:42181, entrance:22688,
    source:22597, creature:"Male Tusker", level:20,
    origins:[[638,42.252,-10.4489,30.0121],[643,46.018,-9.9494,30.055],[643,50.9949,-9.90756,30.0121],[646,57.4425,-10.1691,30.0121]],
    wcid:22427, name:"Male Tusker Tusk", xp:200000, acc:100000, rewards:1, drop:59844, handIn:48422, timer:5061},
  {lb:22344, dungeon:"Tusker Burrow", hub:42177, entrance:22663,
    source:22589, creature:"Female Tusker", level:15,
    origins:[[262,102.503,-149.504,-23.989],[265,107.404,-150.396,-23.989],[269,119.88,-153.555,-23.989],[272,132.528,-150.396,-23.989],[275,136.652,-151.147,-23.989]],
    wcid:22423, name:"Female Tusker Tusk", xp:100000, acc:200000, rewards:1, drop:59804, handIn:48423, timer:5057},
  {lb:23366, dungeon:"Tusker Cave", hub:42178, entrance:22665,
    source:22585, creature:"Tusker Crimsonback", level:30,
    origins:[[511,2.60869,-68.5928,0.0121],[512,6.93379,-13.5305,0.0121],[614,131.487,-17.6739,0.0121],[627,135.3,-67.9776,0.055]],
    wcid:22421, name:"Tusker Crimsonback Tusk", xp:350000, rewards:1, drop:59792, handIn:48424, timer:5049},
  {lb:23619, dungeon:"Tusker Cavern", hub:42179, entrance:22667,
    source:22591, creature:"Goldenback Tusker", level:30,
    origins:[[257,12.8545,-82.0361,-23.9879],[269,18.0245,-82.9001,-23.9879],[296,160.486,-82.7327,-23.9879],[304,168.414,-83.1962,-23.9879]],
    wcid:22424, name:"Goldenback Tusker Tusk", xp:500000, rewards:1, drop:59809, handIn:48425, timer:5058},
  {lb:23621, dungeon:"Tusker Abode", hub:42175, entrance:22654,
    source:22601, creature:"Tusker Redeemer", level:60,
    origins:[[320,29.2534,-70.1142,-11.9901],[321,30.8427,-80.6482,-11.9901],[328,37.1687,-84.506,-11.945],[336,51.3781,-83.2406,-11.9901]],
    wcid:22430, name:"Tusker Redeemer Tusk", xp:750000, rewards:1, drop:59860, handIn:48426, timer:5064},
  {lb:23367, dungeon:"Tusker Habitat", hub:42180, entrance:22678,
    source:22595, creature:"Tusker Liberator", level:60,
    origins:[[410,3.63503,-83.2752,6.0099],[411,3.77816,-87.5145,6.0099],[415,9.69621,-78.2817,6.0099],[415,12.7797,-75.5734,6.055]],
    wcid:22426, name:"Tusker Liberator Tusk", xp:850000, rewards:1, drop:59839, handIn:48427, timer:5060},
  {lb:23370, dungeon:"Tusker Quarters", hub:42182, entrance:22692,
    source:22605, creature:"Tusker Slave", level:80,
    origins:[[265,108.27,-148.72,-23.989],[269,116.162,-154.316,-23.945],[270,124.882,-155.058,-23.945],[275,136.444,-149.562,-23.989]],
    wcid:22432, name:"Tusker Slave Tusk", xp:1000000, rewards:1, drop:59894, handIn:48428, timer:5066},
  {lb:23112, dungeon:"Tusker Barracks", hub:42176, entrance:22661,
    source:22593, creature:"Tusker Guard", level:80,
    origins:[[257,50,-10,-11.989],[264,50,-30,-11.989],[285,70.1645,-18.4605,-11.989],[306,90,-10,-11.989],[313,90,-30,-11.989]],
    wcid:22425, name:"Tusker Guard Tusk", xp:2500000, rewards:1, drop:59824, handIn:48429, timer:5059},
];

const one = list => list?.length === 1 ? list[0] : undefined;
const point = ({objCellId,x,y,z}) => ({objCellId,x,y,z});
const fixed = p => p?.via === "placed" && [p.x,p.y,p.z].every(Number.isFinite);
const same = (p,q) => p.objCellId === q.objCellId && p.x === q.x && p.y === q.y && p.z === q.z;
// The atlas rounds each component to centimetres.
const aligned = (p,xyz) => [p.x,p.y,p.z].every((v,i) => Math.abs(v-xyz[i]) <= .01);

export function trophyGuide(db, sites, network) {
  if (!Array.isArray(sites) || !sites.length || network?.lb !== 7 ||
      !Array.isArray(network.gates) || !Array.isArray(network.towns)) return [];
  const placed = db.prepare(`SELECT cell objCellId,x,y,z,via,level
    FROM placement JOIN entity USING(wcid)
    WHERE lb=? AND wcid=? AND name=? AND kind=?
    AND NOT EXISTS (SELECT 1 FROM conflict c WHERE c.wcid=entity.wcid)
    ORDER BY cell,x,y,z`);
  const portal = (p,id,name) => {
    if (!p || p.wcid !== id || p.name !== name || !Number.isInteger(p.objCellId)) return false;
    const row = one(placed.all(p.objCellId >>> 16,id,name,"portal"));
    return fixed(row) && same(row,p);
  };
  if (!network.gates.some(p => Number.isInteger(p?.wcid) && p.wcid > 0 && (p.objCellId & 65535) >= 1 &&
      (p.objCellId & 65535) <= 64 && portal(p,p.wcid,"Portal to Town Network"))) return [];

  function collector(c) {
    const route = one(network.towns.filter(t => t?.name === c.town || t?.gate?.wcid === c.gate));
    const [cell,x,y] = c.landing;
    if (route?.name !== c.town || route.gate?.objCellId !== c.gateCell ||
        !portal(route.gate,c.gate,c.portal) || route.landing?.objCellId !== cell ||
        ![route.landing.x,route.landing.y].every(Number.isFinite) ||
        Math.hypot(route.landing.x-x,route.landing.y-y) >= .1) return;
    const row = one(placed.all(c.cell >>> 16,c.wcid,c.name,"npc"));
    if (fixed(row) && row.objCellId === c.cell && aligned(row,c.position))
      return {npc:{wcid:c.wcid,name:c.name,...point(row)}, town:c.town, gate:c.gate};
  }
  const pincers = collector(behdo), tusks = collector(brighteyes);
  // Most trophies are absent from the bot inventory index. A conflicting
  // entry in either catalog still vetoes the independent ACE item binding.
  const conflict = db.prepare(`SELECT 1 FROM conflict WHERE wcid=?
    UNION ALL SELECT 1 FROM entity WHERE wcid=? AND (kind IS NOT 'item' OR name IS NOT ?)
    UNION ALL SELECT 1 FROM extra WHERE wcid=? AND (weenie_type IS NOT 1 OR name IS NOT ?)`);
  const dungeon = db.prepare("SELECT lb,name FROM dungeon WHERE lb=? OR name=?");
  const results = [];
  for (const t of trophies) {
    const {lb,name,wcid,source,creature,level,origins,xp,acc,rewards} = t;
    const delivery = name.endsWith(" Pincer") ? pincers : tusks;
    if (!delivery || conflict.get(wcid,wcid,name,wcid,name)) continue;
    const site = one(sites.filter(s => s?.lb === lb || s?.name === t.dungeon));
    const recorded = one(dungeon.all(lb,t.dungeon));
    if (site?.lb !== lb || site.name !== t.dungeon || recorded?.lb !== lb || recorded.name !== t.dungeon ||
        !site.refs?.length || site.shortcut?.objCellId >>> 16 !== 35330 ||
        !portal(site.shortcut,t.hub,t.dungeon) || !portal(one(site.entrances),t.entrance,t.dungeon)) continue;
    if (!Array.isArray(site.population) || !Array.isArray(site.floors)) continue;
    const group = one(site.population.filter(p => p?.wcid === source));
    if (group?.level !== level || group.n !== origins.length) continue;
    const rows = placed.all(lb,source,creature,"creature");
    if (rows.length !== origins.length || rows.some((p,i) => !fixed(p) || p.level !== level ||
        p.objCellId !== lb * 65536 + origins[i][0] || !aligned(p,origins[i].slice(1)) ||
        !site.floors.some(f => f?.[0] === p.objCellId && f[1] === p.x && f[2] === p.y &&
          f[3] === p.z && f[4] === level))) continue;
    results.push({lb,name,wcid,source,creature,level,points:rows.map(point),...delivery,
      xp:Math.min(acc ?? xp,xp), ...(acc && {xpConflict:{acc,ace:xp}}),
      rewards, cooldownMs:72000000, attuned:true, bonded:true,
      refs:[table,"ace:create-list:"+t.drop,"ace:emote:"+t.handIn,"ace:quest:"+t.timer,
        "ace:portal:"+delivery.gate]});
  }
  return results;
}
