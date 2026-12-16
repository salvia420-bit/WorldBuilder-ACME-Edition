// Use the same catalog, skill costs and validation as the creation wizard.
// createTestCharacter picks the first fully allocated template (Bow Hunter).
import { buildCharGenPayload, randomizeAppearance, templateSkillStates } from "../../plugins/character-creation.js";

import { plainFromMaps as plain } from "../webhost.js";

export function createStarter(session, name, { profession = "Soldier", town = "Holtburg" } = {}) {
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
    skillStates: templateSkillStates(catalog.skills, template, costs, heritage.skillCredits),
  }));
}
