//! Live API stat contributions from merklejerk/holtburger c31a08cc9 player/stats_calc.rs.
use super::PlayerState;
use crate::enchantments::{
    EnchantmentChannel, EnchantmentKey, EnchantmentOperation, EnchantmentSelection,
};
use crate::stat_breakdown::{
    AttributeBreakdown, AttributeFormulaBreakdown, FormulaAttributeInput, ModifierBreakdown,
    ModifierContribution, SkillBonusContribution, SkillBonusSource, SkillBreakdown,
    SkillFormulaBreakdown, StatFinalization, VitalBreakdown,
};
use crate::stats;
use holtburger_common::properties::EnchantmentTypeFlags;
use holtburger_dat::file_type::SkillTable;
use holtburger_dat::file_type::skill_table::SkillFormula;

/// Server-owned skill bonuses read from the local player's integer properties.
#[derive(Debug, Clone, Copy, Default)]
pub struct SkillAugmentations {
    /// Luminance augmentation applied to every base skill.
    pub all_skills: u32,
    /// Melee-family base bonus, in ten-point increments.
    pub skilled_melee: u32,
    /// Missile-family base bonus, in ten-point increments.
    pub skilled_missile: u32,
    /// Magic-family base bonus, in ten-point increments.
    pub skilled_magic: u32,
    /// Base bonus for trained and specialized skills.
    pub enlightenment: u32,
    /// Current-only bonus applied after vitae.
    pub jack_of_all_trades: u32,
    /// Current-only bonus for specialized skills.
    pub specialized_luminance: u32,
}

/// Immutable reference data and current player modifiers needed for a skill value.
#[derive(Clone, Copy)]
pub struct SkillCalculationContext<'a> {
    pub table: &'a SkillTable,
    pub augmentations: SkillAugmentations,
    pub vitae: f32,
}

impl SkillAugmentations {
    fn base_bonuses(
        self,
        skill: stats::SkillType,
        training: stats::TrainingLevel,
    ) -> Vec<SkillBonusContribution> {
        use stats::SkillType::*;
        let group = if matches!(
            skill,
            LightWeapons
                | HeavyWeapons
                | FinesseWeapons
                | DualWield
                | TwoHandedCombat
                | Axe
                | Dagger
                | Mace
                | Spear
                | Staff
                | Sword
                | UnarmedCombat
        ) {
            Some((SkillBonusSource::SkilledMelee, self.skilled_melee * 10))
        } else if matches!(
            skill,
            MissileWeapons | Bow | Crossbow | Sling | ThrownWeapon
        ) {
            Some((SkillBonusSource::SkilledMissile, self.skilled_missile * 10))
        } else if matches!(
            skill,
            CreatureEnchantment | ItemEnchantment | LifeMagic | VoidMagic | WarMagic
        ) {
            Some((SkillBonusSource::SkilledMagic, self.skilled_magic * 10))
        } else {
            None
        };
        let mut bonuses = Vec::new();
        push_bonus(&mut bonuses, SkillBonusSource::AllSkills, self.all_skills);
        if let Some((source, value)) = group {
            push_bonus(&mut bonuses, source, value);
        }
        if matches!(
            training,
            stats::TrainingLevel::Trained | stats::TrainingLevel::Specialized
        ) {
            push_bonus(
                &mut bonuses,
                SkillBonusSource::Enlightenment,
                self.enlightenment,
            );
        }
        bonuses
    }

    fn current_bonuses(self, training: stats::TrainingLevel) -> Vec<SkillBonusContribution> {
        let mut bonuses = Vec::new();
        push_bonus(
            &mut bonuses,
            SkillBonusSource::JackOfAllTrades,
            self.jack_of_all_trades * 5,
        );
        if training == stats::TrainingLevel::Specialized {
            push_bonus(
                &mut bonuses,
                SkillBonusSource::SpecializedLuminance,
                self.specialized_luminance * 2,
            );
        }
        bonuses
    }
}

fn push_bonus(bonuses: &mut Vec<SkillBonusContribution>, source: SkillBonusSource, value: u32) {
    if value != 0 {
        bonuses.push(SkillBonusContribution { source, value });
    }
}

fn bonus_total(bonuses: &[SkillBonusContribution]) -> u32 {
    bonuses.iter().map(|bonus| bonus.value).sum()
}

fn finalize(value: f32, minimum: f32) -> StatFinalization {
    let rounded = value.round();
    StatFinalization {
        before_rounding: value,
        rounded,
        minimum,
        result: rounded.max(minimum) as u32,
    }
}

fn modifier_contribution(
    selection: EnchantmentSelection<'_>,
    operation: EnchantmentOperation,
    channel: EnchantmentChannel,
) -> ModifierContribution {
    ModifierContribution {
        operation,
        channel,
        effective: EnchantmentKey::from(selection.effective),
        overridden: selection
            .overridden
            .into_iter()
            .map(EnchantmentKey::from)
            .collect(),
        value: selection.effective.stat_mod_value,
    }
}

/// A consistent, read-only sample of the player's stat inputs for both
/// frontends. The web movement integrator continues to use its live stats.
pub struct SheetCalculations<'a> {
    player: &'a PlayerState,
    enchantments: crate::enchantments::PlayerEnchantments,
    context: SkillCalculationContext<'a>,
}

impl crate::WorldState {
    pub fn sheet_calculations(&self) -> SheetCalculations<'_> {
        let aug = self.player.stat_aug;
        let positive = |n: i32| n.max(0) as u32;
        let augmentations = SkillAugmentations {
            all_skills: positive(aug.lum_aug_all_skills),
            skilled_melee: positive(aug.aug_skilled_melee),
            skilled_missile: positive(aug.aug_skilled_missile),
            skilled_magic: positive(aug.aug_skilled_magic),
            enlightenment: positive(
                self.player_int_property(holtburger_common::properties::PropertyInt::Enlightenment)
                    .unwrap_or(0),
            ),
            jack_of_all_trades: positive(aug.jack_of_all_trades),
            specialized_luminance: positive(aug.lum_aug_skilled_spec),
        };
        SheetCalculations {
            player: &self.player,
            enchantments: self.effect_registry(),
            context: SkillCalculationContext {
                table: &self.skill_table,
                augmentations,
                vitae: self.player_vitae(),
            },
        }
    }
}

impl SheetCalculations<'_> {
    fn direct_modifiers(&self, flags: EnchantmentTypeFlags, key: u32) -> ModifierBreakdown {
        let mut result = ModifierBreakdown::default();
        for operation in [
            EnchantmentOperation::Multiplicative,
            EnchantmentOperation::Additive,
        ] {
            let operation_flag = match operation {
                EnchantmentOperation::Multiplicative => EnchantmentTypeFlags::MULTIPLICATIVE,
                EnchantmentOperation::Additive => EnchantmentTypeFlags::ADDITIVE,
                EnchantmentOperation::Other => unreachable!(),
            };
            for selection in
                self.enchantments
                    .selections_for((flags | operation_flag).bits(), key, true, false)
            {
                let contribution =
                    modifier_contribution(selection, operation, EnchantmentChannel::Ordinary);
                match operation {
                    EnchantmentOperation::Multiplicative => {
                        result.multiplier *= contribution.value;
                    }
                    EnchantmentOperation::Additive => {
                        result.additive += contribution.value;
                    }
                    EnchantmentOperation::Other => unreachable!(),
                }
                result.contributions.push(contribution);
            }
        }
        result
    }

    pub fn evaluate_attribute(&self, attr: stats::AttributeType, base: u32) -> AttributeBreakdown {
        let modifiers = self.direct_modifiers(EnchantmentTypeFlags::ATTRIBUTE, attr as u32);
        // ACE permits a minimum of one only for characters starting below ten.
        let minimum = if base >= 10 { 10.0 } else { 1.0 };
        let finalization = finalize(
            base as f32 * modifiers.multiplier + modifiers.additive,
            minimum,
        );
        AttributeBreakdown {
            modifiers,
            finalization,
        }
    }

    /// Evaluate ACE's attribute formula against base or enchanted primary attributes.
    /// The local portal-table census found only `w=0`, `x=1`, and relevant `y=1`
    /// records; ACE uses `x` as the no-formula gate and sums both named attributes.
    fn evaluate_attribute_formula(
        &self,
        formula: &SkillFormula,
    ) -> Option<AttributeFormulaBreakdown> {
        if formula.x == 0 {
            return None;
        }
        let first = stats::AttributeType::from_repr(formula.attr1)?;
        let second = if formula.attr2 == 0 {
            None
        } else {
            Some(stats::AttributeType::from_repr(formula.attr2)?)
        };
        if formula.z == 0 {
            return None;
        }
        let input = |attribute| {
            let base = self.player.get_attribute_base(attribute);
            let breakdown = self.evaluate_attribute(attribute, base);
            FormulaAttributeInput {
                attribute,
                base,
                effective: breakdown.finalization.result,
                modifiers: breakdown.modifiers.contributions,
            }
        };
        let first = input(first);
        let second = second.map(input);
        let base_sum = first.base + second.as_ref().map_or(0, |input| input.base);
        let effective_sum = first.effective + second.as_ref().map_or(0, |input| input.effective);
        let divisor = formula.z;
        let base_before_rounding = base_sum as f32 / divisor as f32;
        let effective_before_rounding = effective_sum as f32 / divisor as f32;
        Some(AttributeFormulaBreakdown {
            first,
            second,
            divisor,
            base_before_rounding,
            effective_before_rounding,
            base_result: base_before_rounding.round() as u32,
            effective_result: effective_before_rounding.round() as u32,
        })
    }

    pub fn evaluate_vital(&self, vital: &stats::Vital) -> VitalBreakdown {
        use stats::{AttributeType, VitalType};
        // The local DAT loader uses the three retail secondary formulas
        // directly. Mirror player/stats_calc.rs including gear and vitae.
        let (attr, divisor) = match vital.vital_type {
            VitalType::Health => (AttributeType::EnduranceAttr, 2),
            VitalType::Stamina => (AttributeType::EnduranceAttr, 1),
            VitalType::Mana => (AttributeType::SelfAttr, 1),
        };
        let formula = self.evaluate_attribute_formula(&SkillFormula {
            w: 0,
            x: 1,
            y: 1,
            z: divisor,
            attr1: attr as u32,
            attr2: 0,
        });
        let gear = if vital.vital_type == VitalType::Health {
            self.player.stat_aug.gear_max_health.max(0) as u32
        } else {
            0
        };
        let input =
            vital.ranks + vital.start + gear + formula.as_ref().map_or(0, |f| f.effective_result);
        let modifiers =
            self.direct_modifiers(EnchantmentTypeFlags::SECOND_ATT, vital.vital_type as u32);
        let finalization = finalize(
            input as f32 * self.context.vitae * modifiers.multiplier + modifiers.additive,
            if input >= 5 { 5.0 } else { 1.0 },
        );
        VitalBreakdown {
            formula,
            modifiers,
            finalization,
        }
    }

    pub fn evaluate_skill(&self, skill: &stats::Skill) -> SkillBreakdown {
        let (skill_type, ranks, init, training) =
            (skill.skill_type, skill.ranks, skill.init, skill.training);
        let context = self.context;
        let definition = context.table.skill_base_hash.get(&(skill_type as u32));
        let usable = matches!(
            training,
            stats::TrainingLevel::Trained | stats::TrainingLevel::Specialized
        ) || (training == stats::TrainingLevel::Untrained
            && definition.is_some_and(|record| record.min_level == 1));
        let formula = if !usable {
            SkillFormulaBreakdown::Unusable
        } else {
            definition
                .and_then(|record| self.evaluate_attribute_formula(&record.formula))
                .map(SkillFormulaBreakdown::Applied)
                .unwrap_or(SkillFormulaBreakdown::NoFormula)
        };
        let effective_formula = match &formula {
            SkillFormulaBreakdown::Applied(value) => value.effective_result,
            SkillFormulaBreakdown::NoFormula | SkillFormulaBreakdown::Unusable => 0,
        };
        let base_bonuses = context.augmentations.base_bonuses(skill_type, training);
        let current_bonuses = context.augmentations.current_bonuses(training);
        let base_bonus = bonus_total(&base_bonuses);
        let current_bonus = bonus_total(&current_bonuses);
        let effective_input = effective_formula + ranks + init + base_bonus;
        let modifiers = self.direct_modifiers(EnchantmentTypeFlags::SKILL, skill_type as u32);
        let (wide_modifiers, wide_additive_rounded) = self
            .enchantments
            .skill_wide_selections(skill_type)
            .map_or_else(
                || (Vec::new(), 0.0),
                |(channel, selections)| {
                    let contributions: Vec<_> = selections
                        .into_iter()
                        .map(|selection| {
                            modifier_contribution(
                                selection,
                                EnchantmentOperation::Additive,
                                channel,
                            )
                        })
                        .collect();
                    let rounded = contributions
                        .iter()
                        .map(|contribution| contribution.value)
                        .sum::<f32>()
                        .round_ties_even();
                    (contributions, rounded)
                },
            );
        let additive = modifiers.additive + wide_additive_rounded;
        let finalization = finalize(
            effective_input as f32 * modifiers.multiplier * context.vitae
                + current_bonus as f32
                + additive,
            0.0,
        );
        SkillBreakdown {
            formula,
            base_bonuses,
            current_bonuses,
            vitae: context.vitae,
            modifiers,
            wide_modifiers,
            wide_additive_rounded,
            finalization,
        }
    }
}
