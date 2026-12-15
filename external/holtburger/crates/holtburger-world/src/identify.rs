use crate::inspection::{GEAR_RATING_PROPERTIES, InspectionSupplement};
use holtburger_common::properties::{
    PropertyBool, PropertyDataId, PropertyFloat, PropertyInt, PropertyInt64, PropertyString,
    WorldObjectProperties,
};
use holtburger_protocol::messages::object::events::IdentifyObjectResponseEventData;
use holtburger_protocol::messages::object::types::{
    ArmorLevels, ArmorProfile, CreatureProfile, HookProfile, WeaponProfile,
};

pub(crate) struct IdentifyTarget<'a> {
    pub properties: &'a mut WorldObjectProperties,
    pub armor_profile: &'a mut Option<ArmorProfile>,
    pub creature_profile: &'a mut Option<CreatureProfile>,
    pub weapon_profile: &'a mut Option<WeaponProfile>,
    pub hook_profile: &'a mut Option<HookProfile>,
    pub armor_levels: &'a mut Option<ArmorLevels>,
    pub inspection_supplement: &'a mut Option<InspectionSupplement>,
    pub spell_book: &'a mut Vec<u32>,
    pub armor_highlight: &'a mut Option<u16>,
    pub armor_color: &'a mut Option<u16>,
    pub weapon_highlight: &'a mut Option<u16>,
    pub weapon_color: &'a mut Option<u16>,
    pub resist_highlight: &'a mut Option<u16>,
    pub resist_color: &'a mut Option<u16>,
}

pub(crate) fn apply_identify_response(
    target: IdentifyTarget<'_>,
    data: &IdentifyObjectResponseEventData,
) -> bool {
    let IdentifyTarget {
        properties,
        armor_profile,
        creature_profile,
        weapon_profile,
        hook_profile,
        armor_levels,
        inspection_supplement,
        spell_book,
        armor_highlight,
        armor_color,
        weapon_highlight,
        weapon_color,
        resist_highlight,
        resist_color,
    } = target;

    if !data.success {
        return false;
    }

    *inspection_supplement = Some(InspectionSupplement::from_response(
        &data.properties,
        data.armor_levels.as_ref(),
    ));

    clear_item_appraisal_properties(properties);
    properties.merge(data.properties.clone());
    // ACE assesses both fields (PropertyInt.cs); absent contributors mean one only
    // after this successful appraisal. Never inherit an older raw total/count pair.
    if data
        .properties
        .ints
        .get(&PropertyInt::ItemWorkmanship)
        .is_some()
    {
        let count = data
            .properties
            .ints
            .get(&PropertyInt::NumItemsInMaterial)
            .copied()
            .unwrap_or(1);
        properties
            .ints
            .insert(PropertyInt::NumItemsInMaterial, count);
    } else {
        properties.ints.0.remove(&PropertyInt::ItemWorkmanship);
        properties.ints.0.remove(&PropertyInt::NumItemsInMaterial);
    }

    // ACE AppraiseInfo.BuildProperties includes all authored assessment bools.
    // A successful full appraisal establishes absent UnlimitedUse as false (ACE's
    // WorldObject_Properties.cs default); before appraisal its absence is unknown.
    properties.bools.insert(
        PropertyBool::UnlimitedUse,
        data.properties
            .bools
            .get(&PropertyBool::UnlimitedUse)
            .copied()
            .unwrap_or(false),
    );

    // Retail behavior is to clear the appraisal profile before unpacking a new response.
    // Every successful appraisal replaces all profile blocks, spell book entries, and
    // enchantment bitfields so omitted flags (such as zeroed enchantment masks after
    // unequipping an item) do not retain stale state from an earlier appraisal.
    *armor_profile = data.armor_profile.clone();
    *creature_profile = data.creature_profile.clone();
    *weapon_profile = data.weapon_profile.clone();
    *hook_profile = data.hook_profile.clone();
    *armor_levels = data.armor_levels.clone();
    *spell_book = data.spell_book.clone();

    *armor_highlight = data.armor_highlight;
    *armor_color = data.armor_color;
    *weapon_highlight = data.weapon_highlight;
    *weapon_color = data.weapon_color;
    *resist_highlight = data.resist_highlight;
    *resist_color = data.resist_color;

    true
}

/// A successful full appraisal replaces these item facts; absence must not inherit an
/// older requirement, cost, proc, rating, or description contributor. Live property updates
/// still use the same canonical tables after this replacement.
fn clear_item_appraisal_properties(properties: &mut WorldObjectProperties) {
    properties.int64s.0.remove(&PropertyInt64::AugmentationCost);
    for key in [
        PropertyInt::WieldRequirements,
        PropertyInt::WieldSkillType,
        PropertyInt::WieldDifficulty,
        PropertyInt::WieldRequirements2,
        PropertyInt::WieldSkillType2,
        PropertyInt::WieldDifficulty2,
        PropertyInt::WieldRequirements3,
        PropertyInt::WieldSkillType3,
        PropertyInt::WieldDifficulty3,
        PropertyInt::WieldRequirements4,
        PropertyInt::WieldSkillType4,
        PropertyInt::WieldDifficulty4,
        PropertyInt::ItemDifficulty,
        PropertyInt::ItemAllegianceRankLimit,
        PropertyInt::ItemSkillLevelLimit,
        PropertyInt::AppraisalItemSkill,
        PropertyInt::ItemAttributeLimit,
        PropertyInt::ItemAttributeLevelLimit,
        PropertyInt::ItemAttribute2ndLimit,
        PropertyInt::ItemAttribute2ndLevelLimit,
        PropertyInt::UseRequiresSkill,
        PropertyInt::UseRequiresSkillLevel,
        PropertyInt::UseRequiresSkillSpec,
        PropertyInt::UseRequiresLevel,
        PropertyInt::HeritageGroup,
        PropertyInt::HeritageSpecificArmor,
        PropertyInt::EquipmentSetId,
        PropertyInt::MinLevel,
        PropertyInt::MaxLevel,
        PropertyInt::Lifespan,
        PropertyInt::RemainingLifespan,
        PropertyInt::GemCount,
        PropertyInt::GemType,
    ]
    .iter()
    .chain(GEAR_RATING_PROPERTIES.iter().map(|(key, _)| key))
    {
        properties.ints.0.remove(key);
    }
    for key in [
        PropertyBool::AppraisalHasAllowedWielder,
        PropertyBool::AppraisalHasAllowedActivator,
        PropertyBool::Dyable,
    ] {
        properties.bools.0.remove(&key);
    }
    for key in [
        PropertyDataId::ItemSpecializedOnly,
        PropertyDataId::ProcSpell,
    ] {
        properties.dids.0.remove(&key);
    }
    for key in [
        PropertyFloat::ItemEfficiency,
        PropertyFloat::ManaStoneDestroyChance,
    ] {
        properties.floats.0.remove(&key);
    }
    for key in [
        PropertyString::CraftsmanName,
        PropertyString::TinkerName,
        PropertyString::ImbuerName,
        PropertyString::GearPlatingName,
    ] {
        properties.strings.0.remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use holtburger_protocol::messages::object::events::IdentifyResponseFlags;
    use holtburger_common::Guid;
    use holtburger_protocol::messages::object::types::{CreatureAttributes, CreatureProfileFlags};

    fn creature_profile(health: u32, health_max: u32, strength: Option<u32>) -> CreatureProfile {
        CreatureProfile {
            flags: if strength.is_some() {
                CreatureProfileFlags::SHOW_ATTRIBUTES
            } else {
                CreatureProfileFlags::empty()
            },
            health,
            health_max,
            attributes: strength.map(|strength| CreatureAttributes {
                strength,
                endurance: 0,
                quickness: 0,
                coordination: 0,
                focus: 0,
                self_attr: 0,
                stamina: 0,
                mana: 0,
                stamina_max: 0,
                mana_max: 0,
            }),
            buffs: None,
        }
    }

    fn response(success: bool, profile: CreatureProfile) -> IdentifyObjectResponseEventData {
        IdentifyObjectResponseEventData {
            object_guid: Guid(0x8000_0042),
            flags: IdentifyResponseFlags::CREATURE_PROFILE,
            success,
            properties: WorldObjectProperties::default(),
            spell_book: Vec::new(),
            armor_profile: None,
            creature_profile: Some(profile),
            weapon_profile: None,
            hook_profile: None,
            armor_highlight: None,
            armor_color: None,
            weapon_highlight: None,
            weapon_color: None,
            resist_highlight: None,
            resist_color: None,
            armor_levels: None,
        }
    }

    /// enchstats-4 (2026-10-08): a FAILED assess carries an attribute-less
    /// creature profile (ACE `CreatureProfile(creature, success = false)`).
    /// It must not wipe the profile a successful assess merged earlier — the
    /// wasm layer ships it separately as `failedCreatureProfile` for retail's
    /// degraded view instead.
    #[test]
    fn failed_identify_keeps_merged_creature_profile() {
        let mut properties = WorldObjectProperties::default();
        let mut armor_profile = None;
        let mut creature = None;
        let mut weapon_profile = None;
        let mut hook_profile = None;
        let mut armor_levels = None;
        let mut spell_book = Vec::new();
        let (mut ah, mut ac, mut wh, mut wc, mut rh, mut rc) = (None, None, None, None, None, None);
        macro_rules! target {
            () => {
                IdentifyTarget {
                    inspection_supplement: &mut None,
                    properties: &mut properties,
                    armor_profile: &mut armor_profile,
                    creature_profile: &mut creature,
                    weapon_profile: &mut weapon_profile,
                    hook_profile: &mut hook_profile,
                    armor_levels: &mut armor_levels,
                    spell_book: &mut spell_book,
                    armor_highlight: &mut ah,
                    armor_color: &mut ac,
                    weapon_highlight: &mut wh,
                    weapon_color: &mut wc,
                    resist_highlight: &mut rh,
                    resist_color: &mut rc,
                }
            };
        }

        assert!(apply_identify_response(
            target!(),
            &response(true, creature_profile(70, 70, Some(55)))
        ));
        assert_eq!(creature.as_ref().map(|p| p.health), Some(70));

        assert!(!apply_identify_response(
            target!(),
            &response(false, creature_profile(4, 7, None))
        ));
        let kept = creature.as_ref().expect("merged profile survives");
        assert_eq!((kept.health, kept.health_max), (70, 70));
        assert_eq!(kept.attributes.as_ref().map(|a| a.strength), Some(55));
    }
}
