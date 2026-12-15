import { getEffectiveSpellFormula, areSpellComponentsRequired } from "../ui/ac_spell_formula.js";
import { SCHOOL_SKILL } from "../rynth/skill_cap.js";
import { fault, invalid, unsupported } from "./contract.mjs";

const catalogs = new Map();
async function catalog(file) {
  if (!catalogs.has(file)) {
    catalogs.set(file, fetch(new URL("../data/" + file + ".json", import.meta.url)).then(response => {
      if (!response.ok) throw unsupported(file);
      return response.json();
    }).catch(error => { catalogs.delete(file); throw error; }));
  }
  return catalogs.get(file);
}

const categories = ["scarab", "herb", "powder", "potion", "talisman", "taper", "pea"];
const matches = (value, search) => !search || value.toLowerCase().includes(search.toLowerCase());
export function spellRecord(h, id) {
  const record = h.getSpellRecord(id);
  return record instanceof Map ? Object.fromEntries(record) : record;
}

function definition(s) {
  const { id, name, description, baseMana, baseRangeConstant, baseRangeMod, category, bitfield,
    components, duration, iconId, power, isBeneficial } = s;
  return { id, name, description, baseMana, baseRangeConstant, baseRangeMod, category, bitfield,
    components, duration, iconId, power, isBeneficial, school: s.schoolName,
    castingRoute: s.isSelfTargeted ? "self-target" : s.isUntargeted ? "untargeted" : "selected-target" };
}

function inventoryContext({ host, h }, table) {
  const counts = new Map();
  let hasCasterEquipped = false;
  for (const i of host.TryGetPlayerInventory()) {
    if (i.equipMask & 0x1000000) hasCasterEquipped = true;
    counts.set(i.wcid, (counts.get(i.wcid) ?? 0) + i.stackSize);
  }
  const character = h.playerGuid();
  return { character, counts, table, hasCasterEquipped, required: areSpellComponentsRequired(h, character),
    accountName: h.accountName, inventoryWcids: new Set(counts.keys()) };
}

function formula(spell, context) {
  const { inventoryWcids, accountName, table, counts, required } = context;
  const slots = getEffectiveSpellFormula({ spell, inventoryWcids, accountName });
  const components = Array.from({ length: 8 }, (_, i) => slots[i] ?? 0);
  const quantities = new Map();
  for (const id of components) if (id) quantities.set(id, (quantities.get(id) ?? 0) + 1);
  const ingredients = [], missingComponents = [];
  let complete = true;
  for (const [componentId, unitsPerCast] of quantities) {
    const { name, wcid } = table[componentId] ?? {};
    ingredients.push({ componentId, name, wcid, unitsPerCast });
    if (!wcid) complete = false;
    const available = counts.get(wcid) ?? 0;
    if (required && wcid && available < unitsPerCast) {
      missingComponents.push({ componentId, name, wcid, available, required: unitsPerCast });
    }
  }
  const hasComponents = !required || (complete ? !missingComponents.length : null);
  return { formula: { kind: "ready", components, ingredients }, hasComponents, missingComponents };
}

export async function inspectSpell(session, spellId) {
  const { components } = await catalog("spell-components");
  session.assertWorld();
  const { h, host } = session;
  const s = spellRecord(h, spellId);
  if (!s) return { kind: "missing" };
  const context = inventoryContext(session, components);
  const f = formula(s, context);
  const mana = host.TryGetPlayerStats()?.vitals[5]?.current;
  const skill = h.playerMagicSkillRaw(SCHOOL_SKILL[s.school] ?? 0);
  return {
    kind: "ready", formula: f.formula,
    rangeMetres: Math.max(0, s.baseRangeConstant + s.baseRangeMod * skill),
    readiness: { hasCasterEquipped: context.hasCasterEquipped, hasComponents: f.hasComponents,
      missingComponents: f.missingComponents, inMagicMode: h.combatMode() === 8,
      known: h.playerKnownSpells().includes(spellId), sufficientMana: mana == null ? null : mana >= s.baseMana },
  };
}

export async function content(session, q) {
  if (q.kind === "content-skills") {
    const { skills } = await catalog("skill-table");
    return skills.map(({ skillIdInt: id, name, description, trainedCost, specializedCost }) =>
      ({ id, name, description, trainedCost, specializedCost }));
  }
  if (q.kind === "content-spell-components") {
    const { components } = await catalog("spell-components");
    return Object.entries(components).filter(([, c]) => matches(c.name, q.search)).map(([id, c]) => {
      const category = categories[c.category] ?? c.typeName.toLowerCase();
      return { componentId: Number(id), name: c.name, wcid: c.wcid, category: categories.includes(category) ? category : null };
    });
  }
  const single = q.kind === "content-spell";
  const index = !single && !q.ids && !q.known ? (await catalog("spells-catalog")).spells : null;
  const table = q.include || q.hasComponents ? (await catalog("spell-components")).components : null;
  session.assertWorld();
  const { h } = session;
  const context = table && inventoryContext(session, table);
  const known = q.known && new Set(h.playerKnownSpells());
  const ids = single ? [q.id] : q.ids ?? (index ? Object.keys(index).map(Number) : Array.from(known));
  const results = [];
  let i = 0;
  for (const id of new Set(ids)) {
    if (known && !known.has(id)) continue;
    if (index && !matches(index[id].name, q.search)) continue;
    // A whole catalog crosses the WASM boundary thousands of times. Let
    // the simulation run and recheck the session after every yield.
    if (++i % 128 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
      session.assertWorld();
    }
    const s = spellRecord(h, id);
    if (!s || !matches(s.name, q.search) || !matches(s.schoolName, q.school)) continue;
    const row = definition(s);
    if (context) {
      const f = formula(s, context);
      if (q.hasComponents && !f.hasComponents) continue;
      if (q.include) row.effectiveComponents = { character: context.character, ...f.formula };
    }
    results.push(row);
  }
  if (single && !results.length) throw fault("not_found", "No such spell");
  return single ? results[0] : results;
}

const MAX_TARGET = 5000;

// Character scoped, as in holtburger-core/client/inventory/component_targets.
// One storage write per validated batch, without touching the game inventory.
export function componentTargets(session) {
  const targets = session.ui.loadTargets?.(session) ?? [];
  return { character: session.guid, maxTarget: MAX_TARGET, targets };
}

export async function setTargets(session, { character, changes }) {
  if (character !== session.guid) throw invalid("Different character");
  const edits = changes.kind === "edit" ? changes.quantities : [];
  const catalogRows = edits.some(([, quantity]) => quantity)
    ? await content(session, { kind: "content-spell-components" }) : [];
  session.assertWorld();
  if (session.paused) throw fault("automation_paused", "Automation paused");
  const valid = new Set(catalogRows.map(i => i.wcid).filter(Boolean));
  const targets = new Map(changes.kind === "clear" ? [] : componentTargets(session).targets);
  const seen = new Set();
  for (const [wcid, quantity] of edits) {
    if (!wcid || seen.has(wcid) || quantity > MAX_TARGET || (quantity && !valid.has(wcid))) {
      throw invalid("Invalid or duplicate component template or quantity");
    }
    seen.add(wcid);
    if (quantity) targets.set(wcid, quantity);
    else targets.delete(wcid);
  }
  session.ui.saveTargets(session, Array.from(targets).sort(([a], [b]) => a - b));
}
