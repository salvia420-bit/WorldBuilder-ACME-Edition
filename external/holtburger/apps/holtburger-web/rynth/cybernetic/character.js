// Use the same catalog, skill costs and validation as the creation wizard.
// createTestCharacter picks the first fully allocated template (Bow Hunter).
import { buildCharGenPayload, computeSkillBudget, randomizeAppearance, skillFloorClass,
  templateSkillStates } from "../../plugins/character-creation.js";

import { plainFromMaps as plain } from "../webhost.js";

// Preserve the Soldier's weapon, defense, shield and healing. The
// melee controller has no use for Missile Weapons (six credits).
// Keeping Dirty Fighting trained frees the remaining two credits.
// Fall back to the actual client template on any catalog mismatch.
export function starterSkills(catalog,template,costs,budget,magic) {
  const original=templateSkillStates(catalog,template,costs,budget);
  if (template.name!=="Soldier" || magic?.skill!==32 || magic.cost!==8 ||
      costs(32)?.trainedCost!==magic.cost || original[32]?.class!==1 ||
      original[47]?.class!==2 || original[52]?.class!==3 ||
      skillFloorClass(costs(47))!==1 || skillFloorClass(costs(52))>2) return original;
  const proposed={...original,32:{class:2},47:{class:1},52:{class:2}};
  const before=computeSkillBudget(original,costs,budget);
  const after=computeSkillBudget(proposed,costs,budget);
  return after.valid && before.spent===after.spent ? proposed : original;
}

export function createStarter(session, name, { profession = "Soldier", town = "Holtburg", starterMagic } = {}) {
  const catalog = plain(session.getCharacterGenCatalog());
  const heritage = catalog.heritages.find(h => h.name === "Aluvian");
  const template = heritage?.templates.find(t => t.name === profession);
  const area = catalog.starterAreas.find(a => a.name === town);
  if (!template || !area) throw new Error("Unknown starter template or town");
  const costs = id => plain(session.getSkillCostsForHeritage(heritage.heritageId, id));
  const gender = heritage.genders[0];
  session.sendCharGenResult(buildCharGenPayload({
    name, heritage: heritage.heritageId, gender: gender.genderId, startArea: area.startAreaId,
    templateOption: template.templateOption, attributes: template,
    appearance: randomizeAppearance(gender), expectedSkillSlots: catalog.expectedSkillSlots,
    skillStates: starterSkills(catalog.skills,template,costs,heritage.skillCredits,starterMagic),
  }));
}
