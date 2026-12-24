//! Session-scoped admission for character advancement requests.
//!
//! A guard suppresses a second request for the same target state. It is not a
//! transaction receipt: only server-authored training/rank/XP changes release it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};

use holtburger_common::Guid;
use holtburger_world::WorldState;
use holtburger_world::progression::{
    ProgressionIntent, ProgressionQuote, ProgressionTargetState, ProgressionUnavailable, StatTarget,
};
use serde::{Deserialize, Serialize};

static NEXT_SCOPE_ID: AtomicU32 = AtomicU32::new(1);

fn next_scope_id() -> u32 {
    let id = NEXT_SCOPE_ID.fetch_add(1, Ordering::Relaxed);
    assert_ne!(id, 0, "progression quote scope identity exhausted");
    id
}

/// A world quote bound to one character-entry scope and its reference data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientProgressionQuote {
    /// Identity replaced on reconnect, character change, or world re-entry.
    pub scope_id: u32,
    /// Exact world consequence displayed to the player.
    pub quote: ProgressionQuote,
}

/// Why a quote cannot currently be offered for one intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClientProgressionUnavailable {
    /// Character description or active world entry is not complete.
    CharacterNotReady,
    /// An earlier spend against these target fields awaits an authoritative change.
    AwaitingTargetUpdate,
    /// World facts or resources make this intent unavailable.
    World(ProgressionUnavailable),
}

/// One requested intent and its current quote or typed unavailable reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientProgressionEvaluation {
    /// Intent supplied by the frontend, returned even for unavailable quotes.
    pub intent: ProgressionIntent,
    /// Current shared evaluation within the active character-entry scope.
    pub result: Result<ClientProgressionQuote, ClientProgressionUnavailable>,
}

/// Why a previously displayed quote cannot be submitted now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClientProgressionRejection {
    /// No fully described in-world character may spend resources now.
    CharacterNotReady,
    /// Quote came from a retired character-entry scope.
    WrongScope,
    /// Quote belongs to a different or no longer active character.
    WrongCharacter,
    /// A request for these target fields was already sent.
    AwaitingTargetUpdate,
    /// Current world facts no longer permit this intent.
    Unavailable(ProgressionUnavailable),
    /// Its spend, resulting rank, balance, or target fields changed.
    StaleQuote,
}

impl From<ClientProgressionUnavailable> for ClientProgressionRejection {
    fn from(value: ClientProgressionUnavailable) -> Self {
        match value {
            ClientProgressionUnavailable::CharacterNotReady => Self::CharacterNotReady,
            ClientProgressionUnavailable::AwaitingTargetUpdate => Self::AwaitingTargetUpdate,
            ClientProgressionUnavailable::World(reason) => Self::Unavailable(reason),
        }
    }
}

/// Local dispatch feedback; `Submitted` never claims server purchase success.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClientProgressionFeedback {
    Submitted {
        /// Target whose existing state is now guarded against repeat sends.
        target: StatTarget,
    },
    Rejected {
        /// Requested advancement that was not sent.
        intent: ProgressionIntent,
        /// Current reason it was rejected locally.
        reason: ClientProgressionRejection,
    },
    DispatchFailed {
        /// Attempted advancement whose transport outcome is ambiguous.
        intent: ProgressionIntent,
        /// Underlying session send error for user-visible reporting.
        message: String,
    },
}

/// One character-entry scope's independent target guards and quote identity.
#[derive(Debug)]
pub struct ProgressionState {
    scope_id: u32,
    character: Guid,
    pending: HashMap<StatTarget, ProgressionTargetState>,
    // Current health, mana and stamina change frequently without affecting prices.
    published_vitals: HashMap<holtburger_world::stats::VitalType, (u32, u32)>,
}

impl Default for ProgressionState {
    fn default() -> Self {
        Self {
            scope_id: next_scope_id(),
            character: Guid::NULL,
            pending: HashMap::new(),
            published_vitals: HashMap::new(),
        }
    }
}

impl ProgressionState {
    /// Clear submissions at a character-entry boundary before the old world is replaced.
    pub fn clear(&mut self) -> bool {
        let changed = !self.pending.is_empty();
        self.pending.clear();
        self.published_vitals.clear();
        self.character = Guid::NULL;
        self.scope_id = next_scope_id();
        changed
    }

    /// Release only guards whose target fields or character changed authoritatively.
    pub fn reconcile(&mut self, world: &WorldState) -> bool {
        if self.character != world.player.guid {
            let changed = !self.pending.is_empty();
            self.pending.clear();
            self.character = world.player.guid;
            self.scope_id = next_scope_id();
            return changed;
        }
        let before = self.pending.len();
        self.pending.retain(|target, submitted| {
            world.progression_target_state(*target) == Some(*submitted)
        });
        self.pending.len() != before
    }

    /// Return currently guarded targets in stable type/identifier order.
    pub fn guarded_targets(&self, world: &WorldState) -> Vec<StatTarget> {
        let mut targets: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(target, submitted)| {
                (self.character == world.player.guid
                    && world.progression_target_state(*target) == Some(*submitted))
                .then_some(*target)
            })
            .collect();
        targets.sort_by_key(|target| match target {
            StatTarget::Attribute(value) => (0, *value as u32),
            StatTarget::Vital(value) => (1, *value as u32),
            StatTarget::Skill(value) => (2, *value as u32),
        });
        targets
    }

    /// Quote against current authority, suppressing a target already awaiting an update.
    pub fn quote(
        &mut self,
        world: &WorldState,
        intent: ProgressionIntent,
    ) -> Result<ClientProgressionQuote, ClientProgressionUnavailable> {
        self.reconcile(world);
        let target = intent.target();
        if self.pending.contains_key(&target) {
            return Err(ClientProgressionUnavailable::AwaitingTargetUpdate);
        }
        let quote = world
            .evaluate_progression(intent)
            .map_err(ClientProgressionUnavailable::World)?;
        Ok(ClientProgressionQuote {
            scope_id: self.scope_id,
            quote,
        })
    }

    /// Re-evaluate the exact displayed consequence before dispatch.
    pub fn validate(
        &mut self,
        world: &WorldState,
        submitted: ClientProgressionQuote,
    ) -> Result<ProgressionQuote, ClientProgressionRejection> {
        use ClientProgressionRejection as Rejection;
        self.reconcile(world);
        if submitted.scope_id != self.scope_id {
            return Err(Rejection::WrongScope);
        }
        if submitted.quote.character != world.player.guid || world.player.guid == Guid::NULL {
            return Err(Rejection::WrongCharacter);
        }
        let target = submitted.quote.intent.target();
        if self.pending.contains_key(&target) {
            return Err(Rejection::AwaitingTargetUpdate);
        }
        let current = world
            .evaluate_progression(submitted.quote.intent)
            .map_err(Rejection::Unavailable)?;
        if submitted.quote != current {
            return Err(Rejection::StaleQuote);
        }
        Ok(current)
    }

    /// Claim one target state immediately before the wire action is attempted.
    pub fn guard(&mut self, quote: ProgressionQuote) {
        self.character = quote.character;
        self.pending
            .insert(quote.intent.target(), quote.target_state);
    }
}

/// The character panel offers a single action per row. Full/multi-rank
/// clients submit an explicit quote through the same admission path.
pub type ProgressionRows = HashMap<StatTarget, ClientProgressionEvaluation>;

impl ProgressionState {
    pub(super) fn vital_changed(&self, vital: &holtburger_world::stats::Vital) -> bool {
        self.published_vitals.get(&vital.vital_type) != Some(&(vital.ranks, vital.spent_xp))
    }

    fn panel_rows(&mut self, world: &WorldState) -> ProgressionRows {
        use holtburger_world::stats::TrainingLevel;
        self.reconcile(world);
        let player = &world.player;
        self.published_vitals.clear();
        self.published_vitals.extend(
            player
                .vitals
                .iter()
                .map(|(&key, vital)| (key, (vital.ranks, vital.spent_xp))),
        );
        let targets = player
            .attributes
            .keys()
            .copied()
            .map(StatTarget::Attribute)
            .chain(player.vitals.keys().copied().map(StatTarget::Vital))
            .chain(player.skills.keys().copied().map(StatTarget::Skill));
        targets
            .map(|target| {
                let intent = match target {
                    StatTarget::Skill(skill)
                        if player.skills[&skill].training == TrainingLevel::Untrained =>
                    {
                        ProgressionIntent::Train { skill }
                    }
                    _ => ProgressionIntent::Raise { target, ranks: 1 },
                };
                let result = if self.pending.contains_key(&target) {
                    Err(ClientProgressionUnavailable::AwaitingTargetUpdate)
                } else {
                    world
                        .evaluate_progression(intent)
                        .map(|quote| ClientProgressionQuote {
                            scope_id: self.scope_id,
                            quote,
                        })
                        .map_err(ClientProgressionUnavailable::World)
                };
                (target, ClientProgressionEvaluation { intent, result })
            })
            .collect()
    }
}

impl super::ClientRuntime {
    pub(super) fn emit_progression_rows(&mut self) {
        if self.state != super::ClientState::InWorld {
            return;
        }
        let rows = self.progression.panel_rows(&self.world);
        let _ = self
            .client_view_event_tx
            .send(super::ClientViewEvent::PlayerProgressionUpdated {
                rows: std::sync::Arc::new(rows),
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use holtburger_common::position::WorldPosition;
    use holtburger_common::properties::{PropertyInt64, WorldObjectPropertyAccessorsMut};
    use holtburger_dat::file_type::XpTable;
    use holtburger_world::stats::{Attribute, AttributeType, Skill, SkillType, TrainingLevel};
    use std::sync::Arc;

    fn world_with_two_attributes() -> WorldState {
        let mut world = WorldState::synthetic();
        world.seed_local_player_entity(Guid(0x5000_0001), "Player", WorldPosition::default());
        world
            .player_entity_mut()
            .expect("seeded player")
            .properties
            .set_int64_prop(PropertyInt64::AvailableExperience, 500);
        world.xp_table = Arc::new(XpTable {
            attribute_xp_list: vec![0, 100, 300, 600],
            ..XpTable::default()
        });
        for attribute in [AttributeType::StrengthAttr, AttributeType::EnduranceAttr] {
            world.player.attributes.insert(
                attribute,
                Attribute {
                    attr_type: attribute,
                    ranks: 1,
                    start: 10,
                    spent_xp: 100,
                    next_rank_xp: Some(300),
                    base: 11,
                    current: 11,
                },
            );
        }
        world
    }

    fn raise(attribute: AttributeType) -> ProgressionIntent {
        ProgressionIntent::Raise {
            target: StatTarget::Attribute(attribute),
            ranks: 1,
        }
    }

    #[test]
    fn same_target_waits_for_target_change_while_other_targets_remain_available() {
        let mut world = world_with_two_attributes();
        let mut state = ProgressionState::default();
        let strength = raise(AttributeType::StrengthAttr);
        let endurance = raise(AttributeType::EnduranceAttr);
        let quote = state.quote(&world, strength).unwrap();
        let validated = state.validate(&world, quote).unwrap();
        state.guard(validated);

        assert_eq!(
            state.quote(&world, strength),
            Err(ClientProgressionUnavailable::AwaitingTargetUpdate)
        );
        assert_eq!(
            state.quote(
                &world,
                ProgressionIntent::Raise {
                    target: strength.target(),
                    ranks: 10,
                },
            ),
            Err(ClientProgressionUnavailable::AwaitingTargetUpdate)
        );
        assert_eq!(
            state.validate(&world, quote),
            Err(ClientProgressionRejection::AwaitingTargetUpdate)
        );
        assert!(state.quote(&world, endurance).is_ok());

        world
            .player_entity_mut()
            .unwrap()
            .properties
            .set_int64_prop(PropertyInt64::AvailableExperience, 300);
        assert!(!state.reconcile(&world));
        assert_eq!(state.guarded_targets(&world), vec![strength.target()]);

        let attribute = world
            .player
            .attributes
            .get_mut(&AttributeType::StrengthAttr)
            .unwrap();
        attribute.current = 15;
        assert!(!state.reconcile(&world));
        assert_eq!(state.guarded_targets(&world), vec![strength.target()]);

        world
            .player
            .attributes
            .get_mut(&AttributeType::StrengthAttr)
            .unwrap()
            .spent_xp = 150;
        assert!(state.reconcile(&world));
        assert!(state.guarded_targets(&world).is_empty());

        let renewed = state.quote(&world, strength).unwrap();
        state.guard(renewed.quote);
        let attribute = world
            .player
            .attributes
            .get_mut(&AttributeType::StrengthAttr)
            .unwrap();
        attribute.ranks = 2;
        attribute.spent_xp = 300;
        assert!(state.reconcile(&world));
        assert!(state.guarded_targets(&world).is_empty());
        assert!(state.quote(&world, strength).is_ok());
    }

    #[test]
    fn balance_and_character_entry_changes_invalidate_a_displayed_quote() {
        let mut world = world_with_two_attributes();
        let mut state = ProgressionState::default();
        let intent = raise(AttributeType::StrengthAttr);
        let quote = state.quote(&world, intent).unwrap();
        world
            .player_entity_mut()
            .unwrap()
            .properties
            .set_int64_prop(PropertyInt64::AvailableExperience, 400);
        assert_eq!(
            state.validate(&world, quote),
            Err(ClientProgressionRejection::StaleQuote)
        );

        let retired_quote = ProgressionState::default().quote(&world, intent).unwrap();
        assert_eq!(
            state.validate(&world, retired_quote),
            Err(ClientProgressionRejection::WrongScope)
        );
        let current_quote = state.quote(&world, intent).unwrap();
        state.clear();
        assert_eq!(
            state.validate(&world, current_quote),
            Err(ClientProgressionRejection::WrongScope)
        );
        let current_quote = state.quote(&world, intent).unwrap();
        world.seed_local_player_entity(Guid(0x5000_0002), "Replacement", WorldPosition::default());
        assert_eq!(
            state.validate(&world, current_quote),
            Err(ClientProgressionRejection::WrongScope)
        );
    }

    #[tokio::test]
    async fn progression_dispatch_rechecks_and_claims_only_one_target() {
        use crate::client::{ClientCommand, ClientState, ClientViewEvent, builder};
        use ClientProgressionFeedback as Feedback;
        // build_test_client uses Session::new_test and MockTransport.
        let mut client = builder::build_test_client(ClientState::InWorld);
        client.world = world_with_two_attributes();
        let mut events = client.subscribe_client_view_events();
        client.emit_progression_rows();
        let ClientViewEvent::PlayerProgressionUpdated { rows } = events.try_recv().unwrap() else {
            panic!()
        };
        let target = StatTarget::Attribute(AttributeType::StrengthAttr);
        let other = StatTarget::Attribute(AttributeType::EnduranceAttr);
        let submitted = rows[&target].result.unwrap();
        assert_eq!(submitted.quote.xp_spent, 200);
        let mut altered = submitted;
        altered.quote.xp_spent -= 1;
        client
            .handle_command(ClientCommand::SubmitProgression(altered))
            .await
            .unwrap();
        assert!(matches!(
            events.try_recv(),
            Ok(ClientViewEvent::PlayerProgressionUpdated { .. })
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(ClientViewEvent::ProgressionFeedback(Feedback::Rejected {
                reason: ClientProgressionRejection::StaleQuote,
                ..
            }))
        ));
        assert!(client.progression.guarded_targets(&client.world).is_empty());

        for duplicate in [false, true] {
            client
                .handle_command(ClientCommand::SubmitProgression(submitted))
                .await
                .unwrap();
            let ClientViewEvent::PlayerProgressionUpdated { rows } = events.try_recv().unwrap()
            else {
                panic!()
            };
            assert_eq!(
                rows[&target].result,
                Err(ClientProgressionUnavailable::AwaitingTargetUpdate)
            );
            assert!(rows[&other].result.is_ok());
            let ClientViewEvent::ProgressionFeedback(feedback) = events.try_recv().unwrap() else {
                panic!()
            };
            if duplicate {
                assert!(matches!(
                    feedback,
                    Feedback::Rejected {
                        reason: ClientProgressionRejection::AwaitingTargetUpdate,
                        ..
                    }
                ));
            } else {
                assert_eq!(feedback, Feedback::Submitted { target });
            }
        }
        assert_eq!(client.world.get_level_info().unspent_xp, 500);
        client.state = ClientState::EnteringWorld;
        client.send_status_event();
        client.state = ClientState::InWorld;
        client.send_status_event();
        assert_eq!(
            client.progression.validate(&client.world, submitted),
            Err(ClientProgressionRejection::WrongScope)
        );
    }

    #[test]
    fn progression_regeneration_does_not_unlock_or_requote_a_vital() {
        use holtburger_world::stats::{Vital, VitalType};
        let mut world = world_with_two_attributes();
        let mut state = ProgressionState::default();
        let target = StatTarget::Vital(VitalType::Health);
        Arc::make_mut(&mut world.xp_table).vital_xp_list = vec![0, 125, 375];
        world.player.vitals.insert(
            VitalType::Health,
            Vital {
                vital_type: VitalType::Health,
                ranks: 0,
                start: 0,
                spent_xp: 25,
                next_rank_xp: Some(125),
                current: 8,
                base: 20,
                buffed_max: 20,
            },
        );
        let quote = state.panel_rows(&world)[&target].result.unwrap();
        assert_eq!(quote.quote.xp_spent, 100);
        state.guard(quote.quote);
        let vital = world.player.vitals.get_mut(&VitalType::Health).unwrap();
        vital.current = 18;
        assert!(!state.vital_changed(vital));
        assert_eq!(
            state.panel_rows(&world)[&target].result,
            Err(ClientProgressionUnavailable::AwaitingTargetUpdate)
        );
        let vital = world.player.vitals.get_mut(&VitalType::Health).unwrap();
        vital.spent_xp = 125;
        vital.ranks = 1;
        assert!(state.vital_changed(vital));
        assert_eq!(
            state.panel_rows(&world)[&target]
                .result
                .unwrap()
                .quote
                .xp_spent,
            250
        );
    }

    #[test]
    fn training_state_change_releases_only_its_skill_guard() {
        let mut world = world_with_two_attributes();
        let skill = SkillType::MeleeDefense;
        world.player.skills.insert(
            skill,
            Skill {
                skill_type: skill,
                ranks: 0,
                init: 0,
                spent_xp: 0,
                next_rank_xp: None,
                base: 0,
                current: 0,
                training: TrainingLevel::Untrained,
                trained_cost: 2,
                specialized_cost: 4,
            },
        );
        let target = StatTarget::Skill(skill);
        let mut state = ProgressionState::default();
        let mut submitted = state
            .quote(&world, raise(AttributeType::StrengthAttr))
            .unwrap()
            .quote;
        submitted.intent = ProgressionIntent::Train { skill };
        submitted.target_state = world.progression_target_state(target).unwrap();
        state.guard(submitted);

        world.player.skills.get_mut(&skill).unwrap().current = 5;
        assert!(!state.reconcile(&world));
        assert_eq!(state.guarded_targets(&world), vec![target]);
        world.player.skills.get_mut(&skill).unwrap().training = TrainingLevel::Trained;
        assert!(state.reconcile(&world));
        assert!(state.guarded_targets(&world).is_empty());
    }
}
