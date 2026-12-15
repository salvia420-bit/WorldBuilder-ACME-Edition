use super::GameData;
use holtburger_common::Guid;
use holtburger_common::properties::{PropertyInt, WorldObjectPropertyAccessors};
use holtburger_world::context::WorldContextExt;
use holtburger_world::crafting::salvage::{
    SalvageEvaluation, SalvageSkillProfile, evaluate_salvage_batch, find_salvage_tool,
};

impl GameData {
    pub fn find_salvage_tool_guid(&self) -> Option<Guid> {
        find_salvage_tool(self, None).map(|tool| tool.guid)
    }

    pub fn is_salvage_candidate(&self, guid: Guid) -> bool {
        if self
            .trade
            .as_ref()
            .is_some_and(|trade| trade.self_side.items.contains(&guid))
        {
            return false;
        }

        WorldContextExt::is_salvage_candidate(self, guid)
    }

    pub fn review_salvage(&self, tool: Guid, items: &[Guid]) -> SalvageEvaluation {
        let Some(tool) = find_salvage_tool(self, Some(tool)) else {
            return SalvageEvaluation::Rejected {
                reason: "Carry an Ust to salvage items.".into(),
            };
        };
        let augmentation_bonus_salvage = self
            .player_guid
            .and_then(|guid| self.entities.get(&guid))
            .and_then(|entity| entity.get_int_prop(PropertyInt::AugmentationBonusSalvage))
            .unwrap_or_default()
            .max(0) as u32;

        evaluate_salvage_batch(
            self,
            SalvageSkillProfile::from_skills(self.skills.values(), augmentation_bonus_salvage),
            |g| {
                self.trade
                    .as_ref()
                    .is_some_and(|trade| trade.self_side.items.contains(&g))
            },
            tool,
            items,
        )
    }
}
