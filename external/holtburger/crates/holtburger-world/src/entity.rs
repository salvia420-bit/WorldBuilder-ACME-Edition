use crate::book::BookData;
use crate::hydration::WorldObjectPropertiesHydrationExt;
use crate::identify::{self, IdentifyTarget};
use holtburger_common::position::WorldPosition;
use holtburger_common::properties::{
    HasProperties, HasPropertiesMut, ObjectDescriptionFlag, PhysicsState, PropertyDataId,
    PropertyInstanceId, PropertyInt, PropertyString, PropertyUpdate, WeenieHeaderFlag,
    WeenieHeaderFlag2, WorldObjectProperties, WorldObjectPropertyAccessorsMut,
};
use holtburger_common::sequence::is_newer_u16;
use holtburger_common::{Guid, Vector3};
use holtburger_protocol::messages::MovementType;
use holtburger_protocol::messages::movement::messages::motion::{
    MoveToObject, MoveToPosition, MovementInvalid, TurnToHeading, TurnToObject,
};
use holtburger_protocol::messages::movement::{
    InterpretedMotionCommand, MotionItem, MotionStance, MovementEventData, MovementTypeData,
};
use holtburger_protocol::messages::object::events::IdentifyObjectResponseEventData;
use holtburger_protocol::messages::object::messages::description::ObjectDescriptionData;
use holtburger_protocol::messages::object::types::{
    ArmorLevels, ArmorProfile, CreatureProfile, HookProfile, WeaponProfile,
};
use holtburger_protocol::traits::ProtocolUnpack;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EntityMotionSnapshot {
    pub current_style: Option<MotionStance>,
    pub forward_command: Option<InterpretedMotionCommand>,
    pub sidestep_command: Option<InterpretedMotionCommand>,
    pub turn_command: Option<InterpretedMotionCommand>,
    pub forward_speed: Option<OrderedMotionSpeed>,
    pub sidestep_speed: Option<OrderedMotionSpeed>,
    pub turn_speed: Option<OrderedMotionSpeed>,
    pub directive: Option<EntityMotionDirective>,
    /// Wave 2 (2026-06-08) — the FIRST (wire-order) Action-class command
    /// from the `UpdateMotion` action `commands` list, **already expanded
    /// to its full 32-bit `MotionCommand`** via
    /// [`crate::player::expand_motion_command_low16`]. This is the swing
    /// (B10 creature attacks) / eat-drink (B6) one-shot that rides in the
    /// action command list, distinct from the forward/sidestep/turn
    /// locomotion axes. `None` when the movement event carries no Action-
    /// class command. The renderer routes this through its one-shot link
    /// overlay (LoopOnce), never as a locomotion cycle.
    pub action_command: Option<u32>,
    /// 15-bit per-object action sequence (`MotionItem::sequence()`) of
    /// [`Self::action_command`], for the renderer's stamp-dedup (a
    /// repeated `UpdateMotion` carrying the same swing must not replay).
    /// `None` when no action command is present.
    pub action_sequence: Option<u16>,
    /// Per-motion playback speed (`MotionItem::speed`) of
    /// [`Self::action_command`], so a hasted/slowed swing or eat plays at
    /// the right tempo. `None` when no action command is present.
    pub action_speed: Option<OrderedMotionSpeed>,
    /// A3-D3-4 (2026-06-12) — the case-0 `motion_flags & 0x02`
    /// StandingLongJump bit (retail `word & 0x200` →
    /// `motion_interpreter->standing_longjump`, acclient.c:339560;
    /// decode already present at motion.rs:65-67 / entity.rs
    /// `from_object_description`). Set ONLY for `MovementType::Invalid`
    /// events (retail consumes it in case 0 alone); additive —
    /// `Default = false` keeps every pre-D3 snapshot byte-identical.
    /// Completes the G-7/F1-6 wire side: remote rigs can pose the
    /// standstill charge, and the local jump gates may consult it.
    pub standing_longjump: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct OrderedMotionSpeed(u32);

impl OrderedMotionSpeed {
    pub fn from_f32(value: f32) -> Option<Self> {
        value.is_finite().then_some(Self(value.to_bits()))
    }

    pub const fn to_f32(self) -> f32 {
        f32::from_bits(self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntityMotionDirective {
    TurnToHeading {
        desired_heading: OrderedMotionSpeed,
        speed: OrderedMotionSpeed,
    },
    TurnToObject {
        target: Guid,
        desired_heading: Option<OrderedMotionSpeed>,
        speed: OrderedMotionSpeed,
    },
}

impl EntityMotionSnapshot {
    pub fn motion_command(self) -> Option<InterpretedMotionCommand> {
        self.forward_command
            .or(self.sidestep_command)
            .or(self.turn_command)
    }

    /// Wave 2 (2026-06-08) — pull the FIRST Action-class command out of
    /// an `UpdateMotion` action `commands` list and return it expanded to
    /// its full 32-bit `MotionCommand`, with its 15-bit sequence + speed.
    ///
    /// "Action class" means the expanded value carries the attack
    /// (`0x10000000`) or use/emote (`0x40000000`) class bit — i.e. a swing
    /// (B10), an eat/drink (B6), or a gesture, NOT a locomotion cycle.
    /// Locomotion commands (Walk/Run/Stop/Ready/turn/sidestep) ride the
    /// dedicated forward/sidestep/turn axes, so we deliberately ignore any
    /// non-Action entry here to avoid double-driving the gait.
    ///
    /// "First" = wire order, i.e. the head of the list as ACE packed it.
    /// HANDOFF-1070-vistest-2026-08-01 §A6 — this used to pick the NEWEST
    /// item (highest 15-bit sequence under `is_newer_u16`), which is fine
    /// for the single-item lists vanilla ACE packs for a swing/eat but is
    /// BACKWARDS for the one case that packs several: a PK/PKLite
    /// ("FastTick") caster's multi-scarab windup. ACE builds that list by
    /// iterating `spell.Formula.WindupGestures` in formula order
    /// (`Player_Magic.cs:623-645` → `WorldObject_Networking.cs:1231-1273`
    /// `EnqueueMotionAction`) and stamps each `MotionItem` with the NEXT
    /// motion sequence at write time (`MotionItem.cs` `PackedCommandExtensions
    /// .Write` → `GetNextSequence(SequenceType.Motion)`), so wire order is
    /// ascending-by-sequence and "newest" == the LAST scarab. The renderer
    /// plays this one on the main `KIND_MOTION_ACTION` path and FIFO-plays
    /// the remaining items off the `pollMotionActions` side-channel
    /// AFTERWARDS, so picking the newest inverted the run to last-then-
    /// first-second-third. Taking the head keeps the whole run in retail
    /// order (first scarab raises first). Single-item lists — every swing,
    /// eat, emote — are unaffected: first == newest when there is only one.
    fn first_action_command(commands: &[MotionItem]) -> Option<(u32, u16, f32)> {
        for item in commands {
            // Expand the low-16 to its full 32-bit value and keep it only
            // if it lands in an Action class (attack / use-emote). A miss
            // (None) is a command we don't model — skip it rather than
            // mis-driving the rig with a half-formed key.
            let Some(full) = crate::player::expand_motion_command_low16(item.command.raw()) else {
                continue;
            };
            // Keep it ONLY if it is a GENUINE one-shot action — an attack
            // swing (class 0x10, e.g. SlashHigh 0x1000005B / B10) or a
            // narrow USE command (class 0x40, low-16 0x16..0x1D, e.g. Eat
            // 0x4000001A / B6). The 0x40 class ALSO carries non-action
            // STATE commands (Stop 0x40000004, Fallen 0x40000008, Dead
            // 0x40000011, Falling 0x40000015) and aim/magic-gesture
            // substates — surfacing those here would drive the LOCAL
            // player's predicted gait off `KIND_MOTION_ACTION` (which has
            // NO local-guid skip) = the C1/B9 regression. The shared
            // `is_action_motion_command` predicate is the SINGLE source of
            // truth for "is an action", reused by every surfacing path.
            if !crate::player::is_action_motion_command(full) {
                continue;
            }
            // Head of the run wins — see the §A6 note above.
            return Some((full, item.sequence(), item.speed));
        }
        None
    }

    pub fn from_movement_event(data: &MovementEventData) -> Option<Self> {
        let mut snapshot = Self {
            current_style: MotionStance::from_interpreted(data.current_style),
            // A3-D3-4: case-0 only — types 1-5 share the (empty)
            // `Invalid` data variant but retail reads the bit in case 0
            // alone (acclient.c:339560).
            standing_longjump: data.movement_type == MovementType::Invalid
                && data.motion_flags & 0x02 != 0,
            ..Self::default()
        };

        if let MovementTypeData::Invalid(invalid) = &data.data {
            // Wave 2 (2026-06-08, C4): surface the Action-class command
            // list for EVERY movement-type variant that carries an
            // `InterpretedMotionState` on the wire — so a creature swinging
            // (B10) or a local eat (B6) is not dropped. In this fork's wire
            // model the action `commands` list lives ONLY in the
            // `InterpretedMotionState` body, which (per
            // `MovementEventData::unpack` / ACE
            // `MovementManager.unpack_movement` `case 0`) is carried solely
            // by `MovementType::Invalid`. The server-pathed `MoveToObject`
            // / `MoveToPosition` / `TurnTo*` envelopes carry no command
            // list, so there is nothing to surface for them; the "attack
            // while moving" case arrives as a separate `Invalid`
            // `UpdateMotion` whose `commands` we read here. If a future
            // wire revision attaches a command list to another variant,
            // extend this match alongside it.
            if let Some((full, seq, speed)) = Self::first_action_command(&invalid.state.commands) {
                snapshot.action_command = Some(full);
                snapshot.action_sequence = Some(seq);
                snapshot.action_speed = OrderedMotionSpeed::from_f32(speed);
            } else if let Some(forward) = invalid.state.forward_command
                && let Some(full) = crate::player::expand_motion_command_low16(forward.raw())
                && crate::player::is_action_motion_command(full)
            {
                // Wave 2 (2026-06-08, review B6) — Eat 0x4000001A / Drink
                // 0x4000001B carry the `CommandMask.SubState` (0x40000000)
                // bit, NOT the Action (0x10000000) bit, so on a stock ACE
                // server the eat path (`Player_Use.ApplyConsumable` ->
                // `EnqueueMotion_Force(NonCombat, Eat)` ->
                // `BroadcastMovement` `SetForwardCommand`) lands the eat in
                // the wire `forward_command` slot, NOT the `commands`
                // action list. Surface it here as the one-shot action so
                // B6 (the local player eating) actually fires. The SAME
                // narrow `is_action_motion_command` predicate guarantees
                // only the genuine use range is picked up — locomotion
                // (RunForward/WalkForward), stance (Ready/Crouch/Sit/Sleep),
                // and state (Stop/Fallen/Dead/Falling) flow through the
                // locomotion axis below, never onto the action overlay.
                //
                // No per-item stamp exists on `forward_command`, so we
                // dedup on the per-broadcast `movement_sequence` (the u16
                // ACE bumps each `UpdateMotion`). The lib.rs emit SUPPRESSES
                // this same use-command from the `KIND_MOTION` locomotion
                // `motion_command` so it plays on `KIND_MOTION_ACTION` ONLY
                // (no double-play for remote players, who DO drive their
                // gait off the server echo).
                snapshot.action_command = Some(full);
                snapshot.action_sequence = Some(data.movement_sequence);
                snapshot.action_speed = invalid
                    .state
                    .forward_speed
                    .and_then(OrderedMotionSpeed::from_f32);
            }
            if let Some(style) = invalid
                .state
                .current_style
                .and_then(MotionStance::from_interpreted)
            {
                snapshot.current_style = Some(style);
            }
            snapshot.forward_command = invalid.state.forward_command;
            snapshot.sidestep_command = invalid.state.sidestep_command;
            snapshot.turn_command = invalid.state.turn_command;
            snapshot.forward_speed = invalid
                .state
                .forward_speed
                .and_then(OrderedMotionSpeed::from_f32);
            snapshot.sidestep_speed = invalid
                .state
                .sidestep_speed
                .and_then(OrderedMotionSpeed::from_f32);
            snapshot.turn_speed = invalid
                .state
                .turn_speed
                .and_then(OrderedMotionSpeed::from_f32);
        } else if let MovementTypeData::TurnToHeading(turn) = &data.data {
            let desired_heading = OrderedMotionSpeed::from_f32(turn.params.desired_heading);
            let speed = OrderedMotionSpeed::from_f32(turn.params.speed);

            if let (Some(desired_heading), Some(speed)) = (desired_heading, speed) {
                snapshot.directive = Some(EntityMotionDirective::TurnToHeading {
                    desired_heading,
                    speed,
                });
            }
        } else if let MovementTypeData::TurnToObject(turn) = &data.data
            && let Some(speed) = OrderedMotionSpeed::from_f32(turn.params.speed)
        {
            snapshot.directive = Some(EntityMotionDirective::TurnToObject {
                target: turn.target,
                desired_heading: OrderedMotionSpeed::from_f32(turn.desired_heading),
                speed,
            });
        }

        let has_data = snapshot.current_style.is_some()
            || snapshot.forward_command.is_some()
            || snapshot.sidestep_command.is_some()
            || snapshot.turn_command.is_some()
            || snapshot.forward_speed.is_some()
            || snapshot.sidestep_speed.is_some()
            || snapshot.turn_speed.is_some()
            || snapshot.directive.is_some()
            // Wave 2 (2026-06-08): a movement event carrying ONLY an
            // Action-class swing/eat (no locomotion axis) must still yield
            // a snapshot so the action command reaches the renderer.
            || snapshot.action_command.is_some();

        has_data.then_some(snapshot)
    }

    pub fn from_object_description(data: &ObjectDescriptionData) -> Option<Self> {
        Self::from_movement_event(&movement_event_from_object_description(data)?)
    }

    pub fn indicates_death_motion(self) -> bool {
        self.motion_command()
            .is_some_and(InterpretedMotionCommand::is_dead)
    }
}

/// The movement buffer an ObjectCreate carries (PhysicsDesc MOVEMENT,
/// retail `PhysicsDesc::movement_buffer`), decoded as the movement message
/// it is — so a creature created mid-run starts on its own movement manager
/// already running (`CPhysicsObj::unpack_movement` on the created object).
pub fn movement_event_from_object_description(
    data: &ObjectDescriptionData,
) -> Option<MovementEventData> {
    let movement_data = data.movement_data.as_deref()?;
    let mut offset = 0;
    let movement_type_raw = u8::unpack(movement_data, &mut offset)?;
    let movement_type = MovementType::from_repr(movement_type_raw)?;
    let motion_flags = u8::unpack(movement_data, &mut offset)?;
    let current_style = u16::unpack(movement_data, &mut offset)?;

    let payload = match movement_type {
        MovementType::MoveToObject => {
            MovementTypeData::MoveToObject(MoveToObject::unpack(movement_data, &mut offset)?)
        }
        MovementType::MoveToPosition => MovementTypeData::MoveToPosition(
            MoveToPosition::unpack(movement_data, &mut offset)?,
        ),
        MovementType::TurnToObject => {
            MovementTypeData::TurnToObject(TurnToObject::unpack(movement_data, &mut offset)?)
        }
        MovementType::TurnToHeading => {
            MovementTypeData::TurnToHeading(TurnToHeading::unpack(movement_data, &mut offset)?)
        }
        // Only MovementType::Invalid (0) carries an InterpretedMotionState body;
        // unpack_ext would over-read >=4 bytes for the stop/raw types (1-5),
        // which use the same `Invalid` data variant but an empty MovementInvalid
        // (consumes nothing). Mirrors the A5 fix in movement/messages/motion.rs.
        MovementType::Invalid => MovementTypeData::Invalid(
            MovementInvalid::unpack_ext(movement_data, &mut offset, motion_flags)?,
        ),
        MovementType::RawCommand
        | MovementType::InterpretedCommand
        | MovementType::StopRawCommand
        | MovementType::StopInterpretedCommand
        | MovementType::StopCompletely => {
            MovementTypeData::Invalid(MovementInvalid::default())
        }
    };

    Some(MovementEventData {
        guid: data.public_weenie_desc.guid,
        object_instance_sequence: data.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX],
        movement_sequence: 0,
        server_control_sequence: data.sequences[OBJECT_SERVER_CONTROL_SEQUENCE_INDEX],
        is_autonomous: data.autonomous_movement.unwrap_or(false),
        movement_type,
        motion_flags,
        current_style,
        data: payload,
    })
}

#[cfg(test)]
mod tests {
    use super::{EntityMotionSnapshot, MotionStance, MovementEventData, MovementTypeData};
    use holtburger_common::Guid;
    use holtburger_protocol::messages::MovementType;
    use holtburger_protocol::messages::movement::messages::motion::{
        TurnToHeading, TurnToObject, TurnToParameters,
    };

    /// A3-D3-4: the case-0 `motion_flags & 0x02` StandingLongJump bit
    /// surfaces on the snapshot for `MovementType::Invalid` ONLY —
    /// types 1-5 / MoveTo envelopes never set it even with the byte set
    /// (retail consumes it in case 0 alone, acclient.c:339560).
    #[test]
    fn standing_longjump_bit_surfaces_for_case0_only() {
        let base = MovementEventData {
            guid: Guid(0x60000002),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0x02,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(Default::default()),
        };
        let snapshot =
            EntityMotionSnapshot::from_movement_event(&base).expect("style keeps it populated");
        assert!(snapshot.standing_longjump);

        let cleared = MovementEventData {
            motion_flags: 0x01,
            ..base.clone()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&cleared).unwrap();
        assert!(!snapshot.standing_longjump);

        // Same flags byte on a non-case-0 type: bit must NOT surface.
        let stop = MovementEventData {
            movement_type: MovementType::StopCompletely,
            ..base
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&stop).unwrap();
        assert!(!snapshot.standing_longjump);
    }

    #[test]
    fn turn_to_heading_with_non_finite_directive_preserves_other_snapshot_fields() {
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x60000001),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::TurnToHeading,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::TurnToHeading(TurnToHeading {
                params: TurnToParameters {
                    movement_parameters: 0,
                    speed: 1.5,
                    desired_heading: f32::NAN,
                },
            }),
        })
        .expect("expected current style to keep snapshot populated");

        assert_eq!(snapshot.current_style, Some(MotionStance::NonCombat));
        assert_eq!(snapshot.directive, None);
    }

    #[test]
    fn turn_to_object_with_non_finite_speed_preserves_other_snapshot_fields() {
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x60000001),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::TurnToObject,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::TurnToObject(TurnToObject {
                target: Guid(0x70000001),
                desired_heading: 0.25,
                params: TurnToParameters {
                    movement_parameters: 0,
                    speed: f32::NAN,
                    desired_heading: 0.25,
                },
            }),
        })
        .expect("expected current style to keep snapshot populated");

        assert_eq!(snapshot.current_style, Some(MotionStance::NonCombat));
        assert_eq!(snapshot.directive, None);
    }

    /// Wave 2 (2026-06-08) — a creature swing (SlashHigh) rides in the
    /// `UpdateMotion` action `commands` list, NOT in `forward_command`.
    /// `from_movement_event` must surface it on `action_command`, expanded
    /// to its full 32-bit value, with its sequence + speed — even when no
    /// locomotion axis is present (B10).
    ///
    /// HANDOFF-1070-vistest-2026-08-01 §A6 — the selector takes the HEAD of
    /// the list (wire order), not the highest sequence. ACE stamps the items
    /// with successive motion sequences as it writes them, so wire order is
    /// ascending and "newest" would mean "last" — backwards for the
    /// multi-scarab windup run. The two items below are in wire order.
    #[test]
    fn invalid_movement_surfaces_first_action_command_expanded() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionState, MotionItem,
        };

        let state = InterpretedMotionState {
            // Two items in wire order: SlashHigh packed first (lower
            // sequence), ThrustHigh after it. The HEAD must win.
            commands: vec![
                MotionItem::new(0x005Bu16, 4, false, 1.5), // SlashHigh, seq 4
                MotionItem::new(0x005Au16, 7, false, 1.0), // ThrustHigh, seq 7
            ],
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x50000001),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state,
                sticky_object: None,
            }),
        })
        .expect("an action-only UpdateMotion must still yield a snapshot");

        assert_eq!(
            snapshot.action_command,
            Some(0x1000_005B),
            "first action (SlashHigh) must surface expanded to full 32-bit"
        );
        assert_eq!(snapshot.action_sequence, Some(4));
        assert_eq!(
            snapshot.action_speed.map(|s| s.to_f32()),
            Some(1.5),
            "action speed must carry through for tempo scaling"
        );
        // The locomotion axes stay untouched — the swing is not a gait.
        assert_eq!(snapshot.forward_command, None);
    }

    /// Wave 2 (2026-06-08) — Eat rides the action list as a `0x40000000`
    /// use-class one-shot (B6). It must surface expanded, and a non-Action
    /// command in the same list (e.g. RunForward) must be ignored here so
    /// the gait is not double-driven.
    #[test]
    fn invalid_movement_surfaces_eat_and_ignores_locomotion_in_command_list() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionState, MotionItem,
        };

        let state = InterpretedMotionState {
            commands: vec![
                MotionItem::new(0x0007u16, 9, false, 1.0), // RunForward (not Action)
                MotionItem::new(0x001Au16, 3, false, 1.0), // Eat (Action class)
            ],
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x50000002),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state,
                sticky_object: None,
            }),
        })
        .expect("an Eat action must yield a snapshot");

        assert_eq!(
            snapshot.action_command,
            Some(0x4000_001A),
            "Eat must surface as the 0x40000000 use-class command, ignoring RunForward"
        );
    }

    /// Wave 2 (2026-06-08, review C1) — a 0x40-class STATE command (Stop,
    /// low-16 0x04 → 0x40000004) sitting in the `commands` list must NOT be
    /// surfaced as an action. Surfacing it would emit it on
    /// `KIND_MOTION_ACTION` (which has no local-guid skip) and drive the
    /// LOCAL player's predicted-gait locomotion cycle — the C1/B9
    /// regression. A genuine Eat (0x1A) and a genuine attack (SlashHigh
    /// 0x5B) in the same list still ARE surfaced.
    #[test]
    fn invalid_movement_does_not_surface_substate_state_command_in_command_list() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionState, MotionItem,
        };

        // A Stop (0x04) STATE command alone in the list must yield NO action.
        let stop_only = InterpretedMotionState {
            commands: vec![MotionItem::new(0x0004u16, 5, false, 1.0)], // Stop, 0x40000004
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0003),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: stop_only,
                sticky_object: None,
            }),
        });
        assert_eq!(
            snapshot.and_then(|s| s.action_command),
            None,
            "Stop (0x40000004) is a STATE command, never a one-shot action"
        );

        // Stop + SlashHigh + Eat together: only the genuine actions are
        // eligible; the FIRST of those in wire order (SlashHigh) wins — the
        // leading Stop is skipped, not merely out-ranked (§A6 head-of-run
        // selection, so the skip has to be a real skip).
        let mixed = InterpretedMotionState {
            commands: vec![
                MotionItem::new(0x0004u16, 6, false, 1.0), // Stop (STATE) — ignored
                MotionItem::new(0x005Bu16, 8, false, 1.0), // SlashHigh (action, first)
                MotionItem::new(0x001Au16, 9, false, 1.0), // Eat (action)
            ],
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0003),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: mixed,
                sticky_object: None,
            }),
        })
        .expect("a list with genuine actions must yield a snapshot");
        assert_eq!(
            snapshot.action_command,
            Some(0x1000_005B),
            "the first GENUINE action (SlashHigh) wins; Stop is never eligible"
        );
    }

    /// Wave 2 (2026-06-08, review B6) — Eat arrives in the wire
    /// `forward_command` slot on a stock ACE server (SubState bit, not the
    /// Action bit). `from_movement_event` must surface it on
    /// `action_command`. RunForward in `forward_command` (locomotion) must
    /// NOT be surfaced as an action, and stays on the locomotion axis.
    #[test]
    fn forward_command_eat_surfaces_as_action_runforward_stays_locomotion() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionCommand, InterpretedMotionState,
        };

        // Eat (0x1A) in forward_command → surfaced as action; the snapshot
        // still records forward_command verbatim (lib.rs suppresses it from
        // the locomotion emit, not the snapshot).
        let eat_fwd = InterpretedMotionState {
            forward_command: Some(InterpretedMotionCommand::from(0x001Au16)),
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0004),
            object_instance_sequence: 1,
            movement_sequence: 42,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: eat_fwd,
                sticky_object: None,
            }),
        })
        .expect("an eat in forward_command must yield a snapshot");
        assert_eq!(
            snapshot.action_command,
            Some(0x4000_001A),
            "eat in forward_command must surface as the use-class action"
        );
        assert_eq!(
            snapshot.action_sequence,
            Some(42),
            "forward-command action dedups on movement_sequence"
        );

        // RunForward (0x07) in forward_command is locomotion — NOT an action.
        let run_fwd = InterpretedMotionState {
            forward_command: Some(InterpretedMotionCommand::RUN_FORWARD),
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0004),
            object_instance_sequence: 1,
            movement_sequence: 7,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: run_fwd,
                sticky_object: None,
            }),
        })
        .expect("RunForward yields a locomotion snapshot");
        assert_eq!(
            snapshot.action_command, None,
            "RunForward is locomotion, never a one-shot action"
        );
        assert_eq!(
            snapshot.motion_command().map(|c| c.raw()),
            Some(0x0007),
            "RunForward stays on the locomotion forward axis"
        );
    }

    /// WS07 (2026-07-12, F11-a) — a NON-PK remote cast windup rides in the
    /// wire `forward_command` slot (ACE `EnqueueMotionMagic` uses the same
    /// 3-arg `new Motion(stance, cmd, speed)` forward-command constructor as
    /// the VERIFIED Eat path above). MagicPowerUp01 (0x6F) is Action-class
    /// 0x10, so it must surface on `action_command` expanded to 0x1000006F,
    /// deduped on the per-broadcast `movement_sequence` (which ACE increments
    /// per `UpdateMotion`) — this is why the three separate non-PK windup
    /// broadcasts each pass `is_newer_u16` and all render (arms rise 3×).
    #[test]
    fn magic_windup_in_forward_command_surfaces_as_action_with_movement_seq() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionCommand, InterpretedMotionState,
        };

        let windup_fwd = InterpretedMotionState {
            forward_command: Some(InterpretedMotionCommand::from(0x006Fu16)),
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0007),
            object_instance_sequence: 1,
            movement_sequence: 88,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::Magic.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: windup_fwd,
                sticky_object: None,
            }),
        })
        .expect("a magic windup in forward_command must yield a snapshot");
        assert_eq!(
            snapshot.action_command,
            Some(0x1000_006F),
            "MagicPowerUp01 must surface as the Action-class windup command"
        );
        assert_eq!(
            snapshot.action_sequence,
            Some(88),
            "forward-command windup dedups on the per-broadcast movement_sequence (the F11-a SAFE path)"
        );
        assert_eq!(
            snapshot.current_style,
            Some(MotionStance::Magic),
            "the cast broadcast stamps the Magic stance so _tryPlayLink gets 0x49"
        );
    }

    /// WS07 (2026-07-12, F3) — the final cast gesture MagicBlast (0x2B) is a
    /// 0x40-class SubState (low-16 0x2B in the blocked 0x1E..0x39 magic-
    /// gesture range), so `is_action_motion_command` returns FALSE and it must
    /// NOT surface as an action. It stays on the locomotion `forward_command`
    /// axis → KIND_MOTION → `_armMotion` → `setMotion` cast branch, the
    /// deliberate F3 route (distinct from the KIND_MOTION_ACTION windup path).
    #[test]
    fn magic_final_gesture_stays_out_of_action_slot() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionCommand, InterpretedMotionState,
        };

        let blast_fwd = InterpretedMotionState {
            forward_command: Some(InterpretedMotionCommand::from(0x002Bu16)),
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0008),
            object_instance_sequence: 1,
            movement_sequence: 12,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::Magic.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state: blast_fwd,
                sticky_object: None,
            }),
        })
        .expect("a magic final gesture yields a snapshot");
        assert_eq!(
            snapshot.action_command, None,
            "MagicBlast is a 0x40 SubState gesture, never a one-shot action"
        );
        assert_eq!(
            snapshot.motion_command().map(|c| c.raw()),
            Some(0x002B),
            "MagicBlast stays on the locomotion forward axis (the F3 KIND_MOTION route)"
        );
    }

    /// WS07 (2026-07-12, F12) — a PK/FastTick caster batches ALL windups into
    /// one broadcast's `commands` list (ACE `EnqueueMotionAction`).
    ///
    /// HANDOFF-1070-vistest-2026-08-01 §A6 — this used to pin the opposite
    /// (`..._collapse_to_newest`, keeping 0x71/seq 7) while the side-channel
    /// drain was dead. Now that `?multiAction` actually drains, the main path
    /// must take the HEAD of the run (0x6F, seq 5) and let the remaining
    /// windups FIFO out of `pollMotionActions` behind it, so the caster's
    /// arms rise first-scarab-first instead of last-then-first.
    #[test]
    fn magic_windups_batched_in_commands_start_at_first() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionState, MotionItem,
        };

        let state = InterpretedMotionState {
            commands: vec![
                MotionItem::new(0x006Fu16, 5, false, 1.0), // MagicPowerUp01, seq 5 (first)
                MotionItem::new(0x0070u16, 6, false, 1.0), // MagicPowerUp02, seq 6
                MotionItem::new(0x0071u16, 7, false, 1.0), // MagicPowerUp03, seq 7
            ],
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0009),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::Magic.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state,
                sticky_object: None,
            }),
        })
        .expect("a batched-windup broadcast must yield a snapshot");
        assert_eq!(
            snapshot.action_command,
            Some(0x1000_006F),
            "batched windups start at the FIRST scarab (§A6), not the last"
        );
        assert_eq!(snapshot.action_sequence, Some(5));
    }

    /// Wave 2 (2026-06-08, review B6) — co-pack: RunForward on the
    /// locomotion `forward_command` axis AND Eat in the `commands` action
    /// list. The `commands` action takes priority for `action_command`
    /// (it carries a real per-item stamp), RunForward stays locomotion, and
    /// there is no double-play (the swing/eat is the single action overlay).
    #[test]
    fn forward_runforward_with_command_list_eat_surfaces_both_no_double_play() {
        use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
        use holtburger_protocol::messages::movement::types::{
            InterpretedMotionCommand, InterpretedMotionState, MotionItem,
        };

        let state = InterpretedMotionState {
            forward_command: Some(InterpretedMotionCommand::RUN_FORWARD),
            commands: vec![MotionItem::new(0x001Au16, 11, false, 1.0)], // Eat
            ..InterpretedMotionState::default()
        };
        let snapshot = EntityMotionSnapshot::from_movement_event(&MovementEventData {
            guid: Guid(0x5000_0005),
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid {
                state,
                sticky_object: None,
            }),
        })
        .expect("co-packed locomotion + action yields a snapshot");
        assert_eq!(
            snapshot.action_command,
            Some(0x4000_001A),
            "the commands-list eat is the single action overlay"
        );
        assert_eq!(
            snapshot.action_sequence,
            Some(11),
            "commands-list action dedups on its own MotionItem stamp, not movement_sequence"
        );
        assert_eq!(
            snapshot.motion_command().map(|c| c.raw()),
            Some(0x0007),
            "RunForward simultaneously drives the locomotion forward axis"
        );
    }

    #[test]
    fn object_description_stop_completely_does_not_over_read_absent_body() {
        use holtburger_protocol::messages::object::messages::description::ObjectDescriptionData;
        // movement_data is exactly the 4-byte header: type=5 (StopCompletely),
        // motion_flags=0, current_style=NonCombat — and NO body. Pre-fix, types
        // 1-5 routed through MovementInvalid::unpack_ext, which over-reads >=4
        // absent body bytes and makes from_object_description return None. Post-fix
        // they use an empty MovementInvalid (consumes nothing), so the header parses.
        let style = MotionStance::NonCombat.interpreted();
        let mut movement_data = vec![MovementType::StopCompletely as u8, 0x00];
        movement_data.extend_from_slice(&style.to_le_bytes());
        let desc = ObjectDescriptionData {
            movement_data: Some(movement_data),
            ..ObjectDescriptionData::default()
        };

        let snapshot = EntityMotionSnapshot::from_object_description(&desc)
            .expect("StopCompletely header (no body) must parse without over-reading");
        assert_eq!(snapshot.current_style, Some(MotionStance::NonCombat));
    }
}

#[derive(Debug, Clone)]
pub struct Entity {
    pub guid: Guid,
    pub wcid: Option<u32>,
    pub position: WorldPosition,

    pub velocity: Vector3,
    pub acceleration: Vector3,
    pub omega: Vector3,
    pub gfx_id: Option<u32>,
    pub icon_id: Option<u32>,
    pub flags: ObjectDescriptionFlag,
    pub weenie_flags: WeenieHeaderFlag,
    pub weenie_flags2: WeenieHeaderFlag2,
    pub physics_state: PhysicsState,
    pub physics_parent_id: Option<Guid>,
    pub autonomous_movement: bool,
    pub motion_snapshot: Option<EntityMotionSnapshot>,
    pub health_fraction: Option<f32>,

    pub sequences: [u16; 9],

    pub properties: WorldObjectProperties,

    pub armor_profile: Option<ArmorProfile>,
    pub creature_profile: Option<CreatureProfile>,
    pub weapon_profile: Option<WeaponProfile>,
    pub hook_profile: Option<HookProfile>,
    pub inspection_supplement: Option<crate::inspection::InspectionSupplement>,
    pub armor_levels: Option<ArmorLevels>,
    pub spell_book: Vec<u32>,
    pub book: Option<BookData>,

    /// housing-3 (2026-10-08, round 4): retail `pwd._db` — the house's
    /// RestrictionDB from the CreateObject HouseRestrictions block, replaced
    /// by newer `HouseUpdateRestrictions` (0x0248). `None` for non-houses.
    /// See [`crate::house`].
    pub house_restriction_db: Option<crate::house::RestrictionDb>,
    /// housing-3: retail `WTimeStamper::_house_ts` — the last accepted
    /// 0x0248 1-byte timestamp (starts 0, like the retail stamper).
    pub house_restriction_ts: u8,

    pub armor_highlight: Option<u16>,
    pub armor_color: Option<u16>,
    pub weapon_highlight: Option<u16>,
    pub weapon_color: Option<u16>,
    pub resist_highlight: Option<u16>,
    pub resist_color: Option<u16>,

    /// CMT Wave 16 / Phase 50 (2026-05-26): cached PhysicsScriptTable
    /// (DAT 0x34) DID for this entity. `0` = none (entity carries no
    /// table, or no table has been resolved yet).
    ///
    /// **Resolution chain (mirrors retail `acclient.c`):**
    /// 1. If `PhysicsDesc.PhsTableID` (our `petable_id`) is on the
    ///    description, use it — this is the runtime-override path the
    ///    server can send to swap a long-lived entity's table (retail
    ///    `acclient.c:322321-322331` reads `v3->phstable_id.id` and
    ///    overwrites `CPhysicsObj::physics_script_table`).
    /// 2. Otherwise fall back to the entity's `Setup` model's
    ///    `default_phstable_id` field (retail
    ///    `CPhysicsObj::InitWithSetup` at `acclient.c:320886-320900`).
    ///
    /// Populated on `ObjectCreate` and re-resolved on every subsequent
    /// `apply_description` call (which is also the path for PhysicsDesc
    /// runtime swaps), via the wasm-side helper that has the DAT source.
    ///
    /// Read by [Wave 17] via `entity_physics_script_table_did(guid)`
    /// (and `EntityManager.getPhysicsScriptTableDid(guid)` in JS) so
    /// `GameMessageScript` (opcode 0xF755) handlers can resolve a
    /// `PScriptType` enum + `mod` against the right
    /// `PhysicsScriptTable` for this specific entity.
    ///
    /// See `external/holtburger/docs/physicsscript-bridge-research-2026-05-26.md`
    /// §5 for the full lookup picture.
    pub physics_script_table_did: u32,

    /// A7-R1 (2026-06-12, survey A7 §3 row 1): cached per-setup step
    /// heights — retail `ObjectInfo.StepUpHeight`/`StepDownHeight` =
    /// `Setup.step_up/step_down × Scale.Z`, fallback
    /// `DefaultStepHeight = 0.01` (`acclient.c:325400-325424`,
    /// `:314128-314129`; ACE `PartArray.cs:236-248`,
    /// `ObjectInfo.cs:46-47`). `None` = not yet hydrated; the wasm-side
    /// helper resolves them from the Setup DAT alongside
    /// [`Self::physics_script_table_did`] once `USE_SETUP_STEP_HEIGHTS`
    /// (movement/system.rs) goes live. Consumed by A6's
    /// `transitional_insert` for non-player movers.
    pub step_up_height: Option<f32>,
    pub step_down_height: Option<f32>,

    /// A7-R6 (2026-06-12, survey A7 §3 row 9): a wire ethereal→solid
    /// transition arrived while the player still overlapped this
    /// entity — the solidify is DEFERRED (the ETHEREAL bit stays set)
    /// until the overlap clears, exactly as retail `set_ethereal(0)`
    /// re-sets the bit + transient `0x100` when
    /// `ethereal_check_for_collisions` reports an overlap
    /// (`acclient.c:319047-319071`, `:317832-317866`), so a door
    /// closing on the player can't trap them inside its geometry.
    /// Maintained ONLY under [`USE_ETHEREAL_RECHECK`].
    pub ethereal_recheck_pending: bool,
}

/// A7-R6 gate (survey A7 §4 R6) — OFF (default): wire physics-state
/// updates apply verbatim (a door can solidify on top of the player).
/// ON: an ethereal→solid transition that overlaps the player defers
/// via [`Entity::set_physics_state_with_ethereal_recheck`] and resolves
/// in the movement tick's entity arm once the player steps clear.
pub const USE_ETHEREAL_RECHECK: bool = false;

const OBJECT_POSITION_SEQUENCE_INDEX: usize = 0;
/// `ObjectMovement` stamp — retail `CPhysicsObj::update_times[1]`, gated by
/// `CPhysics::SetObjectMovement` (acclient.c:144810-ish).
const OBJECT_MOVEMENT_SEQUENCE_INDEX: usize = 1;
/// `ObjectState` stamp — retail `CPhysicsObj::update_times[2]`, gated by
/// `SmartBox::DoSetState` (acclient.c:143396).
const OBJECT_STATE_SEQUENCE_INDEX: usize = 2;
/// `ObjectVector` stamp — retail `CPhysicsObj::update_times[3]`, the
/// VectorUpdate (velocity/omega) sequence gated by
/// `SmartBox::DoVectorUpdate` (acclient.c:143459-143480). Lives in
/// `sequences[3]` per the RETAIL-MODEL ordering.
const OBJECT_VECTOR_SEQUENCE_INDEX: usize = 3;
const OBJECT_TELEPORT_SEQUENCE_INDEX: usize = 4;
const OBJECT_SERVER_CONTROL_SEQUENCE_INDEX: usize = 5;
const OBJECT_FORCE_POSITION_SEQUENCE_INDEX: usize = 6;
/// `ObjDesc` stamp — retail `CPhysicsObj::update_times[7]` (`OBJDESC_TS`),
/// gated by `SmartBox::UpdateVisualDesc` (acclient.c:143302-143330).
const OBJECT_VISUAL_DESC_SEQUENCE_INDEX: usize = 7;
const OBJECT_INSTANCE_SEQUENCE_INDEX: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntityPositionSyncOutcome {
    Rejected,
    Moved,
    Reset { sequence: u16 },
}

impl HasProperties for Entity {
    fn properties(&self) -> &WorldObjectProperties {
        &self.properties
    }
}

impl HasPropertiesMut for Entity {
    fn properties_mut(&mut self) -> &mut WorldObjectProperties {
        &mut self.properties
    }
}

impl Entity {
    pub fn motion_command(&self) -> Option<InterpretedMotionCommand> {
        self.motion_snapshot
            .and_then(EntityMotionSnapshot::motion_command)
    }

    /// Retail `CPhysics::SetObjectMovement` gating for a REMOTE object's
    /// UpdateMotion: the movement stamp must be strictly newer (wrap-aware)
    /// and is then recorded; a server-control stamp OLDER than the stored one
    /// rejects (after the movement stamp was recorded, exactly as retail);
    /// otherwise the control stamp is recorded too. Returns whether to apply.
    /// (OpenAC comparison 2026-10-04, remote motion D8 — every UpdateMotion
    /// used to apply, so a duplicated / reordered stale one could replay an
    /// attack or snap a running mob back to Ready.)
    pub(crate) fn accept_movement_sequences(
        &mut self,
        movement_sequence: u16,
        server_control_sequence: u16,
    ) -> bool {
        if !is_newer_u16(movement_sequence, self.sequences[OBJECT_MOVEMENT_SEQUENCE_INDEX]) {
            return false;
        }
        self.sequences[OBJECT_MOVEMENT_SEQUENCE_INDEX] = movement_sequence;
        if is_newer_u16(
            self.sequences[OBJECT_SERVER_CONTROL_SEQUENCE_INDEX],
            server_control_sequence,
        ) {
            return false;
        }
        self.sequences[OBJECT_SERVER_CONTROL_SEQUENCE_INDEX] = server_control_sequence;
        true
    }

    /// The last accepted UpdateMotion stamp (`update_times[1]`).
    pub fn movement_sequence(&self) -> u16 {
        self.sequences[OBJECT_MOVEMENT_SEQUENCE_INDEX]
    }

    /// Retail `SmartBox::HandleSetState` + `DoSetState` gating
    /// (acclient.c:143396-143420, :144395): an older instance is dropped; a
    /// same-instance state stamp must be strictly newer (wrap-aware) to
    /// apply, and is then recorded. A NEWER instance means the object was
    /// re-created and retail queues the blob until its ObjectCreate lands;
    /// we have no blob queue, so it applies (and adopts the stamp) rather
    /// than losing the state. Returns whether the update should apply.
    /// (OpenAC comparison 2026-10-04, doors F3 — previously every SetState
    /// applied, so a stale or reordered one could flip a door backwards.)
    pub(crate) fn accept_set_state_sequence(
        &mut self,
        instance_sequence: u16,
        state_sequence: u16,
    ) -> bool {
        let current_instance = self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX];
        if instance_sequence == current_instance {
            if !is_newer_u16(state_sequence, self.sequences[OBJECT_STATE_SEQUENCE_INDEX]) {
                return false;
            }
        } else if !is_newer_u16(instance_sequence, current_instance) {
            return false;
        }
        self.sequences[OBJECT_STATE_SEQUENCE_INDEX] = state_sequence;
        true
    }

    /// The object's instance stamp — retail `update_times[8]`
    /// (`INSTANCE_TS`), seeded by ObjectCreate.
    pub fn instance_sequence(&self) -> u16 {
        self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX]
    }

    /// The last accepted position-channel stamp — retail `update_times[0]`
    /// (UpdatePosition, PickupEvent and ParentEvent share it).
    pub fn position_sequence(&self) -> u16 {
        self.sequences[OBJECT_POSITION_SEQUENCE_INDEX]
    }

    /// The last accepted visual-desc stamp — retail `update_times[7]`.
    pub fn visual_desc_sequence(&self) -> u16 {
        self.sequences[OBJECT_VISUAL_DESC_SEQUENCE_INDEX]
    }

    /// The instance leg every retail `SmartBox::Handle*` shares
    /// (HandleDeleteObject :143262, HandleObjDescEvent :144356,
    /// HandleVectorUpdate :144434, HandlePickupEvent :144473,
    /// HandleParentEvent :144512, the 0xF74C dispatch :392816-392833):
    /// a NEWER (or unknown) instance is queued, an EQUAL one applies, and an
    /// OLDER one is dropped. True only for the drop case. (createobj-5,
    /// 2026-10-08 follow-ups.)
    pub fn is_older_instance(&self, instance_sequence: u16) -> bool {
        is_newer_u16(self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX], instance_sequence)
    }

    /// Shared shape of the per-channel stamp gates: an older instance
    /// drops; a same-instance stamp must be strictly newer (wrap-aware) and
    /// is then recorded; a NEWER instance means a re-created object, which
    /// retail queues until its ObjectCreate lands. held-3: the wasm queues a
    /// PickupEvent / ParentEvent in that case before it reaches the world
    /// (`state::blob_queue`, `?objectBlobQueue`); every other caller (the
    /// native runtime, the queue off, ObjDescEvent) applies it and records
    /// the stamp (the `accept_set_state_sequence` precedent). The instance
    /// itself is never adopted here (createobj-1 keeps `update_times[8]` for
    /// re-create disposition).
    fn accept_instance_channel_stamp(
        &mut self,
        instance_sequence: u16,
        index: usize,
        stamp: u16,
    ) -> bool {
        let current_instance = self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX];
        if instance_sequence == current_instance {
            if !is_newer_u16(stamp, self.sequences[index]) {
                return false;
            }
        } else if !is_newer_u16(instance_sequence, current_instance) {
            return false;
        }
        self.sequences[index] = stamp;
        true
    }

    /// Retail `SmartBox::HandlePickupEvent` + `DoPickupEvent`
    /// (acclient.c:144473-144509, :143483-143500): instance leg, then a
    /// strictly newer `update_times[0]`, which is recorded.
    pub(crate) fn accept_position_channel(
        &mut self,
        instance_sequence: u16,
        position_sequence: u16,
    ) -> bool {
        self.accept_instance_channel_stamp(
            instance_sequence,
            OBJECT_POSITION_SEQUENCE_INDEX,
            position_sequence,
        )
    }

    /// Retail `SmartBox::DoParentEvent` (acclient.c:143504-143530): the
    /// CHILD's `update_times[0]` must be strictly newer, and is recorded.
    /// The wire carries no child instance; `HandleParentEvent` checks the
    /// PARENT's instance (:144512-144552), which the caller does.
    pub(crate) fn accept_child_position(&mut self, position_sequence: u16) -> bool {
        if !is_newer_u16(position_sequence, self.sequences[OBJECT_POSITION_SEQUENCE_INDEX]) {
            return false;
        }
        self.sequences[OBJECT_POSITION_SEQUENCE_INDEX] = position_sequence;
        true
    }

    /// Retail `SmartBox::HandleObjDescEvent` + `UpdateVisualDesc`
    /// (acclient.c:144356-144392, :143302-143330): instance leg, then a
    /// strictly newer `update_times[7]`, which is recorded.
    pub(crate) fn accept_objdesc(
        &mut self,
        instance_sequence: u16,
        visual_desc_sequence: u16,
    ) -> bool {
        self.accept_instance_channel_stamp(
            instance_sequence,
            OBJECT_VISUAL_DESC_SEQUENCE_INDEX,
            visual_desc_sequence,
        )
    }

    /// The entity's last-applied `ObjectVector` (VectorUpdate) stamp —
    /// retail `CPhysicsObj::update_times[3]`.
    pub(crate) fn vector_sequence(&self) -> u16 {
        self.sequences[OBJECT_VECTOR_SEQUENCE_INDEX]
    }

    /// Advance the `ObjectVector` stamp after an accepted VectorUpdate
    /// (mirrors `SmartBox::DoVectorUpdate` writing `update_times[3]`,
    /// acclient.c:143471).
    pub(crate) fn set_vector_sequence(&mut self, vector_sequence: u16) {
        self.sequences[OBJECT_VECTOR_SEQUENCE_INDEX] = vector_sequence;
    }

    pub fn should_accept_server_position_sequences(
        &self,
        teleport_sequence: u16,
        force_position_sequence: u16,
    ) -> bool {
        let current_teleport_sequence = self.sequences[OBJECT_TELEPORT_SEQUENCE_INDEX];
        let current_force_position_sequence = self.sequences[OBJECT_FORCE_POSITION_SEQUENCE_INDEX];

        if is_newer_u16(current_teleport_sequence, teleport_sequence) {
            return false;
        }

        if teleport_sequence == current_teleport_sequence
            && is_newer_u16(current_force_position_sequence, force_position_sequence)
        {
            return false;
        }

        true
    }

    pub fn apply_server_position_update(
        &mut self,
        position: WorldPosition,
        instance_sequence: u16,
        position_sequence: Option<u16>,
        teleport_sequence: u16,
        force_position_sequence: u16,
        server_control_sequence: Option<u16>,
    ) -> EntityPositionSyncOutcome {
        // OpenAC comparison 2026-10-04 (remote motion D9). This gate serves
        // REMOTE objects only (UpdatePosition / 0xF753 for a non-player guid;
        // the local player has its own, `player/mutations.rs`). Retail:
        // * `SmartBox::UnpackPositionEvent` (acclient.c:145257-145291): an
        //   OLDER instance stamp is dropped; a NEWER one is deferred until
        //   the re-create lands. We have no blob queue, so a newer instance
        //   applies and adopts the stamp (the `accept_set_state_sequence`
        //   precedent) rather than losing the frame.
        // * `HandleReceivedPosition` (:145125-145240) consults
        //   FORCE_POSITION_TS only when `object == player` (:145157-145165);
        //   for a remote the force stamp neither rejects nor snaps.
        // * `newer_event(POSITION)` is required FIRST, whatever the teleport
        //   stamp does (:145167); then an OLDER teleport stamp rejects (and
        //   restores the position stamp, :145170-145178).
        // * `MoveOrTeleport` hard-sets only on a NEWER teleport stamp
        //   (:323469-323478); everything else interpolates — including a
        //   frame without a position stamp (no retail "forced snap").
        let current_instance = self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX];
        if instance_sequence != current_instance && !is_newer_u16(instance_sequence, current_instance) {
            return EntityPositionSyncOutcome::Rejected;
        }

        // Rust review 2026-08-03 (F9): reject a non-finite wire pose before it can
        // reach `self.position` (and from there the scene body + every physics
        // term). `PositionPack::unpack` validates length but not VALUE, and
        // nothing downstream re-sanitizes: `rebucket_outdoor_landblock` is
        // NaN-inert, so a single poisoned UpdatePosition wedges the entity for the
        // rest of the session. Rejecting here also protects every REMOTE entity —
        // the local-player twin of this guard lives in
        // `state/mutations.rs::update_player_position_core`.
        if !position.coords.x.is_finite()
            || !position.coords.y.is_finite()
            || !position.coords.z.is_finite()
        {
            log::warn!(
                "rejecting non-finite server position for entity {:?}: ({}, {}, {})",
                self.guid,
                position.coords.x,
                position.coords.y,
                position.coords.z
            );
            return EntityPositionSyncOutcome::Rejected;
        }

        let old_teleport_sequence = self.sequences[OBJECT_TELEPORT_SEQUENCE_INDEX];
        let old_position_sequence = self.sequences[OBJECT_POSITION_SEQUENCE_INDEX];

        if let Some(incoming_position_sequence) = position_sequence {
            if !is_newer_u16(incoming_position_sequence, old_position_sequence) {
                return EntityPositionSyncOutcome::Rejected;
            }
        }
        if is_newer_u16(old_teleport_sequence, teleport_sequence) {
            return EntityPositionSyncOutcome::Rejected;
        }
        let teleport_advanced = is_newer_u16(teleport_sequence, old_teleport_sequence);

        self.position = position;
        self.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = instance_sequence;
        if let Some(position_sequence) = position_sequence {
            self.sequences[OBJECT_POSITION_SEQUENCE_INDEX] = position_sequence;
        }
        self.sequences[OBJECT_TELEPORT_SEQUENCE_INDEX] = teleport_sequence;
        // Recorded (bookkeeping) but never consulted for a remote.
        self.sequences[OBJECT_FORCE_POSITION_SEQUENCE_INDEX] = force_position_sequence;
        if let Some(server_control_sequence) = server_control_sequence {
            self.sequences[OBJECT_SERVER_CONTROL_SEQUENCE_INDEX] = server_control_sequence;
        }

        if teleport_advanced {
            EntityPositionSyncOutcome::Reset {
                sequence: force_position_sequence,
            }
        } else {
            EntityPositionSyncOutcome::Moved
        }
    }

    pub fn set_property(&mut self, update: PropertyUpdate) {
        if let PropertyUpdate::DataId(PropertyDataId::Icon, v) = update {
            let raw = u32::from(v);
            self.icon_id = (raw != 0).then_some(raw);
        }
        self.properties.apply(update);
    }

    pub fn apply_identify_response(&mut self, data: &IdentifyObjectResponseEventData) -> bool {
        identify::apply_identify_response(
            IdentifyTarget {
                properties: &mut self.properties,
                armor_profile: &mut self.armor_profile,
                creature_profile: &mut self.creature_profile,
                weapon_profile: &mut self.weapon_profile,
                hook_profile: &mut self.hook_profile,
                inspection_supplement: &mut self.inspection_supplement,
                armor_levels: &mut self.armor_levels,
                spell_book: &mut self.spell_book,
                armor_highlight: &mut self.armor_highlight,
                armor_color: &mut self.armor_color,
                weapon_highlight: &mut self.weapon_highlight,
                weapon_color: &mut self.weapon_color,
                resist_highlight: &mut self.resist_highlight,
                resist_color: &mut self.resist_color,
            },
            data,
        )
    }

    pub fn set_container_id(&mut self, val: Option<Guid>) {
        self.set_iid_prop(PropertyInstanceId::Container, val.unwrap_or(Guid::NULL))
    }

    pub fn set_wielder_id(&mut self, val: Option<Guid>) {
        self.set_iid_prop(PropertyInstanceId::Wielder, val.unwrap_or(Guid::NULL))
    }

    pub fn apply_description(&mut self, data: &ObjectDescriptionData) {
        self.wcid = Some(data.public_weenie_desc.wcid);
        self.flags = data.public_weenie_desc.obj_desc_flags;
        self.weenie_flags = data.public_weenie_desc.weenie_flags;
        self.weenie_flags2 = data.public_weenie_desc.weenie_flags2;

        self.properties.ints.0.insert(
            PropertyInt::ItemType,
            data.public_weenie_desc.item_type as i32,
        );

        self.physics_state = data.physics_state;
        self.physics_parent_id = data.parent_id;

        if let Some(v) = data.velocity {
            self.velocity = v;
        }
        if let Some(a) = data.acceleration {
            self.acceleration = a;
        }
        if let Some(o) = data.omega {
            self.omega = o;
        }

        self.icon_id = Some(data.public_weenie_desc.icon_id);
        self.sequences = data.sequences;

        if let Some(val) = data.autonomous_movement {
            self.autonomous_movement = val;
        }

        self.motion_snapshot = EntityMotionSnapshot::from_object_description(data);

        // housing-3 (2026-10-08, round 4): the PWD carries the house's
        // RestrictionDB (retail `pwd._db`); a new description replaces it
        // wholesale, the 0x0248 timestamp (`house_restriction_ts`) stays.
        self.house_restriction_db = data
            .public_weenie_desc
            .house_restrictions
            .as_ref()
            .map(crate::house::RestrictionDb::from_pwd);

        // Hydrate properties from the description (using common mapping logic)
        self.properties.hydrate_from_odd(data);
    }

    /// Whether the renderer should draw this entity.
    ///
    /// Returns `false` when any of `HIDDEN`, `NO_DRAW`, or `CLOAKED`
    /// is set. Mirrors retail behavior — see `acclient.h` enum
    /// `PhysicsState` and ACE's draw-gate checks (e.g. 17 references
    /// to `Hidden` and 11 to `NoDraw` across `ACE.Server/Physics/`).
    pub fn should_draw(&self) -> bool {
        !self
            .physics_state
            .intersects(PhysicsState::HIDDEN | PhysicsState::NO_DRAW | PhysicsState::CLOAKED)
    }

    /// Whether this entity contributes a BSP tree to collision queries.
    ///
    /// Mirrors `State.HasFlag(PhysicsState.HasPhysicsBSP)` in ACE's
    /// `PhysicsObj.find_object_collisions`, `GetPhysicsRadius`, and
    /// `calc_cross_cells`. When `false`, callers should fall back to
    /// cylsphere/sphere bounds instead of BSP-polygon queries.
    pub fn has_physics_bsp(&self) -> bool {
        self.physics_state.contains(PhysicsState::HAS_PHYSICS_BSP)
    }

    /// Whether this entity blocks a mover.
    ///
    /// Retail `CPhysicsObj::FindObjCollisions` (acclient.c:316193-316209):
    /// it returns early only when the object is `ETHEREAL` **and**
    /// `IGNORE_COLLISIONS`; an `ETHEREAL` object alone is tested but marked
    /// `obstruction_ethereal` and passes; `IGNORE_COLLISIONS` alone still
    /// BLOCKS. So "passable" is exactly "has `ETHEREAL`". ACE's `Door.cs`
    /// flips `Ethereal` on open/close. (Was `ETHEREAL | IGNORE_COLLISIONS`,
    /// which made IGNORE_COLLISIONS-only objects walk-through — OpenAC
    /// comparison 2026-10-04, doors F2; OpenAC `CollisionExemption.cs` agrees.)
    pub fn is_collidable(&self) -> bool {
        !self.physics_state.contains(PhysicsState::ETHEREAL)
    }

    /// A7-R6 — apply a wire physics-state update with retail
    /// `set_ethereal(0)`'s overlap defer (`acclient.c:319047-319071`):
    /// when the update CLEARS a currently-set `ETHEREAL` bit while
    /// `overlapping` (the player is inside this entity's cylinder), the
    /// bit is re-set and the solidify deferred
    /// ([`Self::ethereal_recheck_pending`]) — the entity stays passable
    /// until [`Self::resolve_ethereal_recheck`] clears it. A wire update
    /// that SETS ethereal cancels any pending re-check (retail clears
    /// transient `0x100` on `set_ethereal(1)`, `:319057-319060`).
    /// Initial-creation state (ObjectCreate) applies verbatim — only the
    /// live transition consults the overlap, mirroring retail where the
    /// check lives in the transition call, not construction.
    pub fn set_physics_state_with_ethereal_recheck(
        &mut self,
        new_state: PhysicsState,
        overlapping: bool,
    ) {
        let was_ethereal = self.physics_state.contains(PhysicsState::ETHEREAL);
        self.physics_state = new_state;
        if new_state.contains(PhysicsState::ETHEREAL) {
            self.ethereal_recheck_pending = false;
        } else if was_ethereal && overlapping {
            self.physics_state |= PhysicsState::ETHEREAL;
            self.ethereal_recheck_pending = true;
        }
    }

    /// A7-R6 — the per-tick resolution half: once the player no longer
    /// overlaps, the deferred solidify completes (clear `ETHEREAL`,
    /// clear pending). Returns `true` when the entity solidified this
    /// call. Retail re-runs the check via the transient `0x100` bit in
    /// `update_object`; ours runs in the movement tick's entity arm.
    pub fn resolve_ethereal_recheck(&mut self, overlapping: bool) -> bool {
        if !self.ethereal_recheck_pending || overlapping {
            return false;
        }
        self.physics_state.remove(PhysicsState::ETHEREAL);
        self.ethereal_recheck_pending = false;
        true
    }

    /// Whether this is a static (non-moving) entity.
    ///
    /// ACE checks `PhysicsState.Static` in 30 places to skip physics
    /// integration steps for fixed scenery and decorative objects.
    pub fn is_static(&self) -> bool {
        self.physics_state.contains(PhysicsState::STATIC)
    }

    /// Whether this entity is a missile (projectile).
    ///
    /// Missiles use a different physics path (no walk gravity, path
    /// alignment, despawn-on-collision). ACE's `find_object_collisions`
    /// branches on this flag at the top of the function.
    pub fn is_missile(&self) -> bool {
        self.physics_state.contains(PhysicsState::MISSILE)
    }

    /// Whether this entity emits particles.
    ///
    /// Particle update/spawn paths in ACE gate on this flag
    /// (`PhysicsObj.cs:748, 1002, 1146`). Without the gate, the
    /// renderer wastes work spawning particles on objects the retail
    /// client wouldn't.
    pub fn is_particle_emitter(&self) -> bool {
        self.physics_state.contains(PhysicsState::PARTICLE_EMITTER)
    }

    pub fn new(guid: Guid, name: String, position: WorldPosition) -> Self {
        let mut properties = WorldObjectProperties::default();
        properties.strings.insert(PropertyString::Name, name);

        Self {
            guid,
            wcid: None,
            position,
            velocity: Vector3 {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            acceleration: Vector3 {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            omega: Vector3 {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            gfx_id: None,
            icon_id: None,
            flags: ObjectDescriptionFlag::empty(),
            weenie_flags: WeenieHeaderFlag::empty(),
            weenie_flags2: WeenieHeaderFlag2::empty(),

            physics_state: PhysicsState::NONE,
            physics_parent_id: None,
            autonomous_movement: false,
            motion_snapshot: None,
            health_fraction: None,
            sequences: [0; 9],
            properties,
            armor_profile: None,
            creature_profile: None,
            weapon_profile: None,
            hook_profile: None,
            inspection_supplement: None,
            armor_levels: None,
            spell_book: Vec::new(),
            book: None,
            house_restriction_db: None,
            house_restriction_ts: 0,
            armor_highlight: None,
            armor_color: None,
            weapon_highlight: None,
            weapon_color: None,
            resist_highlight: None,
            resist_color: None,
            // CMT Wave 16 / Phase 50 (2026-05-26): unresolved until the
            // wasm-side helper inspects PhysicsDesc.petable_id or
            // Setup.default_phstable_id (lib.rs has the DAT source).
            physics_script_table_did: 0,
            // A7-R1: unresolved until the wasm-side Setup hydration
            // (same chain as physics_script_table_did).
            step_up_height: None,
            step_down_height: None,
            ethereal_recheck_pending: false,
        }
    }
}

pub struct EntityManager {
    pub entities: HashMap<Guid, Entity>,
}

impl Default for EntityManager {
    fn default() -> Self {
        Self::new()
    }
}

impl EntityManager {
    pub fn new() -> Self {
        Self {
            entities: HashMap::new(),
        }
    }

    pub fn insert(&mut self, entity: Entity) {
        self.entities.insert(entity.guid, entity);
    }

    pub fn contains(&self, guid: impl Into<Guid>) -> bool {
        self.entities.contains_key(&guid.into())
    }

    pub fn get(&self, guid: impl Into<Guid>) -> Option<&Entity> {
        self.entities.get(&guid.into())
    }

    pub fn get_filtered<F>(&self, guid: impl Into<Guid>, predicate: F) -> Option<&Entity>
    where
        F: FnOnce(&Entity) -> bool,
    {
        let entity = self.get(guid)?;
        predicate(entity).then_some(entity)
    }

    pub fn get_mut(&mut self, guid: impl Into<Guid>) -> Option<&mut Entity> {
        self.entities.get_mut(&guid.into())
    }

    pub fn iter(&self) -> impl Iterator<Item = &Entity> {
        self.entities.values()
    }

    pub fn iter_filtered<'a, F>(&'a self, mut predicate: F) -> impl Iterator<Item = &'a Entity> + 'a
    where
        F: FnMut(&Entity) -> bool + 'a,
    {
        self.entities
            .values()
            .filter(move |entity| predicate(entity))
    }

    pub fn remove(&mut self, guid: impl Into<Guid>) -> Option<Entity> {
        self.entities.remove(&guid.into())
    }

    /// CMT Wave 16 / Phase 50 (2026-05-26): cached
    /// `PhysicsScriptTable` (DAT 0x34) DID for an entity.
    ///
    /// Returns `0` when the entity is unknown or when no table has been
    /// resolved yet (Setup model carries no `default_phstable_id` AND
    /// no `PhysicsDesc.PhsTableID` runtime override has arrived). Wave
    /// 17's `play_effect_vfx.js` consumer reads this to resolve a
    /// `GameMessageScript` `PScriptType` enum value into a concrete
    /// `PhysicsScript` (0x33) DID against the entity's own table.
    pub fn physics_script_table_did(&self, guid: impl Into<Guid>) -> u32 {
        self.entities
            .get(&guid.into())
            .map(|e| e.physics_script_table_did)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod physics_state_predicates_tests {
    use super::*;

    fn fixture(state: PhysicsState) -> Entity {
        let mut e = Entity::new(
            Guid::from(0x5000_0001u32),
            "test".into(),
            WorldPosition::default(),
        );
        e.physics_state = state;
        e
    }

    #[test]
    fn should_draw_gates_hidden_nodraw_cloaked() {
        assert!(fixture(PhysicsState::NONE).should_draw());
        assert!(fixture(PhysicsState::STATIC | PhysicsState::GRAVITY).should_draw());
        assert!(!fixture(PhysicsState::HIDDEN).should_draw());
        assert!(!fixture(PhysicsState::NO_DRAW).should_draw());
        assert!(!fixture(PhysicsState::CLOAKED).should_draw());
        assert!(!fixture(PhysicsState::STATIC | PhysicsState::HIDDEN).should_draw());
    }

    #[test]
    fn collidable_gates_ethereal_and_ignore_collisions() {
        assert!(fixture(PhysicsState::NONE).is_collidable());
        assert!(fixture(PhysicsState::REPORT_COLLISIONS).is_collidable());
        assert!(!fixture(PhysicsState::ETHEREAL).is_collidable());
        // Retail: IGNORE_COLLISIONS alone still blocks (acclient.c:316193).
        assert!(fixture(PhysicsState::IGNORE_COLLISIONS).is_collidable());
        assert!(
            !fixture(PhysicsState::ETHEREAL | PhysicsState::IGNORE_COLLISIONS).is_collidable()
        );
    }

    /// OpenAC comparison 2026-10-04 (remote motion D8): retail
    /// `CPhysics::SetObjectMovement` — strictly newer movement stamp, and a
    /// server-control stamp that is not older.
    #[test]
    fn movement_stamp_gate_matches_retail() {
        let mut e = fixture(PhysicsState::NONE);
        assert!(e.accept_movement_sequences(5, 2));
        assert!(!e.accept_movement_sequences(5, 2), "duplicate stamp");
        assert!(!e.accept_movement_sequences(4, 2), "older stamp");
        assert!(e.accept_movement_sequences(6, 3));
        // Newer movement but an OLDER server-control stamp: rejected, yet
        // the movement stamp is recorded (retail order).
        assert!(!e.accept_movement_sequences(7, 1));
        assert_eq!(e.movement_sequence(), 7);
        // Wrap-aware.
        e.sequences[1] = 0xFFFF;
        assert!(e.accept_movement_sequences(0, 3));
    }

    /// createobj-5 (2026-10-08 follow-ups): the instance leg shared by
    /// every retail `SmartBox::Handle*` — older drops, equal and newer
    /// pass (newer would be queued by retail; no blob queue here).
    #[test]
    fn older_instance_is_the_only_drop_case() {
        let mut e = fixture(PhysicsState::NONE);
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 5;
        assert!(e.is_older_instance(4));
        assert!(!e.is_older_instance(5));
        assert!(!e.is_older_instance(6));
        // Wrap-aware: 0 is newer than 0xFFFF.
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 0xFFFF;
        assert!(!e.is_older_instance(0));
        assert!(e.is_older_instance(0xFFFE));
        // An entity that never saw an ObjectCreate (instance 0) keeps no
        // ACE instance out (non-players are 0, players TotalLogins).
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 0;
        assert!(!e.is_older_instance(0));
        assert!(!e.is_older_instance(42));
    }

    /// Retail `HandlePickupEvent` + `DoPickupEvent`: equal instance and a
    /// strictly newer `update_times[0]`, recorded on accept; `DoParentEvent`
    /// checks only the child's position stamp.
    #[test]
    fn pickup_and_parent_require_newer_position_stamp() {
        let mut e = fixture(PhysicsState::NONE);
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 3;
        e.sequences[OBJECT_POSITION_SEQUENCE_INDEX] = 10;
        assert!(!e.accept_position_channel(3, 10), "duplicate stamp");
        assert!(!e.accept_position_channel(3, 9), "older stamp");
        assert!(!e.accept_position_channel(2, 11), "older instance");
        assert_eq!(e.position_sequence(), 10, "nothing recorded on reject");
        assert!(e.accept_position_channel(3, 11));
        assert_eq!(e.position_sequence(), 11);
        // A newer instance applies and records (no blob queue), without
        // adopting the instance.
        assert!(e.accept_position_channel(4, 2));
        assert_eq!(e.position_sequence(), 2);
        assert_eq!(e.instance_sequence(), 3);

        assert!(!e.accept_child_position(2), "duplicate child stamp");
        assert!(e.accept_child_position(3));
        assert_eq!(e.position_sequence(), 3);
    }

    /// Retail `HandleObjDescEvent` + `UpdateVisualDesc`: equal instance and
    /// a strictly newer `update_times[7]`.
    #[test]
    fn objdesc_stamp_gate() {
        let mut e = fixture(PhysicsState::NONE);
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 1;
        e.sequences[OBJECT_VISUAL_DESC_SEQUENCE_INDEX] = 7;
        assert!(!e.accept_objdesc(1, 7), "duplicate");
        assert!(!e.accept_objdesc(1, 6), "older");
        assert!(!e.accept_objdesc(0, 8), "older instance");
        assert!(e.accept_objdesc(1, 8));
        assert_eq!(e.visual_desc_sequence(), 8);
        // The position channel is untouched.
        assert_eq!(e.position_sequence(), 0);
    }

    /// A7-R6: an overlapped ethereal→solid transition DEFERS — the
    /// entity stays passable (`is_collidable() == false`) until the
    /// overlap clears; an un-overlapped transition solidifies
    /// immediately (`acclient.c:319047-319071`).
    #[test]
    fn overlapped_ethereal_expiry_stays_passable_until_clear() {
        let mut door = fixture(PhysicsState::ETHEREAL | PhysicsState::STATIC);
        // Door closes while the player stands in the frame.
        door.set_physics_state_with_ethereal_recheck(PhysicsState::STATIC, true);
        assert!(!door.is_collidable(), "deferred solidify stays passable");
        assert!(door.ethereal_recheck_pending);
        // Still overlapped next tick: still passable.
        assert!(!door.resolve_ethereal_recheck(true));
        assert!(!door.is_collidable());
        // Player steps clear: solidifies.
        assert!(door.resolve_ethereal_recheck(false));
        assert!(door.is_collidable());
        assert!(!door.ethereal_recheck_pending);

        // Un-overlapped transition solidifies immediately.
        let mut door = fixture(PhysicsState::ETHEREAL | PhysicsState::STATIC);
        door.set_physics_state_with_ethereal_recheck(PhysicsState::STATIC, false);
        assert!(door.is_collidable());
        assert!(!door.ethereal_recheck_pending);

        // A wire update SETTING ethereal cancels a pending re-check
        // (retail clears transient 0x100 on set_ethereal(1)).
        let mut door = fixture(PhysicsState::ETHEREAL | PhysicsState::STATIC);
        door.set_physics_state_with_ethereal_recheck(PhysicsState::STATIC, true);
        assert!(door.ethereal_recheck_pending);
        door.set_physics_state_with_ethereal_recheck(
            PhysicsState::ETHEREAL | PhysicsState::STATIC,
            true,
        );
        assert!(!door.ethereal_recheck_pending);
        assert!(!door.is_collidable());
    }

    #[test]
    fn single_flag_predicates() {
        let e = fixture(
            PhysicsState::STATIC
                | PhysicsState::HAS_PHYSICS_BSP
                | PhysicsState::MISSILE
                | PhysicsState::PARTICLE_EMITTER,
        );
        assert!(e.is_static());
        assert!(e.has_physics_bsp());
        assert!(e.is_missile());
        assert!(e.is_particle_emitter());
        let none = fixture(PhysicsState::NONE);
        assert!(!none.is_static());
        assert!(!none.has_physics_bsp());
        assert!(!none.is_missile());
        assert!(!none.is_particle_emitter());
    }
}

/// OpenAC comparison 2026-10-04 (remote motion D9): the REMOTE position gate
/// follows retail `UnpackPositionEvent` + `HandleReceivedPosition` +
/// `MoveOrTeleport` (acclient.c:145257-145291, :145125-145240,
/// :323451-323498).
#[cfg(test)]
mod remote_position_gate_tests {
    use super::*;

    fn remote() -> Entity {
        let mut e = Entity::new(
            Guid::from(0x7000_0001u32),
            "remote".into(),
            WorldPosition::default(),
        );
        e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX] = 5;
        e.sequences[OBJECT_POSITION_SEQUENCE_INDEX] = 100;
        e.sequences[OBJECT_TELEPORT_SEQUENCE_INDEX] = 10;
        e.sequences[OBJECT_FORCE_POSITION_SEQUENCE_INDEX] = 20;
        e
    }

    fn at(x: f32) -> WorldPosition {
        let mut p = WorldPosition::default();
        p.coords.x = x;
        p
    }

    fn rejected(r: &EntityPositionSyncOutcome) -> bool {
        matches!(r, EntityPositionSyncOutcome::Rejected)
    }

    fn moved(r: &EntityPositionSyncOutcome) -> bool {
        matches!(r, EntityPositionSyncOutcome::Moved)
    }

    #[test]
    fn older_instance_is_dropped_newer_is_adopted() {
        let mut e = remote();
        let r = e.apply_server_position_update(at(1.0), 4, Some(101), 10, 20, None);
        assert!(rejected(&r), "older instance (:145266-145272)");
        let r = e.apply_server_position_update(at(2.0), 6, Some(101), 10, 20, None);
        assert!(moved(&r));
        assert_eq!(e.sequences[OBJECT_INSTANCE_SEQUENCE_INDEX], 6);
    }

    #[test]
    fn force_stamp_neither_rejects_nor_snaps_a_remote() {
        let mut e = remote();
        let r = e.apply_server_position_update(at(1.0), 5, Some(101), 10, 21, None);
        assert!(moved(&r), "force advance interpolates");
        let r = e.apply_server_position_update(at(2.0), 5, Some(102), 10, 19, None);
        assert!(moved(&r), "an older force stamp still applies");
    }

    #[test]
    fn position_stamp_is_required_even_when_the_teleport_stamp_advances() {
        let mut e = remote();
        let r = e.apply_server_position_update(at(1.0), 5, Some(100), 11, 20, None);
        assert!(rejected(&r), "newer_event(POSITION) first (:145167)");
        assert_eq!(e.sequences[OBJECT_TELEPORT_SEQUENCE_INDEX], 10);
        let r = e.apply_server_position_update(at(1.0), 5, Some(101), 11, 20, None);
        assert!(matches!(r, EntityPositionSyncOutcome::Reset { .. }), "newer teleport hard-sets");
    }

    #[test]
    fn older_teleport_stamp_rejects_and_keeps_the_position_stamp() {
        let mut e = remote();
        let r = e.apply_server_position_update(at(1.0), 5, Some(101), 9, 20, None);
        assert!(rejected(&r));
        assert_eq!(e.sequences[OBJECT_POSITION_SEQUENCE_INDEX], 100, "restored (:145177)");
    }

    #[test]
    fn a_frame_without_a_position_stamp_interpolates() {
        let mut e = remote();
        let r = e.apply_server_position_update(at(1.0), 5, None, 10, 20, Some(3));
        assert!(moved(&r), "no retail forced snap");
    }
}
