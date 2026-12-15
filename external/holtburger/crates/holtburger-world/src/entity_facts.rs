//! Adapted from merklejerk/holtburger c31a08cc9.
use holtburger_common::properties::{PropertyDataId, PropertyInt, WorldObjectPropertyAccessors};
use serde::{Serialize, Deserialize};
/// Server-authored inputs for UI icon composition, independent of scene appearance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityIconAppearance {
    /// Base image DID; absent when no nonzero icon is supplied.
    pub base: Option<u32>,
    /// Authored artwork above the base, excluding the server's secondary-overlay scratch value.
    pub overlay: Option<u32>,
    /// Authored artwork below the working base/effects image.
    pub underlay: Option<u32>,
    /// Complete server effects mask; presentation chooses the retail mapping.
    pub ui_effects: u32,
}

impl EntityIconAppearance {
    /// Collect lossless icon-composition inputs from any retained world-object property source.
    pub fn from_properties(object: &impl WorldObjectPropertyAccessors) -> Self {
        Self {
            base: object.get_data_prop(PropertyDataId::Icon).map(|id| id.0),
            overlay: object
                .get_data_prop(PropertyDataId::IconOverlay)
                .map(|id| id.0),
            underlay: object
                .get_data_prop(PropertyDataId::IconUnderlay)
                .map(|id| id.0),
            ui_effects: object.get_int_prop(PropertyInt::UiEffects).unwrap_or(0) as u32,
        }
    }
}

/// Public tool classification and authored template knowledge for targeted lock interactions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum LockToolFacts {
    /// Template grouping and use policy remain frontend concerns.
    Key,
    /// Authored additive template bonus; None means the WCID/property is unavailable.
    Lockpick { bonus: Option<i32> },
}

pub(crate) fn lock_tool_facts(
    flags: holtburger_common::properties::ObjectDescriptionFlag,
    item_type: Option<holtburger_common::properties::ItemType>,
    wcid: Option<u32>,
) -> Option<LockToolFacts> {
    use holtburger_common::properties::{ItemType, ObjectDescriptionFlag};
    // Server lockpick logic supplies this specific flag; it takes precedence over broad item bits.
    if flags.contains(ObjectDescriptionFlag::LOCKPICK) {
        Some(LockToolFacts::Lockpick {
            bonus: wcid.and_then(holtburger_content::lockpick_bonus),
        })
    } else if item_type.is_some_and(|kind| kind.intersects(ItemType::KEY)) {
        Some(LockToolFacts::Key)
    } else {
        None
    }
}
