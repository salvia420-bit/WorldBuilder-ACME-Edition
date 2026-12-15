// ACE TownRegistry.cs from docs/vehicles-2026-11-01/ace/0026. The public
// deployable packet contains a cell and GUID, but no TownId. Preserve the
// continent bit when matching its outdoor cell to a registry anchor.
// [TownId, AnchorLandblock, Name] — verified by vehicle_economy_hud_wire.
const towns = [
  [1, 0xA9B40001, "Holtburg"],
  [2, 0x33D90001, "Sanamar"],
  [3, 0xE64E0001, "Hebian-To"],
  [4, 0x80900001, "Zaikhal"],
  [5, 0xDA550001, "Shoushi"],
  [6, 0xBB9F0001, "Cragstone"],
  [7, 0x7D640001, "Yaraq"],
  [8, 0xA0A40001, "Glenden Wood"],
  [9, 0xC6A90001, "Arwic"],
  [10, 0xC98C0001, "Rithwic"],
  [11, 0x97220001, "Qalaba'r"],
  [12, 0xCE940001, "Eastham"],
  [13, 0x977B0001, "Samsur"],
  [14, 0xB46F0001, "Yanshi"],
  [15, 0xC0800001, "Lytelthorpe"],
  [16, 0x8F580001, "Al-Arqas"],
  [17, 0xCE410001, "Baishi"],
  [18, 0xE63E0001, "Nanto"],
  [19, 0x2B120001, "Candeth Keep"],
  [20, 0x9F440001, "Khayyaban"],
  [21, 0xDC3C0001, "Lin"],
  [22, 0xC95B0001, "Sawato"],
  [23, 0xA2600001, "Uziz"],
  [24, 0x11330001, "Ayan Baqur"],
  [25, 0xDA750001, "Dryreach"],
  [26, 0x876C0001, "Tufa"],
  [27, 0xE6320001, "Mayoi"],
  [28, 0x85880001, "Al-Jalima"],
  [29, 0x934B0001, "Xarabydun"],
  [30, 0xBA170001, "Kara"],
  [31, 0x64D50001, "Stonehold"],
  [32, 0x3F310001, "Wai Jhou"],
  [33, 0xE8220001, "Kryst"],
  [34, 0x26EC0001, "Silyun"],
  [35, 0x49F00001, "Eastwatch"],
  [36, 0x26810001, "Fort Tethana"],
  [37, 0x49B70001, "Plateau Village"],
  [38, 0x23DA0001, "Westwatch"],
  [39, 0x0FB90001, "Ahurenga"],
  [40, 0x21B00001, "Bluespire"],
  [41, 0x1DB60001, "Timaru"],
  [42, 0xA21E0001, "Linvak Tukal"],
  [43, 0xF6820001, "Oolutanga's Refuge"],
  [44, 0x17B20001, "Redspire"],
  [45, 0x2BB50001, "Greenspire"],
  [46, 0xF2240001, "MacNiall's Freehold"],
  [47, 0xC9E30001, "Merwart Village"],
  [48, 0x95D60001, "Neydisa Castle"],
  [49, 0x5A9C0001, "West Outpost"],
  [50, 0xBDD00001, "Bandit Castle"],
  [51, 0x42DE0001, "Beach Fort"],
  [52, 0x90D00001, "Crater Lake Village"],
  [53, 0x38F70001, "Fiun Outpost"],
  [54, 0xB6650001, "Yanshi South Outpost"],
  [55, 0x7ACA0001, "Highlands Trading Post"],
  [56, 0xE3370001, "Nanto South Camp"],
  [57, 0x8CDD0001, "Neydisa South Camp"],
  [58, 0x3ED50001, "Sanamar West Outpost"],
  [59, 0xB9730001, "Yanshi North Outpost"],
  [60, 0xF5590001, "Tou-Tou"],
  [61, 0x2CB28001, "Vasmora"],
  [62, 0x3FE78001, "Frore"],
  [63, 0x52C08001, "Frisirth"],
  [64, 0x65DA8001, "Minesh"],
  [65, 0x78CD8001, "Kelnir"],
  [66, 0x8BCD8001, "Gelid-Keep"],
  [67, 0x9EDA8001, "Coldwatch"],
  [68, 0xB1C08001, "Boreal-Spires"],
  [69, 0xC4E78001, "Saliane"],
  [70, 0xD7B28001, "Glacier-Reach"],
  [71, 0x1A6B8001, "Antaoc"],
  [72, 0x259C8001, "Hirschi"],
  [73, 0x307B8001, "Nehane"],
  [74, 0x3B8B8001, "Stone-Cleft"],
  [75, 0x468B8001, "Iron-Garrison"],
  [76, 0x517B8001, "Grymar's Stand"],
  [77, 0x5C9C8001, "Cynreft"],
  [78, 0x676B8001, "High-Quarry"],
  [79, 0x766B8001, "Cannthalo"],
  [80, 0x859C8001, "Zemal Foothills"],
  [81, 0x937B8001, "Tresimaen"],
  [82, 0xA28B8001, "Hendrel's Gate"],
  [83, 0xB08B8001, "Obsidian-Bluff"],
  [84, 0xBE7B8001, "Ash-Haven"],
  [85, 0xCD9C8001, "Sulfur-Springs"],
  [86, 0xDB6B8001, "Orisis-Deep"],
  [87, 0x1A2D8001, "Daralet"],
  [88, 0x2B518001, "Fen-Gate"],
  [89, 0x3B3F8001, "Mhoire-Crosse"],
  [90, 0x4B3F8001, "Bog-Haven"],
  [91, 0x5C518001, "Weeping-Creek"],
  [92, 0x6C2D8001, "Mire-Watch"],
  [93, 0x922D8001, "Shakrassekor"],
  [94, 0xA2518001, "Berkesh"],
  [95, 0xB33F8001, "Ayn Tayan"],
  [96, 0xC33F8001, "Harebach Crose"],
  [97, 0xD4518001, "Sand-Bastion"],
  [98, 0xE42D8001, "Pines-Foot"],
  [99, 0x680B8001, "Nesortania"],
  [100, 0x82138001, "Galleys-Anchorage"],
  [101, 0x9C1C8001, "South-Haven"],
];

const byId = new Map();
const byName = new Map();
const byAnchor = new Map();
for (const [id, anchor, name] of towns) {
  const town = Object.freeze({ id, anchor, name });
  byId.set(id, town);
  byName.set(name, town);
  byAnchor.set(anchor, town);
}

export function townName(id) {
  return byId.get(Number(id))?.name ?? null;
}

export function townAtFixture(cell, objectName) {
  // Prefer the actual name when an offset platform straddles a border.
  const match = typeof objectName === "string" &&
    /^(.*) (?:Town Control Node|Town Logistics Depot|Public Commons Starter Hearth)$/.exec(objectName.trim());
  if (match) return byName.get(match[1]) ?? null;
  return byAnchor.get(((cell & 0xffff8000) | 1) >>> 0) ?? null;
}
