// ACE ContractTable 0x0e00001d. Use the IDs on the actual contract
// gems, not the older aliases 1 and 5. These 41 jobs have distinct
// 50to11BrokerContractsA/B bits and stamp ContractQuestcounter_0511.
// Neither a sale nor the ordinary repeat timer proves a new completion.
const jobs = new Map([
  [6,"Glenden Wood Invasion (Low)"],[7,"Glenden Wood Invasion (Mid)"],[8,"Glenden Wood Invasion (High)"],
  [9,"Frozen Fury"],[10,"Defense of Zaikhal (Copper)"],[11,"Defense of Zaikhal (Silver)"],
  [12,"Defense of Zaikhal (Gold)"],[13,"Defense of Zaikhal (Platinum)"],[14,"The Caliginous Bethel"],
  [15,"The Legend of the Tusker Paw"],[17,"The Decrepit Tower"],[18,"Banderling Haunt"],
  [20,"Assault (Low)"],[21,"Assault (Mid)"],[22,"Assault (High)"],[23,"Assault (Expert)"],
  [24,"Infiltration"],[25,"Of Trust and Betrayal"],[26,"Ishaq's Lost Key"],
  [27,"The Shadows of Bitter Winter"],[28,"Suzuhara Baijin's Delivery"],[29,"Haleatan Beach Camps"],
  [30,"Ricardo's Blood Gem"],[31,"Sawato Extortion"],[32,"First Contact"],[33,"Crafting Forges (Low)"],
  [34,"Crafting Forges (Mid)"],[35,"Crafting Forges (High)"],[36,"Northern Shroud Cabal"],
  [37,"Southern Shroud Cabal"],[38,"Faces of the Mukkir (Low)"],[39,"Faces of the Mukkir (Mid)"],
  [40,"Faces of the Mukkir (High)"],[41,"Faces of the Mukkir (Expert)"],[42,"Fiun Healing Machine"],
  [44,"Raising Grael's Island"],[45,"Enrico's Betrayal"],[46,"Lost Pet"],[47,"His Master's Voice"],
  [48,"Tentacles of T'thuun"],[49,"Reign of Terror"],
]);
const offices=[
  ["Holtburg",44186,44190,"Gawain Cooper",0xa9b40162],
  ["Shoushi",44187,44208,"Ohayashi Hiroshi",0xda550177],
  ["Sanamar",44188,44209,"Giancarlo De Luca",0x33d9001a],
  ["Yaraq",44189,44207,"Abd-al-Matin Basshir",0x7d64001b],
];

// Cross-check the single payouts against both ACC tables and the
// AwardNoShareXP amounts on the shard. Never use the cumulative column.
export function brokerGuide(db, page, network) {
  const journal=page("quest-journal-contracts-system")?.tables;
  if (!journal) return;
  const appendix=page("appendix-contracts-table")?.tables?.[0]?.rows;
  const rewards=[7500000,11000000,15000000,20000000,25000000,32000000,40000000];
  for (const [i,xp] of rewards.entries()) {
    const label=5*(i+1)+" Contracts", amount=xp.toLocaleString("en-US")+" XP";
    if (journal[1]?.rows?.[i]?.[1]!==label || journal[1].rows[i][2]!==amount ||
        appendix?.[i]?.[0]!==label || appendix[i][1]!==amount) return;
  }
  const place=db.prepare(`SELECT e.wcid,e.name,p.cell objCellId,p.x,p.y,p.z
    FROM entity e JOIN placement p USING(wcid) WHERE e.wcid=? AND e.name=? AND e.kind=?
    AND p.cell=? AND p.via='placed' AND NOT EXISTS(SELECT 1 FROM conflict WHERE wcid=e.wcid)`);
  const towns=[];
  for (const [town,seller,npc,name,cell] of offices) {
    if (!journal[0]?.rows?.some(r=>r[0]===town && r[3]===name)) continue;
    const vendor=place.all(seller,"Contract Broker","vendor",cell);
    const assistant=place.all(npc,name,"npc",cell);
    if (vendor.length!==1 || assistant.length!==1) continue;
    const gate=network?.towns.find(t=>t.name===town)?.gate.wcid;
    towns.push({town,gate,vendor:vendor[0],npc:assistant[0]});
  }
  if (!towns.length) return;
  const low=page("contracts-under-100")?.tables?.[1]?.rows || [];
  const high=page("contracts-100-179")?.tables?.[0]?.rows || [];
  const directory=[];
  for (const [id,name] of jobs) {
    const brief=low.find(r=>r[0]===name), advanced=high.find(r=>r[0]===name);
    const recommended=Number(brief ? /^Rec\. (\d+)/.exec(brief[2])?.[1] : advanced?.[1]);
    if (!Number.isInteger(recommended) || recommended<1) continue;
    const range=/\((\d+)(?:\+|[–-](\d+))/.exec(brief?.[2]);
    // A job can have no level gate while its portal does. ACE 30472,
    // 30468 and 30470 gate the three Power Forges at 40, 70 and 100.
    const minimum=Math.max(Number(range?.[1] || 0),({33:40,34:70,35:100})[id] || 0);
    directory.push({id,name,recommended,minimum,maximum:Number(range?.[2]) || undefined});
  }
  return {towns,rewards,directory};
}
