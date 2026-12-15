use crate::entity::Entity;
use crate::stats::{Skill, SkillType, TrainingLevel};
use holtburger_common::properties::{ItemType, MaterialType, PropertyInt, WorldObjectExt};

const MAX_SALVAGE_BAG_UNITS: u32 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SalvageSkillProfile {
    pub salvaging_skill: u32,
    pub best_tinkering_skill: u32,
    pub augmentation_bonus_salvage: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalvageItemInput {
    pub item_type: ItemType,
    pub material_type: MaterialType,
    pub stack_size: u32,
    pub structure: u32,
    pub item_workmanship: u32,
    pub num_items_in_material: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SalvagePreview {
    pub item_count: usize,
    pub bags: Vec<SalvagePreviewBag>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SalvagePreviewBag {
    pub material_type: MaterialType,
    pub units: u32,
    pub workmanship: f64,
}

#[derive(Debug, Clone)]
struct WorkingBag {
    material_type: MaterialType,
    units: u32,
    item_workmanship: u32,
    num_items_in_material: u32,
}

impl SalvageItemInput {
    pub fn from_world_object<T: WorldObjectExt>(entity: &T) -> Option<Self> {
        Some(Self {
            item_type: entity.item_type()?,
            material_type: entity.material_type()?,
            // Rust review 2026-08-03 — read the RAW i32 and narrow it the way
            // ACE does, instead of going through the shared `WorldObjectExt`
            // accessors. Those do a bare `value as u32` reinterpret
            // (holtburger-common/src/properties/world_object.rs:40,135), so a
            // server-sent `Structure = -1` arrived here as 4_294_967_295 and
            // drove `predict_salvage_preview`'s `while remaining > 0` loop for
            // ~4.29e9 iterations, each doing a linear scan of a `bags` Vec that
            // grows to ~4.29e7 entries — an O(n²) hang plus ~1 GB of allocation
            // from one wire property.
            //
            // ACE narrows `Structure` to `ushort?`
            // (ACE.Server/WorldObjects/WorldObject_Properties.cs:1427-1430), an
            // unchecked C# `(ushort)` cast — `as u16 as u32` here is the exact
            // same truncation (-1 -> 65535, 70000 -> 4464), which caps the loop
            // at 656 bags.
            stack_size: entity
                .get_int_prop(PropertyInt::StackSize)
                .unwrap_or(1)
                .max(1) as u32,
            structure: entity.get_int_prop(PropertyInt::Structure).unwrap_or(0) as u16 as u32,
            item_workmanship: entity.get_int_prop(PropertyInt::ItemWorkmanship)?.max(0) as u32,
            num_items_in_material: entity
                .get_int_prop(PropertyInt::NumItemsInMaterial)
                .unwrap_or(1)
                .max(1) as u32,
        })
    }

    pub fn from_entity(entity: &Entity) -> Option<Self> {
        Self::from_world_object(entity)
    }

    pub fn average_workmanship(&self) -> f64 {
        self.item_workmanship as f64 / self.num_items_in_material.max(1) as f64
    }
}

impl WorkingBag {
    fn new(material_type: MaterialType) -> Self {
        Self {
            material_type,
            units: 0,
            item_workmanship: 0,
            num_items_in_material: 0,
        }
    }

    fn has_space(&self) -> bool {
        self.units < MAX_SALVAGE_BAG_UNITS
    }

    fn workmanship(&self) -> f64 {
        if self.num_items_in_material == 0 {
            0.0
        } else {
            self.item_workmanship as f64 / self.num_items_in_material as f64
        }
    }

    fn to_preview(&self) -> SalvagePreviewBag {
        SalvagePreviewBag {
            material_type: self.material_type,
            units: self.units,
            workmanship: self.workmanship(),
        }
    }
}

pub fn best_trained_tinkering_skill<'a>(skills: impl IntoIterator<Item = &'a Skill>) -> u32 {
    const ORDER: [SkillType; 4] = [
        SkillType::ArmorTinkering,
        SkillType::WeaponTinkering,
        SkillType::ItemTinkering,
        SkillType::MagicItemTinkering,
    ];
    skills
        .into_iter()
        .filter_map(|skill| {
            ORDER
                .iter()
                .position(|kind| *kind == skill.skill_type)
                .map(|order| (skill, order))
        })
        .max_by_key(|(skill, order)| (skill.current, std::cmp::Reverse(*order)))
        .filter(|(skill, _)| {
            matches!(
                skill.training,
                TrainingLevel::Trained | TrainingLevel::Specialized
            )
        })
        .map_or(0, |(skill, _)| skill.current)
}

pub fn predict_salvage_preview(
    items: &[SalvageItemInput],
    skills: SalvageSkillProfile,
) -> SalvagePreview {
    let mut bags = Vec::new();

    for item in items {
        let mut item = item.clone();
        let mut remaining = get_structure(&item, skills);

        while remaining > 0 {
            let bag = get_or_create_bag(item.material_type, &mut bags);
            let added = try_add_salvage(bag, &mut item, remaining);
            remaining -= added;
        }
    }

    SalvagePreview {
        item_count: items.len(),
        bags: bags.into_iter().map(|bag| bag.to_preview()).collect(),
    }
}

pub fn get_material_name(material_type: MaterialType) -> String {
    material_type.to_string()
}

fn calc_num_units(skill: u32, workmanship: f64, num_augs: u32) -> u32 {
    // Server salvage yield calculation evaluates its products in single precision before floor.
    1 + ((skill as f32 / 194.0) * workmanship as f32 * (1.0 + 0.25 * num_augs as f32)).floor()
        as u32
}

fn get_structure(item: &SalvageItemInput, skills: SalvageSkillProfile) -> u32 {
    if item.item_type == ItemType::TINKERING_MATERIAL {
        return item.structure;
    }

    let workmanship = item.average_workmanship();
    let salvage_amount = calc_num_units(
        skills.salvaging_skill,
        workmanship,
        skills.augmentation_bonus_salvage,
    ) * item.stack_size.max(1);
    let tinkering_amount = calc_num_units(skills.best_tinkering_skill, workmanship, 0)
        .min(workmanship.round_ties_even() as u32)
        * item.stack_size.max(1);

    salvage_amount.max(tinkering_amount)
}

fn get_or_create_bag(material_type: MaterialType, bags: &mut Vec<WorkingBag>) -> &mut WorkingBag {
    if let Some(index) = bags
        .iter()
        .position(|bag| bag.material_type == material_type && bag.has_space())
    {
        return &mut bags[index];
    }

    bags.push(WorkingBag::new(material_type));
    bags.last_mut().expect("bag was just pushed")
}

fn try_add_salvage(bag: &mut WorkingBag, item: &mut SalvageItemInput, try_amount: u32) -> u32 {
    let space = MAX_SALVAGE_BAG_UNITS.saturating_sub(bag.units);
    let amount = try_amount.min(space);

    bag.units += amount;

    let mut item_num_items = item.stack_size.max(1);
    let item_workmanship = item.item_workmanship;
    bag.item_workmanship += item_workmanship.saturating_mul(item_num_items);

    if item.item_type == ItemType::TINKERING_MATERIAL {
        item_num_items = item.num_items_in_material.max(1);

        // NOTE (2026-08-03): ACE's guard is `if (tryAmount > space)` alone
        // (Player_Crafting.cs:259). The extra `space > 0` here is dead —
        // `get_or_create_bag` only ever returns a bag with `units < 100`, so
        // `space >= 1` always. Left in place because removing it changes
        // nothing; recorded so nobody reads it as a real branch.
        if try_amount > space && space > 0 {
            let mut scalar = space as f64 / try_amount as f64;
            let mut new_items = (item_num_items as f64 * scalar).ceil() as u32;
            scalar = new_items as f64 / item_num_items as f64;
            let prev_num_items = item_num_items;
            item_num_items = new_items;

            bag.item_workmanship = bag
                .item_workmanship
                .saturating_sub(((item_workmanship as f64) * (1.0 - scalar)).round() as u32);

            if prev_num_items == new_items && new_items > 0 {
                new_items -= 1;
            }

            let item_avg_workmanship = item.average_workmanship();
            item.num_items_in_material = item.num_items_in_material.saturating_sub(new_items);
            item.item_workmanship =
                (item.num_items_in_material as f64 * item_avg_workmanship).round() as u32;
        }
    }

    bag.num_items_in_material += item_num_items;

    // Rust review 2026-08-03 — the overage rule. ACE
    // `Player_Crafting.cs:283-291`:
    //
    //     if (item.ItemType == ItemType.TinkeringMaterial) {
    //         if (!PropertyManager.GetBool("salvage_handle_overages").Item)
    //             return tryAmount;      // overage LOST
    //         else
    //             return amount;
    //     } else
    //         return amount;
    //
    // and the property defaults to FALSE (PropertyManager.cs:589, described as
    // "in retail, if 2 salvage bags were combined beyond 100 structure, the
    // overages would be lost"). So on a stock ACE server — and on retail —
    // combining tinkering-material bags past 100 structure consumes the whole
    // request and produces NO overflow bag. This port unconditionally returned
    // `amount`, i.e. it implemented the non-default `true` branch, so the
    // client preview promised a bag the server never creates.
    if item.item_type == ItemType::TINKERING_MATERIAL {
        try_amount
    } else {
        amount
    }
}

/// ACE's Ust template, rather than the broader tinkering-tool item type.
pub const UST_WCID: u32 = 20_646;

/// Stable tool identity bound into a reviewed operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SalvageTool {
    /// Owned tool instance.
    pub guid: holtburger_common::Guid,
    /// Server incarnation; recycling a GUID cannot preserve approval.
    pub instance: u16,
}

/// One normalized whole-item source, shared by approval and prediction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalvageSource {
    /// Carried item identity.
    pub guid: holtburger_common::Guid,
    /// Accepted source incarnation.
    pub instance: u16,
    /// Authoritative raw input, never synthesized from a public average.
    pub input: SalvageItemInput,
}

/// Item admission is independent of tool ownership and the current skill profile.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum SalvageCandidate {
    /// Known rejection, consumed by drag refusal and draft invalidation.
    Ineligible { reason: String },
    /// Public evidence permits queuing, but appraisal is needed before destruction.
    PendingDetails { material: MaterialType },
    /// Complete source facts are available in world state.
    Ready { material: MaterialType },
}

impl SalvageCandidate {
    /// Material-bearing admission without reading raw properties.
    pub fn material(&self) -> Option<MaterialType> {
        match self {
            Self::Ineligible { .. } => None,
            Self::PendingDetails { material } | Self::Ready { material } => Some(*material),
        }
    }
}

/// Exact facts reviewed by a caller; core always constructs and compares a fresh value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalvageReview {
    /// Originating character.
    pub player: holtburger_common::Guid,
    /// Exact tool incarnation.
    pub tool: SalvageTool,
    /// Ordered whole-item sources; order affects resulting bag composition.
    pub sources: Vec<SalvageSource>,
    /// Skills and augmentation at review time.
    pub skills: SalvageSkillProfile,
}

/// Current batch evaluation; preview readiness is distinct from candidate admission.
#[derive(Debug, Clone, PartialEq)]
pub enum SalvageEvaluation {
    /// A coherent estimate and its execution precondition.
    Ready {
        review: SalvageReview,
        bags: Vec<SalvagePreviewBag>,
    },
    /// Candidate identities needing Examine; no sources were silently omitted.
    PendingDetails {
        tool: SalvageTool,
        items: Vec<holtburger_common::Guid>,
    },
    /// The proposed batch cannot be accepted.
    Rejected { reason: String },
}

/// Retail IsValidMaterialType and ACE's nonzero MaterialSalvage mappings agree.
pub fn is_salvage_material(material: MaterialType) -> bool {
    !matches!(
        material,
        MaterialType::Unknown
            | MaterialType::Cloth
            | MaterialType::Gem
            | MaterialType::Metal
            | MaterialType::Stone
            | MaterialType::Wood
    )
}

/// Classify authored tool semantics without embedding a frontend window action.
pub fn is_salvage_tool(entity: &Entity) -> bool {
    entity.wcid == Some(UST_WCID)
}

/// Recursive ownership comes from the existing context, not container GUID heuristics.
pub fn find_salvage_tool(
    context: &impl crate::context::WorldContext,
    preferred: Option<holtburger_common::Guid>,
) -> Option<SalvageTool> {
    use crate::context::WorldContextExt;
    let read = |guid| {
        let entity = context.get_entity(guid)?;
        (context.is_owned_by_player(guid) && is_salvage_tool(entity)).then_some(SalvageTool {
            guid,
            instance: entity.instance_sequence(),
        })
    };
    if let Some(tool) = preferred {
        return read(tool);
    }
    context
        .iter_inventory()
        .filter_map(read)
        .min_by_key(|tool| tool.guid)
}

impl SalvageSkillProfile {
    /// ACE chooses the highest current tinkering skill before checking its training.
    pub fn from_skills<'a>(skills: impl IntoIterator<Item = &'a Skill>, augmentation: u32) -> Self {
        let skills: Vec<_> = skills.into_iter().collect();
        Self {
            salvaging_skill: skills
                .iter()
                .find(|skill| skill.skill_type == SkillType::Salvaging)
                .map_or(0, |skill| skill.current),
            best_tinkering_skill: best_trained_tinkering_skill(skills.iter().copied()),
            augmentation_bonus_salvage: augmentation,
        }
    }
}

enum SalvageSourceAdmission {
    Ineligible { reason: String },
    PendingDetails { material: MaterialType },
    Ready(SalvageSource),
}

impl crate::WorldState {
    fn salvage_skills(&self) -> SalvageSkillProfile {
        use holtburger_common::properties::WorldObjectPropertyAccessors;
        let augmentation = self
            .get_visible_entity(self.player.guid)
            .and_then(|entity| entity.get_int_prop(PropertyInt::AugmentationBonusSalvage))
            .unwrap_or(0)
            .max(0) as u32;
        SalvageSkillProfile::from_skills(self.player.skills.values(), augmentation)
    }

    fn in_salvage_trade(&self, guid: holtburger_common::Guid) -> bool {
        self.trade
            .as_ref()
            .is_some_and(|trade| trade.self_side.items.contains(&guid))
    }

    /// Shared admission over accepted storage, trade state, and disclosed item facts.
    pub fn salvage_candidate(&self, guid: holtburger_common::Guid) -> SalvageCandidate {
        match classify_salvage_source(self, self.in_salvage_trade(guid), guid) {
            SalvageSourceAdmission::Ineligible { reason } => {
                SalvageCandidate::Ineligible { reason }
            }
            SalvageSourceAdmission::PendingDetails { material } => {
                SalvageCandidate::PendingDetails { material }
            }
            SalvageSourceAdmission::Ready(source) => SalvageCandidate::Ready {
                material: source.input.material_type,
            },
        }
    }

    /// Evaluate all inputs atomically locally; the server still owns actual processing.
    pub fn evaluate_salvage(
        &self,
        tool: SalvageTool,
        items: &[holtburger_common::Guid],
    ) -> SalvageEvaluation {
        evaluate_salvage_batch(
            self,
            self.salvage_skills(),
            |g| self.in_salvage_trade(g),
            tool,
            items,
        )
    }
}

fn classify_salvage_source(
    ctx: &impl crate::context::WorldContext,
    in_trade: bool,
    guid: holtburger_common::Guid,
) -> SalvageSourceAdmission {
    use crate::context::WorldContextExt;
    let reject = |reason: &str| SalvageSourceAdmission::Ineligible {
        reason: reason.into(),
    };
    let Some(entity) = ctx.get_entity(guid) else {
        return reject("Item details are unavailable.");
    };
    if ctx.is_equipped_item(guid) {
        return reject("Unequip the item before salvaging it.");
    }
    if !ctx.is_in_player_inventory(guid) {
        return reject("You are not carrying that item.");
    }
    if entity.is_retained() {
        return reject("Retained items cannot be salvaged.");
    }
    if in_trade {
        return reject("Remove the item from trade before salvaging it.");
    }
    let Some(kind) = entity.item_type() else {
        return reject("Item type is unavailable.");
    };
    if kind.contains(ItemType::CONTAINER) {
        if !ctx.is_open_container(guid) {
            return reject("Container contents are not yet known.");
        }
        if !ctx.is_container_empty(guid) {
            return reject("Empty the container before salvaging it.");
        }
    }
    let Some(material) = entity
        .material_type()
        .filter(|material| is_salvage_material(*material))
    else {
        return reject("This item has no salvageable material.");
    };
    if kind == ItemType::TINKERING_MATERIAL {
        match entity.structure() {
            Some(units) if units >= MAX_SALVAGE_BAG_UNITS => {
                return reject("Full salvage bags cannot be combined.");
            }
            Some(0) => return reject("This salvage bag is empty."),
            None => return SalvageSourceAdmission::PendingDetails { material },
            _ => {}
        }
    }
    // Partial public data can include only a display average. Request
    // appraisal before consuming an item if the raw totals are absent.
    use holtburger_common::properties::WorldObjectPropertyAccessors;
    if !matches!(
        entity.get_int_prop(PropertyInt::NumItemsInMaterial),
        Some(1..)
    ) || entity.is_stackable() && entity.get_int_prop(PropertyInt::StackSize).is_none()
    {
        return SalvageSourceAdmission::PendingDetails { material };
    }
    let Some(input) = SalvageItemInput::from_entity(entity) else {
        return SalvageSourceAdmission::PendingDetails { material };
    };
    if input.stack_size > u16::MAX as u32 || input.average_workmanship() > 100.0 {
        return reject("Invalid salvage quantities.");
    }
    SalvageSourceAdmission::Ready(SalvageSource {
        guid,
        instance: entity.instance_sequence(),
        input,
    })
}

/// Use the same rules for a projected TUI batch and the live world.
pub fn evaluate_salvage_batch(
    ctx: &impl crate::context::WorldContext,
    skills: SalvageSkillProfile,
    in_trade: impl Fn(holtburger_common::Guid) -> bool,
    tool: SalvageTool,
    items: &[holtburger_common::Guid],
) -> SalvageEvaluation {
    let rejected = |reason: &str| SalvageEvaluation::Rejected {
        reason: reason.into(),
    };
    if items.is_empty() {
        return rejected("Choose at least one item to salvage.");
    }
    if find_salvage_tool(ctx, Some(tool.guid)) != Some(tool) {
        return rejected("The salvage tool is no longer available.");
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut sources = Vec::with_capacity(items.len());
    let mut pending = Vec::new();
    for guid in items {
        if !seen.insert(*guid) {
            return rejected("The salvage batch contains a duplicate item.");
        }
        if *guid == tool.guid {
            return rejected("The Ust cannot salvage itself.");
        }
        match classify_salvage_source(ctx, in_trade(*guid), *guid) {
            SalvageSourceAdmission::Ineligible { reason } => {
                return SalvageEvaluation::Rejected { reason };
            }
            SalvageSourceAdmission::PendingDetails { .. } => pending.push(*guid),
            SalvageSourceAdmission::Ready(source) => sources.push(source),
        }
    }
    if !pending.is_empty() {
        return SalvageEvaluation::PendingDetails {
            tool,
            items: pending,
        };
    }
    let Some(player) = ctx.get_player_guid() else {
        return rejected("No active character.");
    };
    let inputs: Vec<_> = sources.iter().map(|source| source.input.clone()).collect();
    SalvageEvaluation::Ready {
        review: SalvageReview {
            player,
            tool,
            sources,
            skills,
        },
        bags: predict_salvage_preview(&inputs, skills).bags,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::context::WorldContext;
    use holtburger_common::{Guid, properties::WorldObjectPropertyAccessorsMut};

    fn carried_world() -> crate::WorldState {
        let mut world = crate::WorldState::synthetic();
        world.seed_local_player_entity(Guid(1), "Player", Default::default());
        let mut tool = Entity::new(Guid(2), "Ust".into(), Default::default());
        tool.wcid = Some(UST_WCID);
        world.add_entity(tool);
        world.player.inventory.insert(Guid(2));
        let mut item = Entity::new(Guid(3), "Steel sword".into(), Default::default());
        item.set_int_prop(PropertyInt::ItemType, ItemType::MELEE_WEAPON.bits() as i32);
        item.set_int_prop(PropertyInt::MaterialType, MaterialType::Steel as i32);
        item.set_int_prop(PropertyInt::ItemWorkmanship, 58);
        item.set_int_prop(PropertyInt::NumItemsInMaterial, 8);
        world.add_entity(item);
        world.player.inventory.insert(Guid(3));
        world
    }

    #[test]
    fn material_predicate_excludes_category_headers_and_unknown() {
        let valid: Vec<_> = (0..=MaterialType::Teak as u32)
            .filter_map(MaterialType::from_repr)
            .filter(|material| is_salvage_material(*material))
            .collect();
        // ACE MaterialSalvage and retail IsValidMaterialType contain the same concrete materials.
        assert_eq!(valid.len(), MaterialType::Teak as usize - 5);
        for header in [
            MaterialType::Unknown,
            MaterialType::Cloth,
            MaterialType::Gem,
            MaterialType::Metal,
            MaterialType::Stone,
            MaterialType::Wood,
        ] {
            assert!(!is_salvage_material(header));
        }
    }

    #[test]
    fn duplicate_batch_is_rejected_and_review_changes_with_quantity() {
        let mut world = carried_world();
        let tool = find_salvage_tool(&world, None).unwrap();
        assert!(matches!(
            world.evaluate_salvage(tool, &[Guid(3), Guid(3)]),
            SalvageEvaluation::Rejected { .. }
        ));
        let before = world.evaluate_salvage(tool, &[Guid(3)]);
        world
            .entities
            .get_mut(Guid(3))
            .unwrap()
            .set_int_prop(PropertyInt::StackSize, 2);
        assert_ne!(before, world.evaluate_salvage(tool, &[Guid(3)]));
        assert_eq!(world.iter_inventory().count(), 2);
    }

    #[test]
    fn yield_uses_ace_single_precision_before_floor_and_even_rounding() {
        // At this fractional boundary a double-precision implementation incorrectly yields two.
        assert_eq!(calc_num_units(24, 97.0 / 12.0, 0), 1);
        let input = SalvageItemInput {
            item_type: ItemType::MELEE_WEAPON,
            material_type: MaterialType::Steel,
            stack_size: 1,
            structure: 0,
            item_workmanship: 5,
            num_items_in_material: 2,
        };
        assert_eq!(get_structure(&input, skill_profile(0, 500)), 2);
    }

    #[test]
    fn reject_stale_tool_and_missing_contributors() {
        let mut world = carried_world();
        let tool = find_salvage_tool(&world, None).unwrap();
        assert!(find_salvage_tool(&world, Some(Guid(3))).is_none());
        world
            .entities
            .get_mut(Guid(3))
            .unwrap()
            .set_int_prop(PropertyInt::NumItemsInMaterial, 0);
        assert!(matches!(
            world.evaluate_salvage(tool, &[Guid(3)]),
            SalvageEvaluation::PendingDetails { .. }
        ));
        world.player.inventory.remove(&tool.guid);
        assert!(matches!(
            world.evaluate_salvage(tool, &[Guid(3)]),
            SalvageEvaluation::Rejected { .. }
        ));
    }

    fn skill_profile(salvaging_skill: u32, best_tinkering_skill: u32) -> SalvageSkillProfile {
        SalvageSkillProfile {
            salvaging_skill,
            best_tinkering_skill,
            augmentation_bonus_salvage: 0,
        }
    }

    #[test]
    fn highest_untrained_tinkering_skill_does_not_fall_back() {
        let skills = [
            Skill {
                skill_type: SkillType::ItemTinkering,
                ranks: 0,
                init: 0,
                spent_xp: 0,
                next_rank_xp: None,
                base: 300,
                current: 300,
                training: TrainingLevel::Untrained,
                trained_cost: 0,
                specialized_cost: 0,
            },
            Skill {
                skill_type: SkillType::WeaponTinkering,
                ranks: 0,
                init: 0,
                spent_xp: 0,
                next_rank_xp: None,
                base: 250,
                current: 250,
                training: TrainingLevel::Trained,
                trained_cost: 0,
                specialized_cost: 0,
            },
        ];

        assert_eq!(best_trained_tinkering_skill(skills.iter()), 0);
    }

    #[test]
    fn preview_splits_large_salvage_output_into_multiple_bags() {
        let items = vec![SalvageItemInput {
            item_type: ItemType::MISSILE_WEAPON,
            material_type: MaterialType::Steel,
            stack_size: 6,
            structure: 0,
            item_workmanship: 10,
            num_items_in_material: 1,
        }];

        let preview = predict_salvage_preview(&items, skill_profile(387, 50));

        assert_eq!(preview.item_count, 1);
        assert_eq!(preview.bags.len(), 2);
        assert_eq!(preview.bags[0].material_type, MaterialType::Steel);
        assert_eq!(preview.bags[0].units, 100);
        assert!((preview.bags[0].workmanship - 10.0).abs() < f64::EPSILON);
        assert_eq!(preview.bags[1].units, 20);
        assert!((preview.bags[1].workmanship - 10.0).abs() < f64::EPSILON);
    }

    #[test]
    fn preview_matches_ace_overage_behavior_when_combining_salvage_bags() {
        let items = vec![
            SalvageItemInput {
                item_type: ItemType::MISSILE_WEAPON,
                material_type: MaterialType::Steel,
                stack_size: 3,
                structure: 0,
                item_workmanship: 10,
                num_items_in_material: 1,
            },
            SalvageItemInput {
                item_type: ItemType::TINKERING_MATERIAL,
                material_type: MaterialType::Steel,
                stack_size: 1,
                structure: 80,
                item_workmanship: 40,
                num_items_in_material: 8,
            },
        ];

        let preview = predict_salvage_preview(&items, skill_profile(387, 0));

        // The first (non-tinkering) item yields 60 units. The tinkering
        // material then asks for 80 into a bag with 40 free.
        //
        // ACE `Player_Crafting.cs:283-291` with the DEFAULT
        // `salvage_handle_overages = false` (PropertyManager.cs:589 — "in
        // retail … the overages would be lost") returns `tryAmount` for a
        // TinkeringMaterial, so `remaining` goes straight to 0 and there is NO
        // second bag. This port used to return `amount` (the non-default
        // `true` branch) and promised a 40-unit bag the server never creates.
        assert_eq!(preview.item_count, 2);
        assert_eq!(
            preview.bags.len(),
            1,
            "ACE default salvage_handle_overages=false LOSES the overage — no \
             second bag (got {:?})",
            preview.bags
        );
        assert_eq!(preview.bags[0].units, 100);
        assert!((preview.bags[0].workmanship - (50.0 / 7.0)).abs() < 0.001);
    }

    /// NEGATIVE CONTROL for the overage rule: a NON-tinkering item must still
    /// split across bags. ACE returns `amount` (the capped value) on that
    /// branch (`Player_Crafting.cs:290-291`), so "always return try_amount"
    /// would be just as wrong as "always return amount".
    #[test]
    fn non_tinkering_overflow_still_splits_across_bags() {
        let items = vec![SalvageItemInput {
            item_type: ItemType::MISSILE_WEAPON,
            material_type: MaterialType::Steel,
            stack_size: 6,
            structure: 0,
            item_workmanship: 10,
            num_items_in_material: 1,
        }];

        let preview = predict_salvage_preview(&items, skill_profile(387, 50));
        assert_eq!(preview.bags.len(), 2);
        assert_eq!(preview.bags[0].units, 100);
        assert_eq!(preview.bags[1].units, 20);
    }

    /// Rust review 2026-08-03 — a server-sent negative `Structure` used to
    /// reinterpret as ~4.29e9 (`value as u32` in
    /// holtburger-common/src/properties/world_object.rs:135) and drive the
    /// `while remaining > 0` loop for billions of iterations against a `bags`
    /// Vec it linear-scans every pass. `SalvageItemInput::from_world_object`
    /// now narrows the raw i32 the way ACE's `ushort? Structure`
    /// (WorldObject_Properties.cs:1427-1430) does.
    ///
    /// This test asserts on `from_world_object`'s output rather than calling
    /// `predict_salvage_preview` with the unbounded value: the un-narrowed run
    /// does not fail, it HANGS, which is not something a test suite can
    /// observe safely.
    #[test]
    fn negative_wire_structure_narrows_like_ace_ushort() {
        use holtburger_common::properties::{
            WorldObjectProperties, WorldObjectPropertyAccessorsMut,
        };

        let mut props = WorldObjectProperties::default();
        props.set_int_prop(
            PropertyInt::ItemType,
            ItemType::TINKERING_MATERIAL.bits() as i32,
        );
        props.set_int_prop(PropertyInt::MaterialType, MaterialType::Steel as i32);
        props.set_int_prop(PropertyInt::ItemWorkmanship, 10);
        props.set_int_prop(PropertyInt::NumItemsInMaterial, 1);
        props.set_int_prop(PropertyInt::StackSize, 1);
        props.set_int_prop(PropertyInt::Structure, -1);

        let input = SalvageItemInput::from_world_object(&props)
            .expect("a fully populated property bag should convert");
        assert_eq!(
            input.structure, 65_535,
            "C# unchecked (ushort)(-1) == 65535; a bare `as u32` reinterpret \
             would give 4294967295 and hang predict_salvage_preview"
        );

        // A negative StackSize is likewise nonsense; it must not become ~4.29e9.
        props.set_int_prop(PropertyInt::StackSize, -1);
        let input = SalvageItemInput::from_world_object(&props)
            .expect("a fully populated property bag should convert");
        assert_eq!(input.stack_size, 1);

        // And the whole preview now terminates promptly on the worst input.
        let preview = predict_salvage_preview(
            &[SalvageItemInput {
                item_type: ItemType::TINKERING_MATERIAL,
                material_type: MaterialType::Steel,
                stack_size: 1,
                structure: 65_535,
                item_workmanship: 10,
                num_items_in_material: 1,
            }],
            skill_profile(387, 0),
        );
        assert!(preview.bags.len() <= 656, "at most ceil(65535/100) bags");
    }
}
